import { isDeepStrictEqual } from 'node:util'
import { fenceOrgOf, isSheetInsideFence, sheetsInsideFence, type OrgBoundAccess } from '../org/object-org'
import type { BatchPost } from './batch-results'
import { BatchPushError, type BatchField, type BatchSource, type BatchQuery } from './batch-push'
import { loadDatabaseFreshRecoveryAccess } from './recovery-authorization-stability'
import { hasPermission, type ResolvedRequestAccess } from './access'
import { linkedProject } from './batch-workflow-selection'
import { deriveManualRowsFieldIds } from './stock-preparation-manual-rows-gate'
import { deriveFieldPermissions, isFieldWriteForbidden, type FieldLike } from './permission-derivation'
import {
  ensureRecordWriteAllowed, loadDeniedRecordIds, loadFieldPermissionScopeMap, loadRecordPermissionScopeMap,
  loadRowLevelReadDenyEnabledStrict, resolveSheetCapabilitiesForAccess,
} from './permission-service'
import { readRecordVersionRange } from './record-version-range'
import { ensureRecordNotLocked, type LockGuardRow } from './record-lock'

/** An assignment transfer does not carry the source-column authority of the original person. */
export async function hasFixedBatchPosts(query: BatchQuery, id: string, nodes?: Array<string | null>) {
  const result = await query(`SELECT 1 FROM multitable_batch_push_groups g
    CROSS JOIN LATERAL jsonb_array_elements(g.handler_results->'posts') post
    WHERE g.instance_id=$1 AND ($2::text[] IS NULL OR post->>'nodeKey'=ANY($2::text[])) LIMIT 1`, [id, nodes ?? null])
  return result.rows.length > 0
}

export interface PostSummary {
  sheetId: string
  postLabel?: string
  postProgress: Array<{ nodeKey: string; userId: string; label: string; submittedAt: string | null }>
}

/** Page-sized projection. Never expose a sheet's configured people to unrelated list viewers.
 * A seat only counts on an actual handle record in the most recent activation of that node. */
export async function batchPostSummaries(query: BatchQuery, ids: string[], viewer?: string | null, org: OrgBoundAccess = {}) {
  const summaries = new Map<string, PostSummary>()
  if (!viewer || !ids.length) return summaries
  const rows = (await query(`SELECT g.instance_id, p.sheet_id, post->>'label' AS label,
      post->>'nodeKey' AS node, post->>'userId' AS person, a.submitted, a.active
    FROM multitable_batch_push_groups g JOIN multitable_batch_pushes p ON p.id=g.push_id
    JOIN approval_instances i ON i.id=g.instance_id
    JOIN user_orgs viewer ON viewer.org_id=i.org_id AND viewer.user_id=$2 AND viewer.is_active
    CROSS JOIN LATERAL jsonb_array_elements(g.handler_results->'posts') WITH ORDINALITY AS posts(post,idx)
    LEFT JOIN LATERAL (
      SELECT s.is_active AS active, r.occurred_at AS submitted
      FROM approval_assignments s LEFT JOIN approval_records r ON r.instance_id=s.instance_id
        AND r.action='handle' AND r.actor_id=s.assignee_id AND r.metadata->>'nodeKey'=s.node_key
        AND r.metadata->'nodeEntryEpoch'=to_jsonb(s.entry_epoch)
        AND r.metadata->>'handlerWorkMode'='independent'
        AND r.metadata->'autoHandled' IS DISTINCT FROM 'true'::jsonb
      WHERE s.instance_id=g.instance_id AND s.node_key=post->>'nodeKey'
        AND s.assignment_type='user' AND s.assignee_id=post->>'userId'
      ORDER BY s.entry_epoch DESC NULLS LAST, s.created_at DESC LIMIT 1
    ) a ON true
    WHERE g.instance_id=ANY($1::text[]) AND (p.actor_id=$2 OR EXISTS (
      SELECT 1 FROM approval_assignments mine WHERE mine.instance_id=g.instance_id
        AND mine.assignment_type='user' AND mine.assignee_id=$2))
    ORDER BY g.instance_id,idx`, [ids, viewer])).rows as Array<{
    instance_id: string; sheet_id: string; label: string; node: string; person: string; active: boolean; submitted: Date | string | null
  }>
  const visible = await sheetsInsideFence(query, rows.map(row => row.sheet_id), org)
  for (const row of rows) {
    if (!visible.has(row.sheet_id)) continue
    const summary: PostSummary = summaries.get(row.instance_id) ?? { sheetId: row.sheet_id, postProgress: [] }
    summary.postProgress.push({ nodeKey: row.node, userId: row.person, label: row.label,
      submittedAt: row.submitted ? new Date(row.submitted).toISOString() : null })
    if (row.active && row.person === viewer && !row.submitted) summary.postLabel = row.label
    summaries.set(row.instance_id, summary)
  }
  return summaries
}

export async function attachBatchPostSummaries(
  query: BatchQuery, dtos: Array<{ id: string; multitableBatchGroupId?: string; batchPost?: PostSummary }>, viewer?: string | null,
  org: OrgBoundAccess = {},
) {
  const items = dtos.filter(item => item.multitableBatchGroupId)
  if (!items.length) return
  const summaries = await batchPostSummaries(query, items.map(item => item.id), viewer, org)
  for (const item of items) {
    const progress = summaries.get(item.id)
    if (progress) item.batchPost = progress
  }
}

// A result column can itself be named "Name" or be the first column.
export function batchLabelFields(readable: BatchField[], posts: BatchPost[], includeFirst = true) {
  const bindings = new Set(posts.flatMap(item => item.fields.map(field => field.id)))
  return readable.filter((field, index) => !bindings.has(field.id) && ((includeFirst && index === 0)
    || /^(?:名称|图号|物料(?:名称|编码|编号|图号|号)?|零件(?:名称|号)?|品名|名称规格|材料名称|组件名称|component (?:code|name)|material(?: name| code)?|part (?:name|number)|name|drawing number)$/i.test(field.name.trim())))
}

/** Keep other posts and unrelated columns out of the task payload, including the record data.
 * Only recognised, readable material identifiers may accompany the assignee's own fields. */
export function postSource(post: BatchPost, posts: BatchPost[], readable: BatchField[], rows: BatchSource[]) {
  const identifiers = batchLabelFields(readable, posts, false).filter(field => ['string', 'longText'].includes(field.type)).slice(0, 3)
  const fields = [...identifiers, ...readable.filter(field => post.fields.some(item => item.id === field.id && item.type === field.type))]
  const allowed = new Set(fields.map(field => field.id))
  return { fields, rows: rows.map(row => ({
    ...row, data: Object.fromEntries(Object.entries(row.data).filter(([key]) => allowed.has(key))),
  })) }
}

type RecordData = Record<string, unknown>
type Row = { id: string; data?: RecordData }
export function emptyBatchResult(value: unknown) {
  return value == null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length)
}

/** Saving an incomplete draft never satisfies a seat. A later change to its own columns requires fresh confirmation. */
export function missingPostRows(post: BatchPost, records: Row[], saved: Row[]) {
  const drafts = new Map(saved.map(row => [row.id, row.data]))
  return records.filter(record => {
    const draft = drafts.get(record.id)
    return !draft || post.fields.some(field => !Object.hasOwn(draft, field.id)
      || (field.required && emptyBatchResult(draft[field.id]))
      || (record.data && !isDeepStrictEqual(record.data[field.id] ?? null, draft[field.id] ?? null)))
  }).map(row => row.id)
}

/** A new pull may change the batch label but cannot silently drop a line from an existing task.
 * Recheck the live project and the system-owned active flag after locking the affected rows. */
export async function postSourceActive(query: BatchQuery, sheet: string, actor: ResolvedRequestAccess, ids: string[]) {
  const target = await linkedProject(query, sheet, actor, 'launch')
  if (!target) return true
  const { active } = deriveManualRowsFieldIds(target.project, target.object)
  const rows = await query(`SELECT id FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[])
    AND data->$3::text='true'::jsonb`, [sheet, ids, active])
  return rows.rows.length === ids.length
}

/** Caller holds the instance lock. Recheck live authority even if someone invokes /actions directly. */
export async function postIsComplete(
  query: BatchQuery, instanceId: string, groupId: string, records: Row[], post: BatchPost, epoch: number, org?: OrgBoundAccess,
) {
  const owner = (await query(`SELECT p.sheet_id, i.org_id FROM multitable_batch_push_groups g
    JOIN multitable_batch_pushes p ON p.id=g.push_id JOIN approval_instances i ON i.id=g.instance_id
    JOIN user_orgs m ON m.user_id=$3 AND m.org_id=i.org_id AND m.is_active
    WHERE g.id=$1 AND i.id=$2`, [groupId, instanceId, post.userId])).rows[0] as { sheet_id: string; org_id: string } | undefined
  if (!owner || !records.length || !post.fields.length) return false
  const sheet = owner.sheet_id
  const source = org ?? { actingOrgId: owner.org_id }
  const actingOrg = fenceOrgOf(source)
  if (actingOrg !== undefined && actingOrg !== owner.org_id) return false
  if (!await isSheetInsideFence(query, sheet, source)) return false
  // Compatibility preserves the tenant check for project and mirror sheets.
  const actor = await loadDatabaseFreshRecoveryAccess(query, post.userId,
    actingOrg === undefined ? { authenticatedTenantId: owner.org_id } : source)
  if (!actor.userId || (!actor.isAdminRole && !hasPermission(actor.permissions, 'approvals:act'))) return false
  const { capabilities, sheetScope, sheetLiveness } = await resolveSheetCapabilitiesForAccess(query, sheet, actor)
  if (sheetLiveness !== 'live' || !capabilities.canRead || !capabilities.canEditRecord) return false
  const fields = (await query('SELECT id,type,property FROM meta_fields WHERE sheet_id=$1 AND id=ANY($2::text[]) ORDER BY id FOR SHARE',
    [sheet, post.fields.map(field => field.id)])).rows as FieldLike[]
  const rules = deriveFieldPermissions(fields, capabilities, { fieldScopeMap: await loadFieldPermissionScopeMap(query, sheet, post.userId) })
  if (post.fields.some(f => !fields.some(current => current.id === f.id && current.type === f.type) || isFieldWriteForbidden(rules[f.id]))) return false
  const ids = records.map(row => row.id)
  const rows = (await query(`SELECT id, data, locked, locked_by, created_by FROM meta_records
    WHERE sheet_id=$1 AND id=ANY($2::text[]) ORDER BY id FOR SHARE`, [sheet, ids])).rows as Array<Row & LockGuardRow>
  // A deleted record needs no result, also when a rule hid it: such a rule outlives the record.
  const liveIds = rows.map(row => row.id)
  try {
    if (!await postSourceActive(query, sheet, actor, liveIds)) return false
  } catch (error) {
    // The actions endpoint uses the approval error contract, not the sheet route's HTTP errors.
    if (error instanceof BatchPushError && (error.status === 403 || error.status === 409)) return false
    throw error
  }
  const grants = await loadRecordPermissionScopeMap(query, sheet, liveIds, post.userId)
  if (!actor.isAdminRole && await loadRowLevelReadDenyEnabledStrict(query, sheet)
    && (await loadDeniedRecordIds(query, sheet, post.userId, liveIds)).size) return false
  for (const row of rows) {
    if (!ensureRecordWriteAllowed(capabilities, sheetScope, actor, typeof row.created_by === 'string' ? row.created_by : null, 'edit', grants, row.id)) return false
    try { ensureRecordNotLocked(post.userId, row, () => new Error('Record locked')) } catch { return false }
  }
  const saved = (await query(`SELECT DISTINCT ON (record_id) record_id AS id,request->'data' AS data
    FROM multitable_batch_results WHERE group_id=$1 AND node_key=$2 AND entry_epoch=$3 AND actor_id=$4
      AND request->'independent'='true'::jsonb
    ORDER BY record_id,saved_at DESC,operation_id DESC`, [groupId, post.nodeKey, epoch, post.userId])).rows as Row[]
  return missingPostRows(post, rows, saved).length === 0
}

/** A stale version is safe only when every intervening revision changed other posts' columns.
 * No merge across a history gap, an untracked edit, a change to this post, or a scope change. */
export async function currentPostWriteVersion(query: BatchQuery, sheetId: string, recordId: string, expected: number, peers: string[]) {
  const record = (await query('SELECT version FROM meta_records WHERE sheet_id=$1 AND id=$2 FOR UPDATE', [sheetId, recordId])).rows[0] as { version: number } | undefined
  const current = Number(record?.version)
  if (!Number.isSafeInteger(current) || current <= expected || current - expected > 500 || !peers.length) return expected
  const { revisions, markers } = await readRecordVersionRange(query, { sheetId, recordId, afterVersion: expected, uptoVersion: current })
  if (markers.length || revisions.length !== current - expected) return expected
  const allowed = new Set(peers)
  return revisions.every((entry, i) => entry.version === expected + i + 1 && entry.action === 'update'
    && entry.changedFieldIds.length && entry.changedFieldIds.every(id => allowed.has(id))) ? current : expected
}

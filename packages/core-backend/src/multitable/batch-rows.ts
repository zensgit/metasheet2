/**
 * BATCH ROWS: a per-request narrowing of GET /view and GET /sheets/:sheetId/view-aggregate to the records of one
 * approval batch or one personal or group automation delivery.
 *
 * Sheet, row, column and view filters still apply. The link carries an opaque id, never a record list.
 * Refusals share one answer. Only automation deliveries can lose rows and report that with a flag.
 */
import { canReadApprovalInstance } from '../services/approval-instance-readability'
import { isSheetInsideFence, type OrgBoundAccess } from '../org/object-org'
import { hasPermission, type ResolvedRequestAccess } from './access'
import { BatchPushError, type BatchQuery } from './batch-push'
import type { BatchHandlerResults, BatchPost } from './batch-results'
import { linkedProject } from './batch-workflow-selection'
import { tryResolveView, type MultitableViewConfig } from './loaders'
import { deriveRecordPermissions, deriveViewPermissions } from './permission-derivation'
import {
  loadDeniedRecordIds, loadRecordPermissionScopeMap, loadRowLevelReadDenyEnabled, loadRuleDeniedTrashRecordIds,
  loadViewPermissionScopeMap, resolveSheetCapabilitiesForAccess,
} from './permission-service'
import { loadDatabaseFreshRecoveryAccess } from './recovery-authorization-stability'

export const BATCH_ROWS_QUERY_PARAM = 'batchRows' as const
export const BATCH_ROWS_UNAVAILABLE_CODE = 'BATCH_ROWS_UNAVAILABLE' as const
export const BATCH_ROWS_UNAVAILABLE_MESSAGE = '这批记录不存在，或当前不能查看'

export type BatchRowsParse = Readonly<
  { kind: 'absent' } | { kind: 'invalid' } | { kind: 'present'; instanceId: string } | { kind: 'automation'; deliveryId: string }
>

// The dot cannot appear in an approval instance id. Only canonical, lower-case UUIDv4 delivery ids.
const AUTOMATION_BATCH_ID = /^a\.([a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12})$/

/** Pure. A blank value is refused, not ignored: ignoring it would show the whole table to someone who asked for a batch. */
export function parseBatchRowsParam(raw: unknown): BatchRowsParse {
  if (raw === undefined) return { kind: 'absent' }
  if (typeof raw !== 'string') return { kind: 'invalid' }
  const deliveryId = AUTOMATION_BATCH_ID.exec(raw)?.[1]
  if (deliveryId) return { kind: 'automation', deliveryId }
  return /^[a-zA-Z0-9_-]{1,128}$/.test(raw) ? { kind: 'present', instanceId: raw } : { kind: 'invalid' }
}

/** With the organization of the session that opens a link, or of the sheet a message is sent for. */
type AutomationReader = OrgBoundAccess & { userId: string; sheetId: string; viewId: string }

export interface AutomationBatchRows {
  authority: Awaited<ReturnType<typeof resolveSheetCapabilitiesForAccess>>
  view: MultitableViewConfig
  ids: string[]
  partial: boolean
}

/** Use the same current authority when counting for a message and opening its exact view. */
async function readableAutomationRows(query: BatchQuery, input: AutomationReader, recordIds: readonly string[]) {
  const { userId, sheetId, viewId } = input
  const access = await loadDatabaseFreshRecoveryAccess(query, userId, input)
  if (!access.userId || access.userId !== userId) return null
  const authority = await resolveSheetCapabilitiesForAccess(query, sheetId, access)
  if (!authority.capabilities.canRead || authority.sheetLiveness !== 'live') return null
  const view = await tryResolveView(query, viewId, new Map())
  if (!view || view.sheetId !== sheetId) return null
  const scopes = await loadViewPermissionScopeMap(query, [viewId], userId)
  if (!deriveViewPermissions([view], authority.capabilities, scopes)[viewId]?.canAccess) return null
  const respectDeny = !access.isAdminRole && await loadRowLevelReadDenyEnabled(query, sheetId)
  // The grid's scope map evaluates explicit, conditional and projection denials
  // against the exact stored ids, including ids that a query parser would trim.
  const grants = respectDeny ? await loadRecordPermissionScopeMap(query, sheetId, [...recordIds], userId) : undefined
  const live = new Set((await query('SELECT id FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheetId, recordIds]))
    .rows.map(row => (row as { id: string }).id))
  const ids = recordIds.filter(id => live.has(id) && deriveRecordPermissions(id, authority.capabilities, grants, respectDeny).canRead)
  return { authority, view, ids }
}

export async function loadReadableAutomationRows(
  query: BatchQuery, input: AutomationReader & { recordIds: readonly string[] },
): Promise<string[] | null> {
  return (await readableAutomationRows(query, input, input.recordIds))?.ids ?? null
}

/** Read on the grid/aggregate transaction. A group's destination is not a user.
 * Only a delivery created for a group can be opened by another session user.
 * The live FK stays null even if a deleted id is reused. */
export async function loadAutomationBatchRows(
  query: BatchQuery, input: AutomationReader & { deliveryId: string },
): Promise<AutomationBatchRows | null> {
  const members = (await query(
    `SELECT r.live_record_id, b.action_type
       FROM meta_automation_batch_deliveries d
       JOIN meta_automation_batches b ON b.id=d.batch_id
       JOIN meta_automation_batch_delivery_rows r ON r.delivery_id=d.id
      WHERE d.id=$1 AND b.sheet_id=$3 AND d.view_id=$4
        AND ((b.action_type IN ('send_notification','send_dingtalk_person_message')
              AND d.recipient_id=$2 AND d.destination_id IS NULL)
          OR (b.action_type='send_dingtalk_group_message'
              AND d.destination_id IS NOT NULL AND d.recipient_id IS NULL))
        AND d.status IN ('attempted','sent','unknown') AND d.expires_at > statement_timestamp()
      ORDER BY r.record_id`,
    [input.deliveryId, input.userId, input.sheetId, input.viewId],
  )).rows as Array<{ live_record_id: string | null; action_type: string }>
  if (!members.length) return null
  const available = await readableAutomationRows(query, input, members.flatMap(row => row.live_record_id ?? []))
  if (members[0].action_type === 'send_dingtalk_group_message' && !available?.ids.length) return null
  return available && { ...available, partial: available.ids.length < members.length }
}

/** Pure. Someone filling a post works on their own page and is not sent to the whole table, also after they finished.
 * The initiator reviews the source, except while they hold a post seat themselves. */
export function isRestrictedPostHandler(
  posts: readonly Pick<BatchPost, 'nodeKey' | 'userId'>[],
  viewer: { userId: string; initiatorId: string; seatNodeKeys: readonly string[] },
): boolean {
  return posts.some(post => viewer.seatNodeKeys.includes(post.nodeKey)
    || (post.userId === viewer.userId && viewer.userId !== viewer.initiatorId))
}

/** Whether this reader is refused the batch's rows for filling a post. The batch details ask the same question before
 * they offer the link, so a link is never offered and then refused. */
export async function readsAsPostHandler(
  query: BatchQuery, instanceId: string, userId: string, initiatorId: string, posts: readonly Pick<BatchPost, 'nodeKey' | 'userId'>[],
): Promise<boolean> {
  if (!posts.length) return false
  const seats = (await query(`SELECT node_key FROM approval_assignments
    WHERE instance_id=$1 AND is_active AND assignment_type='user' AND assignee_id=$2`, [instanceId, userId])).rows as Array<{ node_key: string | null }>
  return isRestrictedPostHandler(posts, { userId, initiatorId, seatNodeKeys: seats.flatMap(seat => seat.node_key ?? []) })
}

/** Only an active member of the approval's organisation may use a batch with posts. A session that names a tenant may
 * use only that tenant's approvals. */
export async function isBatchOrgMember(query: BatchQuery, instanceId: string, access: Pick<ResolvedRequestAccess, 'userId' | 'authenticatedTenantId'>) {
  const member = await query(`SELECT 1 FROM approval_instances i JOIN user_orgs o ON i.org_id=o.org_id
    WHERE i.id=$1 AND o.user_id=$2 AND o.is_active AND ($3::text IS NULL OR i.org_id=$3)`,
  [instanceId, access.userId, access.authenticatedTenantId ?? null])
  return member.rows.length > 0
}

/** Called with row rules enabled. A restore can replace a trash entry during the rule check. */
export async function loadHiddenBatchDeletions(query: BatchQuery, sheetId: string, deleted: string[]) {
  const trashed = async () => (await query('SELECT id::text AS id, record_id FROM meta_records_trash WHERE sheet_id=$1 AND record_id=ANY($2::text[])', [sheetId, deleted])).rows as Array<{ id: string; record_id: string }>
  const before = new Set((await trashed()).map(row => row.id))
  const ruled = (await query("SELECT 1 FROM meta_sheets WHERE id=$1 AND jsonb_array_length(COALESCE(conditional_read_rules,'[]'::jsonb))>0", [sheetId])).rows.length > 0
  const hidden = await loadRuleDeniedTrashRecordIds(query, sheetId, deleted)
  if (ruled) {
    // Only a stable trash entry proves that the rule saw this record's values.
    const kept = new Set((await trashed()).filter(row => before.has(row.id)).map(row => row.record_id))
    for (const id of deleted) if (!kept.has(id)) hidden.add(id)
  }
  return hidden
}

/** The records of the batch this reader can read, or null when they may not use the batch on this sheet.
 *
 * It repeats the refusals of GET /batch-push-context/:instanceId, on the reader's current database rights: the sheet,
 * the approval, the organisation and project of a batch with posts, and the records. Without posts, one hidden live record
 * refuses the whole batch. With posts, hidden records are left out unmentioned, as on that page. A record that is
 * deleted refuses both, unless it was left out as hidden. A person who fills a post is refused here, not there. */
export async function loadBatchRowIds(
  query: BatchQuery, input: { instanceId: string; sheetId: string; access: ResolvedRequestAccess },
): Promise<string[] | null> {
  const { instanceId, sheetId } = input
  const access = await loadDatabaseFreshRecoveryAccess(query, input.access.userId, input.access)
  if (!await isSheetInsideFence(query, sheetId, access)) return null
  if (!access.userId || (!access.isAdminRole && !hasPermission(access.permissions, 'approvals:read'))) return null
  const db = { query: query as Parameters<typeof canReadApprovalInstance>[0]['query'] }
  if (!(await canReadApprovalInstance(db, access.userId, instanceId, access))) return null
  const { capabilities, sheetLiveness } = await resolveSheetCapabilitiesForAccess(query, sheetId, access)
  if (!capabilities.canRead || sheetLiveness !== 'live') return null
  const group = (await query(`SELECT g.records, g.handler_results, p.actor_id
    FROM multitable_batch_push_groups g JOIN multitable_batch_pushes p ON p.id=g.push_id
    WHERE g.instance_id=$1 AND p.sheet_id=$2`, [instanceId, sheetId])).rows[0] as
    { records: Array<{ id: string }>; handler_results: BatchHandlerResults | null; actor_id: string } | undefined
  if (!group) return null
  const posts = group.handler_results?.posts ?? []
  if (posts.length) {
    if (!(await isBatchOrgMember(query, instanceId, access))) return null
    if (await readsAsPostHandler(query, instanceId, access.userId, group.actor_id, posts)) return null
    try {
      await linkedProject(query, sheetId, access, 'manage')
    } catch (error) {
      if (error instanceof BatchPushError) return null
      throw error
    }
  }
  const ids = group.records.map(record => record.id)
  const respectDeny = !access.isAdminRole && await loadRowLevelReadDenyEnabled(query, sheetId)
  const hidden = respectDeny ? await loadDeniedRecordIds(query, sheetId, access.userId, ids) : new Set<string>()
  const live = new Set((await query('SELECT id FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[])', [sheetId, ids]))
    .rows.map(row => (row as { id: string }).id))
  if (!posts.length && [...hidden].some(id => live.has(id))) return null
  const deleted = ids.filter(id => !live.has(id) && !hidden.has(id))
  if (deleted.length) {
    if (!respectDeny) return null
    const omitted = await loadHiddenBatchDeletions(query, sheetId, deleted)
    if (deleted.some(id => !omitted.has(id))) return null
  }
  return ids.filter(id => live.has(id) && !hidden.has(id))
}

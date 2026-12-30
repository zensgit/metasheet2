/**
 * BATCH ROWS: a per-request narrowing of GET /view and GET /sheets/:sheetId/view-aggregate to the records of one
 * pushed batch (`batchRows=<approval instance id>`), used by the batch details' link to the source table.
 *
 * It only narrows: the sheet, row, column and view filters still apply on top. Nothing is stored. The link carries
 * the approval id, never a record list. Whatever the reason (malformed, unknown, not readable, another sheet, a
 * hidden or deleted record, a person who fills a post), the caller gets the same null and the routes answer one
 * fixed refusal.
 */
import { canReadApprovalInstance } from '../services/approval-instance-readability'
import { isSheetInsideFence } from '../org/object-org'
import { hasPermission, type ResolvedRequestAccess } from './access'
import { BatchPushError, type BatchQuery } from './batch-push'
import type { BatchHandlerResults, BatchPost } from './batch-results'
import { linkedProject } from './batch-workflow-selection'
import { loadDeniedRecordIds, loadRowLevelReadDenyEnabled, loadRuleDeniedTrashRecordIds, resolveSheetCapabilitiesForAccess } from './permission-service'
import { loadDatabaseFreshRecoveryAccess } from './recovery-authorization-stability'

export const BATCH_ROWS_QUERY_PARAM = 'batchRows' as const
export const BATCH_ROWS_UNAVAILABLE_CODE = 'BATCH_ROWS_UNAVAILABLE' as const
export const BATCH_ROWS_UNAVAILABLE_MESSAGE = '这批记录不存在，或当前不能查看'

export type BatchRowsParse = Readonly<{ kind: 'absent' } | { kind: 'invalid' } | { kind: 'present'; instanceId: string }>

/** Pure. A blank value is refused, not ignored: ignoring it would show the whole table to someone who asked for a batch. */
export function parseBatchRowsParam(raw: unknown): BatchRowsParse {
  if (raw === undefined) return { kind: 'absent' }
  return typeof raw === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(raw) ? { kind: 'present', instanceId: raw } : { kind: 'invalid' }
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

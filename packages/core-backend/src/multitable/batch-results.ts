import type { BatchQuery } from './batch-push'
import { isSheetInsideFence, type OrgBoundAccess } from '../org/object-org'
import { postIsComplete, missingPostRows } from './batch-posts'

export interface BatchResultField { id: string; type: string; required: boolean }
export interface BatchPost { nodeKey: string; userId: string; label: string; fields: BatchResultField[] }
export interface BatchHandlerResults { definitionId: string; byNode: Record<string, BatchResultField[]>; posts?: BatchPost[] }
export function postFor(snapshot: BatchResultSnapshot, nodeKey: string, userId: string) {
  return snapshot.handler_results?.posts?.find(post => post.nodeKey === nodeKey && post.userId === userId)
}
export interface BatchResultSnapshot { result_fields: BatchResultField[]; handler_results?: BatchHandlerResults | null }
export function effectiveBatchResultFields(snapshot: BatchResultSnapshot, nodeKey: string): BatchResultField[] {
  return snapshot.handler_results && Object.prototype.hasOwnProperty.call(snapshot.handler_results.byNode, nodeKey)
    ? snapshot.handler_results.byNode[nodeKey] : snapshot.result_fields
}
export function allBatchResultFields(snapshot: BatchResultSnapshot): BatchResultField[] {
  return [...snapshot.result_fields, ...Object.values(snapshot.handler_results?.byNode ?? {}).flat(), ...(snapshot.handler_results?.posts ?? []).flatMap(post => post.fields)]
}

/** Result receipts are per entry round, so a new handler cannot inherit an earlier auto-handled seat. */
export async function batchResultManualNodes(query: BatchQuery, instanceId: string, nodeKeys: string[]): Promise<string[]> {
  const group = (await query('SELECT result_fields,handler_results FROM multitable_batch_push_groups WHERE instance_id=$1', [instanceId])).rows[0] as BatchResultSnapshot | undefined
  return group ? nodeKeys.filter(key => group.handler_results?.posts?.some(post => post.nodeKey === key) || effectiveBatchResultFields(group, key).length > 0) : nodeKeys
}
export const BATCH_RESULT_TYPES = new Set(['string', 'longText', 'number', 'boolean', 'date', 'dateTime', 'select', 'multiSelect'])
export { emptyBatchResult } from './batch-posts'

export function validBatchResultValue(type: string, value: unknown): boolean {
  if (value == null) return true
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (type === 'boolean') return typeof value === 'boolean'
  if (type === 'multiSelect') return Array.isArray(value) && value.every(item => typeof item === 'string')
  return typeof value === 'string'
}

/** Called under the approval instance lock, before consuming any handler seat. */
export async function batchResultsComplete(
  query: BatchQuery, instanceId: string, nodeKey: string, epoch: number | null, independentActorId?: string, org?: OrgBoundAccess,
): Promise<boolean> {
  const group = (await query(`SELECT g.id,g.records,g.result_fields,g.handler_results,p.sheet_id
    FROM multitable_batch_push_groups g JOIN multitable_batch_pushes p ON p.id=g.push_id
    WHERE g.instance_id=$1`, [instanceId])).rows[0] as
    (BatchResultSnapshot & { id: string; sheet_id: string; records: Array<{ id: string }> }) | undefined
  if (!group) return false
  const independent = independentActorId !== undefined
  if (group.handler_results?.posts?.some(post => post.nodeKey === nodeKey)) {
    const post = independentActorId && postFor(group, nodeKey, independentActorId)
    return !!post && epoch !== null && await postIsComplete(query, instanceId, group.id, group.records, post, epoch, org)
  }
  if (!await isSheetInsideFence(query, group.sheet_id, org ?? {})) return false
  if (!independent && !effectiveBatchResultFields(group, nodeKey).length) return true
  if (epoch === null || (independent && !independentActorId)) return false
  // In independent mode a receipt is required even for an explicit skip or a check with no columns.
  const saved = (await query(`SELECT DISTINCT record_id FROM multitable_batch_results
    WHERE group_id=$1 AND node_key=$2 AND entry_epoch=$3
    ${independent ? "AND actor_id=$4 AND request->'independent'='true'::jsonb" : ''}`,
  independent ? [group.id, nodeKey, epoch, independentActorId] : [group.id, nodeKey, epoch])).rows as Array<{ record_id: string }>
  const ids = new Set(saved.map(row => row.record_id))
  const missing = group.records.filter(row => !ids.has(row.id)).map(row => row.id)
  if (!missing.length) return true
  // Check existence without the reader's filters. Hidden rows still need a receipt.
  const live = await query('SELECT 1 FROM meta_records WHERE sheet_id=$1 AND id=ANY($2::text[]) LIMIT 1', [group.sheet_id, missing])
  return !live.rows.length
}

type ResultGroup = BatchResultSnapshot & { id: string; records: Array<{ id: string }> }
type VisibleField = { id: string; type: string }
type ResultReceipt = { record_id: string; request: { skip?: true; data: Record<string, unknown> } }
type PersonalReceipt = ResultReceipt & { operation_id: string }
type CompletedReceipt = ResultReceipt & { node_key: string; entry_epoch: number; actor_id: string }

/** Reapply today's column mask and types to the frozen bindings. Never echo the raw receipt. */
function visibleRows(group: ResultGroup, nodeKey: string, fields: VisibleField[], receipts: ResultReceipt[], actorId: string) {
  const readable = new Map(fields.map(field => [field.id, field.type]))
  const allowed = new Set((postFor(group, nodeKey, actorId)?.fields ?? effectiveBatchResultFields(group, nodeKey)).filter(field => readable.get(field.id) === field.type).map(field => field.id))
  const latest = new Map(receipts.map(receipt => [receipt.record_id, receipt]))
  return group.records.flatMap(({ id }) => {
    const receipt = latest.get(id)
    if (!receipt) return []
    const data = receipt.request.skip ? {} : Object.fromEntries(Object.entries(receipt.request.data).filter(([key]) => allowed.has(key)))
    return [{ id, ...(receipt.request.skip ? { skip: true as const } : {}), data }]
  })
}

export async function personalBatchResults(query: BatchQuery, group: ResultGroup, fields: VisibleField[], nodeKey: string, epoch: number, actorId: string) {
  const receipts = (await query(`SELECT DISTINCT ON (record_id) record_id,operation_id,request
    FROM multitable_batch_results WHERE group_id=$1 AND node_key=$2 AND entry_epoch=$3 AND actor_id=$4
    AND request->'independent'='true'::jsonb ORDER BY record_id,saved_at DESC,operation_id DESC`,
  [group.id, nodeKey, epoch, actorId])).rows as PersonalReceipt[]
  const rows = visibleRows(group, nodeKey, fields, receipts, actorId)
  const operations = new Map(receipts.map(receipt => [receipt.record_id, receipt.operation_id]))
  const saved = rows.filter(row => !row.skip)
  const post = postFor(group, nodeKey, actorId)
  return {
    independent: true as const,
    savedRecordIds: saved.map(row => row.id),
    ...(post ? { postLabel: post.label, missingRecordIds: missingPostRows(post, group.records, saved) } : {}),
    skippedRecordIds: rows.filter(row => row.skip).map(row => row.id),
    personalResults: Object.fromEntries(saved.map(row => [row.id, row.data])),
    personalOperationIds: Object.fromEntries(rows.map(row => [row.id, operations.get(row.id)!])),
  }
}

/** Only a manual handle in this exact actor's activation publishes their private draft. */
export async function completedBatchResults(query: BatchQuery, instanceId: string, group: ResultGroup, fields: VisibleField[]) {
  const receipts = (await query(`SELECT DISTINCT ON (r.entry_epoch,r.node_key,r.actor_id,r.record_id)
      r.entry_epoch,r.node_key,r.actor_id,r.record_id,r.request
    FROM multitable_batch_results r
    WHERE r.group_id=$1 AND r.request->'independent'='true'::jsonb AND EXISTS (
      SELECT 1 FROM approval_records a WHERE a.instance_id=$2 AND a.action='handle' AND a.actor_id=r.actor_id
        AND a.metadata->>'handlerWorkMode'='independent'
        AND a.metadata->>'nodeKey'=r.node_key AND a.metadata->'nodeEntryEpoch'=to_jsonb(r.entry_epoch)
        AND a.metadata->'autoHandled' IS DISTINCT FROM 'true'::jsonb
    ) ORDER BY r.entry_epoch,r.node_key,r.actor_id,r.record_id,r.saved_at DESC,r.operation_id DESC`,
  [group.id, instanceId])).rows as CompletedReceipt[]
  if (!receipts.length) return []
  const nodes = (await query(`SELECT node->>'key' AS key,node->>'name' AS name FROM approval_instances i
    JOIN approval_published_definitions d ON d.id=i.published_definition_id
    CROSS JOIN LATERAL jsonb_array_elements(d.runtime_graph->'nodes') node
    WHERE i.id=$1 AND node->>'type'='handler'`, [instanceId])).rows as Array<{ key: string; name: string }>
  const names = new Map(nodes.map(node => [node.key, node.name]))
  const seats = new Map<string, CompletedReceipt[]>()
  for (const receipt of receipts) {
    const key = JSON.stringify([receipt.entry_epoch, receipt.node_key, receipt.actor_id])
    const seat = seats.get(key)
    if (seat) seat.push(receipt)
    else seats.set(key, [receipt])
  }
  return [...seats.values()].map(seat => {
    const { node_key: nodeKey, entry_epoch: entryEpoch, actor_id: actorId } = seat[0]
    const rows = visibleRows(group, nodeKey, fields, seat, actorId)
    return { nodeKey, ...(names.get(nodeKey) ? { nodeName: names.get(nodeKey) } : {}), entryEpoch, actorId, rows }
  })
}

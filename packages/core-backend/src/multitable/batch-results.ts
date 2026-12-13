import type { BatchQuery } from './batch-push'

export interface BatchResultField { id: string; type: string; required: boolean }
export interface BatchHandlerResults { definitionId: string; byNode: Record<string, BatchResultField[]> }
export interface BatchResultSnapshot { result_fields: BatchResultField[]; handler_results?: BatchHandlerResults | null }
export function effectiveBatchResultFields(snapshot: BatchResultSnapshot, nodeKey: string): BatchResultField[] {
  return snapshot.handler_results && Object.prototype.hasOwnProperty.call(snapshot.handler_results.byNode, nodeKey)
    ? snapshot.handler_results.byNode[nodeKey] : snapshot.result_fields
}
export function allBatchResultFields(snapshot: BatchResultSnapshot): BatchResultField[] {
  return [...snapshot.result_fields, ...Object.values(snapshot.handler_results?.byNode ?? {}).flat()]
}

/** Result receipts are per entry round, so a new handler cannot inherit an earlier auto-handled seat. */
export async function batchResultManualNodes(query: BatchQuery, instanceId: string, nodeKeys: string[]): Promise<string[]> {
  const group = (await query('SELECT result_fields,handler_results FROM multitable_batch_push_groups WHERE instance_id=$1', [instanceId])).rows[0] as BatchResultSnapshot | undefined
  return group ? nodeKeys.filter(key => effectiveBatchResultFields(group, key).length > 0) : nodeKeys
}
export const BATCH_RESULT_TYPES = new Set(['string', 'longText', 'number', 'boolean', 'date', 'dateTime', 'select', 'multiSelect'])
export function emptyBatchResult(value: unknown): boolean {
  return value == null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && value.length === 0)
}

export function validBatchResultValue(type: string, value: unknown): boolean {
  if (value == null) return true
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value)
  if (type === 'boolean') return typeof value === 'boolean'
  if (type === 'multiSelect') return Array.isArray(value) && value.every(item => typeof item === 'string')
  return typeof value === 'string'
}

/** Called under the approval instance lock, before consuming any handler seat. */
export async function batchResultsComplete(query: BatchQuery, instanceId: string, nodeKey: string, epoch: number | null): Promise<boolean> {
  const group = (await query('SELECT id,records,result_fields,handler_results FROM multitable_batch_push_groups WHERE instance_id=$1', [instanceId])).rows[0] as
    (BatchResultSnapshot & { id: string; records: Array<{ id: string }> }) | undefined
  if (!group) return false
  if (!effectiveBatchResultFields(group, nodeKey).length) return true
  if (epoch === null) return false
  const saved = (await query(`SELECT DISTINCT record_id FROM multitable_batch_results
    WHERE group_id=$1 AND node_key=$2 AND entry_epoch=$3`, [group.id, nodeKey, epoch])).rows as Array<{ record_id: string }>
  const ids = new Set(saved.map(row => row.record_id))
  return group.records.every(row => ids.has(row.id))
}

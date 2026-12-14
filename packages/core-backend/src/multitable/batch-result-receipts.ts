import { z } from 'zod'
import { BatchPushError, type BatchQuery } from './batch-push'
import { BATCH_RESULT_TYPES, emptyBatchResult, validBatchResultValue, type BatchResultField } from './batch-results'
import { validateDateTimeValue } from './field-codecs'
import type { FieldMutationGuard } from './record-write-service'

const id = z.string().min(1).max(200)
export const resultSaveSchema = z.object({
  operationId: z.string().uuid(), nodeKey: id, entryEpoch: z.number().int().positive(),
  rows: z.array(z.object({
    id, version: z.number().int().min(0),
    // Reject keys Zod would otherwise drop while constructing an object, before testing for an empty skip.
    data: z.record(z.string().refine(key => key !== '__proto__'), z.unknown()),
    skip: z.literal(true).optional(), previousOperationId: z.string().uuid().toLowerCase().optional(),
  }).strict()).min(1).max(500),
}).strict()
type ResultSave = z.infer<typeof resultSaveSchema>
type ResultRow = ResultSave['rows'][number]

function invalidValue(): never {
  throw new BatchPushError(400, 'BATCH_RESULT_TYPE', '结果值与字段类型不符')
}

/** The native writer validates options and lengths. Personal receipts also need the checks
 * normally performed while applying a source patch, since they never enter that path. */
export function batchResultChanges(row: ResultRow, fields: BatchResultField[], independent: boolean, guards: Map<string, FieldMutationGuard>) {
  if (!independent && (row.skip || row.previousOperationId)) throw new BatchPushError(400, 'BATCH_RESULT_SCOPE', '当前环节不支持个人结果或跳过')
  const expected = row.skip ? [] : fields
  const allowed = new Set(expected.map(field => field.id))
  const keys = Object.keys(row.data)
  if (allowed.size !== expected.length || keys.length !== allowed.size || keys.some(key => !allowed.has(key))) {
    throw new BatchPushError(400, 'BATCH_RESULT_SCOPE', '请填写已配置的结果列，跳过时请留空')
  }
  const changes = expected.map(field => {
    const value = row.data[field.id]
    if (field.required && emptyBatchResult(value)) throw new BatchPushError(422, 'BATCH_RESULT_REQUIRED', '请填写每条记录的必填结果')
    if (!BATCH_RESULT_TYPES.has(field.type) || !validBatchResultValue(field.type, value)) invalidValue()
    if (independent && value != null && value !== '') {
      if (field.type === 'date' && !z.string().date().safeParse(value).success) invalidValue()
      if (field.type === 'dateTime') {
        try { validateDateTimeValue(value, field.id, guards.get(field.id)?.property) }
        catch { invalidValue() }
      }
      if (field.type === 'multiSelect' && Array.isArray(value) && value.some(item => !item.trim())) invalidValue()
    }
    // The native select validator represents the empty cell as ''. A nullable personal answer stays null on the receipt.
    const cell = independent && field.type === 'select' && value === null ? '' : value
    return { fieldId: field.id, value: cell, expectedVersion: row.version }
  })
  return new Map([[row.id, changes]])
}

export function prepareBatchResultReceipt(
  instanceId: string, groupId: string, actorId: string,
  input: Pick<ResultSave, 'operationId' | 'nodeKey' | 'entryEpoch'>,
  row: ResultRow,
) {
  const { operationId, nodeKey, entryEpoch } = input
  const request = JSON.stringify({ instanceId, nodeKey, entryEpoch, version: row.version, data: row.data,
    skip: row.skip, previousOperationId: row.previousOperationId })
  return {
    async replay(query: BatchQuery): Promise<boolean> {
      // The mode is a server-owned marker. All client-supplied fields must match the original request.
      const saved = (await query(`SELECT actor_id,group_id,(request - 'independent')=$3::jsonb AS matches
        FROM multitable_batch_results WHERE operation_id=$1 AND record_id=$2`,
      [operationId, row.id, request])).rows[0] as { actor_id: string; group_id: string; matches: boolean } | undefined
      if (!saved) return false
      if (!saved.matches || saved.actor_id !== actorId || saved.group_id !== groupId) throw new BatchPushError(409, 'BATCH_RESULT_REQUEST_CHANGED', '此保存请求已使用，请重新预览')
      return true
    },
    /** Requires the approval instance lock, shared with completion, transfers and other saves. */
    async insert(query: BatchQuery, independent: boolean) {
      const receipt = [operationId, row.id, groupId, nodeKey, entryEpoch, actorId, request]
      if (!independent) {
        await query(`INSERT INTO multitable_batch_results(operation_id,record_id,group_id,node_key,entry_epoch,actor_id,request)
          VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)`, receipt)
        return
      }
      // Personal saves never advance the source version. Compare the actor's last operation
      // and preserve strict order even if transactions began out of order or the clock moved.
      const prior = (await query(`SELECT operation_id,saved_at::text FROM multitable_batch_results
        WHERE group_id=$1 AND node_key=$2 AND entry_epoch=$3 AND actor_id=$4 AND record_id=$5
        AND request->'independent'='true'::jsonb ORDER BY saved_at DESC,operation_id DESC LIMIT 1`,
      [groupId, nodeKey, entryEpoch, actorId, row.id])).rows[0] as { operation_id: string; saved_at: string } | undefined
      if (prior?.operation_id !== row.previousOperationId) throw new BatchPushError(409, 'BATCH_PERSONAL_RESULT_CHANGED', '个人结果已变化，请重新读取后确认')
      await query(`INSERT INTO multitable_batch_results(operation_id,record_id,group_id,node_key,entry_epoch,actor_id,request,saved_at)
        VALUES($1,$2,$3,$4,$5,$6,$7::jsonb || '{"independent":true}'::jsonb,
          GREATEST(clock_timestamp(),$8::timestamptz + interval '1 microsecond'))`, [...receipt, prior?.saved_at ?? null])
    },
  }
}

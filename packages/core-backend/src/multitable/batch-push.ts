import { createHash, randomUUID } from 'node:crypto'
import { batchOwnerIds, type BatchWorkflowConfig } from './batch-workflow'
import type { ApprovalCreateTransactionBinding } from '../services/ApprovalProductService'
import { allBatchResultFields, type BatchResultSnapshot } from './batch-results'

export type BatchQuery = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>
export type BatchSource = { id: string; version: number; data: Record<string, unknown> }
export type BatchField = { id: string; name: string; type: string }
// Optional only while reading legacy prepared requests. New HTTP requests require a definition.
export type BatchRequest = { templateId: string; formData: Record<string, unknown>; definitionId?: string }
export type BatchGroup = {
  id: string; push_id: string; position: number; group_values: unknown[]
  records: Array<{ id: string; version: number }>; request: BatchRequest | null
  instance_id: string | null; error_code: string | null; status?: string | null
  owner_ids?: string[] | null
}
export class BatchPushError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}
/** The group no longer holds what the sender was shown: a record was deleted or a shown value changed. */
export class BatchStaleError extends BatchPushError {}

export const BATCH_GROUP_TYPES = new Set(['string', 'longText', 'number', 'boolean', 'date', 'dateTime', 'select', 'multiSelect', 'person'])

function groupValue(value: unknown): unknown {
  if (value == null || value === '' || (Array.isArray(value) && !value.length)) return null
  if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value
  if (Array.isArray(value) && value.every(item => typeof item === 'string')) return [...new Set(value)].sort()
  throw new BatchPushError(400, 'BATCH_GROUP_VALUE_INVALID', '分组字段包含无法分组的值，请先检查记录')
}

/** One record belongs to exactly one group, including multi-person / multi-select values. */
export function planBatchGroups(rows: BatchSource[], fields: BatchField[], groupFieldIds: string[]) {
  if (!rows.length || rows.length > 500 || groupFieldIds.length > 3
    || new Set(rows.map(row => row.id)).size !== rows.length
    || new Set(groupFieldIds).size !== groupFieldIds.length) throw new BatchPushError(400, 'BATCH_INVALID', '请选择 1–500 条记录和最多 3 个分组字段')
  if (groupFieldIds.some(id => !fields.some(field => field.id === id && BATCH_GROUP_TYPES.has(field.type)))) {
    throw new BatchPushError(400, 'BATCH_GROUP_FIELD_INVALID', '分组字段不可用，请重新选择')
  }
  const groups = new Map<string, { values: unknown[]; records: Array<{ id: string; version: number }> }>()
  for (const row of rows) {
    if (!Number.isSafeInteger(row.version) || row.version < 0) throw new BatchPushError(409, 'BATCH_SOURCE_CHANGED', '记录已变化，请重新预览')
    const values = groupFieldIds.map(id => groupValue(row.data[id]))
    const key = JSON.stringify(values)
    if (!groups.has(key)) groups.set(key, { values, records: [] })
    groups.get(key)!.records.push({ id: row.id, version: row.version })
  }
  if (groups.size > 100) throw new BatchPushError(400, 'BATCH_TOO_MANY_GROUPS', '分组超过 100 组，请缩小选择范围')
  return [...groups.values()]
}

export type PlanWorkflow = BatchWorkflowConfig & { automationOwned?: true }
type BatchPlanInput = { id: string; sheetId: string; actorId: string; groupFieldIds: string[]; workflowConfig?: PlanWorkflow }

function batchSelectionHash(input: BatchPlanInput, recordIds: string[]): string {
  const link = input.workflowConfig?.templateLink
  // Older operation hashes remain valid. A linked operation also pins the selected template,
  // publication, settings revision and business batch. A retry cannot substitute any of them.
  const selection: unknown[] = [input.sheetId, input.actorId, input.groupFieldIds, recordIds]
  if (link) selection.push(link.templateId, link.definitionId, link.version, link.pullBatch?.fieldId, link.pullBatch?.value)
  // A manual UUID, even from this same actor, can never stand in for a worker plan.
  if (input.workflowConfig?.automationOwned) {
    selection.push('automation', input.workflowConfig.templateId, input.workflowConfig.definitionId, input.workflowConfig.resultConfigVersion)
  }
  return createHash('sha256').update(JSON.stringify(selection)).digest('hex')
}

/** True when this operation is already saved for the same owner, sheet and selection: its preview is being repeated. */
export async function isSavedBatchPlan(query: BatchQuery, input: BatchPlanInput, recordIds: string[]): Promise<boolean> {
  const prior = (await query('SELECT actor_id, sheet_id, selection_hash FROM multitable_batch_pushes WHERE id=$1', [input.id])).rows[0] as { actor_id: string; sheet_id: string; selection_hash: string } | undefined
  return !!prior && prior.actor_id === input.actorId && prior.sheet_id === input.sheetId && prior.selection_hash === batchSelectionHash(input, recordIds)
}

export async function createBatchPlan(query: BatchQuery, input: BatchPlanInput, rows: BatchSource[], fields: BatchField[]) {
  const hash = batchSelectionHash(input, rows.map(row => row.id))
  await query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['batch-plan:' + input.id])
  const prior = (await query('SELECT actor_id, sheet_id, selection_hash FROM multitable_batch_pushes WHERE id=$1', [input.id])).rows[0] as { actor_id: string; sheet_id: string; selection_hash: string } | undefined
  if (prior) {
    const changed = () => new BatchPushError(409, 'BATCH_PLAN_CHANGED', '此批次已保存，不能更换记录或分组方式')
    if (prior.actor_id !== input.actorId || prior.sheet_id !== input.sheetId) throw changed()
    const sameSelection = prior.selection_hash === hash
    if (!input.workflowConfig?.automationOwned) {
      if (!sameSelection) throw changed()
      return
    }
    if (input.groupFieldIds.length || !rows.length) throw changed()
    // The worker has rechecked authority and live membership under its lease. Only
    // refresh the original draft, preserving order, publication and pinned request.
    const groups = (await query('SELECT id, records, instance_id FROM multitable_batch_push_groups WHERE push_id=$1 FOR UPDATE', [input.id])).rows as BatchGroup[]
    const group = groups[0]
    if (groups.length !== 1 || prior.selection_hash !== batchSelectionHash(input, group.records.map(record => record.id))) throw changed()
    if (sameSelection) {
      if (group.instance_id || group.records.every((record, i) => record.version === rows[i].version)) return
    } else {
      if (group.instance_id || group.records.length <= rows.length) throw changed()
      const live = new Set(rows.map(row => row.id))
      const retained = group.records.filter(record => live.has(record.id))
      if (retained.length !== rows.length || retained.some((record, i) => record.id !== rows[i].id)) throw changed()
    }
    const [snapshot] = planBatchGroups(rows, fields, [])
    await query('UPDATE multitable_batch_push_groups SET records=$2::jsonb,updated_at=now() WHERE id=$1 AND instance_id IS NULL', [group.id, JSON.stringify(snapshot.records)])
    if (!sameSelection) await query('UPDATE multitable_batch_pushes SET selection_hash=$2 WHERE id=$1', [input.id, hash])
    return
  }
  const groups = planBatchGroups(rows, fields, input.groupFieldIds)
  await query('INSERT INTO multitable_batch_pushes(id,sheet_id,actor_id,selection_hash,group_field_ids,workflow_config) VALUES($1,$2,$3,$4,$5::jsonb,$6::jsonb)', [input.id, input.sheetId, input.actorId, hash, JSON.stringify(input.groupFieldIds), JSON.stringify(input.workflowConfig ?? {})])
  for (const [position, group] of groups.entries()) {
    const ownerField = input.workflowConfig?.ownerFieldId
    const owners = ownerField ? batchOwnerIds(group.records.map(record => rows.find(row => row.id === record.id)?.data[ownerField])) : null
    await query('INSERT INTO multitable_batch_push_groups(id,push_id,position,group_values,records,owner_ids) VALUES($1,$2,$3,$4::jsonb,$5::jsonb,$6::jsonb)', [randomUUID(), input.id, position, JSON.stringify(group.values), JSON.stringify(group.records), owners === null ? null : JSON.stringify(owners)])
  }
}

export async function readBatchGroups(query: BatchQuery, pushId: string): Promise<BatchGroup[]> {
  return (await query(`SELECT g.*, i.status FROM multitable_batch_push_groups g
    LEFT JOIN approval_instances i ON i.id=g.instance_id WHERE g.push_id=$1 ORDER BY g.position`, [pushId])).rows as BatchGroup[]
}

/** Count each selected row once, even if several pending approvals contain it. */
export async function pendingBatchOverlaps(query: BatchQuery, sheetId: string, groupIds: string[]) {
  const rows = (await query(`WITH selected AS (
      SELECT g.id AS group_id, item->>'id' AS record_id
      FROM multitable_batch_push_groups g CROSS JOIN LATERAL jsonb_array_elements(g.records) item
      WHERE g.id=ANY($2::uuid[])
    )
    SELECT s.group_id, count(DISTINCT s.record_id)::int AS count, max(i.created_at) AS latest_sent_at
    FROM multitable_batch_pushes p
    JOIN multitable_batch_push_groups g ON g.push_id=p.id
    JOIN approval_instances i ON i.id=g.instance_id AND i.status='pending'
    CROSS JOIN LATERAL jsonb_array_elements(g.records) item
    JOIN selected s ON s.record_id=item->>'id' AND s.group_id<>g.id
    WHERE p.sheet_id=$1
    GROUP BY s.group_id`, [sheetId, groupIds])).rows as Array<{ group_id: string; count: number; latest_sent_at: Date }>
  return new Map(rows.map(row => [row.group_id, { count: row.count, latestSentAt: row.latest_sent_at.toISOString() }]))
}

// JSONB does not return keys in the order they were written. Sorted keys give the same text for the same value.
function sortedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedKeys)
  if (!value || typeof value !== 'object') return value
  return Object.fromEntries(Object.keys(value).sort().map(key => [key, sortedKeys((value as Record<string, unknown>)[key])]))
}

/**
 * Names what a page was shown: the saved record versions and the values this viewer may read. rows hold
 * those values. A recalculated formula changes a value without a new record version, so versions alone
 * are not enough. A deleted record has no values. Unlike updated_at, a failed send does not change it.
 */
export function batchGroupRevision(records: BatchGroup['records'], rows: BatchSource[]): string {
  const shown = new Map(rows.map(row => [row.id, row.data]))
  return createHash('sha256').update(JSON.stringify(records.map(record => [record.id, record.version, sortedKeys(shown.get(record.id) ?? null)]))).digest('hex')
}

class AlreadyBound extends Error {}

/** The binding and approval instance COMMIT together. A lost response / process restart cannot duplicate a group. */
export async function submitBatchGroup(query: BatchQuery, group: BatchGroup, request: BatchRequest | undefined, deps: {
  automationOwned?: boolean
  authorize: (query: BatchQuery, records: BatchGroup['records'], request: BatchRequest) => Promise<void>
  validateCreated?: (query: BatchQuery, created: { instanceId: string; orgId: string }, request: BatchRequest) => Promise<void>
  createApproval: (request: BatchRequest, binding: ApprovalCreateTransactionBinding) => Promise<unknown>
}): Promise<BatchGroup> {
  // True when this call saved the request. False when an earlier attempt had already saved the same one.
  let savedHere = false
  // The request this caller was checked for: the content it just saved, or for a retry without content the
  // one it read. Never one that another send saved in between: that one was reviewed for other contents.
  let authorized = group.request
  if (request) {
    const pinned = await query(`UPDATE multitable_batch_push_groups g SET request=$2::jsonb, updated_at=now()
      FROM (SELECT id, request FROM multitable_batch_push_groups WHERE id=$1 FOR UPDATE) prior
      WHERE g.id=prior.id AND (g.request IS NULL OR g.request=$2::jsonb
        OR (g.instance_id IS NULL AND NOT (g.request ? 'definitionId')))
      RETURNING prior.request IS DISTINCT FROM g.request AS saved_here, g.request`, [group.id, JSON.stringify(request)])
    if (!pinned.rows.length) throw new BatchPushError(409, 'BATCH_REQUEST_CHANGED', '此组的流程和填写内容已固定，请重试原请求')
    const saved = pinned.rows[0] as { saved_here: boolean; request: BatchRequest }
    savedHere = saved.saved_here
    authorized = saved.request
  }
  const load = async () => (await readBatchGroups(query, group.push_id)).find(item => item.id === group.id)!
  let current = await load()
  if (current.instance_id) return current
  if (!current.request || !authorized) throw new BatchPushError(400, 'BATCH_REQUEST_REQUIRED', '请选择流程并填写发起内容')
  // Compared with the saved request under the group lock below.
  const capturedRequest = authorized
  try {
    await deps.createApproval(capturedRequest, {
      multitableBatchGroupId: group.id,
      async lock(q) {
        await q('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', ['batch-group:' + group.id])
        const locked = (await q('SELECT *,request=$2::jsonb AS request_matches FROM multitable_batch_push_groups WHERE id=$1 FOR UPDATE', [group.id, JSON.stringify(capturedRequest)])).rows[0] as BatchGroup & { request_matches: boolean }
        if (locked.instance_id) throw new AlreadyBound()
        if (!locked.request_matches) throw new BatchPushError(409, 'BATCH_REQUEST_CHANGED', '本组发起内容已调整，请重新确认')
        await deps.authorize(q, locked.records, capturedRequest)
      },
      async bind(q, created) {
        await deps.validateCreated?.(q, created, capturedRequest)
        const configured = (await q('SELECT result_fields,handler_results FROM multitable_batch_push_groups WHERE id=$1', [group.id])).rows[0] as BatchResultSnapshot
        if (configured && allBatchResultFields(configured).length) {
          const runtime = (await q(`SELECT d.runtime_graph FROM approval_instances i JOIN approval_published_definitions d ON d.id=i.published_definition_id WHERE i.id=$1`, [created.instanceId])).rows[0] as { runtime_graph?: { nodes?: Array<{ type: string }> } } | undefined
          if (!runtime?.runtime_graph?.nodes?.some(node => node.type === 'handler')) throw new BatchPushError(400, 'BATCH_HANDLER_REQUIRED', '已配置结果列，请选择包含办理环节的流程')
        }
        await q('UPDATE multitable_batch_push_groups SET instance_id=$2,error_code=NULL,updated_at=now() WHERE id=$1 AND instance_id IS NULL', [group.id, created.instanceId])
      },
    })
  } catch (error) {
    // createApproval may fail AFTER its commit (e.g. a post-commit delivery). The journal is authoritative.
    current = await load()
    if (current.instance_id) return current
    if (error instanceof AlreadyBound) throw new BatchPushError(409, 'BATCH_BUSY', '此组正在下推，请稍后重试')
    // The worker request is immutable. A previous lease holder cannot clear
    // its replacement's request on a stale read. Only the batch records errors.
    if (deps.automationOwned) throw error
    const code = error instanceof BatchPushError ? error.code : 'BATCH_SUBMIT_FAILED'
    const invalidRequest = code === 'BATCH_WORKFLOW_VERSION_CHANGED'
      || [400, 404, 422].includes(error instanceof BatchPushError ? error.status : (error as { statusCode?: number })?.statusCode ?? 0)
    // A form this call saved was filled in for contents the group no longer holds. It is released,
    // so the sender can review the group again. A request prepared by an earlier attempt stays for its exact retry.
    const unreviewed = savedHere && error instanceof BatchStaleError
    // A permanently invalid form must remain correctable. The final request comparison above fences
    // a concurrent old attempt; a successful commit always wins and is never reset here.
    await query(`UPDATE multitable_batch_push_groups SET error_code=$2,updated_at=now(),
      request=CASE WHEN $4 THEN NULL ELSE request END
      WHERE id=$1 AND instance_id IS NULL AND request=$3::jsonb`, [group.id, code, JSON.stringify(capturedRequest), invalidRequest || unreviewed])
    throw error
  }
  return load()
}

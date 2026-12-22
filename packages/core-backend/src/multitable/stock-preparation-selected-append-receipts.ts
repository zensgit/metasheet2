import { createHash } from 'node:crypto'
import { getObjectFieldId, getObjectSheetId } from './provisioning'
import type { MultitableRecordsQueryFn } from './records'
import type { StockPreparationSelectedReductionReceipt } from './stock-preparation-selected-reduction-receipts'
import type { StockPreparationSelectedAppendInput } from './stock-preparation-selected-append'

type Scope = Pick<StockPreparationSelectedAppendInput, 'tenantId' | 'projectNo' | 'sheetId' | 'registrationId'>
export type StockPreparationSelectedAppendMember = Scope & Pick<StockPreparationSelectedAppendInput,
  'operationId' | 'sourceBatchId' | 'sourceLineId' | 'sourceVersion' | 'designUnit' | 'priorDemandId' | 'demandId'
  | 'mode' | 'sourceQuantity' | 'quantity' | 'recordKey'> & {
  recordId: string
  recordVersion: number
  currentVersion: number
  currentQuantity?: number
}
type Result = { ok: true; receipts: StockPreparationSelectedAppendMember[] }
  | { ok: false; code: 'TARGET_CHANGED' | 'RECEIPT_INVALID' | 'RECORD_CHANGED' | 'VERSION_UNVERIFIED' }
type Row = Record<string, unknown>
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.trim() === v && !v.includes('\0')
const object = (v: unknown): v is Row => !!v && typeof v === 'object' && !Array.isArray(v)
const positive = (v: unknown): v is number => Number.isSafeInteger(v) && Number(v) > 0
const integer = (v: unknown) => typeof v === 'string' && /^[1-9][0-9]*$/.test(v) ? Number(v) : v
const digest = (v: string) => createHash('sha256').update(v).digest('hex')

// Private evidence for a locked re-plan, never authorization or evidence of completion.
// One statement observes the active registration, the entire receipt set and all split keys
// together. The outer joins deliberately retain orphan records and orphan receipts.
export async function readStockPreparationSelectedAppendReceipts(
  query: MultitableRecordsQueryFn, scope: Readonly<Scope>,
  reductions: readonly StockPreparationSelectedReductionReceipt[] = [],
): Promise<Result> {
  const { tenantId, projectNo, sheetId, registrationId } = scope
  const projectId = tenantId + ':integration-core'
  const objectId = 'plm_stock_preparation_sandbox_p_' + digest(tenantId + ':' + projectNo).slice(0, 24)
  if (![tenantId, projectNo, sheetId, registrationId].every(text) || getObjectSheetId(projectId, objectId) !== sheetId) {
    return { ok: false, code: 'TARGET_CHANGED' }
  }
  const field = (name: string) => getObjectFieldId(projectId, objectId, name)
  const { rows } = await query(
    `WITH target AS (
       SELECT t.id FROM integration_stock_prep_project_target t
       JOIN plugin_multitable_object_registry r ON r.sheet_id = t.sheet_id AND r.object_id = t.object_id
       JOIN meta_sheets s ON s.id = t.sheet_id AND s.deleted_at IS NULL
       WHERE t.tenant_id = $1 AND t.project_no = $2 AND t.sheet_id = $3 AND t.id = $4 AND t.status = 'active'
         AND r.project_id = $5 AND r.object_id = $6 AND r.plugin_name = 'plugin-integration-core'
     ), receipts AS (
       SELECT operation_id, source_batch_id, source_line_id, source_version, design_unit, prior_demand_id,
              demand_id, mode, source_quantity, quantity, record_key, record_id, record_version
       FROM public.integration_stock_prep_selected_append_receipt
       WHERE tenant_id = $1 AND project_no = $2 AND sheet_id = $3 AND registration_id = $4
     ), members AS (
       SELECT a.*, m.id AS live_id, m.version AS current_version, m.data, h.snapshot
       FROM receipts a FULL JOIN (
         SELECT id, version, data FROM meta_records WHERE sheet_id = $3
           AND (data->>$7::text LIKE 'split:%' OR data->>'idempotencyKey' LIKE 'split:%')
       ) m ON m.id = a.record_id
       LEFT JOIN meta_record_revisions h ON h.sheet_id = $3 AND h.record_id = a.record_id
         AND h.version = a.record_version AND h.action = 'create' AND h.source = 'plugin'
     ) SELECT members.* FROM target LEFT JOIN members ON true ORDER BY members.record_id`,
    [tenantId, projectNo, sheetId, registrationId, projectId, objectId, field('idempotencyKey')],
  )
  if (!rows.length) return { ok: false, code: 'TARGET_CHANGED' }
  const changes = new Map<string, { sourceVersion: number; demandId: string; unit: string;
    allocation: StockPreparationSelectedReductionReceipt['allocations'][number] }[]>()
  for (const item of reductions) {
    if (item.tenantId !== tenantId || item.projectNo !== projectNo || item.registrationId !== registrationId
      || item.sheetId !== sheetId || !positive(item.sourceVersion) || !Array.isArray(item.allocations)) {
      return { ok: false, code: 'RECEIPT_INVALID' }
    }
    for (const allocation of item.allocations) {
      if (!text(allocation?.idempotencyKey)) return { ok: false, code: 'RECEIPT_INVALID' }
      if (!allocation.idempotencyKey.startsWith('split:')) continue
      const list = changes.get(allocation.recordId) ?? []
      list.push({ sourceVersion: item.sourceVersion, demandId: item.demandId, unit: item.designUnit, allocation })
      changes.set(allocation.recordId, list)
    }
  }
  const receipts: StockPreparationSelectedAppendMember[] = []
  const seen = new Set<string>()
  for (const entry of rows) {
    if (!object(entry)) return { ok: false, code: 'RECEIPT_INVALID' }
    const { operation_id: operationId, source_batch_id: sourceBatchId, source_line_id: sourceLineId, design_unit: designUnit,
      prior_demand_id: priorDemandId, demand_id: demandId, mode, record_key: recordKey, record_id: recordId,
      record_version: recordVersion, current_version: currentVersion, data, snapshot } = entry
    if (rows.length === 1 && recordId === null && entry.live_id === null) break
    const sourceVersion = integer(entry.source_version), quantity = integer(entry.quantity), sourceQuantity = integer(entry.source_quantity)
    const suffix = digest(JSON.stringify([tenantId, projectNo, sheetId, registrationId, sourceBatchId, sourceLineId]))
    if (!text(operationId) || !text(sourceBatchId) || !text(sourceLineId) || !text(designUnit) || !text(priorDemandId)
      || !text(demandId) || !text(recordId) || !text(recordKey) || !positive(sourceVersion) || !positive(quantity)
      || !positive(sourceQuantity) || seen.has(recordId) || recordKey !== `split:v1:${suffix}`
      || (mode !== 'supplement' && mode !== 'independent') || (mode === 'supplement'
        ? demandId !== priorDemandId || quantity >= sourceQuantity
        : demandId === priorDemandId || demandId !== `demand:v1:${suffix}` || quantity !== sourceQuantity)) {
      return { ok: false, code: 'RECEIPT_INVALID' }
    }
    if (entry.live_id !== recordId || !object(data)) return { ok: false, code: 'RECORD_CHANGED' }
    if (recordVersion !== 1 || !positive(currentVersion) || !object(snapshot)) return { ok: false, code: 'VERSION_UNVERIFIED' }
    let currentQuantity = quantity, version = recordVersion, batch = sourceVersion
    for (const change of changes.get(recordId) ?? []) {
      const part = change.allocation
      if (change.sourceVersion <= batch || change.demandId !== demandId || change.unit !== designUnit
        || part.idempotencyKey !== recordKey || part.componentSpec !== snapshot[field('componentSpec')]
        || part.totalQuantity !== currentQuantity || !positive(part.afterQuantity)
        || !Number.isSafeInteger(part.reduceBy) || part.reduceBy < 0 || part.afterQuantity !== currentQuantity - part.reduceBy
        || !positive(part.recordVersion) || part.recordVersion < version || part.afterVersion > currentVersion
        || part.afterVersion !== part.recordVersion + (part.reduceBy > 0 ? 1 : 0)) {
        return { ok: false, code: 'VERSION_UNVERIFIED' }
      }
      currentQuantity = part.afterQuantity
      version = part.afterVersion
      batch = change.sourceVersion
    }
    changes.delete(recordId)
    // Human fills can advance the version. Pin the material and run stamps to the create
    // revision. The append payload stores the unit on the receipt, not the material row.
    const required = ['componentSourceId', 'parentSourceId', 'componentCode', 'componentSpec', 'sourceVersion', 'path', 'lastPlmRefreshAt']
    const keys = [...required, 'depth', 'componentName', 'material', 'parentComponentCode', 'parentComponentName', 'projectNo',
      'active', 'idempotencyKey', 'lastPlmRefreshRunId', 'lastPlmRefreshDecision', 'lastPlmConflictSummary']
    if (keys.some(key => Object.hasOwn(data, key) || data[field(key)] !== snapshot[field(key)])
      || required.some(key => !text(data[field(key)])) || data[field('projectNo')] !== projectNo
      || data[field('active')] !== true || data[field('idempotencyKey')] !== recordKey
      || Object.hasOwn(data, 'totalQuantity') || snapshot[field('totalQuantity')] !== quantity
      || data[field('totalQuantity')] !== currentQuantity || data[field('lastPlmRefreshRunId')] !== operationId
      || data[field('lastPlmRefreshDecision')] !== 'add' || data[field('lastPlmConflictSummary')] !== ''
      || Object.hasOwn(data, 'designUnit') || (Object.hasOwn(data, field('designUnit')) && data[field('designUnit')] !== designUnit)) {
      return { ok: false, code: 'RECORD_CHANGED' }
    }
    seen.add(recordId)
    receipts.push({ tenantId, projectNo, sheetId, registrationId, operationId, sourceBatchId, sourceLineId, sourceVersion,
      designUnit, priorDemandId, demandId, mode, sourceQuantity, quantity, recordKey, recordId, recordVersion, currentVersion,
      ...(currentQuantity !== quantity ? { currentQuantity } : {}) })
  }
  if (changes.size) return { ok: false, code: 'RECEIPT_INVALID' }
  return { ok: true, receipts }
}

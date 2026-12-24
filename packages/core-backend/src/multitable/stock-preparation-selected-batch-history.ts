import { createHash } from 'node:crypto'
import { getObjectSheetId } from './provisioning'
import type { MultitableRecordsQueryFn } from './records'
import type { StockPreparationSelectedAppendInput } from './stock-preparation-selected-append'

type ProjectScope = Pick<StockPreparationSelectedAppendInput, 'tenantId' | 'projectNo' | 'registrationId' | 'sheetId'>

export type SelectedBatchHistoryScope = ProjectScope & {
  snapshotBatchId: string
  snapshotVersion: number
}

export type SelectedBatchHistoryReceipt = Pick<StockPreparationSelectedAppendInput,
  'operationId' | 'sourceBatchId' | 'sourceVersion' | 'sourceLineId' | 'mode' | 'sourceQuantity' | 'quantity' | 'designUnit'> & {
  recordId: string
  recordVersion: number
  committedAt: string
  comparisonBasisBatchVersion?: number
  modelChange?: { priorModel: string; receivedModel: string }
}

const text = (value: unknown): value is string => typeof value === 'string' && !!value && value === value.trim() && !value.includes('\0')
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0

function conflict(): never {
  const code = 'STOCK_PREP_SELECTED_BATCH_HISTORY_CONFLICT'
  throw Object.assign(new Error(code), { code, status: 409 })
}

async function lockBatchTarget(query: MultitableRecordsQueryFn, scope: Readonly<ProjectScope>) {
  const { tenantId, projectNo, registrationId, sheetId } = scope
  if (![tenantId, projectNo, registrationId, sheetId].every(text)) conflict()
  const projectId = tenantId + ':integration-core'
  const objectId = 'plm_stock_preparation_sandbox_p_' + createHash('sha256').update(tenantId + ':' + projectNo).digest('hex').slice(0, 24)
  if (getObjectSheetId(projectId, objectId) !== sheetId) conflict()
  const target = await query(
    `SELECT 1 FROM integration_stock_prep_project_target t
       JOIN plugin_multitable_object_registry r ON r.sheet_id = t.sheet_id AND r.object_id = t.object_id
       JOIN meta_sheets s ON s.id = t.sheet_id AND s.deleted_at IS NULL
      WHERE t.tenant_id = $1 AND t.project_no = $2 AND t.id = $3 AND t.sheet_id = $4 AND t.status = 'active'
        AND r.plugin_name = 'plugin-integration-core' AND r.project_id = $5 AND r.object_id = $6
      FOR SHARE OF t, r, s`,
    [tenantId, projectNo, registrationId, sheetId, projectId, objectId],
  )
  if (target.rows.length !== 1) conflict()
}

const pageSize = 20

// Both the original and subsequent held intakes have one immutable source
// receipt. The index must not materialize their potentially large BOM payloads.
export async function listStockPreparationProjectBatches(
  query: MultitableRecordsQueryFn, scope: Readonly<ProjectScope & { page: number }>,
) {
  const { tenantId, projectNo, registrationId, sheetId, page } = scope
  if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(page * pageSize)) conflict()
  await lockBatchTarget(query, scope)
  const { rows } = await query(
    `SELECT source_batch_id, source_version
       FROM public.integration_stock_prep_selected_source
      WHERE tenant_id = $1 AND project_no = $2 AND registration_id = $3 AND sheet_id = $4
      ORDER BY source_version DESC LIMIT $5 OFFSET $6`,
    [tenantId, projectNo, registrationId, sheetId, pageSize + 1, page * pageSize],
  )
  if (rows.length > pageSize + 1) conflict()
  const ids = new Set<string>()
  let prior = Infinity
  const batches = rows.map(raw => {
    const row = raw as Record<string, unknown>
    const snapshotBatchId = row?.source_batch_id
    const version = row?.source_version
    const snapshotVersion = typeof version === 'string' && /^[1-9]\d*$/.test(version) ? Number(version) : version
    if (!text(snapshotBatchId) || ids.has(snapshotBatchId) || !positive(snapshotVersion) || snapshotVersion >= prior) conflict()
    ids.add(snapshotBatchId)
    prior = snapshotVersion
    return { snapshotBatchId, snapshotVersion }
  })
  return {
    batches: batches.slice(0, pageSize),
    page: { index: page, next: batches.length > pageSize ? page + 1 : null },
  }
}

// The caller proves physical snapshot membership and line values. History reports the
// committed decision even if someone later edits, completes or retires the material row.
export async function readStockPreparationSelectedBatchHistory(
  query: MultitableRecordsQueryFn, scope: Readonly<SelectedBatchHistoryScope>,
): Promise<SelectedBatchHistoryReceipt[]> {
  const { tenantId, projectNo, registrationId, sheetId, snapshotBatchId, snapshotVersion } = scope
  if (!text(snapshotBatchId) || !positive(snapshotVersion)) conflict()
  await lockBatchTarget(query, scope)
  // Keep every append for this registration and physical batch in the result, including
  // orphaned or wrong-version rows. Filtering them away would produce a partial history.
  const { rows } = await query(
    `SELECT a.operation_id, a.source_line_id, a.design_unit, a.mode, a.source_quantity::double precision AS source_quantity,
            a.quantity::double precision AS quantity, a.record_id, a.record_version, a.record_key, a.committed_at, l.hold_id,
            (a.tenant_id = $3 AND a.project_no = $4 AND a.sheet_id = $5 AND a.source_version = $6) AS matches,
            (a.mode = 'supplement' AND a.prior_demand_id LIKE 'demand:v1:%') AS independent_basis,
            basis.snapshot_version AS comparison_basis_version,
            CASE WHEN a.mode = 'supplement' AND a.prior_demand_id NOT LIKE 'demand:v1:%'
              THEN h.detail->'fields'->'componentSpec' END AS model_change
       FROM public.integration_stock_prep_selected_append_receipt a
       LEFT JOIN public.integration_stock_prep_selected_hold_receipt l USING (registration_id, operation_id)
       LEFT JOIN integration_stock_prep_refresh_hold h
         ON h.id = l.hold_id AND h.fingerprint = l.hold_fingerprint AND h.tenant_id = a.tenant_id
        AND h.project_no = a.project_no AND h.sheet_id = a.sheet_id AND h.kind = 'content_change'
        AND h.status = 'resolved' AND h.resolution = 'selected_append_applied'
        AND h.detail->>'recordId' = l.prior_record_id AND h.detail->'recordVersion' = to_jsonb(l.prior_record_version)
       LEFT JOIN LATERAL (
         SELECT min(b.source_version)::double precision AS snapshot_version
           FROM public.integration_stock_prep_selected_append_receipt b
           JOIN public.integration_stock_prep_selected_hold_receipt bl USING (registration_id, operation_id)
          WHERE a.mode = 'supplement' AND a.prior_demand_id LIKE 'demand:v1:%'
            AND b.registration_id = a.registration_id AND b.tenant_id = a.tenant_id AND b.project_no = a.project_no
            AND b.sheet_id = a.sheet_id AND b.mode = 'independent' AND b.demand_id = a.prior_demand_id
            AND bl.prior_record_id = l.prior_record_id AND bl.state_id = l.state_id
            AND bl.decision_version < l.decision_version
         HAVING count(*) = 1
       ) basis ON true
      WHERE a.registration_id = $1 AND a.source_batch_id = $2
      ORDER BY a.committed_at, a.operation_id`,
    [registrationId, snapshotBatchId, tenantId, projectNo, sheetId, snapshotVersion],
  )
  const seen = new Set<string>()
  return rows.map(raw => {
    const row = raw as Record<string, unknown>
    if (row?.matches !== true) conflict()
    const { operation_id: operationId, source_line_id: sourceLineId, design_unit: designUnit, mode, source_quantity: sourceQuantity,
      quantity, record_id: recordId, record_version: recordVersion, committed_at: committedAt, hold_id: holdId } = row
    if (!text(operationId) || !text(sourceLineId) || !text(designUnit) || !text(recordId) || !text(holdId)
      || recordVersion !== 1
      || !positive(sourceQuantity) || !positive(quantity) || !(committedAt instanceof Date) || !Number.isFinite(committedAt.getTime())
      || (mode !== 'supplement' && mode !== 'independent')
      || (mode === 'supplement' ? quantity >= sourceQuantity : quantity !== sourceQuantity)) conflict()
    const suffix = createHash('sha256').update(JSON.stringify([
      tenantId, projectNo, sheetId, registrationId, snapshotBatchId, sourceLineId,
    ])).digest('hex')
    if (row.record_key !== `split:v1:${suffix}`) conflict()
    for (const [kind, id] of Object.entries({ operationId, sourceLineId, recordId, holdId })) {
      const key = `${kind}:${id}`
      if (seen.has(key)) conflict()
      seen.add(key)
    }
    const basisVersion = row.comparison_basis_version
    if (row.independent_basis === true && (!positive(basisVersion) || basisVersion >= snapshotVersion)) conflict()
    const field = row.model_change as { before?: unknown; after?: unknown } | null | undefined
    const modelChange = text(field?.before) && text(field?.after) && field.before !== field.after
      // eslint-disable-next-line no-control-regex -- archived model labels must reject embedded ASCII controls
      && !/[\u0000-\u001f\u007f]/.test(field.before + field.after)
      ? { priorModel: field.before, receivedModel: field.after }
      : undefined
    return {
      operationId, sourceBatchId: snapshotBatchId, sourceVersion: snapshotVersion, sourceLineId,
      ...(row.independent_basis === true && positive(basisVersion) ? { comparisonBasisBatchVersion: basisVersion } : {}),
      ...(modelChange && mode === 'supplement' && row.independent_basis !== true ? { modelChange } : {}),
      designUnit, mode, sourceQuantity, quantity, recordId, recordVersion, committedAt: committedAt.toISOString(),
    }
  })
}

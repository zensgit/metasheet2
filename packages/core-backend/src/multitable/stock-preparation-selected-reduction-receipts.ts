import { createHash } from 'node:crypto'
import { getObjectFieldId, getObjectSheetId } from './provisioning'
import type { MultitableRecordsQueryFn } from './records'
import type { StockPreparationSelectedHoldReceipt } from './stock-preparation-selected-hold-receipts'

export type ReductionAllocation = {
  recordId: string
  recordVersion: number
  idempotencyKey: string
  componentSpec: string
  totalQuantity: number
  reduceBy: number
  afterQuantity: number
  afterVersion: number
}

export type StockPreparationSelectedReductionReceipt = Omit<StockPreparationSelectedHoldReceipt, 'recordId' | 'recordVersion'> & {
  actorId: string
  requestDigest: string
  fingerprint: string
  demandId: string
  designUnit: string
  basis: number
  sourceQuantity: number
  requestedReduction: number
  allocations: ReductionAllocation[]
}

type Receipt = StockPreparationSelectedReductionReceipt
type Scope = Pick<Receipt, 'registrationId' | 'tenantId' | 'projectNo' | 'sheetId'>
export type ReductionHistoryScope = Scope & {
  page: number
  snapshotBatchId?: string
  snapshotVersion?: number
  mine?: true
  actorId?: string
  operationId?: string
}
const pageSize = 20
const text = (v: unknown): v is string => typeof v === 'string' && !!v && v.trim() === v && !v.includes('\0')
const positive = (v: number) => Number.isSafeInteger(v) && v > 0
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const digest = /^[0-9a-f]{64}$/

export function reductionConflict(): never {
  const code = 'STOCK_PREP_SELECTED_REDUCTION_CONFLICT'
  throw Object.assign(new Error(code), { code, status: 409 })
}

export function reductionTarget(scope: Readonly<Scope>) {
  const { tenantId, projectNo, sheetId, registrationId } = scope
  if (![tenantId, projectNo, sheetId, registrationId].every(text)) reductionConflict()
  const project = tenantId + ':integration-core'
  const object = 'plm_stock_preparation_sandbox_p_' + createHash('sha256').update(tenantId + ':' + projectNo).digest('hex').slice(0, 24)
  if (sheetId !== getObjectSheetId(project, object)) reductionConflict()
  return { project, object, field: (key: string) => getObjectFieldId(project, object, key) }
}

// Used before writing and after reading. In particular a retained row is a
// versioned part of the decision, never a zero patch or an omitted reference.
export function assertReductionReceipt(r: Receipt) {
  if (![r.tenantId, r.projectNo, r.registrationId, r.sheetId, r.actorId, r.holdId, r.holdFingerprint, r.priorRecordId,
    r.stateId, r.generationToken, r.planFingerprint, r.holdSetFingerprint, r.sourceBatchId, r.sourceLineId, r.demandId,
    r.designUnit].every(text) || !text(r.operationId) || !uuid.test(r.operationId)
    || !text(r.sourceContentDigest) || !/^[0-9a-f]{32}$/.test(r.sourceContentDigest)
    || !text(r.fingerprint) || !digest.test(r.fingerprint) || !text(r.requestDigest) || !digest.test(r.requestDigest)
    || ![r.priorRecordVersion, r.stateVersion, r.sourceVersion, r.basis, r.sourceQuantity, r.requestedReduction].every(positive)
    || !Number.isSafeInteger(r.decisionVersion) || r.decisionVersion < 0 || r.basis - r.sourceQuantity !== r.requestedReduction
    || !Array.isArray(r.allocations) || !r.allocations.length) reductionConflict()
  const ids = new Set<string>(), keys = new Set<string>()
  let basis = 0, reduction = 0
  for (const a of r.allocations) {
    if (!a || Object.keys(a).length !== 8 || ![a.recordId, a.idempotencyKey, a.componentSpec].every(text)
      || ids.has(a.recordId) || keys.has(a.idempotencyKey) || !Number.isSafeInteger(a.reduceBy) || a.reduceBy < 0
      || ![a.recordVersion, a.afterVersion, a.totalQuantity, a.afterQuantity].every(positive)
      || a.afterQuantity !== a.totalQuantity - a.reduceBy || a.afterVersion !== a.recordVersion + (a.reduceBy ? 1 : 0)
      || (a.recordId === r.priorRecordId && a.recordVersion !== r.priorRecordVersion)) reductionConflict()
    ids.add(a.recordId)
    keys.add(a.idempotencyKey)
    basis += a.totalQuantity
    reduction += a.reduceBy
  }
  if (basis !== r.basis || reduction !== r.requestedReduction || !ids.has(r.priorRecordId)
    || r.demandId.startsWith('demand:v1:')
    || r.allocations.some(a => a.idempotencyKey.startsWith('split:') === (a.recordId === r.priorRecordId))) reductionConflict()
}

// Lock even on an empty result. A missing registration or a stale batch must
// never look like a successful check that found no prior submission.
async function lockReductionTarget(query: MultitableRecordsQueryFn, scope: Readonly<Scope>, history?: ReductionHistoryScope) {
  const { tenantId, projectNo, registrationId, sheetId } = scope
  const { project, object } = reductionTarget(scope)
  const { rows } = await query(
    `SELECT 1 FROM integration_stock_prep_project_target t
       JOIN plugin_multitable_object_registry r ON r.sheet_id=t.sheet_id AND r.object_id=t.object_id
       JOIN meta_sheets l ON l.id=t.sheet_id AND l.deleted_at IS NULL
      WHERE t.id=$1 AND t.tenant_id=$2 AND t.project_no=$3 AND t.sheet_id=$4 AND t.status='active'
        AND r.project_id=$5 AND r.object_id=$6 AND r.plugin_name='plugin-integration-core'
        AND ($7::text IS NULL OR EXISTS (
          SELECT 1 FROM public.integration_stock_prep_selected_source s
           WHERE s.registration_id=t.id AND s.tenant_id=t.tenant_id AND s.project_no=t.project_no
             AND s.sheet_id=t.sheet_id AND s.source_batch_id=$7 AND s.source_version=$8
        ))
        AND (NOT $9::boolean OR NOT EXISTS (
          SELECT 1 FROM integration_stock_prep_refresh_hold h
           WHERE h.tenant_id=t.tenant_id AND h.project_no=t.project_no AND h.sheet_id=t.sheet_id
             AND h.status='resolved' AND h.resolution='selected_reduction_applied'
             AND EXISTS (SELECT 1 FROM public.integration_stock_prep_selected_source_member m
                          WHERE m.registration_id=t.id AND m.hold_id=h.id)
             AND NOT EXISTS (SELECT 1 FROM public.integration_stock_prep_selected_reduction_receipt a
                              WHERE a.registration_id=t.id AND a.hold_id=h.id)
        ))
      FOR SHARE OF t,r,l`,
    [registrationId, tenantId, projectNo, sheetId, project, object,
      history?.snapshotBatchId ?? null, history?.snapshotVersion ?? null, !!history],
  )
  if (rows.length !== 1) reductionConflict()
}

export async function findStockPreparationSelectedReduction(
  query: MultitableRecordsQueryFn, scope: Readonly<Scope & Pick<Receipt, 'actorId' | 'operationId' | 'requestDigest'>>,
) {
  const { operationId, actorId, requestDigest } = scope
  if (!text(operationId) || !uuid.test(operationId) || !text(requestDigest) || !digest.test(requestDigest)) reductionConflict()
  await lockReductionTarget(query, scope)
  const receipts = await readStockPreparationSelectedReductionReceipts(query, scope, operationId)
  if (receipts.length > 1 || (receipts.length && (receipts[0].actorId !== actorId
    || receipts[0].requestDigest !== requestDigest))) reductionConflict()
  return receipts[0] ?? null
}

export async function readStockPreparationSelectedReductionHistory(
  query: MultitableRecordsQueryFn, scope: Readonly<ReductionHistoryScope>,
) {
  const { page, snapshotBatchId, snapshotVersion, mine, actorId, operationId } = scope
  if (!Number.isSafeInteger(page) || page < 0 || !Number.isSafeInteger(page * pageSize)
    || (mine !== undefined && mine !== true)
    || (mine === true && (!text(actorId) || snapshotBatchId !== undefined || snapshotVersion !== undefined))
    || (operationId !== undefined && (mine !== true || page !== 0 || !text(operationId) || !uuid.test(operationId)))
    || ((snapshotBatchId !== undefined || snapshotVersion !== undefined)
      && (!text(snapshotBatchId) || !positive(snapshotVersion)))) reductionConflict()
  await lockReductionTarget(query, scope, scope)
  const entries = await verifiedReceipts(query, scope, operationId, scope)
  if (entries.length > (operationId === undefined ? pageSize + 1 : 1)) reductionConflict()
  const seen = new Set<string>()
  const rows = entries.map(({ receipt, committedAt }, i) => {
    const prior = entries[i - 1]?.receipt
    if (!(committedAt instanceof Date) || !Number.isFinite(committedAt.getTime())
      || (snapshotBatchId !== undefined && (receipt.sourceBatchId !== snapshotBatchId || receipt.sourceVersion !== snapshotVersion))
      || (prior && (prior.sourceVersion < receipt.sourceVersion || (prior.sourceVersion === receipt.sourceVersion
        && (prior.sourceBatchId !== receipt.sourceBatchId || prior.operationId >= receipt.operationId))))) reductionConflict()
    for (const key of ['op:' + receipt.operationId, 'hold:' + receipt.holdId, JSON.stringify([receipt.sourceBatchId, receipt.sourceLineId])]) {
      if (seen.has(key)) reductionConflict()
      seen.add(key)
    }
    return { ...receipt, committedAt: committedAt.toISOString() }
  })
  return { rows: rows.slice(0, pageSize), page: { index: page, next: rows.length > pageSize ? page + 1 : null } }
}

export async function readStockPreparationSelectedReductionReceipts(
  query: MultitableRecordsQueryFn, scope: Readonly<Scope>, operationId?: string,
): Promise<Receipt[]> {
  return (await verifiedReceipts(query, scope, operationId)).map(entry => entry.receipt)
}

// Never derive a quantity from a receipt without its exact before/after revisions.
// Later human edits are valid only if the current version has its own snapshot.
// The full join keeps orphaned decisions visible even when no split exists.
// A receipt is visible before resolution only on the checkout that inserted it.
async function verifiedReceipts(
  query: MultitableRecordsQueryFn, scope: Readonly<Scope>, operationId?: string, history?: Readonly<ReductionHistoryScope>,
) {
  const { tenantId, projectNo, registrationId, sheetId } = scope
  const { project, object, field } = reductionTarget(scope)
  if (operationId !== undefined && (!text(operationId) || !uuid.test(operationId))) reductionConflict()
  // Page before expanding allocations and joining revisions. Keep either half
  // of an inconsistent batch/version pair so verification refuses the page.
  // Scope personal reads before LIMIT so other actors cannot displace matches.
  const personalFilter = history?.mine ? 'AND d.actor_id=$20 AND ($2::uuid IS NULL OR d.operation_id=$2::uuid)' : ''
  const source = history ? `(
         SELECT d.* FROM public.integration_stock_prep_selected_reduction_receipt d
          WHERE d.registration_id=$1 ${personalFilter}
            AND ($16::text IS NULL OR d.source_batch_id=$16 OR d.source_version=$17)
          ORDER BY d.source_version DESC, d.operation_id LIMIT $18 OFFSET $19
       ) a` : `public.integration_stock_prep_selected_reduction_receipt a
       FULL JOIN (
         SELECT h.id FROM integration_stock_prep_refresh_hold h
          WHERE $2::uuid IS NULL AND h.status='resolved' AND h.resolution='selected_reduction_applied'
            AND h.tenant_id=$8 AND h.project_no=$9 AND h.sheet_id=$10
            AND EXISTS (SELECT 1 FROM public.integration_stock_prep_selected_source_member m
                         WHERE m.registration_id=$1 AND m.hold_id=h.id)
       ) resolved ON a.registration_id=$1 AND resolved.id=a.hold_id`
  const lines = 'plm_stock_preparation_bom_snapshot_line'
  const lineField = (key: string) => getObjectFieldId(project, lines, key)
  // Check the physical source from the original batch on both history and
  // exact replay. A later intake or a newer live material quantity is not
  // the source of this decision. Bulk planning verifies its own archive.
  const physicalLine = history || operationId !== undefined ? `AND (
              SELECT count(*)=1 AND bool_and(line.data->$14::text=to_jsonb(a.design_unit)
                AND line.data->$15::text=to_jsonb(a.source_quantity))
              FROM meta_records line
              JOIN meta_sheets live ON live.id=line.sheet_id AND live.deleted_at IS NULL
              JOIN plugin_multitable_object_registry owner ON owner.sheet_id=line.sheet_id AND owner.project_id=$3
                AND owner.plugin_name='plugin-integration-core' AND owner.object_id='plm_stock_preparation_bom_snapshot_line'
              WHERE line.sheet_id=$11 AND line.data->>$12::text=a.source_batch_id AND line.data->>$13::text=a.source_line_id
            )` : ''
  const { rows } = await query(
    `SELECT a.registration_id AS "registrationId", a.tenant_id AS "tenantId", a.project_no AS "projectNo",
            a.sheet_id AS "sheetId", a.actor_id AS "actorId", a.operation_id AS "operationId",
            a.request_digest AS "requestDigest", a.fingerprint, a.hold_id AS "holdId", a.hold_fingerprint AS "holdFingerprint",
            a.prior_record_id AS "priorRecordId", a.prior_record_version AS "priorRecordVersion",
            a.state_id AS "stateId", a.state_version AS "stateVersion", a.decision_version AS "decisionVersion",
            a.generation_token AS "generationToken", a.source_content_digest AS "sourceContentDigest",
            a.hold_set_fingerprint AS "holdSetFingerprint", a.plan_fingerprint AS "planFingerprint",
            a.source_batch_id AS "sourceBatchId", a.source_line_id AS "sourceLineId", a.source_version::float8 AS "sourceVersion",
            a.design_unit AS "designUnit", a.demand_id AS "demandId", a.basis::float8 AS basis,
            a.source_quantity::float8 AS "sourceQuantity", a.requested_reduction::float8 AS "requestedReduction", a.allocations,
            a.committed_at AS "committedAt",
            (a.tenant_id=$8 AND a.project_no=$9 AND a.sheet_id=$10 AND v.valid AND v.n = jsonb_array_length(a.allocations)
            ${physicalLine} AND EXISTS (
              SELECT 1 FROM integration_stock_prep_refresh_hold h
              JOIN public.integration_stock_prep_selected_source_member sm ON sm.registration_id=a.registration_id
                AND sm.state_id=a.state_id AND sm.hold_id=h.id AND sm.source_content_digest=a.source_content_digest
              JOIN public.integration_stock_prep_selected_source s USING (registration_id,state_id,occurrence_digest,source_content_digest)
              WHERE h.id=a.hold_id AND h.fingerprint=a.hold_fingerprint AND h.tenant_id=a.tenant_id AND h.project_no=a.project_no
                AND h.sheet_id=a.sheet_id AND h.kind='content_change' AND h.detail->>'recordId'=a.prior_record_id
                AND h.detail->'recordVersion'=to_jsonb(a.prior_record_version)
                AND h.detail #> '{fields,totalQuantity,after}'=to_jsonb(a.source_quantity)
                AND h.detail->>'key'=v.original_key AND h.detail #> '{fields,totalQuantity,before}'=to_jsonb(v.original_quantity)
                AND ((h.status='resolved' AND h.resolution='selected_reduction_applied' AND h.resolved_by=a.actor_id)
                  ${history ? '' : "OR (h.status='open' AND a.xmin=pg_current_xact_id_if_assigned()::xid)"})
                AND s.tenant_id=a.tenant_id AND s.sheet_id=a.sheet_id AND s.project_no=a.project_no
                AND s.source_batch_id=a.source_batch_id AND s.source_version=a.source_version
            ) AND EXISTS (
              SELECT 1 FROM integration_stock_prep_project_target t
                JOIN plugin_multitable_object_registry r ON r.sheet_id=t.sheet_id AND r.object_id=t.object_id
                JOIN meta_sheets l ON l.id=t.sheet_id AND l.deleted_at IS NULL
              WHERE t.id=a.registration_id AND t.tenant_id=a.tenant_id AND t.sheet_id=a.sheet_id
                AND t.project_no=a.project_no AND t.status='active' AND r.project_id=$3 AND r.object_id=$4
                AND r.plugin_name='plugin-integration-core'
            )) AS verified
       FROM ${source}
       CROSS JOIN LATERAL (
         SELECT count(*) AS n,
           max(x."idempotencyKey") FILTER (WHERE x."recordId"=a.prior_record_id) AS original_key,
           max(x."totalQuantity") FILTER (WHERE x."recordId"=a.prior_record_id) AS original_quantity,
           bool_and((
           b.action IN ('create','update') AND b.snapshot->>$5::text=x."idempotencyKey"
           AND b.snapshot->>$6::text=x."componentSpec" AND b.snapshot->$7::text=to_jsonb(x."totalQuantity")
           AND (x."reduceBy"=0 OR (c.action='update' AND c.source='plugin' AND c.changed_field_ids=ARRAY[$7::text]
             AND c.patch=jsonb_build_object($7::text,x."afterQuantity") AND c.snapshot=b.snapshot || c.patch))
           AND m.version >= x."afterVersion" AND l.action IN ('create','update') AND l.snapshot=m.data
         ) IS TRUE) AS valid
         FROM jsonb_to_recordset(a.allocations) AS x(
           "recordId" text, "recordVersion" integer, "afterVersion" integer, "idempotencyKey" text, "componentSpec" text,
           "totalQuantity" bigint, "reduceBy" bigint, "afterQuantity" bigint)
         LEFT JOIN meta_record_revisions b ON b.sheet_id=a.sheet_id AND b.record_id=x."recordId" AND b.version=x."recordVersion"
         LEFT JOIN meta_record_revisions c ON c.sheet_id=a.sheet_id AND c.record_id=x."recordId" AND c.version=x."afterVersion"
         LEFT JOIN meta_records m ON m.sheet_id=a.sheet_id AND m.id=x."recordId"
         LEFT JOIN meta_record_revisions l ON l.sheet_id=a.sheet_id AND l.record_id=x."recordId" AND l.version=m.version
       ) v
      WHERE (a.registration_id=$1 OR a.registration_id IS NULL) AND ($2::uuid IS NULL OR a.operation_id=$2::uuid)
      ORDER BY a.source_version ${history ? 'DESC' : 'ASC'}, a.operation_id`,
    [registrationId, operationId ?? null, project, object, field('idempotencyKey'), field('componentSpec'), field('totalQuantity'),
      tenantId, projectNo, sheetId,
      ...(physicalLine ? [getObjectSheetId(project, lines), lineField('snapshotBatchId'), lineField('snapshotLineId'),
        lineField('designUnit'), lineField('totalQuantity')] : []),
      ...(history ? [history.snapshotBatchId ?? null, history.snapshotVersion ?? null, pageSize + 1, history.page * pageSize] : []),
      ...(history?.mine ? [history.actorId] : [])],
  ).catch(error => {
    // Malformed JSON record types and out-of-range integers are archival
    // conflicts. Operational failures must still propagate to the caller.
    if (['22023', '22P02', '22003'].includes(error?.code)) reductionConflict()
    throw error
  })
  return rows.map(raw => {
    if (!raw || typeof raw !== 'object') reductionConflict()
    const { verified, committedAt, ...receipt } = raw as Receipt & { verified: boolean; committedAt: Date }
    if (verified !== true || receipt.tenantId !== tenantId || receipt.projectNo !== projectNo || receipt.sheetId !== sheetId
      || receipt.registrationId !== registrationId || (history?.mine && receipt.actorId !== history.actorId)
      || (operationId !== undefined && receipt.operationId !== operationId)) reductionConflict()
    assertReductionReceipt(receipt)
    return { receipt, committedAt }
  })
}

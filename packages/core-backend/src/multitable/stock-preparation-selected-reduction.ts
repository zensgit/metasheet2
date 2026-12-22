import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { acquireCanonicalSheetFence, assertNoActiveWriterBlock, isWriterFenceEnabled } from './canonical-sheet-fence'
import { humanWriteLockKindOfProperty } from './human-write-lock'
import { resolvePlmKeyFieldIds } from './plm-row-delete-guard'
import { assertPluginWriteFence, assertStockPreparationReplacementFence, type ResolvedPluginWriteFence } from './plugin-write-fence'
import { getObjectFieldId, getObjectSheetId } from './provisioning'
import { normalizeProperty } from './record-duplicate-guard'
import { patchRecord, type MultitableRecordsQueryFn as Query } from './records'
import { assertSheetLiveForUpdate } from './sheet-liveness'
import { projectExecutionReader } from './stock-preparation-execution-scope'
import { readStockPreparationSelectedAppendReceipts } from './stock-preparation-selected-append-receipts'
import { readStockPreparationSelectedHoldReceipts, type StockPreparationSelectedHoldBinding as Binding } from './stock-preparation-selected-hold-receipts'
import {
  assertReductionReceipt, readStockPreparationSelectedReductionReceipts, reductionConflict as conflict, reductionTarget,
  type ReductionAllocation, type StockPreparationSelectedReductionReceipt as Receipt,
} from './stock-preparation-selected-reduction-receipts'

type Proof = { determinationId: string; determinationVersion: number; unexecutedQuantity: number }
type Allocation = Omit<ReductionAllocation, 'afterQuantity' | 'afterVersion'> & Partial<Proof>
export type StockPreparationSelectedReductionInput = Pick<Receipt, 'operationId' | 'requestDigest' | 'fingerprint'
  | 'sourceLineId' | 'designUnit' | 'demandId' | 'sourceQuantity' | 'basis'> & {
  binding: Binding
  writeFence: ResolvedPluginWriteFence
  allocations: readonly Allocation[]
}
type Input = StockPreparationSelectedReductionInput
type Authorize = (q: Query, scope: Pick<Receipt, 'tenantId' | 'projectNo' | 'sheetId' | 'registrationId' | 'actorId'>) => Promise<boolean>
type Row = Record<string, unknown>
type Target = ReturnType<typeof reductionTarget>
const text = (v: unknown): v is string => typeof v === 'string' && !!v && v.trim() === v && !v.includes('\0')
const positive = (v: unknown) => Number.isSafeInteger(v) && Number(v) > 0

async function checkAuthority(query: Query, receipt: Receipt, authorize: Authorize) {
  const { tenantId, projectNo, sheetId, registrationId, actorId } = receipt
  if (process.env.MULTITABLE_STOCK_PREP_TABLE_ACTION_MVP_PERSIST_ENABLED !== 'true'
    || await authorize(query, { tenantId, projectNo, sheetId, registrationId, actorId }) !== true) {
    const code = 'STOCK_PREP_SELECTED_REDUCTION_NOT_ALLOWED'
    throw Object.assign(new Error(code), { code, status: 403 })
  }
}

// Never retain caller-owned arrays, proofs or writable field identifiers across a wait.
function snapshot(raw: Input) {
  const { writeFence, ...payload } = raw
  const input = structuredClone(payload)
  const { binding: b, allocations, ...intent } = input
  if (!b || !Array.isArray(b.holds) || !Array.isArray(b.selectedHoldIds) || !Array.isArray(b.deferredHoldIds)
    || b.selectedHoldIds.length !== 1 || !Array.isArray(allocations)
    || Object.keys(intent).some(k => !['operationId', 'requestDigest', 'fingerprint', 'sourceLineId', 'designUnit',
      'demandId', 'sourceQuantity', 'basis'].includes(k))) conflict()
  assertStockPreparationReplacementFence(b.sheetId, writeFence)
  const hold = b.holds.find(h => h.id === b.selectedHoldIds[0])
  const ids = [...b.selectedHoldIds, ...b.deferredHoldIds]
  if (!hold || new Set(ids).size !== ids.length || new Set(b.holds.map(h => h.id)).size !== ids.length
    || b.holds.length !== ids.length || !b.holds.every(h => ids.includes(h.id) && [h.id, h.recordId, h.fingerprint].every(text)
      && positive(h.recordVersion)) || b.generationToken !== writeFence.generationToken) conflict()
  const { tenantId, projectNo, sheetId, registrationId, actorId, stateId, stateVersion, decisionVersion, generationToken,
    planFingerprint, holdSetFingerprint, sourceContentDigest } = b
  const receipt: Receipt = {
    ...intent, tenantId, projectNo, sheetId, registrationId, actorId, stateId, stateVersion, decisionVersion, generationToken,
    planFingerprint, holdSetFingerprint, sourceContentDigest, sourceBatchId: b.snapshotBatchId, sourceVersion: b.snapshotVersion,
    holdId: hold.id, holdFingerprint: hold.fingerprint, priorRecordId: hold.recordId, priorRecordVersion: hold.recordVersion,
    requestedReduction: intent.basis - intent.sourceQuantity,
    allocations: allocations.map(a => {
      if (!a || Object.keys(a).some(k => !['recordId', 'recordVersion', 'idempotencyKey', 'componentSpec', 'totalQuantity',
        'reduceBy', 'determinationId', 'determinationVersion', 'unexecutedQuantity'].includes(k))) conflict()
      const { recordId, recordVersion, idempotencyKey, componentSpec, totalQuantity, reduceBy } = a
      return { recordId, recordVersion, idempotencyKey, componentSpec, totalQuantity, reduceBy,
        afterVersion: recordVersion + (reduceBy ? 1 : 0), afterQuantity: totalQuantity - reduceBy }
    }),
  }
  assertReductionReceipt(receipt)
  const originals = receipt.allocations.filter(a => !a.idempotencyKey.startsWith('split:'))
  if (originals.length !== 1 || originals[0].recordId !== hold.recordId || receipt.demandId.startsWith('demand:v1:')) conflict()
  return { receipt, binding: b, allocations, writeFence, original: originals[0] }
}

type Request = ReturnType<typeof snapshot>

// The selected decision already owns the state and lease. Pin its exact hold
// partition, historical source member, physical draft line and active registration.
async function lockDecision(query: Query, request: Request, target: Target) {
  const { receipt: r, binding, original, writeFence } = request
  const partition = Object.fromEntries(binding.holds.map(h => [h.id, [h.fingerprint, h.recordId, h.recordVersion]]))
  const lines = 'plm_stock_preparation_bom_snapshot_line'
  const lineField = (key: string) => getObjectFieldId(target.project, lines, key)
  const { rows } = await query(
    `SELECT txid_current()::text AS xid, line.data AS line
       FROM integration_stock_prep_project_target t
       JOIN plugin_multitable_object_registry p ON p.sheet_id=t.sheet_id AND p.object_id=t.object_id
       JOIN integration_stock_prep_refresh_state s ON s.tenant_id=t.tenant_id AND s.project_no=t.project_no AND s.sheet_id=t.sheet_id
       JOIN integration_stock_prep_refresh_hold h ON h.tenant_id=s.tenant_id AND h.project_no=s.project_no
         AND h.sheet_id=s.sheet_id AND h.write_scope_key=s.write_scope_key
       JOIN public.integration_stock_prep_selected_source_member sm ON sm.registration_id=t.id AND sm.state_id=s.id
         AND sm.hold_id=h.id AND sm.source_content_digest=s.last_computation_source_content_digest
       JOIN public.integration_stock_prep_selected_source a ON a.registration_id=t.id AND a.state_id=s.id
         AND a.occurrence_digest=sm.occurrence_digest AND a.source_content_digest=sm.source_content_digest
         AND a.tenant_id=t.tenant_id AND a.sheet_id=t.sheet_id AND a.project_no=t.project_no
       JOIN meta_records line ON line.sheet_id=$23 AND line.data->>$24::text=a.source_batch_id AND line.data->>$25::text=$26
      WHERE t.id=$1 AND t.tenant_id=$2 AND t.project_no=$3 AND t.sheet_id=$4 AND t.status='active'
        AND p.project_id=$5 AND p.object_id=$6 AND p.plugin_name='plugin-integration-core'
        AND s.id=$7 AND s.version=$8 AND s.decision_version=$9 AND s.last_computation_suspended IS TRUE
        AND s.last_computation_lane='small_preview' AND s.last_computation_generation_token=$10
        AND s.last_computation_source_content_digest=$11 AND s.hold_set_fingerprint=$12 AND s.write_scope_key=$27
        AND h.id=$13 AND h.fingerprint=$14 AND h.status='open' AND h.kind='content_change'
        AND h.not_confirmable_reason='needs_step5' AND h.runbook_only IS FALSE AND h.continuation_id IS NULL
        AND h.detail->>'recordId'=$15 AND h.detail->'recordVersion'=to_jsonb($16::integer) AND h.detail->>'key'=$17
        AND h.detail #> '{fields,totalQuantity,before}'=to_jsonb($18::bigint)
        AND h.detail #> '{fields,totalQuantity,after}'=to_jsonb($19::bigint)
        AND a.source_batch_id=$20 AND a.source_version=$21
        AND (SELECT jsonb_object_agg(o.id,jsonb_build_array(o.fingerprint,o.detail->'recordId',o.detail->'recordVersion'))
               FROM integration_stock_prep_refresh_hold o WHERE o.sheet_id=s.sheet_id AND o.project_no=s.project_no AND o.status='open'
              HAVING bool_and(o.tenant_id=s.tenant_id AND o.write_scope_key=s.write_scope_key AND o.kind='content_change'))=$22::jsonb
        AND current_setting('transaction_isolation')='read committed'
      FOR SHARE OF t,p,s,h,sm,a,line`,
    [r.registrationId, r.tenantId, r.projectNo, r.sheetId, target.project, target.object, r.stateId, r.stateVersion,
      r.decisionVersion, r.generationToken, r.sourceContentDigest, r.holdSetFingerprint, r.holdId, r.holdFingerprint,
      r.priorRecordId, r.priorRecordVersion, original.idempotencyKey, original.totalQuantity, r.sourceQuantity,
      r.sourceBatchId, r.sourceVersion, JSON.stringify(partition), getObjectSheetId(target.project, lines),
      lineField('snapshotBatchId'), lineField('snapshotLineId'), r.sourceLineId, writeFence.scopeKey],
  )
  const row = rows[0] as { xid: string; line: Row }
  if (rows.length !== 1 || !text(row?.xid) || !row.line || row.line[lineField('designUnit')] !== r.designUnit
    || row.line[lineField('totalQuantity')] !== r.sourceQuantity) conflict()
  return { xid: row.xid, line: (key: string) => row.line[lineField(key)] }
}

async function verifyMembership(query: Query, r: Receipt, original: ReductionAllocation) {
  const reductions = await readStockPreparationSelectedReductionReceipts(query, r)
  const appends = await readStockPreparationSelectedAppendReceipts(query, r, reductions)
  if (!appends.ok) conflict()
  const links = await readStockPreparationSelectedHoldReceipts(query, r)
  const byOperation = new Map(links.map(link => [link.operationId, link]))
  if (byOperation.size !== appends.receipts.length || links.length !== byOperation.size || links.some(l => l.holdId === r.holdId)
    || [...reductions, ...appends.receipts].some(item => item.operationId === r.operationId
      || (item.sourceBatchId === r.sourceBatchId && item.sourceLineId === r.sourceLineId))
    || reductions.some(d => d.holdId === r.holdId)) conflict()
  const digest = createHash('sha256').update(JSON.stringify([r.tenantId, r.projectNo, r.sheetId, r.registrationId,
    original.idempotencyKey, r.priorRecordId])).digest('hex')
  const anchored = appends.receipts.filter(m => byOperation.get(m.operationId)?.priorRecordId === r.priorRecordId)
    .sort((a, b) => a.sourceVersion - b.sourceVersion)
  if (r.demandId !== (anchored[0]?.priorDemandId ?? 'original:v1:' + digest)
    || (r.demandId.startsWith('original:v1:') && r.demandId !== 'original:v1:' + digest)) conflict()
  const members = appends.receipts.filter(m => m.demandId === r.demandId)
  const allocations = new Map(r.allocations.map(a => [a.recordId, a]))
  if (members.length + 1 !== allocations.size) conflict()
  for (const m of members) {
    const link = byOperation.get(m.operationId)
    const a = allocations.get(m.recordId)
    if (!link || link.priorRecordId !== r.priorRecordId || link.priorRecordVersion > r.priorRecordVersion
      || m.mode !== 'supplement' || m.sourceVersion >= r.sourceVersion || m.designUnit !== r.designUnit
      || !a || a.idempotencyKey !== m.recordKey || a.recordVersion !== m.currentVersion) conflict()
  }
  const history = reductions.filter(d => d.demandId === r.demandId)
  const latest = [...history, ...members].sort((a, b) => b.sourceVersion - a.sourceVersion)[0]
  if (latest && (latest.sourceVersion >= r.sourceVersion || latest.sourceQuantity !== r.basis)) conflict()
  const current = new Map(history.flatMap(d => d.allocations.map(a => [a.recordId, a] as const)))
  for (const a of allocations.values()) {
    const previous = current.get(a.recordId)
    if (previous && (previous.afterQuantity !== a.totalQuantity || previous.afterVersion > a.recordVersion)) conflict()
  }
}

async function lockRows(query: Query, r: Receipt, { field }: Target, line: (key: string) => unknown) {
  const fields = (await query('SELECT id,type,property FROM meta_fields WHERE sheet_id=$1 ORDER BY id FOR SHARE',
    [r.sheetId])).rows as { id: string; type: string; property: unknown }[]
  const keys = resolvePlmKeyFieldIds(fields)
  const qty = fields.find(f => f.id === field('totalQuantity'))
  const property = normalizeProperty(normalizeProperty(qty?.property)?.stockPreparation)
  if (keys.length !== 1 || keys[0] !== field('idempotencyKey') || qty?.type !== 'number'
    || humanWriteLockKindOfProperty(qty.property) !== 'plm_system' || property?.key !== false
    || property.ownership !== 'plm_system') conflict()
  const { rows } = await query(
    `SELECT id, version, data, created_by, locked FROM meta_records
      WHERE sheet_id=$1 AND (id=ANY($2::text[]) OR data->>$3::text=ANY($4::text[]) OR data->>'idempotencyKey'=ANY($4::text[]))
      ORDER BY id FOR UPDATE NOWAIT`,
    [r.sheetId, r.allocations.map(a => a.recordId), field('idempotencyKey'), r.allocations.map(a => a.idempotencyKey)],
  )
  const records = new Map((rows as { id: string; version: number; data: Row; created_by: unknown; locked: boolean }[]).map(m => [m.id, m]))
  if (records.size !== r.allocations.length || rows.length !== records.size) conflict()
  const protectedRows = new Set<string>()
  for (const a of r.allocations) {
    const m = records.get(a.recordId)
    if (!m || m.version !== a.recordVersion || m.created_by !== null || !m.data || (m.locked && a.reduceBy > 0)) conflict()
    const value = (key: string) => m.data[field(key)]
    if (['projectNo', 'active', 'componentSpec', 'idempotencyKey', 'totalQuantity', 'procurementDone', 'warehouseDone',
      'issueConfirmDate', 'actualArrivalDate'].some(key => Object.hasOwn(m.data, key))
      || value('projectNo') !== r.projectNo || value('active') !== true || value('componentSpec') !== a.componentSpec
      || value('idempotencyKey') !== a.idempotencyKey || value('totalQuantity') !== a.totalQuantity
      || value('componentCode') !== line('childDrawingNo') || value('sourceVersion') !== line('childVersion')
      || (value('componentName') ?? null) !== (line('childName') ?? null) || (value('material') ?? null) !== (line('material') ?? null)
      || (value('path') !== line('pathKey') && records.get(r.priorRecordId)?.data[field('idempotencyKey')] !== line('pathKey'))) conflict()
    const responses = [value('procurementDone'), value('warehouseDone')]
    if (responses.includes(true)) {
      if (a.reduceBy) conflict()
      protectedRows.add(a.recordId)
    } else if (responses.some(v => v != null && v !== false) || value('issueConfirmDate') != null || value('actualArrivalDate') != null) conflict()
  }
  return { records, protectedRows }
}

async function verifyEvidence(query: Query, request: Request, protectedRows: Set<string>) {
  const { receipt: r, writeFence, allocations } = request
  const { tenantId, projectNo, sheetId, registrationId, actorId, demandId } = r
  const scope = { tenantId, projectNo, sheetId, registrationId, actorId }
  const read = projectExecutionReader(query, scope, writeFence.leaseId)
  if (!read) conflict()
  // Use exactly the locks taken by changeExecutionCheck, including on zero
  // allocations. A withdrawal cannot slip in between this re-read and commit.
  const records = allocations.map(({ recordId, recordVersion }) => ({ recordId, recordVersion, demandId }))
  for (const { recordId, recordVersion } of [...records].sort((a, b) => a.recordId < b.recordId ? -1 : 1)) {
    const lock = ['stock-prep-execution', tenantId, projectNo, sheetId, registrationId, r.sourceBatchId,
      r.sourceVersion, recordId, recordVersion]
    await query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [JSON.stringify(lock)])
  }
  const facts = await read({ ...scope, snapshotBatchId: r.sourceBatchId, snapshotVersion: r.sourceVersion,
    snapshotLineId: r.sourceLineId, records, lockForReview: true })
  const byId = new Map(facts.map(f => [f.recordId, f]))
  if (byId.size !== facts.length || new Set(facts.map(f => f.determinationId)).size !== facts.length) conflict()
  const proofs = []
  for (const a of allocations) {
    const f = byId.get(a.recordId)
    if (protectedRows.has(a.recordId)) {
      if (f || a.determinationId !== undefined || a.determinationVersion !== undefined || a.unexecutedQuantity !== undefined) conflict()
      continue
    }
    if (!f || f.tenantId !== tenantId || f.projectNo !== projectNo || f.sheetId !== sheetId || f.registrationId !== registrationId
      || f.snapshotBatchId !== r.sourceBatchId || f.snapshotLineId !== r.sourceLineId || f.snapshotVersion !== r.sourceVersion
      || f.recordVersion !== a.recordVersion || f.demandId !== demandId || f.componentSpec !== a.componentSpec
      || f.totalQuantity !== a.totalQuantity || f.designUnit !== r.designUnit
      || !text(f.determinationId) || !positive(f.determinationVersion)
      || (f.state === 'completed' ? f.unexecutedQuantity !== 0 || a.reduceBy !== 0
        : f.state !== 'open' || !positive(f.unexecutedQuantity))
      || f.determinationId !== a.determinationId || f.determinationVersion !== a.determinationVersion
      || f.unexecutedQuantity !== a.unexecutedQuantity || f.unexecutedQuantity > a.totalQuantity
      || a.reduceBy > f.unexecutedQuantity) conflict()
    proofs.push({ recordId: a.recordId, determinationId: f.determinationId,
      determinationVersion: f.determinationVersion, unexecutedQuantity: f.unexecutedQuantity })
  }
  if (proofs.length !== facts.length) conflict()
  return proofs
}

// Host-private. A throw poisons the owning structured transaction. Retries read
// the old receipt through findReductionWithin and never enter this write path.
export async function reduceStockPreparationSelectedWithin(query: Query, raw: Input, authorize: Authorize): Promise<Receipt> {
  const request = snapshot(raw)
  const { receipt: r, writeFence, original } = request
  const target = reductionTarget(r)
  await assertPluginWriteFence(query, writeFence)
  const { xid, line } = await lockDecision(query, request, target)
  await acquireCanonicalSheetFence(query, r.sheetId)
  if (isWriterFenceEnabled()) await assertNoActiveWriterBlock(query, r.sheetId)
  await assertSheetLiveForUpdate(query, r.sheetId)
  await checkAuthority(query, r, authorize)
  const { records, protectedRows } = await lockRows(query, r, target, line)
  await verifyMembership(query, r, original)
  const proofs = await verifyEvidence(query, request, protectedRows)
  await checkAuthority(query, r, authorize)
  const quantity = target.field('totalQuantity')
  for (const a of r.allocations) {
    if (a.reduceBy === 0) continue
    const changes = { [quantity]: a.afterQuantity }
    const updated = await patchRecord({ query, sheetId: r.sheetId, recordId: a.recordId, expectedVersion: a.recordVersion, changes })
    if (updated.id !== a.recordId || updated.sheetId !== r.sheetId || updated.version !== a.afterVersion
      || !isDeepStrictEqual(updated.data, { ...records.get(a.recordId)?.data, ...changes })) conflict()
  }
  const saved = await query(
    `INSERT INTO public.integration_stock_prep_selected_reduction_receipt
       (registration_id,operation_id,tenant_id,project_no,sheet_id,actor_id,request_digest,fingerprint,
        hold_id,hold_fingerprint,prior_record_id,prior_record_version,state_id,state_version,decision_version,
        generation_token,source_content_digest,hold_set_fingerprint,plan_fingerprint,source_batch_id,source_line_id,
        source_version,design_unit,demand_id,basis,source_quantity,requested_reduction,allocations,execution_proofs)
     SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28,$29
      WHERE txid_current()::text=$30
     ON CONFLICT DO NOTHING RETURNING operation_id`,
    [r.registrationId, r.operationId, r.tenantId, r.projectNo, r.sheetId, r.actorId, r.requestDigest, r.fingerprint,
      r.holdId, r.holdFingerprint, r.priorRecordId, r.priorRecordVersion, r.stateId, r.stateVersion, r.decisionVersion,
      r.generationToken, r.sourceContentDigest, r.holdSetFingerprint, r.planFingerprint, r.sourceBatchId, r.sourceLineId,
      r.sourceVersion, r.designUnit, r.demandId, r.basis, r.sourceQuantity, r.requestedReduction,
      JSON.stringify(r.allocations), JSON.stringify(proofs), xid],
  )
  if (saved.rows.length !== 1 || (saved.rows[0] as Row)?.operation_id !== r.operationId) conflict()
  await checkAuthority(query, r, authorize)
  return r
}

// The plugin owns the decision and audit. It cannot accidentally commit just
// the patches and the receipt if it returns before resolving the selected hold.
export async function verifySelectedReductionCommit(query: Query, r: Receipt, authorize: Authorize) {
  const result = await query(
    `SELECT 1 FROM public.integration_stock_prep_selected_reduction_receipt a
       JOIN integration_stock_prep_refresh_hold h ON h.id=a.hold_id AND h.fingerprint=a.hold_fingerprint
         AND h.tenant_id=a.tenant_id AND h.project_no=a.project_no AND h.sheet_id=a.sheet_id
       JOIN integration_stock_prep_refresh_state s ON s.id=a.state_id AND s.sheet_id=a.sheet_id
         AND s.tenant_id=a.tenant_id AND s.project_no=a.project_no
      WHERE a.registration_id=$1 AND a.operation_id=$2 AND a.xmin=pg_current_xact_id()::xid
        AND h.status='resolved' AND h.resolution='selected_reduction_applied' AND h.resolved_by=a.actor_id
        AND s.decision_version=a.decision_version+1 AND s.settled_at IS NULL`,
    [r.registrationId, r.operationId],
  )
  if (result.rows.length !== 1) conflict()
  await checkAuthority(query, r, authorize)
}

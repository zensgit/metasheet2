import { getObjectFieldId, getObjectSheetId } from './provisioning'
import type { MultitableRecordsQueryFn } from './records'
import type { StockPreparationSelectedAppendInput, StockPreparationSelectedAppendReceipt } from './stock-preparation-selected-append'

type Scope = Pick<StockPreparationSelectedAppendInput, 'tenantId' | 'projectNo' | 'sheetId' | 'registrationId'>
type FrozenHold = { id: string; fingerprint: string; recordId: string; recordVersion: number }
export type StockPreparationSelectedHoldBinding = Scope & {
  actorId: string
  snapshotBatchId: string
  snapshotVersion: number
  stateId: string
  stateVersion: number
  decisionVersion: number
  generationToken: string
  sourceContentDigest: string
  planFingerprint: string
  holdSetFingerprint: string
  selectedHoldIds: readonly string[]
  deferredHoldIds: readonly string[]
  holds: readonly FrozenHold[]
}
export type StockPreparationSelectedHoldLinkInput = {
  binding: StockPreparationSelectedHoldBinding
  append: Omit<StockPreparationSelectedAppendInput, 'writeFence'>
  receipt: StockPreparationSelectedAppendReceipt
}
export type StockPreparationSelectedHoldReceipt = Scope & {
  holdId: string
  holdFingerprint: string
  priorRecordId: string
  priorRecordVersion: number
  sourceContentDigest: string
  stateId: string
  stateVersion: number
  decisionVersion: number
  generationToken: string
  planFingerprint: string
  holdSetFingerprint: string
  operationId: string
  sourceBatchId: string
  sourceLineId: string
  sourceVersion: number
  recordId: string
  recordVersion: number
}

function refuse(): never {
  const code = 'STOCK_PREP_SELECTED_HOLD_RECEIPT_CONFLICT'
  throw Object.assign(new Error(code), { code, status: 409 })
}

const text = (v: unknown) => typeof v === 'string' && !!v && v.trim() === v && !v.includes('\0')
const positive = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0
const nonnegative = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0

// A same-archive member can advance after a recompute re-observes its row.
// For a historical append the cutoff is its recorded decision, not a later refresh.
function verifiesArchivedAnchorVersion(
  row: Record<string, unknown>, binding: StockPreparationSelectedHoldBinding, current: boolean,
): boolean {
  const { archived_record_version: archived, anchor_version: observed } = row
  if (!positive(archived) || !positive(observed) || observed < archived) return false
  if (observed === archived) return true

  const stateVersion = current ? binding.stateVersion : row.link_state_version
  const decisionVersion = current ? binding.decisionVersion : row.link_decision_version
  const generationToken = current ? binding.generationToken : row.link_generation_token
  const { archived_state_version: archiveState, archived_decision_version: archiveDecision,
    archived_generation_token: archiveGeneration } = row
  return text(archiveGeneration) && generationToken === archiveGeneration
    && positive(stateVersion) && positive(archiveState) && stateVersion >= archiveState
    && nonnegative(decisionVersion) && nonnegative(archiveDecision) && decisionVersion >= archiveDecision
    && stateVersion - archiveState > decisionVersion - archiveDecision
}

// Only plain BOM paths with a previously created independent demand can have
// a different comparison group. The original remains the hold anchor, never a
// quantity in that group. This runs after append and before linking on the same
// transaction. A refusal rolls back the row, revision and source spend together.
async function alternateHeldKey(
  query: MultitableRecordsQueryFn, b: StockPreparationSelectedHoldBinding,
  a: StockPreparationSelectedHoldLinkInput['append'], hold: FrozenHold,
): Promise<string> {
  if (a.mode !== 'supplement' || a.priorDemandId !== a.demandId || !/^demand:v1:[a-f0-9]{64}$/.test(a.demandId)
    || !a.checks.length || a.checks.some(c => !/^split:v1:[a-f0-9]{64}$/.test(c.idempotencyKey)
      || c.recordId === hold.recordId || !positive(c.recordVersion))) refuse()
  const project = b.tenantId + ':integration-core'
  const lineObject = 'plm_stock_preparation_bom_snapshot_line'
  const lineField = (key: string) => getObjectFieldId(project, lineObject, key)
  const cell = (key: string) => a.data[a.fieldIdMap[key]]
  const rawPath = cell('path')
  let path: unknown
  try { path = JSON.parse(String(rawPath)) } catch { refuse() }
  if (!Array.isArray(path) || path.length < 2 || path.some(id => !text(id)) || new Set(path).size !== path.length
    || JSON.stringify(path) !== rawPath || cell('componentSourceId') !== path.at(-1) || cell('parentSourceId') !== path.at(-2)) refuse()
  const key = JSON.stringify({ projectNo: b.projectNo, componentSourceId: path.at(-1), parentSourceId: path.at(-2), path })
  const checks = new Map(a.checks.map(c => [c.recordId, c]))
  if (checks.size !== a.checks.length) refuse()

  // The host already checked the split rows and their immutable create revisions.
  // Rebuild the whole group from the spend ledger, including this new operation.
  // For each version prove the original member, live/closed hold, scoped archive
  // and exact physical line. A duplicate line or missing join cannot be skipped.
  const { rows } = await query(
    `SELECT a.operation_id, a.mode, a.record_id, a.record_key, a.quantity, a.source_quantity,
            a.source_version, a.source_batch_id, a.source_line_id, a.prior_demand_id,
            s.source_binding, s.source_content_digest, h.id AS hold_id, h.fingerprint,
            h.detail->'recordVersion' AS anchor_version, l.prior_record_version,
            archived.member->'recordVersion' AS archived_record_version,
            s.payload::jsonb #> '{anchor,stateVersion}' AS archived_state_version,
            s.payload::jsonb #> '{anchor,decisionVersion}' AS archived_decision_version,
            s.payload::jsonb #>> '{anchor,generationToken}' AS archived_generation_token,
            l.state_version AS link_state_version, l.decision_version AS link_decision_version,
            l.generation_token AS link_generation_token, m.data AS original, line.data AS line, split.version AS live_version
       FROM public.integration_stock_prep_selected_append_receipt a
       LEFT JOIN public.integration_stock_prep_selected_hold_receipt l
         ON l.registration_id = a.registration_id AND l.operation_id = a.operation_id
       JOIN public.integration_stock_prep_selected_source s
         ON s.registration_id = a.registration_id AND s.tenant_id = a.tenant_id AND s.project_no = a.project_no
        AND s.sheet_id = a.sheet_id AND s.source_batch_id = a.source_batch_id AND s.source_version = a.source_version
       JOIN public.integration_stock_prep_selected_source_member sm
         ON sm.state_id = s.state_id AND sm.occurrence_digest = s.occurrence_digest AND sm.source_content_digest = s.source_content_digest
       JOIN integration_stock_prep_refresh_hold h ON h.id = sm.hold_id AND h.tenant_id = s.tenant_id
        AND h.sheet_id = s.sheet_id AND h.project_no = s.project_no AND h.kind = 'content_change'
       JOIN LATERAL jsonb_array_elements(s.payload::jsonb #> '{anchor,members}') AS archived(member)
         ON archived.member @> jsonb_build_object(
           'id', h.id, 'fingerprint', h.fingerprint, 'recordId', $7::text, 'key', $10::text)
       JOIN meta_records m ON m.sheet_id = s.sheet_id AND m.id = $7 AND m.version = $8 AND m.created_by IS NULL
       JOIN meta_records split ON split.sheet_id = a.sheet_id AND split.id = a.record_id
       JOIN meta_records line ON line.sheet_id = $12 AND line.data->>($13::text) = a.source_batch_id
        AND line.data->>($14::text) = a.source_line_id
      WHERE a.registration_id = $1 AND a.tenant_id = $2 AND a.project_no = $3 AND a.sheet_id = $4
        AND a.demand_id = $5 AND a.design_unit = $6 AND s.state_id = $9 AND sm.registration_id = s.registration_id
        AND h.detail->>'recordId' = $7 AND h.detail->>'key' = $10
        AND h.detail->'fields'->'totalQuantity'->'after' = to_jsonb(a.source_quantity)
        AND h.detail->'fields'->'totalQuantity'->'before' = m.data->($16::text)
        AND NOT EXISTS (SELECT 1 FROM meta_records dupe WHERE dupe.sheet_id = m.sheet_id AND dupe.id <> m.id
          AND (dupe.data->>($17::text) = $10 OR dupe.data->>'idempotencyKey' = $10))
        AND ((a.operation_id = $11::uuid AND h.id = $15 AND h.status = 'open') OR
             (a.operation_id <> $11::uuid AND h.id = l.hold_id AND h.status = 'resolved'
              AND h.resolution = 'selected_append_applied' AND h.fingerprint = l.hold_fingerprint
              AND l.prior_record_id = $7 AND l.state_id = s.state_id AND l.source_content_digest = s.source_content_digest))
      ORDER BY a.source_version FOR SHARE OF a, s, sm, h, m, line, split`,
    [a.registrationId, a.tenantId, a.projectNo, a.sheetId, a.demandId, a.designUnit, hold.recordId,
      hold.recordVersion, b.stateId, key, a.operationId, getObjectSheetId(project, lineObject),
      lineField('snapshotBatchId'), lineField('snapshotLineId'), hold.id, a.fieldIdMap.totalQuantity, a.fieldIdMap.idempotencyKey],
  )
  if (rows.length !== checks.size + 1) refuse()
  let before = 0, version = 0, sourceBinding: unknown
  for (const [i, raw] of rows.entries()) {
    const row = raw as Record<string, unknown>
    const line = row.line as Record<string, unknown>, original = row.original as Record<string, unknown>
    const current = i === rows.length - 1
    if (!i) sourceBinding = row.source_binding
    const next = Number(row.source_version), quantity = Number(row.quantity), total = Number(row.source_quantity)
    if (!line || !original || !text(sourceBinding) || row.source_binding !== sourceBinding
      || !verifiesArchivedAnchorVersion(row, b, current)
      || !positive(next) || next <= version || !positive(quantity) || !positive(total) || before + quantity !== total
      || line[lineField('pathKey')] !== rawPath || line[lineField('designUnit')] !== a.designUnit
      || line[lineField('totalQuantity')] !== total || line[lineField('childDrawingNo')] !== cell('componentCode')
      || line[lineField('childVersion')] !== cell('sourceVersion')
      || (line[lineField('childName')] ?? null) !== (cell('componentName') ?? null)
      || (line[lineField('material')] ?? null) !== (cell('material') ?? null)
      || original[a.fieldIdMap.idempotencyKey] !== key || original[a.fieldIdMap.active] !== true
      || ['projectNo', 'componentSourceId', 'parentSourceId', 'path', 'depth', 'componentCode', 'sourceVersion']
        .some(name => original[a.fieldIdMap[name]] !== cell(name))
      || row.mode !== (i ? 'supplement' : 'independent')
      || (i ? row.prior_demand_id !== a.demandId : row.prior_demand_id === a.demandId)) refuse()
    if (current) {
      if (row.operation_id !== a.operationId || row.source_batch_id !== a.sourceBatchId || row.source_line_id !== a.sourceLineId
        || next !== a.sourceVersion || total !== a.sourceQuantity || quantity !== a.quantity || row.hold_id !== hold.id
        || row.fingerprint !== hold.fingerprint || row.anchor_version !== hold.recordVersion
        || row.source_content_digest !== b.sourceContentDigest || line[lineField('spec')] !== cell('componentSpec')) refuse()
    } else {
      const check = checks.get(String(row.record_id))
      if (!check || row.operation_id === a.operationId || row.record_key !== check.idempotencyKey
        || check.recordVersion !== row.live_version || check.totalQuantity !== quantity || check.componentSpec !== cell('componentSpec')
        || row.anchor_version !== row.prior_record_version || !positive(Number(row.anchor_version))
        || Number(row.anchor_version) > hold.recordVersion || line[lineField('spec')] !== check.componentSpec) refuse()
      checks.delete(check.recordId)
    }
    before = total
    version = next
  }
  if (checks.size) refuse()
  return key
}

// Host-private. The caller owns the lease, registration, state and sheet locks,
// verifies the complete proposal and must roll back the append on any throw.
export async function linkStockPreparationSelectedHoldReceipt(
  query: MultitableRecordsQueryFn, { binding: b, append: a, receipt: r }: StockPreparationSelectedHoldLinkInput,
): Promise<{ replayed: boolean }> {
  const ids = [...b.selectedHoldIds, ...b.deferredHoldIds]
  const hold = b.holds.find(h => h.id === b.selectedHoldIds[0])
  const check = a.checks.find(c => c.recordId === hold?.recordId)
  if (!hold || b.selectedHoldIds.length !== 1
    || new Set(ids).size !== ids.length || b.holds.length !== ids.length
    || new Set(b.holds.map(h => h.id)).size !== ids.length || !b.holds.every(h => ids.includes(h.id)
      && text(h.fingerprint) && text(h.recordId) && positive(h.recordVersion))
    || ![...ids, b.actorId, b.registrationId, b.tenantId, b.projectNo, b.sheetId, b.snapshotBatchId, b.stateId,
      b.generationToken, b.sourceContentDigest, b.holdSetFingerprint, b.planFingerprint, hold.fingerprint,
      hold.recordId, a.sourceLineId, r.recordId].every(text) || !positive(b.stateVersion) || !positive(b.snapshotVersion)
    || !positive(hold.recordVersion) || !Number.isSafeInteger(b.decisionVersion) || b.decisionVersion < 0
    || b.tenantId !== a.tenantId || b.projectNo !== a.projectNo || b.sheetId !== a.sheetId || b.actorId !== a.actorId
    || b.registrationId !== a.registrationId || b.snapshotBatchId !== a.sourceBatchId || b.snapshotVersion !== a.sourceVersion
    || (check && hold.recordVersion !== check.recordVersion) || r.recordVersion !== 1 || r.recordId === hold.recordId
    || r.operationId !== a.operationId || r.recordKey !== a.recordKey || r.demandId !== a.demandId || r.quantity !== a.quantity) refuse()

  // A prior committed append is eligible only for exact replay of its existing
  // link. Never backfill a missing link in another transaction. A uniqueness
  // violation aborts both the new row and the append that attempted to claim it.
  // Under the caller's state lock, compare every open row, including deferred
  // items. A shortened binding must never turn a partial choice into the last one.
  const heldKey = check ? check.idempotencyKey : await alternateHeldKey(query, b, a, hold)
  const partition = Object.fromEntries(b.holds.map(h => [h.id, [h.fingerprint, h.recordId, h.recordVersion]]))
  const { rows } = await query(
    `WITH verified AS (
       SELECT a.registration_id, a.operation_id, h.id AS hold_id, h.fingerprint AS hold_fingerprint,
              $5::text AS prior_record_id, $6::integer AS prior_record_version,
              s.id AS state_id, s.version AS state_version, s.decision_version,
              s.last_computation_generation_token AS generation_token,
              s.last_computation_source_content_digest AS source_content_digest,
              s.hold_set_fingerprint, $7::text AS plan_fingerprint, a.xmin = pg_current_xact_id()::xid AS fresh
       FROM public.integration_stock_prep_selected_append_receipt a
       JOIN integration_stock_prep_project_target t ON t.id = a.registration_id AND t.tenant_id = a.tenant_id
         AND t.sheet_id = a.sheet_id AND t.project_no = a.project_no AND t.status = 'active'
       JOIN integration_stock_prep_refresh_state s ON s.tenant_id = a.tenant_id AND s.sheet_id = a.sheet_id AND s.project_no = a.project_no
       JOIN integration_stock_prep_refresh_hold h ON h.tenant_id = s.tenant_id AND h.sheet_id = s.sheet_id
         AND h.project_no = s.project_no AND h.write_scope_key = s.write_scope_key
       JOIN meta_records m ON m.sheet_id = a.sheet_id AND m.id = $5 AND m.version = $6
       WHERE a.registration_id = $1 AND a.operation_id = $2 AND a.tenant_id = $3 AND a.sheet_id = $4
         AND a.project_no = $8 AND a.actor_id = $9 AND a.source_batch_id = $10 AND a.source_line_id = $11 AND a.source_version = $12
         AND a.record_id = $13 AND a.record_version = 1 AND a.record_key = $14 AND a.demand_id = $15 AND a.quantity = $16
         AND a.mode = $17 AND a.design_unit = $18 AND a.prior_demand_id = $19 AND a.source_quantity = $20
         AND s.id = $21 AND s.version = $22 AND s.decision_version = $23 AND s.last_computation_suspended IS TRUE
         AND s.last_computation_generation_token = $24 AND s.last_computation_source_content_digest = $25 AND s.hold_set_fingerprint = $26
         AND h.id = $27 AND h.fingerprint = $28 AND h.status = 'open' AND h.kind = 'content_change'
         AND h.detail->>'recordId' = $5 AND h.detail->'recordVersion' = to_jsonb($6::integer) AND h.detail->>'key' = $29
         AND (SELECT jsonb_object_agg(o.id, jsonb_build_array(o.fingerprint, o.detail->'recordId', o.detail->'recordVersion'))
                FROM integration_stock_prep_refresh_hold o
               WHERE o.sheet_id = s.sheet_id AND o.project_no = s.project_no AND o.status = 'open'
              HAVING bool_and(o.tenant_id = s.tenant_id AND o.write_scope_key = s.write_scope_key AND o.kind = 'content_change')) = $30::jsonb
       FOR SHARE OF a, t, s, h, m
     ), matched AS (
       SELECT v.* FROM verified v JOIN public.integration_stock_prep_selected_hold_receipt l
       USING (registration_id, operation_id, hold_id, hold_fingerprint, prior_record_id, prior_record_version,
              state_id, state_version, decision_version, generation_token, source_content_digest, hold_set_fingerprint, plan_fingerprint)
     ), saved AS (
       INSERT INTO public.integration_stock_prep_selected_hold_receipt
         (registration_id, operation_id, hold_id, hold_fingerprint, prior_record_id, prior_record_version,
          state_id, state_version, decision_version, generation_token, source_content_digest, hold_set_fingerprint, plan_fingerprint)
       SELECT registration_id, operation_id, hold_id, hold_fingerprint, prior_record_id, prior_record_version,
              state_id, state_version, decision_version, generation_token, source_content_digest, hold_set_fingerprint, plan_fingerprint
       FROM verified WHERE fresh AND NOT EXISTS (SELECT 1 FROM matched)
       RETURNING false AS replayed
     ) SELECT replayed FROM saved UNION ALL SELECT true FROM matched`,
    [a.registrationId, a.operationId, a.tenantId, a.sheetId, hold.recordId, hold.recordVersion, b.planFingerprint,
      a.projectNo, a.actorId, a.sourceBatchId, a.sourceLineId, a.sourceVersion, r.recordId, a.recordKey, a.demandId, a.quantity,
      a.mode, a.designUnit, a.priorDemandId, a.sourceQuantity, b.stateId, b.stateVersion, b.decisionVersion, b.generationToken,
      b.sourceContentDigest, b.holdSetFingerprint, hold.id, hold.fingerprint, heldKey, JSON.stringify(partition)],
  )
  const result = rows[0] as { replayed: boolean }
  if (rows.length !== 1 || typeof result?.replayed !== 'boolean') refuse()
  return { replayed: result.replayed }
}

// Historical, scoped to one registration lifetime. No mutable hold or target join.
export async function readStockPreparationSelectedHoldReceipts(
  query: MultitableRecordsQueryFn, scope: Readonly<Scope>,
): Promise<StockPreparationSelectedHoldReceipt[]> {
  const { registrationId, tenantId, projectNo, sheetId } = scope
  if (![registrationId, tenantId, projectNo, sheetId].every(text)) refuse()
  const { rows } = await query(
    `SELECT a.registration_id AS "registrationId", a.tenant_id AS "tenantId", a.project_no AS "projectNo", a.sheet_id AS "sheetId",
            l.hold_id AS "holdId", l.hold_fingerprint AS "holdFingerprint", l.prior_record_id AS "priorRecordId",
            l.prior_record_version AS "priorRecordVersion", l.source_content_digest AS "sourceContentDigest",
            l.state_id AS "stateId", l.state_version AS "stateVersion", l.decision_version AS "decisionVersion",
            l.generation_token AS "generationToken", l.plan_fingerprint AS "planFingerprint", l.hold_set_fingerprint AS "holdSetFingerprint",
            a.operation_id AS "operationId", a.source_batch_id AS "sourceBatchId", a.source_line_id AS "sourceLineId",
            a.source_version::double precision AS "sourceVersion", a.record_id AS "recordId", a.record_version AS "recordVersion"
       FROM public.integration_stock_prep_selected_hold_receipt l
       JOIN public.integration_stock_prep_selected_append_receipt a USING (registration_id, operation_id)
      WHERE a.registration_id = $1 AND a.tenant_id = $2 AND a.project_no = $3 AND a.sheet_id = $4
      ORDER BY a.source_version, l.hold_id`, [registrationId, tenantId, projectNo, sheetId],
  )
  return rows as StockPreparationSelectedHoldReceipt[]
}

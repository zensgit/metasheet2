import { createHash } from 'node:crypto'
import { acquireCanonicalSheetFence, assertNoActiveWriterBlock, isWriterFenceEnabled } from './canonical-sheet-fence'
import { humanWriteLockKindOfProperty } from './human-write-lock'
import { resolvePlmKeyFieldIds } from './plm-row-delete-guard'
import {
  assertPluginWriteFence, assertStockPreparationReplacementFence, type ResolvedPluginWriteFence,
} from './plugin-write-fence'
import { getObjectFieldId, getObjectSheetId } from './provisioning'
import { normalizeProperty } from './record-duplicate-guard'
import { createRecord, type MultitableRecordsQueryFn } from './records'
import { assertSheetLiveForUpdate } from './sheet-liveness'
import { readStockPreparationSelectedReductionReceipts } from './stock-preparation-selected-reduction-receipts'
import { readStockPreparationSelectedAppendReceipts } from './stock-preparation-selected-append-receipts'

const required = [
  'projectNo', 'idempotencyKey', 'componentSourceId', 'parentSourceId', 'path', 'depth', 'componentCode',
  'componentSpec', 'sourceVersion', 'totalQuantity', 'active', 'lastPlmRefreshRunId', 'lastPlmRefreshAt',
  'lastPlmRefreshDecision', 'lastPlmConflictSummary',
] as const
const optional = ['componentName', 'material', 'parentComponentCode', 'parentComponentName'] as const
// The receipt already binds designUnit in identifiers.
const receiptColumns = [...required, ...optional]
const columns = [...receiptColumns, 'designUnit']
const types: Record<string, string> = {
  depth: 'number', totalQuantity: 'number', active: 'boolean', lastPlmRefreshAt: 'date', lastPlmRefreshDecision: 'select',
}

export type StockPreparationSelectedAppendCheck = {
  recordId: string
  recordVersion: number
  idempotencyKey: string
  totalQuantity: number
  componentSpec: string
  lastPlmRefreshRunId?: string
  lastPlmRefreshAt?: string
}

export type StockPreparationSelectedAppendInput = {
  writeFence: ResolvedPluginWriteFence
  registrationId: string
  operationId: string
  tenantId: string
  projectNo: string
  sheetId: string
  actorId: string
  sourceBatchId: string
  sourceLineId: string
  sourceVersion: number
  mode: 'supplement' | 'independent'
  priorDemandId: string
  demandId: string
  recordKey: string
  designUnit: string
  sourceQuantity: number
  quantity: number
  checks: readonly StockPreparationSelectedAppendCheck[]
  fieldIdMap: Readonly<Record<string, string>>
  data: Readonly<Record<string, string | number | boolean>>
}

export type StockPreparationSelectedAppendReceipt = Pick<StockPreparationSelectedAppendInput,
  'operationId' | 'recordKey' | 'demandId' | 'quantity'> & {
  recordId: string
  recordVersion: number
  replayed: boolean
}

type Input = Readonly<StockPreparationSelectedAppendInput>
type Query = MultitableRecordsQueryFn
type Row = Record<string, unknown>
type Refusal = 'INVALID' | 'TRANSACTION_REQUIRED' | 'TARGET_CHANGED' | 'AUTHORITY_REVOKED'
  | 'SCHEMA_CHANGED' | 'CONFLICT' | 'RECORD_CHANGED' | 'RECEIPT_FAILED'

function refuse(reason: Refusal): never {
  const code = `STOCK_PREP_SELECTED_APPEND_${reason}`
  throw Object.assign(new Error(code), { code, status: reason === 'INVALID' ? 422 : reason === 'AUTHORITY_REVOKED' ? 403 : 409 })
}

const text = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value === value.trim() && !value.includes('\0')
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0
const object = (value: unknown): value is Row => !!value && typeof value === 'object' && !Array.isArray(value)
const hash = (values: unknown[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex')
const identifiers = ['registrationId', 'operationId', 'tenantId', 'projectNo', 'sheetId', 'actorId', 'sourceBatchId',
  'sourceLineId', 'priorDemandId', 'demandId', 'recordKey', 'designUnit'] as const
const inputKeys = [...identifiers, 'sourceVersion', 'mode', 'sourceQuantity', 'quantity', 'checks', 'fieldIdMap', 'data']
const checkKeys = ['recordId', 'recordVersion', 'idempotencyKey', 'totalQuantity', 'componentSpec',
  'lastPlmRefreshRunId', 'lastPlmRefreshAt'] as const

// Snapshot once, before the first await. Never accept caller-owned objects as write data after a guard.
function snapshot(raw: StockPreparationSelectedAppendInput): Input {
  if (!object(raw)) refuse('INVALID')
  const { writeFence, ...payload } = raw
  if (Object.keys(payload).some(key => !inputKeys.includes(key))) refuse('INVALID')
  let input: typeof payload
  try { input = structuredClone(payload) } catch { refuse('INVALID') }
  const { mode, checks, data, fieldIdMap: map, sourceQuantity, quantity } = input
  if (!identifiers.every(key => text(input[key]) && Buffer.byteLength(input[key]) <= 255) || !positive(input.sourceVersion)
    || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(input.operationId)
    || !positive(sourceQuantity) || !positive(quantity) || !['supplement', 'independent'].includes(mode)
    || !Array.isArray(checks) || !object(map) || !object(data)) refuse('INVALID')
  assertStockPreparationReplacementFence(input.sheetId, writeFence)
  const suffix = hash([input.tenantId, input.projectNo, input.sheetId, input.registrationId, input.sourceBatchId, input.sourceLineId])
  if (input.recordKey !== `split:v1:${suffix}` || (mode === 'supplement'
    ? !checks.length || input.demandId !== input.priorDemandId || quantity >= sourceQuantity
    : input.demandId !== `demand:v1:${suffix}` || input.demandId === input.priorDemandId || quantity !== sourceQuantity)) refuse('INVALID')

  const fields = Object.values(map)
  if (!required.every(key => Object.hasOwn(map, key)) || !Object.keys(map).every(key => columns.some(col => col === key))
    || fields.length !== new Set(fields).size || fields.length !== Object.keys(data).length
    || !fields.every(id => text(id) && Object.hasOwn(data, id))) refuse('INVALID')
  const at = data[map.lastPlmRefreshAt]
  if (!Object.keys(map).every(key => key in types || key === 'lastPlmConflictSummary' || text(data[map[key]]))
    || data[map.projectNo] !== input.projectNo || data[map.idempotencyKey] !== input.recordKey
    || data[map.totalQuantity] !== quantity || data[map.active] !== true
    || (Object.hasOwn(map, 'designUnit') && data[map.designUnit] !== input.designUnit)
    || data[map.lastPlmRefreshRunId] !== input.operationId || data[map.lastPlmRefreshDecision] !== 'add'
    || data[map.lastPlmConflictSummary] !== '' || !text(at) || !Number.isFinite(Date.parse(at))
    || new Date(at).toISOString() !== at) refuse('INVALID')
  let path: unknown
  try { path = JSON.parse(String(data[map.path])) } catch { refuse('INVALID') }
  if (!Array.isArray(path) || path.length < 2 || !path.every(text) || new Set(path).size !== path.length
    || JSON.stringify(path) !== data[map.path] || path.length - 1 !== data[map.depth]
    || path.at(-1) !== data[map.componentSourceId] || path.at(-2) !== data[map.parentSourceId]) refuse('INVALID')

  const ids = new Set<string>(), keys = new Set<string>()
  for (const check of checks) {
    if (!object(check) || Object.keys(check).some(key => !checkKeys.some(col => col === key))
      || !text(check.recordId) || !positive(check.recordVersion) || !text(check.idempotencyKey)
      || !positive(check.totalQuantity) || !text(check.componentSpec)
      || ids.has(check.recordId) || keys.has(check.idempotencyKey)) refuse('INVALID')
    const position = { projectNo: input.projectNo, componentSourceId: path.at(-1), parentSourceId: path.at(-2), path }
    const stamped = 'lastPlmRefreshRunId' in check || 'lastPlmRefreshAt' in check
    if (stamped && (!text(check.lastPlmRefreshRunId) || !text(check.lastPlmRefreshAt))) refuse('INVALID')
    if (check.idempotencyKey.startsWith('split:')) {
      // Syntax only. The host proves membership against the locked receipt history below.
      if (!/^split:v1:[a-f0-9]{64}$/.test(check.idempotencyKey)) refuse('INVALID')
    } else if (stamped) {
      let chain: unknown
      try { chain = JSON.parse(check.idempotencyKey)?.relationshipConfigs } catch { refuse('INVALID') }
      if (!Array.isArray(chain) || chain.length !== path.length - 1 || !chain.every(text)
        || JSON.stringify({ ...position, relationshipConfigs: chain }) !== check.idempotencyKey) refuse('INVALID')
    } else {
      const base = JSON.stringify(position)
      if (check.idempotencyKey !== base && !(check.idempotencyKey.startsWith(base)
        && /^::duplicate:sourceDetail:sha16:[a-f0-9]{16}$/.test(check.idempotencyKey.slice(base.length)))) refuse('INVALID')
    }
    ids.add(check.recordId)
    keys.add(check.idempotencyKey)
    Object.freeze(check)
  }
  Object.freeze(checks)
  Object.freeze(map)
  Object.freeze(data)
  return Object.freeze({ ...input, writeFence })
}

// Field order, check order, lease renewal and the host's planning clock are not business changes.
function fingerprint(input: Input): string {
  const checks = [...input.checks]
    .sort((a, b) => a.recordId < b.recordId ? -1 : a.recordId > b.recordId ? 1 : 0)
    .map(check => checkKeys.map(key => check[key]))
  const cells = receiptColumns.map(key => [key, input.fieldIdMap[key],
    key === 'lastPlmRefreshAt' ? null : input.data[input.fieldIdMap[key]]])
  return hash(['stock-prep/selected-append/v1', ...identifiers.map(key => input[key]), input.mode,
    input.sourceVersion, input.sourceQuantity, input.quantity, checks, cells])
}

type Target = { project_id: string; object_id: string; xid: string }

async function lockTarget(query: Query, input: Input): Promise<Target> {
  await assertPluginWriteFence(query, input.writeFence)
  const tx = (await query("SELECT txid_current()::text AS xid, current_setting('transaction_isolation') AS isolation")).rows[0] as Row
  if (!text(tx?.xid) || tx.isolation !== 'read committed') refuse('TRANSACTION_REQUIRED')
  const result = await query(
    `SELECT r.project_id, r.object_id, txid_current()::text AS xid
       FROM integration_stock_prep_project_target t
       JOIN plugin_multitable_object_registry r ON r.sheet_id = t.sheet_id AND r.object_id = t.object_id
      WHERE t.tenant_id = $1 AND t.project_no = $2 AND t.id = $3 AND t.sheet_id = $4
        AND t.status = 'active' AND r.plugin_name = 'plugin-integration-core'
      FOR SHARE OF t, r`,
    [input.tenantId, input.projectNo, input.registrationId, input.sheetId],
  )
  const target = result.rows[0] as Target
  const projectHash = createHash('sha256').update(input.tenantId + ':' + input.projectNo).digest('hex').slice(0, 24)
  if (result.rows.length !== 1 || target?.project_id !== input.tenantId + ':integration-core'
    || target.object_id !== 'plm_stock_preparation_sandbox_p_' + projectHash
    || getObjectSheetId(target.project_id, target.object_id) !== input.sheetId) refuse('TARGET_CHANGED')
  if (target.xid !== tx.xid) refuse('TRANSACTION_REQUIRED')
  await acquireCanonicalSheetFence(query, input.sheetId)
  if (isWriterFenceEnabled()) await assertNoActiveWriterBlock(query, input.sheetId)
  await assertSheetLiveForUpdate(query, input.sheetId)
  return target
}

async function lockFields(query: Query, input: Input, target: Target) {
  // Order and pin the actual schema, including other key declarations. No link, computed,
  // human-preserved or custom field can enter the create payload, even under an aliased map.
  const fields = (await query('SELECT id, type, property FROM meta_fields WHERE sheet_id = $1 ORDER BY id FOR SHARE',
    [input.sheetId])).rows as Array<{ id: string; type: string; property: unknown }>
  const byId = new Map(fields.map(field => [field.id, field]))
  const ids: Record<string, string> = {}
  const data = { ...input.data }
  for (const key of columns) {
    const id = getObjectFieldId(target.project_id, target.object_id, key)
    ids[key] = id
    if (!Object.hasOwn(input.fieldIdMap, key)) continue
    if (input.fieldIdMap[key] !== id) refuse('SCHEMA_CHANGED')
    const field = byId.get(id)
    // Project bindings derive ids even for columns missing from older sheets.
    if (key === 'designUnit' && !field) {
      delete data[id]
      continue
    }
    const stanza = normalizeProperty(normalizeProperty(field?.property)?.stockPreparation)
    if (field?.type !== (types[key] ?? 'string')
      || humanWriteLockKindOfProperty(field.property) !== 'plm_system' || stanza?.ownership !== 'plm_system'
      || stanza.key !== (key === 'idempotencyKey')) refuse('SCHEMA_CHANGED')
  }
  const keys = resolvePlmKeyFieldIds(fields)
  if (keys.length !== 1 || keys[0] !== ids.idempotencyKey) refuse('SCHEMA_CHANGED')
  return { ids, data: Object.freeze(data) }
}

// The authority callback binds the original rows to the demand and source occurrence.
// Independently require a one-to-one match for every split, using this transaction's
// registration, live records and create revisions. Never accept a caller-supplied receipt.
async function checkAppendHistory(query: Query, input: Input): Promise<void> {
  const reductions = await readStockPreparationSelectedReductionReceipts(query, input)
  if (reductions.some(r => r.operationId === input.operationId
    || (r.sourceBatchId === input.sourceBatchId && r.sourceLineId === input.sourceLineId))) refuse('CONFLICT')
  const history = await readStockPreparationSelectedAppendReceipts(query, input, reductions)
  if (!history.ok) refuse('CONFLICT')
  const members = history.receipts.filter(member => member.demandId === input.priorDemandId)
    .sort((a, b) => a.sourceVersion - b.sourceVersion)
  const splits = new Map<string, StockPreparationSelectedAppendCheck>()
  let existing = 0
  for (const check of input.checks) {
    if (check.idempotencyKey.startsWith('split:')) splits.set(check.recordId, check)
    else existing += check.totalQuantity
  }
  if (splits.size !== members.length) refuse('CONFLICT')
  const decreases = reductions.filter(r => r.demandId === input.priorDemandId)
  const base = input.checks.filter(check => !splits.has(check.recordId))
  const active = new Map(base.map(check => [check.recordId, check]))
  for (const event of decreases) {
    for (const part of event.allocations) if (active.has(part.recordId)) existing += part.reduceBy
  }
  let previousVersion = 0
  for (const member of [...members, ...decreases].sort((a, b) => a.sourceVersion - b.sourceVersion)) {
    if (member.designUnit !== input.designUnit || member.sourceBatchId === input.sourceBatchId
      || member.sourceVersion >= input.sourceVersion || member.sourceVersion <= previousVersion) refuse('CONFLICT')
    if ('allocations' in member) {
      if (member.basis !== existing || active.size !== member.allocations.length
        || member.allocations.some(part => {
          const check = active.get(part.recordId)
          return !check || check.idempotencyKey !== part.idempotencyKey || check.componentSpec !== part.componentSpec
            || check.recordVersion < part.afterVersion
        })) refuse('CONFLICT')
    } else {
      const check = splits.get(member.recordId)
      if (!check || check.idempotencyKey !== member.recordKey || check.recordVersion !== member.currentVersion
        || check.totalQuantity !== (member.currentQuantity ?? member.quantity)
        || existing + member.quantity !== member.sourceQuantity) refuse('CONFLICT')
      active.set(member.recordId, check)
    }
    existing = member.sourceQuantity
    previousVersion = member.sourceVersion
  }
}

async function lockAndCheckRows(query: Query, input: Input, ids: Record<string, string>): Promise<void> {
  const checks = new Map(input.checks.map(check => [check.recordId, check]))
  // Include any second copy of a bound key, or an unreceipted copy of the proposed split key.
  const keys = [input.recordKey, ...input.checks.map(check => check.idempotencyKey)]
  const records = (await query(
    `SELECT id, version, created_by, data FROM meta_records
      WHERE sheet_id = $1 AND (id = ANY($2::text[]) OR data->>$3::text = ANY($4::text[])
        OR data->>'idempotencyKey' = ANY($4::text[]))
      ORDER BY id FOR UPDATE`,
    [input.sheetId, [...checks.keys()], ids.idempotencyKey, keys],
  )).rows as Array<{ id: string; version: number; created_by: unknown; data: Row }>
  if (records.length !== checks.size) refuse('RECORD_CHANGED')
  let existing = 0
  for (const { id, version, created_by: creator, data } of records) {
    const check = checks.get(id)
    if (!check || check.recordVersion !== version || creator !== null || !object(data)
      || columns.some(key => Object.hasOwn(data, key))
      || data[ids.idempotencyKey] !== check.idempotencyKey || data[ids.active] !== true
      || data[ids.componentSpec] !== check.componentSpec || data[ids.totalQuantity] !== check.totalQuantity
      || ['projectNo', 'componentSourceId', 'parentSourceId', 'path', 'depth', 'componentCode', 'sourceVersion',
        'componentName', 'material'].some(key => (data[ids[key]] ?? null) !== (input.data[ids[key]] ?? null))
      || (check.lastPlmRefreshRunId !== undefined && (data[ids.lastPlmRefreshRunId] !== check.lastPlmRefreshRunId
        || data[ids.lastPlmRefreshAt] !== check.lastPlmRefreshAt))) refuse('RECORD_CHANGED')
    checks.delete(id)
    existing += check.totalQuantity
    if (!Number.isSafeInteger(existing)) refuse('RECORD_CHANGED')
  }
  if (checks.size || !Number.isSafeInteger(existing + input.quantity)
    || (input.mode === 'supplement' && existing + input.quantity !== input.sourceQuantity)) refuse('RECORD_CHANGED')
}

function receipt(input: Input, recordId: string, recordVersion: number, replayed: boolean): StockPreparationSelectedAppendReceipt {
  const { operationId, recordKey, demandId, quantity } = input
  return { operationId, recordKey, demandId, quantity, recordId, recordVersion, replayed }
}

async function readReceipt(query: Query, input: Input, digest: string): Promise<StockPreparationSelectedAppendReceipt | null> {
  // Replay only the exact operation. Later supplements have their own source and receipt.
  const result = await query(
    `SELECT operation_id, request_fingerprint, tenant_id, project_no, sheet_id, actor_id,
            source_batch_id, source_line_id, source_version, mode, design_unit, source_quantity,
            prior_demand_id, demand_id, record_id, record_version, record_key, quantity
       FROM public.integration_stock_prep_selected_append_receipt
      WHERE registration_id = $1 AND (operation_id = $2::uuid OR (source_batch_id = $3 AND source_line_id = $4))
      FOR SHARE`,
    [input.registrationId, input.operationId, input.sourceBatchId, input.sourceLineId],
  )
  if (!result.rows.length) return null
  const row = result.rows[0] as Row
  if (result.rows.length !== 1 || row.operation_id !== input.operationId || row.request_fingerprint !== digest
    || row.tenant_id !== input.tenantId || row.project_no !== input.projectNo || row.sheet_id !== input.sheetId
    || row.actor_id !== input.actorId || row.source_batch_id !== input.sourceBatchId || row.source_line_id !== input.sourceLineId
    || Number(row.source_version) !== input.sourceVersion || row.mode !== input.mode || row.design_unit !== input.designUnit
    || Number(row.source_quantity) !== input.sourceQuantity || row.prior_demand_id !== input.priorDemandId
    || row.record_key !== input.recordKey || row.demand_id !== input.demandId
    || Number(row.quantity) !== input.quantity || !text(row.record_id) || !positive(row.record_version)) refuse('CONFLICT')
  return receipt(input, row.record_id, row.record_version, true)
}

/**
 * Host-private. The transaction owner must roll back on any throw. Its trusted authority
 * callback must lock and verify the current actor, selection, source/version and complete
 * demand membership on this transaction. Recheck after any waits and before returning
 * (the final check can see this operation's own insert). Neither entrypoint is a plugin API.
 *
 * Order: resolved lease → active registration/owner → canonical sheet fence + live sheet
 * → authority → fields → replay → split history → bound rows. createRecord re-enters the same sheet
 * fence and records its normal revision. No existing business row is changed.
 */
export async function appendStockPreparationSelectedWithin(
  query: Query, raw: StockPreparationSelectedAppendInput,
  authorize: (query: Query, input: Input) => Promise<boolean>,
): Promise<StockPreparationSelectedAppendReceipt> {
  const input = snapshot(raw)
  const checkAuthority = async () => {
    if (typeof authorize !== 'function' || await authorize(query, input) !== true) refuse('AUTHORITY_REVOKED')
  }
  const target = await lockTarget(query, input)
  await checkAuthority()
  const { ids, data } = await lockFields(query, input, target)
  const digest = fingerprint(input)
  const replay = await readReceipt(query, input, digest)
  if (replay) {
    await checkAuthority()
    return replay
  }
  await checkAppendHistory(query, input)
  await lockAndCheckRows(query, input, ids)
  const created = await createRecord({ query, sheetId: input.sheetId, data })
  if (!text(created.id) || created.sheetId !== input.sheetId || created.version !== 1
    || !Object.keys(data).every(key => created.data[key] === data[key])) refuse('RECEIPT_FAILED')

  // A uniqueness error must abort the transaction including the new record and its revision.
  const saved = await query(
    `INSERT INTO public.integration_stock_prep_selected_append_receipt
      (registration_id, operation_id, tenant_id, project_no, sheet_id, actor_id, request_fingerprint,
       source_batch_id, source_line_id, source_version, mode, design_unit, prior_demand_id, demand_id,
       record_key, record_id, record_version, source_quantity, quantity)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19)
     RETURNING record_id`,
    [input.registrationId, input.operationId, input.tenantId, input.projectNo, input.sheetId, input.actorId, digest,
      input.sourceBatchId, input.sourceLineId, input.sourceVersion, input.mode, input.designUnit, input.priorDemandId,
      input.demandId, input.recordKey, created.id, created.version, input.sourceQuantity, input.quantity],
  )
  if (saved.rows.length !== 1 || (saved.rows[0] as Row)?.record_id !== created.id) refuse('RECEIPT_FAILED')
  await checkAuthority()
  return receipt(input, created.id, created.version, false)
}

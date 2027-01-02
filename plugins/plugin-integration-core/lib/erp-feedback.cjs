'use strict'

// ---------------------------------------------------------------------------
// ERP feedback writeback - plugin-integration-core
//
// Normalizes target adapter responses into user-visible staging fields. The
// write layer is deliberately injected so tests and non-multitable deployments
// can exercise the same semantics without coupling this module to K3 WISE or a
// live multitable runtime.
// ---------------------------------------------------------------------------

const {
  GOVERNED_SHEET_WRITE_CODES,
  StockPreparationGovernedSheetWriteError,
  assertProbeWiredFor,
  isStockPreparationNamespaceObjectId,
} = require('./stock-preparation-governed-sheet-probe.cjs')
const { MACHINE_WRITEBACK_FIELD_IDS } = require('./stock-preparation-templates.cjs')
const { assertSheetsOfTenant } = require('./multitable-sheet-org.cjs')
const { createTargetLookupCheck, sheetReadRefusal } = require('./multitable-sheet-read-authority.cjs')
const { SANITIZATION_MARKER_PATTERN } = require('./payload-redaction.cjs')
const {
  MACHINE_COLUMN_WRITE_CODES,
  assertNoMachineKeyField,
  fenceVersionOf,
  isHostVersionConflict,
  machineColumnKeySet,
  omitMachineColumns,
  resolveRegisteredSheetMachineColumns,
} = require('./generic-writer-machine-columns.cjs')

// D2 (switch-on precondition for the YiDa issue-confirm write-back, register R-96): on a STOCK-PREP TARGET (a
// provisioning object id in the stock-prep namespace, or a sheet the governed-sheet probe reports as registered) the
// feedback writer never sends a machine write-back column (MACHINE_WRITEBACK_FIELD_IDS) — not on an update, not on a
// create (round 2, F1) — and the strip set includes the physical ids the REGISTERED sheet binds (round 2, F0;
// lib/generic-writer-machine-columns.cjs; an unresolvable binding refuses the write by its own reason). Each update
// carries `expectedVersion` (the version read). On the host's VERSION_CONFLICT the row is re-read by key and the
// stripped patch re-sent with the fresh version, at most FEEDBACK_FENCED_ATTEMPTS times in all (round 2, F2: an
// incremental pipeline advances its watermark past this run, so no later run is guaranteed to feed the row again);
// a row still conflicted after that is reported by the closed, retryable reason below. A row read without a usable
// version is its own, NOT retryable reason (round 2, F5). Every other target is byte-identical to before.
const ERP_FEEDBACK_VERSION_CONFLICT = 'ERP_FEEDBACK_VERSION_CONFLICT'
const ERP_FEEDBACK_VERSION_UNREADABLE = 'ERP_FEEDBACK_VERSION_UNREADABLE'
const ERP_FEEDBACK_MACHINE_COLUMNS_UNRESOLVED = 'ERP_FEEDBACK_MACHINE_COLUMNS_UNRESOLVED'
const FEEDBACK_FENCED_ATTEMPTS = 3

const DEFAULT_FIELD_MAP = Object.freeze({
  status: 'erpSyncStatus',
  externalId: 'erpExternalId',
  billNo: 'erpBillNo',
  responseCode: 'erpResponseCode',
  responseMessage: 'erpResponseMessage',
  syncedAt: 'lastSyncedAt',
})

const DEFAULT_OBJECT_BY_TARGET = Object.freeze({
  material: 'standard_materials',
  materials: 'standard_materials',
  bd_material: 'standard_materials',
  k3_material: 'standard_materials',
  bom: 'bom_cleanse',
  bd_bom: 'bom_cleanse',
  k3_bom: 'bom_cleanse',
})

const TRUE_BOOLEAN_TEXT = new Set(['true', '1', 'yes', 'y', 'on', '是', '启用', '开启'])
const FALSE_BOOLEAN_TEXT = new Set(['false', '0', 'no', 'n', 'off', '否', '禁用', '关闭'])

class ErpFeedbackError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'ErpFeedbackError'
    this.details = details
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function objectOrEmpty(value) {
  return isPlainObject(value) ? { ...value } : {}
}

function normalizeString(value) {
  if (value === undefined || value === null || value === '') return null
  return String(value)
}

function normalizeOptionalBoolean(value, field) {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (Number.isNaN(value) || !Number.isFinite(value)) {
      throw new ErpFeedbackError(`${field} must be a boolean-like value`, { field, value })
    }
    if (value === 1) return true
    if (value === 0) return false
    throw new ErpFeedbackError(`${field} must be a boolean-like value`, { field, value })
  }
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase()
    if (normalized === '') return undefined
    if (TRUE_BOOLEAN_TEXT.has(normalized)) return true
    if (FALSE_BOOLEAN_TEXT.has(normalized)) return false
  }
  throw new ErpFeedbackError(`${field} must be a boolean-like value`, { field, value })
}

function nowIso(clock) {
  const value = typeof clock === 'function' ? clock() : Date.now()
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'number') return new Date(value).toISOString()
  return String(value)
}

function getPath(value, path) {
  if (!path) return undefined
  return String(path).split('.').reduce((current, key) => {
    if (current === undefined || current === null) return undefined
    return current[key]
  }, value)
}

function firstDefined(...values) {
  for (const value of values) {
    if (value !== undefined && value !== null && value !== '') return value
  }
  return null
}

function mergeFieldMap(options = {}) {
  return {
    ...DEFAULT_FIELD_MAP,
    ...objectOrEmpty(options.fieldMap),
  }
}

function resolveFeedbackObject(pipeline = {}, options = {}) {
  const explicit = firstDefined(
    options.objectId,
    options.stagingObjectId,
    pipeline.stagingObjectId,
    pipeline.options && pipeline.options.erpFeedback && pipeline.options.erpFeedback.objectId,
    pipeline.options && pipeline.options.erpFeedback && pipeline.options.erpFeedback.stagingObjectId,
  )
  if (explicit) return String(explicit)
  const targetObject = normalizeString(pipeline.targetObject)
  if (!targetObject) return null
  return DEFAULT_OBJECT_BY_TARGET[targetObject.toLowerCase()] || pipeline.stagingSheetId || null
}

function resolveProjectId(pipeline = {}, options = {}) {
  return firstDefined(
    options.projectId,
    pipeline.projectId,
    pipeline.options && pipeline.options.erpFeedback && pipeline.options.erpFeedback.projectId,
  )
}

function resolveKeyField(pipeline = {}, options = {}) {
  return normalizeString(firstDefined(
    options.keyField,
    pipeline.options && pipeline.options.erpFeedback && pipeline.options.erpFeedback.keyField,
    '_integration_idempotency_key',
  ))
}

function normalizeFeedbackOptions(pipeline = {}, options = {}) {
  const pipelineOptions = objectOrEmpty(pipeline.options && pipeline.options.erpFeedback)
  return {
    ...pipelineOptions,
    ...objectOrEmpty(options),
    fieldMap: {
      ...objectOrEmpty(pipelineOptions.fieldMap),
      ...objectOrEmpty(options.fieldMap),
    },
  }
}

function recordAt(cleanRecords, index) {
  if (!Array.isArray(cleanRecords)) return null
  if (Number.isInteger(index) && index >= 0 && index < cleanRecords.length) return cleanRecords[index]
  return null
}

function valueForField(record, field) {
  if (!isPlainObject(record) || !field) return undefined
  if (record[field] !== undefined && record[field] !== null && record[field] !== '') return record[field]
  return getPath(record, field)
}

function feedbackKey({ targetRecord = {}, outcome = {}, keyField } = {}) {
  return normalizeString(firstDefined(
    valueForField(targetRecord, keyField),
    valueForField(outcome, keyField),
    outcome.idempotencyKey,
    outcome.key,
    targetRecord._integration_idempotency_key,
    targetRecord.idempotencyKey,
    targetRecord.FNumber,
    targetRecord.code,
  ))
}

function findRecordForOutcome(cleanRecords, outcome = {}, fallbackIndex = null, keyField = null) {
  const candidates = [
    valueForField(outcome, keyField),
    outcome.idempotencyKey,
    outcome.key,
    outcome.record && outcome.record._integration_idempotency_key,
    outcome.record && outcome.record.idempotencyKey,
  ].filter((value) => value !== undefined && value !== null && value !== '')
  if (!Array.isArray(cleanRecords)) return null
  const hasExplicitIndex = Number.isInteger(outcome.index)
  const explicitIndex = hasExplicitIndex ? outcome.index : fallbackIndex
  if (candidates.length === 0) return recordAt(cleanRecords, explicitIndex)
  const byKey = cleanRecords.find((item) => {
    const target = item && item.targetRecord ? item.targetRecord : {}
    return candidates.includes(valueForField(target, keyField)) ||
      candidates.includes(target._integration_idempotency_key) ||
      candidates.includes(target.idempotencyKey) ||
      candidates.includes(target.FNumber) ||
      candidates.includes(target.code)
  })
  if (byKey) return byKey
  return hasExplicitIndex ? recordAt(cleanRecords, outcome.index) : null
}

function extractExternalId(outcome = {}, raw = undefined) {
  return normalizeString(firstDefined(
    outcome.erpMaterialId,
    outcome.erpExternalId,
    outcome.externalId,
    outcome.materialId,
    outcome.itemId,
    outcome.FItemID,
    outcome.id,
    getPath(raw, 'Result.Id'),
    getPath(raw, 'Result.ResponseStatus.SuccessEntitys.0.Id'),
  ))
}

function extractBillNo(outcome = {}, raw = undefined) {
  return normalizeString(firstDefined(
    outcome.erpBillNo,
    outcome.billNo,
    outcome.billNumber,
    outcome.number,
    outcome.FBillNo,
    getPath(raw, 'billNo'),
    getPath(raw, 'BillNo'),
    getPath(raw, 'Result.Number'),
    getPath(raw, 'Result.ResponseStatus.SuccessEntitys.0.Number'),
  ))
}

function extractResponseCode(outcome = {}, fallback) {
  return normalizeString(firstDefined(
    outcome.responseCode,
    outcome.code,
    outcome.errorCode,
    fallback,
  ))
}

function extractMessage(outcome = {}, fallback) {
  return normalizeString(firstDefined(
    outcome.responseMessage,
    outcome.message,
    outcome.errorMessage,
    outcome.status,
    fallback,
  ))
}

function buildFeedbackFields({ status, outcome = {}, raw, fieldMap, syncedAt }) {
  const fields = {}
  fields[fieldMap.status] = status
  fields[fieldMap.externalId] = status === 'synced' ? extractExternalId(outcome, raw) : null
  fields[fieldMap.billNo] = status === 'synced' ? extractBillNo(outcome, raw) : null
  fields[fieldMap.responseCode] = extractResponseCode(outcome, status === 'synced' ? 'OK' : 'ERROR')
  fields[fieldMap.responseMessage] = extractMessage(outcome, status === 'synced' ? 'ERP write succeeded' : 'ERP write failed')
  fields[fieldMap.syncedAt] = syncedAt
  return fields
}

function normalizeFeedbackItems({ writeResult = {}, cleanRecords = [], pipeline = {}, options = {}, clock } = {}) {
  const normalizedOptions = normalizeFeedbackOptions(pipeline, options)
  if (normalizeOptionalBoolean(normalizedOptions.enabled, 'erpFeedback.enabled') === false) return []
  const fieldMap = mergeFieldMap(normalizedOptions)
  const keyField = resolveKeyField(pipeline, normalizedOptions)
  const syncedAt = normalizeString(normalizedOptions.syncedAt) || nowIso(clock)
  const items = []
  const seen = new Set()

  const successResults = Array.isArray(writeResult.results) ? writeResult.results : []
  for (let index = 0; index < successResults.length; index += 1) {
    const outcome = isPlainObject(successResults[index]) ? successResults[index] : { value: successResults[index] }
    const matched = findRecordForOutcome(cleanRecords, outcome, index, keyField)
    if (!matched && !isPlainObject(outcome.record)) continue
    const targetRecord = matched && matched.targetRecord ? matched.targetRecord : objectOrEmpty(outcome.record)
    const key = feedbackKey({ targetRecord, outcome, keyField })
    if (!key || seen.has(key)) continue
    seen.add(key)
    items.push({
      key,
      status: 'synced',
      source: 'result',
      sourceRecord: matched && matched.sourceRecord ? matched.sourceRecord : null,
      targetRecord,
      fields: buildFeedbackFields({
        status: 'synced',
        outcome,
        raw: outcome.raw || writeResult.raw,
        fieldMap,
        syncedAt,
      }),
    })
  }

  const errors = Array.isArray(writeResult.errors) ? writeResult.errors : []
  for (let index = 0; index < errors.length; index += 1) {
    const outcome = isPlainObject(errors[index]) ? errors[index] : { message: String(errors[index]) }
    const matched = findRecordForOutcome(cleanRecords, outcome, index, keyField)
    if (!matched && !isPlainObject(outcome.record)) continue
    const targetRecord = matched && matched.targetRecord ? matched.targetRecord : objectOrEmpty(outcome.record)
    const key = feedbackKey({ targetRecord, outcome, keyField })
    if (!key || seen.has(key)) continue
    seen.add(key)
    items.push({
      key,
      status: 'failed',
      source: 'error',
      sourceRecord: matched && matched.sourceRecord ? matched.sourceRecord : null,
      targetRecord,
      fields: buildFeedbackFields({
        status: 'failed',
        outcome,
        raw: outcome.raw || writeResult.raw,
        fieldMap,
        syncedAt,
      }),
    })
  }

  return items
}

async function resolveObjectSheetId(provisioning, projectId, objectId) {
  // getObjectSheetId also returns an id for an unprovisioned object.
  if (typeof provisioning.findObjectSheet !== 'function') return null
  const sheet = await provisioning.findObjectSheet({ projectId, objectId })
  return typeof sheet?.id === 'string' && sheet.id.trim() ? sheet.id : null
}

function isTemporarySheetLookupError(error) {
  const codes = [error?.code, error?.cause?.code].filter(Boolean)
  if (codes.length) {
    return codes.some(code => /^08[A-Z0-9]{3}$/.test(code) || [
      '40001', '53200', '53300', '55P03', '57014', '57P01', '57P02', '57P03', '57P05',
      'ECONNREFUSED', 'ECONNRESET', 'ECONNABORTED', 'EPIPE', 'ENOTFOUND', 'EAI_AGAIN', 'EHOSTUNREACH', 'ENETUNREACH',
      'ETIMEDOUT', 'ETIMEOUT', 'TIMEOUT', 'DB_TIMEOUT', 'DB_UNAVAILABLE', 'DATABASE_UNAVAILABLE',
    ].includes(code))
  }
  const status = error?.status ?? error?.statusCode
  if (status) return [408, 429, 502, 503, 504].includes(status)
  return error?.name === 'TimeoutError' || /timeout|timed out|connection (terminated|refused|reset)/i.test(error?.message) ||
    /\b(database|db) (is )?(unavailable|unreachable|not reachable|down)\b/i.test(error?.message)
}

async function resolveFields(provisioning, projectId, objectId, fieldIds, keyField) {
  if (typeof provisioning.resolveExistingObjectFieldIds === 'function') {
    // The schema lookup is scoped to registered objects. Other sheets use the authority's column list.
    let existing
    try {
      existing = await provisioning.resolveExistingObjectFieldIds({ projectId, objectId, fieldIds: [keyField] })
    } catch (error) {
      if (error?.code !== 'MULTITABLE_OBJECT_SCOPE_FORBIDDEN') throw error
    }
    if (existing && !existing[keyField]) throw new ErpFeedbackError('反馈列不存在。')
  }
  if (typeof provisioning.resolveFieldIds === 'function') {
    const fields = await provisioning.resolveFieldIds({ projectId, objectId, fieldIds })
    if (!fields?.[keyField]) throw new ErpFeedbackError('反馈列不存在。')
    return fields
  }
  if (typeof provisioning.getFieldId === 'function') {
    const resolved = {}
    for (const fieldId of fieldIds) resolved[fieldId] = provisioning.getFieldId(projectId, objectId, fieldId)
    return resolved
  }
  return Object.fromEntries(fieldIds.map((fieldId) => [fieldId, fieldId]))
}

function toPhysicalData(logicalData, fieldIdMap) {
  const physical = {}
  for (const [logicalField, value] of Object.entries(logicalData)) {
    physical[fieldIdMap[logicalField] || logicalField] = value
  }
  return physical
}

function feedbackAccessCheck({ context, operatorId, sheetId, requiredFieldIds }) {
  const check = createTargetLookupCheck({ context, operatorId, sheetId })
  return async () => {
    const columns = await check()
    if (requiredFieldIds.some(id => columns.hidden.has(id))) throw sheetReadRefusal()
    // The host lists every column as either readable or hidden.
    if (requiredFieldIds.some(id => !columns.readable.has(id))) throw new ErpFeedbackError('反馈列不存在。')
  }
}

async function findRecordByKey(recordsApi, lookup, key) {
  const { sheetId, physicalKeyField } = lookup
  await lookup.check()
  const records = await recordsApi.queryRecords({
    sheetId,
    filters: { [physicalKeyField]: key },
    limit: 1,
  })
  if (Array.isArray(records) && records.length > 0) return records[0]
  return null
}

// Batch-refresh step 4 PR-6 (design §7.1 row 18, D-21; F-6): the feedback writer writes whatever sheet the
// provisioning resolves for the configured (projectId, objectId) — a stock-prep project sheet included. A sheet
// GOVERNED by the stock-preparation batch refresh is refused here, AFTER the sheet is resolved and BEFORE the field
// resolve and any records IO (one probe per writeBack). `governedSheetProbe` is injected by index.cjs, never
// request-supplied. Built WITHOUT a probe: an object id in the stock-prep namespace is refused 501 (the not-wired
// backstop), every other object writes exactly as before. Only resolved sheets reach the probe.
// Returns the probe's answer for a sheet that is not governed (null when no probe was asked) — D2 reads its
// `registry.present` to recognise a registered stock-prep project sheet.
async function assertFeedbackSheetWritable({ governedSheetProbe, sheetId, tenantId, objectId }) {
  if (!assertProbeWiredFor({ governedSheetProbe, surface: 'erp_feedback', objectId })) return null
  if (sheetId === undefined || sheetId === null || sheetId === '') return null
  const answer = await governedSheetProbe.assertSheetWritable({ sheetId: String(sheetId), tenantId, surface: 'erp_feedback', objectId })
  return answer === undefined ? null : answer
}

// D2: a stock-prep target = a namespace object id, or a sheet the probe answered as registered.
function isStockPreparationMachineColumnTarget(objectId, answer) {
  if (isStockPreparationNamespaceObjectId(objectId)) return true
  return Boolean(answer && answer.registry && answer.registry.present === true)
}

/**
 * D2 round 2 (F2): the fenced update of one feedback row with a BOUNDED re-read. Sends the stripped patch with the
 * version read; on the host's VERSION_CONFLICT re-reads the row by its key and re-sends the SAME stripped patch with
 * the fresh version — safe, because the patch never carries a machine column — at most FEEDBACK_FENCED_ATTEMPTS times
 * in all. Answers 'patched' | 'conflicted' (still moving, or gone on the re-read: never created) | 'unreadable'.
 * T-77: a re-send also answers 'superseded' when the row, as read (first read or a re-read), already carries a NEWER
 * feedback than the one being re-sent (`isSuperseded(row)`, see resendSupersededBy).
 */
async function patchFeedbackRowFenced({ recordsApi, lookup, key, existing, changes, isSuperseded = null }) {
  const { sheetId } = lookup
  let current = existing
  for (let attempt = 1; ; attempt += 1) {
    if (isSuperseded && isSuperseded(current)) return 'superseded'
    const expectedVersion = fenceVersionOf(current)
    if (expectedVersion === null) return 'unreadable'
    try {
      await recordsApi.patchRecord({ sheetId, recordId: current.id, changes, expectedVersion })
      return 'patched'
    } catch (error) {
      if (!isHostVersionConflict(error)) throw error
      if (attempt >= FEEDBACK_FENCED_ATTEMPTS) return 'conflicted'
    }
    current = await findRecordByKey(recordsApi, lookup, key)
    if (!current || !current.id) return 'conflicted'
  }
}

// T-77, defence in depth for a re-send: the row already carries a feedback stamped LATER than the one being re-sent
// (the feedback's own syncedAt field, compared as instants; only zoned date-times — anything else proves nothing and
// the re-send goes ahead). The runner's ledger closes a row's registration once a fresher feedback for it has LANDED,
// so this only matters when that close could not be written.
// A date-time with an explicit zone (Z or ±hh:mm): the only form compared — a date-only, zone-less or free-form value
// is read differently by different processes, so it proves nothing.
const ZONED_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/
function resendSupersededBy(row, physicalField, sentValue) {
  if (!row || !isPlainObject(row.data) || !physicalField) return false
  const onRow = row.data[physicalField]
  if (typeof onRow !== 'string' || typeof sentValue !== 'string') return false
  if (!ZONED_INSTANT.test(onRow) || !ZONED_INSTANT.test(sentValue)) return false
  const rowAt = Date.parse(onRow)
  const sentAt = Date.parse(sentValue)
  return Number.isFinite(rowAt) && Number.isFinite(sentAt) && rowAt > sentAt
}

// T-77 stores the logical fields so a re-send goes through the same column checks.
function pendingUpdateOf(update, key) {
  return {
    key,
    fields: objectOrEmpty(update.fields),
    // Set while the row is not known to exist: the re-send may still create it, as the first send would have.
    ...(update.mayCreate === true ? { mayCreate: true } : {}),
    ...(update.status !== undefined ? { status: update.status } : {}),
    ...(update.source !== undefined ? { source: update.source } : {}),
  }
}

function normalizePendingUpdates(value) {
  if (!Array.isArray(value)) return []
  const updates = []
  for (const update of value) {
    if (!isPlainObject(update)) continue
    const key = normalizeString(update.key)
    if (!key || !isPlainObject(update.fields)) continue
    updates.push(pendingUpdateOf(update, key))
  }
  return updates
}

// T-77: a registered update as writePending receives it — { key, fields, fieldsHex? } (encodePendingFields). Answers
// { key, fields, exact } with the hex-carried values decoded (`exact` names those columns: not sanitized), or null.
// A hex value that does not decode (the sanitizer truncated it) is dropped, so its column counts as missing.
function decodePendingUpdate(update) {
  if (!isPlainObject(update)) return null
  const key = normalizeString(update.key)
  if (!key || !isPlainObject(update.fields)) return null
  const fields = { ...update.fields }
  const exact = new Set()
  if (isPlainObject(update.fieldsHex)) {
    for (const [column, hex] of Object.entries(update.fieldsHex)) {
      if (typeof hex !== 'string' || hex.length % 2 !== 0 || !/^[0-9a-f]*$/.test(hex)) continue
      try {
        fields[column] = JSON.parse(Buffer.from(hex, 'hex').toString('utf8'))
        exact.add(column)
      } catch {
        // not decodable: the column stays missing
      }
    }
  }
  return { key, fields, exact, mayCreate: update.mayCreate === true }
}

// The feedback result's reason for a governance refusal (409 governed / 501 not wired) or a governance read that
// failed (503 / 501 store unavailable / 422); null for every other error (reported as before).
function governanceFeedbackReasonOf(error) {
  const typed = error instanceof StockPreparationGovernedSheetWriteError || (error && error.name === 'StockPreparationGovernedSheetWriteError')
  if (!typed || typeof error.code !== 'string') return null
  if (error.code === GOVERNED_SHEET_WRITE_CODES.REFUSED || error.code === GOVERNED_SHEET_WRITE_CODES.PROBE_UNWIRED) {
    return { reason: 'ERP_FEEDBACK_GOVERNED_SHEET_REFUSED', code: error.code }
  }
  return { reason: 'ERP_FEEDBACK_GOVERNANCE_UNREADABLE', code: error.code }
}

// D2 round 2 (F0): a stock-prep target whose machine columns could not be resolved, or whose lookup key IS one —
// refused before any records IO; reported by its own reason and the closed code.
function machineColumnFeedbackReasonOf(error) {
  if (!error || error.name !== 'GenericWriterMachineColumnError' || typeof error.code !== 'string') return null
  if (error.code === MACHINE_COLUMN_WRITE_CODES.UNRESOLVED || error.code === MACHINE_COLUMN_WRITE_CODES.KEY_REFUSED) {
    return { reason: ERP_FEEDBACK_MACHINE_COLUMNS_UNRESOLVED, code: error.code }
  }
  return null
}

function createMultitableFeedbackWriter({ context, governedSheetProbe } = {}) {
  const multitable = context && context.api && context.api.multitable
  const provisioning = multitable && multitable.provisioning
  const recordsApi = multitable && multitable.records
  if (!provisioning || !recordsApi) return null
  if (
    typeof recordsApi.queryRecords !== 'function' ||
    typeof recordsApi.patchRecord !== 'function' ||
    typeof recordsApi.createRecord !== 'function'
  ) {
    return null
  }

  return {
    async updateRecords(input = {}) {
      const projectId = normalizeString(input.projectId)
      const objectId = normalizeString(input.objectId)
      const keyField = normalizeString(input.keyField)
      const updates = Array.isArray(input.updates) ? input.updates : []
      if (!projectId || !objectId || !keyField) {
        throw new ErpFeedbackError('projectId, objectId, and keyField are required for multitable feedback writeback', {
          projectId,
          objectId,
          keyField,
        })
      }

      const sheetId = await resolveObjectSheetId(provisioning, projectId, objectId)
      if (!sheetId) throw new ErpFeedbackError('未找到反馈表。')
      await assertSheetsOfTenant(context.services?.multitableSheetOrgAuthority, normalizeString(input.tenantId), [String(sheetId)])
      // PR-6: a governed stock-prep sheet is refused before the field resolve and before any records IO.
      const governance = await assertFeedbackSheetWritable({ governedSheetProbe, sheetId, tenantId: normalizeString(input.tenantId), objectId })
      const machineTarget = isStockPreparationMachineColumnTarget(objectId, governance)
      const fieldIds = Array.from(new Set([
        keyField,
        ...updates.flatMap((update) => Object.keys(update.fields || {})),
        ...(machineTarget ? MACHINE_WRITEBACK_FIELD_IDS : []),
      ]))
      const fieldIdMap = await resolveFields(provisioning, projectId, objectId, fieldIds, keyField)
      // D2: the payload keys that name a machine column here — logical ids, their resolved physical ids, and (round 2,
      // F0) on a REGISTERED sheet the physical ids its registry binding resolves to (refused when it cannot be).
      let machineKeys = null
      if (machineTarget) {
        const physicalIds = MACHINE_WRITEBACK_FIELD_IDS.map((fieldId) => fieldIdMap[fieldId]).filter(Boolean)
        if (governance && governance.registry && governance.registry.present === true) {
          physicalIds.push(...await resolveRegisteredSheetMachineColumns({
            governedSheetProbe,
            provisioning,
            sheetId: String(sheetId),
            objectId,
            candidateTenantIds: [normalizeString(input.tenantId)],
            candidateProjectIds: [projectId],
          }))
        }
        machineKeys = machineColumnKeySet({ physicalIds, logicalToPhysical: fieldIdMap })
        assertNoMachineKeyField(machineKeys, [keyField], fieldIdMap, objectId)
      }
      let patched = 0
      let created = 0
      let conflicted = 0
      let unreadable = 0
      // T-77 (feedback recovery): the rows left unwritten, by key. `pendingUpdates` are the conflicted rows' updates
      // exactly as they were handed in (logical fields), so the runner can register them and later re-send them
      // through this same writer — feedback only, the target write is never repeated. `unreadableKeys` are not
      // retryable (a retry reads the same row) and are reported, not registered.
      const pendingUpdates = []
      const unreadableKeys = []
      // T-77 re-send mode (input.resend, set by writePending only): a row known to exist when its
      // update was registered and gone since is reported in `goneKeys`, never re-created (`mayCreate` marks the others) — and a row that already carries a
      // newer feedback (input.resend.syncedAtField) is left alone and reported in `supersededKeys`.
      const resend = isPlainObject(input.resend) ? input.resend : null
      const goneKeys = []
      const supersededKeys = []
      const writtenKeys = []
      const physicalKeyField = fieldIdMap[keyField] || keyField
      const guardField = resend && resend.syncedAtField ? (fieldIdMap[resend.syncedAtField] || resend.syncedAtField) : null
      const lookup = {
        sheetId, physicalKeyField,
        check: feedbackAccessCheck({
          context, operatorId: input.operatorId, sheetId,
          requiredFieldIds: guardField ? [physicalKeyField, guardField] : [physicalKeyField],
        }),
      }
      // T-77: `input.rowReport` (a plain object the caller owns) is filled row by row AS the rows are written, so the
      // caller knows which rows landed and which were left conflicted even when a later row throws. The result object
      // itself is unchanged for every caller (E-03), except in re-send mode.
      const report = isPlainObject(input.rowReport) ? input.rowReport : null
      const noteRow = (bucket, value) => {
        if (report) {
          if (!Array.isArray(report[bucket])) report[bucket] = []
          report[bucket].push(value)
        }
      }
      const failedKeys = []

      for (const update of updates) {
        const key = normalizeString(update.key)
        if (!key) continue
        let knownRow = false
        try {
          const physicalChanges = toPhysicalData(update.fields || {}, fieldIdMap)
          const existing = await findRecordByKey(recordsApi, lookup, key)
          knownRow = Boolean(existing && existing.id)
          if (resend && !knownRow && update.mayCreate !== true) {
            goneKeys.push(key)
            continue
          }
          const guardValue = guardField && update.fields ? update.fields[resend.syncedAtField] : undefined
          const isSuperseded = guardField ? (row) => resendSupersededBy(row, guardField, guardValue) : null
          if (existing && existing.id && machineKeys) {
            const changes = omitMachineColumns(physicalChanges, machineKeys).data
            if (Object.keys(changes).length === 0) continue
            const outcome = await patchFeedbackRowFenced({
              recordsApi, lookup, key, existing, changes, isSuperseded,
            })
            if (outcome === 'patched') {
              patched += 1
              writtenKeys.push(key)
              noteRow('writtenKeys', key)
            } else if (outcome === 'superseded') {
              supersededKeys.push(key)
            } else if (outcome === 'unreadable') {
              unreadable += 1
              unreadableKeys.push(key)
              noteRow('unreadableKeys', key)
            } else {
              conflicted += 1
              const pending = pendingUpdateOf(update, key)
              pendingUpdates.push(pending)
              noteRow('pendingUpdates', pending)
            }
            continue
          }
          if (existing && existing.id) {
            if (isSuperseded && isSuperseded(existing)) {
              supersededKeys.push(key)
              continue
            }
            await recordsApi.patchRecord({
              sheetId,
              recordId: existing.id,
              changes: physicalChanges,
            })
            patched += 1
          } else {
            // D2 round 2 (F1): a create on a stock-prep target carries no machine column. T-77 review P2: an update that
            // named a machine column and has nothing left but the key after that strip creates no key-only row (the
            // update path's rule); it is skipped and counts nothing.
            let createChanges = physicalChanges
            if (machineKeys) {
              const shielded = omitMachineColumns(physicalChanges, machineKeys)
              const remaining = Object.keys(shielded.data).filter((field) => field !== physicalKeyField)
              if (shielded.stripped > 0 && remaining.length === 0) {
                if (resend) goneKeys.push(key) // Nothing left to write: the registration is closed.
                continue
              }
              createChanges = shielded.data
            }
            await recordsApi.createRecord({
              sheetId,
              data: {
                [physicalKeyField]: key,
                ...createChanges,
              },
            })
            created += 1
          }
          writtenKeys.push(key)
          noteRow('writtenKeys', key)
        } catch (error) {
          if (!resend) {
            // Earlier rows already have their own outcomes. Access loss leaves the rest pending.
            if (report && (error?.code === 'FORBIDDEN' || [401, 403].includes(error?.status ?? error?.statusCode))) {
              const unwritten = updates.slice(updates.indexOf(update))
                .map(item => ({ ...item, mayCreate: item !== update || !knownRow }))
              for (const pending of normalizePendingUpdates(unwritten)) noteRow('pendingUpdates', pending)
            }
            throw error
          }
          failedKeys.push(key)
        }
      }

      return {
        ok: conflicted === 0 && unreadable === 0 && failedKeys.length === 0,
        sheetId,
        objectId,
        patched,
        created,
        written: patched + created,
        // T-77 re-send mode only (every other caller's result is byte-identical to before): the rows by outcome.
        ...(resend ? { writtenKeys, goneKeys, supersededKeys, failedKeys } : {}),
        // D2: rows left unwritten (a stock-prep target only); absent when there were none. An unreadable version is
        // not retryable and outranks a conflict as the reason (round 2, F5).
        ...(conflicted > 0 ? { conflicted, pendingUpdates } : {}),
        ...(unreadable > 0 ? { unreadable, unreadableKeys } : {}),
        ...(unreadable > 0
          ? { reason: ERP_FEEDBACK_VERSION_UNREADABLE, retryable: false }
          : conflicted > 0 ? { reason: ERP_FEEDBACK_VERSION_CONFLICT, retryable: true } : {}),
      }
    },
  }
}

function createErpFeedbackWriter({ stagingWriter, context, logger, clock, governedSheetProbe } = {}) {
  const resolvedWriter = stagingWriter || createMultitableFeedbackWriter({ context, logger, governedSheetProbe })

  async function preflight({ pipeline, operatorId, tenantId }) {
    if (stagingWriter || !resolvedWriter) return
    const options = normalizeFeedbackOptions(pipeline)
    try {
      if (normalizeOptionalBoolean(options.enabled, 'erpFeedback.enabled') === false) return
    } catch {
      return // writeBack reports invalid options.
    }
    const projectId = resolveProjectId(pipeline, options)
    const objectId = resolveFeedbackObject(pipeline, options)
    const keyField = resolveKeyField(pipeline, options)
    if (!projectId || !objectId || !keyField) return
    const provisioning = context.api.multitable.provisioning
    const sheetId = await resolveObjectSheetId(provisioning, projectId, objectId).catch((error) => {
      if (isTemporarySheetLookupError(error)) throw new ErpFeedbackError('反馈表查询失败，请重试。')
      return null
    })
    if (!sheetId) return
    if (typeof operatorId !== 'string' || !operatorId.trim()) {
      throw new ErpFeedbackError('请指定反馈表操作人。')
    }
    let fields
    try {
      await assertFeedbackSheetWritable({ governedSheetProbe, sheetId, tenantId, objectId })
      fields = await resolveFields(provisioning, projectId, objectId, [keyField], keyField)
    } catch {
      return // Governance and field resolution failures belong to writeBack.
    }
    const check = feedbackAccessCheck({ context, operatorId, sheetId, requiredFieldIds: [fields?.[keyField] || keyField] })
    try {
      await check()
    } catch (error) {
      if (error instanceof ErpFeedbackError) return
      throw new ErpFeedbackError('无法确认反馈表读取权限。')
    }
  }

  async function writeBack(input = {}) {
    const pipeline = input.pipeline || {}
    const options = normalizeFeedbackOptions(pipeline, input.options)
    const enabled = normalizeOptionalBoolean(options.enabled, 'erpFeedback.enabled')
    const failOnError = normalizeOptionalBoolean(options.failOnError, 'erpFeedback.failOnError') === true
    if (enabled === false) {
      return { ok: true, skipped: true, reason: 'ERP_FEEDBACK_DISABLED', items: [] }
    }

    const items = normalizeFeedbackItems({
      writeResult: input.writeResult,
      cleanRecords: input.cleanRecords,
      pipeline,
      options,
      clock,
    })
    if (items.length === 0) {
      return { ok: true, skipped: true, reason: 'ERP_FEEDBACK_NO_ITEMS', items }
    }

    const projectId = resolveProjectId(pipeline, options)
    const objectId = resolveFeedbackObject(pipeline, options)
    const keyField = resolveKeyField(pipeline, options)
    if (!projectId || !objectId || !keyField) {
      return {
        ok: true,
        skipped: true,
        reason: 'ERP_FEEDBACK_TARGET_MISSING',
        projectId: projectId || null,
        objectId: objectId || null,
        keyField: keyField || null,
        items,
      }
    }

    if (!resolvedWriter || typeof resolvedWriter.updateRecords !== 'function') {
      return {
        ok: true,
        skipped: true,
        reason: 'ERP_FEEDBACK_WRITER_MISSING',
        projectId,
        objectId,
        keyField,
        items,
      }
    }

    try {
      // T-77: the caller's row report (the runner's pending-feedback ledger) learns the resolved target here and is
      // filled row by row by the staging writer — so it knows which rows landed even if a later row throws.
      if (isPlainObject(input.rowReport)) {
        input.rowReport.target = { projectId: String(projectId), objectId: String(objectId), keyField: String(keyField) }
      }
      const result = await resolvedWriter.updateRecords({
        operatorId: input.operatorId,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        runId: input.runId,
        pipelineId: pipeline.id,
        projectId,
        objectId,
        keyField,
        updates: items.map((item) => ({
          key: item.key,
          fields: item.fields,
          status: item.status,
          source: item.source,
        })),
        ...(isPlainObject(input.rowReport) ? { rowReport: input.rowReport } : {}),
      })
      // D2: rows left unwritten — a version still moving after the bounded re-read (retryable), or a version that
      // could not be read (not retryable). An incremental run that advances its watermark will NOT feed these rows
      // again by itself (round 2, F2), so (T-77) the runner registers the conflicted rows from its `rowReport` (filled
      // row by row above) and re-sends them as feedback only (lib/pipeline-runner.cjs, pending ERP feedback); the
      // target write is not repeated. `pendingUpdates` also travel on this result and on the failOnError error's
      // details, for a caller whose staging writer does not fill the row report.
      const unreadableRows = result && Number.isInteger(result.unreadable) ? result.unreadable : 0
      const conflictedRows = result && Number.isInteger(result.conflicted) ? result.conflicted : 0
      if (unreadableRows > 0 || conflictedRows > 0) {
        const reason = unreadableRows > 0 ? ERP_FEEDBACK_VERSION_UNREADABLE : ERP_FEEDBACK_VERSION_CONFLICT
        const retryable = unreadableRows === 0
        const pendingUpdates = normalizePendingUpdates(result.pendingUpdates)
        const unreadableKeys = Array.isArray(result.unreadableKeys) ? result.unreadableKeys.map(String) : []
        if (failOnError) {
          throw new ErpFeedbackError(`${reason}: ${unreadableRows + conflictedRows} feedback row(s) were not written (${conflictedRows} still changing after ${FEEDBACK_FENCED_ATTEMPTS} fenced attempts, ${unreadableRows} read without a usable version)`, {
            reason,
            conflicted: conflictedRows,
            unreadable: unreadableRows,
            retryable,
            projectId,
            objectId,
            keyField,
            itemKeys: items.map((item) => item.key),
            pendingUpdates,
            unreadableKeys,
          })
        }
        return {
          ok: false,
          skipped: false,
          reason,
          retryable,
          projectId,
          objectId,
          keyField,
          items,
          pendingUpdates,
          unreadableKeys,
          result,
        }
      }
      return {
        ok: true,
        skipped: false,
        projectId,
        objectId,
        keyField,
        items,
        result,
      }
    } catch (error) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[plugin-integration-core] ERP feedback writeback failed: ${error && error.message ? error.message : error}`)
      }
      if (failOnError) throw error
      // PR-6: a governance refusal / unreadable governance is reported by its own reason token and code (the
      // runner's run details carry `reason`); nothing was written. Every other failure is reported as before.
      const governance = governanceFeedbackReasonOf(error) || machineColumnFeedbackReasonOf(error)
      return {
        ok: false,
        skipped: false,
        reason: governance ? governance.reason : 'ERP_FEEDBACK_WRITE_FAILED',
        ...(governance ? { code: governance.code } : {}),
        projectId,
        objectId,
        keyField,
        items,
        error: error && error.message ? error.message : String(error),
      }
    }
  }

  /**
   * T-77: re-send registered feedback updates — FEEDBACK ONLY: no target adapter, no source read, nothing but the
   * staging writer's updateRecords (so the governance probe, the machine-column strip and the fenced re-read all apply
   * exactly as on the first send). Sent only:
   *   - while feedback is enabled and this pipeline still resolves the SAME (projectId, objectId, keyField) the update
   *     was registered against (else skipped, the registration kept: ERP_FEEDBACK_PENDING_TARGET_CHANGED);
   *   - as the WHOLE feedback set of the current field map (status, ids, code, message, timestamp), and only when the
   *     registration carries every one of those columns (else skipped, kept: ERP_FEEDBACK_PENDING_FIELDMAP_CHANGED) —
   *     never a partial set that mixes a new status with an old message. A column the dead-letter sanitizer rewrote is
   *     written as the sanitized text when it is the message column, and as null otherwise; never more than the field
   *     map's columns (a registration cannot widen what feedback writes);
   *   - to a row that still exists (never re-created: `goneKeys`; a row not known to exist when it was registered,
   *     `mayCreate`, is created by the rules of a first send), and not over a row that already carries a newer
   *     feedback (`supersededKeys`); a row that fails for another reason does not stop the others (`failedKeys`).
   * Never throws (failOnError does not apply: a re-send that fails leaves the registration open for the next run).
   * Answers { ok, skipped, reason?, code?, written, writtenKeys, goneKeys, supersededKeys, failedKeys, skippedKeys,
   * pendingUpdates, unreadableKeys }. A registration missing a column of the current field map is skipped on its own
   * (`skippedKeys`, kept open), never holding back the rest of its group.
   */
  async function writePending(input = {}) {
    const pipeline = input.pipeline || {}
    const options = normalizeFeedbackOptions(pipeline, input.options)
    const empty = { written: 0, writtenKeys: [], goneKeys: [], supersededKeys: [], failedKeys: [], skippedKeys: [], pendingUpdates: [], unreadableKeys: [] }
    let enabled
    try {
      enabled = normalizeOptionalBoolean(options.enabled, 'erpFeedback.enabled')
    } catch (error) {
      return { ok: false, skipped: true, reason: 'ERP_FEEDBACK_OPTIONS_INVALID', ...empty }
    }
    if (enabled === false) return { ok: false, skipped: true, reason: 'ERP_FEEDBACK_DISABLED', ...empty }
    const projectId = normalizeString(input.projectId)
    const objectId = normalizeString(input.objectId)
    const keyField = normalizeString(input.keyField)
    if (
      !projectId || !objectId || !keyField ||
      normalizeString(resolveProjectId(pipeline, options)) !== projectId ||
      normalizeString(resolveFeedbackObject(pipeline, options)) !== objectId ||
      resolveKeyField(pipeline, options) !== keyField
    ) {
      return { ok: false, skipped: true, reason: 'ERP_FEEDBACK_PENDING_TARGET_CHANGED', ...empty }
    }
    // The feedback columns of the CURRENT field map, by role (DEFAULT_FIELD_MAP's six roles; a column may serve more
    // than one role, as buildFeedbackFields allows).
    const fieldMap = mergeFieldMap(options)
    const columns = []
    for (const role of Object.keys(DEFAULT_FIELD_MAP)) {
      const column = fieldMap[role]
      if (typeof column !== 'string' || column === '') {
        return { ok: false, skipped: true, reason: 'ERP_FEEDBACK_PENDING_FIELDMAP_CHANGED', ...empty }
      }
      if (!columns.includes(column)) columns.push(column)
    }
    const messageColumn = fieldMap.responseMessage
    const updates = []
    // A registration that does not carry every column of the current field map is skipped ON ITS OWN (kept open, named
    // in `skippedKeys`): it never holds back the others of its group.
    const skippedKeys = []
    for (const raw of Array.isArray(input.updates) ? input.updates : []) {
      const update = decodePendingUpdate(raw)
      if (!update) continue
      if (!columns.every((column) => Object.prototype.hasOwnProperty.call(update.fields, column))) {
        skippedKeys.push(update.key)
        continue
      }
      const fields = {}
      for (const column of columns) {
        const value = update.fields[column]
        // Only a value that went through the dead-letter sanitizer can carry its marker; a hex-carried one is exact.
        const rewritten = !update.exact.has(column) && typeof value === 'string' && SANITIZATION_MARKER_PATTERN.test(value)
        if (value !== null && typeof value === 'object') fields[column] = null
        else if (rewritten) fields[column] = column === messageColumn ? value : null
        else fields[column] = value === undefined ? null : value
      }
      updates.push({ key: update.key, fields, ...(update.mayCreate ? { mayCreate: true } : {}) })
    }
    const fieldMapChanged = skippedKeys.length > 0 ? { reason: 'ERP_FEEDBACK_PENDING_FIELDMAP_CHANGED' } : {}
    if (updates.length === 0) {
      return skippedKeys.length > 0
        ? { ok: false, skipped: true, ...fieldMapChanged, ...empty, skippedKeys }
        : { ok: true, skipped: true, reason: 'ERP_FEEDBACK_NO_ITEMS', ...empty }
    }
    if (!resolvedWriter || typeof resolvedWriter.updateRecords !== 'function') {
      return { ok: false, skipped: true, reason: 'ERP_FEEDBACK_WRITER_MISSING', ...empty }
    }
    try {
      const result = await resolvedWriter.updateRecords({
        operatorId: input.operatorId,
        tenantId: input.tenantId,
        workspaceId: input.workspaceId,
        runId: input.runId,
        pipelineId: pipeline.id,
        projectId,
        objectId,
        keyField,
        updates,
        resend: { syncedAtField: fieldMap.syncedAt },
      })
      const keysOf = (value) => (result && Array.isArray(value) ? value.map(String) : [])
      const pendingUpdates = normalizePendingUpdates(result && result.pendingUpdates)
      const unreadableKeys = keysOf(result && result.unreadableKeys)
      const failedKeys = keysOf(result && result.failedKeys)
      const conflictedRows = result && Number.isInteger(result.conflicted) ? result.conflicted : 0
      const unreadableRows = result && Number.isInteger(result.unreadable) ? result.unreadable : 0
      // Only a writer that names its rows (the multitable writer does) proves any row written / gone / superseded; a
      // writer that only counts proves nothing, and every registration stays open.
      const named = Boolean(result) && Array.isArray(result.writtenKeys) &&
        conflictedRows <= pendingUpdates.length && unreadableRows <= unreadableKeys.length
      return {
        ok: conflictedRows === 0 && unreadableRows === 0 && failedKeys.length === 0 && skippedKeys.length === 0,
        skipped: false,
        ...(unreadableRows > 0
          ? { reason: ERP_FEEDBACK_VERSION_UNREADABLE }
          : conflictedRows > 0 ? { reason: ERP_FEEDBACK_VERSION_CONFLICT }
            : failedKeys.length > 0 ? { reason: 'ERP_FEEDBACK_WRITE_FAILED' } : fieldMapChanged),
        skippedKeys,
        written: result && Number.isFinite(Number(result.written)) ? Number(result.written) : 0,
        writtenKeys: named ? keysOf(result.writtenKeys) : [],
        goneKeys: named ? keysOf(result.goneKeys) : [],
        supersededKeys: named ? keysOf(result.supersededKeys) : [],
        failedKeys,
        pendingUpdates,
        unreadableKeys,
      }
    } catch (error) {
      if (logger && typeof logger.warn === 'function') {
        logger.warn(`[plugin-integration-core] pending ERP feedback re-send failed: ${error && error.message ? error.message : error}`)
      }
      const governance = governanceFeedbackReasonOf(error) || machineColumnFeedbackReasonOf(error)
      return {
        ok: false,
        skipped: false,
        reason: governance ? governance.reason : 'ERP_FEEDBACK_WRITE_FAILED',
        ...(governance ? { code: governance.code } : {}),
        ...empty,
      }
    }
  }

  /**
   * T-77: how a registration stores one row's feedback fields so that a re-send writes exactly what the first send
   * would have. The dead-letter store passes every payload through the payload sanitizer, which rewrites secret-shaped
   * strings — right for the free-text MESSAGE column (it may quote a credential), wrong for an identifier (an ERP bill
   * number that echoes a row key like 'SECTION-A-12345' would come back as a marker). So the message column(s) of the
   * pipeline's field map are stored as they are (sanitized by the store), and every other column hex-encoded
   * (`fieldsHex`, JSON of the value), which the sanitizer leaves intact. Answers { fields, fieldsHex }.
   */
  function encodePendingFields(input = {}) {
    const options = normalizeFeedbackOptions(input.pipeline || {}, input.options)
    const fieldMap = mergeFieldMap(options)
    const fields = {}
    const fieldsHex = {}
    for (const [column, value] of Object.entries(isPlainObject(input.fields) ? input.fields : {})) {
      if (column === fieldMap.responseMessage) fields[column] = value
      else fieldsHex[column] = Buffer.from(JSON.stringify(value === undefined ? null : value), 'utf8').toString('hex')
    }
    return { fields, fieldsHex }
  }

  return {
    preflight,
    writeBack,
    writePending,
    encodePendingFields,
    normalizeFeedbackItems,
  }
}

module.exports = {
  DEFAULT_FIELD_MAP,
  DEFAULT_OBJECT_BY_TARGET,
  ErpFeedbackError,
  ERP_FEEDBACK_VERSION_CONFLICT,
  ERP_FEEDBACK_VERSION_UNREADABLE,
  ERP_FEEDBACK_MACHINE_COLUMNS_UNRESOLVED,
  FEEDBACK_FENCED_ATTEMPTS,
  createErpFeedbackWriter,
  createMultitableFeedbackWriter,
  normalizeFeedbackItems,
  __internals: {
    buildFeedbackFields,
    extractBillNo,
    extractExternalId,
    resolveFeedbackObject,
    resolveKeyField,
    resolveProjectId,
  },
}

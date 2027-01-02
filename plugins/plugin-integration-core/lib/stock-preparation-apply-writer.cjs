'use strict'

// #2253 C4: apply a reviewed stock-preparation conflict plan to one MetaSheet
// main table. This helper is intentionally narrow: it writes only through an
// injected MetaSheet records API, never reads PLM, never writes an external DB,
// and never touches K3.

const { PREP_FIELD_TYPES, validPrepValue, prepValues, samePrepValues } = require('./stock-preparation-reparented-prep-fields.cjs')

const {
  HUMAN_PRESERVED_FIELD_IDS,
  MACHINE_WRITEBACK_FIELD_IDS,
  STOCK_PREPARATION_MAIN_TABLE_TEMPLATE,
  normalizeStockPreparationTemplate,
} = require('./stock-preparation-templates.cjs')
const {
  DECISIONS,
  RUN_FIELD_IDS,
  derivePackAwarePlmWritableFields,
} = require('./stock-preparation-conflict-planner.cjs')
const { isTenantExtensionField } = require('./stock-preparation-extension-namespace.cjs')
const { changesProtectedStockPreparationSpec } = require('./stock-preparation-selected-dispatch-plan.cjs')
const {
  PROJECT_WRITE_ERROR_CODES,
  StockPreparationProjectWriteLockError,
  isHostWriteFenceError,
} = require('./stock-preparation-project-write-lock.cjs')
// 人工补充行 B1 (ADR adr-stock-prep-manual-rows-20261030 §5.2): the reserved `manual:` namespace.
const { isManualPrefixKey } = require('./stock-preparation-manual-rows.cjs')
// 批次标识 BI-1b (design §3.4; register R-65): the writer's side input and the allocation's answer contract (pure module).
const {
  PULL_BATCH_ERROR_CODES,
  StockPreparationPullBatchError,
  assertAllocatedBatch,
  normalizePullBatchStamp,
} = require('./stock-preparation-pull-batch.cjs')

const APPLY_PERMISSIONS = Object.freeze(['write', 'admin'])
// The ONE decision a key in the reserved namespace refuses (ADR §5.2): an ADD. Its per-decision code.
const APPLY_MANUAL_KEY_RESERVED = 'APPLY_MANUAL_KEY_RESERVED'
const KNOWN_TARGET_WRITE_ERROR_CODES = Object.freeze(new Set([
  'create_record_failed',
  'duplicate_target_key',
  'field_mapping_failed',
  'missing_required_field',
  'patch_record_failed',
  'select_option_not_found',
  'target_field_type_mismatch',
  'target_record_validation_failed',
  'target_row_not_found',
  'target_scope_violation',
  // An `ext_` logical id reached the records-API boundary with no physical id
  // bound for it. Raised by `mapFieldName` — see the comment there for why this
  // is a refusal and not a fallback.
  'unmapped_extension_field',
  'unsupported_decision',
]))

class StockPreparationApplyWriterError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'StockPreparationApplyWriterError'
    this.details = details
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function requiredString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new StockPreparationApplyWriterError(`${field} is required`, { field })
  }
  return value.trim()
}

function optionalString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function normalizeFieldIdMap(value, field) {
  if (value === undefined || value === null) return {}
  if (!isPlainObject(value)) {
    throw new StockPreparationApplyWriterError(`${field} must be an object`, { field })
  }
  const out = {}
  for (const [logical, physical] of Object.entries(value)) {
    const logicalName = optionalString(logical)
    const physicalName = optionalString(physical)
    if (logicalName && physicalName) out[logicalName] = physicalName
  }
  return out
}

function normalizeTarget(input = {}) {
  if (!isPlainObject(input)) {
    throw new StockPreparationApplyWriterError('target must be an object', { field: 'target' })
  }
  return {
    sheetId: requiredString(input.sheetId, 'target.sheetId'),
    objectId: optionalString(input.objectId) || STOCK_PREPARATION_MAIN_TABLE_TEMPLATE.objectId,
    keyField: optionalString(input.keyField) || 'idempotencyKey',
    fieldIdMap: normalizeFieldIdMap(input.fieldIdMap, 'target.fieldIdMap'),
  }
}

function requireApplyPermission(permission) {
  if (!APPLY_PERMISSIONS.includes(permission)) {
    throw new StockPreparationApplyWriterError('apply requires Data Factory write/admin permission', {
      field: 'permission',
      permission,
    })
  }
  return permission
}

function normalizePlan(plan) {
  if (!isPlainObject(plan) || !Array.isArray(plan.decisions)) {
    throw new StockPreparationApplyWriterError('plan.decisions must be an array', { field: 'plan.decisions' })
  }
  return plan
}

function getRecordsApi(recordsApi) {
  if (!recordsApi || typeof recordsApi.queryRecords !== 'function' || typeof recordsApi.createRecord !== 'function' || typeof recordsApi.patchRecord !== 'function') {
    throw new StockPreparationApplyWriterError('C4 apply requires queryRecords/createRecord/patchRecord records API', {
      field: 'recordsApi',
    })
  }
  return recordsApi
}

// "Does this target bind logical ids to physical ids AT ALL?" — the same
// predicate the table-action completeness gate uses
// (stock-preparation-table-actions.cjs `targetFieldMapHasExplicitBindings`).
// An EMPTY map is a legitimate mode: the target is addressed by logical id and
// every key passes through untranslated. A map with at least one binding is the
// explicit mode, where a key that is absent from the map is a HOLE, not a
// pass-through.
function fieldIdMapHasExplicitBindings(fieldIdMap = {}) {
  for (const key of Object.keys(fieldIdMap || {})) {
    if (typeof fieldIdMap[key] === 'string' && fieldIdMap[key].trim()) return true
  }
  return false
}

/**
 * Translate ONE logical field id to its physical id.
 *
 * The raw-id fallback (`fieldIdMap[field] || field`) is kept for CANONICAL ids —
 * removing it would break the empty-map mode and every existing caller. It is
 * REFUSED for a tenant `ext_` id under an explicit map, and that refusal is the
 * point of this function.
 *
 * An `ext_` logical id has no meaning to the records API: the physical id is
 * `stableMetaId('fld', projectId, objectId, fieldId)`
 * (packages/core-backend/src/multitable/provisioning.ts:130-136, :146-148), so a
 * fallback would send a string that addresses NO column. Before this guard that
 * produced a silent write to a wrong/nonexistent field id, surfacing (if at all)
 * as an opaque host error at the very end of an apply. Now the hole is named at
 * the boundary, with the logical id that is missing from the map.
 */
function mapFieldName(field, fieldIdMap = {}, explicit = fieldIdMapHasExplicitBindings(fieldIdMap)) {
  const physical = fieldIdMap[field]
  if (physical) return physical
  if (explicit && isTenantExtensionField(field)) {
    throw new StockPreparationApplyWriterError(
      'target.fieldIdMap has no physical id for an extension field; refusing to fall back to the raw logical id',
      {
        code: 'unmapped_extension_field',
        reason: 'unmapped_extension_field',
        field,
      },
    )
  }
  return field
}

function mapRecordFields(record, fieldIdMap = {}) {
  // Computed ONCE per payload: the mode is a property of the map, not of the key.
  const explicit = fieldIdMapHasExplicitBindings(fieldIdMap)
  const out = {}
  for (const [field, value] of Object.entries(record || {})) {
    out[mapFieldName(field, fieldIdMap, explicit)] = value
  }
  return out
}

function fieldMapForTemplate(template) {
  return new Map((template.fields || []).map((field) => [field.id, field]))
}

function typeMismatch(field, expectedType) {
  return new StockPreparationApplyWriterError('target field value does not match the stock-preparation template type', {
    code: 'target_field_type_mismatch',
    field,
    expectedType,
    reason: 'type_mismatch',
  })
}

function normalizeValueForTemplateField(value, field) {
  if (value === undefined) return undefined
  if (value === null) return null
  if (!field || !field.type) return value

  if (field.type === 'string' || field.type === 'date' || field.type === 'select') {
    if (typeof value === 'string') return value
    if (typeof value === 'number' || typeof value === 'boolean') return String(value)
    throw typeMismatch(field.id, field.type)
  }

  if (field.type === 'number') {
    if (typeof value === 'number' && Number.isFinite(value)) return value
    if (typeof value === 'string' && value.trim()) {
      const parsed = Number(value)
      if (Number.isFinite(parsed)) return parsed
    }
    throw typeMismatch(field.id, field.type)
  }

  if (field.type === 'boolean') {
    if (typeof value === 'boolean') return value
    if (typeof value === 'string') {
      const normalized = value.trim().toLowerCase()
      if (normalized === 'true') return true
      if (normalized === 'false') return false
    }
    throw typeMismatch(field.id, field.type)
  }

  return value
}

function normalizePayloadForTemplate(payload, templateFields) {
  const out = {}
  for (const [field, value] of Object.entries(payload || {})) {
    out[field] = normalizeValueForTemplateField(value, templateFields.get(field))
  }
  return out
}

function decisionKey(decision, target) {
  const key = decision && typeof decision.idempotencyKey === 'string' && decision.idempotencyKey.trim()
    ? decision.idempotencyKey.trim()
    : decision && decision.record && typeof decision.record[target.keyField] === 'string'
      ? decision.record[target.keyField].trim()
      : decision && decision.patch && typeof decision.patch[target.keyField] === 'string'
        ? decision.patch[target.keyField].trim()
        : ''
  if (!key) {
    throw new StockPreparationApplyWriterError('decision.idempotencyKey is required for apply', {
      field: 'decision.idempotencyKey',
    })
  }
  return key
}

function assertNoHumanFields(payload, context, humanFields = HUMAN_PRESERVED_FIELD_IDS) {
  for (const field of humanFields) {
    if (Object.prototype.hasOwnProperty.call(payload, field)) {
      throw new StockPreparationApplyWriterError(`${context} must not include human-preserved field ${field}`, {
        field,
        context,
      })
    }
  }
}

// R-71 ⑦.4 PR-4: a PLM refresh never writes a machine write-back column (MACHINE_WRITEBACK_FIELD_IDS, today
// `issueConfirmDate`). The planner already keeps it out of every payload it builds; this is the writer's own
// copy of that wall, so a forged or hand-built plan is refused here too, before any lookup or write.
function assertNoMachineWritebackFields(payload, context) {
  for (const field of MACHINE_WRITEBACK_FIELD_IDS) {
    if (Object.prototype.hasOwnProperty.call(payload, field)) {
      throw new StockPreparationApplyWriterError(`${context} must not include machine write-back field ${field}`, {
        field,
        context,
      })
    }
  }
}

// The PR-8 one-re-read band must never contain a machine write-back column: if it did, a write-back landing
// between plan and apply would stop the whole pull with `machine_columns_moved` instead of sending the patch
// once more. The band is derived from the planner's writable band, which already excludes these ids; this
// makes that a checked property rather than an inherited one.
function assertWrittenBandExcludesMachineWriteback(band) {
  for (const field of MACHINE_WRITEBACK_FIELD_IDS) {
    if (band.includes(field)) {
      throw new StockPreparationApplyWriterError(`the plugin-written band must not include machine write-back field ${field}`, {
        field,
      })
    }
  }
  return band
}

// The per-row lookup, unchanged: ONE key, `LIMIT 2` so that "more than one row carries this key"
// is detectable without reading the whole match set.
async function queryRecordsForKey(recordsApi, target, key) {
  const physicalKey = mapFieldName(target.keyField, target.fieldIdMap)
  return callRecordsApi('queryRecords', () => recordsApi.queryRecords({
    sheetId: target.sheetId,
    filters: { [physicalKey]: key },
    limit: 2,
    offset: 0,
  }))
}

// ---------------------------------------------------------------------------
// W9: per-chunk batch idempotency-key lookup.
//
// WHY. `data ->> $k = $v` has no index, so the planner walks
// `idx_meta_records_sheet_id_id` over EVERY row of the target sheet and heap-fetches each ~1.3KB
// JSONB to evaluate the filter. Measured read-only on 222 (2026-09-07, EXPLAIN ANALYZE): 52,560
// rows removed by filter, ~114ms per lookup, and per-row apply cost rising linearly with the rows
// already in the target sheet — 47.07 / 62.72 / 82.99 ms per row at 13k / 26k / 39k existing rows
// (least squares: 1.382ms per thousand rows + 28.34ms, residuals <= 1.54ms). A new key is the worst
// case and the common one: nothing matches, so the scan always runs to the end of the table. The
// UPDATE path pays the same, because `LIMIT 2` cannot stop until it has proven there is no second
// row. #5524's metadata memo is orthogonal and does not touch this.
//
// WHAT THIS IS NOT. It is not a new behaviour and not a new predicate: one `= ANY(list)` query per
// chunk asks precisely the union of the per-row `= $key` questions this loop asks today, and the
// answers are then handed out per key. Same duplicate guard, same "first by id" winner, same
// results/counts/evidence. Everything below exists to keep that equivalence provable, and every
// case it cannot prove falls back to the per-row path rather than guessing.
//
// CONCURRENCY — stated plainly, because it does widen a window. Today a competing writer that
// inserts the same key between this lookup and this row's create loses to nothing: there is no
// unique constraint on the key and no lock, so both rows land. Prefetching moves that read to the
// top of the chunk, so the window for one row grows from "this row's own lookup" to "this chunk"
// (<= 1000 rows, typically 100). It is the SAME risk, wider — not a new class of failure, and not
// one this PR closes. Closing it takes a unique index on the key plus an upsert, which is a
// separate change (DDL, and it must pass the proven-tenant gate first).
//
// The same window has a second, milder shape worth naming: if a competing writer DELETES the target
// row inside it, this path patches a row id that is gone and the decision fails
// `target_row_not_found`, where the per-row path would have re-read, seen nothing, and created. Same
// window, different observable outcome (`created` becomes `failed`); no row is corrupted and the
// next apply of that key creates it.
const BATCH_KEY_LOOKUP_ENV = 'MULTITABLE_STOCK_PREP_BATCH_KEY_LOOKUP'

// The four spellings an operator reaching for a rollback handle actually types. A single accepted
// spelling is a bad property for the ONLY off switch of a default-on behaviour: `0` or `off`
// silently reading as "on" is exactly the failure you discover during the incident.
const BATCH_KEY_LOOKUP_OFF_VALUES = new Set(['false', '0', 'off', 'no'])

// Matches `LARGE_BOM_APPLY_MAX_CHUNK_SIZE`: the largest chunk this writer is ever handed by the
// route that has a cap. Past it, batching stops being a batch (see `prefetchIdempotencyKeyIndex`).
const BATCH_KEY_LOOKUP_MAX_KEYS = 1000

// Default ON. The switch exists ONLY to roll back to the per-row path in production without a
// redeploy; it is not a feature toggle for a second behaviour, because there is no second
// behaviour to choose. Any value outside the off list (including empty/unset) leaves it on.
function batchKeyLookupDisabled(env = process.env) {
  const raw = env && env[BATCH_KEY_LOOKUP_ENV]
  return BATCH_KEY_LOOKUP_OFF_VALUES.has(String(raw === undefined || raw === null ? '' : raw).trim().toLowerCase())
}

// Which key does a returned row carry? `pre_mapped` targets (both apply callers) hand the records
// API physical ids and get physical ids back; a `logical`-mode fence translates them back to the
// template's own ids. Those are the only two spellings of the SAME field. Anything else — no
// `data`, key absent, a NON-STRING value, a value that is not one of the keys we asked for — is NOT
// attributed to a guess; the caller falls back to per-row lookups for the whole chunk.
//
// WHY ONLY A STRING. The server decided which rows come back using `data ->> $k` — PostgreSQL's own
// text projection of the stored JSON value. This function has to reproduce that decision to hand
// each row to the right key, and `String(value)` is NOT the same function for non-strings: jsonb
// keeps a number's scale, so a stored `1.0` projects to "1.0" while `String(1)` is "1", and an
// integer past 2^53 is rounded by JS on the way in. If a row whose key is a JSON number were
// attributed by that re-derivation, it could land under a DIFFERENT key that is also in this chunk
// — `index.has()` would say yes, the guard below would never fire, and the row would be patched
// with the other key's payload while its own key inserted a duplicate. Silent, and green. So a
// non-string is simply unattributable here: PostgreSQL, not this file, gets to decide, and the
// whole chunk goes back to the per-row path. (Reachability is narrow — `decisionKey()` always
// yields a string and the template declares the key as `string` — but a numeric value can sit in
// that column from a migration, a direct SQL load, or a `fieldIdMap` pointing the key at a numeric
// column, and "narrow" is not "impossible".)
function readRecordKeyValue(record, physicalKey, logicalKey) {
  const data = record && record.data
  if (!isPlainObject(data)) return null
  const candidates = physicalKey === logicalKey ? [physicalKey] : [physicalKey, logicalKey]
  for (const candidate of candidates) {
    if (!Object.prototype.hasOwnProperty.call(data, candidate)) continue
    const value = data[candidate]
    return typeof value === 'string' ? value : null
  }
  return null
}

// Every key this chunk will look up, in decision order, de-duplicated. Only the three decisions
// that actually call `findExistingRecord`; `skip` / `manual_confirm` never do (and are not required
// to carry a key at all), and an unsupported decision throws before it gets there.
function collectLookupKeys(plan, target) {
  const keys = []
  const seen = new Set()
  for (const entry of plan.decisions) {
    const decision = entry || {}
    if (decision.decision !== DECISIONS.ADD
      && decision.decision !== DECISIONS.UPDATE
      && decision.decision !== DECISIONS.INACTIVE) continue
    let key
    try {
      key = decisionKey(decision, target)
    } catch (error) {
      // A decision with no key fails on its own row later, with its own error, exactly as today.
      continue
    }
    if (seen.has(key)) continue
    seen.add(key)
    keys.push(key)
  }
  return keys
}

/**
 * One query for the whole chunk → `Map<key, records[]>`, or `null` meaning "use the per-row path".
 *
 * `null` is returned — never a partial or optimistic index — whenever the batch cannot be shown to
 * carry the same answer as the per-row lookups: switch off, host cannot filter by a list, more keys
 * than one chunk can hold, the query failed or returned a non-array, the row set hit its upper
 * bound (so rows may have been cut off), or a returned row cannot be attributed to a key we asked
 * for (which includes any non-string key value — see `readRecordKeyValue`). Falling back costs the
 * chunk its speed-up and nothing else: the per-row path then re-runs each lookup and surfaces each
 * failure on its own row, which is exactly today's behaviour.
 */
async function prefetchIdempotencyKeyIndex({ recordsApi, target, plan }) {
  if (batchKeyLookupDisabled()) return null
  if (recordsApi.supportsFilterValueLists !== true) return null
  try {
    const keys = collectLookupKeys(plan, target)
    if (keys.length === 0) return new Map()
    // A chunk this large is not a chunk. The large-BOM route already caps at 1000 decisions, so
    // this is unreachable from that path; the small-BOM path is bounded only by `action.maxRows`,
    // whose cap block allows absurd values. Rather than build a text[] with a million elements and
    // ask the host to hand back two million rows, fall back to the per-row path — which is what a
    // plan that big does today anyway.
    if (keys.length > BATCH_KEY_LOOKUP_MAX_KEYS) return null
    const logicalKey = target.keyField
    const physicalKey = mapFieldName(logicalKey, target.fieldIdMap)
    // Upper bound, never a silent truncation. Under the per-row semantics a key needs at most 2
    // rows to decide (1 = hit, >1 = duplicate), so 2 rows per key is everything this index can
    // possibly need; the `+1` makes "the host had more to give" observable instead of invisible.
    // CONTRACT with the host: `queryRecords` must apply the `limit` it is given, unchanged. That is
    // what the in-repo host does today (`query-service.queryRecords` pushes it straight into
    // `LIMIT $n`, and neither `plugin-scope` nor the target fence rewrites it), and the bound below
    // is only a truncation detector while it holds. If a future host ever CLAMPS `limit` to some
    // ceiling of its own, a chunk asking for more than that ceiling would come back short, the
    // `>= limit` test would not fire, and keys whose rows were cut off would be treated as new and
    // inserted a second time. A host that wants to cap this must reject the request, not shrink it.
    const limit = keys.length * 2 + 1
    const records = await recordsApi.queryRecords({
      sheetId: target.sheetId,
      filters: { [physicalKey]: keys },
      limit,
      offset: 0,
    })
    if (!Array.isArray(records)) return null
    if (records.length >= limit) return null
    const index = new Map(keys.map((key) => [key, []]))
    for (const record of records) {
      const value = readRecordKeyValue(record, physicalKey, logicalKey)
      if (value === null || !index.has(value)) return null
      index.get(value).push(record)
    }
    return index
  } catch (error) {
    return null
  }
}

// After a successful write the index must agree with the table, or a SECOND decision carrying the
// same key inside this same chunk would still see "no such row" and insert a duplicate. A write
// whose row id we cannot learn drops the key from the index instead of recording a lie — the next
// lookup for it then goes back to the database.
function rememberWrittenRow(keyIndex, key, recordId) {
  if (!keyIndex) return
  if (typeof recordId === 'string' && recordId.trim()) {
    keyIndex.set(key, [{ id: recordId }])
    return
  }
  keyIndex.delete(key)
}

async function findExistingRecord(recordsApi, target, key, keyIndex = null) {
  // A key missing from the index was never prefetched (or was dropped by `rememberWrittenRow`), so
  // it is asked for directly rather than assumed absent.
  const records = keyIndex && keyIndex.has(key)
    ? keyIndex.get(key)
    : await queryRecordsForKey(recordsApi, target, key)
  if (!Array.isArray(records)) {
    throw new StockPreparationApplyWriterError('queryRecords must return an array', { field: 'recordsApi.queryRecords' })
  }
  if (records.length > 1) {
    throw new StockPreparationApplyWriterError('multiple target rows match idempotency key', {
      code: 'duplicate_target_key',
    })
  }
  return records[0] || null
}

function copyPayload(value, field) {
  if (!isPlainObject(value)) {
    throw new StockPreparationApplyWriterError(`${field} must be an object`, { field })
  }
  return { ...value }
}

function errorName(error) {
  return typeof (error && error.name) === 'string' && error.name.trim()
    ? error.name.trim()
    : ''
}

function errorRawCode(error) {
  return typeof (error && error.code) === 'string' && error.code.trim()
    ? error.code.trim()
    : ''
}

function errorMessage(error) {
  return typeof (error && error.message) === 'string'
    ? error.message
    : String(error || '')
}

function messageMatches(error, pattern) {
  return pattern.test(errorMessage(error))
}

function isTypeMismatchMessage(error) {
  return messageMatches(error, /value must be|must be (a )?(string|number|boolean)|Number value must be finite|String value must be string|Boolean value must be boolean/i)
}

function classifyTargetWriteError(error, operation = 'apply') {
  const detailsCode = typeof (error && error.details && error.details.code) === 'string'
    ? error.details.code
    : ''
  if (KNOWN_TARGET_WRITE_ERROR_CODES.has(detailsCode)) return detailsCode

  const rawCode = errorRawCode(error)
  if (rawCode === 'FIELD_READONLY' || rawCode === 'FIELD_HIDDEN' || rawCode === 'TARGET_SCOPE_VIOLATION') {
    return 'target_scope_violation'
  }
  if (rawCode === 'VALIDATION_ERROR') {
    if (messageMatches(error, /invalid (multi-)?select option/i)) return 'select_option_not_found'
    if (isTypeMismatchMessage(error)) return 'target_field_type_mismatch'
    return 'target_record_validation_failed'
  }

  const name = errorName(error)
  if (name === 'StockPreparationApplyWriterError') return 'target_record_validation_failed'
  if (name === 'RecordNotFoundError' || name === 'MultitableRecordNotFoundError') return 'target_scope_violation'
  if (name === 'RecordValidationError' || name === 'MultitableRecordValidationError' || name === 'RecordValidationFailedError') {
    if (messageMatches(error, /invalid (multi-)?select option/i)) return 'select_option_not_found'
    if (isTypeMismatchMessage(error)) return 'target_field_type_mismatch'
    return 'target_record_validation_failed'
  }
  if (name === 'RecordPatchFieldValidationError') {
    if (messageMatches(error, /select/i)) return 'select_option_not_found'
    return 'target_record_validation_failed'
  }

  if (messageMatches(error, /unknown field(id)?/i)) return 'field_mapping_failed'
  if (messageMatches(error, /invalid (multi-)?select option/i)) return 'select_option_not_found'
  if (messageMatches(error, /required/i)) return 'missing_required_field'
  if (isTypeMismatchMessage(error)) return 'target_field_type_mismatch'
  if (messageMatches(error, /insufficient permissions|scope violation|not allowed|readonly|hidden/i)) return 'target_scope_violation'
  if (messageMatches(error, /validation failed|value must|field is|must be/i)) return 'target_record_validation_failed'

  return operation === 'patchRecord' ? 'patch_record_failed' : 'create_record_failed'
}

function sanitizeTargetWriteMessage(code, operation = 'apply') {
  const action = operation === 'patchRecord'
    ? 'patch target row'
    : operation === 'createRecord'
      ? 'create target row'
      : operation === 'queryRecords'
        ? 'query target rows'
        : 'apply target row'
  return `${action} failed: ${code}`
}

function wrapTargetWriteError(error, operation) {
  if (error instanceof StockPreparationApplyWriterError) return error
  const code = classifyTargetWriteError(error, operation)
  return new StockPreparationApplyWriterError(sanitizeTargetWriteMessage(code, operation), {
    code,
    operation,
  })
}

async function callRecordsApi(operation, callback) {
  try {
    return await callback()
  } catch (error) {
    throw wrapTargetWriteError(error, operation)
  }
}

// THE PROJECT WRITE FENCE (batch-refresh phase 0 step 1). Optional: absent, every line below runs exactly
// as before. Present (both stock-prep apply callers pass the lease guard), it is awaited IMMEDIATELY
// before each createRecord / patchRecord — after the existing-row lookup, so nothing sits between the
// lease CAS and the host write but the payload mapping — and it THROWS (`error.fence === true`) when
// this run may no longer write: the lease was lost, the plan was superseded, or the lock store failed.
// The loop in applyStockPreparationPlan stops on that throw instead of recording one failed row and
// writing the next.
async function fenceBeforeWrite(writeFence, meta) {
  if (writeFence) await writeFence.beforeWrite(meta)
}

// HOST FENCED WRITE (Codex review P1-a). The pre-write CAS above detects a lost lease EARLY and renews it,
// but it is a separate transaction from the host write. So every fenced create / patch also hands the host
// the guard's lease + generation (`writeFence` on the records call); the host re-checks them with
// SELECT ... FOR SHARE INSIDE the record write transaction and refuses the write when they no longer
// hold. A host refusal (nothing written) becomes the guard's own fence error, which stops the loop.
//
// FAIL CLOSED: a fenced run (every production stock-prep write — both callers require the lease guard)
// refuses before any IO when the guard cannot supply the host fence, or the records surface does not
// declare that it honours one: a fence sent to a host that silently ignores it would look protected and
// not be. Exported so both callers can refuse BEFORE they spend a token / touch a job; the writer
// re-checks it itself, so no caller can skip it.
function assertHostFencedWriteSupported(recordsApi, writeFence) {
  if (!writeFence) return
  // `withHostWrite` (review round 6, N6): the guard must be told while a host write is in flight, so its
  // heartbeat never queues behind the holder's own write transaction — required, like the host-fence half.
  if (typeof writeFence.hostWriteFence !== 'function' || typeof writeFence.hostFenceRefused !== 'function'
    || typeof writeFence.withHostWrite !== 'function'
    || !recordsApi || recordsApi.supportsWriteFence !== true) {
    throw new StockPreparationProjectWriteLockError(501, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'the records host does not support fenced writes; nothing is written without them', { reason: 'host_fence_unsupported' })
  }
}

function hostFenceInput(writeFence) {
  return writeFence ? { writeFence: writeFence.hostWriteFence() } : {}
}

// A fenced host call runs INSIDE the guard's host-write bracket (`withHostWrite`): while the host's
// transaction holds the lease row FOR SHARE, the guard skips its heartbeat tick instead of queueing a CAS
// behind the holder's own write (review round 6, N6). An unfenced call runs exactly as before.
async function callFencedRecordsApi(operation, writeFence, callback) {
  try {
    return await (writeFence ? writeFence.withHostWrite(callback) : callback())
  } catch (error) {
    if (writeFence && isHostWriteFenceError(error)) throw await writeFence.hostFenceRefused(error)
    throw wrapTargetWriteError(error, operation)
  }
}

// 批次标识 BI-1b (design §3.4, G2): a failed allocation STOPS THE RUN (`error.stopsRun`, the PR-8 flag and loop break),
// never a per-row failure that lets the loop continue into the next create. INACTIVE decisions are emitted after every
// ADD, so a stop at the first create runs none of them: batch-1 rows are never set 有效=否 without their copies. A typed
// refusal keeps its own status and code (409 INSTALL_IN_PROGRESS / CONFLICT / EXECUTION_CLOSED / NOT_READY / LEASE_LOST,
// 503 STORE_FAILED); anything untyped is the ledger's 503. `partial` is decided by the caller (rows an earlier decision
// of this run wrote).
function pullBatchAllocationStop(error) {
  const typed = error && Number.isInteger(error.status) && error.status >= 400 && typeof error.code === 'string'
    ? error
    : new StockPreparationPullBatchError(PULL_BATCH_ERROR_CODES.STORE_FAILED, 'the pull-batch ledger could not open or join this pull\'s batch; nothing more was written', { operation: 'allocate', partial: false })
  typed.stopsRun = true
  return typed
}

function prepareAddDecision({ target, decision, humanFields, templateFields }) {
  const key = decisionKey(decision, target)
  // 人工补充行 B1 (ADR §5.2): an ADD never mints a key in the reserved `manual:` namespace (a PLM key starts with `{`,
  // so only a defect or a forged plan gets here). Refused HERE, right after the key is taken and before any lookup or
  // write, so this one decision fails APPLY_MANUAL_KEY_RESERVED and the run goes on. Deliberately NOT inside the shared
  // `decisionKey`: the batch prefetch, the UPDATE / INACTIVE path, the result rows and the failure bookkeeping all
  // call it, and putting the refusal there would fail every UPDATE / INACTIVE of such a key one by one.
  if (isManualPrefixKey(key)) {
    throw new StockPreparationApplyWriterError('an add decision must not carry a key in the reserved manual: namespace', {
      code: APPLY_MANUAL_KEY_RESERVED,
      decision: DECISIONS.ADD,
    })
  }
  const record = copyPayload(decision.record, 'decision.record')
  if (!Object.prototype.hasOwnProperty.call(record, target.keyField)) record[target.keyField] = key
  assertNoHumanFields(record, 'add record', humanFields)
  assertNoMachineWritebackFields(record, 'add record')
  return { key, record: normalizePayloadForTemplate(record, templateFields) }
}

// The normal apply supplies expectedRecords. Only a run of plain ADDs can use the bounded
// host transaction. A key must be positively known absent, and unique within this window.
// If any row needs the regular path, use it for this entire window in original order.
const CREATE_BATCH_SIZE = 100

function prepareCreateBatch({ decisions, target, humanFields, templateFields, keyIndex }) {
  if (decisions.length < 2 || !keyIndex || keyIndex.size !== decisions.length) return null
  const batch = []
  try {
    for (const decision of decisions) {
      const { key, record } = prepareAddDecision({ target, decision, humanFields, templateFields })
      if (keyIndex.get(key)?.length !== 0 || record[target.keyField] !== key) return null
      batch.push({ key, data: mapRecordFields(record, target.fieldIdMap) })
    }
  } catch {
    // No allocation or writes yet. The ordinary path will report the individual row errors.
    return null
  }
  return batch
}

async function applyAddDecision({ recordsApi, target, decision, humanFields, templateFields, keyIndex, writeFence, index, pullBatch, expectedRecords, predecessorDecisions }) {
  let { key, record } = prepareAddDecision({ target, decision, humanFields, templateFields })
  const sourceKey = decision.prepFieldsFromKey
  const existing = await findExistingRecord(recordsApi, target, key, sourceKey ? null : keyIndex)
  if (existing && existing.id) {
    if (sourceKey) throw writerStop('prep_successor_changed', decision.decision)
    await fenceBeforeWrite(writeFence, { index, decision: decision.decision, operation: 'patchRecord' })
    const updated = await callFencedRecordsApi('patchRecord', writeFence, () => recordsApi.patchRecord({
      sheetId: target.sheetId,
      recordId: existing.id,
      changes: mapRecordFields(record, target.fieldIdMap),
      ...hostFenceInput(writeFence),
    }))
    const recordId = updated && updated.id ? updated.id : existing.id
    rememberWrittenRow(keyIndex, key, recordId)
    return { status: 'updated', recordId }
  }

  const expected = sourceKey ? expectedRecords?.get(sourceKey) : null
  let predecessorChanges
  if (sourceKey) {
    const retirement = predecessorDecisions.get(sourceKey)
    if (!writeFence || !expected || sourceKey === key || retirement?.prepFieldsSuccessorKey !== key
      || expected.row.active !== true || expected.row.projectNo !== record.projectNo
      || expected.row.componentSourceId !== record.componentSourceId || retirement.patch?.active !== false) {
      throw writerStop('prep_predecessor_changed', decision.decision)
    }
    const predecessor = await rereadExpectedRecord({ recordsApi, target, key: sourceKey, expected, decision: decision.decision })
    if (predecessor.version !== expected.version || !samePrepValues(logicalRowOf(predecessor, target), expected.row)) {
      throw writerStop('prep_predecessor_changed', decision.decision)
    }
    predecessorChanges = normalizePayloadForTemplate(retirement.patch, templateFields)
    assertNoHumanFields(predecessorChanges, 'inactive patch', humanFields)
    assertNoMachineWritebackFields(predecessorChanges, 'inactive patch')
    const carried = prepValues(expected.row)
    for (const [field, value] of Object.entries(carried)) {
      if (!humanFields.includes(field) || templateFields.get(field)?.type !== PREP_FIELD_TYPES[field] || !validPrepValue(field, value)) {
        throw writerStop('prep_predecessor_changed', decision.decision)
      }
    }
    record = { ...record, ...carried }
  }

  // 批次标识 BI-1b (design §3.4; E10 §4.5): the CREATE leg alone stamps — the patch leg above writes NEITHER band cell.
  // The batch is allocated (lazily, once per run) after the lookup found no row and BEFORE the fence CAS and the host
  // write, so no row can carry a label whose ledger row and execution link are not already committed. The two cells
  // join the payload AFTER the logical->physical mapping, under their physical ids (never through target.fieldIdMap).
  const pullBatchCells = pullBatch ? await pullBatch.cellsFor(key) : null
  await fenceBeforeWrite(writeFence, { index, decision: decision.decision, operation: 'createRecord' })
  const data = { ...mapRecordFields(record, target.fieldIdMap), ...pullBatchCells }
  const createInput = { sheetId: target.sheetId, data, ...hostFenceInput(writeFence) }
  const created = await callFencedRecordsApi('createRecord', writeFence, async () => {
    if (!expected) return recordsApi.createRecord(createInput)
    try {
      return await recordsApi.replaceStockPreparationRecord({
        ...createInput,
        predecessorId: expected.id,
        expectedVersion: expected.version,
        predecessorChanges: mapRecordFields(predecessorChanges, target.fieldIdMap),
      })
    } catch (error) {
      if (isRecordVersionConflict(error)) return null
      throw error
    }
  })
  if (expected && !created) throw writerStop('prep_predecessor_changed', decision.decision)
  const recordId = created && created.id
  rememberWrittenRow(keyIndex, key, recordId)
  if (pullBatchCells) pullBatch.stamped += 1
  return { status: 'created', recordId, ...(expected ? { retiredRecordId: expected.id } : {}) }
}

// ── batch-refresh step 5 PR-8: THE VERSION FENCE ON A PLANNED PATCH (design §10.3 (2) last sentence, D-2; the
// generic F15 hazard; plan §3.4 实施细则 / §5.1 「普通人工填写可继续；机器写入不得覆盖它…把仅人工字段变化与机器字段
// 变化区别处理」, A12 「必要的版本重试不写旧人工值」「机器字段改变则拒绝旧批准」).
//
// WHY. The host's patchRecord is a read-modify-write: it reads the record, merges the patch into what it read and
// writes the merged `data` back (packages/core-backend/src/multitable/records.ts `patchRecord`). Without an
// `expectedVersion` the UPDATE carries no version predicate, so a person's edit that commits between the host's read
// and its UPDATE is LOST (overwritten from the stale read). With one, the UPDATE is `... AND version = $n` and the
// host refuses with MultitableRecordVersionConflictError instead.
//
// WHERE THE VERSION COMES FROM. The caller's IN-LEASE recompute (`expectedRecords`, a Map keyed by idempotency key:
// `{ id, version, row }` of the one existing row the plan was computed against) — never a token, a preview or a stored
// artifact (O-10). A key without an entry is patched exactly as before (byte-identical host call). The small lane's
// apply passes the map for its UPDATE / INACTIVE decisions; the large chunk and an ADD that finds an existing row pass
// none (PR-8 correction of design D-2 / §17: those two keep the pre-PR-8 host call, stated as a residual).
//
// THE ONE-RE-READ RULE. A version conflict re-reads THAT key ONCE through a fresh per-key query (never the prefetch
// index), and compares the columns THE PLUGIN WRITES (the pack-aware plm_system band plus the RUN stamps — the same
// derivation the human wall uses) between the re-read row and the row the plan was computed against:
//   * only columns the plugin does NOT write moved (a person filled a human column) => the patch is sent ONCE more with
//     the fresh version — the patch itself is never rebuilt from the re-read row, so it never carries a human value;
//   * a plugin-written column moved, the row is gone / replaced / doubled, or the second attempt conflicts again =>
//     the WHOLE RUN STOPS (409 STOCK_PREP_CHANGE_PLAN_STALE with a closed reason and the partial counts) — no blind
//     retry, nothing after it is written.
// A stop is reported like a fenced stop (`status: 'aborted'`): the caller rethrows it with its partial outcome.
const CHANGE_PLAN_STALE_CODE = 'STOCK_PREP_CHANGE_PLAN_STALE'
const WRITER_STOP_REASONS = Object.freeze([
  'record_replaced',
  'record_missing',
  'duplicate_target_key',
  'machine_columns_moved',
  'prep_predecessor_changed',
  'prep_successor_changed',
  'version_conflict_repeated',
])

// The records service's optimistic-concurrency refusal (multitable/record-errors.ts MultitableRecordVersionConflictError:
// `code = 'VERSION_CONFLICT'`, name set in its constructor) — matched on BOTH handles, exactly as the carry confirm
// does (stock-preparation-confirm-writes.cjs `isRecordVersionConflict`), BEFORE the generic wrapping.
function isRecordVersionConflict(error) {
  if (!error) return false
  return error.code === 'VERSION_CONFLICT' || error.name === 'MultitableRecordVersionConflictError'
}

// Batch-refresh step 6a-1 (S6-1, design §3.3 / RR G8; rebaseline S6-1 (2)): THE WRITER-SCOPED PRE-IO MARKER. The writer
// sets `error.writerPhase = 'pre_io'` (and `error.writerPreIoReason`, one of the closed list below) on EXACTLY the
// refusals it raises before ANY record IO of the run, at their call sites in applyStockPreparationPlan, and nowhere
// else: never on a stop inside the loop (`writerStop`, a fence stop, a pull-batch allocation stop) and never on
// `metadata_scope_incomplete`. The governed apply's best-effort failed finish self-verifies a run ONLY on this marker
// (zero writes, zero attempts are then provable) — never on `details.partial === false`, which `writerStop` and the lock
// also set with other meanings. The zero-IO refusals at the very top of the writer (permission, plan shape, the first
// suspension check, the target, the expected-records map) are deliberately UNMARKED: leaving a refusal unmarked is fail
// safe (the run stays recoverable instead of self-verified).
const WRITER_PRE_IO_REASONS = Object.freeze([
  // 批次标识 (R-65): the stamp admission — the writer's ONE copy (admittedPullBatchStampOf, which
  // assertWriterAdmitsPullBatchStamp also runs), 500 STAMP_INVALID, before the fence refusal below.
  'pull_batch_stamp_admission',
  'write_fence_required',
  // PR-3a: the governance tripwire (assertWriterAdmitsPlan: its suspension re-check and the four governance reasons).
  'governance_tripwire',
  'host_fence_unsupported',
])

function markWriterPreIo(error, reason) {
  if (!WRITER_PRE_IO_REASONS.includes(reason)) throw new Error(`markWriterPreIo: ${reason} is not a writer pre-IO reason`)
  if (error && typeof error === 'object') {
    error.writerPhase = 'pre_io'
    error.writerPreIoReason = reason
  }
  return error
}

function preIo(reason, fn) {
  try {
    return fn()
  } catch (error) {
    throw markWriterPreIo(error, reason)
  }
}

function writerStop(reason, decision) {
  const error = new StockPreparationProjectWriteLockError(409, CHANGE_PLAN_STALE_CODE, 'a row this plan was computed against changed while it was being written; preview again', {
    reason,
    decision: decision || null,
    partial: false,
  })
  error.stopsRun = true
  return error
}

function normalizeExpectedRecords(value) {
  if (value === undefined || value === null) return null
  if (!(value instanceof Map)) {
    throw new StockPreparationApplyWriterError('expectedRecords must be a Map keyed by idempotency key', { field: 'expectedRecords' })
  }
  for (const [key, entry] of value.entries()) {
    if (typeof key !== 'string' || key.trim() === '' || !isPlainObject(entry)
      || typeof entry.id !== 'string' || entry.id.trim() === ''
      || !Number.isSafeInteger(entry.version) || entry.version < 1
      || !isPlainObject(entry.row)) {
      throw new StockPreparationApplyWriterError('expectedRecords entries must be { id, version, row }', { field: 'expectedRecords' })
    }
  }
  return value
}

// A record as the plugin reads it, in LOGICAL field ids (the inverse of the target's fieldIdMap — the same unmapping
// the project-scoped reader applies, stock-preparation-table-actions.cjs `unmapRecordFields`).
function logicalRowOf(record, target) {
  const data = isPlainObject(record && record.data) ? record.data : {}
  const inverse = {}
  for (const [logical, physical] of Object.entries(target.fieldIdMap || {})) inverse[physical] = logical
  const out = {}
  for (const [field, value] of Object.entries(data)) out[inverse[field] || field] = value
  return out
}

function stableValue(value) {
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableValue(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value)
}

// The plugin-written band of a logical row: [field, present, value] per band field (an absent cell and an explicit
// null are told apart, so a write of null into a never-set machine column reads as a move — fail closed).
function writtenBandDigest(row, band) {
  return stableValue(band.map((field) => {
    const present = Object.prototype.hasOwnProperty.call(row, field)
    return [field, present, present ? row[field] : null]
  }))
}

async function patchOnce({ recordsApi, target, recordId, patch, writeFence, expectedVersion }) {
  return callFencedRecordsApi('patchRecord', writeFence, async () => {
    try {
      return {
        updated: await recordsApi.patchRecord({
          sheetId: target.sheetId,
          recordId,
          changes: mapRecordFields(patch, target.fieldIdMap),
          expectedVersion,
          ...hostFenceInput(writeFence),
        }),
      }
    } catch (error) {
      // Recognised BEFORE `wrapTargetWriteError` would turn it into a generic row failure.
      if (isRecordVersionConflict(error)) return { versionConflict: true }
      throw error
    }
  })
}

// One fresh per-key read (never the prefetch index): exactly one record, the planned id.
async function rereadExpectedRecord({ recordsApi, target, key, expected, decision }) {
  const records = await queryRecordsForKey(recordsApi, target, key)
  if (!Array.isArray(records)) {
    throw new StockPreparationApplyWriterError('queryRecords must return an array', { field: 'recordsApi.queryRecords' })
  }
  if (records.length > 1) throw writerStop('duplicate_target_key', decision)
  if (records.length === 0 || !records[0] || !records[0].id) throw writerStop('record_missing', decision)
  if (records[0].id !== expected.id) throw writerStop('record_replaced', decision)
  return records[0]
}

async function patchWithVersionFence({ recordsApi, target, key, patch, existing, expected, band, writeFence, index, decision, protectSpecification }) {
  const first = await patchOnce({ recordsApi, target, recordId: existing.id, patch, writeFence, expectedVersion: expected.version })
  if (!first.versionConflict) return first.updated
  const fresh = await rereadExpectedRecord({ recordsApi, target, key, expected, decision })
  if (!Number.isSafeInteger(fresh.version) || fresh.version < 1) throw writerStop('record_missing', decision)
  const freshRow = logicalRowOf(fresh, target)
  if (writtenBandDigest(freshRow, band) !== writtenBandDigest(expected.row, band)) {
    throw writerStop('machine_columns_moved', decision)
  }
  if (protectSpecification && changesProtectedStockPreparationSpec(freshRow, patch.componentSpec)) {
    throw writerStop('protected_spec_change', decision)
  }
  // Only columns the plugin does not write moved: the SAME patch once more, against the fresh version, behind the
  // fence again (the lease may have moved while this row was re-read).
  await fenceBeforeWrite(writeFence, { index, decision, operation: 'patchRecord' })
  const second = await patchOnce({ recordsApi, target, recordId: fresh.id, patch, writeFence, expectedVersion: fresh.version })
  if (second.versionConflict) throw writerStop('version_conflict_repeated', decision)
  return second.updated
}

async function applyPatchDecision({ recordsApi, target, decision, humanFields, templateFields, keyIndex, writeFence, index, expectedRecords, writtenBand, protectCompletedSpecifications }) {
  const key = decisionKey(decision, target)
  let patch = copyPayload(decision.patch, 'decision.patch')
  assertNoHumanFields(patch, `${decision.decision} patch`, humanFields)
  assertNoMachineWritebackFields(patch, `${decision.decision} patch`)
  patch = normalizePayloadForTemplate(patch, templateFields)

  const existing = await findExistingRecord(recordsApi, target, key, keyIndex)
  if (!existing || !existing.id) {
    throw new StockPreparationApplyWriterError(`${decision.decision} target row not found`, {
      code: 'target_row_not_found',
      decision: decision.decision,
    })
  }

  const expected = expectedRecords ? expectedRecords.get(key) : undefined
  // The row the lookup found is not the row the plan was computed against (deleted and re-created under the same
  // key since the recompute): nothing of this decision is written, and the run stops.
  if (expected && existing.id !== expected.id) throw writerStop('record_replaced', decision.decision)
  const protectSpecification = protectCompletedSpecifications && Object.hasOwn(patch, 'componentSpec')
  if (protectSpecification && !expected) throw writerStop('protected_spec_unverified', decision.decision)
  if (protectSpecification && changesProtectedStockPreparationSpec(expected.row, patch.componentSpec)) {
    throw writerStop('protected_spec_change', decision.decision)
  }
  await fenceBeforeWrite(writeFence, { index, decision: decision.decision, operation: 'patchRecord' })
  const updated = expected
    ? await patchWithVersionFence({
      recordsApi, target, key, patch, existing, expected, band: writtenBand, writeFence, index,
      decision: decision.decision, protectSpecification,
    })
    : await callFencedRecordsApi('patchRecord', writeFence, () => recordsApi.patchRecord({
      sheetId: target.sheetId,
      recordId: existing.id,
      changes: mapRecordFields(patch, target.fieldIdMap),
      ...hostFenceInput(writeFence),
    }))
  const recordId = updated && updated.id ? updated.id : existing.id
  rememberWrittenRow(keyIndex, key, recordId)
  return { status: 'updated', recordId }
}

function incrementCounts(counts, decision, status) {
  if (decision === DECISIONS.ADD && status === 'created') counts.created += 1
  if (decision === DECISIONS.ADD && status === 'updated') counts.updated += 1
  if (decision === DECISIONS.UPDATE) counts.updated += 1
  if (decision === DECISIONS.INACTIVE) counts.inactive += 1
}

function errorCode(error) {
  return error && error.details && error.details.code
    ? error.details.code
    : classifyTargetWriteError(error)
}

function errorDetail(error, field) {
  return typeof (error && error.details && error.details[field]) === 'string' && error.details[field].trim()
    ? error.details[field].trim()
    : null
}

function errorOperation(error) {
  return errorDetail(error, 'operation')
}

function errorField(error) {
  return errorDetail(error, 'field')
}

function errorReason(error) {
  return errorDetail(error, 'reason')
}

function errorExpectedType(error) {
  return errorDetail(error, 'expectedType')
}

function sortedArray(set) {
  return Array.from(set).sort()
}

function valuesFreeSummarySetEntry(set) {
  const values = sortedArray(set)
  return values.length ? values : undefined
}

function compactSummary(entry) {
  const out = {
    code: entry.code,
    count: entry.count,
    decisions: sortedArray(entry.decisions),
    operations: sortedArray(entry.operations),
  }
  const fields = valuesFreeSummarySetEntry(entry.fields)
  const reasons = valuesFreeSummarySetEntry(entry.reasons)
  const expectedTypes = valuesFreeSummarySetEntry(entry.expectedTypes)
  if (fields) out.fields = fields
  if (reasons) out.reasons = reasons
  if (expectedTypes) out.expectedTypes = expectedTypes
  return out
}

function summarizeApplyErrors(errors = []) {
  const byCode = new Map()
  for (const entry of errors) {
    const code = optionalString(entry && entry.code) || 'apply_failed'
    const summary = byCode.get(code) || {
      code,
      count: 0,
      decisions: new Set(),
      operations: new Set(),
      fields: new Set(),
      reasons: new Set(),
      expectedTypes: new Set(),
    }
    summary.count += 1
    if (entry && entry.decision) summary.decisions.add(entry.decision)
    if (entry && entry.operation) summary.operations.add(entry.operation)
    if (entry && entry.field) summary.fields.add(entry.field)
    if (entry && entry.reason) summary.reasons.add(entry.reason)
    if (entry && entry.expectedType) summary.expectedTypes.add(entry.expectedType)
    byCode.set(code, summary)
  }
  return Array.from(byCode.values())
    .map(compactSummary)
    .sort((left, right) => left.code.localeCompare(right.code))
}

function applyStatus(counts, written, aborted) {
  // A fenced stop is its own outcome: the run did NOT get through its plan, whatever the counts say.
  if (aborted) return 'aborted'
  if (counts.failed > 0) return written > 0 ? 'partial' : 'failed'
  if (counts.held > 0) return written > 0 ? 'partial' : 'held'
  return 'succeeded'
}

// SECURITY (FOS-4b-3): this is the single write chokepoint for stock-prep apply. The sandbox-only gate
// (assertStockPrepApplySandboxAllowed, sandbox-only first version) is enforced at BOTH of this function's
// callers BEFORE the write: applyStockPreparationAction (small-BOM, in-function) and the
// tableActionLargeBomApplyJobRun route (large-BOM, at the route). ANY new caller of this function MUST
// apply the same gate, or consolidate the gate here. Production apply = separate FOS-4b-3-prod owner gate.
// Batch-refresh phase 2 step 4 (PR-0; design §7.2 (a)): a plan the planner SUSPENDED as a whole
// (`plan.suspended === true` — a continuation candidate, a dropped order head, an unreadable governance
// store, …) is refused by the writer itself with ZERO IO, so a caller that skipped its own lane-level
// check still writes nothing. Additive: nothing sets the key yet (the planner projection that does is a
// later increment), `normalizePlan` keeps accepting unknown keys, and a plan without the key — every
// plan today — runs byte-identically. Only the literal `true` suspends: a truthy string or object is not
// a verdict the planner emits and must not be mistaken for one.
function assertPlanNotSuspended(plan) {
  if (plan.suspended === true) {
    throw new StockPreparationApplyWriterError('the plan is suspended; nothing was written', {
      code: 'plan_suspended',
      field: 'plan.suspended',
    })
  }
  return plan
}

// Batch-refresh step 4 PR-3a (design §7.2 (b); refuter R-5, TD-20): THE WRITER'S GOVERNANCE TRIPWIRE. Every
// production caller (writeFenceRequired) must hand the verdict of the governance consult its lane made under
// THIS lease, and the verdict must match the plan:
//   (i)   `{ consulted: true, verdict: 'not_governed' | 'projected', generationToken }` — else 501
//         `governance_absent` / `governance_malformed`;
//   (ii)  `projected` => the plan carries the planner's `continuation` stanza (the projection was applied);
//         `not_governed` => the plan carries neither `continuation` nor `suspended` — else
//         `governance_plan_mismatch` (a lane that consulted but planned without the projection writes nothing);
//   (iii) the verdict's generation token is the write fence's — else `governance_stale` (a forged or stale
//         verdict; `acquire` never moves the token and a bump refuses while the lease is live, so a verdict
//         read inside the lease always carries the grant's token).
// ZERO IO. It re-runs the suspension refusal first, so a caller that pre-checks with it (the large chunk, BEFORE
// it stores the job as `running`) covers both writer refusals. The code literal is kept here (no import of the
// lane module: table-actions requires both, and this module must not depend on the lane helpers).
const REFRESH_GOVERNANCE_UNCONSULTED_CODE = 'STOCK_PREP_REFRESH_GOVERNANCE_UNCONSULTED'
const WRITER_GOVERNANCE_VERDICTS = Object.freeze(['not_governed', 'projected'])

function governanceUnconsulted(reason) {
  return new StockPreparationProjectWriteLockError(501, REFRESH_GOVERNANCE_UNCONSULTED_CODE, 'stock-prep writes need a plan whose lane consulted the refresh governance under this lease; nothing was written', { reason, partial: false })
}

function assertWriterAdmitsPlan({ plan, governance, writeFence } = {}) {
  const admitted = assertPlanNotSuspended(normalizePlan(plan))
  if (governance === undefined || governance === null) throw governanceUnconsulted('governance_absent')
  if (!isPlainObject(governance) || governance.consulted !== true || !WRITER_GOVERNANCE_VERDICTS.includes(governance.verdict)
    || typeof governance.generationToken !== 'string' || governance.generationToken.trim() === '') {
    throw governanceUnconsulted('governance_malformed')
  }
  const consistent = governance.verdict === 'projected'
    ? isPlainObject(admitted.continuation)
    : admitted.continuation === undefined && admitted.suspended === undefined
  if (!consistent) throw governanceUnconsulted('governance_plan_mismatch')
  // ORDERING: the writer calls this only after its `write_fence_required` refusal, which guarantees a fence;
  // refusing a missing one HERE as well keeps a later reorder from turning check (iii) into a TypeError.
  if (!writeFence || typeof writeFence.generationToken !== 'string' || writeFence.generationToken.trim() === '') {
    throw governanceUnconsulted('governance_malformed')
  }
  if (governance.generationToken !== writeFence.generationToken) throw governanceUnconsulted('governance_stale')
  return admitted
}

async function applyStockPreparationPlan(input = {}) {
  const permission = requireApplyPermission(input.permission)
  const plan = assertPlanNotSuspended(normalizePlan(input.plan))
  const target = normalizeTarget(input.target)
  const template = normalizeStockPreparationTemplate(input.template || STOCK_PREPARATION_MAIN_TABLE_TEMPLATE)
  const recordsApi = getRecordsApi(input.recordsApi)
  // The human wall is ownership-aware (#5074 follow-up): with optional
  // installedFieldProperties it ALSO rejects a customer pack's `ext_` human columns
  // BY NAME, not merely by their absence from the frozen template. Omit the input
  // and this is byte-identical to the template-only wall it replaces. The wall only
  // ever GROWS — derivePackAwarePlmWritableFields is fail-closed, so an unclassified
  // pack column never leaves the wall and never becomes writable either.
  const ownership = derivePackAwarePlmWritableFields({
    templateFields: template.fields,
    installedFieldProperties: input.installedFieldProperties,
  })
  const humanFields = ownership.humanPreservedFieldIds
  // PR-8: the columns THE PLUGIN WRITES (the pack-aware plm_system band + the RUN stamps), from the SAME derivation
  // as the human wall above — what the one-re-read rule compares (see patchWithVersionFence).
  const writtenBand = assertWrittenBandExcludesMachineWriteback(
    Array.from(new Set([...ownership.plmWritableFieldIds, ...RUN_FIELD_IDS])).sort(),
  )
  // PR-8: optional; validated before any IO (a malformed map is a caller defect, never a skipped fence).
  const expectedRecords = normalizeExpectedRecords(input.expectedRecords)
  const protectCompletedSpecifications = input.protectCompletedSpecifications === true
  const templateFields = fieldMapForTemplate(template)
  // 批次标识 BI-1b: the optional side input, validated BEFORE any IO (500 STAMP_INVALID). Absent => byte-identical.
  const pullBatch = preIo('pull_batch_stamp_admission', () => pullBatchRunOf(input.pullBatchStamp, { plan, target, writeFence: input.writeFence && typeof input.writeFence.beforeWrite === 'function' ? input.writeFence : null }))
  const counts = {
    created: 0,
    updated: 0,
    inactive: 0,
    skipped: 0,
    held: 0,
    failed: 0,
  }
  const results = []
  const errors = []
  // Optional project write fence (see fenceBeforeWrite). `abort` is set when it stops the loop.
  const writeFence = input.writeFence && typeof input.writeFence.beforeWrite === 'function' ? input.writeFence : null
  let abort = null
  // PRODUCTION CALLERS (applyStockPreparationAction, the large-BOM chunk) set `writeFenceRequired`: a
  // production stock-prep write without the lease fence is refused here (501), whatever the caller did
  // before. Direct callers (writer tests, fakes) that pass neither keep the unfenced behaviour.
  if (input.writeFenceRequired === true && !writeFence) {
    throw markWriterPreIo(new StockPreparationProjectWriteLockError(501, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'stock-prep writes require the sheet write fence; nothing is written without it', { reason: 'write_fence_required' }), 'write_fence_required')
  }
  // PR-3a: the governance tripwire (see assertWriterAdmitsPlan). Runs AFTER the refusal above on purpose —
  // check (iii) reads `writeFence.generationToken`, and only that refusal guarantees a fence here.
  if (input.writeFenceRequired === true) preIo('governance_tripwire', () => assertWriterAdmitsPlan({ plan, governance: input.governance, writeFence }))
  // A fenced run is ALSO host-fenced on every record write; fail closed before any IO otherwise.
  const predecessorDecisions = new Map(plan.decisions
    .filter((decision) => decision?.decision === DECISIONS.INACTIVE && decision.prepFieldsSuccessorKey)
    .map((decision) => [decision.idempotencyKey, decision]))
  preIo('host_fence_unsupported', () => {
    assertHostFencedWriteSupported(recordsApi, writeFence)
    if (predecessorDecisions.size > 0 && (!writeFence || typeof recordsApi.replaceStockPreparationRecord !== 'function')) {
      throw new StockPreparationProjectWriteLockError(501, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE,
        'the records host cannot replace a stock-preparation row atomically', { reason: 'host_fence_unsupported' })
    }
  })
  const retiredPredecessors = new Map()

  // W8-4 (L1): ONE apply run = ONE metadata scope. This function is called once per chunk (the
  // large-BOM route advances exactly one chunk per HTTP request) and once per small-BOM apply, so
  // the scope opened here IS the "one apply request" boundary: inside it the host loads this
  // target sheet’s row, its field list and its plugin-scope assertion once instead of per row
  // (measured on 222: 2x `meta_fields` + 2x registry + 3x `meta_sheets` per created row, at
  // 47.07ms of server wall-clock per row). It changes NOTHING about the loop below — same order,
  // same per-row try/catch, same counts/results/errors — so `failed>0` still means "the other
  // rows were written anyway", the contract `terminalApplyStatus` folds into `partial`. The scope
  // is NOT a transaction and takes no lock; it ends when this call returns.
  const runDecisions = async () => {
    // W9: one lookup for the whole chunk instead of one per row. INSIDE the metadata scope on
    // purpose, so the batch query is served by the same memoized sheet row / field list the loop
    // uses. `null` = "index unavailable" and every lookup below goes back to the per-row query,
    // byte-identically to the code before this change.
    const batchCreates = input.writeFenceRequired === true && expectedRecords && plan.decisions.length >= CREATE_BATCH_SIZE
      && typeof recordsApi.createStockPreparationRecords === 'function'
      && recordsApi.supportsFilterValueLists === true && !batchKeyLookupDisabled()
      && plan.decisions.every((entry) => entry?.decision === DECISIONS.ADD && !entry.prepFieldsFromKey)
    let keyIndex = batchCreates ? null : await prefetchIdempotencyKeyIndex({ recordsApi, target, plan })
    for (let index = 0; index < plan.decisions.length; index += 1) {
      const decision = plan.decisions[index] || {}
      let attempted = 1
      try {
        if (batchCreates && index % CREATE_BATCH_SIZE === 0) {
          const decisions = plan.decisions.slice(index, index + CREATE_BATCH_SIZE)
          keyIndex = await prefetchIdempotencyKeyIndex({ recordsApi, target, plan: { decisions } })
          const batch = prepareCreateBatch({ decisions, target, humanFields, templateFields, keyIndex })
          if (batch) {
            if (pullBatch) {
              for (const row of batch) Object.assign(row.data, await pullBatch.cellsFor(row.key))
            }
            await fenceBeforeWrite(writeFence, { index, decision: DECISIONS.ADD, operation: 'createRecord' })
            attempted = batch.length
            const outcome = await callFencedRecordsApi('createRecord', writeFence, () =>
              recordsApi.createStockPreparationRecords({
                sheetId: target.sheetId, rows: batch.map((row) => row.data), ...hostFenceInput(writeFence),
              }))
            // Only a confirmed rollback permits replay. On a lost COMMIT reply even one blind
            // single-row retry could duplicate a key. The next window always gets a fresh index.
            if (outcome?.status !== 'rolled_back') {
              const ids = outcome?.recordIds
              if (outcome?.status !== 'created' || !Array.isArray(ids) || ids.length !== batch.length
                || new Set(ids).size !== batch.length || ids.some((id) => typeof id !== 'string' || !id.trim())) {
                throw wrapTargetWriteError(new Error('incomplete batch response'), 'createRecord')
              }
              for (const [i, row] of batch.entries()) {
                results.push({ index: index + i, decision: DECISIONS.ADD, idempotencyKey: row.key, status: 'created', recordId: ids[i] })
              }
              counts.created += batch.length
              if (pullBatch) pullBatch.stamped += batch.length
              index += batch.length - 1
              continue
            }
            // The transaction may have found a key added after prefetch. Re-read on fallback.
            keyIndex = null
            attempted = 1
          }
        }
        if (decision.decision === DECISIONS.SKIP) {
          counts.skipped += 1
          results.push({ index, decision: decision.decision, status: 'skipped' })
          continue
        }
        if (decision.decision === DECISIONS.MANUAL_CONFIRM) {
          counts.held += 1
          results.push({ index, decision: decision.decision, status: 'held' })
          continue
        }
        if (decision.decision === DECISIONS.ADD) {
          const { retiredRecordId, ...applied } = await applyAddDecision({
            recordsApi, target, decision, humanFields, templateFields, keyIndex, writeFence, index, pullBatch, expectedRecords, predecessorDecisions,
          })
          if (retiredRecordId) {
            counts.inactive += 1
            retiredPredecessors.set(decision.prepFieldsFromKey, retiredRecordId)
          }
          incrementCounts(counts, decision.decision, applied.status)
          results.push({ index, decision: decision.decision, idempotencyKey: decisionKey(decision, target), ...applied })
          continue
        }
        if (decision.decision === DECISIONS.INACTIVE && decision.prepFieldsSuccessorKey) {
          const recordId = retiredPredecessors.get(decision.idempotencyKey)
          if (!recordId) counts.skipped += 1
          results.push({ index, decision: decision.decision, status: recordId ? 'updated' : 'skipped', ...(recordId ? { recordId, idempotencyKey: decision.idempotencyKey } : {}) })
          continue
        }
        if (decision.decision === DECISIONS.UPDATE || decision.decision === DECISIONS.INACTIVE) {
          const applied = await applyPatchDecision({
            recordsApi, target, decision, humanFields, templateFields, keyIndex, writeFence, index,
            expectedRecords, writtenBand, protectCompletedSpecifications,
          })
          incrementCounts(counts, decision.decision, applied.status)
          results.push({ index, decision: decision.decision, idempotencyKey: decisionKey(decision, target), ...applied })
          continue
        }
        throw new StockPreparationApplyWriterError(`unsupported decision: ${decision.decision}`, {
          code: 'unsupported_decision',
          decision: decision.decision,
        })
      } catch (error) {
        // FENCED STOP. The fence threw BEFORE this decision's host write, so nothing of decision `index`
        // landed and every decision before it is in `results`. Stop here: writing the next row after
        // the lease is gone is exactly what the fence exists to prevent.
        if (writeFence && error && error.fence === true) {
          abort = { index, error }
          break
        }
        // PR-8: the version fence's stop (a plugin-written column moved, the planned row is gone / replaced / doubled,
        // or a second conflict) stops the run exactly like a fenced stop — fenced or not. Nothing of decision
        // `index` landed (the host refused on the version predicate, or the lookup refused before the call).
        if (error && error.stopsRun === true) {
          abort = { index, error }
          break
        }
        // W9: a failed write may still have LANDED. `createRecord`/`patchRecord` wrap a committed
        // transaction, so a connection or pool error raised AFTER the COMMIT surfaces here while
        // the row is already in the table — and only the success paths keep the index in step
        // (`rememberWrittenRow`). Leaving a stale empty bucket would make a LATER decision in this
        // same chunk carrying this same key read "no such row": on ADD it inserts a SECOND row
        // under one idempotency key (a durable defect — every future apply of that key then fails
        // `duplicate_target_key` and needs manual cleanup), on UPDATE/INACTIVE it reports
        // `target_row_not_found` for a row that is right there. Dropping the key sends the next
        // lookup back to the database, which is what the per-row path does today. Dropping a key
        // whose write did NOT land costs one extra query and nothing else.
        if (keyIndex) {
          try {
            keyIndex.delete(decisionKey(decision, target))
          } catch (keyError) {
            // No usable key means this decision never reached a lookup: nothing to drop.
          }
        }
        counts.failed += attempted
        const code = errorCode(error)
        const operation = errorOperation(error)
        const field = errorField(error)
        const reason = errorReason(error)
        const expectedType = errorExpectedType(error)
        const errorEntry = {
          index,
          decision: decision.decision || null,
          code,
          operation,
          message: sanitizeTargetWriteMessage(code, operation),
        }
        if (field) errorEntry.field = field
        if (reason) errorEntry.reason = reason
        if (expectedType) errorEntry.expectedType = expectedType
        for (let offset = 0; offset < attempted; offset += 1) {
          errors.push({ ...errorEntry, index: index + offset })
          results.push({ index: index + offset, decision: decision.decision || null, status: 'failed', code })
        }
        index += attempted - 1
      }
    }
  }

  // Absent on a host without the capability, and a no-op passthrough while the host-side flag is
  // off; either way the decisions run exactly as they did before.
  if (typeof recordsApi.withMetadataCache === 'function') {
    await recordsApi.withMetadataCache(runDecisions)
  } else {
    await runDecisions()
  }

  // FINAL RE-ASSERT (Codex review P1-a): a fenced run that got through its plan proves it still holds the
  // lease and the plan one last time. A loss there is a fenced stop AFTER the last decision — the run
  // reports LEASE_LOST / PLAN_SUPERSEDED with its partial counts, never "succeeded".
  if (writeFence && !abort && typeof writeFence.reassert === 'function') {
    try {
      await writeFence.reassert()
    } catch (error) {
      if (!(error && error.fence === true)) throw error
      abort = { index: plan.decisions.length, error }
    }
  }

  // The loop above now runs inside a HOST capability, so "it ran" is no longer visible from here.
  // A host whose `withMetadataCache` resolved without invoking the operation would produce
  // written=0 / errors=[] / status='succeeded', and the chunk runner would advance its checkpoint
  // past every decision in this chunk — a green lie that silently drops rows. The in-repo
  // implementation always invokes it, so this is unreachable today and costs one comparison;
  // it exists so that a future host cannot make skipping rows look like success.
  // A fenced stop ran exactly the decisions before the abort index.
  const expectedResults = abort ? abort.index : plan.decisions.length
  if (results.length !== expectedResults) {
    throw new StockPreparationApplyWriterError(
      'metadata scope returned without running every decision',
      {
        code: 'metadata_scope_incomplete',
        expected: expectedResults,
        actual: results.length,
      },
    )
  }

  const written = counts.created + counts.updated + counts.inactive
  const status = applyStatus(counts, written, Boolean(abort))
  return {
    ok: counts.failed === 0 && counts.held === 0,
    status,
    permission,
    target: {
      objectId: target.objectId,
      sheetId: target.sheetId,
      keyField: target.keyField,
    },
    written,
    counts,
    results,
    errors,
    // Present ONLY on a fenced stop, so an unfenced (or uninterrupted) run's result is byte-identical.
    // `error` is the fence's own typed error: the caller rethrows it with the partial counts attached.
    ...(abort ? { abort: { index: abort.index, code: abort.error.code, error: abort.error } } : {}),
    // 批次标识 BI-1b: present ONLY when the caller handed a stamp — whether this run allocated a batch, and how many of its
    // creates were CONFIRMED carrying the label (the link's count, set by value at finish). Values-free.
    ...(pullBatch ? { pullBatch: pullBatch.summary() } : {}),
  }
}

/**
 * 批次标识 BI-1b / F-7 (R-65): the ZERO-IO checks the writer applies to its `pullBatchStamp` side input — the stamp's
 * own shape (normalizePullBatchStamp against the target's fieldIdMap) and the ADD coverage below. null without a
 * stamp. ONE copy: pullBatchRunOf runs it, and the large chunk gate pre-runs it (assertWriterAdmitsPullBatchStamp)
 * BEFORE the job turns `running`, so a stamp the writer would refuse can never strand a running job (F-7).
 */
function admittedPullBatchStampOf(value, { plan, target }) {
  const stamp = normalizePullBatchStamp(value, { fieldIdMap: target.fieldIdMap })
  if (!stamp) return null
  for (const entry of plan.decisions) {
    if (!entry || entry.decision !== DECISIONS.ADD) continue
    let addKey = null
    try {
      addKey = decisionKey(entry, target)
    } catch {
      continue
    }
    if (!stamp.firstPullBatchByKey.has(addKey)) {
      throw new StockPreparationPullBatchError(PULL_BATCH_ERROR_CODES.STAMP_INVALID, 'the pull-batch stamp does not cover every ADD of this plan; nothing was written', { field: 'pullBatchStamp.firstPullBatchByKey', partial: false })
    }
  }
  return stamp
}

/**
 * 批次标识 F-7 (R-65): the writer's stamp checks, run by a caller BEFORE it commits to a write — the large chunk gate,
 * before the job turns `running` (the assertWriterAdmitsPlan rule: anything the writer would refuse is refused before
 * the job runs). The plan and the target are normalized exactly as applyStockPreparationPlan normalizes them. Throws
 * what the writer would throw (500 STAMP_INVALID for the stamp); answers nothing. Zero IO.
 */
function assertWriterAdmitsPullBatchStamp({ pullBatchStamp, plan, target } = {}) {
  admittedPullBatchStampOf(pullBatchStamp, { plan: normalizePlan(plan), target: normalizeTarget(target) })
}

/**
 * 批次标识 BI-1b (design §3.4): the per-run stamping state. null without a stamp. Every ADD decision the plan can key
 * must have its 首次批次 entry (null = "this batch"): a map built from another plan is a defect, refused before the
 * first write (500 STAMP_INVALID) rather than guessed per row; a decision without a usable key fails in the loop as
 * today. `ensure()` is memoized (the first create allocates or joins; every later create reuses the answer) and runs
 * the allocation INSIDE the guard's host-write bracket (P-5: the ledger transaction's holder assert holds the lease
 * row FOR UPDATE; the heartbeat must not queue behind it — the N6 rule).
 */
function pullBatchRunOf(value, { plan, target, writeFence }) {
  const stamp = admittedPullBatchStampOf(value, { plan, target })
  if (!stamp) return null
  let allocation = null
  const run = {
    stamped: 0,
    async ensure() {
      if (allocation) return allocation
      let answer
      try {
        answer = await (writeFence && typeof writeFence.withHostWrite === 'function' ? writeFence.withHostWrite(() => stamp.allocate()) : stamp.allocate())
      } catch (error) {
        throw pullBatchAllocationStop(error)
      }
      try {
        allocation = assertAllocatedBatch(answer)
      } catch (error) {
        throw pullBatchAllocationStop(error)
      }
      return allocation
    },
    async cellsFor(key) {
      const batch = await run.ensure()
      const first = stamp.firstPullBatchByKey.get(key)
      return {
        [stamp.fieldIds.pullBatch]: batch.label,
        [stamp.fieldIds.firstPullBatch]: first === undefined || first === null ? batch.label : first,
      }
    },
    summary() {
      return Object.freeze({
        allocated: Boolean(allocation),
        batchNo: allocation ? allocation.batchNo : null,
        label: allocation ? allocation.label : null,
        joined: Boolean(allocation && allocation.joined === true),
        stampedRowCount: run.stamped,
      })
    },
  }
  return run
}

// Review round 2 (F1): how many HOST WRITES this run issued — confirmed ones (`written`) plus every row
// that failed INSIDE a createRecord / patchRecord call. A host write that raised may still have LANDED
// (an error after the COMMIT, see the W9 note in the loop), so "rows may have landed" is "a host write
// was attempted", never "a write was confirmed". Failures before the host call (the human wall, a
// lookup, a missing target row) are not attempts.
function countAttemptedHostWrites(result = {}) {
  const written = Number(result.written || 0)
  const errors = Array.isArray(result.errors) ? result.errors : []
  const failedHostCalls = errors.filter((entry) => entry && (entry.operation === 'createRecord' || entry.operation === 'patchRecord')).length
  return written + failedHostCalls
}

/** A skipped row needs no write, and a held one waits for a person. */
function decisionChangesRow({ decision }) {
  return decision !== DECISIONS.SKIP && decision !== DECISIONS.MANUAL_CONFIRM
}

function summarizeApplyResultForEvidence(result = {}) {
  const errors = Array.isArray(result.errors) ? result.errors : []
  return {
    ok: result.ok === true,
    status: optionalString(result.status) || 'unknown',
    written: Number(result.written || 0),
    counts: isPlainObject(result.counts) ? { ...result.counts } : {},
    resultStatuses: Array.isArray(result.results)
      ? Array.from(new Set(result.results.map((entry) => entry.status).filter(Boolean))).sort()
      : [],
    errorCodes: Array.from(new Set(errors.map((entry) => entry.code).filter(Boolean))).sort(),
    errorSummaries: summarizeApplyErrors(errors),
  }
}

module.exports = {
  APPLY_PERMISSIONS,
  // 人工补充行 B1: the per-decision code of an ADD refused for a `manual:` key.
  APPLY_MANUAL_KEY_RESERVED,
  // PR-8: the version fence's stop code (the lanes / store / decisions spell the same literal).
  CHANGE_PLAN_STALE_CODE,
  WRITER_STOP_REASONS,
  // Step 6a-1 (R-91): the closed list of the refusals the writer marks `writerPhase === 'pre_io'`.
  WRITER_PRE_IO_REASONS,
  StockPreparationApplyWriterError,
  applyStockPreparationPlan,
  decisionChangesRow,
  assertHostFencedWriteSupported,
  // PR-3a (AW-2): the large chunk pre-runs it BEFORE the job turns `running`, so no writer refusal can fire
  // after the job is stored as running (a throw there would strand it — F-7 class).
  assertWriterAdmitsPlan,
  // 批次标识 F-7 (R-65): the large chunk gate pre-runs the writer's stamp checks before the job turns `running`.
  assertWriterAdmitsPullBatchStamp,
  summarizeApplyResultForEvidence,
  countAttemptedHostWrites,
  __internals: {
    assertNoHumanFields,
    assertNoMachineWritebackFields,
    assertWrittenBandExcludesMachineWriteback,
    // Step 6a-1: the pre-IO marker (XS-04).
    markWriterPreIo,
    pullBatchAllocationStop,
    isRecordVersionConflict,
    logicalRowOf,
    normalizeExpectedRecords,
    writtenBandDigest,
    batchKeyLookupDisabled,
    decisionKey,
    findExistingRecord,
    readRecordKeyValue,
    applyStatus,
    classifyTargetWriteError,
    fieldIdMapHasExplicitBindings,
    mapFieldName,
    mapRecordFields,
    normalizeTarget,
    requireApplyPermission,
    summarizeApplyErrors,
  },
}

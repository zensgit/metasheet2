import { createHash } from 'node:crypto'
import { types } from 'node:util'
import canonical from './gip-canonical-json.cjs'
import { buildYidaStaticPlan, parseYidaStaticRows, RAW_KEY_SOURCES, resolveYidaSelection, transformDependencies, validateYidaStaticConfig, YidaStaticPlanError,
  YIDA_SOURCE_IDENTITY_ALGORITHM, yidaUsesSourceIdentity } from './yida-static-plan.mjs'
import { buildYidaProjectAllocationPreview, YidaAllocationError } from './stock-preparation-yida-allocation.mjs'

// Pure, unregistered local draft compilation. Neither a locator nor a digest
// proves remote ownership, grants authority, or creates a delivery reservation.
const { stableCanonicalStringify, deepCloneFrozenCanonical } = canonical
const INPUT_BUDGET = Object.freeze({ bytes: 2 * 1024 * 1024, depth: 12, nodes: 20000 })
const OUTPUT_BUDGET = Object.freeze({ bytes: 4 * 1024 * 1024, depth: 16, nodes: 50000 })
// The SOURCE_* kinds are the deterministic source-validation refusals of the persistent send entry (ROW_PROBLEM).
const ERROR_KINDS = new Set(['INPUT', 'CONFIG', 'PLAN', 'LIMIT',
  'SOURCE_UNBOUND', 'SOURCE_PROJECT_MISMATCH', 'SOURCE_KEY_MISMATCH', 'SOURCE_KEY_FIELD_MISMATCH', 'SOURCE_OPTION_UNMAPPED',
  'SOURCE_REQUIRED_EMPTY'])
const ownErrors = new WeakMap()
// Source binding (design baseline v2.3 §7.2, decision D1 a′). The host attaches it ONLY when the rows were
// read by the server from a registered project sheet; a pasted rowsText never carries one. The binding is
// per SOURCE row (before allocation); the compiler attaches the allocated project to every expanded row.
const BINDING_KEYS = ['sheetId', 'keyFieldId', 'fieldBindings', 'records']
const RECORD_KEYS = ['recordId', 'keyValue', 'projectNo']
const PER_ROW_BINDING_KEYS = ['sheetId', 'recordId', 'keyFieldId', 'keyValue', 'projectNo', 'fieldBindings', 'fieldDependencies']
const IDENTIFIER = /^[\p{L}\p{N}_-]{1,128}$/u
const CONTROL = /[\u0000-\u001f\u007f]/u
const MAX_KEY_VALUE_LENGTH = 4096
// Row problems of the persistent send entry (addendum 2026-11-06; v2.3 §7.1). Each refuses the WHOLE draft with its own
// closed, values-free kind (slice YE, external review recommendation 2, coordinator ruling 2026-11-08; before it, all four
// were the generic PLAN and answered the send authority's retryable-looking 503 UNAVAILABLE). They are deterministic: the
// same config, rows and binding are refused again, so the send authority answers each with a fixed, non-retryable
// validation code at draft creation (HTTP 422, YIDA_SEND_APPROVAL_<kind>); yidaDraftPlanErrorKind() is its only reader.
//   SOURCE_UNBOUND           - a generated entry on a row the server did not read (no source binding).
//   SOURCE_PROJECT_MISMATCH  - a bound row whose preset projectOf cell is not the project its binding names
//                              (「同码必同身份」 in original mode, Y4-05 option a; in a split it holds by construction).
//   SOURCE_KEY_MISMATCH      - a bound row whose preset rowIdOf cell is not the key value its binding names (the
//                              key the server read): a preset reading another column could give one code to two
//                              identities (one component under two parents), and no fence would refuse the second.
//   SOURCE_KEY_FIELD_MISMATCH - a bound draft whose preset rowIdOf does not NAME the bound key field (the direct target
//                              whose source column the binding maps to keyFieldId): a column that merely holds the key's
//                              value today may hold another value tomorrow (external review 2026-11-08, hardening).
//   SOURCE_OPTION_UNMAPPED   - (#7366 follow-up) the ONLY row issues of the plan are FIELD_OPTION_INVALID: a cell whose value
//                              has no matching option or fails the raw choice text limits. The send entry
//                              only; every other entry, and any mix with another issue, keeps PLAN. Like the others it
//                              carries no field, row or cell value.
//   SOURCE_REQUIRED_EMPTY    - the same for FIELD_REQUIRED, or KEY_MISSING of required key columns only, alone or together
//                              with FIELD_OPTION_INVALID: a required field has no value in some row.
//   Reachability (YE): parseSourceBinding refuses a binding whose keyValue is not the row's key cell and the structural
//   SOURCE_KEY_FIELD_MISMATCH rule runs first, so SOURCE_KEY_MISMATCH fires only if the planner's direct string
//   projection ever stopped copying the key cell verbatim; it stays as the second, per-row check.
const ROW_PROBLEM = Object.freeze({ SOURCE_UNBOUND: 'SOURCE_UNBOUND', SOURCE_PROJECT_MISMATCH: 'SOURCE_PROJECT_MISMATCH',
  SOURCE_KEY_MISMATCH: 'SOURCE_KEY_MISMATCH', SOURCE_KEY_FIELD_MISMATCH: 'SOURCE_KEY_FIELD_MISMATCH',
  SOURCE_OPTION_UNMAPPED: 'SOURCE_OPTION_UNMAPPED', SOURCE_REQUIRED_EMPTY: 'SOURCE_REQUIRED_EMPTY' })

export class YidaDraftPlanError extends Error {
  constructor(kind = 'INPUT') {
    const fixed = ERROR_KINDS.has(kind) ? kind : 'INPUT'
    super(`YIDA_DRAFT_${fixed}`)
    this.name = 'YidaDraftPlanError'
    this.code = this.message
    ownErrors.set(this, fixed)
  }
}

// The fixed kind of this compiler's own error (a WeakMap read: never a message, code property, prototype or Proxy trap
// of the value), or null for anything else. Consumers classify compile refusals only through this reader.
export function yidaDraftPlanErrorKind(error) {
  return ownErrors.get(error) ?? null
}

function fail(kind) { throw new YidaDraftPlanError(kind) }

// Inspect the original domain before the shared codec can normalize -0 or clone
// it. This is a bounded domain check, not a second canonical serializer.
function bounded(value, budget) {
  let nodes = 0
  let textBytes = 0
  const ancestors = new Set()
  const charge = text => {
    textBytes += Buffer.byteLength(text, 'utf8')
    if (textBytes > budget.bytes) fail('LIMIT')
  }
  function visit(entry, depth) {
    if (++nodes > budget.nodes || depth > budget.depth) fail('LIMIT')
    if (entry === null || typeof entry === 'boolean') return
    if (typeof entry === 'string') { charge(entry); return }
    if (typeof entry === 'number') {
      if (!Number.isFinite(entry) || Object.is(entry, -0)) fail('INPUT')
      return
    }
    if (!entry || typeof entry !== 'object' || types.isProxy(entry) || ancestors.has(entry)) fail('INPUT')
    const array = Array.isArray(entry)
    if (Object.getPrototypeOf(entry) !== (array ? Array.prototype : Object.prototype)) fail('INPUT')
    const descriptors = Object.getOwnPropertyDescriptors(entry)
    const keys = Reflect.ownKeys(descriptors)
    if (keys.length > budget.nodes + 1) fail('LIMIT')
    const length = array ? descriptors.length?.value : null
    if (array && (!Number.isSafeInteger(length) || keys.length !== length + 1)) fail('INPUT')
    ancestors.add(entry)
    for (const key of keys) {
      if (array && key === 'length') continue
      const property = descriptors[key]
      if (typeof key !== 'string' || !property.enumerable || !Object.hasOwn(property, 'value')
        || (array && (!/^(0|[1-9][0-9]*)$/.test(key) || Number(key) >= length))) fail('INPUT')
      charge(key)
      visit(property.value, depth + 1)
    }
    ancestors.delete(entry)
  }
  visit(value, 0)
  if (Buffer.byteLength(stableCanonicalStringify(value), 'utf8') > budget.bytes) fail('LIMIT')
}

function exactRecord(value, keys) {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || Object.keys(value).length !== keys.length || keys.some(key => !Object.hasOwn(value, key))) fail('INPUT')
}

function compareCodePoints(left, right) {
  const a = Array.from(left, character => character.codePointAt(0))
  const b = Array.from(right, character => character.codePointAt(0))
  for (let index = 0; index < Math.min(a.length, b.length); index += 1) {
    if (a[index] !== b[index]) return a[index] < b[index] ? -1 : 1
  }
  return a.length < b.length ? -1 : a.length > b.length ? 1 : 0
}

const hash = text => createHash('sha256').update(text, 'utf8').digest('hex')
const hashCanonical = value => hash(stableCanonicalStringify(value))
const creationIdentity = (keyValue, projectNo) => hashCanonical({ version: 1, kind: 'yida-creation-identity', keyValue, projectNo })

// Returns the plan and, for every planned row, its origin: the source row index and the project the row
// carries (the allocated project, or null when the rows are planned as written).
function compilePlan(config, rowsText, allocation, identitySource) {
  try {
    if (allocation.mode === 'original') {
      const rows = parseYidaStaticRows(rowsText, config)
      if (identitySource !== undefined) {
        // #7251: verify the physical key column and its raw values BEFORE projecting the
        // server's logical identity. This column is absent from fieldMap and never sent.
        const binding = parseSourceBinding(identitySource, rows)
        if (binding.keyAlias !== 'idempotencyKey') fail(ROW_PROBLEM.SOURCE_KEY_FIELD_MISMATCH)
        const projected = rows.map((row, index) => {
          const { keyValue, projectNo } = binding.records[index]
          return { ...row, idempotencyKey: creationIdentity(keyValue, projectNo) }
        })
        return { plan: buildYidaStaticPlan({ config, rows: projected }), binding,
          sourceRows: rows, origins: rows.map((_, index) => ({ sourceIndex: index, project: null })) }
      }
      const plan = buildYidaStaticPlan({ config, rows })
      return { plan, sourceRows: rows, origins: rows.map((_, index) => ({ sourceIndex: index, project: null })) }
    }
    const preview = buildYidaProjectAllocationPreview({ config, rowsText, allocation })
    if (preview.issues.some(issue => ['EXPANDED_ROWS_LIMIT', 'EXPANDED_TEXT_LIMIT'].includes(issue.code))) fail('LIMIT')
    if (!preview.plan || preview.issues.length !== 0 || preview.canApply !== false
      || preview.tokenIssued !== false || preview.lookupExecuted !== false
      || preview.externalWriteAttempted !== false) fail('PLAN')
    // The preview associates every expanded row with its source row and allocated project.
    const origins = []
    for (const entry of preview.analysis) {
      for (const candidate of entry.candidates) origins[candidate.expandedIndex] = { sourceIndex: entry.sourceIndex, project: candidate.project }
    }
    if (origins.length !== preview.plan.rows.length || origins.some(origin => !origin)) fail('PLAN')
    return { plan: preview.plan, sourceRows: parseYidaStaticRows(rowsText, config), origins }
  } catch (error) {
    if (ownErrors.has(error)) throw error
    if ((error instanceof YidaStaticPlanError && ['YIDA_STATIC_TEXT_TOO_LARGE', 'YIDA_STATIC_ROWS_LIMIT'].includes(error.code))
      || (error instanceof YidaAllocationError && error.code === 'YIDA_ALLOCATION_ROWS_LIMIT')) fail('LIMIT')
    fail('PLAN')
  }
}

function text(value, max = 128) {
  if (typeof value !== 'string' || !value || value.length > max || value.trim() !== value || CONTROL.test(value)) fail('INPUT')
  return value
}

// Closed shape of the host-supplied binding. Every id is opaque text; aliases are planner identifiers; the
// key column must be one of the bound columns; records align one-to-one with the source rows.
function parseSourceBinding(value, sourceRows) {
  const versioned = Object.hasOwn(value ?? {}, 'profileVersion')
  const profiled = Object.hasOwn(value ?? {}, 'profileDigest')
  const keys = profiled ? [...BINDING_KEYS, 'profileVersion', 'profileDigest']
    : versioned ? [...BINDING_KEYS, 'profileVersion'] : BINDING_KEYS
  const dated = Object.hasOwn(value ?? {}, 'dateAliases')
  exactRecord(value, [...keys, ...(profiled && Object.hasOwn(value, 'rawDates') ? ['rawDates'] : []),
    ...(dated ? ['dateAliases'] : [])])
  if (versioned && (!Number.isSafeInteger(value.profileVersion) || value.profileVersion < 1)) fail('INPUT')
  if (profiled && (typeof value.profileDigest !== 'string' || !/^[0-9a-f]{64}$/.test(value.profileDigest))) fail('INPUT')
  const sheetId = text(value.sheetId), keyFieldId = text(value.keyFieldId)
  if (!value.fieldBindings || typeof value.fieldBindings !== 'object' || Array.isArray(value.fieldBindings)) fail('INPUT')
  const fieldBindings = {}
  const fieldIds = new Set()
  for (const [alias, fieldId] of Object.entries(value.fieldBindings)) {
    if (!IDENTIFIER.test(alias) || fieldIds.has(text(fieldId))) fail('INPUT')
    fieldIds.add(fieldId)
    fieldBindings[alias] = fieldId
  }
  if (dated && (!Array.isArray(value.dateAliases) || !value.dateAliases.length
    || new Set(value.dateAliases).size !== value.dateAliases.length
    || value.dateAliases.some(alias => typeof alias !== 'string' || !Object.hasOwn(fieldBindings, alias)))) fail('INPUT')
  const keyAlias = Object.keys(fieldBindings).find(alias => fieldBindings[alias] === keyFieldId)
  if (keyAlias === undefined) fail('INPUT')
  if (!Array.isArray(value.records) || value.records.length !== sourceRows.length) fail('INPUT')
  const recordIds = new Set()
  const records = value.records.map((record, index) => {
    exactRecord(record, RECORD_KEYS)
    const recordId = text(record.recordId), keyValue = text(record.keyValue, MAX_KEY_VALUE_LENGTH), projectNo = text(record.projectNo)
    if (recordIds.has(recordId)) fail('INPUT')
    recordIds.add(recordId)
    // The key that enters the identity is the one the server read: it must be what the planner sees in
    // this row's key column, never a different value smuggled through rowsText.
    if (sourceRows[index][keyAlias] !== keyValue) fail('INPUT')
    return { recordId, keyValue, projectNo }
  })
  // One binding is one registered project sheet, and the registry (087) maps a sheet to exactly one project:
  // every record carries that project, so in `original` mode every row's identity project is the sheet's.
  // A binding whose records name different projects is not something the sheet source can produce.
  if (new Set(records.map(record => record.projectNo)).size !== 1) fail('INPUT')
  // keyAlias is the planner column the key field is bound to (unique: field ids are unique per binding); the preset
  // hook below compares rowIdOf's source column with it. It never enters a row spec or a digest.
  return { sheetId, keyFieldId, keyAlias, fieldBindings, records, dateAliases: dated ? value.dateAliases : undefined }
}

// Only the sealed source retains the original date cells for history. The host's profileDigest
// already covers the raw record. Never copy these cells into the planner or per-row binding.
function validateRawDates(dates, binding, rows, config, allocation) {
  if (config.version !== 2 || config.intent !== 'create' || allocation.mode !== 'original' || rows.length !== 1
    || !dates || typeof dates !== 'object' || Array.isArray(dates) || !Object.keys(dates).length) fail('INPUT')
  for (const [alias, raw] of Object.entries(dates)) {
    const day = rows[0][alias]
    const mapping = config.fieldMap.find(entry => entry.source === alias)
    if (!Object.hasOwn(binding.fieldBindings, alias) || !Object.hasOwn(rows[0], alias)
      || alias === binding.keyAlias || config.businessKey.includes(alias)
      || mapping?.type !== 'string'
      || typeof day !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(day) || !new Date(day).toISOString().startsWith(day)) fail('INPUT')
    if (typeof raw === 'string' ? !raw.trim() || raw.length > 4096 || raw === day || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(raw)
      : !Number.isInteger(raw) || Math.abs(raw) > 8.64e15) fail('INPUT')
    // Even when a caller supplies a projection directly, a matching raw option must
    // never be silently replaced by a different rule for the projected day.
    const field = config.fieldCatalog.find(entry => entry.id === mapping.target)
    if ((!field.selection || field.selection.mode === 'map') && resolveYidaSelection(field, raw) !== undefined) {
      fail(ROW_PROBLEM.SOURCE_OPTION_UNMAPPED)
    }
  }
}

// Which real field ids each target field depends on: direct sources, copy primaries, concat parts, through
// the alias → field id map the server saved when it read the sheet. Targets that read no bound column are
// omitted (constants, columns outside the read).
function dependenciesByTarget(config, fieldBindings) {
  const result = {}
  for (const entry of config.fieldMap) {
    const ids = transformDependencies(entry, config).filter(column => Object.hasOwn(fieldBindings, column)).map(column => fieldBindings[column])
    if (ids.length) result[entry.target] = [...new Set(ids)].sort(compareCodePoints)
  }
  return result
}

// The two digests of design baseline v2.3 §3.3 / §7.2 for one planned row.
function bindRow(binding, origin, fieldDependencies) {
  const record = binding.records[origin.sourceIndex]
  const projectNo = origin.project === null ? record.projectNo : text(String(origin.project))
  const sourceBinding = { sheetId: binding.sheetId, recordId: record.recordId, keyFieldId: binding.keyFieldId,
    keyValue: record.keyValue, projectNo, fieldBindings: binding.fieldBindings, fieldDependencies }
  return {
    sourceBinding,
    sourceRecordDigest: hashCanonical({ version: 1, kind: 'yida-source-record', ...sourceBinding }),
    creationIdentityDigest: creationIdentity(record.keyValue, projectNo),
  }
}

// Returns the row problem when rows are refused ONLY for an unmapped option or an empty required field (send entry;
// null everywhere else; any other issue is PLAN). Those rows are counted as invalid and skipped below; every other row,
// and the plan around them, must be exactly as valid as before. The caller refuses the draft with it.
function assertValidPlan(plan, config, purpose) {
  const { intent } = config
  if (plan.kind !== 'static_preview' || plan.status !== 'not_applyable'
    || plan.canApply !== false || plan.tokenIssued !== false || plan.lookupExecuted !== false
    || plan.externalWriteAttempted !== false || !Array.isArray(plan.rows) || plan.rows.length === 0) fail('PLAN')
  if (plan.rows.length > 100) fail('LIMIT')
  // The planner reports an empty key column as KEY_MISSING, never as FIELD_REQUIRED. It also reports an optional key column
  // that holds only spaces, and a bad server identity (no mapped column), so: only when it names required columns alone.
  const keyName = config.version === 3 ? 'target' : 'source'
  const requiredEmpty = issue => issue.code === 'FIELD_REQUIRED' || (issue.code === 'KEY_MISSING'
    && issue.fields.length !== 0 && !issue.fields.some(field => config.emptyKeyFields.includes(field[keyName])))
  const refused = purpose === 'send' && plan.rows.every(row => Array.isArray(row.issues)
    && row.issues.every(issue => issue.code === 'FIELD_OPTION_INVALID' || requiredEmpty(issue)))
    ? plan.rows.filter(row => row.issues.length !== 0) : []
  const planned = plan.rows.length - refused.length
  if (plan.evidence.rowCount !== plan.rows.length || plan.evidence.invalid !== refused.length
    || plan.evidence.duplicateKeyCount !== 0
    || plan.evidence.plannedCreate !== (intent === 'create' ? planned : 0)
    || plan.evidence.plannedUpdate !== (intent === 'update' ? planned : 0)) fail('PLAN')
  for (let index = 0; index < plan.rows.length; index += 1) {
    const row = plan.rows[index]
    if (refused.length && row.issues.length !== 0 && row.index === index && row.status === 'invalid') continue
    // The form transport refuses an empty form after the durable claim; a row
    // with no sendable field must never become a draft that can be approved.
    if (row.index !== index || row.status !== `planned_${intent}` || row.remoteState !== 'unverified'
      || row.issues.length !== 0 || typeof row.localBusinessKey !== 'string' || !row.localBusinessKey
      || !row.payload || Object.keys(row.payload).length === 0
      || !row.protocolPreview || row.protocolPreview.contract !== 'dingtalk-yida-1.0-data-only'
      || row.protocolPreview.completeness !== 'data_fields_only') fail('PLAN')
  }
  if (!refused.length) return null
  return refused.some(row => row.issues.some(requiredEmpty))
    ? ROW_PROBLEM.SOURCE_REQUIRED_EMPTY : ROW_PROBLEM.SOURCE_OPTION_UNMAPPED
}

// Registration, configuration edits and send selection must derive the same
// locator and business-key definition, independently of any example row.
function targetDefinition(config) {
  const locator = config.target
  const locatorDigest = hashCanonical({ version: 1, kind: 'yida-local-locator', ...locator })
  const keyDefinition = yidaUsesSourceIdentity(config) ? { algorithm: YIDA_SOURCE_IDENTITY_ALGORITHM, fields: [] } : {
    algorithm: 'yida-protocol-v2',
    // v2 names key parts by source column (one entry per column); v3 by primary target.
    // Both yield the same definition for the same layout, so the digests stay comparable.
    fields: config.businessKey.map(keyField => {
      const entry = config.version === 3
        ? config.fieldMap.find(field => field.transform === 'direct' && field.target === keyField)
        : config.fieldMap.find(field => field.source === keyField)
      return { target: entry.target, type: entry.type, empty: config.emptyKeyFields.includes(keyField) }
    }).sort((left, right) => compareCodePoints(left.target, right.target)),
  }
  return { locator, locatorDigest, keyDefinition, keyDefinitionDigest: hashCanonical(keyDefinition) }
}

// The key digest binds target IDs, not source aliases. Renaming or swapping two sources
// must not turn an unrelated registered key into the project search field. An explicit raw
// project-number rule is valid only in original allocation mode because the same source value
// remains the reconciliation selector. Legacy synthetic layouts may call that source `project`,
// while the production source is `projectNo`; when an allocation rule names its project source,
// that source match is authoritative.
export function yidaRawProjectConflict({ config, allocation }, candidate = []) {
  const fields = Array.isArray(candidate) ? candidate : candidate?.fieldCatalog ?? []
  const candidateMap = Array.isArray(candidate) ? null : candidate?.fieldMap ?? null
  return config.version === 2 && config.fieldMap.some(entry => {
    const field = fields.find(item => item.id === entry.target && item.selection?.mode === 'raw')
    if (!field || !config.businessKey.includes(entry.source)) return false
    const candidateEntry = candidateMap?.find(item => item.target === entry.target)
    const source = candidateMap ? candidateEntry?.source : field.source
    if (source !== entry.source) return true
    if (source === 'projectNo' || source === 'project') {
      return allocation?.mode !== 'original' || (allocation.projectField !== undefined && allocation.projectField !== source)
    }
    return source === allocation?.projectField || !RAW_KEY_SOURCES.has(source)
  })
}

// Private save-time check. A mapping has no row data, so it cannot create a draft.
export function compileYidaTargetDefinition(input) {
  try {
    bounded(input, INPUT_BUDGET)
    const checked = validateYidaStaticConfig(deepCloneFrozenCanonical(input))
    if (!checked.valid || checked.normalized.version !== 2 || checked.normalized.intent !== 'create') fail('CONFIG')
    const { locatorDigest, keyDefinitionDigest } = targetDefinition(checked.normalized)
    const rawFields = checked.normalized.fieldCatalog.filter(field => field.selection?.mode === 'raw').map(field => ({
      ...field, source: checked.normalized.fieldMap.find(entry => entry.target === field.id)?.source,
    }))
    return Object.freeze({ locatorDigest, keyDefinitionDigest, ...(rawFields.length ? { rawFields } : {}) })
  } catch (error) { throw new YidaDraftPlanError(ownErrors.get(error) || 'INPUT') }
}

// The sheet recheck compares mapped cells before allocation, even when two inputs
// produce the same payload. Missing and null agree, but an empty string is distinct.
function mappedCellDigests(binding, fieldDependencies, sourceRows) {
  const mapped = new Set(Object.values(fieldDependencies).flat())
  const aliases = Object.keys(binding.fieldBindings).filter(alias =>
    mapped.has(binding.fieldBindings[alias]) && !binding.dateAliases?.includes(alias))
  return sourceRows.map(row => hashCanonical(Object.fromEntries(
    aliases.map(alias => [alias, Object.hasOwn(row, alias) ? row[alias] : null]))))
}

function compile(input, versions, purpose = 'local') {
  try {
    bounded(input, INPUT_BUDGET)
    const hasBinding = Boolean(input) && typeof input === 'object' && !Array.isArray(input) && Object.hasOwn(input, 'sourceBinding')
    const marked = purpose === 'replay' && Object.hasOwn(input ?? {}, 'projectionVersion')
    exactRecord(input, ['config', 'rowsText', 'allocation', ...(hasBinding ? ['sourceBinding'] : []), ...(marked ? ['projectionVersion'] : [])])
    if (typeof input.rowsText !== 'string') fail('INPUT')
    const owned = deepCloneFrozenCanonical(input)
    if (!versions.includes(owned.config?.version)) fail('CONFIG')
    const checked = validateYidaStaticConfig(owned.config)
    if (!checked.valid) fail('CONFIG')
    const config = checked.normalized
    const allocation = owned.allocation
    if (yidaRawProjectConflict({ config, allocation }, config)) fail('CONFIG')
    const sourceOnly = yidaUsesSourceIdentity(config)
    if (sourceOnly && allocation?.mode !== 'original') fail('CONFIG')
    if (sourceOnly && purpose === 'send' && !hasBinding) fail(ROW_PROBLEM.SOURCE_UNBOUND)
    if (allocation?.mode === 'original') exactRecord(allocation, ['mode'])
    else {
      // Q4 (R-88): quantityRounding is optional; the allocation module owns its values and mode pairing.
      exactRecord(allocation, Object.hasOwn(allocation ?? {}, 'quantityRounding')
        ? ['mode', 'projects', 'projectField', 'quantityField', 'quantityRounding']
        : ['mode', 'projects', 'projectField', 'quantityField'])
      if (!['equal_integer', 'equal_decimal_exact'].includes(allocation.mode)) fail('INPUT')
    }
    // Only the non-default rounding enters the plan digest: absent and 'exact' are the same rule, so every
    // stored plan_digest and golden stays byte-identical, while a legacy-1dp plan can never share a digest with
    // an exact one even when the rounded shares happen to be exact.
    const legacyRounding = allocation.mode !== 'original' && allocation.quantityRounding === 'legacy-1dp'
    const { plan, sourceRows, origins, binding: projectedBinding } = compilePlan(config, owned.rowsText, allocation,
      sourceOnly && hasBinding ? owned.sourceBinding : undefined)
    const problem = assertValidPlan(plan, config, purpose)
    const binding = projectedBinding ?? (hasBinding ? parseSourceBinding(owned.sourceBinding, sourceRows) : null)
    // Only the store marks new operations. Replay unmarked snapshots as written.
    // v1 separates unbound timestamps, v2 binds mapped cells. Profiled drafts
    // already include the raw record in profileDigest and keep their existing plan.
    const projectionVersion = !binding ? 1 : Object.hasOwn(owned.sourceBinding, 'profileDigest') ? null : 2
    if (marked && (projectionVersion === null || owned.projectionVersion !== projectionVersion)) fail('INPUT')
    const projection = projectionVersion !== null && (purpose === 'prepare' || marked) ? { projectionVersion } : {}
    if (binding && Object.hasOwn(owned.sourceBinding, 'rawDates')) {
      validateRawDates(owned.sourceBinding.rawDates, binding, sourceRows, config, allocation)
    }
    // The persistent send entry refuses a generated field on an unbound row, whatever its template (addendum
    // 2026-11-06; row problem SOURCE_UNBOUND, its own kind since slice YE). A binding covers every row of a draft or
    // none, so this is per draft. Main's R-71 ⑦.4 core (#6777) admits the `generated` transform, so this check is
    // live. The local recompute (compileYidaLocalDraft) needs no binding. This is an extra check, not the uniqueness
    // guarantee (v2.3 §3.3: the fences are).
    if (purpose !== 'local' && binding === null && config.fieldMap.some(entry => entry.transform === 'generated')) fail(ROW_PROBLEM.SOURCE_UNBOUND)
    const fieldDependencies = binding ? dependenciesByTarget(config, binding.fieldBindings) : null
    // The preset parts: rowIdOf and projectOf name the two inputs the code is minted from (G1 makes projectOf a key
    // target; the hook below ties both to the row's creation identity).
    const presetParts = config.fieldMap.filter(entry => entry.transform === 'generated')
      .flatMap(entry => entry.template.filter(part => Object.hasOwn(part, 'preset')))
    // Structural half of 「同码必同身份」 (hardening, 2026-11-08): on a bound draft every preset's rowIdOf must NAME the bound
    // key field — the direct target whose source column the binding maps to keyFieldId — not merely a column that holds
    // the same value in these rows (the per-row value hook below stays as the second check). Per draft: the template and
    // the binding are draft-wide. G1 already makes rowIdOf a string direct target, so the primary exists.
    if (binding && presetParts.some(part => config.fieldMap.find(entry => entry.transform === 'direct' && entry.target === part.rowIdOf)?.source
      !== binding.keyAlias)) fail(ROW_PROBLEM.SOURCE_KEY_FIELD_MISMATCH)
    // After every draft-wide check above (each keeps its own answer), before any row payload is read. With a preset the
    // rows' project and key cells are compared only below, in payloads that the refused rows do not have: whether this
    // is their only problem is not known then, and the answer stays PLAN.
    if (problem) fail(binding && presetParts.length ? 'PLAN' : problem)
    const source = { config, rowsText: owned.rowsText, allocation, ...projection, ...(hasBinding ? { sourceBinding: owned.sourceBinding } : {}) }
    const { locator, locatorDigest, keyDefinition, keyDefinitionDigest } = targetDefinition(config)
    // A bound row adds its two digests and its per-row binding (§7.2). The projection
    // version distinguishes operations while preserving the original business keys and payloads.
    const rowSpecs = plan.rows.map(row => {
      const bound = binding ? bindRow(binding, origins[row.index], fieldDependencies) : null
      // 「同码必同身份」: a bound row's material code is minted from its own rowIdOf and projectOf cells, and its creation
      // identity is (keyValue, projectNo) of its binding. Both cells must be exactly those two values, so the preset
      // code is WLBH(identity) and — under the ONE generated layout the send authority seals per target (external review
      // P1, 2026-11-08: two templates of one target can place decoration around the identity part so that two identities
      // share one code) — one code always means one identity:
      //   - projectOf = the identity project (the registry's project in original mode, the allocated one in a split);
      //     otherwise one identity could carry another project's code;
      //   - rowIdOf = the key value the server read; otherwise a preset reading another column (e.g. a drawing number
      //     shared by one component under two parents) gives two identities one code, and no fence applies.
      // Compared verbatim: both sides refuse padding and control characters (the compiler's text(), the planner's
      // identity text).
      if (bound && presetParts.some(part => row.payload[part.projectOf] !== bound.sourceBinding.projectNo)) {
        fail(ROW_PROBLEM.SOURCE_PROJECT_MISMATCH)
      }
      if (bound && presetParts.some(part => row.payload[part.rowIdOf] !== bound.sourceBinding.keyValue)) {
        fail(ROW_PROBLEM.SOURCE_KEY_MISMATCH)
      }
      return {
        index: row.index,
        businessKeyDigest: hash(row.localBusinessKey),
        payloadDigest: hashCanonical({
          intent: config.intent, formUuid: locator.formUuid,
          data: { ...row.protocolPreview.data,
            [config.intent === 'create' ? 'formDataJson' : 'updateFormDataJson']: stableCanonicalStringify(row.payload) },
        }),
        ...(bound ?? {}),
      }
    })
    // Several days can map to one option. Keep the source days in the operation reuse
    // check only. Snapshots without date aliases replay with their original digest.
    const datesByRow = binding?.dateAliases && sourceRows.map(row => Object.fromEntries(
      binding.dateAliases.map(alias => [alias, Object.hasOwn(row, alias) ? row[alias] : null])))
    const cellsByRow = projection.projectionVersion === 2 && mappedCellDigests(binding, fieldDependencies, sourceRows)
    // R-71 ⑦.3 (B2): only a v3 plan carries the mapping marker.
    // The key definition and row specs stay version-independent: a v3 draft of a v2 layout keeps
    // the slot's key definition and each row's business key digest (the create fence).
    // A bound row's entry also carries its two binding digests, so a re-read of the same records under
    // the same mapping reuses the operation while a changed binding is a new operation.
    const planDigest = hashCanonical({
      version: 1, kind: 'yida-local-plan', locator, keyDefinition, intent: config.intent, ...projection,
      // The profile revision invalidates operation reuse. It never changes a row's source
      // binding, business identity or payload. The encrypted source retains it for replay.
      ...(Object.hasOwn(owned.sourceBinding ?? {}, 'profileVersion') ? { profileVersion: owned.sourceBinding.profileVersion } : {}),
      ...(Object.hasOwn(owned.sourceBinding ?? {}, 'profileDigest') ? { profileDigest: owned.sourceBinding.profileDigest } : {}),
      ...(config.version === 3 ? { mapping: 3 } : {}),
      ...(legacyRounding ? { quantityRounding: 'legacy-1dp' } : {}),
      rows: rowSpecs.map(({ index, businessKeyDigest, payloadDigest, sourceRecordDigest, creationIdentityDigest }) => ({
        businessKeyDigest, payloadDigest,
        ...(sourceRecordDigest === undefined ? {} : { sourceRecordDigest, creationIdentityDigest }),
        ...(datesByRow ? { dates: datesByRow[origins[index].sourceIndex] } : {}),
        ...(cellsByRow ? { mappedCells: cellsByRow[origins[index].sourceIndex] } : {}),
      })).sort((left, right) => compareCodePoints(left.businessKeyDigest, right.businessKeyDigest)),
    })
    const result = { source, locator, locatorDigest, keyDefinition, keyDefinitionDigest, planDigest, plan, rowSpecs }
    bounded(result, OUTPUT_BUDGET)
    return deepCloneFrozenCanonical(result)
  } catch (error) {
    // Never preserve dependency errors, caller objects, or arbitrary messages.
    throw new YidaDraftPlanError(ownErrors.get(error) || 'INPUT')
  }
}

// Initialization (and target registration) compiles v2 only (R-71 ⑦.3 decision E1): the slot's
// sealed initialization draft is always a v2 layout.
export function compileYidaDraft(input) {
  return compile(input, [2])
}

// The store also persists initialization examples. An unbound v2 source-only example
// can seal the target's layout, but never becomes a sendable row.
export function compileYidaStoredDraft(input, { replay = false, registration = false } = {}) {
  if (registration) return compile(input, [2], 'registration')
  return compile(input, [2, 3], replay ? 'replay' : 'prepare')
}

// The send path requires server bindings for generated fields and source-only identities.
export function compileYidaSendDraft(input) {
  return compile(input, [2, 3], 'send')
}

// The closed per-row binding shape a bound row spec carries (host re-authorization and write-back read it).
export const YIDA_SOURCE_BINDING_ROW_KEYS = Object.freeze([...PER_ROW_BINDING_KEYS])

// Same compiler for a local recompute that is never persisted: v2 or v3. It returns the
// identical shape (plan, key definition, row and plan digests) but nothing may store,
// approve or send it; it exists so host and browser results can be compared for one input.
export function compileYidaLocalDraft(input) {
  return compile(input, [2, 3])
}

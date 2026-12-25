'use strict'

// External-API read self-service — S2-b: fixed `locate-container` probe RUNTIME (#1709).
//
// This is the line's first live outbound read (S2 design-lock,
// docs/development/integration-core-external-api-read-self-service-s2-smoke-wizard-design-lock-20260701.md).
// Scope fence: this module consumes ONLY the frozen S2-a probe plan (normalizeReadSourceProbeContract) plus a
// route-split named-inputs object, and returns ONLY the S2-a values-free evidence (readSourceProbeEvidence) —
// on success AND on failure. It resolves no system itself (the route loads the registered system through the
// backend getExternalSystemForAdapter context and passes it in), adds no credential path (the probe rides the
// existing adapter request path, so K3 login/token handling is pure reuse), persists nothing, audit-logs
// nothing, exposes no route, and touches no write path. Timeout and row cap are the S2-a platform-fixed
// constants — never request-suppliable.

const { isSafeRelativeReadPath, isSqlReadonlyKind } = require('./read-source-config.cjs')
const {
  READ_SOURCE_PROBE_TIMEOUT_MS,
  ReadSourceProbeContractError,
  normalizeReadSourceProbeContract,
  readSourceProbeEvidence,
} = require('./read-source-probe-contract.cjs')
const { applyReadSmokePresetOverlay } = require('./read-smoke.cjs')
const {
  READ_SMOKE_LIST_REQUEST_MARKER,
  READ_SMOKE_BOM_REQUEST_MARKER,
  READ_SMOKE_BOM_LIST_BY_MATERIAL_REQUEST_MARKER,
} = require('./read-smoke-marker.cjs')
// BL2 (#1709): by-material BOM-list preset identity + registered error family. The contract layer
// (read-source-probe-contract) has already fail-closed any drifted preset config before a plan exists,
// so a plan matching this identity is guaranteed contract-locked here.
const {
  K3WISE_BOM_LIST_BY_MATERIAL_PRESET,
  K3_WISE_BOM_LIST_BY_MATERIAL_ERROR_CODES,
} = require('./read-source-bom-list-by-material-contract.cjs')

const K3_WISE_BOM_LIST_BY_MATERIAL_ERROR_CODE_SET = new Set(K3_WISE_BOM_LIST_BY_MATERIAL_ERROR_CODES)

function isBomListByMaterialPlan(plan) {
  return plan.mode === K3WISE_BOM_LIST_BY_MATERIAL_PRESET.mode
    && plan.requiredKind === K3WISE_BOM_LIST_BY_MATERIAL_PRESET.requiredKind
    && plan.object === K3WISE_BOM_LIST_BY_MATERIAL_PRESET.object
}

// Route-level body keys: the S2-a contract (config, boundedSmoke) plus `inputs` — execution-time named
// inputs (the plan's requiredNamedInputs) ride BESIDE the frozen contract, never inside it, so the S2-a
// top-key allowlist stays untouched.
const READ_SOURCE_PROBE_BODY_INPUT_KEY = 'inputs'
const READ_SOURCE_PROBE_INPUT_KEYS = Object.freeze(['key', 'pageIndex'])
// A named key input is a bound business VALUE (e.g. a material number): bounded, control-char-free, and —
// like the read-smoke key — never echoed into any error or evidence.
const READ_SOURCE_PROBE_KEY_MAX_LENGTH = 128
// Bounded LIST page input (#3703, owner-approved 2026-07-06 — the data-plane half of the same bounded
// pageIndex authorization already shipped for the evidence-only read-smoke route in #3709): list_page
// configured reads may name a page, integer 1..10 only, so an authorized operator can walk bounded pages
// through the EXISTING fieldMap data plane. Not a filter/body/field surface; rejected on any other mode;
// the adapter re-guards the same bound.
const READ_SOURCE_PROBE_MAX_PAGE_INDEX = 10

// A SQL-shaped plan: a table read, with no HTTP path to guard, overlay or send.
function isSqlTablePlan(plan) {
  return isSqlReadonlyKind(plan.requiredKind) && plan.readPath === undefined
}

// The outbound path guard, for every plan that has a path. Only a SQL table plan may lack one; any other
// kind arriving here without a safe path is still refused.
function hasSafeReadTarget(plan) {
  return isSqlTablePlan(plan) || isSafeRelativeReadPath(plan.readPath)
}

class ReadSourceProbeRuntimeError extends Error {
  constructor(reason) {
    super(reason)
    this.name = 'ReadSourceProbeRuntimeError'
    this.code = 'READ_SOURCE_PROBE_REJECTED'
    this.reason = reason
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function isBoundedProbeKeyValue(value) {
  if (typeof value === 'number' && Number.isFinite(value)) return true
  if (typeof value !== 'string') return false
  const raw = value.trim()
  if (raw.length === 0 || raw.length > READ_SOURCE_PROBE_KEY_MAX_LENGTH) return false
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

function normalizeReadSourceProbeInputs(plan, inputs) {
  const source = inputs === undefined ? {} : inputs
  if (!isPlainObject(source)) {
    throw new ReadSourceProbeContractError('inputs_invalid')
  }
  if (!Object.keys(source).every((key) => READ_SOURCE_PROBE_INPUT_KEYS.includes(key))) {
    throw new ReadSourceProbeContractError('inputs_unexpected_field')
  }
  // Bounded LIST page input (#3703): list_page only; integer 1..MAX only; fail-closed on any other mode
  // (never silently dropped) and on any non-conforming value.
  let pageIndex
  if (source.pageIndex !== undefined) {
    if (plan.mode !== 'list_page') {
      throw new ReadSourceProbeContractError('page_index_not_allowed')
    }
    if (typeof source.pageIndex !== 'number' || !Number.isInteger(source.pageIndex)
      || source.pageIndex < 1 || source.pageIndex > READ_SOURCE_PROBE_MAX_PAGE_INDEX) {
      throw new ReadSourceProbeContractError('page_index_invalid')
    }
    // The SQL adapter pages by offset cursor and ignores a page index, so page 2 would come back as page 1.
    if (isSqlReadonlyKind(plan.requiredKind) && source.pageIndex !== 1) {
      throw new ReadSourceProbeContractError('page_index_not_supported_for_kind')
    }
    pageIndex = source.pageIndex
  }
  if (plan.requiredNamedInputs.includes('key')) {
    if (!isBoundedProbeKeyValue(source.key)) {
      throw new ReadSourceProbeContractError('key_required')
    }
    const normalized = { key: String(source.key).trim() }
    if (pageIndex !== undefined) normalized.pageIndex = pageIndex
    return Object.freeze(normalized)
  }
  // Fail-closed the other way too: a key supplied to a keyless plan is rejected, not silently dropped.
  if (source.key !== undefined) {
    throw new ReadSourceProbeContractError('key_not_allowed')
  }
  return Object.freeze(pageIndex !== undefined ? { pageIndex } : {})
}

// Split the route body into { contract, inputs }, normalize the contract through the S2-a normalizer
// (strict allowlist untouched), then validate the inputs against the plan's requiredNamedInputs.
function prepareReadSourceProbe(body) {
  if (!isPlainObject(body)) {
    throw new ReadSourceProbeContractError('not_object')
  }
  const contract = {}
  let inputs
  for (const [key, value] of Object.entries(body)) {
    if (key === READ_SOURCE_PROBE_BODY_INPUT_KEY) {
      inputs = value
    } else {
      contract[key] = value
    }
  }
  const plan = normalizeReadSourceProbeContract(contract, { authoring: true })
  return Object.freeze({ plan, inputs: normalizeReadSourceProbeInputs(plan, inputs) })
}

// Non-persisted read-only overlay in the exact shape applyReadSmokePresetOverlay consumes — the same
// in-memory merge the shipped read-smoke route uses (never mutates or persists the stored system). Mode
// mapping rides the EXISTING adapter read modes; the K3 adapter's own scope guards (object/filter/option
// allowlists, list/bom route markers, limit bounds) stay the enforcement point — nothing is widened here.
function buildReadSourceProbeOverlayPreset(plan) {
  // No overlay: the SQL adapter runs on the registered system exactly as stored.
  if (isSqlTablePlan(plan)) return {}
  const objectOverlay = {
    operations: ['read'],
    readPath: plan.readPath,
    readMethod: plan.readMethod,
  }
  // One answer, from one place: half of it from the config and half from the stored object could call a page the last.
  if (plan.nextCursorPath !== undefined || plan.donePath !== undefined) {
    objectOverlay.nextCursorPath = plan.nextCursorPath ?? null
    objectOverlay.donePath = plan.donePath ?? null
  }
  if (plan.mode === 'list_page') {
    objectOverlay.readMode = 'list'
    objectOverlay.maxListLimit = plan.rowCap
  }
  if (plan.mode === 'detail_with_lines') {
    objectOverlay.readMode = 'bom'
    if (plan.keyField) objectOverlay.readBomParentKeyField = plan.keyField
  }
  // BL2: the by-material BOM-list preset is the ONLY resolver_lookup shape with its own adapter read
  // mode. Everything K3-facing beyond path/method (body root, field list, filter operator, SelectPage)
  // is pinned INSIDE the adapter mode — the overlay carries no filter/body configuration at all.
  if (isBomListByMaterialPlan(plan)) {
    objectOverlay.readMode = 'bom_list_by_material'
  }
  return {
    readConfigOverlay: {
      objects: {
        [plan.object]: objectOverlay,
      },
    },
  }
}

// A bare table name means the one in the connection's configured schema, the same one the column picker shows;
// the adapter would otherwise leave it to the database's own default schema.
function sqlObjectName(plan, system) {
  const schema = isPlainObject(system && system.config) && typeof system.config.schema === 'string' ? system.config.schema.trim() : ''
  return schema && !plan.object.includes('.') ? `${schema}.${plan.object}` : plan.object
}

function buildReadSourceProbeRequest(plan, inputs, system) {
  if (isSqlTablePlan(plan)) {
    // Always bounded: without a limit the adapter falls back to its own 1000-row default. A declared key
    // column filters in BOTH modes — a caller who must supply a key never gets unfiltered rows back.
    // The names were picked from the source's own lists, so they are read exactly as spelled there.
    const request = { object: sqlObjectName(plan, system), limit: plan.rowCap, options: { exactNames: true } }
    if (plan.keyField) request.filters = { [plan.keyField]: inputs.key }
    return request
  }
  if (plan.mode === 'list_page') {
    const request = { object: plan.object, limit: plan.rowCap, options: { k3ReadMode: 'list' } }
    // Bounded page input (#3703): contract-validated 1..MAX above; the adapter re-guards the same bound
    // (K3_WISE_READ_LIST_PAGE_INDEX_INVALID). Absent → adapter default page 1 (shipped behavior unchanged).
    if (inputs.pageIndex !== undefined) request.options.listPageIndex = inputs.pageIndex
    Object.defineProperty(request.options, READ_SMOKE_LIST_REQUEST_MARKER, { value: true, enumerable: true })
    return request
  }
  if (plan.mode === 'detail_with_lines') {
    const options = { k3ReadMode: 'bom' }
    if (inputs.key !== undefined) options.bomKey = inputs.key
    const request = { object: plan.object, options }
    Object.defineProperty(request.options, READ_SMOKE_BOM_REQUEST_MARKER, { value: true, enumerable: true })
    return request
  }
  // BL2: by-material BOM-list lookup. The key rides as a dedicated option (numeric FItemID; the adapter
  // fail-closes a non-digits key before any K3 call), never as a raw filter/body — the request carries
  // NO endpoint, filter expression, field list, or container path (BL0 request-contract lock).
  if (isBomListByMaterialPlan(plan)) {
    const options = { k3ReadMode: 'bom_list_by_material', bomListMaterialKey: inputs.key }
    Object.defineProperty(options, READ_SMOKE_BOM_LIST_BY_MATERIAL_REQUEST_MARKER, { value: true, enumerable: true })
    return { object: plan.object, limit: plan.rowCap, options }
  }
  // single_record / resolver_lookup: keyed detail read. keyField and the key input are both guaranteed
  // (S1 mode-required field + requiredNamedInputs validation above).
  return { object: plan.object, filters: { [plan.keyField]: inputs.key } }
}

// Locate one declared container in the raw response shape: dotted identifier segments, own-property walk
// only (no prototype resolution), first declared path that resolves wins. Returns {type, arrayLength} in the
// readSmokeResponseShapeContainerEvidence vocabulary; unresolved → {type: 'missing'}.
function classifyContainerValue(value) {
  if (Array.isArray(value)) return { type: 'array', arrayLength: value.length }
  if (value === null) return { type: 'null', arrayLength: null }
  const type = typeof value
  if (type === 'object') return { type: 'object', arrayLength: null }
  if (type === 'string' || type === 'number' || type === 'boolean') return { type, arrayLength: null }
  return { type: 'other', arrayLength: null }
}

function locateContainerShape(raw, paths) {
  for (const path of paths) {
    let current = raw
    let resolved = true
    for (const segment of path.split('.')) {
      if (!isPlainObject(current) || !Object.prototype.hasOwnProperty.call(current, segment)) {
        resolved = false
        break
      }
      current = current[segment]
    }
    if (resolved) return classifyContainerValue(current)
  }
  return { type: 'missing', arrayLength: null }
}

// Coarse, values-free error classification. Compares names/codes/status only — never copies a message,
// value, host, or key into the outcome. Anything unmatched degrades to the generic failure code.
function classifyProbeErrorCode(error) {
  const name = typeof error?.name === 'string' ? error.name : ''
  if (name === 'AbortError' || name === 'TimeoutError') return 'READ_SOURCE_PROBE_TIMEOUT'
  const status = typeof error?.status === 'number'
    ? error.status
    : (typeof error?.details?.status === 'number' ? error.details.status : null)
  if (status === 401 || status === 403) return 'READ_SOURCE_PROBE_AUTH_FAILED'
  const code = typeof error?.code === 'string'
    ? error.code
    : (typeof error?.details?.code === 'string' ? error.details.code : '')
  // BL2: the by-material BOM-list family passes through as EXACT registered members (BL0 taxonomy) so a
  // second-hop list failure keeps its own family in evidence. Set membership only — a family-looking but
  // unregistered token falls through to the generic classification below, never a prefix pass.
  if (K3_WISE_BOM_LIST_BY_MATERIAL_ERROR_CODE_SET.has(code)) return code
  if (/LOGIN|TOKEN|AUTH|CREDENTIAL/.test(code)) return 'READ_SOURCE_PROBE_AUTH_FAILED'
  if (/BUSINESS/.test(code)) return 'READ_SOURCE_PROBE_RESPONSE_UNRECOGNIZED'
  if (name === 'AdapterValidationError' || name === 'UnsupportedAdapterOperationError') return 'READ_SOURCE_PROBE_REJECTED'
  if (/NOT_CONFIGURED|UNSUPPORTED|REJECTED/.test(code)) return 'READ_SOURCE_PROBE_REJECTED'
  if (name === 'TypeError' || name === 'FetchError' || /READ_FAILED|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN/.test(code)) {
    return 'READ_SOURCE_PROBE_NETWORK_FAILED'
  }
  return 'READ_SOURCE_PROBE_FAILED'
}

// Judge the adapter's OWN row plane (`records`). Shared by the draft probe and the configured read, so for a
// source that emits no raw payload what is tried is what runs. Returns the bounded rows for the caller to map
// plus the values-free half of the outcome; `errorCode` is set only when the plane cannot be read.
function evaluateRecordPlane(plan, raced) {
  const records = Array.isArray(raced && raced.records) ? raced.records : null
  if (!records) return { errorCode: 'READ_SOURCE_PROBE_RESPONSE_UNRECOGNIZED' }
  const located = {
    containers: { primary: { type: 'array', arrayLength: records.length } },
    containerLocated: true,
  }
  // One key, one record. Several rows mean the key column is not a key; picking among them is not ours to do.
  if (isSqlTablePlan(plan) && plan.mode === 'single_record' && records.length > 1) {
    return { errorCode: 'READ_SOURCE_PROBE_SHAPE_MISMATCH', located }
  }
  const rows = records.slice(0, plan.rowCap)
  // Fail-closed: a scalar inside the row plane is a shape mismatch, not a row.
  if (!rows.every(isPlainObject)) return { errorCode: 'READ_SOURCE_PROBE_SHAPE_MISMATCH', located }
  return { rows, located, capReached: records.length >= plan.rowCap }
}

function probeFailure(plan, errorCode, errorType, extra) {
  return readSourceProbeEvidence(plan, { ok: false, errorCode, errorType, ...extra })
}

// Execute the fixed locate-container probe against an already-loaded, already-kind-checked registered
// system. Contract-level problems throw (the route maps them to 400/409); probe-level outcomes — success,
// container miss, shape mismatch, auth/network/timeout failure — ALWAYS return values-free evidence.
// `timeoutMs` is a dependency-injection point for tests only; the route never passes it, so the platform
// constant is not request-reachable.
async function executeReadSourceProbe(probe, { system, createAdapter, timeoutMs = READ_SOURCE_PROBE_TIMEOUT_MS }) {
  const { plan, inputs } = probe
  // Probe-time defense-in-depth (S2 design-lock lock 2): re-run the strong config-time SSRF guard on the
  // exact path about to go outbound. The plan already passed it at validation time; a plan that arrives
  // here without that property is refused before any adapter exists.
  if (!hasSafeReadTarget(plan)) {
    return probeFailure(plan, 'READ_SOURCE_PROBE_REJECTED', 'ReadSourceProbeRuntimeError')
  }
  if (!isPlainObject(system) || system.kind !== plan.requiredKind) {
    throw new ReadSourceProbeRuntimeError('kind_mismatch')
  }

  const adapterSystem = applyReadSmokePresetOverlay(system, buildReadSourceProbeOverlayPreset(plan))
  const adapter = createAdapter(adapterSystem)
  const request = buildReadSourceProbeRequest(plan, inputs, system)

  const TIMEOUT = Symbol('read-source-probe-timeout')
  let timer
  const readPromise = Promise.resolve().then(() => adapter.read(request))
  let raced
  try {
    raced = await Promise.race([
      readPromise,
      new Promise((resolve) => { timer = setTimeout(() => resolve(TIMEOUT), timeoutMs) }),
    ])
  } catch (error) {
    clearTimeout(timer)
    return probeFailure(plan, classifyProbeErrorCode(error), typeof error?.name === 'string' ? error.name : 'Error')
  }
  clearTimeout(timer)
  if (raced === TIMEOUT) {
    // The underlying request is not aborted (the adapter surface takes no signal); swallow its eventual
    // settlement so a late rejection cannot become an unhandled rejection.
    readPromise.catch(() => {})
    return probeFailure(plan, 'READ_SOURCE_PROBE_TIMEOUT', 'TimeoutError', { timeoutReached: true })
  }

  if (isSqlReadonlyKind(plan.requiredKind)) {
    const { errorCode, located, rows, capReached } = evaluateRecordPlane(plan, raced)
    if (errorCode) return probeFailure(plan, errorCode, 'ReadSourceProbeRuntimeError', located)
    return readSourceProbeEvidence(plan, {
      ok: true,
      ...located,
      boundedSmokeExecuted: plan.boundedSmoke,
      timeoutReached: false,
      ...(plan.boundedSmoke ? { recordCount: rows.length, capReached } : {}),
    })
  }

  const raw = raced && raced.raw
  if (!isPlainObject(raw)) {
    return probeFailure(plan, 'READ_SOURCE_PROBE_RESPONSE_UNRECOGNIZED', 'ReadSourceProbeRuntimeError')
  }

  const containers = {}
  let containerLocated = true
  for (const container of plan.containers) {
    const shape = locateContainerShape(raw, container.paths)
    containers[container.alias] = shape
    if (shape.type === 'missing') containerLocated = false
  }
  const shapeOk = containerLocated
    && Object.values(containers).every((shape) => shape.type === 'array' || shape.type === 'object')

  const result = {
    ok: containerLocated && shapeOk,
    containers,
    containerLocated,
    boundedSmokeExecuted: plan.boundedSmoke,
    timeoutReached: false,
  }
  if (plan.boundedSmoke) {
    const records = Array.isArray(raced.records) ? raced.records : []
    result.recordCount = Math.min(records.length, plan.rowCap)
    result.capReached = records.length >= plan.rowCap
  }
  if (!containerLocated) {
    result.errorCode = 'READ_SOURCE_PROBE_CONTAINER_NOT_FOUND'
    result.errorType = 'ReadSourceProbeRuntimeError'
  } else if (!shapeOk) {
    result.errorCode = 'READ_SOURCE_PROBE_SHAPE_MISMATCH'
    result.errorType = 'ReadSourceProbeRuntimeError'
  }
  return readSourceProbeEvidence(plan, result)
}

module.exports = {
  ReadSourceProbeRuntimeError,
  prepareReadSourceProbe,
  executeReadSourceProbe,
  // S3-1: the probe and the configured read (read-source-read-runtime.cjs) must build the SAME overlay,
  // the SAME request, and classify errors identically — promoted so the read runtime reuses these verbatim
  // instead of copying them. Kept in __internals too so existing consumers/tests are untouched.
  buildReadSourceProbeOverlayPreset,
  buildReadSourceProbeRequest,
  classifyProbeErrorCode,
  normalizeReadSourceProbeInputs,
  evaluateRecordPlane,
  hasSafeReadTarget,
  __internals: {
    buildReadSourceProbeOverlayPreset,
    buildReadSourceProbeRequest,
    classifyProbeErrorCode,
    locateContainerShape,
    normalizeReadSourceProbeInputs,
  },
}

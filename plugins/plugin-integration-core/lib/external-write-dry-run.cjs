'use strict'

// C6 external-write helper for `data-source:sql-write-gated`.
// C6-2 dry-run and C6-3 apply intentionally share one planner so the reviewed
// revision is the same decision surface that apply recomputes before writing.

const crypto = require('node:crypto')

const { transformRecord, getPath } = require('./transform-engine.cjs')
const { validateRecord } = require('./validator.cjs')
// E4 / G-4 LAYER 2 of FOUR (HG v1.2 §10.2.2). Independent of the HTTP route: a caller that reaches
// this module directly — an in-process script, a future internal scheduler, a test — still cannot
// apply to K3. Acceptance E4-02.
const {
  K3_EXTERNAL_WRITE_APPLY_MARKER,
  K3_WISE_EXTERNAL_WRITE_DISABLED,
  assertK3ExternalWriteRefused,
  isK3ExternalWriteTargetKind,
} = require('./k3-external-write-permanent-fence.cjs')

const C6_WRITE_DRY_RUN_TOKEN_PREFIX = 'integration:c6-write-dry-run-token:'
const DEFAULT_C6_DRY_RUN_TOKEN_TTL_MS = 30 * 60 * 1000
const DEFAULT_MAX_ROWS = 100
const MAX_ROWS = 10000
const DEFAULT_PAGE_SIZE = 100
const MAX_PAGES = 100
const TARGET_KIND = 'data-source:sql-write-gated'
const C6_TEST_INJECTED_ROW_FAILURE = 'C6_TEST_INJECTED_ROW_FAILURE'
const C6_TEST_FAILURE_INJECTION_CONFIG_INVALID = 'C6_TEST_FAILURE_INJECTION_CONFIG_INVALID'
const C6_TEST_FAILURE_INJECTION_UNSAFE_TARGET = 'C6_TEST_FAILURE_INJECTION_UNSAFE_TARGET'
const K3_WISE_TARGET_KIND = 'erp:k3-wise-webapi'
const K3_TEST_ONLY_EXACT_TWO_ADD_PROFILE = 'k3-test-only-exact-two-add-v1'
const K3_TEST_ONLY_EXACT_TWO_ADD_ROWS = 2
const EXTERNAL_WRITE_ACCEPTANCE_POLICY_KEYS = new Set(['profile'])
const CONSUMING_TOKEN_KEYS = new Set()
const SAFE_WRITE_ERROR_CODES = new Set([
  'AdapterValidationError',
  // K3 C6 write (K3WriteDecision): row-scoped Save failures surface as this closed token so a
  // dead-lettered K3 row is diagnosable instead of collapsing to WRITE_FAILED.
  'K3_WISE_SAVE_FAILED',
  // E4: if the permanent K3 fence ever fires from INSIDE the per-row write loop (it can only do so
  // when the outer fences have been removed), the row error must stay diagnosable rather than
  // collapsing into an opaque WRITE_FAILED. Registering the token here is what makes the layer-3
  // and layer-4 catches visible in evidence during the E4-03 / E4-04 fence-removal drills.
  K3_WISE_EXTERNAL_WRITE_DISABLED,
  C6_TEST_INJECTED_ROW_FAILURE,
  // Multitable ownership guard (adapters/multitable-ownership-guard.cjs): a refusal to write a
  // protected column, or an inability to verify ownership, is a TARGET-CONFIGURATION fact, not a
  // transient failure. Without these tokens both collapse into an opaque WRITE_FAILED and an
  // operator cannot tell a misconfigured target from a flaky one.
  'METASHEET_MULTITABLE_OWNERSHIP_PROTECTED_KEY_FIELD',
  'METASHEET_MULTITABLE_OWNERSHIP_UNVERIFIED',
  // Batch-refresh step 4 PR-6 (lib/stock-preparation-governed-sheet-probe.cjs): the write-source's `test()` refuses a
  // governed stock-prep sheet before any row, uncaught; insertRows / updateRows refuse it too (defence in depth),
  // and a refusal there lands in this row loop. Registered so that layer stays diagnosable — a governed target, or a
  // write-source built without its probe, is a TARGET fact, not an opaque WRITE_FAILED.
  'METASHEET_MULTITABLE_STOCK_PREP_GOVERNED_SHEET',
  'STOCK_PREP_GOVERNED_SHEET_PROBE_UNWIRED',
  // D2 (R-96 switch-on precondition): the write-source's fenced update of a stock-prep target found the row moved
  // between its read and its write — a RETRYABLE row fact (the row was not written), not an opaque WRITE_FAILED.
  'METASHEET_MULTITABLE_VERSION_CONFLICT',
  // D2 round 2: an unreadable row version (NOT retryable, F5); a registered stock-prep sheet whose machine write-back
  // columns could not be resolved from its binding, and a lookup key that IS one (F0) — refused before any row IO.
  'METASHEET_MULTITABLE_VERSION_UNREADABLE',
  'METASHEET_MULTITABLE_MACHINE_COLUMNS_UNRESOLVED',
  'METASHEET_MULTITABLE_MACHINE_COLUMN_KEY_REFUSED',
  'DATA_SOURCE_BRIDGE_CONFIG_ERROR',
  'DATA_SOURCE_GENERIC_QUERY_DISABLED_REQUIRED',
  'DATA_SOURCE_NOT_C6_WRITE_TARGET',
  'DATA_SOURCE_NOT_FOUND',
  'DATA_SOURCE_NOT_VISIBLE',
  'DATA_SOURCE_NOT_WRITABLE',
  'DATA_SOURCE_PRINCIPAL_REQUIRED',
  'DATA_SOURCE_QUERY_INVALID',
  'DataSourceBridgeConfigError',
  'DataSourceNotC6WriteTargetError',
  'DataSourceNotWritableError',
  'DataSourceQueryDisabledError',
  'DataSourceUnavailableError',
  'DUPLICATE_KEY',
])

class ExternalWriteDryRunError extends Error {
  constructor(status, code, message, details = {}) {
    super(message)
    this.name = 'ExternalWriteDryRunError'
    this.status = status
    this.code = code
    this.details = details
  }
}

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function optionalString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

function requiredString(value, field) {
  const normalized = optionalString(value)
  if (!normalized) {
    throw new ExternalWriteDryRunError(422, 'C6_WRITE_DRY_RUN_CONFIG_INVALID', `${field} is required`, { field })
  }
  return normalized
}

function positiveInteger(value, field, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const numeric = Number(value)
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new ExternalWriteDryRunError(400, 'C6_WRITE_DRY_RUN_REQUEST_INVALID', `${field} must be a positive integer`, { field })
  }
  return Math.min(numeric, MAX_ROWS)
}

function positiveConfigInteger(value, field, fallback) {
  if (value === undefined || value === null || value === '') return fallback
  const numeric = Number(value)
  if (!Number.isInteger(numeric) || numeric <= 0) {
    throw new ExternalWriteDryRunError(422, C6_TEST_FAILURE_INJECTION_CONFIG_INVALID, `${field} must be a positive integer`, { field })
  }
  return numeric
}

function requiredTestFailureString(value, field) {
  const normalized = optionalString(value)
  if (!normalized) {
    throw new ExternalWriteDryRunError(422, C6_TEST_FAILURE_INJECTION_CONFIG_INVALID, `${field} is required`, { field })
  }
  return normalized
}

function cloneJson(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function stableStringify(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(',')}}`
  }
  return JSON.stringify(value)
}

function hashJson(value) {
  return crypto.createHash('sha256').update(stableStringify(value)).digest('hex')
}

function tokenStoreKey(token) {
  return `${C6_WRITE_DRY_RUN_TOKEN_PREFIX}${token}`
}

function requireTokenStore(tokenStore) {
  if (!tokenStore || typeof tokenStore.get !== 'function' || typeof tokenStore.set !== 'function') {
    throw new ExternalWriteDryRunError(501, 'C6_WRITE_DRY_RUN_TOKEN_STORE_UNAVAILABLE', 'C6 write dry-run requires plugin storage for tokens')
  }
  return tokenStore
}

function requireConsumableTokenStore(tokenStore) {
  const store = requireTokenStore(tokenStore)
  if (typeof store.consume !== 'function' && typeof store.delete !== 'function') {
    throw new ExternalWriteDryRunError(501, 'C6_WRITE_DRY_RUN_TOKEN_STORE_UNAVAILABLE', 'C6 write apply requires consumable plugin storage for tokens')
  }
  return store
}

async function createDryRunToken(tokenStore, record) {
  const store = requireTokenStore(tokenStore)
  const token = crypto.randomBytes(24).toString('base64url')
  await store.set(tokenStoreKey(token), {
    ...record,
    createdAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + DEFAULT_C6_DRY_RUN_TOKEN_TTL_MS).toISOString(),
  })
  return token
}

async function consumeDryRunToken(tokenStore, token, expected) {
  const store = requireConsumableTokenStore(tokenStore)
  const dryRunToken = optionalString(token)
  if (!dryRunToken) {
    throw new ExternalWriteDryRunError(400, 'C6_WRITE_DRY_RUN_TOKEN_REQUIRED', 'dryRunToken is required for apply', { field: 'confirm.dryRunToken' })
  }
  const key = tokenStoreKey(dryRunToken)
  if (CONSUMING_TOKEN_KEYS.has(key)) {
    throw new ExternalWriteDryRunError(409, 'C6_WRITE_DRY_RUN_TOKEN_INVALID', 'dryRunToken is missing, expired, or already used')
  }
  CONSUMING_TOKEN_KEYS.add(key)
  try {
    let stored
    if (typeof store.consume === 'function') {
      stored = await store.consume(key)
    } else {
      stored = await store.get(key)
      await store.delete(key)
    }
    if (!isPlainObject(stored)) {
      throw new ExternalWriteDryRunError(409, 'C6_WRITE_DRY_RUN_TOKEN_INVALID', 'dryRunToken is missing, expired, or already used')
    }
    const expiresAt = Date.parse(stored.expiresAt)
    if (!Number.isNaN(expiresAt) && expiresAt < Date.now()) {
      throw new ExternalWriteDryRunError(409, 'C6_WRITE_DRY_RUN_TOKEN_INVALID', 'dryRunToken is expired')
    }
    const storedWorkspaceId = stored.workspaceId || null
    const expectedWorkspaceId = expected.workspaceId || null
    if (
      stored.pipelineId !== expected.pipelineId ||
      stored.tenantId !== expected.tenantId ||
      storedWorkspaceId !== expectedWorkspaceId ||
      stored.dryRunUser !== expected.dryRunUser ||
      stored.dataSourceOwnerPrincipal !== expected.dataSourceOwnerPrincipal
    ) {
      throw new ExternalWriteDryRunError(409, 'C6_WRITE_DRY_RUN_TOKEN_MISMATCH', 'dryRunToken does not match this pipeline/user scope')
    }
    return stored
  } finally {
    CONSUMING_TOKEN_KEYS.delete(key)
  }
}

function normalizeFieldList(value, field) {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ExternalWriteDryRunError(422, 'C6_WRITE_DRY_RUN_CONFIG_INVALID', `${field} must be a non-empty array`, { field })
  }
  const seen = new Set()
  return value.map((entry, index) => {
    const normalized = requiredString(entry, `${field}[${index}]`)
    if (seen.has(normalized)) {
      throw new ExternalWriteDryRunError(422, 'C6_WRITE_DRY_RUN_CONFIG_INVALID', `${field} must not contain duplicates`, { field })
    }
    seen.add(normalized)
    return normalized
  })
}

// --- Target-write PROFILE (S1b design-lock §3-A: two-interface split) -----------------
// A profile abstracts the two places the C6 safe-write lifecycle was welded to
// `data-source:sql-write-gated`: (1) which target KIND is an accepted write target, and
// (2) what a SAFE capability state looks like. The write PRIMITIVES stay the injected
// `dataSourceWrites` (test/lookupByKey/insertRows/updateRows) — the planner's proven
// classification, token/fence, per-row isolation and dead-letter are UNCHANGED. The default
// profile is the SQL one, so the existing path behaves byte-for-byte as before.
const SQL_WRITE_GATED_PROFILE = {
  kind: TARGET_KIND,
  normalizeCapabilityState(result) {
    const state = result && result.capabilityState
    if (
      !isPlainObject(state) ||
      typeof state.readOnly !== 'boolean' ||
      typeof state.c6WriteTarget !== 'boolean' ||
      typeof state.genericQueryDisabled !== 'boolean'
    ) {
      throw new ExternalWriteDryRunError(501, 'C6_WRITE_CAPABILITY_STATE_UNAVAILABLE', 'C6 write dry-run requires target capability state from context.api.dataSourceWrites.test')
    }
    return {
      success: result.success === true,
      readOnly: state.readOnly,
      c6WriteTarget: state.c6WriteTarget,
      genericQueryDisabled: state.genericQueryDisabled,
    }
  },
  assertSafeCapabilityState(state) {
    if (state.readOnly !== false || state.c6WriteTarget !== true || state.genericQueryDisabled !== true) {
      throw new ExternalWriteDryRunError(422, 'C6_WRITE_TARGET_CAPABILITY_UNSAFE', 'C6 write target capability state is unsafe')
    }
  },
}

function assertTargetWriteProfile(profile) {
  if (
    !profile ||
    typeof profile.kind !== 'string' ||
    profile.kind.length === 0 ||
    typeof profile.normalizeCapabilityState !== 'function' ||
    typeof profile.assertSafeCapabilityState !== 'function'
  ) {
    throw new ExternalWriteDryRunError(501, 'C6_WRITE_PROFILE_INVALID', 'C6 write requires a valid target-write profile (kind + normalizeCapabilityState + assertSafeCapabilityState)')
  }
  return profile
}

// Resolve the write profile for this run. Default = SQL write-gated, so the existing route
// (which passes none) is unchanged; an opt-in target (S1b-2 multitable, S2 K3) supplies its
// own profile via input.targetWriteProfile.
// TRUST BOUNDARY: a profile IS the per-kind safety policy (its assertSafeCapabilityState is
// the gate). targetWriteProfile is TRUSTED server-side planner wiring only — it must never be
// sourced from request/user input. assertTargetWriteProfile validates shape, not strictness.
function resolveTargetWriteProfile(input) {
  return assertTargetWriteProfile(input && input.targetWriteProfile ? input.targetWriteProfile : SQL_WRITE_GATED_PROFILE)
}

function normalizeTargetConfig(system, profile = SQL_WRITE_GATED_PROFILE) {
  if (!system || system.kind !== profile.kind) {
    throw new ExternalWriteDryRunError(422, 'C6_WRITE_TARGET_REQUIRED', `C6 write dry-run requires target kind ${profile.kind}`, {
      expectedKind: profile.kind,
      actualKind: system && system.kind,
    })
  }
  const config = isPlainObject(system.config) ? system.config : {}
  return {
    kind: system.kind,
    dataSourceId: requiredString(config.dataSourceId, 'target.config.dataSourceId'),
    object: requiredString(config.object, 'target.config.object'),
    keyFields: normalizeFieldList(config.keyFields, 'target.config.keyFields'),
    writableFields: normalizeFieldList(config.writableFields, 'target.config.writableFields'),
    ...(config.acceptancePolicy !== undefined ? { acceptancePolicy: config.acceptancePolicy } : {}),
  }
}

function normalizeTestFailureInjectionConfig(input, { pipeline, targetSystem, targetConfig }) {
  const raw = isPlainObject(input) ? input : {}
  const deployEnabled = raw.deployEnabled === true
  const serverConfigEnabled = raw.enabled === true
  const base = {
    deployEnabled,
    serverConfigEnabled,
    active: false,
    reason: !deployEnabled
      ? 'deploy_disabled'
      : (!serverConfigEnabled ? 'server_config_disabled' : 'not_targeted'),
  }

  if (!deployEnabled || !serverConfigEnabled) return base

  const pipelineId = optionalString(raw.pipelineId)
  const targetSystemId = optionalString(raw.targetSystemId)
  if (!pipelineId || !targetSystemId) {
    throw new ExternalWriteDryRunError(422, C6_TEST_FAILURE_INJECTION_CONFIG_INVALID, 'C6 test failure injection requires pipelineId and targetSystemId')
  }
  if (pipelineId !== pipeline.id || targetSystemId !== pipeline.targetSystemId) return base
  if (!targetSystem || targetSystem.id !== targetSystemId) {
    throw new ExternalWriteDryRunError(422, C6_TEST_FAILURE_INJECTION_CONFIG_INVALID, 'C6 test failure injection target does not match the loaded target system')
  }
  if (optionalString(raw.environment) !== 'sandbox') {
    throw new ExternalWriteDryRunError(422, C6_TEST_FAILURE_INJECTION_UNSAFE_TARGET, 'C6 test failure injection requires server config environment=sandbox')
  }
  if (requiredTestFailureString(raw.targetDataSourceId, 'c6TestFailureInjection.targetDataSourceId') !== targetConfig.dataSourceId) {
    throw new ExternalWriteDryRunError(422, C6_TEST_FAILURE_INJECTION_UNSAFE_TARGET, 'C6 test failure injection target data source does not match server config')
  }
  if (requiredTestFailureString(raw.targetObject, 'c6TestFailureInjection.targetObject') !== targetConfig.object) {
    throw new ExternalWriteDryRunError(422, C6_TEST_FAILURE_INJECTION_UNSAFE_TARGET, 'C6 test failure injection target object does not match server config')
  }
  return {
    deployEnabled,
    serverConfigEnabled,
    active: true,
    reason: 'active',
    failWriteOrdinal: positiveConfigInteger(raw.failWriteOrdinal, 'c6TestFailureInjection.failWriteOrdinal', 1),
  }
}

function publicTestFailureInjectionEvidence(config) {
  return {
    deployEnabled: config && config.deployEnabled === true,
    serverConfigEnabled: config && config.serverConfigEnabled === true,
    active: config && config.active === true,
    reason: config && config.reason ? config.reason : 'disabled',
  }
}

function revisionTestFailureInjection(config) {
  return {
    deployEnabled: config && config.deployEnabled === true,
    serverConfigEnabled: config && config.serverConfigEnabled === true,
    active: config && config.active === true,
    reason: config && config.reason ? config.reason : 'disabled',
    failWriteOrdinal: config && config.active === true ? config.failWriteOrdinal : null,
  }
}

function isWriteDecision(decision) {
  return decision === 'add' || decision === 'update'
}

function assertTestFailureInjectionPlanReady(config, planRows) {
  if (!config || config.active !== true) return
  const writableRows = planRows.filter((row) => isWriteDecision(row.decision))
  if (writableRows.length < 2) {
    throw new ExternalWriteDryRunError(422, C6_TEST_FAILURE_INJECTION_CONFIG_INVALID, 'C6 test failure injection requires at least two writable plan rows')
  }
  if (config.failWriteOrdinal > writableRows.length) {
    throw new ExternalWriteDryRunError(422, C6_TEST_FAILURE_INJECTION_CONFIG_INVALID, 'C6 test failure injection failWriteOrdinal is outside the writable plan')
  }
}

function createInjectedRowFailure() {
  const error = new Error('C6 test injected row failure')
  error.code = C6_TEST_INJECTED_ROW_FAILURE
  return error
}

function requireDataSourceWritesApi(api) {
  if (
    !api ||
    typeof api.test !== 'function' ||
    typeof api.lookupByKey !== 'function' ||
    typeof api.insertRows !== 'function' ||
    typeof api.updateRows !== 'function'
  ) {
    throw new ExternalWriteDryRunError(501, 'C6_WRITE_FACADE_UNAVAILABLE', 'C6 write dry-run requires context.api.dataSourceWrites')
  }
  return api
}

function statusCounts() {
  return { add: 0, update: 0, skip: 0, held: 0, failed: 0 }
}

function valuesEqual(left, right) {
  if (left === right) return true
  if ((left === undefined || left === null) && (right === undefined || right === null)) return true
  if (typeof left !== typeof right) return false
  if (isPlainObject(left) || Array.isArray(left)) return stableStringify(left) === stableStringify(right)
  return false
}

const SQL_READONLY_SOURCE_KIND = 'data-source:sql-readonly'
const SQL_EQUALITY_FILTER_IDENTIFIER_PATTERN = /^[A-Za-z0-9_]+(?:\.[A-Za-z0-9_]+)*$/

// C6 never accepts source predicates from the request. For the SQL read-only source, the only
// predicate surface is the already persisted pipeline options. Keep the accepted language equal
// to the adapter's structured equality contract and normalize key order so dry-run/apply revisions
// bind the same server-side decision without exposing keys or values in evidence/errors.
function normalizeServerBoundSqlEqualityFilters(pipeline, sourceSystem) {
  if (!sourceSystem || sourceSystem.kind !== SQL_READONLY_SOURCE_KIND) return undefined
  const sourceOptions = pipeline && pipeline.options && pipeline.options.source
  if (!isPlainObject(sourceOptions) || !isPlainObject(sourceOptions.filters)) {
    throw new ExternalWriteDryRunError(
      422,
      'C6_WRITE_SOURCE_FILTERS_REQUIRED',
      'persisted SQL read-only source equality filters are required',
    )
  }
  const entries = Object.entries(sourceOptions.filters)
  if (entries.length === 0) {
    throw new ExternalWriteDryRunError(
      422,
      'C6_WRITE_SOURCE_FILTERS_REQUIRED',
      'persisted SQL read-only source equality filters are required',
    )
  }
  const normalized = {}
  for (const [key, value] of entries.sort(([left], [right]) => left.localeCompare(right))) {
    if (typeof key !== 'string' ||
        key === '__proto__' ||
        !SQL_EQUALITY_FILTER_IDENTIFIER_PATTERN.test(key)) {
      throw new ExternalWriteDryRunError(422, 'C6_WRITE_SOURCE_FILTERS_INVALID', 'persisted SQL read-only source equality filters are invalid')
    }
    if (value !== null && !['string', 'number', 'boolean'].includes(typeof value)) {
      throw new ExternalWriteDryRunError(422, 'C6_WRITE_SOURCE_FILTERS_INVALID', 'persisted SQL read-only source equality filters are invalid')
    }
    if (typeof value === 'number' && !Number.isFinite(value)) {
      throw new ExternalWriteDryRunError(422, 'C6_WRITE_SOURCE_FILTERS_INVALID', 'persisted SQL read-only source equality filters are invalid')
    }
    normalized[key] = value
  }
  return normalized
}

// Optional, persisted acceptance policy for the smallest K3 write-bearing test. The policy is
// configuration-only: it never grants Apply permission and it cannot weaken the deployment-level
// Apply-disable gate. Its only effect is to make token issuance STRICTER by requiring one exact,
// values-free plan shape. Keeping the profile name fixed avoids a caller-selectable row count or
// operation mode becoming a new write-scope surface.
function normalizeExternalWriteAcceptancePolicy(targetConfig) {
  const raw = targetConfig && targetConfig.acceptancePolicy
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw) || Object.keys(raw).some((key) => !EXTERNAL_WRITE_ACCEPTANCE_POLICY_KEYS.has(key))) {
    throw new ExternalWriteDryRunError(
      422,
      'C6_WRITE_ACCEPTANCE_POLICY_INVALID',
      'persisted external-write acceptance policy is invalid',
    )
  }
  if (raw.profile !== K3_TEST_ONLY_EXACT_TWO_ADD_PROFILE || targetConfig.kind !== K3_WISE_TARGET_KIND) {
    throw new ExternalWriteDryRunError(
      422,
      'C6_WRITE_ACCEPTANCE_POLICY_INVALID',
      'persisted external-write acceptance policy is invalid',
    )
  }
  return {
    profile: K3_TEST_ONLY_EXACT_TWO_ADD_PROFILE,
    expectedRows: K3_TEST_ONLY_EXACT_TWO_ADD_ROWS,
    operationMode: 'add-only',
    cleanupMode: 'k3-native-admin-required',
  }
}

function isStrictAddOnlyAcceptance(acceptancePolicy) {
  return Boolean(
    acceptancePolicy
    && acceptancePolicy.profile === K3_TEST_ONLY_EXACT_TWO_ADD_PROFILE
    && acceptancePolicy.operationMode === 'add-only',
  )
}

function plannerWritePolicy(targetConfig, acceptancePolicy) {
  return {
    keyFields: targetConfig.keyFields,
    writableFields: targetConfig.writableFields,
    // Trusted semantic only. Derived from persisted acceptance policy; requests cannot
    // enable, disable, or override this flag.
    ...(isStrictAddOnlyAcceptance(acceptancePolicy) ? { strictAbsence: true } : {}),
  }
}

function evaluateExternalWriteAcceptancePolicy(policy, counts, sourceRead) {
  if (!policy) return null
  const ready = sourceRead.complete === true &&
    sourceRead.truncated !== true &&
    counts.sourceRows === policy.expectedRows &&
    counts.planned === policy.expectedRows &&
    counts.add === policy.expectedRows &&
    counts.update === 0 &&
    counts.skip === 0 &&
    counts.held === 0 &&
    counts.failed === 0
  return {
    ...policy,
    ready,
    cleanupRequired: true,
  }
}

function keyFromRecord(record, keyFields) {
  const key = {}
  const missing = []
  for (const field of keyFields) {
    const value = getPath(record, field)
    if (value === undefined || value === null || (typeof value === 'string' && value.trim() === '')) {
      missing.push(field)
    } else {
      key[field] = value
    }
  }
  return { key, missing }
}

function targetKeyIdentity(targetConfig, key) {
  const canonicalKey = {}
  for (const field of targetConfig.keyFields) {
    let value = key[field]
    if (
      targetConfig.kind === K3_WISE_TARGET_KIND &&
      field === 'FNumber' &&
      typeof value === 'string'
    ) {
      value = value.trim().toLocaleLowerCase('en-US')
    }
    canonicalKey[field] = value
  }
  return hashJson(canonicalKey)
}

function writableDataFromRecord(record, writableFields) {
  const data = {}
  for (const field of writableFields) {
    const value = getPath(record, field)
    if (value !== undefined) data[field] = value
  }
  return data
}

function writeRowFromRecord(record, targetConfig) {
  const { key } = keyFromRecord(record, targetConfig.keyFields)
  return {
    ...key,
    ...writableDataFromRecord(record, targetConfig.writableFields),
  }
}

function classifyExisting({ existingRows, targetRecord, writableFields }) {
  if (existingRows.length === 0) return 'add'
  if (existingRows.length > 1) return 'held'
  const existing = existingRows[0]
  const allEqual = writableFields.every((field) => valuesEqual(getPath(targetRecord, field), getPath(existing, field)))
  return allEqual ? 'skip' : 'update'
}

// D2 round 2 (F3): the fields the value diff compares — the writable fields, minus those the write-source names as
// machine write-back columns (`machineColumnDiffExclusions`, optional: only the multitable write-source has it).
async function valueDiffFields(dataSourceWrites, targetConfig) {
  if (!dataSourceWrites || typeof dataSourceWrites.machineColumnDiffExclusions !== 'function') return targetConfig.writableFields
  const excluded = await dataSourceWrites.machineColumnDiffExclusions(targetConfig.dataSourceId, targetConfig.object, targetConfig.writableFields.slice())
  if (!Array.isArray(excluded) || excluded.length === 0) return targetConfig.writableFields
  const skip = new Set(excluded)
  return targetConfig.writableFields.filter((field) => !skip.has(field))
}

// T-77 incremental review P2 (round 2): the write-source's preview runs the write's own per-object checks, and a target
// misconfiguration it finds (a human-owned KEY field; ownership metadata it cannot verify) refuses the WHOLE plan — in
// the dry-run no token is minted, in the apply's re-plan nothing is written — instead of a row the preview would call a
// skip. Those guard errors carry no HTTP status, so they are re-thrown as a typed refusal under their OWN code (409 /
// 503, values-free details: the object key and logical field names or the reason). Any other error passes unchanged.
const PREVIEW_WRITE_REFUSAL_STATUS = Object.freeze({
  METASHEET_MULTITABLE_OWNERSHIP_PROTECTED_KEY_FIELD: 409,
  METASHEET_MULTITABLE_OWNERSHIP_UNVERIFIED: 503,
})

function previewWriteRefusal(error) {
  if (!error || Number.isInteger(error.status)) return error
  const code = typeof error.code === 'string' ? error.code : null
  const status = code && Object.prototype.hasOwnProperty.call(PREVIEW_WRITE_REFUSAL_STATUS, code) ? PREVIEW_WRITE_REFUSAL_STATUS[code] : null
  if (!status) return error
  const details = isPlainObject(error.details) ? error.details : {}
  return new ExternalWriteDryRunError(status, code, 'C6 write target refuses this plan (target configuration)', {
    ...(typeof details.object === 'string' ? { object: details.object } : {}),
    ...(Array.isArray(details.fields) ? { fields: details.fields.filter((field) => typeof field === 'string') } : {}),
    ...(typeof details.reason === 'string' ? { reason: details.reason } : {}),
  })
}

async function readSourceRows({ sourceAdapter, object, maxRows, filters, fieldMappings }) {
  const records = []
  let cursor = null
  let pagesRead = 0
  let complete = false
  while (records.length < maxRows && pagesRead < MAX_PAGES) {
    pagesRead += 1
    const readRequest = {
      object,
      limit: Math.min(DEFAULT_PAGE_SIZE, maxRows - records.length),
      cursor,
    }
    if (filters !== undefined) readRequest.filters = filters
    if (fieldMappings !== undefined) readRequest.fieldMappings = fieldMappings
    let read
    try {
      read = await sourceAdapter.read(readRequest)
    } catch (error) {
      // SQL drivers commonly echo identifiers and rejected literal values in their errors.
      // Persisted equality filters are private server-side configuration, so never let a
      // filtered-read driver error escape into HTTP responses or Apply run evidence.
      if (filters !== undefined) {
        throw new ExternalWriteDryRunError(
          502,
          'C6_WRITE_SOURCE_READ_FAILED',
          'persisted SQL read-only source read failed',
        )
      }
      throw error
    }
    const pageRecords = Array.isArray(read && read.records) ? read.records : []
    records.push(...pageRecords.slice(0, Math.max(0, maxRows - records.length)))
    if ((read && read.done === true) || !(read && read.nextCursor)) {
      complete = true
      break
    }
    cursor = read.nextCursor
  }
  return {
    records,
    complete,
    pagesRead,
    truncated: !complete,
  }
}

function buildRevision(input) {
  return hashJson({
    pipelineId: input.pipeline.id,
    tenantId: input.pipeline.tenantId,
    workspaceId: input.pipeline.workspaceId || null,
    dryRunUser: input.dryRunUser || null,
    dataSourceOwnerPrincipal: input.dataSourceOwnerPrincipal || null,
    source: {
      systemId: input.pipeline.sourceSystemId,
      object: input.pipeline.sourceObject,
      kind: input.sourceKind,
      filters: input.sourceFilters || null,
    },
    target: {
      systemId: input.pipeline.targetSystemId,
      kind: input.targetConfig.kind,
      dataSourceId: input.targetConfig.dataSourceId,
      object: input.targetConfig.object,
      keyFields: input.targetConfig.keyFields,
      writableFields: input.targetConfig.writableFields,
      capabilityState: input.targetCapabilityState,
    },
    acceptancePolicy: input.acceptancePolicy,
    testFailureInjection: revisionTestFailureInjection(input.testFailureInjection),
    fieldMappings: input.pipeline.fieldMappings || [],
    rowFingerprints: input.rowFingerprints,
    counts: input.counts,
    completeSourceRead: input.completeSourceRead,
  })
}

function valuesFreeErrorCode(error) {
  if (!error) return 'UNKNOWN_ERROR'
  const raw = error.code || error.name || 'WRITE_FAILED'
  const normalized = String(raw).replace(/[^A-Za-z0-9_:-]/g, '_').slice(0, 80)
  return SAFE_WRITE_ERROR_CODES.has(normalized) ? normalized : 'WRITE_FAILED'
}

function publicRowErrorTypes(rowErrors) {
  return Array.from(new Set(rowErrors.map((entry) => entry.errorCode || entry.reason || 'write_failed'))).sort()
}

// Keep public evidence to the fixed, values-free facts the workbench actually needs. In
// particular, do not echo the private persisted policy object or any future trusted-admin
// fields that may be added to it.
function publicAcceptancePolicyEvidence(acceptancePolicy) {
  if (!acceptancePolicy) return null
  return {
    profile: K3_TEST_ONLY_EXACT_TWO_ADD_PROFILE,
    expectedRows: K3_TEST_ONLY_EXACT_TWO_ADD_ROWS,
    ready: acceptancePolicy.ready === true,
    cleanupRequired: acceptancePolicy.cleanupRequired === true,
  }
}

function publicEvidence({ pipeline, targetConfig, sourceKind, counts, revision, canApply, sourceRead, rowErrorTypes, dryRunToken, testFailureInjection, acceptancePolicy }) {
  // E4 marker. Present ONLY for the permanently-refused kind, and frozen so it cannot grow a
  // plan-dependent field and become a channel. It is what makes a K3 preview self-describing:
  // whoever reads this plan is told, in the plan itself, that no apply follows from it.
  const externalWriteApply = isK3ExternalWriteTargetKind(targetConfig.kind)
    ? { ...K3_EXTERNAL_WRITE_APPLY_MARKER }
    : null
  return {
    pipelineId: pipeline.id,
    targetKind: targetConfig.kind,
    sourceKind: sourceKind || null,
    operationMode: 'upsert',
    keyFields: targetConfig.keyFields.slice(),
    writableFields: targetConfig.writableFields.slice(),
    counts: cloneJson(counts),
    rowErrorTypes: Array.from(new Set(rowErrorTypes)).sort(),
    sourceRead: {
      complete: sourceRead.complete === true,
      pagesRead: sourceRead.pagesRead,
      truncated: sourceRead.truncated === true,
    },
    dryRunRevision: revision,
    canApply: canApply === true,
    dryRunTokenPresent: typeof dryRunToken === 'string' && dryRunToken.length > 0,
    ...(externalWriteApply ? { externalWriteApply } : {}),
    ...(acceptancePolicy ? { acceptancePolicy: publicAcceptancePolicyEvidence(acceptancePolicy) } : {}),
    testFailureInjection: publicTestFailureInjectionEvidence(testFailureInjection),
  }
}

function publicApplyEvidence({ pipeline, targetConfig, sourceKind, status, counts, revision, sourceRead, rowErrors, provenanceEvents, testFailureInjection, acceptancePolicy }) {
  return {
    pipelineId: pipeline.id,
    targetKind: targetConfig.kind,
    sourceKind: sourceKind || null,
    operationMode: 'upsert',
    keyFields: targetConfig.keyFields.slice(),
    writableFields: targetConfig.writableFields.slice(),
    status,
    counts: cloneJson(counts),
    rowErrorTypes: publicRowErrorTypes(rowErrors),
    rowFailureCount: rowErrors.length,
    sourceRead: {
      complete: sourceRead.complete === true,
      pagesRead: sourceRead.pagesRead,
      truncated: sourceRead.truncated === true,
    },
    dryRunRevision: revision,
    dryRunTokenConsumed: true,
    ...(acceptancePolicy ? { acceptancePolicy: publicAcceptancePolicyEvidence(acceptancePolicy) } : {}),
    testFailureInjection: publicTestFailureInjectionEvidence(testFailureInjection),
    provenanceEventCounts: provenanceEvents.reduce((acc, event) => {
      acc[event.eventType] = (acc[event.eventType] || 0) + 1
      return acc
    }, {}),
    deadLetterCount: rowErrors.length,
  }
}

function validatePlannerInput(input = {}, phase = 'dry-run') {
  const pipeline = input.pipeline
  if (!pipeline || !pipeline.id) {
    throw new ExternalWriteDryRunError(422, 'C6_WRITE_DRY_RUN_CONFIG_INVALID', 'pipeline is required')
  }
  if (typeof input.dataSourceOwnerPrincipal !== 'string' || input.dataSourceOwnerPrincipal.trim() === '') {
    throw new ExternalWriteDryRunError(422, 'C6_WRITE_OWNER_PRINCIPAL_REQUIRED', `pipeline.createdBy is required for C6 write ${phase}`)
  }
  if (typeof input.dryRunUser !== 'string' || input.dryRunUser.trim() === '') {
    throw new ExternalWriteDryRunError(401, 'C6_WRITE_DRY_RUN_USER_REQUIRED', `authenticated dry-run user is required for C6 write ${phase}`)
  }
  return pipeline
}

async function computeExternalWritePlan(input = {}) {
  const pipeline = validatePlannerInput(input, input.phase || 'dry-run')
  const sourceFilters = normalizeServerBoundSqlEqualityFilters(pipeline, input.sourceSystem)
  const profile = resolveTargetWriteProfile(input)
  const targetConfig = normalizeTargetConfig(input.targetSystem, profile)
  const configuredAcceptancePolicy = normalizeExternalWriteAcceptancePolicy(targetConfig)
  const testFailureInjection = normalizeTestFailureInjectionConfig(input.testFailureInjection, {
    pipeline,
    targetSystem: input.targetSystem,
    targetConfig,
  })
  const dataSourceWrites = requireDataSourceWritesApi(input.dataSourceWrites)
  const targetCapabilityState = profile.normalizeCapabilityState(
    await dataSourceWrites.test(targetConfig.dataSourceId, input.dataSourceOwnerPrincipal, pipeline.tenantId),
  )
  if (targetCapabilityState.success !== true) {
    throw new ExternalWriteDryRunError(422, 'C6_WRITE_TARGET_TEST_FAILED', 'C6 write target test did not pass')
  }
  profile.assertSafeCapabilityState(targetCapabilityState)
  if (!input.sourceAdapter || typeof input.sourceAdapter.read !== 'function') {
    throw new ExternalWriteDryRunError(501, 'C6_WRITE_SOURCE_ADAPTER_UNAVAILABLE', 'source adapter read is required')
  }
  const maxRows = positiveInteger(input.maxRows, 'maxRows', DEFAULT_MAX_ROWS)
  const sourceRead = await readSourceRows({
    sourceAdapter: input.sourceAdapter,
    object: pipeline.sourceObject,
    maxRows,
    filters: sourceFilters,
    fieldMappings: input.sourceSystem?.kind === 'metasheet:staging' ? pipeline.fieldMappings : undefined,
  })
  const counts = {
    sourceRows: sourceRead.records.length,
    planned: 0,
    ...statusCounts(),
  }
  const rowErrorTypes = []
  const rowFingerprints = []
  const planRows = []
  const policy = plannerWritePolicy(targetConfig, configuredAcceptancePolicy)
  if (targetConfig.kind === 'metasheet:multitable') dataSourceWrites.beginLookupPage?.(policy)

  // D2 round 2 (F3): the writable fields that name a machine write-back column of a stock-prep target (only the
  // multitable write-source answers, from what its `test()` resolved above) stay OUT of the value diff: the generic
  // writer strips them anyway, so a difference there alone would plan an update that writes nothing — every run
  // (churn, a version bump each apply). Every other target answers nothing and the diff is byte-identical.
  const diffFields = await valueDiffFields(dataSourceWrites, targetConfig)
  // T-77 review P2 (incremental round): a planned add or update whose payload the write-source would reduce to its key
  // — after stripping the human-owned (manually kept) columns AND the machine write-back columns — is not written by
  // the apply (insertRows / updateRows report it as machineColumnsOnlySkipped). The preview asks the write-source
  // itself (`previewWriteSkip`: the very projection the write applies, not a second copy here), so it counts such a
  // row as a skip, never as an add or update, and the confirmation token is minted on the counts the apply reports.
  // Asked only when some writable field is a machine column (only a stock-prep multitable target); every other
  // target makes no call and is byte-identical.
  const asksWriteSkip = typeof dataSourceWrites.previewWriteSkip === 'function' &&
    targetConfig.writableFields.some((field) => !diffFields.includes(field))
  const seenTargetKeyIdentities = new Set()
  for (const sourceRecord of sourceRead.records) {
    const transformed = transformRecord(sourceRecord, pipeline.fieldMappings || [])
    if (!transformed.ok) {
      counts.failed += 1
      rowErrorTypes.push('transform_failed')
      rowFingerprints.push({ status: 'failed', reason: 'transform_failed', source: hashJson(sourceRecord) })
      continue
    }
    const validation = validateRecord(transformed.value, pipeline.fieldMappings || [])
    if (!validation.ok) {
      counts.failed += 1
      rowErrorTypes.push('validation_failed')
      rowFingerprints.push({ status: 'failed', reason: 'validation_failed', source: hashJson(sourceRecord) })
      continue
    }
    const { key, missing } = keyFromRecord(transformed.value, targetConfig.keyFields)
    if (missing.length > 0) {
      counts.held += 1
      rowErrorTypes.push('missing_key')
      rowFingerprints.push({ status: 'held', reason: 'missing_key', fields: missing, source: hashJson(sourceRecord) })
      continue
    }

    const keyFingerprint = targetKeyIdentity(targetConfig, key)
    if (seenTargetKeyIdentities.has(keyFingerprint)) {
      counts.held += 1
      counts.planned += 1
      rowErrorTypes.push('duplicate_target_key')
      planRows.push({
        decision: 'held',
        key,
        keyFingerprint,
        row: writeRowFromRecord(transformed.value, targetConfig),
      })
      rowFingerprints.push({
        status: 'held',
        reason: 'duplicate_target_key',
        key: keyFingerprint,
      })
      continue
    }
    seenTargetKeyIdentities.add(keyFingerprint)

    const lookup = await dataSourceWrites.lookupByKey(
      targetConfig.dataSourceId,
      targetConfig.object,
      key,
      policy,
      input.dataSourceOwnerPrincipal,
      input.pipeline.tenantId,
    )
    const existingRows = Array.isArray(lookup && lookup.data) ? lookup.data : []
    const writeRow = writeRowFromRecord(transformed.value, targetConfig)
    let decision = classifyExisting({
      existingRows,
      targetRecord: transformed.value,
      writableFields: diffFields,
    })
    let machineOnly = false
    if (asksWriteSkip && (decision === 'add' || decision === 'update')) {
      let skipReason
      try {
        skipReason = await dataSourceWrites.previewWriteSkip(targetConfig.dataSourceId, targetConfig.object, writeRow, policy)
      } catch (error) {
        throw previewWriteRefusal(error)
      }
      if (skipReason === 'machine_writeback_columns_only') {
        decision = 'skip'
        machineOnly = true
      }
    }
    counts[decision] += 1
    counts.planned += 1
    if (decision === 'held') rowErrorTypes.push('ambiguous_target_key')
    planRows.push({
      decision,
      key,
      keyFingerprint,
      row: writeRow,
    })
    rowFingerprints.push({
      status: decision,
      ...(machineOnly ? { reason: 'machine_writeback_columns_only' } : {}),
      key: keyFingerprint,
      target: hashJson({
        key,
        data: writableDataFromRecord(transformed.value, targetConfig.writableFields),
      }),
      lookup: hashJson({ count: existingRows.length }),
    })
  }

  if (sourceRead.truncated) {
    rowErrorTypes.push('source_read_truncated')
  }
  const acceptancePolicy = evaluateExternalWriteAcceptancePolicy(configuredAcceptancePolicy, counts, sourceRead)
  if (acceptancePolicy && acceptancePolicy.ready !== true) {
    rowErrorTypes.push('acceptance_policy_mismatch')
  }
  // E4 DRY-RUN DISPOSITION (HG v1.2 §10.2, frozen ruling): the dry-run STAYS for K3 targets. It reads
  // the source, classifies rows, and produces counts, fingerprints and a revision — none of which
  // is an external write, and K3 READ is explicitly out of the ban. What it may NOT do is hand
  // back an apply authorisation. `canApply` is forced false, so no dry-run token is minted (see
  // dryRunExternalWrite), the status reads `not_applyable`, and the evidence carries the fixed,
  // values-free marker below. A plan that said "ready" for a target whose apply is permanently
  // refused would be a lie a human is asked to approve — which is precisely the failure mode the
  // approval gate exists to prevent.
  const k3ApplyPermanentlyRefused = isK3ExternalWriteTargetKind(targetConfig.kind)
  const canApply = k3ApplyPermanentlyRefused === false &&
    sourceRead.complete === true &&
    counts.failed === 0 &&
    counts.held === 0 &&
    (!acceptancePolicy || acceptancePolicy.ready === true)
  if (canApply) {
    assertTestFailureInjectionPlanReady(testFailureInjection, planRows)
  }
  const revision = buildRevision({
    pipeline,
    sourceKind: input.sourceSystem && input.sourceSystem.kind,
    sourceFilters,
    targetConfig,
    targetCapabilityState,
    acceptancePolicy,
    testFailureInjection,
    dryRunUser: input.dryRunUser,
    dataSourceOwnerPrincipal: input.dataSourceOwnerPrincipal,
    rowFingerprints,
    counts,
    completeSourceRead: sourceRead.complete === true,
  })
  return {
    pipeline,
    targetConfig,
    dataSourceWrites,
    targetCapabilityState,
    sourceKind: input.sourceSystem && input.sourceSystem.kind,
    sourceFilters,
    sourceRead,
    counts,
    rowErrorTypes,
    rowFingerprints,
    planRows,
    policy,
    canApply,
    k3ApplyPermanentlyRefused,
    revision,
    acceptancePolicy,
    testFailureInjection,
    maxRows,
  }
}

async function dryRunExternalWrite(input = {}) {
  const plan = await computeExternalWritePlan(input)
  let dryRunToken = null
  if (plan.canApply) {
    dryRunToken = await createDryRunToken(input.tokenStore, {
      pipelineId: plan.pipeline.id,
      tenantId: plan.pipeline.tenantId,
      workspaceId: plan.pipeline.workspaceId || null,
      dryRunUser: input.dryRunUser,
      dataSourceOwnerPrincipal: input.dataSourceOwnerPrincipal,
      revision: plan.revision,
      counts: cloneJson(plan.counts),
      maxRows: plan.maxRows,
    })
  }
  return {
    pipelineId: plan.pipeline.id,
    status: plan.canApply ? 'ready' : 'not_applyable',
    canApply: plan.canApply,
    // Surfaced at the TOP level as well as inside evidence: a workbench that renders only the
    // headline fields must still be told that this plan can never be applied.
    ...(plan.k3ApplyPermanentlyRefused ? { externalWriteApply: { ...K3_EXTERNAL_WRITE_APPLY_MARKER } } : {}),
    dryRunToken,
    revision: plan.revision,
    counts: plan.counts,
    evidence: publicEvidence({
      pipeline: plan.pipeline,
      targetConfig: plan.targetConfig,
      sourceKind: plan.sourceKind,
      counts: plan.counts,
      revision: plan.revision,
      canApply: plan.canApply,
      sourceRead: plan.sourceRead,
      rowErrorTypes: plan.rowErrorTypes,
      dryRunToken,
      testFailureInjection: plan.testFailureInjection,
      acceptancePolicy: plan.acceptancePolicy,
    }),
  }
}

function applyStatus(counts) {
  if (counts.failed === 0) return 'succeeded'
  if (counts.add > 0 || counts.update > 0 || counts.skip > 0) return 'partial'
  return 'failed'
}

function syntheticRunId(pipeline, revision) {
  return `c6-external-write:${pipeline.id}:${revision}`
}

function provenanceEvent({ pipeline, revision, runId, row, eventType, targetKind = TARGET_KIND, attrs = {} }) {
  return {
    runId: runId || syntheticRunId(pipeline, revision),
    rowId: row && row.keyFingerprint ? row.keyFingerprint : hashJson({ pipelineId: pipeline.id, eventType, attrs }),
    eventType,
    at: new Date().toISOString(),
    attrs: {
      targetKind,
      dryRunRevision: revision,
      ...attrs,
    },
  }
}

function deadLetterForRowFailure({ pipeline, revision, runId, rowError }) {
  return {
    tenantId: pipeline.tenantId,
    workspaceId: pipeline.workspaceId || null,
    runId: runId || syntheticRunId(pipeline, revision),
    pipelineId: pipeline.id,
    idempotencyKey: rowError.keyFingerprint,
    sourcePayload: {
      c6ExternalWrite: true,
      keyFingerprint: rowError.keyFingerprint,
      decision: rowError.decision,
    },
    transformedPayload: null,
    errorCode: rowError.errorCode || 'WRITE_FAILED',
    errorMessage: rowError.errorCode || 'WRITE_FAILED',
    status: 'open',
  }
}

async function persistDeadLetters({ deadLetterStore, pipeline, revision, runId, rowErrors }) {
  if (!deadLetterStore || typeof deadLetterStore.createDeadLetter !== 'function') return []
  const persisted = []
  for (const rowError of rowErrors) {
    persisted.push(await deadLetterStore.createDeadLetter(deadLetterForRowFailure({
      pipeline,
      revision,
      runId,
      rowError,
    })))
  }
  return persisted
}

async function preflightStrictAddOnlyLookups(plan, input = {}) {
  const addRows = (plan.planRows || []).filter((row) => row && row.decision === 'add')
  const reasons = []
  for (const row of addRows) {
    let lookup
    try {
      lookup = await plan.dataSourceWrites.lookupByKey(
        plan.targetConfig.dataSourceId,
        plan.targetConfig.object,
        row.key,
        plan.policy,
        input.dataSourceOwnerPrincipal,
        input.pipeline.tenantId,
      )
    } catch (_error) {
      reasons.push('lookup_error')
      continue
    }
    if (!lookup || !Array.isArray(lookup.data)) {
      reasons.push('lookup_error')
      continue
    }
    const existingRows = lookup.data
    if (existingRows.length === 1) reasons.push('target_exists')
    else if (existingRows.length > 1) reasons.push('ambiguous_target_key')
  }
  if (reasons.length === 0) return
  throw new ExternalWriteDryRunError(
    409,
    'C6_WRITE_STRICT_ADD_PREFLIGHT_FAILED',
    'strict add-only preflight refused the batch',
    { reason: reasons[0] },
  )
}

async function applyExternalWrite(input = {}) {
  // ===== E4 LAYER 2 of FOUR — independent of layer 1 (HG v1.2 §10.2.2) ===================
  // FIRST statement of the function, ahead of the apply-user check, ahead of
  // `validatePlannerInput`, and — the property that matters — ahead of `consumeDryRunToken`.
  // The single-use dry-run token is spent by that call; refusing before it means a K3 apply
  // attempt cannot burn a token it was never entitled to spend.
  //
  // TWO independent identities carry K3 today and BOTH are checked: `targetSystem.kind` (the
  // loaded external system — the K3 route substitutes `{...targetSystem, config: flatConfig}`,
  // which preserves the top-level kind) and `targetWriteProfile.kind` (the server-resolved
  // per-kind safety policy; trusted wiring, never request-sourced, so reading it widens nothing).
  // A bypass would have to launder K3 out of both at once. `targetSystem.config` is passed as a
  // third candidate for shape robustness only — the K3 flat config carries no `kind` field today,
  // so it is defence against a future derive that starts emitting one, not a live gate. Stated
  // exactly, because a comment claiming three live checks where two exist is how a fence rots.
  assertK3ExternalWriteRefused(
    (status, code, message, details) => new ExternalWriteDryRunError(status, code, message, details),
    input.targetSystem,
    input.targetSystem && input.targetSystem.config,
    input.targetWriteProfile,
  )
  // ===================================================================================
  const applyUser = optionalString(input.applyUser)
  if (!applyUser) {
    throw new ExternalWriteDryRunError(401, 'C6_WRITE_APPLY_USER_REQUIRED', 'authenticated apply user is required')
  }
  const pipeline = validatePlannerInput({
    ...input,
    dryRunUser: applyUser,
  }, 'apply')
  const tokenRecord = await consumeDryRunToken(input.tokenStore, input.dryRunToken, {
    pipelineId: pipeline.id,
    tenantId: pipeline.tenantId,
    workspaceId: pipeline.workspaceId || null,
    dryRunUser: applyUser,
    dataSourceOwnerPrincipal: input.dataSourceOwnerPrincipal,
  })
  const plan = await computeExternalWritePlan({
    ...input,
    dryRunUser: tokenRecord.dryRunUser,
    maxRows: tokenRecord.maxRows || input.maxRows,
    phase: 'apply',
  })
  if (tokenRecord.revision !== plan.revision) {
    throw new ExternalWriteDryRunError(409, 'C6_WRITE_DRY_RUN_TOKEN_MISMATCH', 'dryRunToken does not match the current dry-run revision')
  }
  if (!plan.canApply) {
    throw new ExternalWriteDryRunError(409, 'C6_WRITE_DRY_RUN_NOT_APPLYABLE', 'current dry-run is not applyable')
  }
  if (isStrictAddOnlyAcceptance(plan.acceptancePolicy)) {
    // Same strict lookup as planning, for every add row, before ANY insertRows. This is not
    // an atomic K3 insert-only; Save remains upsert and a residual TOCTOU window remains.
    await preflightStrictAddOnlyLookups(plan, input)
  }

  const counts = {
    sourceRows: plan.counts.sourceRows,
    planned: plan.counts.planned,
    add: 0,
    update: 0,
    skip: 0,
    held: 0,
    failed: 0,
    written: 0,
  }
  const rowErrors = []
  const provenanceEvents = []
  const runId = optionalString(input.runId) || syntheticRunId(plan.pipeline, plan.revision)
  const stopOnFirstWriteFailure = isStrictAddOnlyAcceptance(plan.acceptancePolicy)
  let writeOrdinal = 0
  let interrupted
  for (const row of plan.planRows) {
    if (!interrupted && row.decision === 'skip') {
      counts.skip += 1
      provenanceEvents.push(provenanceEvent({
        pipeline: plan.pipeline,
        revision: plan.revision,
        runId,
        targetKind: plan.targetConfig.kind,
        row,
        eventType: 'target_write_succeeded',
        attrs: { decision: 'skip', writePerformed: false },
      }))
      continue
    }
    if (!interrupted && row.decision === 'held') {
      counts.held += 1
      provenanceEvents.push(provenanceEvent({
        pipeline: plan.pipeline,
        revision: plan.revision,
        runId,
        targetKind: plan.targetConfig.kind,
        row,
        eventType: 'target_write_failed',
        attrs: { decision: 'held', errorCode: 'C6_WRITE_ROW_HELD' },
      }))
      continue
    }
    try {
      if (interrupted) throw interrupted
      writeOrdinal += 1
      if (plan.testFailureInjection && plan.testFailureInjection.active === true && writeOrdinal === plan.testFailureInjection.failWriteOrdinal) {
        throw createInjectedRowFailure()
      }
      if (row.decision === 'add') {
        const inserted = await plan.dataSourceWrites.insertRows(
          plan.targetConfig.dataSourceId,
          plan.targetConfig.object,
          [row.row],
          plan.policy,
          input.dataSourceOwnerPrincipal,
          input.pipeline.tenantId,
        )
        // T-77 review P2: the multitable write-source inserted nothing for this row (after the machine write-back
        // columns of a stock-prep target were stripped, only its key was left): a skip, not a write — as for update.
        if (isPlainObject(inserted) && inserted.machineColumnsOnlySkipped === 1 &&
            Array.isArray(inserted.data) && inserted.data.length === 0) {
          counts.skip += 1
          provenanceEvents.push(provenanceEvent({
            pipeline: plan.pipeline,
            revision: plan.revision,
            runId,
            targetKind: plan.targetConfig.kind,
            row,
            eventType: 'target_write_succeeded',
            attrs: { decision: 'skip', writePerformed: false },
          }))
          continue
        }
        counts.add += 1
      } else if (row.decision === 'update') {
        const updated = await plan.dataSourceWrites.updateRows(
          plan.targetConfig.dataSourceId,
          plan.targetConfig.object,
          [row.row],
          plan.policy,
          input.dataSourceOwnerPrincipal,
          input.pipeline.tenantId,
        )
        // D2 round 2 (F3): the multitable write-source sent nothing for this row (its only change was a machine
        // write-back column of a stock-prep target): a skip, not a write.
        if (isPlainObject(updated) && updated.machineColumnsOnlySkipped === 1 && updated.rowCount === 0) {
          counts.skip += 1
          provenanceEvents.push(provenanceEvent({
            pipeline: plan.pipeline,
            revision: plan.revision,
            runId,
            targetKind: plan.targetConfig.kind,
            row,
            eventType: 'target_write_succeeded',
            attrs: { decision: 'skip', writePerformed: false },
          }))
          continue
        }
        counts.update += 1
      } else {
        counts.held += 1
        continue
      }
      counts.written += 1
      provenanceEvents.push(provenanceEvent({
        pipeline: plan.pipeline,
        revision: plan.revision,
        runId,
        targetKind: plan.targetConfig.kind,
        row,
        eventType: 'target_write_succeeded',
        attrs: { decision: row.decision, writePerformed: true },
      }))
    } catch (error) {
      counts.failed += 1
      if (plan.targetConfig.kind === 'metasheet:multitable' && error?.code === 'FORBIDDEN') interrupted = error
      const errorCode = interrupted ? interrupted.code : valuesFreeErrorCode(error)
      rowErrors.push({ decision: row.decision, errorCode, keyFingerprint: row.keyFingerprint })
      provenanceEvents.push(provenanceEvent({
        pipeline: plan.pipeline,
        revision: plan.revision,
        runId,
        targetKind: plan.targetConfig.kind,
        row,
        eventType: 'target_write_failed',
        attrs: { decision: row.decision, errorCode },
      }))
      // The exact-two K3 acceptance window is a supervised, rollback-bound exception.
      // Once one Save fails, attempting its sibling would enlarge the partial-write set
      // and violate the operation's fail-closed cleanup contract. Other C6 profiles retain
      // their established row-isolation semantics and continue processing clean siblings.
      if (stopOnFirstWriteFailure) break
    }
  }
  const status = applyStatus(counts)
  const persistedDeadLetters = await persistDeadLetters({
    deadLetterStore: input.deadLetterStore,
    pipeline: plan.pipeline,
    revision: plan.revision,
    runId,
    rowErrors,
  })
  return {
    pipelineId: plan.pipeline.id,
    status,
    dryRunRevision: plan.revision,
    counts,
    rowErrors: rowErrors.map((entry) => ({
      decision: entry.decision,
      errorCode: entry.errorCode,
      keyFingerprint: entry.keyFingerprint,
    })),
    provenanceEvents,
    deadLetters: {
      attempted: rowErrors.length,
      persisted: persistedDeadLetters.length,
    },
    evidence: publicApplyEvidence({
      pipeline: plan.pipeline,
      targetConfig: plan.targetConfig,
      sourceKind: plan.sourceKind,
      status,
      counts,
      revision: plan.revision,
      sourceRead: plan.sourceRead,
      rowErrors,
      provenanceEvents,
      testFailureInjection: plan.testFailureInjection,
      acceptancePolicy: plan.acceptancePolicy,
    }),
  }
}

module.exports = {
  ExternalWriteDryRunError,
  applyExternalWrite,
  dryRunExternalWrite,
  __internals: {
    C6_WRITE_DRY_RUN_TOKEN_PREFIX,
    C6_TEST_INJECTED_ROW_FAILURE,
    K3_TEST_ONLY_EXACT_TWO_ADD_PROFILE,
    TARGET_KIND,
    SQL_WRITE_GATED_PROFILE,
    resolveTargetWriteProfile,
    assertTargetWriteProfile,
    buildRevision,
    computeExternalWritePlan,
    consumeDryRunToken,
    evaluateExternalWriteAcceptancePolicy,
    isStrictAddOnlyAcceptance,
    normalizeExternalWriteAcceptancePolicy,
    plannerWritePolicy,
    normalizeTargetConfig,
    normalizeTestFailureInjectionConfig,
    normalizeServerBoundSqlEqualityFilters,
    targetKeyIdentity,
    valuesEqual,
    valuesFreeErrorCode,
  },
}

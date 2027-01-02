'use strict'

// ---------------------------------------------------------------------------
// External system registry — plugin-integration-core
//
// Stores PLM/ERP/DB connection metadata in integration_external_systems.
// Credentials are write-only for public reads: callers receive a stable
// fingerprint and a hasCredentials flag, never plaintext.
// ---------------------------------------------------------------------------

const crypto = require('node:crypto')

// Per-process key for the K3 instance-identity digest (see getExternalSystemInstanceDigest).
// Deliberately NOT derived from any persisted secret: the digest is only ever compared between two
// records within one request, so a fresh random key per process gives unlinkability across
// restarts and removes the account set from anything that might leak.
const INSTANCE_DIGEST_KEY = crypto.randomBytes(32)
const { hasUnresolvedRedaction, projectPublicConfig, restoreRedactedConfig } = require('./external-system-config-projection.cjs')
const { REBIND_REQUIRED_CODE, connectionOwner, movesOrigin, unstatedAuthMaterial } = require('./external-system-rebind.cjs')
const { pinLockProtocolIsolation } = require('./external-system-pointer-lock.cjs')
const { assertSheetsOfTenant, configuredSheetIds } = require('./multitable-sheet-org.cjs')

const TABLE = 'integration_external_systems'
const SQL_READONLY_SOURCE_KIND = 'data-source:sql-readonly'
const HTTP_KIND = 'http'
const K3_WISE_WEBAPI_KIND = 'erp:k3-wise-webapi'
const PRIVATE_CONFIG_KEYS_BY_KIND = new Map([
  [SQL_READONLY_SOURCE_KIND, new Set(['lookupProjection'])],
  [K3_WISE_WEBAPI_KIND, new Set(['c6AcceptancePolicy'])],
])
const VALID_ROLES = new Set(['source', 'target', 'bidirectional'])
const VALID_STATUSES = new Set(['active', 'inactive', 'error'])
// Config keys the REGISTRY owns and a payload may never assert. `dataSourceOwnerId` is stamped
// server-side after the binder validates config.dataSourceId (P2-A); since the update path now
// MERGES a payload over the stored config, an accepted client value would overwrite the stored
// stamp and re-attribute somebody else's pin. Stripped at the single normalize choke point.
// `connectionOwnerId` is the same for an `http` system, whose credentials live here (see connectionOwner).
const SERVER_OWNED_CONFIG_KEYS = new Set(['dataSourceOwnerId', 'connectionOwnerId'])
// The binding side's PARTICIPATION in the data-source delete lock protocol (#5784 ②, PR-B) is the
// foreign key on `connection_id`, not a SELECT of this module's own: `lib/db.cjs` is scoped to
// `integration_*` tables and must not be widened to reach `data_sources`. Since core-backend
// migration zzzz20260920120000 that key references `data_sources(live_id)`, a STORED generated
// column that is NULL once the source is soft-deleted. So an INSERT/UPDATE that names a deleted
// source — or one whose delete committed while this write waited on its row lock — is refused by
// PostgreSQL with SQLSTATE 23503 on THIS constraint. That refusal is a client-visible conflict, not
// a server fault; `translateConnectionFkViolation` turns it into a stable 409 code.
const LIVE_CONNECTION_FK = 'fk_integration_external_systems_live_connection_id'
// The constraint the same column carried before that migration (-> data_sources(id)). Read the
// same way so a not-yet-migrated schema reports a hard-deleted source identically.
const LEGACY_CONNECTION_FK = 'fk_integration_external_systems_connection_id'
const CONNECTION_NOT_LIVE_CODE = 'EXTERNAL_SYSTEM_CONNECTION_NOT_LIVE'
// CREATE-ONLY WRITES. An upsert without an id addresses its row by NAME, which is what the seed,
// replay and K3 preset callers rely on to be re-runnable. For a "new connection" form the same rule is
// destructive: a name collision re-points a system that approved reads already reference by id. A
// caller that means "new" says `createOnly: true`; a taken name is then a 409 and nothing is written.
// The unique index below (migration 057) is the authority under concurrency, the lookup is the
// ordinary answer. `23505` on any OTHER constraint is not a name conflict and passes through.
const NAME_CONFLICT_CODE = 'EXTERNAL_SYSTEM_NAME_CONFLICT'
const SCOPE_NAME_UNIQUE_INDEX = 'uniq_integration_external_systems_scope_name'
// A canonical SQL binding keeps the connection it was created with, like `kind` and `role`: approved
// reads reference the system id, so moving the connection would re-point them with no new approval.
// Rows still carrying the cutover's rollback marker keep their documented one-time re-point, which
// retires the marker; from then on this rule holds for them too.
const CONNECTION_IMMUTABLE_CODE = 'EXTERNAL_SYSTEM_CONNECTION_IMMUTABLE'
const CHANGED_MEANWHILE_CODE = 'EXTERNAL_SYSTEM_CHANGED_MEANWHILE'
const CONFIG_REDACTED_CODE = 'EXTERNAL_SYSTEM_CONFIG_REDACTED'

// SECOND-ORDER POINTERS AT THIS TABLE (the delete guard's blind spot until now).
//
// `countPipelineReferences` below counts `integration_pipelines` and nothing else, so a system that
// nothing pipelines at but that a stock-prep SOURCE BINDING (079), a read-source CONFIG (062) or a
// sealed-export stock-prep BINDING (073) points at was deletable. All three store the external-system
// id as a plain TEXT reference and DELIBERATELY carry no foreign key (079's own header says so at
// `migrations/079_create_integration_stock_prep_source_binding.sql:16-23`), so the database will not
// refuse the delete either — the row just goes dangling, and the read path only discovers it at the
// next request (`TABLE_ACTION_SOURCE_INVALID` for 079, `SEALED_EXPORT_BINDING_UNQUALIFIED` for 073 —
// `lib/sealed-export/stock-preparation-runtime-store.cjs:113-125`).
//
// That dangle is also what opens the SECOND-ORDER hole on the data source underneath: the external
// system is what `DataSourceManager.countExternalSystemReferences` counts when a data source is
// deleted, so once the system is gone the data source it named counts zero references and is itself
// deletable — while 079/062/073 still point (now at nothing) and an operator still believes the
// binding is live. Counting these three tables here closes the first link of that chain.
//
// WHICH TABLES ARE COUNTED, AND WHICH SAME-SHAPED ONE IS NOT. The scope of this guard is a claim that
// can be falsified with one grep, so it is written down instead of implied: the persisted pointers at
// `integration_external_systems.id` in `packages/core-backend/migrations/` are 057 (a real FK, the
// database refuses that delete by itself), 079, 062, 073 — all counted below — and 064
// `integration_write_target_configs.system_id` / `sandbox_system_id`, which is NOT counted because its
// store is dormant: `createWriteTargetConfigStore` is defined at `lib/write-target-config-store.cjs:134`
// and exported at `:356`, and nothing outside `__tests__/` instantiates it, so production carries no
// rows. Wiring that store is what must also add its count here.
//
// COUNTING IS NOT ENOUGH ON ITS OWN. The counts above were, until the lock protocol, two autocommit
// statements away from the DELETE: a pointer committed in between left a dangling reference and no
// foreign key refused it. `deleteExternalSystem` now takes `SELECT ... FOR UPDATE` on the system row
// as the FIRST statement of ONE transaction and counts under that lock; every pointer-writing path
// takes `FOR KEY SHARE` on the same row inside ITS transaction before writing
// (`lib/external-system-pointer-lock.cjs` is the writer half and holds the protocol's full account;
// 073's writer is the registered exception, see the design doc). A guard that counts without the
// lock is the hole, not the fix.
const STOCK_PREP_SOURCE_BINDING_TABLE = 'integration_stock_prep_source_binding'
const READ_SOURCE_CONFIG_TABLE = 'integration_read_source_configs'
const SEALED_EXPORT_STOCK_PREP_BINDING_TABLE = 'integration_sealed_export_stock_prep_bindings'
// 062's lifecycle is draft -> approved -> retired, or draft -> retired (`lib/read-source-config-store.cjs:24-29`).
// `retired` is the terminal, deliberately non-consumable state: a retired version can never go back
// to approved, so it is history, not a live pointer, and must NOT keep a system undeletable forever.
//
// THE ORDER OF THIS ARRAY IS LOAD-BEARING (#6076 fourth-round final review). The delete side counts
// 062 once per status, in THIS order, as two statements on its transaction (each one a fresh READ
// COMMITTED snapshot), and `approve` (draft -> approved) takes NO lock on the system row
// (`read-source-config-store.cjs` transition: it keeps a live pointer live, it mints none). So an
// approve CAN commit between the two counts. Counting in lifecycle order — draft, THEN approved —
// is what makes that harmless: a status only moves forward, and no new 062 row can appear while the
// delete holds FOR UPDATE (the mint takes KEY SHARE; the registered reuse path writes no row). A row
// that is live when the approved-count runs is either approved then (that count sees it) or still
// draft — and then it was draft at the draft-count too (that count saw it). The most an approve in
// between does is get the same row counted twice, which only refuses. REVERSED (approved, then
// draft) the approve slips past BOTH counts — the approved-count runs while the row is still draft,
// the draft-count after it became approved, the total is zero — and the DELETE commits under an
// approved pointer: a dangle (real PostgreSQL 16.10 and the in-memory suite: mutant M-ORDER against
// P-062-APPROVE-BETWEEN / L-12).
// The counts are also issued SERIALLY (`countDependentBindingReferences` awaits each before sending
// the next), so this order never rests on how a driver queues concurrent queries on one connection.
// Adding a status here, or a transition that moves a 062 row BACKWARDS in this list, reopens it.
const LIVE_READ_SOURCE_CONFIG_STATUSES = Object.freeze(['draft', 'approved'])
// 073's status vocabulary is ACTIVE / RETIRED (`migrations/073_..._runtime_authority.sql:32`), and the
// reader qualifies a binding ONLY while it is ACTIVE and unexpired
// (`lib/sealed-export/stock-preparation-runtime-store.cjs:113-125`, status at `:120`). RETIRED is therefore read the
// same way as 062's `retired`: terminal history, not a live pointer. Expiry is deliberately NOT part
// of this filter — an expired ACTIVE row is still a row an operator can re-provision against, and a
// time-dependent delete guard would go green on its own between two identical requests.
const LIVE_SEALED_EXPORT_BINDING_STATUS = 'ACTIVE'
// undefined_table. Judged by SQLSTATE, never by message prose: the 222 server runs a zh_CN locale
// where the English "relation ... does not exist" text never appears (same posture as
// `translateConnectionFkViolation` below and `DataSourceManager.ts:20`).
const UNDEFINED_TABLE_SQLSTATE = '42P01'

class ExternalSystemValidationError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'ExternalSystemValidationError'
    this.details = details
    if (typeof details.code === 'string' && details.code.trim()) this.code = details.code.trim()
  }
}

class ExternalSystemNotFoundError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'ExternalSystemNotFoundError'
    this.details = details
  }
}

class ExternalSystemConflictError extends Error {
  constructor(message, details = {}) {
    super(message)
    this.name = 'ExternalSystemConflictError'
    this.details = details
    // Same opt-in as ExternalSystemValidationError above: `inferErrorCode` (lib/http-routes.cjs)
    // prefers `error.code` over `error.name`, so a conflict that needs a STABLE wire code can ask
    // for one. Callers that pass no `details.code` keep emitting `ExternalSystemConflictError`
    // verbatim, exactly as before.
    if (typeof details.code === 'string' && details.code.trim()) this.code = details.code.trim()
  }
}

/**
 * Map the connection foreign key's refusal to a typed conflict; return every other error as-is.
 * Judged by SQLSTATE first — `23503` is stable across server locales, whereas the English
 * "violates foreign key constraint" prose never appears on a zh_CN server — and by the constraint
 * name second (pg reports it as `error.constraint`; a driver that omits it is accepted, because
 * no other foreign key exists on this table's writes). Values-free: the constraint name is the
 * only detail carried, never the connection id or the row.
 */
function translateConnectionFkViolation(error) {
  if (!error || typeof error !== 'object' || error.code !== '23503') return error
  const constraint = typeof error.constraint === 'string' ? error.constraint : ''
  if (constraint && constraint !== LIVE_CONNECTION_FK && constraint !== LEGACY_CONNECTION_FK) return error
  return new ExternalSystemConflictError(
    'the selected connection is not live: the data source it names has been deleted (or its delete committed while this write waited); pick a live connection',
    { field: 'connectionId', code: CONNECTION_NOT_LIVE_CODE, constraint: constraint || null },
  )
}

function nameConflict() {
  return new ExternalSystemConflictError(
    'an external system with this name already exists in this scope',
    { field: 'name', code: NAME_CONFLICT_CODE },
  )
}

function translateNameUniqueViolation(error) {
  return error && error.code === '23505' && error.constraint === SCOPE_NAME_UNIQUE_INDEX ? nameConflict() : error
}

/** Exact boolean only: a truthy string must not silently fall back to update-by-name. */
function isCreateOnly(input) {
  if (input.createOnly === undefined || input.createOnly === false) return false
  if (input.createOnly !== true) {
    throw new ExternalSystemValidationError('createOnly must be a boolean', { field: 'createOnly' })
  }
  if (input.id !== undefined && input.id !== null && input.id !== '') {
    throw new ExternalSystemValidationError('createOnly cannot be combined with id', { field: 'id' })
  }
  return true
}

function requiredString(value, field) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new ExternalSystemValidationError(`${field} is required`, { field })
  }
  return value.trim()
}

function optionalString(value, field) {
  if (value === undefined || value === null || value === '') return null
  if (typeof value !== 'string') {
    throw new ExternalSystemValidationError(`${field} must be a string`, { field })
  }
  return value.trim() || null
}

function jsonObject(value, field, fallback = {}) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'object' || Array.isArray(value)) {
    throw new ExternalSystemValidationError(`${field} must be an object`, { field })
  }
  return { ...value }
}

function stripServerOwnedConfigKeys(config) {
  if (!isPlainObject(config)) return config
  let cleaned = null
  for (const key of SERVER_OWNED_CONFIG_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(config, key)) continue
    if (!cleaned) cleaned = { ...config }
    delete cleaned[key]
  }
  return cleaned || config
}

function normalizeWorkspaceId(value) {
  const normalized = optionalString(value, 'workspaceId')
  return normalized === '' ? null : normalized
}

function normalizeExternalSystemInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new ExternalSystemValidationError('input must be an object')
  }

  const role = input.role === undefined ? 'source' : requiredString(input.role, 'role')
  if (!VALID_ROLES.has(role)) {
    throw new ExternalSystemValidationError(`role must be one of ${Array.from(VALID_ROLES).join(', ')}`, { field: 'role' })
  }

  const status = input.status === undefined ? 'inactive' : requiredString(input.status, 'status')
  if (!VALID_STATUSES.has(status)) {
    throw new ExternalSystemValidationError(`status must be one of ${Array.from(VALID_STATUSES).join(', ')}`, { field: 'status' })
  }

  return {
    id: optionalString(input.id, 'id'),
    // Preserve omission for PATCH semantics. `null` is distinct: canonical SQL bindings may not
    // be cleared through the API, while a legacy pre-cutover row can remain null when the field is
    // omitted during an unrelated update.
    connectionId: input.connectionId === undefined
      ? undefined
      : optionalString(input.connectionId, 'connectionId'),
    tenantId: requiredString(input.tenantId, 'tenantId'),
    workspaceId: normalizeWorkspaceId(input.workspaceId),
    projectId: optionalString(input.projectId, 'projectId'),
    name: requiredString(input.name, 'name'),
    kind: requiredString(input.kind, 'kind'),
    role,
    config: stripServerOwnedConfigKeys(jsonObject(input.config, 'config')),
    credentials: input.credentials,
    capabilities: jsonObject(input.capabilities, 'capabilities'),
    status,
    lastTestedAt: input.lastTestedAt ?? null,
    lastError: optionalString(input.lastError, 'lastError'),
  }
}

function scopeWhere({ tenantId, workspaceId }) {
  return {
    tenant_id: tenantId,
    workspace_id: workspaceId ?? null,
  }
}

// Mirrors `lib/db.cjs`'s own `select()` defaults/clamp (`limit = 1000`, `Math.min(limit, 10000)`,
// `offset >= 0`). Duplicated here for ONE reason: the non-null-hint list runs TWO scoped queries and
// has to paginate their MERGE in memory, which is only equivalent to the single-query behaviour if
// this layer windows each branch with the same numbers the DB layer would have applied anyway.
const DB_SELECT_DEFAULT_LIMIT = 1000
const DB_SELECT_MAX_LIMIT = 10000

function normalizeListLimit(limit) {
  return Number.isInteger(limit) && limit > 0 ? Math.min(limit, DB_SELECT_MAX_LIMIT) : DB_SELECT_DEFAULT_LIMIT
}

function normalizeListOffset(offset) {
  return Number.isInteger(offset) && offset >= 0 ? offset : 0
}

function toRowArray(result) {
  if (Array.isArray(result)) return result
  return Array.isArray(result?.rows) ? result.rows : []
}

// `created_at DESC`, the order the single-scope query already asks the DB for, re-applied to the
// merge of two scoped queries. Rows arrive as `Date` (pg) or ISO strings (tests/other drivers), so
// both are reduced to a number; anything unparseable sorts oldest rather than throwing.
function createdAtSortKey(row) {
  const raw = row ? row.created_at : null
  if (raw instanceof Date) return raw.getTime()
  if (typeof raw === 'number') return raw
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw)
    return Number.isNaN(parsed) ? 0 : parsed
  }
  return 0
}

function rowToPublicExternalSystem(row, credentialFingerprint = null) {
  if (!row) return null
  const sanitizedConfig = projectPublicConfig(row.config ?? {})
  const publicConfig = sanitizedConfig && typeof sanitizedConfig === 'object' && !Array.isArray(sanitizedConfig)
    ? { ...sanitizedConfig }
    : {}
  for (const key of PRIVATE_CONFIG_KEYS_BY_KIND.get(row.kind) || []) delete publicConfig[key]
  return {
    id: row.id,
    connectionId: row.connection_id ?? null,
    tenantId: row.tenant_id,
    workspaceId: row.workspace_id ?? null,
    projectId: row.project_id ?? null,
    name: row.name,
    kind: row.kind,
    role: row.role,
    // Trusted-admin adapter configuration (SQL lookup identifiers and the K3 C6 acceptance policy)
    // stays available only through getExternalSystemForAdapter(); public create/get/list responses
    // omit each private subtree rather than redacting individual values or exposing its shape.
    config: publicConfig,
    capabilities: row.capabilities ?? {},
    status: row.status,
    lastTestedAt: row.last_tested_at ?? null,
    lastError: row.last_error ?? null,
    hasCredentials: typeof row.credentials_encrypted === 'string' && row.credentials_encrypted.length > 0,
    credentialFormat: detectCredentialFormat(row.credentials_encrypted),
    credentialFingerprint,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  }
}

function rowToAdapterExternalSystem(row, credentials = undefined) {
  if (!row) return null
  const system = {
    id: row.id,
    connectionId: row.connection_id ?? null,
    // Server-owned cutover evidence. It is adapter-policy input only and is intentionally omitted
    // from public create/get/list responses.
    legacyConnectionFallbackEligible: row.legacy_connection_fallback_eligible === true,
    tenantId: row.tenant_id,
    workspaceId: row.workspace_id ?? null,
    projectId: row.project_id ?? null,
    name: row.name,
    kind: row.kind,
    role: row.role,
    config: row.config ?? {},
    capabilities: row.capabilities ?? {},
    status: row.status,
    lastTestedAt: row.last_tested_at ?? null,
    lastError: row.last_error ?? null,
    createdAt: row.created_at ?? null,
    updatedAt: row.updated_at ?? null,
  }
  if (credentials !== undefined) {
    system.credentials = credentials
  }
  return system
}

function detectCredentialFormat(ciphertext) {
  if (typeof ciphertext !== 'string' || ciphertext.length === 0) return null
  if (ciphertext.startsWith('enc:')) return 'enc'
  if (ciphertext.startsWith('v1:')) return 'v1'
  return null
}

async function fingerprintCredential(credentialStore, ciphertext) {
  if (!ciphertext) return null
  return credentialStore.fingerprint(ciphertext)
}

async function publicRow(credentialStore, row) {
  if (!row) return null
  return rowToPublicExternalSystem(row, await fingerprintCredential(credentialStore, row.credentials_encrypted))
}

async function parseAdapterCredentials(credentialStore, ciphertext) {
  if (typeof ciphertext !== 'string' || ciphertext.length === 0) return undefined
  const plaintext = await credentialStore.decrypt(ciphertext)
  if (typeof plaintext !== 'string') return plaintext
  try {
    const parsed = JSON.parse(plaintext)
    return isPlainObject(parsed) ? parsed : plaintext
  } catch {
    return plaintext
  }
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function hasPrivateConfigMutation(kind, config) {
  if (!isPlainObject(config)) return false
  const normalizedKind = typeof kind === 'string' ? kind.trim() : kind
  const privateKeys = PRIVATE_CONFIG_KEYS_BY_KIND.get(normalizedKind)
  if (!privateKeys) return false
  return Array.from(privateKeys).some((key) => Object.prototype.hasOwnProperty.call(config, key))
}

// PATCH semantics for `config` on update — the fix for the bridge lossy save.
//
// This used to be `preservePrivateConfigOnPublicUpdate`, which re-attached only the per-kind
// PRIVATE keys (lookupProjection / c6AcceptancePolicy) and let every other absent key be dropped
// by a wholesale replace. That was silently destructive for the data-source bridge kinds, whose
// edit form rebuilds `config` from the two picker fields it owns: saving a rename erased
// `config.schema` (the connection's default SQL schema — the readonly source adapter reads it for
// listObjects and to qualify a bare object name), and an API caller that did not re-send the
// pointer erased `config.dataSourceId` together with its server stamp.
//
// The rule is now uniform for every key and every kind: an ABSENT key is inherited from the stored
// config, a PRESENT key replaces it. The private-key convention is unchanged, it is just no longer
// special — an explicit `{ key: null }` still clears one, and that stays the ONLY way any config
// key gets cleared through this path. Omission can no longer destroy anything.
//
// Top level only, deliberately. A nested value is replaced whole, so an admin narrowing
// `lookupProjection` or `objects.material.schema` gets exactly the object they sent instead of a
// union with stale sub-keys that no editor could ever remove.
function patchConfig(existingConfig, nextConfig) {
  if (!isPlainObject(existingConfig) || !isPlainObject(nextConfig)) return nextConfig
  return { ...existingConfig, ...nextConfig }
}

function withConnectionOwner(config, storedConfig, input) {
  const { connectionOwnerId: _previous, ...rest } = config || {}
  const owner = connectionOwner({
    storedConfig,
    nextConfig: rest,
    credentialsSent: input.credentials !== undefined,
    principal: input.principal,
  })
  // Untouched when nothing changes, so that an equal config still compares equal as text.
  if (config && owner === config.connectionOwnerId) return config
  return owner === undefined ? rest : { ...rest, connectionOwnerId: owner }
}

async function maybeEncryptCredentials(credentialStore, credentials) {
  if (credentials === undefined) return undefined
  if (credentials === null || credentials === '') return null
  if (typeof credentials === 'string') {
    return credentialStore.encrypt(credentials)
  }
  if (isPlainObject(credentials)) {
    return credentialStore.encrypt(JSON.stringify(credentials))
  }
  throw new ExternalSystemValidationError('credentials must be a string, a plain object, or null', { field: 'credentials' })
}

// `dataSourceBinder` (P2-A referential-integrity fix): the host's data-source facade
// (context.api.dataSources), whose assertReferenceable(dataSourceId, principal) validates that the
// AUTHENTICATED principal owns the referenced core data source. Every upsert that asserts a
// config.dataSourceId binding must pass it; on success the registry stamps
// config.dataSourceOwnerId = principal SERVER-SIDE (client-sent values are discarded), which is what
// the core delete guard counts (DataSourceManager.countExternalSystemReferences — owner-attributed).
// Fail-closed: a dataSourceId-bearing config with no wired binder, no principal, or a refusing
// binder is rejected — a binding nobody could ever read through (the facade authorizes every read
// with the owner principal; a pipeline's runtime principal is its creator) must not be persisted,
// and an unvalidated pin must never be able to deny the source owner their delete.
function createExternalSystemRegistry({
  db,
  credentialStore,
  idGenerator = crypto.randomUUID,
  dataSourceBinder,
  connectionResolver,
  sheetAuthority,
} = {}) {
  if (
    !db ||
    typeof db.selectOne !== 'function' ||
    typeof db.insertOne !== 'function' ||
    typeof db.updateRow !== 'function' ||
    typeof db.select !== 'function' ||
    typeof db.deleteRows !== 'function' ||
    typeof db.countRows !== 'function'
  ) {
    throw new Error('createExternalSystemRegistry: scoped db helper is required')
  }
  if (!credentialStore || typeof credentialStore.encrypt !== 'function' || typeof credentialStore.fingerprint !== 'function') {
    throw new Error('createExternalSystemRegistry: credentialStore is required')
  }

  async function findExisting(input) {
    if (input.id) {
      return db.selectOne(TABLE, {
        ...scopeWhere(input),
        id: input.id,
      })
    }
    return db.selectOne(TABLE, {
      ...scopeWhere(input),
      name: input.name,
    })
  }

  // P2-A bind-time validation + server-side attribution stamp. `config` is the EFFECTIVE new
  // config about to persist (create payload, or the private-key-merged update payload); `rawInput`
  // carries the authenticated principal the route/host attached. Only runs when the caller is
  // ASSERTING a config (an update that preserves the stored config verbatim — e.g. the
  // test-result persist — neither re-validates nor needs a principal).
  async function withValidatedDataSourceBinding(config, rawInput) {
    if (!isPlainObject(config)) return config
    const dataSourceId = typeof config.dataSourceId === 'string' ? config.dataSourceId.trim() : ''
    if (!dataSourceId) {
      // No binding asserted: discard any client-sent attribution stamp — it is
      // server-owned metadata and must never be forgeable.
      if (Object.prototype.hasOwnProperty.call(config, 'dataSourceOwnerId')) {
        const cleaned = { ...config }
        delete cleaned.dataSourceOwnerId
        return cleaned
      }
      return config
    }
    const principal = typeof rawInput.principal === 'string' ? rawInput.principal.trim() : ''
    if (!principal) {
      throw new ExternalSystemValidationError(
        'config.dataSourceId binding requires an authenticated principal',
        { field: 'config.dataSourceId' },
      )
    }
    if (!dataSourceBinder || typeof dataSourceBinder.assertReferenceable !== 'function') {
      // Fail CLOSED: an unvalidated pin could deny the core source's owner their delete.
      throw new ExternalSystemValidationError(
        'config.dataSourceId binding requires the host data-source binder (context.api.dataSources); it is not wired',
        { field: 'config.dataSourceId' },
      )
    }
    try {
      await dataSourceBinder.assertReferenceable(dataSourceId, principal, rawInput.tenantId)
    } catch (err) {
      // The host's refusal of a reference across organizations keeps its own code and status.
      if (err && err.code === 'CROSS_ORG_REFERENCE') throw err
      // Re-raise the facade's uniform wording verbatim (deleted vs not-yours
      // indistinguishable — no existence leak), as a validation error the
      // routes map to a clean 4xx.
      throw new ExternalSystemValidationError(
        err && err.message ? String(err.message) : 'config.dataSourceId is not referenceable by this principal',
        { field: 'config.dataSourceId' },
      )
    }
    // Server-side stamp: the principal was just validated as the source's owner.
    // The core delete guard counts ONLY rows carrying this stamp
    // (DataSourceManager.countExternalSystemReferences — owner-attributed).
    return { ...config, dataSourceOwnerId: principal }
  }

  // A configuration that is stored again keeps its data source only when that is the tenant's, whoever bound it first.
  async function assertKeptSourceOfTenant(config, tenantId) {
    if (!sheetAuthority || !sheetAuthority.requiresOrganization) return
    const dataSourceId = isPlainObject(config) && typeof config.dataSourceId === 'string' ? config.dataSourceId.trim() : ''
    if (!dataSourceId) return
    if (!dataSourceBinder || typeof dataSourceBinder.assertInOrganization !== 'function') {
      throw new ExternalSystemValidationError(
        'config.dataSourceId binding requires the host data-source binder (context.api.dataSources); it is not wired',
        { field: 'config.dataSourceId' },
      )
    }
    await dataSourceBinder.assertInOrganization(dataSourceId, tenantId)
  }

  function assertNoUnresolvedRedaction(nextConfig, storedConfig) {
    if (!hasUnresolvedRedaction(nextConfig, storedConfig)) return
    throw new ExternalSystemValidationError(
      'config contains a hidden credential placeholder; enter the credential again',
      { field: 'config', code: CONFIG_REDACTED_CODE },
    )
  }

  // The effective config for an update that DID supply one: the payload patched over the stored
  // config (see patchConfig), then the P2-A binding rules applied to the result.
  //
  // Binding re-validation keys off the PAYLOAD, not the merged result. A payload that asserts
  // `dataSourceId` is claiming the binding, so it is validated against the authenticated principal
  // and re-stamped exactly as before. A payload that is silent about it inherits the stored pointer
  // and the stored stamp verbatim — the same trust level as an update that omits `config`
  // altogether (which has always preserved the stored binding without re-validating). Anything else
  // would mean a co-worker renaming a colleague's bridge either gets refused or silently steals the
  // attribution the core delete guard counts.
  async function resolveUpdatedConfig(existing, nextConfig, rawInput) {
    // A form that loaded the public projection sends its redacted values back. Those stand for the
    // stored value, never for the marker text itself.
    const merged = patchConfig(existing.config, restoreRedactedConfig(existing.config, nextConfig))
    assertNoUnresolvedRedaction(merged, existing.config)
    if (!isPlainObject(merged)) return merged
    // `nextConfig` is normalized input, so a client-sent dataSourceOwnerId is already gone; what
    // remains here is the stored stamp.
    if (isPlainObject(nextConfig) && Object.prototype.hasOwnProperty.call(nextConfig, 'dataSourceId')) {
      return withValidatedDataSourceBinding(merged, rawInput)
    }
    const inheritedPointer = typeof merged.dataSourceId === 'string' ? merged.dataSourceId.trim() : ''
    if (inheritedPointer) return merged
    // A stored stamp with no pointer left to attribute is not inheritable.
    if (Object.prototype.hasOwnProperty.call(merged, 'dataSourceOwnerId')) {
      const cleaned = { ...merged }
      delete cleaned.dataSourceOwnerId
      return cleaned
    }
    return merged
  }

  // Drops the LEGACY POINTER only. It used to drop the attribution stamp with it, and that was the
  // first of the two reasons the stock-prep pull's read-identity delegation never fired on a
  // canonical binding: every canonical insert/update ran through here, so a row bound by
  // `connection_id` could not carry a `dataSourceOwnerId` even in principle. The stamp is NOT a
  // property of the legacy pointer — it is the answer to "who did the host authorize as this
  // connection's owner at bind time", which a canonical binding proves exactly as strongly (see
  // `resolveCanonicalBindingOwner`). Attribution is re-decided by that function immediately after
  // every call here, so nothing survives from a payload merely because this stopped deleting it.
  function withoutLegacyDataSourcePointer(config) {
    if (!isPlainObject(config)) return config
    const cleaned = { ...config }
    delete cleaned.dataSourceId
    return cleaned
  }

  /**
   * THE SERVER-HELD OWNER OF A CANONICAL (`connection_id`) BINDING.
   *
   * WHY THIS IS AS TRUSTWORTHY AS THE LEGACY STAMP. `withValidatedDataSourceBinding` stamps the
   * legacy pointer's owner only after `dataSourceBinder.assertReferenceable(id, principal)` returns
   * — i.e. after `DataSourceManager.assertAccess` accepted that principal as the source's owner by
   * STRICT EQUALITY. A canonical bind proves the identical fact through the identical choke point:
   * `validateCanonicalConnectionBinding` -> `connectionResolver.resolve` -> the host facade's
   * `resolveConnectionRegistration` -> the same `assertAccess`. So `proven === true` here means the
   * principal WAS the connection's owner a few lines ago, on the host's own authority.
   *
   * WHAT IT WILL NOT DO:
   *   * it never reads an owner out of the payload — `SERVER_OWNED_CONFIG_KEYS` already stripped
   *     `dataSourceOwnerId` at the normalize choke point, and this function only ever writes either
   *     the just-proven principal or the value already in STORAGE;
   *   * an update that does NOT re-assert the connection inherits the stored stamp verbatim, so a
   *     colleague renaming a bridge neither steals nor destroys the attribution;
   *   * with nothing proven and nothing stored it writes NOTHING, leaving the row exactly as it was.
   */
  function resolveCanonicalBindingOwner({ config, storedConfig, principal, proven }) {
    if (!isPlainObject(config)) return config
    const provenOwner = proven && typeof principal === 'string' ? principal.trim() : ''
    if (provenOwner) return { ...config, dataSourceOwnerId: provenOwner }
    const stored = isPlainObject(storedConfig) && typeof storedConfig.dataSourceOwnerId === 'string'
      ? storedConfig.dataSourceOwnerId.trim()
      : ''
    if (stored) return { ...config, dataSourceOwnerId: stored }
    if (Object.prototype.hasOwnProperty.call(config, 'dataSourceOwnerId')) {
      const cleaned = { ...config }
      delete cleaned.dataSourceOwnerId
      return cleaned
    }
    return config
  }

  function requestedConnectionId(normalized, existing) {
    if (normalized.kind !== SQL_READONLY_SOURCE_KIND) {
      if (normalized.connectionId !== undefined && normalized.connectionId !== null) {
        throw new ExternalSystemValidationError(
          'connectionId is only supported for data-source:sql-readonly bindings in this phase',
          { field: 'connectionId' },
        )
      }
      return null
    }

    if (existing) {
      if (normalized.connectionId === undefined) return existing.connection_id ?? null
      if (normalized.connectionId === null) {
        throw new ExternalSystemValidationError(
          'SQL read-only bindings cannot clear their canonical connectionId',
          { field: 'connectionId' },
        )
      }
      return normalized.connectionId
    }

    // Compatibility at the request boundary only: the current picker still names the selected
    // Connection as config.dataSourceId. New storage is canonical regardless — only connection_id
    // is written and the legacy pointer is removed from config before INSERT.
    const legacyPointer = isPlainObject(normalized.config)
      ? optionalString(normalized.config.dataSourceId, 'config.dataSourceId')
      : null
    const connectionId = normalized.connectionId ?? legacyPointer
    if (!connectionId) {
      throw new ExternalSystemValidationError(
        'connectionId is required for a new data-source:sql-readonly binding',
        { field: 'connectionId' },
      )
    }
    return connectionId
  }

  async function validateCanonicalConnectionBinding(binding, rawInput) {
    if (!connectionResolver || typeof connectionResolver.resolve !== 'function') {
      throw new ExternalSystemValidationError(
        'canonical connection resolution is unavailable',
        { field: 'connectionId', code: 'CONNECTION_RESOLUTION_UNAVAILABLE' },
      )
    }
    try {
      await connectionResolver.resolve(binding, {
        tenantId: binding.tenantId,
        workspaceId: binding.workspaceId,
        principal: rawInput.principal,
        // Default to service. Only an authenticated HTTP surface explicitly
        // stamps user delegation; registry/communication callers cannot gain
        // tenantless legacy access by omission.
        runAs: rawInput.runAs === 'user' ? 'user' : 'service',
      })
    } catch (error) {
      throw new ExternalSystemValidationError(
        error instanceof Error ? error.message : 'canonical connection validation failed',
        {
          field: 'connectionId',
          code: error && typeof error.code === 'string' ? error.code : 'CONNECTION_RESOLUTION_FAILED',
        },
      )
    }
  }

  // SERVER-SIDE REFUSAL for the one write shape the LIST's read fallback newly puts in front of a
  // caller: an id-carrying upsert (the 工作台's 编辑 / 停用 / 启用 all send `{ ...scope, id, name,
  // kind, role, status }`) whose hint misses, against a row this caller CAN read — the SAME tenant's
  // tenant-wide (`workspace_id IS NULL`) row with that id.
  //
  // WHAT USED TO HAPPEN, verified in memory against this module with a db that enforces migration
  // 057's two constraints: `findExisting` misses, the INSERT branch below re-uses the SAME id
  // (`id: normalized.id || idGenerator()`), and `id TEXT PRIMARY KEY` (057:20) raises 23505 — an
  // UNTYPED 500 carrying raw driver text, with the boundary living in the database rather than
  // here. On any db handle that does not enforce that key (every hand-written fake in __tests__,
  // and any future non-PG driver) the same call SILENTLY writes a second row with a DUPLICATE id.
  // So the rule was real but unstated, and untestable at this layer.
  //
  // NOW: a stable 409 (`/Conflict/` -> 409 in `inferHttpStatus`) with a fixed code. This only ever
  // TIGHTENS — the same call previously errored too, just untypeably, or corrupted the table. No
  // scope is widened: the write still lands on, and only on, its own exact scope.
  //
  // SCOPE OF THE LOOKUP, exactly one step. It asks only about `workspace_id IS NULL` in the
  // CALLER'S OWN tenant — precisely the row `selectScopedRow`/`listExternalSystems` already hand
  // this caller — so it discloses nothing new. It deliberately does NOT ask "does this id exist
  // anywhere", which would answer for other tenants and other workspaces that this caller cannot
  // read; those keep the pre-existing primary-key behaviour.
  //
  // NOT IN SCOPE, on purpose: `POST /external-systems/:id/test`. `persistExternalSystemTestResult`
  // (lib/http-routes.cjs, #5534) re-addresses its write to the row's OWN scope BEFORE calling this
  // function, so `findExisting` hits and this guard never sees it. That write is intended to reach
  // a fallback-read row and does; see L-11 in
  // __tests__/external-systems-list-workspace-fallback.test.cjs.
  async function assertHintedIdDoesNotTargetTenantWideRow(normalized) {
    if (!normalized.id) return
    // A null hint already searched `workspace_id IS NULL`, so a miss there means the row is absent,
    // not out of scope — nothing to refuse.
    if (normalized.workspaceId === null) return
    const tenantWide = await db.selectOne(TABLE, {
      tenant_id: normalized.tenantId,
      workspace_id: null,
      id: normalized.id,
    })
    if (!tenantWide) return
    throw new ExternalSystemConflictError('external system belongs to the tenant-wide scope', {
      code: 'EXTERNAL_SYSTEM_SCOPE_MISMATCH',
      id: normalized.id,
      // Both are the caller's own request values, echoed back so an operator can see WHICH two
      // scopes disagreed. Nothing from the stored row is disclosed.
      requestedWorkspaceId: normalized.workspaceId,
      rowWorkspaceId: null,
    })
  }

  // MIN-PR2-i: A ROLLBACK-ELIGIBLE LEGACY BINDING MAY NOT BE RE-POINTED WHILE STAYING LEGACY.
  //
  // docs/integration-consolidation-minimal-plan-20260901.md:214 — "已标记可回退的 legacy Binding 若
  // 修改 `config.dataSourceId`，必须在同一次写入中提供 `connectionId` 并转为 canonical;不得允许旧指针
  // 在 legacy 状态下静默改指向。"
  //
  // WHAT IT CLOSES. On an existing row `requestedConnectionId` inherits `existing.connection_id`
  // unless the caller passes `connectionId` explicitly, and `baseRow` copies
  // `legacy_connection_fallback_eligible` over verbatim. So a row in the rollback shape
  // (connection_id NULL + marker TRUE) accepted a brand-new `config.dataSourceId`, kept the marker,
  // skipped the whole canonical branch below (`connectionId !== null` is false) and went on
  // resolving through `resolveLegacy` — against a DIFFERENT connection than the cutover recorded,
  // with no canonical proof and no trace that the binding had moved.
  //
  // WHY REFUSE INSTEAD OF AUTO-CONVERTING. Converting would have to GUESS the canonical id from the
  // legacy pointer — the inference the cutover migration only dared make where a server-stamped
  // owner matched the connection's owner — and it is irreversible from this API
  // (`requestedConnectionId` refuses to clear `connectionId` afterwards). Refusing keeps the choice
  // with the operator, who re-issues the same write carrying `connectionId`.
  //
  // WHERE IT SITS. AFTER `resolveUpdatedConfig`, i.e. after the legacy pointer's own owner check, so
  // a non-owner still gets the binder's uniform "not found" and cannot use this refusal to learn
  // that a row exists in the legacy state. Both are pure validation, so a refusal still writes
  // nothing.
  //
  // WHAT IT DOES NOT TOUCH:
  //   * INSERTS — a new binding has no stored pointer to move and is canonical-only already;
  //   * kinds other than `data-source:sql-readonly` (`data-source:sql-write-gated`, http, erp:*) —
  //     they carry no `connection_id` at all, and `requestedConnectionId` REJECTS `connectionId` for
  //     them, so a kind-blind guard would freeze their pointer with no remedy available;
  //   * rows whose marker is FALSE — a canonical row that never went through the cutover keeps its
  //     pre-existing refusal (the resolver's CONNECTION_BINDING_MISMATCH on a disagreeing dual
  //     reference);
  //   * re-asserting the SAME pointer, which is what the bridge picker serializes on every rename;
  //   * CLEARING the pointer (`{ dataSourceId: null }`), which de-points rather than re-points: the
  //     binding then resolves to nothing (`CONNECTION_LEGACY_POINTER_REQUIRED`) instead of to
  //     somewhere else. Clear-then-set is still caught, because an empty stored pointer is still a
  //     difference from the non-empty one being written.
  function assertLegacyBindingRepointCarriesCanonicalConnection(existing, normalized) {
    if (normalized.kind !== SQL_READONLY_SOURCE_KIND) return
    if (!existing || existing.legacy_connection_fallback_eligible !== true) return
    // An explicit `connectionId` IS the remedy: that write goes through
    // `validateCanonicalConnectionBinding` below and converts the row.
    if (normalized.connectionId !== undefined && normalized.connectionId !== null) return
    if (!isPlainObject(normalized.config)) return
    if (!Object.prototype.hasOwnProperty.call(normalized.config, 'dataSourceId')) return
    const requested = typeof normalized.config.dataSourceId === 'string'
      ? normalized.config.dataSourceId.trim()
      : ''
    if (!requested) return
    const stored = isPlainObject(existing.config) && typeof existing.config.dataSourceId === 'string'
      ? existing.config.dataSourceId.trim()
      : ''
    if (requested === stored) return
    throw new ExternalSystemValidationError(
      // Values-free: names the rule and the remedy, echoes neither pointer, neither scope nor the id.
      'a rollback-eligible legacy binding cannot change its data source pointer without providing connectionId in the same write',
      { field: 'connectionId', code: 'LEGACY_BINDING_DATASOURCE_CHANGE_REQUIRES_CONNECTION_ID' },
    )
  }

  // THE CONNECTION A ROLLBACK-ELIGIBLE ROW CURRENTLY RESOLVES AGAINST ("生效指针").
  //
  // The two shapes the cutover leaves behind disagree about WHERE that id is stored:
  //   * pure legacy  (connection_id NULL,  marker TRUE): it lives in `config.dataSourceId` and
  //     `resolveLegacy` reads it;
  //   * migrated     (connection_id SET,   marker TRUE): `resolveCanonical` reads `connection_id`,
  //     and `config.dataSourceId` survives only as the rollback trail (it must AGREE, or
  //     connection-resolver.cjs raises CONNECTION_BINDING_MISMATCH).
  // Canonical wins when both are present, which is exactly the precedence the resolver applies, so
  // this returns the id the row is being read through TODAY. '' means the row currently points
  // nowhere (a cleared pointer on a pure-legacy row).
  //
  // NOT `config.dataSourceId` ALONE. Comparing the payload against the stored legacy pointer would
  // leave `connection_id` free to move on a migrated row while the pointer stayed put, minting the
  // one shape neither resolver branch accepts (canonical id A + legacy pointer B).
  function effectiveLegacyBindingPointer(existing) {
    if (!existing) return ''
    const canonical = typeof existing.connection_id === 'string' ? existing.connection_id.trim() : ''
    if (canonical) return canonical
    return isPlainObject(existing.config) && typeof existing.config.dataSourceId === 'string'
      ? existing.config.dataSourceId.trim()
      : ''
  }

  async function upsertExternalSystem(input) {
    const normalized = normalizeExternalSystemInput(input)
    const createOnly = isCreateOnly(input)
    const existing = await findExisting(normalized)
    if (createOnly && existing) throw nameConflict()
    if (!existing) await assertHintedIdDoesNotTargetTenantWideRow(normalized)
    const connectionId = requestedConnectionId(normalized, existing)
    // A SQL read-only Binding references the platform Connection that owns all
    // physical credentials. Accepting a second credential document here would
    // recreate the split secret store PR-1 is removing. Explicit null remains
    // allowed solely to scrub a pre-cutover duplicate on update.
    if (
      normalized.kind === SQL_READONLY_SOURCE_KIND
      && normalized.credentials !== undefined
      && normalized.credentials !== null
    ) {
      throw new ExternalSystemValidationError(
        'data-source:sql-readonly credentials belong to the canonical Connection',
        { field: 'credentials', code: 'CONNECTION_BINDING_CREDENTIALS_FORBIDDEN' },
      )
    }
    const credentialsEncrypted = await maybeEncryptCredentials(credentialStore, normalized.credentials)

    const baseRow = {
      tenant_id: normalized.tenantId,
      workspace_id: normalized.workspaceId,
      project_id: normalized.projectId,
      name: normalized.name,
      kind: normalized.kind,
      role: normalized.role,
      config: normalized.config,
      capabilities: normalized.capabilities,
      status: normalized.status,
      last_tested_at: normalized.lastTestedAt,
      last_error: normalized.lastError,
      connection_id: connectionId,
      legacy_connection_fallback_eligible: existing?.legacy_connection_fallback_eligible === true,
    }

    if (existing) {
      const role = input.role === undefined ? existing.role : normalized.role
      const status = input.status === undefined ? existing.status : normalized.status
      if (existing.kind !== normalized.kind || existing.role !== role) {
        throw new ExternalSystemValidationError('kind and role cannot be changed after creation', {
          id: existing.id,
          existingKind: existing.kind,
          existingRole: existing.role,
          requestedKind: normalized.kind,
          requestedRole: role,
        })
      }
      if (
        normalized.kind === SQL_READONLY_SOURCE_KIND
        && existing.connection_id
        && existing.legacy_connection_fallback_eligible !== true
        && connectionId !== existing.connection_id
      ) {
        throw new ExternalSystemConflictError(
          'the connection of a SQL read-only system cannot be changed; register a new system and approve its reads',
          { field: 'connectionId', code: CONNECTION_IMMUTABLE_CODE },
        )
      }
      const updateRow = { ...baseRow, role, status }
      // Omission preserves, `null` clears: the same rule config and capabilities follow below.
      if (input.projectId === undefined) updateRow.project_id = existing.project_id ?? null
      // The last test describes the config, credentials and connection it ran against. A write that
      // re-supplies any of them resets it (unchanged); a status- or name-only write keeps it.
      const resuppliesTestedMaterial = input.config !== undefined
        || input.credentials !== undefined
        || input.connectionId !== undefined
      if (!resuppliesTestedMaterial) {
        if (input.lastTestedAt === undefined) updateRow.last_tested_at = existing.last_tested_at ?? null
        if (input.lastError === undefined) updateRow.last_error = existing.last_error ?? null
      }
      // Preserve stored config/capabilities when the caller did not explicitly
      // provide them. A status-only or name-only update must not wipe stored
      // connection config (baseUrl, orgId, etc.) or capability flags.
      // A supplied `config` is a PATCH over the stored one, not a replacement (see patchConfig):
      // absent keys are inherited, so no edit form can silently drop a key it does not render,
      // and `{ key: null }` remains the one explicit way to clear one.
      if (input.config === undefined) updateRow.config = existing.config
      else updateRow.config = await resolveUpdatedConfig(existing, updateRow.config, input)
      const unstated = unstatedAuthMaterial({
        kind: normalized.kind,
        storedConfig: existing.config,
        sentConfig: input.config,
        nextConfig: updateRow.config,
        credentialsStored: Boolean(existing.credentials_encrypted),
        credentialsSent: input.credentials !== undefined,
      })
      if (unstated.length > 0) {
        throw new ExternalSystemConflictError(
          'the address moves to another origin; enter the authentication details again in the same request',
          { id: existing.id, fields: unstated, code: REBIND_REQUIRED_CODE },
        )
      }
      if (normalized.kind === HTTP_KIND && (input.config !== undefined || input.credentials !== undefined)) {
        updateRow.config = withConnectionOwner(updateRow.config, existing.config, input)
      }
      if (input.capabilities === undefined) updateRow.capabilities = existing.capabilities
      assertLegacyBindingRepointCarriesCanonicalConnection(existing, normalized)
      // The other half of the same rule: a write that MOVES a rollback-eligible row's binding to a
      // DIFFERENT connection is an explicit canonical re-bind, proven a few lines below through
      // `validateCanonicalConnectionBinding`. Retiring the marker in that same write is what makes
      // the new binding canonical rather than "canonical id written, still resolving as legacy"; it
      // only ever NARROWS the row (it can no longer take `resolveLegacy`), and the pointer drop
      // below follows from it, so marker FALSE never coexists with a stored legacy pointer.
      //
      // NARROWED (this PR, #5783 follow-up) TO AN ACTUAL POINTER CHANGE. The condition used to be
      // "kind + marker TRUE + an explicit non-null `connectionId`", which never looked at whether
      // the binding moved. The workbench edit form fills its draft from
      // `system.connectionId || config.dataSourceId` and serializes `connectionId` on EVERY save
      // (apps/web/src/views/IntegrationWorkbenchView.vue:2309/2325/2445, passed through verbatim by
      // lib/http-routes.cjs), so a pure RENAME re-asserted the row's OWN current connection and
      // retired the marker on the spot — and the pointer drop below then deleted
      // `config.dataSourceId`, silently destroying the rollback trail the cutover deliberately kept.
      // Re-asserting the id the row already resolves through proves nothing new and moves nothing,
      // so it now leaves the marker alone; only a write that names a DIFFERENT connection converts.
      // This RELAXES a guard: see the design note for why the narrowed condition still cannot leave
      // a row canonical-but-legacy-marked against a connection it does not resolve through.
      const retiresRollbackMarker = normalized.kind === SQL_READONLY_SOURCE_KIND
        && existing.legacy_connection_fallback_eligible === true
        && normalized.connectionId !== undefined
        && normalized.connectionId !== null
        && normalized.connectionId !== effectiveLegacyBindingPointer(existing)
      if (retiresRollbackMarker) {
        updateRow.legacy_connection_fallback_eligible = false
      }
      if (normalized.kind === SQL_READONLY_SOURCE_KIND && connectionId !== null) {
        const reassertsConnection = normalized.connectionId !== undefined
          || (isPlainObject(input.config) && Object.prototype.hasOwnProperty.call(input.config, 'dataSourceId'))
        if (reassertsConnection) {
          await validateCanonicalConnectionBinding({
            ...rowToAdapterExternalSystem({ ...existing, ...updateRow }),
            connectionId,
          }, input)
        }
        // Rows created after cutover are canonical-only. An old picker may still submit the
        // compatibility alias, but it must not re-introduce the legacy storage shape. Migrated
        // rows keep their pointer because the explicit fallback marker is their rollback proof.
        // Reads the marker AS THIS WRITE LEAVES IT, not `existing.`: a row converted a few lines
        // above is canonical from this write onwards, so it sheds the pointer in the same write
        // instead of persisting the one shape (marker FALSE + legacy pointer) neither resolver
        // branch is written for.
        if (updateRow.legacy_connection_fallback_eligible !== true) {
          updateRow.config = withoutLegacyDataSourcePointer(updateRow.config)
        }
        // ATTRIBUTION LAST, on the whole canonical branch (migrated rows included — they resolve
        // through the same facade). Re-asserting the connection re-proves the owner; not
        // re-asserting inherits what storage already holds.
        updateRow.config = resolveCanonicalBindingOwner({
          config: updateRow.config,
          storedConfig: existing.config,
          principal: input && typeof input.principal === 'string' ? input.principal : '',
          proven: reassertsConnection,
        })
      }
      if (credentialsEncrypted !== undefined) {
        updateRow.credentials_encrypted = credentialsEncrypted
      }
      // The write that takes the data_sources KEY SHARE lock through the connection FK (see
      // LIVE_CONNECTION_FK): if the named source is gone by the time the lock is granted, the FK
      // refuses here and the refusal is a 409, not a 500.
      //
      // Everything above was decided on `existing`, so the write must not undo what somebody else saved since:
      // a column this caller did not speak about is not written at all, and the two facts a decision rests on
      // (a SQL row's binding, the status a connection test started from) are compared again by the UPDATE.
      const guard = {}
      if (normalized.kind === SQL_READONLY_SOURCE_KIND) {
        guard.connection_id = existing.connection_id ?? null
        if (existing.legacy_connection_fallback_eligible !== undefined) {
          guard.legacy_connection_fallback_eligible = existing.legacy_connection_fallback_eligible
        }
      }
      // An address and the secret for it belong together: neither lands beside one somebody else just saved.
      if (normalized.kind === HTTP_KIND && (input.config !== undefined || input.credentials !== undefined)) {
        guard.config = existing.config ?? null
        if (movesOrigin(existing.config, updateRow.config ?? existing.config)) {
          guard.credentials_encrypted = existing.credentials_encrypted ?? null
        }
      }
      if (input.expectedStatus !== undefined) guard.status = input.expectedStatus
      // `error` is a test's outcome, never a decision, and it is readable. An edit form opened before the
      // system was disabled still submits it; that must not undo the disabling, now or while this runs.
      if (normalized.status === 'error' && input.status !== undefined) {
        if (existing.status === 'inactive' || guard.status === 'inactive') delete updateRow.status
        else if (guard.status === undefined) guard.status = existing.status
      }
      if (input.projectId === undefined) delete updateRow.project_id
      if (input.status === undefined) delete updateRow.status
      if (input.capabilities === undefined) delete updateRow.capabilities
      if (!resuppliesTestedMaterial) {
        if (input.lastTestedAt === undefined) delete updateRow.last_tested_at
        if (input.lastError === undefined) delete updateRow.last_error
      }
      if (input.config === undefined && JSON.stringify(updateRow.config) === JSON.stringify(existing.config)) {
        delete updateRow.config
      }
      if (updateRow.config !== undefined) {
        await assertSheetsOfTenant(sheetAuthority, normalized.tenantId, configuredSheetIds(updateRow), configuredSheetIds(existing))
        await assertKeptSourceOfTenant(updateRow.config, normalized.tenantId)
      }
      const rows = await db.updateRow(TABLE, updateRow, {
        ...scopeWhere(normalized),
        id: existing.id,
        ...guard,
      }).catch((error) => { throw translateConnectionFkViolation(translateNameUniqueViolation(error)) })
      const row = Array.isArray(rows) ? rows[0] : rows?.rows?.[0]
      if (!row) {
        if (Object.keys(guard).length > 0 && await db.selectOne(TABLE, { ...scopeWhere(normalized), id: existing.id })) {
          throw new ExternalSystemConflictError(
            'external system was changed by somebody else meanwhile; reload it and try again',
            { id: existing.id, code: CHANGED_MEANWHILE_CODE },
          )
        }
        throw new ExternalSystemNotFoundError('external system not found during update', {
          id: existing.id,
          tenantId: normalized.tenantId,
          workspaceId: normalized.workspaceId,
        })
      }
      return publicRow(credentialStore, row)
    }

    let insertConfig = normalized.config
    assertNoUnresolvedRedaction(insertConfig, null)
    if (normalized.kind === SQL_READONLY_SOURCE_KIND) {
      await validateCanonicalConnectionBinding({
        id: normalized.id || null,
        tenantId: normalized.tenantId,
        workspaceId: normalized.workspaceId,
        kind: normalized.kind,
        connectionId,
        config: insertConfig,
      }, input)
      insertConfig = withoutLegacyDataSourcePointer(insertConfig)
      // The insert branch ALWAYS validated the binding a line above, so the principal is proven.
      insertConfig = resolveCanonicalBindingOwner({
        config: insertConfig,
        storedConfig: null,
        principal: input && typeof input.principal === 'string' ? input.principal : '',
        proven: true,
      })
    } else {
      insertConfig = await withValidatedDataSourceBinding(insertConfig, input)
      if (normalized.kind === HTTP_KIND) insertConfig = withConnectionOwner(insertConfig, null, input)
    }
    const insertRow = {
      id: normalized.id || idGenerator(),
      ...baseRow,
      config: insertConfig,
      credentials_encrypted: credentialsEncrypted === undefined ? null : credentialsEncrypted,
    }
    await assertSheetsOfTenant(sheetAuthority, normalized.tenantId, configuredSheetIds(insertRow))
    // Same FK participation as the update branch: a bind racing a delete waits on the source's
    // row lock, then fails its FK re-check against data_sources(live_id) and surfaces as a 409.
    const rows = await db.insertOne(TABLE, insertRow)
      .catch((error) => {
        throw translateConnectionFkViolation(createOnly ? translateNameUniqueViolation(error) : error)
      })
    const row = Array.isArray(rows) ? rows[0] : rows?.rows?.[0]
    return publicRow(credentialStore, row || insertRow)
  }

  // Scoped BY-ID read shared by the four read accessors below (public get, adapter-config, adapter
  // load, sealed snapshot). Exact (tenant, workspace, id) first. When the caller carries a workspace
  // hint and misses, fall back ONCE to the SAME tenant's tenant-wide row (workspace_id IS NULL).
  //
  // WHY: single-tenant on-prem deployments provision sources tenant-wide, while the web workbench
  // carries a workspace hint (URL/localStorage, in practice often the tenant id) and the sealed
  // mvp-persist step derives workspace=null from the principal (tokens carry no workspace claim).
  // Without this the two halves of ONE pull disagree on scope and dry-run/apply 404 with
  // ExternalSystemNotFoundError. What does NOT change, INSIDE THIS FUNCTION: tenant_id must still
  // match (the fallback query carries the caller's tenant), a workspace-scoped row is never reached
  // from another workspace or from a null `workspaceId` ARGUMENT, and writes/delete keep their
  // exact scope. LIST NO LONGER DOES: since the 选源面板 fix it widens the SAME one step as this
  // function (no field is added; the row's own `workspaceId` is the consumer's key) — see
  // `listExternalSystems`'s head comment below. This sentence used to say "writes/list/delete"; it
  // was the only contract text #5471 left for later callers, so it is corrected here rather than
  // left to contradict the code.
  //
  // REVERSE POINTER (stock-preparation, F3): "a null hint never widens" is an invariant of what THIS
  // FUNCTION does with the `workspaceId` it is handed — it says nothing about what that argument
  // IS on any given call. `loadTableActionSourceAdapter` (plugin-integration-core/lib/http-routes.cjs)
  // can substitute a server-derived NON-null hint (the stock-prep source binding's own
  // `matchedWorkspaceId`, from that store's null-workspace scope fallback) in place of a caller whose
  // OWN request carried none — so a request that looks hint-less end to end may still arrive here
  // with a real `workspaceId`, and this function then does its own ordinary non-null-hint-miss
  // widening for it, exactly as for any other caller. That is a decision made ABOVE this function, on
  // its own inputs; nothing here changes to accommodate it.
  //
  // Returns the workspace the row was actually matched under, so downstream policy (the
  // connection resolver) sees the row's own scope rather than the caller's hint.
  async function selectScopedRow({ tenantId, workspaceId, id }) {
    const exact = await db.selectOne(TABLE, { tenant_id: tenantId, workspace_id: workspaceId, id })
    if (exact) return { row: exact, matchedWorkspaceId: workspaceId }
    if (workspaceId === null) return { row: null, matchedWorkspaceId: workspaceId }
    const tenantWide = await db.selectOne(TABLE, { tenant_id: tenantId, workspace_id: null, id })
    return { row: tenantWide, matchedWorkspaceId: tenantWide ? null : workspaceId }
  }

  async function getExternalSystem(input) {
    const tenantId = requiredString(input?.tenantId, 'tenantId')
    const workspaceId = normalizeWorkspaceId(input?.workspaceId)
    const id = requiredString(input?.id, 'id')
    const { row } = await selectScopedRow({ tenantId, workspaceId, id })
    if (!row) {
      throw new ExternalSystemNotFoundError('external system not found', { id, tenantId, workspaceId })
    }
    return publicRow(credentialStore, row)
  }

  /**
   * The ADAPTER-VISIBLE CONFIG of one external system, WITHOUT decrypting anything.
   *
   * WHY THIS EXISTS AS A THIRD ACCESSOR. The two that already exist are the wrong shape for a guard:
   *   * `getExternalSystem` returns the PUBLIC projection, which deliberately deletes each kind's
   *     private config subtree (`PRIVATE_CONFIG_KEYS_BY_KIND` — `lookupProjection` for
   *     `data-source:sql-readonly`). A guard reading it cannot see a config-bound second read at all.
   *   * `getExternalSystemForAdapter` sees everything, and DECRYPTS the credentials to do it. Every
   *     B2a read fence is contracted to land before any credential reload, and its tests assert that
   *     accessor was called exactly zero times on a refusal, so a guard may not use it.
   *
   * So: the same row, the full config, and no `parseAdapterCredentials` call. It returns the kind,
   * the canonical `connectionId` and the config ONLY — never the credentials, never the ciphertext,
   * never a fingerprint — because its two callers (the B2a object-scope resolver, and the
   * stock-prep pull's read-identity resolution) need exactly that and nothing else. Both are
   * GUARDS that must run BEFORE the credential/connection resolution they gate, which is precisely
   * why neither may use `getExternalSystemForAdapter`.
   */
  async function getExternalSystemAdapterConfig(input) {
    const tenantId = requiredString(input?.tenantId, 'tenantId')
    const workspaceId = normalizeWorkspaceId(input?.workspaceId)
    const id = requiredString(input?.id, 'id')
    const { row } = await selectScopedRow({ tenantId, workspaceId, id })
    if (!row) {
      throw new ExternalSystemNotFoundError('external system not found', { id, tenantId, workspaceId })
    }
    return {
      id: row.id,
      kind: row.kind,
      // The canonical Connection reference, so a guard can tell a canonical binding from a legacy
      // one WITHOUT resolving either. `publicRow` already returns this field, so it discloses
      // nothing new; what it buys is that the stock-prep pull's read-identity resolution can read
      // the binding SHAPE before the connection resolution that the shape decides the outcome of.
      connectionId: row.connection_id ?? null,
      config: row.config ?? {},
    }
  }

  async function getExternalSystemForAdapter(input) {
    const tenantId = requiredString(input?.tenantId, 'tenantId')
    const workspaceId = normalizeWorkspaceId(input?.workspaceId)
    const id = requiredString(input?.id, 'id')
    const { row, matchedWorkspaceId } = await selectScopedRow({ tenantId, workspaceId, id })
    if (!row) {
      throw new ExternalSystemNotFoundError('external system not found', { id, tenantId, workspaceId })
    }
    const unresolved = rowToAdapterExternalSystem(row)
    let resolved = unresolved
    if (unresolved.kind === SQL_READONLY_SOURCE_KIND) {
      if (!connectionResolver || typeof connectionResolver.resolve !== 'function') {
        throw new ExternalSystemValidationError(
          'canonical connection resolution is unavailable',
          { field: 'connectionId', code: 'CONNECTION_RESOLUTION_UNAVAILABLE' },
        )
      }
      try {
        resolved = await connectionResolver.resolve(unresolved, {
          tenantId,
          workspaceId: matchedWorkspaceId,
          principal: input?.principal,
          runAs: input?.runAs,
        })
      } catch (error) {
        throw new ExternalSystemValidationError(
          error instanceof Error ? error.message : 'connection resolution failed',
          {
            field: 'connectionId',
            code: error && typeof error.code === 'string' ? error.code : 'CONNECTION_RESOLUTION_FAILED',
          },
        )
      }
      // Never consult the Binding credential column for a canonical/legacy SQL
      // Connection. A migrated row may retain dormant ciphertext for rollback,
      // but only /data-sources is an executable credential authority.
      return resolved
    }
    const credentials = await parseAdapterCredentials(credentialStore, row.credentials_encrypted)
    return credentials === undefined ? resolved : { ...resolved, credentials }
  }

  // This is intentionally a separate, internal-only credential boundary. Ordinary
  // adapters never receive physical SQL credentials from a Binding row or from the
  // Connection facade; the sealed snapshot runtime is the sole consumer of this
  // ephemeral projection.
  async function getExternalSystemForSealedSnapshot(input) {
    const tenantId = requiredString(input?.tenantId, 'tenantId')
    const workspaceId = normalizeWorkspaceId(input?.workspaceId)
    const id = requiredString(input?.id, 'id')
    const { row, matchedWorkspaceId } = await selectScopedRow({ tenantId, workspaceId, id })
    if (!row) {
      throw new ExternalSystemNotFoundError('external system not found', { id, tenantId, workspaceId })
    }
    const unresolved = rowToAdapterExternalSystem(row)
    if (unresolved.kind !== SQL_READONLY_SOURCE_KIND) {
      throw new ExternalSystemValidationError(
        'sealed snapshot source must be a SQL read-only binding',
        { code: 'CONNECTION_SEALED_SNAPSHOT_KIND_UNSUPPORTED' },
      )
    }
    if (!connectionResolver || typeof connectionResolver.resolveSealedSqlServer !== 'function') {
      throw new ExternalSystemValidationError(
        'sealed snapshot connection resolution is unavailable',
        { field: 'connectionId', code: 'CONNECTION_SEALED_SNAPSHOT_UNAVAILABLE' },
      )
    }
    try {
      return await connectionResolver.resolveSealedSqlServer(unresolved, {
        tenantId,
        workspaceId: matchedWorkspaceId,
        principal: input?.principal,
        runAs: input?.runAs,
      })
    } catch (error) {
      throw new ExternalSystemValidationError(
        error instanceof Error ? error.message : 'sealed snapshot connection resolution failed',
        {
          field: 'connectionId',
          code: error && typeof error.code === 'string' ? error.code : 'CONNECTION_SEALED_SNAPSHOT_FAILED',
        },
      )
    }
  }

  // OWNER RULING 20260806 [P1] — K3 instance identity is (kind, origin, acctId), NOT origin alone.
  //
  // `sameK3Instance` compared only `new URL(baseUrl).origin`, but K3 WISE login REQUIRES acctId:
  // k3-wise-webapi-adapter.cjs throws without it and sends it in the login body. Two records on
  // ONE server pointing at DIFFERENT account sets therefore compared EQUAL — a read binding on
  // account set A could certify a write target on account set B, i.e. writing into the wrong
  // 账套. Origin equality is necessary, not sufficient.
  //
  // Computed HERE, inside the credential boundary: this module is the only one holding decrypted
  // credentials, and ONLY the digest leaves it. Callers compare digests and never see acctId, so
  // the raw account set never reaches an evidence surface.
  //
  // FAIL-CLOSED: any missing part (unknown system, unparseable baseUrl, absent acctId) yields
  // null, and null must never compare equal to null at the call site.
  async function getExternalSystemInstanceDigest(input) {
    let system
    try {
      system = await getExternalSystemForAdapter(input)
    } catch {
      return null
    }
    if (!system || typeof system.kind !== 'string' || !system.kind) return null

    const cfg = system.config && typeof system.config === 'object' ? system.config : {}
    const baseUrl = cfg.baseUrl || cfg.url
    if (typeof baseUrl !== 'string' || baseUrl.trim().length === 0) return null
    let origin
    try {
      origin = new URL(baseUrl).origin
    } catch {
      return null
    }

    const credentials = system.credentials && typeof system.credentials === 'object' ? system.credentials : {}
    const firstDefined = (...vals) => vals.find((v) => v !== undefined && v !== null && v !== '')

    // REVIEW P1-2 — MIRROR the adapter's own auth-mode resolution, do not assume one mode.
    //
    // k3-wise-webapi-adapter.cjs resolves:
    //   authorityCode = firstDefined(credentials.authorityCode, credentials.authCode, config.authorityCode)
    //   authMode      = firstDefined(config.authMode, authorityCode ? 'authority-code' : null, 'login')
    // and in authority-code / token mode it authenticates with authorityCode and NEVER sends
    // acctId. Digesting acctId unconditionally therefore had two failures: a clean authority-code
    // record has no acctId at all, so the digest was null and the C6 write gate became
    // UNSATISFIABLE (a block main did not have); and two records with different authority codes but
    // the same stale acctId digested EQUAL — the owner's defect, still open, in that mode.
    //
    // The identity is whatever the record would AUTHENTICATE with.
    //
    // REVIEW P2-1 (third round) — the previous version claimed "Same resolution, same answer" and
    // was WRONG A THIRD TIME: it started at the adapter's SECOND branch. `login()` checks
    // `credentials.sessionId` FIRST (adapter :1902-1906) and short-circuits with a session header,
    // never reaching the authorityCode/acctId resolution below. Proven against this very function:
    // two records with different sessionId but the same stale acctId digested EQUAL — the owner's
    // wrong-账套 defect, alive one mode over — and a clean session-only record digested null,
    // making the write gate unsatisfiable. Both of P1-2's failure directions, one branch earlier.
    //
    // Reachable, not hypothetical: credentials are free-form JSON, and the on-prem preflight
    // treats K3_SESSION_ID as a first-class auth mode.
    //
    // I have now mis-stated this mirror three times. The lesson is not "read more carefully" — it
    // is that a claim of equivalence to another function's control flow must be checked branch by
    // branch against that function, from its FIRST statement.
    // The adapter's guard is a bare truthiness test (`if (credentials.sessionId)`), and mirroring it
    // means mirroring it EXACTLY — my "safer-looking" !==undefined/null/'' form was a strict
    // SUPERSET, so for `0`, `false`, `NaN`, `-0` the digest short-circuited on session identity
    // while login() fell through to acctId. That was a REGRESSION: at the previous head those
    // inputs digested correctly, and this delta broke them.
    if (credentials.sessionId) {
      const sessionMaterial = [system.kind, origin, `sessionId=${String(credentials.sessionId)}`]
        .map((part) => `${part.length}:${part}`).join('|')
      return crypto.createHmac('sha256', INSTANCE_DIGEST_KEY).update(sessionMaterial).digest('hex')
    }

    const authorityCode = firstDefined(credentials.authorityCode, credentials.authCode, cfg.authorityCode)
    const authMode = firstDefined(cfg.authMode, authorityCode ? 'authority-code' : null, 'login')
    let authIdentity
    if (authMode === 'authority-code' || authMode === 'authorityCode' || authMode === 'token') {
      if (authorityCode === undefined) return null
      authIdentity = `authorityCode=${String(authorityCode)}`
    } else {
      // REVIEW P2-1: this once took the first STRING while the adapter takes the first DEFINED,
      // so `{acctId: 1001, accountSet: '002'}` digested as '002' while login authenticated against
      // 账套 1001 — the digest named a different account set than the one actually used.
      const acctIdRaw = firstDefined(credentials.acctId, credentials.accountSet, credentials.accountSetId)
      if (acctIdRaw === undefined) return null
      authIdentity = `acctId=${String(acctIdRaw)}`
    }
    if (!authIdentity) return null

    // Length-prefixed parts: without this, ('ab','c') and ('a','bc') digest identically and a
    // collision could be constructed across the origin/acctId boundary.
    const material = [system.kind, origin, authIdentity].map((part) => `${part.length}:${part}`).join('|')
    // REVIEW P2-3 — RETRACTION. The first version routed this through
    // `credentialStore.fingerprint`, with a comment claiming "deployment-scoped HMAC, not
    // reversible outside it". That is FALSE on the production path: there are TWO fingerprint
    // implementations, and the host-security one calls `hashWithSecurity`, whose only primitive
    // is unkeyed `security.hash` (falling back to bare sha256). The reviewer recovered the raw
    // account set "001" from a digest in milliseconds — the search space is tiny.
    //
    // Keyed with a PER-PROCESS random key instead. Both digests in any comparison are computed in
    // the same request, in this process, and are never persisted, logged, or compared across
    // processes — so a per-process key is not a limitation, it is strictly stronger: the digest is
    // unlinkable across restarts and carries no recoverable account set even if it did leak.
    return crypto.createHmac('sha256', INSTANCE_DIGEST_KEY).update(material).digest('hex')
  }

  // `executor` is the scoped db helper the count runs on: the TRANSACTION handle when called from
  // `deleteExternalSystem` (so the count is taken under the FOR UPDATE row lock and sees exactly the
  // pipelines that committed before that lock was granted), the root helper otherwise.
  async function countPipelineReferences(executor, { tenantId, workspaceId, id }) {
    const where = scopeWhere({ tenantId, workspaceId })
    const [sourcePipelineCount, targetPipelineCount] = await Promise.all([
      executor.countRows('integration_pipelines', {
        ...where,
        source_system_id: id,
      }),
      executor.countRows('integration_pipelines', {
        ...where,
        target_system_id: id,
      }),
    ])
    return {
      sourcePipelineCount: Number(sourcePipelineCount) || 0,
      targetPipelineCount: Number(targetPipelineCount) || 0,
    }
  }

  function isUndefinedTableError(error) {
    return Boolean(error) && typeof error === 'object' && error.code === UNDEFINED_TABLE_SQLSTATE
  }

  /**
   * Count one dependent table, tolerating ONLY "the table is not there".
   *
   * A deployment that never ran 079 (or 062) has no such relation, and the delete it used to allow
   * must keep working — that is the single tolerated case, and it is decided by SQLSTATE. EVERY
   * other failure (permission, connection, syntax, a timeout) PROPAGATES, which is the fail-closed
   * half: a guard that cannot read its own evidence must not let the delete proceed as if the
   * evidence said zero.
   *
   * Returns `{ count, undefinedTable }` so the caller can tell a real zero from a tolerated absence:
   * the absence is learned OUTSIDE the delete transaction (see `probeAbsentDependentTables`), because
   * a 42P01 raised INSIDE a PostgreSQL transaction aborts it — every later statement fails 25P02 and
   * the delete could never proceed, which would silently turn the tolerated case into a refusal.
   */
  async function countDependentRows(executor, table, where) {
    try {
      return { count: Number(await executor.countRows(table, where)) || 0, undefinedTable: false }
    } catch (error) {
      if (isUndefinedTableError(error)) return { count: 0, undefinedTable: true }
      throw error
    }
  }

  // The list order IS the order the delete transaction issues these counts in
  // (`countDependentBindingReferences` runs them one at a time). The two 062 entries follow
  // LIVE_READ_SOURCE_CONFIG_STATUSES — draft BEFORE approved — and that order is load-bearing: an
  // approve (no system lock) may commit between them, see the note on that constant.
  function dependentTableQueries({ tenantId, id }) {
    return [
      [STOCK_PREP_SOURCE_BINDING_TABLE, { tenant_id: tenantId, external_system_id: id }],
      [SEALED_EXPORT_STOCK_PREP_BINDING_TABLE, {
        tenant_id: tenantId,
        external_system_id: id,
        status: LIVE_SEALED_EXPORT_BINDING_STATUS,
      }],
      ...LIVE_READ_SOURCE_CONFIG_STATUSES.map((status) => [READ_SOURCE_CONFIG_TABLE, {
        tenant_id: tenantId,
        system_id: id,
        status,
      }]),
    ]
  }

  /**
   * Which of the three dependent tables this deployment does NOT have — decided by SQLSTATE 42P01
   * on an autocommit COUNT, BEFORE the delete transaction opens. The counts this probe produces are
   * DISCARDED on purpose: they were taken with no row lock and are exactly the unprotected snapshot
   * the lock protocol exists to replace. Only the absence set is kept; the authoritative counts are
   * re-taken inside the transaction, under FOR UPDATE, skipping the absent tables. Any non-42P01
   * failure propagates here exactly as it did before (fail-closed: the delete does not happen).
   */
  async function probeAbsentDependentTables({ tenantId, id }) {
    const absent = new Set()
    await Promise.all(dependentTableQueries({ tenantId, id }).map(async ([table, where]) => {
      const result = await countDependentRows(db, table, where)
      if (result.undefinedTable) absent.add(table)
    }))
    return absent
  }

  /**
   * Second-order references at this system: stock-prep source bindings (079), read-source
   * configs (062) and sealed-export stock-prep bindings (073). All three are tenant-scoped pointers
   * by external-system id (073's is compared against `external_systems.id` itself at
   * `lib/sealed-export/stock-preparation-sqlserver-source-authority.cjs:254`).
   *
   * NOTE WHAT IS NOT IN THE FILTER: `workspace_id`. Callers may pass a `workspaceId`; it is
   * deliberately ignored here, unlike `countPipelineReferences`, and that asymmetry is the whole
   * correctness of this guard:
   *
   *   - 079 rows are legitimately TENANT-WIDE (`workspace_id` is nullable —
   *     `migrations/079_create_integration_stock_prep_source_binding.sql:43`), and the read path
   *     itself resolves a tenant-wide caller onto a workspace-scoped binding through the
   *     `single_workspace_binding` fallback (`lib/http-routes.cjs:4617-4626`). A workspace-filtered
   *     count would therefore miss rows that the READER can still reach — a guard that goes green
   *     while a live pointer exists, which is worse than no guard.
   *   - 073 rows are tenant-scoped the same way (`workspace_id` nullable, `073:17`), and the reader
   *     matches the row's own `workspace_id` against the caller's scope
   *     (`stock-preparation-runtime-store.cjs:117`) rather than against the delete's hint.
   *   - Widening the count only ever REFUSES more deletes. It never reveals a row and never widens
   *     what a caller may reach: every query still carries the caller's own `tenant_id`, so another
   *     tenant's binding is neither counted nor disclosed, and the conflict details carry counts,
   *     never ids.
   *
   * 062 and 073 are filtered by status: 062's `draft`/`approved` and 073's `ACTIVE` are live
   * pointers, 062's `retired` and 073's `RETIRED` are terminal history (see
   * LIVE_READ_SOURCE_CONFIG_STATUSES / LIVE_SEALED_EXPORT_BINDING_STATUS). `db.countRows`'s
   * where-builder renders a plain equality per key with no IN support (`lib/db.cjs:buildWhereClause`
   * — an array value would be JSON-stringified into `= $n` and silently match nothing), so 062's two
   * live statuses are counted as two equality queries and summed rather than smuggled in as a list.
   * Those two queries run SERIALLY and draft FIRST (`dependentTableQueries` order): an approve can
   * commit between them, and only lifecycle order keeps that row inside the sum (see
   * LIVE_READ_SOURCE_CONFIG_STATUSES; L-12 / P-062-APPROVE-BETWEEN witness it, M-ORDER flips it).
   *
   * 073 is the one table here whose migration REVOKEs ALL FROM PUBLIC and grants only two named
   * deployment roles (`073:432-446`). Where the API's own role is neither the table owner nor one of
   * them, this count raises SQLSTATE 42501 and — like every non-42P01 failure — propagates, refusing
   * the delete instead of silently counting zero. That is the fail-closed direction on purpose; the
   * fix is a SELECT grant, not a swallowed error (see the design doc's residuals).
   */
  async function countDependentBindingReferences(executor, { tenantId, id }, { absentTables = new Set() } = {}) {
    // ONE AT A TIME, in `dependentTableQueries` order: each count is awaited before the next is
    // issued. NOT Promise.all — the 062 pair must run draft THEN approved (an approve may commit
    // between them; LIVE_READ_SOURCE_CONFIG_STATUSES), and Promise.all would take that order only
    // from the driver queueing concurrent queries on one connection in call order. On the delete
    // transaction the statements and their order are the same as before; they just no longer depend
    // on that queue (the in-memory L-12 pins "approved-count issued only after draft-count settled").
    const countOne = async ([table, where]) => {
      if (absentTables.has(table)) return 0
      return (await countDependentRows(executor, table, where)).count
    }
    const counts = []
    for (const query of dependentTableQueries({ tenantId, id })) {
      counts.push(await countOne(query))
    }
    const [
      stockPrepSourceBindingMatches,
      sealedExportBindingMatches,
      ...readSourceConfigMatches
    ] = counts
    return {
      stockPrepSourceBindingCount: stockPrepSourceBindingMatches,
      sealedExportBindingCount: sealedExportBindingMatches,
      readSourceConfigCount: readSourceConfigMatches.reduce((sum, count) => sum + count, 0),
    }
  }

  /**
   * Delete an external system — the DELETE SIDE of the lock protocol
   * (`lib/external-system-pointer-lock.cjs` holds the whole protocol; this comment is the half that
   * lives here).
   *
   * ONE transaction, pinned to READ COMMITTED by its FIRST statement (`pinLockProtocolIsolation`),
   * whose first READ is `SELECT ... FOR UPDATE` on the system row, THEN every reference count on
   * the SAME transaction handle, THEN the DELETE. The pin is load-bearing: under an inherited
   * REPEATABLE READ the snapshot is taken by the FOR UPDATE statement BEFORE its lock wait, so the
   * counts after it cannot see a pointer that committed while it waited and the delete goes through
   * — the writer-first interleaving dangles (see the protocol header). The lock is what turns the
   * counts from a snapshot a concurrent writer is free to invalidate into a decision:
   *   * writer in flight, then delete → the FOR UPDATE WAITS on the writer's KEY SHARE until it
   *     commits; the count then SEES that pointer and refuses 409. Nothing was deleted.
   *   * delete in flight, then writer → the writer's KEY SHARE WAITS on this FOR UPDATE until COMMIT;
   *     its re-read then finds no row and it refuses in its own path's error shape. No pointer lands.
   *   * a 062 APPROVE (draft -> approved) takes no lock and may commit between the delete's two 062
   *     counts; counting draft THEN approved, serially, still sees that row (it may count it twice,
   *     which only refuses). The order is load-bearing — see LIVE_READ_SOURCE_CONFIG_STATUSES.
   * `integration_pipelines` (057) participates through its REAL foreign key — PostgreSQL's RI check
   * takes the same KEY SHARE — and additionally through `pipelines.cjs` requireExternalSystem's
   * explicit KEY SHARE, so a pipeline write that loses the race refuses as the values-free
   * PipelineValidationError it always raised, not as a bare 23503.
   *
   * The 409 is thrown INSIDE the transaction, which rolls it back: a refusal never leaves the row
   * lock held and never writes. The not-found is decided under the same lock (a row that vanished
   * while we waited reads as absent), so the "not found during delete" branch below is a posture
   * check, not a live path.
   *
   * 42P01 TOLERANCE, MOVED IN FRONT. The dependent counts tolerate a MISSING table (a deployment that
   * never ran 079/062/073) — but a 42P01 inside the transaction would abort it. So the absence set is
   * learned by an autocommit probe BEFORE the transaction (`probeAbsentDependentTables`; its counts
   * are discarded, only "which tables exist" is kept) and the transaction skips those tables. Every
   * non-42P01 failure of the probe still propagates, so the delete does not happen — unchanged.
   */
  async function deleteExternalSystem(input) {
    const tenantId = requiredString(input?.tenantId, 'tenantId')
    const workspaceId = normalizeWorkspaceId(input?.workspaceId)
    const id = requiredString(input?.id, 'id')
    const where = {
      tenant_id: tenantId,
      workspace_id: workspaceId,
      id,
    }
    if (typeof db.transaction !== 'function') {
      // FAIL CLOSED: a helper that cannot open a transaction cannot take the row lock, and an
      // unlocked count-then-delete is exactly the race this protocol closes. No degraded path.
      throw new Error('deleteExternalSystem: scoped db helper with transaction is required (external-system delete lock protocol)')
    }

    const absentTables = await probeAbsentDependentTables({ tenantId, id })

    return db.transaction(async (trx) => {
      if (typeof trx.selectOneForUpdate !== 'function') {
        throw new Error('deleteExternalSystem: transaction handle with selectOneForUpdate is required (external-system delete lock protocol)')
      }
      // PIN, THEN LOCK. The SET is the transaction's first statement (late, it fails 25001 at a non-RC
      // default and is a no-op at RC); nothing is read or counted before the FOR UPDATE returns. A
      // handle that cannot pin is refused by pinLockProtocolIsolation before it issues anything.
      await pinLockProtocolIsolation(trx)
      const row = await trx.selectOneForUpdate(TABLE, where)
      if (!row) {
        throw new ExternalSystemNotFoundError('external system not found', { id, tenantId, workspaceId })
      }

      // BOTH count sets run under the lock and BEFORE the delete, and either one being non-zero
      // refuses it. The dependent counts are NOT a second, weaker check bolted after the pipeline
      // one: they raise the SAME ExternalSystemConflictError (409 — `http-routes.cjs:871` maps any
      // `*Conflict*` name), so a caller cannot tell "referenced by a pipeline" from "referenced by a
      // binding" by status code and then treat one of them as retryable.
      const references = await countPipelineReferences(trx, { tenantId, workspaceId, id })
      const dependents = await countDependentBindingReferences(trx, { tenantId, id }, { absentTables })
      const referencedPipelineCount = references.sourcePipelineCount + references.targetPipelineCount
      const referencedBindingCount = dependents.stockPrepSourceBindingCount
        + dependents.sealedExportBindingCount
        + dependents.readSourceConfigCount
      if (referencedPipelineCount > 0 || referencedBindingCount > 0) {
        throw new ExternalSystemConflictError(
          // The pipeline wording is preserved EXACTLY when pipelines are what refuse, because it is
          // already on the wire (`__tests__/http-routes.test.cjs:974`).
          referencedPipelineCount > 0
            ? 'external system is used by pipelines'
            : 'external system is used by source bindings or read-source configs',
          {
            id,
            tenantId,
            workspaceId,
            referencedPipelineCount,
            referencedBindingCount,
            ...references,
            ...dependents,
          },
        )
      }

      const deleted = await publicRow(credentialStore, row)
      const deleteResult = await trx.deleteRows(TABLE, where)
      const deletedCount = Array.isArray(deleteResult)
        ? deleteResult.length
        : Array.isArray(deleteResult?.rows)
          ? deleteResult.rows.length
          : Number(deleteResult) || 0
      if (deletedCount < 1) {
        throw new ExternalSystemNotFoundError('external system not found during delete', { id, tenantId, workspaceId })
      }
      return {
        deleted: true,
        system: deleted,
      }
    })
  }

  // LIST, with the SAME non-null-hint widening `selectScopedRow` already does for a by-id read.
  //
  // THE GAP (#5471 fixed the by-id read only). The web workbench carries a workspace hint on every
  // request (`localStorage.workspaceId`, in practice the tenant id — useAuth.ts writes it), while
  // on-prem sources are provisioned TENANT-WIDE (`workspace_id IS NULL`; the delivery guide's bare
  // `x-tenant-id` POST lands there). A by-id read of such a source already succeeds from a hinted
  // caller — that is exactly what `selectScopedRow` widens — but the LIST was still an exact match,
  // so 工作台里选源 rendered zero candidates and reported the SAME source as `not_found` /
  // "源不可用" while a dry-run through the very same registry read it fine. The two halves of one
  // screen disagreed about which rows exist.
  //
  // WHAT WIDENS, AND WHAT DOES NOT. A non-null hint returns "this workspace's rows ∪ the SAME
  // tenant's tenant-wide (`workspace_id IS NULL`) rows", deduped by id, still `created_at DESC`,
  // with the workspace-scoped row winning ties (the merge puts the exact branch first and the sort
  // is stable). What does NOT change: BOTH queries carry the caller's own `tenant_id`, so no
  // cross-tenant row is ever reachable; a hint is NEVER widened to ANOTHER non-null workspace; a
  // `null` hint keeps its exact `workspace_id IS NULL` scope and issues exactly ONE query, as
  // before; and the WRITE paths (`findExisting` for upsert, `deleteExternalSystem`,
  // `countPipelineReferences`) keep their exact `scopeWhere` so a hint-carrying write still lands
  // on — and only on — its own row.
  //
  // DISCLOSURE. Every row this adds to a hinted caller's list is one that caller can ALREADY fetch
  // by id through `getExternalSystem` / `getExternalSystemAdapterConfig` (same tenant, same
  // fallback, since #5471), at the same permission tier; the projection is otherwise unchanged
  // (`publicRow` — private per-kind config subtrees are still deleted). So this widens WHICH rows
  // are listed, never WHAT is told about a row nor WHO may ask.
  //
  // THE PRICE OF THE ASYMMETRY, AND WHERE IT IS PAID. The list widens; `findExisting` (upsert) and
  // `deleteExternalSystem` do not. At least one caller renders this list as a WRITABLE inventory
  // (apps/web 工作台 连接管理: 编辑 / 停用 / 启用 / 删除 per row), so a fallback-reached row now
  // appears under buttons that cannot address it. WHAT THOSE BUTTONS ACTUALLY DO — measured, not
  // assumed (L-07/L-10 of __tests__/external-systems-list-workspace-fallback.test.cjs pin all three):
  //   * 编辑 / 停用 / 启用 send the ROW'S OWN id, so `findExisting` takes its id branch, misses in
  //     the caller's exact scope, and `assertHintedIdDoesNotTargetTenantWideRow` (above) REFUSES:
  //     409 `EXTERNAL_SYSTEM_SCOPE_MISMATCH`. Before that guard the INSERT branch re-used the id and
  //     died on 057's `id TEXT PRIMARY KEY` (23505 -> untyped 500). Either way the tenant-wide row
  //     is untouched — it is an ERROR, never a silent success.
  //   * 删除 raises ExternalSystemNotFoundError -> 404, unchanged.
  //   * Only a NAME-ONLY upsert (no id — a direct API/script call, NOT these buttons) forks a
  //     second, same-named workspace row, which 057's (tenant_id, coalesce(workspace_id,''), name)
  //     unique index permits. Earlier revisions of this comment attributed that fork to 停用; the
  //     probe says otherwise, and the sentence is corrected here rather than left to mislead.
  // NOT A CLAIM OF IMMUNITY: `persistExternalSystemTestResult` (lib/http-routes.cjs, #5534)
  // deliberately re-addresses its write to the ROW'S own scope, so POST /external-systems/:id/test
  // from a hinted caller DOES update this row's status / last_tested_at / last_error (a failed test
  // flips active -> error). Any UI wording derived from this asymmetry must say that too — calling
  // such a row 「只读」 flat out is false.
  //
  // NO NEW WIRE FIELD. An earlier revision tagged every fallback-branch row `scopeFallback: true`.
  // It is dropped, for three reasons: (1) its stated justification was the silent-fork story above,
  // which is false; (2) it is fully derivable by the consumer from `workspaceId` — already in this
  // projection — plus the hint its own write will carry, and the derivation is STRICTLY more
  // accurate, because the tag is pinned to the fetch while the write's hint is live (in the
  // workbench, editing the workspace box does not reload the list, so a stale tag would keep
  // refusing the very tenant-level write the UI just told the operator to go and make); (3) this
  // plugin already uses the name `scopeFallback` for a DIFFERENT, string-valued, internal-only
  // annotation (lib/stock-preparation-source-binding-store.cjs; its routes test asserts
  // "scopeFallback never reaches the wire").
  //
  // Widening the WRITES instead would have been the other repair; it is deliberately NOT taken
  // here, because a hinted write silently retargeting a tenant-wide row is a scope decision for the
  // owner, not a display bug.
  async function listExternalSystems(input = {}) {
    const tenantId = requiredString(input.tenantId, 'tenantId')
    const workspaceId = normalizeWorkspaceId(input.workspaceId)
    const filters = {}
    if (input.kind) filters.kind = requiredString(input.kind, 'kind')
    if (input.status) {
      const status = requiredString(input.status, 'status')
      if (!VALID_STATUSES.has(status)) {
        throw new ExternalSystemValidationError(`status must be one of ${Array.from(VALID_STATUSES).join(', ')}`, { field: 'status' })
      }
      filters.status = status
    }
    const selectScope = (scopeWorkspaceId, limit, offset) => db.select(TABLE, {
      // `tenantId` is the caller's, on BOTH branches. Removing it from either one is the
      // cross-tenant hole the mutation probe in external-systems-list-workspace-fallback.test.cjs
      // asserts against.
      where: { ...scopeWhere({ tenantId, workspaceId: scopeWorkspaceId }), ...filters },
      orderBy: ['created_at', 'DESC'],
      limit,
      offset,
    })

    const publicRows = (rows) => Promise.all(rows.map(row => publicRow(credentialStore, row)))

    if (workspaceId === null) {
      // Unchanged path: a null hint never widens (it would otherwise reach every workspace's rows).
      return publicRows(toRowArray(await selectScope(null, input.limit, input.offset)))
    }

    const limit = normalizeListLimit(input.limit)
    const offset = normalizeListOffset(input.offset)
    // Each branch is fetched to the END of the requested page (offset+limit) and the page is cut
    // from the MERGE, because neither branch alone knows where the page boundary falls.
    const windowSize = Math.min(offset + limit, DB_SELECT_MAX_LIMIT)
    const [exactRows, tenantWideRows] = await Promise.all([
      selectScope(workspaceId, windowSize, 0),
      selectScope(null, windowSize, 0),
    ])

    const merged = []
    const seenIds = new Set()
    // Exact branch first, so a row present in BOTH is kept in the scope the caller writes in.
    for (const rows of [exactRows, tenantWideRows]) {
      for (const row of toRowArray(rows)) {
        if (!row) continue
        const id = row.id
        if (id !== undefined && id !== null) {
          if (seenIds.has(id)) continue
          seenIds.add(id)
        }
        merged.push(row)
      }
    }
    // Array.prototype.sort is stable, so equal `created_at` keeps the exact-scope row ahead of the
    // tenant-wide one.
    merged.sort((left, right) => createdAtSortKey(right) - createdAtSortKey(left))
    // The projection is byte-for-byte the single-query one: same `publicRow`, no added field. What
    // a consumer needs in order to tell "my own writes cannot reach this row" is `workspaceId`,
    // which `publicRow` has always carried.
    return publicRows(merged.slice(offset, offset + limit))
  }

  return {
    upsertExternalSystem,
    getExternalSystem,
    getExternalSystemAdapterConfig,
    getExternalSystemForAdapter,
    getExternalSystemForSealedSnapshot,
    getExternalSystemInstanceDigest,
    deleteExternalSystem,
    listExternalSystems,
  }
}

module.exports = {
  createExternalSystemRegistry,
  ExternalSystemValidationError,
  ExternalSystemNotFoundError,
  ExternalSystemConflictError,
  EXTERNAL_SYSTEM_CONNECTION_NOT_LIVE_CODE: CONNECTION_NOT_LIVE_CODE,
  hasPrivateConfigMutation,
  __internals: {
    TABLE,
    LIVE_CONNECTION_FK,
    LEGACY_CONNECTION_FK,
    translateConnectionFkViolation,
    VALID_ROLES,
    VALID_STATUSES,
    detectCredentialFormat,
    normalizeExternalSystemInput,
    parseAdapterCredentials,
    rowToAdapterExternalSystem,
    rowToPublicExternalSystem,
  },
}

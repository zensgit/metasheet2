import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { DataSourceManager } from './DataSourceManager'
import type { DataSourceScopeKind } from './DataSourceManager'
import {
  isC6WriteTargetConfig,
  isGenericQueryDisabledConfig,
} from './DataSourceManager'
import type { DataSourceConfig, DbValue, QueryOptions, QueryResult, SchemaInfo, TableInfo } from './BaseAdapter'
import { parseSqlServerEndpoint } from '@metasheet/mssql-readonly-utils'
import { SCHEMA_DETAIL_BUDGET_DISABLED } from './schema-detail-budget'
import { readDeadline, remainingReadMs, SqlReadTimeout, waitForRead } from './sql-read-deadline'

const pgTextLookup = Symbol.for('metasheet.data-sources.pgTextLookup')

/**
 * Narrow, READ-ONLY data-source surface handed to the integration plugin so the Data
 * Factory can consume a `data_sources`-registered SQL connection as an import **source**
 * (the `data-source:sql-readonly` bridge — see
 * docs/development/data-factory-sql-data-source-readonly-source-bridge-design-20260601.md).
 *
 * Two invariants make this safe to hand across the host→plugin boundary:
 *  - **Read-only by construction.** There is NO create/update/delete/credential/rotate/connect
 *    method here, so a plugin holding this facade can neither mutate data sources nor read
 *    their secrets. (The locked acceptance test asserts the returned object exposes no such key.)
 *  - **Principal-gated, fail-closed.** Every method requires an owner principal and forwards it
 *    to `DataSourceManager.assertAccess`, so a caller reaches only sources its principal owns.
 *    A missing principal throws — we NEVER substitute a default / system / tenant / admin
 *    identity (that would bypass per-source ownership).
 */
export interface DataSourceReadOnlyFacadeTestResult {
  success: boolean
}

/**
 * The DISPLAY descriptor of one data source: what an operator needs to recognize a connection on
 * a summary screen, and nothing else.
 *
 * Exactly four fields, and none of them is a connection detail: no host, port, database, schema,
 * username, connection string, options or credential state. `status` is the LIVE connection state
 * (`adapter.isConnected()`), not the `data_sources.status` column — the column is written once at
 * creation and does not track reality.
 */
export interface DataSourceDescriptor {
  id: string
  name: string
  type: string
  status: 'connected' | 'disconnected'
}

/** Values-free registration metadata used by the integration binding resolver. */
export interface DataSourceConnectionRegistration {
  id: string
  type: string
  tenantId: string | null
  scopeKind: DataSourceScopeKind
}

export interface ResolveConnectionRegistrationOptions {
  tenantId: string
  workspaceId?: string | null
  principal: string | undefined
  runAs?: 'user' | 'owner' | 'service'
}

/** The only connection material the sealed SQL Server snapshot runtime may receive. */
export interface DataSourceSealedSnapshotConnection {
  connection: {
    database: string
    encrypt: boolean
    instanceName: string | null
    port: number
    server: string
    trustServerCertificate: boolean
  }
  credentials: {
    password: string
    user: string
  }
}

/** Separate from DataSourceReadOnlyFacade because this surface carries secrets. */
export interface DataSourceSealedSnapshotConnectionFacade {
  resolveSqlServerConnection(
    dataSourceId: string,
    options: ResolveConnectionRegistrationOptions
  ): Promise<DataSourceSealedSnapshotConnection>
}

export interface DataSourceReadOnlyFacade {
  /**
   * Resolve canonical connection registration metadata without opening the
   * adapter or touching its config/credentials. This is owner-only and exact
   * tenant scoped; legacy tenantless rows are usable only by a user/owner run.
   */
  resolveConnectionRegistration(
    dataSourceId: string,
    options: ResolveConnectionRegistrationOptions
  ): Promise<DataSourceConnectionRegistration>
  /**
   * Resolve a data source id to its display descriptor, for the 对接总览 hub screen.
   *
   * OWNER-ONLY. The principal carries no platform-admin bypass, including in an organization. The
   * overview shows a NON-admin the connection name a system points at, and #5401 made non-admin
   * data-plane access owner-only, so `describe` must NOT become a side channel that reveals a
   * connection name the same non-admin could not see on `/data-sources`. A non-owner (admin or not)
   * gets the uniform DataSourceUnavailableError — deleted vs not-yours indistinguishable, no
   * existence leak — and the hub card renders 连接:已配置(他人管理) instead of a name. Management
   * visibility (an admin listing every source) stays on the management routes, never here.
   *
   * Read-only in the strongest sense available: it does NOT connect (no `connectDataSource`), does
   * NOT decrypt, and never touches `adapter.getConfig()` — the only object in this layer that
   * carries `connection` and `credentials`. Returns only {id, name, type, status}.
   */
  describe(dataSourceId: string, principal: string | undefined, tenantId?: string): Promise<DataSourceDescriptor>
  /**
   * BIND-TIME ownership probe (referential-delete guard, P2-A): asserts that
   * `principal` may reference this data source in a persisted binding
   * (integration_external_systems.config.dataSourceId) — i.e. the source
   * exists AND the principal OWNS it, the exact authorization every later
   * read through this facade enforces at runtime. Throws the facade's uniform
   * DataSourceUnavailableError (deleted vs not-yours indistinguishable — no
   * existence leak). Deliberately does NOT connect, and does NOT require the
   * source to be read-only: write-gated target bindings reference writable
   * sources.
   */
  assertReferenceable(dataSourceId: string, principal: string | undefined, tenantId?: string): Promise<void>
  test(dataSourceId: string, principal: string | undefined, tenantId?: string): Promise<DataSourceReadOnlyFacadeTestResult>
  getSchema(dataSourceId: string, principal: string | undefined, schema?: string, tenantId?: string): Promise<SchemaInfo>
  getTableInfo(
    dataSourceId: string,
    object: string,
    principal: string | undefined,
    schema?: string,
    tenantId?: string
  ): Promise<TableInfo>
  select(
    dataSourceId: string,
    table: string,
    options: Pick<QueryOptions, 'limit' | 'offset' | 'where' | 'orderBy' | 'cellsAsShown' | 'exactNames' | 'select' | 'deadlineMs'> & { [pgTextLookup]?: object },
    principal: string | undefined,
    // W-5: OMITTED (or false) is byte-identical to this parameter never having existed — every
    // caller that predates it, and every caller that never passes it, behaves exactly as before.
    // `true` is a per-call, B2a-agnostic request for this facade's own hardened-read floors (see
    // `authorize`/`select` below): refuse a sqlserver source configured with requestTimeoutMs=0
    // before opening any connection, and force the existing (#5243) strict-offset-ordering check on
    // for this one read. The facade decides nothing about WHO gets to ask for `true` — that policy
    // lives at the integration-core seam that resolves an armed B2a read's source config.
    strict?: boolean,
    tenantId?: string
  ): Promise<QueryResult<Record<string, DbValue>>>
}

export interface DataSourceWriteFieldPolicy {
  keyFields: string[]
  writableFields: string[]
}

export interface DataSourceWriteFacadeTestResult {
  success: boolean
  capabilityState: {
    readOnly: boolean
    c6WriteTarget: boolean
    genericQueryDisabled: boolean
  }
}

export interface DataSourceWriteOperationResult {
  rowCount: number
  results: Array<QueryResult<Record<string, DbValue>>>
}

export interface DataSourceWriteFacade {
  test(dataSourceId: string, principal: string | undefined, tenantId?: string): Promise<DataSourceWriteFacadeTestResult>
  getSchema(dataSourceId: string, principal: string | undefined, schema?: string, tenantId?: string): Promise<SchemaInfo>
  getTableInfo(
    dataSourceId: string,
    object: string,
    principal: string | undefined,
    schema?: string,
    tenantId?: string
  ): Promise<TableInfo>
  lookupByKey(
    dataSourceId: string,
    object: string,
    key: Record<string, DbValue>,
    policy: DataSourceWriteFieldPolicy,
    principal: string | undefined,
    tenantId?: string
  ): Promise<QueryResult<Record<string, DbValue>>>
  insertRows(
    dataSourceId: string,
    object: string,
    rows: Array<Record<string, DbValue>>,
    policy: DataSourceWriteFieldPolicy,
    principal: string | undefined,
    tenantId?: string
  ): Promise<QueryResult<Record<string, DbValue>>>
  updateRows(
    dataSourceId: string,
    object: string,
    rows: Array<Record<string, DbValue>>,
    policy: DataSourceWriteFieldPolicy,
    principal: string | undefined,
    tenantId?: string
  ): Promise<DataSourceWriteOperationResult>
}

export const MISSING_PRINCIPAL_MESSAGE = 'data source read requires an owner principal (none provided)'
export const DATA_SOURCE_PRINCIPAL_REQUIRED_CODE = 'DATA_SOURCE_PRINCIPAL_REQUIRED'
export const DATA_SOURCE_NOT_FOUND_CODE = 'DATA_SOURCE_NOT_FOUND'
export const DATA_SOURCE_NOT_READ_ONLY_CODE = 'DATA_SOURCE_NOT_READ_ONLY'
export const DATA_SOURCE_NOT_WRITABLE_CODE = 'DATA_SOURCE_NOT_WRITABLE'
export const DATA_SOURCE_NOT_C6_WRITE_TARGET_CODE = 'DATA_SOURCE_NOT_C6_WRITE_TARGET'
export const DATA_SOURCE_QUERY_INVALID_CODE = 'DATA_SOURCE_QUERY_INVALID'
export const DATA_SOURCE_SEALED_SNAPSHOT_CONNECTION_INVALID_CODE =
  'DATA_SOURCE_SEALED_SNAPSHOT_CONNECTION_INVALID'
// W-5: thrown only when a caller opts into `select(..., strict=true)` (see `DataSourceReadOnlyFacade`
// above) AND the resolved source is a `sqlserver` data source configured with
// `connection.requestTimeoutMs=0` ("no timeout" — a legitimate, deliberate mssql convention for the
// general adapter; MSSQLAdapter.ts's `?? 30000` deliberately does not override an explicit 0). This
// facade stays B2a-agnostic: it knows only "a caller demanded a bounded-timeout read and this source
// cannot give it one", never why. The integration-core seam that sets `strict=true` is the one that
// maps this generic code onto its own fixed B2a error vocabulary.
export const DATA_SOURCE_REQUEST_TIMEOUT_DISABLED_CODE = 'DATA_SOURCE_REQUEST_TIMEOUT_DISABLED'

export function writableSourceMessage(dataSourceId: string): string {
  return `data source '${dataSourceId}' is writable; the read-only bridge refuses a writable binding`
}

export function requestTimeoutDisabledMessage(dataSourceId: string): string {
  return (
    `data source '${dataSourceId}' has connection.requestTimeoutMs=0 (no timeout); ` +
    'this read requires a bounded request timeout and refuses to connect'
  )
}

export function writeTargetReadOnlyMessage(dataSourceId: string): string {
  return `data source '${dataSourceId}' is read-only; the C6 write-gated target requires options.readOnly=false`
}

export function writeTargetNotC6Message(dataSourceId: string): string {
  return `data source '${dataSourceId}' is not a C6 write-gated target; c6WriteTarget and genericQueryDisabled must both be true`
}

/**
 * A bound data source is dangling / not visible to the principal — i.e. `assertAccess` or
 * `getDataSource` rejected because the row was deleted OR is not owned by the caller. This is a
 * **config** error (the external-system row points at a source that isn't there for this caller),
 * not a server fault, so it must surface as a clean 4xx rather than a 500.
 *
 * It is a HTTP-agnostic *domain* error (it carries no status) — the integration plugin's central
 * `inferHttpStatus` maps the name to 422 DATA_SOURCE_UNAVAILABLE. We deliberately do NOT name it
 * `*NotFoundError`: the route URL's `:id` addresses the external system (which exists); a 404 there
 * would falsely read as "no such external system" and collide with the genuine system-missing 404.
 *
 * **No-existence-leak invariant preserved.** `assertAccess` throws the SAME uniform "not found"
 * wording for "deleted" and "not yours" so a non-owner cannot learn a source exists; this wrapper
 * re-raises that message **verbatim** (it adds a name/type only, never altering the message), so the
 * deleted-vs-not-mine cases stay indistinguishable to the caller.
 */
export class DataSourceBridgeConfigError extends Error {
  status = 422
  code: string

  constructor(code: string, message: string, name = 'DataSourceBridgeConfigError') {
    super(message)
    this.name = name
    this.code = code
  }
}

export class DataSourceUnavailableError extends DataSourceBridgeConfigError {
  constructor(message: string) {
    super(DATA_SOURCE_NOT_FOUND_CODE, message)
    this.name = 'DataSourceUnavailableError'
  }
}

// ── Refusal reasons: WHY a connection was refused, for the SERVER LOG only (#6067 §5 R1) ────────
// `resolveConnectionRegistration` and the sealed snapshot facade answer about twelve different
// states with one uniform not-found, on purpose: a caller who is not the owner must not learn
// whether an id exists. The cost was that an operator could not tell the states apart either. Every
// refusal of those two entry points now carries exactly ONE word from the closed list below.
//
// What the word may and may not do:
//  - It rides on the thrown error as a NON-ENUMERABLE property under a `Symbol.for` key. It is not a
//    string-keyed `reason` (the integration routes copy `error.reason` into response details), and
//    JSON.stringify, object spread, Object.keys and the routes' `sendError` cannot pick it up. The
//    class, name, code, message and status of every refusal are exactly what they were.
//  - The plugin's connection resolver reads it, checks it against its own copy of this list by exact
//    string, and writes it to the server log. It never reaches an HTTP response.
//
// Equal cost: a refusal decided from caller input alone (principal, tenant, runAs) is thrown before
// the manager is resolved and looks nothing up, exactly as before. Every path that does resolve the
// manager reads the load state of the id ONCE, from memory, before it branches — so which refusal an
// id ends in does not change what ran, and no refusal gains a promise, a database read or a file read.
export const DATA_SOURCE_REFUSAL_REASONS = [
  // decided from caller input, before the manager is resolved
  'principal_missing',
  'tenant_missing',
  'run_as_invalid',
  // the access step (assertAccess / getScope / getDataSource) refused
  'owner_mismatch',
  'not_loaded_credentials_unreadable',
  'not_loaded_unsupported_type',
  'not_loaded_load_failed',
  'not_loaded_absent',
  'load_state_unknown',
  // access passed, the stored scope refused
  'scope_missing',
  'tenant_mismatch',
  'tenantless_scope',
  'tenantless_service',
  // sealed snapshot facade only
  'sealed_run_as_not_user',
  'sealed_type_unsupported',
  'sealed_adapter_unavailable',
  'sealed_not_read_only',
  'sealed_config_unreadable',
  'sealed_connection_not_representable',
] as const
export type DataSourceRefusalReason = typeof DATA_SOURCE_REFUSAL_REASONS[number]

/** Where the reason rides on a refusal. Registered symbol, so the plugin reads the same key. */
export const DATA_SOURCE_REFUSAL_REASON_KEY: unique symbol = Symbol.for('metasheet.dataSource.refusalReason')

// Marks the error and hands the SAME object back. Marking must never change what is thrown: an
// error that cannot take the property (frozen, already marked) goes on exactly as it was.
function withRefusalReason<E>(error: E, reason: DataSourceRefusalReason): E {
  try {
    if (typeof error === 'object' && error !== null) {
      Object.defineProperty(error, DATA_SOURCE_REFUSAL_REASON_KEY, {
        value: reason,
        enumerable: false,
        writable: false,
        configurable: false,
      })
    }
  } catch {
    // unmarked: the resolver logs its fixed word for a refusal without a reason
  }
  return error
}

function unavailable(message: string, reason: DataSourceRefusalReason): DataSourceUnavailableError {
  return withRefusalReason(new DataSourceUnavailableError(message), reason)
}

// The ONE load-state lookup of a resolution: a Map read inside the manager, no database, no promise.
// Guarded, because it is diagnostics: a manager without the accessor, or an accessor that throws,
// costs the word and never the refusal.
function readLoadState(manager: DataSourceManager, dataSourceId: string, tenantId: string): unknown {
  try {
    const accessor = (manager as { getLoadState?: unknown }).getLoadState
    if (typeof accessor !== 'function') return undefined
    return accessor.call(manager, dataSourceId, ...workOrg(tenantId))
  } catch {
    return undefined
  }
}

// The word for a refusal of the access step. `accessGranted` tells a refused owner check from a
// registry read that failed after the owner check had passed.
function accessRefusalReason(loadState: unknown, accessGranted: boolean): DataSourceRefusalReason {
  switch (loadState) {
    case 'loaded':
      return accessGranted ? 'load_state_unknown' : 'owner_mismatch'
    case 'credentials_unreadable':
      return 'not_loaded_credentials_unreadable'
    case 'unsupported_type':
      return 'not_loaded_unsupported_type'
    case 'load_failed':
      return 'not_loaded_load_failed'
    case 'absent':
      return 'not_loaded_absent'
    default:
      return 'load_state_unknown'
  }
}

function requirePrincipal(principal: string | undefined, reason?: DataSourceRefusalReason): string {
  // Fail-closed: a read MUST carry an owner principal. We deliberately do NOT fall back to a
  // default / system / tenant / admin identity — that would bypass per-source ownership.
  if (typeof principal !== 'string' || principal.trim() === '') {
    const refusal = new DataSourceBridgeConfigError(
      DATA_SOURCE_PRINCIPAL_REQUIRED_CODE,
      MISSING_PRINCIPAL_MESSAGE,
      'DataSourcePrincipalRequiredError'
    )
    throw reason === undefined ? refusal : withRefusalReason(refusal, reason)
  }
  return principal
}

function ownerActor(userId: string, tenantId?: string) {
  return isMultiOrgStrict() ? { userId, tenantId: tenantId ?? null } : userId
}

// Keep the existing manager method signatures for compatibility-mode adapters.
function workOrg(tenantId?: string): [] | [string | undefined] {
  return isMultiOrgStrict() ? [tenantId] : []
}

function normalizeOrderBy(orderBy: QueryOptions['orderBy'] | undefined): QueryOptions['orderBy'] | undefined {
  if (orderBy === undefined) return undefined
  if (!Array.isArray(orderBy)) {
    throw new DataSourceBridgeConfigError(
      DATA_SOURCE_QUERY_INVALID_CODE,
      'data source read orderBy must be an array',
      'DataSourceQueryInvalidError'
    )
  }
  if (orderBy.length === 0) return undefined

  return orderBy.map((entry, index) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new DataSourceBridgeConfigError(
        DATA_SOURCE_QUERY_INVALID_CODE,
        `data source read orderBy[${index}] must be an object`,
        'DataSourceQueryInvalidError'
      )
    }
    const column = (entry as { column?: unknown }).column
    const rawDirection = (entry as { direction?: unknown }).direction
    const direction = typeof rawDirection === 'string' ? rawDirection.toLowerCase() : ''
    if (typeof column !== 'string' || column.trim() === '') {
      throw new DataSourceBridgeConfigError(
        DATA_SOURCE_QUERY_INVALID_CODE,
        `data source read orderBy[${index}].column must be a non-empty string`,
        'DataSourceQueryInvalidError'
      )
    }
    if (direction !== 'asc' && direction !== 'desc') {
      throw new DataSourceBridgeConfigError(
        DATA_SOURCE_QUERY_INVALID_CODE,
        `data source read orderBy[${index}].direction must be asc or desc`,
        'DataSourceQueryInvalidError'
      )
    }
    return { column, direction }
  })
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function normalizeObjectName(value: string, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new DataSourceBridgeConfigError(
      DATA_SOURCE_QUERY_INVALID_CODE,
      `${field} must be a non-empty string`,
      'DataSourceQueryInvalidError'
    )
  }
  return value.trim()
}

function normalizeFieldList(fields: string[], field: string): string[] {
  if (!Array.isArray(fields) || fields.length === 0) {
    throw new DataSourceBridgeConfigError(
      DATA_SOURCE_QUERY_INVALID_CODE,
      `${field} must be a non-empty array`,
      'DataSourceQueryInvalidError'
    )
  }
  const seen = new Set<string>()
  const normalized: string[] = []
  fields.forEach((candidate, index) => {
    if (typeof candidate !== 'string' || candidate.trim() === '') {
      throw new DataSourceBridgeConfigError(
        DATA_SOURCE_QUERY_INVALID_CODE,
        `${field}[${index}] must be a non-empty string`,
        'DataSourceQueryInvalidError'
      )
    }
    const name = candidate.trim()
    if (seen.has(name)) {
      throw new DataSourceBridgeConfigError(
        DATA_SOURCE_QUERY_INVALID_CODE,
        `${field} must not contain duplicate fields`,
        'DataSourceQueryInvalidError'
      )
    }
    seen.add(name)
    normalized.push(name)
  })
  return normalized
}

function normalizeWritePolicy(policy: DataSourceWriteFieldPolicy): { keyFields: string[]; writableFields: string[]; allowed: Set<string> } {
  if (!isPlainObject(policy)) {
    throw new DataSourceBridgeConfigError(
      DATA_SOURCE_QUERY_INVALID_CODE,
      'field policy must be an object',
      'DataSourceQueryInvalidError'
    )
  }
  const keyFields = normalizeFieldList(policy.keyFields, 'keyFields')
  const writableFields = normalizeFieldList(policy.writableFields, 'writableFields')
  const overlap = keyFields.find((field) => writableFields.includes(field))
  if (overlap) {
    throw new DataSourceBridgeConfigError(
      DATA_SOURCE_QUERY_INVALID_CODE,
      `keyFields and writableFields must not overlap (${overlap})`,
      'DataSourceQueryInvalidError'
    )
  }
  return { keyFields, writableFields, allowed: new Set([...keyFields, ...writableFields]) }
}

function normalizeKey(
  key: Record<string, DbValue>,
  policy: ReturnType<typeof normalizeWritePolicy>
): Record<string, DbValue> {
  if (!isPlainObject(key)) {
    throw new DataSourceBridgeConfigError(
      DATA_SOURCE_QUERY_INVALID_CODE,
      'key must be an object',
      'DataSourceQueryInvalidError'
    )
  }
  const out: Record<string, DbValue> = {}
  for (const field of policy.keyFields) {
    if (!Object.prototype.hasOwnProperty.call(key, field)) {
      throw new DataSourceBridgeConfigError(
        DATA_SOURCE_QUERY_INVALID_CODE,
        `key.${field} is required`,
        'DataSourceQueryInvalidError'
      )
    }
    out[field] = key[field]
  }
  for (const field of Object.keys(key)) {
    if (!policy.keyFields.includes(field)) {
      throw new DataSourceBridgeConfigError(
        DATA_SOURCE_QUERY_INVALID_CODE,
        `key.${field} is not allowed`,
        'DataSourceQueryInvalidError'
      )
    }
  }
  return out
}

function normalizeWriteRows(
  rows: Array<Record<string, DbValue>>,
  policy: ReturnType<typeof normalizeWritePolicy>
): Array<{ key: Record<string, DbValue>; row: Record<string, DbValue>; data: Record<string, DbValue> }> {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new DataSourceBridgeConfigError(
      DATA_SOURCE_QUERY_INVALID_CODE,
      'rows must be a non-empty array',
      'DataSourceQueryInvalidError'
    )
  }
  return rows.map((row, index) => {
    if (!isPlainObject(row)) {
      throw new DataSourceBridgeConfigError(
        DATA_SOURCE_QUERY_INVALID_CODE,
        `rows[${index}] must be an object`,
        'DataSourceQueryInvalidError'
      )
    }
    for (const field of Object.keys(row)) {
      if (!policy.allowed.has(field)) {
        throw new DataSourceBridgeConfigError(
          DATA_SOURCE_QUERY_INVALID_CODE,
          `rows[${index}].${field} is not in keyFields or writableFields`,
          'DataSourceQueryInvalidError'
        )
      }
    }
    const key: Record<string, DbValue> = {}
    for (const field of policy.keyFields) {
      if (!Object.prototype.hasOwnProperty.call(row, field)) {
        throw new DataSourceBridgeConfigError(
          DATA_SOURCE_QUERY_INVALID_CODE,
          `rows[${index}].${field} is required`,
          'DataSourceQueryInvalidError'
        )
      }
      key[field] = row[field] as DbValue
    }
    const data: Record<string, DbValue> = {}
    for (const field of policy.writableFields) {
      if (Object.prototype.hasOwnProperty.call(row, field)) {
        data[field] = row[field] as DbValue
      }
    }
    if (Object.keys(data).length === 0) {
      throw new DataSourceBridgeConfigError(
        DATA_SOURCE_QUERY_INVALID_CODE,
        `rows[${index}] must include at least one writable field`,
        'DataSourceQueryInvalidError'
      )
    }
    return { key, row: { ...key, ...data }, data }
  })
}

/**
 * Build the read-only facade over the shared DataSourceManager singleton. `getManager` is
 * resolved **lazily inside each call** — the plugin api surface is assembled early in startup,
 * before the db-backed manager singleton is necessarily initialized, so we must not capture the
 * manager at construction time.
 */
export function createDataSourcePluginFacade(
  getManager: () => DataSourceManager
): DataSourceReadOnlyFacade {
  async function resolveRegistration(
    dataSourceId: string,
    options: ResolveConnectionRegistrationOptions | undefined
  ) {
    // The three refusals below are decided from caller input alone. They carry a reason, look
    // nothing up and do not resolve the manager — their cost cannot depend on the id.
    const principal = requirePrincipal(options?.principal, 'principal_missing')
    const tenant = typeof options?.tenantId === 'string' ? options.tenantId : ''
    const requestedTenant = isMultiOrgStrict() ? tenant : tenant.trim()
    if (!requestedTenant.trim()) {
      throw unavailable(`Data source with id '${dataSourceId}' not found`, 'tenant_missing')
    }
    const runAs = options?.runAs ?? 'service'
    if (runAs !== 'user' && runAs !== 'owner' && runAs !== 'service') {
      throw unavailable(`Data source with id '${dataSourceId}' not found`, 'run_as_invalid')
    }
    const manager = getManager()
    // ONE lookup, here, for every path that reaches the manager — before any branch on the id, so
    // no refusal below does more or less than another. Only the access step reads its result.
    const loadState = readLoadState(manager, dataSourceId, requestedTenant)
    let scope
    let adapter
    let accessGranted = false
    try {
      manager.assertAccess(dataSourceId, ownerActor(principal, requestedTenant))
      accessGranted = true
      scope = manager.getScope(dataSourceId, requestedTenant)
      adapter = manager.getDataSource(dataSourceId, requestedTenant)
    } catch (err) {
      throw unavailable(
        err instanceof Error ? err.message : String(err),
        accessRefusalReason(loadState, accessGranted)
      )
    }
    if (!scope) {
      throw unavailable(`Data source with id '${dataSourceId}' not found`, 'scope_missing')
    }
    if (scope.tenantId !== null && scope.tenantId !== requestedTenant) {
      throw unavailable(`Data source with id '${dataSourceId}' not found`, 'tenant_mismatch')
    }
    if (scope.tenantId === null && scope.scopeKind !== 'legacy_private') {
      throw unavailable(`Data source with id '${dataSourceId}' not found`, 'tenantless_scope')
    }
    if (scope.tenantId === null && runAs === 'service') {
      throw unavailable(`Data source with id '${dataSourceId}' not found`, 'tenantless_service')
    }
    return { adapter, manager, scope }
  }

  async function authorize(
    dataSourceId: string, principal: string | undefined, tenantId?: string, strict = false, requireSql = false,
  ) {
    const owner = requirePrincipal(principal)
    const manager = getManager()
    // A dangling / not-visible binding (deleted row OR owner mismatch) is a CONFIG error, not a
    // server fault. assertAccess + getDataSource each have exactly one throw — the uniform
    // "not found" — so wrap just these two and re-raise the message VERBATIM as a named domain
    // error the integration host maps to a clean 4xx (422). Preserving the message keeps the
    // deleted-vs-not-yours cases indistinguishable: no existence leak.
    let adapter
    try {
      // Throws the uniform "not found" on owner mismatch — no existence leak.
      manager.assertAccess(dataSourceId, ownerActor(owner, tenantId))
      adapter = manager.getDataSource(dataSourceId, tenantId)
    } catch (err) {
      throw new DataSourceUnavailableError(err instanceof Error ? err.message : String(err))
    }
    // Read-only-source guard at the choke point: EVERY read method routes through authorize, so a
    // writable data source fails closed here — on getSchema/getTableInfo/select/test alike, not only
    // when testConnection happens to run first. Checked before connecting (it is a config flag).
    if (!adapter.isReadOnly()) {
      throw new DataSourceBridgeConfigError(
        DATA_SOURCE_NOT_READ_ONLY_CODE,
        writableSourceMessage(dataSourceId),
        'DataSourceNotReadOnlyError'
      )
    }
    // W-5 floor 1, `strict` only (default false — byte-identical to before this parameter existed):
    // a sqlserver source with requestTimeoutMs=0 refuses BEFORE the connect a few lines below, so no
    // connection is ever opened for a read that demanded a bounded timeout and cannot get one. Scoped
    // to `type === 'sqlserver'` — MSSQLAdapter's `?? 30000` no-override-on-0 convention is the only
    // place this exposure exists; every other dialect is unaffected regardless of `strict`.
    if (strict) {
      const config = adapter.getConfig()
      if (config.type === 'sqlserver') {
        const requestTimeoutMs = config.connection?.requestTimeoutMs
        if (requestTimeoutMs === 0 || requestTimeoutMs === '0') {
          throw new DataSourceBridgeConfigError(
            DATA_SOURCE_REQUEST_TIMEOUT_DISABLED_CODE,
            requestTimeoutDisabledMessage(dataSourceId),
            'DataSourceRequestTimeoutDisabledError'
          )
        }
      }
    }
    if (requireSql && !adapter.isSqlDialect()) throw new TypeError('Read deadlines require a SQL adapter')
    if (!adapter.isConnected()) {
      await manager.connectDataSource(dataSourceId, ...workOrg(tenantId))
    }
    return { manager, adapter }
  }

  const proofs = new WeakMap<object, {
    adapter: ReturnType<DataSourceManager['getDataSource']>
    dataSourceId: string
    table: string
    column: string
    qualified: string
    principal: string | undefined
    tenantId: string | undefined
  }>()
  const facade: DataSourceReadOnlyFacade = {
    async resolveConnectionRegistration(dataSourceId, options) {
      const { adapter, scope } = await resolveRegistration(dataSourceId, options)
      return {
        id: dataSourceId,
        type: adapter.getType(),
        tenantId: scope.tenantId,
        scopeKind: scope.scopeKind,
      }
    },
    async describe(dataSourceId, principal, tenantId) {
      // Deliberately NOT routed through `authorize`: that helper connects the adapter and enforces
      // the read-only-source guard, both of which are wrong here. Describing a connection must not
      // open one (a summary screen listing ten bridges would otherwise dial ten databases), and a
      // WRITABLE data source bound to a `data-source:sql-write-gated` target is a legitimate thing
      // for that screen to name — refusing it would blank out exactly the row an operator most
      // needs to see. Ownership is still enforced, by the same assertAccess every read uses.
      const owner = requirePrincipal(principal)
      const manager = getManager()
      let adapter
      try {
        manager.assertAccess(dataSourceId, ownerActor(owner, tenantId))
        adapter = manager.getDataSource(dataSourceId, tenantId)
      } catch (err) {
        throw new DataSourceUnavailableError(err instanceof Error ? err.message : String(err))
      }
      return {
        id: dataSourceId,
        name: adapter.getName(),
        type: adapter.getType(),
        status: adapter.isConnected() ? 'connected' : 'disconnected',
      }
    },
    async assertReferenceable(dataSourceId, principal, tenantId) {
      // Existence + ownership ONLY — the same two throws authorize() wraps, with the same uniform
      // message. No read-only requirement (write-gated target bindings use writable sources), no
      // connect (binding metadata must not dial the customer system).
      const owner = requirePrincipal(principal)
      const manager = getManager()
      try {
        manager.assertAccess(dataSourceId, ownerActor(owner, tenantId))
        manager.getDataSource(dataSourceId, tenantId)
      } catch (err) {
        throw new DataSourceUnavailableError(err instanceof Error ? err.message : String(err))
      }
    },
    async test(dataSourceId, principal, tenantId) {
      const { adapter } = await authorize(dataSourceId, principal, tenantId)
      const healthy = await adapter.testConnection()
      // A writable source already failed closed in authorize(); reaching here means read-only.
      return { success: healthy === true }
    },
    async getSchema(dataSourceId, principal, schema, tenantId) {
      const { adapter } = await authorize(dataSourceId, principal, tenantId)
      // Names only, a fixed pair of queries: reading the columns too costs four more per table, and such a
      // listing has timed out on a customer's database. Every entry says `columnsLoaded: false`; a caller
      // reads the columns of the one table it needs with getTableInfo().
      return adapter.getSchema(schema)
    },
    async getTableInfo(dataSourceId, object, principal, schema, tenantId) {
      const { adapter } = await authorize(dataSourceId, principal, tenantId)
      return adapter.getTableInfo(object, schema)
    },
    async select(dataSourceId, table, options, principal, strict, tenantId) {
      const deadline = options.deadlineMs === undefined ? undefined : readDeadline(options.deadlineMs)
      let authorized: Awaited<ReturnType<typeof authorize>>
      try {
        authorized = deadline === undefined
          ? await authorize(dataSourceId, principal, tenantId, strict === true)
          : await waitForRead(authorize(dataSourceId, principal, tenantId, strict === true, true), deadline)
      } catch (error) {
        if (error instanceof SqlReadTimeout) return { data: [], error }
        throw error
      }
      const { manager, adapter } = authorized
      // manager.select enforces the A5 row caps and is read-only; no write path is reachable here.
      const queryOptions: QueryOptions = {
        limit: options.limit,
        offset: options.offset,
      }
      if (options.where && Object.keys(options.where).length > 0) {
        queryOptions.where = options.where
      }
      const orderBy = normalizeOrderBy(options.orderBy)
      if (orderBy) {
        queryOptions.orderBy = orderBy
      }
      if (options.cellsAsShown === true) queryOptions.cellsAsShown = true
      if (options.exactNames === true) queryOptions.exactNames = true
      if (options.select !== undefined) {
        const columns = Array.isArray(options.select) ? [...options.select] : []
        if (!columns.length || !columns.every(column => typeof column === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(column))) {
          throw new TypeError('Invalid SQL read columns')
        }
        queryOptions.select = columns
      }
      // W-5 floor 2, `strict` only: forces MSSQLAdapter's own (#5243) strict-offset-ordering check
      // on for this one call, regardless of what connection.strictOffsetOrdering is configured to.
      // A no-op for every other dialect (nothing else reads this field) and a no-op whenever orderBy
      // is already set or offset is absent/0 — it only ever narrows an offset>0, no-orderBy read.
      if (strict === true) {
        queryOptions.strictOffsetOrdering = true
      }
      if (deadline !== undefined) {
        // manager.select would reconnect a disconnected adapter outside this budget.
        if (manager.getDataSource(dataSourceId, ...workOrg(tenantId)) !== adapter || !adapter.isConnected()) {
          throw new Error('SQL connection changed during authorization')
        }
        try {
          queryOptions.deadlineMs = remainingReadMs(deadline)
        } catch (error) {
          if (error instanceof SqlReadTimeout) return { data: [], error }
          throw error
        }
      }
      const grant = options[pgTextLookup]
      if (grant !== undefined) {
        const proof = proofs.get(grant)
        if (!proof || proof.adapter !== adapter || proof.dataSourceId !== dataSourceId
          || proof.table !== table || proof.principal !== principal || proof.tenantId !== tenantId || options.exactNames
          || !queryOptions.where || !Object.hasOwn(queryOptions.where, proof.column)
          || !['postgres', 'postgresql'].includes(adapter.getType())
          || manager.getDataSource(dataSourceId, ...workOrg(tenantId)) !== adapter || !adapter.isConnected()) {
          throw new Error('SQL connection changed during text lookup')
        }
        // Bind the actual relation even when another pooled session has a different search_path.
        table = proof.qualified
      }
      return manager.select<Record<string, DbValue>>(dataSourceId, table, queryOptions, ...workOrg(tenantId))
    },
  }
  // Internal to an authorized select. Neither a descriptor nor a JSON request can
  // grant a lookup, and a different adapter under the same ID invalidates it.
  Object.defineProperty(facade.select, pgTextLookup, {
    async value(dataSourceId: string, table: string, column: string, principal: string | undefined, strict: boolean, tenantId?: string) {
      const { manager, adapter } = await authorize(dataSourceId, principal, tenantId, strict === true, true)
      if (!['postgres', 'postgresql'].includes(adapter.getType())
        || manager.getDataSource(dataSourceId, ...workOrg(tenantId)) !== adapter || !adapter.isConnected()) {
        throw new Error('SQL connection changed during text lookup')
      }
      const qualified = await adapter.resolveExactTextTable?.(table, column)
      if (!qualified) return null
      const grant = {}
      proofs.set(grant, { adapter, dataSourceId, table, column, qualified, principal, tenantId })
      return grant
    },
  })
  return facade
}

const SEALED_SQL_CONNECTION_FIELDS = new Set([
  'database',
  'encrypt',
  'host',
  'instanceName',
  'port',
  'server',
  'trustServerCertificate',
])
const SEALED_SQL_CREDENTIAL_FIELDS = new Set(['password', 'username'])

function sealedSnapshotConnectionInvalid(field: string, reason?: DataSourceRefusalReason): never {
  const refusal = new DataSourceBridgeConfigError(
    DATA_SOURCE_SEALED_SNAPSHOT_CONNECTION_INVALID_CODE,
    `data source sealed snapshot SQL Server connection field '${field}' is not representable`,
    'DataSourceSealedSnapshotConnectionError'
  )
  throw reason === undefined ? refusal : withRefusalReason(refusal, reason)
}

function requiredSealedString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') sealedSnapshotConnectionInvalid(field)
  // Match BaseAdapter/getStringConfig: preserve the configured string verbatim. The trim above
  // is only an emptiness check; in particular, credentials may intentionally contain whitespace.
  return value
}

function projectSealedSnapshotConnection(config: DataSourceConfig): DataSourceSealedSnapshotConnection {
  if (!isPlainObject(config)) sealedSnapshotConnectionInvalid('config')
  if (!isPlainObject(config.connection)) sealedSnapshotConnectionInvalid('connection')
  if (!isPlainObject(config.credentials)) sealedSnapshotConnectionInvalid('credentials')
  for (const field of Object.keys(config.connection)) {
    if (!SEALED_SQL_CONNECTION_FIELDS.has(field)) sealedSnapshotConnectionInvalid(`connection.${field}`)
  }
  for (const field of Object.keys(config.credentials)) {
    if (!SEALED_SQL_CREDENTIAL_FIELDS.has(field)) sealedSnapshotConnectionInvalid(`credentials.${field}`)
  }

  const connection = config.connection as Record<string, unknown>
  const credentials = config.credentials as Record<string, unknown>
  const database = requiredSealedString(connection.database, 'connection.database')
  const username = requiredSealedString(credentials.username, 'credentials.username')
  const password = requiredSealedString(credentials.password, 'credentials.password')
  if (connection.encrypt !== undefined && typeof connection.encrypt !== 'boolean') {
    sealedSnapshotConnectionInvalid('connection.encrypt')
  }
  if (
    connection.trustServerCertificate !== undefined
    && typeof connection.trustServerCertificate !== 'boolean'
  ) {
    sealedSnapshotConnectionInvalid('connection.trustServerCertificate')
  }
  // MSSQLAdapter does not consume instanceName when it builds its actual pool endpoint. Returning
  // one here would therefore describe a different server than the adapter uses, so fail closed.
  if (
    Object.prototype.hasOwnProperty.call(connection, 'instanceName')
    && connection.instanceName !== null
    && connection.instanceName !== undefined
  ) {
    sealedSnapshotConnectionInvalid('connection.instanceName')
  }
  const instanceName = null

  // Match MSSQLAdapter/getNumberConfig exactly. The shared endpoint parser deliberately coerces
  // numeric strings, but the real adapter ignores them; accepting one here could make sealed and
  // ordinary reads use different ports.
  if (
    Object.prototype.hasOwnProperty.call(connection, 'port')
    && connection.port !== undefined
    && typeof connection.port !== 'number'
  ) {
    sealedSnapshotConnectionInvalid('connection.port')
  }

  let endpoint: { server: string; port?: number }
  try {
    endpoint = parseSqlServerEndpoint({
      host: connection.host,
      server: connection.server,
      port: connection.port,
    })
  } catch {
    sealedSnapshotConnectionInvalid('connection.server/port')
  }
  // A named instance may also be encoded directly in the server string (host\\instance).
  // MSSQLAdapter leaves that form to the driver, while the sealed runtime requires an explicit
  // port-or-instance projection. Defaulting it to TCP 1433 could therefore target a different
  // endpoint, so keep the two paths equivalent by refusing the ambiguous form.
  if (endpoint.server.includes('\\')) {
    sealedSnapshotConnectionInvalid('connection.server')
  }
  const port = endpoint.port ?? 1433
  return Object.freeze({
    connection: Object.freeze({
      database,
      encrypt: connection.encrypt === undefined ? true : connection.encrypt as boolean,
      instanceName,
      port,
      server: endpoint.server,
      trustServerCertificate:
        connection.trustServerCertificate === undefined
          ? true
          : connection.trustServerCertificate as boolean,
    }),
    credentials: Object.freeze({ password, user: username }),
  })
}

/**
 * Secret-bearing capability for the sealed SQL Server snapshot runtime. This is intentionally a
 * separate surface from DataSourceReadOnlyFacade: callers receive only the exact temporary
 * connection projection required by the sealed runtime, never the adapter/config object.
 */
export function createDataSourceSealedSnapshotConnectionFacade(
  getManager: () => DataSourceManager
): DataSourceSealedSnapshotConnectionFacade {
  const registrationFacade = createDataSourcePluginFacade(getManager)
  return {
    async resolveSqlServerConnection(dataSourceId, options) {
      // Decided from caller input alone: a reason, no lookup, the manager is not resolved.
      if (options?.runAs !== 'user') sealedSnapshotConnectionInvalid('runAs', 'sealed_run_as_not_user')
      // A refusal of the registration arrives here already carrying its reason, and the registration
      // did the ONE load-state lookup of this resolution — on the path that passes as well. So the
      // sealed-only refusals below add no lookup of their own: every refusal decided after the
      // manager was consulted has done exactly one.
      const registration = await registrationFacade.resolveConnectionRegistration(dataSourceId, options)
      if (typeof registration.type !== 'string' || registration.type.toLowerCase() !== 'sqlserver') {
        sealedSnapshotConnectionInvalid('type', 'sealed_type_unsupported')
      }
      let adapter
      try {
        adapter = getManager().getDataSource(dataSourceId, options.tenantId)
      } catch (err) {
        throw unavailable(err instanceof Error ? err.message : String(err), 'sealed_adapter_unavailable')
      }
      const adapterType = adapter.getType()
      if (typeof adapterType !== 'string' || adapterType.toLowerCase() !== 'sqlserver') {
        sealedSnapshotConnectionInvalid('type', 'sealed_type_unsupported')
      }
      if (!adapter.isReadOnly()) sealedSnapshotConnectionInvalid('readOnly', 'sealed_not_read_only')
      let config: DataSourceConfig
      try {
        config = adapter.getConfig()
      } catch {
        sealedSnapshotConnectionInvalid('connection', 'sealed_config_unreadable')
      }
      try {
        return projectSealedSnapshotConnection(config)
      } catch (err) {
        // The projection names the offending FIELD in its message, and a field can be a key of the
        // stored configuration. The reason is one fixed word; the error itself goes on unchanged.
        throw withRefusalReason(err, 'sealed_connection_not_representable')
      }
    },
  }
}

export function createDataSourceWritePluginFacade(
  getManager: () => DataSourceManager
): DataSourceWriteFacade {
  async function authorize(dataSourceId: string, principal: string | undefined, tenantId?: string) {
    const owner = requirePrincipal(principal)
    const manager = getManager()
    let adapter
    try {
      manager.assertAccess(dataSourceId, ownerActor(owner, tenantId))
      adapter = manager.getDataSource(dataSourceId, tenantId)
    } catch (err) {
      throw new DataSourceUnavailableError(err instanceof Error ? err.message : String(err))
    }
    if (adapter.isReadOnly()) {
      throw new DataSourceBridgeConfigError(
        DATA_SOURCE_NOT_WRITABLE_CODE,
        writeTargetReadOnlyMessage(dataSourceId),
        'DataSourceNotWritableError'
      )
    }
    const config = adapter.getConfig()
    if (!isC6WriteTargetConfig(config) || !isGenericQueryDisabledConfig(config)) {
      throw new DataSourceBridgeConfigError(
        DATA_SOURCE_NOT_C6_WRITE_TARGET_CODE,
        writeTargetNotC6Message(dataSourceId),
        'DataSourceNotC6WriteTargetError'
      )
    }
    if (!adapter.isConnected()) {
      await manager.connectDataSource(dataSourceId, ...workOrg(tenantId))
    }
    return {
      manager,
      adapter,
      capabilityState: {
        readOnly: adapter.isReadOnly(),
        c6WriteTarget: isC6WriteTargetConfig(config),
        genericQueryDisabled: isGenericQueryDisabledConfig(config),
      },
    }
  }

  return {
    async test(dataSourceId, principal, tenantId) {
      const { adapter, capabilityState } = await authorize(dataSourceId, principal, tenantId)
      const healthy = await adapter.testConnection()
      return { success: healthy === true, capabilityState }
    },
    async getSchema(dataSourceId, principal, schema, tenantId) {
      const { adapter } = await authorize(dataSourceId, principal, tenantId)
      // An adapter lists names only unless asked. This facade asks for the columns as well, without the time
      // budget, which belongs to `GET /:id/schema?includeColumns=1`.
      return adapter.getSchema(schema, { includeColumns: true, budgetMs: SCHEMA_DETAIL_BUDGET_DISABLED })
    },
    async getTableInfo(dataSourceId, object, principal, schema, tenantId) {
      const { adapter } = await authorize(dataSourceId, principal, tenantId)
      return adapter.getTableInfo(object, schema)
    },
    async lookupByKey(dataSourceId, object, key, policy, principal, tenantId) {
      const normalizedObject = normalizeObjectName(object, 'object')
      const normalizedPolicy = normalizeWritePolicy(policy)
      const where = normalizeKey(key, normalizedPolicy)
      const { manager } = await authorize(dataSourceId, principal, tenantId)
      return manager.select<Record<string, DbValue>>(dataSourceId, normalizedObject, {
        limit: 2,
        where,
      }, ...workOrg(tenantId))
    },
    async insertRows(dataSourceId, object, rows, policy, principal, tenantId) {
      const normalizedObject = normalizeObjectName(object, 'object')
      const normalizedPolicy = normalizeWritePolicy(policy)
      const normalizedRows = normalizeWriteRows(rows, normalizedPolicy)
      const { manager } = await authorize(dataSourceId, principal, tenantId)
      return manager.insert<Record<string, DbValue>>(
        dataSourceId,
        normalizedObject,
        normalizedRows.map((entry) => entry.row),
        ...workOrg(tenantId)
      )
    },
    async updateRows(dataSourceId, object, rows, policy, principal, tenantId) {
      const normalizedObject = normalizeObjectName(object, 'object')
      const normalizedPolicy = normalizeWritePolicy(policy)
      const normalizedRows = normalizeWriteRows(rows, normalizedPolicy)
      const { manager } = await authorize(dataSourceId, principal, tenantId)
      const results: Array<QueryResult<Record<string, DbValue>>> = []
      for (const entry of normalizedRows) {
        results.push(await manager.update<Record<string, DbValue>>(
          dataSourceId,
          normalizedObject,
          entry.data,
          entry.key,
          ...workOrg(tenantId)
        ))
      }
      return { rowCount: normalizedRows.length, results }
    },
  }
}

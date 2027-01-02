/**
 * Data Sources REST API Routes
 *
 * Provides API endpoints for managing external data source connections
 * including PostgreSQL and HTTP/REST APIs.
 *
 * V2 Features:
 * - Zod schema validation for all requests
 * - Support for connection pooling and health checks
 * - Secure credential handling (never exposed in responses)
 */

import { randomUUID } from 'node:crypto'
import type { Request, Response } from 'express'
import { Router } from 'express'
import type { Kysely } from 'kysely'
import { z } from 'zod'
import { actingOrgOf, requireActingOrg } from '../org/acting-org'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { rbacGuard } from '../rbac/rbac'
import { listPage, pageOf } from '../util/response'
import { auditLog } from '../audit/audit'
import { Logger } from '../core/logger'
import {
  c6WriteTargetQueryDisabledMessage,
  DATA_SOURCE_C6_WRITE_TARGET_QUERY_DISABLED_CODE,
  DATA_SOURCE_CREDENTIALS_REQUIRED_CODE,
  DATA_SOURCE_LOAD_FAILED_NOT_RESEALABLE_CODE,
  DATA_SOURCE_REFERENCED_BY_EXTERNAL_SYSTEMS_CODE,
  DataSourceManager,
  withDataSourceRequestOrg,
  isGenericQueryDisabledConfig,
  SUPPORTED_DATA_SOURCE_TYPES
} from '../data-adapters/DataSourceManager'
import type { DataSourceActorContext } from '../data-adapters/DataSourceManager'
import type { DataSourceConfig, QueryOptions, QueryResult } from '../data-adapters/BaseAdapter'
import {
  attemptsToClearK3Marker,
  K3_DESTINATION_MARKER_IMMUTABLE,
  K3_DESTINATION_MARKER_IMMUTABLE_MESSAGE,
} from '../data-adapters/k3-destination-write-fence'
import { DATA_SOURCE_DEFAULT_LIMIT, DATA_SOURCE_MAX_ROWS } from '../data-adapters/BaseAdapter'
import { changedSettings, SECRET_MASK, settingsWithoutSecrets } from '../data-adapters/connection-secrets'

const logger = new Logger('DataSourcesRouter')

// Re-seal refusals whose values-free `details` (missing credential KEY names / a load state) reach
// the client on PUT /:id/credentials. A closed set, so no other coded refusal on that route changes
// its body shape.
const RESEAL_DETAIL_CODES: ReadonlySet<string> = new Set([
  DATA_SOURCE_CREDENTIALS_REQUIRED_CODE,
  DATA_SOURCE_LOAD_FAILED_NOT_RESEALABLE_CODE,
])

// A deliberate gate refusal — the outbound-SQL-write arm/provisioning guard, the K3 destination fence —
// throws an Error carrying a numeric `status` and a fixed `code`. Surface those verbatim so the refusal
// reaches the client as its own 4xx (e.g. 403 arm-ahead-of-provisioning) with its coded reason, rather
// than collapsing into a generic 500. The gate's messages are values-free by construction (they carry
// no SQL, host, database, connection string or credential), so echoing the message here is safe.
// Used on the management plane (create / update / rotate) AND the data plane (/query, /select): a
// default-deny write refusal or an arm-binding revocation is a policy answer, not a query failure.
function codedGateRefusal(error: unknown): { status: number; code: string; message: string } | null {
  if (!(error instanceof Error)) return null
  const status = (error as { status?: unknown }).status
  const code = (error as { code?: unknown }).code
  if (typeof status === 'number' && status >= 400 && status < 600 && typeof code === 'string') {
    return { status, code, message: error.message }
  }
  return null
}

/**
 * 2026-09-10 222 PLM 504 — opt-in for the EXPENSIVE schema listing (`?includeColumns=1` / `?detail=full`).
 * Deliberately strict and default-OFF: anything unrecognised (including `includeColumns=0`,
 * `detail=list`, or an array from a repeated query param) means the cheap list-only listing.
 */
export function wantsSchemaColumns(query: Record<string, unknown>): boolean {
  const truthy = (value: unknown): boolean =>
    typeof value === 'string' && ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase())
  if (truthy(query.includeColumns)) return true
  return typeof query.detail === 'string' && query.detail.trim().toLowerCase() === 'full'
}

// A generic (non-coded) data-plane failure must NOT forward the driver's own text to the client:
// mssql / pg / mysql connect and query errors embed host:port, database name and the login that was
// tried (`Failed to connect to SQL Server: ConnectionError: Login failed for user 'x' ... 10.99.99.16:1433`).
// The detail goes to the server log; the client gets a fixed, values-free sentence and can use
// `POST /:id/test`, the one endpoint that deliberately reports the redacted cause.
export const SCHEMA_FAILURE_MESSAGE =
  '读取数据源结构失败，请先「测试连接」查看原因 / Failed to read the data source schema; run "Test connection" for details'
export const TABLE_INFO_FAILURE_MESSAGE =
  '读取数据表信息失败，请先「测试连接」查看原因 / Failed to read the table information; run "Test connection" for details'
export const CONNECT_FAILURE_MESSAGE =
  '连接数据源失败，请先「测试连接」查看原因 / Could not connect the data source; run "Test connection" for details'

// R-41 (docs/development/takeover-beiliao-20260821/decision-register.md) applied to this router: no body, of
// any status, carries what an adapter, a driver or a transport said. Two shapes used to:
//  - the READ RESULT of /query and /select (200). An adapter answers a failed read with its QueryResult whose
//    `error` is the caught value itself: for the HTTP adapter an AxiosError, whose toJSON() serializes the
//    request config (headers built from the stored write-only credentials: Authorization, X-API-Key), the stack
//    and the message; for the SQL adapters the driver error (detail, schema / table / constraint, position).
//    publicReadResult copies the typed QueryResult fields only and answers a failed read with a fixed sentence.
//  - every GENERIC 500 arm answered `error.message`. Each now answers its literal status, its unchanged code and
//    a fixed sentence below. The typed refusals ahead of it (codedGateRefusal, validation, not found) are as
//    they were.
// The server log gets values-free tokens only (logDataSourceFailure).
export const SOURCE_READ_FAILED_CODE = 'SOURCE_READ_FAILED'
export const SOURCE_READ_FAILURE_MESSAGE =
  '读取数据源失败，请先「测试连接」查看原因 / Failed to read from the data source; run "Test connection" for details'

/** The fixed sentence of each generic 500 arm (one per route; the codes are unchanged). */
export const DATA_SOURCE_FAILURE_MESSAGES = Object.freeze({
  list: '读取数据源列表失败 / Failed to list data sources',
  health: '数据源健康检查失败 / Health check failed',
  get: '读取数据源失败 / Failed to get data source',
  create: '创建数据源失败 / Failed to create data source',
  draftTest: '连接测试失败 / Connection test failed',
  update: '更新数据源失败 / Failed to update data source',
  credentials: '更新数据源凭据失败 / Failed to update data source credentials',
  remove: '删除数据源失败 / Failed to remove data source',
  disconnect: '断开数据源失败 / Failed to disconnect',
  test: '连接测试失败 / Connection test failed',
  query: '查询执行失败 / Query execution failed',
  select: '读取数据失败 / Select query failed',
} as const)

/** A class name as the log may carry it: an identifier, nothing else. */
const LOG_CLASS_NAME = /^[A-Za-z_$][A-Za-z0-9_$]{0,63}$/
/** A driver / transport code as the log may carry it: SQLSTATE `42P01`, `ECONNREFUSED`, axios `ERR_BAD_REQUEST`, mysql `ER_…`. */
const LOG_CODE_TOKEN = /^[A-Za-z0-9_]{1,64}$/

function logCodeToken(value: unknown): string | number | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? value : undefined
  return typeof value === 'string' && LOG_CODE_TOKEN.test(value) ? value : undefined
}

/**
 * Server-log line for a failure this router answers with a fixed sentence: the operation (a literal), the data
 * source id the caller addressed, the error's class and its driver / transport codes — each code only when it
 * has the shape of a code (an integer, or a bare token without dots, colons or spaces), so an address, a host,
 * a path or a sentence that a driver put there is dropped. Never the message, the stack, a config or a body.
 */
function logDataSourceFailure(operation: string, dataSourceId: string | undefined, error: unknown): void {
  try {
    const record = error !== null && typeof error === 'object' ? (error as Record<string, unknown>) : undefined
    const ctorName = record ? (record.constructor as { name?: unknown } | undefined)?.name : undefined
    const errorClass = record
      ? (typeof ctorName === 'string' && LOG_CLASS_NAME.test(ctorName) ? ctorName : 'unknown')
      : error === null ? 'null' : typeof error
    const response = record?.response
    const httpStatus = response !== null && typeof response === 'object'
      ? (response as { status?: unknown }).status
      : undefined
    logger.warn(`data source ${operation} failed`, {
      ...(dataSourceId === undefined ? {} : { dataSourceId: dataSourceId.slice(0, 128) }),
      errorClass,
      code: logCodeToken(record?.code),
      errno: logCodeToken(record?.errno),
      sqlState: logCodeToken(record?.sqlState),
      httpStatus: typeof httpStatus === 'number' && Number.isInteger(httpStatus) && httpStatus >= 100 && httpStatus < 600
        ? httpStatus
        : undefined,
    })
  } catch {
    // Logging must never change the answer.
  }
}

type ReadResultMetadata = NonNullable<QueryResult<unknown>['metadata']>

interface PublicReadResult {
  data: unknown[]
  metadata?: ReadResultMetadata
  error?: { code: typeof SOURCE_READ_FAILED_CODE; message: string }
}

/**
 * The body form of an adapter's QueryResult: the TYPED fields, copied by name (an adapter's extra fields do
 * not travel), and a failed read as `{ code: SOURCE_READ_FAILED, message: <fixed sentence> }` instead of the
 * caught value. The rows (`data`) are the read's answer and travel as they are.
 */
function publicReadResult(result: QueryResult<unknown>, operation: 'query' | 'select', dataSourceId: string): PublicReadResult {
  const out: PublicReadResult = { data: result.data }
  const meta = result.metadata
  if (meta) {
    const metadata: ReadResultMetadata = {}
    if (meta.totalCount !== undefined) metadata.totalCount = meta.totalCount
    if (meta.pageCount !== undefined) metadata.pageCount = meta.pageCount
    if (meta.currentPage !== undefined) metadata.currentPage = meta.currentPage
    if (Array.isArray(meta.sources)) {
      metadata.sources = meta.sources.map((source) => ({
        name: source.name,
        ok: source.ok,
        count: source.count,
        // A sub-source's failure text is adapter text too: present → the same fixed sentence.
        ...(source.error ? { error: SOURCE_READ_FAILURE_MESSAGE } : {}),
      }))
    }
    if (Array.isArray(meta.columns)) {
      metadata.columns = meta.columns.map((column) => ({
        name: column.name,
        type: column.type,
        ...(column.nullable === undefined ? {} : { nullable: column.nullable }),
      }))
    }
    out.metadata = metadata
  }
  if (result.error !== undefined && result.error !== null) {
    logDataSourceFailure(operation, dataSourceId, result.error)
    out.error = { code: SOURCE_READ_FAILED_CODE, message: SOURCE_READ_FAILURE_MESSAGE }
  }
  return out
}

/**
 * A3 (data-source-test-error-fidelity.test.ts): the two test routes deliberately show the adapter's REDACTED
 * cause, a string. That contract is unchanged here; this only makes sure nothing but a string reaches
 * `error.message` — any other value (an Error object some adapter or manager path hands back) is answered with
 * the route's fixed sentence instead of being serialized with its config, headers and stack.
 */
function testCauseMessage(cause: unknown, fallback: string): string | undefined {
  if (!cause) return undefined
  return typeof cause === 'string' ? cause : fallback
}

// Zod schemas for request validation
const ConnectionConfigSchema = z.record(z.union([z.string(), z.number(), z.boolean()]))

/** How many connections one request about their health may ask in strict mode. */
const HEALTH_PAGE_SIZE = 20


const DataSourceCreateSchema = z.object({
  id: z.string().min(1, 'ID is required'),
  name: z.string().min(1, 'Name is required'),
  type: z.enum(SUPPORTED_DATA_SOURCE_TYPES, {
    errorMap: () => ({ message: 'Unsupported data source type' })
  }),
  connection: ConnectionConfigSchema,
  options: z.object({
    autoConnect: z.boolean().optional(),
    timeout: z.number().optional(),
    retryAttempts: z.number().optional(),
    // Read-only is the default; set false to permit write SQL via /query.
    readOnly: z.boolean().optional(),
    // C6 external-write target marker. When set, raw /query is disabled even if readOnly=false.
    c6WriteTarget: z.boolean().optional(),
    genericQueryDisabled: z.boolean().optional(),
    // G-4 DESTINATION MARKER. A durable, positive attestation that this source's destination IS the
    // customer K3 database. When true, DataSourceManager refuses EVERY write to it permanently
    // (insert/update/delete/copyData/raw query), no flag can re-enable it. This schema strips unknown
    // option keys, so the marker must be declared here to be settable and to survive persistence;
    // it can only ever make a source MORE restricted (a K3 write is banned by G-4), never less.
    k3Destination: z.boolean().optional(),
    // PLMAdapter runtime options for persisted Yuantus PLM sources.
    apiMode: z.string().optional(),
    tenantId: z.string().optional(),
    orgId: z.string().optional(),
    itemType: z.string().optional()
  }).optional(),
  credentials: z.object({
    username: z.string().optional(),
    password: z.string().optional(),
    apiKey: z.string().optional(),
    token: z.string().optional()
  }).optional(),
  poolConfig: z.object({
    min: z.number().min(0).optional(),
    max: z.number().min(1).optional(),
    idleTimeout: z.number().optional(),
    acquireTimeout: z.number().optional()
  }).optional()
}).superRefine((data, ctx) => {
  // sqlserver: MSSQLAdapter.resolveServerAndPort() already requires connection.host OR
  // connection.server and throws a clear error if both are absent — but only at connect() time.
  // POST /api/data-sources never auto-connects (addDataSource always calls
  // addDataSourceInternal(config, false), regardless of options.autoConnect), so a config missing
  // both today persists successfully and only fails the first time something actually connects
  // (next /select, /query, /test, or a server restart replaying persisted sources). Reject it here
  // instead — this cannot reject any config that would otherwise have worked: it is EXACTLY the
  // adapter's own requirement, just checked earlier.
  if (data.type === 'sqlserver') {
    const host = data.connection?.host
    const server = data.connection?.server
    const hasHost = typeof host === 'string' && host.trim().length > 0
    const hasServer = typeof server === 'string' && server.trim().length > 0
    if (!hasHost && !hasServer) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['connection', 'host'],
        message: 'connection.host (or connection.server) is required for a sqlserver data source'
      })
    }
  }
})

/**
 * What a request says about a source that is not there yet. In strict organization mode the server names it: an id the
 * request brings is not looked at, for the answer to a taken one would say that another organization has it.
 */
function parseNewDataSource(body: unknown) {
  return DataSourceCreateSchema.safeParse(isMultiOrgStrict() ? { ...(body as object), id: `ds-${randomUUID()}` } : body)
}

const DataSourceUpdateSchema = z.object({
  name: z.string().min(1).optional(),
  connection: ConnectionConfigSchema.optional(),
  options: z.object({
    autoConnect: z.boolean().optional(),
    timeout: z.number().optional(),
    retryAttempts: z.number().optional(),
    // Read-only is the default; set false to permit write SQL via /query.
    readOnly: z.boolean().optional(),
    // C6 external-write target marker. When set, raw /query is disabled even if readOnly=false.
    c6WriteTarget: z.boolean().optional(),
    genericQueryDisabled: z.boolean().optional(),
    // G-4 DESTINATION MARKER. A durable, positive attestation that this source's destination IS the
    // customer K3 database. When true, DataSourceManager refuses EVERY write to it permanently
    // (insert/update/delete/copyData/raw query), no flag can re-enable it. This schema strips unknown
    // option keys, so the marker must be declared here to be settable and to survive persistence;
    // it can only ever make a source MORE restricted (a K3 write is banned by G-4), never less.
    k3Destination: z.boolean().optional(),
    // PLMAdapter runtime options for persisted Yuantus PLM sources.
    apiMode: z.string().optional(),
    tenantId: z.string().optional(),
    orgId: z.string().optional(),
    itemType: z.string().optional()
  }).optional(),
  poolConfig: z.object({
    min: z.number().min(0).optional(),
    max: z.number().min(1).optional(),
    idleTimeout: z.number().optional(),
    acquireTimeout: z.number().optional()
  }).optional()
})

const DataSourceCredentialsUpdateSchema = z.object({
  credentials: z.object({
    username: z.string().min(1).optional(),
    password: z.string().min(1).optional(),
    apiKey: z.string().min(1).optional(),
    token: z.string().min(1).optional()
  }).strict()
}).strict()

const QuerySchema = z.object({
  sql: z.string().min(1, 'SQL query is required'),
  params: z.array(z.unknown()).optional()
})

const SelectSchema = z.object({
  table: z.string().min(1, 'Table name is required'),
  select: z.array(z.string()).optional(),
  where: z.record(z.unknown()).optional(),
  orderBy: z.array(z.object({
    column: z.string(),
    direction: z.enum(['asc', 'desc'])
  })).optional(),
  limit: z.number().int().min(1).max(DATA_SOURCE_MAX_ROWS).optional(),
  offset: z.number().int().min(0).optional()
})

// Singleton instance (can be replaced with dependency injection)
let dataSourceManager: DataSourceManager | null = null

function getManager(): DataSourceManager {
  if (!dataSourceManager) {
    dataSourceManager = new DataSourceManager()
  }
  return dataSourceManager
}

export function getDataSourceManager(): DataSourceManager {
  return getManager()
}

/**
 * Bind the shared DataSourceManager singleton to the database and load
 * persisted sources (A0). Call once at startup; route handlers then see a
 * db-backed manager via getManager().
 */
export async function initializeDataSourceManager<DB>(db: Kysely<DB>): Promise<DataSourceManager> {
  const manager = getManager()
  // DataSourceManager is schema-agnostic (Kysely<unknown>); erase the concrete
  // Database schema type at this boundary (Kysely is invariant in its schema).
  await manager.initialize(db as unknown as Kysely<unknown>)
  return manager
}

/**
 * Resolve the authenticated user id for ownership scoping (A0.1).
 * Precedence matches correlation.ts: id, then userId, then sub.
 */
function resolveUserId(req: Request): string | undefined {
  const u = req.user
  if (!u) return undefined
  const raw = u.id ?? u.userId ?? u.sub
  return raw != null ? String(raw) : undefined
}

/**
 * Return only the tenant attached by JWT verification. Do not fall back to
 * req.user.tenantId: tenantless legacy tokens may receive that field from a
 * caller-controlled x-tenant-id compatibility header.
 */
function resolveAuthenticatedTenantId(req: Request): string | undefined {
  const tenantId = req.authenticatedTenantId
  return typeof tenantId === 'string' && tenantId.trim().length > 0 ? tenantId.trim() : undefined
}

/**
 * Resolve the MANAGEMENT actor for this request (the authority model).
 *
 * `platformAdmin` mirrors the rbac global-admin bypass's request-user check
 * (rbac.ts requestUserIsAdmin: role === 'admin' or roles includes 'admin') —
 * the exact tier that already passes every `data_sources:*` rbacGuard on
 * these routes without a table lookup. jwtAuthMiddleware refreshes role data
 * per request, so req.user is the authoritative in-request source. A DB-role
 * admin whose token lacks the admin claim does NOT get the management bypass
 * here (conservative direction: no extra grants beyond the request's claims).
 *
 * Used on MANAGEMENT surfaces only (list/get/test/connect/disconnect/update/
 * rotate/delete). Data-plane routes (/query /select /schema /tables) keep
 * passing the bare user id, which the manager scopes owner-only: management
 * of a connection is not silent access to the customer data behind it.
 */
function resolveActor(req: Request): DataSourceActorContext {
  const u = req.user
  const roles = Array.isArray(u?.roles) ? u.roles.map((r) => String(r ?? '').trim()) : []
  return {
    userId: resolveUserId(req),
    platformAdmin: !!u && (u.role === 'admin' || roles.includes('admin'))
  }
}

/** True when a platform admin is acting on a source owned by someone else. */
function isCrossOwnerAdminAction(actor: DataSourceActorContext, ownerId: string | undefined): boolean {
  return actor.platformAdmin === true && ownerId !== undefined && ownerId !== actor.userId
}

/**
 * Audit a platform admin's action on ANOTHER owner's source (actor + owner,
 * values-free). Owner self-service paths intentionally emit nothing extra
 * here — their audit behavior is unchanged.
 */
async function auditCrossOwnerAdminAction(
  req: Request,
  action: string,
  resourceId: string,
  ownerId: string | undefined,
  extraMeta?: Record<string, unknown>
): Promise<void> {
  await auditLog({
    actorId: req.user?.id?.toString(),
    actorType: 'user',
    action,
    resourceType: 'data_source',
    resourceId,
    meta: { ownerId, crossOwnerAdmin: true, ...extraMeta }
  })
}

/**
 * Conservative read-only SQL classifier for the raw /query path on read-only
 * SQL sources. Allows a single statement starting with SELECT / WITH / EXPLAIN
 * / SHOW; rejects multiple statements and SELECT ... INTO.
 *
 * Best-effort application-layer gate, NOT a sandbox: it does NOT catch
 * data-modifying CTEs (e.g. WITH t AS (DELETE ... RETURNING) SELECT ...) and
 * over-rejects a query led by a comment. The real read-only guarantee must
 * come from connecting the data source with a read-only database account.
 */
export function isReadOnlySql(raw: string): boolean {
  const sql = raw.trim().replace(/;\s*$/, '') // drop a single trailing semicolon
  if (sql.includes(';')) return false // no multiple statements
  if (/\binto\b/i.test(sql)) return false // reject SELECT ... INTO
  return /^\s*(select|with|explain|show)\b/i.test(sql)
}

// Helper to sanitize config for a response or an audit row (remove credentials, also those kept in the connection)
function sanitizeConfig(config: DataSourceConfig): Omit<DataSourceConfig, 'credentials'> & { hasCredentials: boolean } {
  const { credentials, ...rest } = config
  return {
    ...rest,
    connection: settingsWithoutSecrets(config.connection ?? {}),
    ...(config.options ? { options: settingsWithoutSecrets(config.options) } : {}),
    hasCredentials: !!credentials && Object.keys(credentials).length > 0
  }
}

/**
 * Reference counts for a whole READ surface, in ONE pair of grouped queries.
 *
 * Two properties this wrapper exists to hold:
 * - NOT N+1: the counts for every listed source come from a single batched
 *   call, so adding a source adds rows to a GROUP BY, not a round trip.
 * - "unknown" is not "zero": if the count query fails, the listing still
 *   answers (it is the management surface for these sources, and its own data
 *   is intact) but referenceCount is OMITTED for every item. A displayed 0
 *   would read as "safe to delete" — a claim we cannot make when the reference
 *   table did not answer. The authoritative refusal is the DELETE guard, which
 *   recomputes the count server-side and fails closed on the same error.
 *
 * values-free: the result carries integers only — never the name, tenant,
 * owner or config of any referencing external system, and on failure only
 * the SQLSTATE and the id count are logged (an error message here could name
 * referencing rows).
 */
async function referenceCountsForDisplay(
  manager: { countExternalSystemReferencesByIds(ids: readonly string[]): Promise<Map<string, number>> },
  ids: readonly string[]
): Promise<Map<string, number>> {
  if (ids.length === 0) return new Map()
  try {
    return await manager.countExternalSystemReferencesByIds(ids)
  } catch (err) {
    logger.warn('reference count query failed; degrading to unknown for every listed id', {
      sqlstate: (err as { code?: string } | null)?.code ?? 'unknown',
      ids: ids.length,
    })
    return new Map()
  }
}

export function dataSourcesRouter(): Router {
  const router = Router()
  router.use('/api/data-sources', (req, _res, next) => {
    if (!isMultiOrgStrict()) return next()
    return withDataSourceRequestOrg(actingOrgOf(req), next)
  })

  /**
   * GET /api/data-sources
   * List all configured data sources
   */
  router.get('/api/data-sources', rbacGuard('data_sources', 'read'), async (req: Request, res: Response) => {
    try {
      const userId = resolveUserId(req)
      if (!userId) {
        return res.status(401).json({
          ok: false,
          error: { code: 'UNAUTHENTICATED', message: 'Authentication required' }
        })
      }
      const manager = getManager()
      const actor = resolveActor(req)
      // Platform admins can manage all sources in scope, owners only their own.
      const page = listPage(req.query)
      const visible = manager.listDataSources({ actor })
      const { rows: sources, hasMore } = isMultiOrgStrict() ? pageOf(visible.slice(page.offset), page) : { rows: visible, hasMore: undefined }
      // ONE grouped count for the whole page (never one query per row). The
      // integer is management metadata like `connected`/`ownerId`: it says HOW
      // MANY integration bindings point here, never WHICH ones.
      const referenceCounts = await referenceCountsForDisplay(manager, sources.map((s) => s.id))
      const items = sources.map((source) => {
        const referenceCount = referenceCounts.get(source.id)
        // Omitted, not 0, when unknown — see referenceCountsForDisplay.
        return referenceCount === undefined ? source : { ...source, referenceCount }
      })
      // Sources that exist but FAILED TO LOAD (#6079): a SIBLING of `items`, never inside it, so no
      // consumer that treats an `items` entry as a usable source can receive one. Same visibility
      // as `items` (stored owner, or platform admin). Omitted when empty: for every caller with
      // nothing to see, the body stays byte-identical to what it was before this field existed.
      // Strict mode: the same page of both lists, and each says on its own whether more of it follows.
      const failures = manager.listLoadFailedDataSources({ actor })
      const { rows: loadFailed, hasMore: loadFailedHasMore } = isMultiOrgStrict()
        ? pageOf(failures.slice(page.offset), page) : { rows: failures, hasMore: undefined }
      return res.json({
        ok: true,
        data: {
          items,
          total: visible.length,
          ...(hasMore === undefined ? {} : { hasMore }),
          ...(loadFailed.length > 0 ? { loadFailed } : {}),
          ...(loadFailedHasMore === undefined || failures.length === 0 ? {} : { loadFailedTotal: failures.length, loadFailedHasMore })
        }
      })
    } catch (error) {
      logDataSourceFailure('list', undefined, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: DATA_SOURCE_FAILURE_MESSAGES.list
        }
      })
    }
  })

  /**
   * GET /api/data-sources/health
   * Get health status of the caller's data sources
   *
   * Keep this route before /api/data-sources/:id. Otherwise Express treats
   * "health" as a data-source id and the endpoint becomes unreachable.
   */
  router.get('/api/data-sources/health', rbacGuard('data_sources', 'read'), async (req: Request, res: Response) => {
    try {
      const userId = resolveUserId(req)
      if (!userId) {
        return res.status(401).json({
          ok: false,
          error: { code: 'UNAUTHENTICATED', message: 'Authentication required' }
        })
      }

      const manager = getManager()
      // Health has the same visibility as the listing.
      // Strict mode: every answer waits for connections of others' making, so one request asks a few, all at once.
      const page = isMultiOrgStrict() ? listPage(req.query, HEALTH_PAGE_SIZE) : undefined
      const healthMap = await manager.healthCheck({ actor: resolveActor(req) }, page)

      const health: Array<{
        id: string
        connected: boolean
        responsive: boolean
        latency?: number
      }> = []

      healthMap.forEach((status, id) => {
        health.push({ id, ...status })
      })

      return res.json({
        ok: true,
        data: {
          items: health,
          timestamp: new Date().toISOString()
        }
      })
    } catch (error) {
      logDataSourceFailure('health', undefined, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: DATA_SOURCE_FAILURE_MESSAGES.health
        }
      })
    }
  })

  /**
   * GET /api/data-sources/:id
   * Get details of a specific data source
   */
  router.get('/api/data-sources/:id', rbacGuard('data_sources', 'read'), async (req: Request, res: Response) => {
    try {
      const manager = getManager()
      const actor = resolveActor(req)
      manager.assertAccess(req.params.id, actor)
      const adapter = manager.getDataSource(req.params.id)
      const config = adapter.getConfig()
      const ownerId = manager.getScope(req.params.id)?.ownerId

      if (isCrossOwnerAdminAction(actor, ownerId)) {
        await auditCrossOwnerAdminAction(req, 'read', req.params.id, ownerId)
      }

      // Same batched helper with a single id, so detail and listing can never
      // disagree about what "referenced" means.
      const referenceCount = (await referenceCountsForDisplay(manager, [req.params.id])).get(req.params.id)

      return res.json({
        ok: true,
        data: {
          ...sanitizeConfig(config),
          ownerId,
          connected: adapter.isConnected(),
          ...(referenceCount === undefined ? {} : { referenceCount })
        }
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('not found')) {
        return res.status(404).json({
          ok: false,
          error: { code: 'NOT_FOUND', message: `Data source '${req.params.id}' not found` }
        })
      }
      logDataSourceFailure('get', req.params.id, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: DATA_SOURCE_FAILURE_MESSAGES.get
        }
      })
    }
  })

  /**
   * POST /api/data-sources
   * Create a new data source configuration
   */
  router.post('/api/data-sources', rbacGuard('data_sources', 'write'), async (req: Request, res: Response) => {
    const parse = parseNewDataSource(req.body)
    if (!parse.success) {
      return res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parse.error.errors.map(e => `${e.path.join('.')}: ${e.message}`).join('; ')
        }
      })
    }

    try {
      const userId = resolveUserId(req)
      if (!userId) {
        return res.status(401).json({
          ok: false,
          error: { code: 'UNAUTHENTICATED', message: 'Authentication required' }
        })
      }
      const tenantId = resolveAuthenticatedTenantId(req)
      if (!tenantId) {
        return res.status(401).json({
          ok: false,
          error: { code: 'AUTHENTICATED_TENANT_REQUIRED', message: 'Authenticated tenant context required' }
        })
      }
      const manager = getManager()
      const config = parse.data as DataSourceConfig
      // Tenant authority comes only from the verified JWT claim. Never accept
      // a body/options tenantId or req.user.tenantId (which can be populated by
      // the legacy x-tenant-id compatibility header).
      const adapter = await manager.addDataSource(config, {
        ownerId: userId,
        tenantId,
        scopeKind: 'private'
      })

      await auditLog({
        actorId: req.user?.id?.toString(),
        actorType: 'user',
        action: 'create',
        resourceType: 'data_source',
        resourceId: config.id,
        meta: { name: config.name, type: config.type }
      })

      return res.status(201).json({
        ok: true,
        data: {
          ...sanitizeConfig(config),
          connected: adapter.isConnected()
        }
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('already exists')) {
        return res.status(409).json({
          ok: false,
          error: { code: 'CONFLICT', message: error.message }
        })
      }
      const coded = codedGateRefusal(error)
      if (coded) {
        return res.status(coded.status).json({ ok: false, error: { code: coded.code, message: coded.message } })
      }
      logDataSourceFailure('create', parse.data.id, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: DATA_SOURCE_FAILURE_MESSAGES.create
        }
      })
    }
  })

  /**
   * POST /api/data-sources/test
   * test-before-save (design-lock 2026-06-17): ephemeral connection test for the create /
   * credential-rotation form. Accepts the create-payload shape, runs a transient connection test
   * via DataSourceManager.testEphemeralConnection (persists nothing, registers nothing), and returns
   * a RESULT-ONLY body — it never echoes back the submitted config / connection / credentials.
   * rbac `write`: supplying arbitrary connection params + actively dialing out is a write-tier
   * capability (matches create, and narrows the caller set vs `read`).
   * Route placement: `/test` is single-segment and there is no bare `POST /:id`, so it cannot collide
   * with the two-segment `/:id/*` routes; it is grouped with create for clarity.
   */
  router.post('/api/data-sources/test', rbacGuard('data_sources', 'write'), async (req: Request, res: Response) => {
    const parse = parseNewDataSource(req.body)
    if (!parse.success) {
      return res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parse.error.errors.map(e => `${e.path.join('.')}: ${e.message}`).join('; ')
        }
      })
    }

    try {
      const userId = resolveUserId(req)
      if (!userId) {
        return res.status(401).json({
          ok: false,
          error: { code: 'UNAUTHENTICATED', message: 'Authentication required' }
        })
      }
      const manager = getManager()
      const config = parse.data as DataSourceConfig
      if (isMultiOrgStrict() && !requireActingOrg(req, res)) return
      const result = await manager.testEphemeralConnection(config)
      // Audit the dial-out attempt (values-free: id/name/type + outcome only — never connection/creds).
      // This is a write-tier capability that connects to an arbitrary host, so it leaves a probe trail.
      await auditLog({
        actorId: req.user?.id?.toString(),
        actorType: 'user',
        action: 'test',
        resourceType: 'data_source',
        resourceId: config.id,
        meta: { name: config.name, type: config.type, success: result.success },
      })
      // RESULT-ONLY surface (design-lock 钉子②): success / latency / redacted error — NEVER echo the
      // submitted config, connection, or credentials back to the caller.
      const cause = testCauseMessage(result.error, DATA_SOURCE_FAILURE_MESSAGES.draftTest)
      return res.json({
        ok: true,
        data: {
          success: result.success,
          ...(typeof result.latency === 'number' ? { latency: `${result.latency}ms` } : {}),
          ...(cause !== undefined ? { error: { message: cause } } : {})
        }
      })
    } catch (error) {
      // Defensive: the Zod enum rejects unknown types with a 400 before the helper runs; this maps the
      // helper's "unsupported type" throw (a registered type with no adapter) to 400 too, not a 500.
      if (error instanceof Error && error.message.toLowerCase().includes('unsupported data source type')) {
        return res.status(400).json({
          ok: false,
          error: { code: 'VALIDATION_ERROR', message: error.message }
        })
      }
      logDataSourceFailure('draft test', parse.data.id, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'TEST_FAILED',
          message: DATA_SOURCE_FAILURE_MESSAGES.draftTest
        }
      })
    }
  })

  /**
   * PUT /api/data-sources/:id
   * Update data source configuration (requires reconnect)
   */
  router.put('/api/data-sources/:id', rbacGuard('data_sources', 'write'), async (req: Request, res: Response) => {
    const parse = DataSourceUpdateSchema.safeParse(req.body)
    if (!parse.success) {
      return res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parse.error.errors.map(e => `${e.path.join('.')}: ${e.message}`).join('; ')
        }
      })
    }

    try {
      const manager = getManager()
      const id = req.params.id
      const actor = resolveActor(req)
      manager.assertAccess(id, actor)

      const existing = manager.getDataSource(id)
      const oldConfig = existing.getConfig()
      const scope = manager.getScope(id)

      // G-4 MARKER DURABILITY (P1). The k3Destination marker is set-once: a config edit may not clear
      // or unset it. This is the #5401 config-edit vector — {options:{k3Destination:false}} would
      // deep-merge and silently drop the marker, contradicting the non-overridable guarantee. Refuse
      // with a coded error (the manager also force-preserves it as a belt-and-suspenders net).
      if (attemptsToClearK3Marker(oldConfig.options, parse.data.options)) {
        return res.status(403).json({
          ok: false,
          error: { code: K3_DESTINATION_MARKER_IMMUTABLE, message: K3_DESTINATION_MARKER_IMMUTABLE_MESSAGE }
        })
      }

      // The user and password in an address are shown as ***. They do not go along to another address.
      const connection = changedSettings(oldConfig.connection, parse.data.connection ?? {})
      const options = changedSettings(oldConfig.options ?? {}, parse.data.options ?? {})
      const masked = Object.entries({ connection, options }).flatMap(([part, changed]) =>
        Object.keys(changed).filter((name) => String(changed[name]).includes(SECRET_MASK)).map((name) => `${part}.${name}`))
      if (masked.length > 0) {
        return res.status(400).json({
          ok: false,
          error: {
            code: 'VALIDATION_ERROR',
            message: `${masked[0]}: ${SECRET_MASK} stands for a stored credential. Enter the credential itself to change this setting.`
          }
        })
      }

      const newConfig: DataSourceConfig = {
        ...oldConfig,
        ...parse.data,
        // Deep-merge nested config: a partial update must NOT wipe sibling keys. For `connection`
        // this is security-sensitive — an edit UI that re-sends connection with only {host,port,
        // database} would otherwise drop encrypt / trustServerCertificate / tlsMinVersion / tlsCiphers
        // / legacyTls / timeouts (weakening cert validation or breaking legacy TLS). Removing a
        // connection key requires an explicit delete, not a partial PUT.
        connection: { ...oldConfig.connection, ...connection },
        options: { ...oldConfig.options, ...options },
        poolConfig: { ...oldConfig.poolConfig, ...parse.data.poolConfig },
        id // Preserve original ID
      }

      // Atomic update: persists first, swaps the adapter only on success, and
      // preserves ownership — an admin editing another owner's source must
      // NOT become its owner. A failed update leaves the original intact.
      const adapter = await manager.updateDataSource(id, newConfig, {
        ownerId: scope?.ownerId ?? resolveUserId(req)!,
        workspaceId: scope?.workspaceId ?? undefined
      })

      await auditLog({
        actorId: req.user?.id?.toString(),
        actorType: 'user',
        action: 'update',
        resourceType: 'data_source',
        resourceId: id,
        meta: {
          ownerId: scope?.ownerId,
          ...(isCrossOwnerAdminAction(actor, scope?.ownerId) ? { crossOwnerAdmin: true } : {}),
          before: sanitizeConfig(oldConfig),
          after: sanitizeConfig(newConfig)
        }
      })

      return res.json({
        ok: true,
        data: {
          ...sanitizeConfig(newConfig),
          connected: adapter.isConnected()
        }
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('not found')) {
        return res.status(404).json({
          ok: false,
          error: { code: 'NOT_FOUND', message: `Data source '${req.params.id}' not found` }
        })
      }
      const coded = codedGateRefusal(error)
      if (coded) {
        return res.status(coded.status).json({ ok: false, error: { code: coded.code, message: coded.message } })
      }
      logDataSourceFailure('update', req.params.id, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: DATA_SOURCE_FAILURE_MESSAGES.update
        }
      })
    }
  })

  /**
   * PUT /api/data-sources/:id/credentials
   * Rotate write-only credentials. Non-secret config updates stay on PUT /:id.
   *
   * Also the ONE route that addresses a source which exists but FAILED TO LOAD (#6079): for such an
   * id, the stored owner or a platform admin can re-seal an unreadable credential in place (see
   * DataSourceManager.resealLoadFailedDataSource). Every other id-addressed route keeps answering
   * 404 for a load-failed id.
   */
  router.put('/api/data-sources/:id/credentials', rbacGuard('data_sources', 'write'), async (req: Request, res: Response) => {
    const parse = DataSourceCredentialsUpdateSchema.safeParse(req.body)
    if (!parse.success) {
      return res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parse.error.errors.map(e => `${e.path.join('.')}: ${e.message}`).join('; ')
        }
      })
    }
    const changedCredentialKeys = Object.keys(parse.data.credentials)
    if (changedCredentialKeys.length === 0) {
      return res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'credentials: at least one credential field is required'
        }
      })
    }

    try {
      const manager = getManager()
      const id = req.params.id
      const actor = resolveActor(req)

      // ONE access decision for both kinds of id, FIRST, synchronously and from memory only. A
      // non-owner non-admin of a load-failed id and anyone naming a nonexistent id run the SAME
      // lookups to the SAME "not found" (→ the same 404 body below): no database statement, no
      // audit row, no extra work on either path (existence non-disclosure, incl. timing).
      const target = manager.resolveCredentialRouteTarget(id, actor)

      // RE-SEAL BRANCH (#6079): the id is not loaded but its row failed to load, and the actor is
      // its stored owner or a platform admin. Loaded ids never enter this branch — their behavior
      // is unchanged below.
      if (target === 'load_failed') {
        const resealed = await manager.resealLoadFailedDataSource(id, parse.data.credentials, actor)
        await auditLog({
          actorId: req.user?.id?.toString(),
          actorType: 'user',
          action: 'update_credentials',
          resourceType: 'data_source',
          resourceId: id,
          meta: {
            resealed: true,
            loadState: resealed.priorLoadState,
            restartRequired: resealed.restartRequired,
            changedCredentialKeys,
            ownerId: resealed.ownerId,
            ...(isCrossOwnerAdminAction(actor, resealed.ownerId ?? undefined) ? { crossOwnerAdmin: true } : {})
          }
        })
        return res.json({
          ok: true,
          data: {
            ...sanitizeConfig(resealed.config),
            connected: resealed.connected,
            resealed: true,
            restartRequired: resealed.restartRequired
          }
        })
      }

      manager.assertAccess(id, actor)

      const existing = manager.getDataSource(id)
      const oldConfig = existing.getConfig()
      const scope = manager.getScope(id)

      const newConfig: DataSourceConfig = {
        ...oldConfig,
        credentials: {
          ...oldConfig.credentials,
          ...parse.data.credentials
        },
        id
      }

      // Rotation stays WRITE-ONLY for every tier: an admin can set new
      // credentials but no response surface ever returns credential values.
      const adapter = await manager.updateDataSource(id, newConfig, {
        ownerId: scope?.ownerId ?? resolveUserId(req)!,
        workspaceId: scope?.workspaceId ?? undefined
      })

      await auditLog({
        actorId: req.user?.id?.toString(),
        actorType: 'user',
        action: 'update_credentials',
        resourceType: 'data_source',
        resourceId: id,
        meta: {
          ownerId: scope?.ownerId,
          ...(isCrossOwnerAdminAction(actor, scope?.ownerId) ? { crossOwnerAdmin: true } : {}),
          changedCredentialKeys,
          before: sanitizeConfig(oldConfig),
          after: sanitizeConfig(newConfig)
        }
      })

      return res.json({
        ok: true,
        data: {
          ...sanitizeConfig(newConfig),
          connected: adapter.isConnected()
        }
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('not found')) {
        return res.status(404).json({
          ok: false,
          error: { code: 'NOT_FOUND', message: `Data source '${req.params.id}' not found` }
        })
      }
      const coded = codedGateRefusal(error)
      if (coded) {
        // The re-seal refusals carry values-free `details` (key NAMES / a load state) the client
        // needs; every other coded refusal on this route keeps its pre-existing body shape.
        const details = RESEAL_DETAIL_CODES.has(coded.code) ? (error as { details?: unknown }).details : undefined
        return res.status(coded.status).json({
          ok: false,
          error: {
            code: coded.code,
            message: coded.message,
            ...(details && typeof details === 'object' ? { details } : {})
          }
        })
      }
      logDataSourceFailure('credential update', req.params.id, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: DATA_SOURCE_FAILURE_MESSAGES.credentials
        }
      })
    }
  })

  /**
   * DELETE /api/data-sources/:id
   * Remove a data source configuration.
   *
   * Referential guard: a source referenced by any integration external system
   * (canonical connection_id, or an owner-attributed legacy config.dataSourceId)
   * refuses deletion with a coded 409 naming the reference COUNT (never the
   * referencing config), so an external system's binding cannot be silently
   * dangled. There is NO force bypass (owner ruling 2026-09-20, ①): a
   * `?force=true` query is ignored for every tier — admins included — and the
   * answer is the same 409; the operator unbinds the external systems first.
   * The former admin-only-force 403 code no longer exists.
   *
   * Three layers, outermost first: this ADVISORY pre-count on the autocommit
   * connection (shapes the 409 with the count), the manager's own count inside
   * its FOR UPDATE delete transaction (the gate), and the database's
   * live-connection foreign key, which refuses the soft delete itself while a
   * canonical binding exists (mapped by the manager to the same 409).
   */
  router.delete('/api/data-sources/:id', rbacGuard('data_sources', 'write'), async (req: Request, res: Response) => {
    try {
      const manager = getManager()
      const id = req.params.id
      const actor = resolveActor(req)
      // Access first: a non-owner non-admin gets the uniform 404 before any
      // referential detail can leak existence.
      manager.assertAccess(id, actor)

      // Get config before removal for audit
      const adapter = manager.getDataSource(id)
      const config = adapter.getConfig()
      const ownerId = manager.getScope(id)?.ownerId

      const referenceCount = await manager.countExternalSystemReferences(id)
      if (referenceCount > 0) {
        return res.status(409).json({
          ok: false,
          error: {
            code: DATA_SOURCE_REFERENCED_BY_EXTERNAL_SYSTEMS_CODE,
            message: `Data source '${id}' is referenced by ${referenceCount} external system(s); unbind them first — 请先解绑 ${referenceCount} 个外部系统。Deleting a referenced source is refused; force=true is no longer accepted.`,
            details: { referenceCount }
          }
        })
      }

      // Durable-first removal (PERM-04): the manager writes the row FIRST and only then
      // clears memory, and it re-runs the referential count itself inside its transaction.
      // Nothing from the request can relax that check.
      await manager.removeDataSource(id)

      await auditLog({
        actorId: req.user?.id?.toString(),
        actorType: 'user',
        action: 'delete',
        resourceType: 'data_source',
        resourceId: id,
        meta: {
          ...sanitizeConfig(config),
          ownerId,
          ...(isCrossOwnerAdminAction(actor, ownerId) ? { crossOwnerAdmin: true } : {})
        }
      })

      return res.json({
        ok: true,
        data: { id, removed: true }
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('not found')) {
        return res.status(404).json({
          ok: false,
          error: { code: 'NOT_FOUND', message: `Data source '${req.params.id}' not found` }
        })
      }
      // The manager's own durable-first refusals (referential 409 on a TOCTOU race or from the
      // database's live-connection FK, and the values-free DATA_SOURCE_DELETE_NOT_PERSISTED when
      // the row write fails) keep their code and status instead of collapsing into a generic 500
      // that reads like a partial delete. The referential 409 also keeps its `details`
      // (`referenceCount`, a number or null) so the client sees the same shape as the pre-count's.
      const coded = codedGateRefusal(error)
      if (coded) {
        const details = (error as { details?: unknown }).details
        return res.status(coded.status).json({
          ok: false,
          error: {
            code: coded.code,
            message: coded.message,
            ...(details && typeof details === 'object' ? { details } : {})
          }
        })
      }
      logDataSourceFailure('remove', req.params.id, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: DATA_SOURCE_FAILURE_MESSAGES.remove
        }
      })
    }
  })

  /**
   * POST /api/data-sources/:id/connect
   * Establish connection to data source
   */
  router.post('/api/data-sources/:id/connect', rbacGuard('data_sources', 'write'), async (req: Request, res: Response) => {
    try {
      const manager = getManager()
      const id = req.params.id
      const actor = resolveActor(req)
      manager.assertAccess(id, actor)

      const connectOwnerId = manager.getScope(id)?.ownerId
      if (isCrossOwnerAdminAction(actor, connectOwnerId)) {
        await auditCrossOwnerAdminAction(req, 'connect', id, connectOwnerId)
      }

      await manager.connectDataSource(id)
      const adapter = manager.getDataSource(id)

      return res.json({
        ok: true,
        data: {
          id,
          connected: adapter.isConnected()
        }
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('not found')) {
        return res.status(404).json({
          ok: false,
          error: { code: 'NOT_FOUND', message: `Data source '${req.params.id}' not found` }
        })
      }
      // A connect-on-demand refusal from DataSourceManager.connectDataSource arrives here as a coded
      // 503 SOURCE_UNAVAILABLE (as do the arm-binding / provisioning / K3 gates). Surface it with its
      // own status+code, exactly as /query and /select do, instead of collapsing it into a 500 that
      // echoed the driver text.
      const coded = codedGateRefusal(error)
      if (coded) {
        return res.status(coded.status).json({ ok: false, error: { code: coded.code, message: coded.message } })
      }
      console.error(`[data-sources] connect failed for ${req.params.id}`, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'CONNECTION_ERROR',
          message: CONNECT_FAILURE_MESSAGE
        }
      })
    }
  })

  /**
   * POST /api/data-sources/:id/disconnect
   * Close connection to data source
   */
  router.post('/api/data-sources/:id/disconnect', rbacGuard('data_sources', 'write'), async (req: Request, res: Response) => {
    try {
      const manager = getManager()
      const id = req.params.id
      const actor = resolveActor(req)
      manager.assertAccess(id, actor)

      const disconnectOwnerId = manager.getScope(id)?.ownerId
      if (isCrossOwnerAdminAction(actor, disconnectOwnerId)) {
        await auditCrossOwnerAdminAction(req, 'disconnect', id, disconnectOwnerId)
      }

      await manager.disconnectDataSource(id)

      return res.json({
        ok: true,
        data: { id, connected: false }
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('not found')) {
        return res.status(404).json({
          ok: false,
          error: { code: 'NOT_FOUND', message: `Data source '${req.params.id}' not found` }
        })
      }
      logDataSourceFailure('disconnect', req.params.id, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'INTERNAL_ERROR',
          message: DATA_SOURCE_FAILURE_MESSAGES.disconnect
        }
      })
    }
  })

  /**
   * GET /api/data-sources/:id/test
   * Test connection to data source
   */
  router.get('/api/data-sources/:id/test', rbacGuard('data_sources', 'read'), async (req: Request, res: Response) => {
    try {
      const manager = getManager()
      const id = req.params.id
      const actor = resolveActor(req)
      manager.assertAccess(id, actor)
      const startTime = Date.now()

      const result = await manager.testConnection(id)
      const latency = Date.now() - startTime

      const testOwnerId = manager.getScope(id)?.ownerId
      if (isCrossOwnerAdminAction(actor, testOwnerId)) {
        await auditCrossOwnerAdminAction(req, 'test', id, testOwnerId, { success: result.success })
      }

      // A3: keep request-layer ok:true (a completed test is a successful request); the connection
      // outcome is data.success, with a redacted cause in data.error.message on failure.
      const cause = testCauseMessage(result.error, DATA_SOURCE_FAILURE_MESSAGES.test)
      return res.json({
        ok: true,
        data: {
          id,
          success: result.success,
          latency: `${latency}ms`,
          ...(cause !== undefined ? { error: { message: cause } } : {})
        }
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('not found')) {
        return res.status(404).json({
          ok: false,
          error: { code: 'NOT_FOUND', message: `Data source '${req.params.id}' not found` }
        })
      }
      logDataSourceFailure('test', req.params.id, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'TEST_FAILED',
          message: DATA_SOURCE_FAILURE_MESSAGES.test
        }
      })
    }
  })

  /**
   * POST /api/data-sources/:id/query
   * Execute raw SQL query (with caution)
   */
  router.post('/api/data-sources/:id/query', rbacGuard('data_sources', 'execute'), async (req: Request, res: Response) => {
    const parse = QuerySchema.safeParse(req.body)
    if (!parse.success) {
      return res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parse.error.errors.map(e => `${e.path.join('.')}: ${e.message}`).join('; ')
        }
      })
    }

    try {
      const manager = getManager()
      // DATA PLANE: deliberately the bare-user-id (owner-only) actor shape.
      // Managing a connection (test/fix/rotate/delete) is an admin capability;
      // reading the customer data BEHIND it is not — an admin gets the same
      // uniform 404 as any non-owner on /query, /select, /schema and /tables.
      manager.assertAccess(req.params.id, resolveUserId(req))
      const { sql, params } = parse.data

      // A-RO: enforce read-only at the raw query path. SQL sources get a
      // SELECT-only classifier; non-SQL sources have the raw path disabled
      // entirely when read-only (a SQL classifier doesn't apply to them).
      const adapter = manager.getDataSource(req.params.id)
      if (isGenericQueryDisabledConfig(adapter.getConfig())) {
        return res.status(403).json({
          ok: false,
          error: {
            code: DATA_SOURCE_C6_WRITE_TARGET_QUERY_DISABLED_CODE,
            message: c6WriteTargetQueryDisabledMessage(req.params.id)
          }
        })
      }
      if (adapter.isReadOnly()) {
        if (!adapter.isSqlDialect()) {
          return res.status(403).json({
            ok: false,
            error: { code: 'READ_ONLY', message: 'Data source is read-only; the raw query endpoint is disabled for non-SQL sources' }
          })
        }
        if (!isReadOnlySql(sql)) {
          return res.status(403).json({
            ok: false,
            error: { code: 'READ_ONLY', message: 'Data source is read-only; only read-only SQL (SELECT/WITH/EXPLAIN/SHOW) is permitted' }
          })
        }
      }

      const result = await manager.query(req.params.id, sql, params as (string | number | boolean | null | Date | Buffer)[])

      // A5: raw /query runs arbitrary SQL, so it cannot be safely auto-bounded (rewriting SQL is
      // unsafe; rejecting no-LIMIT would break legitimately WHERE-bounded queries). It is therefore
      // a non-large-export channel — surface a best-effort warning + audit annotation when no
      // row-COUNT limiter is present, so a caller does not unknowingly pull an unbounded set.
      // Only LIMIT / TOP / FETCH actually cap the row count; a bare OFFSET only SKIPS rows and still
      // returns the rest of the table, so it must NOT count as a bound. Use /select (hard-capped at
      // DATA_SOURCE_MAX_ROWS) for bounded structured reads.
      const unbounded = !/\b(?:LIMIT|TOP|FETCH)\b/i.test(sql)
      const warning = unbounded
        ? `Query has no row-count limit (LIMIT/TOP/FETCH); raw /query is not a large-table export channel — add an explicit row bound (a bare OFFSET does not cap rows), or use /select (capped at ${DATA_SOURCE_MAX_ROWS} rows).`
        : undefined

      await auditLog({
        actorId: req.user?.id?.toString(),
        actorType: 'user',
        action: 'query',
        resourceType: 'data_source',
        resourceId: req.params.id,
        meta: { sql: sql.substring(0, 200), rowCount: result.data.length, ...(unbounded ? { unbounded: true } : {}) }
      })

      return res.json({
        ok: true,
        data: publicReadResult(result, 'query', req.params.id),
        ...(warning ? { warning } : {})
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('not found')) {
        return res.status(404).json({
          ok: false,
          error: { code: 'NOT_FOUND', message: `Data source '${req.params.id}' not found` }
        })
      }
      // A deliberate gate refusal (default-deny SQL write, arm-binding mismatch, arm-ahead-of-
      // provisioning) carries its own status+code — surface it, exactly as the management-plane
      // routes do, instead of collapsing it into an anonymous 500. Presentation only: genuine
      // query failures keep the 500 QUERY_ERROR shape below.
      const coded = codedGateRefusal(error)
      if (coded) {
        return res.status(coded.status).json({ ok: false, error: { code: coded.code, message: coded.message } })
      }
      logDataSourceFailure('query', req.params.id, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'QUERY_ERROR',
          message: DATA_SOURCE_FAILURE_MESSAGES.query
        }
      })
    }
  })

  /**
   * POST /api/data-sources/:id/select
   * Execute a select query with builder options
   */
  router.post('/api/data-sources/:id/select', rbacGuard('data_sources', 'read'), async (req: Request, res: Response) => {
    const parse = SelectSchema.safeParse(req.body)
    if (!parse.success) {
      return res.status(400).json({
        ok: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: parse.error.errors.map(e => `${e.path.join('.')}: ${e.message}`).join('; ')
        }
      })
    }

    try {
      const manager = getManager()
      // DATA PLANE: owner-only on purpose (see /query above).
      manager.assertAccess(req.params.id, resolveUserId(req))
      const { table, ...options } = parse.data

      // A5: apply the friendly default row limit at the API entry when the caller omits one, so a
      // bare /select never pulls an unbounded result set. over-max is already rejected 400 by
      // SelectSchema (max DATA_SOURCE_MAX_ROWS); the adapter still enforces the hard ceiling as a
      // defense-in-depth backstop for callers that bypass this route.
      if (options.limit === undefined) {
        options.limit = DATA_SOURCE_DEFAULT_LIMIT
      }

      // Cast options to proper QueryOptions type
      const result = await manager.select(req.params.id, table, options as QueryOptions)

      return res.json({
        ok: true,
        data: publicReadResult(result, 'select', req.params.id)
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('not found')) {
        return res.status(404).json({
          ok: false,
          error: { code: 'NOT_FOUND', message: `Data source '${req.params.id}' not found` }
        })
      }
      // Same as /query: a typed gate refusal surfaces with its own status/code; everything else
      // keeps the 500 SELECT_ERROR shape.
      const coded = codedGateRefusal(error)
      if (coded) {
        return res.status(coded.status).json({ ok: false, error: { code: coded.code, message: coded.message } })
      }
      logDataSourceFailure('select', req.params.id, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'SELECT_ERROR',
          message: DATA_SOURCE_FAILURE_MESSAGES.select
        }
      })
    }
  })

  /**
   * GET /api/data-sources/:id/schema
   * Get schema information from data source
   */
  router.get('/api/data-sources/:id/schema', rbacGuard('data_sources', 'read'), async (req: Request, res: Response) => {
    try {
      const manager = getManager()
      // DATA PLANE: owner-only on purpose (see /query above).
      manager.assertAccess(req.params.id, resolveUserId(req))
      const adapter = manager.getDataSource(req.params.id)

      if (!adapter.isConnected()) {
        await manager.connectDataSource(req.params.id)
      }

      // 2026-09-10 222 PLM 504: LIST-ONLY by default. The UI's "库表结构" panel is a two-step flow (pick a table →
      // read its fields), so the listing never needed every table's columns; on the customer PLM
      // (several hundred tables) the old 4N+2 fan-out ran past nginx's proxy_read_timeout and the
      // browser got a 504 HTML page instead of an answer. `?includeColumns=1` (or `?detail=full`)
      // restores the old body for callers that consume columns off the listing; it is bounded by
      // the schema-detail budget, which refuses with a coded 504 BEFORE the proxy gives up.
      const includeColumns = wantsSchemaColumns(req.query)
      const schema = await adapter.getSchema(req.query.schema as string | undefined, { includeColumns })

      return res.json({
        ok: true,
        data: schema
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('not found')) {
        return res.status(404).json({
          ok: false,
          error: { code: 'NOT_FOUND', message: `Data source '${req.params.id}' not found` }
        })
      }
      // A connect-on-demand refusal from DataSourceManager.connectDataSource arrives here as a coded
      // 503 SOURCE_UNAVAILABLE (as do the arm-binding / provisioning / K3 gates). Surface it with its
      // own status+code, exactly as /query and /select do, instead of collapsing it into a 500 that
      // echoed the driver text.
      const coded = codedGateRefusal(error)
      if (coded) {
        return res.status(coded.status).json({ ok: false, error: { code: coded.code, message: coded.message } })
      }
      console.error(`[data-sources] getSchema failed for ${req.params.id}`, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'SCHEMA_ERROR',
          message: SCHEMA_FAILURE_MESSAGE
        }
      })
    }
  })

  /**
   * GET /api/data-sources/:id/tables/:table
   * Get table information from data source
   */
  router.get('/api/data-sources/:id/tables/:table', rbacGuard('data_sources', 'read'), async (req: Request, res: Response) => {
    try {
      const manager = getManager()
      // DATA PLANE: owner-only on purpose (see /query above).
      manager.assertAccess(req.params.id, resolveUserId(req))
      const adapter = manager.getDataSource(req.params.id)

      if (!adapter.isConnected()) {
        await manager.connectDataSource(req.params.id)
      }

      const tableInfo = await adapter.getTableInfo(req.params.table, req.query.schema as string | undefined)

      return res.json({
        ok: true,
        data: tableInfo
      })
    } catch (error) {
      if (error instanceof Error && error.message.includes('not found')) {
        // Keep the 404 mapping, drop the verbatim echo: an ADAPTER's own not-found text carries
        // server-side values (MongoDB answers `ns not found` naming database.collection). Both
        // branches below repeat only what the caller already sent, and the missing-source wording
        // stays byte-identical to the foreign-source refusal so 404 keeps hiding existence.
        const missingSource = error.message.includes(`Data source with id '${req.params.id}' not found`)
        return res.status(404).json({
          ok: false,
          error: {
            code: 'NOT_FOUND',
            message: missingSource
              ? `Data source '${req.params.id}' not found`
              : `Table '${req.params.table}' not found`
          }
        })
      }
      // A connect-on-demand refusal from DataSourceManager.connectDataSource arrives here as a coded
      // 503 SOURCE_UNAVAILABLE (as do the arm-binding / provisioning / K3 gates). Surface it with its
      // own status+code, exactly as /query and /select do, instead of collapsing it into a 500 that
      // echoed the driver text.
      const coded = codedGateRefusal(error)
      if (coded) {
        return res.status(coded.status).json({ ok: false, error: { code: coded.code, message: coded.message } })
      }
      console.error(`[data-sources] getTableInfo failed for ${req.params.id}/${req.params.table}`, error)
      return res.status(500).json({
        ok: false,
        error: {
          code: 'TABLE_INFO_ERROR',
          message: TABLE_INFO_FAILURE_MESSAGE
        }
      })
    }
  })

  return router
}

// Export for testing and direct usage
export { getManager, dataSourceManager }

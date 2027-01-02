import type { Request, Response} from 'express';
import { Router } from 'express'
import { rbacGuard } from '../rbac/rbac'
import { assertPlatformActorAuthority, lockSharedAccessSubjects, PlatformActorAuthorityLost, readsAsPlatformActorAuthority } from '../admin/platform-actor-authority'
import { declareUsersForAccessGraphWrite, type AccessGraphTransactionClient } from '../directory/access-graph-mutex'
import { applyWithDeclaredUsers } from '../directory/batch-user-plan'
import { auditLog } from '../audit/audit'
import { pool } from '../db/pg'
import {
  requireUserAccessBatchCapacity,
  USER_ACCESS_BATCH_CAPACITY_EXCEEDED_CODE,
  USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED_CODE,
  UserAccessBatchCapacityExceededError,
  UserAccessBatchCapacityNotConfiguredError,
} from '../auth/user-access-capacity'
import { requestWriteDeadlineAt } from '../auth/user-access-deadline'
import { isUserAccessBusyError, USER_ACCESS_BUSY_HTTP_CODE, USER_ACCESS_BUSY_MESSAGE } from '../auth/user-access-lock'
import { transaction, USER_ACCESS_OUTCOME_UNKNOWN_CODE, USER_ACCESS_OUTCOME_UNKNOWN_HTTP_STATUS, USER_ACCESS_OUTCOME_UNKNOWN_MESSAGE, UserAccessOutcomeUnknownError } from '../auth/user-access-transaction'
import { bumpSubjectAuthorizationVersions } from '../multitable/authz-version-protocol'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { isRoleIdOpen, isRoleOfOthers, orgRoleCondition } from '../org/role-home-org'
import { actingOrgOf } from '../org/acting-org'
import { invalidateUserPerms } from '../rbac/service'
import { deriveDelegatedAdminNamespace, roleIdMatchesNamespace } from '../rbac/namespace-admission'
import {
  auditDelegatedAdminScopeCleanup,
  isAdminLevelPermissionCode,
  unassignOrdinaryRoleMembers,
  unassignUserRoles,
  type RoleAssignmentResult,
} from '../rbac/role-assignment'
import { sendIfRecoveryConflict } from '../db/recovery-conflict'
// The reserved display-name table lives with the S8 check it also feeds (one source, #6348 fix round 1).
import { reservedRoleDisplayNameOwner, STOCK_PREP_MEMBERS_NAMESPACE } from '../services/stock-preparation-members'
import { parsePagination } from '../util/response'
import { Logger } from '../core/logger'

const logger = new Logger('RolesRoute')

// 简易内存存储占位
const roles = new Map<string, { id: string; name: string; permissions: string[] }>()

/** The transaction/pool client shape both writers here run their statements through. */
type SqlClient = { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }

/**
 * Upper bound on how many offending codes a 4xx body echoes back.
 *
 * Echoing them at all is deliberate and is NOT a values leak: every code in this list
 * came from THIS request's own body, so the caller is only being shown what it just
 * sent — the same choice `POST /api/permissions/grant` already makes
 * (routes/permissions.ts: "Permission code '<x>' does not exist"). Without it an admin
 * who mistyped one checkbox out of fifty has no way to find it. The cap keeps a hostile
 * body from turning the error into an unbounded reflection, and `unknownCount` always
 * reports the true total. Nothing unvalidated ever reaches the audit log: the refusal
 * audit entry below records COUNTS only, never the codes.
 */
const REJECTED_CODE_ECHO_LIMIT = 20

/**
 * The seeded platform-administrator role (migrations/054_create_users_table.sql seeds it
 * with `*:*`). Membership in it is what `rbac/service.isAdmin` tests, so its permission
 * set is the platform's root of trust: emptying it de-administrates everyone, and
 * deleting it removes the only row `isAdmin` looks for. Both are therefore reserved for a
 * platform administrator, independently of which individual codes move.
 */
const PLATFORM_ADMIN_ROLE_ID = 'admin'

/** A caller-fault refusal raised from inside the write transaction, so it rolls back. */
class RolePermissionRequestError extends Error {
  constructor(
    readonly status: number,
    readonly httpCode: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message)
    this.name = 'RolePermissionRequestError'
  }
}

function sendRolePermissionRequestError(res: Response, error: RolePermissionRequestError): Response {
  return res.status(error.status).json({
    ok: false,
    error: { code: error.httpCode, message: error.message, details: error.details },
  })
}

/**
 * The answers of a role write that was stopped before it took any other lock or wrote anything:
 * the wait for an account ran out, the delete covers more accounts than one run may change, or
 * the limit of such runs is not configured in this process.
 */
function sendIfUserAccessRefusal(res: Response, error: unknown): Response | undefined {
  if (isUserAccessBusyError(error)) {
    return res.status(409).json({
      ok: false,
      error: { code: USER_ACCESS_BUSY_HTTP_CODE, message: USER_ACCESS_BUSY_MESSAGE, details: { retryable: true } },
    })
  }
  if (error instanceof UserAccessBatchCapacityExceededError) {
    return res.status(409).json({
      ok: false,
      error: {
        code: USER_ACCESS_BATCH_CAPACITY_EXCEEDED_CODE,
        message: 'The batch covers more accounts than one run may change.',
        details: { retryable: false },
      },
    })
  }
  if (error instanceof UserAccessBatchCapacityNotConfiguredError) {
    return res.status(503).json({
      ok: false,
      error: { code: USER_ACCESS_BATCH_CAPACITY_NOT_CONFIGURED_CODE, message: 'The capacity limit of batch runs is not configured.' },
    })
  }
  return undefined
}

/**
 * A NEW role id (POST) must be visibly what it is: non-empty, equal to its own `trim()`
 * (which covers U+FEFF, U+3000, NBSP and every other Unicode space), and free of control
 * (Cc) and format (Cf — zero-width, bidi) characters anywhere inside.
 */
export function isWellFormedNewRoleId(id: string): boolean {
  if (!id || id !== id.trim()) return false
  return !/[\p{Cc}\p{Cf}]/u.test(id)
}

/**
 * 400 ROLE_NAME_RESERVED when role `roleId` may not take display name `name`, else null. Never echoes
 * the name. The table and the comparison form are services/stock-preparation-members.ts
 * RESERVED_ROLE_DISPLAY_NAME_OWNERS / `reservedRoleDisplayNameOwner`; here a name's OWNER id may take it.
 */
function reservedRoleNameRefusal(roleId: string, name: unknown): RolePermissionRequestError | null {
  const owner = reservedRoleDisplayNameOwner(name)
  if (owner === null || owner === roleId) return null
  return new RolePermissionRequestError(
    400,
    'ROLE_NAME_RESERVED',
    'this display name is reserved for a built-in role (admin, a seeded platform role or a built-in stock-prep role) in any case, width or spacing',
  )
}

/** Keep log tokens to a conservative charset — a role id is caller-controlled text. */
function logToken(value: unknown): string {
  const normalized = String(value ?? '').replace(/[^A-Za-z0-9_.:*-]/g, '_').slice(0, 64)
  return normalized || 'UNKNOWN'
}

/**
 * Every REFUSAL on this RBAC write path leaves a trace. Before this, a caller could probe
 * the gate all afternoon — wildcard, then `admin:*`, then a list of guessed codes — and
 * the audit trail would hold only the grants that SUCCEEDED, because `auditLog` was
 * reached solely after a successful commit and the file instantiated no logger at all.
 *
 * Values-free by construction: the entry records the refusal code and the COUNT of
 * offending codes, never the codes themselves (the 4xx BODY echoes them back to the
 * caller that sent them — see REJECTED_CODE_ECHO_LIMIT — but the durable record does not).
 * `action` is suffixed `_denied` so a refusal can never be mistaken for a write when
 * reading the trail, and so tests can assert "no WRITE-shaped entry" rather than
 * "no entry".
 */
async function recordRoleWriteRefusal(params: {
  action: 'create' | 'update' | 'delete'
  actorId?: string
  roleId: string
  error: RolePermissionRequestError
}): Promise<void> {
  const { action, actorId, roleId, error } = params
  const offendingCount = Number(
    error.details?.unknownCount ?? error.details?.escalatingCount ?? 0,
  ) || 0
  logger.warn(
    `role write refused (action=${action} role=${logToken(roleId)}`
    + ` refusal=${logToken(error.httpCode)} status=${error.status}`
    + ` actor=${logToken(actorId)} offending_codes=${offendingCount})`,
  )
  await auditLog({
    actorId,
    actorType: 'user',
    action: `${action}_denied`,
    resourceType: 'role',
    resourceId: roleId,
    meta: { refusalCode: error.httpCode, status: error.status, offendingCount },
  })
}

/**
 * The unclassified-error backstop. This router has NO async error wrapper (it is mounted
 * bare in src/index.ts and uses no asyncHandler), so a rethrow here escapes as an
 * unhandled rejection with NO response at all — the caller sees a hung request until its
 * own timeout, not an error. That is the failure mode the catalog probe below exists to
 * avoid for one specific cause; leaving every OTHER cause (a concurrent role delete
 * tripping `role_permissions_role_id_fkey`, a dropped connection, a deadlock) to hang was
 * the same bug with a different trigger.
 *
 * Values-free: the body is a fixed code/message and the log line carries the SQLSTATE
 * only — never the driver message, which routinely echoes row values.
 */
function sendRoleWriteFailure(
  res: Response,
  error: unknown,
  action: 'create' | 'update' | 'delete',
  roleId: string,
): Response {
  if (error instanceof UserAccessOutcomeUnknownError) {
    return res.status(USER_ACCESS_OUTCOME_UNKNOWN_HTTP_STATUS).json({
      ok: false,
      error: { code: USER_ACCESS_OUTCOME_UNKNOWN_CODE, message: USER_ACCESS_OUTCOME_UNKNOWN_MESSAGE, details: { retryable: false } },
    })
  }
  const sqlstate = typeof (error as { code?: unknown })?.code === 'string'
    ? String((error as { code: string }).code)
    : ''
  if (sqlstate === '23503') {
    // A foreign key vanished under the write: the role (or a permission code) was
    // deleted concurrently. Retryable from the caller's point of view — reload and redo.
    //
    // SCHEMA CAVEAT, so this mapping is not read as a guarantee: the role_id side of that
    // foreign key — `role_permissions.role_id REFERENCES roles(id) ON DELETE CASCADE`, and
    // the matching one on `user_roles` — exists only in the SQL migration set
    // (migrations/033_create_rbac_core.sql:17 and :36). The Kysely set,
    // src/db/migrations/20250924190000_create_rbac_tables.ts, creates role_permissions and
    // user_roles with the permission_code foreign key ONLY (:105-115) and no role_id one at
    // all — it does not even create `roles`. On a database built that way a concurrent role
    // delete raises nothing here and leaves orphan rows instead; that is also why the DELETE
    // handler snapshots its members with an explicit read rather than relying on the cascade
    // having fired (a snapshot that is correct under BOTH shapes).
    logger.warn(`role write lost a foreign key (action=${action} role=${logToken(roleId)} sqlstate=23503)`)
    return res.status(409).json({
      ok: false,
      error: {
        code: 'ROLE_WRITE_CONFLICT',
        message: 'The role or one of its permission codes changed while this write was running; reload and retry',
        details: { retryable: true },
      },
    })
  }
  logger.error(
    `role write failed (action=${action} role=${logToken(roleId)} sqlstate=${logToken(sqlstate || 'UNKNOWN')})`,
  )
  return res.status(500).json({
    ok: false,
    error: { code: 'ROLE_WRITE_FAILED', message: 'Role write failed' },
  })
}

/**
 * ABSENT vs EMPTY, the whole point of this handler's contract:
 *   - key missing (or explicitly `undefined`) - null - permissions are NOT touched, so a
 *     name-only rename cannot silently strip a role;
 *   - an array (including the empty one) - the FULL desired set, replace semantics;
 *   - anything else (a string, a number, null) - 400, never a guess.
 */
function readDesiredPermissionSet(body: unknown): string[] | null {
  if (!body || typeof body !== 'object') return null
  if (!Object.prototype.hasOwnProperty.call(body, 'permissions')) return null
  const raw = (body as { permissions?: unknown }).permissions
  if (raw === undefined) return null
  if (!Array.isArray(raw)) {
    throw new RolePermissionRequestError(
      400,
      'PERMISSIONS_INVALID',
      'permissions must be an array of permission codes (omit the key to leave permissions unchanged)',
    )
  }
  return normalizePermissionCodes(raw, { strict: true })
}

/** Trim, drop duplicates, sort. `strict` turns a malformed entry into a 400 instead of a skip. */
function normalizePermissionCodes(raw: unknown[], options: { strict: boolean }): string[] {
  const codes: string[] = []
  for (const entry of raw) {
    if (typeof entry !== 'string' || !entry.trim()) {
      if (!options.strict) continue
      throw new RolePermissionRequestError(
        400,
        'PERMISSIONS_INVALID',
        'permissions must contain only non-empty permission code strings',
      )
    }
    const code = entry.trim()
    if (!codes.includes(code)) codes.push(code)
  }
  return codes.sort()
}

/**
 * OPTIMISTIC CONCURRENCY token. The role editor submits the WHOLE checkbox grid it loaded
 * earlier, so without a token a stale tab silently resurrects a revocation: admin A loads
 * {a,b}, admin B revokes b, admin A saves the stale grid and b is granted again — the
 * fail-OPEN direction, and nobody is told. When the client echoes the `updatedAt` it
 * loaded, a mid-air collision becomes a 409 and the grid is reloaded instead of replayed.
 *
 * Optional on purpose: a client that does not send it keeps the previous last-writer-wins
 * behaviour rather than being locked out (this is a compatibility floor, not a widening —
 * nothing about WHO may write changes). The row lock taken inside the transaction serializes
 * two concurrent PUTs regardless, so the interleaving half of the race is closed for
 * everyone; the token closes the stale-read half for clients that carry it.
 */
function readExpectedUpdatedAt(body: unknown): number | null {
  if (!body || typeof body !== 'object') return null
  const raw = (body as { expectedUpdatedAt?: unknown }).expectedUpdatedAt
  if (raw === undefined || raw === null || raw === '') return null
  const parsed = raw instanceof Date ? raw.getTime() : Date.parse(String(raw))
  if (!Number.isFinite(parsed)) {
    throw new RolePermissionRequestError(
      400,
      'EXPECTED_UPDATED_AT_INVALID',
      'expectedUpdatedAt must be an ISO 8601 timestamp (omit it to skip the concurrency check)',
    )
  }
  return parsed
}

/**
 * The COMPANION baseline, and the reason `expectedUpdatedAt` alone is not enough: other
 * writers grant codes by writing `role_permissions` DIRECTLY, without touching
 * `roles.updated_at`, so the concurrency token cannot move even though the set did.
 *
 * The in-repo example is `ensureAttendanceRoleTemplates`
 * (routes/attendance-admin.ts:439-466, called on three admin request paths): it INSERTs
 * role_permissions rows for FIXED role ids — `attendance_employee`, `attendance_approver`,
 * `attendance_importer`, `attendance_admin` — and never writes the `roles` row at all.
 * Those ids are real `roles` rows (seeded by
 * src/db/migrations/zzzz20260208100000_create_roles_table.ts:71-79), so `GET /api/roles`
 * lists them and THIS editor edits them. A grid loaded before one of those calls therefore
 * carries a still-valid timestamp, and its DELETE would revoke codes the admin never
 * unchecked and never saw. Comparing the set the client LOADED against the set actually
 * stored catches any writer, in-process or not.
 *
 * NOT the plugin provisioner, which an earlier revision of this comment cited and which
 * does not fit on either half: services/PluginRbacProvisioningService.applyRoleMatrix DOES
 * move the token (`ON CONFLICT (id) DO UPDATE SET name, updated_at = now()`, :111-118), and
 * it confines itself to `${pluginId}:${appId}:${roleSlug}` ids (:78) that this editor never
 * edits. The FEATURE is unchanged — only the example was wrong.
 */
function readExpectedPermissionSet(body: unknown, required: boolean): string[] | null {
  const raw = (body as { expectedPermissions?: unknown } | null)?.expectedPermissions
  if (required && (!Array.isArray(raw) || raw.some((code) => typeof code !== 'string' || !code.trim()))) {
    throw new RolePermissionRequestError(409, 'ROLE_MODIFIED', 'Refresh permissions and try again.', { retryable: true })
  }
  if (raw === undefined || raw === null) return null
  if (!Array.isArray(raw)) {
    throw new RolePermissionRequestError(
      400,
      'EXPECTED_PERMISSIONS_INVALID',
      'expectedPermissions must be an array of permission codes (omit the key to skip the concurrency check)',
    )
  }
  return normalizePermissionCodes(raw, { strict: false })
}

function sameCodeSet(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false
  return left.every((code, index) => code === right[index])
}

function toEpochMillis(value: unknown): number | null {
  if (value === null || value === undefined) return null
  const parsed = value instanceof Date ? value.getTime() : Date.parse(String(value))
  return Number.isFinite(parsed) ? parsed : null
}

/**
 * Codes whose blast radius is wider than one resource action. The all-permissions
 * wildcard is a real row in the permissions catalog and `GET /api/permissions` returns
 * the catalog unfiltered, so the role editor already renders it as a checkbox.
 * rbacGuard expands both the global wildcard and a per-resource one (rbac/rbac.ts
 * hasPermissionCode), so all of those shapes count as elevation.
 *
 * FIRST the SAME predicate the delegated-role boundary uses (`isAdminLevelPermissionCode`,
 * rbac/role-assignment.ts). Before, `<ns>:admin` was not elevated here: a non-platform holder of
 * `roles:write` could add `attendance:admin` to a role that was ALREADY ASSIGNED, and every member
 * became an attendance administrator without any membership change — the very appointment the
 * owner ruling 「只有平台管理员能任命 *_admin」 reserves for a platform administrator, reached
 * through the role instead of through the member. Sharing the function means the editor and the
 * delegation route cannot disagree on what "admin-level" is. The local shapes below are kept on
 * top of it (never instead of it), so nothing this gate refused before is admitted now.
 */
function isElevatedPermissionCode(code: string): boolean {
  if (isAdminLevelPermissionCode(code)) return true
  const normalized = code.trim().toLowerCase()
  if (!normalized) return false
  if (normalized === '*' || normalized === '*:*') return true
  if (normalized.endsWith(':*')) return true
  const resource = normalized.split(':')[0]
  return resource === '*' || resource === 'admin'
}

async function lockRoleCatalogAuthority(
  client: AccessGraphTransactionClient,
  actorId: string | undefined,
  memberIds: string[] = [],
): Promise<boolean> {
  if (!actorId) return false
  const locked = await lockSharedAccessSubjects(client, [actorId, ...memberIds])
  try {
    await assertPlatformActorAuthority(client, locked.get(actorId), { requireLiveRbacAdmin: true })
    return true
  } catch (error) {
    if (error instanceof PlatformActorAuthorityLost) return false
    throw error
  }
}

const roleNotFound = (): RolePermissionRequestError => new RolePermissionRequestError(404, 'NOT_FOUND', 'Role not found')

const roleIdReserved = (): RolePermissionRequestError =>
  new RolePermissionRequestError(409, 'ROLE_ID_RESERVED', 'Role ids of this form are given by the stock preparation')

/** Every organization uses the catalogue, so in strict mode nobody but a platform administrator changes it. */
function roleCatalogRefusal(): RolePermissionRequestError {
  return new RolePermissionRequestError(403, 'ROLE_CATALOG_PLATFORM_ONLY', 'Only a platform administrator may change the role catalogue')
}

/**
 * In strict mode, before the request is read: what somebody else is answered depends on nothing they sent. True when the
 * response is sent; the transaction asks again under its locks.
 */
async function refusesRoleCatalogChange(
  res: Response, action: 'create' | 'update' | 'delete', actorId: string | undefined, roleId: string,
): Promise<boolean> {
  if (!isMultiOrgStrict()) return false
  try {
    if (pool && await readsAsPlatformActorAuthority(pool, actorId, { requireLiveRbacAdmin: true })) return false
    const error = roleCatalogRefusal()
    await recordRoleWriteRefusal({ action, actorId, roleId, error })
    sendRolePermissionRequestError(res, error)
  } catch (error) {
    sendRoleWriteFailure(res, error, action, roleId)
  }
  return true
}

/** In strict mode, once the role row is locked. */
async function assertRoleCatalogAuthority(client: AccessGraphTransactionClient, actorId: string | undefined): Promise<void> {
  if (isMultiOrgStrict() && !await lockRoleCatalogAuthority(client, actorId)) throw roleCatalogRefusal()
}

/** Apply the same authority to elevated grants, revocations and protected roles. */
async function assertRoleGrantAuthority(params: {
  client: AccessGraphTransactionClient
  actorId?: string
  roleId: string
  added: readonly string[]
  removed: readonly string[]
}): Promise<void> {
  const { client, actorId, roleId, added, removed } = params
  const elevating = [...added, ...removed].filter(isElevatedPermissionCode)
  const touchesPlatformAdminRole = roleId === PLATFORM_ADMIN_ROLE_ID
    && (added.length > 0 || removed.length > 0)
  if (!elevating.length && !touchesPlatformAdminRole) return
  if (await lockRoleCatalogAuthority(client, actorId)) return
  if (!elevating.length) {
    throw new RolePermissionRequestError(
      403,
      'PROTECTED_ROLE_FORBIDDEN',
      'Only a platform administrator may change the permissions of the platform administrator role',
      { roleId },
    )
  }
  throw new RolePermissionRequestError(
    403,
    'PERMISSION_ESCALATION_FORBIDDEN',
    'Only a platform administrator may add or remove wildcard or admin permission codes on a role',
    { escalatingCount: elevating.length, escalating: elevating.slice(0, REJECTED_CODE_ECHO_LIMIT) },
  )
}

/**
 * Explicit refusal instead of letting `role_permissions_permission_code_fkey`
 * (SQLSTATE 23503) fire. Only the codes being ADDED need probing: every code already on
 * the role is in the catalog by that same foreign key.
 */
async function assertCodesInCatalog(client: SqlClient, codes: readonly string[]): Promise<void> {
  if (!codes.length) return
  const known = await client.query('SELECT code FROM permissions WHERE code = ANY($1::text[])', [codes])
  const knownCodes = new Set((known.rows as Array<{ code: string }>).map((row) => row.code))
  const unknown = codes.filter((code) => !knownCodes.has(code))
  if (!unknown.length) return
  throw new RolePermissionRequestError(
    400,
    'UNKNOWN_PERMISSION_CODE',
    `${unknown.length} permission code(s) are not in the permissions catalog`,
    { unknownCount: unknown.length, unknown: unknown.slice(0, REJECTED_CODE_ECHO_LIMIT) },
  )
}

/**
 * Why a role may only be DELETED by a platform administrator, or null for an ordinary role.
 *
 * ONE ADMIT SET WITH PUT. A delete removes every code the role carries from every member at once,
 * so it is refused to exactly the callers PUT would refuse for the same removal — plus the
 * namespace main-admin identity, which lives in the role ID rather than in its codes:
 *  - `platform_admin_role`  the seeded `admin` role (as before);
 *  - `main_admin_role`      the id derives a delegated-admin namespace (`deriveDelegatedAdminNamespace`,
 *                           the predicate that MAKES its holders delegated admins — owner ruling
 *                           「只有平台管理员能任命 *_admin」); judged by id, so it holds even when the
 *                           `roles` row is already gone and only memberships remain;
 *  - `admin_equivalent_role` it carries a code `isElevatedPermissionCode` classifies (the editor's
 *                           own gate, i.e. `isAdminLevelPermissionCode` and the wildcard shapes).
 *
 * The codes are read on the caller's transaction client, after the role row is locked FOR UPDATE,
 * so a concurrent PUT/POST adding an admin code (which takes the same lock first) is ordered
 * entirely before or after this classification. Counts only: the codes never leave this function.
 */
type RoleDeleteProtection =
  | { kind: 'platform_admin_role' }
  | { kind: 'main_admin_role' }
  | { kind: 'admin_equivalent_role'; elevatedCount: number }

async function readRoleDeleteProtection(client: SqlClient, roleId: string): Promise<RoleDeleteProtection | null> {
  if (roleId === PLATFORM_ADMIN_ROLE_ID) return { kind: 'platform_admin_role' }
  if (deriveDelegatedAdminNamespace(roleId) !== null) return { kind: 'main_admin_role' }
  const current = await client.query('SELECT permission_code FROM role_permissions WHERE role_id=$1', [roleId])
  const elevatedCount = (current.rows as Array<{ permission_code?: unknown }>)
    .filter((row) => typeof row?.permission_code === 'string' && isElevatedPermissionCode(row.permission_code))
    .length
  return elevatedCount > 0 ? { kind: 'admin_equivalent_role', elevatedCount } : null
}

/** The fixed refusal per protection kind; the body names the role id the caller sent, never its codes. */
function protectedRoleDeleteRefusal(roleId: string, protection: RoleDeleteProtection): RolePermissionRequestError {
  switch (protection.kind) {
    case 'platform_admin_role':
      return new RolePermissionRequestError(
        403,
        'PROTECTED_ROLE_FORBIDDEN',
        'Only a platform administrator may delete the platform administrator role',
        { roleId },
      )
    case 'main_admin_role':
      return new RolePermissionRequestError(
        403,
        'PROTECTED_ROLE_FORBIDDEN',
        'Only a platform administrator may delete a namespace admin role',
        { roleId },
      )
    default:
      return new RolePermissionRequestError(
        403,
        'PROTECTED_ROLE_FORBIDDEN',
        'Only a platform administrator may delete a role that carries wildcard or admin permission codes',
        { roleId, escalatingCount: protection.elevatedCount },
      )
  }
}

/**
 * The role's current members. Split out of `invalidateRoleMembers` because DELETE must take
 * this snapshot BEFORE the role row goes: `user_roles.role_id REFERENCES roles(id) ON DELETE
 * CASCADE` (migrations/033_create_rbac_core.sql:36), so after the DELETE the lookup returns
 * nobody and the fan-out would silently invalidate no one. DELETE passes its transaction client,
 * so the snapshot is read under the role-row lock it also classifies the role under.
 */
async function readRoleMemberIds(roleId: string, client?: SqlClient): Promise<string[]> {
  const executor: SqlClient | null = client ?? (pool ? pool : null)
  if (!executor) return []
  const members = await executor.query('SELECT user_id FROM user_roles WHERE role_id=$1', [roleId])
  const memberIds: string[] = []
  for (const row of members.rows as Array<{ user_id: string }>) {
    const memberId = String(row.user_id ?? '')
    if (memberId) memberIds.push(memberId)
  }
  return memberIds
}

/** The members a delete declared are not the ones it found under the role row lock. */
class RoleDeletePlanChanged extends Error {}

/** Drop the per-user permission memo for a snapshot of members. Returns how many were dropped. */
function invalidateMembers(memberIds: readonly string[]): number {
  for (const memberId of memberIds) invalidateUserPerms(memberId)
  return memberIds.length
}

/** Drop the per-user permission memo for exactly the role's members (read + drop, for PUT/POST). */
async function invalidateRoleMembers(roleId: string): Promise<number> {
  return invalidateMembers(await readRoleMemberIds(roleId))
}

/**
 * The POST-COMMIT tail of a writer, made individually non-fatal.
 *
 * Everything a handler does below its `transaction()` runs AFTER the data is committed: the
 * cache fan-out, the audit entry, POST's read-back of the stored row. Those awaits used to
 * sit OUTSIDE the handler's catch, and this router is mounted bare in src/index.ts — no
 * asyncHandler, Express 4 — so a rejection there became an unhandled rejection and the caller
 * got NO response at all. That is precisely the hang `sendRoleWriteFailure` above exists to
 * prevent, reintroduced two lines past the point where it stops watching.
 *
 * Swallow-and-log rather than a widened catch, and the direction matters: the row is ALREADY
 * committed when these run. Turning a failed memo drop into a 500 would report a write that
 * happened as a write that did not, and invite a retry of an applied change — on PUT that
 * retry computes an EMPTY delta and skips the fan-out entirely, so the "safe" answer is the
 * one that loses the invalidation permanently. The caller is told the truth (the write
 * landed); the operator is told the rest, at error level, and the audit entry distinguishes
 * "no members" (0) from "the fan-out did not run" (null).
 *
 * Values-free like every other log line here: the effect label, the action, the role id token
 * and the SQLSTATE — never the driver message, which routinely echoes row values.
 *
 * Bounded claim: this covers the SUCCESS tail. `recordRoleWriteRefusal` is still awaited
 * un-wrapped from inside each handler's CATCH block, where a throw escapes that same catch;
 * `auditLog` swallows its own write failures (audit/audit.ts:62-72) so that path is not
 * reachable today, but it is not guarded here either.
 */
async function settlePostCommitEffect<T>(
  context: {
    label: 'cache_fanout' | 'audit' | 'readback'
    action: 'create' | 'update' | 'delete'
    roleId: string
  },
  effect: () => Promise<T>,
  fallback: T,
): Promise<T> {
  try {
    return await effect()
  } catch (error) {
    const sqlstate = typeof (error as { code?: unknown })?.code === 'string'
      ? String((error as { code: string }).code)
      : ''
    logger.error(
      `role write post-commit effect failed (effect=${context.label} action=${context.action}`
      + ` role=${logToken(context.roleId)} sqlstate=${logToken(sqlstate || 'UNKNOWN')})`,
    )
    return fallback
  }
}

const onPool = (sql: string, params?: unknown[]) => pool!.query(sql, params)

export function rolesRouter(): Router {
  const r = Router()

  r.get('/api/roles', rbacGuard('roles', 'read'), async (req: Request, res: Response) => {
    const { page, pageSize, offset } = parsePagination(req.query as Record<string, unknown>)
    if (pool) {
      // In strict mode the roles another organization made are not listed, to a platform administrator either.
      const fenced = isMultiOrgStrict()
      const access = {
        actingOrgId: fenced ? actingOrgOf(req) ?? undefined : undefined,
        isAdminRole: fenced && await readsAsPlatformActorAuthority(pool, req.user?.id?.toString(), { requireLiveRbacAdmin: true }),
      }
      const countParams: unknown[] = []
      const pageParams: unknown[] = [pageSize, offset]
      const counted = fenced ? ` WHERE TRUE${orgRoleCondition(access, 'id', countParams)}` : ''
      const listed = fenced ? ` WHERE TRUE${orgRoleCondition(access, 'id', pageParams)}` : ''
      const count = await pool.query(`SELECT COUNT(*)::int AS c FROM roles${counted}`, ...(fenced ? [countParams] : []))
      const total = count.rows[0]?.c || 0
      const { rows } = await pool.query(`SELECT id, name, created_at, updated_at FROM roles${listed} ORDER BY id ASC LIMIT $1 OFFSET $2`, pageParams)
      return res.json({ ok: true, data: { items: rows, page, pageSize, total } })
    }
    const arr = Array.from(roles.values())
    const total = arr.length
    const items = arr.slice(offset, offset + pageSize)
    return res.json({ ok: true, data: { items, page, pageSize, total } })
  })

  /**
   * POST is ADDITIVE and, on an id that already exists, is a permission GRANT on that
   * existing role (`INSERT INTO roles … ON CONFLICT (id) DO NOTHING` leaves the row alone,
   * the per-code INSERT still lands). It therefore runs the SAME authority gate and the
   * SAME catalog probe as PUT — a gate only PUT enforced would deny legitimate edits while
   * denying no attack, because the identical intent re-sent as POST would land.
   */
  r.post('/api/roles', rbacGuard('roles', 'write'), async (req: Request, res: Response) => {
    const id = String(req.body?.id || `role_${Date.now()}`)
    const name = req.body?.name || 'unnamed'
    const actorId = req.user?.id?.toString()
    if (await refusesRoleCatalogChange(res, 'create', actorId, id)) return
    // A role id is born exactly as sent and `roles.id` carries no CHECK, so an id that only
    // differs from an existing one by invisible padding (`'attendance_admin '`, a leading
    // U+FEFF) or an embedded format/control character renders as a duplicate of the real
    // role. Any client that trims before addressing a role then hits the REAL one — and
    // deleting a namespace main-admin role takes its memberships and audience with it. Refuse
    // such ids at birth; ids already stored are left for an exact-id cleanup.
    if (!isWellFormedNewRoleId(id)) {
      const error = new RolePermissionRequestError(
        400,
        'ROLE_ID_INVALID',
        'role id must be non-empty, without leading/trailing whitespace or invisible format/control characters',
      )
      await recordRoleWriteRefusal({ action: 'create', actorId, roleId: id, error })
      return sendRolePermissionRequestError(res, error)
    }
    // Reserved display names (#6348 follow-up): checked before any write, like S8's custom-role check.
    const nameRefusal = reservedRoleNameRefusal(id, name)
    if (nameRefusal) {
      await recordRoleWriteRefusal({ action: 'create', actorId, roleId: id, error: nameRefusal })
      return sendRolePermissionRequestError(res, nameRefusal)
    }
    const perms: string[] = Array.isArray(req.body?.permissions)
      ? normalizePermissionCodes(req.body.permissions as unknown[], { strict: false })
      : []
    if (pool) {
      let added: string[] = []
      const orgId = isMultiOrgStrict() ? actingOrgOf(req) : null
      try {
        // Asked before the transaction, which waits for the row of the role and locks it, and again under that lock.
        if (!await isRoleIdOpen(onPool, orgId, id)) throw roleIdReserved()
        const deadlineAt = requestWriteDeadlineAt()
        // ONE transaction over the role row and its grants: a refused or failed grant must
        // not leave a freshly created role behind, and the gate's read of the CURRENT set
        // must see the same snapshot the write does.
        await transaction(async (client) => {
          // The first lock: the operator, whose row the authority check below may lock.
          await declareUsersForAccessGraphWrite(client, [], { shared: actorId ? [actorId] : [], deadlineAt })
          await client.query('INSERT INTO roles(id, name) VALUES ($1,$2) ON CONFLICT (id) DO NOTHING', [id, name])
          // Serializes against a concurrent PUT/POST on the same role.
          if (perms.length) await client.query('SELECT id FROM roles WHERE id=$1 FOR UPDATE', [id])
          await assertRoleCatalogAuthority(client, actorId)
          if (await isRoleOfOthers((sql, params) => client.query(sql, params), orgId, id)) throw roleIdReserved()
          if (!perms.length) return
          const current = await client.query('SELECT permission_code FROM role_permissions WHERE role_id=$1', [id])
          const currentCodes = new Set(
            (current.rows as Array<{ permission_code: string }>).map((row) => row.permission_code),
          )
          added = perms.filter((code) => !currentCodes.has(code))
          if (!added.length) return
          await assertRoleGrantAuthority({ client, actorId, roleId: id, added, removed: [] })
          await assertCodesInCatalog(client, added)
          for (const p of added) {
            await client.query('INSERT INTO role_permissions(role_id, permission_code) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, p])
          }
        })
      } catch (error) {
        if (error instanceof RolePermissionRequestError) {
          await recordRoleWriteRefusal({ action: 'create', actorId, roleId: id, error })
          return sendRolePermissionRequestError(res, error)
        }
        if (sendIfUserAccessRefusal(res, error)) return
        // Whether the grants were committed is not known: the memo of the members is dropped as
        // if they were. Dropping it only sends the next read to the database.
        if (error instanceof UserAccessOutcomeUnknownError) {
          await settlePostCommitEffect<number | null>({ label: 'cache_fanout', action: 'create', roleId: id }, () => invalidateRoleMembers(id), null)
        }
        // O2-S2: role_permissions is a recovery-authority table — a marker 40001 under a
        // held recovery lease is a retryable 409.
        if (sendIfRecoveryConflict(res, error)) return
        return sendRoleWriteFailure(res, error, 'create', id)
      }
      // Post-commit tail — the role row and its grants are committed, so nothing below may
      // turn this into a failure, and nothing below may reject unanswered. See
      // settlePostCommitEffect.
      const membersInvalidated = added.length
        ? await settlePostCommitEffect<number | null>(
          { label: 'cache_fanout', action: 'create', roleId: id },
          () => invalidateRoleMembers(id),
          null,
        )
        : 0
      await settlePostCommitEffect<void>(
        { label: 'audit', action: 'create', roleId: id },
        () => auditLog({ actorId, actorType: 'user', action: 'create', resourceType: 'role', resourceId: id, meta: { name, permissions: perms, permissionsAdded: added, membersInvalidated } }),
        undefined,
      )
      const stored = await settlePostCommitEffect<Record<string, unknown> | null>(
        { label: 'readback', action: 'create', roleId: id },
        async () => {
          const { rows } = await pool.query('SELECT id, name, created_at, updated_at FROM roles WHERE id=$1', [id])
          return (rows[0] as Record<string, unknown> | undefined) ?? null
        },
        null,
      )
      // The read-back is a convenience, not the write. When it fails the id is the only thing
      // this handler can state as FACT: `ON CONFLICT (id) DO NOTHING` means the submitted
      // `name` is not necessarily the stored one, so echoing it back would be a guess.
      return res.json({ ok: true, data: stored ?? { id } })
    }
    const existing = roleIdMatchesNamespace(id, STOCK_PREP_MEMBERS_NAMESPACE) ? roles.get(id) : undefined
    roles.set(id, existing
      ? { ...existing, permissions: [...new Set([...existing.permissions, ...perms])].sort() }
      : { id, name, permissions: perms })
    await auditLog({ actorId, actorType: 'user', action: 'create', resourceType: 'role', resourceId: id, meta: { name, permissions: perms } })
    return res.json({ ok: true, data: roles.get(id) })
  })

  /**
   * PUT persists the permission set. Before this handler did so it read only `name`,
   * never referenced `req.body.permissions`, never touched `role_permissions`, and still
   * answered `{ ok: true }` — so the role editor reported a successful grant while
   * nothing was written, and the only working remedy was raw SQL.
   *
   * Semantics vs POST: POST's write is ADDITIVE (`INSERT … ON CONFLICT DO NOTHING`, no
   * DELETE). PUT edits a role that already HAS a set and is driven by a checkbox grid, so
   * unchecking must revoke; PUT therefore adds the DELETE that replace requires, and
   * DIVERGES from POST's additive behaviour by design. The AUTHORITY rules do not diverge:
   * both run assertRoleGrantAuthority + assertCodesInCatalog.
   *
   * Statement set, and why a pure rename stays lease-proof: when the submitted set equals
   * the stored one (`added` and `removed` both empty — what the editor produces on a
   * rename, since the page always sends the whole grid) the DELETE/INSERT pair is SKIPPED
   * entirely, so the transaction degenerates to `UPDATE roles`. `roles` carries none of
   * the nine recovery-authority triggers, so such a rename cannot raise the 40001 marker;
   * a real permission change can, and answers the uniform retryable 409.
   */
  r.put('/api/roles/:id', rbacGuard('roles', 'write'), async (req: Request, res: Response) => {
    const id = req.params.id
    const stockPrepRole = roleIdMatchesNamespace(id, STOCK_PREP_MEMBERS_NAMESPACE)
    const actorId = req.user?.id?.toString()
    if (await refusesRoleCatalogChange(res, 'update', actorId, id)) return
    let desired: string[] | null
    let expectedUpdatedAt: number | null
    let expectedPermissions: string[] | null
    try {
      desired = readDesiredPermissionSet(req.body)
      expectedUpdatedAt = readExpectedUpdatedAt(req.body)
      expectedPermissions = readExpectedPermissionSet(req.body, stockPrepRole && desired !== null)
    } catch (error) {
      if (error instanceof RolePermissionRequestError) {
        await recordRoleWriteRefusal({ action: 'update', actorId, roleId: id, error })
        return sendRolePermissionRequestError(res, error)
      }
      throw error
    }
    if (pool) {
      let before: { id: string; name: string } = { id, name: '' }
      let name = ''
      let beforeCodes: string[] = []
      let added: string[] = []
      let removed: string[] = []
      const orgId = isMultiOrgStrict() ? actingOrgOf(req) : null
      try {
        // Asked before the transaction, which waits for the row of the role and locks it, and again under that lock.
        if (await isRoleOfOthers(onPool, orgId, id)) throw roleNotFound()
        const deadlineAt = requestWriteDeadlineAt()
        // ONE transaction over the lookup, the rename AND the permission replacement: a
        // rejected or failed permission write must not leave a renamed role behind, the
        // catalog probe reads the SAME snapshot as the write, and the row lock below is
        // only a lock if the read that takes it is inside the transaction.
        await transaction(async (client) => {
          // The first lock: the operator, whose row the authority check below may lock.
          await declareUsersForAccessGraphWrite(client, [], { shared: actorId ? [actorId] : [], deadlineAt })
          // FOR UPDATE, as the first read of the role: two overlapping saves of the same role
          // would otherwise both read the pre-state under READ COMMITTED and interleave
          // their DELETE/INSERT pairs into the union of both desired sets.
          const locked = await client.query('SELECT id, name, updated_at FROM roles WHERE id=$1 FOR UPDATE', [id])
          await assertRoleCatalogAuthority(client, actorId)
          const lockedRow = (locked.rows as Array<{ id: string; name: string; updated_at?: unknown }>)[0]
          if (!lockedRow || await isRoleOfOthers((sql, params) => client.query(sql, params), orgId, id)) throw roleNotFound()
          before = { id: lockedRow.id, name: lockedRow.name }
          name = req.body?.name ?? lockedRow.name

          const storedUpdatedAt = toEpochMillis(lockedRow.updated_at)
          // A row with no usable timestamp carries no token to compare against; the lock
          // above is then the only arbitration available (documented on readExpectedUpdatedAt).
          if (expectedUpdatedAt !== null && storedUpdatedAt !== null && expectedUpdatedAt !== storedUpdatedAt) {
            throw new RolePermissionRequestError(
              409,
              'ROLE_MODIFIED',
              'This role changed since it was loaded; reload it and re-apply the change',
              { retryable: true },
            )
          }

          // Reserved display names (#6348 follow-up): a RENAME to one is refused unless this role owns
          // it; the stored name submitted back unchanged always passes. Compared TRIMMED, not canonical:
          // the editor sends `name.trim()` (RoleManagementView.vue), and the server reads names trimmed
          // anyway, so edge whitespace is no change — but `Admin` -> `admin` still is (fix round 1).
          if (String(name).trim() !== String(lockedRow.name ?? '').trim()) {
            const nameRefusal = reservedRoleNameRefusal(id, name)
            if (nameRefusal) throw nameRefusal
          }

          if (!desired) {
            await client.query('UPDATE roles SET name=$1, updated_at=now() WHERE id=$2', [name, id])
            return
          }
          const current = await client.query('SELECT permission_code FROM role_permissions WHERE role_id=$1', [id])
          beforeCodes = (current.rows as Array<{ permission_code: string }>)
            .map((row) => row.permission_code)
            .sort()

          if (expectedPermissions && !sameCodeSet(expectedPermissions, beforeCodes)) {
            throw new RolePermissionRequestError(
              409,
              'ROLE_MODIFIED',
              'This role changed since it was loaded; reload it and re-apply the change',
              { retryable: true },
            )
          }

          const beforeSet = new Set(beforeCodes)
          added = desired.filter((code) => !beforeSet.has(code))
          removed = beforeCodes.filter((code) => !desired.includes(code))

          // Authority BEFORE the catalog probe: a refused caller learns nothing about
          // which of its guessed codes exist.
          await assertRoleGrantAuthority({ client, actorId, roleId: id, added, removed })
          await assertCodesInCatalog(client, added)

          await client.query('UPDATE roles SET name=$1, updated_at=now() WHERE id=$2', [name, id])
          if (!added.length && !removed.length) return
          // An empty desired set makes the NOT-IN predicate true for every row, i.e. it
          // clears the role — which is exactly what a fully unchecked grid means.
          await client.query('DELETE FROM role_permissions WHERE role_id=$1 AND permission_code <> ALL($2::text[])', [id, desired])
          for (const p of added) {
            await client.query('INSERT INTO role_permissions(role_id, permission_code) VALUES ($1,$2) ON CONFLICT DO NOTHING', [id, p])
          }
        })
      } catch (error) {
        if (error instanceof RolePermissionRequestError) {
          if (error.status !== 404) {
            await recordRoleWriteRefusal({ action: 'update', actorId, roleId: id, error })
          }
          return sendRolePermissionRequestError(res, error)
        }
        if (sendIfUserAccessRefusal(res, error)) return
        // Whether the change was committed is not known: the memo of the members is dropped as
        // if it was. Dropping it only sends the next read to the database.
        if (error instanceof UserAccessOutcomeUnknownError) {
          await settlePostCommitEffect<number | null>({ label: 'cache_fanout', action: 'update', roleId: id }, () => invalidateRoleMembers(id), null)
        }
        // O2-S2: marker 40001 → retryable 409.
        if (sendIfRecoveryConflict(res, error)) return
        return sendRoleWriteFailure(res, error, 'update', id)
      }

      // Post-commit side effect, not part of the atomic write set (the same split
      // admin-users.ts uses). `req.user.permissions` is served from the
      // listUserPermissions memo, and rbacGuard trusts that list BEFORE it asks the DB,
      // so without this fan-out a revoked code stays effective for up to
      // RBAC_CACHE_TTL_MS (default 60s) — a revoke that fails OPEN. The affected
      // population is exactly the role's members: the memo is keyed per user, and a role
      // change reaches a user only through user_roles. The memo is process-local, so in a
      // multi-instance deployment the OTHER instances still carry their own stale entries
      // until the TTL expires; this fan-out cannot reach them.
      // ...and it runs through settlePostCommitEffect, because the row is already committed:
      // a rejection here would otherwise escape this handler unanswered (no asyncHandler on
      // this router), and a 500 would report a landed write as a failed one.
      const membersInvalidated = (added.length || removed.length)
        ? await settlePostCommitEffect<number | null>(
          { label: 'cache_fanout', action: 'update', roleId: id },
          () => invalidateRoleMembers(id),
          null,
        )
        : 0

      await settlePostCommitEffect<void>(
        { label: 'audit', action: 'update', roleId: id },
        () => auditLog({
          actorId,
          actorType: 'user',
          action: 'update',
          resourceType: 'role',
          resourceId: id,
          meta: {
            before: desired ? { ...before, permissions: beforeCodes } : before,
            after: desired ? { id, name, permissions: desired } : { id, name },
            permissionsChanged: added.length > 0 || removed.length > 0,
            permissionsAdded: added,
            permissionsRemoved: removed,
            membersInvalidated,
          },
        }),
        undefined,
      )
      return res.json({ ok: true, data: desired ? { id, name, permissions: desired } : { id, name } })
    }
    const beforeMemory = roles.get(id)
    if (!beforeMemory) return res.status(404).json({ ok: false, error: { code: 'NOT_FOUND', message: 'Role not found' } })
    if (stockPrepRole && desired && expectedPermissions && !sameCodeSet(expectedPermissions, beforeMemory.permissions)) {
      const error = new RolePermissionRequestError(409, 'ROLE_MODIFIED', 'Refresh permissions and try again.', { retryable: true })
      await recordRoleWriteRefusal({ action: 'update', actorId, roleId: id, error })
      return sendRolePermissionRequestError(res, error)
    }
    const memoryName = req.body?.name ?? beforeMemory.name
    // The same absent-vs-present contract as the DB branch. The catalog probe and the
    // authority gate are DB-backed and have no counterpart here: this branch only runs
    // with no pool at all, where there is no permissions catalog to check against — and
    // where this Map grants nothing, because rbac/service answers every authorization
    // question `false` without a pool.
    const next = { ...beforeMemory, name: memoryName, ...(desired ? { permissions: desired } : {}) }
    roles.set(id, next)
    await auditLog({ actorId, actorType: 'user', action: 'update', resourceType: 'role', resourceId: id, meta: { before: beforeMemory, after: next } })
    return res.json({ ok: true, data: next })
  })

  /**
   * DELETE — the widest revocation this router offers: every code the role carries, for every
   * member, at once. Hence the same admit set as PUT (`readRoleDeleteProtection`): the platform-admin
   * role, a namespace main-admin role and an admin-equivalent role are platform-administrator only.
   *
   * MEMBERSHIPS GO WITH A MAIN-ADMIN OR ADMIN-EQUIVALENT ROLE. The migrated schema has no foreign
   * key from `user_roles` (nor `role_permissions`) to `roles` (the Kysely chain creates both without
   * one; see the SCHEMA CAVEAT on `sendRoleWriteFailure`), so deleting the `roles` row alone left
   * every membership standing — and delegated-admin identity is DERIVED from the held role id, so
   * the members of a deleted `<ns>_admin` stayed delegated admins with their whole audience. Such a
   * delete now removes the role's `user_roles` rows through the role-assignment boundary
   * (`unassignUserRoles`, scope `platform-admin` — the caller was just proven one) on THIS
   * transaction's client, which also drops each member's delegated audience for the namespace once
   * no other held role derives it. Before that unassign, the same transaction locks
   * `namespace-admission` and user rows for the actor and snapshotted members in sorted id order. The role row
   * lock is already held, matching delegated unassign (role lock, then the user lock). A scope
   * insert that holds the user lock cannot commit an audience row this cleanup did not see.
   * A membership that arrives after the snapshot is not in that lock set. Membership, audience
   * and the role row commit or roll back together. The seeded `admin` role is not deleted at
   * all: a role_id ON DELETE CASCADE would remove every admin membership and bypass the
   * last-admin guard. That DELETE answers 409 before any membership or role write.
   *
   * Deleting an existing ordinary role removes its `user_roles` and `role_permissions` rows in this
   * transaction, together with the `roles` row. A DELETE of an id with no `roles` row and no
   * protection writes nothing and answers 200.
   *
   * GRANTS GO WITH IT TOO: the role's grants, memberships and catalog row commit together.
   */
  r.delete('/api/roles/:id', rbacGuard('roles', 'write'), async (req: Request, res: Response) => {
    const id = req.params.id
    const actorId = req.user?.id?.toString()
    if (await refusesRoleCatalogChange(res, 'delete', actorId, id)) return
    // Before any lock or write. A platform administrator used to be allowed through, and
    // a role_id CASCADE then removed every admin membership. The refusal does not depend
    // on whether that foreign key exists.
    if (id === PLATFORM_ADMIN_ROLE_ID) {
      const error = new RolePermissionRequestError(
        409,
        'RESERVED_ADMIN_ROLE_DELETE_FORBIDDEN',
        'The reserved platform administrator role cannot be deleted',
        { roleId: id },
      )
      await recordRoleWriteRefusal({ action: 'delete', actorId, roleId: id, error })
      return sendRolePermissionRequestError(res, error)
    }
    if (pool) {
      const orgId = isMultiOrgStrict() ? actingOrgOf(req) : null
      let before: unknown = null
      let memberIds: string[] = []
      let membershipRemoval: RoleAssignmentResult | undefined
      // Set immediately before the first membership / grant statement: a failure after it belongs to
      // the `roles:delete-admin-role` recovery-census site (that write set reaches `user_roles` and
      // `role_permissions`).
      let removesProtectedMemberships = false
      // The members the delete declared last: kept for the case in which its outcome is not known.
      let plannedMemberIds: string[] = []
      try {
        // Before the capacity limit is asked and before any lock: a caller without the authority
        // a protected role asks for is refused here, by a read that takes no lock and ends in the
        // same decision as the check under the locks. What the caller learns does not depend on
        // how many members the role has. The transaction asks again.
        // In strict mode a role another organization made is not there: nothing is read, locked or deleted, and the answer
        // and the audit are those of an id nobody has.
        const others = await isRoleOfOthers(onPool, orgId, id)
        const plannedProtection = others ? null : await readRoleDeleteProtection(pool, id)
        if (plannedProtection && !await readsAsPlatformActorAuthority(pool, actorId, { requireLiveRbacAdmin: true })) {
          throw protectedRoleDeleteRefusal(id, plannedProtection)
        }
        const deadlineAt = requestWriteDeadlineAt()
        // A delete takes the role away from every member, so it declares every member, and the
        // operator it reads. The members are found by reading: they are read outside the
        // transaction, held against the capacity limit together with the operator, declared as
        // the first lock, and read again under the role row lock. A member that was not declared
        // stops the transaction before any account is locked; the delete is then planned once
        // more, and a second plan that does not hold either is answered as stale.
        if (!others) await applyWithDeclaredUsers({
          batch: 'role-delete',
          capacity: requireUserAccessBatchCapacity('role-delete'),
          plan: async () => {
            plannedMemberIds = await readRoleMemberIds(id)
            return actorId ? [...plannedMemberIds, actorId] : plannedMemberIds
          },
          changed: (error) => error instanceof RoleDeletePlanChanged,
          unstable: () => new RolePermissionRequestError(
            409,
            'AUTHORIZATION_INPUT_PLAN_STALE',
            'The members of this role changed while it was being deleted; retry this change',
            { retryable: true },
          ),
        }, async () => {
          const declaredMemberIds = new Set(plannedMemberIds)
          before = null
          memberIds = []
          membershipRemoval = undefined
          removesProtectedMemberships = false
          await transaction(async (client) => {
            // The first lock: every member, and the operator as the basis of the decision.
            // Not declared as a complete set. A complete set refuses every user row lock outside
            // the users it holds exclusively, and the operator is declared shared here while its
            // row is locked to read its authority. So nothing below the route stops this
            // transaction from locking or writing one more user: the check of the members read
            // again under the role row lock, right below, and the check of the members an ordinary
            // role delete removed, further down, are what hold it to the declared users.
            // Whoever adds a user row lock or a user write to this transaction declares that user
            // above.
            await declareUsersForAccessGraphWrite(client, plannedMemberIds, { shared: actorId ? [actorId] : [], deadlineAt })
            // FOR UPDATE, as the first read of the role: PUT/POST take the same row lock before touching
            // role_permissions, so the classification below cannot miss an admin code they add.
            const { rows } = await client.query('SELECT id, name FROM roles WHERE id=$1 FOR UPDATE', [id])
            if (await isRoleOfOthers((sql, params) => client.query(sql, params), orgId, id)) return
            before = rows[0] ?? null
            // Deleting the seeded platform-admin role removes the only row `isAdmin` looks for,
            // i.e. it de-administrates the platform — the same blast radius as emptying its
            // permission set, which the PUT gate reserves for a platform administrator. A
            // surgical revoke and a delete must not have different admit sets, or the gate is
            // just a detour. The same holds for a main-admin or admin-equivalent role.
            const protection = await readRoleDeleteProtection(client, id)
            // The member snapshot, taken BEFORE the row goes and INSIDE this transaction. Before,
            // because `user_roles.role_id → roles(id)` is ON DELETE CASCADE where that FK exists
            // (migrations/033_create_rbac_core.sql:36) and the rows are gone afterwards. Inside,
            // because it is PRE-commit: a failed read answers the 500 below with nothing deleted.
            memberIds = await readRoleMemberIds(id, client)
            // Under the role row lock: a member this delete did not declare stops it here.
            if (memberIds.some((memberId) => !declaredMemberIds.has(memberId))) throw new RoleDeletePlanChanged()
            if (protection && !await lockRoleCatalogAuthority(client, actorId, memberIds)) {
              throw protectedRoleDeleteRefusal(id, protection)
            }
            if (!protection) await assertRoleCatalogAuthority(client, actorId)
            if (protection && protection.kind !== 'platform_admin_role') {
              removesProtectedMemberships = true
              if (memberIds.length > 0) {
                membershipRemoval = await unassignUserRoles({
                  userIds: memberIds,
                  roleId: id,
                  scope: { kind: 'platform-admin' },
                  executor: client,
                })
              }
            }
            const removesOrdinaryRole = !protection && before !== null
            // The ordinary-role helper locks its members' version rows before the deletion.
            if (removesProtectedMemberships) {
              await bumpSubjectAuthorizationVersions(client, memberIds)
            }
            if (removesOrdinaryRole) {
              membershipRemoval = await unassignOrdinaryRoleMembers(client, id, (observed) => {
                if (observed.some((memberId) => !declaredMemberIds.has(memberId))) throw new RoleDeletePlanChanged()
              })
              // The delete removes every membership of the role, also one that was written after
              // the members were read again above. Such a member was not declared: the
              // transaction ends here with nothing written, and the delete is planned once more.
              if (membershipRemoval.affectedUserIds.some((memberId) => !declaredMemberIds.has(memberId))) throw new RoleDeletePlanChanged()
              memberIds = [...new Set([...memberIds, ...membershipRemoval.affectedUserIds])]
            }
            if (removesProtectedMemberships || removesOrdinaryRole) {
              await client.query('DELETE FROM role_permissions WHERE role_id=$1', [id])
              await client.query('DELETE FROM roles WHERE id=$1', [id])
            }
          })
        })
      } catch (error) {
        if (error instanceof RolePermissionRequestError) {
          await recordRoleWriteRefusal({ action: 'delete', actorId, roleId: id, error })
          return sendRolePermissionRequestError(res, error)
        }
        if (sendIfUserAccessRefusal(res, error)) return
        // Whether the delete was committed is not known: the memo of every member it planned for
        // or met is dropped as if it was. Dropping it only sends the next read to the database.
        if (error instanceof UserAccessOutcomeUnknownError) {
          const affected = Array.from(new Set([...plannedMemberIds, ...memberIds]))
          await settlePostCommitEffect<number | null>({ label: 'cache_fanout', action: 'delete', roleId: id }, async () => invalidateMembers(affected), null)
        }
        if (removesProtectedMemberships) {
          // O2-S2, census site `roles:delete-admin-role`: the membership removal DELETEs from
          // `user_roles` (trg_user_roles_recovery_authority_lock, user lease) and the grant removal
          // from `role_permissions` (trg_role_permissions_recovery_authority_lock, role lease), so a
          // marker 40001 under a held lease is constructible here → retryable 409.
          if (sendIfRecoveryConflict(res, error)) return
          return sendRoleWriteFailure(res, error, 'delete', id)
        }
        // O2-S2, census site `roles:delete`: map a lease conflict on either cleanup write to 409.
        if (sendIfRecoveryConflict(res, error)) return
        return sendRoleWriteFailure(res, error, 'delete', id)
      }
      // The revocation this router offers with the WIDEST blast radius — every code the role
      // carried, for every member — and until now the only write path with no fan-out at all:
      // the members kept the whole revoked set for up to RBAC_CACHE_TTL_MS (rbac/service.ts:13,
      // default 60s), because rbacGuard trusts the per-user memo before it asks the DB. Same
      // process-local limit as PUT's: other instances expire on their own TTL.
      const membersInvalidated = await settlePostCommitEffect<number | null>(
        { label: 'cache_fanout', action: 'delete', roleId: id },
        async () => invalidateMembers(memberIds),
        null,
      )
      // Post-commit and best-effort by contract (it never throws): one entry per member whose
      // delegated audience the membership removal dropped. Counts only.
      await auditDelegatedAdminScopeCleanup({
        actorId,
        roleId: id,
        trigger: 'role_deleted',
        cleanup: membershipRemoval?.delegatedAdminScopeCleanup,
      })
      const membershipsRemoved = membershipRemoval?.affectedUserIds.length ?? 0
      await settlePostCommitEffect<void>(
        { label: 'audit', action: 'delete', roleId: id },
        () => auditLog({ actorId, actorType: 'user', action: 'delete', resourceType: 'role', resourceId: id, meta: { before, membersInvalidated, membershipsRemoved } }),
        undefined,
      )
      return res.json({ ok: true, data: { id } })
    }
    const before = roles.get(id)
    roles.delete(id)
    await auditLog({ actorId, actorType: 'user', action: 'delete', resourceType: 'role', resourceId: id, meta: { before } })
    return res.json({ ok: true, data: { id } })
  })

  return r
}

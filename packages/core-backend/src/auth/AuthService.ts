/**
 * 真实的认证服务实现
 * 替换之前的mock实现
 */

import * as jwt from 'jsonwebtoken'
import jwtTimespan from 'jsonwebtoken/lib/timespan'
import * as bcrypt from 'bcryptjs'
import * as crypto from 'node:crypto'
import type { query } from '../db/pg'
import { poolManager } from '../integration/db/connection-pool'
import { userAccessTransaction } from './user-access-transaction'
import { isSessionOrgId, namedOrgId, membershipAtHomeSql } from '../org/org-membership-at-home'
import { Logger } from '../core/logger'
import { secretManager } from '../security/SecretManager'
import { getBcryptSaltRounds, getProductionAuthSecurityIssues, resolveRuntimeJwtSecret } from '../security/auth-runtime-config'
import { invalidateUserPerms, isAdmin as isRbacAdmin, listUserPermissions } from '../rbac/service'
import { strictGuardLookups } from '../rbac/strict-guard-lookups'
import { supportsAttendanceSelfService } from '../config/product-mode'
import {
  ATTENDANCE_SELF_SERVICE_NAMESPACE,
  decideAttendanceSelfServiceBackfill,
  parseAttendanceSelfServiceAdmissionRows,
} from './attendanceSelfServiceBackfill'
import { isUserSessionRevoked } from './session-revocation'
import { isSessionTokenPayload } from './session-token-kind'
import { classifyVerifiedSessionPayload, verifyPersistedStrictSession } from './strict-dingtalk-entry'
import { createUserSession, isUserSessionActive } from './session-registry'
import {
  assertAliasCutoverAllowed,
  claimNonEmptyLoginAliasesOrThrow,
  findUserIdByLoginAlias,
  isAuthLoginAliasCutoverEnabled,
} from './login-alias-service'
import type { AliasQueryClient } from './login-alias-service'
import { assignUserRoles } from '../rbac/role-assignment'
import { lockNamespaceAdmissionWrites } from '../rbac/namespace-admission'
import { evaluateUserAuthenticationGate } from './user-activation'
import { mayHoldRights } from '../org/grant-target'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { readSessionOrgState } from '../org/org-membership'
import { isRecoveryAuthorityBusyError } from '../multitable/recovery-authorization-stability'
import { isSessionRenewalBusyError, lockUserAccessShared } from './user-access-lock'
import { isDatabaseSchemaError } from '../utils/database-errors'

export interface User {
  id: string
  email: string | null
  username?: string | null
  name: string
  mobile?: string | null
  role: string
  permissions: string[]
  tenantId?: string
  is_active?: boolean
  must_change_password?: boolean
  activation_status?: string
  local_password_set?: boolean
  created_at: Date
  updated_at: Date
  // Index signature for compatibility with Express.Request.user
  [key: string]: unknown
}

// Database user row type (includes password_hash)
interface UserRow extends User {
  password_hash: string
}

const USER_AUTH_SELECT =
  'id, email, username, mobile, name, role, permissions, password_hash, access_generation, is_active, must_change_password, activation_status, local_password_set, created_at, updated_at'

export interface TokenPayload {
  userId: string
  email: string
  role: string
  tenantId?: string
  sid?: string
  iat: number
  exp: number
}

/** Claims of a verified session token. Older session tokens name the user in `id` or `sub`. */
type SessionTokenClaims = TokenPayload & { id?: string; sub?: string }
type TokenVerificationOptions = { readOnlyPermissionCheck?: boolean; multiOrgStrict?: boolean; throwOnReadFailure?: boolean }
type SessionClient = { query: typeof query }
type SessionRequestInfo = { ipAddress?: string | null; userAgent?: string | null }
type SessionRenewal = { kind: 'ok'; token: string; user: User } | { kind: 'changed' } | { kind: 'not_member' }

export interface AuthConfig {
  jwtSecret: string
  jwtExpiry: string | number
  saltRounds: number
}

const ATTENDANCE_SELF_SERVICE_ROLE_ID = 'attendance_employee'
/** The closed set this service may assign. Both call sites below pass only this id. */
const SELF_SERVICE_ASSIGNABLE_ROLE_IDS = [ATTENDANCE_SELF_SERVICE_ROLE_ID] as const
const ATTENDANCE_SELF_SERVICE_PERMISSIONS = ['attendance:read', 'attendance:write'] as const

// P23: user_roles (and users) are among exact-anchor recovery's eight recovery-authority
// tables. A write that lands while recovery holds the per-subject lease fails fast with
// Postgres SQLSTATE 40001 (see recovery-authorization-stability.ts's
// isRecoveryAuthorityBusyError / RECOVERY_AUTHORITY_BUSY_MARKER — reused here, not
// re-derived). That is transient and retryable, so both retry sites below reuse these
// constants: backfillAttendanceSelfService retries its locked transaction a bounded number of times
// in-process (read-path backfill in resolveRbacProfile), and register() retries its WHOLE
// user-creation transaction the same bounded number of times (O2-S1 — a 40001 aborts the
// open transaction, so per-statement retry inside it is impossible; the retry unit is the
// transaction). USER_ROLE_ASSIGNMENT_RETRY_LIMIT is the total number of attempts (not
// "retries after the first"); the backoff is small because a busy lease must not add much
// latency to every authenticated request for a user missing attendance permissions.
export const USER_ROLE_ASSIGNMENT_RETRY_LIMIT = 3
const USER_ROLE_ASSIGNMENT_RETRY_BASE_DELAY_MS = 20

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function throwAuthUnavailable(cause: unknown): never {
  throw Object.assign(new Error('Authentication unavailable', { cause }), { code: 'AUTH_UNAVAILABLE' })
}

/**
 * O2-A3 (gate NIT-2): the register-path discrimination between "identity already taken"
 * (swallow to `null` → the route's 409 "already exists") and every other failure
 * (rethrow → the route's real 500). Register claims only the email alias, so an
 * ALIAS_CONFLICT LoginAliasClaimError here IS an email-identity conflict (a WRITE_FAILED
 * one is a real write failure and must rethrow); Postgres 23505 on this path is the
 * users email unique index (user_permissions/user_roles both insert with
 * ON CONFLICT DO NOTHING, and the id is a fresh randomUUID). NOT a general-purpose
 * duplicate detector — scoped to register()'s write set only.
 *
 * Duck-typed on `.code` rather than a bare `instanceof LoginAliasClaimError` (gate #5018
 * NIT-3, lesson 判据本身也要被攻击): under a duplicated module instance `instanceof`
 * silently fails and a genuine ALIAS_CONFLICT would rethrow → generic 500 instead of the
 * truthful 409. `'ALIAS_CONFLICT'` is produced only by LoginAliasClaimError on this
 * write set (Postgres errors carry SQLSTATE codes), so the duck-type does not widen the
 * criterion; `'ALIAS_WRITE_FAILED'` still falls through to rethrow.
 */
function isDuplicateIdentityConflict(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false
  const code = (error as { code?: unknown }).code
  return code === 'ALIAS_CONFLICT' || code === '23505'
}

/**
 * Thrown when every retry against a recovery-authority-busy (40001) write
 * is exhausted. Named and exported so callers (and tests) can distinguish "role assignment is
 * retryable-failed" from every other error assignUserRoles used to swallow unconditionally.
 */
export class UserRoleAssignmentRecoveryBusyError extends Error {
  readonly code = 'USER_ROLE_ASSIGNMENT_RECOVERY_BUSY'
  readonly retryable = true

  constructor(readonly userId: string, readonly roleIds: readonly string[], cause: unknown) {
    super('User role assignment did not persist: recovery authority lease is busy')
    this.name = 'UserRoleAssignmentRecoveryBusyError'
    if (cause !== undefined) {
      ;(this as { cause?: unknown }).cause = cause
    }
  }
}

// True unless `single_home` is enforced and the membership's organization is not the user's home. The mode is read
// without a row lock: this runs on every authenticated request.
const SESSION_HOME_CROSS_CHECK = membershipAtHomeSql('uo.user_id', 'uo.org_id')

export class AuthService {
  private config: AuthConfig
  private logger: Logger

  constructor() {
    this.logger = new Logger('AuthService')
    const secret = secretManager.get('JWT_SECRET', { required: false })
    this.config = {
      jwtSecret: resolveRuntimeJwtSecret(secret),
      jwtExpiry: process.env.JWT_EXPIRY || '24h',
      saltRounds: getBcryptSaltRounds()
    }

    // Production security validation
    this.validateProductionSecurity(secret)
  }

  private validateProductionSecurity(secretValue?: string): void {
    if (process.env.NODE_ENV === 'production') {
      const issues = getProductionAuthSecurityIssues(process.env, secretValue)

      // Check JWT expiry
      if (this.config.jwtExpiry === '24h') {
        this.logger.warn('Using default JWT expiry (24h). Consider shorter expiry for production.')
      }

      if (issues.length > 0) {
        this.logger.error('PRODUCTION SECURITY ISSUES:')
        issues.forEach(issue => this.logger.error(`  - ${issue}`))
        this.logger.error('Please fix these issues before deploying to production!')
      }
    }
  }

  private trustTokenClaimsEnabled(): boolean {
    if (!(process.env.RBAC_TOKEN_TRUST === 'true' || process.env.RBAC_TOKEN_TRUST === '1')) {
      return false
    }

    return process.env.NODE_ENV !== 'production'
  }

  private createSessionId(): string {
    if (typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID()
    }
    return crypto.randomBytes(16).toString('hex')
  }

  private normalizeClaimStringArray(value: unknown): string[] {
    if (!Array.isArray(value)) return []
    return value
      .map((item) => String(item ?? '').trim())
      .filter(Boolean)
  }

  private normalizeClaimString(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }

  /**
   * Dev-only exception (NODE_ENV !== production && RBAC_TOKEN_TRUST): trusts JWT claims
   * without DB activation gate. Production never enables this path. Not a substitute for
   * T1 fail-closed verifyToken DB path.
   */
  private buildTrustedTokenUser(
    payload: TokenPayload & { id?: string; sub?: string; roles?: unknown; perms?: unknown; name?: unknown; email?: unknown; role?: unknown },
  ): User | null {
    if (!this.trustTokenClaimsEnabled()) return null

    const userId = this.resolveTokenUserId(payload)
    if (!userId) return null

    const roles = this.normalizeClaimStringArray(payload.roles)
    const permissions = this.normalizeClaimStringArray(payload.perms)
    if (roles.length === 0 && permissions.length === 0) return null

    const role =
      roles.includes('admin')
        ? 'admin'
        : (typeof payload.role === 'string' && payload.role.trim() ? payload.role.trim() : roles[0] || 'user')
    const email =
      typeof payload.email === 'string' && payload.email.trim().length > 0
        ? payload.email.trim()
        : `${userId}@trusted-token.local`
    const name =
      typeof payload.name === 'string' && payload.name.trim().length > 0
        ? payload.name.trim()
        : 'Trusted Token User'
    const tenantId = namedOrgId(payload.tenantId)

    return {
      id: userId,
      email,
      name,
      role,
      permissions,
      ...(tenantId ? { tenantId } : {}),
      is_active: true,
      activation_status: 'activated',
      local_password_set: true,
      created_at: new Date(0),
      updated_at: new Date(0),
      roles,
      perms: permissions,
    }
  }

  /**
   * 验证JWT token
   */
  async verifyToken(token: string, options?: TokenVerificationOptions): Promise<User | null> {
    const throwOnReadFailure = options?.throwOnReadFailure === true
    try {
      // Keep signature and expiry failures inside the token check, before any database read.
      const payload = throwOnReadFailure ? this.readTokenPayload(token) : this.verifySessionTokenPayload(token)
      if (!payload) {
        this.logger.warn('Token verification failed: not a session token')
        return null
      }
      const sessionClass = classifyVerifiedSessionPayload(payload)
      if (sessionClass === 'conflict') {
        this.logger.warn('Token verification failed: strict session is not an ordinary session')
        return null
      }
      if (sessionClass === 'strict') {
        const strict = options?.multiOrgStrict ?? isMultiOrgStrict()
        return await userAccessTransaction(async (client) => {
          await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
          const principal = await verifyPersistedStrictSession({
            query: (sql, params) => client.query(sql, params),
          }, payload)
          if (!principal || !strict) return principal
          // MO-S1: as for an ordinary session, a strict server keeps the organization on the caller only while they
          // can act in it. The session itself stays good for the session endpoints.
          const state = await readSessionOrgState(
            async (sql, params) => ({ rows: (await client.query(sql, params)).rows ?? [] }),
            principal.id,
            principal.tenantId,
          )
          if (state === 'active') return principal
          const { tenantId: _tenantId, ...withoutOrg } = principal
          return withoutOrg
        })
      }
      const userId = this.resolveTokenUserId(payload)
      if (!userId) {
        this.logger.warn('Token verification failed: missing user identity claim')
        return null
      }

      const trustedUser = this.buildTrustedTokenUser(
        payload as TokenPayload & { id?: string; sub?: string; roles?: unknown; perms?: unknown; name?: unknown; email?: unknown; role?: unknown },
      )
      if (trustedUser) {
        return trustedUser
      }

      // 从数据库获取最新用户信息
      const user = await this.getUserById(userId, options)
      if (!user) {
        return null
      }

      // T1: fail-closed on pending / invalid activation / inactive (shared gate).
      if ((options?.readOnlyPermissionCheck === true && user.is_active !== true) || evaluateUserAuthenticationGate(user)) {
        return null
      }

      if (await isUserSessionRevoked(user.id, payload.iat)) {
        this.logger.warn(`Token verification failed: session revoked for user ${user.id}`)
        return null
      }

      if (typeof payload.sid === 'string' && payload.sid.trim().length > 0) {
        const active = await isUserSessionActive(user.id, payload.sid.trim())
        if (!active) {
          this.logger.warn(`Token verification failed: session ${payload.sid} inactive for user ${user.id}`)
          return null
        }
      }

      const tenantClaim = namedOrgId(payload.tenantId)
      const tenantId = tenantClaim
        ? await this.resolveSessionTenantId(user.id, tenantClaim, undefined, options?.multiOrgStrict, throwOnReadFailure)
        : undefined
      return this.sanitizeUser(tenantId ? { ...user, tenantId } : user)
    } catch (error) {
      if (options?.readOnlyPermissionCheck === true && !(error instanceof jwt.JsonWebTokenError)) throw error
      this.logger.warn('Token verification failed', error instanceof Error ? error : undefined)
      if (throwOnReadFailure) throw error
      return null
    }
  }

  /** Use the same expiry function as jsonwebtoken's signer with the issue time reserved at registration. */
  sessionExpiresAt(issuedAt: number): number {
    if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0) throw new Error('Invalid session issue time')
    const expiry = this.config.jwtExpiry
    if (typeof expiry === 'string' ? expiry.length === 0 : !Number.isInteger(expiry)) {
      throw new Error('Invalid session lifetime')
    }
    const expiresAt: number | undefined = jwtTimespan(expiry, issuedAt)
    if (expiresAt === undefined || !Number.isSafeInteger(expiresAt)) throw new Error('Invalid session lifetime')
    return expiresAt
  }

  /** 创建JWT token */
  createToken(user: User, options: { sid?: string; externalAuth?: boolean; issuedAt?: number } = {}): string {
    const externalAuth = options.externalAuth === true
    const sid = typeof options.sid === 'string' && options.sid.trim().length > 0 ? options.sid.trim() : undefined
    if (externalAuth) {
      if (!sid || !sid.startsWith('xs.')) {
        const error = new Error('STRICT_SESSION_SID_REQUIRED')
        ;(error as Error & { code?: string }).code = 'STRICT_SESSION_SID_REQUIRED'
        throw error
      }
    } else if (sid?.startsWith('xs.')) {
      const error = new Error('STRICT_SESSION_SID_REFUSED')
      ;(error as Error & { code?: string }).code = 'STRICT_SESSION_SID_REFUSED'
      throw error
    }
    if (options.issuedAt !== undefined && (!Number.isSafeInteger(options.issuedAt) || options.issuedAt <= 0)) {
      throw new Error('Invalid session issue time')
    }
    const payload: Omit<TokenPayload, 'iat' | 'exp'> & { xa?: true; iat?: number } = {
      userId: user.id,
      email: user.email ?? '',
      role: user.role,
      ...(isSessionOrgId(user.tenantId) ? { tenantId: namedOrgId(user.tenantId) } : {}),
      ...(sid ? { sid } : {}),
      ...(options.issuedAt === undefined ? {} : { iat: options.issuedAt }),
      ...(externalAuth ? { xa: true as const } : {}),
    }

    return jwt.sign(payload, this.config.jwtSecret, {
      expiresIn: this.config.jwtExpiry
    } as jwt.SignOptions)
  }

  /**
   * 检查用户权限
   */
  checkPermission(user: User, resource: string, action: string): boolean {
    // 超级管理员拥有所有权限
    if (user.role === 'admin') {
      return true
    }

    // 检查特定权限
    const requiredPermission = `${resource}:${action}`
    return user.permissions.includes(requiredPermission) || user.permissions.includes(`${resource}:*`)
  }

  /** The account checks of a password sign-in, shared with the acceptance of an invite. Null when the account may not sign in. */
  async checkPasswordLogin(identifier: string, password: string): Promise<User | null> {
    const user = await this.getUserByIdentifier(identifier)
    if (!user) {
      return null
    }

    // Password usability gate before bcrypt (pending / SSO-only accounts).
    const gate = evaluateUserAuthenticationGate(user, { requireLocalPassword: true })
    if (gate) {
      return null
    }

    // 验证密码
    const isValid = await bcrypt.compare(password, user.password_hash)
    // 返回用户信息（不包含密码hash）
    return isValid ? this.sanitizeUser(user) : null
  }

  /**
   * 用户登录
   */
  async login(
    identifier: string,
    password: string,
    options: SessionRequestInfo & { tenantId?: string | null; multiOrgStrict?: boolean; throwOnDatabaseFailure?: boolean } = {},
  ): Promise<{ user: User; token: string } | null> {
    try {
      const user = await this.checkPasswordLogin(identifier, password)
      if (!user) {
        return null
      }

      const sessionId = crypto.randomUUID()
      const tenantId = await this.resolveSessionTenantId(
        user.id, options.tenantId, undefined, options.multiOrgStrict, options.throwOnDatabaseFailure,
      ).catch(throwAuthUnavailable)
      const token = this.createToken(tenantId ? { ...user, tenantId } : user, { sid: sessionId, externalAuth: false })
      const payload = this.readTokenPayload(token)
      if (payload?.exp) {
        try {
          await createUserSession(user.id, {
            sessionId,
            expiresAt: new Date(payload.exp * 1000).toISOString(),
            ipAddress: options.ipAddress ?? null,
            userAgent: options.userAgent ?? null,
          })
        } catch (error) {
          throwAuthUnavailable(error)
        }
      }

      // 更新最后登录时间
      await this.updateLastLogin(user.id)

      return { user: tenantId ? { ...user, tenantId } : user, token }
    } catch (error) {
      // Surface alias cutover misconfiguration to operators (do not swallow as null login).
      if ((error as { code?: string } | null)?.code === 'ALIAS_CUTOVER_BLOCKED') {
        throw error
      }
      // The log names what the database said; the caller only learns that sign-in is unavailable.
      const reason = error instanceof Error && error.cause instanceof Error ? error.cause : error
      this.logger.error('Login error', reason instanceof Error ? reason : undefined)
      if (options.throwOnDatabaseFailure) throw error
      return null
    }
  }

  /**
   * The organization a session may be issued for: the requested one if the user is an active member of it, else their
   * only active membership. Once `single_home` is enforced that membership must also be in the user's home
   * organization (MO-A3a, appendix X.8 E2); the database keeps the two in step, this is the cross-check at issuance.
   * In strict multi-organization mode (MO-S1) the organization must also be registered and `active`, so a suspended or
   * closed one is never issued and is dropped from tokens already issued.
   */
  async resolveSessionTenantId(
    userId: string, requestedTenantId?: string | null, client?: SessionClient,
    multiOrgStrict: boolean = isMultiOrgStrict(), throwOnReadFailure = false,
  ): Promise<string | undefined> {
    const activeOrg = multiOrgStrict ? `
             AND EXISTS (SELECT 1 FROM orgs o WHERE o.org_id = uo.org_id AND o.status = 'active')` : ''
    const requested = namedOrgId(requestedTenantId)
    try {
      const pool = client ?? poolManager.get()
      if (requested) {
        const result = await pool.query(
          `SELECT uo.org_id
           FROM user_orgs uo
           JOIN users u ON u.id = uo.user_id
           WHERE uo.user_id = $1
             AND uo.org_id = $2
             AND uo.is_active = true
             AND u.is_active = true
             AND ${SESSION_HOME_CROSS_CHECK}${activeOrg}
           LIMIT 1${client ? ' FOR SHARE OF uo' : ''}`,
          [userId, requested],
        )
        return result.rows[0]?.org_id === requested && isSessionOrgId(requested) ? requested : undefined
      }

      const result = await pool.query(
        `SELECT uo.org_id
         FROM user_orgs uo
         JOIN users u ON u.id = uo.user_id
         WHERE uo.user_id = $1
           AND uo.is_active = true
           AND u.is_active = true
           AND ${SESSION_HOME_CROSS_CHECK}${activeOrg}
         ORDER BY uo.org_id ASC
         LIMIT 2${client ? ' FOR SHARE OF uo' : ''}`,
        [userId],
      )
      return result.rows.length === 1 && isSessionOrgId(result.rows[0]?.org_id)
        ? result.rows[0].org_id
        : undefined
    } catch (error) {
      // Only compatibility mode tolerates missing tables when a caller needs a reliable organization read.
      if (client || (throwOnReadFailure && (multiOrgStrict || !isDatabaseSchemaError(error)))) throw error
      this.logger.warn('Session tenant resolution failed', error instanceof Error ? error : undefined)
      return undefined
    }
  }

  // Reused from #5145's explicit membership selector; login resolution is unchanged.
  async listActiveMembershipOrgIds(userId: string, multiOrgStrict: boolean = isMultiOrgStrict()): Promise<string[]> {
    // MO-S1: strict mode offers no organization a switch would refuse.
    const activeOrg = multiOrgStrict ? ` AND EXISTS (SELECT 1 FROM orgs o WHERE o.org_id = uo.org_id AND o.status = 'active')` : ''
    const result = await poolManager.get().query(
      `SELECT uo.org_id
       FROM user_orgs uo
       JOIN users u ON u.id = uo.user_id
       WHERE uo.user_id = $1 AND uo.is_active = true AND u.is_active = true
         AND ${SESSION_HOME_CROSS_CHECK}${activeOrg}
       ORDER BY uo.org_id ASC`,
      [userId],
    )
    return result.rows
      .map((row: { org_id?: unknown }) => row.org_id)
      .filter((orgId: unknown): orgId is string => typeof orgId === 'string' && orgId.length > 0)
  }

  /**
   * 用户注册
   */
  // W4-PRE-1 policy (§3.3 item 2 of the Wave-4 onboarding design lock, docs/development/
  // attendance-vnext-wave4-onboarding-design-lock-20260721.md): this signature carries no org
  // parameter and this deployment-level self-service registration path has no source of an
  // authoritative org anywhere in its call chain — it is the design lock's own example of an
  // "org 不可知的路径(如部署级注册)". Per the explicit ticket instruction, an org-unknowable
  // path MUST record its policy and MUST NOT silently guess an org (e.g. defaulting to
  // 'default' — that string is the one-time zzzz20260114110000 backfill's semantics, not a
  // live admission default). Deliberately: this method does NOT write user_orgs. A user
  // created here has no org membership until an org-aware admission path (POST
  // /api/admin/users with attendanceOrgId, or directory sync admission) later adds one, or an
  // operator backfills it explicitly. Verified by
  // tests/integration/attendance-w4pre1-user-orgs-policy.db.test.ts (zero user_orgs rows for a
  // user created via this path).
  async register(email: string, password: string, name: string): Promise<User | null> {
    try {
      const pool = poolManager.get()
      const normalizedEmail = email.trim().toLowerCase()
      const existingIdentity = await pool.query(
        `SELECT 1
         FROM users
         WHERE lower(email) = $1
            OR ($2::boolean AND lower(username) = $1)
            OR ($2::boolean AND regexp_replace(COALESCE(mobile, ''), '\\s+', '', 'g') = $3)
         LIMIT 1`,
        [normalizedEmail, !isAuthLoginAliasCutoverEnabled(), email.trim().replace(/\s+/g, '')],
      )
      if (existingIdentity.rows.length > 0) {
        return null
      }

      // 加密密码 — self-service register is always activated + local password set
      const passwordHash = await bcrypt.hash(password, this.config.saltRounds)
      // Rights count in the home organization. A new account has none yet, so in strict mode it starts without rights.
      const strict = isMultiOrgStrict()
      const enableAttendanceSelfService = !strict && supportsAttendanceSelfService(process.env.PRODUCT_MODE)
      const registrationPermissions = strict ? [] : [
        'spreadsheet:read',
        'spreadsheet:write',
        'spreadsheets:read',
        'spreadsheets:write',
        ...(enableAttendanceSelfService
          ? ATTENDANCE_SELF_SERVICE_PERMISSIONS
          : []),
      ]

      // 创建用户
      const userId = crypto.randomUUID()
      const selfServiceRoleIds = enableAttendanceSelfService
        ? [ATTENDANCE_SELF_SERVICE_ROLE_ID]
        : []

      // P23 / O2-S1: user creation and self-service role assignment are ONE transaction —
      // the users, user_login_aliases, user_permissions and user_roles rows all commit or
      // none do. user_roles (and users) are recovery-authority tables, so any of these
      // writes can fail fast with 40001 while recovery holds the per-subject lease; a 40001
      // aborts the whole open transaction (later statements would fail with 25P02), so the
      // bounded retry re-runs the WHOLE transaction, reusing the same retry-limit/backoff
      // constants as the read-path backfill. Exhaustion throws the same named
      // UserRoleAssignmentRecoveryBusyError — but now with zero residue, unlike the
      // pre-slice shape where the user row stayed committed while the role was missing.
      for (let attempt = 1; ; attempt++) {
        let newUser: User | null
        try {
          newUser = await pool.transaction(async (client) => {
            const created = await this.createUserInTransaction(client, {
              id: userId,
              email,
              name,
              password_hash: passwordHash,
              role: 'user',
              permissions: registrationPermissions,
            })
            if (created && selfServiceRoleIds.length > 0) {
              await this.insertUserRolesOnce(client, userId, selfServiceRoleIds, 'creation')
            }
            return created
          })
        } catch (txnError) {
          if (isRecoveryAuthorityBusyError(txnError)) {
            if (attempt >= USER_ROLE_ASSIGNMENT_RETRY_LIMIT) {
              throw new UserRoleAssignmentRecoveryBusyError(userId, selfServiceRoleIds, txnError)
            }
            await delay(USER_ROLE_ASSIGNMENT_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1))
            continue
          }
          // O2-A3 (gate NIT-2): `null` must mean "identity already taken" and NOTHING
          // else — the registration route maps null to 409 "User with this email
          // already exists" (routes/auth.ts). A duplicate-identity conflict (the alias
          // claim losing a concurrent-register race, or the users email unique index
          // firing — the race twin of the email existence pre-check) keeps the
          // historical swallow-to-null; the whole transaction has rolled back,
          // fail-closed. Every OTHER transaction failure now rethrows, so the route's
          // catch answers its real 500 instead of fabricating an "exists" 409.
          if (isDuplicateIdentityConflict(txnError)) {
            this.logger.warn('Registration identity conflict', txnError instanceof Error ? txnError : undefined)
            return null
          }
          this.logger.warn('Database insert failed', txnError instanceof Error ? txnError : undefined)
          throw txnError
        }
        if (newUser && selfServiceRoleIds.length > 0) {
          // Only after the transaction actually committed — invalidating before commit
          // could refill the cache from a state the commit then supersedes.
          invalidateUserPerms(userId)
        }
        return newUser
      }
    } catch (error) {
      this.logger.error('Registration error', error instanceof Error ? error : undefined)
      // P23: bounded whole-transaction retries exhausted against a busy recovery lease.
      // Everything rolled back (no user/alias/permission/role residue — O2-S1), but
      // re-throw so the caller (the registration route in routes/auth.ts, which wraps this
      // call in its own try/catch) sees a retryable failure instead of a fabricated
      // success — never swallow this one to `null` alongside the ordinary "email already
      // exists" case.
      if (error instanceof UserRoleAssignmentRecoveryBusyError) throw error
      // O2-A3 (gate NIT-2): the same discrimination as the transaction catch — `null`
      // is reserved for "identity already taken". Anything else (bcrypt failure,
      // email existence-read failure, rethrown transaction failures passing
      // through) propagates to the route's own catch → its real 500, never a
      // fabricated "email already exists" 409.
      if (isDuplicateIdentityConflict(error)) return null
      throw error
    }
  }

  /**
   * 通过ID获取用户
   */
  private async getUserById(
    userId: string, options: TokenVerificationOptions = {}, allowDevelopmentFallback = true,
  ): Promise<(User & { password_hash: string }) | null> {
    const readOnlyPermissionCheck = options.readOnlyPermissionCheck === true
    const useDevelopmentFallback = allowDevelopmentFallback && !readOnlyPermissionCheck && process.env.NODE_ENV !== 'production'
    try {
      // 首先尝试从数据库获取
      try {
        const pool = poolManager.get()
        const result = await pool.query(
          `SELECT ${USER_AUTH_SELECT}, (to_jsonb(users) ->> 'deleted_at') AS deleted_at, (to_jsonb(users) ->> 'purged_at') AS purged_at FROM users WHERE id = $1`,
          [userId]
        )

        if (result.rows.length > 0) {
          const row = result.rows[0] as UserRow
          if (!allowDevelopmentFallback && evaluateUserAuthenticationGate(row)) return null
          const resolved = await this.resolveRbacProfile(row.id, row.role, Array.isArray(row.permissions) ? row.permissions : [], readOnlyPermissionCheck)
          return {
            id: row.id,
            email: row.email,
            username: row.username ?? null,
            mobile: row.mobile ?? null,
            name: row.name,
            role: resolved.role,
            permissions: resolved.permissions,
            ...(resolved.permissionCheckProfileUnknown ? { permissionCheckProfileUnknown: true } : {}),
            is_active: row.is_active,
            must_change_password: row.must_change_password,
            activation_status: row.activation_status,
            local_password_set: row.local_password_set,
            password_hash: row.password_hash,
            access_generation: Number(row.access_generation ?? 0),
            deleted_at: (row as UserRow & { deleted_at?: string | null }).deleted_at ?? null,
            purged_at: (row as UserRow & { purged_at?: string | null }).purged_at ?? null,
            created_at: row.created_at,
            updated_at: row.updated_at
          }
        }
      } catch (dbError) {
        if (readOnlyPermissionCheck || (options.throwOnReadFailure && !useDevelopmentFallback)) throw dbError
        this.logger.warn('Database query failed', dbError instanceof Error ? dbError : undefined)
      }

      // 降级：返回mock用户（非生产环境）
      if (useDevelopmentFallback) {
        return {
          id: userId,
          email: 'dev@metasheet.com',
          username: 'dev-user',
          name: 'Development User',
          mobile: null,
          role: 'admin',
          permissions: ['*:*'],
          is_active: true,
          must_change_password: false,
          activation_status: 'activated',
          local_password_set: true,
          password_hash: await bcrypt.hash('dev123', this.config.saltRounds),
          created_at: new Date(),
          updated_at: new Date()
        }
      }

      return null
    } catch (error) {
      if (readOnlyPermissionCheck || options.throwOnReadFailure) throw error
      this.logger.error('Get user by ID error', error instanceof Error ? error : undefined)
      return null
    }
  }

  /**
   * 通过邮箱、用户名或手机号获取用户
   */
  private async getUserByIdentifier(identifier: string): Promise<(User & { password_hash: string }) | null> {
    try {
      const trimmedIdentifier = identifier.trim()
      if (!trimmedIdentifier) return null

      try {
        const pool = poolManager.get()

        // T2b: alias-only login (no OR fallback to users.email/username/mobile).
        // Enforce admin-alias readiness gate on every auth path that would use aliases —
        // enabling AUTH_LOGIN_USE_ALIASES without a password-capable admin must not lock
        // operators out while reporting ready:true elsewhere.
        if (isAuthLoginAliasCutoverEnabled()) {
          await assertAliasCutoverAllowed()
          const userId = await findUserIdByLoginAlias(trimmedIdentifier)
          if (!userId) return null
          const byId = await pool.query(
            `SELECT ${USER_AUTH_SELECT}, (to_jsonb(users) ->> 'deleted_at') AS deleted_at, (to_jsonb(users) ->> 'purged_at') AS purged_at FROM users WHERE id = $1 LIMIT 1`,
            [userId],
          )
          if (!byId.rows[0]) return null
          return this.mapAuthUserRow(byId.rows[0] as UserRow)
        }

        // T2a (default): legacy OR-column path remains until cutover.
        const normalizedEmail = trimmedIdentifier.toLowerCase()
        const normalizedUsername = trimmedIdentifier.toLowerCase()
        const normalizedMobile = trimmedIdentifier.replace(/\s+/g, '')
        const result = await pool.query(
          `SELECT ${USER_AUTH_SELECT}, (to_jsonb(users) ->> 'deleted_at') AS deleted_at, (to_jsonb(users) ->> 'purged_at') AS purged_at
           FROM users
           WHERE lower(email) = $1
              OR lower(username) = $2
              OR regexp_replace(mobile, '\\s+', '', 'g') = $3
           ORDER BY
             CASE
               WHEN lower(email) = $1 THEN 0
               WHEN lower(username) = $2 THEN 1
               WHEN regexp_replace(mobile, '\\s+', '', 'g') = $3 THEN 2
               ELSE 3
             END ASC,
             created_at ASC
           LIMIT 2`,
          [normalizedEmail, normalizedUsername, normalizedMobile]
        )

        const distinctUserIds = new Set(result.rows.map((row) => row.id))
        if (distinctUserIds.size > 1) {
          return null
        }

        if (result.rows.length > 0) {
          return this.mapAuthUserRow(result.rows[0] as UserRow)
        }
      } catch (dbError) {
        if ((dbError as { code?: string } | null)?.code === 'ALIAS_CUTOVER_BLOCKED') {
          throw dbError
        }
        this.logger.warn('Database query failed', dbError instanceof Error ? dbError : undefined)
        throwAuthUnavailable(dbError)
      }
      return null
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      if (code === 'ALIAS_CUTOVER_BLOCKED' || code === 'AUTH_UNAVAILABLE') {
        throw error
      }
      this.logger.error('Get user by identifier error', error instanceof Error ? error : undefined)
      return null
    }
  }

  private async mapAuthUserRow(row: UserRow): Promise<(User & { password_hash: string })> {
    const resolved = await this.resolveRbacProfile(
      row.id,
      row.role,
      Array.isArray(row.permissions) ? row.permissions : [],
    )
    return {
      id: row.id,
      email: row.email,
      username: row.username ?? null,
      mobile: row.mobile ?? null,
      name: row.name,
      role: resolved.role,
      permissions: resolved.permissions,
      is_active: row.is_active,
      must_change_password: row.must_change_password,
      activation_status: row.activation_status,
      local_password_set: row.local_password_set,
      password_hash: row.password_hash,
      access_generation: Number(row.access_generation ?? 0),
      deleted_at: (row as UserRow & { deleted_at?: string | null }).deleted_at ?? null,
      purged_at: (row as UserRow & { purged_at?: string | null }).purged_at ?? null,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  private sanitizeUser(user: User & { password_hash?: string }): User {
    const { password_hash: _password_hash, ...safeUser } = user
    return safeUser as User
  }

  private async resolveRbacProfile(
    userId: string,
    fallbackRole: string,
    fallbackPermissions: string[],
    readOnlyPermissionCheck = false,
  ): Promise<{ role: string; permissions: string[]; permissionCheckProfileUnknown?: boolean }> {
    if (readOnlyPermissionCheck) {
      // A checker must never run the attendance role bootstrap or development fallback.
      // Use strict readers so a missing schema cannot be mistaken for an empty profile.
      const query = (sql: string, params?: unknown[]) => poolManager.get().query(sql, params)
      const lookups = strictGuardLookups(query)
      const role = await lookups.isAdmin(userId) ? 'admin' : fallbackRole
      const permissions = await lookups.listPermissions(userId)
      let permissionCheckProfileUnknown = false
      if (this.shouldBackfillAttendanceSelfService(role, permissions)) {
        const result = await query(
          `SELECT enabled, source FROM user_namespace_admissions
           WHERE user_id = $1 AND namespace = $2 LIMIT 1`,
          [userId, ATTENDANCE_SELF_SERVICE_NAMESPACE],
        )
        permissionCheckProfileUnknown = decideAttendanceSelfServiceBackfill({
          supportsProductMode: supportsAttendanceSelfService(process.env.PRODUCT_MODE),
          role,
          permissions,
          admission: parseAttendanceSelfServiceAdmissionRows(result.rows),
        }) === 'bootstrap'
      }
      return { role, permissions, permissionCheckProfileUnknown }
    }
    let role = fallbackRole
    let permissions = fallbackPermissions

    try {
      const admin = await isRbacAdmin(userId)
      if (admin) role = 'admin'
    } catch (error) {
      this.logger.warn('RBAC role lookup failed', error instanceof Error ? error : undefined)
    }

    try {
      permissions = await listUserPermissions(userId)
    } catch (error) {
      this.logger.warn('RBAC permission lookup failed', error instanceof Error ? error : undefined)
    }

    if (this.shouldBackfillAttendanceSelfService(role, permissions)) {
      // Only merge after the locked eligibility read + role INSERT commit. Recovery-busy
      // retries start a fresh transaction and re-read the revoke witness under the same lock.
      try {
        if (await this.backfillAttendanceSelfService(userId, role, permissions)) {
          permissions = Array.from(new Set([...permissions, ...ATTENDANCE_SELF_SERVICE_PERMISSIONS]))
        }
      } catch (error) {
        this.logger.warn(
          'Attendance self-service role backfill did not persist; omitting unpersisted permissions',
          error instanceof Error ? error : undefined,
        )
      }
    }

    return { role, permissions }
  }

  private shouldBackfillAttendanceSelfService(role: string, permissions: string[]): boolean {
    if (!supportsAttendanceSelfService(process.env.PRODUCT_MODE)) return false
    if (role === 'admin') return false
    return !permissions.some((permission) => permission.startsWith('attendance:'))
  }

  /**
   * 创建新用户 — runs inside the CALLER's open transaction (O2-S1).
   *
   * The only caller is register(), which owns the pool.transaction wrapper so that the
   * self-service user_roles insert commits or rolls back atomically with the users row.
   * Errors propagate to the transaction owner — retry/swallow semantics live there, because
   * after a 40001 the transaction is aborted and nothing here could be retried in place.
   *
   * Load-bearing alias writer hook: activated self-registration must claim the email
   * login alias in the same transaction as the users row. Removing
   * claimNonEmptyLoginAliasesOrThrow here must fail tests/unit/login-alias-writers.test.ts
   * and tests/integration/login-alias-writers.db.test.ts (auth_register class).
   * An alias conflict throws and rolls back the users insert (fail-closed).
   */
  private async createUserInTransaction(
    client: AliasQueryClient,
    userData: {
      id: string
      email: string
      name: string
      password_hash: string
      role: string
      permissions: string[]
    },
  ): Promise<User | null> {
    const permissionsJson = JSON.stringify(userData.permissions)
    const result = await client.query(
      `INSERT INTO users (
         id, email, name, password_hash, role, permissions,
         activation_status, local_password_set, is_active,
         created_at, updated_at
       )
       VALUES ($1, $2, $3, $4, $5, $6::jsonb, 'activated', TRUE, TRUE, NOW(), NOW())
       RETURNING id, email, name, role, permissions, must_change_password,
                 activation_status, local_password_set, is_active, created_at, updated_at`,
      [userData.id, userData.email, userData.name, userData.password_hash, userData.role, permissionsJson],
    )

    if (result.rows.length === 0) return null

    // Alias full-writer: claim non-empty identifiers (email for self-registration).
    await claimNonEmptyLoginAliasesOrThrow({
      userId: userData.id,
      email: userData.email,
      source: 'auth_register',
      client,
    })

    if (userData.permissions.length > 0) {
      const values = userData.permissions.map((_, index) => `($1, $${index + 2})`).join(', ')
      await client.query(
        `INSERT INTO user_permissions (user_id, permission_code)
         VALUES ${values}
         ON CONFLICT DO NOTHING`,
        [userData.id, ...userData.permissions],
      )
    }

    const row = result.rows[0] as User
    return {
      id: row.id,
      email: row.email,
      name: row.name,
      role: row.role,
      permissions: Array.isArray(row.permissions) ? row.permissions : [],
      must_change_password: row.must_change_password,
      created_at: row.created_at,
      updated_at: row.updated_at,
    }
  }

  /**
   * Single-shot user_roles insert against the caller's transaction (backfill or register).
   * Deliberately does NOT
   * retry or invalidate caches — the caller owns both.
   *
   * Returns how many membership rows the statements actually inserted. `assignUserRoles` is
   * ON CONFLICT DO NOTHING, so a role the user already holds counts 0 and the caller can tell a
   * real membership change from a no-op re-insert.
   */
  private async insertUserRolesOnce(
    client: AliasQueryClient,
    userId: string,
    roleIds: readonly string[],
    assignmentSource?: 'creation',
  ): Promise<number> {
    let inserted = 0
    for (const roleId of roleIds) {
      // Self-service assigns from a set fixed in this module, so the authority is stated as
      // exactly that set rather than as an unbounded one.
      const membership = await assignUserRoles({
        userIds: [userId],
        roleId,
        scope: { kind: 'fixed', roleIds: SELF_SERVICE_ASSIGNABLE_ROLE_IDS },
        assignmentSource,
        executor: client,
      })
      inserted += membership.rowCount
    }
    return inserted
  }

  private async backfillAttendanceSelfService(
    userId: string,
    role: string,
    permissions: string[],
  ): Promise<boolean> {
    const roleIds = [ATTENDANCE_SELF_SERVICE_ROLE_ID]
    const pool = poolManager.get()
    for (let attempt = 1; ; attempt++) {
      try {
        const outcome = await pool.transaction(async (client) => {
          await lockNamespaceAdmissionWrites(client, userId)
          if (!await mayHoldRights((sql, params) => client.query(sql, params), userId)) return { persisted: false, insertedRoles: 0 }
          const result = await client.query(
            `SELECT enabled, source
               FROM user_namespace_admissions
              WHERE user_id = $1 AND namespace = $2
              LIMIT 1`,
            [userId, ATTENDANCE_SELF_SERVICE_NAMESPACE],
          )
          if (decideAttendanceSelfServiceBackfill({
            supportsProductMode: supportsAttendanceSelfService(process.env.PRODUCT_MODE),
            role,
            permissions,
            admission: parseAttendanceSelfServiceAdmissionRows(result.rows),
          }) !== 'bootstrap') return { persisted: false, insertedRoles: 0 }

          return { persisted: true, insertedRoles: await this.insertUserRolesOnce(client, userId, roleIds) }
        })
        // Invalidate only after a commit that CHANGED membership. A user with no attendance
        // admission row reaches this path on every authenticated request (the admission filter
        // drops the default role's attendance codes), and once the role is held the insert is
        // an ON CONFLICT no-op. Invalidating on those no-ops moved the cache generation under
        // concurrent requests of the same user, and listUserPermissions then fails closed to []
        // for a read that saw two moves (rbac/service.ts). The role is held either way, so the
        // caller still merges the self-service codes.
        if (outcome.insertedRoles > 0) invalidateUserPerms(userId)
        return outcome.persisted
      } catch (error) {
        if (isRecoveryAuthorityBusyError(error)) {
          if (attempt >= USER_ROLE_ASSIGNMENT_RETRY_LIMIT) {
            // Bounded retries exhausted — do NOT silently warn-and-swallow like every other
            // error here: the caller must learn roles were not persisted (P23 requirement).
            throw new UserRoleAssignmentRecoveryBusyError(userId, roleIds, error)
          }
          await delay(USER_ROLE_ASSIGNMENT_RETRY_BASE_DELAY_MS * 2 ** (attempt - 1))
          continue
        }
        // Failed reads/writes roll back and must not fabricate attendance permissions.
        throw error
      }
    }
  }

  /**
   * 更新最后登录时间
   */
  private async updateLastLogin(userId: string): Promise<void> {
    try {
      try {
        const pool = poolManager.get()
        await pool.query(
          'UPDATE users SET last_login_at = NOW(), updated_at = NOW() WHERE id = $1',
          [userId]
        )
      } catch (dbError) {
        this.logger.warn('Database update failed', dbError instanceof Error ? dbError : undefined)
      }
    } catch (error) {
      this.logger.error('Update last login error', error instanceof Error ? error : undefined)
    }
  }

  /**
   * 刷新token
   */
  async refreshToken(oldToken: string, multiOrgStrict?: boolean): Promise<string | null> {
    try {
      // 验证旧token（忽略过期）
      const payload = this.readTokenPayload(oldToken, { ignoreExpiration: true })
      if (!payload) {
        this.logger.warn('Token refresh failed: not a session token')
        return null
      }
      const sessionClass = classifyVerifiedSessionPayload(payload)
      if (sessionClass === 'strict' || sessionClass === 'conflict') {
        this.logger.warn('Token refresh failed: strict session is not an ordinary session')
        return null
      }
      const userId = this.resolveTokenUserId(payload)
      if (!userId) {
        this.logger.warn('Token refresh failed: missing user identity claim')
        return null
      }

      if (!await this.isOrdinarySessionCurrent(payload, userId)) return null
      const user = await this.getUserById(userId, { throwOnReadFailure: true }, false)
      if (!user || evaluateUserAuthenticationGate(user)) return null
      const renewed = await this.renewOrdinarySession(payload, user, undefined, {}, multiOrgStrict)
      return renewed.kind === 'ok' ? renewed.token : null
    } catch (error) {
      if (isSessionRenewalBusyError(error)) throw error
      this.logger.warn('Token refresh failed', error instanceof Error ? error : undefined)
      throwAuthUnavailable(error)
    }
  }

  async switchOrdinarySessionOrg(
    token: string, user: User, orgId: string, requestInfo: SessionRequestInfo, multiOrgStrict?: boolean,
  ): Promise<SessionRenewal> {
    const payload = this.readTokenPayload(token)
    if (!payload || classifyVerifiedSessionPayload(payload) !== 'standard' || this.resolveTokenUserId(payload) !== user.id) {
      return { kind: 'changed' }
    }
    if (!await this.isOrdinarySessionCurrent(payload, user.id)) return { kind: 'changed' }
    return this.renewOrdinarySession(payload, user, orgId, requestInfo, multiOrgStrict)
  }

  private async isOrdinarySessionCurrent(payload: SessionTokenClaims, userId: string): Promise<boolean> {
    if (!Number.isSafeInteger(payload.iat)) return false
    // Expired input JWTs and expired, unrevoked session rows remain refreshable.
    // Refuse committed revocations before joining the user lock queue; recheck under lock below.
    const preflight = await poolManager.get().query<{ eligible: boolean }>(
      `SELECT NOT EXISTS (
         SELECT 1 FROM user_session_revocations
         WHERE user_id = $1 AND revoked_after >= to_timestamp($2::double precision)
       ) AND ($3::text IS NULL OR EXISTS (
         SELECT 1 FROM user_sessions WHERE id = $3 AND user_id = $1 AND revoked_at IS NULL
       )) AS eligible`,
      [userId, payload.iat, this.normalizeClaimString(payload.sid) ?? null],
    )
    return preflight.rows[0]?.eligible === true
  }

  private async renewOrdinarySession(
    payload: SessionTokenClaims, user: User, targetOrg?: string, requestInfo: SessionRequestInfo = {},
    multiOrgStrict?: boolean,
  ): Promise<SessionRenewal> {
    const originalSid = this.normalizeClaimString(payload.sid)
    const sessionId = originalSid ?? this.createSessionId()
    type Registration = { kind: 'registered'; user: User; sessionId: string; issuedAt: number }
      | { kind: 'changed' } | { kind: 'not_member' }
    const result = await userAccessTransaction(async (client): Promise<Registration> => {
      await client.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      const locked = await lockUserAccessShared(client, user.id)
      if (!locked || locked.is_active !== true || evaluateUserAuthenticationGate(locked)
        || Number(locked.access_generation ?? 0) !== Number(user.access_generation ?? 0)) {
        return { kind: 'changed' }
      }
      // Repair waits up to five seconds for this user lock. Bound each of the three
      // remaining statements to one second, preserving a stricter deployment timeout.
      await client.query(`SELECT set_config('statement_timeout', LEAST(1000, NULLIF(setting::int, 0))::text, true)
        FROM pg_catalog.pg_settings WHERE name = 'statement_timeout'`)
      const current = await client.query<{ eligible: boolean; issued_at: string | number }>(
        `SELECT NOT EXISTS (
           SELECT 1 FROM user_session_revocations
           WHERE user_id = $1 AND revoked_after >= to_timestamp($2::double precision)
         ) AND ($3::text IS NULL OR EXISTS (
           SELECT 1 FROM user_sessions
           WHERE id = $3 AND user_id = $1 AND revoked_at IS NULL FOR UPDATE
         )) AS eligible, floor(extract(epoch FROM clock_timestamp()))::bigint AS issued_at`,
        [user.id, payload.iat, originalSid ?? null],
      )
      if (current.rows[0]?.eligible !== true) return { kind: 'changed' }
      const tenantId = await this.resolveSessionTenantId(
        user.id, targetOrg ?? namedOrgId(payload.tenantId), client, multiOrgStrict)
      if (targetOrg !== undefined && tenantId !== targetOrg) return { kind: 'not_member' }
      // Only refresh accepts a correctly signed but expired input. Recheck live org-switch input after lock waits.
      if (targetOrg !== undefined && typeof payload.exp === 'number' && payload.exp <= Date.now() / 1000) {
        return { kind: 'changed' }
      }
      const tokenUser = { ...user }
      if (tenantId) tokenUser.tenantId = tenantId
      else delete tokenUser.tenantId
      const issuedAt = Number(current.rows[0].issued_at)
      const expiresAt = this.sessionExpiresAt(issuedAt)
      const registered = await createUserSession(user.id, {
        sessionId, expectedAccessGeneration: Number(locked.access_generation ?? 0),
        expiresAt: new Date(expiresAt * 1000).toISOString(), ...requestInfo,
      }, client)
      return registered ? { kind: 'registered', user: tokenUser, sessionId, issuedAt } : { kind: 'changed' }
    })
    if (result.kind !== 'registered') return result
    const token = this.createToken(result.user, { sid: result.sessionId, externalAuth: false, issuedAt: result.issuedAt })
    return { kind: 'ok', token, user: result.user }
  }

  /** Claims of a session token, or null for anything that does not verify as one. */
  readTokenPayload(token: string, options: { ignoreExpiration?: boolean } = {}): SessionTokenClaims | null {
    try {
      return this.verifySessionTokenPayload(token, options)
    } catch (error) {
      this.logger.warn('Token payload read failed', error instanceof Error ? error : undefined)
      return null
    }
  }

  /**
   * The one place a token is verified against the session secret. Session verification accepts only
   * session tokens: a correctly signed claim set that is not a session token yields null, the same
   * answer every caller gives for an invalid token. Signature and expiry failures throw, as
   * `jwt.verify` does.
   */
  private verifySessionTokenPayload(
    token: string,
    options: { ignoreExpiration?: boolean } = {},
  ): SessionTokenClaims | null {
    const payload: unknown = jwt.verify(token, this.config.jwtSecret, {
      ignoreExpiration: options.ignoreExpiration === true,
    })
    return isSessionTokenPayload(payload) ? (payload as unknown as SessionTokenClaims) : null
  }

  private resolveTokenUserId(payload: SessionTokenClaims): string | null {
    const value = payload.userId || payload.id || payload.sub
    if (typeof value !== 'string') return null
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : null
  }
}

// 导出单例实例
export const authService = new AuthService()

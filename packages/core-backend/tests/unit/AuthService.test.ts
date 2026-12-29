import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import * as bcrypt from 'bcryptjs'
import { createRequire } from 'node:module'
import * as nodePath from 'node:path'

const jwtMocks = vi.hoisted(() => ({
  verify: vi.fn(),
  sign: vi.fn(),
}))

const poolMocks = vi.hoisted(() => {
  const query = vi.fn()
  // AuthService.createUser uses pool.transaction so alias claim + users insert roll back together.
  const transaction = vi.fn(async (handler: (client: { query: typeof query }) => Promise<unknown>) =>
    handler({ query }),
  )
  return {
    query,
    transaction,
    poolManager: {
      get: () => ({ query, transaction, getInternalPool: () => null })
    }
  }
})

const rbacMocks = vi.hoisted(() => ({
  isAdmin: vi.fn(),
  listUserPermissions: vi.fn(),
  invalidateUserPerms: vi.fn(),
}))

const sessionMocks = vi.hoisted(() => ({
  isUserSessionRevoked: vi.fn(),
  createUserSession: vi.fn(),
  isUserSessionActive: vi.fn(),
}))

const secretManagerMocks = vi.hoisted(() => ({
  get: vi.fn(() => 'unit-test-secret-abcdefghijklmnopqrstuvwxyz123456'),
}))

vi.mock('jsonwebtoken', () => jwtMocks)
vi.mock('../../src/integration/db/connection-pool', () => ({ poolManager: poolMocks.poolManager }))
vi.mock('../../src/rbac/service', () => ({
  isAdmin: rbacMocks.isAdmin,
  listUserPermissions: rbacMocks.listUserPermissions,
  invalidateUserPerms: rbacMocks.invalidateUserPerms,
}))
vi.mock('../../src/auth/session-revocation', () => ({
  isUserSessionRevoked: sessionMocks.isUserSessionRevoked,
}))
vi.mock('../../src/auth/session-registry', () => ({
  createUserSession: sessionMocks.createUserSession,
  isUserSessionActive: sessionMocks.isUserSessionActive,
}))
vi.mock('../../src/security/SecretManager', () => ({
  secretManager: { get: secretManagerMocks.get }
}))

import { AuthService, USER_ROLE_ASSIGNMENT_RETRY_LIMIT, UserRoleAssignmentRecoveryBusyError, authService } from '../../src/auth/AuthService'
import { jwtAuthMiddleware } from '../../src/auth/jwt-middleware'
import { createTenantPrincipalDirectoryBoundaryV1 } from '../../src/services/tenant-principal-directory-boundary'
import { RECOVERY_AUTHORITY_BUSY_MARKER } from '../../src/multitable/recovery-authorization-stability'
import { censusFile } from './lib/recovery-census-recorder'

// O2-D1 recovery-conflict census: auth/AuthService.ts classifies the 40001 marker with
// `isRecoveryAuthorityBusyError` at TWO call sites (AuthService.ts:499, the register
// transaction retry; AuthService.ts:870, the self-service backfill retry). Both were
// already covered by the discriminating tests below — they were simply never linked to a
// census site, which is why the DISCOVERY guard in recovery-conflict-census.test.ts found
// this file outside the census denominator. The file-level afterAll installed here
// asserts the EXECUTED site set equals this file's registered set exactly.
const census = censusFile('AuthService.test.ts')

function recoveryAuthorityBusyError(): Error & { code: string } {
  const error = new Error(RECOVERY_AUTHORITY_BUSY_MARKER) as Error & { code: string }
  error.code = '40001'
  return error
}

function schemaMissingRelation(relation: string): Error & { code: string } {
  return Object.assign(new Error(`relation "${relation}" does not exist`), { code: '42P01' }) as Error & { code: string }
}

function platformAuthUserRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'u5',
    email: 'worker@x',
    name: 'Worker',
    role: 'user',
    permissions: ['spreadsheet:read', 'spreadsheet:write'],
    password_hash: 'hash',
    activation_status: 'activated',
    local_password_set: true,
    is_active: true,
    created_at: new Date(),
    updated_at: new Date(),
    ...overrides,
  }
}

function stubPoolForAuthReads(options: {
  userRow: Record<string, unknown>
  admissionRows?: unknown[]
  admissionError?: Error
  renewalEligible?: boolean
  renewalError?: Error
  /** The default role row already exists, so the backfill's ON CONFLICT DO NOTHING insert inserts nothing. */
  roleAlreadyHeld?: boolean
}) {
  const roleInsertParams: unknown[][] = []
  const admissionParams: unknown[][] = []
  poolMocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
    const text = String(sql)
    if (text.includes('FROM user_session_revocations')) {
      if (options.renewalError) throw options.renewalError
      return { rows: [{ eligible: options.renewalEligible ?? true }] }
    }
    if (text.includes('user_namespace_admissions')) {
      admissionParams.push(params ?? [])
      if (options.admissionError) throw options.admissionError
      return { rows: options.admissionRows ?? [] }
    }
    if (text.includes('INSERT INTO user_roles')) {
      roleInsertParams.push(params ?? [])
      // `INSERT ... ON CONFLICT DO NOTHING RETURNING user_id`: a fresh insert returns its row, a held role none.
      const userIds = Array.isArray(params?.[0]) ? (params[0] as unknown[]) : []
      const rows = options.roleAlreadyHeld ? [] : userIds.map((userId) => ({ user_id: userId }))
      return { rows, rowCount: rows.length }
    }
    if (text.includes('FROM users')) {
      return { rows: [options.userRow] }
    }
    return { rows: [] }
  })
  return { roleInsertParams, admissionParams }
}

/**
 * Records the backfill's commit boundary. The NEXT `pool.transaction` call logs `transaction:start`, runs
 * the handler on the same query mock, and logs `transaction:committed` only after the handler's promise
 * resolved, which is where the real pool issues COMMIT (integration/db/connection-pool.ts `transaction`).
 * Every `invalidateUserPerms` call logs `invalidate:<userId>`, so the order shows whether the permission
 * cache was invalidated after the commit or while the transaction was still open.
 */
function recordBackfillCommitOrder(): { order: string[]; transactionsStarted: () => number } {
  const order: string[] = []
  const callsBefore = poolMocks.transaction.mock.calls.length
  poolMocks.transaction.mockImplementationOnce(
    async (handler: (client: { query: typeof poolMocks.query }) => Promise<unknown>) => {
      order.push('transaction:start')
      const result = await handler({ query: poolMocks.query })
      order.push('transaction:committed')
      return result
    },
  )
  rbacMocks.invalidateUserPerms.mockImplementation((userId: string) => {
    order.push(`invalidate:${userId}`)
  })
  return { order, transactionsStarted: () => poolMocks.transaction.mock.calls.length - callsBefore }
}

describe('AuthService.verifyToken', () => {
  beforeEach(() => {
    process.env.NODE_ENV = 'test'
    process.env.RBAC_TOKEN_TRUST = 'false'
    jwtMocks.verify.mockReset()
    jwtMocks.sign.mockReset()
    poolMocks.query.mockReset()
    poolMocks.query.mockResolvedValue({ rows: [] })
    rbacMocks.isAdmin.mockReset()
    rbacMocks.listUserPermissions.mockReset()
    rbacMocks.invalidateUserPerms.mockReset()
    secretManagerMocks.get.mockReset()
    secretManagerMocks.get.mockReturnValue('unit-test-secret-abcdefghijklmnopqrstuvwxyz123456')
    sessionMocks.isUserSessionRevoked.mockReset()
    sessionMocks.isUserSessionRevoked.mockResolvedValue(false)
    sessionMocks.createUserSession.mockReset()
    sessionMocks.isUserSessionActive.mockReset()
    sessionMocks.isUserSessionActive.mockResolvedValue(true)
  })

  it.each(['user', 'revocation', 'session', 'tenant', 'strict'])(
    'only propagates a failed %s read when requested', async source => {
      process.env.NODE_ENV = 'production'
      const row = platformAuthUserRow()
      const failure = new Error('Connection lost')
      jwtMocks.verify.mockReturnValue({
        userId: row.id, iat: 1, sid: 'session',
        ...(source === 'tenant' ? { tenantId: 'org' } : {}),
        ...(source === 'strict' ? { sid: 'xs.session', xa: true } : {}),
      })
      rbacMocks.listUserPermissions.mockResolvedValue(['attendance:read'])
      poolMocks.query.mockImplementation(async (sql: string) => {
        if (source === 'user' || sql.includes('FROM user_orgs')) throw failure
        return { rows: [row] }
      })
      if (source === 'revocation') sessionMocks.isUserSessionRevoked.mockRejectedValue(failure)
      if (source === 'session') sessionMocks.isUserSessionActive.mockRejectedValue(failure)
      if (source === 'strict') poolMocks.transaction.mockRejectedValueOnce(failure).mockRejectedValueOnce(failure)

      const auth = new AuthService()
      const legacy = await auth.verifyToken('token')
      if (source === 'tenant') {
        expect(legacy?.id).toBe(row.id)
        expect(legacy?.tenantId).toBeUndefined()
      } else expect(legacy).toBeNull()
      await expect(auth.verifyToken('token', { throwOnReadFailure: true })).rejects.toBe(failure)
    },
  )

  it.each(['isAdmin', 'listUserPermissions'] as const)(
    'returns 503 before the workflow handler when %s fails for an existing user', async lookup => {
      const row = platformAuthUserRow({ role: 'admin', permissions: ['*:*'] })
      jwtMocks.verify.mockReturnValue({ userId: row.id, iat: 1 })
      poolMocks.query.mockResolvedValue({ rows: [row] })
      rbacMocks.isAdmin.mockResolvedValue(false)
      rbacMocks.listUserPermissions.mockResolvedValue([])
      rbacMocks[lookup].mockRejectedValue(new Error('Profile read failed'))

      const req = { path: '/api/workflow-designer/workflows', headers: { authorization: 'Bearer token' } }
      const res = { status: vi.fn().mockReturnThis(), json: vi.fn() }
      const next = vi.fn()
      await jwtAuthMiddleware(req as never, res as never, next)
      expect(rbacMocks[lookup]).toHaveBeenCalledWith(row.id)
      expect(res.status).toHaveBeenCalledWith(503)
      expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
        error: expect.objectContaining({ code: 'AUTH_UNAVAILABLE' }),
      }))
      expect(next).not.toHaveBeenCalled()
      expect(sessionMocks.isUserSessionRevoked).not.toHaveBeenCalled()
    },
  )

  it('keeps the development user fallback with read failures enabled', async () => {
    const { id } = platformAuthUserRow()
    jwtMocks.verify.mockReturnValue({ userId: id, iat: 1 })
    poolMocks.query.mockRejectedValue(new Error('Connection lost'))
    await expect(new AuthService().verifyToken('token', { throwOnReadFailure: true })).resolves.toMatchObject({ id })
  })

  it('lists organization choices using only active memberships and an active authenticated actor', async () => {
    poolMocks.query.mockResolvedValueOnce({ rows: [{ org_id: 'org-a' }, { org_id: 'org-b' }] })
    const auth = new AuthService()
    expect(await auth.listActiveMembershipOrgIds('actor')).toEqual(['org-a', 'org-b'])
    const [sql, values] = poolMocks.query.mock.calls[0]
    expect(sql).toContain('uo.user_id = $1')
    expect(sql).toContain('uo.is_active = true')
    expect(sql).toContain('u.is_active = true')
    expect(values).toEqual(['actor'])
  })

  it('does not turn failed membership lookup into a successful empty organization list', async () => {
    poolMocks.query.mockRejectedValueOnce(new Error('synthetic failure'))
    await expect(new AuthService().listActiveMembershipOrgIds('actor')).rejects.toThrow('synthetic failure')
  })

  it('sanitizes user and uses RBAC role/permissions', async () => {
    jwtMocks.verify.mockReturnValue({ userId: 'u1', email: 'admin@x', role: 'user', iat: 0, exp: 0 })
    poolMocks.query.mockResolvedValueOnce({
      rows: [{
        id: 'u1',
        email: 'admin@x',
        name: 'Admin',
        role: 'user',
        permissions: ['spreadsheets:read'],
        password_hash: 'hash',
        is_active: true,
        activation_status: 'activated',
        local_password_set: true,
        created_at: new Date(),
        updated_at: new Date(),
      }]
    })
    rbacMocks.isAdmin.mockResolvedValue(true)
    rbacMocks.listUserPermissions.mockResolvedValue(['attendance:admin', 'spreadsheets:read'])

    const auth = new AuthService()
    const user = await auth.verifyToken('token')

    expect(user).toBeTruthy()
    expect(user?.role).toBe('admin')
    expect(user?.permissions).toContain('attendance:admin')
    expect((user as any).password_hash).toBeUndefined()
  })

  // P23: resolveRbacProfile's attendance self-service backfill calls the SAME assignUserRoles
  // that register() uses. It is reached on every authenticated read for a user missing
  // attendance:* permissions, and it is NOT itself inside a try in the source — so a persistently
  // busy recovery lease must be contained locally rather than failing the whole token verification
  // (that would turn "recovery is busy" into "you are logged out" for a valid session), AND the
  // unpersisted attendance:read/attendance:write permissions must not leak into the returned user.
  it('[recovery-census:auth-service:self-service-backfill] omits unpersisted attendance self-service permissions when backfill role assignment cannot persist under a busy recovery lease', async () => {
    jwtMocks.verify.mockReturnValue({ userId: 'u-backfill', email: 'backfill@x', role: 'user', iat: 0, exp: 0 })
    const backfillUserRow = {
      id: 'u-backfill',
      email: 'backfill@x',
      name: 'Backfill',
      role: 'user',
      permissions: [],
      password_hash: 'hash',
      is_active: true,
      activation_status: 'activated',
      local_password_set: true,
      created_at: new Date(),
      updated_at: new Date(),
    }
    let userRolesAttempts = 0
    poolMocks.query.mockImplementation(async (sql: string) => {
      const text = String(sql)
      if (text.includes('INSERT INTO user_roles')) {
        userRolesAttempts++
        throw recoveryAuthorityBusyError()
      }
      if (text.includes('FROM users')) {
        return { rows: [backfillUserRow] }
      }
      return { rows: [] }
    })
    rbacMocks.isAdmin.mockResolvedValue(false)
    rbacMocks.listUserPermissions.mockResolvedValue(['spreadsheets:read'])

    const auth = new AuthService()
    const user = await auth.verifyToken('token')

    // The read path itself must still succeed — a busy backfill is a degraded enhancement,
    // not a reason to reject an otherwise-valid session.
    expect(user).toBeTruthy()
    expect(user?.permissions).not.toContain('attendance:read')
    expect(user?.permissions).not.toContain('attendance:write')
    expect(userRolesAttempts).toBe(USER_ROLE_ASSIGNMENT_RETRY_LIMIT)
    expect(rbacMocks.invalidateUserPerms).not.toHaveBeenCalled()
    census.record('auth-service:self-service-backfill')
  })

  it('preserves a verified token tenant only while active membership proves it', async () => {
    jwtMocks.verify.mockReturnValue({
      userId: 'u-tenant',
      email: 'tenant@x',
      role: 'user',
      tenantId: 'tenant_42',
      iat: 0,
      exp: 0,
    })
    poolMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'u-tenant',
          email: 'tenant@x',
          name: 'Tenant User',
          role: 'user',
          permissions: ['attendance:read'],
          password_hash: 'hash',
          is_active: true,
          activation_status: 'activated',
          local_password_set: true,
          created_at: new Date(),
          updated_at: new Date(),
        }],
      })
      .mockResolvedValueOnce({ rows: [{ org_id: 'tenant_42' }] })
    rbacMocks.isAdmin.mockResolvedValue(false)
    rbacMocks.listUserPermissions.mockResolvedValue(['attendance:read'])

    const auth = new AuthService()
    const user = await auth.verifyToken('tenant-token')

    expect(user?.tenantId).toBe('tenant_42')
    expect((user as any).password_hash).toBeUndefined()
  })

  it('drops a signed legacy tenant claim when active membership does not prove it', async () => {
    jwtMocks.verify.mockReturnValue({
      userId: 'u-legacy',
      email: 'legacy@x',
      role: 'user',
      tenantId: 'forged-tenant',
      iat: 0,
      exp: 0,
    })
    poolMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'u-legacy',
          email: 'legacy@x',
          name: 'Legacy User',
          role: 'user',
          permissions: ['attendance:read'],
          password_hash: 'hash',
          is_active: true,
          activation_status: 'activated',
          local_password_set: true,
          created_at: new Date(),
          updated_at: new Date(),
        }],
      })
      .mockResolvedValueOnce({ rows: [] })
    rbacMocks.isAdmin.mockResolvedValue(false)
    rbacMocks.listUserPermissions.mockResolvedValue(['attendance:read'])

    const auth = new AuthService()
    const user = await auth.verifyToken('legacy-forged-tenant-token')

    expect(user).toBeTruthy()
    expect(user?.tenantId).toBeUndefined()
    expect(poolMocks.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('uo.org_id = $2'),
      ['u-legacy', 'forged-tenant'],
    )
  })

  it('falls back to stored role/permissions when RBAC lookup fails', async () => {
    process.env.PRODUCT_MODE = 'plm-workbench'
    jwtMocks.verify.mockReturnValue({ userId: 'u2', email: 'user@x', role: 'user', iat: 0, exp: 0 })
    poolMocks.query.mockResolvedValueOnce({
      rows: [{
        id: 'u2',
        email: 'user@x',
        name: 'User',
        role: 'user',
        permissions: ['spreadsheets:write'],
        password_hash: 'hash',
        is_active: true,
        activation_status: 'activated',
        local_password_set: true,
        created_at: new Date(),
        updated_at: new Date(),
      }]
    })
    rbacMocks.isAdmin.mockRejectedValue(new Error('rbac down'))
    rbacMocks.listUserPermissions.mockRejectedValue(new Error('rbac down'))

    const auth = new AuthService()
    const user = await auth.verifyToken('token')

    expect(user).toBeTruthy()
    expect(user?.role).toBe('user')
    expect(user?.permissions).toEqual(['spreadsheets:write'])
    expect((user as any).password_hash).toBeUndefined()
  })

  it('accepts legacy id claim when userId is missing', async () => {
    jwtMocks.verify.mockReturnValue({ id: 'u3', email: 'legacy@x', role: 'user', iat: 0, exp: 0 })
    poolMocks.query.mockResolvedValueOnce({
      rows: [{
        id: 'u3',
        email: 'legacy@x',
        name: 'Legacy',
        role: 'user',
        permissions: ['attendance:read'],
        password_hash: 'hash',
        is_active: true,
        activation_status: 'activated',
        local_password_set: true,
        created_at: new Date(),
        updated_at: new Date(),
      }]
    })
    rbacMocks.isAdmin.mockResolvedValue(false)
    rbacMocks.listUserPermissions.mockResolvedValue(['attendance:read'])

    const auth = new AuthService()
    const user = await auth.verifyToken('legacy-token')

    expect(user).toBeTruthy()
    expect(user?.id).toBe('u3')
    expect(user?.permissions).toContain('attendance:read')
  })

  it('backfills attendance self-service permissions for platform users without attendance roles', async () => {
    process.env.PRODUCT_MODE = 'platform'
    jwtMocks.verify.mockReturnValue({ userId: 'u5', email: 'worker@x', role: 'user', iat: 0, exp: 0 })
    poolMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'u5',
          email: 'worker@x',
          name: 'Worker',
          role: 'user',
          permissions: ['spreadsheet:read', 'spreadsheet:write'],
          password_hash: 'hash',
          activation_status: 'activated',
          local_password_set: true,
          is_active: true,
          created_at: new Date(),
          updated_at: new Date(),
        }]
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
      // D21 (Y5a): assignUserRoles bumps the subject authorization version row before the insert.
      .mockResolvedValueOnce({ rows: [], rowCount: 1 })
      // The user held no attendance role: ON CONFLICT DO NOTHING ... RETURNING returns the inserted row.
      .mockResolvedValueOnce({ rows: [{ user_id: 'u5' }], rowCount: 1 })
    rbacMocks.isAdmin.mockResolvedValue(false)
    rbacMocks.listUserPermissions.mockResolvedValue([])
    const commit = recordBackfillCommitOrder()

    const auth = new AuthService()
    const user = await auth.verifyToken('platform-user-token')

    expect(user).toBeTruthy()
    expect(user?.permissions).toEqual(expect.arrayContaining(['attendance:read', 'attendance:write']))
    // The write now goes through the single role-assignment boundary, which takes a user-id
    // ARRAY (one statement covers the single- and batch-caller shapes). Same table, same user,
    // same role id — the assertion tracks the parameter shape, not a changed behaviour.
    expect(poolMocks.query).toHaveBeenNthCalledWith(
      2,
      expect.stringContaining('pg_advisory_xact_lock'),
      ['namespace-admission:u5'],
    )
    expect(poolMocks.query).toHaveBeenNthCalledWith(
      3,
      expect.stringContaining('user_namespace_admissions'),
      ['u5', 'attendance'],
    )
    expect(poolMocks.query).toHaveBeenNthCalledWith(
      4,
      expect.stringContaining('INSERT INTO subject_authorization_versions'),
      [['u5']],
    )
    expect(poolMocks.query).toHaveBeenNthCalledWith(
      5,
      expect.stringContaining('INSERT INTO user_roles'),
      [['u5'], 'attendance_employee', null],
    )
    expect(rbacMocks.invalidateUserPerms).toHaveBeenCalledWith('u5')
    expect(rbacMocks.invalidateUserPerms).toHaveBeenCalledTimes(1)
    // One transaction (the backfill), and the cache is invalidated only after it committed: never while
    // its handler was still running, where a concurrent read could refill the cache from a state the
    // commit then supersedes.
    expect(commit.transactionsStarted()).toBe(1)
    expect(commit.order).toEqual(['transaction:start', 'transaction:committed', 'invalidate:u5'])
  })

  it('does not merge attendance permissions when a non-recovery INSERT fails', async () => {
    process.env.PRODUCT_MODE = 'platform'
    jwtMocks.verify.mockReturnValue({ userId: 'u5', role: 'user', iat: 0, exp: 0 })
    rbacMocks.isAdmin.mockResolvedValue(false)
    rbacMocks.listUserPermissions.mockResolvedValue(['workflow:read'])
    poolMocks.query.mockImplementation(async (sql: string) => {
      if (sql.includes('INSERT INTO user_roles')) throw Object.assign(new Error('write failed'), { code: '23503' })
      if (sql.includes('FROM users')) return { rows: [platformAuthUserRow()] }
      return { rows: [] }
    })

    const user = await new AuthService().verifyToken('token')

    expect(user?.permissions).toEqual(['workflow:read'])
    expect(rbacMocks.invalidateUserPerms).not.toHaveBeenCalled()
  })

  it('does not reinsert attendance_employee on next auth after explicit role_unassigned admission', async () => {
    const previousMode = process.env.PRODUCT_MODE
    process.env.PRODUCT_MODE = 'platform'
    try {
      jwtMocks.verify.mockReturnValue({ userId: 'u-revoked', email: 'revoked@x', role: 'user', iat: 0, exp: 0 })
      const tracked = stubPoolForAuthReads({
        userRow: platformAuthUserRow({ id: 'u-revoked', email: 'revoked@x', name: 'Revoked' }),
        admissionRows: [{ enabled: false, source: 'role_unassigned' }],
      })
      rbacMocks.isAdmin.mockResolvedValue(false)
      rbacMocks.listUserPermissions.mockResolvedValue(['spreadsheets:read'])

      const auth = new AuthService()
      const user = await auth.verifyToken('next-auth-token')

      expect(user).toBeTruthy()
      expect(user?.permissions).not.toContain('attendance:read')
      expect(user?.permissions).not.toContain('attendance:write')
      expect(tracked.admissionParams).toEqual([['u-revoked', 'attendance']])
      expect(tracked.roleInsertParams).toEqual([])
      expect(rbacMocks.invalidateUserPerms).not.toHaveBeenCalled()
    } finally {
      if (previousMode === undefined) delete process.env.PRODUCT_MODE
      else process.env.PRODUCT_MODE = previousMode
    }
  })

  it('does not backfill a blocked subject with disabled platform_admin attendance admission', async () => {
    const previousMode = process.env.PRODUCT_MODE
    process.env.PRODUCT_MODE = 'platform'
    try {
      jwtMocks.verify.mockReturnValue({ userId: 'u-blocked', email: 'blocked@x', role: 'user', iat: 0, exp: 0 })
      const tracked = stubPoolForAuthReads({
        userRow: platformAuthUserRow({ id: 'u-blocked', email: 'blocked@x', name: 'Blocked' }),
        admissionRows: [{ enabled: false, source: 'platform_admin' }],
      })
      rbacMocks.isAdmin.mockResolvedValue(false)
      rbacMocks.listUserPermissions.mockResolvedValue([])

      const auth = new AuthService()
      const user = await auth.verifyToken('blocked-subject-token')

      expect(user).toBeTruthy()
      expect(user?.permissions).not.toContain('attendance:read')
      expect(tracked.roleInsertParams).toEqual([])
      expect(rbacMocks.invalidateUserPerms).not.toHaveBeenCalled()
    } finally {
      if (previousMode === undefined) delete process.env.PRODUCT_MODE
      else process.env.PRODUCT_MODE = previousMode
    }
  })

  it('skips attendance backfill when the admission row cannot be read', async () => {
    const previousMode = process.env.PRODUCT_MODE
    process.env.PRODUCT_MODE = 'platform'
    try {
      jwtMocks.verify.mockReturnValue({ userId: 'u-unavail', email: 'unavail@x', role: 'user', iat: 0, exp: 0 })
      const tracked = stubPoolForAuthReads({
        userRow: platformAuthUserRow({ id: 'u-unavail', email: 'unavail@x', name: 'Unavailable' }),
        admissionError: schemaMissingRelation('user_namespace_admissions'),
      })
      rbacMocks.isAdmin.mockResolvedValue(false)
      rbacMocks.listUserPermissions.mockResolvedValue([])

      const auth = new AuthService()
      const user = await auth.verifyToken('unavailable-admission-token')

      expect(user).toBeTruthy()
      expect(user?.permissions).not.toContain('attendance:read')
      expect(tracked.roleInsertParams).toEqual([])
      expect(rbacMocks.invalidateUserPerms).not.toHaveBeenCalled()
    } finally {
      if (previousMode === undefined) delete process.env.PRODUCT_MODE
      else process.env.PRODUCT_MODE = previousMode
    }
  })

  // Steady state of a user with no attendance admission row: the admission filter drops the held
  // default role's attendance codes, so every authenticated request re-runs the backfill and its
  // insert is an ON CONFLICT no-op. The codes must still be merged (they are reachable only this way),
  // but the permission cache must not be invalidated: nothing changed, and invalidating on every
  // request made concurrent permission reads of the same user fail closed to [].
  it('a no-op re-insert (default role already held) still merges attendance permissions but does not invalidate the permission cache', async () => {
    const previousMode = process.env.PRODUCT_MODE
    process.env.PRODUCT_MODE = 'platform'
    try {
      jwtMocks.verify.mockReturnValue({ userId: 'u-steady', email: 'steady@x', role: 'user', iat: 0, exp: 0 })
      const tracked = stubPoolForAuthReads({
        userRow: platformAuthUserRow({ id: 'u-steady', email: 'steady@x', name: 'Steady' }),
        admissionRows: [],
        roleAlreadyHeld: true,
      })
      rbacMocks.isAdmin.mockResolvedValue(false)
      rbacMocks.listUserPermissions.mockResolvedValue(['stock-prep:admin'])

      const user = await new AuthService().verifyToken('steady-state-token')

      expect(user?.permissions).toEqual(['stock-prep:admin', 'attendance:read', 'attendance:write'])
      expect(tracked.admissionParams).toEqual([['u-steady', 'attendance']])
      expect(tracked.roleInsertParams).toEqual([[['u-steady'], 'attendance_employee', null]])
      expect(rbacMocks.invalidateUserPerms).not.toHaveBeenCalled()
    } finally {
      if (previousMode === undefined) delete process.env.PRODUCT_MODE
      else process.env.PRODUCT_MODE = previousMode
    }
  })

  it('skips the backfill transaction entirely when RBAC already yields attendance codes (enabled admission)', async () => {
    const previousMode = process.env.PRODUCT_MODE
    process.env.PRODUCT_MODE = 'platform'
    try {
      jwtMocks.verify.mockReturnValue({ userId: 'u-enabled', email: 'enabled@x', role: 'user', iat: 0, exp: 0 })
      const tracked = stubPoolForAuthReads({
        userRow: platformAuthUserRow({ id: 'u-enabled', email: 'enabled@x', name: 'Enabled' }),
        admissionRows: [{ enabled: true, source: 'platform_admin' }],
      })
      rbacMocks.isAdmin.mockResolvedValue(false)
      rbacMocks.listUserPermissions.mockResolvedValue(['attendance:read', 'attendance:write', 'stock-prep:admin'])

      const user = await new AuthService().verifyToken('enabled-admission-token')

      expect(user?.permissions).toEqual(['attendance:read', 'attendance:write', 'stock-prep:admin'])
      expect(poolMocks.query.mock.calls.some(([sql]) => String(sql).includes('pg_advisory_xact_lock'))).toBe(false)
      expect(tracked.admissionParams).toEqual([])
      expect(tracked.roleInsertParams).toEqual([])
      expect(rbacMocks.invalidateUserPerms).not.toHaveBeenCalled()
    } finally {
      if (previousMode === undefined) delete process.env.PRODUCT_MODE
      else process.env.PRODUCT_MODE = previousMode
    }
  })

  it('trusts token claims and skips DB lookup when RBAC_TOKEN_TRUST is enabled', async () => {
    process.env.RBAC_TOKEN_TRUST = 'true'
    jwtMocks.verify.mockReturnValue({
      id: 'dev-admin',
      roles: ['admin'],
      perms: ['multitable:read', 'multitable:write'],
      tenantId: 'tenant_42',
      sid: 'dev-session',
      iat: 0,
      exp: 0,
    })

    const auth = new AuthService()
    const user = await auth.verifyToken('trusted-token')

    expect(user).toBeTruthy()
    expect(user?.id).toBe('dev-admin')
    expect(user?.tenantId).toBe('tenant_42')
    expect(user?.role).toBe('admin')
    expect(user?.permissions).toEqual(['multitable:read', 'multitable:write'])
    expect(poolMocks.query).not.toHaveBeenCalled()
    expect(sessionMocks.isUserSessionRevoked).not.toHaveBeenCalled()
    expect(sessionMocks.isUserSessionActive).not.toHaveBeenCalled()
  })

  it('disables trusted token fast path in production even when RBAC_TOKEN_TRUST is enabled', async () => {
    process.env.NODE_ENV = 'production'
    process.env.PRODUCT_MODE = 'plm-workbench'
    process.env.RBAC_TOKEN_TRUST = 'true'
    jwtMocks.verify.mockReturnValue({
      id: 'prod-admin',
      roles: ['admin'],
      perms: ['multitable:read', 'multitable:write'],
      sid: 'prod-session',
      iat: 123,
      exp: 456,
    })
    poolMocks.query.mockResolvedValueOnce({
      rows: [{
        id: 'prod-admin',
        email: 'prod-admin@example.com',
        name: 'Prod Admin',
        role: 'user',
        permissions: ['multitable:read'],
        password_hash: 'hash',
        activation_status: 'activated',
        local_password_set: true,
        is_active: true,
        created_at: new Date(),
        updated_at: new Date(),
      }]
    })
    rbacMocks.isAdmin.mockResolvedValue(false)
    rbacMocks.listUserPermissions.mockResolvedValue(['multitable:read'])

    const auth = new AuthService()
    const user = await auth.verifyToken('trusted-prod-token')

    expect(user).toBeTruthy()
    expect(user?.id).toBe('prod-admin')
    expect(user?.role).toBe('user')
    expect(user?.permissions).toEqual(['multitable:read'])
    expect(poolMocks.query).toHaveBeenCalled()
    expect(sessionMocks.isUserSessionRevoked).toHaveBeenCalledWith('prod-admin', 123)
    expect(sessionMocks.isUserSessionActive).toHaveBeenCalledWith('prod-admin', 'prod-session')
  })

  // Session verification accepts only session tokens: a claim set with a payload `type` claim is not one.
  it.each([
    ['a string type with userId', { type: 'invite', userId: 'u-typed', email: 'typed@x', iat: 1, exp: 9_999_999_999 }],
    ['another string type with id', { type: 'restore-preview', id: 'u-typed', iat: 1, exp: 9_999_999_999 }],
    ['a type naming a session with sub', { type: 'session', sub: 'u-typed', sid: 'sid-1', iat: 1, exp: 9_999_999_999 }],
    ['a numeric type', { type: 7, userId: 'u-typed', iat: 1, exp: 9_999_999_999 }],
    ['a null type', { type: null, userId: 'u-typed', iat: 1, exp: 9_999_999_999 }],
    ['an empty-string type', { type: '', userId: 'u-typed', iat: 1, exp: 9_999_999_999 }],
  ])('verifyToken returns null for a claim set that carries a payload type claim (%s), before any lookup', async (_label, payload) => {
    jwtMocks.verify.mockReturnValue(payload)
    poolMocks.query.mockResolvedValue({ rows: [platformAuthUserRow({ id: 'u-typed' })] })

    expect(await new AuthService().verifyToken('typed-token')).toBeNull()

    expect(poolMocks.query).not.toHaveBeenCalled()
    expect(sessionMocks.isUserSessionRevoked).not.toHaveBeenCalled()
    expect(sessionMocks.isUserSessionActive).not.toHaveBeenCalled()
  })

  it('verifyToken gives a typed claim set and a token that fails verification the same answer', async () => {
    jwtMocks.verify.mockReturnValueOnce({ type: 'invite', userId: 'u-typed', iat: 1, exp: 9_999_999_999 })
    const typed = await new AuthService().verifyToken('typed-token')
    jwtMocks.verify.mockImplementationOnce(() => { throw new Error('invalid signature') })
    const invalid = await new AuthService().verifyToken('invalid-token')

    expect(typed).toBeNull()
    expect(invalid).toBeNull()
    expect(poolMocks.query).not.toHaveBeenCalled()
  })

  it('verifyToken returns null for a typed claim set even when token claims are trusted', async () => {
    process.env.RBAC_TOKEN_TRUST = 'true'
    jwtMocks.verify.mockReturnValue({
      type: 'invite',
      id: 'dev-admin',
      roles: ['admin'],
      perms: ['multitable:read'],
      iat: 1,
      exp: 9_999_999_999,
    })

    expect(await new AuthService().verifyToken('typed-trusted-token')).toBeNull()
    expect(poolMocks.query).not.toHaveBeenCalled()
  })

  it.each([
    ['sign-in token with a session id', { userId: 'u-shape', email: 'shape@x', role: 'user', tenantId: 'org-1', sid: 'sid-1', iat: 1, exp: 9_999_999_999 }],
    ['token without a session id', { userId: 'u-shape', email: 'shape@x', role: 'user', iat: 1, exp: 9_999_999_999 }],
    ['id, roles, perms and a session id', { id: 'u-shape', roles: ['user'], perms: ['spreadsheet:read'], sid: 'sid-1', iat: 1, exp: 9_999_999_999 }],
    ['id, roles and perms', { id: 'u-shape', roles: ['user'], perms: ['spreadsheet:read'], iat: 1, exp: 9_999_999_999 }],
    ['sub, name, roles and permissions', { sub: 'u-shape', name: 'Shape', roles: ['user'], permissions: ['spreadsheet:read'], iat: 1, exp: 9_999_999_999 }],
    ['id, email and role', { id: 'u-shape', email: 'shape@x', role: 'user', iat: 1, exp: 9_999_999_999 }],
  ])('verifyToken still accepts a session claim set without a type claim (%s)', async (_label, payload) => {
    jwtMocks.verify.mockReturnValue(payload)
    stubPoolForAuthReads({ userRow: platformAuthUserRow({ id: 'u-shape', email: 'shape@x' }) })
    rbacMocks.isAdmin.mockResolvedValue(false)
    rbacMocks.listUserPermissions.mockResolvedValue(['attendance:read', 'attendance:write'])

    const user = await new AuthService().verifyToken('session-token')

    expect(user?.id).toBe('u-shape')
  })

  it('fails fast in production when JWT_SECRET is weak', () => {
    process.env.NODE_ENV = 'production'
    secretManagerMocks.get.mockReturnValueOnce('test')

    expect(() => new AuthService()).toThrow(/Invalid JWT_SECRET for production/)
  })
})

describe('AuthService.refreshToken', () => {
  beforeEach(() => {
    process.env.NODE_ENV = 'test'
    process.env.RBAC_TOKEN_TRUST = 'false'
    jwtMocks.verify.mockReset()
    jwtMocks.sign.mockReset()
    poolMocks.query.mockReset()
    poolMocks.query.mockResolvedValue({ rows: [] })
    poolMocks.transaction.mockReset()
    poolMocks.transaction.mockImplementation(async handler => handler({ query: poolMocks.query }))
    rbacMocks.isAdmin.mockReset()
    rbacMocks.listUserPermissions.mockReset()
    rbacMocks.invalidateUserPerms.mockReset()
    secretManagerMocks.get.mockReset()
    secretManagerMocks.get.mockReturnValue('unit-test-secret-abcdefghijklmnopqrstuvwxyz123456')
    sessionMocks.isUserSessionRevoked.mockReset()
    sessionMocks.isUserSessionRevoked.mockResolvedValue(false)
    sessionMocks.createUserSession.mockReset()
    sessionMocks.isUserSessionActive.mockReset()
    sessionMocks.isUserSessionActive.mockResolvedValue(true)
  })

  function lockedRenewal(eligible = true, generation = 0, lockTimeout = '0') {
    const query = vi.fn(async (sql: string) => {
      if (sql.includes("WHERE name = 'lock_timeout'")) return { rows: [{ previous: lockTimeout }] }
      if (sql.includes('FROM users WHERE id = $1 FOR SHARE')) {
        return { rows: [{ is_active: true, role: 'user', activation_status: 'activated', access_generation: generation }] }
      }
      if (sql.includes('FROM user_session_revocations')) return { rows: [{ eligible, issued_at: 1500000000 }] }
      if (sql.includes('FROM user_orgs')) return { rows: [{ org_id: 'org-member' }] }
      return { rows: [] }
    })
    poolMocks.transaction.mockImplementationOnce(async handler => handler({ query }))
    return query
  }

  it('refreshes token when legacy id claim is present', async () => {
    jwtMocks.verify.mockImplementation((token: string) => token === 'old-token'
      ? { id: 'u4', email: 'refresh@x', role: 'admin', iat: 0, exp: 0 }
      : { userId: 'u4', iat: 10, exp: 2000000000 })
    stubPoolForAuthReads({ userRow: platformAuthUserRow({ id: 'u4', email: 'refresh@x', access_generation: 0 }) })
    lockedRenewal()
    sessionMocks.createUserSession.mockResolvedValue({ id: 'minted' })
    rbacMocks.isAdmin.mockResolvedValue(true)
    rbacMocks.listUserPermissions.mockResolvedValue(['attendance:admin'])
    jwtMocks.sign.mockReturnValue('new-token')

    const auth = new AuthService()
    const refreshed = await auth.refreshToken('old-token')

    expect(refreshed).toBe('new-token')
    expect(jwtMocks.sign).toHaveBeenCalledTimes(1)
    expect(jwtMocks.sign.mock.calls[0]?.[0]).toMatchObject({ userId: 'u4' })
  })

  function refreshableUserRow(id: string) {
    return platformAuthUserRow({ id, email: `${id}@x`, access_generation: 3 })
  }

  it('refreshToken issues a token and records its session for a session claim set without a session id', async () => {
    jwtMocks.verify.mockImplementation((token: string) => (
      token === 'old-token'
        ? { userId: 'u-refresh', email: 'u-refresh@x', role: 'user', iat: 1, exp: 2 }
        : { userId: 'u-refresh', sid: 'minted', iat: 10, exp: 9_999_999_999 }
    ))
    stubPoolForAuthReads({ userRow: refreshableUserRow('u-refresh') })
    rbacMocks.isAdmin.mockResolvedValue(false)
    rbacMocks.listUserPermissions.mockResolvedValue(['attendance:read', 'attendance:write'])
    jwtMocks.sign.mockReturnValue('new-token')
    sessionMocks.createUserSession.mockResolvedValue({ id: 'minted' })

    const query = lockedRenewal(true, 3)
    expect(await new AuthService().refreshToken('old-token')).toBe('new-token')
    expect(query.mock.calls.map(call => call[0])).toEqual([
      'SET TRANSACTION ISOLATION LEVEL READ COMMITTED',
      expect.stringContaining("set_config('lock_timeout', LEAST(1000, NULLIF(setting::int, 0))::text, true)"),
      // The shared gate, then the shared user key, then the user row.
      'SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)', 'SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)',
      expect.stringContaining('FOR SHARE'),
      "SELECT set_config('lock_timeout', $1, true)",
      expect.stringContaining("set_config('statement_timeout', LEAST(1000, NULLIF(setting::int, 0))::text, true)"),
      expect.stringContaining('FROM user_session_revocations'), expect.stringContaining('FOR SHARE OF uo'),
    ])
    expect(sessionMocks.createUserSession).toHaveBeenCalledWith('u-refresh', expect.objectContaining({ expectedAccessGeneration: 3 }), { query })

    expect(jwtMocks.sign).toHaveBeenCalledTimes(1)
    expect(jwtMocks.sign.mock.calls[0]?.[0]).not.toHaveProperty('type')
    expect(sessionMocks.createUserSession).toHaveBeenCalledTimes(1)
    expect(sessionMocks.createUserSession.mock.calls[0]?.[0]).toBe('u-refresh')
  })

  it.each([undefined, 'existing'])('rejects an in-lock revocation after an eligible preflight with sid %s', async sid => {
    jwtMocks.verify.mockReturnValue({ userId: 'u-refresh', iat: 1, exp: 9_999_999_999, sid })
    stubPoolForAuthReads({ userRow: refreshableUserRow('u-refresh') })
    const query = lockedRenewal(false, 3)
    expect(await new AuthService().refreshToken('old-token')).toBeNull()
    expect(poolMocks.query).toHaveBeenCalledWith(expect.stringContaining('revoked_after >= to_timestamp'), ['u-refresh', 1, sid ?? null])
    expect(poolMocks.transaction).toHaveBeenCalledTimes(1)
    expect(query).toHaveBeenCalledWith(expect.stringContaining('revoked_after >= to_timestamp'), ['u-refresh', 1, sid ?? null])
    expect(jwtMocks.sign).not.toHaveBeenCalled()
    expect(sessionMocks.createUserSession).not.toHaveBeenCalled()
  })

  it.each([undefined, 'revoked-session'])('rejects an unexpired token at preflight without a transaction with sid %s', async sid => {
    const realJwt = await vi.importActual<typeof import('jsonwebtoken')>('jsonwebtoken')
    const issuedAt = Math.floor(Date.now() / 1000) - 10
    const token = realJwt.sign({ userId: 'u-refresh', iat: issuedAt, ...(sid ? { sid } : {}) }, secretManagerMocks.get(), { expiresIn: '1h' })
    expect(realJwt.verify(token, secretManagerMocks.get())).toMatchObject({ userId: 'u-refresh', iat: issuedAt })
    jwtMocks.verify.mockImplementation(realJwt.verify as never)
    stubPoolForAuthReads({ userRow: refreshableUserRow('u-refresh'), renewalEligible: false })

    expect(await new AuthService().refreshToken(token)).toBeNull()
    expect(poolMocks.query).toHaveBeenCalledWith(expect.stringContaining('revoked_after >= to_timestamp'), ['u-refresh', issuedAt, sid ?? null])
    expect(poolMocks.query).toHaveBeenCalledTimes(1)
    expect(poolMocks.transaction).not.toHaveBeenCalled()
    expect(poolMocks.query.mock.calls.some(([sql]) => /FOR SHARE|FOR UPDATE|pg_advisory/.test(sql))).toBe(false)
    expect(rbacMocks.isAdmin).not.toHaveBeenCalled()
    expect(rbacMocks.listUserPermissions).not.toHaveBeenCalled()
    expect(jwtMocks.sign).not.toHaveBeenCalled()
    expect(sessionMocks.createUserSession).not.toHaveBeenCalled()
  })

  it('rejects an inactive user before the renewal transaction', async () => {
    jwtMocks.verify.mockReturnValue({ userId: 'u-refresh', iat: 1, exp: 9_999_999_999 })
    stubPoolForAuthReads({ userRow: { ...refreshableUserRow('u-refresh'), is_active: false } })

    expect(await new AuthService().refreshToken('old-token')).toBeNull()
    expect(poolMocks.query.mock.calls[0]?.[0]).toContain('FROM user_session_revocations')
    expect(poolMocks.transaction).not.toHaveBeenCalled()
    expect(rbacMocks.isAdmin).not.toHaveBeenCalled()
    expect(rbacMocks.listUserPermissions).not.toHaveBeenCalled()
    expect(jwtMocks.sign).not.toHaveBeenCalled()
    expect(sessionMocks.createUserSession).not.toHaveBeenCalled()
  })

  it.each(['0', '250'])('restores the prior lock timeout %s after shared admission', async lockTimeout => {
    jwtMocks.verify.mockReturnValue({ userId: 'u-refresh', iat: 1, exp: 9_999_999_999 })
    stubPoolForAuthReads({ userRow: refreshableUserRow('u-refresh') })
    const query = lockedRenewal(false, 3, lockTimeout)

    expect(await new AuthService().refreshToken('old-token')).toBeNull()
    expect(query).toHaveBeenCalledWith("SELECT set_config('lock_timeout', $1, true)", [lockTimeout])
    const statements = query.mock.calls.map(([sql]) => sql)
    const restoreAt = statements.indexOf("SELECT set_config('lock_timeout', $1, true)")
    expect(statements.findIndex(sql => sql.includes('FOR SHARE'))).toBeLessThan(restoreAt)
    expect(restoreAt).toBeLessThan(statements.findIndex(sql => sql.includes('FROM user_session_revocations')))
  })

  it.each(['55P03', '40P01', '57014', '40001', 'Query read timeout'])('rethrows retryable database failure %s from the initial account lookup', async code => {
    const error = code === 'Query read timeout' ? new Error(code) : Object.assign(new Error('synthetic database refusal'), { code })
    jwtMocks.verify.mockReturnValue({ userId: 'u-refresh', iat: 1, exp: 9_999_999_999 })
    poolMocks.query.mockResolvedValueOnce({ rows: [{ eligible: true }] }).mockRejectedValueOnce(error)

    await expect(new AuthService().refreshToken('old-token')).rejects.toBe(error)
    expect(poolMocks.query.mock.calls[1]?.[0]).toContain('FROM users WHERE id = $1')
    expect(poolMocks.transaction).not.toHaveBeenCalled()
    expect(jwtMocks.sign).not.toHaveBeenCalled()
    expect(sessionMocks.createUserSession).not.toHaveBeenCalled()
  })

  it.each(['55P03', '40P01', '57014', '40001', 'Query read timeout'])('rethrows retryable database failure %s from the preflight', async code => {
    const error = code === 'Query read timeout' ? new Error(code) : Object.assign(new Error('synthetic database refusal'), { code })
    jwtMocks.verify.mockReturnValue({ userId: 'u-refresh', iat: 1, exp: 9_999_999_999 })
    stubPoolForAuthReads({ userRow: refreshableUserRow('u-refresh'), renewalError: error })

    await expect(new AuthService().refreshToken('old-token')).rejects.toBe(error)
    expect(poolMocks.transaction).not.toHaveBeenCalled()
    expect(jwtMocks.sign).not.toHaveBeenCalled()
    expect(sessionMocks.createUserSession).not.toHaveBeenCalled()
  })

  it.each(['55P03', '40P01', '57014', '40001', 'Query read timeout'])('rethrows retryable database failure %s from shared admission', async code => {
    const error = code === 'Query read timeout' ? new Error(code) : Object.assign(new Error('synthetic database refusal'), { code })
    jwtMocks.verify.mockReturnValue({ userId: 'u-refresh', iat: 1, exp: 9_999_999_999 })
    stubPoolForAuthReads({ userRow: refreshableUserRow('u-refresh') })
    const query = lockedRenewal(true, 3)
    const respond = query.getMockImplementation()!
    query.mockImplementation(async sql => {
      if (sql.includes('pg_advisory_xact_lock_shared')) throw error
      return respond(sql)
    })

    await expect(new AuthService().refreshToken('old-token')).rejects.toBe(error)
    expect(query.mock.calls.at(-1)?.[0]).toContain('pg_advisory_xact_lock_shared')
    expect(jwtMocks.sign).not.toHaveBeenCalled()
    expect(sessionMocks.createUserSession).not.toHaveBeenCalled()
  })

  it.each(['preflight', 'user', 'transaction'])('reports a lost connection during refresh %s', async stage => {
    const user = platformAuthUserRow()
    jwtMocks.verify.mockReturnValue({ userId: user.id, iat: 1 })
    rbacMocks.listUserPermissions.mockResolvedValue(['attendance:read'])
    const failure = new Error('Connection terminated unexpectedly')
    if (stage !== 'preflight') poolMocks.query.mockResolvedValueOnce({ rows: [{ eligible: true }] })
    if (stage === 'transaction') {
      poolMocks.query.mockResolvedValueOnce({ rows: [user] })
      poolMocks.transaction.mockRejectedValueOnce(failure)
    } else poolMocks.query.mockRejectedValueOnce(failure)
    await expect(new AuthService().refreshToken('token')).rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE', cause: failure })
    expect(jwtMocks.sign).not.toHaveBeenCalled()
  })

  it('declines a missing original issue time without registering a session', async () => {
    jwtMocks.verify.mockReturnValue({ userId: 'u-refresh', exp: 2 })
    stubPoolForAuthReads({ userRow: refreshableUserRow('u-refresh') })
    expect(await new AuthService().refreshToken('old-token')).toBeNull()
    expect(sessionMocks.createUserSession).not.toHaveBeenCalled()
  })

  it.each([
    ['a string type', { type: 'invite', userId: 'u-refresh', email: 'u-refresh@x', iat: 1, exp: 2 }],
    ['a non-string type', { type: 7, id: 'u-refresh', iat: 1, exp: 2 }],
    ['a type naming a session', { type: 'session', sub: 'u-refresh', sid: 'sid-1', iat: 1, exp: 2 }],
  ])('refreshToken returns null and records no session for a claim set that carries a payload type claim (%s)', async (_label, payload) => {
    jwtMocks.verify.mockImplementation((token: string) => (
      token === 'old-token' ? payload : { userId: 'u-refresh', sid: 'minted', iat: 10, exp: 9_999_999_999 }
    ))
    stubPoolForAuthReads({ userRow: refreshableUserRow('u-refresh') })
    rbacMocks.isAdmin.mockResolvedValue(false)
    rbacMocks.listUserPermissions.mockResolvedValue(['attendance:read', 'attendance:write'])
    jwtMocks.sign.mockReturnValue('new-token')
    sessionMocks.createUserSession.mockResolvedValue({ id: 'minted' })

    expect(await new AuthService().refreshToken('old-token')).toBeNull()

    expect(jwtMocks.sign).not.toHaveBeenCalled()
    expect(sessionMocks.createUserSession).not.toHaveBeenCalled()
    expect(sessionMocks.isUserSessionActive).not.toHaveBeenCalled()
    expect(poolMocks.query).not.toHaveBeenCalled()
  })

  it('refreshToken gives a typed claim set and a token that fails verification the same answer', async () => {
    jwtMocks.verify.mockReturnValueOnce({ type: 'invite', userId: 'u-refresh', iat: 1, exp: 2 })
    const typed = await new AuthService().refreshToken('typed-token')
    jwtMocks.verify.mockImplementationOnce(() => { throw new Error('invalid signature') })
    const invalid = await new AuthService().refreshToken('invalid-token')

    expect(typed).toBeNull()
    expect(invalid).toBeNull()
    expect(sessionMocks.createUserSession).not.toHaveBeenCalled()
  })
})

describe('AuthService.readTokenPayload', () => {
  beforeEach(() => {
    jwtMocks.verify.mockReset()
    secretManagerMocks.get.mockReset()
    secretManagerMocks.get.mockReturnValue('unit-test-secret-abcdefghijklmnopqrstuvwxyz123456')
  })

  it('readTokenPayload returns the claims of a session claim set', () => {
    const claims = { userId: 'u-read', email: 'read@x', role: 'user', sid: 'sid-1', iat: 1, exp: 9_999_999_999 }
    jwtMocks.verify.mockReturnValue(claims)

    expect(new AuthService().readTokenPayload('session-token')).toEqual(claims)
  })

  it.each([
    ['a string type', { type: 'invite', userId: 'u-read', sid: 'sid-1', iat: 1, exp: 9_999_999_999 }],
    ['a non-string type', { type: false, id: 'u-read', sid: 'sid-1', iat: 1, exp: 9_999_999_999 }],
  ])('readTokenPayload returns null for a claim set that carries a payload type claim (%s)', (_label, payload) => {
    jwtMocks.verify.mockReturnValue(payload)

    expect(new AuthService().readTokenPayload('typed-token')).toBeNull()
    expect(new AuthService().readTokenPayload('typed-token', { ignoreExpiration: true })).toBeNull()
  })

  it('readTokenPayload returns null for a token that fails verification', () => {
    jwtMocks.verify.mockImplementation(() => { throw new Error('invalid signature') })

    expect(new AuthService().readTokenPayload('invalid-token')).toBeNull()
  })
})

describe('AuthService.register', () => {
  beforeEach(() => {
    process.env.NODE_ENV = 'test'
    process.env.PRODUCT_MODE = 'platform'
    jwtMocks.verify.mockReset()
    jwtMocks.sign.mockReset()
    poolMocks.query.mockReset()
    poolMocks.query.mockResolvedValue({ rows: [] })
    poolMocks.transaction.mockReset()
    poolMocks.transaction.mockImplementation(
      async (handler: (client: { query: typeof poolMocks.query }) => Promise<unknown>) =>
        handler({ query: poolMocks.query }),
    )
    rbacMocks.isAdmin.mockReset()
    rbacMocks.listUserPermissions.mockReset()
    secretManagerMocks.get.mockReset()
    secretManagerMocks.get.mockReturnValue('unit-test-secret-abcdefghijklmnopqrstuvwxyz123456')
    sessionMocks.isUserSessionRevoked.mockReset()
    sessionMocks.createUserSession.mockReset()
    sessionMocks.isUserSessionActive.mockReset()
  })

  function mockRegisterQueries(opts: {
    id: string
    email: string
    name: string
    permissions: string[]
  }) {
    let createdId = opts.id
    poolMocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const text = String(sql)
      if (text.includes('FROM users') && text.includes('lower(email)')) {
        return { rows: [] }
      }
      if (text.includes('INSERT INTO users')) {
        createdId = String(params?.[0] ?? opts.id)
        return {
          rows: [{
            id: createdId,
            email: opts.email,
            name: opts.name,
            role: 'user',
            permissions: opts.permissions,
            created_at: new Date('2026-04-03T00:00:00.000Z'),
            updated_at: new Date('2026-04-03T00:00:00.000Z'),
          }],
        }
      }
      // claimLoginAlias: INSERT alias then SELECT owner
      if (text.includes('INSERT INTO user_login_aliases')) return { rows: [] }
      if (text.includes('SELECT user_id FROM user_login_aliases')) {
        return { rows: [{ user_id: createdId }] }
      }
      if (text.includes('INSERT INTO user_permissions')) return { rows: [] }
      if (text.includes('INSERT INTO user_roles')) return { rows: [] }
      return { rows: [] }
    })
  }

  it('assigns attendance self-service permissions and role on attendance-mode registration', async () => {
    process.env.PRODUCT_MODE = 'attendance'
    mockRegisterQueries({
      id: 'user-1',
      email: 'employee@example.com',
      name: 'Employee',
      permissions: [
        'spreadsheet:read',
        'spreadsheet:write',
        'spreadsheets:read',
        'spreadsheets:write',
        'attendance:read',
        'attendance:write',
      ],
    })
    const auth = new AuthService()
    const user = await auth.register('employee@example.com', 'WelcomePass9A', 'Employee')

    expect(user).toBeTruthy()
    expect(user?.permissions).toEqual(expect.arrayContaining(['attendance:read', 'attendance:write']))
    expect(poolMocks.transaction).toHaveBeenCalled()
    expect(poolMocks.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO user_login_aliases'))).toBe(true)
    expect(poolMocks.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO user_roles'))).toBe(true)
  })

  it('assigns attendance self-service permissions and role on platform registration', async () => {
    process.env.PRODUCT_MODE = 'platform'
    mockRegisterQueries({
      id: 'user-2',
      email: 'platform@example.com',
      name: 'Platform User',
      permissions: [
        'spreadsheet:read',
        'spreadsheet:write',
        'spreadsheets:read',
        'spreadsheets:write',
        'attendance:read',
        'attendance:write',
      ],
    })

    const auth = new AuthService()
    const user = await auth.register('platform@example.com', 'WelcomePass9A', 'Platform User')

    expect(user).toBeTruthy()
    expect(user?.permissions).toEqual(expect.arrayContaining(['attendance:read', 'attendance:write']))
    expect(poolMocks.transaction).toHaveBeenCalled()
    expect(poolMocks.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO user_login_aliases'))).toBe(true)
    expect(poolMocks.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO user_roles'))).toBe(true)
  })

  // P23: user_roles is a recovery-authority table. While exact-anchor recovery holds its
  // per-subject lease, a user_roles write fails fast with 40001 (RECOVERY_AUTHORITY_BUSY_MARKER).
  // Before this slice, assignUserRoles caught EVERY error (including this one) and only warned —
  // register() would then return the created user as a "success" with the role silently missing.
  // Assert the opposite now: a persistently-busy lease must NOT resolve register() to a truthy
  // user with no role assigned. It must propagate a retryable, named failure instead.
  it('[recovery-census:auth-service:register-user-roles] does not report a successful registration when the self-service role cannot persist under a busy recovery lease', async () => {
    process.env.PRODUCT_MODE = 'attendance'
    let userRolesAttempts = 0
    let createdId = 'user-busy'
    poolMocks.query.mockReset()
    poolMocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const text = String(sql)
      if (text.includes('FROM users') && text.includes('lower(email)')) {
        return { rows: [] }
      }
      if (text.includes('INSERT INTO users')) {
        createdId = String(params?.[0] ?? createdId)
        return {
          rows: [{
            id: createdId,
            email: 'busy@example.com',
            name: 'Busy',
            role: 'user',
            permissions: [],
            created_at: new Date('2026-04-03T00:00:00.000Z'),
            updated_at: new Date('2026-04-03T00:00:00.000Z'),
          }],
        }
      }
      // claimLoginAlias: INSERT alias then SELECT owner — the SELECT must echo back the SAME
      // userId that was just inserted (createdId), matching the real login-alias-service
      // ownership check, or the alias claim looks conflicted and createUser rolls back to null
      // BEFORE assignUserRoles is ever reached — silently invalidating this test.
      if (text.includes('INSERT INTO user_login_aliases')) return { rows: [] }
      if (text.includes('SELECT user_id FROM user_login_aliases')) return { rows: [{ user_id: createdId }] }
      if (text.includes('INSERT INTO user_permissions')) return { rows: [] }
      if (text.includes('INSERT INTO user_roles')) {
        userRolesAttempts++
        throw recoveryAuthorityBusyError()
      }
      return { rows: [] }
    })

    const auth = new AuthService()
    await expect(
      auth.register('busy@example.com', 'WelcomePass9A', 'Busy'),
    ).rejects.toBeInstanceOf(UserRoleAssignmentRecoveryBusyError)

    // Bounded: exactly the configured retry limit worth of attempts, never unbounded and never
    // a single silent try. O2-S1 made the retry unit the WHOLE transaction, so each attempt
    // re-runs the users insert too — one user_roles attempt per transaction attempt.
    expect(userRolesAttempts).toBe(USER_ROLE_ASSIGNMENT_RETRY_LIMIT)
    expect(poolMocks.transaction).toHaveBeenCalledTimes(USER_ROLE_ASSIGNMENT_RETRY_LIMIT)
    // The users insert ran inside every attempted transaction (each rolled back on the real
    // pool — zero residue is proven by the real-DB suite,
    // tests/integration/auth-register-atomicity.db.test.ts).
    expect(poolMocks.query.mock.calls.some(([sql]) => String(sql).includes('INSERT INTO users'))).toBe(true)
    census.record('auth-service:register-user-roles')
  })
})

describe('AuthService.login', () => {
  beforeEach(() => {
    process.env.NODE_ENV = 'test'
    process.env.RBAC_TOKEN_TRUST = 'false'
    jwtMocks.verify.mockReset()
    jwtMocks.sign.mockReset()
    jwtMocks.sign.mockReturnValue('signed-login-token')
    poolMocks.query.mockReset()
    poolMocks.query.mockResolvedValue({ rows: [] })
    rbacMocks.isAdmin.mockReset()
    rbacMocks.isAdmin.mockResolvedValue(false)
    rbacMocks.listUserPermissions.mockReset()
    rbacMocks.listUserPermissions.mockResolvedValue(['attendance:read'])
    rbacMocks.invalidateUserPerms.mockReset()
    sessionMocks.createUserSession.mockReset()
    sessionMocks.isUserSessionRevoked.mockReset()
    sessionMocks.isUserSessionActive.mockReset()
    secretManagerMocks.get.mockReset()
    secretManagerMocks.get.mockReturnValue('unit-test-secret-abcdefghijklmnopqrstuvwxyz123456')
  })

  it.each(['user', 'tenant', 'session'])('reports a database failure during password login at %s', async stage => {
    const user = platformAuthUserRow()
    const failure = new Error('Connection lost')
    if (stage !== 'user') {
      const password_hash = await bcrypt.hash(user.id, 4)
      poolMocks.query.mockResolvedValueOnce({ rows: [{ ...user, password_hash }] })
    }
    if (stage === 'session') {
      jwtMocks.verify.mockReturnValue({ userId: user.id, exp: 2 })
      sessionMocks.createUserSession.mockRejectedValueOnce(failure)
    } else poolMocks.query.mockRejectedValueOnce(failure)
    await expect(new AuthService().login(user.id, user.id, { throwOnDatabaseFailure: true }))
      .rejects.toMatchObject({ code: 'AUTH_UNAVAILABLE', cause: failure })
    if (stage === 'session') expect(sessionMocks.createUserSession).toHaveBeenCalledOnce()
    else expect(jwtMocks.sign).not.toHaveBeenCalled()
  })

  it('signs in without an organization when that table is missing', async () => {
    const user = platformAuthUserRow()
    poolMocks.query.mockResolvedValueOnce({ rows: [{ ...user, password_hash: await bcrypt.hash(user.id, 4) }] })
      .mockRejectedValueOnce(Object.assign(new Error('relation "user_home_org" does not exist'), { code: '42P01' }))
    jwtMocks.verify.mockReturnValue({ userId: user.id, exp: 2 })
    jwtMocks.sign.mockReturnValue('token')
    const result = await new AuthService().login(user.id, user.id, { throwOnDatabaseFailure: true })
    expect(result?.token).toBe('token')
    expect(result?.user.tenantId).toBeUndefined()
  })

  it('logs in with a username identifier', async () => {
    const passwordHash = await bcrypt.hash('WelcomePass9A', 10)
    poolMocks.query
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-1',
          email: null,
          username: 'liqing',
          mobile: '13900001234',
          name: '李青',
          role: 'user',
          permissions: ['attendance:read'],
          password_hash: passwordHash,
          activation_status: 'activated',
          local_password_set: true,
          is_active: true,
          must_change_password: false,
          created_at: new Date('2026-04-18T00:00:00.000Z'),
          updated_at: new Date('2026-04-18T00:00:00.000Z'),
        }],
      })
      .mockResolvedValueOnce({ rows: [] })
      .mockResolvedValueOnce({ rows: [] })
    jwtMocks.verify.mockReturnValue({
      userId: 'user-1',
      email: '',
      role: 'user',
      exp: Math.floor(new Date('2026-04-19T00:00:00.000Z').getTime() / 1000),
      iat: Math.floor(new Date('2026-04-18T00:00:00.000Z').getTime() / 1000),
      sid: 'session-1',
    })

    const auth = new AuthService()
    const result = await auth.login('liqing', 'WelcomePass9A', {
      ipAddress: '127.0.0.1',
      userAgent: 'vitest',
    })

    expect(result?.user.username).toBe('liqing')
    expect(result?.user.email).toBeNull()
    expect(sessionMocks.createUserSession).toHaveBeenCalledWith(
      'user-1',
      expect.objectContaining({
        sessionId: expect.any(String),
      }),
    )
    expect(poolMocks.query).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('lower(username) = $2'),
      ['liqing', 'liqing', 'liqing'],
    )
    const loginSql = String(poolMocks.query.mock.calls[0]?.[0] ?? '')
    expect(loginSql).not.toContain('COALESCE(email')
    expect(loginSql).not.toContain('COALESCE(username')
    expect(loginSql).not.toContain('COALESCE(mobile')
  })

  it('does not reinsert attendance_employee on fresh login after explicit role_unassigned admission', async () => {
    const previousMode = process.env.PRODUCT_MODE
    process.env.PRODUCT_MODE = 'platform'
    try {
      const passwordHash = await bcrypt.hash('WelcomePass9A', 10)
      rbacMocks.listUserPermissions.mockResolvedValue(['spreadsheets:read'])
      const tracked = stubPoolForAuthReads({
        userRow: platformAuthUserRow({
          id: 'user-login-revoked',
          email: 'login-revoked@x',
          username: 'loginrevoked',
          name: 'Login Revoked',
          password_hash: passwordHash,
        }),
        admissionRows: [{ enabled: false, source: 'role_unassigned' }],
      })
      jwtMocks.verify.mockReturnValue({
        userId: 'user-login-revoked',
        email: 'login-revoked@x',
        role: 'user',
        exp: Math.floor(new Date('2026-04-19T00:00:00.000Z').getTime() / 1000),
        iat: Math.floor(new Date('2026-04-18T00:00:00.000Z').getTime() / 1000),
        sid: 'session-revoked',
      })

      const auth = new AuthService()
      const result = await auth.login('loginrevoked', 'WelcomePass9A')

      expect(result?.user.id).toBe('user-login-revoked')
      expect(result?.user.permissions).not.toContain('attendance:read')
      expect(result?.user.permissions).not.toContain('attendance:write')
      expect(tracked.admissionParams).toEqual([['user-login-revoked', 'attendance']])
      expect(tracked.roleInsertParams).toEqual([])
      expect(rbacMocks.invalidateUserPerms).not.toHaveBeenCalled()
    } finally {
      if (previousMode === undefined) delete process.env.PRODUCT_MODE
      else process.env.PRODUCT_MODE = previousMode
    }
  })

  it('still bootstraps attendance self-service on fresh login for eligible never-revoked users', async () => {
    const previousMode = process.env.PRODUCT_MODE
    process.env.PRODUCT_MODE = 'platform'
    try {
      const passwordHash = await bcrypt.hash('WelcomePass9A', 10)
      rbacMocks.listUserPermissions.mockResolvedValue([])
      const tracked = stubPoolForAuthReads({
        userRow: platformAuthUserRow({
          id: 'user-login-eligible',
          email: 'login-eligible@x',
          username: 'logineligible',
          name: 'Login Eligible',
          password_hash: passwordHash,
        }),
        admissionRows: [],
      })
      jwtMocks.verify.mockReturnValue({
        userId: 'user-login-eligible',
        email: 'login-eligible@x',
        role: 'user',
        exp: Math.floor(new Date('2026-04-19T00:00:00.000Z').getTime() / 1000),
        iat: Math.floor(new Date('2026-04-18T00:00:00.000Z').getTime() / 1000),
        sid: 'session-eligible',
      })
      const commit = recordBackfillCommitOrder()

      const auth = new AuthService()
      const result = await auth.login('logineligible', 'WelcomePass9A')

      expect(result?.user.permissions).toEqual(expect.arrayContaining(['attendance:read', 'attendance:write']))
      expect(tracked.admissionParams).toEqual([['user-login-eligible', 'attendance']])
      expect(tracked.roleInsertParams).toEqual([[['user-login-eligible'], 'attendance_employee', null]])
      expect(rbacMocks.invalidateUserPerms).toHaveBeenCalledWith('user-login-eligible')
      expect(rbacMocks.invalidateUserPerms).toHaveBeenCalledTimes(1)
      // Same commit-boundary witness on the fresh-login path.
      expect(commit.transactionsStarted()).toBe(1)
      expect(commit.order).toEqual(['transaction:start', 'transaction:committed', 'invalidate:user-login-eligible'])
    } finally {
      if (previousMode === undefined) delete process.env.PRODUCT_MODE
      else process.env.PRODUCT_MODE = previousMode
    }
  })

  it('a fresh login of a steady-state user (default role already held) merges attendance permissions without invalidating', async () => {
    const previousMode = process.env.PRODUCT_MODE
    process.env.PRODUCT_MODE = 'platform'
    try {
      const passwordHash = await bcrypt.hash('WelcomePass9A', 10)
      rbacMocks.listUserPermissions.mockResolvedValue([])
      const tracked = stubPoolForAuthReads({
        userRow: platformAuthUserRow({
          id: 'user-login-steady',
          email: 'login-steady@x',
          username: 'loginsteady',
          name: 'Login Steady',
          password_hash: passwordHash,
        }),
        admissionRows: [],
        roleAlreadyHeld: true,
      })
      jwtMocks.verify.mockReturnValue({
        userId: 'user-login-steady',
        email: 'login-steady@x',
        role: 'user',
        exp: Math.floor(new Date('2026-04-19T00:00:00.000Z').getTime() / 1000),
        iat: Math.floor(new Date('2026-04-18T00:00:00.000Z').getTime() / 1000),
        sid: 'session-steady',
      })

      const auth = new AuthService()
      const result = await auth.login('loginsteady', 'WelcomePass9A')

      expect(result?.user.permissions).toEqual(expect.arrayContaining(['attendance:read', 'attendance:write']))
      expect(tracked.admissionParams).toEqual([['user-login-steady', 'attendance']])
      expect(tracked.roleInsertParams).toEqual([[['user-login-steady'], 'attendance_employee', null]])
      expect(rbacMocks.invalidateUserPerms).not.toHaveBeenCalled()
    } finally {
      if (previousMode === undefined) delete process.env.PRODUCT_MODE
      else process.env.PRODUCT_MODE = previousMode
    }
  })

  it('returns null when a mobile identifier matches multiple users', async () => {
    const passwordHash = await bcrypt.hash('WelcomePass9A', 10)
    poolMocks.query.mockResolvedValueOnce({
      rows: [
        {
          id: 'user-1',
          email: null,
          username: 'liqing',
          mobile: '13900001234',
          name: '李青',
          role: 'user',
          permissions: ['attendance:read'],
          password_hash: passwordHash,
          activation_status: 'activated',
          local_password_set: true,
          is_active: true,
          must_change_password: false,
          created_at: new Date('2026-04-18T00:00:00.000Z'),
          updated_at: new Date('2026-04-18T00:00:00.000Z'),
        },
        {
          id: 'user-2',
          email: null,
          username: 'linlan',
          mobile: '13900001234',
          name: '林岚',
          role: 'user',
          permissions: ['attendance:read'],
          password_hash: passwordHash,
          activation_status: 'activated',
          local_password_set: true,
          is_active: true,
          must_change_password: false,
          created_at: new Date('2026-04-18T00:00:00.000Z'),
          updated_at: new Date('2026-04-18T00:00:00.000Z'),
        },
      ],
    })

    const auth = new AuthService()
    const result = await auth.login('13900001234', 'WelcomePass9A')

    expect(result).toBeNull()
    expect(sessionMocks.createUserSession).not.toHaveBeenCalled()
  })

  it('returns null when one identifier matches different users across account fields', async () => {
    const passwordHash = await bcrypt.hash('WelcomePass9A', 10)
    poolMocks.query.mockResolvedValueOnce({
      rows: [
        {
          id: 'user-1',
          email: 'shared@example.com',
          username: 'liqing',
          mobile: '13900001234',
          name: '李青',
          role: 'user',
          permissions: ['attendance:read'],
          password_hash: passwordHash,
          activation_status: 'activated',
          local_password_set: true,
          is_active: true,
          must_change_password: false,
          created_at: new Date('2026-04-18T00:00:00.000Z'),
          updated_at: new Date('2026-04-18T00:00:00.000Z'),
        },
        {
          id: 'user-2',
          email: null,
          username: 'shared@example.com',
          mobile: '13900004567',
          name: '林岚',
          role: 'user',
          permissions: ['attendance:read'],
          password_hash: passwordHash,
          activation_status: 'activated',
          local_password_set: true,
          is_active: true,
          must_change_password: false,
          created_at: new Date('2026-04-18T00:00:00.000Z'),
          updated_at: new Date('2026-04-18T00:00:00.000Z'),
        },
      ],
    })

    const auth = new AuthService()
    const result = await auth.login('shared@example.com', 'WelcomePass9A')

    expect(result).toBeNull()
    expect(sessionMocks.createUserSession).not.toHaveBeenCalled()
  })
})

describe('AuthService.resolveSessionTenantId', () => {
  beforeEach(() => {
    process.env.NODE_ENV = 'test'
    poolMocks.query.mockReset()
    secretManagerMocks.get.mockReset()
    secretManagerMocks.get.mockReturnValue('unit-test-secret-abcdefghijklmnopqrstuvwxyz123456')
  })

  it('uses one active organization when the login request has no tenant hint', async () => {
    poolMocks.query.mockResolvedValue({ rows: [{ org_id: 'tenant_42' }] })

    const auth = new AuthService()
    await expect(auth.resolveSessionTenantId('user-1')).resolves.toBe('tenant_42')
    expect(poolMocks.query).toHaveBeenCalledWith(expect.stringContaining('LIMIT 2'), ['user-1'])
  })

  it('fails closed when a user has multiple active organizations and no tenant hint', async () => {
    poolMocks.query.mockResolvedValue({ rows: [{ org_id: 'tenant_a' }, { org_id: 'tenant_b' }] })

    const auth = new AuthService()
    await expect(auth.resolveSessionTenantId('user-1')).resolves.toBeUndefined()
  })

  it('accepts a requested organization only when active membership proves it', async () => {
    poolMocks.query
      .mockResolvedValueOnce({ rows: [{ org_id: 'tenant_42' }] })
      .mockResolvedValueOnce({ rows: [] })

    const auth = new AuthService()
    await expect(auth.resolveSessionTenantId('user-1', 'tenant_42')).resolves.toBe('tenant_42')
    await expect(auth.resolveSessionTenantId('user-1', 'tenant_other')).resolves.toBeUndefined()
  })
})

describe('AuthService.createToken', () => {
  beforeEach(() => {
    process.env.NODE_ENV = 'test'
    jwtMocks.sign.mockReset()
    jwtMocks.sign.mockReturnValue('signed-token')
    secretManagerMocks.get.mockReset()
    secretManagerMocks.get.mockReturnValue('unit-test-secret-abcdefghijklmnopqrstuvwxyz123456')
  })

  afterEach(() => vi.unstubAllEnvs())

  it.each([
    [3600, 3600], ['3600', 3], ['2h', 7200], ['7d', 604800], ['1 week', 604800],
    ['2 MINS', 120], ['1 year', 31557600], ['1500ms', 1], ['0.5s', 0], ['-0.5s', -1],
    [0, 0], [-1, -1],
  ] as const)('registers the exact signed exp for expiresIn %j', async (expiry, seconds) => {
    const realJwt = await vi.importActual<typeof import('jsonwebtoken')>('jsonwebtoken')
    jwtMocks.sign.mockImplementation(realJwt.sign as never)
    const issuedAt = 1700000000
    if (typeof expiry === 'string') vi.stubEnv('JWT_EXPIRY', expiry)
    const auth = new AuthService()
    if (typeof expiry === 'number') auth['config'].jwtExpiry = expiry
    const registeredExpiry = auth.sessionExpiresAt(issuedAt)
    const user = platformAuthUserRow({ id: 'expiry-test' })
    const token = auth.createToken(user, { issuedAt, sid: 'session' })
    expect(realJwt.decode(token)).toMatchObject({ iat: issuedAt, exp: registeredExpiry, sid: 'session' })
    expect(registeredExpiry).toBe(issuedAt + seconds)
    expect(jwtMocks.sign).toHaveBeenCalledTimes(1)
  })

  it('rejects invalid issue times, invalid lifetimes and unsafe expiry timestamps', () => {
    const auth = new AuthService()
    for (const issuedAt of [NaN, 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => auth.sessionExpiresAt(issuedAt)).toThrow('Invalid session issue time')
    }
    for (const expiry of ['', 'unavailable', '1 month', '1'.repeat(101), 1.5, Infinity, Number.MAX_SAFE_INTEGER]) {
      auth['config'].jwtExpiry = expiry
      expect(() => auth.sessionExpiresAt(100)).toThrow('Invalid session lifetime')
    }
  })

  it('includes tenantId when present on the authenticated user', () => {
    const auth = new AuthService()

    const token = auth.createToken({
      id: 'user-1',
      email: 'user@example.com',
      name: 'User',
      role: 'admin',
      permissions: ['*:*'],
      tenantId: 'tenant_42',
      created_at: new Date('2026-04-11T00:00:00.000Z'),
      updated_at: new Date('2026-04-11T00:00:00.000Z'),
    })

    expect(token).toBe('signed-token')
    expect(jwtMocks.sign).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'user-1',
        tenantId: 'tenant_42',
      }),
      expect.any(String),
      expect.any(Object),
    )
  })
})

// ---------------------------------------------------------------------------------------------
// THE REAL SIGN-IN CHAIN, INTO THE STOCK-PREP SOURCE PREFLIGHT (PR #6151 review, follow-up 7).
//
// Every other suite that exercises the plugin route sets `req.authenticatedTenantId` by hand. That
// is the one input whose ORIGIN decides who is admitted, so it is driven here through the real
// code instead: AuthService.login (real bcrypt, real jsonwebtoken sign) -> the token -> the real
// jwtAuthMiddleware (real verifyToken, which re-resolves the claim against user_orgs) -> the real
// plugin handler, whose tenant proof asks the REAL host directory boundary
// (tenant-principal-directory-boundary.ts). The users/user_orgs tables are a fake pool that answers
// the exact statements those three pieces issue, so the claim, the re-check and the directory all
// read ONE membership table. The source side (registry, adapter) is a fake; the binding store is the
// plugin's real one over an in-memory db. Synthetic tenants, accounts and project numbers only.
// ---------------------------------------------------------------------------------------------
describe('AuthService tenant claim -> jwtAuthMiddleware -> stock-prep source preflight (the real sign-in chain)', () => {
  const PASSWORD = 'Chain-Passw0rd-6151'
  const TENANT_A = 'tenant-a'
  const TENANT_B = 'tenant-b'
  const BOUND_SOURCE = 'sys_chain_bound'
  const SAMPLE = 'P-TEST-001'
  const ROUTE = '/api/integration/stock-preparation/source-preflight'

  type ChainAccount = { id: string; username: string; perms: string[] }
  const ACCOUNTS: ChainAccount[] = [
    { id: 'u_chain_owner', username: 'chainowner', perms: ['integration:read'] },
    { id: 'u_chain_none', username: 'chainnone', perms: ['integration:read'] },
    { id: 'u_chain_two', username: 'chaintwo', perms: ['integration:read'] },
  ]
  let passwordHash = ''
  let memberships: Array<{ userId: string; orgId: string; active: boolean }> = []

  const account = (id: unknown) => ACCOUNTS.find((entry) => entry.id === id)
  const activeOrgs = (userId: unknown) => memberships
    .filter((row) => row.userId === userId && row.active)
    .map((row) => row.orgId)
    .sort()

  // The statements AuthService (login / verifyToken / resolveSessionTenantId) and the host directory
  // boundary issue, answered from ONE membership table. Anything else answers no rows.
  async function chainQuery(sqlText: string, params: unknown[] = []) {
    const sql = String(sqlText).replace(/\s+/g, ' ').trim()
    const userRow = (entry: ChainAccount) => ({
      id: entry.id,
      email: `${entry.username}@example.invalid`,
      username: entry.username,
      mobile: null,
      name: entry.username,
      role: 'user',
      permissions: [],
      password_hash: passwordHash,
      is_active: true,
      must_change_password: false,
      activation_status: 'activated',
      local_password_set: true,
      created_at: new Date(0),
      updated_at: new Date(0),
    })
    if (/FROM users WHERE lower\(email\) = \$1/.test(sql)) {
      const identifier = String(params[0])
      return { rows: ACCOUNTS.filter((entry) => entry.username === identifier || `${entry.username}@example.invalid` === identifier).map(userRow) }
    }
    if (/FROM users WHERE id = \$1/.test(sql)) {
      const found = account(params[0])
      return { rows: found ? [userRow(found)] : [] }
    }
    if (/FROM user_orgs uo JOIN users u .* AND uo\.org_id = \$2/.test(sql)) {
      return { rows: activeOrgs(params[0]).includes(String(params[1])) ? [{ org_id: String(params[1]) }] : [] }
    }
    if (/FROM user_orgs uo JOIN users u .* ORDER BY uo\.org_id ASC LIMIT 2/.test(sql)) {
      return { rows: activeOrgs(params[0]).slice(0, 2).map((org_id) => ({ org_id })) }
    }
    if (sql === 'SELECT 1 FROM user_orgs WHERE user_id = $1 AND org_id = $2 AND is_active = TRUE LIMIT 1') {
      return { rows: activeOrgs(params[0]).includes(String(params[1])) ? [{ '?column?': 1 }] : [] }
    }
    return { rows: [] }
  }

  // ---- the plugin half -------------------------------------------------------------------------
  const requireCjs = createRequire(import.meta.url)
  const PLUGIN_LIB = nodePath.resolve(__dirname, '..', '..', '..', '..', 'plugins', 'plugin-integration-core', 'lib')
  type RouteHandler = (req: unknown, res: unknown) => Promise<unknown>
  type BindingStore = { set(input: Record<string, unknown>): Promise<unknown>; get(scope: Record<string, unknown>): Promise<unknown> }
  // The CommonJS plugin modules this block drives, typed to the members it uses.
  let plugin: {
    routes: { registerIntegrationRoutes(input: Record<string, unknown>): void }
    bindingStore: { createStockPreparationSourceBindingStore(input: Record<string, unknown>): BindingStore }
    preflight: { SOURCE_PREFLIGHT_ROUTE_PATH: string }
    tableActions: { PLM_STOCK_PREPARATION_ACTION_ID: string }
  }

  beforeAll(async () => {
    passwordHash = await bcrypt.hash(PASSWORD, 4)
    plugin = {
      routes: requireCjs(nodePath.join(PLUGIN_LIB, 'http-routes.cjs')),
      bindingStore: requireCjs(nodePath.join(PLUGIN_LIB, 'stock-preparation-source-binding-store.cjs')),
      preflight: requireCjs(nodePath.join(PLUGIN_LIB, 'stock-preparation-source-preflight.cjs')),
      tableActions: requireCjs(nodePath.join(PLUGIN_LIB, 'stock-preparation-table-actions.cjs')),
    }
    expect(plugin.preflight.SOURCE_PREFLIGHT_ROUTE_PATH).toBe(ROUTE)
  })

  function inert(methods: string[]) {
    return Object.fromEntries(methods.map((method) => [method, async () => { throw new Error(`unexpected service call: ${method}`) }]))
  }

  function fakePluginDb() {
    const rows: Array<Record<string, unknown>> = []
    const matches = (row: Record<string, unknown>, where: Record<string, unknown>) =>
      Object.entries(where).every(([column, value]) => (row[column] ?? null) === (value ?? null))
    const handle: Record<string, unknown> = {
      async selectOne(table: string, where: Record<string, unknown>) {
        return rows.find((row) => row.__table === table && matches(row, where)) || null
      },
      async select(table: string, { where }: { where?: Record<string, unknown> } = {}) {
        return rows.filter((row) => row.__table === table && matches(row, where || {}))
      },
      async insertOne(table: string, row: Record<string, unknown>) {
        const stored = { __table: table, created_at: 't0', updated_at: 't0', ...row }
        rows.push(stored)
        return { rows: [{ ...stored }] }
      },
      async updateRow(table: string, set: Record<string, unknown>, where: Record<string, unknown>) {
        const target = rows.find((row) => row.__table === table && matches(row, where))
        if (!target) return { rows: [] }
        Object.assign(target, set)
        return { rows: [{ ...target }] }
      },
      async selectOneForKeyShare(_table: string, where: Record<string, unknown>) {
        return { id: where.id, tenant_id: where.tenant_id }
      },
      async transaction(callback: (db: unknown) => unknown) { return callback(handle) },
      async setTransactionIsolationLevel() {},
    }
    return { handle, size: () => rows.length }
  }

  async function mountSourcePreflight(ownerId: string) {
    const routes = new Map<string, RouteHandler>()
    const calls = { bindingGets: [] as string[], loads: [] as Array<{ tenantId: string; principal: string }>, reads: 0 }
    const system = {
      id: BOUND_SOURCE,
      tenantId: TENANT_A,
      workspaceId: null,
      kind: 'data-source:sql-readonly',
      connectionId: 'conn_chain',
      status: 'active',
      config: { dataSourceOwnerId: ownerId },
    }
    const find = (input: { tenantId?: string; id?: string }) => (input.id === system.id && input.tenantId === system.tenantId ? system : null)
    const notFound = () => Object.assign(new Error('external system not found'), { name: 'ExternalSystemNotFoundError' })
    const registry = {
      ...inert(['upsertExternalSystem', 'deleteExternalSystem', 'listExternalSystems']),
      async getExternalSystem(input: { tenantId?: string; id?: string }) {
        const found = find(input)
        if (!found) throw notFound()
        return { ...found, config: { ...found.config } }
      },
      async getExternalSystemAdapterConfig(input: { tenantId?: string; id?: string }) {
        const found = find(input)
        if (!found) throw notFound()
        return { id: found.id, kind: found.kind, connectionId: found.connectionId, config: { ...found.config } }
      },
      async getExternalSystemForAdapter(input: { tenantId: string; id: string; principal: string }) {
        calls.loads.push({ tenantId: input.tenantId, principal: input.principal })
        const found = find(input)
        if (!found) throw notFound()
        if (input.principal !== found.config.dataSourceOwnerId) {
          // The host facade's rule, restated: strict owner equality, one uniform refusal.
          throw Object.assign(new Error('canonical connection is unavailable'), {
            name: 'ExternalSystemValidationError',
            code: 'CONNECTION_CANONICAL_UNAVAILABLE',
            details: { field: 'connectionId', code: 'CONNECTION_CANONICAL_UNAVAILABLE' },
          })
        }
        return { ...found, config: { ...found.config } }
      },
    }
    const catalog: Record<string, Array<Record<string, unknown>>> = {
      DN_PDM_PathExAttrInfo: [{ ID: 1, FileCode: SAMPLE, Parent_OBJ_ID: 'PATH-1', NodeType: 2 }],
      DN_PDM_PathInfo: [{ OBJ_ID: 'PATH-1', Parent_OBJ_ID: null }],
      DN_PDM_BomHeadInfo: [{ ID: 1, part_id: 'PART-1', bom_id: 'BOM-1', SysVer: 'V1', bom_able: 1 }],
      DN_PDM_BomDetailsInfo: [{ ID: 1, bom_pid: 'BOM-1', part_id: 'PART-1', sort_id: 0, Bom_ExAttr1: '2' }],
    }
    const adapterRegistry = {
      listAdapterKinds() { return ['data-source:sql-readonly'] },
      createAdapter() {
        return {
          async read(request: { object: string; limit?: number }) {
            calls.reads += 1
            const key = Object.keys(catalog).find((name) => name.toLowerCase() === String(request.object).toLowerCase())
            if (!key) throw Object.assign(new Error('Invalid object name.'), { code: 'EREQUEST' })
            return { records: catalog[key].slice(0, request.limit) }
          },
        }
      },
    }
    const db = fakePluginDb()
    const realStore = plugin.bindingStore.createStockPreparationSourceBindingStore({ db: db.handle, idGenerator: () => `bind_${db.size() + 1}` })
    await realStore.set({ tenantId: TENANT_A, workspaceId: null, externalSystemId: BOUND_SOURCE, actionId: plugin.tableActions.PLM_STOCK_PREPARATION_ACTION_ID, actor: 'seed' })
    plugin.routes.registerIntegrationRoutes({
      context: {
        api: {
          http: { addRoute(method: string, routePath: string, handler: RouteHandler) { routes.set(`${method.toUpperCase()} ${routePath}`, handler) } },
          multitable: { provisioning: {}, records: {} },
        },
        storage: new Map(),
        config: {
          stockPreparationTableActions: [{
            actionId: plugin.tableActions.PLM_STOCK_PREPARATION_ACTION_ID,
            source: { externalSystemId: 'sys_chain_deploy_default', kind: 'data-source:sql-readonly' },
            target: { sheetId: 'sheet_chain', objectId: 'stockPreparationMain' },
          }],
        },
      },
      services: {
        externalSystemRegistry: registry,
        adapterRegistry,
        pipelineRegistry: inert(['upsertPipeline', 'getPipeline', 'listPipelines', 'listPipelineRuns']),
        pipelineRunner: inert(['runPipeline']),
        deadLetterStore: inert(['listDeadLetters']),
        stagingInstaller: inert(['installStaging', 'listStagingDescriptors']),
        templateRegistry: inert(['upsertTemplate', 'getTemplate', 'listTemplates', 'deleteTemplate', 'instantiateTemplate']),
        readSourceConfigStore: inert(['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime']),
        readSourceCompositionConfigStore: inert(['saveVersion', 'list', 'get', 'approve', 'retire', 'listAudit', 'getForRuntime']),
        bridgeAgentChecklistStore: inert(['saveVersion', 'approve', 'retire', 'getForApply']),
        // THE HOST's directory, the same factory index.ts wires for this plugin, over the same pool.
        tenantPrincipalDirectory: createTenantPrincipalDirectoryBoundaryV1({ query: chainQuery as never }),
        stockPreparationSourceBindingStore: {
          async get(scope: Record<string, unknown>) { calls.bindingGets.push(String(scope.tenantId)); return realStore.get(scope) },
          set: realStore.set,
        },
      },
      logger: { info() {}, warn() {}, error() {} },
    })
    const handler = routes.get(`GET ${ROUTE}`)
    expect(handler).toBeTypeOf('function')
    return { handler: handler!, calls }
  }

  // ---- the host half ---------------------------------------------------------------------------
  async function signIn(username: string, hint?: string) {
    const result = await authService.login(username, PASSWORD, { tenantId: hint ?? null })
    expect(result, `${username} signs in`).toBeTruthy()
    return result!.token
  }

  async function throughMiddleware(token: string, header?: string) {
    const req: Record<string, unknown> = {
      method: 'GET',
      path: ROUTE,
      originalUrl: ROUTE,
      url: ROUTE,
      headers: { authorization: `Bearer ${token}`, ...(header ? { 'x-tenant-id': header } : {}) },
      query: {},
      body: {},
      params: {},
    }
    const res = { statusCode: 200, body: undefined as unknown, status(code: number) { this.statusCode = code; return this }, json(body: unknown) { this.body = body; return this } }
    let passed = false
    await jwtAuthMiddleware(req as never, res as never, () => { passed = true })
    expect(passed, 'the middleware lets the request through').toBe(true)
    return req
  }

  async function pressCheck(req: Record<string, unknown>, ownerId = 'u_chain_owner') {
    const mounted = await mountSourcePreflight(ownerId)
    const res = { statusCode: 200, body: undefined as { ok?: boolean; data?: { checks?: { projectData?: { livenessSamples?: string[] } } }; error?: { code?: string } } | undefined, status(code: number) { this.statusCode = code; return this }, json(body: never) { this.body = body; return this } }
    await mounted.handler(req, res)
    return { status: res.statusCode, code: res.body?.error?.code ?? null, body: res.body, calls: mounted.calls }
  }

  beforeEach(async () => {
    process.env.NODE_ENV = 'test'
    process.env.RBAC_TOKEN_TRUST = 'false'
    delete process.env.MULTITABLE_STOCK_PREP_TENANT_CLAIM_REQUIRED
    const realJwt = await vi.importActual<typeof import('jsonwebtoken')>('jsonwebtoken')
    jwtMocks.sign.mockReset()
    jwtMocks.sign.mockImplementation(realJwt.sign as never)
    jwtMocks.verify.mockReset()
    jwtMocks.verify.mockImplementation(realJwt.verify as never)
    secretManagerMocks.get.mockReset()
    secretManagerMocks.get.mockReturnValue('unit-test-secret-abcdefghijklmnopqrstuvwxyz123456')
    poolMocks.query.mockReset()
    poolMocks.query.mockImplementation(chainQuery as never)
    rbacMocks.isAdmin.mockReset()
    rbacMocks.isAdmin.mockResolvedValue(false)
    rbacMocks.listUserPermissions.mockReset()
    rbacMocks.listUserPermissions.mockImplementation(async (userId: string) => account(userId)?.perms ?? [])
    sessionMocks.isUserSessionRevoked.mockReset()
    sessionMocks.isUserSessionRevoked.mockResolvedValue(false)
    sessionMocks.createUserSession.mockReset()
    sessionMocks.createUserSession.mockResolvedValue(undefined)
    sessionMocks.isUserSessionActive.mockReset()
    sessionMocks.isUserSessionActive.mockResolvedValue(true)
    memberships = [
      { userId: 'u_chain_owner', orgId: TENANT_A, active: true },
      { userId: 'u_chain_two', orgId: TENANT_A, active: true },
      { userId: 'u_chain_two', orgId: TENANT_B, active: true },
    ]
  })

  afterEach(() => {
    jwtMocks.sign.mockReset()
    jwtMocks.verify.mockReset()
  })

  it('one active membership: sign-in mints the claim, the middleware keeps it, the owner is answered from their own tenant', async () => {
    const token = await signIn('chainowner')
    expect(realPayloadTenant(token)).toBe(TENANT_A)
    for (const header of [undefined, TENANT_A, TENANT_B]) {
      const req = await throughMiddleware(token, header)
      expect(req.authenticatedTenantId, `header ${header}`).toBe(TENANT_A)
      const answer = await pressCheck(req)
      expect(answer.status, `header ${header}: ${answer.code}`).toBe(200)
      expect(answer.calls.bindingGets, `header ${header}`).toEqual([TENANT_A])
      expect(answer.body?.data?.checks?.projectData?.livenessSamples).toEqual([SAMPLE])
    }
  })

  it('no membership row (bootstrap / user-management / self-registration shape): no claim, and the header cannot stand in for one', async () => {
    const token = await signIn('chainnone', TENANT_A)
    expect(realPayloadTenant(token)).toBeNull()
    const withHeader = await throughMiddleware(token, TENANT_A)
    expect(withHeader.authenticatedTenantId).toBeUndefined()
    expect((withHeader.user as { tenantId?: string }).tenantId).toBe(TENANT_A)
    const refused = await pressCheck(withHeader, 'u_chain_none')
    expect([refused.status, refused.code]).toEqual([403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED'])
    expect(refused.calls).toEqual({ bindingGets: [], loads: [], reads: 0 })

    const noHeader = await pressCheck(await throughMiddleware(token), 'u_chain_none')
    expect([noHeader.status, noHeader.code]).toEqual([403, 'OPERATOR_SCOPE_TENANT_REQUIRED'])
    expect(noHeader.calls).toEqual({ bindingGets: [], loads: [], reads: 0 })
  })

  it('a token minted WITH a tenant claim for a non-member loses the claim at verification', async () => {
    const minted = authService.createToken({
      id: 'u_chain_none',
      email: 'chainnone@example.invalid',
      name: 'chainnone',
      role: 'user',
      permissions: ['integration:read'],
      tenantId: TENANT_A,
      created_at: new Date(0),
      updated_at: new Date(0),
    })
    expect(realPayloadTenant(minted)).toBe(TENANT_A)
    const req = await throughMiddleware(minted, TENANT_A)
    expect(req.authenticatedTenantId, 'verifyToken drops the claim of a non-member').toBeUndefined()
    const refused = await pressCheck(req, 'u_chain_none')
    expect([refused.status, refused.code]).toEqual([403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED'])
  })

  it('a stale login hint yields no claim; the host directory still vouches for the header naming the member tenant', async () => {
    const token = await signIn('chainowner', TENANT_B)
    expect(realPayloadTenant(token)).toBeNull()
    const req = await throughMiddleware(token, TENANT_A)
    expect(req.authenticatedTenantId).toBeUndefined()
    const answer = await pressCheck(req)
    expect(answer.status, String(answer.code)).toBe(200)
    expect(answer.calls.bindingGets).toEqual([TENANT_A])

    const elsewhere = await pressCheck(await throughMiddleware(token, TENANT_B))
    expect([elsewhere.status, elsewhere.code]).toEqual([403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED'])
    expect(elsewhere.calls).toEqual({ bindingGets: [], loads: [], reads: 0 })
  })

  it('two memberships and no organisation chosen: no claim; a header naming either member tenant is vouched, no header is refused', async () => {
    const token = await signIn('chaintwo')
    expect(realPayloadTenant(token)).toBeNull()
    const none = await pressCheck(await throughMiddleware(token), 'u_chain_two')
    expect([none.status, none.code]).toEqual([403, 'OPERATOR_SCOPE_TENANT_REQUIRED'])
    const own = await pressCheck(await throughMiddleware(token, TENANT_A), 'u_chain_two')
    expect(own.status, String(own.code)).toBe(200)
    expect(own.calls.bindingGets).toEqual([TENANT_A])
    // Not the connection's owner: admitted to the tenant, then refused by the host's owner check.
    const notOwner = await pressCheck(await throughMiddleware(token, TENANT_A), 'u_chain_owner')
    expect([notOwner.status, notOwner.code]).toEqual([400, 'CONNECTION_CANONICAL_UNAVAILABLE'])
    expect(notOwner.calls.reads).toBe(0)
  })

  it('a membership row added after sign-in: the old token has no claim until a fresh sign-in', async () => {
    const before = await signIn('chainnone')
    expect(realPayloadTenant(before)).toBeNull()
    memberships.push({ userId: 'u_chain_none', orgId: TENANT_A, active: true })
    const stale = await pressCheck(await throughMiddleware(before), 'u_chain_none')
    expect([stale.status, stale.code]).toEqual([403, 'OPERATOR_SCOPE_TENANT_REQUIRED'])
    const fresh = await signIn('chainnone')
    expect(realPayloadTenant(fresh)).toBe(TENANT_A)
    const answered = await pressCheck(await throughMiddleware(fresh), 'u_chain_none')
    expect(answered.status, String(answered.code)).toBe(200)

    // …and a membership REMOVED after sign-in takes the claim away on the very next request.
    memberships = memberships.filter((row) => row.userId !== 'u_chain_none')
    const revoked = await throughMiddleware(fresh, TENANT_A)
    expect(revoked.authenticatedTenantId).toBeUndefined()
    const refused = await pressCheck(revoked, 'u_chain_none')
    expect([refused.status, refused.code]).toEqual([403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED'])
  })

  function realPayloadTenant(token: string): string | null {
    const [, payload] = token.split('.')
    const decoded = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as { tenantId?: unknown }
    return typeof decoded.tenantId === 'string' ? decoded.tenantId : null
  }
})

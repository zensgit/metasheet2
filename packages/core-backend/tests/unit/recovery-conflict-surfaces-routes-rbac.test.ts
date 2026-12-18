/**
 * O2-S2 — per-surface discriminating tests, HTTP layer (RBAC-family routers).
 *
 * For each route surface: inject the marker 40001 at the db seam → EXACT uniform
 * retryable 409 body; inject a non-40001 error → the route's ORIGINAL error semantics,
 * asserted positively (exact status/body, or the same error object rejecting for the
 * routers that had no catch before this slice).
 *
 * Surfaces covered here:
 *   - routes/roles.ts                  (POST /api/roles, DELETE /api/roles/:id — ordinary and
 *                                       namespace-admin / admin-equivalent role)
 *   - routes/spreadsheet-permissions.ts (grant / revoke)
 *   - routes/permissions.ts            (POST /api/permissions/grant)
 *   - routes/attendance-admin.ts       (POST .../users/:userId/roles/assign,
 *                                       POST .../users/batch/roles/assign)
 */

import type { Request, Response, Router } from 'express'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { answeringUserAccessDeclaration } from '../helpers/user-access-declaration'
import { mintAuthorizationInputBrand } from '../../src/rbac/authorization-input-brand'

const pgMocks = vi.hoisted(() => ({
  query: vi.fn(),
  transaction: vi.fn(),
  poolQuery: vi.fn(),
  attendanceRoot: false,
  attendanceCommitted: false,
}))

const rbacServiceMocks = vi.hoisted(() => ({
  isAdmin: vi.fn(),
  listUserPermissions: vi.fn(),
  invalidateUserPerms: vi.fn(),
  userHasPermission: vi.fn(),
}))

const exceptionTransaction = vi.hoisted(() => ({ run: vi.fn() }))

const auditMocks = vi.hoisted(() => ({
  auditLog: vi.fn(),
}))

// #5829 — routes/spreadsheet-permissions.ts now runs a sheet AUTHORITY + LIVENESS gate before it
// touches the grant table, and that gate is FAIL-CLOSED: an unstubbed capability lookup answers 403
// and this file's subject (the 40001 → uniform 409 mapping at the db seam) would never be reached.
// Stubbing only `resolveSheetCapabilities` keeps the gate's own behaviour out of scope here — it is
// proven in tests/unit/spreadsheet-permissions-authority-liveness.test.ts — while letting these legs
// reach the transaction they are about. Everything else in permission-service stays real.
const permissionServiceMocks = vi.hoisted(() => ({
  resolveSheetCapabilities: vi.fn(),
}))

vi.mock('../../src/db/pg', () => ({
  query: pgMocks.query,
  transaction: pgMocks.transaction,
  pool: { query: pgMocks.poolQuery },
}))

vi.mock('../../src/integration/db/connection-pool', () => ({
  poolManager: { get: () => ({
    transaction: async (work: (client: { query: typeof pgMocks.poolQuery }) => Promise<unknown>) => pgMocks.attendanceRoot ? pgMocks.transaction(work) : work({
      query: vi.fn(async (sql: string, params?: unknown[]) => {
        if (/FROM users/.test(sql)) return { rows: [{
          id: params?.[0], role: 'user', is_active: true, activation_status: 'activated',
          deleted_at: null, purged_at: null,
        }] }
        if (/FROM user_roles/.test(sql)) return { rows: [{ role_id: 'admin' }] }
        if (/current_setting|set_config|pg_advisory|SET TRANSACTION/.test(sql)) return { rows: [] }
        return pgMocks.poolQuery(sql, params)
      }),
    }),
  }) },
}))

vi.mock('../../src/rbac/service', () => ({
  isAdmin: rbacServiceMocks.isAdmin,
  listUserPermissions: rbacServiceMocks.listUserPermissions,
  invalidateUserPerms: rbacServiceMocks.invalidateUserPerms,
  userHasPermission: rbacServiceMocks.userHasPermission,
}))

// Keep the actual compatibility adapter and writeAuthorizationException; only replace its
// transaction carrier so the real INSERT/DELETE callback reaches the injected database fault.
vi.mock('../../src/rbac/authorization-input-lock', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/rbac/authorization-input-lock')>()
  return {
    ...actual,
    withAuthorizationInputTransaction: (plan: { intent: string }, work: unknown, ...rest: unknown[]) =>
      plan.intent === 'GRANT_DIRECT' || plan.intent === 'REVOKE_DIRECT'
        ? exceptionTransaction.run(plan, work)
        : (actual.withAuthorizationInputTransaction as (...args: unknown[]) => unknown)(plan, work, ...rest),
  }
})

vi.mock('../../src/audit/audit', () => ({
  auditLog: auditMocks.auditLog,
}))

vi.mock('../../src/multitable/permission-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/multitable/permission-service')>()),
  resolveSheetCapabilities: permissionServiceMocks.resolveSheetCapabilities,
}))

// attendance-admin's module graph (not exercised here) — same seams as the
// w4c4 route suite.
vi.mock('../../src/routes/admin-users', () => ({
  ensurePlatformAdmin: vi.fn(async () => 'admin-1'),
}))
vi.mock('../../src/services/AttendanceScheduler', () => ({
  getSharedAttendanceScheduler: vi.fn(() => null),
}))
vi.mock('../../src/services/AttendanceNotificationRedelivery', () => ({
  redeliverFailedAttendanceNotification: vi.fn(),
}))

import {
  RECOVERY_CONFLICT_HTTP_CODE,
  RECOVERY_CONFLICT_HTTP_MESSAGE,
} from '../../src/db/recovery-conflict'
import { RECOVERY_AUTHORITY_BUSY_MARKER } from '../../src/multitable/recovery-authorization-stability'
import { rolesRouter } from '../../src/routes/roles'
import { spreadsheetPermissionsRouter } from '../../src/routes/spreadsheet-permissions'
import { permissionsRouter } from '../../src/routes/permissions'
import { attendanceAdminRouter } from '../../src/routes/attendance-admin'
import { censusFile } from './lib/recovery-census-recorder'

// O2-A1/P3-1 RUNTIME leg linkage: each recovery-census leg below records its
// site as its LAST statement, and the file-level afterAll installed here asserts the
// EXECUTED set equals this file's registered set exactly. A skipped/focused-out/deleted
// leg therefore reds this file instead of silently leaving a dead call site green.
const census = censusFile('recovery-conflict-surfaces-routes-rbac.test.ts')

const UNIFORM_409_BODY = {
  ok: false,
  error: {
    code: RECOVERY_CONFLICT_HTTP_CODE,
    message: RECOVERY_CONFLICT_HTTP_MESSAGE,
    details: { retryable: true },
  },
}
const AUTHORIZATION_INPUT_BUSY_BODY = {
  ok: false,
  error: {
    code: 'AUTHORIZATION_INPUT_BUSY',
    message: 'Authorization inputs are busy; retry this change.',
    details: { retryable: true },
  },
}

function markerError(): Error & { code: string } {
  return Object.assign(new Error(RECOVERY_AUTHORITY_BUSY_MARKER), { code: '40001' })
}

function otherDbError(): Error & { code: string } {
  return Object.assign(new Error('deadlock detected'), { code: '40P01' })
}

function mockResponse() {
  const res = {
    statusCode: 200,
    body: undefined as unknown,
    status(code: number) {
      this.statusCode = code
      return this
    },
    json(payload: unknown) {
      this.body = payload
      return this
    },
  }
  return res as Response & { statusCode: number; body: unknown }
}

/** Invoke the route's FINAL handler directly (guards are not under test here). */
function invokeHandler(
  router: Router,
  method: 'post' | 'put' | 'delete',
  path: string,
  req: Partial<Request>,
  res: Response,
): Promise<unknown> {
  const layer = (router as unknown as {
    stack: Array<{
      route?: {
        path: string
        methods: Record<string, boolean>
        stack: Array<{ handle: (req: Request, res: Response, next: (err?: unknown) => void) => unknown }>
      }
    }>
  }).stack.find((entry) => entry.route?.path === path && entry.route?.methods?.[method])
  if (!layer?.route) throw new Error(`Route ${method.toUpperCase()} ${path} not found`)
  const handler = layer.route.stack[layer.route.stack.length - 1].handle
  const fullReq = {
    method: method.toUpperCase(),
    headers: {},
    query: {},
    params: {},
    body: {},
    user: { id: 'admin-1' },
    ...req,
  } as unknown as Request
  return Promise.resolve(handler(fullReq, res, (err?: unknown) => {
    if (err) throw err
  }))
}

beforeEach(() => {
  exceptionTransaction.run.mockReset()
  pgMocks.attendanceRoot = false
  pgMocks.attendanceCommitted = false
  pgMocks.query.mockReset()
  pgMocks.transaction.mockReset()
  pgMocks.poolQuery.mockReset()
  rbacServiceMocks.isAdmin.mockReset()
  rbacServiceMocks.listUserPermissions.mockReset()
  rbacServiceMocks.invalidateUserPerms.mockReset()
  auditMocks.auditLog.mockReset()
  auditMocks.auditLog.mockResolvedValue(undefined)
  // #5829 gate satisfied by default: a sheet-access manager acting on a LIVE sheet. Any leg that
  // wanted a refusal instead would have to say so — and none here does; refusals are that spec's job.
  permissionServiceMocks.resolveSheetCapabilities.mockReset()
  permissionServiceMocks.resolveSheetCapabilities.mockResolvedValue({
    capabilities: { canManageSheetAccess: true },
    sheetLiveness: 'live',
  })
})

/**
 * One scripted DELETE /api/roles/:id transaction: the role row exists with `codes` and `members`,
 * every statement is recorded, and `failOn` may throw at a chosen statement (statements are
 * matched on their whitespace-collapsed text).
 */
function scriptRoleDeleteTransaction(options: {
  liveRoleEditor?: boolean
  codes: string[]
  members: string[]
  failOn: (sql: string) => Error | null
}): string[] {
  const seen: string[] = []
  const run = async (rawSql: string, params: unknown[] = []) => {
    const sql = rawSql.replace(/\s+/g, ' ').trim()
    seen.push(sql)
    const injected = options.failOn(sql)
    if (injected) throw injected
    if (/^SELECT id, name FROM roles WHERE id=/.test(sql)) return { rows: [{ id: params[0], name: 'Role' }] }
    if (/^SELECT permission_code FROM role_permissions/.test(sql)) return { rows: options.codes.map((permission_code) => ({ permission_code })) }
    if (/^SELECT user_id FROM user_roles WHERE role_id=/.test(sql)) return { rows: options.members.map((user_id) => ({ user_id })) }
    if (sql.includes('FROM users WHERE id = $1::text FOR UPDATE')) {
      return { rows: [{ id: params[0], role: 'user', is_active: true, activation_status: 'activated' }] }
    }
    if (sql === "SELECT role_id FROM user_roles WHERE user_id = $1 AND role_id = 'admin' FOR SHARE") {
      return { rows: options.liveRoleEditor && params[0] === 'admin-1' ? [{ role_id: 'admin' }] : [] }
    }
    if (/^DELETE FROM user_roles/.test(sql)) return { rows: options.members.map((user_id) => ({ user_id })), rowCount: options.members.length }
    return { rows: [], rowCount: 0 }
  }
  // The delete is planned on the pool before its transaction: the same role and operator, read
  // without being recorded and without the injected failure.
  pgMocks.poolQuery.mockImplementation(async (rawSql: string) => {
    const sql = String(rawSql).replace(/\s+/g, ' ').trim()
    if (/^SELECT permission_code FROM role_permissions/.test(sql)) return { rows: options.codes.map((permission_code) => ({ permission_code })) }
    if (/^SELECT user_id FROM user_roles WHERE role_id=/.test(sql)) return { rows: options.members.map((user_id) => ({ user_id })) }
    // The authority of a protected role delete, read without a lock before the delete is planned.
    if (/^SELECT activation_status, COALESCE\(is_active, TRUE\) AS is_active,/.test(sql)) {
      return { rows: [{ activation_status: 'activated', is_active: true, deleted_at: null, purged_at: null }] }
    }
    if (sql === "SELECT role_id FROM user_roles WHERE user_id = $1 AND role_id = 'admin'") {
      return { rows: options.liveRoleEditor ? [{ role_id: 'admin' }] : [] }
    }
    return { rows: [], rowCount: 0 }
  })
  pgMocks.transaction.mockImplementationOnce(async (handler: (client: { query: typeof run }) => unknown) => handler({ query: answeringUserAccessDeclaration(run) }))
  return seen
}

describe('routes/roles.ts', () => {
  it('[recovery-census:roles:create] POST /api/roles: marker 40001 on the write → exact uniform retryable 409', async () => {
    // The role row and its grants now share ONE transaction (so a refused or failed grant
    // cannot leave a half-created role behind), so the marker surfaces out of
    // `transaction()` rather than out of a bare `pool.query`.
    pgMocks.transaction.mockRejectedValueOnce(markerError())
    const res = mockResponse()
    await invokeHandler(rolesRouter(), 'post', '/api/roles', {
      body: { id: 'role-1', name: 'Role', permissions: ['p:read'] },
    }, res)
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual(UNIFORM_409_BODY)
    census.record('roles:create')
  })

  it('POST /api/roles: non-40001 error → an ANSWER (500), not the old unhandled rejection', async () => {
    // This router has no async error wrapper, so the previous rethrow reached nobody: the
    // caller got no response at all and hung until its own timeout. Values-free body.
    const original = otherDbError()
    pgMocks.transaction.mockRejectedValueOnce(original)
    const res = mockResponse()
    await invokeHandler(rolesRouter(), 'post', '/api/roles', {
      body: { id: 'role-1', name: 'Role', permissions: ['p:read'] },
    }, res)
    expect(res.statusCode).toBe(500)
    expect(res.body).toEqual({ ok: false, error: { code: 'ROLE_WRITE_FAILED', message: 'Role write failed' } })
  })

  it('[recovery-census:roles:delete] ordinary role cleanup: marker at either child write or parent DELETE → exact uniform retryable 409', async () => {
    for (const table of ['user_roles', 'role_permissions', 'roles']) {
      const seen = scriptRoleDeleteTransaction({
        codes: ['p:read'],
        members: ['user-a'],
        failOn: (sql) => sql.startsWith(`DELETE FROM ${table} `) ? markerError() : null,
      })
      const res = mockResponse()
      await invokeHandler(rolesRouter(), 'delete', '/api/roles/:id', {
        params: { id: 'role-1' },
      }, res)
      expect(res.statusCode).toBe(409)
      expect(res.body).toEqual(UNIFORM_409_BODY)
      expect(seen.at(-1)).toMatch(new RegExp(`^DELETE FROM ${table} `))
    }
    census.record('roles:delete')
  })

  it('[recovery-census:roles:update] PUT /api/roles/:id: marker 40001 on the write → exact uniform retryable 409', async () => {
    // Lookup, rename and permission replacement all run inside ONE transaction (the row
    // lock is only a lock if the read that takes it is inside it), so the marker surfaces
    // out of `transaction()` rather than out of a bare `pool.query`.
    pgMocks.transaction.mockRejectedValueOnce(markerError())
    const res = mockResponse()
    await invokeHandler(rolesRouter(), 'put', '/api/roles/:id', {
      params: { id: 'role-1' },
      body: { name: 'Renamed', permissions: ['p:read'] },
    }, res)
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual(UNIFORM_409_BODY)
    census.record('roles:update')
  })

  it('PUT /api/roles/:id: non-40001 error → an ANSWER (500), not the old unhandled rejection', async () => {
    // Before: the rejection escaped an async handler with no error wrapper and the caller
    // saw NO response at all. The 4xx classifier above is worthless if every other cause —
    // a concurrent role delete, a dropped connection — still hangs the request.
    const original = otherDbError()
    pgMocks.transaction.mockRejectedValueOnce(original)
    const res = mockResponse()
    await invokeHandler(rolesRouter(), 'put', '/api/roles/:id', {
      params: { id: 'role-1' },
      body: { name: 'Renamed' },
    }, res)
    expect(res.statusCode).toBe(500)
    expect(res.body).toEqual({ ok: false, error: { code: 'ROLE_WRITE_FAILED', message: 'Role write failed' } })
  })

  it('[recovery-census:roles:delete-admin-role] DELETE of a namespace main-admin role: marker 40001 on the membership removal (user_roles) → exact uniform retryable 409', async () => {
    // A platform admin deleting `<ns>_admin` also removes the role's user_roles rows through the
    // role-assignment boundary, in the same transaction. user_roles carries
    // trg_user_roles_recovery_authority_lock, so a held user lease surfaces the marker there.
    const seen = scriptRoleDeleteTransaction({
      liveRoleEditor: true,
      codes: [],
      members: ['user-a'],
      failOn: (sql) => (/^DELETE FROM user_roles/.test(sql) ? markerError() : null),
    })
    const res = mockResponse()
    await invokeHandler(rolesRouter(), 'delete', '/api/roles/:id', {
      params: { id: 'crm_admin' },
    }, res)
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual(UNIFORM_409_BODY)
    // The marker came from the membership removal, before the role row was touched.
    expect(seen.some((sql) => /^DELETE FROM user_roles/.test(sql))).toBe(true)
    expect(seen.some((sql) => /^DELETE FROM roles/.test(sql))).toBe(false)
    census.record('roles:delete-admin-role')
  })

  it('DELETE of a namespace main-admin role: non-40001 error on the membership removal → values-free 500, not a hang', async () => {
    scriptRoleDeleteTransaction({
      liveRoleEditor: true,
      codes: [],
      members: ['user-a'],
      failOn: (sql) => (/^DELETE FROM user_roles/.test(sql) ? otherDbError() : null),
    })
    const res = mockResponse()
    await invokeHandler(rolesRouter(), 'delete', '/api/roles/:id', {
      params: { id: 'crm_admin' },
    }, res)
    expect(res.statusCode).toBe(500)
    expect(res.body).toEqual({ ok: false, error: { code: 'ROLE_WRITE_FAILED', message: 'Role write failed' } })
  })
})

describe('routes/spreadsheet-permissions.ts', () => {
  it('[recovery-census:spreadsheet-permissions:grant] grant: marker 40001 inside the locked transaction → exact uniform retryable 409', async () => {
    pgMocks.transaction.mockRejectedValue(markerError())
    const res = mockResponse()
    await invokeHandler(
      spreadsheetPermissionsRouter(),
      'post',
      '/api/spreadsheets/:id/permissions/grant',
      { params: { id: 'sheet-1' }, body: { userId: 'user-1', permission: 'read' } },
      res,
    )
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual(UNIFORM_409_BODY)
    census.record('spreadsheet-permissions:grant')
  })

  it('grant: non-40001 error → the SAME rejection as before (no catch existed)', async () => {
    const original = otherDbError()
    pgMocks.transaction.mockRejectedValue(original)
    const res = mockResponse()
    await expect(invokeHandler(
      spreadsheetPermissionsRouter(),
      'post',
      '/api/spreadsheets/:id/permissions/grant',
      { params: { id: 'sheet-1' }, body: { userId: 'user-1', permission: 'read' } },
      res,
    )).rejects.toBe(original)
    expect(res.body).toBeUndefined()
  })

  it('[recovery-census:spreadsheet-permissions:revoke] revoke: marker 40001 inside the locked transaction → exact uniform retryable 409', async () => {
    pgMocks.transaction.mockRejectedValue(markerError())
    const res = mockResponse()
    await invokeHandler(
      spreadsheetPermissionsRouter(),
      'post',
      '/api/spreadsheets/:id/permissions/revoke',
      { params: { id: 'sheet-1' }, body: { userId: 'user-1', permission: 'read' } },
      res,
    )
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual(UNIFORM_409_BODY)
    census.record('spreadsheet-permissions:revoke')
  })
})

describe('routes/permissions.ts', () => {
  function injectWriteFailure(error: Error, revoke = false) {
    const seen: string[] = []
    exceptionTransaction.run.mockImplementationOnce(async (plan, work) => {
      const actor = { id: 'admin-1', isActive: true, activationStatus: 'activated', deletedAt: null, purgedAt: null }
      const target = { id: 'user-1', isActive: true, activationStatus: 'activated', deletedAt: null, purgedAt: null }
      const query = async (raw: string, params: unknown[] = []) => {
        const sql = raw.replace(/\s+/g, ' ').trim()
        seen.push(sql)
        if (sql.includes('set_config') || sql.includes('current_setting')) return { rows: [] }
        if (sql.startsWith('SELECT role_id')) return { rows: [{ role_id: 'admin' }] }
        if (sql.startsWith('SELECT permission_code FROM user_permissions')) return { rows: revoke ? [{ permission_code: 'perm:x' }] : [] }
        if (sql.startsWith('SELECT code FROM permissions')) return { rows: (params[0] as string[]).map(code => ({ code })).sort((a, b) => a.code.localeCompare(b.code)) }
        if (/^(INSERT INTO|DELETE FROM) user_permissions/.test(sql)) throw error
        throw new Error(`unexpected query: ${sql}`)
      }
      const locked = new Map([['admin-1', actor], ['user-1', target]])
      const tx = { plan, world:'shared', query, locked, roleRows:new Map(), born:new Set(),
        requireWriteTargets: (ids: readonly string[]) => { if (ids.some(id => !(plan.userIds ?? []).includes(id) || !(plan.admissionUserIds ?? []).includes(id))) throw new Error('not a write target') },
        witnessed:{ userIds:new Set(locked.keys()), admissionUserIds:new Set(locked.keys()) } }
      const handle = mintAuthorizationInputBrand(tx, [tx])
      try { return await work(tx) } finally { handle.close() }
    })
    return seen
  }

  async function assertMarker(path: string, body: Record<string, string>, verb: 'INSERT' | 'DELETE') {
    const seen = injectWriteFailure(markerError(), verb === 'DELETE')
    const res = mockResponse()
    await invokeHandler(permissionsRouter(), 'post', path, { body }, res)
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual(UNIFORM_409_BODY)
    expect(seen.some(sql => sql.startsWith(`${verb} ${verb === 'INSERT' ? 'INTO ' : 'FROM '}user_permissions`))).toBe(true)
  }

  it('[recovery-census:permissions:grant] real exception writer INSERT marker → exact uniform retryable 409', async () => {
    await assertMarker('/api/permissions/grant', { userId: 'user-1', permission: 'perm:x' }, 'INSERT')
    census.record('permissions:grant')
  })
  it('[recovery-census:permissions:revoke] real exception writer DELETE marker → exact uniform retryable 409', async () => {
    await assertMarker('/api/permissions/revoke', { userId: 'user-1', permission: 'perm:x' }, 'DELETE')
    census.record('permissions:revoke')
  })
  it('[recovery-census:permissions:template-apply] real exception writer INSERT marker → exact uniform retryable 409', async () => {
    await assertMarker('/api/admin/permission-templates/apply', { userId: 'user-1', templateId: 'attendance-employee' }, 'INSERT')
    census.record('permissions:template-apply')
  })

  for (const [id, path, body, verb] of [
    ['permissions:grant', '/api/permissions/grant', { userId: 'user-1', permission: 'perm:x' }, 'INSERT'],
    ['permissions:revoke', '/api/permissions/revoke', { userId: 'user-1', permission: 'perm:x' }, 'DELETE'],
    ['permissions:template-apply', '/api/admin/permission-templates/apply', { userId: 'user-1', templateId: 'attendance-employee' }, 'INSERT'],
  ] as const) {
    it(`${id}: real exception writer non-marker database error → 500`, async () => {
      const seen = injectWriteFailure(otherDbError(), verb === 'DELETE')
      const res = mockResponse()
      await invokeHandler(permissionsRouter(), 'post', path, { body }, res)
      expect(res.statusCode).toBe(500)
      expect(res.body).toEqual({ error: id === 'permissions:grant' ? 'Failed to grant permission' : id === 'permissions:revoke' ? 'Failed to revoke permission' : 'Failed to apply permission template' })
      expect(seen.some(sql => sql.startsWith(`${verb} ${verb === 'INSERT' ? 'INTO ' : 'FROM '}user_permissions`))).toBe(true)
    })
  }
})

// Request bodies here name a role TEMPLATE rather than a raw role id. These cases assert
// recovery-conflict classification (marker 40001 → uniform retryable 409; everything else
// keeps its original 500) — the body is only ever the shortest one that gets past the
// ROLE_REQUIRED 400, and was never an assertion that a raw role id is a supported request
// contract. Now that this router constrains role ids to its own scope, a template is the
// shortest such body. Every assertion below is unchanged, and the [recovery-census:…]
// titles are byte-identical so the recorded census set is untouched.
describe('routes/attendance-admin.ts', () => {
  beforeEach(() => {
    pgMocks.attendanceRoot = true
    pgMocks.transaction.mockImplementation(async (handler) => {
      const result = await handler({ query: pgMocks.query })
      pgMocks.attendanceCommitted = true
      return result
    })
  })

  function attendanceAuthorityRow(sql: string, params?: unknown[]): { rows: unknown[]; rowCount: number } | null {
  if (/FOR UPDATE/.test(sql) && /FROM users/.test(sql)) {
    const id = String(params?.[0] ?? '')
    return {
      rows: [{
        id,
        email: 'u@example.com',
        name: 'U',
        employeeNo: null,
        department: null,
        role: id === 'admin-1' ? 'admin' : 'user',
        is_active: true,
        activation_status: 'activated',
        is_admin: id === 'admin-1',
        access_generation: 0,
        deleted_at: null,
        purged_at: null,
        last_login_at: null,
        created_at: 'now',
      }],
      rowCount: 1,
    }
  }
  if (/SELECT role_id/.test(sql) && /FROM user_roles/.test(sql)) {
    const id = String(params?.[0] ?? '')
    return id === 'admin-1'
      ? { rows: [{ role_id: 'admin' }], rowCount: 1 }
      : { rows: [], rowCount: 0 }
  }
  return null
}

function installUserRolesRejection(error: unknown): void {
    pgMocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (/(?:INSERT INTO|DELETE FROM) user_roles/.test(sql)) throw error
      const authority = attendanceAuthorityRow(sql, params)
      if (authority) return authority
      if (/FROM users/.test(sql)) {
        return {
          rows: [{
            id: 'user-1', email: 'u@example.com', name: 'U', employeeNo: null,
            department: null, role: 'user', is_active: true, is_admin: false,
            last_login_at: null, created_at: 'now',
          }],
        }
      }
      return { rows: [], rowCount: 0 }
    })
  }

  it('[recovery-census:attendance-admin:assign] single role assign: marker 40001 on the user_roles INSERT → exact uniform retryable 409', async () => {
    installUserRolesRejection(markerError())
    rbacServiceMocks.listUserPermissions.mockResolvedValue([])
    rbacServiceMocks.isAdmin.mockResolvedValue(false)
    const res = mockResponse()
    await invokeHandler(
      attendanceAdminRouter(),
      'post',
      '/api/attendance-admin/users/:userId/roles/assign',
      {
        params: { userId: 'user-1' },
        query: { scope: 'global' },
        body: { template: 'employee' },
        user: { id: 'admin-1', role: 'admin' },
      },
      res,
    )
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual(UNIFORM_409_BODY)
    census.record('attendance-admin:assign')
  })

  it('single role assign: membership deadlock inherits the contract busy 409', async () => {
    installUserRolesRejection(otherDbError())
    const res = mockResponse()
    await invokeHandler(
      attendanceAdminRouter(),
      'post',
      '/api/attendance-admin/users/:userId/roles/assign',
      {
        params: { userId: 'user-1' },
        query: { scope: 'global' },
        body: { template: 'employee' },
        user: { id: 'admin-1', role: 'admin' },
      },
      res,
    )
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual(AUTHORIZATION_INPUT_BUSY_BODY)
    expect(pgMocks.transaction).toHaveBeenCalledTimes(1)
    expect(pgMocks.attendanceCommitted).toBe(false)
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('[recovery-census:attendance-admin:batch-assign] batch role assign: marker 40001 on the user_roles INSERT → exact uniform retryable 409', async () => {
    const batchUserId = '10000000-0000-4000-8000-000000000001'
    pgMocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (/INSERT INTO user_roles/.test(sql)) throw markerError()
      const authority = attendanceAuthorityRow(sql, params)
      if (authority) return authority
      if (/FROM users/.test(sql)) {
        return { rows: [{ id: batchUserId, email: 'u@example.com', name: 'U', is_active: true }] }
      }
      return { rows: [], rowCount: 0 }
    })
    const res = mockResponse()
    await invokeHandler(
      attendanceAdminRouter(),
      'post',
      '/api/attendance-admin/users/batch/roles/assign',
      {
        query: { scope: 'global' },
        body: { userIds: [batchUserId], template: 'employee' },
        user: { id: 'admin-1', role: 'admin' },
      },
      res,
    )
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual(UNIFORM_409_BODY)
    census.record('attendance-admin:batch-assign')
  })

  it('[recovery-census:attendance-admin:unassign] single role unassign: marker 40001 on the user_roles DELETE → exact uniform retryable 409', async () => {
    pgMocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (/DELETE FROM user_roles/.test(sql)) throw markerError()
      const authority = attendanceAuthorityRow(sql, params)
      if (authority) return authority
      if (/FROM users/.test(sql)) {
        return {
          rows: [{
            id: 'user-1', email: 'u@example.com', name: 'U', employeeNo: null,
            department: null, role: 'user', is_active: true, is_admin: false,
            last_login_at: null, created_at: 'now',
          }],
        }
      }
      return { rows: [], rowCount: 0 }
    })
    const res = mockResponse()
    await invokeHandler(
      attendanceAdminRouter(),
      'post',
      '/api/attendance-admin/users/:userId/roles/unassign',
      {
        params: { userId: 'user-1' },
        query: { scope: 'global' },
        body: { template: 'employee' },
        user: { id: 'admin-1', role: 'admin' },
      },
      res,
    )
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual(UNIFORM_409_BODY)
    census.record('attendance-admin:unassign')
  })

  it('single role unassign: membership deadlock inherits the contract busy 409', async () => {
    pgMocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (/DELETE FROM user_roles/.test(sql)) throw otherDbError()
      const authority = attendanceAuthorityRow(sql, params)
      if (authority) return authority
      if (/FROM users/.test(sql)) {
        return {
          rows: [{
            id: 'user-1', email: 'u@example.com', name: 'U', employeeNo: null,
            department: null, role: 'user', is_active: true, is_admin: false,
            last_login_at: null, created_at: 'now',
          }],
        }
      }
      return { rows: [], rowCount: 0 }
    })
    const res = mockResponse()
    await invokeHandler(
      attendanceAdminRouter(),
      'post',
      '/api/attendance-admin/users/:userId/roles/unassign',
      {
        params: { userId: 'user-1' },
        query: { scope: 'global' },
        body: { template: 'employee' },
        user: { id: 'admin-1', role: 'admin' },
      },
      res,
    )
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual(AUTHORIZATION_INPUT_BUSY_BODY)
    expect(pgMocks.transaction).toHaveBeenCalledTimes(1)
    expect(pgMocks.attendanceCommitted).toBe(false)
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
  })

  it('[recovery-census:attendance-admin:batch-unassign] batch role unassign: marker 40001 on the user_roles DELETE → exact uniform retryable 409', async () => {
    const batchUserId = '10000000-0000-4000-8000-000000000002'
    pgMocks.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (/DELETE FROM user_roles/.test(sql)) throw markerError()
      const authority = attendanceAuthorityRow(sql, params)
      if (authority) return authority
      if (/FROM users/.test(sql)) {
        return { rows: [{ id: batchUserId, email: 'u@example.com', name: 'U', is_active: true }] }
      }
      return { rows: [], rowCount: 0 }
    })
    const res = mockResponse()
    await invokeHandler(
      attendanceAdminRouter(),
      'post',
      '/api/attendance-admin/users/batch/roles/unassign',
      {
        query: { scope: 'global' },
        body: { userIds: [batchUserId], template: 'employee' },
        user: { id: 'admin-1', role: 'admin' },
      },
      res,
    )
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual(UNIFORM_409_BODY)
    census.record('attendance-admin:batch-unassign')
  })

  it.each(['assign', 'unassign'] as const)('single role %s keeps genuine non-busy failures as the original 500', async action => {
    installUserRolesRejection(Object.assign(new Error('synthetic non-busy failure'), { code: 'XX000' }))
    const res = mockResponse()
    await invokeHandler(attendanceAdminRouter(), 'post', `/api/attendance-admin/users/:userId/roles/${action}`, {
      params: { userId: 'user-1' }, query: { scope: 'global' }, body: { template: 'employee' },
      user: { id: 'admin-1', role: 'admin' },
    }, res)
    expect(res.statusCode).toBe(500)
    expect(res.body).toEqual({
      ok: false,
      error: { code: action === 'assign' ? 'ROLE_ASSIGN_FAILED' : 'ROLE_UNASSIGN_FAILED', message: 'synthetic non-busy failure', details: undefined },
    })
    expect(pgMocks.transaction).toHaveBeenCalledTimes(1)
    expect(pgMocks.attendanceCommitted).toBe(false)
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
    expect(rbacServiceMocks.listUserPermissions).not.toHaveBeenCalled()
  })

  it.each(['assign', 'unassign'] as const)('single role %s maps a non-marker serialization failure to busy, not recovery', async action => {
    installUserRolesRejection(Object.assign(new Error('synthetic serialization failure'), { code: '40001' }))
    const res = mockResponse()
    await invokeHandler(attendanceAdminRouter(), 'post', `/api/attendance-admin/users/:userId/roles/${action}`, {
      params: { userId: 'user-1' }, query: { scope: 'global' }, body: { template: 'employee' },
      user: { id: 'admin-1', role: 'admin' },
    }, res)
    expect(res.statusCode).toBe(409)
    expect(res.body).toEqual(AUTHORIZATION_INPUT_BUSY_BODY)
    expect(pgMocks.transaction).toHaveBeenCalledTimes(1)
    expect(pgMocks.attendanceCommitted).toBe(false)
    expect(auditMocks.auditLog).not.toHaveBeenCalled()
    expect(rbacServiceMocks.listUserPermissions).not.toHaveBeenCalled()
  })
})

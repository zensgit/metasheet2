import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { USER_ACCESS_LOCK_NAMESPACE } from '../../src/auth/user-access-lock'
import { expectedExclusiveDeclaration, isUserAccessDeclaration, lockWaitRanOut } from '../helpers/user-access-declaration'
import type { AuditLogOptions } from '../../src/audit/audit'
import { usePinnedServer } from '../utils/pinned-server'

const pg = vi.hoisted(() => ({ query: vi.fn() }))
const audit = vi.hoisted(() => ({ auditLog: vi.fn(async (_options: AuditLogOptions) => undefined) }))
const alias = vi.hoisted(() => ({ claimNonEmptyLoginAliasesOrThrow: vi.fn(async () => []) }))
const roles = vi.hoisted(() => ({
  assignUserRoles: vi.fn(async () => ({ rowCount: 1, affectedUserIds: [], delegatedAdminScopeCleanup: [] })),
  unassignUserRoles: vi.fn(async () => ({ rowCount: 1, affectedUserIds: [], delegatedAdminScopeCleanup: [] })),
}))
const sessions = vi.hoisted(() => ({ revokeUserSessions: vi.fn(async () => null) }))
const rbac = vi.hoisted(() => ({
  isAdmin: vi.fn(async () => false),
  invalidateUserPerms: vi.fn(),
}))
const authState = vi.hoisted(() => ({ id: 'admin-1', role: 'admin' }))
const birth = vi.hoisted(() => ({
  createAdminBatchUserCommand: vi.fn(async (_input: {
    actorId: string
    userId: string
    email: string
    name: string
    department: string | null
    passwordHash: string
    roleId: string | null
    orgId?: string
  }) => undefined),
}))

vi.mock('../../src/middleware/auth', () => ({
  authenticate: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.user = { id: authState.id, role: authState.role }
    next()
  },
}))
vi.mock('../../src/db/pg', () => ({
  query: pg.query,
  transaction: async (handler: (client: { query: typeof pg.query }) => Promise<unknown>) => handler({ query: pg.query }),
}))
vi.mock('../../src/audit/audit', () => ({ auditLog: audit.auditLog }))
vi.mock('../../src/auth/login-alias-service', () => ({
  claimNonEmptyLoginAliasesOrThrow: alias.claimNonEmptyLoginAliasesOrThrow,
}))
vi.mock('../../src/rbac/role-assignment', () => ({
  assignUserRoles: roles.assignUserRoles,
  unassignUserRoles: roles.unassignUserRoles,
}))
// Only the watermark write is replaced: how its outcome is answered is the code under test.
vi.mock('../../src/auth/session-revocation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/auth/session-revocation')>()),
  revokeUserSessions: sessions.revokeUserSessions,
}))
vi.mock('../../src/rbac/service', () => ({
  isAdmin: rbac.isAdmin,
  invalidateUserPerms: rbac.invalidateUserPerms,
}))
vi.mock('bcryptjs', () => ({
  hash: vi.fn(async () => 'hashed'),
}))
vi.mock('../../src/admin/admin-user-batch-birth-command', () => ({
  createAdminBatchUserCommand: (input: {
    actorId: string
    userId: string
    email: string
    name: string
    department: string | null
    passwordHash: string
    roleId: string | null
    orgId?: string
  }) => birth.createAdminBatchUserCommand(input),
}))

import { registerAdminUserBatchRoutes } from '../../src/routes/admin-user-batch'
import { deriveUserAccessLockKey } from '../../src/auth/user-access-lock'

function app() {
  const server = express()
  server.use(express.json())
  const router = express.Router()
  registerAdminUserBatchRoutes(router)
  server.use(router)
  return server
}

const pinned = usePinnedServer()

describe('admin user batch routes', () => {
  beforeEach(() => {
    pinned.setApp(app())
    authState.id = 'admin-1'
    authState.role = 'admin'
    pg.query.mockReset()
    audit.auditLog.mockReset()
    audit.auditLog.mockImplementation(async () => undefined)
    alias.claimNonEmptyLoginAliasesOrThrow.mockClear()
    roles.assignUserRoles.mockReset()
    roles.unassignUserRoles.mockReset()
    roles.assignUserRoles.mockResolvedValue({ rowCount: 1, affectedUserIds: [], delegatedAdminScopeCleanup: [] })
    roles.unassignUserRoles.mockResolvedValue({ rowCount: 1, affectedUserIds: [], delegatedAdminScopeCleanup: [] })
    // Reset, not only cleared: an outcome queued by one case and not consumed must not reach the next.
    sessions.revokeUserSessions.mockReset()
    sessions.revokeUserSessions.mockImplementation(async () => null)
    rbac.invalidateUserPerms.mockClear()
    birth.createAdminBatchUserCommand.mockReset()
    birth.createAdminBatchUserCommand.mockResolvedValue(undefined)
  })

  it('creates a valid row, skips a duplicate, and audits the batch without storing the password', async () => {
    pg.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM roles')) return { rows: [{ id: 'user' }] }
      if (sql.includes('FROM users WHERE lower(email)')) return { rows: [] }
      if (sql.includes('INSERT INTO users')) return { rows: [] }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/create')
      .send({
        items: [
          { email: 'new@example.com', name: '新同事', roleId: 'user', department: '计划部' },
          { email: 'bad', name: '坏' },
        ],
      })

    expect(response.status).toBe(200)
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.body.data.successCount).toBe(1)
    expect(response.body.data.failureCount).toBe(1)
    const failed = response.body.data.results.find((item: { ok: boolean }) => !item.ok)
    const created = response.body.data.results.find((item: { ok: boolean }) => item.ok)
    expect(failed.code).toBe('INVALID_EMAIL')
    expect(failed.temporaryPassword).toBeUndefined()
    expect(created.temporaryPassword).toMatch(/^Tmp-/)
    expect(birth.createAdminBatchUserCommand).toHaveBeenCalledTimes(1)
    const commandInput = birth.createAdminBatchUserCommand.mock.calls[0]?.[0]
    expect(commandInput).toMatchObject({
      actorId: 'admin-1',
      email: 'new@example.com',
      name: '新同事',
      department: '计划部',
      roleId: 'user',
      passwordHash: 'hashed',
    })
    expect(Object.keys(commandInput ?? {}).sort()).toEqual([
      'actorId', 'department', 'email', 'name', 'orgId', 'passwordHash', 'roleId', 'userId',
    ])
    // Compatibility mode gives the account no organization.
    expect(commandInput?.orgId).toBeUndefined()
    expect(commandInput?.userId).toBe(created.userId)
    expect(JSON.stringify(commandInput)).not.toContain('Tmp-')
    expect(pg.query.mock.calls.some((call) => String(call[0]).includes('INSERT INTO users'))).toBe(false)
    expect(pg.query.mock.calls.some((call) => String(call[0]).includes('user_namespace_admissions'))).toBe(false)
    expect(roles.assignUserRoles).not.toHaveBeenCalled()
    expect(rbac.invalidateUserPerms).toHaveBeenCalledWith(created.userId)
    const batchAudit = audit.auditLog.mock.calls.find((call) => call[0]?.resourceType === 'user-batch')
    expect(batchAudit?.[0]).toMatchObject({ action: 'create', resourceId: 'create' })
    expect(JSON.stringify(audit.auditLog.mock.calls)).not.toContain('Tmp-')
    expect(JSON.stringify(audit.auditLog.mock.calls)).not.toContain('hashed')
  })

  it('keeps an earlier created row when a later row fails and a following row succeeds', async () => {
    pg.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM roles')) return { rows: [{ id: 'user' }] }
      if (sql.includes('FROM users WHERE lower(email)')) return { rows: [] }
      return { rows: [] }
    })
    birth.createAdminBatchUserCommand.mockImplementation(async (input) => {
      if (input.email === 'middle@example.com') throw Object.assign(new Error('alias'), { code: 'ALIAS_CONFLICT' })
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/create')
      .send({
        items: [
          { email: 'bad', name: '坏行' },
          { email: 'first@example.com', name: '甲乙', roleId: 'user', department: '一车间' },
          { email: 'middle@example.com', name: '丙丁', roleId: 'user' },
          { email: 'later@example.com', name: '戊己', roleId: 'user' },
        ],
      })

    expect(response.status).toBe(200)
    expect(response.body.data.successCount).toBe(2)
    expect(response.body.data.failureCount).toBe(2)
    expect(response.body.data.results.map((item: { code: string | null }) => item.code)).toEqual([
      'INVALID_EMAIL', null, 'ALIAS_CONFLICT', null,
    ])
    const passwords = response.body.data.results.map((item: { temporaryPassword?: string }) => item.temporaryPassword)
    expect(passwords[0]).toBeUndefined()
    expect(passwords[1]).toMatch(/^Tmp-/)
    expect(passwords[2]).toBeUndefined()
    expect(passwords[3]).toMatch(/^Tmp-/)
    expect(birth.createAdminBatchUserCommand.mock.calls.map((call) => call[0].email)).toEqual([
      'first@example.com', 'middle@example.com', 'later@example.com',
    ])
    expect(rbac.invalidateUserPerms).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(audit.auditLog.mock.calls)).not.toContain('Tmp-')
  })

  it('stops later rows with FORBIDDEN after the actor is revoked and keeps the first row', async () => {
    pg.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM roles')) return { rows: [{ id: 'user' }] }
      if (sql.includes('FROM users WHERE lower(email)')) return { rows: [] }
      return { rows: [] }
    })
    let seen = 0
    birth.createAdminBatchUserCommand.mockImplementation(async () => {
      seen += 1
      if (seen > 1) throw Object.assign(new Error('Admin access required'), { code: 'FORBIDDEN' })
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/create')
      .send({
        items: [
          { email: 'first@example.com', name: '甲乙', roleId: 'user' },
          { email: 'second@example.com', name: '丙丁', roleId: 'user' },
        ],
      })

    expect(response.status).toBe(200)
    expect(response.body.data.results.map((item: { code: string | null; ok: boolean }) => [item.ok, item.code])).toEqual([
      [true, null],
      [false, 'FORBIDDEN'],
    ])
    expect(response.body.data.results[0].temporaryPassword).toMatch(/^Tmp-/)
    expect(response.body.data.results[1].temporaryPassword).toBeUndefined()
    expect(response.body.data.results[1].userId).toBeNull()
    expect(birth.createAdminBatchUserCommand).toHaveBeenCalledTimes(2)
    expect(birth.createAdminBatchUserCommand.mock.calls[0]?.[0].actorId).toBe('admin-1')
    expect(birth.createAdminBatchUserCommand.mock.calls[1]?.[0].actorId).toBe('admin-1')
    expect(rbac.invalidateUserPerms).toHaveBeenCalledTimes(1)
    expect(rbac.invalidateUserPerms).toHaveBeenCalledWith(response.body.data.results[0].userId)
  })

  it('passes no-role and admin role through as plain data and does not insert from the route', async () => {
    pg.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM roles')) return { rows: [{ id: 'admin' }] }
      if (sql.includes('FROM users WHERE lower(email)')) return { rows: [] }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/create')
      .send({
        items: [
          { email: 'plain@example.com', name: '甲乙', department: '装配' },
          { email: 'admin@example.com', name: '丙丁', roleId: 'admin' },
        ],
      })

    expect(response.status).toBe(200)
    expect(response.body.data.successCount).toBe(2)
    expect(birth.createAdminBatchUserCommand.mock.calls.map((call) => call[0].roleId)).toEqual([null, 'admin'])
    expect(birth.createAdminBatchUserCommand.mock.calls[0]?.[0]).toMatchObject({
      email: 'plain@example.com',
      name: '甲乙',
      department: '装配',
      passwordHash: 'hashed',
    })
    expect(roles.assignUserRoles).not.toHaveBeenCalled()
    expect(pg.query.mock.calls.some((call) => String(call[0]).includes('INSERT INTO'))).toBe(false)
  })

  it('reports a committed row as failed when the post-commit item audit throws and omits the password', async () => {
    pg.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM roles')) return { rows: [{ id: 'user' }] }
      if (sql.includes('FROM users WHERE lower(email)')) return { rows: [] }
      return { rows: [] }
    })
    audit.auditLog.mockImplementation(async (entry: { resourceType?: string }) => {
      if (entry?.resourceType === 'user') throw new Error('audit failed')
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/create')
      .send({ items: [{ email: 'new@example.com', name: '甲乙', roleId: 'user' }] })

    expect(response.status).toBe(200)
    expect(response.body.data.successCount).toBe(0)
    expect(response.body.data.failureCount).toBe(1)
    expect(response.body.data.results[0]).toMatchObject({
      ok: false,
      userId: null,
      code: 'CREATE_FAILED',
    })
    expect(response.body.data.results[0].temporaryPassword).toBeUndefined()
    expect(birth.createAdminBatchUserCommand).toHaveBeenCalledTimes(1)
    expect(rbac.invalidateUserPerms).toHaveBeenCalledTimes(1)
    expect(audit.auditLog.mock.calls.some((call) => call[0]?.resourceType === 'user-batch')).toBe(true)
    expect(JSON.stringify(response.body)).not.toContain('Tmp-')
  })

  it('omits the password and post-commit effects when the birth root does not commit', async () => {
    pg.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM roles')) return { rows: [{ id: 'user' }] }
      if (sql.includes('FROM users WHERE lower(email)')) return { rows: [] }
      return { rows: [] }
    })
    birth.createAdminBatchUserCommand.mockRejectedValue(Object.assign(new Error('commit failed'), { code: 'COMMIT_UNCONFIRMED' }))

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/create')
      .send({ items: [{ email: 'new@example.com', name: '甲乙', roleId: 'user' }] })

    expect(response.status).toBe(200)
    expect(response.body.data.results[0]).toMatchObject({
      ok: false,
      userId: null,
      code: 'COMMIT_UNCONFIRMED',
    })
    expect(response.body.data.results[0].temporaryPassword).toBeUndefined()
    expect(rbac.invalidateUserPerms).not.toHaveBeenCalled()
    expect(audit.auditLog.mock.calls.some((call) => call[0]?.resourceType === 'user')).toBe(false)
    expect(JSON.stringify(response.body)).not.toContain('Tmp-')
  })

  it('returns a dry-run diff and does not write', async () => {
    pg.query.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM users')) {
        return {
          rows: [{
            id: 'user-lin',
            email: 'linlan@example.com',
            name: '林岚',
            role: 'user',
            department: '装配车间',
            is_active: true,
          }],
        }
      }
      if (sql.includes('FROM roles')) return { rows: [{ id: 'user' }] }
      throw new Error(`unexpected sql ${sql}`)
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/update')
      .send({
        dryRun: true,
        items: [{ userId: 'user-lin', department: '质量部' }],
      })

    expect(response.status).toBe(200)
    expect(response.body.data.dryRun).toBe(true)
    expect(response.body.data.results[0].changes).toEqual([
      { field: 'department', before: '装配车间', after: '质量部' },
    ])
    expect(pg.query.mock.calls.some((call) => String(call[0]).includes('UPDATE users'))).toBe(false)
    expect(audit.auditLog).not.toHaveBeenCalled()
  })

  it('replaces a previous admin membership in the same transaction when the role changes', async () => {
    pg.query.mockImplementation(async (sql: string) => {
      const text = String(sql)
      if (text.includes('SELECT role_id FROM user_roles')) return { rows: [{ role_id: 'admin' }] }
      if (text.includes('FROM roles')) return { rows: [{ id: 'user' }] }
      if (text.includes('FROM users')) {
        return {
          rows: [{
            id: 'user-lin',
            email: 'linlan@example.com',
            name: '林岚',
            role: 'admin',
            department: null,
            is_active: true,
          }],
        }
      }
      if (text.includes('UPDATE users')) return { rows: [] }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/update')
      .send({ items: [{ userId: 'user-lin', roleId: 'user' }] })

    expect(response.status).toBe(200)
    expect(response.body.data.successCount).toBe(1)
    expect(roles.unassignUserRoles).toHaveBeenCalledWith(expect.objectContaining({
      userIds: ['user-lin'],
      roleId: 'admin',
      scope: { kind: 'platform-admin' },
    }))
    expect(roles.assignUserRoles).toHaveBeenCalledWith(expect.objectContaining({
      userIds: ['user-lin'],
      roleId: 'user',
      scope: { kind: 'platform-admin' },
    }))
    const unassignExecutor = roles.unassignUserRoles.mock.calls[0]?.[0].executor
    const assignExecutor = roles.assignUserRoles.mock.calls[0]?.[0].executor
    expect(unassignExecutor).toBe(assignExecutor)
    expect(roles.assignUserRoles.mock.invocationCallOrder[0]).toBeLessThan(
      roles.unassignUserRoles.mock.invocationCallOrder[0],
    )
    expect(pg.query.mock.calls.some((call) => String(call[0]).includes('is_admin'))).toBe(true)
    const sqls = pg.query.mock.calls.map((call) => String(call[0]))
    const lockAt = sqls.findIndex((sql) => sql.includes('FOR UPDATE'))
    const admissionLockAt = sqls.findIndex((sql) => sql.includes('pg_advisory_xact_lock') && !isUserAccessDeclaration(sql))
    const membershipAt = sqls.findIndex((sql) => sql.includes('SELECT role_id FROM user_roles'))
    expect(admissionLockAt).toBeGreaterThanOrEqual(0)
    expect(lockAt).toBeGreaterThan(admissionLockAt)
    expect(membershipAt).toBeGreaterThan(lockAt)
    // The updated user is declared before every lock of its transaction: the platform lease, the role row, the admission lock.
    const declaration = expectedExclusiveDeclaration(['user-lin'])
    const declaredAt = sqls.findIndex((sql) => isUserAccessDeclaration(sql))
    expect(pg.query.mock.calls.slice(declaredAt, declaredAt + declaration.length).map(([sql, params]) => ({ sql, params }))).toEqual(declaration)
    expect(sqls.filter((sql) => isUserAccessDeclaration(sql))).toHaveLength(declaration.length)
    expect(sqls.findIndex((sql) => /pg_advisory|FOR UPDATE|FOR SHARE/.test(sql))).toBe(declaredAt)
  })

  it('replaces leftover memberships when users.role already matches and records the unassign witness', async () => {
    const events: string[] = []
    roles.assignUserRoles.mockImplementation(async (options: { roleId: string }) => {
      events.push(`assign:${options.roleId}`)
      return { rowCount: 1, affectedUserIds: ['user-lin'], delegatedAdminScopeCleanup: [] }
    })
    roles.unassignUserRoles.mockImplementation(async (options: { roleId: string }) => {
      events.push(`unassign:${options.roleId}`)
      return { rowCount: 1, affectedUserIds: ['user-lin'], delegatedAdminScopeCleanup: [] }
    })
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const text = String(sql)
      if (text.includes('user_namespace_admissions')) {
        events.push(`witness:${String(params?.[2] ?? '')}:${String(params?.[1] ?? '')}`)
        return { rows: [] }
      }
      if (text.includes('SELECT role_id FROM user_roles')) {
        return { rows: [{ role_id: 'attendance_employee' }, { role_id: 'user' }] }
      }
      if (text.includes('FOR UPDATE') || text.includes('FROM users')) {
        return {
          rows: [{
            id: 'user-lin',
            email: 'linlan@example.com',
            name: '林岚',
            role: 'user',
            department: null,
            is_active: true,
            access_generation: 0,
          }],
        }
      }
      if (text.includes('FROM roles')) return { rows: [{ id: 'user' }] }
      if (text.includes('UPDATE users')) return { rows: [] }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/update')
      .send({ items: [{ userId: 'user-lin', roleId: 'user' }] })

    expect(response.status).toBe(200)
    expect(response.body.data.successCount).toBe(1)
    expect(events).toEqual([
      'assign:user',
      'unassign:attendance_employee',
      'witness:role_unassigned:attendance',
    ])
    expect(roles.assignUserRoles).toHaveBeenCalledWith(expect.objectContaining({
      userIds: ['user-lin'],
      roleId: 'user',
    }))
    expect(roles.unassignUserRoles).not.toHaveBeenCalledWith(expect.objectContaining({ roleId: 'user' }))
  })

  it('rejects self-disable before a combined profile update writes', async () => {
    pg.query.mockImplementation(async (sql: string) => {
      const text = String(sql)
      if (text.includes('FROM users')) {
        return {
          rows: [{
            id: 'admin-1',
            email: 'admin@example.com',
            name: '管理员',
            role: 'admin',
            department: '计划部',
            is_active: true,
          }],
        }
      }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/update')
      .send({ items: [{ userId: 'admin-1', department: 'must-not-save', isActive: false }] })

    expect(response.status).toBe(200)
    expect(response.body.data.results[0].code).toBe('SELF_DISABLE_FORBIDDEN')
    expect(pg.query.mock.calls.some((call) => String(call[0]).includes('UPDATE'))).toBe(false)
    expect(roles.assignUserRoles).not.toHaveBeenCalled()
    expect(roles.unassignUserRoles).not.toHaveBeenCalled()
  })

  it('refuses a non-admin', async () => {
    authState.id = 'user-2'
    authState.role = 'user'

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/disable')
      .send({ userIds: ['user-lin'], isActive: false })

    expect(response.status).toBe(403)
    expect(response.body.error.code).toBe('FORBIDDEN')
  })

  it.each([
    ['disable', '/api/admin/users/batch/disable', { userIds: ['user-lin'], isActive: false }],
    ['update', '/api/admin/users/batch/update', { items: [{ userId: 'user-lin', roleId: 'user' }] }],
  ] as const)('batch %s: an item whose wait for the account runs out is reported as busy and retryable, with nothing written', async (_what, route, body) => {
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const text = String(sql)
      if (text === 'SELECT pg_advisory_xact_lock($1::int4, $2::int4)' && params?.[0] === USER_ACCESS_LOCK_NAMESPACE) throw lockWaitRanOut()
      if (text.includes('FROM roles')) return { rows: [{ id: 'user' }] }
      if (text.includes('FROM users')) {
        return { rows: [{ id: 'user-lin', email: 'linlan@example.com', name: '林岚', role: 'admin', department: null, is_active: true, is_admin: true, activation_status: 'activated' }] }
      }
      return { rows: [] }
    })

    const response = await request(pinned.url()).post(route).send(body)

    expect(response.status).toBe(200)
    expect(response.body.data.successCount).toBe(0)
    expect(response.body.data.results).toHaveLength(1)
    expect(response.body.data.results[0]).toMatchObject({ ok: false, userId: 'user-lin', code: 'USER_ACCESS_BUSY', retryable: true })
    const sqls = pg.query.mock.calls.map((call) => String(call[0]))
    expect(sqls.filter((sql) => /^\s*(UPDATE|INSERT|DELETE)\b/i.test(sql))).toEqual([])
    expect(sqls.filter((sql) => /FOR UPDATE|FOR SHARE/.test(sql))).toEqual([])
    expect(sessions.revokeUserSessions).not.toHaveBeenCalled()
    expect(roles.assignUserRoles).not.toHaveBeenCalled()
  })

  it('disables selected users except the actor and revokes their sessions', async () => {
    pg.query.mockImplementation(async (sql: string) => {
      const text = String(sql)
      if (text.includes('access_generation =')) return { rows: [{ access_generation: 1 }] }
      if (text.includes('FROM users')) {
        return {
          rows: [
            { id: 'user-lin', email: 'linlan@example.com', name: '林岚', role: 'user', department: null, is_active: true },
            { id: 'admin-1', email: 'admin@example.com', name: '管理员', role: 'admin', department: null, is_active: true },
          ],
        }
      }
      if (text.includes('UPDATE users')) return { rows: [{ id: 'user-lin', email: 'linlan@example.com' }] }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/disable')
      .send({ userIds: ['user-lin', 'admin-1'], isActive: false })

    expect(response.status).toBe(200)
    expect(response.body.data.successCount).toBe(1)
    expect(response.body.data.results.map((item: { code: string | null }) => item.code)).toEqual([
      null,
      'SELF_DISABLE_FORBIDDEN',
    ])
    expect(sessions.revokeUserSessions).toHaveBeenCalledWith('user-lin', expect.objectContaining({ reason: 'user-disabled' }))
    expect(audit.auditLog.mock.calls.some((call) => call[0]?.resourceId === 'disable')).toBe(true)
    const sqls = pg.query.mock.calls.map((call) => String(call[0]))
    const lockAt = sqls.findIndex((sql) => sql.includes('FOR UPDATE'))
    const effectAt = sqls.findIndex((sql) => sql.includes('directory_deprovision_effects'))
    const eventAt = sqls.findIndex((sql) => sql.includes('directory_deprovision_events'))
    const generationAt = sqls.findIndex((sql) => sql.includes('access_generation ='))
    expect(lockAt).toBeGreaterThanOrEqual(0)
    expect(effectAt).toBeGreaterThan(lockAt)
    expect(eventAt).toBeGreaterThan(effectAt)
    expect(generationAt).toBeGreaterThan(eventAt)
    expect(pg.query.mock.calls.find((call) => String(call[0]).includes('directory_deprovision_events'))?.[1]).toEqual([
      'user-lin',
      'admin-1',
      'superseded by administrator user-status update',
    ])
    // The disabled user is declared before every lock of its transaction, the platform lease included.
    const declaration = expectedExclusiveDeclaration(['user-lin'])
    const declaredAt = pg.query.mock.calls.findIndex((call) => isUserAccessDeclaration(call[0]))
    expect(pg.query.mock.calls.slice(declaredAt, declaredAt + declaration.length).map(([sql, params]) => ({ sql, params }))).toEqual(declaration)
    expect(pg.query.mock.calls.filter((call) => isUserAccessDeclaration(call[0]))).toHaveLength(declaration.length)
    const firstLockAt = sqls.findIndex((sql) => /pg_advisory|FOR UPDATE|FOR SHARE/.test(sql))
    expect(firstLockAt).toBe(declaredAt)
  })

  describe('a disabled account whose session watermark is not written', () => {
    const FAILED = {
      ok: false,
      code: 'SESSION_REVOCATION_FAILED',
      message: '变更已生效，但已有会话未撤销，请重试',
      retryable: true,
      applied: { isActive: false },
    }
    function usersAre(isActive: boolean) {
      pg.query.mockImplementation(async (sql: string) => {
        const text = String(sql)
        if (text.includes('access_generation =')) return { rows: [{ access_generation: 1 }] }
        if (text.includes('FROM users')) return { rows: [{ id: 'user-lin', email: 'linlan@example.com', name: '林岚', role: 'user', department: null, is_active: isActive }] }
        if (text.includes('UPDATE users')) return { rows: [{ id: 'user-lin', email: 'linlan@example.com' }] }
        return { rows: [] }
      })
    }
    // The statement that disables the account.
    const wrote = () => pg.query.mock.calls.map((call) => String(call[0])).filter((sql) => /^\s*UPDATE users\s+SET is_active/.test(sql))
    const failureAudits = () => audit.auditLog.mock.calls.map((call) => call[0]).filter((entry) => entry?.meta?.sessionRevocationFailed === true)

    it('batch disable answers the item as not done, retryable, with what took effect, and does not count it', async () => {
      usersAre(true)
      sessions.revokeUserSessions.mockRejectedValueOnce(new Error('watermark unavailable'))

      const response = await request(pinned.url()).post('/api/admin/users/batch/disable').send({ userIds: ['user-lin'], isActive: false })

      expect(response.status).toBe(200)
      expect(response.body.data.results).toEqual([{ index: 0, email: 'linlan@example.com', userId: 'user-lin', ...FAILED }])
      expect(response.body.data.successCount).toBe(0)
      expect(wrote()).toHaveLength(1)
      expect(failureAudits()).toHaveLength(1)
      expect(failureAudits()[0]).toMatchObject({ resourceId: 'user-lin', meta: { after: { is_active: false } } })
    })

    it('batch update answers the item as not done and keeps the changes it committed in the answer', async () => {
      usersAre(true)
      sessions.revokeUserSessions.mockRejectedValueOnce(new Error('watermark unavailable'))

      const response = await request(pinned.url()).post('/api/admin/users/batch/update').send({ items: [{ userId: 'user-lin', isActive: false }] })

      expect(response.status).toBe(200)
      const changes = [{ field: 'isActive', before: 'true', after: 'false' }]
      expect(response.body.data.results).toEqual([{ index: 0, email: 'linlan@example.com', userId: 'user-lin', ...FAILED, changes }])
      expect(response.body.data.successCount).toBe(0)
      expect(wrote()).toHaveLength(1)
      expect(failureAudits()).toHaveLength(1)
      expect(failureAudits()[0]).toMatchObject({ resourceId: 'user-lin', meta: { changes } })
    })

    it.each([
      ['/api/admin/users/batch/disable', { userIds: ['user-lin'], isActive: false }],
      ['/api/admin/users/batch/update', { items: [{ userId: 'user-lin', isActive: false }] }],
    ] as const)('%s keeps the committed change but not an unconfirmed watermark', async (path, body) => {
      usersAre(true)
      sessions.revokeUserSessions.mockRejectedValueOnce(new UserAccessOutcomeUnknownError())

      const response = await request(pinned.url()).post(path).send(body)

      expect(response.status).toBe(200)
      expect(response.body.data).toMatchObject({ successCount: 0, failureCount: 1 })
      expect(response.body.data.results).toEqual([{
        index: 0, email: 'linlan@example.com', userId: 'user-lin', ok: false,
        code: 'USER_ACCESS_OUTCOME_UNKNOWN',
        message: 'The change may have taken effect; check the current state before trying again.',
        retryable: false,
        applied: { isActive: false },
        ...(path.endsWith('/update') ? { changes: [{ field: 'isActive', before: 'true', after: 'false' }] } : {}),
      }])
      expect(wrote()).toHaveLength(1)
      expect(failureAudits()).toHaveLength(0)
      expect(audit.auditLog.mock.calls.some(([entry]) => entry.meta?.sessionRevocationOutcomeUnknown === true)).toBe(true)
    })

    it('submitting the batch update item again writes the watermark of the already disabled account and changes nothing', async () => {
      usersAre(false)

      const response = await request(pinned.url()).post('/api/admin/users/batch/update').send({ items: [{ userId: 'user-lin', isActive: false }] })

      expect(response.status).toBe(200)
      expect(response.body.data.results).toEqual([{ index: 0, ok: true, email: 'linlan@example.com', userId: 'user-lin', code: 'UNCHANGED', message: '没有变化', changes: [] }])
      expect(sessions.revokeUserSessions.mock.calls).toEqual([['user-lin', { updatedBy: 'admin-1', reason: 'user-disabled', deadlineAt: expect.any(Number) }]])
      // Only the watermark: no user row is locked or written and no account key is taken by the item.
      const issued = pg.query.mock.calls.map((call) => String(call[0]))
      expect(issued.filter((sql) => /UPDATE|INSERT|DELETE|FOR UPDATE|FOR SHARE|pg_advisory/.test(sql))).toEqual([])
    })

    it('submitting it again is still not done while the watermark is not written', async () => {
      usersAre(false)
      sessions.revokeUserSessions.mockRejectedValueOnce(new Error('watermark unavailable'))

      const response = await request(pinned.url()).post('/api/admin/users/batch/update').send({ items: [{ userId: 'user-lin', isActive: false }] })

      expect(response.body.data.results).toEqual([{ index: 0, email: 'linlan@example.com', userId: 'user-lin', ...FAILED, changes: [] }])
      expect(response.body.data.successCount).toBe(0)
      expect(failureAudits()).toHaveLength(1)
    })

    it('a preview of that item is still answered as unchanged and writes no watermark', async () => {
      usersAre(false)

      const response = await request(pinned.url()).post('/api/admin/users/batch/update').send({ dryRun: true, items: [{ userId: 'user-lin', isActive: false }] })

      expect(response.status).toBe(200)
      expect(response.body.data.dryRun).toBe(true)
      expect(response.body.data.results).toEqual([{ index: 0, ok: true, email: 'linlan@example.com', userId: 'user-lin', code: 'UNCHANGED', message: '没有变化', changes: [] }])
      expect(sessions.revokeUserSessions).not.toHaveBeenCalled()
      expect(audit.auditLog).not.toHaveBeenCalled()
      // A preview of an item that does disable the account is a preview, with its change.
      usersAre(true)
      const disabling = await request(pinned.url()).post('/api/admin/users/batch/update').send({ dryRun: true, items: [{ userId: 'user-lin', isActive: false }] })
      expect(disabling.body.data.results).toEqual([expect.objectContaining({ code: 'DRY_RUN', changes: [{ field: 'isActive', before: 'true', after: 'false' }] })])
      expect(sessions.revokeUserSessions).not.toHaveBeenCalled()
    })

    it('an item that does not ask for a disabled account writes no watermark, changed or not', async () => {
      usersAre(false)

      const unchanged = await request(pinned.url()).post('/api/admin/users/batch/update').send({ items: [{ userId: 'user-lin', name: '林岚' }] })
      expect(unchanged.body.data.results[0]).toMatchObject({ ok: true, code: 'UNCHANGED' })
      const enabled = await request(pinned.url()).post('/api/admin/users/batch/update').send({ items: [{ userId: 'user-lin', isActive: true }] })
      expect(enabled.body.data.results[0]).toMatchObject({ ok: true, code: null })
      expect(sessions.revokeUserSessions).not.toHaveBeenCalled()
    })
  })

  it('locks and supersedes deprovision evidence when enabling a user', async () => {
    pg.query.mockImplementation(async (sql: string) => {
      const text = String(sql)
      if (text.includes('access_generation =')) return { rows: [{ access_generation: 2 }] }
      if (text.includes('FROM users')) {
        return {
          rows: [{
            id: 'user-lin',
            email: 'linlan@example.com',
            name: '林岚',
            role: 'user',
            department: null,
            is_active: false,
          }],
        }
      }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/disable')
      .send({ userIds: ['user-lin'], isActive: true })

    expect(response.status).toBe(200)
    expect(response.body.data.successCount).toBe(1)
    const sqls = pg.query.mock.calls.map((call) => String(call[0]))
    const lockAt = sqls.findIndex((sql) => sql.includes('FOR UPDATE'))
    const generationAt = sqls.findIndex((sql) => sql.includes('access_generation ='))
    expect(lockAt).toBeGreaterThanOrEqual(0)
    expect(generationAt).toBeGreaterThan(lockAt)
    expect(sessions.revokeUserSessions).not.toHaveBeenCalled()
  })

  it('moves a confirmed hard delete into the recycle bin without deleting the user row', async () => {
    pg.query.mockResolvedValue({
      rows: [{ id: 'user-lin', email: 'linlan@example.com', name: '林岚', role: 'user', department: null, is_active: true, access_generation: 1, c: 2, installed: false }],
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/delete')
      .send({ userIds: ['user-lin'], mode: 'hard', confirmText: '移入回收站' })

    expect(response.status).toBe(200)
    expect(response.body.data.mode).toBe('recycle')
    expect(response.body.data.successCount).toBe(1)
    expect(response.body.data.results[0].message).toBe('已移入回收站')
    const statements = pg.query.mock.calls.map((call) => String(call[0]))
    expect(statements.some((sql) => sql.includes('SET deleted_at'))).toBe(true)
    expect(statements.some((sql) => /DELETE\s+FROM\s+users/i.test(sql))).toBe(false)
    expect(sessions.revokeUserSessions).toHaveBeenCalledWith('user-lin', expect.objectContaining({ reason: 'user-recycled' }))
    expect(audit.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: 'delete',
      resourceType: 'user-batch',
      resourceId: 'recycle',
    }))
  })

  it('refuses to recycle the YiDa owner but allows disabling it and removing its admin role', async () => {
    const userId = 'synthetic-owner'
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('to_regclass')) return { rows: [{ installed: true, isolation: 'read committed' }] }
      if (sql.includes('FROM integration_yida_initialization_anchor')) return { rows: params?.[0] === userId ? [{}] : [] }
      if (sql.includes('COUNT(*)')) return { rows: [{ c: 2 }] }
      if (sql.includes('is_sign_in_admin')) return { rows: [{ is_sign_in_admin: true }] }
      if (sql.includes('FROM users')) return { rows: [{ id: userId, email: 'owner@example.test', role: 'admin', is_active: true, activation_status: 'activated' }] }
      if (sql.includes('FROM roles')) return { rows: [{ id: 'user' }] }
      if (sql.includes('SELECT role_id FROM user_roles')) return { rows: [{ role_id: 'admin' }] }
      if (sql.includes('SET access_generation')) return { rows: [{ access_generation: 1 }] }
      return { rows: [] }
    })
    const move = await request(pinned.url()).post('/api/admin/users/batch/delete')
      .send({ userIds: [userId], mode: 'hard', confirmText: '移入回收站' })
    expect(move.body.data.results).toMatchObject([{ ok: false, email: null, userId, code: 'YIDA_OWNER_PROTECTED' }])
    expect(pg.query.mock.calls.some(([sql]) => sql.includes('SET deleted_at'))).toBe(false)
    expect(sessions.revokeUserSessions).not.toHaveBeenCalled()

    const change = await request(pinned.url()).post('/api/admin/users/batch/update')
      .send({ items: [{ userId, roleId: 'user', isActive: false }] })
    expect(change.body.data.successCount).toBe(1)
    expect(roles.unassignUserRoles).toHaveBeenCalledWith(expect.objectContaining({ roleId: 'admin' }))
    expect(sessions.revokeUserSessions).toHaveBeenCalledWith(userId, expect.objectContaining({ reason: 'user-disabled' }))
  })

  it('a hard delete answers a busy account as busy and retryable and still moves the accounts after it', async () => {
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (sql.includes('to_regclass')) return { rows: [{ installed: false }] }
      if (String(sql).includes('pg_advisory_xact_lock($1::int4, $2::int4)') && params?.[1] === deriveUserAccessLockKey('user-busy')) {
        throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
      }
      const first = Array.isArray(params) ? params[0] : undefined
      const ids = Array.isArray(first) ? first.map(String) : [typeof first === 'string' && first.startsWith('user-') ? first : 'user-lin']
      return { rows: ids.map((id) => ({ id, email: `${id}@example.com`, name: id, role: 'user', department: null, is_active: true, access_generation: 1, c: 2 })) }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/delete')
      .send({ userIds: ['user-busy', 'user-lin'], mode: 'hard', confirmText: '移入回收站' })

    expect(response.status).toBe(200)
    const byUser = Object.fromEntries((response.body.data.results as Array<{ userId: string }>).map((row) => [row.userId, row]))
    expect(byUser['user-busy']).toMatchObject({ ok: false, code: 'USER_ACCESS_BUSY', message: '账号正忙，请稍后重试', retryable: true })
    expect(byUser['user-lin']).toMatchObject({ ok: true, message: '已移入回收站' })
    expect(sessions.revokeUserSessions.mock.calls.map((call) => call[0])).toEqual(['user-lin'])
  })

  describe('the session watermark of an account in the recycle bin', () => {
    const FAILED = {
      ok: false,
      code: 'SESSION_REVOCATION_FAILED',
      message: '变更已生效，但已有会话未撤销，请重试',
      retryable: true,
      applied: { recycled: true },
    }
    function userIs(deletedAt: string | null) {
      pg.query.mockResolvedValue({
        rows: [{ id: 'user-lin', email: 'linlan@example.com', name: '林岚', role: 'user', department: null, is_active: true, access_generation: 1, c: 2, deleted_at: deletedAt, purged_at: null, installed: false }],
      })
    }
    const recycle = () => request(pinned.url()).post('/api/admin/users/batch/delete').send({ userIds: ['user-lin'], mode: 'hard', confirmText: '移入回收站' })
    const itemAudits = () => audit.auditLog.mock.calls.map((call) => call[0]).filter((entry) => entry?.resourceId === 'user-lin')

    it('a move whose watermark is not written is answered as not done, retryable, with what took effect', async () => {
      userIs(null)
      sessions.revokeUserSessions.mockRejectedValueOnce(new Error('watermark unavailable'))

      const response = await recycle()

      expect(response.status).toBe(200)
      expect(response.body.data.results).toEqual([{ index: 0, email: 'linlan@example.com', userId: 'user-lin', ...FAILED }])
      expect(response.body.data.successCount).toBe(0)
      expect(pg.query.mock.calls.some((call) => String(call[0]).includes('SET deleted_at'))).toBe(true)
      expect(itemAudits()).toEqual([expect.objectContaining({ meta: expect.objectContaining({ sessionRevocationFailed: true }) })])
    })

    it('submitting the move again writes the watermark of the account that is already there and moves nothing', async () => {
      userIs('2026-10-01T00:00:00.000Z')

      const response = await recycle()

      expect(response.body.data.results[0]).toMatchObject({ ok: true, code: 'ALREADY_IN_RECYCLE', userId: 'user-lin' })
      expect(sessions.revokeUserSessions.mock.calls).toEqual([['user-lin', { updatedBy: 'admin-1', reason: 'user-recycled' }]])
      expect(pg.query.mock.calls.some((call) => String(call[0]).includes('SET deleted_at'))).toBe(false)
    })

    it('submitting it again is still not done while the watermark is not written', async () => {
      userIs('2026-10-01T00:00:00.000Z')
      sessions.revokeUserSessions.mockRejectedValueOnce(new Error('watermark unavailable'))

      const response = await recycle()

      expect(response.body.data.results).toEqual([{ index: 0, email: 'linlan@example.com', userId: 'user-lin', ...FAILED }])
      expect(response.body.data.successCount).toBe(0)
    })
  })

  it('refuses to disable the last sign-in platform admin', async () => {
    pg.query.mockImplementation(async (sql: string) => {
      const text = String(sql)
      if (text.includes('is_sign_in_admin')) return { rows: [{ is_sign_in_admin: true }] }
      if (text.includes('COUNT(*)')) return { rows: [{ c: 0 }] }
      if (text.includes('FROM users')) {
        return {
          rows: [{
            id: 'admin-2',
            email: 'other@example.com',
            name: '另一位',
            role: 'admin',
            department: null,
            is_active: true,
          }],
        }
      }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/disable')
      .send({ userIds: ['admin-2'], isActive: false })

    expect(response.status).toBe(200)
    expect(response.body.data.results[0].code).toBe('LAST_PLATFORM_ADMIN')
    expect(pg.query.mock.calls.some((call) => String(call[0]).includes('UPDATE users SET is_active'))).toBe(false)
  })

  it('preview refuses to enable a pending user and still previews a profile change and an activated user', async () => {
    pg.query.mockImplementation(async (sql: string) => {
      const text = String(sql)
      if (text.includes('FOR UPDATE')) throw new Error('preview locked a user row')
      if (text.includes('FROM users')) {
        return {
          rows: [
            {
              id: 'user-pending',
              email: 'pending@example.com',
              name: '待激活',
              role: 'user',
              department: '装配车间',
              is_active: false,
              activation_status: 'pending_activation',
              has_admin_authority: false,
            },
            {
              id: 'user-ready',
              email: 'ready@example.com',
              name: '已激活',
              role: 'user',
              department: '装配车间',
              is_active: false,
              activation_status: 'activated',
              has_admin_authority: false,
            },
          ],
        }
      }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/update')
      .send({
        dryRun: true,
        items: [
          { userId: 'user-pending', isActive: true },
          { userId: 'user-pending', department: '质量部' },
          { userId: 'user-ready', isActive: true },
        ],
      })

    expect(response.status).toBe(200)
    expect(response.body.data.dryRun).toBe(true)
    expect(response.body.data.results.map((item: { code: string | null }) => item.code)).toEqual([
      'PENDING_ACTIVATE_BYPASS_FORBIDDEN',
      'DRY_RUN',
      'DRY_RUN',
    ])
    expect(response.body.data.results[1].changes).toEqual([
      { field: 'department', before: '装配车间', after: '质量部' },
    ])
    expect(response.body.data.results[2].changes).toEqual([
      { field: 'isActive', before: 'false', after: 'true' },
    ])
    expect(pg.query.mock.calls.some((call) => String(call[0]).includes('UPDATE'))).toBe(false)
    expect(audit.auditLog).not.toHaveBeenCalled()
  })

  it('rechecks pending activation after the status row lock and does not enable', async () => {
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const text = String(sql)
      if (text.includes('FOR UPDATE')) {
        expect(params?.[0]).toBe('user-lin')
        return {
          rows: [{
            id: 'user-lin',
            email: 'linlan@example.com',
            name: '林岚',
            role: 'user',
            is_active: false,
            activation_status: 'pending_activation',
            access_generation: 1,
            deleted_at: null,
            purged_at: null,
          }],
        }
      }
      if (text.includes('FROM users')) {
        return {
          rows: [{
            id: 'user-lin',
            email: 'linlan@example.com',
            name: '林岚',
            role: 'user',
            department: null,
            is_active: false,
            activation_status: 'activated',
            has_admin_authority: false,
          }],
        }
      }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/disable')
      .send({ userIds: ['user-lin'], isActive: true })

    expect(response.status).toBe(200)
    expect(response.body.data.successCount).toBe(0)
    expect(response.body.data.results[0].code).toBe('PENDING_ACTIVATE_BYPASS_FORBIDDEN')
    expect(pg.query.mock.calls.some((call) => /FOR UPDATE/i.test(String(call[0])))).toBe(true)
    expect(pg.query.mock.calls.some((call) => String(call[0]).includes('UPDATE users SET is_active'))).toBe(false)
    expect(sessions.revokeUserSessions).not.toHaveBeenCalled()
  })

  it('rechecks pending activation after the update row lock and does not enable', async () => {
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const text = String(sql)
      if (text.includes('FOR UPDATE')) {
        expect(params?.[0]).toBe('user-lin')
        return {
          rows: [{
            id: 'user-lin',
            email: 'linlan@example.com',
            name: '林岚',
            role: 'user',
            is_active: false,
            activation_status: 'pending_activation',
            access_generation: 1,
            deleted_at: null,
            purged_at: null,
          }],
        }
      }
      if (text.includes('FROM users')) {
        return {
          rows: [{
            id: 'user-lin',
            email: 'linlan@example.com',
            name: '林岚',
            role: 'user',
            department: '装配车间',
            is_active: false,
            activation_status: 'activated',
            has_admin_authority: false,
          }],
        }
      }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/update')
      .send({ items: [{ userId: 'user-lin', isActive: true }] })

    expect(response.status).toBe(200)
    expect(response.body.data.results[0].code).toBe('PENDING_ACTIVATE_BYPASS_FORBIDDEN')
    expect(pg.query.mock.calls.some((call) => /FOR UPDATE/i.test(String(call[0])))).toBe(true)
    expect(pg.query.mock.calls.some((call) => String(call[0]).includes('UPDATE users'))).toBe(false)
  })

  it('still applies a profile-only update when the locked user is pending activation', async () => {
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const text = String(sql)
      if (text.includes('FOR UPDATE')) {
        expect(params?.[0]).toBe('user-pending')
        return {
          rows: [{
            id: 'user-pending',
            email: 'pending@example.com',
            name: '待激活',
            role: 'user',
            is_active: false,
            activation_status: 'pending_activation',
            access_generation: 1,
            deleted_at: null,
            purged_at: null,
          }],
        }
      }
      if (text.includes('FROM users')) {
        return {
          rows: [{
            id: 'user-pending',
            email: 'pending@example.com',
            name: '待激活',
            role: 'user',
            department: '装配车间',
            is_active: false,
            activation_status: 'pending_activation',
            has_admin_authority: false,
          }],
        }
      }
      if (text.includes('UPDATE users')) return { rows: [] }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/batch/update')
      .send({ items: [{ userId: 'user-pending', department: '质量部' }] })

    expect(response.status).toBe(200)
    expect(response.body.data.successCount).toBe(1)
    expect(response.body.data.results[0].code).toBeNull()
    const updates = pg.query.mock.calls.filter((call) => String(call[0]).includes('UPDATE users'))
    expect(updates).toHaveLength(1)
    expect(String(updates[0]?.[0])).not.toContain('is_active')
    expect(updates[0]?.[1]).toEqual(['user-pending', null, true, '质量部'])
  })

  it('rejects the old permanent-delete phrase', async () => {
    pg.query.mockResolvedValue({ rows: [] })
    const response = await request(pinned.url())
      .post('/api/admin/users/batch/delete')
      .send({ userIds: ['user-lin'], mode: 'hard', confirmText: '永久删除' })
    expect(response.status).toBe(400)
    expect(response.body.error.code).toBe('CONFIRM_TEXT_MISMATCH')
  })
})
import { UserAccessOutcomeUnknownError } from '../../src/auth/user-access-transaction'

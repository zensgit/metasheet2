import express from 'express'
import request from 'supertest'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { usePinnedServer } from '../utils/pinned-server'

const pg = vi.hoisted(() => ({ query: vi.fn() }))
const audit = vi.hoisted(() => ({ auditLog: vi.fn(async () => undefined) }))
const sessions = vi.hoisted(() => ({ revokeUserSessions: vi.fn(async () => null) }))
const rbac = vi.hoisted(() => ({ isAdmin: vi.fn(async () => false) }))
const authState = vi.hoisted(() => ({ id: 'admin-1', role: 'admin' }))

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
// Only the watermark write is replaced: how its outcome is answered is the code under test.
vi.mock('../../src/auth/session-revocation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/auth/session-revocation')>()),
  revokeUserSessions: sessions.revokeUserSessions,
}))
vi.mock('../../src/rbac/service', () => ({ isAdmin: rbac.isAdmin, invalidateUserPerms: vi.fn() }))
vi.mock('bcryptjs', () => ({ hash: vi.fn(async () => 'hashed') }))

import { registerAdminUserRecycleRoutes } from '../../src/routes/admin-user-recycle'
import { completePurgedUserWatermarks, purgeDueRecycleUsers, USER_RECYCLE_SWEEP_BATCH } from '../../src/admin/user-recycle'
import { deriveUserAccessLockKey } from '../../src/auth/user-access-lock'
import { Logger } from '../../src/core/logger'

function app() {
  const server = express()
  server.use(express.json())
  const router = express.Router()
  registerAdminUserRecycleRoutes(router)
  server.use(router)
  return server
}

const pinned = usePinnedServer()

describe('admin user recycle routes', () => {
  beforeEach(() => {
    pinned.setApp(app())
    authState.id = 'admin-1'
    authState.role = 'admin'
    pg.query.mockReset()
    audit.auditLog.mockClear()
    // Reset, not only cleared: an outcome queued by one case and not consumed must not reach the next.
    sessions.revokeUserSessions.mockReset()
    sessions.revokeUserSessions.mockImplementation(async () => null)
  })

  it('rejects a non-admin', async () => {
    authState.id = 'user-2'
    authState.role = 'user'
    const response = await request(pinned.url()).get('/api/admin/users/recycle')
    expect(response.status).toBe(403)
    expect(response.body.error.code).toBe('FORBIDDEN')
  })

  it('lists the recycle bin for a platform admin', async () => {
    pg.query
      .mockResolvedValueOnce({ rows: [{ c: 1 }] })
      .mockResolvedValueOnce({
        rows: [{
          id: 'user-lin',
          email: 'lin@example.com',
          name: '林岚',
          department: '装配',
          deleted_at: '2026-10-01T00:00:00.000Z',
          deleted_by: 'admin-1',
          purge_after: '2026-10-31T00:00:00.000Z',
          active_before_delete: true,
        }],
      })

    const response = await request(pinned.url()).get('/api/admin/users/recycle')
    expect(response.status).toBe(200)
    expect(response.body.data.total).toBe(1)
    expect(response.body.data.retentionDays).toBe(30)
    expect(response.body.data.items[0]).toMatchObject({ id: 'user-lin', name: '林岚', deletedBy: 'admin-1' })
    expect(String(pg.query.mock.calls[0][0])).toContain('purged_at IS NULL')
  })

  it('restores per item and audits the batch', async () => {
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (String(sql).includes('SET access_generation')) return { rows: [{ access_generation: 1 }] }
      if (String(sql).includes('FOR UPDATE')) {
        if (params?.[0] !== 'user-lin') return { rows: [] }
        return { rows: [{ id: 'user-lin', email: 'lin@example.com', deleted_at: '2026-10-01T00:00:00.000Z', purged_at: null }] }
      }
      if (String(sql).includes('SET is_active = COALESCE')) {
        return { rows: [{ id: 'user-lin', email: 'lin@example.com' }] }
      }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/recycle/restore')
      .send({ userIds: ['user-lin', 'missing'] })

    expect(response.status).toBe(200)
    expect(response.body.data.results.map((row: { code: string | null }) => row.code)).toEqual([null, 'USER_NOT_FOUND'])
    expect(audit.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      action: 'restore',
      resourceType: 'user-batch',
      resourceId: 'recycle-restore',
    }))
  })

  it('requires the purge phrase and anonymizes without deleting the user row', async () => {
    const mismatch = await request(pinned.url())
      .post('/api/admin/users/recycle/purge')
      .send({ userIds: ['user-lin'], confirmText: '删除' })
    expect(mismatch.status).toBe(400)
    expect(mismatch.body.error.code).toBe('CONFIRM_TEXT_MISMATCH')

    pg.query.mockImplementation(async (sql: string) => {
      // Existing legacy identity; the strict migration ledger and census remain empty.
      if (sql.includes('integration_yida_initialization_anchor')) return { rows: [{ installed: false }] }
      if (sql.includes('AS schema_name')) return { rows: [{ schema_name: 'unit_recycle' }] }
      if (sql.includes('FROM user_external_identities') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id: '11111111-1111-4111-8111-111111111111' }] }
      }
      if (String(sql).includes('SET access_generation')) return { rows: [{ access_generation: 1 }] }
      if (String(sql).includes('FOR UPDATE') && sql.includes('FROM users')) {
        return { rows: [{ id: 'user-lin', email: 'lin@example.com', deleted_at: '2026-10-01T00:00:00.000Z', purged_at: null }] }
      }
      if (String(sql).includes('SET email = NULL')) return { rows: [{ id: 'user-lin' }] }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/recycle/purge')
      .send({ userIds: ['user-lin'], confirmText: '立即清除' })

    expect(response.status).toBe(200)
    expect(response.body.data.results[0]).toMatchObject({ ok: true, email: null })
    const statements = pg.query.mock.calls.map((call) => String(call[0]))
    expect(statements.some((sql) => sql.includes('kysely_migration'))).toBe(true)
    expect(statements.some((sql) => sql.includes("SELECT 'table'::text AS kind"))).toBe(true)
    expect(statements.some((sql) => sql.includes('DELETE FROM user_login_aliases'))).toBe(true)
    expect(statements.some((sql) => /DELETE\s+FROM\s+users\b/i.test(sql))).toBe(false)
    expect(audit.auditLog).toHaveBeenCalledWith(expect.objectContaining({
      resourceId: 'recycle-purge',
      meta: expect.objectContaining({ outcome: 'purged' }),
    }))
  })

  it.each(['bulk', 'sweep'])('%s purge reports the protected owner without personal values and purges the next user', async (mode) => {
    const userIds = ['synthetic-owner', 'other']
    const deletedAt = '2026-10-01T00:00:00.000Z'
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const id = params?.[0]
      if (sql.includes('purge_after <=')) return { rows: userIds.map(id => ({ id, deleted_at: deletedAt })) }
      if (sql.includes('FROM users') && sql.includes('FOR UPDATE')) {
        return { rows: [{ id, email: 'private@example.test', deleted_at: deletedAt, deletion_version: deletedAt, purge_after: deletedAt }] }
      }
      if (sql.includes('transaction_isolation')) return { rows: [{ installed: true, isolation: 'read committed' }] }
      if (sql.includes('FROM integration_yida_initialization_anchor')) return { rows: id === userIds[0] ? [{}] : [] }
      if (sql.includes('SET email = NULL')) return { rows: [{ id }] }
      if (sql.includes('SET access_generation')) return { rows: [{ access_generation: 1 }] }
      return { rows: [] }
    })
    if (mode === 'bulk') {
      const response = await request(pinned.url()).post('/api/admin/users/recycle/purge').send({ userIds, confirmText: '立即清除' })
      expect(response.body.data).toMatchObject({ successCount: 1, failureCount: 1, results: [
        { index: 0, ok: false, email: null, userId: userIds[0], code: 'YIDA_OWNER_PROTECTED' },
        { index: 1, ok: true, userId: 'other' },
      ] })
    } else {
      const log = vi.spyOn(Logger.prototype, 'logWithoutRequestContext').mockImplementation(() => undefined)
      try {
        expect(await purgeDueRecycleUsers(new Date('2026-11-22T00:00:00.000Z'))).toBe(1)
        expect(log).toHaveBeenCalledWith('info', 'User recycle sweeper skipped an account', { code: 'YIDA_OWNER_PROTECTED' })
      } finally {
        log.mockRestore()
      }
    }
    expect(pg.query.mock.calls.filter(([sql]) => sql.includes('DELETE FROM user_login_aliases')).map(([, params]) => params)).toEqual([['other']])
    expect(sessions.revokeUserSessions.mock.calls).toEqual([['other', expect.objectContaining({ reason: 'user-purged' })]])
  })

  describe('the session watermark of a purged account', () => {
    function lockedUserIs(row: { deleted_at: string | null; purged_at: string | null }) {
      pg.query.mockImplementation(async (sql: string) => {
        if (sql.includes('integration_yida_initialization_anchor')) return { rows: [{ installed: false }] }
        if (sql.includes('AS schema_name')) return { rows: [{ schema_name: 'unit_recycle' }] }
        if (sql.includes('FROM user_external_identities') && sql.includes('FOR UPDATE')) return { rows: [{ id: '11111111-1111-4111-8111-111111111111' }] }
        if (String(sql).includes('SET access_generation')) return { rows: [{ access_generation: 1 }] }
        if (String(sql).includes('FOR UPDATE') && sql.includes('FROM users')) return { rows: [{ id: 'user-lin', email: 'lin@example.com', ...row }] }
        if (String(sql).includes('SET email = NULL')) return { rows: [{ id: 'user-lin' }] }
        return { rows: [] }
      })
    }
    const purge = () => request(pinned.url()).post('/api/admin/users/recycle/purge').send({ userIds: ['user-lin'], confirmText: '立即清除' })
    const FAILED = {
      ok: false,
      code: 'SESSION_REVOCATION_FAILED',
      message: '变更已生效，但已有会话未撤销，请重试',
      retryable: true,
      applied: { purged: true },
    }
    const itemAudits = () => audit.auditLog.mock.calls.map((call) => (call as unknown as [{ resourceId?: string; meta?: Record<string, unknown> }])[0]).filter((entry) => entry.resourceId === 'user-lin')

    it('a purge whose watermark is not written is answered as not done, retryable, with what took effect', async () => {
      lockedUserIs({ deleted_at: '2026-10-01T00:00:00.000Z', purged_at: null })
      sessions.revokeUserSessions.mockRejectedValueOnce(new Error('watermark unavailable'))

      const response = await purge()

      expect(response.status).toBe(200)
      expect(response.body.data.results).toEqual([{ index: 0, email: null, userId: 'user-lin', ...FAILED }])
      expect(response.body.data.successCount).toBe(0)
      expect(pg.query.mock.calls.some((call) => String(call[0]).includes('SET email = NULL'))).toBe(true)
      expect(itemAudits()).toEqual([expect.objectContaining({ meta: expect.objectContaining({ outcome: 'purged', sessionRevocationFailed: true }) })])
    })

    it('submitting the purge again writes the watermark of the already purged account and purges nothing', async () => {
      lockedUserIs({ deleted_at: '2026-10-01T00:00:00.000Z', purged_at: '2026-10-02T00:00:00.000Z' })

      const response = await purge()

      expect(response.body.data.results).toEqual([{ index: 0, ok: false, email: null, userId: 'user-lin', code: 'ALREADY_PURGED', message: '该账号已清除' }])
      expect(sessions.revokeUserSessions.mock.calls).toEqual([['user-lin', { updatedBy: 'admin-1', reason: 'user-purged' }]])
      expect(pg.query.mock.calls.some((call) => String(call[0]).includes('SET email = NULL'))).toBe(false)
      expect(itemAudits()).toEqual([expect.objectContaining({ meta: expect.not.objectContaining({ sessionRevocationFailed: true }) })])
    })

    it('submitting it again is still not done while the watermark is not written', async () => {
      lockedUserIs({ deleted_at: '2026-10-01T00:00:00.000Z', purged_at: '2026-10-02T00:00:00.000Z' })
      sessions.revokeUserSessions.mockRejectedValueOnce(new Error('watermark unavailable'))

      const response = await purge()

      expect(response.body.data.results).toEqual([{ index: 0, email: null, userId: 'user-lin', ...FAILED }])
      expect(itemAudits()).toEqual([expect.objectContaining({ meta: expect.objectContaining({ outcome: 'ALREADY_PURGED', sessionRevocationFailed: true }) })])
    })

    it('an account that is not purged by the item has no watermark written', async () => {
      lockedUserIs({ deleted_at: null, purged_at: null })

      const response = await purge()

      expect(response.body.data.results[0]).toMatchObject({ ok: false, code: 'NOT_IN_RECYCLE_BIN' })
      expect(sessions.revokeUserSessions).not.toHaveBeenCalled()
    })
  })

  describe('the sweep completes purge watermarks that were not written', () => {
    const selection = () => pg.query.mock.calls.filter((call) => /LEFT JOIN user_session_revocations/.test(String(call[0])))

    it('selects purged accounts with no watermark or one older than the purge, oldest first and bounded, and writes each one', async () => {
      pg.query.mockImplementation(async (sql: string) => {
        if (/LEFT JOIN user_session_revocations/.test(sql)) return { rows: [{ id: 'purged-1' }, { id: 'purged-2' }] }
        return { rows: [] }
      })

      await expect(completePurgedUserWatermarks()).resolves.toBe(2)

      expect(selection()).toHaveLength(1)
      const [sql, params] = selection()[0] as [string, unknown[]]
      expect(sql.replace(/\s+/g, ' ')).toContain('WHERE u.purged_at IS NOT NULL AND (r.user_id IS NULL OR r.revoked_after < u.purged_at) ORDER BY u.purged_at ASC, u.id ASC LIMIT $1')
      expect(params).toEqual([USER_RECYCLE_SWEEP_BATCH])
      expect(sessions.revokeUserSessions.mock.calls).toEqual([
        ['purged-1', { updatedBy: 'system:user-recycle', reason: 'user-purged' }],
        ['purged-2', { updatedBy: 'system:user-recycle', reason: 'user-purged' }],
      ])
    })

    it('an account whose watermark still cannot be written does not stop the others and is not counted', async () => {
      pg.query.mockImplementation(async (sql: string) => (/LEFT JOIN user_session_revocations/.test(sql) ? { rows: [{ id: 'purged-1' }, { id: 'purged-2' }] } : { rows: [] }))
      sessions.revokeUserSessions.mockRejectedValueOnce(new Error('watermark unavailable'))

      await expect(completePurgedUserWatermarks()).resolves.toBe(1)
      expect(sessions.revokeUserSessions).toHaveBeenCalledTimes(2)
    })

    it('runs in every sweep, before the due accounts are listed and also when none is due', async () => {
      pg.query.mockImplementation(async (sql: string) => (/LEFT JOIN user_session_revocations/.test(sql) ? { rows: [{ id: 'purged-1' }] } : { rows: [] }))

      await expect(purgeDueRecycleUsers(new Date('2026-11-22T00:00:00.000Z'))).resolves.toBe(0)

      const statements = pg.query.mock.calls.map((call) => String(call[0]))
      const completedAt = statements.findIndex((sql) => /LEFT JOIN user_session_revocations/.test(sql))
      const dueAt = statements.findIndex((sql) => /purge_after <= \$1/.test(sql))
      expect(completedAt).toBeGreaterThan(-1)
      expect(dueAt).toBeGreaterThan(completedAt)
      expect(sessions.revokeUserSessions.mock.calls).toEqual([['purged-1', { updatedBy: 'system:user-recycle', reason: 'user-purged' }]])
    })
  })

  describe('an account that is busy', () => {
    const BUSY = { ok: false, email: null, code: 'USER_ACCESS_BUSY', message: '账号正忙，请稍后重试', retryable: true }
    // The key of `user-busy` is not granted within the wait of the declaration; every other statement
    // finds nothing, so an account that is not busy is answered as not found.
    function busyAccount(): void {
      pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (String(sql).includes('pg_advisory_xact_lock($1::int4, $2::int4)') && params?.[1] === deriveUserAccessLockKey('user-busy')) {
          throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
        }
        return { rows: [] }
      })
    }
    // What was written for the busy account: every write that names it among its parameters.
    const wroteForBusy = () => pg.query.mock.calls
      .filter((call) => /^\s*(?:INSERT|UPDATE|DELETE)\b/i.test(String(call[0])) && JSON.stringify(call[1] ?? []).includes('user-busy'))
      .map((call) => String(call[0]))

    it.each([
      ['restore', { userIds: ['user-busy', 'missing'] }, 'USER_NOT_FOUND'],
      ['purge', { userIds: ['user-busy', 'missing'], confirmText: '立即清除' }, 'USER_NOT_FOUND'],
      ['rescrub', { userIds: ['user-busy', 'missing'], confirmText: '重新清理' }, 'RESCRUB_RECEIPT_FAILED'],
    ])('%s answers the busy item as busy and retryable, runs the items after it and writes nothing for it', async (action, body, afterIt) => {
      busyAccount()

      const response = await request(pinned.url()).post(`/api/admin/users/recycle/${action}`).send(body)

      expect(response.status).toBe(200)
      expect(response.body.data.results[0]).toEqual({ index: 0, userId: 'user-busy', ...BUSY })
      expect(response.body.data.results[1]).toMatchObject({ index: 1, ok: false, code: afterIt })
      expect(response.body.data.results).toHaveLength(2)
      expect(wroteForBusy()).toEqual([])
      expect(sessions.revokeUserSessions).not.toHaveBeenCalled()
    })

    it('the sweep leaves a busy account for its next round and goes on with the others', async () => {
      pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
        const text = String(sql)
        if (text.includes('pg_advisory_xact_lock($1::int4, $2::int4)') && params?.[1] === deriveUserAccessLockKey('user-busy')) {
          throw Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
        }
        if (text.includes('purge_after <=')) return { rows: [{ id: 'user-busy', deleted_at: '2026-10-01T00:00:00.000Z' }, { id: 'user-gone', deleted_at: '2026-10-01T00:00:00.000Z' }] }
        return { rows: [] }
      })

      await expect(purgeDueRecycleUsers(new Date('2026-11-22T00:00:00.000Z'))).resolves.toBe(0)

      const keysAsked = pg.query.mock.calls.filter((call) => String(call[0]).includes('pg_advisory_xact_lock($1::int4, $2::int4)')).map((call) => (call[1] as unknown[])[1])
      expect(keysAsked).toEqual([deriveUserAccessLockKey('user-busy'), deriveUserAccessLockKey('user-gone')])
    })
  })

  it('rescrubs only an already purged account and does not rewrite the user row', async () => {
    const mismatch = await request(pinned.url())
      .post('/api/admin/users/recycle/rescrub')
      .send({ userIds: ['user-lin'], confirmText: '立即清除' })
    expect(mismatch.status).toBe(400)
    expect(mismatch.body.error.code).toBe('CONFIRM_TEXT_MISMATCH')

    const seen: string[] = []
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const text = String(sql)
      seen.push(text)
      if (text.includes('SET access_generation')) return { rows: [{ access_generation: 1 }] }
      if (text.includes('FOR UPDATE') && text.includes('FROM users')) {
        return { rows: [{ id: 'user-lin', email: null, username: null, mobile: null, deleted_at: '2026-10-01T00:00:00.000Z', purged_at: '2026-11-01T00:00:00.000Z' }] }
      }
      if (text.includes('to_regclass')) return { rows: [{ rel: String(params?.[0] ?? '') }] }
      if (text.includes("'rescrub'")) return { rows: [{ id: 1 }], rowCount: 1 }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/recycle/rescrub')
      .send({ userIds: ['user-lin'], confirmText: '重新清理' })

    expect(response.status).toBe(200)
    expect(response.body.data.results[0]).toMatchObject({ ok: true, userId: 'user-lin', email: null, code: null })
    expect(seen.some((sql) => sql.includes('SET email = NULL'))).toBe(false)
    expect(seen.some((sql) => /UPDATE\s+users\b/i.test(sql))).toBe(false)
    expect(seen.some((sql) => sql.includes('UPDATE directory_accounts'))).toBe(false)
    expect(seen.some((sql) => sql.includes('directory_account_links'))).toBe(false)
    expect(seen.some((sql) => sql.includes('user_login_alias_collision_report'))).toBe(false)
    expect(seen.some((sql) => sql.includes("'rescrub'") && sql.includes('adminUserId'))).toBe(true)
    const receipt = pg.query.mock.calls.find((call) => String(call[0]).includes("'rescrub'"))
    expect(receipt?.[1]).toEqual(['user-lin', 'rescrubbed', 0, 'admin-1'])
    const batchAudit = audit.auditLog.mock.calls.map((call) => call[0] as { resourceId?: string; meta?: Record<string, unknown> })
      .find((entry) => entry.resourceId === 'recycle-rescrub')
    expect(batchAudit?.meta).toMatchObject({ outcome: 'rescrubbed', successCount: 1 })
    expect(JSON.stringify(batchAudit?.meta)).not.toMatch(/example\.|accountLabel|@/)
  })

  it('rejects rescrub of an active account and of one still in the recycle bin', async () => {
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      if (String(sql).includes('SET access_generation')) return { rows: [{ access_generation: 1 }] }
      if (String(sql).includes('FOR UPDATE')) {
        const id = params?.[0]
        if (id === 'user-live') {
          return { rows: [{ id, email: 'live@example.com', deleted_at: null, purged_at: null }] }
        }
        if (id === 'user-bin') {
          return { rows: [{ id, email: 'bin@example.com', deleted_at: '2026-10-01T00:00:00.000Z', purged_at: null }] }
        }
        return { rows: [] }
      }
      if (String(sql).includes("'rescrub'")) return { rows: [{ id: 1 }], rowCount: 1 }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/recycle/rescrub')
      .send({ userIds: ['user-live', 'user-bin'], confirmText: 'Rescrub now' })

    expect(response.status).toBe(200)
    expect(response.body.data.results.map((row: { code: string }) => row.code)).toEqual(['NOT_PURGED', 'NOT_PURGED'])
    expect(response.body.data.successCount).toBe(0)
  })

  it('does not store an unmatched email as an audit resource id', async () => {
    const email = 'not-a-user@example.test'
    const receiptParams: unknown[][] = []
    pg.query.mockImplementation(async (sql: string, params?: unknown[]) => {
      const text = String(sql)
      if (text.includes('SET access_generation')) return { rows: [{ access_generation: 1 }] }
      if (text.includes('FOR UPDATE') && text.includes('FROM users')) return { rows: [] }
      if (text.includes("'rescrub'")) {
        receiptParams.push(params ?? [])
        return { rows: [{ id: 1 }], rowCount: 1 }
      }
      return { rows: [] }
    })

    const response = await request(pinned.url())
      .post('/api/admin/users/recycle/rescrub')
      .send({ userIds: [email], confirmText: '重新清理' })

    expect(response.status).toBe(200)
    expect(response.body.data.results[0].code).toBe('USER_NOT_FOUND')
    expect(receiptParams).toEqual([[null, 'USER_NOT_FOUND', 0, 'admin-1']])
    const batchAudit = audit.auditLog.mock.calls.map((call) => call[0] as { resourceId?: string; meta?: Record<string, unknown> })
      .find((entry) => entry.resourceId === 'recycle-rescrub')
    expect(JSON.stringify(batchAudit)).not.toContain(email)
    expect(JSON.stringify(receiptParams)).not.toContain(email)
  })
})

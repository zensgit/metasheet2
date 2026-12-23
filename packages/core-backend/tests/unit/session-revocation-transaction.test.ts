import { beforeEach, describe, expect, it, vi } from 'vitest'

const pgMocks = vi.hoisted(() => {
  const state = { timeouts: [] as Array<{ sql: string; params: unknown[] | undefined }>, statements: [] as Array<{ sql: string; params: unknown[] | undefined }>, boundaries: [] as string[], fail: null as null | { match: string; error: unknown } }
  const clientQuery = vi.fn(async (sql: string, params?: unknown[]) => {
    // The timeout statements around the declaration are kept apart from the statement list.
    if (/set_config\(/.test(sql)) {
      state.timeouts.push({ sql, params })
      return { rows: [{ previous: '0' }] }
    }
    state.statements.push({ sql, params })
    if (state.fail && sql.includes(state.fail.match)) throw state.fail.error
    if (sql.includes('INSERT INTO user_session_revocations')) {
      return { rows: [{ revoked_after: '2026-11-21T00:00:00.000Z', updated_at: '2026-11-21T00:00:00.000Z', updated_by: params?.[1], reason: params?.[2], watermark_us: '1795219200123456', row_version: '53' }] }
    }
    return { rows: [] }
  })
  return {
    state,
    clientQuery,
    poolQuery: vi.fn(async () => ({ rows: [] })),
    transaction: vi.fn(async (handler: (client: { query: typeof clientQuery }) => Promise<unknown>) => {
      state.boundaries.push('BEGIN')
      try {
        const value = await handler({ query: clientQuery })
        state.boundaries.push('COMMIT')
        return value
      } catch (error) {
        state.boundaries.push('ROLLBACK')
        throw error
      }
    }),
  }
})

const loggerMocks = vi.hoisted(() => ({ error: vi.fn() }))

vi.mock('../../src/db/pg', () => ({ query: pgMocks.poolQuery, transaction: pgMocks.transaction }))
vi.mock('../../src/core/logger', () => ({ Logger: class { warn = vi.fn(); error = loggerMocks.error } }))

import {
  revokeUserSessions,
  SESSION_REVOCATION_FAILED_CODE,
  SESSION_REVOCATION_FAILED_HTTP_STATUS,
  SESSION_REVOCATION_FAILED_ITEM_MESSAGE,
  sessionRevocationFailedItem,
  sessionWatermarkOutcome,
  writePasswordChangeWatermarkOnTransaction,
  writeSessionWatermarkOnTransaction,
} from '../../src/auth/session-revocation'
import { expectedExclusiveDeclaration } from '../helpers/user-access-declaration'

describe('user session watermark write', () => {
  beforeEach(() => {
    pgMocks.state.statements.length = 0
    pgMocks.state.timeouts.length = 0
    pgMocks.state.boundaries.length = 0
    pgMocks.state.fail = null
    pgMocks.clientQuery.mockClear()
    pgMocks.poolQuery.mockClear()
    pgMocks.transaction.mockClear()
    loggerMocks.error.mockClear()
  })

  it('runs in one transaction of its own: the user is declared, then the watermark is written, then it commits', async () => {
    const snapshot = await revokeUserSessions('user-1', { updatedBy: 'admin-1', reason: 'user-disabled' })
    expect(pgMocks.transaction).toHaveBeenCalledTimes(1)
    expect(pgMocks.state.boundaries).toEqual(['BEGIN', 'COMMIT'])
    const declaration = expectedExclusiveDeclaration(['user-1'])
    expect(pgMocks.state.statements.slice(0, declaration.length)).toEqual(declaration)
    expect(pgMocks.state.statements).toHaveLength(declaration.length + 1)
    expect(pgMocks.state.statements[declaration.length].sql).toContain('INSERT INTO user_session_revocations')
    expect(pgMocks.state.statements[declaration.length].params).toEqual(['user-1', 'admin-1', 'user-disabled'])
    expect(snapshot).toEqual({ revokedAfter: '2026-11-21T00:00:00.000Z', updatedAt: '2026-11-21T00:00:00.000Z', updatedBy: 'admin-1', reason: 'user-disabled' })
  })

  it('the watermark is the clock read by the write statement, after the key is held; the bookkeeping time stays the transaction time', async () => {
    await revokeUserSessions('user-1', { updatedBy: 'admin-1', reason: 'user-disabled' })
    const write = pgMocks.state.statements.find(({ sql }) => sql.includes('INSERT INTO user_session_revocations'))!
    const compact = write.sql.replace(/\s+/g, ' ')
    // Column order and values, exactly: a transaction-start time in the watermark position is a different statement.
    expect(compact).toContain('(user_id, revoked_after, updated_at, updated_by, reason) VALUES ($1, clock_timestamp(), NOW(), $2, $3)')
    expect(compact).toContain('SET revoked_after = GREATEST(user_session_revocations.revoked_after, EXCLUDED.revoked_after)')
    expect(compact.match(/clock_timestamp\(\)/g)).toHaveLength(1)
    expect(compact.match(/NOW\(\)/g)).toHaveLength(1)
    expect(compact).not.toMatch(/interval/i)
  })

  it('never writes the watermark on a pooled connection outside the transaction', async () => {
    await revokeUserSessions('user-1', { updatedBy: 'admin-1', reason: 'user-disabled' })
    expect(pgMocks.poolQuery).not.toHaveBeenCalled()
  })

  it('a refused user key rolls back, writes nothing and is reported to the caller', async () => {
    const busy = Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' })
    pgMocks.state.fail = { match: 'pg_advisory_xact_lock($1::int4', error: busy }
    await expect(revokeUserSessions('user-1', { updatedBy: 'admin-1', reason: 'user-disabled' })).rejects.toBe(busy)
    expect(pgMocks.state.boundaries).toEqual(['BEGIN', 'ROLLBACK'])
    expect(pgMocks.state.statements.some(({ sql }) => sql.includes('INSERT INTO user_session_revocations'))).toBe(false)
  })

  it('a failed watermark write rolls back and is reported to the caller', async () => {
    const failure = Object.assign(new Error('deadlock detected'), { code: '40P01' })
    pgMocks.state.fail = { match: 'INSERT INTO user_session_revocations', error: failure }
    await expect(revokeUserSessions('user-1', { updatedBy: 'admin-1', reason: 'user-disabled' })).rejects.toBe(failure)
    expect(pgMocks.state.boundaries).toEqual(['BEGIN', 'ROLLBACK'])
  })

  it('a missing watermark table is a failure like any other, after the rollback', async () => {
    const missing = Object.assign(new Error('relation "user_session_revocations" does not exist'), { code: '42P01' })
    pgMocks.state.fail = { match: 'INSERT INTO user_session_revocations', error: missing }
    await expect(revokeUserSessions('user-1', { updatedBy: 'admin-1', reason: 'user-disabled' })).rejects.toBe(missing)
    expect(pgMocks.state.boundaries).toEqual(['BEGIN', 'ROLLBACK'])
  })

  it('a write that returns no row is a failure, not an absent watermark', async () => {
    const answer = pgMocks.clientQuery.getMockImplementation()!
    pgMocks.clientQuery.mockImplementation(async (sql: string, params?: unknown[]) => (
      sql.includes('INSERT INTO user_session_revocations') ? { rows: [] } : answer(sql, params)
    ))
    try {
      await expect(revokeUserSessions('user-1', { updatedBy: 'admin-1', reason: 'user-disabled' })).rejects.toThrow('session watermark write returned no row')
      expect(pgMocks.state.boundaries).toEqual(['BEGIN', 'ROLLBACK'])
    } finally {
      pgMocks.clientQuery.mockImplementation(answer)
    }
  })

  it('reports a failed write once, with the class and database code of the failure and no value of the request', async () => {
    const failure = Object.assign(new Error('value "secret-reason" of user-1 is too long'), { code: '22001' })
    pgMocks.state.fail = { match: 'INSERT INTO user_session_revocations', error: failure }
    await expect(revokeUserSessions('user-1', { updatedBy: 'admin-1', reason: 'secret-reason' })).rejects.toBe(failure)
    expect(loggerMocks.error.mock.calls).toEqual([['session watermark not written errorClass=Error code=22001']])
  })

  it('reports nothing when the watermark is written', async () => {
    await revokeUserSessions('user-1', { updatedBy: 'admin-1', reason: 'user-disabled' })
    expect(loggerMocks.error).not.toHaveBeenCalled()
  })
})

describe('session watermark written on the transaction of its change', () => {
  beforeEach(() => {
    pgMocks.state.statements.length = 0
    pgMocks.state.timeouts.length = 0
    pgMocks.state.boundaries.length = 0
    pgMocks.state.fail = null
    pgMocks.transaction.mockClear()
    pgMocks.poolQuery.mockClear()
  })

  it('issues the one watermark statement on the client it is given: no transaction of its own, no declaration, no pool query', async () => {
    const snapshot = await writeSessionWatermarkOnTransaction({ query: pgMocks.clientQuery }, 'user-1', { updatedBy: 'user-1', reason: 'invite-accepted' })
    expect(pgMocks.transaction).not.toHaveBeenCalled()
    expect(pgMocks.poolQuery).not.toHaveBeenCalled()
    expect(pgMocks.state.boundaries).toEqual([])
    expect(pgMocks.state.timeouts).toEqual([])
    expect(pgMocks.state.statements).toHaveLength(1)
    expect(pgMocks.state.statements[0].params).toEqual(['user-1', 'user-1', 'invite-accepted'])
    expect(snapshot).toEqual({ revokedAfter: '2026-11-21T00:00:00.000Z', updatedAt: '2026-11-21T00:00:00.000Z', updatedBy: 'user-1', reason: 'invite-accepted' })
  })

  it('returns only the exact row witness to the password-change issuer', async () => {
    const watermark = await writePasswordChangeWatermarkOnTransaction({ query: pgMocks.clientQuery }, 'user-1', { updatedBy: 'user-1', reason: 'password-change-required-cleared' })
    expect(watermark).toEqual({ timestampUs: '1795219200123456', rowVersion: '53' })
    expect(pgMocks.state.statements).toHaveLength(1)
    expect(pgMocks.transaction).not.toHaveBeenCalled()
    expect(pgMocks.poolQuery).not.toHaveBeenCalled()
  })

  it('is the same statement as the stand-alone write: the clock read at the statement, never lowering a later watermark', async () => {
    await writeSessionWatermarkOnTransaction({ query: pgMocks.clientQuery }, 'user-1', { updatedBy: 'user-1', reason: 'invite-accepted' })
    const onTransaction = pgMocks.state.statements[0].sql
    pgMocks.state.statements.length = 0
    await revokeUserSessions('user-1', { updatedBy: 'admin-1', reason: 'user-disabled' })
    const standalone = pgMocks.state.statements[pgMocks.state.statements.length - 1].sql
    expect(onTransaction).toBe(standalone)
    expect(onTransaction).toContain('VALUES ($1, clock_timestamp(), NOW(), $2, $3)')
    expect(onTransaction).toContain('GREATEST(user_session_revocations.revoked_after, EXCLUDED.revoked_after)')
  })

  it('a failure and a write that returns no row are thrown to the transaction, which rolls back with them', async () => {
    const missing = Object.assign(new Error('relation "user_session_revocations" does not exist'), { code: '42P01' })
    pgMocks.state.fail = { match: 'INSERT INTO user_session_revocations', error: missing }
    await expect(writeSessionWatermarkOnTransaction({ query: pgMocks.clientQuery }, 'user-1', { updatedBy: 'user-1', reason: 'invite-accepted' })).rejects.toBe(missing)
    pgMocks.state.fail = null
    await expect(writeSessionWatermarkOnTransaction({ query: async () => ({ rows: [] }) }, 'user-1', { updatedBy: 'user-1', reason: 'invite-accepted' })).rejects.toThrow('session watermark write returned no row')
  })
})

describe('outcome of the watermark write of a committed change', () => {
  it('a written watermark is handed back with its snapshot', async () => {
    const revocation = { revokedAfter: '2026-11-21T00:00:00.000Z', updatedAt: '2026-11-21T00:00:00.000Z', updatedBy: 'admin-1', reason: 'user-disabled' }
    await expect(sessionWatermarkOutcome(async () => revocation)).resolves.toEqual({ written: true, revocation })
  })

  it('a failed write is handed back as a value and is not thrown', async () => {
    await expect(sessionWatermarkOutcome(async () => { throw new Error('gone') })).resolves.toEqual({ written: false })
    await expect(sessionWatermarkOutcome(() => { throw new Error('gone before it started') })).resolves.toEqual({ written: false })
  })

  it('an item whose watermark is not written is not a success, is retryable and lists what took effect', () => {
    expect(sessionRevocationFailedItem({ isActive: false })).toEqual({
      ok: false,
      code: 'SESSION_REVOCATION_FAILED',
      message: SESSION_REVOCATION_FAILED_ITEM_MESSAGE,
      retryable: true,
      applied: { isActive: false },
    })
    expect(SESSION_REVOCATION_FAILED_CODE).toBe('SESSION_REVOCATION_FAILED')
    expect(SESSION_REVOCATION_FAILED_HTTP_STATUS).toBe(409)
  })
})

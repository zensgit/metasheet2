/**
 * A statement_timeout (57014) inside the repair lock phase is "still busy" (REPAIR_LOCK_BUSY); a 57014 on a
 * later statement is not mapped by the module and reaches the CLI as REPAIR_STATEMENT_TIMEOUT. Stubbed
 * transaction client: a real 57014 needs a 30 s cumulative lock wait, which the real-DB suite does not stage.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const db = vi.hoisted(() => ({ query: vi.fn(), transaction: vi.fn() }))
vi.mock('../../src/db/pg', () => ({ query: db.query, transaction: db.transaction, pool: null }))
vi.mock('../../src/integrations/dingtalk/client', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  readDingTalkOauthConfig: () => ({
    corpId: 'synthetic-corp',
    clientId: 'synthetic-current-app',
    clientSecret: 'unused',
    redirectUri: 'https://example.test/callback',
  }),
}))
vi.mock('../../src/security/encrypted-secrets', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  getEncryptionMaterialIssues: () => [],
}))

import { classifyRepairFailure } from '../../src/auth/dingtalk-identity-repair-cli'
import { declareUserAccess, deriveUserAccessLockKey, lockUserAccessShared, USER_ACCESS_LOCK_NAMESPACE, USER_BATCH_NAMESPACE } from '../../src/auth/user-access-lock'
import {
  releaseDingTalkRepair,
  rollbackDingTalkRepair,
} from '../../src/auth/dingtalk-identity-repair'

const USER_ROW = 'SELECT id FROM users WHERE id = $1 FOR UPDATE'

const statementTimeout = () =>
  Object.assign(new Error('canceling statement due to statement timeout'), { code: '57014' })

/** Records every statement; `failOn` decides which one the server cancels. */
function fakeClient(failOn: (sql: string, afterLockTable: boolean) => boolean) {
  const seen: string[] = []
  const client = {
    query: vi.fn(async (sql: string) => {
      const afterLockTable = seen.some((s) => s.startsWith('LOCK TABLE '))
      seen.push(sql)
      if (failOn(sql, afterLockTable)) throw statementTimeout()
      if (sql.startsWith('SELECT user_id FROM dingtalk_login_repairs')) return { rows: [{ user_id: 'synthetic-user' }] }
      return { rows: [] }
    }),
  }
  return { client, seen }
}

const run = { rollback: rollbackDingTalkRepair, release: releaseDingTalkRepair }

describe('user admission key protocol', () => {
  it('pins raw UTF-8 derivation to a signed int4', () => {
    expect(deriveUserAccessLockKey('synthetic-user')).toBe(497012073)
    expect(deriveUserAccessLockKey('用户')).toBe(-1903445409)
    expect(deriveUserAccessLockKey('synthetic-user ')).not.toBe(deriveUserAccessLockKey('synthetic-user'))
  })

  it('shares the same namespace and user key; a writer takes every distinct key once, in key order, and no row', async () => {
    const client = { query: vi.fn(async () => ({ rows: [{ previous: '0' }] })) }
    await lockUserAccessShared(client, 'synthetic-user')
    expect(client.query).toHaveBeenCalledWith('SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)', [USER_ACCESS_LOCK_NAMESPACE, 497012073])
    client.query.mockClear()
    await declareUserAccess(client, { exclusive: ['synthetic-actor', '用户', 'synthetic-user', 'synthetic-user'] })
    expect(client.query.mock.calls).toEqual([
      // The wait is bounded before the gate, and the timeout found is restored after the last key.
      [expect.stringMatching(/^SELECT setting AS previous,\s+set_config\('lock_timeout', LEAST\(\$1::int, NULLIF\(setting::int, 0\)\)::text, true\)/), [5000]],
      ['SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)', [USER_BATCH_NAMESPACE, 0]],
      ['SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_ACCESS_LOCK_NAMESPACE, -1903445409]],
      ['SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_ACCESS_LOCK_NAMESPACE, 497012073]],
      ['SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_ACCESS_LOCK_NAMESPACE, 889995239]],
      ["SELECT set_config('lock_timeout', $1, true)", ['0']],
    ])
  })

  // The keys step is the
  // declaration now. What this case held for it is still held, by the whole statement list: every
  // distinct key once, in key order, and no row.
  it('the keys step locks no row', async () => {
    const client = { query: vi.fn(async () => ({ rows: [{ previous: '0' }] })) }
    await declareUserAccess(client, { exclusive: ['synthetic-actor', '用户', 'synthetic-user', 'synthetic-user'] })
    expect(client.query.mock.calls).toEqual([
      [expect.stringMatching(/^SELECT setting AS previous,\s+set_config\('lock_timeout', LEAST\(\$1::int, NULLIF\(setting::int, 0\)\)::text, true\)/), [5000]],
      ['SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)', [USER_BATCH_NAMESPACE, 0]],
      ['SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_ACCESS_LOCK_NAMESPACE, -1903445409]],
      ['SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_ACCESS_LOCK_NAMESPACE, 497012073]],
      ['SELECT pg_advisory_xact_lock($1::int4, $2::int4)', [USER_ACCESS_LOCK_NAMESPACE, 889995239]],
      ["SELECT set_config('lock_timeout', $1, true)", ['0']],
    ])
    expect(client.query.mock.calls.filter(([sql]) => /FROM users/.test(String(sql)))).toEqual([])
  })
})

describe('57014 classification around the repair lock phase', () => {
  beforeEach(() => {
    db.transaction.mockReset()
    db.query.mockResolvedValue({ rows: [{ registry: false }] })
  })

  it('rollback: when nobody can tell whether the database serves several organizations, nothing is done', async () => {
    db.query.mockRejectedValue(new Error('connection lost'))
    await expect(run.rollback('synthetic-id', 'synthetic-actor', 'synthetic-digest', 'rollback', 'synthetic-password'))
      .rejects.toThrow(/^DINGTALK_IDENTITY_REPAIR_REFUSED$/)
    expect(db.transaction).not.toHaveBeenCalled()
  })

  it.each(['rollback', 'release'] as const)('%s: a 57014 on the core-table LOCK TABLE is REPAIR_LOCK_BUSY', async (action) => {
    const { client, seen } = fakeClient((sql) => sql.startsWith('LOCK TABLE'))
    db.transaction.mockImplementation(async (fn: (c: unknown) => unknown) => fn(client))
    const pending = run[action]('synthetic-id', 'synthetic-actor', 'synthetic-digest', action, 'synthetic-password')
    await expect(pending).rejects.toThrow(/^REPAIR_LOCK_BUSY$/)
    const error = await pending.catch((e) => e)
    expect(classifyRepairFailure(error)).toEqual({ code: 'REPAIR_LOCK_BUSY', exit: 75 })
    // Nothing after the lock phase ran.
    expect(seen.at(-1)).toMatch(/^LOCK TABLE /)
  })

  it.each(['rollback', 'release'] as const)('%s: a 57014 on the advisory mutex is REPAIR_LOCK_BUSY too', async (action) => {
    const { client, seen } = fakeClient((sql) => sql.includes("hashtext('directory:identity-maintenance')"))
    db.transaction.mockImplementation(async (fn: (c: unknown) => unknown) => fn(client))
    await expect(
      run[action]('synthetic-id', 'synthetic-actor', 'synthetic-digest', action, 'synthetic-password'),
    ).rejects.toThrow(/^REPAIR_LOCK_BUSY$/)
    // The repair waits for the mutex holding its admission keys only: no users row, no table fence.
    expect(seen.filter(sql => sql === 'SELECT pg_advisory_xact_lock($1::int4, $2::int4)')).toHaveLength(2)
    expect(seen.some(sql => /FOR UPDATE/.test(sql))).toBe(false)
    expect(seen.some(sql => sql.startsWith('LOCK TABLE'))).toBe(false)
  })

  it.each(['rollback', 'release'] as const)('%s: a 57014 on a user admission key is REPAIR_LOCK_BUSY too', async (action) => {
    const { client, seen } = fakeClient(sql => sql === 'SELECT pg_advisory_xact_lock($1::int4, $2::int4)')
    db.transaction.mockImplementation(async (fn: (c: unknown) => unknown) => fn(client))
    await expect(
      run[action]('synthetic-id', 'synthetic-actor', 'synthetic-digest', action, 'synthetic-password'),
    ).rejects.toThrow(/^REPAIR_LOCK_BUSY$/)
    expect(seen.some(sql => sql.startsWith('LOCK TABLE'))).toBe(false)
    expect(seen.some(sql => /FOR UPDATE/.test(sql))).toBe(false)
  })

  it.each(['rollback', 'release'] as const)('%s: a 57014 on a row of the declared users, after the table fences, is REPAIR_LOCK_BUSY too', async (action) => {
    const { client, seen } = fakeClient((sql, afterLockTable) => afterLockTable && sql === USER_ROW)
    db.transaction.mockImplementation(async (fn: (c: unknown) => unknown) => fn(client))
    await expect(
      run[action]('synthetic-id', 'synthetic-actor', 'synthetic-digest', action, 'synthetic-password'),
    ).rejects.toThrow(/^REPAIR_LOCK_BUSY$/)
    expect(seen.at(-1)).toBe(USER_ROW)
  })

  it.each(['rollback', 'release'] as const)('%s: the target read before the first lock is read again under the locks; another target ends the run there', async (action) => {
    const seen: string[] = []
    const targets = ['synthetic-user', 'synthetic-other']
    const client = {
      query: vi.fn(async (sql: string) => {
        seen.push(sql)
        if (sql.startsWith('SELECT user_id FROM dingtalk_login_repairs')) return { rows: [{ user_id: targets.shift() }] }
        return { rows: [] }
      }),
    }
    db.transaction.mockImplementation(async (fn: (c: unknown) => unknown) => fn(client))
    await expect(
      run[action]('synthetic-id', 'synthetic-actor', 'synthetic-digest', action, 'synthetic-password'),
    ).rejects.toThrow(/^REPAIR_RECOVERY_SNAPSHOT_CHANGED$/)
    // The second read is the first statement after the rows of the declared users, and the last one.
    expect(seen.at(-1)).toMatch(/^SELECT user_id FROM dingtalk_login_repairs/)
    expect(seen.at(-2)).toBe(USER_ROW)
    expect(targets).toEqual([])
    // The keys taken are those of the target read first and of the operator.
    const keys = client.query.mock.calls.filter(([sql]) => sql === 'SELECT pg_advisory_xact_lock($1::int4, $2::int4)').map(([, params]) => (params as unknown[])[1])
    expect(keys).toEqual([deriveUserAccessLockKey('synthetic-user'), deriveUserAccessLockKey('synthetic-actor')].sort((x, y) => x - y))
  })

  it.each(['rollback', 'release'] as const)(
    '%s: a 57014 on the first statement after the lock phase is not mapped by the module',
    async (action) => {
      // The lock phase ends with the rows of the declared users, taken after the table fences.
      const { client, seen } = fakeClient((sql, afterLockTable) => afterLockTable && sql !== USER_ROW)
      db.transaction.mockImplementation(async (fn: (c: unknown) => unknown) => fn(client))
      const error = await run[action]('synthetic-id', 'synthetic-actor', 'synthetic-digest', action, 'synthetic-password').catch(
        (e) => e,
      )
      expect(error).toMatchObject({ code: '57014', message: 'canceling statement due to statement timeout' })
      expect(classifyRepairFailure(error)).toEqual({ code: 'REPAIR_STATEMENT_TIMEOUT', exit: 1 })
      // All user keys first, then the mutex, then the table fences, then the rows of the same
      // users, then business work.
      expect(seen.some((s) => s.startsWith('LOCK TABLE '))).toBe(true)
      const keyPositions = seen.flatMap((s, i) => s === 'SELECT pg_advisory_xact_lock($1::int4, $2::int4)' ? [i] : [])
      const rowPositions = seen.flatMap((s, i) => s === USER_ROW ? [i] : [])
      const mutex = seen.findIndex((s) => s.includes("hashtext('directory:identity-maintenance')"))
      const fences = seen.findIndex((s) => s.startsWith('LOCK TABLE '))
      expect(keyPositions).toHaveLength(2)
      expect(rowPositions).toHaveLength(2)
      expect(Math.max(...keyPositions)).toBeLessThan(mutex)
      expect(mutex).toBeLessThan(fences)
      expect(fences).toBeLessThan(Math.min(...rowPositions))
      // No row of any table is locked before the fences.
      expect(seen.slice(0, fences).filter((s) => /FOR UPDATE|FOR SHARE/.test(s))).toEqual([])
      // The statement that failed is the first one after the last of these rows.
      expect(seen.length - 1).toBe(Math.max(...rowPositions) + 1)
      expect(seen.at(-1)).not.toMatch(/FOR UPDATE|^LOCK TABLE|pg_advisory_xact_lock/)
      // The rows are those of the same users, each once, in id order, and no key is taken with them.
      const rowCalls = client.query.mock.calls.filter((call) => call[0] === USER_ROW)
      expect(rowCalls.map((call) => (call as unknown[])[1])).toEqual([['synthetic-actor'], ['synthetic-user']])
      expect(seen.slice(fences).filter((s) => /pg_advisory_xact_lock/.test(s))).toEqual([])
    },
  )

  it('a repair whose actor is its target takes that key once and that row once', async () => {
    const { client, seen } = fakeClient((sql, afterLockTable) => afterLockTable && sql !== USER_ROW)
    db.transaction.mockImplementation(async (fn: (c: unknown) => unknown) => fn(client))
    await run.rollback('synthetic-id', 'synthetic-user', 'synthetic-digest', 'rollback', 'synthetic-password').catch((e) => e)
    expect(seen.filter((s) => s === 'SELECT pg_advisory_xact_lock($1::int4, $2::int4)')).toHaveLength(1)
    const rowCalls = client.query.mock.calls.filter((call) => call[0] === USER_ROW)
    expect(rowCalls.map((call) => (call as unknown[])[1])).toEqual([['synthetic-user']])
  })
})

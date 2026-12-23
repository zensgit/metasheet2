import { describe, expect, it, vi } from 'vitest'
import {
  acquireExclusiveUserBatchGate,
  declareUserAccess,
  deriveUserAccessLockKey,
  requireDeclaredForWrite,
  USER_ACCESS_LOCK_NAMESPACE,
  USER_BATCH_GATE_KEY,
  USER_BATCH_NAMESPACE,
  USER_BATCH_SYNC_LEASE_NAMESPACE,
} from '../../src/auth/user-access-lock'
import { currentUserAccessBatchGate, currentUserAccessScope } from '../../src/auth/user-access-scope'
import { exclusiveUserBatchTransaction, userAccessTransaction, type UserAccessTransactionClient } from '../../src/auth/user-access-transaction'

const exclusive = 'SELECT pg_advisory_xact_lock($1::int4, $2::int4)'
const shared = 'SELECT pg_advisory_xact_lock_shared($1::int4, $2::int4)'
const userKeys = [USER_ACCESS_LOCK_NAMESPACE, deriveUserAccessLockKey('user-one')]
const gateKeys = [USER_BATCH_NAMESPACE, USER_BATCH_GATE_KEY]
const limits = () => ({
  deadlineAt: Date.now() + 5_000,
  gateBudgetMs: 2_000,
  stageReadTimeoutMs: 100,
  maxLeaseWaiters: 2,
})

function checkout(results: { stage?: number; held?: boolean; waiting?: number; afterHandler?: () => void; now?: () => number } = {}) {
  const query = vi.fn(async (sql: string, _params?: unknown[]) => {
    if (sql.includes('count(*)::int AS waiting')) return { rows: [{ waiting: results.waiting ?? 0 }] }
    if (sql.includes('AS held')) return { rows: [{ held: results.held ?? true }] }
    if (sql.includes('SELECT stage FROM ')) return { rows: [{ stage: results.stage ?? 2 }] }
    if (sql.includes('to_regclass')) return { rows: [{ readable: true }] }
    if (sql.includes('pg_catalog.pg_settings')) {
      return { rows: [{ name: 'lock_timeout', previous: '0' }, { name: 'statement_timeout', previous: '0' }] }
    }
    return { rows: [] }
  })
  const client = { query, __rawClient: { connection: { stream: { destroy: vi.fn() } } } } as unknown as UserAccessTransactionClient
  const committed = vi.fn()
  const seams = {
    transaction: async <Value>(handler: (transactionClient: UserAccessTransactionClient) => Promise<Value>) => {
      try {
        const result = await handler(client)
        committed()
        return result
      } finally {
        results.afterHandler?.()
      }
    },
    query: vi.fn(),
    now: results.now ?? Date.now,
    sleep: vi.fn(),
  }
  const run = <Value>(work: (transactionClient: UserAccessTransactionClient) => Promise<Value>) =>
    userAccessTransaction(work, {}, seams)
  const batchRun = <Value>(work: (transactionClient: UserAccessTransactionClient) => Promise<Value>) =>
    exclusiveUserBatchTransaction(work, limits(), seams)
  return { client, query, run, batchRun, committed }
}

const lockWrites = (calls: Parameters<ReturnType<typeof checkout>['query']>[]) =>
  calls.filter(([sql]) => sql === exclusive || sql === shared)

describe('the exclusive stage-two batch gate', () => {
  it('gets the lease before the gate, reads stage in a savepoint, and witnesses before omitting user keys', async () => {
    const { query, batchRun } = checkout()
    await batchRun(async (client) => {
      await client.query('SAVEPOINT synthetic_caller')
      await client.query('ROLLBACK TO SAVEPOINT synthetic_caller')
      await declareUserAccess(client, { exclusive: ['user-one'] }, { complete: true })
      expect(() => requireDeclaredForWrite(['user-one'])).not.toThrow()
      await declareUserAccess(client, { exclusive: ['user-one'] })
    })
    expect(lockWrites(query.mock.calls)).toEqual([
      [exclusive, [USER_BATCH_SYNC_LEASE_NAMESPACE, 0]],
      [exclusive, gateKeys],
    ])
    expect(query.mock.calls[0]).toEqual(['SET TRANSACTION ISOLATION LEVEL READ COMMITTED'])
    expect(query.mock.calls.findIndex(([sql]) => sql === 'SAVEPOINT synthetic_caller')).toBeGreaterThan(query.mock.calls.findIndex(([sql]) => sql.startsWith('RELEASE SAVEPOINT metasheet_')))
    expect(query.mock.calls.findIndex(([sql]) => sql.startsWith('SAVEPOINT'))).toBeGreaterThan(query.mock.calls.findIndex(([sql, args]) => sql === exclusive && args?.[0] === USER_BATCH_NAMESPACE))
    expect(query.mock.calls.filter(([sql]) => sql.includes('AS held'))).toEqual([
      [expect.stringContaining("pid = pg_catalog.pg_backend_pid() AND granted AND mode = 'ExclusiveLock'"), gateKeys],
    ])
  })

  it.each([false, true])('clears a verified exemption before the pool can reuse the same checkout (rollback=%s)', async (rollback) => {
    const afterHandler = vi.fn(() => {
      expect(currentUserAccessBatchGate()).toMatchObject({ client: undefined, omitKeys: undefined, witness: undefined })
    })
    const { query, run, batchRun } = checkout({ afterHandler })
    const first = batchRun(async (client) => {
      await declareUserAccess(client, { exclusive: ['user-one'] })
      if (rollback) throw new Error('synthetic rollback')
    })
    if (rollback) await expect(first).rejects.toThrow('synthetic rollback')
    else await first
    expect(afterHandler).toHaveBeenCalledTimes(1)
    query.mockClear()
    await run((client) => declareUserAccess(client, { exclusive: ['user-one'] }))
    expect(lockWrites(query.mock.calls)).toEqual([[shared, gateKeys], [exclusive, userKeys]])
    expect(query.mock.calls.some(([sql]) => sql.includes('AS held') || sql.includes('protocol_stage_transitions'))).toBe(false)
  })

  it('keeps a different client on ordinary locks without borrowing the owner ledger or witness', async () => {
    const primary = checkout()
    const foreign = checkout()
    await primary.batchRun(async () => {
      await declareUserAccess(foreign.client, { exclusive: ['user-one'] })
      expect(currentUserAccessScope()?.keys.has(userKeys[1])).toBe(false)
    })
    expect(lockWrites(foreign.query.mock.calls)).toEqual([[shared, gateKeys], [exclusive, userKeys]])
    expect(primary.query.mock.calls.some(([sql]) => sql.includes('AS held'))).toBe(false)
  })

  it('cannot commit if the database witness fails, even if the caller catches the error', async () => {
    const { query, batchRun } = checkout({ held: false })
    await expect(batchRun(async (client) => {
      await expect(declareUserAccess(client, { exclusive: ['user-one'] })).rejects.toThrow('not held by this backend')
    })).rejects.toThrow('not held by this backend')
    expect(query.mock.calls.filter(([sql]) => sql.includes('AS held'))).toHaveLength(1)
    expect(lockWrites(query.mock.calls)).toHaveLength(2)
  })

  it('refuses a stale pre-read on the exclusive path, without issuing any user key or witness', async () => {
    const { query, batchRun } = checkout({ stage: 1 })
    const work = vi.fn()
    await expect(batchRun(work)).rejects.toMatchObject({ code: 'USER_ACCESS_BATCH_STAGE_CHANGED' })
    expect(work).not.toHaveBeenCalled()
    expect(lockWrites(query.mock.calls)).toHaveLength(2)
    expect(query.mock.calls.some(([sql]) => sql.includes('AS held'))).toBe(false)
  })

  it('refuses a full wait queue before any lock, and refuses an unowned checkout before SQL', async () => {
    const { query, batchRun, client } = checkout({ waiting: 2 })
    await expect(acquireExclusiveUserBatchGate(client, limits())).rejects.toThrow('must be first')
    expect(query).not.toHaveBeenCalled()
    await expect(batchRun(vi.fn())).rejects.toThrow('queue unavailable')
    expect(query).toHaveBeenCalledTimes(2)
    expect(lockWrites(query.mock.calls)).toEqual([])
  })

  it('refuses an upgrade after shared admission without issuing another lock', async () => {
    const { query, run } = checkout()
    await expect(run(async (client) => {
      await declareUserAccess(client, { exclusive: ['user-one'] })
      await expect(acquireExclusiveUserBatchGate(client, limits())).rejects.toThrow('must be first')
    })).rejects.toThrow('must be first')
    expect(lockWrites(query.mock.calls)).toEqual([[shared, gateKeys], [exclusive, userKeys]])
  })

  it('refuses to start the exclusive lane after caller SQL even if no user keys were declared', async () => {
    const { query, run } = checkout()
    await expect(run(async (client) => {
      await client.query('SELECT synthetic_caller_lock')
      await acquireExclusiveUserBatchGate(client, limits())
    })).rejects.toThrow('must be first')
    expect(query.mock.calls).toEqual([['SELECT synthetic_caller_lock']])
  })

  it('does not hand the batch to COMMIT after its absolute deadline even before timer delivery', async () => {
    let overDeadline = false
    const { batchRun, committed } = checkout({ now: () => Date.now() + (overDeadline ? 10_000 : 0) })
    await expect(batchRun(async () => {
      overDeadline = true
      return 'too late'
    })).rejects.toMatchObject({ code: 'USER_ACCESS_BUSY' })
    expect(committed).not.toHaveBeenCalled()
  })
})

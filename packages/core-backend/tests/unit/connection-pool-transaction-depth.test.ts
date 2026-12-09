import type { Pool, PoolClient, QueryResult } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { ConnectionPool, poolManager } from '../../src/integration/db/connection-pool'
import { coreMetrics } from '../../src/integration/metrics/metrics'
import { Logger } from '../../src/core/logger'
import { listTaskListItems } from '../../src/services/task-list-records'
import { assertKeyCustodyCallOutsideTransaction } from '../../src/multitable/recovery-archive-crypto'

const pools: Array<{ connectionPool: ConnectionPool; originalPool: Pool }> = []

afterEach(async () => {
  for (const { connectionPool, originalPool } of pools.splice(0)) {
    connectionPool.stopMetricsCollection()
    await originalPool.end()
  }
})

describe('ConnectionPool transaction depth', () => {
  it('expires each checkout marker before returning even when the same client is reused', async () => {
    const client = fakeClient()
    const connectionPool = createPoolWithFakeClients(client)
    let first: (() => boolean) | undefined
    vi.mocked(client.release).mockImplementationOnce(() => {
      expect(first?.()).toBe(false)
    })
    await connectionPool.transaction(async (checkout) => {
      first = checkout.__isBorrowed
      expect(first?.()).toBe(true)
    })
    await connectionPool.transaction(async (checkout) => {
      expect(checkout.__rawClient).toBe(client)
      expect(checkout.__isBorrowed()).toBe(true)
      expect(first?.()).toBe(false)
    })
    expect(client.release).toHaveBeenCalledTimes(2)
  })

  it.each(['COMMIT', 'ROLLBACK'] as const)('keeps the checkout borrowed through %s', async (completion) => {
    let isBorrowed: (() => boolean) | undefined
    const observed: Array<boolean | undefined> = []
    const client = fakeClient(undefined, (statement) => {
      if (statement === completion) observed.push(isBorrowed?.())
    })
    const failure = new Error('business operation refused')
    const operation = createPoolWithFakeClients(client).transaction(async (checkout) => {
      isBorrowed = checkout.__isBorrowed
      if (completion === 'ROLLBACK') throw failure
      return 'committed'
    })
    if (completion === 'ROLLBACK') await expect(operation).rejects.toBe(failure)
    else await expect(operation).resolves.toBe('committed')
    expect(observed).toEqual([true])
    expect(isBorrowed?.()).toBe(false)
  })

  it('isolates concurrent async contexts and restores zero outside transactions', async () => {
    const connectionPool = createPoolWithFakeClients()
    const probe = connectionPool.transactionDepthProbe
    const aEntered = deferred<void>()
    const sampleA = deferred<void>()
    const aSampled = deferred<void>()
    const nestedEntered = deferred<void>()
    const releaseNested = deferred<void>()

    expect(probe.currentTransactionDepth()).toBe(0)
    expect(() => assertKeyCustodyCallOutsideTransaction(probe)).not.toThrow()
    expect(Object.isFrozen(probe)).toBe(true)

    const transactionA = connectionPool.transaction(async () => {
      expect(probe.currentTransactionDepth()).toBe(1)
      expect(() => assertKeyCustodyCallOutsideTransaction(probe)).toThrow(
        'RECOVERY_ARCHIVE_CRYPTO_KEY_CUSTODY_CALL_IN_TRANSACTION',
      )
      aEntered.resolve()
      await sampleA.promise
      expect(probe.currentTransactionDepth()).toBe(1)
      aSampled.resolve()
    })
    await aEntered.promise
    expect(probe.currentTransactionDepth()).toBe(0)

    const transactionB = connectionPool.transaction(async () => {
      expect(probe.currentTransactionDepth()).toBe(1)
      await connectionPool.transaction(async () => {
        expect(probe.currentTransactionDepth()).toBe(2)
        nestedEntered.resolve()
        await releaseNested.promise
        expect(probe.currentTransactionDepth()).toBe(2)
      })
      expect(probe.currentTransactionDepth()).toBe(1)
    })
    await nestedEntered.promise

    expect(probe.currentTransactionDepth()).toBe(0)
    sampleA.resolve()
    await aSampled.promise
    releaseNested.resolve()
    await Promise.all([transactionA, transactionB])

    expect(probe.currentTransactionDepth()).toBe(0)
  })

  it('reports zero to async work that outlives its transaction', async () => {
    const connectionPool = createPoolWithFakeClients()
    const probe = connectionPool.transactionDepthProbe
    const runDetached = deferred<void>()
    const detachedObserved = deferred<void>()
    let detachedDepth = -1

    await connectionPool.transaction(async () => {
      expect(probe.currentTransactionDepth()).toBe(1)
      void runDetached.promise.then(() => {
        detachedDepth = probe.currentTransactionDepth()
        detachedObserved.resolve()
      })
    })

    runDetached.resolve()
    await detachedObserved.promise
    expect(detachedDepth).toBe(0)
    expect(probe.currentTransactionDepth()).toBe(0)
  })

  it('returns committed results and releases the confirmed connection once', async () => {
    const client = fakeClient()
    const connectionPool = createPoolWithFakeClients(client)
    const probe = connectionPool.transactionDepthProbe

    await expect(connectionPool.transaction(async () => {
      expect(probe.currentTransactionDepth()).toBe(1)
      return 'committed'
    })).resolves.toBe('committed')

    expect(vi.mocked(client.query).mock.calls.map(([statement]) => statement)).toEqual(['BEGIN', 'COMMIT'])
    expect(client.release).toHaveBeenCalledTimes(1)
    expect(client.release).toHaveBeenCalledWith()
    expect(probe.currentTransactionDepth()).toBe(0)
  })

  it('preserves the business error after confirmed rollback and releases once', async () => {
    const client = fakeClient()
    const connectionPool = createPoolWithFakeClients(client)
    const probe = connectionPool.transactionDepthProbe
    const failure = new Error('business operation refused')

    await expect(connectionPool.transaction(async () => {
      expect(probe.currentTransactionDepth()).toBe(1)
      throw failure
    })).rejects.toBe(failure)

    expect(vi.mocked(client.query).mock.calls.map(([statement]) => statement)).toEqual(['BEGIN', 'ROLLBACK'])
    expect(client.release).toHaveBeenCalledTimes(1)
    expect(client.release).toHaveBeenCalledWith()
    expect(probe.currentTransactionDepth()).toBe(0)
  })

  it.each([
    ['rejection', new Error('rollback refused')],
    ['timeout', new Error('Query read timeout')],
  ] as const)('discards an unconfirmed connection while preserving the business error (%s)', async (_label, rollbackFailure) => {
    const client = fakeClient(rollbackFailure)
    const connectionPool = createPoolWithFakeClients(client)
    const probe = connectionPool.transactionDepthProbe
    const failure = new Error('business operation refused')

    await expect(connectionPool.transaction(async () => {
      expect(probe.currentTransactionDepth()).toBe(1)
      throw failure
    })).rejects.toBe(failure)

    expect(vi.mocked(client.query).mock.calls.map(([statement]) => statement)).toEqual(['BEGIN', 'ROLLBACK'])
    expect(client.release).toHaveBeenCalledTimes(1)
    expect(client.release).toHaveBeenCalledWith(true)
    expect(probe.currentTransactionDepth()).toBe(0)
  })
})

describe('task page snapshot rollback and observation', () => {
  it.each([
    [null, 404, 'NOT_FOUND', '1999', true],
    ['read', 422, 'INVALID_LIMIT', '2000', false],
  ] as const)('rolls back a refused page (%s), releases its reader and times only membership', async (role, status, code, threshold, slow) => {
    vi.stubEnv('DB_SLOW_MS', threshold)
    const client = fakeClient()
    const connectionPool = createPoolWithFakeClients(client)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const histogram = vi.spyOn(coreMetrics, 'histogram')
    const increment = vi.spyOn(coreMetrics, 'increment')
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    const get = vi.spyOn(poolManager, 'get').mockReturnValue(connectionPool)
    const statements: string[] = []
    const query = vi.fn(async (statement: string | { text: string }) => {
      const text = typeof statement === 'string' ? statement : statement.text
      statements.push(text)
      if (text.includes('FROM task_lists WHERE')) {
        clock.mockReturnValue(3000)
        return { rows: [{ my_role: role, created_by: 'snapshot_creator' }] }
      }
      return { rows: [] }
    })
    Object.assign(client, { query })
    try {
      await expect(listTaskListItems({
        actorId: 'snapshot_reader', orgId: 'snapshot_org', listId: 'tlst_snapshot', query: { limit: '0' },
      })).rejects.toMatchObject({ status, code })
      expect(statements).toEqual([
        'BEGIN', 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
        expect.stringContaining('FROM task_lists WHERE'), 'ROLLBACK',
      ])
      expect(client.release).toHaveBeenCalledTimes(1)
      expect(client.release).toHaveBeenCalledWith()
      const label = { pool: 'main' }
      expect(histogram.mock.calls).toEqual([
        ['db_query_duration_ms', 2000, label],
      ])
      expect(increment.mock.calls).toEqual(slow ? [['db_slow_queries_total', label]] : [])
      expect(warn.mock.calls).toEqual(slow ? [['Slow query: 2000ms - task-list.items']] : [])
    } finally {
      get.mockRestore()
      warn.mockRestore()
      increment.mockRestore()
      histogram.mockRestore()
      clock.mockRestore()
      vi.unstubAllEnvs()
    }
  })
})

function createPoolWithFakeClients(client?: PoolClient): ConnectionPool {
  const connectionPool = new ConnectionPool({ name: 'transaction-depth-test', slowQueryMs: 500 })
  const originalPool = connectionPool.getInternalPool()
  const fakePool = {
    connect: vi.fn(async () => client ?? fakeClient()),
  }
  Object.defineProperty(connectionPool, 'pool', {
    configurable: true,
    value: fakePool,
    writable: true,
  })
  pools.push({ connectionPool, originalPool })
  return connectionPool
}

function fakeClient(rollbackFailure?: Error, onStatement?: (statement: string) => void): PoolClient {
  const result: QueryResult = {
    command: '',
    rowCount: 0,
    oid: 0,
    rows: [],
    fields: [],
  }
  return {
    query: vi.fn(async (statement: string) => {
      onStatement?.(statement)
      if (statement === 'ROLLBACK' && rollbackFailure) throw rollbackFailure
      return result
    }),
    release: vi.fn(),
  } as unknown as PoolClient
}

function deferred<T>(): {
  promise: Promise<T>
  resolve: (value?: T) => void
} {
  let resolve!: (value?: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done as typeof resolve
  })
  return { promise, resolve }
}

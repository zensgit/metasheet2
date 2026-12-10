import type { PoolClient } from 'pg'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Logger } from '../../src/core/logger'
import { poolManager } from '../../src/integration/db/connection-pool'
import { coreMetrics } from '../../src/integration/metrics/metrics'
import { listTaskListItems } from '../../src/services/task-list-records'

const listPage = { actorId: 'snapshot_reader', orgId: 'snapshot_org', listId: 'tlst_snapshot' }
const label = { pool: 'main' }

function captureMembershipRead(membership: () => { rows: unknown[] }) {
  const statements: string[] = []
  const client = {
    query: async (query: string | { text: string }) => {
      const sql = typeof query === 'string' ? query : query.text
      statements.push(sql)
      if (sql.includes('FROM task_lists WHERE')) return membership()
      return { rows: [] }
    },
    release: vi.fn(),
  }
  const pool = poolManager.get().getInternalPool()
  vi.spyOn(pool, 'connect').mockImplementation(async () => client as unknown as PoolClient)
  return { statements, release: client.release }
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.unstubAllEnvs()
})

describe('task page snapshot rollback and observation', () => {
  it.each([
    [null, 404, 'NOT_FOUND', '1999', true],
    ['read', 422, 'INVALID_LIMIT', '2000', false],
  ] as const)('rolls back a refused page (%s), releases its reader and times only membership', async (role, status, code, threshold, slow) => {
    vi.stubEnv('DB_SLOW_MS', threshold)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1000)
    const histogram = vi.spyOn(coreMetrics, 'histogram')
    const increment = vi.spyOn(coreMetrics, 'increment')
    const warn = vi.spyOn(Logger.prototype, 'warn').mockImplementation(() => {})
    const { statements, release } = captureMembershipRead(() => {
      clock.mockReturnValue(3000)
      return { rows: [{ my_role: role, created_by: 'snapshot_creator' }] }
    })

    await expect(listTaskListItems({ ...listPage, query: { limit: '0' } })).rejects.toMatchObject({ status, code })
    expect(statements).toEqual([
      'BEGIN', 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
      expect.stringContaining('FROM task_lists WHERE'), 'ROLLBACK',
    ])
    expect(release.mock.calls).toEqual([[]])
    expect(histogram.mock.calls.filter(([name]) => name === 'db_query_duration_ms')).toEqual([
      ['db_query_duration_ms', 2000, label],
    ])
    expect(increment.mock.calls.filter(([name]) => name === 'db_slow_queries_total')).toEqual(
      slow ? [['db_slow_queries_total', label]] : [],
    )
    expect(increment.mock.calls.filter(([name]) => name === 'db_query_errors_total')).toEqual([])
    expect(warn.mock.calls.filter(([message]) => message.startsWith('Slow query:') && message.endsWith(' - task-list.items'))).toEqual(
      slow ? [['Slow query: 2000ms - task-list.items']] : [],
    )
  })

  it('counts one rejected membership query, rethrows its error, rolls back and releases the reader once', async () => {
    const failure = new Error('membership query failed')
    const increment = vi.spyOn(coreMetrics, 'increment')
    const { statements, release } = captureMembershipRead(() => { throw failure })

    await expect(listTaskListItems({ ...listPage, query: {} })).rejects.toBe(failure)
    expect(statements).toEqual([
      'BEGIN', 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
      expect.stringContaining('FROM task_lists WHERE'), 'ROLLBACK',
    ])
    expect(release.mock.calls).toEqual([[]])
    expect(increment.mock.calls.filter(([name]) => name === 'db_query_errors_total')).toEqual([
      ['db_query_errors_total', label],
    ])
  })
})

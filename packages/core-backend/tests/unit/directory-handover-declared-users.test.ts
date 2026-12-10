/**
 * The handover and the users it declared: a version row is taken only for a user the transaction
 * declared as its first lock. No database: the transaction runs over a client that records what
 * it is asked and answers the statements of the lock phase.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const pgMocks = vi.hoisted(() => ({
  query: vi.fn(),
  transaction: vi.fn(),
}))

vi.mock('../../src/db/pg', () => ({
  query: pgMocks.query,
  transaction: pgMocks.transaction,
}))

import { configureUserAccessBatchCapacity, resetUserAccessBatchCapacityForTests } from '../../src/auth/user-access-capacity'
import { applyDirectoryHandover } from '../../src/directory/controlled-handover'
import { TEST_USER_ACCESS_BATCH_CAPACITY } from '../helpers/user-access-capacity'

const SOURCE = '11111111-1111-4111-8111-111111111111'
const TARGET = '22222222-2222-4222-8222-222222222222'
const ACTOR = 'operator-1'
const LINKED = /^SELECT DISTINCT l\.local_user_id FROM directory_account_links l/
const VERSION_ROW = /^INSERT INTO subject_authorization_versions/
const FENCES = /^LOCK TABLE users, user_roles,/

class StopHere extends Error {}

/** Every transaction over its own recording client; `linkedInside` answers the read under the locks. */
function wire(linkedBefore: string[][], linkedInside: string[][]) {
  const transactions: Array<Array<{ sql: string; params: unknown[] | undefined }>> = []
  let reads = 0
  pgMocks.query.mockImplementation(async (statement: string) => {
    const sql = statement.replace(/\s+/g, ' ').trim()
    if (LINKED.test(sql)) {
      const users = linkedBefore[Math.min(reads, linkedBefore.length - 1)]
      reads += 1
      return { rows: users.map((id) => ({ local_user_id: id })), rowCount: users.length }
    }
    return { rows: [], rowCount: 0 }
  })
  pgMocks.transaction.mockImplementation(async (handler: (client: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) => {
    const issued: Array<{ sql: string; params: unknown[] | undefined }> = []
    const index = transactions.push(issued) - 1
    return handler({
      query: async (statement: string, params?: unknown[]) => {
        const sql = statement.replace(/\s+/g, ' ').trim()
        issued.push({ sql, params })
        if (/set_config\(/.test(sql)) return { rows: [{ previous: '0' }], rowCount: 1 }
        if (LINKED.test(sql)) {
          const users = linkedInside[Math.min(index, linkedInside.length - 1)]
          return { rows: users.map((id) => ({ local_user_id: id })), rowCount: users.length }
        }
        // The lock phase is all this file looks at: the transaction is ended at the fences.
        if (FENCES.test(sql)) throw new StopHere()
        return { rows: [], rowCount: 0 }
      },
    })
  })
  return transactions
}

describe('a handover takes a version row only for a user it declared', () => {
  beforeEach(() => {
    pgMocks.query.mockReset()
    pgMocks.transaction.mockReset()
    configureUserAccessBatchCapacity(TEST_USER_ACCESS_BATCH_CAPACITY)
  })
  afterEach(() => {
    resetUserAccessBatchCapacityForTests()
  })

  it('a user linked after the users were read for the declaration stops the transaction before any version row is taken; the handover is planned once more, and then the version rows of every declared user are taken in one sorted statement before the fences', async () => {
    // Read before the first transaction: one linked user. Under the locks of that transaction: two.
    // The second plan reads both.
    const transactions = wire([['user-a'], ['user-a', 'user-late']], [['user-a', 'user-late'], ['user-a', 'user-late']])

    await expect(applyDirectoryHandover({ sourceIntegrationId: SOURCE, targetIntegrationId: TARGET }, 'synthetic-digest', ACTOR)).rejects.toBeInstanceOf(StopHere)

    expect(transactions).toHaveLength(2)
    const [first, second] = transactions
    // The first transaction read the linked users under its locks, and issued nothing after that:
    // no version row, of any user, and no fence.
    expect(first.filter(({ sql }) => VERSION_ROW.test(sql))).toEqual([])
    expect(first.filter(({ sql }) => FENCES.test(sql))).toEqual([])
    expect(LINKED.test(first.at(-1)!.sql)).toBe(true)
    // The second one declared all three, and then took their version rows, sorted, before the fences.
    const versionRows = second.flatMap(({ sql, params }, index) => (VERSION_ROW.test(sql) ? [{ index, params }] : []))
    expect(versionRows.map(({ params }) => params)).toEqual([[[ACTOR, 'user-a', 'user-late']]])
    expect(versionRows[0].index).toBeLessThan(second.findIndex(({ sql }) => FENCES.test(sql)))
  })
})

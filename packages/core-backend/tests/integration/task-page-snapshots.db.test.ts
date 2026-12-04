import '../helpers/assert-rbac-optional-off'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { runSourceMutant } from '../helpers/task-m4-fixtures'
import { observeTaskPage } from '../helpers/task-page-snapshot-probe'

if (process.env.EXPECT_DB !== '1') throw new Error('task-page-snapshots.db.test.ts requires EXPECT_DB=1')

const records = fileURLToPath(new URL('../../src/services/task-records.ts', import.meta.url))
const lists = fileURLToPath(new URL('../../src/services/task-list-records.ts', import.meta.url))
const probe = new URL('../helpers/task-page-snapshot-probe.ts', import.meta.url).href

describe('task page snapshots across two PostgreSQL sessions', () => {
  it('the read member sees only the original list page when its membership and the list change together', async () => {
    expect(await observeTaskPage('named', { changeMembership: true })).toEqual({
      rows: 1, total: 1, currentCount: 2, containsOriginal: true, membershipInTransaction: true, unavailableAfterRemoval: true,
    })
  })

  it('the 100-row personal page and total of 101 agree across a committed soft deletion', async () => {
    expect(await observeTaskPage('personal')).toEqual({
      rows: 100, total: 101, currentCount: 100, containsOriginal: true, membershipInTransaction: false, unavailableAfterRemoval: false,
    })
  })

  it('detects statement-level snapshots on both pages', () => {
    runSourceMutant(records, 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY',
      'SET TRANSACTION ISOLATION LEVEL READ COMMITTED READ ONLY', `
        const { observeTaskPage } = await import(${JSON.stringify(probe)})
        const named = await observeTaskPage('named')
        const personal = await observeTaskPage('personal')
        // The blocked SELECT may already have its statement snapshot. Its following count starts after commit.
        if (named.total !== 2 || !named.containsOriginal || !named.membershipInTransaction ||
            personal.rows !== 100 || personal.total !== 100 || !personal.containsOriginal) {
          throw Error('SNAPSHOT_ISOLATION_CONTROL_INCONCLUSIVE')
        }
        process.exit(0)
      `, {}, { unique: true })
  }, 120000)

  it('detects a membership read moved outside the transaction even on the same pooled connection', () => {
    const original = [
      '  return withTaskReadSnapshot(async (db) => {',
      '    const list = await loadMemberList(db, input)',
      "    assertListAction(list, input.actorId, 'view')",
    ].join('\n')
    const outside = [
      '  const list = await loadMemberList(plainDb, input)',
      "  assertListAction(list, input.actorId, 'view')",
      '  return withTaskReadSnapshot(async (db) => {',
    ].join('\n')
    runSourceMutant(lists, original, outside, `
      const { observeTaskPage } = await import(${JSON.stringify(probe)})
      const named = await observeTaskPage('named')
      if (named.membershipInTransaction || !named.containsOriginal || named.currentCount !== 2) {
        throw Error('SNAPSHOT_MEMBERSHIP_CONTROL_INCONCLUSIVE')
      }
      process.exit(0)
    `, {}, { unique: true })
  }, 120000)
})

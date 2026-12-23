import { describe, expect, it, vi } from 'vitest'
import {
  readUserAccessProtocolStageAhead,
  readUserAccessProtocolStageInTransaction,
} from '../../src/auth/user-access-protocol-stage'

const savepoint = 'SAVEPOINT metasheet_user_access_stage_read'
const rollback = 'ROLLBACK TO SAVEPOINT metasheet_user_access_stage_read'
const release = 'RELEASE SAVEPOINT metasheet_user_access_stage_read'
const read = 'SELECT stage FROM metasheet_enablement.protocol_stage_transitions ORDER BY version DESC LIMIT 1'
const previous = { rows: [{ name: 'lock_timeout', previous: '75' }, { name: 'statement_timeout', previous: '0' }] }
const access = { rows: [{ readable: true }] }
const empty = { rows: [] }

describe('the user access writer stage read', () => {
  it('pre-reads in one separate query and treats error, absent and malformed as stage one', async () => {
    const query = vi.fn().mockResolvedValueOnce({ rows: [{ stage: 2 }] })
      .mockRejectedValueOnce(new Error('unavailable')).mockResolvedValueOnce(empty)
      .mockResolvedValueOnce({ rows: [{ stage: '2' }] })
    for (const expected of [2, 1, 1, 1]) {
      await expect(readUserAccessProtocolStageAhead(query)).resolves.toBe(expected)
    }
    expect(query.mock.calls).toEqual([[read], [read], [read], [read]])
  })

  it.each([
    { readable: false, stage: 2, expected: 1, reads: 0 },
    { readable: true, stage: undefined, expected: 1, reads: 1 },
    { readable: true, stage: '2', expected: 1, reads: 1 },
    { readable: true, stage: 1, expected: 1, reads: 1 },
    { readable: true, stage: 2, expected: 2, reads: 1 },
  ])('restores the original limits on release (readable=$readable, stage=$stage)', async ({ readable, stage, expected, reads }) => {
    const query = vi.fn(async (sql: string, _args?: unknown[]) => {
      if (sql.includes('pg_settings')) return previous
      if (sql.includes('to_regclass')) return { rows: [{ readable }] }
      if (sql === read && stage !== undefined) return { rows: [{ stage }] }
      return empty
    })
    await expect(readUserAccessProtocolStageInTransaction({ query }, 50)).resolves.toBe(expected)
    const calls = query.mock.calls
    expect(calls[0]).toEqual([savepoint])
    expect(calls[1][0]).toContain('LEAST($1::int, NULLIF(setting::int, 0))')
    expect(calls[1][1]).toEqual([50])
    expect(calls[2][0]).toContain("has_table_privilege(table_oid, 'SELECT')")
    expect(calls.filter(([sql]) => sql === read)).toHaveLength(reads)
    expect(calls.slice(-2)).toEqual([
      [expect.stringContaining("set_config('lock_timeout', $1, true)"), ['75', '0']],
      [release],
    ])
  })

  it.each(['pg_settings', 'to_regclass', 'SELECT stage', "set_config('lock_timeout'"])(
    'clears the savepoint error and permits a later write when %s fails',
    async (failingStatement) => {
      let aborted = false
      const query = vi.fn(async (sql: string) => {
        if (sql === rollback) { aborted = false; return empty }
        if (aborted) throw new Error('transaction aborted')
        if (sql.includes(failingStatement)) { aborted = true; throw new Error('read unavailable') }
        if (sql.includes('pg_settings')) return previous
        if (sql.includes('to_regclass')) return access
        if (sql === read) return { rows: [{ stage: 2 }] }
        return empty
      })
      await expect(readUserAccessProtocolStageInTransaction({ query }, 50)).resolves.toBe(1)
      expect(query.mock.calls.slice(-2)).toEqual([[rollback], [release]])
      await expect(query('later write')).resolves.toBe(empty)
    },
  )

  it('does not pretend the transaction can continue if the savepoint cannot be recovered', async () => {
    const disconnected = new Error('connection ended')
    const query = vi.fn().mockResolvedValueOnce(empty).mockRejectedValue(disconnected)
    await expect(readUserAccessProtocolStageInTransaction({ query }, 50)).rejects.toBe(disconnected)
    expect(query.mock.calls.slice(-1)).toEqual([[rollback]])
  })

  it.each([0, -1, 1.5, Number.POSITIVE_INFINITY])('rejects an invalid budget %s before a statement', async (budget) => {
    const query = vi.fn()
    await expect(readUserAccessProtocolStageInTransaction({ query }, budget)).rejects.toBeInstanceOf(RangeError)
    expect(query).not.toHaveBeenCalled()
  })
})

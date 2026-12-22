import { describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { assertFrozenTimezones, readFrozenTimezones } = require('../../../../plugins/plugin-attendance/lib/attendance-timezone-companion-store.cjs')

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}
const trxWith = (rows: Array<Record<string, unknown>>) => ({ query: vi.fn(async (_sql: string, _values: unknown[]) => rows) })

describe('readFrozenTimezones', () => {
  it('reads the frozen zone of each day and of the day before it, keyed by user and day', async () => {
    const trx = trxWith([
      { user_id: 'user-1', work_date: '2026-09-01', timezone: 'UTC' },
      { user_id: 'user-1', work_date: '2026-09-02', timezone: 'Asia/Tokyo' },
    ])
    const zones = await readFrozenTimezones(trx, {
      orgId: 'org-1', days: [{ userId: 'user-1', workDate: '2026-09-02' }, { userId: 'user-2', workDate: '2026-09-05' }],
    })
    expect([...zones]).toEqual([['user-1:2026-09-01', 'UTC'], ['user-1:2026-09-02', 'Asia/Tokyo']])
    expect(trx.query).toHaveBeenCalledTimes(1)
    expect(trx.query.mock.calls[0][1]).toEqual(['org-1', ['user-1', 'user-2'], ['2026-09-02', '2026-09-05']])
  })

  it('looks up calendar days only, so the text of a row cannot fail the read', async () => {
    const trx = trxWith([])
    const others = ['2026-02-30', '0000-07-24', '2026-7-8', '07/08/2026', '2026-07-08 08:00+08', ' 2026-07-08', '', null, undefined]
      .map(workDate => ({ userId: 'user-1', workDate }))
    expect(await readFrozenTimezones(trx, { orgId: 'org-1', days: others })).toEqual(new Map())
    expect(await readFrozenTimezones(trx, { orgId: 'org-1', days: [] })).toEqual(new Map())
    expect(trx.query).not.toHaveBeenCalled()
    // A day that is not looked up takes its employee with it: the two lists stay pairs.
    await readFrozenTimezones(trx, { orgId: 'org-1', days: [...others, { userId: 'user-2', workDate: '2026-07-08' }] })
    expect(trx.query.mock.calls[0][1]).toEqual(['org-1', ['user-2'], ['2026-07-08']])
  })
})

describe('assertFrozenTimezones (fail-closed re-zone guard)', () => {
  const writes = [
    { userId: 'user-1', workDate: '07/08/2026', timezone: 'Asia/Shanghai' },
    { userId: 'user-2', workDate: '2026-07-09', timezone: 'UTC' },
  ]

  it('issues no query without a write', async () => {
    const trx = trxWith([])
    await expect(assertFrozenTimezones(trx, HttpError, { orgId: 'org-1', writes: [] })).resolves.toBeUndefined()
    expect(trx.query).not.toHaveBeenCalled()
  })

  it('compares every write on the day PostgreSQL reads from the text the writer binds', async () => {
    const trx = trxWith([])
    await expect(assertFrozenTimezones(trx, HttpError, { orgId: 'org-1', writes })).resolves.toBeUndefined()
    expect(trx.query).toHaveBeenCalledTimes(1)
    expect(trx.query.mock.calls[0][0]).toContain('unnest($2::text[],$3::date[],$4::text[])')
    expect(trx.query.mock.calls[0][1]).toEqual(['org-1', ['user-1', 'user-2'], ['07/08/2026', '2026-07-09'], ['Asia/Shanghai', 'UTC']])
  })

  it('refuses the whole batch when one write would move a frozen day to another zone', async () => {
    await expect(assertFrozenTimezones(trxWith([{ record_id: 'r1' }]), HttpError, { orgId: 'org-1', writes }))
      .rejects.toMatchObject({ status: 409, code: 'ATTENDANCE_TIMEZONE_FROZEN_CONTEXT_CONFLICT' })
  })
})

// The importer retries a transaction only when the error it catches carries one of these codes.
describe.each(['40001', '40P01'])('a frozen-zone query that fails with %s', (code) => {
  const failure = Object.assign(new Error('synthetic serialization failure'), { code })
  const trx = { query: async () => { throw failure } }

  it('passes the error on unchanged', async () => {
    await expect(readFrozenTimezones(trx, { orgId: 'org-1', days: [{ userId: 'user-1', workDate: '2026-07-08' }] })).rejects.toBe(failure)
    await expect(assertFrozenTimezones(trx, HttpError, { orgId: 'org-1', writes: [{ userId: 'user-1', workDate: '2026-07-08', timezone: 'UTC' }] })).rejects.toBe(failure)
  })
})

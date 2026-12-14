import { describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { assertFrozenRecordTimezones, createAttendanceTimezoneCompanionStore } = require('../../../../plugins/plugin-attendance/lib/attendance-timezone-companion-store.cjs')
const { canonicalContextFingerprint } = require('../../../../plugins/plugin-attendance/lib/attendance-timezone-runtime.cjs')

class HttpError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}
const CONFLICT = { status: 409, code: 'ATTENDANCE_TIMEZONE_FROZEN_CONTEXT_CONFLICT' }

describe('assertFrozenRecordTimezones (fail-closed re-zone guard)', () => {
  function trxWith(rows: Array<{ record_id: string, timezone: string }>) {
    return { query: vi.fn(async (_sql: string, _values: unknown[]) => rows) }
  }

  it('issues no query when no write changes a zone', async () => {
    const trx = trxWith([])
    await expect(assertFrozenRecordTimezones(trx, HttpError, { orgId: 'org-1', writes: [] })).resolves.toBeUndefined()
    expect(trx.query).not.toHaveBeenCalled()
  })

  it('reads the companions of exactly the written records, keyed by org', async () => {
    const trx = trxWith([])
    await assertFrozenRecordTimezones(trx, HttpError, { orgId: 'org-1', writes: [{ recordId: 'r1', timezone: 'UTC' }, { recordId: 'r2', timezone: 'Asia/Tokyo' }] })
    expect(trx.query).toHaveBeenCalledTimes(1)
    expect(trx.query.mock.calls[0][0]).toContain('FROM attendance_timezone_context_companions')
    expect(trx.query.mock.calls[0][1]).toEqual(['org-1', ['r1', 'r2']])
  })

  it('refuses a write that moves a frozen record to another zone', async () => {
    const trx = trxWith([{ record_id: 'r1', timezone: 'UTC' }])
    await expect(assertFrozenRecordTimezones(trx, HttpError, { orgId: 'org-1', writes: [{ recordId: 'r1', timezone: 'Asia/Shanghai' }] }))
      .rejects.toMatchObject(CONFLICT)
  })

  it('refuses when any one write of a batch conflicts', async () => {
    const trx = trxWith([{ record_id: 'r2', timezone: 'UTC' }])
    await expect(assertFrozenRecordTimezones(trx, HttpError, { orgId: 'org-1', writes: [
      { recordId: 'r1', timezone: 'Asia/Shanghai' }, { recordId: 'r2', timezone: 'Asia/Shanghai' },
    ] })).rejects.toMatchObject(CONFLICT)
  })

  it('allows a write in the companion zone (repair) and a record without a companion', async () => {
    const trx = trxWith([{ record_id: 'r1', timezone: 'UTC' }])
    await expect(assertFrozenRecordTimezones(trx, HttpError, { orgId: 'org-1', writes: [
      { recordId: 'r1', timezone: 'UTC' }, { recordId: 'r3', timezone: 'Asia/Tokyo' },
    ] })).resolves.toBeUndefined()
  })
})

describe('companion store frozen reads for legacy writers', () => {
  const store = createAttendanceTimezoneCompanionStore({ HttpError, validateFrozenContext: () => true, validateFrozenAttribution: () => true })
  function companionRow(overrides: Record<string, unknown> = {}) {
    const identity = { workDate: '2026-09-02', source: 'rule', timezone: 'UTC' }
    const original = { recordId: 'r1' }
    const frame = {
      orgId: 'org-1', userId: 'user-1', workDate: '2026-09-02', timezone: 'UTC', identity,
      fingerprint: canonicalContextFingerprint(identity),
      context: { rule: { timezone: 'UTC', workStartTime: '09:00', workEndTime: '18:00' }, isWorkingDay: true, holiday: null },
      absoluteWindow: { startAt: '2026-09-02T09:00:00.000Z', endAt: '2026-09-02T18:00:00.000Z' },
    }
    return {
      record_id: 'r1', org_id: 'org-1', user_id: 'user-1', timezone: 'UTC',
      context_fingerprint: frame.fingerprint, frame_snapshot: frame,
      original_freeze_snapshot: original, original_freeze_fingerprint: canonicalContextFingerprint(original),
      ...overrides,
    }
  }

  it('reads one key without a join to attendance_records and restores the frame', async () => {
    const trx = { query: vi.fn(async () => [companionRow()]) }
    const result = await store.readFrozenForWorkDate(trx, { orgId: 'org-1', userId: 'user-1', workDate: '2026-09-02' })
    expect(trx.query.mock.calls[0][0]).toBe('SELECT * FROM attendance_timezone_context_companions WHERE org_id=$1 AND user_id=$2 AND work_date=$3')
    expect(trx.query.mock.calls[0][1]).toEqual(['org-1', 'user-1', '2026-09-02'])
    expect(result.recordId).toBe('r1')
    expect(result.frame.context.rule.timezone).toBe('UTC')
    expect(result.frame.absoluteWindow.startAt).toBeInstanceOf(Date)
  })

  it('returns null for a day without a companion', async () => {
    const trx = { query: vi.fn(async () => []) }
    await expect(store.readFrozenForWorkDate(trx, { orgId: 'org-1', userId: 'user-1', workDate: '2026-09-02' })).resolves.toBeNull()
  })

  it.each([
    ['two companions for one key', [companionRow(), companionRow({ record_id: 'r2' })]],
    ['a frame whose zone differs from the stored zone', [companionRow({ timezone: 'Asia/Tokyo' })]],
    ['a tampered fingerprint', [companionRow({ context_fingerprint: 'f'.repeat(64) })]],
  ])('refuses %s', async (_label, rows) => {
    const trx = { query: vi.fn(async () => rows) }
    await expect(store.readFrozenForWorkDate(trx, { orgId: 'org-1', userId: 'user-1', workDate: '2026-09-02' }))
      .rejects.toMatchObject({ status: 409, code: 'ATTENDANCE_TIMEZONE_FROZEN_CONTEXT_INVALID' })
  })

  it('returns the frozen keys of an import scope', async () => {
    const trx = { query: vi.fn(async () => [{ user_id: 'user-1', work_date: '2026-09-02' }, { user_id: 'user-2', work_date: '2026-09-03' }]) }
    const keys = await store.readFrozenKeys(trx, { orgId: 'org-1', userIds: ['user-1', 'user-2'], from: '2026-09-01', to: '2026-09-05' })
    expect([...keys]).toEqual(['user-1:2026-09-02', 'user-2:2026-09-03'])
    expect(trx.query.mock.calls[0][1]).toEqual(['org-1', ['user-1', 'user-2'], '2026-09-01', '2026-09-05'])
  })
})

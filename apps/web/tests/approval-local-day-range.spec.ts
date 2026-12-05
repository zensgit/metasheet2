import { afterEach, describe, expect, it, vi } from 'vitest'
import { localDayEndIso, localDayStartIso, type TimezoneOffsetAt } from '../src/approvals/localDayRange'

// Offsets follow Date#getTimezoneOffset: minutes, positive WEST of UTC.
const UTC_PLUS_8: TimezoneOffsetAt = () => -480
const UTC: TimezoneOffsetAt = () => 0
const UTC_MINUS_5: TimezoneOffsetAt = () => 300
const UTC_PLUS_5_30: TimezoneOffsetAt = () => -330
// New York 2026: EST (UTC-5) until 2026-03-08 07:00 UTC, EDT (UTC-4) from then on.
const NEW_YORK_SPRING_2026: TimezoneOffsetAt = (instant) =>
  instant.getTime() < Date.UTC(2026, 2, 8, 7) ? 300 : 240

describe('localDayStartIso / localDayEndIso — filter days are the viewer\'s days, not UTC days', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })

  it('east of UTC a picked day starts and ends before the same UTC day does', () => {
    expect(localDayStartIso('2026-12-05', UTC_PLUS_8)).toBe('2026-12-04T16:00:00.000Z')
    expect(localDayEndIso('2026-12-05', UTC_PLUS_8)).toBe('2026-12-05T15:59:59.999999Z')
    expect(localDayStartIso('2026-12-05', UTC_PLUS_5_30)).toBe('2026-12-04T18:30:00.000Z')
  })

  it('west of UTC it starts and ends after the same UTC day does', () => {
    expect(localDayStartIso('2026-12-05', UTC_MINUS_5)).toBe('2026-12-05T05:00:00.000Z')
    expect(localDayEndIso('2026-12-05', UTC_MINUS_5)).toBe('2026-12-06T04:59:59.999999Z')
  })

  it('at UTC it is the UTC day (the end now includes the final second\'s milliseconds)', () => {
    expect(localDayStartIso('2026-12-05', UTC)).toBe('2026-12-05T00:00:00.000Z')
    expect(localDayEndIso('2026-12-05', UTC)).toBe('2026-12-05T23:59:59.999999Z')
  })

  it('crosses month and year ends', () => {
    expect(localDayEndIso('2026-12-31', UTC_PLUS_8)).toBe('2026-12-31T15:59:59.999999Z')
    expect(localDayStartIso('2027-01-01', UTC_PLUS_8)).toBe('2026-12-31T16:00:00.000Z')
    expect(localDayEndIso('2028-02-29', UTC_MINUS_5)).toBe('2028-03-01T04:59:59.999999Z')
  })

  // Modelled on America/Santiago 2026: clocks jump 00:00 -> 01:00 on 09-06 (04:00Z, UTC-4 -> UTC-3)
  // and fall back 00:00 -> 23:00 on 04-05 (03:00Z, UTC-3 -> UTC-4). The offset at the first estimate
  // is the wrong one in both directions, so neither single estimate is always right.
  const SANTIAGO_SEP_2026: TimezoneOffsetAt = (instant) =>
    instant.getTime() < Date.UTC(2026, 8, 6, 4) ? 240 : 180
  const SANTIAGO_APR_2026: TimezoneOffsetAt = (instant) =>
    instant.getTime() < Date.UTC(2026, 3, 5, 3) ? 180 : 240

  it('the end bound is the day\'s last microsecond: created_at is a microsecond timestamptz', () => {
    const end = localDayEndIso('2026-12-05', UTC_PLUS_8)!
    expect(end).toBe('2026-12-05T15:59:59.999999Z')
    // Still a valid ISO instant for Date.parse (the server's input check) ...
    expect(Number.isNaN(Date.parse(end))).toBe(false)
    // ... and strictly before the next day's start.
    expect(end < localDayStartIso('2026-12-06', UTC_PLUS_8)!).toBe(true)
  })

  it('when clocks jump forward AT local midnight, the day starts at the jump, not an hour early', () => {
    // 09-06 has no 00:00: its first instant is 01:00 -03 = 04:00Z.
    expect(localDayStartIso('2026-09-06', SANTIAGO_SEP_2026)).toBe('2026-09-06T04:00:00.000Z')
    // ...so 09-05 (UTC-4 all day) runs up to that jump.
    expect(localDayStartIso('2026-09-05', SANTIAGO_SEP_2026)).toBe('2026-09-05T04:00:00.000Z')
    expect(localDayEndIso('2026-09-05', SANTIAGO_SEP_2026)).toBe('2026-09-06T03:59:59.999999Z')
    expect(localDayEndIso('2026-09-06', SANTIAGO_SEP_2026)).toBe('2026-09-07T02:59:59.999999Z')
  })

  it('when clocks fall back AT local midnight, the long day keeps its repeated hour', () => {
    // 04-04 starts at 00:00 -03 and lasts 25 h: 23:00-24:00 happens twice, the second time at -04.
    expect(localDayStartIso('2026-04-04', SANTIAGO_APR_2026)).toBe('2026-04-04T03:00:00.000Z')
    expect(localDayEndIso('2026-04-04', SANTIAGO_APR_2026)).toBe('2026-04-05T03:59:59.999999Z')
    expect(localDayStartIso('2026-04-05', SANTIAGO_APR_2026)).toBe('2026-04-05T04:00:00.000Z')
  })

  it('a DST day takes each bound from the offset in force at that local midnight', () => {
    // 2026-03-08 starts in EST and ends in EDT: a 23-hour local day.
    expect(localDayStartIso('2026-03-08', NEW_YORK_SPRING_2026)).toBe('2026-03-08T05:00:00.000Z')
    expect(localDayEndIso('2026-03-08', NEW_YORK_SPRING_2026)).toBe('2026-03-09T03:59:59.999999Z')
  })

  it('a clock change between UTC midnight and local midnight is re-read at the local midnight', () => {
    // Synthetic UTC-5 zone that moves to UTC-4 at 03:00 UTC on 2026-03-08 (22:00 local the evening
    // before, as zones that change clocks around local midnight do). That local day starts at 04:00
    // UTC; reading the offset only at UTC midnight would give 05:00 UTC (01:00 local).
    const changesBeforeLocalMidnight: TimezoneOffsetAt = (instant) =>
      instant.getTime() < Date.UTC(2026, 2, 8, 3) ? 300 : 240
    expect(localDayStartIso('2026-03-08', changesBeforeLocalMidnight)).toBe('2026-03-08T04:00:00.000Z')
    expect(localDayEndIso('2026-03-07', changesBeforeLocalMidnight)).toBe('2026-03-08T03:59:59.999999Z')
  })

  it('anything that is not a real YYYY-MM-DD day yields undefined (no filter), never a shifted day', () => {
    for (const bad of ['', '2026-02-30', '2026-13-01', '2026-5-1', '2026-05-01T00:00:00Z', 'not-a-day']) {
      expect(localDayStartIso(bad, UTC_PLUS_8)).toBeUndefined()
      expect(localDayEndIso(bad, UTC_PLUS_8)).toBeUndefined()
    }
  })

  it('by default it reads the browser zone through Date#getTimezoneOffset', () => {
    vi.spyOn(Date.prototype, 'getTimezoneOffset').mockReturnValue(-480)
    expect(localDayStartIso('2026-12-05')).toBe('2026-12-04T16:00:00.000Z')
    expect(localDayEndIso('2026-12-05')).toBe('2026-12-05T15:59:59.999999Z')
  })

  it('unpinned, the start agrees with the host\'s own local midnight', () => {
    expect(localDayStartIso('2026-12-05')).toBe(new Date(2026, 11, 5).toISOString())
    expect(localDayEndIso('2026-12-05')).toBe(new Date(new Date(2026, 11, 6).getTime() - 1).toISOString().replace(/Z$/, '999Z'))
  })
})

describe('dev mock approval list — day bounds compare as instants', () => {
  afterEach(() => {
    delete (globalThis as { __APPROVAL_MOCK__?: boolean }).__APPROVAL_MOCK__
    vi.useRealTimers()
    vi.resetModules()
  })

  it('keeps a row created in the day\'s last millisecond (a six-digit bound sorts before it as a string)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    vi.setSystemTime(new Date('2026-06-30T15:59:59.999Z'))
    vi.resetModules()
    ;(globalThis as { __APPROVAL_MOCK__?: boolean }).__APPROVAL_MOCK__ = true
    const { listApprovals } = await import('../src/approvals/api')

    // Mock row n is created n days before "now", so row 1 sits in the last millisecond of 06-29 at UTC+8.
    const { data } = await listApprovals({
      createdFrom: localDayStartIso('2026-06-29', UTC_PLUS_8),
      createdTo: localDayEndIso('2026-06-29', UTC_PLUS_8),
      pageSize: 50,
    })
    expect(data.map((item) => item.createdAt)).toEqual(['2026-06-29T15:59:59.999Z'])
  })
})

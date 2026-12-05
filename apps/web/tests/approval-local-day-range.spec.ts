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
    expect(localDayEndIso('2026-12-05', UTC_PLUS_8)).toBe('2026-12-05T15:59:59.999Z')
    expect(localDayStartIso('2026-12-05', UTC_PLUS_5_30)).toBe('2026-12-04T18:30:00.000Z')
  })

  it('west of UTC it starts and ends after the same UTC day does', () => {
    expect(localDayStartIso('2026-12-05', UTC_MINUS_5)).toBe('2026-12-05T05:00:00.000Z')
    expect(localDayEndIso('2026-12-05', UTC_MINUS_5)).toBe('2026-12-06T04:59:59.999Z')
  })

  it('at UTC it is the UTC day (the end now includes the final second\'s milliseconds)', () => {
    expect(localDayStartIso('2026-12-05', UTC)).toBe('2026-12-05T00:00:00.000Z')
    expect(localDayEndIso('2026-12-05', UTC)).toBe('2026-12-05T23:59:59.999Z')
  })

  it('crosses month and year ends', () => {
    expect(localDayEndIso('2026-12-31', UTC_PLUS_8)).toBe('2026-12-31T15:59:59.999Z')
    expect(localDayStartIso('2027-01-01', UTC_PLUS_8)).toBe('2026-12-31T16:00:00.000Z')
    expect(localDayEndIso('2028-02-29', UTC_MINUS_5)).toBe('2028-03-01T04:59:59.999Z')
  })

  it('a DST day takes each bound from the offset in force at that local midnight', () => {
    // 2026-03-08 starts in EST and ends in EDT: a 23-hour local day.
    expect(localDayStartIso('2026-03-08', NEW_YORK_SPRING_2026)).toBe('2026-03-08T05:00:00.000Z')
    expect(localDayEndIso('2026-03-08', NEW_YORK_SPRING_2026)).toBe('2026-03-09T03:59:59.999Z')
  })

  it('a clock change between UTC midnight and local midnight is re-read at the local midnight', () => {
    // Synthetic UTC-5 zone that moves to UTC-4 at 03:00 UTC on 2026-03-08 (22:00 local the evening
    // before, as zones that change clocks around local midnight do). That local day starts at 04:00
    // UTC; reading the offset only at UTC midnight would give 05:00 UTC (01:00 local).
    const changesBeforeLocalMidnight: TimezoneOffsetAt = (instant) =>
      instant.getTime() < Date.UTC(2026, 2, 8, 3) ? 300 : 240
    expect(localDayStartIso('2026-03-08', changesBeforeLocalMidnight)).toBe('2026-03-08T04:00:00.000Z')
    expect(localDayEndIso('2026-03-07', changesBeforeLocalMidnight)).toBe('2026-03-08T03:59:59.999Z')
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
    expect(localDayEndIso('2026-12-05')).toBe('2026-12-05T15:59:59.999Z')
  })

  it('unpinned, the start agrees with the host\'s own local midnight', () => {
    expect(localDayStartIso('2026-12-05')).toBe(new Date(2026, 11, 5).toISOString())
    expect(localDayEndIso('2026-12-05')).toBe(new Date(new Date(2026, 11, 6).getTime() - 1).toISOString())
  })
})

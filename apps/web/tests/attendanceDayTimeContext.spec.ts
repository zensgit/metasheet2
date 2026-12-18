import { describe, expect, it, vi } from 'vitest'
import { formatTimezoneLabel, getTimezoneOffsetMinutes, getTimezoneOffsetSeconds } from '../src/utils/timezones'
import {
  attendanceDayTimezoneLabel,
  attendanceShiftVsDayTimezoneLabel,
  attendanceTimezoneSourcePhrase,
  formatAttendanceEndpointZoneLabel,
  formatAttendanceZoneLabel,
  formatAttendanceZoneRangeLabel,
  parseAttendanceDayTimeContext,
  sameAttendanceTimezone,
} from '../src/views/attendance/attendanceDayTimeContext'

const context = {
  targetWorkDate: '2026-04-15', effectiveTimezone: 'Asia/Singapore', timezoneSource: 'trip',
  mode: 'multi_timezone', policyVersion: 2, contextFingerprint: 'a'.repeat(64), frozen: false,
}
describe('per-day attendance timezone context', () => {
  it('binds the complete context to the exact calendar date', () => {
    const parsed = parseAttendanceDayTimeContext(context, '2026-04-15')
    expect(parsed).toEqual(context)
    expect(attendanceDayTimezoneLabel(parsed, false)).toBe('Attendance timezone: +08:00 · Asia/Singapore · Approved business trip')
    expect(parseAttendanceDayTimeContext(context, '2026-04-16')).toBeNull()
  })
  it('preserves legacy history without inventing a fingerprint or revision', () => {
    const legacy = { ...context, timezoneSource: 'legacy_record', mode: null,
      policyVersion: null, contextFingerprint: null, frozen: true }
    expect(parseAttendanceDayTimeContext(legacy, '2026-04-15')).toEqual(legacy)
    expect(attendanceDayTimezoneLabel(parseAttendanceDayTimeContext(legacy, '2026-04-15'), true))
      .toBe('考勤时区：+08:00 · 新加坡 · 历史记录（来源版本未知） · 已保存的班次')
  })
  it.each([
    { effectiveTimezone: 'Invalid/Zone' }, { effectiveTimezone: ' Asia/Singapore' },
    { timezoneSource: 'browser' }, { timezoneSource: ['trip'] }, { mode: 'other' },
    { mode: 'default_only' }, { policyVersion: -1 }, { contextFingerprint: null },
    { contextFingerprint: 'bad' }, { frozen: 'true' }, { extra: true },
    { targetWorkDate: '2026-02-30' },
    { timezoneSource: 'legacy_record', mode: null, policyVersion: null, frozen: false },
    { timezoneSource: 'legacy_record', mode: null, policyVersion: 1, frozen: true },
  ])('rejects invalid per-day authority: %j', patch => {
    expect(parseAttendanceDayTimeContext({ ...context, ...patch }, '2026-04-15')).toBeNull()
  })
  it('reports unavailable without substituting a viewer or month timezone', () => {
    expect(attendanceDayTimezoneLabel(null, false)).toBe('Attendance timezone unavailable')
  })
})

// #7072: the admin sees the shift's own zone next to the zone that governs the employee's day.
describe("shift timezone vs the day's effective attendance timezone", () => {
  const day = (patch: Record<string, unknown>) => parseAttendanceDayTimeContext({
    targetWorkDate: '2026-04-15', effectiveTimezone: 'UTC', timezoneSource: 'system_default',
    mode: 'default_only', policyVersion: 0, contextFingerprint: 'b'.repeat(64), frozen: false, ...patch,
  }, '2026-04-15')

  it('shows both zones and the source when the shift zone differs (default-only policy)', () => {
    const context = day({})
    expect(context).not.toBeNull()
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', context, true))
      .toBe('班次设置：+08:00 · 台北；当天考勤：+00:00，来自系统默认（多时区未启用）')
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', context, false))
      .toBe('Shift setting: +08:00 · Asia/Taipei; attendance that day: +00:00, source: System default (multi-timezone off)')
  })

  it('merges into one label when the zones are equal, without the default-only note under multi-timezone', () => {
    const context = day({ effectiveTimezone: 'Asia/Taipei', timezoneSource: 'calculation_group', mode: 'multi_timezone', policyVersion: 3 })
    expect(context).not.toBeNull()
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', context, true))
      .toBe('班次设置与当天考勤时区一致：+08:00 · 台北，来自考勤组')
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', context, false))
      .toBe('Shift setting and attendance that day use the same timezone: +08:00 · Asia/Taipei, source: Attendance group')
  })

  it("says the day's zone is unavailable instead of guessing when the context is missing", () => {
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', null, true, '2026-04-15'))
      .toBe('班次设置：+08:00 · 台北；当天考勤：无法读取当天考勤时区')
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', null, false, '2026-04-15'))
      .toBe('Shift setting: +08:00 · Asia/Taipei; attendance that day: attendance timezone unavailable')
  })

  it.each(['UTC', 'Etc/UTC', 'Etc/GMT', 'GMT'])('treats the UTC alias %s as the same zone as UTC', (alias) => {
    expect(sameAttendanceTimezone(alias, 'UTC')).toBe(true)
    expect(sameAttendanceTimezone('Etc/UTC', alias)).toBe(true)
    expect(attendanceShiftVsDayTimezoneLabel(alias, day({}), true)).toMatch(/^班次设置与当天考勤时区一致：/)
  })

  it('says the shift zone is unknown when the shift has none (or is unresolved)', () => {
    expect(attendanceShiftVsDayTimezoneLabel(null, day({}), true))
      .toBe('班次设置：未知；当天考勤：+00:00，来自系统默认（多时区未启用）')
    expect(attendanceShiftVsDayTimezoneLabel('  ', null, false, '2026-04-15'))
      .toBe('Shift setting: unknown; attendance that day: attendance timezone unavailable')
  })

  it('keeps different zone names with the same offset apart', () => {
    expect(sameAttendanceTimezone('Asia/Shanghai', 'Asia/Taipei')).toBe(false)
    expect(sameAttendanceTimezone('', '')).toBe(false)
    const context = day({ effectiveTimezone: 'Asia/Shanghai', timezoneSource: 'employee_override', mode: 'multi_timezone', policyVersion: 1 })
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', context, true))
      .toBe('班次设置：+08:00 · 台北；当天考勤：+08:00 · 北京，来自员工配置')
  })

  it('names only the closed source vocabulary and adds the default-only note only for default_only', () => {
    expect(attendanceTimezoneSourcePhrase('system_default', 'default_only', true)).toBe('来自系统默认（多时区未启用）')
    expect(attendanceTimezoneSourcePhrase('system_default', 'multi_timezone', true)).toBe('来自系统默认')
    expect(attendanceTimezoneSourcePhrase('trip', 'multi_timezone', false)).toBe('source: Approved business trip')
    expect(attendanceTimezoneSourcePhrase('legacy_record', null, true)).toBe('来自历史记录（来源版本未知）')
    expect(attendanceTimezoneSourcePhrase('browser', 'default_only', true)).toBeNull()
    expect(attendanceTimezoneSourcePhrase(undefined, undefined, false)).toBeNull()
  })
})

// #7072 review: links and the full ICU UTC alias set compare equal; the offset label is computed
// from the work date and never shares the shift table's cached "now" label.
describe('shift vs day timezone: canonical zones and the work-date anchor', () => {
  const day = (date: string, zone: string) => parseAttendanceDayTimeContext({
    targetWorkDate: date, effectiveTimezone: zone, timezoneSource: 'calculation_group',
    mode: 'multi_timezone', policyVersion: 1, contextFingerprint: 'e'.repeat(64), frozen: false,
  }, date)

  it('treats a link and its canonical zone as the same zone', () => {
    expect(sameAttendanceTimezone('US/Eastern', 'America/New_York')).toBe(true)
    expect(attendanceShiftVsDayTimezoneLabel('US/Eastern', day('2026-07-01', 'America/New_York'), false))
      .toBe('Shift setting and attendance that day use the same timezone: -04:00 · America/New_York, source: Attendance group')
  })

  it.each([
    'Etc/UCT', 'UCT', 'Universal', 'Etc/Universal', 'Zulu', 'Etc/Zulu', 'Etc/GMT0', 'GMT0',
    'Etc/GMT+0', 'Etc/GMT-0', 'Greenwich', 'Etc/Greenwich',
  ])('folds the ICU UTC alias %s into UTC', (alias) => {
    expect(sameAttendanceTimezone(alias, 'UTC')).toBe(true)
    expect(sameAttendanceTimezone('Etc/UTC', alias)).toBe(true)
  })

  it('still folds the UTC aliases when the runtime cannot canonicalize', () => {
    const spy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(() => { throw new RangeError('no ICU') })
    try {
      expect(sameAttendanceTimezone('Zulu', 'Etc/Greenwich')).toBe(true)
      expect(sameAttendanceTimezone('GMT0', 'UTC')).toBe(true)
      expect(sameAttendanceTimezone('GMT+0', 'UTC')).toBe(true)
      expect(sameAttendanceTimezone('GMT-0', 'Etc/UTC')).toBe(true)
      expect(sameAttendanceTimezone('Asia/Shanghai', 'Asia/Taipei')).toBe(false)
    } finally {
      spy.mockRestore()
    }
  })

  it('keeps same-offset zones apart after canonicalizing', () => {
    expect(sameAttendanceTimezone('Asia/Shanghai', 'Asia/Taipei')).toBe(false)
    expect(sameAttendanceTimezone('Europe/London', 'UTC')).toBe(false)
  })

  it('labels a DST start day from the work date even after the shared label cached the pre-transition offset', () => {
    // 2026-03-08 New York switches to EDT at 07:00Z. Seed the shared cache as the shift table's
    // displayTimezone(new Date()) would at 05:30Z that day.
    expect(formatTimezoneLabel('America/New_York', new Date('2026-03-08T05:30:00.000Z'), 'en'))
      .toBe('UTC-05:00 · America/New_York')
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', day('2026-03-08', 'America/New_York'), false))
      .toBe('Shift setting: +08:00 · Asia/Taipei; attendance that day: -05:00→-04:00 · America/New_York, source: Attendance group')
  })

  it('does not write its work-date offsets into the shared label cache on a DST end day', () => {
    // 2026-11-01 New York returns to EST at 06:00Z: 05:30Z is still EDT.
    expect(attendanceShiftVsDayTimezoneLabel('America/New_York', null, false, '2026-11-01'))
      .toBe('Shift setting: -04:00→-05:00 · America/New_York; attendance that day: attendance timezone unavailable')
    expect(formatTimezoneLabel('America/New_York', new Date('2026-11-01T05:30:00.000Z'), 'en'))
      .toBe('UTC-04:00 · America/New_York')
  })
})

describe('timezone offset in seconds', () => {
  it('keeps the seconds of an offset that sits off the minute', () => {
    // Monrovia was -0:44:30 until 1972-01-07; the minute reading rounds that to -44.
    expect(getTimezoneOffsetSeconds('Africa/Monrovia', new Date('1972-01-06T12:00:00.000Z'))).toBe(-2670)
    expect(getTimezoneOffsetMinutes('Africa/Monrovia', new Date('1972-01-06T12:00:00.000Z'))).toBe(-44)
    expect(getTimezoneOffsetSeconds('Africa/Monrovia', new Date('1972-01-07T12:00:00.000Z'))).toBe(0)
  })

  it('reads the same offset anywhere inside a second, before and after 1970', () => {
    for (const ms of [0, 400, 500, 700, 999]) {
      expect(getTimezoneOffsetSeconds('UTC', new Date(1_700_000_000_000 + ms))).toBe(0)
      expect(getTimezoneOffsetSeconds('Asia/Taipei', new Date(1_700_000_000_000 + ms))).toBe(28800)
      expect(getTimezoneOffsetSeconds('Africa/Monrovia', new Date(Date.parse('1972-01-06T12:00:00.000Z') + ms))).toBe(-2670)
    }
  })
})

// #7113 follow-up: on a local day that an offset change splits, the label shows the offset before
// and after the change; every other day keeps the single offset it had before.
describe('shift vs day timezone: both offsets on a DST transition day', () => {
  const day = (date: string, zone: string) => parseAttendanceDayTimeContext({
    targetWorkDate: date, effectiveTimezone: zone, timezoneSource: 'calculation_group',
    mode: 'multi_timezone', policyVersion: 1, contextFingerprint: 'f'.repeat(64), frozen: false,
  }, date)
  const dayLabel = (date: string, zone: string, isZh: boolean) =>
    attendanceShiftVsDayTimezoneLabel('Asia/Taipei', day(date, zone), isZh)
  const shiftLabel = (date: string, zone: string, isZh: boolean) =>
    attendanceShiftVsDayTimezoneLabel(zone, null, isZh, date)
  const mergedLabel = (date: string, zone: string, isZh: boolean) =>
    attendanceShiftVsDayTimezoneLabel(zone, day(date, zone), isZh)

  it('shows start→end offsets on the New York DST start day, on the day side, the shift side and the merged label', () => {
    expect(dayLabel('2026-03-08', 'America/New_York', true))
      .toBe('班次设置：+08:00 · 台北；当天考勤：-05:00→-04:00 · 纽约，来自考勤组')
    expect(shiftLabel('2026-03-08', 'America/New_York', true))
      .toBe('班次设置：-05:00→-04:00 · 纽约；当天考勤：无法读取当天考勤时区')
    expect(mergedLabel('2026-03-08', 'America/New_York', true))
      .toBe('班次设置与当天考勤时区一致：-05:00→-04:00 · 纽约，来自考勤组')
    expect(mergedLabel('2026-03-08', 'America/New_York', false))
      .toBe('Shift setting and attendance that day use the same timezone: -05:00→-04:00 · America/New_York, source: Attendance group')
  })

  it('shows start→end offsets on the New York DST end day', () => {
    expect(dayLabel('2026-11-01', 'America/New_York', true))
      .toBe('班次设置：+08:00 · 台北；当天考勤：-04:00→-05:00 · 纽约，来自考勤组')
    expect(shiftLabel('2026-11-01', 'America/New_York', false))
      .toBe('Shift setting: -04:00→-05:00 · America/New_York; attendance that day: attendance timezone unavailable')
    expect(mergedLabel('2026-11-01', 'America/New_York', true))
      .toBe('班次设置与当天考勤时区一致：-04:00→-05:00 · 纽约，来自考勤组')
  })

  it('shows start→end offsets for a Southern-hemisphere zone, where the year runs the other way', () => {
    // Sydney leaves DST on 2026-04-05 (+11 → +10) and enters it on 2026-10-04 (+10 → +11).
    expect(dayLabel('2026-04-05', 'Australia/Sydney', true))
      .toBe('班次设置：+08:00 · 台北；当天考勤：+11:00→+10:00 · 悉尼，来自考勤组')
    expect(dayLabel('2026-10-04', 'Australia/Sydney', false))
      .toBe('Shift setting: +08:00 · Asia/Taipei; attendance that day: +10:00→+11:00 · Australia/Sydney, source: Attendance group')
    expect(mergedLabel('2026-10-04', 'Australia/Sydney', true))
      .toBe('班次设置与当天考勤时区一致：+10:00→+11:00 · 悉尼，来自考勤组')
  })

  it.each([
    ['2026-03-07', 'America/New_York', '-05:00 · America/New_York'],
    ['2026-03-09', 'America/New_York', '-04:00 · America/New_York'],
    ['2026-10-31', 'America/New_York', '-04:00 · America/New_York'],
    ['2026-11-02', 'America/New_York', '-05:00 · America/New_York'],
    ['2026-04-04', 'Australia/Sydney', '+11:00 · Australia/Sydney'],
    ['2026-04-06', 'Australia/Sydney', '+10:00 · Australia/Sydney'],
    ['2026-10-03', 'Australia/Sydney', '+10:00 · Australia/Sydney'],
    ['2026-10-05', 'Australia/Sydney', '+11:00 · Australia/Sydney'],
    ['2026-07-01', 'Asia/Taipei', '+08:00 · Asia/Taipei'],
  ])('keeps the single offset on %s in %s, a day without a change', (date, zone, expected) => {
    expect(shiftLabel(date, zone, false))
      .toBe(`Shift setting: ${expected}; attendance that day: attendance timezone unavailable`)
    expect(attendanceShiftVsDayTimezoneLabel('UTC', day(date, zone), false))
      .toBe(`Shift setting: +00:00; attendance that day: ${expected}, source: Attendance group`)
  })

  it.each(['2026-03-08', '2026-11-01', '2026-04-05', '2026-10-04', '2026-07-01'])('keeps UTC at one offset on %s', (date) => {
    expect(mergedLabel(date, 'UTC', true)).toBe('班次设置与当天考勤时区一致：+00:00，来自考勤组')
    expect(shiftLabel(date, 'Etc/UTC', false))
      .toBe('Shift setting: +00:00; attendance that day: attendance timezone unavailable')
  })

  it('reads a +14 local date at its own midday, not noon UTC on the next day', () => {
    expect(formatAttendanceZoneLabel('Pacific/Tongatapu', '2002-01-26', false)).toBe('+14:00 · Pacific/Tongatapu')
    expect(formatAttendanceZoneLabel('Pacific/Tongatapu', '2002-01-26', true)).toBe('+14:00 · Pacific/Tongatapu')
    expect(formatAttendanceZoneLabel('Pacific/Tongatapu', '2002-01-26', false)).not.toMatch(/utc|gmt/i)
  })

  it('labels a range from every offset in the span and keeps a split day when the ends share a midday', () => {
    expect(formatAttendanceZoneRangeLabel('America/New_York', '2026-03-01', '2026-03-15', true))
      .toBe('-05:00→-04:00 · 纽约')
    expect(formatAttendanceZoneRangeLabel('America/New_York', '2026-03-08', '2026-03-09', false))
      .toBe('-05:00→-04:00 · America/New_York')
    expect(formatAttendanceZoneRangeLabel('Asia/Shanghai', '2026-06-01', '2026-06-02', false))
      .toBe('+08:00 · Asia/Shanghai')
    expect(formatAttendanceZoneRangeLabel('America/New_York', '2026-03-01', '2026-03-15', true)).not.toMatch(/utc|gmt/i)
  })

  it('includes a change on the last day and every change in a full year', () => {
    expect(formatAttendanceZoneRangeLabel('America/Santiago', '2026-04-03', '2026-04-04', false))
      .toBe('-03:00→-04:00 · America/Santiago')
    expect(formatAttendanceZoneRangeLabel('America/New_York', '2026-01-01', '2026-12-31', true))
      .toBe('-05:00/-04:00 · 纽约')
    expect(formatAttendanceZoneRangeLabel('Asia/Shanghai', '2026-01-01', '2026-12-31', false))
      .toBe('+08:00 · Asia/Shanghai')
    expect(formatAttendanceZoneRangeLabel('America/Santiago', '2026-04-03', '2026-04-04', false)).not.toMatch(/utc|gmt/i)
    expect(formatAttendanceZoneRangeLabel('America/New_York', '2026-01-01', '2026-12-31', true)).not.toMatch(/utc|gmt/i)
  })

  it('joins an endpoint offset with the place and drops the place when the id has none', () => {
    expect(formatAttendanceEndpointZoneLabel('America/New_York', '-05:00', false)).toBe('-05:00 · America/New_York')
    expect(formatAttendanceEndpointZoneLabel('UTC', '+00:00', true)).toBe('+00:00')
    expect(formatAttendanceEndpointZoneLabel('America/New_York', '-05:00→-04:00', true)).toBe('-05:00→-04:00 · 纽约')
  })

  it('uses the zh city for a legacy alias id and keeps the stored id when the dictionary has no city', () => {
    expect(formatAttendanceZoneLabel('Asia/Calcutta', '2026-06-01', true)).toBe('+05:30 · 加尔各答')
    expect(formatAttendanceZoneLabel('Asia/Saigon', '2026-06-01', true)).toBe('+07:00 · 胡志明市')
    expect(formatAttendanceZoneLabel('America/Buenos_Aires', '2026-06-01', true)).toBe('-03:00 · 布宜诺斯艾利斯')
    expect(formatAttendanceZoneLabel('Asia/Calcutta', '2026-06-01', false)).toBe('+05:30 · Asia/Calcutta')
    expect(formatAttendanceZoneLabel('Asia/Katmandu', '2026-06-01', true)).toBe('+05:45 · Asia/Katmandu')
    expect(formatAttendanceZoneLabel('Europe/Kiev', '2026-06-01', false)).toContain('Europe/Kiev')
  })

  it('keeps one offset when there is no usable work date to take a day from', () => {
    // UTC, so the "now" fallback cannot change the expected text.
    expect(attendanceShiftVsDayTimezoneLabel('UTC', null, false))
      .toBe('Shift setting: +00:00; attendance that day: attendance timezone unavailable')
    expect(attendanceShiftVsDayTimezoneLabel('UTC', null, true, '2026-13-45'))
      .toBe('班次设置：+00:00；当天考勤：无法读取当天考勤时区')
  })

  const shiftSide = (label: string) => `Shift setting: ${label}; attendance that day: attendance timezone unavailable`

  it('splits only the day that really has both offsets when the change is at local midnight', () => {
    // Santiago enters DST at 24:00 on 2026-09-05: the clock goes straight to 01:00 on the 6th, so
    // neither day has both offsets.
    expect(shiftLabel('2026-09-05', 'America/Santiago', false)).toBe(shiftSide('-04:00 · America/Santiago'))
    expect(shiftLabel('2026-09-06', 'America/Santiago', false)).toBe(shiftSide('-03:00 · America/Santiago'))
    // It leaves DST at 24:00 on 2026-04-04: the 23:00 hour of the 4th repeats on the new offset,
    // so the day before the change is the split one and the change day itself is not.
    expect(shiftLabel('2026-04-04', 'America/Santiago', false)).toBe(shiftSide('-03:00→-04:00 · America/Santiago'))
    expect(shiftLabel('2026-04-05', 'America/Santiago', false)).toBe(shiftSide('-04:00 · America/Santiago'))
  })

  it('does not split the day when the clock jumps forward onto the next midnight', () => {
    // Pyongyang went from +08:30 to +09:00 at 23:30 on 2018-05-04, straight to 00:00 on the 5th:
    // the 4th is short but all on the old offset, the 5th all on the new one.
    expect(shiftLabel('2018-05-04', 'Asia/Pyongyang', false)).toBe(shiftSide('+08:30 · Asia/Pyongyang'))
    expect(shiftLabel('2018-05-05', 'Asia/Pyongyang', false)).toBe(shiftSide('+09:00 · Asia/Pyongyang'))
  })

  it('splits a day whose local midnight happens twice (clock goes back just after midnight)', () => {
    // St. John's went from -02:30 to -03:30 at 00:01 on 2010-11-07, back to 23:01 on the 6th: the
    // 7th has one minute on the old offset, and the 6th repeats its last 59 minutes on the new one.
    expect(shiftLabel('2010-11-07', 'America/St_Johns', false)).toBe(shiftSide('-02:30→-03:30 · America/St_Johns'))
    expect(shiftLabel('2010-11-06', 'America/St_Johns', false)).toBe(shiftSide('-02:30→-03:30 · America/St_Johns'))
    expect(shiftLabel('2010-11-05', 'America/St_Johns', false)).toBe(shiftSide('-02:30 · America/St_Johns'))
    expect(shiftLabel('2010-11-08', 'America/St_Johns', false)).toBe(shiftSide('-03:30 · America/St_Johns'))
  })

  it('does not split a day because an older offset sat off the minute', () => {
    // Monrovia was -0:44:30 until 00:00 local on 1972-01-07, then +00:00: every instant of the 7th
    // is +00:00. Rounding the old offset to -0:44 would put 30 seconds of it inside the 7th.
    expect(shiftLabel('1972-01-07', 'Africa/Monrovia', false)).toBe(shiftSide('+00:00 · Africa/Monrovia'))
    expect(shiftLabel('1972-01-08', 'Africa/Monrovia', false)).toBe(shiftSide('+00:00 · Africa/Monrovia'))
  })

  it('keeps the single label when the two offsets print the same', () => {
    // N'Djamena dropped local mean time (+1:00:12) for +1:00 at the end of 1911-12-31, repeating
    // the day's last 12 seconds: a real split, but both sides read +01:00.
    expect(shiftLabel('1911-12-31', 'Africa/Ndjamena', false)).toBe(shiftSide('+01:00 · Africa/Ndjamena'))
  })

  it('keeps the single label on a civil date the zone skipped', () => {
    // Apia jumped the date line at the end of 2011-12-29 (-10:00) straight to 2011-12-31 (+14:00).
    expect(shiftLabel('2011-12-29', 'Pacific/Apia', false)).toBe(shiftSide('-10:00 · Pacific/Apia'))
    expect(shiftLabel('2011-12-30', 'Pacific/Apia', false)).toBe(shiftSide('+14:00 · Pacific/Apia'))
    expect(shiftLabel('2011-12-31', 'Pacific/Apia', false)).toBe(shiftSide('+14:00 · Pacific/Apia'))
  })

  it('keeps the single label for a work date that is not a calendar date', () => {
    // JS reads 2023-09-31 as October 1, which is Sydney's DST start day; the real date gets the
    // arrow, the impossible one keeps the label it had before.
    expect(shiftLabel('2023-10-01', 'Australia/Sydney', false)).toBe(shiftSide('+10:00→+11:00 · Australia/Sydney'))
    expect(shiftLabel('2023-09-31', 'Australia/Sydney', false)).toBe(shiftSide('+11:00 · Australia/Sydney'))
    expect(attendanceShiftVsDayTimezoneLabel('Australia/Sydney', null, true, '2023-09-31'))
      .toBe('班次设置：+11:00 · 悉尼；当天考勤：无法读取当天考勤时区')
  })

  it('compares zones, not offsets: a transition day does not change same/different', () => {
    expect(sameAttendanceTimezone('US/Eastern', 'America/New_York')).toBe(true)
    expect(attendanceShiftVsDayTimezoneLabel('US/Eastern', day('2026-03-08', 'America/New_York'), false))
      .toBe('Shift setting and attendance that day use the same timezone: -05:00→-04:00 · America/New_York, source: Attendance group')
    // America/Toronto changes at the same instants as New York but is still a different zone.
    expect(sameAttendanceTimezone('America/Toronto', 'America/New_York')).toBe(false)
    expect(attendanceShiftVsDayTimezoneLabel('America/Toronto', day('2026-03-08', 'America/New_York'), false))
      .toBe('Shift setting: -05:00→-04:00 · America/Toronto; attendance that day: -05:00→-04:00 · America/New_York, source: Attendance group')
  })
})

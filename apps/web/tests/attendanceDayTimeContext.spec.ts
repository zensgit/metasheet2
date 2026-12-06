import { describe, expect, it, vi } from 'vitest'
import { formatTimezoneLabel } from '../src/utils/timezones'
import {
  attendanceDayTimezoneLabel,
  attendanceShiftVsDayTimezoneLabel,
  attendanceTimezoneSourcePhrase,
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
    expect(attendanceDayTimezoneLabel(parsed, false)).toBe('Attendance timezone: Asia/Singapore · Approved business trip')
    expect(parseAttendanceDayTimeContext(context, '2026-04-16')).toBeNull()
  })
  it('preserves legacy history without inventing a fingerprint or revision', () => {
    const legacy = { ...context, timezoneSource: 'legacy_record', mode: null,
      policyVersion: null, contextFingerprint: null, frozen: true }
    expect(parseAttendanceDayTimeContext(legacy, '2026-04-15')).toEqual(legacy)
    expect(attendanceDayTimezoneLabel(parseAttendanceDayTimeContext(legacy, '2026-04-15'), true))
      .toBe('考勤时区：Asia/Singapore · 历史记录（来源版本未知） · 已保存的班次')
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
      .toBe('班次设置：UTC+08:00 · 台北；当天考勤：UTC+00:00 · UTC，来自系统默认（多时区未启用）')
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', context, false))
      .toBe('Shift setting: UTC+08:00 · Asia/Taipei; attendance that day: UTC+00:00 · UTC, source: System default (multi-timezone off)')
  })

  it('merges into one label when the zones are equal, without the default-only note under multi-timezone', () => {
    const context = day({ effectiveTimezone: 'Asia/Taipei', timezoneSource: 'calculation_group', mode: 'multi_timezone', policyVersion: 3 })
    expect(context).not.toBeNull()
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', context, true))
      .toBe('班次设置与当天考勤时区一致：UTC+08:00 · 台北，来自考勤组')
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', context, false))
      .toBe('Shift setting and attendance that day use the same timezone: UTC+08:00 · Asia/Taipei, source: Attendance group')
  })

  it("says the day's zone is unavailable instead of guessing when the context is missing", () => {
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', null, true, '2026-04-15'))
      .toBe('班次设置：UTC+08:00 · 台北；当天考勤：无法读取当天考勤时区')
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', null, false, '2026-04-15'))
      .toBe('Shift setting: UTC+08:00 · Asia/Taipei; attendance that day: attendance timezone unavailable')
  })

  it.each(['UTC', 'Etc/UTC', 'Etc/GMT', 'GMT'])('treats the UTC alias %s as the same zone as UTC', (alias) => {
    expect(sameAttendanceTimezone(alias, 'UTC')).toBe(true)
    expect(sameAttendanceTimezone('Etc/UTC', alias)).toBe(true)
    expect(attendanceShiftVsDayTimezoneLabel(alias, day({}), true)).toMatch(/^班次设置与当天考勤时区一致：/)
  })

  it('says the shift zone is unknown when the shift has none (or is unresolved)', () => {
    expect(attendanceShiftVsDayTimezoneLabel(null, day({}), true))
      .toBe('班次设置：未知；当天考勤：UTC+00:00 · UTC，来自系统默认（多时区未启用）')
    expect(attendanceShiftVsDayTimezoneLabel('  ', null, false, '2026-04-15'))
      .toBe('Shift setting: unknown; attendance that day: attendance timezone unavailable')
  })

  it('keeps different zone names with the same offset apart', () => {
    expect(sameAttendanceTimezone('Asia/Shanghai', 'Asia/Taipei')).toBe(false)
    expect(sameAttendanceTimezone('', '')).toBe(false)
    const context = day({ effectiveTimezone: 'Asia/Shanghai', timezoneSource: 'employee_override', mode: 'multi_timezone', policyVersion: 1 })
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', context, true))
      .toBe('班次设置：UTC+08:00 · 台北；当天考勤：UTC+08:00 · 北京，来自员工配置')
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

// #7072 review: links and the full ICU UTC alias set compare equal; the offset label is anchored
// at noon UTC of the work date and never shares the shift table's cached "now" label.
describe('shift vs day timezone: canonical zones and the work-date anchor', () => {
  const day = (date: string, zone: string) => parseAttendanceDayTimeContext({
    targetWorkDate: date, effectiveTimezone: zone, timezoneSource: 'calculation_group',
    mode: 'multi_timezone', policyVersion: 1, contextFingerprint: 'e'.repeat(64), frozen: false,
  }, date)

  it('treats a link and its canonical zone as the same zone', () => {
    expect(sameAttendanceTimezone('US/Eastern', 'America/New_York')).toBe(true)
    expect(attendanceShiftVsDayTimezoneLabel('US/Eastern', day('2026-07-01', 'America/New_York'), false))
      .toBe('Shift setting and attendance that day use the same timezone: UTC-04:00 · America/New_York, source: Attendance group')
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

  it('labels a DST start day at noon UTC even after the shared label cached the pre-transition offset', () => {
    // 2026-03-08 New York switches to EDT at 07:00Z. Seed the shared cache as the shift table's
    // displayTimezone(new Date()) would at 05:30Z that day.
    expect(formatTimezoneLabel('America/New_York', new Date('2026-03-08T05:30:00.000Z'), 'en'))
      .toBe('UTC-05:00 · America/New_York')
    expect(attendanceShiftVsDayTimezoneLabel('Asia/Taipei', day('2026-03-08', 'America/New_York'), false))
      .toBe('Shift setting: UTC+08:00 · Asia/Taipei; attendance that day: UTC-04:00 · America/New_York, source: Attendance group')
  })

  it('does not write its noon anchor into the shared label cache on a DST end day', () => {
    // 2026-11-01 New York returns to EST at 06:00Z: noon UTC is EST, 05:30Z is still EDT.
    expect(attendanceShiftVsDayTimezoneLabel('America/New_York', null, false, '2026-11-01'))
      .toBe('Shift setting: UTC-05:00 · America/New_York; attendance that day: attendance timezone unavailable')
    expect(formatTimezoneLabel('America/New_York', new Date('2026-11-01T05:30:00.000Z'), 'en'))
      .toBe('UTC-04:00 · America/New_York')
  })
})

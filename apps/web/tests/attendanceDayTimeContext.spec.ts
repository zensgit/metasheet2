import { describe, expect, it } from 'vitest'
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

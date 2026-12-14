import { describe, expect, it } from 'vitest'
import {
  attendanceDayTimezoneLabel,
  attendanceShiftVsDayTimezoneLabel,
  formatAttendanceZoneLabel,
  parseAttendanceDayTimeContext,
} from '../src/views/attendance/attendanceDayTimeContext'
import { formatAttendanceDecisionInstant } from '../src/views/attendance/attendanceRequestDecisionTime'
import {
  formatTimezoneOffsetLabel,
  formatTimezoneOptionLabel,
} from '../src/views/attendance/attendanceTimezones'
import { resolveAttendanceWallTime } from '../src/views/attendance/attendanceWallTime'

const FORBIDDEN = /UTC|GMT/

function day(date: string, zone: string) {
  return parseAttendanceDayTimeContext({
    targetWorkDate: date,
    effectiveTimezone: zone,
    timezoneSource: 'calculation_group',
    mode: 'multi_timezone',
    policyVersion: 1,
    contextFingerprint: 'a'.repeat(64),
    frozen: false,
  }, date)
}

describe('attendance timezone labels never show the letters UTC or GMT', () => {
  const at = new Date('2026-06-01T04:00:00Z')

  it('puts the offset first, and drops the place when the id names none', () => {
    expect(formatTimezoneOffsetLabel('Asia/Bangkok', at)).toBe('+07:00')
    expect(formatTimezoneOptionLabel('Asia/Bangkok', at, 'zh')).toBe('+07:00 · 曼谷')
    expect(formatTimezoneOptionLabel('Asia/Bangkok', at, 'en')).toBe('+07:00 · Asia/Bangkok')
    expect(formatTimezoneOptionLabel('Asia/Tokyo', at, 'zh')).toBe('+09:00 · 东京')
    expect(formatTimezoneOptionLabel('Europe/London', new Date('2026-01-15T12:00:00Z'), 'zh')).toBe('+00:00 · 伦敦')
    expect(formatTimezoneOptionLabel('UTC', at, 'zh')).toBe('+00:00')
    expect(formatTimezoneOptionLabel('Etc/UTC', at, 'en')).toBe('+00:00')
    expect(formatTimezoneOptionLabel('Etc/GMT-7', at, 'zh')).toBe('+07:00')
    expect(formatAttendanceZoneLabel('UTC', '2026-06-01', true)).toBe('+00:00')
    expect(formatAttendanceZoneLabel('Etc/GMT-7', '2026-06-01', false)).toBe('+07:00')
    expect(formatAttendanceZoneLabel('America/New_York', '2026-03-08', true)).toContain('-05:00→-04:00')
    expect(formatAttendanceZoneLabel('America/New_York', '2026-03-08', true)).toContain('纽约')
  })

  it('keeps UTC and GMT out of every main label helper for the sample zones', () => {
    const cases: Array<{ zone: string; date: string; instant: Date; local: string }> = [
      { zone: 'Asia/Bangkok', date: '2026-06-01', instant: at, local: '2026-06-01T12:00:00' },
      { zone: 'Asia/Tokyo', date: '2026-06-01', instant: at, local: '2026-06-01T12:00:00' },
      { zone: 'Europe/London', date: '2026-01-15', instant: new Date('2026-01-15T12:00:00Z'), local: '2026-01-15T12:00:00' },
      { zone: 'America/New_York', date: '2026-03-07', instant: new Date('2026-03-07T17:00:00Z'), local: '2026-03-07T12:00:00' },
      { zone: 'America/New_York', date: '2026-03-08', instant: new Date('2026-03-08T12:00:00Z'), local: '2026-03-08T12:00:00' },
      { zone: 'America/New_York', date: '2026-03-09', instant: new Date('2026-03-09T16:00:00Z'), local: '2026-03-09T12:00:00' },
      { zone: 'UTC', date: '2026-06-01', instant: at, local: '2026-06-01T12:00:00' },
      { zone: 'Etc/UTC', date: '2026-06-01', instant: at, local: '2026-06-01T12:00:00' },
      { zone: 'Etc/GMT-7', date: '2026-06-01', instant: at, local: '2026-06-01T12:00:00' },
    ]
    const labels: string[] = []
    for (const sample of cases) {
      const context = day(sample.date, sample.zone)
      expect(context).not.toBeNull()
      labels.push(
        formatTimezoneOffsetLabel(sample.zone, sample.instant),
        formatTimezoneOptionLabel(sample.zone, sample.instant, 'en'),
        formatTimezoneOptionLabel(sample.zone, sample.instant, 'zh'),
        formatAttendanceZoneLabel(sample.zone, sample.date, false),
        formatAttendanceZoneLabel(sample.zone, sample.date, true),
        attendanceDayTimezoneLabel(context, false),
        attendanceDayTimezoneLabel(context, true),
        attendanceShiftVsDayTimezoneLabel('Asia/Taipei', context, false),
        attendanceShiftVsDayTimezoneLabel('Asia/Taipei', context, true),
        formatAttendanceDecisionInstant(sample.instant.toISOString(), 'en-US', sample.zone) ?? '',
        formatAttendanceDecisionInstant(sample.instant.toISOString(), 'zh-CN', sample.zone) ?? '',
      )
      for (const choice of resolveAttendanceWallTime(sample.local, sample.zone).choices) {
        labels.push(choice.offsetLabel)
      }
    }
    const fold = resolveAttendanceWallTime('2026-11-01T01:30:00', 'America/New_York')
    expect(fold.kind).toBe('fold')
    for (const choice of fold.choices) labels.push(choice.offsetLabel)
    for (const label of labels) {
      expect(label, label).not.toMatch(FORBIDDEN)
      expect(label.length).toBeGreaterThan(0)
    }
  })
})

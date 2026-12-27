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
import {
  companyZoneCountHint,
  companyZonePageHint,
  companyZoneStatusHint,
  companyZoneRecordsHint,
  companyZoneRecordsUnsetHint,
  companyZoneUnsetHint,
  deviceLocalLine,
  deviceZonePageHint,
  formatAttendanceRowInstant,
  formatCompanyInstant,
  formatDeviceInstant,
  otherZoneItems,
  zoneClockLabel,
  zoneSecondaryLine,
  zoneSecondaryRangeLine,
} from '../src/views/attendance/attendanceCompanyZoneDisplay'

const FORBIDDEN = /utc|gmt/i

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
    expect(formatTimezoneOptionLabel('utc', at, 'zh')).toBe('+00:00')
    expect(formatTimezoneOptionLabel('etc/utc', at, 'en')).toBe('+00:00')
    expect(formatTimezoneOptionLabel('etc/GMT-7', at, 'zh')).toBe('+07:00')
    expect(formatTimezoneOptionLabel('Etc/gmt+5', at, 'en')).toBe('-05:00')
    expect(formatAttendanceZoneLabel('UTC', '2026-06-01', true)).toBe('+00:00')
    expect(formatAttendanceZoneLabel('utc', '2026-06-01', true)).toBe('+00:00')
    expect(formatAttendanceZoneLabel('Etc/GMT-7', '2026-06-01', false)).toBe('+07:00')
    expect(formatAttendanceZoneLabel('etc/GMT-7', '2026-06-01', false)).toBe('+07:00')
    expect(formatAttendanceZoneLabel('Etc/gmt+5', '2026-06-01', true)).toBe('-05:00')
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
      { zone: 'utc', date: '2026-06-01', instant: at, local: '2026-06-01T12:00:00' },
      { zone: 'etc/GMT-7', date: '2026-06-01', instant: at, local: '2026-06-01T12:00:00' },
      { zone: 'Etc/gmt+5', date: '2026-06-01', instant: at, local: '2026-06-01T12:00:00' },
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
    // Company-zone display (2026-12-17): every new helper, with each sample as the company zone and
    // Tokyo / New York / Kathmandu as the other zone, in both locales.
    for (const sample of cases) {
      const value = sample.instant.toISOString()
      for (const other of ['Asia/Tokyo', 'America/New_York', 'Asia/Kathmandu', sample.zone]) {
        for (const isZh of [true, false]) {
          const locale = isZh ? 'zh-CN' : 'en-US'
          labels.push(...[
            formatCompanyInstant(value, locale, sample.zone),
            formatDeviceInstant(value, locale, other),
            zoneSecondaryLine(value, locale, other, sample.zone, isZh, 'request'),
            zoneSecondaryLine(value, locale, other, sample.zone, isZh, 'destination'),
            zoneSecondaryRangeLine(value, null, locale, other, sample.zone, isZh),
            deviceLocalLine(sample.instant, sample.zone, other, isZh),
            companyZonePageHint(sample.zone, sample.instant, isZh),
            companyZoneStatusHint(sample.zone, sample.instant, isZh),
            companyZoneCountHint(sample.zone, sample.instant, isZh),
            companyZoneUnsetHint(isZh),
            deviceZonePageHint(other, sample.instant, isZh),
            formatAttendanceRowInstant(value, locale, 'org-a', { zone: sample.zone, orgId: 'org-a', state: 'ready' }, other),
            zoneSecondaryLine(value, locale, other, sample.zone, isZh, 'punch'),
            zoneClockLabel([value], other, null, isZh),
            companyZoneRecordsHint(sample.zone, sample.instant, isZh, true),
            companyZoneRecordsUnsetHint(isZh),
            formatAttendanceRowInstant(value, locale, 'org-b', { zone: sample.zone, orgId: 'org-a', state: 'ready' }, other),
            // From March to November, so a zone with daylight saving time shows its two offsets.
            ...(['clock', 'request'] as const).flatMap(style =>
              otherZoneItems([value, '2026-11-15T12:00:00.000Z'], [other, 'Europe/London'], sample.zone, isZh, style) ?? [])
              .flatMap(item => [item.place, ...item.ends]),
          ].filter((label): label is string => typeof label === 'string' && label.length > 0))
        }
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

  it('shows no listed zone that names an offset instead of a city', () => {
    for (const isZh of [true, false]) {
      for (const style of ['clock', 'request'] as const) {
        expect(otherZoneItems([at], ['UTC', 'Etc/GMT-7'], 'Asia/Shanghai', isZh, style)).toBeNull()
        expect(otherZoneItems([at], ['UTC', 'Etc/GMT-7'], 'America/New_York', isZh, style)).toBeNull()
      }
    }
  })
})

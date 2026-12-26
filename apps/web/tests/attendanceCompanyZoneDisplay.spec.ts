import { afterEach, describe, expect, it } from 'vitest'
import { createApp, type App } from 'vue'
import {
  attendanceSnapshotInstantLabels,
  companyZoneCountHint,
  companyZoneDegradedHint,
  companyZoneDisplayLocale,
  companyZoneFromCurrentContext,
  companyZoneFromDefaultRule,
  companyZoneFromRulesMe,
  companyZonePageHint,
  companyZoneStatusHint,
  companyZoneRecordsHint,
  companyZoneRecordsUnsetHint,
  companyZoneUnsetHint,
  deviceLocalLine,
  deviceZonePageHint,
  displayTimezonesFromRulesMe,
  formatAttendanceRowInstant,
  formatCompanyInstant,
  formatDeviceInstant,
  offsetsDiffer,
  otherZoneItems,
  sameAttendanceZone,
  shownOtherZones,
  splitZoneLabel,
  zoneClockLabel,
  zoneSecondaryLine,
  zoneSecondaryRangeLine,
  type AttendanceOtherZoneItem,
} from '../src/views/attendance/attendanceCompanyZoneDisplay'
import AttendanceOtherZonesLine from '../src/views/attendance/AttendanceOtherZonesLine.vue'
import { formatAttendanceClockTime, formatAttendanceDateKey } from '../src/views/attendance/attendanceDateTimePresentation'
import { parseAttendanceCurrentTimeContext } from '../src/views/attendance/attendanceCurrentTimeContext'

const FORBIDDEN = /utc|gmt/i

function context(zone: string, source = 'system_default', mode = 'default_only') {
  return {
    resolvedForInstant: '2026-12-13T01:00:00.000Z',
    effectiveTimezone: zone,
    timezoneSource: source,
    mode,
    policyVersion: 1,
    referenceId: 'rule-a',
    version: 1,
    currentLocalDate: new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date('2026-12-13T01:00:00.000Z')),
    nextEffectiveBoundary: null,
  }
}

describe('company zone sources', () => {
  it('takes only a system_default context as the company zone', () => {
    expect(companyZoneFromCurrentContext(parseAttendanceCurrentTimeContext(context('Asia/Shanghai')))).toBe('Asia/Shanghai')
    expect(companyZoneFromCurrentContext(parseAttendanceCurrentTimeContext(context('Asia/Tokyo', 'trip', 'multi_timezone')))).toBeNull()
    expect(companyZoneFromCurrentContext(null)).toBeNull()
  })

  it('reads rules/me data and refuses an organization mismatch', () => {
    const data = { orgId: 'org-a', attendanceTimeContext: context('Asia/Shanghai') }
    expect(companyZoneFromRulesMe(data)).toBe('Asia/Shanghai')
    expect(companyZoneFromRulesMe(data, 'org-a')).toBe('Asia/Shanghai')
    expect(companyZoneFromRulesMe(data, 'org-b')).toBeNull()
    expect(companyZoneFromRulesMe(data, '')).toBeNull()
    expect(companyZoneFromRulesMe(data, null)).toBeNull()
    expect(companyZoneFromRulesMe({ orgId: 'org-a', attendanceTimeContext: { effectiveTimezone: 'Asia/Shanghai' } })).toBeNull()
    expect(companyZoneFromRulesMe(null)).toBeNull()
  })

  it('accepts a default rule only when it is this organization\'s own saved rule with a real zone', () => {
    expect(companyZoneFromDefaultRule({ id: 'r', orgId: 'org-a', timezone: 'Asia/Shanghai' }, 'org-a')).toBe('Asia/Shanghai')
    expect(companyZoneFromDefaultRule({ id: 'r', orgId: 'org-x', timezone: 'Asia/Shanghai' }, 'org-a')).toBeNull()
    expect(companyZoneFromDefaultRule({ timezone: 'UTC' }, 'org-a')).toBeNull()
    expect(companyZoneFromDefaultRule({ id: 'r', orgId: 'org-a', timezone: 'UTC' }, 'org-a')).toBeNull()
    expect(companyZoneFromDefaultRule({ id: 'r', orgId: 'org-a', timezone: 'Asia/Shanghai' }, '')).toBeNull()
  })
})

describe('offset comparison', () => {
  const winter = new Date('2026-12-13T01:00:00Z')
  it('compares offsets, not ids', () => {
    expect(offsetsDiffer('Asia/Taipei', 'Asia/Shanghai', winter)).toBe(false)
    expect(offsetsDiffer('Asia/Tokyo', 'Asia/Shanghai', winter)).toBe(true)
    expect(offsetsDiffer('Europe/London', 'UTC', winter)).toBe(false)
    expect(offsetsDiffer('Europe/London', 'UTC', new Date('2026-07-01T12:00:00Z'))).toBe(true)
    expect(offsetsDiffer('invalid/zone', 'Asia/Shanghai', winter)).toBe(false)
    expect(offsetsDiffer(null, 'Asia/Shanghai', winter)).toBe(false)
  })

  it('follows New York across both 2026 DST changes', () => {
    // Bogota stays -05:00; New York is -05:00 before 2026-03-08 07:00Z and from 2026-11-01 06:00Z.
    expect(offsetsDiffer('America/New_York', 'America/Bogota', new Date('2026-03-08T06:59:00Z'))).toBe(false)
    expect(offsetsDiffer('America/New_York', 'America/Bogota', new Date('2026-03-08T07:00:00Z'))).toBe(true)
    expect(offsetsDiffer('America/New_York', 'America/Bogota', new Date('2026-11-01T05:59:00Z'))).toBe(true)
    expect(offsetsDiffer('America/New_York', 'America/Bogota', new Date('2026-11-01T06:00:00Z'))).toBe(false)
  })
})

describe('company instants and secondary lines', () => {
  const value = '2026-12-13T01:00:00.000Z'
  it('formats the company instant with the offset-first label', () => {
    expect(formatCompanyInstant(value, 'zh-CN', 'Asia/Shanghai')).toBe('2026/12/13 09:00:00 (+08:00 · 北京)')
    expect(formatCompanyInstant(value, 'en-US', 'Asia/Shanghai')).toBe('12/13/2026, 9:00:00 AM (+08:00 · Asia/Shanghai)')
    expect(formatCompanyInstant(value, 'zh-CN', 'UTC')).toBe('2026/12/13 01:00:00 (+00:00)')
    expect(formatCompanyInstant(value, 'zh-CN', null)).toBeNull()
    expect(formatCompanyInstant('not-a-date', 'zh-CN', 'Asia/Shanghai')).toBeNull()
  })

  it('adds the own-zone line only when its offset differs', () => {
    expect(zoneSecondaryLine(value, 'zh-CN', 'Asia/Tokyo', 'Asia/Shanghai', true)).toBe('考勤时区 2026/12/13 10:00:00（+09:00 · 东京）')
    expect(zoneSecondaryLine(value, 'en-US', 'Asia/Tokyo', 'Asia/Shanghai', false)).toBe('Attendance timezone: 12/13/2026, 10:00:00 AM (+09:00 · Asia/Tokyo)')
    expect(zoneSecondaryLine(value, 'zh-CN', 'Asia/Tokyo', 'Asia/Shanghai', true, 'destination')).toBe('目的地时间 2026/12/13 10:00:00（+09:00 · 东京）')
    expect(zoneSecondaryLine(value, 'en-US', 'Asia/Tokyo', 'Asia/Shanghai', false, 'destination')).toBe('Destination time: 12/13/2026, 10:00:00 AM (+09:00 · Asia/Tokyo)')
    expect(zoneSecondaryLine(value, 'zh-CN', 'Asia/Taipei', 'Asia/Shanghai', true)).toBeNull()
    expect(zoneSecondaryLine(value, 'zh-CN', 'Asia/Shanghai', 'Asia/Shanghai', true)).toBeNull()
    expect(zoneSecondaryLine(value, 'zh-CN', 'Asia/Tokyo', null, true)).toBeNull()
    expect(zoneSecondaryLine(value, 'zh-CN', null, 'Asia/Shanghai', true)).toBeNull()
    expect(zoneSecondaryLine(value, 'zh-CN', 'UTC', 'Asia/Shanghai', true)).toBe('考勤时区 2026/12/13 01:00:00（+00:00）')
  })

  it('joins a requested pair into one request-zone line, labeling each end only across an offset change', () => {
    const out = '2026-12-13T10:00:00.000Z'
    expect(zoneSecondaryRangeLine(value, out, 'zh-CN', 'Asia/Tokyo', 'Asia/Shanghai', true)).toBe('申请时区 2026/12/13 10:00:00 – 2026/12/13 19:00:00（+09:00 · 东京）')
    expect(zoneSecondaryRangeLine(value, out, 'en-US', 'Asia/Tokyo', 'Asia/Shanghai', false)).toBe('Request zone: 12/13/2026, 10:00:00 AM – 12/13/2026, 7:00:00 PM (+09:00 · Asia/Tokyo)')
    expect(zoneSecondaryRangeLine(value, out, 'zh-CN', 'Asia/Taipei', 'Asia/Shanghai', true)).toBeNull()
    expect(zoneSecondaryRangeLine(value, out, 'zh-CN', 'Asia/Tokyo', null, true)).toBeNull()
    expect(zoneSecondaryRangeLine('2026-03-07T12:00:00.000Z', '2026-03-09T12:00:00.000Z', 'zh-CN', 'America/New_York', 'Asia/Shanghai', true))
      .toBe('申请时区 2026/3/7 07:00:00（-05:00 · 纽约） – 2026/3/9 08:00:00（-04:00 · 纽约）')
  })

  it('shows only the end that exists for a single-ended request, never a dangling range', () => {
    const out = '2026-12-13T10:00:00.000Z'
    expect(zoneSecondaryRangeLine(value, null, 'zh-CN', 'Asia/Tokyo', 'Asia/Shanghai', true)).toBe('申请时区 2026/12/13 10:00:00（+09:00 · 东京）')
    expect(zoneSecondaryRangeLine(null, out, 'zh-CN', 'Asia/Tokyo', 'Asia/Shanghai', true)).toBe('申请时区 2026/12/13 19:00:00（+09:00 · 东京）')
    expect(zoneSecondaryRangeLine('', out, 'en-US', 'Asia/Tokyo', 'Asia/Shanghai', false)).toBe('Request zone: 12/13/2026, 7:00:00 PM (+09:00 · Asia/Tokyo)')
    expect(zoneSecondaryRangeLine(null, null, 'zh-CN', 'Asia/Tokyo', 'Asia/Shanghai', true)).toBeNull()
    for (const text of [zoneSecondaryRangeLine(value, null, 'zh-CN', 'Asia/Tokyo', 'Asia/Shanghai', true), zoneSecondaryRangeLine(null, out, 'zh-CN', 'Asia/Tokyo', 'Asia/Shanghai', true)]) {
      expect(text).not.toContain('--')
      expect(text).not.toContain('–')
    }
  })

  it('labels a request\'s own zone 申请时区 / Request zone, never the hero\'s 考勤时区', () => {
    expect(zoneSecondaryLine(value, 'zh-CN', 'Asia/Tokyo', 'Asia/Shanghai', true, 'request')).toBe('申请时区 2026/12/13 10:00:00（+09:00 · 东京）')
    expect(zoneSecondaryLine(value, 'en-US', 'Asia/Tokyo', 'Asia/Shanghai', false, 'request')).toBe('Request zone: 12/13/2026, 10:00:00 AM (+09:00 · Asia/Tokyo)')
    expect(zoneSecondaryRangeLine(value, null, 'zh-CN', 'Asia/Tokyo', 'Asia/Shanghai', true)).not.toContain('考勤时区')
  })

  it('shows a crossed date in the own zone', () => {
    expect(zoneSecondaryLine('2026-12-13T15:30:00.000Z', 'zh-CN', 'Asia/Tokyo', 'Asia/Shanghai', true))
      .toBe('考勤时区 2026/12/14 00:30:00（+09:00 · 东京）')
  })
})

describe('report records and today\'s punches', () => {
  const morning = '2026-12-13T01:00:00.000Z'
  const evening = '2026-12-13T10:00:00.000Z'

  it('labels clocks only when the day\'s zone has another offset than the company, or no company zone is known', () => {
    expect(zoneClockLabel([morning, evening], 'Asia/Tokyo', 'Asia/Shanghai', true)).toBe('+09:00 · 东京')
    expect(zoneClockLabel([morning, null], 'Asia/Tokyo', 'Asia/Shanghai', false)).toBe('+09:00 · Asia/Tokyo')
    expect(zoneClockLabel([evening], 'UTC', 'Asia/Shanghai', true)).toBe('+00:00')
    expect(zoneClockLabel([morning, evening], 'Asia/Taipei', 'Asia/Shanghai', true)).toBeNull()
    expect(zoneClockLabel([morning, evening], 'Asia/Shanghai', null, true)).toBe('+08:00 · 北京')
    expect(zoneClockLabel([null, ''], 'Asia/Tokyo', 'Asia/Shanghai', true)).toBeNull()
    expect(zoneClockLabel([morning], null, 'Asia/Shanghai', true)).toBeNull()
  })

  it('uses the offset at each clock\'s own instant around a clock change', () => {
    // New York leaves daylight saving on 2026-11-01 06:00Z: a night shift has one clock on each side.
    const before = '2026-11-01T03:00:00.000Z'
    const after = '2026-11-01T11:00:00.000Z'
    expect(zoneClockLabel([before, after], 'America/New_York', 'America/New_York', true)).toBe('-04:00 · 纽约 / -05:00 · 纽约')
    expect(zoneClockLabel([before], 'America/New_York', 'America/New_York', true)).toBeNull()
    // London and New York are four hours apart for one week in the year, five otherwise.
    expect(zoneClockLabel(['2026-07-07T13:00:00.000Z'], 'Europe/London', 'America/New_York', true)).toBe('+01:00 · 伦敦')
    expect(zoneClockLabel(['2026-12-07T13:00:00.000Z'], 'Europe/London', 'America/New_York', true)).toBe('+00:00 · 伦敦')
    // Phoenix has no daylight saving: the same offset as Denver in winter only.
    expect(zoneClockLabel(['2026-12-07T13:00:00.000Z'], 'America/Phoenix', 'America/Denver', false)).toBeNull()
    expect(zoneClockLabel(['2026-07-07T13:00:00.000Z'], 'America/Phoenix', 'America/Denver', false)).toBe('-07:00 · America/Phoenix')
  })

  it('names the company zone above the records and mentions days in another zone only when there are some', () => {
    const at = new Date(morning)
    expect(companyZoneRecordsHint('Asia/Shanghai', at, true, false)).toBe('以下时间为公司时区 +08:00 · 北京')
    expect(companyZoneRecordsHint('Asia/Shanghai', at, true, true)).toBe('以下时间为公司时区 +08:00 · 北京，旁边标注了其他时区的除外')
    expect(companyZoneRecordsHint('America/New_York', at, false, true))
      .toBe('Times below are in the company timezone: America/New_York, except where another timezone is shown beside the time')
    expect(companyZoneRecordsHint(null, at, true, true)).toBeNull()
    expect(companyZoneRecordsUnsetHint(true)).toBe('公司时区尚未设置，以下时间按各记录的考勤时区显示')
    expect(companyZoneRecordsUnsetHint(false)).toBe("The company timezone is not set yet. Times below use each record's attendance timezone.")
  })

  it('names a punch\'s own zone 打卡时区 / Punch zone', () => {
    expect(zoneSecondaryLine(morning, 'zh-CN', 'Asia/Tokyo', 'Asia/Shanghai', true, 'punch')).toBe('打卡时区 2026/12/13 10:00:00（+09:00 · 东京）')
    expect(zoneSecondaryLine(morning, 'en-US', 'Asia/Tokyo', 'Asia/Shanghai', false, 'punch')).toBe('Punch zone: 12/13/2026, 10:00:00 AM (+09:00 · Asia/Tokyo)')
  })
})

describe('device-local line', () => {
  const now = new Date('2026-12-13T00:05:00Z')
  it('shows the device time with the place, only when the offset differs', () => {
    expect(deviceLocalLine(now, 'Asia/Shanghai', 'Asia/Tokyo', true)).toBe('当地 09:05（东京）')
    expect(deviceLocalLine(now, 'Asia/Shanghai', 'Asia/Tokyo', false)).toBe('Local 09:05 (Asia/Tokyo)')
    expect(deviceLocalLine(now, 'Asia/Shanghai', 'Asia/Taipei', true)).toBeNull()
    expect(deviceLocalLine(now, 'Asia/Shanghai', 'Asia/Shanghai', true)).toBeNull()
    expect(deviceLocalLine(now, null, 'Asia/Tokyo', true)).toBeNull()
    expect(deviceLocalLine(now, 'Asia/Shanghai', null, true)).toBeNull()
  })

  it('shows the offset in zh when the city dictionary has no name for the device zone', () => {
    expect(deviceLocalLine(now, 'Asia/Shanghai', 'Asia/Kathmandu', true)).toBe('当地 05:50（+05:45）')
    expect(deviceLocalLine(now, 'Asia/Shanghai', 'Asia/Katmandu', true)).toBe('当地 05:50（+05:45）')
    expect(deviceLocalLine(now, 'Asia/Shanghai', 'Asia/Kathmandu', false)).toBe('Local 05:50 (Asia/Kathmandu)')
  })

  it('shows only the offset for a device zone without a place', () => {
    expect(deviceLocalLine(now, 'Asia/Shanghai', 'Etc/GMT-9', true)).toBe('当地 09:05（+09:00）')
    expect(deviceLocalLine(now, 'Asia/Shanghai', 'UTC', false)).toBe('Local 00:05 (+00:00)')
    expect(deviceLocalLine(now, 'Asia/Shanghai', 'Etc/UTC', true)).toBe('当地 00:05（+00:00）')
  })

  it('adds the month and day when the device date differs from the company date', () => {
    expect(deviceLocalLine(new Date('2026-12-13T15:30:00Z'), 'Asia/Shanghai', 'Asia/Tokyo', true)).toBe('当地 12-14 00:30（东京）')
    expect(deviceLocalLine(new Date('2026-12-13T02:00:00Z'), 'Asia/Shanghai', 'America/New_York', true)).toBe('当地 12-12 21:00（纽约）')
  })

  it('follows DST in the device zone', () => {
    // Company Bogota (-05:00): New York matches it in winter and differs in summer.
    expect(deviceLocalLine(new Date('2026-03-08T06:30:00Z'), 'America/Bogota', 'America/New_York', true)).toBeNull()
    expect(deviceLocalLine(new Date('2026-03-08T07:30:00Z'), 'America/Bogota', 'America/New_York', true)).toBe('当地 03:30（纽约）')
    expect(deviceLocalLine(new Date('2026-11-01T05:30:00Z'), 'America/Bogota', 'America/New_York', true)).toBe('当地 01:30（纽约）')
    expect(deviceLocalLine(new Date('2026-11-01T06:30:00Z'), 'America/Bogota', 'America/New_York', true)).toBeNull()
  })
})

describe('page hints', () => {
  const at = new Date('2026-12-13T01:00:00Z')
  it('states the company zone, or that it could not be read', () => {
    expect(companyZonePageHint('Asia/Shanghai', at, true)).toBe('以下时间为公司时区 +08:00 · 北京')
    expect(companyZonePageHint('Asia/Shanghai', at, false)).toBe('Times below are in the company timezone: +08:00 · Asia/Shanghai')
    expect(companyZonePageHint('UTC', at, true)).toBe('以下时间为公司时区 +00:00')
    expect(companyZonePageHint(null, at, true)).toBe('公司时区未能读取，以下时间按各记录的考勤时区显示')
    expect(companyZonePageHint(null, at, false)).toBe("The company timezone could not be read. Times below use each record's attendance timezone.")
    expect(companyZoneDegradedHint(true)).toBe('公司时区未能读取，以下时间按本机时区显示')
    expect(companyZoneDegradedHint(false)).toBe("The company timezone could not be read. Times below use this device's timezone.")
  })

  it('separates a zone that is not set, and a page that read none, from a failed read', () => {
    expect(companyZoneUnsetHint(true)).toBe('公司时区尚未设置，以下时间按本机时区显示')
    expect(companyZoneUnsetHint(false)).toBe("The company timezone is not set yet. Times below use this device's timezone.")
    expect(deviceZonePageHint('Asia/Shanghai', at, true)).toBe('以下时间按本机时区 +08:00 · 北京 显示')
    expect(deviceZonePageHint('Asia/Shanghai', at, false)).toBe("Times below use this device's timezone: +08:00 · Asia/Shanghai")
    expect(deviceZonePageHint('UTC', at, true)).toBe('以下时间按本机时区 +00:00 显示')
    expect(deviceZonePageHint(null, at, true)).toBe('以下时间按本机时区显示')
    expect(deviceZonePageHint(null, at, false)).toBe("Times below use this device's timezone.")
  })

  it('has a variant for cards that count days and list no clock time', () => {
    expect(companyZoneCountHint('Asia/Shanghai', at, true)).toBe('按公司时区 +08:00 · 北京 统计')
    expect(companyZoneCountHint('Asia/Shanghai', at, false)).toBe('Counted in the company timezone: +08:00 · Asia/Shanghai')
    expect(companyZoneCountHint(null, at, true)).toBeNull()
  })

  it('has a status-banner variant that reads as a clause, not as "times below"', () => {
    expect(companyZoneStatusHint('Asia/Shanghai', at, true)).toBe('时间按公司时区 +08:00 · 北京')
    expect(companyZoneStatusHint('Asia/Shanghai', at, false)).toBe('Times in the company timezone: +08:00 · Asia/Shanghai')
    expect(companyZoneStatusHint('UTC', at, true)).toBe('时间按公司时区 +00:00')
    expect(companyZoneStatusHint(null, at, true)).toBeNull()
  })
})

describe('attendance rows in mixed approval lists', () => {
  const value = '2026-12-13T01:00:00.000Z'
  const ready = { zone: 'Asia/Shanghai', orgId: 'org-a', state: 'ready' as const }
  it('shows a row of the reader\'s organization in the company zone', () => {
    expect(formatAttendanceRowInstant(value, 'zh-CN', 'org-a', ready, 'America/New_York')).toBe('2026/12/13 09:00:00 (+08:00 · 北京)')
  })

  it('falls back to the labeled device zone for another organization, a missing org or no company zone', () => {
    const device = '2026/12/12 20:00:00 (-05:00 · 纽约)'
    expect(formatAttendanceRowInstant(value, 'zh-CN', 'org-b', ready, 'America/New_York')).toBe(device)
    expect(formatAttendanceRowInstant(value, 'zh-CN', null, ready, 'America/New_York')).toBe(device)
    expect(formatAttendanceRowInstant(value, 'zh-CN', 'org-a', { zone: null, orgId: 'org-a', state: 'unavailable' }, 'America/New_York')).toBe(device)
    expect(formatAttendanceRowInstant(value, 'zh-CN', 'org-a', { zone: null, orgId: null, state: 'idle' }, 'America/New_York')).toBe(device)
    expect(formatAttendanceRowInstant(value, 'zh-CN', 'org-a', { zone: null, orgId: 'org-a', state: 'unset' }, 'America/New_York')).toBe(device)
    expect(formatAttendanceRowInstant(value, 'zh-CN', 'org-a', { zone: null, orgId: null, state: 'idle' }, 'UTC')).toBe('2026/12/13 01:00:00 (+00:00)')
  })

  it('shows a placeholder while the company zone is still loading, never the device zone', () => {
    expect(formatAttendanceRowInstant(value, 'zh-CN', 'org-a', { zone: null, orgId: null, state: 'loading' }, 'America/New_York')).toBe('…')
    expect(formatAttendanceRowInstant('', 'zh-CN', 'org-a', ready, 'America/New_York')).toBeNull()
    expect(formatAttendanceRowInstant('not-a-date', 'zh-CN', 'org-a', ready, 'America/New_York')).toBeNull()
  })
})

// Owner ruling 2026-12-22: each company sets its own zone, daylight saving time included. The 2026
// changes: New York 03-08 07:00Z and 11-01 06:00Z, London 03-29 01:00Z and 10-25 01:00Z.
describe('company zones with daylight saving time or a half-hour offset', () => {
  it.each([
    ['America/New_York', '2026-03-08T06:59:00.000Z', '2026/3/8 01:59:00 (-05:00 · 纽约)'],
    ['America/New_York', '2026-03-08T07:00:00.000Z', '2026/3/8 03:00:00 (-04:00 · 纽约)'],
    ['America/New_York', '2026-11-01T05:30:00.000Z', '2026/11/1 01:30:00 (-04:00 · 纽约)'],
    ['America/New_York', '2026-11-01T06:30:00.000Z', '2026/11/1 01:30:00 (-05:00 · 纽约)'],
    ['Europe/London', '2026-03-29T00:59:00.000Z', '2026/3/29 00:59:00 (+00:00 · 伦敦)'],
    ['Europe/London', '2026-03-29T01:00:00.000Z', '2026/3/29 02:00:00 (+01:00 · 伦敦)'],
    ['Europe/London', '2026-10-25T00:30:00.000Z', '2026/10/25 01:30:00 (+01:00 · 伦敦)'],
    ['Europe/London', '2026-10-25T01:30:00.000Z', '2026/10/25 01:30:00 (+00:00 · 伦敦)'],
    ['Asia/Kolkata', '2026-12-13T01:00:00.000Z', '2026/12/13 06:30:00 (+05:30 · 加尔各答)'],
  ])('%s: %s carries the offset at its own instant', (zone, value, shown) => {
    expect(formatCompanyInstant(value, 'zh-CN', zone)).toBe(shown)
    expect(formatAttendanceRowInstant(value, 'zh-CN', 'org-a', { zone, orgId: 'org-a', state: 'ready' }, 'Asia/Tokyo')).toBe(shown)
  })

  it.each([
    ['America/New_York', '纽约'],
    ['Europe/London', '伦敦'],
    ['Australia/Sydney', '悉尼'],
    ['Africa/Casablanca', 'Africa/Casablanca'],
  ])('a page sentence names %s without an offset, whatever half of the year it is written in', (zone, zh) => {
    for (const at of [new Date('2026-01-15T12:00:00Z'), new Date('2026-07-15T12:00:00Z')]) {
      expect(companyZonePageHint(zone, at, true)).toBe(`以下时间为公司时区 ${zh}`)
      expect(companyZonePageHint(zone, at, false)).toBe(`Times below are in the company timezone: ${zone}`)
      expect(companyZoneStatusHint(zone, at, true)).toBe(`时间按公司时区 ${zh}`)
      expect(companyZoneCountHint(zone, at, true)).toBe(`按公司时区 ${zh} 统计`)
      expect(deviceZonePageHint(zone, at, true)).toBe(`以下时间按本机时区 ${zh} 显示`)
      expect(deviceZonePageHint(zone, at, false)).toBe(`Times below use this device's timezone: ${zone}`)
    }
  })

  it('a page sentence notices a change of a few weeks (Ramadan time in Morocco, 2025)', () => {
    expect(companyZonePageHint('Africa/Casablanca', new Date('2025-07-15T12:00:00Z'), true)).toBe('以下时间为公司时区 Africa/Casablanca')
  })

  it('a page sentence keeps the offset of a zone that has one all year, at the given instant', () => {
    const at = new Date('2026-07-15T12:00:00Z')
    expect(companyZonePageHint('Asia/Kolkata', at, true)).toBe('以下时间为公司时区 +05:30 · 加尔各答')
    expect(companyZoneCountHint('Asia/Kolkata', at, false)).toBe('Counted in the company timezone: +05:30 · Asia/Kolkata')
    // Moscow moved from +04:00 to +03:00 for good in 2014.
    expect(companyZonePageHint('Europe/Moscow', new Date('2013-07-15T12:00:00Z'), true)).toBe('以下时间为公司时区 +04:00 · 莫斯科')
    expect(companyZonePageHint('Europe/Moscow', at, true)).toBe('以下时间为公司时区 +03:00 · 莫斯科')
    expect(companyZonePageHint('Etc/GMT-9', at, true)).toBe('以下时间为公司时区 +09:00')
  })

  it('the device line follows both London changes and a half-hour company offset', () => {
    // Lagos stays at +01:00, London's summer offset.
    expect(deviceLocalLine(new Date('2026-03-29T00:59:00Z'), 'Europe/London', 'Africa/Lagos', true)).toBe('当地 01:59（拉各斯）')
    expect(deviceLocalLine(new Date('2026-03-29T01:00:00Z'), 'Europe/London', 'Africa/Lagos', true)).toBeNull()
    expect(deviceLocalLine(new Date('2026-10-25T00:59:00Z'), 'Europe/London', 'Africa/Lagos', true)).toBeNull()
    expect(deviceLocalLine(new Date('2026-10-25T01:00:00Z'), 'Europe/London', 'Africa/Lagos', true)).toBe('当地 02:00（拉各斯）')
    expect(deviceLocalLine(new Date('2026-03-08T06:59:00Z'), 'America/New_York', 'Europe/London', true)).toBe('当地 06:59（伦敦）')
    expect(deviceLocalLine(new Date('2026-03-08T07:00:00Z'), 'America/New_York', 'Europe/London', true)).toBe('当地 07:00（伦敦）')
    expect(deviceLocalLine(new Date('2026-12-13T01:00:00Z'), 'Asia/Kolkata', 'Asia/Shanghai', true)).toBe('当地 09:00（北京）')
    expect(deviceLocalLine(new Date('2026-12-13T01:00:00Z'), 'Asia/Kolkata', 'Asia/Colombo', true)).toBeNull()
    expect(deviceLocalLine(new Date('2026-12-13T01:00:00Z'), 'America/New_York', 'Asia/Kolkata', true)).toBe('当地 12-13 06:30（加尔各答）')
  })

  it.each([
    ['New York, spring', '2026-03-08T03:00:00.000Z', '2026-03-08T10:00:00.000Z', 'America/New_York', 'Asia/Kolkata',
      '申请时区 2026/3/7 22:00:00（-05:00 · 纽约） – 2026/3/8 06:00:00（-04:00 · 纽约）'],
    ['New York, autumn', '2026-11-01T02:00:00.000Z', '2026-11-01T11:00:00.000Z', 'America/New_York', 'Asia/Kolkata',
      '申请时区 2026/10/31 22:00:00（-04:00 · 纽约） – 2026/11/1 06:00:00（-05:00 · 纽约）'],
    ['London, spring', '2026-03-28T22:00:00.000Z', '2026-03-29T05:00:00.000Z', 'Europe/London', 'America/New_York',
      '申请时区 2026/3/28 22:00:00（+00:00 · 伦敦） – 2026/3/29 06:00:00（+01:00 · 伦敦）'],
    ['London, autumn', '2026-10-24T21:00:00.000Z', '2026-10-25T06:00:00.000Z', 'Europe/London', 'America/New_York',
      '申请时区 2026/10/24 22:00:00（+01:00 · 伦敦） – 2026/10/25 06:00:00（+00:00 · 伦敦）'],
    // The company changes, the request zone does not: Bogota equals New York at the end only.
    ['company New York, autumn', '2026-11-01T02:00:00.000Z', '2026-11-01T11:00:00.000Z', 'America/Bogota', 'America/New_York',
      '申请时区 2026/10/31 21:00:00 – 2026/11/1 06:00:00（-05:00 · 波哥大）'],
    ['Kolkata under New York', '2026-11-01T02:00:00.000Z', '2026-11-01T11:00:00.000Z', 'Asia/Kolkata', 'America/New_York',
      '申请时区 2026/11/1 07:30:00 – 2026/11/1 16:30:00（+05:30 · 加尔各答）'],
  ])('an overnight request across the change shows both offsets: %s', (_name, from, to, own, company, line) => {
    expect(zoneSecondaryRangeLine(from, to, 'zh-CN', own, company, true)).toBe(line)
  })

  it('splits a formatted time before its label only', () => {
    expect(splitZoneLabel('2026/12/5 10:00:00 (-03:00 · 布宜诺斯艾利斯)')).toEqual({ time: '2026/12/5 10:00:00', label: '(-03:00 · 布宜诺斯艾利斯)' })
    expect(splitZoneLabel('12/5/2026, 10:00:00 AM (+00:00)')).toEqual({ time: '12/5/2026, 10:00:00 AM', label: '(+00:00)' })
    expect(splitZoneLabel('…')).toEqual({ time: '…', label: '' })
    expect(splitZoneLabel('-')).toEqual({ time: '-', label: '' })
  })
})

describe('approval snapshot labels', () => {
  it('names the two requested-time keys in zh and en', () => {
    expect(attendanceSnapshotInstantLabels(true)).toEqual({ requestedInAt: '开始／申请上班时间', requestedOutAt: '结束／申请下班时间' })
    expect(attendanceSnapshotInstantLabels(false)).toEqual({ requestedInAt: 'Start / requested in', requestedOutAt: 'End / requested out' })
    expect(companyZoneDisplayLocale(true)).toBe('zh-CN')
    expect(companyZoneDisplayLocale(false)).toBe('en-US')
  })
})

describe('no UTC or GMT letters', () => {
  const zones = ['UTC', 'Etc/UTC', 'GMT', 'Etc/GMT-9', 'Asia/Shanghai', 'Asia/Tokyo', 'America/New_York', 'Asia/Kathmandu']
  const instants = ['2026-03-08T07:30:00.000Z', '2026-12-13T01:00:00.000Z']
  it('keeps every output free of the letters, in zh and en, as company and device zone', () => {
    const outputs: string[] = []
    for (const company of zones) {
      for (const device of zones) {
        for (const value of instants) {
          for (const isZh of [true, false]) {
            const locale = isZh ? 'zh-CN' : 'en-US'
            outputs.push(
              formatCompanyInstant(value, locale, company) ?? '',
              formatDeviceInstant(value, locale, device) ?? '',
              zoneSecondaryLine(value, locale, device, company, isZh) ?? '',
              zoneSecondaryLine(value, locale, device, company, isZh, 'destination') ?? '',
              zoneSecondaryLine(value, locale, device, company, isZh, 'request') ?? '',
              zoneSecondaryRangeLine(value, instants[0], locale, device, company, isZh) ?? '',
              zoneSecondaryRangeLine(value, null, locale, device, company, isZh) ?? '',
              zoneSecondaryRangeLine(null, value, locale, device, company, isZh) ?? '',
              companyZoneStatusHint(company, new Date(value), isZh) ?? '',
              companyZoneCountHint(company, new Date(value), isZh) ?? '',
              deviceZonePageHint(device, new Date(value), isZh),
              companyZoneUnsetHint(isZh),
              formatAttendanceRowInstant(value, locale, 'org-a', { zone: company, orgId: 'org-a', state: 'ready' }, device) ?? '',
              formatAttendanceRowInstant(value, locale, 'org-b', { zone: company, orgId: 'org-a', state: 'ready' }, device) ?? '',
              deviceLocalLine(new Date(value), company, device, isZh) ?? '',
              companyZonePageHint(company, new Date(value), isZh),
            )
          }
        }
      }
    }
    expect(outputs.filter(text => FORBIDDEN.test(text))).toEqual([])
    expect(outputs.some(text => text.includes('当地'))).toBe(true)
    expect(outputs.some(text => text.includes('Local'))).toBe(true)
  })
})

// Owner ruling 2026-12-22: the zones an organization chose to show besides its own. Every string is
// read from the rendered line, for a Beijing and for a New York company.
describe('other display zones of an organization', () => {
  const BEIJING = 'Asia/Shanghai'
  const NEW_YORK = 'America/New_York'
  const TOKYO = 'Asia/Tokyo'
  const LONDON = 'Europe/London'
  const KOLKATA = 'Asia/Kolkata'

  const mounted: App[] = []
  afterEach(() => { for (const app of mounted.splice(0)) app.unmount() })
  function render(items: AttendanceOtherZoneItem[] | null, isZh: boolean): HTMLElement {
    const host = document.createElement('div')
    const app = createApp(AttendanceOtherZonesLine, { items, isZh })
    app.mount(host)
    mounted.push(app)
    return host
  }
  // Some runtimes print U+202F before AM/PM.
  const plain = (text: string | null | undefined) => text?.replace(/\s/g, ' ') ?? null
  const line = (items: AttendanceOtherZoneItem[] | null, isZh: boolean) =>
    plain(render(items, isZh).querySelector('[data-attendance-other-zones]')?.textContent)
  const wall = (value: string | null, zone: string) => value && `${formatAttendanceDateKey(new Date(value), zone)} ${formatAttendanceClockTime(value, zone)}`

  // name, company, style, listed, values, the same values on the company's clock, zh line, en line
  type Row = [string, string, 'clock' | 'request', string[], Array<string | null>, Array<string | null>, string, string]
  const rows: Row[] = [
    ['Beijing clock, one zone', BEIJING, 'clock', [TOKYO], ['2026-12-22T01:05:00Z'], ['2026-12-22 09:05'],
      '其他时区：东京 10:05', 'Other zones: Tokyo 10:05'],
    ['Beijing request, one zone', BEIJING, 'request', [TOKYO], ['2026-12-21T01:00:00Z', '2026-12-21T10:00:00Z'], ['2026-12-21 09:00', '2026-12-21 18:00'],
      '其他时区：东京 10:00 – 19:00', 'Other zones: Tokyo 10:00 AM – 7:00 PM'],
    ['Beijing clock, three zones', BEIJING, 'clock', [TOKYO, NEW_YORK, LONDON], ['2026-12-22T01:05:00Z'], ['2026-12-22 09:05'],
      '其他时区：东京 12-22 10:05 · 纽约 12-21 20:05 · 伦敦 12-22 01:05',
      'Other zones: Tokyo 12-22 10:05 · New York 12-21 20:05 · London 12-22 01:05'],
    ['Beijing request, three zones', BEIJING, 'request', [TOKYO, NEW_YORK, LONDON], ['2026-12-21T01:00:00Z', '2026-12-21T10:00:00Z'], ['2026-12-21 09:00', '2026-12-21 18:00'],
      '其他时区：东京 12/21 10:00 – 19:00 · 纽约 12/20 20:00 – 12/21 05:00 · 伦敦 12/21 01:00 – 10:00',
      'Other zones: Tokyo 12/21, 10:00 AM – 7:00 PM · New York 12/20, 8:00 PM – 12/21, 5:00 AM · London 12/21, 1:00 AM – 10:00 AM'],
    ['Beijing clock, one date everywhere', BEIJING, 'clock', [TOKYO, NEW_YORK, LONDON], ['2026-12-22T07:30:00Z'], ['2026-12-22 15:30'],
      '其他时区：东京 16:30 · 纽约 02:30 · 伦敦 07:30', 'Other zones: Tokyo 16:30 · New York 02:30 · London 07:30'],
    ['Beijing, trip of several days', BEIJING, 'request', [TOKYO], ['2026-12-21T01:00:00Z', '2026-12-24T10:00:00Z'], ['2026-12-21 09:00', '2026-12-24 18:00'],
      '其他时区：东京 12/21 10:00 – 12/24 19:00', 'Other zones: Tokyo 12/21, 10:00 AM – 12/24, 7:00 PM'],
    ['Beijing, check-in only', BEIJING, 'request', [TOKYO, NEW_YORK, LONDON], ['2026-12-21T01:00:00Z', null], ['2026-12-21 09:00', null],
      '其他时区：东京 12/21 10:00 · 纽约 12/20 20:00 · 伦敦 12/21 01:00',
      'Other zones: Tokyo 12/21, 10:00 AM · New York 12/20, 8:00 PM · London 12/21, 1:00 AM'],
    ['Beijing, check-out only', BEIJING, 'request', [TOKYO], [null, '2026-12-21T10:00:00Z'], [null, '2026-12-21 18:00'],
      '其他时区：东京 19:00', 'Other zones: Tokyo 7:00 PM'],
    ['Beijing, midnight in Tokyo', BEIJING, 'request', [TOKYO], ['2026-12-21T15:00:00Z', '2026-12-21T18:00:00Z'], ['2026-12-21 23:00', '2026-12-22 02:00'],
      '其他时区：东京 12/22 00:00 – 03:00', 'Other zones: Tokyo 12/22, 12:00 AM – 3:00 AM'],
    ['Beijing, New York clock goes back inside the range', BEIJING, 'request', [NEW_YORK], ['2026-11-01T05:45:00Z', '2026-11-01T06:15:00Z'], ['2026-11-01 13:45', '2026-11-01 14:15'],
      '其他时区：纽约 01:45（-04:00） – 01:15（-05:00）', 'Other zones: New York 1:45 AM (-04:00) – 1:15 AM (-05:00)'],
    ['Beijing, days across the New York change', BEIJING, 'request', [NEW_YORK], ['2026-10-31T01:00:00Z', '2026-11-02T10:00:00Z'], ['2026-10-31 09:00', '2026-11-02 18:00'],
      '其他时区：纽约 10/30 21:00（-04:00） – 11/02 05:00（-05:00）', 'Other zones: New York 10/30, 9:00 PM (-04:00) – 11/02, 5:00 AM (-05:00)'],
    ['New York clock, winter', NEW_YORK, 'clock', [LONDON, KOLKATA], ['2026-12-22T14:05:00Z'], ['2026-12-22 09:05'],
      '其他时区：伦敦 14:05 · 加尔各答 19:35', 'Other zones: London 14:05 · Kolkata 19:35'],
    ['New York clock, Kolkata already next day', NEW_YORK, 'clock', [LONDON, KOLKATA], ['2026-12-22T23:30:00Z'], ['2026-12-22 18:30'],
      '其他时区：伦敦 12-22 23:30 · 加尔各答 12-23 05:00', 'Other zones: London 12-22 23:30 · Kolkata 12-23 05:00'],
    ['New York request, one zone', NEW_YORK, 'request', [KOLKATA], ['2026-12-21T14:00:00Z', '2026-12-21T18:00:00Z'], ['2026-12-21 09:00', '2026-12-21 13:00'],
      '其他时区：加尔各答 19:30 – 23:30', 'Other zones: Kolkata 7:30 PM – 11:30 PM'],
    ['New York request, winter', NEW_YORK, 'request', [LONDON, KOLKATA], ['2026-12-21T14:00:00Z', '2026-12-21T23:00:00Z'], ['2026-12-21 09:00', '2026-12-21 18:00'],
      '其他时区：伦敦 12/21 14:00 – 23:00 · 加尔各答 12/21 19:30 – 12/22 04:30',
      'Other zones: London 12/21, 2:00 PM – 11:00 PM · Kolkata 12/21, 7:30 PM – 12/22, 4:30 AM'],
    ['New York request, short, one date', NEW_YORK, 'request', [LONDON, KOLKATA], ['2026-12-21T14:00:00Z', '2026-12-21T18:00:00Z'], ['2026-12-21 09:00', '2026-12-21 13:00'],
      '其他时区：伦敦 14:00 – 18:00 · 加尔各答 19:30 – 23:30', 'Other zones: London 2:00 PM – 6:00 PM · Kolkata 7:30 PM – 11:30 PM'],
    ['New York request, three zones', NEW_YORK, 'request', [LONDON, KOLKATA, TOKYO], ['2026-12-21T14:00:00Z', '2026-12-21T23:00:00Z'], ['2026-12-21 09:00', '2026-12-21 18:00'],
      '其他时区：伦敦 12/21 14:00 – 23:00 · 加尔各答 12/21 19:30 – 12/22 04:30 · 东京 12/21 23:00 – 12/22 08:00',
      'Other zones: London 12/21, 2:00 PM – 11:00 PM · Kolkata 12/21, 7:30 PM – 12/22, 4:30 AM · Tokyo 12/21, 11:00 PM – 12/22, 8:00 AM'],
    ['New York request, summer', NEW_YORK, 'request', [LONDON, KOLKATA], ['2026-07-06T13:00:00Z', '2026-07-06T22:00:00Z'], ['2026-07-06 09:00', '2026-07-06 18:00'],
      '其他时区：伦敦 07/06 14:00 – 23:00 · 加尔各答 07/06 18:30 – 07/07 03:30',
      'Other zones: London 07/06, 2:00 PM – 11:00 PM · Kolkata 07/06, 6:30 PM – 07/07, 3:30 AM'],
    ['New York on summer time, London not yet', NEW_YORK, 'request', [LONDON, KOLKATA], ['2026-03-16T13:00:00Z', '2026-03-16T22:00:00Z'], ['2026-03-16 09:00', '2026-03-16 18:00'],
      '其他时区：伦敦 03/16 13:00 – 22:00 · 加尔各答 03/16 18:30 – 03/17 03:30',
      'Other zones: London 03/16, 1:00 PM – 10:00 PM · Kolkata 03/16, 6:30 PM – 03/17, 3:30 AM'],
    ['London back on winter time, New York not yet', NEW_YORK, 'request', [LONDON, KOLKATA], ['2026-10-28T13:00:00Z', '2026-10-28T22:00:00Z'], ['2026-10-28 09:00', '2026-10-28 18:00'],
      '其他时区：伦敦 10/28 13:00 – 22:00 · 加尔各答 10/28 18:30 – 10/29 03:30',
      'Other zones: London 10/28, 1:00 PM – 10:00 PM · Kolkata 10/28, 6:30 PM – 10/29, 3:30 AM'],
    ['New York night shift across the spring change', NEW_YORK, 'request', [LONDON, KOLKATA], ['2026-03-08T03:00:00Z', '2026-03-08T10:00:00Z'], ['2026-03-07 22:00', '2026-03-08 06:00'],
      '其他时区：伦敦 03/08 03:00 – 10:00 · 加尔各答 03/08 08:30 – 15:30',
      'Other zones: London 03/08, 3:00 AM – 10:00 AM · Kolkata 03/08, 8:30 AM – 3:30 PM'],
    ['New York night shift across the autumn change', NEW_YORK, 'request', [LONDON, KOLKATA], ['2026-11-01T02:00:00Z', '2026-11-01T11:00:00Z'], ['2026-10-31 22:00', '2026-11-01 06:00'],
      '其他时区：伦敦 11/01 02:00 – 11:00 · 加尔各答 11/01 07:30 – 16:30',
      'Other zones: London 11/01, 2:00 AM – 11:00 AM · Kolkata 11/01, 7:30 AM – 4:30 PM'],
    // Only the zone whose clock changes inside the range carries offsets.
    ['New York evening, London clock goes forward inside the range', NEW_YORK, 'request', [LONDON, KOLKATA], ['2026-03-29T00:00:00Z', '2026-03-29T04:00:00Z'], ['2026-03-28 20:00', '2026-03-29 00:00'],
      '其他时区：伦敦 03/29 00:00（+00:00） – 05:00（+01:00） · 加尔各答 03/29 05:30 – 09:30',
      'Other zones: London 03/29, 12:00 AM (+00:00) – 5:00 AM (+01:00) · Kolkata 03/29, 5:30 AM – 9:30 AM'],
  ]
  it.each(rows)('%s', (_name, company, style, listed, values, onCompanyClock, zh, en) => {
    expect(values.map(value => wall(value, company))).toEqual(onCompanyClock)
    expect(line(otherZoneItems(values, listed, company, true, style), true)).toBe(zh)
    expect(line(otherZoneItems(values, listed, company, false, style), false)).toBe(en)
  })

  it('renders no element for an empty list', () => {
    for (const company of [BEIJING, NEW_YORK]) {
      for (const style of ['clock', 'request'] as const) {
        const items = otherZoneItems(['2026-12-21T01:00:00Z'], [], company, true, style)
        expect(items).toBeNull()
        expect(render(items, true).childElementCount).toBe(0)
      }
    }
    expect(render([], false).childElementCount).toBe(0)
  })

  it('may break between zones, and inside one only after the dash', () => {
    const items = otherZoneItems(['2026-12-21T01:00:00Z', '2026-12-21T10:00:00Z'], [TOKYO, NEW_YORK], BEIJING, true, 'request')
    const pieces = Array.from(render(items, true).querySelectorAll('.attendance-other-zones__item'))
      .map(item => Array.from(item.querySelectorAll('.attendance-other-zones__time')).map(piece => piece.textContent))
    expect(pieces).toEqual([['东京 12/21 10:00 –', '19:00 ·'], ['纽约 12/20 20:00 –', '12/21 05:00']])
  })

  it('leaves out only the company zone itself, whichever alias either side uses', () => {
    expect(shownOtherZones([BEIJING, 'Asia/Taipei', TOKYO], BEIJING)).toEqual(['Asia/Taipei', TOKYO])
    expect(shownOtherZones(['US/Eastern', LONDON], NEW_YORK)).toEqual([LONDON])
    expect(shownOtherZones(['Asia/Calcutta'], KOLKATA)).toEqual([])
    expect(line(otherZoneItems(['2026-12-22T01:05:00Z'], ['Asia/Taipei'], BEIJING, true, 'clock'), true)).toBe('其他时区：台北 09:05')
    // Toronto keeps New York time, but it is another city.
    expect(line(otherZoneItems(['2026-12-22T14:05:00Z'], ['America/Toronto'], NEW_YORK, false, 'clock'), false)).toBe('Other zones: Toronto 09:05')
  })

  it('shows one zone once, in saved order, under one city name', () => {
    expect(shownOtherZones(['Asia/Calcutta', LONDON, KOLKATA], NEW_YORK)).toEqual(['Asia/Calcutta', LONDON])
    for (const stored of ['Asia/Calcutta', KOLKATA, 'Asia/KOLKATA']) {
      expect(otherZoneItems(['2026-12-22T14:05:00Z'], [stored], NEW_YORK, true, 'clock')).toEqual([{ place: '加尔各答', ends: ['19:35'] }])
      expect(otherZoneItems(['2026-12-22T14:05:00Z'], [stored], NEW_YORK, false, 'clock')).toEqual([{ place: 'Kolkata', ends: ['19:35'] }])
    }
    expect(shownOtherZones(['Asia/Seoul', TOKYO], BEIJING)).toEqual(['Asia/Seoul', TOKYO])
  })

  it('skips an id the browser does not know and an id without a place', () => {
    expect(shownOtherZones(['Nowhere/City', 'UTC', 'Etc/GMT-7', '', TOKYO], BEIJING)).toEqual([TOKYO])
    expect(otherZoneItems(['2026-12-22T01:05:00Z'], ['Nowhere/City', 'UTC'], BEIJING, true, 'clock')).toBeNull()
  })

  it('names a city the dictionary does not have by the last part of its id', () => {
    expect(otherZoneItems(['2026-12-22T01:05:00Z'], ['Asia/Kathmandu', 'America/Argentina/Buenos_Aires'], BEIJING, true, 'clock')?.map(item => item.place))
      .toEqual(['Kathmandu', '布宜诺斯艾利斯'])
    expect(otherZoneItems(['2026-12-22T01:05:00Z'], ['Asia/Kathmandu', 'America/Argentina/Buenos_Aires'], BEIJING, false, 'clock')?.map(item => item.place))
      .toEqual(['Kathmandu', 'Buenos Aires'])
  })

  it('shows nothing without a company zone or without a valid instant', () => {
    expect(shownOtherZones([TOKYO], null)).toEqual([])
    expect(otherZoneItems(['2026-12-22T01:05:00Z'], [TOKYO], null, true, 'clock')).toBeNull()
    expect(otherZoneItems(['2026-12-22T01:05:00Z'], [TOKYO], 'not/a-zone', true, 'clock')).toBeNull()
    expect(otherZoneItems([null, undefined, '', 'not-a-date'], [TOKYO], BEIJING, true, 'request')).toBeNull()
  })

  it('compares two ids as zones, not as text', () => {
    expect(sameAttendanceZone('Asia/Calcutta', KOLKATA)).toBe(true)
    expect(sameAttendanceZone('US/Eastern', NEW_YORK)).toBe(true)
    expect(sameAttendanceZone(' Asia/Tokyo ', TOKYO)).toBe(true)
    expect(sameAttendanceZone('Asia/Taipei', BEIJING)).toBe(false)
    expect(sameAttendanceZone('', '')).toBe(false)
    expect(sameAttendanceZone(null, null)).toBe(false)
  })

  it('reads the list from a rules/me body: strings only, at most three', () => {
    expect(displayTimezonesFromRulesMe({ displayTimezones: [LONDON, KOLKATA] })).toEqual([LONDON, KOLKATA])
    expect(displayTimezonesFromRulesMe({ displayTimezones: [LONDON, 5, null, KOLKATA, TOKYO, BEIJING] })).toEqual([LONDON, KOLKATA, TOKYO])
    for (const data of [null, undefined, 'x', [], {}, { displayTimezones: null }, { displayTimezones: LONDON }, { displayTimezones: { 0: LONDON } }]) {
      expect(displayTimezonesFromRulesMe(data)).toEqual([])
    }
  })

  it('drops the device line only when a zone that is shown has the same wall time', () => {
    const now = new Date('2026-12-22T01:05:00Z')
    expect(deviceLocalLine(now, BEIJING, 'Asia/Seoul', true, [TOKYO])).toBeNull()
    expect(deviceLocalLine(now, BEIJING, 'Asia/Seoul', true, [NEW_YORK])).toBe('当地 10:05（首尔）')
    expect(deviceLocalLine(now, BEIJING, 'Asia/Seoul', true, [])).toBe('当地 10:05（首尔）')
    expect(deviceLocalLine(now, BEIJING, 'Asia/Seoul', true)).toBe('当地 10:05（首尔）')
    // Neither is shown, so neither can stand in for the device line.
    expect(deviceLocalLine(now, BEIJING, 'Asia/Seoul', true, ['Nowhere/City'])).toBe('当地 10:05（首尔）')
    expect(deviceLocalLine(now, BEIJING, 'Asia/Seoul', true, ['Etc/GMT-9'])).toBe('当地 10:05（首尔）')
    // Lagos keeps +01:00: London's wall time in summer only.
    expect(deviceLocalLine(new Date('2026-07-06T13:00:00Z'), NEW_YORK, 'Africa/Lagos', true, [LONDON])).toBeNull()
    expect(deviceLocalLine(new Date('2026-12-21T14:00:00Z'), NEW_YORK, 'Africa/Lagos', true, [LONDON])).toBe('当地 15:00（拉各斯）')
  })
})

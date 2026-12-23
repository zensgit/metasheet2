import { describe, expect, it } from 'vitest'
import {
  attendanceSnapshotInstantLabels,
  companyZoneCountHint,
  companyZoneDegradedHint,
  companyZoneDisplayLocale,
  companyZoneFromCurrentContext,
  companyZoneFromDefaultRule,
  companyZoneFromRulesMe,
  companyZonePageHint,
  companyZoneSetting,
  companyZoneStatusHint,
  companyZoneUnsetHint,
  deviceLocalLine,
  deviceZonePageHint,
  formatAttendanceRowInstant,
  formatCompanyInstant,
  formatDeviceInstant,
  offsetsDiffer,
  splitZoneLabel,
  zoneSecondaryLine,
  zoneSecondaryRangeLine,
} from '../src/views/attendance/attendanceCompanyZoneDisplay'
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

describe('company zone in a settings form', () => {
  const at = new Date('2026-12-13T01:00:00.000Z')
  const stored = (timezone: string) => ({ source: 'stored' as const, timezone })
  const notSet = {
    zh: '公司时区尚未设置，请在「默认规则」选择时区并保存。设置之前按系统的业务时区计算。',
    en: "The company timezone is not set yet. Choose a timezone under Default rule and save. Until then the system's business timezone applies.",
  }
  const unknown = {
    zh: '公司时区未能确认，请到「默认规则」查看。',
    en: 'The company timezone could not be confirmed. Check it under Default rule.',
  }

  it('names the saved zone as the pages do', () => {
    expect(companyZoneSetting(stored('Asia/Shanghai'), false, at, true))
      .toEqual({ label: '+08:00 · 北京', hint: '按公司时区计算，在「默认规则」中修改。' })
    expect(companyZoneSetting(stored('America/New_York'), false, at, true).label).toBe('纽约')
    expect(companyZoneSetting(stored('America/New_York'), false, at, false))
      .toEqual({ label: 'America/New_York', hint: 'Calculated in the company timezone. Change it under Default rule.' })
  })

  it('says "not set" only when no zone was chosen for this organization', () => {
    for (const rule of [
      stored('UTC'), stored('Etc/GMT+5'), stored('Not/AZone'), stored(''),
      { source: 'builtin' as const, timezone: 'UTC' }, { source: 'borrowed' as const, timezone: 'Asia/Tokyo' },
    ]) {
      expect(companyZoneSetting(rule, false, at, true)).toEqual({ label: null, hint: notSet.zh })
      expect(companyZoneSetting(rule, false, at, false)).toEqual({ label: null, hint: notSet.en })
    }
  })

  it('never calls a rule that was not read, or not tied to the organization, "not set"', () => {
    for (const [rule, failed] of [[null, true], [{ source: 'unconfirmed' as const, timezone: 'UTC' }, false]] as const) {
      expect(companyZoneSetting(rule, failed, at, true)).toEqual({ label: null, hint: unknown.zh })
      expect(companyZoneSetting(rule, failed, at, false)).toEqual({ label: null, hint: unknown.en })
    }
    expect(companyZoneSetting(null, false, at, true)).toEqual({ label: '…', hint: '' })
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

/**
 * Company-zone display for attendance (owner ruling 2026-12-17, 「就按主流的来执行」).
 *
 * The company zone is the timezone of the organization's default attendance rule. While the
 * multi-timezone switch is OFF it is the one zone attendance is calculated in, so every attendance
 * instant a customer sees is shown in it first:
 *   - the viewer's device time is a secondary line, only on the viewer's own views and only when
 *     the device offset differs from the company offset at that instant (`当地 09:05（东京）`);
 *   - a record or request saved in another zone (a frozen day from before the default rule
 *     changed, or a bypass writer) shows that zone as a labeled secondary value, never silently;
 *   - pages that list times say which zone they use (`以下时间为公司时区 +08:00 · 北京`);
 *   - labels never carry the letters UTC/GMT: an id without a place shows the offset alone.
 *
 * "Differs" compares offsets at the instant shown, not zone ids: Taipei and Shanghai show the same
 * wall time, so no secondary line appears for them.
 *
 * Pure helpers only; reading the zone from the server lives in `useAttendanceCompanyTimezone`.
 */

import { getTimezoneOffsetMinutes } from '../../utils/timezones'
import type { AttendanceCurrentTimeContext } from './attendanceCurrentTimeContext'
import { parseAttendanceCurrentTimeContext } from './attendanceCurrentTimeContext'
import { normalizeAttendanceTimeZone, formatAttendanceClockTime, formatAttendanceDateKey } from './attendanceDateTimePresentation'
import { classifyAttendanceDefaultRule, isAttendanceDefaultRulePlaceholderTimezone } from './attendanceDefaultRuleSource'
import { formatAttendanceDecisionInstant } from './attendanceRequestDecisionTime'
import { attendanceZonePlaceName, formatAttendanceOffsetMinutes, formatTimezoneOptionLabel } from './attendanceTimezones'

export type AttendanceSecondaryZoneKind = 'attendance' | 'destination'

function parseInstant(value: string | Date | null | undefined): Date | null {
  if (!value) return null
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

function labelLocale(isZh: boolean): 'zh' | 'en' {
  return isZh ? 'zh' : 'en'
}

/**
 * The company zone from a parsed rules/me time context. Only a `system_default` source is the
 * company zone: the server resolves that source from this organization's own default rule (never a
 * borrowed or built-in one), and with the switch OFF every viewer gets it.
 */
export function companyZoneFromCurrentContext(context: AttendanceCurrentTimeContext | null | undefined): string | null {
  if (!context || context.timezoneSource !== 'system_default') return null
  return normalizeAttendanceTimeZone(context.effectiveTimezone)
}

/**
 * The company zone from a raw `GET /api/attendance/rules/me` body `data`. When `expectedOrgId` is
 * given (the record's or request's organization), the server-resolved `orgId` must match it.
 */
export function companyZoneFromRulesMe(data: unknown, expectedOrgId?: string | null): string | null {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return null
  const value = data as { orgId?: unknown, attendanceTimeContext?: unknown }
  if (expectedOrgId !== undefined) {
    const expected = typeof expectedOrgId === 'string' ? expectedOrgId.trim() : ''
    const serverOrg = typeof value.orgId === 'string' ? value.orgId.trim() : ''
    if (!expected || serverOrg !== expected) return null
  }
  return companyZoneFromCurrentContext(parseAttendanceCurrentTimeContext(value.attendanceTimeContext))
}

/**
 * ON mode only: the default rule counts as the company zone only when it is this organization's
 * own saved rule (`stored`) with a real zone. A borrowed, built-in (UTC) or unconfirmed rule is
 * never presented as the company zone.
 */
export function companyZoneFromDefaultRule(rule: unknown, serverOrgId: string | null | undefined): string | null {
  const orgId = typeof serverOrgId === 'string' ? serverOrgId.trim() : ''
  if (!orgId) return null
  const state = classifyAttendanceDefaultRule(rule, orgId)
  if (!state || state.source !== 'stored' || isAttendanceDefaultRulePlaceholderTimezone(state.timezone)) return null
  return normalizeAttendanceTimeZone(state.timezone)
}

/** The viewer's device zone. Specs replace this module export with `vi.mock`. */
export function readDeviceTimezone(): string | null {
  try {
    return normalizeAttendanceTimeZone(Intl.DateTimeFormat().resolvedOptions().timeZone)
  } catch {
    return null
  }
}

/** True only when both zones are valid and their offsets differ at `at`. */
export function offsetsDiffer(a: string | null | undefined, b: string | null | undefined, at: Date): boolean {
  const left = normalizeAttendanceTimeZone(a)
  const right = normalizeAttendanceTimeZone(b)
  if (!left || !right || !Number.isFinite(at.getTime())) return false
  return getTimezoneOffsetMinutes(left, at) !== getTimezoneOffsetMinutes(right, at)
}

/**
 * An instant in the company zone with its offset-first label: `2026/12/13 09:00:00 (+08:00 · 北京)`.
 * Null for an empty or unparsable value or a missing zone, so callers keep their own placeholder.
 */
export function formatCompanyInstant(value: string | null | undefined, locale: string, zone: string | null | undefined): string | null {
  const normalized = normalizeAttendanceTimeZone(zone)
  if (!value || !normalized || !parseInstant(value)) return null
  return formatAttendanceDecisionInstant(value, locale, normalized)
}

/**
 * The labeled secondary value for an instant whose own zone (the record's or request's attendance
 * zone, or a trip destination) differs from the company zone at that instant:
 * `考勤时区 2026/12/13 10:00:00（+09:00 · 东京）`. Null when there is nothing to add: no own zone,
 * no company zone to compare with, or the same offset.
 */
export function zoneSecondaryLine(
  value: string | null | undefined,
  locale: string,
  ownZone: string | null | undefined,
  companyZone: string | null | undefined,
  isZh: boolean,
  kind: AttendanceSecondaryZoneKind = 'attendance',
): string | null {
  const instant = parseInstant(value)
  const own = normalizeAttendanceTimeZone(ownZone)
  if (!instant || !own || !offsetsDiffer(own, companyZone, instant)) return null
  const text = instant.toLocaleString(locale, { timeZone: own })
  const label = formatTimezoneOptionLabel(own, instant, labelLocale(isZh))
  if (kind === 'destination') {
    return isZh ? `目的地时间 ${text}（${label}）` : `Destination time: ${text} (${label})`
  }
  return isZh ? `考勤时区 ${text}（${label}）` : `Attendance timezone: ${text} (${label})`
}

/**
 * The secondary line for a requested from–to pair: `考勤时区 2026/12/13 10:00:00 – 2026/12/13 19:00:00（+09:00 · 东京）`.
 * Shown when the own zone's offset differs from the company offset at either end. When the two
 * ends sit on different offsets (a DST change in between) each end carries its own label.
 */
export function zoneSecondaryRangeLine(
  inValue: string | null | undefined,
  outValue: string | null | undefined,
  locale: string,
  ownZone: string | null | undefined,
  companyZone: string | null | undefined,
  isZh: boolean,
): string | null {
  const own = normalizeAttendanceTimeZone(ownZone)
  const ends = [parseInstant(inValue), parseInstant(outValue)]
  if (!own || !ends.some(end => end && offsetsDiffer(own, companyZone, end))) return null
  const texts = ends.map(end => end ? end.toLocaleString(locale, { timeZone: own }) : '--')
  const labels = ends.map(end => end ? formatTimezoneOptionLabel(own, end, labelLocale(isZh)) : '')
  const present = labels.filter(Boolean)
  const wrap = (label: string) => isZh ? `（${label}）` : ` (${label})`
  const body = present.length === 2 && present[0] !== present[1]
    ? `${texts[0]}${wrap(labels[0])} – ${texts[1]}${wrap(labels[1])}`
    : `${texts[0]} – ${texts[1]}${wrap(present[0])}`
  return isZh ? `考勤时区 ${body}` : `Attendance timezone: ${body}`
}

/**
 * The viewer's device-local line: `当地 09:05（东京）`, `Local 09:05 (Asia/Tokyo)`; a zone without
 * a place shows its offset (`当地 09:05（+09:00）`). When the device date differs from the company
 * date the month and day are added (`当地 12-18 01:05（东京）`). Null when the offsets match or
 * either zone is unknown.
 */
export function deviceLocalLine(
  now: Date | null | undefined,
  companyZone: string | null | undefined,
  deviceZone: string | null | undefined,
  isZh: boolean,
): string | null {
  if (!now || !Number.isFinite(now.getTime())) return null
  const device = normalizeAttendanceTimeZone(deviceZone)
  const company = normalizeAttendanceTimeZone(companyZone)
  if (!device || !company || !offsetsDiffer(device, company, now)) return null
  const clock = formatAttendanceClockTime(now, device)
  if (!clock) return null
  const deviceDate = formatAttendanceDateKey(now, device)
  const companyDate = formatAttendanceDateKey(now, company)
  const time = deviceDate && companyDate && deviceDate !== companyDate ? `${deviceDate.slice(5)} ${clock}` : clock
  const place = attendanceZonePlaceName(device, isZh)
    || formatAttendanceOffsetMinutes(getTimezoneOffsetMinutes(device, now))
  return isZh ? `当地 ${time}（${place}）` : `Local ${time} (${place})`
}

/**
 * The page hint above listed times. Null zone gives the "could not be read" copy for lists, whose
 * times then fall back to each record's own attendance zone.
 */
export function companyZonePageHint(zone: string | null | undefined, at: Date, isZh: boolean): string {
  const normalized = normalizeAttendanceTimeZone(zone)
  if (!normalized) {
    return isZh
      ? '公司时区未能读取，以下时间按各记录的考勤时区显示'
      : "The company timezone could not be read. Times below use each record's attendance timezone."
  }
  const label = formatTimezoneOptionLabel(normalized, Number.isFinite(at.getTime()) ? at : new Date(), labelLocale(isZh))
  return isZh ? `以下时间为公司时区 ${label}` : `Times below are in the company timezone: ${label}`
}

/** The display locale the company-zone texts are formatted in. */
export function companyZoneDisplayLocale(isZh: boolean): 'zh-CN' | 'en-US' {
  return isZh ? 'zh-CN' : 'en-US'
}

/** Labels for the attendance approval snapshot's two requested-time keys. */
export function attendanceSnapshotInstantLabels(isZh: boolean): Readonly<Record<'requestedInAt' | 'requestedOutAt', string>> {
  return isZh
    ? { requestedInAt: '开始／申请上班时间', requestedOutAt: '结束／申请下班时间' }
    : { requestedInAt: 'Start / requested in', requestedOutAt: 'End / requested out' }
}

/** Approval detail fallback: no company zone, so times use this device's zone (still labeled). */
export function companyZoneDegradedHint(isZh: boolean): string {
  return isZh
    ? '公司时区未能读取，以下时间按本机时区显示'
    : "The company timezone could not be read. Times below use this device's timezone."
}

/**
 * The instant in the device zone with the attendance offset label (never `GMT+8`). Callers pass
 * `readDeviceTimezone()` so specs can pin the device zone.
 */
export function formatDeviceInstant(value: string | null | undefined, locale: string, deviceZone: string | null | undefined): string | null {
  if (!value || !parseInstant(value)) return null
  return formatAttendanceDecisionInstant(value, locale, normalizeAttendanceTimeZone(deviceZone) ?? undefined)
}

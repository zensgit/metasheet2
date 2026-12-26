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
 *   - pages that list times say which zone they use (`以下时间为公司时区 +08:00 · 北京`). A page can
 *     list times from both sides of a clock change, so a zone whose offset changes during the year
 *     is named without one (`以下时间为公司时区 纽约`); each time carries the offset at its own instant;
 *   - an organization can choose up to three more zones for its main times (the live clock and a
 *     request's requested times), listed by city: `其他时区：东京 10:05 · 纽约 20:05`;
 *   - labels never carry the letters UTC/GMT: an id without a place shows the offset alone.
 *
 * "Differs" compares offsets at the instant shown, not zone ids: Taipei and Shanghai show the same
 * wall time, so no secondary line appears for them. The zones an organization chose are the one
 * exception: only the company zone itself is left out, because a missing city would look like a fault.
 *
 * Pure helpers only; reading the zone from the server lives in `useAttendanceCompanyTimezone`.
 */

import { getTimezoneOffsetMinutes } from '../../utils/timezones'
import type { AttendanceCurrentTimeContext } from './attendanceCurrentTimeContext'
import { parseAttendanceCurrentTimeContext } from './attendanceCurrentTimeContext'
import { normalizeAttendanceTimeZone, formatAttendanceClockTime, formatAttendanceDateKey } from './attendanceDateTimePresentation'
import { classifyAttendanceDefaultRule, isAttendanceDefaultRulePlaceholderTimezone } from './attendanceDefaultRuleSource'
import { formatAttendanceDecisionInstant } from './attendanceRequestDecisionTime'
import { timezoneCityLabel } from '../../utils/timezoneCityLabels'
import {
  attendanceZoneDisplayId, attendanceZoneHasNoPlace, attendanceZonePlaceName, canonicalAttendanceZoneId, formatAttendanceOffsetMinutes,
  formatTimezoneOptionLabel,
} from './attendanceTimezones'

/**
 * `request`: the zone a request was saved in (`申请时区` / `Request zone`). It is never called
 * `考勤时区`, which the hero clock uses for the company zone itself. `attendance`: a record's own
 * attendance zone. `destination`: a business-trip destination. `punch`: the zone one raw punch was
 * made in (`打卡时区` / `Punch zone`), next to its day's zone.
 */
export type AttendanceSecondaryZoneKind = 'attendance' | 'destination' | 'request' | 'punch'

/** Shown in place of an attendance time while the company zone is still being read. */
export const COMPANY_ZONE_LOADING_PLACEHOLDER = '…'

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
  if (kind === 'request') {
    return isZh ? `申请时区 ${text}（${label}）` : `Request zone: ${text} (${label})`
  }
  if (kind === 'punch') {
    return isZh ? `打卡时区 ${text}（${label}）` : `Punch zone: ${text} (${label})`
  }
  return isZh ? `考勤时区 ${text}（${label}）` : `Attendance timezone: ${text} (${label})`
}

/**
 * The request-zone line for a requested from–to pair: `申请时区 2026/12/13 10:00:00 – 2026/12/13 19:00:00（+09:00 · 东京）`.
 * Shown when the request zone's offset differs from the company offset at either end. When the two
 * ends sit on different offsets (a DST change in between) each end carries its own label. A
 * single-ended request (check-in or check-out only) shows just the end it has, never `– --`.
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
  const ends = [parseInstant(inValue), parseInstant(outValue)].filter((end): end is Date => end !== null)
  if (!own || !ends.some(end => offsetsDiffer(own, companyZone, end))) return null
  const texts = ends.map(end => end.toLocaleString(locale, { timeZone: own }))
  const labels = ends.map(end => formatTimezoneOptionLabel(own, end, labelLocale(isZh)))
  const wrap = (label: string) => isZh ? `（${label}）` : ` (${label})`
  const body = ends.length === 1
    ? `${texts[0]}${wrap(labels[0])}`
    : labels[0] !== labels[1]
      ? `${texts[0]}${wrap(labels[0])} – ${texts[1]}${wrap(labels[1])}`
      : `${texts[0]} – ${texts[1]}${wrap(labels[0])}`
  return isZh ? `申请时区 ${body}` : `Request zone: ${body}`
}

/**
 * The viewer's device-local line: `当地 09:05（东京）`, `Local 09:05 (Asia/Tokyo)`; a zone without
 * a place shows its offset (`当地 09:05（+09:00）`). When the device date differs from the company
 * date the month and day are added (`当地 12-18 01:05（东京）`). Null when the offsets match or
 * either zone is unknown, and when one of the organization's `listed` zones already shows the
 * device's wall time in the line below the clock.
 */
export function deviceLocalLine(
  now: Date | null | undefined,
  companyZone: string | null | undefined,
  deviceZone: string | null | undefined,
  isZh: boolean,
  listed: readonly string[] = [],
): string | null {
  if (!now || !Number.isFinite(now.getTime())) return null
  const device = normalizeAttendanceTimeZone(deviceZone)
  const company = normalizeAttendanceTimeZone(companyZone)
  if (!device || !company || !offsetsDiffer(device, company, now)) return null
  if (shownOtherZones(listed, company).some(zone => !offsetsDiffer(zone, device, now))) return null
  const clock = formatAttendanceClockTime(now, device)
  if (!clock) return null
  const deviceDate = formatAttendanceDateKey(now, device)
  const companyDate = formatAttendanceDateKey(now, company)
  const time = deviceDate && companyDate && deviceDate !== companyDate ? `${deviceDate.slice(5)} ${clock}` : clock
  // zh names the city only when the dictionary has one; otherwise (and for a zone without a place)
  // the offset. A raw id such as `Asia/Kathmandu` is never shown in zh.
  const place = (isZh
    ? (attendanceZoneHasNoPlace(device) ? '' : timezoneCityLabel(attendanceZoneDisplayId(device)))
    : attendanceZonePlaceName(device, false))
    || formatAttendanceOffsetMinutes(getTimezoneOffsetMinutes(device, now))
  return isZh ? `当地 ${time}（${place}）` : `Local ${time} (${place})`
}

/** An organization can list this many additional display zones. */
export const ATTENDANCE_DISPLAY_TIMEZONES_MAX = 3

/** One id per zone, whichever alias is stored: `Asia/Calcutta` and `Asia/Kolkata` are one zone. */
const zoneIdentity = (zone: string): string => attendanceZoneDisplayId(canonicalAttendanceZoneId(zone))

/** True when both ids are given and name the same zone. */
export function sameAttendanceZone(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = zoneIdentity(a ?? '')
  return left !== '' && left === zoneIdentity(b ?? '')
}

/** The organization's additional display zones from a raw rules/me body `data`, in saved order. */
export function displayTimezonesFromRulesMe(data: unknown): string[] {
  const listed = data && typeof data === 'object' ? (data as { displayTimezones?: unknown }).displayTimezones : null
  return Array.isArray(listed)
    ? listed.filter((zone): zone is string => typeof zone === 'string').slice(0, ATTENDANCE_DISPLAY_TIMEZONES_MAX)
    : []
}

/**
 * The listed zones a page shows, in saved order. Left out: the company zone itself, a second id of
 * a zone already listed, an id this browser does not know, and an id without a place. A zone that
 * only has the company offset stays. Empty without a company zone, so nothing stands beside a time
 * that is not the company time.
 */
export function shownOtherZones(listed: readonly string[], companyZone: string | null | undefined): string[] {
  const company = normalizeAttendanceTimeZone(companyZone)
  if (!company) return []
  const seen = new Set([zoneIdentity(company)])
  const shown: string[] = []
  for (const id of listed) {
    const zone = normalizeAttendanceTimeZone(id)
    if (!zone || attendanceZoneHasNoPlace(zone) || seen.has(zoneIdentity(zone))) continue
    seen.add(zoneIdentity(zone))
    shown.push(zone)
  }
  return shown
}

/** One zone of the other-zones line: the city, then its time, or its start and end. */
export interface AttendanceOtherZoneItem { place: string; ends: string[] }

/** The city alone, because in a list only the name tells the zones apart: `纽约`, `New York`. */
function otherZonePlace(zone: string, isZh: boolean): string {
  const id = zoneIdentity(zone)
  return (isZh && timezoneCityLabel(id)) || id.slice(id.lastIndexOf('/') + 1).replace(/_/g, ' ')
}

/**
 * The items of the line `其他时区：东京 12/21 10:00 – 19:00 · 纽约 12/20 20:00 – 12/21 05:00`.
 * `values` is the live clock instant, or the requested start and end (a missing one is skipped).
 *
 * Dates are decided once for the whole line: when every end has the same calendar date in the
 * company zone and in every zone shown, only times appear. Otherwise every item starts with a date,
 * and its end gets one only when it is another day in that zone. Each end is converted at its own
 * instant; when a zone's clock changes between the two, both carry their offset, as in
 * `zoneSecondaryRangeLine`. Null when there is nothing to show.
 */
export function otherZoneItems(
  values: ReadonlyArray<string | Date | null | undefined>,
  listed: readonly string[],
  companyZone: string | null | undefined,
  isZh: boolean,
  style: 'clock' | 'request',
): AttendanceOtherZoneItem[] | null {
  const zones = shownOtherZones(listed, companyZone)
  const instants = values.map(parseInstant).filter((at): at is Date => at !== null)
  if (zones.length === 0 || instants.length === 0) return null
  const datesIn = (zone: string | null | undefined) => instants.map(at => formatAttendanceDateKey(at, zone))
  const zoneDates = zones.map(datesIn)
  const dated = new Set([...datesIn(companyZone), ...zoneDates.flat()]).size > 1
  return zones.map((zone, row) => {
    const dates = zoneDates[row]!
    const offsets = instants.map(at => getTimezoneOffsetMinutes(zone, at))
    const clockChanges = offsets.some(offset => offset !== offsets[0])
    const ends = instants.map((at, index) => {
      const withDate = dated && (index === 0 || dates[index] !== dates[0])
      const time = style === 'clock'
        ? `${withDate ? `${dates[index]?.slice(5)} ` : ''}${formatAttendanceClockTime(at, zone)}`
        : at.toLocaleString(companyZoneDisplayLocale(isZh), {
            timeZone: zone,
            hour: isZh ? '2-digit' : 'numeric',
            minute: '2-digit',
            ...(withDate ? { month: '2-digit', day: '2-digit' } : {}),
          })
      if (!clockChanges) return time
      const offset = formatAttendanceOffsetMinutes(offsets[index]!)
      return isZh ? `${time}（${offset}）` : `${time} (${offset})`
    })
    return { place: otherZonePlace(zone, isZh), ends }
  })
}

const changingOffsetZones = new Map<string, boolean>()

/** True when the zone's offset changes during the year of `at` (daylight saving, Ramadan time). */
function offsetChangesDuringYear(zone: string, at: Date): boolean {
  const year = at.getUTCFullYear()
  const key = `${year} ${zone}`
  const known = changingOffsetZones.get(key)
  if (known !== undefined) return known
  const start = Date.UTC(year, 0, 1)
  const first = getTimezoneOffsetMinutes(zone, new Date(start))
  let changes = false
  // Every two weeks: the shortest change in use, Morocco's Ramadan time, lasts about five.
  for (let day = 14; day < 366 && !changes; day += 14) {
    changes = getTimezoneOffsetMinutes(zone, new Date(start + day * 86_400_000)) !== first
  }
  changingOffsetZones.set(key, changes)
  return changes
}

/**
 * The zone as named in a page-level sentence: `+08:00 · 北京`, and only `纽约` when the offset
 * changes during the year, because one offset would contradict the times on the other side of it.
 */
function pageZoneLabel(zone: string, at: Date, isZh: boolean): string {
  const instant = Number.isFinite(at.getTime()) ? at : new Date()
  return (offsetChangesDuringYear(zone, instant) && attendanceZonePlaceName(zone, isZh))
    || formatTimezoneOptionLabel(zone, instant, labelLocale(isZh))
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
  const label = pageZoneLabel(normalized, at, isZh)
  return isZh ? `以下时间为公司时区 ${label}` : `Times below are in the company timezone: ${label}`
}

/**
 * The label beside clock times without a date (a report cell, today's punches) that are shown in
 * their day's own zone: `+09:00 · 东京`. Null when every clock has the company offset at its own
 * instant, so the page sentence already describes it. Without a company zone to compare with, the
 * label is always given. Clocks on two sides of a clock change carry both labels, in order:
 * `-04:00 · 纽约 / -05:00 · 纽约`.
 */
export function zoneClockLabel(
  values: ReadonlyArray<string | null | undefined>,
  zone: string | null | undefined,
  companyZone: string | null | undefined,
  isZh: boolean,
): string | null {
  const own = normalizeAttendanceTimeZone(zone)
  const instants = values.map(parseInstant).filter((value): value is Date => value !== null)
  if (!own || instants.length === 0) return null
  const labels = [...new Set(instants.map(instant => formatTimezoneOptionLabel(own, instant, labelLocale(isZh))))]
  if (labels.length === 1 && normalizeAttendanceTimeZone(companyZone)
    && !instants.some(instant => offsetsDiffer(own, companyZone, instant))) return null
  return labels.join(' / ')
}

/**
 * The sentence above the report records. Each stored day keeps the zone it was saved in, so when a
 * listed day was saved in another zone (and carries its label) the sentence says so. Null without a company zone.
 */
export function companyZoneRecordsHint(
  zone: string | null | undefined,
  at: Date,
  isZh: boolean,
  hasOtherZoneDays: boolean,
): string | null {
  if (!normalizeAttendanceTimeZone(zone)) return null
  const hint = companyZonePageHint(zone, at, isZh)
  if (!hasOtherZoneDays) return hint
  return isZh ? `${hint}，旁边标注了其他时区的除外` : `${hint}, except where another timezone is shown beside the time`
}

/** The records sentence when no company zone was chosen: every day then shows its own zone. */
export function companyZoneRecordsUnsetHint(isZh: boolean): string {
  return isZh
    ? '公司时区尚未设置，以下时间按各记录的考勤时区显示'
    : "The company timezone is not set yet. Times below use each record's attendance timezone."
}

/**
 * The hint for a card that counts days or minutes and lists no clock time:
 * `按公司时区 +08:00 · 北京 统计`. Null without a company zone, so callers keep their own context.
 */
export function companyZoneCountHint(zone: string | null | undefined, at: Date, isZh: boolean): string | null {
  const normalized = normalizeAttendanceTimeZone(zone)
  if (!normalized) return null
  const label = pageZoneLabel(normalized, at, isZh)
  return isZh ? `按公司时区 ${label} 统计` : `Counted in the company timezone: ${label}`
}

/**
 * The status-banner variant of the page hint, appended to a sentence such as 「异常已加载（…）。」:
 * `时间按公司时区 +08:00 · 北京`. Null without a company zone, so callers keep their own context.
 */
export function companyZoneStatusHint(zone: string | null | undefined, at: Date, isZh: boolean): string | null {
  const normalized = normalizeAttendanceTimeZone(zone)
  if (!normalized) return null
  const label = pageZoneLabel(normalized, at, isZh)
  return isZh ? `时间按公司时区 ${label}` : `Times in the company timezone: ${label}`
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

/** The company-zone read failed, so times use this device's zone (still labeled). */
export function companyZoneDegradedHint(isZh: boolean): string {
  return isZh
    ? '公司时区未能读取，以下时间按本机时区显示'
    : "The company timezone could not be read. Times below use this device's timezone."
}

/** The default rule holds no real zone, so times use this device's zone (still labeled). */
export function companyZoneUnsetHint(isZh: boolean): string {
  return isZh
    ? '公司时区尚未设置，以下时间按本机时区显示'
    : "The company timezone is not set yet. Times below use this device's timezone."
}

/** No company-zone read was attempted (no attendance access): only says which zone the times use. */
export function deviceZonePageHint(deviceZone: string | null | undefined, at: Date, isZh: boolean): string {
  const normalized = normalizeAttendanceTimeZone(deviceZone)
  if (!normalized) return isZh ? '以下时间按本机时区显示' : "Times below use this device's timezone."
  const label = pageZoneLabel(normalized, at, isZh)
  return isZh ? `以下时间按本机时区 ${label} 显示` : `Times below use this device's timezone: ${label}`
}

/**
 * The instant in the device zone with the attendance offset label (never `GMT+8`). Callers pass
 * `readDeviceTimezone()` so specs can pin the device zone.
 */
export function formatDeviceInstant(value: string | null | undefined, locale: string, deviceZone: string | null | undefined): string | null {
  if (!value || !parseInstant(value)) return null
  return formatAttendanceDecisionInstant(value, locale, normalizeAttendanceTimeZone(deviceZone) ?? undefined)
}

/**
 * `idle`: no read attempted. `unset`: read, but no default rule was saved, or it holds no real zone (UTC-like).
 * `unavailable`: the read failed or answered for another organization.
 */
export type AttendanceCompanyTimezoneState = 'idle' | 'loading' | 'ready' | 'unset' | 'unavailable'

export interface AttendanceCompanyZoneSnapshot {
  zone: string | null
  /** The organization the server resolved the company zone for (rules/me `orgId`). */
  orgId: string | null
  state: AttendanceCompanyTimezoneState
}

/**
 * An attendance row's instant in a list that mixes approval kinds (the approval center, its mobile
 * list): the company zone when the row belongs to the organization the zone was read for, a
 * placeholder while that read is still running, and otherwise this device's zone with the
 * attendance offset label (never `GMT`). Null for an empty or unparsable value.
 */
export function formatAttendanceRowInstant(
  value: string | null | undefined,
  locale: string,
  rowOrgId: string | null | undefined,
  company: AttendanceCompanyZoneSnapshot,
  deviceZone: string | null | undefined,
): string | null {
  if (!value || !parseInstant(value)) return null
  if (company.state === 'loading') return COMPANY_ZONE_LOADING_PLACEHOLDER
  const row = typeof rowOrgId === 'string' ? rowOrgId.trim() : ''
  if (company.state === 'ready' && company.zone && company.orgId && row && row === company.orgId) {
    return formatCompanyInstant(value, locale, company.zone)
  }
  return formatDeviceInstant(value, locale, deviceZone)
}

/** A formatted time split before its zone label, so a narrow cell can break exactly there. */
export function splitZoneLabel(text: string): { time: string, label: string } {
  const at = text.lastIndexOf(' (')
  return at > 0 && text.endsWith(')') ? { time: text.slice(0, at), label: text.slice(at + 1) } : { time: text, label: '' }
}

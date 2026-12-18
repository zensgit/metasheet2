import { getTimezoneOffsetMinutes, getTimezoneOffsetSeconds } from '../../utils/timezones'
import { normalizeAttendanceTimeZone } from './attendanceDateTimePresentation'
import { attendanceZonePlaceName, formatAttendanceOffsetMinutes } from './attendanceTimezones'

export interface AttendanceDayTimeContext {
  targetWorkDate: string
  effectiveTimezone: string
  timezoneSource: 'system_default' | 'trip' | 'employee_override' | 'calculation_group' | 'legacy_record'
  mode: 'default_only' | 'multi_timezone' | null
  policyVersion: number | null
  contextFingerprint: string | null
  frozen: boolean
}

export function parseAttendanceDayTimeContext(value: unknown, workDate: string): AttendanceDayTimeContext | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)
    || !/^(?!0000)\d{4}-\d{2}-\d{2}$/.test(workDate)) return null
  const date = new Date(workDate + 'T00:00:00.000Z')
  if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== workDate) return null
  const context = value as Record<string, unknown>
  const keys = ['targetWorkDate', 'effectiveTimezone', 'timezoneSource', 'mode', 'policyVersion', 'contextFingerprint', 'frozen']
  if (Object.keys(context).length !== keys.length
    || keys.some(key => !Object.prototype.hasOwnProperty.call(context, key))
    || context.targetWorkDate !== workDate
    || typeof context.effectiveTimezone !== 'string'
    || normalizeAttendanceTimeZone(context.effectiveTimezone) !== context.effectiveTimezone
    || typeof context.timezoneSource !== 'string'
    || !['system_default', 'trip', 'employee_override', 'calculation_group', 'legacy_record'].includes(context.timezoneSource)
    || typeof context.frozen !== 'boolean') return null
  if (context.timezoneSource === 'legacy_record') {
    if (context.mode !== null || context.policyVersion !== null || context.frozen !== true) return null
  } else if ((context.mode !== 'default_only' && context.mode !== 'multi_timezone')
    || !Number.isSafeInteger(context.policyVersion) || Number(context.policyVersion) < 0
    || (context.mode === 'default_only' && context.timezoneSource !== 'system_default')
    || context.contextFingerprint === null) return null
  if (context.contextFingerprint !== null && (typeof context.contextFingerprint !== 'string'
    || !/^[a-f0-9]{64}$/.test(context.contextFingerprint))) return null
  return context as unknown as AttendanceDayTimeContext
}

export type AttendanceTimezoneSource = AttendanceDayTimeContext['timezoneSource']

const ATTENDANCE_TIMEZONE_SOURCES: readonly AttendanceTimezoneSource[] = [
  'system_default', 'trip', 'employee_override', 'calculation_group', 'legacy_record',
]

export function attendanceTimezoneSourceName(source: AttendanceTimezoneSource, isZh: boolean): string {
  const sources = {
    system_default: isZh ? '系统默认' : 'System default',
    trip: isZh ? '已批准出差' : 'Approved business trip',
    employee_override: isZh ? '员工配置' : 'Employee configuration',
    calculation_group: isZh ? '考勤组' : 'Attendance group',
    legacy_record: isZh ? '历史记录（来源版本未知）' : 'Historical record (source version unknown)',
  }
  return sources[source]
}

/**
 * Source wording for an effective zone, e.g. 「来自系统默认（多时区未启用）」. Only the closed
 * source vocabulary is named; any other value yields null so callers omit the source rather
 * than print an unknown string.
 */
export function attendanceTimezoneSourcePhrase(source: unknown, mode: unknown, isZh: boolean): string | null {
  if (typeof source !== 'string' || !(ATTENDANCE_TIMEZONE_SOURCES as readonly string[]).includes(source)) return null
  const name = attendanceTimezoneSourceName(source as AttendanceTimezoneSource, isZh)
  const off = mode === 'default_only' ? (isZh ? '（多时区未启用）' : ' (multi-timezone off)') : ''
  return (isZh ? '来自' : 'source: ') + name + off
}

export function attendanceDayTimezoneLabel(context: AttendanceDayTimeContext | null, isZh: boolean): string {
  if (!context) return isZh ? '考勤时区不可用' : 'Attendance timezone unavailable'
  return (isZh ? '考勤时区：' : 'Attendance timezone: ')
    + formatAttendanceZoneLabel(context.effectiveTimezone, context.targetWorkDate, isZh) + ' · '
    + attendanceTimezoneSourceName(context.timezoneSource, isZh)
    + (context.frozen ? (isZh ? ' · 已保存的班次' : ' · Saved shift') : '')
}

const UTC_ALIASES = new Set([
  'UTC', 'Etc/UTC', 'Etc/GMT', 'GMT', 'Etc/UCT', 'UCT', 'Universal', 'Etc/Universal', 'Zulu', 'Etc/Zulu',
  'Etc/GMT0', 'GMT0', 'Etc/GMT+0', 'Etc/GMT-0', 'GMT+0', 'GMT-0', 'Greenwich', 'Etc/Greenwich',
])

// Links such as US/Eastern resolve to their canonical zone where the runtime canonicalizes;
// otherwise the raw name is kept (the comparison then errs toward "different").
function canonicalAttendanceTimezone(zone: string): string {
  let resolved = zone
  try {
    resolved = new Intl.DateTimeFormat(undefined, { timeZone: zone }).resolvedOptions().timeZone || zone
  } catch {
    resolved = zone
  }
  return UTC_ALIASES.has(resolved) || UTC_ALIASES.has(zone) ? 'UTC' : resolved
}

/** Same zone after canonicalizing links and folding UTC aliases; equal offsets under different zones stay different. */
export function sameAttendanceTimezone(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = String(a ?? '').trim()
  const right = String(b ?? '').trim()
  if (!left || !right) return false
  return canonicalAttendanceTimezone(left) === canonicalAttendanceTimezone(right)
}

const HOUR_MS = 3_600_000
const DAY_MS = 24 * HOUR_MS

/**
 * 00:00 of the work date written as UTC ms, or null when it is not a real calendar date.
 * Date.parse rolls 2023-09-31 over to October 1; only a date that reads back the same counts.
 */
function calendarDayStartMs(workDate: string): number | null {
  const ms = Date.parse(workDate + 'T00:00:00.000Z')
  return Number.isFinite(ms) && new Date(ms).toISOString().slice(0, 10) === workDate ? ms : null
}

/**
 * The offset change that splits the local day starting at `dayStartMs` (that date's 00:00 written
 * as UTC ms): the last second on the old offset and the first second on the new one. Null when
 * the whole day runs on one offset.
 *
 * For any offset within 15h of UTC, every instant of the local day lies inside the window from
 * 15h before the date's UTC span to 15h after it. Equal offsets at both ends of that
 * window are read as no change: a zone is taken to change at most once inside it (two changes
 * that cancel out there would keep the single label). Otherwise the change is bisected to the
 * second; T is the first
 * second on the new offset, a the offset before it and b the offset from it. The wall clock runs
 * up to T + a before the change and on from T + b after it, so the date has time on the old
 * offset only if T + a is past its 00:00, and on the new one only if T + b is before its 24:00.
 * A change on the local midnight itself therefore splits the day before it when the clock goes
 * back (the last hour repeats) and neither day when it goes forward; a date the clock skips
 * altogether (Pacific/Apia 2011-12-30) is not split.
 */
function offsetChangeInLocalDay(zone: string, dayStartMs: number): { lastBefore: Date; firstFrom: Date } | null {
  let lo = dayStartMs - 15 * HOUR_MS
  let hi = dayStartMs + DAY_MS + 15 * HOUR_MS
  const before = getTimezoneOffsetSeconds(zone, new Date(lo))
  let from = getTimezoneOffsetSeconds(zone, new Date(hi))
  if (before === from) return null
  while (hi - lo > 1000) {
    const mid = lo + Math.floor((hi - lo) / 2000) * 1000
    const offset = getTimezoneOffsetSeconds(zone, new Date(mid))
    if (offset === before) {
      lo = mid
    } else {
      hi = mid
      from = offset
    }
  }
  const oldOffsetOnDay = hi + before * 1000 > dayStartMs
  const newOffsetOnDay = hi + from * 1000 < dayStartMs + DAY_MS
  return oldOffsetOnDay && newOffsetOnDay ? { lastBefore: new Date(lo), firstFrom: new Date(hi) } : null
}

/**
 * Offset label for the work date. On a day that an offset change splits in that zone (a DST
 * change) both offsets are shown, before→after; every other day keeps the single offset at that
 * date's own local midday. A work date that is not a real calendar date, and a missing date,
 * fall back to the current instant. Deliberately not formatTimezoneLabel, and not cached: that
 * cache is keyed by UTC date and shared with the shift table's "now" label, so on a DST day the
 * two anchors would overwrite each other.
 *
 * Local midday is noon UTC minus the offset at that instant, twice. One pass is not enough for
 * +13/+14: noon UTC on Pacific/Tongatapu 2002-01-26 is already the next local day.
 */
function zonePlace(zone: string, isZh: boolean): string {
  return attendanceZonePlaceName(zone, isZh)
}

function localMidday(zone: string, workDate: string): Date | null {
  if (calendarDayStartMs(workDate) === null) return null
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(workDate)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const day = Number(match[3])
  let instant = Date.UTC(year, month - 1, day, 12)
  for (let pass = 0; pass < 2; pass += 1) {
    const offsetSeconds = getTimezoneOffsetSeconds(zone, new Date(instant))
    if (!Number.isFinite(offsetSeconds)) return null
    instant = Date.UTC(year, month - 1, day, 12) - offsetSeconds * 1000
  }
  const at = new Date(instant)
  return Number.isFinite(at.getTime()) ? at : null
}

function joinOffsetPlace(offset: string, place: string): string {
  return place ? `${offset} · ${place}` : offset
}

/**
 * Offset-first label for one zone. A work date that an offset change splits shows both sides
 * (`-05:00→-04:00 · 纽约`). An id with no place (`UTC`, `Etc/GMT-7`) is the offset alone.
 */
export function formatAttendanceZoneLabel(zone: string, workDate: string | null, isZh: boolean): string {
  return zoneLabelAt(zone, workDate, isZh)
}

function zoneLabelAt(zone: string, workDate: string | null, isZh: boolean): string {
  const dated = workDate && /^\d{4}-\d{2}-\d{2}$/.test(workDate) ? workDate : null
  try {
    const place = zonePlace(zone, isZh)
    const dayStartMs = dated ? calendarDayStartMs(dated) : null
    const change = dayStartMs === null ? null : offsetChangeInLocalDay(zone, dayStartMs)
    if (change) {
      const before = formatAttendanceOffsetMinutes(getTimezoneOffsetMinutes(zone, change.lastBefore))
      const from = formatAttendanceOffsetMinutes(getTimezoneOffsetMinutes(zone, change.firstFrom))
      // A change of a few seconds (an old local-mean-time offset) prints the same on both sides.
      if (before !== from) return joinOffsetPlace(`${before}→${from}`, place)
    }
    const anchored = dated ? localMidday(zone, dated) : new Date()
    const at = anchored && Number.isFinite(anchored.getTime()) ? anchored : new Date()
    return joinOffsetPlace(formatAttendanceOffsetMinutes(getTimezoneOffsetMinutes(zone, at)), place)
  } catch {
    return zonePlace(zone, isZh) || ''
  }
}

function singleOffsetAtLocalMidday(zone: string, workDate: string): string {
  const at = localMidday(zone, workDate) ?? new Date()
  return formatAttendanceOffsetMinutes(getTimezoneOffsetMinutes(zone, at))
}

function nextCalendarDate(workDate: string): string | null {
  const ms = calendarDayStartMs(workDate)
  if (ms === null) return null
  return new Date(ms + DAY_MS).toISOString().slice(0, 10)
}

/** Offsets a local calendar day actually runs on, earlier then later. A day with no change contributes its midday. */
function offsetsOnLocalDay(zone: string, workDate: string): string[] {
  const dayStartMs = calendarDayStartMs(workDate)
  if (dayStartMs === null) return []
  const change = offsetChangeInLocalDay(zone, dayStartMs)
  if (change) {
    const before = formatAttendanceOffsetMinutes(getTimezoneOffsetMinutes(zone, change.lastBefore))
    const from = formatAttendanceOffsetMinutes(getTimezoneOffsetMinutes(zone, change.firstFrom))
    if (before !== from) return [before, from]
  }
  return [singleOffsetAtLocalMidday(zone, workDate)]
}

/**
 * Label for a from→to range, from every offset the span actually runs on.
 * One offset: `-05:00 · 纽约`. One change: `-05:00→-04:00 · 纽约`.
 * More than one change: the distinct offsets in first-seen order, joined by `/`
 * (`-05:00/-04:00 · 纽约`). A single day stays the day label, including its own arrow.
 */
export function formatAttendanceZoneRangeLabel(
  zone: string,
  from: string | null | undefined,
  to: string | null | undefined,
  isZh: boolean,
): string {
  const start = from && /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : null
  const end = to && /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : null
  if (!start || !end || start === end) return formatAttendanceZoneLabel(zone, start, isZh)
  try {
    const sequence: string[] = []
    const distinct: string[] = []
    let cursor: string | null = start
    while (cursor && cursor <= end) {
      for (const offset of offsetsOnLocalDay(zone, cursor)) {
        if (sequence[sequence.length - 1] !== offset) sequence.push(offset)
        if (!distinct.includes(offset)) distinct.push(offset)
      }
      if (cursor === end) break
      const next = nextCalendarDate(cursor)
      if (!next || next <= cursor) break
      cursor = next
    }
    const place = zonePlace(zone, isZh)
    if (sequence.length === 1) return joinOffsetPlace(sequence[0], place)
    if (sequence.length === 2) return joinOffsetPlace(`${sequence[0]}→${sequence[1]}`, place)
    if (sequence.length > 2) return joinOffsetPlace(distinct.join('/'), place)
    return formatAttendanceZoneLabel(zone, start, isZh)
  } catch {
    return formatAttendanceZoneLabel(zone, start, isZh)
  }
}

/** One endpoint's offset (as resolveAttendanceWallTime printed it) plus the place. */
export function formatAttendanceEndpointZoneLabel(
  zone: string,
  offsetLabel: string | null | undefined,
  isZh: boolean,
): string {
  const offset = String(offsetLabel ?? '').trim()
  if (!offset) return ''
  return joinOffsetPlace(offset, zonePlace(zone, isZh))
}

/**
 * Admin-facing line that puts a shift's own timezone next to the zone that actually governs
 * the employee's day (as returned by the effective calendar — never re-derived here).
 * - context null: the day's zone could not be read; say so instead of guessing.
 * - same zone: one merged label.
 * - different: 「班次设置：…；当天考勤：…，来自…」.
 */
export function attendanceShiftVsDayTimezoneLabel(
  shiftTimezone: string | null | undefined,
  context: AttendanceDayTimeContext | null,
  isZh: boolean,
  workDate?: string | null,
): string {
  const date = context?.targetWorkDate ?? workDate ?? null
  const shiftZone = String(shiftTimezone ?? '').trim()
  // Empty zone or an unresolved shift: say unknown rather than invent one.
  const shiftLabel = shiftZone ? zoneLabelAt(shiftZone, date, isZh) : (isZh ? '未知' : 'unknown')
  if (!context) {
    return isZh
      ? `班次设置：${shiftLabel}；当天考勤：无法读取当天考勤时区`
      : `Shift setting: ${shiftLabel}; attendance that day: attendance timezone unavailable`
  }
  const source = attendanceTimezoneSourcePhrase(context.timezoneSource, context.mode, isZh)
  const sourceSuffix = source ? (isZh ? `，${source}` : `, ${source}`) : ''
  const dayLabel = zoneLabelAt(context.effectiveTimezone, date, isZh)
  if (sameAttendanceTimezone(shiftZone, context.effectiveTimezone)) {
    return isZh
      ? `班次设置与当天考勤时区一致：${dayLabel}${sourceSuffix}`
      : `Shift setting and attendance that day use the same timezone: ${dayLabel}${sourceSuffix}`
  }
  return isZh
    ? `班次设置：${shiftLabel}；当天考勤：${dayLabel}${sourceSuffix}`
    : `Shift setting: ${shiftLabel}; attendance that day: ${dayLabel}${sourceSuffix}`
}

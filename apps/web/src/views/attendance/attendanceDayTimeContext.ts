import { timezoneCityLabel } from '../../utils/timezoneCityLabels'
import { formatUtcOffset, getTimezoneOffsetMinutes } from '../../utils/timezones'
import { normalizeAttendanceTimeZone } from './attendanceDateTimePresentation'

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
  return (isZh ? '考勤时区：' : 'Attendance timezone: ') + context.effectiveTimezone + ' · '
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
const MINUTE_MS = 60_000

/**
 * Offsets in effect just before and from a local midnight in `zone`. `midnightMs` is that
 * midnight's wall-clock reading written as UTC ms. The wall clock at instant t reads
 * t + offset(t): it is still before the midnight 16h earlier and at or past it 14h later for
 * every offset in [-12h, +14h]. Equal offsets at both ends are read as no change near this
 * midnight; otherwise the date change is bisected to the minute, so a change at local midnight
 * itself (a skipped or repeated hour there) still yields the offset on each side of it.
 */
function offsetsAroundLocalMidnight(zone: string, midnightMs: number): { before: number; from: number } {
  let lo = midnightMs - 16 * HOUR_MS
  let hi = midnightMs + 14 * HOUR_MS
  let before = getTimezoneOffsetMinutes(zone, new Date(lo))
  let from = getTimezoneOffsetMinutes(zone, new Date(hi))
  if (before === from) return { before, from }
  while (hi - lo > MINUTE_MS) {
    const mid = lo + Math.floor((hi - lo) / (2 * MINUTE_MS)) * MINUTE_MS
    const offset = getTimezoneOffsetMinutes(zone, new Date(mid))
    if (mid + offset * MINUTE_MS < midnightMs) {
      lo = mid
      before = offset
    } else {
      hi = mid
      from = offset
    }
  }
  return { before, from }
}

/**
 * Offset label for the work date. On a day whose local start and end offsets differ in that zone
 * (a DST change) both are shown, start→end; every other day keeps the single offset anchored at
 * noon UTC of the work date. Deliberately not formatTimezoneLabel, and not cached: that cache is
 * keyed by UTC date and shared with the shift table's "now" label, so on a DST day the two
 * anchors would overwrite each other.
 */
function zoneLabelAt(zone: string, workDate: string | null, isZh: boolean): string {
  const dated = workDate && /^\d{4}-\d{2}-\d{2}$/.test(workDate) ? workDate : null
  const anchored = dated ? new Date(dated + 'T12:00:00.000Z') : new Date()
  const at = Number.isFinite(anchored.getTime()) ? anchored : new Date()
  try {
    const place = isZh ? (timezoneCityLabel(zone) || zone) : zone
    const dayStartMs = dated ? Date.parse(dated + 'T00:00:00.000Z') : Number.NaN
    if (Number.isFinite(dayStartMs)) {
      const startOffset = offsetsAroundLocalMidnight(zone, dayStartMs).from
      const endOffset = offsetsAroundLocalMidnight(zone, dayStartMs + 24 * HOUR_MS).before
      if (startOffset !== endOffset) {
        return `${formatUtcOffset(startOffset)}→${formatUtcOffset(endOffset)} · ${place}`
      }
    }
    return `${formatUtcOffset(getTimezoneOffsetMinutes(zone, at))} · ${place}`
  } catch {
    return zone
  }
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

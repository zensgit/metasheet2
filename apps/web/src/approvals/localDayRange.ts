/**
 * Day boundaries for the approval center and approval metrics date filters, in the viewer's zone.
 *
 * The date pickers hand over plain `YYYY-MM-DD` days, and both views list and label times in the
 * browser's own zone. The exception is attendance rows in the approval center: they show the company
 * zone, so for a viewer in another zone their printed day can differ from the picked one.
 *
 * The query bounds used to be built as `${day}T00:00:00Z` / `${day}T23:59:59Z`, i.e. the UTC day:
 * at UTC+8 picking 12-05 returned items created from 12-05 08:00 to 12-06 07:59 local time, so the
 * list disagreed with the dates printed in it. These helpers return the instants where the picked
 * day starts and ends in the viewer's zone instead.
 *
 * `offsetAt` follows `Date#getTimezoneOffset` (minutes, positive west of UTC: UTC+8 is -480) and
 * defaults to it, so the browser zone is used at runtime and tests can pin a zone either by passing
 * an offset function or by stubbing `Date.prototype.getTimezoneOffset`.
 */

export type TimezoneOffsetAt = (instant: Date) => number

const hostOffsetAt: TimezoneOffsetAt = (instant) => instant.getTimezoneOffset()

const CIVIL_DAY = /^(\d{4})-(\d{2})-(\d{2})$/

function civilDay(day: string): [number, number, number] | null {
  const match = CIVIL_DAY.exec(day)
  if (!match) return null
  const year = Number(match[1])
  const month = Number(match[2])
  const date = Number(match[3])
  const probe = new Date(Date.UTC(year, month - 1, date))
  probe.setUTCFullYear(year)
  if (probe.getUTCFullYear() !== year || probe.getUTCMonth() !== month - 1 || probe.getUTCDate() !== date) return null
  return [year, month, date]
}

/**
 * Epoch ms of the first instant of the given civil day in the viewer's zone (month/day overflow is
 * normalized). That is local midnight, or, where clocks jump forward AT midnight (e.g. Chile's
 * September change, 00:00 -> 01:00), the instant of the jump.
 */
function localMidnight(year: number, month: number, date: number, offsetAt: TimezoneOffsetAt): number {
  const utcMidnight = new Date(Date.UTC(year, month - 1, date))
  utcMidnight.setUTCFullYear(year, month - 1, date)
  const base = utcMidnight.getTime()
  // The local wall-clock reading of an instant, as epoch ms on a UTC scale (comparable to `base`).
  const wall = (instant: number) => instant - offsetAt(new Date(instant)) * 60_000
  // Two estimates: the offset at UTC midnight, then the offset in force at that first estimate
  // (a clock change between UTC midnight and local midnight moves it). Either can be the answer.
  const first = base + offsetAt(new Date(base)) * 60_000
  const second = base + offsetAt(new Date(first)) * 60_000
  const candidates = [first, second].sort((a, b) => a - b)
  const onDay = candidates.filter(instant => wall(instant) >= base)
  if (onDay.length === 0) return second
  let hi = onDay[0]
  if (wall(hi) === base) return hi
  // Local midnight does not exist (clocks jump past it): the day starts at the jump. Search for it
  // between the last estimate that is still on the previous day and the first one on this day.
  const before = candidates.filter(instant => wall(instant) < base)
  let lo = before.length > 0 ? before[before.length - 1] : hi - 86_400_000
  while (hi - lo > 1) {
    const mid = Math.floor((lo + hi) / 2)
    if (wall(mid) >= base) hi = mid
    else lo = mid
  }
  return hi
}

/** ISO instant at which `day` (YYYY-MM-DD) starts in the viewer's zone; undefined if not a real day. */
export function localDayStartIso(day: string, offsetAt: TimezoneOffsetAt = hostOffsetAt): string | undefined {
  const parts = civilDay(day)
  if (!parts) return undefined
  return new Date(localMidnight(parts[0], parts[1], parts[2], offsetAt)).toISOString()
}

/**
 * ISO instant of the last microsecond of `day` in the viewer's zone (the next local midnight minus
 * 1 µs, e.g. `...T15:59:59.999999Z`), for the inclusive `<=` upper bounds the list and metrics
 * endpoints apply. `created_at` is a microsecond `timestamptz` and the list query hands this string
 * to PostgreSQL as is, so a millisecond bound (`.999`) would miss rows created in the day's final
 * sub-millisecond. A day boundary is always a whole millisecond, so the last microsecond before it
 * is that millisecond's `.999` plus `999`.
 */
export function localDayEndIso(day: string, offsetAt: TimezoneOffsetAt = hostOffsetAt): string | undefined {
  const parts = civilDay(day)
  if (!parts) return undefined
  const lastMillisecond = new Date(localMidnight(parts[0], parts[1], parts[2] + 1, offsetAt) - 1).toISOString()
  return lastMillisecond.replace(/Z$/, '999Z')
}

/**
 * Day boundaries for the approval center and approval metrics date filters, in the viewer's zone.
 *
 * The date pickers hand over plain `YYYY-MM-DD` days, and both views list and label times in the
 * browser's own zone. The query bounds used to be built as `${day}T00:00:00Z` / `${day}T23:59:59Z`,
 * i.e. the UTC day: at UTC+8 picking 12-05 returned items created from 12-05 08:00 to 12-06 07:59
 * local time, so the list disagreed with the dates printed in it. These helpers return the instants
 * where the picked day starts and ends in the viewer's zone instead.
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

/** Epoch ms of local midnight starting the given civil day (month/day overflow is normalized). */
function localMidnight(year: number, month: number, date: number, offsetAt: TimezoneOffsetAt): number {
  const utcMidnight = new Date(Date.UTC(year, month - 1, date))
  utcMidnight.setUTCFullYear(year, month - 1, date)
  const base = utcMidnight.getTime()
  // Second pass: the offset in force at local midnight can differ from the one at UTC midnight
  // (a DST change between the two), so re-read it at the first estimate.
  const first = base + offsetAt(new Date(base)) * 60_000
  return base + offsetAt(new Date(first)) * 60_000
}

/** ISO instant at which `day` (YYYY-MM-DD) starts in the viewer's zone; undefined if not a real day. */
export function localDayStartIso(day: string, offsetAt: TimezoneOffsetAt = hostOffsetAt): string | undefined {
  const parts = civilDay(day)
  if (!parts) return undefined
  return new Date(localMidnight(parts[0], parts[1], parts[2], offsetAt)).toISOString()
}

/**
 * ISO instant of the last millisecond of `day` in the viewer's zone (the next local midnight minus
 * 1 ms), for the inclusive `<=` upper bounds the list and metrics endpoints apply.
 */
export function localDayEndIso(day: string, offsetAt: TimezoneOffsetAt = hostOffsetAt): string | undefined {
  const parts = civilDay(day)
  if (!parts) return undefined
  return new Date(localMidnight(parts[0], parts[1], parts[2] + 1, offsetAt) - 1).toISOString()
}

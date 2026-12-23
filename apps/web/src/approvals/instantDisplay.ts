/**
 * Shared absolute-time display for the approval views (审批中心列表 / 手机列表 / 详情 / 看板).
 *
 * Before this module every approval view rendered instants with a bare
 * `new Date(x).toLocaleString(locale)`: the viewer's browser zone, with nothing on screen saying
 * which zone that is. Two people in different zones (or one approver whose computer clock zone is
 * wrong) saw different wall times for the same approval with no way to tell. The text keeps the
 * exact `toLocaleString(locale)` shape it had and appends the zone of the instant being shown,
 * e.g. `2026/12/5 14:03:22 (GMT+8)`.
 *
 * The zone label is computed per instant (not once per page), so a DST zone shows the offset that
 * applied at that moment. `timeZone` is optional: views pass nothing (browser zone, unchanged
 * behaviour apart from the label); unit tests pin it so the result does not depend on the host.
 *
 * Only a value that names its zone is an instant. A string without one (a form's
 * `YYYY-MM-DDTHH:mm:ss` time range, a bare `YYYY-MM-DD`) is a wall-clock reading whose zone was
 * never stored: it keeps the old rendering and gets no label, since labelling it with the viewer's
 * zone would claim a zone the submitter may not have been in.
 */

// A time of day followed by `Z`, a numeric offset, or `GMT`/`UTC` (with an optional offset).
const EXPLICIT_ZONE = /\d{1,2}:\d{2}(?::\d{2}(?:\.\d+)?)?\s*(?:z|[+-]\d{2}(?::?\d{2})?|(?:gmt|utc)(?:[+-]\d{1,4})?)$/i

function namesItsZone(value: unknown): boolean {
  if (typeof value !== 'string') return true
  return EXPLICIT_ZONE.test(value.trim())
}

function zoneLabel(instant: Date, locale: string | undefined, timeZone: string | undefined): string | null {
  // `shortOffset` gives a stable `GMT+8` / `GMT-5` / `GMT` shape in every locale; older engines
  // without it fall back to `short` (which may be an abbreviation such as `EST`).
  for (const style of ['shortOffset', 'short'] as const) {
    try {
      const parts = new Intl.DateTimeFormat(locale, {
        timeZoneName: style,
        ...(timeZone ? { timeZone } : {}),
      }).formatToParts(instant)
      const label = parts.find((part) => part.type === 'timeZoneName')?.value
      if (label) return label
    } catch {
      // unsupported style or zone: try the next style, then give up on the label
    }
  }
  return null
}

function parseInstant(value: unknown): Date | null {
  if (value === null || value === undefined || value === '') return null
  const instant = value instanceof Date
    ? new Date(value.getTime())
    : typeof value === 'number' ? new Date(value) : new Date(String(value))
  return Number.isNaN(instant.getTime()) ? null : instant
}

/**
 * `toLocaleString(locale)` of the instant plus ` (GMT±h)`. Returns `null` for empty or unparsable
 * input so each caller keeps its own placeholder (`-` / raw text) for those cases.
 */
export function formatApprovalInstant(
  value: unknown,
  locale: string | undefined,
  timeZone?: string,
): string | null {
  const instant = parseInstant(value)
  if (!instant) return null
  // A zone-less reading: shown as the wall time it was entered as (parsed and printed in the same
  // host zone), with no label and no conversion to a pinned zone.
  if (!namesItsZone(value)) return instant.toLocaleString(locale)
  let text: string
  try {
    text = instant.toLocaleString(locale, timeZone ? { timeZone } : undefined)
  } catch {
    text = instant.toLocaleString(locale)
    timeZone = undefined
  }
  const label = zoneLabel(instant, locale, timeZone)
  return label ? `${text} (${label})` : text
}

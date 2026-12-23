/**
 * Which decision time(s) an attendance request row shows (最近申请 list on the attendance page).
 *
 * The list API spreads the raw `attendance_requests` row, so both sources are on the wire:
 *   - `metadata.resolution.resolvedAt`: written once, by the final approve/reject decision
 *     (plugin-attendance approval handler), and never touched again;
 *   - `resolved_at`: the row's last terminal transition. Cancelling (including revoking an
 *     already-approved leave or trip) overwrites it with the cancellation instant, and a shift-swap
 *     counterparty rejection writes it without any `metadata.resolution`.
 * So the decision time prefers `metadata.resolution.resolvedAt` and only falls back to
 * `resolved_at` while the row still sits in that decided state (older rows, counterparty
 * rejections). A cancelled row shows its cancellation time, plus the earlier approval time when
 * the resolution metadata says it had been approved first.
 *
 * Cancelling while pending writes no `metadata.resolution`, and neither did a final approval before
 * 2026-05-29 (#2058). So a cancelled row without it is usually a pending cancellation, but can also
 * be an approval from before #2058 revoked later; the row cannot tell which. It shows `cancelled`:
 * that instant is the cancellation either way (matching the row's 已取消 status); only the earlier
 * approval time of such a legacy row is missing, and that survives only in `approval_records`.
 */

import { formatTimezoneOptionLabel } from './attendanceTimezones'

export type AttendanceRequestDecisionKind = 'approved' | 'rejected' | 'cancelled' | 'revoked'

export interface AttendanceRequestDecisionTime {
  kind: AttendanceRequestDecisionKind
  /** ISO instant as received from the API. */
  at: string
}

export interface AttendanceRequestDecisionSource {
  status?: unknown
  resolved_at?: unknown
  metadata?: Record<string, unknown> | null
}

function instantString(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null
  return Number.isNaN(Date.parse(value)) ? null : value
}

export function attendanceRequestDecisionTimes(item: AttendanceRequestDecisionSource): AttendanceRequestDecisionTime[] {
  const status = String(item.status ?? '').toLowerCase()
  const metadata = item.metadata && typeof item.metadata === 'object' ? item.metadata : {}
  const resolution = metadata.resolution && typeof metadata.resolution === 'object' && !Array.isArray(metadata.resolution)
    ? metadata.resolution as Record<string, unknown>
    : null
  const resolutionAt = instantString(resolution?.resolvedAt)
  const resolutionStatus = typeof resolution?.status === 'string' ? resolution.status.toLowerCase() : null
  const rowResolvedAt = instantString(item.resolved_at)

  if (status === 'approved' || status === 'rejected') {
    const at = resolutionAt ?? rowResolvedAt
    return at ? [{ kind: status, at }] : []
  }
  if (status === 'cancelled') {
    const result: AttendanceRequestDecisionTime[] = []
    const approvedFirst = resolutionStatus === 'approved' && resolutionAt !== null
    if (approvedFirst) result.push({ kind: 'approved', at: resolutionAt })
    if (rowResolvedAt) result.push({ kind: approvedFirst ? 'revoked' : 'cancelled', at: rowResolvedAt })
    return result
  }
  return []
}

/**
 * A decision instant as shown on the request list: in `timeZone` (or the browser zone), always with
 * the attendance offset label it is shown in (`2026/12/8 09:00:00 (+08:00 · 台北)`). It is read the
 * way the In/Out lines next to it read their instants (`new Date(value)`, see
 * `formatAttendanceDateTime`), so the two agree on the wall time even for a value without a zone.
 * Unparsable values give null. The suffix is the same offset-first label as the timezone pickers.
 */
export function formatAttendanceDecisionInstant(value: string, locale: string, timeZone?: string): string | null {
  const instant = new Date(value)
  if (Number.isNaN(instant.getTime())) return null
  let zone = timeZone
  let text: string
  try {
    text = instant.toLocaleString(locale, zone ? { timeZone: zone } : undefined)
  } catch {
    text = instant.toLocaleString(locale)
    zone = undefined
  }
  const labelZone = zone || Intl.DateTimeFormat().resolvedOptions().timeZone || ''
  const displayLocale = locale.toLowerCase().startsWith('zh') ? 'zh' as const : 'en' as const
  const label = labelZone ? formatTimezoneOptionLabel(labelZone, instant, displayLocale) : ''
  return label ? `${text} (${label})` : text
}

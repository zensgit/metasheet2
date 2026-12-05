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
 * `metadata.resolution` exists only since 2026-05-29 (#2058). A cancelled row without it was either
 * cancelled while pending or approved before that and revoked later; the row cannot tell which, so
 * it is `withdrawn` (撤销/取消) rather than a `cancelled` claim that may be wrong.
 */

export type AttendanceRequestDecisionKind = 'approved' | 'rejected' | 'cancelled' | 'revoked' | 'withdrawn'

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
    if (rowResolvedAt) {
      const kind = approvedFirst ? 'revoked' : resolution ? 'cancelled' : 'withdrawn'
      result.push({ kind, at: rowResolvedAt })
    }
    return result
  }
  return []
}

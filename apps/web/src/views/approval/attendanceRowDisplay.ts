// Display helpers for attendance rows in the approval center list.
//
// Attendance requests are mirrored into the central approval tables by the attendance plugin with
// `workflowKey = 'attendance.request'` (plugins/plugin-attendance/index.cjs, ATTENDANCE_APPROVAL_WORKFLOW_KEY)
// and `current_step` starting at 0, whereas platform-native instances count steps from 1
// (ApprovalGraphExecutor.stepIndexForNode returns index + 1). Only attendance rows therefore get
// the +1 conversion below; every other row keeps its raw step number.
import type { UnifiedApprovalDTO } from '../../types/approval'

export const ATTENDANCE_WORKFLOW_KEY = 'attendance.request'

/** Same predicate the approval center already uses to route a row click to the attendance page. */
export function isAttendanceApprovalRow(row: UnifiedApprovalDTO): boolean {
  return row.workflowKey === ATTENDANCE_WORKFLOW_KEY
    || row.formSnapshot?.attendanceRequestId !== undefined
}

/** The request type name the attendance plugin writes into `subject_snapshot.label`. */
export function attendanceTypeName(row: UnifiedApprovalDTO): string {
  const label = row.subject?.label
  return typeof label === 'string' ? label.trim() : ''
}

export function attendanceTypeTagText(row: UnifiedApprovalDTO, isZh: boolean): string {
  const base = isZh ? '考勤' : 'Attendance'
  const type = attendanceTypeName(row)
  return type ? `${base} · ${type}` : base
}

/**
 * Step progress for the list's waiting column. Returns null when there is nothing to show.
 * Platform-native rows: the raw `current/total` text, exactly as before.
 * Attendance rows: current + 1 (zero-based source); a zero-step flow is a fallback queue.
 */
export function stepProgressDisplay(
  row: UnifiedApprovalDTO,
  isZh: boolean,
): { text: string; fallback: boolean } | null {
  const current = row.currentStep
  const total = row.totalSteps
  if (current == null || total == null) return null
  if (!isAttendanceApprovalRow(row)) {
    return { text: isZh ? `第 ${current}/${total} 步` : `Step ${current}/${total}`, fallback: false }
  }
  if (total === 0) {
    return { text: isZh ? '兜底审批' : 'Fallback queue', fallback: true }
  }
  const shown = current + 1
  return { text: isZh ? `第 ${shown}/${total} 步` : `Step ${shown}/${total}`, fallback: false }
}

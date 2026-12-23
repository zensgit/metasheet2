// Display helpers for attendance rows in the approval center list.
//
// Attendance requests are mirrored into the central approval tables by the attendance plugin with
// `workflowKey = 'attendance.request'` (plugins/plugin-attendance/index.cjs, ATTENDANCE_APPROVAL_WORKFLOW_KEY)
// and `current_step` starting at 0, whereas platform-native instances count steps from 1
// (ApprovalGraphExecutor.stepIndexForNode returns index + 1). Only attendance rows therefore get
// the +1 conversion below; every other row keeps its raw step number.
import { ATTENDANCE_TYPE_EN, ATTENDANCE_TYPE_ZH } from './approvalCenterLabels'
import type { UnifiedApprovalDTO } from '../../types/approval'

export const ATTENDANCE_WORKFLOW_KEY = 'attendance.request'

/** Same predicate the approval center already uses to route a row click to the attendance page. */
export function isAttendanceApprovalRow(row: UnifiedApprovalDTO): boolean {
  return row.workflowKey === ATTENDANCE_WORKFLOW_KEY
    || row.formSnapshot?.attendanceRequestId !== undefined
}

export function attendanceRequestIdOf(row: UnifiedApprovalDTO): string | null {
  const key = row.businessKey
  const id = row.formSnapshot?.attendanceRequestId ?? row.subject?.requestId
    ?? (key?.startsWith('attendance-request:') ? key.slice('attendance-request:'.length) : undefined)
  return typeof id === 'string' && id.trim() ? id.trim() : null
}

function attendanceTypeName(row: UnifiedApprovalDTO, isZh: boolean): string {
  const requestType = row.subject?.requestType
  const labels = isZh ? ATTENDANCE_TYPE_ZH : ATTENDANCE_TYPE_EN
  if (typeof requestType === 'string' && Object.prototype.hasOwnProperty.call(labels, requestType)) {
    return labels[requestType as keyof typeof labels]
  }
  const label = row.subject?.label
  return typeof label === 'string' ? label.trim() : ''
}

export function attendanceTypeTagText(row: UnifiedApprovalDTO, isZh: boolean): string {
  const base = isZh ? '考勤' : 'Attendance'
  const type = attendanceTypeName(row, isZh)
  return type ? `${base} · ${type}` : base
}

/**
 * Step progress for the list's waiting column. Returns null when there is nothing to show.
 * Platform-native rows: the raw `current/total` text, exactly as before.
 * Attendance rows: current + 1 (zero-based source). The attendance plugin floors the total at 1
 * when it writes the central table, so `totalSteps <= 0` cannot occur for a real attendance row;
 * such an input is rendered like any other row (raw, no +1) rather than getting a special case.
 */
export function stepProgressDisplay(
  row: UnifiedApprovalDTO,
  isZh: boolean,
): { text: string } | null {
  const current = row.currentStep
  const total = row.totalSteps
  if (current == null || total == null) return null
  if (!isAttendanceApprovalRow(row) || total <= 0) {
    return { text: isZh ? `第 ${current}/${total} 步` : `Step ${current}/${total}` }
  }
  const shown = current + 1
  return { text: isZh ? `第 ${shown}/${total} 步` : `Step ${shown}/${total}` }
}

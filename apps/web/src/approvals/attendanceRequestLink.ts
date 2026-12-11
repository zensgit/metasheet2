import type { UnifiedApprovalDTO } from '../types/approval'
import { ATTENDANCE_OVERVIEW_REQUESTS_SECTION_ID } from '../views/attendance/attendanceOverviewRequestReveal'

export function isAttendanceApproval(row: UnifiedApprovalDTO): boolean {
  return row.workflowKey === 'attendance.request'
    || (!row.workflowKey && row.policy?.sourceOfTruth === 'attendance' && row.formSnapshot?.attendanceRequestId !== undefined)
}

export function attendanceRequestIdOf(row: UnifiedApprovalDTO): string | null {
  if (row.attendanceRequestId !== undefined) return row.attendanceRequestId
  // List rows and older detail responses carry the bridge's business key and snapshot.
  const storedId = row.businessKey?.match(/^attendance-request:([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i)?.[1]
  const snapshotId = row.formSnapshot?.attendanceRequestId
  return storedId ?? (typeof snapshotId === 'string' && snapshotId.trim() ? snapshotId.trim() : null)
}

export function attendanceRequestQuery(row?: UnifiedApprovalDTO): Record<string, string> {
  const query: Record<string, string> = { section: ATTENDANCE_OVERVIEW_REQUESTS_SECTION_ID }
  const id = row && attendanceRequestIdOf(row)
  if (id) query.requestId = id
  return query
}

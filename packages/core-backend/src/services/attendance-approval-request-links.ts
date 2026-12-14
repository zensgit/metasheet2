import type { Pool } from '../db/pg'
import { ATTENDANCE_APPROVAL_WORKFLOW_KEY, parseAttendanceRequestIdFromBusinessKey } from '../attendance/w4c3b-central-approval-hooks'

/** Resolve navigation from the stored approval/request association after the approval read gate. */
export async function loadAttendanceApprovalRequestIds(
  db: Pool,
  approvals: readonly { id: string; workflowKey: string | null; businessKey: string | null }[],
): Promise<Map<string, string>> {
  const attendance = approvals.filter(row => row.workflowKey === ATTENDANCE_APPROVAL_WORKFLOW_KEY)
  if (!attendance.length) return new Map()
  const result = await db.query<{ instance_id: string; request_id: string }>(
    `SELECT target.instance_id, request.id::text AS request_id
       FROM unnest($1::text[], $2::uuid[]) AS target(instance_id, business_request_id)
       JOIN LATERAL (
         SELECT r.id FROM attendance_requests r
          WHERE r.approval_instance_id = target.instance_id
             OR (r.approval_instance_id IS NULL AND r.id = target.business_request_id)
          ORDER BY (r.id = target.business_request_id) DESC NULLS LAST, r.created_at, r.id
          LIMIT 1
       ) request ON true`,
    [attendance.map(row => row.id), attendance.map(row => parseAttendanceRequestIdFromBusinessKey(row.businessKey))],
  )
  return new Map(result.rows.map(row => [row.instance_id, row.request_id]))
}

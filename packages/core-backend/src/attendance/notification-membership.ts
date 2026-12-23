// Mirrors the attendance plugin's activation reader. The core scheduler takes one
// snapshot for all three jobs, including when the plugin cannot activate.
export function readAttendanceSessionOrgEnforceFlagV1(): boolean {
  return process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1 === 'true'
}

export const ACTIVE_ATTENDANCE_ORG_MEMBERS_SQL = `SELECT uo.org_id, uo.user_id
  FROM user_orgs uo
  JOIN users u ON u.id = uo.user_id
  WHERE uo.is_active = true AND u.is_active = true`

export const INACTIVE_RECIPIENT_ERROR = 'recipient_inactive_or_missing'

// Both the viewer and the listed person must qualify in the same statement snapshot.
export const activeMembers = `SELECT u.id, u.name, u.department, u.position, u.role
  FROM user_orgs m JOIN users u ON u.id = m.user_id
  WHERE m.org_id = $1 AND m.is_active AND u.is_active AND u.activation_status = 'activated'
    AND u.role IS DISTINCT FROM 'disabled' AND u.deleted_at IS NULL AND u.purged_at IS NULL`
export function actorQuery(lockGrant = false): string {
  return `SELECT (role = 'admin' OR EXISTS (
    SELECT 1 FROM user_roles WHERE user_id = $2 AND role_id = 'admin' ${lockGrant ? 'FOR SHARE' : ''}
  )) AS manager FROM members WHERE id = $2`
}

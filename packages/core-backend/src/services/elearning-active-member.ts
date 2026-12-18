import type { ElearningAdminAccessQueryable } from './elearning-admin-access'

// Call inside the export/sync transaction so revocation cannot race the protected work.
export async function isActiveElearningMember(
  tx: ElearningAdminAccessQueryable,
  orgId: string,
  actorId: string,
): Promise<boolean> {
  const membership = await tx.query(
    `SELECT 1 FROM user_orgs membership JOIN users account ON account.id = membership.user_id
      WHERE membership.org_id = $1 AND membership.user_id = $2
        AND membership.is_active AND account.is_active
        AND account.deleted_at IS NULL AND account.purged_at IS NULL
        AND account.role <> 'disabled' AND account.activation_status = 'activated'
      FOR SHARE OF membership, account`,
    [orgId, actorId],
  )
  return membership.rows.length === 1
}

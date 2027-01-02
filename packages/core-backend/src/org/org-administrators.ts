/**
 * Whether an organization administers itself already, asked when an account is made in it from another one (strict mode).
 *
 * A platform administrator makes accounts in the organization they act in. Another one may be named only while it has no
 * administrator in use, because the first administrator of a new organization has to be made somewhere. From then on it makes
 * its own accounts: otherwise every platform administrator could make themselves an account anywhere and act with that one.
 */
import { ACTIVE_ORG_MEMBERS, type OrgQuery } from './org-membership'
import { membershipAtHomeSql } from './org-membership-at-home'

/** The organization named makes its own accounts. The route answers it in the words for an organization nobody has. */
export class OrgAdministersItselfError extends Error {
  constructor() {
    super('The organization has an administrator in use; its accounts are made there')
    this.name = 'OrgAdministersItselfError'
  }
}

// What the gate of the platform administration admits (`ensurePlatformAdmin` and `hasLegacyAdminClaim`): the administrator
// role, from the account row or assigned, and the two codes that stand for it, however they were given. `users.is_admin`
// alone admits nobody.
const ADMITTED = `(u.role = 'admin'
       OR to_jsonb(u.permissions) ?| ARRAY['*:*', 'admin:all']
       OR EXISTS (SELECT 1 FROM user_roles held WHERE held.user_id = u.id AND held.role_id = 'admin')
       OR EXISTS (SELECT 1 FROM user_permissions held WHERE held.user_id = u.id AND held.permission_code IN ('*:*', 'admin:all'))
       OR EXISTS (SELECT 1 FROM user_roles held JOIN role_permissions gives ON gives.role_id = held.role_id
                   WHERE held.user_id = u.id AND gives.permission_code IN ('*:*', 'admin:all')))`

/**
 * Whether somebody can sign in to the organization now and is a platform administrator there. Who can sign in is decided as
 * for a session (org-membership.ts): an account in use, activated and not deleted, with an active membership that counts.
 * While the rule of one home only watches, a membership counts wherever the home is, so moving the home of an administrator
 * away does not open their organization. Whoever still waits for activation, was switched off or has left is not in use.
 */
export async function hasAdministratorInUse(query: OrgQuery, orgId: string): Promise<boolean> {
  const { rows } = await query(
    `SELECT 1 ${ACTIVE_ORG_MEMBERS} AND uo.org_id = $1 AND ${membershipAtHomeSql('uo.user_id', 'uo.org_id')}
       AND ${ADMITTED} LIMIT 1`,
    [orgId],
  )
  return rows.length > 0
}

/**
 * Held by whoever makes an account in this organization, to the commit: alone from another organization, which asks the
 * question above behind it, and shared from this one.
 */
export function firstAdministratorLockKey(orgId: string): string {
  return JSON.stringify(['org-first-administrator-v1', orgId])
}

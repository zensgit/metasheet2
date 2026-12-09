import {
  lockUsersForAccessGraphWrite,
  type AccessGraphTransactionClient,
  type LockedAccessGraphUser,
} from '../directory/access-graph-mutex'
import { lockNamespaceAdmissionWrites } from '../rbac/namespace-admission'

const PLATFORM_ADMIN_ROLE_ID = 'admin'

/**
 * The locked actor is no longer a platform administrator.
 * A token claim is not authority: this is raised only from the database row and `user_roles`.
 */
export class PlatformActorAuthorityLost extends Error {
  readonly code = 'FORBIDDEN'
  constructor() {
    super('Admin access required')
    this.name = 'PlatformActorAuthorityLost'
  }
}

function sortedAccessIds(ids: Array<string | null | undefined>): string[] {
  return Array.from(new Set(ids.map((id) => String(id || '').trim()).filter(Boolean))).sort()
}

/**
 * Admission locks, then user-row locks, both in sorted id order.
 * Call only after any role-row lock. Do not lock users before roles.
 */
export async function lockSharedAccessSubjects(
  client: AccessGraphTransactionClient,
  ids: Array<string | null | undefined>,
  options?: { lockOnly: true },
): Promise<Map<string, LockedAccessGraphUser>> {
  const sorted = sortedAccessIds(ids)
  for (const id of sorted) await lockNamespaceAdmissionWrites(client, id)
  if (options?.lockOnly) return lockUsersForAccessGraphWrite(client, sorted, options)
  return lockUsersForAccessGraphWrite(client, sorted)
}

/**
 * Default platform authority is `users.role = 'admin'` or the RBAC `admin` role.
 * Attendance, admin-user, and scope callers keep that default.
 * `requireLiveRbacAdmin` is the permission-management contract: a live `user_roles`
 * admin membership on this locked row. `users.role`, `is_admin`, and token claims
 * are not enough. The caller must already hold `actor`'s row lock.
 */
export async function assertPlatformActorAuthority(
  client: AccessGraphTransactionClient,
  actor: LockedAccessGraphUser | undefined,
  options?: { requireLiveRbacAdmin?: boolean },
): Promise<void> {
  // No membership makes up for an account that cannot act: nothing is read for it.
  if (!actor || !platformActorAuthorityHolds(actor, true, options)) throw new PlatformActorAuthorityLost()
  if (options?.requireLiveRbacAdmin === true) {
    const membership = await client.query(
      "SELECT role_id FROM user_roles WHERE user_id = $1 AND role_id = 'admin' FOR SHARE",
      [actor.id],
    )
    if (!platformActorAuthorityHolds(actor, membership.rows[0]?.role_id === PLATFORM_ADMIN_ROLE_ID, options)) {
      throw new PlatformActorAuthorityLost()
    }
    return
  }
  const roles = await client.query(
    `SELECT role_id
     FROM user_roles
     WHERE user_id = $1
     ORDER BY role_id ASC`,
    [actor.id],
  )
  const roleIds = roles.rows
    .map((row) => row.role_id)
    .filter((roleId): roleId is string => typeof roleId === 'string' && roleId.length > 0)
  const hasLiveRbacAdmin = roleIds.includes(PLATFORM_ADMIN_ROLE_ID)
  if (!platformActorAuthorityHolds(actor, hasLiveRbacAdmin, options)) {
    throw new PlatformActorAuthorityLost()
  }
}

/**
 * The decision itself, from an account as it was read and from whether it holds the RBAC `admin`
 * role. The check under the row lock and the read without a lock both end here, so they cannot
 * come to different answers for the same facts.
 */
export function platformActorAuthorityHolds(
  actor: Pick<LockedAccessGraphUser, 'role' | 'isActive' | 'activationStatus' | 'deletedAt' | 'purgedAt'> | undefined,
  holdsRbacAdminRole: boolean,
  options?: { requireLiveRbacAdmin?: boolean },
): boolean {
  if (!actor || actor.deletedAt || actor.purgedAt || actor.isActive !== true || actor.activationStatus !== 'activated') return false
  if (options?.requireLiveRbacAdmin === true) return actor.role !== 'disabled' && holdsRbacAdminRole
  return actor.role === 'admin' || holdsRbacAdminRole
}

/**
 * The question `assertPlatformActorAuthority` answers, asked without any lock: the account and
 * its membership are read as they are at this moment and judged by the same decision. For a
 * refusal that has to come before the caller is held against a limit or made to wait. Nothing
 * that is written may rest on it: the caller asks again under its locks.
 */
export async function readsAsPlatformActorAuthority(
  reader: AccessGraphTransactionClient,
  actorId: string | null | undefined,
  options?: { requireLiveRbacAdmin?: boolean },
): Promise<boolean> {
  const id = String(actorId || '').trim()
  if (!id) return false
  const account = await reader.query(
    `SELECT activation_status,
            COALESCE(is_active, TRUE) AS is_active,
            role,
            (to_jsonb(users) ->> 'deleted_at') AS deleted_at,
            (to_jsonb(users) ->> 'purged_at') AS purged_at
       FROM users
      WHERE id = $1::text`,
    [id],
  )
  const row = account.rows[0]
  if (!row) return false
  const text = (value: unknown): string | null => (value === null || value === undefined || String(value).length === 0 ? null : String(value))
  const actor = {
    role: text(row.role),
    isActive: row.is_active === true,
    activationStatus: text(row.activation_status),
    deletedAt: text(row.deleted_at),
    purgedAt: text(row.purged_at),
  }
  if (!platformActorAuthorityHolds(actor, true, options)) return false
  const membership = await reader.query("SELECT role_id FROM user_roles WHERE user_id = $1 AND role_id = 'admin'", [id])
  return platformActorAuthorityHolds(actor, membership.rows[0]?.role_id === PLATFORM_ADMIN_ROLE_ID, options)
}

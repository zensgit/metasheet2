/**
 * Whose a role is. The role catalogue is one for the deployment, except for the roles the stock preparation makes itself:
 * such a role belongs to the organization that made it, stored in `role_home_org` when it is made.
 *
 * In strict mode the role of another organization is an unknown one wherever a made role is listed, changed, attached to
 * a sheet or given to a person, and one without a stored organization is the platform administrator's only. Who holds a
 * role says nothing here: nobody holds a new one.
 *
 * In compatibility mode the organization is stored and nothing asks for it.
 */
import { keepGrantTargets } from './grant-target'
import { isMultiOrgStrict } from './multi-org-mode'
import { fenceOrgOf, type OrgBoundAccess } from './object-org'
import type { OrgQuery } from './org-membership'
import { ORG_OF_SHEET } from './reference-wall'

/** The ids of the roles the stock preparation makes. */
export const MADE_ROLE_ID = /^stock-prep_c_[0-9a-f]{8}$/

/** An access, and whether it is a platform administrator's. */
export type RoleAccess = OrgBoundAccess & { readonly isAdminRole?: boolean }

/** Whether the organization may use the role, as SQL. The arguments are SQL expressions, never request values. */
export function roleOfOrgSql(role: string, org: string, platformAdmin = false): string {
  return platformAdmin
    ? `NOT EXISTS (SELECT 1 FROM role_home_org rho WHERE rho.role_id = ${role} AND rho.org_id IS DISTINCT FROM ${org})`
    : `(${role} !~ '${MADE_ROLE_ID.source}' OR EXISTS (SELECT 1 FROM role_home_org rho WHERE rho.role_id = ${role} AND rho.org_id = ${org}))`
}

/**
 * A condition on the role a query is about, to be appended to its WHERE clause. Compatibility mode: the empty string, and
 * `params` stays as it is. An access that names no organization reaches the roles of the deployment.
 */
export function orgRoleCondition(access: RoleAccess, roleColumn: string, params: unknown[]): string {
  const orgId = fenceOrgOf(access)
  if (orgId === undefined) return ''
  params.push(orgId)
  return ` AND ${roleOfOrgSql(roleColumn, `$${params.length}::text`, access.isAdminRole)}`
}

/**
 * Whether the role was made by another organization. The role catalogue is a platform administrator's to change, but a made
 * role is its organization's own: asked for by its id from elsewhere it is as unknown as one nobody has. Never in compatibility
 * mode.
 */
export async function isRoleOfOthers(query: OrgQuery, orgId: string | null, roleId: string): Promise<boolean> {
  if (!isMultiOrgStrict()) return false
  return (await query('SELECT 1 FROM role_home_org WHERE role_id = $1 AND org_id IS DISTINCT FROM $2', [roleId, orgId])).rows.length > 0
}

/**
 * Whether the catalogue may write a role under this id, or make one. In strict mode the stock preparation alone makes ids of
 * its form: one that is not there is refused like one another organization made, so that nobody learns which it is.
 */
export async function isRoleIdOpen(query: OrgQuery, orgId: string | null, roleId: string): Promise<boolean> {
  if (!isMultiOrgStrict()) return true
  if (await isRoleOfOthers(query, orgId, roleId)) return false
  return !MADE_ROLE_ID.test(roleId) || (await query('SELECT 1 FROM roles WHERE id = $1', [roleId])).rows.length > 0
}

/**
 * Whether these people may be given the role: a made one when its organization is the home of every one of them.
 * `homeOrgId` stands for the home of somebody created in this transaction, who gets it after the role.
 */
export async function mayGiveRole(
  query: OrgQuery, roleId: string, userIds: readonly string[], platformAdmin: boolean, homeOrgId?: string,
): Promise<boolean> {
  if (!isMultiOrgStrict() || !MADE_ROLE_ID.test(roleId)) return true
  const orgId = ((await query('SELECT org_id FROM role_home_org WHERE role_id = $1', [roleId])).rows[0] as { org_id: string } | undefined)?.org_id
  if (!orgId) return platformAdmin
  if (homeOrgId !== undefined) return orgId === homeOrgId
  return (await keepGrantTargets(query, orgId, userIds)).length === userIds.length
}

/**
 * The lookup of the roles the deployment attaches to a sheet, to be spread into the query. In strict mode a role another
 * organization made is not found.
 */
export function sheetRoleLookup(sheetId: string, roleIds: readonly string[]): [statement: string, params: unknown[]] {
  const lookup = 'SELECT id FROM roles WHERE id = ANY($1::text[])'
  return isMultiOrgStrict() ? [`${lookup} AND ${roleOfOrgSql('roles.id', ORG_OF_SHEET, true)}`, [roleIds, sheetId]] : [lookup, [roleIds]]
}

/** Of `roleIds`, those the organization may give without anybody deciding it there and then: for work that skips a role. */
export async function keepOrgRoles(query: OrgQuery, orgId: string, roleIds: readonly string[]): Promise<string[]> {
  if (!isMultiOrgStrict() || roleIds.length === 0) return [...roleIds]
  const { rows } = await query(`SELECT r.id FROM roles r WHERE r.id = ANY($1::text[]) AND ${roleOfOrgSql('r.id', '$2::text')}`, [roleIds, orgId])
  const own = new Set((rows as Array<{ id: string }>).map(row => row.id))
  return roleIds.filter(roleId => own.has(roleId))
}

/**
 * Stores the organization of a role in the transaction that makes it: the session's, or without one the home of the
 * maker. False when there is none, or a closed one; the organization stays open until the transaction ends.
 */
export async function storeRoleHomeOrg(query: OrgQuery, roleId: string, orgId: string | null, makerId: string): Promise<boolean> {
  const { rows } = await query(
    `INSERT INTO role_home_org (role_id, org_id)
     SELECT $1, o.org_id FROM orgs o
      WHERE o.org_id = COALESCE($2::text, (SELECT h.org_id FROM user_home_org h WHERE h.user_id = $3)) AND o.status <> 'closed'
        FOR SHARE OF o
     ON CONFLICT (role_id) DO UPDATE SET org_id = EXCLUDED.org_id
     RETURNING role_id`,
    [roleId, orgId, makerId],
  )
  return rows.length > 0
}

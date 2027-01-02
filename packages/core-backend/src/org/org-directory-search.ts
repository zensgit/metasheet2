/**
 * Who may be offered when somebody picks a person (ADR v5 C.1 MO-H4, rule P): the active members of the organization the
 * request acts in. Every list of candidates and every roster asks here; the relation between two organizations of a group
 * (MO-G3) will add its read-only entries in this one place.
 *
 * The people offered are those the wall accepts afterwards (principal-wall.ts): both read ACTIVE_ORG_MEMBERS.
 */
import { fenceOrgOf, type OrgBoundAccess } from './object-org'
import { ACTIVE_ORG_MEMBERS } from './org-membership'

/**
 * A condition on the user a query is about, to be appended to its WHERE clause.
 *
 * Compatibility mode: the empty string, and `params` stays as it is, so the statement is the one of today. An access that
 * names no organization is offered nobody.
 */
export function orgPeopleCondition(access: OrgBoundAccess, userIdColumn: string, params: unknown[]): string {
  return memberCondition(access, userIdColumn, params, ACTIVE_ORG_MEMBERS)
}

/**
 * The same for the pages that administer accounts and roles. Whoever holds a membership is on them, also while the account
 * is switched off: this is where it is switched on again and where its roles are taken away. Never a list to pick from.
 */
export function orgRosterCondition(access: OrgBoundAccess, userIdColumn: string, params: unknown[]): string {
  return memberCondition(access, userIdColumn, params, 'FROM user_orgs uo WHERE uo.is_active = true')
}

function memberCondition(access: OrgBoundAccess, userIdColumn: string, params: unknown[], members: string): string {
  const orgId = fenceOrgOf(access)
  if (orgId === undefined) return ''
  if (orgId === null) return ' AND FALSE'
  params.push(orgId)
  // The column stands outside the subselect, so its table may have any alias.
  return ` AND ${userIdColumn} IN (SELECT uo.user_id ${members} AND uo.org_id = $${params.length})`
}

/** The same for a member group, by the column that holds its organization. */
export function orgGroupCondition(access: OrgBoundAccess, groupOrgColumn: string, params: unknown[]): string {
  const orgId = fenceOrgOf(access)
  if (orgId === undefined) return ''
  if (orgId === null) return ' AND FALSE'
  params.push(orgId)
  return ` AND ${groupOrgColumn} = $${params.length}`
}

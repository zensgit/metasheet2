/**
 * The people an object of an organization may name (ADR v5 C.1 MO-H4, rule P).
 *
 * An assignee, a recipient, somebody who is given a right, a person in a cell or in a mention is an active member of the
 * organization the object belongs to; a member group belongs to that organization. The check stands at the write and
 * does not ask who writes. Somebody who does not exist is refused in the same words as somebody of another organization.
 * A cell that is copied or restored names its people anew: somebody who has left is refused there as well. Only the
 * settings of a field, a sharing list and the rights on a sheet that are copied or restored (`stored`) may also name
 * people who have left, and ids that nobody has any more: none of them gives such a person anything.
 *
 * In compatibility mode nothing here issues a statement and nothing is refused.
 */
import { isMultiOrgStrict } from './multi-org-mode'
import type { ObjectOrgQuery } from './object-org'
import { ACTIVE_ORG_MEMBERS } from './org-membership'
import { ORG_OF_BASE, ORG_OF_SHEET, type ReferenceOwner } from './reference-wall'
import { roleOfOrgSql } from './role-home-org'

export const PRINCIPAL_NOT_IN_ORG = 'PRINCIPAL_NOT_IN_ORG'

export class PrincipalNotInOrgError extends Error {
  readonly code = PRINCIPAL_NOT_IN_ORG
  readonly statusCode = 422
  /** The error handlers of plugins read this name. */
  readonly status = this.statusCode
  constructor(named = 'person or member group') {
    super(`A ${named} named here does not belong to this organization`)
    this.name = 'PrincipalNotInOrgError'
  }
}

/** The object that names the people: a sheet, a base, or an organization the caller has established itself. */
export type PrincipalOwner = ReferenceOwner | { readonly orgId: string }

export interface NamedPrincipals {
  readonly userIds?: readonly string[]
  readonly groupIds?: readonly string[]
}

/** The organization of the owner as an expression over `$2`, and the value of `$2`. */
function orgOf(owner: PrincipalOwner): readonly [expression: string, id: string] {
  if ('orgId' in owner) return ['$2::text', owner.orgId]
  return 'sheetId' in owner ? [ORG_OF_SHEET, owner.sheetId] : [ORG_OF_BASE, owner.baseId]
}

const USERS_BESIDE = `SELECT uo.user_id AS id ${ACTIVE_ORG_MEMBERS} AND uo.user_id = ANY($1::text[]) AND uo.org_id = `
const GROUPS_BESIDE = 'SELECT g.id::text AS id FROM platform_member_groups g WHERE g.id::text = ANY($1::text[]) AND g.org_id = '

async function idsBeside(query: ObjectOrgQuery, statement: string, owner: PrincipalOwner, ids: readonly string[]): Promise<Set<string>> {
  if (ids.length === 0) return new Set()
  const [expression, id] = orgOf(owner)
  const { rows } = await query(statement + expression, [[...new Set(ids)], id])
  return new Set((rows as Array<{ id: string }>).map(row => row.id))
}

/** The named people and groups that belong to the owner's organization, in the order given. For work that skips a recipient. */
export async function keepPrincipals(query: ObjectOrgQuery, owner: PrincipalOwner, named: NamedPrincipals): Promise<{ userIds: string[]; groupIds: string[] }> {
  const userIds = [...(named.userIds ?? [])]
  const groupIds = [...(named.groupIds ?? [])]
  if (!isMultiOrgStrict()) return { userIds, groupIds }
  const users = await idsBeside(query, USERS_BESIDE, owner, userIds)
  const groups = await idsBeside(query, GROUPS_BESIDE, owner, groupIds)
  return { userIds: userIds.filter(id => users.has(id)), groupIds: groupIds.filter(id => groups.has(id)) }
}

/** The roles {@link assertRolePrincipals} refuses. */
export async function refusedRoles(
  query: ObjectOrgQuery, owner: PrincipalOwner, roleIds: readonly string[], platformAdmin: boolean, stored = false,
): Promise<string[]> {
  if (!isMultiOrgStrict() || roleIds.length === 0) return []
  const [org, id] = orgOf(owner)
  const wanted = [...new Set(roleIds)]
  const own = roleOfOrgSql('r.id', org, platformAdmin)
  const { rows } = await query(`SELECT r.id FROM roles r WHERE r.id = ANY($1::text[]) AND ${stored ? `NOT (${own})` : own}`, [wanted, id])
  const found = new Set((rows as Array<{ id: string }>).map(row => row.id))
  return wanted.filter(roleId => found.has(roleId) === stored)
}

/**
 * Refuses unless every role exists and none is another organization's; one without an organization needs a platform
 * administrator. Of stored rows only a role that is there and not this organization's is refused.
 */
export async function assertRolePrincipals(
  query: ObjectOrgQuery, owner: PrincipalOwner, roleIds: readonly string[], platformAdmin: boolean, stored = false,
): Promise<void> {
  if ((await refusedRoles(query, owner, roleIds, platformAdmin, stored)).length > 0) throw new PrincipalNotInOrgError('role')
}

/** The people and groups {@link assertPrincipals} refuses, and who of the named is here now. */
export async function judgePrincipals(
  query: ObjectOrgQuery, owner: PrincipalOwner, named: NamedPrincipals, stored: NamedPrincipals = {},
): Promise<{ here: { userIds: string[]; groupIds: string[] }; refused: { userIds: Set<string>; groupIds: Set<string> } }> {
  const here = await keepPrincipals(query, owner, named)
  const judge = async (
    ids: readonly string[] = [], present: readonly string[], before: readonly string[] = [], strangers: (kept: string[]) => Promise<{ rows: unknown[] }>,
  ): Promise<Set<string>> => {
    const [known, old] = [new Set(present), new Set(before)]
    const absent = [...new Set(ids)].filter(id => !known.has(id))
    const kept = absent.filter(id => old.has(id))
    const never = kept.length ? (await strangers(kept)).rows as Array<{ id: string }> : []
    return new Set([...absent.filter(id => !old.has(id)), ...never.map(row => row.id)])
  }
  const [org, orgId] = orgOf(owner)
  return {
    here,
    refused: {
      // Somebody who leaves keeps an inactive membership. An account without any was never here.
      userIds: await judge(named.userIds, here.userIds, stored.userIds, kept => query(`SELECT u.id FROM users u WHERE u.id = ANY($1::text[])
      AND NOT EXISTS (SELECT 1 FROM user_orgs uo WHERE uo.user_id = u.id AND uo.org_id = ${org})`, [kept, orgId])),
      groupIds: await judge(named.groupIds, here.groupIds, stored.groupIds,
        kept => query('SELECT g.id::text AS id FROM platform_member_groups g WHERE g.id::text = ANY($1::text[])', [kept])),
    },
  }
}

/**
 * Refuses unless every named person is an active member of the owner's organization and every group belongs to it. Of
 * those in `stored`, people who have left and ids that are gone may stay. Answers who of the named is here now.
 */
export async function assertPrincipals(
  query: ObjectOrgQuery, owner: PrincipalOwner, named: NamedPrincipals, stored: NamedPrincipals = {},
): Promise<{ userIds: string[]; groupIds: string[] }> {
  const { here, refused } = await judgePrincipals(query, owner, named, stored)
  if (refused.userIds.size > 0 || refused.groupIds.size > 0) throw new PrincipalNotInOrgError()
  return here
}

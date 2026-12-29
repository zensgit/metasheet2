/**
 * The people an object of an organization may name (ADR v5 C.1 MO-H4, rule P).
 *
 * An assignee, a recipient, somebody who is given a right, a person in a cell or in a mention is an active member of the
 * organization the object belongs to; a member group belongs to that organization. The check stands at the write and
 * does not ask who writes. Somebody who does not exist is refused in the same words as somebody of another organization.
 *
 * In compatibility mode nothing here issues a statement and nothing is refused.
 */
import { isMultiOrgStrict } from './multi-org-mode'
import type { ObjectOrgQuery } from './object-org'
import { ACTIVE_ORG_MEMBERS } from './org-membership'
import { ORG_OF_BASE, ORG_OF_SHEET, type ReferenceOwner } from './reference-wall'

export const PRINCIPAL_NOT_IN_ORG = 'PRINCIPAL_NOT_IN_ORG'

export class PrincipalNotInOrgError extends Error {
  readonly code = PRINCIPAL_NOT_IN_ORG
  readonly statusCode = 422
  /** The error handlers of plugins read this name. */
  readonly status = this.statusCode
  constructor() {
    super('A person or member group named here does not belong to this organization')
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

/** Refuses unless every named person is an active member of the owner's organization and every group belongs to it. */
export async function assertPrincipals(query: ObjectOrgQuery, owner: PrincipalOwner, named: NamedPrincipals): Promise<void> {
  if (!isMultiOrgStrict()) return
  const kept = await keepPrincipals(query, owner, named)
  if (kept.userIds.length !== (named.userIds ?? []).length || kept.groupIds.length !== (named.groupIds ?? []).length) {
    throw new PrincipalNotInOrgError()
  }
}

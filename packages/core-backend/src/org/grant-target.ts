/**
 * Who may be given a right, or lose one, by a request that acts in an organization.
 *
 * All rights of a person count in their home organization (home-org.ts), so an organization gives and takes them only
 * for the people whose home it is. Every writer of rights that acts for an organization asks here, in the transaction
 * that writes and once the rows of the person are locked: a move of the home organization takes the same locks and waits.
 * A platform administrator on the platform's own surfaces is held to the accounts their organization looks after
 * ({@link keepOwnAccounts}), for everything that names a person: the account itself (activated, changed, switched off and
 * on, removed for good), how somebody signs in to it, its sessions, and the rights it holds. Only the home organization
 * itself is read and moved for anybody (routes/admin-home-org.ts).
 *
 * Somebody of another organization, somebody without a home organization and somebody who does not exist are refused in
 * the same words: as not found where the path names them, as a wrong reference where the body does. In compatibility mode
 * nothing here issues a statement and nothing is refused.
 */
import type { Response } from 'express'
import { jsonError } from '../util/response'
import { isMultiOrgStrict } from './multi-org-mode'
import type { OrgQuery } from './org-membership'
import { PrincipalNotInOrgError } from './principal-refusal'

/** The route that was asked answers it, see {@link sendIfGrantTargetOutsideOrg}. */
export class GrantTargetOutsideOrgError extends Error {
  /** `userIds`: those of the people named whom the refusal is about, in the order named. */
  constructor(readonly userIds: readonly string[] = []) {
    super('Rights are given and taken only for people whose home organization is the acting organization')
    this.name = 'GrantTargetOutsideOrgError'
  }
}

/** Whether the home organization of the person is `org`, as SQL. The arguments are SQL expressions, never request values. */
export function atHomeSql(user: string, org: string): string {
  return `EXISTS (SELECT 1 FROM user_home_org uho WHERE uho.user_id = ${user} AND uho.org_id = ${org})`
}

/** Those of `userIds` whose home organization is `orgId`, in the order given. For work that skips a person. */
export async function keepGrantTargets(query: OrgQuery, orgId: string | null | undefined, userIds: readonly string[]): Promise<string[]> {
  if (!isMultiOrgStrict()) return [...userIds]
  if (!orgId || userIds.length === 0) return []
  const { rows } = await query('SELECT user_id FROM user_home_org WHERE org_id = $1::text AND user_id = ANY($2::text[])', [orgId, [...new Set(userIds)]])
  const atHome = new Set((rows as Array<{ user_id: string }>).map(row => row.user_id))
  return userIds.filter(userId => atHome.has(userId))
}

/** Refuses the whole write unless `orgId` is the home organization of every person named. */
export async function assertGrantTargets(query: OrgQuery, orgId: string | null | undefined, userIds: readonly string[]): Promise<void> {
  if (!isMultiOrgStrict()) return
  if ((await keepGrantTargets(query, orgId, userIds)).length !== userIds.length) throw new GrantTargetOutsideOrgError()
}

/**
 * Whether the organization looks after the account of a row of `users`, as SQL: of whoever is at home there, and of whoever
 * waits for activation, has no home yet and is linked to an account in service of one of its active connections, which is
 * where the activation takes their organization from (auth/user-activate.ts). For strict mode only. The arguments are the
 * alias of the row and an SQL expression, never request values.
 */
export function ownAccountSql(account: string, org: string): string {
  return `(${atHomeSql(`${account}.id`, org)}
       OR (${account}.activation_status = 'pending_activation'
         AND NOT EXISTS (SELECT 1 FROM user_home_org decided WHERE decided.user_id = ${account}.id)
         AND EXISTS (SELECT 1 FROM directory_account_links l
           JOIN directory_accounts a ON a.id = l.directory_account_id
           JOIN directory_integrations i ON i.id = a.integration_id
          WHERE l.local_user_id = ${account}.id AND l.link_status = 'linked' AND a.is_active AND lower(i.status) = 'active'
            AND i.org_id = ${org})))`
}

/** Those of `userIds` whose account the organization looks after ({@link ownAccountSql}), in the order given. */
export async function keepOwnAccounts(query: OrgQuery, orgId: string | null | undefined, userIds: readonly string[]): Promise<string[]> {
  if (!isMultiOrgStrict()) return [...userIds]
  if (!orgId || userIds.length === 0) return []
  const { rows } = await query(
    `SELECT u.id FROM users u WHERE u.id = ANY($2::text[]) AND ${ownAccountSql('u', '$1::text')}`,
    [orgId, [...new Set(userIds)]],
  )
  const own = new Set((rows as Array<{ id: string }>).map(row => row.id))
  return userIds.filter(userId => own.has(userId))
}

/**
 * Refuses the whole write unless the organization looks after every account named. A writer asks twice: before it waits for
 * the accounts, so that it neither waits for nor holds one of another organization, and once it has them locked.
 */
export async function assertOwnAccounts(query: OrgQuery, orgId: string | null | undefined, userIds: readonly string[]): Promise<void> {
  if (!isMultiOrgStrict()) return
  const own = new Set(await keepOwnAccounts(query, orgId, userIds))
  const others = userIds.filter(userId => !own.has(userId))
  if (others.length > 0) throw new GrantTargetOutsideOrgError(others)
}

/** Whether rights may be written for a person by their own sign-in: in strict mode only when they have a home organization. */
export async function mayHoldRights(query: OrgQuery, userId: string): Promise<boolean> {
  if (!isMultiOrgStrict()) return true
  return (await query('SELECT 1 FROM user_home_org WHERE user_id = $1', [userId])).rows.length > 0
}

/**
 * Whether the person belongs to the organization, by any membership, active or not, and is in this member group of it.
 * That is enough to take them out; to put them in, account and membership have to be active and their home has to be here.
 * For strict mode only.
 */
export async function isInMemberGroup(query: OrgQuery, orgId: string, userId: string, groupId: string): Promise<boolean> {
  const { rows } = await query(
    `SELECT 1 FROM platform_member_group_members held
     JOIN platform_member_groups g ON g.id = held.group_id
     JOIN user_orgs uo ON uo.user_id = held.user_id AND uo.org_id = g.org_id
     WHERE held.user_id = $1 AND held.group_id = $2 AND g.org_id = $3`,
    [userId, groupId, orgId],
  )
  return rows.length > 0
}

/** The same for a member group a delegated administrator looks after. */
export async function hasGroupScope(query: OrgQuery, orgId: string, userId: string, groupId: string, namespace: string): Promise<boolean> {
  const { rows } = await query(
    `SELECT 1 FROM delegated_role_admin_member_groups held
     JOIN platform_member_groups g ON g.id = held.group_id
     JOIN user_orgs uo ON uo.user_id = held.admin_user_id AND uo.org_id = g.org_id
     WHERE held.admin_user_id = $1 AND held.group_id = $2 AND g.org_id = $3 AND held.namespace = $4`,
    [userId, groupId, orgId, namespace],
  )
  return rows.length > 0
}

/** Answers the refusal, by where the request names the person; false when the error is something else. */
export function sendIfGrantTargetOutsideOrg(res: Response, error: unknown, named: 'path' | 'body'): boolean {
  if (!(error instanceof GrantTargetOutsideOrgError)) return false
  if (named === 'path') jsonError(res, 404, 'NOT_FOUND', 'User not found')
  else sendPrincipalNotInOrg(res, 'person or member group')
  return true
}

export function sendPrincipalNotInOrg(res: Response, named: string): void {
  const refusal = new PrincipalNotInOrgError(named)
  jsonError(res, refusal.statusCode, refusal.code, refusal.message)
}

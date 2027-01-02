/**
 * Rule P (ADR v5 C.0 shared module, MO-S1): who counts as a member of an organization.
 *
 * `isActiveMember` / `filterActiveMembers` answer for a user named by someone else (an assignee, a recipient, a
 * grantee): an active `user_orgs` row, an active account, and the account gate every sign-in runs. The task writes have
 * applied this test since M4 (services/task-org-members.ts); the SQL lives here and they import it.
 *
 * `readSessionOrgState` answers for the caller's own session, whose account the token verification already checked:
 * is the claimed organization one they are still a member of, and is it active. A membership is authority here, so it
 * passes the home cross-check every such read makes (MO-A3a, org-membership-at-home.ts).
 */

import { membershipAtHomeSql } from './org-membership-at-home'

/** `FROM … WHERE` of the active members of any organization; append `AND uo.org_id = …`. */
export const ACTIVE_ORG_MEMBERS = `FROM user_orgs uo
     JOIN users u ON u.id = uo.user_id
     WHERE uo.is_active = true AND u.is_active = true
       AND (to_jsonb(u) ->> 'deleted_at') IS NULL AND (to_jsonb(u) ->> 'purged_at') IS NULL
       AND u.activation_status = 'activated'
       AND (u.role <> 'disabled' OR EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = 'admin'))`

export type OrgQuery = (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>

/** The ids of `userIds` that are active members of `orgId`, in the order given, each once. */
export async function filterActiveMembers(query: OrgQuery, orgId: string, userIds: readonly string[]): Promise<string[]> {
  if (!orgId || userIds.length === 0) return []
  const result = await query(`SELECT uo.user_id ${ACTIVE_ORG_MEMBERS} AND uo.org_id = $1 AND uo.user_id = ANY($2::text[])`, [orgId, [...userIds]])
  const members = new Set((result.rows as Array<{ user_id?: unknown }>).map(row => String(row.user_id)))
  return [...new Set(userIds)].filter(userId => members.has(userId))
}

/** Is the organization registered and `active`, whoever asks. `hold`: it stays so until the transaction ends. */
export async function isOrgActive(query: OrgQuery, orgId: string, hold = false): Promise<boolean> {
  const result = await query(`SELECT 1 FROM orgs WHERE org_id = $1 AND status = 'active'${hold ? ' FOR SHARE' : ''}`, [orgId])
  return result.rows.length === 1
}

export async function isActiveMember(query: OrgQuery, userId: string, orgId: string): Promise<boolean> {
  return (await filterActiveMembers(query, orgId, [userId])).length === 1
}

/**
 * Those of `userIds` who are active members of `orgId` while it is active, and stay so until the transaction of `query` ends:
 * a suspension or a departure committed before is seen, a later one waits. For what leaves or is written on the strength of
 * it. In a REPEATABLE READ transaction a change since its snapshot fails the statement, and the work starts again.
 *
 * `accounts` holds their accounts too. Left out where the transaction spans a request to the outside: a sign-in writes to
 * the account and would wait for the answer.
 */
export async function holdActiveMembers(
  query: OrgQuery, orgId: string, userIds: readonly string[], accounts = true,
): Promise<ReadonlySet<string>> {
  if (!orgId || userIds.length === 0 || !await isOrgActive(query, orgId, true)) return new Set()
  const { rows } = await query(
    `SELECT uo.user_id ${ACTIVE_ORG_MEMBERS} AND uo.org_id = $1 AND uo.user_id = ANY($2::text[])
       AND ${membershipAtHomeSql('uo.user_id', 'uo.org_id')}
     ORDER BY uo.user_id FOR SHARE OF ${accounts ? 'u, uo' : 'uo'}`,
    [orgId, [...new Set(userIds)]],
  )
  return new Set((rows as Array<{ user_id: string }>).map(row => row.user_id))
}

/** `not_member` also covers a disabled membership; `not_active` a suspended, closed or unregistered organization. */
export type SessionOrgState = 'active' | 'not_active' | 'not_member'

export async function readSessionOrgState(query: OrgQuery, userId: string, orgId: string): Promise<SessionOrgState> {
  const result = await query(`SELECT o.status FROM user_orgs uo
      JOIN users u ON u.id = uo.user_id
      LEFT JOIN orgs o ON o.org_id = uo.org_id
     WHERE uo.user_id = $1 AND uo.org_id = $2 AND uo.is_active = true AND u.is_active = true
       AND ${membershipAtHomeSql('uo.user_id', 'uo.org_id')}
     LIMIT 1`, [userId, orgId])
  const row = result.rows[0] as { status?: unknown } | undefined
  if (!row) return 'not_member'
  return row.status === 'active' ? 'active' : 'not_active'
}

/** Members eligible to act as a live audience, with the home cross-check on the membership used as authority. */
export function activeMemberInOrgSql(userColumn: string, orgExpression: string): string {
  // The user column stands outside the subselect, so its table may have any alias.
  return `${userColumn} IN (SELECT uo.user_id ${ACTIVE_ORG_MEMBERS} AND uo.org_id = ${orgExpression}
    AND ${membershipAtHomeSql('uo.user_id', 'uo.org_id')})`
}

/**
 * The organization a rule on this sheet acts for with this person as its owner: that of the sheet, when it is active and
 * the person is an active member of it. Null otherwise. Asked in strict mode only.
 */
export async function memberOrgOfSheet(query: OrgQuery, sheetId: string, userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null
  const { rows } = await query(
    `SELECT b.org_id FROM meta_sheets s
       JOIN meta_bases b ON b.id = s.base_id
       JOIN orgs o ON o.org_id = b.org_id AND o.status = 'active'
      WHERE s.id = $1 AND ${activeMemberInOrgSql('$2::text', 'b.org_id')}`,
    [sheetId, userId],
  )
  return (rows[0] as { org_id: string } | undefined)?.org_id ?? null
}

/** A token stays with its creator's home even while the database permits corrections to that home. */
export function apiTokenCreatorInOrgSql(userColumn: string, orgExpression: string): string {
  return `${userColumn} IN (SELECT uo.user_id ${ACTIVE_ORG_MEMBERS} AND uo.org_id = ${orgExpression}
    AND u.role <> 'disabled'
    AND EXISTS (SELECT 1 FROM user_home_org h WHERE h.user_id = uo.user_id AND h.org_id = uo.org_id))`
}

/** Whether the organization is the person's home and they are an active member of it. */
export async function isAtHomeInOrg(query: OrgQuery, userId: string, orgId: string): Promise<boolean> {
  const { rows } = await query(
    `SELECT 1 FROM user_home_org h WHERE h.user_id = $1 AND h.org_id = $2 AND ${activeMemberInOrgSql('h.user_id', 'h.org_id')}`,
    [userId, orgId],
  )
  return rows.length > 0
}


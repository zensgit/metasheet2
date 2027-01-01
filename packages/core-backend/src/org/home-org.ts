/**
 * Home organization (ADR v5 B.1, MO-A3a): the read the membership writers use before they write, the command that
 * moves a user's home, and the `single_home` switch.
 *
 * The database decides every refusal (`mo.mo_uo_home`, `mo.mo_uho_guard`, `mo.mo_oir_home_guard`). A writer that
 * refuses one person turns the trigger's refusal into a stable code; directory sync, which must carry on, reads
 * first and skips them.
 */
import { transaction } from '../auth/user-access-transaction'
import { declareUsersForAccessGraphWrite, lockUsersForAccessGraphWrite } from '../directory/access-graph-mutex'
import { IsolationRuleChangedError, IsolationRuleMissingError, switchIsolationRule, type IsolationRulesQuery } from './isolation-rules'
import { isMultiOrgStrict } from './multi-org-mode'
import { namesRowOrgWithin } from './row-org'
import { notifyRealtimeInvalidation } from '../realtime-authz/invalidation-notify'

export const HOME_ORG_ELSEWHERE_CODE = 'HOME_ORG_ELSEWHERE'
export const HOME_ORG_ELSEWHERE_MESSAGE = 'The user belongs to another organization, or holds grants and has no home organization. Move their home organization or revoke the grants first.'

/** An active membership outside the user's home organization while `single_home` is enforced. */
export class HomeOrgElsewhereError extends Error {
  readonly code = HOME_ORG_ELSEWHERE_CODE
  constructor() {
    super(HOME_ORG_ELSEWHERE_MESSAGE)
    this.name = 'HomeOrgElsewhereError'
  }
}

/** A refused command: a stable code, a fixed sentence, the HTTP status. */
export class HomeOrgCommandError extends Error {
  constructor(readonly status: 404 | 409 | 422 | 503, readonly code: string, message: string) {
    super(message)
    this.name = 'HomeOrgCommandError'
  }
}

type Client = { query: IsolationRulesQuery }

/** The trigger's refusal of one membership write (`mo.mo_uo_home`), by constraint name. */
export function isHomeOrgRefusal(error: unknown): boolean {
  return (error as { constraint?: unknown } | null)?.constraint === 'uo_home_elsewhere'
}

/**
 * Runs one membership write; the database's home refusal becomes `HomeOrgElsewhereError`. No statement of its own.
 * The transaction is aborted by then, so the caller lets the error roll everything back.
 */
export async function refusingOutsideHome<T>(write: Promise<T>): Promise<T> {
  try {
    return await write
  } catch (error) {
    if (isHomeOrgRefusal(error)) throw new HomeOrgElsewhereError()
    throw error
  }
}

/**
 * Whether the person of `userSql` belongs elsewhere than the organization of `orgSql`, once the rule is enforced:
 * the one condition of the sync's skip and of the departure policy, so the two cannot drift apart. The home decides
 * when there is one; without one, an active membership elsewhere does, and so do grants held from an unknown
 * organization when this would be a first membership (the trigger's refusals). The last branch is the directory's
 * own: a pending account that only another organization's connection holds is left alone, although its home is not
 * decided until it is activated.
 *
 * `strict` does not wait for the rule. While the rule still watches, somebody who already is an active member of the
 * organization as well is left as they are, like everywhere else.
 */
function belongsElsewhereSql(userSql: string, orgSql: string, strict = false): string {
  // Every alias is this condition's own: `userSql` may name a column of the caller's query.
  const linked = (sameOrg: '=' | '<>') => `EXISTS (SELECT 1 FROM directory_account_links held_link
      JOIN directory_accounts held_account ON held_account.id = held_link.directory_account_id
      JOIN directory_integrations held_connection ON held_connection.id = held_account.integration_id
     WHERE held_link.local_user_id = ${userSql} AND held_link.link_status = 'linked' AND held_connection.org_id ${sameOrg} ${orgSql})`
  const member = (sameOrg: '=' | '<>') => `EXISTS (SELECT 1 FROM user_orgs held_member
     WHERE held_member.user_id = ${userSql} AND held_member.is_active AND held_member.org_id ${sameOrg} ${orgSql})`
  const enforced = `mo.mo_rule_mode('single_home') = 'enforcing'`
  return `(${strict ? `(${enforced} OR NOT ${member('=')})` : enforced}
    AND CASE WHEN EXISTS (SELECT 1 FROM user_home_org held_home WHERE held_home.user_id = ${userSql})
             THEN EXISTS (SELECT 1 FROM user_home_org held_home WHERE held_home.user_id = ${userSql} AND held_home.org_id <> ${orgSql})
             ELSE ${member('<>')}
               OR (NOT ${member('=')} AND mo.mo_user_brings_grants(${userSql}))
               OR (EXISTS (SELECT 1 FROM users held_user WHERE held_user.id = ${userSql} AND held_user.activation_status = 'pending_activation')
                   AND ${linked('<>')} AND NOT ${linked('=')})
        END)`
}

const ELSEWHERE_SQL = `SELECT true AS elsewhere WHERE ${belongsElsewhereSql('$1::text', '$2::text')}`
const STRICT_ELSEWHERE_SQL = `SELECT true AS elsewhere WHERE ${belongsElsewhereSql('$1::text', '$2::text', true)}`

/**
 * The same condition as a row predicate, for a writer that selects several people at once and must leave those of
 * other organizations alone.
 */
export function belongsElsewhereRowSql(userColumn: string, orgParam: string): string {
  return belongsElsewhereSql(userColumn, orgParam, isMultiOrgStrict())
}

/** Whether `single_home` is enforced, read in the caller's transaction. */
export async function isSingleHomeEnforced(client: Client): Promise<boolean> {
  const result = await client.query(`SELECT true AS enforced WHERE mo.mo_rule_mode('single_home') = 'enforcing'`)
  return result.rows[0]?.enforced === true
}

/**
 * True when the database would refuse an active membership of `orgId` for this user, in strict mode also while the
 * rule only watches: for the one writer that must skip the person and carry on (directory sync), and in strict mode for
 * every writer that makes an existing account a member. Run in the writing transaction.
 */
export async function isHomeOrgElsewhere(client: Client, membership: { userId: string; orgId: string }): Promise<boolean> {
  const result = await client.query(isMultiOrgStrict() ? STRICT_ELSEWHERE_SQL : ELSEWHERE_SQL, [membership.userId, membership.orgId])
  return result.rows[0]?.elsewhere === true
}

export interface HomeOrg {
  orgId: string
  setBy: string
  setAt: string
  revision: number
}

const HOME_COLUMNS = 'org_id, set_by, set_at, revision'

function toHomeOrg(row: Record<string, unknown> | undefined): HomeOrg | null {
  if (!row) return null
  return {
    orgId: String(row.org_id),
    setBy: String(row.set_by),
    setAt: row.set_at instanceof Date ? row.set_at.toISOString() : String(row.set_at),
    revision: Number(row.revision),
  }
}

export interface HomeOrgDetail {
  home: HomeOrg | null
  /** Directory sync members of this user that were skipped because the home is elsewhere. */
  skippedBySync: Array<{ integrationId: string; accountId: string; orgId: string; seenAt: string }>
}

export async function readHomeOrgDetail(userId: string): Promise<HomeOrgDetail> {
  return transaction(async (client) => {
    const user = await client.query(`SELECT 1 FROM users WHERE id = $1::text`, [userId])
    if (user.rows.length === 0) throw new HomeOrgCommandError(404, 'USER_NOT_FOUND', 'User not found')
    const home = await client.query(`SELECT ${HOME_COLUMNS} FROM user_home_org WHERE user_id = $1::text`, [userId])
    const skipped = await client.query(
      `SELECT integration_id, account_id, org_id, seen_at FROM directory_home_org_reviews
        WHERE user_id = $1::text ORDER BY integration_id, account_id`,
      [userId],
    )
    return {
      home: toHomeOrg(home.rows[0]),
      skippedBySync: skipped.rows.map((row) => ({
        integrationId: String(row.integration_id),
        accountId: String(row.account_id),
        orgId: String(row.org_id),
        seenAt: row.seen_at instanceof Date ? row.seen_at.toISOString() : String(row.seen_at),
      })),
    }
  })
}

const CONSTRAINT_REFUSALS: Readonly<Record<string, readonly [409 | 422 | 503, string, string]>> = Object.freeze({
  uho_active_membership: [409, 'HOME_ORG_ACTIVE_MEMBERSHIP', 'The user still has an active membership. Remove it first.'],
  oir_home_multi_needs_per_org: [409, 'SINGLE_HOME_MULTI_NEEDS_PER_ORG', 'Multi-organization membership needs per-organization grants first.'],
  uho_grants_remain: [409, 'HOME_ORG_GRANTS_REMAIN', 'The user still holds grants given in the old organization. Revoke them first.'],
  org_not_registered: [422, 'ORG_NOT_REGISTERED', 'The organization is not registered.'],
  user_home_org_org_fk: [422, 'ORG_NOT_REGISTERED', 'The organization is not registered.'],
  org_closed: [409, 'ORG_CLOSED', 'The organization is closed.'],
  oir_home_dual_member: [409, 'SINGLE_HOME_DUAL_MEMBER', 'A user is an active member of more than one organization.'],
  oir_home_mismatch: [409, 'SINGLE_HOME_MISMATCH', 'An active membership is outside the user\'s home organization.'],
  oir_isolation_depends: [409, 'SINGLE_HOME_ISOLATION_DEPENDS', 'Isolation is enforced and depends on this rule.'],
  oir_latched: [409, 'SINGLE_HOME_LATCHED', 'A second organization holds data; the rule cannot return to shadow.'],
  oir_one_way: [409, 'SINGLE_HOME_ONE_WAY', 'The rule cannot be moved back from this mode.'],
})

/** Database refusals become typed ones by constraint name only; anything else is rethrown as it is. */
export function asHomeOrgRefusal(error: unknown): unknown {
  if (error instanceof IsolationRuleChangedError) {
    return new HomeOrgCommandError(409, 'SINGLE_HOME_REVISION_CHANGED', 'The switch changed; reload before retrying.')
  }
  if (error instanceof IsolationRuleMissingError) {
    return new HomeOrgCommandError(503, 'SINGLE_HOME_RULE_MISSING', 'The single home switch is missing from the database; nothing was changed.')
  }
  const constraint = (error as { constraint?: unknown } | null)?.constraint
  const known = typeof constraint === 'string' && Object.hasOwn(CONSTRAINT_REFUSALS, constraint) ? CONSTRAINT_REFUSALS[constraint] : null
  return known ? new HomeOrgCommandError(known[0], known[1], known[2]) : error
}

/**
 * Sets the home organization of one user. The user's authorization version row and user row are locked first, so a
 * grant written at the same time waits and the database's "nothing granted" check reads it.
 */
export async function setHomeOrg(change: {
  userId: string
  orgId: string
  actorId: string
  expectedRevision?: number
}): Promise<{ home: HomeOrg; changed: boolean; previousOrgId: string | null }> {
  try {
    return await transaction(async (client) => {
      await declareUsersForAccessGraphWrite(client, [change.userId])
      const locked = await lockUsersForAccessGraphWrite(client, [change.userId])
      if (!locked.has(change.userId)) throw new HomeOrgCommandError(404, 'USER_NOT_FOUND', 'User not found')
      const current = toHomeOrg((await client.query(
        `SELECT ${HOME_COLUMNS} FROM user_home_org WHERE user_id = $1::text FOR UPDATE`, [change.userId],
      )).rows[0])
      if (change.expectedRevision !== undefined && change.expectedRevision !== (current?.revision ?? 0)) {
        throw new HomeOrgCommandError(409, 'HOME_ORG_REVISION_CHANGED', 'The home organization changed; reload before retrying.')
      }
      if (current?.orgId === change.orgId) return { home: current, changed: false, previousOrgId: current.orgId }
      const written = current
        ? await client.query(
          `UPDATE user_home_org SET org_id = $2::text, set_by = $3::text WHERE user_id = $1::text RETURNING ${HOME_COLUMNS}`,
          [change.userId, change.orgId, change.actorId],
        )
        : await client.query(
          `INSERT INTO user_home_org (user_id, org_id, set_by) VALUES ($1::text, $2::text, $3::text) RETURNING ${HOME_COLUMNS}`,
          [change.userId, change.orgId, change.actorId],
        )
      // An invitation is a way into the organization that sent it. The user row, locked above, is also what an acceptance
      // takes first, so an invitation is accepted before the move or not at all. The new organization sends its own.
      if (current && isMultiOrgStrict()) {
        await client.query(
          `UPDATE user_invites SET status = 'revoked', updated_at = NOW() WHERE user_id = $1::text AND status = 'pending'`, [change.userId],
        )
      }
      // Those of any other organization end here for good, whether pending or revoked before: they are marked, and the
      // scan reads a marked row as history. One that was only revoked carries no mark and can be sent again.
      if (await namesRowOrgWithin((text, params) => client.query(text, params), 'user_invites')) {
        await client.query(
          `UPDATE user_invites SET status = 'revoked', ended_by_move_at = NOW(), updated_at = NOW()
            WHERE user_id = $1::text AND org_id <> $2::text AND status <> 'accepted' AND ended_by_move_at IS NULL`,
          [change.userId, change.orgId],
        )
      }
      await notifyRealtimeInvalidation(client, { kind: 'user', userId: change.userId })
      return { home: toHomeOrg(written.rows[0])!, changed: true, previousOrgId: current?.orgId ?? null }
    })
  } catch (error) {
    throw asHomeOrgRefusal(error)
  }
}

/** `POST /api/admin/orgs/rules/single-home`: the database guard checks dual members and mismatches. */
export async function setSingleHomeEnforcement(change: {
  mode: 'shadow' | 'enforcing'
  actorId: string
  expectedRevision?: number
}): Promise<{ mode: string; revision: number; changed: boolean }> {
  try {
    return await transaction(async (client) => {
      const result = await switchIsolationRule(client, {
        rule: 'single_home', mode: change.mode, actor: change.actorId, expectedRevision: change.expectedRevision,
      })
      // Which sessions still stand changes with the rule: connected clients are told to check again.
      if (result.changed) await notifyRealtimeInvalidation(client, { kind: 'global' })
      return { mode: result.state.mode, revision: result.state.revision, changed: result.changed }
    })
  } catch (error) {
    throw asHomeOrgRefusal(error)
  }
}

export const MULTI_ORG_DISABLED_FOR_HOME_MESSAGE = 'Multi-organization commands are not enabled.'

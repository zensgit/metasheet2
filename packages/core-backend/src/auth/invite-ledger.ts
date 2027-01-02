import { query } from '../db/pg'
import { namesRowOrgWithin, sessionRowOrg, writeNamingRowOrg } from '../org/row-org'
import { isDatabaseSchemaError } from '../utils/database-errors'

export type InviteLedgerStatus = 'pending' | 'accepted' | 'revoked' | 'expired'
export type InviteLedgerProductMode = 'platform' | 'attendance' | 'plm-workbench'

export interface InviteLedgerEntry {
  id: string
  userId: string
  email: string
  presetId: string | null
  productMode: InviteLedgerProductMode
  roleId: string | null
  invitedBy: string | null
  inviteToken: string
  status: InviteLedgerStatus
  acceptedAt: string | null
  consumedBy: string | null
  lastSentAt: string
  createdAt: string
  updatedAt: string
}

type InviteLedgerRow = {
  id: string
  user_id: string
  email: string
  preset_id: string | null
  product_mode: InviteLedgerProductMode
  role_id: string | null
  invited_by: string | null
  invite_token: string
  status: InviteLedgerStatus
  accepted_at: string | Date | null
  consumed_by: string | null
  last_sent_at: string | Date
  created_at: string | Date
  updated_at: string | Date
}

function normalizeTimestamp(value: string | Date | null): string | null {
  if (!value) return null
  return new Date(value).toISOString()
}

/**
 * SQL condition: the organization does not contradict where the account belongs. That is its home organization, or its
 * active memberships where it has no home recorded; an account that belongs nowhere yet contradicts none. Both
 * arguments are fixed expressions written at the call site; an empty organization never passes.
 */
export function accountOfOrgSql(userId: string, orgId: string): string {
  return `(
    ${orgId} IS NOT NULL AND (
      EXISTS (SELECT 1 FROM user_home_org h WHERE h.user_id = ${userId} AND h.org_id = ${orgId})
      OR (NOT EXISTS (SELECT 1 FROM user_home_org h WHERE h.user_id = ${userId})
        AND (EXISTS (SELECT 1 FROM user_orgs m WHERE m.user_id = ${userId} AND m.org_id = ${orgId} AND m.is_active)
          OR NOT EXISTS (SELECT 1 FROM user_orgs m WHERE m.user_id = ${userId} AND m.is_active))))
  )`
}

/**
 * Strict mode: an invitation is a way into the organization that sent it, and usable only while its account is of that
 * one. The preview and the acceptance read the same condition.
 */
async function usableInviteSql(run: InviteLedgerRun): Promise<string> {
  const named = await namesRowOrgWithin(run, 'user_invites')
  return named ? ` AND ${accountOfOrgSql('user_invites.user_id', 'user_invites.org_id')}` : ''
}

type InviteLedgerRun = (sql: string, params?: unknown[]) => Promise<{ rows?: unknown[] }>

function mapInviteLedgerRow(row: InviteLedgerRow): InviteLedgerEntry {
  return {
    id: row.id,
    userId: row.user_id,
    email: row.email,
    presetId: row.preset_id,
    productMode: row.product_mode,
    roleId: row.role_id,
    invitedBy: row.invited_by,
    inviteToken: row.invite_token,
    status: row.status,
    acceptedAt: normalizeTimestamp(row.accepted_at),
    consumedBy: row.consumed_by,
    lastSentAt: normalizeTimestamp(row.last_sent_at) || new Date(0).toISOString(),
    createdAt: normalizeTimestamp(row.created_at) || new Date(0).toISOString(),
    updatedAt: normalizeTimestamp(row.updated_at) || new Date(0).toISOString(),
  }
}

/**
 * Strict mode on a schema that names the organization of an invitation and cannot say that one has ended. What would end
 * one or send one again is refused; the condition on the organization is never dropped to get around the missing column.
 */
export class InviteLedgerIncomplete extends Error {
  readonly code = 'INVITE_LEDGER_UNAVAILABLE'
  constructor() {
    super('Invite ledger is not available until migrations are applied')
    this.name = 'InviteLedgerIncomplete'
  }
}

/** Whether invitations can be marked as ended here: strict mode, on a schema that has the organization and the mark. */
export async function namesInviteEndWithin(run: InviteLedgerRun): Promise<boolean> {
  if (!await namesRowOrgWithin(run, 'user_invites')) return false
  const found = await run(
    `SELECT 1 FROM pg_attribute WHERE attrelid = to_regclass('user_invites') AND attname = 'ended_by_move_at' AND NOT attisdropped`,
  )
  if (!found.rows?.length) throw new InviteLedgerIncomplete()
  return true
}

/**
 * Strict mode: the invitations of every organization but the account's home end for good, whether pending or taken back
 * before. They are marked, and the scan reads a marked row as history; one that was only revoked carries no mark and can
 * be sent again. Called inside the transaction that names the home, with the user row locked. With `firstMembership`
 * only where this very transaction made the home, which the database does at a first membership.
 */
export async function endInvitesAwayFromHome(
  run: InviteLedgerRun, userId: string, options: { firstMembership?: boolean } = {},
): Promise<void> {
  if (!await namesInviteEndWithin(run)) return
  await run(
    `UPDATE user_invites SET status = 'revoked', ended_by_move_at = NOW(), updated_at = NOW()
      WHERE user_id = $1::text AND status <> 'accepted' AND ended_by_move_at IS NULL
        AND org_id <> (SELECT h.org_id FROM user_home_org h WHERE h.user_id = $1::text${options.firstMembership
    ? ` AND h.set_by = 'system:first-membership' AND h.set_at = transaction_timestamp()`
    : ''})`,
    [userId],
  )
}

export async function recordInvite(options: {
  userId: string
  email: string
  presetId?: string | null
  productMode: InviteLedgerProductMode
  roleId?: string | null
  invitedBy?: string | null
  inviteToken: string
  /**
   * The organization that sends the invitation, where the caller knows it apart from the session. Named in strict mode
   * only; without it the session's is taken, and without a session the account's home organization. Where the account
   * is not of that organization the row names none.
   */
  orgId?: string | null
  /** To write inside an open transaction: the row is then written or rolled back with it, and errors are the caller's. */
  client?: InviteLedgerQueryClient
}): Promise<InviteLedgerEntry | null> {
  const run = (sql: string, params?: unknown[]): Promise<{ rows: InviteLedgerRow[] }> => options.client
    ? options.client.query<InviteLedgerRow>(sql, params)
    : query<InviteLedgerRow>(sql, params)
  const write = async (named: boolean) => run(
      `INSERT INTO user_invites (
         user_id, email, preset_id, product_mode, role_id, invited_by, invite_token, status, accepted_at, consumed_by, last_sent_at, created_at, updated_at${named ? ', org_id' : ''}
       )
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', NULL, NULL, NOW(), NOW(), NOW()${named ? `, (SELECT o.org_id
         FROM orgs o WHERE o.org_id = COALESCE($8::text, (SELECT h.org_id FROM user_home_org h WHERE h.user_id = $9::text))
          AND ${accountOfOrgSql('$9::text', 'o.org_id')})` : ''})
       RETURNING id, user_id, email, preset_id, product_mode, role_id, invited_by, invite_token, status, accepted_at, consumed_by, last_sent_at, created_at, updated_at`,
      [
        options.userId,
        options.email,
        options.presetId || null,
        options.productMode,
        options.roleId || null,
        options.invitedBy || null,
        options.inviteToken,
        ...(named ? [options.orgId || sessionRowOrg(), options.userId] : []),
      ],
    )
  try {
    // Inside a transaction a failed statement ends it, so the column is looked for first.
    const result = options.client
      ? await write(await namesRowOrgWithin(run, 'user_invites'))
      : await writeNamingRowOrg(write)

    const row = result.rows[0]
    return row ? mapInviteLedgerRow(row) : null
  } catch (error) {
    if (!options.client && isDatabaseSchemaError(error)) return null
    throw error
  }
}

export const INVITE_NOT_PENDING = 'INVITE_NOT_PENDING'

/**
 * Whether the ledger holds this exact token on a pending row. An invite token is usable only while
 * that is true: a revoked row, an accepted row, or a row whose token has been replaced by a later one
 * all answer false, and so does a ledger that cannot be read because its schema is missing.
 */
export async function isInviteTokenPending(inviteToken: string): Promise<boolean> {
  try {
    const usable = await usableInviteSql((text, params) => query(text, params))
    const result = await query<{ pending: boolean }>(
      `SELECT TRUE AS pending
       FROM user_invites
       WHERE invite_token = $1
         AND status = 'pending'${usable}
       LIMIT 1`,
      [inviteToken],
    )
    return result.rows.length > 0
  } catch (error) {
    if (isDatabaseSchemaError(error)) return false
    throw error
  }
}

export const INVITE_ACCOUNT_ALREADY_ONBOARDED = 'INVITE_ACCOUNT_ALREADY_ONBOARDED'
export const INVITE_RESEND_CONFLICT = 'INVITE_RESEND_CONFLICT'
/** Strict mode: the account left the organization of the invitation. It stays as history; a new one can be sent. */
export const INVITE_ENDED_BY_MOVE = 'INVITE_ENDED_BY_MOVE'

/**
 * SQL condition: the account an invite row belongs to has completed its first sign-in. That is so
 * once the account has a recorded sign-in, or once any invite for it has been accepted. An account
 * in that state is not sent another invite.
 *
 * `inviteRow` is the name the enclosing statement gives the `user_invites` row (a fixed identifier
 * written at the call site, never request data). The read and the write of a resend both use this one
 * condition.
 */
export function inviteAccountOnboardedSql(inviteRow: 'inv' | 'user_invites'): string {
  return accountOnboardedSql(`${inviteRow}.user_id`)
}

/** The same for an account named by a fixed expression written at the call site. */
export function accountOnboardedSql(userId: string): string {
  return `(
    EXISTS (
      SELECT 1 FROM users onboarded_user
      WHERE onboarded_user.id = ${userId}
        AND onboarded_user.last_login_at IS NOT NULL
    )
    OR EXISTS (
      SELECT 1 FROM user_invites accepted_invite
      WHERE accepted_invite.user_id = ${userId}
        AND accepted_invite.status = 'accepted'
    )
  )`
}

type InviteLedgerQueryClient = {
  query: <T extends InviteLedgerRow = InviteLedgerRow>(
    sql: string,
    params?: unknown[],
  ) => Promise<{ rows: T[] }>
}

/**
 * Mark invite accepted. Pass `client` to run inside an open transaction
 * (e.g. invite/accept user UPDATE + ledger consume must commit together).
 */
export async function markInviteAccepted(inviteToken: string, options: {
  consumedBy: string
  client?: InviteLedgerQueryClient
}): Promise<InviteLedgerEntry | null> {
  try {
    const run = options.client
      ? options.client.query.bind(options.client)
      : query
    const usable = await usableInviteSql((text, params) => run(text, params))
    const result = await run(
      `UPDATE user_invites
       SET status = 'accepted',
           accepted_at = NOW(),
           consumed_by = $2,
           updated_at = NOW()
       WHERE invite_token = $1
         AND status = 'pending'${usable}
       RETURNING id, user_id, email, preset_id, product_mode, role_id, invited_by, invite_token, status, accepted_at, consumed_by, last_sent_at, created_at, updated_at`,
      [inviteToken, options.consumedBy],
    )
    const row = result.rows[0] as InviteLedgerRow | undefined
    return row ? mapInviteLedgerRow(row) : null
  } catch (error) {
    if (isDatabaseSchemaError(error)) return null
    throw error
  }
}

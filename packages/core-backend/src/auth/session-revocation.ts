import { Logger } from '../core/logger'
import { transaction, USER_ACCESS_OUTCOME_UNKNOWN_CODE, USER_ACCESS_OUTCOME_UNKNOWN_MESSAGE, UserAccessOutcomeUnknownError } from './user-access-transaction'
import { query } from '../db/pg'
import { assertOwnAccounts, GrantTargetOutsideOrgError } from '../org/grant-target'
import { isDatabaseSchemaError } from '../utils/database-errors'
import { declareUserAccess } from './user-access-lock'

/**
 * The watermark commits on its own, after the change it belongs to. When it is not written the
 * change stays in effect and the caller reports this code: the item is not a success, it may be
 * submitted again as it is, and the answer lists what already took effect.
 */
export const SESSION_REVOCATION_FAILED_CODE = 'SESSION_REVOCATION_FAILED'
export const SESSION_REVOCATION_FAILED_HTTP_STATUS = 409
export const SESSION_REVOCATION_FAILED_MESSAGE = 'The change took effect, but existing sessions were not revoked; retry this change.'
export const SESSION_REVOCATION_FAILED_ITEM_MESSAGE = '变更已生效，但已有会话未撤销，请重试'

/** The fields of an item answer whose change committed but whose watermark did not confirm. */
export function sessionRevocationFailedItem(applied: Record<string, boolean>, outcomeUnknown?: boolean) {
  if (outcomeUnknown) {
    return { ok: false as const, code: USER_ACCESS_OUTCOME_UNKNOWN_CODE, message: USER_ACCESS_OUTCOME_UNKNOWN_MESSAGE, retryable: false as const, applied }
  }
  return { ok: false as const, code: SESSION_REVOCATION_FAILED_CODE, message: SESSION_REVOCATION_FAILED_ITEM_MESSAGE, retryable: true as const, applied }
}

export function sessionRevocationFailureMeta(outcomeUnknown?: boolean) {
  return outcomeUnknown ? { sessionRevocationOutcomeUnknown: true } : { sessionRevocationFailed: true }
}

const revocationLogger = new Logger('SessionRevocation')
const SAFE_ERROR_TOKEN = /^[A-Za-z0-9_$]{1,64}$/

/** Class and database code only: the failure is reported without any value of the request. */
function reportWatermarkNotWritten(error: unknown): void {
  try {
    const name = error && typeof error === 'object' ? (error as { constructor?: { name?: unknown } }).constructor?.name : typeof error
    const code = error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined
    const errorClass = typeof name === 'string' && SAFE_ERROR_TOKEN.test(name) ? name : 'unknown'
    revocationLogger.error(`session watermark not written errorClass=${errorClass}${typeof code === 'string' && SAFE_ERROR_TOKEN.test(code) ? ` code=${code}` : ''}`)
  } catch {
    // Reporting must not replace the failure.
  }
}

export interface SessionRevocationSnapshot {
  revokedAfter: string
  updatedAt: string
  updatedBy: string | null
  reason: string | null
}

type SessionRevocationRow = {
  revoked_after: string | Date
  updated_at: string | Date
  updated_by: string | null
  reason: string | null
}

// A later transaction can update the revocation row while preserving a newer cutoff.
export type RevocationWatermark = Readonly<{ timestampUs: string; rowVersion: string }>

export async function getSessionRevocationSnapshot(userId: string): Promise<SessionRevocationSnapshot | null> {
  try {
    const result = await query<SessionRevocationRow>(
      `SELECT revoked_after, updated_at, updated_by, reason
       FROM user_session_revocations
       WHERE user_id = $1`,
      [userId],
    )
    const row = result.rows[0]
    if (!row) return null

    return {
      revokedAfter: new Date(row.revoked_after).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
      updatedBy: row.updated_by,
      reason: row.reason,
    }
  } catch (error) {
    if (isDatabaseSchemaError(error)) {
      return null
    }
    throw error
  }
}

const WRITE_WATERMARK = `INSERT INTO user_session_revocations (user_id, revoked_after, updated_at, updated_by, reason)
         VALUES ($1, clock_timestamp(), NOW(), $2, $3)
         ON CONFLICT (user_id) DO UPDATE
         SET revoked_after = GREATEST(user_session_revocations.revoked_after, EXCLUDED.revoked_after),
             updated_at = EXCLUDED.updated_at,
             updated_by = EXCLUDED.updated_by,
             reason = EXCLUDED.reason
         RETURNING revoked_after, updated_at, updated_by, reason,
                   floor(extract(epoch FROM revoked_after) * 1000000)::text AS watermark_us, xmin::text AS row_version`

function snapshotOf(row: SessionRevocationRow): SessionRevocationSnapshot {
  return {
    revokedAfter: new Date(row.revoked_after).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    updatedBy: row.updated_by,
    reason: row.reason,
  }
}

type WatermarkClient = { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> }
type WatermarkWriter = { updatedBy: string; reason: string }

async function writeWatermarkRow(client: WatermarkClient, userId: string, options: WatermarkWriter) {
  const result = await client.query(WRITE_WATERMARK, [userId, options.updatedBy, options.reason])
  const row = result.rows[0] as (SessionRevocationRow & { watermark_us: string; row_version: string }) | undefined
  if (!row) throw new Error('session watermark write returned no row')
  return row
}

/**
 * The watermark of a password set by its owner, written on the transaction of that change. The caller
 * has declared the user exclusive on this transaction and still holds the key: the watermark is the
 * clock read now, and it commits or rolls back with the change. The session of the owner is then issued
 * against the returned watermark (passwordChangeSessionIssuedAt). Never call revokeUserSessions inside
 * a transaction that holds the key of the same user: it would wait for that key on a second connection.
 */
export async function writePasswordChangeWatermarkOnTransaction(
  client: WatermarkClient, userId: string, options: WatermarkWriter,
): Promise<RevocationWatermark> {
  const row = await writeWatermarkRow(client, userId, options)
  return { timestampUs: row.watermark_us, rowVersion: row.row_version }
}

export async function revokeUserSessions(
  userId: string,
  options: {
    updatedBy: string
    reason: string
    /** Epoch milliseconds by which the request this write belongs to should have committed. */
    deadlineAt?: number
    /**
     * Strict mode, for a request that ends the sessions and changes nothing else: the organization it acts in. An
     * account it does not look after once the key is held is refused (GrantTargetOutsideOrgError) and nothing is
     * written. A watermark that belongs to a committed change names none: it is written wherever the account went since.
     */
    actingOrgId?: string
  },
): Promise<SessionRevocationSnapshot> {
  try {
    // Its own transaction: the user is declared first and the key is held until the watermark commits.
    // The watermark is the clock read after the key is held, not the transaction start: a token
    // issued while this writer waited for the key is older than the watermark and is covered by it.
    const row = await transaction(async (client) => {
      await declareUserAccess(client, { exclusive: [userId] }, { deadlineAt: options.deadlineAt })
      if (options.actingOrgId !== undefined) await assertOwnAccounts(client.query, options.actingOrgId, [userId])
      return writeWatermarkRow(client, userId, options)
    })
    return snapshotOf(row)
  } catch (error) {
    // Every failure is a failure, a missing table included: nothing here answers as if there were
    // simply no watermark to report. The caller decides how the item is answered.
    if (!(error instanceof UserAccessOutcomeUnknownError || error instanceof GrantTargetOutsideOrgError)) reportWatermarkNotWritten(error)
    throw error
  }
}

// JWT iat has whole-second precision. Reserve the first second strictly after
// this change's watermark without holding a connection while the clock advances.
export async function passwordChangeSessionIssuedAt(userId: string, watermark: RevocationWatermark): Promise<number | null> {
  const result = await query<{ issued_at: string; wait_ms: string }>(
    `SELECT (floor(extract(epoch FROM revoked_after))::bigint + 1) AS issued_at,
            ceil(extract(epoch FROM (date_trunc('second', revoked_after) + interval '1 second'
                                      - statement_timestamp())) * 1000)::bigint AS wait_ms
     FROM user_session_revocations
     WHERE user_id = $1 AND floor(extract(epoch FROM revoked_after) * 1000000)::text = $2 AND xmin::text = $3`,
    [userId, watermark.timestampUs, watermark.rowVersion],
  )
  const issuedAt = Number(result.rows[0]?.issued_at)
  const waitMs = Number(result.rows[0]?.wait_ms)
  if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0 || !Number.isSafeInteger(waitMs) || waitMs > 1000) return null
  if (waitMs > 0) await new Promise<void>(resolve => setTimeout(resolve, waitMs + 1))
  return issuedAt
}

/**
 * The outcome of the watermark write of a change that is already committed. A failure is handed back
 * as a value: it is neither swallowed nor thrown past the place that knows what took effect. Only the refusal
 * of an account of another organization is thrown: nothing took effect, and the route answers it.
 */
export async function sessionWatermarkOutcome(
  write: () => Promise<SessionRevocationSnapshot>,
): Promise<{ written: true; revocation: SessionRevocationSnapshot; outcomeUnknown?: never } | { written: false; outcomeUnknown?: true }> {
  try {
    return { written: true, revocation: await write() }
  } catch (error) {
    if (error instanceof GrantTargetOutsideOrgError) throw error
    if (error instanceof UserAccessOutcomeUnknownError) return { written: false, outcomeUnknown: true }
    return { written: false }
  }
}

export async function isUserSessionRevoked(userId: string, tokenIssuedAt?: number): Promise<boolean> {
  if (typeof tokenIssuedAt !== 'number' || !Number.isFinite(tokenIssuedAt * 1000)) {
    // The Unix epoch is a coordination placeholder, not a revocation. An undated legacy
    // token needs a successful read proving that the user has no effective watermark.
    const result = await query<{ revoked: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM user_session_revocations WHERE user_id = $1
           AND revoked_after <> TIMESTAMPTZ '1970-01-01 00:00:00+00'
       ) AS revoked`,
      [userId],
    )
    return result.rows[0]?.revoked !== false
  }

  const snapshot = await getSessionRevocationSnapshot(userId)
  if (!snapshot) return false

  const revokedAtMs = new Date(snapshot.revokedAfter).getTime()
  return tokenIssuedAt * 1000 <= revokedAtMs
}

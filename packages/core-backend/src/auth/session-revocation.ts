import { query } from '../db/pg'
import { isDatabaseSchemaError } from '../utils/database-errors'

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

export async function revokeUserSessions(
  userId: string,
  options: {
    updatedBy: string
    reason: string
  },
): Promise<(SessionRevocationSnapshot & { watermark: RevocationWatermark }) | null> {
  try {
    const result = await query<SessionRevocationRow & { watermark_us: string; row_version: string }>(
      `INSERT INTO user_session_revocations (user_id, revoked_after, updated_at, updated_by, reason)
       VALUES ($1, NOW(), NOW(), $2, $3)
       ON CONFLICT (user_id) DO UPDATE
       SET revoked_after = GREATEST(user_session_revocations.revoked_after, EXCLUDED.revoked_after),
           updated_at = EXCLUDED.updated_at,
           updated_by = EXCLUDED.updated_by,
           reason = EXCLUDED.reason
       RETURNING revoked_after, updated_at, updated_by, reason,
                 floor(extract(epoch FROM revoked_after) * 1000000)::text AS watermark_us,
                 xmin::text AS row_version`,
      [userId, options.updatedBy, options.reason],
    )
    const row = result.rows[0]
    if (!row) return null

    return {
      watermark: { timestampUs: row.watermark_us, rowVersion: row.row_version },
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

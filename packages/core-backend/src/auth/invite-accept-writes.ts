/**
 * Invite accept durable writes (T1 / PR #4559).
 *
 * Ledger-first conditional consume + user password write in ONE transaction:
 * - markInviteAccepted requires status='pending' and RETURNING non-empty
 * - user UPDATE requires activation_status='activated' and RETURNING non-empty
 * - either zero-row aborts and rolls back the other
 * - the session watermark of the user is written in the same transaction
 *
 * Extracted so real-DB concurrency/rollback goldens exercise the same path as /invite/accept.
 */

import { transaction } from './user-access-transaction'
import { translateRecoveryConflict } from '../db/recovery-conflict'
import {
  declareUsersForAccessGraphWrite,
  lockUsersForAccessGraphWrite,
  supersedeDeprovisionEvidenceForAccessGraphWrite,
} from '../directory/access-graph-mutex'
import { requestWriteDeadlineAt } from './user-access-deadline'
import { markInviteAccepted } from './invite-ledger'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { type RevocationWatermark, writePasswordChangeWatermarkOnTransaction } from './session-revocation'

export const INVITE_LEDGER_CONSUME_FAILED = 'INVITE_LEDGER_CONSUME_FAILED'
export const INVITE_TARGET_UPDATE_MISMATCH = 'INVITE_TARGET_UPDATE_MISMATCH'

export type InviteAcceptWriteInput = {
  inviteToken: string
  userId: string
  email: string
  passwordHash: string
  /** Empty string leaves name unchanged. */
  requestedName: string
}

export function inviteAcceptWriteErrorCode(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code
}

/**
 * Consume pending invite ledger row, then set password on the activated user.
 * Returns the watermark written with the password: the first session is issued against it.
 * Throws with code INVITE_LEDGER_CONSUME_FAILED or INVITE_TARGET_UPDATE_MISMATCH.
 */
export async function applyInviteAcceptanceWrites(input: InviteAcceptWriteInput): Promise<RevocationWatermark> {
  // O2-S2: `users` is a recovery-authority table — a write under a held recovery lease
  // fails with the marker 40001. Surface it as the named retryable RecoveryConflictError;
  // every other error rethrows unchanged (INVITE_* codes keep their exact semantics).
  const deadlineAt = requestWriteDeadlineAt()
  return await translateRecoveryConflict(() => transaction(async (client) => {
    // The budget counts from the arrival of the request: the password hash is inside it.
    await declareUsersForAccessGraphWrite(client, [input.userId], { deadlineAt })
    const locked = await lockUsersForAccessGraphWrite(client, [input.userId])
    const lockedUser = locked.get(input.userId)
    // Strict mode: an account that went to the recycle bin after the invitation was sent accepts nothing.
    if (!lockedUser || (isMultiOrgStrict() && (lockedUser.deletedAt || lockedUser.purgedAt))) {
      throw Object.assign(new Error('Invite target could not be updated'), {
        code: INVITE_TARGET_UPDATE_MISMATCH,
      })
    }

    const ledger = await markInviteAccepted(input.inviteToken, {
      consumedBy: input.userId,
      client,
    })
    if (!ledger) {
      throw Object.assign(new Error('Invite ledger could not be consumed'), {
        code: INVITE_LEDGER_CONSUME_FAILED,
      })
    }

    const updated = await client.query(
      `UPDATE users
       SET password_hash = $1,
           must_change_password = FALSE,
           local_password_set = TRUE,
           is_active = true,
           name = COALESCE(NULLIF($2, ''), name),
           updated_at = NOW()
       WHERE id = $3 AND email = $4
         AND activation_status = 'activated'
       RETURNING id`,
      [input.passwordHash, input.requestedName, input.userId, input.email],
    )
    if (!updated.rows[0]) {
      throw Object.assign(new Error('Invite target could not be updated'), {
        code: INVITE_TARGET_UPDATE_MISMATCH,
      })
    }

    if (!lockedUser.isActive) {
      await supersedeDeprovisionEvidenceForAccessGraphWrite(client, {
        userIds: [input.userId],
        actorId: input.userId,
        reason: 'superseded by invite acceptance activation',
      })
    }

    // The watermark commits with the acceptance: sessions opened before it end when the password
    // is set, and an acceptance whose watermark cannot be written is not accepted at all.
    return writePasswordChangeWatermarkOnTransaction(client, input.userId, { updatedBy: input.userId, reason: 'invite-accepted' })
  }))
}

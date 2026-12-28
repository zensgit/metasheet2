import { isElearningOnboardingEnabled } from '../elearning/onboarding-flag'
import type { ElearningNotificationDeliveryDb, ElearningNotificationDeliveryQueryable } from './elearning-notification-delivery'
import { normalizeElearningNotificationTimestamp } from './elearning-notification-delivery'
import { checkElearningAssignmentReminderEligibility } from './elearning-assignment-reminder'
import {
  elearningNotificationRole,
  prepareElearningDingTalkNotification,
  type ElearningNotificationKind,
} from './elearning-notification-dingtalk'
import { checkElearningEventNotificationEligibility, ElearningNotificationSuspendedError } from './elearning-notification-events'

export interface ElearningNotificationDispatchInput {
  orgId: string
  deliveryId: string
  workerId: string
  claimAttempt: number
  idempotencyKey: string
  assignmentMemberId: string | null
  recipientUserId: string
  kind: ElearningNotificationKind
  payload: Record<string, unknown>
}

export type ElearningNotificationDispatchResult =
  | { outcome: 'sent' }
  | { outcome: 'failed' | 'retryable' | 'outcome_unknown'; code: string }

const CURRENT_LEASE = `org_id = $1 AND id = $2::uuid AND status = 'sending'
  AND claim_worker_id = $3 AND attempt_count = $4::int AND claim_expires_at > clock_timestamp()`

/** External delivery is a separate opt-in, never implied by installing the app. */
export function isElearningNotificationDispatchEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.ELEARNING_ENABLED === 'true'
    && env.ELEARNING_CONTENT_ENABLED === 'true'
    && env.ELEARNING_NOTIFICATIONS_ENABLED === 'true'
}

/**
 * Commit an irreversible effect fence BEFORE network IO. A reclaimed worker
 * cannot resend a claimed effect, even after process death. Uncertain delivery
 * deliberately needs reconciliation; a SQL lease cannot promise exactly-once
 * delivery from an external provider without an idempotency API.
 */
export async function dispatchElearningNotification(
  db: ElearningNotificationDeliveryDb,
  input: ElearningNotificationDispatchInput,
  options: {
    env?: NodeJS.ProcessEnv
    prepare?: typeof prepareElearningDingTalkNotification
    eligible?: (db: ElearningNotificationDeliveryQueryable, input: ElearningNotificationDispatchInput) => Promise<boolean>
  } = {},
): Promise<ElearningNotificationDispatchResult> {
  const env = options.env ?? process.env
  const role = elearningNotificationRole(input?.kind)
  const onboarding = !!role && input.kind.startsWith('onboarding_')
  let sendDeadline = Infinity
  const enabled = () => isElearningNotificationDispatchEnabled(env)
    && performance.now() < sendDeadline
    && (!onboarding || isElearningOnboardingEnabled(env))
    && (input?.kind !== 'assignment_reminder' || env.ELEARNING_ASSIGNMENT_ENABLED === 'true')
    && (input?.kind !== 'result_published' || env.ELEARNING_ASSESSMENT_ENABLED === 'true')
    && (input?.kind !== 'training_available' || (input.assignmentMemberId !== null
      ? env.ELEARNING_ASSIGNMENT_ENABLED === 'true'
      : env.ELEARNING_ENROLLMENT_ENABLED === 'true'))
  if (!enabled()) return { outcome: 'retryable', code: 'NOTIFICATION_DISABLED' }
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  if (!input || !uuid.test(input.deliveryId)
    || typeof input.workerId !== 'string' || !input.workerId || input.workerId !== input.workerId.trim()
    || !Number.isSafeInteger(input.claimAttempt) || input.claimAttempt < 1 || input.claimAttempt > 2_147_483_647
    || (input.assignmentMemberId !== null && !uuid.test(input.assignmentMemberId))
    || input.idempotencyKey !== `delivery:${input.deliveryId}`
    || !role
    || (input.kind === 'assignment_reminder' && input.assignmentMemberId === null)
    || (onboarding && (role === 'owner') !== (input.assignmentMemberId === null))
    || (input.kind !== 'assignment_reminder' && (!input.payload || typeof input.payload !== 'object'
      || Array.isArray(input.payload) || Object.keys(input.payload).length !== 0))
    || typeof input.orgId !== 'string' || !input.orgId || input.orgId !== input.orgId.trim()
    || typeof input.recipientUserId !== 'string' || !input.recipientUserId || input.recipientUserId !== input.recipientUserId.trim()) {
    return { outcome: 'failed', code: 'NOTIFICATION_INPUT_INVALID' }
  }
  const lease = [input.orgId, input.deliveryId, input.workerId, input.claimAttempt]
  let effectStarted = false
  let since: string
  try {
    since = normalizeElearningNotificationTimestamp(env.ELEARNING_NOTIFICATIONS_SINCE)
  } catch {
    return { outcome: 'retryable', code: 'NOTIFICATION_CUTOFF_REQUIRED' }
  }
  try {
    const loaded = await db.query(`/* elearning-notification-dispatch:load */
      SELECT dispatch_state, status, due_at FROM elearning_notification_deliveries
       WHERE org_id = $1 AND id = $2::uuid AND assignment_member_id IS NOT DISTINCT FROM $5::uuid
         AND recipient_user_id = $6 AND kind = $7 AND channel = 'platform'
         AND recipient_role = $8 AND (kind = 'assignment_reminder' OR payload = '{}'::jsonb)
         AND (dispatch_state <> 'idle' OR (${CURRENT_LEASE}))`,
    [...lease, input.assignmentMemberId, input.recipientUserId, input.kind, role])
    const row = loaded.rows[0]
    if (!row) return { outcome: 'failed', code: 'NOTIFICATION_NOT_FOUND' }
    if (row.dispatch_state === 'sent') return { outcome: 'sent' }
    if (row.dispatch_state === 'claimed') return { outcome: 'outcome_unknown', code: 'NOTIFICATION_EFFECT_UNKNOWN' }
    if (row.dispatch_state === 'failed') return { outcome: 'failed', code: 'NOTIFICATION_EFFECT_REJECTED' }
    if (row.dispatch_state !== 'idle' || row.status !== 'sending') {
      return { outcome: 'failed', code: 'NOTIFICATION_STATE_INVALID' }
    }
    if (normalizeElearningNotificationTimestamp(row.due_at) < since) {
      return { outcome: 'failed', code: 'NOTIFICATION_BEFORE_CUTOFF' }
    }
    const eligible = options.eligible ?? (async (target, value) => value.kind === 'assignment_reminder'
      ? checkElearningAssignmentReminderEligibility(target, { ...value, assignmentMemberId: value.assignmentMemberId! })
      : checkElearningEventNotificationEligibility(target, value, { signalSuspension: true, env }))
    if (!await eligible(db, input)) return { outcome: 'failed', code: 'NOTIFICATION_INELIGIBLE' }
    // Assignment availability can itself be an onboarding event. Re-resolve
    // the persisted source and its organization settings at the send boundary.
    const recheck = onboarding || (input.kind === 'training_available' && input.assignmentMemberId !== null)
    const prepared = await (options.prepare ?? prepareElearningDingTalkNotification)(db.query.bind(db), input, {
      enabled, recheckEligibility: recheck ? query => eligible(query ? { query } : db, input) : undefined,
      recheckLease: async (query = db.query.bind(db)) => {
        // Measure from before the query so a slow response cannot extend the
        // database lease while the transport waits for its connection lock.
        const start = performance.now()
        const current = await query(`/* elearning-notification-dispatch:lease */
          SELECT EXTRACT(EPOCH FROM (claim_expires_at - clock_timestamp())) * 1000 AS remaining_ms
            FROM elearning_notification_deliveries WHERE ${CURRENT_LEASE} AND dispatch_state = 'claimed'`, lease)
        const remaining = Number(current.rows[0]?.remaining_ms)
        if (!Number.isFinite(remaining) || remaining <= 0) return false
        sendDeadline = start + remaining
        return performance.now() < sendDeadline
      },
    })
    if (prepared.outcome !== 'prepared') return prepared
    if (!enabled()) return { outcome: 'retryable', code: 'NOTIFICATION_DISABLED' }
    // Config/token preflight can take time: repeat domain eligibility before fencing.
    if (!await eligible(db, input)) return { outcome: 'failed', code: 'NOTIFICATION_INELIGIBLE' }
    if (!enabled()) return { outcome: 'retryable', code: 'NOTIFICATION_DISABLED' }
    effectStarted = true
    const claimed = await db.query(`/* elearning-notification-dispatch:claim */
      UPDATE elearning_notification_deliveries SET dispatch_state = 'claimed', updated_at = now()
       WHERE ${CURRENT_LEASE} AND dispatch_state = 'idle'
       RETURNING id`, lease)
    if (claimed.rows.length !== 1) return { outcome: 'outcome_unknown', code: 'NOTIFICATION_EFFECT_UNKNOWN' }
    if (!enabled()) return { outcome: 'outcome_unknown', code: 'NOTIFICATION_EFFECT_UNKNOWN' }
    let outcome: Awaited<ReturnType<typeof prepared.send>>
    try {
      outcome = await prepared.send(enabled)
    } catch {
      return { outcome: 'outcome_unknown', code: 'NOTIFICATION_EFFECT_UNKNOWN' }
    }
    if (outcome.outcome === 'outcome_unknown') return outcome
    const finalized = await db.query(`/* elearning-notification-dispatch:finalize */
      UPDATE elearning_notification_deliveries SET dispatch_state = $5, updated_at = now()
       WHERE ${CURRENT_LEASE} AND dispatch_state = 'claimed' RETURNING id`,
    [...lease, outcome.outcome === 'sent' ? 'sent' : 'failed'])
    if (finalized.rows.length !== 1) return { outcome: 'outcome_unknown', code: 'NOTIFICATION_EFFECT_UNKNOWN' }
    return outcome
  } catch (error) {
    if (!effectStarted && error instanceof ElearningNotificationSuspendedError) {
      return { outcome: 'failed', code: error.code }
    }
    // This includes an unknown COMMIT outcome. Never reinterpret it as safe to resend.
    return { outcome: effectStarted ? 'outcome_unknown' : 'retryable', code: 'NOTIFICATION_DISPATCH_UNAVAILABLE' }
  }
}

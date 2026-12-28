import { createHash, randomUUID } from 'node:crypto'
import { isElearningOnboardingEnabled } from '../elearning/onboarding-flag'
import { isOnboardingDingTalk, type OnboardingDingTalk } from './elearning-app-installation'
import type { ElearningBatchAssignmentQueryable as Tx } from './elearning-batch-assignment'
import { normalizeElearningNotificationTimestamp } from './elearning-notification-delivery'

const categories = {
  due: 'reminder', overdue: 'reminder', retake: 'retake', complete: 'completion',
  late: 'overdue', exception: 'exception', rule_error: 'exception', delivery_error: 'exception',
} as const satisfies Record<string, keyof OnboardingDingTalk>
type Followup = keyof typeof categories

// A disabled assignment must be excluded before the global collector LIMIT.
// Legacy installations had only the application-wide switch. Rechecking the
// canonical timestamp at dispatch also rejects corrupt configuration.
export const ASSIGNMENT_OPT_IN = `(
  NOT (app.config_json ? 'onboardingDingTalk')
  OR (app.config_json->'onboardingDingTalk'->'assignment' = 'true'::jsonb
    AND rtrim(app.config_json->'onboardingDingTalkSince'->>'assignment', 'Z') COLLATE "C"
      <= to_char(member.assigned_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'))
)`

// PostgreSQL retains microseconds. Never round an enablement time down to the
// preceding millisecond, which can reopen messages queued before a fast toggle.
function instant(value: unknown): string {
  if (typeof value === 'string' && /\.\d{6}Z$/.test(value)) {
    normalizeElearningNotificationTimestamp(value.slice(0, -4) + 'Z')
    return value
  }
  return normalizeElearningNotificationTimestamp(value).slice(0, -1) + '000Z'
}

export function acceptsOnboardingDingTalk(config: unknown, kind: string, occurredAt: unknown): boolean {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false
  const settings = config as Record<string, unknown>
  if (settings.notificationsEnabled !== true) return false
  const assignment = kind === 'training_available'
  if (!Object.hasOwn(settings, 'onboardingDingTalk')) return assignment
  const event = kind.slice('onboarding_'.length)
  if (!assignment && (!kind.startsWith('onboarding_') || !Object.hasOwn(categories, event))) return false
  const category = assignment ? 'assignment' : categories[event as Followup]
  const since = settings.onboardingDingTalkSince
  if (!isOnboardingDingTalk(settings.onboardingDingTalk) || !settings.onboardingDingTalk[category]
      || !since || typeof since !== 'object') return false
  try {
    return instant(occurredAt)
      >= instant((since as Record<string, unknown>)[category])
  } catch { return false }
}

// Called only while the rule and app rows are locked. The receipt, inbox
// notification and channel intent commit together. No network calls here.
export async function enqueueOnboardingDingTalk(
  tx: Tx, context: { orgId: string; courseVersionId: string; owner: string; config: unknown; now: unknown },
  event: { kind: Followup; keys: string[]; assignmentId?: string; users?: string[]; occurredAt?: string[] },
  env: NodeJS.ProcessEnv,
): Promise<void> {
  const { orgId, courseVersionId, owner, config, now } = context
  const kind = 'onboarding_' + event.kind
  if (env.ELEARNING_NOTIFICATIONS_ENABLED !== 'true' || !isElearningOnboardingEnabled(env)
      || !acceptsOnboardingDingTalk(config, kind, now)) return
  const due = instant(now)
  let cutoff: string
  try {
    cutoff = instant(normalizeElearningNotificationTimestamp(env.ELEARNING_NOTIFICATIONS_SINCE))
    if (due < cutoff) return
  } catch { return }
  const learners = event.users !== undefined
  // A late scan is not a new completion, overdue deadline or exam failure.
  // Filter before grouping so a new event cannot carry older ones with it.
  const keys = event.keys.filter((_, index) => {
    const at = event.occurredAt?.[index] ?? due
    return acceptsOnboardingDingTalk(config, kind, at) && instant(at) >= cutoff
  })
  if (!keys.length) return
  // Revalidate every receipt in a grouped trainer notice (at most 50 UUIDs).
  // A partial inbox outage can span a trainer handover. A new trainer needs
  // a distinct alert while retries for the same trainer must coalesce.
  const entries = (event.users ?? [owner]).filter((_, i) => !learners || keys.includes(event.keys[i])).map((recipient, index) => {
    // The first eligible failure anchors a single report even when the
    // inbox fails and more failures are discovered on a subsequent retry.
    const occurrence = learners ? keys[index] : event.kind === 'delivery_error' ? keys[0] : keys.join(',')
    const key = event.kind === 'delivery_error'
      ? createHash('sha256').update(JSON.stringify([recipient, occurrence])).digest('hex') : occurrence
    const source = event.assignmentId
      ? [kind, courseVersionId, event.assignmentId, key].join(':')
      : [kind, courseVersionId, key].join(':')
    const hash = createHash('sha256').update(JSON.stringify([orgId, courseVersionId, recipient, source])).digest('hex')
    return { recipient, source, hash, id: randomUUID() }
  })
  const result = await tx.query(`/* elearning-onboarding:enqueue-dingtalk */
    INSERT INTO elearning_notification_deliveries (
      org_id, id, onboarding_course_version_id, assignment_member_id, kind, source_key,
      request_hash, request_hash_version, recipient_role, recipient_user_id, channel, payload, due_at, next_attempt_at
    )
    SELECT $1, entry.id, $2, m.id, $3, entry.source, entry.hash, 1, $4, entry.recipient,
           'platform', '{}'::jsonb, $5::timestamptz, $5::timestamptz
      FROM jsonb_to_recordset($6::jsonb) AS entry(id uuid, recipient text, source text, hash text)
      LEFT JOIN elearning_assignment_members m ON $4 = 'learner' AND m.org_id = $1
       AND m.assignment_id = $7 AND m.course_version_id = $2 AND m.user_id = entry.recipient
       AND m.revoked_at IS NULL
    ON CONFLICT (org_id, source_key) DO NOTHING`,
  [orgId, courseVersionId, kind, learners ? 'learner' : 'owner', due, JSON.stringify(entries), event.assignmentId ?? null])
  if (result.rowCount !== entries.length) {
    const same = await tx.query(`SELECT 1 FROM elearning_notification_deliveries
      WHERE org_id = $1 AND request_hash = ANY($2::text[]) AND source_key = ANY($3::text[])`,
    [orgId, entries.map(entry => entry.hash), entries.map(entry => entry.source)])
    if (same.rows.length !== entries.length) throw new Error('onboarding_delivery_conflict')
  }
}

import { isElearningOnboardingEnabled } from '../elearning/onboarding-flag'
import { enqueueOnboardingDingTalk } from './elearning-onboarding-dingtalk'
import { declareUserAccess } from '../auth/user-access-lock'
import { insertRecordSubscriptionNotifications } from '../multitable/record-subscription-service'
import { strictGuardLookups } from '../rbac/strict-guard-lookups'
import { isActiveElearningMember } from './elearning-active-member'
import { ACTIVE_ORG_LOCK, CAN_OPEN_LEARNING, CANONICAL_USER_ID } from './elearning-onboarding-access'
import { isElearningCreditSurfaceEnabled } from './elearning-credit-ledger'
import { elearningExamLockKey } from './elearning-exam-domain'
import type { ElearningBatchAssignmentDb, ElearningBatchAssignmentQueryable as Tx } from './elearning-batch-assignment'

type RuleKey = { orgId: string; courseVersionId: string }

export async function verifyOnboardingOwner(tx: Tx, orgId: string, actorId: string): Promise<boolean> {
  if (!actorId || actorId !== actorId.trim() || !await isActiveElearningMember(tx, orgId, actorId)) return false
  const account = await tx.query('SELECT role FROM users WHERE id = $1', [actorId])
  const access = strictGuardLookups(tx.query.bind(tx))
  return account.rows[0]?.role === 'admin' || await access.isAdmin(actorId)
    || await access.hasPermission(actorId, 'elearning:admin')
}

// The inbox spans workspaces. A recipient sees no names, course titles, scores or answers.
const MESSAGES = {
  due: '你还有未完成的学习任务，请及时完成视频学习和考试。\n/learn',
  overdue: '学习任务已逾期，请尽快完成视频学习和考试。\n/learn',
  retake: '你有可参加的补考，请前往学习中心查看。\n/learn',
  complete: '已有学员完成培训，请查看培训记录。\n/admin/elearning',
  late: '有学员逾期未完成培训，请查看培训记录。\n/admin/elearning',
  exception: '有学员需要跟进，请检查培训记录中的考试状态。\n/admin/elearning',
} as const

const ACTIVE_RULE = `SELECT r.owner_id, r.last_error, r.updated_at::text AS revision,
    app.config_json, to_char(clock_timestamp() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS observed_at,
    r.followup_failure_id, r.followup_failure_notified, r.followup_retry_page,
    (r.rule_alerted_at >= r.updated_at AND (r.rule_alerted_at AT TIME ZONE 'Asia/Shanghai')::date
      = (now() AT TIME ZONE 'Asia/Shanghai')::date) AS alerted,
    (now() AT TIME ZONE 'Asia/Shanghai')::date::text AS today
  FROM elearning_onboarding_rules r
  JOIN orgs tenant ON tenant.org_id = r.org_id AND tenant.status = 'active'
  JOIN platform_app_instances app
    ON app.tenant_id = r.org_id AND app.workspace_id = r.org_id
   AND app.app_id = 'elearning' AND app.plugin_id = 'plugin-elearning'
   AND app.instance_key = 'primary' AND app.status = 'active'
   AND app.config_json->'notificationsEnabled' = 'true'::jsonb
  WHERE r.org_id = $1 AND r.course_version_id = $2 AND r.enabled`

// Only the published onboarding video + exam pair is eligible. Attainment follows
// the pinned version across assignments, including an earlier successful attempt.
function pendingEvents(lock: boolean, verify = false) {
  const eligible = `
WITH roster AS (
  SELECT m.org_id, m.id AS member_id, m.assignment_id, m.user_id, m.assigned_at,
         m.course_version_id, a.deadline,
         r.followup_retry_page,
         ${CAN_OPEN_LEARNING} AS can_open_learning,
         p.video_item_id, p.exam_item_id, p.exam_id, e.max_attempts, r.extra_attempts, r.reminder_days,
         -- A failed NEW batch must not suppress earlier rosters. Test the
         -- prerequisites for acting on an existing assignment independently.
         (c.status = 'active' AND c.active_version_id = m.course_version_id
          AND EXISTS (SELECT 1 FROM elearning_course_versions v
            JOIN elearning_course_version_items video ON video.org_id = v.org_id AND video.course_version_id = v.id
              AND video.id = p.video_item_id AND video.item_type = 'video'
            JOIN elearning_media media ON media.org_id = v.org_id AND media.id = video.media_id
            WHERE v.org_id = r.org_id AND v.id = r.course_version_id AND v.status = 'published' AND media.status = 'ready')
          AND (NOT ${lock ? '$4' : '$3'}::boolean OR EXISTS (SELECT 1 FROM elearning_credit_rules credit
            WHERE credit.org_id = r.org_id AND credit.behavior = 'pass_exam' AND credit.status = 'active'))
          AND e.status = 'published'
          AND (e.window_starts_at IS NULL OR e.window_starts_at <= statement_timestamp())
          AND (e.window_ends_at IS NULL OR e.window_ends_at > statement_timestamp())) AS available
    FROM elearning_onboarding_rules r
    JOIN elearning_onboarding_batches b ON b.org_id = r.org_id AND b.course_version_id = r.course_version_id
    JOIN elearning_assignments a ON a.org_id = b.org_id AND a.id = b.assignment_id
    JOIN elearning_assignment_members m ON m.org_id = a.org_id AND m.assignment_id = a.id
    JOIN user_orgs membership ON membership.org_id = m.org_id AND membership.user_id = m.user_id AND membership.is_active
    JOIN users u ON u.id = m.user_id AND u.is_active AND u.activation_status = 'activated'
       AND u.deleted_at IS NULL AND u.purged_at IS NULL AND u.role <> 'disabled'
    JOIN elearning_course_publish_requests p ON p.org_id = r.org_id AND p.course_version_id = r.course_version_id
    JOIN elearning_courses c ON c.org_id = p.org_id AND c.id = p.course_id
    JOIN elearning_exams e ON e.org_id = p.org_id AND e.id = p.exam_id
   WHERE r.org_id = $1 AND r.course_version_id = $2 AND r.enabled
     AND ${CANONICAL_USER_ID}
     AND NOT EXISTS (SELECT 1 FROM user_orgs other
       WHERE other.user_id = u.id AND other.is_active AND other.org_id <> m.org_id)
     AND m.revoked_at IS NULL AND c.status <> 'withdrawn' AND e.status IN ('published', 'retired')
     ${verify ? 'AND m.assignment_id = $4 AND ($5::uuid IS NULL OR m.id = $5)' : ''}
     ${lock ? 'AND m.user_id = ANY($3::text[]) ORDER BY u.id FOR SHARE OF u, membership, m, c, e' : ''}
), facts AS (
  SELECT r.*, latest.id AS attempt_id, latest.status, latest.graded_at, latest.passed, latest.deadline_at,
         latest.attempt_count, latest.any_pass, latest.passed_at, latest.pending_grading, latest.timeouts,
         (SELECT min(video.completed_at) FROM elearning_completion_evidence video
            WHERE video.org_id = r.org_id AND video.course_version_id = r.course_version_id
              AND video.course_version_item_id = r.video_item_id AND video.user_id = r.user_id
              AND video.item_type = 'video' AND video.completed_at IS NOT NULL) AS watched_at
    FROM roster r
    LEFT JOIN LATERAL (
      SELECT att.id, att.status, att.graded_at, att.passed, att.deadline_at,
             -- Settlement changes expired to graded or awaiting_manual in one transaction.
             -- A new start before this scan must not hide the previous timeout.
             array_agg(att.id) FILTER (WHERE att.expired_at IS NOT NULL
               AND att.started_at >= r.assigned_at) OVER () AS timeouts,
             min(att.graded_at) FILTER (WHERE att.status = 'graded' AND att.passed) OVER () AS passed_at,
             count(*) OVER () AS attempt_count,
             bool_or(att.status = 'graded' AND att.graded_at IS NOT NULL AND att.passed IS TRUE) OVER () AS any_pass,
             bool_or(att.status IN ('submitted', 'awaiting_manual')) OVER () AS pending_grading
        FROM elearning_exam_attempts att
       WHERE att.org_id = r.org_id AND att.user_id = r.user_id AND att.course_version_id = r.course_version_id
         AND att.course_version_item_id = r.exam_item_id AND att.exam_id = r.exam_id
       ORDER BY att.attempt_no DESC, att.id DESC LIMIT 1
    ) latest ON true
), policy AS (
  SELECT f.*,
         watched_at IS NOT NULL AS watched,
         watched_at IS NOT NULL AND any_pass IS TRUE AS complete,
         status = 'graded' AND graded_at IS NOT NULL AND passed IS FALSE AND any_pass IS FALSE AS failed,
         available AND pending_grading IS NOT TRUE AND (status IS NULL OR status IN ('started', 'expired')
           OR (status = 'graded' AND graded_at IS NOT NULL)) AS actionable,
         floor(extract(epoch FROM statement_timestamp() - assigned_at) / (86400 * reminder_days))::int AS period
    FROM facts f
), distinct_events AS (
  -- The owner gets one late alert per assignment, including when learner
  -- reminders span several pages. Exhaustion and timeout can describe the
  -- same attempt. Collapse both cases before applying the event budget.
  SELECT DISTINCT ON (p.assignment_id, event.kind, event.event_key)
         p.org_id, p.assignment_id, p.user_id, p.exam_item_id, p.followup_retry_page, event.kind, event.event_key,
         CASE event.kind
           WHEN 'complete' THEN greatest(p.assigned_at, p.watched_at, p.passed_at)
           WHEN 'late' THEN p.deadline
           WHEN 'exception' THEN greatest(p.assigned_at, (SELECT coalesce(x.expired_at, x.graded_at)
             FROM elearning_exam_attempts x WHERE x.org_id = p.org_id AND x.id = event.event_key::uuid))
           WHEN 'retake' THEN p.graded_at + floor(extract(epoch FROM statement_timestamp() - p.graded_at)
             / (86400 * p.reminder_days)) * p.reminder_days * interval '24 hours'
           WHEN 'overdue' THEN greatest(p.deadline, p.assigned_at + p.period * p.reminder_days * interval '24 hours')
           ELSE p.assigned_at + p.period * p.reminder_days * interval '24 hours'
         END AS occurred_at
    FROM policy p
    CROSS JOIN LATERAL (VALUES
      ('complete', p.member_id::text, complete),
      ('late', p.assignment_id::text, NOT complete AND actionable AND deadline <= statement_timestamp()),
      ('exception', p.attempt_id::text, NOT complete AND pending_grading IS NOT TRUE AND failed
        AND attempt_count >= max_attempts::bigint + extra_attempts),
      ('retake', p.attempt_id::text || ':' ||
        floor(extract(epoch FROM statement_timestamp() - graded_at) / (86400 * reminder_days))::text,
        can_open_learning AND NOT complete AND actionable AND failed AND watched
        AND attempt_count < max_attempts::bigint + extra_attempts),
      (CASE WHEN deadline <= statement_timestamp() THEN 'overdue' ELSE 'due' END,
        p.member_id::text || ':' || period::text,
        can_open_learning AND NOT complete AND actionable AND failed IS NOT TRUE AND (period > 0 OR deadline <= statement_timestamp())
        AND NOT coalesce(status = 'expired' AND attempt_count >= max_attempts, false))
      UNION ALL
      SELECT 'exception', timeout.id::text, true FROM unnest(p.timeouts) AS timeout(id) WHERE NOT p.complete
    ) AS event(kind, event_key, needed)
   -- A timed exam must be able to submit even while this batch is delivering.
   -- Revisit it after grading or expiry, without taking its submission lock.
   WHERE event.needed AND NOT (p.status = 'started' AND p.deadline_at IS NOT NULL) AND ${verify ? '' : 'NOT'} EXISTS (
     SELECT 1 FROM elearning_onboarding_followups sent
      WHERE sent.org_id = p.org_id AND sent.assignment_id = p.assignment_id
        -- Earlier versions recorded late alerts against each member.
        AND sent.kind = event.kind AND (event.kind = 'late' OR sent.event_key = event.event_key))
   ORDER BY p.assignment_id, event.kind, event.event_key, p.member_id
)`
  // Recheck the exact events we planned. Re-ranking only the locked users
  // lets an owner's alert pull that same user's unplanned reminder back
  // onto the page, displacing the next group of healthy recipients.
  if (verify) return eligible
  if (lock) return eligible + `, events AS (
    SELECT d.* FROM distinct_events d
    JOIN jsonb_to_recordset($5::jsonb) AS chosen(assignment_id uuid, user_id text, kind text, event_key text)
      USING (assignment_id, user_id, kind, event_key)
  )`
  return eligible + `, ranked AS (
  SELECT *, row_number() OVER (side ORDER BY assignment_id, kind, event_key) - 1 AS ordinal,
         count(*) OVER side AS side_count, count(*) OVER () AS event_count
    FROM distinct_events
  WINDOW side AS (PARTITION BY kind IN ('due', 'overdue', 'retake'))
), events AS (
  -- Interleave recipients so an unavailable owner inbox cannot monopolize
  -- all 50 slots on every retry. Either side can use the other's free slots.
  -- Advance once per actual retry, even if a rule runs only every fourth
  -- scheduler tick. A single side gets the whole page, otherwise split it.
  SELECT * FROM ranked
   ORDER BY mod(ordinal + followup_retry_page * CASE WHEN side_count = event_count THEN 50 ELSE 25 END, side_count),
            assignment_id, kind, event_key
   LIMIT 50
)`
}

// Validate the immutable occurrence again at dispatch. A grade, newly started
// exam, revoked membership, paused rule or changed owner can invalidate a
// queued message while it waits for a retry. Only this batch is scanned.
export async function checkOnboardingFollowup(
  db: Tx, row: Record<string, unknown>, orgId: string, recipient: string, env: NodeJS.ProcessEnv,
): Promise<boolean> {
  if (!isElearningOnboardingEnabled(env) || !row.rule_enabled || typeof row.source_key !== 'string') return false
  const [kind, version, subject, ...parts] = row.source_key.split(':')
  if (kind !== row.kind || version !== row.course_version_id || !subject) return false
  if (row.recipient_role === 'owner') {
    if (recipient !== row.owner_id) return false
    if (kind === 'onboarding_delivery_error' || kind === 'onboarding_rule_error') {
      return kind === 'onboarding_delivery_error' || (row.rule_error != null && row.same_revision === true)
    }
  } else if (!row.assignment_member_id || row.member_user !== recipient) return false
  if (!parts.length) return false
  const valid = await db.query(pendingEvents(false, true) + `
    SELECT 1 FROM distinct_events
     WHERE kind = $6 AND event_key = ANY($7::text[]) LIMIT 1`,
  [orgId, row.course_version_id, isElearningCreditSurfaceEnabled(env), subject,
    row.assignment_member_id, kind.slice('onboarding_'.length), parts.join(':').split(',')])
  return valid.rows.length === 1
}

// Each notification and its receipts share a savepoint. A failed owner
// notification must not roll back a successful learner reminder (or vice versa).
async function deliver(tx: Tx, operation: () => Promise<void>): Promise<Error | null> {
  await tx.query('SAVEPOINT onboarding_notice')
  try {
    await operation()
    return null
  } catch (error) {
    await tx.query('ROLLBACK TO SAVEPOINT onboarding_notice')
    return error instanceof Error ? error : new Error('onboarding_delivery_failed')
  } finally {
    await tx.query('RELEASE SAVEPOINT onboarding_notice')
  }
}

const RECORD_FAILURE = `UPDATE elearning_onboarding_rules
  SET followup_failure_id = coalesce(followup_failure_id, gen_random_uuid())
  WHERE org_id = $1 AND course_version_id = $2 AND ${ACTIVE_ORG_LOCK}
  RETURNING followup_failure_id`

const CHANNEL_FAILURES = `SELECT d.id, d.recipient_role,
     to_char(d.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS failed_at
    FROM elearning_notification_deliveries d
   WHERE d.org_id = $1 AND d.status IN ('failed','outcome_unknown') AND d.onboarding_alerted_at IS NULL
     AND d.last_error NOT IN ('NOT_ELIGIBLE','NOTIFICATION_INELIGIBLE','NOTIFICATION_BEFORE_CUTOFF','NOTIFICATION_DISABLED')
     AND (d.onboarding_course_version_id = $2 OR (d.kind = 'training_available' AND EXISTS (
       SELECT 1 FROM elearning_assignment_members m
       JOIN elearning_onboarding_batches b ON b.org_id = m.org_id AND b.assignment_id = m.assignment_id
         AND b.course_version_id = m.course_version_id
       WHERE m.org_id = d.org_id AND m.id = d.assignment_member_id AND m.course_version_id = $2
         AND m.user_id = d.recipient_user_id)))
   ORDER BY d.updated_at, d.id LIMIT 100`

export async function runOnboardingFollowups(
  db: ElearningBatchAssignmentDb, key: RuleKey, certificateFailureRevision?: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const { orgId, courseVersionId } = key
  const params = [orgId, courseVersionId]
  const creditRequired = isElearningCreditSurfaceEnabled(env)
  const dispatch = (alertOnly = false) =>
    db.transaction(async tx => {
      // Re-read committed receipts and permissions after waiting for locks.
      await tx.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      const initial = (await tx.query(ACTIVE_RULE, params)).rows[0]
      if (!initial || typeof initial.owner_id !== 'string') return
      if (alertOnly && (!initial.followup_failure_id || initial.followup_failure_notified)) return
      const owner = initial.owner_id
      const needsRuleAlert = (row: Record<string, unknown>) => !row.alerted && (row.last_error
        || (certificateFailureRevision !== undefined && row.revision === certificateFailureRevision))
      const page = alertOnly ? [] : (await tx.query(
        pendingEvents(false) + ' SELECT assignment_id, user_id, exam_item_id, kind, event_key FROM events', [...params, creditRequired],
      )).rows.filter(row => typeof row.user_id === 'string' && row.user_id && row.user_id === row.user_id.trim())
      const candidates = [...new Map(page.map(row => [row.user_id, row])).values()]
      const planned = candidates.map(row => String(row.user_id))
      if (!initial.followup_failure_id && !needsRuleAlert(initial) && !planned.length
          && !(await tx.query(CHANNEL_FAILURES, params)).rows.length) return
      await declareUserAccess(tx, { shared: [owner, ...planned] })
      if (!await verifyOnboardingOwner(tx, orgId, owner)) return
      // A submit/start holds the exclusive exam key. Skip just that learner
      // without waiting behind a submission or claiming stale reminder receipts.
      const ready = !planned.length ? [] : (await tx.query(`
        SELECT user_id FROM unnest($1::text[], $2::text[]) AS candidate(user_id, exam_key)
        WHERE pg_try_advisory_xact_lock_shared(hashtext(exam_key))`,
      [planned, candidates.map(row => elearningExamLockKey(orgId, String(row.user_id), String(row.exam_item_id)))]))
        .rows.map(row => String(row.user_id))
      if (ready.length) {
        // Expiry and manual grading serialize on the attempt row instead.
        // Take these locks before the rule, then re-read in a fresh statement.
        await tx.query(`SELECT id FROM elearning_exam_attempts
          WHERE org_id = $1 AND course_version_id = $2 AND user_id = ANY($3::text[])
            AND status IN ('started', 'submitted', 'awaiting_manual')
          ORDER BY id FOR SHARE`, [...params, ready])
      }
      // Hold a single rule lock through delivery, alerting and recovery. A
      // successful older scan cannot clear a newer worker's failure afterwards.
      const rule = (await tx.query(ACTIVE_RULE + ' FOR NO KEY UPDATE OF r FOR SHARE OF app, tenant', params)).rows[0]
      if (!rule || rule.owner_id !== owner || rule.revision !== initial.revision
          || rule.followup_failure_id !== initial.followup_failure_id
          || rule.followup_retry_page !== initial.followup_retry_page) return

      const context = { orgId, courseVersionId, owner, config: rule.config_json, now: rule.observed_at }
      // Terminal and uncertain results require human attention. Never start
      // another external delivery in response to a failed trainer alert.
      const channelFailures = (await tx.query(CHANNEL_FAILURES + ' FOR UPDATE OF d', params)).rows
      let reportError: Error | null = null
      if (channelFailures.length) {
        const ids = channelFailures.map(row => String(row.id))
        reportError = await deliver(tx, async () => {
          await insertRecordSubscriptionNotifications(tx.query.bind(tx), {
            idempotencyKey: JSON.stringify(['onboarding-dingtalk-failure', orgId, courseVersionId, ids[0]]),
            userIds: [owner], sheetId: '', recordId: courseVersionId, eventType: 'notification.sent',
            message: '新人培训钉钉通知发送失败或结果待确认，请检查通知配置和培训记录。\n/admin/elearning',
          })
        })
        const learnerFailures = channelFailures.filter(row => row.recipient_role === 'learner')
        if (learnerFailures.length) {
          const channelError = await deliver(tx, () => enqueueOnboardingDingTalk(tx, context, {
            kind: 'delivery_error', keys: learnerFailures.map(row => String(row.id)),
            occurredAt: learnerFailures.map(row => String(row.failed_at)),
          }, env))
          reportError ??= channelError
        }
        if (!reportError) {
          await tx.query(`UPDATE elearning_notification_deliveries SET onboarding_alerted_at = clock_timestamp()
            WHERE org_id = $1 AND id = ANY($2::uuid[])`, [orgId, ids])
        }
      }
      let failed: Error | null = null
      if (!alertOnly && needsRuleAlert(rule)) {
        failed = await deliver(tx, async () => {
          await insertRecordSubscriptionNotifications(tx.query.bind(tx), {
            idempotencyKey: JSON.stringify(['onboarding-rule', orgId, courseVersionId, rule.revision, rule.today]),
            userIds: [owner], sheetId: '', recordId: courseVersionId, eventType: 'notification.sent',
            message: '新人培训规则执行异常，请检查课程及规则设置。\n/admin/elearning',
          })
          await enqueueOnboardingDingTalk(tx, context, {
            kind: 'rule_error', keys: [String(rule.revision) + ':' + String(rule.today)],
          }, env)
          await tx.query(`UPDATE elearning_onboarding_rules SET rule_alerted_at = clock_timestamp()
            WHERE org_id = $1 AND course_version_id = $2`, params)
        })
      }
      if (ready.length) {
        const groups = await tx.query(pendingEvents(true) + `
          SELECT assignment_id, kind, array_agg(user_id ORDER BY event_key) AS users,
                 array_agg(event_key ORDER BY event_key) AS keys,
                 array_agg(to_char(occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') ORDER BY event_key) AS times
            FROM events GROUP BY assignment_id, kind ORDER BY assignment_id, kind`,
        [...params, ready, creditRequired, JSON.stringify(page)])
        for (const row of groups.rows) {
          const kind = row.kind as keyof typeof MESSAGES
          const assignmentId = String(row.assignment_id)
          const learners = kind === 'due' || kind === 'overdue' || kind === 'retake'
          const send = (keys: string[], userIds: string[], occurredAt: string[]) => deliver(tx, async () => {
            const claimed = await tx.query(`INSERT INTO elearning_onboarding_followups (org_id, assignment_id, kind, event_key)
              SELECT $1, $2, $3, event_key FROM unnest($4::text[]) AS batch(event_key)
              ON CONFLICT DO NOTHING`, [orgId, assignmentId, kind, keys])
            if (claimed.rowCount !== keys.length) throw new Error('onboarding_receipt_conflict')
            await insertRecordSubscriptionNotifications(tx.query.bind(tx), {
              idempotencyKey: JSON.stringify(['onboarding-followup', orgId, assignmentId, kind, keys]),
              userIds,
              sheetId: '', recordId: assignmentId, eventType: 'notification.sent', message: MESSAGES[kind],
            })
            await enqueueOnboardingDingTalk(tx, context, { kind, assignmentId, keys, occurredAt, users: learners ? userIds : undefined }, env)
          })
          const keys = row.keys as string[]
          const users = learners ? row.users as string[] : [owner]
          const times = row.times as string[]
          const error = await send(keys, users, times)
          if (error && learners && keys.length > 1) {
            // The batch savepoint rolled back both writes. Isolate the bad
            // recipients without losing the healthy ones or claiming their
            // receipts twice. Both arrays above use the same event ordering.
            for (const [index, eventKey] of keys.entries()) {
              const individualError = await send([eventKey], [users[index]], [times[index]])
              failed ??= individualError
            }
          } else {
            failed ??= error
          }
        }
      }

      // Persist one incident through repeated failures, even when the inbox
      // itself is offline or has been cleared. Rearm only on a healthy scan.
      let incident = rule.followup_failure_id
      if (failed && !incident) incident = (await tx.query(RECORD_FAILURE, params)).rows[0].followup_failure_id
      if (!incident) return failed ?? reportError
      let notified = rule.followup_failure_notified === true
      if (!notified) {
        const alertError = await deliver(tx, async () => {
          await insertRecordSubscriptionNotifications(tx.query.bind(tx), {
            idempotencyKey: JSON.stringify(['onboarding-delivery-failure', orgId, courseVersionId, incident]),
            userIds: [owner], sheetId: '', recordId: courseVersionId, eventType: 'notification.sent',
            message: '新人培训催办或跟进通知发送失败，系统会自动重试，请检查培训记录。\n/admin/elearning',
          })
        })
        // A broken inbox must not block this independent incident alert.
        const channelError = await deliver(tx, () => enqueueOnboardingDingTalk(tx, context,
          { kind: 'delivery_error', keys: [String(incident)] }, env))
        notified = !alertError && !channelError
        failed ??= channelError
        failed ??= alertError
      }
      // A successful rotated page can leave a different page in the same
      // outage. Rearm only after the rule has drained its pending receipts.
      const keepOpen = alertOnly || !!failed || ready.length < planned.length
        || (await tx.query(pendingEvents(false) + ' SELECT 1 FROM events LIMIT 1', [...params, creditRequired])).rows.length > 0
      // A broken owner inbox must not pin the learner page either. An
      // alert-only recovery did not scan a page, so it cannot advance one.
      await tx.query(`UPDATE elearning_onboarding_rules
        SET followup_failure_id = CASE WHEN $3 THEN followup_failure_id ELSE NULL END,
            followup_failure_notified = $3 AND $4,
            followup_retry_page = CASE WHEN NOT $3 THEN 0
              WHEN $5 THEN followup_retry_page + 1 ELSE followup_retry_page END
        WHERE org_id = $1 AND course_version_id = $2`, [...params, keepOpen, notified, planned.length > 0])
      return failed ?? reportError
    })
  let failure: Error | null | undefined
  try {
    failure = await dispatch()
  } catch (error) {
    // Retry the idempotent marker on a fresh connection after a transient
    // database failure. A broken roster scan cannot block the owner alert.
    try {
      await db.query(RECORD_FAILURE, params)
    } catch {
      await db.query(RECORD_FAILURE, params)
    }
    await dispatch(true)
    throw error
  }
  // Surface the error only after the independent deliveries and incident commit.
  if (failure) throw failure
}

import { declareUserAccess } from '../auth/user-access-lock'
import { insertRecordSubscriptionNotifications } from '../multitable/record-subscription-service'
import { strictGuardLookups } from '../rbac/strict-guard-lookups'
import { isActiveElearningMember } from './elearning-active-member'
import { CAN_OPEN_LEARNING, CANONICAL_USER_ID } from './elearning-onboarding-access'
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
    r.followup_failure_id, r.followup_failure_notified,
    (r.rule_alerted_at >= r.updated_at AND (r.rule_alerted_at AT TIME ZONE 'Asia/Shanghai')::date
      = (now() AT TIME ZONE 'Asia/Shanghai')::date) AS alerted,
    (now() AT TIME ZONE 'Asia/Shanghai')::date::text AS today
  FROM elearning_onboarding_rules r
  JOIN platform_app_instances app
    ON app.tenant_id = r.org_id AND app.workspace_id = r.org_id
   AND app.app_id = 'elearning' AND app.plugin_id = 'plugin-elearning'
   AND app.instance_key = 'primary' AND app.status = 'active'
   AND app.config_json->'notificationsEnabled' = 'true'::jsonb
  WHERE r.org_id = $1 AND r.course_version_id = $2 AND r.enabled`

// Only the published onboarding video + exam pair is eligible. Attainment follows
// the pinned version across assignments, including an earlier successful attempt.
function pendingEvents(lock: boolean) {
  return `
WITH roster AS (
  SELECT m.org_id, m.id AS member_id, m.assignment_id, m.user_id, m.assigned_at,
         m.course_version_id, a.deadline,
         ${CAN_OPEN_LEARNING} AS can_open_learning,
         p.video_item_id, p.exam_item_id, p.exam_id, e.max_attempts, r.extra_attempts, r.reminder_days,
         (r.last_error IS NULL AND c.status = 'active' AND c.active_version_id = m.course_version_id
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
     ${lock ? 'AND m.user_id = ANY($3::text[]) ORDER BY u.id FOR SHARE OF u, membership, m, c, e' : ''}
), facts AS (
  SELECT r.*, latest.id AS attempt_id, latest.status, latest.graded_at, latest.passed,
         latest.attempt_count, latest.any_pass, latest.pending_grading, latest.timeouts,
         EXISTS (SELECT 1 FROM elearning_completion_evidence video
            WHERE video.org_id = r.org_id AND video.course_version_id = r.course_version_id
              AND video.course_version_item_id = r.video_item_id AND video.user_id = r.user_id
              AND video.item_type = 'video' AND video.completed_at IS NOT NULL) AS watched
    FROM roster r
    LEFT JOIN LATERAL (
      SELECT att.id, att.status, att.graded_at, att.passed,
             -- Settlement changes expired to graded or awaiting_manual in one transaction.
             -- A new start before this scan must not hide the previous timeout.
             array_agg(att.id) FILTER (WHERE att.expired_at IS NOT NULL
               AND att.started_at >= r.assigned_at) OVER () AS timeouts,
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
         watched AND any_pass IS TRUE AS complete,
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
         p.org_id, p.assignment_id, p.user_id, event.kind, event.event_key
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
   WHERE event.needed AND NOT EXISTS (
     SELECT 1 FROM elearning_onboarding_followups sent
      WHERE sent.org_id = p.org_id AND sent.assignment_id = p.assignment_id
        -- Earlier versions recorded late alerts against each member.
        AND sent.kind = event.kind AND (event.kind = 'late' OR sent.event_key = event.event_key))
   ORDER BY p.assignment_id, event.kind, event.event_key, p.member_id
), events AS (
  -- Interleave recipients so an unavailable owner inbox cannot monopolize
  -- all 50 slots on every retry. Either side can use the other's free slots.
  SELECT * FROM distinct_events
   ORDER BY row_number() OVER (
     PARTITION BY kind IN ('due', 'overdue', 'retake')
     ORDER BY assignment_id, kind, event_key
   ), assignment_id, kind, event_key
   LIMIT 50
)`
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
  WHERE org_id = $1 AND course_version_id = $2
  RETURNING followup_failure_id`

export async function runOnboardingFollowups(
  db: ElearningBatchAssignmentDb, key: RuleKey, certificateFailureRevision?: string,
): Promise<void> {
  const { orgId, courseVersionId } = key
  const params = [orgId, courseVersionId]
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
      const planned = alertOnly ? [] : (await tx.query(
        pendingEvents(false) + ' SELECT DISTINCT user_id FROM events', params,
      )).rows.map(row => String(row.user_id)).filter(id => id && id === id.trim())
      if (!initial.followup_failure_id && !needsRuleAlert(initial) && !planned.length) return
      await declareUserAccess(tx, { shared: [owner, ...planned] })
      if (!await verifyOnboardingOwner(tx, orgId, owner)) return
      // Hold a single rule lock through delivery, alerting and recovery. A
      // successful older scan cannot clear a newer worker's failure afterwards.
      const rule = (await tx.query(ACTIVE_RULE + ' FOR NO KEY UPDATE OF r FOR SHARE OF app', params)).rows[0]
      if (!rule || rule.owner_id !== owner || rule.revision !== initial.revision
          || rule.followup_failure_id !== initial.followup_failure_id) return

      let failed: Error | null = null
      if (!alertOnly && needsRuleAlert(rule)) {
        failed = await deliver(tx, async () => {
          await insertRecordSubscriptionNotifications(tx.query.bind(tx), {
            idempotencyKey: JSON.stringify(['onboarding-rule', orgId, courseVersionId, rule.revision, rule.today]),
            userIds: [owner], sheetId: '', recordId: courseVersionId, eventType: 'notification.sent',
            message: '新人培训规则执行异常，请检查课程及规则设置。\n/admin/elearning',
          })
          await tx.query(`UPDATE elearning_onboarding_rules SET rule_alerted_at = clock_timestamp()
            WHERE org_id = $1 AND course_version_id = $2`, params)
        })
      }
      if (planned.length) {
        const groups = await tx.query(pendingEvents(true) + `
          SELECT assignment_id, kind, array_agg(user_id ORDER BY user_id) AS users,
                 array_agg(event_key ORDER BY event_key) AS keys
            FROM events GROUP BY assignment_id, kind ORDER BY assignment_id, kind`, [...params, planned])
        for (const row of groups.rows) {
          const kind = row.kind as keyof typeof MESSAGES
          const assignmentId = String(row.assignment_id)
          const learners = kind === 'due' || kind === 'overdue' || kind === 'retake'
          const error = await deliver(tx, async () => {
            const keys = row.keys as string[]
            const claimed = await tx.query(`INSERT INTO elearning_onboarding_followups (org_id, assignment_id, kind, event_key)
              SELECT $1, $2, $3, event_key FROM unnest($4::text[]) AS batch(event_key)
              ON CONFLICT DO NOTHING`, [orgId, assignmentId, kind, keys])
            if (claimed.rowCount !== keys.length) throw new Error('onboarding_receipt_conflict')
            await insertRecordSubscriptionNotifications(tx.query.bind(tx), {
              idempotencyKey: JSON.stringify(['onboarding-followup', orgId, assignmentId, kind, keys]),
              userIds: learners ? row.users as string[] : [owner],
              sheetId: '', recordId: assignmentId, eventType: 'notification.sent', message: MESSAGES[kind],
            })
          })
          failed ??= error
        }
      }

      // Persist one incident through repeated failures, even when the inbox
      // itself is offline or has been cleared. Rearm only on a healthy scan.
      let incident = rule.followup_failure_id
      if (failed && !incident) incident = (await tx.query(RECORD_FAILURE, params)).rows[0].followup_failure_id
      if (!incident) return failed
      if (!rule.followup_failure_notified) {
        const alertError = await deliver(tx, async () => {
          await insertRecordSubscriptionNotifications(tx.query.bind(tx), {
            idempotencyKey: JSON.stringify(['onboarding-delivery-failure', orgId, courseVersionId, incident]),
            userIds: [owner], sheetId: '', recordId: courseVersionId, eventType: 'notification.sent',
            message: '新人培训催办或跟进通知发送失败，系统会自动重试，请检查培训记录。\n/admin/elearning',
          })
        })
        if (alertError) return failed ?? alertError
      }
      const keepOpen = alertOnly || !!failed
      if (!keepOpen || !rule.followup_failure_notified) {
        await tx.query(`UPDATE elearning_onboarding_rules
          SET followup_failure_id = CASE WHEN $3 THEN followup_failure_id ELSE NULL END,
              followup_failure_notified = $3
          WHERE org_id = $1 AND course_version_id = $2`, [...params, keepOpen])
      }
      return failed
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

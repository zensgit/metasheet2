import { createHash } from 'node:crypto'
import { declareUserAccess } from '../auth/user-access-lock'
import { isElearningOnboardingEnabled } from '../elearning/onboarding-flag'
import { strictGuardLookups } from '../rbac/strict-guard-lookups'
import { isActiveElearningMember } from './elearning-active-member'
import { assignElearningBatch, type ElearningBatchAssignmentDb, type ElearningBatchAssignmentQueryable as Tx } from './elearning-batch-assignment'
import { readElearningAppInstallation } from './elearning-app-installation'
import { normalizeElearningNotificationTimestamp } from './elearning-notification-delivery'
import { isElearningNotificationDispatchEnabled } from './elearning-notification-dispatch'
import { notifyElearningOnboarding } from './elearning-onboarding-inbox'

type Actor = { orgId: string; actorId: string }
type RuleKey = { orgId: string; courseVersionId: string }
type RuleInput = { courseVersionId: string; hireFrom: string; dueDays: number }
export class OnboardingError extends Error {
  constructor(readonly code: 'invalid_input' | 'not_found' | 'conflict' | 'course_unavailable' | 'owner_unavailable' | 'unavailable') {
    super(code)
  }
}

const TODAY = `(now() AT TIME ZONE 'Asia/Shanghai')::date`
// Only the composite video+exam publisher writes this receipt. Don't pick a
// draft, a superseded version, a withdrawn course or an expired reusable paper.
const COURSES = `FROM elearning_course_publish_requests p
  JOIN elearning_courses c ON c.org_id = p.org_id AND c.id = p.course_id
  JOIN elearning_course_versions v ON v.org_id = c.org_id AND v.course_id = c.id
    AND v.id = p.course_version_id AND v.id = c.active_version_id
  JOIN elearning_course_version_items video ON video.org_id = v.org_id AND video.course_version_id = v.id
    AND video.id = p.video_item_id AND video.item_type = 'video'
  JOIN elearning_media media ON media.org_id = v.org_id AND media.id = video.media_id
  JOIN elearning_exams e ON e.org_id = p.org_id AND e.id = p.exam_id
  WHERE p.org_id = $1 AND c.status = 'active' AND v.status = 'published'
    AND media.status = 'ready' AND e.status = 'published'
    AND (e.window_starts_at IS NULL OR e.window_starts_at <= clock_timestamp())
    AND (e.window_ends_at IS NULL OR e.window_ends_at > clock_timestamp())`

// hire_date belongs to the account. A second active organization makes that
// date ambiguous. Never infer hire from account creation or directory sync.
const CANDIDATES = `FROM users u JOIN user_orgs m ON m.user_id = u.id AND m.org_id = $1
  WHERE m.is_active AND u.is_active AND u.activation_status = 'activated'
    AND u.deleted_at IS NULL AND u.purged_at IS NULL AND u.role <> 'disabled'
    AND btrim(u.id) = u.id AND u.id <> ''
    AND NOT EXISTS (SELECT 1 FROM user_orgs other WHERE other.user_id = u.id
                    AND other.is_active AND other.org_id <> m.org_id)
    AND NOT EXISTS (SELECT 1 FROM elearning_assignment_members prior
                    WHERE prior.org_id = m.org_id AND prior.course_version_id = $2 AND prior.user_id = u.id)`
const HIRED = `u.hire_date BETWEEN $3::date AND ${TODAY}`
const ACTIVE_APP = `FROM platform_app_instances app
  WHERE app.tenant_id = app.workspace_id AND app.app_id = 'elearning' AND app.plugin_id = 'plugin-elearning'
    AND app.instance_key = 'primary' AND app.status = 'active'
    AND jsonb_typeof(app.config_json->'notificationsEnabled') = 'boolean'`
const DUE = `enabled AND (last_run_at IS NULL OR last_run_at < date_bin(
  '5 minutes', now(), timestamptz '2000-01-01 00:00:00+00'))`

async function checkCourse(tx: Tx, { orgId, courseVersionId }: RuleKey) {
  const result = await tx.query(`SELECT v.id ${COURSES} AND v.id = $2 FOR SHARE OF c, v, e, media`, [orgId, courseVersionId])
  if (result.rows.length !== 1) throw new OnboardingError('course_unavailable')
}

export async function onboardingOverview(tx: Tx, { orgId }: Actor, env: NodeJS.ProcessEnv) {
  const { notificationsEnabled: inbox } = await readElearningAppInstallation(tx, orgId)
  let dingTalk = false
  if (inbox && isElearningNotificationDispatchEnabled(env)) {
    // Configuration indicator only. Never look up identities or contact the provider here.
    try {
      const since = normalizeElearningNotificationTimestamp(env.ELEARNING_NOTIFICATIONS_SINCE)
      dingTalk = Date.parse(since) <= Date.now()
    } catch { /* The delivery worker also refuses an absent or malformed cutoff. */ }
  }
  const clock = await tx.query(`SELECT to_char(${TODAY}, 'YYYY-MM-DD') AS today`)
  const courses = await tx.query(`SELECT v.id AS "courseVersionId", v.title ${COURSES}
    AND NOT EXISTS (SELECT 1 FROM elearning_onboarding_rules r WHERE r.org_id = p.org_id AND r.course_version_id = v.id)
    ORDER BY v.created_at DESC, v.id`, [orgId])
  const rules = await tx.query(`SELECT v.id AS "courseVersionId", v.title, r.enabled,
       to_char(r.hire_from, 'YYYY-MM-DD') AS "hireFrom", r.due_days AS "dueDays",
       r.last_run_at AS "lastRunAt", r.last_error AS "lastError",
       (SELECT count(*)::int FROM elearning_onboarding_batches b
          JOIN elearning_assignment_members m ON m.org_id = b.org_id AND m.assignment_id = b.assignment_id
         WHERE b.org_id = r.org_id AND b.course_version_id = r.course_version_id) AS "assignedCount"
    FROM elearning_onboarding_rules r
    JOIN elearning_course_versions v ON v.org_id = r.org_id AND v.id = r.course_version_id
    WHERE r.org_id = $1 ORDER BY r.created_at DESC, v.id`, [orgId])
  return { today: clock.rows[0].today, courses: courses.rows, rules: rules.rows, notifications: { inbox, dingTalk } }
}

export async function configureOnboarding(tx: Tx, actor: Actor, input: RuleInput, mode: 'preview' | 'create') {
  const { orgId, actorId } = actor
  const { courseVersionId, hireFrom, dueDays } = input
  if (typeof hireFrom !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(hireFrom)
      || !Number.isFinite(Date.parse(hireFrom)) || new Date(hireFrom).toISOString().slice(0, 10) !== hireFrom
      || hireFrom.startsWith('0000') || !Number.isInteger(dueDays) || dueDays < 1 || dueDays > 365) {
    throw new OnboardingError('invalid_input')
  }
  const date = await tx.query(`SELECT $1::date BETWEEN ${TODAY} - 90 AND ${TODAY} AS valid`, [hireFrom])
  if (date.rows[0]?.valid !== true) throw new OnboardingError('invalid_input')
  await checkCourse(tx, { orgId, courseVersionId })
  if (mode === 'preview') {
    const counts = await tx.query(`SELECT count(*) FILTER (WHERE ${HIRED})::int AS "eligibleCount",
        count(*) FILTER (WHERE u.hire_date IS NULL)::int AS "missingHireDateCount"
      ${CANDIDATES}`, [orgId, courseVersionId, hireFrom])
    return counts.rows[0]
  }
  const created = await tx.query(`INSERT INTO elearning_onboarding_rules
    (org_id, course_version_id, owner_id, hire_from, due_days, enabled)
    VALUES ($1,$2,$3,$4,$5,true) ON CONFLICT DO NOTHING`, [orgId, courseVersionId, actorId, hireFrom, dueDays])
  if (created.rowCount !== 1) throw new OnboardingError('conflict')
  return { ok: true }
}

export async function changeOnboardingState(tx: Tx, actor: Actor, courseVersionId: string, enabled: boolean) {
  const { orgId, actorId } = actor
  if (enabled) await checkCourse(tx, { orgId, courseVersionId })
  // Explicit resume delegates future batches to the current administrator.
  const changed = await tx.query(`UPDATE elearning_onboarding_rules SET enabled = $3,
      owner_id = CASE WHEN $3 THEN $4 ELSE owner_id END, updated_at = clock_timestamp(),
      last_error = NULL
    WHERE org_id = $1 AND course_version_id = $2 AND enabled <> $3`, [orgId, courseVersionId, enabled, actorId])
  if (!changed.rowCount) throw new OnboardingError('conflict')
  return { ok: true }
}

async function verifyOwner(tx: Tx, orgId: string, actorId: string) {
  if (!await isActiveElearningMember(tx, orgId, actorId)) throw new OnboardingError('owner_unavailable')
  const account = await tx.query('SELECT role FROM users WHERE id = $1', [actorId])
  const access = strictGuardLookups(tx.query.bind(tx))
  if (account.rows[0]?.role !== 'admin' && !await access.isAdmin(actorId)
      && !await access.hasPermission(actorId, 'elearning:admin')) throw new OnboardingError('owner_unavailable')
}

export type OnboardingPlan = RuleKey & { ownerId: string; userIds: string[] }

// Plan without row locks. The HTTP session reader declares these people
// alongside the caller, in one ordered set. Recheck the subset after locking.
export async function planOnboardingBatch(tx: Tx, key: RuleKey): Promise<OnboardingPlan | null> {
  const params = [key.orgId, key.courseVersionId]
  const rule = (await tx.query(`SELECT owner_id, to_char(hire_from, 'YYYY-MM-DD') AS hire_from
    FROM elearning_onboarding_rules WHERE org_id = $1 AND course_version_id = $2 AND enabled`, params)).rows[0]
  if (!rule) return null
  const candidates = await tx.query(`SELECT u.id ${CANDIDATES} AND ${HIRED}
    ORDER BY u.hire_date, u.id LIMIT 50`, [...params, rule.hire_from])
  return { ...key, ownerId: String(rule.owner_id), userIds: candidates.rows.map(row => String(row.id)) }
}

// The rule row serializes manual runs, timers on different hosts, and pause.
// The roster, normal assignment, batch link and inbox commit or roll back as one.
export async function runOnboardingBatch(tx: Tx, key: OnboardingPlan, scheduled = false) {
  const { orgId, courseVersionId } = key
  const params = [orgId, courseVersionId]
  await verifyOwner(tx, orgId, key.ownerId)
  // Background work does not pass through the HTTP installation guard. Hold
  // the active installation through commit so a disable cannot race a send.
  const app = await tx.query(`SELECT 1 ${ACTIVE_APP} AND app.tenant_id = $1 FOR SHARE OF app`, [orgId])
  if (app.rows.length !== 1) throw new OnboardingError('unavailable')
  const rule = (await tx.query(`SELECT owner_id, to_char(hire_from, 'YYYY-MM-DD') AS hire_from,
      now() + due_days * interval '24 hours' AS deadline
    FROM elearning_onboarding_rules WHERE org_id = $1 AND course_version_id = $2
      AND ${scheduled ? DUE : 'enabled'} FOR UPDATE${scheduled ? ' SKIP LOCKED' : ''}`, params)).rows[0]
  if (!rule || rule.owner_id !== key.ownerId) {
    if (scheduled) return { assignedCount: 0 }
    throw new OnboardingError('conflict')
  }
  const actorId = key.ownerId
  await checkCourse(tx, key)
  const candidates = await tx.query(`SELECT u.id ${CANDIDATES} AND ${HIRED}
    AND u.id = ANY($4::text[]) ORDER BY u.id FOR SHARE OF u, m`, [...params, rule.hire_from, key.userIds])
  const userIds = candidates.rows.map(row => String(row.id))
  if (userIds.length) {
    const digest = createHash('sha256').update(JSON.stringify([orgId, courseVersionId, [...userIds].sort()])).digest('hex')
    const result = await assignElearningBatch({
      query: tx.query.bind(tx),
      transaction: handler => handler(tx),
    }, {
      orgId, actorId, courseVersionId, sourceKey: `onboarding:v1:${digest}`,
      deadline: rule.deadline as Date,
      rules: userIds.map(subjectRef => ({ subjectType: 'user', subjectRef })),
    })
    if (result.duplicate || result.memberCount !== userIds.length) throw new OnboardingError('conflict')
    await tx.query(`INSERT INTO elearning_onboarding_batches(org_id, course_version_id, assignment_id)
      VALUES ($1,$2,$3)`, [...params, result.assignmentId])
    await notifyElearningOnboarding(tx, { orgId, actorId, userIds, assignmentId: result.assignmentId })
  }
  await tx.query(`UPDATE elearning_onboarding_rules SET last_run_at = clock_timestamp(), last_error = NULL
    WHERE org_id = $1 AND course_version_id = $2`, params)
  return { assignedCount: userIds.length }
}

export async function runDueElearningOnboarding(db: ElearningBatchAssignmentDb, env = process.env): Promise<void> {
  if (!isElearningOnboardingEnabled(env)) return
  const due = await db.query(`SELECT org_id, course_version_id, owner_id, updated_at::text AS revision
    FROM elearning_onboarding_rules r WHERE ${DUE}
      AND EXISTS (SELECT 1 ${ACTIVE_APP} AND app.tenant_id = r.org_id)
    ORDER BY last_run_at NULLS FIRST, org_id, course_version_id LIMIT 100`)
  for (const row of due.rows) {
    if (!isElearningOnboardingEnabled(env)) return
    const key = { orgId: String(row.org_id), courseVersionId: String(row.course_version_id) }
    try {
      await db.transaction(async tx => {
        const plan = await planOnboardingBatch(tx, key)
        if (!plan || plan.ownerId !== row.owner_id) return
        await declareUserAccess(tx, { shared: [plan.ownerId, ...plan.userIds] })
        await runOnboardingBatch(tx, plan, true)
      })
    } catch (error) {
      // A stale failure must not overwrite a newer run or a pause/resume.
      const code = error instanceof OnboardingError && ['owner_unavailable', 'course_unavailable'].includes(error.code)
        ? error.code : 'unavailable'
      await db.query(`UPDATE elearning_onboarding_rules SET last_run_at = clock_timestamp(), last_error = $3
        WHERE org_id = $1 AND course_version_id = $2 AND updated_at = $4::timestamptz AND ${DUE}`,
      [key.orgId, key.courseVersionId, code, row.revision])
    }
  }
}

import { createHash, randomUUID } from 'node:crypto'
import { declareUserAccess } from '../auth/user-access-lock'
import { createLogger } from '../core/logger'
import { isElearningOnboardingEnabled } from '../elearning/onboarding-flag'
import { runOnboardingFollowups, verifyOnboardingOwner } from './elearning-onboarding-followup'
import { listOnboardingCertificates, issueOnboardingCertificates } from './elearning-onboarding-certificates'
import { isActiveElearningMember } from './elearning-active-member'
import { assignElearningBatch, type ElearningBatchAssignmentDb, type ElearningBatchAssignmentQueryable as Tx } from './elearning-batch-assignment'
import { readElearningAppInstallation } from './elearning-app-installation'
import { normalizeElearningNotificationTimestamp } from './elearning-notification-delivery'
import { isElearningNotificationDispatchEnabled } from './elearning-notification-dispatch'
import { notifyElearningOnboarding } from './elearning-onboarding-inbox'
import { ACTIVE_ORG_LOCK, CAN_OPEN_LEARNING, CANONICAL_USER_ID, HR_DEPARTMENT, HR_POSITION } from './elearning-onboarding-access'
import { isElearningCreditSurfaceEnabled } from './elearning-credit-ledger'

type Actor = { orgId: string; actorId: string }
type RuleKey = { orgId: string; courseVersionId: string }
type RuleInput = {
  courseVersionId: string
  hireFrom: string
  dueDays: number
  additionalCourseVersionIds?: string[]
  planTitle?: string
  department?: string
  position?: string
  workType?: string
  reminderDays?: number
  extraAttempts?: number
  certificateKey?: string
}
export class OnboardingError extends Error {
  constructor(readonly code: 'invalid_input' | 'not_found' | 'conflict' | 'course_unavailable' | 'owner_unavailable' | 'credit_rule_required' | 'unavailable') {
    super(code)
  }
}

const logger = createLogger('elearning-onboarding')
const TODAY = `(now() AT TIME ZONE 'Asia/Shanghai')::date`
// Only the composite video+exam publisher writes this receipt. Don't pick a
// draft, a superseded version or a withdrawn course.
const PUBLISHED_COURSES = `FROM elearning_course_publish_requests p
  JOIN elearning_courses c ON c.org_id = p.org_id AND c.id = p.course_id
  JOIN elearning_course_versions v ON v.org_id = c.org_id AND v.course_id = c.id
    AND v.id = p.course_version_id AND v.id = c.active_version_id
  JOIN elearning_course_version_items video ON video.org_id = v.org_id AND video.course_version_id = v.id
    AND video.id = p.video_item_id AND video.item_type = 'video'
  JOIN elearning_media media ON media.org_id = v.org_id AND media.id = video.media_id
  JOIN elearning_exams e ON e.org_id = p.org_id AND e.id = p.exam_id
  WHERE p.org_id = $1 AND c.status = 'active' AND v.status = 'published'
    AND media.status = 'ready'
    AND (e.status = 'retired' OR (e.status = 'published'
      AND (e.window_starts_at IS NULL OR e.window_starts_at <= clock_timestamp())))`
// The exam's end is immutable. Already-earned completions must still be
// processed, including when an administrator takes over a paused rule.
const EXAM_CLOSED = `(e.status = 'retired' OR (e.window_ends_at IS NOT NULL AND e.window_ends_at <= clock_timestamp()))`
const COURSES = `${PUBLISHED_COURSES} AND NOT ${EXAM_CLOSED}`
const COMPLETION_ONLY = `EXISTS (SELECT 1 ${PUBLISHED_COURSES} AND v.id = r.course_version_id AND ${EXAM_CLOSED})`

// hire_date belongs to the account. A second active organization makes that
// date ambiguous. Never infer hire from account creation or directory sync.
const PEOPLE = `FROM users u JOIN user_orgs m ON m.user_id = u.id AND m.org_id = $1
  LEFT JOIN elearning_onboarding_profiles profile ON profile.org_id = m.org_id AND profile.user_id = u.id
  WHERE m.is_active AND u.is_active AND u.activation_status = 'activated'
    AND u.deleted_at IS NULL AND u.purged_at IS NULL AND u.role <> 'disabled'
    AND ${CANONICAL_USER_ID}
    AND NOT EXISTS (SELECT 1 FROM user_orgs other WHERE other.user_id = u.id
                    AND other.is_active AND other.org_id <> m.org_id)`
// EXISTS counts a person once even when several courses remain to be assigned.
const CANDIDATES = `${PEOPLE}
    AND ($4::text IS NULL OR ${HR_DEPARTMENT} = $4)
    AND ($5::text IS NULL OR ${HR_POSITION} = $5)
    AND ($6::text IS NULL OR profile.work_type = $6)
    AND EXISTS (SELECT 1 FROM unnest($2::uuid[]) AS wanted(version)
      WHERE NOT EXISTS (SELECT 1 FROM elearning_assignment_members prior
        WHERE prior.org_id = m.org_id AND prior.course_version_id = wanted.version AND prior.user_id = u.id))`
const HIRED = `u.hire_date BETWEEN $3::date AND ${TODAY}`
const ACTIVE_APP = `FROM platform_app_instances app
  JOIN orgs tenant ON tenant.org_id = app.tenant_id AND tenant.status = 'active'
  WHERE app.tenant_id = app.workspace_id AND app.app_id = 'elearning' AND app.plugin_id = 'plugin-elearning'
    AND app.instance_key = 'primary' AND app.status = 'active'
    AND jsonb_typeof(app.config_json->'notificationsEnabled') = 'boolean'`
const DUE = `enabled AND (last_run_at IS NULL OR last_run_at < date_bin(
  '5 minutes', now(), timestamptz '2000-01-01 00:00:00+00'))`

async function checkCourse(tx: Tx, { orgId, courseVersionId }: RuleKey, allowCompletionOnly = false) {
  const { rows } = await tx.query(`SELECT ${EXAM_CLOSED} AS closed ${PUBLISHED_COURSES}
    AND v.id = $2 FOR SHARE OF c, v, e, media`, [orgId, courseVersionId])
  if (rows.length !== 1 || (rows[0].closed && !allowCompletionOnly)) throw new OnboardingError('course_unavailable')
  return { completionOnly: rows[0].closed === true }
}

// With incentives enabled the grading transaction must also award pass_exam.
// Don't send new hires to an exam that rolls back every passing submission.
async function missingCreditRule(tx: Tx, orgId: string, env: NodeJS.ProcessEnv) {
  if (!isElearningCreditSurfaceEnabled(env)) return false
  const active = await tx.query(`SELECT 1 FROM elearning_credit_rules
    WHERE org_id = $1 AND behavior = 'pass_exam' AND status = 'active' FOR SHARE`, [orgId])
  return active.rows.length !== 1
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
       r.plan_key AS "planKey", r.plan_title AS "planTitle", r.department, r.position,
       r.work_type AS "workType", r.reminder_days AS "reminderDays", r.extra_attempts AS "extraAttempts",
       r.certificate_key AS "certificateKey",
       to_char(r.hire_from, 'YYYY-MM-DD') AS "hireFrom", r.due_days AS "dueDays",
       ${COMPLETION_ONLY} AS "completionOnly", r.last_run_at AS "lastRunAt",
       coalesce(r.last_error, CASE WHEN r.followup_failure_id IS NOT NULL THEN 'unavailable' END) AS "lastError",
       (SELECT count(*)::int FROM elearning_onboarding_batches b
          JOIN elearning_assignment_members m ON m.org_id = b.org_id AND m.assignment_id = b.assignment_id
         WHERE b.org_id = r.org_id AND b.course_version_id = r.course_version_id) AS "assignedCount"
    FROM elearning_onboarding_rules r
    JOIN elearning_course_versions v ON v.org_id = r.org_id AND v.id = r.course_version_id
    WHERE r.org_id = $1 ORDER BY r.created_at DESC, v.id`, [orgId])
  const choices = await tx.query(`SELECT
      ARRAY(SELECT DISTINCT ${HR_DEPARTMENT} ${PEOPLE} AND ${HR_DEPARTMENT} IS NOT NULL ORDER BY 1 LIMIT 500) AS departments,
      ARRAY(SELECT DISTINCT ${HR_POSITION} ${PEOPLE} AND ${HR_POSITION} IS NOT NULL ORDER BY 1 LIMIT 500) AS positions,
      ARRAY(SELECT DISTINCT profile.work_type ${PEOPLE} AND profile.work_type IS NOT NULL ORDER BY 1 LIMIT 500) AS "workTypes"`,
  [orgId])
  const certificates = await listOnboardingCertificates(tx, orgId, env)
  return { today: clock.rows[0].today, courses: courses.rows, rules: rules.rows, options: choices.rows[0],
    certificates, creditRuleMissing: await missingCreditRule(tx, orgId, env), notifications: { inbox, dingTalk } }
}

function label(value: unknown, limit = 80) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > limit || /\p{Cc}/u.test(value)) {
    throw new OnboardingError('invalid_input')
  }
  return value.trim()
}

export async function setOnboardingWorkType(tx: Tx, { orgId }: Actor, userId: string, value: unknown) {
  const workType = value === '' ? null : label(value)
  if (!await isActiveElearningMember(tx, orgId, userId)) throw new OnboardingError('not_found')
  if (workType === null) {
    await tx.query('DELETE FROM elearning_onboarding_profiles WHERE org_id = $1 AND user_id = $2', [orgId, userId])
  } else {
    await tx.query(`INSERT INTO elearning_onboarding_profiles(org_id, user_id, work_type)
      VALUES ($1,$2,$3) ON CONFLICT (org_id, user_id) DO UPDATE SET work_type = excluded.work_type`, [orgId, userId, workType])
  }
  return { ok: true }
}

export async function configureOnboarding(
  tx: Tx, actor: Actor, input: RuleInput, mode: 'preview' | 'create', env: NodeJS.ProcessEnv,
) {
  const { orgId, actorId } = actor
  const { courseVersionId, hireFrom, dueDays, reminderDays = 1, extraAttempts = 1 } = input
  const versions = [courseVersionId, ...(input.additionalCourseVersionIds ?? [])].sort()
  const title = input.planTitle === undefined ? null : label(input.planTitle)
  const filters = [
    input.department === undefined ? null : label(input.department, 100),
    input.position === undefined ? null : label(input.position, 100),
    input.workType === undefined ? null : label(input.workType),
  ]
  if (versions.length > 10 || new Set(versions).size !== versions.length || (versions.length > 1 && !title)
      || !Number.isInteger(reminderDays) || reminderDays < 1 || reminderDays > 30
      || !Number.isInteger(extraAttempts) || extraAttempts < 0 || extraAttempts > 3) {
    throw new OnboardingError('invalid_input')
  }
  const certificateKey = input.certificateKey === undefined ? null : label(input.certificateKey, 512)
  if (certificateKey && !(await listOnboardingCertificates(tx, orgId, env)).some(c => c.key === certificateKey)) {
    throw new OnboardingError('invalid_input')
  }
  if (typeof hireFrom !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(hireFrom)
      || !Number.isFinite(Date.parse(hireFrom)) || new Date(hireFrom).toISOString().slice(0, 10) !== hireFrom
      || hireFrom.startsWith('0000') || !Number.isInteger(dueDays) || dueDays < 1 || dueDays > 365) {
    throw new OnboardingError('invalid_input')
  }
  const date = await tx.query(`SELECT $1::date BETWEEN ${TODAY} - 90 AND ${TODAY} AS valid`, [hireFrom])
  if (date.rows[0]?.valid !== true) throw new OnboardingError('invalid_input')
  for (const id of versions) await checkCourse(tx, { orgId, courseVersionId: id })
  if (mode === 'preview') {
    const counts = await tx.query(`SELECT count(*) FILTER (WHERE hired AND has_access)::int AS "eligibleCount",
        count(*) FILTER (WHERE hired AND NOT has_access)::int AS "missingLearningAccessCount",
        count(*) FILTER (WHERE hired AND has_access AND prior_assignment)::int AS "priorAssignmentCount",
        count(*) FILTER (WHERE hire_date IS NULL)::int AS "missingHireDateCount"
      FROM (SELECT u.hire_date, ${HIRED} AS hired, ${CAN_OPEN_LEARNING} AS has_access,
          cardinality($2::uuid[]) > 1 AND EXISTS (SELECT 1 FROM elearning_assignment_members previous
            WHERE previous.org_id = m.org_id AND previous.user_id = u.id
              AND previous.course_version_id = ANY($2::uuid[])) AS prior_assignment
        ${CANDIDATES}) candidates`,
    [orgId, versions, hireFrom, ...filters])
    // A single-course preview excludes all prior assignments by definition.
    const { priorAssignmentCount, ...people } = counts.rows[0]
    return versions.length > 1 ? { ...people, priorAssignmentCount } : people
  }
  if (await missingCreditRule(tx, orgId, env)) throw new OnboardingError('credit_rule_required')
  const created = await tx.query(`INSERT INTO elearning_onboarding_rules
    (org_id, course_version_id, owner_id, hire_from, due_days, enabled, plan_key, plan_title,
     department, position, work_type, reminder_days, extra_attempts, certificate_key)
    SELECT $1, version, $3, $4, $5, true, $6, $7, $8, $9, $10, $11, $12, $13
      FROM unnest($2::uuid[]) AS wanted(version) ORDER BY version ON CONFLICT DO NOTHING`,
  [orgId, versions, actorId, hireFrom, dueDays, randomUUID(), title, ...filters, reminderDays, extraAttempts, certificateKey])
  if (created.rowCount !== versions.length) throw new OnboardingError('conflict')
  return { ok: true }
}

export async function changeOnboardingState(tx: Tx, actor: Actor, courseVersionId: string, enabled: boolean, env: NodeJS.ProcessEnv) {
  const { orgId, actorId } = actor
  if (enabled) {
    const { completionOnly } = await checkCourse(tx, { orgId, courseVersionId }, true)
    if (!completionOnly && await missingCreditRule(tx, orgId, env)) throw new OnboardingError('credit_rule_required')
  }
  // Explicit resume delegates future batches to the current administrator.
  const changed = await tx.query(`UPDATE elearning_onboarding_rules SET enabled = $3,
      followup_failure_notified = CASE WHEN $3 AND owner_id IS DISTINCT FROM $4
        THEN false ELSE followup_failure_notified END,
      owner_id = CASE WHEN $3 THEN $4 ELSE owner_id END, updated_at = clock_timestamp(),
      last_error = NULL
    WHERE org_id = $1 AND course_version_id = $2 AND enabled <> $3`, [orgId, courseVersionId, enabled, actorId])
  if (!changed.rowCount) throw new OnboardingError('conflict')
  return { ok: true }
}

export type OnboardingPlan = RuleKey & { ownerId: string; userIds: string[] }

// Plan without row locks. The HTTP session reader declares these people
// alongside the caller, in one ordered set. Recheck the subset after locking.
export async function planOnboardingBatch(tx: Tx, key: RuleKey): Promise<OnboardingPlan | null> {
  const params = [key.orgId, key.courseVersionId]
  const rule = (await tx.query(`SELECT owner_id, department, position, work_type,
      to_char(hire_from, 'YYYY-MM-DD') AS hire_from, ${COMPLETION_ONLY} AS completion_only
    FROM elearning_onboarding_rules r WHERE org_id = $1 AND course_version_id = $2 AND enabled`, params)).rows[0]
  if (!rule) return null
  if (rule.completion_only) return { ...key, ownerId: String(rule.owner_id), userIds: [] }
  const candidates = await tx.query(`SELECT u.id ${CANDIDATES} AND ${HIRED} AND ${CAN_OPEN_LEARNING}
    ORDER BY u.hire_date, u.id LIMIT 50`, [key.orgId, [key.courseVersionId], rule.hire_from, rule.department, rule.position, rule.work_type])
  return { ...key, ownerId: String(rule.owner_id), userIds: candidates.rows.map(row => String(row.id)) }
}

// The rule row serializes manual runs, timers on different hosts, and pause.
// The roster, normal assignment, batch link and inbox commit or roll back as one.
export async function runOnboardingBatch(tx: Tx, key: OnboardingPlan, scheduled = false, env = process.env) {
  const { orgId, courseVersionId } = key
  const params = [orgId, courseVersionId]
  if (!await verifyOnboardingOwner(tx, orgId, key.ownerId)) throw new OnboardingError('owner_unavailable')
  // Background work does not pass through the HTTP installation guard. Hold
  // the active installation through commit so a disable cannot race a send.
  const app = await tx.query(`SELECT 1 ${ACTIVE_APP} AND app.tenant_id = $1 FOR SHARE OF app, tenant`, [orgId])
  if (scheduled && !app.rows.length) return { assignedCount: 0 }
  if (app.rows.length !== 1) throw new OnboardingError('unavailable')
  // All assignment writers hold this version FOR SHARE. Wait for earlier
  // writers before the separate READ COMMITTED roster recheck below. Take
  // the version before the rule, as exam starts and rule resumes do.
  if (key.userIds.length) {
    await tx.query(`SELECT 1 FROM elearning_course_versions
      WHERE org_id = $1 AND id = $2 FOR NO KEY UPDATE`, params)
  }
  const rule = (await tx.query(`SELECT owner_id, department, position, work_type, to_char(hire_from, 'YYYY-MM-DD') AS hire_from,
      now() + due_days * interval '24 hours' AS deadline
    FROM elearning_onboarding_rules WHERE org_id = $1 AND course_version_id = $2
      AND ${scheduled ? DUE : 'enabled'} FOR UPDATE SKIP LOCKED`, params)).rows[0]
  if (!rule || rule.owner_id !== key.ownerId) {
    if (scheduled) return { assignedCount: 0 }
    throw new OnboardingError('conflict')
  }
  const actorId = key.ownerId
  const { completionOnly } = await checkCourse(tx, key, scheduled)
  if (completionOnly) {
    await tx.query(`UPDATE elearning_onboarding_rules SET last_run_at = clock_timestamp(), last_error = NULL
      WHERE org_id = $1 AND course_version_id = $2`, params)
    return { assignedCount: 0 }
  }
  if (await missingCreditRule(tx, orgId, env)) throw new OnboardingError('credit_rule_required')
  if (rule.work_type) {
    await tx.query(`SELECT user_id FROM elearning_onboarding_profiles
      WHERE org_id = $1 AND user_id = ANY($2::text[]) ORDER BY user_id FOR SHARE`, [orgId, key.userIds])
  }
  const candidates = await tx.query(`SELECT u.id ${CANDIDATES} AND ${HIRED} AND ${CAN_OPEN_LEARNING}
    AND u.id = ANY($7::text[]) ORDER BY u.id FOR SHARE OF u, m`,
  [orgId, [courseVersionId], rule.hire_from, rule.department, rule.position, rule.work_type, key.userIds])
  const userIds = candidates.rows.map(row => String(row.id))
  if (userIds.length) {
    if (userIds.some(id => !id || id !== id.trim())) throw new OnboardingError('conflict')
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
    // Check identity as well as cardinality before linking or notifying a batch.
    const actual = await tx.query(`SELECT user_id FROM elearning_assignment_members
      WHERE org_id = $1 AND assignment_id = $2`, [orgId, result.assignmentId])
    const assigned = new Set(actual.rows.map(row => row.user_id))
    if (assigned.size !== userIds.length || userIds.some(id => !assigned.has(id))) throw new OnboardingError('conflict')
    // Waiting for assignment and member locks may have crossed the end of
    // the immutable exam window. Roll back the entire batch in that case.
    await checkCourse(tx, key)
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
  const due = await db.query(`SELECT org_id, course_version_id, owner_id, certificate_key, updated_at::text AS revision
    FROM elearning_onboarding_rules r WHERE ${DUE}
      AND EXISTS (SELECT 1 ${ACTIVE_APP} AND app.tenant_id = r.org_id)
    ORDER BY last_run_at NULLS FIRST, org_id, course_version_id LIMIT 100`)
  for (const row of due.rows) {
    if (!isElearningOnboardingEnabled(env)) return
    const key = { orgId: String(row.org_id), courseVersionId: String(row.course_version_id) }
    try {
      await db.transaction(async tx => {
        // A concurrent manual assignment may commit while we wait on the
        // course version. The roster recheck needs a fresh statement snapshot.
        await tx.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
        const plan = await planOnboardingBatch(tx, key)
        if (!plan || plan.ownerId !== row.owner_id) return
        await declareUserAccess(tx, { shared: [plan.ownerId, ...plan.userIds] })
        await runOnboardingBatch(tx, plan, true, env)
      })
    } catch (error) {
      // A stale failure must not overwrite a newer run or a pause/resume.
      const code = error instanceof OnboardingError && ['owner_unavailable', 'course_unavailable'].includes(error.code)
        ? error.code : 'unavailable'
      await db.query(`UPDATE elearning_onboarding_rules SET last_run_at = clock_timestamp(), last_error = $3
        WHERE org_id = $1 AND course_version_id = $2 AND updated_at = $4::timestamptz AND ${DUE} AND ${ACTIVE_ORG_LOCK}`,
      [key.orgId, key.courseVersionId, code, row.revision])
    }
    // Separate commits keep a transient receipt/notification failure from
    // undoing a real assignment. Failed work remains eligible next tick.
    if (!isElearningOnboardingEnabled(env)) return
    // Report certificate errors to the owner without marking an otherwise
    // usable course unavailable to learners during the reminder scan.
    let certificateFailureRevision: string | undefined
    if (row.certificate_key) {
      try { await issueOnboardingCertificates(db, key, env) } catch { certificateFailureRevision = String(row.revision) }
    }
    if (certificateFailureRevision) {
      await db.query(`UPDATE elearning_onboarding_rules SET last_error = 'unavailable'
        WHERE org_id = $1 AND course_version_id = $2 AND updated_at = $3::timestamptz
          AND enabled AND last_error IS NULL AND ${ACTIVE_ORG_LOCK}`, [key.orgId, key.courseVersionId, row.revision])
    }
    try { await runOnboardingFollowups(db, key, certificateFailureRevision, env) } catch {
      // Follow-up incidents have their own durable alert and retry path. Keep
      // the ordinary rule error independent so other rules continue running.
      logger.warn('elearning_onboarding_followup_failed')
    }
  }
}

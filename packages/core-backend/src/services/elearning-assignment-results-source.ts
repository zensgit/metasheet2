import {
  assertElearningUsersWithinAdminScope,
  authorizeElearningObjectAction,
  ElearningAdminAccessError,
  lockElearningAdminAuthorization,
} from './elearning-admin-access'
import { loadAssignmentOperationTarget, type ElearningAdminOperationQueryable } from './elearning-admin-operations'
import { ElearningAssignmentLifecycleError } from './elearning-assignment-lifecycle'

export interface ElearningAssignmentResultContext {
  orgId: string
  actorId: string
  isGlobalAdmin: boolean
  canExportExamResults: boolean
  assignmentId: string
}

const COURSE_PROGRESS = ['not_started', 'in_progress', 'completed'] as const
const EXAM_STATUS = [
  'not_started', 'started', 'pending_grading', 'unpublished', 'expired', 'passed', 'failed',
] as const

export interface ElearningAssignmentResultRow {
  userId: string
  learnerName: string
  departmentName: string | null
  courseVersionTitle: string
  assignedAt: string
  assignmentStatus: 'assigned' | 'revoked'
  courseProgress: (typeof COURSE_PROGRESS)[number]
  examStatus: (typeof EXAM_STATUS)[number] | null
  score: number | null
  maxScore: number | null
  completedAt: string | null
}

export interface ElearningAssignmentResultSnapshot {
  assignmentId: string
  courseVersionId: string
  courseVersionTitle: string
  assignedAt: string
  rows: ElearningAssignmentResultRow[]
}

/**
 * Caller owns the READ COMMITTED transaction, obtains identity from the signed
 * session and enforces the assignment route's write/admin RBAC. Keep the
 * authorization locks through destination read/write. Roster identities are
 * append-only. A saved person outside the authoritative roster is corruption.
 */
export async function authorizeElearningAssignmentResultsInTransaction(
  tx: ElearningAdminOperationQueryable,
  input: ElearningAssignmentResultContext,
  storedUserIds: readonly string[] = [],
): Promise<readonly string[]> {
  if (!/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input.assignmentId)) {
    throw new ElearningAssignmentLifecycleError('invalid_input')
  }
  const target = await loadAssignmentOperationTarget(tx, input)
  if (!target) throw new ElearningAssignmentLifecycleError('not_found')
  const access = { ...input, object: target.object, action: 'track' as const }
  await lockElearningAdminAuthorization(tx, access)
  await authorizeElearningObjectAction(tx, access)
  await assertElearningUsersWithinAdminScope(tx, { ...input, userIds: target.userIds })
  if (!input.canExportExamResults) {
    // Check the pinned version even before the first submission, including when reopening a snapshot.
    const { rows } = await tx.query(
      `SELECT 1 FROM elearning_assignments a
         JOIN elearning_course_version_items i ON i.org_id = a.org_id AND i.course_version_id = a.course_version_id
        WHERE a.org_id = $1 AND a.id = $2 AND i.item_type = 'exam' LIMIT 1`,
      [input.orgId, input.assignmentId],
    )
    if (rows.length) throw new ElearningAdminAccessError('forbidden')
  }
  const roster = new Set(target.userIds)
  if (storedUserIds.some((userId) => !roster.has(userId))) {
    throw new ElearningAdminAccessError('forbidden')
  }
  return target.userIds
}

// Attainment is shared across assignments of a pinned version. Course completion
// uses each required item's first completion/pass, while a score sums the latest
// attempt for EACH exam only after every latest grade is published. Graded + graded_at
// is the result publication fact used by elearning-notification-events. Question
// correctness disclosure governs the separate exam review surface. No answers,
// preliminary scores, or question-level records are selected for the export.
// Both report readers supply one pinned version (selected) and a unique
// roster. Keep the completion and score publication rules identical.
const RESULT_ROLLUP = `items AS (
  SELECT i.* FROM selected s
    JOIN elearning_course_version_items i ON i.org_id = s.org_id AND i.course_version_id = s.course_version_id
), requirements AS (
  SELECT count(*) AS item_count, count(*) FILTER (WHERE item_type = 'exam') AS exam_count
    FROM items
), content_activity AS (
  SELECT e.user_id, i.id AS item_id, e.completed_at
    FROM items i
    JOIN elearning_completion_evidence e
      ON e.org_id = i.org_id AND e.course_version_id = i.course_version_id
     AND e.course_version_item_id = i.id AND e.item_type = i.item_type
    JOIN roster r ON r.user_id = e.user_id
   WHERE i.item_type IN ('video', 'article', 'external_link')
   UNION ALL
  SELECT p.user_id, i.id, NULL::timestamptz
    FROM items i
    JOIN elearning_progress p
      ON p.org_id = i.org_id AND p.course_version_id = i.course_version_id AND p.course_version_item_id = i.id
    JOIN roster r ON r.user_id = p.user_id
   WHERE i.item_type = 'video'
), content_rollup AS (
  SELECT user_id, count(DISTINCT item_id) AS touched,
         count(DISTINCT item_id) FILTER (WHERE completed_at IS NOT NULL) AS completed,
         max(completed_at) AS completed_at
    FROM content_activity GROUP BY user_id
), latest_exam AS (
  SELECT DISTINCT ON (a.user_id, i.id)
         a.user_id, a.status, a.passed, a.auto_score + a.manual_score AS earned,
         a.total_score AS maximum,
         (a.status = 'graded' AND a.graded_at IS NOT NULL AND s.course_status <> 'withdrawn'
          AND exam.status IN ('published', 'retired')) AS published,
         min(a.graded_at) FILTER (WHERE a.status = 'graded' AND a.passed IS TRUE)
           OVER (PARTITION BY a.user_id, i.id) AS first_pass
    FROM selected s
    JOIN items i ON i.item_type = 'exam'
    JOIN elearning_exams exam ON exam.org_id = i.org_id AND exam.id = i.exam_id
    JOIN elearning_exam_attempts a
      ON a.org_id = i.org_id AND a.course_version_id = i.course_version_id
     AND a.course_version_item_id = i.id AND a.exam_id = i.exam_id
    JOIN roster r ON r.user_id = a.user_id
   ORDER BY a.user_id, i.id, a.attempt_no DESC, a.id DESC
), exam_rollup AS (
  SELECT user_id, count(*) AS touched, count(first_pass) AS completed,
         max(first_pass) AS completed_at, count(*) FILTER (WHERE published) AS finalized,
         bool_and(passed IS TRUE) AS all_passed,
         bool_or(status = 'graded' AND NOT published) AS unpublished,
         bool_or(status IN ('submitted', 'awaiting_manual')) AS pending,
         bool_or(status = 'started') AS started, bool_or(status = 'expired') AS expired,
         sum(earned) FILTER (WHERE published) AS earned,
         sum(maximum) FILTER (WHERE published) AS maximum
    FROM latest_exam GROUP BY user_id
), states AS (
  SELECT r.*, s.title, s.course_version_id, s.created_at, req.item_count,
         CASE WHEN req.item_count > 0 AND coalesce(cs.completed, 0) + coalesce(es.completed, 0) = req.item_count
                THEN 'completed'
              WHEN coalesce(cs.touched, 0) + coalesce(es.touched, 0) > 0 THEN 'in_progress'
              ELSE 'not_started' END AS course_progress,
         greatest(cs.completed_at, es.completed_at) AS last_completed_at,
         CASE WHEN req.exam_count = 0 THEN NULL
              WHEN es.touched IS NULL THEN 'not_started'
              WHEN es.unpublished THEN 'unpublished'
              WHEN es.pending THEN 'pending_grading'
              WHEN es.started THEN 'started'
              WHEN es.expired THEN 'expired'
              WHEN es.finalized < req.exam_count THEN 'started'
              WHEN es.all_passed THEN 'passed' ELSE 'failed' END AS exam_status,
         CASE WHEN es.finalized = req.exam_count THEN es.earned END AS score,
         CASE WHEN es.finalized = req.exam_count THEN es.maximum END AS max_score
    FROM roster r CROSS JOIN selected s CROSS JOIN requirements req
    LEFT JOIN content_rollup cs ON cs.user_id = r.user_id
    LEFT JOIN exam_rollup es ON es.user_id = r.user_id
)`

const RESULTS_SQL = `/* elearning-assignment-results:rows */
WITH selected AS (
  SELECT a.org_id, a.id, a.course_version_id, a.created_at, v.title, c.status AS course_status
    FROM elearning_assignments a
    JOIN elearning_course_versions v ON v.org_id = a.org_id AND v.id = a.course_version_id
    JOIN elearning_courses c ON c.org_id = v.org_id AND c.id = v.course_id
   WHERE a.org_id = $1 AND a.id = $2
), roster AS (
  SELECT m.user_id, m.assigned_at, m.revoked_at
    FROM selected s
    JOIN elearning_assignment_members m
      ON m.org_id = s.org_id AND m.assignment_id = s.id AND m.course_version_id = s.course_version_id
),
${RESULT_ROLLUP}
SELECT st.*, coalesce(nullif(btrim(u.name), ''), st.user_id) AS learner_name, d.department_name,
       CASE WHEN st.course_progress = 'completed' THEN st.last_completed_at END AS completed_at
  FROM states st
  LEFT JOIN user_orgs membership ON membership.user_id = st.user_id AND membership.org_id = $1
                                AND membership.is_active IS TRUE
  LEFT JOIN users u ON u.id = membership.user_id AND u.is_active IS TRUE
  LEFT JOIN LATERAL (
    SELECT string_agg(DISTINCT dep.name, '、' ORDER BY dep.name) AS department_name
      FROM directory_account_links link
      JOIN directory_accounts account ON account.id = link.directory_account_id AND account.is_active IS TRUE
      JOIN directory_integrations integration
        ON integration.id = account.integration_id AND integration.org_id = $1 AND integration.status = 'active'
      JOIN directory_account_departments ad ON ad.directory_account_id = account.id
      JOIN directory_departments dep
        ON dep.id = ad.directory_department_id AND dep.integration_id = integration.id AND dep.is_active IS TRUE
     WHERE link.local_user_id = u.id AND link.link_status = 'linked'
  ) d ON TRUE
 ORDER BY st.user_id`

function invalidResult(): never {
  throw new ElearningAssignmentLifecycleError('unavailable')
}

function textValue(value: unknown): string {
  return typeof value === 'string' && value.trim() !== '' ? value : invalidResult()
}

function timestamp(value: unknown): string {
  const date = value instanceof Date ? value : new Date(textValue(value))
  return Number.isFinite(date.getTime()) ? date.toISOString() : invalidResult()
}

function score(value: unknown): number | null {
  if (value == null) return null
  const number = typeof value === 'number' ? value : Number(textValue(value))
  return Number.isFinite(number) && number >= 0 ? number : invalidResult()
}

function enumValue<T extends string>(choices: readonly T[], value: unknown): T {
  return choices.find((choice) => choice === value) ?? invalidResult()
}

export async function readElearningAssignmentResultsInTransaction(
  tx: ElearningAdminOperationQueryable,
  input: ElearningAssignmentResultContext,
): Promise<ElearningAssignmentResultSnapshot> {
  const authorizedUsers = new Set(await authorizeElearningAssignmentResultsInTransaction(tx, input))
  const { rows } = await tx.query(RESULTS_SQL, [input.orgId, input.assignmentId])
  const first = rows[0]
  if (!first || rows.length !== authorizedUsers.size || Number(first.item_count) < 1) invalidResult()
  return {
    assignmentId: input.assignmentId,
    courseVersionId: textValue(first.course_version_id),
    courseVersionTitle: textValue(first.title),
    assignedAt: timestamp(first.created_at),
    rows: rows.map((row): ElearningAssignmentResultRow => {
      const userId = textValue(row.user_id)
      if (!authorizedUsers.delete(userId)) invalidResult()
      return {
        userId,
        learnerName: textValue(row.learner_name),
        departmentName: row.department_name == null ? null : textValue(row.department_name),
        courseVersionTitle: textValue(row.title),
        assignedAt: timestamp(row.assigned_at),
        assignmentStatus: row.revoked_at == null ? 'assigned' : 'revoked',
        courseProgress: enumValue(COURSE_PROGRESS, row.course_progress),
        examStatus: row.exam_status == null ? null : enumValue(EXAM_STATUS, row.exam_status),
        score: score(row.score),
        maxScore: score(row.max_score),
        completedAt: row.completed_at == null ? null : timestamp(row.completed_at),
      }
    }),
  }
}

// Organization-wide training administrators only. A batch is linked by a
// composite FK, never guessed from an opaque, caller-provided source key.
export async function readOnboardingRecords(
  tx: ElearningAdminOperationQueryable,
  input: Omit<ElearningAssignmentResultContext, 'assignmentId'> & { courseVersionId: string; offset: number },
) {
  if (!input.isGlobalAdmin || !input.canExportExamResults) throw new ElearningAdminAccessError('forbidden')
  const { rows } = await tx.query(`WITH selected AS (
      SELECT v.org_id, v.id AS course_version_id, v.title, v.created_at, c.status AS course_status
      FROM elearning_onboarding_rules rule
      JOIN elearning_course_versions v ON v.org_id = rule.org_id AND v.id = rule.course_version_id
      JOIN elearning_courses c ON c.org_id = v.org_id AND c.id = v.course_id
      WHERE rule.org_id = $1 AND rule.course_version_id = $2
    ), roster AS (
      SELECT m.user_id, m.assigned_at, m.revoked_at, a.deadline
      FROM elearning_onboarding_batches b
      JOIN elearning_assignments a ON a.org_id = b.org_id AND a.id = b.assignment_id
      JOIN elearning_assignment_members m ON m.org_id = a.org_id AND m.assignment_id = a.id
      WHERE b.org_id = $1 AND b.course_version_id = $2
      ORDER BY m.assigned_at, m.user_id LIMIT 51 OFFSET $3
    ), ${RESULT_ROLLUP}
    SELECT st.*, coalesce(nullif(btrim(u.name), ''), st.user_id) AS learner_name,
      (SELECT count(*)::int
         FROM elearning_exam_attempts att
         JOIN elearning_course_publish_requests pub
           ON pub.org_id = att.org_id AND pub.course_version_id = att.course_version_id
          AND pub.exam_item_id = att.course_version_item_id AND pub.exam_id = att.exam_id
        WHERE att.org_id = $1 AND att.course_version_id = $2 AND att.user_id = st.user_id
          AND att.expired_at IS NOT NULL AND att.started_at >= st.assigned_at) AS timed_out_attempts
    FROM states st
    LEFT JOIN user_orgs m ON m.org_id = $1 AND m.user_id = st.user_id AND m.is_active
    LEFT JOIN users u ON u.id = m.user_id AND u.is_active
    ORDER BY st.assigned_at, st.user_id`, [input.orgId, input.courseVersionId, input.offset])
  return {
    hasMore: rows.length > 50,
    rows: rows.slice(0, 50).map(row => ({
      userId: textValue(row.user_id),
      learnerName: textValue(row.learner_name),
      assignedAt: timestamp(row.assigned_at),
      deadline: timestamp(row.deadline),
      timedOutAttempts: row.timed_out_attempts as number,
      assignmentStatus: row.revoked_at == null ? 'assigned' : 'revoked',
      courseProgress: enumValue(COURSE_PROGRESS, row.course_progress),
      examStatus: row.exam_status == null ? null : enumValue(EXAM_STATUS, row.exam_status),
      score: score(row.score),
      maxScore: score(row.max_score),
      completedAt: row.course_progress === 'completed' ? timestamp(row.last_completed_at) : null,
    })),
  }
}

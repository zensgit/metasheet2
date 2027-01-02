import { createHash } from 'node:crypto'

import { buildXlsxBuffer, type XlsxModule } from '../multitable/xlsx-service'
import { lockGradeTable, openGradeTable, parseGradeChange } from './elearning-grade-workspace'
import { isActiveElearningMember } from './elearning-active-member'
import { ElearningAdminAccessError } from './elearning-admin-access'
import {
  SCOPE_ATTEMPT_FILTER,
  SCOPE_CTE,
  withAuthorizedRead,
  type ElearningManualGradingReadDb,
  type ElearningManualGradingReadQueryable,
} from './elearning-manual-grading-read'

const LIMIT = 5000
const STATUSES = ['graded', 'awaiting_manual']

// Course counts, downloads and private grids must use the same visibility predicate.
const VISIBLE_ATTEMPTS = `
  FROM elearning_exam_attempts a
  JOIN elearning_course_versions v ON v.org_id = a.org_id AND v.id = a.course_version_id
  JOIN elearning_exams e ON e.org_id = a.org_id AND e.id = a.exam_id
  JOIN user_orgs m ON m.org_id = a.org_id AND m.user_id = a.user_id AND m.is_active
  JOIN users learner ON learner.id = m.user_id AND learner.is_active AND learner.deleted_at IS NULL
 WHERE a.org_id = $1 AND a.status = ANY($3::text[])
   AND ${SCOPE_ATTEMPT_FILTER}`

const COURSE_LIST = `${SCOPE_CTE}
SELECT v.id AS "courseVersionId", v.title, v.version, count(*)::int AS "attemptCount",
       (SELECT t.id FROM elearning_private_grade_tables t
         WHERE t.org_id = $1 AND t.owner_id = $4 AND t.course_version_id = v.id) AS "privateTableId"
${VISIBLE_ATTEMPTS}
 GROUP BY v.id, v.title, v.version
 ORDER BY v.title, v.version DESC, v.id`

// One snapshot keeps a course in exactly one list even as submissions or access change.
const COURSES_WITH_REVOCATIONS = `WITH visible AS (${COURSE_LIST})
SELECT * FROM visible
UNION ALL
SELECT v.id, v.title, v.version, 0, t.id
  FROM elearning_private_grade_tables t
  JOIN elearning_course_versions v ON v.org_id = t.org_id AND v.id = t.course_version_id
 WHERE t.org_id = $1 AND t.owner_id = $4
   AND EXISTS (SELECT 1 FROM elearning_grade_table_members m WHERE m.org_id = t.org_id AND m.table_id = t.id)
   AND NOT EXISTS (SELECT 1 FROM visible WHERE "courseVersionId" = v.id)
 ORDER BY title, version DESC, "courseVersionId"`

const GRADES = `, scope_snapshot AS (
  SELECT count(*)::int AS scope_count,
         encode(digest(string_agg(department_id::text, ',' ORDER BY department_id), 'sha256'), 'hex') AS scope_digest
    FROM (SELECT DISTINCT department_id FROM allowed_departments) departments
)
SELECT a.id AS "attemptId", v.title, v.version, e.title AS "examTitle",
       coalesce(nullif(btrim(learner.name), ''), '—') AS "learnerName",
       a.attempt_no AS "attemptNo", a.submitted_at AS "submittedAt", a.status, a.passed,
       a.auto_score::float8 AS "autoScore", a.total_score::float8 AS "paperMaxScore",
       CASE WHEN a.status = 'graded' THEN a.manual_score::float8 END AS "manualScore",
       CASE WHEN a.status = 'graded' THEN (a.auto_score + a.manual_score)::float8 END AS "earnedScore",
       (SELECT scope_count FROM scope_snapshot) AS scope_count,
       (SELECT scope_digest FROM scope_snapshot) AS scope_digest
${VISIBLE_ATTEMPTS}
   AND v.id = $4::uuid
 ORDER BY a.submitted_at DESC, a.id DESC
 LIMIT ${LIMIT + 1}`

interface GradeRow {
  attemptId: string
  title: string
  version: number
  examTitle: string
  learnerName: string
  attemptNo: number
  submittedAt: Date
  status: 'graded' | 'awaiting_manual'
  passed: boolean | null
  autoScore: number
  manualScore: number | null
  earnedScore: number | null
  paperMaxScore: number | null
  scope_count: number
  scope_digest: string | null
}

export class GradebookLimitError extends Error {}

// Restrict the expanded live tree to departments present when the owner invited this member.
function gradeScope(orgId: string, scope: string | null, versionId: string, departments?: string[]) {
  const params = [orgId, scope, STATUSES, versionId]
  if (!departments) return { cte: SCOPE_CTE, params }
  return {
    cte: `WITH allowed_departments AS (${SCOPE_CTE}
      SELECT * FROM allowed_departments WHERE department_id = ANY($5::uuid[]))`,
    params: [...params, departments],
  }
}

export async function hasGradeSubmissions(
  tx: ElearningManualGradingReadQueryable, orgId: string, scope: string | null, versionId: string,
  departments?: string[],
) {
  const { cte, params } = gradeScope(orgId, scope, versionId, departments)
  const result = await tx.query(`${cte} SELECT 1 ${VISIBLE_ATTEMPTS} AND v.id = $4::uuid LIMIT 1`, params)
  return result.rows.length > 0
}

export async function readGradeRows(
  tx: ElearningManualGradingReadQueryable, orgId: string, scope: string | null, versionId: string,
  departments?: string[],
) {
  const { cte, params } = gradeScope(orgId, scope, versionId, departments)
  const result = await tx.query(cte + GRADES, params)
  const rows = result.rows as unknown as GradeRow[]
  const first = rows[0]
  if (!first) throw new ElearningAdminAccessError('not_found')
  if (rows.length > LIMIT) throw new GradebookLimitError()
  const items = rows.map(row => ({
    learnerName: row.learnerName, examTitle: row.examTitle, attemptNo: row.attemptNo,
    submittedAt: row.submittedAt.toISOString(), status: row.status,
    autoScore: row.autoScore, manualScore: row.manualScore,
    earnedScore: row.earnedScore, paperMaxScore: row.paperMaxScore, passed: row.passed,
  }))
  return { rows, first, items }
}

export type GradebookRequest =
  | { kind: 'courses'; includeRevocable?: boolean }
  | { kind: 'table'; tableId: string }
  | { kind: 'edit'; tableId: string; body: unknown }
  | { kind: 'results' | 'export' | 'saveTable'; versionId: string }

export async function readElearningGradebook(
  db: ElearningManualGradingReadDb,
  input: { actorId: string; orgId: string; isGlobalAdmin: boolean },
  request: GradebookRequest,
) {
  const change = request.kind === 'edit' ? parseGradeChange(request.body) : undefined
  return withAuthorizedRead(db, input, async (tx, scopeActorId) => {
    if (!await isActiveElearningMember(tx, input.orgId, input.actorId)) {
      throw new ElearningAdminAccessError('forbidden')
    }
    const params = [input.orgId, scopeActorId, STATUSES]
    if (request.kind === 'courses') {
      const sql = request.includeRevocable ? COURSES_WITH_REVOCATIONS : COURSE_LIST
      const { rows } = await tx.query(sql, [...params, input.actorId])
      const items = []
      const revocable = []
      for (const { courseVersionId, title, version, attemptCount, privateTableId } of rows) {
        if (attemptCount === 0) revocable.push({ courseVersionId, title, version, privateTableId })
        else items.push({ courseVersionId, title, version, attemptCount, privateTableId })
      }
      return revocable.length ? { items, revocable } : { items }
    }

    const owner = [input.orgId, input.actorId]
    const tableId = 'tableId' in request ? request.tableId : undefined
    const definition = tableId
      ? await lockGradeTable(tx, input.orgId, input.actorId, tableId, Boolean(change))
      : undefined
    const versionId = 'versionId' in request ? request.versionId : definition?.course_version_id
    if (!versionId) throw new ElearningAdminAccessError('not_found')
    const { first, rows, items } = await readGradeRows(tx, input.orgId, scopeActorId, versionId)
    const scope = scopeActorId
      ? { kind: 'departments', count: first.scope_count, digest: first.scope_digest }
      : { kind: 'organization' }
    if (request.kind === 'saveTable') {
      const key = [...owner, versionId]
      const saved = await tx.query(
        `INSERT INTO elearning_private_grade_tables (org_id, owner_id, course_version_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (org_id, owner_id, course_version_id) DO NOTHING RETURNING id`, key,
      )
      const tableId = saved.rows[0]?.id ?? (await tx.query(
        `SELECT id FROM elearning_private_grade_tables
          WHERE org_id = $1 AND owner_id = $2 AND course_version_id = $3`, key,
      )).rows[0]?.id
      if (typeof tableId !== 'string') throw new ElearningAdminAccessError('not_found')
      if (saved.rowCount === 1) {
        const audit = await tx.query(
          `INSERT INTO audit_logs
             (event_type, event_category, resource_type, resource_id, action, action_details, user_name, org_id, org_attribution)
           VALUES ('elearning.gradebook.create_table', 'elearning', 'course_version', $1, 'create', $2::jsonb, $3, $4, 'org')`,
          [versionId, JSON.stringify({ orgId: input.orgId, scope, rowCount: rows.length }), input.actorId, input.orgId],
        )
        if (audit.rowCount !== 1) throw new Error('audit_failed')
      }
      return { tableId }
    }

    if (request.kind === 'results') return { items }
    if (tableId && definition) {
      const visible = items.map((item, i) => ({ ...item, attemptId: rows[i].attemptId }))
      return openGradeTable(tx, { ...input, tableId }, definition, visible, change)
    }

    const xlsx = await import('xlsx') as unknown as XlsxModule
    const file = buildXlsxBuffer(xlsx, {
      sheetName: '成绩',
      headers: ['姓名', '课程', '版本', '考试', '第几次', '提交时间（UTC）', '客观分', '人工分', '得分', '满分', '状态', '是否通过'],
      rows: items.map(row => [
        row.learnerName, first.title, first.version, row.examTitle, row.attemptNo, row.submittedAt,
        row.autoScore, row.manualScore, row.earnedScore, row.paperMaxScore,
        row.status === 'graded' ? '已阅卷' : '待阅卷',
        row.passed === null ? '' : row.passed ? '通过' : '未通过',
      ]),
    })
    const audit = await tx.query(
      `INSERT INTO audit_logs
         (event_type, event_category, resource_type, resource_id, action, action_details, user_name, org_id, org_attribution)
       VALUES ('elearning.gradebook.export', 'elearning', 'course_version', $1, 'export', $2::jsonb, $3, $4, 'org')`,
      [versionId, JSON.stringify({
        orgId: input.orgId, scope,
        statuses: STATUSES, rowCount: items.length,
        sha256: createHash('sha256').update(file).digest('hex'),
        expiresAt: new Date().toISOString(),
      }), input.actorId, input.orgId],
    )
    if (audit.rowCount !== 1) throw new Error('audit_failed')
    return { file }
  })
}

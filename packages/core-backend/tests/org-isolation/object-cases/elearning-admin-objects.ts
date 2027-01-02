/**
 * MX-28, the administrator's side: the learning center's objects in each organization, made through the server's own
 * endpoints by someone of that organization. Directory departments, media and exam attempts have no endpoint that does
 * without a provider, a file store or a whole learning run, so their rows are written the way the server stores them.
 *
 * Everyone who asks holds `elearning:admin`, the code every route of these rows asks for (or accepts): a refusal can only
 * come from the organization.
 */
import { randomUUID } from 'node:crypto'
import type { ActorKey, MultiOrgFixture, ObjectSet } from '../../helpers/multi-org-fixture'

export const orgOf = (fx: MultiOrgFixture, set: ObjectSet): string => (set === 'b' ? fx.orgs.b : fx.orgs.a)
export const makerOf = (set: ObjectSet): ActorKey => (set === 'a' ? 'aMember' : set === 'b' ? 'bMember' : 'moved')
/** A member of the set's organization who is taught, assigned, paid credits and awarded certificates. */
export const learnerOf = (fx: MultiOrgFixture, set: ObjectSet): string => fx.users[set === 'b' ? 'bMember' : 'aMember']
/** A member of the organization the actor is signed in to by the time the requests are made. */
export const ownMember = (fx: MultiOrgFixture, actor: ActorKey): string =>
  fx.users[actor === 'aAdmin' || actor === 'aMember' ? 'aMember' : 'bMember']
export const markerOf = (fx: MultiOrgFixture, set: ObjectSet): string => fx.objects[set].marker

const memo = new WeakMap<MultiOrgFixture, Map<string, Promise<unknown>>>()
function once<T>(fx: MultiOrgFixture, key: string, make: () => Promise<T>): Promise<T> {
  const map = memo.get(fx) ?? new Map<string, Promise<unknown>>()
  memo.set(fx, map)
  const found = map.get(key) ?? make()
  map.set(key, found)
  return found as Promise<T>
}

export async function post(fx: MultiOrgFixture, actor: ActorKey, url: string, body?: unknown, method = 'POST'): Promise<any> {
  const reply = await fx.call(actor, method, url, { body })
  if (reply.status < 200 || reply.status >= 300) {
    throw new Error(`preparing: ${method} ${url} as ${actor} -> ${reply.status} ${reply.text.slice(0, 600)}`)
  }
  return reply.data
}

const titleName = (fx: MultiOrgFixture, set: ObjectSet): string => `${markerOf(fx, set)}-title`

/** Once per fixture: the permission, the application in both organizations, and each organization's title list. */
export function setUp(fx: MultiOrgFixture): Promise<void> {
  return once(fx, 'setUp', async () => {
    await fx.db.query("INSERT INTO permissions (code, name) VALUES ('elearning:admin', 'elearning:admin') ON CONFLICT DO NOTHING")
    await fx.db.query("INSERT INTO roles (id, name) VALUES ('s3_el_admin', 's3_el_admin') ON CONFLICT DO NOTHING")
    await fx.db.query(`INSERT INTO role_permissions (role_id, permission_code) VALUES ('s3_el_admin', 'elearning:admin')
      ON CONFLICT DO NOTHING`)
    for (const actor of ['aMember', 'bMember', 'moved'] as const) {
      await fx.db.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 's3_el_admin') ON CONFLICT DO NOTHING", [fx.users[actor]])
    }
    for (const org of [fx.orgs.a, fx.orgs.b]) {
      await fx.db.query(`INSERT INTO platform_app_instances (tenant_id, workspace_id, app_id, plugin_id, project_id, status, config_json)
        VALUES ($1, $1, 'elearning', 'plugin-elearning', $1, 'active', '{"notificationsEnabled":false}')
        ON CONFLICT (workspace_id, app_id, instance_key) DO UPDATE SET status = 'active'`, [org])
    }
    // One snapshot is an organization's whole list: the moved person's title stands beside the others of `a`.
    await post(fx, 'aAdmin', '/api/elearning/admin/credit-titles', {
      requestId: randomUUID(),
      titles: [{ id: 's3a', name: titleName(fx, 'a'), threshold: 1 }, { id: 's3m', name: titleName(fx, 'mover'), threshold: 2 }],
    })
    await post(fx, 'bAdmin', '/api/elearning/admin/credit-titles', {
      requestId: randomUUID(), titles: [{ id: 's3b', name: titleName(fx, 'b'), threshold: 1 }],
    })
  })
}

let serial = 0
const named = (fx: MultiOrgFixture, set: ObjectSet, kind: string): string => `${markerOf(fx, set)}-${kind}-${serial += 1}`

export async function department(fx: MultiOrgFixture, set: ObjectSet): Promise<string> {
  await setUp(fx)
  const integration = fx.objects[set === 'b' ? 'b' : 'a'].ids.integration!
  const { rows } = await fx.db.query(`INSERT INTO directory_departments (integration_id, provider, external_department_id, name)
    VALUES ($1, 'dingtalk', $2, $3) RETURNING id`, [integration, randomUUID(), named(fx, set, 'department')])
  return rows[0].id as string
}

export const LEARNING_DAY = '2026-08-30'
export const PERIOD = `periodStart=${LEARNING_DAY}T00:00:00.000Z&periodEnd=2026-08-31T00:00:00.000Z`

/** The day's figures of that department, as the worker leaves them. */
export async function dailyStats(fx: MultiOrgFixture, set: ObjectSet, departmentId: string): Promise<void> {
  await fx.db.query(`INSERT INTO elearning_stats_daily (org_id, directory_integration_id, directory_provider, department_id,
      dataset, stats_date, period_start, period_end, source_version, payload_digest, suppressed, min_group_size)
    SELECT $1, integration_id, provider, id, 'department_overview', $3::date, $4::timestamptz,
           $4::timestamptz + interval '1 day', '1', repeat('a', 64), true, 5
      FROM directory_departments WHERE id = $2`, [orgOf(fx, set), departmentId, LEARNING_DAY, `${LEARNING_DAY}T00:00:00Z`])
}

export async function questionBank(fx: MultiOrgFixture, set: ObjectSet): Promise<string> {
  await setUp(fx)
  return (await post(fx, makerOf(set), '/api/elearning/assessment/question-banks', { title: named(fx, set, 'bank') })).bankId
}

export const SINGLE_CHOICE = {
  questionType: 'single_choice', prompt: 'Pick one', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }],
  correctOptionIds: ['a'], points: 5,
}
const SHORT_ANSWER = { questionType: 'short_answer', prompt: 'Say why', options: [], correctOptionIds: [], points: 4 }

export interface Question { questionId: string; questionRevisionId: string }
export async function question(
  fx: MultiOrgFixture, set: ObjectSet, bankId: string, kind: 'choice' | 'short' = 'choice',
): Promise<Question> {
  const body = { question: { ...(kind === 'short' ? SHORT_ANSWER : SINGLE_CHOICE), prompt: named(fx, set, 'question') } }
  return post(fx, makerOf(set), `/api/elearning/assessment/question-banks/${bankId}/questions`, body)
}

export interface Paper { paperId: string; questions: Question[] }
/** A choice question, and unless the paper is to be objective, one that is marked by hand. */
export async function paper(fx: MultiOrgFixture, set: ObjectSet, kind: 'mixed' | 'objective' = 'mixed'): Promise<Paper> {
  const bankId = await questionBank(fx, set)
  const questions = [await question(fx, set, bankId, 'choice')]
  if (kind === 'mixed') questions.push(await question(fx, set, bankId, 'short'))
  const { paperId } = await post(fx, makerOf(set), '/api/elearning/assessment/papers', {
    title: named(fx, set, 'paper'),
    items: questions.map((one, index) => ({ questionRevisionId: one.questionRevisionId, points: index === 0 ? 5 : 4 })),
  })
  return { paperId, questions }
}

export const examBody = (paperId: string, title: string): Record<string, unknown> => ({
  paperId, title, passScore: 6, maxAttempts: 1, windowStartsAt: null, windowEndsAt: null, durationSeconds: null,
  shuffleQuestions: false, shuffleOptions: false, disclosurePolicy: 'no_review',
})
export interface Exam extends Paper { examId: string }
export async function exam(fx: MultiOrgFixture, set: ObjectSet): Promise<Exam> {
  const made = await paper(fx, set)
  const { examId } = await post(fx, makerOf(set), '/api/elearning/assessment/exams', examBody(made.paperId, named(fx, set, 'exam')))
  return { ...made, examId }
}

/** A ready video of the organization; there is no file behind it, and nothing here plays it. */
export async function media(fx: MultiOrgFixture, org: string, owner: string): Promise<string> {
  const id = randomUUID()
  await fx.db.query(`INSERT INTO elearning_media (id, org_id, storage_key, mime_type, magic_mime_type, size_bytes, sha256,
      duration_ms, status, created_by) VALUES ($1, $2, $3, 'video/mp4', 'video/mp4', 1024, repeat('b', 64), 10000, 'ready', $4)`,
  [id, org, randomUUID(), owner])
  return id
}

export async function contentRevision(fx: MultiOrgFixture, set: ObjectSet): Promise<string> {
  await setUp(fx)
  return (await post(fx, makerOf(set), '/api/elearning/admin/content-revisions', {
    requestId: randomUUID(), itemType: 'article', title: named(fx, set, 'article'), articleHtml: '<p>text</p>', externalUrl: null,
  })).contentRevisionId
}

export interface Course { courseId: string; courseVersionId: string }
export async function contentCourse(fx: MultiOrgFixture, set: ObjectSet): Promise<Course> {
  const revision = await contentRevision(fx, set)
  const data = await post(fx, makerOf(set), '/api/elearning/admin/courses/content/publish', {
    requestId: randomUUID(), title: named(fx, set, 'course'), items: [{ itemType: 'article', contentRevisionId: revision }],
  })
  return { courseId: data.courseId, courseVersionId: data.courseVersionId }
}

export interface Sat extends Course { exam: Exam; attemptId: string; shortRevisionId: string }
/** A course with the exam, and the learner's paper handed in and waiting for the hand-marked question. */
export async function sat(fx: MultiOrgFixture, set: ObjectSet): Promise<Sat> {
  const made = await exam(fx, set)
  const org = orgOf(fx, set)
  const mediaId = await media(fx, org, fx.users[makerOf(set)])
  const course = await post(fx, makerOf(set), '/api/elearning/courses/publish', {
    requestId: randomUUID(), title: named(fx, set, 'exam-course'), mediaId, existingExamId: made.examId,
  })
  const revisions = await fx.db.query(`SELECT id, question_id, question_type, prompt, options, answer_key, points, explanation
    FROM elearning_question_revisions WHERE org_id = $1 AND id = ANY($2::uuid[])`,
  [org, made.questions.map(one => one.questionRevisionId)])
  const questions = made.questions.map((one, index) => {
    const row = revisions.rows.find(found => found.id === one.questionRevisionId)!
    return {
      position: index + 1, questionRevisionId: row.id, questionId: row.question_id, questionType: row.question_type,
      prompt: row.prompt, options: row.options, points: Number(row.points), answerKey: row.answer_key, explanation: row.explanation,
    }
  })
  const [choice, short] = made.questions as [Question, Question]
  const snapshot = { domain: 'elearning.exam.paper.v1', version: 2, examId: made.examId, passScore: 6, questions }
  const attemptId = randomUUID()
  await fx.db.query(`INSERT INTO elearning_exam_attempts (id, org_id, exam_id, course_version_id, course_version_item_id,
      user_id, attempt_no, paper_snapshot, status) VALUES ($1, $2, $3, $4, $5, $6, 1, $7::jsonb, 'started')`,
  [attemptId, org, made.examId, course.courseVersionId, course.examItemId, learnerOf(fx, set), JSON.stringify(snapshot)])
  await fx.db.query(`UPDATE elearning_exam_attempts SET status = 'submitted', answers = $1::jsonb, submitted_at = clock_timestamp()
    WHERE org_id = $2 AND id = $3`,
  [JSON.stringify({ [choice.questionRevisionId]: ['a'], [short.questionRevisionId]: 'because' }), org, attemptId])
  await fx.db.query(`INSERT INTO elearning_grading_records (org_id, attempt_id, kind, score, max_score, details, grader_id)
    VALUES ($1, $2, 'auto', 5, 5, '{}'::jsonb, 'system:auto')`, [org, attemptId])
  await fx.db.query(`UPDATE elearning_exam_attempts SET status = 'awaiting_manual', auto_score = 5 WHERE org_id = $1 AND id = $2`,
    [org, attemptId])
  return {
    courseId: course.courseId, courseVersionId: course.courseVersionId, exam: made, attemptId,
    shortRevisionId: short.questionRevisionId,
  }
}

/** The maker's private grade table over such a course. */
export async function gradeTable(fx: MultiOrgFixture, set: ObjectSet): Promise<Sat & { tableId: string }> {
  const made = await sat(fx, set)
  const data = await post(fx, makerOf(set), `/api/elearning/admin/gradebook/${made.courseVersionId}/private-table`)
  return { ...made, tableId: data.tableId }
}

export interface Assigned extends Course { assignmentId: string; memberId: string }
export async function assigned(fx: MultiOrgFixture, set: ObjectSet): Promise<Assigned> {
  const course = await contentCourse(fx, set)
  const data = await post(fx, makerOf(set), '/api/elearning/assignments/direct', {
    targetUserId: learnerOf(fx, set), courseVersionId: course.courseVersionId, sourceKey: randomUUID(),
  })
  return { ...course, assignmentId: data.assignmentId, memberId: data.memberId }
}

export async function resultSheet(fx: MultiOrgFixture, set: ObjectSet): Promise<Assigned & { sheetId: string }> {
  const made = await assigned(fx, set)
  const data = await post(fx, makerOf(set), `/api/elearning/assignments/${made.assignmentId}/result-export`, { expectedMemberCount: 1 })
  return { ...made, sheetId: data.sheetId }
}

export const userRule = (userId: string): Array<Record<string, unknown>> => [{ subjectType: 'user', subjectRef: userId, includeChildren: false }]

export interface Plan extends Course { planId: string }
export async function plan(fx: MultiOrgFixture, set: ObjectSet): Promise<Plan> {
  const course = await contentCourse(fx, set)
  const { planId } = await post(fx, makerOf(set), '/api/elearning/training-plans/publish', {
    requestId: randomUUID(), title: named(fx, set, 'plan'), items: [{ courseVersionId: course.courseVersionId, required: true }],
  })
  return { ...course, planId }
}

export async function planAssigned(fx: MultiOrgFixture, set: ObjectSet): Promise<Plan & { planAssignmentId: string }> {
  const made = await plan(fx, set)
  const data = await post(fx, makerOf(set), `/api/elearning/training-plans/${made.planId}/assign`, {
    sourceKey: randomUUID(), rules: userRule(learnerOf(fx, set)),
  })
  return { ...made, planAssignmentId: data.planAssignmentId }
}

export async function certificate(fx: MultiOrgFixture, set: ObjectSet): Promise<string> {
  await setUp(fx)
  const certificateId = randomUUID()
  await post(fx, makerOf(set), '/api/elearning/admin/certificate-templates', {
    requestId: randomUUID(), certificateId, name: named(fx, set, 'certificate'), templateText: 'Well done', backgroundImageUrl: null,
  })
  return certificateId
}

/** A rule per set and behaviour: a second rule of one behaviour would take the first one's place. */
export function creditRule(fx: MultiOrgFixture, set: ObjectSet): Promise<string> {
  return once(fx, `creditRule ${set}`, async () => {
    await setUp(fx)
    const behavior = set === 'mover' ? 'complete_course' : 'pass_exam'
    return (await post(fx, makerOf(set), '/api/elearning/admin/credit-rules', {
      requestId: randomUUID(), behavior, points: 7, dailyCap: null, timeZone: 'Asia/Shanghai',
    })).ruleId
  })
}

export async function credited(fx: MultiOrgFixture, set: ObjectSet): Promise<string> {
  await setUp(fx)
  const userId = learnerOf(fx, set)
  await post(fx, makerOf(set), '/api/elearning/admin/credits/adjustments', {
    requestId: randomUUID(), userId, points: 3, reason: 'welcome',
  })
  return userId
}

export const exportBody = (departmentId: string): Record<string, unknown> => ({
  requestId: randomUUID(), departmentId,
  periodStart: `${LEARNING_DAY}T00:00:00.000Z`, periodEnd: '2026-08-31T00:00:00.000Z',
})

/** An export the maker asked for; `materialized` runs what the worker runs. */
export async function analyticsExport(fx: MultiOrgFixture, set: ObjectSet, materialized: boolean): Promise<string> {
  const departmentId = await department(fx, set)
  const { exportId } = await post(fx, makerOf(set), '/api/elearning/admin/analytics/exports', exportBody(departmentId))
  if (materialized) {
    const { materializeElearningAnalyticsExport } = await import('../../../src/services/elearning-analytics-export')
    const { poolManager } = await import('../../../src/integration/db/connection-pool')
    const result = await materializeElearningAnalyticsExport(poolManager.get() as never, { orgId: orgOf(fx, set), exportId })
    if (result.outcome !== 'materialized') throw new Error(`preparing: the export was not written: ${result.outcome}`)
  }
  return exportId
}

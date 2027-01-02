/**
 * MX-28, the administrator's and the author's side of the learning center: who reads and changes courses, scopes, plans,
 * assignments, question banks, exams, marking, grade tables, analytics, credits and certificates. See
 * elearning-admin-objects.ts for how the objects are made.
 */
import { randomUUID } from 'node:crypto'
import type { ActorKey, MultiOrgFixture, ObjectSet, Reply } from '../../helpers/multi-org-fixture'
import {
  LEARNING_DAY, PERIOD, SINGLE_CHOICE, analyticsExport, assigned, certificate, contentCourse, contentRevision, creditRule,
  credited, dailyStats, department, exam, examBody, exportBody, gradeTable, learnerOf, media, orgOf, ownMember,
  paper, plan, planAssigned, question, questionBank, resultSheet, sat, setUp, userRule,
} from './elearning-admin-objects'
import type { ObjectCases, ObjectRead, ObjectWrite, UrlOf } from './runner'

const E = '/api/elearning'
type Own = (fx: MultiOrgFixture, set: ObjectSet) => Promise<Record<string, string>>

/** Every case runs `setUp`: the application has to be enabled whatever it goes on to make. */
const nothing: Own = async (fx) => {
  await setUp(fx)
  return {}
}
const url = (make: (ids: Readonly<Record<string, string>>) => string, byId: boolean, closedQuery = false): UrlOf =>
  (_fx, _set, objects) => ({ url: make(objects.ids), byId, closedQuery })
const flat = (made: object): Record<string, string> =>
  Object.fromEntries(Object.entries(made).filter(([, value]) => typeof value === 'string')) as Record<string, string>

// ── Reads ────────────────────────────────────────────────────────────────────────────────────────────

/** A list of the caller's own organization: nothing in it names another one. */
const listOf = (path: string, objects: Own, closedQuery = true, shows?: ObjectRead['shows']): ObjectRead => ({
  url: url(() => path, false, closedQuery), objects, ...(shows ? { shows } : {}),
})
const mentions: ObjectRead['shows'] = (reply, objects) => Object.values(objects.ids).some(id => reply.text.includes(id))
const one = (make: (ids: Readonly<Record<string, string>>) => string, objects: Own, closedQuery = false): ObjectRead => ({
  url: url(make, true, closedQuery), objects, shows: mentions,
})
const shown: ObjectRead['shows'] = (reply, objects) => reply.text.includes(objects.ids.shown!)

/**
 * Only the person who asked for the thing may read it, whatever their organization: another one's member is turned away
 * for that already, which says nothing about organizations. The one who moved is the person it belongs to.
 */
const OWN_THING = { leaks: ['moved'] as const }

const aSat: Own = async (fx, set) => flat(await sat(fx, set))
const aTable: Own = async (fx, set) => flat(await gradeTable(fx, set))
const aCourse: Own = async (fx, set) => flat(await contentCourse(fx, set))
const anAssignment: Own = async (fx, set) => flat(await assigned(fx, set))
const aDepartment: Own = async (fx, set) => ({ department: await department(fx, set) })
/** A course of the set and one of its own people: both are the other organization's to whoever reaches across. */
const aCourseAndLearner: Own = async (fx, set) => ({ ...await aCourse(fx, set), learner: learnerOf(fx, set) })

export const ELEARNING_ADMIN_READS: Readonly<Record<string, ObjectRead>> = {
  [`GET ${E}/admin/analytics/departments/:departmentId`]:
    one(ids => `${E}/admin/analytics/departments/${ids.department}?${PERIOD}`, aDepartment, true),
  [`GET ${E}/admin/analytics/departments/:departmentId/daily/:statsDate`]:
    one(ids => `${E}/admin/analytics/departments/${ids.department}/daily/${LEARNING_DAY}`, async (fx, set) => {
      const made = await department(fx, set)
      await dailyStats(fx, set, made)
      return { department: made }
    }, true),
  [`GET ${E}/admin/analytics/exports/:exportId`]: {
    ...one(ids => `${E}/admin/analytics/exports/${ids.export}`,
      async (fx, set) => ({ export: await analyticsExport(fx, set, false) }), true),
    ...OWN_THING,
  },
  [`GET ${E}/admin/analytics/exports/:exportId/download`]: {
    ...one(ids => `${E}/admin/analytics/exports/${ids.export}/download`,
      async (fx, set) => ({ export: await analyticsExport(fx, set, true) }), true),
    ...OWN_THING,
  },
  [`GET ${E}/admin/assignees`]: listOf(`${E}/admin/assignees?limit=50`, async (fx, set) => {
    await setUp(fx)
    return { shown: `"id":"${learnerOf(fx, set)}"` }
  }, true, shown),
  [`GET ${E}/admin/certificate-templates`]:
    listOf(`${E}/admin/certificate-templates`, async (fx, set) => ({ certificate: await certificate(fx, set) }), false),
  [`GET ${E}/admin/credit-rules`]:
    listOf(`${E}/admin/credit-rules`, async (fx, set) => ({ shown: await creditRule(fx, set) }), false, shown),
  [`GET ${E}/admin/credit-titles`]: listOf(`${E}/admin/credit-titles`, nothing, false),
  [`GET ${E}/admin/credits/wallet`]:
    one(ids => `${E}/admin/credits/wallet?userId=${ids.learner}`, async (fx, set) => ({ learner: await credited(fx, set) }), true),
  [`GET ${E}/admin/gradebook/:courseVersionId`]: one(ids => `${E}/admin/gradebook/${ids.courseVersionId}`, aSat, true),
  [`GET ${E}/admin/gradebook/courses`]: listOf(`${E}/admin/gradebook/courses`, aSat),
  [`GET ${E}/admin/gradebook/private-tables/:tableId`]: {
    ...one(ids => `${E}/admin/gradebook/private-tables/${ids.tableId}`, aTable, true), ...OWN_THING,
  },
  [`GET ${E}/admin/gradebook/private-tables/:tableId/members`]: {
    ...one(ids => `${E}/admin/gradebook/private-tables/${ids.tableId}/members`, aTable, true), ...OWN_THING,
  },
  [`GET ${E}/admin/scope-courses`]: listOf(`${E}/admin/scope-courses?limit=50`, aCourse),
  [`GET ${E}/assessment/exams`]: listOf(`${E}/assessment/exams`, async (fx, set) => flat(await exam(fx, set))),
  [`GET ${E}/assessment/manual-grading/attempts`]: listOf(`${E}/assessment/manual-grading/attempts?pageSize=100`, aSat),
  [`GET ${E}/assessment/manual-grading/attempts/:attemptId`]:
    one(ids => `${E}/assessment/manual-grading/attempts/${ids.attemptId}`, aSat),
  [`GET ${E}/assessment/question-banks`]:
    listOf(`${E}/assessment/question-banks`, async (fx, set) => ({ bankId: await questionBank(fx, set) })),
  [`GET ${E}/assessment/question-banks/:bankId/questions`]:
    one(ids => `${E}/assessment/question-banks/${ids.bankId}/questions`, async (fx, set) => {
      const bankId = await questionBank(fx, set)
      await question(fx, set, bankId)
      return { bankId }
    }, true),
  [`GET ${E}/assignment-results/cohorts`]: listOf(`${E}/assignment-results/cohorts`, anAssignment),
  [`GET ${E}/assignment-results/exports/:sheetId`]: {
    ...one(ids => `${E}/assignment-results/exports/${ids.sheetId}`, async (fx, set) => flat(await resultSheet(fx, set))),
    ...OWN_THING,
  },
  [`GET ${E}/assignments/:assignmentId`]: one(ids => `${E}/assignments/${ids.assignmentId}`, anAssignment),
  [`GET ${E}/courses/:courseId/scope`]: one(ids => `${E}/courses/${ids.courseId}/scope`, aCourse, true),
  [`GET ${E}/courses/:courseId/scope/assignees`]: one(ids => `${E}/courses/${ids.courseId}/scope/assignees`, aCourse, true),
  [`GET ${E}/courses/:courseId/scope/options`]: one(ids => `${E}/courses/${ids.courseId}/scope/options?type=user`, aCourse, true),
  [`GET ${E}/training-plans/:planId`]:
    one(ids => `${E}/training-plans/${ids.planId}`, async (fx, set) => flat(await plan(fx, set))),
}

// ── Writes ───────────────────────────────────────────────────────────────────────────────────────────

const Q = 'SELECT to_jsonb(t) AS row FROM'
const rowsWhere = (table: string, column: string, id: string): ObjectWrite['state'] => objects =>
  [[`${Q} ${table} t WHERE t.${column}::text = $1`, objects.ids[id]]]
const ofOrg = (table: string): ObjectWrite['state'] => rowsWhere(table, 'org_id', 'orgRow')

const onObject = (
  write: Partial<ObjectWrite> & Pick<ObjectWrite, 'url' | 'objects' | 'state' | 'shows' | 'body'>,
): ObjectWrite => ({ owner: 'aAdmin', ...write })

const path = (make: (ids: Readonly<Record<string, string>>) => string, byId = true): UrlOf => url(make, byId)

/** Those who are not in `a`: asked about `a`'s rows. */
const OUTSIDERS = ['b', 'moved'] as const

/** A write that names nothing of anybody's: the other organization can only be named beside it; its rows must not move. */
const onOwnOrg = (
  route: string, table: string, body: Record<string, unknown> | (() => Record<string, unknown>),
  shows: ObjectWrite['shows'],
): ObjectWrite => ({
  names: 'nothing', owner: 'aAdmin', url: url(() => route, false), state: ofOrg(table), shows,
  // The administrator of `a` would only be writing into their own organization, where the control then writes.
  leaks: OUTSIDERS,
  objects: async (fx, set) => {
    await setUp(fx)
    return { orgRow: orgOf(fx, set) }
  },
  body: () => ({ requestId: randomUUID(), ...(typeof body === 'function' ? body() : body) }),
})

const unavailable = (reply: Reply): boolean => reply.status === 503 && reply.data?.error === 'unavailable'
const said = (status: number, code: string) => (reply: Reply): boolean => reply.status === status && reply.data?.error === code
const strictBody = { body: 'invalid_input' }
const strict = { query: 'invalid_input', body: 'invalid_input' }

const learner: Own = async (fx, set) => {
  await setUp(fx)
  return { learner: learnerOf(fx, set) }
}

export const ELEARNING_ADMIN_WRITES: Readonly<Record<string, ObjectWrite>> = {
  [`PATCH ${E}/admin/gradebook/private-tables/:tableId`]: onObject({
    url: path(ids => `${E}/admin/gradebook/private-tables/${ids.tableId}`), objects: aTable,
    leaks: ['moved'], owner: 'aMember', strictInput: strict,
    state: rowsWhere('elearning_private_grade_tables', 'id', 'tableId'),
    body: () => ({ revision: 0, op: 'addColumn', name: 's3-column', type: 'text' }),
    shows: rows => rows.some(row => JSON.stringify(row.columns).includes('s3-column')),
  }),
  [`PATCH ${E}/admin/gradebook/private-tables/:tableId/members`]: onObject({
    url: path(ids => `${E}/admin/gradebook/private-tables/${ids.tableId}/members`), objects: aTable,
    leaks: ['moved'], owner: 'aMember', strictInput: strict,
    state: rowsWhere('elearning_grade_table_members', 'table_id', 'tableId'),
    body: fx => ({ revision: 0, userId: fx.users.aAdmin, role: 'viewer' }),
    shows: (rows, sent) => rows.some(row => row.user_id === sent.userId),
  }),
  [`POST ${E}/admin/analytics/exports`]: onObject({
    url: path(() => `${E}/admin/analytics/exports`, false), objects: aDepartment,
    // A department that is not the organization's is answered 503, as one nobody has is.
    refusedAs: unavailable, strictInput: strictBody,
    state: rowsWhere('elearning_export_jobs', 'department_id', 'department'),
    body: (_fx, _set, objects) => exportBody(objects.ids.department!),
    shows: rows => rows.length > 0,
  }),
  [`POST ${E}/admin/certificate-issues`]: onObject({
    url: path(() => `${E}/admin/certificate-issues`, false),
    objects: async (fx, set) => ({ certificate: await certificate(fx, set), learner: learnerOf(fx, set) }),
    strictInput: strictBody,
    state: rowsWhere('elearning_certificate_issues', 'certificate_key', 'certificate'),
    body: (_fx, _set, objects) =>
      ({ requestId: randomUUID(), certificateId: objects.ids.certificate, userId: objects.ids.learner, parameters: {} }),
    shows: rows => rows.length > 0,
  }),
  // A certificate's key is the organization's own: sending another one's makes no revision of theirs.
  [`POST ${E}/admin/certificate-templates`]: {
    names: 'nothing', owner: 'aAdmin', url: url(() => `${E}/admin/certificate-templates`, false),
    objects: async (fx, set) => {
      const made = await certificate(fx, set)
      return { certificate: made, orgCertificate: `${orgOf(fx, set)}:${made}` }
    },
    state: objects => [[`${Q} elearning_certificate_revisions t WHERE t.org_id || ':' || t.certificate_key = $1`,
      objects.ids.orgCertificate]],
    body: (_fx, _set, objects) => ({
      requestId: randomUUID(), certificateId: objects.ids.certificate, name: 's3-renamed-certificate', templateText: 'Renamed',
      backgroundImageUrl: null,
    }),
    shows: rows => rows.some(row => row.name === 's3-renamed-certificate'),
  },
  [`POST ${E}/admin/content-revisions`]: onOwnOrg(`${E}/admin/content-revisions`, 'elearning_content_revisions',
    { itemType: 'article', title: 's3-written-article', articleHtml: '<p>s3</p>', externalUrl: null },
    rows => rows.some(row => row.title === 's3-written-article')),
  [`POST ${E}/admin/courses/content/publish`]: onObject({
    url: path(() => `${E}/admin/courses/content/publish`, false),
    objects: async (fx, set) => ({ revision: await contentRevision(fx, set) }),
    refusedAs: said(409, 'reference_unavailable'), strictInput: strictBody,
    state: rowsWhere('elearning_course_version_items', 'article_revision_id', 'revision'),
    body: (_fx, _set, objects) => ({
      requestId: randomUUID(), title: 's3-course-of-an-article', items: [{ itemType: 'article', contentRevisionId: objects.ids.revision }],
    }),
    shows: rows => rows.length > 0,
  }),
  [`POST ${E}/admin/credit-rules`]: onOwnOrg(`${E}/admin/credit-rules`, 'elearning_credit_rules',
    { behavior: 'login', points: 3, dailyCap: null, timeZone: 'Asia/Shanghai' },
    rows => rows.some(row => row.behavior === 'login')),
  [`POST ${E}/admin/credit-titles`]: onOwnOrg(`${E}/admin/credit-titles`, 'elearning_title_revision_rows',
    { titles: [{ id: 's3-new', name: 's3-new-title', threshold: 9 }] },
    rows => rows.some(row => row.name === 's3-new-title')),
  [`POST ${E}/admin/credits/adjustments`]: onObject({
    url: path(() => `${E}/admin/credits/adjustments`, false), objects: learner, strictInput: strictBody,
    state: rowsWhere('elearning_credit_adjustments', 'user_id', 'learner'),
    body: (_fx, _set, objects) => ({ requestId: randomUUID(), userId: objects.ids.learner, points: 5, reason: 's3-adjustment' }),
    shows: rows => rows.some(row => row.reason === 's3-adjustment'),
  }),
  [`POST ${E}/admin/practice-sets`]: onObject({
    url: path(() => `${E}/admin/practice-sets`, false),
    // Practice takes no hand-marked question.
    objects: async (fx, set) => ({ paperId: (await paper(fx, set, 'objective')).paperId }),
    // A paper that is not the organization's is answered 503, as one nobody has is.
    refusedAs: unavailable, strictInput: strictBody,
    state: rowsWhere('elearning_practice_sets', 'paper_id', 'paperId'),
    body: (_fx, _set, objects) => ({ requestId: randomUUID(), paperId: objects.ids.paperId, title: 's3-practice' }),
    shows: rows => rows.length > 0,
  }),
  [`POST ${E}/assessment/attempts/:attemptId/manual-grades`]: onObject({
    url: path(ids => `${E}/assessment/attempts/${ids.attemptId}/manual-grades`), objects: aSat, strictInput: strictBody,
    state: rowsWhere('elearning_grading_records', 'attempt_id', 'attemptId'),
    body: (_fx, _set, objects) =>
      ({ requestId: randomUUID(), questionRevisionId: objects.ids.shortRevisionId, score: 3, comment: null }),
    shows: rows => rows.some(row => row.kind === 'manual'),
  }),
  [`POST ${E}/assessment/exams`]: onObject({
    url: path(() => `${E}/assessment/exams`, false),
    objects: async (fx, set) => ({ paperId: (await paper(fx, set)).paperId }), strictInput: strictBody,
    state: rowsWhere('elearning_exams', 'paper_id', 'paperId'),
    body: (_fx, _set, objects) => examBody(objects.ids.paperId!, 's3-published-exam'),
    shows: rows => rows.some(row => row.title === 's3-published-exam'),
  }),
  [`POST ${E}/assessment/papers`]: onObject({
    url: path(() => `${E}/assessment/papers`, false),
    objects: async (fx, set) => ({ revision: (await question(fx, set, await questionBank(fx, set))).questionRevisionId }),
    strictInput: strictBody,
    state: rowsWhere('elearning_paper_questions', 'question_revision_id', 'revision'),
    body: (_fx, _set, objects) => ({ title: 's3-paper', items: [{ questionRevisionId: objects.ids.revision, points: 5 }] }),
    shows: rows => rows.length > 0,
  }),
  [`POST ${E}/assessment/question-banks`]: {
    names: 'nothing', owner: 'aAdmin', url: url(() => `${E}/assessment/question-banks`, false), leaks: OUTSIDERS,
    objects: async (fx, set) => {
      await setUp(fx)
      return { orgRow: orgOf(fx, set) }
    },
    state: ofOrg('elearning_question_banks'),
    body: () => ({ title: 's3-new-bank' }),
    shows: rows => rows.some(row => row.title === 's3-new-bank'),
  },
  [`POST ${E}/assessment/question-banks/:bankId/questions`]: onObject({
    url: path(ids => `${E}/assessment/question-banks/${ids.bankId}/questions`),
    objects: async (fx, set) => ({ bankId: await questionBank(fx, set) }), strictInput: strictBody,
    state: rowsWhere('elearning_questions', 'question_bank_id', 'bankId'),
    body: () => ({ question: SINGLE_CHOICE }),
    shows: rows => rows.length > 0,
  }),
  [`POST ${E}/assessment/questions/:questionId/revisions`]: onObject({
    url: path(ids => `${E}/assessment/questions/${ids.questionId}/revisions`),
    objects: async (fx, set) => ({ questionId: (await question(fx, set, await questionBank(fx, set))).questionId }),
    strictInput: strictBody,
    state: rowsWhere('elearning_question_revisions', 'question_id', 'questionId'),
    body: () => ({ question: { ...SINGLE_CHOICE, prompt: 's3-second-wording' } }),
    shows: rows => rows.some(row => row.prompt === 's3-second-wording'),
  }),
  [`POST ${E}/assignments/:assignmentId/result-export`]: onObject({
    url: path(ids => `${E}/assignments/${ids.assignmentId}/result-export`), objects: anAssignment, strictInput: strictBody,
    state: rowsWhere('elearning_assignment_result_sheets', 'assignment_id', 'assignmentId'),
    body: () => ({ expectedMemberCount: 1 }),
    shows: rows => rows.length > 0,
  }),
  [`POST ${E}/assignments/batch`]: onObject({
    url: path(() => `${E}/assignments/batch`, false), objects: aCourseAndLearner, strictInput: strictBody,
    state: rowsWhere('elearning_assignments', 'course_version_id', 'courseVersionId'),
    body: (_fx, _set, objects) =>
      ({ courseVersionId: objects.ids.courseVersionId, sourceKey: randomUUID(), rules: userRule(objects.ids.learner!) }),
    shows: rows => rows.length > 0,
  }),
  [`POST ${E}/assignments/direct`]: onObject({
    url: path(() => `${E}/assignments/direct`, false), objects: aCourseAndLearner, strictInput: strictBody,
    state: rowsWhere('elearning_assignments', 'course_version_id', 'courseVersionId'),
    body: (_fx, _set, objects) =>
      ({ targetUserId: objects.ids.learner, courseVersionId: objects.ids.courseVersionId, sourceKey: randomUUID() }),
    shows: rows => rows.length > 0,
  }),
  // The video is the caller's own, so that only the exam is theirs.
  [`POST ${E}/courses/publish`]: onObject({
    url: path(() => `${E}/courses/publish`, false),
    objects: async (fx, set) => ({ examId: (await exam(fx, set)).examId }),
    refusedAs: said(409, 'exam_unavailable'), strictInput: strictBody, keeps: ['mediaId'],
    state: rowsWhere('elearning_course_version_items', 'exam_id', 'examId'),
    body: async (fx, _set, objects, actor) => {
      const org = actor === 'aAdmin' || actor === 'aMember' ? fx.orgs.a : fx.orgs.b
      return {
        requestId: randomUUID(), title: 's3-course-of-an-exam', mediaId: await media(fx, org, ownMember(fx, actor)),
        existingExamId: objects.ids.examId,
      }
    },
    shows: rows => rows.length > 0,
  }),
  [`POST ${E}/training-plans/:planId/assign`]: onObject({
    url: path(ids => `${E}/training-plans/${ids.planId}/assign`),
    objects: async (fx, set) => ({ ...flat(await plan(fx, set)), learner: learnerOf(fx, set) }), strictInput: strictBody,
    state: rowsWhere('elearning_training_plan_assignments', 'training_plan_id', 'planId'),
    body: (_fx, _set, objects) => ({ sourceKey: randomUUID(), rules: userRule(objects.ids.learner!) }),
    shows: rows => rows.length > 0,
  }),
  [`POST ${E}/training-plans/publish`]: onObject({
    url: path(() => `${E}/training-plans/publish`, false), objects: aCourse,
    refusedAs: said(409, 'course_unavailable'), strictInput: strictBody,
    state: rowsWhere('elearning_training_plan_items', 'course_version_id', 'courseVersionId'),
    body: (_fx, _set, objects) => ({
      requestId: randomUUID(), title: 's3-plan', items: [{ courseVersionId: objects.ids.courseVersionId, required: true }],
    }),
    shows: rows => rows.length > 0,
  }),
  [`PUT ${E}/admin-scopes/:userId`]: onObject({
    url: path(ids => `${E}/admin-scopes/${ids.learner}`),
    objects: async (fx, set) => ({ department: await department(fx, set), learner: learnerOf(fx, set) }),
    strictInput: strictBody,
    state: rowsWhere('elearning_admin_scopes', 'directory_department_id', 'department'),
    body: (_fx, _set, objects) => ({ reason: 's3', scopes: [{ departmentId: objects.ids.department, includeChildren: false }] }),
    shows: rows => rows.length > 0,
  }),
  [`PUT ${E}/admin/portal`]: onOwnOrg(`${E}/admin/portal`, 'elearning_portal_revisions',
    { siteName: 's3-portal', tagline: null, bannerUrl: null, navigation: [] },
    rows => rows.some(row => row.site_name === 's3-portal')),
  [`PUT ${E}/assignments/:assignmentId/members/:memberId/revocation`]: onObject({
    url: path(ids => `${E}/assignments/${ids.assignmentId}/members/${ids.memberId}/revocation`), objects: anAssignment,
    strictInput: strictBody,
    state: rowsWhere('elearning_assignment_members', 'assignment_id', 'assignmentId'),
    body: () => ({ reason: 's3' }),
    shows: rows => rows.some(row => row.revoked_at !== null),
  }),
  [`PUT ${E}/courses/:courseId/collaborators/:userId`]: onObject({
    url: path(ids => `${E}/courses/${ids.courseId}/collaborators/${ids.learner}`),
    objects: async (fx, set) => ({ ...flat(await contentCourse(fx, set)), learner: learnerOf(fx, set) }),
    strictInput: strictBody,
    state: rowsWhere('elearning_object_acl', 'course_id', 'courseId'),
    body: () => ({ reason: 's3', actions: ['track'] }),
    shows: rows => rows.length > 0,
  }),
  [`PUT ${E}/courses/:courseId/scope`]: onObject({
    url: path(ids => `${E}/courses/${ids.courseId}/scope`), objects: aCourseAndLearner, strictInput: strictBody,
    state: rowsWhere('elearning_courses', 'id', 'courseId'),
    body: (_fx, _set, objects) => ({ reason: 's3', rules: userRule(objects.ids.learner!) }),
    shows: rows => rows.some(row => row.scope_id !== null),
  }),
  [`PUT ${E}/training-plan-assignments/:planAssignmentId/revocation`]: onObject({
    url: path(ids => `${E}/training-plan-assignments/${ids.planAssignmentId}/revocation`),
    objects: async (fx, set) => flat(await planAssigned(fx, set)), strictInput: strictBody,
    state: rowsWhere('elearning_training_plan_assignments', 'id', 'planAssignmentId'),
    body: () => ({ reason: 's3' }),
    shows: rows => rows.some(row => row.revoked_at !== null),
  }),
  [`PUT ${E}/training-plans/:planId/collaborators/:userId`]: onObject({
    url: path(ids => `${E}/training-plans/${ids.planId}/collaborators/${ids.learner}`),
    objects: async (fx, set) => ({ ...flat(await plan(fx, set)), learner: learnerOf(fx, set) }),
    strictInput: strictBody,
    state: rowsWhere('elearning_object_acl', 'training_plan_id', 'planId'),
    body: () => ({ reason: 's3', actions: ['track'] }),
    shows: rows => rows.length > 0,
  }),
}

export const ELEARNING_ADMIN_CASES: ObjectCases = { reads: ELEARNING_ADMIN_READS, writes: ELEARNING_ADMIN_WRITES }

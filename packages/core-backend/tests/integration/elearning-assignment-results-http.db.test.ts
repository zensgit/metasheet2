import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import express from 'express'
import { Pool, type PoolClient } from 'pg'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { authService, type User } from '../../src/auth/AuthService'
import { authenticate } from '../../src/middleware/auth'
import { createElearningAssignmentResultsRouter } from '../../src/routes/elearning-assignment-results'
import {
  replaceElearningAdminScopes, replaceElearningObjectAcl, type ElearningAdminAccessDb,
} from '../../src/services/elearning-admin-access'
import { publishElearningContentCourse } from '../../src/services/elearning-content-course-publish'
import { setElearningCourseScope } from '../../src/services/elearning-scope'
import { publishElearningCourse } from '../../src/services/elearning-course-publish'
import { storeElearningContentRevision } from '../../src/services/elearning-content-revision-postgres'
import { recordElearningOpenCompletion } from '../../src/services/elearning-open-completion-postgres'
import type { readAssignmentResultsAnalysis } from '../../src/services/elearning-assignment-results-analysis'
import type { ElearningExportableAssignmentCohortPage } from '../../src/services/elearning-assignment-results-cohorts'
import type { saveResultSnapshot } from '../../src/services/elearning-assignment-results-snapshot'
import { createElearningOnboardingRouter } from '../../src/routes/elearning-onboarding'
import { listElearningLearnerCourses } from '../../src/services/elearning-learner-courses'
import { assignElearningDirect } from '../../src/services/elearning-direct-assignment'
import { listMyElearningCertificates, publishElearningCertificateTemplate } from '../../src/services/elearning-certificate-surface'
import { getElearningLearningProfile } from '../../src/services/elearning-learning-profile'
import { runDueElearningOnboarding } from '../../src/services/elearning-onboarding'
import { createElearningPilotRuntime } from '../../src/services/elearning-pilot-runtime'
import { listRecordSubscriptionNotifications } from '../../src/multitable/record-subscription-service'
import { startElearningWatch, recordElearningHeartbeat } from '../../src/services/elearning-watch-progress'
import { startElearningExam, submitElearningExam } from '../../src/services/elearning-exam'
import { checkElearningEventNotificationEligibility, collectElearningNotificationEvents } from '../../src/services/elearning-notification-events'
import { changeOrganizationStatus } from '../../src/org/org-registry'
import { usePinnedServer } from '../utils/pinned-server'

const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) throw new Error('assignment result database gate requires DATABASE_URL; refusing skip-shaped green')
const pool = new Pool({ connectionString: DATABASE_URL })
const org = `el-results-http-${randomUUID()}`
const otherOrg = org + '-other'
const admin = org + '-admin'
const learningAdmin = org + '-learning-admin'
const manager = org + '-manager'
const a = org + '-a'
const b = org + '-b'
const users = [admin, learningAdmin, manager, a, b]
const tokens = new Map<string, string>()
const assignedAt = '2026-11-01T10:00:00.000Z'
const env = {
  ELEARNING_ENABLED: 'true',
  ELEARNING_CONTENT_ENABLED: 'true',
  ELEARNING_ASSIGNMENT_ENABLED: 'true',
  ELEARNING_ASSESSMENT_ENABLED: 'true',
  ELEARNING_ASSIGNMENT_RESULTS_EXPORT_ENABLED: 'true',
  MULTITABLE_BUSINESS_TIMEZONE: 'America/Chicago',
}
let otherOrgToken: string
let tokenWithoutOrg: string
let sidlessToken: string
let client: PoolClient
let course: Awaited<ReturnType<typeof publishElearningContentCourse>>
let assignmentId: string
let departmentId: string
let integrationId: string

// The ordinary JWT middleware reads real committed accounts and sessions using its own pool.
// Business fixtures and exports live in a rollback-only transaction; each request gets a savepoint.
const db: ElearningAdminAccessDb = {
  query: (sql, params) => client.query(sql, params),
  transaction: async (fn) => {
    await client.query('SAVEPOINT results_request')
    try {
      const value = await fn(client)
      await client.query('RELEASE SAVEPOINT results_request')
      return value
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT results_request')
      await client.query('RELEASE SAVEPOINT results_request')
      throw error
    }
  },
}
const app = express().use('/api/elearning', authenticate)
const router = createElearningAssignmentResultsRouter({ db, env })
if (!router) throw new Error('assignment result test flags did not enable the router')
app.use(router)
const trainingEnv = { ...env, ELEARNING_ONBOARDING_ENABLED: 'true', ELEARNING_INCENTIVE_ENABLED: 'true', ELEARNING_MEDIA_ENABLED: 'true' }
const training = createElearningOnboardingRouter({ db, env: trainingEnv })
if (!training) throw new Error('onboarding test flags did not enable the router')
app.use(training)
const pinned = usePinnedServer()
pinned.setApp(app)
const learnerServer = usePinnedServer()
const runtime = createElearningPilotRuntime({ db, env: trainingEnv })
if (!runtime) throw new Error('learning test flags did not enable the learner routes')
learnerServer.setApp(express().use(runtime.router))
const readRole = randomUUID()

type AnalysisResult = NonNullable<Awaited<ReturnType<typeof readAssignmentResultsAnalysis>>> & { businessTimezone: string }
type Receipt = Awaited<ReturnType<typeof saveResultSnapshot>>
type HeadersInit = ConstructorParameters<typeof Headers>[0]

async function request<T>(path: string, bearer: string, status = 200, options: { body?: unknown; headers?: HeadersInit } = {}): Promise<T> {
  const headers = new Headers(options.headers)
  headers.set('Authorization', `Bearer ${bearer}`)
  const method = options.body === undefined ? 'GET' : 'POST'
  if (method === 'POST') headers.set('Content-Type', 'application/json')
  const response = await fetch(pinned.url() + path, { headers, method, body: JSON.stringify(options.body) })
  const body: unknown = await response.json()
  expect(response.status).toBe(status)
  expect(response.headers.get('Cache-Control')).toBe('no-store')
  return body as T
}

const list = (user: string) => request<ElearningExportableAssignmentCohortPage & { businessTimezone: string }>(
  '/api/elearning/assignment-results/cohorts', tokens.get(user)!,
)
const resultPath = () => `/api/elearning/assignments/${assignmentId}/result-export`
const post = (user: string, count: number, status = 200) => request<Receipt>(
  resultPath(), tokens.get(user)!, status, { body: { expectedMemberCount: count } },
)
const open = (token: string, sheet: string, status = 200, headers?: HeadersInit) => request<AnalysisResult>(
  `/api/elearning/assignment-results/exports/${sheet}`, token, status, { headers },
)

beforeAll(async () => {
  vi.stubEnv('RBAC_BYPASS', 'false')
  vi.stubEnv('RBAC_TOKEN_TRUST', 'false')
  // Suppress unrelated automatic attendance-role writes from the authentication connection.
  vi.stubEnv('PRODUCT_MODE', 'plm-workbench')
  for (const id of users) {
    const role = id === admin ? 'admin' : 'user'
    const email = id + '@synthetic.invalid'
    const user: User = { id, role, email, name: id, permissions: [], tenantId: org,
      created_at: new Date(), updated_at: new Date(), access_generation: 0 }
    await pool.query(
      `INSERT INTO users(id,email,name,password_hash,role,is_active,activation_status,local_password_set,must_change_password)
       VALUES($1,$2,$1,'fixture',$3,true,'activated',true,false)`, [id, email, role],
    )
    await pool.query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES ($1,$2,true)', [id, org])
    const sid = randomUUID()
    await pool.query(
      `INSERT INTO user_sessions(id,user_id,expires_at) VALUES($1,$2,clock_timestamp()+interval '1 hour')`, [sid, id],
    )
    const token = authService.createToken(user, { sid })
    tokens.set(id, token)
    if (id === admin) {
      tokenWithoutOrg = authService.createToken({ ...user, tenantId: undefined }, { sid })
      sidlessToken = authService.createToken(user)
      await pool.query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES ($1,$2,true)', [id, otherOrg])
      const switched = await authService.switchOrdinarySessionOrg(token, user, otherOrg, {})
      expect(switched.kind).toBe('ok')
      if (switched.kind !== 'ok') throw new Error('fixture organization switch failed')
      otherOrgToken = switched.token
    }
  }
  // Authentication and readGuard use their own pool. Commit the synthetic
  // learner's role and admission there, not inside the roster's savepoint.
  await pool.query('INSERT INTO roles(id,name) VALUES($1,$1)', [readRole])
  await pool.query("INSERT INTO role_permissions(role_id,permission_code) VALUES($1,'elearning:read')", [readRole])
  await pool.query('INSERT INTO user_roles(user_id,role_id) VALUES($1,$2)', [a, readRole])
  await pool.query(`INSERT INTO user_namespace_admissions(user_id,namespace,enabled,source)
    VALUES($1,'elearning',true,'platform_admin')`, [a])
})

async function grantLearning(userId: string, code: 'elearning:admin' | 'elearning:write') {
  const roleId = randomUUID()
  await client.query('INSERT INTO permissions(code,name) VALUES($1,$1) ON CONFLICT(code) DO NOTHING', [code])
  await client.query('INSERT INTO roles(id,name) VALUES($1,$1)', [roleId])
  await client.query('INSERT INTO role_permissions(role_id,permission_code) VALUES($1,$2)', [roleId, code])
  await client.query('INSERT INTO user_roles(user_id,role_id) VALUES($1,$2)', [userId, roleId])
  await client.query(
    `INSERT INTO user_namespace_admissions(user_id,namespace,enabled,source)
     VALUES($1,'elearning',true,'platform_admin')`, [userId],
  )
}

async function linkToTeam(user: string) {
  const account = randomUUID()
  await client.query(
    `INSERT INTO directory_accounts(id,integration_id,external_user_id,external_key,name)
     VALUES($1,$2,$3,$3,$3)`, [account, integrationId, user],
  )
  await client.query(
    'INSERT INTO directory_account_departments(directory_account_id,directory_department_id) VALUES($1,$2)',
    [account, departmentId],
  )
  await client.query(
    "INSERT INTO directory_account_links(directory_account_id,local_user_id,link_status) VALUES($1,$2,'linked')",
    [account, user],
  )
}

beforeEach(async () => {
  client = await pool.connect()
  await client.query('BEGIN ISOLATION LEVEL READ COMMITTED')
  await grantLearning(learningAdmin, 'elearning:admin')
  await grantLearning(manager, 'elearning:write')
  const revision = await storeElearningContentRevision(db, { orgId: org, actorId: admin, requestId: randomUUID(),
    itemType: 'article', title: 'Article', articleHtml: '<p>Synthetic</p>', externalUrl: null })
  course = await publishElearningContentCourse(db, { orgId: org, actorId: admin, requestId: randomUUID(),
    title: 'HTTP result fixture', items: [{ itemType: 'article', contentRevisionId: revision.contentRevisionId }] })
  assignmentId = randomUUID()
  await client.query(
    `INSERT INTO elearning_assignments(id,org_id,course_version_id,assigned_by,source_key,request_hash,request_hash_version,created_at)
     VALUES($1,$2,$3,$4,$5,$6,1,$7)`, [assignmentId, org, course.courseVersionId, admin, randomUUID(), 'd'.repeat(64), assignedAt],
  )
  await client.query(
    `INSERT INTO elearning_assignment_members(org_id,assignment_id,course_version_id,user_id,source,assigned_at)
     SELECT $1,$2,$3,u,'manual',$4 FROM unnest($5::text[]) u`, [org, assignmentId, course.courseVersionId, assignedAt, [a, b]],
  )
  integrationId = randomUUID()
  departmentId = randomUUID()
  await client.query('INSERT INTO directory_integrations(id,org_id,name,corp_id) VALUES($1,$2,$3,$4)',
    [integrationId, org, randomUUID(), randomUUID()])
  await client.query('INSERT INTO directory_departments(id,integration_id,external_department_id,name) VALUES($1,$2,$3,$4)',
    [departmentId, integrationId, randomUUID(), 'Team'])
  await linkToTeam(a)
  await replaceElearningAdminScopes(db, { orgId: org, actorId: admin, targetUserId: manager, reason: 'fixture',
    scopes: [{ departmentId, includeChildren: false }] })
  await replaceElearningObjectAcl(db, { orgId: org, actorId: admin, isGlobalAdmin: true, object: { courseId: course.courseId },
    granteeUserId: manager, actions: ['track'], reason: 'fixture' })
})
afterEach(async () => {
  await client.query('ROLLBACK')
  client.release()
})
afterAll(async () => {
  try {
    await pool.query('DELETE FROM user_sessions WHERE user_id=ANY($1::text[])', [users])
    await pool.query('DELETE FROM user_namespace_admissions WHERE user_id=ANY($1::text[])', [users])
    await pool.query('DELETE FROM user_roles WHERE user_id=ANY($1::text[])', [users])
    await pool.query('DELETE FROM role_permissions WHERE role_id=$1', [readRole])
    await pool.query('DELETE FROM roles WHERE id=$1', [readRole])
    await pool.query('DELETE FROM user_orgs WHERE user_id=ANY($1::text[])', [users])
    await pool.query('DELETE FROM users WHERE id=ANY($1::text[])', [users])
  } finally {
    await pool.end()
    vi.unstubAllEnvs()
  }
})

async function videoExamCourse(publisher = db, maxAttempts = 1) {
  const mediaId = randomUUID()
  await client.query(
    `INSERT INTO elearning_media(id,org_id,storage_key,mime_type,magic_mime_type,size_bytes,sha256,duration_ms,status,created_by)
     VALUES ($1,$2,$3,'video/mp4','video/mp4',1024,$4,10000,'ready',$5)`,
    [mediaId, org, randomUUID(), 'b'.repeat(64), admin],
  )
  return publishElearningCourse(publisher, {
    orgId: org, actorId: admin, requestId: randomUUID(), title: 'Exam roster', mediaId,
    passScore: 6, maxAttempts, questions: [{
      questionType: 'single_choice', prompt: 'Pick one',
      options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctOptionIds: ['a'], points: 10,
    }],
  })
}

describe('assignment result HTTP with ordinary JWT sessions and native PG records', () => {
  it('selects, confirms and refreshes an entire roster without changing existing record identities', async () => {
    const listed = await list(learningAdmin)
    expect(listed).toEqual({ cohorts: [{ assignmentId, courseVersionId: course.courseVersionId,
      courseVersionTitle: 'HTTP result fixture', assignedAt, memberCount: 2 }], nextCursor: null, businessTimezone: env.MULTITABLE_BUSINESS_TIMEZONE })
    const created = await post(learningAdmin, 2)
    const { baseId, sheetId } = created
    expect(created).toEqual({ baseId: expect.stringMatching(/^base_el_res_/), sheetId: expect.stringMatching(/^sht_el_res_/),
      total: 2, created: 2, updated: 0, unchanged: 0 })
    const bookmark = () => open(tokens.get(learningAdmin)!, sheetId)
    const before = await bookmark()
    expect(Object.keys(before).sort()).toEqual(['assignedAt', 'businessTimezone', 'courseVersionTitle', 'fields', 'records', 'total'])
    expect(before).toMatchObject({
      assignedAt, businessTimezone: env.MULTITABLE_BUSINESS_TIMEZONE, courseVersionTitle: 'HTTP result fixture', total: 2,
    })
    const fields = new Map<string, string>(before.fields.map((field: {id: string; name: string}) => [field.name, field.id]))
    expect(fields.size).toBe(10)
    const field = (name: string) => {
      const id = fields.get(name)
      if (!id) throw new Error('missing required result field')
      return id
    }
    const progress = field('课程进度'), name = field('学员姓名')
    for (const row of before.records) {
      expect(row.version).toBe(1)
      expect(row.data[progress]).toBe('未开始')
      expect(row.data[field('课程版本得分')]).toBeNull()
    }
    expect(await post(learningAdmin, 2)).toEqual({ baseId, sheetId, total: 2, created: 0, updated: 0, unchanged: 2 })
    expect(await bookmark()).toEqual(before)
    await recordElearningOpenCompletion(db, { orgId: org, userId: a, requestId: randomUUID(), itemId: course.items[0]!.itemId })
    expect(await post(learningAdmin, 2)).toEqual({ baseId, sheetId, total: 2, created: 0, updated: 1, unchanged: 1 })
    const after = await bookmark()
    expect(after.records.map((row: {id: string}) => row.id)).toEqual(before.records.map((row: {id: string}) => row.id))
    for (const row of after.records) {
      const learned = row.data[name] === a
      expect([row.version, row.data[progress]]).toEqual(learned ? [2, '已完成'] : [1, '未开始'])
    }
  })

  it('refuses a saved bookmark when its sheet or base has been archived', async () => {
    const { baseId, sheetId } = await post(learningAdmin, 2)
    const bookmark = (status: number) => open(tokens.get(learningAdmin)!, sheetId, status)
    await client.query('UPDATE meta_sheets SET deleted_at = now() WHERE id = $1', [sheetId])
    expect(await bookmark(404)).toEqual({ error: 'not_found' })
    await client.query('UPDATE meta_sheets SET deleted_at = NULL WHERE id = $1', [sheetId])
    expect((await bookmark(200)).total).toBe(2)
    await client.query('UPDATE meta_bases SET deleted_at = now() WHERE id = $1', [baseId])
    expect(await bookmark(404)).toEqual({ error: 'not_found' })
  })

  it('rejects a real roster change between confirmation and export and creates no destination', async () => {
    const listed = await list(admin)
    const confirmedCount = listed.cohorts[0].memberCount
    expect(confirmedCount).toBe(2)
    await client.query(
      `INSERT INTO elearning_assignment_members(org_id,assignment_id,course_version_id,user_id,source)
       VALUES($1,$2,$3,$4,'manual')`, [org, assignmentId, course.courseVersionId, learningAdmin],
    )
    expect(await post(admin, confirmedCount, 409)).toEqual({ error: 'ROSTER_CHANGED' })
    expect((await client.query('SELECT sheet_id FROM elearning_assignment_result_sheets WHERE org_id=$1', [org])).rows).toEqual([])
  })

  it('requires a persisted organization-bound session, current permissions and the original export owner', async () => {
    const { sheetId } = await post(admin, 2)
    expect(await open(tokens.get(learningAdmin)!, sheetId, 404)).toEqual({ error: 'not_found' })
    expect(await open(otherOrgToken, sheetId, 404)).toEqual({ error: 'not_found' })
    expect(await request(resultPath(), otherOrgToken, 404, {
      body: { expectedMemberCount: 2 },
    })).toEqual({ error: 'not_found' })
    expect(await open(tokenWithoutOrg, sheetId, 401, { 'X-Org-Id': org })).toEqual({ error: 'unauthenticated' })
    expect(await open(sidlessToken, sheetId, 401)).toEqual({ error: 'unauthenticated' })
    expect(await post(a, 2, 403)).toEqual({ error: 'forbidden' })
    const saved = await post(learningAdmin, 2)
    await client.query("UPDATE user_namespace_admissions SET enabled=false WHERE user_id=$1 AND namespace='elearning'", [learningAdmin])
    expect(await open(tokens.get(learningAdmin)!, saved.sheetId, 403)).toEqual({ error: 'forbidden' })
    await client.query("UPDATE user_sessions SET expires_at=clock_timestamp()-interval '1 minute' WHERE user_id=$1", [admin])
    expect(await open(tokens.get(admin)!, sheetId, 401)).toEqual({ error: 'unauthenticated' })
  })

  it('requires grade management for exam rosters even before an attempt and rechecks saved bookmarks', async () => {
    const exam = await videoExamCourse()
    assignmentId = randomUUID()
    await client.query(
      `INSERT INTO elearning_assignments(id,org_id,course_version_id,assigned_by,source_key,request_hash,request_hash_version)
       VALUES($1,$2,$3,$4,$5,$6,1)`, [assignmentId, org, exam.courseVersionId, admin, randomUUID(), 'e'.repeat(64)],
    )
    await client.query(
      `INSERT INTO elearning_assignment_members(org_id,assignment_id,course_version_id,user_id,source,assigned_at)
       VALUES ($1,$2,$3,$4,'manual',$5)`, [org, assignmentId, exam.courseVersionId, a, assignedAt],
    )
    await replaceElearningObjectAcl(db, { orgId: org, actorId: admin, isGlobalAdmin: true, object: { courseId: exam.courseId },
      granteeUserId: manager, actions: ['track'], reason: 'fixture' })
    expect((await list(manager)).cohorts).toEqual([])
    expect(await post(manager, 1, 403)).toEqual({ error: 'forbidden' })
    const { sheetId } = await post(learningAdmin, 1)
    expect((await open(tokens.get(learningAdmin)!, sheetId)).total).toBe(1)
    env.ELEARNING_ASSESSMENT_ENABLED = 'TRUE'
    try {
      expect((await list(learningAdmin)).cohorts.map(row => row.courseVersionId)).toEqual([course.courseVersionId])
      expect(await post(learningAdmin, 1, 403)).toEqual({ error: 'forbidden' })
      expect(await open(tokens.get(learningAdmin)!, sheetId, 403)).toEqual({ error: 'forbidden' })
    } finally {
      env.ELEARNING_ASSESSMENT_ENABLED = 'true'
    }
  })

  it('denies a partial manager, admits the complete team, and revokes the saved sheet with the scope', async () => {
    expect(await list(manager)).toEqual({
      cohorts: [], nextCursor: null, businessTimezone: env.MULTITABLE_BUSINESS_TIMEZONE,
    })
    expect(await post(manager, 2, 403)).toEqual({ error: 'target_out_of_scope' })
    await linkToTeam(b)
    const saved = await post(manager, 2)
    expect((await open(tokens.get(manager)!, saved.sheetId)).total).toBe(2)
    await replaceElearningAdminScopes(db, { orgId: org, actorId: admin, targetUserId: manager, reason: 'fixture', scopes: [] })
    expect(await open(tokens.get(manager)!, saved.sheetId, 403)).toEqual({ error: 'scope_required' })
    expect(await post(manager, 2, 403)).toEqual({ error: 'scope_required' })
  })
})

describe('new hire training with the real administrator session and rollback-only roster', () => {
  const root = '/api/elearning/onboarding'
  const get = <T>(suffix = '', status = 200) => request<T>(root + suffix, tokens.get(learningAdmin)!, status)
  const send = (suffix: string, body: object, status = 200) =>
    request(root + suffix, tokens.get(learningAdmin)!, status, { body })

  async function grantRead(ids: string[]) {
    await client.query('INSERT INTO user_roles(user_id,role_id) SELECT id,$2 FROM unnest($1::text[]) id', [ids, readRole])
    await client.query(`INSERT INTO user_namespace_admissions(user_id,namespace,enabled,source)
      SELECT id,'elearning',true,'platform_admin' FROM unnest($1::text[]) id`, [ids])
  }

  async function setup(includeSecondReader = true, maxAttempts = 1) {
    if (includeSecondReader) await grantRead([b])
    await client.query(`INSERT INTO elearning_credit_rules
      (org_id,id,version,behavior,points,daily_cap,time_zone,status)
      VALUES ($1,'orientation-pass',1,'pass_exam',10,10,'Asia/Shanghai','active')`, [org])
    await client.query(`INSERT INTO platform_app_instances
      (tenant_id,workspace_id,app_id,plugin_id,project_id,status,config_json)
      VALUES ($1,$1,'elearning','plugin-elearning','Synthetic','active','{"notificationsEnabled":false}'::jsonb)`, [org])
    const published = await videoExamCourse(db, maxAttempts)
    const { today, courses } = await get<{ today: string; courses: unknown[] }>()
    expect(courses).toEqual([{ courseVersionId: published.courseVersionId, title: 'Exam roster' }])
    const input = { courseVersionId: published.courseVersionId, hireFrom: today, dueDays: 7 }
    await client.query('UPDATE users SET hire_date = $1 WHERE id = $2', [today, a])
    await client.query('UPDATE users SET hire_date = $1::date + 1 WHERE id = $2', [today, b])
    await client.query('UPDATE users SET hire_date = $1::date - 1 WHERE id = $2', [today, manager])
    // Admin belongs to two active organizations. One account date is ambiguous.
    await client.query('UPDATE users SET hire_date = $1 WHERE id = $2', [today, admin])
    return { input, published, path: '/' + published.courseVersionId }
  }

  const learner = { orgId: org, userId: a }
  type Course = Awaited<ReturnType<typeof videoExamCourse>>
  async function watchVideo(published: Course, viewer = learner) {
    const watch = await startElearningWatch(db, { ...viewer, itemId: published.videoItemId })
    await client.query(`UPDATE elearning_learning_sessions SET last_event_at = clock_timestamp() - interval '20 seconds'
      WHERE org_id = $1 AND id = $2`, [org, watch.sessionId])
    expect(await recordElearningHeartbeat(db, {
      ...viewer, sessionId: watch.sessionId!, sequence: 1, positionMs: 10000, playing: true,
    })).toMatchObject({ status: 'completed' })
  }
  const sit = (published: Course, flags: NodeJS.ProcessEnv = trainingEnv) =>
    startElearningExam(db, { ...learner, itemId: published.examItemId }, flags)
  async function answer(published: Course, option: string) {
    const attempt = await sit(published)
    return submitElearningExam(db, {
      ...learner, attemptId: attempt.attemptId, answers: { [attempt.paper.questions[0].questionRevisionId]: [option] },
    })
  }
  async function tick() {
    await client.query('UPDATE elearning_onboarding_rules SET last_run_at = NULL WHERE org_id = $1', [org])
    await runDueElearningOnboarding(db, trainingEnv)
  }

  // Use the mounted learner runtime. In particular, no injected viewer, read
  // guard, permission claims, grading implementation or exam feature flags.
  async function learn<T>(suffix: string, body?: object, status = 200, id = a): Promise<T> {
    const response = await fetch(learnerServer.url() + '/api/elearning/' + suffix, {
      headers: { Authorization: 'Bearer ' + tokens.get(id), 'Content-Type': 'application/json' },
      method: body ? 'POST' : 'GET', body: JSON.stringify(body),
    })
    const result = await response.json()
    expect(response.status, JSON.stringify(result)).toBe(status)
    return result as T
  }

  it('admits a new hire, sends reminders, enforces video and grades a retake through real learner HTTP', async () => {
    const { input, path, published } = await setup(false)
    const notices = async (userId: string) => (await listRecordSubscriptionNotifications(
      db.query.bind(db), { userId },
    )).map(row => row.message)
    await client.query(`UPDATE platform_app_instances SET config_json='{"notificationsEnabled":true}' WHERE tenant_id=$1`, [org])
    await client.query(`UPDATE users SET hire_date=NULL, department='制造部', position='技师' WHERE id=$1`, [a])
    await send('/work-type', { userId: a, workType: '焊工' })
    const plan = { ...input, department: '制造部', position: '技师', workType: '焊工', extraAttempts: 1, reminderDays: 1 }
    expect(await send('/preview', plan)).toMatchObject({ eligibleCount: 0, missingHireDateCount: 1 })
    await send('', plan)
    await tick()
    expect(await notices(a)).toEqual([])
    await client.query('UPDATE users SET hire_date=$1 WHERE id=$2', [input.hireFrom, a])
    await tick()
    await tick()
    expect(await notices(a)).toEqual([expect.stringMatching(/新的学习任务.*\n\/learn$/)])
    const courses = () => learn<{ courses: unknown[] }>('me/courses?includeAttemptsRemaining=true&includeGradedScore=true')
    expect((await courses()).courses).toContainEqual(expect.objectContaining({
      courseVersionId: input.courseVersionId, completed: false,
      exam: expect.objectContaining({ attemptsRemaining: 1, latestAttempt: null }),
    }))
    const start = 'exams/items/' + published.examItemId + '/start'
    expect(await learn(start, {}, 409)).toMatchObject({ error: 'prerequisite_incomplete' })
    // Bring the due date forward without changing the immutable assignment roster.
    await client.query(`UPDATE elearning_assignments SET deadline=clock_timestamp()-interval '1 second'
      WHERE org_id=$1 AND course_version_id=$2`, [org, input.courseVersionId])
    await tick()
    await tick()
    expect(await notices(a)).toContainEqual(expect.stringMatching(/已逾期.*\n\/learn$/))
    expect(await notices(learningAdmin)).toEqual([expect.stringMatching(/逾期.*\n\/admin\/elearning$/)])
    const watch = await learn<{ sessionId: string }>('watch/items/' + published.videoItemId + '/start', {})
    await client.query(`UPDATE elearning_learning_sessions SET last_event_at=clock_timestamp()-interval '12 seconds'
      WHERE org_id=$1 AND id=$2`, [org, watch.sessionId])
    expect(await learn('watch/sessions/' + watch.sessionId + '/heartbeat', {
      sequence: 1, positionMs: 10000, playing: true,
    })).toMatchObject({ status: 'completed' })
    type Attempt = { attemptId: string; attemptNo: number; paper: { questions: { questionRevisionId: string }[] } }
    const submit = (attempt: Attempt, option: string) => learn('exams/attempts/' + attempt.attemptId + '/submit', {
      answers: { [attempt.paper.questions[0].questionRevisionId]: [option] },
    })
    const first = await learn<Attempt>(start, {})
    expect(await submit(first, 'b')).toMatchObject({ status: 'graded', passed: false })
    await tick()
    await tick()
    expect(await notices(a)).toContainEqual(expect.stringMatching(/补考.*\n\/learn$/))
    expect((await courses()).courses).toContainEqual(expect.objectContaining({
      courseVersionId: input.courseVersionId, completed: false,
      exam: expect.objectContaining({ attemptsRemaining: 1, latestAttempt: expect.objectContaining({ passed: false }) }),
    }))
    const second = await learn<Attempt>(start, {})
    expect(second.attemptNo).toBe(2)
    expect(await learn(start, {})).toMatchObject({ duplicate: true, attemptId: second.attemptId })
    expect(await submit(second, 'a')).toMatchObject({ status: 'graded', passed: true })
    expect((await client.query(`SELECT awarded_points FROM elearning_credit_decisions
      WHERE org_id=$1 AND user_id=$2 AND behavior='pass_exam'`, [org, a])).rows).toEqual([{ awarded_points: 10 }])
    await tick()
    await tick()
    expect(await learn(start, {}, 409)).toMatchObject({ error: 'max_attempts' })
    expect(await notices(a)).toHaveLength(3)
    expect(await notices(b)).toEqual([])
    expect(await notices(learningAdmin)).toHaveLength(2)
    expect(await notices(learningAdmin)).toContainEqual(expect.stringMatching(/完成培训.*\n\/admin\/elearning$/))
    expect(await get(path + '/records')).toMatchObject({ rows: [{ learnerName: a, courseProgress: 'completed',
      examStatus: 'passed', score: 10, maxScore: 10 }] })
    expect(await get(path + '/summary')).toMatchObject({ total: { assigned: 1, completed: 1, attempted: 1, passed: 1 } })
  })

  it('pages 99 existing assignments plus two new hire courses without losing or duplicating self-study', async () => {
    const { input } = await setup()
    const second = await videoExamCourse()
    const content = await storeElearningContentRevision(db, {
      orgId: org, actorId: admin, requestId: randomUUID(), itemType: 'article',
      title: 'Reading', articleHtml: '<p>Synthetic</p>', externalUrl: null,
    })
    const reading = () => publishElearningContentCourse(db, {
      orgId: org, actorId: admin, requestId: randomUUID(), title: 'Assigned before training',
      items: [{ itemType: 'article', contentRevisionId: content.contentRevisionId }],
    })
    // The first assigned article is created by beforeEach.
    for (let i = 1; i < 99; i++) {
      const article = await reading()
      await assignElearningDirect(db, { orgId: org, actorId: admin, targetUserId: a,
        courseVersionId: article.courseVersionId, sourceKey: randomUUID() })
    }
    type Page = { courses: { courseVersionId: string; access: { kind: string } }[]; hasMore?: boolean }
    const page = (offset: number) => learn<Page>('me/courses?includeAttemptsRemaining=true&offset=' + offset)
    expect((await page(0)).courses).toHaveLength(99)
    await send('', { ...input, planTitle: 'New hire', additionalCourseVersionIds: [second.courseVersionId] })
    await tick()
    const first = await page(0)
    expect(first.courses).toHaveLength(100)
    expect(first.hasMore).toBe(true)
    expect(await learn('me/courses?includeAttemptsRemaining=true')).toEqual({ courses: first.courses })
    const next = await page(100)
    expect(next.hasMore).toBe(false)
    expect(next.courses).toHaveLength(1)
    const versions = new Set([...first.courses, ...next.courses].map(row => row.courseVersionId))
    expect(versions.size).toBe(101)
    expect(versions.has(input.courseVersionId)).toBe(true)
    expect(versions.has(second.courseVersionId)).toBe(true)
    expect(await page(101)).toEqual({ courses: [], hasMore: false })
    // An assignment on a previous page wins over visibility on every page.
    const extra = [await reading(), await reading()]
    for (const item of [course, ...extra]) {
      await setElearningCourseScope(db, { orgId: org, actorId: admin, courseId: item.courseId,
        reason: 'Synthetic visibility', rules: [{ subjectType: 'user', subjectRef: a }] })
    }
    const mixed = await page(100)
    expect(mixed.courses.map(row => row.access.kind)).toEqual(['assignment', 'visibility', 'visibility'])
    expect(mixed.courses.slice(1).map(row => row.courseVersionId)).toEqual(extra.map(item => item.courseVersionId).sort())
    expect((await page(102)).courses).toEqual(mixed.courses.slice(2))
    expect(await page(103)).toEqual({ courses: [], hasMore: false })
    for (const raw of ['-1', '01', '1.5', '100000000', '0&offset=100']) {
      expect(await learn('me/courses?offset=' + raw, undefined, 400)).toEqual({ error: 'invalid_input' })
    }
  })

  it('never trims a hire into a different employee and filters malformed IDs before the batch limit', async () => {
    const { input, path } = await setup()
    // b is in the same organization, has read access, and starts tomorrow.
    // These matching accounts would otherwise resolve to b or block the first page.
    const odd = [b + '\t', '\u3000' + b, b + '\u00a0', '\ufeff' + b, ...Array.from({ length: 50 }, () => '0-' + randomUUID() + '\n')]
    await client.query(`INSERT INTO users(id, name, password_hash, role, is_active, activation_status, hire_date)
      SELECT id,id,'fixture','user',true,'activated',$2::date FROM unnest($1::text[]) id`, [odd, input.hireFrom])
    await client.query(`INSERT INTO user_orgs(user_id,org_id,is_active)
      SELECT id,$2,true FROM unnest($1::text[]) id`, [odd, org])
    await grantRead(odd)
    expect(await send('/preview', input)).toMatchObject({ eligibleCount: 1 })
    await send('', input)
    await tick()
    expect(await send(path + '/run', {})).toEqual({ assignedCount: 0 })
    expect(await get(path + '/records')).toMatchObject({ rows: [{ learnerName: a }] })
    expect(await get()).toMatchObject({ rules: [{ assignedCount: 1, lastError: null }] })
  })

  it('skips inaccessible hires before the batch limit and picks them up when admitted', async () => {
    const { input, path } = await setup(false)
    const blocked = Array.from({ length: 50 }, () => '0-' + randomUUID())
    await client.query(`INSERT INTO users(id, name, password_hash, role, is_active, activation_status, hire_date)
      SELECT id,id,'fixture','user',true,'activated',$2::date FROM unnest($1::text[]) id`, [blocked, input.hireFrom])
    await client.query(`INSERT INTO user_orgs(user_id,org_id,is_active)
      SELECT id,$2,true FROM unnest($1::text[]) id`, [blocked, org])
    await client.query('UPDATE users SET hire_date=$1 WHERE id=$2', [input.hireFrom, b])
    await learn('me/courses', undefined, 403, b)
    expect(await send('/preview', input)).toMatchObject({ eligibleCount: 1, missingLearningAccessCount: 51 })
    await send('', input)
    await tick()
    expect(await get(path + '/records')).toMatchObject({ rows: [{ learnerName: a }] })
    await client.query('INSERT INTO user_roles(user_id,role_id) VALUES($1,$2)', [b, readRole])
    await tick()
    expect(await get()).toMatchObject({ rules: [{ assignedCount: 1 }] })
    await client.query(`INSERT INTO user_namespace_admissions(user_id,namespace,enabled,source)
      VALUES($1,'elearning',true,'platform_admin')`, [b])
    await tick()
    expect(await get(path + '/records')).toMatchObject({ rows: [{ learnerName: a }, { learnerName: b }] })
    await client.query("UPDATE users SET name='同名学员' WHERE id=ANY($1::text[])", [[a, b]])
    expect(await get(path + '/records')).toMatchObject({
      rows: [{ learnerName: '同名学员', userId: a }, { learnerName: '同名学员', userId: b }],
    })
  })

  it('checks the required exam award before assignment and recovers after configuration', async () => {
    const { input, path } = await setup()
    await client.query("UPDATE elearning_credit_rules SET status='retired' WHERE org_id=$1", [org])
    expect(await get()).toMatchObject({ creditRuleMissing: true })
    expect(await send('/preview', input)).toMatchObject({ eligibleCount: 1 })
    expect(await send('', input, 409)).toEqual({ error: 'credit_rule_required' })
    // An existing rule may predate the incentive switch.
    await client.query(`INSERT INTO elearning_onboarding_rules
      (org_id,course_version_id,owner_id,hire_from,due_days,enabled)
      VALUES ($1,$2,$3,$4,7,true)`, [org, input.courseVersionId, learningAdmin, input.hireFrom])
    await tick()
    expect(await get()).toMatchObject({ rules: [{ assignedCount: 0, lastError: 'unavailable' }] })
    expect(await send(path + '/run', {}, 409)).toEqual({ error: 'credit_rule_required' })
    await send(path + '/state', { enabled: false })
    expect(await send(path + '/state', { enabled: true }, 409)).toEqual({ error: 'credit_rule_required' })
    await client.query(`INSERT INTO elearning_credit_rules
      (org_id,id,version,behavior,points,daily_cap,time_zone,status)
      VALUES ($1,'orientation-pass',2,'pass_exam',10,10,'Asia/Shanghai','active')`, [org])
    await send(path + '/state', { enabled: true })
    await tick()
    expect(await get()).toMatchObject({ creditRuleMissing: false, rules: [{ assignedCount: 1, lastError: null }] })
  })

  it('matches all three exact fields again at run time and isolates work type changes', async () => {
    const { input, path } = await setup()
    await client.query(`UPDATE users SET department='制造部', position=' 技师 ', hire_date = $2
      WHERE id = ANY($1::text[])`, [[a, b], input.hireFrom])
    const criteria = { ...input, department: '制造部', position: '技师', workType: '焊工' }
    const profile = { userId: a, workType: '焊工' }
    expect(await request(root + '/work-type', tokens.get(manager)!, 403, { body: profile })).toEqual({ error: 'forbidden' })
    expect(await request(root + '/work-type', otherOrgToken, 404, { body: profile })).toEqual({ error: 'not_found' })
    expect(await send('/work-type', profile)).toEqual({ ok: true })
    expect(await get()).toMatchObject({ options: { departments: ['制造部'], positions: ['技师'], workTypes: ['焊工'] } })
    for (const mismatch of [{ position: '技' }, { department: '销售部' }, { workType: '车工' }]) {
      expect(await send('/preview', { ...criteria, ...mismatch })).toMatchObject({ eligibleCount: 0 })
    }
    expect(await send('/preview', criteria)).toMatchObject({ eligibleCount: 1 })
    await send('', criteria)
    await send('/work-type', { ...profile, workType: '' })
    expect(await send(path + '/run', {})).toEqual({ assignedCount: 0 })
    await send('/work-type', { ...profile, userId: b })
    await tick()
    expect(await get(path + '/records')).toMatchObject({ rows: [{ learnerName: b }] })
    expect(await get(path + '/summary')).toMatchObject({ departments: [{ department: '制造部', assigned: 1 }] })
  })

  it('normalizes HR whitespace consistently in choices, preview, assignment and department metrics', async () => {
    const { input, path } = await setup()
    await client.query('UPDATE users SET department=$2, position=$3 WHERE id=$1', [a, '\u3000制造部\u00a0', '\t技师\u3000'])
    await client.query('UPDATE users SET department=$2, position=$2 WHERE id=$1', [b, '\u3000\u00a0'])
    expect(await get()).toMatchObject({ options: { departments: ['制造部'], positions: ['技师'] } })
    const plan = { ...input, department: '制造部', position: '技师' }
    expect(await send('/preview', plan)).toMatchObject({ eligibleCount: 1 })
    await send('', plan)
    await tick()
    expect(await get(path + '/records')).toMatchObject({ rows: [{ learnerName: a }] })
    expect(await get(path + '/summary')).toMatchObject({ departments: [{ department: '制造部', assigned: 1 }] })
  })

  it('keeps the full HR department and position when the first 80 characters coincide', async () => {
    const { input, path } = await setup()
    const department = '甲'.repeat(99) + '一'
    const position = '乙'.repeat(99) + '一'
    await client.query(`UPDATE users SET department=$1, position=$2, hire_date=$3 WHERE id=ANY($4::text[])`,
      [department, position, input.hireFrom, [a, b]])
    await client.query('UPDATE users SET department=$1 WHERE id=$2', ['甲'.repeat(99) + '二', b])
    const plan = { ...input, department, position }
    expect(await send('/preview', plan)).toMatchObject({ eligibleCount: 1 })
    await send('', plan)
    await tick()
    expect(await get(path + '/records')).toMatchObject({ rows: [{ learnerName: a }] })
  })

  it('validates the entire plan, rejects duplicate versions, and rolls back partial inserts on conflict', async () => {
    const { input } = await setup()
    const second = await videoExamCourse()
    for (const bad of [{ extraAttempts: -1 }, { extraAttempts: 4 }, { reminderDays: 31 }, { reminderDays: 0 },
      { position: null }, { workType: ' ' }, { department: 'x'.repeat(101) }, { position: 'x'.repeat(101) },
      { workType: 'x'.repeat(81) }, { certificateKey: 'unpublished' },
      { additionalCourseVersionIds: [second.courseVersionId] }, { planTitle: 'Safety', additionalCourseVersionIds: [input.courseVersionId] }]) {
      expect(await send('/preview', { ...input, ...bad }, 400)).toEqual({ error: 'invalid_input' })
    }
    await send('', input)
    await send('', { ...input, planTitle: 'Safety', additionalCourseVersionIds: [second.courseVersionId] }, 409)
    expect(await get()).toMatchObject({ rules: [{ courseVersionId: input.courseVersionId }],
      courses: [{ courseVersionId: second.courseVersionId }] })
  })

  it('grants a bounded retake after grading without changing the exam, auto-starting or bypassing pause', async () => {
    const { input, path, published } = await setup()
    await send('', { ...input, extraAttempts: 1, reminderDays: 2 })
    await tick()
    await watchVideo(published)
    expect(await answer(published, 'b')).toMatchObject({ status: 'graded', passed: false })
    await tick()
    expect(await get(path + '/summary')).toMatchObject({ total: { assigned: 1, attempted: 1, passed: 0, completed: 0 } })
    const available = () => listElearningLearnerCourses(db, { ...learner, includeAttemptsRemaining: true }, trainingEnv)
    expect(await available()).toContainEqual(expect.objectContaining({ courseVersionId: input.courseVersionId,
      exam: expect.objectContaining({ attemptsRemaining: 1 }) }))
    await expect(sit(published, env)).rejects.toMatchObject({ code: 'max_attempts' })
    await send(path + '/state', { enabled: false })
    await expect(sit(published)).rejects.toMatchObject({ code: 'max_attempts' })
    await send(path + '/state', { enabled: true })
    const retry = await sit(published)
    expect(retry).toMatchObject({ attemptNo: 2, duplicate: false })
    expect(await sit(published)).toMatchObject({ attemptId: retry.attemptId, duplicate: true })
    expect(await answer(published, 'b')).toMatchObject({ status: 'graded', passed: false })
    await expect(sit(published)).rejects.toMatchObject({ code: 'max_attempts' })
    expect(await available()).toContainEqual(expect.objectContaining({ courseVersionId: input.courseVersionId,
      exam: expect.objectContaining({ attemptsRemaining: 0 }) }))
    expect((await client.query('SELECT max_attempts FROM elearning_exams WHERE org_id=$1 AND id=$2',
      [org, published.examId])).rows).toEqual([{ max_attempts: 1 }])
  })

  it.each([false, true])('only certifies full plans once, including a prior manual assignment = %s', async (manual) => {
    const { input, path, published } = await setup()
    const second = await videoExamCourse()
    if (manual) {
      await assignElearningDirect(db, { orgId: org, actorId: admin, courseVersionId: input.courseVersionId,
        sourceKey: randomUUID(), targetUserId: a })
    }
    const certificateKey = 'safety'
    await publishElearningCertificateTemplate(db, {
      orgId: org, actorId: learningAdmin, requestId: randomUUID(), certificateId: certificateKey,
      name: '安全培训合格证', templateText: '#姓名# 已于 #完成日期# 完成 #计划#', backgroundImageUrl: null,
    })
    const plan = { ...input, additionalCourseVersionIds: [second.courseVersionId], planTitle: '岗前安全', certificateKey }
    expect(await send('/preview', plan)).toMatchObject({ eligibleCount: 1, priorAssignmentCount: manual ? 1 : 0 })
    expect(await send('', plan)).toEqual({ ok: true })
    await tick()
    const overview = await get<{ rules: { planKey: string }[] }>()
    expect(overview.rules).toHaveLength(2)
    expect(new Set(overview.rules.map(r => r.planKey)).size).toBe(1)
    expect(overview).toMatchObject({ certificates: [{ key: 'safety', name: '安全培训合格证' }] })
    await watchVideo(published)
    expect(await answer(published, 'a')).toMatchObject({ passed: true })
    await expect(sit(published)).rejects.toMatchObject({ code: 'max_attempts' })
    await tick()
    expect(await listMyElearningCertificates(db, org, a)).toEqual([])
    expect(await get(path + '/summary')).toMatchObject({ total: { assigned: 2, completed: 1, attempted: 1, passed: 1 } })
    await watchVideo(second)
    expect(await answer(second, 'b')).toMatchObject({ passed: false })
    expect(await answer(second, 'a')).toMatchObject({ passed: true })
    await send(path + '/state', { enabled: false })
    await tick()
    expect(await listMyElearningCertificates(db, org, a)).toEqual([])
    await send(path + '/state', { enabled: true })
    await client.query('SAVEPOINT revoke_before_issue')
    await client.query(`UPDATE elearning_assignment_members SET revoked_at=now(), revoked_by=$3, revocation_reason='fixture'
      WHERE org_id=$1 AND course_version_id=$2`, [org, input.courseVersionId, admin])
    await tick()
    expect(await listMyElearningCertificates(db, org, a)).toEqual([])
    await client.query('ROLLBACK TO SAVEPOINT revoke_before_issue')
    if (manual) {
      // The last automatic course can also have a subsequent manual assignment.
      // Count it once, and never let two manual assignments alone qualify.
      await client.query('SAVEPOINT manual_overlap')
      await assignElearningDirect(db, { orgId: org, actorId: admin, courseVersionId: second.courseVersionId,
        sourceKey: randomUUID(), targetUserId: a })
      expect(await get(path + '/summary')).toMatchObject({ total: { assigned: 2, completed: 2 } })
      await client.query(`UPDATE elearning_assignment_members SET revoked_at=now(), revoked_by=$3, revocation_reason='fixture'
        WHERE org_id=$1 AND course_version_id=$2 AND source='rule'`, [org, second.courseVersionId, admin])
      await tick()
      expect(await get(path + '/summary')).toMatchObject({ total: { assigned: 0, completed: 0 } })
      expect(await listMyElearningCertificates(db, org, a)).toEqual([])
      await client.query('ROLLBACK TO SAVEPOINT manual_overlap')
    }
    await tick()
    await tick()
    expect(await get(path + '/summary')).toMatchObject({ total: { assigned: 2, completed: 2, attempted: 2, passed: 2 } })
    expect(await listMyElearningCertificates(db, org, a)).toMatchObject([{ certificateId: certificateKey,
      parameters: { 姓名: a, 计划: '岗前安全', 完成日期: input.hireFrom } }])
    expect(await listMyElearningCertificates(db, org, b)).toEqual([])
    expect(await getElearningLearningProfile(db, learner)).toMatchObject({ summary: { assessmentCourses: 2 } })
  })

  it('previews, assigns once, requires video progress, grades and reports only the onboarding batches', async () => {
    const { input, published, path } = await setup()
    await client.query(`UPDATE platform_app_instances SET config_json='{"notificationsEnabled":true}'::jsonb
      WHERE tenant_id=$1 AND app_id='elearning'`, [org])
    expect(await send('/preview', input)).toEqual({ eligibleCount: 1, missingHireDateCount: 1, missingLearningAccessCount: 0 })
    expect(await send('', input)).toEqual({ ok: true })
    expect(await send('', input, 409)).toEqual({ error: 'conflict' })
    expect(await get()).toMatchObject({
      courses: [], rules: [{ ...input, assignedCount: 0, enabled: true }], notifications: { inbox: true, dingTalk: false },
    })
    await runDueElearningOnboarding(db, trainingEnv)
    expect(await get()).toMatchObject({ rules: [{ assignedCount: 1, lastError: null }] })
    expect(await send(path + '/run', {})).toEqual({ assignedCount: 0 })
    const records = () => get<{ rows: { deadline: string; assignedAt: string }[] }>(path + '/records?offset=0')
    const report = await records()
    expect(report).toMatchObject({ hasMore: false, rows: [{ learnerName: a, courseProgress: 'not_started', score: null }] })
    expect(Date.parse(report.rows[0].deadline) - Date.parse(report.rows[0].assignedAt)).toBe(7 * 86400000)
    expect((await client.query(`SELECT user_id FROM meta_record_subscription_notifications
      WHERE user_id = ANY($1::text[]) AND event_type = 'notification.sent'`, [users])).rows).toEqual([{ user_id: a }])
    const learner = { orgId: org, userId: a }
    expect(await listElearningLearnerCourses(db, learner)).toContainEqual(expect.objectContaining({
      courseVersionId: input.courseVersionId, access: expect.objectContaining({ kind: 'assignment' }), completed: false,
    }))
    const start = () => startElearningExam(db, { ...learner, itemId: published.examItemId })
    await expect(start()).rejects.toMatchObject({ code: 'prerequisite_incomplete' })
    const watch = await startElearningWatch(db, { ...learner, itemId: published.videoItemId })
    await client.query(`UPDATE elearning_learning_sessions SET last_event_at = clock_timestamp() - interval '20 seconds'
      WHERE org_id = $1 AND id = $2`, [org, watch.sessionId])
    const watched = await recordElearningHeartbeat(db, {
      ...learner, sessionId: watch.sessionId!, sequence: 1, positionMs: 10000, playing: true,
    })
    expect(watched.status).toBe('completed')
    expect(await records()).toMatchObject({ rows: [{ courseProgress: 'in_progress', score: null }] })
    const attempt = await start()
    const submitted = await submitElearningExam(db, {
      ...learner, attemptId: attempt.attemptId, answers: { [attempt.paper.questions[0].questionRevisionId]: ['a'] },
    })
    expect(submitted).toMatchObject({ status: 'graded', passed: true })
    expect(await records()).toMatchObject({ rows: [{ learnerName: a, courseProgress: 'completed',
      examStatus: 'passed', score: 10, maxScore: 10, completedAt: expect.any(String) }] })
    expect(await listElearningLearnerCourses(db, learner)).toContainEqual(expect.objectContaining({
      courseVersionId: input.courseVersionId, completed: true,
    }))
    // Collect into the local outbox only. No delivery adapter is started.
    await collectElearningNotificationEvents(db, { since: report.rows[0].assignedAt, assignments: true, results: true }, trainingEnv)
    const events = await client.query(`SELECT kind FROM elearning_notification_deliveries
      WHERE org_id = $1 AND recipient_user_id = $2 ORDER BY kind`, [org, a])
    expect(events.rows).toEqual([{ kind: 'result_published' }, { kind: 'training_available' }])
  })

  it('holds training and result events during organization suspension, including previously queued deliveries', async () => {
    const { input, published, path } = await setup()
    await client.query(`UPDATE platform_app_instances SET config_json='{"notificationsEnabled":true}'
      WHERE tenant_id=$1 AND app_id='elearning'`, [org])
    await send('', input)
    await tick()
    await watchVideo(published)
    await answer(published, 'a')
    const report = await get<{ rows: { assignedAt: string }[] }>(path + '/records')
    const collect = () => collectElearningNotificationEvents(db, {
      since: report.rows[0].assignedAt, assignments: true, results: true,
    }, trainingEnv)
    const events = async () => (await client.query(`SELECT id, kind FROM elearning_notification_deliveries
      WHERE org_id=$1 AND recipient_user_id=$2 ORDER BY kind`, [org, a])).rows
    await changeOrganizationStatus(client, org, 'suspend')
    await collect()
    expect(await events()).toEqual([])
    await changeOrganizationStatus(client, org, 'resume')
    await collect()
    await collect()
    const queued = await events()
    expect(queued.map(event => event.kind)).toEqual(['result_published', 'training_available'])
    // now() is frozen at the start of this rollback-only test transaction.
    await client.query('UPDATE elearning_notification_deliveries SET next_attempt_at=now() WHERE org_id=$1', [org])
    const eligible = () => Promise.all(queued.map(event => checkElearningEventNotificationEligibility(db,
      { orgId: org, deliveryId: event.id, recipientUserId: a }, { env: trainingEnv })))
    // Only the local lease kernel is used. Never prepare or call a provider.
    const worker = createRequire(__filename)('../../../../plugins/plugin-elearning/lib/notification-worker.cjs')
    const claim = async () => (await client.query<{ id: string; org_id: string; attempt_count: number }>(
      worker.CLAIM_SQL, [100, 60_000, 'synthetic'],
    )).rows.filter(row => row.org_id === org)
    await changeOrganizationStatus(client, org, 'suspend')
    expect(await eligible()).toEqual([false, false])
    expect(await claim()).toEqual([])
    await changeOrganizationStatus(client, org, 'resume')
    expect(await eligible()).toEqual([true, true])
    // A suspension may also land after claim but before the worker recheck.
    let paused = false
    const dispatch = vi.fn()
    const result = await worker.runNotificationDeliveryBatch({
      database: db, isEnabled: true, workerId: 'synthetic', dispatch,
      checkEligibility: async (row: { id: string }) => {
        if (!paused) {
          await changeOrganizationStatus(client, org, 'suspend')
          paused = true
        }
        return checkElearningEventNotificationEligibility(db, { orgId: org, deliveryId: row.id, recipientUserId: a }, { env: trainingEnv })
      },
    })
    expect(result).toMatchObject({ claimed: 2, released: 2, failed: 0 })
    expect(dispatch).not.toHaveBeenCalled()
    expect(await eligible()).toEqual([false, false])
    expect(await claim()).toEqual([])
    await changeOrganizationStatus(client, org, 'resume')
    // Resume after each eligibility read but before the worker finalizes the
    // refusal. Both idle deliveries must still be available on the next tick.
    const raced = await worker.runNotificationDeliveryBatch({
      database: db, isEnabled: true, workerId: 'synthetic', dispatch,
      checkEligibility: async (row: { id: string }) => {
        await changeOrganizationStatus(client, org, 'suspend')
        try {
          return await checkElearningEventNotificationEligibility(db,
            { orgId: org, deliveryId: row.id, recipientUserId: a }, { signalSuspension: true, env: trainingEnv })
        } finally {
          await changeOrganizationStatus(client, org, 'resume')
        }
      },
    })
    expect(raced).toMatchObject({ claimed: 2, released: 2, failed: 0, retrying: 0 })
    expect(dispatch).not.toHaveBeenCalled()
    const resumed = await claim()
    expect(resumed.map(row => row.id).sort()).toEqual(queued.map(row => row.id).sort())
    expect(await claim()).toEqual([])
    // Once dispatch has been claimed its outcome is uncertain. A later pause
    // must never put it back in the queue, even with a pre-send refusal code.
    const delivery = resumed[0]
    await client.query(`UPDATE elearning_notification_deliveries SET dispatch_state='claimed'
      WHERE org_id=$1 AND id=$2`, [org, delivery.id])
    await changeOrganizationStatus(client, org, 'suspend')
    expect(await worker.finalizeNotificationFailed(db, {
      deliveryId: delivery.id, workerId: 'synthetic', claimAttempt: delivery.attempt_count, code: worker.NOT_ELIGIBLE,
    })).toMatchObject({ ok: true, row: { status: 'failed' } })
    await changeOrganizationStatus(client, org, 'resume')
    expect(await claim()).toEqual([])
  })

  it('reconciles late HR entries after resume and respects revocations, inactive accounts and paused rules', async () => {
    const { path, input } = await setup()
    await send('', input)
    await send(path + '/state', { enabled: false })
    await runDueElearningOnboarding(db, trainingEnv)
    expect(await send(path + '/run', {}, 409)).toEqual({ error: 'conflict' })
    await client.query('UPDATE users SET hire_date=$1, is_active=false WHERE id=$2', [input.hireFrom, b])
    await send(path + '/state', { enabled: true })
    expect(await send(path + '/run', {})).toEqual({ assignedCount: 1 })
    await client.query(`UPDATE elearning_assignment_members SET revoked_at=now(), revoked_by=$3, revocation_reason='fixture'
      WHERE org_id=$1 AND course_version_id=$2`, [org, input.courseVersionId, admin])
    await client.query('UPDATE users SET is_active=true WHERE id=$1', [b])
    expect(await send(path + '/run', {})).toEqual({ assignedCount: 1 })
    expect(await send(path + '/run', {})).toEqual({ assignedCount: 0 })
    expect(await get(path + '/records')).toMatchObject({
      rows: [{ learnerName: a, assignmentStatus: 'revoked' }, { learnerName: b, assignmentStatus: 'assigned' }],
    })
    expect(await get(path + '/records?offset=1')).toMatchObject({ rows: [{ learnerName: b }] })
    expect((await client.query('SELECT id FROM meta_record_subscription_notifications WHERE user_id=ANY($1::text[])', [users])).rows).toHaveLength(0)
  })

  it('rolls back the assignment and batch link if the inbox write fails, then recovers once', async () => {
    const { input, path } = await setup()
    await send('', input)
    await client.query(`UPDATE platform_app_instances SET config_json='{"notificationsEnabled":true}'::jsonb
      WHERE tenant_id=$1 AND app_id='elearning'`, [org])
    const failure: ElearningAdminAccessDb = {
      ...db,
      transaction: fn => db.transaction(tx => fn({
        query: async (sql, values) => {
          if (sql.includes('INSERT INTO meta_record_subscription_notifications')) throw new Error('synthetic inbox failure')
          return tx.query(sql, values)
        },
      })),
    }
    await runDueElearningOnboarding(failure, trainingEnv)
    expect(await get()).toMatchObject({ rules: [{ assignedCount: 0, lastError: 'unavailable' }] })
    expect(await send(path + '/run', {})).toEqual({ assignedCount: 1 })
    expect(await send(path + '/run', {})).toEqual({ assignedCount: 0 })
    // Manual assignment has recovered. The owner's alert still needs its
    // own successful delivery before clearing the follow-up incident.
    expect(await get()).toMatchObject({ rules: [{ assignedCount: 1, lastError: 'unavailable' }] })
    await tick()
    await tick()
    expect(await listRecordSubscriptionNotifications(db.query.bind(db), { userId: learningAdmin }))
      .toMatchObject([{ message: expect.stringContaining('通知发送失败') }])
    expect(await get()).toMatchObject({ rules: [{ assignedCount: 1, lastError: null }] })
  })

  it('skips disabled installations, bounds each assignment, and keeps distinct pages across batches', async () => {
    const { input, path } = await setup()
    const newUsers = Array.from({ length: 50 }, () => randomUUID())
    await client.query(`INSERT INTO users(id, name, password_hash, role, is_active, activation_status, hire_date)
      SELECT id, id, 'fixture', 'user', true, 'activated', $2::date FROM unnest($1::text[]) id`, [newUsers, input.hireFrom])
    await client.query(`INSERT INTO user_orgs(user_id, org_id, is_active)
      SELECT id, $2, true FROM unnest($1::text[]) id`, [newUsers, org])
    await grantRead(newUsers)
    await send('', input)
    await client.query("UPDATE platform_app_instances SET status='inactive' WHERE tenant_id=$1", [org])
    await runDueElearningOnboarding(db, trainingEnv)
    expect(await get()).toMatchObject({ rules: [{ assignedCount: 0, lastRunAt: null }] })
    await client.query(`UPDATE platform_app_instances SET status='active', config_json='{"notificationsEnabled":true}'
      WHERE tenant_id=$1`, [org])
    await runDueElearningOnboarding(db, trainingEnv)
    expect(await get()).toMatchObject({ rules: [{ assignedCount: 50, lastError: null }] })
    expect(await send(path + '/run', {})).toEqual({ assignedCount: 1 })
    type Page = { rows: { learnerName: string }[]; hasMore: boolean }
    const page = await get<Page>(path + '/records')
    const next = await get<Page>(path + '/records?offset=50')
    expect([page.hasMore, page.rows.length, next.hasMore, next.rows.length]).toEqual([true, 50, false, 1])
    expect([...page.rows, ...next.rows].map(row => row.learnerName).sort()).toEqual([a, ...newUsers].sort())
    // Both batches become due together. Drain the 50-event page and retry.
    await client.query(`UPDATE elearning_assignments SET deadline=clock_timestamp()-interval '1 second'
      WHERE org_id=$1 AND course_version_id=$2`, [org, input.courseVersionId])
    await tick()
    await tick()
    await tick()
    const learners = [a, ...newUsers].sort()
    const delivered = await client.query(`SELECT user_id, message, record_id FROM meta_record_subscription_notifications
      WHERE user_id = ANY($1::text[])`, [[learningAdmin, ...learners]])
    for (const kind of ['新的学习任务', '已逾期']) {
      expect(delivered.rows.filter(row => row.message.includes(kind)).map(row => row.user_id).sort()).toEqual(learners)
    }
    const alerts = delivered.rows.filter(row => row.user_id === learningAdmin)
    expect(alerts).toHaveLength(2)
    expect(new Set(alerts.map(row => row.record_id)).size).toBe(2)
    expect(alerts.every(row => row.message.includes('逾期未完成'))).toBe(true)
  })

  it('locks the course version before rechecking a roster changed by a manual assignment', async () => {
    const { input } = await setup()
    await send('', input)
    const sequence: string[] = []
    const interleaved: ElearningAdminAccessDb = {
      ...db,
      transaction: fn => db.transaction(tx => fn({
        query: async (sql, values) => {
          const result = await tx.query(sql, values)
          if (values?.[0] !== org) return result
          if (sql.includes('FROM elearning_course_versions') && sql.includes('FOR NO KEY UPDATE')) {
            sequence.push('version locked')
          }
          if (sql.includes('FROM elearning_assignment_members prior')) {
            if (sequence.length === 0 && result.rows.some(row => row.id === a)) {
              // Reproduce the committed change between the two reads without
              // committing any of the synthetic fixture outside this transaction.
              await assignElearningDirect(db, { orgId: org, actorId: admin, courseVersionId: input.courseVersionId,
                sourceKey: randomUUID(), targetUserId: a })
              sequence.push('manual assignment')
            } else if (result.rows.length === 0) sequence.push('roster rechecked')
          }
          return result
        },
      })),
    }
    await runDueElearningOnboarding(interleaved, trainingEnv)
    expect(sequence).toEqual(['manual assignment', 'version locked', 'roster rechecked'])
    expect(await get()).toMatchObject({ rules: [{ assignedCount: 0, lastError: null }] })
    expect((await client.query(`SELECT source FROM elearning_assignment_members
      WHERE org_id=$1 AND course_version_id=$2 AND user_id=$3`, [org, input.courseVersionId, a])).rows)
      .toEqual([{ source: 'manual' }])
  })

  it('requires the current organization and admin rights and rejects untrusted selectors or dates', async () => {
    const { input, path } = await setup()
    expect(createElearningOnboardingRouter({ db, env })).toBeNull()
    for (const id of [a, manager]) {
      expect(await request(root, tokens.get(id)!, 403)).toEqual({ error: 'forbidden' })
    }
    expect(await request(root, sidlessToken, 401)).toEqual({ error: 'unauthenticated' })
    expect(await request(root, otherOrgToken, 200, { headers: { 'X-Tenant-Id': org } })).toMatchObject({ courses: [], rules: [] })
    expect(await request(root, otherOrgToken, 409, { body: input })).toEqual({ error: 'course_unavailable' })
    for (const bad of [{ orgId: otherOrg }, { userIds: [a] }, { dueDays: 0 }, { dueDays: 366 },
      { hireFrom: '2025-02-29' }, { hireFrom: '2001-01-01' }, { hireFrom: '9999-12-31' }]) {
      expect(await send('/preview', { ...input, ...bad }, 400)).toEqual({ error: 'invalid_input' })
    }
    await send('', input)
    await client.query('DELETE FROM user_roles WHERE user_id=$1', [learningAdmin])
    await runDueElearningOnboarding(db, trainingEnv)
    expect(await request(root, tokens.get(admin)!)).toMatchObject({ rules: [{ assignedCount: 0, lastError: 'owner_unavailable' }] })
    expect(await get(path + '/records', 403)).toEqual({ error: 'forbidden' })
  })

  it('keeps historical completion when withdrawal hides grades from both records and plan metrics', async () => {
    const { input, published, path } = await setup()
    const second = await videoExamCourse()
    await client.query("UPDATE users SET department='制造部' WHERE id=$1", [a])
    await send('', { ...input, planTitle: 'Orientation', additionalCourseVersionIds: [second.courseVersionId] })
    await tick()
    for (const lesson of [published, second]) {
      await watchVideo(lesson)
      await answer(lesson, lesson === published ? 'a' : 'b')
    }
    for (const status of ['active', 'withdrawn', 'active']) {
      await client.query('UPDATE elearning_courses SET status=$1 WHERE org_id=$2 AND id=$3', [status, org, published.courseId])
      const hidden = status === 'withdrawn'
      expect(await get(path + '/records')).toMatchObject({ rows: [{
        courseProgress: 'completed', examStatus: hidden ? 'unpublished' : 'passed', score: hidden ? null : 10,
      }] })
      const totals = { assigned: 2, completed: 1, attempted: hidden ? 1 : 2, passed: hidden ? 0 : 1 }
      expect(await get(path + '/summary')).toMatchObject({ total: totals, departments: [{ department: '制造部', ...totals }] })
    }
  })

  it.each(['first', 'retake', 'resume'])('handles a retired onboarding exam at %s without changing manual assignments', async stage => {
    const { input, published } = await setup(true, 2)
    await send('', input)
    await tick()
    await watchVideo(published)
    if (stage === 'retake') expect(await answer(published, 'b')).toMatchObject({ passed: false })
    const current = stage === 'resume' ? await sit(published) : null
    await assignElearningDirect(db, { orgId: org, actorId: admin, courseVersionId: published.courseVersionId,
      targetUserId: b, sourceKey: randomUUID() })
    await client.query("UPDATE elearning_exams SET status='retired' WHERE org_id=$1 AND id=$2", [org, published.examId])
    const list = await learn<{ courses: unknown[] }>('me/courses?includeAttemptsRemaining=true')
    const start = 'exams/items/' + published.examItemId + '/start'
    expect(list.courses).toContainEqual(expect.objectContaining({ courseVersionId: input.courseVersionId,
      exam: expect.objectContaining({ attemptsRemaining: 0 }) }))
    // B's role lives in the rollback-only transaction. Verify the legacy
    // pinned assignment using the same connection rather than a new session.
    const manual = { orgId: org, userId: b }
    expect(await listElearningLearnerCourses(db, { ...manual, includeAttemptsRemaining: true }, trainingEnv))
      .toContainEqual(expect.objectContaining({ courseVersionId: input.courseVersionId,
        exam: expect.objectContaining({ attemptsRemaining: 2 }) }))
    await watchVideo(published, manual)
    expect(await startElearningExam(db, { ...manual, itemId: published.examItemId }, trainingEnv)).toMatchObject({ attemptNo: 1 })
    if (current) {
      expect(await learn(start, {})).toMatchObject({ duplicate: true, attemptId: current.attemptId })
      expect(await answer(published, 'a')).toMatchObject({ passed: true })
    }
    expect(await learn(start, {}, 409)).toMatchObject({ error: 'exam_closed' })
    if (stage === 'retake') {
      // One normal start remains. An overlapping manual assignment grants
      // that start on a retired paper, but cannot unlock a training extra.
      await assignElearningDirect(db, { orgId: org, actorId: admin, courseVersionId: published.courseVersionId,
        targetUserId: a, sourceKey: randomUUID() })
      const available = async () => (await learn<{ courses: unknown[] }>('me/courses?includeAttemptsRemaining=true')).courses
      expect(await available()).toContainEqual(expect.objectContaining({ courseVersionId: input.courseVersionId,
        exam: expect.objectContaining({ attemptsRemaining: 1 }) }))
      expect(await learn(start, {})).toMatchObject({ attemptNo: 2, duplicate: false })
      expect(await answer(published, 'b')).toMatchObject({ passed: false })
      expect(await available()).toContainEqual(expect.objectContaining({ courseVersionId: input.courseVersionId,
        exam: expect.objectContaining({ attemptsRemaining: 0 }) }))
      expect(await learn(start, {}, 409)).toMatchObject({ error: 'exam_closed' })
    }
  })

  it('lets a new owner resume completion and certification after retirement without assigning again', async () => {
    const { input, published, path } = await setup()
    await client.query(`UPDATE platform_app_instances SET config_json='{"notificationsEnabled":true}' WHERE tenant_id=$1`, [org])
    await publishElearningCertificateTemplate(db, {
      orgId: org, actorId: learningAdmin, requestId: randomUUID(), certificateId: 'safety',
      name: 'Safety', templateText: '#name#', backgroundImageUrl: null,
    })
    await send('', { ...input, certificateKey: 'safety' })
    await tick()
    await watchVideo(published)
    await answer(published, 'a')
    await send(path + '/state', { enabled: false })
    await client.query("UPDATE elearning_exams SET status='retired' WHERE org_id=$1 AND id=$2", [org, published.examId])
    await client.query("UPDATE elearning_credit_rules SET status='retired' WHERE org_id=$1", [org])
    await client.query('UPDATE users SET hire_date=$1 WHERE id=$2', [input.hireFrom, b])
    await tick()
    expect(await listMyElearningCertificates(db, org, a)).toEqual([])
    expect(await get()).toMatchObject({ rules: [{ completionOnly: true, enabled: false }] })
    expect(await send('/preview', input, 409)).toEqual({ error: 'course_unavailable' })
    await request(root + path + '/state', tokens.get(admin)!, 200, { body: { enabled: true } })
    expect(await send(path + '/run', {}, 409)).toEqual({ error: 'course_unavailable' })
    await tick()
    await tick()
    expect(await get()).toMatchObject({ rules: [{ completionOnly: true, assignedCount: 1, enabled: true, lastError: null }] })
    expect(await listMyElearningCertificates(db, org, a)).toMatchObject([{ certificateId: 'safety' }])
    const messages = (userId: string) => listRecordSubscriptionNotifications(db.query.bind(db), { userId })
    expect(await messages(admin)).toMatchObject([{ message: expect.stringContaining('完成培训') }])
    expect(await messages(learningAdmin)).toEqual([])
    expect(await messages(b)).toEqual([])
    // Withdrawing the course is a separate condition. It still blocks resumption.
    await send(path + '/state', { enabled: false })
    await client.query("UPDATE elearning_courses SET status='withdrawn' WHERE org_id=$1 AND id=$2", [org, published.courseId])
    expect(await send(path + '/state', { enabled: true }, 409)).toEqual({ error: 'course_unavailable' })
  })

  it.each([1, 2])('treats a published exam past its immutable window as completion-only (max attempts %i)', async maxAttempts => {
    const { input } = await setup()
    // Set the historical window while the exam is still a draft. No sleep or
    // change to the published exam's immutable settings is required.
    const closed = await videoExamCourse({
      ...db,
      transaction: fn => db.transaction(tx => fn({
        query: async (sql, args) => {
          const result = await tx.query(sql, args)
          if (sql.includes('elearning-publish:insert-exam */')) {
            await tx.query(`UPDATE elearning_exams SET window_starts_at=now()-interval '2 days', max_attempts=$3,
              window_ends_at=now()-interval '1 day' WHERE org_id=$1 AND id=$2 AND status='draft'`, [org, args![0], maxAttempts])
          }
          return result
        },
      })),
    })
    await client.query(`INSERT INTO elearning_onboarding_rules
      (org_id,course_version_id,owner_id,hire_from,due_days,enabled,extra_attempts)
      VALUES ($1,$2,$3,$4,7,false,1)`, [org, closed.courseVersionId, learningAdmin, input.hireFrom])
    // One learner failed before closure and another would qualify if assignment restarted.
    await client.query('UPDATE users SET hire_date=$1 WHERE id=$2', [input.hireFrom, b])
    const prior = await assignElearningDirect(db, { orgId: org, actorId: admin, courseVersionId: closed.courseVersionId,
      targetUserId: a, sourceKey: randomUUID() })
    await client.query(`INSERT INTO elearning_onboarding_batches (org_id,course_version_id,assignment_id)
      VALUES ($1,$2,$3)`, [org, closed.courseVersionId, prior.assignmentId])
    await watchVideo(closed)
    const attemptId = randomUUID()
    await client.query(`INSERT INTO elearning_exam_attempts
      (id,org_id,exam_id,course_version_id,course_version_item_id,user_id,attempt_no,paper_snapshot,status,started_at)
      VALUES ($1,$2,$3,$4,$5,$6,1,'{"version":1}','started',now()-interval '36 hours')`,
    [attemptId, org, closed.examId, closed.courseVersionId, closed.examItemId, a])
    await client.query(`UPDATE elearning_exam_attempts SET status='submitted',answers='{}',
      submitted_at=now()-interval '35 hours' WHERE id=$1`, [attemptId])
    await client.query(`UPDATE elearning_exam_attempts SET status='graded',auto_score=0,total_score=10,
      passed=false,graded_at=now()-interval '35 hours' WHERE id=$1`, [attemptId])
    const path = '/' + closed.courseVersionId
    expect(await get()).toMatchObject({ rules: [{ completionOnly: true }], courses: [{ courseVersionId: input.courseVersionId }] })
    await send(path + '/state', { enabled: true })
    await tick()
    expect(await send(path + '/run', {}, 409)).toEqual({ error: 'course_unavailable' })
    expect(await get()).toMatchObject({ rules: [{ assignedCount: 1, enabled: true, lastError: null }] })
    await expect(sit(closed)).rejects.toMatchObject({ code: 'exam_closed' })
    expect(await listElearningLearnerCourses(db, { ...learner, includeAttemptsRemaining: true }, trainingEnv))
      .toContainEqual(expect.objectContaining({ courseVersionId: closed.courseVersionId,
        exam: expect.objectContaining({ attemptsRemaining: 0 }) }))
  })
})

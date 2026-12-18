import { randomUUID } from 'node:crypto'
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
import { publishElearningCourse } from '../../src/services/elearning-course-publish'
import { storeElearningContentRevision } from '../../src/services/elearning-content-revision-postgres'
import { recordElearningOpenCompletion } from '../../src/services/elearning-open-completion-postgres'
import type { readAssignmentResultsAnalysis } from '../../src/services/elearning-assignment-results-analysis'
import type { ElearningExportableAssignmentCohortPage } from '../../src/services/elearning-assignment-results-cohorts'
import type { saveResultSnapshot } from '../../src/services/elearning-assignment-results-snapshot'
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
const pinned = usePinnedServer()
pinned.setApp(app)

type AnalysisResult = NonNullable<Awaited<ReturnType<typeof readAssignmentResultsAnalysis>>> & { businessTimezone: string }
type Receipt = Awaited<ReturnType<typeof saveResultSnapshot>>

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
    await pool.query('DELETE FROM user_orgs WHERE user_id=ANY($1::text[])', [users])
    await pool.query('DELETE FROM users WHERE id=ANY($1::text[])', [users])
  } finally {
    await pool.end()
    vi.unstubAllEnvs()
  }
})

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
    const mediaId = randomUUID()
    await client.query(
      `INSERT INTO elearning_media(id,org_id,storage_key,mime_type,magic_mime_type,size_bytes,sha256,duration_ms,status,created_by)
       VALUES ($1,$2,$3,'video/mp4','video/mp4',1024,$4,60000,'ready',$5)`,
      [mediaId, org, randomUUID(), 'b'.repeat(64), admin],
    )
    const exam = await publishElearningCourse(db, {
      orgId: org, actorId: admin, requestId: randomUUID(), title: 'Exam roster', mediaId,
      passScore: 6, maxAttempts: 1, questions: [{
        questionType: 'single_choice', prompt: 'Pick one',
        options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctOptionIds: ['a'], points: 10,
      }],
    })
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

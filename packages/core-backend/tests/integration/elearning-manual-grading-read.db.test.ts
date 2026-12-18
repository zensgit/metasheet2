/**
 * E-learning L3 manual-grading queue/detail gate against fully migrated
 * PostgreSQL. DATABASE_URL is mandatory; missing infrastructure must fail.
 */
import { createHash, randomUUID } from 'node:crypto'

import { read, utils } from 'xlsx'
import { accessSharedGrades, manageGradeMembers } from '../../src/services/elearning-grade-sharing'
import { readElearningGradebook } from '../../src/services/elearning-gradebook'
import { submitElearningManualGrade } from '../../src/services/elearning-manual-grading'

import { afterAll, describe, expect, it } from 'vitest'
import { Pool, type PoolClient } from 'pg'

import {
  getElearningManualGradingDetail,
  listElearningManualGradingQueue,
  type ElearningManualGradingReadDb,
  type ElearningManualGradingReadQueryable,
} from '../../src/services/elearning-manual-grading-read'

const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) {
  throw new Error(
    'e-learning manual-grading read gate requires DATABASE_URL; refusing skip-shaped green',
  )
}

const pool = new Pool({ connectionString: DATABASE_URL, max: 4 })
const NS = `el-manual-read-${process.pid}-${Date.now().toString(36)}`

class ClientDb implements ElearningManualGradingReadDb {
  private savepoint = 0

  constructor(private readonly client: PoolClient) {}

  async query(sql: string, params?: unknown[]) {
    const result = await this.client.query(sql, params as never)
    return {
      rows: result.rows as Array<Record<string, unknown>>,
      rowCount: result.rowCount,
    }
  }

  async transaction<T>(
    handler: (tx: ElearningManualGradingReadQueryable) => Promise<T>,
  ): Promise<T> {
    const savepoint = `elearning_manual_read_${++this.savepoint}`
    await this.client.query(`SAVEPOINT ${savepoint}`)
    try {
      const result = await handler({
        query: async (sql, params) => {
          const queryResult = await this.client.query(sql, params as never)
          return {
            rows: queryResult.rows as Array<Record<string, unknown>>,
            rowCount: queryResult.rowCount,
          }
        },
      })
      await this.client.query(`RELEASE SAVEPOINT ${savepoint}`)
      return result
    } catch (error) {
      await this.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`)
      await this.client.query(`RELEASE SAVEPOINT ${savepoint}`)
      throw error
    }
  }
}

type Fixture = {
  versionId: string
  orgId: string
  managerId: string
  noScopeManagerId: string
  inScopeLearnerId: string
  outsideLearnerId: string
  inScopeAttemptId: string
  outsideAttemptId: string
  shortRevisionIds: [string, string]
}

async function withRolledBackDb(
  run: (client: PoolClient, db: ClientDb) => Promise<void>,
): Promise<void> {
  const client = await pool.connect()
  await client.query('BEGIN')
  try {
    await run(client, new ClientDb(client))
  } finally {
    await client.query('ROLLBACK')
    client.release()
  }
}

async function seedUser(
  client: PoolClient,
  userId: string,
  orgId: string,
): Promise<void> {
  await client.query(
    `INSERT INTO users (
       id, email, name, password_hash, role, permissions,
       is_active, is_admin, activation_status, local_password_set,
       must_change_password, created_at, updated_at
     ) VALUES (
       $1, $2, $1, 'x', 'user', '[]'::jsonb,
       TRUE, FALSE, 'activated', TRUE, FALSE, now(), now()
     )`,
    [userId, `${randomUUID()}@elearning-read.test`],
  )
  await client.query(
    `INSERT INTO user_orgs (user_id, org_id, is_active)
     VALUES ($1, $2, TRUE)`,
    [userId, orgId],
  )
}

async function seedDirectoryUser(
  client: PoolClient,
  userId: string,
  integrationId: string,
  departmentId: string,
): Promise<void> {
  const accountId = randomUUID()
  const externalId = `${NS}-${randomUUID()}`
  await client.query(
    `INSERT INTO directory_accounts (
       id, integration_id, provider, external_user_id, external_key,
       name, is_active
     ) VALUES ($1, $2, 'dingtalk', $3, $3, $4, TRUE)`,
    [accountId, integrationId, externalId, userId],
  )
  await client.query(
    `INSERT INTO directory_account_departments (
       directory_account_id, directory_department_id, is_primary
     ) VALUES ($1, $2, TRUE)`,
    [accountId, departmentId],
  )
  await client.query(
    `INSERT INTO directory_account_links (
       id, directory_account_id, local_user_id, link_status
     ) VALUES ($1, $2, $3, 'linked')`,
    [randomUUID(), accountId, userId],
  )
}

async function seedAttempt(
  client: PoolClient,
  input: {
    orgId: string
    examId: string
    versionId: string
    itemId: string
    userId: string
    snapshot: Record<string, unknown>
    answers: Record<string, unknown>
    withManualGrade: boolean
    shortRevisionId: string
    graderId: string
  },
): Promise<string> {
  const attemptId = randomUUID()
  await client.query(
    `INSERT INTO elearning_exam_attempts (
       id, org_id, exam_id, course_version_id, course_version_item_id,
       user_id, attempt_no, paper_snapshot, status
     ) VALUES ($1, $2, $3, $4, $5, $6, 1, $7::jsonb, 'started')`,
    [
      attemptId,
      input.orgId,
      input.examId,
      input.versionId,
      input.itemId,
      input.userId,
      JSON.stringify(input.snapshot),
    ],
  )
  await client.query(
    `UPDATE elearning_exam_attempts
        SET status = 'submitted', answers = $1::jsonb,
            submitted_at = clock_timestamp()
      WHERE org_id = $2 AND id = $3`,
    [JSON.stringify(input.answers), input.orgId, attemptId],
  )
  await client.query(
    `INSERT INTO elearning_grading_records (
       org_id, attempt_id, kind, score, max_score, details, grader_id
     ) VALUES ($1, $2, 'auto', 5, 5, '{}'::jsonb, 'system:auto')`,
    [input.orgId, attemptId],
  )
  await client.query(
    `UPDATE elearning_exam_attempts
        SET status = 'awaiting_manual', auto_score = 5
      WHERE org_id = $1 AND id = $2`,
    [input.orgId, attemptId],
  )
  if (input.withManualGrade) {
    await client.query(
      `INSERT INTO elearning_grading_records (
         org_id, attempt_id, kind, question_revision_id, request_id,
         seq, score, max_score, details, grader_id
       ) VALUES (
         $1, $2, 'manual', $3, $4, 2, 3, 4, $5::jsonb, $6
       )`,
      [
        input.orgId,
        attemptId,
        input.shortRevisionId,
        randomUUID(),
        JSON.stringify({
          domain: 'elearning.manual-grade.v1',
          version: 1,
          comment: 'Good structure',
        }),
        input.graderId,
      ],
    )
    await client.query(
      `UPDATE elearning_exam_attempts
          SET manual_score = 3
        WHERE org_id = $1 AND id = $2`,
      [input.orgId, attemptId],
    )
  }
  return attemptId
}

async function seedFixture(client: PoolClient): Promise<Fixture> {
  const orgId = `${NS}-org`
  const managerId = `${NS}-manager`
  const noScopeManagerId = `${NS}-manager-no-scope`
  const inScopeLearnerId = `${NS}-learner-in`
  const outsideLearnerId = `${NS}-learner-out`
  for (const userId of [
    managerId,
    noScopeManagerId,
    inScopeLearnerId,
    outsideLearnerId,
  ]) {
    await seedUser(client, userId, orgId)
  }

  const integrationId = randomUUID()
  const allowedDepartmentId = randomUUID()
  const outsideDepartmentId = randomUUID()
  await client.query(
    `INSERT INTO directory_integrations (
       id, org_id, provider, name, status, corp_id
     ) VALUES ($1, $2, 'dingtalk', $3, 'active', $4)`,
    [integrationId, orgId, `${NS}-integration`, `${NS}-corp`],
  )
  await client.query(
    `INSERT INTO directory_departments (
       id, integration_id, provider, external_department_id,
       external_parent_department_id, name, is_active
     ) VALUES
       ($1, $3, 'dingtalk', 'allowed', NULL, 'Allowed', TRUE),
       ($2, $3, 'dingtalk', 'outside', NULL, 'Outside', TRUE)`,
    [allowedDepartmentId, outsideDepartmentId, integrationId],
  )
  await seedDirectoryUser(
    client,
    inScopeLearnerId,
    integrationId,
    allowedDepartmentId,
  )
  await seedDirectoryUser(
    client,
    outsideLearnerId,
    integrationId,
    outsideDepartmentId,
  )
  await client.query(
    `INSERT INTO elearning_admin_scopes (
       org_id, user_id, directory_integration_id, directory_provider,
       directory_department_id, include_children, granted_by
     ) VALUES ($1, $2, $3, 'dingtalk', $4, FALSE, $2)`,
    [orgId, managerId, integrationId, allowedDepartmentId],
  )

  const courseId = randomUUID()
  const versionId = randomUUID()
  const examId = randomUUID()
  const itemId = randomUUID()
  const questionIds = [randomUUID(), randomUUID(), randomUUID()]
  const revisionIds = [randomUUID(), randomUUID(), randomUUID()] as const
  await client.query(
    `INSERT INTO elearning_courses (id, org_id, title, status, created_by)
     VALUES ($1, $2, 'Read course', 'active', $3)`,
    [courseId, orgId, managerId],
  )
  await client.query(
    `INSERT INTO elearning_course_versions (
       id, org_id, course_id, version, status, title, created_by
     ) VALUES ($1, $2, $3, 1, 'draft', 'Read course v1', $4)`,
    [versionId, orgId, courseId, managerId],
  )
  await client.query(
    `INSERT INTO elearning_exams (
       id, org_id, title, status, pass_score, max_attempts, created_by
     ) VALUES ($1, $2, 'Read exam', 'draft', 10, 1, $3)`,
    [examId, orgId, managerId],
  )
  await client.query(
    `INSERT INTO elearning_course_version_items (
       id, org_id, course_version_id, item_type, position, exam_id
     ) VALUES ($1, $2, $3, 'exam', 1, $4)`,
    [itemId, orgId, versionId, examId],
  )
  for (const questionId of questionIds) {
    await client.query(
      `INSERT INTO elearning_questions (id, org_id, created_by)
       VALUES ($1, $2, $3)`,
      [questionId, orgId, managerId],
    )
  }
  await client.query(
    `INSERT INTO elearning_question_revisions (
       id, org_id, question_id, revision, question_type, prompt, options,
       answer_key, points, explanation, created_by
     ) VALUES
       ($1, $4, $6, 1, 'single_choice', 'Objective secret',
        '[{"id":"a","text":"A"},{"id":"b","text":"B"}]'::jsonb,
        '{"correct":["a"]}'::jsonb, 5, 'Objective explanation', $5),
       ($2, $4, $7, 1, 'short_answer', 'Explain one', '[]'::jsonb,
        '{}'::jsonb, 4, 'Private rubric one', $5),
       ($3, $4, $8, 1, 'short_answer', 'Explain two', '[]'::jsonb,
        '{}'::jsonb, 6, 'Private rubric two', $5)`,
    [
      revisionIds[0],
      revisionIds[1],
      revisionIds[2],
      orgId,
      managerId,
      questionIds[0],
      questionIds[1],
      questionIds[2],
    ],
  )

  const snapshot = {
    domain: 'elearning.exam.paper.v1',
    version: 2,
    examId,
    passScore: 10,
    questions: [
      {
        position: 1,
        questionRevisionId: revisionIds[0],
        questionId: questionIds[0],
        questionType: 'single_choice',
        prompt: 'Objective secret',
        options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }],
        points: 5,
        answerKey: { correct: ['a'] },
        explanation: 'Objective explanation',
      },
      {
        position: 2,
        questionRevisionId: revisionIds[1],
        questionId: questionIds[1],
        questionType: 'short_answer',
        prompt: 'Explain one',
        options: [],
        points: 4,
        answerKey: {},
        explanation: 'Private rubric one',
      },
      {
        position: 3,
        questionRevisionId: revisionIds[2],
        questionId: questionIds[2],
        questionType: 'short_answer',
        prompt: 'Explain two',
        options: [],
        points: 6,
        answerKey: {},
        explanation: 'Private rubric two',
      },
    ],
  }
  const answers = {
    [revisionIds[0]]: ['a'],
    [revisionIds[1]]: 'Learner answer one',
    [revisionIds[2]]: 'Learner answer two',
  }
  const inScopeAttemptId = await seedAttempt(client, {
    orgId,
    examId,
    versionId,
    itemId,
    userId: inScopeLearnerId,
    snapshot,
    answers,
    withManualGrade: true,
    shortRevisionId: revisionIds[1],
    graderId: managerId,
  })
  const outsideAttemptId = await seedAttempt(client, {
    orgId,
    examId,
    versionId,
    itemId,
    userId: outsideLearnerId,
    snapshot,
    answers,
    withManualGrade: false,
    shortRevisionId: revisionIds[1],
    graderId: managerId,
  })
  return {
    versionId,
    orgId,
    managerId,
    noScopeManagerId,
    inScopeLearnerId,
    outsideLearnerId,
    inScopeAttemptId,
    outsideAttemptId,
    shortRevisionIds: [revisionIds[1], revisionIds[2]],
  }
}

afterAll(async () => {
  await pool.end()
})

describe('e-learning manual-grading read service (real PostgreSQL)', () => {
  it('scope-filters queue/detail and returns only closed short-answer DTOs', async () => {
    await withRolledBackDb(async (client, db) => {
      const fixture = await seedFixture(client)
      const scoped = await listElearningManualGradingQueue(db, {
        orgId: fixture.orgId,
        actorId: fixture.managerId,
        isGlobalAdmin: false,
        page: 1,
        pageSize: 10,
      })
      expect(scoped).toEqual({
        items: [expect.objectContaining({
          attemptId: fixture.inScopeAttemptId,
          userId: fixture.inScopeLearnerId,
          examTitle: 'Read exam',
          courseTitle: 'Read course v1',
          autoScore: 5,
          manualScore: 3,
          paperMaxScore: 15,
          gradedQuestions: 1,
          manualQuestions: 2,
        })],
        page: 1,
        pageSize: 10,
        hasMore: false,
      })
      expect(JSON.stringify(scoped)).not.toContain(fixture.outsideLearnerId)
      expect(JSON.stringify(scoped)).not.toContain('Objective secret')

      const detail = await getElearningManualGradingDetail(db, {
        orgId: fixture.orgId,
        actorId: fixture.managerId,
        isGlobalAdmin: false,
        attemptId: fixture.inScopeAttemptId,
      })
      expect(detail.questions).toEqual([
        {
          questionRevisionId: fixture.shortRevisionIds[0],
          position: 2,
          prompt: 'Explain one',
          points: 4,
          learnerAnswer: 'Learner answer one',
          grade: expect.objectContaining({
            score: 3,
            maxScore: 4,
            comment: 'Good structure',
            graderId: fixture.managerId,
          }),
        },
        {
          questionRevisionId: fixture.shortRevisionIds[1],
          position: 3,
          prompt: 'Explain two',
          points: 6,
          learnerAnswer: 'Learner answer two',
          grade: null,
        },
      ])
      const serialized = JSON.stringify(detail)
      expect(serialized).not.toContain('Objective secret')
      expect(serialized).not.toContain('Objective explanation')
      expect(serialized).not.toContain('Private rubric')
      expect(serialized).not.toContain('answerKey')
      expect(serialized).not.toContain('requestId')

      await expect(getElearningManualGradingDetail(db, {
        orgId: fixture.orgId,
        actorId: fixture.managerId,
        isGlobalAdmin: false,
        attemptId: fixture.outsideAttemptId,
      })).rejects.toMatchObject({ code: 'not_found' })
      await expect(listElearningManualGradingQueue(db, {
        orgId: fixture.orgId,
        actorId: fixture.noScopeManagerId,
        isGlobalAdmin: false,
      })).rejects.toMatchObject({ code: 'scope_required' })

      const globalPage = await listElearningManualGradingQueue(db, {
        orgId: fixture.orgId,
        actorId: fixture.managerId,
        isGlobalAdmin: true,
        page: 1,
        pageSize: 1,
      })
      expect(globalPage.items).toHaveLength(1)
      expect(globalPage.hasMore).toBe(true)
      expect(globalPage.items[0]?.attemptId).toBe(fixture.inScopeAttemptId)
      const globalPageTwo = await listElearningManualGradingQueue(db, {
        orgId: fixture.orgId,
        actorId: fixture.managerId,
        isGlobalAdmin: true,
        page: 2,
        pageSize: 1,
      })
      expect(globalPageTwo.items.map((item) => item.attemptId)).toEqual([
        fixture.outsideAttemptId,
      ])
      expect(globalPageTwo.hasMore).toBe(false)
      const otherOrgQueue = await listElearningManualGradingQueue(db, {
        orgId: `${fixture.orgId}-other`,
        actorId: fixture.managerId,
        isGlobalAdmin: true,
      })
      expect(otherOrgQueue.items).toEqual([])
      await expect(getElearningManualGradingDetail(db, {
        orgId: `${fixture.orgId}-other`,
        actorId: fixture.managerId,
        isGlobalAdmin: true,
        attemptId: fixture.inScopeAttemptId,
      })).rejects.toMatchObject({ code: 'not_found' })

      await client.query(
        `UPDATE elearning_exam_attempts
            SET status = 'graded', total_score = 15, passed = FALSE,
                graded_at = clock_timestamp()
          WHERE org_id = $1 AND id = $2`,
        [fixture.orgId, fixture.outsideAttemptId],
      )
      const afterFinalization = await listElearningManualGradingQueue(db, {
        orgId: fixture.orgId,
        actorId: fixture.managerId,
        isGlobalAdmin: true,
      })
      expect(afterFinalization.items.map((item) => item.attemptId)).toEqual([
        fixture.inScopeAttemptId,
      ])
      await expect(getElearningManualGradingDetail(db, {
        orgId: fixture.orgId,
        actorId: fixture.managerId,
        isGlobalAdmin: true,
        attemptId: fixture.outsideAttemptId,
      })).rejects.toMatchObject({ code: 'not_found' })

      await client.query(
        `UPDATE elearning_exam_attempts
            SET manual_score = 9
          WHERE org_id = $1 AND id = $2`,
        [fixture.orgId, fixture.inScopeAttemptId],
      )
      await expect(listElearningManualGradingQueue(db, {
        orgId: fixture.orgId,
        actorId: fixture.managerId,
        isGlobalAdmin: true,
      })).rejects.toMatchObject({ code: 'unavailable' })
      await expect(getElearningManualGradingDetail(db, {
        orgId: fixture.orgId,
        actorId: fixture.managerId,
        isGlobalAdmin: true,
        attemptId: fixture.inScopeAttemptId,
      })).rejects.toMatchObject({ code: 'unavailable' })
    })
  })
})

describe('e-learning gradebook (real PostgreSQL and XLSX)', () => {
  it('limits the course list, attempts and downloaded file to the same scope and audits the exact bytes', async () => {
    await withRolledBackDb(async (client, db) => {
      const f = await seedFixture(client)
      const actor = { orgId: f.orgId, actorId: f.managerId, isGlobalAdmin: false }
      const list = () => readElearningGradebook(db, actor, { kind: 'results', versionId: f.versionId })
      const download = () => readElearningGradebook(db, actor, { kind: 'export', versionId: f.versionId })
      await client.query("UPDATE users SET name = '=1+2' WHERE id = $1", [f.inScopeLearnerId])
      expect(await readElearningGradebook(db, actor, { kind: 'courses' })).toEqual({ items: [
        { courseVersionId: f.versionId, title: 'Read course v1', version: 1, attemptCount: 1, privateTableId: null },
      ] })
      const before = await list()
      expect(before).toEqual({ items: [{
        learnerName: '=1+2', examTitle: 'Read exam', attemptNo: 1,
        submittedAt: expect.any(String), status: 'awaiting_manual',
        autoScore: 5, manualScore: null, earnedScore: null, paperMaxScore: null, passed: null,
      }] })
      await submitElearningManualGrade(db, {
        orgId: f.orgId, actorId: f.managerId, isGlobalAdmin: false,
        attemptId: f.inScopeAttemptId, questionRevisionId: f.shortRevisionIds[1],
        requestId: randomUUID(), score: 2, comment: 'Private feedback',
      })
      const after = await list()
      expect(after).toEqual({ items: [{
        ...before.items[0], status: 'graded', autoScore: 5, manualScore: 5,
        earnedScore: 10, paperMaxScore: 15, passed: true,
      }] })
      const { file } = await download()
      const book = read(file, { type: 'buffer' })
      expect(book.SheetNames).toEqual(['成绩'])
      const sheet = book.Sheets['成绩']!
      expect(utils.sheet_to_json(sheet, { header: 1 })).toEqual([
        ['姓名', '课程', '版本', '考试', '第几次', '提交时间（UTC）', '客观分', '人工分', '得分', '满分', '状态', '是否通过'],
        ['=1+2', 'Read course v1', 1, 'Read exam', 1, before.items[0].submittedAt, 5, 5, 10, 15, '已阅卷', '通过'],
      ])
      expect(sheet.A2.t).toBe('s')
      expect(sheet.A2.f).toBeUndefined()
      const audit = await client.query(
        "SELECT user_name, action_details FROM audit_logs WHERE event_type = 'elearning.gradebook.export' AND resource_id = $1",
        [f.versionId],
      )
      expect(audit.rows).toEqual([{ user_name: f.managerId, action_details: {
        orgId: f.orgId, scope: { kind: 'departments', count: 1, digest: expect.stringMatching(/^[0-9a-f]{64}$/) },
        statuses: ['graded', 'awaiting_manual'], rowCount: 1,
        sha256: createHash('sha256').update(file).digest('hex'), expiresAt: expect.any(String),
      } }])
      actor.isGlobalAdmin = true
      const all = await list()
      expect(all.items).toHaveLength(2)
      expect(all.items[0]).toEqual({
        ...before.items[0], learnerName: f.outsideLearnerId, submittedAt: expect.any(String),
      })
      const pendingFile = await download()
      const pendingSheet = read(pendingFile.file).Sheets['成绩']!
      expect(utils.sheet_to_json(pendingSheet, { header: 1 })[1]).toEqual([
        f.outsideLearnerId, 'Read course v1', 1, 'Read exam', 1, all.items[0].submittedAt, 5, '', '', '', '待阅卷', '',
      ])
      await client.query("UPDATE elearning_admin_scopes SET revoked_at = now(), revoked_by = $1, revocation_reason = 'test' WHERE user_id = $1", [f.managerId])
      actor.isGlobalAdmin = false
      await expect(download()).rejects.toMatchObject({ code: 'scope_required' })
    })
  })

  it('keeps private tables owner-only even for another administrator, and rechecks current scores and scope', async () => {
    await withRolledBackDb(async (client, db) => {
      const f = await seedFixture(client)
      const owner = { actorId: f.managerId, orgId: f.orgId, isGlobalAdmin: true }
      const other = { ...owner, actorId: f.noScopeManagerId }
      const save = { kind: 'saveTable', versionId: f.versionId } as const
      const created = await readElearningGradebook(db, owner, save)
      expect(created).toEqual({ tableId: expect.stringMatching(/^[0-9a-f-]{36}$/) })
      expect(await readElearningGradebook(db, owner, save)).toEqual(created)
      const open = { kind: 'table', tableId: created.tableId } as const
      const summary = { courseVersionId: f.versionId, title: 'Read course v1', version: 1, attemptCount: 2 }
      expect(await readElearningGradebook(db, owner, { kind: 'courses' })).toEqual({
        items: [{ ...summary, privateTableId: created.tableId }],
      })
      expect(await readElearningGradebook(db, other, { kind: 'courses' })).toEqual({
        items: [{ ...summary, privateTableId: null }],
      })
      await expect(readElearningGradebook(db, other, open)).rejects.toMatchObject({ code: 'not_found' })
      const separate = await readElearningGradebook(db, other, save)
      expect(separate.tableId).not.toBe(created.tableId)
      await expect(readElearningGradebook(db, owner, { kind: 'table', tableId: separate.tableId }))
        .rejects.toMatchObject({ code: 'not_found' })
      const secondOrg = f.orgId + '-two'
      await client.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [owner.actorId, secondOrg])
      await expect(readElearningGradebook(db, { ...owner, orgId: secondOrg }, open))
        .rejects.toMatchObject({ code: 'not_found' })
      const before = await readElearningGradebook(db, owner, open)
      expect(before.items).toHaveLength(2)
      await submitElearningManualGrade(db, {
        ...owner, attemptId: f.inScopeAttemptId, questionRevisionId: f.shortRevisionIds[1],
        requestId: randomUUID(), score: 0, comment: null,
      })
      owner.isGlobalAdmin = false
      const latest = await readElearningGradebook(db, owner, open)
      expect(latest).toEqual({ courseVersionId: f.versionId, revision: 0, columns: [], items: [{
        attemptId: f.inScopeAttemptId, cells: {},
        learnerName: f.inScopeLearnerId, examTitle: 'Read exam', attemptNo: 1,
        submittedAt: expect.any(String), status: 'graded', autoScore: 5,
        manualScore: 3, earnedScore: 8, paperMaxScore: 15, passed: false,
      }] })
      const generic = await client.query(
        `SELECT id FROM meta_sheets WHERE id = $1 UNION ALL
         SELECT id FROM meta_bases WHERE id = $1 UNION ALL
         SELECT id FROM meta_records WHERE sheet_id = $1`, [created.tableId],
      )
      expect(generic.rows).toEqual([])
      await client.query('UPDATE user_orgs SET is_active = FALSE WHERE user_id = $1 AND org_id = $2', [owner.actorId, owner.orgId])
      await expect(readElearningGradebook(db, owner, open)).rejects.toMatchObject({ code: 'forbidden' })
    })
  })

  it('saves only private work on current attempts, recomputes after grading and rejects stale or unauthorized edits', async () => {
    await withRolledBackDb(async (client, db) => {
      const f = await seedFixture(client)
      const owner = { actorId: f.managerId, orgId: f.orgId, isGlobalAdmin: false }
      const { tableId } = await readElearningGradebook(db, owner, { kind: 'saveTable', versionId: f.versionId })
      const open = () => readElearningGradebook(db, owner, { kind: 'table', tableId })
      const edit = (revision: number, change: object, actor = owner) =>
        readElearningGradebook(db, actor, { kind: 'edit', tableId, body: { revision, ...change } })
      const add = { op: 'addColumn', name: 'Bonus', type: 'number' }
      const empty = await open()
      expect(empty).toMatchObject({ revision: 0, columns: [], items: [{ attemptId: f.inScopeAttemptId, cells: {} }] })
      await expect(edit(0, add, { ...owner, isGlobalAdmin: true, actorId: f.noScopeManagerId }))
        .rejects.toMatchObject({ code: 'not_found' })
      const secondOrg = f.orgId + '-private'
      await client.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [owner.actorId, secondOrg])
      await expect(edit(0, add, { ...owner, orgId: secondOrg, isGlobalAdmin: true }))
        .rejects.toMatchObject({ code: 'not_found' })
      const added = await edit(0, add)
      const id = added.columns[0].id
      expect(added.columns).toEqual([{ id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: 'Bonus', type: 'number' }])
      const set = { op: 'setCell', attemptId: f.inScopeAttemptId, columnId: id, value: 2 }
      await expect(edit(0, set)).rejects.toMatchObject({ code: 'revision_conflict' })
      await expect(edit(1, { ...set, attemptId: f.outsideAttemptId })).rejects.toMatchObject({ code: 'not_found' })
      await expect(edit(1, { ...set, value: '2' })).rejects.toMatchObject({ code: 'invalid_input' })
      await expect(edit(1, { ...set, columnId: 'earnedScore' })).rejects.toMatchObject({ code: 'invalid_input' })
      await expect(edit(1, { ...add, name: 'bonus' })).rejects.toMatchObject({ code: 'invalid_column' })
      await expect(edit(1, { ...add, name: '总分' })).rejects.toMatchObject({ code: 'invalid_column' })
      expect((await edit(1, set)).items[0].cells).toEqual({ [id]: 2 })
      const formula = { op: 'addColumn', type: 'formula', name: 'Adjusted', expression: '{earnedScore}+{' + id + '}' }
      await expect(edit(2, { ...formula, expression: '{learnerName}+2' })).rejects.toMatchObject({ code: 'invalid_column' })
      const calculated = await edit(2, formula)
      const result = calculated.columns[1].id
      expect(calculated.items[0].cells).toEqual({ [id]: 2, [result]: null })
      await expect(edit(3, { ...set, columnId: result })).rejects.toMatchObject({ code: 'invalid_input' })
      await expect(edit(3, { op: 'removeColumn', columnId: id })).rejects.toMatchObject({ code: 'invalid_column' })
      await submitElearningManualGrade(db, {
        ...owner, attemptId: f.inScopeAttemptId, questionRevisionId: f.shortRevisionIds[1],
        requestId: randomUUID(), score: 2, comment: null,
      })
      const updated = await open()
      expect(updated.items[0]).toMatchObject({ earnedScore: 10, cells: { [id]: 2, [result]: 12 } })
      const removed = await edit(3, { op: 'removeColumn', columnId: result })
      expect(removed.items[0].cells).toEqual({ [id]: 2 })
      expect((await edit(4, { ...set, value: null })).items[0].cells).toEqual({ [id]: null })
      const note = (await edit(5, { op: 'addColumn', name: 'Follow up', type: 'text' })).columns[1].id
      const text = { ...set, columnId: note, value: 'private note' }
      await edit(6, text)
      expect((await open()).items[0].cells).toEqual({ [id]: null, [note]: 'private note' })
      const both = await edit(7, { ...text, value: 'different', attemptId: f.outsideAttemptId }, { ...owner, isGlobalAdmin: true })
      expect(both.items.map(item => item.cells[note])).toEqual(['different', 'private note'])
      expect((await open()).items.map(item => item.cells[note])).toEqual(['private note'])
      const other = await readElearningGradebook(db, { ...owner, actorId: f.noScopeManagerId, isGlobalAdmin: true },
        { kind: 'saveTable', versionId: f.versionId })
      const otherView = await readElearningGradebook(db, { ...owner, actorId: f.noScopeManagerId, isGlobalAdmin: true },
        { kind: 'table', tableId: other.tableId })
      expect(otherView.columns).toEqual([])
      expect(otherView.items.map(row => row.cells)).toEqual([{}, {}])
      const audit = await client.query("SELECT action_details FROM audit_logs WHERE event_type = 'elearning.gradebook.edit_table' AND resource_id = $1", [tableId])
      expect(audit.rowCount).toBe(8)
      expect(JSON.stringify(audit.rows)).not.toContain('private note')
      await client.query('SAVEPOINT grade_edit_audit')
      await client.query('CREATE TEMP TABLE audit_logs (LIKE public.audit_logs INCLUDING DEFAULTS, CHECK (false)) ON COMMIT DROP')
      await expect(edit(8, set)).rejects.toMatchObject({ code: '23514' })
      expect((await open()).revision).toBe(8)
      expect((await open()).items[0].cells[id]).toBeNull()
      await client.query('ROLLBACK TO SAVEPOINT grade_edit_audit')
      const clean = await edit(8, { op: 'removeColumn', columnId: note })
      expect(clean.items[0].cells).toEqual({ [id]: null })
      expect((await client.query('SELECT cells FROM elearning_private_grade_rows WHERE table_id=$1', [tableId])).rows
        .every(row => Object.keys(row.cells).length === 0)).toBe(true)
      await client.query("UPDATE elearning_admin_scopes SET revoked_at = now(), revoked_by = $1, revocation_reason = 'test' WHERE user_id = $1", [f.managerId])
      await expect(edit(9, set)).rejects.toMatchObject({ code: 'scope_required' })
      await expect(open()).rejects.toMatchObject({ code: 'scope_required' })
    })
  })

  it('rejects revoked actors, excludes other tenants and withholds files when audit fails', async () => {
    await withRolledBackDb(async (client, db) => {
      const f = await seedFixture(client)
      const actor = { actorId: f.noScopeManagerId, orgId: f.orgId, isGlobalAdmin: false }
      const download = () => readElearningGradebook(db, actor, { kind: 'export', versionId: f.versionId })
      await expect(download()).rejects.toMatchObject({ code: 'scope_required' })
      actor.isGlobalAdmin = true
      actor.orgId = f.orgId + '-other'
      await expect(download()).rejects.toMatchObject({ code: 'forbidden' })
      await client.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [actor.actorId, actor.orgId])
      expect(await readElearningGradebook(db, actor, { kind: 'courses' })).toEqual({ items: [] })
      await expect(download()).rejects.toMatchObject({ code: 'not_found' })
      actor.orgId = f.orgId
      await client.query('UPDATE user_orgs SET is_active = FALSE WHERE user_id = $1', [actor.actorId])
      await expect(download()).rejects.toMatchObject({ code: 'forbidden' })
      actor.actorId = f.managerId
      await client.query('CREATE TEMP TABLE audit_logs (LIKE public.audit_logs INCLUDING DEFAULTS, CHECK (false)) ON COMMIT DROP')
      await expect(download()).rejects.toMatchObject({ code: '23514' })
    })
  })
})

describe('directed grade table collaboration', () => {
  it('lists only the owner’s empty shared tables for revocation and removes them after the last revoke', async () => {
    await withRolledBackDb(async (client, db) => {
      const f = await seedFixture(client)
      const { orgId, managerId, noScopeManagerId: peer, versionId } = f
      const owner = { orgId, actorId: managerId, isGlobalAdmin: false }
      await client.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", [managerId])
      const saved = await readElearningGradebook(db, owner, { kind: 'saveTable', versionId })
      if (!('tableId' in saved)) throw new Error('missing table')
      const { tableId } = saved
      const change = (revision: number, userId: string, role: 'viewer' | 'editor' | 'revoke') =>
        manageGradeMembers(db, owner, tableId, { userId, revision, role })
      await change(0, peer, 'editor')
      await change(1, f.outsideLearnerId, 'viewer')
      const courses = { kind: 'courses', includeRevocable: true } as const
      const list = () => readElearningGradebook(db, owner, courses)
      const summary = { courseVersionId: versionId, title: 'Read course v1', version: 1, privateTableId: tableId }
      const visible = { items: [{ ...summary, attemptCount: 1 }] }
      expect(await list()).toEqual(visible)
      await client.query('UPDATE user_orgs SET is_active = FALSE WHERE user_id = $1', [f.inScopeLearnerId])
      expect(await readElearningGradebook(db, owner, { kind: 'courses' })).toEqual({ items: [] })
      expect(await list()).toEqual({ items: [], revocable: [summary] })
      await expect(readElearningGradebook(db, owner, { kind: 'table', tableId })).rejects.toMatchObject({ code: 'not_found' })
      await expect(change(2, peer, 'viewer')).rejects.toMatchObject({ code: 'not_found' })
      const newcomer = randomUUID()
      await seedUser(client, newcomer, orgId)
      await expect(change(2, newcomer, 'viewer')).rejects.toMatchObject({ code: 'not_found' })
      await client.query('UPDATE user_orgs SET is_active = FALSE WHERE user_id = $1', [f.outsideLearnerId])
      expect(await readElearningGradebook(db, { orgId, actorId: peer, isGlobalAdmin: true }, courses)).toEqual({ items: [] })
      const foreign = orgId + '-foreign'
      await client.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [managerId, foreign])
      expect(await readElearningGradebook(db, { ...owner, orgId: foreign, isGlobalAdmin: true }, courses)).toEqual({ items: [] })
      expect((await manageGradeMembers(db, owner, tableId)).members).toHaveLength(2)
      await expect(change(1, peer, 'revoke')).rejects.toMatchObject({ code: 'revision_conflict' })
      await change(2, peer, 'revoke')
      expect(await list()).toEqual({ items: [], revocable: [summary] })
      expect(await change(3, f.outsideLearnerId, 'revoke')).toEqual({ revision: 4, members: [] })
      expect(await list()).toEqual({ items: [] })
      await client.query('UPDATE user_orgs SET is_active = TRUE WHERE user_id = $1', [f.inScopeLearnerId])
      expect(await list()).toEqual(visible)
      const formerEditor = { actorId: peer, orgId }
      expect(await accessSharedGrades(db, formerEditor)).toEqual({ items: [] })
      await expect(accessSharedGrades(db, formerEditor, tableId)).rejects.toMatchObject({ code: 'not_found' })
      await expect(accessSharedGrades(db, formerEditor, tableId, {
        revision: 4, op: 'setCell', columnId: randomUUID(), attemptId: f.inScopeAttemptId, value: 'edit',
      })).rejects.toMatchObject({ code: 'not_found' })
    })
  })

  it('distinguishes names using the local active directory and only falls back to an unambiguous profile', async () => {
    await withRolledBackDb(async (client, db) => {
      const { orgId, managerId, inScopeLearnerId: first, noScopeManagerId: second, versionId } = await seedFixture(client)
      const owner = { orgId, actorId: managerId, isGlobalAdmin: true }
      await client.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", [managerId])
      await client.query("UPDATE users SET name = 'Sam', department = '  Local  ' WHERE id IN ($1, $2)", [first, second])
      const saved = await readElearningGradebook(db, owner, { kind: 'saveTable', versionId })
      if (!('tableId' in saved)) throw new Error('missing table')
      const { tableId } = saved
      // A second, alphabetically earlier department must not displace the primary one.
      await client.query(`UPDATE directory_departments d SET name='Accounting' FROM directory_integrations i
        WHERE d.integration_id=i.id AND i.org_id=$1 AND d.external_department_id='outside'`, [orgId])
      await client.query(`INSERT INTO directory_account_departments (directory_account_id, directory_department_id, is_primary)
        SELECT l.directory_account_id, d.id, FALSE FROM directory_account_links l
        JOIN directory_accounts a ON a.id=l.directory_account_id
        JOIN directory_departments d ON d.integration_id=a.integration_id
        WHERE l.local_user_id=$1 AND d.external_department_id='outside'`, [first])
      const one = { userId: first, name: 'Sam', role: 'editor', department: 'Allowed' }
      const two = { userId: second, name: 'Sam', role: 'viewer' }
      const list = () => manageGradeMembers(db, owner, tableId)
      await manageGradeMembers(db, owner, tableId, { userId: first, role: 'editor', revision: 0 })
      const granted = await manageGradeMembers(db, owner, tableId, { userId: second, role: 'viewer', revision: 1 })
      expect(granted).toEqual({ revision: 2, members: [one, { ...two, department: 'Local' }] })
      await client.query("UPDATE users SET department = '   ' WHERE id = $1", [second])
      expect(await list()).toEqual({ revision: 2, members: [one, two] })
      const foreign = orgId + '-foreign'
      await client.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $3, TRUE), ($2, $3, TRUE)', [first, second, foreign])
      await client.query("UPDATE users SET department = 'Private' WHERE id IN ($1, $2)", [first, second])
      const integration = randomUUID()
      const department = randomUUID()
      await client.query(`INSERT INTO directory_integrations (id, org_id, provider, name, status, corp_id)
        VALUES ($1, $2, 'dingtalk', 'Other', 'active', $3)`, [integration, foreign, randomUUID()])
      await client.query(`INSERT INTO directory_departments (id, integration_id, provider, external_department_id, name, is_active)
        VALUES ($1, $2, 'dingtalk', 'other', 'Other', TRUE)`, [department, integration])
      await seedDirectoryUser(client, second, integration, department)
      expect(await list()).toEqual({ revision: 2, members: [one, two] })
      await client.query(`UPDATE directory_departments d SET is_active=FALSE FROM directory_integrations i
        WHERE d.integration_id=i.id AND i.org_id=$1 AND d.external_department_id='allowed'`, [orgId])
      expect(await list()).toEqual({ revision: 2, members: [{ ...one, department: 'Accounting' }, two] })
      await client.query("UPDATE directory_integrations SET status='paused' WHERE org_id=$1", [orgId])
      await client.query('UPDATE user_orgs SET is_active = FALSE WHERE org_id=$1', [foreign])
      expect(await list()).toEqual({ revision: 2, members: [{ userId: first, name: 'Sam', role: 'editor' }, two] })
    })
  })

  it('follows later submissions in the invited department and keeps that ceiling after a role change', async () => {
    await withRolledBackDb(async (client, db) => {
      const f = await seedFixture(client)
      const { orgId, managerId, noScopeManagerId: userId, versionId } = f
      await client.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", [managerId])
      const owner = { actorId: managerId, orgId, isGlobalAdmin: false }
      const saved = await readElearningGradebook(db, owner, { kind: 'saveTable', versionId })
      if (!('tableId' in saved)) throw new Error('missing table')
      const { tableId } = saved
      await manageGradeMembers(db, owner, tableId, { userId, revision: 0, role: 'viewer' })
      const learner = randomUUID()
      await seedUser(client, learner, orgId)
      const { rows: [source] } = await client.query(`
        SELECT a.exam_id, a.course_version_item_id, a.paper_snapshot, a.answers,
               s.directory_integration_id, s.directory_department_id
          FROM elearning_exam_attempts a JOIN elearning_admin_scopes s ON s.org_id=a.org_id
         WHERE a.id=$1 AND s.user_id=$2`, [f.inScopeAttemptId, managerId])
      await seedDirectoryUser(client, learner, source.directory_integration_id, source.directory_department_id)
      const attemptId = await seedAttempt(client, {
        orgId, examId: source.exam_id, versionId, itemId: source.course_version_item_id, userId: learner,
        snapshot: source.paper_snapshot, answers: source.answers, withManualGrade: false,
        shortRevisionId: f.shortRevisionIds[0], graderId: managerId,
      })
      const expected = await readElearningGradebook(db, owner, { kind: 'table', tableId })
      if (!('columns' in expected)) throw new Error('missing rows')
      expect(expected.items.map(row => row.attemptId)).toEqual([attemptId, f.inScopeAttemptId])
      const read = () => accessSharedGrades(db, { actorId: userId, orgId }, tableId)
      expect(await read()).toEqual({ role: 'viewer', table: expected })
      const promoted = { ...owner, isGlobalAdmin: true }
      await manageGradeMembers(db, promoted, tableId, { userId, revision: 1, role: 'editor' })
      expect(await read()).toEqual({ role: 'editor', table: { ...expected, revision: 2 } })
      await manageGradeMembers(db, promoted, tableId, { userId, revision: 2, role: 'revoke' })
      await manageGradeMembers(db, promoted, tableId, { userId, revision: 3, role: 'viewer' })
      const current = await readElearningGradebook(db, promoted, { kind: 'table', tableId })
      if (!('columns' in current)) throw new Error('missing rows')
      expect(current.items.map(row => row.attemptId)).toEqual([attemptId, f.outsideAttemptId, f.inScopeAttemptId])
      expect(await read()).toEqual({ role: 'viewer', table: current })
    })
  })

  it.each([true, false])('enforces owner scope, roles, revision and revocation (global %s)', async global => {
    await withRolledBackDb(async (client, db) => {
      const f = await seedFixture(client)
      const { orgId, managerId, noScopeManagerId: peer } = f
      const owner = { actorId: managerId, orgId, isGlobalAdmin: global }
      const actor = { actorId: peer, orgId }
      const foreign = randomUUID()
      await seedUser(client, foreign, orgId + '-foreign')
      const roleId = randomUUID()
      await client.query('INSERT INTO roles (id, name) VALUES ($1, $1)', [roleId])
      await client.query("INSERT INTO permissions (code, name) VALUES ('elearning:admin', 'elearning:admin'), ('*:*', '*:*') ON CONFLICT DO NOTHING")
      await client.query("INSERT INTO role_permissions (role_id, permission_code) VALUES ($1, 'elearning:admin'), ($1, '*:*')", [roleId])
      await client.query('INSERT INTO user_roles (user_id, role_id) VALUES ($1, $2)', [managerId, roleId])
      await client.query("INSERT INTO user_namespace_admissions (user_id, namespace, enabled) VALUES ($1, 'elearning', TRUE)", [managerId])
      const saved = await readElearningGradebook(db, owner, { kind: 'saveTable', versionId: f.versionId })
      if (!('tableId' in saved)) throw new Error('missing table')
      const { tableId } = saved
      const added = await readElearningGradebook(db, owner, {
        kind: 'edit', tableId, body: { op: 'addColumn', revision: 0, type: 'text', name: 'Note' },
      })
      if (!('columns' in added)) throw new Error('missing columns')
      const columnId = added.columns[0].id
      const grant = (revision: number, role: string, userId = peer) =>
        manageGradeMembers(db, owner, tableId, { revision, userId, role })
      const list = () => accessSharedGrades(db, actor)
      const read = () => accessSharedGrades(db, actor, tableId)
      const edit = (revision: number, attemptId = f.inScopeAttemptId) =>
        accessSharedGrades(db, actor, tableId, { revision, op: 'setCell', attemptId, columnId, value: 'checked' })
      const denied = async () => {
        expect(await list()).toEqual({ items: [] })
        await expect(read()).rejects.toMatchObject({ code: 'not_found' })
        await expect(edit(4)).rejects.toMatchObject({ code: 'not_found' })
      }
      expect(await manageGradeMembers(db, owner, tableId)).toEqual({ revision: 1, members: [] })
      await expect(grant(1, 'editor', foreign)).rejects.toMatchObject({ code: 'invalid_member' })
      await expect(grant(1, 'viewer', managerId)).rejects.toMatchObject({ code: 'invalid_member' })
      const viewers = { revision: 2, members: [{ userId: peer, name: peer, role: 'viewer' }] }
      expect(await grant(1, 'viewer')).toEqual(viewers)
      expect(await grant(2, 'viewer')).toEqual(viewers)
      await expect(grant(1, 'editor')).rejects.toMatchObject({ code: 'revision_conflict' })
      await expect(accessSharedGrades(db, { actorId: f.outsideLearnerId, orgId }, tableId)).rejects.toMatchObject({ code: 'not_found' })
      expect(await list()).toEqual({ items: [{
        tableId, courseVersionId: f.versionId, title: 'Read course v1', version: 1, ownerName: managerId, role: 'viewer',
      }] })
      expect(await read()).toEqual({ role: 'viewer', table: { ...added, revision: 2 } })
      await expect(edit(2)).rejects.toMatchObject({ code: 'forbidden' })
      expect(await grant(2, 'editor')).toEqual({ revision: 3, members: [{ userId: peer, name: peer, role: 'editor' }] })
      await expect(accessSharedGrades(db, actor, tableId, { revision: 3, op: 'removeColumn', columnId }))
        .rejects.toMatchObject({ code: 'invalid_input' })
      if (!global) await expect(edit(3, f.outsideAttemptId)).rejects.toMatchObject({ code: 'not_found' })
      await expect(edit(2)).rejects.toMatchObject({ code: 'revision_conflict' })
      const result = await edit(3)
      const actual = await readElearningGradebook(db, owner, { kind: 'table', tableId })
      expect(actual).toEqual({ ...added, revision: 4, items: added.items.map(row =>
        row.attemptId === f.inScopeAttemptId ? { ...row, cells: { [columnId]: 'checked' } } : row) })
      expect(result).toEqual({ role: 'editor', table: actual })
      await client.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, TRUE)', [peer, orgId + '-foreign'])
      actor.orgId = orgId + '-foreign'
      await denied()
      actor.orgId = orgId
      // An active membership and cached roles can outlive local account availability.
      for (const [role, purgedAt] of [['disabled', null], ['user', new Date()]] as const) {
        await client.query('UPDATE users SET role = $1, purged_at = $2 WHERE id = $3', [role, purgedAt, managerId])
        await denied()
        await expect(readElearningGradebook(db, owner, { kind: 'table', tableId })).rejects.toMatchObject({ code: 'forbidden' })
        await client.query("UPDATE users SET role = 'user', purged_at = NULL WHERE id = $1", [managerId])
        await client.query('UPDATE users SET role = $1, purged_at = $2 WHERE id = $3', [role, purgedAt, peer])
        await expect(read()).rejects.toMatchObject({ code: 'forbidden' })
        await expect(edit(4)).rejects.toMatchObject({ code: 'forbidden' })
        await expect(grant(4, 'viewer')).rejects.toMatchObject({ code: 'invalid_member' })
        await client.query("UPDATE users SET role = 'user', purged_at = NULL WHERE id = $1", [peer])
        expect(await read()).toEqual(result)
      }
      await client.query("UPDATE user_namespace_admissions SET enabled = false WHERE user_id = $1 AND namespace = 'elearning'", [managerId])
      await denied()
      await client.query("UPDATE user_namespace_admissions SET enabled = true WHERE user_id = $1 AND namespace = 'elearning'", [managerId])
      await client.query('DELETE FROM user_roles WHERE user_id = $1', [managerId])
      await denied()
      await client.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin')", [managerId])
      if (!global) {
        await client.query("UPDATE directory_integrations SET status = 'paused' WHERE org_id = $1", [orgId])
        await denied()
        await client.query("UPDATE directory_integrations SET status = 'active' WHERE org_id = $1", [orgId])
        await client.query(`INSERT INTO elearning_admin_scopes (org_id, user_id, directory_integration_id, directory_provider,
          directory_department_id, include_children, granted_by)
          SELECT $1, $2, d.integration_id, 'dingtalk', d.id, FALSE, $2
          FROM directory_departments d JOIN directory_integrations i ON i.id=d.integration_id
          WHERE i.org_id=$1 AND d.external_department_id='outside'`, [orgId, managerId])
        expect(await read()).toEqual(result)
        await client.query(`UPDATE elearning_admin_scopes s SET revoked_at = now(), revoked_by = $1, revocation_reason = 'test'
          FROM directory_departments d WHERE s.user_id=$1 AND d.id=s.directory_department_id
            AND d.external_department_id='allowed'`, [managerId])
        await denied()
      } else {
        expect(await read()).toEqual(result)
      }
      await client.query('UPDATE user_orgs SET is_active = FALSE WHERE org_id = $1 AND user_id = $2', [orgId, peer])
      await expect(read()).rejects.toMatchObject({ code: 'forbidden' })
      await expect(grant(4, 'editor')).rejects.toMatchObject({ code: 'invalid_member' })
      expect(await grant(4, 'revoke')).toEqual({ revision: 5, members: [] })
      await client.query('UPDATE user_orgs SET is_active = TRUE WHERE org_id = $1 AND user_id = $2', [orgId, peer])
      await denied()
      expect((await client.query("SELECT user_name FROM audit_logs WHERE resource_id = $1 AND event_type = 'elearning.gradebook.edit_table' AND user_name = $2", [tableId, peer])).rows).toEqual([{ user_name: peer }])
      await client.query('CREATE TEMP TABLE audit_logs (LIKE public.audit_logs INCLUDING DEFAULTS, CHECK (false)) ON COMMIT DROP')
      await expect(grant(5, 'viewer')).rejects.toMatchObject({ code: '23514' })
      expect(await manageGradeMembers(db, owner, tableId)).toEqual({ revision: 5, members: [] })
    })
  })
})

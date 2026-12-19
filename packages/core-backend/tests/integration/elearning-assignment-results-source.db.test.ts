import { randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  authorizeElearningAssignmentResultsInTransaction,
  readElearningAssignmentResultsInTransaction,
  type ElearningAssignmentResultContext,
} from '../../src/services/elearning-assignment-results-source'
import { listExportableAssignmentCohortsInTransaction } from '../../src/services/elearning-assignment-results-cohorts'
import { replaceElearningAdminScopes, replaceElearningObjectAcl } from '../../src/services/elearning-admin-access'
import { publishElearningContentCourse } from '../../src/services/elearning-content-course-publish'
import { storeElearningContentRevision } from '../../src/services/elearning-content-revision-postgres'
import { publishElearningCourse } from '../../src/services/elearning-course-publish'
import { recordElearningOpenCompletion } from '../../src/services/elearning-open-completion-postgres'
import { publishElearningTrainingPlan } from '../../src/services/elearning-training-plan'
import { assignElearningTrainingPlan } from '../../src/services/elearning-training-plan-assignment'
import type { ElearningAdminOperationQueryable } from '../../src/services/elearning-admin-operations'

const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) throw new Error('assignment result database gate requires DATABASE_URL; refusing skip-shaped green')
const pool = new Pool({ connectionString: DATABASE_URL })
let client: PoolClient
const orgId = `el-results-${randomUUID()}`
const otherOrg = orgId + '-other'
const manager = orgId + '-manager'
const owner = orgId + '-owner'
const assignedAt = '2026-11-01T10:00:00.000Z'
const gradedAt = '2026-11-02T10:00:00.000Z'
const tx: ElearningAdminOperationQueryable = { query: (sql, values) => client.query(sql, values) }
const db = {
  ...tx,
  transaction: <T>(fn: (handle: ElearningAdminOperationQueryable) => Promise<T>) => fn(tx),
}

async function user(id: string, org = orgId, name = id) {
  await client.query(
    `INSERT INTO users (id, email, name, password_hash, role, permissions, is_active, is_admin,
                        activation_status, local_password_set, must_change_password, created_at, updated_at)
     VALUES ($1,$2,$3,'x','user','[]',true,false,'activated',true,false,now(),now())`,
    [id, randomUUID() + '@synthetic.invalid', name],
  )
  await client.query('INSERT INTO user_orgs (user_id,org_id,is_active) VALUES ($1,$2,true)', [id, org])
}

beforeEach(async () => {
  client = await pool.connect()
  await client.query('BEGIN')
  await user(manager)
  await user(owner)
})
afterEach(async () => {
  await client.query('ROLLBACK')
  client.release()
})
afterAll(async () => { await pool.end() })

async function directory(org: string, name: string) {
  const integrationId = randomUUID()
  const departmentId = randomUUID()
  await client.query(
    `INSERT INTO directory_integrations(id, org_id, name, corp_id) VALUES ($1,$2,$3,$4)`,
    [integrationId, org, name, randomUUID()],
  )
  await client.query(
    `INSERT INTO directory_departments(id, integration_id, external_department_id, name) VALUES ($1,$2,$3,$4)`,
    [departmentId, integrationId, randomUUID(), name],
  )
  return { departmentId, integrationId }
}

async function link(userId: string, { departmentId, integrationId }: Awaited<ReturnType<typeof directory>>) {
  const accountId = randomUUID()
  await client.query(
    `INSERT INTO directory_accounts (id,integration_id,provider,external_user_id,external_key,name)
     VALUES ($1,$2,'dingtalk',$3,$3,$4)`, [accountId, integrationId, randomUUID(), userId],
  )
  await client.query(
    'INSERT INTO directory_account_departments(directory_account_id,directory_department_id) VALUES ($1,$2)',
    [accountId, departmentId],
  )
  await client.query(
    `INSERT INTO directory_account_links(directory_account_id,local_user_id,link_status) VALUES ($1,$2,'linked')`,
    [accountId, userId],
  )
}

async function assessment(org = orgId) {
  const mediaId = randomUUID()
  await client.query(
    `INSERT INTO elearning_media(id, org_id, storage_key, mime_type, magic_mime_type, size_bytes,
                                sha256, duration_ms, status, created_by)
     VALUES ($1,$2,$3,'video/mp4','video/mp4',1024,$4,60000,'ready',$5)`,
    [mediaId, org, randomUUID(), 'b'.repeat(64), owner],
  )
  return publishElearningCourse(db, {
    orgId: org, actorId: owner, requestId: randomUUID(), title: 'Assessment v1', mediaId,
    passScore: 6, maxAttempts: 4, questions: [{
      questionType: 'single_choice', prompt: 'Pick one',
      options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctOptionIds: ['a'], points: 10,
    }],
  })
}

async function assignment(courseVersionId: string, users: string[], org = orgId) {
  const id = randomUUID()
  await client.query(
    `INSERT INTO elearning_assignments(id,org_id,course_version_id,source_key,request_hash,request_hash_version,assigned_by,created_at)
     VALUES ($1,$2,$3,$4,$5,1,$6,$7)`, [id, org, courseVersionId, randomUUID(), 'a'.repeat(64), owner, assignedAt],
  )
  await client.query(
    `INSERT INTO elearning_assignment_members(org_id,assignment_id,course_version_id,user_id,source,assigned_at)
     SELECT $1,$2,$3,u,'manual',$5 FROM unnest($4::text[]) u`, [org, id, courseVersionId, users, assignedAt],
  )
  return id
}

function context(assignmentId: string, global = true): ElearningAssignmentResultContext {
  return { orgId, actorId: manager, assignmentId, isGlobalAdmin: global, canExportExamResults: true }
}

type Course = Awaited<ReturnType<typeof assessment>>

async function video(course: Course, assignmentId: string, person: string, completed: boolean) {
  const params = [orgId, assignmentId, course.courseVersionId, course.videoItemId, person]
  if (completed) {
    await client.query(
      `INSERT INTO elearning_completion_evidence(org_id, assignment_member_id, course_version_id,course_version_item_id,
          user_id,completion_policy_version,completion_threshold_bps,media_duration_ms,effective_ms,max_position_ms,
          event_digest,evaluator_version,completed_at,item_type)
       SELECT $1,id,$3,$4,$5,'video-v1-90pct',9000,60000,54000,54000,$6,'video-v1',$7,'video'
         FROM elearning_assignment_members WHERE org_id=$1 AND assignment_id=$2 AND user_id=$5`,
      [...params, 'c'.repeat(64), assignedAt],
    )
  } else {
    await client.query(
      `INSERT INTO elearning_progress(org_id,assignment_member_id,course_version_id,course_version_item_id,
          user_id,status,effective_ms,max_position_ms,required_at_completion)
       SELECT $1,id,$3,$4,$5,'in_progress',1000,1000,true FROM elearning_assignment_members
       WHERE org_id=$1 AND assignment_id=$2 AND user_id=$5`, params,
    )
  }
}

async function attempt(course: Course, person: string, no: number, state: 'pending' | 'passed' | 'zero', org = orgId) {
  const id = randomUUID()
  await client.query(
    `INSERT INTO elearning_exam_attempts(id,org_id,exam_id,course_version_id,course_version_item_id,user_id,
         attempt_no,paper_snapshot,status,started_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,'{"version":1}','started',$8)`,
    [id, org, course.examId, course.courseVersionId, course.examItemId, person, no, assignedAt],
  )
  await client.query(
    `UPDATE elearning_exam_attempts SET status='submitted',answers='{}',submitted_at=$2 WHERE id=$1`,
    [id, assignedAt],
  )
  if (state === 'zero') {
    await client.query(
      `UPDATE elearning_exam_attempts SET status='graded',auto_score=0,total_score=10,passed=false,graded_at=$2 WHERE id=$1`,
      [id, gradedAt],
    )
  } else {
    await client.query(`UPDATE elearning_exam_attempts SET status='awaiting_manual',auto_score=4 WHERE id=$1`, [id])
    if (state === 'passed') await finalize(id)
  }
  return id
}

async function finalize(id: string) {
  await client.query(
    `UPDATE elearning_exam_attempts SET status='graded',manual_score=3,total_score=10,passed=true,graded_at=$2 WHERE id=$1`,
    [id, gradedAt],
  )
}

describe('assignment result source against live Postgres migrations', () => {
  it('preserves the full roster and resolves the latest published scores for the pinned version', async () => {
    const course = await assessment()
    const [none, partial, pending, complete, failed, revoked] = ['N','V','P','G','F','R'].map((suffix) => orgId + suffix)
    await user(none!, orgId, 'Same name')
    await user(complete!, orgId, 'Same name')
    const local = await directory(orgId, 'Local team')
    await link(complete!, local)
    await link(none!, await directory(otherOrg, 'Outside team'))
    const extra = Array.from({ length: 96 }, (_, i) => orgId + '-extra-' + i)
    const id = await assignment(course.courseVersionId, [none!, partial!, pending!, complete!, failed!, revoked!, ...extra])
    await video(course, id, partial!, false)
    for (const person of [pending!, complete!, failed!]) await video(course, id, person, true)
    const waiting = await attempt(course, pending!, 1, 'pending')
    await attempt(course, complete!, 1, 'passed')
    await attempt(course, failed!, 1, 'zero')
    await client.query(
      `UPDATE elearning_assignment_members SET revoked_at=now(),revoked_by=$3,revocation_reason='synthetic'
       WHERE assignment_id=$1 AND user_id=$2`, [id, revoked, manager],
    )
    const repeated = await assignment(course.courseVersionId, [complete!])
    const foreign = await assessment(otherOrg)
    const foreignId = await assignment(foreign.courseVersionId, [none!], otherOrg)
    await attempt(foreign, none!, 1, 'passed', otherOrg)
    await attempt(await assessment(), none!, 1, 'passed')
    const read = () => readElearningAssignmentResultsInTransaction(tx, context(id))
    const snapshot = await read()
    expect(snapshot).toMatchObject({
      assignmentId: id, courseVersionId: course.courseVersionId, courseVersionTitle: 'Assessment v1', assignedAt,
    })
    const people = new Map(snapshot.rows.map((row) => [row.userId, row]))
    expect(snapshot.rows).toHaveLength(102)
    expect(people.size).toBe(102)
    expect(people.get(none!)).toEqual({
      userId: none, learnerName: 'Same name', departmentName: null, courseVersionTitle: 'Assessment v1', assignedAt,
      assignmentStatus: 'assigned', courseProgress: 'not_started', examStatus: 'not_started',
      score: null, maxScore: null, completedAt: null,
    })
    expect(people.get(partial!)).toMatchObject({ learnerName: partial, courseProgress: 'in_progress', score: null })
    expect(people.get(pending!)).toMatchObject({ examStatus: 'pending_grading', score: null, maxScore: null })
    expect(people.get(complete!)).toMatchObject({ learnerName: 'Same name', departmentName: 'Local team',
      courseProgress: 'completed', examStatus: 'passed', score: 7, maxScore: 10, completedAt: gradedAt })
    expect(people.get(failed!)).toMatchObject({ courseProgress: 'in_progress', examStatus: 'failed', score: 0, maxScore: 10 })
    expect(people.get(revoked!)).toMatchObject({ assignmentStatus: 'revoked', courseProgress: 'not_started' })
    expect((await readElearningAssignmentResultsInTransaction(tx, context(repeated))).rows).toEqual([people.get(complete!)])
    await expect(readElearningAssignmentResultsInTransaction(tx, context(foreignId))).rejects.toMatchObject({ code: 'not_found' })
    await finalize(waiting)
    await attempt(course, complete!, 2, 'pending')
    const refreshed = (await read()).rows
    expect(refreshed.find((row) => row.userId === pending)).toMatchObject({ score: 7, examStatus: 'passed' })
    expect(refreshed.find((row) => row.userId === complete)).toMatchObject({
      courseProgress: 'completed', examStatus: 'pending_grading', score: null, maxScore: null, completedAt: gradedAt,
    })
    await client.query(`UPDATE elearning_courses SET status='withdrawn' WHERE id=$1`, [course.courseId])
    expect((await read()).rows.find((row) => row.userId === pending)).toMatchObject({ examStatus: 'unpublished', score: null, maxScore: null })
  })

  it('separates two versions sharing an exam and aggregates the latest grade for each required exam item', async () => {
    const old = await assessment()
    const person = orgId + '-repeat'
    const oldAssignment = await assignment(old.courseVersionId, [person])
    await attempt(old, person, 1, 'passed')

    const version = randomUUID()
    await client.query(
      `INSERT INTO elearning_course_versions(id,org_id,course_id,version,status,title,created_by)
       VALUES ($1,$2,$3,2,'draft','Assessment v2',$4)`, [version, orgId, old.courseId, owner],
    )
    const videoItemId = randomUUID()
    await client.query(
      `INSERT INTO elearning_course_version_items(id,org_id,course_version_id,item_type,position,media_id,
            completion_policy_version,completion_threshold_bps)
       SELECT $1,org_id,$2,'video',1,media_id,completion_policy_version,completion_threshold_bps
         FROM elearning_course_version_items WHERE id=$3`, [videoItemId, version, old.videoItemId],
    )
    const firstExam = { ...old, courseVersionId: version, videoItemId, examItemId: randomUUID() }
    const secondExam = { ...firstExam, examItemId: randomUUID() }
    await client.query(
      `INSERT INTO elearning_course_version_items(id,org_id,course_version_id,item_type,position,exam_id)
       VALUES ($1,$3,$4,'exam',2,$5), ($2,$3,$4,'exam',3,$5)`,
      [firstExam.examItemId, secondExam.examItemId, orgId, version, old.examId],
    )
    await client.query("UPDATE elearning_course_versions SET status='published' WHERE id=$1", [version])
    const currentAssignment = await assignment(version, [person])
    const read = async (id: string) => (await readElearningAssignmentResultsInTransaction(tx, context(id))).rows[0]
    expect(await read(currentAssignment)).toMatchObject({ courseProgress: 'not_started', examStatus: 'not_started', score: null })
    await video(firstExam, currentAssignment, person, true)
    await attempt(firstExam, person, 1, 'passed')
    expect(await read(currentAssignment)).toMatchObject({ courseProgress: 'in_progress', examStatus: 'started', score: null, maxScore: null })
    const pending = await attempt(secondExam, person, 1, 'pending')
    expect(await read(currentAssignment)).toMatchObject({ examStatus: 'pending_grading', score: null, maxScore: null })
    await finalize(pending)
    expect(await read(currentAssignment)).toMatchObject({ courseVersionTitle: 'Assessment v2', courseProgress: 'completed',
      examStatus: 'passed', score: 14, maxScore: 20, completedAt: gradedAt })
    expect(await read(oldAssignment)).toMatchObject({ courseVersionTitle: 'Assessment v1', courseProgress: 'in_progress',
      examStatus: 'passed', score: 7, maxScore: 10, completedAt: null })
  })

  it('counts each article and external link, with blank exam columns at every stage', async () => {
    const person = orgId + '-reader'
    await user(person)
    const article = await storeElearningContentRevision(db, { orgId, actorId: owner, requestId: randomUUID(),
      itemType: 'article', title: 'Article', articleHtml: '<p>Example</p>', externalUrl: null })
    const external = await storeElearningContentRevision(db, { orgId, actorId: owner, requestId: randomUUID(),
      itemType: 'external_link', title: 'Link', articleHtml: null, externalUrl: 'https://example.com/' })
    const course = await publishElearningContentCourse(db, { orgId, actorId: owner, requestId: randomUUID(),
      title: 'Content', items: [{ itemType: 'article', contentRevisionId: article.contentRevisionId },
        { itemType: 'external_link', contentRevisionId: external.contentRevisionId }] })
    const id = await assignment(course.courseVersionId, [person])
    const read = async () => (await readElearningAssignmentResultsInTransaction(tx, context(id))).rows[0]
    expect(await read()).toMatchObject({ courseProgress: 'not_started', examStatus: null, score: null, maxScore: null, completedAt: null })
    for (const [index, item] of course.items.entries()) {
      await recordElearningOpenCompletion(db, { orgId, userId: person, requestId: randomUUID(), itemId: item.itemId })
      expect(await read()).toMatchObject({ courseProgress: index ? 'completed' : 'in_progress',
        examStatus: null, score: null, maxScore: null, completedAt: index ? expect.any(String) : null })
    }
  })

  it('checks full coverage, stored identities and the plan grant for a plan child', async () => {
    const person = orgId + '-in'
    const outside = orgId + '-out'
    await user(person)
    await user(outside)
    const course = await assessment()
    const team = await directory(orgId, 'Team')
    await link(person, team)
    await replaceElearningAdminScopes(db, { orgId, actorId: owner, targetUserId: manager, reason: 'fixture',
      scopes: [{ departmentId: team.departmentId, includeChildren: false }] })
    const grant = (object: {courseId: string} | {trainingPlanId: string}) => replaceElearningObjectAcl(db, {
      orgId, actorId: owner, isGlobalAdmin: true, object, granteeUserId: manager, actions: ['track'], reason: 'fixture',
    })
    const visible = await assignment(course.courseVersionId, [person])
    const mixed = await assignment(course.courseVersionId, [person, outside])
    const auth = (id: string, stored?: string[]) => authorizeElearningAssignmentResultsInTransaction(tx, context(id, false), stored)
    await expect(auth(visible)).rejects.toMatchObject({ code: 'forbidden' })
    await grant({ courseId: course.courseId })
    expect(await auth(visible, [person])).toEqual([person])
    await expect(auth(visible, [outside])).rejects.toMatchObject({ code: 'forbidden' })
    await expect(auth(mixed)).rejects.toMatchObject({ code: 'target_out_of_scope' })
    const plan = await publishElearningTrainingPlan(db, { orgId, actorId: owner, requestId: randomUUID(),
      title: 'Plan', items: [{ courseVersionId: course.courseVersionId, required: true }] })
    const group = await assignElearningTrainingPlan(db, { orgId, actorId: owner, sourceKey: randomUUID(),
      planId: plan.planId, rules: [{ subjectType: 'user', subjectRef: person }] })
    const child = await client.query<{ assignment_id: string }>(
      'SELECT assignment_id FROM elearning_training_plan_assignment_items WHERE org_id=$1 AND training_plan_assignment_id=$2',
      [orgId, group.planAssignmentId],
    )
    const childId = child.rows[0]!.assignment_id
    await expect(auth(childId)).rejects.toMatchObject({ code: 'forbidden' })
    const selector = { orgId, actorId: manager, isGlobalAdmin: false, canExportExamResults: true }
    let page = await listExportableAssignmentCohortsInTransaction(tx, { ...selector, limit: 1 })
    const seen = [...page.cohorts]
    const cursors = new Set<string>()
    while (page.nextCursor) {
      expect(page.nextCursor).toMatch(/^[0-9a-f]{64}$/)
      expect(cursors.has(page.nextCursor)).toBe(false)
      cursors.add(page.nextCursor)
      page = await listExportableAssignmentCohortsInTransaction(tx, { ...selector, limit: 1, cursor: page.nextCursor })
      seen.push(...page.cohorts)
    }
    expect(seen).toEqual([{ assignmentId: visible, courseVersionId: course.courseVersionId,
      courseVersionTitle: 'Assessment v1', assignedAt, memberCount: 1 }])
    expect(cursors.size).toBe(2)
    expect(await listExportableAssignmentCohortsInTransaction(tx, { ...selector, courseVersionId: randomUUID() }))
      .toEqual({ cohorts: [], nextCursor: null })
    await expect(listExportableAssignmentCohortsInTransaction(tx, { ...selector, limit: 0 }))
      .rejects.toMatchObject({ code: 'invalid_input' })
    await expect(listExportableAssignmentCohortsInTransaction(tx, { ...selector, orgId: otherOrg }))
      .rejects.toMatchObject({ code: 'not_found' })
    await grant({ trainingPlanId: plan.planId })
    expect(await auth(childId)).toEqual([person])
    await replaceElearningAdminScopes(db, { orgId, actorId: owner, targetUserId: manager, reason: 'fixture', scopes: [] })
    await expect(auth(visible, [person])).rejects.toMatchObject({ code: 'scope_required' })
  })
})

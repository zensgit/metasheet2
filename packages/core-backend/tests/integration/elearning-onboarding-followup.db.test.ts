import { randomUUID } from 'node:crypto'
import { Pool, type PoolClient } from 'pg'
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ElearningBatchAssignmentDb } from '../../src/services/elearning-batch-assignment'
import { publishElearningCourse } from '../../src/services/elearning-course-publish'
import { recordElearningHeartbeat, startElearningWatch } from '../../src/services/elearning-watch-progress'
import { startElearningExam, submitElearningExam } from '../../src/services/elearning-exam'
import { runOnboardingFollowups } from '../../src/services/elearning-onboarding-followup'
import { ownershipBasis } from '../org-isolation/ownership'

const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) throw new Error('Learning follow-up tests require a migrated database; refusing skip-shaped green')
const pool = new Pool({ connectionString: DATABASE_URL })
const orgId = 'training-' + randomUUID()
const owner = orgId + '-owner'
const a = orgId + '-a', b = orgId + '-b'
const assignmentId = randomUUID()
let client: PoolClient
let course: Awaited<ReturnType<typeof publishElearningCourse>>

// Each case, including accounts, lives entirely inside one rollback-only transaction.
const db: ElearningBatchAssignmentDb = {
  query: (sql, params) => client.query(sql, params),
  transaction: async fn => {
    await client.query('SAVEPOINT training_followup')
    try {
      const result = await fn(client)
      await client.query('RELEASE SAVEPOINT training_followup')
      return result
    } catch (error) {
      await client.query('ROLLBACK TO SAVEPOINT training_followup')
      throw error
    }
  },
}
const run = (target = db) => runOnboardingFollowups(target, { orgId, courseVersionId: course.courseVersionId })
const inbox = async () => (await client.query(`SELECT * FROM meta_record_subscription_notifications
  WHERE user_id = ANY($1::text[]) ORDER BY user_id, message`, [[owner, a, b]])).rows
const receipts = async () => (await client.query(`SELECT kind FROM elearning_onboarding_followups
  WHERE org_id = $1 ORDER BY kind`, [orgId])).rows.map(row => row.kind)

beforeEach(async () => {
  client = await pool.connect()
  await client.query('BEGIN')
  for (const id of [owner, a, b]) {
    await client.query(`INSERT INTO users(id,email,name,password_hash,role,is_active,activation_status,local_password_set,must_change_password)
       VALUES($1,$2,$1,'fixture',$3,true,'activated',true,false)`,
    [id, id + '@synthetic.invalid', id === owner ? 'admin' : 'user'])
    await client.query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES ($1,$2,true)', [id, orgId])
  }
  await client.query(`INSERT INTO platform_app_instances
    (tenant_id,workspace_id,app_id,plugin_id,project_id,status,config_json)
    VALUES ($1,$1,'elearning','plugin-elearning',$1,'active','{"notificationsEnabled":true}'::jsonb)`, [orgId])
  const mediaId = randomUUID()
  await client.query(`INSERT INTO elearning_media(id,org_id,storage_key,mime_type,magic_mime_type,size_bytes,sha256,duration_ms,status,created_by)
    VALUES ($1,$2,$3,'video/mp4','video/mp4',1024,$4,10000,'ready',$5)`, [mediaId, orgId, randomUUID(), 'b'.repeat(64), owner])
  course = await publishElearningCourse(db, {
    orgId, actorId: owner, requestId: randomUUID(), title: 'Synthetic orientation', mediaId,
    passScore: 6, maxAttempts: 1, questions: [{
      questionType: 'single_choice', prompt: 'Pick one',
      options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }], correctOptionIds: ['a'], points: 10,
    }],
  })
  await client.query(`INSERT INTO elearning_onboarding_rules
    (org_id, course_version_id, owner_id, hire_from, due_days, enabled, reminder_days, extra_attempts)
    VALUES ($1,$2,$3,current_date,5,true,2,1)`, [orgId, course.courseVersionId, owner])
})
afterEach(async () => {
  await client.query('ROLLBACK')
  client.release()
})
afterAll(async () => pool.end())

async function assign(ageDays: number, users = [a, b]) {
  await client.query(`INSERT INTO elearning_assignments
    (id,org_id,course_version_id,assigned_by,source_key,request_hash,request_hash_version,deadline)
    VALUES ($1,$2,$3,$4,$5,$6,1,now() + (5 - $7::int)*interval '24 hours')`,
  [assignmentId, orgId, course.courseVersionId, owner, randomUUID(), 'd'.repeat(64), ageDays])
  await client.query(`INSERT INTO elearning_assignment_members(org_id,assignment_id,course_version_id,user_id,source,assigned_at)
    SELECT $1,$2,$3,u,'rule',now() - $4::int*interval '24 hours' FROM unnest($5::text[]) u`,
  [orgId, assignmentId, course.courseVersionId, ageDays, users])
  await client.query('INSERT INTO elearning_onboarding_batches(org_id,course_version_id,assignment_id) VALUES ($1,$2,$3)',
    [orgId, course.courseVersionId, assignmentId])
}

async function grade(userId: string, answer: string) {
  const learner = { orgId, userId }
  const session = await startElearningWatch(db, { ...learner, itemId: course.videoItemId })
  await client.query(`UPDATE elearning_learning_sessions SET last_event_at = clock_timestamp() - interval '20 seconds'
    WHERE org_id=$1 AND id=$2`, [orgId, session.sessionId])
  await recordElearningHeartbeat(db, {
    ...learner, sessionId: session.sessionId!, sequence: 1, positionMs: 10000, playing: true,
  })
  const attempt = await startElearningExam(db, { ...learner, itemId: course.examItemId })
  const result = await submitElearningExam(db, {
    ...learner, attemptId: attempt.attemptId,
    answers: { [attempt.paper.questions[0].questionRevisionId]: [answer] },
  })
  expect(result).toMatchObject({ status: 'graded', passed: answer === 'a' })
}

describe('onboarding follow-up inbox', () => {
  it('notifies overdue learners once in a window and batches their owner alert, even across inbox cleanup', async () => {
    await assign(6)
    await run()
    await run()
    const notifications = await inbox()
    expect(notifications.map(row => row.user_id)).toEqual([a, b, owner])
    expect(notifications[0].message).toMatch(/逾期.*\n\/learn$/)
    expect(notifications[2].message).toMatch(/逾期.*\n\/admin\/elearning$/)
    for (const row of notifications) {
      expect(ownershipBasis('meta_record_subscription_notifications', row))
        .toMatchObject({ target: 'elearning_assignments', id: assignmentId })
    }
    expect(await receipts()).toEqual(['late', 'late', 'overdue', 'overdue'])
    await client.query('DELETE FROM meta_record_subscription_notifications WHERE user_id=ANY($1::text[])', [[a, b, owner]])
    await run()
    expect(await inbox()).toEqual([])
  })

  it('waits for the configured interval and rolls the receipt back on inbox failure', async () => {
    await assign(1, [a])
    await run()
    expect(await inbox()).toEqual([])
    await client.query('UPDATE elearning_onboarding_rules SET reminder_days=1 WHERE org_id=$1', [orgId])
    await expect(run({ ...db, transaction: fn => db.transaction(tx => fn({
      query: (sql, args) => {
        if (sql.includes('INSERT INTO meta_record_subscription_notifications')) throw new Error('synthetic failure')
        return tx.query(sql, args)
      },
    })) })).rejects.toThrow('synthetic failure')
    expect(await receipts()).toEqual([])
    await run()
    expect(await receipts()).toEqual(['due'])
    expect(await inbox()).toMatchObject([{ user_id: a }])
  })

  it('offers a retake only on a published failure and reports completion only to the owner', async () => {
    await assign(2)
    await grade(a, 'a')
    await grade(b, 'b')
    await run()
    await run()
    const rows = await inbox()
    expect(rows.map(row => row.user_id)).toEqual([b, owner])
    expect(rows[0].message).toMatch(/补考.*\n\/learn$/)
    expect(rows[1].message).toMatch(/完成培训.*\n\/admin\/elearning$/)
    expect(await receipts()).toEqual(['complete', 'retake'])
    // The outer transaction predates grading. A transaction-start clock would
    // create a negative period here and send a duplicate on the next scan.
    const receipt = await client.query(`SELECT event_key FROM elearning_onboarding_followups
      WHERE org_id = $1 AND kind = 'retake'`, [orgId])
    expect(receipt.rows[0].event_key).toMatch(/:0$/)
  })

  it('uses the notified extra attempt and stops prompting after a passing retake', async () => {
    await assign(0, [a])
    await grade(a, 'b')
    await run()
    expect(await receipts()).toEqual(['retake'])
    const learner = { orgId, userId: a }
    const exam = { ...learner, itemId: course.examItemId }
    const env = {
      ELEARNING_ENABLED: 'true', ELEARNING_CONTENT_ENABLED: 'true', ELEARNING_MEDIA_ENABLED: 'true',
      ELEARNING_ASSIGNMENT_ENABLED: 'true', ELEARNING_ASSESSMENT_ENABLED: 'true', ELEARNING_ONBOARDING_ENABLED: 'true',
    }
    await expect(startElearningExam(db, exam, {})).rejects.toMatchObject({ code: 'max_attempts' })
    const retake = await startElearningExam(db, exam, env)
    const gradeResult = await submitElearningExam(db, {
      ...learner, attemptId: retake.attemptId,
      answers: { [retake.paper.questions[0].questionRevisionId]: ['a'] },
    })
    expect(gradeResult).toMatchObject({ status: 'graded', passed: true })
    await run()
    await run()
    expect(await receipts()).toEqual(['complete', 'retake'])
    expect((await inbox()).map(row => row.user_id)).toEqual([a, owner])
    await expect(startElearningExam(db, exam, env)).rejects.toMatchObject({ code: 'max_attempts' })
  })

  it('reports exhausted attempts without inviting the learner to a blocked exam', async () => {
    await assign(2, [a])
    await client.query('UPDATE elearning_onboarding_rules SET extra_attempts=0 WHERE org_id=$1', [orgId])
    await grade(a, 'b')
    await run()
    await run()
    expect(await inbox()).toMatchObject([{ user_id: owner }])
    expect(await receipts()).toEqual(['exception'])
  })

  it('keeps an earned completion visible when the exam closes before the next scan', async () => {
    await assign(6)
    await grade(a, 'a')
    await grade(b, 'b')
    await client.query("UPDATE elearning_exams SET status='retired' WHERE org_id=$1", [orgId])
    await client.query("UPDATE elearning_onboarding_rules SET last_error='course_unavailable' WHERE org_id=$1", [orgId])
    await run()
    await run()
    expect(await receipts()).toEqual(['complete'])
    const rows = await inbox()
    expect(rows).toHaveLength(2)
    expect(rows.every(row => row.user_id === owner)).toBe(true)
    expect(rows.map(row => row.record_id).sort()).toEqual([assignmentId, course.courseVersionId].sort())
  })

  it('stops on pause, notification opt-out, revoked assignments, invalid membership, and loss of owner authority', async () => {
    await assign(6)
    await client.query('UPDATE elearning_onboarding_rules SET enabled=false WHERE org_id=$1', [orgId])
    await run()
    await client.query('UPDATE elearning_onboarding_rules SET enabled=true WHERE org_id=$1', [orgId])
    await client.query(`UPDATE platform_app_instances SET config_json='{"notificationsEnabled":false}' WHERE tenant_id=$1`, [orgId])
    await run()
    await client.query(`UPDATE platform_app_instances SET config_json='{"notificationsEnabled":true}' WHERE tenant_id=$1`, [orgId])
    await client.query(`UPDATE users SET role='user' WHERE id=$1`, [owner])
    await run()
    await client.query(`UPDATE users SET role='admin' WHERE id=$1`, [owner])
    await client.query(`UPDATE elearning_assignment_members SET revoked_at=now(), revoked_by=$1, revocation_reason='fixture'
      WHERE org_id=$2 AND user_id=$3`, [owner, orgId, a])
    await client.query(`UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2`, [b, orgId])
    await run()
    expect(await inbox()).toEqual([])
    expect(await receipts()).toEqual([])
  })

  it('alerts the current owner once for a broken rule even before the first batch', async () => {
    await client.query(`UPDATE elearning_onboarding_rules SET last_error='course_unavailable' WHERE org_id=$1`, [orgId])
    await run()
    await run()
    const rows = await inbox()
    expect(rows).toMatchObject([{ user_id: owner, record_id: course.courseVersionId }])
    expect(ownershipBasis('meta_record_subscription_notifications', rows[0]))
      .toMatchObject({ target: 'elearning_course_versions', id: course.courseVersionId })
  })
})

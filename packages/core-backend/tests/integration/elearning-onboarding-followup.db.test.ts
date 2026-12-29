import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { Pool, type PoolClient } from 'pg'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DingTalkBusinessError } from '../../src/integrations/dingtalk/client'
import { changeElearningAppInstallation } from '../../src/services/elearning-app-installation'
import type { ElearningBatchAssignmentDb } from '../../src/services/elearning-batch-assignment'
import { publishElearningCourse } from '../../src/services/elearning-course-publish'
import { assignElearningDirect } from '../../src/services/elearning-direct-assignment'
import { listElearningLearnerCourses } from '../../src/services/elearning-learner-courses'
import { recordElearningHeartbeat, startElearningWatch } from '../../src/services/elearning-watch-progress'
import { saveElearningExamAnswers, settleExpiredElearningExamAttempt, startElearningExam, submitElearningExam } from '../../src/services/elearning-exam'
import { elearningExamLockKey, freezeElearningPaperSnapshot } from '../../src/services/elearning-exam-domain'
import { listMyElearningCertificates, publishElearningCertificateTemplate } from '../../src/services/elearning-certificate-surface'
import { changeOnboardingState, runDueElearningOnboarding } from '../../src/services/elearning-onboarding'
import { readOnboardingRecords } from '../../src/services/elearning-assignment-results-source'
import { runOnboardingFollowups } from '../../src/services/elearning-onboarding-followup'
import { prepareElearningDingTalkNotification } from '../../src/services/elearning-notification-dingtalk'
import { dispatchElearningNotification, isElearningNotificationDispatchEnabled,
  type ElearningNotificationDispatchInput } from '../../src/services/elearning-notification-dispatch'
import { checkElearningEventNotificationEligibility, collectElearningNotificationEvents,
  type CheckElearningEventNotificationEligibilityInput } from '../../src/services/elearning-notification-events'
import { ownershipBasis } from '../org-isolation/ownership'
import { changeOrganizationStatus } from '../../src/org/org-registry'

const DATABASE_URL = process.env.DATABASE_URL
if (!DATABASE_URL) throw new Error('Learning follow-up tests require a migrated database; refusing skip-shaped green')
const pool = new Pool({ connectionString: DATABASE_URL })
const orgId = 'training-' + randomUUID()
const owner = orgId + '-owner'
const a = orgId + '-a', b = orgId + '-b'
const assignmentId: string = randomUUID()
const env = {
  ELEARNING_ENABLED: 'true', ELEARNING_CONTENT_ENABLED: 'true', ELEARNING_MEDIA_ENABLED: 'true',
  ELEARNING_ASSIGNMENT_ENABLED: 'true', ELEARNING_ASSESSMENT_ENABLED: 'true', ELEARNING_ONBOARDING_ENABLED: 'true',
}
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
const run = (target = db) => runOnboardingFollowups(target, { orgId, courseVersionId: course.courseVersionId }, undefined, env)
const records = () => readOnboardingRecords(client, {
  orgId, actorId: owner, isGlobalAdmin: true, canExportExamResults: true, courseVersionId: course.courseVersionId, offset: 0,
})
const inbox = async () => (await client.query(`SELECT * FROM meta_record_subscription_notifications
  WHERE user_id = ANY($1::text[]) ORDER BY user_id, message`, [[owner, a, b]])).rows
const receipts = async () => (await client.query(`SELECT kind FROM elearning_onboarding_followups
  WHERE org_id = $1 ORDER BY kind`, [orgId])).rows.map(row => row.kind)

function inboxOutage(target: 'learners' | 'owner' | 'all' | Set<string>): ElearningBatchAssignmentDb {
  return { ...db, transaction: fn => db.transaction(tx => fn({
    query: (sql, args) => {
      if (sql.includes('INSERT INTO meta_record_subscription_notifications')) {
        const rows = JSON.parse(String(args?.[0])) as { user_id: string }[]
        if (rows.some(row => target instanceof Set ? target.has(row.user_id)
          : target === 'all' || (row.user_id === owner) === (target === 'owner'))) {
          throw new Error('synthetic failure')
        }
      }
      return tx.query(sql, args)
    },
  })) }
}

async function scan(target = db, flags = env) {
  await client.query('UPDATE elearning_onboarding_rules SET last_run_at=NULL WHERE org_id=$1', [orgId])
  await runDueElearningOnboarding(target, flags)
  return (await client.query(`SELECT followup_failure_id AS id, followup_failure_notified AS notified
    FROM elearning_onboarding_rules WHERE org_id=$1`, [orgId])).rows[0]
}

beforeEach(async () => {
  client = await pool.connect()
  await client.query('BEGIN')
  for (const id of [owner, a, b]) {
    await client.query(`INSERT INTO users(id,email,name,password_hash,role,is_active,activation_status,local_password_set,must_change_password)
       VALUES($1,$2,$1,'fixture',$3,true,'activated',true,false)`,
    [id, id + '@synthetic.invalid', id === owner ? 'admin' : 'user'])
    await client.query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES ($1,$2,true)', [id, orgId])
  }
  const roleId = randomUUID()
  await client.query('INSERT INTO roles(id,name) VALUES($1,$1)', [roleId])
  await client.query("INSERT INTO role_permissions(role_id,permission_code) VALUES($1,'elearning:read')", [roleId])
  await client.query('INSERT INTO user_roles(user_id,role_id) VALUES ($1,$3),($2,$3)', [a, b, roleId])
  await client.query(`INSERT INTO user_namespace_admissions(user_id,namespace,enabled,source)
    VALUES ($1,'elearning',true,'platform_admin'),($2,'elearning',true,'platform_admin')`, [a, b])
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

async function assign(ageDays: number, users = [a, b], batchId = assignmentId) {
  await client.query(`INSERT INTO elearning_assignments
    (id,org_id,course_version_id,assigned_by,source_key,request_hash,request_hash_version,deadline)
    VALUES ($1,$2,$3,$4,$5,$6,1,now() + (5 - $7::int)*interval '24 hours')`,
  [batchId, orgId, course.courseVersionId, owner, randomUUID(), 'd'.repeat(64), ageDays])
  await client.query(`INSERT INTO elearning_assignment_members(org_id,assignment_id,course_version_id,user_id,source,assigned_at)
    SELECT $1,$2,$3,u,'rule',now() - $4::int*interval '24 hours' FROM unnest($5::text[]) u`,
  [orgId, batchId, course.courseVersionId, ageDays, users])
  await client.query('INSERT INTO elearning_onboarding_batches(org_id,course_version_id,assignment_id) VALUES ($1,$2,$3)',
    [orgId, course.courseVersionId, batchId])
}

async function watch(userId: string) {
  const learner = { orgId, userId }
  const session = await startElearningWatch(db, { ...learner, itemId: course.videoItemId })
  await client.query(`UPDATE elearning_learning_sessions SET last_event_at = clock_timestamp() - interval '20 seconds'
    WHERE org_id=$1 AND id=$2`, [orgId, session.sessionId])
  await recordElearningHeartbeat(db, {
    ...learner, sessionId: session.sessionId!, sequence: 1, positionMs: 10000, playing: true,
  })
}

async function grade(userId: string, answer: string) {
  await watch(userId)
  const learner = { orgId, userId }
  const attempt = await startElearningExam(db, { ...learner, itemId: course.examItemId }, env)
  const result = await submitElearningExam(db, {
    ...learner, attemptId: attempt.attemptId,
    answers: { [attempt.paper.questions[0].questionRevisionId]: [answer] },
  }, { env })
  expect(result).toMatchObject({ status: 'graded', passed: answer === 'a' })
}

// Seed an already-due, immutable timed attempt without wall-clock sleeps.
// The real settlement worker grades it or routes it to manual grading.
async function seedTimedAttempt(userId: string, manual = false, historical = false) {
  const attemptId = randomUUID()
  const item = { position: 1, questionId: randomUUID(), questionRevisionId: randomUUID(),
    prompt: 'Safety', points: 10, explanation: null }
  const snapshot = freezeElearningPaperSnapshot(course.examId, 6, [manual
    ? { ...item, questionType: 'short_answer', options: [], answerKey: {} }
    : { ...item, questionType: 'single_choice', options: [{ id: 'a', text: 'A' }, { id: 'b', text: 'B' }],
        answerKey: { correct: ['a'] } }])
  await client.query(`INSERT INTO elearning_exam_attempts
    (id, org_id, user_id, course_version_id, course_version_item_id, exam_id, attempt_no, paper_snapshot, status,
     started_at, deadline_at)
    VALUES ($1,$2,$3,$4,$5,$6,1,$7::jsonb,'started',now() - $8::interval, now() - $8::interval + interval '1 minute')`,
  [attemptId, orgId, userId, course.courseVersionId, course.examItemId, course.examId,
    JSON.stringify(snapshot), historical ? '10 days' : '5 minutes'])
  return { attemptId, revision: item.questionRevisionId }
}

async function expire(userId: string, manual = false, historical = false) {
  const { attemptId } = await seedTimedAttempt(userId, manual, historical)
  await expect(settleExpiredElearningExamAttempt(db, { orgId, attemptId })).resolves.toEqual({ outcome: 'settled' })
  const result = await client.query('SELECT status, expired_at FROM elearning_exam_attempts WHERE org_id=$1 AND id=$2',
    [orgId, attemptId])
  expect(result.rows[0]).toMatchObject({ status: manual ? 'awaiting_manual' : 'graded', expired_at: expect.any(Date) })
  return attemptId
}

describe('onboarding DingTalk delivery through the plugin runtime', () => {
  const { runNotificationRuntimeTick } = createRequire(__filename)('../../../../plugins/plugin-elearning/lib/notification-runtime.cjs')
  const since = '2000-01-01T00:00:00.000Z'
  const flags = { ...env, ELEARNING_NOTIFICATIONS_ENABLED: 'true', ELEARNING_NOTIFICATIONS_SINCE: since }
  const all = { assignment: true, reminder: true, retake: true, completion: true, overdue: true, exception: true }
  const integration = randomUUID()
  const external = (id: string) => 'synthetic-' + id
  const token = vi.fn<[], Promise<string>>()
  const response = vi.fn<[], Promise<{ taskId: string; raw: Record<string, unknown> }>>()
  const sent: { kind: string; userIds: string[]; integrationId?: string; content: string }[] = []
  const collect = () => collectElearningNotificationEvents(db, { since, assignments: true }, flags)
  const rescan = (target = db) => scan(target, flags)
  const configure = (changes: Partial<typeof all>) => changeElearningAppInstallation(db,
    { orgId, actorId: owner, isGlobalAdmin: true },
    { enabled: true, notificationsEnabled: true, onboardingDingTalk: { ...all, ...changes } })

  async function directory(tenant: string, id: string, users: string[]) {
    await client.query(`INSERT INTO directory_integrations(id,org_id,name,corp_id,config)
      VALUES ($1,$2,'Synthetic',$3,jsonb_build_object('appKey',gen_random_uuid()::text,
        'appSecret',gen_random_uuid()::text,'workNotificationAgentId','1'))`, [id, tenant, randomUUID()])
    for (const user of users) {
      const account = randomUUID()
      await client.query(`INSERT INTO directory_accounts(id,integration_id,external_user_id,external_key,name)
        VALUES ($1,$2,$3,$4,'Synthetic')`, [account, id, tenant === orgId ? external(user) : 'other-' + user, randomUUID()])
      await client.query(`INSERT INTO directory_account_links(directory_account_id,local_user_id,link_status)
        VALUES ($1,$2,'linked')`, [account, user])
    }
  }

  beforeEach(async () => {
    sent.length = 0
    token.mockReset().mockResolvedValue('synthetic-token')
    response.mockReset().mockImplementation(async () => ({ taskId: randomUUID(), raw: {} }))
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('external transport forbidden')))
    // Restrict the global scheduler, collector and claim SQL to this transaction's fixture.
    await client.query("SELECT set_config('test.onboarding_org', $1, true)", [orgId])
    await client.query(`CREATE TEMP VIEW platform_app_instances AS
      SELECT * FROM platform_app_instances WHERE tenant_id = current_setting('test.onboarding_org')`)
    await client.query(`UPDATE platform_app_instances SET config_json=$2::jsonb WHERE tenant_id=$1`, [orgId,
      JSON.stringify({ notificationsEnabled: true, onboardingDingTalk: all,
        onboardingDingTalkSince: Object.fromEntries(Object.keys(all).map(key => [key, since])) })])
    await directory(orgId, integration, [owner, a, b])
  })
  afterEach(() => {
    const transport = globalThis.fetch
    vi.unstubAllGlobals()
    expect(transport).not.toHaveBeenCalled()
  })

  async function tick() {
    // now() is frozen at BEGIN. Expose only work that is due by wall time, preserving retry backoff.
    await client.query(`UPDATE elearning_notification_deliveries SET next_attempt_at=now()
      WHERE org_id=$1 AND status='pending' AND next_attempt_at <= clock_timestamp()`, [orgId])
    return runNotificationRuntimeTick({
      database: db, workerId: 'synthetic', isEnabled: () => isElearningNotificationDispatchEnabled(flags),
      eligibility: { check: (input: CheckElearningEventNotificationEligibilityInput) =>
        checkElearningEventNotificationEligibility(db, input, { signalSuspension: true, env: flags }) },
      dispatch: { dispatch: (input: ElearningNotificationDispatchInput) => dispatchElearningNotification(db, input, {
        env: flags,
        prepare: (query, recipient, guards) => prepareElearningDingTalkNotification(query, recipient, {
          ...guards,
          fetchAccessToken: token,
          sendWorkNotification: async (_token, message, config) => {
            sent.push({ kind: recipient.kind, userIds: message.userIds, integrationId: config.integrationId,
              content: message.content })
            return response()
          },
        }),
      }) },
    })
  }

  const queue = async () => (await client.query(`SELECT kind, recipient_role, recipient_user_id, payload,
    status, dispatch_state, attempt_count, last_error FROM elearning_notification_deliveries
    WHERE org_id=$1 ORDER BY kind, recipient_user_id`, [orgId])).rows

  async function expectDelivered(expected: [string, string, RegExp][]) {
    const rows = await queue()
    expect(rows).toHaveLength(expected.length)
    expect(sent).toHaveLength(expected.length)
    for (const [kind, user, content] of expected) {
      expect(rows).toContainEqual(expect.objectContaining({ kind, recipient_user_id: user, payload: {},
        recipient_role: user === owner ? 'owner' : 'learner', status: 'sent', dispatch_state: 'sent', last_error: null }))
      expect(sent).toContainEqual({ kind, userIds: [external(user)], integrationId: integration,
        content: expect.stringMatching(content) })
    }
    for (const message of sent) {
      expect(message.content).not.toContain(orgId)
      expect(message.content).not.toMatch(/Synthetic orientation|Pick one|@synthetic|分数|答案/)
    }
    expect(await tick()).toMatchObject({ claimed: 0 })
    expect(sent).toHaveLength(expected.length)
  }

  it('assigns matching hires once and resolves only the current organization directory identity', async () => {
    const other = orgId + '-other'
    await client.query(`UPDATE users SET hire_date=current_date, department='Assembly', position='Operator'
      WHERE id=ANY($1::text[])`, [[a, b]])
    await client.query("UPDATE users SET department='Sales' WHERE id=$1", [b])
    await client.query(`UPDATE elearning_onboarding_rules SET department='Assembly', position='Operator'
      WHERE org_id=$1`, [orgId])
    await rescan()
    await client.query("UPDATE users SET department='Assembly' WHERE id=$1", [b])
    await client.query('INSERT INTO user_orgs(user_id,org_id,is_active) VALUES($1,$2,true)', [b, other])
    await directory(other, randomUUID(), [a])
    await rescan()
    expect(await inbox()).toMatchObject([{ user_id: a }])
    expect(await collect()).toEqual({ inserted: 1 })
    expect(await collect()).toEqual({ inserted: 0 })
    expect(await tick()).toMatchObject({ claimed: 1, sent: 1 })
    await expectDelivered([['training_available', a, /新的培训任务/]])
  })

  it('retains independent published results with all six onboarding options disabled', async () => {
    await configure({ assignment: false, reminder: false, retake: false, completion: false, overdue: false, exception: false })
    await assign(1, [a])
    await grade(a, 'b')
    await rescan()
    const sources = { since, assignments: true, enrollments: true, results: true }
    expect(await collectElearningNotificationEvents(db, sources, flags)).toEqual({ inserted: 1 })
    expect(await collectElearningNotificationEvents(db, sources, flags)).toEqual({ inserted: 0 })
    expect(await tick()).toMatchObject({ sent: 1 })
    await expectDelivered([['result_published', a, /成绩已公布/]])
  })

  it('stops both queued assignments and follow-ups if the owner loses authority', async () => {
    await assign(2, [a])
    await rescan()
    expect(await collect()).toEqual({ inserted: 1 })
    await client.query("UPDATE users SET role='user' WHERE id=$1", [owner])
    expect(await tick()).toMatchObject({ claimed: 2, sent: 0 })
    expect(token).not.toHaveBeenCalled()
    expect(sent).toEqual([])
  })

  it('does not backfill a terminal learner failure when the owner opts in after the failure', async () => {
    await configure({ exception: false })
    await assign(2, [a])
    await rescan()
    response.mockRejectedValueOnce(new Error('synthetic lost response'))
    expect(await tick()).toMatchObject({ claimed: 1, outcomeUnknown: 1 })
    await configure({})
    await rescan()
    await rescan()
    expect((await inbox()).filter(row => row.user_id === owner)).toHaveLength(1)
    expect(await tick()).toMatchObject({ claimed: 0 })
    expect(sent.map(row => row.kind)).toEqual(['onboarding_due'])
  })

  it('sends due and overdue prompts to learners and a single late notice to the owner', async () => {
    await assign(2, [a])
    await assign(6, [b], randomUUID())
    await rescan()
    await rescan()
    expect(await tick()).toMatchObject({ claimed: 3, sent: 3 })
    await expectDelivered([
      ['onboarding_due', a, /未完成/], ['onboarding_overdue', b, /已逾期/], ['onboarding_late', owner, /逾期未完成/],
    ])
  })

  it('routes a retake to the learner and completion and exhausted attempts to the owner', async () => {
    await assign(1)
    await grade(a, 'a')
    await grade(b, 'b')
    await rescan()
    expect(await tick()).toMatchObject({ sent: 2 })
    const attempt = await startElearningExam(db, { orgId, userId: b, itemId: course.examItemId }, env)
    await submitElearningExam(db, { orgId, userId: b, attemptId: attempt.attemptId,
      answers: { [attempt.paper.questions[0].questionRevisionId]: ['b'] } }, { env })
    await rescan()
    await rescan()
    expect(await tick()).toMatchObject({ sent: 1 })
    await expectDelivered([
      ['onboarding_complete', owner, /完成新人培训/], ['onboarding_retake', b, /补考/], ['onboarding_exception', owner, /跟进/],
    ])
  })

  it('rolls back failed inbox prompts, alerts the owner once per issue, and recovers the missing prompt', async () => {
    await assign(2, [a])
    await client.query('UPDATE users SET hire_date=current_date WHERE id=$1', [b])
    const outage = inboxOutage('learners')
    await rescan(outage)
    await rescan(outage)
    expect(await receipts()).toEqual([])
    expect(await tick()).toMatchObject({ claimed: 2, sent: 2 })
    await rescan()
    expect(await receipts()).toEqual(['due'])
    expect(await tick()).toMatchObject({ claimed: 1, sent: 1 })
    await expectDelivered([
      ['onboarding_rule_error', owner, /规则执行异常/], ['onboarding_delivery_error', owner, /通知发送失败/],
      ['onboarding_due', a, /未完成/],
    ])
  })

  it('rolls the receipt and inbox back with a failed queue write so the next scan can recover both', async () => {
    await assign(2, [a])
    await rescan({ ...db, transaction: fn => db.transaction(tx => fn({
      query: (sql, args) => sql.includes('INSERT INTO elearning_notification_deliveries') && args?.includes('onboarding_due')
        ? tx.query('SELECT 1/0') : tx.query(sql, args),
    })) })
    expect(await receipts()).toEqual([])
    expect(await inbox()).toMatchObject([{ user_id: owner }])
    expect(await queue()).toMatchObject([{ kind: 'onboarding_delivery_error', recipient_user_id: owner }])
    await rescan()
    await rescan()
    expect(await receipts()).toEqual(['due'])
    expect(await inbox()).toMatchObject([{ user_id: a }, { user_id: owner }])
    expect(await tick()).toMatchObject({ claimed: 2, sent: 2 })
    await expectDelivered([['onboarding_delivery_error', owner, /通知发送失败/], ['onboarding_due', a, /未完成/]])
  })

  it('honors separate opt-ins and excludes earlier assignments and queued alerts after re-enabling', async () => {
    await configure({ assignment: false, reminder: false })
    await assign(6, [a])
    await rescan()
    expect(await collect()).toEqual({ inserted: 0 })
    expect(await receipts()).toEqual(['late', 'overdue'])
    expect(await queue()).toMatchObject([{ kind: 'onboarding_late', status: 'pending' }])
    await configure({ overdue: false })
    await configure({})
    expect(await collect()).toEqual({ inserted: 0 })
    expect(await tick()).toMatchObject({ claimed: 1, failed: 1, sent: 0 })
    expect(token).not.toHaveBeenCalled()
    expect(sent).toEqual([])
  })

  it('disables queued onboarding assignments without suppressing direct assignments for the same course', async () => {
    await assign(0, [a])
    await assignElearningDirect(db, { orgId, actorId: owner, targetUserId: b, courseVersionId: course.courseVersionId,
      sourceKey: randomUUID() })
    expect(await collect()).toEqual({ inserted: 2 })
    await configure({ assignment: false })
    expect(await tick()).toMatchObject({ claimed: 2, sent: 1, failed: 1 })
    expect(await queue()).toMatchObject([
      { kind: 'training_available', recipient_user_id: a, status: 'failed', dispatch_state: 'idle' },
      { kind: 'training_available', recipient_user_id: b, status: 'sent', dispatch_state: 'sent' },
    ])
    expect(token).toHaveBeenCalledOnce()
    expect(sent).toMatchObject([{ userIds: [external(b)], integrationId: integration }])
  })

  it('checks the onboarding switch when collecting and dispatching automated assignments', async () => {
    await assign(0, [a])
    const off = { ...flags, ELEARNING_ONBOARDING_ENABLED: 'false' }
    expect(await collectElearningNotificationEvents(db, { since, assignments: true }, off)).toEqual({ inserted: 0 })
    expect(await collect()).toEqual({ inserted: 1 })
    const { id } = (await client.query('SELECT id FROM elearning_notification_deliveries WHERE org_id=$1', [orgId])).rows[0]
    expect(await checkElearningEventNotificationEligibility(db, { orgId, deliveryId: id, recipientUserId: a }, { env: off }))
      .toBe(false)
  })

  it('keeps a grouped completion when the first learner is revoked before dispatch', async () => {
    await assign(1)
    await grade(a, 'a')
    await grade(b, 'a')
    await rescan()
    expect(await receipts()).toEqual(['complete', 'complete'])
    await client.query(`UPDATE elearning_assignment_members SET revoked_at=now(), revoked_by=$1, revocation_reason='fixture'
      WHERE org_id=$2 AND id=(SELECT id FROM elearning_assignment_members WHERE org_id=$2 ORDER BY id LIMIT 1)`, [owner, orgId])
    expect(await tick()).toMatchObject({ sent: 1 })
    await expectDelivered([['onboarding_complete', owner, /完成新人培训/]])
  })

  it('does not backfill earlier completions or overdue notices when enabling a category before the next scan', async () => {
    await configure({ completion: false, overdue: false })
    await assign(6)
    await grade(a, 'a')
    await configure({})
    await rescan()
    expect(await receipts()).toEqual(['complete', 'late', 'overdue'])
    expect(await tick()).toMatchObject({ sent: 1 })
    await expectDelivered([['onboarding_overdue', b, /已逾期/]])
  })

  it.each(['learners', 'all'] as const)('retargets an open %s inbox outage on pause and resume, releasing it after recovery', async target => {
    await assign(2, [a])
    expect(await rescan(inboxOutage(target))).toMatchObject({ notified: target === 'learners' })
    await changeOnboardingState(db, { orgId, actorId: owner }, course.courseVersionId, false, flags)
    await client.query("UPDATE users SET role='user' WHERE id=$1", [owner])
    await client.query("UPDATE users SET role='admin' WHERE id=$1", [b])
    await changeOnboardingState(db, { orgId, actorId: b }, course.courseVersionId, true, flags)
    expect(await rescan()).toEqual({ id: null, notified: false })
    await rescan()
    expect(await tick()).toMatchObject({ claimed: 3, failed: 1, sent: 2 })
    expect(sent.filter(row => row.kind === 'onboarding_delivery_error').map(row => row.userIds)).toEqual([[external(b)]])
    expect(await tick()).toMatchObject({ claimed: 0 })
  })

  it('honors opt-out while checking the current owner, even after the eligibility read', async () => {
    await assign(1, [a])
    await grade(a, 'a')
    await rescan()
    const { id } = (await client.query('SELECT id FROM elearning_notification_deliveries WHERE org_id=$1', [orgId])).rows[0]
    let switched = false
    const delayed = { query: async (sql: string, params?: unknown[]) => {
      const result = await db.query(sql, params)
      if (sql.includes('eligibility-source')) {
        await configure({ completion: false })
        switched = true
      }
      return result
    } }
    expect(await checkElearningEventNotificationEligibility(delayed,
      { orgId, deliveryId: id, recipientUserId: owner }, { env: flags })).toBe(false)
    expect(switched).toBe(true)
    expect(await tick()).toMatchObject({ sent: 0 })
    expect(token).not.toHaveBeenCalled()
  })

  it('alerts via DingTalk while the trainer inbox is offline, without repeating on recovery', async () => {
    await assign(2, [a])
    await rescan()
    response.mockRejectedValueOnce(new Error('unknown transport result'))
    expect(await tick()).toMatchObject({ claimed: 1 })
    await rescan(inboxOutage('owner'))
    await rescan(inboxOutage('owner'))
    expect(await tick()).toMatchObject({ sent: 1 })
    await rescan()
    await rescan()
    expect(await tick()).toMatchObject({ claimed: 0 })
    expect(sent.filter(row => row.kind === 'onboarding_delivery_error')).toHaveLength(1)
    const ownerAlerts = (await inbox()).filter(row => row.user_id === owner)
    expect(ownerAlerts).toHaveLength(1)
    expect(ownershipBasis('meta_record_subscription_notifications', ownerAlerts[0]))
      .toMatchObject({ target: 'elearning_course_versions', id: course.courseVersionId })
  })

  it('holds the queue during organization suspension and rechecks assignment revocation after token lookup', async () => {
    await assign(2, [a])
    await rescan()
    await changeOrganizationStatus(client, orgId, 'suspend')
    expect(await tick()).toMatchObject({ claimed: 0 })
    expect(token).not.toHaveBeenCalled()
    await changeOrganizationStatus(client, orgId, 'resume')
    token.mockImplementationOnce(async () => {
      await client.query(`UPDATE elearning_assignment_members SET revoked_at=now(), revoked_by=$1, revocation_reason='fixture'
        WHERE org_id=$2 AND user_id=$3`, [owner, orgId, a])
      return 'synthetic-token'
    })
    expect(await tick()).toMatchObject({ claimed: 1, failed: 1 })
    expect(token).toHaveBeenCalledOnce()
    expect(sent).toEqual([])
  })

  it.each(['rule paused', 'owner demoted', 'category disabled'])('drops stale owner alerts before provider lookup: %s', async reason => {
    await assign(1, [a])
    await grade(a, 'a')
    await rescan()
    expect(await queue()).toMatchObject([{ kind: 'onboarding_complete', status: 'pending' }])
    if (reason === 'rule paused') await client.query('UPDATE elearning_onboarding_rules SET enabled=false WHERE org_id=$1', [orgId])
    if (reason === 'owner demoted') await client.query("UPDATE users SET role='user' WHERE id=$1", [owner])
    if (reason === 'category disabled') await configure({ completion: false })
    expect(await tick()).toMatchObject({ claimed: 1, failed: 1, sent: 0 })
    expect(token).not.toHaveBeenCalled()
    expect(sent).toEqual([])
  })

  it('backs off on token failure, then sends exactly once when retry is due', async () => {
    await assign(2, [a])
    await rescan()
    token.mockRejectedValueOnce(new Error('synthetic token outage'))
    expect(await tick()).toMatchObject({ retrying: 1 })
    expect(await queue()).toMatchObject([{ status: 'retrying', dispatch_state: 'idle', last_error: 'DINGTALK_TOKEN_UNAVAILABLE' }])
    expect(await tick()).toMatchObject({ claimed: 0 })
    expect(sent).toEqual([])
    await client.query("UPDATE elearning_notification_deliveries SET next_attempt_at=now() WHERE org_id=$1 AND status='retrying'", [orgId])
    await rescan()
    expect(await tick()).toMatchObject({ claimed: 1, sent: 1 })
    expect(await queue()).toMatchObject([{ attempt_count: 2 }])
    await expectDelivered([['onboarding_due', a, /未完成/]])
  })

  it('groups terminal and uncertain deliveries for the owner without replaying or recursively alerting', async () => {
    await assign(2)
    await rescan()
    response.mockRejectedValueOnce(new DingTalkBusinessError('synthetic rejection', { errcode: 40001 }))
    response.mockRejectedValueOnce(new Error('synthetic lost response'))
    expect(await tick()).toMatchObject({ claimed: 2, failed: 1, outcomeUnknown: 1 })
    expect(await queue()).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: 'failed', dispatch_state: 'failed', attempt_count: 1 }),
      expect.objectContaining({ status: 'outcome_unknown', dispatch_state: 'claimed', attempt_count: 1 }),
    ]))
    const ownerAlerts = async () => (await inbox()).filter(row => row.user_id === owner)
    await rescan()
    await rescan()
    expect(await ownerAlerts()).toHaveLength(1)
    response.mockRejectedValueOnce(new DingTalkBusinessError('synthetic owner rejection', { errcode: 40001 }))
    expect(await tick()).toMatchObject({ claimed: 1, failed: 1 })
    expect(sent[2]).toMatchObject({ kind: 'onboarding_delivery_error', userIds: [external(owner)] })
    await rescan()
    await rescan()
    expect(await tick()).toMatchObject({ claimed: 0 })
    expect(await ownerAlerts()).toHaveLength(2)
    expect(await queue()).toHaveLength(3)
    expect(sent).toHaveLength(3)
  })
})

describe('onboarding follow-up inbox', () => {
  it('stops learner prompts during loss of learning access without consuming the reminder', async () => {
    await assign(6, [a])
    await client.query("UPDATE user_namespace_admissions SET enabled=false WHERE user_id=$1 AND namespace='elearning'", [a])
    await run()
    expect(await inbox()).toMatchObject([{ user_id: owner }])
    expect(await receipts()).toEqual(['late'])
    await client.query("UPDATE user_namespace_admissions SET enabled=true WHERE user_id=$1 AND namespace='elearning'", [a])
    await run()
    await run()
    expect(await receipts()).toEqual(['late', 'overdue'])
    expect((await inbox()).map(row => row.user_id)).toEqual([a, owner])
  })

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
    expect(await receipts()).toEqual(['late', 'overdue', 'overdue'])
    await client.query('DELETE FROM meta_record_subscription_notifications WHERE user_id=ANY($1::text[])', [[a, b, owner]])
    await run()
    expect(await inbox()).toEqual([])
  })

  async function assignOverdueBatch(size: number, batchId = assignmentId) {
    const users = Array.from({ length: size }, (_, i) => orgId + '-learner-' + batchId + '-' + i)
    await client.query(`INSERT INTO users(id,email,name,password_hash,role,is_active,activation_status,local_password_set,must_change_password)
      SELECT id,id || '@synthetic.invalid',id,'fixture','user',true,'activated',true,false FROM unnest($1::text[]) id`, [users])
    await client.query(`INSERT INTO user_orgs(user_id,org_id,is_active)
      SELECT id,$1,true FROM unnest($2::text[]) id`, [orgId, users])
    await client.query(`INSERT INTO user_roles(user_id,role_id)
      SELECT id,role_id FROM unnest($1::text[]) id CROSS JOIN user_roles WHERE user_id=$2`, [users, a])
    await client.query(`INSERT INTO user_namespace_admissions(user_id,namespace,enabled,source)
      SELECT id,'elearning',true,'platform_admin' FROM unnest($1::text[]) id`, [users])
    await assign(6, users, batchId)
    return users
  }

  it.each([26, 50])('notifies a single owner and each of %i overdue learners across the event limit', async size => {
    const users = await assignOverdueBatch(size)
    await run()
    expect(await receipts()).toHaveLength(Math.min(size + 1, 50))
    await run()
    await run()
    const delivered = await client.query(`SELECT user_id, message FROM meta_record_subscription_notifications
      WHERE record_id=$1`, [assignmentId])
    expect(delivered.rows.filter(row => row.user_id === owner)).toMatchObject([
      { message: expect.stringContaining('逾期未完成') },
    ])
    expect(delivered.rows.filter(row => row.user_id !== owner).map(row => row.user_id).sort()).toEqual(users.sort())
    expect(await receipts()).toEqual(['late', ...Array(size).fill('overdue')])
  })

  it('isolates one learner inbox failure across the event limit and retries only missing receipts', async () => {
    const learners = await assignOverdueBatch(50)
    // The owner takes one of the first 50 slots. Pick the first learner by
    // the same event order instead of relying on random member UUIDs.
    const broken = (await client.query(`SELECT user_id FROM elearning_assignment_members
      WHERE org_id=$1 AND assignment_id=$2 ORDER BY id::text LIMIT 1`, [orgId, assignmentId])).rows[0].user_id
    const failure = inboxOutage(new Set([broken]))
    const pending = await scan(failure)
    expect(pending).toEqual({ id: expect.any(String), notified: true })
    expect(await scan(failure)).toEqual(pending)
    const recipients = async () => (await client.query(`SELECT user_id FROM meta_record_subscription_notifications
      WHERE record_id=$1 AND user_id <> $2 ORDER BY user_id`, [assignmentId, owner])).rows.map(row => row.user_id)
    expect(await recipients()).toEqual(learners.filter(id => id !== broken).sort())
    expect(await receipts()).toEqual(['late', ...Array(49).fill('overdue')])
    expect(await scan()).toEqual({ id: null, notified: false })
    await scan()
    expect(await recipients()).toEqual([...learners].sort())
    expect(await receipts()).toEqual(['late', ...Array(50).fill('overdue')])
    expect((await inbox()).filter(row => row.message.includes('发送失败'))).toHaveLength(1)
  })

  it('keeps one incident when a whole successful page rotates ahead of 50 failed recipients', async () => {
    await assignOverdueBatch(50)
    await assignOverdueBatch(50, randomUUID())
    await client.query("UPDATE elearning_assignments SET deadline=now()+interval '1 day' WHERE org_id=$1", [orgId])
    const people = (await client.query(`SELECT user_id FROM elearning_assignment_members
      WHERE org_id=$1 ORDER BY assignment_id, id::text`, [orgId])).rows.map(row => row.user_id)
    expect(people).toHaveLength(100)
    const outage = inboxOutage(new Set(people.slice(0, 50)))
    await expect(run(outage)).rejects.toThrow('synthetic failure')
    expect(await receipts()).toEqual([])
    // With 400 active rules and 100 slots, the same rule can run every
    // 20 minutes. Rotation must not repeatedly pick the same 50 people.
    await client.query('UPDATE elearning_onboarding_rules SET last_run_at=to_timestamp(1200) WHERE org_id=$1', [orgId])
    await run(outage)
    expect(await receipts()).toEqual(Array(50).fill('due'))
    const deliveries = async () => (await client.query(`SELECT user_id FROM meta_record_subscription_notifications
      WHERE user_id=ANY($1::text[]) ORDER BY user_id`, [people])).rows.map(row => row.user_id)
    expect(await deliveries()).toEqual(people.slice(50).sort())
    await expect(run(outage)).rejects.toThrow('synthetic failure')
    await run()
    await run()
    expect(await receipts()).toHaveLength(100)
    expect(await deliveries()).toEqual([...people].sort())
    expect((await inbox()).filter(row => row.message.includes('发送失败'))).toHaveLength(1)
    expect((await client.query('SELECT followup_retry_page::int AS page FROM elearning_onboarding_rules WHERE org_id=$1',
      [orgId])).rows[0].page).toBe(0)
  })

  it('keeps healthy learners on a rotated page when earlier owner alerts select different members', async () => {
    const batch = (i: number) => '00000000-0000-4000-8000-' + String(i).padStart(12, '0')
    const blocked = new Set([owner])
    // The first 25 people generate both a learner event and an owner event.
    for (let i = 1; i <= 25; i++) blocked.add((await assignOverdueBatch(1, batch(i)))[0]!)
    const healthy = await assignOverdueBatch(25, batch(27))
    for (const i of [26, 28]) {
      for (const user of await assignOverdueBatch(25, batch(i))) blocked.add(user)
    }
    await client.query("UPDATE elearning_assignments SET deadline=now()+interval '1 day' WHERE org_id=$1 AND id > $2",
      [orgId, batch(25)])
    const outage = inboxOutage(blocked)
    for (let i = 0; i < 4; i++) await expect(run(outage)).rejects.toThrow('synthetic failure')
    const delivered = await client.query(`SELECT user_id FROM meta_record_subscription_notifications
      WHERE user_id=ANY($1::text[]) ORDER BY user_id`, [healthy])
    expect(delivered.rows.map(row => row.user_id)).toEqual(healthy.sort())
    expect(await receipts()).toEqual(Array(25).fill('due'))
  })

  it('advances learner retries even when the owner failure alert also fails', async () => {
    await assignOverdueBatch(50)
    await assignOverdueBatch(50, randomUUID())
    await client.query("UPDATE elearning_assignments SET deadline=now()+interval '1 day' WHERE org_id=$1", [orgId])
    const people = (await client.query(`SELECT user_id FROM elearning_assignment_members
      WHERE org_id=$1 ORDER BY assignment_id, id::text`, [orgId])).rows.map(row => row.user_id)
    const outage = inboxOutage(new Set([owner, ...people.slice(0, 50)]))
    await expect(run(outage)).rejects.toThrow('synthetic failure')
    expect(await receipts()).toEqual([])
    await expect(run(outage)).rejects.toThrow('synthetic failure')
    expect(await receipts()).toEqual(Array(50).fill('due'))
    expect((await inbox()).filter(row => row.message.includes('发送失败'))).toHaveLength(0)
    await run()
    await run()
    expect(await receipts()).toHaveLength(100)
    expect((await inbox()).filter(row => row.message.includes('发送失败'))).toHaveLength(1)
  })

  it.each([false, true])('keeps earlier batches actionable when a new assignment fails (retake %s)', async retake => {
    await assign(6, [a])
    if (retake) await grade(a, 'b')
    await client.query('UPDATE users SET hire_date=current_date WHERE id=$1', [b])
    const failure = inboxOutage(new Set([b]))
    await scan(failure)
    await scan(failure)
    expect(await receipts()).toEqual(['late', retake ? 'retake' : 'overdue'])
    const messages = await inbox()
    expect(messages.filter(row => row.user_id === a)).toMatchObject([{ message: expect.stringContaining(retake ? '补考' : '已逾期') }])
    expect(messages.filter(row => row.user_id === owner)).toHaveLength(2)
    expect(messages.some(row => row.message.includes('规则执行异常'))).toBe(true)
    expect(messages.some(row => row.message.includes('逾期未完成'))).toBe(true)
    expect(messages.some(row => row.user_id === b)).toBe(false)
    await scan()
    await scan()
    expect((await inbox()).filter(row => row.user_id === b)).toMatchObject([{ message: expect.stringContaining('新的学习任务') }])
    expect(await receipts()).toEqual(['late', retake ? 'retake' : 'overdue'])
  })

  it('blocks new training starts and reminders while the required exam credit rule is missing', async () => {
    await assign(6)
    await grade(a, 'b')
    await watch(b)
    const flags = { ...env, ELEARNING_INCENTIVE_ENABLED: 'true' }
    const start = (userId: string) => startElearningExam(db, { orgId, userId, itemId: course.examItemId }, flags)
    const courses = (userId: string) => listElearningLearnerCourses(db, { orgId, userId, includeAttemptsRemaining: true }, flags)
    // A needs a retake. B has not yet used the paper's ordinary attempt.
    for (const userId of [a, b]) {
      expect(await courses(userId)).toMatchObject([{ exam: { attemptsRemaining: 0 } }])
      await expect(start(userId)).rejects.toMatchObject({ code: 'unavailable' })
    }
    await runDueElearningOnboarding(db, flags)
    expect(await receipts()).toEqual([])
    expect(await inbox()).toMatchObject([{ user_id: owner, message: expect.stringContaining('规则执行异常') }])
    for (const targetUserId of [a, b]) {
      await assignElearningDirect(db, { orgId, actorId: owner, targetUserId, courseVersionId: course.courseVersionId,
        sourceKey: randomUUID() })
    }
    // Overlapping assignments still use the same passing-grade transaction.
    for (const userId of [a, b]) {
      expect(await courses(userId)).toMatchObject([{ exam: { attemptsRemaining: 0 } }])
      await expect(start(userId)).rejects.toMatchObject({ code: 'unavailable' })
    }
    await client.query(`INSERT INTO elearning_credit_rules (org_id,id,version,behavior,points,time_zone,status)
      VALUES ($1,'onboarding-pass',1,'pass_exam',10,'Asia/Shanghai','active')`, [orgId])
    await client.query('UPDATE elearning_onboarding_rules SET last_run_at=NULL WHERE org_id=$1', [orgId])
    await runDueElearningOnboarding(db, flags)
    expect(await receipts()).toEqual(['late', 'overdue', 'retake'])
    expect(await courses(b)).toMatchObject([{ exam: { attemptsRemaining: 1 } }])
    const current = await start(b)
    expect(current).toMatchObject({ attemptNo: 1, duplicate: false })
    await client.query(`UPDATE elearning_assignment_members SET revoked_at=now(), revoked_by=$3, revocation_reason='fixture'
      WHERE org_id=$1 AND course_version_id=$2 AND source='manual'`, [orgId, course.courseVersionId, owner])
    expect(await start(b)).toMatchObject({ duplicate: true, attemptId: current.attemptId })
    await expect(submitElearningExam(db, {
      orgId, userId: b, attemptId: current.attemptId,
      answers: { [current.paper.questions[0].questionRevisionId]: ['a'] },
    }, { env: flags })).resolves.toMatchObject({ status: 'graded', passed: true })
    expect(await courses(a)).toMatchObject([{ exam: { attemptsRemaining: 1 } }])
    const retake = await start(a)
    expect(retake).toMatchObject({ attemptNo: 2, duplicate: false })
    await expect(submitElearningExam(db, {
      orgId, userId: a, attemptId: retake.attemptId,
      answers: { [retake.paper.questions[0].questionRevisionId]: ['a'] },
    }, { env: flags })).resolves.toMatchObject({ status: 'graded', passed: true })
  })

  it('rechecks a suspension between the due list and the first assignment transaction', async () => {
    await client.query('UPDATE users SET hire_date=current_date WHERE id=$1', [a])
    let suspended = false
    await runDueElearningOnboarding({ ...db, transaction: async fn => {
      if (!suspended) {
        await changeOrganizationStatus(client, orgId, 'suspend')
        suspended = true
      }
      return db.transaction(fn)
    } }, env)
    expect(suspended).toBe(true)
    expect((await client.query('SELECT last_run_at,last_error FROM elearning_onboarding_rules WHERE org_id=$1', [orgId])).rows)
      .toEqual([{ last_run_at: null, last_error: null }])
    expect((await client.query('SELECT 1 FROM elearning_onboarding_batches WHERE org_id=$1', [orgId])).rows).toEqual([])
    expect(await receipts()).toEqual([])
    expect(await inbox()).toEqual([])
    await changeOrganizationStatus(client, orgId, 'resume')
    await runDueElearningOnboarding(db, env)
    expect(await inbox()).toMatchObject([{ user_id: a, message: expect.stringContaining('新的学习任务') }])
  })

  it('does not take the submission lock of a timed exam while reminding a different learner', async () => {
    await assign(6)
    await client.query(`INSERT INTO elearning_exam_attempts
      (id,org_id,user_id,course_version_id,course_version_item_id,exam_id,attempt_no,paper_snapshot,status,started_at,deadline_at)
      VALUES ($1,$2,$3,$4,$5,$6,1,'{"version":1}','started',now(),now()+interval '5 minutes')`,
    [randomUUID(), orgId, a, course.courseVersionId, course.examItemId, course.examId])
    await run()
    // The fixture retains the scanner's transaction locks until rollback.
    const submitting = await pool.connect()
    try {
      const lock = await submitting.query('SELECT pg_try_advisory_xact_lock(hashtext($1)) AS acquired',
        [elearningExamLockKey(orgId, a, course.examItemId)])
      expect(lock.rows[0].acquired).toBe(true)
    } finally {
      submitting.release()
    }
    expect((await inbox()).map(row => row.user_id)).toEqual([b, owner])
    expect(await receipts()).toEqual(['late', 'overdue'])
  })

  it('defers reminders during concurrent exam submission and rechecks the grade before sending', async () => {
    await assign(6, [a])
    const submitting = await pool.connect()
    try {
      await submitting.query('BEGIN')
      await submitting.query('SELECT pg_advisory_xact_lock(hashtext($1))', [elearningExamLockKey(orgId, a, course.examItemId)])
      await run()
      expect(await receipts()).toEqual([])
      expect(await inbox()).toEqual([])
    } finally {
      await submitting.query('ROLLBACK')
      submitting.release()
    }
    await grade(a, 'a')
    await run()
    await run()
    expect(await receipts()).toEqual(['complete'])
    expect(await inbox()).toMatchObject([{ user_id: owner, message: expect.stringContaining('完成培训') }])
  })

  it('rechecks the organization after scheduling and before each independent notice or certificate transaction', async () => {
    await assign(6)
    await grade(a, 'a')
    await publishElearningCertificateTemplate(db, { orgId, actorId: owner, requestId: randomUUID(),
      certificateId: 'safety', name: 'Safety', templateText: '#name#', backgroundImageUrl: null })
    await client.query("UPDATE elearning_onboarding_rules SET certificate_key='safety' WHERE org_id=$1", [orgId])
    await client.query(`INSERT INTO elearning_credit_rules (org_id,id,version,behavior,points,time_zone,status)
      VALUES ($1,'onboarding-pass',1,'pass_exam',10,'Asia/Shanghai','active')`, [orgId])
    const flags = { ...env, ELEARNING_INCENTIVE_ENABLED: 'true' }
    let turn = 0
    await runDueElearningOnboarding({ ...db, transaction: async fn => {
      if (++turn === 2) await changeOrganizationStatus(client, orgId, 'suspend')
      return db.transaction(fn)
    } }, flags)
    expect(turn).toBeGreaterThanOrEqual(2)
    await run()
    expect(await inbox()).toEqual([])
    expect(await receipts()).toEqual([])
    expect(await listMyElearningCertificates(db, orgId, a)).toEqual([])
    await changeOrganizationStatus(client, orgId, 'resume')
    await client.query('UPDATE elearning_onboarding_rules SET last_run_at=NULL WHERE org_id=$1', [orgId])
    await runDueElearningOnboarding(db, flags)
    expect(await receipts()).toEqual(['complete', 'late', 'overdue'])
    expect(await listMyElearningCertificates(db, orgId, a)).toHaveLength(1)
    await changeOrganizationStatus(client, orgId, 'close')
    await scan()
    expect((await client.query('SELECT last_run_at FROM elearning_onboarding_rules WHERE org_id=$1', [orgId])).rows)
      .toEqual([{ last_run_at: null }])
  })

  it('keeps the last learner reachable when a full page of owner events keeps failing', async () => {
    const [learner, ...graduates] = await assignOverdueBatch(50)
    for (const userId of graduates) await grade(userId, 'a')
    // 49 completions and one batch late alert would fill the entire page.
    const pending = await scan(inboxOutage('owner'))
    expect(pending).toEqual({ id: expect.any(String), notified: false })
    expect(await scan(inboxOutage('owner'))).toEqual(pending)
    expect(await receipts()).toEqual(['overdue'])
    expect(await scan()).toEqual({ id: null, notified: false })
    await scan()
    const delivered = await client.query(`SELECT user_id, message FROM meta_record_subscription_notifications
      WHERE user_id = ANY($1::text[])`, [[learner, owner]])
    expect(delivered.rows.filter(row => row.user_id === learner)).toEqual([
      { user_id: learner, message: expect.stringContaining('已逾期') },
    ])
    expect(delivered.rows.filter(row => row.user_id === owner)).toHaveLength(3)
    expect(await receipts()).toEqual([...Array(49).fill('complete'), 'late', 'overdue'])
  })

  it('treats existing member-level late receipts as an owner alert for the whole batch', async () => {
    await assign(6)
    await client.query(`INSERT INTO elearning_onboarding_followups(org_id, assignment_id, kind, event_key)
      SELECT org_id,assignment_id,'late',id::text FROM elearning_assignment_members WHERE org_id=$1 AND user_id=$2`, [orgId, a])
    await run()
    expect((await inbox()).map(row => row.user_id)).toEqual([a, b])
  })

  it('waits for the configured interval and rolls the receipt back on inbox failure', async () => {
    await assign(1, [a])
    await run()
    expect(await inbox()).toEqual([])
    await client.query('UPDATE elearning_onboarding_rules SET reminder_days=1 WHERE org_id=$1', [orgId])
    await expect(run(inboxOutage('all'))).rejects.toThrow('synthetic failure')
    expect(await receipts()).toEqual([])
    await run()
    expect(await receipts()).toEqual(['due'])
    expect(await inbox()).toMatchObject([{ user_id: a }, { user_id: owner, message: expect.stringContaining('发送失败') }])
  })

  it('alerts once per learner delivery outage even when the owner clears the inbox, then rearms', async () => {
    await assign(2, [a])
    const outage = inboxOutage('learners')
    const first = await scan(outage)
    expect(first).toEqual({ id: expect.any(String), notified: true })
    expect(await scan(outage)).toEqual(first)
    expect(await receipts()).toEqual([])
    const messages = await inbox()
    expect(messages).toMatchObject([{ user_id: owner, message: expect.stringContaining('催办或跟进通知发送失败') }])
    expect(ownershipBasis('meta_record_subscription_notifications', messages[0]))
      .toMatchObject({ target: 'elearning_course_versions', id: course.courseVersionId })
    await client.query('DELETE FROM meta_record_subscription_notifications WHERE user_id=$1', [owner])
    expect(await scan(outage)).toEqual(first)
    expect(await inbox()).toEqual([])
    expect(await scan()).toEqual({ id: null, notified: false })
    expect(await receipts()).toEqual(['due'])
    expect(await inbox()).toMatchObject([{ user_id: a }])
    await client.query('UPDATE elearning_onboarding_rules SET reminder_days=1 WHERE org_id=$1', [orgId])
    const second = await scan(outage)
    expect(second.notified).toBe(true)
    expect(second.id).not.toBe(first.id)
    expect(await scan()).toEqual({ id: null, notified: false })
    expect((await inbox()).map(row => row.user_id)).toEqual([a, a, owner])
  })

  it('retries after a total outage and keeps learner progress independent of the failure alert', async () => {
    await assign(2, [a])
    const pending = await scan(inboxOutage('all'))
    expect(pending).toEqual({ id: expect.any(String), notified: false })
    expect(await scan(inboxOutage('all'))).toEqual(pending)
    expect(await receipts()).toEqual([])
    expect(await inbox()).toEqual([])
    expect(await scan(inboxOutage('owner'))).toEqual(pending)
    expect(await receipts()).toEqual(['due'])
    expect(await inbox()).toMatchObject([{ user_id: a }])
    expect(await scan()).toEqual({ id: null, notified: false })
    await scan()
    expect(await inbox()).toMatchObject([{ user_id: a }, { user_id: owner, message: expect.stringContaining('发送失败') }])
  })

  it('reports persistent SQL scan errors even if the first incident write also fails', async () => {
    await assign(2, [a])
    let retry = true
    const failing: ElearningBatchAssignmentDb = {
      query: (sql, args) => {
        if (retry && sql.includes('RETURNING followup_failure_id')) {
          retry = false
          throw new Error('synthetic incident write failure')
        }
        return db.query(sql, args)
      },
      transaction: fn => db.transaction(tx => fn({
        query: (sql, args) => sql.includes('WITH roster AS (') ? tx.query('SELECT 1/0') : tx.query(sql, args),
      })),
    }
    const incident = await scan(failing)
    expect(retry).toBe(false)
    expect(incident).toEqual({ id: expect.any(String), notified: true })
    expect(await scan(failing)).toEqual(incident)
    expect(await inbox()).toMatchObject([{ user_id: owner, message: expect.stringContaining('发送失败') }])
    expect(await scan()).toEqual({ id: null, notified: false })
    expect((await inbox()).map(row => row.user_id)).toEqual([a, owner])
  })

  it('commits learner reminders when only the owner inbox fails and retries both owner notices once', async () => {
    await assign(6, [a])
    const pending = await scan(inboxOutage('owner'))
    expect(pending).toMatchObject({ id: expect.any(String), notified: false })
    expect(await receipts()).toEqual(['overdue'])
    expect(await inbox()).toMatchObject([{ user_id: a }])
    expect(await scan(inboxOutage('owner'))).toEqual(pending)
    expect(await scan()).toEqual({ id: null, notified: false })
    await scan()
    expect(await receipts()).toEqual(['late', 'overdue'])
    const messages = await inbox()
    expect(messages.map(row => row.user_id)).toEqual([a, owner, owner])
    expect(messages.map(row => row.message)).toEqual(expect.arrayContaining([
      expect.stringContaining('发送失败'), expect.stringContaining('逾期未完成'),
    ]))
  })

  it('holds undelivered alerts through opt-out and owner departure, reporting to the new authorized owner', async () => {
    await assign(2, [a])
    const pending = await scan(inboxOutage('all'))
    await client.query(`UPDATE platform_app_instances SET config_json='{"notificationsEnabled":false}' WHERE tenant_id=$1`, [orgId])
    expect(await scan()).toEqual(pending)
    await client.query(`UPDATE platform_app_instances SET config_json='{"notificationsEnabled":true}' WHERE tenant_id=$1`, [orgId])
    await client.query("UPDATE users SET role='user' WHERE id=$1", [owner])
    expect(await scan()).toEqual(pending)
    await client.query('UPDATE elearning_onboarding_rules SET enabled=false WHERE org_id=$1', [orgId])
    expect(await scan()).toEqual(pending)
    expect(await inbox()).toEqual([])
    await client.query("UPDATE users SET role='admin' WHERE id=$1", [b])
    await client.query(`UPDATE elearning_onboarding_rules SET owner_id=$2,updated_at=clock_timestamp(),enabled=true
      WHERE org_id=$1`, [orgId, b])
    expect(await scan()).toEqual({ id: null, notified: false })
    await scan()
    expect(await inbox()).toMatchObject([{ user_id: a }, { user_id: b, message: expect.stringContaining('发送失败') }])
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

  it.each([false, true])('reports exhausted attempts to the owner only, even after exam retirement = %s', async retired => {
    await assign(2, [a])
    await client.query('UPDATE elearning_onboarding_rules SET extra_attempts=0 WHERE org_id=$1', [orgId])
    await grade(a, 'b')
    if (retired) await client.query("UPDATE elearning_exams SET status='retired' WHERE org_id=$1", [orgId])
    await run()
    await run()
    expect(await inbox()).toMatchObject([{ user_id: owner }])
    expect(await receipts()).toEqual(['exception'])
    expect(await records()).toMatchObject({ rows: [{ timedOutAttempts: 0, examStatus: 'failed' }] })
  })

  it.each(['resume', 'save'])('uses the runtime credit policy on an expired %s and awards the saved answer once', async action => {
    await assign(1, [a])
    await watch(a)
    const { attemptId, revision } = await seedTimedAttempt(a)
    const flags = { ...env, ELEARNING_INCENTIVE_ENABLED: 'true' }
    await client.query(`INSERT INTO elearning_credit_rules (org_id,id,version,behavior,points,time_zone,status)
      VALUES ($1,'onboarding-pass',1,'pass_exam',10,'Asia/Shanghai','active')`, [orgId])
    await client.query('UPDATE elearning_exam_attempts SET answers=$2::jsonb WHERE id=$1',
      [attemptId, JSON.stringify({ [revision]: ['a'] })])
    const operation = action === 'resume'
      ? startElearningExam(db, { orgId, userId: a, itemId: course.examItemId }, flags)
      : saveElearningExamAnswers(db, { orgId, userId: a, attemptId, answers: { [revision]: ['b'] } }, flags)
    await expect(operation).rejects.toMatchObject({ code: 'attempt_expired' })
    await expect(settleExpiredElearningExamAttempt(db, { orgId, attemptId }, { env: flags }))
      .resolves.toEqual({ outcome: 'duplicate' })
    const credits = await client.query('SELECT balance_points FROM elearning_credit_balances WHERE org_id=$1 AND user_id=$2',
      [orgId, a])
    expect(credits.rows).toEqual([{ balance_points: 10 }])
  })

  it('reports a settled timeout once while still offering an eligible retake', async () => {
    await assign(1, [a])
    await watch(a)
    await expire(a)
    await run()
    await run()
    expect(await receipts()).toEqual(['exception', 'retake'])
    expect(await records()).toMatchObject({ rows: [{ timedOutAttempts: 1, examStatus: 'failed' }] })
    expect(await inbox()).toMatchObject([
      { user_id: a, message: expect.stringContaining('补考') },
      { user_id: owner, message: expect.stringContaining('跟进') },
    ])
  })

  it('keeps timeout events through manual grading, a new attempt and exam closure without chasing the learners', async () => {
    await assign(1)
    await watch(a)
    await watch(b)
    const first = await expire(a)
    await startElearningExam(db, { orgId, userId: a, itemId: course.examItemId }, env)
    const second = await expire(b, true)
    await client.query("UPDATE elearning_exams SET status='retired' WHERE org_id=$1", [orgId])
    await run()
    await run()
    expect(await receipts()).toEqual(['exception', 'exception'])
    const keys = await client.query('SELECT event_key FROM elearning_onboarding_followups WHERE org_id=$1', [orgId])
    expect(keys.rows.map(row => row.event_key).sort()).toEqual([first, second].sort())
    expect(await records()).toMatchObject({ rows: [
      { timedOutAttempts: 1, examStatus: 'started' },
      { timedOutAttempts: 1, examStatus: 'pending_grading', score: null },
    ] })
    expect(await inbox()).toMatchObject([{ user_id: owner }])
  })

  it('does not backfill a timeout from before the learner was assigned', async () => {
    await assign(1, [a])
    await expire(a, true, true)
    expect(await records()).toMatchObject({ rows: [{ timedOutAttempts: 0 }] })
    await run()
    expect(await receipts()).toEqual([])
    expect(await inbox()).toEqual([])
  })

  it.each([true, false])('reports exhaustion once even when the failed timeout predates assignment = %s', async historical => {
    await assign(1, [a])
    await client.query('UPDATE elearning_onboarding_rules SET extra_attempts=0 WHERE org_id=$1', [orgId])
    await watch(a)
    await expire(a, false, historical)
    await run()
    await run()
    expect(await receipts()).toEqual(['exception'])
    expect(await records()).toMatchObject({ rows: [{ timedOutAttempts: historical ? 0 : 1, examStatus: 'failed' }] })
    expect(await inbox()).toMatchObject([{ user_id: owner, message: expect.stringContaining('跟进') }])
  })

  it('continues reminders and alerts while a revised certificate template is incompatible, then recovers', async () => {
    await assign(6)
    await client.query(`INSERT INTO elearning_credit_rules
      (org_id,id,version,behavior,points,daily_cap,time_zone,status)
      VALUES ($1,'pass',1,'pass_exam',10,10,'Asia/Shanghai','active')`, [orgId])
    const publish = (templateText: string) => publishElearningCertificateTemplate(db, {
      orgId, actorId: owner, requestId: randomUUID(), certificateId: 'safety',
      name: 'Safety', templateText, backgroundImageUrl: null,
    })
    await publish('#name#')
    await client.query("UPDATE elearning_onboarding_rules SET certificate_key='safety' WHERE org_id=$1", [orgId])
    await grade(a, 'a')
    await grade(b, 'b')
    await publish('#unsupported#')
    const tick = async () => {
      await client.query('UPDATE elearning_onboarding_rules SET last_run_at=NULL WHERE org_id=$1', [orgId])
      await runDueElearningOnboarding(db, { ...env, ELEARNING_INCENTIVE_ENABLED: 'true' })
      return (await client.query('SELECT last_error FROM elearning_onboarding_rules WHERE org_id=$1', [orgId])).rows[0].last_error
    }
    expect(await tick()).toBe('unavailable')
    expect(await tick()).toBe('unavailable')
    expect(await receipts()).toEqual(['complete', 'late', 'retake'])
    const messages = await inbox()
    expect(messages.filter(row => row.user_id === b)).toMatchObject([{ message: expect.stringContaining('补考') }])
    expect(messages.filter(row => row.user_id === owner)).toHaveLength(3)
    expect(await listMyElearningCertificates(db, orgId, a)).toEqual([])
    await publish('#name#')
    expect(await tick()).toBeNull()
    expect(await listMyElearningCertificates(db, orgId, a)).toHaveLength(1)
    expect(await inbox()).toEqual(messages)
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
    await client.query('DELETE FROM meta_record_subscription_notifications WHERE user_id=$1', [owner])
    await run()
    expect(await inbox()).toEqual([])
    await client.query('UPDATE elearning_onboarding_rules SET updated_at=clock_timestamp() WHERE org_id=$1', [orgId])
    await run()
    await run()
    expect(await inbox()).toMatchObject([{ user_id: owner, record_id: course.courseVersionId }])
  })
})

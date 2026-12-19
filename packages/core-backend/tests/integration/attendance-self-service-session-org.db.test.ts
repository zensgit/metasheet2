import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildOnlinePunchRequestV1 } from '../../src/attendance/online-punch-request'
import { createOnlinePunchDbFixture } from '../utils/attendance-online-punch-db'

const requireCjs = createRequire(import.meta.url)
const sessionOrg = requireCjs('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs') as {
  ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE: boolean
}
type ShadowRecorder = {
  runId: string
  whenIdleForTesting(): Promise<void>
  flush(): Promise<{ ok: boolean }>
  stop(options: { flush: boolean }): Promise<void>
}
const shadow = requireCjs('../../../../plugins/plugin-attendance/lib/attendance-session-org-shadow.cjs') as {
  getActiveSessionOrgShadowRecordersForTestingV1(): ShadowRecorder[]
}

const fixture = createOnlinePunchDbFixture()
const { pool, orgId } = fixture
const otherOrg = randomUUID()
const otherShift = randomUUID()
const otherOrgRule = randomUUID()
const replayDefaultRule = randomUUID()
const shift = randomUUID()
const scheduleGroup = randomUUID()
let scheduler: Awaited<ReturnType<typeof fixture.user>>
let shadowRecorder: ShadowRecorder | undefined

async function employee() {
  const member = await fixture.user(false)
  await pool.query(
    "INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'attendance:write')",
    [member.userId],
  )
  return member
}

async function secondMembership(userId: string) {
  await pool.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, otherOrg])
}

async function expectRequestStamp(userId: string, requestId: string, requestType: string, stampOrg = orgId) {
  const joined = await pool.query(
    `SELECT r.id, r.org_id AS request_org, a.org_id AS approval_org, r.request_type
     FROM attendance_requests r JOIN approval_instances a ON a.id = r.approval_instance_id
     WHERE r.user_id = $1`,
    [userId],
  )
  expect(joined.rows).toEqual([{ id: requestId, request_org: stampOrg, approval_org: stampOrg, request_type: requestType }])
}

async function expectNoRequestStamp(userId: string) {
  expect((await pool.query('SELECT id FROM attendance_requests WHERE user_id = $1', [userId])).rows).toEqual([])
  expect((await pool.query("SELECT id FROM approval_instances WHERE requester_snapshot->>'id' = $1", [userId])).rows).toEqual([])
}

async function expectPunchOrg(userId: string, punchOrg: string = orgId) {
  const events = await pool.query('SELECT org_id FROM attendance_events WHERE user_id = $1', [userId])
  const records = await pool.query('SELECT org_id FROM attendance_records WHERE user_id = $1', [userId])
  expect(events.rows).toEqual([{ org_id: punchOrg }])
  expect(records.rows).toEqual([{ org_id: punchOrg }])
}

function dispatch(userId: string, token = scheduler.token, operationId?: string) {
  const nextDay = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
  return fixture.request('/api/attendance/schedule-dispatch-requests', token, {
    ...(operationId ? { operationId } : {}),
    userId, targetShiftId: shift, targetScheduleGroupId: scheduleGroup, startDate: nextDay, endDate: nextDay,
  })
}

async function activateAttendance(enforce: boolean, shadowMode: 'off' | 'shadow') {
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', String(enforce))
  vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', shadowMode)
  const result = await fixture.request('/api/admin/plugins/plugin-attendance/enable', scheduler.token)
  expect(result.status).toBe(200)
  expect(result.body.runtime?.status).toBe('active')
}

function workDay(offset: number) {
  return new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10)
}

async function settleShadow(recorder: ShadowRecorder) {
  await recorder.whenIdleForTesting()
  expect(await recorder.flush()).toEqual({ ok: true })
  // If a scheduled beat had already frozen a batch, the first call shares it.
  expect(await recorder.flush()).toEqual({ ok: true })
}

type CounterRow = { outcome: string; categories: Record<string, string>; category_key: string; count: number }
async function creationCounters(family: string) {
  const result = await pool.query<CounterRow>(
    `SELECT outcome, categories, categories::text AS category_key, SUM(count)::int AS count
       FROM attendance_session_org_shadow_counters
      WHERE route_family = $1
      GROUP BY outcome, categories
      ORDER BY outcome, categories::text`,
    [family],
  )
  return result.rows
}

type CreationObservation = {
  selector: 'absent' | 'mismatch'
  legacy: 'na' | 'equal' | 'different'
  proposed: 'pass' | 'not_found' | 'subject_check'
  derivation: 'unreached' | 'different' | 'rejected_unresolved' | 'rejected_selector_not_permitted'
  txn: 'commit' | 'rollback'
  subjectMembership: 'na' | 'member' | 'non_member'
}
async function observeCreation(
  path: string,
  actorId: string,
  send: () => ReturnType<typeof fixture.request>,
  { subjectMembership, ...observation }: CreationObservation,
) {
  const recorder = shadowRecorder
  if (!recorder) throw new Error('Attendance shadow recorder is unavailable')
  const family = `POST ${path}`
  await settleShadow(recorder)
  const before = new Map((await creationCounters(family)).map(row => [`${row.outcome}:${row.category_key}`, row.count]))
  const result = await send()
  await settleShadow(recorder)
  const changes = (await creationCounters(family))
    .map(({ outcome, categories, category_key, count }) => ({
      outcome, categories, count: count - (before.get(`${outcome}:${category_key}`) ?? 0),
    }))
    .filter(row => row.count !== 0)
  const categories = { claim: 'present', row: 'na', ...observation }
  expect(changes, result.body.error?.code).toEqual([
    { outcome: 'attempted', categories: {}, count: 1 },
    { outcome: 'started', categories, count: 1 },
    { outcome: 'written', categories, count: 1 },
  ])
  const samples = await pool.query(
    `SELECT categories, target_source, subject_membership
       FROM attendance_session_org_shadow_samples
      WHERE run_id = $1 AND route_family = $2 AND user_id = $3`,
    [recorder.runId, family, actorId],
  )
  expect(samples.rows).toEqual([{ categories, target_source: 'claim', subject_membership: subjectMembership }])
  return result
}

async function withForcedRequestRetry(
  userId: string,
  create: () => ReturnType<typeof fixture.request>,
) {
  const prefix = `aoi1_retry_${randomUUID().replaceAll('-', '')}`
  const sequence = `${prefix}_seq`
  const fn = `${prefix}_fn`
  const trigger = `${prefix}_trg`
  try {
    await pool.query(`CREATE SEQUENCE ${sequence}`)
    // The request insert is after Lock-11 has stamped the approval in this transaction.
    // The sequence advances even when the trigger aborts the first attempt.
    await pool.query(`
      CREATE FUNCTION ${fn}() RETURNS TRIGGER LANGUAGE plpgsql AS $$
      BEGIN
        IF nextval('${sequence}') = 1 THEN
          RAISE EXCEPTION 'AOI-1 forced create retry' USING ERRCODE = 'serialization_failure';
        END IF;
        RETURN NEW;
      END;
      $$`)
    await pool.query(`
      CREATE TRIGGER ${trigger} BEFORE INSERT ON attendance_requests
      FOR EACH ROW WHEN (NEW.user_id = '${userId}' AND NEW.request_type = 'missed_check_in')
      EXECUTE FUNCTION ${fn}()`)
    const result = await create()
    const attempts = await pool.query<{ n: number }>(`SELECT last_value::int AS n FROM ${sequence}`)
    expect(attempts.rows).toEqual([{ n: 2 }])
    return result
  } finally {
    await pool.query(`DROP TRIGGER IF EXISTS ${trigger} ON attendance_requests`)
    await pool.query(`DROP FUNCTION IF EXISTS ${fn}()`)
    await pool.query(`DROP SEQUENCE IF EXISTS ${sequence}`)
  }
}

async function seedSwapAssignments(requesterId: string, counterpartyId: string) {
  const requesterAssignmentId = randomUUID()
  const counterpartyAssignmentId = randomUUID()
  const requesterDay = workDay(1)
  const counterpartyDay = workDay(2)
  await pool.query(
    `INSERT INTO attendance_shift_assignments
       (id, org_id, user_id, shift_id, start_date, end_date, slot_index, is_active, publish_status, assignment_kind)
     VALUES ($1, $2, $3, $4, $5::date, $5::date, 0, true, 'published', 'regular'),
            ($6, $2, $7, $4, $8::date, $8::date, 0, true, 'published', 'regular')`,
    [requesterAssignmentId, otherOrg, requesterId, otherShift, requesterDay, counterpartyAssignmentId, counterpartyId, counterpartyDay],
  )
  return { requesterAssignmentId, counterpartyAssignmentId }
}

describe('AOI-1 self-service session org (real HTTP and PostgreSQL)', () => {
  beforeAll(async () => {
    expect(sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE).toBe(false)
    sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
    vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', 'off')
    // The helper uses ATTENDANCE_TEST_DATABASE_URL for its pool. Point the server at the same DB.
    vi.stubEnv('DATABASE_URL', process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL)
    scheduler = await fixture.start()
    await pool.query(
      "INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING",
      [scheduler.userId],
    )
    await pool.query(
      `INSERT INTO attendance_schedule_groups (id, org_id, name, code, source, is_active)
       VALUES ($1, $2, 'dispatch group', 'dispatch', 'manual', true)`, [scheduleGroup, orgId],
    )
    await pool.query(
      `INSERT INTO attendance_shifts (id, org_id, name, work_start_time, work_end_time)
       VALUES ($1, $2, 'dispatch shift', '09:00', '18:00')`, [shift, orgId],
    )
    for (const requestType of ['outdoor_punch', 'schedule_dispatch']) {
      const flow = await fixture.request('/api/attendance/approval-flows', scheduler.token, {
        orgId, requestType, name: requestType, isActive: true, steps: [],
      })
      expect(flow.status, flow.body.error?.code).toBe(201)
    }
    await fixture.configure(scheduler.token, {
      geoFence: null,
      ipAllowlist: [],
      punchPolicy: {
        unscheduled: { mode: 'allow' },
        outdoor: { requireApproval: true, requireNote: false, requirePhoto: false, approvalFlowId: '' },
      },
    })
  }, 180_000)

  afterAll(async () => {
    try {
      if (shadowRecorder) {
        await shadowRecorder.whenIdleForTesting()
        await shadowRecorder.stop({ flush: true })
        await pool.query('DELETE FROM attendance_session_org_shadow_samples WHERE run_id = $1', [shadowRecorder.runId])
        await pool.query('DELETE FROM attendance_session_org_shadow_runs WHERE run_id = $1', [shadowRecorder.runId])
      }
      // Each org and identity belongs to this file. Delete dependent business rows before the
      // fixture releases the org's configuration. The operation registry retains its audit receipt.
      const deleted = await pool.query<{ approval_instance_id: string }>(
        'DELETE FROM attendance_requests WHERE org_id = ANY($1::text[]) RETURNING approval_instance_id', [[orgId, otherOrg]],
      )
      const approvalIds = deleted.rows.map(row => row.approval_instance_id)
      await pool.query('DELETE FROM approval_instances WHERE id = ANY($1::text[])', [approvalIds])
      await pool.query('DELETE FROM attendance_schedule_groups WHERE id = $1', [scheduleGroup])
      await pool.query('DELETE FROM attendance_shift_assignments WHERE org_id = $1 AND shift_id = $2', [otherOrg, otherShift])
      await pool.query('DELETE FROM attendance_shifts WHERE id = ANY($1::uuid[])', [[shift, otherShift]])
      await pool.query('DELETE FROM attendance_rules WHERE id = ANY($1::uuid[])', [[otherOrgRule, replayDefaultRule]])
    } finally {
      try {
        await fixture.stop()
      } finally {
        sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false
        vi.unstubAllEnvs()
      }
    }
  }, 60_000)

  it('punch with a claim and no selector writes the event and record in the session org', async () => {
    const member = await employee()
    const result = await fixture.request('/api/attendance/punch', member.token, { eventType: 'check_in' })
    expect(result.status, result.body.error?.code).toBe(200)
    await expectPunchOrg(member.userId)
  })

  it('punch without a claim refuses a sole member before any attendance write', async () => {
    const member = await employee()
    const minted = await fixture.request(`/api/auth/dev-token?userId=${member.userId}&roles=viewer&perms=attendance:write`, undefined, undefined, 'GET')
    expect(minted.status).toBe(200)
    expect(minted.body.payload).not.toHaveProperty('tenantId')
    const result = await fixture.request('/api/attendance/punch', minted.body.token, { eventType: 'check_in' })
    expect(result.status).toBe(403)
    expect(result.body).toEqual({ ok: false, error: {
      code: 'SESSION_ORG_REQUIRED', message: 'An authenticated session organization is required',
    } })
    expect(await fixture.counts(member.userId)).toEqual({ events: 0, records: 0, requests: 0, operations: 0 })
  })

  it('online punch operationId persists and replays one receipt in the session org', async () => {
    const member = await employee()
    await secondMembership(member.userId)
    const input = { eventType: 'check_in', operationId: randomUUID() }
    const first = await fixture.request('/api/attendance/punch', member.token, input)
    expect(first.status, first.body.error?.code).toBe(200)
    const replay = await fixture.request('/api/attendance/punch', member.token, input)
    expect(replay.status).toBe(200)
    expect(replay.body).toEqual(first.body)
    await expectPunchOrg(member.userId)
    const expected = buildOnlinePunchRequestV1({
      orgId, userId: member.userId, tokenSubjectUserId: member.userId, operationId: input.operationId,
      client: {
        eventType: 'check_in', timezone: null, source: null, location: null, meta: null,
        photoFileId: null, requestNamedOrgId: orgId,
      },
    })
    const persisted = await pool.query(
      `SELECT org_id, entrypoint, state, command_fingerprint, response_snapshot FROM attendance_result_operations
       WHERE operation_id = $1`, [expected.operationId],
    )
    expect(persisted.rows).toEqual([{
      org_id: orgId, entrypoint: 'live_punch', state: 'completed', command_fingerprint: expected.fingerprint,
      response_snapshot: { version: 'attendance-online-punch-v1', status: 200, body: first.body },
    }])
  })

  it.each([true, false])('field punch by an unnamed multi-org member stamps the approval in the session org (operationId %s)', async (withOperationId) => {
    const member = await employee()
    await secondMembership(member.userId)
    const result = await fixture.request('/api/attendance/punch', member.token, {
      eventType: 'check_in', meta: { outdoor: true }, ...(withOperationId ? { operationId: randomUUID() } : {}),
    })
    expect(result.status, result.body.error?.code).toBe(202)
    expect(result.body.data.pendingApproval).toBe(true)
    await expectRequestStamp(member.userId, result.body.data.request.id, 'outdoor_punch')
  })

  it('an unnamed e-class request stamps the request and approval in the session org', async () => {
    const member = await employee()
    await secondMembership(member.userId)
    const workDate = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10)
    const result = await fixture.request('/api/attendance/requests', member.token, {
      workDate, requestType: 'missed_check_in', requestedInAt: `${workDate}T09:00:00.000Z`,
    })
    expect(result.status, result.body.error?.code).toBe(201)
    await expectRequestStamp(member.userId, result.body.data.request.id, 'missed_check_in')
  })

  it('rules/me refuses even a matching selector with its existing 400', async () => {
    const member = await employee()
    const result = await fixture.request(`/api/attendance/rules/me?orgId=${orgId}`, member.token, undefined, 'GET')
    expect(result.status).toBe(400)
    expect(result.body).toEqual({ ok: false, error: {
      code: 'ATTENDANCE_RULES_ME_SUBJECT_OVERRIDE', message: 'rules/me does not accept userId, orgId, or groupId overrides',
    } })
  })

  it('dispatch for an assignee belonging only to another org is refused without an operation ID and writes nothing', async () => {
    const target = await fixture.user(false)
    await pool.query('UPDATE user_orgs SET org_id = $1 WHERE user_id = $2 AND org_id = $3', [otherOrg, target.userId, orgId])
    // #7134: filing for another employee without an operation ID is refused before Lock-11. An
    // operation ID does not help this assignee: the write layer then requires the subject to be a
    // member of the session org.
    const result = await dispatch(target.userId)
    expect(result.status).toBe(422)
    expect(result.body.error.code).toBe('W4C0_OPERATION_ID_REQUIRED')
    expect((await pool.query('SELECT id FROM attendance_requests WHERE user_id = $1', [target.userId])).rows).toEqual([])
    expect((await pool.query('SELECT request_id FROM attendance_schedule_dispatch_requests WHERE user_id = $1', [target.userId])).rows).toEqual([])
    expect((await pool.query("SELECT id FROM approval_instances WHERE requester_snapshot->>'id' = $1", [target.userId])).rows).toEqual([])
  })

  it('dispatch with an operation ID for an unnamed multi-org assignee writes the detail, request and approval in the session org', async () => {
    const target = await fixture.user(false)
    await secondMembership(target.userId)
    // #7134: filing for another employee needs an operation ID.
    const result = await dispatch(target.userId, scheduler.token, randomUUID())
    expect(result.status, result.body.error?.code).toBe(201)
    const requestId = result.body.data.request.id
    await expectRequestStamp(target.userId, requestId, 'schedule_dispatch')
    const rows = await pool.query(
      'SELECT request_id, org_id FROM attendance_schedule_dispatch_requests WHERE user_id = $1', [target.userId],
    )
    expect(rows.rows).toEqual([{ request_id: requestId, org_id: orgId }])
  })

  it('an unnamed online punch replay across enforcement activation conflicts in the same org', async () => {
    // An unnamed legacy punch resolves to default. Claim default as well to keep
    // the operation registry scope constant across the two requests.
    const member = await employee()
    await pool.query("INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, 'default', true)", [member.userId])
    const minted = await fixture.request(
      `/api/auth/dev-token?userId=${member.userId}&roles=viewer&perms=attendance:write&tenantId=default`,
      undefined, undefined, 'GET',
    )
    expect(minted.status).toBe(200)
    expect(minted.body.payload.tenantId).toBe('default')
    await pool.query(
      `INSERT INTO attendance_rules
         (id, org_id, name, timezone, timezone_version, work_start_time, work_end_time, working_days, is_default)
       SELECT $1, 'default', 'switch replay fixture', 'UTC', 1, '09:00', '18:00', '[0,1,2,3,4,5,6]'::jsonb, true
       WHERE NOT EXISTS (SELECT 1 FROM attendance_rules WHERE org_id = 'default' AND is_default = true)`,
      [replayDefaultRule],
    )
    const input = { eventType: 'check_in', operationId: randomUUID() }
    await activateAttendance(false, 'off')
    try {
      const first = await fixture.request('/api/attendance/punch', minted.body.token, input)
      expect(first.status, first.body.error?.code).toBe(200)
      await expectPunchOrg(member.userId, 'default')
    } finally {
      await activateAttendance(true, 'off')
    }
    const replay = await fixture.request('/api/attendance/punch', minted.body.token, input)
    expect(replay.status).toBe(409)
    expect(replay.body.error.code).toBe('ATTENDANCE_OPERATION_CONFLICT')
    await expectPunchOrg(member.userId, 'default')
  })

  describe('legacy creation observations persisted by the shadow recorder', () => {
    beforeAll(async () => {
      await pool.query(
        `INSERT INTO attendance_rules
           (id, org_id, name, timezone, timezone_version, work_start_time, work_end_time, working_days, is_default)
         VALUES ($1, $2, 'request shadow fixture', 'UTC', 1, '09:00', '18:00', '[0,1,2,3,4,5,6]'::jsonb, true)`,
        [otherOrgRule, otherOrg],
      )
      await pool.query(
        `INSERT INTO attendance_shifts (id, org_id, name, work_start_time, work_end_time)
         VALUES ($1, $2, 'swap shadow fixture', '09:00', '18:00')`,
        [otherShift, otherOrg],
      )
      await activateAttendance(false, 'shadow')
      const active = shadow.getActiveSessionOrgShadowRecordersForTestingV1()
      shadowRecorder = active[0]
      expect(active).toHaveLength(1)
    }, 30_000)

    it.each(['commit', 'rollback', 'retry'] as const)('generic request observes exactly one Lock-11 result on %s', async scenario => {
      const member = await employee()
      const rollback = scenario === 'rollback'
      if (!rollback) await secondMembership(member.userId)
      const workDate = workDay(-1)
      const path = '/api/attendance/requests'
      const create = () => fixture.request(path, member.token, {
        orgId: otherOrg, workDate, requestType: 'missed_check_in', requestedInAt: `${workDate}T09:00:00.000Z`,
      })
      const result = await observeCreation(
        path, member.userId,
        scenario === 'retry' ? () => withForcedRequestRetry(member.userId, create) : create,
        {
          selector: 'mismatch', legacy: 'na', proposed: 'not_found', subjectMembership: 'member',
          derivation: rollback ? 'rejected_selector_not_permitted' : 'different',
          txn: rollback ? 'rollback' : 'commit',
        },
      )
      if (rollback) {
        expect(result.status).toBe(422)
        expect(result.body.error.code).toBe('APPROVAL_ORG_SELECTOR_NOT_PERMITTED')
        await expectNoRequestStamp(member.userId)
      } else {
        expect(result.status, result.body.error?.code).toBe(201)
        await expectRequestStamp(member.userId, result.body.data.request.id, 'missed_check_in', otherOrg)
      }
    })

    // #7134 refuses a dispatch or a shift swap filed for another employee without an operation ID,
    // in every write posture, before the Lock-11 derivation. The recorder sees an unreached
    // derivation in a rolled-back transaction and samples no subject membership. The two shapes per
    // route are the memberships that used to reach a stamp or a Lock-11 refusal here.
    it.each([
      { shape: 'a sole other-org membership', secondOtherOrg: false },
      { shape: 'two other-org memberships', secondOtherOrg: true },
    ] as const)('schedule dispatch for another employee without an operation ID records the refusal before Lock-11 ($shape)', async ({ secondOtherOrg }) => {
      const actor = await fixture.user()
      const target = await fixture.user(false)
      await pool.query('UPDATE user_orgs SET org_id = $1 WHERE user_id = $2 AND org_id = $3', [otherOrg, target.userId, orgId])
      if (secondOtherOrg) {
        await pool.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [target.userId, randomUUID()])
      }
      const path = '/api/attendance/schedule-dispatch-requests'
      const result = await observeCreation(path, actor.userId, () => dispatch(target.userId, actor.token), {
        selector: 'absent', legacy: 'equal', proposed: 'pass', derivation: 'unreached', txn: 'rollback', subjectMembership: 'na',
      })
      expect(result.status).toBe(422)
      expect(result.body.error.code).toBe('W4C0_OPERATION_ID_REQUIRED')
      await expectNoRequestStamp(target.userId)
      const details = await pool.query(
        'SELECT request_id, org_id FROM attendance_schedule_dispatch_requests WHERE user_id = $1', [target.userId],
      )
      expect(details.rows).toEqual([])
    })

    it.each([
      { shape: 'requester only in the selected org', moveRequester: true },
      { shape: 'requester only in the session org', moveRequester: false },
    ] as const)('shift swap for another employee without an operation ID records the refusal before Lock-11 ($shape)', async ({ moveRequester }) => {
      const actor = await fixture.user()
      const requester = await fixture.user(false)
      const counterparty = await fixture.user(false)
      // The route finds the published assignments in the selected org.
      await secondMembership(counterparty.userId)
      if (moveRequester) {
        await pool.query('UPDATE user_orgs SET org_id = $1 WHERE user_id = $2 AND org_id = $3', [otherOrg, requester.userId, orgId])
      }
      const assignments = await seedSwapAssignments(requester.userId, counterparty.userId)
      const path = '/api/attendance/shift-swap-requests'
      const result = await observeCreation(path, actor.userId,
        () => fixture.request(`${path}?orgId=${otherOrg}`, actor.token, assignments),
        { selector: 'mismatch', legacy: 'different', proposed: 'not_found', derivation: 'unreached', txn: 'rollback', subjectMembership: 'na' },
      )
      expect(result.status).toBe(422)
      expect(result.body.error.code).toBe('W4C0_OPERATION_ID_REQUIRED')
      await expectNoRequestStamp(requester.userId)
      const details = await pool.query(
        'SELECT request_id, org_id FROM attendance_shift_swap_requests WHERE requester_user_id = $1', [requester.userId],
      )
      expect(details.rows).toEqual([])
    })
  })
})

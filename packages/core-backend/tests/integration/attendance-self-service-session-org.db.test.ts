import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { buildOnlinePunchRequestV1 } from '../../src/attendance/online-punch-request'
import { createOnlinePunchDbFixture } from '../utils/attendance-online-punch-db'

const requireCjs = createRequire(import.meta.url)
const sessionOrg = requireCjs('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs') as {
  ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE: boolean
}

const fixture = createOnlinePunchDbFixture()
const { pool, orgId } = fixture
const otherOrg = randomUUID()
const shift = randomUUID()
const scheduleGroup = randomUUID()
let scheduler: Awaited<ReturnType<typeof fixture.user>>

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

async function expectRequestStamp(userId: string, requestId: string, requestType: string) {
  const joined = await pool.query(
    `SELECT r.id, r.org_id AS request_org, a.org_id AS approval_org, r.request_type
     FROM attendance_requests r JOIN approval_instances a ON a.id = r.approval_instance_id
     WHERE r.user_id = $1`,
    [userId],
  )
  expect(joined.rows).toEqual([{ id: requestId, request_org: orgId, approval_org: orgId, request_type: requestType }])
}

async function expectPunchOrg(userId: string) {
  const events = await pool.query('SELECT org_id FROM attendance_events WHERE user_id = $1', [userId])
  const records = await pool.query('SELECT org_id FROM attendance_records WHERE user_id = $1', [userId])
  expect(events.rows).toEqual([{ org_id: orgId }])
  expect(records.rows).toEqual([{ org_id: orgId }])
}

function dispatch(userId: string) {
  const nextDay = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
  return fixture.request('/api/attendance/schedule-dispatch-requests', scheduler.token, {
    userId, targetShiftId: shift, targetScheduleGroupId: scheduleGroup, startDate: nextDay, endDate: nextDay,
  })
}

describe('AOI-1 self-service session org with enforcement on (real HTTP and PostgreSQL)', () => {
  beforeAll(async () => {
    expect(sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE).toBe(false)
    sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
    vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', 'off')
    // The helper uses ATTENDANCE_TEST_DATABASE_URL for its pool. Point the server at the same DB.
    vi.stubEnv('DATABASE_URL', process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL)
    scheduler = await fixture.start()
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
      // Each org and identity belongs to this file. Delete dependent business rows before the
      // fixture releases the org's configuration. The operation registry retains its audit receipt.
      const deleted = await pool.query<{ approval_instance_id: string }>(
        'DELETE FROM attendance_requests WHERE org_id = $1 RETURNING approval_instance_id', [orgId],
      )
      const approvalIds = deleted.rows.map(row => row.approval_instance_id)
      await pool.query('DELETE FROM approval_instances WHERE id = ANY($1::text[])', [approvalIds])
      await pool.query('DELETE FROM attendance_schedule_groups WHERE id = $1', [scheduleGroup])
      await pool.query('DELETE FROM attendance_shifts WHERE id = $1', [shift])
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

  it('dispatch for an assignee belonging only to another org rolls back with the Lock-11 selector code', async () => {
    const target = await fixture.user(false)
    await pool.query('UPDATE user_orgs SET org_id = $1 WHERE user_id = $2 AND org_id = $3', [otherOrg, target.userId, orgId])
    const result = await dispatch(target.userId)
    expect(result.status).toBe(422)
    expect(result.body.error.code).toBe('APPROVAL_ORG_SELECTOR_NOT_PERMITTED')
    expect((await pool.query('SELECT id FROM attendance_requests WHERE user_id = $1', [target.userId])).rows).toEqual([])
    expect((await pool.query('SELECT request_id FROM attendance_schedule_dispatch_requests WHERE user_id = $1', [target.userId])).rows).toEqual([])
    expect((await pool.query("SELECT id FROM approval_instances WHERE requester_snapshot->>'id' = $1", [target.userId])).rows).toEqual([])
  })

  it('dispatch for an unnamed multi-org assignee writes the detail, request and approval in the session org', async () => {
    const target = await fixture.user(false)
    await secondMembership(target.userId)
    const result = await dispatch(target.userId)
    expect(result.status, result.body.error?.code).toBe(201)
    const requestId = result.body.data.request.id
    await expectRequestStamp(target.userId, requestId, 'schedule_dispatch')
    const rows = await pool.query(
      'SELECT request_id, org_id FROM attendance_schedule_dispatch_requests WHERE user_id = $1', [target.userId],
    )
    expect(rows.rows).toEqual([{ request_id: requestId, org_id: orgId }])
  })
})

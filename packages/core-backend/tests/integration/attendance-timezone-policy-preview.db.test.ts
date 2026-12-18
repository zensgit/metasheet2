import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { createOnlinePunchDbFixture, punchClock } from '../utils/attendance-online-punch-db'

if (!process.env.ATTENDANCE_TEST_DATABASE_URL) throw new Error('ATTENDANCE_TIMEZONE_POLICY_PREVIEW_REAL_DATABASE_REQUIRED')
const live = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
const quiet = '2026-01-06T20:00:00.000Z'
type Actor = Awaited<ReturnType<typeof live.user>>
let admin: Actor
let employee: Actor
let excluded: Actor

// Share one server because stopping it closes the process-wide database pools.
beforeAll(async () => {
  punchClock.setOnlinePunchInstantForTests(quiet)
  admin = await live.start()
  employee = await live.user(false)
  excluded = await live.user(false)
  await live.pool.query('UPDATE user_orgs SET org_id=$1 WHERE user_id=$2 AND org_id=$3', [randomUUID(), excluded.userId, live.orgId])
}, 180_000)
afterAll(async () => {
  // The integration setup's file-level teardown can clear NODE_ENV before this hook.
  const previousNodeEnv = process.env.NODE_ENV
  process.env.NODE_ENV = 'test'
  try {
    await live.stop()
  } finally {
    if (previousNodeEnv === undefined) delete process.env.NODE_ENV
    else process.env.NODE_ENV = previousNodeEnv
  }
}, 60_000)

async function snapshot() {
  const rows: Record<string, unknown[]> = {}
  for (const table of ['attendance_rules', 'attendance_timezone_context_companions', 'attendance_business_trip_arrangements',
    'attendance_timezone_policies', 'attendance_timezone_policy_audit',
    'attendance_employee_timezone_overrides', 'attendance_events', 'attendance_records',
    'attendance_requests', 'attendance_result_operations']) {
    rows[table] = (await live.pool.query('SELECT t.* FROM ' + table + ' t WHERE org_id=$1 ORDER BY to_jsonb(t)::text', [live.orgId])).rows
  }
  return rows
}

describe('timezone enable impact preview actual HTTP and PostgreSQL', () => {
  const route = '/api/attendance/timezone-policy/preview'
  const post = (body: Record<string, unknown>, token?: string) => live.request(route, token, body)
  const shape = (response: Awaited<ReturnType<typeof post>>) => ({ status: response.status, body: response.body })
  const failure = (status: number, code: string) => ({ status, body: { ok: false, error: { code } } })
  it('returns real active-member counts, current revision and zero configuration/business writes', async () => {
    const before = await snapshot()
    const response = await post({ enabled: true, expectedVersion: 0 }, admin.token)
    expect(shape(response)).toEqual({ status: 200, body: { ok: true, data: {
      currentVersion: 0, proposedEnabled: true, evaluatedUsers: 2, affectedUsers: 2, conflictingUsers: 0,
      conflictCounts: { startedContext: 0, tripContext: 0, invalidTargetContext: 0 },
    } } })
    expect(response.raw).not.toContain(employee.userId)
    expect(response.raw).not.toContain(excluded.userId)
    expect(await snapshot()).toEqual(before)
  })
  it('counts currently started default shifts even when neither employee has punched', async () => {
    punchClock.setOnlinePunchInstantForTests('2026-01-07T10:00:00.000Z')
    try {
      const before = await snapshot()
      expect(shape(await post({ enabled: true, expectedVersion: 0 }, admin.token))).toEqual({
        status: 200, body: { ok: true, data: {
          currentVersion: 0, proposedEnabled: true, evaluatedUsers: 2, affectedUsers: 2, conflictingUsers: 2,
          conflictCounts: { startedContext: 2, tripContext: 0, invalidTargetContext: 0 },
        } },
      })
      expect(await snapshot()).toEqual(before)
    } finally { punchClock.setOnlinePunchInstantForTests('2026-01-06T20:00:00.000Z') }
  })
  it('refuses an anonymous preview at the JWT gate', async () => {
    expect(shape(await post({ enabled: true, expectedVersion: 0 }))).toEqual({
      status: 401, body: { ok: false, error: { code: 'UNAUTHORIZED', message: 'Missing Bearer token' } },
    })
  })
  it('refuses a reader preview without writing or exposing partial counts', async () => {
    const before = await snapshot()
    expect(shape(await post({ enabled: true, expectedVersion: 0 }, employee.token))).toEqual({
      status: 403, body: { ok: false, error: { code: 'FORBIDDEN', message: 'Insufficient permissions' } },
    })
    expect(await snapshot()).toEqual(before)
  })
  it.each([{ enabled: 'true', expectedVersion: 0 }, { enabled: true, expectedVersion: 0, policyProjection: {} }])(
    'rejects malformed client projection without source changes', async body => {
      const before = await snapshot()
      expect(shape(await post(body, admin.token))).toEqual(failure(400, 'ATTENDANCE_TIMEZONE_INVALID_INPUT'))
      expect(await snapshot()).toEqual(before)
    },
  )
  it('fails explicitly without counts when the default source is absent', async () => {
    await live.pool.query('UPDATE attendance_rules SET is_default=false WHERE org_id=$1', [live.orgId])
    try {
      const before = await snapshot()
      expect(shape(await post({ enabled: true, expectedVersion: 0 }, admin.token))).toEqual(failure(422, 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED'))
      expect(await snapshot()).toEqual(before)
    } finally { await live.pool.query('UPDATE attendance_rules SET is_default=true WHERE org_id=$1', [live.orgId]) }
  })
  it('rejects a stale expected policy version after an actual configuration change', async () => {
    const saved = await live.request('/api/attendance/timezone-policy', admin.token, { enabled: true, expectedVersion: 0 }, 'PUT')
    expect(shape(saved)).toEqual({ status: 200, body: { ok: true, data: { enabled: true, version: 1 } } })
    const before = await snapshot()
    expect(shape(await post({ enabled: false, expectedVersion: 0 }, admin.token))).toEqual(failure(409, 'ATTENDANCE_TIMEZONE_CONFIG_CHANGED'))
    expect(await snapshot()).toEqual(before)
  })
})

describe('default rule preview agrees with the real PUT at the same server instant', () => {
  const tripClock = createRequire(import.meta.url)('../../../../plugins/plugin-attendance/lib/attendance-business-trip.cjs')
  const rulePath = '/api/attendance/rules/default'
  const previewPath = '/api/attendance/timezone-policy/default-rule-preview'
  const policyPath = '/api/attendance/timezone-policy'
  const activeMembers = 2 // The admin and employee are in this org. The third user was moved.
  const put = (body: Record<string, unknown>) => live.request(rulePath, admin.token, body, 'PUT')
  const getRule = () => live.request(rulePath, admin.token, undefined, 'GET')

  async function restoreDefaultRule() {
    punchClock.setOnlinePunchInstantForTests(quiet)
    // Recovery requires an explicit timezone. Other fields use the PUT defaults.
    const restored = await put({ timezone: 'UTC' })
    expect(restored.status, restored.body.error?.code).toBe(200)
  }
  type Policy = { enabled: boolean, version: number }
  async function readPolicy(): Promise<Policy> {
    const response = await live.request(policyPath, admin.token, undefined, 'GET')
    expect(response.status, response.body.error?.code).toBe(200)
    return response.body.data
  }
  async function setPolicy(enabled: boolean, expectedVersion: number): Promise<Policy> {
    const response = await live.request(policyPath, admin.token, { enabled, expectedVersion }, 'PUT')
    expect(response).toMatchObject({ status: 200, body: { ok: true, data: { enabled, version: expectedVersion + 1 } } })
    return response.body.data
  }
  async function withPolicy(enabled: boolean, run: (policy: Policy) => Promise<void>) {
    punchClock.setOnlinePunchInstantForTests(quiet)
    const before = await readPolicy()
    const changed = before.enabled !== enabled
    const policy = changed ? await setPolicy(enabled, before.version) : before
    try {
      await run(policy)
    } finally {
      punchClock.setOnlinePunchInstantForTests(quiet)
      if (changed) await setPolicy(before.enabled, (await readPolicy()).version)
    }
  }
  async function preview(body: Record<string, unknown>) {
    const before = await snapshot()
    const response = await live.request(previewPath, admin.token, body)
    expect(await snapshot()).toEqual(before)
    return response
  }
  async function expectSave(body: Record<string, unknown>, code?: string, refusalStatus = 409) {
    const saved = await put(body)
    try {
      if (code) expect(saved).toMatchObject({ status: refusalStatus, body: { ok: false, error: { code } } })
      else expect(saved).toMatchObject({ status: 200, body: { ok: true, data: { ...body, isDefault: true } } })
    } finally {
      if (saved.status === 200) await restoreDefaultRule()
    }
  }
  async function compare(body: Record<string, unknown>, counts: { startedContext: number, tripContext: number, invalidTargetContext: number },
    code?: string) {
    const response = await preview(body)
    expect(response.status, response.body.error?.code).toBe(200)
    expect(response.body).toEqual({ ok: true, data: { evaluatedUsers: activeMembers,
      conflictingUsers: counts.startedContext + counts.tripContext + counts.invalidTargetContext, conflictCounts: counts } })
    await expectSave(body, code)
  }
  const noConflicts = { startedContext: 0, tripContext: 0, invalidTargetContext: 0 }
  async function withInactiveEmployee(run: () => Promise<void>) {
    const values = [live.orgId, employee.userId]
    const deactivated = await live.pool.query(
      'UPDATE user_orgs SET is_active=false WHERE org_id=$1 AND user_id=$2 AND is_active=true', values,
    )
    try {
      expect(deactivated.rowCount).toBe(1)
      await run()
    } finally {
      if (deactivated.rowCount === 1) {
        await live.pool.query('UPDATE user_orgs SET is_active=true WHERE org_id=$1 AND user_id=$2', values)
      }
    }
  }
  beforeAll(async () => {
    // The shared fixture seeded seven working days for the policy-preview cases.
    await restoreDefaultRule()
  })

  it('counts a window started only in Shanghai and keeps both same-process reads on the old UTC rule', async () => {
    punchClock.setOnlinePunchInstantForTests('2026-01-07T02:00:00.000Z') // Wednesday 10:00 in Shanghai
    const old = await getRule()
    expect(old).toMatchObject({ status: 200, body: { data: { timezone: 'UTC', id: expect.any(String) } } })
    const body = { timezone: 'Asia/Shanghai' }
    const response = await preview(body)
    expect(response.status, response.body.error?.code).toBe(200)
    expect(response.body.data.evaluatedUsers).toBe(activeMembers)
    expect(response.body.data.conflictingUsers).toBe(activeMembers)
    expect(response.body.data.conflictCounts).toEqual({ ...noConflicts, startedContext: activeMembers })
    expect((await getRule()).body).toEqual(old.body)
    const context = await live.request('/api/attendance/timezone-context/me?workDate=2026-01-07', employee.token, undefined, 'GET')
    expect(context).toMatchObject({ status: 200, body: { ok: true, data: { timezone: 'UTC',
      rule: { id: old.body.data.id, timezone: 'UTC' }, provenance: { referenceId: old.body.data.id, timezone: 'UTC' } } } })
    await expectSave(body, 'ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT')
  })
  it('counts a grace-only edit during a default shift before anyone punches', async () => {
    punchClock.setOnlinePunchInstantForTests('2026-01-07T10:00:00.000Z')
    await compare({ lateGraceMinutes: 8 }, { ...noConflicts, startedContext: activeMembers }, 'ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT')
  })
  it('counts zero and allows the real save outside both windows', async () => {
    punchClock.setOnlinePunchInstantForTests(quiet)
    await compare({ lateGraceMinutes: 7 }, noConflicts)
  })
  it('ignores a foreign body orgId and evaluates the authenticated members', async () => {
    punchClock.setOnlinePunchInstantForTests('2026-01-07T10:00:00.000Z')
    expect(await preview({ orgId: randomUUID() })).toMatchObject({ status: 200, body: { data: { evaluatedUsers: activeMembers,
      conflictingUsers: activeMembers, conflictCounts: { ...noConflicts, startedContext: activeMembers } } } })
  })
  it('returns unavailable for the separate missing-default recovery path', async () => {
    // The real PUT can recover a missing rule only while policy is OFF.
    await withPolicy(false, async () => {
      await live.pool.query('UPDATE attendance_rules SET is_default=false WHERE org_id=$1 AND is_default', [live.orgId])
      try {
        expect(await preview({})).toMatchObject({ status: 503, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE' } } })
      } finally { await restoreDefaultRule() }
    })
  })
  it('counts the future employee boundary split by the proposed earlier start with policy ON', async () => {
    await withPolicy(true, async policy => {
      const employeePath = policyPath + '/employees/' + employee.userId
      // 08:00 is before the existing 09:00 start. A 07:00 start spans both source identities.
      const override = await live.request(employeePath, admin.token, {
        timezone: 'UTC', effectiveFrom: '2026-01-09T08:00:00Z', effectiveTo: null, expectedPolicyVersion: policy.version,
      })
      expect(override.status, override.body.error?.code).toBe(201)
      const { referenceId, version } = override.body.data
      try {
        await compare({ workStartTime: '07:00' }, { ...noConflicts, invalidTargetContext: 1 }, 'ATTENDANCE_TIMEZONE_WORK_DATE_CONTEXT_CONFLICT')
      } finally {
        punchClock.setOnlinePunchInstantForTests(quiet)
        const closed = await live.request(employeePath + '/' + referenceId + '/close', admin.token, {
          endAt: '2026-01-09T08:30:00Z', expectedVersion: version,
        })
        expect(closed.status, closed.body.error?.code).toBe(200)
      }
    })
  })
  it('excludes an inactive employee without a trip from the evaluated count', async () => {
    punchClock.setOnlinePunchInstantForTests(quiet)
    await withInactiveEmployee(async () => {
      const response = await preview({ workEndTime: '19:00' })
      expect(response.status, response.body.error?.code).toBe(200)
      expect(response.body).toEqual({ ok: true, data: {
        evaluatedUsers: activeMembers - 1, conflictingUsers: 0, conflictCounts: noConflicts,
      } })
    })
  })
  async function withApprovedEmployeeTrip({ now, workDate }: { now: string, workDate: string }, run: () => Promise<void>) {
    await live.pool.query("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'attendance:write')", [employee.userId])
    let flowId: string | undefined
    try {
      punchClock.setOnlinePunchInstantForTests(now)
      tripClock.setBusinessTripInstantForTests(now)
      const flow = await live.request('/api/attendance/approval-flows', admin.token, {
        orgId: live.orgId, name: 'Default rule preview trip', requestType: 'business_trip', steps: [{ approverUserIds: [admin.userId] }],
      })
      expect(flow.status, flow.body.error?.code).toBe(201)
      flowId = flow.body.data.id
      expect((await live.pool.query(
        'SELECT org_id, request_type, is_active FROM attendance_approval_flows WHERE id=$1', [flowId],
      )).rows).toEqual([{ org_id: live.orgId, request_type: 'business_trip', is_active: true }])
      const made = await live.request('/api/attendance/business-trip-requests', employee.token, {
        destinationTimezone: 'UTC', startAt: workDate + 'T09:00:00Z', endAt: workDate + 'T18:00:00Z',
        approvalFlowId: flowId, operationId: randomUUID(),
      })
      expect(made.status, made.body.error?.code).toBe(201)
      const requestId = made.body.data.request.id
      const cursor = await live.pool.query(`SELECT a.version,a.current_node_key FROM attendance_requests r JOIN approval_instances a
        ON a.id=r.approval_instance_id AND a.org_id=r.org_id WHERE r.org_id=$1 AND r.id=$2`, [live.orgId, requestId])
      expect(cursor.rows).toHaveLength(1)
      const approved = await live.request('/api/attendance/requests/' + requestId + '/approve', admin.token, {
        operationId: randomUUID(), expectedApprovalVersion: Number(cursor.rows[0].version), expectedApprovalNode: String(cursor.rows[0].current_node_key),
      })
      expect(approved).toMatchObject({ status: 200, body: { data: { status: 'approved' } } })
      expect((await live.pool.query(
        'SELECT user_id FROM attendance_business_trip_arrangements WHERE org_id=$1 AND request_id=$2',
        [live.orgId, requestId],
      )).rows).toEqual([{ user_id: employee.userId }])
      await run()
    } finally {
      try {
        tripClock.setBusinessTripInstantForTests(null)
        if (flowId) {
          const path = '/api/attendance/approval-flows/' + flowId + '?orgId=' + live.orgId
          const removed = await live.request(path, admin.token, undefined, 'DELETE')
          expect(removed.status, removed.body.error?.code).toBe(200)
        }
      } finally {
        await live.pool.query("DELETE FROM user_permissions WHERE user_id=$1 AND permission_code='attendance:write'", [employee.userId])
      }
    }
  }
  it('counts only the member whose approved trip end cuts the proposed longer shift', async () => {
    await withPolicy(false, async () => {
      await withApprovedEmployeeTrip({ now: '2026-01-04T20:00:00.000Z', workDate: '2026-01-05' }, async () => {
        await compare({ workEndTime: '19:00' }, { ...noConflicts, tripContext: 1 }, 'ATTENDANCE_TRIP_PARTIAL_SHIFT')
      })
    })
  })
  it('returns unavailable for an inactive employee with an unexpired trip while the PUT refuses', async () => {
    await withPolicy(true, async () => {
      // Use a separate trip date. Both approved arrangements end before the cleanup clock.
      await withApprovedEmployeeTrip({ now: '2026-01-06T00:00:00.000Z', workDate: '2026-01-06' }, async () => {
        await withInactiveEmployee(async () => {
          const body = { workEndTime: '19:00' }
          expect(await preview(body)).toMatchObject({ status: 503, body: { ok: false,
            error: { code: 'ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE' } } })
          // The PUT scans the trip, and the enabled loader requires an active membership.
          const before = await snapshot()
          await expectSave(body, 'ATTENDANCE_TIMEZONE_MEMBER_REQUIRED', 403)
          expect(await snapshot()).toEqual(before)
        })
      })
    })
  })
})

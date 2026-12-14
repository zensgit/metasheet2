import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
import { randomUUID } from 'node:crypto'
import { createOnlinePunchDbFixture, punchClock } from '../utils/attendance-online-punch-db'

if (!process.env.ATTENDANCE_TEST_DATABASE_URL) throw new Error('ATTENDANCE_TIMEZONE_POLICY_PREVIEW_REAL_DATABASE_REQUIRED')
const live = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
async function snapshot(fixture = live) {
  const rows: Record<string, unknown[]> = {}
  for (const table of ['attendance_rules', 'attendance_timezone_context_companions', 'attendance_business_trip_arrangements',
    'attendance_timezone_policies', 'attendance_timezone_policy_audit',
    'attendance_employee_timezone_overrides', 'attendance_events', 'attendance_records',
    'attendance_requests', 'attendance_result_operations']) {
    rows[table] = (await fixture.pool.query('SELECT t.* FROM ' + table + ' t WHERE org_id=$1 ORDER BY to_jsonb(t)::text', [fixture.orgId])).rows
  }
  return rows
}

describe('timezone enable impact preview actual HTTP and PostgreSQL', () => {
  let admin: Awaited<ReturnType<typeof live.user>>
  let employee: Awaited<ReturnType<typeof live.user>>
  let excluded: Awaited<ReturnType<typeof live.user>>
  const route = '/api/attendance/timezone-policy/preview'
  const post = (body: Record<string, unknown>, token?: string) => live.request(route, token, body)
  const shape = (response: Awaited<ReturnType<typeof post>>) => ({ status: response.status, body: response.body })
  const failure = (status: number, code: string) => ({ status, body: { ok: false, error: { code } } })
  beforeAll(async () => {
    punchClock.setOnlinePunchInstantForTests('2026-01-06T20:00:00.000Z')
    admin = await live.start()
    employee = await live.user(false)
    excluded = await live.user(false)
    await live.pool.query('UPDATE user_orgs SET org_id=$1 WHERE user_id=$2 AND org_id=$3', [randomUUID(), excluded.userId, live.orgId])
  }, 180_000)
  afterAll(async () => { await live.stop() }, 60_000)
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
  const rules = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
  const tripClock = createRequire(import.meta.url)('../../../../plugins/plugin-attendance/lib/attendance-business-trip.cjs')
  const rulePath = '/api/attendance/rules/default'
  const previewPath = '/api/attendance/timezone-policy/default-rule-preview'
  const policyPath = '/api/attendance/timezone-policy'
  const quiet = '2026-01-06T20:00:00.000Z'
  let admin: Awaited<ReturnType<typeof rules.user>>
  let member: Awaited<ReturnType<typeof rules.user>>
  const put = (body: Record<string, unknown>) => rules.request(rulePath, admin.token, body, 'PUT')
  async function preview(body: Record<string, unknown>) {
    const before = await snapshot(rules)
    const response = await rules.request(previewPath, admin.token, body)
    expect(await snapshot(rules)).toEqual(before)
    return response
  }
  async function compare(body: Record<string, unknown>, counts: { startedContext: number, tripContext: number, invalidTargetContext: number },
    code?: string) {
    const response = await preview(body)
    expect(response.status, response.body.error?.code).toBe(200)
    expect(response.body).toEqual({ ok: true, data: { evaluatedUsers: 2,
      conflictingUsers: counts.startedContext + counts.tripContext + counts.invalidTargetContext, conflictCounts: counts } })
    const saved = await put(body)
    if (code) expect(saved).toMatchObject({ status: 409, body: { ok: false, error: { code } } })
    else expect(saved).toMatchObject({ status: 200, body: { ok: true, data: { isDefault: true } } })
  }
  const noConflicts = { startedContext: 0, tripContext: 0, invalidTargetContext: 0 }
  beforeAll(async () => {
    punchClock.setOnlinePunchInstantForTests(quiet)
    admin = await rules.start()
    member = await rules.user(false)
    // The shared fixture normally seeds seven working days. Use actual PUT defaults throughout.
    expect((await put({})).status).toBe(200)
  }, 180_000)
  afterAll(async () => { await rules.stop() }, 60_000)

  it('counts a window started only in Shanghai and keeps both same-process reads on the old UTC rule', async () => {
    punchClock.setOnlinePunchInstantForTests('2026-01-07T02:00:00.000Z') // Wednesday 10:00 in Shanghai
    const getRule = () => rules.request(rulePath, admin.token, undefined, 'GET')
    const old = await getRule()
    expect(old).toMatchObject({ status: 200, body: { data: { timezone: 'UTC', id: expect.any(String) } } })
    const body = { timezone: 'Asia/Shanghai' }
    const response = await preview(body)
    expect(response.status, response.body.error?.code).toBe(200)
    expect(response.body.data.conflictingUsers).toBe(2)
    expect(response.body.data.conflictCounts).toEqual({ ...noConflicts, startedContext: 2 })
    expect((await getRule()).body).toEqual(old.body)
    const context = await rules.request('/api/attendance/timezone-context/me?workDate=2026-01-07', member.token, undefined, 'GET')
    expect(context).toMatchObject({ status: 200, body: { ok: true, data: { timezone: 'UTC',
      rule: { id: old.body.data.id, timezone: 'UTC' }, provenance: { referenceId: old.body.data.id, timezone: 'UTC' } } } })
    expect(await put(body)).toMatchObject({ status: 409, body: { error: { code: 'ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT' } } })
  })
  it('counts a grace-only edit during a default shift before anyone punches', async () => {
    punchClock.setOnlinePunchInstantForTests('2026-01-07T10:00:00.000Z')
    await compare({ lateGraceMinutes: 8 }, { ...noConflicts, startedContext: 2 }, 'ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT')
  })
  it('counts zero and allows the real save outside both windows', async () => {
    punchClock.setOnlinePunchInstantForTests(quiet)
    await compare({ lateGraceMinutes: 7 }, noConflicts)
  })
  it('ignores a foreign body orgId and evaluates the authenticated members', async () => {
    punchClock.setOnlinePunchInstantForTests('2026-01-07T10:00:00.000Z')
    expect(await preview({ orgId: randomUUID() })).toMatchObject({ status: 200, body: { data: { evaluatedUsers: 2,
      conflictingUsers: 2, conflictCounts: { ...noConflicts, startedContext: 2 } } } })
  })
  it('returns unavailable for the separate missing-default recovery path', async () => {
    const old = await rules.pool.query('UPDATE attendance_rules SET is_default=false WHERE org_id=$1 AND is_default RETURNING id', [rules.orgId])
    try {
      expect(await preview({})).toMatchObject({ status: 503, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE' } } })
    } finally {
      await rules.pool.query('UPDATE attendance_rules SET is_default=true WHERE org_id=$1 AND id=$2', [rules.orgId, old.rows[0].id])
    }
  })
  it('counts the future employee boundary split by the proposed earlier start with policy ON', async () => {
    punchClock.setOnlinePunchInstantForTests(quiet)
    const enabled = await rules.request(policyPath, admin.token, { enabled: true, expectedVersion: 0 }, 'PUT')
    expect(enabled).toMatchObject({ status: 200, body: { data: { enabled: true, version: 1 } } })
    try {
      // 08:00 is before the existing 09:00 start. A 07:00 start spans both source identities.
      const override = await rules.request(policyPath + '/employees/' + member.userId, admin.token, {
        timezone: 'UTC', effectiveFrom: '2026-01-09T08:00:00Z', effectiveTo: null, expectedPolicyVersion: 1,
      })
      expect(override.status, override.body.error?.code).toBe(201)
      await compare({ workStartTime: '07:00' }, { ...noConflicts, invalidTargetContext: 1 }, 'ATTENDANCE_TIMEZONE_WORK_DATE_CONTEXT_CONFLICT')
    } finally {
      const off = await rules.request(policyPath, admin.token, { enabled: false, expectedVersion: 1 }, 'PUT')
      expect(off.status, off.body.error?.code).toBe(200)
    }
  })
  it('counts only the member whose approved trip end cuts the proposed longer shift', async () => {
    // This trip ends before the other scenarios, which share this isolated fixture.
    const now = '2026-01-04T20:00:00.000Z'
    punchClock.setOnlinePunchInstantForTests(now)
    tripClock.setBusinessTripInstantForTests(now)
    try {
      await rules.pool.query("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'attendance:write')", [member.userId])
      const flow = await rules.request('/api/attendance/approval-flows', admin.token, {
        name: 'Default rule preview trip', requestType: 'business_trip', steps: [{ approverUserIds: [admin.userId] }],
      })
      expect(flow.status, flow.body.error?.code).toBe(201)
      const made = await rules.request('/api/attendance/business-trip-requests', member.token, {
        destinationTimezone: 'UTC', startAt: '2026-01-05T09:00:00Z', endAt: '2026-01-05T18:00:00Z',
        approvalFlowId: flow.body.data.id, operationId: randomUUID(),
      })
      expect(made.status, made.body.error?.code).toBe(201)
      const requestId = made.body.data.request.id
      const cursor = await rules.pool.query(`SELECT a.version,a.current_node_key FROM attendance_requests r JOIN approval_instances a
        ON a.id=r.approval_instance_id AND a.org_id=r.org_id WHERE r.org_id=$1 AND r.id=$2`, [rules.orgId, requestId])
      const approved = await rules.request('/api/attendance/requests/' + requestId + '/approve', admin.token, {
        operationId: randomUUID(), expectedApprovalVersion: Number(cursor.rows[0].version), expectedApprovalNode: cursor.rows[0].current_node_key,
      })
      expect(approved).toMatchObject({ status: 200, body: { data: { status: 'approved' } } })
      await compare({ workEndTime: '19:00' }, { ...noConflicts, tripContext: 1 }, 'ATTENDANCE_TRIP_PARTIAL_SHIFT')
    } finally { tripClock.setBusinessTripInstantForTests(null) }
  })
})

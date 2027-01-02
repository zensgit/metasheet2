import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { createOnlinePunchDbFixture, punchClock } from '../utils/attendance-online-punch-db'

const fixture = createOnlinePunchDbFixture()
const instant = '2026-08-19T23:59:30.000Z'
describe('ordinary online punch server time (whole-file real HTTP/PostgreSQL)', () => {
  let admin: Awaited<ReturnType<typeof fixture.user>>
  beforeAll(async () => { admin = await fixture.start() }, 180_000)
  afterAll(async () => { await fixture.stop() }, 60_000)
  it.each(['occurredAt', 'occurred_at'].flatMap(alias => [null, '', 'invalid', '2020-01-01T00:00:00Z', false, 0, {}, []].map(value => ({ alias, value }))))(
    'rejects own $alias presence (%j) after permission with zero business writes', async ({ alias, value }) => {
      const actor = await fixture.user()
      const before = await fixture.counts(actor.userId)
      const response = await fixture.request('/api/attendance/punch', actor.token, { eventType: 'check_in', orgId: fixture.orgId, [alias]: value })
      expect(response.status).toBe(400)
      expect(response.body).toEqual({ ok: false, error: { code: 'PUNCH_CLIENT_TIMESTAMP_FORBIDDEN', message: 'The server determines online punch time' } })
      expect(await fixture.counts(actor.userId)).toEqual(before)
    },
  )
  it('permission gate refuses before timestamp validation and before receipt/business IO', async () => {
    const actor = await fixture.user(false)
    const before = await fixture.counts(actor.userId)
    expect((await fixture.request('/api/attendance/rules/me',actor.token,undefined,'GET')).status).toBe(200)
    const response = await fixture.request('/api/attendance/punch', actor.token, { eventType: 'check_in', orgId: fixture.orgId, operationId: randomUUID(), occurred_at: null })
    expect(process.env.RBAC_BYPASS).toBe('false')
    const grants = await fixture.pool.query("SELECT rp.permission_code FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id WHERE ur.user_id=$1 AND rp.permission_code='attendance:write'",[actor.userId])
    expect(grants.rows).toEqual([])
    expect(response.status).toBe(403)
    expect(response.body.error.code).not.toBe('PUNCH_CLIENT_TIMESTAMP_FORBIDDEN')
    expect(await fixture.counts(actor.userId)).toEqual(before)
  })
  it('persists the captured server instant and its timezone day with a direct NULL business snapshot', async () => {
    // The source change is before Singapore's next shift and after UTC's prior shift.
    punchClock.setOnlinePunchInstantForTests(instant)
    const configured = await fixture.request('/api/attendance/rules/default', admin.token, {
      orgId: fixture.orgId, timezone: 'Asia/Singapore', workStartTime: '09:00', workEndTime: '18:00',
      workingDays: [0,1,2,3,4,5,6],
    }, 'PUT')
    expect(configured.status).toBe(200)
    const actor = await fixture.user()
    punchClock.setOnlinePunchInstantForTests(instant)
    const id = randomUUID()
    const response = await fixture.request('/api/attendance/punch', actor.token, { orgId: fixture.orgId, eventType: 'check_in', timezone: 'Asia/Singapore', operationId: id })
    expect(response.status).toBe(200)
    expect(new Date(response.body.data.event.occurred_at).toISOString()).toBe(instant)
    const event = (await fixture.pool.query('SELECT occurred_at, work_date::text, timezone FROM attendance_events WHERE user_id=$1', [actor.userId])).rows[0]
    expect(event).toEqual({ occurred_at: new Date(instant), work_date: '2026-08-20', timezone: 'Asia/Singapore' })
    const op = (await fixture.pool.query('SELECT response_snapshot,normalized_business_input_snapshot,state FROM attendance_result_operations WHERE org_id=$1 AND operation_id=$2', [fixture.orgId,id])).rows
    expect(op).toEqual([{ state: 'completed', normalized_business_input_snapshot: null, response_snapshot: { version: 'attendance-online-punch-v1', status: 200, body: response.body } }])
    expect(await fixture.counts(actor.userId)).toEqual({ events: 1, records: 1, requests: 0, operations: 1 })
    const restored = await fixture.request('/api/attendance/rules/default', admin.token, {
      orgId: fixture.orgId, timezone: 'UTC', workStartTime: '09:00', workEndTime: '18:00',
      workingDays: [0,1,2,3,4,5,6],
    }, 'PUT')
    expect(restored.status).toBe(200)
  })
  it('null ID legacy still stamps server time and writes zero canonical operation rows', async () => {
    const actor = await fixture.user()
    punchClock.setOnlinePunchInstantForTests(instant)
    const response = await fixture.request('/api/attendance/punch', actor.token, { orgId: fixture.orgId, eventType: 'check_out' })
    expect(response.status).toBe(200)
    expect(new Date(response.body.data.event.occurred_at).toISOString()).toBe(instant)
    expect(await fixture.counts(actor.userId)).toEqual({ events: 1, records: 1, requests: 0, operations: 0 })
  })
  it('forbids both aliases together and preserves reserved-source refusal', async () => {
    const actor = await fixture.user()
    const both = await fixture.request('/api/attendance/punch', actor.token, { orgId: fixture.orgId, eventType: 'check_in', occurredAt: null, occurred_at: '' })
    expect(both.status).toBe(400)
    const forged = await fixture.request('/api/attendance/punch', actor.token, { orgId: fixture.orgId, eventType: 'check_in', source: 'outdoor_approval' })
    expect(forged.status).toBe(422)
    expect(forged.body.error.code).toBe('PUNCH_SOURCE_RESERVED')
    expect(await fixture.counts(actor.userId)).toEqual({ events: 0, records: 0, requests: 0, operations: 0 })
  })

  // minPunchIntervalMinutes refuses a punch when the user's latest punch has the same type and is
  // inside the interval. Final request approval appends an `adjustment` event stamped at approval
  // time; it is not a punch and must neither reset nor short-circuit the interval.
  describe('minimum punch interval ignores request adjustment events', () => {
    const base = Date.parse('2026-08-21T09:00:00.000Z')
    const at = (minutes: number) => new Date(base + minutes * 60_000).toISOString()
    let priorInterval: unknown
    beforeAll(async () => {
      const current = await fixture.request('/api/attendance/settings', admin.token, undefined, 'GET')
      expect(current.status).toBe(200)
      priorInterval = current.body.data.minPunchIntervalMinutes
      await fixture.configure(admin.token, { minPunchIntervalMinutes: 10 })
    })
    afterAll(async () => {
      punchClock.setOnlinePunchInstantForTests(null)
      await fixture.configure(admin.token, { minPunchIntervalMinutes: typeof priorInterval === 'number' ? priorInterval : 1 })
    })
    async function punchAt(actor: { token: string }, eventType: 'check_in' | 'check_out', minutes: number) {
      punchClock.setOnlinePunchInstantForTests(at(minutes))
      return fixture.request('/api/attendance/punch', actor.token, { orgId: fixture.orgId, eventType, timezone: 'UTC', operationId: randomUUID() })
    }
    // Same row shape as the final-approval writer: event_type 'adjustment', source 'request'.
    async function seedApprovalAdjustment(userId: string, minutes: number) {
      await fixture.pool.query(
        `INSERT INTO attendance_events (id, user_id, org_id, work_date, occurred_at, event_type, source, timezone, location, meta)
         VALUES ($1, $2, $3, '2026-08-21', $4, 'adjustment', 'request', 'UTC', '{}'::jsonb, $5::jsonb)`,
        [randomUUID(), userId, fixture.orgId, at(minutes), JSON.stringify({ requestId: randomUUID(), requestType: 'time_correction' })],
      )
    }
    async function eventTypes(userId: string) {
      const result = await fixture.pool.query('SELECT event_type FROM attendance_events WHERE user_id=$1 ORDER BY occurred_at', [userId])
      return result.rows.map(row => row.event_type)
    }
    function expectTooSoon(response: Awaited<ReturnType<typeof fixture.request>>) {
      expect(response.status).toBe(429)
      expect(response.body.error.code).toBe('PUNCH_TOO_SOON')
    }

    it('still refuses a same-type punch inside the interval when an adjustment is the latest event', async () => {
      const actor = await fixture.user()
      expect((await punchAt(actor, 'check_in', 0)).status).toBe(200)
      await seedApprovalAdjustment(actor.userId, 1)
      expectTooSoon(await punchAt(actor, 'check_in', 2))
      expect(await eventTypes(actor.userId)).toEqual(['check_in', 'adjustment'])
    })
    it('refuses a same-type punch inside the interval without adjustments (unchanged)', async () => {
      const actor = await fixture.user()
      expect((await punchAt(actor, 'check_in', 0)).status).toBe(200)
      expectTooSoon(await punchAt(actor, 'check_in', 2))
      expect(await eventTypes(actor.userId)).toEqual(['check_in'])
    })
    it('allows the other punch type inside the interval (unchanged)', async () => {
      const actor = await fixture.user()
      expect((await punchAt(actor, 'check_in', 0)).status).toBe(200)
      expect((await punchAt(actor, 'check_out', 2)).status).toBe(200)
      expect(await eventTypes(actor.userId)).toEqual(['check_in', 'check_out'])
    })
    it('compares with the latest punch of any type, not the latest punch of the same type', async () => {
      const actor = await fixture.user()
      expect((await punchAt(actor, 'check_in', 0)).status).toBe(200)
      expect((await punchAt(actor, 'check_out', 2)).status).toBe(200)
      await seedApprovalAdjustment(actor.userId, 3)
      expect((await punchAt(actor, 'check_in', 4)).status).toBe(200)
      expect(await eventTypes(actor.userId)).toEqual(['check_in', 'check_out', 'adjustment', 'check_in'])
    })
    it('measures the interval from the punch, not from a later adjustment', async () => {
      const actor = await fixture.user()
      expect((await punchAt(actor, 'check_in', 0)).status).toBe(200)
      await seedApprovalAdjustment(actor.userId, 5)
      expect((await punchAt(actor, 'check_in', 11)).status).toBe(200)
      expect(await eventTypes(actor.userId)).toEqual(['check_in', 'adjustment', 'check_in'])
    })
  })
})

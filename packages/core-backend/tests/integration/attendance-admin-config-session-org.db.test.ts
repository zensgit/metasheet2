import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { attachOwnedPoolTerminationHandler } from '../helpers/scratch-database'
import {
  createP11ScratchDatabase, dropP11ScratchDatabase, migrateP11ScratchDatabase, p11MainPool,
} from '../helpers/settlement-coordination-inertness-harness'
import { createOnlinePunchDbFixture } from '../utils/attendance-online-punch-db'

// The off-mode test intentionally writes the default org. Isolate it from other suites.
const scratch = vi.hoisted(() => {
  const shared = process.env.ATTENDANCE_TEST_DATABASE_URL || process.env.DATABASE_URL
  if (!shared) throw new Error('ATTENDANCE_TEST_DATABASE_REQUIRED')
  const name = 'ms2_aoi3a_' + process.pid.toString(36) + Math.random().toString(36).slice(2)
  const url = new URL(shared)
  url.pathname = '/' + name
  vi.stubEnv('DATABASE_URL', url.toString())
  vi.stubEnv('ATTENDANCE_TEST_DATABASE_URL', url.toString())
  return { shared, name, url: url.toString() }
})

const fixture = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
const { pool } = fixture
const requireCjs = createRequire(import.meta.url)
const sessionOrg = requireCjs('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs') as {
  ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE: boolean
}

type Actor = { orgId: string; token: string }
type Payload = Record<string, unknown>
const families = [
  { path: 'leave-types', table: 'attendance_leave_types', body: {}, label: 'Leave type' },
  { path: 'overtime-rules', table: 'attendance_overtime_rules', body: {}, label: 'Overtime rule' },
  { path: 'approval-flows', table: 'attendance_approval_flows', body: { requestType: 'leave' }, label: 'Approval flow' },
  { path: 'payroll-templates', table: 'attendance_payroll_templates', body: { autoGenerate: false }, label: 'Payroll template' },
  { path: 'payroll-cycles', table: 'attendance_payroll_cycles', body: { startDate: '2032-01-01', endDate: '2032-01-31' }, label: 'Payroll cycle' },
] as const
type Table = typeof families[number]['table'] | 'attendance_shifts' | 'attendance_holidays'
let createdDatabase = false
let operatorToken: string
let actor: Actor
let other: Actor

async function attendanceAdmin(orgId: string): Promise<Actor> {
  const { userId } = await fixture.user(false)
  if (orgId !== fixture.orgId) {
    await pool.query('UPDATE user_orgs SET org_id = $1 WHERE user_id = $2 AND org_id = $3', [orgId, userId, fixture.orgId])
  }
  await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'attendance_admin')", [userId])
  await pool.query("INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'attendance:admin')", [userId])
  const minted = await fixture.request(
    `/api/auth/dev-token?userId=${userId}&tenantId=${orgId}&roles=viewer&perms=attendance:admin`,
    undefined, undefined, 'GET',
  )
  expect(minted.status).toBe(200)
  expect(minted.body.payload.tenantId).toBe(orgId)
  return { orgId, token: minted.body.token }
}

function send(member: Actor, method: string, path: string, body?: Payload) {
  return fixture.request('/api/attendance/' + path, member.token, body, method)
}

async function create(member: Actor, path: string, body: Payload) {
  const result = await send(member, 'POST', path, body)
  expect(result.status, result.body.error?.code).toBe(201)
  expect(typeof result.body.data.id).toBe('string')
  return result.body.data.id as string
}

async function rows(table: Table) {
  return (await pool.query(`SELECT * FROM ${table} ORDER BY id`)).rows
}

function expectMissing(response: Awaited<ReturnType<typeof send>>, label: string) {
  expect(response.status).toBe(404)
  expect(response.body).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: label + ' not found' } })
}

describe('AOI-3a admin config through HTTP and PostgreSQL', () => {
  beforeAll(async () => {
    await createP11ScratchDatabase(scratch.shared, scratch.name)
    createdDatabase = true
    await migrateP11ScratchDatabase(scratch.url)
    // Simulate a completed build at activation using the AOI-2 test seam.
    expect(sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE).toBe(false)
    sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
    vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', 'off')
    const operator = await fixture.start()
    operatorToken = operator.token
    await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING", [operator.userId])
    actor = await attendanceAdmin(fixture.orgId)
    other = await attendanceAdmin(randomUUID())
  }, 420_000)

  afterAll(async () => {
    const handler = attachOwnedPoolTerminationHandler(p11MainPool())
    try {
      await fixture.stop()
    } finally {
      try {
        if (createdDatabase) await dropP11ScratchDatabase(scratch.shared, scratch.name, 'aoi3a-admin-config')
      } finally {
        handler.detach()
        sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false
        vi.unstubAllEnvs()
      }
    }
  }, 60_000)

  it.each(families)('$path lists, saves and deletes in the session org and hides foreign ids', async ({ path, table, body, label }) => {
    const name = 'fixture-' + randomUUID()
    const ownId = await create(actor, path, { ...body, name })
    const foreignId = await create(other, path, { ...body, name })
    const before = await rows(table)
    expect(before.filter(row => row.name === name)).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: ownId, org_id: actor.orgId }),
      expect.objectContaining({ id: foreignId, org_id: other.orgId }),
    ]))
    expect(before.filter(row => row.name === name)).toHaveLength(2)

    const list = await send(actor, 'GET', path)
    expect(list.status, list.body.error?.code).toBe(200)
    expect(list.body.data.items.map((item: { id: string }) => item.id)).toContain(ownId)
    expect(list.body.data.items.map((item: { id: string }) => item.id)).not.toContain(foreignId)

    const absent = randomUUID()
    for (const [method, suffix, payload] of [
      ['GET', '', undefined], ['PUT', '', { name: 'updated' }], ['POST', '/update', { name: 'updated' }], ['DELETE', '', undefined],
    ] as const) {
      const missing = await send(actor, method, `${path}/${absent}${suffix}`, payload)
      expectMissing(missing, label)
      const foreign = await send(actor, method, `${path}/${foreignId}${suffix}`, payload)
      expect([foreign.status, foreign.raw]).toEqual([missing.status, missing.raw])
    }
    const mismatch = await send(actor, 'PUT', `${path}/${foreignId}?orgId=${other.orgId}`, { name: 'forbidden' })
    expectMissing(mismatch, 'Organization')
    expect(await rows(table)).toEqual(before)

    const renamed = 'updated-' + name
    const saved = await send(actor, 'PUT', path + '/' + ownId, { name: renamed })
    expect(saved.status, saved.body.error?.code).toBe(200)
    expect(saved.body.data).toMatchObject({ id: ownId, name: renamed, orgId: actor.orgId })
    const afterSave = await rows(table)
    expect(afterSave.find(row => row.id === ownId)).toMatchObject({ org_id: actor.orgId, name: renamed })
    expect((await send(actor, 'DELETE', path + '/' + ownId)).status).toBe(200)
    expect(await rows(table)).toEqual(before.filter(row => row.id !== ownId))
  }, 60_000)

  it.each([
    { path: 'shifts', table: 'attendance_shifts', label: 'Shift', seed: `INSERT INTO attendance_shifts
        (id, org_id, name, work_start_time, work_end_time) VALUES ($1, $2, 'shift fixture', '09:00', '18:00')` },
    { path: 'holidays', table: 'attendance_holidays', label: 'Holiday', seed: `INSERT INTO attendance_holidays
        (id, org_id, holiday_date, name, is_working_day, origin) VALUES ($1, $2, '2032-06-15', 'holiday fixture', false, 'manual')` },
  ] as const)('$path detail hides the other admin’s existing row', async ({ path, table, label, seed }) => {
    const id = randomUUID()
    await pool.query(seed, [id, other.orgId])
    const before = await rows(table)
    const own = await send(other, 'GET', `${path}/${id}`)
    expect(own.status, own.body.error?.code).toBe(200)
    expect(own.body.data.id).toBe(id)
    const missing = await send(actor, 'GET', `${path}/${randomUUID()}`)
    expectMissing(missing, label)
    const foreign = await send(actor, 'GET', `${path}/${id}`)
    expect([foreign.status, foreign.raw]).toEqual([missing.status, missing.raw])
    expect(await rows(table)).toEqual(before)
  })

  it('scopes explicit template references on create, generate and update, and generates all rows from the session default', async () => {
    const ownTemplate = await create(actor, 'payroll-templates', { name: 'local default', isDefault: true, autoGenerate: false })
    const foreignTemplate = await create(other, 'payroll-templates', { name: 'other default', isDefault: true, autoGenerate: false })
    const ownId = await create(actor, 'payroll-cycles', { templateId: ownTemplate, anchorDate: '2033-01-15' })
    const before = await rows('attendance_payroll_cycles')
    const missingTemplate = randomUUID()
    for (const [method, path] of [
      ['POST', 'payroll-cycles'], ['POST', 'payroll-cycles/generate'], ['PUT', 'payroll-cycles/' + ownId],
      ['POST', 'payroll-cycles/' + ownId + '/update'],
    ]) {
      const missing = await send(actor, method, path, { templateId: missingTemplate, anchorDate: '2033-03-15' })
      expectMissing(missing, 'Payroll template')
      const foreign = await send(actor, method, path, { templateId: foreignTemplate, anchorDate: '2033-03-15' })
      expect([foreign.status, foreign.raw]).toEqual([missing.status, missing.raw])
    }
    const payload = { anchorDate: '2033-03-15', count: 3 }
    expectMissing(await send(actor, 'POST', 'payroll-cycles/generate', { ...payload, orgId: other.orgId }), 'Organization')
    expect(await rows('attendance_payroll_cycles')).toEqual(before)
    const generated = await send(actor, 'POST', 'payroll-cycles/generate', payload)
    expect(generated.status, generated.body.error?.code).toBe(200)
    expect(generated.body.data).toMatchObject({ templateId: ownTemplate, skipped: [] })
    const ids = generated.body.data.created.map((row: { id: string }) => row.id) as string[]
    expect(ids).toHaveLength(3)
    expect(new Set(ids).size).toBe(3)
    const after = await rows('attendance_payroll_cycles')
    expect(after.filter(row => !ids.includes(row.id))).toEqual(before)
    const persisted = after.filter(row => ids.includes(row.id))
    expect(persisted).toHaveLength(3)
    for (const row of persisted) expect(row).toMatchObject({ org_id: actor.orgId, template_id: ownTemplate })
  }, 60_000)

  it('closes a cycle with only the session org’s minutes for a shared user', async () => {
    const { userId } = await fixture.user(false)
    await pool.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1, $2, true)', [userId, other.orgId])

    const workDate = '2034-02-10'
    const overtimeDate = '2034-02-11'
    for (const [orgId, workMinutes, holidayMinutes, compTimeMinutes] of [
      [actor.orgId, 480, 75, 120],
      [other.orgId, 360, 220, 300],
    ] as const) {
      await pool.query(
        `INSERT INTO attendance_records (org_id, user_id, work_date, work_minutes, status, is_workday)
         VALUES ($1, $2, $3, $4, 'normal', true)`,
        [orgId, userId, workDate, workMinutes],
      )
      // Statutory holiday overtime is must-pay regardless of the shared bank policy.
      await pool.query(
        `INSERT INTO attendance_requests (org_id, user_id, work_date, request_type, status, metadata)
         VALUES ($1, $2, $3, 'overtime', 'approved', $4::jsonb)`,
        [orgId, userId, overtimeDate, JSON.stringify({
          minutes: holidayMinutes,
          overtimeSegmentation: {
            version: 1,
            engine: 'attendance_overtime_segmentation_v1',
            workDate: overtimeDate,
            dayType: 'holiday',
            segments: { workdayMinutes: 0, restdayMinutes: 0, holidayMinutes },
            totalMinutes: holidayMinutes,
            compTimeGrantMinutes: 0,
          },
        })],
      )
      await pool.query(
        `INSERT INTO attendance_leave_balances
           (org_id, user_id, leave_type_code, amount_minutes, remaining_minutes, source_type, source_key, status, overtime_source)
         VALUES ($1, $2, 'comp_time', $3, $3, 'overtime_conversion', $4, 'active', 'workday')`,
        [orgId, userId, compTimeMinutes, 'settlement-fixture:' + userId],
      )
    }

    const cycleId = await create(actor, 'payroll-cycles', { startDate: '2034-02-01', endDate: '2034-02-28', status: 'open' })
    const settlements = async () => (await pool.query(
      `SELECT org_id, user_id, source, convertible_minutes, must_pay_minutes
         FROM attendance_payroll_cycle_settlements
        WHERE cycle_id = $1 ORDER BY source`,
      [cycleId],
    )).rows
    expect(await settlements()).toEqual([])

    const closed = await send(actor, 'PUT', 'payroll-cycles/' + cycleId, { status: 'closed' })
    expect(closed.status, closed.body.error?.code).toBe(200)
    expect(closed.body.data).toMatchObject({ id: cycleId, orgId: actor.orgId, status: 'closed' })
    expect(await settlements()).toEqual([
      { org_id: actor.orgId, user_id: userId, source: 'statutory_holiday', convertible_minutes: 0, must_pay_minutes: 75 },
      { org_id: actor.orgId, user_id: userId, source: 'workday', convertible_minutes: 120, must_pay_minutes: 0 },
    ])
  })

  it('switch off preserves a switcher-selected save and a selector-free default-org delete', async () => {
    const activate = async (enforce: boolean) => {
      vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', String(enforce))
      const enabled = await fixture.request('/api/admin/plugins/plugin-attendance/enable', operatorToken)
      expect(enabled.status).toBe(200)
      expect(enabled.body.runtime.status).toBe('active')
    }
    try {
      await activate(false)
      const name = 'legacy-' + randomUUID()
      const selected = await create(actor, 'leave-types', { name, orgId: other.orgId })
      const fallback = await create(actor, 'leave-types', { name })
      const switchedList = await send(actor, 'GET', 'leave-types?orgId=' + other.orgId)
      expect(switchedList.status).toBe(200)
      const ids = switchedList.body.data.items.map((row: { id: string }) => row.id)
      expect(ids).toContain(selected)
      expect(ids).not.toContain(fallback)
      const before = await rows('attendance_leave_types')
      expect(before.find(row => row.id === selected)?.org_id).toBe(other.orgId)
      expect(before.find(row => row.id === fallback)?.org_id).toBe('default')
      expectMissing(await send(actor, 'DELETE', 'leave-types/' + selected), 'Leave type')
      expect((await send(actor, 'DELETE', 'leave-types/' + fallback)).status).toBe(200)
      expect(await rows('attendance_leave_types')).toEqual(before.filter(row => row.id !== fallback))
    } finally {
      await activate(true)
    }
  })
})

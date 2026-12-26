import { createHash, randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { Logger } from '../../src/core/logger'
import { getWorkdayCalendarRegistry } from '../../src/core/workday-calendar-port'
import type { AttendanceW4LiveScheduledBoundaryV1 } from '../../src/attendance/w4c2-live-scheduled-boundary'
import { attachOwnedPoolTerminationHandler } from '../helpers/scratch-database'
import {
  createP11ScratchDatabase, dropP11ScratchDatabase, migrateP11ScratchDatabase, p11MainPool,
} from '../helpers/settlement-coordination-inertness-harness'
import { createOnlinePunchDbFixture, punchPlugin } from '../utils/attendance-online-punch-db'
import { restoreAttendanceSettingsRow, snapshotAttendanceSettingsRow } from '../utils/attendance-settings-row'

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
// Observe the input received by the production scheduled boundary and the absence of a
// call on refused requests. Every observed call still uses the real PostgreSQL boundary.
const scheduled = vi.hoisted(() => ({ boundary: null as AttendanceW4LiveScheduledBoundaryV1 | null }))
vi.mock('../../src/attendance/w4c2-live-scheduled-boundary', async importOriginal => {
  const actual = await importOriginal<typeof import('../../src/attendance/w4c2-live-scheduled-boundary')>()
  return { ...actual, createAttendanceLiveScheduledBoundaryV1: (...args: Parameters<typeof actual.createAttendanceLiveScheduledBoundaryV1>) => {
    scheduled.boundary = actual.createAttendanceLiveScheduledBoundaryV1(...args)
    return scheduled.boundary
  } }
})
const { pool } = fixture
const requireCjs = createRequire(import.meta.url)
const sessionOrg = requireCjs('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs') as {
  ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE: boolean
}

type Actor = { orgId: string; userId: string; token: string }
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

async function attendanceMember(orgId: string, admin: boolean): Promise<Actor> {
  const { userId } = await fixture.user(false)
  if (orgId !== fixture.orgId) {
    await pool.query('UPDATE user_orgs SET org_id = $1 WHERE user_id = $2 AND org_id = $3', [orgId, userId, fixture.orgId])
  }
  if (admin) {
    await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'attendance_admin')", [userId])
    await pool.query("INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'attendance:admin')", [userId])
  }
  const permission = admin ? 'attendance:admin' : 'attendance:read'
  const minted = await fixture.request(
    `/api/auth/dev-token?userId=${userId}&tenantId=${orgId}&roles=viewer&perms=${permission}`,
    undefined, undefined, 'GET',
  )
  expect(minted.status).toBe(200)
  expect(minted.body.payload.tenantId).toBe(orgId)
  return { orgId, userId, token: minted.body.token }
}

async function activate(enforce: boolean, fanout = false) {
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', String(enforce))
  vi.stubEnv('ATTENDANCE_JOB_ORG_FANOUT_V1', String(fanout))
  const enabled = await fixture.request('/api/admin/plugins/plugin-attendance/enable', operatorToken)
  expect(enabled.status).toBe(200)
  expect(enabled.body.runtime.status).toBe('active')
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

async function scheduledGroup(orgId: string) {
  const shiftId = randomUUID()
  const groupId = randomUUID()
  await pool.query(
    `INSERT INTO attendance_shifts (id, org_id, name, timezone, work_start_time, work_end_time)
     VALUES ($1,$2,'match fixture','UTC','05:17','06:23')`, [shiftId, orgId],
  )
  await pool.query(
    "INSERT INTO attendance_groups (id, org_id, name, attendance_type) VALUES ($1,$2,'scheduled fixture','scheduled_shift')",
    [groupId, orgId],
  )
  return { orgId, groupId, shiftId }
}

async function scheduledUser(group: Awaited<ReturnType<typeof scheduledGroup>>, userId: string, date: string) {
  const eventIds = [randomUUID(), randomUUID()]
  await pool.query('INSERT INTO attendance_group_members (org_id, group_id, user_id) VALUES ($1,$2,$3)', [group.orgId, group.groupId, userId])
  await pool.query(
    `INSERT INTO attendance_events (id, user_id, org_id, work_date, occurred_at, event_type, source, timezone)
     VALUES ($1,$3,$4,$5,$6,'check_in','fixture','UTC'), ($2,$3,$4,$5,$7,'check_out','fixture','UTC')`,
    [...eventIds, userId, group.orgId, date, date + 'T05:17:00Z', date + 'T06:23:00Z'],
  )
  return { candidateShiftId: group.shiftId, workDate: date, userId, evidence: { eventIds } }
}

function expectMissing(response: Awaited<ReturnType<typeof send>>, label: string) {
  expect(response.status).toBe(404)
  expect(response.body).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: label + ' not found' } })
}

describe('AOI-3 admin config through HTTP and PostgreSQL', () => {
  beforeAll(async () => {
    await createP11ScratchDatabase(scratch.shared, scratch.name)
    createdDatabase = true
    await migrateP11ScratchDatabase(scratch.url)
    // Simulate a completed build at activation using the AOI-2 test seam.
    expect(sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE).toBe(false)
    sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
    vi.stubEnv('ATTENDANCE_JOB_ORG_FANOUT_V1', 'false')
    vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', 'off')
    const operator = await fixture.start()
    operatorToken = operator.token
    await pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'admin') ON CONFLICT DO NOTHING", [operator.userId])
    actor = await attendanceMember(fixture.orgId, true)
    other = await attendanceMember(randomUUID(), true)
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

  describe('AOI-8 org without a default rule', () => {
    const foreignRule = randomUUID()
    const groupId = randomUUID()
    const shiftId = randomUUID()
    const day = '2040-02-14' // Tuesday, a built-in working day
    const range = 'from=' + day + '&to=' + day
    const required = 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED'
    const expectRequired = (reply: Awaited<ReturnType<typeof send>>) => {
      expect(reply.status, reply.body.error?.code).toBe(422)
      expect(reply.body.error.code).toBe(required)
    }
    const queryDb = { query: async (sql: string, binds?: unknown[]) => (await pool.query(sql, binds)).rows }

    beforeAll(async () => {
      expect((await pool.query('SELECT id FROM attendance_rules WHERE org_id=$1 AND is_default', [other.orgId])).rows).toEqual([])
      await pool.query(
        `INSERT INTO attendance_rules
           (id, org_id, name, timezone, working_days, severe_late_threshold_minutes, absence_late_threshold_minutes, is_default)
         VALUES ($1, 'default', 'foreign fixture', 'Asia/Tokyo', '[0]', 75, 90, true)`, [foreignRule],
      )
      await pool.query("INSERT INTO attendance_groups (id,org_id,name) VALUES ($1,$2,'AOI-8 group')", [groupId, other.orgId])
      await pool.query('INSERT INTO attendance_group_members (group_id,org_id,user_id) VALUES ($1,$2,$3)', [groupId, other.orgId, other.userId])
      await pool.query("INSERT INTO attendance_shifts (id,org_id,name) VALUES ($1,$2,'AOI-8 shift')", [shiftId, other.orgId])
    })

    afterAll(async () => {
      await pool.query('DELETE FROM attendance_group_members WHERE group_id=$1', [groupId])
      await pool.query('DELETE FROM attendance_groups WHERE id=$1', [groupId])
      await pool.query('DELETE FROM attendance_shifts WHERE id=$1', [shiftId])
      await pool.query('DELETE FROM attendance_rules WHERE id=$1', [foreignRule])
    })

    it('GET rules/default returns the built-in rule without a foreign id and still borrows with enforcement off', async () => {
      const missing = await send(other, 'GET', 'rules/default')
      expect(missing.status).toBe(200)
      expect(missing.body.data).toEqual({
        orgId: other.orgId, name: 'Default', timezone: 'UTC', workStartTime: '09:00', workEndTime: '18:00',
        lateGraceMinutes: 10, earlyGraceMinutes: 10, severeLateThresholdMinutes: 30, absenceLateThresholdMinutes: 60,
        roundingMinutes: 5, workingDays: [1, 2, 3, 4, 5], isDefault: true,
      })
      const own = await send(actor, 'GET', 'rules/default')
      expect(own.status).toBe(200)
      expect(own.body.data).toMatchObject({ id: expect.any(String), orgId: actor.orgId })
      try {
        await activate(false)
        const borrowed = await send(other, 'GET', 'rules/default')
        expect(borrowed.status).toBe(200)
        expect(borrowed.body.data).toMatchObject({ id: foreignRule, orgId: 'default', timezone: 'Asia/Tokyo', workingDays: [0] })
        expect((await send(actor, 'GET', 'rules/default')).raw).toBe(own.raw)
      } finally {
        await activate(true)
      }
    })

    it.each(['rules/me', 'timezone-policy'])('GET %s keeps its existing 422 code', async route => {
      expectRequired(await send(other, 'GET', route))
    })

    it('GET effective-calendar stays strict for a fresh self date', async () => {
      expectRequired(await send(other, 'GET', 'effective-calendar?' + range + '&userId=' + other.userId))
    })

    it.each(['groupId', 'orgOnly'])('GET effective-calendar uses the built-in calendar in %s mode', async mode => {
      const selector = mode === 'groupId' ? 'groupId=' + groupId : 'orgOnly=true'
      const response = await send(other, 'GET', 'effective-calendar?' + range + '&' + selector)
      expect(response.status, response.body.error?.code).toBe(200)
      expect(response.body.data).toMatchObject({ mode, timezone: 'UTC', items: [{ date: day, effective: { isWorkingDay: true } }] })
    })

    it('POST effective-calendar/preview renders the built-in calendar', async () => {
      const result = await send(other, 'POST', 'effective-calendar/preview', { from: day, to: day, orgOnly: true })
      expect(result.status, result.body.error?.code).toBe(200)
      expect(result.body.data).toMatchObject({ mode: 'orgOnly', timezone: 'UTC', items: [{ date: day, effective: { isWorkingDay: true } }] })
    })

    it('team availability renders a member in a group without a stored rule', async () => {
      const result = await send(other, 'GET', 'team-availability?' + range + '&groupId=' + groupId)
      expect(result.status, result.body.error?.code).toBe(200)
      expect(result.body.data).toMatchObject({
        members: 1, items: [{ date: day, userId: other.userId, state: 'scheduled' }],
        summary: [{ date: day, scheduled: 1, rest: 0, availableFormal: 1 }],
      })
    })

    it('rule-set and comprehensive-hours previews calculate using the built-in working day', async () => {
      const ruleSet = await send(other, 'POST', 'rule-sets/preview', {
        events: [{ userId: other.userId, eventType: 'check_in', occurredAt: day + 'T09:00:00Z', workDate: day }],
      })
      expect(ruleSet.status, ruleSet.body.error?.code).toBe(200)
      expect(ruleSet.body.data.preview).toMatchObject([{ workDate: day, isWorkingDay: true }])
      const hours = await send(other, 'POST', 'comprehensive-hours/preview', {
        metric: 'planned', enforcement: 'warn', capMinutes: 1000, userId: other.userId,
        period: { type: 'custom_range', from: day, to: day },
      })
      expect(hours.status, hours.body.error?.code).toBe(200)
      expect(hours.body.data.rows).toMatchObject([{ userId: other.userId, plannedMinutes: 540 }])
    })

    it('the shift-cap projection computes the explicit shift without requiring a stored rule', async () => {
      const priorSettings = await snapshotAttendanceSettingsRow(pool)
      try {
        await fixture.configure(operatorToken, {
          shiftCompliance: { enforcement: 'block', dailyMaxMinutes: 60 },
        })
        const result = await send(other, 'POST', 'assignments', {
          userId: other.userId, shiftId, startDate: day, endDate: day,
        })
        expect(result.status, result.body.error?.code).toBe(422)
        expect(result.body.error).toMatchObject({ code: 'SHIFT_COMPLIANCE_CAP_EXCEEDED', projectedMinutes: 540 })
        expect((await pool.query('SELECT id FROM attendance_shift_assignments WHERE shift_id=$1', [shiftId])).rows).toEqual([])
      } finally {
        await pool.query('DELETE FROM attendance_shift_assignments WHERE shift_id=$1', [shiftId])
        await restoreAttendanceSettingsRow(pool, priorSettings)
        punchPlugin.resetAttendanceSettingsCacheForTests()
      }
    })

    it.each([
      ['preview', day + 'T23:00:00Z'], // R28257r: normalize the absolute import instant
      ['preview', day], // R43506: pre-normalized import day
      ['commit', day], // R29464: commit worker
    ])('import %s for %s requires an org rule', async (operation, workDate) => {
      const result = await send(other, 'POST', 'import/' + operation, {
        rows: [{ workDate, userId: other.userId, fields: { checkIn: '09:00' } }],
      })
      expectRequired(result)
      expect((await pool.query('SELECT id FROM attendance_import_batches WHERE org_id=$1', [other.orgId])).rows).toEqual([])
    })

    it('import preview still uses the borrowed Tokyo rule for the date and punch instant with enforcement off', async () => {
      try {
        await activate(false)
        const preview = await send(other, 'POST', 'import/preview', {
          rows: [{ userId: other.userId, workDate: day + 'T23:00:00Z', fields: { firstInAt: '09:00' } }],
        })
        expect(preview.status, preview.body.error?.code).toBe(200)
        expect(preview.body.data.items).toMatchObject([{
          userId: other.userId, workDate: '2040-02-15', firstInAt: '2040-02-15T00:00:00.000Z', isWorkday: false,
        }])
      } finally {
        await activate(true)
      }
    })

    it('dispatch creation in shadow posture requires an org rule for the unfrozen attribution snapshot', async () => {
      // The rollout-state audit is immutable. Use a dedicated org in this suite's disposable DB.
      const orgId = randomUUID()
      const scheduleGroupId = randomUUID()
      const targetShiftId = randomUUID()
      const flowId = randomUUID()
      const priorAllowlist = process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
      const workDate = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10)
      try {
        await pool.query('INSERT INTO user_orgs (user_id,org_id,is_active) VALUES ($1,$2,true)', [other.userId, orgId])
        const minted = await fixture.request(
          '/api/auth/dev-token?userId=' + other.userId + '&tenantId=' + orgId + '&roles=viewer&perms=attendance:admin',
          undefined, undefined, 'GET',
        )
        expect(minted.status).toBe(200)
        await pool.query(
          `INSERT INTO attendance_calculation_rollout_state
             (org_id,state,engine_version,reason_code,actor_id,version,scope)
           VALUES ($1,'legacy','AOI-8','TEST_FIXTURE',$2,1,'synthetic_staging')`, [orgId, other.userId],
        )
        await pool.query(
          "UPDATE attendance_calculation_rollout_state SET state='shadow', prior_state='legacy', version=2 WHERE org_id=$1",
          [orgId],
        )
        process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = orgId
        await pool.query(
          "INSERT INTO attendance_schedule_groups (id,org_id,name,code,source,is_active) VALUES ($1,$2,'AOI-8 target','target','manual',true)",
          [scheduleGroupId, orgId],
        )
        await pool.query("INSERT INTO attendance_shifts (id,org_id,name) VALUES ($1,$2,'AOI-8 target')", [targetShiftId, orgId])
        await pool.query(
          "INSERT INTO attendance_approval_flows (id,org_id,name,request_type,steps,is_active) VALUES ($1,$2,'AOI-8','schedule_dispatch','[]',true)",
          [flowId, orgId],
        )
        const response = await fixture.request('/api/attendance/schedule-dispatch-requests', minted.body.token, {
          operationId: randomUUID(), userId: other.userId, targetScheduleGroupId: scheduleGroupId,
          targetShiftId, startDate: workDate, endDate: workDate, approvalFlowId: flowId,
        })
        expectRequired(response)
        expect((await pool.query('SELECT id FROM attendance_requests WHERE org_id=$1', [orgId])).rows).toEqual([])
        expect((await pool.query('SELECT id FROM approval_instances WHERE org_id=$1', [orgId])).rows).toEqual([])
      } finally {
        if (priorAllowlist === undefined) delete process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED
        else process.env.ATTENDANCE_SHIFT_SEGMENT_CALCULATION_ENABLED = priorAllowlist
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          const { rows: [state] } = await client.query(`
            SELECT current_database() AS database,
                   EXISTS (SELECT 1 FROM attendance_request_calculation_snapshots WHERE org_id=$1) AS has_snapshot`, [orgId])
          expect(state.database).toBe(scratch.name)
          if (state.has_snapshot) {
            // A successful shadow create leaves an immutable FK child of the request.
            const table = 'attendance_request_calculation_snapshots'
            const guard = 'trg_attendance_request_calculation_snapshots_deny_mutation'
            await client.query(`ALTER TABLE ${table} DISABLE TRIGGER ${guard}`)
            await client.query(`DELETE FROM ${table} WHERE org_id=$1`, [orgId])
            await client.query(`ALTER TABLE ${table} ENABLE TRIGGER ${guard}`)
          }
          await client.query('DELETE FROM attendance_schedule_dispatch_requests WHERE org_id=$1', [orgId])
          await client.query('DELETE FROM attendance_requests WHERE org_id=$1', [orgId])
          await client.query('DELETE FROM approval_assignments WHERE instance_id IN (SELECT id FROM approval_instances WHERE org_id=$1)', [orgId])
          await client.query('DELETE FROM approval_records WHERE instance_id IN (SELECT id FROM approval_instances WHERE org_id=$1)', [orgId])
          await client.query('DELETE FROM approval_instances WHERE org_id=$1', [orgId])
          await client.query('DELETE FROM attendance_approval_flows WHERE id=$1', [flowId])
          await client.query('DELETE FROM attendance_schedule_groups WHERE id=$1', [scheduleGroupId])
          await client.query('DELETE FROM attendance_shifts WHERE id=$1', [targetShiftId])
          await client.query('DELETE FROM user_orgs WHERE org_id=$1 AND user_id=$2', [orgId, other.userId])
          await client.query('COMMIT')
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        } finally {
          client.release()
        }
      }
    })

    it('the report sync worker, unframed live punch and legacy absence worker fail before writing', async () => {
      const plugin = requireCjs('../../../../plugins/plugin-attendance/index.cjs')
      const error = { status: 422, code: required }
      const { runAttendanceReportSyncScheduledTriggerForOrg } = plugin.__attendanceReportFieldCatalogForTests
      const at = new Date(day + 'T09:00:00Z')
      await expect(runAttendanceReportSyncScheduledTriggerForOrg(
        {}, queryDb, other.orgId, console, { cadence: 'daily' }, at, undefined, { enforceSessionOrg: true },
      ))
        .rejects.toMatchObject(error)
      await expect(plugin.__attendanceW4c2LegacyAttributionForTests.deriveLegacyLivePunchAttributionV1(queryDb, {
        orgId: other.orgId, userId: other.userId, occurredAt: at, requestTimezone: 'UTC', enforceSessionOrg: true,
      })).rejects.toMatchObject(error)
      await expect(plugin.__attendanceWorkDateResolverForTests.runAutoAbsenceForOrgDate(queryDb, {
        orgId: other.orgId, workDate: day, skipDedup: true, enforceSessionOrg: true,
      })).rejects.toMatchObject(error)
      expect((await pool.query('SELECT id FROM plugin_attendance_report_sync_jobs WHERE org_id=$1', [other.orgId])).rows).toEqual([])
      expect((await pool.query('SELECT id FROM attendance_records WHERE org_id=$1', [other.orgId])).rows).toEqual([])
    })

    it('live punch and manual auto-absence return the same 422 through the timezone runtime', async () => {
      const permission = await pool.query(
        "INSERT INTO user_permissions (user_id,permission_code) VALUES ($1,'attendance:write') ON CONFLICT DO NOTHING RETURNING user_id",
        [other.userId],
      )
      try {
        expectRequired(await send(other, 'POST', 'punch', { eventType: 'check_in', operationId: randomUUID() }))
        expectRequired(await send(other, 'POST', 'auto-absence/run', { workDate: '2024-02-06' }))
        expect((await pool.query('SELECT id FROM attendance_events WHERE org_id=$1', [other.orgId])).rows).toEqual([])
        expect((await pool.query('SELECT run_id FROM attendance_scheduled_runs WHERE org_id=$1', [other.orgId])).rows).toEqual([])
      } finally {
        if (permission.rowCount) await pool.query(
          "DELETE FROM user_permissions WHERE user_id=$1 AND permission_code='attendance:write'", [other.userId],
        )
      }
    })

    it('freezes the built-in lateness thresholds for a legacy shift', async () => {
      const { buildW4ShadowFrozenContextV1 } = requireCjs('../../../../plugins/plugin-attendance/index.cjs').__attendanceW4c2LivePunchAdaptersForTests
      const result = await buildW4ShadowFrozenContextV1(queryDb, {
        orgId: other.orgId, userId: other.userId, shiftId, workDate: day, timezone: 'UTC', isWorkday: true, enforceSessionOrg: true,
      })
      expect(result).toMatchObject({ severeLateThresholdMinutes: 30, absenceLateThresholdMinutes: 60 })
    })

    it('the approval SLA provider throws 422 and core logs the failure and stores the elapsed deadline', async () => {
      const at = new Date(day + 'T23:30:00Z')
      const { ApprovalMetricsService } = await import('../../src/services/ApprovalMetricsService')
      const provider = getWorkdayCalendarRegistry().get()
      expect(provider).toBeDefined()
      await expect(provider!.resolve(other.orgId, at)).rejects.toMatchObject({ status: 422, code: required })
      const instanceId = randomUUID()
      const warn = vi.spyOn(Logger.prototype, 'warn')
      try {
        await pool.query("INSERT INTO approval_instances (id, status, org_id) VALUES ($1,'pending',$2)", [instanceId, other.orgId])
        await new ApprovalMetricsService().recordInstanceStart({
          instanceId, templateId: null, tenantId: other.orgId, startedAt: at,
          calendarSla: { orgId: other.orgId, afterMinutes: 120 },
        })
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('provider threw'))
        const due = new Date(at.getTime() + 120 * 60_000)
        expect((await pool.query('SELECT sla_due_at,current_node_deadline_at FROM approval_metrics WHERE instance_id=$1', [instanceId])).rows)
          .toEqual([{ sla_due_at: due, current_node_deadline_at: due }])
      } finally {
        warn.mockRestore()
        await pool.query('DELETE FROM approval_instances WHERE id=$1', [instanceId])
      }
    })

    it('core decision trace reports an undeterminable rule under enforce and the shared source with enforce off', async () => {
      const recordId = randomUUID()
      const trace = () => send(other, 'GET', 'decision-trace?category=today_status&workDate=' + day)
      try {
        await pool.query(
          `INSERT INTO attendance_records (id, org_id, user_id, work_date, status, is_workday)
           VALUES ($1,$2,$3,$4,'normal',true)`, [recordId, other.orgId, other.userId, day],
        )
        const enforced = await trace()
        expect(enforced.status, enforced.body.error?.code).toBe(200)
        expect(enforced.body.data).toMatchObject({
          conclusion: { status: 'normal' }, confidence: 'undeterminable',
          basis: expect.arrayContaining([{ source: { kind: 'rule_live', ref: 'none' }, version: { posture: 'undeterminable' } }]),
        })

        vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'false')
        const legacy = await trace()
        expect(legacy.status, legacy.body.error?.code).toBe(200)
        expect(legacy.body.data).toMatchObject({
          conclusion: { status: 'normal' }, confidence: 'partial',
          basis: expect.arrayContaining([{ source: { kind: 'rule_live', ref: 'global_default_rule' }, version: { posture: 'current_live_no_history' } }]),
        })
      } finally {
        vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', 'true')
        await pool.query('DELETE FROM attendance_records WHERE id=$1', [recordId])
      }
    })
  })

  it('auto-absence run and abandon enforce the session org, including for foreign run IDs', async () => {
    const workDate = '2024-02-05'
    const claimed = await attendanceMember(randomUUID(), true)
    const foreign = await attendanceMember(randomUUID(), true)
    const noClaim = await fixture.request(`/api/auth/dev-token?userId=${claimed.userId}&roles=viewer&perms=attendance:admin`,
      undefined, undefined, 'GET')
    expect(noClaim.status).toBe(200)
    expect(noClaim.body.payload).not.toHaveProperty('tenantId')
    const runs = new Map<string, string>()
    for (const owner of [claimed, foreign]) {
      const rule = await send(owner, 'PUT', 'rules/default', { timezone: 'UTC', workingDays: [0, 1, 2, 3, 4, 5, 6] })
      expect(rule.status, rule.body.error?.code).toBe(200)
      const seeded = await pool.query<{ run_id: string }>(`
        INSERT INTO attendance_scheduled_runs
          (org_id, entrypoint, initiator, work_date, generation, accepted_write_posture, target_set_fingerprint, expected_user_count, review_count)
        VALUES ($1,'scheduled','cron',$2,1,'shadow',repeat('a',64),0,0) RETURNING run_id`, [owner.orgId, workDate])
      runs.set(owner.orgId, seeded.rows[0].run_id)
    }
    const abandon = (owner: Actor) => 'auto-absence/scheduled-runs/' + runs.get(owner.orgId) + '/abandon'
    const states = async () => (await pool.query(
      'SELECT *, xmin::text AS row_version FROM attendance_scheduled_runs WHERE work_date=$1 ORDER BY run_id', [workDate],
    )).rows
    const records = async () => (await pool.query(
      'SELECT org_id,user_id,status FROM attendance_records WHERE work_date=$1 ORDER BY org_id', [workDate],
    )).rows
    const before = await states()
    expect(before).toHaveLength(2)
    expect(scheduled.boundary?.resolvesScheduledTimezone).toBe(true)
    const execute = vi.spyOn(scheduled.boundary!, 'executeScheduledRun')
    try {
      for (const [path, body] of [
        ['auto-absence/run', { workDate, orgId: foreign.orgId }],
        [abandon(foreign), { orgId: foreign.orgId }],
      ] as const) {
        expectMissing(await send(claimed, 'POST', path, body), 'Organization')
        const missing = await fixture.request('/api/attendance/' + path, noClaim.body.token, body)
        expect(missing.status).toBe(403)
        expect(missing.body).toEqual({ ok: false, error: {
          code: 'SESSION_ORG_REQUIRED', message: 'An authenticated session organization is required',
        } })
      }
      expect(execute).not.toHaveBeenCalled()
      expect(await states()).toEqual(before)
      expect(await records()).toEqual([])

      // The scheduled-run header has no updated_at. Compare every stored column
      // and the PostgreSQL row version to detect even an update with identical values.
      const foreignRun = before.find(row => row.run_id === runs.get(foreign.orgId))
      expect(foreignRun).toMatchObject({ state: 'running' })
      for (const selector of [undefined, { orgId: claimed.orgId }]) {
        const wrongRun = await send(claimed, 'POST', abandon(foreign), selector)
        const code = 'ATTENDANCE_SCHEDULED_RUN_NOT_FOUND'
        expect(wrongRun.status).toBe(404)
        expect(wrongRun.body).toEqual({ ok: false, error: { code, message: code } })
        expect(await states()).toEqual(before)
      }

      const expectedRun = { ok: true, data: { skipped: false, total: 1, targetUsers: 1, generated: 1, reviewRequired: [] } }
      const padded = claimed.orgId + ' '
      const run = await send(claimed, 'POST', 'auto-absence/run', { orgId: padded, workDate })
      expect([run.status, run.body]).toEqual([200, expectedRun])
      expect(execute.mock.calls).toEqual([[{
        orgId: claimed.orgId, workDate, targetUserIds: [], reviewTargets: [], initiator: 'admin_run',
        legacyDedupHit: false, adminActorId: claimed.userId,
      }]])
      const own = await send(claimed, 'POST', abandon(claimed), { orgId: padded })
      expect([own.status, own.body]).toEqual([200, { ok: true, data: {
        kind: 'abandoned', runId: runs.get(claimed.orgId), completedUserCount: 0,
      } }])
      expect(await records()).toEqual([{ org_id: claimed.orgId, user_id: claimed.userId, status: 'absent' }])
      expect((await states()).find(row => row.org_id === foreign.orgId)).toEqual(before.find(row => row.org_id === foreign.orgId))

      await activate(false)
      const selected = await send(claimed, 'POST', 'auto-absence/run', { orgId: foreign.orgId, workDate })
      expect([selected.status, selected.body]).toEqual([200, expectedRun])
      const abandoned = await send(claimed, 'POST', abandon(foreign), { orgId: foreign.orgId })
      expect([abandoned.status, abandoned.body]).toEqual([200, { ok: true, data: {
        kind: 'abandoned', runId: runs.get(foreign.orgId), completedUserCount: 0,
      } }])
      expect(await records()).toContainEqual({ org_id: foreign.orgId, user_id: foreign.userId, status: 'absent' })
      expect((await states()).map(row => row.state)).toEqual(['abandoned', 'abandoned'])
    } finally {
      execute.mockRestore()
      await pool.query('DELETE FROM attendance_rules WHERE org_id = ANY($1::text[])', [[claimed.orgId, foreign.orgId]])
      await activate(true)
    }
  }, 60_000)

  it('auto-absence run passes padded and whitespace-only body orgs unchanged with enforcement off', async () => {
    await activate(false)
    expect(scheduled.boundary?.resolvesScheduledTimezone).toBe(true)
    const execute = vi.spyOn(scheduled.boundary!, 'executeScheduledRun')
    try {
      const workDate = '2024-02-06'
      for (const orgId of [actor.orgId + ' ', '  ']) {
        await send(actor, 'POST', 'auto-absence/run', { workDate, orgId })
        expect(execute).toHaveBeenLastCalledWith({
          orgId, workDate, targetUserIds: [], reviewTargets: [], initiator: 'admin_run',
          legacyDedupHit: false, adminActorId: actor.userId,
        })
      }
      expect(execute).toHaveBeenCalledTimes(2)
    } finally {
      execute.mockRestore()
      await activate(true)
    }
  }, 60_000)

  describe('AOI-4 registered scheduler jobs through PostgreSQL', () => {
    const shiftJob = 'attendance-auto-shift-auto-write'
    const digestJob = 'attendance-report-digest'
    const jobNames = [shiftJob, digestJob]
    const originalTimezone = process.env.TZ
    // The manually ticked jobs use dates reserved for this block, including in shared rule orgs.
    const firstTick = { date: '2040-02-13', target: '2040-02-14', period: '2040-02-12' }
    const failureTick = { date: '2040-03-01', target: '2040-03-02', period: '2040-02-29' }
    const capTick = { date: '2040-04-01', target: '2040-04-02', period: '2040-03-31' }
    const zoneTick = { date: '2040-06-01', target: '2040-06-02', period: '2040-05-31' }
    const zoneTickNewYorkPeriod = { ...zoneTick, period: '2040-05-30' }
    const committedTicks = [firstTick, failureTick, capTick, zoneTick, zoneTickNewYorkPeriod]
    const fixtureUsers: string[] = []
    const fixtureRules: string[] = []
    let second: Actor
    let group: Awaited<ReturnType<typeof scheduledGroup>>
    let settings: Awaited<ReturnType<typeof snapshotAttendanceSettingsRow>> | undefined
    const ruleOrgs = async () => (await pool.query<{ org_id: string }>(
      'SELECT DISTINCT org_id FROM attendance_rules ORDER BY org_id',
    )).rows.map(row => row.org_id)
    const runOrgs = async (date: string) => (await pool.query<{ org_id: string }>(
      'SELECT org_id FROM attendance_auto_shift_auto_write_runs WHERE target_from=$1 ORDER BY org_id', [date],
    )).rows.map(row => row.org_id)
    const digests = async (period: string) => (await pool.query(
      `SELECT org_id,recipient_user_id,recipient_role,channel,status FROM attendance_notification_deliveries
        WHERE source_type='attendance_report_digest' AND source_id=org_id || ':daily:daily:' || $1
        ORDER BY org_id,recipient_user_id`, [period],
    )).rows
    const expectedDigests = async (orgIds: string[]) => (await pool.query(`
      SELECT m.org_id,m.user_id AS recipient_user_id,'subject' AS recipient_role,'email_smtp' AS channel,'pending' AS status
        FROM user_orgs m JOIN users u ON u.id=m.user_id
        WHERE m.org_id=ANY($1::text[]) AND m.is_active AND u.is_active ORDER BY m.org_id,m.user_id`, [orgIds])).rows
    async function tick(enforce: boolean, fanout: boolean, date: string, time = '12:00:00') {
      const scheduler = await import('../../src/services/AttendanceScheduler')
      const register = vi.spyOn(scheduler, 'registerAttendanceSchedulerJob').mockReturnValue(null)
      try {
        await activate(enforce, fanout)
        const jobs = jobNames.map(name => {
          const job = register.mock.calls.find(([job]) => job.name === name)?.[0]
          if (!job) throw new Error('AOI4_SCHEDULED_JOB_MISSING')
          return job
        })
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(new Date(date + 'T' + time + 'Z'))
        return [await jobs[0].run(), await jobs[1].run()]
      } finally {
        vi.useRealTimers()
        register.mockRestore()
      }
    }

    beforeAll(async () => {
      vi.stubEnv('TZ', 'UTC')
      settings = await snapshotAttendanceSettingsRow(pool)
      const primary = await attendanceMember('default', true)
      fixtureUsers.push(primary.userId)
      // This canonical key sorts after the deliberately failing default org in the J5 query.
      second = await attendanceMember('f' + randomUUID().slice(1), true)
      fixtureUsers.push(second.userId)
      for (const owner of [primary, second]) {
        const rule = await send(owner, 'PUT', 'rules/default', { timezone: 'UTC', workingDays: [0, 1, 2, 3, 4, 5, 6] })
        expect(rule.status, rule.body.error?.code).toBe(200)
        fixtureRules.push(rule.body.data.id)
      }
      group = await scheduledGroup(second.orgId)
      await scheduledUser(group, second.userId, firstTick.target)
      await pool.query(`INSERT INTO attendance_scheduler_scopes (org_id,subject_type,subject_ref,actions,scope,is_active)
        VALUES ($1,'role_tag','system:attendance-auto-shift',ARRAY['dispatch']::text[],$2::jsonb,true)`,
      [second.orgId, JSON.stringify({ userIds: [second.userId] })])
      vi.stubEnv('ATTENDANCE_AUTO_SHIFT_MATCHING_ENABLED', 'true')
      vi.stubEnv('ATTENDANCE_AUTO_SHIFT_AUTO_WRITE_ENABLED', 'true')
      vi.stubEnv('ATTENDANCE_REPORT_DIGEST_ENABLED', 'true')
      await fixture.configure(primary.token, {
        autoShiftMatching: {
          enabled: true, mode: 'auto', maxToleranceMinutes: 30,
          autoWrite: { enabled: true, lookaheadDays: 1, maxAssignmentsPerRun: 10, minConfidence: 'high' },
        },
        attendanceReportDigestPolicy: {
          enabled: true, channel: 'email_smtp',
          cadences: { daily: { enabled: true, sendAt: '00:00', recipients: ['self'] } },
        },
      })
    })
    afterAll(async () => {
      if (originalTimezone === undefined) delete process.env.TZ
      else process.env.TZ = originalTimezone
      vi.stubEnv('ATTENDANCE_AUTO_SHIFT_MATCHING_ENABLED', 'false')
      vi.stubEnv('ATTENDANCE_AUTO_SHIFT_AUTO_WRITE_ENABLED', 'false')
      vi.stubEnv('ATTENDANCE_REPORT_DIGEST_ENABLED', 'false')
      try {
        const client = await pool.connect()
        try {
          await client.query('BEGIN')
          const { rows: runs } = await client.query<{ id: string }>(
            "SELECT id FROM attendance_auto_shift_auto_write_runs WHERE source='scheduler' AND target_from=ANY($1::date[]) AND target_to=target_from",
            [committedTicks.map(tick => tick.target)],
          )
          const runIds = runs.map(run => run.id)
          await client.query('DELETE FROM attendance_shift_assignments WHERE producer_run_id=ANY($1::uuid[])', [runIds])
          // The run foreign key cascades to its run items. The savepoint case rolls back its own rows.
          await client.query('DELETE FROM attendance_auto_shift_auto_write_runs WHERE id=ANY($1::uuid[])', [runIds])
          await client.query(`DELETE FROM attendance_notification_deliveries d
            WHERE d.source_type='attendance_report_digest' AND d.source_id=ANY(
              SELECT d.org_id || ':daily:daily:' || period FROM unnest($1::text[]) AS periods(period)
            )`, [committedTicks.map(tick => tick.period)])
          await client.query('DELETE FROM attendance_rules WHERE id=ANY($1::uuid[])', [fixtureRules])
          if (group) {
            await client.query('DELETE FROM attendance_scheduler_scopes WHERE org_id=$1', [group.orgId])
            await client.query('DELETE FROM attendance_groups WHERE id=$1', [group.groupId])
            await client.query('DELETE FROM attendance_shifts WHERE id=$1', [group.shiftId])
          }
          await client.query('DELETE FROM attendance_events WHERE user_id=ANY($1::text[])', [fixtureUsers])
          const { rows: roles } = await client.query<{ role_id: string }>(
            'DELETE FROM user_roles WHERE user_id=ANY($1::text[]) RETURNING role_id', [fixtureUsers],
          )
          const fixtureRoleIds = roles.map(role => role.role_id).filter(id => id.startsWith('online_clock_reader_'))
          for (const table of ['user_permissions', 'user_namespace_admissions', 'user_orgs', 'user_sessions']) {
            await client.query(`DELETE FROM ${table} WHERE user_id=ANY($1::text[])`, [fixtureUsers])
          }
          await client.query('DELETE FROM role_permissions WHERE role_id=ANY($1::text[])', [fixtureRoleIds])
          await client.query('DELETE FROM roles WHERE id=ANY($1::text[])', [fixtureRoleIds])
          await client.query('DELETE FROM users WHERE id=ANY($1::text[])', [fixtureUsers])
          await client.query('COMMIT')
        } catch (error) {
          await client.query('ROLLBACK')
          throw error
        } finally {
          client.release()
        }
      } finally {
        await restoreAttendanceSettingsRow(pool, settings)
        punchPlugin.resetAttendanceSettingsCacheForTests()
        await activate(true)
      }
    })

    it('matches the single-org SQL, binds, rows and tick results from the pre-fan-out registration', async () => {
      const plugin = requireCjs('../../../../plugins/plugin-attendance/index.cjs')
      const { createAttendanceScheduledOrgJob, runAttendanceAutoShiftAutoWriteOnce } = plugin.__attendanceAutoShiftForTests
      const { runAttendanceReportDigestOnce } = plugin.__attendanceReportDigestForTests
      const client = await pool.connect()
      const logger = { warn: vi.fn(), info: vi.fn() }
      const emitEvent = vi.fn()
      async function capture(registered: boolean) {
        const trace: unknown[] = []
        async function query(sql: string, binds?: unknown[]) {
          const { rows } = await client.query(sql, binds)
          trace.push({ sql, binds, rows })
          return rows
        }
        const trx = { query, __rawClient: client }
        const db = { query, transaction: async <T>(work: (t: typeof trx) => Promise<T>) => {
          trace.push('transaction')
          return work(trx)
        } }
        plugin.resetAttendanceSettingsCacheForTests()
        // The b14e409b2 registration called these unchanged runners with these exact options.
        const options = { logger, emitEvent, enforceSessionOrg: false }
        const results = []
        for (const [name, run] of [[shiftJob, runAttendanceAutoShiftAutoWriteOnce], [digestJob, runAttendanceReportDigestOnce]]) {
          results.push(registered
            ? await createAttendanceScheduledOrgJob(name, run, { ...options, db, fanout: false }).run()
            : await run(db, options))
        }
        const runs = (await client.query("SELECT * FROM attendance_auto_shift_auto_write_runs WHERE target_from='2040-05-02'")).rows
        const deliveries = (await client.query(`SELECT * FROM attendance_notification_deliveries
          WHERE source_id=org_id || ':daily:daily:2040-04-30' ORDER BY source_key`)).rows
        expect(runs).toHaveLength(1)
        expect(deliveries.length).toBeGreaterThan(0)
        // now() is identical on both replays in this transaction. Only freshly generated
        // UUIDs differ. Map those exact UUIDs wherever they recur, retaining bind/row linkage.
        const fresh = [runs[0].id, ...deliveries.map(row => row.id)]
        expect(new Set(fresh).size).toBe(fresh.length)
        const labels = new Map(fresh.map((id, index) => [id, 'generated-' + index]))
        const bytes = JSON.stringify({ trace, results, runs, deliveries }, (_key, value) => labels.get(value) ?? value)
        return createHash('sha256').update(bytes).digest('hex')
      }
      try {
        vi.useFakeTimers({ toFake: ['Date'] })
        vi.setSystemTime(new Date('2040-05-01T12:00:00Z'))
        await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ')
        await client.query('SAVEPOINT baseline')
        const baseline = await capture(false)
        await client.query('ROLLBACK TO SAVEPOINT baseline')
        expect(await capture(true)).toBe(baseline)
      } finally {
        try {
          await client.query('ROLLBACK')
        } finally {
          client.release()
          vi.useRealTimers()
          plugin.resetAttendanceSettingsCacheForTests()
        }
      }
    }, 60_000)

    it('both off and enforce alone keep the default tick result and rows; fan-out alone visits every rule org', async () => {
      const { date, target, period } = firstTick
      const legacyDigests = await expectedDigests(['default'])
      expect(legacyDigests.length).toBeGreaterThan(0)
      const assignments = async () => (await pool.query(
        'SELECT org_id,user_id,shift_id FROM attendance_shift_assignments WHERE user_id=$1 AND start_date=$2',
        [second.userId, target],
      )).rows
      for (const enforce of [false, true]) {
        const [shift, digest] = await tick(enforce, false, date)
        const runs = (await pool.query(`SELECT id,org_id,status,scanned_count,applied_count
          FROM attendance_auto_shift_auto_write_runs WHERE target_from=$1`, [target])).rows
        expect(runs).toHaveLength(enforce ? 2 : 1)
        const runId = (shift as { runId: string }).runId
        expect(runs).toContainEqual({ id: runId, org_id: 'default', status: 'succeeded', scanned_count: 0, applied_count: 0 })
        expect(shift).toEqual({
          ran: true, status: 'succeeded', runId, from: target, to: target, scannedCount: 0,
          candidateCount: 0, appliedCount: 0, skippedCount: 0, errorCount: 0,
        })
        expect(digest).toEqual({ ran: true, cadences: [{
          cadence: 'daily', rowsCreated: enforce ? 0 : legacyDigests.length,
          rowsExisting: enforce ? legacyDigests.length : 0, ownerSkipped: 0, subOwnerSkipped: 0,
        }] })
        expect(await digests(period)).toEqual(legacyDigests)
        expect(await assignments()).toEqual([])
      }
      const listed = await ruleOrgs()
      expect(listed).toContain(second.orgId)
      expect(listed.length).toBeLessThanOrEqual(5)
      const info = vi.spyOn(Logger.prototype, 'info')
      try {
        sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false
        await tick(false, true, date)
        expect(await runOrgs(target)).toEqual([...listed, 'default', 'default'].sort())
        expect(await assignments()).toEqual([{ org_id: second.orgId, user_id: second.userId, shift_id: group.shiftId }])
        expect(await digests(period)).toEqual(await expectedDigests(listed))
        for (const job of jobNames) expect(info).toHaveBeenCalledWith('Attendance scheduled job org fan-out', {
          job, totalOrgs: listed.length, selectedOrgs: listed.length, truncated: false,
        })
      } finally {
        info.mockRestore()
        sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
      }
    }, 60_000)

    it('a failing first org still allows later shift and digest writes for active members only', async () => {
      const { date, target, period } = failureTick
      const listed = await ruleOrgs()
      expect(listed.indexOf('default')).toBeGreaterThanOrEqual(0)
      expect(listed.indexOf(second.orgId)).toBeGreaterThan(listed.indexOf('default'))
      const moved = await attendanceMember(second.orgId, false)
      fixtureUsers.push(moved.userId)
      await scheduledUser(group, moved.userId, target)
      await pool.query(`INSERT INTO attendance_events (id,user_id,org_id,work_date,occurred_at,event_type,source,timezone)
        SELECT gen_random_uuid(),user_id,org_id,$4::date,
               occurred_at + ($4::date - work_date) * interval '1 day',event_type,source,timezone
        FROM attendance_events WHERE org_id=$1 AND user_id=$2 AND work_date=$3`,
      [second.orgId, second.userId, firstTick.target, target])
      await pool.query(`UPDATE attendance_scheduler_scopes SET scope=$2::jsonb
        WHERE org_id=$1 AND subject_ref='system:attendance-auto-shift'`,
      [second.orgId, JSON.stringify({ userIds: [second.userId, moved.userId] })])
      await pool.query('UPDATE user_orgs SET is_active=false WHERE org_id=$1 AND user_id=$2', [second.orgId, moved.userId])
      // The target keeps its scheduled-group and owner rows after the move.
      await pool.query('INSERT INTO user_orgs (org_id,user_id,is_active) VALUES ($1,$2,true)', [randomUUID(), moved.userId])
      await pool.query(`INSERT INTO attendance_group_managers (org_id,group_id,user_id,role)
        SELECT $1,$2,user_id,'owner' FROM unnest($3::text[]) AS managers(user_id)`,
      [second.orgId, group.groupId, [second.userId, moved.userId]])
      const tables = ['attendance_auto_shift_auto_write_runs', 'attendance_notification_deliveries']
      const selfOnly = await snapshotAttendanceSettingsRow(pool)
      const warn = vi.spyOn(Logger.prototype, 'warn')
      try {
        await fixture.configure(second.token, {
          attendanceReportDigestPolicy: { cadences: { daily: { recipients: ['self', 'owner'] } } },
        })
        await pool.query(`CREATE FUNCTION aoi4_fail_one_org() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN RAISE EXCEPTION 'SYNTHETIC_JOB_FAILURE'; END $$`)
        for (const table of tables) await pool.query(`CREATE TRIGGER aoi4_fail_one_org BEFORE INSERT ON ${table}
          FOR EACH ROW WHEN (NEW.org_id='default') EXECUTE FUNCTION aoi4_fail_one_org()`)
        await tick(true, true, date)
        expect(await runOrgs(target)).toEqual(listed.filter(id => id !== 'default'))
        const { rows: items } = await pool.query(`
          SELECT i.user_id,i.status FROM attendance_auto_shift_auto_write_run_items i
          JOIN attendance_auto_shift_auto_write_runs r ON r.id=i.run_id AND r.org_id=i.org_id
          WHERE r.org_id=$1 AND r.target_from=$2`, [second.orgId, target])
        expect(items).toEqual([{ user_id: second.userId, status: 'applied' }])
        const { rows: assignments } = await pool.query(`
          SELECT user_id,shift_id FROM attendance_shift_assignments
          WHERE org_id=$1 AND start_date=$2`, [second.orgId, target])
        expect(assignments).toEqual([{ user_id: second.userId, shift_id: group.shiftId }])
        const deliveries = await digests(period)
        expect(deliveries.some(row => row.org_id === 'default')).toBe(false)
        expect(deliveries.filter(row => row.org_id === second.orgId)).toEqual(expect.arrayContaining(
          ['subject', 'owner'].map(recipient_role => ({
            org_id: second.orgId, recipient_user_id: second.userId, recipient_role, channel: 'email_smtp', status: 'pending',
          })),
        ))
        expect(deliveries.some(row => row.org_id === second.orgId && row.recipient_user_id === moved.userId)).toBe(false)
        for (const job of jobNames) expect(warn).toHaveBeenCalledWith('Attendance scheduled job failed for one org', { job })
      } finally {
        warn.mockRestore()
        for (const table of tables) await pool.query(`DROP TRIGGER IF EXISTS aoi4_fail_one_org ON ${table}`)
        await pool.query('DROP FUNCTION IF EXISTS aoi4_fail_one_org()')
        await restoreAttendanceSettingsRow(pool, selfOnly)
        punchPlugin.resetAttendanceSettingsCacheForTests()
      }
    }, 60_000)

    it('one registered digest tick uses the company timezone of each organization', async () => {
      const setZone = (orgId: string, timezone: string) =>
        pool.query('UPDATE attendance_rules SET timezone=$2 WHERE org_id=$1 AND is_default', [orgId, timezone])
      try {
        await setZone('default', 'Asia/Shanghai')
        await setZone(second.orgId, 'America/New_York')
        // 01:00Z on 1 June: the 1st in Shanghai, still 31 May in New York.
        await tick(false, true, zoneTick.date, '01:00:00')
        expect(await digests(zoneTick.period)).toEqual(expect.arrayContaining(await expectedDigests(['default'])))
        expect((await digests(zoneTick.period)).some(row => row.org_id === second.orgId)).toBe(false)
        expect(await digests(zoneTickNewYorkPeriod.period)).toEqual(await expectedDigests([second.orgId]))
      } finally {
        for (const orgId of ['default', second.orgId]) await setZone(orgId, 'UTC')
      }
    }, 60_000)

    it('a capped tick logs exact counts and leaves the tail outside the default five', async () => {
      const extra = Array.from({ length: 6 }, () => randomUUID())
      const warn = vi.spyOn(Logger.prototype, 'warn')
      try {
        await pool.query(`INSERT INTO attendance_rules (id,org_id,name,timezone,work_start_time,work_end_time,working_days,is_default)
          SELECT gen_random_uuid(),org_id,'cap fixture','UTC','09:00','18:00','[1,2,3,4,5]'::jsonb,true
          FROM unnest($1::text[]) AS orgs(org_id)`, [extra])
        // Every new rule org has a real recipient. An unbounded J4 run must create extra rows.
        await pool.query(`INSERT INTO user_orgs (user_id,org_id,is_active)
          SELECT $1,org_id,true FROM unnest($2::text[]) AS orgs(org_id)`, [second.userId, extra])
        const listed = await ruleOrgs()
        await tick(false, true, capTick.date)
        expect(await runOrgs(capTick.target)).toEqual(listed.slice(0, 5))
        expect(await digests(capTick.period)).toEqual(await expectedDigests(listed.slice(0, 5)))
        for (const job of jobNames) expect(warn).toHaveBeenCalledWith('Attendance scheduled job org fan-out', {
          job, totalOrgs: listed.length, selectedOrgs: 5, truncated: true,
        })
      } finally {
        warn.mockRestore()
        await pool.query('DELETE FROM user_orgs WHERE org_id = ANY($1::text[])', [extra])
        await pool.query('DELETE FROM attendance_rules WHERE org_id = ANY($1::text[])', [extra])
      }
    }, 60_000)
  })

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

  describe('AOI-3b scheduling and leave', () => {
    let delegate: Actor
    let otherDelegate: Actor
    const dispatchDate = '2041-06-14'

    beforeAll(async () => {
      delegate = await attendanceMember(actor.orgId, false)
      otherDelegate = await attendanceMember(other.orgId, false)
      for (const [admin, member] of [[actor, delegate], [other, otherDelegate]]) {
        const groupId = randomUUID()
        await pool.query(
          "INSERT INTO attendance_schedule_groups (id, org_id, name) VALUES ($1,$2,'delegate dispatch fixture')",
          [groupId, admin.orgId],
        )
        // A dispatch scope covers both the user and the user's effective schedule group.
        // This one-day window leaves the auto-matching date free of an existing schedule.
        await pool.query(
          `INSERT INTO attendance_schedule_group_members (org_id, schedule_group_id, user_id, effective_from, effective_to)
           VALUES ($1,$2,$3,$4,$4)`, [admin.orgId, groupId, member.userId, dispatchDate],
        )
        const scope = { userIds: [member.userId], scheduleGroupIds: [groupId] }
        const added = await send(admin, 'POST', 'scheduler-scopes', {
          subjectType: 'user', subjectRef: member.userId, actions: ['dispatch'], scope,
        })
        expect(added.status, added.body.error?.code).toBe(200)
        expect(added.body.data).toMatchObject({ orgId: admin.orgId, subjectRef: member.userId, scope, isActive: true })
      }
    })

    it('updates and deactivates a local delegation and treats foreign scope ids as missing', async () => {
      const scope = { subjectType: 'role_tag', subjectRef: 'crud-fixture', actions: ['view'], scope: { userIds: [delegate.userId] } }
      const created = await send(actor, 'POST', 'scheduler-scopes', scope)
      expect(created.status).toBe(200)
      const ownId = created.body.data.id as string
      const foreign = await send(other, 'POST', 'scheduler-scopes', { ...scope, scope: { userIds: [otherDelegate.userId] } })
      expect(foreign.status).toBe(200)
      const otherId = foreign.body.data.id as string
      const listed = await send(actor, 'GET', 'scheduler-scopes')
      expect(listed.status).toBe(200)
      const ids = listed.body.data.items.map((item: { id: string }) => item.id)
      expect(ids).toContain(ownId)
      expect(ids).not.toContain(otherId)
      const scopeRows = async () => (await pool.query(
        'SELECT * FROM attendance_scheduler_scopes WHERE id IN ($1, $2) ORDER BY id', [ownId, otherId],
      )).rows
      const before = await scopeRows()
      for (const [method, suffix, body] of [
        ['PUT', '', { actions: ['edit'] }], ['POST', '/update', { actions: ['view'] }], ['DELETE', '', undefined],
      ] as const) {
        const missing = await send(actor, method, 'scheduler-scopes/' + randomUUID() + suffix, body)
        expectMissing(missing, 'Scheduler scope')
        const refused = await send(actor, method, 'scheduler-scopes/' + otherId + suffix, body)
        expect([refused.status, refused.raw]).toEqual([missing.status, missing.raw])
      }
      expect(await scopeRows()).toEqual(before)
      for (const [method, suffix, actions] of [['PUT', '', ['edit']], ['POST', '/update', ['view']]] as const) {
        const saved = await send(actor, method, 'scheduler-scopes/' + ownId + suffix, { actions })
        expect(saved.status).toBe(200)
        expect(saved.body.data).toMatchObject({ id: ownId, orgId: actor.orgId, actions, isActive: true })
      }
      expect((await send(actor, 'DELETE', 'scheduler-scopes/' + ownId)).status).toBe(200)
      const after = await scopeRows()
      expect(after.find(row => row.id === ownId)).toMatchObject({ org_id: actor.orgId, actions: ['view'], is_active: false })
      expect(after.find(row => row.id === otherId)).toEqual(before.find(row => row.id === otherId))
    })

    it('matches and writes only the local user when both orgs have a matching shift, group and punches', async () => {
      vi.stubEnv('ATTENDANCE_AUTO_SHIFT_MATCHING_ENABLED', 'true')
      await fixture.configure(actor.token, {
        autoShiftMatching: { enabled: true, mode: 'apply', minConfidenceToApply: 'high', maxToleranceMinutes: 30 },
      })
      const date = '2041-06-13'
      const localGroup = await scheduledGroup(actor.orgId)
      const localItem = await scheduledUser(localGroup, delegate.userId, date)
      const foreignItem = await scheduledUser(await scheduledGroup(other.orgId), otherDelegate.userId, date)
      // A transfer can leave perfectly matching attendance data behind in the former organization.
      const staleItem = await scheduledUser(localGroup, otherDelegate.userId, date)
      const missing = randomUUID()
      const previewPath = 'auto-shift-matching/preview'
      const applyPath = 'auto-shift-matching/apply'
      const positive = await send(other, 'POST', previewPath, { from: date, userIds: [otherDelegate.userId] })
      expect(positive.status).toBe(200)
      expect(positive.body.data.items).toEqual([expect.objectContaining({ candidateShiftId: foreignItem.candidateShiftId })])
      const preview = await send(actor, 'POST', previewPath, { from: date, userIds: [delegate.userId, otherDelegate.userId, missing] })
      expect(preview.status).toBe(200)
      expect(preview.body.data.items).toMatchObject([localItem])
      expect(preview.body.data.skipped).toHaveLength(2)
      for (const userId of [otherDelegate.userId, missing]) {
        expect(preview.body.data.skipped).toContainEqual({ userId, workDate: date, reason: 'not_scheduled_shift_group' })
      }
      const groupPreview = await send(actor, 'POST', previewPath, { from: date, attendanceGroupIds: [localGroup.groupId] })
      expect(groupPreview.status).toBe(200)
      expect(groupPreview.body.data).toMatchObject({ items: [localItem], skipped: [], total: 1 })
      for (const [member, item] of [[delegate, localItem], [otherDelegate, foreignItem]] as const) {
        const denied = await send(member, 'POST', applyPath, { items: [{ ...item, workDate: dispatchDate }] })
        expect(denied.status).toBe(403)
        expect(denied.body.error.code).toBe('FORBIDDEN')
      }
      const assignments = async () => (await pool.query(
        'SELECT org_id, user_id, shift_id, producer_run_id FROM attendance_shift_assignments WHERE user_id = ANY($1::text[]) ORDER BY user_id',
        [[delegate.userId, otherDelegate.userId, missing]],
      )).rows
      expect(await assignments()).toEqual([])
      const staleAndAbsent = [staleItem, { ...staleItem, userId: missing }]
      const applied = await send(actor, 'POST', applyPath, { items: [localItem, ...staleAndAbsent] })
      expect(applied.status, applied.body.error?.code).toBe(200)
      expect(applied.body.data).toMatchObject({
        totalApplied: 1, totalSkipped: 2,
        applied: [{ userId: delegate.userId, assignment: { orgId: actor.orgId, shiftId: localItem.candidateShiftId } }],
      })
      const expectedSkips = [otherDelegate.userId, missing].map(userId => ({
        userId, workDate: date, candidateShiftId: localGroup.shiftId, reason: 'not_scheduled_shift_group',
      }))
      expect(applied.body.data.skipped).toEqual(expectedSkips)
      expect(await assignments()).toEqual([{
        org_id: actor.orgId, user_id: delegate.userId, shift_id: localItem.candidateShiftId, producer_run_id: applied.body.data.runId,
      }])

      // A pre-transfer assignment must not reveal its id via the early replay check.
      await pool.query(
        `INSERT INTO attendance_shift_assignments
          (id, org_id, user_id, shift_id, start_date, end_date, producer_type, producer_ref_id, producer_key, producer_run_id)
         VALUES ($1,$2,$3,$4,$5,$5,'auto_shift_match',$6,$7,$6)`,
        [randomUUID(), actor.orgId, otherDelegate.userId, localGroup.shiftId, date, randomUUID(), otherDelegate.userId + ':' + date],
      )
      const beforeReplay = await assignments()
      const replay = await send(actor, 'POST', applyPath, { items: staleAndAbsent })
      expect(replay.status).toBe(200)
      expect(replay.body.data).toMatchObject({ applied: [], totalApplied: 0, totalSkipped: 2 })
      expect(replay.body.data.skipped).toEqual(expectedSkips)
      expect(await assignments()).toEqual(beforeReplay)
    }, 60_000)

    it('lists only session-org auto-write runs and their skip reasons', async () => {
      const runIds = [randomUUID(), randomUUID()]
      for (const [index, org] of [actor, other].entries()) {
        await pool.query(
          "INSERT INTO attendance_auto_shift_auto_write_runs (id, org_id, target_from, target_to) VALUES ($1,$2,'2042-02-01','2042-02-01')",
          [runIds[index], org.orgId],
        )
        await pool.query(
          `INSERT INTO attendance_auto_shift_auto_write_run_items (run_id, org_id, user_id, work_date, status, reason)
           VALUES ($1,$2,$3,'2042-02-01','skipped',$4)`, [runIds[index], org.orgId, org.userId, 'fixture-' + index],
        )
      }
      // This is a list. An unrecognized runId query parameter cannot select a foreign run.
      const path = 'auto-shift-matching/auto-write-runs'
      const missing = await send(actor, 'GET', path + '?runId=' + randomUUID())
      expect(missing.status).toBe(200)
      expect(missing.body.data).toMatchObject({
        total: 1, items: [{ id: runIds[0], orgId: actor.orgId, skipReasons: [{ reason: 'fixture-0', count: 1 }] }],
      })
      const foreign = await send(actor, 'GET', path + '?runId=' + runIds[1])
      expect([foreign.status, foreign.raw]).toEqual([missing.status, missing.raw])
    })

    it('reads session-org balance history after a transfer and refuses a foreign adjustment', async () => {
      const payload = { userId: otherDelegate.userId, deltaMinutes: 60, reason: 'fixture adjustment' }
      const path = 'annual-leave-manual-adjustment'
      const grant = await send(other, 'POST', path, payload)
      expect(grant.status).toBe(200)
      const balance = (member: Actor, userId: string) => send(member, 'GET', 'leave-balances?userId=' + userId)
      const foreignBalance = await balance(other, otherDelegate.userId)
      expect(foreignBalance.status).toBe(200)
      expect(foreignBalance.body.data.summary.remainingMinutes).toBeGreaterThanOrEqual(60)
      const foreignOnly = await balance(actor, otherDelegate.userId)
      expect(foreignOnly.status).toBe(200)
      expect(foreignOnly.body.data).toMatchObject({ activeLots: [], recentEvents: [], summary: {
        grantedMinutes: 0, remainingMinutes: 0, exhaustedMinutes: 0, expiredMinutes: 0,
      } })
      const absentId = randomUUID()
      const absentBalance = await balance(actor, absentId)
      expect(absentBalance.status).toBe(200)
      expect(foreignOnly.raw).toBe(absentBalance.raw.replace(
        JSON.stringify(absentId), JSON.stringify(otherDelegate.userId),
      ))
      // Old lots and ledger entries survive a transfer. The positive control records them
      // through the normal admin operation before that membership becomes inactive.
      await pool.query('INSERT INTO user_orgs (user_id, org_id, is_active) VALUES ($1,$2,true)', [otherDelegate.userId, actor.orgId])
      const beforeTransfer = await send(actor, 'POST', path, { ...payload, deltaMinutes: 25 })
      expect(beforeTransfer.status).toBe(200)
      const prior = await balance(actor, otherDelegate.userId)
      expect(prior.status).toBe(200)
      expect(prior.body.data.summary.remainingMinutes).toBe(25)
      expect(prior.body.data.activeLots).toHaveLength(1)
      expect(prior.body.data.recentEvents).toHaveLength(1)
      await pool.query('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [otherDelegate.userId, actor.orgId])
      const history = await balance(actor, otherDelegate.userId)
      expect([history.status, history.raw]).toEqual([prior.status, prior.raw])
      const state = async () => Promise.all([
        pool.query('SELECT * FROM attendance_leave_manual_adjustments ORDER BY id'),
        pool.query('SELECT * FROM attendance_leave_balances ORDER BY id'),
        pool.query('SELECT * FROM attendance_leave_balance_events ORDER BY id'),
      ]).then(results => results.map(result => result.rows))
      const before = await state()
      const missing = await send(actor, 'POST', path, { ...payload, userId: randomUUID() })
      expect(missing.status).toBe(404)
      expect(missing.body.error.code).toBe('USER_NOT_IN_ORG')
      const cross = await send(actor, 'POST', path, payload)
      expect([cross.status, cross.raw]).toEqual([missing.status, missing.raw])
      expect(await state()).toEqual(before)
    })

    it('keeps accrual runs, dry-run items, real grants and ledger events in the session org', async () => {
      await fixture.configure(actor.token, {
        annualLeavePolicy: {
          enabled: true, tenureMode: 'company_tenure', standardDayMinutes: 480, timezone: 'UTC',
          tiers: [{ minYears: 1, maxYears: null, days: 5 }], carryover: { enabled: false },
        },
      })
      await pool.query("UPDATE users SET hire_date = '2030-01-01' WHERE id IN ($1,$2)", [delegate.userId, otherDelegate.userId])
      const run = async (admin: Actor, dryRun: boolean) => {
        const result = await send(admin, 'POST', 'annual-leave-accrual/run', { period: 2042, asOf: '2042-12-31', dryRun })
        expect(result.status, result.body.error?.code).toBe(200)
        expect(result.body.data).toMatchObject({ periodKey: 'annual:2042', dryRun })
        return result.body.data.runId as string
      }
      for (const dryRun of [true, false]) {
        const runId = await run(actor, dryRun)
        const header = await pool.query('SELECT org_id, dry_run FROM attendance_leave_accrual_runs WHERE id=$1', [runId])
        expect(header.rows).toEqual([{ org_id: actor.orgId, dry_run: dryRun }])
        const items = await pool.query('SELECT id, org_id, user_id, status FROM attendance_leave_accrual_run_items WHERE run_id=$1 ORDER BY user_id', [runId])
        expect(items.rows.length).toBeGreaterThan(0)
        expect(items.rows.every(row => row.org_id === actor.orgId && row.user_id !== otherDelegate.userId)).toBe(true)
        expect(items.rows).toContainEqual(expect.objectContaining({ user_id: delegate.userId, status: 'granted' }))
        for (const table of ['attendance_leave_balances', 'attendance_leave_balance_events']) {
          const ledger = await pool.query(
            `SELECT org_id, user_id FROM ${table} WHERE source_type='annual_accrual' AND source_id=ANY($1::text[]) ORDER BY user_id`,
            [items.rows.map(row => row.id)],
          )
          if (dryRun) expect(ledger.rows).toEqual([])
          else expect(ledger.rows).toEqual(items.rows.filter(row => row.status === 'granted')
            .map(row => ({ org_id: actor.orgId, user_id: row.user_id })))
        }
      }
      const foreignRun = await run(other, false)
      const adjust = (runId: string) => send(actor, 'POST', 'annual-leave-manual-adjustment', {
        userId: delegate.userId, deltaMinutes: 30, reason: 'run correction', runId,
      })
      const absent = await adjust(randomUUID())
      expect(absent.status).toBe(422)
      expect(absent.body.error.code).toBe('ANNUAL_LEAVE_ADJUST_RUN_NOT_FOUND')
      const foreign = await adjust(foreignRun)
      expect([foreign.status, foreign.raw]).toEqual([absent.status, absent.raw])
      expect((await pool.query('SELECT id FROM attendance_leave_manual_adjustments WHERE run_id=$1', [foreignRun])).rows).toEqual([])
    }, 60_000)

    it('backfills only session lots and reports foreign item and header provenance as missing', async () => {
      const run = async (orgId: string) => (await pool.query<{ id: string }>(
        `INSERT INTO attendance_leave_accrual_runs
          (org_id, period_key, leave_type_code, policy_version, tenure_mode, timezone, standard_day_minutes, tiers, triggered_by, dry_run, as_of)
         VALUES ($1,'annual:2043','annual','{"carryover":{"enabled":false}}','company_tenure','UTC',480,'[]','manual',false,'2043-12-31') RETURNING id`,
        [orgId],
      )).rows[0].id
      const item = async (runId: string, member: Actor) => (await pool.query<{ id: string }>(
        `INSERT INTO attendance_leave_accrual_run_items (run_id, org_id, user_id, leave_type_code, status)
         VALUES ($1,$2,$3,'annual','granted') RETURNING id`, [runId, member.orgId, member.userId],
      )).rows[0].id
      const lot = async (member: Actor, itemId: string) => (await pool.query<{ id: string }>(
        `INSERT INTO attendance_leave_balances
          (org_id,user_id,leave_type_code,amount_minutes,remaining_minutes,source_type,source_id,source_key,status)
         VALUES ($1,$2,'annual',480,480,'annual_accrual',$3,$4,'active') RETURNING id`,
        [member.orgId, member.userId, itemId, randomUUID()],
      )).rows[0].id
      const foreignRunId = await run(other.orgId)
      const foreignItem = await item(foreignRunId, otherDelegate)
      const valid = await lot(delegate, await item(await run(actor.orgId), delegate))
      const otherLot = await lot(otherDelegate, foreignItem)
      const foreignItemLot = await lot(delegate, foreignItem)
      const missingItemLot = await lot(delegate, randomUUID())
      // The FK requires an existing header, but permits an item and its header to have different orgs.
      const foreignHeaderLot = await lot(delegate, await item(foreignRunId, delegate))
      const allLots = [valid, otherLot, foreignItemLot, missingItemLot, foreignHeaderLot]
      try {
        await activate(false)
        const legacy = await send(other, 'POST', 'annual-leave-expiry-backfill', { dryRun: true, orgId: actor.orgId })
        expect(legacy.status).toBe(200)
        expect(legacy.body.data).toEqual({
          scanned: 4, updated: 1, skipped: 3, dryRun: true,
          reasons: { INVALID_RUN_ITEM: 1, INVALID_RUN: 1, MISSING_RUN_ITEM: 1 },
        })
        const fallback = await send(other, 'POST', 'annual-leave-expiry-backfill', { dryRun: true })
        expect(fallback.status).toBe(200)
        expect(fallback.body.data.scanned).toBe(0)
      } finally {
        await activate(true)
      }
      for (const dryRun of [true, false]) {
        const result = await send(actor, 'POST', 'annual-leave-expiry-backfill', { dryRun })
        expect(result.status, result.body.error?.code).toBe(200)
        expect(result.body.data).toEqual({ scanned: 4, updated: 1, skipped: 3, dryRun, reasons: { MISSING_RUN_ITEM: 2, MISSING_RUN: 1 } })
        const dated = await pool.query('SELECT id, expires_at FROM attendance_leave_balances WHERE id=ANY($1::uuid[])', [allLots])
        expect(dated.rows).toHaveLength(5)
        for (const row of dated.rows) {
          expect(row.expires_at?.toISOString() ?? null).toBe(!dryRun && row.id === valid ? '2044-01-01T00:00:00.000Z' : null)
        }
      }
    })
  })

  it('switch off preserves a switcher-selected save and a selector-free default-org delete', async () => {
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

  it('the scheduled auto-write job applies only to active members of the job org under enforce and writes stale targets with policy off', async () => {
    const orgId = 'default'
    const date = '2041-06-13'
    const member = await attendanceMember(orgId, true)
    const moved = await attendanceMember(orgId, false)
    const inactiveMembership = await attendanceMember(orgId, false)
    const inactiveUser = await attendanceMember(orgId, false)
    const caseVariant = await attendanceMember(orgId, false)
    const excludedIds = [moved.userId, inactiveMembership.userId, inactiveUser.userId, caseVariant.userId]
    const userIds = [member.userId, ...excludedIds]
    const rule = await send(member, 'PUT', 'rules/default', { timezone: 'UTC', workingDays: [0, 1, 2, 3, 4, 5, 6] })
    expect(rule.status, rule.body.error?.code).toBe(200)
    const group = await scheduledGroup(orgId)
    for (const userId of userIds) await scheduledUser(group, userId, date)
    await pool.query('UPDATE user_orgs SET org_id=$1 WHERE user_id=$2 AND org_id=$3', [other.orgId, moved.userId, orgId])
    await pool.query('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [inactiveMembership.userId, orgId])
    await pool.query('UPDATE users SET is_active=false WHERE id=$1', [inactiveUser.userId])
    await pool.query('UPDATE user_orgs SET org_id=$1 WHERE user_id=$2 AND org_id=$3', ['Default', caseVariant.userId, orgId])
    const { rows: memberships } = await pool.query(
      `SELECT m.user_id, m.org_id, m.is_active AS membership_active, u.is_active AS user_active
       FROM user_orgs m JOIN users u ON u.id = m.user_id
       WHERE m.user_id = ANY($1::text[])`, [userIds],
    )
    expect(memberships).toHaveLength(5)
    expect(memberships).toEqual(expect.arrayContaining([
      { user_id: member.userId, org_id: orgId, membership_active: true, user_active: true },
      { user_id: moved.userId, org_id: other.orgId, membership_active: true, user_active: true },
      { user_id: inactiveMembership.userId, org_id: orgId, membership_active: false, user_active: true },
      { user_id: inactiveUser.userId, org_id: orgId, membership_active: true, user_active: false },
      { user_id: caseVariant.userId, org_id: 'Default', membership_active: true, user_active: true },
    ]))
    await pool.query(
      `INSERT INTO attendance_scheduler_scopes (org_id, subject_type, subject_ref, actions, scope, is_active)
       VALUES ($1, 'role_tag', 'system:attendance-auto-shift', ARRAY['dispatch']::text[], $2::jsonb, true)`,
      [orgId, JSON.stringify({ userIds })],
    )
    vi.stubEnv('ATTENDANCE_AUTO_SHIFT_MATCHING_ENABLED', 'true')
    vi.stubEnv('ATTENDANCE_AUTO_SHIFT_AUTO_WRITE_ENABLED', 'true')
    await fixture.configure(member.token, {
      autoShiftMatching: {
        enabled: true, mode: 'auto', maxToleranceMinutes: 30,
        autoWrite: { enabled: true, lookaheadDays: 1, maxAssignmentsPerRun: 10, minConfidence: 'high' },
      },
    })

    // Run the callback registered by each activation against its production database adapter.
    const attendanceScheduler = await import('../../src/services/AttendanceScheduler')
    const register = vi.spyOn(attendanceScheduler, 'registerAttendanceSchedulerJob').mockReturnValue(null)
    async function tick(enforce: boolean) {
      register.mockClear()
      await activate(enforce)
      const job = register.mock.calls.find(([job]) => job.name === 'attendance-auto-shift-auto-write')?.[0]
      if (!job) throw new Error('Scheduled auto-write job missing')
      vi.useFakeTimers({ toFake: ['Date'] })
      try {
        vi.setSystemTime(new Date(2041, 5, 12, 12))
        return await job.run() as { runId: string }
      } finally {
        vi.useRealTimers()
      }
    }
    const items = async (runId: string) => (await pool.query(
      'SELECT user_id, status, reason FROM attendance_auto_shift_auto_write_run_items WHERE run_id=$1', [runId],
    )).rows
    const assignments = async () => (await pool.query(
      `SELECT user_id, org_id, shift_id, producer_run_id FROM attendance_shift_assignments
       WHERE user_id = ANY($1::text[])`, [userIds],
    )).rows
    try {
      const enforced = await tick(true)
      expect(enforced).toMatchObject({
        ran: true, status: 'succeeded', scannedCount: 1, candidateCount: 1, appliedCount: 1, skippedCount: 0, errorCount: 0,
      })
      expect(await items(enforced.runId)).toEqual([{ user_id: member.userId, status: 'applied', reason: null }])
      const memberAssignment = { user_id: member.userId, org_id: orgId, shift_id: group.shiftId, producer_run_id: enforced.runId }
      expect(await assignments()).toEqual([memberAssignment])

      const off = await tick(false)
      expect(off).toMatchObject({
        ran: true, status: 'succeeded', scannedCount: 5, candidateCount: 4, appliedCount: 4, skippedCount: 1, errorCount: 0,
      })
      const offItems = await items(off.runId)
      expect(offItems).toHaveLength(5)
      expect(offItems).toContainEqual({ user_id: member.userId, status: 'skipped', reason: 'already_scheduled' })
      const after = await assignments()
      expect(after).toHaveLength(5)
      expect(after).toContainEqual(memberAssignment)
      for (const userId of excludedIds) {
        expect(offItems).toContainEqual({ user_id: userId, status: 'applied', reason: null })
        expect(after).toContainEqual({ user_id: userId, org_id: orgId, shift_id: group.shiftId, producer_run_id: off.runId })
      }
    } finally {
      register.mockRestore()
      vi.stubEnv('ATTENDANCE_AUTO_SHIFT_AUTO_WRITE_ENABLED', 'false')
      await activate(true)
    }
  }, 60_000)
})

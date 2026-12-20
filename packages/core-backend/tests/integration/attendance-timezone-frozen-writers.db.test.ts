// A day whose timezone context is frozen (it has a companion row) keeps that zone
// through every legacy writer: the admin result edit, the import commit, untokened
// and outdoor_punch approvals. Converted from a local real-PostgreSQL reproduction:
// before the fix those writers re-zoned the record to today's rule while the companion
// kept the frozen zone, and the record list, the export and every org-wide source
// change then failed with 409 until the day was repaired.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { getObjectFieldId } from '../../src/multitable/provisioning'
import { createOnlinePunchDbFixture, punchClock } from '../utils/attendance-online-punch-db'
import { seedAuthoritativePrior } from '../utils/attendance-record-calculation-prior'

if (!process.env.ATTENDANCE_TEST_DATABASE_URL) throw new Error('ATTENDANCE_TIMEZONE_FROZEN_WRITERS_REAL_DATABASE_REQUIRED')
const requireCjs = createRequire(import.meta.url)
const companionStore = requireCjs('../../../../plugins/plugin-attendance/lib/attendance-timezone-companion-store.cjs') as {
  assertFrozenRecordTimezones?: (
    trx: { query: (sql: string, values?: unknown[]) => Promise<unknown[]> },
    HttpError: new (status: number, code: string, message: string) => Error,
    input: { orgId: string, writes: Array<{ recordId: string, timezone: string }> },
  ) => Promise<void>
}
const plugin = requireCjs('../../../../plugins/plugin-attendance/index.cjs') as {
  __attendanceW4c2LivePunchAdaptersForTests: {
    applyLivePunchProjectionLegacyV1: (trx: unknown, args: Record<string, unknown>, merge: unknown) => Promise<unknown>
  }
}

const live = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
const FROZEN_CONFLICT = 'ATTENDANCE_TIMEZONE_FROZEN_CONTEXT_CONFLICT'

// Every case owns its own past work date, later than the previous case's, so no case
// touches another case's day, and the punch seam clock is only set within the current
// case's days. The result edit window (180 days by default) is measured against the real
// clock. Zones without DST only. With the first day 150 days ago and six-day gaps, at most
// 25 cases fit (the health check punches on day+2, which must not reach today).
const today = new Date().toISOString().slice(0, 10)
const shift = (date: string, days: number) => new Date(Date.parse(date + 'T00:00:00Z') + days * 86_400_000).toISOString().slice(0, 10)
const at = (date: string, time: string) => `${date}T${time}:00.000Z`
let nextCaseDay = shift(today, -150)
function caseDay() { const day = nextCaseDay; nextCaseDay = shift(nextCaseDay, 6); return day }
let holidayOffset = 30
const caseIt = (name: string, fn: () => Promise<void>) => it(name, fn, 240_000)

class TestHttpError extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}

describe('frozen timezone context survives legacy writers (real HTTP/PostgreSQL)', () => {
  let admin: Awaited<ReturnType<typeof live.user>>

  async function call(route: string, token: string, body?: Record<string, unknown>, method = 'POST') {
    const response = await fetch(live.getBaseUrl() + route, {
      method,
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const raw = await response.text()
    let json: any = null
    try { json = JSON.parse(raw) } catch { json = null }
    return { status: response.status, json, raw }
  }
  const codeOf = (response: { json: any }) => response.json?.error?.code ?? null

  async function employeeUser() {
    const employee = await live.user(false)
    await live.pool.query("UPDATE users SET activation_status='activated' WHERE id=ANY($1::text[])", [[employee.userId, admin.userId]])
    await live.pool.query("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'attendance:write')", [employee.userId])
    return employee
  }

  async function rows(userId: string) {
    const records = (await live.pool.query(`SELECT id, work_date::text AS work_date, timezone, status, late_minutes,
        (meta ? 'manual_result_edit') AS has_manual_marker
      FROM attendance_records WHERE org_id=$1 AND user_id=$2 ORDER BY work_date`, [live.orgId, userId])).rows
    const companions = (await live.pool.query(`SELECT record_id, work_date::text AS work_date, timezone,
        frame_snapshot->'context'->'rule'->>'timezone' AS rule_timezone
      FROM attendance_timezone_context_companions WHERE org_id=$1 AND user_id=$2 ORDER BY work_date`, [live.orgId, userId])).rows
    return { records, companions }
  }
  async function recordOn(userId: string, day: string) {
    const { records, companions } = await rows(userId)
    return { record: records.find(row => row.work_date === day), companion: companions.find(row => row.work_date === day) }
  }

  async function saveDefault(timezone: string, clock: string, times?: { start: string, end: string }) {
    punchClock.setOnlinePunchInstantForTests(clock)
    const loaded = await call(`/api/attendance/rules/default?orgId=${live.orgId}`, admin.token, undefined, 'GET')
    expect(loaded.status, loaded.raw).toBe(200)
    const rule = loaded.json.data
    const body: Record<string, unknown> = {
      name: rule.name, timezone, workStartTime: times?.start ?? rule.workStartTime, workEndTime: times?.end ?? rule.workEndTime,
      lateGraceMinutes: Number(rule.lateGraceMinutes) || 0, earlyGraceMinutes: Number(rule.earlyGraceMinutes) || 0,
      roundingMinutes: Number(rule.roundingMinutes) || 0, workingDays: rule.workingDays, orgId: live.orgId,
    }
    if (rule.severeLateThresholdMinutes !== undefined) body.severeLateThresholdMinutes = rule.severeLateThresholdMinutes
    if (rule.absenceLateThresholdMinutes !== undefined) body.absenceLateThresholdMinutes = rule.absenceLateThresholdMinutes
    return call('/api/attendance/rules/default', admin.token, body, 'PUT')
  }
  async function mustSaveDefault(timezone: string, clock: string, times?: { start: string, end: string }) {
    const saved = await saveDefault(timezone, clock, times)
    expect(saved.status, saved.raw).toBe(200)
  }

  async function punch(token: string, eventType: 'check_in' | 'check_out', instant: string, meta?: Record<string, unknown>) {
    punchClock.setOnlinePunchInstantForTests(instant)
    return call('/api/attendance/punch', token, { orgId: live.orgId, eventType, operationId: randomUUID(), ...(meta ? { meta } : {}) })
  }

  // Punch day D under the UTC default rule: 09:00Z in, 17:15Z out (early leave).
  async function freezeDay(employee: { token: string, userId: string }, day: string, times = { in: '09:00', out: '17:15' }) {
    await mustSaveDefault('UTC', at(shift(day, -1), '20:00'))
    const inResp = await punch(employee.token, 'check_in', at(day, times.in))
    expect(inResp.status, inResp.raw).toBe(200)
    const outResp = await punch(employee.token, 'check_out', at(day, times.out))
    expect(outResp.status, outResp.raw).toBe(200)
    const { record, companion } = await recordOn(employee.userId, day)
    expect(companion?.record_id).toBe(record?.id)
    return { recordId: String(record?.id), companionZone: String(companion?.timezone) }
  }

  async function resultEdit(recordId: string, targetStatus = 'normal') {
    return call('/api/attendance/anomaly-result-edits', admin.token, {
      orgId: live.orgId, recordId, expectedCalculationId: null, expectedCalculationVersion: null,
      targetStatus, reason: 'synthetic frozen writer check', evidence: [], idempotencyKey: randomUUID(),
    })
  }

  // Rows with the given work-date strings, each punched 08:50Z-18:05Z on its own day.
  async function importRowDates(userId: string, dates: Array<[workDate: string, day: string]>) {
    const prepared = await call('/api/attendance/import/prepare', admin.token, { orgId: live.orgId })
    expect(prepared.status, prepared.raw).toBe(200)
    return call('/api/attendance/import/commit', admin.token, {
      orgId: live.orgId, userId, mode: 'override', idempotencyKey: 'frozen-writers-' + randomUUID(),
      commitToken: prepared.json.data.commitToken,
      rows: dates.map(([workDate, day]) => ({ userId, workDate, fields: { firstInAt: at(day, '08:50'), lastOutAt: at(day, '18:05') } })),
    })
  }

  async function importCommit(userId: string, importRows: Array<{ day: string, in: string, out: string }>, extra: Record<string, unknown> = {}) {
    const prepared = await call('/api/attendance/import/prepare', admin.token, { orgId: live.orgId })
    expect(prepared.status, prepared.raw).toBe(200)
    return call('/api/attendance/import/commit', admin.token, {
      ...extra,
      orgId: live.orgId, userId, mode: 'override', idempotencyKey: 'frozen-writers-' + randomUUID(),
      commitToken: prepared.json.data.commitToken,
      rows: importRows.map(row => ({ userId, workDate: row.day, fields: { firstInAt: at(row.day, row.in), lastOutAt: at(row.day, row.out) } })),
    })
  }

  async function importCommitAsync(userId: string, day: string, times: { in: string, out: string }) {
    const prepared = await call('/api/attendance/import/prepare', admin.token, { orgId: live.orgId })
    expect(prepared.status, prepared.raw).toBe(200)
    const started = await call('/api/attendance/import/commit-async', admin.token, {
      orgId: live.orgId, userId, mode: 'override', idempotencyKey: 'frozen-writers-async-' + randomUUID(),
      commitToken: prepared.json.data.commitToken,
      rows: [{ userId, workDate: day, fields: { firstInAt: at(day, times.in), lastOutAt: at(day, times.out) } }],
    })
    expect(started.status, started.raw).toBe(200)
    const jobId = started.json.data.job.id
    const deadline = Date.now() + 60_000
    for (;;) {
      const job = await call(`/api/attendance/import/jobs/${jobId}?orgId=${live.orgId}`, admin.token, undefined, 'GET')
      expect(job.status, job.raw).toBe(200)
      if (['completed', 'failed', 'canceled'].includes(job.json.data.status)) return job.json.data
      if (Date.now() > deadline) throw new Error('import job did not finish: ' + job.json.data.status)
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }

  // The day reads and every org-wide source change succeed, and the stored zone is the frozen one.
  async function expectHealthy(employee: { token: string, userId: string }, day: string, frozenZone: string, currentZone: string) {
    const { record, companion } = await recordOn(employee.userId, day)
    expect(record?.timezone).toBe(frozenZone)
    if (companion) expect(companion.timezone).toBe(record?.timezone)
    const list = await call(`/api/attendance/records?orgId=${live.orgId}&from=${day}&to=${day}`, employee.token, undefined, 'GET')
    expect(list.status, list.raw).toBe(200)
    expect(list.json.data.items.map((item: { timezone: string }) => item.timezone)).toEqual([frozenZone])
    const adminList = await call(`/api/attendance/records?orgId=${live.orgId}&userId=${employee.userId}&from=${day}&to=${day}`, admin.token, undefined, 'GET')
    expect(adminList.status, adminList.raw).toBe(200)
    expect(adminList.json.data.items.map((item: { timezone: string }) => item.timezone)).toEqual([frozenZone])
    const csv = await call(`/api/attendance/export?format=csv&from=${day}&to=${day}&header=code`, employee.token, undefined, 'GET')
    expect(csv.status, csv.raw).toBe(200)
    const exported = await call(`/api/attendance/export?format=json&from=${day}&to=${day}`, employee.token, undefined, 'GET')
    expect(exported.status, exported.raw).toBe(200)
    // The export shows the record's zone as its local-offset label, not the raw zone id.
    const exportLabels: Record<string, string> = { UTC: '+00:00', 'Asia/Tokyo': '+09:00 · 东京' }
    expect(exportLabels[frozenZone], `export label for ${frozenZone}`).toBeDefined()
    expect(exported.json.data.items.map((item: { attendance_timezone: string }) => item.attendance_timezone))
      .toEqual([exportLabels[frozenZone]])
    const other = currentZone === 'UTC' ? 'Asia/Shanghai' : 'UTC'
    const quiet = at(shift(day, 1), '20:00')
    const same = await saveDefault(currentZone, quiet)
    expect(same.status, same.raw).toBe(200)
    const changed = await saveDefault(other, quiet)
    expect(changed.status, changed.raw).toBe(200)
    punchClock.setOnlinePunchInstantForTests(quiet)
    const holiday = await call('/api/attendance/holidays', admin.token, {
      date: shift(today, holidayOffset++), name: 'synthetic frozen writer holiday', isWorkingDay: false,
    })
    expect(holiday.status, holiday.raw).toBeLessThan(300)
    const nextIn = await punch(employee.token, 'check_in', at(shift(day, 2), '09:00'))
    expect(nextIn.status, nextIn.raw).toBe(200)
    const nextOut = await punch(employee.token, 'check_out', at(shift(day, 2), '18:30'))
    expect(nextOut.status, nextOut.raw).toBe(200)
  }

  // Manufactures a record whose zone disagrees with its frozen companion. Triggers are off in
  // its own transaction on its own client, so the damage can still be made once a database
  // guard refuses a re-zone of a frozen record.
  async function tamperZone(recordId: string, timezone: string) {
    const client = await live.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query("SET LOCAL session_replication_role = 'replica'")
      await client.query('UPDATE attendance_records SET timezone=$1 WHERE id=$2 AND org_id=$3', [timezone, recordId, live.orgId])
      await client.query('COMMIT')
    } catch (error) {
      await client.query('ROLLBACK')
      throw error
    } finally { client.release() }
  }

  beforeAll(async () => {
    punchClock.setOnlinePunchInstantForTests(at(shift(nextCaseDay, -2), '20:00'))
    admin = await live.start()
    await live.pool.query("UPDATE users SET activation_status='activated' WHERE id=$1", [admin.userId])
  }, 180_000)

  afterAll(async () => {
    punchClock.setOnlinePunchInstantForTests(null)
    await live.stop()
  }, 60_000)

  caseIt('C1 result edit after a default-rule zone change keeps the frozen zone', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    const { recordId } = await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    const edit = await resultEdit(recordId)
    expect(edit.status, edit.raw).toBe(200)
    const { record } = await recordOn(employee.userId, day)
    expect(record).toMatchObject({ timezone: 'UTC', status: 'normal', has_manual_marker: true })
    await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C2 import commit after a default-rule zone change computes in the frozen zone', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    // 08:50Z-18:05Z is on time for 09:00-18:00 UTC and late for 09:00-18:00 Asia/Shanghai.
    const committed = await importCommit(employee.userId, [{ day, in: '08:50', out: '18:05' }])
    expect(committed.status, committed.raw).toBe(200)
    const { record } = await recordOn(employee.userId, day)
    expect(record).toMatchObject({ timezone: 'UTC', status: 'normal' })
    await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C2b async import commit after a zone change computes in the frozen zone', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    // The async path re-checks full-import authority from durable grants: attendance
    // namespace admission plus a role that carries attendance:import.
    const importRole = 'frozen_writer_importer_' + randomUUID()
    await live.pool.query("INSERT INTO roles (id,name) VALUES ($1,'frozen writer importer')", [importRole])
    await live.pool.query("INSERT INTO role_permissions (role_id,permission_code) VALUES ($1,'attendance:import')", [importRole])
    await live.pool.query('INSERT INTO user_roles (user_id,role_id) VALUES ($1,$2)', [admin.userId, importRole])
    await live.pool.query(`INSERT INTO user_namespace_admissions (user_id,namespace,enabled,source)
      VALUES ($1,'attendance',true,'test_fixture') ON CONFLICT DO NOTHING`, [admin.userId])
    const job = await importCommitAsync(employee.userId, day, { in: '08:50', out: '18:05' })
    expect(job.status, JSON.stringify(job)).toBe('completed')
    const { record } = await recordOn(employee.userId, day)
    expect(record).toMatchObject({ timezone: 'UTC', status: 'normal' })
    await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C3 untokened time_correction approval on a frozen day keeps the frozen zone', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    punchClock.setOnlinePunchInstantForTests(at(day, '19:00'))
    const created = await call('/api/attendance/requests', employee.token, {
      orgId: live.orgId, workDate: day, requestType: 'time_correction',
      requestedInAt: at(day, '09:00'), requestedOutAt: at(day, '18:00'),
      reason: 'synthetic untokened correction', operationId: randomUUID(),
    })
    expect(created.status, created.raw).toBe(201)
    const requestId = created.json.data.request.id
    // An old pending request carries no timezone token (same precedent as the legacy-repair suite).
    await live.pool.query("UPDATE attendance_requests SET metadata = metadata - 'timezoneContextV1' WHERE id=$1 AND org_id=$2", [requestId, live.orgId])
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    const approved = await call(`/api/attendance/requests/${requestId}/approve`, admin.token, { orgId: live.orgId })
    expect(approved.status, approved.raw).toBe(200)
    const { record } = await recordOn(employee.userId, day)
    expect(record?.timezone).toBe('UTC')
    await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C4 outdoor_punch approval on a frozen day keeps the frozen zone, rule and calendar', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    const flow = await call('/api/attendance/approval-flows', admin.token, { orgId: live.orgId, name: 'frozen writer outdoor', requestType: 'outdoor_punch', isActive: true, steps: [] })
    expect(flow.status, flow.raw).toBeLessThan(300)
    await live.configure(admin.token, { punchPolicy: { outdoor: { requireApproval: true, requireNote: false, requirePhoto: false } } })
    try {
      await mustSaveDefault('UTC', at(shift(day, -1), '20:00'))
      const inResp = await punch(employee.token, 'check_in', at(day, '09:00'))
      expect(inResp.status, inResp.raw).toBe(200)
      const outdoor = await punch(employee.token, 'check_out', at(day, '17:15'), { outdoor: true })
      expect(outdoor.status, outdoor.raw).toBeLessThan(300)
      const pending = (await live.pool.query(`SELECT id FROM attendance_requests WHERE org_id=$1 AND user_id=$2
        AND request_type='outdoor_punch' AND status='pending'`, [live.orgId, employee.userId])).rows
      expect(pending).toHaveLength(1)
      const before = await recordOn(employee.userId, day)
      expect(before.companion?.timezone).toBe('UTC')
      // After the freeze the day becomes a holiday and the default rule moves to 10:00-19:00 in another
      // zone. The approval computes with the frozen frame: a working day, 09:00-18:00 UTC with the
      // 10-minute early grace, so 09:00Z-17:15Z leaves 35 minutes early. It is not an off day.
      punchClock.setOnlinePunchInstantForTests(at(day, '19:00'))
      const holiday = await call('/api/attendance/holidays', admin.token, {
        date: day, name: 'synthetic post-freeze outdoor holiday', isWorkingDay: false,
      })
      expect(holiday.status, holiday.raw).toBe(201)
      await mustSaveDefault('Asia/Shanghai', at(day, '20:00'), { start: '10:00', end: '19:00' })
      const approved = await call(`/api/attendance/requests/${pending[0].id}/approve`, admin.token, { orgId: live.orgId })
      expect(approved.status, approved.raw).toBe(200)
      const stored = (await live.pool.query(`SELECT timezone, is_workday, status, late_minutes, early_leave_minutes, work_minutes
        FROM attendance_records WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`, [live.orgId, employee.userId, day])).rows
      expect(stored).toEqual([{ timezone: 'UTC', is_workday: true, status: 'early_leave', late_minutes: 0, early_leave_minutes: 35, work_minutes: 495 }])
    } finally {
      await live.configure(admin.token, { punchPolicy: { outdoor: { requireApproval: false } } })
      // Later cases expect the 09:00-18:00 default.
      await mustSaveDefault('Asia/Shanghai', at(day, '20:30'), { start: '09:00', end: '18:00' })
    }
    await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C5 a shift with its own zone does not re-zone a day frozen in the policy zone', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    const created = await call('/api/attendance/shifts', admin.token, {
      orgId: live.orgId, name: 'frozen writer tokyo shift', timezone: 'Asia/Tokyo', start_time: '09:00', end_time: '18:00',
      is_overnight: false, late_grace_minutes: 0, early_grace_minutes: 0, rounding_minutes: 0, working_days: [0, 1, 2, 3, 4, 5, 6],
    })
    expect(created.status, created.raw).toBe(201)
    const assigned = await call('/api/attendance/assignments', admin.token, {
      orgId: live.orgId, userId: employee.userId, shiftId: String(created.json.data.id), startDate: day, endDate: day, isActive: true,
    })
    expect(assigned.status, assigned.raw).toBe(201)
    const { recordId, companionZone } = await freezeDay(employee, day)
    expect(companionZone).toBe('UTC')
    const edit = await resultEdit(recordId)
    expect(edit.status, edit.raw).toBe(200)
    expect((await recordOn(employee.userId, day)).record?.timezone).toBe(companionZone)
    const committed = await importCommit(employee.userId, [{ day, in: '08:50', out: '18:05' }])
    expect(committed.status, committed.raw).toBe(200)
    expect((await recordOn(employee.userId, day)).record?.timezone).toBe(companionZone)
    await expectHealthy(employee, day, companionZone, 'UTC')
  })

  caseIt('C7 a day without a companion keeps today\'s behaviour, also in a mixed import batch', async () => {
    const employee = await employeeUser()
    const frozenDay = caseDay()
    const plainDay = shift(frozenDay, 1)
    await freezeDay(employee, frozenDay)
    const seeded = await importCommit(employee.userId, [{ day: plainDay, in: '09:30', out: '18:05' }])
    expect(seeded.status, seeded.raw).toBe(200)
    const plain = await recordOn(employee.userId, plainDay)
    expect(plain.record?.timezone).toBe('UTC')
    expect(plain.companion).toBeUndefined()
    await mustSaveDefault('Asia/Shanghai', at(plainDay, '20:00'))
    // Frozen day first: its zone must not leak into the next row of the same batch.
    const mixed = await importCommit(employee.userId, [
      { day: frozenDay, in: '08:50', out: '18:05' },
      { day: plainDay, in: '09:30', out: '18:05' },
    ])
    expect(mixed.status, mixed.raw).toBe(200)
    expect((await recordOn(employee.userId, frozenDay)).record).toMatchObject({ timezone: 'UTC', status: 'normal' })
    const reimported = await recordOn(employee.userId, plainDay)
    expect(reimported.record?.timezone).toBe('Asia/Shanghai')
    expect(reimported.companion).toBeUndefined()
    // 09:30Z is late for 09:00 Asia/Shanghai (01:00Z): the day is an editable anomaly.
    expect(reimported.record?.status).not.toBe('normal')
    const edit = await resultEdit(String(reimported.record?.id))
    expect(edit.status, edit.raw).toBe(200)
    expect((await recordOn(employee.userId, plainDay)).record?.timezone).toBe('Asia/Shanghai')
    const list = await call(`/api/attendance/records?orgId=${live.orgId}&from=${plainDay}&to=${plainDay}`, employee.token, undefined, 'GET')
    expect(list.status, list.raw).toBe(200)
    expect(list.json.data.items[0].attendanceTimeContext?.timezoneSource ?? 'legacy_record').toBe('legacy_record')
    expect((await recordOn(employee.userId, plainDay)).companion).toBeUndefined()
    await expectHealthy(employee, frozenDay, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C8 an already diverged day heals on its next edit and on its next import', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    const { recordId } = await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    // Manufacture the pre-fix damage: the record re-zoned to today's rule.
    await tamperZone(recordId, 'Asia/Shanghai')
    const broken = await call(`/api/attendance/records?orgId=${live.orgId}&from=${day}&to=${day}`, employee.token, undefined, 'GET')
    expect(broken.status, broken.raw).toBe(409)
    expect(codeOf(broken)).toBe('ATTENDANCE_TIMEZONE_STORED_CONTEXT_INVALID')
    const refused = await saveDefault('UTC', at(day, '21:00'))
    expect(refused.status, refused.raw).toBe(409)
    expect(codeOf(refused)).toBe('ATTENDANCE_TIMEZONE_FROZEN_WINDOW_INVALID')
    const edit = await resultEdit(recordId)
    expect(edit.status, edit.raw).toBe(200)
    expect((await recordOn(employee.userId, day)).record?.timezone).toBe('UTC')
    await tamperZone(recordId, 'Asia/Shanghai')
    const committed = await importCommit(employee.userId, [{ day, in: '08:50', out: '18:05' }])
    expect(committed.status, committed.raw).toBe(200)
    expect((await recordOn(employee.userId, day)).record?.timezone).toBe('UTC')
    await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C9 the plugin guard refuses only a write that changes a frozen zone', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    const { recordId } = await freezeDay(employee, day)
    const plainDay = shift(day, 1)
    const seeded = await importCommit(employee.userId, [{ day: plainDay, in: '09:00', out: '18:00' }])
    expect(seeded.status, seeded.raw).toBe(200)
    const plainId = String((await recordOn(employee.userId, plainDay)).record?.id)
    const guard = companionStore.assertFrozenRecordTimezones
    expect(typeof guard).toBe('function')
    const trx = { query: async (sql: string, values?: unknown[]) => (await live.pool.query(sql, values ?? [])).rows }
    await expect(guard!(trx, TestHttpError, { orgId: live.orgId, writes: [{ recordId, timezone: 'Asia/Tokyo' }] }))
      .rejects.toMatchObject({ status: 409, code: FROZEN_CONFLICT })
    await expect(guard!(trx, TestHttpError, { orgId: live.orgId, writes: [{ recordId, timezone: 'UTC' }] })).resolves.toBeUndefined()
    await expect(guard!(trx, TestHttpError, { orgId: live.orgId, writes: [{ recordId: plainId, timezone: 'Asia/Tokyo' }] })).resolves.toBeUndefined()
    await expect(guard!(trx, TestHttpError, { orgId: live.orgId, writes: [] })).resolves.toBeUndefined()
  })

  caseIt('C10 the single-row upsert refuses to re-zone a frozen day with the plugin code', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    const wholeRecords = async (query: (sql: string, values: unknown[]) => Promise<{ rows: unknown[] }>) =>
      (await query('SELECT * FROM attendance_records WHERE org_id=$1 AND user_id=$2 ORDER BY work_date, id', [live.orgId, employee.userId])).rows
    const before = await wholeRecords((sql, values) => live.pool.query(sql, values))
    const client = await live.pool.connect()
    let failure: any = null
    let insideRefusedWriter: unknown[] = []
    try {
      await client.query('BEGIN')
      const trx = { query: async (sql: string, values?: unknown[]) => (await client.query(sql, values ?? [])).rows }
      try {
        await plugin.__attendanceW4c2LivePunchAdaptersForTests.applyLivePunchProjectionLegacyV1(trx, {
          orgId: live.orgId, userId: employee.userId, workDate: day, eventType: 'check_out',
          occurredAt: at(day, '17:30'), source: 'manual', location: null, meta: null,
          timezone: 'Asia/Tokyo', requestTimezone: 'UTC', isWorkday: true, enforceSessionOrg: false,
        }, null)
      } catch (error) { failure = error }
      // Read on the writer's own connection before the rollback: the refusal came before any write.
      insideRefusedWriter = await wholeRecords((sql, values) => client.query(sql, values))
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
    expect(failure).toMatchObject({ status: 409, code: FROZEN_CONFLICT })
    expect(insideRefusedWriter).toEqual(before)
  })

  caseIt('C12 an import on a frozen day keeps its rule set and today\'s calendar; only the zone is pinned', async () => {
    const employee = await employeeUser()
    const frozenDay = caseDay()
    const plainDay = shift(frozenDay, 1)
    await freezeDay(employee, frozenDay)
    const ruleSet = await call('/api/attendance/rule-sets', admin.token, {
      orgId: live.orgId, name: 'frozen writer rule set ' + randomUUID(),
      config: { rule: { workStartTime: '10:00', workEndTime: '19:00', workingDays: [0, 1, 2, 3, 4, 5, 6] } },
    })
    expect(ruleSet.status, ruleSet.raw).toBe(201)
    const ruleSetId = String(ruleSet.json.data.id)
    // Identical instants on both days: 09:30Z-19:05Z is on time for the rule set's 10:00-19:00
    // and late for the frozen default 09:00-18:00 (base computed late, 20 minutes).
    const committed = await importCommit(employee.userId, [
      { day: frozenDay, in: '09:30', out: '19:05' },
      { day: plainDay, in: '09:30', out: '19:05' },
    ], { ruleSetId })
    expect(committed.status, committed.raw).toBe(200)
    const plain = await recordOn(employee.userId, plainDay)
    expect(plain.companion).toBeUndefined()
    // The companion-less day proves the rule set applied.
    expect(plain.record).toMatchObject({ timezone: 'UTC', status: 'normal', late_minutes: 0 })
    const frozen = await recordOn(employee.userId, frozenDay)
    expect(frozen.companion?.timezone).toBe('UTC')
    expect({ timezone: frozen.record?.timezone, status: frozen.record?.status, late: frozen.record?.late_minutes })
      .toEqual({ timezone: 'UTC', status: plain.record?.status, late: plain.record?.late_minutes })
    // After a default-zone change the frozen day keeps its zone and still takes the rule set's times.
    await mustSaveDefault('Asia/Shanghai', at(plainDay, '20:00'))
    const again = await importCommit(employee.userId, [{ day: frozenDay, in: '09:30', out: '19:05' }], { ruleSetId })
    expect(again.status, again.raw).toBe(200)
    expect((await recordOn(employee.userId, frozenDay)).record).toMatchObject({ timezone: 'UTC', status: 'normal', late_minutes: 0 })
    await expectHealthy(employee, frozenDay, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C13 rejecting an untokened request on a frozen day does not need an active requester', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    punchClock.setOnlinePunchInstantForTests(at(day, '19:00'))
    const created = await call('/api/attendance/requests', employee.token, {
      orgId: live.orgId, workDate: day, requestType: 'time_correction',
      requestedInAt: at(day, '09:00'), requestedOutAt: at(day, '18:00'),
      reason: 'synthetic untokened correction to reject', operationId: randomUUID(),
    })
    expect(created.status, created.raw).toBe(201)
    const requestId = created.json.data.request.id
    await live.pool.query("UPDATE attendance_requests SET metadata = metadata - 'timezoneContextV1' WHERE id=$1 AND org_id=$2", [requestId, live.orgId])
    const before = await rows(employee.userId)
    // Reject writes no attendance record, so it needs no frozen target and no active requester.
    await live.pool.query('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [employee.userId, live.orgId])
    try {
      const rejected = await call(`/api/attendance/requests/${requestId}/reject`, admin.token, { orgId: live.orgId, comment: 'synthetic rejection' })
      expect(rejected.status, rejected.raw).toBe(200)
    } finally {
      await live.pool.query('UPDATE user_orgs SET is_active=true WHERE user_id=$1 AND org_id=$2', [employee.userId, live.orgId])
    }
    const request = (await live.pool.query('SELECT status FROM attendance_requests WHERE id=$1 AND org_id=$2', [requestId, live.orgId])).rows
    expect(request).toEqual([{ status: 'rejected' }])
    expect(await rows(employee.userId)).toEqual(before)
  })

  async function untokenedRequest(employee: { token: string }, day: string, body: Record<string, unknown>) {
    punchClock.setOnlinePunchInstantForTests(at(day, '19:00'))
    const created = await call('/api/attendance/requests', employee.token, {
      orgId: live.orgId, workDate: day, reason: 'synthetic untokened frozen writer', operationId: randomUUID(),
      ...body,
    })
    expect(created.status, created.raw).toBe(201)
    const requestId = created.json.data.request.id as string
    await live.pool.query("UPDATE attendance_requests SET metadata = metadata - 'timezoneContextV1' WHERE id=$1 AND org_id=$2", [requestId, live.orgId])
    return requestId
  }

  async function fullRows(userId: string) {
    const records = (await live.pool.query(
      'SELECT * FROM attendance_records WHERE org_id=$1 AND user_id=$2 ORDER BY work_date, id',
      [live.orgId, userId],
    )).rows
    const companions = (await live.pool.query(
      'SELECT * FROM attendance_timezone_context_companions WHERE org_id=$1 AND user_id=$2 ORDER BY work_date, record_id',
      [live.orgId, userId],
    )).rows
    return { records, companions }
  }

  async function calendarFacts(userId: string, day: string) {
    const record = (await live.pool.query(
      `SELECT timezone, status, is_workday, late_minutes, early_leave_minutes, work_minutes
       FROM attendance_records WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`,
      [live.orgId, userId, day],
    )).rows[0]
    return { record, companion: (await recordOn(userId, day)).companion }
  }

  caseIt('C14 untokened leave approval on a frozen day keeps the frozen zone', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    const leaveType = await call('/api/attendance/leave-types', admin.token, {
      orgId: live.orgId, name: 'frozen writer leave ' + randomUUID(), requiresApproval: true, paid: true,
    })
    expect(leaveType.status, leaveType.raw).toBe(201)
    const requestId = await untokenedRequest(employee, day, {
      requestType: 'leave', leaveTypeId: leaveType.json.data.id,
      requestedInAt: at(day, '09:00'), requestedOutAt: at(day, '12:00'),
    })
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    const approved = await call(`/api/attendance/requests/${requestId}/approve`, admin.token, { orgId: live.orgId })
    expect(approved.status, approved.raw).toBe(200)
    expect((await recordOn(employee.userId, day)).record?.timezone).toBe('UTC')
    await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C15 untokened overtime approval on a frozen day keeps the frozen zone', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    // Overtime approval refuses to freeze an anchor without one published shift.
    // The shift is assigned before the punch, as in C5: the day still freezes in the policy zone.
    const shift = await call('/api/attendance/shifts', admin.token, {
      orgId: live.orgId, name: 'frozen writer shanghai shift ' + randomUUID(), timezone: 'Asia/Shanghai',
      start_time: '09:00', end_time: '18:00', is_overnight: false, late_grace_minutes: 0,
      early_grace_minutes: 0, rounding_minutes: 0, working_days: [0, 1, 2, 3, 4, 5, 6],
    })
    expect(shift.status, shift.raw).toBe(201)
    const assigned = await call('/api/attendance/assignments', admin.token, {
      orgId: live.orgId, userId: employee.userId, shiftId: String(shift.json.data.id),
      startDate: day, endDate: day, isActive: true,
    })
    expect(assigned.status, assigned.raw).toBe(201)
    const { companionZone } = await freezeDay(employee, day)
    expect(companionZone).toBe('UTC')
    const rule = await call('/api/attendance/overtime-rules', admin.token, {
      orgId: live.orgId, name: 'frozen writer overtime ' + randomUUID(), minMinutes: 0, roundingMinutes: 1, requiresApproval: true,
    })
    expect(rule.status, rule.raw).toBe(201)
    const requestId = await untokenedRequest(employee, day, {
      requestType: 'overtime', overtimeRuleId: rule.json.data.id,
      requestedInAt: at(day, '09:00'), requestedOutAt: at(day, '10:00'),
    })
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    const approved = await call(`/api/attendance/requests/${requestId}/approve`, admin.token, { orgId: live.orgId })
    expect(approved.status, approved.raw).toBe(200)
    expect((await recordOn(employee.userId, day)).record?.timezone).toBe('UTC')
    await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C16 untokened missed_check_in approval on a frozen day keeps the frozen zone', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    const requestId = await untokenedRequest(employee, day, {
      requestType: 'missed_check_in', requestedInAt: at(day, '09:00'),
    })
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    const approved = await call(`/api/attendance/requests/${requestId}/approve`, admin.token, { orgId: live.orgId })
    expect(approved.status, approved.raw).toBe(200)
    expect((await recordOn(employee.userId, day)).record?.timezone).toBe('UTC')
    await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C17 cancelling an untokened request on a frozen day leaves the frozen rows unchanged', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    const requestId = await untokenedRequest(employee, day, {
      requestType: 'time_correction', requestedInAt: at(day, '09:00'), requestedOutAt: at(day, '18:00'),
    })
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    const before = await fullRows(employee.userId)
    const cancelled = await call(`/api/attendance/requests/${requestId}/cancel`, employee.token, {
      orgId: live.orgId, comment: 'synthetic frozen cancel',
    })
    expect(cancelled.status, cancelled.raw).toBe(200)
    const request = (await live.pool.query('SELECT status FROM attendance_requests WHERE id=$1 AND org_id=$2', [requestId, live.orgId])).rows
    expect(request).toEqual([{ status: 'cancelled' }])
    expect(await fullRows(employee.userId)).toEqual(before)
    await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C18 cleaning-apply on a frozen day keeps the frozen zone', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    const { recordId } = await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    // The route's seed reads a completed calculation. A punched legacy day has none, so this
    // copies the report-suite prior (shadow: the record's zone and projection owner stay put).
    await seedAuthoritativePrior(live.pool, live.orgId, employee.userId, recordId, day, 'shadow')
    await live.pool.query("INSERT INTO user_roles (user_id, role_id) VALUES ($1, 'attendance_admin') ON CONFLICT DO NOTHING", [admin.userId])
    await live.pool.query("INSERT INTO user_permissions (user_id, permission_code) VALUES ($1, 'multitable:write') ON CONFLICT DO NOTHING", [admin.userId])
    await live.pool.query(`INSERT INTO user_namespace_admissions (user_id, namespace, enabled, source)
      VALUES ($1, 'attendance', true, 'test_fixture') ON CONFLICT DO NOTHING`, [admin.userId])
    await live.configure(admin.token, { attendanceMultitableCleaningPolicy: { enabled: true } })
    try {
      const catalog = await call('/api/attendance/report-fields/sync', admin.token, { orgId: live.orgId })
      expect(catalog.status, catalog.raw).toBe(200)
      const sync = await call('/api/attendance/report-records/sync', admin.token, {
        orgId: live.orgId, userId: employee.userId, from: day, to: day,
      })
      expect(sync.status, sync.raw).toBe(200)
      expect(sync.json.data.degraded, sync.raw).not.toBe(true)
      const field = (code: string) => getObjectFieldId(live.orgId + ':attendance', 'attendance_report_records', code)
      const projection = await live.pool.query<{ id: string, version: number }>(`UPDATE meta_records p
        SET data = p.data || $3::jsonb, version = version + 1
        FROM attendance_report_projection_anchors a
        WHERE p.id = a.projection_record_id AND a.canonical_record_id = $1 AND a.org_id = $2
        RETURNING p.id, p.version`, [recordId, live.orgId, JSON.stringify({
        [field('cleaning_requested')]: true,
        [field('cleaning_reason')]: 'synthetic frozen writer correction',
      })])
      expect(projection.rows, sync.raw).toHaveLength(1)
      // The apply body is strict { expectedVersion }. The legacy report resolver reads orgId
      // from the query, the same way the session-org suite selects an org.
      const applied = await call(`/api/attendance/report-records/${projection.rows[0].id}/cleaning-apply?orgId=${live.orgId}`, admin.token, {
        expectedVersion: Number(projection.rows[0].version),
      })
      expect(applied.status, applied.raw).toBe(200)
      expect((await recordOn(employee.userId, day)).record).toMatchObject({ timezone: 'UTC', status: 'normal', has_manual_marker: true })
      await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
    } finally {
      await live.configure(admin.token, { attendanceMultitableCleaningPolicy: { enabled: false } })
    }
  })

  caseIt('C19 legacy import into a frozen day keeps the frozen zone', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    // 08:50Z-18:05Z is on time for 09:00-18:00 UTC and late for 09:00-18:00 Asia/Shanghai.
    const imported = await call('/api/attendance/import', admin.token, {
      orgId: live.orgId, userId: employee.userId, mode: 'override',
      rows: [{ userId: employee.userId, workDate: day, fields: { firstInAt: at(day, '08:50'), lastOutAt: at(day, '18:05') } }],
    })
    expect(imported.status, imported.raw).toBe(200)
    const { record } = await recordOn(employee.userId, day)
    expect(record).toMatchObject({ timezone: 'UTC', status: 'normal' })
    await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C20 import after a post-freeze holiday uses the current calendar and the frozen zone', async () => {
    const employee = await employeeUser()
    const frozenDay = caseDay()
    const plainDay = shift(frozenDay, 1)
    await freezeDay(employee, frozenDay)
    await mustSaveDefault('Asia/Shanghai', at(frozenDay, '20:00'))
    punchClock.setOnlinePunchInstantForTests(at(shift(plainDay, 1), '20:00'))
    for (const date of [frozenDay, plainDay]) {
      const holiday = await call('/api/attendance/holidays', admin.token, {
        date, name: 'synthetic frozen calendar ' + date, isWorkingDay: false,
      })
      expect(holiday.status, holiday.raw).toBe(201)
    }
    // 09:00Z-18:00Z is a normal working day. A holiday makes both days off; only the zone differs.
    const committed = await importCommit(employee.userId, [
      { day: frozenDay, in: '09:00', out: '18:00' },
      { day: plainDay, in: '09:00', out: '18:00' },
    ])
    expect(committed.status, committed.raw).toBe(200)
    const frozen = await calendarFacts(employee.userId, frozenDay)
    const plain = await calendarFacts(employee.userId, plainDay)
    const calendar = (facts: Awaited<ReturnType<typeof calendarFacts>>) => ({
      status: facts.record?.status,
      workday: facts.record?.is_workday,
      late: Number(facts.record?.late_minutes),
      early: Number(facts.record?.early_leave_minutes),
      work: Number(facts.record?.work_minutes),
    })
    expect(calendar(frozen)).toEqual(calendar(plain))
    expect(calendar(frozen)).toMatchObject({ status: 'off', workday: false, late: 0, early: 0 })
    expect(frozen.record?.timezone).toBe('UTC')
    expect(frozen.companion?.timezone).toBe('UTC')
    expect(plain.record?.timezone).toBe('Asia/Shanghai')
    expect(plain.companion).toBeUndefined()
    await expectHealthy(employee, frozenDay, 'UTC', 'Asia/Shanghai')
  })

  caseIt('K17 cancelling an untokened request on a frozen day leaves the record and companion untouched', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    const { recordId } = await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    punchClock.setOnlinePunchInstantForTests(at(day, '21:00'))
    const created = await call('/api/attendance/requests', employee.token, {
      orgId: live.orgId, workDate: day, requestType: 'time_correction',
      requestedInAt: at(day, '09:00'), requestedOutAt: at(day, '18:00'),
      reason: 'K17 untokened correction to cancel', operationId: randomUUID(),
    })
    expect(created.status, created.raw).toBe(201)
    const requestId = created.json.data.request.id
    await live.pool.query("UPDATE attendance_requests SET metadata = metadata - 'timezoneContextV1' WHERE id=$1 AND org_id=$2", [requestId, live.orgId])
    const wholeRows = async () => (await live.pool.query(`SELECT
        (SELECT r::text FROM attendance_records r WHERE r.id=$1 AND r.org_id=$2) AS record,
        (SELECT c::text FROM attendance_timezone_context_companions c WHERE c.record_id=$1 AND c.org_id=$2) AS companion`, [recordId, live.orgId])).rows[0]
    const before = await wholeRows()
    expect(before.record).toEqual(expect.any(String))
    expect(before.companion).toEqual(expect.any(String))
    await live.pool.query('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [employee.userId, live.orgId])
    let cancelled: Awaited<ReturnType<typeof call>>
    try {
      cancelled = await call(`/api/attendance/requests/${requestId}/cancel`, employee.token, {})
    } finally {
      await live.pool.query('UPDATE user_orgs SET is_active=true WHERE user_id=$1 AND org_id=$2', [employee.userId, live.orgId])
    }
    expect(cancelled.status, cancelled.raw).toBe(200)
    const request = (await live.pool.query('SELECT status FROM attendance_requests WHERE id=$1 AND org_id=$2', [requestId, live.orgId])).rows
    expect(request).toEqual([{ status: 'cancelled' }])
    expect(await wholeRows()).toEqual(before)
    await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('K20 import honours a post-freeze holiday and pins only the frozen zone', async () => {
    const employee = await employeeUser()
    const frozenDay = caseDay()
    const plainDay = shift(frozenDay, 1)
    await freezeDay(employee, frozenDay)
    punchClock.setOnlinePunchInstantForTests(at(plainDay, '20:00'))
    for (const day of [frozenDay, plainDay]) {
      const holiday = await call('/api/attendance/holidays', admin.token, {
        date: day, name: 'K20 post-freeze holiday', isWorkingDay: false,
      })
      expect(holiday.status, holiday.raw).toBe(201)
    }
    await mustSaveDefault('Asia/Shanghai', at(plainDay, '20:00'))
    const committed = await importCommit(employee.userId, [
      { day: frozenDay, in: '09:30', out: '18:05' },
      { day: plainDay, in: '09:30', out: '18:05' },
    ])
    expect(committed.status, committed.raw).toBe(200)
    const imported = (await live.pool.query(`SELECT work_date::text, timezone, is_workday, status,
        work_minutes, late_minutes, early_leave_minutes
      FROM attendance_records WHERE org_id=$1 AND user_id=$2 AND work_date=ANY($3::date[]) ORDER BY work_date`,
      [live.orgId, employee.userId, [frozenDay, plainDay]])).rows
    expect(imported).toHaveLength(2)
    const frozen = imported.find(row => row.work_date === frozenDay)
    const plain = imported.find(row => row.work_date === plainDay)
    expect(frozen?.timezone).toBe('UTC')
    expect(plain?.timezone).toBe('Asia/Shanghai')
    expect((await recordOn(employee.userId, plainDay)).companion).toBeUndefined()
    const calendarAndMetrics = (record: any) => ({
      isWorkday: record.is_workday, status: record.status, workMinutes: record.work_minutes,
      lateMinutes: record.late_minutes, earlyLeaveMinutes: record.early_leave_minutes,
    })
    expect(calendarAndMetrics(frozen)).toEqual(calendarAndMetrics(plain))
    expect(frozen?.is_workday).toBe(false)
    await expectHealthy(employee, frozenDay, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C21 an import past the prefetch limits pins a frozen day written in a form the calendar step leaves as is', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    // A row more than 366 days away exceeds the default prefetch span, so each row reads its own frozen
    // day. The calendar step leaves 'day 00:00:00+08' as is: the frozen lookup must use the flush guard's
    // date key. The import's zone (Asia/Shanghai) is not the frozen zone (UTC).
    const far = shift(day, -400)
    const committed = await importRowDates(employee.userId, [[far, far], [day + ' 00:00:00+08', day], [shift(day, 1), shift(day, 1)]])
    expect(committed.status, committed.raw).toBe(200)
    const { records, companions } = await rows(employee.userId)
    expect(records.map(row => [row.work_date, row.timezone]))
      .toEqual([[far, 'Asia/Shanghai'], [day, 'UTC'], [shift(day, 1), 'Asia/Shanghai']])
    expect(companions.map(row => [row.work_date, row.timezone])).toEqual([[day, 'UTC']])
  })

  caseIt('C22 an import attributes a frozen day\'s wall-clock punch in the frozen zone, not the shift zone', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    // A 09:00-18:00 shift with no zone of its own (stored as UTC) is published for the day before and
    // the day. As in C5, the punch freezes the shift day in the policy zone, here Asia/Tokyo.
    const created = await call('/api/attendance/shifts', admin.token, {
      orgId: live.orgId, name: 'frozen writer zoneless shift', start_time: '09:00', end_time: '18:00',
      is_overnight: false, late_grace_minutes: 0, early_grace_minutes: 0, rounding_minutes: 0, working_days: [0, 1, 2, 3, 4, 5, 6],
    })
    expect(created.status, created.raw).toBe(201)
    const shiftId = String(created.json.data.id)
    expect((await live.pool.query('SELECT timezone FROM attendance_shifts WHERE id=$1 AND org_id=$2', [shiftId, live.orgId])).rows)
      .toEqual([{ timezone: 'UTC' }])
    const assigned = await call('/api/attendance/assignments', admin.token, {
      orgId: live.orgId, userId: employee.userId, shiftId, startDate: shift(day, -1), endDate: day, isActive: true,
    })
    expect(assigned.status, assigned.raw).toBe(201)
    // 09:00-17:15 local is 00:00Z-08:15Z.
    await mustSaveDefault('Asia/Tokyo', at(shift(day, -1), '20:00'))
    const inResp = await punch(employee.token, 'check_in', at(day, '00:00'))
    expect(inResp.status, inResp.raw).toBe(200)
    const outResp = await punch(employee.token, 'check_out', at(day, '08:15'))
    expect(outResp.status, outResp.raw).toBe(200)
    expect((await recordOn(employee.userId, day)).companion?.timezone).toBe('Asia/Tokyo')
    const dayRow = async () => (await live.pool.query(`SELECT timezone, first_in_at, last_out_at FROM attendance_records
      WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`, [live.orgId, employee.userId, day])).rows
    // The frozen zone picks the winner. 03:00Z the day before lies in that day's 09:00-18:00 window read in
    // Asia/Tokyo (00:00Z-09:00Z), and in no window read in the shift's UTC (09:00Z-18:00Z; no shift two days
    // before). The row is refused as belonging to the day before, and the day does not change.
    const punched = await dayRow()
    const earlierRows = [{ userId: employee.userId, workDate: day, fields: { firstInAt: at(shift(day, -1), '03:00'), lastOutAt: at(day, '08:00') } }]
    const preparedEarlier = await call('/api/attendance/import/prepare', admin.token, { orgId: live.orgId })
    expect(preparedEarlier.status, preparedEarlier.raw).toBe(200)
    const refused = await call('/api/attendance/import/commit', admin.token, {
      orgId: live.orgId, userId: employee.userId, mode: 'override', idempotencyKey: 'frozen-writers-' + randomUUID(),
      commitToken: preparedEarlier.json.data.commitToken, rows: earlierRows,
    })
    expect({ status: refused.status, code: codeOf(refused) }, refused.raw).toEqual({ status: 422, code: 'WORK_DATE_ATTRIBUTION_MISMATCH' })
    expect(refused.raw).toContain(`Resolved workDate ${shift(day, -1)} does not match imported workDate ${day}`)
    expect(await dayRow()).toEqual(punched)
    // The row's wall clock is read in the frozen zone: 01:30 local is 16:30Z the day before. Attributed in
    // the shift's UTC windows it lies in the previous day's shift (09:00Z-18:00Z plus the tail), and the row
    // was refused with 422 WORK_DATE_ATTRIBUTION_MISMATCH; in the frozen zone it lies in no shift window.
    const importRows = [{ userId: employee.userId, workDate: day, fields: { firstInAt: `${day} 01:30`, lastOutAt: `${day} 18:00` } }]
    const preview = await call('/api/attendance/import/preview', admin.token, { orgId: live.orgId, userId: employee.userId, mode: 'override', rows: importRows })
    expect(preview.status, preview.raw).toBe(200)
    const prepared = await call('/api/attendance/import/prepare', admin.token, { orgId: live.orgId })
    expect(prepared.status, prepared.raw).toBe(200)
    const committed = await call('/api/attendance/import/commit', admin.token, {
      orgId: live.orgId, userId: employee.userId, mode: 'override', idempotencyKey: 'frozen-writers-' + randomUUID(),
      commitToken: prepared.json.data.commitToken, rows: importRows,
    })
    expect(committed.status, committed.raw).toBe(200)
    const stored = await dayRow()
    expect(stored.map(row => ({ timezone: row.timezone, in: new Date(row.first_in_at).toISOString(), out: new Date(row.last_out_at).toISOString() })))
      .toEqual([{ timezone: 'Asia/Tokyo', in: at(shift(day, -1), '16:30'), out: at(day, '09:00') }])
    await expectHealthy(employee, day, 'Asia/Tokyo', 'Asia/Tokyo')
  })

  caseIt('C23 inside the prefetch limits an import pins a frozen day written in a form the calendar step leaves as is', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    // One user and two days: the frozen days come from one key lookup over the import's range. The row's
    // key must be the flush guard's date key, not the raw string, or the day is not pinned and the guard
    // refuses the import.
    const committed = await importRowDates(employee.userId, [[day + ' 00:00:00+08', day], [shift(day, 1), shift(day, 1)]])
    expect(committed.status, committed.raw).toBe(200)
    const { records, companions } = await rows(employee.userId)
    expect(records.map(row => [row.work_date, row.timezone])).toEqual([[day, 'UTC'], [shift(day, 1), 'Asia/Shanghai']])
    expect(companions.map(row => [row.work_date, row.timezone])).toEqual([[day, 'UTC']])
  })

  // Last: enabling the policy is org-wide and is not undone.
  caseIt('C6 multi-timezone ON: an employee-override zone stays on the frozen day', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await mustSaveDefault('UTC', at(shift(day, -1), '20:00'))
    await live.pool.query('INSERT INTO attendance_timezone_policies(org_id,enabled,updated_by) VALUES($1,true,$2)', [live.orgId, admin.userId])
    await live.pool.query(`INSERT INTO attendance_employee_timezone_overrides
      (org_id,user_id,timezone,effective_from,effective_to,created_by,updated_by)
      VALUES($1,$2,'Asia/Tokyo',$3,NULL,$4,$4)`, [live.orgId, employee.userId, at(shift(day, -3), '00:00'), admin.userId])
    // 09:00-18:00 Asia/Tokyo is 00:00Z-09:00Z: in on time, out early.
    const inResp = await punch(employee.token, 'check_in', at(day, '00:00'))
    expect(inResp.status, inResp.raw).toBe(200)
    const outResp = await punch(employee.token, 'check_out', at(day, '08:15'))
    expect(outResp.status, outResp.raw).toBe(200)
    const { record, companion } = await recordOn(employee.userId, day)
    expect(companion).toMatchObject({ timezone: 'Asia/Tokyo', rule_timezone: 'Asia/Tokyo', record_id: record?.id })
    const edit = await resultEdit(String(record?.id))
    expect(edit.status, edit.raw).toBe(200)
    expect((await recordOn(employee.userId, day)).record?.timezone).toBe('Asia/Tokyo')
    const committed = await importCommit(employee.userId, [{ day, in: '00:00', out: '09:05' }])
    expect(committed.status, committed.raw).toBe(200)
    expect((await recordOn(employee.userId, day)).record).toMatchObject({ timezone: 'Asia/Tokyo', status: 'normal' })
    await expectHealthy(employee, day, 'Asia/Tokyo', 'UTC')
  })
})

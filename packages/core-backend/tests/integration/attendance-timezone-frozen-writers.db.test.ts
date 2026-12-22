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
  activate: (context: { services?: Record<string, unknown> }) => Promise<unknown>
  __attendanceWorkDateResolverForTests: {
    createPluginAttendanceWorkDateResolver: (db: { query: Function }, options?: Record<string, unknown>) => {
      adapters: { import: { resolveImportWorkDate: (input: Record<string, unknown>) => Promise<{ kind: string }> } }
    }
  }
  __attendanceW4c2LivePunchAdaptersForTests: {
    applyLivePunchProjectionLegacyV1: (trx: unknown, args: Record<string, unknown>, merge: unknown) => Promise<unknown>
  }
}

// The plugin registers its async import handler on the queue service it is given. Jobs added
// through the queue run in process, as without a queue (C2b); C24 and C29 also run a queued job
// that predates the W4C-3a plan (no contract version) through the same handler.
type ImportJobHandler = (job: { data: { jobId: string } }) => Promise<unknown>
let importJobHandler: ImportJobHandler | null = null
const importQueue = {
  process: (_queue: string, _name: string, handler: ImportJobHandler) => { importJobHandler = handler },
  add: async (_queue: string, _name: string, data: { jobId: string }) => {
    setImmediate(() => { importJobHandler?.({ data }).catch(() => undefined) })
  },
}
const originalActivate = plugin.activate

const live = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
const FROZEN_CONFLICT = 'ATTENDANCE_TIMEZONE_FROZEN_CONTEXT_CONFLICT'

// Every case owns its own past work date, later than the previous case's, so no case
// touches another case's day, and the punch seam clock is only set within the current
// case's days. The result edit window (180 days by default) is measured against the real
// clock. Zones without DST only, but for C28, which reads a DST zone in the resolver alone, on fixed
// dates with no punch clock, and C35, which runs first, on fixed days from November 2025 to March 2026,
// before every case day. With the first day 176 days ago and six-day gaps, at most 29 cases fit (the health check punches
// on day+2, which must not reach today). C28-C34 and C36 take no case day: they punch nothing, C29-C34
// and C36 import only for fresh users on days before the first case day, and they save the default zone
// at a quiet instant before the next case's day.
const today = new Date().toISOString().slice(0, 10)
const shift = (date: string, days: number) => new Date(Date.parse(date + 'T00:00:00Z') + days * 86_400_000).toISOString().slice(0, 10)
const at = (date: string, time: string) => `${date}T${time}:00.000Z`
let nextCaseDay = shift(today, -176)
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
    plugin.activate = async function (this: unknown, context: { services?: Record<string, unknown> }) {
      context.services = context.services ?? {}
      context.services.queue = importQueue
      return originalActivate.call(this, context)
    }
    // C35 is the first case, on 2025-11-02, 2026-03-07 and 2026-03-08; every later case's days follow it.
    punchClock.setOnlinePunchInstantForTests('2025-10-30T20:00:00.000Z')
    admin = await live.start()
    await live.pool.query("UPDATE users SET activation_status='activated' WHERE id=$1", [admin.userId])
  }, 180_000)

  afterAll(async () => {
    plugin.activate = originalActivate
    punchClock.setOnlinePunchInstantForTests(null)
    await live.stop()
  }, 60_000)

  caseIt('C35 a frozen New York day near a DST change keeps the punches and the metrics main stores, in preview and commit', async () => {
    // New York is the only zone here: the default rule's, with no zone in the import shift. The importer reads
    // a punch and the shift's start and end with the same converter, so its offset error on these days cancels
    // out of late and early minutes. Correcting the punches alone would make a punctual day late or early.
    // Every expected value was measured on main; the instants 08:30Z, 10:30Z and the like carry that error.
    await mustSaveDefault('America/New_York', '2025-10-31T23:30:00.000Z')
    const importShift = async (workStartTime: string, workEndTime: string) => {
      const created = await call('/api/attendance/rule-sets', admin.token, {
        orgId: live.orgId, name: 'frozen writer hours ' + randomUUID(),
        config: { policies: { shiftMappings: [{ name: 'hours', when: {}, then: { workStartTime, workEndTime } }] } },
      })
      expect(created.status, created.raw).toBe(201)
      return String(created.json.data.id)
    }
    type Expected = [firstInAt: string, lastOutAt: string, work: number, late: number, early: number, status: string]
    const days: Array<{ workDate: string, live: [string, string], imports: Array<{ shift: [string, string], punches: [string, string], expected: Expected }> }> = [
      // 02:00 EDT falls back to 01:00 EST on 2025-11-02.
      { workDate: '2025-11-02', live: ['2025-11-02T14:00:00.000Z', '2025-11-02T22:50:00.000Z'], imports: [
        { shift: ['05:00', '13:00'], punches: ['05:00', '13:00'], expected: ['2025-11-02T09:00:00.000Z', '2025-11-02T18:00:00.000Z', 540, 0, 0, 'normal'] },
        { shift: ['05:00', '13:00'], punches: ['05:30', '12:30'], expected: ['2025-11-02T09:30:00.000Z', '2025-11-02T17:30:00.000Z', 480, 20, 20, 'late_early'] },
      ] },
      // 02:00 EST jumps to 03:00 EDT on 2026-03-08: during this night shift, and before the two day shifts below.
      { workDate: '2026-03-07', live: ['2026-03-07T14:00:00.000Z', '2026-03-07T22:50:00.000Z'], imports: [
        { shift: ['22:00', '06:00'], punches: ['22:00', '06:00'], expected: ['2026-03-08T03:00:00.000Z', '2026-03-08T11:00:00.000Z', 480, 0, 0, 'normal'] },
      ] },
      { workDate: '2026-03-08', live: ['2026-03-08T13:00:00.000Z', '2026-03-08T21:50:00.000Z'], imports: [
        { shift: ['05:00', '13:00'], punches: ['05:30', '13:00'], expected: ['2026-03-08T10:30:00.000Z', '2026-03-08T17:00:00.000Z', 390, 20, 0, 'late'] },
        { shift: ['03:30', '05:30'], punches: ['03:30', '05:30'], expected: ['2026-03-08T08:30:00.000Z', '2026-03-08T10:30:00.000Z', 120, 0, 0, 'normal'] },
      ] },
    ]
    for (const { workDate, live: [liveIn, liveOut], imports } of days) {
      const employee = await employeeUser()
      for (const [eventType, instant] of [['check_in', liveIn], ['check_out', liveOut]] as const) {
        const punched = await punch(employee.token, eventType, instant)
        expect(punched.status, punched.raw).toBe(200)
      }
      expect((await rows(employee.userId)).companions.map(row => [row.work_date, row.timezone])).toEqual([[workDate, 'America/New_York']])
      for (const { shift: hours, punches: [firstInAt, lastOutAt], expected } of imports) {
        const label = `${workDate} shift ${hours.join('-')} punches ${firstInAt}-${lastOutAt}`
        const prepared = await call('/api/attendance/import/prepare', admin.token, { orgId: live.orgId })
        expect(prepared.status, prepared.raw).toBe(200)
        const body = {
          orgId: live.orgId, mode: 'override', ruleSetId: await importShift(...hours),
          rows: [{ userId: employee.userId, workDate, fields: { firstInAt, lastOutAt } }],
        }
        const previewed = await call('/api/attendance/import/preview', admin.token, body)
        expect(previewed.status, previewed.raw).toBe(200)
        expect(previewed.json.data.items.map((item: Record<string, unknown>) =>
          [item.firstInAt, item.lastOutAt, item.workMinutes, item.lateMinutes, item.earlyLeaveMinutes, item.status]), `preview ${label}`)
          .toEqual([expected])
        const committed = await call('/api/attendance/import/commit', admin.token, {
          ...body, idempotencyKey: 'frozen-writers-' + randomUUID(), commitToken: prepared.json.data.commitToken,
        })
        expect(committed.status, committed.raw).toBe(200)
        const stored = (await live.pool.query(`SELECT timezone, first_in_at, last_out_at, work_minutes, late_minutes, early_leave_minutes, status
          FROM attendance_records WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`, [live.orgId, employee.userId, workDate])).rows
        expect(stored.map(row => [new Date(row.first_in_at).toISOString(), new Date(row.last_out_at).toISOString(),
          row.work_minutes, row.late_minutes, row.early_leave_minutes, row.status, row.timezone]), `commit ${label}`)
          .toEqual([[...expected, 'America/New_York']])
      }
    }
    await mustSaveDefault('UTC', '2026-03-09T23:30:00.000Z')
  })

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
    const punchedTimes = async () => (await live.pool.query(`SELECT first_in_at, last_out_at FROM attendance_records
      WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`, [live.orgId, employee.userId, day])).rows
      .map(row => ({ in: new Date(row.first_in_at).toISOString(), out: new Date(row.last_out_at).toISOString() }))
    expect(await punchedTimes()).toEqual([{ in: at(day, '09:00'), out: at(day, '17:15') }])
    const approved = await call(`/api/attendance/requests/${requestId}/approve`, admin.token, { orgId: live.orgId })
    expect(approved.status, approved.raw).toBe(200)
    const { record } = await recordOn(employee.userId, day)
    expect(record?.timezone).toBe('UTC')
    // The approval wrote the corrected check-out (18:00Z, not the punched 17:15Z) to the frozen record.
    expect(await punchedTimes()).toEqual([{ in: at(day, '09:00'), out: at(day, '18:00') }])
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

  caseIt('C21 an import past the prefetch limits pins and imports a frozen day written with a zone suffix', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    // A row more than 366 days away exceeds the default prefetch span, so each row reads its own frozen
    // day. The calendar step reads 'day 00:00:00+08' as its canonical date, the flush guard's date key, so
    // the row finds its frozen day. The import's zone (Asia/Shanghai) is not the frozen zone (UTC).
    const far = shift(day, -400)
    const committed = await importRowDates(employee.userId, [[far, far], [day + ' 00:00:00+08', day], [shift(day, 1), shift(day, 1)]])
    expect(committed.status, committed.raw).toBe(200)
    const { records, companions } = await rows(employee.userId)
    expect(records.map(row => [row.work_date, row.timezone]))
      .toEqual([[far, 'Asia/Shanghai'], [day, 'UTC'], [shift(day, 1), 'Asia/Shanghai']])
    expect(companions.map(row => [row.work_date, row.timezone])).toEqual([[day, 'UTC']])
    // The row was imported (08:50Z), not refused: a refused row leaves the frozen day's punches (09:00Z).
    expect((await live.pool.query(`SELECT first_in_at FROM attendance_records WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`,
      [live.orgId, employee.userId, day])).rows.map(row => new Date(row.first_in_at).toISOString())).toEqual([at(day, '08:50')])
  })

  // Import rows for one user through the preview and through prepare + commit.
  async function importPreview(userId: string, importRows: Array<Record<string, unknown>>) {
    return call('/api/attendance/import/preview', admin.token, { orgId: live.orgId, userId, mode: 'override', rows: importRows })
  }
  async function importCommitRows(userId: string, importRows: Array<Record<string, unknown>>) {
    const prepared = await call('/api/attendance/import/prepare', admin.token, { orgId: live.orgId })
    expect(prepared.status, prepared.raw).toBe(200)
    return call('/api/attendance/import/commit', admin.token, {
      orgId: live.orgId, userId, mode: 'override', idempotencyKey: 'frozen-writers-' + randomUUID(),
      commitToken: prepared.json.data.commitToken, rows: importRows,
    })
  }
  // The async preview's finished job.
  async function importPreviewAsync(userId: string, importRows: Array<Record<string, unknown>>) {
    const prepared = await call('/api/attendance/import/prepare', admin.token, { orgId: live.orgId })
    expect(prepared.status, prepared.raw).toBe(200)
    const started = await call('/api/attendance/import/preview-async', admin.token, {
      orgId: live.orgId, userId, mode: 'override', idempotencyKey: 'frozen-writers-preview-' + randomUUID(),
      commitToken: prepared.json.data.commitToken, rows: importRows,
    })
    expect(started.status, started.raw).toBe(200)
    const jobId = started.json.data.job.id
    const deadline = Date.now() + 60_000
    for (;;) {
      const job = await call(`/api/attendance/import/jobs/${jobId}?orgId=${live.orgId}`, admin.token, undefined, 'GET')
      expect(job.status, job.raw).toBe(200)
      if (['completed', 'failed', 'canceled'].includes(job.json.data.status)) return job.json.data
      if (Date.now() > deadline) throw new Error('preview job did not finish: ' + job.json.data.status)
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }
  // A shift with no zone of its own (stored as UTC), 09:00-18:00 unless given, published for the given days.
  async function assignZonelessShift(userId: string, from: string, to: string, times = { start: '09:00', end: '18:00' }) {
    const created = await call('/api/attendance/shifts', admin.token, {
      orgId: live.orgId, name: 'frozen writer zoneless shift ' + randomUUID(), start_time: times.start, end_time: times.end,
      is_overnight: false, late_grace_minutes: 0, early_grace_minutes: 0, rounding_minutes: 0, working_days: [0, 1, 2, 3, 4, 5, 6],
    })
    expect(created.status, created.raw).toBe(201)
    const shiftId = String(created.json.data.id)
    expect((await live.pool.query('SELECT timezone FROM attendance_shifts WHERE id=$1 AND org_id=$2', [shiftId, live.orgId])).rows)
      .toEqual([{ timezone: 'UTC' }])
    const assigned = await call('/api/attendance/assignments', admin.token, {
      orgId: live.orgId, userId, shiftId, startDate: from, endDate: to, isActive: true,
    })
    expect(assigned.status, assigned.raw).toBe(201)
  }

  caseIt('C22 an import reads a frozen day in its frozen zone and the day before in its own frame, in preview and commit', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    // A 09:00-18:00 shift with no zone of its own (stored as UTC) is published for the day before and
    // the day. As in C5, the punch freezes the shift day in the policy zone, here Asia/Tokyo; the day
    // before has no frozen zone.
    await assignZonelessShift(employee.userId, shift(day, -1), day)
    // 09:00-17:15 local is 00:00Z-08:15Z.
    await mustSaveDefault('Asia/Tokyo', at(shift(day, -1), '20:00'))
    const inResp = await punch(employee.token, 'check_in', at(day, '00:00'))
    expect(inResp.status, inResp.raw).toBe(200)
    const outResp = await punch(employee.token, 'check_out', at(day, '08:15'))
    expect(outResp.status, outResp.raw).toBe(200)
    expect((await recordOn(employee.userId, day)).companion?.timezone).toBe('Asia/Tokyo')
    // Today's zone is another one, so a preview that ignored the frozen zone would read other instants.
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    const dayRow = async () => (await live.pool.query(`SELECT timezone, first_in_at, last_out_at, status FROM attendance_records
      WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`, [live.orgId, employee.userId, day])).rows
      .map(row => ({ timezone: row.timezone, in: new Date(row.first_in_at).toISOString(), out: new Date(row.last_out_at).toISOString(), status: row.status }))
    const shown = (preview: { json: any }) => preview.json.data.items
      .map((item: { firstInAt: string, lastOutAt: string, status: string }) => ({ in: item.firstInAt, out: item.lastOutAt, status: item.status }))
    const rowsFor = (firstInAt: string, lastOutAt: string) => [{ userId: employee.userId, workDate: day, fields: { firstInAt, lastOutAt } }]

    // (1) 09:30-18:00 local lies in the day's own shift read in Asia/Tokyo (00:00Z-09:00Z). The preview
    // reads the wall clock in the frozen zone and shows the instants and status the commit stores.
    const ownDay = rowsFor(`${day} 09:30`, `${day} 18:00`)
    const ownDayPreview = await importPreview(employee.userId, ownDay)
    expect(ownDayPreview.status, ownDayPreview.raw).toBe(200)
    const ownDayCommit = await importCommitRows(employee.userId, ownDay)
    expect(ownDayCommit.status, ownDayCommit.raw).toBe(200)
    const ownDayStored = await dayRow()
    expect(ownDayStored).toEqual([{ timezone: 'Asia/Tokyo', in: at(day, '00:30'), out: at(day, '09:00'), status: 'late' }])
    expect(shown(ownDayPreview)).toEqual(ownDayStored.map(({ in: firstIn, out, status }) => ({ in: firstIn, out, status })))

    // (2) 01:30 local is 16:30Z the day before. The day before has no frozen zone, so its shift is read in
    // its own zone (UTC): 09:00Z-18:00Z, where 16:30Z lies. Preview and commit refuse the row as the day
    // before's, and the day does not change.
    const before = await dayRow()
    const wrongDay = rowsFor(`${day} 01:30`, `${day} 18:00`)
    const refusedPreview = await importPreview(employee.userId, wrongDay)
    const refusedCommit = await importCommitRows(employee.userId, wrongDay)
    for (const refused of [refusedPreview, refusedCommit]) {
      expect({ status: refused.status, code: codeOf(refused) }, refused.raw).toEqual({ status: 422, code: 'WORK_DATE_ATTRIBUTION_MISMATCH' })
      expect(refused.raw).toContain(`Resolved workDate ${shift(day, -1)} does not match imported workDate ${day}`)
    }
    expect(await dayRow()).toEqual(before)

    // (3) Changed expectation: 03:00Z the day before lies in no shift window when the day before is read in
    // its own zone (09:00Z-18:00Z) and the day in its frozen one (00:00Z-09:00Z), so the row is taken as a
    // row without a matching shift and written to the day, as an import does on a day without a frozen zone.
    // (With the day before read in the frozen zone, 00:00Z-09:00Z, it was refused as the day before's.)
    const unmatched = rowsFor(at(shift(day, -1), '03:00'), at(day, '08:00'))
    const unmatchedPreview = await importPreview(employee.userId, unmatched)
    expect(unmatchedPreview.status, unmatchedPreview.raw).toBe(200)
    const unmatchedCommit = await importCommitRows(employee.userId, unmatched)
    expect(unmatchedCommit.status, unmatchedCommit.raw).toBe(200)
    const unmatchedStored = await dayRow()
    expect(unmatchedStored.map(({ timezone, in: firstIn, out }) => ({ timezone, in: firstIn, out })))
      .toEqual([{ timezone: 'Asia/Tokyo', in: at(shift(day, -1), '03:00'), out: at(day, '08:00') }])
    expect(shown(unmatchedPreview)).toEqual(unmatchedStored.map(({ in: firstIn, out, status }) => ({ in: firstIn, out, status })))
    await expectHealthy(employee, day, 'Asia/Tokyo', 'Asia/Shanghai')
  })

  caseIt('C23 inside the prefetch limits an import pins and imports a frozen day written with a zone suffix', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    // One user and two days: the frozen days come from one key lookup over the import's range. The calendar
    // step reads 'day 00:00:00+08' as its canonical date, the flush guard's date key, so the day is pinned
    // to its frozen zone.
    const committed = await importRowDates(employee.userId, [[day + ' 00:00:00+08', day], [shift(day, 1), shift(day, 1)]])
    expect(committed.status, committed.raw).toBe(200)
    const { records, companions } = await rows(employee.userId)
    expect(records.map(row => [row.work_date, row.timezone])).toEqual([[day, 'UTC'], [shift(day, 1), 'Asia/Shanghai']])
    expect(companions.map(row => [row.work_date, row.timezone])).toEqual([[day, 'UTC']])
    // The row was imported (08:50Z), not refused: a refused row leaves the frozen day's punches (09:00Z).
    expect((await live.pool.query(`SELECT first_in_at FROM attendance_records WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`,
      [live.orgId, employee.userId, day])).rows.map(row => new Date(row.first_in_at).toISOString())).toEqual([at(day, '08:50')])
  })

  // A frozen day's whole record and companion rows, as text.
  async function frozenRowsText(recordId: string) {
    return (await live.pool.query(`SELECT
        (SELECT r::text FROM attendance_records r WHERE r.id=$1 AND r.org_id=$2) AS record,
        (SELECT c::text FROM attendance_timezone_context_companions c WHERE c.record_id=$1 AND c.org_id=$2) AS companion`,
    [recordId, live.orgId])).rows[0]
  }
  async function importItems(batchId: string) {
    return (await live.pool.query(`SELECT work_date::text AS work_date, record_id, preview_snapshot->'row'->>'workDate' AS row_work_date,
        preview_snapshot->'warnings' AS warnings
      FROM attendance_import_items WHERE batch_id=$1::uuid AND org_id=$2 ORDER BY created_at, id`, [batchId, live.orgId])).rows
  }
  const WORK_DATE_FORMAT_WARNING = 'Invalid workDate: use YYYY-MM-DD (year, month, day)'

  caseIt('C24 a row date with no year-first reading is refused as a row warning in the job lane and the sync import', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    const { recordId } = await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    // Month-first spellings of the frozen day (as 07/24/2026 and 05-01-2026) and a canonical-looking date
    // that is no calendar day. Each is refused before any lookup or write: before, the job lane re-zoned the
    // frozen day from the slash form and the sync import answered 500 or wrote another day.
    const spellings = [
      `${day.slice(5, 7)}/${day.slice(8, 10)}/${day.slice(0, 4)}`,
      `${day.slice(5, 7)}-${day.slice(8, 10)}-${day.slice(0, 4)}`,
      `${day.slice(0, 4)}-02-30`,
    ]
    const importRows = spellings.map(workDate => ({
      userId: employee.userId, workDate, fields: { firstInAt: at(day, '08:50'), lastOutAt: at(day, '18:05') },
    }))
    const before = await frozenRowsText(recordId)
    expect(before.record).toEqual(expect.any(String))
    expect(before.companion).toEqual(expect.any(String))

    // A queued job with no W4C-3a contract version, as the commit-async route stored it before the plan,
    // run through the plugin's import job handler (the null-version lane). The job rechecks its creator's
    // import authority from roles and admissions in the database, so the admin gets it through a role.
    const importRole = 'frozen_writer_importer_' + randomUUID()
    await live.pool.query("INSERT INTO roles (id,name) VALUES ($1,'frozen writer importer')", [importRole])
    await live.pool.query("INSERT INTO role_permissions (role_id,permission_code) VALUES ($1,'attendance:import')", [importRole])
    await live.pool.query('INSERT INTO user_roles (user_id,role_id) VALUES ($1,$2)', [admin.userId, importRole])
    await live.pool.query(`INSERT INTO user_namespace_admissions (user_id,namespace,enabled,source)
      VALUES ($1,'attendance',true,'test_fixture') ON CONFLICT DO NOTHING`, [admin.userId])
    expect(importJobHandler, 'the plugin registered its import job handler').toEqual(expect.any(Function))
    // One job per spelling, so each one's outcome stands on its own.
    for (const row of importRows) {
      const jobId = randomUUID()
      const idempotencyKey = 'frozen-writers-null-version-' + randomUUID()
      await live.pool.query(`INSERT INTO attendance_import_jobs
        (id, org_id, batch_id, created_by, idempotency_key, status, progress, total, payload, created_at, updated_at)
        VALUES ($1, $2, $3, $4, $5, 'queued', 0, 1, $6::jsonb, now() - interval '1 hour', now() - interval '1 hour')`,
      [jobId, live.orgId, randomUUID(), admin.userId, idempotencyKey, JSON.stringify({
        orgId: live.orgId, userId: employee.userId, mode: 'override', idempotencyKey, rows: [row],
        returnItems: false, skippedSampleLimit: 50, __importEngine: 'standard',
      })])
      await importJobHandler!({ data: { jobId } })
      const job = (await live.pool.query(`SELECT status, error, w4_contract_version, batch_id::text AS batch_id
        FROM attendance_import_jobs WHERE id=$1 AND org_id=$2`, [jobId, live.orgId])).rows[0]
      expect({ status: job.status, error: job.error, version: job.w4_contract_version }, row.workDate)
        .toEqual({ status: 'completed', error: null, version: null })
      expect(await importItems(job.batch_id), row.workDate).toEqual([{
        work_date: null, record_id: null, row_work_date: null, warnings: [WORK_DATE_FORMAT_WARNING],
      }])
      expect(await frozenRowsText(recordId), row.workDate).toEqual(before)
    }

    // The async preview shows each row as written with the warning.
    const asyncPreview = await importPreviewAsync(employee.userId, importRows)
    expect(asyncPreview.status, JSON.stringify(asyncPreview)).toBe('completed')
    expect(asyncPreview.preview.items.map((item: { workDate: string, status: string, warnings: string[] }) => [item.workDate, item.status, item.warnings]))
      .toEqual(spellings.map(workDate => [workDate, 'invalid', [WORK_DATE_FORMAT_WARNING]]))

    // The same rows through the sync import: the preview shows each row as written with the warning, and the
    // commit skips each with the warning, not a 500, and writes nothing. (The commit's plan carries only a
    // canonical date, so its skipped list shows the refused row without a date.)
    const previewed = await importPreview(employee.userId, importRows)
    expect(previewed.status, previewed.raw).toBe(200)
    expect(previewed.json.data.items.map((item: { workDate: string, status: string, warnings: string[] }) => [item.workDate, item.status, item.warnings]))
      .toEqual(spellings.map(workDate => [workDate, 'invalid', [WORK_DATE_FORMAT_WARNING]]))
    const committed = await importCommitRows(employee.userId, importRows)
    expect(committed.status, committed.raw).toBe(200)
    expect(committed.json.data.imported).toBe(0)
    expect(committed.json.data.skipped.map((entry: { workDate: string | null, warnings: string[] }) => [entry.workDate, entry.warnings]))
      .toEqual(spellings.map(() => [null, [WORK_DATE_FORMAT_WARNING]]))
    expect(await frozenRowsText(recordId)).toEqual(before)
    await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C25 a row on a frozen day is refused when its punch lies in the day before\'s shift read in that day\'s own frozen zone', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    const [d1, d2, e1, e2] = [day, shift(day, 1), shift(day, 3), shift(day, 4)]
    // One zoneless 09:00-18:00 shift (UTC) over all four days. d1 freezes in UTC and d2 in Asia/Tokyo;
    // e1 freezes in Asia/Tokyo and e2 in UTC, so e1's frozen zone is not its shift zone.
    await assignZonelessShift(employee.userId, d1, e2)
    const freezeAt = async (date: string, inAt: string, outAt: string) => {
      const inResp = await punch(employee.token, 'check_in', at(date, inAt))
      expect(inResp.status, inResp.raw).toBe(200)
      const outResp = await punch(employee.token, 'check_out', at(date, outAt))
      expect(outResp.status, outResp.raw).toBe(200)
    }
    await mustSaveDefault('UTC', at(shift(d1, -1), '20:00'))
    await freezeAt(d1, '09:00', '17:15')
    await mustSaveDefault('Asia/Tokyo', at(d1, '20:00'))
    await freezeAt(d2, '00:00', '08:15')
    await freezeAt(e1, '00:00', '08:15')
    await mustSaveDefault('UTC', at(e1, '20:00'))
    await freezeAt(e2, '09:00', '17:15')
    expect((await rows(employee.userId)).companions.map(row => [row.work_date, row.timezone]))
      .toEqual([[d1, 'UTC'], [d2, 'Asia/Tokyo'], [e1, 'Asia/Tokyo'], [e2, 'UTC']])
    const before = await fullRows(employee.userId)
    const expectRefused = (response: { status: number, raw: string, json: any }, resolved: string, imported: string) => {
      expect({ status: response.status, code: codeOf(response) }, response.raw).toEqual({ status: 422, code: 'WORK_DATE_ATTRIBUTION_MISMATCH' })
      expect(response.raw).toContain(`Resolved workDate ${resolved} does not match imported workDate ${imported}`)
    }
    // (A) 01:30 local on d2 (Asia/Tokyo) is 16:30Z on d1, inside d1's shift in its frozen UTC (09:00Z-18:00Z).
    // Read in d2's zone, d1's shift was 00:00Z-09:00Z and the row was written to d2.
    const wallClockRows = [{ userId: employee.userId, workDate: d2, fields: { firstInAt: `${d2} 01:30` } }]
    expectRefused(await importPreview(employee.userId, wallClockRows), d1, d2)
    expectRefused(await importCommitRows(employee.userId, wallClockRows), d1, d2)
    // (B) 03:00Z on e1 is inside e1's shift in its frozen Asia/Tokyo (00:00Z-09:00Z), and in no window in its
    // shift zone or in e2's frozen UTC.
    const instantRows = [{ userId: employee.userId, workDate: e2, fields: { firstInAt: at(e1, '03:00') } }]
    expectRefused(await importPreview(employee.userId, instantRows), e1, e2)
    expectRefused(await importCommitRows(employee.userId, instantRows), e1, e2)
    expect(await fullRows(employee.userId)).toEqual(before)
    for (const date of [d1, d2, e1, e2]) {
      const list = await call(`/api/attendance/records?orgId=${live.orgId}&from=${date}&to=${date}`, employee.token, undefined, 'GET')
      expect(list.status, list.raw).toBe(200)
    }
  })

  caseIt('C26 a year-first row date with a zone suffix bounds, pins and attributes as its canonical date', async () => {
    const [plain, onShift] = [await employeeUser(), await employeeUser()]
    const day = caseDay()
    // Both employees' days freeze in UTC; only the second one has a (zoneless, UTC) 09:00-18:00 shift on the day.
    await assignZonelessShift(onShift.userId, day, day)
    await mustSaveDefault('UTC', at(shift(day, -1), '20:00'))
    for (const [eventType, time] of [['check_in', '09:00'], ['check_out', '17:15']] as const) {
      for (const employee of [plain, onShift]) {
        const punched = await punch(employee.token, eventType, at(day, time))
        expect(punched.status, punched.raw).toBe(200)
      }
    }
    expect([(await recordOn(plain.userId, day)).companion?.timezone, (await recordOn(onShift.userId, day)).companion?.timezone])
      .toEqual(['UTC', 'UTC'])
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    // (1) Inside the prefetch limits. 'YYYY/MM/DD 08:00+08' sorts after the next canonical day as text. Kept as
    // the row's raw date it was neither a frozen key nor a canonical date, and the import failed (500). Read as
    // its canonical date it bounds the frozen-key range, the day keeps its frozen zone and the row is imported.
    const suffixed = `${day.slice(0, 4)}/${day.slice(5, 7)}/${day.slice(8, 10)} 08:00+08`
    const committed = await importRowDates(plain.userId, [[suffixed, day], [shift(day, 1), shift(day, 1)]])
    expect(committed.status, committed.raw).toBe(200)
    const { records, companions } = await rows(plain.userId)
    expect(records.map(row => [row.work_date, row.timezone])).toEqual([[day, 'UTC'], [shift(day, 1), 'Asia/Shanghai']])
    expect(companions.map(row => [row.work_date, row.timezone])).toEqual([[day, 'UTC']])
    // The row was imported (08:50Z), not skipped.
    expect((await live.pool.query(`SELECT first_in_at FROM attendance_records WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`,
      [live.orgId, plain.userId, day])).rows.map(row => new Date(row.first_in_at).toISOString())).toEqual([at(day, '08:50')])
    // (2) 09:10Z lies in the day's shift (09:00Z-18:00Z in the frozen UTC): attribution resolves the day and
    // compares it with the row's canonical date. Compared with the raw 'day 00:00:00+08' it answered 422.
    const attributed = await importCommitRows(onShift.userId, [{
      userId: onShift.userId, workDate: day + ' 00:00:00+08', fields: { firstInAt: at(day, '09:10'), lastOutAt: at(day, '18:05') },
    }])
    expect(attributed.status, attributed.raw).toBe(200)
    const stored = (await live.pool.query(`SELECT timezone, first_in_at, meta->'workDateAttributionV1'->>'workDate' AS attributed
      FROM attendance_records WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`, [live.orgId, onShift.userId, day])).rows
    expect(stored.map(row => ({ timezone: row.timezone, in: new Date(row.first_in_at).toISOString(), attributed: row.attributed })))
      .toEqual([{ timezone: 'UTC', in: at(day, '09:10'), attributed: day }])
    const shiftList = await call(`/api/attendance/records?orgId=${live.orgId}&from=${day}&to=${day}`, onShift.token, undefined, 'GET')
    expect(shiftList.status, shiftList.raw).toBe(200)
    await expectHealthy(plain, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C27 a result edit re-resolves a frozen day without stored attribution in the importer\'s frames', async () => {
    const [employee, importer] = [await employeeUser(), await employeeUser()]
    const day = caseDay()
    // A zoneless 09:00-23:00 shift (UTC) for the day before and the day; the punch freezes the day in Asia/Tokyo.
    // 09:30 local (00:30Z) is 30 minutes late: an editable anomaly. The zone is saved before the shift is
    // published, so the save does not change a started shift's context.
    await mustSaveDefault('Asia/Tokyo', at(shift(day, -1), '20:00'))
    for (const user of [employee, importer]) await assignZonelessShift(user.userId, shift(day, -1), day, { start: '09:00', end: '23:00' })
    for (const [eventType, time] of [['check_in', '00:30'], ['check_out', '14:00']] as const) {
      for (const user of [employee, importer]) {
        const punched = await punch(user.token, eventType, at(day, time))
        expect(punched.status, punched.raw).toBe(200)
      }
    }
    const { record, companion } = await recordOn(employee.userId, day)
    expect(companion?.timezone).toBe('Asia/Tokyo')
    expect(record?.status).toBe('late')
    // A record written before attribution was stored (a legacy record) is re-resolved by the edit.
    await live.pool.query("UPDATE attendance_records SET meta = meta - 'workDateAttributionV1' WHERE id=$1 AND org_id=$2", [record?.id, live.orgId])
    // 00:30Z is inside the day's shift read in its frozen zone (00:00Z-14:00Z), where the importer attributes it.
    // In the shift zone it lies only in the previous day's tail (09:00Z-23:00Z plus 120 minutes), and the edit
    // was refused with 422 ATTENDANCE_RESULT_EDIT_WORK_DATE_MISMATCH.
    const edit = await resultEdit(String(record?.id))
    expect(edit.status, edit.raw).toBe(200)
    expect((await recordOn(employee.userId, day)).record).toMatchObject({ timezone: 'Asia/Tokyo', status: 'normal', has_manual_marker: true })
    // The importer reads the day in the same frame: 09:30-23:00 local (00:30Z-14:00Z) is the day's own.
    const ownDay = [{ userId: importer.userId, workDate: day, fields: { firstInAt: `${day} 09:30`, lastOutAt: `${day} 23:00` } }]
    const previewed = await importPreview(importer.userId, ownDay)
    expect(previewed.status, previewed.raw).toBe(200)
    expect(previewed.json.data.items.map((item: { firstInAt: string, lastOutAt: string }) => [item.firstInAt, item.lastOutAt]))
      .toEqual([[at(day, '00:30'), at(day, '14:00')]])
    const committed = await importCommitRows(importer.userId, ownDay)
    expect(committed.status, committed.raw).toBe(200)
    expect((await live.pool.query(`SELECT timezone, first_in_at, meta->'workDateAttributionV1'->>'workDate' AS attributed
      FROM attendance_records WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`, [live.orgId, importer.userId, day])).rows
      .map(row => [row.timezone, new Date(row.first_in_at).toISOString(), row.attributed])).toEqual([['Asia/Tokyo', at(day, '00:30'), day]])
    await expectHealthy(employee, day, 'Asia/Tokyo', 'Asia/Tokyo')
  })

  caseIt('C28 the frozen-day frames read shift wall clocks strictly', async () => {
    // Fixed dates, no punch clock: 2026-11-01 01:30 occurs twice in America/New_York. The resolver call is
    // the one an import makes on a frozen day; a frame zone is read like a frozen zone, so a shift wall clock
    // with two instants fails closed instead of taking either one.
    const employee = await employeeUser()
    await assignZonelessShift(employee.userId, '2026-10-31', '2026-11-01', { start: '01:30', end: '10:00' })
    const pool = { query: async (sql: string, params?: unknown[]) => (await live.pool.query(sql, params)).rows }
    const input = {
      orgId: live.orgId, userId: employee.userId, occurredAt: '2026-11-01T14:00:00.000Z', timezone: 'America/New_York',
      calendarWorkDate: '2026-11-01', explicitWorkDate: '2026-11-01', explicitShiftId: null, includeFullWinner: true,
    }
    const resolverWith = (options?: Record<string, unknown>) =>
      plugin.__attendanceWorkDateResolverForTests.createPluginAttendanceWorkDateResolver(pool, options).adapters.import
    const framed = resolverWith({ frameTimezoneForWorkDate: async (date: string) => (date === '2026-11-01' ? 'America/New_York' : null) })
    await expect(framed.resolveImportWorkDate(input)).rejects.toMatchObject({ code: 'ATTENDANCE_TIMEZONE_WALL_AMBIGUOUS' })
    // Without frames the shift is read in its own zone (UTC), where 01:30 is one instant: 01:30Z-10:00Z,
    // which with the 120-minute tail ends before 14:00Z, so no shift matches. Read in America/New_York the
    // day's shift would run to 15:00Z and contain 14:00Z.
    expect(await resolverWith().resolveImportWorkDate(input)).toMatchObject({ kind: 'unresolved', reasonCode: 'NO_MATCHING_SHIFT' })
  })

  // C29-C31: import bodies through each lane, with no case day (see the header). The rows of a refused
  // date are month-first, so they name no day; the valid rows use a day before the first case day.
  const beforeCaseDays = shift(today, -200)
  const quietInstant = () => at(shift(nextCaseDay, -2), '20:00')
  const groupName = (label: string) => `refused date ${label} ${randomUUID()}`
  async function previewBody(body: Record<string, unknown>) {
    return call('/api/attendance/import/preview', admin.token, { orgId: live.orgId, mode: 'override', ...body })
  }
  async function commitBody(body: Record<string, unknown>) {
    const prepared = await call('/api/attendance/import/prepare', admin.token, { orgId: live.orgId })
    expect(prepared.status, prepared.raw).toBe(200)
    return call('/api/attendance/import/commit', admin.token, {
      orgId: live.orgId, mode: 'override', idempotencyKey: 'frozen-writers-' + randomUUID(),
      commitToken: prepared.json.data.commitToken, ...body,
    })
  }
  async function finishedImportJob(jobId: string) {
    const deadline = Date.now() + 60_000
    for (;;) {
      const job = await call(`/api/attendance/import/jobs/${jobId}?orgId=${live.orgId}`, admin.token, undefined, 'GET')
      expect(job.status, job.raw).toBe(200)
      if (['completed', 'failed', 'canceled'].includes(job.json.data.status)) return job.json.data
      if (Date.now() > deadline) throw new Error('import job did not finish: ' + job.json.data.status)
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }
  // The preview-async route's answer; its member check runs before the job is stored.
  async function startPreviewAsyncBody(body: Record<string, unknown>) {
    const prepared = await call('/api/attendance/import/prepare', admin.token, { orgId: live.orgId })
    expect(prepared.status, prepared.raw).toBe(200)
    return call('/api/attendance/import/preview-async', admin.token, {
      orgId: live.orgId, mode: 'override', idempotencyKey: 'frozen-writers-preview-' + randomUUID(),
      commitToken: prepared.json.data.commitToken, ...body,
    })
  }
  async function commitAsyncBody(body: Record<string, unknown>) {
    const prepared = await call('/api/attendance/import/prepare', admin.token, { orgId: live.orgId })
    expect(prepared.status, prepared.raw).toBe(200)
    const started = await call('/api/attendance/import/commit-async', admin.token, {
      orgId: live.orgId, mode: 'override', idempotencyKey: 'frozen-writers-async-' + randomUUID(),
      commitToken: prepared.json.data.commitToken, ...body,
    })
    expect(started.status, started.raw).toBe(200)
    return finishedImportJob(started.json.data.job.id)
  }
  // A queued job with no W4C-3a contract version run through the plugin's handler, as in C24.
  async function nullVersionJob(body: Record<string, unknown>) {
    const importRole = 'frozen_writer_importer_' + randomUUID()
    await live.pool.query("INSERT INTO roles (id,name) VALUES ($1,'frozen writer importer')", [importRole])
    await live.pool.query("INSERT INTO role_permissions (role_id,permission_code) VALUES ($1,'attendance:import')", [importRole])
    await live.pool.query('INSERT INTO user_roles (user_id,role_id) VALUES ($1,$2)', [admin.userId, importRole])
    await live.pool.query(`INSERT INTO user_namespace_admissions (user_id,namespace,enabled,source)
      VALUES ($1,'attendance',true,'test_fixture') ON CONFLICT DO NOTHING`, [admin.userId])
    expect(importJobHandler, 'the plugin registered its import job handler').toEqual(expect.any(Function))
    const jobId = randomUUID()
    const idempotencyKey = 'frozen-writers-null-version-' + randomUUID()
    const rowCount = Array.isArray(body.rows) ? body.rows.length : 0
    await live.pool.query(`INSERT INTO attendance_import_jobs
      (id, org_id, batch_id, created_by, idempotency_key, status, progress, total, payload, created_at, updated_at)
      VALUES ($1, $2, $3, $4, $5, 'queued', 0, $6, $7::jsonb, now() - interval '1 hour', now() - interval '1 hour')`,
    [jobId, live.orgId, randomUUID(), admin.userId, idempotencyKey, rowCount, JSON.stringify({
      orgId: live.orgId, mode: 'override', idempotencyKey, ...body,
      returnItems: false, skippedSampleLimit: 50, __importEngine: 'standard',
    })])
    await importJobHandler!({ data: { jobId } })
    return (await live.pool.query(`SELECT status, error, w4_contract_version, batch_id::text AS batch_id,
        payload->'summary'->>'failedRows' AS failed_rows FROM attendance_import_jobs WHERE id=$1 AND org_id=$2`,
    [jobId, live.orgId])).rows[0]
  }
  // Each named group with its members (user IDs), or nothing for a group that does not exist.
  async function groupsNamed(names: string[]) {
    return (await live.pool.query(`SELECT g.name,
        (SELECT coalesce(json_agg(m.user_id ORDER BY m.user_id), '[]'::json) FROM attendance_group_members m
          WHERE m.group_id=g.id AND m.org_id=g.org_id) AS members
      FROM attendance_groups g WHERE g.org_id=$1 AND g.name=ANY($2::text[]) ORDER BY g.name`, [live.orgId, names])).rows
  }
  async function recordDays(userId: string) {
    return (await rows(userId)).records.map(row => row.work_date)
  }
  const refusedRow = (userId: string, attendanceGroup: string) => ({ userId, workDate: '07/24/2026', fields: { attendanceGroup } })
  const validRow = (userId: string, attendanceGroup?: string) => ({
    userId, workDate: beforeCaseDays,
    fields: { firstInAt: at(beforeCaseDays, '09:00'), lastOutAt: at(beforeCaseDays, '18:00'), ...(attendanceGroup ? { attendanceGroup } : {}) },
  })
  const previewRows = (response: { json: any }) => (response.json?.data?.items ?? [])
    .map((item: { workDate: string, status: string, warnings: string[] }) => [item.workDate, item.status, item.warnings])
  const skippedRows = (response: { json: any }) => (response.json?.data?.skipped ?? [])
    .map((entry: { workDate: string | null, warnings: string[] }) => [entry.workDate, entry.warnings])

  caseIt('C29 a row refused for its date names no group in any commit lane: no auto-create, no member, no warning', async () => {
    await mustSaveDefault('UTC', quietInstant())
    // (1) Sync commit, a valid row and a refused row that alone names a new group. Before, the commit
    // answered 200 and created the group, with no member.
    for (const groupSync of [{ autoCreate: true }, { autoCreate: true, autoAssignMembers: true }]) {
      const employee = await employeeUser()
      const group = groupName('sync')
      const body = { userId: employee.userId, groupSync, rows: [validRow(employee.userId), refusedRow(employee.userId, group)] }
      const previewed = await previewBody(body)
      expect(previewed.status, previewed.raw).toBe(200)
      expect(previewRows(previewed).map(([workDate, status, warnings]: [string, string, string[]]) => [workDate, status === 'invalid', warnings]))
        .toEqual([[beforeCaseDays, false, []], ['07/24/2026', true, [WORK_DATE_FORMAT_WARNING]]])
      const committed = await commitBody(body)
      expect(committed.status, committed.raw).toBe(200)
      expect(committed.json?.data?.imported).toBe(1)
      expect(skippedRows(committed)).toEqual([[null, [WORK_DATE_FORMAT_WARNING]]])
      expect(await groupsNamed([group]), JSON.stringify(groupSync)).toEqual([])
      expect(await recordDays(employee.userId)).toEqual([beforeCaseDays])
    }
    // (2) Sync commit, the refused row only. Before, the plan carried the group with no target and core
    // refused it (500 W4C3A_PLAN_PACKAGE_INVALID).
    const alone = await employeeUser()
    const aloneGroup = groupName('alone')
    const aloneCommit = await commitBody({ userId: alone.userId, groupSync: { autoCreate: true }, rows: [refusedRow(alone.userId, aloneGroup)] })
    expect(aloneCommit.status, aloneCommit.raw).toBe(200)
    expect(aloneCommit.json?.data?.imported).toBe(0)
    expect(skippedRows(aloneCommit)).toEqual([[null, [WORK_DATE_FORMAT_WARNING]]])
    expect(await groupsNamed([aloneGroup])).toEqual([])
    expect(await recordDays(alone.userId)).toEqual([])
    // (3) The null-version job lane, the refused row only: the job completes with the row failed.
    const queued = await employeeUser()
    const queuedGroup = groupName('null version')
    const job = await nullVersionJob({ userId: queued.userId, groupSync: { autoCreate: true }, rows: [refusedRow(queued.userId, queuedGroup)] })
    expect({ status: job.status, error: job.error, version: job.w4_contract_version, failedRows: job.failed_rows })
      .toEqual({ status: 'completed', error: null, version: null, failedRows: '1' })
    expect(await importItems(job.batch_id)).toEqual([{ work_date: null, record_id: null, row_work_date: null, warnings: [WORK_DATE_FORMAT_WARNING] }])
    expect(await groupsNamed([queuedGroup])).toEqual([])
    // (4) The commit-async (V1 plan) lane and the legacy import route, each with a valid and a refused row.
    const asyncEmployee = await employeeUser()
    const asyncGroup = groupName('commit async')
    const asyncJob = await commitAsyncBody({
      userId: asyncEmployee.userId, groupSync: { autoCreate: true }, rows: [validRow(asyncEmployee.userId), refusedRow(asyncEmployee.userId, asyncGroup)],
    })
    expect(asyncJob.status, JSON.stringify(asyncJob)).toBe('completed')
    expect(await groupsNamed([asyncGroup])).toEqual([])
    expect(await recordDays(asyncEmployee.userId)).toEqual([beforeCaseDays])
    const legacyEmployee = await employeeUser()
    const legacyGroup = groupName('legacy route')
    const legacy = await call('/api/attendance/import', admin.token, {
      orgId: live.orgId, userId: legacyEmployee.userId, mode: 'override', groupSync: { autoCreate: true },
      rows: [validRow(legacyEmployee.userId), refusedRow(legacyEmployee.userId, legacyGroup)],
    })
    expect(legacy.status, legacy.raw).toBe(200)
    expect(await groupsNamed([legacyGroup])).toEqual([])
    expect(await recordDays(legacyEmployee.userId)).toEqual([beforeCaseDays])
    // (5) Without auto-create, a group that only a refused row names is not reported missing, in the
    // preview as in the commit (before, both warned); a missing group that a valid row names still is.
    const warned = await employeeUser()
    const missingGroup = groupName('missing')
    const validMissingGroup = groupName('missing valid row')
    const warnBody = {
      userId: warned.userId, groupSync: { autoAssignMembers: true },
      rows: [validRow(warned.userId, validMissingGroup), refusedRow(warned.userId, missingGroup)],
    }
    const expectedGroupWarnings = [`Attendance group not found: ${validMissingGroup}`]
    const warnPreview = await previewBody(warnBody)
    expect(warnPreview.status, warnPreview.raw).toBe(200)
    expect(warnPreview.json?.data?.groupWarnings, 'preview').toEqual(expectedGroupWarnings)
    const warnCommit = await commitBody(warnBody)
    expect(warnCommit.status, warnCommit.raw).toBe(200)
    expect(warnCommit.json?.data?.groupWarnings, 'commit').toEqual(expectedGroupWarnings)
    expect(await groupsNamed([missingGroup, validMissingGroup])).toEqual([])
    // (6) Control: a valid row after a refused row naming the same new group still creates the group and
    // makes its user a member.
    const mixed = await employeeUser()
    const mixedGroup = groupName('mixed')
    const mixedCommit = await commitBody({
      userId: mixed.userId, groupSync: { autoCreate: true, autoAssignMembers: true },
      rows: [refusedRow(mixed.userId, mixedGroup), validRow(mixed.userId, mixedGroup)],
    })
    expect(mixedCommit.status, mixedCommit.raw).toBe(200)
    expect(mixedCommit.json?.data?.imported).toBe(1)
    expect(await groupsNamed([mixedGroup])).toEqual([{ name: mixedGroup, members: [mixed.userId] }])
    expect(await recordDays(mixed.userId)).toEqual([beforeCaseDays])
  })

  caseIt('C30 the preview checks only the members the commit adds: a row refused for its date is no member check', async () => {
    await mustSaveDefault('UTC', quietInstant())
    const group = groupName('existing')
    await live.pool.query(`INSERT INTO attendance_groups (org_id, name, code, timezone, rule_set_id, description, created_at, updated_at)
      VALUES ($1, $2, NULL, 'UTC', NULL, NULL, now(), now())`, [live.orgId, group])
    const [inactive, removed] = [await employeeUser(), await employeeUser()]
    await live.pool.query('UPDATE users SET is_active=false WHERE id=$1', [inactive.userId])
    await live.pool.query('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [removed.userId, live.orgId])
    const memberBody = (userId: string, workDate: string) => ({
      groupSync: { autoAssignMembers: true }, rows: [{ userId, workDate, fields: { attendanceGroup: group } }],
    })
    // An inactive user and a user removed from the org, each in a row the commit refuses for its date. The
    // commit skips the row (200); before, every preview answered 404 USER_NOT_IN_ORG for it.
    for (const [label, employee] of [['inactive user', inactive], ['removed from the org', removed]] as const) {
      const body = memberBody(employee.userId, '07/24/2026')
      const expectedRows = [['07/24/2026', 'invalid', [WORK_DATE_FORMAT_WARNING]]]
      const previewed = await previewBody(body)
      expect(previewed.status, `${label}: ${previewed.raw}`).toBe(200)
      expect(previewRows(previewed), label).toEqual(expectedRows)
      const started = await startPreviewAsyncBody(body)
      expect(started.status, `${label}: ${started.raw}`).toBe(200)
      const asyncPreview = started.status === 200 ? await finishedImportJob(started.json.data.job.id) : null
      expect(asyncPreview?.status, `${label}: ${JSON.stringify(asyncPreview)}`).toBe('completed')
      expect((asyncPreview?.preview?.items ?? []).map((item: { workDate: string, status: string, warnings: string[] }) => [item.workDate, item.status, item.warnings]), label)
        .toEqual(expectedRows)
      const committed = await commitBody(body)
      expect(committed.status, `${label}: ${committed.raw}`).toBe(200)
      expect(committed.json?.data?.imported, label).toBe(0)
      expect(skippedRows(committed), label).toEqual([[null, [WORK_DATE_FORMAT_WARNING]]])
    }
    // With a valid row of an active user naming the same group, the group is looked up in every lane; still
    // only that row is a member check, and the commit adds only that member.
    const sharedGroup = groupName('existing shared')
    await live.pool.query(`INSERT INTO attendance_groups (org_id, name, code, timezone, rule_set_id, description, created_at, updated_at)
      VALUES ($1, $2, NULL, 'UTC', NULL, NULL, now(), now())`, [live.orgId, sharedGroup])
    const active = await employeeUser()
    const sharedBody = {
      groupSync: { autoAssignMembers: true },
      rows: [{ userId: inactive.userId, workDate: '07/24/2026', fields: { attendanceGroup: sharedGroup } }, validRow(active.userId, sharedGroup)],
    }
    const sharedPreview = await previewBody(sharedBody)
    expect(sharedPreview.status, `shared group: ${sharedPreview.raw}`).toBe(200)
    expect(previewRows(sharedPreview).map(([workDate, status]: [string, string]) => [workDate, status === 'invalid']), 'shared group')
      .toEqual([['07/24/2026', true], [beforeCaseDays, false]])
    const sharedStarted = await startPreviewAsyncBody(sharedBody)
    expect(sharedStarted.status, `shared group: ${sharedStarted.raw}`).toBe(200)
    const sharedAsync = sharedStarted.status === 200 ? await finishedImportJob(sharedStarted.json.data.job.id) : null
    expect(sharedAsync?.status, `shared group: ${JSON.stringify(sharedAsync)}`).toBe('completed')
    const sharedCommit = await commitBody(sharedBody)
    expect(sharedCommit.status, `shared group: ${sharedCommit.raw}`).toBe(200)
    expect(sharedCommit.json?.data?.imported, 'shared group').toBe(1)
    expect(await groupsNamed([sharedGroup])).toEqual([{ name: sharedGroup, members: [active.userId] }])
    // Control: the inactive user's row with a canonical date is a member assignment, refused by every
    // preview and by the commit.
    const isoBody = memberBody(inactive.userId, beforeCaseDays)
    const isoResponses = [['preview', await previewBody(isoBody)], ['preview-async', await startPreviewAsyncBody(isoBody)], ['commit', await commitBody(isoBody)]] as const
    for (const [lane, response] of isoResponses) {
      expect({ status: response.status, code: codeOf(response) }, `${lane}: ${response.raw}`).toEqual({ status: 404, code: 'USER_NOT_IN_ORG' })
    }
    expect(await groupsNamed([group])).toEqual([{ name: group, members: [] }])
    expect([await recordDays(inactive.userId), await recordDays(removed.userId)]).toEqual([[], []])
  })

  caseIt('C31 only a 10- or 13-digit row date is an epoch value: 11 or 12 digits are refused as a row warning', async () => {
    // A default zone other than UTC, so the 13-digit control shows the instant is read in the rule zone.
    await mustSaveDefault('Asia/Tokyo', quietInstant())
    // YYYYMMDDHHmm and an 11-digit run. Before, both were read as epoch milliseconds and the row was
    // written on 1976-06-02 or 1970-08-23.
    for (const workDate of ['202607240830', '20260724083']) {
      const employee = await employeeUser()
      const importRows = [{ userId: employee.userId, workDate, fields: { workMinutes: 60 } }]
      const previewed = await previewBody({ userId: employee.userId, rows: importRows })
      expect(previewed.status, previewed.raw).toBe(200)
      expect(previewRows(previewed), workDate).toEqual([[workDate, 'invalid', [WORK_DATE_FORMAT_WARNING]]])
      const committed = await commitBody({ userId: employee.userId, rows: importRows })
      expect(committed.status, committed.raw).toBe(200)
      expect(committed.json?.data?.imported, workDate).toBe(0)
      expect(skippedRows(committed), workDate).toEqual([[null, [WORK_DATE_FORMAT_WARNING]]])
      expect(await recordDays(employee.userId), workDate).toEqual([])
    }
    // Control: 13 digits stay an instant. 20:00Z is 05:00 the next day in Asia/Tokyo, the row's day.
    const employee = await employeeUser()
    const instant = String(Date.parse(at(beforeCaseDays, '20:00')))
    expect(instant).toMatch(/^\d{13}$/)
    const importRows = [{ userId: employee.userId, workDate: instant, fields: { workMinutes: 60 } }]
    const previewed = await previewBody({ userId: employee.userId, rows: importRows })
    expect(previewed.status, previewed.raw).toBe(200)
    expect((previewed.json?.data?.items ?? []).map((item: { workDate: string, status: string }) => [item.workDate, item.status === 'invalid']))
      .toEqual([[shift(beforeCaseDays, 1), false]])
    const committed = await commitBody({ userId: employee.userId, rows: importRows })
    expect(committed.status, committed.raw).toBe(200)
    expect(committed.json?.data?.imported).toBe(1)
    expect((await rows(employee.userId)).records.map(row => [row.work_date, row.timezone])).toEqual([[shift(beforeCaseDays, 1), 'Asia/Tokyo']])
    await mustSaveDefault('UTC', quietInstant())
  })

  // d as '2026/7/24' style spellings; every case day has a non-zero month and day.
  const spelled = (date: string, separator: string, padded = true) =>
    date.split('-').map(part => (padded ? part : String(Number(part)))).join(separator)
  const minutesOn = async (userId: string) => (await live.pool.query(`SELECT work_date::text AS work_date, work_minutes
    FROM attendance_records WHERE org_id=$1 AND user_id=$2 ORDER BY work_date`, [live.orgId, userId])).rows
    .map(row => [row.work_date, row.work_minutes])

  caseIt('C32 a row date with an impossible zoned clock is refused, and a slash or dot date with a full offset names an instant', async () => {
    await mustSaveDefault('UTC', quietInstant())
    const day = beforeCaseDays
    const employee = await employeeUser()
    const seeded = await commitBody({ userId: employee.userId, rows: [validRow(employee.userId)] })
    expect(seeded.status, seeded.raw).toBe(200)
    expect(await minutesOn(employee.userId)).toEqual([[day, 540]])
    // Before, each took the written date and overwrote the day with 60 minutes; the sync import on main fails.
    for (const workDate of [
      `${day}T99:99:00+99:99`, `${day}T99:99:00+08`, `${day} 08:00+99`, `${spelled(day, '/')}T24:00:00+08:00`,
      `${spelled(day, '/')}T08:00:00+19:00`, `${spelled(day, '.')}T08:60:00Z`,
    ]) {
      const body = { userId: employee.userId, rows: [{ userId: employee.userId, workDate, fields: { workMinutes: 60 } }] }
      const previewed = await previewBody(body)
      expect(previewed.status, `${workDate}: ${previewed.raw}`).toBe(200)
      expect(previewRows(previewed), workDate).toEqual([[workDate, 'invalid', [WORK_DATE_FORMAT_WARNING]]])
      const committed = await commitBody(body)
      expect(committed.status, `${workDate}: ${committed.raw}`).toBe(200)
      expect(skippedRows(committed), workDate).toEqual([[null, [WORK_DATE_FORMAT_WARNING]]])
      expect(await minutesOn(employee.userId), workDate).toEqual([[day, 540]])
    }
    const importedDay = async (workDate: string) => {
      const user = await employeeUser()
      const body = { userId: user.userId, rows: [{ userId: user.userId, workDate, fields: { workMinutes: 60 } }] }
      const previewed = await previewBody(body)
      expect(previewed.status, `${workDate}: ${previewed.raw}`).toBe(200)
      const committed = await commitBody(body)
      expect(committed.status, `${workDate}: ${committed.raw}`).toBe(200)
      return { preview: previewRows(previewed).map(([shown]: [string]) => shown), commit: await recordDays(user.userId) }
    }
    const onDay = (date: string) => ({ preview: [date], commit: [date] })
    // 00:30 at +08:00 is the day before in UTC, the rule zone. Only the padded hyphen spelling selected it;
    // the sync import on main fails for the others.
    for (const workDate of [
      `${day}T00:30:00+08:00`, `${spelled(day, '/')}T00:30:00+08:00`, `${spelled(day, '.')} 00:30+0800`,
      `${spelled(day, '/', false)} 0:30 +08:00`,
    ]) expect(await importedDay(workDate), workDate).toEqual(onDay(shift(day, -1)))
    // Controls: any other hyphen spelling, which main stores on the same day, and an hour-only offset keep
    // the date as written.
    for (const workDate of [
      `${spelled(day, '-', false)}T00:30:00+08:00`, `${day} 0:30+08:00`, `${day} 00:30:00 +08:00`, `${spelled(day, '/')} 00:30+08`,
    ]) expect(await importedDay(workDate), workDate).toEqual(onDay(day))
    // Z: 20:00Z is 05:00 the next day in Asia/Tokyo.
    await mustSaveDefault('Asia/Tokyo', quietInstant())
    for (const workDate of [`${day}T20:00:00Z`, `${spelled(day, '/')}T20:00:00Z`]) {
      expect(await importedDay(workDate), workDate).toEqual(onDay(shift(day, 1)))
    }
    await mustSaveDefault('UTC', quietInstant())
  })

  caseIt('C33 entries and DingTalk columns read an epoch date only from the complete value', async () => {
    await mustSaveDefault('UTC', quietInstant())
    const day = beforeCaseDays
    const seconds = String(Date.parse(at(day, '12:00')) / 1000)
    expect(seconds).toMatch(/^\d{10}$/)
    const lanes: Array<[string, (userId: string, workDate: string) => Record<string, unknown>]> = [
      ['entries', (userId, workDate) => ({ entries: [{ userId, workDate, column: 'workMinutes', value: 60 }] })],
      ['DingTalk columns', (userId, date) => ({
        userId, columns: [{ id: 1, alias: 'workMinutes' }], data: { column_vals: [{ column_vo: { id: 1 }, column_vals: [{ date, value: 60 }] }] },
      })],
    ]
    for (const [lane, body] of lanes) {
      // Cut to ten digits (or at the space) these were read as epoch seconds and written on 2001-09-09,
      // 2034-03-15 or the day. The sync import on main fails.
      for (const workDate of ['10000000000000', '20260724083000', `${seconds} x`, `${seconds}000 x`]) {
        const employee = await employeeUser()
        const previewed = await previewBody(body(employee.userId, workDate))
        expect(previewed.status, `${lane} ${workDate}: ${previewed.raw}`).toBe(200)
        expect(previewRows(previewed), `${lane} ${workDate}`).toEqual([[workDate, 'invalid', [WORK_DATE_FORMAT_WARNING]]])
        const committed = await commitBody(body(employee.userId, workDate))
        expect(committed.status, `${lane} ${workDate}: ${committed.raw}`).toBe(200)
        expect(skippedRows(committed), `${lane} ${workDate}`).toEqual([[null, [WORK_DATE_FORMAT_WARNING]]])
        expect(await recordDays(employee.userId), `${lane} ${workDate}`).toEqual([])
      }
      // Controls: complete 10- and 13-digit values are still epoch values.
      for (const workDate of [seconds, `${seconds}000`]) {
        const employee = await employeeUser()
        const committed = await commitBody(body(employee.userId, workDate))
        expect(committed.status, `${lane} ${workDate}: ${committed.raw}`).toBe(200)
        expect(await recordDays(employee.userId), `${lane} ${workDate}`).toEqual([day])
      }
    }
    // A malformed entry is not merged into the genuine entry of the day its first ten digits name.
    const employee = await employeeUser()
    const merged = await commitBody({ entries: [
      { userId: employee.userId, workDate: day, column: 'workMinutes', value: 60 },
      { userId: employee.userId, workDate: `${seconds}0000`, column: 'leaveMinutes', value: 30 },
    ] })
    expect(merged.status, merged.raw).toBe(200)
    expect({ imported: merged.json?.data?.imported, skipped: skippedRows(merged) }).toEqual({ imported: 1, skipped: [[null, [WORK_DATE_FORMAT_WARNING]]] })
    expect(await minutesOn(employee.userId)).toEqual([[day, 60]])
  })

  caseIt('C34 every preview checks the member of a row that names an existing group by a numeric code', async () => {
    await mustSaveDefault('UTC', quietInstant())
    await live.pool.query(`INSERT INTO attendance_groups (org_id, name, code, timezone, rule_set_id, description, created_at, updated_at)
      VALUES ($1, $2, '123', 'UTC', NULL, NULL, now(), now())`, [live.orgId, groupName('numeric code')])
    const [inactive, active] = [await employeeUser(), await employeeUser()]
    await live.pool.query('UPDATE users SET is_active=false WHERE id=$1', [inactive.userId])
    const lanes = async (body: Record<string, unknown>) => {
      const previewed = await previewBody(body)
      const started = await startPreviewAsyncBody(body)
      // The queued preview job checks again on its own: here without the route's check in front of it.
      const job = await nullVersionJob({ ...body, __jobType: 'preview' })
      return {
        preview: [previewed.status, codeOf(previewed)], previewAsync: [started.status, codeOf(started)],
        previewJob: [job.status, /USER_NOT_IN_ORG/.test(String(job.error))],
      }
    }
    const named = (userId: string) => ({ userId, workDate: beforeCaseDays, fields: { attendanceGroup: '123', workMinutes: 60 } })
    for (const autoCreate of [false, true]) {
      const groupSync = { autoAssignMembers: true, autoCreate }
      // With the refused row, the sync preview answered 404 on main and 200 before this fix; the commit always 404.
      for (const importRows of [[named(inactive.userId), refusedRow(active.userId, 'Ghost')], [named(inactive.userId)]]) {
        const label = `autoCreate ${autoCreate}, ${importRows.length} row(s)`
        expect(await lanes({ groupSync, rows: importRows }), label)
          .toEqual({ preview: [404, 'USER_NOT_IN_ORG'], previewAsync: [404, 'USER_NOT_IN_ORG'], previewJob: ['failed', true] })
        const committed = await commitBody({ groupSync, rows: importRows })
        expect([committed.status, codeOf(committed)], `${label}: ${committed.raw}`).toEqual([404, 'USER_NOT_IN_ORG'])
      }
      // Control: an active member passes in every preview.
      expect(await lanes({ groupSync, rows: [named(active.userId)] }), `active, autoCreate ${autoCreate}`)
        .toEqual({ preview: [200, null], previewAsync: [200, null], previewJob: ['completed', false] })
    }
    // Control: the member check of a group that autoCreate would still create does not depend on the group list.
    const newGroup = groupName('not created yet')
    const newBody = {
      groupSync: { autoAssignMembers: true, autoCreate: true },
      rows: [{ userId: inactive.userId, workDate: beforeCaseDays, fields: { attendanceGroup: newGroup, workMinutes: 60 } }],
    }
    expect(await lanes(newBody), 'new group')
      .toEqual({ preview: [404, 'USER_NOT_IN_ORG'], previewAsync: [404, 'USER_NOT_IN_ORG'], previewJob: ['failed', true] })
    const newCommit = await commitBody(newBody)
    expect([newCommit.status, codeOf(newCommit)], `new group: ${newCommit.raw}`).toEqual([404, 'USER_NOT_IN_ORG'])
    expect(await groupsNamed([newGroup])).toEqual([])
    expect(await recordDays(inactive.userId)).toEqual([])
  })

  caseIt('C36 a row whose date is missing or not read by the CSV parser names no group and no member', async () => {
    await mustSaveDefault('UTC', quietInstant())
    const csvBody = (lines: Array<[userId: string, date: string, group: string]>) => ({
      csvOptions: { headerRowIndex: 0 },
      csvText: ['UserId,日期,考勤组,上班1打卡时间,下班1打卡时间', ...lines.map(line => [...line, '09:00', '18:00'].join(','))].join('\n'),
    })
    // The CSV parser gives a date it does not read as no date, so these rows are skipped as 'Missing workDate'.
    // The last shape is a JSON row with a blank date.
    const shapes: Array<[string, (userId: string, group: string, valid?: string) => Record<string, unknown>]> = [
      ...['07/24/2026', '2026.07.24', ''].map(date => [`CSV '${date}'`, (userId: string, group: string, valid?: string) =>
        csvBody([...(valid ? [[valid, beforeCaseDays, ''] as [string, string, string]] : []), [userId, date, group]])] as [string, any]),
      ['JSON blank', (userId, group, valid) => ({ rows: [...(valid ? [validRow(valid)] : []), { userId, workDate: ' ', fields: { attendanceGroup: group } }] })],
    ]
    for (const [label, body] of shapes) {
      // A mixed batch: the valid row is imported, and the skipped row's group is not created.
      const [valid, skipped] = [await employeeUser(), await employeeUser()]
      const mixedGroup = groupName('csv mixed')
      const mixed = await commitBody({ groupSync: { autoCreate: true, autoAssignMembers: true }, ...body(skipped.userId, mixedGroup, valid.userId) })
      expect(mixed.status, `${label}: ${mixed.raw}`).toBe(200)
      expect([mixed.json?.data?.imported, skippedRows(mixed).length], label).toEqual([1, 1])
      expect(await groupsNamed([mixedGroup]), label).toEqual([])
      expect([await recordDays(valid.userId), await recordDays(skipped.userId)], label).toEqual([[beforeCaseDays], []])
      // The skipped row alone: before, the sync commit failed (500) and a queued job created the group.
      const aloneGroup = groupName('csv alone')
      const alone = await commitBody({ groupSync: { autoCreate: true }, ...body(skipped.userId, aloneGroup) })
      expect(alone.status, `${label}: ${alone.raw}`).toBe(200)
      expect([alone.json?.data?.imported, skippedRows(alone).length], label).toEqual([0, 1])
      const job = await nullVersionJob({ groupSync: { autoCreate: true }, ...body(skipped.userId, aloneGroup) })
      expect({ status: job.status, error: job.error }, label).toEqual({ status: 'completed', error: null })
      expect(await groupsNamed([aloneGroup]), label).toEqual([])
      // Without auto-create, neither the preview nor the commit reports the group as missing.
      const missing = { groupSync: { autoAssignMembers: true }, ...body(skipped.userId, groupName('csv missing')) }
      for (const [lane, response] of [['preview', await previewBody(missing)], ['commit', await commitBody(missing)]] as const) {
        expect(response.status, `${label} ${lane}: ${response.raw}`).toBe(200)
        expect(response.json?.data?.groupWarnings, `${label} ${lane}`).toEqual([])
      }
    }
    // Control: a CSV row with a date still creates its group and its member.
    const employee = await employeeUser()
    const group = groupName('csv dated')
    const dated = await commitBody({ groupSync: { autoCreate: true, autoAssignMembers: true }, ...csvBody([[employee.userId, beforeCaseDays, group]]) })
    expect(dated.status, dated.raw).toBe(200)
    expect(await groupsNamed([group])).toEqual([{ name: group, members: [employee.userId] }])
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

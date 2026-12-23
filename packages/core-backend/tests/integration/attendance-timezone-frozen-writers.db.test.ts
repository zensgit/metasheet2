// A day whose timezone context is frozen (it has a companion row) keeps that zone
// through every legacy writer: the admin result edit, the import commit, untokened
// and outdoor_punch approvals. Only the zone is frozen: hours, holidays, checks and
// dates are read as on any other day. Before the fix those writers re-zoned the record
// to today's rule while the companion kept the frozen zone, and the record list, the
// export and every org-wide source change then failed with 409 until the day was repaired.
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { getObjectFieldId } from '../../src/multitable/provisioning'
import { createOnlinePunchDbFixture, punchClock } from '../utils/attendance-online-punch-db'
import { seedAuthoritativePrior } from '../utils/attendance-record-calculation-prior'

if (!process.env.ATTENDANCE_TEST_DATABASE_URL) throw new Error('ATTENDANCE_TIMEZONE_FROZEN_WRITERS_REAL_DATABASE_REQUIRED')
const requireCjs = createRequire(import.meta.url)
const companionStore = requireCjs('../../../../plugins/plugin-attendance/lib/attendance-timezone-companion-store.cjs') as {
  assertFrozenTimezones?: (
    trx: { query: (sql: string, values?: unknown[]) => Promise<unknown[]> },
    HttpError: new (status: number, code: string, message: string) => Error,
    input: { orgId: string, writes: Array<{ userId: string, workDate: string, timezone: string }> },
  ) => Promise<void>
  readFrozenTimezones?: (
    trx: { query: (sql: string, values?: unknown[]) => Promise<unknown[]> },
    input: { orgId: string, days: Array<{ userId: string, workDate: string }> },
  ) => Promise<Map<string, string>>
}
const plugin = requireCjs('../../../../plugins/plugin-attendance/index.cjs') as {
  activate: (context: { services?: Record<string, unknown> }) => Promise<unknown>
  __attendanceW4c2LivePunchAdaptersForTests: {
    applyLivePunchProjectionLegacyV1: (trx: unknown, args: Record<string, unknown>, merge: unknown) => Promise<unknown>
  }
}

// The plugin registers its async import handler on the queue service it is given. Jobs added
// through the queue run in process, as without a queue (C2b); C29 also runs a queued job that
// predates the W4C-3a plan (no contract version) through the same handler.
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
// The answer for a row on a frozen day whose text is not the day itself. The text is cut after 40 characters.
const TEXT_REFUSED = 'IMPORT_WORK_DATE_FORMAT_UNSUPPORTED'
const textRefusal = (row: number, text: string) => `Data row ${row}: the work date "${text}" cannot be used, because the timezone of this day is frozen. Write every work date of the import as YYYY-MM-DD, for example 2026-07-08. `
  + `第 ${row} 行数据：这一天的时区已经冻结，不能使用工作日期“${text}”。请把本次导入的所有工作日期写成“年-月-日”，例如 2026-07-08。`

// Every case owns its own past work date, later than the previous case's, so no case
// touches another case's day, and the punch seam clock is only set within the current
// case's days. The result edit window (180 days by default) is measured against the real
// clock. With the first day 176 days ago and six-day gaps, at most 29 cases fit (the health check
// punches on day+2, which must not reach today). Case days use zones without DST; C28, C35 to
// C46 and C29 run first, on fixed days: around the clock changes of November 2025 and March 2026, and from April to
// June 2026.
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
  // Everything an import can leave behind in the organization.
  const effects = async () => (await live.pool.query(`SELECT
      (SELECT count(*)::int FROM attendance_records WHERE org_id=$1) AS records,
      (SELECT count(*)::int FROM attendance_import_batches WHERE org_id=$1) AS batches,
      (SELECT count(*)::int FROM attendance_import_items WHERE org_id=$1) AS items,
      (SELECT count(*)::int FROM attendance_import_jobs WHERE org_id=$1) AS jobs,
      (SELECT count(*)::int FROM attendance_groups WHERE org_id=$1) AS groups,
      (SELECT count(*)::int FROM attendance_group_members WHERE org_id=$1) AS members,
      (SELECT count(*)::int FROM attendance_events WHERE org_id=$1) AS events`, [live.orgId])).rows[0]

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
    // C28, C35 to C46 and C29 run first, on days from 2025-11-01 to 2026-06-17; every later case's days follow them.
    punchClock.setOnlinePunchInstantForTests('2025-10-30T20:00:00.000Z')
    admin = await live.start()
    await live.pool.query("UPDATE users SET activation_status='activated' WHERE id=$1", [admin.userId])
  }, 180_000)

  afterAll(async () => {
    plugin.activate = originalActivate
    punchClock.setOnlinePunchInstantForTests(null)
    await live.stop()
  }, 60_000)

  caseIt('C28 a frozen New York day around a clock change is attributed as main does', async () => {
    // New York is the only zone, so an import on a frozen day answers and stores what main does. Read with
    // exact offsets, (1) moved to the day before, (2) was accepted and (3) failed on 01:30, which occurs twice.
    const zone = 'America/New_York'
    await mustSaveDefault(zone, '2025-10-31T23:30:00.000Z')
    const publish = async (userId: string, day: string, start: string, end: string) => {
      const created = await call('/api/attendance/shifts', admin.token, {
        orgId: live.orgId, name: 'frozen writer new york ' + randomUUID(), timezone: zone, start_time: start, end_time: end,
        is_overnight: end < start, late_grace_minutes: 0, early_grace_minutes: 0, rounding_minutes: 0, working_days: [0, 1, 2, 3, 4, 5, 6],
      })
      expect(created.status, created.raw).toBe(201)
      const assigned = await call('/api/attendance/assignments', admin.token, {
        orgId: live.orgId, userId, shiftId: String(created.json.data.id), startDate: day, endDate: day, isActive: true,
      })
      expect(assigned.status, assigned.raw).toBe(201)
    }
    const freeze = async (employee: { userId: string, token: string }, day: string, inAt: string, outAt: string) => {
      for (const [eventType, instant] of [['check_in', inAt], ['check_out', outAt]] as const) {
        const punched = await punch(employee.token, eventType, instant)
        expect(punched.status, punched.raw).toBe(200)
      }
      expect((await recordOn(employee.userId, day)).companion?.timezone).toBe(zone)
    }
    const importDay = async (userId: string, workDate: string, fields: Record<string, string>) => {
      const committed = await commitBody({ rows: [{ userId, workDate, fields }] })
      const stored = (await live.pool.query(`SELECT timezone, first_in_at, last_out_at, work_minutes, late_minutes, early_leave_minutes
        FROM attendance_records WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`, [live.orgId, userId, workDate])).rows[0]
      return [committed.status, codeOf(committed), stored.timezone, new Date(stored.first_in_at).toISOString(), new Date(stored.last_out_at).toISOString(),
        stored.work_minutes, stored.late_minutes, stored.early_leave_minutes]
    }
    // (1) Adjacent shifts across the change on 2025-11-02, 22:00-02:30 and 05:00-13:00.
    const adjacent = await employeeUser()
    await publish(adjacent.userId, '2025-11-01', '22:00', '02:30')
    await publish(adjacent.userId, '2025-11-02', '05:00', '13:00')
    await freeze(adjacent, '2025-11-02', '2025-11-02T10:05:00.000Z', '2025-11-02T17:50:00.000Z')
    expect(await importDay(adjacent.userId, '2025-11-02', { firstInAt: '05:00', lastOutAt: '13:00' }))
      .toEqual([200, null, zone, '2025-11-02T09:00:00.000Z', '2025-11-02T18:00:00.000Z', 540, 0, 0])
    // (3) A shift starting at 01:30 on 2025-11-02 is published after 2025-11-03 was frozen.
    const later = await employeeUser()
    await freeze(later, '2025-11-03', '2025-11-03T14:05:00.000Z', '2025-11-03T22:50:00.000Z')
    punchClock.setOnlinePunchInstantForTests('2025-11-10T23:30:00.000Z')
    await publish(later.userId, '2025-11-02', '01:30', '10:00')
    expect(await importDay(later.userId, '2025-11-03', { firstInAt: '2025-11-03T15:00:00.000Z', lastOutAt: '2025-11-03T23:00:00.000Z' }))
      .toEqual([200, null, zone, '2025-11-03T15:00:00.000Z', '2025-11-03T23:00:00.000Z', 480, 50, 0])
    // (2) Without a tail after the shift, 03:15 on 2026-03-08 lies in the night shift 22:00-03:30.
    const night = await employeeUser()
    punchClock.setOnlinePunchInstantForTests('2026-03-06T23:30:00.000Z')
    await publish(night.userId, '2026-03-07', '22:00', '03:30')
    await freeze(night, '2026-03-08', '2026-03-08T13:05:00.000Z', '2026-03-08T21:50:00.000Z')
    await live.configure(admin.token, { workDateAttribution: { postShiftTailMinutes: 0 } })
    try {
      expect(await importDay(night.userId, '2026-03-08', { firstInAt: '03:15' }))
        .toEqual([422, 'WORK_DATE_ATTRIBUTION_MISMATCH', zone, '2026-03-08T13:05:00.000Z', '2026-03-08T21:50:00.000Z', 525, 0, 0])
    } finally { await live.configure(admin.token, { workDateAttribution: { postShiftTailMinutes: 120 } }) }
  })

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

  // A rule set whose only content is a shift mapping, as an import may name it.
  async function mappingRuleSet(then: Record<string, string>, rule?: Record<string, string>) {
    const created = await call('/api/attendance/rule-sets', admin.token, {
      orgId: live.orgId, name: 'frozen writer mapping ' + randomUUID(),
      config: { ...(rule ? { rule } : {}), policies: { shiftMappings: [{ name: 'mapping', when: {}, then }] } },
    })
    expect(created.status, created.raw).toBe(201)
    return String(created.json.data.id)
  }
  // Preview and commit of one row through a rule set; [first in, last out, second in, work, late, early, status].
  async function importThroughRuleSet(userId: string, workDate: string, ruleSetId: string, fields: Record<string, string>) {
    const importRows = [{ userId, workDate, fields }]
    const previewed = await call('/api/attendance/import/preview', admin.token, { orgId: live.orgId, mode: 'override', ruleSetId, rows: importRows })
    expect(previewed.status, previewed.raw).toBe(200)
    const committed = await commitBody({ ruleSetId, rows: importRows })
    const stored = (await live.pool.query(`SELECT timezone, first_in_at, last_out_at, meta->>'clockIn2' AS second_in, work_minutes, late_minutes, early_leave_minutes, status
      FROM attendance_records WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`, [live.orgId, userId, workDate])).rows[0]
    const iso = (value: unknown) => value ? new Date(value as string).toISOString() : null
    return {
      preview: previewed.json.data.items.map((item: Record<string, unknown>) =>
        [item.firstInAt, item.lastOutAt, item.workMinutes, item.lateMinutes, item.earlyLeaveMinutes, item.status])[0],
      commit: [committed.status, codeOf(committed)],
      stored: [stored.timezone, iso(stored.first_in_at), iso(stored.last_out_at), stored.second_in, stored.work_minutes, stored.late_minutes, stored.early_leave_minutes, stored.status],
    }
  }
  // Waits until a statement of this database that contains the text waits for a lock.
  async function untilBlocked(text: string) {
    for (let i = 0; i < 1200; i += 1) {
      const { rowCount } = await live.pool.query(`SELECT 1 FROM pg_stat_activity
        WHERE datname=current_database() AND wait_event_type='Lock' AND strpos(query, $1) > 0`, [text])
      if (rowCount) return
      await new Promise(resolve => setTimeout(resolve, 50))
    }
    throw new Error('no statement waits for a lock: ' + text)
  }

  caseIt('C36 a shift mapping that names the company\'s zone of today gives the frozen zone on a frozen day', async () => {
    const [employee, open] = [await employeeUser(), await employeeUser()]
    const day = '2026-04-08'
    // The day before has a 09:00-18:00 shift in UTC; 01:00 on the day lies in it when read in Asia/Shanghai.
    await assignZonelessShift(employee.userId, shift(day, -1), shift(day, -1))
    await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    const punches = { firstInAt: '09:00', lastOutAt: '18:00', clockIn2: '13:00' }
    const todays = await mappingRuleSet({ timezone: 'Asia/Shanghai' })
    expect(await importThroughRuleSet(employee.userId, day, todays, punches)).toEqual({
      preview: [at(day, '09:00'), at(day, '18:00'), 540, 0, 0, 'normal'], commit: [200, null],
      stored: ['UTC', at(day, '09:00'), at(day, '18:00'), at(day, '13:00'), 540, 0, 0, 'normal'],
    })
    // The punch is attributed in the frozen zone too.
    expect(await importThroughRuleSet(employee.userId, day, todays, { ...punches, firstInAt: '01:00' })).toMatchObject({
      commit: [200, null], stored: ['UTC', at(day, '01:00'), at(day, '18:00'), at(day, '13:00'), 1020, 0, 0, 'normal'],
    })
    // A third zone in a mapping stays the mapping's, and so does today's on a day that is not frozen.
    expect(await importThroughRuleSet(employee.userId, day, await mappingRuleSet({ timezone: 'Asia/Tokyo' }), punches)).toEqual({
      preview: [at(day, '00:00'), at(day, '09:00'), 540, 0, 0, 'normal'], commit: [200, null],
      stored: ['UTC', at(day, '00:00'), at(day, '09:00'), at(day, '04:00'), 540, 0, 0, 'normal'],
    })
    expect(await importThroughRuleSet(open.userId, day, todays, punches)).toEqual({
      preview: [at(day, '01:00'), at(day, '10:00'), 540, 0, 0, 'normal'], commit: [200, null],
      stored: ['Asia/Shanghai', at(day, '01:00'), at(day, '10:00'), at(day, '05:00'), 540, 0, 0, 'normal'],
    })
    await expectHealthy(employee, day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C37 around a clock change such a mapping gives what the same import gave before the company moved', async () => {
    const [newYork, london] = ['America/New_York', 'Europe/London']
    for (const { day, zone, moved } of [
      { day: '2025-11-02', zone: newYork, moved: london },
      { day: '2026-03-08', zone: newYork, moved: london },
      { day: '2026-03-29', zone: london, moved: newYork },
    ]) {
      const [before, after] = [await employeeUser(), await employeeUser()]
      await mustSaveDefault(zone, at(shift(day, -2), '23:30'))
      for (const employee of [before, after]) {
        for (const [eventType, time] of [['check_in', '14:05'], ['check_out', '21:50']] as const) {
          const punched = await punch(employee.token, eventType, at(day, time))
          expect(punched.status, punched.raw).toBe(200)
        }
        expect((await recordOn(employee.userId, day)).companion?.timezone, day).toBe(zone)
      }
      const hours = { workStartTime: '05:00', workEndTime: '13:00' }
      const punches = { firstInAt: '05:30', lastOutAt: '12:30', clockIn2: '11:00' }
      const unmoved = await importThroughRuleSet(before.userId, day, await mappingRuleSet({ timezone: zone, ...hours }), punches)
      expect([unmoved.commit, unmoved.stored[0]], day).toEqual([[200, null], zone])
      await mustSaveDefault(moved, at(shift(day, 1), '23:30'))
      expect(await importThroughRuleSet(after.userId, day, await mappingRuleSet({ timezone: moved, ...hours }), punches), day).toEqual(unmoved)
    }
    await mustSaveDefault('UTC', '2026-03-30T23:30:00.000Z')
  })

  // Runs an import that reads the employee's frozen day as not frozen: its companion is back when the import has
  // waited for the record.
  async function whileFreezing<T>(userId: string, start: () => Promise<T>, meanwhile?: (query: (sql: string, values: unknown[]) => Promise<unknown>) => Promise<unknown>) {
    const client = await live.pool.connect()
    try {
      await client.query('BEGIN')
      await client.query("SET LOCAL session_replication_role = 'replica'")
      const companion = (await client.query(`DELETE FROM attendance_timezone_context_companions AS c
        WHERE org_id=$1 AND user_id=$2 RETURNING to_jsonb(c) AS row`, [live.orgId, userId])).rows[0].row
      await client.query('COMMIT')
      await client.query('BEGIN')
      await client.query('SELECT id FROM attendance_records WHERE org_id=$1 AND user_id=$2 FOR UPDATE', [live.orgId, userId])
      const importing = start()
      await untilBlocked('JOIN unnest($2::text[], $3::date[]) AS t(user_id, work_date)')
      await client.query(`INSERT INTO attendance_timezone_context_companions
        SELECT (jsonb_populate_record(NULL::attendance_timezone_context_companions, $1::jsonb)).*`, [JSON.stringify(companion)])
      await meanwhile?.((sql, values) => client.query(sql, values))
      await client.query('COMMIT')
      return await importing
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  }

  caseIt('C38 the import checks the day it writes, not each of the rows folded into it', async () => {
    // A repair adds the companion after the import has read the frozen zones and before it locks the record. Two
    // rows of one employee name the same day; the later one, by its group's rule set, decides the written zone.
    const day = '2026-04-18'
    const groupName = 'frozen writer group ' + randomUUID()
    const created = await call('/api/attendance/rule-sets', admin.token, {
      orgId: live.orgId, name: 'frozen writer group rule ' + randomUUID(), config: { rule: { timezone: 'UTC' } },
    })
    expect(created.status, created.raw).toBe(201)
    const group = await call('/api/attendance/groups', admin.token, { orgId: live.orgId, name: groupName, ruleSetId: created.json.data.id })
    expect(group.status, group.raw).toBe(200)
    const importWhileRepaired = async (order: Array<'default' | 'group'>) => {
      const employee = await employeeUser()
      await freezeDay(employee, day)
      await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
      const fields = { firstInAt: at(day, '08:50'), lastOutAt: at(day, '18:05') }
      const row = {
        default: { userId: employee.userId, workDate: `${day} 00:00:00+08`, fields },
        group: { userId: employee.userId, workDate: day, fields: { ...fields, attendanceGroup: groupName } },
      }
      const committed = await whileFreezing(employee.userId, () => commitBody({ rows: order.map(name => row[name]) }))
      const { record, companion: frozen } = await recordOn(employee.userId, day)
      return { status: committed.status, code: codeOf(committed), record: record?.timezone, frozen: frozen?.timezone }
    }
    expect(await importWhileRepaired(['default', 'group'])).toEqual({ status: 200, code: null, record: 'UTC', frozen: 'UTC' })
    expect(await importWhileRepaired(['group', 'default'])).toEqual({ status: 409, code: FROZEN_CONFLICT, record: 'UTC', frozen: 'UTC' })
  })

  // An importer whose only import right is a scheduler scope over the employee on these days.
  async function scopedImporter(days: { from: string, to: string }) {
    const [importer, employee] = [await employeeUser(), await employeeUser()]
    const group = (await live.pool.query('INSERT INTO attendance_schedule_groups (org_id,name) VALUES ($1,$2) RETURNING id',
      [live.orgId, 'frozen writer scope ' + randomUUID()])).rows[0].id
    await live.pool.query(`INSERT INTO attendance_schedule_group_members (org_id,schedule_group_id,user_id,effective_from,effective_to)
      VALUES ($1,$2,$3,$4,$5)`, [live.orgId, group, employee.userId, days.from, days.to])
    await live.pool.query(`INSERT INTO attendance_scheduler_scopes (org_id,subject_type,subject_ref,actions,scope)
      VALUES ($1,'user',$2,ARRAY['import'],$3::jsonb)`, [live.orgId, importer.userId, JSON.stringify({ scheduleGroupIds: [group] })])
    return { importer, employee }
  }

  caseIt('C39 a scoped importer writes no day that the scheduler scope check did not see', async () => {
    // The scope check and the import each read the row's instant in the company's zone. The zone is changed between
    // the two: the row was checked as the 24th (Asia/Shanghai) and would be written to the 23rd (UTC).
    const [checked, written] = ['2026-04-28', '2026-04-27']
    const importAs = async (path: string, token: string, userId: string, withSkippedRow: boolean, change?: () => Promise<void>) => {
      const prepared = await call('/api/attendance/import/prepare', token, { orgId: live.orgId })
      expect(prepared.status, prepared.raw).toBe(200)
      const attendanceGroup = 'frozen writer new group ' + randomUUID()
      const body = {
        orgId: live.orgId, mode: 'override', idempotencyKey: 'frozen-writers-scope-' + randomUUID(), commitToken: prepared.json.data.commitToken,
        groupSync: { autoCreate: true, autoAssignMembers: true },
        ...(withSkippedRow ? { mappingProfileId: 'dingtalk_csv_daily_summary' } : {}),
        rows: [
          { userId, workDate: `${checked}T00:30:00+08:00`, fields: { firstInAt: '01:00', attendanceGroup } },
          ...(withSkippedRow ? [{ userId, workDate: checked, fields: { firstInAt: '09:00', lastOutAt: '18:00', attendanceGroup } }] : []),
        ],
      }
      if (!change) return call(path, token, body)
      const client = await live.pool.connect()
      try {
        await client.query('BEGIN')
        await client.query('LOCK TABLE attendance_schedule_group_members IN ACCESS EXCLUSIVE MODE')
        const importing = call(path, token, body)
        await untilBlocked('SELECT DISTINCT m.schedule_group_id, g.department_ref')
        await change()
        await client.query('COMMIT')
        return await importing
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
    }
    const toUtc = () => mustSaveDefault('UTC', at(shift(checked, 1), '20:30'))
    const forbidden = { status: 403, code: 'SCHEDULER_SCOPE_FORBIDDEN' }
    const seen: unknown[] = []
    for (const path of ['/api/attendance/import/commit', '/api/attendance/import']) {
      const label = (name: string) => `${path} ${name}`
      const run = async (name: string, scoped: Awaited<ReturnType<typeof scopedImporter>>, change?: () => Promise<void>, withSkippedRow = false) => {
        await mustSaveDefault('Asia/Shanghai', at(shift(checked, 1), '20:00'))
        const before = await effects()
        const response = await importAs(path, scoped.importer.token, scoped.employee.userId, withSkippedRow, change)
        const { records } = await rows(scoped.employee.userId)
        seen.push([label(name), response.status, codeOf(response), records.map(row => row.work_date), JSON.stringify(await effects()) === JSON.stringify(before)])
      }
      // Nothing changes in between: the checked day is written.
      await run('unchanged', await scopedImporter({ from: checked, to: checked }))
      // The scope covers both days: the day the import reads is checked too, and the import goes on.
      await run('both days allowed', await scopedImporter({ from: written, to: checked }), toUtc)
      await run('one day allowed', await scopedImporter({ from: checked, to: checked }), toUtc)
      // The profile requires a check-out: the moving row is only listed as skipped, next to a written row whose
      // plain date does not move.
      await run('row skipped, unchanged', await scopedImporter({ from: checked, to: checked }), undefined, true)
      await run('row skipped', await scopedImporter({ from: checked, to: checked }), toUtc, true)
      // The 23rd is frozen in Asia/Shanghai, with a shift 22:00-03:00 (UTC) published later for the day before.
      const frozen = await scopedImporter({ from: checked, to: checked })
      await mustSaveDefault('Asia/Shanghai', at(shift(written, -2), '20:00'))
      for (const [eventType, time] of [['check_in', '01:00'], ['check_out', '10:00']] as const) {
        const punched = await punch(frozen.employee.token, eventType, at(written, time))
        expect(punched.status, punched.raw).toBe(200)
      }
      punchClock.setOnlinePunchInstantForTests(at(written, '20:00'))
      const night = await call('/api/attendance/shifts', admin.token, {
        orgId: live.orgId, name: 'frozen writer night ' + randomUUID(), timezone: 'UTC', start_time: '22:00', end_time: '03:00',
        is_overnight: true, late_grace_minutes: 0, early_grace_minutes: 0, rounding_minutes: 0, working_days: [0, 1, 2, 3, 4, 5, 6],
      })
      expect(night.status, night.raw).toBe(201)
      const assigned = await call('/api/attendance/assignments', admin.token, {
        orgId: live.orgId, userId: frozen.employee.userId, shiftId: String(night.json.data.id), startDate: shift(written, -1), endDate: shift(written, -1), isActive: true,
      })
      expect(assigned.status, assigned.raw).toBe(201)
      const untouched = await fullRows(frozen.employee.userId)
      await run('one day allowed, the other frozen', frozen, toUtc)
      seen.push([label('frozen day unchanged'), JSON.stringify(await fullRows(frozen.employee.userId)) === JSON.stringify(untouched)])
    }
    await mustSaveDefault('UTC', at(shift(checked, 1), '21:00'))
    expect(seen).toEqual(['/api/attendance/import/commit', '/api/attendance/import'].flatMap(path => [
      [`${path} unchanged`, 200, null, [checked], false],
      [`${path} both days allowed`, 200, null, [written], false],
      [`${path} one day allowed`, forbidden.status, forbidden.code, [], true],
      [`${path} row skipped, unchanged`, 200, null, [checked], false],
      [`${path} row skipped`, forbidden.status, forbidden.code, [], true],
      [`${path} one day allowed, the other frozen`, forbidden.status, forbidden.code, [written], true],
      [`${path} frozen day unchanged`, true],
    ]))
    // The async commit takes only importers with full import rights, so it has no such check to miss.
    const scoped = await scopedImporter({ from: checked, to: checked })
    const refused = await importAs('/api/attendance/import/commit-async', scoped.importer.token, scoped.employee.userId, false)
    expect([refused.status, codeOf(refused)], refused.raw).toEqual([403, 'FORBIDDEN'])
  })

  caseIt('C29 a queued job without a plan cannot re-zone a frozen day or clear its punches through another date spelling', async () => {
    // Its writer binds the row's own date text, which PostgreSQL reads as the frozen day; the importer finds
    // neither the day's shift nor its record by that text. In the frozen zone the job does what main does.
    // A refused job stays running for the queue's retries, like every job of this kind that fails.
    // The importer reads '05-08-2026' as 2005-08-20; with a day above 12 it reads no date and the job ends on that.
    const day = '2026-05-08'
    const [year, month, date] = day.split('-')
    const spellings = [`${month}/${date}/${year}`, `${month}-${date}-${year}`, `${day} 00:00:00+08`]
    const employees = [] as Array<Awaited<ReturnType<typeof employeeUser>>>
    for (const _ of [...spellings, 'same zone']) employees.push(await employeeUser())
    for (const employee of employees) await freezeDay(employee, day)
    const job = (userId: string, ...workDates: string[]) => nullVersionJob({ rows: workDates.map(workDate => ({ userId, workDate, fields: { firstInAt: at(day, '08:50') } })) })
    const sameZone = employees[spellings.length]
    // The refusal of a zone suffix belongs to the import plan: this job runs with the suffix as on main, also when
    // the row of the next day has made the import read the frozen zone.
    for (const workDates of [[spellings[0]], [spellings[2]], [shift(day, 1), spellings[2]]]) {
      expect(await job(sameZone.userId, ...workDates), workDates.join()).toMatchObject({ status: 'completed', w4_contract_version: null, thrown: null })
      expect((await recordOn(sameZone.userId, day)).record?.timezone).toBe('UTC')
    }
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    for (const [i, workDate] of spellings.entries()) {
      const before = await fullRows(employees[i].userId)
      expect(before.records).toHaveLength(1)
      expect(await job(employees[i].userId, workDate), workDate).toMatchObject({ status: 'running', error: null, w4_contract_version: null, thrown: FROZEN_CONFLICT })
      expect(await fullRows(employees[i].userId), workDate).toEqual(before)
    }
    await expectHealthy(employees[0], day, 'UTC', 'Asia/Shanghai')
  })

  caseIt('C40 a row that names its frozen day with a zone suffix is refused, whatever day its punch belongs to', async () => {
    // The company stays in Asia/Tokyo. The day's 09:00-18:00 shift was saved without a timezone (UTC); read in the
    // frozen Asia/Tokyo it contains 03:00Z. The importer keeps this spelling as the row's text.
    const [employee, open] = [await employeeUser(), await employeeUser()]
    const day = '2026-05-14'
    await assignZonelessShift(employee.userId, shift(day, -1), day)
    await assignZonelessShift(open.userId, day, day)
    await mustSaveDefault('Asia/Tokyo', at(shift(day, -1), '20:00'))
    expect((await punch(employee.token, 'check_in', at(day, '00:00'))).status).toBe(200)
    expect((await punch(employee.token, 'check_out', at(day, '09:00'))).status).toBe(200)
    const before = await fullRows(employee.userId)
    expect(before.records.map(row => [row.timezone, new Date(row.first_in_at).toISOString(), new Date(row.last_out_at).toISOString()]))
      .toEqual([['Asia/Tokyo', at(day, '00:00'), at(day, '09:00')]])
    for (const fields of [{ firstInAt: at(day, '03:00'), lastOutAt: at(day, '08:00') }, { firstInAt: at(shift(day, -1), '10:00') }]) {
      const refused = await commitBody({ rows: [{ userId: employee.userId, workDate: `${day} 00:00:00+08`, fields }] })
      expect([refused.status, refused.json.error], refused.raw).toEqual([422, { code: TEXT_REFUSED, message: textRefusal(1, `${day} 00:00:00+08`) }])
      expect(await fullRows(employee.userId)).toEqual(before)
    }
    // With the plain day the same rows are imported and refused as rows of this and of the day before, whose shift
    // is 09:00Z-18:00Z because that day is not frozen.
    const plain = await commitBody({ rows: [{ userId: employee.userId, workDate: day, fields: { firstInAt: at(day, '03:00'), lastOutAt: at(day, '08:00') } }] })
    expect(plain.status, plain.raw).toBe(200)
    const previous = await commitBody({ rows: [{ userId: employee.userId, workDate: day, fields: { firstInAt: at(shift(day, -1), '10:00') } }] })
    expect([previous.status, codeOf(previous)], previous.raw).toEqual([422, 'WORK_DATE_ATTRIBUTION_MISMATCH'])
    // On a day that is not frozen the text is compared, as on main: 10:00Z lies in the shift in UTC.
    const unfrozen = await commitBody({ rows: [{ userId: open.userId, workDate: `${day} 00:00:00+08`, fields: { firstInAt: at(day, '10:00') } }] })
    expect([unfrozen.status, codeOf(unfrozen)], unfrozen.raw).toEqual([422, 'WORK_DATE_ATTRIBUTION_MISMATCH'])
    // An unknown zone in a shift mapping does not matter to a row without punches.
    const unknown = await commitBody({
      mode: 'merge', ruleSetId: await mappingRuleSet({ timezone: 'Mars/Base' }), rows: [{ userId: employee.userId, workDate: day, fields: { workMinutes: 480 } }],
    })
    expect(unknown.status, unknown.raw).toBe(200)
    await expectHealthy(employee, day, 'Asia/Tokyo', 'Asia/Tokyo')
  })

  caseIt('C41 the zone a shift mapping is compared with is the company\'s, by any of its names, and not the assigned shift\'s', async () => {
    const [assigned, free] = [await employeeUser(), await employeeUser()]
    const day = '2026-05-18'
    const created = await call('/api/attendance/shifts', admin.token, {
      orgId: live.orgId, name: 'frozen writer tokyo mapping shift', timezone: 'Asia/Tokyo', start_time: '09:00', end_time: '18:00',
      is_overnight: false, late_grace_minutes: 0, early_grace_minutes: 0, rounding_minutes: 0, working_days: [0, 1, 2, 3, 4, 5, 6],
    })
    expect(created.status, created.raw).toBe(201)
    const published = await call('/api/attendance/assignments', admin.token, {
      orgId: live.orgId, userId: assigned.userId, shiftId: String(created.json.data.id), startDate: day, endDate: day, isActive: true,
    })
    expect(published.status, published.raw).toBe(201)
    await freezeDay(assigned, day)
    expect((await punch(free.token, 'check_in', at(day, '09:00'))).status).toBe(200)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    const punches = { firstInAt: '09:00', lastOutAt: '18:00' }
    const inZone = (first: string, last: string) => ({
      preview: [at(day, first), at(day, last), 540, 0, 0, 'normal'], commit: [200, null],
      stored: ['UTC', at(day, first), at(day, last), null, 540, 0, 0, 'normal'],
    })
    // The company's zone, also by another of its names: the frozen zone, with the assigned shift and without one.
    for (const timezone of ['Asia/Shanghai', 'PRC']) {
      const ruleSet = await mappingRuleSet({ timezone })
      expect(await importThroughRuleSet(assigned.userId, day, ruleSet, punches), timezone).toEqual(inZone('09:00', '18:00'))
      expect(await importThroughRuleSet(free.userId, day, ruleSet, punches), timezone).toEqual(inZone('09:00', '18:00'))
    }
    // A third zone stays the mapping's, also when it is the assigned shift's.
    const third = await mappingRuleSet({ timezone: 'Asia/Tokyo' })
    expect(await importThroughRuleSet(assigned.userId, day, third, punches)).toEqual(inZone('00:00', '09:00'))
    expect(await importThroughRuleSet(free.userId, day, third, punches)).toEqual(inZone('00:00', '09:00'))
  })

  caseIt('C42 an uploaded row that moves to another day between the scans is read in the frozen zones of that day', async () => {
    const [refused, imported] = [await employeeUser(), await employeeUser()]
    const day = '2026-05-23'
    const before = shift(day, -1)
    // The day before has a zoneless 09:00-18:00 shift and freezes in Asia/Tokyo; the day freezes in UTC.
    await assignZonelessShift(refused.userId, before, before)
    await mustSaveDefault('Asia/Tokyo', at(shift(before, -1), '20:00'))
    expect((await punch(refused.token, 'check_in', at(before, '00:00'))).status).toBe(200)
    expect((await punch(refused.token, 'check_out', at(before, '09:00'))).status).toBe(200)
    await mustSaveDefault('UTC', at(before, '20:00'))
    for (const employee of [refused, imported]) {
      expect((await punch(employee.token, 'check_in', at(day, '09:00'))).status).toBe(200)
      expect((await punch(employee.token, 'check_out', at(day, '17:15'))).status).toBe(200)
    }
    const stored = async (userId: string) => (await live.pool.query(`SELECT work_date::text AS day, timezone, first_in_at, last_out_at
      FROM attendance_records WHERE org_id=$1 AND user_id=$2 ORDER BY work_date`, [live.orgId, userId])).rows
      .map(row => [row.day, row.timezone, new Date(row.first_in_at).toISOString(), new Date(row.last_out_at).toISOString()])
    const frozen = [[before, 'Asia/Tokyo', at(before, '00:00'), at(before, '09:00')], [day, 'UTC', at(day, '09:00'), at(day, '17:15')]]
    expect([await stored(refused.userId), await stored(imported.userId)]).toEqual([frozen, [frozen[1]]])
    // Uploads one row and changes the company's zone after the first scan of the file and before the second.
    const importUpload = async (userId: string, workDate: string, firstInAt: string, lastOutAt: string, zoneOfSecondScan: string) => {
      const uploaded = await fetch(`${live.getBaseUrl()}/api/attendance/import/upload?orgId=${live.orgId}&filename=moved-row.csv`, {
        method: 'POST', headers: { 'Content-Type': 'text/csv', Authorization: `Bearer ${admin.token}` },
        body: `workDate,userId,firstInAt,lastOutAt\n${workDate},${userId},${firstInAt},${lastOutAt}\n`,
      })
      const upload = await uploaded.json() as { data?: { fileId?: string } }
      expect(uploaded.status, JSON.stringify(upload)).toBe(201)
      const client = await live.pool.connect()
      try {
        await client.query('BEGIN')
        await client.query('LOCK TABLE attendance_holidays IN ACCESS EXCLUSIVE MODE')
        const importing = commitBody({ userId, csvFileId: upload.data?.fileId })
        await untilBlocked('attendance_holidays')
        await client.query('UPDATE attendance_rules SET timezone=$2 WHERE org_id=$1 AND is_default', [live.orgId, zoneOfSecondScan])
        await client.query('COMMIT')
        return await importing
      } finally {
        await client.query('ROLLBACK')
        client.release()
      }
    }
    // 00:30 of the next day in Asia/Shanghai is the day in UTC. 03:00Z of the day before lies in that day's shift in its
    // frozen Asia/Tokyo, and in no window in the shift's own zone.
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    const other = await importUpload(refused.userId, `${shift(day, 1)}T00:30:00+08:00`, at(before, '03:00'), at(before, '08:00'), 'UTC')
    expect([other.status, codeOf(other)], other.raw).toEqual([422, 'WORK_DATE_ATTRIBUTION_MISMATCH'])
    expect(other.raw).toContain(`Resolved workDate ${before} does not match imported workDate ${day}`)
    expect(await stored(refused.userId)).toEqual(frozen)
    // 18:00Z of the day before is that day in UTC and the day in Asia/Shanghai.
    await mustSaveDefault('UTC', at(shift(day, 1), '20:00'))
    const moved = await importUpload(imported.userId, at(before, '18:00'), at(day, '08:50'), at(day, '18:05'), 'Asia/Shanghai')
    expect(moved.status, moved.raw).toBe(200)
    expect(await stored(imported.userId)).toEqual([[day, 'UTC', at(day, '08:50'), at(day, '18:05')]])
  })

  caseIt('C43 a request that its duplicate has committed gets the stored answer when its day was frozen meanwhile', async () => {
    const day = '2026-05-28'
    const { importer, employee } = await scopedImporter({ from: day, to: day })
    await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    const importAs = async (token: string, idempotencyKey: string) => {
      const prepared = await call('/api/attendance/import/prepare', token, { orgId: live.orgId })
      expect(prepared.status, prepared.raw).toBe(200)
      return call('/api/attendance/import/commit', token, {
        orgId: live.orgId, mode: 'override', idempotencyKey, commitToken: prepared.json.data.commitToken,
        rows: [{ userId: employee.userId, workDate: day, fields: { firstInAt: at(day, '08:50'), lastOutAt: at(day, '18:05') } }],
      })
    }
    // The first request commits. The second one, with the same key, looked for it too early and reads the day before
    // it is frozen: the key is hidden until the second request waits for the record.
    const duplicate = async (first: string, second: string) => {
      const key = 'frozen-writers-replay-' + randomUUID()
      const setKey = 'UPDATE attendance_import_batches SET idempotency_key=$3 WHERE org_id=$1 AND idempotency_key=$2'
      const committed = await importAs(first, key)
      expect(committed.status, committed.raw).toBe(200)
      await live.pool.query(setKey, [live.orgId, key, key + '-hidden'])
      const repeated = await whileFreezing(employee.userId, () => importAs(second, key), query => query(setKey, [live.orgId, key + '-hidden', key]))
      return [repeated.status, codeOf(repeated), repeated.json?.data?.batchId === committed.json.data.batchId, repeated.json?.data?.idempotent ?? null]
    }
    expect(await duplicate(admin.token, admin.token)).toEqual([200, null, true, true])
    expect(await duplicate(importer.token, importer.token)).toEqual([200, null, true, true])
    // A scoped importer is not shown what another user committed, as in the first lookup.
    expect(await duplicate(admin.token, importer.token)).toEqual([409, FROZEN_CONFLICT, false, null])
    expect((await recordOn(employee.userId, day)).record?.timezone).toBe('UTC')
  })

  caseIt('C44 a zone suffix on a frozen day is refused in every lane and shown as invalid by the preview, and nothing is written', async () => {
    // The company, the shift and the frozen day are all in UTC. Before the refusal the first of these rows stored a
    // completed day of 480 minutes as a day off with 0 minutes: the clock 18:00 was lost with the suffix.
    const day = '2026-06-03'
    const suffixed = `${day} 00:00:00+08`
    const [worked, free, other] = [await employeeUser(), await employeeUser(), await employeeUser()]
    await assignZonelessShift(worked.userId, day, day)
    await freezeDay(worked, day, { in: '09:00', out: '17:00' })
    await freezeDay(free, day, { in: '09:00', out: '17:00' })
    const stored = async (userId: string) => (await live.pool.query(`SELECT timezone, first_in_at, last_out_at, work_minutes, is_workday
      FROM attendance_records WHERE org_id=$1 AND user_id=$2`, [live.orgId, userId])).rows
      .map(row => [row.timezone, new Date(row.first_in_at).toISOString(), new Date(row.last_out_at).toISOString(), row.work_minutes, row.is_workday])
    for (const employee of [worked, free]) expect(await stored(employee.userId)).toEqual([['UTC', at(day, '09:00'), at(day, '17:00'), 480, true]])
    const state = async () => ({ effects: await effects(), worked: await fullRows(worked.userId), free: await fullRows(free.userId), other: await fullRows(other.userId) })
    const before = await state()

    type Row = { userId: string, workDate: string, fields: Record<string, unknown> }
    const send = async (path: string, token: string, rows: Row[], extra: Record<string, unknown> = {}) => {
      const prepared = await call('/api/attendance/import/prepare', token, { orgId: live.orgId })
      expect(prepared.status, prepared.raw).toBe(200)
      return call('/api/attendance/import' + path, token, {
        orgId: live.orgId, mode: 'override', idempotencyKey: 'frozen-writers-text-' + randomUUID(), commitToken: prepared.json.data.commitToken, rows, ...extra,
      })
    }
    // The refused row is the second one; the first one, on a day that is not frozen, is not written either.
    const first: Row = { userId: other.userId, workDate: day, fields: { firstInAt: at(day, '09:00'), lastOutAt: at(day, '18:00') } }
    const refusal = (response: Awaited<ReturnType<typeof call>>) => [response.status, response.json?.error ?? response.json?.data]
    const asExpected = (text: string) => [422, { code: TEXT_REFUSED, message: textRefusal(2, text) }]
    const groupSync = { autoCreate: true, autoAssignMembers: true }
    for (const path of ['/commit', '/commit-async', '']) {
      for (const [what, userId, fields] of [
        ['shift, absolute in, clock out', worked.userId, { firstInAt: at(day, '10:00'), lastOutAt: '18:00' }],
        ['shift, minutes only', worked.userId, { workMinutes: 480 }],
        ['no shift, absolute punches', free.userId, { firstInAt: at(day, '10:00'), lastOutAt: at(day, '17:00') }],
        ['no shift, minutes only', free.userId, { workMinutes: 480 }],
      ] as Array<[string, string, Record<string, unknown>]>) {
        const response = await send(path, admin.token, [first, { userId, workDate: suffixed, fields: { ...fields, attendanceGroup: 'refused ' + randomUUID() } }], { groupSync })
        expect(refusal(response), `${path} ${what}: ${response.raw}`).toEqual(asExpected(suffixed))
        expect(await state(), `${path} ${what}`).toEqual(before)
      }
    }
    // Dates that start with the year, with slashes, dots or no separators, name the same day.
    const yearFirst = ['2026/06/03 08:00:00+08:00', '2026/6/3T08:00:00+08:00', '2026/6/3Z', '2026.6.3 08:00+08', '20260603 08:00', '20260603T080000Z']
    for (const text of yearFirst) {
      for (const path of ['/commit', '/commit-async', '']) {
        const response = await send(path, admin.token, [first, { userId: worked.userId, workDate: text, fields: { firstInAt: at(day, '10:00'), lastOutAt: '18:00' } }])
        expect(refusal(response), `${path} ${text}: ${response.raw}`).toEqual(asExpected(text))
      }
      const shown = await send('/preview', admin.token, [first, { userId: worked.userId, workDate: text, fields: { firstInAt: at(day, '10:00'), lastOutAt: '18:00' } }])
      expect(shown.status, shown.raw).toBe(200)
      expect(shown.json.data.items.map((item: Record<string, unknown>) => [item.workDate, item.status, item.warnings]), text).toEqual([[day, 'normal', []], [text, 'invalid', [textRefusal(2, text)]]])
      expect(await state(), text).toEqual(before)
    }
    // Not covered: a date that only PostgreSQL reads as this day, and a longer number, keep main's answers.
    const rowWith = (workDate: string) => [{ userId: worked.userId, workDate, fields: { firstInAt: at(day, '10:00'), lastOutAt: '18:00' } }]
    for (const text of ['06/03/2026 08:00', '20260603083000']) {
      const unread = await send('/commit', admin.token, rowWith(text))
      expect([unread.status, codeOf(unread)], unread.raw).toEqual([500, 'INTERNAL_ERROR'])
    }
    const unreadShown = await send('/preview', admin.token, rowWith('06/03/2026 08:00'))
    expect(unreadShown.json.data.items.map((item: Record<string, unknown>) => [item.status, item.warnings]), unreadShown.raw).toEqual([['off', []]])
    expect(await state()).toEqual(before)
    // The message shows the first 40 characters of the text.
    const long = `${day} 00:00:00.${'0'.repeat(40)}+08`
    const cut = await send('/commit', admin.token, [first, { userId: free.userId, workDate: long, fields: { workMinutes: 480 } }])
    expect(refusal(cut), cut.raw).toEqual(asExpected(long.slice(0, 40)))
    // The preview shows the row as invalid, with the sentence of the commit.
    const previewed = await call('/api/attendance/import/preview', admin.token, {
      orgId: live.orgId, mode: 'override', rows: [first, { userId: worked.userId, workDate: suffixed, fields: { firstInAt: at(day, '10:00'), lastOutAt: '18:00' } }],
    })
    expect(previewed.status, previewed.raw).toBe(200)
    expect(previewed.json.data.stats).toMatchObject({ rowCount: 2, invalid: 1, duplicates: 0 })
    expect(previewed.json.data.items.map((item: Record<string, unknown>) => [item.userId, item.workDate, item.status, item.warnings])).toEqual([
      [other.userId, day, 'normal', []], [worked.userId, suffixed, 'invalid', [textRefusal(2, suffixed)]],
    ])
    expect(await state()).toEqual(before)

    // An importer whose scope does not cover the employee learns nothing about the day.
    const { importer, employee: covered } = await scopedImporter({ from: day, to: day })
    const scopedRow = (userId: string) => [{ userId, workDate: suffixed, fields: { workMinutes: 480 } }]
    for (const path of ['/commit', '', '/preview']) {
      const outside = await send(path, importer.token, scopedRow(worked.userId))
      expect([outside.status, codeOf(outside)], `${path} ${outside.raw}`).toEqual([403, 'SCHEDULER_SCOPE_FORBIDDEN'])
    }
    await freezeDay(covered, day)
    const inside = await send('/commit', importer.token, scopedRow(covered.userId))
    expect(refusal(inside), inside.raw).toEqual([422, { code: TEXT_REFUSED, message: textRefusal(1, suffixed) }])
    expect(await fullRows(worked.userId)).toEqual(before.worked)

    // What the importer reads as the plain day is imported as before.
    for (const [minute, text] of [day, `${day} 00:00:00`, '2026/6/3', '20260603', `${day}T08:00:00Z`].entries()) {
      const committed = await send('/commit', admin.token, [{ userId: worked.userId, workDate: text, fields: { firstInAt: at(day, `10:0${minute}`), lastOutAt: '18:00' } }])
      expect(committed.status, `${text}: ${committed.raw}`).toBe(200)
      expect(await stored(worked.userId), text).toEqual([['UTC', at(day, `10:0${minute}`), at(day, '18:00'), 480 - minute, true]])
    }
    // An uploaded file and an entries list with the suffix: those readers cut the text to the day before this check.
    const uploaded = await fetch(`${live.getBaseUrl()}/api/attendance/import/upload?orgId=${live.orgId}&filename=suffix.csv`, {
      method: 'POST', headers: { 'Content-Type': 'text/csv', Authorization: `Bearer ${admin.token}` },
      body: `workDate,userId,firstInAt,lastOutAt\n${suffixed},${worked.userId},${at(day, '10:10')},18:00\n`,
    })
    const upload = await uploaded.json() as { data?: { fileId?: string } }
    expect(uploaded.status, JSON.stringify(upload)).toBe(201)
    const entries = [['firstInAt', at(day, '10:20')], ['lastOutAt', '18:00']].map(([column, value]) => ({ userId: worked.userId, workDate: suffixed, column, value }))
    for (const [minute, body] of [[10, { userId: worked.userId, csvFileId: upload.data?.fileId }], [20, { entries }]] as const) {
      const committed = await commitBody(body)
      expect(committed.status, committed.raw).toBe(200)
      expect(await stored(worked.userId)).toEqual([['UTC', at(day, `10:${minute}`), at(day, '18:00'), 480 - minute, true]])
    }
    await expectHealthy(worked, day, 'UTC', 'UTC')
  })

  caseIt('C45 a zone suffix is refused before the shifts of two frozen days are compared', async () => {
    // Asia/Tokyo throughout. The night shift 23:00-06:00 of the day before and its two hours after the end contain
    // 07:30 of the day, and so does the day's own shift 07:00-14:00, which wins for the plain day.
    const employee = await employeeUser()
    const day = '2026-06-10'
    const before = shift(day, -1)
    await mustSaveDefault('Asia/Tokyo', at(shift(before, -1), '20:00'))
    await assignZonelessShift(employee.userId, before, before, { start: '23:00', end: '06:00' })
    await assignZonelessShift(employee.userId, day, day, { start: '07:00', end: '14:00' })
    for (const [eventType, instant] of [['check_in', at(before, '14:05')], ['check_out', at(before, '20:50')], ['check_in', at(before, '22:05')], ['check_out', at(day, '04:50')]] as const) {
      const punched = await punch(employee.token, eventType, instant)
      expect(punched.status, punched.raw).toBe(200)
    }
    const untouched = await fullRows(employee.userId)
    expect(untouched.companions.map(row => row.timezone)).toEqual(['Asia/Tokyo', 'Asia/Tokyo'])
    const importAs = (workDate: string) => commitBody({ rows: [{ userId: employee.userId, workDate, fields: { firstInAt: at(before, '22:30') } }] })
    const refused = await importAs(`${day} 00:00:00+08`)
    expect([refused.status, refused.json.error], refused.raw).toEqual([422, { code: TEXT_REFUSED, message: textRefusal(1, `${day} 00:00:00+08`) }])
    expect(await fullRows(employee.userId)).toEqual(untouched)
    const plain = await importAs(day)
    expect(plain.status, plain.raw).toBe(200)
  })

  caseIt('C46 a shift mapping that already names the frozen zone by another name stays as written in the import plan', async () => {
    const employee = await employeeUser()
    const day = '2026-06-16'
    const zone = 'America/New_York'
    await grantImportRole()
    await mustSaveDefault(zone, at(shift(day, -1), '23:30'))
    expect((await punch(employee.token, 'check_in', at(day, '13:05'))).status).toBe(200)
    expect((await punch(employee.token, 'check_out', at(day, '21:50'))).status).toBe(200)
    const prepared = await call('/api/attendance/import/prepare', admin.token, { orgId: live.orgId })
    const started = await call('/api/attendance/import/commit-async', admin.token, {
      orgId: live.orgId, mode: 'override', idempotencyKey: 'frozen-writers-alias-' + randomUUID(), commitToken: prepared.json.data.commitToken,
      ruleSetId: await mappingRuleSet({ timezone: 'US/Eastern' }), rows: [{ userId: employee.userId, workDate: day, fields: { firstInAt: '09:00', lastOutAt: '18:00' } }],
    })
    expect(started.status, started.raw).toBe(200)
    // The zone of the rule in the stored plan is the mapping's; the record keeps the zone of its companion.
    const plan = (await live.pool.query('SELECT chunk FROM attendance_import_legacy_execution_plan_chunks WHERE job_id=$1', [started.json.data.job.id])).rows
    const zones = JSON.stringify(plan).match(/(?:US\/Eastern|America\/New_York)/g) ?? []
    expect([...new Set(zones)].sort()).toEqual([zone, 'US/Eastern'])
    const stored = async () => (await live.pool.query(`SELECT timezone, first_in_at, last_out_at, work_minutes FROM attendance_records
      WHERE org_id=$1 AND user_id=$2`, [live.orgId, employee.userId])).rows
      .map(row => [row.timezone, new Date(row.first_in_at).toISOString(), new Date(row.last_out_at).toISOString(), row.work_minutes])
    const imported = [[zone, at(day, '13:00'), at(day, '22:00'), 540]]
    for (let i = 0; i < 240 && JSON.stringify(await stored()) !== JSON.stringify(imported); i += 1) await new Promise(resolve => setTimeout(resolve, 250))
    expect(await stored()).toEqual(imported)
    await mustSaveDefault('UTC', at(shift(day, 1), '23:30'))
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
    await grantImportRole()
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

  caseIt('C4 outdoor_punch approval on a frozen day keeps the frozen zone', async () => {
    const [onWorkday, onHoliday] = [await employeeUser(), await employeeUser()]
    const day = caseDay()
    const flow = await call('/api/attendance/approval-flows', admin.token, { orgId: live.orgId, name: 'frozen writer outdoor', requestType: 'outdoor_punch', isActive: true, steps: [] })
    expect(flow.status, flow.raw).toBeLessThan(300)
    await live.configure(admin.token, { punchPolicy: { outdoor: { requireApproval: true, requireNote: false, requirePhoto: false } } })
    const approve = async (employee: { userId: string }) => {
      const pending = (await live.pool.query(`SELECT id FROM attendance_requests WHERE org_id=$1 AND user_id=$2
        AND request_type='outdoor_punch' AND status='pending'`, [live.orgId, employee.userId])).rows
      expect(pending).toHaveLength(1)
      const approved = await call(`/api/attendance/requests/${pending[0].id}/approve`, admin.token, { orgId: live.orgId })
      expect(approved.status, approved.raw).toBe(200)
      return (await live.pool.query(`SELECT timezone, work_minutes
        FROM attendance_records WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`, [live.orgId, employee.userId, day])).rows
    }
    try {
      await mustSaveDefault('UTC', at(shift(day, -1), '20:00'))
      for (const employee of [onWorkday, onHoliday]) {
        const inResp = await punch(employee.token, 'check_in', at(day, '09:00'))
        expect(inResp.status, inResp.raw).toBe(200)
        const outdoor = await punch(employee.token, 'check_out', at(day, '17:15'), { outdoor: true })
        expect(outdoor.status, outdoor.raw).toBeLessThan(300)
        expect((await recordOn(employee.userId, day)).companion?.timezone).toBe('UTC')
      }
      // Today's hours and holidays apply to an approval, as before. Its status is not asserted: the approval
      // reads the weekday of a Date value, so it takes every day without a holiday row for a day off.
      await mustSaveDefault('Asia/Shanghai', at(day, '20:00'), { start: '10:00', end: '19:00' })
      expect(await approve(onWorkday))
        .toEqual([{ timezone: 'UTC', work_minutes: 495 }])
      const holiday = await call('/api/attendance/holidays', admin.token, { date: day, name: 'synthetic post-freeze outdoor holiday', isWorkingDay: false })
      expect(holiday.status, holiday.raw).toBe(201)
      expect(await approve(onHoliday)).toEqual([{ timezone: 'UTC', work_minutes: 495 }])
    } finally {
      await live.configure(admin.token, { punchPolicy: { outdoor: { requireApproval: false } } })
      // Later cases expect the 09:00-18:00 default.
      await mustSaveDefault('Asia/Shanghai', at(day, '20:30'), { start: '09:00', end: '18:00' })
    }
    await expectHealthy(onWorkday, day, 'UTC', 'Asia/Shanghai')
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

  caseIt('C9 the import guard refuses only a write that changes a frozen zone, on the day PostgreSQL reads', async () => {
    const [{ userId, token }, other] = [await employeeUser(), await employeeUser()]
    const day = caseDay()
    await freezeDay({ userId, token }, day)
    const guard = companionStore.assertFrozenTimezones!
    const trx = { query: async (sql: string, values?: unknown[]) => (await live.pool.query(sql, values ?? [])).rows }
    const write = (...writes: Array<{ userId: string, workDate: string, timezone: string }>) => guard(trx, TestHttpError, { orgId: live.orgId, writes })
    const [year, month, date] = day.split('-')
    for (const workDate of [day, `${month}/${date}/${year}`, `${month}-${date}-${year}`, `${day} 08:00:00+08`]) {
      await expect(write({ userId, workDate: shift(day, 1), timezone: 'Asia/Tokyo' }, { userId, workDate, timezone: 'Asia/Tokyo' }), workDate)
        .rejects.toMatchObject({ status: 409, code: FROZEN_CONFLICT })
      await expect(write({ userId, workDate, timezone: 'UTC' }), workDate).resolves.toBeUndefined()
    }
    await expect(write({ userId, workDate: shift(day, 1), timezone: 'Asia/Tokyo' }, { userId: other.userId, workDate: day, timezone: 'Asia/Tokyo' }))
      .resolves.toBeUndefined()
    await expect(guard(trx, TestHttpError, { orgId: randomUUID(), writes: [{ userId, workDate: day, timezone: 'Asia/Tokyo' }] })).resolves.toBeUndefined()
    await expect(write()).resolves.toBeUndefined()
    // The zone read is bound to the organization too: a member of two must not carry a zone from one to the other.
    const read = (orgId: string, ...days: Array<{ userId: string, workDate: string }>) => companionStore.readFrozenTimezones!(trx, { orgId, days })
    const frozen = new Map([[`${userId}:${day}`, 'UTC']])
    expect(await read(live.orgId, { userId, workDate: day })).toEqual(frozen)
    expect(await read(randomUUID(), { userId, workDate: day })).toEqual(new Map())
    // It reads each employee's own days and the days before them, not every employee on every day.
    expect(await read(live.orgId, { userId: other.userId, workDate: '07/08/2026' }, { userId, workDate: shift(day, 1) })).toEqual(frozen)
    expect(await read(live.orgId, { userId: other.userId, workDate: day }, { userId, workDate: shift(day, 2) }, { userId, workDate: shift(day, -1) })).toEqual(new Map())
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

  caseIt('C14 untokened leave approval on a frozen day keeps the frozen zone, also over several days or for an inactive requester', async () => {
    const [oneDay, severalDays, inactive] = [await employeeUser(), await employeeUser(), await employeeUser()]
    const day = caseDay()
    const leaveType = await call('/api/attendance/leave-types', admin.token, {
      orgId: live.orgId, name: 'frozen writer leave ' + randomUUID(), requiresApproval: true, paid: true,
    })
    expect(leaveType.status, leaveType.raw).toBe(201)
    for (const employee of [oneDay, severalDays, inactive]) await freezeDay(employee, day)
    const pending: Array<[{ userId: string }, string]> = []
    for (const employee of [oneDay, severalDays, inactive]) {
      pending.push([employee, await untokenedRequest(employee, day, {
        requestType: 'leave', leaveTypeId: leaveType.json.data.id,
        requestedInAt: at(day, '09:00'), requestedOutAt: at(day, '12:00'),
      })])
    }
    // An old request may cover more than one day; a request with a token may not.
    await live.pool.query('UPDATE attendance_requests SET requested_out_at=$3 WHERE org_id=$1 AND user_id=$2', [live.orgId, severalDays.userId, at(shift(day, 1), '12:00')])
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    const setActive = (active: boolean) => live.pool.query('UPDATE user_orgs SET is_active=$3 WHERE user_id=$1 AND org_id=$2', [inactive.userId, live.orgId, active])
    await setActive(false)
    try {
      for (const [employee, requestId] of pending) {
        const approved = await call(`/api/attendance/requests/${requestId}/approve`, admin.token, { orgId: live.orgId })
        expect(approved.status, approved.raw).toBe(200)
        expect((await recordOn(employee.userId, day)).record?.timezone).toBe('UTC')
      }
    } finally { await setActive(true) }
    await expectHealthy(oneDay, day, 'UTC', 'Asia/Shanghai')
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

  caseIt('C21 an import past the prefetch limits pins a frozen day, and refuses it when it is written with a zone suffix', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    // A row more than 366 days away exceeds the default prefetch span, so each row reads its own frozen
    // day. The import plan would write 'day 00:00:00+08' to that day, so the row finds the day's frozen zone.
    const far = shift(day, -400)
    const before = await fullRows(employee.userId)
    const refused = await importRowDates(employee.userId, [[far, far], [day + ' 00:00:00+08', day], [shift(day, 1), shift(day, 1)]])
    expect([refused.status, refused.json.error], refused.raw).toEqual([422, { code: TEXT_REFUSED, message: textRefusal(2, day + ' 00:00:00+08') }])
    expect(await fullRows(employee.userId)).toEqual(before)
    const committed = await importRowDates(employee.userId, [[far, far], [day, day], [shift(day, 1), shift(day, 1)]])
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
  // A shift with no zone of its own (stored as UTC), 09:00-18:00 unless given, published for the given days.
  async function assignZonelessShift(userId: string, from: string, to: string, times = { start: '09:00', end: '18:00' }) {
    const created = await call('/api/attendance/shifts', admin.token, {
      orgId: live.orgId, name: 'frozen writer zoneless shift ' + randomUUID(), start_time: times.start, end_time: times.end,
      is_overnight: times.end < times.start, late_grace_minutes: 0, early_grace_minutes: 0, rounding_minutes: 0, working_days: [0, 1, 2, 3, 4, 5, 6],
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
    // A 09:00-18:00 shift with no zone of its own (stored as UTC) is published for the day before, the day
    // and the day after. As in C5, the punch freezes the shift day in the policy zone, here Asia/Tokyo; the
    // other two have no frozen zone.
    await assignZonelessShift(employee.userId, shift(day, -1), shift(day, 1))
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
    // its own zone (UTC): 09:00Z-18:00Z, where 16:30Z lies. The commit refuses the row as the day before's
    // and the day does not change. A preview does not check attribution, on any day.
    const before = await dayRow()
    const refused = await importCommitRows(employee.userId, rowsFor(`${day} 01:30`, `${day} 18:00`))
    expect({ status: refused.status, code: codeOf(refused) }, refused.raw).toEqual({ status: 422, code: 'WORK_DATE_ATTRIBUTION_MISMATCH' })
    expect(refused.raw).toContain(`Resolved workDate ${shift(day, -1)} does not match imported workDate ${day}`)
    expect(await dayRow()).toEqual(before)

    // (3) 03:00Z the day before lies in no shift window when the day before is read in its own zone
    // (09:00Z-18:00Z) and the day in its frozen one (00:00Z-09:00Z), so the row is taken as a row without a
    // matching shift and written to the day. Read in the frozen zone, the day before would contain it.
    const unmatched = rowsFor(at(shift(day, -1), '03:00'), at(day, '08:00'))
    const unmatchedPreview = await importPreview(employee.userId, unmatched)
    expect(unmatchedPreview.status, unmatchedPreview.raw).toBe(200)
    const unmatchedCommit = await importCommitRows(employee.userId, unmatched)
    expect(unmatchedCommit.status, unmatchedCommit.raw).toBe(200)
    const unmatchedStored = await dayRow()
    expect(unmatchedStored.map(({ timezone, in: firstIn, out }) => ({ timezone, in: firstIn, out })))
      .toEqual([{ timezone: 'Asia/Tokyo', in: at(shift(day, -1), '03:00'), out: at(day, '08:00') }])
    expect(shown(unmatchedPreview)).toEqual(unmatchedStored.map(({ in: firstIn, out, status }) => ({ in: firstIn, out, status })))

    // (4) The day after is not frozen, so an import on it reads both days in the shift's zone, as before the
    // fix: 03:00Z on the frozen day lies in no window. Read in its frozen zone, the day would contain it.
    const nextDay = await importCommitRows(employee.userId, [{ userId: employee.userId, workDate: shift(day, 1), fields: { firstInAt: at(day, '03:00'), lastOutAt: at(shift(day, 1), '08:00') } }])
    expect(nextDay.status, nextDay.raw).toBe(200)
    expect((await recordOn(employee.userId, shift(day, 1))).companion).toBeUndefined()
    await expectHealthy(employee, day, 'Asia/Tokyo', 'Asia/Shanghai')
  })

  caseIt('C23 inside the prefetch limits an import pins a frozen day, and refuses it when it is written with a zone suffix', async () => {
    const employee = await employeeUser()
    const day = caseDay()
    await freezeDay(employee, day)
    await mustSaveDefault('Asia/Shanghai', at(day, '20:00'))
    // One user and two days: one query reads the frozen zones of the whole import. The import plan would write
    // 'day 00:00:00+08' to that day, so the row finds the day's frozen zone. The other row is two days later: it
    // must not be what reads the frozen day, as its day before.
    const before = await fullRows(employee.userId)
    const refused = await importRowDates(employee.userId, [[day + ' 00:00:00+08', day], [shift(day, 2), shift(day, 2)]])
    expect([refused.status, refused.json.error], refused.raw).toEqual([422, { code: TEXT_REFUSED, message: textRefusal(1, day + ' 00:00:00+08') }])
    expect(await fullRows(employee.userId)).toEqual(before)
    // A day that is not frozen takes the suffix as on main, also when the day before it is frozen.
    const previewed = await importPreview(employee.userId, [{ userId: employee.userId, workDate: shift(day, 1) + ' 00:00:00+08', fields: { firstInAt: at(shift(day, 1), '08:50') } }])
    expect(previewed.status, previewed.raw).toBe(200)
    expect(previewed.json.data.stats).toMatchObject({ rowCount: 1, invalid: 0 })
    expect(previewed.json.data.items[0]).toMatchObject({ workDate: shift(day, 1) + ' 00:00:00+08', warnings: [] })
    const committed = await importRowDates(employee.userId, [[day, day], [shift(day, 1) + ' 00:00:00+08', shift(day, 1)], [shift(day, 2), shift(day, 2)]])
    expect(committed.status, committed.raw).toBe(200)
    const { records, companions } = await rows(employee.userId)
    expect(records.map(row => [row.work_date, row.timezone])).toEqual([[day, 'UTC'], [shift(day, 1), 'Asia/Shanghai'], [shift(day, 2), 'Asia/Shanghai']])
    expect(companions.map(row => [row.work_date, row.timezone])).toEqual([[day, 'UTC']])
    // The row was imported (08:50Z), not refused: a refused row leaves the frozen day's punches (09:00Z).
    expect((await live.pool.query(`SELECT first_in_at FROM attendance_records WHERE org_id=$1 AND user_id=$2 AND work_date=$3::date`,
      [live.orgId, employee.userId, day])).rows.map(row => new Date(row.first_in_at).toISOString())).toEqual([at(day, '08:50')])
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
    expectRefused(await importCommitRows(employee.userId, wallClockRows), d1, d2)
    // (B) 03:00Z on e1 is inside e1's shift in its frozen Asia/Tokyo (00:00Z-09:00Z), and in no window in its
    // shift zone or in e2's frozen UTC.
    const instantRows = [{ userId: employee.userId, workDate: e2, fields: { firstInAt: at(e1, '03:00') } }]
    expectRefused(await importCommitRows(employee.userId, instantRows), e1, e2)
    expect(await fullRows(employee.userId)).toEqual(before)
    for (const date of [d1, d2, e1, e2]) {
      const list = await call(`/api/attendance/records?orgId=${live.orgId}&from=${date}&to=${date}`, employee.token, undefined, 'GET')
      expect(list.status, list.raw).toBe(200)
    }
  })

  caseIt('C27 a result edit and an untokened correction re-resolve a frozen day without stored attribution in the importer\'s frames', async () => {
    const [employee, importer, corrected] = [await employeeUser(), await employeeUser(), await employeeUser()]
    const day = caseDay()
    // A zoneless 09:00-23:00 shift (UTC) for the day before and the day; the punch freezes the day in Asia/Tokyo.
    // 09:30 local (00:30Z) is 30 minutes late: an editable anomaly. The zone is saved before the shift is
    // published, so the save does not change a started shift's context.
    await mustSaveDefault('Asia/Tokyo', at(shift(day, -2), '20:00'))
    for (const user of [employee, importer, corrected]) await assignZonelessShift(user.userId, shift(day, -1), day, { start: '09:00', end: '23:00' })
    // One employee's previous day is frozen too.
    for (const [eventType, time] of [['check_in', '00:30'], ['check_out', '14:00']] as const) {
      const punched = await punch(corrected.token, eventType, at(shift(day, -1), time))
      expect(punched.status, punched.raw).toBe(200)
    }
    for (const [eventType, time] of [['check_in', '00:30'], ['check_out', '14:00']] as const) {
      for (const user of [employee, importer, corrected]) {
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
    // An old correction to the same 00:30Z check-in, each of its two days read in its own frozen zone.
    await live.pool.query("UPDATE attendance_records SET meta = meta - 'workDateAttributionV1' WHERE org_id=$1 AND user_id=$2", [live.orgId, corrected.userId])
    const correction = await untokenedRequest(corrected, day, { requestType: 'time_correction', requestedInAt: at(day, '00:30'), requestedOutAt: at(day, '14:00') })
    const approved = await call(`/api/attendance/requests/${correction}/approve`, admin.token, { orgId: live.orgId })
    expect(approved.status, approved.raw).toBe(200)
    expect((await recordOn(corrected.userId, day)).record).toMatchObject({ timezone: 'Asia/Tokyo', status: 'adjusted' })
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

  async function commitBody(body: Record<string, unknown>) {
    const prepared = await call('/api/attendance/import/prepare', admin.token, { orgId: live.orgId })
    expect(prepared.status, prepared.raw).toBe(200)
    return call('/api/attendance/import/commit', admin.token, {
      orgId: live.orgId, mode: 'override', idempotencyKey: 'frozen-writers-' + randomUUID(),
      commitToken: prepared.json.data.commitToken, ...body,
    })
  }
  // The import right as a role, which a queued import checks again.
  async function grantImportRole() {
    const importRole = 'frozen_writer_importer_' + randomUUID()
    await live.pool.query("INSERT INTO roles (id,name) VALUES ($1,'frozen writer importer')", [importRole])
    await live.pool.query("INSERT INTO role_permissions (role_id,permission_code) VALUES ($1,'attendance:import')", [importRole])
    await live.pool.query('INSERT INTO user_roles (user_id,role_id) VALUES ($1,$2)', [admin.userId, importRole])
    await live.pool.query(`INSERT INTO user_namespace_admissions (user_id,namespace,enabled,source)
      VALUES ($1,'attendance',true,'test_fixture') ON CONFLICT DO NOTHING`, [admin.userId])
  }
  // A queued job with no W4C-3a contract version run through the plugin's handler, as in C29.
  async function nullVersionJob(body: Record<string, unknown>) {
    await grantImportRole()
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
    const thrown = await importJobHandler!({ data: { jobId } }).then(() => null, (error: { code?: string }) => error.code ?? String(error))
    const job = (await live.pool.query(`SELECT status, error, w4_contract_version, batch_id::text AS batch_id,
        payload->'summary'->>'failedRows' AS failed_rows FROM attendance_import_jobs WHERE id=$1 AND org_id=$2`,
    [jobId, live.orgId])).rows[0]
    // A job left open keeps the organization's later asynchronous commits waiting; an operator has to close it.
    await live.pool.query("UPDATE attendance_import_jobs SET status='canceled' WHERE id=$1 AND org_id=$2 AND status='running'", [jobId, live.orgId])
    return { ...job, thrown }
  }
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

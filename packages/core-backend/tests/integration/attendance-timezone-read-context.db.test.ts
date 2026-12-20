import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import { createOnlinePunchDbFixture, punchClock } from '../utils/attendance-online-punch-db'
import { SUBJECT_AUTHORIZATION_VERSIONS_BUMP_SQL } from '../../src/multitable/authz-version-protocol'
if (!process.env.ATTENDANCE_TEST_DATABASE_URL) throw new Error('ATTENDANCE_TIMEZONE_READ_CONTEXT_REAL_DATABASE_REQUIRED')
const require = createRequire(import.meta.url)
const { setBusinessTripInstantForTests } = require('../../../../plugins/plugin-attendance/lib/attendance-business-trip.cjs')
const { parseImportAbsoluteDate } = require('../../../../plugins/plugin-attendance/lib/attendance-import-calendar.cjs')
const live = createOnlinePunchDbFixture({ retainHistoryInIsolatedDatabase: true })
const epoch = new Date(new Date().toISOString().slice(0, 10) + 'T00:00:00.000Z').getTime()
const day = (offset = 0) => new Date(epoch + offset * 86400000).toISOString().slice(0, 10)
const instant = (offset = 0, hour = 0) => new Date(epoch + offset * 86400000 + hour * 3600000).toISOString()
describe('readonly current, target-date calendar and stored export actual HTTP/PG', () => {
  let admin: Awaited<ReturnType<typeof live.user>>
  let employee: Awaited<ReturnType<typeof live.user>>
  let authRoleStatements = 0
  let authzVersionStatements = 0
  let existingAuditStatements = 0
  // D21 (Y5a): assignUserRoles bumps the subject authorization version row as its first protocol
  // statement (zzzz20261106110500) — the companion of the exempted role materialization, not a
  // business write. Exempted by its exact statement text, like the materialization itself.
  const authzVersionBump = SUBJECT_AUTHORIZATION_VERSIONS_BUMP_SQL.trim().replace(/\s+/g, ' ')
  async function readWithoutBusinessDml<T>(work: () => Promise<T>): Promise<T> {
    const clientPrototype = require('pg').Client.prototype as { query: (...args: unknown[]) => unknown }
    const original = clientPrototype.query
    const writes: string[] = []
    clientPrototype.query = function (this: unknown, ...args: unknown[]) {
      const arg = args[0] as string | { text?: string; values?: unknown[] }
      const sql = typeof arg === 'string' ? arg : arg?.text || ''
      const verb = sql.trimStart().split(/\s+/, 1)[0].toUpperCase()
      if (['INSERT', 'UPDATE', 'DELETE', 'MERGE', 'TRUNCATE', 'CREATE', 'ALTER', 'DROP'].includes(verb)) {
        // Existing RBAC role materialization attempts are outside attendance
        // read semantics. Exempt only the exact assignUserRoles statement;
        // pg-pool defers the client call and does not retain the caller's stack.
        const normalized = sql.trim().replace(/\s+/g, ' ')
        const values = typeof arg === 'string' ? args[1] : arg?.values
        const roleMaterialization = normalized === 'INSERT INTO user_roles (user_id, role_id, assignment_source) SELECT unnest($1::text[]), $2, $3::text ON CONFLICT DO NOTHING RETURNING user_id'
          && Array.isArray(values) && values[1] === 'attendance_employee' && values[2] === null
        const existingAttendanceAudit = normalized === 'INSERT INTO operation_audit_logs ( actor_id, actor_type, action, resource_type, resource_id, request_id, ip, user_agent, route, status_code, latency_ms, meta, occurred_at, created_at ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::jsonb, now(), now())'
        if (roleMaterialization) authRoleStatements += 1
        else if (normalized === authzVersionBump) authzVersionStatements += 1
        else if (existingAttendanceAudit) existingAuditStatements += 1
        else writes.push(verb + ':' + (sql.match(/(?:INTO|UPDATE|FROM|TABLE)\s+([a-zA-Z_][a-zA-Z_0-9]*)/i)?.[1] ?? 'unknown'))
      }
      return Reflect.apply(original, this, args)
    }
    let result: T
    try { result = await work() } finally { clientPrototype.query = original }
    expect(writes).toEqual([])
    return result
  }
  const get = (route: string, token = employee.token) => readWithoutBusinessDml(() => live.request(route, token, undefined, 'GET'))
  const calendar = (from: string, to = from, userId = employee.userId) =>
    '/api/attendance/effective-calendar?userId=' + userId + '&from=' + from + '&to=' + to
  async function assertCalendarTargetParity(response: Awaited<ReturnType<typeof get>>, token: string) {
    for (const item of response.body.data.items) {
      const single = await get('/api/attendance/timezone-context/me?workDate=' + item.date, token)
      expect(single.status, single.body.error?.code).toBe(200)
      const target = single.body.data
      expect(item.attendanceTimeContext).toEqual({
        targetWorkDate: target.workDate, effectiveTimezone: target.timezone,
        timezoneSource: target.provenance?.source ?? 'legacy_record',
        mode: target.provenance?.mode ?? null, policyVersion: target.provenance?.policyVersion ?? null,
        contextFingerprint: target.contextFingerprint, frozen: target.frozen,
      })
      expect(item.effective.isWorkingDay).toBe(target.isWorkingDay)
    }
  }
  async function state() {
    return (await live.pool.query(`SELECT
      (SELECT count(*)::int FROM attendance_events WHERE org_id=$1) AS events,
      (SELECT count(*)::int FROM attendance_records WHERE org_id=$1) AS records,
      (SELECT count(*)::int FROM attendance_requests WHERE org_id=$1) AS requests,
      (SELECT count(*)::int FROM attendance_timezone_policies WHERE org_id=$1) AS policies,
      (SELECT count(*)::int FROM attendance_timezone_policy_audit WHERE org_id=$1) AS audit,
      (SELECT count(*)::int FROM attendance_timezone_context_companions WHERE org_id=$1) AS companions`, [live.orgId])).rows
  }
  // The frozen-zone guard trigger refuses a re-zone of a frozen record, so a case that needs
  // that damage manufactures it with triggers off, in its own transaction on its own client.
  async function tamperRecordZone(recordId: string, timezone: string) {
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
    punchClock.setOnlinePunchInstantForTests(instant(0, 0.5))
    admin = await live.start(); employee = await live.user(false)
  }, 180000)
  beforeEach(() => punchClock.setOnlinePunchInstantForTests(instant(0, 0.5)))
  afterAll(async () => { console.info('readonly-existing-infrastructure-statements', { authRoleStatements, authzVersionStatements, existingAuditStatements }); setBusinessTripInstantForTests(null); await live.stop() }, 60000)

  describe('record correction history on the employee report and calendar', () => {
    // Use the last Wednesday so the fixture stays inside the result edit window on a known workday.
    const now = new Date()
    const day = new Date(now.getTime() - ((now.getUTCDay() + 4) % 7 || 7) * 86_400_000).toISOString().slice(0, 10)
    const at = (time: string) => `${day}T${time}:00.000Z`

    async function readDay(token: string, view = 'records') {
      const response = await live.request(`/api/attendance/${view}?orgId=${live.orgId}&from=${day}&to=${day}`, token, undefined, 'GET')
      expect(response.status, response.body.error?.code).toBe(200)
      expect(response.body.data.items).toHaveLength(1)
      return response.body.data.items[0]
    }

    async function correctionEmployee() {
      const employee = await live.user(false)
      await live.pool.query("UPDATE users SET activation_status='activated' WHERE id=$1", [employee.userId])
      await live.pool.query("INSERT INTO user_permissions(user_id,permission_code) VALUES($1,'attendance:write')", [employee.userId])
      return employee
    }

    it('retains the approved times after an ineffective repeat punch and a later effective punch', async () => {
      const employee = await correctionEmployee()
      await live.pool.query("UPDATE users SET activation_status='activated' WHERE id=$1", [admin.userId])
      async function punch(eventType: 'check_in' | 'check_out', time: string) {
        punchClock.setOnlinePunchInstantForTests(at(time))
        const response = await live.request('/api/attendance/punch', employee.token, { orgId: live.orgId, eventType, operationId: randomUUID() })
        expect(response.status, response.body.error?.code).toBe(200)
      }
      await punch('check_in', '09:00')
      await punch('check_out', '17:15')
      const request = await live.request('/api/attendance/requests', employee.token, {
        orgId: live.orgId, workDate: day, requestType: 'time_correction', requestedOutAt: at('16:00'),
        reason: 'synthetic report correction', operationId: randomUUID(),
      })
      expect(request.status, request.body.error?.code).toBe(201)
      const requestId = request.body.data.request.id
      const approved = await live.request(`/api/attendance/requests/${requestId}/approve`, admin.token, { orgId: live.orgId })
      expect(approved.status, approved.body.error?.code).toBe(200)
      const baseline = await readDay(employee.token)
      expect(baseline).toMatchObject({ status: 'adjusted', last_out_at: at('16:00'), work_minutes: 420, latestManualResultEditId: null })
      expect(baseline.approvedPunchCorrections).toEqual([{
        requestId, requestType: 'time_correction', requestedInAt: null, requestedOutAt: expect.any(String),
      }])
      expect(new Date(baseline.approvedPunchCorrections[0].requestedOutAt).toISOString()).toBe(at('16:00'))

      await punch('check_in', '17:30')
      expect(await readDay(employee.token)).toMatchObject({
        first_in_at: baseline.first_in_at, last_out_at: baseline.last_out_at, work_minutes: baseline.work_minutes,
        early_leave_minutes: baseline.early_leave_minutes, status: 'early_leave', approvedPunchCorrections: baseline.approvedPunchCorrections,
      })
      await punch('check_out', '17:45')
      const changed = await readDay(employee.token, 'calendar')
      expect(changed).toMatchObject({ last_out_at: at('17:45'), work_minutes: 525, approvedPunchCorrections: baseline.approvedPunchCorrections })
      expect(changed.early_leave_minutes).toBeLessThan(baseline.early_leave_minutes)
      const events = await live.pool.query(
        'SELECT event_type FROM attendance_events WHERE org_id=$1 AND user_id=$2 AND work_date=$3',
        [live.orgId, employee.userId, day],
      )
      expect(events.rows.map(row => row.event_type).sort()).toEqual(['adjustment', 'check_in', 'check_in', 'check_out', 'check_out'])

      const manual = await live.request('/api/attendance/anomaly-result-edits', admin.token, {
        orgId: live.orgId, recordId: changed.id, targetStatus: 'normal',
        reason: 'synthetic manual review', idempotencyKey: randomUUID(),
      })
      expect(manual.status, manual.body.error?.code).toBe(200)
      expect(await readDay(employee.token)).toMatchObject({
        status: 'normal', approvedPunchCorrections: baseline.approvedPunchCorrections, latestManualResultEditId: manual.body.data.edit.id,
        meta: { manual_result_edit: { auditId: manual.body.data.edit.id, targetStatus: 'normal' } },
      })
      // A superseded override or a pre-marker edit has only its immutable audit row.
      await live.pool.query("UPDATE attendance_records SET meta=meta-'manual_result_edit' WHERE org_id=$1 AND id=$2", [live.orgId, changed.id])
      expect((await readDay(employee.token)).latestManualResultEditId).toBe(manual.body.data.edit.id)
    })

    it('reads historical approved missed punches only for this organization, employee and workday', async () => {
      const employee = await correctionEmployee()
      punchClock.setOnlinePunchInstantForTests(at('09:00'))
      const posted = await live.request('/api/attendance/punch', employee.token, { orgId: live.orgId, eventType: 'check_in', operationId: randomUUID() })
      expect(posted.status, posted.body.error?.code).toBe(200)
      expect((await readDay(employee.token)).approvedPunchCorrections).toEqual([])
      const checkIn = randomUUID()
      const checkOut = randomUUID()
      await live.pool.query(`
        INSERT INTO attendance_requests(id, org_id, user_id, work_date, request_type, status, requested_in_at, requested_out_at, resolved_at)
        VALUES ($4, $1, $2, $3::date, 'missed_check_in', 'approved', $6, NULL, $6),
               ($5, $1, $2, $3::date, 'missed_check_out', 'approved', NULL, $7, $7),
               (gen_random_uuid(), $1, $2, $3::date, 'time_correction', 'pending', NULL, $7, NULL),
               (gen_random_uuid(), $1, $2, $3::date, 'time_correction', 'rejected', NULL, $7, NULL),
               (gen_random_uuid(), $1, $2, $3::date, 'leave', 'approved', NULL, NULL, $6),
               (gen_random_uuid(), $1, $8, $3::date, 'time_correction', 'approved', NULL, $7, $7),
               (gen_random_uuid(), $9, $2, $3::date, 'time_correction', 'approved', NULL, $7, $7),
               (gen_random_uuid(), $1, $2, $3::date - 1, 'time_correction', 'approved', NULL, $7, $7)
      `, [live.orgId, employee.userId, day, checkIn, checkOut, at('09:00'), at('17:00'), admin.userId, randomUUID()])
      expect((await readDay(employee.token)).approvedPunchCorrections).toEqual([
        { requestId: checkIn, requestType: 'missed_check_in', requestedInAt: expect.any(String), requestedOutAt: null },
        { requestId: checkOut, requestType: 'missed_check_out', requestedInAt: null, requestedOutAt: expect.any(String) },
      ])
      const other = await live.user(false)
      const forbidden = await live.request(`/api/attendance/records?orgId=${live.orgId}&userId=${employee.userId}&from=${day}&to=${day}`, other.token, undefined, 'GET')
      expect(forbidden.status).toBe(403)
      expect(forbidden.body.error.code).toBe('FORBIDDEN')
    })
  })

  it('missing organization default produces explicit 422 on all three reads with policy OFF; saving the default restores them', async () => {
    expect((await live.pool.query('SELECT enabled FROM attendance_timezone_policies WHERE org_id=$1', [live.orgId])).rows).toEqual([])
    await live.pool.query('DELETE FROM attendance_rules WHERE org_id=$1 AND is_default=true', [live.orgId])
    const routes = ['/api/attendance/rules/me', '/api/attendance/timezone-context/me?workDate=' + day(), calendar(day())]
    const before = await state()
    for (const route of routes) {
      const result = await get(route)
      expect(result.status).toBe(422)
      expect(result.body.error.code).toBe('ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED')
    }
    expect(await state()).toEqual(before)
    // Use the administrator's actual write route; no fallback/default inserted by a GET.
    const saved = await live.request('/api/attendance/rules/default', admin.token, {
      orgId: live.orgId, timezone: 'UTC', workStartTime: '09:00', workEndTime: '18:00', workingDays: [0,1,2,3,4,5,6],
    }, 'PUT')
    expect(saved.status, saved.body.error?.code).toBe(200)
    for (const route of routes) {
      const result = await get(route)
      expect(result.status, result.body.error?.code).toBe(200)
    }
    expect(await state()).toEqual(before)
  })
  it('separates server current instant from the unchanged asOf scheduling date, OFF', async () => {
    const before = await state()
    const response = await get('/api/attendance/rules/me?asOf=' + day(2))
    expect(response.status, response.body.error?.code).toBe(200)
    const rule = (await live.pool.query('SELECT id,timezone_version FROM attendance_rules WHERE org_id=$1 AND is_default=true', [live.orgId])).rows[0]
    expect(response.body.data.resolvedForDate).toBe(day(2))
    expect(response.body.data.resolvedAt).toBe(response.body.data.attendanceTimeContext.resolvedForInstant)
    expect(response.body.data.runtimeRule.source).toBe('rule')
    expect(response.body.data.attendanceTimeContext).toEqual({
      resolvedForInstant: instant(0, 0.5), effectiveTimezone: 'UTC', timezoneSource: 'system_default',
      mode: 'default_only', policyVersion: 0, referenceId: rule.id, version: rule.timezone_version,
      currentLocalDate: day(), nextEffectiveBoundary: null,
    })
    expect(await state()).toEqual(before)
  })
  it('reads enabled employee UTC intervals with exact end and next-boundary semantics', async () => {
    await live.pool.query('INSERT INTO attendance_timezone_policies(org_id,enabled,updated_by) VALUES($1,true,$2)', [live.orgId, admin.userId])
    await live.pool.query(`INSERT INTO attendance_employee_timezone_overrides
      (org_id,user_id,timezone,effective_from,effective_to,created_by,updated_by)
      VALUES($1,$2,'Asia/Singapore',$3,$4,$5,$5)`, [live.orgId, employee.userId, instant(-3), instant(3), admin.userId])
    const before = await state()
    const response = await get('/api/attendance/rules/me?asOf=' + day(1))
    expect(response.status, response.body.error?.code).toBe(200)
    expect(response.body.data.attendanceTimeContext).toMatchObject({
      effectiveTimezone: 'Asia/Singapore', timezoneSource: 'employee_override', mode: 'multi_timezone',
      policyVersion: 1, currentLocalDate: day(), nextEffectiveBoundary: instant(3),
    })
    expect(response.body.data.runtimeRule.timezone).toBe('Asia/Singapore')
    punchClock.setOnlinePunchInstantForTests(instant(3))
    const ended = await get('/api/attendance/rules/me?asOf=' + day(4))
    expect(ended.status, ended.body.error?.code).toBe(200)
    expect(ended.body.data.attendanceTimeContext).toMatchObject({ effectiveTimezone: 'UTC', timezoneSource: 'system_default' })
    expect(await state()).toEqual(before)
  })
  it('calendar preserves a single zone and provides each authoritative date fingerprint', async () => {
    const before = await state()
    const response = await get(calendar(day(), day(1)))
    expect(response.status, response.body.error?.code).toBe(200)
    expect(response.body.data.timezone).toBe('Asia/Singapore')
    expect(response.body.data.timezoneMode).toBe('single')
    expect(response.body.data.items.map((item: { date: string, attendanceTimeContext: unknown }) => ({
      date: item.date, context: item.attendanceTimeContext,
    }))).toEqual([0, 1].map(offset => ({ date: day(offset), context: {
      targetWorkDate: day(offset), effectiveTimezone: 'Asia/Singapore', timezoneSource: 'employee_override',
      mode: 'multi_timezone', policyVersion: 1, contextFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/), frozen: false,
    } })))
    await assertCalendarTargetParity(response, employee.token)
    expect(await state()).toEqual(before)
  })
  it('pending trip is inert; final approval changes only its own calendar days/current instant', async () => {
    const subject = await live.user()
    const flow = await live.request('/api/attendance/approval-flows', admin.token, { orgId: live.orgId, name: 'read context synthetic trip',
      requestType: 'business_trip', steps: [{ approverUserIds: [admin.userId] }] })
    expect(flow.status).toBe(201)
    setBusinessTripInstantForTests(instant())
    const created = await live.request('/api/attendance/business-trip-requests', subject.token, {
      destinationTimezone: 'Asia/Tokyo', startAt: instant(5), endAt: instant(6, 18), approvalFlowId: flow.body.data.id,
    })
    expect(created.status, created.body.error?.code).toBe(201)
    punchClock.setOnlinePunchInstantForTests(instant(5, 0.5))
    const pending = await get('/api/attendance/rules/me?asOf=' + day(5), subject.token)
    expect(pending.status, pending.body.error?.code).toBe(200)
    expect(pending.body.data.attendanceTimeContext.timezoneSource).toBe('system_default')
    punchClock.setOnlinePunchInstantForTests(instant())
    const approved = await live.request('/api/attendance/requests/' + created.body.data.request.id + '/approve', admin.token, {})
    expect(approved.status, approved.body.error?.code).toBe(200)
    const before = await state()
    punchClock.setOnlinePunchInstantForTests(instant(5, 0.5))
    const current = await get('/api/attendance/rules/me?asOf=' + day(4), subject.token)
    expect(current.status, current.body.error?.code).toBe(200)
    expect(current.body.data.resolvedForDate).toBe(day(4))
    expect(current.body.data.runtimeRule.timezone).toBe('UTC')
    expect(current.body.data.attendanceTimeContext).toMatchObject({
      effectiveTimezone: 'Asia/Tokyo', timezoneSource: 'trip', nextEffectiveBoundary: instant(6, 18),
    })
    const response = await get(calendar(day(4), day(7), subject.userId), subject.token)
    expect(response.status, response.body.error?.code).toBe(200)
    expect({ timezone: response.body.data.timezone, mode: response.body.data.timezoneMode }).toEqual({ timezone: null, mode: 'per_day' })
    expect(response.body.data.items.map((item: { attendanceTimeContext: { effectiveTimezone: string } }) => item.attendanceTimeContext.effectiveTimezone))
      .toEqual(['UTC', 'Asia/Tokyo', 'Asia/Tokyo', 'UTC'])
    await assertCalendarTargetParity(response, subject.token)
    expect(await state()).toEqual(before)
  })
  it('stored legacy history and JSON export retain their source zone after current policy changes', async () => {
    const subject = await live.user()
    const id = randomUUID()
    await live.pool.query(`INSERT INTO attendance_records(id,org_id,user_id,work_date,timezone,first_in_at,last_out_at,status,is_workday,work_minutes)
      VALUES($1,$2,$3,$4,'America/New_York',$5,$6,'normal',true,480)`,
    [id, live.orgId, subject.userId, day(-2), instant(-2, 14), instant(-2, 22)])
    const before = await state()
    const record = await get('/api/attendance/records?from=' + day(-2) + '&to=' + day(-2), subject.token)
    expect(record.status, record.body.error?.code).toBe(200)
    expect(record.body.data.items[0].attendanceTimeContext).toEqual({
      effectiveTimezone: 'America/New_York', timezoneSource: 'legacy_record', mode: null, policyVersion: null,
      contextFingerprint: null, frozen: true, targetWorkDate: day(-2),
    })
    expect(record.body.data.items[0].workday_context).toMatchObject({
      timezone: 'America/New_York', resolvedIsWorkday: null, matchesStored: null, workingDays: null,
    })
    const historyCalendar = await get(calendar(day(-2), day(-2), subject.userId), subject.token)
    expect(historyCalendar.status, historyCalendar.body.error?.code).toBe(200)
    expect(historyCalendar.body.data.items[0].attendanceTimeContext).toEqual(record.body.data.items[0].attendanceTimeContext)
    expect(historyCalendar.body.data.items[0].effective).toEqual({ isWorkingDay: true, source: 'stored_record' })
    // Observe the owned fixture's actual URL only; every request still reaches
    // the real HTTP server. No response interception or synthetic HTTP data.
    const originalFetch = globalThis.fetch
    let exportUrl = ''
    globalThis.fetch = async (input, init) => {
      if (typeof input === 'string' && input.includes('/api/attendance/export?')) exportUrl = input
      return originalFetch(input, init)
    }
    let exported: Awaited<ReturnType<typeof get>>
    try { exported = await get('/api/attendance/export?format=json&from=' + day(-2) + '&to=' + day(-2), subject.token) }
    finally { globalThis.fetch = originalFetch }
    expect(exported.status, exported.body.error?.code).toBe(200)
    const csv = await readWithoutBusinessDml(() => originalFetch(exportUrl.replace('format=json', 'format=csv&header=code'), {
      headers: { Authorization: 'Bearer ' + subject.token },
    }))
    expect(csv.status).toBe(200)
    const raw = await csv.text()
    const lines = raw.replace(/^\uFEFF/, '').trim().split(/\r?\n/)
    const headers = lines[0].split(',')
    const values = lines[1].split(',')
    const identity = Object.fromEntries(headers.map((key, index) => [key, values[index]]))
    const offsetOf = (iso: string) => new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/New_York', timeZoneName: 'longOffset',
    }).formatToParts(new Date(iso)).find(part => part.type === 'timeZoneName')!.value.slice(3)
    const inOffset = offsetOf(instant(-2, 14))
    const outOffset = offsetOf(instant(-2, 22))
    const zoneLabel = inOffset === outOffset ? `${inOffset} · 纽约` : `${inOffset}→${outOffset} · 纽约`
    expect(parseImportAbsoluteDate(identity.punch_in_1)?.toISOString().slice(0, 19)).toBe(instant(-2, 14).slice(0, 19))
    expect(identity.punch_in_1.endsWith(inOffset)).toBe(true)
    expect(identity.punch_out_1.endsWith(outOffset)).toBe(true)
    expect(identity).toMatchObject({
      work_date: day(-2),
      attendance_timezone: zoneLabel,
      attendance_timezone_source: '历史记录（来源版本未知）',
    })
    const item = exported.body.data.items[0]
    expect(item).toMatchObject({
      attendance_timezone: zoneLabel,
      attendance_timezone_source: '历史记录（来源版本未知）',
      work_date: day(-2),
      punch_in_1: identity.punch_in_1,
    })
    for (const key of ['first_in_at', 'last_out_at', 'timezone', 'timezone_source']) {
      expect(item).not.toHaveProperty(key)
    }
    const reportKeys = exported.body.data.reportFields.map((field: { exportKey?: string, code: string }) => field.exportKey || field.code)
    for (const key of ['work_date', 'punch_in_1', 'punch_out_1', 'attendance_timezone', 'attendance_timezone_source']) {
      expect(reportKeys).toContain(key)
    }
    for (const key of ['first_in_at', 'last_out_at', 'timezone', 'timezone_source']) {
      expect(reportKeys).not.toContain(key)
    }
    expect(await state()).toEqual(before)
  })
  it('rejects a foreign calendar subject even for an administrator, zero DML', async () => {
    const foreign = await live.user()
    await live.pool.query('UPDATE user_orgs SET org_id=$1 WHERE user_id=$2 AND org_id=$3', [randomUUID(), foreign.userId, live.orgId])
    const before = await state()
    const response = await get(calendar(day(), day(), foreign.userId), admin.token)
    expect(response).toMatchObject({ status: 403, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_MEMBER_REQUIRED' } } })
    expect(await state()).toEqual(before)
  })
  it('uses governance DATE boundaries and refuses two valid current-date contexts', async () => {
    const subject = await live.user()
    const groupId = randomUUID()
    await live.pool.query('INSERT INTO attendance_groups(id,org_id,name,timezone) VALUES($1::uuid,$2,$1::text,\'Asia/Tokyo\')', [groupId, live.orgId])
    await live.pool.query(`INSERT INTO attendance_calculation_group_memberships
      (org_id,user_id,group_id,effective_from,assigned_by,assigned_reason,assigned_correlation_id)
      VALUES($1,$2,$3,$4,$5,'synthetic read test',$6)`,
    [live.orgId, subject.userId, groupId, day(1), admin.userId, randomUUID()])
    const before = await state()
    const initial = await get('/api/attendance/rules/me', subject.token)
    expect(initial.status, initial.body.error?.code).toBe(200)
    expect(initial.body.data.attendanceTimeContext.nextEffectiveBoundary).toBe(instant(0, 15))
    const ranged = await get(calendar(day(), day(2), subject.userId), subject.token)
    expect(ranged.status, ranged.body.error?.code).toBe(200)
    expect(ranged.body.data.items.map((item: { attendanceTimeContext: { effectiveTimezone: string } }) =>
      item.attendanceTimeContext.effectiveTimezone)).toEqual(['UTC', 'Asia/Tokyo', 'Asia/Tokyo'])
    await assertCalendarTargetParity(ranged, subject.token)
    punchClock.setOnlinePunchInstantForTests(instant(0, 23.5))
    const ambiguous = await get('/api/attendance/rules/me', subject.token)
    expect(ambiguous.status).toBe(409)
    expect(ambiguous.body.error.code).toBe('ATTENDANCE_TIMEZONE_CURRENT_CONTEXT_CONFLICT')
    expect(await state()).toEqual(before)
  })
  it('new frozen history retains stored provenance after a later employee override', async () => {
    const subject = await live.user()
    punchClock.setOnlinePunchInstantForTests(instant(-1, 9))
    const punched = await live.request('/api/attendance/punch', subject.token, { orgId: live.orgId, operationId: randomUUID(), eventType: 'check_in' })
    expect(punched.status, punched.body.error?.code).toBe(200)
    await live.pool.query(`INSERT INTO attendance_employee_timezone_overrides
      (org_id,user_id,timezone,effective_from,effective_to,created_by,updated_by)
      VALUES($1,$2,'Asia/Tokyo',$3,NULL,$4,$4)`, [live.orgId, subject.userId, instant(), admin.userId])
    const before = await state()
    const records = await get('/api/attendance/records?from=' + day(-1) + '&to=' + day(-1), subject.token)
    expect(records.status, records.body.error?.code).toBe(200)
    expect(records.body.data.items[0].attendanceTimeContext).toMatchObject({
      effectiveTimezone: 'UTC', timezoneSource: 'system_default', mode: 'multi_timezone',
      policyVersion: 1, frozen: true, contextFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/),
    })
    const exportPath = '/api/attendance/export?from=' + day(-1) + '&to=' + day(-1)
    const exported = await get(exportPath + '&format=json', subject.token)
    expect(exported.status, exported.raw).toBe(200)
    expect(exported.body.data.items[0]).toMatchObject({
      work_date: day(-1), attendance_timezone: '+00:00', attendance_timezone_source: '系统默认',
    })
    const csv = await fetch(live.getBaseUrl() + exportPath + '&format=csv&header=code', {
      headers: { Authorization: 'Bearer ' + subject.token },
    })
    expect(csv.status).toBe(200)
    expect(await csv.text()).toContain('系统默认')

    // A genuine record/companion timezone mismatch still fails closed in both
    // formats. Only this fixture's record changes; the frozen snapshot never does.
    const recordId = records.body.data.items[0].id
    await tamperRecordZone(recordId, 'Asia/Tokyo')
    try {
      for (const format of ['csv', 'json']) {
        const invalid = await get(exportPath + '&format=' + format, subject.token)
        expect(invalid.status, invalid.raw).toBe(409)
        expect(invalid.body.error.code).toBe('ATTENDANCE_TIMEZONE_STORED_CONTEXT_INVALID')
      }
    } finally {
      await live.pool.query("UPDATE attendance_records SET timezone='UTC' WHERE id=$1 AND org_id=$2", [recordId, live.orgId])
    }
    const rules = await get('/api/attendance/rules/me?asOf=' + day(-1), subject.token)
    expect(rules.status, rules.body.error?.code).toBe(200)
    expect(rules.body.data.runtimeRule).toMatchObject({ source: 'rule', timezone: 'UTC' })
    expect(rules.body.data.resolvedAt).toBe(rules.body.data.attendanceTimeContext.resolvedForInstant)
    expect(await state()).toEqual(before)
  })
  it('the database refuses an UPDATE or an upsert update arm that re-zones a frozen record', async () => {
    const subject = await live.user()
    const frozenDay = day(-40), plainDay = day(-41)
    punchClock.setOnlinePunchInstantForTests(instant(-40, 9))
    const punched = await live.request('/api/attendance/punch', subject.token, { orgId: live.orgId, operationId: randomUUID(), eventType: 'check_in' })
    expect(punched.status, punched.body.error?.code).toBe(200)
    const frozen = (await live.pool.query(`SELECT r.id, r.timezone AS record_zone, c.timezone AS frozen_zone
      FROM attendance_records r JOIN attendance_timezone_context_companions c ON c.record_id=r.id AND c.org_id=r.org_id
      WHERE r.org_id=$1 AND r.user_id=$2 AND r.work_date=$3::date`, [live.orgId, subject.userId, frozenDay])).rows
    expect(frozen).toHaveLength(1)
    const { id: recordId, frozen_zone: frozenZone } = frozen[0]
    expect(frozen[0].record_zone).toBe(frozenZone)
    const otherZone = frozenZone === 'Asia/Tokyo' ? 'UTC' : 'Asia/Tokyo'
    // A record of the same subject without a companion: its zone is not frozen.
    const plainId = randomUUID()
    await live.pool.query(`INSERT INTO attendance_records (id,org_id,user_id,work_date,timezone,status,is_workday)
      VALUES ($1,$2,$3,$4::date,$5,'normal',true)`, [plainId, live.orgId, subject.userId, plainDay, frozenZone])
    const zoneOf = async (id: string) => (await live.pool.query('SELECT timezone FROM attendance_records WHERE id=$1', [id])).rows[0].timezone
    const refusal = { code: '23514', constraint: 'attendance_records_frozen_timezone_guard', table: 'attendance_records', schema: 'public' }

    try {
      await expect(live.pool.query('UPDATE attendance_records SET timezone=$1 WHERE id=$2', [otherZone, recordId])).rejects.toMatchObject(refusal)
      await expect(live.pool.query(`INSERT INTO attendance_records (user_id,org_id,work_date,timezone,status,is_workday)
        VALUES ($1,$2,$3::date,$4,'normal',true)
        ON CONFLICT (user_id, work_date, org_id) DO UPDATE SET timezone = EXCLUDED.timezone`,
      [subject.userId, live.orgId, frozenDay, otherZone])).rejects.toMatchObject(refusal)
      expect(await zoneOf(recordId)).toBe(frozenZone)
      // A repair back to the companion zone passes: the trigger fires (the zone changes) and accepts it.
      await tamperRecordZone(recordId, otherZone)
      expect(await zoneOf(recordId)).toBe(otherZone)
      // The trigger fires only when the zone changes: another column of this diverged record still writes.
      await expect(live.pool.query('UPDATE attendance_records SET work_minutes=work_minutes WHERE id=$1', [recordId])).resolves.toMatchObject({ rowCount: 1 })
      expect(await zoneOf(recordId)).toBe(otherZone)
      await expect(live.pool.query('UPDATE attendance_records SET timezone=$1 WHERE id=$2', [frozenZone, recordId])).resolves.toMatchObject({ rowCount: 1 })
      // Writing the same zone and writing other columns pass.
      await expect(live.pool.query('UPDATE attendance_records SET timezone=$1, updated_at=now() WHERE id=$2', [frozenZone, recordId])).resolves.toMatchObject({ rowCount: 1 })
      await expect(live.pool.query('UPDATE attendance_records SET work_minutes=work_minutes WHERE id=$1', [recordId])).resolves.toMatchObject({ rowCount: 1 })
      // A record without a companion can still be re-zoned.
      await expect(live.pool.query('UPDATE attendance_records SET timezone=$1 WHERE id=$2', [otherZone, plainId])).resolves.toMatchObject({ rowCount: 1 })
      expect(await zoneOf(recordId)).toBe(frozenZone)
      expect(await zoneOf(plainId)).toBe(otherZone)
    } finally {
      // Without the guard the first statement re-zones the frozen day; put both days back so
      // later org-wide calendar cases do not inherit a zone this case wrote.
      if (await zoneOf(recordId) !== frozenZone) await tamperRecordZone(recordId, frozenZone)
      await live.pool.query('UPDATE attendance_records SET timezone=$1 WHERE id=$2', [frozenZone, plainId])
    }
    // Checked last, so a missing trigger shows as the refusals above failing first. tgtype 19 is
    // ROW (1) | BEFORE (2) | UPDATE (16); an empty tgattr means no UPDATE OF column list.
    const trigger = (await live.pool.query(`SELECT t.tgenabled, t.tgtype, t.tgattr::text AS tgattr FROM pg_trigger t
      WHERE t.tgrelid='public.attendance_records'::regclass AND t.tgname='trg_attendance_records_zz_frozen_timezone_guard'`)).rows
    expect(trigger).toEqual([{ tgenabled: 'O', tgtype: 19, tgattr: '' }])
  })
  it('an actual optional-source SQL failure is a values-free 503, never an OFF fallback', async () => {
    const before = await state()
    await live.pool.query('ALTER TABLE attendance_employee_timezone_overrides RENAME TO attendance_read_test_unavailable_overrides')
    try {
      const response = await get('/api/attendance/rules/me')
      expect(response.status).toBe(503)
      expect(response.body).toEqual({ ok: false, error: {
        code: 'ATTENDANCE_TIMEZONE_STORE_UNAVAILABLE', message: 'ATTENDANCE_TIMEZONE_STORE_UNAVAILABLE',
      } })
    } finally {
      await live.pool.query('ALTER TABLE attendance_read_test_unavailable_overrides RENAME TO attendance_employee_timezone_overrides')
    }
    expect(await state()).toEqual(before)
  })
  it('refuses a revoked self actor despite an issued token', async () => {
    const subject = await live.user(false)
    expect((await get('/api/attendance/rules/me', subject.token)).status).toBe(200)
    await live.pool.query('UPDATE user_orgs SET is_active=false WHERE user_id=$1 AND org_id=$2', [subject.userId, live.orgId])
    const before = await state()
    const response = await get('/api/attendance/rules/me', subject.token)
    expect(response.status).toBe(403)
    expect(await state()).toEqual(before)
  })
  it('measures real fresh-calendar SQL for one, seven and thirty-one target dates', async () => {
    const subject = await live.user()
    const clientPrototype = require('pg').Client.prototype as { query: (...args: unknown[]) => unknown }
    const original = clientPrototype.query
    const measurements = []
    for (const days of [1, 7, 31]) {
      const counts: Record<string, number> = { queries: 0 }
      clientPrototype.query = function (this: unknown, ...args: unknown[]) {
        const arg = args[0] as string | { text?: string }
        const sql = typeof arg === 'string' ? arg : arg?.text || ''
        counts.queries += 1
        for (const table of ['attendance_timezone_policies', 'attendance_rules',
          'attendance_employee_timezone_overrides', 'attendance_business_trip_arrangements',
          'attendance_calculation_group_memberships', 'attendance_shift_assignments']) {
          if (sql.includes(table)) counts[table] = (counts[table] || 0) + 1
        }
        return Reflect.apply(original, this, args)
      }
      try {
        const response = await get(calendar(day(40), day(39 + days), subject.userId), subject.token)
        expect(response.status, response.body.error?.code).toBe(200)
        expect(response.body.data.items).toHaveLength(days)
        expect(response.body.data.items.every((item: { attendanceTimeContext?: { contextFingerprint?: string } }) =>
          typeof item.attendanceTimeContext?.contextFingerprint === 'string')).toBe(true)
      } finally { clientPrototype.query = original }
      expect(counts.queries).toBeGreaterThan(0)
      measurements.push({ days, counts })
    }
    // This fixture has the same fixed sources on every requested date. Extending
    // the range must not repeat their SQL once per date.
    for (const { counts } of measurements) {
      for (const table of ['attendance_timezone_policies', 'attendance_employee_timezone_overrides',
        'attendance_business_trip_arrangements', 'attendance_calculation_group_memberships']) {
        expect(counts[table], table).toBe(1)
      }
      expect(counts.attendance_shift_assignments).toBeLessThanOrEqual(2)
      expect(counts.queries).toBeLessThanOrEqual(measurements[0].counts.queries + 5)
    }
    console.info('READ_CONTEXT_SQL_COUNTS ' + JSON.stringify(measurements))
  })

  it('calendar preserves stored absence context even when no first punch exists', async () => {
    const subject = await live.user()
    await live.pool.query(`INSERT INTO attendance_records
      (id,org_id,user_id,work_date,timezone,status,is_workday,work_minutes)
      VALUES($1,$2,$3,$4,'America/New_York','absent',true,0)`,
    [randomUUID(), live.orgId, subject.userId, day(-4)])
    const before = await state()
    const response = await get(calendar(day(-4), day(-4), subject.userId), subject.token)
    expect(response.status, response.body.error?.code).toBe(200)
    expect(response.body.data.items[0].attendanceTimeContext).toEqual({
      targetWorkDate: day(-4), effectiveTimezone: 'America/New_York',
      timezoneSource: 'legacy_record', mode: null, policyVersion: null,
      contextFingerprint: null, frozen: true,
    })
    expect(response.body.data.items[0].effective).toEqual({ isWorkingDay: true, source: 'stored_record' })
    expect(await state()).toEqual(before)
  })

  it('the no-DML observer detects a real UPDATE even when row counts do not change', async () => {
    const client = await live.pool.connect()
    let affected = 0
    try {
      await client.query('BEGIN')
      await expect(readWithoutBusinessDml(async () => {
        const result = await client.query('UPDATE attendance_rules SET name=name WHERE org_id=$1 AND is_default=true', [live.orgId])
        affected = result.rowCount ?? 0
      })).rejects.toThrow()
      expect(affected).toBe(1)
      await expect(readWithoutBusinessDml(async () => {
        await client.query(
          'INSERT INTO user_roles (user_id, role_id, assignment_source) SELECT unnest($1::text[]), $2, $3::text ON CONFLICT DO NOTHING RETURNING user_id',
          [[employee.userId], 'attendance_employee', 'manual'],
        )
      })).rejects.toThrow(/INSERT:user_roles/)
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('fresh published calendar metadata follows same-TX holiday and policy inputs while stored history stays unchanged', async () => {
    // Keep the history, policy change and future shift on a fixed timeline away from DST transitions.
    const historyDate = '2026-08-18'
    punchClock.setOnlinePunchInstantForTests('2026-08-20T00:30:00Z')
    const subject = await live.user()
    const workDate = '2026-09-09'
    const shiftId = randomUUID()
    const assignmentId = randomUUID()
    await live.pool.query(`INSERT INTO attendance_shifts(id,org_id,name,timezone,work_start_time,work_end_time,working_days)
      VALUES($1,$2,'read synthetic shift','UTC','09:00','18:00',$3::jsonb)`,
    [shiftId, live.orgId, JSON.stringify([0,1,2,3,4,5,6])])
    await live.pool.query(`INSERT INTO attendance_shift_assignments(id,org_id,user_id,shift_id,start_date,end_date,is_active,publish_status)
      VALUES($1,$2,$3,$4,$5,$5,true,'published')`, [assignmentId,live.orgId,subject.userId,shiftId,workDate])
    const path = calendar(workDate, workDate, subject.userId)
    const original = await get(path, subject.token)
    expect(original.status, original.body.error?.code).toBe(200)
    expect(original.body.data.items[0].base).toEqual({ isWorkingDay:true, source:'shift' })
    await assertCalendarTargetParity(original, subject.token)
    await live.pool.query(`INSERT INTO attendance_records(id,org_id,user_id,work_date,timezone,first_in_at,last_out_at,status,is_workday,work_minutes)
      VALUES($1,$2,$3,$4,'America/New_York',$5,$6,'normal',true,480)`,
    [randomUUID(),live.orgId,subject.userId,historyDate,historyDate+'T14:00:00Z',historyDate+'T22:00:00Z'])
    const historical = await get(calendar(historyDate, historyDate, subject.userId), subject.token)
    expect(historical.status, historical.body.error?.code).toBe(200)
    expect(historical.body.data.items[0].attendanceTimeContext).toMatchObject({
      effectiveTimezone:'America/New_York',timezoneSource:'legacy_record',frozen:true,
    })
    const created = await live.request('/api/attendance/holidays', admin.token, {
      date:workDate, name:'Synthetic holiday-2', isWorkingDay:false,
    })
    expect(created.status, created.body.error?.code).toBe(201)
    const holiday = await get(path, subject.token)
    expect(holiday.status, holiday.body.error?.code).toBe(200)
    expect(holiday.body.data.items[0].base).toEqual({
      isWorkingDay:false, source:'manual', holidayId:created.body.data.id, name:'Synthetic holiday-2', dayIndex:2,
    })
    expect(holiday.body.data.items[0].layers).toEqual([{
      kind:'holiday', source:'manual', isWorkingDay:false, label:'Synthetic holiday-2', refId:created.body.data.id,
    }])
    await assertCalendarTargetParity(holiday, subject.token)
    const settings = await get('/api/attendance/settings', admin.token)
    expect(settings.status).toBe(200)
    const previous = settings.body.data.calendarPolicy.overrides
    const override = { id:'read-synthetic-day-policy', date:workDate, name:'Synthetic holiday-2', match:'equals',
      dayIndexList:[2], filters:{ userIds:[subject.userId] },
      effective:{ isWorkingDay:true, source:'user', label:'Synthetic working exception' } }
    const changed = await live.request('/api/attendance/settings',admin.token,
      {calendarPolicy:{overrides:[...previous,override]}},'PUT')
    expect(changed.status, changed.body.error?.code).toBe(200)
    try {
      const effective = await get(path, subject.token)
      expect(effective.status, effective.body.error?.code).toBe(200)
      expect(effective.body.data.items[0].base).toEqual(holiday.body.data.items[0].base)
      expect(effective.body.data.items[0].effective).toEqual({
        isWorkingDay:true, source:'user', label:'Synthetic working exception', policyId:override.id,
      })
      expect(effective.body.data.items[0].layers).toEqual([
        ...holiday.body.data.items[0].layers,
        {kind:'calendar_policy',source:'user',isWorkingDay:true,label:'Synthetic working exception',refId:override.id},
      ])
      expect(effective.body.data.items[0].attendanceTimeContext.contextFingerprint)
        .not.toBe(holiday.body.data.items[0].attendanceTimeContext.contextFingerprint)
      await assertCalendarTargetParity(effective, subject.token)
      // Another process may persist settings while this worker's TTL cache is warm.
      // Seed that persisted state directly, then prove the existing settings cache
      // is stale while the locked calendar/target readers see the new database facts.
      const persisted = (await live.pool.query('SELECT value FROM system_configs WHERE key=$1', ['attendance.settings'])).rows[0]
      const raw = typeof persisted.value === 'string' ? JSON.parse(persisted.value) : persisted.value
      const external = { ...override, effective:{...override.effective,isWorkingDay:false,label:'Synthetic external rest'} }
      await live.pool.query('UPDATE system_configs SET value=$2 WHERE key=$1',
        ['attendance.settings',JSON.stringify({...raw,calendarPolicy:{overrides:[...previous,external]}})])
      const staleSettings = await get('/api/attendance/settings', admin.token)
      expect(staleSettings.body.data.calendarPolicy.overrides.find((row: {id:string}) => row.id===override.id).effective.isWorkingDay).toBe(true)
      const refreshed = await get(path, subject.token)
      expect(refreshed.status, refreshed.body.error?.code).toBe(200)
      expect(refreshed.body.data.items[0].effective).toEqual({
        isWorkingDay:false,source:'user',label:'Synthetic external rest',policyId:override.id,
      })
      await assertCalendarTargetParity(refreshed, subject.token)
      const old = await get(calendar(historyDate, historyDate, subject.userId), subject.token)
      expect(old.status, old.body.error?.code).toBe(200)
      expect(old.body.data).toEqual(historical.body.data)
    } finally {
      const restored = await live.request('/api/attendance/settings',admin.token,{calendarPolicy:{overrides:previous}},'PUT')
      expect(restored.status, restored.body.error?.code).toBe(200)
    }
  })

  it('measures actual published target source SQL for one, seven and thirty-one days', async () => {
    const subject = await live.user()
    const shiftId = randomUUID()
    await live.pool.query(`INSERT INTO attendance_shifts(id,org_id,name,timezone,work_start_time,work_end_time,working_days)
      VALUES($1,$2,'published query synthetic','UTC','09:00','18:00',$3::jsonb)`,
      [shiftId,live.orgId,JSON.stringify([0,1,2,3,4,5,6])])
    await live.pool.query(`INSERT INTO attendance_shift_assignments(id,org_id,user_id,shift_id,start_date,end_date,is_active,publish_status)
      VALUES($1,$2,$3,$4,$5,$6,true,'published')`,
      [randomUUID(),live.orgId,subject.userId,shiftId,day(90),day(120)])
    await live.pool.query(`INSERT INTO attendance_employee_timezone_overrides
      (org_id,user_id,timezone,effective_from,effective_to,created_by,updated_by)
      VALUES($1,$2,'Asia/Tokyo',$3,$4,$5,$5)`,
      [live.orgId,subject.userId,instant(91),instant(92),admin.userId])
    const prototype = require('pg').Client.prototype as { query:(...args:unknown[])=>unknown }
    const original = prototype.query
    const measurements = []
    for (const days of [1,7,31]) {
      let captured: Awaited<ReturnType<typeof get>>
      const counts:Record<string,number> = {queries:0}
      prototype.query = function(this:unknown,...args:unknown[]) {
        const arg=args[0] as string|{text?:string};const sql=typeof arg==='string'?arg:arg?.text||''
        counts.queries += 1
        for(const table of new Set([...sql.matchAll(/(?:FROM|JOIN)\s+(attendance_[a-z_0-9]+)/gi)].map(match=>match[1]))) {
          counts[table]=(counts[table]||0)+1
        }
        return Reflect.apply(original,this,args)
      }
      try {
        const response=await get(calendar(day(90),day(89+days),subject.userId),subject.token)
        captured=response
        expect(response.status,response.body.error?.code).toBe(200)
        expect(response.body.data.items).toHaveLength(days)
        expect(response.body.data.items.every((item:{base:{source:string},attendanceTimeContext:{contextFingerprint:string}})=>
          item.base.source==='shift' && typeof item.attendanceTimeContext.contextFingerprint==='string')).toBe(true)
      } finally {prototype.query=original}
      const representativeItems = captured!.body.data.items.slice(0,3)
      expect(representativeItems.map((item:{attendanceTimeContext:{effectiveTimezone:string}})=>
        item.attendanceTimeContext.effectiveTimezone)).toEqual(days===1 ? ['UTC'] : ['UTC','Asia/Tokyo','UTC'])
      await assertCalendarTargetParity({ ...captured!,body:{...captured!.body,data:{...captured!.body.data,items:representativeItems}} },subject.token)
      measurements.push({days,counts})
    }
    for (const {counts} of measurements) {
      // One unchanged published source across all dates: resolve each date's
      // context independently, but read its unchanged source facts once per batch.
      for (const table of ['attendance_shifts','attendance_shift_segments','attendance_calculation_context_source_state']) {
        expect(counts[table],table).toBeGreaterThan(0)
        expect(counts[table],table).toBe(measurements[0].counts[table])
      }
      expect(counts.queries).toBeLessThanOrEqual(measurements[0].counts.queries+5)
    }
    console.info('READ_CONTEXT_PUBLISHED_SQL_COUNTS '+JSON.stringify(measurements))
  })


  it('fresh calendar refuses unavailable scope facts even when target resolution needs no policy filters', async () => {
    const subject = await live.user()
    const workDate = day(130)
    const targetPath = '/api/attendance/timezone-context/me?workDate=' + workDate
    const path = calendar(workDate, workDate, subject.userId)
    const original = await get(path, subject.token)
    expect(original.status, original.body.error?.code).toBe(200)
    expect((await get(targetPath, subject.token)).status).toBe(200)
    const before = await state()
    await live.pool.query('ALTER TABLE attendance_group_members RENAME TO attendance_read_unavailable_scope_members')
    try {
      // Empty calendar overrides leave this optional filter source unused by
      // target resolution. The display layer must still refuse its own failure.
      const target = await get(targetPath, subject.token)
      expect(target.status, target.body.error?.code).toBe(200)
      const failed = await get(path, subject.token)
      expect(failed.status).toBe(503)
      expect(failed.body).toEqual({ ok:false, error:{
        code:'ATTENDANCE_TIMEZONE_SCOPE_SOURCE_UNAVAILABLE',
      } })
      expect(await state()).toEqual(before)
    } finally {
      await live.pool.query('ALTER TABLE attendance_read_unavailable_scope_members RENAME TO attendance_group_members')
    }
    const restored = await get(path, subject.token)
    expect(restored.status, restored.body.error?.code).toBe(200)
    expect(restored.body.data).toEqual(original.body.data)
    expect(await state()).toEqual(before)
  })


  async function leaveRangeFixture(offset: number, night = false) {
    const subject = await live.user()
    await live.pool.query("UPDATE users SET activation_status='activated' WHERE id=$1", [subject.userId])
    const workDate = day(offset)
    const leaveTypeId = randomUUID()
    await live.pool.query("INSERT INTO attendance_leave_types(id,org_id,code,name) VALUES($1,$2,$3,'synthetic ordinary leave range')",
      [leaveTypeId, live.orgId, 'read_range_' + leaveTypeId])
    const flow = await live.request('/api/attendance/approval-flows', admin.token, {
      orgId: live.orgId, name: 'Synthetic leave range ' + randomUUID(), requestType: 'leave',
      steps: [{ approverUserIds: [admin.userId] }],
    })
    expect(flow.status, flow.body.error?.code).toBe(201)
    if (night) {
      const shiftId = randomUUID()
      await live.pool.query(`INSERT INTO attendance_shifts
        (id,org_id,name,timezone,work_start_time,work_end_time,is_overnight,working_days)
        VALUES($1,$2,'synthetic frozen night','UTC','22:00','06:00',true,$3::jsonb)`,
      [shiftId, live.orgId, JSON.stringify([0,1,2,3,4,5,6])])
      await live.pool.query(`INSERT INTO attendance_shift_assignments
        (id,org_id,user_id,shift_id,start_date,end_date,is_active,publish_status)
        VALUES($1,$2,$3,$4,$5,$5,true,'published')`,
      [randomUUID(), live.orgId, subject.userId, shiftId, workDate])
    }
    const target = await get('/api/attendance/timezone-context/me?workDate=' + workDate, subject.token)
    expect(target.status, target.body.error?.code).toBe(200)
    expect(target.body.data).toMatchObject({ orgId: live.orgId, userId: subject.userId, workDate, timezone: 'UTC' })
    const body = {
      orgId: live.orgId, workDate, requestType: 'leave', leaveTypeId, approvalFlowId: flow.body.data.id,
      operationId: randomUUID(), expectedTimezoneContextFingerprint: target.body.data.contextFingerprint,
      requestedInAt: instant(offset, night ? 22 : 9), requestedOutAt: instant(night ? offset + 1 : offset, night ? 6 : 11),
    }
    return { subject, workDate, toDate: day(offset + 1), target: target.body.data, body }
  }
  async function leaveRangeDurableState() {
    const requests = await live.pool.query('SELECT to_jsonb(r) AS row FROM attendance_requests r WHERE org_id=$1 ORDER BY id', [live.orgId])
    const approvals = await live.pool.query("SELECT id,status,version,form_snapshot FROM approval_instances WHERE form_snapshot->>'orgId'=$1 ORDER BY id", [live.orgId])
    const audit = await live.pool.query(`SELECT id,instance_id,action,from_status,to_status,from_version,to_version,metadata
      FROM approval_records WHERE instance_id IN
      (SELECT id FROM approval_instances WHERE form_snapshot->>'orgId'=$1) ORDER BY id`, [live.orgId])
    const operations = await live.pool.query('SELECT operation_id,state,version,command_fingerprint FROM attendance_result_operations WHERE org_id=$1 ORDER BY operation_id', [live.orgId])
    const snapshots = await live.pool.query('SELECT request_id,version,payload_fingerprint FROM attendance_request_calculation_snapshots WHERE org_id=$1 ORDER BY request_id,version', [live.orgId])
    return { counts: await state(), requests: requests.rows, approvals: approvals.rows, audit: audit.rows, operations: operations.rows, snapshots: snapshots.rows }
  }
  async function assertApprovedLeaveRange(fixture: Awaited<ReturnType<typeof leaveRangeFixture>>, requestId: string, minutes: number) {
    const approved = await live.request('/api/attendance/requests/' + requestId + '/approve', admin.token, { orgId: live.orgId })
    expect(approved.status, approved.body.error?.code).toBe(200)
    const requests = await live.pool.query(`SELECT work_date::text,status,(metadata->>'minutes')::int AS minutes,
      requested_in_at,requested_out_at FROM attendance_requests WHERE id=$1 AND org_id=$2`, [requestId, live.orgId])
    expect(requests.rows).toEqual([{
      work_date: fixture.workDate, status: 'approved', minutes,
      requested_in_at: new Date(fixture.body.requestedInAt), requested_out_at: new Date(fixture.body.requestedOutAt),
    }])
    const physical = await live.pool.query('SELECT work_date::text,timezone FROM attendance_records WHERE org_id=$1 AND user_id=$2 ORDER BY work_date', [live.orgId, fixture.subject.userId])
    expect(physical.rows).toEqual([{ work_date: fixture.workDate, timezone: 'UTC' }])
    const listed = await get('/api/attendance/records?orgId=' + live.orgId + '&from=' + fixture.workDate + '&to=' + fixture.toDate, fixture.subject.token)
    expect(listed.status, listed.body.error?.code).toBe(200)
    expect(listed.body.data.items.map((row: { work_date: string; timezone: string; meta: { leave_minutes: number } }) => ({
      work_date: row.work_date, timezone: row.timezone, leave_minutes: row.meta.leave_minutes,
    }))).toEqual([{ work_date: fixture.workDate, timezone: 'UTC', leave_minutes: minutes }])
  }

  it('same-day ordinary leave creates and approves exactly 120 minutes on its one target workDate', async () => {
    const fixture = await leaveRangeFixture(200)
    const created = await live.request('/api/attendance/requests', fixture.subject.token, fixture.body)
    expect(created.status, created.body.error?.code).toBe(201)
    await assertApprovedLeaveRange(fixture, created.body.data.request.id, 120)
  }, 60000)

  it('rejects 33-hour ordinary leave creation with no durable request, approval, snapshot, audit or record', async () => {
    const fixture = await leaveRangeFixture(201)
    const before = await leaveRangeDurableState()
    const rejected = await live.request('/api/attendance/requests', fixture.subject.token, {
      ...fixture.body, requestedOutAt: instant(202, 18),
    })
    expect(rejected.status, rejected.body.error?.code).toBe(409)
    expect(rejected.body).toEqual({ ok: false, error: {
      code: 'ATTENDANCE_TIMEZONE_REQUEST_RANGE_CONFLICT', message: 'ATTENDANCE_TIMEZONE_REQUEST_RANGE_CONFLICT',
    } })
    expect(await leaveRangeDurableState()).toEqual(before)
    expect(await live.counts(fixture.subject.userId)).toEqual({ events: 0, records: 0, requests: 0, operations: 0 })
  }, 60000)

  it('rejects a normalized crossday legacy pending edit and preserves the original request and approval audit', async () => {
    const fixture = await leaveRangeFixture(203)
    const created = await live.request('/api/attendance/requests', fixture.subject.token, fixture.body)
    expect(created.status, created.body.error?.code).toBe(201)
    const pending = await get('/api/attendance/requests/' + created.body.data.request.id + '?orgId=' + live.orgId, fixture.subject.token)
    expect(pending.status, pending.body.error?.code).toBe(200)
    expect(pending.body.data.request).toMatchObject({ id: created.body.data.request.id, status: 'pending' })
    // Legacy creation does not append a W4 request snapshot; use its supported
    // null-operation-id edit route while keeping the trusted timezone freeze.
    expect(pending.body.data.requestSnapshot).toBeUndefined()
    expect(pending.body.data.request.metadata.timezoneContextV1).toEqual(created.body.data.request.metadata.timezoneContextV1)
    expect(pending.body.data.request.metadata.timezoneContextV1).toMatchObject({
      orgId: live.orgId, userId: fixture.subject.userId, workDate: fixture.workDate,
      timezone: fixture.target.timezone, contextFingerprint: fixture.target.contextFingerprint, window: fixture.target.window,
    })
    const before = await leaveRangeDurableState()
    const rejected = await live.request('/api/attendance/requests/' + created.body.data.request.id, fixture.subject.token, {
      orgId: live.orgId, clockOut: instant(204, 18),
      expectedTimezoneContextFingerprint: fixture.target.contextFingerprint,
    }, 'PUT')
    expect(rejected.status, rejected.body.error?.code).toBe(409)
    expect(rejected.body).toEqual({ ok: false, error: {
      code: 'ATTENDANCE_TIMEZONE_REQUEST_RANGE_CONFLICT', message: 'ATTENDANCE_TIMEZONE_REQUEST_RANGE_CONFLICT',
    } })
    expect(await leaveRangeDurableState()).toEqual(before)
    const original = await live.pool.query(`SELECT status,requested_in_at,requested_out_at,(metadata->>'minutes')::int AS minutes
      FROM attendance_requests WHERE id=$1`, [created.body.data.request.id])
    expect(original.rows).toEqual([{ status: 'pending', requested_in_at: new Date(fixture.body.requestedInAt), requested_out_at: new Date(fixture.body.requestedOutAt), minutes: 120 }])
  }, 60000)

  it('approves an interval crossing midnight entirely inside its published frozen night-shift window', async () => {
    const fixture = await leaveRangeFixture(205, true)
    expect(fixture.target.window).toEqual({ startAt: fixture.body.requestedInAt, endAt: fixture.body.requestedOutAt })
    const created = await live.request('/api/attendance/requests', fixture.subject.token, fixture.body)
    expect(created.status, created.body.error?.code).toBe(201)
    const stored = await live.pool.query('SELECT metadata FROM attendance_requests WHERE id=$1', [created.body.data.request.id])
    expect(stored.rows[0].metadata.timezoneContextV1).toMatchObject({
      workDate: fixture.workDate, timezone: 'UTC', window: fixture.target.window, contextFingerprint: fixture.target.contextFingerprint,
    })
    await assertApprovedLeaveRange(fixture, created.body.data.request.id, 480)
  }, 60000)

  it('refuses approval of a synthetic legacy pending illegal range without changing its frozen context or audit', async () => {
    const fixture = await leaveRangeFixture(207)
    const created = await live.request('/api/attendance/requests', fixture.subject.token, fixture.body)
    expect(created.status, created.body.error?.code).toBe(201)
    const requestId = created.body.data.request.id
    // Model a previously persisted illegal request: only this owned synthetic
    // row's endpoints/quantity change; status and its actual creation freeze stay.
    await live.pool.query(`UPDATE attendance_requests SET requested_out_at=$2,
      metadata=jsonb_set(metadata,'{minutes}','1980'::jsonb) WHERE id=$1 AND org_id=$3`,
    [requestId, instant(208, 18), live.orgId])
    const legacy = await live.pool.query('SELECT status,metadata FROM attendance_requests WHERE id=$1', [requestId])
    expect(legacy.rows[0]).toMatchObject({ status: 'pending', metadata: {
      minutes: 1980, timezoneContextV1: { contextFingerprint: fixture.target.contextFingerprint },
    } })
    const before = await leaveRangeDurableState()
    const rejected = await live.request('/api/attendance/requests/' + requestId + '/approve', admin.token, { orgId: live.orgId })
    expect(rejected.status, rejected.body.error?.code).toBe(409)
    expect(rejected.body).toEqual({ ok: false, error: {
      code: 'ATTENDANCE_TIMEZONE_REQUEST_RANGE_CONFLICT', message: 'ATTENDANCE_TIMEZONE_REQUEST_RANGE_CONFLICT',
    } })
    expect(await leaveRangeDurableState()).toEqual(before)
    expect((await live.counts(fixture.subject.userId)).records).toBe(0)
  }, 60000)
  it.each([
    {
      start: '2026-06-30', end: '2026-07-01', monthEnd: '2026-07-31', shiftTimezone: 'UTC',
      requestedInAt: '2026-06-30T23:00:00Z', requestedOutAt: '2026-07-01T01:00:00Z', beforeMidnight: 60,
    },
    {
      start: '2026-06-23', end: '2026-06-24', monthEnd: '2026-06-30', shiftTimezone: 'Asia/Shanghai',
      requestedInAt: '2026-06-23T15:00:00Z', requestedOutAt: '2026-06-23T17:00:00Z', beforeMidnight: 60,
    },
    {
      // Both instants fall in March UTC, but the holiday portion belongs to April in Shanghai.
      start: '2026-03-31', end: '2026-04-01', monthEnd: '2026-04-30', shiftTimezone: 'Asia/Shanghai',
      requestedInAt: '2026-03-31T15:15:00Z', requestedOutAt: '2026-03-31T17:15:00Z', beforeMidnight: 45,
    },
  ])('attributes approved overtime by local date in summary, records, CSV and JSON: $start', async ({
    start, end, monthEnd, shiftTimezone, requestedInAt, requestedOutAt, beforeMidnight,
  }) => {
    const subject = await live.user()
    const shift = randomUUID()
    const firstMonth = start.slice(0, 7)
    const lastMonth = end.slice(0, 7)
    const afterMidnight = 120 - beforeMidnight
    const { orgId } = live
    const fetchReport = async (route: string) => {
      const response = await live.request('/api/attendance/' + route + '&orgId=' + orgId, subject.token, undefined, 'GET')
      expect(response.status, response.raw).toBe(200)
      return response.body.data
    }
    await live.configure(admin.token, { overtimeSegmentation: { enabled: true } })
    // A distinct employee per scenario exercises user scoping even when both
    // scenarios read June. The approval path requires a published shift.
    await live.pool.query(`INSERT INTO attendance_shifts (id,org_id,name,timezone,work_start_time,work_end_time,working_days)
      VALUES ($1,$2,$3,$4,'09:00','18:00','[1,2,3,4,5]'::jsonb)`, [shift, orgId, 'overtime-' + start, shiftTimezone])
    await live.pool.query(`INSERT INTO attendance_shift_assignments
      (id,org_id,user_id,shift_id,slot_index,start_date,end_date,is_active,publish_status)
      VALUES ($1,$2,$3,$4,0,$5,$6,true,'published')`, [randomUUID(), orgId, subject.userId, shift, start, end])
    await live.pool.query(`INSERT INTO attendance_holidays (id,org_id,holiday_date,name,is_working_day,origin)
      VALUES ($1,$2,$3,'Report fixture holiday',false,'national')`, [randomUUID(), orgId, end])
    const rule = await live.request('/api/attendance/overtime-rules', admin.token, { orgId, name: 'report-' + start, roundingMinutes: 1 })
    expect(rule.status, rule.raw).toBe(201)
    const created = await live.request('/api/attendance/requests', subject.token, {
      orgId, requestType: 'overtime', workDate: start, overtimeRuleId: rule.body.data.id, minutes: 120,
      requestedInAt, requestedOutAt,
    })
    expect(created.status, created.raw).toBe(201)
    const approved = await live.request('/api/attendance/requests/' + created.body.data.request.id + '/approve', admin.token, { orgId })
    expect(approved.status, approved.raw).toBe(200)
    // The approved request creates a real record + matching immutable context,
    // not a hand-built approximation of the export join (#7039).
    const companion = await live.pool.query(`SELECT r.id,r.timezone,r.first_in_at,r.last_out_at,c.frame_snapshot FROM attendance_records r
      JOIN attendance_timezone_context_companions c ON r.id=c.record_id AND r.org_id=c.org_id
      WHERE r.org_id=$1 AND r.user_id=$2 AND r.work_date=$3`, [orgId, subject.userId, start])
    expect(companion.rows).toHaveLength(1)
    const source = companion.rows[0].frame_snapshot.timezoneContext.source
    expect(source).toEqual(expect.any(String))
    expect(source).not.toBe('legacy_record')
    expect(companion.rows[0].timezone).toBe('UTC')

    const recordsOnEnd = async () => (await live.pool.query(
      'SELECT id FROM attendance_records WHERE org_id=$1 AND user_id=$2 AND work_date=$3',
      [orgId, subject.userId, end],
    )).rows
    expect(await recordsOnEnd()).toEqual([])

    const verify = async (from: string, to: string, dates: string[], endRecordId?: string) => {
      const q = 'from=' + from + '&to=' + to
      const summary = await fetchReport('summary?' + q)
      const workdayMinutes = dates.includes(start) ? beforeMidnight : 0
      const holidayMinutes = dates.includes(end) ? afterMidnight : 0
      expect(summary).toMatchObject({
        overtime_minutes: workdayMinutes + holidayMinutes, comp_time_grant_minutes: workdayMinutes + holidayMinutes,
        workday_overtime_minutes: workdayMinutes,
        holiday_overtime_minutes: holidayMinutes, restday_overtime_minutes: 0,
      })
      const { items: records, total } = await fetchReport('records?' + q)
      expect(total).toBe(dates.length)
      const subtype = 'overtime_rule_' + rule.body.data.id.replace(/-/g, '') + '_duration'
      const { items: json, total: exportTotal } = await fetchReport('export?format=json&' + q)
      expect(exportTotal).toBe(dates.length)
      const response = await fetch(live.getBaseUrl() + '/api/attendance/export?format=csv&header=code&' + q + '&orgId=' + orgId, {
        headers: { Authorization: 'Bearer ' + subject.token },
      })
      expect(response.status).toBe(200)
      // Fixture values contain no embedded commas, quotes or line breaks.
      const [header, ...rows] = (await response.text()).replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/)
      const columns = header.split(',')
      const csv = rows.map(line => Object.fromEntries(line.split(',').map((v, i) => [columns[i], v])))
      expect([records.length, json.length, csv.length]).toEqual(Array(3).fill(dates.length))
      for (const d of dates) {
        const minutes = d === start ? beforeMidnight : afterMidnight
        const values = { [subtype]: minutes, overtime_approval_duration: minutes,
          workday_overtime_duration: d === start ? minutes : 0,
          holiday_overtime_duration: d === end ? minutes : 0, restday_overtime_duration: 0 }
        const detail = records.find((r: { work_date: string }) => r.work_date.slice(0, 10) === d)
        expect(detail.meta.overtime_minutes).toBe(minutes)
        expect(detail.report_values).toMatchObject(values)
        const reportOnly = d === end && !endRecordId
        if (reportOnly) {
          expect(detail).toMatchObject({ id: null, overtime_only: true, first_in_at: null, last_out_at: null })
          expect(detail.attendanceTimeContext).toBeUndefined()
          expect(detail.report_values).toMatchObject({ attendance_days: 0, rest_days: 0, missing_clock_in_count: 0, missing_clock_out_count: 0 })
        } else {
          expect(detail.id).toBe(d === start ? companion.rows[0].id : endRecordId)
        }
        const sourceCode = d === start ? source : reportOnly ? null : 'legacy_record'
        const sourceText: Record<string, string> = {
          system_default: '系统默认', trip: '已批准出差', employee_override: '员工配置',
          calculation_group: '考勤组', legacy_record: '历史记录（来源版本未知）',
        }
        const identity = {
          attendance_timezone_source: sourceCode == null ? null : sourceText[sourceCode] ?? sourceCode,
          attendance_timezone: reportOnly ? null : '+00:00',
        }
        expect(json.find((r: { work_date: string }) => r.work_date === d)).toMatchObject({ ...values, ...identity })
        expect(csv.find(r => r.work_date === d)).toMatchObject({
          ...Object.fromEntries(Object.entries(values).map(([k, v]) => [k, String(v)])),
          attendance_timezone_source: identity.attendance_timezone_source ?? '',
          attendance_timezone: identity.attendance_timezone ?? '',
        })
      }
    }
    await verify(start, start, [start])
    await verify(end, end, [end])
    await verify(start, end, [start, end])
    if (firstMonth === lastMonth) {
      await verify(firstMonth + '-01', monthEnd, [start, end])
    } else {
      await verify(firstMonth + '-01', start, [start])
      await verify(end, monthEnd, [end])
      // Report policy must not silently re-price an immutable payroll-cycle
      // close. That separate contract still books the full approval on start.
      const closed = await live.request('/api/attendance/payroll-cycles', admin.token, {
        orgId, startDate: firstMonth + '-01', endDate: start, status: 'closed',
      })
      expect(closed.status, closed.raw).toBe(201)
      const settlement = await live.pool.query(`SELECT must_pay_minutes FROM attendance_payroll_cycle_settlements
        WHERE org_id=$1 AND cycle_id=$2 AND user_id=$3 AND source='statutory_holiday'`,
      [orgId, closed.body.data.id, subject.userId])
      expect(settlement.rows).toEqual([{ must_pay_minutes: afterMidnight }])
    }

    const range = 'from=' + start + '&to=' + end
    const firstPage = await fetchReport('records?' + range + '&pageSize=1&page=1')
    const secondPage = await fetchReport('records?' + range + '&pageSize=1&page=2')
    expect(firstPage).toMatchObject({ total: 2, items: [{ work_date: end, overtime_only: true }] })
    expect(secondPage).toMatchObject({ total: 2, items: [{ work_date: start, id: companion.rows[0].id }] })
    expect(await fetchReport('export?format=json&' + range + '&limit=1')).toMatchObject({
      total: 1, items: [{ work_date: end, overtime_approval_duration: afterMidnight }],
    })
    expect(await recordsOnEnd()).toEqual([])

    // Use the real writer with one employee and an in-memory multitable service.
    const { syncAttendanceReportRecordsForUsers } = require('../../../../plugins/plugin-attendance/index.cjs')
      .__attendanceReportFieldCatalogForTests
    const reportRows = new Map<unknown, { id: string; data: Record<string, unknown>; version: number }>()
    const db = { query: async (sql: string, params?: unknown[]) => (await live.pool.query(sql, params)).rows }
    const refresh = vi.fn(async ({ canonicalRecordId }: { canonicalRecordId: string | null }) => {
      if (!canonicalRecordId) throw new Error('A canonical record is required')
    })
    const withhold = vi.fn(async (_ids: string[]) => {})
    const reportContext = {
      api: {
        database: db,
        multitable: {
          provisioning: { ensureObject: async () => ({ sheet: { id: 'synthetic-report-sheet' } }) },
          records: {
            queryRecords: async ({ filters }: { filters: Record<string, unknown> }) => {
              const row = reportRows.get(filters.row_key)
              return row ? [row] : []
            },
            createRecord: async ({ data }: { data: Record<string, unknown> }) => {
              const row = { id: 'rec_report_' + randomUUID(), data, version: 1 }
              reportRows.set(data.row_key, row)
              return row
            },
            patchRecord: async ({ recordId, changes, expectedVersion }: {
              recordId: string; changes: Record<string, unknown>; expectedVersion: number
            }) => {
              const row = [...reportRows.values()].find(candidate => candidate.id === recordId)
              if (!row || row.version !== expectedVersion) throw new Error('Invalid report patch')
              row.data = { ...row.data, ...changes }
              row.version += 1
              return row
            },
          },
        },
      },
      services: { attendanceMultitableCleaningAuthority: { refresh, withhold } },
    }
    const sync = (from: string, to: string) =>
      syncAttendanceReportRecordsForUsers(reportContext, db, orgId, { warn() {} }, { from, to, userIds: [subject.userId] })
    expect(await sync(firstMonth + '-01', start)).toMatchObject({ synced: 1, created: 1, failed: 0 })
    expect(await sync(end, monthEnd)).toMatchObject({ synced: 1, created: 1, failed: 0 })
    const startRow = reportRows.get(orgId + ':' + subject.userId + ':' + start)
    const endRow = reportRows.get(orgId + ':' + subject.userId + ':' + end)
    expect(startRow?.data).toMatchObject({ work_date: start, overtime_approval_duration: beforeMidnight })
    expect(endRow?.data).toMatchObject({
      work_date: end, overtime_approval_duration: afterMidnight, holiday_overtime_duration: afterMidnight,
      attendance_days: 0, rest_days: 0, missing_clock_in_count: 0, missing_clock_out_count: 0,
    })
    expect(refresh).toHaveBeenCalledTimes(1)
    expect(refresh).toHaveBeenCalledWith(expect.objectContaining({ canonicalRecordId: companion.rows[0].id }))
    expect(withhold).toHaveBeenCalledWith([endRow?.id])
    expect(await sync(end, monthEnd)).toMatchObject({ synced: 1, skipped: 1, failed: 0 })
    expect(reportRows.get(orgId + ':' + subject.userId + ':' + end)?.id).toBe(endRow?.id)
    expect(await recordsOnEnd()).toEqual([])

    const endRecordId = randomUUID()
    await live.pool.query(`INSERT INTO attendance_records (id,org_id,user_id,work_date,timezone,status,is_workday,work_minutes)
      VALUES ($1,$2,$3,$4,'UTC','off',false,0)`, [endRecordId, orgId, subject.userId, end])
    await verify(end, end, [end], endRecordId)
    expect(await sync(end, monthEnd)).toMatchObject({ synced: 1, created: 0, failed: 0 })
    expect(reportRows.get(orgId + ':' + subject.userId + ':' + end)?.id).toBe(endRow?.id)
    expect(refresh).toHaveBeenLastCalledWith(expect.objectContaining({
      projectionRecordId: endRow?.id, canonicalRecordId: endRecordId,
    }))
  }, 60000)

  it('exports fixed local times for New York, Bangkok, UTC and a Tokyo overnight shift', async () => {
    const subject = await live.user()
    const inserted = [
      ['2026-11-01', 'America/New_York', '2026-11-01T05:30:00.000Z', '2026-11-01T06:30:00.000Z'],
      ['2026-11-03', 'Asia/Bangkok', '2026-11-03T02:00:00.000Z', '2026-11-03T11:00:00.000Z'],
      ['2026-11-04', 'UTC', '2026-11-04T09:00:00.000Z', '2026-11-04T18:00:00.000Z'],
      ['2026-11-05', 'Asia/Tokyo', '2026-11-05T13:00:00.000Z', '2026-11-05T21:00:00.000Z'],
    ]
    for (const [workDate, timezone, firstIn, lastOut] of inserted) {
      await live.pool.query(
        `INSERT INTO attendance_records(id,org_id,user_id,work_date,timezone,first_in_at,last_out_at,status,is_workday,work_minutes)
         VALUES($1,$2,$3,$4,$5,$6,$7,'normal',true,480)`,
        [randomUUID(), live.orgId, subject.userId, workDate, timezone, firstIn, lastOut],
      )
    }
    const expected: Record<string, Record<string, string>> = {
      '2026-11-01': {
        work_date: '2026-11-01',
        punch_in_1: '2026-11-01T01:30:00-04:00',
        punch_out_1: '2026-11-01T01:30:00-05:00',
        attendance_timezone: '-04:00→-05:00 · 纽约',
        attendance_timezone_source: '历史记录（来源版本未知）',
      },
      '2026-11-03': {
        work_date: '2026-11-03',
        punch_in_1: '2026-11-03T09:00:00+07:00',
        punch_out_1: '2026-11-03T18:00:00+07:00',
        attendance_timezone: '+07:00 · 曼谷',
        attendance_timezone_source: '历史记录（来源版本未知）',
      },
      '2026-11-04': {
        work_date: '2026-11-04',
        punch_in_1: '2026-11-04T09:00:00+00:00',
        punch_out_1: '2026-11-04T18:00:00+00:00',
        attendance_timezone: '+00:00',
        attendance_timezone_source: '历史记录（来源版本未知）',
      },
      '2026-11-05': {
        work_date: '2026-11-05',
        punch_in_1: '2026-11-05T22:00:00+09:00',
        punch_out_1: '2026-11-06T06:00:00+09:00',
        attendance_timezone: '+09:00 · 东京',
        attendance_timezone_source: '历史记录（来源版本未知）',
      },
    }
    const before = await state()
    const q = 'from=2026-11-01&to=2026-11-05'
    const exported = await get('/api/attendance/export?format=json&' + q, subject.token)
    expect(exported.status, exported.raw).toBe(200)
    const csvResponse = await readWithoutBusinessDml(() => fetch(
      live.getBaseUrl() + '/api/attendance/export?format=csv&header=code&' + q,
      { headers: { Authorization: 'Bearer ' + subject.token } },
    ))
    expect(csvResponse.status).toBe(200)
    const labelResponse = await readWithoutBusinessDml(() => fetch(
      live.getBaseUrl() + '/api/attendance/export?format=csv&header=label&' + q,
      { headers: { Authorization: 'Bearer ' + subject.token } },
    ))
    expect(labelResponse.status).toBe(200)
    const parseCsv = (text: string) => {
      const [header, ...lines] = text.replace(/^\uFEFF/, '').trimEnd().split(/\r?\n/)
      const columns = header.split(',')
      return {
        columns,
        rows: lines.map(line => Object.fromEntries(line.split(',').map((value, index) => [columns[index], value]))),
      }
    }
    const codeCsv = parseCsv(await csvResponse.text())
    const labelCsv = parseCsv(await labelResponse.text())
    const forbidden = /UTC|GMT/i
    const zuluClock = /\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?Z/
    const scannedCell = /^(punch_(in|out)_[123]|punch_times|attendance_timezone(_source)?)$/
    for (const column of ['work_date', 'punch_in_1', 'punch_out_1']) {
      expect(codeCsv.columns.filter(name => name === column)).toHaveLength(1)
    }
    for (const oldKey of ['first_in_at', 'last_out_at', 'timezone', 'timezone_source']) {
      expect(codeCsv.columns).not.toContain(oldKey)
    }
    for (const name of ['日期', '上班1打卡时间', '下班1打卡时间', '考勤时区', '时区来源']) {
      expect(labelCsv.columns.filter(column => column === name)).toHaveLength(1)
    }
    for (const header of codeCsv.columns) expect(header).not.toMatch(forbidden)
    for (const header of labelCsv.columns) expect(header).not.toMatch(forbidden)
    expect(exported.body.data.items).toHaveLength(4)
    expect(codeCsv.rows).toHaveLength(4)
    const scanned = new Set<string>()
    for (const item of exported.body.data.items as Array<Record<string, unknown>>) {
      const want = expected[String(item.work_date)]
      expect(item).toMatchObject(want)
      for (const key of ['first_in_at', 'last_out_at', 'timezone', 'timezone_source']) {
        expect(item).not.toHaveProperty(key)
      }
      const csvRow = codeCsv.rows.find(row => row.work_date === item.work_date)
      expect(csvRow).toBeTruthy()
      expect(Object.keys(csvRow!).sort()).toEqual(Object.keys(item).sort())
      for (const key of Object.keys(item)) {
        const jsonValue = item[key]
        expect(csvRow![key]).toBe(jsonValue == null ? '' : String(jsonValue))
      }
      for (const key of new Set([...Object.keys(item), ...Object.keys(csvRow!)])) {
        if (!scannedCell.test(key)) continue
        scanned.add(key)
        for (const value of [item[key], csvRow![key]]) {
          const text = value == null ? '' : String(value)
          expect(text, key).not.toMatch(forbidden)
          expect(text, key).not.toMatch(zuluClock)
        }
      }
    }
    expect(scanned.has('punch_times')).toBe(true)
    expect(await state()).toEqual(before)
  })

})

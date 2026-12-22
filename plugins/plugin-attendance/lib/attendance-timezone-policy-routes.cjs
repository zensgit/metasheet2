'use strict'

const { randomUUID } = require('node:crypto')
const { z } = require('zod')
const { getOnlinePunchServerInstant } = require('./attendance-online-punch-clock.cjs')
const { isValidTimeZone } = require('./attendance-timezone-policy.cjs')
const { AttendanceTimezonePolicyError, createAttendanceTimezonePolicyStore, lockAttendanceTimezoneOrg } = require('./attendance-timezone-policy-store.cjs')

// Mirrored from PUT /rules/default. The parity test checks the write SQL and fallback payload.
const DEFAULT_RULE = {
  name: 'Default',
  timezone: 'UTC',
  workStartTime: '09:00',
  workEndTime: '18:00',
  lateGraceMinutes: 10,
  earlyGraceMinutes: 10,
  severeLateThresholdMinutes: 30,
  absenceLateThresholdMinutes: 60,
  roundingMinutes: 5,
  workingDays: [1, 2, 3, 4, 5],
}
const CLEAR_DEFAULT_SQL = 'UPDATE attendance_rules SET is_default = false WHERE is_default = true AND org_id = $1'
const INSERT_DEFAULT_SQL = `INSERT INTO attendance_rules
  (id, org_id, name, timezone, work_start_time, work_end_time, late_grace_minutes, early_grace_minutes, severe_late_threshold_minutes, absence_late_threshold_minutes, rounding_minutes, working_days, is_default)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, true)
  RETURNING *`
const DEFAULT_RULE_PREVIEW_BUDGET_MS = 3000

const minutes = z.number().int().min(0)
const ruleInput = z.object({
  name: z.string().default(DEFAULT_RULE.name),
  // The read validator trims whitespace and newer Intl versions also accept numeric offsets.
  timezone: z.string().refine(zone => !/\s|^[+-]/.test(zone) && isValidTimeZone(zone)).default(DEFAULT_RULE.timezone),
  workStartTime: z.string().default(DEFAULT_RULE.workStartTime),
  workEndTime: z.string().default(DEFAULT_RULE.workEndTime),
  lateGraceMinutes: minutes.default(DEFAULT_RULE.lateGraceMinutes),
  earlyGraceMinutes: minutes.default(DEFAULT_RULE.earlyGraceMinutes),
  severeLateThresholdMinutes: minutes.default(DEFAULT_RULE.severeLateThresholdMinutes),
  absenceLateThresholdMinutes: minutes.default(DEFAULT_RULE.absenceLateThresholdMinutes),
  roundingMinutes: minutes.default(DEFAULT_RULE.roundingMinutes),
  workingDays: z.array(z.number().int().min(0).max(6)).default(DEFAULT_RULE.workingDays),
  orgId: z.string().optional(),
}).strict().refine(rule => rule.absenceLateThresholdMinutes >= rule.severeLateThresholdMinutes
  && rule.severeLateThresholdMinutes >= rule.lateGraceMinutes)

const count = z.number().int().nonnegative().safe()
const defaultRuleImpact = z.object({
  evaluatedUsers: count,
  conflictingUsers: count,
  conflictCounts: z.object({ startedContext: count, tripContext: count, invalidTargetContext: count }).strict(),
}).strict().refine(({ evaluatedUsers, conflictingUsers, conflictCounts }) => conflictingUsers <= evaluatedUsers
  && conflictCounts.startedContext + conflictCounts.tripContext + conflictCounts.invalidTargetContext === conflictingUsers)

class DefaultRulePreviewRollback extends Error {
  constructor(result) {
    super('Default rule preview complete')
    this.result = result
  }
}

function previewUnavailable() {
  return new AttendanceTimezonePolicyError('ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE', 503)
}

function registerAttendanceTimezonePolicyRoutes({
  addRoute, withPermission, resolveActor, db, authorizeManage, prepareTimezoneSourceChange,
  previewTimezonePolicyChange, HttpError, defaultRulePreviewBudgetMsForTests,
}) {
  const previewBudgetMs = process.env.NODE_ENV === 'test'
    ? defaultRulePreviewBudgetMsForTests ?? DEFAULT_RULE_PREVIEW_BUDGET_MS
    : DEFAULT_RULE_PREVIEW_BUDGET_MS

  async function read(req, res, employee) {
    const actor = resolveActor(req, res)
    if (!actor) return
    try {
      const data = await db.transaction(async trx => {
        const query = async (text, values) => ({ rows: await trx.query(text, values) })
        const members = await query(
          'SELECT u.id FROM users u JOIN user_orgs uo ON uo.user_id = u.id '
            + 'WHERE u.id = $1 AND uo.org_id = $2 AND u.is_active = true AND uo.is_active = true',
          [actor.userId, actor.orgId],
        )
        if (members.rows.length !== 1) throw new AttendanceTimezonePolicyError('ATTENDANCE_TIMEZONE_MEMBER_REQUIRED', 403)
        const store = createAttendanceTimezonePolicyStore({
          query, transaction: work => work(query), authorizeManage: async () => false,
        })
        if (employee) {
          const override = await store.readEmployeeOverride({
            orgId: actor.orgId, userId: req.params.userId, at: new Date(),
          })
          return { override }
        }
        const policy = await store.readPolicy({ orgId: actor.orgId })
        const systemDefault = await store.readDefault({ orgId: actor.orgId })
        return { ...policy, systemDefault }
      })
      res.json({ ok: true, data })
    } catch (error) {
      const known = error instanceof AttendanceTimezonePolicyError
      res.status(known ? error.status : 503).json({
        ok: false,
        error: { code: known ? error.code : 'ATTENDANCE_TIMEZONE_STORE_UNAVAILABLE' },
      })
    }
  }

  function invalid() { throw new AttendanceTimezonePolicyError('ATTENDANCE_TIMEZONE_INVALID_INPUT', 400) }
  function fields(body, required) {
    if (!body || typeof body !== 'object' || Array.isArray(body)
      || required.some(key => !Object.hasOwn(body, key))
      || Object.keys(body).some(key => !required.includes(key))) invalid()
    return body
  }
  function revision(value, zero = false) {
    if (!Number.isSafeInteger(value) || value < (zero ? 0 : 1)) invalid()
    return value
  }
  function timestamp(value) {
    if (typeof value !== 'string') invalid()
    const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?(Z|[+-]\d{2}:\d{2})$/.exec(value)
    if (!match) invalid()
    const [year, month, day, hour, minute, second] = match.slice(1, 7).map(Number)
    const calendar = new Date(0)
    calendar.setUTCFullYear(year, month - 1, day)
    calendar.setUTCHours(hour, minute, second, 0)
    if (calendar.getUTCFullYear() !== year || calendar.getUTCMonth() !== month - 1
      || calendar.getUTCDate() !== day || calendar.getUTCHours() !== hour
      || calendar.getUTCMinutes() !== minute || calendar.getUTCSeconds() !== second) invalid()
    const date = new Date(value)
    if (!Number.isFinite(date.getTime())) invalid()
    return date
  }
  async function write(req, res, action) {
    const actor = resolveActor(req, res)
    if (!actor) return
    try {
      let input
      if (action === 'policy') {
        const body = fields(req.body, ['enabled', 'expectedVersion'])
        if (typeof body.enabled !== 'boolean') invalid()
        input = { enabled: body.enabled, expectedVersion: revision(body.expectedVersion, true) }
      } else if (action === 'create') {
        const body = fields(req.body, ['timezone', 'effectiveFrom', 'effectiveTo', 'expectedPolicyVersion'])
        input = { userId: req.params.userId, timezone: body.timezone,
          effectiveFrom: timestamp(body.effectiveFrom),
          effectiveTo: body.effectiveTo === null ? null : timestamp(body.effectiveTo),
          expectedPolicyVersion: revision(body.expectedPolicyVersion, true) }
      } else {
        const body = fields(req.body, ['endAt', 'expectedVersion'])
        input = { userId: req.params.userId, referenceId: req.params.referenceId,
          endAt: timestamp(body.endAt), expectedVersion: revision(body.expectedVersion) }
      }
      if (typeof authorizeManage !== 'function' || typeof prepareTimezoneSourceChange !== 'function') {
        throw new AttendanceTimezonePolicyError('ATTENDANCE_TIMEZONE_WRITE_GUARD_UNAVAILABLE', 503)
      }
      const data = await db.transaction(async trx => {
        const query = async (text, values) => ({ rows: await trx.query(text, values) })
        const store = createAttendanceTimezonePolicyStore({
          query, transaction: work => work(query),
          authorizeManage: async authorization => {
            if (await authorizeManage({ ...authorization, trx }) !== true) return false
            // Enablement needs a valid organization fallback; disabling remains
            // available when that default is missing or invalid.
            if (action === 'policy' && input.enabled === true) {
              await store.readDefault({ orgId: actor.orgId })
            }
            return true
          },
          prepareTripSourceChange: source => prepareTimezoneSourceChange({
            ...source, trx, mutation: action === 'policy'
              ? { kind: 'policy', enabled: input.enabled, expectedVersion: input.expectedVersion }
              : action === 'create'
                ? { kind: 'employee_override_create', ...input }
                : { kind: 'employee_override_close', ...input },
          }),
        })
        const owned = { ...input, orgId: actor.orgId, actorId: actor.userId }
        return action === 'policy' ? store.setPolicy(owned)
          : action === 'create' ? store.createEmployeeOverride(owned) : store.closeEmployeeOverride(owned)
      })
      res.status(action === 'create' ? 201 : 200).json({ ok: true, data })
    } catch (error) {
      const known = error instanceof AttendanceTimezonePolicyError
      res.status(known ? error.status : 503).json({ ok: false,
        error: { code: known ? error.code : 'ATTENDANCE_TIMEZONE_STORE_UNAVAILABLE' } })
    }
  }

  async function preview(req, res) {
    const actor = resolveActor(req, res)
    if (!actor) return
    try {
      const body = fields(req.body, ['enabled', 'expectedVersion'])
      if (typeof body.enabled !== 'boolean') invalid()
      const input = { enabled: body.enabled, expectedVersion: revision(body.expectedVersion, true) }
      if (typeof authorizeManage !== 'function' || typeof previewTimezonePolicyChange !== 'function') {
        throw new AttendanceTimezonePolicyError('ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE', 503)
      }
      const data = await db.transaction(async trx => {
        // Read-only mode also rejects accidental DML in a trusted preview port.
        await trx.query('SET TRANSACTION READ ONLY')
        const query = async (text, values) => ({ rows: await trx.query(text, values) })
        if (await authorizeManage({ query, trx, orgId: actor.orgId, actorId: actor.userId }) !== true) {
          throw new AttendanceTimezonePolicyError('ATTENDANCE_TIMEZONE_FORBIDDEN', 403)
        }
        const result = await previewTimezonePolicyChange(trx, { orgId: actor.orgId, ...input })
        const keys = ['currentVersion', 'proposedEnabled', 'evaluatedUsers', 'affectedUsers', 'conflictingUsers', 'conflictCounts']
        const counts = ['startedContext', 'tripContext', 'invalidTargetContext']
        if (!result || typeof result !== 'object' || Array.isArray(result)
          || Object.keys(result).length !== keys.length || keys.some(key => !Object.hasOwn(result, key))
          || result.currentVersion !== input.expectedVersion || result.proposedEnabled !== input.enabled
          || !Number.isSafeInteger(result.evaluatedUsers) || result.evaluatedUsers < 0
          || ['affectedUsers', 'conflictingUsers'].some(key => !Number.isSafeInteger(result[key])
            || result[key] < 0 || result[key] > result.evaluatedUsers)
          || !result.conflictCounts || typeof result.conflictCounts !== 'object' || Array.isArray(result.conflictCounts)
          || Object.keys(result.conflictCounts).length !== counts.length
          || counts.some(key => !Number.isSafeInteger(result.conflictCounts[key])
            || result.conflictCounts[key] < 0 || result.conflictCounts[key] > result.evaluatedUsers)
          || counts.reduce((sum, key) => sum + result.conflictCounts[key], 0) !== result.conflictingUsers) {
          throw new AttendanceTimezonePolicyError('ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE', 503)
        }
        return result
      })
      res.json({ ok: true, data })
    } catch (error) {
      const known = error instanceof AttendanceTimezonePolicyError
        || (typeof HttpError === 'function' && error instanceof HttpError
          && /^[A-Z][A-Z0-9_]{1,95}$/.test(error.code)
          && [400, 403, 409, 422, 503].includes(error.status))
      res.status(known ? error.status : 503).json({ ok: false,
        error: { code: known ? error.code : 'ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE' } })
    }
  }

  async function previewDefaultRule(req, res) {
    // The body orgId is a legacy rule field. Preserve session, header and query checks.
    const actor = resolveActor(Object.create(req, { body: { value: undefined } }), res)
    if (!actor) return
    const parsed = ruleInput.safeParse(req.body)
    if (!parsed.success) return res.status(400).json({ ok: false, error: { code: 'VALIDATION_ERROR' } })
    const rule = parsed.data
    const mutation = { kind: 'default_rule_create', timezone: req.body.timezone }
    const { orgId, userId: actorId } = actor
    try {
      if (typeof authorizeManage !== 'function' || typeof prepareTimezoneSourceChange !== 'function') throw previewUnavailable()
      await db.transaction(async trx => {
        // A guard may translate a SQLSTATE into a domain refusal. An aborted PG transaction
        // cannot yield per-user counts, even if that was the very last verification.
        let sqlFailed = false
        const query = async (text, values) => {
          if (sqlFailed) throw previewUnavailable()
          try { return { rows: await trx.query(text, values) } }
          catch {
            sqlFailed = true
            throw previewUnavailable()
          }
        }
        await lockAttendanceTimezoneOrg(query, orgId)
        const lockAcquiredAt = Date.now()
        function assertWithinBudget() {
          if (Date.now() - lockAcquiredAt > previewBudgetMs) throw previewUnavailable()
        }
        if (await authorizeManage({ query, trx, orgId, actorId }) !== true) {
          throw new AttendanceTimezonePolicyError('ATTENDANCE_TIMEZONE_FORBIDDEN', 403)
        }
        const defaults = await query('SELECT id FROM attendance_rules WHERE org_id=$1 AND is_default=true', [orgId])
        if (!defaults.rows.length) throw previewUnavailable() // The PUT needs the separate recovery guard.
        const now = getOnlinePunchServerInstant()
        const members = await query(`SELECT uo.user_id FROM user_orgs uo JOIN users u ON u.id=uo.user_id
          WHERE uo.org_id=$1 AND uo.is_active=true AND u.is_active=true ORDER BY uo.user_id`, [orgId])
        const users = [...new Set(members.rows.map(row => String(row.user_id)))].sort()
        // The PUT's org-wide trip guard also reads unexpired arrangements owned by inactive members.
        const tripsOutsideMemberScan = await query(`SELECT 1 FROM attendance_business_trip_arrangements
          WHERE org_id=$1 AND effective_end_at > $2 AND start_at < effective_end_at
          AND NOT (user_id::text = ANY($3::text[])) LIMIT 1`, [orgId, now, users])
        if (tripsOutsideMemberScan.rows.length > 0) throw previewUnavailable()
        const result = { evaluatedUsers: users.length, conflictingUsers: 0,
          conflictCounts: { startedContext: 0, tripContext: 0, invalidTargetContext: 0 } }
        function countConflict(error) {
          const known = error instanceof AttendanceTimezonePolicyError || (typeof HttpError === 'function' && error instanceof HttpError)
          if (sqlFailed || !known || ![409, 422].includes(error.status)) throw previewUnavailable()
          result.conflictingUsers++
          if (error.code === 'ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT') result.conflictCounts.startedContext++
          else if (error.code?.startsWith('ATTENDANCE_TRIP_')) result.conflictCounts.tripContext++
          else result.conflictCounts.invalidTargetContext++
        }
        const verifications = []
        for (const userId of users) {
          assertWithinBudget()
          try {
            const verify = await prepareTimezoneSourceChange({ query, orgId, userIds: [userId], now, mutation })
            if (typeof verify !== 'function') throw previewUnavailable()
            verifications.push(verify)
          } catch (error) { countConflict(error) }
        }

        assertWithinBudget()
        await query(CLEAR_DEFAULT_SQL, [orgId])
        await query(INSERT_DEFAULT_SQL, [
          randomUUID(), orgId, rule.name, rule.timezone, rule.workStartTime, rule.workEndTime,
          rule.lateGraceMinutes, rule.earlyGraceMinutes, rule.severeLateThresholdMinutes,
          rule.absenceLateThresholdMinutes, rule.roundingMinutes, JSON.stringify(rule.workingDays),
        ])
        for (const verify of verifications) {
          assertWithinBudget()
          try { await verify() } catch (error) { countConflict(error) }
        }
        assertWithinBudget()
        if (sqlFailed || !defaultRuleImpact.safeParse(result).success) throw previewUnavailable()
        throw new DefaultRulePreviewRollback(result)
      })
      throw previewUnavailable()
    } catch (error) {
      if (error instanceof DefaultRulePreviewRollback) return res.json({ ok: true, data: error.result })
      const known = error instanceof AttendanceTimezonePolicyError || (typeof HttpError === 'function' && error instanceof HttpError)
      if (known && ((error.status === 403 && error.code === 'ATTENDANCE_TIMEZONE_FORBIDDEN')
        || ([409, 422].includes(error.status) && /^ATTENDANCE_(?:TIMEZONE|TRIP)_[A-Z0-9_]+$/.test(error.code)))) {
        return res.status(error.status).json({ ok: false, error: { code: error.code } })
      }
      return res.status(503).json({ ok: false, error: { code: 'ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE' } })
    }
  }

  // Display only. Calculation, rule, punch, lock, snapshot and fingerprint code must not read this list.
  function refuseDisplayTimezones(reason, status = 400) {
    throw new AttendanceTimezonePolicyError('ATTENDANCE_DISPLAY_TIMEZONES_' + reason, status)
  }
  function displayTimezonesInput(body) {
    const { timezones, expectedVersion } = fields(body, ['timezones', 'expectedVersion'])
    if (!Array.isArray(timezones) || timezones.some(zone => typeof zone !== 'string')) invalid()
    revision(expectedVersion, true)
    if (timezones.length > MAX_DISPLAY_TIMEZONES) refuseDisplayTimezones('TOO_MANY')
    if (!timezones.every(zone => isCityZone(zone))) refuseDisplayTimezones('INVALID_ZONE')
    const resolved = timezones.map(resolvedTimeZone)
    if (new Set(resolved).size !== resolved.length) refuseDisplayTimezones('DUPLICATE')
    return { timezones, expectedVersion, resolved }
  }
  async function displayTimezones(req, res, save) {
    const actor = resolveActor(req, res)
    if (!actor) return
    try {
      const input = save ? displayTimezonesInput(req.body) : null
      const data = await db.transaction(async trx => {
        const query = async (text, values) => ({ rows: await trx.query(text, values) })
        if (await authorizeManage({ query, trx, orgId: actor.orgId, actorId: actor.userId }) !== true) {
          throw new AttendanceTimezonePolicyError('ATTENDANCE_TIMEZONE_FORBIDDEN', 403)
        }
        if (!input) {
          const { rows: [row] } = await query(
            'SELECT timezones, version FROM attendance_display_timezones WHERE org_id = $1', [actor.orgId])
          return row ? { timezones: row.timezones, version: row.version } : { timezones: [], version: 0 }
        }
        const company = await query(
          'SELECT timezone FROM attendance_rules WHERE org_id = $1 AND is_default = true', [actor.orgId])
        if (company.rows.some(row => input.resolved.includes(resolvedTimeZone(row.timezone)))) {
          refuseDisplayTimezones('COMPANY_ZONE', 422)
        }
        const current = await query(
          'SELECT version FROM attendance_display_timezones WHERE org_id = $1', [actor.orgId])
        const saved = (current.rows[0]?.version ?? 0) === input.expectedVersion
          ? await query(SAVE_DISPLAY_TIMEZONES_SQL, [actor.orgId, input.timezones, actor.userId, input.expectedVersion])
          : { rows: [] }
        // No row: the list changed before or while this save ran, also when two first saves meet.
        if (saved.rows.length !== 1) throw new AttendanceTimezonePolicyError('ATTENDANCE_TIMEZONE_CONFIG_CHANGED', 409)
        return { timezones: saved.rows[0].timezones, version: saved.rows[0].version }
      })
      res.json({ ok: true, data })
    } catch (error) {
      const known = error instanceof AttendanceTimezonePolicyError
      const code = known ? error.code
        : error?.code === '42P01' ? 'DB_NOT_READY' : 'ATTENDANCE_TIMEZONE_STORE_UNAVAILABLE'
      res.status(known ? error.status : 503).json({ ok: false, error: { code } })
    }
  }

  addRoute('GET', '/api/attendance/timezone-policy',
    withPermission('attendance:admin', (req, res) => read(req, res, false)))
  addRoute('GET', '/api/attendance/timezone-policy/employees/:userId',
    withPermission('attendance:admin', (req, res) => read(req, res, true)))
  addRoute('POST', '/api/attendance/timezone-policy/preview',
    withPermission('attendance:admin', preview))
  addRoute('POST', '/api/attendance/timezone-policy/default-rule-preview',
    withPermission('attendance:admin', previewDefaultRule))
  addRoute('PUT', '/api/attendance/timezone-policy',
    withPermission('attendance:admin', (req, res) => write(req, res, 'policy')))
  addRoute('POST', '/api/attendance/timezone-policy/employees/:userId',
    withPermission('attendance:admin', (req, res) => write(req, res, 'create')))
  addRoute('POST', '/api/attendance/timezone-policy/employees/:userId/:referenceId/close',
    withPermission('attendance:admin', (req, res) => write(req, res, 'close')))
  addRoute('GET', '/api/attendance/display-timezones',
    withPermission('attendance:admin', (req, res) => displayTimezones(req, res, false)))
  addRoute('PUT', '/api/attendance/display-timezones',
    withPermission('attendance:admin', (req, res) => displayTimezones(req, res, true)))
}

// Display only. Calculation, rule, punch, lock, snapshot and fingerprint code must not read this list.
const MAX_DISPLAY_TIMEZONES = 3
const SAVE_DISPLAY_TIMEZONES_SQL = `INSERT INTO attendance_display_timezones (org_id, timezones, version, updated_by)
  VALUES ($1, $2::text[], 1, $3)
  ON CONFLICT (org_id) DO UPDATE SET timezones = EXCLUDED.timezones,
    version = attendance_display_timezones.version + 1,
    updated_by = EXCLUDED.updated_by, updated_at = now()
  WHERE attendance_display_timezones.version = $4
  RETURNING timezones, version`
const DISPLAY_TIMEZONES_READ_BUDGET_MS = 300
const CITY_ZONE = /^[A-Z][A-Za-z_-]*(?:\/[A-Z][A-Za-z0-9_+-]*)+$/

function resolvedTimeZone(zone) {
  try {
    return new Intl.DateTimeFormat('en-US', { timeZone: zone }).resolvedOptions().timeZone
  } catch { return null }
}

function isCityZone(zone) {
  if (!CITY_ZONE.test(zone) || /^(?:etc|systemv)\//i.test(zone)) return false
  const resolved = resolvedTimeZone(zone)
  // Same letters in another case (Asia/TOKYO) is not the IANA name.
  return resolved !== null && (resolved === zone || resolved.toLowerCase() !== zone.toLowerCase())
}

// The list for GET rules/me. A list that is empty, unreadable or late is []: a deliberate exception to
// "an optional-source failure is a 503", because that rule protects calculation sources and this is not one.
function createAttendanceDisplayTimezonesReader({ db, logger, budgetMsForTests }) {
  // A loaded CI database must not decide the result of a database test.
  const budgetMs = process.env.NODE_ENV === 'test'
    ? budgetMsForTests ?? 5000
    : DISPLAY_TIMEZONES_READ_BUDGET_MS
  let tablePresent = false
  // Reads that passed the budget and still hold, or wait for, a connection of the main pool.
  let overdue = 0
  async function load(orgId) {
    if (!tablePresent) {
      // Before the migration a missing table must not raise a database error on every rules/me read.
      const probe = await db.query("SELECT to_regclass('attendance_display_timezones') IS NOT NULL AS present", [])
      if (probe?.[0]?.present !== true) return []
      tablePresent = true
    }
    const rows = await db.query('SELECT timezones FROM attendance_display_timezones WHERE org_id = $1', [orgId])
    const timezones = rows?.[0]?.timezones
    return Array.isArray(timezones) ? timezones : []
  }
  return async function readAttendanceDisplayTimezones(orgId) {
    // The budget ends the wait, not the statement; only the pool's own timeouts end that. Until then no other
    // read starts, or a blocked table would take one connection after another from rules/me itself.
    if (overdue > 0) return []
    let timer
    const expired = new Promise(resolve => { timer = setTimeout(resolve, budgetMs, null) })
    // A failure is only logged, also one that arrives after the budget.
    const listed = load(orgId).catch(error => {
      if (error?.code === '42P01') tablePresent = false
      else logger.warn('Attendance display timezones read failed', { code: error?.code ?? null })
      return []
    })
    try {
      const result = await Promise.race([listed, expired])
      if (result === null) {
        overdue += 1
        void listed.then(() => { overdue -= 1 })
        logger.warn('Attendance display timezones read timed out')
      }
      return result ?? []
    } finally {
      clearTimeout(timer)
    }
  }
}

module.exports = { registerAttendanceTimezonePolicyRoutes, createAttendanceDisplayTimezonesReader }

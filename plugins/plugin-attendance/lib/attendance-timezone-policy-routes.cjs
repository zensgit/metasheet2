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
}

module.exports = { registerAttendanceTimezonePolicyRoutes }

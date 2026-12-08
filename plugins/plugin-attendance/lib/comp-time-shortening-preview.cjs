'use strict'

const FLAG = 'ATTENDANCE_COMP_TIME_SHORTENING_ENABLED'
const PREVIEW_PATH = '/api/attendance/requests/:id/comp-time-shortening-preview'

class CompTimeShorteningPreviewError extends Error {
  constructor(status, code) {
    super(code)
    this.status = status
    this.code = code
  }
}

const fail = (status, code) => { throw new CompTimeShorteningPreviewError(status, code) }
const enabled = () => process.env[FLAG] === 'true'
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value) ? value : null
const positiveMinutes = value => typeof value === 'number' && Number.isSafeInteger(value) && value > 0

function dateOnly(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return null
  const date = new Date(value + 'T00:00:00.000Z')
  return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value ? value : null
}

function instant(value) {
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null
  if (typeof value !== 'string') return null
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/.exec(value)
  if (!match || !dateOnly(match[1]) || Number(match[2]) > 23 || Number(match[3]) > 59 || Number(match[4] ?? 0) > 59) return null
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) ? parsed : null
}

function localDate(epoch, timezone) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-US', {
    timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(epoch)).map(part => [part.type, part.value]))
  return [parts.year, parts.month, parts.day].join('-')
}

function eligibleRequest(request, actor) {
  return object(request) && actor?.userId && actor?.orgId
    && request.user_id === actor.userId && request.org_id === actor.orgId
    && request.status === 'approved' && request.request_type === 'leave'
    && object(object(request.metadata)?.leaveType)?.code === 'comp_time'
}

// This checks an already stored context; it never resolves today's mutable rules
// or invents a timezone for an old request that has no frozen context.
function frozenWindow(request, context, workDate) {
  const target = object(context)
  const start = instant(target?.window?.startAt), end = instant(target?.window?.endAt)
  if (!target || target.orgId !== request.org_id || target.userId !== request.user_id || target.workDate !== workDate
    || typeof target.timezone !== 'string' || target.rule?.timezone !== target.timezone
    || typeof target.contextFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(target.contextFingerprint)
    || typeof target.isWorkingDay !== 'boolean' || start === null || end === null || end <= start) {
    fail(409, 'COMP_TIME_SHORTENING_CONTEXT_UNSUPPORTED')
  }
  try {
    if (!target.timezone || target.timezone !== target.timezone.trim() || /^[+-]/.test(target.timezone)
      || localDate(start, target.timezone) !== workDate || localDate(end, target.timezone) !== workDate) {
      fail(409, 'COMP_TIME_SHORTENING_CONTEXT_UNSUPPORTED')
    }
  } catch { fail(409, 'COMP_TIME_SHORTENING_CONTEXT_UNSUPPORTED') }
  return { start, end, timezone: target.timezone }
}

function buildCompTimeShorteningPreview({ request, actor, minutes }) {
  if (!request || request.user_id !== actor?.userId || request.org_id !== actor?.orgId) fail(404, 'NOT_FOUND')
  if (!eligibleRequest(request, actor)) fail(409, 'COMP_TIME_SHORTENING_REQUEST_UNSUPPORTED')
  if (!positiveMinutes(minutes)) fail(422, 'COMP_TIME_SHORTENING_MINUTES_INVALID')
  const metadata = object(request.metadata)
  const originalMinutes = metadata.minutes
  const workDate = dateOnly(request.work_date)
  if (!workDate || !positiveMinutes(originalMinutes)) fail(409, 'COMP_TIME_SHORTENING_SOURCE_INCONSISTENT')
  if (minutes >= originalMinutes) fail(422, 'COMP_TIME_SHORTENING_NOT_SHORTER')
  const noStart = request.requested_in_at === null || request.requested_in_at === undefined
  const noEnd = request.requested_out_at === null || request.requested_out_at === undefined
  const context = metadata.timezoneContextV1
  const window = context === undefined ? null : frozenWindow(request, context, workDate)
  let start = null, end = null, proposedEnd = null
  let mode = 'minutes_only'
  if (!noStart || !noEnd) {
    start = instant(request.requested_in_at)
    end = instant(request.requested_out_at)
    if (noStart || noEnd || start === null || end === null || end <= start || (end - start) / 60000 !== originalMinutes) {
      fail(409, 'COMP_TIME_SHORTENING_SOURCE_INCONSISTENT')
    }
    if (!window) fail(409, 'COMP_TIME_SHORTENING_CONTEXT_REQUIRED')
    if (start < window.start || end > window.end
      || localDate(start, window.timezone) !== workDate || localDate(end, window.timezone) !== workDate) {
      fail(409, 'COMP_TIME_SHORTENING_CONTEXT_UNSUPPORTED')
    }
    proposedEnd = start + minutes * 60000
    mode = 'time_range'
  }
  return {
    requestId: request.id, workDate, mode,
    original: { minutes: originalMinutes, requestedInAt: start === null ? null : new Date(start).toISOString(), requestedOutAt: end === null ? null : new Date(end).toISOString() },
    proposed: { minutes, requestedInAt: start === null ? null : new Date(start).toISOString(), requestedOutAt: proposedEnd === null ? null : new Date(proposedEnd).toISOString() },
    reductionMinutes: originalMinutes - minutes,
    balanceEffect: 'not_calculated', readOnly: true, submittable: false,
  }
}

async function hasActiveMembership(db, actor) {
  const rows = await db.query(`SELECT 1 FROM users u JOIN user_orgs uo ON uo.user_id = u.id
    WHERE u.id = $1 AND u.is_active = TRUE AND uo.org_id = $2 AND uo.is_active = TRUE`, [actor.userId, actor.orgId])
  return rows.length === 1
}

async function readCompTimeShorteningPreviewEnabled(db, request, actor) {
  if (!enabled() || !eligibleRequest(request, actor)) return false
  try { return await hasActiveMembership(db, actor) } catch { return false }
}

function registerCompTimeShorteningPreviewRoutes(context, deps) {
  const reject = (res, status, code) => res.status(status).json({ ok: false, error: { code, message: code } })
  const protectedHandler = deps.withPermission('attendance:read', async (req, res) => {
    const actor = deps.resolveActor(req, res)
    if (!actor) return
    if (deps.getTokenSubject(req) !== actor.userId) return reject(res, 403, 'FORBIDDEN')
    const id = req.params?.id
    const body = object(req.body)
    if (typeof id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i.test(id)
      || !body || Object.keys(body).length !== 1 || !Object.hasOwn(body, 'minutes')) {
      return reject(res, 400, 'COMP_TIME_SHORTENING_INPUT_INVALID')
    }
    if (!positiveMinutes(body.minutes)) return reject(res, 422, 'COMP_TIME_SHORTENING_MINUTES_INVALID')
    try {
      const rows = await deps.db.query(`SELECT ar.id, ar.org_id, ar.user_id, ar.status, ar.request_type,
        to_char(ar.work_date, 'YYYY-MM-DD') AS work_date, ar.requested_in_at, ar.requested_out_at, ar.metadata
        FROM attendance_requests ar JOIN user_orgs uo
          ON uo.user_id = ar.user_id AND uo.org_id = ar.org_id AND uo.is_active = TRUE
        JOIN users u ON u.id = ar.user_id AND u.is_active = TRUE
        WHERE ar.id = $1::uuid AND ar.org_id = $2 AND ar.user_id = $3`, [id, actor.orgId, actor.userId])
      if (rows.length !== 1) return reject(res, 404, 'NOT_FOUND')
      const data = buildCompTimeShorteningPreview({ request: rows[0], actor, minutes: body.minutes })
      return res.json({ ok: true, data })
    } catch (error) {
      if (error instanceof CompTimeShorteningPreviewError) return reject(res, error.status, error.code)
      return reject(res, 503, 'COMP_TIME_SHORTENING_UNAVAILABLE')
    }
  })
  context.api.http.addRoute('POST', PREVIEW_PATH, (req, res) => {
    if (!enabled()) return reject(res, 404, 'NOT_FOUND')
    return protectedHandler(req, res)
  })
}

module.exports = {
  FLAG, PREVIEW_PATH, CompTimeShorteningPreviewError, buildCompTimeShorteningPreview,
  readCompTimeShorteningPreviewEnabled, registerCompTimeShorteningPreviewRoutes,
}

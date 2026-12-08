'use strict'

const { z } = require('zod')
const service = require('./comp-time-shortening-service.cjs')
const base = '/api/attendance/requests/:id/comp-time-shortening'
const { writeEnabled: enabled } = require('./comp-time-shortening-flags.cjs')
const uuid = z.string().uuid()
const minutes = z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const launch = z.object({ minutes, expectedMinutes: minutes, operationId: uuid }).strict()
const decide = z.object({
  decision: z.enum(['approve', 'reject']), fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  comment: z.string().trim().max(500).optional(), operationId: uuid,
}).strict().refine(input => input.decision !== 'reject' || Boolean(input.comment))
const failure = (res, status, code) => res.status(status).json({ ok: false, error: { code } })

function registerShorteningRoutes(context, { db, withPermission, resolveActor, getTokenSubject, writeDatabase }) {
  function register(method, path, permission, schema, handler, success) {
    const route = withPermission(permission, async (req, res) => {
      const actor = resolveActor(req, res)
      if (!actor) return
      if (getTokenSubject(req) !== actor.userId) return failure(res, 403, 'FORBIDDEN')
      const requestId = req.params.id
      const roundId = req.params.roundId
      const parsed = schema?.safeParse(req.body)
      if (!uuid.safeParse(requestId).success || (handler === service.decideShortening && !uuid.safeParse(roundId).success)
        || parsed?.success === false) return failure(res, 400, 'COMP_TIME_SHORTENING_INPUT_INVALID')
      try {
        const input = { ...parsed?.data, requestId, roundId, orgId: actor.orgId, userId: actor.userId }
        const data = await handler(schema ? writeDatabase(input) : db, input)
        return res.status(success).json({ ok: true, data })
      } catch (err) {
        if ([400, 403, 404, 409, 422].includes(err?.status) && /^(?:COMP_TIME_SHORTENING_[A-Z_]+|FORBIDDEN|NOT_FOUND)$/.test(err.code)) {
          return failure(res, err.status, err.code)
        }
        return failure(res, 503, 'COMP_TIME_SHORTENING_UNAVAILABLE')
      }
    })
    context.api.http.addRoute(method, path, (req, res) => enabled() ? route(req, res) : failure(res, 404, 'NOT_FOUND'))
  }
  register('GET', base, 'attendance:read', null, service.readShortening, 200)
  register('POST', base, 'attendance:write', launch, service.launchShortening, 201)
  register('POST', base + '/:roundId/decision', 'attendance:read', decide, service.decideShortening, 200)
}

async function canOpenShortening(db, row, actor) {
  if (!enabled() || !actor.userId || !actor.orgId || row.org_id !== actor.orgId
    || row.status !== 'approved' || row.request_type !== 'leave' || row.metadata?.leaveType?.code !== 'comp_time') return false
  try {
    const state = await service.readShortening(db, { ...actor, requestId: row.id })
    return state.canSubmit || Boolean(state.round)
  } catch { return false }
}

async function checkShorteningDay(trx, request, { runtime, loadAttendanceRecordForUpdate, HttpError }) {
  const target = request.metadata?.timezoneContextV1
  if (!target?.contextFingerprint) throw new HttpError(409, 'COMP_TIME_SHORTENING_CONTEXT_REQUIRED', 'COMP_TIME_SHORTENING_CONTEXT_REQUIRED')
  const orgId = request.org_id
  const identity = { orgId, userId: request.user_id, workDate: request.work_date }
  const current = await runtime.prepareRelatedRecordContext(trx, {
    ...identity, expectedContextFingerprint: target.contextFingerprint,
  })
  const existingRow = await loadAttendanceRecordForUpdate(trx, identity)
  if (!existingRow) throw new HttpError(409, 'COMP_TIME_SHORTENING_RECORD_MISSING', 'COMP_TIME_SHORTENING_RECORD_MISSING')
  if (existingRow.current_calculation_id || (existingRow.projection_owner && existingRow.projection_owner !== 'legacy_untracked')) {
    throw new HttpError(409, 'COMP_TIME_SHORTENING_VERSIONED_DAY', 'COMP_TIME_SHORTENING_VERSIONED_DAY')
  }
  return { current, identity, existingRow }
}

async function projectEffectiveDay(trx, request, projection) {
  const { runtime, loadApprovedMinutes, upsertAttendanceRecord } = projection
  const { current, identity, existingRow } = await checkShorteningDay(trx, request, projection)
  const totals = await loadApprovedMinutes(trx, identity.orgId, identity.userId, identity.workDate)
  const adjusted = totals.leaveMinutes > 0 || totals.overtimeMinutes > 0
  await upsertAttendanceRecord({
    ...identity, timezone: current.rule.timezone, rule: current.rule, isWorkday: current.isWorkingDay,
    mode: 'merge', statusOverride: current.isWorkingDay ? (adjusted ? 'adjusted' : undefined) : 'off',
    updateFirstInAt: null, updateLastOutAt: null, ...totals, existingRow, client: trx,
  })
  await runtime.bindRelatedRecordContext(trx)
}

async function hasEffectiveRevision(trx, request) {
  const marker = request.metadata?.compTimeShorteningEffectiveRevisionId
  if (!uuid.safeParse(marker).success || request.metadata?.leaveType?.code !== 'comp_time') return false
  const rows = await trx.query(`SELECT rev.id FROM attendance_document_revisions rev
    JOIN approval_rounds r ON r.id=rev.round_id AND r.kind='comp_time_shorten' AND r.outcome='applied'
    WHERE rev.id=$1 AND rev.org_id=$2 AND rev.request_id=$3 AND rev.revision_kind='comp_time_shortening'
      AND rev.is_effective AND rev.status='applied' AND rev.content_snapshot->>'minutes'=$4
      AND r.document_id=$5 FOR SHARE OF rev`,
  [marker, request.org_id, request.id, String(request.metadata.minutes), request.approval_instance_id])
  if (rows.length !== 1) throw Object.assign(new Error('COMP_TIME_SHORTENING_SOURCE_CHANGED'), { status: 409, code: 'COMP_TIME_SHORTENING_SOURCE_CHANGED' })
  return true
}

function createWriteDatabase({ db, port, projection, HttpError }) {
  return input => ({
    query: db.query.bind(db),
    transactionWithRolloutLock: (orgId, _mode, run) => db.transaction(async trx => {
      const posture = await port.resolveOrgSegmentCalculationPosture(trx, orgId)
      if (!['shadow', 'legacy'].includes(posture.effectiveState)) {
        throw new HttpError(409, 'COMP_TIME_SHORTENING_POSTURE_UNSUPPORTED', 'COMP_TIME_SHORTENING_POSTURE_UNSUPPORTED')
      }
      // Take timezone locks above workflow/ledger row locks, as for a normal leave decision.
      const [owner] = await trx.query('SELECT user_id FROM attendance_requests WHERE org_id=$1 AND id=$2', [orgId, input.requestId])
      if (owner) await port.acquireTimezoneRuntimeLocks(trx, { orgId, userId: owner.user_id, mode: 'shared' })
      return run({
        query: trx.query.bind(trx),
        checkShorteningDay: request => checkShorteningDay(trx, request, projection),
        applyShorteningProjection: async request => {
          try {
            await port.appendRequestCalculationSnapshotOnApprovedRevision({
              client: trx, orgId, requestId: request.id, subjectUserId: request.user_id, actorUserId: input.userId,
              revisionId: request.metadata.compTimeShorteningEffectiveRevisionId,
            })
          } catch (error) {
            if (error?.statusCode === 409) throw new HttpError(409, 'COMP_TIME_SHORTENING_SOURCE_CHANGED', 'COMP_TIME_SHORTENING_SOURCE_CHANGED')
            throw error
          }
          return projectEffectiveDay(trx, request, projection)
        },
      })
    }),
  })
}

module.exports = { enabled, registerShorteningRoutes, canOpenShortening, createWriteDatabase, hasEffectiveRevision, projectEffectiveDay }

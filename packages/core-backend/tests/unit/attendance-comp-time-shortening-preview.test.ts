import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import express, { type Request, type RequestHandler, type Response } from 'express'
import supertest from 'supertest'

const require = createRequire(import.meta.url)
const {
  buildCompTimeShorteningPreview: preview,
  readCompTimeShorteningPreviewEnabled: discovery,
  registerCompTimeShorteningPreviewRoutes: register,
} = require('../../../../plugins/plugin-attendance/lib/comp-time-shortening-preview.cjs')
const flag = 'ATTENDANCE_COMP_TIME_SHORTENING_ENABLED'
const id = '00000000-0000-4000-8000-000000000001'
const actor = { userId: 'employee-a', orgId: 'org-a' }
function source(extra: Record<string, unknown> = {}) {
  return { id, org_id: 'org-a', user_id: 'employee-a', status: 'approved', request_type: 'leave', work_date: '2031-06-12',
    requested_in_at: null, requested_out_at: null, metadata: { minutes: 120, leaveType: { code: 'comp_time' } }, ...extra }
}
function frozen(extra: Record<string, unknown> = {}) {
  return { orgId: 'org-a', userId: 'employee-a', workDate: '2031-06-12', timezone: 'Asia/Shanghai',
    rule: { timezone: 'Asia/Shanghai' }, contextFingerprint: 'a'.repeat(64), isWorkingDay: true,
    window: { startAt: '2031-06-12T01:00:00Z', endAt: '2031-06-12T10:00:00Z' }, ...extra }
}
function range(extra: Record<string, unknown> = {}) {
  return source({ requested_in_at: new Date('2031-06-12T01:00:00Z'), requested_out_at: new Date('2031-06-12T03:00:00Z'),
    metadata: { minutes: 120, leaveType: { code: 'comp_time' }, timezoneContextV1: frozen() }, ...extra })
}
const errorBody = (code: string) => ({ ok: false, error: { code, message: code } })
beforeEach(() => vi.stubEnv(flag, 'true'))
afterEach(() => vi.unstubAllEnvs())

describe('approved compensatory-leave shortening content preview', () => {
  it('previews a minutes-only reduction without inventing times or promising returned balance', () => {
    const request = source(), before = structuredClone(request)
    expect(preview({ request, actor, minutes: 60 })).toEqual({
      requestId: id, workDate: '2031-06-12', mode: 'minutes_only',
      original: { minutes: 120, requestedInAt: null, requestedOutAt: null },
      proposed: { minutes: 60, requestedInAt: null, requestedOutAt: null },
      reductionMinutes: 60, balanceEffect: 'not_calculated', readOnly: true, submittable: false,
    })
    expect(request).toEqual(before)
  })
  it('keeps a time-range start fixed and derives only its shorter end from consistent frozen facts', () => {
    const request = range(), before = structuredClone(request)
    expect(preview({ request, actor, minutes: 45 })).toEqual({
      requestId: id, workDate: '2031-06-12', mode: 'time_range',
      original: { minutes: 120, requestedInAt: '2031-06-12T01:00:00.000Z', requestedOutAt: '2031-06-12T03:00:00.000Z' },
      proposed: { minutes: 45, requestedInAt: '2031-06-12T01:00:00.000Z', requestedOutAt: '2031-06-12T01:45:00.000Z' },
      reductionMinutes: 75, balanceEffect: 'not_calculated', readOnly: true, submittable: false,
    })
    expect(request).toEqual(before)
  })
  it.each([0, -1, 0.5, '60', true, null, undefined, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])('rejects nonpositive or noninteger input %s', minutes => {
    expect(() => preview({ request: source(), actor, minutes })).toThrow('COMP_TIME_SHORTENING_MINUTES_INVALID')
  })
  it.each([120, 121])('rejects a quantity that does not shorten the original (%s)', minutes => {
    expect(() => preview({ request: source(), actor, minutes })).toThrow('COMP_TIME_SHORTENING_NOT_SHORTER')
  })
  it.each(['pending', 'rejected', 'cancelled', 'unknown'])('requires approved status rather than silently interpreting %s', status => {
    expect(() => preview({ request: source({ status }), actor, minutes: 60 })).toThrow('COMP_TIME_SHORTENING_REQUEST_UNSUPPORTED')
  })
  it.each(['annual', 'unknown', 'COMP_TIME'])('rejects a different or invalid leave kind %s', code => {
    expect(() => preview({ request: source({ metadata: { minutes: 120, leaveType: { code } } }), actor, minutes: 60 })).toThrow('COMP_TIME_SHORTENING_REQUEST_UNSUPPORTED')
  })
  it.each(['overtime', 'unknown'])('rejects a different or invalid request type %s', request_type => {
    expect(() => preview({ request: source({ request_type }), actor, minutes: 60 })).toThrow('COMP_TIME_SHORTENING_REQUEST_UNSUPPORTED')
  })
  it.each([{ user_id: 'other-employee' }, { org_id: 'org-b' }])('does not permit another owner or organization %j', extra => {
    expect(() => preview({ request: source(extra), actor, minutes: 60 })).toThrow('NOT_FOUND')
  })
  it.each([
    { metadata: { minutes: '120', leaveType: { code: 'comp_time' } } },
    { metadata: { minutes: 120.5, leaveType: { code: 'comp_time' } } },
    { work_date: '2031-02-30' }, { requested_in_at: '2031-06-12T01:00:00Z' },
    { requested_in_at: 'not-an-instant', requested_out_at: '2031-06-12T03:00:00Z' },
    { requested_in_at: '2031-06-12T01:00:00', requested_out_at: '2031-06-12T03:00:00Z' },
    { requested_in_at: '2031-06-12T01:00:00Z', requested_out_at: '2031-06-12T02:59:00Z' },
    { requested_in_at: '2031-06-12T03:00:00Z', requested_out_at: '2031-06-12T01:00:00Z' },
  ])('refuses ambiguous source facts without repairing them %j', extra => {
    expect(() => preview({ request: source(extra), actor, minutes: 60 })).toThrow('COMP_TIME_SHORTENING_SOURCE_INCONSISTENT')
  })
  it('does not use current rules or browser timezone when an interval has no frozen context', () => {
    expect(() => preview({ request: range({ metadata: { minutes: 120, leaveType: { code: 'comp_time' } } }), actor, minutes: 60 })).toThrow('COMP_TIME_SHORTENING_CONTEXT_REQUIRED')
  })
  it('does not reinterpret explicitly counted leave minutes as elapsed time in a frozen range', () => {
    const request = range({ requested_out_at: new Date('2031-06-12T04:00:00Z') })
    expect(() => preview({ request, actor, minutes: 60 })).toThrow('COMP_TIME_SHORTENING_SOURCE_INCONSISTENT')
  })
  it.each([
    { orgId: 'org-b' }, { userId: 'other-employee' }, { workDate: '2031-06-13' },
    { timezone: 'invalid' }, { rule: { timezone: 'UTC' } }, { contextFingerprint: 'bad' }, { isWorkingDay: 'true' },
    { window: { startAt: '2031-06-12T01:00:00Z', endAt: '2031-06-11T22:00:00Z' } },
    { window: { startAt: '2031-06-12T14:00:00Z', endAt: '2031-06-12T22:00:00Z' } },
    { window: { startAt: '2031-06-12T01:30:00Z', endAt: '2031-06-12T10:00:00Z' } },
  ])('refuses a mismatched or cross-date frozen context %j', extra => {
    const request = range({ metadata: { minutes: 120, leaveType: { code: 'comp_time' }, timezoneContextV1: frozen(extra) } })
    expect(() => preview({ request, actor, minutes: 60 })).toThrow('COMP_TIME_SHORTENING_CONTEXT_UNSUPPORTED')
  })
  it('also refuses an explicitly inconsistent frozen context on a minutes-only source', () => {
    const request = source({ metadata: { minutes: 120, leaveType: { code: 'comp_time' }, timezoneContextV1: frozen({ workDate: '2031-06-13' }) } })
    expect(() => preview({ request, actor, minutes: 60 })).toThrow('COMP_TIME_SHORTENING_CONTEXT_UNSUPPORTED')
  })
})

function apiFixture() {
  const app = express()
  app.use(express.json())
  let rows = [source()]
  let permission = true
  let principal = { ...actor }
  let tokenSubject = actor.userId
  const db = { query: vi.fn(async (_sql: string, _params: unknown[]) => rows) }
  register({ api: { http: { addRoute: (method: string, path: string, handler: RequestHandler) => {
    expect(method).toBe('POST')
    expect(path).toBe('/api/attendance/requests/:id/comp-time-shortening-preview')
    app.post(path, handler)
  } } } }, {
    db,
    withPermission: (code: string, handler: RequestHandler) => {
      expect(code).toBe('attendance:read')
      return ((req: Request, res: Response, next) => permission ? handler(req, res, next) : res.status(403).json(errorBody('FORBIDDEN'))) as RequestHandler
    },
    resolveActor: (_req: Request, _res: Response) => principal,
    getTokenSubject: () => tokenSubject,
  })
  return { app, db, setRows: (value: typeof rows) => { rows = value }, deny: () => { permission = false },
    actor: (value: typeof principal) => { principal = value }, subject: (value: string) => { tokenSubject = value } }
}

describe('read-only shortening preview HTTP registration', () => {
  it.each([undefined, '', 'false', 'TRUE', '1', ' true ', 'True'])('keeps the new route unavailable and does no lookup for flag %s', async value => {
    vi.stubEnv(flag, value)
    const { app, db } = apiFixture()
    const response = await supertest(app).post('/api/attendance/requests/' + id + '/comp-time-shortening-preview').send({ minutes: 60 })
    expect(response.status).toBe(404); expect(response.body).toEqual(errorBody('NOT_FOUND'))
    expect(db.query).not.toHaveBeenCalled()
  })
  it('reads only a self-owned active-membership row in the signed organization and never invokes a writer', async () => {
    const { app, db } = apiFixture()
    const response = await supertest(app).post('/api/attendance/requests/' + id + '/comp-time-shortening-preview').send({ minutes: 60 })
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ ok: true, data: preview({ request: source(), actor, minutes: 60 }) })
    expect(db.query).toHaveBeenCalledOnce()
    const [sql, params] = db.query.mock.calls[0]
    expect(params).toEqual([id, 'org-a', 'employee-a'])
    expect(sql).toContain('ar.id = $1::uuid AND ar.org_id = $2 AND ar.user_id = $3')
    expect(sql).toContain('uo.is_active = TRUE')
    expect(sql).toContain('u.is_active = TRUE')
    expect(sql.trim()).toMatch(/^SELECT /)
    expect(sql).not.toMatch(/\b(INSERT|UPDATE|DELETE|FOR UPDATE)\b/)
  })
  it('keeps read permission effective even for the feature-enabled route', async () => {
    const { app, db, deny } = apiFixture(); deny()
    const response = await supertest(app).post('/api/attendance/requests/' + id + '/comp-time-shortening-preview').send({ minutes: 60 })
    expect(response.status).toBe(403); expect(response.body).toEqual(errorBody('FORBIDDEN'))
    expect(db.query).not.toHaveBeenCalled()
  })
  it('refuses an actor different from the signed token subject before reading data', async () => {
    const { app, db, subject } = apiFixture(); subject('other-employee')
    const response = await supertest(app).post('/api/attendance/requests/' + id + '/comp-time-shortening-preview').send({ minutes: 60 })
    expect(response.status).toBe(403); expect(response.body).toEqual(errorBody('FORBIDDEN'))
    expect(db.query).not.toHaveBeenCalled()
  })
  it.each([{ minutes: 60, workDate: '2031-06-13' }, { minutes: 60, requestedInAt: '2031-06-12T02:00:00Z' },
    { minutes: 60, orgId: 'org-b' }, { minutes: 60, operationId: id }, {}])('does not accept a date, start, organization or write command in the body %j', async body => {
    const { app, db } = apiFixture()
    const response = await supertest(app).post('/api/attendance/requests/' + id + '/comp-time-shortening-preview').send(body)
    expect(response.status).toBe(400); expect(response.body).toEqual(errorBody('COMP_TIME_SHORTENING_INPUT_INVALID'))
    expect(db.query).not.toHaveBeenCalled()
  })
  it.each([0, '60', 60.5])('returns exact 422 for invalid minutes %s', async minutes => {
    const { app, db } = apiFixture()
    const response = await supertest(app).post('/api/attendance/requests/' + id + '/comp-time-shortening-preview').send({ minutes })
    expect(response.status).toBe(422); expect(response.body).toEqual(errorBody('COMP_TIME_SHORTENING_MINUTES_INVALID'))
    expect(db.query).not.toHaveBeenCalled()
  })
  it.each([{ rows: [] }, { rows: [source({ org_id: 'org-b' })] }, { rows: [source({ user_id: 'other-employee' })] }])('returns the same not-found shape for absent, inactive or mismatched rows', async ({ rows }) => {
    const fixture = apiFixture(); fixture.setRows(rows)
    const response = await supertest(fixture.app).post('/api/attendance/requests/' + id + '/comp-time-shortening-preview').send({ minutes: 60 })
    expect(response.status).toBe(404); expect(response.body).toEqual(errorBody('NOT_FOUND'))
  })
  it('returns a values-free service-unavailable response for infrastructure faults', async () => {
    const { app, db } = apiFixture(); db.query.mockRejectedValueOnce(new Error('private-database-value'))
    const response = await supertest(app).post('/api/attendance/requests/' + id + '/comp-time-shortening-preview').send({ minutes: 60 })
    expect(response.status).toBe(503); expect(response.body).toEqual(errorBody('COMP_TIME_SHORTENING_UNAVAILABLE'))
  })
  it('returns the explicit unsupported-state conflict for an otherwise owned pending request', async () => {
    const fixture = apiFixture(); fixture.setRows([source({ status: 'pending' })])
    const response = await supertest(fixture.app).post('/api/attendance/requests/' + id + '/comp-time-shortening-preview').send({ minutes: 60 })
    expect(response.status).toBe(409); expect(response.body).toEqual(errorBody('COMP_TIME_SHORTENING_REQUEST_UNSUPPORTED'))
  })
  it('does not accept a mismatched organization even if a caller holds read permission there', async () => {
    const fixture = apiFixture(); fixture.actor({ ...actor, orgId: 'org-b' })
    const response = await supertest(fixture.app).post('/api/attendance/requests/' + id + '/comp-time-shortening-preview').send({ minutes: 60 })
    expect(response.status).toBe(404); expect(response.body).toEqual(errorBody('NOT_FOUND'))
    expect(fixture.db.query.mock.calls[0][1]).toEqual([id, 'org-b', 'employee-a'])
  })
})

describe('optional original-detail feature discovery', () => {
  it('signals only an enabled self-owned approved compensatory leave with current active membership', async () => {
    const db = { query: vi.fn(async () => [{}]) }
    expect(await discovery(db, source(), actor)).toBe(true)
    expect(db.query.mock.calls[0]).toEqual([expect.stringContaining('uo.is_active = TRUE'), ['employee-a', 'org-a']])
  })
  it.each([source({ user_id: 'other-employee' }), source({ org_id: 'org-b' }), source({ status: 'pending' }),
    source({ metadata: { minutes: 120, leaveType: { code: 'annual' } } })])('does not advertise the entry to another owner, org, status or leave kind', async request => {
    const db = { query: vi.fn(async () => [{}]) }
    expect(await discovery(db, request, actor)).toBe(false); expect(db.query).not.toHaveBeenCalled()
  })
  it('keeps the disabled GET behavior without a new database lookup or response field', async () => {
    vi.stubEnv(flag, 'false')
    const db = { query: vi.fn(async () => [{}]) }
    expect(await discovery(db, source(), actor)).toBe(false); expect(db.query).not.toHaveBeenCalled()
  })
  it('does not advertise an entry when active membership is absent or cannot be established', async () => {
    const db = { query: vi.fn(async () => []) }
    expect(await discovery(db, source(), actor)).toBe(false)
    db.query.mockRejectedValueOnce(new Error('private-source-value'))
    expect(await discovery(db, source(), actor)).toBe(false)
  })
})

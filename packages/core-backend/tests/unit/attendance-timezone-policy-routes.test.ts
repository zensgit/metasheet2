import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { validateAttendanceIanaTimezoneV1, resolveAttendanceLocalWallTimeV1 } from '../../src/attendance/w4c1-strict-time'

const require = createRequire(import.meta.url)
type Request = { params: { userId?: string, referenceId?: string }, allowed?: boolean, body?: unknown }
type Response = { status: (status: number) => Response, json: (body: unknown) => void }
type Handler = (req: Request, res: Response) => Promise<void>
const { registerAttendanceTimezonePolicyRoutes: register, createAttendanceDisplayTimezonesReader: createReader } = require(
  '../../../../plugins/plugin-attendance/lib/attendance-timezone-policy-routes.cjs',
)
const defaultRow = { id: 'rule-a', timezone: 'Asia/Tokyo', timezone_version: 3 }

function fixture(responses: unknown[][], actor: { orgId: string, userId: string } | null = { orgId: 'org-a', userId: 'admin-a' }, ports: Record<string, unknown> = {}) {
  const routes = new Map<string, Handler>()
  const query = vi.fn()
  for (const rows of responses) query.mockResolvedValueOnce(rows)
  const rolledBack = vi.fn()
  const transaction = vi.fn(async (work: (trx: { query: typeof query }) => Promise<unknown>) => {
    try { return await work({ query }) }
    catch (error) {
      rolledBack(error)
      throw error
    }
  })
  const permissions: string[] = []
  register({
    addRoute: (method: string, path: string, handler: Handler) => routes.set(method + ' ' + path, handler),
    withPermission: (permission: string, handler: Handler) => {
      permissions.push(permission)
      return async (req: Request, res: Response) => {
        if (!req.allowed) { res.status(403).json({ ok: false, error: { code: 'FORBIDDEN' } }); return }
        await handler(req, res)
      }
    },
    resolveActor: () => actor,
    db: { transaction },
    ...ports,
  })
  async function run(employee = false, allowed = true) {
    const result = { status: 200, body: undefined as unknown }
    const res: Response = {
      status: status => { result.status = status; return res },
      json: body => { result.body = body },
    }
    const path = employee ? '/api/attendance/timezone-policy/employees/:userId' : '/api/attendance/timezone-policy'
    await routes.get('GET ' + path)!({ params: { userId: 'employee-a' }, allowed }, res)
    return result
  }
  async function runWrite(path: string, body: unknown, allowed = true) {
    const result = { status: 200, body: undefined as unknown }
    const res: Response = { status: status => { result.status = status; return res }, json: body => { result.body = body } }
    await routes.get(path)!({ params: { userId: 'employee-a', referenceId: 'override-a' }, body, allowed }, res)
    return result
  }
  return { routes, query, transaction, rolledBack, permissions, run, runWrite }
}

afterEach(() => { vi.useRealTimers() })

describe('attendance timezone administration read routes', () => {
  it('registers reads and guarded writes with attendance admin permission', () => {
    const f = fixture([])
    expect([...f.routes.keys()]).toEqual([
      'GET /api/attendance/timezone-policy',
      'GET /api/attendance/timezone-policy/employees/:userId',
      'POST /api/attendance/timezone-policy/preview',
      'POST /api/attendance/timezone-policy/default-rule-preview',
      'PUT /api/attendance/timezone-policy',
      'POST /api/attendance/timezone-policy/employees/:userId',
      'POST /api/attendance/timezone-policy/employees/:userId/:referenceId/close',
      'GET /api/attendance/display-timezones',
      'PUT /api/attendance/display-timezones',
    ])
    expect(f.permissions).toEqual(Array(9).fill('attendance:admin'))
  })
  it('denies insufficient permission before any transaction or SQL', async () => {
    const f = fixture([])
    expect(await f.run(false, false)).toEqual({ status: 403, body: { ok: false, error: { code: 'FORBIDDEN' } } })
    expect(f.transaction).not.toHaveBeenCalled()
    expect(f.query).not.toHaveBeenCalled()
  })
  it('returns before SQL when the authenticated actor resolver refuses the request', async () => {
    const f = fixture([], null)
    await f.run()
    expect(f.transaction).not.toHaveBeenCalled()
  })
  it('returns absent policy as OFF with the actual organization default revision', async () => {
    const f = fixture([[{ id: 'admin-a' }], [], [defaultRow]])
    expect(await f.run()).toEqual({
      status: 200, body: { ok: true, data: {
        enabled: false, version: 0,
        systemDefault: { orgId: 'org-a', referenceId: 'rule-a', timezone: 'Asia/Tokyo', version: 3 },
      } },
    })
    expect(f.transaction).toHaveBeenCalledTimes(1)
    expect(f.query.mock.calls.map(call => call[1])).toEqual([
      ['admin-a', 'org-a'], ['org-a'], ['org-a'],
    ])
    expect(f.query.mock.calls.every(call => /^SELECT /.test(call[0]))).toBe(true)
  })
  it('returns a persisted strict boolean and actual policy version', async () => {
    const f = fixture([[{ id: 'admin-a' }], [{ enabled: true, version: 7 }], [defaultRow]])
    expect((await f.run()).body).toEqual({ ok: true, data: {
      enabled: true, version: 7,
      systemDefault: { orgId: 'org-a', referenceId: 'rule-a', timezone: 'Asia/Tokyo', version: 3 },
    } })
  })
  it('refuses an inactive or cross-organization actor without reading configuration', async () => {
    const f = fixture([[]])
    expect(await f.run()).toEqual({ status: 403, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_MEMBER_REQUIRED' } } })
    expect(f.query).toHaveBeenCalledTimes(1)
    expect(f.query.mock.calls[0][0]).toContain('uo.org_id = $2')
    expect(f.query.mock.calls[0][0]).toContain('uo.is_active = true')
  })
  it('refuses missing organization default instead of using a global fallback', async () => {
    const f = fixture([[{ id: 'admin-a' }], [], []])
    expect(await f.run()).toEqual({ status: 422, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' } } })
  })
  it('refuses duplicate defaults without choosing by row order', async () => {
    const f = fixture([[{ id: 'admin-a' }], [], [defaultRow, { ...defaultRow, id: 'rule-b' }]])
    expect(await f.run()).toEqual({ status: 409, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_MULTIPLE_DEFAULTS' } } })
  })
  it('never echoes a database error or turns it into OFF', async () => {
    const f = fixture([])
    f.query.mockRejectedValueOnce(new Error('synthetic-sensitive-value'))
    expect(await f.run()).toEqual({ status: 503, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_STORE_UNAVAILABLE' } } })
  })
  it('refuses a target outside the organization before reading its overrides', async () => {
    const f = fixture([[{ id: 'admin-a' }], []])
    expect(await f.run(true)).toEqual({ status: 403, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_MEMBER_REQUIRED' } } })
    expect(f.query).toHaveBeenCalledTimes(2)
    expect(f.query.mock.calls[1][1]).toEqual(['employee-a', 'org-a'])
  })
  it('returns no effective override as null using one server instant', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-10-12T01:00:00.000Z')
    vi.setSystemTime(now)
    const f = fixture([[{ id: 'admin-a' }], [{ id: 'employee-a' }], []])
    expect(await f.run(true)).toEqual({ status: 200, body: { ok: true, data: { override: null } } })
    expect(f.query.mock.calls[2][1]).toEqual(['org-a', 'employee-a', now])
  })
})

describe('guarded administrator timezone write adapters', () => {
  const policyPath = 'PUT /api/attendance/timezone-policy'
  const createPath = 'POST /api/attendance/timezone-policy/employees/:userId'
  const closePath = createPath + '/:referenceId/close'
  it('requires a combined trusted source guard before starting a write transaction', async () => {
    const f = fixture([])
    expect(await f.runWrite(policyPath, { enabled: true, expectedVersion: 0 })).toEqual({
      status: 503, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_WRITE_GUARD_UNAVAILABLE' } },
    })
    expect(f.transaction).not.toHaveBeenCalled()
  })
  it.each([
    { enabled: 'false', expectedVersion: 0 },
    { enabled: false, expectedVersion: -1 },
    { enabled: false, expectedVersion: 0.5 },
    { enabled: false, expectedVersion: 0, orgId: 'org-b' },
    { enabled: false, expectedVersion: 0, actorId: 'other' },
  ])('rejects malformed or forged policy input before any transaction', async body => {
    const f = fixture([])
    expect(await f.runWrite(policyPath, body)).toEqual({
      status: 400, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_INVALID_INPUT' } },
    })
    expect(f.transaction).not.toHaveBeenCalled()
  })
  it.each(['2026-10-12T09:00', '2026-02-30T09:00:00Z', '2026-10-12T24:00:00Z'])(
    'rejects invalid or zone-free effective timestamps %s', async effectiveFrom => {
      const f = fixture([])
      expect((await f.runWrite(createPath, { timezone: 'Asia/Singapore', effectiveFrom,
        effectiveTo: null, expectedPolicyVersion: 0 })).status).toBe(400)
      expect(f.transaction).not.toHaveBeenCalled()
    },
  )
  it('refuses invalid close versions without invoking a guard or transaction', async () => {
    const f = fixture([])
    expect((await f.runWrite(closePath, { endAt: '2026-10-15T00:00:00Z', expectedVersion: 0 })).status).toBe(400)
    expect(f.transaction).not.toHaveBeenCalled()
  })
  it('keeps permission refusal before transaction', async () => {
    const f = fixture([])
    expect((await f.runWrite(policyPath, { enabled: true, expectedVersion: 0 }, false)).status).toBe(403)
    expect(f.transaction).not.toHaveBeenCalled()
  })
  it('uses the actor organization and runs both source guard phases in the same transaction', async () => {
    const verify = vi.fn(async () => {})
    const prepare = vi.fn(async (_input: { orgId: string, userIds: string[] | null, trx: { query: unknown }, mutation: unknown }) => verify)
    const authorize = vi.fn(async (_input: { orgId: string, actorId: string }) => true)
    const f = fixture([[], [defaultRow], [{ id: 'admin-a' }], [], [{ enabled: true, version: 1 }], []],
      { orgId: 'org-a', userId: 'admin-a' },
      { authorizeManage: authorize, prepareTimezoneSourceChange: prepare })
    expect(await f.runWrite(policyPath, { enabled: true, expectedVersion: 0 })).toEqual({
      status: 200, body: { ok: true, data: { enabled: true, version: 1 } },
    })
    expect(authorize.mock.calls[0][0]).toMatchObject({ orgId: 'org-a', actorId: 'admin-a' })
    expect(prepare.mock.calls[0][0]).toMatchObject({ orgId: 'org-a', userIds: null,
      mutation: { kind: 'policy', enabled: true, expectedVersion: 0 } })
    expect(prepare.mock.calls[0][0].trx.query).toBe(f.query)
    expect(verify).toHaveBeenCalledOnce()
    expect(f.query.mock.calls[4][1]).toEqual(['org-a', true, 'admin-a', 0])
    expect(prepare.mock.invocationCallOrder[0]).toBeLessThan(f.query.mock.invocationCallOrder[4])
    expect(f.query.mock.invocationCallOrder[5]).toBeLessThan(verify.mock.invocationCallOrder[0])
  })
  it('converts explicit employee interval offsets and binds the target to actor organization', async () => {
    const from = new Date('2026-10-15T01:00:00.000Z')
    const verify = vi.fn(async () => {})
    const f = fixture([[], [{ id: 'admin-a' }], [{ enabled: true, version: 2 }], [{ id: 'employee-a' }],
      [{ id: 'override-a', timezone: 'Asia/Singapore', version: 1, effective_from: from, effective_to: null }], []],
    undefined, { authorizeManage: async () => true, prepareTimezoneSourceChange: async () => verify })
    expect(await f.runWrite(createPath, { timezone: 'Asia/Singapore', effectiveFrom: '2026-10-15T09:00:00+08:00',
      effectiveTo: null, expectedPolicyVersion: 2 })).toEqual({
      status: 201, body: { ok: true, data: { orgId: 'org-a', userId: 'employee-a', referenceId: 'override-a',
        timezone: 'Asia/Singapore', version: 1, effectiveFrom: from, effectiveTo: null } },
    })
    expect(f.query.mock.calls[4][1]).toEqual(['org-a', 'employee-a', 'Asia/Singapore', from, null, 'admin-a'])
    expect(verify).toHaveBeenCalledOnce()
  })
  it('closes only the named same-organization override at its expected revision', async () => {
    const from = new Date('2026-10-12T00:00:00.000Z')
    const end = new Date('2026-10-15T00:00:00.000Z')
    const old = { id: 'override-a', timezone: 'Asia/Tokyo', version: 1, effective_from: from, effective_to: null }
    const verify = vi.fn(async () => {})
    const f = fixture([[], [{ id: 'admin-a' }], [{ enabled: true, version: 2 }], [{ id: 'employee-a' }],
      [old], [{ ...old, version: 2, effective_to: end }], []], undefined,
    { authorizeManage: async () => true, prepareTimezoneSourceChange: async () => verify })
    expect(await f.runWrite(closePath, { endAt: end.toISOString(), expectedVersion: 1 })).toEqual({
      status: 200, body: { ok: true, data: { orgId: 'org-a', userId: 'employee-a', referenceId: 'override-a',
        timezone: 'Asia/Tokyo', version: 2, effectiveFrom: from, effectiveTo: end } },
    })
    expect(f.query.mock.calls[5][1]).toEqual([end, 'admin-a', 'override-a', 'org-a', 'employee-a', 1])
    expect(verify).toHaveBeenCalledOnce()
  })
  it.each([
    { rows: [], status: 422, code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' },
    { rows: [defaultRow, { ...defaultRow, id: 'rule-b' }], status: 409, code: 'ATTENDANCE_TIMEZONE_MULTIPLE_DEFAULTS' },
    { rows: [{ ...defaultRow, timezone: 'invalid-zone' }], status: 422, code: 'ATTENDANCE_TIMEZONE_INVALID_ZONE' },
    { rows: [{ ...defaultRow, timezone_version: 0 }], status: 422, code: 'ATTENDANCE_TIMEZONE_INVALID_REVISION' },
  ])('rejects enablement when the organization default is unavailable or invalid', async item => {
    const prepare = vi.fn()
    const f = fixture([[], item.rows], undefined,
      { authorizeManage: async () => true, prepareTimezoneSourceChange: prepare })
    expect(await f.runWrite(policyPath, { enabled: true, expectedVersion: 0 })).toEqual({
      status: item.status, body: { ok: false, error: { code: item.code } },
    })
    expect(prepare).not.toHaveBeenCalled()
    expect(f.query.mock.calls.every(call => !/^(INSERT|UPDATE|DELETE)/.test(call[0]))).toBe(true)
  })
  it('permits disabling without reading a broken organization default while retaining source guards', async () => {
    const verify = vi.fn(async () => {})
    const prepare = vi.fn(async () => verify)
    const f = fixture([[], [{ id: 'admin-a' }], [{ enabled: true, version: 2 }],
      [{ enabled: false, version: 3 }], []], undefined,
    { authorizeManage: async () => true, prepareTimezoneSourceChange: prepare })
    expect(await f.runWrite(policyPath, { enabled: false, expectedVersion: 2 })).toEqual({
      status: 200, body: { ok: true, data: { enabled: false, version: 3 } },
    })
    expect(f.query.mock.calls.some(call => call[0].includes('FROM attendance_rules'))).toBe(false)
    expect(prepare).toHaveBeenCalledOnce()
    expect(verify).toHaveBeenCalledOnce()
  })
  it('refuses a changed permission inside the store transaction before source writes', async () => {
    const prepare = vi.fn()
    const f = fixture([[]], undefined, { authorizeManage: async () => false, prepareTimezoneSourceChange: prepare })
    expect((await f.runWrite(policyPath, { enabled: true, expectedVersion: 0 })).status).toBe(403)
    expect(prepare).not.toHaveBeenCalled()
    expect(f.query).toHaveBeenCalledTimes(1)
  })
  it('does not echo an unexpected trusted guard failure', async () => {
    const f = fixture([[], [defaultRow]], undefined, { authorizeManage: async () => true,
      prepareTimezoneSourceChange: async () => { throw new Error('synthetic-sensitive-value') } })
    expect(await f.runWrite(policyPath, { enabled: true, expectedVersion: 0 })).toEqual({
      status: 503, body: { ok: false, error: { code: 'ATTENDANCE_TIMEZONE_STORE_UNAVAILABLE' } },
    })
  })
})


describe('attendance timezone read-only impact preview adapter', () => {
  const route = 'POST /api/attendance/timezone-policy/preview'
  const input = { enabled: true, expectedVersion: 2 }
  const impact = { currentVersion: 2, proposedEnabled: true, evaluatedUsers: 3, affectedUsers: 2,
    conflictingUsers: 1, conflictCounts: { startedContext: 1, tripContext: 0, invalidTargetContext: 0 } }
  const fail = (status: number, code: string) => ({ status, body: { ok: false, error: { code } } })
  it('runs in a read-only transaction, authorizes the actual actor and binds the preview organization', async () => {
    const authorize = vi.fn(async () => true)
    const preview = vi.fn(async () => impact)
    const f = fixture([[]], undefined, { authorizeManage: authorize, previewTimezonePolicyChange: preview })
    expect(await f.runWrite(route, input)).toEqual({ status: 200, body: { ok: true, data: impact } })
    expect(f.query).toHaveBeenCalledTimes(1)
    expect(f.query).toHaveBeenCalledWith('SET TRANSACTION READ ONLY')
    expect(authorize).toHaveBeenCalledTimes(1)
    expect(authorize).toHaveBeenCalledWith({ query: expect.any(Function), trx: expect.any(Object), orgId: 'org-a', actorId: 'admin-a' })
    expect(preview).toHaveBeenCalledTimes(1)
    expect(preview).toHaveBeenCalledWith(expect.objectContaining({ query: f.query }), { orgId: 'org-a', ...input })
  })
  it.each([{}, { ...input, orgId: 'other' }, { ...input, actorId: 'other' }, { ...input, enabled: 'true' },
    { ...input, expectedVersion: -1 }, { ...input, expectedVersion: 2.1 }, { ...input, policyProjection: {} },
  ])('refuses an untrusted projection or invalid input before SQL: %j', async body => {
    const f = fixture([])
    expect(await f.runWrite(route, body)).toEqual(fail(400, 'ATTENDANCE_TIMEZONE_INVALID_INPUT'))
    expect(f.transaction).not.toHaveBeenCalled()
  })
  it('refuses missing trusted ports before starting a transaction', async () => {
    const f = fixture([])
    expect(await f.runWrite(route, input)).toEqual(fail(503, 'ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE'))
    expect(f.transaction).not.toHaveBeenCalled()
  })
  it('does not run the preview for an unauthorized actor', async () => {
    const preview = vi.fn()
    const f = fixture([[]], undefined, { authorizeManage: async () => false, previewTimezonePolicyChange: preview })
    expect(await f.runWrite(route, input)).toEqual(fail(403, 'ATTENDANCE_TIMEZONE_FORBIDDEN'))
    expect(preview).not.toHaveBeenCalled()
  })
  it.each([
    { ...impact, currentVersion: 1 }, { ...impact, proposedEnabled: false },
    { ...impact, affectedUsers: 4 }, { ...impact, evaluatedUsers: -1 },
    { ...impact, conflictCounts: { ...impact.conflictCounts, tripContext: 4 } },
    { ...impact, conflictingUsers: 0 },
    { ...impact, untrusted: 'private-value' },
  ])('fails closed on unbound or invalid counts without partial results', async result => {
    const f = fixture([[]], undefined, { authorizeManage: async () => true, previewTimezonePolicyChange: async () => result })
    expect(await f.runWrite(route, input)).toEqual(fail(503, 'ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE'))
  })
  it('does not serialize an unknown runtime exception', async () => {
    const f = fixture([[]], undefined, { authorizeManage: async () => true,
      previewTimezonePolicyChange: async () => { throw Object.assign(new Error('private value'), { status: 409, code: 'PRIVATE_VALUE' }) } })
    expect(await f.runWrite(route, input)).toEqual(fail(503, 'ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE'))
  })
  it('rejects middleware permission before any read-only transaction', async () => {
    const f = fixture([])
    expect(await f.runWrite(route, input, false)).toEqual(fail(403, 'FORBIDDEN'))
    expect(f.transaction).not.toHaveBeenCalled()
  })
})

describe('default rule save preview', () => {
  const path = 'POST /api/attendance/timezone-policy/default-rule-preview'
  const { AttendanceTimezonePolicyError } = require('../../../../plugins/plugin-attendance/lib/attendance-timezone-policy-store.cjs')
  class HttpError extends Error {
    constructor(public status: number, public code: string) { super(code) }
  }
  const ports = { HttpError, authorizeManage: async () => true, prepareTimezoneSourceChange: async () => async () => {} }
  const refusal = (status: number, code: string) => ({ status, body: { ok: false, error: { code } } })
  const unavailable = refusal(503, 'ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE')
  const invalid = refusal(400, 'VALIDATION_ERROR')
  const members = (ids: string[]) => ids.map(user_id => ({ user_id }))
  const impact = (evaluatedUsers: number, startedContext = 0, tripContext = 0, invalidTargetContext = 0) => ({
    status: 200, body: { ok: true, data: {
      evaluatedUsers, conflictingUsers: startedContext + tripContext + invalidTargetContext,
      conflictCounts: { startedContext, tripContext, invalidTargetContext },
    } },
  })

  it('matches the real PUT SQL, parameter order and every DEFAULT_RULE payload fallback', async () => {
    const source = readFileSync(require.resolve('../../../../plugins/plugin-attendance/index.cjs'), 'utf8')
    const put = source.match(/'PUT',\s*'\/api\/attendance\/rules\/default'([\s\S]+?)context\.api\.http\.addRoute\(/)![1]
    const defaults = source.match(/const DEFAULT_RULE = \{([^}]+)\}/)![1]
    const fallback: Record<string, unknown> = {}
    for (const line of put.match(/const payload = \{([^}]+)\}/)![1].trim().split('\n')) {
      const [, key] = line.trim().match(/^(\w+): parsed\.data\.\1 \?\? DEFAULT_RULE\.\1,$/)!
      const literal = defaults.match(new RegExp('^  ' + key + ': (.+),$', 'm'))![1]
      fallback[key] = JSON.parse(literal.replaceAll("'", '"'))
    }
    const columns = [...put.matchAll(/(?:JSON\.stringify\()?payload\.(\w+)\)?,/g)].map(match => match[1])
    expect(columns.slice().sort()).toEqual(Object.keys(fallback).sort())
    const f = fixture([[], [defaultRow], [], [], [], []], undefined, ports)
    expect(await f.runWrite(path, {})).toEqual(impact(0))
    expect(f.rolledBack).toHaveBeenCalledOnce()
    const [, , , , update, insert] = f.query.mock.calls
    expect(update).toEqual([put.match(/'(UPDATE attendance_rules[^']+)'/)![1], ['org-a']])
    const normalize = (sql: string) => sql.replace(/\s+/g, ' ').trim()
    expect(normalize(insert[0])).toBe(normalize(put.match(/`(INSERT INTO attendance_rules[^`]+)`/)![1]))
    const payload = Object.fromEntries(columns.map((key, index) => [key,
      key === 'workingDays' ? JSON.parse(insert[1][index + 2]) : insert[1][index + 2]]))
    expect(payload).toEqual(fallback)
    expect(insert[1]).toHaveLength(columns.length + 2)
    expect(insert[1][0]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    expect(insert[1][1]).toBe('org-a')
  })

  it('applies all submitted fields and uses one actor-bound transaction and instant across both guard phases', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-01-07T02:00:00Z')
    vi.setSystemTime(now)
    const verifyStarted = vi.fn(async () => { throw new HttpError(409, 'ATTENDANCE_TIMEZONE_STARTED_CONTEXT_CONFLICT') })
    const verifyTrip = vi.fn(async () => { throw new AttendanceTimezonePolicyError('ATTENDANCE_TRIP_PARTIAL_SHIFT', 409) })
    const verifyOK = vi.fn(async () => {})
    const prepare = vi.fn()
      .mockRejectedValueOnce(new AttendanceTimezonePolicyError('ATTENDANCE_TIMEZONE_INVALID_ZONE', 422))
      .mockResolvedValueOnce(verifyStarted).mockResolvedValueOnce(verifyTrip).mockResolvedValueOnce(verifyOK)
    const authorize = vi.fn(async (_input: { query: unknown }) => true)
    const f = fixture([[], [defaultRow], members(['d', 'b', 'a', 'b', 'c']), [], [], []], undefined,
      { ...ports, authorizeManage: authorize, prepareTimezoneSourceChange: prepare })
    const body = { orgId: 'ignored', name: 'Changed', timezone: 'Asia/Shanghai', workStartTime: '10:15',
      workEndTime: '19:15', lateGraceMinutes: 0, earlyGraceMinutes: 2, severeLateThresholdMinutes: 6,
      absenceLateThresholdMinutes: 8, roundingMinutes: 3, workingDays: [6, 0] }
    expect(await f.runWrite(path, body)).toEqual(impact(4, 1, 1, 1))
    expect(f.rolledBack).toHaveBeenCalledOnce()
    expect(f.transaction).toHaveBeenCalledOnce()
    expect(authorize).toHaveBeenCalledWith({ orgId: 'org-a', actorId: 'admin-a', query: expect.any(Function), trx: { query: f.query } })
    expect(prepare.mock.calls.map(([input]) => input.userIds)).toEqual([['a'], ['b'], ['c'], ['d']])
    for (const [input] of prepare.mock.calls) {
      expect(input.now).toBe(prepare.mock.calls[0][0].now)
      expect(input).toMatchObject({ now, orgId: 'org-a', mutation: { kind: 'default_rule_create', timezone: body.timezone } })
      expect(input.query).toBe(authorize.mock.calls[0][0].query)
    }
    expect(f.query.mock.calls[3][1]).toEqual(['org-a', now, ['a', 'b', 'c', 'd']])
    expect(prepare.mock.invocationCallOrder[3]).toBeLessThan(f.query.mock.invocationCallOrder[4])
    expect(f.query.mock.calls[5][1]).toEqual([expect.any(String), 'org-a', 'Changed', 'Asia/Shanghai',
      '10:15', '19:15', 0, 2, 6, 8, 3, '[6,0]'])
    for (const verify of [verifyStarted, verifyTrip, verifyOK]) {
      expect(verify).toHaveBeenCalledOnce()
      expect(verify.mock.invocationCallOrder[0]).toBeGreaterThan(f.query.mock.invocationCallOrder[5])
    }
  })

  it('passes an omitted timezone to prepare and inserts the UTC fallback', async () => {
    const prepare = vi.fn(ports.prepareTimezoneSourceChange)
    const f = fixture([[], [defaultRow], members(['a']), [], [], []], undefined, { ...ports, prepareTimezoneSourceChange: prepare })
    expect(await f.runWrite(path, { lateGraceMinutes: 0 })).toEqual(impact(1))
    expect(prepare).toHaveBeenCalledWith(expect.objectContaining({ mutation: { kind: 'default_rule_create', timezone: undefined } }))
    expect(f.query.mock.calls[5][1][3]).toBe('UTC')
  })

  it.each([undefined, null, [], { extra: 1 }, { orgId: 7 }, { name: null }, { workStartTime: 9 },
    { lateGraceMinutes: -1 }, { earlyGraceMinutes: 1.2 }, { roundingMinutes: '0' }, { workingDays: [7] },
    { lateGraceMinutes: 31 }, { absenceLateThresholdMinutes: 29 }, { severeLateThresholdMinutes: 61 },
  ].map(body => ({ body })))('returns a values-free validation error before SQL for $body', async ({ body }) => {
    const f = fixture([], undefined, ports)
    expect(await f.runWrite(path, body)).toEqual(invalid)
    expect(f.transaction).not.toHaveBeenCalled()
  })

  it.each(['Asia/Shanghai', 'Etc/GMT+8', 'UTC', ' UTC', 'Asia/Shang hai', '', '+05:00', '-08', 'unknown/zone'])(
    'accepts exactly the strict W4 write validator decision for %j', async timezone => {
      let accepted = true
      try { validateAttendanceIanaTimezoneV1(timezone) } catch { accepted = false }
      const f = fixture([[], [defaultRow], [], [], [], []], undefined, ports)
      expect(await f.runWrite(path, { timezone })).toEqual(accepted ? impact(0) : invalid)
    })

  it('requires both the route permission and the actual actor management grant', async () => {
    const f = fixture([[]], undefined, { ...ports, authorizeManage: async () => false })
    expect(await f.runWrite(path, {}, false)).toEqual(refusal(403, 'FORBIDDEN'))
    expect(f.transaction).not.toHaveBeenCalled()
    expect(await f.runWrite(path, {})).toEqual(refusal(403, 'ATTENDANCE_TIMEZONE_FORBIDDEN'))
    expect(f.query).toHaveBeenCalledTimes(1)
    expect(f.rolledBack).toHaveBeenCalledOnce()
    const noActor = fixture([], null, ports)
    await noActor.runWrite(path, {})
    expect(noActor.transaction).not.toHaveBeenCalled()
  })
  it('requires a default and the source guard', async () => {
    const f = fixture([[], []], undefined, ports)
    expect(await f.runWrite(path, {})).toEqual(unavailable)
    expect(f.query).toHaveBeenCalledTimes(2)
    const absent = fixture([])
    expect(await absent.runWrite(path, {})).toEqual(unavailable)
    expect(absent.transaction).not.toHaveBeenCalled()
  })
  it('rolls back before the dry-run write when a trip owner is outside the active-member scan', async () => {
    vi.useFakeTimers()
    const now = new Date('2026-01-06T00:00:00Z')
    vi.setSystemTime(now)
    const prepare = vi.fn(ports.prepareTimezoneSourceChange)
    const f = fixture([[], [defaultRow], members(['a']), [{ '?column?': 1 }], [], []], undefined,
      { ...ports, prepareTimezoneSourceChange: prepare })
    expect(await f.runWrite(path, { workEndTime: '19:00' })).toEqual(unavailable)
    expect(f.query).toHaveBeenCalledTimes(4)
    expect(f.query).toHaveBeenLastCalledWith(expect.stringContaining('AND NOT (user_id::text = ANY($3::text[])) LIMIT 1'),
      ['org-a', now, ['a']])
    expect(prepare).not.toHaveBeenCalled()
    expect(f.rolledBack).toHaveBeenCalledWith(expect.objectContaining({ status: 503, code: 'ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE' }))
  })
  it.each(['prepare', 'verify'] as const)('rolls back before the next member when the %s phase exhausts the budget', async phase => {
    vi.useFakeTimers()
    const budgetMs = 10
    const firstVerify = vi.fn(async () => {
      if (phase === 'verify') vi.setSystemTime(Date.now() + budgetMs + 1)
    })
    const secondVerify = vi.fn(async () => {})
    const prepare = vi.fn()
      .mockImplementationOnce(async () => {
        if (phase === 'prepare') vi.setSystemTime(Date.now() + budgetMs + 1)
        return firstVerify
      })
      .mockResolvedValueOnce(secondVerify)
    const f = fixture([], undefined, { ...ports, prepareTimezoneSourceChange: prepare, defaultRulePreviewBudgetMsForTests: budgetMs })
    f.query.mockImplementationOnce(async () => {
      vi.setSystemTime(Date.now() + 5000) // Waiting for the org lock is outside the budget.
      return []
    }).mockResolvedValueOnce([defaultRow]).mockResolvedValueOnce(members(['a', 'b']))
      .mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce([])

    expect(await f.runWrite(path, {})).toEqual(unavailable)
    expect(prepare).toHaveBeenCalledTimes(phase === 'prepare' ? 1 : 2)
    expect(firstVerify).toHaveBeenCalledTimes(phase === 'prepare' ? 0 : 1)
    expect(secondVerify).not.toHaveBeenCalled()
    expect(f.rolledBack).toHaveBeenCalledOnce()
    expect(f.rolledBack).toHaveBeenCalledWith(expect.objectContaining({ status: 503, code: 'ATTENDANCE_TIMEZONE_PREVIEW_UNAVAILABLE' }))
  })
  it.each(['prepare', 'verify', 'insert', 'masked SQL error'])('discards counts and rolls back on a failure during %s', async failure => {
    const unexpected = Object.assign(new Error('private value'), { status: 409, code: 'PRIVATE_VALUE' })
    const prepare = vi.fn(async ({ query }: { query: (sql: string) => Promise<unknown> }) => {
      if (failure === 'prepare') throw new HttpError(503, 'ATTENDANCE_TIMEZONE_RUNTIME_UNAVAILABLE')
      return async () => {
        if (failure === 'verify') throw unexpected
        if (failure === 'masked SQL error') {
          try { await query('broken read') }
          catch { throw new AttendanceTimezonePolicyError('ATTENDANCE_TIMEZONE_CONFIG_CONFLICT', 409) }
        }
      }
    })
    const f = fixture([[], [defaultRow], members(['a']), [], [], ...(failure === 'insert' ? [] : [[]])], undefined,
      { ...ports, prepareTimezoneSourceChange: prepare })
    f.query.mockRejectedValueOnce(new Error('private SQL detail'))
    expect(await f.runWrite(path, {})).toEqual(unavailable)
    expect(f.rolledBack).toHaveBeenCalledOnce()
  })

  it('only releases counts when the transaction propagates the rollback sentinel', async () => {
    const f = fixture([[], [defaultRow], [], [], [], []], undefined, ports)
    f.transaction.mockImplementationOnce(async work => {
      try { await work({ query: f.query }) } catch { throw new Error('transaction failed') }
    })
    expect(await f.runWrite(path, {})).toEqual(unavailable)
  })
  it.each([[409, 'ATTENDANCE_TIMEZONE_CONFIG_CHANGED'], [422, 'ATTENDANCE_TIMEZONE_INVALID_REFERENCE']] as const)(
    'preserves a known %i refusal outside the member scan', async (status, code) => {
      const f = fixture([[]], undefined, { ...ports, authorizeManage: async () => { throw new HttpError(status, code) } })
      expect(await f.runWrite(path, {})).toEqual(refusal(status, code))
      expect(f.query).toHaveBeenCalledTimes(1)
    })

  it('counts the Shanghai window started only under the proposed rule with the real runtime guard', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date('2026-01-07T02:00:00Z'))
    const { createAttendanceTimezoneRuntime } = require('../../../../plugins/plugin-attendance/lib/attendance-timezone-runtime.cjs')
    type Rule = { id: string, timezone: string, workStartTime: string, workEndTime: string, timezone_version: number }
    let rule: Rule | undefined = { id: 'old', timezone: 'UTC', workStartTime: '09:00', workEndTime: '18:00', timezone_version: 1 }
    const runtime = createAttendanceTimezoneRuntime({
      HttpError, lockOrgPolicy: async () => {}, acquireRuntimeLocks: async () => {},
      loadPublishedCandidates: async () => [], loadCalendarOverrides: async () => [], prepareTripSourceChange: async () => async () => {},
      mapRuleRow: (row: Rule) => row,
      resolveRuleContext: async ({ defaultRule }: { defaultRule: Rule }) => ({ rule: defaultRule, source: 'rule', isWorkingDay: true }),
      normalizeTimeString: (time: string) => time, resolveLocalWallTime: resolveAttendanceLocalWallTimeV1,
      addDaysToDateKey: (date: string, days: number) => new Date(Date.parse(date + 'T00:00:00Z') + days * 86400000).toISOString().slice(0, 10),
      toWorkDate: (date: Date, timeZone: string) => new Intl.DateTimeFormat('en-CA', { timeZone,
        year: 'numeric', month: '2-digit', day: '2-digit' }).format(date),
    })
    const f = fixture([], undefined, { ...ports, prepareTimezoneSourceChange: runtime.prepareTimezoneSourceChange })
    f.query.mockImplementation(async (sql: string, values: string[]) => {
      if (sql.includes('pg_advisory_xact_lock') || sql.includes('FROM attendance_timezone_policies')
        || sql.includes('FROM attendance_records') || sql.includes('FROM attendance_business_trip_arrangements')) return []
      if (sql.includes('FROM user_orgs uo JOIN users')) return members(['a'])
      if (sql.includes('FROM attendance_rules')) return rule ? [rule] : []
      if (sql.startsWith('UPDATE attendance_rules')) { rule = undefined; return [] }
      if (sql.startsWith('INSERT INTO attendance_rules')) {
        rule = { id: values[0], timezone: values[3], workStartTime: values[4], workEndTime: values[5], timezone_version: 1 }
        return [rule]
      }
      throw new Error('Unexpected fixture SQL')
    })
    expect(await f.runWrite(path, { timezone: 'Asia/Shanghai' })).toEqual(impact(1, 1))
  })
})

describe('additional display timezones of an organization', () => {
  const { authorizeAttendanceTimezoneManage } = require('../../../../plugins/plugin-attendance/lib/attendance-timezone-manage-authority.cjs')
  const getPath = 'GET /api/attendance/display-timezones'
  const putPath = 'PUT /api/attendance/display-timezones'
  const ports = { authorizeManage: authorizeAttendanceTimezoneManage }
  const granted = [{ allowed: true }]
  const refusal = (status: number, code: string) => ({ status, body: { ok: false, error: { code } } })
  const saved = (timezones: string[], version: number) => ({ status: 200, body: { ok: true, data: { timezones, version } } })
  const body = { timezones: ['Europe/London', 'Asia/Kolkata'], expectedVersion: 2 }

  it('reads the saved order and version, and an absent row as an empty list at version 0', async () => {
    const f = fixture([granted, [{ timezones: ['Europe/London', 'America/New_York'], version: 4 }]], undefined, ports)
    expect(await f.runWrite(getPath, undefined)).toEqual(saved(['Europe/London', 'America/New_York'], 4))
    expect(f.query).toHaveBeenCalledTimes(2)
    expect(f.query.mock.calls[0][1]).toEqual(['admin-a', 'org-a'])
    expect(f.query.mock.calls[1][1]).toEqual(['org-a'])
    expect(await fixture([granted, []], undefined, ports).runWrite(getPath, undefined)).toEqual(saved([], 0))
  })
  it('saves with exactly four statements and without a lock or a rule write', async () => {
    const f = fixture([granted, [{ timezone: 'America/New_York' }], [{ version: 2 }], [{ ...body, version: 3 }]], undefined, ports)
    expect(await f.runWrite(putPath, body)).toEqual(saved(body.timezones, 3))
    expect(f.transaction).toHaveBeenCalledOnce()
    const statements = f.query.mock.calls.map(([sql]) => String(sql).replace(/\s+/g, ' ').trim())
    expect(statements).toEqual([
      expect.stringMatching(/^SELECT \( EXISTS.+ FROM users u JOIN user_orgs uo /),
      'SELECT timezone FROM attendance_rules WHERE org_id = $1 AND is_default = true',
      'SELECT version FROM attendance_display_timezones WHERE org_id = $1',
      'INSERT INTO attendance_display_timezones (org_id, timezones, version, updated_by) VALUES ($1, $2::text[], 1, $3) '
        + 'ON CONFLICT (org_id) DO UPDATE SET timezones = EXCLUDED.timezones, version = attendance_display_timezones.version + 1, '
        + 'updated_by = EXCLUDED.updated_by, updated_at = now() WHERE attendance_display_timezones.version = $4 RETURNING timezones, version',
    ])
    for (const sql of statements) expect(sql).not.toMatch(/pg_(?:try_)?advisory|\bFOR (?:NO KEY )?(?:UPDATE|KEY SHARE|SHARE)\b/i)
    expect(f.query.mock.calls.map(call => call[1])).toEqual([
      ['admin-a', 'org-a'], ['org-a'], ['org-a'], ['org-a', body.timezones, 'admin-a', 2],
    ])
  })
  it('stores a cleared list, and saves for an organization without its own default rule', async () => {
    const f = fixture([granted, [], [], [{ timezones: [], version: 1 }]], undefined, ports)
    expect(await f.runWrite(putPath, { timezones: [], expectedVersion: 0 })).toEqual(saved([], 1))
    expect(f.query.mock.calls[3][1]).toEqual(['org-a', [], 'admin-a', 0])
  })
  it.each([
    undefined, null, [], {}, { timezones: [] }, { expectedVersion: 0 },
    { ...body, orgId: 'org-a' }, { ...body, version: 2 },
    { ...body, timezones: 'Europe/London' }, { ...body, timezones: null }, { ...body, timezones: { 0: 'Europe/London', length: 1 } },
    { ...body, timezones: [null] }, { ...body, timezones: ['Europe/London', 7] }, { ...body, timezones: [['Europe/London']] },
    { ...body, expectedVersion: -1 }, { ...body, expectedVersion: 1.5 }, { ...body, expectedVersion: '2' }, { ...body, expectedVersion: null },
  ].map(value => ({ value })))('refuses the body $value before any transaction', async ({ value }) => {
    const f = fixture([], undefined, ports)
    expect(await f.runWrite(putPath, value)).toEqual(refusal(400, 'ATTENDANCE_TIMEZONE_INVALID_INPUT'))
    expect(f.transaction).not.toHaveBeenCalled()
  })
  it('refuses more than three timezones before any transaction', async () => {
    const f = fixture([], undefined, ports)
    expect(await f.runWrite(putPath, { timezones: ['Europe/London', 'Asia/Kolkata', 'Asia/Tokyo', 'America/Lima'], expectedVersion: 0 }))
      .toEqual(refusal(400, 'ATTENDANCE_DISPLAY_TIMEZONES_TOO_MANY'))
    expect(f.transaction).not.toHaveBeenCalled()
  })
  it.each(['UTC', 'GMT', 'Etc/UTC', 'Etc/GMT-8', 'ETC/GMT-8', 'ETC/UTC', '+08:00', 'EST', 'PRC', 'SystemV/EST5', '', 'Asia/Tokyo ',
    ' Asia/Tokyo', 'Asia/Tokyo\n', 'asia/tokyo', 'Asia/TOKYO', 'Nowhere/City'])(
    'refuses %j, which is not a city timezone, without repeating it', async zone => {
      const f = fixture([], undefined, ports)
      // toEqual on the whole answer: a repeated input would be an extra key or another code.
      expect(await f.runWrite(putPath, { timezones: ['Europe/London', zone], expectedVersion: 0 }))
        .toEqual(refusal(400, 'ATTENDANCE_DISPLAY_TIMEZONES_INVALID_ZONE'))
      expect(f.transaction).not.toHaveBeenCalled()
    })
  it('accepts every city timezone this runtime lists', async () => {
    const zones = Intl.supportedValuesOf('timeZone').filter(zone => zone.includes('/') && !zone.startsWith('Etc/'))
    expect(zones.length).toBeGreaterThan(400)
    const refused: string[] = []
    for (const zone of zones) {
      const f = fixture([granted, [], [], [{ timezones: [zone], version: 1 }]], undefined, ports)
      if ((await f.runWrite(putPath, { timezones: [zone], expectedVersion: 0 })).status !== 200) refused.push(zone)
    }
    expect(refused).toEqual([])
  })
  it.each([
    ['Europe/London', 'Europe/London'],
    // Two ids of one city. Remove these two cases if a later Node keeps such ids apart; the pages still show the city once.
    ['Asia/Calcutta', 'Asia/Kolkata'], ['US/Eastern', 'America/New_York'],
  ])('refuses %s with %s as the same timezone twice', async (...timezones) => {
    const f = fixture([], undefined, ports)
    expect(await f.runWrite(putPath, { timezones, expectedVersion: 0 }))
      .toEqual(refusal(400, 'ATTENDANCE_DISPLAY_TIMEZONES_DUPLICATE'))
    expect(f.transaction).not.toHaveBeenCalled()
  })
  it.each([
    ['America/New_York', 'America/New_York'], ['Asia/Shanghai', 'Asia/Shanghai'],
    // The same alias remark as above.
    ['Asia/Kolkata', 'Asia/Calcutta'], ['America/New_York', 'US/Eastern'],
  ])('refuses the saved company timezone %s listed as %s and writes nothing', async (timezone, listed) => {
    const f = fixture([granted, [{ timezone }]], undefined, ports)
    expect(await f.runWrite(putPath, { timezones: ['Europe/London', listed], expectedVersion: 0 }))
      .toEqual(refusal(422, 'ATTENDANCE_DISPLAY_TIMEZONES_COMPANY_ZONE'))
    expect(f.query).toHaveBeenCalledTimes(2)
    expect(f.rolledBack).toHaveBeenCalledOnce()
  })
  it('accepts a timezone that only has the same offset as the company', async () => {
    const f = fixture([granted, [{ timezone: 'Asia/Seoul' }], [], [{ timezones: ['Asia/Tokyo'], version: 1 }]], undefined, ports)
    expect(await f.runWrite(putPath, { timezones: ['Asia/Tokyo'], expectedVersion: 0 })).toEqual(saved(['Asia/Tokyo'], 1))
  })
  it.each([
    { rows: [{ version: 3 }], expectedVersion: 2 }, { rows: [], expectedVersion: 5 }, { rows: [{ version: 1 }], expectedVersion: 0 },
  ])('refuses a stale version before the write: $rows against $expectedVersion', async ({ rows, expectedVersion }) => {
    const f = fixture([granted, [], rows, [{ ...body, version: 9 }]], undefined, ports)
    expect(await f.runWrite(putPath, { ...body, expectedVersion })).toEqual(refusal(409, 'ATTENDANCE_TIMEZONE_CONFIG_CHANGED'))
    expect(f.query).toHaveBeenCalledTimes(3)
  })
  it('reports a change that arrived while the save ran', async () => {
    const f = fixture([granted, [], [{ version: 2 }], []], undefined, ports)
    expect(await f.runWrite(putPath, body)).toEqual(refusal(409, 'ATTENDANCE_TIMEZONE_CONFIG_CHANGED'))
    expect(f.query).toHaveBeenCalledTimes(4)
  })
  it.each([[getPath, undefined], [putPath, body]])('refuses %s without permission, session organization or database grant', async (path, input) => {
    const f = fixture([], undefined, ports)
    expect(await f.runWrite(path, input, false)).toEqual(refusal(403, 'FORBIDDEN'))
    expect(f.transaction).not.toHaveBeenCalled()
    const noActor = fixture([], null, ports)
    await noActor.runWrite(path, input)
    expect(noActor.transaction).not.toHaveBeenCalled()
    for (const rows of [[], [{ allowed: false }]]) {
      const denied = fixture([rows], undefined, ports)
      expect(await denied.runWrite(path, input)).toEqual(refusal(403, 'ATTENDANCE_TIMEZONE_FORBIDDEN'))
      expect(denied.query).toHaveBeenCalledOnce()
    }
    const unguarded = fixture([])
    expect(await unguarded.runWrite(path, input)).toEqual(refusal(503, 'ATTENDANCE_TIMEZONE_STORE_UNAVAILABLE'))
    expect(unguarded.query).not.toHaveBeenCalled()
  })
  it.each([[getPath, undefined, 1], [putPath, body, 2]] as const)('tells a missing table from any other failure on %s', async (path, input, before) => {
    for (const [error, code] of [
      [Object.assign(new Error('private value'), { code: '42P01' }), 'DB_NOT_READY'],
      [Object.assign(new Error('private value'), { code: '57014' }), 'ATTENDANCE_TIMEZONE_STORE_UNAVAILABLE'],
      [new Error('relation "attendance_display_timezones" does not exist'), 'ATTENDANCE_TIMEZONE_STORE_UNAVAILABLE'],
    ] as const) {
      const f = fixture([granted, [], []].slice(0, before), undefined, ports)
      f.query.mockRejectedValueOnce(error)
      expect(await f.runWrite(path, input)).toEqual(refusal(503, code))
    }
  })
})

describe('display timezones reader of rules/me', () => {
  const PRODUCTION_BUDGET_MS = 300
  const present = [{ present: true }]
  function reader(query: ReturnType<typeof vi.fn>, options: { budgetMsForTests?: number } = {}) {
    const warn = vi.fn()
    return { warn, read: createReader({ db: { query }, logger: { warn }, ...options }) as (orgId: string) => Promise<string[]> }
  }
  afterEach(() => { vi.unstubAllEnvs() })

  it('returns the saved order and asks for the table only until it was seen once', async () => {
    const query = vi.fn().mockResolvedValueOnce([{ present: false }]).mockResolvedValueOnce(present)
      .mockResolvedValueOnce([{ timezones: ['Europe/London', 'Asia/Kolkata'] }]).mockResolvedValueOnce([])
    const { read, warn } = reader(query)
    expect(await read('org-a')).toEqual([])
    expect(query).toHaveBeenCalledTimes(1)
    expect(await read('org-a')).toEqual(['Europe/London', 'Asia/Kolkata'])
    expect(query).toHaveBeenCalledTimes(3)
    expect(query).toHaveBeenLastCalledWith('SELECT timezones FROM attendance_display_timezones WHERE org_id = $1', ['org-a'])
    expect(await read('org-b')).toEqual([])
    expect(query).toHaveBeenCalledTimes(4)
    expect(query.mock.calls[3][1]).toEqual(['org-b'])
    expect(query.mock.calls.filter(([sql]) => sql.includes('to_regclass'))).toHaveLength(2)
    expect(warn).not.toHaveBeenCalled()
  })
  it('looks for the table again after it disappeared, without a warning', async () => {
    const missing = Object.assign(new Error('private value'), { code: '42P01' })
    const query = vi.fn().mockResolvedValueOnce(present).mockRejectedValueOnce(missing).mockResolvedValueOnce([{ present: false }])
    const { read, warn } = reader(query)
    expect(await read('org-a')).toEqual([])
    expect(await read('org-a')).toEqual([])
    expect(query.mock.calls.map(([sql]) => sql.includes('to_regclass'))).toEqual([true, false, true])
    expect(warn).not.toHaveBeenCalled()
  })
  it('treats a failed or malformed read as no list and logs only the error code', async () => {
    const failed = reader(vi.fn().mockRejectedValue(Object.assign(new Error('private value'), { code: '57014' })))
    expect(await failed.read('org-a')).toEqual([])
    expect(failed.warn.mock.calls).toEqual([['Attendance display timezones read failed', { code: '57014' }]])
    const uncoded = reader(vi.fn(() => { throw new Error('private value') }))
    expect(await uncoded.read('org-a')).toEqual([])
    expect(uncoded.warn.mock.calls).toEqual([['Attendance display timezones read failed', { code: null }]])
    for (const answers of [[undefined], [[]], [present, undefined], [present, []], [present, [{}]], [present, [{ timezones: 'Europe/London' }]]]) {
      const query = vi.fn()
      for (const answer of answers) query.mockResolvedValueOnce(answer)
      const malformed = reader(query)
      expect(await malformed.read('org-a')).toEqual([])
      expect(malformed.warn).not.toHaveBeenCalled()
    }
  })
  it.each([
    ['the injected production budget', 'test', { budgetMsForTests: PRODUCTION_BUDGET_MS }],
    ['the built-in budget outside tests, where an injected value is ignored', 'production', { budgetMsForTests: 60_000 }],
  ] as const)('gives up on a read that never settles after 300 ms: %s', async (_name, nodeEnv, options) => {
    vi.stubEnv('NODE_ENV', nodeEnv)
    vi.useFakeTimers()
    const query = vi.fn(() => new Promise(() => {}))
    const { read, warn } = reader(query, options)
    const settled = vi.fn()
    void read('org-a').then(settled)
    await vi.advanceTimersByTimeAsync(PRODUCTION_BUDGET_MS - 1)
    expect(settled).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(settled).toHaveBeenCalledWith([])
    expect(warn.mock.calls).toEqual([['Attendance display timezones read timed out']])
    expect(vi.getTimerCount()).toBe(0)
  })
  it('spends one budget on both statements and only logs a failure that comes later', async () => {
    vi.useFakeTimers()
    const query = vi.fn()
      .mockImplementationOnce(() => new Promise(resolve => { setTimeout(resolve, 200, present) }))
      .mockImplementationOnce(() => new Promise((_resolve, reject) => { setTimeout(() => reject(new Error('private value')), 200) }))
    const { read, warn } = reader(query, { budgetMsForTests: PRODUCTION_BUDGET_MS })
    const settled = vi.fn()
    void read('org-a').then(settled)
    await vi.advanceTimersByTimeAsync(PRODUCTION_BUDGET_MS)
    expect(query).toHaveBeenCalledTimes(2)
    expect(settled).toHaveBeenCalledWith([])
    expect(warn.mock.calls).toEqual([['Attendance display timezones read timed out']])
    // The rejection at 400 ms is handled; vitest also fails a run with an unhandled one.
    await vi.advanceTimersByTimeAsync(PRODUCTION_BUDGET_MS)
    expect(warn.mock.calls.slice(1)).toEqual([['Attendance display timezones read failed', { code: null }]])
  })
  it.each(['an answer', 'a failure'])('sends no further statement while a late read still holds its connection, until %s ends it', async outcome => {
    vi.useFakeTimers()
    const canceled = Object.assign(new Error('private value'), { code: '57014' })
    const pending: Array<() => void> = []
    const query = vi.fn((sql: string) => sql.includes('to_regclass') ? Promise.resolve(present) : new Promise((resolve, reject) => {
      pending.push(() => { outcome === 'an answer' ? resolve([{ timezones: ['Europe/London'] }]) : reject(canceled) })
    }))
    const { read, warn } = reader(query, { budgetMsForTests: PRODUCTION_BUDGET_MS })
    const timedOut = () => warn.mock.calls.filter(([text]) => text === 'Attendance display timezones read timed out').length
    // Two pages open at the same moment, before anything is known to be slow.
    const first = [read('org-a'), read('org-b')]
    await vi.advanceTimersByTimeAsync(PRODUCTION_BUDGET_MS)
    expect(await Promise.all(first)).toEqual([[], []])
    const statements = query.mock.calls.length
    expect(pending).toHaveLength(2)
    expect(timedOut()).toBe(2)

    // Every later page is answered at once and takes no connection, also when only one of the two has ended.
    const later = vi.fn()
    for (let page = 0; page < 5; page += 1) void read('org-a').then(later)
    await vi.advanceTimersByTimeAsync(0)
    expect(query).toHaveBeenCalledTimes(statements)
    expect(later.mock.calls).toEqual(Array(5).fill([[]]))
    pending[0]!()
    await vi.advanceTimersByTimeAsync(0)
    void read('org-a').then(later)
    await vi.advanceTimersByTimeAsync(0)
    expect(query).toHaveBeenCalledTimes(statements)
    expect(later).toHaveBeenCalledTimes(6)
    expect(timedOut()).toBe(2)
    expect(vi.getTimerCount()).toBe(0)

    pending[1]!()
    await vi.advanceTimersByTimeAsync(0)
    query.mockResolvedValueOnce([{ timezones: ['Asia/Kolkata'] }])
    expect(await read('org-a')).toEqual(['Asia/Kolkata'])
    expect(query).toHaveBeenCalledTimes(statements + 1)
  })
  it('gives each of several reads at one moment its own list', async () => {
    const answers: Array<(rows: unknown[]) => void> = []
    const query = vi.fn((sql: string) => sql.includes('to_regclass') ? Promise.resolve(present)
      : new Promise<unknown[]>(resolve => { answers.push(resolve) }))
    const { read, warn } = reader(query)
    const both = [read('org-a'), read('org-b')]
    await vi.waitFor(() => { expect(answers).toHaveLength(2) })
    answers[1]!([{ timezones: ['Asia/Kolkata'] }])
    answers[0]!([{ timezones: ['Europe/London'] }])
    expect(await Promise.all(both)).toEqual([['Europe/London'], ['Asia/Kolkata']])
    expect(warn).not.toHaveBeenCalled()
  })
  it('leaves no timer behind after a normal read', async () => {
    vi.useFakeTimers()
    const { read } = reader(vi.fn().mockResolvedValueOnce(present).mockResolvedValueOnce([{ timezones: ['Asia/Kathmandu'] }]))
    expect(await read('org-a')).toEqual(['Asia/Kathmandu'])
    expect(vi.getTimerCount()).toBe(0)
  })
})

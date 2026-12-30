/**
 * #5812 final-review follow-up: every sheet-scoped DingTalk group destination route refuses a
 * soft-deleted / absent sheet AFTER the capability check (no liveness oracle), and fails CLOSED
 * when the liveness lookup itself errors.
 *
 * The destination service is mocked (it is the only path to the DingTalk sender), and global
 * fetch is stubbed as a tripwire so no test can ever reach a real robot webhook.
 */
import express from 'express'
import request from 'supertest'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { usePinnedServer } from '../utils/pinned-server'

const SHEET_ID = 'sheet_dt_liveness'
const DESTINATION_ID = 'dt_liveness_1'

type Liveness = 'live' | 'deleted' | 'absent' | 'error'

const pinned = usePinnedServer()

function makeDestination(overrides: Record<string, unknown> = {}) {
  return {
    id: DESTINATION_ID,
    name: 'Ops',
    webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=redacted',
    enabled: true,
    scope: 'sheet',
    sheetId: SHEET_ID,
    createdBy: 'user_1',
    createdAt: '2026-09-16T00:00:00.000Z',
    ...overrides,
  }
}

async function buildApp(options: {
  liveness: Liveness
  strict?: boolean
  sessionOrgId?: string
  canManageAutomation?: boolean
  capabilityError?: Error
  livenessErrorCode?: unknown
}) {
  vi.resetModules()

  const service = {
    listDestinations: vi.fn(async () => [makeDestination()]),
    createDestination: vi.fn(async () => makeDestination()),
    updateDestination: vi.fn(async () => makeDestination()),
    deleteDestination: vi.fn(async () => undefined),
    getDestinationById: vi.fn(async () => makeDestination()),
    listDeliveries: vi.fn(async () => []),
    testSend: vi.fn(async () => ({ ok: true })),
  }
  // Both lookups are ID-AWARE: the configured answer belongs to SHEET_ID only. Any other sheet id is
  // unauthorized (capability) and reads as LIVE (liveness — the dangerous default), so a route that
  // checks a different sheet than the one it was asked about cannot pass the refusal cases below.
  const resolveSheetCapabilitiesForUser = vi.fn(async (_query: unknown, sheetId: string, _userId: string, sessionOrgId?: string) => {
    if (sheetId !== SHEET_ID || (options.strict && sessionOrgId !== 'owner')) {
      return { capabilities: { canManageAutomation: false }, isAdminRole: false, permissions: [] }
    }
    if (options.capabilityError) throw options.capabilityError
    return {
      capabilities: { canManageAutomation: options.canManageAutomation ?? true },
      isAdminRole: false,
      permissions: [],
    }
  })
  const livenessCalls: string[] = []
  const query = vi.fn(async (sql: string, params: unknown[]) => {
    // Which of the sheets are of the organization: SHEET_ID is the owner's, any other id is nobody's.
    if (/JOIN meta_bases/.test(sql) && Array.isArray(params[0])) {
      const rows = params[0].includes(SHEET_ID) && params[1] === 'owner' ? [{ id: SHEET_ID }] : []
      return { rows, rowCount: rows.length }
    }
    if (/FROM meta_sheets/.test(sql)) {
      livenessCalls.push(String(params[0]))
      if (params[0] !== SHEET_ID) return { rows: [{ deleted_at: null }], rowCount: 1 }
      if (options.liveness === 'error') {
        const code = 'livenessErrorCode' in options ? options.livenessErrorCode : '57P01'
        throw Object.assign(new Error('connection terminated secret-host'), { code })
      }
      if (options.liveness === 'absent') return { rows: [], rowCount: 0 }
      return {
        rows: [{ deleted_at: options.liveness === 'deleted' ? new Date('2026-09-15T00:00:00Z') : null }],
        rowCount: 1,
      }
    }
    return { rows: [{ ok: 1 }], rowCount: 1 }
  })
  const authenticate = (req: any, _res: any, next: () => void) => {
    req.user = { id: 'user_1', roles: [], perms: ['workflow:write'], tenantId: 'unverified' }
    req.authenticatedTenantId = options.sessionOrgId
    next()
  }

  vi.doMock('../../src/middleware/auth', () => ({ authenticate, authMiddleware: authenticate, default: authenticate }))
  vi.doMock('../../src/db/db', () => ({ db: {} }))
  vi.doMock('../../src/db/pg', () => ({ query }))
  vi.doMock('../../src/multitable/sheet-capabilities', () => ({ resolveSheetCapabilitiesForUser }))
  vi.doMock('../../src/multitable/dingtalk-group-destination-service', () => ({
    DingTalkGroupDestinationService: vi.fn(() => service),
  }))

  if (options.strict) vi.spyOn(await import('../../src/org/multi-org-mode'), 'isMultiOrgStrict').mockReturnValue(true)
  const { apiTokensRouter } = await import('../../src/routes/api-tokens')
  // Same module instance the router just loaded (registry was reset above, not since).
  const { Logger } = await import('../../src/core/logger')
  const loggerError = vi.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined)
  const app = express()
  app.use(express.json())
  app.use(apiTokensRouter())
  pinned.setApp(app)
  return { service, resolveSheetCapabilitiesForUser, livenessCalls, loggerError }
}

type Service = Awaited<ReturnType<typeof buildApp>>['service']

interface RouteCase {
  name: string
  kind: 'send' | 'write' | 'read'
  call: (sheetId?: string) => request.Test
  serviceMethod: keyof Service
}

const base = () => request(pinned.url())

const ROUTES: RouteCase[] = [
  {
    name: 'GET /dingtalk-groups (list)',
    kind: 'read',
    call: (sheetId = SHEET_ID) => base().get('/api/multitable/dingtalk-groups').query({ sheetId }),
    serviceMethod: 'listDestinations',
  },
  {
    name: 'POST /dingtalk-groups (create)',
    kind: 'write',
    call: (sheetId = SHEET_ID) => base().post('/api/multitable/dingtalk-groups').send({
      name: 'Ops',
      webhookUrl: 'https://oapi.dingtalk.com/robot/send?access_token=redacted',
      scope: 'sheet',
      sheetId,
    }),
    serviceMethod: 'createDestination',
  },
  {
    name: 'PATCH /dingtalk-groups/:id (update)',
    kind: 'write',
    call: (sheetId = SHEET_ID) => base().patch(`/api/multitable/dingtalk-groups/${DESTINATION_ID}`).query({ sheetId }).send({ name: 'Renamed' }),
    serviceMethod: 'updateDestination',
  },
  {
    name: 'DELETE /dingtalk-groups/:id (delete)',
    kind: 'write',
    call: (sheetId = SHEET_ID) => base().delete(`/api/multitable/dingtalk-groups/${DESTINATION_ID}`).query({ sheetId }),
    serviceMethod: 'deleteDestination',
  },
  {
    name: 'GET /dingtalk-groups/:id/deliveries',
    kind: 'read',
    call: (sheetId = SHEET_ID) => base().get(`/api/multitable/dingtalk-groups/${DESTINATION_ID}/deliveries`).query({ sheetId }),
    serviceMethod: 'getDestinationById',
  },
  {
    name: 'POST /dingtalk-groups/:id/test-send',
    kind: 'send',
    call: (sheetId = SHEET_ID) => base().post(`/api/multitable/dingtalk-groups/${DESTINATION_ID}/test-send`).query({ sheetId }).send({ subject: 'T', content: 'B' }),
    serviceMethod: 'testSend',
  },
]

function expectNoServiceCall(service: Service) {
  for (const fn of Object.values(service)) expect(fn).not.toHaveBeenCalled()
}

describe('DingTalk group sheet-scoped routes refuse non-live sheets (capability first, fail closed)', () => {
  let fetchSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    fetchSpy = vi.fn(async () => {
      throw new Error('real network call attempted in a unit test')
    })
    vi.stubGlobal('fetch', fetchSpy)
  })

  afterEach(() => {
    expect(fetchSpy).not.toHaveBeenCalled()
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
    vi.resetModules()
  })

  it('strict mode requires a verified organization even for private destinations', async () => {
    const { service } = await buildApp({ liveness: 'live', strict: true })
    const res = await base().get('/api/multitable/dingtalk-groups').set('x-tenant-id', 'unverified')
    expect(res.status).toBe(403)
    expect(res.body.error.code).toBe('SESSION_ORG_REQUIRED')
    expectNoServiceCall(service)
  })

  it('passes only the verified organization to a manual test in strict mode', async () => {
    const { service } = await buildApp({ liveness: 'live', strict: true, sessionOrgId: 'owner' })
    const res = await base().post(`/api/multitable/dingtalk-groups/${DESTINATION_ID}/test-send`).set('x-tenant-id', 'other').send({})
    expect(res.status).toBe(204)
    expect(service.testSend).toHaveBeenCalledWith(DESTINATION_ID, 'user_1', {}, undefined, undefined, 'owner')
  })

  describe.each(ROUTES)('$name', (route) => {
    it('strict mode treats a sheet outside the session organization as absent', async () => {
      const { service, resolveSheetCapabilitiesForUser, livenessCalls } = await buildApp({ liveness: 'live', strict: true, sessionOrgId: 'other' })
      const missing = await route.call('missing')
      const res = await route.call()
      expect([res.status, res.text]).toEqual([missing.status, missing.text])
      expect(res.status).toBe(404)
      expect(res.body.error.code).toBe('NOT_FOUND')
      expect(resolveSheetCapabilitiesForUser).toHaveBeenCalledWith(expect.any(Function), SHEET_ID, 'user_1', 'other')
      expect(livenessCalls).toEqual([])
      expectNoServiceCall(service)
    })

    it('strict mode reaches the service for a live sheet of the session organization', async () => {
      const { service } = await buildApp({ liveness: 'live', strict: true, sessionOrgId: 'owner' })
      const res = await route.call()
      expect(res.status, res.text).toBeLessThan(300)
      expect(service[route.serviceMethod]).toHaveBeenCalledTimes(1)
    })

    it('deleted sheet -> 404 SHEET_DELETED, service/sender never called', async () => {
      const { service, livenessCalls } = await buildApp({ liveness: 'deleted' })
      const res = await route.call()
      expect(res.status).toBe(404)
      expect(res.body.ok).toBe(false)
      expect(res.body.error.code).toBe('SHEET_DELETED')
      expect(JSON.stringify(res.body)).not.toContain(SHEET_ID)
      expect(livenessCalls).toEqual([SHEET_ID])
      expectNoServiceCall(service)
    })

    it('absent sheet -> 404 NOT_FOUND (Sheet not found), service never called', async () => {
      const { service } = await buildApp({ liveness: 'absent' })
      const res = await route.call()
      expect(res.status).toBe(404)
      expect(res.body).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'Sheet not found' } })
      expectNoServiceCall(service)
    })

    it('live sheet -> reaches the service', async () => {
      const { service, livenessCalls, resolveSheetCapabilitiesForUser } = await buildApp({ liveness: 'live' })
      const res = await route.call()
      expect(res.status).toBeLessThan(300)
      expect(service[route.serviceMethod]).toHaveBeenCalledTimes(1)
      // Both gates ran on the requested sheet (a gate that asked about another id would read "live").
      expect(resolveSheetCapabilitiesForUser).toHaveBeenCalledWith(expect.any(Function), SHEET_ID, 'user_1')
      expect(livenessCalls).toEqual([SHEET_ID])
    })

    it('capability denied -> identical 403 for live and deleted sheets (no liveness oracle)', async () => {
      const bodies: unknown[] = []
      for (const liveness of ['live', 'deleted', 'absent'] as const) {
        const { service, livenessCalls, resolveSheetCapabilitiesForUser } = await buildApp({ liveness, canManageAutomation: false })
        const res = await route.call()
        expect(res.status).toBe(403)
        bodies.push(res.body)
        // The denial is the requested sheet's, not some other id's.
        expect(resolveSheetCapabilitiesForUser).toHaveBeenCalledWith(expect.any(Function), SHEET_ID, 'user_1')
        expect(livenessCalls).toEqual([])
        expectNoServiceCall(service)
      }
      expect(bodies[1]).toEqual(bodies[0])
      expect(bodies[2]).toEqual(bodies[0])
      expect(bodies[0]).toEqual({ ok: false, error: { code: 'FORBIDDEN' } })
    })

    it('liveness lookup failure -> refused (fail closed), values-free, service never called', async () => {
      const { service } = await buildApp({ liveness: 'error' })
      const res = await route.call()
      expect(res.status).toBe(500)
      expect(res.body).toEqual({
        ok: false,
        error: { code: 'SHEET_STATE_CHECK_FAILED', message: 'Failed to resolve sheet state' },
      })
      expect(JSON.stringify(res.body)).not.toContain('secret-host')
      expectNoServiceCall(service)
    })

    it('capability lookup failure -> handled values-free 500 (no hang, no raw message), no liveness, service never called', async () => {
      const { service, livenessCalls, loggerError, resolveSheetCapabilitiesForUser } = await buildApp({
        liveness: 'live',
        capabilityError: Object.assign(new Error('permission lookup exploded secret-host'), { code: '53300' }),
      })
      const res = await route.call().timeout(3000)
      expect(res.status).toBe(500)
      expect(res.body).toEqual({
        ok: false,
        error: { code: 'SHEET_ACCESS_CHECK_FAILED', message: 'Failed to resolve sheet access' },
      })
      expect(resolveSheetCapabilitiesForUser).toHaveBeenCalledWith(expect.any(Function), SHEET_ID, 'user_1')
      expect(livenessCalls).toEqual([])
      expectNoServiceCall(service)
      const logged = loggerError.mock.calls.map((call) => String(call[0])).join(' ')
      expect(logged).toContain('capability lookup failed (code=53300)')
      expect(logged).not.toContain('secret-host')
      expect(logged).not.toContain(SHEET_ID)
    })
  })

  describe('liveness failure log only carries an identifier-shaped code', () => {
    it.each([
      ['57P01', 'code=57P01'],
      ['ECONNREFUSED', 'code=ECONNREFUSED'],
      ['connect to secret-host:5432 failed', 'code=unknown'],
      ['57P01 secret-host', 'code=unknown'],
      [42, 'code=unknown'],
      [undefined, 'code=unknown'],
    ])('code %j -> %s', async (code, expected) => {
      const { loggerError } = await buildApp({ liveness: 'error', livenessErrorCode: code })
      const res = await base().get('/api/multitable/dingtalk-groups').query({ sheetId: SHEET_ID })
      expect(res.status).toBe(500)
      const logged = loggerError.mock.calls.map((call) => String(call[0]))
      expect(logged).toEqual([`DingTalk group sheet liveness lookup failed (${expected})`])
      expect(logged.join('')).not.toContain('secret-host')
      expect(logged.join('')).not.toContain(SHEET_ID)
    })
  })

  it('private / org destinations (no sheetId) do not consult sheet liveness', async () => {
    const { service, livenessCalls, resolveSheetCapabilitiesForUser } = await buildApp({ liveness: 'error' })
    const res = await base().get('/api/multitable/dingtalk-groups')
    expect(res.status).toBe(200)
    expect(service.listDestinations).toHaveBeenCalledWith('user_1', undefined, undefined)
    expect(livenessCalls).toEqual([])
    expect(resolveSheetCapabilitiesForUser).not.toHaveBeenCalled()
  })

  /**
   * The deliveries route loads history by destination id alone, so after the sheet gate passes it
   * must also require the destination to be bound to the sheet the gate just checked. Otherwise a
   * caller authorized on one live sheet reads the delivery history (subjects and bodies) of a
   * destination bound to another — possibly soft-deleted — sheet.
   */
  it('GET /dingtalk-groups/:id/deliveries refuses a destination bound to another sheet even though the queried sheet is live and authorized', async () => {
    const { service, livenessCalls, resolveSheetCapabilitiesForUser } = await buildApp({ liveness: 'live' })
    service.getDestinationById.mockResolvedValue(makeDestination({ sheetId: 'sheet_other' }))
    const res = await base()
      .get(`/api/multitable/dingtalk-groups/${DESTINATION_ID}/deliveries`)
      .query({ sheetId: SHEET_ID })
    expect(res.status).toBe(403)
    expect(res.body).toEqual({ ok: false, error: { code: 'FORBIDDEN' } })
    // The gate PASSED for the queried sheet: the refusal comes from the binding check.
    expect(resolveSheetCapabilitiesForUser).toHaveBeenCalledWith(expect.any(Function), SHEET_ID, 'user_1')
    expect(livenessCalls).toEqual([SHEET_ID])
    expect(service.getDestinationById).toHaveBeenCalledWith(DESTINATION_ID)
    expect(service.listDeliveries).not.toHaveBeenCalled()
  })

  /**
   * Pin for the array-form query `?sheetId=a&sheetId=b`. Express parses it as string[], and the
   * route's `getSheetId` reads any non-string as '' — so the request is handled as if it carried NO
   * sheetId: neither the capability nor the liveness lookup runs (even though SHEET_ID is configured
   * as deleted here), and the service receives `undefined`.
   *
   * That is safe only because of the second boundary:
   *   - PATCH / DELETE / test-send: the service refuses a sheet-bound destination when no sheetId is
   *     supplied — dingtalk-group-destination-service.test.ts, "a destination bound to a soft-deleted
   *     sheet refuses no sheetId". The mocked service below rejects the way the real one does for
   *     such a row.
   *   - deliveries: the route's own binding check compares the row's sheet with '' and refuses.
   *   - list: the service's no-sheet branch lists only org rows the caller is an active member of and
   *     the caller's own private rows; it has no sheet-bound branch.
   * If the parsing ever changes (say, to take the first element), this pin goes red on purpose: the
   * gate must then run on whatever value is used.
   */
  describe('array-form sheetId (?sheetId=a&sheetId=b) is handled as no sheetId', () => {
    const ARRAY_QUERY = `sheetId=${SHEET_ID}&sheetId=sheet_other`
    const destinationPath = `/api/multitable/dingtalk-groups/${DESTINATION_ID}`

    it('GET /dingtalk-groups (list) -> no lookups, service gets undefined sheetId', async () => {
      const { service, livenessCalls, resolveSheetCapabilitiesForUser } = await buildApp({ liveness: 'deleted' })
      const res = await base().get('/api/multitable/dingtalk-groups').query(ARRAY_QUERY)
      expect(res.status).toBe(200)
      expect(resolveSheetCapabilitiesForUser).not.toHaveBeenCalled()
      expect(livenessCalls).toEqual([])
      expect(service.listDestinations).toHaveBeenCalledTimes(1)
      expect(service.listDestinations).toHaveBeenCalledWith('user_1', undefined, undefined)
    })

    it.each([
      {
        name: 'PATCH /dingtalk-groups/:id (update)',
        method: 'updateDestination' as const,
        call: () => base().patch(destinationPath).query(ARRAY_QUERY).send({ name: 'Renamed' }),
        args: [DESTINATION_ID, 'user_1', expect.objectContaining({ name: 'Renamed' }), undefined, undefined],
      },
      {
        name: 'DELETE /dingtalk-groups/:id (delete)',
        method: 'deleteDestination' as const,
        call: () => base().delete(destinationPath).query(ARRAY_QUERY),
        args: [DESTINATION_ID, 'user_1', undefined, undefined],
      },
      {
        name: 'POST /dingtalk-groups/:id/test-send',
        method: 'testSend' as const,
        call: () => base().post(`${destinationPath}/test-send`).query(ARRAY_QUERY).send({ subject: 'T', content: 'B' }),
        args: [DESTINATION_ID, 'user_1', { subject: 'T', content: 'B' }, undefined, undefined],
      },
    ])('$name -> no lookups, service gets undefined sheetId and refuses the sheet-bound row', async ({ method, call, args }) => {
      const { service, livenessCalls, resolveSheetCapabilitiesForUser } = await buildApp({ liveness: 'deleted' })
      service[method].mockRejectedValue(new Error('Not authorized'))
      const res = await call()
      expect(res.status).toBe(403)
      expect(res.body.error.code).toBe('FORBIDDEN')
      expect(resolveSheetCapabilitiesForUser).not.toHaveBeenCalled()
      expect(livenessCalls).toEqual([])
      expect(service[method]).toHaveBeenCalledTimes(1)
      expect(service[method]).toHaveBeenCalledWith(...args)
    })

    it('GET /dingtalk-groups/:id/deliveries -> no lookups, the route binding check refuses the sheet-bound row', async () => {
      const { service, livenessCalls, resolveSheetCapabilitiesForUser } = await buildApp({ liveness: 'deleted' })
      const res = await base().get(`${destinationPath}/deliveries`).query(ARRAY_QUERY)
      expect(res.status).toBe(403)
      expect(res.body).toEqual({ ok: false, error: { code: 'FORBIDDEN' } })
      expect(resolveSheetCapabilitiesForUser).not.toHaveBeenCalled()
      expect(livenessCalls).toEqual([])
      expect(service.getDestinationById).toHaveBeenCalledWith(DESTINATION_ID)
      expect(service.listDeliveries).not.toHaveBeenCalled()
    })
  })
})

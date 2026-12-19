import { createRequire } from 'node:module'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const pluginPath = require.resolve('../../../../plugins/plugin-attendance/index.cjs')
const session = require('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs')
const timezone = require('../../../../plugins/plugin-attendance/lib/attendance-timezone-runtime.cjs')
const sessionOrg = 'org-session'
const profileOrg = 'org-profile'
const id = '11111111-1111-4111-8111-111111111111'
const actor = 'requester'
type Input = { orgId: string; requestNamedOrgId: string | null }
type Command = { routeVariant: string; routeInput: Input }
type Frame = { orgId: string; client: { requestNamedOrgId: string | null } }

describe.each([false, true])('AOI-1 handoffs with enforcement %s', (enforce) => {
  let tripOrg = sessionOrg
  let member = true
  const query = vi.fn(async (sql: string, args: unknown[] = []) => {
    if (sql === 'SELECT value FROM system_configs WHERE key = $1') {
      return [{ value: JSON.stringify({ punchPolicy: { outdoor: { requireApproval: true } } }) }]
    }
    if (sql === "SELECT org_id FROM attendance_requests WHERE id=$1 AND request_type='business_trip'") {
      return [{ org_id: tripOrg }]
    }
    if (sql === 'SELECT * FROM attendance_requests WHERE id = $1 AND org_id = $2' && args[1] === tripOrg) {
      return [{ id, org_id: tripOrg, user_id: actor, request_type: 'business_trip', work_date: '2026-12-02' }]
    }
    // #7134's request detail reads the row with its applicant name, decision cursor and snapshot in one statement.
    if (sql.includes('FROM attendance_requests ar LEFT JOIN approval_instances ai') && args[1] === tripOrg) {
      return [{ id, org_id: tripOrg, user_id: actor, request_type: 'business_trip', work_date: '2026-12-02' }]
    }
    if (sql.includes('FOR SHARE OF u,uo') && member && args[0] === actor && args[1] === tripOrg) {
      return [{ id: actor }]
    }
    return []
  })
  const execute = vi.fn(async (_command: Command) => ({ kind: 'executed', response: { ok: true } }))
  const online = vi.fn(async (_frame: Frame, _prepared: { input: Command }) => ({ receipt: { status: 202, body: { ok: true } } }))
  const probe = vi.fn(async (_frame: Frame) => null)
  const handlers = new Map<string, (req: unknown, res: unknown) => Promise<unknown>>()
  let plugin: { deactivate(): Promise<void> }
  beforeAll(async () => {
    vi.stubEnv('RBAC_BYPASS', 'true')
    vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', 'off')
    vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', enforce ? 'true' : 'false')
    session.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
    // Exercise the two real punch handoffs once timezone preparation has succeeded.
    const stub = vi.spyOn(timezone, 'createAttendanceTimezoneRuntime').mockReturnValue({
      prepareLivePunch: async () => ({
        workDate: '2026-12-02', context: {}, timezone: 'UTC', resolution: { kind: 'unresolved' },
      }),
    })
    delete require.cache[pluginPath]
    const loaded = require(pluginPath)
    plugin = loaded
    const db = { query, transaction: (fn: (trx: { query: typeof query }) => unknown) => fn({ query }) }
    await loaded.activate({
      api: { database: db, events: { emit: vi.fn() }, http: {
        addRoute(method: string, path: string, handler: (req: unknown, res: unknown) => Promise<unknown>) {
          handlers.set(method + ' ' + path, handler)
        },
      } },
      services: { attendanceW4SegmentCalculation: {
        resolveOrgSegmentCalculationPosture: async () => ({ effectiveState: 'legacy', referenceSegments: false }),
        createRequestOperationBoundary: () => ({ execute }),
        createLiveScheduledBoundary: () => ({ probeOnlinePunchReplay: probe, executeOnlinePunch: online }),
        issueAttendanceFrozenContextV1: vi.fn(), applyMergePolicyPure: vi.fn(), computeOuterSourceDefinitionFingerprintV1: vi.fn(),
      } },
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    })
    stub.mockRestore()
  })
  afterAll(async () => {
    try { await plugin.deactivate() } finally {
      delete require.cache[pluginPath]
      session.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false
      vi.unstubAllEnvs()
    }
  })
  async function call(route: string, body: object = {}, claim: string | null = sessionOrg) {
    const response = {
      statusCode: 200, body: undefined as unknown,
      status(code: number) { this.statusCode = code; return this },
      json(value: unknown) { this.body = value; return this },
    }
    await handlers.get(route)!({
      user: { id: actor, orgId: profileOrg }, authenticatedTenantId: claim, body, query: {}, params: { id },
      headers: {}, get: () => undefined,
    }, response)
    return response
  }

  it.each([false, true])('field punch passes the named org to Lock-11 (online %s)', async (withOperation) => {
    const result = await call('POST /api/attendance/punch', {
      eventType: 'check_in', meta: { outdoor: true }, ...(withOperation ? { operationId: id } : {}),
    })
    expect(result.statusCode, JSON.stringify(result.body)).toBe(202)
    const orgId = enforce ? sessionOrg : profileOrg
    const requestNamedOrgId = enforce ? sessionOrg : null
    const command = { routeVariant: 'outdoor', routeInput: expect.objectContaining({ orgId, requestNamedOrgId }) }
    if (withOperation) {
      const frame = expect.objectContaining({ orgId, client: expect.objectContaining({ requestNamedOrgId }) })
      expect(probe).toHaveBeenCalledWith(frame)
      expect(online).toHaveBeenCalledWith(frame, { kind: 'outdoor', input: expect.objectContaining(command) })
    } else {
      expect(execute).toHaveBeenCalledWith(expect.objectContaining(command))
    }
  })

  it('binds business-trip detail and its membership check to the same org', async () => {
    const route = 'GET /api/attendance/requests/:id'
    tripOrg = enforce ? sessionOrg : profileOrg
    member = false
    const denied = await call(route)
    expect(denied).toMatchObject({ statusCode: 403, body: { error: { code: 'ATTENDANCE_TRIP_MEMBER_REQUIRED' } } })
    expect(query.mock.calls.some(([sql, args]) => sql.includes('FOR SHARE OF u,uo') && args?.[1] === tripOrg)).toBe(true)
    member = true
    expect(await call(route)).toMatchObject({ statusCode: 200, body: { data: { request: { id } } } })
    tripOrg = enforce ? profileOrg : sessionOrg
    expect(await call(route)).toMatchObject({ statusCode: 404, body: { error: { code: 'NOT_FOUND' } } })
  })

  it('keeps dispatch authorization and Lock-11 in the same organization', async () => {
    const route = 'POST /api/attendance/schedule-dispatch-requests'
    const payload = { userId: 'assignee', startDate: '2026-12-02', targetScheduleGroupId: id, targetShiftId: id }
    execute.mockClear()
    for (const claim of [sessionOrg, null]) {
      const result = await call(route, payload, claim)
      if (enforce) {
        expect(result).toMatchObject(claim
          ? { statusCode: 404, body: { error: { code: 'NOT_FOUND' } } }
          : { statusCode: 403, body: { error: { code: 'SESSION_ORG_REQUIRED' } } })
        expect(execute).not.toHaveBeenCalled()
      } else {
        expect(result.statusCode).toBe(201)
        expect(execute).toHaveBeenCalledWith(expect.objectContaining({
          routeInput: expect.objectContaining({ orgId: profileOrg, requestNamedOrgId: null }),
        }))
      }
    }
  })
})

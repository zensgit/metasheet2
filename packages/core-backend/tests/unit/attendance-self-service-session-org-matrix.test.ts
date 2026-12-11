import { AsyncLocalStorage } from 'node:async_hooks'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

const require = createRequire(import.meta.url)
const pluginDir = resolve(__dirname, '../../../../plugins/plugin-attendance')
const fixturePath = resolve(__dirname, '../fixtures/attendance/self-service-session-org-aoi0.json')

const SESSION = 'org-session'
const PROFILE = 'org-profile'
const SELECTOR = 'org-selected'
const ID = '11111111-1111-4111-8111-111111111111'
const OTHER_ID = '22222222-2222-4222-8222-222222222222'
const DAY = '2026-12-02'

type Route = { id: string; method: string; path: string; body?: Record<string, unknown> }
const routes: Route[] = [
  { id: 'P30916', method: 'POST', path: '/punch', body: { eventType: 'check_in', operationId: ID } },
  { id: 'P31402', method: 'GET', path: '/punch/events' },
  { id: 'P37784', method: 'POST', path: '/requests', body: {
    workDate: DAY, requestType: 'missed_check_in', requestedInAt: DAY + 'T09:00:00.000Z',
  } },
  { id: 'P37865', method: 'GET', path: '/requests' },
  { id: 'P37960', method: 'GET', path: '/requests/:id' },
  { id: 'P38153', method: 'GET', path: '/requests/:id/cancel-round' },
  { id: 'P38191', method: 'POST', path: '/requests/:id/cancel-round' },
  { id: 'P38318', method: 'POST', path: '/requests/:id/cancel-round/actions', body: { action: 'reject' } },
  { id: 'P38386', method: 'POST', path: '/requests/:id/cancel-round/withdraw' },
  { id: 'P38481', method: 'GET', path: '/cancel-rounds/pending' },
  { id: 'P38556', method: 'POST', path: '/schedule-dispatch-requests', body: {
    userId: 'assignee', startDate: DAY, targetScheduleGroupId: ID, targetShiftId: OTHER_ID,
  } },
  { id: 'P38733', method: 'GET', path: '/schedule-dispatch-requests/:id' },
  { id: 'P38774', method: 'POST', path: '/schedule-dispatch-requests/:id/cancel' },
  { id: 'P38838', method: 'POST', path: '/shift-swap-requests', body: {
    requesterAssignmentId: ID, counterpartyAssignmentId: OTHER_ID,
  } },
  { id: 'P38965', method: 'GET', path: '/shift-swap-requests' },
  { id: 'P39022', method: 'GET', path: '/shift-swap-requests/:id' },
  { id: 'P39131', method: 'POST', path: '/shift-swap-requests/:id/accept' },
  { id: 'P39137', method: 'POST', path: '/shift-swap-requests/:id/reject' },
  { id: 'P39143', method: 'POST', path: '/shift-swap-requests/:id/cancel' },
  { id: 'P52517', method: 'GET', path: '/leave-balances/me' },
  { id: 'P52566', method: 'GET', path: '/rules/me' },
]

const cases = ['unnamed', 'selector', 'claimless'] as const
type Case = typeof cases[number]
type Mode = 'off' | 'shadow' | 'enforce'
type Call = [string, ...unknown[]]
type Run = { status: number; json: string; calls: Call[] }
type Outputs = Record<string, Record<Case, Run>>
type Delta = { routeFamily: string; outcome: string; count: number; categories: Record<string, string> }
type Recorder = {
  flush(): Promise<{ ok: boolean }>
  whenIdleForTesting(): Promise<void>
  snapshotForTesting(): { calibrated: boolean; deltas: Delta[] }
}
type Handler = (req: unknown, res: unknown, next: () => void) => Promise<unknown>

// AOI-0 (302924d7) ran exactly this harness to produce the golden. The fixture contains the
// actual JSON bytes, SQL text (including whitespace), parameter values and boundary inputs.
// Repeated statements are stored once. No git history or census checkout is needed in CI.
type Golden = {
  statements: string[]
  routes: Record<string, { route: string; cases: Record<Case, Omit<Run, 'calls'> & { calls: [number, ...unknown[]][] }> }>
}
const golden: Golden = JSON.parse(readFileSync(fixturePath, 'utf8'))
function expected(id: string, key: Case): Run {
  const entry = golden.routes[id].cases[key]
  return { ...entry, calls: entry.calls.map(([index, ...args]) => [golden.statements[index], ...args]) }
}

function input(route: Route, variant: Case) {
  const useClaim = variant !== 'claimless'
  // Leave the original group actor guard in charge of T0 dispatch access.
  return {
    user: { id: 'actor', ...(useClaim && route.id !== 'P38556' ? { orgId: PROFILE } : {}) },
    authenticatedTenantId: useClaim ? SESSION : undefined,
    headers: {}, query: variant === 'selector' ? { orgId: SELECTOR } : {},
    params: { id: ID }, body: { ...route.body }, correlationId: 'matrix-request',
    get: () => undefined, ip: null,
  }
}

async function runMatrix(mode: Mode): Promise<{ routes: Outputs; deltas: Delta[]; otherUser: Run[] }> {
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', mode === 'enforce' ? 'true' : '')
  vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', mode === 'shadow' ? 'shadow' : '')
  vi.stubEnv('ATTENDANCE_JOB_ORG_FANOUT_V1', '')
  vi.stubEnv('RBAC_BYPASS', 'true')
  vi.stubEnv('ATTENDANCE_CANCEL_ROUND_ENTRY_ENABLED', 'true')

  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(pluginDir + '/')) delete require.cache[key]
  }
  if (mode === 'enforce') {
    const session = require(resolve(pluginDir, 'lib/attendance-session-org.cjs'))
    session.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
  }

  // Capture the business handle only. Background jobs run outside the request's async scope.
  // Give the real shadow recorder its own handle so membership SQL on the business handle is
  // always in the golden comparison, even if a recorder elsewhere uses the same statement.
  const scope = new AsyncLocalStorage<Call[]>()
  function mark(name: string, ...params: unknown[]) {
    scope.getStore()?.push([name, ...structuredClone(params)])
  }
  type Query = (sql: string, params?: unknown[]) => Promise<Record<string, unknown>[]>
  const db = {
    query: async (sql: string, params?: unknown[]) => {
      mark(sql, params ?? [])
      if (sql.includes('FROM user_permissions') && params?.[1] === 'attendance:read') return [{ allowed: true }]
      if (sql === 'SELECT org_id FROM user_orgs WHERE user_id = $1 AND is_active = true') {
        return [{ org_id: SELECTOR }, { org_id: SESSION }]
      }
      return []
    },
    transaction: async (fn: (trx: { query: Query }) => Promise<unknown>) => {
      mark('BEGIN')
      try {
        const result = await fn({ query: db.query })
        mark('COMMIT')
        return result
      } catch (error) {
        mark('ROLLBACK')
        throw error
      }
    },
  }
  let recorder: Recorder | undefined
  if (mode === 'shadow') {
    const shadow = require(resolve(pluginDir, 'lib/attendance-session-org-shadow.cjs'))
    const create = shadow.createAttendanceSessionOrgShadowRecorderV1
    const observer = {
      poolHeadroom: () => ({ total: 2, idle: 2, waiting: 0, max: 20 }),
      transaction: async (fn: (trx: unknown) => Promise<unknown>) => fn({
        query: async (sql: string) => {
          if (sql === shadow.HEARTBEAT_SQL) return [{ db_now_ms: Date.now() }]
          if (sql === shadow.INSERT_SAMPLE_SQL) return [{ inserted: true }]
          return []
        },
      }),
    }
    shadow.createAttendanceSessionOrgShadowRecorderV1 = (options: object) => {
      recorder = create({ ...options, db: observer })
      return recorder
    }
  }

  const handlers = new Map<string, Handler>()
  const plugin = require(resolve(pluginDir, 'index.cjs'))
  async function invoke(route: Route, req: object) {
    const handler = handlers.get(route.method + ' /api/attendance' + route.path)
    if (!handler) throw new Error('unregistered matrix route ' + route.id)
    const calls: Call[] = []
    const response = {
      statusCode: 200, bytes: '', headersSent: false,
      status(code: number) { this.statusCode = code; return this },
      json(body: unknown) { this.bytes = JSON.stringify(body); this.headersSent = true; return this },
    }
    await scope.run(calls, () => handler(req, response, () => undefined))
    expect(response.headersSent, 'no response from ' + route.id).toBe(true)
    return { status: response.statusCode, json: response.bytes, calls }
  }

  const out: Outputs = {}
  const unexpectedPort = () => { throw new Error('unexpected matrix port call') }
  try {
    await plugin.activate({
      api: {
        database: db, events: { emit: () => undefined },
        http: { addRoute(method: string, path: string, handler: Handler) { handlers.set(method + ' ' + path, handler) } },
      },
      services: {
        approvalCancelRoundEntry: {
          canReadDocument: unexpectedPort, readRoundSummary: unexpectedPort, launch: unexpectedPort,
          decide: unexpectedPort, withdraw: unexpectedPort,
          listSeatedPendingRounds: async (userId: string) => {
            mark('listSeatedPendingRounds', userId)
            return [{ documentInstanceId: 'document' }]
          },
        },
        attendanceW4SegmentCalculation: {
          resolveOrgSegmentCalculationPosture: async () => ({ effectiveState: 'legacy', referenceSegments: false }),
          acquireTimezoneRuntimeLocks: async (_trx: unknown, args: unknown) => { mark('acquireTimezoneRuntimeLocks', args) },
          applyMergePolicyPure: unexpectedPort, computeOuterSourceDefinitionFingerprintV1: unexpectedPort,
          issueAttendanceFrozenContextV1: unexpectedPort,
          createLiveScheduledBoundary: () => ({
            probeOnlinePunchReplay: async (frame: unknown) => {
              mark('probeOnlinePunchReplay', frame)
              return { status: 200, body: { ok: true, data: { replayed: true } } }
            },
          }),
          createRequestOperationBoundary: () => ({
            execute: async (command: unknown) => {
              mark('execute', command)
              return { kind: 'legacy', response: { ok: true, data: { request: { id: ID } } } }
            },
          }),
        },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
    })
    if (recorder) {
      expect(await recorder.flush()).toMatchObject({ ok: true })
      expect(recorder.snapshotForTesting().calibrated).toBe(true)
    }
    for (const route of routes) {
      const results = {} as Record<Case, Run>
      for (const key of cases) results[key] = await invoke(route, input(route, key))
      out[route.id] = results
    }
    const otherUser: Run[] = []
    if (mode === 'enforce') {
      vi.stubEnv('RBAC_BYPASS', 'false')
      const route = routes.find(r => r.id === 'P37865')
      if (route) {
        for (const key of ['selector', 'claimless'] as const) {
          const req = input(route, key)
          otherUser.push(await invoke(route, { ...req, query: { ...req.query, userId: 'another-user' } }))
        }
      }
    }
    await recorder?.whenIdleForTesting()
    return { routes: out, otherUser, deltas: recorder?.snapshotForTesting().deltas ?? [] }
  } finally {
    await plugin.deactivate()
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(pluginDir + '/')) delete require.cache[key]
    }
    vi.unstubAllEnvs()
  }
}

let off: Outputs, shadow: Outputs, enforce: Outputs
let deltas: Delta[]
let otherUser: Run[]
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(DAY + 'T03:04:05.000Z'))
  off = (await runMatrix('off')).routes
  const observed = await runMatrix('shadow')
  shadow = observed.routes
  deltas = observed.deltas
  const enforced = await runMatrix('enforce')
  enforce = enforced.routes
  otherUser = enforced.otherUser
})
afterAll(() => { vi.useRealTimers() })

function refusal(status: number, code: string, message: string): Run {
  return { status, json: JSON.stringify({ ok: false, error: { code, message } }), calls: [] }
}
describe('AOI-1 S1 matrix', () => {
  it('includes exactly the 21 census IDs and registered method/path pairs', () => {
    expect(routes).toHaveLength(21)
    expect(Object.fromEntries(routes.map(r => [r.id, r.method + ' /api/attendance' + r.path])))
      .toEqual(Object.fromEntries(Object.entries(golden.routes).map(([id, r]) => [id, r.route])))
  })

  it('P37865 checks the session before authorizing a different target user', () => {
    const permissionCalls = [
      ['SELECT 1 FROM user_roles WHERE user_id = $1 AND role_id = $2 LIMIT 1', ['actor', 'admin']],
      ['SELECT 1 FROM user_permissions WHERE user_id = $1 AND permission_code = $2 LIMIT 1', ['actor', 'attendance:read']],
    ]
    expect(otherUser).toEqual([
      { ...refusal(404, 'NOT_FOUND', 'Organization not found'), calls: permissionCalls },
      { ...refusal(403, 'SESSION_ORG_REQUIRED', 'An authenticated session organization is required'), calls: permissionCalls },
    ])
  })

  describe.each(routes)('$id $method $path', ({ id }) => {
    it('preserves AOI-0 responses, business SQL and port inputs with enforcement off and in shadow', () => {
      for (const key of cases) {
        expect(off[id][key], key).toEqual(expected(id, key))
        expect(shadow[id][key], 'shadow ' + key).toEqual(expected(id, key))
      }
    })

    it('counts each request that reaches the shadow observation point once', () => {
      const rows = deltas.filter(delta => delta.routeFamily === golden.routes[id].route)
      // rules/me rejects the selector up front. T0 dispatch rejects both a foreign selector
      // and a claimless principal at its pre-existing actor check.
      const attempted = id === 'P52566' ? 2 : id === 'P38556' ? 1 : cases.length
      expect(rows.filter(row => row.outcome === 'attempted').reduce((sum, row) => sum + row.count, 0)).toBe(attempted)
      if (id === 'P52517') {
        const mismatches = rows.filter(row => row.categories.selector === 'mismatch')
        expect(mismatches.length).toBeGreaterThan(0)
        for (const row of mismatches) expect(row.categories.proposed).toBe('pass')
      }
    })

    it('uses the session org on every business lookup or boundary handoff', () => {
      const base = expected(id, 'unnamed')
      // Session-bound detail/cancel loaders read the row directly under (id, SESS). The
      // legacy leg first probes the unscoped id to decide whether it is a business trip.
      const scoped = base.calls.filter(([sql]) =>
        sql !== "SELECT org_id FROM attendance_requests WHERE id=$1 AND request_type='business_trip'")
      const calls = JSON.parse(JSON.stringify(scoped, (key, value) =>
        value === PROFILE || key === 'requestNamedOrgId' ? SESSION : value))
      expect(JSON.stringify(calls)).toContain(JSON.stringify(SESSION))
      expect(enforce[id].unnamed).toEqual({ ...base, calls })
    })

    it('refuses a missing claim before access', () => {
      const expectedMissing = id === 'P38556'
        ? refusal(403, 'FORBIDDEN', 'Authenticated organization not found')
        : refusal(403, 'SESSION_ORG_REQUIRED', 'An authenticated session organization is required')
      expect(enforce[id].claimless).toEqual(expectedMissing)
    })

    it('applies the route selector contract before access', () => {
      if (id === 'P52517') {
        expect(enforce[id].selector).toEqual(enforce[id].unnamed)
        return
      }
      const expectedMismatch = id === 'P52566'
        ? refusal(400, 'ATTENDANCE_RULES_ME_SUBJECT_OVERRIDE', 'rules/me does not accept userId, orgId, or groupId overrides')
        : refusal(404, 'NOT_FOUND', id === 'P38556' ? 'Group not found' : 'Organization not found')
      expect(enforce[id].selector).toEqual(expectedMismatch)
    })
  })
})

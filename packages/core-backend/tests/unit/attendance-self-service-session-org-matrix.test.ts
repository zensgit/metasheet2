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

const cases = [
  'unnamed', 'selector', 'claimless', 'headerPrincipal', 'headerSelector', 'bodySelector',
  'numericSelector', 'blankSelector', 'defaultClaim',
] as const
type Case = typeof cases[number] | 'rowsPresent'
function routeCases(route: Route): readonly Case[] {
  return route.path.includes('/:id') || route.id === 'P38481' ? [...cases, 'rowsPresent'] : cases
}
type Mode = 'off' | 'shadow' | 'enforce'
type Call = [string, ...unknown[]]
type Run = { status: number; json: string; calls: Call[] }
type Cases<T> = Record<typeof cases[number], T> & { rowsPresent?: T }
type Outputs<T> = Record<string, Cases<T>>
type ShadowTuple = readonly [
  claim: 'present' | 'absent',
  selector: 'absent' | 'equal' | 'mismatch' | 'blank',
  legacy: 'different' | 'equal' | 'no_claim' | 'rejected' | 'na',
  proposed: 'pass' | 'not_found' | 'session_org_required',
]
type Delta = { routeFamily: string; outcome: string; count: number; categories: Record<string, string> }
type Recorder = {
  flush(): Promise<{ ok: boolean }>
  whenIdleForTesting(): Promise<void>
  snapshotForTesting(): { calibrated: boolean; deltas: Delta[] }
}
type Handler = (req: unknown, res: unknown, next: () => void) => Promise<unknown>

// The plugin tree exported by `git archive 302924d7 plugins/plugin-attendance` ran this harness
// to produce the golden. The fixture contains the
// actual JSON bytes, SQL text (including whitespace), parameter values and boundary inputs.
// Repeated statements are stored once. No git history or census checkout is needed in CI.
type Golden = {
  statements: string[]
  routes: Record<string, { route: string; cases: Cases<Omit<Run, 'calls'> & { calls: [number, ...unknown[]][] }> }>
}
const golden: Golden = JSON.parse(readFileSync(fixturePath, 'utf8'))
function expected(id: string, key: Case): Run {
  const entry = golden.routes[id].cases[key]
  if (!entry) throw new Error(`missing AOI-0 oracle cell ${id} ${key}`)
  return { ...entry, calls: entry.calls.map(([index, ...args]) => [golden.statements[index], ...args]) }
}

function input(route: Route, variant: Case) {
  const authOrg = variant === 'claimless' ? undefined : variant === 'defaultClaim' ? 'default' : SESSION
  // These cases use the legacy profile org to expose which selectors precede it.
  const hasProfile = route.id !== 'P38556' && (
    variant === 'unnamed' || variant === 'selector' || variant === 'bodySelector'
    || variant === 'numericSelector' || variant === 'blankSelector'
  )
  const headers: Record<string, string> = {}
  if (variant === 'headerPrincipal') headers['x-user-id'] = 'actor'
  if (variant === 'headerSelector') headers['x-org-id'] = SELECTOR
  const query: Record<string, string | number> = {}
  if (variant === 'selector') query.orgId = SELECTOR
  if (variant === 'numericSelector') query.orgId = 17
  if (variant === 'blankSelector') query.orgId = '   '
  if (variant === 'rowsPresent') query.orgId = SESSION
  const body = { ...route.body }
  if (variant === 'bodySelector') body.orgId = SELECTOR
  return {
    user: variant === 'headerPrincipal' ? undefined : { id: 'actor', ...(hasProfile ? { orgId: PROFILE } : {}) },
    authenticatedTenantId: authOrg, headers, query,
    params: { id: ID }, body, correlationId: 'matrix-request',
    get: () => undefined, ip: null,
  }
}

const requestRow = {
  id: ID, user_id: 'actor', org_id: SESSION, status: 'approved', request_type: 'leave',
  approval_instance_id: 'document', work_date: DAY, metadata: {},
}
const dispatchRow = {
  request_id: ID, org_id: SESSION, user_id: 'actor', start_date: DAY, end_date: DAY,
  request_status: 'pending', request_work_date: DAY, target_shift_id: OTHER_ID,
}
const swapRow = {
  request_id: ID, org_id: SESSION, requester_user_id: 'actor', counterparty_user_id: 'counterparty',
  request_status: 'pending', counterparty_status: 'pending',
  requester_assignment_id: ID, counterparty_assignment_id: OTHER_ID,
  requester_work_date: DAY, counterparty_work_date: DAY,
}

function seededRows(routeId: string, sql: string, params: unknown[]) {
  const scopedRequest = params[0] === ID && params[1] === SESSION
  if (routeId === 'P37960') {
    if (sql.startsWith("SELECT org_id FROM attendance_requests WHERE id=$1 AND request_type='business_trip'") && params[0] === ID) {
      return [{ org_id: SESSION }]
    }
    if (sql.includes('FOR SHARE OF u,uo') && params[0] === 'actor' && params[1] === SESSION) return [{ id: 'actor' }]
    if (scopedRequest && sql.startsWith('SELECT * FROM attendance_requests WHERE id = $1 AND org_id = $2')) {
      return [{ ...requestRow, request_type: 'business_trip' }]
    }
    // #7134's detail reads the row, its applicant name, decision cursor and latest snapshot in one
    // statement, and first asks whether the id is a pending schedule dispatch (it is not here).
    if (scopedRequest && sql.includes('FROM attendance_requests ar LEFT JOIN approval_instances ai')) {
      return [{ ...requestRow, request_type: 'business_trip', snapshot_version: 1, snapshot_fingerprint: 'fixture-fingerprint' }]
    }
    if (sql.includes('FROM attendance_schedule_dispatch_requests d')) return []
    if (sql.includes('FROM attendance_request_calculation_snapshots') && params[0] === SESSION && params[1] === ID) {
      return [{ version: 1, payload_fingerprint: 'fixture-fingerprint' }]
    }
  }
  if (scopedRequest && sql.startsWith('SELECT id, user_id, status, request_type, approval_instance_id FROM attendance_requests')) {
    // #7134: a requester cannot decide their own cancel round, so the seated actor decides another
    // employee's request.
    return [routeId === 'P38318' ? { ...requestRow, user_id: 'employee' } : requestRow]
  }
  if (params[0] === SESSION && params[1] === ID) {
    if (sql.includes('FROM attendance_schedule_dispatch_requests d')) return [dispatchRow]
    if (sql.includes('FROM attendance_shift_swap_requests d')) return [swapRow]
  }
  if (params[0] === SESSION && Array.isArray(params[1]) && params[1].includes('document')
    && sql.includes('ar.approval_instance_id = ANY')) {
    return [{ ...requestRow, requester_name: 'employee' }]
  }
  return []
}

async function runMatrix(mode: Mode): Promise<{ routes: Outputs<Run>; observations: Outputs<Delta[]>; otherUser: Run[] }> {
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
  let seededRouteId: string | undefined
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
      return seededRouteId ? seededRows(seededRouteId, sql, params ?? []) : []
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

  const out: Outputs<Run> = {}
  const observations: Outputs<Delta[]> = {}
  const unexpectedPort = () => { throw new Error('unexpected matrix port call') }
  try {
    await plugin.activate({
      api: {
        database: db, events: { emit: () => undefined },
        http: { addRoute(method: string, path: string, handler: Handler) { handlers.set(method + ' ' + path, handler) } },
      },
      services: {
        approvalCancelRoundEntry: {
          canReadDocument: async (...args: unknown[]) => { mark('canReadDocument', ...args); return true },
          readRoundSummary: async (...args: unknown[]) => { mark('readRoundSummary', ...args); return { round: null } },
          launch: async (...args: unknown[]) => {
            mark('launch', ...args)
            return { ok: true, summary: { round: { roundId: OTHER_ID, outcome: 'pending' } } }
          },
          decide: async (...args: unknown[]) => {
            mark('decide', ...args)
            return { ok: true, round: { roundId: OTHER_ID, outcome: 'rejected', status: 'completed' } }
          },
          withdraw: async (...args: unknown[]) => {
            mark('withdraw', ...args)
            return { ok: true, round: { roundId: OTHER_ID, outcome: 'withdrawn', status: 'completed' } }
          },
          listSeatedPendingRounds: async (userId: string) => {
            mark('listSeatedPendingRounds', userId)
            return [{ documentInstanceId: 'document', roundId: OTHER_ID, engineInstanceId: 'round-engine' }]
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
            execute: async (command: { routeInput: { orgId: string; requestId: string } }) => {
              mark('execute', command)
              // A write port is scripted. Rows-present cancel/consent responses depend on
              // whether the by-id command targets the seeded request in the seeded org.
              if (seededRouteId) {
                const row = seededRouteId === 'P38774' ? dispatchRow : swapRow
                if (command.routeInput.orgId !== row.org_id || command.routeInput.requestId !== row.request_id) {
                  throw new Error('write boundary did not receive the seeded row scope')
                }
                return { kind: 'legacy', response: { ok: true, data: { request: { id: row.request_id, org_id: row.org_id } } } }
              }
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
      const results = {} as Cases<Run>
      const perCase = {} as Cases<Delta[]>
      for (const key of routeCases(route)) {
        seededRouteId = key === 'rowsPresent' ? route.id : undefined
        results[key] = await invoke(route, input(route, key))
        if (recorder) {
          await recorder.whenIdleForTesting()
          perCase[key] = recorder.snapshotForTesting().deltas
          // Each assertion sees the counters for one request even if another input shares
          // its fingerprint. Sample write outcomes are orthogonal to classification.
          expect(await recorder.flush()).toMatchObject({ ok: true })
        }
      }
      out[route.id] = results
      observations[route.id] = perCase
    }
    seededRouteId = undefined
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
    return { routes: out, otherUser, observations }
  } finally {
    await plugin.deactivate()
    for (const key of Object.keys(require.cache)) {
      if (key.startsWith(pluginDir + '/')) delete require.cache[key]
    }
    vi.unstubAllEnvs()
  }
}

let off: Outputs<Run>, shadow: Outputs<Run>, enforce: Outputs<Run>
let observations: Outputs<Delta[]>
let otherUser: Run[]
beforeAll(async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date(DAY + 'T03:04:05.000Z'))
  off = (await runMatrix('off')).routes
  const observed = await runMatrix('shadow')
  shadow = observed.routes
  observations = observed.observations
  const enforced = await runMatrix('enforce')
  enforce = enforced.routes
  otherUser = enforced.otherUser
})
afterAll(() => { vi.useRealTimers() })

function refusal(status: number, code: string, message: string): Run {
  return { status, json: JSON.stringify({ ok: false, error: { code, message } }), calls: [] }
}

// Expected tuples at the handler observation point. Generic creation has no route-level
// legacy org because its write adapter derives the stamp. A refusal by the T0 dispatch
// guard or by rules/me's override guard exits before reaching the recorder.
const routeTuples: Record<Case, ShadowTuple> = {
  unnamed: ['present', 'absent', 'different', 'pass'],
  selector: ['present', 'mismatch', 'different', 'not_found'],
  claimless: ['absent', 'absent', 'no_claim', 'session_org_required'],
  headerPrincipal: ['present', 'absent', 'different', 'pass'],
  headerSelector: ['present', 'mismatch', 'different', 'not_found'],
  bodySelector: ['present', 'mismatch', 'different', 'not_found'],
  numericSelector: ['present', 'mismatch', 'different', 'not_found'],
  blankSelector: ['present', 'blank', 'different', 'pass'],
  defaultClaim: ['present', 'absent', 'equal', 'pass'],
  rowsPresent: ['present', 'equal', 'equal', 'pass'],
}
const leaveTuples: Partial<Record<Case, ShadowTuple>> = {
  headerPrincipal: ['present', 'absent', 'equal', 'pass'],
  headerSelector: ['present', 'mismatch', 'equal', 'pass'],
  selector: ['present', 'mismatch', 'different', 'pass'],
  bodySelector: ['present', 'mismatch', 'different', 'pass'],
  numericSelector: ['present', 'mismatch', 'different', 'pass'],
}
const p37960GuardRefused = new Set<Case>([
  'selector', 'claimless', 'headerPrincipal', 'headerSelector', 'bodySelector', 'numericSelector', 'blankSelector',
])
function expectedShadowTuple(id: string, key: Case): ShadowTuple | null {
  if (id === 'P52566' && key !== 'unnamed' && key !== 'claimless' && key !== 'defaultClaim') return null
  if (id === 'P38556') {
    return key === 'unnamed' || key === 'defaultClaim' ? ['present', 'absent', 'equal', 'pass'] : null
  }
  if (id === 'P30916' && key === 'numericSelector') return ['present', 'mismatch', 'rejected', 'not_found']
  // #7134's request detail resolves its legacy org with the group-route guard, which refuses a
  // missing authenticated org, a header-only principal and any selector that does not name that org.
  if (id === 'P37960' && p37960GuardRefused.has(key)) {
    const [claim, selector, , proposed] = routeTuples[key]
    return [claim, selector, 'rejected', proposed]
  }
  if (id === 'P52517') return leaveTuples[key] ?? routeTuples[key]
  const [claim, selector, legacy, proposed] = routeTuples[key]
  // Generic creation measures its stamp in the transaction slot. The scripted boundary
  // does not supply a derivation and only the separately covered counter suites run it.
  return [claim, selector, id === 'P37784' ? 'na' : legacy, proposed]
}

function expectedSessionRun(id: string, key: 'unnamed' | 'defaultClaim') {
  const base = expected(id, key)
  const orgId = key === 'defaultClaim' ? 'default' : SESSION
  // Session-bound detail/cancel loaders read the row directly under (id, SESS). The legacy
  // leg first probes the unscoped id to decide whether it is a business trip.
  const scoped = base.calls.filter(([sql]) =>
    sql !== "SELECT org_id FROM attendance_requests WHERE id=$1 AND request_type='business_trip'")
  const calls = JSON.parse(JSON.stringify(scoped, (field, value) =>
    value === PROFILE || field === 'requestNamedOrgId' ? orgId : value))
  expect(JSON.stringify(calls)).toContain(JSON.stringify(orgId))
  return { ...base, calls }
}

describe('AOI-1 S1 matrix', () => {
  it('includes exactly the 21 census IDs and registered method/path pairs', () => {
    expect(routes).toHaveLength(21)
    expect(Object.fromEntries(routes.map(r => [r.id, r.method + ' /api/attendance' + r.path])))
      .toEqual(Object.fromEntries(Object.entries(golden.routes).map(([id, r]) => [id, r.route])))
    for (const route of routes) {
      expect(Object.keys(golden.routes[route.id].cases)).toEqual(routeCases(route))
    }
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

  describe.each(routes)('$id $method $path', route => {
    const { id } = route
    it('preserves AOI-0 responses, business SQL and port inputs with enforcement off and in shadow', () => {
      for (const key of routeCases(route)) {
        expect(off[id][key], key).toEqual(expected(id, key))
        expect(shadow[id][key], 'shadow ' + key).toEqual(expected(id, key))
      }
    })

    it('counts the expected shadow category tuple exactly once per observed case', () => {
      for (const key of routeCases(route)) {
        const rows = observations[id][key] ?? []
        const tuple = expectedShadowTuple(id, key)
        const attempts = rows.filter(row => row.outcome === 'attempted')
        expect(attempts.map(row => [row.routeFamily, row.count]), key)
          .toEqual(tuple ? [[golden.routes[id].route, 1]] : [])
        const classifications = rows.filter(row => ['trivial', 'started', 'deduped', 'dropped'].includes(row.outcome))
        expect(classifications.map(({ count, categories }) =>
          [count, categories.claim, categories.selector, categories.legacy, categories.proposed]), key)
          .toEqual(tuple ? [[1, ...tuple]] : [])
      }
    })

    it('uses the session org on every business lookup or boundary handoff', () => {
      expect(enforce[id].unnamed).toEqual(expectedSessionRun(id, 'unnamed'))
    })

    it('honors a default session claim', () => {
      expect(enforce[id].defaultClaim).toEqual(expectedSessionRun(id, 'defaultClaim'))
    })

    it('refuses a missing claim before access', () => {
      const expectedMissing = id === 'P38556'
        ? refusal(403, 'FORBIDDEN', 'Authenticated organization not found')
        : refusal(403, 'SESSION_ORG_REQUIRED', 'An authenticated session organization is required')
      expect(enforce[id].claimless).toEqual(expectedMissing)
    })

    it('applies the route selector contract before access', () => {
      const rulesOverride = refusal(400, 'ATTENDANCE_RULES_ME_SUBJECT_OVERRIDE',
        'rules/me does not accept userId, orgId, or groupId overrides')
      const mismatch = refusal(404, 'NOT_FOUND', id === 'P38556' ? 'Group not found' : 'Organization not found')
      for (const key of ['selector', 'headerSelector', 'bodySelector', 'numericSelector'] as const) {
        expect(enforce[id][key], key).toEqual(id === 'P52517' ? enforce[id].unnamed : id === 'P52566' ? rulesOverride : mismatch)
      }
      const blank = id === 'P52566' ? rulesOverride : id === 'P38556' ? mismatch : enforce[id].unnamed
      expect(enforce[id].blankSelector).toEqual(blank)
      const noPrincipal = id === 'P52566' ? rulesOverride : refusal(401, 'UNAUTHORIZED', 'User ID not found')
      expect(enforce[id].headerPrincipal).toEqual(noPrincipal)
    })
  })

  it.each(routes.filter(route => routeCases(route).includes('rowsPresent')))(
    '$id $method $path reaches the rows-present success path',
    ({ id }) => {
      const baseline = expected(id, 'rowsPresent')
      expect(baseline.status).toBe(id === 'P38191' ? 201 : 200)
      expect(enforce[id].rowsPresent).toMatchObject({ status: baseline.status, json: baseline.json })
    },
  )
})

import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { resolveAttendanceLocalWallTimeV1, validateAttendanceIanaTimezoneV1 } from '../../src/attendance/w4c1-strict-time'
import {
  createAttendanceRequestOperationBoundaryV1,
  type AttendanceRequestOperationBoundaryDepsV1,
} from '../../src/attendance/w4c3b-request-operation-boundary'
import {
  ApprovalOrgUnresolvedError,
  deriveApprovalInstanceOrgIdWithSelector,
} from '../../src/services/approval-instance-org-derivation'

const require = createRequire(import.meta.url)
const plugin = require('../../../../plugins/plugin-attendance/index.cjs')
const sessionOrg = require('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs')
const shadow = require('../../../../plugins/plugin-attendance/lib/attendance-session-org-shadow.cjs')
const claim = 'org-a'
const other = 'org-b'
const actor = 'actor-1'
const assignee = 'assignee-1'
const source = '00000000-0000-4000-8000-000000000001'
const destination = '00000000-0000-4000-8000-000000000002'
const shift = '00000000-0000-4000-8000-000000000003'
const day = '2026-12-12'

const creates = [
  { route: 'requests', body: { workDate: day, requestType: 'missed_check_in', requestedInAt: day + 'T09:00:00.000Z' }, subject: actor },
  { route: 'schedule-dispatch-requests', body: {
    userId: assignee, targetShiftId: shift, targetScheduleGroupId: source, startDate: day,
  }, subject: assignee },
  { route: 'shift-swap-requests', body: {
    requesterAssignmentId: source, counterpartyAssignmentId: destination,
  }, subject: assignee },
] as const
// #7134: filing a request for another employee without an operation ID is refused before the
// Lock-11 derivation, so only the operator's own request still reaches it on these paths.
const ownCreates = creates.filter(create => create.subject === actor)
const delegatedCreates = creates.filter(create => create.subject !== actor)

// Real registered handlers, request boundary, plugin adapters, Lock-11 observation point and
// recorder. The real core org derivation reads the scripted SQL connection through the plugin port.
type Row = Record<string, unknown>
type Delta = { routeFamily: string; outcome: string; count: number; categories: Record<string, string> }
type Scenario =
  | 'refuse' | 'commit' | 'retry' | 'retry-fails-before-body' | 'pre-exit' | 'replay'
  | 'no-claim' | 'selector' | 'masked-claim' | 'session-dispatch' | 'equal-assignments'
async function exercise(create: typeof creates[number], scenario: Scenario, assigneeOrgs: readonly string[] = []) {
  vi.stubEnv('RBAC_BYPASS', 'true')
  const legacyProfile = scenario === 'no-claim' || scenario === 'selector' || scenario === 'masked-claim'
  const enforce = legacyProfile || scenario === 'session-dispatch'
  if (enforce) sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
  vi.stubEnv('ATTENDANCE_SESSION_ORG_ENFORCE_V1', enforce ? 'true' : 'false')
  vi.stubEnv('ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1', 'shadow')
  const family = `POST /api/attendance/${create.route}`
  const routes = new Map<string, (req: unknown, res: unknown) => Promise<void>>()
  let attempts = 0
  const endings: string[] = []
  const membershipSubjects: string[] = []
  const stamps: Array<{ table: string; org: unknown }> = []
  const sqlRows = async (sql: string, params: unknown[] = []): Promise<Row[]> => {
    if (sql === shadow.HEARTBEAT_SQL) return [{ db_now_ms: Date.now() }]
    if (sql === shadow.INSERT_SAMPLE_SQL) return [{ inserted: true }]
    if (sql === shadow.MEMBERSHIP_SQL) return [{ org_id: params[0] === assignee ? other : claim }]
    if (sql === 'SAVEPOINT w4c5_idle_probe') throw Object.assign(new Error('idle'), { code: '25P01' })
    if (sql.startsWith('BEGIN')) attempts++
    if (sql === 'COMMIT' && (scenario === 'retry' || scenario === 'retry-fails-before-body') && attempts === 1) {
      throw Object.assign(new Error('retry'), { code: '40001' })
    }
    if (sql.startsWith("SELECT set_config('statement_timeout'") && scenario === 'retry-fails-before-body' && attempts === 2) {
      throw Object.assign(new Error('second attempt failed before the adapter'), { code: '57P01' })
    }
    if (sql === 'COMMIT' || sql === 'ROLLBACK') endings.push(sql)
    if (sql === 'SELECT name, role FROM users WHERE id = $1') return [{ name: actor, role: 'member' }]
    if (sql.includes('FROM attendance_rules') && /is_default\s*=\s*true/i.test(sql)) return [{
      id: source, org_id: params[0], is_default: true, timezone: 'UTC', timezone_version: 1,
      work_start_time: '09:00', work_end_time: '18:00', working_days: [1, 2, 3, 4, 5],
    }]
    if (sql.includes('AS covered_by_temporary')) return [{
      id: params[0], user_id: params[0] === source ? assignee : 'counterparty-1',
      org_id: params[1], shift_id: shift, start_date: day, end_date: day, publish_status: 'published',
    }]
    if (/SELECT user_id\s+FROM attendance_shift_assignments/.test(sql)) return [{ user_id: assignee }]
    if (/SELECT \*\s+FROM attendance_schedule_groups/.test(sql)) return [{ id: source }]
    if (/SELECT id(, name)?\s+FROM attendance_shifts/.test(sql)) return [{ id: shift }]
    if (sql.includes('FROM attendance_approval_flows') && sql.includes("request_type = 'schedule_dispatch'")) {
      return [{ id: destination, name: 'dispatch', steps: [] }]
    }
    if (sql.includes('INSERT INTO attendance_requests')) return [{ id: params[0], user_id: params[1], org_id: params[2] }]
    if (sql.includes('SELECT d.*') && sql.includes('d.request_id = $2')) return [{ request_id: params[1] }]
    return []
  }
  const client = {
    async query(sql: string, params: unknown[] = []) {
      // These are the business transaction's membership reads. Recorder reads use db.transaction.
      if (sql.includes('FROM user_orgs') && sql.includes('is_active = TRUE')) {
        let memberships: readonly string[]
        if (scenario === 'session-dispatch') memberships = params[0] === assignee ? assigneeOrgs : [claim]
        else if (scenario === 'refuse') memberships = []
        else memberships = [scenario === 'retry' && attempts === 1 ? claim : other]
        if (sql.includes('org_id = $2')) memberships = memberships.filter(org => org === params[1])
        return { rows: memberships.map(org_id => ({ org_id })) }
      }
      if (sql.includes('INSERT INTO approval_instances')) stamps.push({ table: 'approval', org: params[16] })
      if (sql.includes('INSERT INTO attendance_requests')) stamps.push({ table: 'request', org: params[2] })
      if (sql.includes('INSERT INTO attendance_schedule_dispatch_requests')) stamps.push({ table: 'dispatch', org: params[1] })
      return { rows: await sqlRows(sql, params) }
    },
  }
  const services = {
    attendanceW4SegmentCalculation: {
      resolveOrgSegmentCalculationPosture: async () => ({ effectiveState: 'legacy', referenceSegments: false }),
      resolveLocalWallTime: resolveAttendanceLocalWallTimeV1,
      validateIanaTimezone: validateAttendanceIanaTimezoneV1,
      resolveTimezoneSegmentReferencePosture: async () => ({ referenceSegments: false }),
      acquireTimezoneRuntimeLocks: async () => {},
      deriveApprovalInstanceOrgIdForAttendanceSubjectV1: async (input: {
        trxQuery: (sql: string, params?: unknown[]) => Promise<unknown[]>
        subjectUserId: string
        requestNamedOrgId: string | null
      }) => {
        membershipSubjects.push(input.subjectUserId)
        try {
          const orgId = await deriveApprovalInstanceOrgIdWithSelector(
            async (sql, params) => ({ rows: await input.trxQuery(sql, params) }),
            input.subjectUserId, input.requestNamedOrgId,
          )
          return { ok: true, orgId }
        } catch (error) {
          if (error instanceof ApprovalOrgUnresolvedError) return { ok: false, reason: error.reason }
          throw error
        }
      },
      createRequestOperationBoundary: scenario === 'pre-exit' ? undefined
        : (config: Omit<AttendanceRequestOperationBoundaryDepsV1, 'acquireConnection'>) => {
          // Simulate a completed replay before the writer. The other three endings use the
          // core's real transaction runner and adapters, including retries and their hooks.
          if (scenario === 'replay') return { execute: async () => ({ kind: 'replay', response: { ok: true } }) }
          return createAttendanceRequestOperationBoundaryV1({
            ...config, acquireConnection: async () => ({ client, release: () => {} }),
          })
        },
      registerCancelRoundExecutionBoundary: () => {},
    },
  }
  const logger = { info: vi.fn(), error: vi.fn(), warn: vi.fn(), debug: vi.fn() }
  const db = {
    query: sqlRows,
    transaction: (fn: (trx: { query: typeof sqlRows }) => Promise<unknown>) => fn({ query: sqlRows }),
    poolHeadroom: () => ({ total: 1, idle: 1, waiting: 0, max: 20 }),
  }
  await plugin.activate({
    logger, services, api: {
      database: db, events: { emit: () => {} },
      http: { addRoute(method: string, path: string, handler: (req: unknown, res: unknown) => Promise<void>) {
        routes.set(`${method} ${path}`, handler)
      } },
    },
  })
  const [recorder] = shadow.getActiveSessionOrgShadowRecordersForTestingV1()
  expect(await recorder.flush()).toEqual({ ok: true })
  const res = {
    statusCode: 200, body: undefined as unknown,
    status(code: number) { this.statusCode = code; return this },
    json(body: unknown) { this.body = body; return this },
  }
  const body = scenario === 'replay' ? { ...create.body, operationId: destination } : create.body
  await routes.get(family)!({
    // A legacy profile org lets the T0 scheduler reach its additional Lock-11 handoff check.
    user: { id: actor, ...(legacyProfile ? { orgId: other } : {}) },
    authenticatedTenantId: scenario === 'no-claim' ? undefined : claim,
    body: scenario === 'equal-assignments' ? { ...body, counterpartyAssignmentId: source } : body,
    headers: {},
    params: {},
    query: scenario === 'selector' || scenario === 'equal-assignments' ? { orgId: other } : {},
    get: () => undefined,
  }, res)
  await recorder.whenIdleForTesting()
  const deltas: Delta[] = recorder.snapshotForTesting().deltas
  expect(deltas.filter(row => row.routeFamily === 'no_slot')).toEqual([])
  const observed = deltas.filter(row => row.routeFamily === family)
  expect(observed.filter(row => row.outcome === 'attempted').map(row => row.count)).toEqual([1])
  const classified = observed.filter(row => row.outcome === 'started' || row.outcome === 'trivial')
  expect(classified.map(row => row.count)).toEqual([1])
  return { res, stamps, attempts, endings, membershipSubjects, categories: classified[0].categories }
}

afterEach(async () => {
  try {
    await plugin.deactivate()
  } finally {
    sessionOrg.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false
    vi.unstubAllEnvs()
  }
})

describe('registered creation routes record Lock-11 exactly once', () => {
  it.each(ownCreates)('$route records a refused derivation and one rollback', async create => {
    const result = await exercise(create, 'refuse')
    expect(result.res.statusCode).toBe(422)
    expect(result.res.body).toMatchObject({ error: { code: 'APPROVAL_ORG_UNRESOLVED' } })
    expect(result.membershipSubjects).toEqual([create.subject])
    expect(result.endings).toEqual(['ROLLBACK'])
    expect(result.categories).toMatchObject({ derivation: 'rejected_unresolved', proposed: 'subject_check', txn: 'rollback' })
  })

  it.each(ownCreates)('$route records the other-org subject stamp after commit', async create => {
    const result = await exercise(create, 'commit')
    expect(result.res.statusCode, JSON.stringify(result.res.body)).toBe(201)
    const pass = create.route === 'requests' ? [actor, actor, actor] : [create.subject]
    expect(result.membershipSubjects).toEqual(pass)
    expect(result.endings).toEqual(['COMMIT'])
    expect(result.categories).toMatchObject({
      legacy: create.route === 'requests' ? 'na' : create.route === 'shift-swap-requests' ? 'different' : 'equal',
      derivation: 'different', proposed: 'subject_check', txn: 'commit',
    })
  })

  it.each(ownCreates)('$route counts only the last derivation after a serialization retry', async create => {
    const result = await exercise(create, 'retry')
    expect(result.res.statusCode, JSON.stringify(result.res.body)).toBe(201)
    expect(result.attempts).toBe(2)
    expect(result.endings).toEqual(['ROLLBACK', 'COMMIT'])
    const pass = create.route === 'requests' ? [actor, actor, actor] : [create.subject]
    expect(result.membershipSubjects).toEqual([...pass, ...pass])
    expect(result.categories).toMatchObject({ derivation: 'different', txn: 'commit' })
  })

  // The delegated routes are now refused before their first derivation, so the operator's own
  // request carries this check.
  it('requests clears the first derivation when its retry fails before the adapter', async () => {
    const result = await exercise(creates[0], 'retry-fails-before-body')
    expect(result.res.statusCode).toBe(500)
    expect(result.attempts).toBe(2)
    expect(result.endings).toEqual(['ROLLBACK', 'ROLLBACK'])
    expect(result.membershipSubjects).toEqual([actor, actor, actor])
    expect(result.categories).toMatchObject({ derivation: 'unreached', txn: 'rollback' })
  })

  it.each(delegatedCreates.flatMap(create => (['refuse', 'commit', 'retry', 'retry-fails-before-body'] as const)
    .map(scenario => ({ ...create, scenario }))))(
    '$route without an operation ID is refused before the derivation ($scenario)', async ({ scenario, ...create }) => {
      const result = await exercise(create, scenario)
      expect(result.res.statusCode).toBe(422)
      expect(result.res.body).toMatchObject({ error: { code: 'W4C0_OPERATION_ID_REQUIRED' } })
      expect(result.attempts).toBe(1)
      expect(result.endings).toEqual(['ROLLBACK'])
      expect(result.membershipSubjects).toEqual([])
      expect(result.categories).toMatchObject({ derivation: 'unreached', txn: 'rollback' })
    },
  )

  it('shift-swap counts an equal-assignment refusal with a foreign selector before execute', async () => {
    const result = await exercise(creates[2], 'equal-assignments')
    expect(result.res).toMatchObject({ statusCode: 422, body: { error: { code: 'SHIFT_SWAP_ASSIGNMENTS_MUST_DIFFER' } } })
    expect(result.attempts).toBe(0)
    expect(result.membershipSubjects).toEqual([])
    expect(result.categories).toMatchObject({
      selector: 'mismatch', legacy: 'different', proposed: 'not_found',
      derivation: 'unreached', txn: 'refused_pre_txn',
    })
  })

  it.each(creates)('$route counts a verified actor refused by the session leg before execute', async create => {
    for (const scenario of ['no-claim', 'selector'] as const) {
      const result = await exercise(create, scenario)
      expect(result.res.statusCode).toBe(scenario === 'no-claim' ? 403 : 404)
      expect(result.membershipSubjects).toEqual([])
      expect(result.categories).toMatchObject({
        proposed: scenario === 'no-claim' ? 'session_org_required' : 'not_found',
        derivation: 'unreached', txn: 'refused_pre_txn',
      })
      await plugin.deactivate()
    }
  })

  it('dispatch refuses a legacy scheduler profile that masks a different verified claim', async () => {
    const result = await exercise(creates[1], 'masked-claim')
    expect(result.res.statusCode).toBe(404)
    expect(result.res.body).toEqual({ ok: false, error: { code: 'NOT_FOUND', message: 'Group not found' } })
    expect(result.membershipSubjects).toEqual([])
    expect(result.categories).toMatchObject({ legacy: 'different', proposed: 'not_found', derivation: 'unreached', txn: 'refused_pre_txn' })
  })

  it.each(creates)('$route counts a replay returned by the boundary with no derivation', async create => {
    const result = await exercise(create, 'replay')
    expect(result.res.statusCode, JSON.stringify(result.res.body)).toBe(201)
    expect(result.membershipSubjects).toEqual([])
    expect(result.categories).toMatchObject({ derivation: 'unreached', txn: 'commit' })
  })

  it.each(creates)('$route counts a validated request stopped before execute', async create => {
    const result = await exercise(create, 'pre-exit')
    expect(result.res.statusCode).toBe(503)
    expect(result.membershipSubjects).toEqual([])
    expect(result.categories).toMatchObject({ derivation: 'unreached', txn: 'refused_pre_txn' })
  })
})

describe('unnamed dispatch runs the subject membership check in the verified session org', () => {
  // #7134 refuses an unnamed dispatch filed for another employee before the subject membership check
  // and before any stamp, whichever orgs the assignee belongs to.
  it.each([[[other]], [[other, claim]]])('refuses an assignee in %j without an operation ID before any stamp', async assigneeOrgs => {
    const result = await exercise(creates[1], 'session-dispatch', assigneeOrgs)
    expect(result.res.statusCode).toBe(422)
    expect(result.res.body).toMatchObject({ error: { code: 'W4C0_OPERATION_ID_REQUIRED' } })
    expect(result.membershipSubjects).toEqual([])
    expect(result.stamps).toEqual([])
    expect(result.endings).toEqual(['ROLLBACK'])
  })
})

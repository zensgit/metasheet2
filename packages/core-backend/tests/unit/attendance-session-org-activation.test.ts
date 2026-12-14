import { AsyncLocalStorage } from 'node:async_hooks'
import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// AOI-0 activation (ADR census-and-adr v3.1 §3.3, §3.4, §3.5): the activation guard, the status
// line, the mode-off contract (no shadow SQL, no shadow timer, the request boundary handed to the
// core unchanged) and the shadow-mode recorder lifecycle — against the real plugin entry point with
// a recording fake database. Real PostgreSQL evidence: tests/integration/attendance-org-resolution-shadow.db.test.ts
// and tests/integration/attendance-session-org-shadow.db.test.ts.

const require = createRequire(import.meta.url)
const attendancePlugin = require('../../../../plugins/plugin-attendance/index.cjs')
const shadowLib = require('../../../../plugins/plugin-attendance/lib/attendance-session-org-shadow.cjs')
const sessionOrgLib = require('../../../../plugins/plugin-attendance/lib/attendance-session-org.cjs')

const SWITCHES = [
  'ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1',
  'ATTENDANCE_SESSION_ORG_ENFORCE_V1',
  'ATTENDANCE_JOB_ORG_FANOUT_V1',
] as const
const saved: Record<string, string | undefined> = {}
for (const name of SWITCHES) saved[name] = process.env[name]

const SHADOW_TABLE_PATTERN = /attendance_session_org_shadow_|attendance_org_resolution_shadow/
const DECISION_PATH = '/api/attendance/requests/:id/approve'
const DECISION_FAMILY = `POST ${DECISION_PATH}`

function createHarness(options: { answer?: (sql: string, params: unknown[]) => unknown[] | undefined } = {}) {
  // every statement, in order; and, apart, the pool's own (db.query) and each transaction's, so a
  // statement is told apart by the connection it ran on, never by its text (round 2, H1c)
  const statements: string[] = []
  const poolStatements: string[] = []
  // the pool statements issued from inside one request handler's own async context (runAsRequest):
  // background sweeps the plugin started at activation are not in it
  const requestScope = new AsyncLocalStorage<boolean>()
  const requestPoolStatements: string[] = []
  const transactions: Array<{ statements: string[]; settled: boolean; openedInRequest: boolean }> = []
  const held: Array<() => void> = []
  const control = { holdTransactions: false }
  const routes = new Map<string, unknown>()
  const answer = (sql: string, params: unknown[]) => {
    if (sql === shadowLib.HEARTBEAT_SQL) return [{ db_now_ms: Date.now() }]
    if (sql === shadowLib.INSERT_SAMPLE_SQL) return [{ inserted: true }]
    return options.answer?.(sql, params) ?? []
  }
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    statements.push(String(sql))
    poolStatements.push(String(sql))
    if (requestScope.getStore() === true) requestPoolStatements.push(String(sql))
    return answer(String(sql), params)
  })
  // poolHeadroom: the core accessor the recorder reads before opening a shadow transaction
  const db: Record<string, unknown> = { query, poolHeadroom: () => ({ total: 1, idle: 1, waiting: 0, max: 20 }) }
  // Each transaction is its own connection. With holdTransactions on, a transaction waits before its
  // first statement until released: a caller that awaits one cannot finish while it is held.
  db.transaction = vi.fn(async (callback: (trx: unknown) => unknown) => {
    const record = { statements: [] as string[], settled: false, openedInRequest: requestScope.getStore() === true }
    transactions.push(record)
    if (control.holdTransactions) await new Promise<void>((resolve) => held.push(resolve))
    try {
      return await callback({
        query: vi.fn(async (sql: string, params: unknown[] = []) => {
          statements.push(String(sql))
          record.statements.push(String(sql))
          return answer(String(sql), params)
        }),
      })
    } finally {
      record.settled = true
    }
  })
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const rawBoundary = {
    execute: vi.fn(async () => ({ kind: 'legacy', response: { ok: true } })),
    executeInExternalTransaction: vi.fn(async () => ({ kind: 'legacy', response: { ok: true } })),
  }
  const registerCancelRoundExecutionBoundary = vi.fn()
  const captured: {
    adapters: Record<string, { prepareIdentity: (...args: unknown[]) => Promise<unknown> }> | null
    config: Record<string, unknown> | null
  } = { adapters: null, config: null }
  const context = {
    api: {
      database: db,
      events: { emit: vi.fn() },
      http: {
        addRoute(method: string, path: string, handler: unknown) {
          routes.set(`${method.toUpperCase()} ${path}`, handler)
        },
      },
    },
    services: {
      attendanceW4SegmentCalculation: {
        resolveOrgSegmentCalculationPosture: async () => ({ effectiveState: 'legacy', referenceSegments: false }),
        createRequestOperationBoundary: (boundaryOptions: { adapters?: Record<string, { prepareIdentity: (...args: unknown[]) => Promise<unknown> }> }) => {
          captured.adapters = boundaryOptions?.adapters ?? null
          captured.config = boundaryOptions as Record<string, unknown>
          return rawBoundary
        },
        registerCancelRoundExecutionBoundary,
      },
    },
    logger,
  }
  const releaseTransactions = () => {
    while (held.length > 0) held.shift()!()
  }
  const runAsRequest = <T>(fn: () => Promise<T>) => requestScope.run(true, fn)
  return {
    context, statements, poolStatements, requestPoolStatements, transactions, control, releaseTransactions, runAsRequest, routes,
    logger, db, rawBoundary, registerCancelRoundExecutionBoundary, captured,
  }
}

it('AOI-8 makeup anomaly lookup rethrows the missing default 422 and swallows unrelated work-context errors', async () => {
  const { context } = createHarness()
  Object.assign(context.services.attendanceW4SegmentCalculation, {
    activeCurrent: { loadForMakeupAnomalyFacts: async () => null },
  })
  process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1 = 'true'
  sessionOrgLib.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
  try {
    await attendancePlugin.activate(context)
    const facts = attendancePlugin.__attendanceMakeupPunchForTests.deriveMakeupAnomalyFacts
    const input = { orgId: 'makeup-fixture', userId: 'employee', workDate: '2026-02-02', enforceSessionOrg: true }
    const query = vi.fn(async () => [] as unknown[])
    await expect(facts({ query }, input)).rejects.toMatchObject({
      status: 422, code: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED',
    })
    const { HttpError } = attendancePlugin.__attendanceW4c2LegacyAttributionForTests
    for (const error of [
      new Error('fixture query unavailable'),
      new HttpError(422, 'OTHER_ERROR', 'other validation error'),
      new HttpError(503, 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', 'unexpected status'),
    ]) {
      query.mockRejectedValueOnce(error)
      await expect(facts({ query }, input)).resolves.toEqual([])
    }
    query.mockRejectedValueOnce(new HttpError(422, 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED', 'fixture'))
    await expect(facts({ query }, { ...input, enforceSessionOrg: false })).resolves.toEqual([])
  } finally {
    sessionOrgLib.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false
  }
})

function statusLines(logger: { info: ReturnType<typeof vi.fn> }) {
  return logger.info.mock.calls.map((call) => String(call[0])).filter((line) => line.startsWith('Attendance session-org status:'))
}

beforeEach(() => {
  for (const name of SWITCHES) delete process.env[name]
})

afterEach(async () => {
  await attendancePlugin.deactivate()
  for (const name of SWITCHES) {
    if (saved[name] === undefined) delete process.env[name]
    else process.env[name] = saved[name]
  }
  vi.restoreAllMocks()
})

describe('AOI-0 activation with every switch off', () => {
  it('activates, logs the closed status line once, issues no shadow SQL, starts no recorder and hands the core the boundary unchanged', async () => {
    const harness = createHarness()
    await attendancePlugin.activate(harness.context)
    expect(harness.routes.size).toBeGreaterThan(0)
    expect(statusLines(harness.logger)).toEqual([
      'Attendance session-org status: shadow=off enforce=off build-complete=no job-fanout=off',
    ])
    expect(shadowLib.getActiveSessionOrgShadowRecordersForTestingV1()).toEqual([])
    expect(harness.statements.filter((sql) => SHADOW_TABLE_PATTERN.test(sql))).toEqual([])
    expect(harness.registerCancelRoundExecutionBoundary).toHaveBeenCalledTimes(1)
    expect(harness.registerCancelRoundExecutionBoundary.mock.calls[0][0]).toBe(harness.rawBoundary)
    // the request adapters reach the core as written: no prepareIdentity wrapper and no attempt hook in mode off
    expect(Object.keys(harness.captured.config ?? {})).toEqual(['adapters'])
    expect(Object.keys(harness.captured.adapters ?? {}).sort()).toEqual(['request_cancel', 'request_create', 'request_decision', 'request_pending_edit'])
    for (const adapter of Object.values(harness.captured.adapters ?? {})) {
      expect(adapter.prepareIdentity.name).toBe('prepareIdentity')
      expect(Object.isFrozen(adapter)).toBe(false)
    }
    await attendancePlugin.deactivate()
    expect(harness.statements.filter((sql) => SHADOW_TABLE_PATTERN.test(sql))).toEqual([])
  })

  it('shadow mode adds exactly one interval (the recorder timer, at the flush interval) over mode off', async () => {
    const intervalDelays = (spy: ReturnType<typeof vi.spyOn>) => spy.mock.calls.map((call) => Number(call[1]))
    let spy = vi.spyOn(globalThis, 'setInterval')
    await attendancePlugin.activate(createHarness().context)
    const off = intervalDelays(spy)
    await attendancePlugin.deactivate()
    spy.mockRestore()

    process.env.ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1 = 'shadow'
    spy = vi.spyOn(globalThis, 'setInterval')
    await attendancePlugin.activate(createHarness().context)
    const shadowMode = intervalDelays(spy)
    spy.mockRestore()

    const extra = [...shadowMode]
    for (const delay of off) extra.splice(extra.indexOf(delay), 1)
    expect(extra).toEqual([shadowLib.FLUSH_INTERVAL_MS])
  })
})

describe('AOI-0 activation guard (enforcement switch on, build not sealed)', () => {
  it.each([
    ['shadow off', undefined],
    ['shadow on', 'shadow'],
  ])('refuses the whole plugin before any route, SQL or recorder (%s)', async (_label, shadowValue) => {
    if (shadowValue) process.env.ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1 = shadowValue
    process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1 = 'true'
    const harness = createHarness()
    await expect(attendancePlugin.activate(harness.context)).rejects.toThrow(sessionOrgLib.ENFORCEMENT_NOT_SEALED_MESSAGE)
    expect(harness.routes.size).toBe(0)
    expect(harness.statements).toEqual([])
    expect(harness.registerCancelRoundExecutionBoundary).not.toHaveBeenCalled()
    expect(shadowLib.getActiveSessionOrgShadowRecordersForTestingV1()).toEqual([])
    expect(statusLines(harness.logger)).toEqual([])
  })

  it('the refusal message carries no environment value', async () => {
    process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1 = 'true'
    let message = ''
    try {
      await attendancePlugin.activate(createHarness().context)
    } catch (error) {
      message = (error as Error).message
    }
    expect(message).toContain('ATTENDANCE_SESSION_ORG_ENFORCE_V1')
    expect(message).not.toMatch(/ATTENDANCE_SESSION_ORG_ENFORCE_V1\s*=/)
  })

  it.each(['TRUE', ' true', 'true ', '1', 'yes'])('a near-miss value (%j) is off: activation succeeds and reports enforce=off', async (value) => {
    process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1 = value
    process.env.ATTENDANCE_JOB_ORG_FANOUT_V1 = value
    const harness = createHarness()
    await attendancePlugin.activate(harness.context)
    expect(statusLines(harness.logger)).toEqual([
      'Attendance session-org status: shadow=off enforce=off build-complete=no job-fanout=off',
    ])
  })

  it('the only way past the guard is replacing the module export (tests only): then enforcement reports on', async () => {
    process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1 = 'true'
    expect(sessionOrgLib.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE).toBe(false)
    sessionOrgLib.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
    try {
      const harness = createHarness()
      await attendancePlugin.activate(harness.context)
      expect(statusLines(harness.logger)).toEqual([
        'Attendance session-org status: shadow=off enforce=on build-complete=yes job-fanout=off',
      ])
    } finally {
      sessionOrgLib.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false
    }
  })

  it('a reactivation that the guard refuses stops the previous activation\'s recorder first (stop-before-start)', async () => {
    process.env.ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1 = 'shadow'
    await attendancePlugin.activate(createHarness().context)
    expect(shadowLib.getActiveSessionOrgShadowRecordersForTestingV1()).toHaveLength(1)
    process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1 = 'true'
    await expect(attendancePlugin.activate(createHarness().context)).rejects.toThrow(sessionOrgLib.ENFORCEMENT_NOT_SEALED_MESSAGE)
    expect(shadowLib.getActiveSessionOrgShadowRecordersForTestingV1()).toEqual([])
  })
})

describe('AOI-0 shadow mode lifecycle', () => {
  it('with the shadow tables absent, activation still succeeds and the failed first beat logs one values-free warning', async () => {
    process.env.ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1 = 'shadow'
    const harness = createHarness()
    const missing = Object.assign(new Error('relation does not exist'), { code: '42P01' })
    harness.db.transaction = vi.fn(async (callback: (trx: unknown) => unknown) => callback({
      query: async (sql: string) => {
        harness.statements.push(String(sql))
        if (SHADOW_TABLE_PATTERN.test(String(sql))) throw missing
        return []
      },
    }))
    await expect(attendancePlugin.activate(harness.context)).resolves.toBeUndefined()
    const recorder = shadowLib.getActiveSessionOrgShadowRecordersForTestingV1()[0]
    expect(recorder).toBeTruthy()
    await vi.waitFor(() => expect(harness.logger.warn.mock.calls.filter((call) => String(call[0]).includes('shadow flush failed'))).toHaveLength(1))
    expect(harness.logger.warn).toHaveBeenCalledWith(
      'Attendance session-org shadow flush failed; increments kept for the next beat',
      { code: '42P01' },
    )
    // a second failed beat inside the throttle window does not log again
    await recorder.flush()
    expect(harness.logger.warn.mock.calls.filter((call) => String(call[0]).includes('shadow flush failed'))).toHaveLength(1)
  })

  it('starts one recorder after activation succeeds, beats once at start, wraps the boundary for the core, and deactivate stops it', async () => {
    process.env.ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1 = 'shadow'
    process.env.ATTENDANCE_JOB_ORG_FANOUT_V1 = 'true'
    const harness = createHarness()
    await attendancePlugin.activate(harness.context)
    expect(statusLines(harness.logger)).toEqual([
      'Attendance session-org status: shadow=shadow enforce=off build-complete=no job-fanout=on',
    ])
    const recorders = shadowLib.getActiveSessionOrgShadowRecordersForTestingV1()
    expect(recorders).toHaveLength(1)
    await recorders[0].whenIdleForTesting()
    await vi.waitFor(() => expect(harness.statements).toContain(shadowLib.HEARTBEAT_SQL))
    // the old shadow table is no longer written; nothing else touches a shadow table at activation
    expect(harness.statements.filter((sql) => /attendance_org_resolution_shadow/.test(sql))).toEqual([])
    const registered = harness.registerCancelRoundExecutionBoundary.mock.calls[0][0]
    expect(registered).not.toBe(harness.rawBoundary)
    expect(Object.isFrozen(registered)).toBe(true)
    await registered.executeInExternalTransaction({ kind: 'request_cancel', routeVariant: null })
    expect(harness.rawBoundary.executeInExternalTransaction).toHaveBeenCalledTimes(1)
    await attendancePlugin.deactivate()
    expect(shadowLib.getActiveSessionOrgShadowRecordersForTestingV1()).toEqual([])
  })

  it('hands the core adapters whose prepareIdentity clears the slot first, so a final replayed attempt is unreached', async () => {
    process.env.ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1 = 'shadow'
    const harness = createHarness()
    await attendancePlugin.activate(harness.context)
    const [recorder] = shadowLib.getActiveSessionOrgShadowRecordersForTestingV1()
    expect(await recorder.flush()).toEqual({ ok: true })
    const adapters = harness.captured.adapters!
    for (const adapter of Object.values(adapters)) {
      expect(adapter.prepareIdentity.name).toBe('prepareIdentityAfterSessionOrgShadowAttemptReset')
    }
    // and the core's attempt hook (H4), which the runner calls before every attempt's BEGIN
    expect(Object.keys(harness.captured.config ?? {}).sort()).toEqual(['adapters', 'onTransactionAttemptStart'])
    const onTransactionAttemptStart = harness.captured.config!.onTransactionAttemptStart as () => void
    expect(typeof onTransactionAttemptStart).toBe('function')
    await shadowLib.runAttendanceSessionOrgShadowSlotV1(
      recorder,
      { routeFamily: DECISION_FAMILY, req: { authenticatedTenantId: 'org-a', body: {}, query: {}, headers: {} }, userId: 'approver-2', expects: shadowLib.EXPECTS_ROW },
      async () => {
        onTransactionAttemptStart() // attempt 1
        shadowLib.observeAttendanceSessionOrgShadowRowV1(recorder, 'org-a')
        onTransactionAttemptStart() // attempt 2, which then fails at BEGIN
        throw Object.assign(new Error('attempt two failed at BEGIN'), { code: '57P01' })
      },
    ).catch(() => undefined)
    const hooked = recorder.snapshotForTesting().deltas.filter((delta: { routeFamily: string; outcome: string; categories: Record<string, string> }) =>
      delta.routeFamily === DECISION_FAMILY && delta.outcome !== 'attempted' && delta.categories.txn === 'rollback')
    expect(hooked.map((delta: { outcome: string; categories: Record<string, string> }) => [delta.outcome, delta.categories.row])).toEqual([['started', 'unreached']])
    await recorder.whenIdleForTesting()
    const refusingTrx = { query: async () => { throw Object.assign(new Error('attempt two stops here'), { code: '40001' }) } }
    await shadowLib.runAttendanceSessionOrgShadowSlotV1(
      recorder,
      { routeFamily: DECISION_FAMILY, req: { authenticatedTenantId: 'org-a', body: {}, query: {}, headers: {} }, userId: 'approver-1', expects: shadowLib.EXPECTS_ROW },
      async () => {
        // attempt 1: the decision adapter's row fetch saw a row of the session org
        shadowLib.observeAttendanceSessionOrgShadowRowV1(recorder, 'org-a')
        // attempt 2: the core calls prepareIdentity first, then returns a replay before prepare
        await adapters.request_decision.prepareIdentity(refusingTrx, {}, { routeVariant: null }).catch(() => undefined)
        return { kind: 'replay' }
      },
    )
    const started = recorder.snapshotForTesting().deltas.filter((delta: { routeFamily: string; outcome: string; categories: Record<string, string> }) =>
      delta.routeFamily === DECISION_FAMILY && delta.outcome === 'started' && delta.categories.txn === 'commit')
    expect(started.map((delta: { categories: Record<string, string> }) => delta.categories.row)).toEqual(['unreached'])
  })

  it('records an authenticated decision refused before execute (business-trip scope 404) once, as refused_pre_txn; the answer is unchanged', async () => {
    const answer = (sql: string) => (/request_type='business_trip'/.test(sql) ? [{ org_id: 'org-b' }] : undefined)
    const call = async (harness: ReturnType<typeof createHarness>) => {
      const handler = harness.routes.get(`POST ${DECISION_PATH}`) as (req: unknown, res: unknown) => Promise<unknown>
      const res = {
        statusCode: 200,
        body: undefined as unknown,
        status(code: number) { this.statusCode = code; return this },
        json(payload: unknown) { this.body = payload; return this },
      }
      await harness.runAsRequest(() => handler({
        params: { id: '11111111-2222-4333-8444-555555555555' },
        body: { comment: 'ok' },
        query: {},
        headers: {},
        user: { id: 'approver-1' },
        authenticatedTenantId: 'org-a',
        get: () => undefined,
        ip: '127.0.0.1',
      }, res))
      return { status: res.statusCode, body: res.body }
    }

    const off = createHarness({ answer })
    await attendancePlugin.activate(off.context)
    const offAnswer = await call(off)
    const offRequestPath = [...off.requestPoolStatements]
    expect(off.transactions.filter((transaction) => transaction.openedInRequest)).toEqual([]) // mode off opens no transaction here
    await attendancePlugin.deactivate()
    expect(offRequestPath).toEqual([expect.stringMatching(/request_type='business_trip'/)])

    process.env.ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1 = 'shadow'
    const harness = createHarness({ answer })
    await attendancePlugin.activate(harness.context)
    const [recorder] = shadowLib.getActiveSessionOrgShadowRecordersForTestingV1()
    expect(await recorder.flush()).toEqual({ ok: true })
    // Every transaction opened from here on waits before its first statement: the request must
    // answer while they wait, so it awaited none of them (round 2, H1c: ownership by connection,
    // not by statement text).
    harness.control.holdTransactions = true
    let answered = false
    const pending = call(harness).then((value) => {
      answered = true
      return value
    })
    let opened: typeof harness.transactions = []
    try {
      for (let i = 0; i < 20 && !answered; i += 1) await new Promise((resolve) => setImmediate(resolve))
      expect(answered, 'the request path awaited a recorder transaction').toBe(true)
      opened = harness.transactions.filter((transaction) => transaction.openedInRequest)
      expect(opened.length).toBeGreaterThan(0)
      expect(opened.every((transaction) => !transaction.settled && transaction.statements.length === 0)).toBe(true)
      // on the request's own pool connection: the same business statements as mode off, nothing else,
      // whatever their text
      expect(harness.requestPoolStatements).toEqual(offRequestPath)
    } finally {
      harness.control.holdTransactions = false
      harness.releaseTransactions()
    }
    const shadowAnswer = await pending
    expect(shadowAnswer).toEqual(offAnswer)
    expect(shadowAnswer.status).toBe(404)
    await recorder.whenIdleForTesting()
    // the sample's membership read ran in the recorder's own transaction, released after the answer
    expect(opened.some((transaction) => transaction.statements.includes(shadowLib.MEMBERSHIP_SQL))).toBe(true)
    expect(harness.requestPoolStatements).toEqual(offRequestPath)
    const decision = recorder.snapshotForTesting().deltas.filter((delta: { routeFamily: string }) => delta.routeFamily === DECISION_FAMILY)
    expect(decision.filter((delta: { outcome: string }) => delta.outcome === 'attempted').map((delta: { count: number }) => delta.count)).toEqual([1])
    const classified = decision.filter((delta: { outcome: string }) => ['trivial', 'deduped', 'dropped', 'started'].includes(delta.outcome))
    expect(classified).toHaveLength(1)
    expect(classified[0].categories).toMatchObject({ claim: 'present', row: 'unreached', txn: 'refused_pre_txn' })
    // and its sample, written once the held transaction was released
    expect(decision.filter((delta: { outcome: string }) => delta.outcome === 'written').map((delta: { count: number }) => delta.count)).toEqual([1])
  })
})

describe('AOI-8 default rule display', () => {
  it.each([
    ['off', false], ['shadow', false], ['off', true], ['shadow', true],
  ] as const)('GET /rules/default gates borrowed rows and counts only a returned borrow (shadow=%s enforce=%s)', async (mode, enforce) => {
    process.env.ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1 = mode
    if (enforce) process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1 = 'true'
    const binds: unknown[][] = []
    const shared = { id: 'shared-rule', org_id: 'default', late_grace_minutes: 17 }
    let sharedPresent = true
    const harness = createHarness({ answer(sql, params) {
      if (sql.includes('FROM user_permissions') && params[1] === 'attendance:read') return [{ allowed: true }]
      if (sql.includes('FROM attendance_rules') && sql.includes('WHERE is_default = true AND org_id = $1')) {
        binds.push(params)
        return params[0] === 'default' && sharedPresent ? [shared] : []
      }
    } })
    sessionOrgLib.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
    try {
      await attendancePlugin.activate(harness.context)
    } finally {
      sessionOrgLib.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false
    }
    const [recorder] = shadowLib.getActiveSessionOrgShadowRecordersForTestingV1()
    if (mode === 'shadow') expect(await recorder.flush()).toEqual({ ok: true })
    else expect(recorder).toBeUndefined()

    const handler = harness.routes.get('GET /api/attendance/rules/default') as (req: unknown, res: unknown) => Promise<unknown>
    const req = { headers: {}, user: { id: 'reader' }, authenticatedTenantId: 'ruleless' }
    const res = { status: vi.fn().mockReturnThis(), json: vi.fn() }
    await harness.runAsRequest(() => handler(req, res))
    if (enforce) {
      expect(res.json).toHaveBeenLastCalledWith({ ok: true, data: expect.objectContaining({ orgId: 'ruleless' }) })
      expect(res.json.mock.lastCall?.[0].data).not.toHaveProperty('id')
    } else {
      expect(res.json).toHaveBeenLastCalledWith({ ok: true, data: expect.objectContaining({
        id: shared.id, orgId: shared.org_id, lateGraceMinutes: 17,
      }) })
    }
    sharedPresent = false
    await harness.runAsRequest(() => handler(req, res))
    const builtin = res.json.mock.lastCall?.[0].data
    expect(builtin).toMatchObject({ orgId: 'ruleless', timezone: 'UTC' })
    expect(builtin).not.toHaveProperty('id')
    expect(binds).toEqual(enforce ? [['ruleless'], ['ruleless']] : [['ruleless'], ['default'], ['ruleless'], ['default']])
    expect(harness.transactions.filter(tx => tx.openedInRequest)).toEqual([])
    if (mode === 'shadow') {
      const borrows = recorder.snapshotForTesting().deltas.filter((row: { routeFamily: string }) => row.routeFamily === 'default_rule_borrow')
      expect(borrows).toEqual(enforce ? [] : [{
        day: expect.any(String), routeFamily: 'default_rule_borrow', fingerprint: 'call_site=default-rule-display',
        outcome: 'reached', categories: { call_site: 'default-rule-display' }, count: 1,
      }])
    } else {
      expect(harness.statements.filter(sql => SHADOW_TABLE_PATTERN.test(sql))).toEqual([])
    }
  })
})

it.each([false, true])('AOI-8 group rule facts freeze the expected lateness thresholds (enforce=%s)', async enforce => {
  const harness = createHarness()
  const loadThresholds = vi.fn(async (
    trx: unknown, deps: { loadOrgRuleFacts: (trx: unknown, orgId: string) => Promise<unknown> }, input: { orgId: string },
  ) => ({ arm: 'group', context: await deps.loadOrgRuleFacts(trx, input.orgId) }))
  Object.assign(harness.context.services.attendanceW4SegmentCalculation, { issueAttendanceFrozenContextV1: loadThresholds })
  process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1 = String(enforce)
  sessionOrgLib.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
  try {
    await attendancePlugin.activate(harness.context)
    const trx = { query: vi.fn(async (_sql: string, binds: unknown[]) => binds[0] === 'default'
      ? [{ id: 'foreign-rule', org_id: 'default', severe_late_threshold_minutes: 75, absence_late_threshold_minutes: 90 }]
      : []) }
    const issue = attendancePlugin.__attendanceW7IssuanceSeamForTests.issueAttendanceFrozenContextV1
    const output = await issue(trx, { orgId: 'local', purpose: 'mirror' })
    expect(loadThresholds).toHaveBeenCalledTimes(1)
    expect(output.context).toEqual({
      severeLateThresholdMinutes: enforce ? 30 : 75, absenceLateThresholdMinutes: enforce ? 60 : 90,
    })
    expect(trx.query.mock.calls.map(([, binds]) => binds)).toEqual(enforce ? [['local']] : [['local'], ['default']])
  } finally {
    sessionOrgLib.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false
  }
})

it('AOI-8 registered report sync forwards enforce and counts each missing default before continuing', async () => {
  const ruleBinds: unknown[][] = []
  const harness = createHarness({ answer(sql, params) {
    if (sql === 'SELECT value FROM system_configs WHERE key = $1' && params[0] === 'attendance.settings') {
      return [{ value: JSON.stringify({ reportSync: { scheduledTrigger: { enabled: true, maxOrgsPerRun: 2 } } }) }]
    }
    if (sql === 'SELECT DISTINCT org_id FROM attendance_rules ORDER BY org_id') {
      return [{ org_id: 'org-a' }, { org_id: 'org-b' }]
    }
    if (sql.includes('WHERE is_default = true AND org_id = $1')) ruleBinds.push(params)
  } })
  const registerJob = vi.fn((_job: { name: string; run: () => Promise<unknown> }) => () => {})
  Object.assign(harness.context.services, { attendanceScheduler: { registerJob } })
  process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1 = 'true'
  process.env.ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1 = 'shadow'
  vi.stubEnv('ATTENDANCE_REPORT_SYNC_SCHEDULED_TRIGGER_ENABLED', 'true')
  sessionOrgLib.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = true
  attendancePlugin.resetAttendanceSettingsCacheForTests()
  try {
    await attendancePlugin.activate(harness.context)
    const [recorder] = shadowLib.getActiveSessionOrgShadowRecordersForTestingV1()
    expect(await recorder.flush()).toEqual({ ok: true })
    const scheduled = registerJob.mock.calls.find(([job]) => job.name === 'attendance-report-sync-scheduled')![0]
    delete process.env.ATTENDANCE_SESSION_ORG_ENFORCE_V1
    const refused = { claimed: false, reason: 'error', error: 'ATTENDANCE_TIMEZONE_DEFAULT_REQUIRED' }
    await expect(scheduled.run()).resolves.toMatchObject({
      ran: true, orgs: [{ orgId: 'org-a', ...refused }, { orgId: 'org-b', ...refused }],
    })
    expect(ruleBinds).toEqual([['org-a'], ['org-b']])
    expect(recorder.snapshotForTesting().deltas).toContainEqual({
      day: expect.any(String), routeFamily: 'default_rule_required', fingerprint: 'call_site=scheduled-report',
      outcome: 'reached', categories: { call_site: 'scheduled-report' }, count: 2,
    })
  } finally {
    attendancePlugin.resetAttendanceSettingsCacheForTests()
    sessionOrgLib.ATTENDANCE_SESSION_ORG_ENFORCEMENT_BUILD_COMPLETE = false
    vi.unstubAllEnvs()
  }
})

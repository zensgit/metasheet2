import { createRequire } from 'node:module'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

// AOI-0 off-equivalence (ADR census-and-adr v3.1 §3.3, §3.5). Drives the real plugin entry point —
// activation, punch, approve, reject, create, cancel, deactivation — against ONE recording fake
// database and a fake core request boundary that calls the adapters in the core's own attempt order
// (src/attendance/w4c3b-request-operation-boundary.ts, runRequestOperationProtocolV1: prepareIdentity,
// prepareFreshTimezoneContext, prepare, execute, on the legacy path an org outside the W4 domain
// takes). Two contracts:
//
// 1. Mode off (every AOI switch unset): the full statement sequence (SQL whitespace-normalized,
//    params masked, each statement tagged bare or with its transaction ordinal) and the normalized
//    responses equal the committed fixture, which was generated from the pre-AOI-0 base f3e57be4b.
//    That part needs nothing the base does not have, so it can run against the base unchanged.
// 2. Shadow mode: the business statements equal mode off, phase by phase, and so do the responses.
//    Statements are classified BY TRANSACTION, never by SQL text: a transaction is dropped as the
//    recorder's only when one of its statements names a shadow v2 table; every other transaction and
//    every bare db.query is business. (The recorder's membership read has the same text as a request
//    path membership read, so a text filter would hide one on the request path.) Recorder SQL is
//    opaque here: nothing is asserted about the shape, order or count of shadow transactions.
//
// Entries whose sql reads "<...>" are not SQL: they mark a fake core step or port call (which
// adapter step ran, the org derivation, the timezone lock), so the fixture also shows how far each
// route got: decision and cancel reach prepare (the row observation points), create reaches the
// org derivation in prepareIdentity and stops in its timezone preparation, punch stops in its own
// transaction at the timezone default.
//
// Regenerate the fixture from the base checkout, never from a branch under test: copy this file
// into the base checkout's packages/core-backend/tests/unit/, then, in that packages/core-backend,
//   ATTENDANCE_SESSION_ORG_OFF_EQUIVALENCE_WRITE=1 \
//   ATTENDANCE_SESSION_ORG_OFF_EQUIVALENCE_FIXTURE=<absolute path of this checkout's fixture> \
//   VITEST_MAX_THREADS=3 npx vitest run tests/unit/attendance-session-org-off-equivalence.test.ts -t "mode off"
// and delete the copy. Rerun without WRITE (base and here) to verify. Writing is refused under CI.

const require = createRequire(import.meta.url)
const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../plugins/plugin-attendance')
const FIXTURE_PATH = process.env.ATTENDANCE_SESSION_ORG_OFF_EQUIVALENCE_FIXTURE
  || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../fixtures/attendance/session-org-off-equivalence.expected.json')
const WRITE_FIXTURE = process.env.ATTENDANCE_SESSION_ORG_OFF_EQUIVALENCE_WRITE === '1'

const SWITCHES = [
  'ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1',
  'ATTENDANCE_SESSION_ORG_ENFORCE_V1',
  'ATTENDANCE_JOB_ORG_FANOUT_V1',
] as const
const ENV_NAMES = [...SWITCHES, 'RBAC_BYPASS'] as const
const savedEnv: Record<string, string | undefined> = {}
for (const name of ENV_NAMES) savedEnv[name] = process.env[name]

// The three shadow v2 tables. Used ONLY to decide which transactions are the recorder's.
const SHADOW_TABLE_PATTERN = /\battendance_session_org_shadow_(counters|samples|runs)\b/
const FROZEN_NOW = new Date('2026-12-02T03:04:05.000Z')

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi
const ISO = /\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g
function mask(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value === undefined ? null : value, (_key, v) => {
    if (typeof v === 'string') return v.replace(UUID, '<uuid>').replace(ISO, '<iso>')
    if (typeof v === 'number' && v > 1e12) return '<epoch-ms>'
    return v
  }))
}
const normalizeSql = (sql: unknown) => String(sql).replace(/\s+/g, ' ').trim()

const REQUEST_ID = '11111111-2222-4333-8444-555555555555'
const requestRow = {
  id: REQUEST_ID,
  org_id: 'org-b',
  user_id: 'requester-1',
  status: 'pending',
  request_type: 'missed_check_in',
  approval_instance_id: 'approval-1',
  work_date: '2026-12-01',
  metadata: {},
  created_at: '2026-12-01T00:00:00.000Z',
}

// Canned answers. Nothing here recognizes recorder SQL: the recorder gets whatever a business
// statement with the same text would get.
function answer(sql: string, params: unknown[]): Array<Record<string, unknown>> {
  if (/request_type='business_trip'|request_type = 'business_trip'/.test(sql)) return []
  if (/FROM attendance_requests WHERE id = \$1::uuid/.test(sql)) return [{ ...requestRow }]
  if (/FROM user_orgs/.test(sql) && Array.isArray(params) && params.includes('org-member')) {
    return [{ org_id: 'org-member', ok: 1, allowed: true, id: params[0] }]
  }
  if (/SELECT org_id FROM user_orgs WHERE user_id = \$1 AND is_active = true/.test(sql)) return [{ org_id: 'org-member' }]
  if (/AS platform_admin FROM users u WHERE u\.id = \$1/.test(sql)) {
    return [{ platform_admin: Array.isArray(params) && params[0] === 'approver-1' }]
  }
  if (/^SELECT user_id,work_date::text,request_type,metadata,requested_in_at,requested_out_at FROM attendance_requests WHERE id=\$1 AND org_id=\$2$/.test(sql)) {
    return [{
      user_id: requestRow.user_id, work_date: requestRow.work_date, request_type: requestRow.request_type,
      metadata: {}, requested_in_at: '2026-12-01T09:00:00.000Z', requested_out_at: null,
    }]
  }
  if (/FROM approval_instances WHERE id = \$1/.test(sql)) {
    return [{
      id: 'approval-1', status: 'pending', version: 1, current_node_key: 'approval', current_step: 0, total_steps: 1,
      metadata: {}, request_type: 'attendance_request', target_id: requestRow.id,
    }]
  }
  return []
}

type Entry = { phase: string; txn: number | null; sql: string; params?: unknown }

// ONE fake database for both modes. Every db.transaction gets an id; each statement is tagged with
// the id of the transaction whose client issued it, or null for a bare db.query.
function createRecordingDatabase() {
  const entries: Entry[] = []
  const state = { phase: 'load', nextTxn: 0, open: 0 }
  const txnOfClient = new WeakMap<object, number>()
  const issue = async (txn: number | null, sql: unknown, params: unknown[] = []) => {
    const text = normalizeSql(sql)
    entries.push({ phase: state.phase, txn, sql: text, params: mask(params) })
    return answer(text, params)
  }
  const transaction = async (callback: (trx: unknown) => unknown) => {
    state.nextTxn += 1
    const id = state.nextTxn
    state.open += 1
    entries.push({ phase: state.phase, txn: id, sql: '<begin>' })
    const client = {
      query: (sql: unknown, params?: unknown[]) => issue(id, sql, params ?? []),
      transaction,
    }
    txnOfClient.set(client, id)
    try {
      const value = await callback(client)
      entries.push({ phase: state.phase, txn: id, sql: '<commit>' })
      return value
    } catch (error) {
      entries.push({ phase: state.phase, txn: id, sql: '<rollback>' })
      throw error
    } finally {
      state.open -= 1
    }
  }
  const db = {
    query: (sql: unknown, params?: unknown[]) => issue(null, sql, params ?? []),
    transaction,
    poolHeadroom: () => ({ total: 1, idle: 1, waiting: 0, max: 20 }),
  }
  return {
    db,
    entries,
    setPhase(phase: string) { state.phase = phase },
    openTransactions: () => state.open,
    txnOf: (client: unknown) => (client && typeof client === 'object' ? txnOfClient.get(client) ?? null : null),
    alias(wrapper: object, client: object) {
      const id = txnOfClient.get(client)
      if (id !== undefined) txnOfClient.set(wrapper, id)
    },
    // Not SQL: "<...>" entries mark a fake core / port call, tagged with the transaction it ran in
    // (null when the call carries no transaction client).
    mark(txn: number | null, label: string, params?: unknown) {
      entries.push({ phase: state.phase, txn, sql: label, ...(params === undefined ? {} : { params: mask(params) }) })
    },
  }
}

type Recording = ReturnType<typeof createRecordingDatabase>

// The core boundary, reduced to the attempt order of runRequestOperationProtocolV1 on the legacy path
// (an org outside the canonical W4 domain): prepareIdentity → prepareFreshTimezoneContext → prepare →
// execute → business refusal thrown as the adapter's own error → timezone verify.
// `any`: the adapters and route inputs are untyped CommonJS objects from the plugin.
function createFakeCoreBoundary(recording: Recording, adapters: Record<string, any>) {
  const run = (input: any) => recording.db.transaction(async (client: any) => {
    const txn = recording.txnOf(client)
    const shapedTrx = {
      __w4CanonicalTrx: true,
      query: (sql: string, params?: unknown[]) => client.query(sql, params ?? []),
    }
    recording.alias(shapedTrx, client)
    const adapter = adapters[input.kind]
    const operation = Object.freeze({
      operationId: input.operationId ?? null,
      correlationId: input.correlationId ?? null,
      acceptedWritePosture: null,
      referenceSegments: false,
      routeVariant: input.routeVariant ?? null,
      cancelRoundAuthorized: false,
    })
    recording.mark(txn, `<adapter ${input.kind}.prepareIdentity>`)
    const identity = await adapter.prepareIdentity(shapedTrx, input.routeInput, operation)
    let verifyTimezone: unknown = null
    if (typeof adapter.prepareFreshTimezoneContext === 'function') {
      recording.mark(txn, `<adapter ${input.kind}.prepareFreshTimezoneContext>`)
      verifyTimezone = await adapter.prepareFreshTimezoneContext(shapedTrx, identity, input.routeInput, operation)
    }
    recording.mark(txn, `<adapter ${input.kind}.prepare>`)
    const prepared = await adapter.prepare(shapedTrx, input.routeInput, operation)
    recording.mark(txn, `<adapter ${input.kind}.execute>`)
    const result = await adapter.execute(shapedTrx, prepared, Object.freeze({
      ...operation,
      acceptedWritePosture: 'legacy_projection_only',
      referenceSegments: false,
    }))
    if (result && result.kind === 'business_refused') throw result.httpError
    if (typeof verifyTimezone === 'function') await verifyTimezone()
    return { kind: 'legacy', response: result.response }
  })
  return { execute: run, executeInExternalTransaction: run }
}

function loadFreshPlugin() {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(PLUGIN_DIR)) delete require.cache[key]
  }
  return require(path.join(PLUGIN_DIR, 'index.cjs'))
}

type Result = { label: string; status: number; body: unknown; thrown: unknown }

async function runScenario(options: { afterEachCall?: () => Promise<void>; beforeDeactivate?: () => Promise<void> } = {}) {
  const recording = createRecordingDatabase()
  const plugin = loadFreshPlugin()
  const routes = new Map<string, (req: unknown, res: unknown, next: unknown) => unknown>()
  let createdBoundary: unknown = null
  let registeredBoundary: unknown = null
  const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined }
  recording.setPhase('activate')
  await plugin.activate({
    api: {
      database: recording.db,
      events: { emit: () => undefined },
      http: {
        addRoute(method: string, routePath: string, handler: any) {
          routes.set(`${method.toUpperCase()} ${routePath}`, handler)
        },
      },
    },
    services: {
      attendanceW4SegmentCalculation: {
        resolveOrgSegmentCalculationPosture: async () => ({ effectiveState: 'legacy', referenceSegments: false }),
        acquireTimezoneRuntimeLocks: async (trx: unknown, input: unknown) => {
          recording.mark(recording.txnOf(trx), '<port acquireTimezoneRuntimeLocks>', input)
        },
        deriveApprovalInstanceOrgIdForAttendanceSubjectV1: async (input: any) => {
          recording.mark(null, '<derive>', [input.subjectUserId, input.requestNamedOrgId])
          return input.requestNamedOrgId === 'org-other'
            ? { ok: false, reason: 'selector_not_permitted' }
            : { ok: true, orgId: 'org-member' }
        },
        createRequestOperationBoundary: ({ adapters }: { adapters: Record<string, unknown> }) => {
          createdBoundary = createFakeCoreBoundary(recording, adapters)
          return createdBoundary
        },
        registerCancelRoundExecutionBoundary: (boundary: unknown) => { registeredBoundary = boundary },
      },
    },
    logger,
  })
  if (options.afterEachCall) await options.afterEachCall()

  const results: Result[] = []
  async function invoke(label: string, key: string, input: {
    body?: unknown; params?: unknown; headers?: Record<string, string>; user?: unknown; authenticatedTenantId?: string
  }) {
    recording.setPhase(label)
    const handler = routes.get(key)
    if (!handler) throw new Error(`route not registered: ${key}`)
    const res = {
      statusCode: 200,
      body: undefined as unknown,
      headersSent: false,
      status(code: number) { this.statusCode = code; return this },
      json(payload: unknown) { this.body = payload; this.headersSent = true; return this },
      send(payload: unknown) { this.body = payload; this.headersSent = true; return this },
      setHeader() { return this },
      set() { return this },
    }
    let thrown: unknown = null
    try {
      await handler({
        params: input.params ?? {},
        body: input.body ?? {},
        query: {},
        headers: input.headers ?? {},
        user: input.user,
        authenticatedTenantId: input.authenticatedTenantId,
        get: () => undefined,
        ip: null,
      }, res, () => undefined)
    } catch (error) {
      thrown = String(error && (error as Error).message)
    }
    if (options.afterEachCall) await options.afterEachCall()
    results.push({ label, status: res.statusCode, body: mask(res.body), thrown: thrown === null ? null : mask(thrown) })
  }

  const approver = { id: 'approver-1' }
  const employee = { id: 'requester-1' }
  const punch = 'POST /api/attendance/punch'
  await invoke('punch: no selector, no claim', punch, { body: { eventType: 'check_in' }, user: employee })
  await invoke('punch: no selector, claim', punch, { body: { eventType: 'check_in' }, user: employee, authenticatedTenantId: 'org-member' })
  await invoke('punch: member selector', punch, { body: { eventType: 'check_in', orgId: 'org-member' }, user: employee, authenticatedTenantId: 'org-member' })
  await invoke('punch: non-member selector', punch, { body: { eventType: 'check_in', orgId: 'org-other' }, user: employee, authenticatedTenantId: 'org-member' })
  await invoke('punch: blank selector + header', punch, { body: { eventType: 'check_in', orgId: '' }, headers: { 'x-org-id': 'org-member' }, user: employee })
  const approve = 'POST /api/attendance/requests/:id/approve'
  const reject = 'POST /api/attendance/requests/:id/reject'
  await invoke('approve: claim differs from row org', approve, { params: { id: REQUEST_ID }, body: { comment: 'ok' }, user: approver, authenticatedTenantId: 'org-a' })
  await invoke('approve: no claim', approve, { params: { id: REQUEST_ID }, body: { comment: 'ok' }, user: approver })
  await invoke('reject: claim differs from row org', reject, { params: { id: REQUEST_ID }, body: { comment: 'no' }, user: approver, authenticatedTenantId: 'org-a' })
  await invoke('reject: missing comment', reject, { params: { id: REQUEST_ID }, body: {}, user: approver })
  await invoke('approve: no principal', approve, { params: { id: REQUEST_ID }, body: {}, user: undefined })
  const create = 'POST /api/attendance/requests'
  const createBody = (extra: Record<string, unknown>) => ({
    workDate: '2026-12-01', requestType: 'missed_check_in', requestedInAt: '2026-12-01T09:00:00.000Z', ...extra,
  })
  await invoke('create: no selector, claim', create, { body: createBody({}), user: employee, authenticatedTenantId: 'org-member' })
  await invoke('create: member selector', create, { body: createBody({ orgId: 'org-member' }), user: employee })
  await invoke('create: refused selector', create, { body: createBody({ orgId: 'org-other' }), user: employee })
  const cancel = 'POST /api/attendance/requests/:id/cancel'
  await invoke('cancel: own request', cancel, { params: { id: REQUEST_ID }, body: {}, user: employee, authenticatedTenantId: 'org-a' })
  await invoke('cancel: other user', cancel, { params: { id: REQUEST_ID }, body: {}, user: approver })

  if (options.beforeDeactivate) await options.beforeDeactivate()
  recording.setPhase('deactivate')
  await plugin.deactivate()
  return {
    recording,
    routeCount: routes.size,
    boundaryRegisteredUnchanged: registeredBoundary === createdBoundary,
    results,
  }
}

// Transaction ids are replaced by their ordinal among the kept transactions, so the business
// sequence does not depend on how many recorder transactions were interleaved.
function project(entries: Entry[], keep: (txn: number | null) => boolean) {
  const ordinals = new Map<number, number>()
  const out: Array<{ phase: string; scope: string; sql: string; params?: unknown }> = []
  for (const entry of entries) {
    if (!keep(entry.txn)) continue
    let scope = 'bare'
    if (entry.txn !== null) {
      if (!ordinals.has(entry.txn)) ordinals.set(entry.txn, ordinals.size + 1)
      scope = `txn#${ordinals.get(entry.txn)}`
    }
    out.push({ phase: entry.phase, scope, sql: entry.sql, ...('params' in entry ? { params: entry.params } : {}) })
  }
  return out
}

function recorderTransactionIds(entries: Entry[]) {
  const ids = new Set<number>()
  for (const entry of entries) {
    if (entry.txn !== null && SHADOW_TABLE_PATTERN.test(entry.sql)) ids.add(entry.txn)
  }
  return ids
}

function byPhase<T extends { phase: string }>(rows: T[]) {
  const grouped: Record<string, T[]> = {}
  for (const row of rows) (grouped[row.phase] ??= []).push(row)
  return grouped
}

beforeEach(() => {
  for (const name of SWITCHES) delete process.env[name]
  process.env.RBAC_BYPASS = 'true'
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(FROZEN_NOW)
})

afterEach(() => {
  vi.useRealTimers()
  for (const name of ENV_NAMES) {
    if (savedEnv[name] === undefined) delete process.env[name]
    else process.env[name] = savedEnv[name]
  }
})

describe('AOI-0 off-equivalence', () => {
  it('mode off: the full statement sequence and the responses equal the base fixture', async () => {
    const run = await runScenario()
    expect(run.recording.openTransactions()).toBe(0)
    const actual = {
      routeCount: run.routeCount,
      boundaryRegisteredUnchanged: run.boundaryRegisteredUnchanged,
      statements: project(run.recording.entries, () => true),
      results: run.results,
    }
    if (WRITE_FIXTURE) {
      if (process.env.CI) throw new Error('refusing to write the off-equivalence fixture under CI')
      fs.mkdirSync(path.dirname(FIXTURE_PATH), { recursive: true })
      fs.writeFileSync(FIXTURE_PATH, `${JSON.stringify(actual, null, 1)}\n`)
    }
    const expected = JSON.parse(fs.readFileSync(FIXTURE_PATH, 'utf8'))
    expect(actual.statements).toEqual(expected.statements)
    expect(actual.results).toEqual(expected.results)
    expect(actual).toEqual(expected)
  })

  it('shadow mode: business statements and responses equal the all-switches-off run, phase by phase', async () => {
    const off = await runScenario()
    expect(off.recording.openTransactions()).toBe(0)

    process.env.ATTENDANCE_SELF_SERVICE_ORG_RESOLUTION_V1 = 'shadow'
    let recorder: { whenIdleForTesting(): Promise<void>; flush(): Promise<unknown> } | null = null
    const settle = async () => {
      // Lazy: the shadow v2 lib does not exist at the base, and must be the instance the freshly
      // loaded plugin uses.
      const shadowLib = require(path.join(PLUGIN_DIR, 'lib', 'attendance-session-org-shadow.cjs'))
      const active = shadowLib.getActiveSessionOrgShadowRecordersForTestingV1()
      if (active.length > 0) recorder = active[0]
      if (recorder) await recorder.whenIdleForTesting()
    }
    const shadowRun = await runScenario({
      afterEachCall: settle,
      beforeDeactivate: async () => {
        await settle()
        if (recorder) await recorder.flush()
        if (recorder) await recorder.whenIdleForTesting()
      },
    })
    expect(recorder, 'shadow mode must have started a recorder').not.toBeNull()
    expect(shadowRun.recording.openTransactions()).toBe(0)

    const dropped = recorderTransactionIds(shadowRun.recording.entries)
    const offBusiness = byPhase(project(off.recording.entries, () => true))
    const shadowBusiness = byPhase(project(shadowRun.recording.entries, (txn) => txn === null || !dropped.has(txn)))
    expect(Object.keys(shadowBusiness)).toEqual(Object.keys(offBusiness))
    for (const phase of Object.keys(offBusiness)) {
      expect(shadowBusiness[phase], `business statements in phase "${phase}"`).toEqual(offBusiness[phase])
    }
    expect(shadowRun.results).toEqual(off.results)
    expect(shadowRun.routeCount).toBe(off.routeCount)
  })
})

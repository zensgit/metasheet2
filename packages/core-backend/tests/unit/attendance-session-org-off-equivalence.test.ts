import { createRequire } from 'node:module'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveAttendanceLocalWallTimeV1, validateAttendanceIanaTimezoneV1 } from '../../src/attendance/w4c1-strict-time'
import { parseCanonicalAttendanceRolloutOrgKeyV1 } from '../../src/attendance/w4c0-identity'

// AOI-0 off-equivalence (ADR census-and-adr v3.1 §3.3, §3.5). Drives the real plugin entry point —
// activation, punch, approve, reject, create, cancel, deactivation — against ONE recording fake
// database and a fake core request boundary that calls the adapters in the core's own attempt order
// (src/attendance/w4c3b-request-operation-boundary.ts, runRequestOperationProtocolV1: prepareIdentity,
// prepareFreshTimezoneContext, prepare, execute, on the legacy path an org outside the W4 domain
// takes). Two contracts:
//
// 1. Mode off (every AOI switch unset): the full statement sequence (SQL whitespace-normalized,
//    params masked, each statement tagged bare or with its transaction ordinal), the normalized
//    responses and the config keys the plugin hands to createRequestOperationBoundary and to
//    createLiveScheduledBoundary equal the committed fixture, which was generated from the pre-AOI-0 base f3e57be4b. That part needs
//    nothing the base does not have, so it can run against the base unchanged.
// 2. Shadow mode: the business statements equal mode off, phase by phase, and so do the responses;
//    the recorder calibrated, at least one sample transaction and at least one non-empty counter
//    flush committed.
//
// Ownership, never SQL text. The recorder gets its own database handle: before index.cjs is
// required (it destructures the factory at load), createAttendanceSessionOrgShadowRecorderV1 on the
// shadow lib's exports is wrapped so the recorder is built with { ...options, db: recorderHandle }.
// That handle has transaction (into the same recording, the transaction tagged recorder-owned) and
// poolHeadroom, and no query. Only recorder-owned transactions leave the business projection; every
// other transaction and every bare db.query is business, whatever its text. (The recorder's
// membership read has the same text as a request path membership read, so a text filter would hide
// one on the request path.) The recorder SQL text is read only to prove it ran (the lib's own
// INSERT_SAMPLE_SQL and UPSERT_COUNTERS_SQL, read at runtime); nothing is asserted about the order
// or count of recorder transactions.
//
// Gate. During each route handler call and during activate, a recorder-owned transaction waits at a
// gate until that call has settled. A handler (or activate) that awaits recorder work therefore
// cannot finish; when a recorder transaction has waited GATE_SENTINEL_MS of real time and the call
// still has not settled, the test records "request path awaited a recorder transaction", opens the
// gate and fails with that message (never the vitest timeout). deactivate is not gated: it awaits the
// final flush by design, bounded at 5 s.
//
// Fake core boundary: one run is one transaction attempt. When the plugin's config carries
// onTransactionAttemptStart (shadow mode only), the fake calls it first in every run, before the
// transaction opens, as the core runner does at each attempt start.
//
// Entries whose sql reads "<...>" are not SQL: they mark a fake core step or port call (which
// adapter step ran, the org derivation, the timezone lock), so the fixture also shows how far each
// route got. The early-exit scenarios: approve and reject reach prepare (the row observation point)
// and end at the locked flow state check (409); cancel reaches execute and ends at its approval
// update (409); create reaches the org derivation in prepareIdentity and stops in its timezone
// preparation (503, 422 for the refused selector); the default-less punches stop in their own
// transaction at the timezone default (422). The reach scenarios ("reach: ..."), checked on the run
// itself as well as by the fixture: a punch in an org with a default rule, whose timezone transaction
// commits and whose live write then commits (200, below), and an approve and a reject (200) of a
// request whose flow state matches, which run adapter execute, executeRequestDecisionInTransaction,
// to its commit. The fake port's timezone functions are the core's own pure ones (w4c1-strict-time);
// its posture answers are legacy.
//
// Fake live write boundary (createLiveScheduledBoundary, round 3, I4). It mirrors the one branch the
// reach punch takes in the core (src/attendance/w4c2-live-scheduled-boundary.ts, executeLivePunch:
// an org key outside the canonical W4 domain, a null operation id): in ONE business transaction, with
// ONE plugin-shaped client handed to every callback, prepareLiveTimezoneContext ('exclusive'),
// assertLiveTimezoneTarget, applyLivePunchLegacy (the plugin's own event insert and attendance-record
// upsert), bindLiveTimezoneContext (the plugin's own companion insert), then the commit. Like the core
// w4c2 runner it passes no attempt observer, so it never calls onTransactionAttemptStart. Any other
// branch or method throws. The three other port methods the plugin requires before it builds the
// boundary (applyMergePolicyPure, computeOuterSourceDefinitionFingerprintV1,
// issueAttendanceFrozenContextV1) are present so the boundary exists; the scenarios do not reach them
// (merge policy off, no segment-calculation switch, no resolved shift), and each one marks and throws
// if reached. The punch's reach is checked on the run itself: 200, and the event insert, the record
// upsert and the companion insert inside one business transaction that commits.
//
// Canned answers recognize exactly two recorder statements: the heartbeat (AS db_now_ms, answered
// with the faked Date.now(), so the recorder calibrates on its first beat) and the sample insert
// (answered with one inserted row). Every other recorder statement gets what a business statement
// with the same text gets.
//
// Regenerate the fixture from the base checkout, never from a branch under test: copy this file
// into the base checkout's packages/core-backend/tests/unit/, then, in that packages/core-backend,
//   ATTENDANCE_SESSION_ORG_OFF_EQUIVALENCE_WRITE=1 \
//   ATTENDANCE_SESSION_ORG_OFF_EQUIVALENCE_FIXTURE=<absolute path of this checkout's fixture> \
//   VITEST_MAX_THREADS=3 npx vitest run tests/unit/attendance-session-org-off-equivalence.test.ts -t "mode off"
// and delete the copy. Rerun without WRITE (base and here) to verify. Writing is refused under CI.

const require = createRequire(import.meta.url)
const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../../plugins/plugin-attendance')
const SHADOW_LIB_PATH = path.join(PLUGIN_DIR, 'lib', 'attendance-session-org-shadow.cjs')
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

const FROZEN_NOW = new Date('2026-12-02T03:04:05.000Z')
// Real time a recorder transaction may wait at a closed gate before the call holding it is judged
// to be awaiting it.
const GATE_SENTINEL_MS = 2000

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

// Early-exit request: its approval's node key does not match the frozen flow state (409).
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
// Reach request: same shape, its approval sits on the node the flow state expects.
const REACH_REQUEST_ID = '22222222-3333-4444-8555-666666666666'
const reachRequestRow = { ...requestRow, id: REACH_REQUEST_ID, approval_instance_id: 'approval-reach' }
const REACH_PUNCH_ORG = 'org-punch'
const REACH_PUNCH_USER = 'puncher-1'
const REACH_RULE_ID = '33333333-4444-4555-8666-777777777777'
const REACH_TIMEZONE = 'Asia/Shanghai'
// Fixed ids for the reach punch's written rows. Never an echo of a random param: the companion's
// original_freeze_fingerprint hashes the record id, and a hash escapes the UUID mask.
const REACH_EVENT_ID = '44444444-5555-4666-8777-888888888888'
const REACH_RECORD_ID = '55555555-6666-4777-8888-999999999999'

const isParams = (params: unknown[], index: number, value: unknown) => Array.isArray(params) && params[index] === value

// Canned answers. Recorder statements are answered like any statement with the same text, with two
// exceptions only: the heartbeat's db_now_ms and the sample insert's returned row.
function answer(sql: string, params: unknown[]): Array<Record<string, unknown>> {
  if (/\bAS db_now_ms\b/.test(sql)) return [{ db_now_ms: Date.now() }]
  if (/^INSERT INTO attendance_session_org_shadow_samples\b/.test(sql)) return [{ inserted: true }]
  if (/request_type='business_trip'|request_type = 'business_trip'/.test(sql)) return []
  const reachRequest = isParams(params, 0, REACH_REQUEST_ID)
  if (/FROM attendance_requests WHERE id = \$1::uuid/.test(sql)) return [{ ...(reachRequest ? reachRequestRow : requestRow) }]
  if (reachRequest && /^SELECT \* FROM attendance_requests WHERE id = \$1 FOR UPDATE$/.test(sql)) return [{ ...reachRequestRow }]
  if (/FROM user_orgs/.test(sql) && Array.isArray(params) && params.includes('org-member')) {
    return [{ org_id: 'org-member', ok: 1, allowed: true, id: params[0] }]
  }
  if (/SELECT org_id FROM user_orgs WHERE user_id = \$1 AND is_active = true/.test(sql)) {
    return [{ org_id: isParams(params, 0, REACH_PUNCH_USER) ? REACH_PUNCH_ORG : 'org-member' }]
  }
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
    const reach = isParams(params, 0, 'approval-reach')
    return [{
      id: reach ? 'approval-reach' : 'approval-1', status: 'pending', version: 1,
      current_node_key: reach ? 'attendance_request_step_0' : 'approval', current_step: 0, total_steps: 1,
      metadata: {}, request_type: 'attendance_request', target_id: reach ? REACH_REQUEST_ID : requestRow.id,
    }]
  }
  // Reach punch: the org has a default rule with a timezone.
  if (/^SELECT id, timezone, timezone_version FROM attendance_rules WHERE org_id = \$1 AND is_default = true$/.test(sql)
    && isParams(params, 0, REACH_PUNCH_ORG)) {
    return [{ id: REACH_RULE_ID, timezone: REACH_TIMEZONE, timezone_version: 1 }]
  }
  if (/^SELECT \* FROM attendance_rules WHERE org_id=\$1 AND is_default=true$/.test(sql) && isParams(params, 0, REACH_PUNCH_ORG)) {
    return [{
      id: REACH_RULE_ID, org_id: REACH_PUNCH_ORG, name: 'Reach default', timezone: REACH_TIMEZONE,
      work_start_time: '09:00', work_end_time: '18:00', late_grace_minutes: 10, early_grace_minutes: 10,
      rounding_minutes: 0, working_days: [1, 2, 3, 4, 5], is_default: true, timezone_version: 1,
    }]
  }
  // Reach punch, live write: the event insert and the record upsert return their row; the companion
  // bind reads back the one record the upsert wrote (same timezone as the frame).
  if (/^INSERT INTO attendance_events \(id, user_id, org_id, work_date, occurred_at, event_type, source, timezone, location, meta\) VALUES /.test(sql)
    && / RETURNING \*$/.test(sql) && isParams(params, 1, REACH_PUNCH_USER)) {
    return [{
      id: REACH_EVENT_ID, user_id: params[1], org_id: params[2], work_date: params[3], occurred_at: params[4],
      event_type: params[5], source: params[6], timezone: params[7], location: {}, meta: {},
    }]
  }
  if (/^INSERT INTO attendance_records \(user_id, org_id, work_date, timezone, first_in_at, last_out_at, /.test(sql)
    && / RETURNING \*$/.test(sql) && isParams(params, 0, REACH_PUNCH_USER)) {
    return [{
      id: REACH_RECORD_ID, user_id: params[0], org_id: params[1], work_date: params[2], timezone: params[3],
      first_in_at: params[4], last_out_at: params[5], work_minutes: params[6], late_minutes: params[7],
      early_leave_minutes: params[8], status: params[9], is_workday: params[10], meta: params[11],
      source_batch_id: params[12] ?? null, current_calculation_id: null,
    }]
  }
  if (/^SELECT id,timezone,meta,current_calculation_id FROM attendance_records WHERE org_id=\$1 AND user_id=\$2 AND work_date=\$3$/.test(sql)
    && isParams(params, 1, REACH_PUNCH_USER)) {
    return [{ id: REACH_RECORD_ID, timezone: REACH_TIMEZONE, meta: {}, current_calculation_id: null }]
  }
  // Reach decision: the guarded approval update matches.
  if (/^UPDATE approval_instances SET status = \$1, version = \$2, current_step = \$3/.test(sql) && isParams(params, 4, 'approval-reach')) {
    return [{ id: 'approval-reach' }]
  }
  if (/^INSERT INTO approval_records \(/.test(sql) && / RETURNING id$/.test(sql) && isParams(params, 0, 'approval-reach')) {
    return [{ id: 'approval-record-reach' }]
  }
  if (reachRequest && /^UPDATE attendance_requests SET status = \$2, /.test(sql) && / RETURNING id$/.test(sql)) {
    return [{ id: REACH_REQUEST_ID }]
  }
  return []
}

type Entry = { phase: string; txn: number | null; sql: string; params?: unknown }
type Owner = 'business' | 'recorder'

// Gate for recorder-owned transactions: closed while a route handler or activate runs.
function createRecorderGate() {
  const state = {
    closedFor: null as string | null,
    waiters: [] as Array<() => void>,
    sentinel: null as ReturnType<typeof setTimeout> | null,
    violations: [] as string[],
  }
  const release = () => {
    if (state.sentinel) clearTimeout(state.sentinel)
    state.sentinel = null
    const waiters = state.waiters
    state.waiters = []
    for (const resolve of waiters) resolve()
  }
  return {
    close(label: string) { state.closedFor = label },
    open() {
      state.closedFor = null
      release()
    },
    pass(): Promise<void> {
      if (state.closedFor === null) return Promise.resolve()
      const heldBy = state.closedFor
      return new Promise<void>((resolve) => {
        state.waiters.push(resolve)
        if (!state.sentinel) {
          state.sentinel = setTimeout(() => {
            state.sentinel = null
            state.violations.push(`request path awaited a recorder transaction (${heldBy})`)
            state.closedFor = null
            release()
          }, GATE_SENTINEL_MS)
        }
      })
    },
    violations: () => [...state.violations],
  }
}

// ONE fake database for both modes. Every transaction gets an id; each statement is tagged with the
// id of the transaction whose client issued it, or null for a bare db.query. The owner of each
// transaction is decided by the handle that opened it.
function createRecordingDatabase() {
  const entries: Entry[] = []
  const state = { phase: 'load', nextTxn: 0, open: 0 }
  const txnOfClient = new WeakMap<object, number>()
  const recorderTxns = new Set<number>()
  const gate = createRecorderGate()
  const issue = async (txn: number | null, sql: unknown, params: unknown[] = []) => {
    const text = normalizeSql(sql)
    entries.push({ phase: state.phase, txn, sql: text, params: mask(params) })
    return answer(text, params)
  }
  const open = async (owner: Owner, callback: (trx: unknown) => unknown) => {
    state.nextTxn += 1
    const id = state.nextTxn
    if (owner === 'recorder') recorderTxns.add(id)
    state.open += 1
    entries.push({ phase: state.phase, txn: id, sql: '<begin>' })
    const client = {
      query: (sql: unknown, params?: unknown[]) => issue(id, sql, params ?? []),
      transaction: (nested: (trx: unknown) => unknown) => open(owner, nested),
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
  const poolHeadroom = () => ({ total: 1, idle: 1, waiting: 0, max: 20 })
  const db = {
    query: (sql: unknown, params?: unknown[]) => issue(null, sql, params ?? []),
    transaction: (callback: (trx: unknown) => unknown) => open('business', callback),
    poolHeadroom,
  }
  // The recorder's own handle: no query, its transactions wait at the gate and are recorder-owned.
  const recorderHandle = {
    transaction: async (callback: (trx: unknown) => unknown) => {
      await gate.pass()
      return open('recorder', callback)
    },
    poolHeadroom: () => db.poolHeadroom(),
  }
  return {
    db,
    recorderHandle,
    gate,
    entries,
    recorderTxns,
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
// (an org outside the canonical W4 domain): attempt start hook → prepareIdentity →
// prepareFreshTimezoneContext → prepare → execute → business refusal thrown as the adapter's own
// error → timezone verify.
// `any`: the adapters and route inputs are untyped CommonJS objects from the plugin.
function createFakeCoreBoundary(recording: Recording, adapters: Record<string, any>, onTransactionAttemptStart: unknown) {
  const run = (input: any) => {
    if (typeof onTransactionAttemptStart === 'function') {
      // As the core runner: synchronous, guarded, before the transaction opens.
      try { onTransactionAttemptStart() } catch { /* the core swallows a hook failure */ }
    }
    return recording.db.transaction(async (client: any) => {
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
  }
  return { execute: run, executeInExternalTransaction: run }
}

// The core live write boundary (w4c2-live-scheduled-boundary.ts), reduced to the one branch the reach
// punch takes: executeLivePunch → withConnection → runAttendanceResultOperationTransactionV1 →
// executeLivePunchWithTimezoneContextV1 → executeLivePunchInTransaction with an org key outside the
// canonical W4 domain and a null operation id → prepareAttendanceLiveTimezoneContextV1(org null:
// 'exclusive') → applyLivePunchLegacy(buildLegacyPunchArgs) → bindLiveTimezoneContext({ calculationId:
// null }). One transaction, one plugin-shaped client for every callback (the plugin's timezone runtime
// keys its frame on that object). No attempt observer, as in the core's w4c2 runner.
// `any`: the legacy adapters are untyped CommonJS functions from the plugin.
function createFakeLiveScheduledBoundary(recording: Recording, adapters: Record<string, any>) {
  const unsupported = (method: string) => async () => {
    recording.mark(null, `<live ${method}: unsupported by the fake>`)
    throw new Error(`fake live boundary: ${method} is not supported`)
  }
  const executeLivePunch = (input: any) => {
    let canonical = true
    try { parseCanonicalAttendanceRolloutOrgKeyV1(input.orgId) } catch { canonical = false }
    if (canonical || input.operationId !== null) {
      recording.mark(null, '<live executeLivePunch: branch unsupported by the fake>')
      return Promise.reject(new Error('fake live boundary: only the non-canonical org, null operation id branch'))
    }
    return recording.db.transaction(async (client: any) => {
      const txn = recording.txnOf(client)
      const pluginTrx = {
        __w4CanonicalTrx: true,
        query: (sql: string, params?: unknown[]) => client.query(sql, params ?? []),
      }
      recording.alias(pluginTrx, client)
      recording.mark(txn, '<live executeLivePunch>')
      if (typeof adapters.prepareLiveTimezoneContext === 'function') {
        if (typeof adapters.assertLiveTimezoneTarget !== 'function' || typeof adapters.bindLiveTimezoneContext !== 'function') {
          throw new Error('fake live boundary: ATTENDANCE_TIMEZONE_RUNTIME_UNAVAILABLE')
        }
        await adapters.prepareLiveTimezoneContext(pluginTrx, input, 'exclusive')
        await adapters.assertLiveTimezoneTarget(pluginTrx, input)
      }
      const response = await adapters.applyLivePunchLegacy(pluginTrx, {
        userId: input.userId,
        orgId: input.orgId,
        workDate: input.workDate,
        occurredAt: input.occurredAtResolved,
        eventType: input.eventType,
        source: input.source,
        location: input.location,
        meta: input.meta,
        timezone: input.timezone,
        requestTimezone: input.requestTimezone,
        isWorkday: input.isWorkday,
      })
      if (typeof adapters.bindLiveTimezoneContext === 'function') {
        await adapters.bindLiveTimezoneContext(pluginTrx, input, { calculationId: null })
      }
      return { kind: 'legacy' as const, response }
    })
  }
  return {
    resolvesScheduledTimezone: typeof adapters.resolveScheduledMembers === 'function',
    executeLivePunch,
    executeScheduledRun: unsupported('executeScheduledRun'),
    recoverScheduledRun: unsupported('recoverScheduledRun'),
    probeOnlinePunchReplay: unsupported('probeOnlinePunchReplay'),
    executeOnlinePunch: unsupported('executeOnlinePunch'),
  }
}

// `any`: the shadow lib is untyped CommonJS, and it does not exist at the base (mode off never loads it).
function loadFreshPlugin(recording: Recording, shadow: { created: unknown[] } | null) {
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(PLUGIN_DIR)) delete require.cache[key]
  }
  if (shadow) {
    // Before index.cjs is required: it destructures the factory at load.
    const shadowLib: any = require(SHADOW_LIB_PATH)
    const original = shadowLib.createAttendanceSessionOrgShadowRecorderV1
    shadowLib.createAttendanceSessionOrgShadowRecorderV1 = (options: Record<string, unknown>) => {
      const recorder = original({ ...options, db: recording.recorderHandle })
      shadow.created.push(recorder)
      return recorder
    }
  }
  return require(path.join(PLUGIN_DIR, 'index.cjs'))
}

type Result = { label: string; status: number; body: unknown; thrown: unknown }

async function runScenario(options: {
  shadow?: { created: unknown[] }
  afterEachCall?: () => Promise<void>
  beforeDeactivate?: () => Promise<void>
} = {}) {
  const recording = createRecordingDatabase()
  const plugin = loadFreshPlugin(recording, options.shadow ?? null)
  const routes = new Map<string, (req: unknown, res: unknown, next: unknown) => unknown>()
  let createdBoundary: unknown = null
  let registeredBoundary: unknown = null
  let boundaryConfigKeys: string[] | null = null
  let liveBoundaryConfigKeys: string[] | null = null
  const logger = { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined }
  const failOnViolation = () => {
    const violations = recording.gate.violations()
    if (violations.length > 0) throw new Error(violations.join('; '))
  }
  let deactivated = false
  try {
    recording.setPhase('activate')
    recording.gate.close('activate')
    try {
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
            // The core's own strict time functions (pure), as the host port hands them over.
            validateIanaTimezone: (zone: unknown) => validateAttendanceIanaTimezoneV1(zone),
            resolveLocalWallTime: resolveAttendanceLocalWallTimeV1,
            resolveTimezoneSegmentReferencePosture: async (trx: unknown) => {
              recording.mark(recording.txnOf(trx), '<port resolveTimezoneSegmentReferencePosture>')
              return { referenceSegments: false }
            },
            acquireTimezoneRuntimeLocks: async (trx: unknown, input: unknown) => {
              recording.mark(recording.txnOf(trx), '<port acquireTimezoneRuntimeLocks>', input)
            },
            deriveApprovalInstanceOrgIdForAttendanceSubjectV1: async (input: any) => {
              recording.mark(null, '<derive>', [input.subjectUserId, input.requestNamedOrgId])
              return input.requestNamedOrgId === 'org-other'
                ? { ok: false, reason: 'selector_not_permitted' }
                : { ok: true, orgId: 'org-member' }
            },
            createRequestOperationBoundary: (config: Record<string, any>) => {
              boundaryConfigKeys = Object.keys(config).sort()
              createdBoundary = createFakeCoreBoundary(recording, config.adapters, config.onTransactionAttemptStart)
              return createdBoundary
            },
            registerCancelRoundExecutionBoundary: (boundary: unknown) => { registeredBoundary = boundary },
            // The live write boundary (see the header). The plugin builds it only when these three
            // are present as well; the scenarios do not reach them.
            createLiveScheduledBoundary: (config: Record<string, any>) => {
              liveBoundaryConfigKeys = Object.keys(config).sort()
              return createFakeLiveScheduledBoundary(recording, config.legacyAdapters)
            },
            applyMergePolicyPure: () => {
              recording.mark(null, '<port applyMergePolicyPure: not expected>')
              throw new Error('fake port: applyMergePolicyPure is not expected in these scenarios')
            },
            computeOuterSourceDefinitionFingerprintV1: () => {
              recording.mark(null, '<port computeOuterSourceDefinitionFingerprintV1: not expected>')
              throw new Error('fake port: computeOuterSourceDefinitionFingerprintV1 is not expected in these scenarios')
            },
            issueAttendanceFrozenContextV1: async () => {
              recording.mark(null, '<port issueAttendanceFrozenContextV1: not expected>')
              throw new Error('fake port: issueAttendanceFrozenContextV1 is not expected in these scenarios')
            },
          },
        },
        logger,
      })
    } finally {
      recording.gate.open()
    }
    failOnViolation()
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
      recording.gate.close(label)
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
      } finally {
        recording.gate.open()
      }
      failOnViolation()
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
    // Reach scenarios: past the early exits above.
    const puncher = { id: REACH_PUNCH_USER }
    await invoke('reach: punch, default rule present', punch, { body: { eventType: 'check_in', orgId: REACH_PUNCH_ORG }, user: puncher, authenticatedTenantId: REACH_PUNCH_ORG })
    await invoke('reach: approve', approve, { params: { id: REACH_REQUEST_ID }, body: { comment: 'ok' }, user: approver, authenticatedTenantId: 'org-a' })
    await invoke('reach: reject', reject, { params: { id: REACH_REQUEST_ID }, body: { comment: 'no' }, user: approver, authenticatedTenantId: 'org-a' })

    if (options.beforeDeactivate) await options.beforeDeactivate()
    recording.setPhase('deactivate')
    deactivated = true
    await plugin.deactivate()
    // The run's record ends here. Work the plugin scheduled for a later macrotask turn (the
    // activation's setImmediate import recovery, interval timers) never runs inside a run: the fake
    // database answers in microtasks and the harness yields no macrotask turn, so that work lands
    // after this snapshot, under its own phase, and is compared by neither contract.
    const entries = recording.entries.slice()
    recording.setPhase('after run')
    return {
      recording,
      entries,
      routeCount: routes.size,
      boundaryRegisteredUnchanged: registeredBoundary === createdBoundary,
      boundaryConfigKeys,
      liveBoundaryConfigKeys,
      results,
    }
  } finally {
    // A failed run must not leave a live recorder behind for the next test.
    if (!deactivated) await Promise.resolve(plugin.deactivate()).catch(() => undefined)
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

// The statements of each committed recorder-owned transaction.
function committedRecorderTransactions(recording: Recording, entries: Entry[]) {
  const statements = new Map<number, string[]>()
  const committed = new Set<number>()
  for (const entry of entries) {
    if (entry.txn === null || !recording.recorderTxns.has(entry.txn)) continue
    if (entry.sql === '<commit>') committed.add(entry.txn)
    else if (!entry.sql.startsWith('<')) (statements.get(entry.txn) ?? statements.set(entry.txn, []).get(entry.txn)!).push(entry.sql)
  }
  return [...committed].map((txn) => statements.get(txn) ?? [])
}

// True when, in the phase, the transaction of the first entry reading `from` later commits.
function commitsFrom(entries: Entry[], phase: string, from: string) {
  const rows = entries.filter((entry) => entry.phase === phase)
  const start = rows.findIndex((entry) => entry.sql === from)
  if (start < 0 || rows[start].txn === null) return false
  return rows.slice(start).some((entry) => entry.txn === rows[start].txn && entry.sql === '<commit>')
}

// The punch's live write, read off the run: for each of the three writes, the transaction its first
// statement in the phase ran in; whether they share one business (not recorder-owned) transaction
// opened by the live boundary; and whether that transaction commits after the last of them.
const PUNCH_WRITES = {
  event: /^INSERT INTO attendance_events \(/,
  record: /^INSERT INTO attendance_records \(/,
  companion: /^INSERT INTO attendance_timezone_context_companions\b/,
} as const
function punchLiveWrite(entries: Entry[], recorderTxns: Set<number>, phase: string) {
  const rows = entries.filter((entry) => entry.phase === phase)
  const index = (pattern: RegExp) => rows.findIndex((entry) => pattern.test(entry.sql))
  const at = { event: index(PUNCH_WRITES.event), record: index(PUNCH_WRITES.record), companion: index(PUNCH_WRITES.companion) }
  const txns = [at.event, at.record, at.companion].map((i) => (i < 0 ? null : rows[i].txn))
  const txn = txns[0]
  const oneTxn = txn !== null && txns.every((t) => t === txn)
  const last = Math.max(at.event, at.record, at.companion)
  const own = oneTxn ? rows.filter((entry) => entry.txn === txn).map((entry) => entry.sql) : []
  return {
    written: { event: at.event >= 0, record: at.record >= 0, companion: at.companion >= 0 },
    oneBusinessTransaction: oneTxn && !recorderTxns.has(txn as number),
    openedByLiveBoundary: own[0] === '<begin>' && own[1] === '<live executeLivePunch>',
    committedAfterWrites: oneTxn && rows.slice(last + 1).some((entry) => entry.txn === txn && entry.sql === '<commit>'),
    rolledBack: own.includes('<rollback>'),
  }
}
const PUNCH_LIVE_WRITE_REACHED = {
  written: { event: true, record: true, companion: true },
  oneBusinessTransaction: true,
  openedByLiveBoundary: true,
  committedAfterWrites: true,
  rolledBack: false,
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
    expect(run.recording.recorderTxns.size).toBe(0)
    // Reach, checked on the run itself so that a regenerated fixture cannot quietly fall back to
    // early exits: the punch's timezone transaction commits, then its live write (event insert,
    // record upsert, companion insert) commits in one business transaction and the punch answers
    // 200; approve and reject run adapter execute (executeRequestDecisionInTransaction) in a
    // transaction that commits, and answer 200.
    const status = new Map(run.results.map((result) => [result.label, result.status]))
    const reachPunch = 'reach: punch, default rule present'
    expect(commitsFrom(run.entries, reachPunch, '<begin>'), 'reach punch timezone transaction commits').toBe(true)
    expect(punchLiveWrite(run.entries, run.recording.recorderTxns, reachPunch), 'reach punch live write').toEqual(PUNCH_LIVE_WRITE_REACHED)
    expect(status.get(reachPunch), `${reachPunch}: status`).toBe(200)
    for (const phase of ['reach: approve', 'reach: reject']) {
      expect(commitsFrom(run.entries, phase, '<adapter request_decision.execute>'), `${phase}: execute ran and committed`).toBe(true)
      expect(status.get(phase), `${phase}: status`).toBe(200)
    }
    const actual = {
      routeCount: run.routeCount,
      boundaryRegisteredUnchanged: run.boundaryRegisteredUnchanged,
      boundaryConfigKeys: run.boundaryConfigKeys,
      liveBoundaryConfigKeys: run.liveBoundaryConfigKeys,
      statements: project(run.entries, () => true),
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
    // Lazy: the shadow v2 lib does not exist at the base. Loaded after the off run, so the instance
    // read here is the one the shadow run's freshly loaded plugin uses.
    type ShadowRecorder = {
      whenIdleForTesting(): Promise<void>
      flush(): Promise<unknown>
      snapshotForTesting(): { calibrated: boolean }
    }
    const shadow = { created: [] as unknown[] }
    let recorder: ShadowRecorder | null = null
    const settle = async () => {
      if (!recorder) {
        if (shadow.created.length === 0) return
        recorder = shadow.created[0] as ShadowRecorder
        // The first beat went out at the end of activate; wait (bounded) for its answer, so every
        // request below is classified on a calibrated day and can start its sample at once. Microtask
        // turns only (see runScenario): the fake database answers in microtasks.
        for (let turn = 0; turn < 1000 && !recorder.snapshotForTesting().calibrated; turn += 1) {
          await Promise.resolve()
        }
        expect(recorder.snapshotForTesting().calibrated, 'the first beat must have calibrated the recorder before the first request').toBe(true)
      }
      await recorder.whenIdleForTesting()
    }
    const shadowRun = await runScenario({
      shadow,
      afterEachCall: settle,
      beforeDeactivate: async () => {
        await settle()
        if (recorder) await recorder.flush()
        if (recorder) await recorder.whenIdleForTesting()
      },
    })
    expect(shadow.created, 'shadow mode must have built exactly one recorder, through the wrapped factory').toHaveLength(1)
    expect(recorder, 'shadow mode must have started a recorder').not.toBeNull()
    expect(shadowRun.recording.openTransactions()).toBe(0)
    const shadowLib = require(SHADOW_LIB_PATH)
    expect(shadowLib.getActiveSessionOrgShadowRecordersForTestingV1()).toEqual([])

    // The recorder really recorded: it calibrated, a sample insert committed, a non-empty counter
    // flush committed. The SQL constants are read from the lib, never copied.
    expect(recorder!.snapshotForTesting().calibrated, 'the recorder must have calibrated on its first beat').toBe(true)
    const recorderCommitted = committedRecorderTransactions(shadowRun.recording, shadowRun.entries)
    const insertSample = normalizeSql(shadowLib.INSERT_SAMPLE_SQL)
    const upsertCounters = normalizeSql(shadowLib.UPSERT_COUNTERS_SQL)
    expect(recorderCommitted.some((sqls) => sqls.includes(insertSample)), 'a sample transaction must have committed').toBe(true)
    expect(recorderCommitted.some((sqls) => sqls.includes(upsertCounters)), 'a non-empty counter flush must have committed').toBe(true)

    const offBusiness = byPhase(project(off.entries, () => true))
    const shadowBusiness = byPhase(project(shadowRun.entries, (txn) => txn === null || !shadowRun.recording.recorderTxns.has(txn)))
    expect(Object.keys(shadowBusiness)).toEqual(Object.keys(offBusiness))
    for (const phase of Object.keys(offBusiness)) {
      expect(shadowBusiness[phase], `business statements in phase "${phase}"`).toEqual(offBusiness[phase])
    }
    expect(shadowRun.results).toEqual(off.results)
    expect(shadowRun.routeCount).toBe(off.routeCount)
    // shadow mode adds exactly the core's attempt hook (round 2, H4); mode off hands over { adapters } only
    expect(off.boundaryConfigKeys).toEqual(['adapters'])
    expect(shadowRun.boundaryConfigKeys).toEqual(['adapters', 'onTransactionAttemptStart'])
  })
})

import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Attendance org isolation, slice AOI-0: shadow v2 (ADR census-and-adr v3.1 §3.5), without a database.
// The fake below models what the recorder relies on: each `transaction` either commits every statement
// it ran or none of them, and committed statements change three in-memory tables. Real PostgreSQL
// evidence for the same properties is in tests/integration/attendance-session-org-shadow.db.test.ts.

const require = createRequire(import.meta.url)
const shadow = require('../../../../plugins/plugin-attendance/lib/attendance-session-org-shadow.cjs') as any

const ORG = 'org-session-a'
const OTHER = 'org-other-b'
const FAMILY = 'POST /api/attendance/punch'
const DECISION = 'POST /api/attendance/requests/:id/approve'

type Statement = { sql: string; params: unknown[] }
type FakeOptions = {
  memberships?: Record<string, string[]>
  failWhen?: (statement: Statement) => boolean
  holdSamples?: boolean
  dbClockOffsetMs?: number
  now?: () => number
}

function createFakeDb(options: FakeOptions = {}) {
  const counters = new Map<string, { day: string; route_family: string; fingerprint: string; outcome: string; count: number; categories: unknown }>()
  const runs = new Map<string, { run_id: string; flush_count: number; samples_in_flight: number; last_flush_ms: number; started_ms: number }>()
  const samples = new Map<string, Record<string, unknown>>()
  const transactions: Array<{ statements: Statement[]; committed: boolean }> = []
  const held: Array<() => void> = []
  const now = options.now ?? Date.now

  async function transaction(callback: (trx: { query: (sql: string, params?: unknown[]) => Promise<unknown[]> }) => Promise<unknown>) {
    const record = { statements: [] as Statement[], committed: false }
    transactions.push(record)
    const pendingCounters: Array<Record<string, any>> = []
    const pendingRuns: Array<unknown[]> = []
    const pendingSamples: Array<unknown[]> = []
    const trx = {
      async query(sql: string, params: unknown[] = []) {
        const statement = { sql, params }
        record.statements.push(statement)
        if (options.failWhen?.(statement)) {
          const error = Object.assign(new Error('relation does not exist'), { code: '42P01' })
          throw error
        }
        if (sql === shadow.UPSERT_COUNTERS_SQL) {
          pendingCounters.push(...JSON.parse(String(params[0])))
          return []
        }
        if (sql === shadow.HEARTBEAT_SQL) {
          pendingRuns.push(params)
          return [{ db_now_ms: now() + (options.dbClockOffsetMs ?? 0) }]
        }
        if (sql === shadow.MEMBERSHIP_SQL) {
          return (options.memberships?.[String(params[0])] ?? []).map((org_id) => ({ org_id }))
        }
        if (sql === shadow.INSERT_SAMPLE_SQL) {
          if (options.holdSamples) await new Promise<void>((resolve) => held.push(resolve))
          pendingSamples.push(params)
          return []
        }
        return []
      },
    }
    const result = await callback(trx)
    // commit
    for (const row of pendingCounters) {
      const key = [row.day, row.route_family, row.fingerprint, row.outcome].join('|')
      const existing = counters.get(key)
      if (existing) existing.count += Number(row.count)
      else counters.set(key, { ...row, count: Number(row.count) } as any)
    }
    for (const params of pendingRuns) {
      const runId = String(params[0])
      const existing = runs.get(runId)
      if (existing) {
        existing.flush_count += 1
        existing.samples_in_flight = Number(params[4])
        existing.last_flush_ms = now()
      } else {
        runs.set(runId, { run_id: runId, flush_count: 1, samples_in_flight: Number(params[4]), last_flush_ms: now(), started_ms: now() })
      }
    }
    for (const params of pendingSamples) {
      const key = [params[0], params[1], params[2], params[3]].join('|')
      if (!samples.has(key)) {
        samples.set(key, {
          day: params[0], route_family: params[1], user_id: params[2], fingerprint: params[3],
          categories: JSON.parse(String(params[4])), membership_bucket: params[5], non_shared_membership_bucket: params[6],
          target_source: params[7], row_org_membership: params[8], subject_membership: params[9], run_id: params[10],
        })
      }
    }
    record.committed = true
    return result
  }

  function rowsFor(day: string | null, family: string) {
    return [...counters.values()].filter((row) => row.route_family === family && (day === null || row.day === day))
  }

  return {
    db: { transaction: vi.fn(transaction) },
    counters,
    runs,
    samples,
    transactions,
    releaseSamples() {
      while (held.length > 0) held.shift()!()
    },
    rowsFor,
    tally(family: string, day: string | null = null) {
      return shadow.tallyAttendanceSessionOrgShadowCountersV1(rowsFor(day, family))
    },
  }
}

function request({ claim, body, query, headers }: { claim?: string; body?: unknown; query?: unknown; headers?: unknown } = {}) {
  return { authenticatedTenantId: claim, body: body ?? {}, query: query ?? {}, headers: headers ?? {} }
}

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
}

afterEach(() => {
  vi.useRealTimers()
  for (const recorder of shadow.getActiveSessionOrgShadowRecordersForTestingV1()) recorder.stop({ flush: false })
})

describe('classification (pure)', () => {
  const classify = (input: Record<string, unknown>) => shadow.classifyAttendanceSessionOrgRequestV1({
    claimOrgId: null,
    selectors: { present: false, values: [] },
    ...input,
  })

  it('trivial = claim present, selector absent or equal, today\'s org equal, observed orgs equal', () => {
    expect(classify({ claimOrgId: ORG, legacy: { orgId: ORG, rejected: false } }).trivial).toBe(true)
    expect(classify({ claimOrgId: ORG, selectors: { present: true, values: [ORG] }, legacy: { orgId: ORG, rejected: false } }).trivial).toBe(true)
    expect(classify({ claimOrgId: ORG, expects: shadow.EXPECTS_ROW, slot: { row: { orgId: ORG } }, txn: 'commit' }).trivial).toBe(true)
    expect(classify({ claimOrgId: ORG, expects: shadow.EXPECTS_DERIVATION, slot: { derivation: { orgId: ORG } }, txn: 'rollback' }).trivial).toBe(true)
  })

  it('every other shape is non-trivial, with closed words saying why', () => {
    const cases: Array<[Record<string, unknown>, Record<string, string>]> = [
      [{ legacy: { orgId: 'default', rejected: false } }, { claim: 'absent', legacy: 'no_claim', proposed: 'session_org_required' }],
      [{ claimOrgId: ORG, legacy: { orgId: 'default', rejected: false } }, { legacy: 'different', proposed: 'pass' }],
      [{ claimOrgId: ORG, legacy: { orgId: null, rejected: true } }, { legacy: 'rejected' }],
      [{ claimOrgId: ORG, selectors: { present: true, values: [OTHER] }, legacy: { orgId: ORG, rejected: false } }, { selector: 'mismatch', proposed: 'not_found' }],
      // ADR §3.5 lists only absent and equal as trivial: a blank selector is counted and sampled
      [{ claimOrgId: ORG, selectors: { present: true, values: [] }, legacy: { orgId: ORG, rejected: false } }, { selector: 'blank', proposed: 'pass' }],
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_ROW, slot: { row: null }, txn: 'rollback' }, { row: 'unreached', txn: 'rollback' }],
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_ROW, slot: { row: { orgId: OTHER } }, txn: 'commit' }, { row: 'different', txn: 'commit' }],
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_ROW, slot: { row: { orgId: null } } }, { row: 'different' }],
      [{ expects: shadow.EXPECTS_ROW, slot: { row: { orgId: ORG } } }, { row: 'no_claim' }],
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_DERIVATION, slot: { derivation: null } }, { derivation: 'unreached' }],
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_DERIVATION, slot: { derivation: { orgId: OTHER } } }, { derivation: 'different' }],
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_DERIVATION, slot: { derivation: { rejected: 'selector_not_permitted' } } }, { derivation: 'rejected_selector_not_permitted' }],
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_DERIVATION, slot: { derivation: { rejected: 'unresolved' } } }, { derivation: 'rejected_unresolved' }],
    ]
    for (const [input, expected] of cases) {
      const result = classify(input)
      expect(result.trivial, JSON.stringify(input)).toBe(false)
      expect(result.categories).toMatchObject(expected)
      // the fingerprint is the categories in a fixed order, closed words only
      expect(result.fingerprint).toBe(shadow.CATEGORY_ORDER.map((key: string) => `${key}=${result.categories[key]}`).join(';'))
      expect(result.fingerprint).not.toContain(ORG)
      expect(result.fingerprint).not.toContain(OTHER)
    }
  })
})

describe('recorder: counters, dedupe, cap and the identities', () => {
  it('identities hold: attempted = trivial + deduped + dropped + started; started = written + failed + abandoned once idle', async () => {
    const fake = createFakeDb({ memberships: { u1: [ORG], u2: [ORG, OTHER] } })
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, sampleCap: 8 })
    for (let i = 0; i < 5; i += 1) {
      recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG }), userId: 'u1', legacyOrgId: ORG })
    }
    for (let i = 0; i < 3; i += 1) {
      recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId: 'u2', legacyOrgId: 'default' })
    }
    recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG, body: { orgId: OTHER } }), userId: 'u1', legacyOrgId: OTHER })
    await recorder.whenIdleForTesting()
    await recorder.flush()
    const tally = fake.tally(FAMILY)
    expect(tally).toMatchObject({ attempted: 9, trivial: 5, deduped: 2, dropped: 0, started: 2, written: 2, failed: 0, abandoned: 0 })
    expect(tally.classifiedEqualsAttempted).toBe(true)
    expect(tally.unsettled).toBe(0)
    expect(tally.dropBound).toBe(0)
    expect(fake.samples.size).toBe(2)
  })

  it('with the cap full, a repeat of a started sample is deduped (no slot needed), a new key is dropped and not remembered', async () => {
    const fake = createFakeDb({ holdSamples: true, memberships: { u1: [ORG], u2: [ORG], u3: [ORG] } })
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, sampleCap: 1 })
    const nonTrivial = (userId: string) => recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId, legacyOrgId: 'default' })
    nonTrivial('u1') // started, holds the only slot
    await flushMicrotasks()
    expect(recorder.snapshotForTesting().inFlight).toBe(1)
    nonTrivial('u1') // same key: deduped, even though the cap is full
    nonTrivial('u2') // new key, cap full: dropped
    nonTrivial('u2') // still not remembered: dropped again
    fake.releaseSamples()
    await recorder.whenIdleForTesting()
    nonTrivial('u2') // a later request that day tries again: started
    await flushMicrotasks()
    fake.releaseSamples()
    await recorder.whenIdleForTesting()
    await recorder.flush()
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 5, trivial: 0, deduped: 1, dropped: 2, started: 2, written: 2 })
    expect(fake.tally(FAMILY).classifiedEqualsAttempted).toBe(true)
  })

  it('a full dedupe set records new keys as dropped and stops remembering them; counters keep counting', async () => {
    const fake = createFakeDb({ memberships: {} })
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, dedupeCapacity: 2 })
    for (const userId of ['u1', 'u2', 'u3', 'u3']) {
      recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId, legacyOrgId: 'default' })
    }
    recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG }), userId: 'u4', legacyOrgId: ORG })
    await recorder.whenIdleForTesting()
    expect(recorder.snapshotForTesting().dedupeSize).toBe(2)
    await recorder.flush()
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 5, trivial: 1, started: 2, dropped: 2, deduped: 0, written: 2 })
    expect(fake.samples.size).toBe(2)
  })

  it('a failed sample is counted as failed and is not retried the same day', async () => {
    const fake = createFakeDb({ failWhen: (s) => s.sql === shadow.INSERT_SAMPLE_SQL })
    const logger = { warn: vi.fn() }
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, logger })
    recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId: 'u1', legacyOrgId: 'default' })
    await recorder.whenIdleForTesting()
    recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId: 'u1', legacyOrgId: 'default' })
    await recorder.whenIdleForTesting()
    await recorder.flush()
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 2, started: 1, failed: 1, deduped: 1 })
    // values-free warning: a fixed message and a SQLSTATE, nothing else
    expect(logger.warn).toHaveBeenCalledWith('Attendance session-org shadow sample write failed', { code: '42P01' })
  })

  it('a sample that does not settle in time is counted once, as abandoned', async () => {
    vi.useFakeTimers()
    const fake = createFakeDb({ holdSamples: true })
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, sampleWatchMs: 1000 })
    recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId: 'u1', legacyOrgId: 'default' })
    await vi.advanceTimersByTimeAsync(1001)
    fake.releaseSamples() // the late write still lands, but the ending was already counted
    await vi.advanceTimersByTimeAsync(1)
    vi.useRealTimers()
    await recorder.whenIdleForTesting()
    await recorder.flush()
    expect(fake.tally(FAMILY)).toMatchObject({ started: 1, abandoned: 1, written: 0 })
  })

  it('never throws into the request: a selector whose getter throws is a warning, not an exception', () => {
    const logger = { warn: vi.fn() }
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: createFakeDb().db, logger })
    const req = { authenticatedTenantId: ORG, get body() { throw new Error('boom') }, query: {}, headers: {} }
    expect(() => recorder.observeRoute({ routeFamily: FAMILY, req, userId: 'u1', legacyOrgId: ORG })).not.toThrow()
    expect(logger.warn).toHaveBeenCalledWith('Attendance session-org shadow observation failed', { code: 'UNKNOWN' })
    expect(recorder.snapshotForTesting().deltas).toEqual([])
  })
})

describe('recorder: flush path and run marker heartbeat', () => {
  it('the first beat is sent when start() is called, before any interval elapses; the timer beats after that', async () => {
    vi.useFakeTimers()
    const fake = createFakeDb()
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, flushIntervalMs: 60_000 })
    recorder.start()
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.runs.size).toBe(1)
    expect([...fake.runs.values()][0]).toMatchObject({ run_id: recorder.runId, flush_count: 1 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect([...fake.runs.values()][0].flush_count).toBe(2)
    // an idle beat still updates the heartbeat (no increments, one statement fewer)
    const idleBeat = fake.transactions.at(-1)!
    expect(idleBeat.statements.map((s) => s.sql)).toEqual([
      `SET LOCAL statement_timeout = '${shadow.STATEMENT_TIMEOUT_MS}ms'`,
      shadow.HEARTBEAT_SQL,
    ])
    await recorder.stop({ flush: false })
  })

  it('increments and heartbeat commit in ONE transaction: a failed flush moves neither, keeps the increments, and the next beat lands both', async () => {
    let failCounters = false
    const fake = createFakeDb({ failWhen: (s) => failCounters && s.sql === shadow.UPSERT_COUNTERS_SQL })
    const logger = { warn: vi.fn() }
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, logger })
    await recorder.flush() // run marker exists, flush_count 1
    recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG }), userId: 'u1', legacyOrgId: ORG })
    failCounters = true
    expect(await recorder.flush()).toEqual({ ok: false })
    expect([...fake.runs.values()][0].flush_count).toBe(1) // the heartbeat did not advance
    expect(fake.counters.size).toBe(0)
    expect(recorder.snapshotForTesting().deltas.map((d: any) => d.outcome).sort()).toEqual(['attempted', 'trivial'])
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledWith('Attendance session-org shadow flush failed; increments kept for the next beat', { code: '42P01' })
    failCounters = false
    expect(await recorder.flush()).toEqual({ ok: true })
    expect([...fake.runs.values()][0].flush_count).toBe(2)
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 1, trivial: 1 })
    // the statements of one successful beat, in order, inside one transaction
    expect(fake.transactions.at(-1)!.statements.map((s) => s.sql)).toEqual([
      `SET LOCAL statement_timeout = '${shadow.STATEMENT_TIMEOUT_MS}ms'`,
      shadow.UPSERT_COUNTERS_SQL,
      shadow.HEARTBEAT_SQL,
    ])
  })

  it('a flush that throws before its first statement neither rejects nor wedges later flushes', async () => {
    const throwingDb = { transaction: vi.fn(() => { throw Object.assign(new Error('pool closed'), { code: '57P01' }) }) }
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: throwingDb, logger: { warn: vi.fn() } })
    recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG }), userId: 'u1', legacyOrgId: ORG })
    await expect(recorder.flush()).resolves.toEqual({ ok: false })
    await expect(recorder.flush()).resolves.toEqual({ ok: false })
    expect(throwingDb.transaction).toHaveBeenCalledTimes(2)
  })

  it('day keys: increments carry the UTC day they happened on, and the day follows the database clock', async () => {
    let localNow = Date.parse('2026-12-06T23:59:59.900Z')
    const fake = createFakeDb({ now: () => localNow })
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, now: () => localNow })
    recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG }), userId: 'u1', legacyOrgId: ORG })
    localNow = Date.parse('2026-12-07T00:00:00.100Z')
    recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG }), userId: 'u1', legacyOrgId: ORG })
    await recorder.flush() // one late flush, two days
    expect(fake.tally(FAMILY, '2026-12-06')).toMatchObject({ attempted: 1, trivial: 1 })
    expect(fake.tally(FAMILY, '2026-12-07')).toMatchObject({ attempted: 1, trivial: 1 })

    // the database clock is 10 minutes ahead: after one heartbeat the recorder keys by it
    localNow = Date.parse('2026-12-07T23:55:00.000Z')
    const ahead = createFakeDb({ now: () => localNow, dbClockOffsetMs: 10 * 60 * 1000 })
    const skewed = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: ahead.db, now: () => localNow })
    expect(skewed.dayKeyNow()).toBe('2026-12-07') // before the first answer, the offset is zero
    await skewed.flush()
    expect(skewed.dayKeyNow()).toBe('2026-12-08')
  })

  it('stop() makes one final flush after any flush in progress, clears the timer and leaves the active set', async () => {
    vi.useFakeTimers()
    const fake = createFakeDb()
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, flushIntervalMs: 60_000 })
    recorder.start()
    recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG }), userId: 'u1', legacyOrgId: ORG })
    expect(shadow.getActiveSessionOrgShadowRecordersForTestingV1()).toContain(recorder)
    await recorder.stop({ flush: true })
    expect(shadow.getActiveSessionOrgShadowRecordersForTestingV1()).not.toContain(recorder)
    expect(recorder.snapshotForTesting().timerActive).toBe(false)
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 1, trivial: 1 })
    const beats = [...fake.runs.values()][0].flush_count
    await vi.advanceTimersByTimeAsync(180_000)
    expect([...fake.runs.values()][0].flush_count).toBe(beats)
    // a recorder that never started has no run marker to beat and discards its memory
    const unstarted = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db })
    unstarted.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG }), userId: 'u1', legacyOrgId: ORG })
    const before = fake.transactions.length
    await unstarted.stop({ flush: true })
    expect(fake.transactions.length).toBe(before)
  })
})

describe('mode off: every entry point is inert without a recorder', () => {
  it('slot runner is exactly fn(); observers do nothing; the boundary is returned as is', () => {
    // a plain function, not vi.fn: a spy re-wraps a returned promise, and identity is the point here
    const sentinel = Promise.resolve('execute-result')
    let calls = 0
    const fn = () => {
      calls += 1
      return sentinel
    }
    expect(shadow.runAttendanceSessionOrgShadowSlotV1(null, { routeFamily: DECISION }, fn)).toBe(sentinel)
    expect(calls).toBe(1)
    expect(shadow.observeAttendanceSessionOrgShadowRouteV1(null, { routeFamily: FAMILY })).toBeUndefined()
    expect(shadow.observeAttendanceSessionOrgShadowRowV1(null, ORG)).toBeUndefined()
    expect(shadow.observeAttendanceSessionOrgShadowDerivationV1(null, { orgId: ORG })).toBeUndefined()
    const boundary = { execute: vi.fn(), executeInExternalTransaction: vi.fn() }
    expect(shadow.wrapAttendanceRequestBoundaryForSessionOrgShadowV1(boundary, null)).toBe(boundary)
    expect(shadow.wrapAttendanceRequestBoundaryForSessionOrgShadowV1(null, {})).toBeNull()
    expect(shadow.getActiveSessionOrgShadowRecordersForTestingV1()).toEqual([])
  })
})

describe('in-transaction observation: the slot carrier', () => {
  // A stand-in for the core boundary: execute() reruns the whole body on a serialization failure, as
  // runAttendanceResultOperationTransactionV1 does, and calls the adapter's prepare (the row fetch).
  function fakeBoundary(rowOrgs: Array<string | null>, { failLast = false } = {}) {
    const runs = { bodies: 0 }
    const boundary = {
      async execute(input: { kind: string; routeVariant: string | null }) {
        for (let attempt = 0; ; attempt += 1) {
          runs.bodies += 1
          shadow.observeAttendanceSessionOrgShadowRowV1(currentRecorder, rowOrgs[attempt] ?? null)
          if (attempt < rowOrgs.length - 1) continue // 40001: the whole body runs again
          if (failLast) throw Object.assign(new Error('forbidden'), { status: 403 })
          return { kind: 'legacy', response: { ok: true, input: input.kind } }
        }
      },
      async executeInExternalTransaction(input: { kind: string }) {
        shadow.observeAttendanceSessionOrgShadowRowV1(currentRecorder, rowOrgs[0] ?? null)
        return { kind: 'legacy', response: { ok: true, input: input.kind } }
      },
    }
    return { boundary, runs }
  }
  let currentRecorder: any = null

  const decide = (recorder: any, boundary: any, claim: string | undefined) =>
    shadow.runAttendanceSessionOrgShadowSlotV1(
      recorder,
      { routeFamily: DECISION, req: request({ claim }), userId: 'approver-1', expects: shadow.EXPECTS_ROW },
      () => boundary.execute({ kind: 'request_decision', routeVariant: null }),
    )

  it('a decision whose row org differs from the session org is counted once on commit and once on rollback', async () => {
    const fake = createFakeDb({ memberships: { 'approver-1': [ORG] } })
    currentRecorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db })
    const wrapped = shadow.wrapAttendanceRequestBoundaryForSessionOrgShadowV1(fakeBoundary([OTHER]).boundary, currentRecorder)
    await decide(currentRecorder, wrapped, ORG)
    const refusing = shadow.wrapAttendanceRequestBoundaryForSessionOrgShadowV1(fakeBoundary([OTHER], { failLast: true }).boundary, currentRecorder)
    await expect(decide(currentRecorder, refusing, ORG)).rejects.toMatchObject({ status: 403 })
    await currentRecorder.whenIdleForTesting()
    await currentRecorder.flush()
    const rows = fake.rowsFor(null, DECISION).filter((row) => row.outcome === 'started')
    expect(rows.map((row: any) => row.categories).sort((a: any, b: any) => a.txn.localeCompare(b.txn))).toEqual([
      { claim: 'present', selector: 'absent', legacy: 'na', proposed: 'pass', row: 'different', derivation: 'na', txn: 'commit' },
      { claim: 'present', selector: 'absent', legacy: 'na', proposed: 'pass', row: 'different', derivation: 'na', txn: 'rollback' },
    ])
    expect(fake.tally(DECISION)).toMatchObject({ attempted: 2, started: 2, written: 2 })
    const sample = [...fake.samples.values()][0]
    expect(sample).toMatchObject({ target_source: 'claim', row_org_membership: 'non_member', membership_bucket: '1' })
    expect(JSON.stringify([...fake.samples.values()])).not.toContain(OTHER)
    expect(JSON.stringify([...fake.samples.values()])).not.toContain(ORG)
  })

  it('a forced retry is counted once, with the value of the last pass (the slot holds values, not counts)', async () => {
    const fake = createFakeDb()
    currentRecorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db })
    const { boundary, runs } = fakeBoundary([OTHER, ORG]) // first pass sees OTHER, the retry sees ORG
    const wrapped = shadow.wrapAttendanceRequestBoundaryForSessionOrgShadowV1(boundary, currentRecorder)
    await decide(currentRecorder, wrapped, ORG)
    expect(runs.bodies).toBe(2) // the body really ran twice
    await currentRecorder.flush()
    expect(fake.tally(DECISION)).toMatchObject({ attempted: 1, trivial: 1, started: 0 })
    expect(fake.rowsFor(null, DECISION).find((row) => row.outcome === 'trivial')!.categories).toMatchObject({ row: 'equal', txn: 'commit' })
  })

  it('a request that ends before the observation point is recorded as unreached, never as equal', async () => {
    const fake = createFakeDb()
    currentRecorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db })
    await expect(shadow.runAttendanceSessionOrgShadowSlotV1(
      currentRecorder,
      { routeFamily: DECISION, req: request({ claim: ORG }), userId: 'approver-1', expects: shadow.EXPECTS_ROW },
      async () => { throw Object.assign(new Error('replayed refusal'), { status: 409 }) },
    )).rejects.toThrow('replayed refusal')
    await currentRecorder.whenIdleForTesting()
    await currentRecorder.flush()
    expect(fake.rowsFor(null, DECISION).find((row) => row.outcome === 'started')!.categories).toMatchObject({ row: 'unreached', txn: 'rollback' })
  })

  it('a point reached with no slot writes no sample; it is counted by operation kind and route variant', async () => {
    const fake = createFakeDb()
    currentRecorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db })
    const wrapped = shadow.wrapAttendanceRequestBoundaryForSessionOrgShadowV1(fakeBoundary([OTHER]).boundary, currentRecorder)
    // the core's cancel-round redemption: no HTTP session, no slot
    await wrapped.executeInExternalTransaction({ kind: 'request_cancel', routeVariant: null })
    // an unwrapped HTTP route that reaches the same point
    await wrapped.execute({ kind: 'request_cancel', routeVariant: 'shift_swap_cancel' })
    // a call that never went through the boundary at all
    shadow.observeAttendanceSessionOrgShadowRowV1(currentRecorder, OTHER)
    await currentRecorder.flush()
    expect(fake.samples.size).toBe(0)
    const noSlot = fake.rowsFor(null, shadow.ROUTE_FAMILY_NO_SLOT)
    expect(noSlot.map((row: any) => [row.fingerprint, row.outcome, row.count]).sort()).toEqual([
      ['point=row;operation_kind=request_cancel;route_variant=none', 'reached', 1],
      ['point=row;operation_kind=request_cancel;route_variant=shift_swap_cancel', 'reached', 1],
      ['point=row;operation_kind=unframed;route_variant=unframed', 'reached', 1],
    ])
  })

  it('the derivation point records the derived org or the refusal reason, last write wins', async () => {
    const fake = createFakeDb({ memberships: { 'creator-1': [ORG], 'subject-9': [OTHER] } })
    currentRecorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db })
    const createFamily = 'POST /api/attendance/schedule-dispatch-requests'
    await shadow.runAttendanceSessionOrgShadowSlotV1(
      currentRecorder,
      { routeFamily: createFamily, req: request({ claim: ORG }), userId: 'creator-1', expects: shadow.EXPECTS_DERIVATION },
      async () => {
        // the pre-check derives ORG, the stamping call is refused for a subject outside the session org
        shadow.observeAttendanceSessionOrgShadowDerivationV1(currentRecorder, { orgId: ORG, subjectUserId: 'subject-9' })
        shadow.observeAttendanceSessionOrgShadowDerivationV1(currentRecorder, { rejected: 'selector_not_permitted', subjectUserId: 'subject-9' })
        return 'ok'
      },
    )
    await currentRecorder.whenIdleForTesting()
    await currentRecorder.flush()
    const sample = [...fake.samples.values()][0]
    expect(sample.categories).toMatchObject({ derivation: 'rejected_selector_not_permitted', txn: 'commit' })
    expect(sample.subject_membership).toBe('non_member')
  })
})

describe('sample rows (values-free)', () => {
  const job = (overrides: Record<string, unknown>) => ({ claimOrgId: null, rowOrgId: null, derivation: null, ...overrides })

  it('target_source and membership buckets for claim-less callers (0, 1, 2 memberships, only default)', () => {
    expect(shadow.buildSampleRow(job({}), [], [])).toMatchObject({ targetSource: 'none', membershipBucket: '0', nonSharedMembershipBucket: '0' })
    expect(shadow.buildSampleRow(job({}), [ORG], [])).toMatchObject({ targetSource: 'fallback', membershipBucket: '1', nonSharedMembershipBucket: '1' })
    expect(shadow.buildSampleRow(job({}), [ORG, OTHER], [])).toMatchObject({ targetSource: 'none', membershipBucket: '2+', nonSharedMembershipBucket: '2+' })
    expect(shadow.buildSampleRow(job({}), ['default'], [])).toMatchObject({ targetSource: 'fallback', membershipBucket: '1', nonSharedMembershipBucket: '0' })
    expect(shadow.buildSampleRow(job({}), ['default', ORG], [])).toMatchObject({ targetSource: 'none', membershipBucket: '2+', nonSharedMembershipBucket: '1' })
    expect(shadow.buildSampleRow(job({ claimOrgId: ORG }), [ORG], [])).toMatchObject({ targetSource: 'claim' })
  })

  it('row org and subject membership are member / non_member words, computed only when they differ from the claim', () => {
    expect(shadow.buildSampleRow(job({ claimOrgId: ORG, rowOrgId: ORG }), [ORG], []).rowOrgMembership).toBe('na')
    expect(shadow.buildSampleRow(job({ claimOrgId: ORG, rowOrgId: OTHER }), [ORG, OTHER], []).rowOrgMembership).toBe('member')
    expect(shadow.buildSampleRow(job({ claimOrgId: ORG, rowOrgId: OTHER }), [ORG], []).rowOrgMembership).toBe('non_member')
    expect(shadow.buildSampleRow(job({ claimOrgId: ORG, derivation: { orgId: ORG } }), [ORG], [ORG]).subjectMembership).toBe('na')
    expect(shadow.buildSampleRow(job({ claimOrgId: ORG, derivation: { orgId: OTHER } }), [ORG], [ORG, OTHER]).subjectMembership).toBe('member')
    expect(shadow.buildSampleRow(job({ claimOrgId: ORG, derivation: { rejected: 'unresolved' } }), [ORG], [OTHER]).subjectMembership).toBe('non_member')
  })
})

describe('run loss evaluation (criterion 3)', () => {
  const F = 60_000
  const T0 = Date.parse('2026-12-06T10:00:00.000Z')
  const run = (runId: string, startedAtMs: number, lastFlushAtMs: number) => ({ runId, startedAtMs, lastFlushAtMs, flushIntervalMs: F })

  it('a run beating within three intervals is alive; one silent for longer has ended', () => {
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([run('a', T0, T0 + 10 * F)], T0 + 13 * F)
    expect(result.runs[0]).toMatchObject({ ended: false, lossMs: 0 })
    const ended = shadow.evaluateAttendanceSessionOrgShadowRunsV1([run('a', T0, T0 + 10 * F)], T0 + 13 * F + 1)
    expect(ended.runs[0]).toMatchObject({ ended: true, lossMs: F, basis: 'one_interval', lossDay: '2026-12-06' })
  })

  it('killed before its first interval: the first beat left a marker, so the run is found and charged one interval', () => {
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([run('short', T0, T0)], T0 + 4 * F)
    expect(result.runs[0]).toMatchObject({ ended: true, lossMs: F, basis: 'one_interval' })
  })

  it('with a successor visible and nothing else beating, the loss is the real gap', () => {
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([
      run('a', T0, T0 + 5 * F),
      run('b', T0 + 5 * F + 7 * F, T0 + 30 * F),
    ], T0 + 31 * F)
    expect(result.runs.find((r: any) => r.runId === 'a')).toMatchObject({ ended: true, lossMs: 7 * F, basis: 'successor_gap' })
    expect(result.runs.find((r: any) => r.runId === 'b')).toMatchObject({ ended: false })
  })

  it('with another process beating across the gap, the restart cannot be attributed: one interval', () => {
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([
      run('a', T0, T0 + 5 * F),
      run('other-process', T0 + F, T0 + 30 * F),
      run('b', T0 + 9 * F, T0 + 30 * F),
    ], T0 + 31 * F)
    expect(result.runs.find((r: any) => r.runId === 'a')).toMatchObject({ ended: true, lossMs: F, basis: 'one_interval' })
  })

  it('a gap across midnight is charged to the earlier day', () => {
    const lastBeat = Date.parse('2026-12-06T23:58:00.000Z')
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([
      run('a', lastBeat - 60 * F, lastBeat),
      run('b', Date.parse('2026-12-07T00:05:00.000Z'), Date.parse('2026-12-07T06:00:00.000Z')),
    ], Date.parse('2026-12-07T06:00:30.000Z'))
    expect(result.lossByDay).toEqual({ '2026-12-06': 7 * F })
  })
})

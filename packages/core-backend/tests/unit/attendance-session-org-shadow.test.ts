import { createRequire } from 'node:module'
import { afterEach, describe, expect, it, vi } from 'vitest'

// Attendance org isolation, slice AOI-0: shadow v2 (ADR census-and-adr v3.1 §3.5; round-2 review H2-H9),
// without a database. The fake below models what the recorder relies on: each `transaction` either
// commits every statement it ran or none of them, committed statements change three in-memory tables,
// and now() is the transaction's start on the database clock. Real PostgreSQL evidence for the same
// properties is in tests/integration/attendance-session-org-shadow.db.test.ts.

const require = createRequire(import.meta.url)
const shadow = require('../../../../plugins/plugin-attendance/lib/attendance-session-org-shadow.cjs') as any

const ORG = 'org-session-a'
const OTHER = 'org-other-b'
const THIRD = 'org-third-c'
const FAMILY = 'POST /api/attendance/punch'
const DECISION = 'POST /api/attendance/requests/:id/approve'
const CREATE = 'POST /api/attendance/schedule-dispatch-requests'
const AMPLE = { total: 1, idle: 1, waiting: 0, max: 20 }
const NO_HEADROOM = { total: 20, idle: 0, waiting: 3, max: 20 }
const F = 60_000

type Statement = { sql: string; params: unknown[] }
type FakeOptions = {
  memberships?: Record<string, string[]>
  failWhen?: (statement: Statement) => boolean
  // fail before the callback runs, as a BEGIN that never answered
  failBeginWhen?: (transactionIndex: number) => boolean
  holdSamples?: boolean
  dbClockOffsetMs?: number
  now?: () => number
  headroom?: () => unknown
  // commit the transaction, then throw as if the COMMIT acknowledgement was lost
  lostAckWhen?: (transactionIndex: number) => boolean
  // pause a transaction at a statement until releaseGate()
  gateWhen?: (statement: Statement) => boolean
  // the wait for a connection and BEGIN: runs before the transaction's now() is taken
  checkout?: () => void
  // each statement, as it runs (before it answers): a slow statement moves the clock here
  onStatement?: (statement: Statement) => void
  // pause a transaction after its last statement, before its COMMIT and the connection's return,
  // until releaseGate()
  gateCommitWhen?: (transactionIndex: number) => boolean
}
type RunRow = {
  run_id: string
  started_ms: number
  first_flush_ms: number
  last_flush_ms: number
  drained_ms: number
  flush_interval_ms: number
  flush_count: number
  beats_missed: number
  samples_in_flight: number
  samples_in_flight_keys: Array<{ day: string; route_family: string; count: number }>
  last_applied_seq: number
}

const liveFakes = new Set<{ releaseGate: () => void; releaseSamples: () => void }>()

function createFakeDb(options: FakeOptions = {}) {
  const counters = new Map<string, { day: string; route_family: string; fingerprint: string; outcome: string; count: number; categories: unknown }>()
  const runs = new Map<string, RunRow>()
  const samples = new Map<string, Record<string, unknown>>()
  const transactions: Array<{ statements: Statement[]; committed: boolean }> = []
  const held: Array<() => void> = []
  const gates: Array<() => void> = []
  const now = options.now ?? Date.now
  const open = { now: 0, max: 0 }

  async function transaction(callback: (trx: { query: (sql: string, params?: unknown[]) => Promise<unknown[]> }) => Promise<unknown>) {
    const index = transactions.length
    const record = { statements: [] as Statement[], committed: false }
    transactions.push(record)
    open.now += 1
    open.max = Math.max(open.max, open.now)
    try {
      if (options.failBeginWhen?.(index)) throw Object.assign(new Error('terminating connection'), { code: '57P01' })
      options.checkout?.()
      // now(): the transaction's start, on the database clock
      const dbNow = now() + (options.dbClockOffsetMs ?? 0)
      const pendingCounters: Array<Record<string, any>> = []
      const pendingRuns: Array<unknown[]> = []
      const pendingSamples = new Map<string, unknown[]>()
      const trx = {
        async query(sql: string, params: unknown[] = []) {
          const statement = { sql, params }
          record.statements.push(statement)
          options.onStatement?.(statement)
          if (options.gateWhen?.(statement)) await new Promise<void>((resolve) => gates.push(resolve))
          if (options.failWhen?.(statement)) {
            throw Object.assign(new Error('relation does not exist'), { code: '42P01' })
          }
          if (sql === shadow.UPSERT_COUNTERS_SQL) {
            pendingCounters.push(...JSON.parse(String(params[0])))
            return []
          }
          if (sql === shadow.LAST_APPLIED_SEQ_SQL) {
            const run = runs.get(String(params[0]))
            return run ? [{ last_applied_seq: String(run.last_applied_seq) }] : []
          }
          if (sql === shadow.HEARTBEAT_SQL) {
            pendingRuns.push(params)
            return [{ db_now_ms: dbNow }]
          }
          if (sql === shadow.MEMBERSHIP_SQL) {
            return (options.memberships?.[String(params[0])] ?? []).map((org_id) => ({ org_id }))
          }
          if (sql === shadow.INSERT_SAMPLE_SQL) {
            if (options.holdSamples) await new Promise<void>((resolve) => held.push(resolve))
            // the unique index: day, route family, user, fingerprint, row_org_membership, subject_membership
            const key = [params[0], params[1], params[2], params[3], params[8], params[9]].join('|')
            if (samples.has(key) || pendingSamples.has(key)) return [] // ON CONFLICT DO NOTHING: RETURNING gives no row
            pendingSamples.set(key, params)
            return [{ inserted: true }]
          }
          return []
        },
      }
      const result = await callback(trx)
      if (options.gateCommitWhen?.(index)) await new Promise<void>((resolve) => gates.push(resolve))
      // commit
      for (const row of pendingCounters) {
        const key = [row.day, row.route_family, row.fingerprint, row.outcome].join('|')
        const existing = counters.get(key)
        if (existing) existing.count += Number(row.count)
        else counters.set(key, { ...row, count: Number(row.count) } as any)
      }
      for (const params of pendingRuns) {
        const [runId, startedAgoMs, drainedAgoMs, intervalMs, beatsMissed, , , inFlight, inFlightKeys, seq] = params
        const existing = runs.get(String(runId))
        const drained = dbNow - Number(drainedAgoMs)
        if (existing) {
          existing.flush_count += 1
          existing.last_flush_ms = dbNow
          existing.drained_ms = Math.max(existing.drained_ms, drained)
          existing.beats_missed = Math.max(existing.beats_missed, Number(beatsMissed))
          existing.samples_in_flight = Number(inFlight)
          existing.samples_in_flight_keys = JSON.parse(String(inFlightKeys))
          existing.last_applied_seq = Math.max(existing.last_applied_seq, Number(seq))
        } else {
          runs.set(String(runId), {
            run_id: String(runId),
            started_ms: dbNow - Number(startedAgoMs),
            first_flush_ms: dbNow,
            last_flush_ms: dbNow,
            drained_ms: drained,
            flush_interval_ms: Number(intervalMs),
            flush_count: 1,
            beats_missed: Number(beatsMissed),
            samples_in_flight: Number(inFlight),
            samples_in_flight_keys: JSON.parse(String(inFlightKeys)),
            last_applied_seq: Number(seq),
          })
        }
      }
      for (const [key, params] of pendingSamples) {
        samples.set(key, {
          day: params[0], route_family: params[1], user_id: params[2], fingerprint: params[3],
          categories: JSON.parse(String(params[4])), membership_bucket: params[5], non_shared_membership_bucket: params[6],
          target_source: params[7], row_org_membership: params[8], subject_membership: params[9], run_id: params[10],
        })
      }
      record.committed = true
      if (options.lostAckWhen?.(index)) throw Object.assign(new Error('connection terminated'), { code: '08006' })
      return result
    } finally {
      open.now -= 1
    }
  }

  function rowsFor(day: string | null, family: string) {
    return [...counters.values()].filter((row) => row.route_family === family && (day === null || row.day === day))
  }

  const fake = {
    db: { transaction: vi.fn(transaction), poolHeadroom: vi.fn(options.headroom ?? (() => AMPLE)) },
    counters,
    runs,
    samples,
    transactions,
    open,
    releaseSamples() {
      while (held.length > 0) held.shift()!()
    },
    releaseGate() {
      while (gates.length > 0) gates.shift()!()
    },
    gateCount: () => gates.length,
    heldCount: () => held.length,
    rowsFor,
    /** The counters of one family (one day, or all), with the in-flight count the runs' last beats report. */
    tally(family: string, day: string | null = null) {
      let inFlight = 0
      for (const run of runs.values()) {
        for (const key of run.samples_in_flight_keys) {
          if (key.route_family === family && (day === null || key.day === day)) inFlight += Number(key.count)
        }
      }
      return shadow.tallyAttendanceSessionOrgShadowCountersV1(rowsFor(day, family), inFlight)
    },
    /** The run rows as the evaluator reads them. */
    evalRuns() {
      return [...runs.values()].map((run) => ({
        runId: run.run_id,
        startedAtMs: run.started_ms,
        firstFlushAtMs: run.first_flush_ms,
        lastFlushAtMs: run.last_flush_ms,
        drainedThroughMs: run.drained_ms,
        beatsMissed: run.beats_missed,
        flushIntervalMs: run.flush_interval_ms,
      }))
    },
  }
  liveFakes.add(fake)
  return fake
}

function request({ claim, body, query, headers }: { claim?: string; body?: unknown; query?: unknown; headers?: unknown } = {}) {
  return { authenticatedTenantId: claim, body: body ?? {}, query: query ?? {}, headers: headers ?? {} }
}

/** A recorder whose clock offset is known (the first heartbeat answered), as after start(). */
async function calibratedRecorder(fake: ReturnType<typeof createFakeDb>, options: Record<string, unknown> = {}) {
  const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, ...options })
  expect(await recorder.flush()).toEqual({ ok: true })
  expect(recorder.snapshotForTesting().calibrated).toBe(true)
  return recorder
}

/** No claim: non-trivial, sampled. One key per user. */
const nonTrivial = (recorder: any, userId: string, routeFamily = FAMILY) =>
  recorder.observeRoute({ routeFamily, req: request(), userId, legacyOrgId: 'default' })
/** Claim equal to today's org: trivial. */
const trivial = (recorder: any, userId: string, routeFamily = FAMILY) =>
  recorder.observeRoute({ routeFamily, req: request({ claim: ORG }), userId, legacyOrgId: ORG })

const flushMicrotasks = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve()
}

/** Microtasks only (fake timers may be on), until the condition holds. */
async function until(condition: () => boolean, label: string) {
  for (let i = 0; i < 5000; i += 1) {
    if (condition()) return
    await Promise.resolve()
  }
  throw new Error(`never reached: ${label}`)
}

const inUse = () => shadow.getSessionOrgShadowConnectionsInUseForTestingV1()

afterEach(async () => {
  vi.useRealTimers()
  // a test that held a sample or a beat lets it go, so that no shadow connection outlives it
  for (let i = 0; i < 50; i += 1) {
    for (const fake of liveFakes) {
      fake.releaseGate()
      fake.releaseSamples()
    }
    const current = inUse()
    if (current.samples === 0 && current.flushes === 0) break
    await new Promise((resolve) => setImmediate(resolve))
  }
  liveFakes.clear()
  for (const recorder of shadow.getActiveSessionOrgShadowRecordersForTestingV1()) recorder.stop({ flush: false })
  expect(inUse()).toEqual({ samples: 0, flushes: 0 })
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
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_ROW, slot: { row: null }, txn: 'rollback' }, { row: 'unreached', txn: 'rollback', proposed: 'pass' }],
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_ROW, slot: { row: null }, txn: shadow.TXN_REFUSED_PRE_TXN }, { row: 'unreached', txn: 'refused_pre_txn' }],
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_ROW, slot: { row: { orgId: OTHER } }, txn: 'commit' }, { row: 'different', txn: 'commit', proposed: 'not_found' }],
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_ROW, slot: { row: { orgId: null } } }, { row: 'different', proposed: 'not_found' }],
      [{ expects: shadow.EXPECTS_ROW, slot: { row: { orgId: ORG } } }, { row: 'no_claim', proposed: 'session_org_required' }],
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_DERIVATION, slot: { derivation: null } }, { derivation: 'unreached', proposed: 'pass' }],
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_DERIVATION, slot: { derivation: { orgId: OTHER } } }, { derivation: 'different', proposed: 'subject_check' }],
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_DERIVATION, slot: { derivation: { rejected: 'selector_not_permitted' } } }, { derivation: 'rejected_selector_not_permitted', proposed: 'subject_check' }],
      [{ claimOrgId: ORG, expects: shadow.EXPECTS_DERIVATION, slot: { derivation: { rejected: 'unresolved' } } }, { derivation: 'rejected_unresolved', proposed: 'subject_check' }],
    ]
    for (const [input, expected] of cases) {
      const result = classify(input)
      expect(result.trivial, JSON.stringify(input)).toBe(false)
      expect(result.categories, JSON.stringify(input)).toMatchObject(expected)
      // the fingerprint is the categories in a fixed order, closed words only
      expect(result.fingerprint).toBe(shadow.CATEGORY_ORDER.map((key: string) => `${key}=${result.categories[key]}`).join(';'))
      expect(result.fingerprint).not.toContain(ORG)
      expect(result.fingerprint).not.toContain(OTHER)
    }
  })

  it('proposed is decided after the in-transaction observations, in the session leg\'s order', () => {
    // a row of another org: enforcement answers 404 (ADR §2.2), even with selector and claim fine
    expect(classify({ claimOrgId: ORG, selectors: { present: true, values: [ORG] }, expects: shadow.EXPECTS_ROW, slot: { row: { orgId: OTHER } } })
      .categories.proposed).toBe('not_found')
    // no claim comes first (403), whatever the row
    expect(classify({ expects: shadow.EXPECTS_ROW, slot: { row: { orgId: OTHER } } }).categories.proposed).toBe('session_org_required')
    // a row 404 outranks a derivation that would need the subject check
    expect(classify({ claimOrgId: ORG, expects: shadow.EXPECTS_ROW_AND_DERIVATION, slot: { row: { orgId: OTHER }, derivation: { orgId: OTHER } } })
      .categories.proposed).toBe('not_found')
    expect(classify({ claimOrgId: ORG, expects: shadow.EXPECTS_ROW_AND_DERIVATION, slot: { row: { orgId: ORG }, derivation: { orgId: OTHER } } })
      .categories.proposed).toBe('subject_check')
    expect(classify({ claimOrgId: ORG, expects: shadow.EXPECTS_ROW_AND_DERIVATION, slot: { row: { orgId: ORG }, derivation: { orgId: ORG } } })
      .categories.proposed).toBe('pass')
  })
})

describe('recorder: counters, dedupe, cap and the identities', () => {
  it('AOI-8 counts borrows by closed call site and scheduled skips without issuing SQL on the observation path', async () => {
    const now = () => Date.UTC(2026, 5, 1, 12)
    const fake = createFakeDb({ now })
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, now })
    recorder.observeRuleBorrow('default-rule-display')
    expect(fake.transactions).toHaveLength(0)
    expect(await recorder.flush()).toEqual({ ok: true }) // calibrates the pending observation
    recorder.observeRuleBorrow('default-rule-display')
    recorder.observeRuleBorrow('work-context')
    recorder.observeRuleBorrow('unregistered-input')
    recorder.observeReportRuleSkip()
    expect(fake.transactions).toHaveLength(1)
    expect(await recorder.flush()).toEqual({ ok: true })
    const bySite = (site: string, count: number) => ({
      day: '2026-06-01', route_family: 'default_rule_borrow', fingerprint: `call_site=${site}`,
      outcome: 'reached', categories: { call_site: site }, count,
    })
    expect(fake.rowsFor(null, 'default_rule_borrow')).toEqual([
      bySite('default-rule-display', 2), bySite('unknown', 1), bySite('work-context', 1),
    ])
    expect(fake.rowsFor(null, 'default_rule_required')).toEqual([
      { ...bySite('scheduled-report', 1), route_family: 'default_rule_required' },
    ])
    expect(fake.samples.size).toBe(0)
    expect(fake.counters.size).toBe(4)
  })

  it('identities hold exactly: attempted = trivial + deduped + dropped + started; started = written + duplicate + failed + abandoned + in flight', async () => {
    const fake = createFakeDb({ memberships: { u1: [ORG], u2: [ORG, OTHER] } })
    const recorder = await calibratedRecorder(fake)
    for (let i = 0; i < 5; i += 1) trivial(recorder, 'u1')
    for (let i = 0; i < 3; i += 1) nonTrivial(recorder, 'u2') // one key: started once, then deduped twice
    await recorder.whenIdleForTesting()
    recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG, body: { orgId: OTHER } }), userId: 'u1', legacyOrgId: OTHER })
    await recorder.whenIdleForTesting()
    await recorder.flush()
    const tally = fake.tally(FAMILY)
    expect(tally).toMatchObject({ attempted: 9, trivial: 5, deduped: 2, dropped: 0, started: 2, written: 2, duplicate: 0, failed: 0, abandoned: 0, inFlight: 0 })
    expect(tally.classifiedEqualsAttempted).toBe(true)
    expect(tally.startedEqualsSettledPlusInFlight).toBe(true)
    expect(tally.unsettled).toBe(0)
    expect(tally.dropBound).toBe(0)
    expect(fake.samples.size).toBe(2)
  })

  it('the sample cap is one, and SHADOW_CONNECTION_CAP is two (one sample, one beat)', () => {
    expect(shadow.SHADOW_CONNECTION_CAP).toBe(2)
    expect(shadow.FLUSH_CONNECTIONS).toBe(1)
    expect(shadow.SAMPLE_CONCURRENCY_CAP).toBe(1)
    // a larger cap asked for is clamped
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: createFakeDb().db, sampleCap: 8 })
    expect(recorder.sampleCap).toBe(1)
  })

  it('with the cap full, a repeat of a started sample is deduped (no slot needed), a new key is dropped and not remembered', async () => {
    const fake = createFakeDb({ holdSamples: true, memberships: { u1: [ORG], u2: [ORG], u3: [ORG] } })
    const recorder = await calibratedRecorder(fake)
    nonTrivial(recorder, 'u1') // started, holds the only slot
    await until(() => fake.heldCount() === 1, 'sample held')
    expect(recorder.snapshotForTesting().inFlight).toBe(1)
    nonTrivial(recorder, 'u1') // same key: deduped, even though the cap is full
    nonTrivial(recorder, 'u2') // new key, cap full: dropped
    nonTrivial(recorder, 'u2') // still not remembered: dropped again
    fake.releaseSamples()
    await recorder.whenIdleForTesting()
    nonTrivial(recorder, 'u2') // a later request that day tries again: started
    await until(() => fake.heldCount() === 1, 'second sample held')
    fake.releaseSamples()
    await recorder.whenIdleForTesting()
    await recorder.flush()
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 5, trivial: 0, deduped: 1, dropped: 2, started: 2, written: 2 })
    expect(fake.tally(FAMILY).classifiedEqualsAttempted).toBe(true)
  })

  it('a full dedupe set records new keys as dropped and stops remembering them; counters keep counting', async () => {
    const fake = createFakeDb({ memberships: {} })
    const recorder = await calibratedRecorder(fake, { dedupeCapacity: 2 })
    for (const userId of ['u1', 'u2', 'u3', 'u3']) {
      nonTrivial(recorder, userId)
      await recorder.whenIdleForTesting()
    }
    trivial(recorder, 'u4')
    await recorder.whenIdleForTesting()
    expect(recorder.snapshotForTesting().dedupeSize).toBe(2)
    await recorder.flush()
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 5, trivial: 1, started: 2, dropped: 2, deduped: 0, written: 2 })
    expect(fake.samples.size).toBe(2)
  })

  it('a failed sample is counted as failed and is not retried the same day', async () => {
    const fake = createFakeDb({ failWhen: (s) => s.sql === shadow.INSERT_SAMPLE_SQL })
    const logger = { warn: vi.fn() }
    const recorder = await calibratedRecorder(fake, { logger })
    nonTrivial(recorder, 'u1')
    await recorder.whenIdleForTesting()
    nonTrivial(recorder, 'u1')
    await recorder.whenIdleForTesting()
    await recorder.flush()
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 2, started: 1, failed: 1, deduped: 1, written: 0 })
    // values-free warning: a fixed message and a SQLSTATE, nothing else
    expect(logger.warn).toHaveBeenCalledWith('Attendance session-org shadow sample write failed', { code: '42P01' })
  })

  it('H8/H7(d): an overdue sample keeps its slot and stays in flight until its connection is released; only then is it counted, as abandoned', async () => {
    const fake = createFakeDb({ holdSamples: true, memberships: { u1: [ORG], u2: [ORG] } })
    const logger = { warn: vi.fn() }
    const recorder = await calibratedRecorder(fake, { sampleWatchMs: 1000, logger })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    nonTrivial(recorder, 'u1')
    await until(() => fake.heldCount() === 1, 'sample held')
    await vi.advanceTimersByTimeAsync(1001)
    expect(logger.warn).toHaveBeenCalledWith('Attendance session-org shadow sample not settled in time; counted as abandoned when it ends', { code: 'UNKNOWN' })
    // past its watch time the sample still holds its connection, so it still holds its slot
    expect(recorder.snapshotForTesting()).toMatchObject({ inFlight: 1 })
    expect(inUse().samples).toBe(1)
    nonTrivial(recorder, 'u2') // dropped: the slot is still taken
    // a beat now commits one consistent picture: started 1, nothing settled, one in flight
    expect(await recorder.flush()).toEqual({ ok: true })
    const during = fake.tally(FAMILY)
    expect(during).toMatchObject({ started: 1, written: 0, abandoned: 0, dropped: 1, inFlight: 1 })
    expect(during.startedEqualsSettledPlusInFlight).toBe(true)
    expect([...fake.runs.values()][0].samples_in_flight).toBe(1)
    fake.releaseSamples() // the late write lands, but it was overdue: abandoned, not written
    await vi.advanceTimersByTimeAsync(1)
    await recorder.whenIdleForTesting()
    expect(inUse().samples).toBe(0)
    expect(await recorder.flush()).toEqual({ ok: true })
    const after = fake.tally(FAMILY)
    expect(after).toMatchObject({ started: 1, written: 0, duplicate: 0, failed: 0, abandoned: 1, inFlight: 0 })
    expect(after.startedEqualsSettledPlusInFlight).toBe(true)
    expect(after.dropBound).toBe(2)
  })

  it('never throws into the request: a selector whose getter throws is a warning, not an exception', async () => {
    const logger = { warn: vi.fn() }
    const recorder = await calibratedRecorder(createFakeDb(), { logger })
    const req = { authenticatedTenantId: ORG, get body() { throw new Error('boom') }, query: {}, headers: {} }
    expect(() => recorder.observeRoute({ routeFamily: FAMILY, req, userId: 'u1', legacyOrgId: ORG })).not.toThrow()
    expect(logger.warn).toHaveBeenCalledWith('Attendance session-org shadow observation failed', { code: 'UNKNOWN' })
    expect(recorder.snapshotForTesting().deltas).toEqual([])
  })

  it('row relation: two row orgs on one day are two samples, with each membership word, in either arrival order', async () => {
    // the approver belongs to ORG (the session org) and THIRD, not OTHER
    for (const order of [[THIRD, OTHER], [OTHER, THIRD]]) {
      const fake = createFakeDb({ memberships: { 'approver-1': [ORG, THIRD] } })
      const recorder = await calibratedRecorder(fake)
      const decide = async (rowOrg: string) => {
        await shadow.runAttendanceSessionOrgShadowSlotV1(
          recorder,
          { routeFamily: DECISION, req: request({ claim: ORG }), userId: 'approver-1', expects: shadow.EXPECTS_ROW },
          async () => { shadow.observeAttendanceSessionOrgShadowRowV1(recorder, rowOrg) },
        )
        await recorder.whenIdleForTesting()
      }
      for (const rowOrg of order) await decide(rowOrg)
      await decide(order[0]) // the same row org again: deduped
      await recorder.flush()
      expect(fake.tally(DECISION), order.join(',')).toMatchObject({ attempted: 3, started: 2, deduped: 1, written: 2, duplicate: 0 })
      const rows = [...fake.samples.values()]
      expect(rows.map((row) => row.row_org_membership).sort(), order.join(',')).toEqual(['member', 'non_member'])
      // one fingerprint, two rows: the table is unique on the membership words, and nothing else is stored
      expect(new Set(rows.map((row) => row.fingerprint)).size).toBe(1)
      expect(JSON.stringify(rows)).not.toContain(OTHER)
      expect(JSON.stringify(rows)).not.toContain(THIRD)
      expect(Object.keys(rows[0]).sort()).toEqual([
        'categories', 'day', 'fingerprint', 'membership_bucket', 'non_shared_membership_bucket', 'route_family',
        'row_org_membership', 'run_id', 'subject_membership', 'target_source', 'user_id',
      ])
    }
  })

  it('F5: a third row org with the same membership word starts a sample the unique index absorbs: counted as duplicate, not written', async () => {
    const fake = createFakeDb({ memberships: { 'approver-1': [ORG] } })
    const recorder = await calibratedRecorder(fake)
    for (const rowOrg of [OTHER, THIRD]) {
      await shadow.runAttendanceSessionOrgShadowSlotV1(
        recorder,
        { routeFamily: DECISION, req: request({ claim: ORG }), userId: 'approver-1', expects: shadow.EXPECTS_ROW },
        async () => { shadow.observeAttendanceSessionOrgShadowRowV1(recorder, rowOrg) },
      )
      await recorder.whenIdleForTesting()
    }
    await recorder.flush()
    const tally = fake.tally(DECISION)
    expect(tally).toMatchObject({ attempted: 2, started: 2, written: 1, duplicate: 1, failed: 0, abandoned: 0 })
    expect(tally.startedEqualsSettledPlusInFlight).toBe(true)
    expect([...fake.samples.values()].map((row) => row.row_org_membership)).toEqual(['non_member'])
    // the insert asks for its row back, so an absorbed conflict is told apart from an inserted row
    expect(shadow.INSERT_SAMPLE_SQL).toMatch(/ON CONFLICT \(day, route_family, user_id, fingerprint, row_org_membership, subject_membership\) DO NOTHING\s+RETURNING true AS inserted$/)
  })

  it('H9: the subject relation includes the claim: a subject in A and C, one actor under claims A and B, in either order, records member and non_member', async () => {
    for (const order of [[ORG, OTHER], [OTHER, ORG]]) {
      const fake = createFakeDb({ memberships: { 'creator-1': [ORG, OTHER], 'subject-9': [ORG, THIRD] } })
      const recorder = await calibratedRecorder(fake)
      for (const claim of order) {
        await shadow.runAttendanceSessionOrgShadowSlotV1(
          recorder,
          { routeFamily: CREATE, req: request({ claim }), userId: 'creator-1', expects: shadow.EXPECTS_DERIVATION },
          async () => {
            // the subject's own org is THIRD: different from either claim
            shadow.observeAttendanceSessionOrgShadowDerivationV1(recorder, { orgId: THIRD, subjectUserId: 'subject-9' })
          },
        )
        await recorder.whenIdleForTesting()
      }
      await recorder.flush()
      expect(fake.tally(CREATE), order.join(',')).toMatchObject({ attempted: 2, started: 2, deduped: 0, written: 2 })
      const rows = [...fake.samples.values()]
      // both requests have one fingerprint; only the subject's membership in the claim differs
      expect(new Set(rows.map((row) => row.fingerprint)).size).toBe(1)
      expect(rows.map((row) => row.subject_membership).sort(), order.join(',')).toEqual(['member', 'non_member'])
      expect(JSON.stringify(rows)).not.toContain(OTHER)
      expect(JSON.stringify(rows)).not.toContain(THIRD)
    }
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
    expect([...fake.runs.values()][0]).toMatchObject({ run_id: recorder.runId, flush_count: 1, beats_missed: 0 })
    await vi.advanceTimersByTimeAsync(60_000)
    expect([...fake.runs.values()][0].flush_count).toBe(2)
    // an idle beat still updates the heartbeat (no increments: no sequence read, no upsert)
    const idleBeat = fake.transactions.at(-1)!
    expect(idleBeat.statements.map((s) => s.sql)).toEqual([
      shadow.SET_STATEMENT_TIMEOUT_SQL,
      shadow.SET_LOCK_TIMEOUT_SQL,
      shadow.HEARTBEAT_SQL,
    ])
    await recorder.stop({ flush: false })
  })

  it('increments and heartbeat commit in ONE transaction: a failed flush moves neither, keeps the increments, and the next beat lands both', async () => {
    let failCounters = false
    const fake = createFakeDb({ failWhen: (s) => failCounters && s.sql === shadow.UPSERT_COUNTERS_SQL })
    const logger = { warn: vi.fn() }
    const recorder = await calibratedRecorder(fake, { logger }) // run marker exists, flush_count 1
    trivial(recorder, 'u1')
    failCounters = true
    expect(await recorder.flush()).toEqual({ ok: false })
    expect([...fake.runs.values()][0].flush_count).toBe(1) // the heartbeat did not advance
    expect(fake.counters.size).toBe(0)
    expect(recorder.snapshotForTesting()).toMatchObject({ inDoubtSeq: 1, beatsMissed: 1 }) // the batch is kept with its sequence
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledWith('Attendance session-org shadow flush failed; increments kept for the next beat', { code: '42P01' })
    failCounters = false
    expect(await recorder.flush()).toEqual({ ok: true })
    expect([...fake.runs.values()][0]).toMatchObject({ flush_count: 2, beats_missed: 1 })
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 1, trivial: 1 })
    // the statements of one successful beat, in order, inside one transaction
    expect(fake.transactions.at(-1)!.statements.map((s) => s.sql)).toEqual([
      shadow.SET_STATEMENT_TIMEOUT_SQL,
      shadow.SET_LOCK_TIMEOUT_SQL,
      shadow.LAST_APPLIED_SEQ_SQL,
      shadow.UPSERT_COUNTERS_SQL,
      shadow.HEARTBEAT_SQL,
    ])
  })

  it('a COMMIT whose acknowledgement is lost is not applied twice: the kept batch is skipped by its sequence', async () => {
    let loseAck = false
    const fake = createFakeDb({ lostAckWhen: () => loseAck })
    const recorder = await calibratedRecorder(fake)
    trivial(recorder, 'u1')
    loseAck = true
    expect(await recorder.flush()).toEqual({ ok: false }) // committed, but the caller saw an error
    loseAck = false
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 1, trivial: 1 })
    // new increments wait: the kept batch is retried alone
    trivial(recorder, 'u2')
    expect(await recorder.flush()).toEqual({ ok: true })
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 1, trivial: 1 })
    const retry = fake.transactions.at(-1)!.statements.map((s) => s.sql)
    expect(retry).toContain(shadow.LAST_APPLIED_SEQ_SQL)
    expect(retry).not.toContain(shadow.UPSERT_COUNTERS_SQL)
    expect([...fake.runs.values()][0].last_applied_seq).toBe(1)
    expect(await recorder.flush()).toEqual({ ok: true })
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 2, trivial: 2 })
    expect([...fake.runs.values()][0].last_applied_seq).toBe(2)
  })

  it('the heartbeat carries the in-flight counts frozen with its batch, per day and family, not ones read while the flush waited', async () => {
    let gate = false
    const fake = createFakeDb({ holdSamples: true, memberships: { u1: [ORG] }, gateWhen: (s) => gate && s.sql === shadow.LAST_APPLIED_SEQ_SQL })
    const recorder = await calibratedRecorder(fake)
    nonTrivial(recorder, 'u1')
    await until(() => fake.heldCount() === 1, 'sample held')
    expect(recorder.snapshotForTesting().inFlight).toBe(1)
    gate = true
    const flushing = recorder.flush() // freezes { attempted, started } with in-flight 1, then waits
    await until(() => fake.gateCount() === 1, 'beat gated')
    gate = false
    fake.releaseSamples()
    await recorder.whenIdleForTesting() // the sample settles while the flush waits
    expect(recorder.snapshotForTesting().inFlight).toBe(0)
    fake.releaseGate()
    expect(await flushing).toEqual({ ok: true })
    // the committed batch says started 1, settled 0, and its heartbeat says 1 in flight: consistent
    const day = recorder.dayKeyNow()
    expect(fake.tally(FAMILY)).toMatchObject({ started: 1, written: 0, inFlight: 1 })
    expect(fake.tally(FAMILY).startedEqualsSettledPlusInFlight).toBe(true)
    expect([...fake.runs.values()][0]).toMatchObject({ samples_in_flight: 1, samples_in_flight_keys: [{ day, route_family: FAMILY, count: 1 }] })
    expect(await recorder.flush()).toEqual({ ok: true })
    expect(fake.tally(FAMILY)).toMatchObject({ started: 1, written: 1, inFlight: 0 })
    expect([...fake.runs.values()][0]).toMatchObject({ samples_in_flight: 0, samples_in_flight_keys: [] })
  })

  it('counter rows go out in key order, and the upsert keeps that order (no lock-order deadlock between processes)', async () => {
    const fake = createFakeDb()
    const recorder = await calibratedRecorder(fake)
    for (const family of ['POST /z', 'POST /m', 'POST /a']) {
      nonTrivial(recorder, 'u1', family)
      trivial(recorder, 'u1', family)
    }
    await recorder.whenIdleForTesting()
    await recorder.flush()
    const upsert = fake.transactions.flatMap((t) => t.statements).find((s) => s.sql === shadow.UPSERT_COUNTERS_SQL)!
    const rows = JSON.parse(String(upsert.params[0])) as Array<Record<string, string>>
    const keys = rows.map((row) => [row.day, row.route_family, row.fingerprint, row.outcome])
    const sorted = [...keys].sort((a, b) => {
      for (let i = 0; i < 4; i += 1) {
        if (a[i] < b[i]) return -1
        if (a[i] > b[i]) return 1
      }
      return 0
    })
    expect(keys.length).toBeGreaterThan(3)
    expect(keys).toEqual(sorted)
    expect(shadow.UPSERT_COUNTERS_SQL).toMatch(/ORDER BY d\.day COLLATE "C", d\.route_family COLLATE "C", d\.fingerprint COLLATE "C", d\.outcome COLLATE "C"\s+ON CONFLICT/)
  })

  it('a flush that throws before its first statement neither rejects nor wedges later flushes, and frees its connection slot', async () => {
    const throwingDb = { transaction: vi.fn(() => { throw Object.assign(new Error('pool closed'), { code: '57P01' }) }), poolHeadroom: () => AMPLE }
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: throwingDb, logger: { warn: vi.fn() } })
    trivial(recorder, 'u1')
    await expect(recorder.flush()).resolves.toEqual({ ok: false })
    await expect(recorder.flush()).resolves.toEqual({ ok: false })
    expect(throwingDb.transaction).toHaveBeenCalledTimes(2)
    expect(inUse().flushes).toBe(0)
    expect(recorder.snapshotForTesting().beatsMissed).toBe(2)
  })

  it('day keys: increments carry the UTC day they happened on, and the day follows the database clock', async () => {
    let localNow = Date.parse('2026-12-06T23:59:00.000Z')
    const fake = createFakeDb({ now: () => localNow })
    const recorder = await calibratedRecorder(fake, { now: () => localNow })
    localNow = Date.parse('2026-12-06T23:59:59.900Z')
    trivial(recorder, 'u1')
    localNow = Date.parse('2026-12-07T00:00:00.100Z')
    trivial(recorder, 'u1')
    await recorder.flush() // one late flush, two days
    expect(fake.tally(FAMILY, '2026-12-06')).toMatchObject({ attempted: 1, trivial: 1 })
    expect(fake.tally(FAMILY, '2026-12-07')).toMatchObject({ attempted: 1, trivial: 1 })

    // the database clock is 10 minutes ahead: after one heartbeat the recorder keys by it
    localNow = Date.parse('2026-12-07T23:55:00.000Z')
    const ahead = createFakeDb({ now: () => localNow, dbClockOffsetMs: 10 * 60 * 1000 })
    const skewed = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: ahead.db, now: () => localNow })
    await skewed.flush()
    expect(skewed.dayKeyNow()).toBe('2026-12-08')
  })

  it('before the first heartbeat answers, requests wait for their day; it is then taken with the measured offset', async () => {
    // local clock just before midnight, database clock 600 ms ahead, already on the next day
    let localNow = Date.parse('2026-12-06T23:59:59.900Z')
    const fake = createFakeDb({ now: () => localNow, dbClockOffsetMs: 600, memberships: { u2: [ORG] } })
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, now: () => localNow })
    trivial(recorder, 'u1')
    nonTrivial(recorder, 'u2')
    shadow.observeAttendanceSessionOrgShadowRowV1(recorder, OTHER) // a point with no slot waits too
    expect(recorder.snapshotForTesting()).toMatchObject({ calibrated: false, pending: 3, deltas: [], inFlight: 0 })
    expect(await recorder.flush()).toEqual({ ok: true }) // the first answer: offset +600 ms
    expect(recorder.snapshotForTesting()).toMatchObject({ calibrated: true, pending: 0 })
    // the first beat's coverage ends where the oldest waiting request began: it was not durable yet
    expect([...fake.runs.values()][0].drained_ms).toBe(Date.parse('2026-12-06T23:59:59.900Z') + 600)
    await recorder.whenIdleForTesting()
    localNow += 1000
    expect(await recorder.flush()).toEqual({ ok: true })
    expect(fake.tally(FAMILY, '2026-12-06')).toMatchObject({ attempted: 0 })
    expect(fake.tally(FAMILY, '2026-12-07')).toMatchObject({ attempted: 2, trivial: 1, started: 1, written: 1 })
    expect(fake.rowsFor('2026-12-07', shadow.ROUTE_FAMILY_NO_SLOT).map((row) => row.count)).toEqual([1])
    expect([...fake.samples.values()].map((row) => row.day)).toEqual(['2026-12-07'])
    expect([...fake.runs.values()][0].drained_ms).toBe(localNow + 600)
  })

  it('past the pending capacity, requests are counted without a sample; a bucket across the calibrated midnight marks both days', async () => {
    let localNow = Date.parse('2026-12-06T23:59:59.000Z')
    const fake = createFakeDb({ now: () => localNow, dbClockOffsetMs: 500 })
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, now: () => localNow, pendingCapacity: 1 })
    nonTrivial(recorder, 'u0') // pending
    for (const [at, userId] of [[0, 'u1'], [200, 'u2'], [800, 'u3']] as Array<[number, string]>) {
      localNow = Date.parse('2026-12-06T23:59:59.000Z') + at
      nonTrivial(recorder, userId) // overflow, non-trivial
    }
    trivial(recorder, 'u4') // overflow, trivial
    expect(recorder.snapshotForTesting()).toMatchObject({ pending: 1, overflow: 4 })
    expect(await recorder.flush()).toEqual({ ok: true })
    await recorder.whenIdleForTesting()
    expect(await recorder.flush()).toEqual({ ok: true })
    const early = fake.tally(FAMILY, '2026-12-06')
    const late = fake.tally(FAMILY, '2026-12-07')
    // 23:59:59.000 + 500 ms stays on the 6th; 23:59:59.800 + 500 ms is on the 7th: the overflow bucket
    // straddles the calibrated midnight, so each day carries a dropped count
    expect(early.dropped).toBeGreaterThanOrEqual(1)
    expect(late.dropped).toBeGreaterThanOrEqual(1)
    for (const tally of [early, late]) expect(tally.classifiedEqualsAttempted).toBe(true)
    expect(early.attempted + late.attempted).toBe(5)
    expect(early.dropped + late.dropped).toBe(3)
    expect(early.started + late.started).toBe(1)
  })

  it('H5: overflow keeps one bucket per local UTC day, so drops on three dates before calibration land on their own dates exactly', async () => {
    let localNow = Date.parse('2026-12-04T12:00:00.000Z')
    const fake = createFakeDb({ now: () => localNow, dbClockOffsetMs: 500 })
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, now: () => localNow, pendingCapacity: 0 })
    const plan: Array<[string, number]> = [['2026-12-04T12:00:00.000Z', 2], ['2026-12-05T12:00:00.000Z', 1], ['2026-12-06T12:00:00.000Z', 3]]
    for (const [at, count] of plan) {
      localNow = Date.parse(at)
      for (let i = 0; i < count; i += 1) nonTrivial(recorder, `u${i}`)
    }
    expect(recorder.snapshotForTesting()).toMatchObject({ pending: 0, overflow: 6, overflowBuckets: 3 })
    localNow = Date.parse('2026-12-06T12:00:01.000Z')
    expect(await recorder.flush()).toEqual({ ok: true }) // calibrates, then settles the buckets
    // the drops waited in memory: the first beat's coverage ends at the oldest of them
    expect([...fake.runs.values()][0].drained_ms).toBe(Date.parse('2026-12-04T12:00:00.000Z') + 500)
    expect(await recorder.flush()).toEqual({ ok: true })
    expect([...fake.runs.values()][0].drained_ms).toBe(Date.parse('2026-12-06T12:00:01.000Z') + 500)
    expect(fake.tally(FAMILY, '2026-12-04')).toMatchObject({ attempted: 2, dropped: 2 })
    expect(fake.tally(FAMILY, '2026-12-05')).toMatchObject({ attempted: 1, dropped: 1 })
    expect(fake.tally(FAMILY, '2026-12-06')).toMatchObject({ attempted: 3, dropped: 3 })
  })

  it('stop() makes one final flush after any flush in progress, clears the timer and leaves the active set', async () => {
    vi.useFakeTimers()
    const fake = createFakeDb()
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, flushIntervalMs: 60_000 })
    recorder.start()
    trivial(recorder, 'u1')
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
    trivial(unstarted, 'u1')
    const before = fake.transactions.length
    await unstarted.stop({ flush: true })
    expect(fake.transactions.length).toBe(before)
  })
})

describe('coverage: drained time, start gap and missed beats (H2)', () => {
  const T0 = Date.parse('2026-12-06T10:00:00.000Z')

  it('H2(a,d) retry, then crash: a replay keeps its batch\'s coverage point, so newer increments still in memory stay uncovered', async () => {
    let clock = T0
    let failBeat = false
    const fake = createFakeDb({ now: () => clock, failWhen: (s) => failBeat && s.sql === shadow.HEARTBEAT_SQL })
    const recorder = await calibratedRecorder(fake, { now: () => clock }) // activation and first beat at T0
    clock = T0 + 1_000
    trivial(recorder, 'u1') // A
    clock = T0 + F
    failBeat = true
    expect(await recorder.flush()).toEqual({ ok: false }) // A frozen at T0+60 s, then the beat failed: kept
    failBeat = false
    expect(recorder.snapshotForTesting()).toMatchObject({ inDoubtSeq: 1, beatsMissed: 1 })
    clock = T0 + 2 * F
    trivial(recorder, 'u2') // B, after the kept batch was frozen
    expect(await recorder.flush()).toEqual({ ok: true }) // the kept batch, replayed alone
    const run = [...fake.runs.values()][0]
    expect(run).toMatchObject({ last_flush_ms: T0 + 2 * F, drained_ms: T0 + F, beats_missed: 1, last_applied_seq: 1 })
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 1, trivial: 1 }) // A is durable, B is not
    // the process dies here, so B never lands. No successor: the span from drained_through is uncertain
    const lone = shadow.evaluateAttendanceSessionOrgShadowRunsV1(fake.evalRuns(), T0 + 10 * F)
    expect(lone.runs[0]).toMatchObject({ ended: true, basis: 'uncertain', lossMs: 0, ineligibleDays: ['2026-12-06'] })
    expect(lone.lossByDay).toEqual({})
    expect(lone.ineligibleDays).toEqual(['2026-12-06'])
    // with a successor, the loss runs from drained_through, so it covers B
    const next = { runId: 'next', startedAtMs: T0 + 5 * F, firstFlushAtMs: T0 + 5 * F, lastFlushAtMs: T0 + 9 * F, drainedThroughMs: T0 + 9 * F, beatsMissed: 0, flushIntervalMs: F }
    const followed = shadow.evaluateAttendanceSessionOrgShadowRunsV1([...fake.evalRuns(), next], T0 + 10 * F)
    expect(followed.runs.find((r: any) => r.runId === run.run_id)).toMatchObject({ basis: 'successor_gap', lossMs: 4 * F, chargedByDay: { '2026-12-06': 4 * F } })
  })

  it('H2(c,d) N skipped beats, then a durable beat, then a kill with no successor: the run is uncertain and its days ineligible, no interval charged', async () => {
    let clock = T0
    let headroom: unknown = AMPLE
    const fake = createFakeDb({ now: () => clock, headroom: () => headroom })
    const recorder = await calibratedRecorder(fake, { now: () => clock })
    trivial(recorder, 'u1')
    headroom = NO_HEADROOM
    for (let i = 1; i <= 3; i += 1) {
      clock = T0 + i * F
      expect(await recorder.flush()).toEqual({ ok: false, skipped: 'pool' })
    }
    expect(recorder.snapshotForTesting().beatsMissed).toBe(3)
    headroom = AMPLE
    clock = T0 + 4 * F
    expect(await recorder.flush()).toEqual({ ok: true })
    expect([...fake.runs.values()][0]).toMatchObject({ beats_missed: 3, last_flush_ms: T0 + 4 * F, drained_ms: T0 + 4 * F })
    // killed here, no successor
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1(fake.evalRuns(), T0 + 10 * F)
    expect(result.runs[0]).toMatchObject({ ended: true, basis: 'uncertain', lossMs: 0, ineligibleDays: ['2026-12-06'] })
    expect(result.lossByDay).toEqual({})
  })

  it('H2(c): a timer beat that finds the previous beat still running is a missed beat, written by the next durable beat', async () => {
    let holdBeat = false
    const fake = createFakeDb({ gateWhen: (s) => holdBeat && s.sql === shadow.HEARTBEAT_SQL })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, flushIntervalMs: F })
    recorder.start()
    await vi.advanceTimersByTimeAsync(0) // the first beat lands
    expect(fake.runs.size).toBe(1)
    holdBeat = true
    await vi.advanceTimersByTimeAsync(F) // the second beat starts and waits at its heartbeat
    await until(() => fake.gateCount() === 1, 'the second beat waits')
    expect(recorder.snapshotForTesting().beatsMissed).toBe(0)
    await vi.advanceTimersByTimeAsync(F) // the third finds it still running
    expect(recorder.snapshotForTesting().beatsMissed).toBe(1)
    holdBeat = false
    fake.releaseGate()
    await until(() => inUse().flushes === 0, 'the held beat ends')
    // the held beat sent its parameters before the third beat came; the fourth writes the miss
    expect([...fake.runs.values()][0]).toMatchObject({ flush_count: 2, beats_missed: 0 })
    await vi.advanceTimersByTimeAsync(F)
    expect([...fake.runs.values()][0]).toMatchObject({ flush_count: 3, beats_missed: 1 })
    await recorder.stop({ flush: false })
  })

  it('beats skipped after the last durable beat leave no trace, so a kill then, with no successor, is uncertain: its day ineligible, nothing charged', async () => {
    let clock = T0
    let headroom: unknown = AMPLE
    const fake = createFakeDb({ now: () => clock, headroom: () => headroom })
    const recorder = await calibratedRecorder(fake, { now: () => clock })
    headroom = NO_HEADROOM
    for (let i = 1; i <= 3; i += 1) {
      clock = T0 + i * F
      expect(await recorder.flush()).toEqual({ ok: false, skipped: 'pool' })
    }
    // the recorder knew, the database does not
    expect(recorder.snapshotForTesting().beatsMissed).toBe(3)
    expect([...fake.runs.values()][0].beats_missed).toBe(0)
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1(fake.evalRuns(), T0 + 10 * F)
    expect(result.runs[0]).toMatchObject({ ended: true, basis: 'uncertain', lossMs: 0, chargedMs: 0, ineligibleDays: ['2026-12-06'] })
    expect(result.lossByDay).toEqual({})
    expect(result.ineligibleDays).toEqual(['2026-12-06'])
  })

  it('H2(b,d) first beat skipped, then a later admission: started_at is the activation, and the start gap is charged', async () => {
    let clock = T0
    let headroom: unknown = NO_HEADROOM
    const fake = createFakeDb({ now: () => clock, headroom: () => headroom })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] })
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, now: () => clock, flushIntervalMs: F })
    recorder.start() // the first beat: no headroom, skipped
    await vi.advanceTimersByTimeAsync(0)
    expect(fake.runs.size).toBe(0)
    expect(recorder.snapshotForTesting()).toMatchObject({ beatsMissed: 1, calibrated: false })
    clock = T0 + 5_000
    trivial(recorder, 'u1') // waits for its day
    headroom = AMPLE
    clock = T0 + F
    await vi.advanceTimersByTimeAsync(F) // the second beat is admitted
    const run = [...fake.runs.values()][0]
    expect(run).toMatchObject({ started_ms: T0, first_flush_ms: T0 + F, last_flush_ms: T0 + F, drained_ms: T0 + 5_000, beats_missed: 1 })
    const alive = shadow.evaluateAttendanceSessionOrgShadowRunsV1(fake.evalRuns(), T0 + F + 1)
    expect(alive.runs[0]).toMatchObject({ ended: false, startLossMs: F, chargedMs: F, chargedByDay: { '2026-12-06': F } })
    expect(alive.lossByDay).toEqual({ '2026-12-06': F })
    clock = T0 + 2 * F
    await vi.advanceTimersByTimeAsync(F)
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 1, trivial: 1 })
    expect([...fake.runs.values()][0]).toMatchObject({ started_ms: T0, first_flush_ms: T0 + F, drained_ms: T0 + 2 * F })
    await recorder.stop({ flush: false })
  })
})

describe('first-beat timing: the start gap includes the wait for a connection (round-3 ruling I3)', () => {
  // In the fake, the heartbeat writes started_at as the transaction's now() minus its $2, as the SQL
  // does; whether PostgreSQL evaluates that SQL that way is in the real-DB suite.
  const at = (iso: string) => Date.parse(iso)

  it('I3: activation at 23:59:59Z, then a two-second checkout before the first beat: a 2 s start gap, one on each side of midnight', async () => {
    const activation = at('2026-12-06T23:59:59.000Z')
    let clock = activation
    const fake = createFakeDb({ now: () => clock, checkout: () => { clock += 2_000 } })
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, now: () => clock })
    expect(await recorder.flush()).toEqual({ ok: true })
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1(fake.evalRuns(), activation + 2_001)
    expect(result.runs[0]).toMatchObject({ startLossMs: 2_000, chargedByDay: { '2026-12-06': 1_000, '2026-12-07': 1_000 } })
    expect([...fake.runs.values()][0]).toMatchObject({ started_ms: activation, first_flush_ms: activation + 2_000 })
    await recorder.stop({ flush: false })
  })

  it('I3: the gap counts the wait up to the first statement\'s answer and nothing after it, so started_at is never later than the activation', async () => {
    const activation = at('2026-12-06T10:00:00.000Z')
    const cases = [
      { label: 'checkout only', firstMs: 0, laterMs: 0, gap: 2_000 },
      { label: 'a slow statement after the first', firstMs: 0, laterMs: 700, gap: 2_000 },
      // the slack: a slow first statement is counted, on the side of a larger charge
      { label: 'a slow first statement', firstMs: 300, laterMs: 0, gap: 2_300 },
    ]
    for (const c of cases) {
      let clock = activation
      const fake = createFakeDb({
        now: () => clock,
        checkout: () => { clock += 2_000 },
        onStatement: (s) => {
          if (s.sql === shadow.SET_STATEMENT_TIMEOUT_SQL) clock += c.firstMs
          if (s.sql === shadow.SET_LOCK_TIMEOUT_SQL) clock += c.laterMs
        },
      })
      const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, now: () => clock })
      expect(await recorder.flush()).toEqual({ ok: true })
      const [row] = [...fake.runs.values()]
      expect({ label: c.label, gap: row.first_flush_ms - row.started_ms }).toEqual({ label: c.label, gap: c.gap })
      expect(row.started_ms).toBeLessThanOrEqual(activation)
      await recorder.stop({ flush: false })
    }
  })
})

describe('pool safety: shadow work never waits for a connection behind business work', () => {
  it('headroom: no waiter, and POOL_RESERVE_CONNECTIONS spare after taking one; anything missing or unreadable is no', () => {
    const has = shadow.hasAttendanceSessionOrgShadowPoolHeadroomV1
    expect(shadow.POOL_RESERVE_CONNECTIONS).toBe(2)
    expect(has({ total: 1, idle: 1, waiting: 0, max: 20 })).toBe(true)
    expect(has({ total: 20, idle: 3, waiting: 0, max: 20 })).toBe(true)
    expect(has({ total: 20, idle: 2, waiting: 0, max: 20 })).toBe(false)
    expect(has({ total: 18, idle: 0, waiting: 0, max: 20 })).toBe(false)
    expect(has({ total: 17, idle: 0, waiting: 0, max: 20 })).toBe(true)
    expect(has({ total: 5, idle: 4, waiting: 1, max: 20 })).toBe(false)
    expect(has({ total: 1, idle: 1, waiting: 0, max: null })).toBe(false)
    expect(has(null)).toBe(false)
    expect(has(undefined)).toBe(false)
    expect(has({ total: '1', idle: 1, waiting: 0, max: 20 })).toBe(false)
    // H7(a): a missing or null counter is never read as 0
    expect(has({ total: 1, idle: 1, max: 20 })).toBe(false)
    expect(has({ total: 1, idle: 1, waiting: null, max: 20 })).toBe(false)
    expect(has({ idle: 5, waiting: 0, max: 20 })).toBe(false)
    expect(has({ total: null, idle: 5, waiting: 0, max: 20 })).toBe(false)
    expect(has({ total: 1, waiting: 0, max: 20 })).toBe(false)
    expect(has({ total: 1, idle: Number.NaN, waiting: 0, max: 20 })).toBe(false)
  })

  it('without headroom a sample is dropped (not remembered) and a beat is skipped with its increments kept; no transaction opens', async () => {
    let headroom: unknown = AMPLE
    const fake = createFakeDb({ headroom: () => headroom, memberships: { u1: [ORG] } })
    const recorder = await calibratedRecorder(fake)
    const opened = fake.db.transaction.mock.calls.length
    headroom = NO_HEADROOM
    nonTrivial(recorder, 'u1')
    expect(await recorder.flush()).toEqual({ ok: false, skipped: 'pool' })
    expect(fake.db.transaction.mock.calls.length).toBe(opened)
    expect(recorder.snapshotForTesting().deltas.map((d: any) => d.outcome).sort()).toEqual(['attempted', 'dropped'])
    expect(recorder.snapshotForTesting()).toMatchObject({ inDoubtSeq: null, beatsMissed: 1 })
    headroom = AMPLE
    nonTrivial(recorder, 'u1') // not remembered: started now
    await recorder.whenIdleForTesting()
    expect(await recorder.flush()).toEqual({ ok: true })
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 2, dropped: 1, started: 1, written: 1 })
    expect([...fake.runs.values()][0]).toMatchObject({ last_applied_seq: 1, beats_missed: 1 })
  })

  it('without the core accessor nothing is opened at all (fail closed)', async () => {
    const fake = createFakeDb()
    const db = { transaction: fake.db.transaction }
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db })
    expect(await recorder.flush()).toEqual({ ok: false, skipped: 'pool' })
    expect(fake.db.transaction).not.toHaveBeenCalled()
  })

  it('H7(b): at most two shadow connections at once in the process, samples and beats combined, whatever the headroom; the beat keeps its own', async () => {
    let gateOnce = false
    const fake = createFakeDb({
      holdSamples: true,
      memberships: { u1: [ORG], u2: [ORG] },
      gateWhen: (s) => {
        if (gateOnce && s.sql === shadow.HEARTBEAT_SQL) {
          gateOnce = false
          return true
        }
        return false
      },
    })
    const first = await calibratedRecorder(fake)
    const second = await calibratedRecorder(fake) // e.g. a reactivation overlapping the old recorder
    nonTrivial(first, 'u1')
    await until(() => fake.heldCount() === 1, 'sample held')
    expect(inUse()).toEqual({ samples: 1, flushes: 0 })
    nonTrivial(second, 'u2') // second has no sample of its own, but the process has one: dropped
    expect(second.snapshotForTesting().deltas.map((d: any) => d.outcome).sort()).toEqual(['attempted', 'dropped'])
    // a sample in flight does not stop the beat: the beat has its own connection
    gateOnce = true
    const beat = first.flush()
    await until(() => fake.gateCount() === 1, 'beat gated')
    expect(inUse()).toEqual({ samples: 1, flushes: 1 })
    // a second beat would be a third connection: skipped, counted as missed
    expect(await second.flush()).toEqual({ ok: false, skipped: 'cap' })
    expect(second.snapshotForTesting().beatsMissed).toBe(1)
    fake.releaseGate()
    expect(await beat).toEqual({ ok: true })
    fake.releaseSamples()
    await first.whenIdleForTesting()
    expect(inUse()).toEqual({ samples: 0, flushes: 0 })
    expect(await second.flush()).toEqual({ ok: true })
    expect(fake.open.max).toBe(2)
  })

  // A pool of `max`: connect() hands out a connection while fewer than `max` are out, otherwise queues.
  // Shadow statements on a locked table wait until the transaction's lock_timeout, if it set one.
  function lockedTablePool(max: number) {
    let busy = 0
    const queue: Array<{ tag: string; resolve: () => void }> = []
    const events: string[] = []
    const connect = (tag: string) => {
      if (busy < max) {
        busy += 1
        events.push(`got:${tag}`)
        return Promise.resolve()
      }
      events.push(`queued:${tag}`)
      return new Promise<void>((resolve) => queue.push({ tag, resolve: () => { events.push(`got:${tag}`); resolve() } }))
    }
    const release = () => {
      const next = queue.shift()
      if (next) next.resolve()
      else busy -= 1
    }
    const db = {
      poolHeadroom: () => ({ total: busy, idle: 0, waiting: queue.length, max }),
      async transaction(callback: (trx: { query: (sql: string) => Promise<unknown[]> }) => Promise<unknown>) {
        await connect('shadow')
        let lockTimeoutMs: number | null = null
        try {
          return await callback({
            async query(sql: string) {
              const timeout = /^SET LOCAL lock_timeout = '(\d+)ms'$/.exec(sql)
              if (timeout) lockTimeoutMs = Number(timeout[1])
              if (sql === shadow.INSERT_SAMPLE_SQL || sql === shadow.UPSERT_COUNTERS_SQL || sql === shadow.HEARTBEAT_SQL) {
                // the shadow tables are locked by someone else
                await new Promise((_resolve, reject) => {
                  if (lockTimeoutMs !== null) setTimeout(() => reject(Object.assign(new Error('lock timeout'), { code: '55P03' })), lockTimeoutMs)
                })
              }
              return []
            },
          })
        } finally {
          release()
        }
      },
    }
    return { db, connect, release, events, busy: () => busy, waiting: () => queue.length }
  }

  it('with a shadow table locked, business checkouts are not delayed: shadow takes at most what leaves the reserve free', async () => {
    // a pool of three with one business transaction running leaves no headroom: nothing is opened
    const small = lockedTablePool(3)
    const blocked = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: small.db, sampleWatchMs: 60_000 })
    blocked.calibrated = true // calibration is not under test here; the offset stays zero
    await small.connect('business-0')
    nonTrivial(blocked, 'u1')
    await flushMicrotasks()
    expect(small.events).not.toContain('got:shadow')

    const pool = lockedTablePool(4)
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: pool.db, sampleWatchMs: 60_000 })
    recorder.calibrated = true
    vi.useFakeTimers()
    await pool.connect('business-0') // one business transaction already running
    for (const userId of ['u1', 'u2', 'u3', 'u4', 'u5']) nonTrivial(recorder, userId)
    await flushMicrotasks()
    expect(pool.events.filter((event) => event === 'got:shadow')).toHaveLength(1) // 4 - 1 business - 1 shadow = 2 = reserve
    expect(recorder.snapshotForTesting().deltas.filter((d: any) => d.outcome === 'dropped').map((d: any) => d.count)).toEqual([4])
    // the reserve is there for business work, at once, while the shadow transaction waits on its lock
    let got = 0
    void pool.connect('business-1').then(() => { got += 1 })
    void pool.connect('business-2').then(() => { got += 1 })
    await flushMicrotasks()
    expect(got).toBe(2)
    expect(pool.events.filter((event) => event.startsWith('queued:'))).toEqual([])
    // and the waiting shadow transaction gives its connection back after its lock timeout
    await vi.advanceTimersByTimeAsync(shadow.LOCK_TIMEOUT_MS)
    await flushMicrotasks()
    expect(pool.busy()).toBe(3)
    expect(recorder.snapshotForTesting().inFlight).toBe(0)
    expect(recorder.snapshotForTesting().deltas.find((d: any) => d.outcome === 'failed')?.count).toBe(1)
  })

  it('the pool check and the transaction call happen in one synchronous step: work queued just before cannot slip in between', async () => {
    const pool = lockedTablePool(4)
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: pool.db, sampleWatchMs: 60_000 })
    recorder.calibrated = true
    vi.useFakeTimers()
    await pool.connect('business-0')
    // business work already scheduled for the next microtask takes three connections
    queueMicrotask(() => {
      void pool.connect('business-1')
      void pool.connect('business-2')
      void pool.connect('business-3')
    })
    nonTrivial(recorder, 'u1')
    await flushMicrotasks()
    // the shadow transaction got its connection in the same step as its check, never queued
    expect(pool.events.slice(0, 2)).toEqual(['got:business-0', 'got:shadow'])
    expect(pool.events).not.toContain('queued:shadow')
    await vi.advanceTimersByTimeAsync(shadow.LOCK_TIMEOUT_MS)
  })

  it('H7(c): the documented hold bound counts statements, not the transaction', () => {
    expect(shadow.STATEMENT_TIMEOUT_MS).toBe(4000)
    expect(shadow.LOCK_TIMEOUT_MS).toBe(1000)
    const source = require('node:fs').readFileSync(require.resolve('../../../../plugins/plugin-attendance/lib/attendance-session-org-shadow.cjs'), 'utf8') as string
    expect(source).toContain('4 x STATEMENT_TIMEOUT_MS =\n// 16 s of bounded statement time')
    expect(source).not.toContain('for at most LOCK_TIMEOUT_MS')
  })
})

describe('mode off: every entry point is inert without a recorder', () => {
  it('slot runner and request scope are exactly fn(); observers do nothing; boundary, adapters and config are returned as is', () => {
    // a plain function, not vi.fn: a spy re-wraps a returned promise, and identity is the point here
    const sentinel = Promise.resolve('execute-result')
    let calls = 0
    const fn = () => {
      calls += 1
      return sentinel
    }
    expect(shadow.runAttendanceSessionOrgShadowSlotV1(null, { routeFamily: DECISION }, fn)).toBe(sentinel)
    expect(shadow.runAttendanceSessionOrgShadowRequestScopeV1(null, fn)).toBe(sentinel)
    expect(calls).toBe(2)
    expect(shadow.armAttendanceSessionOrgShadowRequestV1(null, { routeFamily: DECISION })).toBeUndefined()
    expect(shadow.observeAttendanceSessionOrgShadowRouteV1(null, { routeFamily: FAMILY })).toBeUndefined()
    expect(shadow.observeAttendanceSessionOrgShadowRowV1(null, ORG)).toBeUndefined()
    expect(shadow.observeAttendanceSessionOrgShadowDerivationV1(null, { orgId: ORG })).toBeUndefined()
    const boundary = { execute: vi.fn(), executeInExternalTransaction: vi.fn() }
    expect(shadow.wrapAttendanceRequestBoundaryForSessionOrgShadowV1(boundary, null)).toBe(boundary)
    expect(shadow.wrapAttendanceRequestBoundaryForSessionOrgShadowV1(null, {})).toBeNull()
    const adapters = { request_decision: { prepareIdentity: vi.fn(), prepare: vi.fn() } }
    expect(shadow.wrapAttendanceRequestAdaptersForSessionOrgShadowV1(adapters, null)).toBe(adapters)
    // the core's boundary config: exactly { adapters }, the adapters object itself, no attempt hook
    const config = shadow.attendanceRequestBoundaryConfigForSessionOrgShadowV1(adapters, null)
    expect(Object.keys(config)).toEqual(['adapters'])
    expect(config.adapters).toBe(adapters)
    expect(shadow.getActiveSessionOrgShadowRecordersForTestingV1()).toEqual([])
  })
})

describe('round-3 ruling I5: the shadow connection permits are process-wide, shared by every loaded copy of the module', () => {
  const PERMITS = Symbol.for('metasheet.attendance.sessionOrgShadow.permits')
  const SHADOW_PATH = require.resolve('../../../../plugins/plugin-attendance/lib/attendance-session-org-shadow.cjs')
  /** A second copy of the module, loaded with the require cache cleared, as a plugin reload loads it. */
  const loadFreshCopy = () => {
    const cached = require.cache[SHADOW_PATH]
    delete require.cache[SHADOW_PATH]
    try {
      return require(SHADOW_PATH)
    } finally {
      if (cached) require.cache[SHADOW_PATH] = cached
    }
  }

  it('I5: with the old copy holding a sample and a beat, a reloaded copy\'s first beat and its sample find no permit: at most two shadow connections across both copies', async () => {
    const reloaded = loadFreshCopy()
    expect(reloaded).not.toBe(shadow)
    expect(reloaded.createAttendanceSessionOrgShadowRecorderV1).not.toBe(shadow.createAttendanceSessionOrgShadowRecorderV1)
    let gateBeat = false
    const fake = createFakeDb({
      holdSamples: true,
      memberships: { u1: [ORG], u2: [ORG] },
      gateWhen: (s) => {
        if (gateBeat && s.sql === shadow.HEARTBEAT_SQL) {
          gateBeat = false
          return true
        }
        return false
      },
    })
    const old = await calibratedRecorder(fake)
    nonTrivial(old, 'u1')
    await until(() => fake.heldCount() === 1, 'the old copy\'s sample is held')
    gateBeat = true
    const oldBeat = old.flush() // e.g. its final flush, which the loader does not await
    await until(() => fake.gateCount() === 1, 'the old copy\'s beat is held')
    expect(fake.open.now).toBe(2)
    // the module is evicted and loaded again; the new copy's recorder sends its first beat
    const fresh = reloaded.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db })
    try {
      const firstBeat = await fresh.flush()
      expect(fake.open.max).toBe(2)
      expect(firstBeat).toEqual({ ok: false, skipped: 'cap' }) // no marker until its next beat
      expect(fresh.snapshotForTesting().beatsMissed).toBe(1)
      fresh.calibrated = true // calibration is not under test here; the offset stays zero
      nonTrivial(fresh, 'u2')
      expect(fake.open.max).toBe(2)
      expect(fresh.snapshotForTesting().deltas.map((d: any) => d.outcome).sort()).toEqual(['attempted', 'dropped'])
      expect(reloaded.getSessionOrgShadowConnectionsInUseForTestingV1()).toEqual({ samples: 1, flushes: 1 })
      // the old copy lets go, connection by connection; the new copy's next beat is admitted
      fake.releaseGate()
      expect(await oldBeat).toEqual({ ok: true })
      fake.releaseSamples()
      await old.whenIdleForTesting()
      expect(reloaded.getSessionOrgShadowConnectionsInUseForTestingV1()).toEqual({ samples: 0, flushes: 0 })
      expect(await fresh.flush()).toEqual({ ok: true })
      expect(fake.open.max).toBe(2)
    } finally {
      await fresh.stop({ flush: false })
    }
    expect(inUse()).toEqual({ samples: 0, flushes: 0 })
  })

  it('I5: a permit goes back only when its transaction has given its connection back: a beat and a sample held at COMMIT keep theirs', async () => {
    let holdCommit = false
    const fake = createFakeDb({ memberships: { u1: [ORG] }, gateCommitWhen: () => holdCommit })
    const recorder = await calibratedRecorder(fake)
    const other = await calibratedRecorder(fake)
    holdCommit = true
    const beat = recorder.flush()
    await until(() => fake.gateCount() === 1, 'the beat waits at its COMMIT')
    expect(inUse()).toEqual({ samples: 0, flushes: 1 })
    expect(await other.flush()).toEqual({ ok: false, skipped: 'cap' })
    nonTrivial(recorder, 'u1') // its sample runs every statement and waits at its COMMIT too
    await until(() => fake.gateCount() === 2, 'the sample waits at its COMMIT')
    expect(inUse()).toEqual({ samples: 1, flushes: 1 })
    holdCommit = false
    fake.releaseGate()
    expect(await beat).toEqual({ ok: true })
    await recorder.whenIdleForTesting()
    expect(inUse()).toEqual({ samples: 0, flushes: 0 })
    expect(fake.open.max).toBe(2)
  })

  it('I5: mode off leaves the process untouched: loading the module and calling its entry points without a recorder sets no permits key', () => {
    expect(inUse()).toEqual({ samples: 0, flushes: 0 })
    const saved = (globalThis as any)[PERMITS]
    delete (globalThis as any)[PERMITS]
    try {
      const fresh = loadFreshCopy()
      const fn = () => 'result'
      expect(fresh.runAttendanceSessionOrgShadowSlotV1(null, { routeFamily: DECISION }, fn)).toBe('result')
      expect(fresh.runAttendanceSessionOrgShadowRequestScopeV1(null, fn)).toBe('result')
      fresh.armAttendanceSessionOrgShadowRequestV1(null, { routeFamily: DECISION })
      fresh.observeAttendanceSessionOrgShadowRouteV1(null, { routeFamily: FAMILY })
      fresh.observeAttendanceSessionOrgShadowRowV1(null, ORG)
      fresh.observeAttendanceSessionOrgShadowDerivationV1(null, { orgId: ORG })
      expect(Object.getOwnPropertySymbols(globalThis)).not.toContain(PERMITS)
      // reading the tally does not make one either
      expect(fresh.getSessionOrgShadowConnectionsInUseForTestingV1()).toEqual({ samples: 0, flushes: 0 })
      expect(Object.getOwnPropertySymbols(globalThis)).not.toContain(PERMITS)
    } finally {
      if (saved === undefined) delete (globalThis as any)[PERMITS]
      else (globalThis as any)[PERMITS] = saved
    }
  })

  it('I5: a permits value of any other shape counts as full: no beat and no sample opens a transaction', async () => {
    const saved = (globalThis as any)[PERMITS]
    for (const odd of [{ samples: 'none', flushes: 0 }, { samples: 0 }, null, 7, { samples: -1, flushes: 0 }]) {
      (globalThis as any)[PERMITS] = odd
      try {
        const fake = createFakeDb({ memberships: { u1: [ORG] } })
        const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db })
        expect(await recorder.flush()).toEqual({ ok: false, skipped: 'cap' })
        recorder.calibrated = true
        nonTrivial(recorder, 'u1')
        expect(recorder.snapshotForTesting().deltas.map((d: any) => d.outcome).sort()).toEqual(['attempted', 'dropped'])
        expect(fake.transactions).toHaveLength(0)
        await recorder.stop({ flush: false })
      } finally {
        if (saved === undefined) delete (globalThis as any)[PERMITS]
        else (globalThis as any)[PERMITS] = saved
      }
    }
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

  it('a decision whose row org differs from the session org is counted once on commit and once on rollback, proposed not_found', async () => {
    const fake = createFakeDb({ memberships: { 'approver-1': [ORG] } })
    currentRecorder = await calibratedRecorder(fake)
    const wrapped = shadow.wrapAttendanceRequestBoundaryForSessionOrgShadowV1(fakeBoundary([OTHER]).boundary, currentRecorder)
    await decide(currentRecorder, wrapped, ORG)
    await currentRecorder.whenIdleForTesting()
    const refusing = shadow.wrapAttendanceRequestBoundaryForSessionOrgShadowV1(fakeBoundary([OTHER], { failLast: true }).boundary, currentRecorder)
    await expect(decide(currentRecorder, refusing, ORG)).rejects.toMatchObject({ status: 403 })
    await currentRecorder.whenIdleForTesting()
    await currentRecorder.flush()
    const rows = fake.rowsFor(null, DECISION).filter((row) => row.outcome === 'started')
    expect(rows.map((row: any) => row.categories).sort((a: any, b: any) => a.txn.localeCompare(b.txn))).toEqual([
      { claim: 'present', selector: 'absent', legacy: 'na', proposed: 'not_found', row: 'different', derivation: 'na', txn: 'commit' },
      { claim: 'present', selector: 'absent', legacy: 'na', proposed: 'not_found', row: 'different', derivation: 'na', txn: 'rollback' },
    ])
    // two fingerprints (txn differs): two rows, though the membership word is the same
    expect(fake.tally(DECISION)).toMatchObject({ attempted: 2, started: 2, written: 2, duplicate: 0 })
    const sample = [...fake.samples.values()][0]
    expect(sample).toMatchObject({ target_source: 'claim', row_org_membership: 'non_member', membership_bucket: '1' })
    expect(JSON.stringify([...fake.samples.values()])).not.toContain(OTHER)
    expect(JSON.stringify([...fake.samples.values()])).not.toContain(ORG)
  })

  it('samples each operator and W4 posture separately for the same actor and foreign row', async () => {
    const fake = createFakeDb()
    const recorder = await calibratedRecorder(fake)
    const { adapters } = shadow.attendanceRequestBoundaryConfigForSessionOrgShadowV1({
      request_decision: { prepareIdentity: vi.fn() },
    }, recorder)
    const observed = [
      [false, 'platform_admin', 'shadow', 'canonical'],
      [false, 'operator', 'shadow', 'canonical'],
      [false, 'operator', 'legacy_projection_only', 'legacy'],
      [true, 'operator', 'legacy_projection_only', 'legacy'],
    ] as const
    for (const [applicant, actorPosture, writePosture] of observed) {
      await decide(recorder, { execute() {
        adapters.request_decision.observeFreshWritePosture(writePosture)
        shadow.observeAttendanceSessionOrgShadowRowV1(recorder, OTHER, applicant ? 'actor' : 'subject', 'actor')
        shadow.observeAttendanceSessionOrgShadowActorV1(recorder, actorPosture)
      } }, ORG)
      await recorder.whenIdleForTesting()
    }
    await recorder.flush()
    expect(fake.tally(DECISION)).toMatchObject({ attempted: 4, written: 4, deduped: 0 })
    const samples = [...fake.samples.values()]
    expect(samples).toHaveLength(observed.length)
    for (const [index, [applicant, actorPosture, , w4Posture]] of observed.entries()) {
      expect(samples[index].categories).toMatchObject({
        row: 'different', applicant: applicant ? 'self' : 'other', actor_posture: actorPosture, w4_posture: w4Posture,
      })
    }
  })

  it('a fresh row observation on retry cannot reuse the previous actor or W4 posture', async () => {
    const fake = createFakeDb()
    const recorder = await calibratedRecorder(fake)
    const config = shadow.attendanceRequestBoundaryConfigForSessionOrgShadowV1({
      request_decision: { prepareIdentity: vi.fn() },
    }, recorder)
    await expect(decide(recorder, { execute() {
      config.onTransactionAttemptStart()
      config.adapters.request_decision.observeFreshWritePosture('shadow')
      shadow.observeAttendanceSessionOrgShadowRowV1(recorder, OTHER, 'actor', 'actor')
      shadow.observeAttendanceSessionOrgShadowActorV1(recorder, 'platform_admin')
      config.onTransactionAttemptStart()
      // A row fetch on the last attempt supplies its applicant, but neither posture.
      shadow.observeAttendanceSessionOrgShadowRowV1(recorder, OTHER, 'subject', 'actor')
      throw new Error('row access refused')
    } }, ORG)).rejects.toThrow('row access refused')
    await recorder.whenIdleForTesting()
    await recorder.flush()
    expect(fake.tally(DECISION)).toMatchObject({ attempted: 1, written: 1 })
    expect([...fake.samples.values()][0].categories).toMatchObject({
      applicant: 'other', actor_posture: 'unreached', w4_posture: 'unreached', txn: 'rollback',
    })
  })

  it('a forced retry is counted once, with the value of the last pass (the slot holds values, not counts)', async () => {
    const fake = createFakeDb()
    currentRecorder = await calibratedRecorder(fake)
    const { boundary, runs } = fakeBoundary([OTHER, ORG]) // first pass sees OTHER, the retry sees ORG
    const wrapped = shadow.wrapAttendanceRequestBoundaryForSessionOrgShadowV1(boundary, currentRecorder)
    await decide(currentRecorder, wrapped, ORG)
    expect(runs.bodies).toBe(2) // the body really ran twice
    await currentRecorder.flush()
    expect(fake.tally(DECISION)).toMatchObject({ attempted: 1, trivial: 1, started: 0 })
    expect(fake.rowsFor(null, DECISION).find((row) => row.outcome === 'trivial')!.categories).toMatchObject({ row: 'equal', txn: 'commit' })
  })

  it('each attempt starts from an empty slot: a final attempt that replays before the adapter is unreached, not the earlier value', async () => {
    const fake = createFakeDb()
    currentRecorder = await calibratedRecorder(fake)
    const prepareIdentity = vi.fn(async () => 'identity')
    const adapters = shadow.wrapAttendanceRequestAdaptersForSessionOrgShadowV1({
      request_decision: { prepareIdentity, prepare: async () => 'prepared', extra: 'kept' },
    }, currentRecorder)
    expect(adapters.request_decision.extra).toBe('kept')
    // the core's protocol: attempt 1 runs prepareIdentity, then prepare (the row fetch sees an equal
    // row), then loses on serialization; attempt 2 runs prepareIdentity and returns a replay at the
    // preflight, before prepare
    const boundary = {
      async execute() {
        await adapters.request_decision.prepareIdentity('trx-1', { attempt: 1 }, {})
        adapters.request_decision.observeFreshWritePosture('shadow')
        shadow.observeAttendanceSessionOrgShadowRowV1(currentRecorder, ORG, 'subject', 'actor')
        shadow.observeAttendanceSessionOrgShadowActorV1(currentRecorder, 'platform_admin')
        await adapters.request_decision.prepareIdentity('trx-2', { attempt: 2 }, {})
        return { kind: 'replay', response: { ok: true } }
      },
    }
    await decide(currentRecorder, boundary, ORG)
    expect(prepareIdentity).toHaveBeenCalledTimes(2)
    expect(prepareIdentity.mock.calls[1]).toEqual(['trx-2', { attempt: 2 }, {}])
    await currentRecorder.whenIdleForTesting()
    await currentRecorder.flush()
    expect(fake.tally(DECISION)).toMatchObject({ attempted: 1, trivial: 0, started: 1 })
    const categories = fake.rowsFor(null, DECISION).find((row) => row.outcome === 'started')!.categories
    expect(categories).toMatchObject({ row: 'unreached', txn: 'commit' })
    expect(categories).not.toHaveProperty('applicant')
    expect(categories).not.toHaveProperty('actor_posture')
    expect(categories).not.toHaveProperty('w4_posture')
  })

  it('H4: the boundary config\'s attempt hook clears the slot before an attempt that fails before its body, so the result is never an earlier attempt\'s', async () => {
    const fake = createFakeDb()
    currentRecorder = await calibratedRecorder(fake)
    const config = shadow.attendanceRequestBoundaryConfigForSessionOrgShadowV1({
      request_decision: { prepareIdentity: async () => 'identity', prepare: async () => 'prepared', execute: async () => 'executed' },
    }, currentRecorder)
    expect(Object.keys(config).sort()).toEqual(['adapters', 'onTransactionAttemptStart'])
    expect(config.adapters.request_decision.prepareIdentity.name).toBe('prepareIdentityAfterSessionOrgShadowAttemptReset')
    // the core runner's order: the hook at the start of every attempt. Attempt 1 reaches the body
    // (prepareIdentity, then the row fetch sees an equal row) and loses at COMMIT; attempt 2 fails at
    // BEGIN, before its body: prepareIdentity never runs again
    const boundary = {
      async execute() {
        config.onTransactionAttemptStart()
        await config.adapters.request_decision.prepareIdentity()
        shadow.observeAttendanceSessionOrgShadowRowV1(currentRecorder, ORG)
        config.onTransactionAttemptStart()
        throw Object.assign(new Error('terminating connection'), { code: '57P01' })
      },
    }
    await expect(decide(currentRecorder, boundary, ORG)).rejects.toMatchObject({ code: '57P01' })
    await currentRecorder.whenIdleForTesting()
    await currentRecorder.flush()
    expect(fake.tally(DECISION)).toMatchObject({ attempted: 1, trivial: 0, started: 1 })
    expect(fake.rowsFor(null, DECISION).find((row) => row.outcome === 'started')!.categories).toMatchObject({ row: 'unreached', txn: 'rollback' })
  })

  it('the slot is cleared before the inner prepareIdentity runs, so a derivation it observes is kept', async () => {
    const fake = createFakeDb()
    currentRecorder = await calibratedRecorder(fake)
    const adapters = shadow.wrapAttendanceRequestAdaptersForSessionOrgShadowV1({
      request_create: {
        async prepareIdentity() {
          // the generic create pre-check derives inside prepareIdentity
          shadow.observeAttendanceSessionOrgShadowDerivationV1(currentRecorder, { orgId: ORG, subjectUserId: 'creator-1' })
          return 'identity'
        },
      },
    }, currentRecorder)
    await shadow.runAttendanceSessionOrgShadowSlotV1(
      currentRecorder,
      { routeFamily: 'POST /api/attendance/requests', req: request({ claim: ORG }), userId: 'creator-1', expects: shadow.EXPECTS_DERIVATION },
      () => adapters.request_create.prepareIdentity(),
    )
    await currentRecorder.flush()
    expect(fake.tally('POST /api/attendance/requests')).toMatchObject({ attempted: 1, trivial: 1 })
  })

  it('a request that ends before the observation point is recorded as unreached, never as equal', async () => {
    const fake = createFakeDb()
    currentRecorder = await calibratedRecorder(fake)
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
    currentRecorder = await calibratedRecorder(fake)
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
    currentRecorder = await calibratedRecorder(fake)
    await shadow.runAttendanceSessionOrgShadowSlotV1(
      currentRecorder,
      { routeFamily: CREATE, req: request({ claim: ORG }), userId: 'creator-1', expects: shadow.EXPECTS_DERIVATION },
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
    expect(sample.categories).toMatchObject({ derivation: 'rejected_selector_not_permitted', proposed: 'subject_check', txn: 'commit' })
    expect(sample.subject_membership).toBe('non_member')
  })
})

describe('pre-execute exits: recorded once at the handler boundary', () => {
  const armed = (recorder: any, claim = ORG) => shadow.armAttendanceSessionOrgShadowRequestV1(recorder, {
    routeFamily: DECISION, req: request({ claim }), userId: 'approver-1', expects: shadow.EXPECTS_ROW,
  })

  it('armed and never entering execute: one request, txn=refused_pre_txn, row unreached', async () => {
    const fake = createFakeDb()
    const recorder = await calibratedRecorder(fake)
    const value = await shadow.runAttendanceSessionOrgShadowRequestScopeV1(recorder, async () => {
      armed(recorder)
      return 'scope refused'
    })
    expect(value).toBe('scope refused')
    await recorder.whenIdleForTesting()
    await recorder.flush()
    expect(fake.tally(DECISION)).toMatchObject({ attempted: 1, started: 1, written: 1 })
    expect(fake.rowsFor(null, DECISION).find((row) => row.outcome === 'started')!.categories)
      .toMatchObject({ claim: 'present', row: 'unreached', txn: 'refused_pre_txn', proposed: 'pass' })
  })

  it('a throw after arming is recorded once and passes through unchanged', async () => {
    const fake = createFakeDb()
    const recorder = await calibratedRecorder(fake)
    const failure = new Error('boundary probe failed')
    await expect(shadow.runAttendanceSessionOrgShadowRequestScopeV1(recorder, async () => {
      armed(recorder)
      throw failure
    })).rejects.toBe(failure)
    await recorder.whenIdleForTesting()
    await recorder.flush()
    expect(fake.tally(DECISION)).toMatchObject({ attempted: 1 })
  })

  it('armed and then reaching execute: recorded once, by the slot, never also by the scope', async () => {
    const fake = createFakeDb()
    const recorder = await calibratedRecorder(fake)
    await shadow.runAttendanceSessionOrgShadowRequestScopeV1(recorder, async () => {
      armed(recorder)
      return shadow.runAttendanceSessionOrgShadowSlotV1(
        recorder,
        { routeFamily: DECISION, req: request({ claim: ORG }), userId: 'approver-1', expects: shadow.EXPECTS_ROW },
        async () => { shadow.observeAttendanceSessionOrgShadowRowV1(recorder, ORG) },
      )
    })
    await recorder.flush()
    expect(fake.tally(DECISION)).toMatchObject({ attempted: 1, trivial: 1, started: 0 })
  })

  it('an exit before the org decision point (never armed) is not recorded; arming outside a scope does nothing', async () => {
    const fake = createFakeDb()
    const recorder = await calibratedRecorder(fake)
    await shadow.runAttendanceSessionOrgShadowRequestScopeV1(recorder, async () => 'invalid payload')
    armed(recorder) // no scope: nothing to arm
    await recorder.flush()
    expect(fake.tally(DECISION)).toMatchObject({ attempted: 0 })
    expect(recorder.snapshotForTesting().deltas).toEqual([])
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
  const T0 = Date.parse('2026-12-06T10:00:00.000Z')
  // a run whose first beat landed at its start and whose every increment was drained at its last beat
  const run = (runId: string, startedAtMs: number, lastFlushAtMs: number, extra: Record<string, number> = {}) => ({
    runId, startedAtMs, firstFlushAtMs: startedAtMs, lastFlushAtMs, drainedThroughMs: lastFlushAtMs, beatsMissed: 0, flushIntervalMs: F, ...extra,
  })

  it('a run beating within three intervals is alive; one silent for longer has ended', () => {
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([run('a', T0, T0 + 10 * F)], T0 + 13 * F)
    expect(result.runs[0]).toMatchObject({ ended: false, lossMs: 0, ineligibleDays: [] })
    expect(result.ineligibleDays).toEqual([])
    const ended = shadow.evaluateAttendanceSessionOrgShadowRunsV1([run('a', T0, T0 + 10 * F)], T0 + 13 * F + 1)
    expect(ended.runs[0]).toMatchObject({ ended: true, lossMs: 0, chargedMs: 0, basis: 'uncertain', ineligibleDays: ['2026-12-06'] })
  })

  it('killed before its first interval: the first beat left a marker, so the run is found; with no successor it is uncertain and its day ineligible', () => {
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([run('short', T0, T0)], T0 + 4 * F)
    expect(result.runs[0]).toMatchObject({ ended: true, lossMs: 0, basis: 'uncertain', ineligibleDays: ['2026-12-06'] })
  })

  it('round-3 ruling I2(a): an ended run with no successor is uncertain: nothing charged, and every UTC day from drained_through to the evaluation time is ineligible', () => {
    const sameDay = shadow.evaluateAttendanceSessionOrgShadowRunsV1([run('a', T0, T0 + 10 * F, { drainedThroughMs: T0 + 8 * F })], T0 + 20 * F)
    expect(sameDay.runs[0]).toMatchObject({ ended: true, basis: 'uncertain', lossMs: 0, chargedMs: 0, ineligibleDays: ['2026-12-06'] })
    expect(sameDay.lossByDay).toEqual({})
    expect(sameDay.ineligibleDays).toEqual(['2026-12-06'])
    // drained before midnight, last beat after it, evaluated two days later: every day up to the evaluation
    const acrossMidnight = run('b', Date.parse('2026-12-06T20:00:00.000Z'), Date.parse('2026-12-07T00:01:00.000Z'), {
      drainedThroughMs: Date.parse('2026-12-06T23:59:30.000Z'),
    })
    const late = shadow.evaluateAttendanceSessionOrgShadowRunsV1([acrossMidnight], Date.parse('2026-12-09T12:00:00.000Z'))
    expect(late.runs[0]).toMatchObject({ ended: true, basis: 'uncertain', lossMs: 0, ineligibleDays: ['2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09'] })
    expect(late.lossByDay).toEqual({})
    expect(late.ineligibleDays).toEqual(['2026-12-06', '2026-12-07', '2026-12-08', '2026-12-09'])
  })

  it('round-2 ruling: the same run with a unique successor is charged the gap from drained_through to the successor\'s start, and no day is ineligible', () => {
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([
      run('a', T0, T0 + 10 * F, { drainedThroughMs: T0 + 8 * F }),
      run('b', T0 + 15 * F, T0 + 30 * F),
    ], T0 + 31 * F)
    expect(result.runs.find((r: any) => r.runId === 'a')).toMatchObject({
      ended: true, basis: 'successor_gap', lossMs: 7 * F, chargedByDay: { '2026-12-06': 7 * F }, ineligibleDays: [],
    })
    expect(result.runs.find((r: any) => r.runId === 'b')).toMatchObject({ ended: false })
    expect(result.lossByDay).toEqual({ '2026-12-06': 7 * F })
    expect(result.ineligibleDays).toEqual([])
  })

  it('with a successor visible and nothing else beating, the loss is the real gap from drained_through', () => {
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([
      run('a', T0, T0 + 5 * F, { drainedThroughMs: T0 + 4 * F }),
      run('b', T0 + 5 * F + 7 * F, T0 + 30 * F),
    ], T0 + 31 * F)
    expect(result.runs.find((r: any) => r.runId === 'a')).toMatchObject({ ended: true, lossMs: 8 * F, basis: 'successor_gap' })
    expect(result.runs.find((r: any) => r.runId === 'b')).toMatchObject({ ended: false })
  })

  it('with another process beating across the gap, the restart cannot be attributed: uncertain, the day ineligible', () => {
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([
      run('a', T0, T0 + 5 * F),
      run('other-process', T0 + F, T0 + 30 * F),
      run('b', T0 + 9 * F, T0 + 30 * F),
    ], T0 + 31 * F)
    expect(result.runs.find((r: any) => r.runId === 'a')).toMatchObject({ ended: true, lossMs: 0, basis: 'uncertain', ineligibleDays: ['2026-12-06'] })
  })

  it('two short-lived runs beating only in the same millisecond are not each other\'s successor: each uncertain, the day ineligible', () => {
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([run('a', T0, T0), run('b', T0, T0)], T0 + 4 * F)
    expect(result.runs).toEqual([
      expect.objectContaining({ runId: 'a', ended: true, lossMs: 0, basis: 'uncertain', ineligibleDays: ['2026-12-06'] }),
      expect.objectContaining({ runId: 'b', ended: true, lossMs: 0, basis: 'uncertain', ineligibleDays: ['2026-12-06'] }),
    ])
    expect(result.lossByDay).toEqual({})
    expect(result.ineligibleDays).toEqual(['2026-12-06'])
  })

  it('a start in the same millisecond as the last beat, or two candidates tied on their start, cannot be ordered: uncertain', () => {
    const sameMs = shadow.evaluateAttendanceSessionOrgShadowRunsV1([
      run('a', T0, T0 + 5 * F),
      run('b', T0 + 5 * F, T0 + 5 * F),
    ], T0 + 30 * F)
    expect(sameMs.runs.find((r: any) => r.runId === 'a')).toMatchObject({ ended: true, lossMs: 0, basis: 'uncertain', ineligibleDays: ['2026-12-06'] })
    const tied = shadow.evaluateAttendanceSessionOrgShadowRunsV1([
      run('a', T0, T0 + 5 * F),
      run('b', T0 + 6 * F, T0 + 30 * F),
      run('c', T0 + 6 * F, T0 + 30 * F),
    ], T0 + 31 * F)
    expect(tied.runs.find((r: any) => r.runId === 'a')).toMatchObject({ ended: true, lossMs: 0, basis: 'uncertain', ineligibleDays: ['2026-12-06'] })
  })

  it('H3: two runs that started and last beat at T, a third started at T+1 ms: neither can claim it; each is uncertain, the day ineligible, nothing charged', () => {
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([
      run('a', T0, T0),
      run('b', T0, T0),
      run('c', T0 + 1, T0 + 30 * F),
    ], T0 + 31 * F)
    expect(result.runs.find((r: any) => r.runId === 'a')).toMatchObject({ ended: true, basis: 'uncertain', lossMs: 0, ineligibleDays: ['2026-12-06'] })
    expect(result.runs.find((r: any) => r.runId === 'b')).toMatchObject({ ended: true, basis: 'uncertain', lossMs: 0, ineligibleDays: ['2026-12-06'] })
    expect(result.lossByDay).toEqual({})
    expect(result.ineligibleDays).toEqual(['2026-12-06'])
  })

  it('H3 with I2(a): with no unique successor, a run is uncertain up to the next run\'s start, whether it recorded missed beats or not', () => {
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([
      run('a', T0, T0 + 5 * F, { beatsMissed: 2 }),
      run('b', T0, T0 + 5 * F),
      run('c', Date.parse('2026-12-08T09:00:00.000Z'), Date.parse('2026-12-08T09:30:00.000Z')),
    ], Date.parse('2026-12-08T09:31:00.000Z'))
    for (const runId of ['a', 'b']) {
      expect(result.runs.find((r: any) => r.runId === runId)).toMatchObject({
        ended: true, basis: 'uncertain', lossMs: 0, uncertainToMs: Date.parse('2026-12-08T09:00:00.000Z'),
        ineligibleDays: ['2026-12-06', '2026-12-07', '2026-12-08'],
      })
    }
    expect(result.ineligibleDays).toEqual(['2026-12-06', '2026-12-07', '2026-12-08'])
    expect(result.lossByDay).toEqual({})
  })

  it('H2(b): the start gap, first beat minus start, is charged, alive or ended', () => {
    const late = run('late', T0, T0 + 10 * F, { firstFlushAtMs: T0 + 3 * F })
    const alive = shadow.evaluateAttendanceSessionOrgShadowRunsV1([late], T0 + 11 * F)
    expect(alive.runs[0]).toMatchObject({ ended: false, startLossMs: 3 * F, chargedByDay: { '2026-12-06': 3 * F } })
    expect(alive.lossByDay).toEqual({ '2026-12-06': 3 * F })
    // ended with no successor: the start gap is still charged; the end is uncertain, no interval added
    const ended = shadow.evaluateAttendanceSessionOrgShadowRunsV1([late], T0 + 20 * F)
    expect(ended.runs[0]).toMatchObject({ ended: true, basis: 'uncertain', lossMs: 0, startLossMs: 3 * F, ineligibleDays: ['2026-12-06'] })
    expect(ended.lossByDay).toEqual({ '2026-12-06': 3 * F })
  })

  it('I2(b): a gap across midnight is charged to each day by the time on its side; so is a start gap', () => {
    const lastBeat = Date.parse('2026-12-06T23:58:00.000Z')
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([
      run('a', lastBeat - 60 * F, lastBeat),
      run('b', Date.parse('2026-12-07T00:05:00.000Z'), Date.parse('2026-12-07T06:00:00.000Z')),
    ], Date.parse('2026-12-07T06:00:30.000Z'))
    expect(result.runs.find((r: any) => r.runId === 'a')).toMatchObject({ lossMs: 7 * F, chargedByDay: { '2026-12-06': 2 * F, '2026-12-07': 5 * F } })
    expect(result.lossByDay).toEqual({ '2026-12-06': 2 * F, '2026-12-07': 5 * F })
    const startAcross = shadow.evaluateAttendanceSessionOrgShadowRunsV1([
      run('c', Date.parse('2026-12-06T23:59:59.000Z'), Date.parse('2026-12-07T00:10:00.000Z'), { firstFlushAtMs: Date.parse('2026-12-07T00:00:01.000Z') }),
    ], Date.parse('2026-12-07T00:10:30.000Z'))
    expect(startAcross.runs[0]).toMatchObject({ startLossMs: 2_000, chargedByDay: { '2026-12-06': 1_000, '2026-12-07': 1_000 } })
  })

  describe('round-3 ruling I2: the uncertain span, the split by day, one charge per run, and a verdict for every day', () => {
    const at = (iso: string) => Date.parse(iso)
    const H = 3_600_000
    const DAY = 24 * H
    const evaluate = shadow.evaluateAttendanceSessionOrgShadowRunsV1
    // provisional: a run still alive has not drained through the day's end (round-4 ruling J6)
    const verdict = (day: string, covered: boolean, lossMs: number, ineligible: boolean, provisional = false) =>
      ({ day, covered, lossMs, ineligible, provisional, eligible: covered && !ineligible && !provisional })
    const sum = (values: number[]) => values.reduce((total, value) => total + value, 0)
    /** The day totals add up to the per-run charges (every charge inside the window here). */
    const expectChargesAddUp = (result: any) => {
      expect(sum(result.days.map((d: any) => d.lossMs))).toBe(sum(result.runs.map((r: any) => r.chargedMs)))
      expect(sum(Object.values(result.lossByDay) as number[])).toBe(sum(result.runs.map((r: any) => r.chargedMs)))
    }

    it('I2(d) no runs at all: every day of the window has a verdict, not covered and not eligible; with no window, the evaluation day still has one', () => {
      const windowed = evaluate([], at('2026-12-07T12:00:00.000Z'), { windowStartMs: at('2026-12-05T00:00:00.000Z') })
      expect(windowed).toMatchObject({ runs: [], lossByDay: {}, ineligibleDays: [] })
      expect(windowed.days).toEqual([
        verdict('2026-12-05', false, 0, false),
        verdict('2026-12-06', false, 0, false),
        verdict('2026-12-07', false, 0, false),
      ])
      // a window start inside a day takes that whole day
      expect(evaluate([], at('2026-12-07T12:00:00.000Z'), { windowStartMs: at('2026-12-06T13:00:00.000Z') }).days.map((d: any) => d.day))
        .toEqual(['2026-12-06', '2026-12-07'])
      expect(evaluate([], at('2026-12-07T12:00:00.000Z')).days).toEqual([verdict('2026-12-07', false, 0, false)])
    })

    it('I2(a) last beat Dec 5 23:59, no successor, evaluated Dec 7: the uncertain span runs to the evaluation time, so Dec 6 and Dec 7 are ineligible too', () => {
      const result = evaluate([run('a', at('2026-12-04T12:00:00.000Z'), at('2026-12-05T23:59:00.000Z'))], at('2026-12-07T12:00:00.000Z'), {
        windowStartMs: at('2026-12-05T00:00:00.000Z'),
      })
      expect(result.ineligibleDays).toEqual(['2026-12-05', '2026-12-06', '2026-12-07'])
      expect(result.lossByDay).toEqual({})
      expect(result.runs[0]).toMatchObject({
        ended: true, basis: 'uncertain', lossMs: 0, chargedMs: 0, chargedByDay: {},
        uncertainFromMs: at('2026-12-05T23:59:00.000Z'), uncertainToMs: at('2026-12-07T12:00:00.000Z'),
        ineligibleDays: ['2026-12-05', '2026-12-06', '2026-12-07'],
      })
      expect(result.days).toEqual([
        verdict('2026-12-05', false, 0, true),
        verdict('2026-12-06', false, 0, true),
        verdict('2026-12-07', false, 0, true),
      ])
    })

    it('I2(b) the same run with a unique successor on Dec 7 00:01: the gap is charged to each day it overlaps, Dec 6 in full, and no day is ineligible', () => {
      const result = evaluate([
        run('a', at('2026-12-04T12:00:00.000Z'), at('2026-12-05T23:59:00.000Z')),
        run('b', at('2026-12-07T00:01:00.000Z'), at('2026-12-07T11:59:30.000Z')),
      ], at('2026-12-07T12:00:00.000Z'), { windowStartMs: at('2026-12-05T00:00:00.000Z') })
      expect(result.lossByDay).toEqual({ '2026-12-05': F, '2026-12-06': DAY, '2026-12-07': F })
      expect(result.ineligibleDays).toEqual([])
      expect(result.runs.find((r: any) => r.runId === 'a')).toMatchObject({
        basis: 'successor_gap', lossMs: DAY + 2 * F, chargedMs: DAY + 2 * F,
        chargedByDay: { '2026-12-05': F, '2026-12-06': DAY, '2026-12-07': F }, ineligibleDays: [],
      })
      expect(result.days).toEqual([
        verdict('2026-12-05', true, F, false),
        // accounted for, and lost whole: eligible says covered, the loss budget is the caller's
        verdict('2026-12-06', true, DAY, false),
        // the evaluation day: the alive run covers up to its drained time only, and holds the day (J6)
        verdict('2026-12-07', false, F, false, true),
      ])
      expectChargesAddUp(result)
    })

    it('I2(b,d) mode off for a whole day between two runs: the off day has a verdict, with the whole day charged, never an absence', () => {
      const result = evaluate([
        run('before', at('2026-12-05T00:00:00.000Z'), at('2026-12-05T18:00:00.000Z')), // its final beat, then mode off
        run('after', at('2026-12-07T08:00:00.000Z'), at('2026-12-08T00:30:00.000Z')),
      ], at('2026-12-08T00:31:00.000Z'))
      expect(result.lossByDay).toEqual({ '2026-12-05': 6 * H, '2026-12-06': DAY, '2026-12-07': 8 * H })
      expect(result.runs.find((r: any) => r.runId === 'before')).toMatchObject({
        basis: 'successor_gap', chargedByDay: { '2026-12-05': 6 * H, '2026-12-06': DAY, '2026-12-07': 8 * H },
      })
      expect(result.days).toEqual([
        verdict('2026-12-05', true, 6 * H, false),
        verdict('2026-12-06', true, DAY, false),
        verdict('2026-12-07', true, 8 * H, false),
        verdict('2026-12-08', false, 0, false, true),
      ])
      expectChargesAddUp(result)
    })

    it('I2(c) a run\'s start gap and its successor gap overlap: the run is charged their union, 420,000 ms for a 420,000 ms span, not 659,000', async () => {
      const T = at('2026-12-06T12:00:00.000Z')
      let clock = T
      let headroom: unknown = NO_HEADROOM
      const fake = createFakeDb({ now: () => clock, headroom: () => headroom })
      const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, now: () => clock })
      expect(await recorder.flush()).toEqual({ ok: false, skipped: 'pool' }) // the first beat, at the activation
      clock = T + 1_000
      trivial(recorder, 'u1') // waits for its day
      headroom = AMPLE
      clock = T + 4 * F
      expect(await recorder.flush()).toEqual({ ok: true }) // the first and last durable beat
      const [row] = [...fake.runs.values()]
      expect(row).toMatchObject({ started_ms: T, first_flush_ms: T + 4 * F, last_flush_ms: T + 4 * F, drained_ms: T + 1_000 })
      // killed here; its restart starts at 12:07
      const next = { runId: 'next', startedAtMs: T + 7 * F, firstFlushAtMs: T + 7 * F, lastFlushAtMs: T + 30 * F, drainedThroughMs: T + 30 * F, beatsMissed: 0, flushIntervalMs: F }
      const result = evaluate([...fake.evalRuns(), next], T + 31 * F)
      expect(result.lossByDay).toEqual({ '2026-12-06': 7 * F })
      expect(result.runs.find((r: any) => r.runId === row.run_id)).toMatchObject({
        basis: 'successor_gap', startLossMs: 4 * F, lossMs: 7 * F - 1_000, chargedMs: 7 * F, chargedByDay: { '2026-12-06': 7 * F },
      })
      await recorder.stop({ flush: false })
    })

    it('I2(d) coverage must be whole: a run starting 1 ms after midnight leaves that day uncovered; the next day, covered, is eligible; the evaluation day never is', () => {
      const evaluatedAt = at('2026-12-08T00:06:00.000Z')
      const late = evaluate([run('a', at('2026-12-06T00:00:00.001Z'), at('2026-12-08T00:05:00.000Z'))], evaluatedAt)
      expect(late.days).toEqual([
        verdict('2026-12-06', false, 0, false),
        verdict('2026-12-07', true, 0, false),
        verdict('2026-12-08', false, 0, false, true),
      ])
      const whole = evaluate([run('a', at('2026-12-06T00:00:00.000Z'), at('2026-12-08T00:05:00.000Z'))], evaluatedAt)
      expect(whole.days.map((d: any) => d.eligible)).toEqual([true, true, false])
      // an alive run covers up to its drained time: drained 1 ms short of midnight leaves the day before open
      const lagging = evaluate([run('a', at('2026-12-06T00:00:00.000Z'), at('2026-12-08T00:05:00.000Z'), {
        drainedThroughMs: at('2026-12-07T23:59:59.999Z'),
      })], evaluatedAt)
      expect(lagging.days.map((d: any) => d.covered)).toEqual([true, false, false])
      // a whole window of covered days after the evaluation time is never covered
      const early = evaluate([run('a', at('2026-12-06T00:00:00.000Z'), at('2026-12-08T00:05:00.000Z'))], at('2026-12-07T12:00:00.000Z'))
      expect(early.days.map((d: any) => d.covered)).toEqual([true, false])
    })

    it('I2(d) a day covered by one run that another run\'s uncertain span touches is not eligible', () => {
      const result = evaluate([
        run('steady', at('2026-12-05T00:00:00.000Z'), at('2026-12-08T00:05:00.000Z')),
        run('lost', at('2026-12-07T06:00:00.000Z'), at('2026-12-07T07:00:00.000Z')), // died while steady beat on
      ], at('2026-12-08T00:06:00.000Z'), { windowStartMs: at('2026-12-06T00:00:00.000Z') })
      expect(result.runs.find((r: any) => r.runId === 'lost')).toMatchObject({ basis: 'uncertain', ineligibleDays: ['2026-12-07', '2026-12-08'] })
      expect(result.days).toEqual([
        verdict('2026-12-06', true, 0, false),
        verdict('2026-12-07', true, 0, true),
        verdict('2026-12-08', false, 0, true, true),
      ])
    })

    it('a marker without a readable start or last beat, or an unreadable evaluation time, is refused, never read as coverage', () => {
      expect(() => evaluate([run('bad', Number.NaN, T0)], T0 + F)).toThrow('run marker without a readable start or last beat')
      expect(() => evaluate([run('bad', T0, Number.NaN)], T0 + F)).toThrow('run marker without a readable start or last beat')
      expect(() => evaluate([], Number.NaN)).toThrow('evaluation time is not a number')
    })

    it('I2 with I3: the predecessor\'s gap and the successor\'s start gap add up to drained_through -> the successor\'s first beat, wherever its start sits in between', () => {
      const predecessor = run('a', T0, T0 + 10 * F)
      const firstBeat = T0 + 15 * F
      for (const startedAtMs of [T0 + 10 * F + 1, T0 + 12 * F, firstBeat]) {
        const result = evaluate([predecessor, run('b', startedAtMs, T0 + 30 * F, { firstFlushAtMs: firstBeat })], T0 + 31 * F)
        expect(result.runs.find((r: any) => r.runId === 'a')).toMatchObject({ basis: 'successor_gap', lossMs: startedAtMs - (T0 + 10 * F) })
        expect(result.lossByDay).toEqual({ '2026-12-06': 5 * F })
      }
    })

    it('reload overlap (recorded, not fixed): a run started at or before its predecessor\'s last beat is not its successor; the predecessor is uncertain up to the next later start, or the evaluation time', () => {
      const evaluatedAt = at('2026-12-08T12:00:00.000Z')
      const old = run('old', T0, T0 + 10 * F) // its final beat
      const reloaded = run('new', T0 + 10 * F - 5, at('2026-12-08T11:59:00.000Z')) // activated 5 ms before it
      const result = evaluate([old, reloaded], evaluatedAt)
      expect(result.runs.find((r: any) => r.runId === 'old')).toMatchObject({
        basis: 'uncertain', uncertainToMs: evaluatedAt, ineligibleDays: ['2026-12-06', '2026-12-07', '2026-12-08'],
      })
      expect(result.days.map((d: any) => [d.day, d.covered, d.eligible])).toEqual([
        ['2026-12-06', false, false],
        ['2026-12-07', true, false], // covered by the new run, ineligible all the same
        ['2026-12-08', false, false],
      ])
      // a later start bounds it
      const bounded = evaluate([old, reloaded, run('later', at('2026-12-07T09:00:00.000Z'), at('2026-12-08T11:59:00.000Z'))], evaluatedAt)
      expect(bounded.runs.find((r: any) => r.runId === 'old')).toMatchObject({ uncertainToMs: at('2026-12-07T09:00:00.000Z') })
    })
  })

  describe('round-3 ruling I2, refuter S5: a six-hour failed-beat streak across midnight, then a restart', () => {
    const at = (iso: string) => Date.parse(iso)
    const H = 3_600_000
    const evaluatedAt = at('2026-12-08T00:06:00.000Z')

    async function streakThenRestart(withThirdProcess: boolean) {
      let clock = at('2026-12-06T18:00:00.000Z')
      let failing: string | null = null
      const fake = createFakeDb({ now: () => clock, failWhen: (s) => s.sql === shadow.HEARTBEAT_SQL && s.params[0] === failing })
      const third = withThirdProcess ? await calibratedRecorder(fake, { now: () => clock }) : null
      clock = at('2026-12-06T20:00:00.000Z')
      const lost = await calibratedRecorder(fake, { now: () => clock })
      clock = at('2026-12-06T21:00:00.000Z')
      expect(await lost.flush()).toEqual({ ok: true }) // its last durable beat
      if (third) expect(await third.flush()).toEqual({ ok: true })
      failing = lost.runId
      for (let hour = 22; hour <= 26; hour += 1) { // 22:00 to 02:00: every beat of the lost run fails
        clock = at('2026-12-06T00:00:00.000Z') + hour * H
        expect(await lost.flush()).toEqual({ ok: false })
        if (third) expect(await third.flush()).toEqual({ ok: true })
      }
      expect(lost.snapshotForTesting().beatsMissed).toBe(5)
      // 03:00: the process is restarted
      clock = at('2026-12-07T03:00:00.000Z')
      await lost.stop({ flush: false })
      const restarted = await calibratedRecorder(fake, { now: () => clock })
      clock = at('2026-12-08T00:05:00.000Z')
      expect(await restarted.flush()).toEqual({ ok: true })
      if (third) expect(await third.flush()).toEqual({ ok: true })
      const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1(fake.evalRuns(), evaluatedAt, { windowStartMs: at('2026-12-06T00:00:00.000Z') })
      await restarted.stop({ flush: false })
      if (third) await third.stop({ flush: false })
      return { result, lostRunId: lost.runId }
    }

    it('restart identified as the successor: the six hours are charged, three on each side of midnight', async () => {
      const { result, lostRunId } = await streakThenRestart(false)
      expect(result.lossByDay).toEqual({ '2026-12-06': 3 * H, '2026-12-07': 3 * H })
      const lost = result.runs.find((r: any) => r.runId === lostRunId)
      expect(lost).toMatchObject({ basis: 'successor_gap', lossMs: 6 * H, chargedByDay: { '2026-12-06': 3 * H, '2026-12-07': 3 * H } })
      expect(result.days.map((d: any) => [d.day, d.covered, d.lossMs, d.ineligible, d.eligible])).toEqual([
        ['2026-12-06', false, 3 * H, false, false], // nothing ran before 18:00
        ['2026-12-07', true, 3 * H, false, true],
        ['2026-12-08', false, 0, false, false],
      ])
    })

    it('restart not identifiable (a third process beat across the streak): uncertain to the restart, so Dec 7 is ineligible although the third process covered it', async () => {
      const { result, lostRunId } = await streakThenRestart(true)
      expect(result.ineligibleDays).toEqual(['2026-12-06', '2026-12-07'])
      expect(result.runs.find((r: any) => r.runId === lostRunId)).toMatchObject({
        basis: 'uncertain', chargedMs: 0, uncertainToMs: at('2026-12-07T03:00:00.000Z'), ineligibleDays: ['2026-12-06', '2026-12-07'],
      })
      expect(result.lossByDay).toEqual({})
      expect(result.days.map((d: any) => [d.day, d.covered, d.ineligible, d.eligible])).toEqual([
        ['2026-12-06', false, true, false],
        ['2026-12-07', true, true, false],
        ['2026-12-08', false, false, false],
      ])
    })
  })

  describe('round-4 ruling J6: a day is eligible only when every run still alive has drained through its end', () => {
    const at = (iso: string) => Date.parse(iso)
    const evaluate = shadow.evaluateAttendanceSessionOrgShadowRunsV1
    const window = { windowStartMs: at('2026-12-06T00:00:00.000Z') }
    // One worker covers Dec 6 and beats on (each beat drains it); another drained at 23:59, counted a
    // request at 23:59:30 that only its memory held, and crashed (Codex C-E #1, refuter E3).
    const steady = (lastBeat: string) => run('steady', at('2026-12-05T12:00:00.000Z'), at(lastBeat))
    const crashed = run('crashed', at('2026-12-06T08:00:00.000Z'), at('2026-12-06T23:59:00.000Z'))
    const day = (d: string, covered: boolean, ineligible: boolean, provisional: boolean) =>
      ({ day: d, covered, lossMs: 0, ineligible, provisional, eligible: covered && !ineligible && !provisional })

    it('Dec 6 23:59:30: evaluated at Dec 7 00:00:30 the crashed run still reads alive, so Dec 6 is provisional, not eligible', () => {
      const result = evaluate([steady('2026-12-07T00:00:00.000Z'), crashed], at('2026-12-07T00:00:30.000Z'), window)
      expect(result.runs.find((r: any) => r.runId === 'crashed')).toMatchObject({ ended: false, basis: 'alive', provisionalDays: ['2026-12-06', '2026-12-07'] })
      // drained exactly at the end of Dec 6 holds back only the day after it
      expect(result.runs.find((r: any) => r.runId === 'steady')).toMatchObject({ ended: false, provisionalDays: ['2026-12-07'] })
      expect(result.ineligibleDays).toEqual([])
      expect(result.provisionalDays).toEqual(['2026-12-06', '2026-12-07'])
      expect(result.days).toEqual([day('2026-12-06', true, false, true), day('2026-12-07', false, false, true)])
    })

    it('re-judged later: once the crashed run has ended with no successor, its undrained tail is uncertain and Dec 6 is ineligible for good', () => {
      const result = evaluate([steady('2026-12-07T00:05:00.000Z'), crashed], at('2026-12-07T00:05:30.000Z'), window)
      expect(result.runs.find((r: any) => r.runId === 'crashed')).toMatchObject({ ended: true, basis: 'uncertain', provisionalDays: [] })
      expect(result.days).toEqual([day('2026-12-06', true, true, false), day('2026-12-07', false, true, true)])
    })

    it('re-judged later: had it drained through midnight and beaten on, Dec 6 turns eligible', () => {
      const drainedOn = run('crashed', at('2026-12-06T08:00:00.000Z'), at('2026-12-07T00:01:00.000Z'))
      const result = evaluate([steady('2026-12-07T00:01:00.000Z'), drainedOn], at('2026-12-07T00:01:30.000Z'), window)
      expect(result.days).toEqual([day('2026-12-06', true, false, false), day('2026-12-07', false, false, true)])
    })

    it('drained 1 ms short of midnight holds the day; a live run that started after the day ended does not; with every run ended, nothing is provisional', () => {
      const short = evaluate([steady('2026-12-07T00:00:00.000Z'), run('crashed', at('2026-12-06T08:00:00.000Z'), at('2026-12-07T00:00:00.000Z'), {
        drainedThroughMs: at('2026-12-06T23:59:59.999Z'),
      })], at('2026-12-07T00:00:30.000Z'), window)
      expect(short.days.map((d: any) => [d.day, d.provisional, d.eligible])).toEqual([['2026-12-06', true, false], ['2026-12-07', true, false]])
      const lateStarter = evaluate([steady('2026-12-07T00:00:00.000Z'), run('late', at('2026-12-07T00:00:10.000Z'), at('2026-12-07T00:00:10.000Z'))],
        at('2026-12-07T00:00:30.000Z'), window)
      expect(lateStarter.days.map((d: any) => [d.day, d.provisional, d.eligible])).toEqual([['2026-12-06', false, true], ['2026-12-07', true, false]])
      const allEnded = evaluate([run('a', at('2026-12-06T00:00:00.000Z'), at('2026-12-06T12:00:00.000Z')),
        run('b', at('2026-12-06T12:30:00.000Z'), at('2026-12-07T06:00:00.000Z'))], at('2026-12-07T12:00:00.000Z'), window)
      expect(allEnded.provisionalDays).toEqual([])
      expect(allEnded.days.map((d: any) => d.provisional)).toEqual([false, false])
    })
  })

  it('the in-flight counts of the runs\' last beats, per day and family, close the third identity', () => {
    const rows = [
      { samples_in_flight_keys: [{ day: '2026-12-06', route_family: FAMILY, count: 2 }, { day: '2026-12-06', route_family: DECISION, count: 1 }] },
      { samples_in_flight_keys: JSON.stringify([{ day: '2026-12-06', route_family: FAMILY, count: 1 }]) },
      { samples_in_flight_keys: null },
    ]
    expect(shadow.inFlightOfAttendanceSessionOrgShadowRunsV1(rows, '2026-12-06', FAMILY)).toBe(3)
    expect(shadow.inFlightOfAttendanceSessionOrgShadowRunsV1(rows, '2026-12-07', FAMILY)).toBe(0)
    const tally = shadow.tallyAttendanceSessionOrgShadowCountersV1([
      { outcome: 'started', count: 5 }, { outcome: 'written', count: 1 }, { outcome: 'duplicate', count: 1 },
    ], 3)
    expect(tally).toMatchObject({ settled: 2, inFlight: 3, startedEqualsSettledPlusInFlight: true, unsettled: 3 })
  })
})

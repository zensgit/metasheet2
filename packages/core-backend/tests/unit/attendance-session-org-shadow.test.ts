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
const THIRD = 'org-third-c'
const FAMILY = 'POST /api/attendance/punch'
const DECISION = 'POST /api/attendance/requests/:id/approve'
const AMPLE = { total: 1, idle: 1, waiting: 0, max: 20 }

type Statement = { sql: string; params: unknown[] }
type FakeOptions = {
  memberships?: Record<string, string[]>
  failWhen?: (statement: Statement) => boolean
  holdSamples?: boolean
  dbClockOffsetMs?: number
  now?: () => number
  headroom?: () => unknown
  // commit the transaction, then throw as if the COMMIT acknowledgement was lost
  lostAckWhen?: (transactionIndex: number) => boolean
  // pause a transaction at a statement until releaseGate()
  gateWhen?: (statement: Statement) => boolean
}

function createFakeDb(options: FakeOptions = {}) {
  const counters = new Map<string, { day: string; route_family: string; fingerprint: string; outcome: string; count: number; categories: unknown }>()
  const runs = new Map<string, { run_id: string; flush_count: number; samples_in_flight: number; last_flush_ms: number; started_ms: number; last_applied_seq: number }>()
  const samples = new Map<string, Record<string, unknown>>()
  const transactions: Array<{ statements: Statement[]; committed: boolean }> = []
  const held: Array<() => void> = []
  const gates: Array<() => void> = []
  const now = options.now ?? Date.now

  async function transaction(callback: (trx: { query: (sql: string, params?: unknown[]) => Promise<unknown[]> }) => Promise<unknown>) {
    const index = transactions.length
    const record = { statements: [] as Statement[], committed: false }
    transactions.push(record)
    const pendingCounters: Array<Record<string, any>> = []
    const pendingRuns: Array<unknown[]> = []
    const pendingSamples: Array<unknown[]> = []
    const trx = {
      async query(sql: string, params: unknown[] = []) {
        const statement = { sql, params }
        record.statements.push(statement)
        if (options.gateWhen?.(statement)) await new Promise<void>((resolve) => gates.push(resolve))
        if (options.failWhen?.(statement)) {
          const error = Object.assign(new Error('relation does not exist'), { code: '42P01' })
          throw error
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
        existing.last_applied_seq = Math.max(existing.last_applied_seq, Number(params[5]))
      } else {
        runs.set(runId, {
          run_id: runId, flush_count: 1, samples_in_flight: Number(params[4]), last_flush_ms: now(), started_ms: now(),
          last_applied_seq: Number(params[5]),
        })
      }
    }
    for (const params of pendingSamples) {
      // the unique index: day, route family, user, fingerprint, row_org_membership, subject_membership
      const key = [params[0], params[1], params[2], params[3], params[8], params[9]].join('|')
      if (!samples.has(key)) {
        samples.set(key, {
          day: params[0], route_family: params[1], user_id: params[2], fingerprint: params[3],
          categories: JSON.parse(String(params[4])), membership_bucket: params[5], non_shared_membership_bucket: params[6],
          target_source: params[7], row_org_membership: params[8], subject_membership: params[9], run_id: params[10],
        })
      }
    }
    record.committed = true
    if (options.lostAckWhen?.(index)) throw Object.assign(new Error('connection terminated'), { code: '08006' })
    return result
  }

  function rowsFor(day: string | null, family: string) {
    return [...counters.values()].filter((row) => row.route_family === family && (day === null || row.day === day))
  }

  return {
    db: { transaction: vi.fn(transaction), poolHeadroom: vi.fn(options.headroom ?? (() => AMPLE)) },
    counters,
    runs,
    samples,
    transactions,
    releaseSamples() {
      while (held.length > 0) held.shift()!()
    },
    releaseGate() {
      while (gates.length > 0) gates.shift()!()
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

/** A recorder whose clock offset is known (the first heartbeat answered), as after start(). */
async function calibratedRecorder(fake: ReturnType<typeof createFakeDb>, options: Record<string, unknown> = {}) {
  const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, ...options })
  expect(await recorder.flush()).toEqual({ ok: true })
  expect(recorder.snapshotForTesting().calibrated).toBe(true)
  return recorder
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
  it('identities hold: attempted = trivial + deduped + dropped + started; started = written + failed + abandoned once idle', async () => {
    const fake = createFakeDb({ memberships: { u1: [ORG], u2: [ORG, OTHER] } })
    const recorder = await calibratedRecorder(fake, { sampleCap: 8 })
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
    const recorder = await calibratedRecorder(fake, { sampleCap: 1 })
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
    const recorder = await calibratedRecorder(fake, { dedupeCapacity: 2 })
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
    const recorder = await calibratedRecorder(fake, { logger })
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
    const fake = createFakeDb({ holdSamples: true })
    const recorder = await calibratedRecorder(fake, { sampleWatchMs: 1000 })
    vi.useFakeTimers()
    recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId: 'u1', legacyOrgId: 'default' })
    await vi.advanceTimersByTimeAsync(1001)
    fake.releaseSamples() // the late write still lands, but the ending was already counted
    await vi.advanceTimersByTimeAsync(1)
    vi.useRealTimers()
    await recorder.whenIdleForTesting()
    await recorder.flush()
    expect(fake.tally(FAMILY)).toMatchObject({ started: 1, abandoned: 1, written: 0 })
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
      const decide = (rowOrg: string) => shadow.runAttendanceSessionOrgShadowSlotV1(
        recorder,
        { routeFamily: DECISION, req: request({ claim: ORG }), userId: 'approver-1', expects: shadow.EXPECTS_ROW },
        async () => { shadow.observeAttendanceSessionOrgShadowRowV1(recorder, rowOrg) },
      )
      for (const rowOrg of order) await decide(rowOrg)
      await decide(order[0]) // the same row org again: deduped
      await recorder.whenIdleForTesting()
      await recorder.flush()
      expect(fake.tally(DECISION), order.join(',')).toMatchObject({ attempted: 3, started: 2, deduped: 1, written: 2 })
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

  it('a third row org with the same membership word starts a sample that adds no row (the table keeps one per word)', async () => {
    const fake = createFakeDb({ memberships: { 'approver-1': [ORG] } })
    const recorder = await calibratedRecorder(fake)
    for (const rowOrg of [OTHER, THIRD]) {
      await shadow.runAttendanceSessionOrgShadowSlotV1(
        recorder,
        { routeFamily: DECISION, req: request({ claim: ORG }), userId: 'approver-1', expects: shadow.EXPECTS_ROW },
        async () => { shadow.observeAttendanceSessionOrgShadowRowV1(recorder, rowOrg) },
      )
    }
    await recorder.whenIdleForTesting()
    await recorder.flush()
    expect(fake.tally(DECISION)).toMatchObject({ attempted: 2, started: 2, written: 2 })
    expect([...fake.samples.values()].map((row) => row.row_org_membership)).toEqual(['non_member'])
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
    recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG }), userId: 'u1', legacyOrgId: ORG })
    failCounters = true
    expect(await recorder.flush()).toEqual({ ok: false })
    expect([...fake.runs.values()][0].flush_count).toBe(1) // the heartbeat did not advance
    expect(fake.counters.size).toBe(0)
    expect(recorder.snapshotForTesting().inDoubtSeq).toBe(1) // the batch is kept with its sequence
    expect(logger.warn).toHaveBeenCalledTimes(1)
    expect(logger.warn).toHaveBeenCalledWith('Attendance session-org shadow flush failed; increments kept for the next beat', { code: '42P01' })
    failCounters = false
    expect(await recorder.flush()).toEqual({ ok: true })
    expect([...fake.runs.values()][0].flush_count).toBe(2)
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
    recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG }), userId: 'u1', legacyOrgId: ORG })
    loseAck = true
    expect(await recorder.flush()).toEqual({ ok: false }) // committed, but the caller saw an error
    loseAck = false
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 1, trivial: 1 })
    // new increments wait: the kept batch is retried alone
    recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG }), userId: 'u2', legacyOrgId: ORG })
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

  it('the heartbeat carries the in-flight count frozen with its batch, not one read while the flush waited', async () => {
    let gate = false
    const fake = createFakeDb({ holdSamples: true, memberships: { u1: [ORG] }, gateWhen: (s) => gate && s.sql === shadow.LAST_APPLIED_SEQ_SQL })
    const recorder = await calibratedRecorder(fake)
    recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId: 'u1', legacyOrgId: 'default' })
    await flushMicrotasks()
    expect(recorder.snapshotForTesting().inFlight).toBe(1)
    gate = true
    const flushing = recorder.flush() // freezes { attempted, started } with in-flight 1, then waits
    await flushMicrotasks()
    gate = false
    fake.releaseSamples()
    await recorder.whenIdleForTesting() // the sample settles while the flush waits
    expect(recorder.snapshotForTesting().inFlight).toBe(0)
    fake.releaseGate()
    expect(await flushing).toEqual({ ok: true })
    // the committed batch says started 1, settled 0, and its heartbeat says 1 in flight: consistent
    expect(fake.tally(FAMILY)).toMatchObject({ started: 1, written: 0 })
    expect([...fake.runs.values()][0].samples_in_flight).toBe(1)
    expect(await recorder.flush()).toEqual({ ok: true })
    expect(fake.tally(FAMILY)).toMatchObject({ started: 1, written: 1 })
    expect([...fake.runs.values()][0].samples_in_flight).toBe(0)
  })

  it('counter rows go out in key order, and the upsert keeps that order (no lock-order deadlock between processes)', async () => {
    const fake = createFakeDb()
    const recorder = await calibratedRecorder(fake)
    for (const family of ['POST /z', 'POST /m', 'POST /a']) {
      recorder.observeRoute({ routeFamily: family, req: request(), userId: 'u1', legacyOrgId: 'default' })
      recorder.observeRoute({ routeFamily: family, req: request({ claim: ORG }), userId: 'u1', legacyOrgId: ORG })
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

  it('a flush that throws before its first statement neither rejects nor wedges later flushes', async () => {
    const throwingDb = { transaction: vi.fn(() => { throw Object.assign(new Error('pool closed'), { code: '57P01' }) }), poolHeadroom: () => AMPLE }
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: throwingDb, logger: { warn: vi.fn() } })
    recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG }), userId: 'u1', legacyOrgId: ORG })
    await expect(recorder.flush()).resolves.toEqual({ ok: false })
    await expect(recorder.flush()).resolves.toEqual({ ok: false })
    expect(throwingDb.transaction).toHaveBeenCalledTimes(2)
  })

  it('day keys: increments carry the UTC day they happened on, and the day follows the database clock', async () => {
    let localNow = Date.parse('2026-12-06T23:59:00.000Z')
    const fake = createFakeDb({ now: () => localNow })
    const recorder = await calibratedRecorder(fake, { now: () => localNow })
    localNow = Date.parse('2026-12-06T23:59:59.900Z')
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
    await skewed.flush()
    expect(skewed.dayKeyNow()).toBe('2026-12-08')
  })

  it('before the first heartbeat answers, requests wait for their day; it is then taken with the measured offset', async () => {
    // local clock just before midnight, database clock 600 ms ahead, already on the next day
    let localNow = Date.parse('2026-12-06T23:59:59.900Z')
    const fake = createFakeDb({ now: () => localNow, dbClockOffsetMs: 600, memberships: { u2: [ORG] } })
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, now: () => localNow })
    recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG }), userId: 'u1', legacyOrgId: ORG })
    recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId: 'u2', legacyOrgId: 'default' })
    shadow.observeAttendanceSessionOrgShadowRowV1(recorder, OTHER) // a point with no slot waits too
    expect(recorder.snapshotForTesting()).toMatchObject({ calibrated: false, pending: 3, deltas: [], inFlight: 0 })
    expect(await recorder.flush()).toEqual({ ok: true }) // the first answer: offset +600 ms
    expect(recorder.snapshotForTesting()).toMatchObject({ calibrated: true, pending: 0 })
    await recorder.whenIdleForTesting()
    localNow += 1000
    expect(await recorder.flush()).toEqual({ ok: true })
    expect(fake.tally(FAMILY, '2026-12-06')).toMatchObject({ attempted: 0 })
    expect(fake.tally(FAMILY, '2026-12-07')).toMatchObject({ attempted: 2, trivial: 1, started: 1, written: 1 })
    expect(fake.rowsFor('2026-12-07', shadow.ROUTE_FAMILY_NO_SLOT).map((row) => row.count)).toEqual([1])
    expect([...fake.samples.values()].map((row) => row.day)).toEqual(['2026-12-07'])
  })

  it('past the pending capacity, requests are counted without a sample; a range across the calibrated midnight marks both days', async () => {
    let localNow = Date.parse('2026-12-06T23:59:59.000Z')
    const fake = createFakeDb({ now: () => localNow, dbClockOffsetMs: 500 })
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: fake.db, now: () => localNow, pendingCapacity: 1 })
    recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId: 'u0', legacyOrgId: 'default' }) // pending
    for (const [at, userId] of [[0, 'u1'], [200, 'u2'], [800, 'u3']] as Array<[number, string]>) {
      localNow = Date.parse('2026-12-06T23:59:59.000Z') + at
      recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId, legacyOrgId: 'default' }) // overflow, non-trivial
    }
    recorder.observeRoute({ routeFamily: FAMILY, req: request({ claim: ORG }), userId: 'u4', legacyOrgId: ORG }) // overflow, trivial
    expect(recorder.snapshotForTesting()).toMatchObject({ pending: 1, overflow: 4 })
    expect(await recorder.flush()).toEqual({ ok: true })
    await recorder.whenIdleForTesting()
    expect(await recorder.flush()).toEqual({ ok: true })
    const early = fake.tally(FAMILY, '2026-12-06')
    const late = fake.tally(FAMILY, '2026-12-07')
    // 23:59:59.000 + 500 ms stays on the 6th; 23:59:59.800 + 500 ms is on the 7th: the overflow range
    // straddles the calibrated midnight, so each day carries a dropped count
    expect(early.dropped).toBeGreaterThanOrEqual(1)
    expect(late.dropped).toBeGreaterThanOrEqual(1)
    for (const tally of [early, late]) expect(tally.classifiedEqualsAttempted).toBe(true)
    expect(early.attempted + late.attempted).toBe(5)
    expect(early.dropped + late.dropped).toBe(3)
    expect(early.started + late.started).toBe(1)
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

describe('pool safety: shadow work never waits for a connection behind business work', () => {
  it('headroom: no waiter, and POOL_RESERVE_CONNECTIONS spare after taking one; anything unreadable is no', () => {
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
  })

  it('without headroom a sample is dropped (not remembered) and a beat is skipped with its increments kept; no transaction opens', async () => {
    let headroom: unknown = AMPLE
    const fake = createFakeDb({ headroom: () => headroom, memberships: { u1: [ORG] } })
    const recorder = await calibratedRecorder(fake)
    const opened = fake.db.transaction.mock.calls.length
    headroom = { total: 20, idle: 0, waiting: 3, max: 20 }
    recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId: 'u1', legacyOrgId: 'default' })
    expect(await recorder.flush()).toEqual({ ok: false, skipped: 'pool' })
    expect(fake.db.transaction.mock.calls.length).toBe(opened)
    expect(recorder.snapshotForTesting().deltas.map((d: any) => d.outcome).sort()).toEqual(['attempted', 'dropped'])
    expect(recorder.snapshotForTesting().inDoubtSeq).toBeNull()
    headroom = AMPLE
    recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId: 'u1', legacyOrgId: 'default' }) // not remembered: started now
    await recorder.whenIdleForTesting()
    expect(await recorder.flush()).toEqual({ ok: true })
    expect(fake.tally(FAMILY)).toMatchObject({ attempted: 2, dropped: 1, started: 1, written: 1 })
    expect([...fake.runs.values()][0].last_applied_seq).toBe(1)
  })

  it('without the core accessor nothing is opened at all (fail closed)', async () => {
    const fake = createFakeDb()
    const db = { transaction: fake.db.transaction }
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db })
    expect(await recorder.flush()).toEqual({ ok: false, skipped: 'pool' })
    expect(fake.db.transaction).not.toHaveBeenCalled()
  })

  // A pool of four: connect() hands out a connection while fewer than four are out, otherwise queues.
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
    const pool = lockedTablePool(4)
    const recorder = shadow.createAttendanceSessionOrgShadowRecorderV1({ db: pool.db, sampleCap: 8, sampleWatchMs: 60_000 })
    recorder.calibrated = true // calibration is not under test here; the offset stays zero
    vi.useFakeTimers()
    await pool.connect('business-0') // one business transaction already running
    for (const userId of ['u1', 'u2', 'u3', 'u4', 'u5']) {
      recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId, legacyOrgId: 'default' })
    }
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
    recorder.observeRoute({ routeFamily: FAMILY, req: request(), userId: 'u1', legacyOrgId: 'default' })
    await flushMicrotasks()
    // the shadow transaction got its connection in the same step as its check, never queued
    expect(pool.events.slice(0, 2)).toEqual(['got:business-0', 'got:shadow'])
    expect(pool.events).not.toContain('queued:shadow')
    await vi.advanceTimersByTimeAsync(shadow.LOCK_TIMEOUT_MS)
  })
})

describe('mode off: every entry point is inert without a recorder', () => {
  it('slot runner and request scope are exactly fn(); observers do nothing; boundary and adapters are returned as is', () => {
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

  it('a decision whose row org differs from the session org is counted once on commit and once on rollback, proposed not_found', async () => {
    const fake = createFakeDb({ memberships: { 'approver-1': [ORG] } })
    currentRecorder = await calibratedRecorder(fake)
    const wrapped = shadow.wrapAttendanceRequestBoundaryForSessionOrgShadowV1(fakeBoundary([OTHER]).boundary, currentRecorder)
    await decide(currentRecorder, wrapped, ORG)
    const refusing = shadow.wrapAttendanceRequestBoundaryForSessionOrgShadowV1(fakeBoundary([OTHER], { failLast: true }).boundary, currentRecorder)
    await expect(decide(currentRecorder, refusing, ORG)).rejects.toMatchObject({ status: 403 })
    await currentRecorder.whenIdleForTesting()
    await currentRecorder.flush()
    const rows = fake.rowsFor(null, DECISION).filter((row) => row.outcome === 'started')
    expect(rows.map((row: any) => row.categories).sort((a: any, b: any) => a.txn.localeCompare(b.txn))).toEqual([
      { claim: 'present', selector: 'absent', legacy: 'na', proposed: 'not_found', row: 'different', derivation: 'na', txn: 'commit' },
      { claim: 'present', selector: 'absent', legacy: 'na', proposed: 'not_found', row: 'different', derivation: 'na', txn: 'rollback' },
    ])
    expect(fake.tally(DECISION)).toMatchObject({ attempted: 2, started: 2, written: 2 })
    const sample = [...fake.samples.values()][0]
    expect(sample).toMatchObject({ target_source: 'claim', row_org_membership: 'non_member', membership_bucket: '1' })
    expect(JSON.stringify([...fake.samples.values()])).not.toContain(OTHER)
    expect(JSON.stringify([...fake.samples.values()])).not.toContain(ORG)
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
        shadow.observeAttendanceSessionOrgShadowRowV1(currentRecorder, ORG)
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
    expect(fake.rowsFor(null, DECISION).find((row) => row.outcome === 'started')!.categories).toMatchObject({ row: 'unreached', txn: 'commit' })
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

  it('two short-lived runs beating only in the same millisecond are not each other\'s successor: one interval each', () => {
    const result = shadow.evaluateAttendanceSessionOrgShadowRunsV1([run('a', T0, T0), run('b', T0, T0)], T0 + 4 * F)
    expect(result.runs).toEqual([
      expect.objectContaining({ runId: 'a', ended: true, lossMs: F, basis: 'one_interval' }),
      expect.objectContaining({ runId: 'b', ended: true, lossMs: F, basis: 'one_interval' }),
    ])
    expect(result.lossByDay).toEqual({ '2026-12-06': 2 * F })
  })

  it('a start in the same millisecond as the last beat, or two candidates tied on their start, cannot be ordered: one interval', () => {
    const sameMs = shadow.evaluateAttendanceSessionOrgShadowRunsV1([
      run('a', T0, T0 + 5 * F),
      run('b', T0 + 5 * F, T0 + 5 * F),
    ], T0 + 30 * F)
    expect(sameMs.runs.find((r: any) => r.runId === 'a')).toMatchObject({ ended: true, lossMs: F, basis: 'one_interval' })
    const tied = shadow.evaluateAttendanceSessionOrgShadowRunsV1([
      run('a', T0, T0 + 5 * F),
      run('b', T0 + 6 * F, T0 + 30 * F),
      run('c', T0 + 6 * F, T0 + 30 * F),
    ], T0 + 31 * F)
    expect(tied.runs.find((r: any) => r.runId === 'a')).toMatchObject({ ended: true, lossMs: F, basis: 'one_interval' })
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

'use strict'

const { AsyncLocalStorage } = require('node:async_hooks')
const { randomUUID } = require('node:crypto')
const {
  readAttendanceSessionOrgClaimV1,
  readAttendanceSessionOrgSelectorsV1,
} = require('./attendance-session-org.cjs')

// Attendance org isolation, slice AOI-0: shadow v2 (ADR census-and-adr v3.1, §3.5).
//
// What it answers: for every request on a wired route family, would session-org enforcement have
// answered the same way, and if not, why. It never changes a response and never adds a statement to
// a business transaction.
//
// Mode off (the default) does nothing: index.cjs builds no recorder, so there is no classification,
// no timer, no run marker and no SQL. Every entry point below takes the recorder as its first
// argument and returns at once when it is null.
//
// Shadow mode, per request (memory only, no SQL on the request path):
//   - count the request as `attempted`, then classify it into closed enums (claim, selector, today's
//     org against the claim, the answer the session leg would give, the in-transaction row and
//     derivation observations, commit or rollback);
//   - a trivial request adds one to `trivial` and ends there. A non-trivial one is deduplicated
//     BEFORE the concurrency cap on user x route family x day x fingerprint: a hit counts as
//     `deduped`; a miss with the cap full counts as `dropped` and is not remembered, so a later
//     request that day tries again; a miss under the cap counts as `started` and writes one sample
//     in its own small transaction, off the request path, ending as `written`, `failed` or
//     `abandoned`. A full dedupe set records new keys as `dropped` and stops remembering them;
//     counters keep counting. A started key stays remembered whatever its ending: a failed sample
//     is not retried the same day, since that day already fails the drop bound and a retry would
//     add load exactly when the database is failing.
// Identities, per day x route family: attempted = trivial + deduped + dropped + started, and
// started >= written + failed + abandoned; the difference is work still in flight, which each run
// reports in its heartbeat.
//
// Counters are flushed by a separate path that never competes for a sample slot: every
// FLUSH_INTERVAL_MS one transaction upserts the increments (count = count + delta, each carrying
// the day it happened on) and updates this run's heartbeat. Increments and heartbeat commit
// together; a failed flush keeps the increments in memory for the next beat. The first beat is sent
// when start() is called at the end of activation (not awaited, never thrown), so a process killed
// inside its first interval still leaves a run marker. Nothing closes a run: a run whose last beat is
// more than three intervals old is over, and evaluateAttendanceSessionOrgShadowRunsV1 charges its
// loss.
//
// Day keys are UTC dates of the database clock. To keep SQL off the request path, the recorder keeps
// the offset between the database clock and its own, refreshed by every heartbeat; before the first
// heartbeat answers, the offset is zero.
//
// In-transaction observation points (the decision and cancel adapters' row fetches, and the Lock-11
// derivation function) only write into an AsyncLocalStorage slot that the route handler opened
// around its execute() call. The slot holds values, not counts: a retried transaction passes the
// point again and the last write wins. A point reached with no slot (a route not wrapped yet, or a
// caller without an HTTP session, such as the core's cancel-round redemption) writes no sample; it
// adds one to the `no_slot` family, keyed by point x operation kind x route variant. In shadow mode
// the request boundary is wrapped so that every call carries that operation frame.
//
// Values-free: counters and samples hold closed words, bucketed counts, the caller's user id
// (samples only) and a random run id. Org ids are compared in memory and never written. Failure logs
// carry a SQLSTATE or the word UNKNOWN, nothing else.

const FLUSH_INTERVAL_MS = 60_000
const SAMPLE_CONCURRENCY_CAP = 8
const DEDUPE_CAPACITY = 20_000
const STATEMENT_TIMEOUT_MS = 4000
const SAMPLE_WATCH_MS = 5000
const ENDED_AFTER_INTERVALS = 3
const WARN_THROTTLE_WINDOW_MS = 15 * 60 * 1000

const COUNTERS_TABLE = 'attendance_session_org_shadow_counters'
const SAMPLES_TABLE = 'attendance_session_org_shadow_samples'
const RUNS_TABLE = 'attendance_session_org_shadow_runs'

const ROUTE_FAMILY_NO_SLOT = 'no_slot'
const FINGERPRINT_ALL = '*'

// The only org id this module names: the legacy shared org, to bucket "memberships other than it".
const LEGACY_SHARED_ORG = 'default'

const OUTCOMES = Object.freeze([
  'attempted', 'trivial', 'deduped', 'dropped', 'started', 'written', 'failed', 'abandoned', 'reached',
])
const CATEGORY_ORDER = Object.freeze(['claim', 'selector', 'legacy', 'proposed', 'row', 'derivation', 'txn'])

const EXPECTS_ROW = Object.freeze({ row: true, derivation: false })
const EXPECTS_DERIVATION = Object.freeze({ row: false, derivation: true })
const EXPECTS_ROW_AND_DERIVATION = Object.freeze({ row: true, derivation: true })
const EXPECTS_NOTHING = Object.freeze({ row: false, derivation: false })

const sessionOrgShadowStorage = new AsyncLocalStorage()
const activeRecorders = new Set()

function utcDayKey(ms) {
  return new Date(ms).toISOString().slice(0, 10)
}

function closedLabel(value) {
  if (value === null || value === undefined) return 'none'
  if (typeof value === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(value)) return value
  return 'other'
}

function errorCode(error) {
  return error && typeof error === 'object' && typeof error.code === 'string' && /^[0-9A-Z]{5}$/.test(error.code)
    ? error.code
    : 'UNKNOWN'
}

function membershipBucket(count) {
  if (count <= 0) return '0'
  if (count === 1) return '1'
  return '2+'
}

/**
 * Pure classification. Inputs are in-memory values only; the result is a set of closed words.
 *
 * @param {{
 *   claimOrgId: string | null,
 *   selectors: { present: boolean, values: string[] },
 *   legacy?: { orgId: string | null, rejected: boolean } | null,
 *   expects?: { row: boolean, derivation: boolean } | null,
 *   slot?: { row?: { orgId: string | null } | null, derivation?: { orgId?: string | null, rejected?: string | null } | null } | null,
 *   txn?: 'commit' | 'rollback' | null,
 * }} input
 */
function classifyAttendanceSessionOrgRequestV1(input) {
  const claim = input.claimOrgId || null
  const selectors = input.selectors || { present: false, values: [] }
  const expects = input.expects || EXPECTS_NOTHING
  const slot = input.slot || null

  let selector = 'absent'
  if (selectors.present) {
    if (selectors.values.length === 0) selector = 'blank'
    else selector = claim !== null && selectors.values.every((value) => value === claim) ? 'equal' : 'mismatch'
  }

  let legacy = 'na'
  if (input.legacy) {
    if (input.legacy.rejected) legacy = 'rejected'
    else if (claim === null) legacy = 'no_claim'
    else legacy = input.legacy.orgId === claim ? 'equal' : 'different'
  }

  let proposed = 'pass'
  if (claim === null) proposed = 'session_org_required'
  else if (selector === 'mismatch') proposed = 'not_found'

  let row = 'na'
  if (expects.row) {
    const observed = slot && slot.row ? slot.row : null
    if (!observed) row = 'unreached'
    else if (claim === null) row = 'no_claim'
    else row = observed.orgId === claim ? 'equal' : 'different'
  }

  let derivation = 'na'
  if (expects.derivation) {
    const observed = slot && slot.derivation ? slot.derivation : null
    if (!observed) derivation = 'unreached'
    else if (observed.rejected) derivation = `rejected_${closedLabel(observed.rejected)}`
    else if (claim === null) derivation = 'no_claim'
    else derivation = observed.orgId === claim ? 'equal' : 'different'
  }

  const txn = input.txn === 'commit' || input.txn === 'rollback' ? input.txn : 'na'

  const categories = { claim: claim === null ? 'absent' : 'present', selector, legacy, proposed, row, derivation, txn }
  // ADR §3.5: trivial = claim present, selector absent or equal, today's org equal to the claim,
  // and (where observed) row or derived org equal to the claim. A blank selector passes the session
  // leg, but it is not listed as trivial, so it is counted and sampled.
  const trivial = categories.claim === 'present'
    && (selector === 'absent' || selector === 'equal')
    && (legacy === 'equal' || legacy === 'na')
    && (row === 'equal' || row === 'na')
    && (derivation === 'equal' || derivation === 'na')
  return { categories, trivial, fingerprint: fingerprintOf(categories) }
}

function fingerprintOf(categories) {
  return CATEGORY_ORDER.map((key) => `${key}=${categories[key]}`).join(';')
}

/**
 * Pure tally of one route family's counter rows for one day (criterion 1 of "clean").
 *
 * @param {Array<{ outcome: string, count: number | string }>} rows
 */
function tallyAttendanceSessionOrgShadowCountersV1(rows) {
  const totals = Object.fromEntries(OUTCOMES.map((outcome) => [outcome, 0]))
  for (const row of rows) {
    if (Object.prototype.hasOwnProperty.call(totals, row.outcome)) totals[row.outcome] += Number(row.count)
  }
  const nonTrivial = totals.deduped + totals.dropped + totals.started
  const settled = totals.written + totals.failed + totals.abandoned
  return {
    ...totals,
    nonTrivial,
    settled,
    classifiedEqualsAttempted: totals.attempted === totals.trivial + nonTrivial,
    unsettled: totals.started - settled,
    dropBound: totals.dropped + totals.failed + totals.abandoned,
  }
}

/**
 * Pure loss evaluation over run markers (ADR §3.5, criterion 3).
 *
 * A run is over when its last heartbeat is more than ENDED_AFTER_INTERVALS flush intervals older
 * than the evaluation time. An ended run loses at most what it had not flushed. When a successor
 * run can be told apart in the data, the loss is the real gap (successor start minus the last
 * heartbeat); otherwise it is one flush interval. A successor is told apart only when no other run
 * was beating across the gap: with several processes beating at once, a restart cannot be
 * attributed, and one interval is charged. The loss belongs to the UTC day of the last heartbeat, so
 * a gap across midnight is charged to the earlier day.
 *
 * @param {Array<{ runId: string, startedAtMs: number, lastFlushAtMs: number, flushIntervalMs: number }>} runs
 * @param {number} evaluatedAtMs
 */
function evaluateAttendanceSessionOrgShadowRunsV1(runs, evaluatedAtMs) {
  const sorted = [...runs].sort((a, b) => a.startedAtMs - b.startedAtMs || String(a.runId).localeCompare(String(b.runId)))
  const evaluations = sorted.map((run) => {
    const ended = evaluatedAtMs - run.lastFlushAtMs > ENDED_AFTER_INTERVALS * run.flushIntervalMs
    if (!ended) return { runId: run.runId, ended: false, lossMs: 0, lossDay: null, basis: 'alive' }
    const successor = identifySuccessorRun(run, sorted)
    const lossMs = successor ? Math.max(0, successor.startedAtMs - run.lastFlushAtMs) : run.flushIntervalMs
    return {
      runId: run.runId,
      ended: true,
      lossMs,
      lossDay: utcDayKey(run.lastFlushAtMs),
      basis: successor ? 'successor_gap' : 'one_interval',
    }
  })
  const lossByDay = {}
  for (const evaluation of evaluations) {
    if (!evaluation.ended) continue
    lossByDay[evaluation.lossDay] = (lossByDay[evaluation.lossDay] || 0) + evaluation.lossMs
  }
  return { runs: evaluations, lossByDay }
}

function identifySuccessorRun(run, sortedRuns) {
  const successor = sortedRuns.find((other) => other !== run && other.startedAtMs >= run.lastFlushAtMs)
  if (!successor) return null
  const anotherBeating = sortedRuns.some((other) => other !== run && other !== successor
    && other.startedAtMs < successor.startedAtMs
    && other.lastFlushAtMs > run.lastFlushAtMs)
  return anotherBeating ? null : successor
}

const UPSERT_COUNTERS_SQL = `INSERT INTO attendance_session_org_shadow_counters
  (day, route_family, fingerprint, outcome, categories, count, updated_at)
SELECT d.day::date, d.route_family, d.fingerprint, d.outcome, d.categories, d.count, now()
  FROM jsonb_to_recordset($1::jsonb)
    AS d(day text, route_family text, fingerprint text, outcome text, categories jsonb, count bigint)
ON CONFLICT (day, route_family, fingerprint, outcome)
DO UPDATE SET count = attendance_session_org_shadow_counters.count + EXCLUDED.count, updated_at = now()`

const HEARTBEAT_SQL = `INSERT INTO attendance_session_org_shadow_runs
  (run_id, started_at, last_flush_at, flush_interval_ms, flush_count, dedupe_capacity, sample_cap, samples_in_flight)
VALUES ($1::uuid, now(), now(), $2, 1, $3, $4, $5)
ON CONFLICT (run_id)
DO UPDATE SET last_flush_at = now(), flush_count = attendance_session_org_shadow_runs.flush_count + 1,
  samples_in_flight = EXCLUDED.samples_in_flight
RETURNING (extract(epoch from now()) * 1000)::float8 AS db_now_ms`

const MEMBERSHIP_SQL = 'SELECT org_id FROM user_orgs WHERE user_id = $1 AND is_active = true'

const INSERT_SAMPLE_SQL = `INSERT INTO attendance_session_org_shadow_samples
  (day, route_family, user_id, fingerprint, categories, membership_bucket, non_shared_membership_bucket,
   target_source, row_org_membership, subject_membership, run_id)
VALUES ($1::date, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11::uuid)
ON CONFLICT (day, route_family, user_id, fingerprint) DO NOTHING`

function rowsOf(result) {
  if (Array.isArray(result)) return result
  if (result && Array.isArray(result.rows)) return result.rows
  return []
}

function orgIdsOf(result) {
  return rowsOf(result)
    .map((row) => (row ? row.org_id : null))
    .filter((orgId) => typeof orgId === 'string' && orgId.length > 0)
}

/**
 * The sample row, from the job (memory) and the membership lists read in the sample transaction.
 * No org id leaves this function: only buckets and member / non_member words.
 */
function buildSampleRow(job, actorOrgs, subjectOrgs) {
  const nonShared = actorOrgs.filter((orgId) => orgId !== LEGACY_SHARED_ORG)
  let targetSource = 'claim'
  if (!job.claimOrgId) targetSource = actorOrgs.length === 1 ? 'fallback' : 'none'
  let rowOrgMembership = 'na'
  if (typeof job.rowOrgId === 'string' && job.rowOrgId !== job.claimOrgId) {
    rowOrgMembership = actorOrgs.includes(job.rowOrgId) ? 'member' : 'non_member'
  }
  let subjectMembership = 'na'
  if (job.claimOrgId && job.derivation && (job.derivation.rejected || job.derivation.orgId !== job.claimOrgId)) {
    subjectMembership = subjectOrgs.includes(job.claimOrgId) ? 'member' : 'non_member'
  }
  return {
    membershipBucket: membershipBucket(actorOrgs.length),
    nonSharedMembershipBucket: membershipBucket(nonShared.length),
    targetSource,
    rowOrgMembership,
    subjectMembership,
  }
}

class AttendanceSessionOrgShadowRecorderV1 {
  /**
   * @param {{
   *   db: { transaction: (cb: (trx: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) => Promise<unknown> },
   *   logger?: { warn?: Function },
   *   flushIntervalMs?: number,
   *   dedupeCapacity?: number,
   *   sampleCap?: number,
   *   sampleWatchMs?: number,
   *   now?: () => number,
   * }} options
   */
  constructor(options) {
    this.db = options.db
    this.logger = options.logger || null
    this.flushIntervalMs = options.flushIntervalMs ?? FLUSH_INTERVAL_MS
    this.dedupeCapacity = options.dedupeCapacity ?? DEDUPE_CAPACITY
    this.sampleCap = options.sampleCap ?? SAMPLE_CONCURRENCY_CAP
    this.sampleWatchMs = options.sampleWatchMs ?? SAMPLE_WATCH_MS
    this.now = typeof options.now === 'function' ? options.now : Date.now
    this.runId = randomUUID()
    this.clockOffsetMs = 0
    this.deltas = new Map()
    this.dedupe = new Set()
    this.dedupeDay = null
    this.inFlight = 0
    this.idleWaiters = []
    this.timer = null
    this.started = false
    this.stopped = false
    this.flushing = null
    this.stopping = null
    this.flushCount = 0
    this.lastWarnAtByChannel = new Map()
    this.warnCount = 0
  }

  dayKeyNow() {
    return utcDayKey(this.now() + this.clockOffsetMs)
  }

  /** Sends the first beat now (not awaited, never thrown) and starts the flush timer. */
  start() {
    if (this.started || this.stopped) return
    this.started = true
    activeRecorders.add(this)
    void this.flush()
    this.timer = setInterval(() => { void this.flush() }, this.flushIntervalMs)
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref()
  }

  /**
   * Stops the timer. With `flush`, makes one best-effort flush of what is still in memory, after
   * any flush already in progress (deactivate, reactivation). A recorder that never started
   * discards its memory: it has no run marker to beat. Never rejects.
   */
  stop({ flush = true } = {}) {
    if (this.stopped) return this.stopping || Promise.resolve()
    this.stopped = true
    if (this.timer) clearInterval(this.timer)
    this.timer = null
    activeRecorders.delete(this)
    if (!this.started || !flush) {
      this.stopping = Promise.resolve()
      return this.stopping
    }
    const previous = this.flushing || Promise.resolve()
    this.stopping = previous.then(() => this.flush({ final: true })).then(() => undefined, () => undefined)
    return this.stopping
  }

  /**
   * One flush: the counter increments and this run's heartbeat in ONE transaction. Never rejects.
   * A call while a flush is in progress shares it.
   */
  flush({ final = false } = {}) {
    if (this.flushing) return this.flushing
    if (this.stopped && !final) return Promise.resolve({ ok: false, skipped: true })
    const work = this.runFlush()
    this.flushing = work
    const clear = () => {
      if (this.flushing === work) this.flushing = null
    }
    work.then(clear, clear)
    return work
  }

  async runFlush() {
    const pending = this.deltas
    this.deltas = new Map()
    try {
      const rows = [...pending.values()].map((delta) => ({
        day: delta.day,
        route_family: delta.routeFamily,
        fingerprint: delta.fingerprint,
        outcome: delta.outcome,
        categories: delta.categories,
        count: delta.count,
      }))
      const localBefore = this.now()
      let dbNowMs = null
      await this.db.transaction(async (trx) => {
        await trx.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`)
        if (rows.length > 0) await trx.query(UPSERT_COUNTERS_SQL, [JSON.stringify(rows)])
        const beat = rowsOf(await trx.query(HEARTBEAT_SQL, [
          this.runId, this.flushIntervalMs, this.dedupeCapacity, this.sampleCap, this.inFlight,
        ]))
        dbNowMs = beat.length > 0 ? Number(beat[0].db_now_ms) : null
      })
      if (Number.isFinite(dbNowMs)) this.clockOffsetMs = dbNowMs - Math.round((localBefore + this.now()) / 2)
      this.flushCount += 1
      return { ok: true }
    } catch (error) {
      for (const delta of pending.values()) {
        this.addDelta(delta.day, delta.routeFamily, delta.fingerprint, delta.outcome, delta.categories, delta.count)
      }
      this.warn('flush', 'Attendance session-org shadow flush failed; increments kept for the next beat', error)
      return { ok: false }
    }
  }

  addDelta(day, routeFamily, fingerprint, outcome, categories, count = 1) {
    const key = `${day}\u0000${routeFamily}\u0000${fingerprint}\u0000${outcome}`
    const existing = this.deltas.get(key)
    if (existing) existing.count += count
    else this.deltas.set(key, { day, routeFamily, fingerprint, outcome, categories, count })
  }

  warn(channel, message, error) {
    try {
      const now = this.now()
      const last = this.lastWarnAtByChannel.get(channel)
      if (last !== undefined && now - last < WARN_THROTTLE_WINDOW_MS) return
      this.lastWarnAtByChannel.set(channel, now)
      this.warnCount += 1
      if (this.logger && typeof this.logger.warn === 'function') this.logger.warn(message, { code: errorCode(error) })
    } catch {
      // A logger failure must never reach a request or the activation.
    }
  }

  /** A route without an in-transaction observation point (punch). */
  observeRoute({ routeFamily, req, userId, legacyOrgId, legacyRejected }) {
    try {
      this.record({
        routeFamily,
        req,
        userId,
        legacy: { orgId: typeof legacyOrgId === 'string' ? legacyOrgId : null, rejected: legacyRejected === true },
        expects: EXPECTS_NOTHING,
        slot: null,
        txn: null,
      })
    } catch (error) {
      this.warn('observe', 'Attendance session-org shadow observation failed', error)
    }
  }

  /** Runs `fn` (the route's execute call) inside a fresh slot and records the request when it ends. */
  async runSlotted(context, fn) {
    const slot = { row: null, derivation: null }
    const outer = sessionOrgShadowStorage.getStore()
    let txn = 'rollback'
    try {
      const value = await sessionOrgShadowStorage.run({ slot, frame: outer ? outer.frame : null }, fn)
      txn = 'commit'
      return value
    } finally {
      try {
        this.record({
          routeFamily: context.routeFamily,
          req: context.req,
          userId: context.userId,
          legacy: null,
          expects: context.expects || EXPECTS_NOTHING,
          slot,
          txn,
        })
      } catch (error) {
        this.warn('observe', 'Attendance session-org shadow observation failed', error)
      }
    }
  }

  /** In-transaction observation point: memory only, never throws into the business transaction. */
  observePoint(point, value) {
    try {
      const store = sessionOrgShadowStorage.getStore()
      if (store && store.slot) {
        store.slot[point] = value
        return
      }
      const frame = store && store.frame ? store.frame : null
      const operationKind = frame ? frame.operationKind : 'unframed'
      const routeVariant = frame ? frame.routeVariant : 'unframed'
      this.addDelta(
        this.dayKeyNow(),
        ROUTE_FAMILY_NO_SLOT,
        `point=${point};operation_kind=${operationKind};route_variant=${routeVariant}`,
        'reached',
        { point, operation_kind: operationKind, route_variant: routeVariant },
      )
    } catch (error) {
      this.warn('observe', 'Attendance session-org shadow observation failed', error)
    }
  }

  record({ routeFamily, req, userId, legacy, expects, slot, txn }) {
    // Classify first, then count: nothing below can throw, so `attempted` and the outcome it splits
    // into are always added together.
    const claimOrgId = readAttendanceSessionOrgClaimV1(req)
    const selectors = readAttendanceSessionOrgSelectorsV1(req)
    const { categories, trivial, fingerprint } = classifyAttendanceSessionOrgRequestV1({
      claimOrgId, selectors, legacy, expects, slot, txn,
    })
    const day = this.dayKeyNow()
    this.addDelta(day, routeFamily, FINGERPRINT_ALL, 'attempted', {})
    if (trivial) {
      this.addDelta(day, routeFamily, fingerprint, 'trivial', categories)
      return
    }
    if (this.dedupeDay !== day) {
      this.dedupe.clear()
      this.dedupeDay = day
    }
    const user = typeof userId === 'string' && userId.length > 0 ? userId : null
    const dedupeKey = `${user}\u0000${routeFamily}\u0000${day}\u0000${fingerprint}`
    if (this.dedupe.has(dedupeKey)) {
      this.addDelta(day, routeFamily, fingerprint, 'deduped', categories)
      return
    }
    if (user === null || this.stopped || this.dedupe.size >= this.dedupeCapacity || this.inFlight >= this.sampleCap) {
      this.addDelta(day, routeFamily, fingerprint, 'dropped', categories)
      return
    }
    this.dedupe.add(dedupeKey)
    this.addDelta(day, routeFamily, fingerprint, 'started', categories)
    this.startSample({
      day,
      routeFamily,
      fingerprint,
      categories,
      userId: user,
      claimOrgId,
      rowOrgId: slot && slot.row ? slot.row.orgId : null,
      derivation: slot && slot.derivation ? slot.derivation : null,
    })
  }

  startSample(job) {
    this.inFlight += 1
    let settled = false
    const finish = (outcome) => {
      if (settled) return
      settled = true
      this.addDelta(job.day, job.routeFamily, job.fingerprint, outcome, job.categories)
    }
    const watch = setTimeout(() => {
      finish('abandoned')
      this.warn('sample_abandoned', 'Attendance session-org shadow sample not settled in time; counted as abandoned')
    }, this.sampleWatchMs)
    if (watch && typeof watch.unref === 'function') watch.unref()
    const release = () => {
      clearTimeout(watch)
      this.inFlight = Math.max(0, this.inFlight - 1)
      if (this.inFlight === 0) {
        const waiters = this.idleWaiters
        this.idleWaiters = []
        for (const resolve of waiters) resolve()
      }
    }
    this.writeSample(job).then(
      () => finish('written'),
      (error) => {
        finish('failed')
        this.warn('sample', 'Attendance session-org shadow sample write failed', error)
      },
    ).then(release, release)
  }

  async writeSample(job) {
    await this.db.transaction(async (trx) => {
      await trx.query(`SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`)
      const actorOrgs = orgIdsOf(await trx.query(MEMBERSHIP_SQL, [job.userId]))
      const subjectId = job.derivation && typeof job.derivation.subjectUserId === 'string'
        ? job.derivation.subjectUserId
        : null
      const subjectOrgs = subjectId && subjectId !== job.userId
        ? orgIdsOf(await trx.query(MEMBERSHIP_SQL, [subjectId]))
        : actorOrgs
      const sample = buildSampleRow(job, actorOrgs, subjectOrgs)
      await trx.query(INSERT_SAMPLE_SQL, [
        job.day,
        job.routeFamily,
        job.userId,
        job.fingerprint,
        JSON.stringify(job.categories),
        sample.membershipBucket,
        sample.nonSharedMembershipBucket,
        sample.targetSource,
        sample.rowOrgMembership,
        sample.subjectMembership,
        this.runId,
      ])
    })
  }

  whenIdleForTesting() {
    if (this.inFlight <= 0) return Promise.resolve()
    return new Promise((resolve) => { this.idleWaiters.push(resolve) })
  }

  snapshotForTesting() {
    return {
      runId: this.runId,
      inFlight: this.inFlight,
      dedupeSize: this.dedupe.size,
      flushCount: this.flushCount,
      warnCount: this.warnCount,
      started: this.started,
      stopped: this.stopped,
      timerActive: this.timer !== null,
      deltas: [...this.deltas.values()].map((delta) => ({ ...delta, categories: { ...delta.categories } })),
    }
  }
}

/** Builds the recorder for one shadow-mode activation. index.cjs calls this only in shadow mode. */
function createAttendanceSessionOrgShadowRecorderV1(options) {
  return new AttendanceSessionOrgShadowRecorderV1(options)
}

/** Route handler wrap around execute(). With no recorder (mode off) it is exactly `fn()`. */
function runAttendanceSessionOrgShadowSlotV1(recorder, context, fn) {
  if (!recorder) return fn()
  return recorder.runSlotted(context, fn)
}

/** A route without an in-transaction point (punch). With no recorder it does nothing. */
function observeAttendanceSessionOrgShadowRouteV1(recorder, observation) {
  if (!recorder) return
  recorder.observeRoute(observation)
}

/** Row observation point (T1r): the org column of the request row the adapter just fetched. */
function observeAttendanceSessionOrgShadowRowV1(recorder, rowOrgId) {
  if (!recorder) return
  recorder.observePoint('row', { orgId: typeof rowOrgId === 'string' ? rowOrgId : null })
}

/**
 * Lock-11 observation point, inside the shared derivation function: the derived org, or the closed
 * reason the derivation was refused, and the subject it was derived for (memory only).
 */
function observeAttendanceSessionOrgShadowDerivationV1(recorder, { orgId = null, rejected = null, subjectUserId = null } = {}) {
  if (!recorder) return
  recorder.observePoint('derivation', {
    orgId: typeof orgId === 'string' ? orgId : null,
    rejected: rejected ? closedLabel(rejected) : null,
    subjectUserId: typeof subjectUserId === 'string' ? subjectUserId : null,
  })
}

/**
 * Shadow mode only: a boundary whose execute() and executeInExternalTransaction() run inside an
 * operation frame (kind x route variant), so a point reached without a slot can be counted by both.
 * The frame keeps any slot the caller opened. With no recorder it returns the boundary itself.
 */
function wrapAttendanceRequestBoundaryForSessionOrgShadowV1(boundary, recorder) {
  if (!boundary || !recorder) return boundary
  const framed = (method) => (input) => {
    const outer = sessionOrgShadowStorage.getStore()
    const frame = {
      operationKind: closedLabel(input && input.kind),
      routeVariant: closedLabel(input && input.routeVariant),
    }
    return sessionOrgShadowStorage.run({ slot: outer ? outer.slot : null, frame }, () => method.call(boundary, input))
  }
  const wrapped = { ...boundary }
  if (typeof boundary.execute === 'function') wrapped.execute = framed(boundary.execute)
  if (typeof boundary.executeInExternalTransaction === 'function') {
    wrapped.executeInExternalTransaction = framed(boundary.executeInExternalTransaction)
  }
  return Object.freeze(wrapped)
}

/** Test-only: recorders started and not yet stopped in this process. */
function getActiveSessionOrgShadowRecordersForTestingV1() {
  return [...activeRecorders]
}

module.exports = {
  FLUSH_INTERVAL_MS,
  SAMPLE_CONCURRENCY_CAP,
  DEDUPE_CAPACITY,
  STATEMENT_TIMEOUT_MS,
  SAMPLE_WATCH_MS,
  ENDED_AFTER_INTERVALS,
  WARN_THROTTLE_WINDOW_MS,
  COUNTERS_TABLE,
  SAMPLES_TABLE,
  RUNS_TABLE,
  ROUTE_FAMILY_NO_SLOT,
  FINGERPRINT_ALL,
  OUTCOMES,
  CATEGORY_ORDER,
  EXPECTS_ROW,
  EXPECTS_DERIVATION,
  EXPECTS_ROW_AND_DERIVATION,
  EXPECTS_NOTHING,
  UPSERT_COUNTERS_SQL,
  HEARTBEAT_SQL,
  MEMBERSHIP_SQL,
  INSERT_SAMPLE_SQL,
  utcDayKey,
  classifyAttendanceSessionOrgRequestV1,
  tallyAttendanceSessionOrgShadowCountersV1,
  evaluateAttendanceSessionOrgShadowRunsV1,
  buildSampleRow,
  createAttendanceSessionOrgShadowRecorderV1,
  runAttendanceSessionOrgShadowSlotV1,
  observeAttendanceSessionOrgShadowRouteV1,
  observeAttendanceSessionOrgShadowRowV1,
  observeAttendanceSessionOrgShadowDerivationV1,
  wrapAttendanceRequestBoundaryForSessionOrgShadowV1,
  getActiveSessionOrgShadowRecordersForTestingV1,
}

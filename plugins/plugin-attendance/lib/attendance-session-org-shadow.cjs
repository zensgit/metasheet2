'use strict'

const { AsyncLocalStorage } = require('node:async_hooks')
const { createHmac, randomBytes, randomUUID } = require('node:crypto')
const {
  readAttendanceSessionOrgClaimV1,
  readAttendanceSessionOrgSelectorsV1,
} = require('./attendance-session-org.cjs')

// Attendance org isolation, slice AOI-0: shadow v2 (ADR census-and-adr v3.1, §3.5; round-2 review H2-H9).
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
//     org against the claim, the answer enforcement would give, the in-transaction row and derivation
//     observations, and how the transaction ended: commit, rollback, or never started);
//   - a trivial request adds one to `trivial` and ends there. A non-trivial one is deduplicated
//     BEFORE the concurrency cap on user x route family x day x fingerprint x relation (below): a hit
//     counts as `deduped`; a miss with the cap full, or with the pool short of spare connections,
//     counts as `dropped` and is not remembered, so a later request that day tries again; a miss under
//     the cap counts as `started` and writes one sample in its own small transaction, off the request
//     path. A full dedupe set records new keys as `dropped` and stops remembering them; counters keep
//     counting. A started key stays remembered whatever its ending: a failed sample is not retried the
//     same day, since that day already fails the drop bound and a retry would add load exactly when
//     the database is failing.
//   - A started sample ends as exactly one of: `written` (its transaction committed and inserted its
//     row), `duplicate` (it committed, but the table already held a row with the same day, route
//     family, user, fingerprint and membership words, so ON CONFLICT DO NOTHING inserted nothing),
//     `failed` (its transaction threw) or `abandoned` (it had not settled SAMPLE_WATCH_MS after it
//     started, whatever it did afterwards). The ending is counted only when the sample's transaction
//     has released its connection, in the same synchronous step that takes it out of the in-flight
//     counts, so a sample is either in flight or settled, never both. `written` is the number of rows
//     inserted within the watch time; `duplicate` the ones the unique index absorbed (ADR F5 ruling:
//     samples explain categories, they are not a per-relation census).
//   - The relation is a keyed hash, kept in memory only, of the row org the request touched (when it
//     differs from the claim) and of the Lock-11 subject together with the claim (when the derivation
//     differs or was refused; the subject's membership word is computed against the claim, so one
//     subject under two claims is two relations). Two decisions by one approver on rows of two
//     different orgs therefore get two samples, and the sample says, for each, whether the approver is
//     a member of that row org. The key is random per recorder and never leaves the process, so the
//     hash cannot be turned back into an org id; it is never written. The samples table is unique on
//     the closed membership words instead.
// Identities, per day x route family, exact in every batch a heartbeat commits:
//     attempted = trivial + deduped + dropped + started
//     started   = written + duplicate + failed + abandoned + in flight
// where "in flight" is the sum, over the runs, of the per day x route family counts each run's last
// heartbeat carries (samples_in_flight_keys), frozen in the same synchronous step as that heartbeat's
// counter batch. An ended run's in-flight samples stay unsettled for good; the identity still holds,
// through its last heartbeat.
//
// Pre-execute exits (decision route): an authenticated request that passes the org decision point
// but never reaches execute() (the business-trip scope refusal, an unavailable boundary, a throw
// before execute) is recorded once, at the handler boundary, with txn=refused_pre_txn. Unauthenticated
// requests (401) and invalid payloads (400) exit before that point and are not recorded (ADR departure
// 9).
//
// Counters and the run marker. Every FLUSH_INTERVAL_MS one transaction (a beat) upserts the increments
// (count = count + delta, each carrying the day it happened on, in key order) and updates this run's
// marker. Increments and marker commit together. The batch is frozen inside that transaction,
// synchronously once its first statement has answered, together with the in-flight counts. Each
// non-empty batch carries a per-run sequence number, and the run row keeps the last sequence applied:
// the increments are applied only when the sequence advances, so a COMMIT that succeeded but whose
// acknowledgement was lost is not applied twice. A batch whose transaction failed is kept, unchanged,
// and replayed alone at the next beat; newer increments wait for the beat after it. The marker
// records, on the database clock:
//   - started_at: when this recorder was built (its activation). The first durable beat writes it as
//     now(), the start of that beat's transaction, minus the local time from the activation to the
//     moment the transaction's first statement had answered (round-3 ruling I3). That moment comes after
//     the transaction's start, so started_at is never later than the activation, even when earlier beats
//     were skipped or failed. The wait for a connection lies before the transaction's start, inside the
//     gap. What makes started_at earlier than the activation is bounded by the time from the
//     transaction's start to that answer being seen (BEGIN and the first SET, which no timeout here
//     bounds); it only enlarges the charge. The same pairing gives drained_through below;
//   - first_flush_at: the first durable beat's transaction start. Until that transaction commits the
//     run has no marker: had it been killed, no row would show it. The evaluator charges the gap from
//     started_at to first_flush_at as loss (ADR H2(b)); it ends at the transaction's start, not at the
//     COMMIT that makes the marker visible;
//   - last_flush_at: the last durable beat (liveness only);
//   - drained_through: the time through which every increment of this run is durable. It is now()
//     minus the local time since the batch's coverage point (the freeze, or the oldest increment still
//     held back from the batches: requests waiting for their day, and overflow), measured once the
//     transaction's first statement has answered, so it is never later than the truth. A replayed batch
//     keeps its own coverage point: a retry never moves coverage past increments still in memory;
//   - beats_missed: how many beats so far were skipped (no pool headroom), failed, or found the
//     previous beat still running. It is written by the next durable beat. The evaluator does not read
//     it: beats missed after the last durable beat leave no trace, so every ended run without an
//     identified successor is treated alike (round-3 ruling I2(a)).
// The first beat is sent when start() is called at the end of activation (not awaited, never thrown),
// so a process killed inside its first interval still leaves a run marker. Nothing closes a run: a run
// whose last beat is more than three intervals old is over. evaluateAttendanceSessionOrgShadowRunsV1
// charges its loss from drained_through to its identified successor's start, split over the UTC days
// the gap overlaps; with no identified successor it charges nothing and marks every day of the run's
// uncertain span ineligible instead. It gives every day of its window an explicit verdict.
//
// Pool safety: the recorder shares the plugin's connection pool with business work, so it never waits
// for a connection behind it. Before opening a sample or a flush transaction it reads the pool's
// occupancy (the core's database.poolHeadroom(), no SQL) in the same synchronous step as the
// transaction call; with a waiter queued, any occupancy field unreadable, or fewer than
// POOL_RESERVE_CONNECTIONS spare connections left after its own, it does not open one: a sample is
// counted as dropped, a beat is skipped (and counted in beats_missed) and its increments wait for the
// next one. Without the accessor nothing is opened at all (fail closed). Independently of headroom,
// shadow work in the whole process (every recorder of every loaded copy of this module together, e.g.
// an old one still flushing during a reactivation or a plugin reload) holds at most
// SHADOW_CONNECTION_CAP connections: SAMPLE_CONCURRENCY_CAP for samples and one kept for the beat, so
// samples can never starve the heartbeat. A sample past its watch time keeps its slot until its
// transaction has released the connection. On a reload, the new recorder's first beat can find the old
// one's final flush holding the beat's connection: it is skipped (counted in beats_missed), and the new
// run has no marker until its next beat; its start gap is charged up to then.
// What bounds the hold: every shadow transaction first sets a statement timeout (STATEMENT_TIMEOUT_MS)
// and a lock timeout (LOCK_TIMEOUT_MS). They bound each statement after the first SET, one at a time,
// not the transaction. After BEGIN and the first SET, a sample transaction runs at most four
// statements (the second SET, the actor's and the subject's membership reads, the insert), and so
// does a beat (the second SET, the sequence read FOR UPDATE, the counters upsert, the marker upsert);
// then COMMIT. Worst case, a shadow transaction holds its connection for 4 x STATEMENT_TIMEOUT_MS =
// 16 s of bounded statement time, plus what no timeout here bounds: BEGIN, the first SET, COMMIT, the
// network round trips, and a dead socket, which keeps the connection until the operating system gives
// the TCP connection up. With both shadow connections held, the business pool is short of two
// connections for that long. What remains of the burst race: the headroom check is a snapshot, so
// more than POOL_RESERVE_CONNECTIONS business checkouts arriving right after it can find up to
// SHADOW_CONNECTION_CAP connections taken by shadow work, each for at most that bound.
//
// Day keys are UTC dates of the database clock. To keep SQL off the request path, the recorder keeps
// the offset between the database clock and its own, refreshed by every heartbeat. Until the first
// heartbeat answers the offset is unknown: requests and points reached before then are classified at
// once, but their day (and with it dedupe and sampling) is settled only when that heartbeat answers,
// with the measured offset. Past PENDING_CAPACITY such requests are counted without a sample
// (dropped, or trivial), per key and per local UTC day, with each bucket's local time range. At
// calibration a bucket maps to one database day, exactly, or, when a database midnight falls inside
// its range (only requests within the clock offset of a local midnight), to two adjacent days: one
// count goes on the later day and the rest on the earlier one. Which requests sit on which side is
// then approximate, but each of the two days gets at least one (the earliest is on the earlier day,
// the latest on the later), so a non-trivial bucket fails the drop bound (criterion 2) on every day
// it touches, and a trivial one moves only between two adjacent days, with its `attempted` twin, so the
// identities still hold on each. There are at most as many buckets per key as local days the
// uncalibrated window spans.
//
// In-transaction observation points (the decision and cancel adapters' row fetches, and the Lock-11
// derivation function) only write into an AsyncLocalStorage slot that the route handler opened
// around its execute() call. The slot holds values, not counts: a retried transaction passes the
// point again and the last write wins. Every transaction attempt starts by clearing the slot. In
// shadow mode the request boundary is built with the core's attempt hook (onTransactionAttemptStart),
// which the core runner calls before each attempt's first statement, so also for an attempt that fails
// at BEGIN or set_config and never reaches an adapter; and every adapter's prepareIdentity, which the
// core calls first in the body, clears it too. An attempt that ends early (a replay returned before
// the adapter, a failure before the body) is therefore recorded as unreached, never with a value an
// earlier rolled-back attempt saw. A point reached with no slot (a route not wrapped yet, or a caller
// without an HTTP session, such as the core's cancel-round redemption) writes no sample; it adds one to
// the `no_slot` family, keyed by point x operation kind x route variant. In shadow mode the request
// boundary is wrapped so that every call carries that operation frame.
//
// Ended runs with no identified successor (round-3 ruling I2(a)): beats skipped or failed after a
// run's last durable beat leave no durable trace, so such a run is never charged a bounded loss. It is
// uncertain: every UTC day from its drained_through to the next start of any run after its last durable
// beat (or, when none, to the evaluation time) is ineligible as clean-day evidence, and no interval is
// charged. Clean-day evidence is positive (I2(d)): the evaluator gives every day of its window a
// verdict, and a day is eligible only when its whole 24 hours are covered by durable run intervals and
// charged gaps and no uncertain span touches it, so a day no run reached never reads as clean.
// Live runs (round-4 ruling J6): a run still beating may hold, in memory only, increments it observed
// after its drained_through, and it can die before a beat drains them. So a day is eligible only when
// every run alive at the evaluation time has drained through the end of that day; until then the day
// is provisional, not eligible, and a later evaluation judges it again.
//
// Known limits (recorded, not fixed):
//   - A reload whose new run was activated at or before the old run's final beat (the old recorder's
//     last flush landing after the new one was built) leaves the old run without an identified
//     successor: it is uncertain until some run starts after that beat, or up to the evaluation time.
//   - A COMMIT whose outcome is uncertain is rethrown by the core runner (marked), so the request is
//     recorded as txn=rollback although it may have committed. Only the txn word is affected; the
//     criteria count commit and rollback alike.
//   - Local durations come from the wall clock (the injectable `now`): a clock step during a beat moves
//     started_at and drained_through by that step.
//   - The clock offset that sets day keys pairs the database's now() with the midpoint of the local
//     readings before the beat's transaction was asked for and after its first statement answered, so
//     a slow checkout moves the offset by up to half the wait: a request within that much of a UTC
//     midnight can be counted on the neighbouring day.
//
// Values-free: counters and samples hold closed words, bucketed counts, the caller's user id
// (samples only) and a random run id. Org ids are compared in memory and never written. Failure logs
// carry a SQLSTATE or the word UNKNOWN, nothing else.

const FLUSH_INTERVAL_MS = 60_000
// At most two connections in shadow work at once, whatever the pool's headroom: one for samples and
// one kept for the beat, so a slow sample can never stop the heartbeat.
const SHADOW_CONNECTION_CAP = 2
const FLUSH_CONNECTIONS = 1
const SAMPLE_CONCURRENCY_CAP = SHADOW_CONNECTION_CAP - FLUSH_CONNECTIONS
const DEDUPE_CAPACITY = 20_000
const PENDING_CAPACITY = 1000
const STATEMENT_TIMEOUT_MS = 4000
const LOCK_TIMEOUT_MS = 1000
const POOL_RESERVE_CONNECTIONS = 2
const SAMPLE_WATCH_MS = 5000
const ENDED_AFTER_INTERVALS = 3
const WARN_THROTTLE_WINDOW_MS = 15 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000

const COUNTERS_TABLE = 'attendance_session_org_shadow_counters'
const SAMPLES_TABLE = 'attendance_session_org_shadow_samples'
const RUNS_TABLE = 'attendance_session_org_shadow_runs'

const ROUTE_FAMILY_NO_SLOT = 'no_slot'
const RULE_BORROW_CALL_SITES = new Set([
  'scheduled-report', 'work-context', 'effective-calendar', 'work-prefetch',
  'planned-minutes', 'scheduled-minutes', 'live-punch', 'shadow-thresholds',
  'auto-absence', 'request-snapshot', 'rule-facts', 'import-calendar',
  'import-commit', 'request-decision', 'default-rule-display', 'rule-set-preview', 'import-preview',
])
const FINGERPRINT_ALL = '*'
const TXN_REFUSED_PRE_TXN = 'refused_pre_txn'
const TXN_WORDS = Object.freeze(['commit', 'rollback', TXN_REFUSED_PRE_TXN])

// The only org id this module names: the legacy shared org, to bucket "memberships other than it".
const LEGACY_SHARED_ORG = 'default'

const OUTCOMES = Object.freeze([
  'attempted', 'trivial', 'deduped', 'dropped', 'started', 'written', 'duplicate', 'failed', 'abandoned', 'reached',
])
const CATEGORY_ORDER = Object.freeze(['claim', 'selector', 'legacy', 'proposed', 'row', 'derivation', 'txn'])

const EXPECTS_ROW = Object.freeze({ row: true, derivation: false })
const EXPECTS_DERIVATION = Object.freeze({ row: false, derivation: true })
const EXPECTS_ROW_AND_DERIVATION = Object.freeze({ row: true, derivation: true })
const EXPECTS_NOTHING = Object.freeze({ row: false, derivation: false })

const sessionOrgShadowStorage = new AsyncLocalStorage()
const activeRecorders = new Set()
// Shadow connections in use in this process, across recorders and across every loaded copy of this
// module (round-3 ruling I5): a reactivation can overlap an old recorder's final flush with the new
// one's first beat, and a plugin reload evicts the module and loads a fresh copy while the old copy's
// recorder may still hold a sample or be flushing, so a tally kept in the module would restart at
// zero. The tally lives on globalThis under a registered symbol: at most SAMPLE_CONCURRENCY_CAP samples
// and FLUSH_CONNECTIONS beats, so at most SHADOW_CONNECTION_CAP connections, whichever copy holds
// them. It is made on the first permit check (mode off, which builds no recorder, never makes one).
// A permit is given back only once its transaction has settled, after its connection went back to the
// pool. A value of any other shape under the key counts as full: nothing is opened.
const SHADOW_PERMITS_KEY = Symbol.for('metasheet.attendance.sessionOrgShadow.permits')

function shadowConnectionPermits() {
  if (globalThis[SHADOW_PERMITS_KEY] === undefined) globalThis[SHADOW_PERMITS_KEY] = { samples: 0, flushes: 0 }
  const permits = globalThis[SHADOW_PERMITS_KEY]
  const readable = permits !== null && typeof permits === 'object'
    && Number.isSafeInteger(permits.samples) && permits.samples >= 0
    && Number.isSafeInteger(permits.flushes) && permits.flushes >= 0
  return readable ? permits : null
}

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
 * `proposed` is the answer session-org enforcement would give (ADR §3.5 拟定状态码), decided after the
 * in-transaction observations, in the session leg's own order: no claim -> session_org_required
 * (403); a selector that differs from the claim -> not_found (404); a request row of another org ->
 * not_found (404, ADR §2.2); a derived org other than the claim, or a refused derivation ->
 * subject_check: enforcement passes the claim to Lock-11, which answers 422
 * APPROVAL_ORG_SELECTOR_NOT_PERMITTED unless the subject is an active member of the session org (ADR
 * §2.3); only the sample's subject_membership says which. Otherwise pass.
 *
 * @param {{
 *   claimOrgId: string | null,
 *   selectors: { present: boolean, values: string[] },
 *   legacy?: { orgId: string | null, rejected?: boolean, mustMatchClaim?: boolean } | null,
 *   ignoreSelectorMismatch?: boolean,
 *   expects?: { row: boolean, derivation: boolean } | null,
 *   slot?: { row?: { orgId: string | null } | null, derivation?: { orgId?: string | null, rejected?: string | null } | null } | null,
 *   txn?: 'commit' | 'rollback' | 'refused_pre_txn' | null,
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

  // Dispatch authorizes a scheduler in its existing group scope before the Lock-11 handoff.
  const groupScopeMismatch = input.legacy?.mustMatchClaim === true && legacy === 'different'
  let proposed = 'pass'
  if (claim === null) proposed = 'session_org_required'
  else if ((selector === 'mismatch' && !input.ignoreSelectorMismatch) || row === 'different' || groupScopeMismatch) proposed = 'not_found'
  else if (derivation === 'different' || derivation.startsWith('rejected_')) proposed = 'subject_check'

  const txn = TXN_WORDS.includes(input.txn) ? input.txn : 'na'

  const categories = { claim: claim === null ? 'absent' : 'present', selector, legacy, proposed, row, derivation, txn }
  if (slot?.row?.applicant) {
    categories.applicant = slot.row.applicant
    categories.actor_posture = slot.actorPosture || 'unreached'
    categories.w4_posture = slot.w4Posture || 'unreached'
  }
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
  const keys = categories.applicant ? [...CATEGORY_ORDER, 'applicant', 'actor_posture', 'w4_posture'] : CATEGORY_ORDER
  return keys.map((key) => `${key}=${categories[key]}`).join(';')
}

/**
 * Pure tally of one route family's counter rows for one day (criterion 1 of "clean"). `inFlight` is
 * what the runs' last heartbeats report in flight for that day and family
 * (inFlightOfAttendanceSessionOrgShadowRunsV1); with it the third identity is checked exactly.
 *
 * @param {Array<{ outcome: string, count: number | string }>} rows
 * @param {number} [inFlight]
 */
function tallyAttendanceSessionOrgShadowCountersV1(rows, inFlight = 0) {
  const totals = Object.fromEntries(OUTCOMES.map((outcome) => [outcome, 0]))
  for (const row of rows) {
    if (Object.prototype.hasOwnProperty.call(totals, row.outcome)) totals[row.outcome] += Number(row.count)
  }
  const nonTrivial = totals.deduped + totals.dropped + totals.started
  const settled = totals.written + totals.duplicate + totals.failed + totals.abandoned
  return {
    ...totals,
    nonTrivial,
    settled,
    inFlight,
    classifiedEqualsAttempted: totals.attempted === totals.trivial + nonTrivial,
    unsettled: totals.started - settled,
    startedEqualsSettledPlusInFlight: totals.started === settled + inFlight,
    dropBound: totals.dropped + totals.failed + totals.abandoned,
  }
}

/**
 * Pure: the samples the runs' last heartbeats report in flight for one UTC day and route family.
 *
 * @param {Array<{ samples_in_flight_keys?: unknown }>} runRows
 * @param {string} day
 * @param {string} routeFamily
 */
function inFlightOfAttendanceSessionOrgShadowRunsV1(runRows, day, routeFamily) {
  let total = 0
  for (const run of runRows) {
    let keys = run ? run.samples_in_flight_keys : null
    if (typeof keys === 'string') {
      try {
        keys = JSON.parse(keys)
      } catch {
        keys = null
      }
    }
    if (!Array.isArray(keys)) continue
    for (const entry of keys) {
      if (entry && entry.day === day && entry.route_family === routeFamily) total += Number(entry.count) || 0
    }
  }
  return total
}

/**
 * Pure loss and coverage evaluation over run markers (ADR §3.5, criterion 3; round-2 review H2, H3;
 * round-3 ruling I2).
 *
 * Times are milliseconds on the database clock, and every interval is half-open, [from, to). A run is
 * over when its last durable beat is more than ENDED_AFTER_INTERVALS flush intervals older than the
 * evaluation time. Each run contributes:
 *   - its durable interval, [first_flush_at, drained_through), with drained_through capped at its last
 *     durable beat: every increment it observed in that interval is durable;
 *   - its start gap, [started_at, first_flush_at): the time it ran without a marker (ADR H2(b)),
 *     charged whether the run is alive or ended;
 *   - once ended, what it held in memory after drained_through, by one of two bases:
 *       successor_gap: a later run can be told apart as this run's restart, and the gap
 *         [drained_through, successor's started_at) is charged. Told apart means unique in both
 *         directions: the successor is the one run that started strictly after this run's last beat
 *         and before any other (a tie on the start cannot be ordered); this run is the one ended run
 *         whose last beat is the latest before the successor's start (two ended runs tied there would
 *         claim the same successor); and no other run was beating across the gap (with several
 *         processes beating at once, a new run may be an added process, not a restart). The successor
 *         filter and the predecessor bound are deliberately redundant: each alone refuses a run that
 *         started in the very millisecond of this run's last beat.
 *       uncertain: no such successor. Beats skipped or failed after the last durable beat leave no
 *         trace, so the death cannot be bounded and nothing is charged. The run's uncertain span runs
 *         from drained_through to the earliest start of any run that started after its last durable
 *         beat or, when none did, to the evaluation time, whatever beats_missed says (I2(a)).
 * A run is charged the union of its start gap and its successor gap, so no time is charged twice to one
 * run (I2(c)). The charge is split over the UTC days it overlaps, by the time on each (I2(b));
 * lossByDay adds the runs' splits up.
 *
 * `days` holds an explicit verdict for every UTC day of the window, from the day of
 * options.windowStartMs (else of the earliest run start, else of the evaluation time; never later than
 * the evaluation day) through the evaluation day:
 * { day, covered, lossMs, ineligible, provisional, eligible } (I2(d), round-4 ruling J6).
 *   - covered: the day's 24 hours lie wholly inside the union, over every run, of durable intervals and
 *     charged gaps, cut at the evaluation time. An alive run covers up to its drained_through only, so
 *     the evaluation day is never covered, and a day no run reached is not covered;
 *   - lossMs: the day's share of the runs' charges;
 *   - ineligible: an uncertain span overlaps the day;
 *   - provisional: some run still alive at the evaluation time has a drained_through earlier than the
 *     day's end (J6). Such a run may hold increments of that day in memory only, and may die before a
 *     beat drains them, so the day is not eligible yet; a later evaluation judges it again (once the run
 *     drains past the day's end, or once it has ended and its tail is charged or uncertain). Each run
 *     lists the days it holds this way in provisionalDays, from the day of its drained_through through
 *     the evaluation day; an ended run holds none;
 *   - eligible: covered, not ineligible and not provisional. It says the day is accounted for, not that
 *     it was clean: a day that was wholly charged (mode off between two runs, say) is eligible with
 *     86,400,000 ms lost. The loss budget and the day's counters (criteria 1 and 2) are the caller's to
 *     check. A day missing from `days` is outside the window and never eligible.
 * With several processes, coverage is the union of their runs, so a day counts as covered when some run
 * covered each instant of it; a process that never landed a marker is not seen.
 *
 * @param {Array<{ runId: string, startedAtMs: number, firstFlushAtMs: number, lastFlushAtMs: number,
 *   drainedThroughMs: number, beatsMissed: number, flushIntervalMs: number }>} runs
 * @param {number} evaluatedAtMs
 * @param {{ windowStartMs?: number }} [options]
 */
function evaluateAttendanceSessionOrgShadowRunsV1(runs, evaluatedAtMs, options = {}) {
  if (!Number.isFinite(evaluatedAtMs)) throw new TypeError('evaluation time is not a number')
  for (const run of runs) {
    if (!Number.isFinite(run.startedAtMs) || !Number.isFinite(run.lastFlushAtMs)) {
      throw new TypeError('run marker without a readable start or last beat')
    }
  }
  const sorted = [...runs].sort((a, b) => a.startedAtMs - b.startedAtMs || String(a.runId).localeCompare(String(b.runId)))
  const isEnded = (run) => evaluatedAtMs - run.lastFlushAtMs > ENDED_AFTER_INTERVALS * run.flushIntervalMs
  const covering = []
  const lossByDay = {}
  const ineligible = new Set()
  const provisional = new Set()
  // The drained-through time of every run still alive at the evaluation time (round-4 ruling J6).
  const aliveDrainedMs = []
  const evaluations = sorted.map((run) => {
    // Without a readable first beat, the whole span up to the last beat counts as unmarked.
    const firstFlush = Math.max(run.startedAtMs, Number.isFinite(run.firstFlushAtMs) ? run.firstFlushAtMs : run.lastFlushAtMs)
    // Coverage never runs past the last durable beat; a marker without a drained time covers nothing.
    const drained = Math.max(run.startedAtMs,
      Math.min(Number.isFinite(run.drainedThroughMs) ? run.drainedThroughMs : run.startedAtMs, run.lastFlushAtMs))
    const startGap = [run.startedAtMs, firstFlush]
    const ended = isEnded(run)
    let basis = 'alive'
    let successorGap = null
    let uncertain = null
    if (ended) {
      const successor = identifySuccessorRun(run, sorted, isEnded)
      if (successor) {
        basis = 'successor_gap'
        successorGap = [drained, successor.startedAtMs]
      } else {
        basis = 'uncertain'
        const laterStarts = sorted.filter((other) => other !== run && other.startedAtMs > run.lastFlushAtMs)
          .map((other) => other.startedAtMs)
        const end = laterStarts.length > 0 ? Math.min(evaluatedAtMs, ...laterStarts) : evaluatedAtMs
        uncertain = [drained, Math.max(drained, end)]
      }
    }
    const charged = unionOfIntervals(successorGap ? [startGap, successorGap] : [startGap])
    const chargedByDay = splitIntervalsByUtcDay(charged)
    for (const [day, ms] of Object.entries(chargedByDay)) lossByDay[day] = (lossByDay[day] || 0) + ms
    covering.push([firstFlush, drained], ...charged)
    const ineligibleDays = uncertain ? utcDaysOverlapped(uncertain[0], uncertain[1]) : []
    for (const day of ineligibleDays) ineligible.add(day)
    // An alive run may still hold, in memory only, increments from after its drained_through; it can
    // die before a beat drains them. Every day it has not drained through to the end stays provisional.
    const provisionalDays = ended ? [] : utcDaysFromThrough(drained, Math.max(drained, evaluatedAtMs))
    if (!ended) aliveDrainedMs.push(drained)
    for (const day of provisionalDays) provisional.add(day)
    return {
      runId: run.runId,
      ended,
      basis,
      startLossMs: firstFlush - run.startedAtMs,
      lossMs: successorGap ? successorGap[1] - successorGap[0] : 0,
      chargedMs: charged.reduce((total, [from, to]) => total + (to - from), 0),
      chargedByDay,
      uncertainFromMs: uncertain ? uncertain[0] : null,
      uncertainToMs: uncertain ? uncertain[1] : null,
      ineligibleDays,
      provisionalDays,
    }
  })
  const covered = unionOfIntervals(covering.map(([from, to]) => [from, Math.min(to, evaluatedAtMs)]))
  const requestedStart = Number.isFinite(options && options.windowStartMs) ? options.windowStartMs
    : (sorted.length > 0 ? sorted[0].startedAtMs : evaluatedAtMs)
  const days = []
  for (let dayStart = utcDayStartMs(Math.min(requestedStart, evaluatedAtMs)); dayStart <= evaluatedAtMs; dayStart += DAY_MS) {
    const day = utcDayKey(dayStart)
    const isCovered = covered.some(([from, to]) => from <= dayStart && to >= dayStart + DAY_MS)
    const isIneligible = ineligible.has(day)
    const isProvisional = aliveDrainedMs.some((drainedMs) => drainedMs < dayStart + DAY_MS)
    days.push({
      day,
      covered: isCovered,
      lossMs: lossByDay[day] || 0,
      ineligible: isIneligible,
      provisional: isProvisional,
      eligible: isCovered && !isIneligible && !isProvisional,
    })
  }
  return { runs: evaluations, lossByDay, ineligibleDays: [...ineligible].sort(), provisionalDays: [...provisional].sort(), days }
}

function utcDayStartMs(ms) {
  return Math.floor(ms / DAY_MS) * DAY_MS
}

/** The UTC days from the day of fromMs through the day of throughMs, both included. */
function utcDaysFromThrough(fromMs, throughMs) {
  const days = []
  for (let dayStart = utcDayStartMs(fromMs); dayStart <= throughMs; dayStart += DAY_MS) days.push(utcDayKey(dayStart))
  return days
}

/** The non-empty half-open intervals, sorted and merged where they overlap or touch. */
function unionOfIntervals(intervals) {
  const merged = []
  for (const [from, to] of intervals.filter(([from, to]) => to > from).sort((a, b) => a[0] - b[0])) {
    const last = merged[merged.length - 1]
    if (last && from <= last[1]) last[1] = Math.max(last[1], to)
    else merged.push([from, to])
  }
  return merged
}

/** Milliseconds of the (disjoint) intervals on each UTC day they overlap. */
function splitIntervalsByUtcDay(intervals) {
  const byDay = {}
  for (const [from, to] of intervals) {
    for (let cursor = from; cursor < to;) {
      const end = Math.min(to, utcDayStartMs(cursor) + DAY_MS)
      const day = utcDayKey(cursor)
      byDay[day] = (byDay[day] || 0) + (end - cursor)
      cursor = end
    }
  }
  return byDay
}

/** The UTC days the half-open span overlaps; an empty span, the day of its instant. */
function utcDaysOverlapped(fromMs, toMs) {
  const days = []
  for (let dayStart = utcDayStartMs(fromMs); ; dayStart += DAY_MS) {
    days.push(utcDayKey(dayStart))
    if (dayStart + DAY_MS >= toMs) return days
  }
}

function identifySuccessorRun(run, sortedRuns, isEnded) {
  // This run's side: the one run that started strictly after its last beat, before any other.
  const later = sortedRuns.filter((other) => other !== run && other.startedAtMs > run.lastFlushAtMs)
  if (later.length === 0) return null
  const successor = later[0]
  if (later.length > 1 && later[1].startedAtMs === successor.startedAtMs) return null
  // The successor's side: this run is the one ended run whose last beat is the latest before it started.
  const predecessors = sortedRuns.filter((other) => other !== successor && isEnded(other)
    && other.lastFlushAtMs < successor.startedAtMs)
  const latest = Math.max(...predecessors.map((other) => other.lastFlushAtMs))
  const atLatest = predecessors.filter((other) => other.lastFlushAtMs === latest)
  if (atLatest.length !== 1 || atLatest[0] !== run) return null
  // Nobody else beating across the gap.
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
 ORDER BY d.day COLLATE "C", d.route_family COLLATE "C", d.fingerprint COLLATE "C", d.outcome COLLATE "C"
ON CONFLICT (day, route_family, fingerprint, outcome)
DO UPDATE SET count = attendance_session_org_shadow_counters.count + EXCLUDED.count, updated_at = now()`

const LAST_APPLIED_SEQ_SQL = `SELECT last_applied_seq FROM attendance_session_org_shadow_runs
 WHERE run_id = $1::uuid FOR UPDATE`

// $2: local ms from the activation, and $3: local ms from the batch's coverage point, each to the moment
// the transaction's first statement had answered. now() is the transaction's start, no later than that
// moment, so now() - $2 is never later than the activation and now() - $3 never later than the coverage
// point. $2 >= 0 keeps started_at <= first_flush_at.
const HEARTBEAT_SQL = `INSERT INTO attendance_session_org_shadow_runs
  (run_id, started_at, first_flush_at, last_flush_at, drained_through, flush_interval_ms, flush_count, beats_missed,
   dedupe_capacity, sample_cap, samples_in_flight, samples_in_flight_keys, last_applied_seq)
VALUES ($1::uuid, now() - $2::float8 * interval '1 millisecond', now(), now(), now() - $3::float8 * interval '1 millisecond',
  $4, 1, $5, $6, $7, $8, $9::jsonb, $10)
ON CONFLICT (run_id)
DO UPDATE SET last_flush_at = now(), flush_count = attendance_session_org_shadow_runs.flush_count + 1,
  drained_through = GREATEST(attendance_session_org_shadow_runs.drained_through, EXCLUDED.drained_through),
  beats_missed = GREATEST(attendance_session_org_shadow_runs.beats_missed, EXCLUDED.beats_missed),
  samples_in_flight = EXCLUDED.samples_in_flight,
  samples_in_flight_keys = EXCLUDED.samples_in_flight_keys,
  last_applied_seq = GREATEST(attendance_session_org_shadow_runs.last_applied_seq, EXCLUDED.last_applied_seq)
RETURNING (extract(epoch from now()) * 1000)::float8 AS db_now_ms`

const MEMBERSHIP_SQL = 'SELECT org_id FROM user_orgs WHERE user_id = $1 AND is_active = true'

const INSERT_SAMPLE_SQL = `INSERT INTO attendance_session_org_shadow_samples
  (day, route_family, user_id, fingerprint, categories, membership_bucket, non_shared_membership_bucket,
   target_source, row_org_membership, subject_membership, run_id)
VALUES ($1::date, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, $11::uuid)
ON CONFLICT (day, route_family, user_id, fingerprint, row_org_membership, subject_membership) DO NOTHING
RETURNING true AS inserted`

const SET_STATEMENT_TIMEOUT_SQL = `SET LOCAL statement_timeout = '${STATEMENT_TIMEOUT_MS}ms'`
const SET_LOCK_TIMEOUT_SQL = `SET LOCAL lock_timeout = '${LOCK_TIMEOUT_MS}ms'`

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

function compareCounterRows(a, b) {
  for (const key of ['day', 'route_family', 'fingerprint', 'outcome']) {
    if (a[key] < b[key]) return -1
    if (a[key] > b[key]) return 1
  }
  return 0
}

function compareInFlightKeys(a, b) {
  for (const key of ['day', 'route_family']) {
    if (a[key] < b[key]) return -1
    if (a[key] > b[key]) return 1
  }
  return 0
}

/**
 * Pool occupancy check, pure. True when a background transaction may take a connection now: nobody
 * is waiting for one, and after it takes one at least POOL_RESERVE_CONNECTIONS stay free for business
 * work (idle ones plus those the pool may still open). Anything unreadable (a missing field, null, a
 * non-number) is false.
 *
 * @param {{ total?: number | null, idle?: number | null, waiting?: number | null, max?: number | null } | null | undefined} stats
 */
function hasAttendanceSessionOrgShadowPoolHeadroomV1(stats) {
  if (!stats || typeof stats !== 'object') return false
  const { total, idle, waiting, max } = stats
  if (![total, idle, waiting, max].every((value) => typeof value === 'number' && Number.isFinite(value))) return false
  if (waiting > 0) return false
  const spare = idle + Math.max(0, max - total)
  return spare - 1 >= POOL_RESERVE_CONNECTIONS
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
   *   db: {
   *     transaction: (cb: (trx: { query: (sql: string, params?: unknown[]) => Promise<unknown> }) => Promise<unknown>) => Promise<unknown>,
   *     poolHeadroom?: () => { total: number | null, idle: number | null, waiting: number | null, max: number | null },
   *   },
   *   logger?: { warn?: Function },
   *   flushIntervalMs?: number,
   *   dedupeCapacity?: number,
   *   sampleCap?: number,
   *   sampleWatchMs?: number,
   *   pendingCapacity?: number,
   *   now?: () => number,
   * }} options
   */
  constructor(options) {
    this.db = options.db
    this.logger = options.logger || null
    this.flushIntervalMs = options.flushIntervalMs ?? FLUSH_INTERVAL_MS
    this.dedupeCapacity = options.dedupeCapacity ?? DEDUPE_CAPACITY
    // Never above SAMPLE_CONCURRENCY_CAP: the beat keeps its own connection (SHADOW_CONNECTION_CAP).
    this.sampleCap = Math.max(0, Math.min(options.sampleCap ?? SAMPLE_CONCURRENCY_CAP, SAMPLE_CONCURRENCY_CAP))
    this.sampleWatchMs = options.sampleWatchMs ?? SAMPLE_WATCH_MS
    this.pendingCapacity = options.pendingCapacity ?? PENDING_CAPACITY
    this.now = typeof options.now === 'function' ? options.now : Date.now
    this.runId = randomUUID()
    this.relationKey = randomBytes(32)
    // The activation: the earliest instant this recorder can observe anything (local clock).
    this.activatedAtLocalMs = this.now()
    this.clockOffsetMs = 0
    this.calibrated = false
    this.pending = []
    this.overflow = new Map()
    this.deltas = new Map()
    this.inDoubt = null
    this.lastSeq = 0
    this.beatsMissed = 0
    this.dedupe = new Set()
    this.dedupeDay = null
    this.inFlight = 0
    this.inFlightByKey = new Map()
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

  dayKeyAt(localMs) {
    return utcDayKey(localMs + this.clockOffsetMs)
  }

  dayKeyNow() {
    return this.dayKeyAt(this.now())
  }

  /** Reads the pool occupancy through the core accessor. No SQL; anything unreadable is "no". */
  hasPoolHeadroom() {
    let stats = null
    try {
      stats = this.db && typeof this.db.poolHeadroom === 'function' ? this.db.poolHeadroom() : null
    } catch {
      stats = null
    }
    return hasAttendanceSessionOrgShadowPoolHeadroomV1(stats)
  }

  /** Sends the first beat now (not awaited, never thrown) and starts the flush timer. */
  start() {
    if (this.started || this.stopped) return
    this.started = true
    activeRecorders.add(this)
    void this.beat()
    this.timer = setInterval(() => { void this.beat() }, this.flushIntervalMs)
    if (this.timer && typeof this.timer.unref === 'function') this.timer.unref()
  }

  /** One scheduled beat. A beat that finds the previous one still running is counted as missed. */
  beat() {
    if (this.flushing) {
      this.beatsMissed += 1
      return this.flushing
    }
    return this.flush()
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
    const work = this.runFlush(final)
    this.flushing = work
    const clear = () => {
      if (this.flushing === work) this.flushing = null
    }
    work.then(clear, clear)
    return work
  }

  async runFlush(final) {
    const first = await this.flushOnce()
    // A final flush that settled the pending requests (first answer) or resolved a kept batch still
    // holds increments: one more pass sends them.
    if (final && first.ok && this.deltas.size > 0) return this.flushOnce()
    return first
  }

  async flushOnce() {
    try {
      const permits = shadowConnectionPermits()
      if (!permits || permits.flushes >= FLUSH_CONNECTIONS) {
        this.beatsMissed += 1
        this.warn('flush_cap', 'Attendance session-org shadow beat skipped: another shadow beat holds the flush connection')
        return { ok: false, skipped: 'cap' }
      }
      if (!this.hasPoolHeadroom()) {
        this.beatsMissed += 1
        this.warn('flush_pool', 'Attendance session-org shadow beat skipped: no spare pool connection; increments kept for the next beat')
        return { ok: false, skipped: 'pool' }
      }
      // A kept batch is replayed alone and unchanged: its rows, sequence, in-flight counts and
      // coverage point. New increments wait for the beat after it.
      let batch = this.inDoubt
      const localBefore = this.now()
      let markLocal = localBefore
      let dbNowMs = null
      permits.flushes += 1
      try {
        await this.db.transaction(async (trx) => {
          await trx.query(SET_STATEMENT_TIMEOUT_SQL)
          // The transaction has begun and answered its first statement: the database's now() (the
          // transaction start) is no later than this instant.
          markLocal = this.now()
          if (!batch) batch = this.freezeBatch(markLocal)
          await trx.query(SET_LOCK_TIMEOUT_SQL)
          if (batch.rows.length > 0) {
            const applied = rowsOf(await trx.query(LAST_APPLIED_SEQ_SQL, [this.runId]))
            const lastApplied = applied.length > 0 ? Number(applied[0].last_applied_seq) : 0
            if (batch.seq > lastApplied) await trx.query(UPSERT_COUNTERS_SQL, [JSON.stringify(batch.rows)])
          }
          const beat = rowsOf(await trx.query(HEARTBEAT_SQL, [
            this.runId,
            Math.max(0, markLocal - this.activatedAtLocalMs),
            Math.max(0, markLocal - batch.coverageLocalMs),
            this.flushIntervalMs,
            this.beatsMissed,
            this.dedupeCapacity,
            this.sampleCap,
            batch.inFlight,
            JSON.stringify(batch.inFlightKeys),
            batch.seq,
          ]))
          dbNowMs = beat.length > 0 ? Number(beat[0].db_now_ms) : null
        })
      } catch (error) {
        if (batch && batch.rows.length > 0) this.inDoubt = batch
        this.beatsMissed += 1
        this.warn('flush', 'Attendance session-org shadow flush failed; increments kept for the next beat', error)
        return { ok: false }
      } finally {
        permits.flushes = Math.max(0, permits.flushes - 1)
      }
      this.inDoubt = null
      if (Number.isFinite(dbNowMs)) {
        this.clockOffsetMs = dbNowMs - Math.round((localBefore + markLocal) / 2)
        if (!this.calibrated) {
          this.calibrated = true
          this.settlePending()
        }
      }
      this.flushCount += 1
      return { ok: true }
    } catch (error) {
      this.beatsMissed += 1
      this.warn('flush', 'Attendance session-org shadow flush failed; increments kept for the next beat', error)
      return { ok: false }
    }
  }

  /**
   * The batch one beat sends, frozen in ONE synchronous step: every increment settled so far, in key
   * order, with the in-flight counts of this instant and its coverage point (this instant, or the
   * oldest increment still held back from the batches).
   */
  freezeBatch(markLocal) {
    const rows = [...this.deltas.values()].map((delta) => ({
      day: delta.day,
      route_family: delta.routeFamily,
      fingerprint: delta.fingerprint,
      outcome: delta.outcome,
      categories: delta.categories,
      count: delta.count,
    })).sort(compareCounterRows)
    const seq = rows.length > 0 ? this.lastSeq + 1 : 0
    if (rows.length > 0) this.lastSeq = seq
    this.deltas = new Map()
    const inFlightKeys = [...this.inFlightByKey.values()]
      .map((entry) => ({ day: entry.day, route_family: entry.routeFamily, count: entry.count }))
      .sort(compareInFlightKeys)
    return { seq, rows, inFlight: this.inFlight, inFlightKeys, coverageLocalMs: Math.min(markLocal, this.oldestHeldLocalMs()) }
  }

  /** The local time of the oldest increment held back from the batches (waiting for its day). */
  oldestHeldLocalMs() {
    let oldest = Infinity
    for (const item of this.pending) if (item.localMs < oldest) oldest = item.localMs
    for (const bucket of this.overflow.values()) if (bucket.minLocalMs < oldest) oldest = bucket.minLocalMs
    return oldest
  }

  addDelta(day, routeFamily, fingerprint, outcome, categories, count = 1) {
    const key = `${day}\u0000${routeFamily}\u0000${fingerprint}\u0000${outcome}`
    const existing = this.deltas.get(key)
    if (existing) existing.count += count
    else this.deltas.set(key, { day, routeFamily, fingerprint, outcome, categories, count })
  }

  /** Before the first heartbeat answers: keep the item with its local time; the day comes later. */
  defer(item) {
    if (this.pending.length < this.pendingCapacity) {
      this.pending.push(item)
      return
    }
    // Over capacity: count without a sample, per key and per local UTC day, with each bucket's local
    // time range.
    const counted = item.kind === 'record'
      ? { routeFamily: item.observation.routeFamily, fingerprint: item.observation.fingerprint,
        outcome: item.observation.trivial ? 'trivial' : 'dropped', categories: item.observation.categories, withAttempted: true }
      : { routeFamily: item.routeFamily, fingerprint: item.fingerprint, outcome: item.outcome, categories: item.categories, withAttempted: false }
    const localDay = utcDayKey(item.localMs)
    const key = `${counted.routeFamily}\u0000${counted.fingerprint}\u0000${counted.outcome}\u0000${counted.withAttempted}\u0000${localDay}`
    const existing = this.overflow.get(key)
    if (existing) {
      existing.count += 1
      existing.minLocalMs = Math.min(existing.minLocalMs, item.localMs)
      existing.maxLocalMs = Math.max(existing.maxLocalMs, item.localMs)
    } else {
      this.overflow.set(key, { ...counted, count: 1, minLocalMs: item.localMs, maxLocalMs: item.localMs })
    }
  }

  /** The first heartbeat answered: settle what waited, in arrival order, on its calibrated day. */
  settlePending() {
    const pending = this.pending
    const overflow = this.overflow
    this.pending = []
    this.overflow = new Map()
    for (const item of pending) {
      try {
        const day = this.dayKeyAt(item.localMs)
        if (item.kind === 'record') this.settleRecord(item.observation, day)
        else this.addDelta(day, item.routeFamily, item.fingerprint, item.outcome, item.categories)
      } catch (error) {
        this.warn('observe', 'Attendance session-org shadow observation failed', error)
      }
    }
    for (const entry of overflow.values()) {
      // A bucket spans less than one local day, so it touches at most two database days.
      const low = this.dayKeyAt(entry.minLocalMs)
      const high = this.dayKeyAt(entry.maxLocalMs)
      const shares = low === high ? [[low, entry.count]] : [[low, entry.count - 1], [high, 1]]
      for (const [day, count] of shares) {
        if (count <= 0) continue
        if (entry.withAttempted) this.addDelta(day, entry.routeFamily, FINGERPRINT_ALL, 'attempted', {}, count)
        this.addDelta(day, entry.routeFamily, entry.fingerprint, entry.outcome, entry.categories, count)
      }
    }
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

  /** A route without an in-transaction observation point. */
  observeRoute({ routeFamily, req, userId, legacyOrgId, legacyRejected, ignoreSelectorMismatch }) {
    try {
      this.record({
        routeFamily,
        req,
        userId,
        legacy: { orgId: typeof legacyOrgId === 'string' ? legacyOrgId : null, rejected: legacyRejected === true },
        ignoreSelectorMismatch,
        expects: EXPECTS_NOTHING,
        slot: null,
        txn: null,
      })
    } catch (error) {
      this.warn('observe', 'Attendance session-org shadow observation failed', error)
    }
  }

  /**
   * Runs a route handler inside a request scope. If the handler armed the scope (it passed the org
   * decision point with an authenticated caller) and never opened a slot, the request is recorded
   * once, here, as refused before its transaction.
   */
  async runRequestScope(fn) {
    const scope = { armed: null, entered: false }
    const outer = sessionOrgShadowStorage.getStore()
    try {
      return await sessionOrgShadowStorage.run({ slot: null, frame: outer ? outer.frame : null, request: scope }, fn)
    } finally {
      if (scope.armed && !scope.entered) {
        try {
          this.record({ ...scope.armed, slot: null, txn: TXN_REFUSED_PRE_TXN })
        } catch (error) {
          this.warn('observe', 'Attendance session-org shadow observation failed', error)
        }
      }
    }
  }

  /** The handler passed its org decision point with an authenticated caller. Memory only. */
  arm({ routeFamily, req, userId, expects, legacy = null }) {
    try {
      const store = sessionOrgShadowStorage.getStore()
      if (store && store.request && !store.request.armed) {
        store.request.armed = { routeFamily, req, userId, legacy, expects: expects || EXPECTS_NOTHING }
      }
    } catch (error) {
      this.warn('observe', 'Attendance session-org shadow observation failed', error)
    }
  }

  /** Runs `fn` (the route's execute call) inside a fresh slot and records the request when it ends. */
  async runSlotted(context, fn) {
    const slot = { row: null, derivation: null }
    const outer = sessionOrgShadowStorage.getStore()
    if (outer && outer.request) outer.request.entered = true
    let txn = 'rollback'
    try {
      const value = await sessionOrgShadowStorage.run({ slot, frame: outer ? outer.frame : null, request: null }, fn)
      txn = 'commit'
      return value
    } finally {
      try {
        this.record({
          routeFamily: context.routeFamily,
          req: context.req,
          userId: context.userId,
          legacy: context.legacy || null,
          expects: context.expects || EXPECTS_NOTHING,
          slot,
          txn,
        })
      } catch (error) {
        this.warn('observe', 'Attendance session-org shadow observation failed', error)
      }
    }
  }

  /**
   * The start of one transaction attempt (the core's attempt hook, before the attempt's first
   * statement; and adapter prepareIdentity, first in the body): forget earlier attempts' values.
   */
  beginAttempt() {
    try {
      const store = sessionOrgShadowStorage.getStore()
      if (store && store.slot) {
        store.slot.row = null
        store.slot.derivation = null
        store.slot.actorPosture = null
        store.slot.w4Posture = null
      }
    } catch (error) {
      this.warn('observe', 'Attendance session-org shadow observation failed', error)
    }
  }

  observePosture(key, value) {
    const slot = sessionOrgShadowStorage.getStore()?.slot
    if (slot) slot[key] = value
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
      this.countReached(ROUTE_FAMILY_NO_SLOT,
        `point=${point};operation_kind=${operationKind};route_variant=${routeVariant}`,
        { point, operation_kind: operationKind, route_variant: routeVariant })
    } catch (error) {
      this.warn('observe', 'Attendance session-org shadow observation failed', error)
    }
  }

  observeRuleBorrow(callSite) {
    const site = RULE_BORROW_CALL_SITES.has(callSite) ? callSite : 'unknown'
    this.countReached('default_rule_borrow', `call_site=${site}`, { call_site: site })
  }

  observeReportRuleSkip() {
    this.countReached('default_rule_required', 'call_site=scheduled-report', { call_site: 'scheduled-report' })
  }

  countReached(routeFamily, fingerprint, categories) {
    try {
      const localMs = this.now()
      if (!this.calibrated) {
        this.defer({ kind: 'increment', localMs, routeFamily, fingerprint, outcome: 'reached', categories })
        return
      }
      this.addDelta(this.dayKeyAt(localMs), routeFamily, fingerprint, 'reached', categories)
    } catch (error) {
      this.warn('observe', 'Attendance session-org shadow observation failed', error)
    }
  }

  record({ routeFamily, req, userId, legacy, expects, slot, txn, ignoreSelectorMismatch }) {
    // Classify first, at once (the request object is not kept); then count. Nothing below can throw,
    // so `attempted` and the outcome it splits into are always added together.
    const claimOrgId = readAttendanceSessionOrgClaimV1(req)
    const selectors = readAttendanceSessionOrgSelectorsV1(req)
    const { categories, trivial, fingerprint } = classifyAttendanceSessionOrgRequestV1({
      claimOrgId, selectors, legacy, expects, slot, txn, ignoreSelectorMismatch,
    })
    const observation = {
      routeFamily,
      categories,
      trivial,
      fingerprint,
      userId: typeof userId === 'string' && userId.length > 0 ? userId : null,
      claimOrgId,
      rowOrgId: slot && slot.row ? slot.row.orgId : null,
      derivation: slot && slot.derivation ? { ...slot.derivation } : null,
    }
    const localMs = this.now()
    if (!this.calibrated) {
      this.defer({ kind: 'record', localMs, observation })
      return
    }
    this.settleRecord(observation, this.dayKeyAt(localMs))
  }

  /** The keyed, in-memory-only hash of the orgs and subject a sample's membership words depend on. */
  relationOf({ claimOrgId, rowOrgId, derivation }) {
    const parts = []
    if (typeof rowOrgId === 'string' && rowOrgId !== claimOrgId) parts.push(`row\u0000${rowOrgId}`)
    if (claimOrgId && derivation && (derivation.rejected || derivation.orgId !== claimOrgId)
      && typeof derivation.subjectUserId === 'string') {
      // The subject's membership word is computed against the claim, so the claim is part of it.
      parts.push(`subject\u0000${derivation.subjectUserId}\u0000claim\u0000${claimOrgId}`)
    }
    if (parts.length === 0) return ''
    return createHmac('sha256', this.relationKey).update(parts.join('\u0001')).digest('base64url').slice(0, 22)
  }

  settleRecord(observation, day) {
    const { routeFamily, categories, trivial, fingerprint, userId } = observation
    this.addDelta(day, routeFamily, FINGERPRINT_ALL, 'attempted', {})
    if (trivial) {
      this.addDelta(day, routeFamily, fingerprint, 'trivial', categories)
      return
    }
    if (this.dedupeDay !== day) {
      this.dedupe.clear()
      this.dedupeDay = day
    }
    const dedupeKey = `${userId}\u0000${routeFamily}\u0000${day}\u0000${fingerprint}\u0000${this.relationOf(observation)}`
    if (this.dedupe.has(dedupeKey)) {
      this.addDelta(day, routeFamily, fingerprint, 'deduped', categories)
      return
    }
    // The pool check and the sample's transaction call run in this same synchronous step.
    const permits = shadowConnectionPermits()
    if (userId === null || this.stopped || this.dedupe.size >= this.dedupeCapacity || this.inFlight >= this.sampleCap
      || !permits || permits.samples >= SAMPLE_CONCURRENCY_CAP || !this.hasPoolHeadroom()) {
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
      userId,
      claimOrgId: observation.claimOrgId,
      rowOrgId: observation.rowOrgId,
      derivation: observation.derivation,
    }, permits)
  }

  startSample(job, permits) {
    const key = `${job.day}\u0000${job.routeFamily}`
    permits.samples += 1
    this.inFlight += 1
    const entry = this.inFlightByKey.get(key)
    if (entry) entry.count += 1
    else this.inFlightByKey.set(key, { day: job.day, routeFamily: job.routeFamily, count: 1 })
    let overdue = false
    const watch = setTimeout(() => {
      overdue = true
      this.warn('sample_abandoned', 'Attendance session-org shadow sample not settled in time; counted as abandoned when it ends')
    }, this.sampleWatchMs)
    if (watch && typeof watch.unref === 'function') watch.unref()
    // ONE synchronous step: the ending, the in-flight count and the per-key in-flight count move
    // together, so a batch frozen at any instant sees started = settled + in flight exactly. It runs
    // once the sample's transaction has settled, i.e. after the connection went back to the pool.
    const settle = (ending) => {
      clearTimeout(watch)
      this.addDelta(job.day, job.routeFamily, job.fingerprint, overdue ? 'abandoned' : ending, job.categories)
      permits.samples = Math.max(0, permits.samples - 1)
      this.inFlight = Math.max(0, this.inFlight - 1)
      const left = this.inFlightByKey.get(key)
      if (left) {
        left.count -= 1
        if (left.count <= 0) this.inFlightByKey.delete(key)
      }
      if (this.inFlight === 0) {
        const waiters = this.idleWaiters
        this.idleWaiters = []
        for (const resolve of waiters) resolve()
      }
    }
    this.writeSample(job).then(
      (inserted) => settle(inserted ? 'written' : 'duplicate'),
      (error) => {
        this.warn('sample', 'Attendance session-org shadow sample write failed', error)
        settle('failed')
      },
    )
  }

  /** Resolves true when the row was inserted, false when the unique index already held one. */
  async writeSample(job) {
    let inserted = false
    await this.db.transaction(async (trx) => {
      await trx.query(SET_STATEMENT_TIMEOUT_SQL)
      await trx.query(SET_LOCK_TIMEOUT_SQL)
      const actorOrgs = orgIdsOf(await trx.query(MEMBERSHIP_SQL, [job.userId]))
      const subjectId = job.derivation && typeof job.derivation.subjectUserId === 'string'
        ? job.derivation.subjectUserId
        : null
      const subjectOrgs = subjectId && subjectId !== job.userId
        ? orgIdsOf(await trx.query(MEMBERSHIP_SQL, [subjectId]))
        : actorOrgs
      const sample = buildSampleRow(job, actorOrgs, subjectOrgs)
      const returned = rowsOf(await trx.query(INSERT_SAMPLE_SQL, [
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
      ]))
      inserted = returned.length > 0
    })
    return inserted
  }

  whenIdleForTesting() {
    if (this.inFlight <= 0) return Promise.resolve()
    return new Promise((resolve) => { this.idleWaiters.push(resolve) })
  }

  snapshotForTesting() {
    return {
      runId: this.runId,
      inFlight: this.inFlight,
      inFlightKeys: [...this.inFlightByKey.values()].map((entry) => ({ ...entry })),
      dedupeSize: this.dedupe.size,
      flushCount: this.flushCount,
      beatsMissed: this.beatsMissed,
      warnCount: this.warnCount,
      started: this.started,
      stopped: this.stopped,
      calibrated: this.calibrated,
      pending: this.pending.length,
      overflow: [...this.overflow.values()].reduce((sum, entry) => sum + entry.count, 0),
      overflowBuckets: this.overflow.size,
      inDoubtSeq: this.inDoubt ? this.inDoubt.seq : null,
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

/**
 * Route registration wrap around a whole handler, for pre-execute exits. With no recorder (mode off)
 * it is exactly `fn()`.
 */
function runAttendanceSessionOrgShadowRequestScopeV1(recorder, fn) {
  if (!recorder) return fn()
  return recorder.runRequestScope(fn)
}

/** The handler's org decision point, passed by an authenticated caller. With no recorder it does nothing. */
function armAttendanceSessionOrgShadowRequestV1(recorder, context) {
  if (!recorder) return
  recorder.arm(context)
}

/** A route without an in-transaction point. With no recorder it does nothing. */
function observeAttendanceSessionOrgShadowRouteV1(recorder, observation) {
  if (!recorder) return
  recorder.observeRoute(observation)
}

/** Row observation point (T1r): the org column of the request row the adapter just fetched. */
function observeAttendanceSessionOrgShadowRowV1(recorder, rowOrgId, applicantId, actorId) {
  if (!recorder) return
  recorder.observePoint('row', {
    orgId: typeof rowOrgId === 'string' ? rowOrgId : null,
    applicant: typeof actorId === 'string' ? (applicantId === actorId ? 'self' : 'other') : null,
  })
}

function observeAttendanceSessionOrgShadowActorV1(recorder, posture) {
  if (!recorder) return
  if (['self', 'platform_admin', 'attendance_admin', 'operator'].includes(posture)) {
    recorder.observePosture('actorPosture', posture)
  }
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
 * Shadow mode only: the request adapters handed to the core boundary, each with prepareIdentity
 * wrapped so that it first clears the request's slot. The core calls prepareIdentity first in the
 * body of every transaction attempt, before its replay preflight. With no recorder it returns the
 * adapters object itself, unchanged.
 */
function wrapAttendanceRequestAdaptersForSessionOrgShadowV1(adapters, recorder) {
  if (!adapters || !recorder) return adapters
  const wrapped = {}
  for (const [kind, adapter] of Object.entries(adapters)) {
    if (!adapter || typeof adapter.prepareIdentity !== 'function') {
      wrapped[kind] = adapter
      continue
    }
    const prepareIdentity = adapter.prepareIdentity
    wrapped[kind] = Object.freeze({
      ...adapter,
      ...(kind === 'request_create' ? {} : {
        observeFreshWritePosture(posture) {
          if (posture === 'legacy_projection_only') recorder.observePosture('w4Posture', 'legacy')
          else if (posture === 'shadow' || posture === 'authoritative') recorder.observePosture('w4Posture', 'canonical')
        },
      }),
      prepareIdentity: function prepareIdentityAfterSessionOrgShadowAttemptReset(...args) {
        recorder.beginAttempt()
        return prepareIdentity.apply(adapter, args)
      },
    })
  }
  return Object.freeze(wrapped)
}

/**
 * The config index.cjs hands to the core's createRequestOperationBoundary. With no recorder (mode
 * off) it is exactly `{ adapters }`, the object the core received before AOI-0. In shadow mode: the
 * adapters with prepareIdentity wrapped, and the core's attempt hook, which clears the request's
 * slot at the start of every transaction attempt, before the attempt's first statement, so an
 * attempt that fails at BEGIN or set_config cannot leave an earlier attempt's value in the slot.
 */
function attendanceRequestBoundaryConfigForSessionOrgShadowV1(adapters, recorder) {
  if (!recorder) return { adapters }
  return {
    adapters: wrapAttendanceRequestAdaptersForSessionOrgShadowV1(adapters, recorder),
    onTransactionAttemptStart: function clearSessionOrgShadowSlotAtAttemptStart() {
      recorder.beginAttempt()
    },
  }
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
    return sessionOrgShadowStorage.run({ slot: outer ? outer.slot : null, frame, request: null }, () => method.call(boundary, input))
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

/** Test-only: the shadow connections in use in this process (samples, beats). Reading makes no tally. */
function getSessionOrgShadowConnectionsInUseForTestingV1() {
  const permits = globalThis[SHADOW_PERMITS_KEY]
  if (permits === undefined) return { samples: 0, flushes: 0 }
  return { samples: permits && permits.samples, flushes: permits && permits.flushes }
}

module.exports = {
  FLUSH_INTERVAL_MS,
  SHADOW_CONNECTION_CAP,
  FLUSH_CONNECTIONS,
  SHADOW_PERMITS_KEY,
  SAMPLE_CONCURRENCY_CAP,
  DEDUPE_CAPACITY,
  PENDING_CAPACITY,
  STATEMENT_TIMEOUT_MS,
  LOCK_TIMEOUT_MS,
  POOL_RESERVE_CONNECTIONS,
  SAMPLE_WATCH_MS,
  ENDED_AFTER_INTERVALS,
  WARN_THROTTLE_WINDOW_MS,
  COUNTERS_TABLE,
  SAMPLES_TABLE,
  RUNS_TABLE,
  ROUTE_FAMILY_NO_SLOT,
  FINGERPRINT_ALL,
  TXN_REFUSED_PRE_TXN,
  OUTCOMES,
  CATEGORY_ORDER,
  EXPECTS_ROW,
  EXPECTS_DERIVATION,
  EXPECTS_ROW_AND_DERIVATION,
  EXPECTS_NOTHING,
  UPSERT_COUNTERS_SQL,
  LAST_APPLIED_SEQ_SQL,
  HEARTBEAT_SQL,
  MEMBERSHIP_SQL,
  INSERT_SAMPLE_SQL,
  SET_STATEMENT_TIMEOUT_SQL,
  SET_LOCK_TIMEOUT_SQL,
  utcDayKey,
  classifyAttendanceSessionOrgRequestV1,
  tallyAttendanceSessionOrgShadowCountersV1,
  inFlightOfAttendanceSessionOrgShadowRunsV1,
  evaluateAttendanceSessionOrgShadowRunsV1,
  hasAttendanceSessionOrgShadowPoolHeadroomV1,
  buildSampleRow,
  createAttendanceSessionOrgShadowRecorderV1,
  runAttendanceSessionOrgShadowSlotV1,
  runAttendanceSessionOrgShadowRequestScopeV1,
  armAttendanceSessionOrgShadowRequestV1,
  observeAttendanceSessionOrgShadowRouteV1,
  observeAttendanceSessionOrgShadowRowV1,
  observeAttendanceSessionOrgShadowActorV1,
  observeAttendanceSessionOrgShadowDerivationV1,
  wrapAttendanceRequestAdaptersForSessionOrgShadowV1,
  attendanceRequestBoundaryConfigForSessionOrgShadowV1,
  wrapAttendanceRequestBoundaryForSessionOrgShadowV1,
  getActiveSessionOrgShadowRecordersForTestingV1,
  getSessionOrgShadowConnectionsInUseForTestingV1,
}

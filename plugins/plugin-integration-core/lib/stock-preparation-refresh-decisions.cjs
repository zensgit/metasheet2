'use strict'

// ---------------------------------------------------------------------------------------------------
// 备料 batch-refresh step 4, PR-4 — THE PULLER'S DECISIONS over a governed project (design §8.2-8.4, §13,
// §14, §23.5 O-17, §23.8 F-15; plan docs/development/takeover-beiliao-20260821/batch-refresh-merge-plan-20261022.md
// §3.3, §4, §9.5 U03 / U04): the six routes' logic, with SERVER-HELD inputs only.
//
//   listHolds           GET  …/refresh/holds                      the PRIVATE hold page (values), paged ≤ 50 holds, a
//                                                                  hold's pairs paged on their own; every page served is
//                                                                  recorded on a READ RECEIPT (U04)
//   readHoldEvidence    GET  …/refresh/holds/:holdId/evidence      the demand facts of the computation that opened the
//                                                                  hold + the history side (relationship snapshot or
//                                                                  history_unknown; the 2c store does not exist)
//   readContinuation    GET  …/refresh/continuations/:id           header + members + evidence snapshot
//   confirm             POST …/refresh/continuations/confirm       a continuation_candidate => confirmContinuation; a
//                                                                  relationship_reconfirm => reconfirmContinuation
//   keepHold            POST …/refresh/holds/:holdId/keep          「暂不处理」: audit only, nothing changes
//   end                 POST …/refresh/continuations/:id/end       endContinuation with an outcome; the release
//                                                                  precondition is decided by the STORE under its
//                                                                  lock, never read from the body; the body may name
//                                                                  the hold it was shown (factsHoldId + fingerprint)
//
// WHAT THE ROUTE HANDS IN (lib/http-routes.cjs builds it once per request, in this order, and only a route
// builds it): the gate (`stock-prep:pull`), the body allow-list, the typed `confirmProjectNo`, the host-vouched
// operator scope (`resolveOperatorValueScope`, never a header), the audit vocabulary probe, the resolved table
// action (+ `assertResolvedProjectTargetTenancy`), ONE governance consult (`refreshGovernanceFor(tenant)`). The
// context is `{ scope: { tenantId, sheetId, projectNo }, actorId, tenantClaimVerified, action, consult, store,
// projectWriteLock, audit, receipts }`. Nothing here reads a request object.
//
// REFUSALS BEFORE THE TRANSACTION (§8.2, O-17), in order: NOT_PILOT (the registry marker, from the consult);
// RECOVERY_PENDING (the SAME rows the preview answers on — partial / failed / aborted, or `running` of a lease
// that is not live; a running row of the LIVE lease is left to the bump's WRITE_LOCKED, which tells the puller
// "retry after it finishes"); S25 — an OPEN runbook-only hold (an escalated relationship under specialist
// repair) refuses a confirm, a re-confirm and `release_to_normal_refresh` (`runbook_only_hold_open`), never an
// escalation or 「暂不处理」; the hold by id (404 for absent AND for another scope's row — the board's rule,
// never an existence oracle); the kind and `confirmable`; the read receipt; the echoed fingerprints. These are
// the consult's picture — a fast, precise refusal that never takes the state row. THEN the store's transaction,
// which decides for itself under the state-row lock (PR-4 execution review B1 / N2 / N3): state row FOR UPDATE,
// hold re-read, the open holds re-read (S25 again: `runbook_only_hold_open`), for a release the facts of THE
// open relationship_reconfirm row (never the caller's) bound to the hold the puller was shown (`facts_moved`),
// `bumpGenerationWithin` on the handle (the lock's WRITE_LOCKED / contention / holder_in_write roll it back),
// the unfinished executions re-read (RECOVERY_PENDING again), rows, hold resolved, decision_version + 1, the
// audit row INSERTED ON THE SAME HANDLE (E09: an audit failure rolls the decision back; a COMMIT failure is 503
// STORE_FAILED `commit`).
//
// THE READ RECEIPT (U04 「只返回字段名/计数时不允许盲确认」). A values-free record in plugin durable storage
// (the dry-run token's store), keyed by a random id: `{ tenantId, sheetId, projectNo, actorId, holds: { [holdId]:
// { fingerprint, comparisonFingerprint, evidenceFingerprint, pairPageCount, pairPagesServed } }, expiresAt }`.
// The hold page extends it with every page it serves; a confirm requires it to belong to the same actor and
// scope, to cover EVERY pair page of the hold, and to carry the hold's CURRENT fingerprints (a hold that changed
// between pages must be read again). A stateless digest would be forgeable from page 1 alone. The readiness
// scan of plugin_kv reads the large-BOM prefix only, so receipts never count against a pilot enable.
//
// VALUES. The hold payloads, the evidence and the continuation detail are VALUE-BEARING by design (the pull
// tier, audited before the response). Every error detail, every audit row and every `refresh` summary stanza
// carries tokens, counts, booleans, record-id handles and digests only — never a key, a path, a component id,
// a quantity or a message from below. The audit `detail` uses page INDEXES (integers), never a cursor.
//
// NOT HERE: no board stanza (PR-5), no export gate (PR-5), no `supersedes` on the HTTP body (a candidate the
// planner emits never overlaps a live relationship's claims — the detector excludes projected keys — so the
// full-takeover supersede (X-4) has no HTTP path in step 4; it stays a store contract), no web (PR-7).
// ---------------------------------------------------------------------------------------------------

const crypto = require('node:crypto')

const {
  REFRESH_STORE_ERROR_CODES, StockPreparationRefreshStoreError, END_OUTCOMES, EVIDENCE_HISTORY_STATUSES,
  CHANGE_PLAN_PENDING_STATUSES, CHANGE_PLAN_RECORD_CEILING, __internals: { writeRecordIdsOf },
} = require('./stock-preparation-continuation-store.cjs')
const { REFRESH_LANE_ERROR_CODES, previewRecoveryOf, refreshSourceIdentity } = require('./stock-preparation-refresh-lanes.cjs')
const { readProjectRefreshState } = require('./stock-preparation-refresh-state.cjs')
const { PROJECT_WRITE_ERROR_CODES, sheetWriteScopeKey } = require('./stock-preparation-project-write-lock.cjs')
const pairing = require('./stock-preparation-continuation-pairing.cjs')
const { __internals: { makeIdempotencyKey } } = require('./stock-preparation-bom-expansion.cjs')
const { derivePackAwarePlmWritableFields, __internals: plannerInternals } = require('./stock-preparation-conflict-planner.cjs')
const { parseStrictVersion } = require('./stock-preparation-sync-run-plan.cjs')
const { STOCK_PREPARATION_MAIN_TABLE_TEMPLATE, MACHINE_WRITEBACK_FIELD_IDS, normalizeStockPreparationTemplate } = require('./stock-preparation-templates.cjs')

const REFRESH_DECISION_ERROR_CODES = Object.freeze({
  REQUEST_INVALID: 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID',
  NOT_PILOT: 'STOCK_PREP_CONTINUATION_CONFIRM_NOT_PILOT',
  READ_RECEIPT_INCOMPLETE: 'STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE',
  HOLD_NOT_FOUND: 'STOCK_PREP_REFRESH_HOLD_NOT_FOUND',
  CONTINUATION_NOT_FOUND: 'STOCK_PREP_CONTINUATION_NOT_FOUND',
  RECEIPT_STORE_UNAVAILABLE: 'STOCK_PREP_REFRESH_READ_RECEIPT_STORE_UNAVAILABLE',
  REGISTRATION_STALE: 'STOCK_PREP_REFRESH_DECISION_STALE',
  // Step 5 PR-8: a change plan of this project by id (404, never an existence oracle across scopes) and the review's
  // own receipt refusal (the review needs every page of the CURRENT diff it binds).
  CHANGE_PLAN_NOT_FOUND: 'STOCK_PREP_CHANGE_PLAN_NOT_FOUND',
  CHANGE_REVIEW_READ_RECEIPT_INCOMPLETE: 'STOCK_PREP_CHANGE_REVIEW_READ_RECEIPT_INCOMPLETE',
  // The store's and the lanes' own codes, re-exported so a caller reads one vocabulary.
  CONFIRM_STALE: REFRESH_STORE_ERROR_CODES.CONFIRM_STALE,
  CONFIRM_NOT_ALLOWED: REFRESH_STORE_ERROR_CODES.CONFIRM_NOT_ALLOWED,
  CONFIRM_CONFLICT: REFRESH_STORE_ERROR_CODES.CONFIRM_CONFLICT,
  END_OUTCOME_NOT_ADMISSIBLE: REFRESH_STORE_ERROR_CODES.END_OUTCOME_NOT_ADMISSIBLE,
  RECOVERY_PENDING: REFRESH_LANE_ERROR_CODES.RECOVERY_PENDING,
  STORE_FAILED: REFRESH_STORE_ERROR_CODES.STORE_FAILED,
  STORE_UNAVAILABLE: REFRESH_STORE_ERROR_CODES.STORE_UNAVAILABLE,
  WRITE_LOCKED: PROJECT_WRITE_ERROR_CODES.WRITE_LOCKED,
  CHANGE_PLAN_STALE: REFRESH_STORE_ERROR_CODES.CHANGE_PLAN_STALE,
  CHANGE_PLAN_NOT_ALLOWED: REFRESH_STORE_ERROR_CODES.CHANGE_PLAN_NOT_ALLOWED,
  CHANGE_PLAN_STRUCTURE_CHANGE_PRESENT: REFRESH_STORE_ERROR_CODES.CHANGE_PLAN_STRUCTURE_CHANGE_PRESENT,
  CHANGE_REVIEW_STALE: REFRESH_STORE_ERROR_CODES.CHANGE_REVIEW_STALE,
  CHANGE_REVIEW_BLOCKED: REFRESH_STORE_ERROR_CODES.CHANGE_REVIEW_BLOCKED,
  REVIEW_PENDING: REFRESH_LANE_ERROR_CODES.REVIEW_PENDING,
})

// Audit (design §4.5, D9: existing actions, closed `mode` subtypes; no vocabulary migration).
const REFRESH_DECISION_AUDIT = Object.freeze({
  readAction: 'project_board_read',
  readMigration: '086',
  decisionAction: 'exception_resolve',
  decisionMigration: '066',
  modes: Object.freeze({
    holdRead: 'refresh_hold_read',
    deferredSummaryRead: 'refresh_deferred_summary_read',
    evidenceRead: 'refresh_evidence_read',
    continuationRead: 'continuation_read',
    confirmed: 'continuation_confirmed',
    reconfirmed: 'continuation_reconfirmed',
    ended: 'continuation_ended',
    kept: 'continuation_hold_kept',
    // Step 5 PR-8 (register R-63 ⑨): the private plan read, the confirm, the review, and the SYSTEM invalidation a
    // computation's reconciliation appends on its own transaction (C08 「每一步的…审计可见」, refutation m2).
    changePlanRead: 'change_plan_read',
    changePlanConfirmed: 'change_plan_confirmed',
    selectedChangePlanApplied: 'selected_change_plan_applied',
    selectedReductionApplied: 'selected_reduction_applied',
    changeReviewCompleted: 'change_review_completed',
    changePlanInvalidated: 'change_plan_invalidated',
    // Step 6a-1 (design §3.3, D9 — no vocabulary migration): the SYSTEM row a self-verifying execution finish appends on
    // its own transaction.
    executionSelfVerified: 'execution_self_verified',
    // Step 6a-2 (design §3.11, D9 — no vocabulary migration): the recovery close (puller / runbook), on the close's own
    // transaction; the audited verify page (and close-unverified's inspect) and the executions list.
    executionVerifiedClosed: 'execution_verified_closed',
    executionClosedUnverified: 'execution_closed_unverified',
    executionVerifyRead: 'execution_verify_read',
    executionListRead: 'execution_list_read',
    executionConfirmationRead: 'execution_confirmation_read',
  }),
})

// Step 6a-1 (design §3.3): the closed map of the SYSTEM events the refresh store appends through the route-wired
// `auditWithin` hook (no actor), event -> the values-free entry (subject handle, mode, flat detail). An event outside it
// is a defect: 500, the write rolls back. `change_plan_invalidated` is byte-identical to its PR-8 row (CP-S08 / S8-03).
const REFRESH_SYSTEM_AUDIT_EVENTS = Object.freeze({
  change_plan_invalidated: (event) => ({
    subjectId: event.changePlanId,
    mode: REFRESH_DECISION_AUDIT.modes.changePlanInvalidated,
    detail: {
      operation: event.operation,
      reason: event.reason,
      lane: event.lane,
      recordCount: Number.isInteger(event.recordCount) ? event.recordCount : 0,
    },
  }),
  execution_self_verified: (event) => ({
    subjectId: event.executionId,
    mode: REFRESH_DECISION_AUDIT.modes.executionSelfVerified,
    detail: {
      operation: event.operation,
      finishStatus: event.finishStatus,
      changePlanBound: event.changePlanBound === true,
      intendedEntries: Number.isInteger(event.intendedEntries) ? event.intendedEntries : 0,
    },
  }),
})

function refreshSystemAuditEntryOf(event) {
  const build = event && Object.prototype.hasOwnProperty.call(REFRESH_SYSTEM_AUDIT_EVENTS, event.operation) ? REFRESH_SYSTEM_AUDIT_EVENTS[event.operation] : null
  if (!build) throw new StockPreparationRefreshDecisionError(500, 'STOCK_PREP_REFRESH_INPUT_INVALID', 'the refresh store handed an audit event outside the closed system-event map', { reason: 'audit_event_unknown', partial: false })
  return { action: REFRESH_DECISION_AUDIT.decisionAction, ...build(event) }
}

const HOLD_PAGE_LIMIT_DEFAULT = 20
const HOLD_PAGE_LIMIT_MAX = 50
const PAIR_PAGE_LIMIT_DEFAULT = 200
const PAIR_PAGE_LIMIT_MAX = 200
const READ_RECEIPT_KEY_PREFIX = 'integration:stock-prep:refresh-read-receipt:'
const READ_RECEIPT_TTL_MS = 24 * 60 * 60 * 1000
const READ_RECEIPT_VERSION = 1
// v1 remains valid for shared tables. Registration-bound pages must not be extended by a v1 reader.
const REGISTERED_RECEIPT_VERSION = 2

const DEMAND_BASES = Object.freeze(['puller_confirmed_same_demand'])
const CANDIDATE_KIND_PREFIX = 'candidate_'
const RELATIONSHIP_KIND_PREFIX = 'relationship_'

class StockPreparationRefreshDecisionError extends Error {
  constructor(status, code, message, details = {}) {
    super(message)
    this.name = 'StockPreparationRefreshDecisionError'
    this.status = status
    this.code = code
    this.details = details
  }
}

// ── small helpers ─────────────────────────────────────────────────────────────────────────────────

function isPlainObject(value) {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value))
}

function nonBlankString(value) {
  return typeof value === 'string' && value.trim() !== ''
}

function trimmed(value) {
  return nonBlankString(value) ? value.trim() : null
}

function requestInvalid(field, message = `${field} is invalid`) {
  return new StockPreparationRefreshDecisionError(400, REFRESH_DECISION_ERROR_CODES.REQUEST_INVALID, message, { field })
}

function countBy(values) {
  const out = {}
  for (const value of values) out[value] = (out[value] || 0) + 1
  return Object.fromEntries(Object.keys(out).sort().map((key) => [key, out[key]]))
}

function boundedInteger(value, { field, fallback, min, max }) {
  if (value === undefined || value === null || value === '') return fallback
  const n = typeof value === 'number' ? value : Number(value)
  if (!Number.isInteger(n) || n < min || n > max) throw requestInvalid(field, `${field} must be an integer between ${min} and ${max}`)
  return n
}

function compareStrings(left, right) {
  if (left === right) return 0
  return left < right ? -1 : 1
}

function sortHolds(holds) {
  return holds.slice().sort((left, right) => {
    const a = left.openedAt || ''
    const b = right.openedAt || ''
    if (a !== b) return compareStrings(a, b)
    return compareStrings(left.id, right.id)
  })
}

function isCandidateKind(kind) {
  return kind === 'continuation_candidate' || (typeof kind === 'string' && kind.startsWith(CANDIDATE_KIND_PREFIX))
}

function isRelationshipKind(kind) {
  return typeof kind === 'string' && kind.startsWith(RELATIONSHIP_KIND_PREFIX)
}

// A store read by id: an absent row and a row of ANOTHER tenant / sheet / project are the same 404 (the
// board's rule — never an existence oracle across scopes). Every other store error passes through (503 …).
function translateByIdRead(error, notFound) {
  if (error instanceof StockPreparationRefreshStoreError) {
    if (error.code === REFRESH_STORE_ERROR_CODES.TENANT_MISMATCH) return notFound()
    if (error.code === REFRESH_STORE_ERROR_CODES.CONFIRM_STALE && error.details && /_scope$/.test(String(error.details.reason || ''))) return notFound()
  }
  return error
}

function holdNotFound() {
  return new StockPreparationRefreshDecisionError(404, REFRESH_DECISION_ERROR_CODES.HOLD_NOT_FOUND, 'no hold of this project answers to that id', { field: 'holdId' })
}

function continuationNotFound() {
  return new StockPreparationRefreshDecisionError(404, REFRESH_DECISION_ERROR_CODES.CONTINUATION_NOT_FOUND, 'no relationship of this project answers to that id', { field: 'continuationId' })
}

function assertContext(ctx) {
  if (!isPlainObject(ctx) || !isPlainObject(ctx.scope) || !nonBlankString(ctx.scope.tenantId) || !nonBlankString(ctx.scope.sheetId) || !nonBlankString(ctx.scope.projectNo)) {
    throw new StockPreparationRefreshDecisionError(500, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'a decision needs the route\'s server-held scope', { reason: 'context_scope' })
  }
  if (!nonBlankString(ctx.actorId)) throw new StockPreparationRefreshDecisionError(500, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'a decision needs the proven actor', { reason: 'context_actor' })
  if (!isPlainObject(ctx.consult) || ctx.consult.ok !== true) throw new StockPreparationRefreshDecisionError(503, REFRESH_DECISION_ERROR_CODES.STORE_FAILED, 'a decision needs a successful governance consult', { store: 'governance', operation: 'consult', partial: false })
  if (!ctx.store || typeof ctx.store.readHold !== 'function' || typeof ctx.store.readContinuation !== 'function') {
    throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'the continuation store is not wired for decisions', { reason: 'decision_store' })
  }
  if (!ctx.audit || typeof ctx.audit.append !== 'function') {
    throw new StockPreparationRefreshDecisionError(501, 'AUDIT_STORE_UNAVAILABLE', 'stock-preparation audit store is not available; values are not served without an audit trail')
  }
  return ctx
}

function assertDecisionContext(ctx) {
  assertContext(ctx)
  for (const method of ['confirmContinuation', 'reconfirmContinuation', 'endContinuation']) {
    if (typeof ctx.store[method] !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'the continuation store is not wired for decisions', { reason: 'decision_store' })
  }
  if (!ctx.projectWriteLock || typeof ctx.projectWriteLock.bumpGenerationWithin !== 'function') {
    throw new StockPreparationRefreshDecisionError(501, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'the sheet write lock offers no in-transaction bump; nothing is decided without it', { reason: 'bump_within' })
  }
  if (typeof ctx.audit.appendWithin !== 'function') {
    throw new StockPreparationRefreshDecisionError(501, 'AUDIT_STORE_UNAVAILABLE', 'the audit store cannot append inside a transaction; nothing is decided without it', { reason: 'append_within' })
  }
  return ctx
}

// ── the read receipt store (U04) ──────────────────────────────────────────────────────────────────

function receiptKey(id) {
  return `${READ_RECEIPT_KEY_PREFIX}${id}`
}

function createReadReceiptStore({ storage, now, idGenerator } = {}) {
  const clock = typeof now === 'function' ? now : () => new Date()
  const newId = typeof idGenerator === 'function' ? idGenerator : () => crypto.randomBytes(16).toString('hex')

  function requireStorage() {
    if (!storage || typeof storage.get !== 'function' || typeof storage.set !== 'function') {
      throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.RECEIPT_STORE_UNAVAILABLE, 'plugin storage is not available for read receipts; the hold page is not served without it', { reason: 'storage' })
    }
    return storage
  }

  function validId(id) {
    return typeof id === 'string' && /^[0-9a-f]{32}$/.test(id) ? id : null
  }

  function sameScope(record, scope) {
    return isPlainObject(record) && [READ_RECEIPT_VERSION, REGISTERED_RECEIPT_VERSION].includes(record.v)
      && record.tenantId === scope.tenantId && record.sheetId === scope.sheetId && record.projectNo === scope.projectNo
  }

  function sameRegistration(record, scope) {
    if (!Object.hasOwn(scope, 'registrationId')) {
      return record.v === READ_RECEIPT_VERSION && !Object.hasOwn(record, 'registrationId')
    }
    return record.v === REGISTERED_RECEIPT_VERSION && record.registrationId === scope.registrationId
      && (scope.registrationId === null || nonBlankString(scope.registrationId))
  }

  function expired(record) {
    const at = Date.parse(record.expiresAt)
    return !Number.isFinite(at) || at <= clock().getTime()
  }

  // A COPY of the stored record (step-4 review follow-ups, #6565 delta N-1): `record` mutates what it loaded before
  // `set`, and over a live-reference storage (any memory-backed deployment) a throwing `set` would otherwise leave
  // a page the caller was never served on the stored receipt. The record is JSON-shaped (strings, numbers,
  // arrays), so a JSON round trip is exact.
  async function load(id) {
    const key = validId(id)
    if (!key) return null
    const record = await requireStorage().get(receiptKey(key))
    if (!isPlainObject(record) || !isPlainObject(record.holds)) return null
    const copy = JSON.parse(JSON.stringify(record))
    // Old single-page evidence is unambiguous. A legacy multi-page entry did not
    // bind the slice size and can have gaps even when all page numbers are present.
    for (const [holdId, entry] of Object.entries(copy.holds)) {
      if (!Number.isSafeInteger(entry?.pairPageCount) || entry.pairPageCount < 1 ||
        (entry.pairPageCount > 1 && (!Number.isSafeInteger(entry.pairPageSize) || entry.pairPageSize < 1))) {
        delete copy.holds[holdId]
      }
    }
    return copy
  }

  function publicView(record) {
    const holds = {}
    for (const [holdId, entry] of Object.entries(record.holds)) {
      holds[holdId] = {
        pageCount: entry.pairPageCount,
        pagesServed: entry.pairPagesServed.slice().sort((a, b) => a - b),
        complete: entry.pairPagesServed.length >= entry.pairPageCount,
      }
    }
    return Object.freeze({ id: record.id, expiresAt: record.expiresAt, holds })
  }

  /**
   * Record the pages served by one read. A receipt id that is unknown, expired, another actor's or another
   * scope's starts a FRESH receipt (a read is harmless; the confirm is where the receipt is strict). A hold whose
   * fingerprints moved since the receipt last saw it starts that hold's page set over.
   */
  async function recordWithAccessCheck({ receiptId, scope, actorId, pages }, recheckAccess) {
    const store = requireStorage()
    const at = clock()
    let current = receiptId ? await load(receiptId) : null
    // The audit and the old receipt lookup can both wait. Do the route's last access check
    // after both, with no intervening asynchronous work before persisting the page.
    if (recheckAccess !== null) await recheckAccess()
    if (!current || !sameScope(current, scope) || current.actorId !== actorId || !sameRegistration(current, scope) || expired(current)) {
      current = {
        ...(Object.hasOwn(scope, 'registrationId')
          ? { v: REGISTERED_RECEIPT_VERSION, registrationId: scope.registrationId }
          : { v: READ_RECEIPT_VERSION }),
        id: newId(),
        tenantId: scope.tenantId,
        sheetId: scope.sheetId,
        projectNo: scope.projectNo,
        actorId,
        createdAt: at.toISOString(),
        expiresAt: new Date(at.getTime() + READ_RECEIPT_TTL_MS).toISOString(),
        holds: {},
      }
    }
    for (const page of pages) {
      // A page index outside the hold's page count is never recorded (step 5 PR-8: the change-plan page pages on past a
      // written plan's last page while the proposal is longer): only an in-range page can count toward completeness.
      if (!Number.isSafeInteger(page.pairPageCount) || page.pairPageCount < 1
        || !Number.isInteger(page.pairPageIndex) || page.pairPageIndex < 0 || page.pairPageIndex >= page.pairPageCount) continue
      const size = page.pairPageCount > 1 ? page.pairPageSize : null
      if (page.pairPageCount > 1 && (!Number.isSafeInteger(size) || size < 1)) continue
      const existing = current.holds[page.holdId]
      // Two different slice sizes can produce the same page count and skip rows.
      const sameHold = existing && existing.fingerprint === page.fingerprint
        && existing.comparisonFingerprint === page.comparisonFingerprint && existing.evidenceFingerprint === page.evidenceFingerprint
        && existing.pairPageCount === page.pairPageCount && (existing.pairPageSize ?? null) === size
      const served = sameHold ? new Set(existing.pairPagesServed) : new Set()
      served.add(page.pairPageIndex)
      current.holds[page.holdId] = {
        fingerprint: page.fingerprint,
        comparisonFingerprint: page.comparisonFingerprint,
        evidenceFingerprint: page.evidenceFingerprint,
        pairPageCount: page.pairPageCount,
        ...(size !== null ? { pairPageSize: size } : {}),
        pairPagesServed: Array.from(served).sort((a, b) => a - b),
      }
    }
    await store.set(receiptKey(current.id), current)
    return publicView(current)
  }

  /** The confirm's check: strict on every point. Answers `{ ok: true }` or `{ ok: false, reason, pagesServed, pageCount }`. */
  async function verify({ receiptId, scope, actorId, hold }) {
    const current = await load(receiptId)
    if (!current) return { ok: false, reason: 'receipt_absent', pagesServed: 0, pageCount: null }
    if (!sameScope(current, scope)) return { ok: false, reason: 'receipt_scope', pagesServed: 0, pageCount: null }
    if (current.actorId !== actorId) return { ok: false, reason: 'receipt_actor', pagesServed: 0, pageCount: null }
    if (!sameRegistration(current, scope) || scope.registrationId === null) {
      return { ok: false, reason: 'registration_moved', pagesServed: 0, pageCount: null }
    }
    if (expired(current)) return { ok: false, reason: 'receipt_expired', pagesServed: 0, pageCount: null }
    const entry = current.holds[hold.id]
    if (!entry) return { ok: false, reason: 'hold_not_in_receipt', pagesServed: 0, pageCount: null }
    if (entry.fingerprint !== hold.fingerprint || entry.comparisonFingerprint !== (hold.comparisonFingerprint || null) || entry.evidenceFingerprint !== (hold.evidenceFingerprint || null)) {
      return { ok: false, reason: 'fingerprint_moved', pagesServed: entry.pairPagesServed.length, pageCount: entry.pairPageCount }
    }
    const served = new Set(entry.pairPagesServed)
    for (let index = 0; index < entry.pairPageCount; index += 1) {
      if (!served.has(index)) return { ok: false, reason: 'pages_missing', pagesServed: served.size, pageCount: entry.pairPageCount }
    }
    return { ok: true, pagesServed: served.size, pageCount: entry.pairPageCount }
  }

  return Object.freeze({ record: input => recordWithAccessCheck(input, null), recordWithAccessCheck, verify, load })
}

// The registration is internal to the receipt. Do not add it to the audit, business scope or response.
// A null binding permits browsing archived pages but can never authorize a decision, even after restore.
function receiptScope(ctx) {
  return ctx.action?.projectTarget ? { ...ctx.scope, registrationId: ctx.registrationId ?? null } : ctx.scope
}

async function verifyDecisionReceipt(ctx, receiptId, hold) {
  const receipt = await ctx.receipts.verify({ receiptId, scope: receiptScope(ctx), actorId: ctx.actorId, hold })
  if (!receipt.ok && receipt.reason === 'registration_moved') {
    throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.REGISTRATION_STALE, 'the active registration changed')
  }
  return receipt
}

async function issueReadReceipt(receipts, input, recheckAccess) {
  if (recheckAccess !== null) {
    if (input && typeof receipts.recordWithAccessCheck === 'function') {
      return receipts.recordWithAccessCheck(input, recheckAccess)
    }
    // Receipt-free pages and adapters exposing only record() must also pass the guard.
    await recheckAccess()
  }
  return input ? receipts.record(input) : null
}

// ── the hold payload (private) ────────────────────────────────────────────────────────────────────

function pairPageCountOf(pairs, pairLimit) {
  if (!Array.isArray(pairs) || pairs.length === 0) return 1
  return Math.ceil(pairs.length / pairLimit)
}

// Slice a detail's `pairs` (and its comparison items, matched by relative path) to one page.
function pagedPairs(detail, pageIndex, pairLimit) {
  const pairs = Array.isArray(detail.pairs) ? detail.pairs : null
  const count = pairPageCountOf(pairs, pairLimit)
  if (pageIndex >= count) throw requestInvalid('pairCursor', 'pairCursor is past the last page of this hold')
  if (!pairs) return { pairs: null, items: null, page: Object.freeze({ index: 0, count: 1, size: pairLimit, next: null }) }
  const start = pageIndex * pairLimit
  const slice = pairs.slice(start, start + pairLimit)
  const paths = new Set(slice.map((pair) => JSON.stringify(pair.relativePath)))
  const allItems = isPlainObject(detail.comparison) && Array.isArray(detail.comparison.items) ? detail.comparison.items : null
  const items = allItems ? allItems.filter((item) => isPlainObject(item) && paths.has(JSON.stringify(item.relativePath))) : null
  return { pairs: slice, items, page: Object.freeze({ index: pageIndex, count, size: pairLimit, next: pageIndex + 1 < count ? pageIndex + 1 : null }) }
}

function holdHistory(detail) {
  const history = isPlainObject(detail) && isPlainObject(detail.demand) ? detail.demand.history : (isPlainObject(detail) ? detail.history : undefined)
  return EVIDENCE_HISTORY_STATUSES.includes(history) ? history : 'history_unknown'
}

/** One hold as the page shows it (PRIVATE), with its pairs paged. `candidateId` is the pairing fingerprint. */
function holdPayload(hold, { pairPageIndex, pairLimit }) {
  const detail = isPlainObject(hold.detail) ? hold.detail : {}
  const base = {
    id: hold.id,
    kind: hold.kind,
    status: hold.status,
    confirmable: hold.confirmable === true,
    notConfirmableReason: hold.notConfirmableReason || null,
    shapeToken: hold.shapeToken || null,
    runbookOnly: hold.runbookOnly === true,
    continuationId: hold.continuationId || null,
    fingerprint: hold.fingerprint,
    comparisonFingerprint: hold.comparisonFingerprint || null,
    evidenceFingerprint: hold.evidenceFingerprint || null,
    pairingFingerprint: hold.pairingFingerprint || null,
    openedAt: hold.openedAt || null,
    lastSeenAt: hold.lastSeenAt || null,
    history: holdHistory(detail),
    candidates: [],
    verification: null,
    contentChanges: [],
    detail: null,
    pairPage: null,
  }
  if (isCandidateKind(hold.kind) && detail.scope !== 'project') {
    const paged = pagedPairs(detail, pairPageIndex, pairLimit)
    base.pairPage = paged.page
    base.candidates = [{
      candidateId: hold.pairingFingerprint || null,
      componentSourceId: detail.componentSourceId === undefined ? null : detail.componentSourceId,
      newPositionKeys: Array.isArray(detail.newPositionKeys) ? detail.newPositionKeys : [],
      oldRootKeys: Array.isArray(detail.oldRootKeys) ? detail.oldRootKeys : [],
      oldRootRecordIds: Array.isArray(detail.oldRootRecordIds) ? detail.oldRootRecordIds : [],
      pairs: paged.pairs,
      comparison: isPlainObject(detail.comparison) ? { outcome: detail.comparison.outcome, items: paged.items, parentEdgeUsage: detail.comparison.parentEdgeUsage === undefined ? null : detail.comparison.parentEdgeUsage } : null,
      parentEdgeUsage: isPlainObject(detail.comparison) && detail.comparison.parentEdgeUsage !== undefined ? detail.comparison.parentEdgeUsage : null,
      demand: detail.demand === undefined ? null : detail.demand,
      history: base.history,
      shapeSubTokens: Array.isArray(detail.shapeSubTokens) ? detail.shapeSubTokens : [],
      pairingProblems: Array.isArray(detail.pairingProblems) ? detail.pairingProblems : [],
      duplicateResolvedRootKey: detail.duplicateResolvedRootKey === true,
    }]
    return base
  }
  if (isRelationshipKind(hold.kind)) {
    const paged = pagedPairs(detail, pairPageIndex, pairLimit)
    base.pairPage = paged.page
    base.verification = {
      verdict: detail.verdict === undefined ? null : detail.verdict,
      statusReason: detail.statusReason === undefined ? null : detail.statusReason,
      steps: isPlainObject(detail.steps) ? detail.steps : {},
      pairs: paged.pairs,
      pairingProblems: Array.isArray(detail.pairingProblems) ? detail.pairingProblems : [],
      comparison: isPlainObject(detail.comparison) ? { outcome: detail.comparison.outcome, items: paged.items, parentEdgeUsage: detail.comparison.parentEdgeUsage === undefined ? null : detail.comparison.parentEdgeUsage } : null,
      demand: detail.demand === undefined ? null : detail.demand,
      componentNewPositionCount: Number.isInteger(detail.componentNewPositionCount) ? detail.componentNewPositionCount : null,
    }
    return base
  }
  if (pairPageIndex !== 0) throw requestInvalid('pairCursor', 'this hold has only one page')
  if (hold.kind === 'content_change') {
    base.pairPage = Object.freeze({ index: 0, count: 1, size: pairLimit, next: null })
    base.contentChanges = [{
      recordId: detail.recordId === undefined ? null : detail.recordId,
      recordVersion: detail.recordVersion === undefined ? null : detail.recordVersion,
      key: detail.key === undefined ? null : detail.key,
      reason: detail.reason === undefined ? null : detail.reason,
      fields: isPlainObject(detail.fields) ? detail.fields : {},
      inContinuation: detail.inContinuation === undefined ? null : detail.inContinuation,
      humanColumnsPresent: isPlainObject(detail.humanColumnsPresent) ? detail.humanColumnsPresent : {},
    }]
    return base
  }
  // Every other kind (dropped order heads, project-level incomplete evidence, structure changes): the detail as
  // the computation recorded it, one page.
  base.pairPage = Object.freeze({ index: 0, count: 1, size: pairLimit, next: null })
  base.detail = detail
  return base
}

function refreshSummary(consult) {
  const state = readProjectRefreshState(consult)
  return Object.freeze({
    readable: state.readable === true,
    status: state.status,
    governed: state.governed,
    counts: state.counts || null,
    pilot: Boolean(consult.pilot && consult.pilot.enabled === true),
    holdSetFingerprint: consult.state && consult.state.holdSetFingerprint ? consult.state.holdSetFingerprint : null,
    decisionVersion: consult.decisionVersionObserved,
  })
}

function auditReadRow(ctx, mode, detail) {
  return {
    tenantId: ctx.scope.tenantId,
    action: REFRESH_DECISION_AUDIT.readAction,
    actor: ctx.actorId,
    mode,
    detail: { ...detail, tenantClaimVerified: ctx.tenantClaimVerified === true },
  }
}

// Both deferral projections verify the entire current set, even for an empty result.
function openHoldScope(ctx) {
  const { tenantId, projectNo, sheetId } = ctx.scope
  const { holds } = ctx.consult
  const failed = () => new StockPreparationRefreshDecisionError(503, REFRESH_DECISION_ERROR_CODES.STORE_FAILED, 'the open holds could not be verified')
  if (!Array.isArray(holds) || holds.some(hold => hold?.status !== 'open' || hold.tenantId !== tenantId
    || hold.projectNo !== projectNo || hold.sheetId !== sheetId || !nonBlankString(hold.id))) throw failed()
  const holdIds = holds.map(hold => hold.id)
  if (new Set(holdIds).size !== holdIds.length) throw failed()
  return { tenantId, sheetId, projectNo, holdIds }
}

// A count never renders a private hold or grants page coverage.
async function readDeferredSummary(ctx) {
  assertContext(ctx)
  if (typeof ctx.audit.countKeptOpenHolds !== 'function') {
    throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'the deferred summary is not available')
  }
  const failed = () => new StockPreparationRefreshDecisionError(503, REFRESH_DECISION_ERROR_CODES.STORE_FAILED, 'the deferred summary could not be verified')
  const scope = openHoldScope(ctx)
  const openCount = scope.holdIds.length
  try {
    const deferredCount = await ctx.audit.countKeptOpenHolds(scope)
    if (!Number.isSafeInteger(deferredCount) || deferredCount < 0 || deferredCount > openCount) throw failed()
    const mode = REFRESH_DECISION_AUDIT.modes.deferredSummaryRead
    await ctx.audit.append(auditReadRow(ctx, mode, { operation: mode }))
    return { openCount, deferredCount }
  } catch {
    // Never pass through SQL details or fallback to a misleading zero.
    throw failed()
  }
}

// ── GET holds ─────────────────────────────────────────────────────────────────────────────────────

// The private evidence, hold fingerprints and decision state stay untouched.
// A keep is an audit fact about the lifetime of this open hold id. Reconciliation reuses
// that id only while the same hold is open. A fresh hold must never inherit it by material.
async function markPreviouslyKept(ctx, entries) {
  if (!entries.length) return
  let kept = null
  if (typeof ctx.audit.listKeptHoldIds === 'function') {
    try {
      const holdIds = entries.map(entry => entry.id)
      const ids = await ctx.audit.listKeptHoldIds({ tenantId: ctx.scope.tenantId, holdIds })
      if (Array.isArray(ids) && ids.every(id => holdIds.includes(id))) kept = new Set(ids)
    } catch {
      // History is advisory. Never suppress an open hold or label it "not kept" on
      // read failure. The mandatory audited page read below still fails closed.
    }
  }
  for (const entry of entries) entry.previouslyKept = kept === null ? null : kept.has(entry.id)
  if (!kept || !nonBlankString(ctx.registrationId) || typeof ctx.audit.listReviewAfterDeferralIds !== 'function') return
  const candidates = entries.filter(entry => entry.kind === 'content_change' && entry.status === 'open' && entry.previouslyKept === false)
  if (!candidates.length) return
  const holdIds = candidates.map(entry => entry.id)
  const { tenantId, sheetId, projectNo } = ctx.scope
  try {
    const ids = await ctx.audit.listReviewAfterDeferralIds({ tenantId, sheetId, projectNo, registrationId: ctx.registrationId,
      holdIds, action: ctx.action })
    if (!Array.isArray(ids) || new Set(ids).size !== ids.length || !ids.every(id => holdIds.includes(id))) return
    for (const entry of candidates) if (ids.includes(entry.id)) entry.reviewAfterDeferral = true
  } catch {
    // A missing hint changes neither the current keep nor the audited page read.
  }
}

// Unlike optional badges on ordinary pages, a filter cannot work from a partial
// history. Never scan by serving ordinary pages or return an unfiltered fallback.
async function deferredHolds(ctx) {
  if (typeof ctx.audit.listKeptOpenHoldIds !== 'function') {
    throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'the deferred filter is not available')
  }
  const scope = openHoldScope(ctx)
  const openIds = new Set(scope.holdIds)
  const failed = () => new StockPreparationRefreshDecisionError(503, REFRESH_DECISION_ERROR_CODES.STORE_FAILED, 'the deferred items could not be verified')
  try {
    const ids = await ctx.audit.listKeptOpenHoldIds(scope)
    if (!Array.isArray(ids) || ids.length > openIds.size) throw failed()
    const kept = new Set(ids)
    if (kept.size !== ids.length) throw failed()
    for (const id of kept) if (!openIds.has(id)) throw failed()
    return ctx.consult.holds.filter(hold => kept.has(hold.id))
  } catch {
    throw failed()
  }
}

/**
 * The hold page. `query`: `{ cursor?, limit?, holdId?, pairCursor?, pairLimit?, receipt?, deferredOnly? }` — already allow-listed
 * by the route. `holdId` + `pairCursor` serve ONE hold's pair page; otherwise holds are paged (`cursor` = the id of
 * the last hold served, `limit` ≤ 50). The audit row (project_board_read / refresh_hold_read, page index and counts)
 * is appended BEFORE the body is returned. The route's recheckAccess must throw on denial. It runs
 * after audit and any prior receipt lookup, including on a page that will issue no receipt.
 */
async function listHolds(ctx, query = {}, recheckAccess = null) {
  assertContext(ctx)
  if (!ctx.receipts || typeof ctx.receipts.record !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.RECEIPT_STORE_UNAVAILABLE, 'read receipts are not wired; the hold page is not served without them', { reason: 'receipts' })
  const limit = boundedInteger(query.limit, { field: 'limit', fallback: HOLD_PAGE_LIMIT_DEFAULT, min: 1, max: HOLD_PAGE_LIMIT_MAX })
  const pairLimit = boundedInteger(query.pairLimit, { field: 'pairLimit', fallback: PAIR_PAGE_LIMIT_DEFAULT, min: 1, max: PAIR_PAGE_LIMIT_MAX })
  const pairCursor = boundedInteger(query.pairCursor, { field: 'pairCursor', fallback: 0, min: 0, max: 1000000 })
  const holdId = trimmed(query.holdId)
  const cursor = trimmed(query.cursor)
  const receiptId = trimmed(query.receipt)
  if (pairCursor > 0 && !holdId) throw requestInvalid('pairCursor', 'pairCursor needs holdId')
  if (query.receipt !== undefined && query.receipt !== null && query.receipt !== '' && !/^[0-9a-f]{32}$/.test(String(query.receipt))) throw requestInvalid('receipt')

  const filtered = query.deferredOnly !== undefined
  if (filtered) {
    if (query.deferredOnly !== 'true' || (query.cursor !== undefined && (!cursor || query.holdId !== undefined))
      || (query.holdId !== undefined && !holdId) || (query.pairCursor !== undefined && !holdId)) throw requestInvalid('deferredOnly')
    if (!nonBlankString(ctx.registrationId) || typeof recheckAccess !== 'function') {
      throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'the registered project could not be verified')
    }
  }
  // The business fingerprint can return to its previous value after a clean
  // computation and a new occurrence. Bind pagination to the open row lifetimes
  // as well. This private digest never becomes an input to a production write.
  const allOpen = sortHolds(ctx.consult.holds.filter(hold => hold.status === 'open'))
  const holdPageIdentity = crypto.createHash('sha256').update(JSON.stringify([
    ctx.scope.tenantId, ctx.scope.sheetId, ctx.scope.projectNo, allOpen.map(hold => [hold.id, hold.fingerprint]),
  ])).digest('hex')
  if (query.holdPageIdentity !== undefined) {
    if (!filtered || typeof query.holdPageIdentity !== 'string' || !/^[a-f0-9]{64}$/.test(query.holdPageIdentity)) throw requestInvalid('holdPageIdentity')
    if (query.holdPageIdentity !== holdPageIdentity) {
      throw new StockPreparationRefreshDecisionError(409, 'STOCK_PREP_REFRESH_HOLD_SET_MOVED', 'read the current holds again')
    }
  }
  const open = filtered ? sortHolds(await deferredHolds(ctx)) : allOpen
  let pageHolds
  let pageStart = 0
  let next = null
  if (holdId) {
    const one = open.find((hold) => hold.id === holdId)
    if (!one) throw holdNotFound()
    pageHolds = [one]
    pageStart = open.indexOf(one)
  } else {
    if (cursor) {
      const at = open.findIndex((hold) => hold.id === cursor)
      if (at < 0) throw requestInvalid('cursor', 'cursor names no open hold of this project; read the page again')
      pageStart = at + 1
    }
    pageHolds = open.slice(pageStart, pageStart + limit)
    next = pageStart + limit < open.length ? pageHolds[pageHolds.length - 1].id : null
  }
  const entries = pageHolds.map((hold) => holdPayload(hold, { pairPageIndex: holdId ? pairCursor : 0, pairLimit }))
  if (filtered) {
    for (const entry of entries) entry.previouslyKept = true
  } else {
    await markPreviouslyKept(ctx, entries)
  }
  const refresh = refreshSummary(ctx.consult)
  // Order (PR-4 review note 0): the audit row FIRST, then the receipt, then the body. A page the audit store
  // refused was never served, so the receipt must not vouch for it (a confirm trusts the receipt, not the audit).
  const auditRow = auditReadRow(ctx, REFRESH_DECISION_AUDIT.modes.holdRead, {
    operation: 'refresh_hold_read',
    page: Math.floor(pageStart / limit),
    pairPage: holdId ? pairCursor : 0,
    count: entries.length,
    openHolds: filtered ? ctx.consult.holds.length : open.length,
    ...(filtered ? { deferredOnly: true } : {}),
    kinds: countBy(entries.map((entry) => entry.kind)),
  })
  if (filtered) {
    try { await ctx.audit.append(auditRow) } catch {
      throw new StockPreparationRefreshDecisionError(503, REFRESH_DECISION_ERROR_CODES.STORE_FAILED, 'the deferred read could not be audited')
    }
  } else {
    await ctx.audit.append(auditRow)
  }
  // A project that is NOT governed (no step-4 row at all) has nothing to confirm: no receipt is issued for it
  // (PR-4 review N4 — a receipt is a plugin_kv row that is never swept; the page is 200 for any pull-tier caller).
  const receiptInput = refresh.status === 'not_governed' || (filtered && !entries.length)
    ? null
    : {
      receiptId,
      scope: receiptScope(ctx),
      actorId: ctx.actorId,
      pages: entries.map((entry) => ({
        holdId: entry.id,
        fingerprint: entry.fingerprint,
        comparisonFingerprint: entry.comparisonFingerprint,
        evidenceFingerprint: entry.evidenceFingerprint,
        pairPageCount: entry.pairPage ? entry.pairPage.count : 1,
        pairPageSize: pairLimit,
        pairPageIndex: entry.pairPage ? entry.pairPage.index : 0,
      })),
    }
  const readReceipt = await issueReadReceipt(ctx.receipts, receiptInput, recheckAccess)
  return Object.freeze({
    refresh,
    holdSetFingerprint: ctx.consult.state && ctx.consult.state.holdSetFingerprint ? ctx.consult.state.holdSetFingerprint : null,
    decisionVersion: ctx.consult.decisionVersionObserved,
    holdPageIdentity,
    page: { holds: entries, next, limit, pairLimit, ...(filtered ? { deferredOnly: true, deferredCount: open.length } : {}) },
    readReceipt,
  })
}

// ── GET holds/:holdId/evidence ────────────────────────────────────────────────────────────────────

function observationsOfDemand(demand) {
  if (!isPlainObject(demand)) return []
  const out = []
  if (isPlainObject(demand.oldRoot)) out.push({ role: 'old_root', ...demand.oldRoot })
  if (isPlainObject(demand.newParent)) out.push({ role: 'new_parent', ...demand.newParent })
  return out
}

async function readHoldById(ctx, holdId) {
  let hold
  try {
    hold = await ctx.store.readHold({ ...ctx.scope, holdId })
  } catch (error) {
    throw translateByIdRead(error, holdNotFound)
  }
  if (!hold) throw holdNotFound()
  return hold
}

async function readContinuationById(ctx, continuationId) {
  let found
  try {
    found = await ctx.store.readContinuation({ ...ctx.scope, continuationId })
  } catch (error) {
    throw translateByIdRead(error, continuationNotFound)
  }
  if (!found) throw continuationNotFound()
  return found
}

function matchesEvidenceScope(row, scope) {
  return row && row.tenantId === scope.tenantId && row.sheetId === scope.sheetId && row.projectNo === scope.projectNo
}

// An ended relationship and its successor can share a root. Never let the
// database's row order override an explicit link or decide an ambiguous case.
function relationshipForEvidence(ctx, hold) {
  const subject = isPlainObject(hold.subject) ? hold.subject : {}
  const ids = [hold.continuationId, subject.continuationId].filter(value => value != null)
  const root = subject.oldRootRecordId
  const position = subject.newRootKeyDigest
  const present = value => nonBlankString(value) && value === value.trim()
  if (ids.some(id => !present(id) || id !== ids[0]) || (root != null && !present(root))) return null
  // For a candidate without a named link, the original record by itself cannot
  // distinguish an unrelated move to a different position.
  if (!ids.length && (!isCandidateKind(hold.kind) || !present(root) || !present(position))) return null
  const matches = ctx.consult.continuations.filter(entry => ids.length
    ? entry.id === ids[0] : entry.oldRootRecordId === root)
  if (matches.length !== 1) return null
  const [entry] = matches
  if (!matchesEvidenceScope(entry, ctx.scope) || !present(entry.id)) return null
  if (root != null && entry.oldRootRecordId !== root) return null
  if (position != null && (!present(position) || entry.newRootKeyDigest !== position)) return null
  if (!ids.length && hold.pairingFingerprint != null
    && (!present(hold.pairingFingerprint) || hold.pairingFingerprint !== entry.pairingFingerprint)) return null
  return entry
}

/**
 * The evidence behind one hold: the CURRENT side from its stored computation and the HISTORY side
 * from a verified relationship, else `history_unknown`. There is no 2c store (§3), so
 * `demand_evidence_store` never answers here. One page; `cursor` is accepted and `next` is always null.
 */
async function readHoldEvidence(ctx, holdId, query = {}) {
  assertContext(ctx)
  const id = trimmed(holdId)
  if (!id) throw requestInvalid('holdId')
  if (query.cursor !== undefined && query.cursor !== null && query.cursor !== '' && String(query.cursor) !== '0') throw requestInvalid('cursor', 'the evidence has one page')
  const hold = await readHoldById(ctx, id)
  if (hold.id !== id || !matchesEvidenceScope(hold, ctx.scope)) throw holdNotFound()
  const detail = isPlainObject(hold.detail) ? hold.detail : {}
  const demand = isPlainObject(detail.demand) ? detail.demand : null
  const current = demand
    ? {
      completeness: { status: demand.completenessStatus === undefined ? null : demand.completenessStatus, relevantComplete: demand.relevantComplete === true, unusableReason: demand.unusableReason === undefined ? null : demand.unusableReason },
      classification: demand.classification === undefined ? null : demand.classification,
      observations: observationsOfDemand(demand),
      relevantObservationDigests: Array.isArray(demand.relevantObservationDigests) ? demand.relevantObservationDigests : [],
      subTokens: Array.isArray(demand.subTokens) ? demand.subTokens : [],
    }
    : {
      completeness: { status: null, relevantComplete: false, unusableReason: detail.unusableReason === undefined ? null : detail.unusableReason },
      classification: null,
      observations: [],
      relevantObservationDigests: Array.isArray(detail.observationDigests) ? detail.observationDigests : [],
      subTokens: [],
      rules: Array.isArray(detail.rules) ? detail.rules : [],
      expandedOccurrences: Array.isArray(detail.expandedOccurrences) ? detail.expandedOccurrences : [],
    }
  let history = { status: 'history_unknown' }
  const named = relationshipForEvidence(ctx, hold)
  if (named) {
    const snapshot = isPlainObject(named.evidenceSnapshot) ? named.evidenceSnapshot : null
    history = {
      status: 'relationship_snapshot',
      continuationId: named.id,
      continuationStatus: named.status,
      confirmedAt: named.confirmedAt || null,
      evidenceHistoryStatus: named.evidenceHistoryStatus || 'history_unknown',
      observations: snapshot ? observationsOfDemand(snapshot.demand) : [],
      comparison: snapshot && isPlainObject(snapshot.comparison) ? snapshot.comparison : null,
    }
  }
  await ctx.audit.append(auditReadRow(ctx, REFRESH_DECISION_AUDIT.modes.evidenceRead, {
    operation: 'refresh_evidence_read',
    kind: hold.kind,
    holdStatus: hold.status,
    historyStatus: history.status,
    observationCount: current.observations.length,
  }))
  return Object.freeze({ holdId: hold.id, kind: hold.kind, status: hold.status, current, history, next: null })
}

// ── GET continuations/:id ─────────────────────────────────────────────────────────────────────────

async function readContinuation(ctx, continuationId) {
  assertContext(ctx)
  const id = trimmed(continuationId)
  if (!id) throw requestInvalid('continuationId')
  const found = await readContinuationById(ctx, id)
  const holds = ctx.consult.holds.filter((hold) => hold.continuationId === id).map((hold) => ({ id: hold.id, kind: hold.kind, status: hold.status, confirmable: hold.confirmable === true, runbookOnly: hold.runbookOnly === true, fingerprint: hold.fingerprint }))
  await ctx.audit.append(auditReadRow(ctx, REFRESH_DECISION_AUDIT.modes.continuationRead, {
    operation: 'continuation_read',
    status: found.continuation.status,
    revision: found.continuation.revision,
    memberCount: found.members.length,
    openHoldCount: holds.filter((hold) => hold.status === 'open').length,
  }))
  return Object.freeze({ continuation: found.continuation, members: found.members, holds })
}

// ── the pre-transaction refusals shared by confirm and end ────────────────────────────────────────

function assertPilot(consult) {
  if (!(consult.pilot && consult.pilot.enabled === true)) {
    throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.NOT_PILOT, 'this project is not a pilot of the batch refresh; a relationship cannot be confirmed for it', { governed: consult.governed === true, partial: false })
  }
}

function assertNoRecoveryPending(consult) {
  const recovery = previewRecoveryOf(consult)
  if (recovery) {
    throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.RECOVERY_PENDING, 'an earlier execution of this project did not finish cleanly; nothing is decided until it is recovered', {
      state: 'failed_pending_recovery',
      openExecutions: recovery.openExecutions,
      partial: false,
    })
  }
}

function runbookOnlyHolds(consult) {
  return consult.holds.filter((hold) => hold.status === 'open' && hold.runbookOnly === true)
}

function assertNoRunbookOnlyHoldForConfirm(consult) {
  const runbook = runbookOnlyHolds(consult)
  if (runbook.length > 0) {
    throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.CONFIRM_NOT_ALLOWED, 'this project has a relationship escalated to specialist repair; no relationship is confirmed until the runbook closes it', {
      reason: 'runbook_only_hold_open',
      holdCount: runbook.length,
      partial: false,
    })
  }
}

function decisionHooks(ctx, { mode, subjectIdOf, detailOf }) {
  return {
    bumpWithin: (trx, scopeKey, options) => ctx.projectWriteLock.bumpGenerationWithin(trx, scopeKey, options),
    // E09: the audit row rides the decision's own transaction handle; its failure rolls the decision back.
    auditWithin: (trx, event) => ctx.audit.appendWithin(trx, {
      tenantId: ctx.scope.tenantId,
      action: REFRESH_DECISION_AUDIT.decisionAction,
      actor: ctx.actorId,
      subjectId: subjectIdOf(event),
      mode,
      detail: { ...detailOf(event), tenantClaimVerified: ctx.tenantClaimVerified === true },
    }),
  }
}

// ── POST continuations/confirm ────────────────────────────────────────────────────────────────────

function normalizeConfirmBody(body) {
  if (!isPlainObject(body)) throw requestInvalid('body', 'request must be an object')
  const holdId = trimmed(body.holdId)
  if (!holdId) throw requestInvalid('holdId')
  const echo = {}
  for (const field of ['holdFingerprint', 'comparisonFingerprint', 'evidenceFingerprint']) {
    const value = trimmed(body[field])
    if (!value) throw requestInvalid(field, `${field} is required: a confirm binds to what the server last computed`)
    echo[field] = value
  }
  const readReceipt = trimmed(body.readReceipt)
  if (!readReceipt) throw requestInvalid('readReceipt', 'readReceipt is required: a confirm needs the pages it read')
  const candidateId = body.candidateId === undefined || body.candidateId === null ? null : trimmed(body.candidateId)
  if (body.candidateId !== undefined && body.candidateId !== null && !candidateId) throw requestInvalid('candidateId')
  let continuation = null
  if (body.continuation !== undefined && body.continuation !== null) {
    if (!isPlainObject(body.continuation) || !trimmed(body.continuation.id) || !Number.isInteger(body.continuation.revision) || body.continuation.revision < 1) {
      throw requestInvalid('continuation', 'continuation needs { id, revision }')
    }
    continuation = { id: body.continuation.id.trim(), revision: body.continuation.revision }
  }
  let basis = null
  if (body.basis !== undefined && body.basis !== null) {
    if (!isPlainObject(body.basis) || !DEMAND_BASES.includes(body.basis.kind)) throw requestInvalid('basis.kind', 'basis.kind must be a phase-1 demand basis token')
    if (body.basis.note !== undefined && body.basis.note !== null && typeof body.basis.note !== 'string') throw requestInvalid('basis.note')
    basis = { kind: body.basis.kind, ...(typeof body.basis.note === 'string' ? { note: body.basis.note } : {}) }
  }
  let acknowledge = null
  if (body.acknowledge !== undefined && body.acknowledge !== null) {
    if (!isPlainObject(body.acknowledge) || (body.acknowledge.historyUnknown !== undefined && typeof body.acknowledge.historyUnknown !== 'boolean')) throw requestInvalid('acknowledge')
    acknowledge = { historyUnknown: body.acknowledge.historyUnknown === true }
  }
  return Object.freeze({ holdId, echo, readReceipt, candidateId, continuation, basis, acknowledge })
}

/**
 * The confirm (§8.2 + §8.3): refusals before the transaction in the module header's order, then the store's
 * transaction with the lock's in-transaction bump and the audit row on the same handle. Answers 201's body.
 */
async function confirm(ctx, body, recheckAccess) {
  assertDecisionContext(ctx)
  if (!ctx.receipts || typeof ctx.receipts.verify !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.RECEIPT_STORE_UNAVAILABLE, 'read receipts are not wired; nothing is confirmed without them', { reason: 'receipts' })
  if (typeof recheckAccess !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'relationship confirmation requires an access check', { reason: 'continuation_confirm_access' })
  const registration = decisionRegistration(ctx, 'continuation_confirm_registration')
  const input = normalizeConfirmBody(body)
  const { consult } = ctx
  assertPilot(consult)
  assertNoRecoveryPending(consult)
  assertNoRunbookOnlyHoldForConfirm(consult)
  const hold = await readHoldById(ctx, input.holdId)
  if (hold.status !== 'open') throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.CONFIRM_STALE, 'the hold being confirmed is no longer open; read the page again', { reason: 'hold_not_open', status: hold.status })
  let mode
  if (hold.kind === 'continuation_candidate') {
    if (input.continuation) throw requestInvalid('continuation', 'a candidate confirm names no continuation')
    if (!input.candidateId) throw requestInvalid('candidateId', 'candidateId is required for a candidate')
    if (!input.basis) throw requestInvalid('basis', 'basis is required for a candidate')
    mode = 'confirm'
  } else if (hold.kind === 'relationship_reconfirm') {
    if (!input.continuation) throw requestInvalid('continuation', 'a re-confirm names the relationship { id, revision }')
    if (input.candidateId) throw requestInvalid('candidateId', 'a re-confirm carries no candidateId')
    if (input.continuation.id !== hold.continuationId) throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.CONFIRM_STALE, 'the hold names another relationship; read the page again', { reason: 'continuation' })
    mode = 'reconfirm'
  } else {
    throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.CONFIRM_NOT_ALLOWED, 'this hold has no confirm control', { reason: 'kind', kind: hold.kind })
  }
  if (hold.confirmable !== true) {
    throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.CONFIRM_NOT_ALLOWED, 'this hold has no confirm control', { reason: 'not_confirmable', kind: hold.kind, notConfirmableReason: hold.notConfirmableReason || null })
  }
  if (mode === 'confirm' && input.candidateId !== (hold.pairingFingerprint || null)) {
    throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.CONFIRM_STALE, 'the candidate being confirmed is not the one the server computes; read the page again', { reason: 'candidate' })
  }
  if (holdHistory(hold.detail) === 'history_unknown' && !(input.acknowledge && input.acknowledge.historyUnknown === true)) {
    throw requestInvalid('acknowledge.historyUnknown', 'the history of this demand is unknown; the confirm must acknowledge it')
  }
  const receipt = await verifyDecisionReceipt(ctx, input.readReceipt, hold)
  if (!receipt.ok) {
    throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.READ_RECEIPT_INCOMPLETE, 'the read receipt does not cover every page of this hold; read the whole hold, then confirm', {
      reason: receipt.reason,
      pagesServed: receipt.pagesServed,
      pageCount: receipt.pageCount,
      partial: false,
    })
  }
  if (hold.fingerprint !== input.echo.holdFingerprint || (hold.comparisonFingerprint || null) !== input.echo.comparisonFingerprint || (hold.evidenceFingerprint || null) !== input.echo.evidenceFingerprint) {
    throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.CONFIRM_STALE, 'the hold being confirmed is no longer what the server computes; read the page again', { reason: 'fingerprint' })
  }
  const sourceIdentity = refreshSourceIdentity({ action: ctx.action, tenantId: ctx.scope.tenantId })
  const hooks = decisionHooks(ctx, {
    mode: mode === 'confirm' ? REFRESH_DECISION_AUDIT.modes.confirmed : REFRESH_DECISION_AUDIT.modes.reconfirmed,
    subjectIdOf: (event) => event.continuationId,
    detailOf: (event) => ({
      operation: event.operation,
      revision: event.revision,
      memberCount: Number.isInteger(event.memberCount) ? event.memberCount : 0,
      comparisonOutcome: nonBlankString(event.comparisonOutcome) ? event.comparisonOutcome : 'unknown',
      historyStatus: nonBlankString(event.historyStatus) ? event.historyStatus : 'history_unknown',
      ...(nonBlankString(event.previousStatusReason) ? { previousStatusReason: event.previousStatusReason } : {}),
      holdCount: 1,
    }),
  })
  // PR-8 review fix N1-b (round 2): the candidate confirm creates a relationship, so the store re-reads the pilot marker
  // on its own transaction handle under the state-row lock (the route hands the governance reader's `readPilotWithin`,
  // bound to this scope); `assertPilot(consult)` above stays the fast, earlier picture. Without the hook the store
  // refuses 501 `pilot_read_within` before any statement. Pre-pilot fix batch 8(a) (R-91): the RE-CONFIRM re-activates
  // a relationship, so it hands the store the same in-transaction read — NOT_PILOT is decided under the lock on both.
  await requireChangeAccess(recheckAccess)
  const options = {
    bumpWithin: hooks.bumpWithin,
    pilotWithin: ctx.readPilotWithin,
    ...guardedChangeHooks(registration, hooks.auditWithin, recheckAccess),
  }
  const common = { ...ctx.scope, holdId: hold.id, confirmedBy: ctx.actorId, echo: input.echo, sourceIdentity }
  const decided = mode === 'confirm'
    ? await ctx.store.confirmContinuation({ ...common, basis: input.basis }, options)
    : await ctx.store.reconfirmContinuation({ ...common, continuationId: input.continuation.id, revision: input.continuation.revision }, options)
  return Object.freeze({
    continuationId: decided.continuationId,
    revision: decided.revision,
    holdId: decided.holdId,
    memberCount: Number.isInteger(decided.memberCount) ? decided.memberCount : null,
    decisionVersion: decided.decisionVersion,
    generation: decided.generation ? decided.generation.generation : null,
    state: 'confirmed_pending_execution',
    nextStep: 'preview_again',
  })
}

// ── POST holds/:holdId/keep ───────────────────────────────────────────────────────────────────────

/** 「暂不处理」: the hold stays open, nothing changes; ONE audit row says the puller looked and kept it. */
async function keepHold(ctx, holdId, body = {}, recheckAccess) {
  assertContext(ctx)
  if (typeof ctx.store.recordKeptHold !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'the continuation store cannot keep a hold', { reason: 'decision_store' })
  if (typeof ctx.audit.appendWithin !== 'function') throw new StockPreparationRefreshDecisionError(501, 'AUDIT_STORE_UNAVAILABLE', 'keeping a hold requires a transactional audit', { reason: 'append_within' })
  if (typeof recheckAccess !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'keeping a hold requires an access check', { reason: 'keep_access' })
  const registration = decisionRegistration(ctx, 'keep_registration')
  const id = trimmed(holdId)
  if (!id) throw requestInvalid('holdId')
  if (!isPlainObject(body)) throw requestInvalid('body', 'request must be an object')
  const echo = body.holdFingerprint === undefined || body.holdFingerprint === null ? null : trimmed(body.holdFingerprint)
  if (body.holdFingerprint !== undefined && body.holdFingerprint !== null && !echo) throw requestInvalid('holdFingerprint')
  const hold = await readHoldById(ctx, id)
  if (hold.status !== 'open') throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.CONFIRM_STALE, 'the hold is no longer open; read the page again', { reason: 'hold_not_open', status: hold.status })
  if (echo && echo !== hold.fingerprint) throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.CONFIRM_STALE, 'the hold is no longer what the server computes; read the page again', { reason: 'hold_fingerprint' })
  // Older callers may keep without echoing a fingerprint. That still records a
  // queue decision, but supplies no evidence of the intake the operator saw.
  const bindArchive = ctx.standaloneKeepArchive === true && registration && echo && hold.kind === 'content_change'
  const hooks = decisionHooks(ctx, {
    mode: REFRESH_DECISION_AUDIT.modes.kept,
    subjectIdOf: event => event.holdId,
    detailOf: event => ({
      operation: event.operation, kind: event.kind,
      confirmable: event.confirmable === true, runbookOnly: event.runbookOnly === true,
      ...(bindArchive && event.registrationId === ctx.registrationId && Number.isSafeInteger(event.snapshotVersion) && event.snapshotVersion > 0
        ? { registrationId: ctx.registrationId, snapshotVersion: event.snapshotVersion } : {}),
    }),
  })
  await requireChangeAccess(recheckAccess)
  const recorded = await ctx.store.recordKeptHold({
    ...ctx.scope, holdId: id, holdFingerprint: hold.fingerprint,
  }, {
    ...guardedChangeHooks(registration, hooks.auditWithin, recheckAccess),
    ...(bindArchive ? {
      readKeepOriginWithin(trx, { scope, state, row }) {
        const { readStandaloneKeepOriginWithin } = require('./stock-preparation-selected-runtime-source.cjs')
        return readStandaloneKeepOriginWithin(trx, {
          scope: { ...scope, registrationId: ctx.registrationId }, action: ctx.action, state, row, observed: ctx.consult.state,
        })
      },
    } : {}),
  })
  if (recorded?.kept !== true || recorded.holdId !== id) {
    throw new StockPreparationRefreshDecisionError(503, REFRESH_DECISION_ERROR_CODES.STORE_FAILED, 'the hold receipt could not be verified', { reason: 'keep_receipt' })
  }
  return Object.freeze({ kept: true, holdId: id })
}

// ── POST continuations/:id/end ────────────────────────────────────────────────────────────────────

function normalizeEndBody(body) {
  if (!isPlainObject(body)) throw requestInvalid('body', 'request must be an object')
  if (!Number.isInteger(body.revision) || body.revision < 1) throw requestInvalid('revision', 'revision must be a positive integer')
  if (!END_OUTCOMES.includes(body.outcome)) throw requestInvalid('outcome', 'outcome is not an end outcome')
  if (body.note !== undefined && body.note !== null && typeof body.note !== 'string') throw requestInvalid('note')
  // The hold a release decides from, as the page showed it (PR-4 review B1): both keys or neither; a release
  // without them binds to the request's own consult (below); any other outcome carries none.
  const factsGiven = ['factsHoldId', 'factsHoldFingerprint'].filter((field) => body[field] !== undefined && body[field] !== null)
  let facts = null
  if (factsGiven.length > 0) {
    if (body.outcome !== 'release_to_normal_refresh') throw requestInvalid(factsGiven[0], `${factsGiven[0]} names the hold a release decides from; this outcome carries none`)
    const holdId = trimmed(body.factsHoldId)
    const holdFingerprint = trimmed(body.factsHoldFingerprint)
    if (!holdId) throw requestInvalid('factsHoldId', 'factsHoldId must name the open relationship_reconfirm hold the release decides from')
    if (!holdFingerprint) throw requestInvalid('factsHoldFingerprint', 'factsHoldFingerprint must repeat that hold\'s fingerprint')
    facts = Object.freeze({ holdId, holdFingerprint })
  }
  return Object.freeze({ revision: body.revision, outcome: body.outcome, note: typeof body.note === 'string' ? body.note : null, facts })
}

/**
 * The end (§8.4). `release_to_normal_refresh` is decided by the STORE, inside its transaction, from THE open
 * relationship_reconfirm hold naming the continuation as it is under the state-row lock (`new_position_removed`
 * with `componentNewPositionCount === 0`; PR-4 review B1 — the consult is a snapshot, a computation may land
 * after it). This module only BINDS the release to the hold the puller was shown: the body's `factsHoldId` +
 * `factsHoldFingerprint` (PR-7 sends them), else the request's own consult's open relationship_reconfirm hold —
 * the store refuses STALE `facts_moved` when the row under the lock is another one. The body cannot carry the
 * precondition itself (the route's allow-list refuses the key). `superseded_by_new_confirmation` is
 * confirm-only (the store refuses it before any statement).
 */
async function end(ctx, continuationId, body, recheckAccess) {
  assertDecisionContext(ctx)
  if (typeof recheckAccess !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'ending a relationship requires an access check', { reason: 'continuation_end_access' })
  const registration = decisionRegistration(ctx, 'continuation_end_registration')
  const id = trimmed(continuationId)
  if (!id) throw requestInvalid('continuationId')
  const input = normalizeEndBody(body)
  const { consult } = ctx
  assertNoRecoveryPending(consult)
  if (input.outcome === 'release_to_normal_refresh' && runbookOnlyHolds(consult).length > 0) {
    throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.END_OUTCOME_NOT_ADMISSIBLE, 'this project has a relationship escalated to specialist repair; nothing is released until the runbook closes it', {
      reason: 'runbook_only_hold_open',
      outcome: input.outcome,
      holdCount: runbookOnlyHolds(consult).length,
      partial: false,
    })
  }
  const found = await readContinuationById(ctx, id)
  let facts = input.facts
  if (input.outcome === 'release_to_normal_refresh' && !facts) {
    const about = consult.holds.filter((hold) => hold.status === 'open' && hold.kind === 'relationship_reconfirm' && hold.continuationId === id)
    if (about.length === 0) throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.END_OUTCOME_NOT_ADMISSIBLE, 'no open computation names this relationship; preview again, then end it', { reason: 'no_open_hold', outcome: input.outcome })
    const latest = sortHolds(about)[about.length - 1]
    facts = Object.freeze({ holdId: latest.id, holdFingerprint: latest.fingerprint })
  }
  const hooks = decisionHooks(ctx, {
    mode: REFRESH_DECISION_AUDIT.modes.ended,
    subjectIdOf: (event) => event.continuationId,
    detailOf: (event) => ({
      operation: event.operation,
      revision: event.revision,
      endedOutcome: event.endedOutcome,
      holdsResolved: Number.isInteger(event.holdsResolved) ? event.holdsResolved : 0,
      holdsEscalated: Number.isInteger(event.holdsEscalated) ? event.holdsEscalated : 0,
    }),
  })
  await requireChangeAccess(recheckAccess)
  const ended = await ctx.store.endContinuation({
    ...ctx.scope,
    continuationId: found.continuation.id,
    revision: input.revision,
    outcome: input.outcome,
    note: input.note,
    endedBy: ctx.actorId,
    ...(facts ? { facts } : {}),
  }, {
    bumpWithin: hooks.bumpWithin,
    ...guardedChangeHooks(registration, hooks.auditWithin, recheckAccess),
  })
  return Object.freeze({
    continuationId: ended.continuationId,
    status: 'ended',
    endedOutcome: ended.endedOutcome,
    holdsResolved: ended.holdsResolved,
    holdsEscalated: ended.holdsEscalated,
    decisionVersion: ended.decisionVersion,
    nextStep: 'preview_again',
  })
}

// ── step 5 PR-8: the change plan (design §10.3 (1)-(5), §13; plan §3.4 steps 2 and 5; register R-63) ────────────────
//
//   readChangePlanCurrent  GET  …/refresh/change-plans/current      the PROPOSAL the open content holds make (what a
//                                                                   confirm binds: hold ids, hold-set fingerprint, plan
//                                                                   fingerprint, source digest, the records paged) and
//                                                                   the CURRENT pending plan (its records with
//                                                                   baseline / before / after; for a written plan the
//                                                                   values the sheet holds NOW and their digest) —
//                                                                   audited before the receipt and the body
//   confirmChangePlan      POST …/refresh/change-plans/confirm      the whole open content-class hold set as ONE plan
//   completeChangeReview   POST …/refresh/change-reviews/complete   the review of the written plan, bound to the
//                                                                   content the sheet holds (the receipt over the
//                                                                   current diff + the digest echo)
// Same server-held context, receipts and hooks as the continuation decisions. Pull tier (D-14): the reviewer is the
// puller (plan §10); the same person may confirm and review — two operations, two audit rows (C11).

const RECORD_PAGE_LIMIT_DEFAULT = 100
const RECORD_PAGE_LIMIT_MAX = 200

function changePlanNotFound() {
  return new StockPreparationRefreshDecisionError(404, REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_NOT_FOUND, 'no change plan of this project answers to that id', { field: 'changePlanId' })
}

function changePlanDecisionError(code, reason, extra = {}) {
  const messages = {
    [REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_STALE]: 'the change plan is no longer what the server computes; read the page again',
    [REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_NOT_ALLOWED]: 'this change cannot be confirmed as a change plan',
    [REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_STRUCTURE_CHANGE_PRESENT]: 'a structure change is open on this project; a content change plan is not confirmed while it is',
    [REFRESH_DECISION_ERROR_CODES.CHANGE_REVIEW_STALE]: 'the change being reviewed is no longer what the sheet holds; read the page again',
    [REFRESH_DECISION_ERROR_CODES.CHANGE_REVIEW_BLOCKED]: 'something else on this project is still open; the review completes after it',
  }
  return new StockPreparationRefreshDecisionError(409, code, messages[code] || 'refused', { ...(reason ? { reason } : {}), partial: false, ...extra })
}

function templateOf(ctx) {
  return normalizeStockPreparationTemplate(ctx.action && ctx.action.template ? ctx.action.template : STOCK_PREPARATION_MAIN_TABLE_TEMPLATE)
}

// The human columns a record's presence booleans name (the template's human band; values never leave as values).
function humanFieldIdsOf(template) {
  return derivePackAwarePlmWritableFields({ templateFields: template.fields }).humanPreservedFieldIds
}

function isBlankCell(value) {
  return value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
}

// Read the table-action reader's non-enumerable bit without importing the table-action runtime.
const EXISTING_ROW_AMBIGUOUS_FIELDS = Symbol.for('metasheet.stock-preparation.existingRow.ambiguousFields')

// The exact held key, including its discriminator, must already match one unique live row.
// Recompute only its position here. As in verifyPullRowIdentity, a separator inside an id
// is not a suffix. Never strip a suffix for record lookup or the uniqueness check.
function proposalPositionMatches(projectNo, path, key) {
  const suffix = /::duplicate:(?:sourceDetail|pathParent|sortLine):sha16:[a-f0-9]{16}$/.exec(key)
  const base = suffix ? key.slice(0, suffix.index) : key
  if (pairing.__internals.expectedKeyForTokens(projectNo, path) === base) return true

  // Named BOM relationships carry one configuration per edge in the held key. They use
  // the expander's other canonical shape, not a legacy duplicate suffix.
  if (suffix || path.length < 2) return false
  let configs
  try { configs = JSON.parse(key)?.relationshipConfigs } catch { return false }
  return Array.isArray(configs) && configs.length === path.length - 1
    && configs.every(config => nonBlankString(config) && config === config.trim())
    && makeIdempotencyKey(projectNo, path.at(-1), path.at(-2), path, configs) === key
}

// Advice on the private proposal only. Neither the hold nor the plan fingerprint covers the volatile
// observations (record version and human cells). Compare them to the same sheet read used by this page.
// Never attach a pack field name, its value, the reason for a failed check or any of this to the plan.
function proposalDispositionCheck({ ctx, refresh, proposal, template, templateFields, rows }) {
  const manual = () => 'manual'
  const { installedFieldProperties, action } = ctx
  const target = action?.target
  // Only a successful strict probe distinguishes "no pack" ([]) from an unavailable projection.
  // An unresolved candidate can concern any descendant, even if the proposal itself has no candidates.
  if (refresh.status !== 'pending_confirmation' || proposal.blocked || !nonBlankString(proposal.holdSetFingerprint)
    || !nonBlankString(proposal.sourceContentDigest)
    || !Array.isArray(installedFieldProperties) || target?.sheetId !== ctx.scope.sheetId || !isPlainObject(target.fieldIdMap)
    || proposal.classes.open.length !== proposal.classes.content.length
    || proposal.classes.content.some(hold => hold.kind === 'candidate_content_differs')) return manual

  const ownership = derivePackAwarePlmWritableFields({ templateFields: template.fields, installedFieldProperties })
  const { humanPreservedFieldIds: human, packPlmWritableFieldIds, packHumanPreservedFieldIds } = ownership
  // Duplicate, unknown and unclassified installed columns cannot be proven machine-owned.
  if (packPlmWritableFieldIds.length + packHumanPreservedFieldIds.length !== installedFieldProperties.length) return manual
  const known = new Set([...template.fields.map(field => field.id), ...packPlmWritableFieldIds, ...packHumanPreservedFieldIds])
  const physical = Object.values(target.fieldIdMap)
  if (physical.length && (new Set(physical).size !== physical.length
    || [...human, ...MACHINE_WRITEBACK_FIELD_IDS].some(id => !nonBlankString(target.fieldIdMap[id])))) return manual

  const observations = new Map()
  const keyCounts = new Map()
  for (const hold of proposal.classes.content) {
    if (hold.kind !== 'content_change') continue
    const { detail } = hold
    observations.set(detail.recordId, observations.has(detail.recordId) ? null : detail)
    keyCounts.set(detail.key, 0)
  }
  // Check uniqueness across the entire sheet, not just this page. Keep the existing last-row lookup
  // for the legacy presence flags and the written-plan digest unchanged.
  const seenIds = new Set()
  for (const row of rows) {
    const id = pairing.recordRefOf(row)?.id
    if (seenIds.has(id)) observations.delete(id)
    if (observations.has(id)) seenIds.add(id)
    const key = row?.idempotencyKey
    if (keyCounts.has(key)) keyCounts.set(key, keyCounts.get(key) + 1)
  }
  const triggers = new Set(pairing.contentTriggerFieldIds({ template }))
  return (record, row) => {
    const detail = observations.get(record.recordId)
    if (!detail || !row || row[EXISTING_ROW_AMBIGUOUS_FIELDS] || record.inContinuation || record.root || keyCounts.get(record.key) !== 1
      || !['component_identity_conflict', 'plm_system_refresh'].includes(detail.reason)
      || !Number.isSafeInteger(detail.recordVersion) || detail.recordVersion < 1
      || detail.recordVersion !== pairing.recordRefOf(row)?.version
      || row.projectNo !== ctx.scope.projectNo || row.idempotencyKey !== record.key || row.active !== true
      || !Number.isFinite(row.totalQuantity) || row.totalQuantity <= 0) return 'manual'
    const path = pairing.pathTokensOf(row)
    // A path and its component can move together without changing the stored key.
    if (!path || !proposalPositionMatches(ctx.scope.projectNo, path, record.key)
      || path[path.length - 1] !== row.componentSourceId
      || (path.length > 1 ? path[path.length - 2] !== row.parentSourceId : !isBlankCell(row.parentSourceId))) return 'manual'
    const flags = detail.humanColumnsPresent
    if (!isPlainObject(flags) || Object.keys(flags).length !== human.length
      || human.some(id => flags[id] !== false || !isBlankCell(row[id]))
      || MACHINE_WRITEBACK_FIELD_IDS.some(id => !isBlankCell(row[id]))
      || Object.keys(row).some(id => !known.has(id) && !isBlankCell(row[id]))) return 'manual'
    for (const [id, { before, after }] of Object.entries(record.fields)) {
      if (!triggers.has(id) || row[id] !== before) return 'manual'
      if (templateFields.get(id)?.type === 'number') {
        if (!Number.isFinite(before) || !Number.isFinite(after) || before < 0 || after < 0 || before === after) return 'manual'
      } else if (!nonBlankString(before) || !nonBlankString(after) || before.trim() === after.trim()) return 'manual'
    }
    return 'verified'
  }
}

// The consult's OPEN holds by class (the confirm's set is EXACTLY the content-class ones).
function holdClassesOf(consult) {
  const open = consult.holds.filter((hold) => hold.status === 'open')
  return {
    open,
    content: open.filter(pairing.isContentClassHold),
    structure: open.filter(pairing.isStructureClassHold),
    runbook: open.filter((hold) => hold.runbookOnly === true),
  }
}

// THE PROPOSAL: the record set the open content holds describe and the fingerprint a confirm must echo (the same pure
// derivation the store repeats under the lock). `blocked` names why no confirm can succeed right now (a values-free
// token), so the page shows it instead of offering a control that is refused.
function proposalOf(ctx) {
  const { consult } = ctx
  const classes = holdClassesOf(consult)
  const state = consult.state || {}
  const sourceContentDigest = state.lastComputationSourceContentDigest || null
  let records = []
  let recordsBlocked = null
  try {
    records = pairing.changePlanRecordsFromHolds(classes.content)
  } catch (error) {
    recordsBlocked = error && error.details && error.details.reason === 'record_unbound' ? 'record_unbound' : 'records_malformed'
  }
  // The token names what the confirm would refuse FIRST (confirmChangePlan's own order: recovery, S25, C07, the empty
  // set, the record binding, then the echoes), so the page never offers a control the server refuses for another reason.
  let blocked = null
  if (previewRecoveryOf(consult)) blocked = 'recovery_pending'
  else if (classes.runbook.length > 0) blocked = 'runbook_only_hold_open'
  else if (classes.structure.length > 0) blocked = 'structure_change_present'
  else if (classes.content.length === 0) blocked = 'no_content_hold'
  else if (recordsBlocked) blocked = recordsBlocked
  else if (!sourceContentDigest) blocked = 'source_unknown'
  return {
    classes,
    records,
    blocked,
    holdSetFingerprint: state.holdSetFingerprint || null,
    sourceContentDigest,
    planFingerprint: records.length > 0 && sourceContentDigest
      ? pairing.changePlanFingerprintOf({ projectNo: ctx.scope.projectNo, records, sourceContentDigest })
      : null,
  }
}

// One page of a record list (the proposal and each plan page on the SAME cursor; a list shorter than the cursor answers
// an empty page — the caller refuses a cursor past EVERY list).
function recordPage(records, { cursor, limit }) {
  const pageCount = Math.max(1, Math.ceil(records.length / limit))
  const start = cursor * limit
  return { slice: cursor < pageCount ? records.slice(start, start + limit) : [], page: Object.freeze({ index: cursor, count: pageCount, size: limit, next: cursor + 1 < pageCount ? cursor + 1 : null }) }
}

// Governance reads pending summaries in one snapshot. The later private by-id read accepts ANY
// status, so a review, replacement or apply between those reads must invalidate the whole page.
// Older projections can omit metadata. Compare the supplied scalar fields, including explicit nulls.
const PLAN_SNAPSHOT_FIELDS = Object.freeze([
  'planFingerprint', 'sourceContentDigest', 'plannedContentDigest', 'holdSetFingerprint',
  'recordCount', 'writeRecordCount', 'reviewBaselineDigest', 'writtenContentDigest',
  'confirmedAt', 'confirmedBy', 'executionId', 'writtenAt',
])

function matchesPendingPlan(summary, plan) {
  if (plan.status !== summary.status || PLAN_SNAPSHOT_FIELDS.some(key => Object.hasOwn(summary, key) && summary[key] !== plan[key])
    || !Array.isArray(plan.recordSet) || plan.recordSet.length !== plan.recordCount
    || (Object.hasOwn(summary, 'absorbedCount') && summary.absorbedCount !== plan.absorbedChangePlanIds?.length)) return false
  // A recovered plan has its own fingerprint scheme. Compare the stored fingerprint above
  // and use the store's write-only ids here so absorbed review rows never count as writes.
  const writeIds = writeRecordIdsOf(plan.recordSet)
  if (plan.writeRecordCount !== undefined && (plan.writeRecordCount < 1 || plan.writeRecordCount !== writeIds.length)) return false
  return !Object.hasOwn(summary, 'recordIds') || (Array.isArray(summary.recordIds)
    && summary.recordIds.length === writeIds.length && writeIds.every((id, index) => id === summary.recordIds[index]))
}

async function readPendingChangePlans(ctx) {
  const pending = ctx.consult.changePlans
  const moved = () => changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_STALE, 'plan_moved')
  const outsideScope = row => ['tenantId', 'sheetId', 'projectNo'].some(key => Object.hasOwn(row, key) && row[key] !== ctx.scope[key])
  if (!Array.isArray(pending) || pending.length > CHANGE_PLAN_PENDING_STATUSES.length) throw moved()
  const ids = new Set()
  const statuses = new Set()
  for (const summary of pending) {
    if (!isPlainObject(summary) || !nonBlankString(summary.id) || summary.id !== summary.id.trim()
      || !CHANGE_PLAN_PENDING_STATUSES.includes(summary.status) || ids.has(summary.id) || statuses.has(summary.status)) throw moved()
    if (outsideScope(summary)) throw changePlanNotFound()
    ids.add(summary.id)
    statuses.add(summary.status)
  }
  const plans = []
  for (const summary of pending.slice().sort((left, right) => compareStrings(left.status, right.status))) {
    let plan
    try {
      plan = await ctx.store.readChangePlan({
        ...ctx.scope, changePlanId: summary.id, ...(summary.status === 'written' ? { includeReviewOrigin: true } : {}),
      })
    } catch (error) {
      throw translateByIdRead(error, changePlanNotFound)
    }
    if (!isPlainObject(plan) || plan.id !== summary.id || outsideScope(plan)) throw changePlanNotFound()
    if (!matchesPendingPlan(summary, plan) || plan.recordSet.some(record => !nonBlankString(record?.recordId))) throw moved()
    // Plan and content digests ignore array order. Page in the writer's canonical order so
    // the same receipt cannot credit two pages showing the same row after a reordering.
    const recordSet = plan.recordSet.slice().sort((left, right) => compareStrings(left.recordId, right.recordId))
    if (recordSet.some((record, index) => index > 0 && record.recordId === recordSet[index - 1].recordId)) throw moved()
    plans.push({ ...plan, recordSet })
  }
  return plans
}

// A link to an independently audited read, never an inline copy of the original confirmation.
function reviewOriginOf(plan) {
  if (plan.status !== 'written' || !isPlainObject(plan.reviewOrigin)) return null
  const { kind, result, executionId, planFingerprint, confirmedRecordCount } = plan.reviewOrigin
  const direct = kind === 'original'
  if ((!direct && kind !== 'recovery') || !(direct ? ['succeeded', 'landed'] : ['mixed', 'unknown', 'landed']).includes(result)
    || typeof executionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(executionId) || executionId !== plan.executionId
    || typeof planFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(planFingerprint) || (planFingerprint === plan.planFingerprint) !== direct
    || !Number.isSafeInteger(confirmedRecordCount) || confirmedRecordCount > CHANGE_PLAN_RECORD_CEILING
    || !Number.isSafeInteger(plan.writeRecordCount) || plan.writeRecordCount < 1 || confirmedRecordCount < plan.writeRecordCount
    || (result !== 'mixed' && confirmedRecordCount !== plan.writeRecordCount)) return null
  return { kind, result, executionId, planFingerprint, confirmedRecordCount }
}

// A board revisit asks only about the latest empty computation. Audit that
// request even when a plan intervened. Never open its records or issue a
// written-plan receipt for a page the operator did not read.
async function readLatestQuantityReviewState(ctx) {
  assertContext(ctx)
  await ctx.audit.append(auditReadRow(ctx, REFRESH_DECISION_AUDIT.modes.changePlanRead, {
    operation: 'latest_quantity_review_read',
  }))
  const { consult } = ctx
  if (!Array.isArray(consult.holds) || consult.holds.length || !Array.isArray(consult.changePlans) || consult.changePlans.length) return null
  const refresh = refreshSummary(consult)
  if (refresh.counts?.pendingConfirm !== 0 || refresh.counts.openExecutions !== 0 || refresh.counts.pendingReviews !== 0) return null
  const proposal = proposalOf(ctx)
  if (proposal.blocked !== 'no_content_hold' || proposal.holdSetFingerprint !== null || proposal.records.length) return null
  return { refresh, sourceContentDigest: proposal.sourceContentDigest }
}

/**
 * GET …/refresh/change-plans/current (PRIVATE, pull tier). `query`: `{ recordCursor?, recordLimit?, receipt? }`, already
 * allow-listed. One audited read of the sheet (the table-action ownership wall runs first, in the context's
 * `readSheetRows`) whenever there is a record to show: per record which human columns hold a value (C01 「既有人工填写可
 * 见」, never the value) and, for a WRITTEN plan, the value the sheet holds now and the digest the review binds. Order
 * (PR-4 note 0): the audit row, then the receipt (a written plan's current diff, recorded as a pseudo-hold page:
 * id = plan id, fingerprint = plan fingerprint, comparison = written digest, evidence = current digest), then the body.
 * As with listHolds, the route rechecks access after audit and any prior receipt lookup.
 * It receives only whether this page carries proposal records needing a rules-binding check.
 * No receipt for a not-governed project (N4).
 */
async function readChangePlanCurrent(ctx, query = {}, recheckAccess = null) {
  assertContext(ctx)
  if (!ctx.receipts || typeof ctx.receipts.record !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.RECEIPT_STORE_UNAVAILABLE, 'read receipts are not wired; the change-plan page is not served without them', { reason: 'receipts' })
  if (typeof ctx.store.readChangePlan !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'the continuation store cannot read change plans', { reason: 'decision_store' })
  const limit = boundedInteger(query.recordLimit, { field: 'recordLimit', fallback: RECORD_PAGE_LIMIT_DEFAULT, min: 1, max: RECORD_PAGE_LIMIT_MAX })
  const cursor = boundedInteger(query.recordCursor, { field: 'recordCursor', fallback: 0, min: 0, max: 1000000 })
  const receiptId = trimmed(query.receipt)
  if (query.receipt !== undefined && query.receipt !== null && query.receipt !== '' && !/^[0-9a-f]{32}$/.test(String(query.receipt))) throw requestInvalid('receipt')
  const template = templateOf(ctx)
  const templateFields = plannerInternals.fieldMapForTemplate(template)
  const humanFieldIds = humanFieldIdsOf(template)
  const plans = await readPendingChangePlans(ctx)
  const refresh = refreshSummary(ctx.consult)
  const proposal = proposalOf(ctx)
  const written = plans.find((plan) => plan.status === 'written') || null
  const confirmed = plans.find((plan) => plan.status === 'confirmed') || null
  const longest = Math.max(1, Math.ceil(proposal.records.length / limit), ...plans.map((plan) => Math.ceil(plan.recordSet.length / limit)))
  if (cursor >= longest) throw requestInvalid('recordCursor', 'recordCursor is past the last page')
  // ONE sheet read for everything this page shows (the wall first, inside the context's reader).
  const needsSheet = proposal.records.length > 0 || plans.length > 0
  let rows = []
  if (needsSheet) {
    if (typeof ctx.readSheetRows !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'the sheet reader is not wired for the change-plan page', { reason: 'sheet_reader' })
    rows = await ctx.readSheetRows()
  }
  const rowsById = new Map(rows.map(row => [pairing.recordRefOf(row)?.id, row]).filter(([id]) => id))
  const presenceOf = (recordId) => {
    const row = rowsById.get(recordId)
    return row ? Object.fromEntries(humanFieldIds.map((fieldId) => [fieldId, !isBlankCell(row[fieldId])])) : null
  }
  const currentContentDigest = written ? pairing.currentContentDigestOf({ records: written.recordSet, rowsByRecordId: rowsById, templateFields }) : null
  const proposalPage = recordPage(proposal.records, { cursor, limit })
  const dispositionCheck = proposalDispositionCheck({ ctx, refresh, proposal, template, templateFields, rows })
  const planView = (plan) => {
    const paged = recordPage(plan.recordSet, { cursor, limit })
    const reviewOrigin = reviewOriginOf(plan)
    return {
      id: plan.id,
      status: plan.status,
      recordCount: plan.recordCount,
      writeRecordCount: plan.writeRecordCount,
      planFingerprint: plan.planFingerprint,
      reviewBaselineDigest: plan.reviewBaselineDigest,
      absorbedChangePlanIds: plan.absorbedChangePlanIds,
      confirmedAt: plan.confirmedAt,
      confirmedBySelf: plan.confirmedBy === ctx.actorId,
      writtenAt: plan.writtenAt,
      writtenContentDigest: plan.writtenContentDigest,
      ...(reviewOrigin ? { reviewOrigin } : {}),
      ...(plan.status === 'written' ? { currentContentDigest, contentMatchesWrite: currentContentDigest === plan.writtenContentDigest } : {}),
      recordPage: paged.page,
      records: paged.slice.map((record) => {
        const row = rowsById.get(record.recordId)
        return {
          recordId: record.recordId,
          key: record.key,
          root: record.root === true,
          inContinuation: record.inContinuation || null,
          present: Boolean(row),
          humanColumnsPresent: presenceOf(record.recordId),
          fields: Object.fromEntries(Object.entries(record.fields || {}).map(([fieldId, cell]) => [fieldId, {
            baseline: cell.baseline !== undefined ? cell.baseline : cell.before,
            before: cell.before,
            after: cell.after,
            reviewOnly: cell.reviewOnly === true,
            ...(plan.status === 'written' ? { current: row ? (row[fieldId] === undefined ? null : row[fieldId]) : null } : {}),
          }])),
        }
      }),
    }
  }
  const body = {
    refresh,
    proposal: {
      blocked: proposal.blocked,
      holdIds: proposal.classes.content.map((hold) => hold.id).sort(),
      holdSetFingerprint: proposal.holdSetFingerprint,
      planFingerprint: proposal.planFingerprint,
      sourceContentDigest: proposal.sourceContentDigest,
      recordCount: proposal.records.length,
      structureHoldOpen: proposal.classes.structure.length > 0,
      runbookHoldOpen: proposal.classes.runbook.length > 0,
      candidates: proposal.classes.content.filter((hold) => hold.kind === 'candidate_content_differs').map((hold) => ({ holdId: hold.id, candidateId: hold.pairingFingerprint || null, history: holdHistory(hold.detail) })),
      recordPage: proposalPage.page,
      records: proposalPage.slice.map((record) => ({
        ...record,
        present: rowsById.has(record.recordId),
        humanColumnsPresent: presenceOf(record.recordId),
        dispositionCheck: dispositionCheck(record, rowsById.get(record.recordId)),
      })),
    },
    current: {
      confirmed: confirmed ? planView(confirmed) : null,
      written: written ? planView(written) : null,
    },
  }
  // The audit row FIRST (PR-4 note 0), then the receipt, then the body.
  await ctx.audit.append(auditReadRow(ctx, REFRESH_DECISION_AUDIT.modes.changePlanRead, {
    operation: 'change_plan_read',
    page: cursor,
    proposalRecords: proposal.records.length,
    proposalHolds: proposal.classes.content.length,
    pendingPlans: plans.length,
    writtenPlan: Boolean(written),
  }))
  const receiptInput = refresh.status === 'not_governed' || !written
    ? null
    : {
      receiptId,
      scope: receiptScope(ctx),
      actorId: ctx.actorId,
      pages: [{
        holdId: written.id,
        fingerprint: written.planFingerprint,
        comparisonFingerprint: written.writtenContentDigest,
        evidenceFingerprint: currentContentDigest,
        pairPageCount: Math.max(1, Math.ceil(written.recordSet.length / limit)),
        pairPageSize: limit,
        pairPageIndex: cursor,
      }],
    }
  const readReceipt = await issueReadReceipt(ctx.receipts, receiptInput,
    recheckAccess === null ? null : () => recheckAccess(Boolean(body.proposal?.records?.length)))
  return Object.freeze({ ...body, readReceipt })
}

function normalizeChangePlanConfirmBody(body) {
  if (!isPlainObject(body)) throw requestInvalid('body', 'request must be an object')
  if (!Array.isArray(body.holdIds) || body.holdIds.length === 0 || !body.holdIds.every(nonBlankString)) throw requestInvalid('holdIds', 'holdIds must name every open content hold of the proposal')
  const holdIds = body.holdIds.map((id) => id.trim())
  if (new Set(holdIds).size !== holdIds.length) throw requestInvalid('holdIds', 'a hold is named twice')
  const echo = {}
  for (const field of ['holdSetFingerprint', 'planFingerprint', 'sourceContentDigest']) {
    const value = trimmed(body[field])
    if (!value) throw requestInvalid(field, `${field} is required: a change plan binds to what the server last computed`)
    echo[field] = value
  }
  const readReceipt = trimmed(body.readReceipt)
  if (!readReceipt) throw requestInvalid('readReceipt', 'readReceipt is required: a confirm needs the pages it read')
  let candidates = []
  if (body.candidates !== undefined && body.candidates !== null) {
    if (!Array.isArray(body.candidates)) throw requestInvalid('candidates')
    candidates = body.candidates.map((entry, index) => {
      if (!isPlainObject(entry) || !trimmed(entry.holdId) || !trimmed(entry.candidateId)) throw requestInvalid(`candidates[${index}]`, 'a candidate decision needs { holdId, candidateId, basis }')
      if (!isPlainObject(entry.basis) || !DEMAND_BASES.includes(entry.basis.kind)) throw requestInvalid(`candidates[${index}].basis.kind`, 'basis.kind must be a phase-1 demand basis token')
      if (entry.basis.note !== undefined && entry.basis.note !== null && typeof entry.basis.note !== 'string') throw requestInvalid(`candidates[${index}].basis.note`)
      if (entry.acknowledge !== undefined && entry.acknowledge !== null && (!isPlainObject(entry.acknowledge) || (entry.acknowledge.historyUnknown !== undefined && typeof entry.acknowledge.historyUnknown !== 'boolean'))) {
        throw requestInvalid(`candidates[${index}].acknowledge`)
      }
      return Object.freeze({
        holdId: entry.holdId.trim(),
        candidateId: entry.candidateId.trim(),
        basis: { kind: entry.basis.kind, ...(typeof entry.basis.note === 'string' ? { note: entry.basis.note } : {}) },
        historyUnknownAcknowledged: Boolean(entry.acknowledge && entry.acknowledge.historyUnknown === true),
      })
    })
  }
  return Object.freeze({ holdIds, echo, readReceipt, candidates })
}

/**
 * POST …/refresh/change-plans/confirm (pull tier; register R-63 ②-⑤). The FAST PATH (the consult's picture — it
 * never takes the state row): RECOVERY_PENDING, S25, C07, the named set equal to the open content-class set, the
 * echoes (hold-set fingerprint, source digest, plan fingerprint recomputed from the consult's holds), the combined
 * candidates (pilot only, the pairing fingerprint, the history acknowledgement), the read receipt over EVERY page of
 * EVERY named hold. Then the store's transaction decides it all again under the lock, with the lock's in-transaction
 * bump (`change_plan_confirm`) and the audit row on the same handle. Answers 201's body.
 */
async function confirmChangePlan(ctx, body, recheckAccess) {
  return decideChangePlan(ctx, body, recheckAccess, null)
}

function normalizeSelectedChangePlanBody(body, execution = false) {
  if (!isPlainObject(body)) throw requestInvalid('body', 'request must be an object')
  const { decisionVersion, deferredHoldIds } = body
  if (!Number.isSafeInteger(decisionVersion) || decisionVersion < 0) throw requestInvalid('decisionVersion')
  if (Array.isArray(body.holdIds) && body.holdIds.length > CHANGE_PLAN_RECORD_CEILING) throw requestInvalid('holdIds')
  if (!Array.isArray(deferredHoldIds) || (!deferredHoldIds.length && (!execution || !Array.isArray(body.holdIds) || body.holdIds.length !== 1))
    || deferredHoldIds.length > CHANGE_PLAN_RECORD_CEILING
    || deferredHoldIds.some(id => !nonBlankString(id) || id.trim() !== id)
    || new Set(deferredHoldIds).size !== deferredHoldIds.length) throw requestInvalid('deferredHoldIds')
  return { decisionVersion, deferredHoldIds: deferredHoldIds.slice() }
}

async function inspectSelectedChangePlan(ctx, body, recheckAccess) {
  return decideChangePlan(ctx, body, recheckAccess, normalizeSelectedChangePlanBody(body))
}

// Private caller supplies the proven source batch and its effect, never the request body.
// Both execution and the existing inspection go through the same full-page read receipt.
async function executeSelectedChangePlan(ctx, body, recheckAccess, operation) {
  const selection = normalizeSelectedChangePlanBody(body, true)
  if (!isPlainObject(operation) || !nonBlankString(operation.snapshotBatchId) || !parseStrictVersion(operation.snapshotVersion)
    || typeof operation.lockWriteLeaseWithin !== 'function' || typeof operation.observeWithin !== 'function'
    || typeof operation.effectWithin !== 'function' || typeof operation.verifyEffectWithin !== 'function') {
    throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE,
      'the selected change execution is not wired', { reason: 'selection_execution' })
  }
  return decideChangePlan(ctx, body, recheckAccess, selection, operation)
}

// A private inspection can cover one sole hold. It cannot consume the hold or
// supply a writer, even when the inspected plan would pass the reduction planner.
async function preflightSelectedReduction(ctx, body, recheckAccess, review) {
  const selection = normalizeSelectedChangePlanBody(body, true)
  if (!isPlainObject(review) || typeof review.verifyWithin !== 'function' || typeof review.observeWithin !== 'function'
    || !nonBlankString(review.snapshotBatchId) || !parseStrictVersion(review.snapshotVersion)
    || !Array.isArray(body.holdIds) || !body.holdIds.includes(review.holdId)
    || selection.deferredHoldIds.includes(review.holdId) || selection.deferredHoldIds.length !== body.holdIds.length - 1) {
    throw requestInvalid('reduction')
  }
  return decideChangePlan(ctx, body, recheckAccess, selection, null, review)
}

async function decideChangePlan(ctx, body, recheckAccess, selection, operation = null, review = null) {
  assertDecisionContext(ctx)
  const storeMethod = operation ? 'executeSelectedChangePlan' : selection ? 'inspectSelectedChangePlan' : 'confirmChangePlan'
  if (typeof ctx.store[storeMethod] !== 'function') {
    const message = operation ? 'the continuation store cannot execute the selection'
      : selection ? 'the continuation store cannot check the selection' : 'the continuation store cannot confirm change plans'
    throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, message, { reason: 'decision_store' })
  }
  if (!ctx.receipts || typeof ctx.receipts.verify !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.RECEIPT_STORE_UNAVAILABLE, 'read receipts are not wired; nothing is confirmed without them', { reason: 'receipts' })
  if (typeof recheckAccess !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'change confirmation requires an access check', { reason: 'confirmation_access' })
  const registration = decisionRegistration(ctx, 'confirmation_registration')
  if (selection && (!registration || typeof ctx.audit.appendWithin !== 'function')) {
    throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE,
      'checking a selection requires an active registration and transactional audit', { reason: 'selection_registration' })
  }
  const input = normalizeChangePlanConfirmBody(body)
  const { consult } = ctx
  assertNoRecoveryPending(consult)
  const proposal = proposalOf(ctx)
  const { classes } = proposal
  if (classes.runbook.length > 0) throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_NOT_ALLOWED, 'runbook_only_hold_open', { holdCount: classes.runbook.length })
  if (classes.structure.length > 0) throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_STRUCTURE_CHANGE_PRESENT, null, { holdCount: classes.structure.length })
  if (classes.content.length === 0) throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_STALE, 'no_content_hold')
  const contentIds = new Set(classes.content.map((hold) => hold.id))
  if (input.holdIds.length !== contentIds.size || input.holdIds.some((id) => !contentIds.has(id))) {
    throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_STALE, 'hold_set_incomplete', { openContentHolds: contentIds.size, named: input.holdIds.length })
  }
  if (proposal.blocked === 'record_unbound') throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_NOT_ALLOWED, 'record_unbound')
  if (input.echo.holdSetFingerprint !== proposal.holdSetFingerprint) throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_STALE, 'hold_set_moved')
  if (input.echo.sourceContentDigest !== proposal.sourceContentDigest) throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_STALE, 'source_moved')
  if (input.echo.planFingerprint !== proposal.planFingerprint) throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_STALE, 'plan_fingerprint')
  // The combined confirm (§10.3 (5)): it creates a relationship, so it needs the pilot marker (register ⑤). This is the
  // consult's picture (fast, precise); the store re-reads the marker on its transaction handle under the state-row lock
  // and refuses the same NOT_PILOT (review fix N1 — a marker cleared between this consult and the lock).
  const candidateHolds = classes.content.filter((hold) => hold.kind === 'candidate_content_differs')
  if (selection && candidateHolds.length) {
    throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_NOT_ALLOWED,
      'a candidate demand must be reviewed with the full change plan', { reason: 'whole_plan_required', partial: false })
  }
  const decisions = new Map(input.candidates.map((entry) => [entry.holdId, entry]))
  if (candidateHolds.length > 0) assertPilot(consult)
  if (decisions.size !== candidateHolds.length || candidateHolds.some((hold) => !decisions.has(hold.id))) {
    throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_STALE, 'candidate_set', { openCandidates: candidateHolds.length, named: decisions.size })
  }
  for (const hold of candidateHolds) {
    const decision = decisions.get(hold.id)
    if (decision.candidateId !== (hold.pairingFingerprint || null)) throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_PLAN_STALE, 'candidate')
    if (holdHistory(hold.detail) === 'history_unknown' && !decision.historyUnknownAcknowledged) {
      throw requestInvalid('candidates.acknowledge.historyUnknown', 'the history of this demand is unknown; the confirm must acknowledge it')
    }
  }
  // U04: the receipt covers every page of every named hold (served by GET holds), with each hold's CURRENT fingerprints.
  for (const hold of classes.content.slice().sort((left, right) => compareStrings(left.id, right.id))) {
    const receipt = await verifyDecisionReceipt(ctx, input.readReceipt, hold)
    if (!receipt.ok) {
      const message = selection
        ? 'read every page of the open items before checking the selection'
        : 'the read receipt does not cover every page of every hold this plan resolves; read them all, then confirm'
      throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.READ_RECEIPT_INCOMPLETE, message, {
        reason: receipt.reason,
        holdId: hold.id,
        pagesServed: receipt.pagesServed,
        pageCount: receipt.pageCount,
        partial: false,
      })
    }
  }
  const planInput = {
    ...ctx.scope,
    confirmedBy: ctx.actorId,
    holds: classes.content.map((hold) => ({ id: hold.id, fingerprint: hold.fingerprint })),
    echo: input.echo,
    candidates: input.candidates.map((entry) => ({ holdId: entry.holdId, candidateId: entry.candidateId, basis: entry.basis })),
    sourceIdentity: refreshSourceIdentity({ action: ctx.action, tenantId: ctx.scope.tenantId }),
    template: templateOf(ctx),
  }
  if (selection) {
    await requireChangeAccess(recheckAccess)
    if (operation) {
      const { snapshotBatchId, snapshotVersion, lockWriteLeaseWithin, observeWithin, effectWithin, verifyEffectWithin } = operation
      const reduction = operation.reduction === true
      const mode = reduction ? REFRESH_DECISION_AUDIT.modes.selectedReductionApplied
        : REFRESH_DECISION_AUDIT.modes.selectedChangePlanApplied
      const auditEffect = async (trx, event) => {
        if (!Array.isArray(event.deferredHoldIds) || event.deferredHoldIds.length !== event.deferredHoldCount) {
          throw new StockPreparationRefreshDecisionError(503, REFRESH_DECISION_ERROR_CODES.STORE_FAILED,
            'the deferred portion of the dispatch could not be verified', { reason: 'selection_deferred_audit' })
        }
        const auditBase = { tenantId: ctx.scope.tenantId, action: REFRESH_DECISION_AUDIT.decisionAction, actor: ctx.actorId }
        const tenantClaimVerified = ctx.tenantClaimVerified === true
        await ctx.audit.appendWithin(trx, {
          ...auditBase,
          mode,
          ...(reduction ? { subjectId: input.holdIds.find(id => !selection.deferredHoldIds.includes(id)) } : {}),
          detail: {
            operation: mode,
            selectedHoldCount: event.selectedHoldCount,
            deferredHoldCount: event.deferredHoldCount,
            tenantClaimVerified,
          },
        })
        // Reuse the open-hold keep audit that the existing deferred list already reads.
        for (const holdId of event.deferredHoldIds) {
          await ctx.audit.appendWithin(trx, {
            ...auditBase,
            subjectId: holdId,
            mode: REFRESH_DECISION_AUDIT.modes.kept,
            // The registration and version uniquely identify the archive. A material-hour
            // batch id can contain the customer's project number, so never put it in detail.
            detail: { operation: 'selected_change_plan_deferred', tenantClaimVerified,
              registrationId: ctx.registrationId, snapshotVersion: parseStrictVersion(snapshotVersion) },
          })
        }
      }
      const applied = await ctx.store.executeSelectedChangePlan({
        ...planInput, ...selection, registrationId: ctx.registrationId, snapshotBatchId, snapshotVersion,
        selectedHoldIds: input.holdIds.filter(id => !selection.deferredHoldIds.includes(id)),
      }, {
        ...guardedChangeHooks(registration, auditEffect, recheckAccess),
        ...(reduction ? { reduction: true } : {}),
        lockWriteLeaseWithin,
        observeWithin,
        verifyEffectWithin,
        async effectWithin(trx, binding) {
          await requireChangeAccess(recheckAccess)
          return effectWithin(trx, binding)
        },
      })
      return Object.freeze({
        state: 'selection_applied',
        decisionVersion: applied.decisionVersion,
        selectedHoldIds: applied.selectedHoldIds,
        deferredHoldIds: applied.deferredHoldIds,
      })
    }
    const hooks = guardedChangeHooks(registration,
      (trx, event) => ctx.audit.appendWithin(trx, {
        ...auditReadRow(ctx, REFRESH_DECISION_AUDIT.modes.changePlanRead, event),
        ...(review ? { subjectId: review.holdId } : {}),
      }), recheckAccess)
    if (review) hooks.reductionReview = {
      registrationId: ctx.registrationId, snapshotBatchId: review.snapshotBatchId, snapshotVersion: review.snapshotVersion,
      selectedHoldIds: [review.holdId], observeWithin: review.observeWithin, verifyWithin: review.verifyWithin,
    }
    const checked = await ctx.store.inspectSelectedChangePlan({ ...planInput, ...selection }, hooks)
    return Object.freeze({
      state: 'selection_checked',
      decisionVersion: selection.decisionVersion,
      selectedHoldIds: checked.selectedHoldIds,
      deferredHoldIds: checked.deferredHoldIds,
    })
  }
  const hooks = decisionHooks(ctx, {
    mode: REFRESH_DECISION_AUDIT.modes.changePlanConfirmed,
    subjectIdOf: (event) => event.changePlanId,
    detailOf: (event) => ({
      operation: event.operation,
      recordCount: Number.isInteger(event.recordCount) ? event.recordCount : 0,
      holdCount: Number.isInteger(event.holdCount) ? event.holdCount : 0,
      continuationCount: Number.isInteger(event.continuationCount) ? event.continuationCount : 0,
      createdContinuationCount: Number.isInteger(event.createdContinuationCount) ? event.createdContinuationCount : 0,
      supersededCount: Number.isInteger(event.supersededCount) ? event.supersededCount : 0,
    }),
  })
  await requireChangeAccess(recheckAccess)
  const decided = await ctx.store.confirmChangePlan(planInput, {
    ...hooks,
    ...(registration ? { registrationId: ctx.registrationId } : {}),
    ...(ctx.protectSelectedReductions === true ? { protectSelectedReductions: true } : {}),
    ...guardedChangeHooks(registration, hooks.auditWithin, recheckAccess, ctx.checkWholePlanTargetWithin),
    // Review fix N1: the store re-reads the pilot marker on its own transaction handle for a combined confirm (the route
    // hands the governance reader's `readPilotWithin`, bound to this scope); without it a combined confirm is 501.
    ...(typeof ctx.readPilotWithin === 'function' ? { pilotWithin: ctx.readPilotWithin } : {}),
  })
  return Object.freeze({
    changePlanId: decided.changePlanId,
    recordCount: decided.recordCount,
    holdCount: decided.holdCount,
    continuationIds: decided.continuationIds,
    decisionVersion: decided.decisionVersion,
    generation: decided.generation ? decided.generation.generation : null,
    state: 'confirmed_pending_execution',
    nextStep: 'preview_again',
  })
}

function normalizeReviewBody(body) {
  if (!isPlainObject(body)) throw requestInvalid('body', 'request must be an object')
  const changePlanId = trimmed(body.changePlanId)
  if (!changePlanId) throw requestInvalid('changePlanId')
  const contentDigest = trimmed(body.contentDigest)
  if (!contentDigest) throw requestInvalid('contentDigest', 'contentDigest is required: the review binds the content the page showed')
  if (!['handled', 'handled_with_notes'].includes(body.conclusion)) throw requestInvalid('conclusion', 'conclusion must be handled or handled_with_notes')
  if (body.notes !== undefined && body.notes !== null && typeof body.notes !== 'string') throw requestInvalid('notes')
  const readReceipt = trimmed(body.readReceipt)
  if (!readReceipt) throw requestInvalid('readReceipt', 'readReceipt is required: a review needs every page of the current diff')
  return Object.freeze({ changePlanId, contentDigest, conclusion: body.conclusion, notes: typeof body.notes === 'string' ? body.notes : null, readReceipt })
}

// The host's directory may share the transaction or use a separate connection. Bound the wait
// for its verdict, not the query or rollback time. A late approval cannot resume a refused decision.
const CHANGE_ACCESS_TIMEOUT_MS = 2000
async function requireChangeAccess(recheckAccess) {
  let timer
  try {
    const approved = await Promise.race([
      recheckAccess(),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new StockPreparationRefreshDecisionError(
          503, 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE', 'tenant membership could not be verified in time',
        )), CHANGE_ACCESS_TIMEOUT_MS)
      }),
    ])
    if (approved !== true) {
      throw new StockPreparationRefreshDecisionError(403, 'OPERATOR_SCOPE_TENANT_MEMBERSHIP_DENIED', 'could not verify membership in the original tenant')
    }
  } finally {
    clearTimeout(timer)
  }
}

function decisionRegistration(ctx, reason) {
  if (!ctx.action?.projectTarget) return null
  if (!nonBlankString(ctx.registrationId) || typeof ctx.lockDecisionRegistrationWithin !== 'function') {
    throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'the decision requires its project registration', { reason })
  }
  return ctx.lockDecisionRegistrationWithin
}

// A registered target must be locked on the very transaction that appends its audit.
// Refuse an older store that skips the registration hook. Recheck access last so any denial
// rolls back the audit and all decision effects, including newly resolved holds or generation bumps.
function guardedChangeHooks(registration, auditWithin, recheckAccess, checkWholePlanTargetWithin) {
  let lockedTrx, checkedTrx
  return {
    requiresFreshAccess: true,
    ...(registration ? {
      async lockRegistrationWithin(trx) {
        await registration(trx)
        lockedTrx = trx
      },
    } : {}),
    ...(checkWholePlanTargetWithin ? {
      async checkWholePlanTargetWithin(trx, records, quantities) {
        if (!lockedTrx || lockedTrx !== trx) {
          throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'the target check requires the locked registration', { reason: 'registration_lock' })
        }
        const refusal = await checkWholePlanTargetWithin(trx, records, quantities)
        if (!refusal) checkedTrx = trx
        return refusal
      },
    } : {}),
    async auditWithin(trx, event) {
      if (registration && (!lockedTrx || lockedTrx !== trx || (checkWholePlanTargetWithin && checkedTrx !== trx))) {
        throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'the decision transaction did not lock the project registration', { reason: 'registration_lock' })
      }
      await auditWithin(trx, event)
      await requireChangeAccess(recheckAccess)
    },
  }
}

/**
 * POST …/refresh/change-reviews/complete (pull tier; C05 / C06 / C11 / C12; register R-63 ⑦). The fast path: the
 * WRITTEN plan by id (another scope's = an unknown id's 404), nothing else open (C12: any hold / a confirmed plan /
 * recovery). Then the CURRENT diff: no live writer (`assertNoLiveWriter`), ONE audited read of the sheet through the
 * table-action wall, the current content digest — and the read receipt must cover every page of THAT diff (the
 * pseudo-hold GET current recorded, its evidence = this digest: a sheet that moved since the page refuses here). Then
 * the store's transaction re-decides everything under the state-row lock (no bump) with the audit row on its handle.
 */
async function completeChangeReview(ctx, body, recheckAccess) {
  assertContext(ctx)
  if (typeof ctx.store.completeChangeReview !== 'function' || typeof ctx.store.readChangePlan !== 'function') {
    throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'the continuation store cannot complete reviews', { reason: 'decision_store' })
  }
  if (typeof ctx.audit.appendWithin !== 'function') throw new StockPreparationRefreshDecisionError(501, 'AUDIT_STORE_UNAVAILABLE', 'the audit store cannot append inside a transaction; nothing is reviewed without it', { reason: 'append_within' })
  if (!ctx.receipts || typeof ctx.receipts.verify !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.RECEIPT_STORE_UNAVAILABLE, 'read receipts are not wired; nothing is reviewed without them', { reason: 'receipts' })
  if (!ctx.projectWriteLock || typeof ctx.projectWriteLock.assertNoLiveWriter !== 'function') throw new StockPreparationRefreshDecisionError(501, PROJECT_WRITE_ERROR_CODES.UNAVAILABLE, 'the sheet write lock is not wired for the review', { reason: 'assert_no_live_writer' })
  if (typeof ctx.readSheetRows !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'the sheet reader is not wired for the review', { reason: 'sheet_reader' })
  if (typeof recheckAccess !== 'function') throw new StockPreparationRefreshDecisionError(501, REFRESH_DECISION_ERROR_CODES.STORE_UNAVAILABLE, 'the review requires an access check', { reason: 'review_access' })
  const registration = decisionRegistration(ctx, 'review_registration')
  const input = normalizeReviewBody(body)
  const { consult } = ctx
  let plan
  try {
    plan = await ctx.store.readChangePlan({ ...ctx.scope, changePlanId: input.changePlanId })
  } catch (error) {
    throw translateByIdRead(error, changePlanNotFound)
  }
  if (!plan) throw changePlanNotFound()
  if (plan.status !== 'written') {
    throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_REVIEW_STALE, plan.status === 'superseded' ? 'plan_replaced' : (plan.status === 'reviewed' ? 'already_reviewed' : 'not_written'), { status: plan.status })
  }
  assertNoRecoveryPending(consult)
  const openHolds = consult.holds.filter((hold) => hold.status === 'open')
  if (openHolds.length > 0) throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_REVIEW_BLOCKED, 'hold_open', { holdCount: openHolds.length })
  if ((consult.changePlans || []).some((summary) => summary.status === 'confirmed')) throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_REVIEW_BLOCKED, 'change_plan_pending')
  await ctx.projectWriteLock.assertNoLiveWriter(sheetWriteScopeKey(ctx.scope.sheetId))
  const template = templateOf(ctx)
  const rows = await ctx.readSheetRows()
  const rowsById = new Map(rows.map((row) => [pairing.recordRefOf(row) ? pairing.recordRefOf(row).id : null, row]).filter(([id]) => id))
  const currentContentDigest = pairing.currentContentDigestOf({ records: plan.recordSet, rowsByRecordId: rowsById, templateFields: plannerInternals.fieldMapForTemplate(template) })
  const receipt = await verifyDecisionReceipt(ctx, input.readReceipt, {
    id: plan.id, fingerprint: plan.planFingerprint, comparisonFingerprint: plan.writtenContentDigest, evidenceFingerprint: currentContentDigest,
  })
  if (!receipt.ok) {
    throw new StockPreparationRefreshDecisionError(409, REFRESH_DECISION_ERROR_CODES.CHANGE_REVIEW_READ_RECEIPT_INCOMPLETE, 'the read receipt does not cover every page of the current change; read the page again, then review', {
      reason: receipt.reason,
      pagesServed: receipt.pagesServed,
      pageCount: receipt.pageCount,
      partial: false,
    })
  }
  if (input.contentDigest !== plan.writtenContentDigest) throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_REVIEW_STALE, 'echo_moved')
  if (currentContentDigest !== plan.writtenContentDigest) throw changePlanDecisionError(REFRESH_DECISION_ERROR_CODES.CHANGE_REVIEW_STALE, 'content_moved')
  const hooks = decisionHooks(ctx, {
    mode: REFRESH_DECISION_AUDIT.modes.changeReviewCompleted,
    subjectIdOf: (event) => event.changePlanId,
    detailOf: (event) => ({
      operation: event.operation,
      recordCount: Number.isInteger(event.recordCount) ? event.recordCount : 0,
      conclusion: nonBlankString(event.conclusion) ? event.conclusion : 'handled',
      notesPresent: event.notesPresent === true,
      sameActorAsConfirm: event.sameActorAsConfirm === true,
    }),
  })
  // Receipt verification can outlive the initial PULL decision. Refuse before taking any write locks.
  await requireChangeAccess(recheckAccess)
  const reviewed = await ctx.store.completeChangeReview({
    ...ctx.scope,
    changePlanId: plan.id,
    reviewedBy: ctx.actorId,
    echoDigest: input.contentDigest,
    currentContentDigest,
    conclusion: input.conclusion,
    notes: input.notes,
  }, guardedChangeHooks(registration, hooks.auditWithin, recheckAccess))
  return Object.freeze({
    changePlanId: reviewed.changePlanId,
    status: reviewed.status,
    recordCount: reviewed.recordCount,
    reviewedContentDigest: reviewed.reviewedContentDigest,
    decisionVersion: reviewed.decisionVersion,
    nextStep: 'preview_again',
  })
}

module.exports = {
  HOLD_PAGE_LIMIT_DEFAULT,
  HOLD_PAGE_LIMIT_MAX,
  RECORD_PAGE_LIMIT_DEFAULT,
  RECORD_PAGE_LIMIT_MAX,
  PAIR_PAGE_LIMIT_DEFAULT,
  PAIR_PAGE_LIMIT_MAX,
  READ_RECEIPT_KEY_PREFIX,
  READ_RECEIPT_TTL_MS,
  REFRESH_DECISION_AUDIT,
  REFRESH_DECISION_ERROR_CODES,
  // Step 6a-1.
  REFRESH_SYSTEM_AUDIT_EVENTS,
  refreshSystemAuditEntryOf,
  StockPreparationRefreshDecisionError,
  confirm,
  // Step 5 PR-8.
  completeChangeReview,
  confirmChangePlan,
  executeSelectedChangePlan,
  inspectSelectedChangePlan,
  preflightSelectedReduction,
  readChangePlanCurrent,
  readLatestQuantityReviewState,
  createReadReceiptStore,
  end,
  keepHold,
  readDeferredSummary,
  listHolds,
  readContinuation,
  readHoldEvidence,
  __internals: {
    normalizeChangePlanConfirmBody,
    normalizeReviewBody,
    proposalOf,
    holdPayload,
    normalizeConfirmBody,
    normalizeEndBody,
    pagedPairs,
    refreshSummary,
    sortHolds,
    translateByIdRead,
  },
}

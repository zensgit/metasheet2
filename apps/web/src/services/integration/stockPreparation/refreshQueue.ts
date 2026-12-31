// 备料分批拉取第一期 step 4 PR-7 — 「物料变更确认」: the client for the puller's six routes (design §13; PR-4 #6565) and the
// pure helpers its page is built from. Kept out of any `api/` directory on purpose (the vite browser harness routes
// `**/api/**`).
//
//   GET  …/projects/:projectNo/refresh/holds                      the PRIVATE hold page (values) + the read receipt
//   GET  …/projects/:projectNo/refresh/holds/:holdId/evidence      the demand facts behind one hold
//   POST …/projects/:projectNo/refresh/holds/:holdId/keep          「暂不处理」: audit only
//   POST …/projects/:projectNo/refresh/continuations/confirm       confirm a candidate / re-confirm a relationship
//   GET  …/projects/:projectNo/refresh/continuations/:id           a relationship's header + members (its revision)
//   POST …/projects/:projectNo/refresh/continuations/:id/end       end a relationship with an explicit outcome
//
// All six are the PULL tier (`stock-prep:pull`; the ladder admits `stock-prep:admin` and a platform admin) and every
// body / query is CLOSED-ALLOW-LISTED server-side (http-routes.cjs `VALID_STOCK_PREPARATION_REFRESH_*`): an extra key is
// 400. So this module sends EXACTLY those keys — `tenantId` only when non-blank and NEVER `workspaceId` (the board's
// `buildQuerySuffix({ tenantId, workspaceId })` would 400 here), and every write carries `confirmProjectNo` (the route
// compares it with the path): the number the puller TYPED for confirm / re-confirm / end (PR-7b, review N3), the
// opened project for 「暂不处理」 (R-62 ⑧). StockPreparationRefreshQueue.spec.ts (RQ-BODY) reads the
// server's allow-lists out of the plugin source, so a server change reds there.
//
// VALUES. The hold page, the evidence and the relationship detail are VALUE-BEARING by design (the pull tier, audited
// server-side before the response). This module returns them to the page and keeps nothing: no cache, no storage. The
// error path carries clamped tokens only (StockPreparationConfirmApiError).
import type { IntegrationScope } from '../workbench'
import { parseStockPreparationConfirmResponse, StockPreparationConfirmApiError } from './confirmApi'
import { parseExecutionConfirmationResponse, type ExecutionConfirmationCalls } from './executionConfirmation'
import { createMaterialRulesApi, type MaterialRulesApi } from './materialChangeRules'
import { postPrivateDecision, readPrivatePage } from './privateRead'
// PR-9: the change-plan calls' shapes (type-only — refreshChangePlan.ts imports this module, never the other way at runtime).
import type {
  StockPrepChangePlanCalls,
  StockPrepChangePlanConfirmResult,
  StockPrepChangePlanPage,
  StockPrepChangeReviewResult,
} from './refreshChangePlan'
// S6-3: the recovery card's three calls (type-only — refreshRecovery.ts never imports this module at runtime).
import type {
  StockPrepCloseUnverifiedCloseBody,
  StockPrepCloseUnverifiedInspectBody,
  StockPrepRecoverCloseBody,
  StockPrepRecoverVerifyBody,
  StockPrepRecoveryCalls,
  StockPrepRecoveryCloseAnswer,
  StockPrepRecoveryInspectAnswer,
  StockPrepRecoveryVerifyAnswer,
  StockPrepRefreshExecutionList,
} from './refreshRecovery'

const BASE = '/api/integration/stock-preparation/projects'

/** Mirrors of the server's closed allow-lists (http-routes.cjs). RQ-BODY pins them against the plugin source. */
export const STOCK_PREP_REFRESH_HOLDS_QUERY_KEYS = Object.freeze(['tenantId', 'cursor', 'limit', 'holdId', 'pairCursor', 'pairLimit', 'receipt', 'deferredOnly', 'holdPageIdentity', 'parentChanges'])
export const STOCK_PREP_REFRESH_EVIDENCE_QUERY_KEYS = Object.freeze(['tenantId', 'cursor'])
export const STOCK_PREP_REFRESH_DETAIL_QUERY_KEYS = Object.freeze(['tenantId'])
export const STOCK_PREP_REFRESH_CONFIRM_REQUEST_KEYS = Object.freeze([
  'tenantId', 'confirmProjectNo', 'holdId', 'holdFingerprint', 'comparisonFingerprint', 'evidenceFingerprint',
  'candidateId', 'continuation', 'readReceipt', 'basis', 'acknowledge',
])
export const STOCK_PREP_REFRESH_KEEP_REQUEST_KEYS = Object.freeze(['tenantId', 'confirmProjectNo', 'holdFingerprint'])
export const STOCK_PREP_REFRESH_END_REQUEST_KEYS = Object.freeze(['tenantId', 'confirmProjectNo', 'revision', 'outcome', 'note', 'factsHoldId', 'factsHoldFingerprint'])

// ---------------------------------------------------------------------------
// shapes (the server's holdPayload / listHolds / readContinuation, PR-4) — loosely typed where they carry values
// ---------------------------------------------------------------------------

export interface StockPrepRefreshPairPage {
  index: number
  count: number
  size: number
  next: number | null
}

export interface StockPrepRefreshComparisonField {
  item?: number
  status?: string
  old?: unknown
  new?: unknown
}

export interface StockPrepRefreshComparisonItem {
  relativePath?: unknown
  componentSourceId?: unknown
  root?: boolean
  fields?: Record<string, StockPrepRefreshComparisonField>
}

export interface StockPrepRefreshComparison {
  outcome?: string
  items?: StockPrepRefreshComparisonItem[] | null
  parentEdgeUsage?: unknown
}

export interface StockPrepRefreshCandidate {
  candidateId: string | null
  componentSourceId?: unknown
  newPositionKeys?: unknown[]
  oldRootKeys?: unknown[]
  oldRootRecordIds?: unknown[]
  pairs?: unknown[] | null
  comparison?: StockPrepRefreshComparison | null
  parentEdgeUsage?: unknown
  demand?: unknown
  history?: string
  shapeSubTokens?: string[]
  pairingProblems?: unknown[]
  duplicateResolvedRootKey?: boolean
}

export interface StockPrepRefreshVerification {
  verdict: string | null
  statusReason: string | null
  steps?: Record<string, unknown>
  pairs?: unknown[] | null
  pairingProblems?: unknown[]
  comparison?: StockPrepRefreshComparison | null
  demand?: unknown
  /** An integer, or null / ABSENT when the computation recorded none (delta review N-7: both mean "no count"). */
  componentNewPositionCount?: number | null
}

export interface StockPrepRefreshContentChange {
  recordId?: unknown
  recordVersion?: unknown
  key?: unknown
  reason?: unknown
  fields?: Record<string, unknown>
  inContinuation?: unknown
  humanColumnsPresent?: Record<string, unknown>
}

export interface StockPrepRefreshHold {
  id: string
  /** Audit history of this open hold only. Absent on legacy servers, null when history is unavailable. */
  previouslyKept?: boolean | null
  /** Display-only history of a replaced deferral; this hold needs a new decision. */
  reviewAfterDeferral?: true
  kind: string
  status: string
  confirmable: boolean
  notConfirmableReason: string | null
  shapeToken: string | null
  runbookOnly: boolean
  continuationId: string | null
  fingerprint: string
  comparisonFingerprint: string | null
  evidenceFingerprint: string | null
  pairingFingerprint: string | null
  openedAt: string | null
  lastSeenAt: string | null
  history: string
  candidates: StockPrepRefreshCandidate[]
  verification: StockPrepRefreshVerification | null
  contentChanges: StockPrepRefreshContentChange[]
  detail: unknown
  pairPage: StockPrepRefreshPairPage | null
}

export interface StockPrepRefreshReceipt {
  id: string
  expiresAt: string
  holds: Record<string, { pageCount: number; pagesServed: number[]; complete: boolean }>
}

export interface StockPrepRefreshPageSummary {
  readable: boolean
  status: string
  governed: string
  counts: Record<string, number> | null
  pilot: boolean
}

export interface StockPrepRefreshHoldPage {
  refresh: StockPrepRefreshPageSummary
  parentChangesAvailable?: boolean
  /** The server's hold-set digest (decisions.cjs `listHolds`); PR-9 cross-checks it against the change plan's. */
  holdSetFingerprint?: string | null
  /** The private page binding also changes when identical holds are recreated. */
  holdPageIdentity?: string
  page: {
    holds: StockPrepRefreshHold[]
    next: string | null
    limit: number
    pairLimit: number
    deferredOnly?: true
    /** Total kept, open holds on this table, across all filtered pages. */
    deferredCount?: number
  }
  /** Null for a project the batch refresh does not govern (the server issues no receipt for it). */
  readReceipt: StockPrepRefreshReceipt | null
}

const parentChangeKinds = ['choice', 'manual', 'check', 'retry', 'interrupted', 'unavailable'] as const

export interface StockPrepParentChange {
  kind: typeof parentChangeKinds[number]
  partNumber: string
  partName: string
  oldParents: string[]
  newParents: string[]
  fields: string[]
  binding?: {
    componentSourceId: string; sourceId: string; sourceVersion: number; targetId: string; targetVersion: number; moveId: string
    otherTargets?: [string, number][]
  }
}

export interface StockPrepParentChanges {
  canAnswer: boolean
  archived?: boolean
  unfinished?: boolean
  blockedBy?: 'recovery' | 'specialist' | null
  items: StockPrepParentChange[]
}

type ParentChangeAnswer = 'copy' | 'leave'

export interface StockPrepRefreshContinuationDetail {
  continuation: { id: string; status: string; revision: number; statusReason?: string | null; [key: string]: unknown }
  members: unknown[]
  holds: Array<{ id: string; kind: string; status: string; confirmable: boolean; runbookOnly: boolean; fingerprint: string }>
}

export interface StockPrepRefreshDecisionResult {
  continuationId?: string
  revision?: number
  status?: string
  endedOutcome?: string
  nextStep?: string
  state?: string
}

export interface StockPrepRefreshHoldsQuery {
  deferredOnly?: boolean
  holdPageIdentity?: string
  cursor?: string | null
  holdId?: string | null
  pairCursor?: number | null
  receipt?: string | null
}

export interface StockPrepRefreshConfirmBody {
  confirmProjectNo: string
  holdId: string
  holdFingerprint: string
  comparisonFingerprint: string
  evidenceFingerprint: string
  readReceipt: string
  candidateId?: string
  continuation?: { id: string; revision: number }
  basis?: { kind: 'puller_confirmed_same_demand'; note?: string }
  acknowledge?: { historyUnknown: true }
}

export interface StockPrepRefreshEndBody {
  confirmProjectNo: string
  revision: number
  outcome: StockPrepRefreshEndOutcome
  note?: string
  factsHoldId?: string
  factsHoldFingerprint?: string
}

export type StockPrepRefreshEndOutcome = 'release_to_normal_refresh' | 'escalate_special_repair'

/**
 * PR-9: the three change-plan calls (refreshChangePlan.ts) ride on this same api, so the page keeps one test seam:
 * `readChangePlan` (GET change-plans/current), `confirmChangePlan` (POST change-plans/confirm) and
 * `completeChangeReview` (POST change-reviews/complete).
 */
/**
 * S6-3 (R-91): plus the recovery card's three calls (refreshRecovery.ts): `listExecutions` (GET refresh/executions),
 * `recoverExecution` (POST …/recover: verify / close) and `closeExecutionUnverified` (POST …/close-unverified: inspect /
 * close, ADMIN).
 */
export interface StockPrepRefreshQueueApi extends StockPrepChangePlanCalls, StockPrepRecoveryCalls, Partial<ExecutionConfirmationCalls> {
  materialRules?: MaterialRulesApi
  listHolds(projectNo: string, query?: StockPrepRefreshHoldsQuery): Promise<StockPrepRefreshHoldPage>
  listParentChanges(projectNo: string): Promise<StockPrepParentChanges>
  answerParentChange(projectNo: string, binding: NonNullable<StockPrepParentChange['binding']>, answer: ParentChangeAnswer): Promise<void>
  readEvidence(projectNo: string, holdId: string): Promise<unknown>
  readContinuation(projectNo: string, continuationId: string): Promise<StockPrepRefreshContinuationDetail>
  keep(projectNo: string, holdId: string, body: { confirmProjectNo: string; holdFingerprint: string }): Promise<{ kept: boolean; holdId: string }>
  confirm(projectNo: string, body: StockPrepRefreshConfirmBody): Promise<StockPrepRefreshDecisionResult>
  end(projectNo: string, continuationId: string, body: StockPrepRefreshEndBody): Promise<StockPrepRefreshDecisionResult>
}

// ---------------------------------------------------------------------------
// the client
// ---------------------------------------------------------------------------

function tenantOf(scope: IntegrationScope): string | null {
  return typeof scope.tenantId === 'string' && scope.tenantId.trim().length > 0 ? scope.tenantId : null
}

function querySuffix(entries: Record<string, string | number | null | undefined>): string {
  const params = new URLSearchParams()
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined || value === null || value === '') continue
    params.set(key, String(value))
  }
  const query = params.toString()
  return query ? `?${query}` : ''
}

function projectPath(projectNo: string): string {
  return `${BASE}/${encodeURIComponent(projectNo)}/refresh`
}

/** On-demand quantity review has a separate response and carries no receipt or pagination. */
export function readLatestStockPrepQuantityReview(scope: IntegrationScope, projectNo: string, ownerCurrent: () => boolean) {
  const { tenantId, workspaceId } = scope
  const suffix = querySuffix({ tenantId: tenantOf(scope), quantityReview: 'latest' })
  return readPrivatePage(`${projectPath(projectNo)}/change-plans/current${suffix}`,
    parseStockPreparationConfirmResponse<unknown>, 'Quantity review session changed',
    () => scope.tenantId === tenantId && scope.workspaceId === workspaceId && ownerCurrent())
}

function invalidDeferredPage(): never {
  throw new StockPreparationConfirmApiError(502, 'STOCK_PREP_REFRESH_HOLDS_PAGE_INVALID', null)
}

function checkHoldsFilter(
  page: StockPrepRefreshHoldPage['page'],
  deferredOnly: boolean,
  cursor: string | null | undefined,
  holdId: string | null | undefined,
  pairCursor: number | null | undefined,
): void {
  if (!deferredOnly) {
    if (page && typeof page === 'object' && ('deferredOnly' in page || 'deferredCount' in page)) invalidDeferredPage()
    return
  }
  if (page?.deferredOnly !== true) invalidDeferredPage()
  const { deferredCount, holds, limit, next } = page
  if (typeof deferredCount !== 'number' || !Number.isSafeInteger(deferredCount) || deferredCount < 0 || deferredCount > 5000
    || !Number.isSafeInteger(limit) || limit < 1 || limit > 50 || !Array.isArray(holds)
    || holds.length > limit || holds.length > deferredCount) invalidDeferredPage()
  const ids = new Set<string>()
  for (const hold of holds) {
    if (hold?.status !== 'open' || hold.previouslyKept !== true || typeof hold.id !== 'string' || !hold.id.trim()
      || ids.has(hold.id) || hold.id === cursor) invalidDeferredPage()
    ids.add(hold.id)
  }
  if (holdId) {
    if (holds.length !== 1 || holds[0].id !== holdId || next !== null
      || (holds[0].pairPage?.index ?? 0) !== (pairCursor ?? 0)) invalidDeferredPage()
    return
  }
  // The cursor identifies the last hold on the preceding page. Only the first page knows its exact offset.
  if (!cursor && (holds.length !== Math.min(limit, deferredCount) || (next === null) !== (holds.length === deferredCount))) invalidDeferredPage()
  const minimumSeen = holds.length + (cursor ? 1 : 0)
  if (minimumSeen > deferredCount) invalidDeferredPage()
  if (next !== null && (holds.length !== limit || minimumSeen >= deferredCount || next !== holds[holds.length - 1].id)) invalidDeferredPage()
}

/** Adds `tenantId` when the scope has one; never `workspaceId`. */
function withTenant(scope: IntegrationScope, body: Record<string, unknown>): Record<string, unknown> {
  const tenantId = tenantOf(scope)
  return tenantId ? { tenantId, ...body } : { ...body }
}

// Keep accepting the legacy cache option. Every private queue GET must bypass the browser cache.
export function createStockPrepRefreshQueueApi(scope: IntegrationScope = {}, _readOptions?: Pick<RequestInit, 'cache'>): StockPrepRefreshQueueApi {
  const { tenantId, workspaceId } = scope
  const scopeCurrent = () => scope.tenantId === tenantId && scope.workspaceId === workspaceId
  function readPage<T>(path: string, parse: (response: Response) => Promise<T>, sessionError?: string) {
    return readPrivatePage(path, parse, sessionError, scopeCurrent)
  }
  function postJson<T>(path: string, body: Record<string, unknown>): Promise<T> {
    return postPrivateDecision(path, body, parseStockPreparationConfirmResponse<T>, scopeCurrent)
  }
  function postReduction(path: string, body: Record<string, unknown>) {
    return postPrivateDecision(path, withTenant(scope, body),
      response => parseStockPreparationConfirmResponse<unknown>(response, { requireReceipt: true }), scopeCurrent)
  }
  return {
    // This queue is tenant-bound. Never forward a workspace hint as an authority.
    materialRules: createMaterialRulesApi({ tenantId: tenantOf(scope) ?? undefined }, scopeCurrent),
    async listHolds(projectNo, { deferredOnly, cursor, holdId, pairCursor, receipt, holdPageIdentity } = {}) {
      const filtered = deferredOnly === true
      if (filtered && ((cursor && holdId) || (pairCursor != null && (!holdId || !Number.isSafeInteger(pairCursor) || pairCursor < 0)))) {
        throw new StockPreparationConfirmApiError(400, 'STOCK_PREP_REFRESH_DECISION_REQUEST_INVALID', null)
      }
      const suffix = querySuffix({
        tenantId: tenantOf(scope),
        cursor,
        holdId,
        pairCursor: typeof pairCursor === 'number' && (filtered || pairCursor > 0) ? pairCursor : null,
        receipt,
        deferredOnly: filtered ? 'true' : null,
        holdPageIdentity: filtered ? holdPageIdentity : null,
      })
      const path = `${projectPath(projectNo)}/holds${suffix}`
      const data = await readPage(path, parseStockPreparationConfirmResponse<StockPrepRefreshHoldPage>,
        filtered ? 'Deferred page session changed' : undefined)
      checkHoldsFilter(data?.page, filtered, cursor, holdId, pairCursor)
      return data
    },
    async listParentChanges(projectNo) {
      const suffix = querySuffix({ tenantId: tenantOf(scope), parentChanges: 'true' })
      const page = await readPage(`${projectPath(projectNo)}/holds${suffix}`, parseStockPreparationConfirmResponse<StockPrepParentChanges>)
      if (!Array.isArray(page?.items) || page.items.some(item => !item
        || !parentChangeKinds.includes(item.kind)
        || typeof item.partNumber !== 'string' || typeof item.partName !== 'string'
        || [item.oldParents, item.newParents, item.fields].some(list => !Array.isArray(list) || list.some(value => typeof value !== 'string')))) {
        throw new Error('Invalid parent changes')
      }
      return page
    },
    async answerParentChange(projectNo, { componentSourceId, sourceId, sourceVersion, targetId, targetVersion, moveId, otherTargets }, answer) {
      const parentChange = { projectNo, componentSourceId, sourceId, sourceVersion, targetId, targetVersion, moveId, otherTargets, answer }
      const result = await postPrivateDecision(
        '/api/integration/stock-preparation/carry/confirm', withTenant(scope, { parentChange }),
        response => parseStockPreparationConfirmResponse<{ answer: ParentChangeAnswer; completed: boolean }>(response, { requireReceipt: true }),
        scopeCurrent,
      )
      if (result?.completed !== true || result.answer !== answer) throw new Error('Parent change outcome unknown')
    },
    async readEvidence(projectNo, holdId) {
      const suffix = querySuffix({ tenantId: tenantOf(scope) })
      return readPage(`${projectPath(projectNo)}/holds/${encodeURIComponent(holdId)}/evidence${suffix}`, parseStockPreparationConfirmResponse<unknown>)
    },
    async readContinuation(projectNo, continuationId) {
      const suffix = querySuffix({ tenantId: tenantOf(scope) })
      return readPage(`${projectPath(projectNo)}/continuations/${encodeURIComponent(continuationId)}${suffix}`,
        parseStockPreparationConfirmResponse<StockPrepRefreshContinuationDetail>)
    },
    async keep(projectNo, holdId, body) {
      return postJson(`${projectPath(projectNo)}/holds/${encodeURIComponent(holdId)}/keep`, withTenant(scope, { ...body }))
    },
    async confirm(projectNo, body) {
      return postJson(`${projectPath(projectNo)}/continuations/confirm`, withTenant(scope, { ...body }))
    },
    async end(projectNo, continuationId, body) {
      return postJson(`${projectPath(projectNo)}/continuations/${encodeURIComponent(continuationId)}/end`, withTenant(scope, { ...body }))
    },
    // PR-9 (refreshChangePlan.ts header): `recordLimit` is NEVER sent — the server default (100) keeps the written
    // plan's page count, and so its receipt entry, stable across reads.
    async readChangePlan(projectNo, query = {}) {
      const cursor = query.recordCursor
      const suffix = querySuffix({
        tenantId: tenantOf(scope),
        recordCursor: typeof cursor === 'number' && Number.isInteger(cursor) && cursor > 0 ? cursor : null,
        receipt: query.receipt ?? null,
      })
      return readPage(`${projectPath(projectNo)}/change-plans/current${suffix}`, parseStockPreparationConfirmResponse<StockPrepChangePlanPage>)
    },
    async confirmChangePlan(projectNo, body): Promise<StockPrepChangePlanConfirmResult> {
      return postJson(`${projectPath(projectNo)}/change-plans/confirm`, withTenant(scope, { ...body }))
    },
    async dispatchSelectedChangePlan(projectNo, body) {
      return postJson(`${projectPath(projectNo)}/change-plans/dispatch-selected`, withTenant(scope, { ...body }))
    },
    async preflightSelectedReduction(projectNo, body) {
      return postReduction(`${projectPath(projectNo)}/change-plans/preflight-reduction`, { ...body })
    },
    async applySelectedReduction(projectNo, body) {
      return postReduction(`${projectPath(projectNo)}/change-plans/apply-reduction`, { ...body })
    },
    async recoverSelectedReduction(projectNo, body) {
      return postReduction(`${projectPath(projectNo)}/change-plans/recover-reduction`, { ...body })
    },
    async completeChangeReview(projectNo, body): Promise<StockPrepChangeReviewResult> {
      return postJson(`${projectPath(projectNo)}/change-reviews/complete`, withTenant(scope, { ...body }))
    },
    // S6-3 (refreshRecovery.ts header): `limit` is NEVER sent (the server default, 20); the cursor is the server's own.
    async listExecutions(projectNo, query = {}): Promise<StockPrepRefreshExecutionList> {
      const suffix = querySuffix({ tenantId: tenantOf(scope), cursor: query.cursor ?? null })
      return readPage(`${projectPath(projectNo)}/executions${suffix}`, parseStockPreparationConfirmResponse<StockPrepRefreshExecutionList>)
    },
    async readExecutionConfirmation(projectNo, executionId, { recordCursor }) {
      if (!Number.isSafeInteger(recordCursor) || recordCursor < 0) throw new Error('Invalid confirmation page')
      const suffix = querySuffix({ tenantId: tenantOf(scope), recordCursor })
      const path = `${projectPath(projectNo)}/executions/${encodeURIComponent(executionId)}/confirmed-changes`
      return readPage(`${path}${suffix}`, parseExecutionConfirmationResponse, 'Execution confirmation session changed')
    },
    async recoverExecution(projectNo, executionId, body: StockPrepRecoverVerifyBody | StockPrepRecoverCloseBody): Promise<StockPrepRecoveryVerifyAnswer | StockPrepRecoveryCloseAnswer> {
      return postJson(`${projectPath(projectNo)}/executions/${encodeURIComponent(executionId)}/recover`, withTenant(scope, { ...body }))
    },
    async closeExecutionUnverified(projectNo, executionId, body: StockPrepCloseUnverifiedInspectBody | StockPrepCloseUnverifiedCloseBody): Promise<StockPrepRecoveryInspectAnswer | StockPrepRecoveryCloseAnswer> {
      return postJson(`${projectPath(projectNo)}/executions/${encodeURIComponent(executionId)}/close-unverified`, withTenant(scope, { ...body }))
    },
  }
}

// ---------------------------------------------------------------------------
// pure helpers (the half the unit suite drives)
// ---------------------------------------------------------------------------

/** A hold kind with a confirm control: a candidate (new relationship) or a relationship needing re-confirmation. */
export function stockPrepRefreshHoldConfirmMode(hold: Pick<StockPrepRefreshHold, 'kind'>): 'confirm' | 'reconfirm' | null {
  if (hold.kind === 'continuation_candidate') return 'confirm'
  if (hold.kind === 'relationship_reconfirm') return 'reconfirm'
  return null
}

/** True when the read receipt covers EVERY pair page of the hold (the server's `verify` is the authority). */
export function receiptCompleteFor(receipt: StockPrepRefreshReceipt | null | undefined, holdId: string): boolean {
  const entry = receipt?.holds?.[holdId]
  if (!entry || !Number.isInteger(entry.pageCount) || entry.pageCount < 1) return false
  const served = new Set(Array.isArray(entry.pagesServed) ? entry.pagesServed : [])
  for (let index = 0; index < entry.pageCount; index += 1) {
    if (!served.has(index)) return false
  }
  return true
}

/** 「已看 x / y 页」 — from the receipt; `null` when the receipt does not name the hold. */
export function receiptProgressFor(receipt: StockPrepRefreshReceipt | null | undefined, holdId: string): { served: number; count: number } | null {
  const entry = receipt?.holds?.[holdId]
  if (!entry || !Number.isInteger(entry.pageCount)) return null
  return { served: Array.isArray(entry.pagesServed) ? new Set(entry.pagesServed).size : 0, count: entry.pageCount }
}

/** The three fingerprints a confirm echoes — all must be non-blank (a hold without them has no confirm). */
export function holdFingerprintsPresent(hold: Pick<StockPrepRefreshHold, 'fingerprint' | 'comparisonFingerprint' | 'evidenceFingerprint'>): boolean {
  return [hold.fingerprint, hold.comparisonFingerprint, hold.evidenceFingerprint].every((value) => typeof value === 'string' && value.trim().length > 0)
}

/**
 * The candidate confirm body (§8.2): exactly the server's keys. `candidateId` = the candidate's pairing fingerprint;
 * `acknowledge.historyUnknown` ONLY when the hold's history is unknown (the server 400s it otherwise missing, and it
 * is meaningless otherwise). Null when the hold cannot be confirmed from this page.
 */
export function buildCandidateConfirmBody(
  hold: StockPrepRefreshHold,
  receipt: StockPrepRefreshReceipt | null,
  options: { confirmProjectNo: string; historyAcknowledged: boolean; note?: string | null },
): StockPrepRefreshConfirmBody | null {
  if (stockPrepRefreshHoldConfirmMode(hold) !== 'confirm' || !hold.confirmable || !holdFingerprintsPresent(hold)) return null
  if (!receipt || !receiptCompleteFor(receipt, hold.id)) return null
  const candidateId = hold.candidates[0]?.candidateId
  if (typeof candidateId !== 'string' || candidateId.length === 0) return null
  const historyUnknown = hold.history === 'history_unknown'
  if (historyUnknown && !options.historyAcknowledged) return null
  const note = typeof options.note === 'string' && options.note.trim().length > 0 ? options.note.trim() : null
  return {
    confirmProjectNo: options.confirmProjectNo,
    holdId: hold.id,
    holdFingerprint: hold.fingerprint,
    comparisonFingerprint: hold.comparisonFingerprint as string,
    evidenceFingerprint: hold.evidenceFingerprint as string,
    readReceipt: receipt.id,
    candidateId,
    basis: note ? { kind: 'puller_confirmed_same_demand', note } : { kind: 'puller_confirmed_same_demand' },
    ...(historyUnknown ? { acknowledge: { historyUnknown: true as const } } : {}),
  }
}

/**
 * The re-confirm body (§8.3): `continuation: { id, revision }` from the DETAIL read (the revision the server holds),
 * no `candidateId`, no `basis`. Null without the detail read or when the detail names another relationship.
 */
export function buildReconfirmBody(
  hold: StockPrepRefreshHold,
  receipt: StockPrepRefreshReceipt | null,
  continuation: StockPrepRefreshContinuationDetail['continuation'] | null,
  options: { confirmProjectNo: string; historyAcknowledged: boolean },
): StockPrepRefreshConfirmBody | null {
  if (stockPrepRefreshHoldConfirmMode(hold) !== 'reconfirm' || !hold.confirmable || !holdFingerprintsPresent(hold)) return null
  if (!receipt || !receiptCompleteFor(receipt, hold.id)) return null
  if (!continuation || continuation.id !== hold.continuationId || !Number.isInteger(continuation.revision) || continuation.revision < 1) return null
  const historyUnknown = hold.history === 'history_unknown'
  if (historyUnknown && !options.historyAcknowledged) return null
  return {
    confirmProjectNo: options.confirmProjectNo,
    holdId: hold.id,
    holdFingerprint: hold.fingerprint,
    comparisonFingerprint: hold.comparisonFingerprint as string,
    evidenceFingerprint: hold.evidenceFingerprint as string,
    readReceipt: receipt.id,
    continuation: { id: continuation.id, revision: continuation.revision },
    ...(historyUnknown ? { acknowledge: { historyUnknown: true as const } } : {}),
  }
}

/**
 * Whether 「放回普通刷新」 (`release_to_normal_refresh`) may be OFFERED for this hold (§8.4): a relationship_reconfirm
 * hold whose recorded verdict is `new_position_removed` AND whose recorded new-position count is the INTEGER 0. An
 * absent or null count is "no count recorded" (delta review N-7) — no release control; the server refuses anyway.
 */
export function releaseAdmissibleOnPage(hold: Pick<StockPrepRefreshHold, 'kind' | 'verification' | 'runbookOnly'>): boolean {
  if (hold.kind !== 'relationship_reconfirm' || hold.runbookOnly === true) return false
  const verification = hold.verification
  if (!verification || verification.verdict !== 'new_position_removed') return false
  const count = verification.componentNewPositionCount
  return typeof count === 'number' && Number.isInteger(count) && count === 0
}

/**
 * The end body (§8.4). A release names the hold the page showed (`factsHoldId` + `factsHoldFingerprint`, PR-4's
 * fix B1 — the store refuses STALE `facts_moved` if the computation moved); an escalation carries NEITHER key (the
 * server 400s them on any other outcome). `superseded_by_new_confirmation` is confirm-only and never offered.
 */
export function buildEndBody(
  hold: Pick<StockPrepRefreshHold, 'id' | 'fingerprint'>,
  continuation: StockPrepRefreshContinuationDetail['continuation'] | null,
  outcome: StockPrepRefreshEndOutcome,
  options: { confirmProjectNo: string; note?: string | null },
): StockPrepRefreshEndBody | null {
  if (!continuation || !Number.isInteger(continuation.revision) || continuation.revision < 1) return null
  const note = typeof options.note === 'string' && options.note.trim().length > 0 ? options.note.trim() : null
  const base: StockPrepRefreshEndBody = { confirmProjectNo: options.confirmProjectNo, revision: continuation.revision, outcome, ...(note ? { note } : {}) }
  if (outcome === 'release_to_normal_refresh') return { ...base, factsHoldId: hold.id, factsHoldFingerprint: hold.fingerprint }
  if (outcome === 'escalate_special_repair') return base
  return null
}

/** The codes after which the page re-reads page 1: the hold moved on under a newer computation (id churn). */
export const STOCK_PREP_REFRESH_REREAD_CODES: readonly string[] = Object.freeze([
  'STOCK_PREP_REFRESH_HOLD_NOT_FOUND',
  'STOCK_PREP_CONTINUATION_CONFIRM_STALE',
  'STOCK_PREP_CONTINUATION_NOT_FOUND',
  // PR-9: the change plan moved on (a newer computation, a replaced or absorbed plan) — re-read the page.
  'STOCK_PREP_CHANGE_PLAN_STALE',
  'STOCK_PREP_CHANGE_REVIEW_STALE',
  'STOCK_PREP_CHANGE_PLAN_NOT_FOUND',
])

/** The read-receipt reasons that mean "the item changed — read it again" rather than "read the rest". */
export const STOCK_PREP_REFRESH_REREAD_RECEIPT_REASONS: readonly string[] = Object.freeze(['fingerprint_moved', 'hold_not_in_receipt'])

export function stockPrepRefreshNeedsReread(code: string | null | undefined, reason: string | null | undefined): boolean {
  if (typeof code !== 'string') return false
  if (STOCK_PREP_REFRESH_REREAD_CODES.includes(code)) return true
  return (code === 'STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE' || code === 'STOCK_PREP_CHANGE_REVIEW_READ_RECEIPT_INCOMPLETE')
    && typeof reason === 'string'
    && STOCK_PREP_REFRESH_REREAD_RECEIPT_REASONS.includes(reason)
}

/** A value from a hold payload, as text for a table cell. Never logged, never stored. */
export function stockPrepRefreshCellText(value: unknown): string {
  if (value === null || value === undefined || value === '') return '—'
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map((entry) => stockPrepRefreshCellText(entry)).join(' / ')
  try {
    return JSON.stringify(value)
  } catch {
    return '—'
  }
}

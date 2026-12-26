// 备料分批拉取第一期 step 5 PR-9 (design §10.3, §13; register R-77) — 「物料变更确认」's change-plan sections: the client for
// the three PR-8 routes (#6584) and the pure helpers the sections are built from. Kept out of any `api/` directory on
// purpose (the vite browser harness routes `**/api/**`).
//
//   GET  …/projects/:projectNo/refresh/change-plans/current      the PRIVATE change-plan page (values) + the receipt
//   POST …/projects/:projectNo/refresh/change-plans/confirm      the whole open content-class hold set as ONE plan
//   POST …/projects/:projectNo/refresh/change-reviews/complete   the review of the written plan (变更复核)
//
// All three are the PULL tier and CLOSED-ALLOW-LISTED server-side (http-routes.cjs
// `VALID_STOCK_PREPARATION_REFRESH_CHANGE_PLAN_*` / `…_CHANGE_REVIEW_KEYS`): an extra key is 400. So this module sends
// EXACTLY those keys — `tenantId` only when non-blank and NEVER `workspaceId` (the refreshQueue.ts rule), and every write
// carries the number the puller TYPED as `confirmProjectNo` (the route compares it with the path before anything else).
//
// EVERY ECHO COMES FROM THE SERVER. The confirm's `holdIds` and its three fingerprints are copied verbatim from the
// page's `proposal` (never derived here, never from the loaded holds); the review's `changePlanId` / `contentDigest` from
// `current.written`. The receipt is the page's ONE receipt id (the holds pages and the plan pages thread the same id).
// `recordLimit` is NEVER sent: the server default (100) keeps the written plan's page count — and so its receipt entry —
// stable across reads (a moving page count would restart the receipt's page set).
//
// VALUES. The change-plan page is VALUE-BEARING by design (pull tier, audited server-side before the response). This
// module returns it to the page and keeps nothing: no cache, no storage, no console. Errors carry clamped tokens only
// (StockPreparationConfirmApiError).
// The three calls themselves live on `createStockPrepRefreshQueueApi` (refreshQueue.ts), so the page keeps ONE test seam
// and this module imports refreshQueue.ts one way only (no import cycle).
import { receiptCompleteFor, type StockPrepRefreshHold, type StockPrepRefreshPageSummary, type StockPrepRefreshReceipt } from './refreshQueue'
import { defaultPlan, parsePlan, type DispositionPlan } from './materialDisposition'

/** Mirrors of the server's closed allow-lists (http-routes.cjs). CP-BODY pins them against the plugin source. */
export const STOCK_PREP_REFRESH_CHANGE_PLAN_QUERY_KEYS = Object.freeze(['tenantId', 'recordCursor', 'recordLimit', 'receipt'])
export const STOCK_PREP_REFRESH_CHANGE_PLAN_CONFIRM_KEYS = Object.freeze([
  'tenantId', 'confirmProjectNo', 'holdIds', 'holdSetFingerprint', 'planFingerprint', 'sourceContentDigest', 'readReceipt', 'candidates',
])
export const STOCK_PREP_REFRESH_CHANGE_REVIEW_KEYS = Object.freeze(['tenantId', 'confirmProjectNo', 'changePlanId', 'contentDigest', 'conclusion', 'notes', 'readReceipt'])

/** The plugin pairing core's `CONTENT_CLASS_HOLD_KINDS` (RS-CLASS pins it, both ways). */
export const STOCK_PREP_CONTENT_CLASS_HOLD_KINDS = Object.freeze(['content_change', 'relationship_content_change', 'candidate_content_differs'])
/** The store's `REVIEW_CONCLUSIONS` (CP-CONTRACT pins it). */
export const STOCK_PREP_CHANGE_REVIEW_CONCLUSIONS = Object.freeze(['handled', 'handled_with_notes'] as const)
export type StockPrepChangeReviewConclusion = typeof STOCK_PREP_CHANGE_REVIEW_CONCLUSIONS[number]
/** The store's `REVIEW_NOTES_MAX_LENGTH` and `BASIS_NOTE_MAX_LENGTH` (CP-CONTRACT pins both). */
export const STOCK_PREP_CHANGE_REVIEW_NOTES_MAX_LENGTH = 2000
export const STOCK_PREP_CHANGE_PLAN_BASIS_NOTE_MAX_LENGTH = 2000
/** The decisions module's `RECORD_PAGE_LIMIT_DEFAULT` — the page size every read here gets (no `recordLimit` sent). */
export const STOCK_PREP_CHANGE_PLAN_RECORD_PAGE_DEFAULT = 100

/**
 * The store's control-character rule (continuation-store.cjs `CONTROL_CHARACTER_PATTERN`): C0, DEL, C1 and the two
 * Unicode line separators — a line break included. Built from char codes so no separator byte sits in this source.
 */
const CONTROL_CHARACTER_PATTERN = new RegExp(`[\\x00-\\x1F\\x7F-\\x9F${String.fromCharCode(0x2028)}${String.fromCharCode(0x2029)}]`)

// ---------------------------------------------------------------------------
// shapes (decisions.cjs `readChangePlanCurrent`, `confirmChangePlan`, `completeChangeReview`) — loose where they carry values
// ---------------------------------------------------------------------------

export interface StockPrepChangePlanRecordPage {
  index: number
  count: number
  size: number
  next: number | null
}

export interface StockPrepChangePlanProposalRecord {
  recordId: unknown
  /** Private read evidence only. Absence on an older server means manual review. */
  dispositionCheck?: 'verified' | 'manual'
  key?: unknown
  root?: unknown
  inContinuation?: unknown
  fields?: Record<string, { before?: unknown; after?: unknown } | unknown>
  present?: unknown
  humanColumnsPresent?: Record<string, unknown> | null
}

export interface StockPrepChangePlanCandidate {
  holdId: string
  candidateId: string | null
  history: string
}

export interface StockPrepChangePlanProposal {
  blocked: string | null
  holdIds: string[]
  holdSetFingerprint: string | null
  planFingerprint: string | null
  sourceContentDigest: string | null
  recordCount: number
  structureHoldOpen: boolean
  runbookHoldOpen: boolean
  candidates: StockPrepChangePlanCandidate[]
  recordPage: StockPrepChangePlanRecordPage
  records: StockPrepChangePlanProposalRecord[]
}

export interface StockPrepChangePlanCell {
  baseline?: unknown
  before?: unknown
  after?: unknown
  reviewOnly?: unknown
  current?: unknown
}

export interface StockPrepChangePlanRecord {
  recordId: unknown
  key?: unknown
  root?: unknown
  inContinuation?: unknown
  present?: unknown
  humanColumnsPresent?: Record<string, unknown> | null
  fields?: Record<string, StockPrepChangePlanCell>
}

export interface StockPrepChangePlanView {
  id: string
  status: string
  recordCount: number
  writeRecordCount?: number
  planFingerprint: string | null
  reviewBaselineDigest?: unknown
  absorbedChangePlanIds: string[]
  confirmedAt?: unknown
  confirmedBySelf: boolean
  writtenAt?: unknown
  writtenContentDigest: string | null
  /** Optional, read-only evidence identifying the original confirmation. Never include it in a decision. */
  reviewOrigin?: unknown
  /** Written plans only. */
  currentContentDigest?: string | null
  contentMatchesWrite?: boolean
  recordPage: StockPrepChangePlanRecordPage
  records: StockPrepChangePlanRecord[]
}

// The server serializes these instants with toISOString(). Never guess a time zone
// or silently roll a date such as February 30 into the following month.
export function planInstant(raw: unknown): string | null {
  if (typeof raw !== 'string' || raw.length !== 24) return null
  const timestamp = Date.parse(raw)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === raw ? raw : null
}

export type ReviewOrigin = {
  executionId: string
  included: number
  expected: { planFingerprint: string; confirmedAt: string; recordCount: number }
} & (
  | { kind: 'original'; result: 'succeeded' | 'landed' }
  | { kind: 'recovery'; result: 'landed' | 'mixed' | 'unknown' }
)

/** Only a server-proven link can open history. Neither the time nor the current plan id is a locator. */
export function reviewOriginFor(plan: StockPrepChangePlanView | null): ReviewOrigin | null {
  if (plan?.status !== 'written' || !plan.reviewOrigin || typeof plan.reviewOrigin !== 'object'
    || Array.isArray(plan.reviewOrigin)) return null
  const raw = plan.reviewOrigin as Record<string, unknown>
  const keys = ['kind', 'executionId', 'result', 'planFingerprint', 'confirmedRecordCount']
  if (Object.keys(raw).length !== keys.length || !keys.every(key => Object.prototype.hasOwnProperty.call(raw, key))) return null
  const { kind, executionId, result, planFingerprint, confirmedRecordCount } = raw
  const confirmedAt = planInstant(plan.confirmedAt)
  const writtenAt = planInstant(plan.writtenAt)
  const included = plan.writeRecordCount
  if (!confirmedAt || !writtenAt || confirmedAt > writtenAt
    || typeof executionId !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(executionId) || executionId === '.' || executionId === '..'
    || typeof planFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(planFingerprint)
    || typeof plan.planFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(plan.planFingerprint)
    || !Number.isSafeInteger(plan.recordCount) || typeof included !== 'number'
    || !Number.isSafeInteger(included) || included < 1 || included > plan.recordCount
    || (included < plan.recordCount && !plan.absorbedChangePlanIds?.length)
    || typeof confirmedRecordCount !== 'number' || !Number.isSafeInteger(confirmedRecordCount)
    || confirmedRecordCount < included || confirmedRecordCount > 5000
    || (result !== 'mixed' && confirmedRecordCount !== included)) return null
  const expected = { planFingerprint, confirmedAt, recordCount: confirmedRecordCount }
  // A normal finish and recovery P1 both promote the original plan. Other
  // recovery paths register a separately fingerprinted review of a subset.
  if (kind === 'original' && (result === 'succeeded' || result === 'landed') && planFingerprint === plan.planFingerprint) {
    return { kind, result, executionId, included, expected }
  }
  if (kind === 'recovery' && (result === 'landed' || result === 'mixed' || result === 'unknown')
    && planFingerprint !== plan.planFingerprint) return { kind, result, executionId, included, expected }
  return null
}

export interface StockPrepMaterialRulesBinding {
  projectNo: string
  targetId: string
  sheetId: string
  version: number
  status: 'active' | 'archived'
}

/** An unbound page is still a valid manual review. Never guess its registration from the project number. */
export function materialRulesBindingFor(page: StockPrepChangePlanPage | null, projectNo: string): StockPrepMaterialRulesBinding | null {
  const binding = page?.materialRulesBinding
  if (!binding || binding.projectNo !== projectNo || !projectNo.trim()
    || typeof binding.targetId !== 'string' || !binding.targetId.trim()
    || typeof binding.sheetId !== 'string' || !binding.sheetId.trim()
    || !Number.isSafeInteger(binding.version) || binding.version < 0
    || (binding.status !== 'active' && binding.status !== 'archived')) return null
  return binding
}

export interface RulesAtReceipt {
  version: number
  active: DispositionPlan
}

// Only the private response can establish a batch's historical rules. An absent
// snapshot is never reconstructed from the editable, current order settings.
export function receiptRulesFor(page: StockPrepChangePlanPage | null, projectNo: string): RulesAtReceipt | null {
  const binding = materialRulesBindingFor(page, projectNo)
  const snapshot = objectValue(page?.materialRulesAtReceipt)
  if (!snapshot || binding?.status !== 'active' || Object.keys(snapshot).length !== 2
    || !Object.prototype.hasOwnProperty.call(snapshot, 'active') || !Object.prototype.hasOwnProperty.call(snapshot, 'version')) return null
  const version = snapshot.version
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 || version > binding.version) return null
  const active = parsePlan(snapshot.active)
  if (!active || (version === 0 && (active.preset !== 'std' || active.name !== defaultPlan('std').name
    || Object.keys(active.overrides).length || active.actions || active.manual))) return null
  return { version, active }
}

export interface StockPrepChangePlanPage {
  materialRulesBinding?: StockPrepMaterialRulesBinding
  materialRulesAtReceipt?: RulesAtReceipt | null
  selectedDispatch?: unknown
  restoredQuantityReviewContext?: unknown
  restoredQuantityReviews?: unknown
  refresh: StockPrepRefreshPageSummary & { holdSetFingerprint?: string | null; decisionVersion?: unknown }
  proposal: StockPrepChangePlanProposal
  current: { confirmed: StockPrepChangePlanView | null; written: StockPrepChangePlanView | null }
  readReceipt: StockPrepRefreshReceipt | null
}

export interface StockPrepChangePlanCandidateDecision {
  holdId: string
  candidateId: string
  basis: { kind: 'puller_confirmed_same_demand'; note?: string }
  acknowledge?: { historyUnknown: true }
}

export interface StockPrepChangePlanConfirmBody {
  confirmProjectNo: string
  holdIds: string[]
  holdSetFingerprint: string
  planFingerprint: string
  sourceContentDigest: string
  readReceipt: string
  candidates?: StockPrepChangePlanCandidateDecision[]
}

export interface StockPrepChangeReviewBody {
  confirmProjectNo: string
  changePlanId: string
  contentDigest: string
  conclusion: StockPrepChangeReviewConclusion
  notes?: string
  readReceipt: string
}

/** 201 (decisions.cjs `confirmChangePlan`). */
export interface StockPrepChangePlanConfirmResult {
  changePlanId?: string
  recordCount?: number
  holdCount?: number
  continuationIds?: string[]
  decisionVersion?: unknown
  generation?: unknown
  state?: string
  nextStep?: string
}

/** 200 (decisions.cjs `completeChangeReview`). */
export interface StockPrepChangeReviewResult {
  changePlanId?: string
  status?: string
  recordCount?: number
  reviewedContentDigest?: string
  decisionVersion?: unknown
  nextStep?: string
}

export interface StockPrepChangePlanQuery {
  recordCursor?: number | null
  receipt?: string | null
}

export interface StockPrepChangePlanCalls {
  readChangePlan(projectNo: string, query?: StockPrepChangePlanQuery): Promise<StockPrepChangePlanPage>
  confirmChangePlan(projectNo: string, body: StockPrepChangePlanConfirmBody): Promise<StockPrepChangePlanConfirmResult>
  completeChangeReview(projectNo: string, body: StockPrepChangeReviewBody): Promise<StockPrepChangeReviewResult>
  dispatchSelectedChangePlan?(projectNo: string, body: StockPrepSelectedDispatchBody): Promise<unknown>
  preflightSelectedReduction?(projectNo: string, body: StockPrepReductionPreflightBody): Promise<unknown>
  applySelectedReduction?(projectNo: string, body: StockPrepReductionApplyBody): Promise<unknown>
  recoverSelectedReduction?(projectNo: string, body: StockPrepReductionApplyBody): Promise<unknown>
}

interface StockPrepSelectedDispatchComparison {
  demandId: string
  references: { recordId: string; recordVersion: number }[]
  snapshotBatchId: string
  snapshotLineId: string
  snapshotVersion: number
  candidateSetFingerprint: string
  comparisonFingerprint?: string
}

type SelectedDispatchDisposition = { holdId: string } & (
  | { mode: 'supplement'; comparisonSelection: StockPrepSelectedDispatchComparison; treatment?: 'increment' }
  | { mode: 'independent' }
)

export interface StockPrepSelectedDispatchBody extends Omit<StockPrepChangePlanConfirmBody, 'candidates'> {
  decisionVersion: number
  deferredHoldIds: string[]
  disposition: SelectedDispatchDisposition
}

interface ReductionAllocation {
  recordId: string
  recordVersion: number
  reduceBy: number
}

export interface StockPrepReductionPreflightBody extends Omit<StockPrepSelectedDispatchBody, 'disposition'> {
  disposition: {
    holdId: string
    mode: 'reduce'
    comparisonSelection: StockPrepSelectedDispatchComparison
    treatment: 'keep'
    fingerprint: string
    allocations: ReductionAllocation[]
  }
}

export interface StockPrepReductionApplyBody extends StockPrepReductionPreflightBody {
  operationId: string
  confirmReduction: true
}

export type StockPrepSelectedDispatchChoice = { id: string; appendQuantity: number } & (
  | {
    mode: 'supplement'
    basis: number
    basisLabel?: string
    selection: StockPrepSelectedDispatchComparison
    treatment?: 'increment'
    modelChange?: { priorModel: string; receivedModel: string; mixedBasis?: true }
    reduction?: ReductionSummary
    unavailable?: 'review_reduction' | 'no_change' | 'review_model'
  }
  | { mode: 'independent' }
)

interface ReductionCounts {
  protectedQuantity: number
  unknownQuantity: number
  maxReduction: number
}

export type ReductionExecutionSignal = 'issue_confirmed' | 'arrival_recorded'

interface ReductionPreflight {
  fingerprint: string
  rows: { recordId: string; recordVersion: number; model: string; quantity: number; maxReduction: number }[]
}

interface ReductionSummary extends ReductionCounts {
  independent?: true
  preflight?: ReductionPreflight
  requestedReduction: number
  designUnit: string
  incomingModel?: string
  models: (ReductionCounts & { model: string; quantity: number; executionSignals?: ReductionExecutionSignal[] })[]
}

interface StockPrepSelectedDispatchOffer {
  holdId: string
  recordId: string
  sourceQuantity: number
  deferredCount: number
  choices: StockPrepSelectedDispatchChoice[]
  reductionOnly: boolean
}

export interface RestoredQuantityReview {
  snapshotLineId: string
  componentCode: string
  model: string
  receivedQuantity: number
  comparisonQuantity: number
  designUnit: string
  independentDemand?: { snapshotVersion: number; model: string; quantity: number }
}

const RESTORED_QUANTITY_REVIEW_FIELDS = [
  'snapshotLineId', 'componentCode', 'model', 'receivedQuantity', 'comparisonQuantity', 'designUnit',
]
const RESTORED_QUANTITY_REVIEW_LIMIT = 12

export interface StockPrepSelectedDispatchOutcome {
  recordId: string
  quantity: number
  deferredCount: number
}

// ---------------------------------------------------------------------------
// pure helpers (the half the unit suite drives)
// ---------------------------------------------------------------------------

function nonBlank(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null
}

function safeQuantity(value: unknown, minimum = 1): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
}

function validDispatchComparison(value: unknown): value is StockPrepSelectedDispatchComparison {
  const selection = objectValue(value)
  if (!selection) return false
  const hasComparison = Object.prototype.hasOwnProperty.call(selection, 'comparisonFingerprint')
  if (hasComparison && (typeof selection.comparisonFingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(selection.comparisonFingerprint))) return false
  if (Object.keys(selection).length !== (hasComparison ? 7 : 6) || !nonBlank(selection.demandId)
    || !nonBlank(selection.snapshotBatchId) || !nonBlank(selection.snapshotLineId)
    || !nonBlank(selection.candidateSetFingerprint) || !safeQuantity(selection.snapshotVersion)
    || !Array.isArray(selection.references) || !selection.references.length) return false
  return selection.references.every(ref => {
    const reference = objectValue(ref)
    return reference && Object.keys(reference).length === 2 && nonBlank(reference.recordId) && safeQuantity(reference.recordVersion)
  })
}

// Only the service can identify a mixed basis. Its prior model then describes
// the changed source row, not the whole group. These labels never enter a write.
function dispatchModelChange(value: unknown, selection: StockPrepSelectedDispatchComparison) {
  const pair = objectValue(value)
  if (!pair || Object.keys(pair).length !== (pair.mixedBasis === true ? 3 : 2)) return null
  if (pair.mixedBasis === true && new Set(selection.references.map(ref => ref.recordId)).size < 2) return null
  const { priorModel, receivedModel } = pair
  if (!nonBlank(priorModel) || !nonBlank(receivedModel) || priorModel === receivedModel
    || [priorModel, receivedModel].some(model => model.trim() !== model || CONTROL_CHARACTER_PATTERN.test(model))) return null
  return { priorModel, receivedModel, ...(pair.mixedBasis === true ? { mixedBasis: true as const } : {}) }
}

function reductionLabel(value: unknown): value is string {
  return nonBlank(value) && value.trim() === value && !CONTROL_CHARACTER_PATTERN.test(value)
}

export function restoredQuantityReviewContextOf(value: unknown): string | null {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) ? value : null
}

/** A physical demand comparison for manual review, independent of the proposal rows and write bodies. */
export function restoredQuantityReviewsFor(page: StockPrepChangePlanPage | null): RestoredQuantityReview[] {
  if (!page || page.current.confirmed !== null || page.current.written !== null || !changePlanHasDispatchEcho(page)
    || page.proposal.blocked !== null || page.proposal.structureHoldOpen !== false || page.proposal.runbookHoldOpen !== false
    || !proposalPageIds(page.proposal, 0)) return []
  return parseRestoredQuantityReviews(objectValue(page.selectedDispatch)?.restoredQuantityReviews)
}

/** The read-only result of the same accepted trial, with no intervening ordinary change plan. */
export function restoredQuantityReviewsForTrial(
  value: unknown,
  context: string,
  projectNo: string,
  sheetId: string,
): RestoredQuantityReview[] {
  if (!restoredQuantityReviewContextOf(context) || !stockPrepChangePlanPageUsable(value)
    || value.restoredQuantityReviewContext !== context) return []
  const { current, proposal, refresh } = value
  if (refresh?.readable !== true || refresh.status !== 'executed_pending_settlement'
    || refresh.governed !== 'pilot' || refresh.pilot !== true || value.readReceipt !== null
    || refresh.counts?.pendingConfirm !== 0 || refresh.counts.openExecutions !== 0 || refresh.counts.pendingReviews !== 0
    || refresh.holdSetFingerprint !== null || !safeQuantity(refresh.decisionVersion, 0)
    || current.confirmed !== null || current.written !== null
    || proposal.blocked !== 'no_content_hold' || proposal.structureHoldOpen !== false || proposal.runbookHoldOpen !== false
    || proposal.holdIds.length || proposal.records.length || proposal.candidates.length || proposal.recordCount !== 0
    || proposal.recordPage.index !== 0 || proposal.recordPage.count !== 1 || proposal.recordPage.next !== null
    || proposal.holdSetFingerprint !== null || proposal.planFingerprint !== null
    || typeof proposal.sourceContentDigest !== 'string' || !/^[a-f0-9]{32}$/.test(proposal.sourceContentDigest)) return []
  if (value.materialRulesBinding !== undefined) {
    const binding = materialRulesBindingFor(value, projectNo)
    if (binding?.status !== 'active' || binding.sheetId !== sheetId) return []
  }
  return parseRestoredQuantityReviews(value.restoredQuantityReviews, true)
}

/** Null means the private payload did not prove it belongs to the independently pinned registration. */
export function latestRestoredQuantityReviews(value: unknown, binding: StockPrepMaterialRulesBinding): RestoredQuantityReview[] | null {
  const page = objectValue(value)
  if (!page || !Array.isArray(page.rows)) return null
  const keys = Object.keys(page)
  if (!page.rows.length) return keys.length === 1 && keys[0] === 'rows' ? [] : null
  const target = objectValue(page.registeredTarget)
  if (keys.length !== 2 || !keys.includes('rows') || !keys.includes('registeredTarget')
    || !target || Object.keys(target).length !== 3 || binding.status !== 'active'
    || !['projectNo', 'sheetId', 'registrationId'].every(key => Object.prototype.hasOwnProperty.call(target, key))
    || target.projectNo !== binding.projectNo || target.sheetId !== binding.sheetId
    || target.registrationId !== binding.targetId) return null
  const rows = parseRestoredQuantityReviews(page.rows, true)
  return rows.length === page.rows.length ? rows : null
}

function parseRestoredQuantityReviews(raw: unknown, allowIndependentDemand = false): RestoredQuantityReview[] {
  if (!Array.isArray(raw) || raw.length > RESTORED_QUANTITY_REVIEW_LIMIT) return []

  const seen = new Set<string>()
  const reviews: RestoredQuantityReview[] = []
  for (const entry of raw) {
    const review = objectValue(entry)
    if (!review) return []
    const hasIndependentDemand = Object.prototype.hasOwnProperty.call(review, 'independentDemand')
    if ((hasIndependentDemand && (!allowIndependentDemand || raw.length !== 1))
      || Object.keys(review).length !== RESTORED_QUANTITY_REVIEW_FIELDS.length + Number(hasIndependentDemand)
      || !RESTORED_QUANTITY_REVIEW_FIELDS.every(field => Object.prototype.hasOwnProperty.call(review, field))) return []
    const { snapshotLineId, componentCode, model, receivedQuantity, comparisonQuantity, designUnit } = review
    if (!reductionLabel(snapshotLineId) || snapshotLineId.length > 128 || seen.has(snapshotLineId)
      || !reductionLabel(componentCode) || componentCode.length > 256
      || !reductionLabel(model) || model.length > 256 || !reductionLabel(designUnit) || designUnit.length > 32
      || !safeQuantity(receivedQuantity) || !safeQuantity(comparisonQuantity) || comparisonQuantity <= receivedQuantity) return []
    const row: RestoredQuantityReview = { snapshotLineId, componentCode, model, receivedQuantity, comparisonQuantity, designUnit }
    if (hasIndependentDemand) {
      const independent = objectValue(review.independentDemand)
      if (!independent || Object.keys(independent).length !== 3
        || !['snapshotVersion', 'model', 'quantity'].every(field => Object.prototype.hasOwnProperty.call(independent, field))
        || !safeQuantity(independent.snapshotVersion, 2)
        || !reductionLabel(independent.model) || independent.model.length > 256 || independent.model === model
        || independent.quantity !== comparisonQuantity) return []
      row.independentDemand = { snapshotVersion: independent.snapshotVersion, model: independent.model, quantity: comparisonQuantity }
    }
    seen.add(snapshotLineId)
    reviews.push(row)
  }
  return reviews
}

function validExecutionSignals(value: unknown): value is ReductionExecutionSignal[] {
  return Array.isArray(value) && value.length >= 1 && value.length <= 2
    && [...value].every(signal => signal === 'issue_confirmed' || signal === 'arrival_recorded')
    && new Set(value).size === value.length
}

function isIndependentDemand(selection: StockPrepSelectedDispatchComparison): boolean {
  return selection.demandId.startsWith('demand:v1:')
}

// Every active row must retain at least one unit. The server caps both the
// model totals and the combined total at the same requested reduction.
function dispatchReduction(value: unknown, basis: number, requested: number, selection: StockPrepSelectedDispatchComparison): ReductionSummary | null {
  const summary = objectValue(value)
  const hasIncomingModel = summary && Object.prototype.hasOwnProperty.call(summary, 'incomingModel')
  const hasPreflight = summary && Object.prototype.hasOwnProperty.call(summary, 'preflight')
  if (!summary || Object.keys(summary).length !== 6 + Number(hasIncomingModel) + Number(hasPreflight) || !safeQuantity(requested)
    || summary.requestedReduction !== requested || !reductionLabel(summary.designUnit)
    || !safeQuantity(summary.maxReduction, 0) || summary.maxReduction > requested
    || !Array.isArray(summary.models) || !summary.models.length) return null
  const models: ReductionSummary['models'] = []
  const names = new Set<string>()
  let total = 0
  let protectedTotal = 0
  let unknownTotal = 0
  let capTotal = 0
  for (const item of summary.models) {
    const row = objectValue(item)
    if (!row) return null
    const hasSignals = Object.prototype.hasOwnProperty.call(row, 'executionSignals')
    if (Object.keys(row).length !== (hasSignals ? 6 : 5)) return null
    const { model, quantity, protectedQuantity, unknownQuantity, maxReduction } = row
    if (!reductionLabel(model) || names.has(model) || !safeQuantity(quantity)
      || !safeQuantity(protectedQuantity, 0) || !safeQuantity(unknownQuantity, 0) || !safeQuantity(maxReduction, 0)
      || maxReduction > requested || maxReduction >= quantity
      || protectedQuantity + unknownQuantity + maxReduction > quantity) return null
    names.add(model)
    total += quantity
    if (total > basis) return null
    protectedTotal += protectedQuantity
    unknownTotal += unknownQuantity
    capTotal += maxReduction
    const modelCounts = { model, quantity, protectedQuantity, unknownQuantity, maxReduction }
    if (hasSignals) {
      if (!validExecutionSignals(row.executionSignals) || unknownQuantity === 0 || maxReduction !== 0
        || summary.maxReduction !== 0) return null
      models.push({ ...modelCounts, executionSignals: [...row.executionSignals] })
    } else {
      models.push(modelCounts)
    }
  }
  if (total !== basis || protectedTotal !== summary.protectedQuantity
    || unknownTotal !== summary.unknownQuantity || summary.maxReduction !== Math.min(requested, capTotal)) return null
  const incomingModel = reductionLabel(summary.incomingModel) ? summary.incomingModel : undefined
  // An older server may still include a preflight for a separately dispatched demand.
  const independent = isIndependentDemand(selection)
  const preflight = !independent && hasPreflight && (!hasIncomingModel || incomingModel) && requested === summary.maxReduction
    ? readReductionPreflight(summary.preflight, selection, models, requested) : null
  return { ...(independent ? { independent: true as const } : {}), ...(preflight ? { preflight } : {}),
    requestedReduction: requested, protectedQuantity: protectedTotal, unknownQuantity: unknownTotal,
    maxReduction: summary.maxReduction, designUnit: summary.designUnit, models, ...(incomingModel ? { incomingModel } : {}) }
}

// A row limit is usable only when the ordered references, versions and per-model totals agree.
function readReductionPreflight(
  value: unknown, selection: StockPrepSelectedDispatchComparison, models: ReductionSummary['models'], requested: number,
): ReductionPreflight | null {
  const proof = objectValue(value)
  if (![selection.demandId, selection.snapshotBatchId, selection.snapshotLineId].every(reductionLabel)
    || !/^[a-f0-9]{64}$/.test(selection.candidateSetFingerprint)) return null
  if (!proof || Object.keys(proof).length !== 2 || typeof proof.fingerprint !== 'string'
    || !/^[a-f0-9]{64}$/.test(proof.fingerprint) || !Array.isArray(proof.rows)
    || proof.rows.length !== selection.references.length) return null
  const totals = new Map(models.map(model => [model.model, { quantity: 0, maxReduction: 0 }]))
  const seen = new Set<string>()
  const rows: ReductionPreflight['rows'] = []
  for (const [index, ref] of selection.references.entries()) {
    const row = objectValue(proof.rows[index])
    if (!row || Object.keys(row).length !== 5 || row.recordId !== ref.recordId || row.recordVersion !== ref.recordVersion
      || !reductionLabel(ref.recordId) || seen.has(ref.recordId) || !reductionLabel(row.model) || !safeQuantity(row.quantity)
      || !safeQuantity(row.maxReduction, 0) || row.maxReduction >= row.quantity || row.maxReduction > requested) return null
    const total = totals.get(row.model)
    if (!total) return null
    seen.add(ref.recordId)
    total.quantity += row.quantity
    total.maxReduction = Math.min(requested, total.maxReduction + row.maxReduction)
    rows.push({ ...ref, model: row.model, quantity: row.quantity, maxReduction: row.maxReduction })
  }
  if (models.some(model => {
    const total = totals.get(model.model)!
    return total.quantity !== model.quantity || total.maxReduction !== model.maxReduction
  })) return null
  return { fingerprint: proof.fingerprint, rows }
}

/** Associate advice with the open holds represented in this proposal slice. */
export function selectedDispatchAdviceFor(page: StockPrepChangePlanPage | null, holds: readonly StockPrepRefreshHold[], canDispatch = true) {
  const offers = new Map<string, StockPrepSelectedDispatchOffer>()
  const linkedRecords = new Set<string>()
  const result = { offers, linkedRecords }
  const advice = objectValue(page?.selectedDispatch)
  if (!page || page.proposal.blocked !== null || page.proposal.structureHoldOpen || page.proposal.runbookHoldOpen
    || page.current.confirmed || page.current.written || !Array.isArray(advice?.holds) || !changePlanHasDispatchEcho(page)) return result
  const { proposal } = page
  const holdIds = new Set(proposal.holdIds)
  const recordIds = new Set(proposal.records.map(record => record.recordId))
  const byHold = new Map(holds.map(hold => [hold.id, hold]))
  function recordFor(holdId: string): string | null {
    if (!holdIds.has(holdId)) return null
    const hold = byHold.get(holdId)
    const recordId = hold?.contentChanges?.[0]?.recordId
    return hold?.status === 'open' && hold.contentChanges.length === 1 && nonBlank(recordId) && recordIds.has(recordId)
      ? recordId : null
  }
  for (const holdId of Array.isArray(advice.linkedHoldIds) ? advice.linkedHoldIds : []) {
    if (!nonBlank(holdId) || byHold.get(holdId)?.kind !== 'content_change') continue
    const recordId = recordFor(holdId)
    if (recordId) linkedRecords.add(recordId)
  }
  for (const entry of advice.holds) {
    const raw = objectValue(entry)
    if (!raw || !nonBlank(raw.holdId) || !safeQuantity(raw.sourceQuantity)
      || !Array.isArray(raw.allowedModes) || !Array.isArray(raw.candidates)) continue
    const recordId = recordFor(raw.holdId)
    if (!recordId || linkedRecords.has(recordId)) continue
    if (offers.has(recordId)) {
      offers.clear()
      return result
    }

    const choices: StockPrepSelectedDispatchChoice[] = []
    const allowSupplement = canDispatch && raw.allowedModes.includes('supplement')
    for (const [index, entry] of raw.candidates.entries()) {
      const candidate = objectValue(entry)
      if (!candidate || !safeQuantity(candidate.basis, 0) || typeof candidate.delta !== 'number' || !Number.isSafeInteger(candidate.delta)
        || typeof candidate.modelTreatmentRequired !== 'boolean' || !validDispatchComparison(candidate.selection)) continue
      const { basis, delta, effect, basisLabel, selection } = candidate
      if (basisLabel !== undefined && (!nonBlank(basisLabel) || CONTROL_CHARACTER_PATTERN.test(basisLabel))) continue
      const reducing = effect === 'review_reduction' && delta < 0 && basis + delta === raw.sourceQuantity
      const reduction = reducing ? dispatchReduction(candidate.reduction, basis, -delta, selection) : null
      if (!allowSupplement && !reducing) continue
      if (candidate.reduction !== undefined && !reducing) continue
      const modelChange = candidate.modelTreatmentRequired && !selection.comparisonFingerprint
        ? dispatchModelChange(candidate.modelChange, selection) : null
      const unsupportedModel = (selection.comparisonFingerprint && candidate.modelTreatmentRequired)
        || (candidate.modelChange !== undefined && !modelChange)
      // The server supplies the group, amount and echo. A review-only option must
      // remain non-actionable even if the DOM selection is changed programmatically.
      const unavailable = effect === 'review_reduction' || delta < 0 ? 'review_reduction'
        : effect === 'no_change' || delta === 0 ? 'no_change'
          : unsupportedModel ? 'review_model' : undefined
      if (!unavailable && ((effect !== undefined && effect !== 'supplement') || basis + delta !== raw.sourceQuantity)) continue
      choices.push({ id: `supplement-${index}`, mode: 'supplement', basis, appendQuantity: delta, selection,
        ...(nonBlank(basisLabel) ? { basisLabel } : {}), ...(unavailable ? { unavailable } : {}),
        ...(modelChange && !unavailable ? { modelChange } : {}),
        ...(reduction ? { reduction } : {}),
        ...(candidate.modelTreatmentRequired ? { treatment: 'increment' } : {}) })
    }
    if (canDispatch && raw.allowedModes.includes('independent')) choices.push({ id: 'independent', mode: 'independent', appendQuantity: raw.sourceQuantity })
    if (choices.length) offers.set(recordId, { holdId: raw.holdId, recordId, sourceQuantity: raw.sourceQuantity,
      deferredCount: holdIds.size - 1, choices,
      reductionOnly: choices.every(choice => choice.mode === 'supplement' && choice.unavailable === 'review_reduction') })
  }
  return result
}

function changePlanHasDispatchEcho(page: StockPrepChangePlanPage) {
  const { holdIds, holdSetFingerprint, planFingerprint, sourceContentDigest } = page.proposal
  const { refresh } = page
  return refresh?.readable === true && refresh.status === 'pending_confirmation'
    && ((refresh.governed === 'pilot' && refresh.pilot === true) || (refresh.governed === 'protected' && refresh.pilot === false))
    && refresh.holdSetFingerprint === holdSetFingerprint
    && holdIds.length > 0 && holdIds.length === new Set(holdIds).size && safeQuantity(refresh.decisionVersion, 0)
    && nonBlank(holdSetFingerprint) && nonBlank(planFingerprint) && nonBlank(sourceContentDigest)
}

function selectedDecisionEcho(
  page: StockPrepChangePlanPage | null,
  receipt: StockPrepRefreshReceipt | null,
  offer: StockPrepSelectedDispatchOffer,
  confirmProjectNo: string,
) {
  if (!page || !changePlanHasDispatchEcho(page) || !receipt || !nonBlank(receipt.id) || !nonBlank(confirmProjectNo)) return null
  const linkedHoldIds = objectValue(page.selectedDispatch)?.linkedHoldIds
  if (Array.isArray(linkedHoldIds) && linkedHoldIds.includes(offer.holdId)) return null
  const { holdIds, holdSetFingerprint, planFingerprint, sourceContentDigest } = page.proposal
  if (!holdIds.includes(offer.holdId) || !changePlanReceiptProgress(receipt, holdIds).complete) return null
  return {
    confirmProjectNo,
    holdIds: [...holdIds],
    deferredHoldIds: holdIds.filter(id => id !== offer.holdId),
    holdSetFingerprint: holdSetFingerprint as string,
    planFingerprint: planFingerprint as string,
    sourceContentDigest: sourceContentDigest as string,
    decisionVersion: page.refresh.decisionVersion as number,
    readReceipt: receipt.id,
  }
}

export function buildSelectedDispatchBody(
  page: StockPrepChangePlanPage | null,
  receipt: StockPrepRefreshReceipt | null,
  offer: StockPrepSelectedDispatchOffer,
  choiceId: string,
  confirmProjectNo: string,
): StockPrepSelectedDispatchBody | null {
  const echo = selectedDecisionEcho(page, receipt, offer, confirmProjectNo)
  const choice = offer.choices.find(entry => entry.id === choiceId)
  if (!echo || !choice || !safeQuantity(choice.appendQuantity)
    || (choice.mode === 'supplement' && (choice.unavailable || choice.reduction))) return null
  const disposition: SelectedDispatchDisposition = choice.mode === 'supplement'
    ? { holdId: offer.holdId, mode: choice.mode, comparisonSelection: choice.selection, ...(choice.treatment ? { treatment: choice.treatment } : {}) }
    : { holdId: offer.holdId, mode: choice.mode }
  return { ...echo, disposition }
}

export function buildReductionPreflightBody(
  page: StockPrepChangePlanPage | null,
  receipt: StockPrepRefreshReceipt | null,
  offer: StockPrepSelectedDispatchOffer,
  choiceId: string,
  confirmProjectNo: string,
  keepModels: boolean,
  amounts: readonly string[],
): StockPrepReductionPreflightBody | null {
  const echo = selectedDecisionEcho(page, receipt, offer, confirmProjectNo)
  const choice = offer.choices.find(entry => entry.id === choiceId)
  if (!echo || !keepModels || choice?.mode !== 'supplement' || choice.unavailable !== 'review_reduction'
    || !choice.reduction?.preflight || isIndependentDemand(choice.selection)) return null
  const { rows, fingerprint } = choice.reduction.preflight
  if (amounts.length !== rows.length) return null
  const allocations: ReductionAllocation[] = []
  let total = 0
  for (const [index, row] of rows.entries()) {
    const amount = amounts[index]
    if (typeof amount !== 'string' || !/^(0|[1-9]\d*)$/.test(amount)) return null
    const reduceBy = Number(amount)
    if (!safeQuantity(reduceBy, 0) || reduceBy > row.maxReduction) return null
    total += reduceBy
    allocations.push({ recordId: row.recordId, recordVersion: row.recordVersion, reduceBy })
  }
  if (total !== choice.reduction.requestedReduction) return null
  return { ...echo, disposition: { mode: 'reduce', holdId: offer.holdId, comparisonSelection: choice.selection,
    treatment: 'keep', fingerprint, allocations } }
}

export function reductionPreflightVerified(result: unknown, body: StockPrepReductionPreflightBody): boolean {
  const data = objectValue(result)
  const { holdId, fingerprint, comparisonSelection, allocations } = body.disposition
  if (isIndependentDemand(comparisonSelection) || !data || Object.keys(data).length !== (data.applyEnabled === true ? 8 : 7)
    || data.status !== 'verified' || data.canApply !== false
    || data.holdId !== holdId || data.fingerprint !== fingerprint || data.demandId !== comparisonSelection.demandId
    || data.requestedReduction !== allocations.reduce((sum, row) => sum + row.reduceBy, 0)
    || !Array.isArray(data.allocations) || data.allocations.length !== allocations.length) return false
  const received = data.allocations
  return allocations.every((row, index) => {
    const other = objectValue(received[index])
    return !!other && Object.keys(other).length === 3 && row.recordId === other.recordId
      && row.recordVersion === other.recordVersion && row.reduceBy === other.reduceBy
  })
}

export function reductionReceiptVerified(
  result: unknown, body: StockPrepReductionApplyBody, preview: ReductionPreflight,
): boolean {
  const data = objectValue(result)
  const receipt = objectValue(data?.receipt)
  const { holdId, allocations, comparisonSelection, fingerprint } = body.disposition
  if (data?.state !== 'selection_applied' || data.decisionVersion !== body.decisionVersion + 1
    || !Array.isArray(data.selectedHoldIds) || data.selectedHoldIds.length !== 1 || data.selectedHoldIds[0] !== holdId
    || !Array.isArray(data.deferredHoldIds) || data.deferredHoldIds.length !== body.deferredHoldIds.length
    || !receipt || receipt.mode !== 'reduce' || receipt.holdId !== holdId || receipt.operationId !== body.operationId
    || receipt.demandId !== comparisonSelection.demandId || typeof receipt.replayed !== 'boolean'
    || !safeQuantity(receipt.requestedReduction) || receipt.requestedReduction !== allocations.reduce((n, row) => n + row.reduceBy, 0)
    || !Array.isArray(receipt.allocations) || receipt.allocations.length !== allocations.length
    || preview.fingerprint !== fingerprint || preview.rows.length !== allocations.length) return false
  const deferred = new Set(data.deferredHoldIds)
  if (!body.deferredHoldIds.every(id => deferred.has(id))) return false
  const received = receipt.allocations
  return allocations.every(({ recordId, recordVersion, reduceBy }, i) => {
    const row = objectValue(received[i])
    const before = preview.rows[i]
    return !!row && !!before && before.recordId === recordId && before.recordVersion === recordVersion
      && row.recordId === recordId && row.recordVersion === recordVersion && row.reduceBy === reduceBy
      && row.afterVersion === recordVersion + (reduceBy ? 1 : 0) && safeQuantity(row.afterQuantity)
      && row.afterQuantity === before.quantity - reduceBy
  })
}

export interface PendingReductionCheck {
  operationId: string
  verify(): Promise<{ quantity: number; deferredCount: number } | null>
}

// Retain only a read capability in the owning queue. No request, receipt or
// quantity goes into browser storage, a route parameter or a child event.
export function prepareReductionCheck(
  recover: StockPrepChangePlanCalls['recoverSelectedReduction'], projectNo: string,
  body: StockPrepReductionApplyBody, preview: ReductionPreflight,
): PendingReductionCheck | undefined {
  if (!recover) return undefined
  // Snapshot the JSON that crossed the wire, including the original read
  // receipt. A fresh holds page may have replaced it by the time we check.
  const original = JSON.stringify(body)
  const expected = { fingerprint: preview.fingerprint, rows: preview.rows.map(row => ({ ...row })) }
  return {
    operationId: body.operationId,
    async verify() {
      const request = JSON.parse(original) as StockPrepReductionApplyBody
      const result = await recover(projectNo, request)
      if (objectValue(objectValue(result)?.receipt)?.replayed !== true
        || !reductionReceiptVerified(result, request, expected)) return null
      return { quantity: request.disposition.allocations.reduce((sum, row) => sum + row.reduceBy, 0),
        deferredCount: request.deferredHoldIds.length }
    },
  }
}

/** A successful HTTP envelope alone does not establish that a row was dispatched. */
export function selectedDispatchReceiptOutcome(result: unknown, body: StockPrepSelectedDispatchBody): StockPrepSelectedDispatchOutcome | null {
  const data = objectValue(result)
  const receipt = objectValue(data?.receipt)
  if (data?.state !== 'selection_applied' || !safeQuantity(data.decisionVersion)
    || data.decisionVersion !== body.decisionVersion + 1 || !Array.isArray(data.selectedHoldIds)
    || data.selectedHoldIds.length !== 1 || data.selectedHoldIds[0] !== body.disposition.holdId
    || !Array.isArray(data.deferredHoldIds) || data.deferredHoldIds.length !== body.deferredHoldIds.length
    || !nonBlank(receipt?.operationId) || !nonBlank(receipt.recordId) || !safeQuantity(receipt.recordVersion)
    || !safeQuantity(receipt.quantity) || typeof receipt.replayed !== 'boolean' || receipt.mode !== body.disposition.mode) return null
  const deferred = new Set(data.deferredHoldIds)
  if (deferred.size !== body.deferredHoldIds.length || !body.deferredHoldIds.every(id => deferred.has(id))) return null
  return { recordId: receipt.recordId, quantity: receipt.quantity, deferredCount: deferred.size }
}

/**
 * Display only. Recognise the ordinary PLM expansion key without guessing the
 * meaning of a legacy or occurrence-specific identifier. Never use this label
 * for matching, confirmation, a write or a receipt.
 */
export function planRecordCaption(key: unknown, projectNo: string): { part: string; parents: string[] } | null {
  if (!nonBlank(key) || !key.startsWith('{') || !nonBlank(projectNo)) return null
  try {
    const parsed: unknown = JSON.parse(key)
    if (!parsed || typeof parsed !== 'object') return null
    const { componentSourceId, parentSourceId, path } = parsed as Record<string, unknown>
    if (!nonBlank(componentSourceId) || !Array.isArray(path) || !path.every(nonBlank)
      || path[path.length - 1] !== componentSourceId || (path[path.length - 2] ?? null) !== parentSourceId) return null
    // A different project, duplicate field, extra relationship configuration
    // or an unfamiliar encoding must remain distinguishable in the table.
    if (JSON.stringify({ projectNo, componentSourceId, parentSourceId, path }) !== key) return null
    return { part: componentSourceId, parents: path.slice(0, -1) }
  } catch {
    return null
  }
}

function isRecordPage(value: unknown): value is StockPrepChangePlanRecordPage {
  if (!value || typeof value !== 'object') return false
  const page = value as Record<string, unknown>
  return Number.isInteger(page.index) && Number.isInteger(page.count) && (page.count as number) >= 1
    && (page.next === null || Number.isInteger(page.next))
}

function isObjectList(value: unknown): boolean {
  return Array.isArray(value) && value.every(item => item !== null && typeof item === 'object' && !Array.isArray(item))
}

function isPlanView(value: unknown, status: 'confirmed' | 'written'): value is StockPrepChangePlanView {
  if (!value || typeof value !== 'object') return false
  const plan = value as Record<string, unknown>
  const { recordCount, writeRecordCount, absorbedChangePlanIds } = plan
  return nonBlank(plan.id) && plan.status === status && (status !== 'confirmed' || plan.writtenAt == null)
    && typeof recordCount === 'number' && Number.isSafeInteger(recordCount) && recordCount > 0
    && (writeRecordCount === undefined || (typeof writeRecordCount === 'number'
      && Number.isSafeInteger(writeRecordCount) && writeRecordCount > 0 && writeRecordCount <= recordCount))
    && Array.isArray(absorbedChangePlanIds) && absorbedChangePlanIds.every(nonBlank)
    && !absorbedChangePlanIds.includes(plan.id) && new Set(absorbedChangePlanIds).size === absorbedChangePlanIds.length
    && isRecordPage(plan.recordPage) && isObjectList(plan.records)
}

/**
 * FAIL CLOSED: the change-plan page is usable only when it is the PR-8 shape — a `proposal` object with an id list and
 * an integer record page, and a `current` object whose plans (when present) are well formed. Anything else (an empty
 * `{}`, an older backend, a non-integer page) is NOT "nothing to do": the page then offers no confirm and no review.
 */
export function stockPrepChangePlanPageUsable(page: unknown): page is StockPrepChangePlanPage {
  if (!page || typeof page !== 'object') return false
  const value = page as Record<string, unknown>
  const proposal = value.proposal as Record<string, unknown> | undefined
  const current = value.current as Record<string, unknown> | undefined
  if (!proposal || typeof proposal !== 'object' || !current || typeof current !== 'object') return false
  if (!Array.isArray(proposal.holdIds) || !proposal.holdIds.every(nonBlank)) return false
  if (!isRecordPage(proposal.recordPage) || !isObjectList(proposal.records)) return false
  if (!isObjectList(proposal.candidates)) return false
  const { confirmed, written } = current
  if (confirmed != null && !isPlanView(confirmed, 'confirmed')) return false
  if (written != null && !isPlanView(written, 'written')) return false
  return !confirmed || !written || confirmed.id !== written.id
}

// A hold receipt can cover many records. It is not proof that all the proposal
// pages have been opened. Keep only identifiers locally, never cell values.
export function proposalReadingKey(page: StockPrepChangePlanPage): string {
  const { proposal: plan } = page
  return JSON.stringify([
    plan.planFingerprint, plan.sourceContentDigest, plan.holdSetFingerprint, plan.holdIds,
    plan.recordCount, plan.recordPage.size, plan.recordPage.count, plan.blocked,
    plan.structureHoldOpen, plan.runbookHoldOpen, page.refresh?.pilot, page.refresh?.decisionVersion,
    plan.candidates.map(candidate => [candidate.holdId, candidate.candidateId, candidate.history]),
  ])
}

/** A short last page is valid. An empty slice past the proposal belongs only to the review. */
export function proposalPageIds(plan: StockPrepChangePlanProposal, cursor: number): string[] | null {
  const { index, count, size, next } = plan.recordPage
  if (!Number.isSafeInteger(size) || size < 1 || !Number.isSafeInteger(index) || index < 0
    || index !== cursor || index >= count || !Number.isSafeInteger(plan.recordCount) || plan.recordCount < 1
    || Math.ceil(plan.recordCount / size) !== count || next !== (index + 1 < count ? index + 1 : null)
    || plan.records.length !== Math.min(size, plan.recordCount - index * size)) return null
  const ids = plan.records.map(record => record.recordId)
  if (!ids.every(nonBlank) || new Set(ids).size !== ids.length) return null
  return ids
}

/**
 * The web payload of the pairing core's `isContentClassHold`: a content-class kind, OR a `relationship_reconfirm` whose
 * verdict is `content_changed` and whose own reason is `needs_step5` (`isReconfirmContentHold`; the hold page carries the
 * detail's verdict as `verification.verdict`). Used ONLY to decide whether to read the change plan and to point a hold
 * card at it — never to build a body (the confirm's set is the server's `proposal.holdIds`).
 */
export function stockPrepRefreshIsContentClassHold(hold: Pick<StockPrepRefreshHold, 'kind' | 'notConfirmableReason'> & { verification?: { verdict?: string | null } | null }): boolean {
  if ((STOCK_PREP_CONTENT_CLASS_HOLD_KINDS as readonly string[]).includes(hold.kind)) return true
  return hold.kind === 'relationship_reconfirm' && hold.verification?.verdict === 'content_changed' && hold.notConfirmableReason === 'needs_step5'
}

/** 「这份计划涉及的 N 项里,已打开看完 X 项」: every named hold complete on the receipt (the server's `verify` decides). */
export function changePlanReceiptProgress(receipt: StockPrepRefreshReceipt | null | undefined, holdIds: readonly string[]): { complete: boolean; done: number; missing: number } {
  const done = holdIds.filter((id) => receiptCompleteFor(receipt, id)).length
  return { complete: holdIds.length > 0 && done === holdIds.length, done, missing: holdIds.length - done }
}

/** A single-line private note (basis / review): the store refuses control characters (line breaks included). */
export function stockPrepPrivateNoteProblem(text: string, max: number): 'control_character' | 'too_long' | null {
  if (CONTROL_CHARACTER_PATTERN.test(text)) return 'control_character'
  if (text.trim().length > max) return 'too_long'
  return null
}

/** Why the review notes cannot be sent: required for `handled_with_notes`, one line, at most 2000 characters. */
export function stockPrepReviewNotesProblem(notes: string | null | undefined, conclusion: string | null | undefined): 'required' | 'control_character' | 'too_long' | null {
  const text = typeof notes === 'string' ? notes : ''
  const problem = stockPrepPrivateNoteProblem(text, STOCK_PREP_CHANGE_REVIEW_NOTES_MAX_LENGTH)
  if (problem) return problem
  if (conclusion === 'handled_with_notes' && text.trim().length === 0) return 'required'
  return null
}

export interface StockPrepChangePlanCandidateChoice {
  historyAcknowledged?: boolean
  note?: string | null
}

export type StockPrepChangePlanConfirmGap =
  | 'unusable'
  | 'blocked'
  | 'no_fingerprint'
  | 'holds_moved'
  | 'pages_unread'
  | 'not_pilot'
  | 'candidate'
  | 'history_ack'
  | 'basis_note'
  | 'ack'
  | 'typed'
  | null

/**
 * The FIRST precondition a change-plan confirm is missing on this page, or null when it can be sent. The server's own
 * rules mirrored (R-77 ③) plus the explicit acknowledgement: `blocked` null, a plan fingerprint, the holds page and the
 * proposal naming the same hold set, every named hold complete on the receipt, every combined candidate decided (pilot
 * only; the history acknowledgement when its history is unknown), the acknowledgement ticked, the typed number matching.
 */
export function changePlanConfirmGap(
  page: StockPrepChangePlanPage | null,
  receipt: StockPrepRefreshReceipt | null,
  options: {
    typedMatches: boolean
    acknowledged: boolean
    candidateChoices: Record<string, StockPrepChangePlanCandidateChoice | undefined>
    holdsPageFingerprint: string | null | undefined
    pilot: boolean
  },
): StockPrepChangePlanConfirmGap {
  if (!page || !stockPrepChangePlanPageUsable(page)) return 'unusable'
  const proposal = page.proposal
  if (proposal.blocked !== null || proposal.holdIds.length === 0) return 'blocked'
  if (!nonBlank(proposal.planFingerprint) || !nonBlank(proposal.holdSetFingerprint) || !nonBlank(proposal.sourceContentDigest)) return 'no_fingerprint'
  if (options.holdsPageFingerprint !== proposal.holdSetFingerprint) return 'holds_moved'
  if (!receipt || !nonBlank(receipt.id) || !changePlanReceiptProgress(receipt, proposal.holdIds).complete) return 'pages_unread'
  if (proposal.candidates.length > 0 && options.pilot !== true) return 'not_pilot'
  for (const candidate of proposal.candidates) {
    if (!nonBlank(candidate.candidateId)) return 'candidate'
    const choice = options.candidateChoices[candidate.holdId]
    if (candidate.history === 'history_unknown' && choice?.historyAcknowledged !== true) return 'history_ack'
    if (typeof choice?.note === 'string' && stockPrepPrivateNoteProblem(choice.note, STOCK_PREP_CHANGE_PLAN_BASIS_NOTE_MAX_LENGTH)) return 'basis_note'
  }
  if (options.acknowledged !== true) return 'ack'
  if (options.typedMatches !== true) return 'typed'
  return null
}

/**
 * The change-plan confirm body (decisions.cjs `normalizeChangePlanConfirmBody`): EXACTLY the server's keys, every echo
 * copied from `proposal` verbatim, `readReceipt` = the page's receipt, `candidates` only when the proposal has any
 * (`acknowledge.historyUnknown` only for a candidate whose history is unknown). Null whenever a precondition is missing.
 */
export function buildChangePlanConfirmBody(
  page: StockPrepChangePlanPage | null,
  receipt: StockPrepRefreshReceipt | null,
  options: {
    confirmProjectNo: string
    typedMatches: boolean
    acknowledged: boolean
    candidateChoices: Record<string, StockPrepChangePlanCandidateChoice | undefined>
    holdsPageFingerprint: string | null | undefined
    pilot: boolean
  },
): StockPrepChangePlanConfirmBody | null {
  if (changePlanConfirmGap(page, receipt, options) !== null || !page || !receipt) return null
  if (!nonBlank(options.confirmProjectNo)) return null
  const proposal = page.proposal
  const body: StockPrepChangePlanConfirmBody = {
    confirmProjectNo: options.confirmProjectNo,
    holdIds: [...proposal.holdIds],
    holdSetFingerprint: proposal.holdSetFingerprint as string,
    planFingerprint: proposal.planFingerprint as string,
    sourceContentDigest: proposal.sourceContentDigest as string,
    readReceipt: receipt.id,
  }
  if (proposal.candidates.length > 0) {
    body.candidates = proposal.candidates.map((candidate) => {
      const choice = options.candidateChoices[candidate.holdId]
      const note = typeof choice?.note === 'string' && choice.note.trim().length > 0 ? choice.note.trim() : null
      return {
        holdId: candidate.holdId,
        candidateId: candidate.candidateId as string,
        basis: note ? { kind: 'puller_confirmed_same_demand' as const, note } : { kind: 'puller_confirmed_same_demand' as const },
        ...(candidate.history === 'history_unknown' ? { acknowledge: { historyUnknown: true as const } } : {}),
      }
    })
  }
  return body
}

export type StockPrepChangeReviewBlock = 'hold_open' | 'change_plan_pending' | 'recovery' | 'executing' | null

/**
 * C12 (decisions.cjs `completeChangeReview`), mirrored: the review completes only when nothing else is open — no open
 * hold, no confirmed (unwritten) plan, no recovery, no live write. Read from the change-plan page's own `refresh`
 * summary (the same consult the server decides on) and the holds the parent loaded.
 */
export function stockPrepChangeReviewBlock(page: StockPrepChangePlanPage | null, options: { openHolds: number }): StockPrepChangeReviewBlock {
  const counts = page?.refresh?.counts ?? null
  const pending = counts && typeof counts.pendingConfirm === 'number' ? counts.pendingConfirm : 0
  if (options.openHolds > 0 || pending > 0) return 'hold_open'
  if (page?.current?.confirmed) return 'change_plan_pending'
  const status = page?.refresh?.status
  if (status === 'failed_pending_recovery') return 'recovery'
  if (status === 'executing') return 'executing'
  return null
}

export type StockPrepChangeReviewGap =
  | 'unusable'
  | 'no_written'
  | 'content_moved'
  | 'pages_unread'
  | 'blocked'
  | 'conclusion'
  | 'notes'
  | 'typed'
  | null

/** Use one check for both the message and the submit gate, including on recovery. */
export function reviewValuesMatch(plan: StockPrepChangePlanView): boolean {
  return plan.contentMatchesWrite === true && nonBlank(plan.currentContentDigest)
    && plan.currentContentDigest === plan.writtenContentDigest
}

/** The FIRST precondition the review is missing on this page (R-77 ④), or null when it can be sent. */
export function changeReviewGap(
  page: StockPrepChangePlanPage | null,
  receipt: StockPrepRefreshReceipt | null,
  options: { typedMatches: boolean; conclusion: string | null | undefined; notes: string | null | undefined; block: StockPrepChangeReviewBlock },
): StockPrepChangeReviewGap {
  if (!page || !stockPrepChangePlanPageUsable(page)) return 'unusable'
  const written = page.current.written
  if (!written) return 'no_written'
  if (!reviewValuesMatch(written)) return 'content_moved'
  if (!receipt || !nonBlank(receipt.id) || !receiptCompleteFor(receipt, written.id)) return 'pages_unread'
  if (options.block !== null) return 'blocked'
  if (!(STOCK_PREP_CHANGE_REVIEW_CONCLUSIONS as readonly string[]).includes(String(options.conclusion))) return 'conclusion'
  if (stockPrepReviewNotesProblem(options.notes, options.conclusion) !== null) return 'notes'
  if (options.typedMatches !== true) return 'typed'
  return null
}

/**
 * The review body (decisions.cjs `normalizeReviewBody`): `contentDigest` = the written plan's CURRENT digest, sent only
 * when the server says it matches the write (so it equals `writtenContentDigest`); `notes` only when non-blank after
 * trim. Null whenever a precondition is missing.
 */
export function buildChangeReviewBody(
  page: StockPrepChangePlanPage | null,
  receipt: StockPrepRefreshReceipt | null,
  options: { confirmProjectNo: string; typedMatches: boolean; conclusion: string | null | undefined; notes: string | null | undefined; block: StockPrepChangeReviewBlock },
): StockPrepChangeReviewBody | null {
  if (changeReviewGap(page, receipt, options) !== null || !page || !receipt) return null
  if (!nonBlank(options.confirmProjectNo)) return null
  const written = page.current.written as StockPrepChangePlanView
  const notes = typeof options.notes === 'string' && options.notes.trim().length > 0 ? options.notes.trim() : null
  return {
    confirmProjectNo: options.confirmProjectNo,
    changePlanId: written.id,
    contentDigest: written.currentContentDigest as string,
    conclusion: options.conclusion as StockPrepChangeReviewConclusion,
    readReceipt: receipt.id,
    ...(notes ? { notes } : {}),
  }
}

/** The codes after which the change-plan sections re-read (the holds page 1 and the plan): the picture moved on. */
export const STOCK_PREP_CHANGE_PLAN_REREAD_CODES: readonly string[] = Object.freeze([
  'STOCK_PREP_CHANGE_PLAN_STALE',
  'STOCK_PREP_CHANGE_REVIEW_STALE',
  'STOCK_PREP_CHANGE_PLAN_NOT_FOUND',
  'STOCK_PREP_PULL_STATE_MOVED',
])

const CHANGE_PLAN_RECEIPT_CODES = Object.freeze([
  'STOCK_PREP_CONTINUATION_CONFIRM_READ_RECEIPT_INCOMPLETE',
  'STOCK_PREP_CHANGE_REVIEW_READ_RECEIPT_INCOMPLETE',
])

export function stockPrepChangePlanNeedsReread(code: string | null | undefined, reason: string | null | undefined): boolean {
  if (typeof code !== 'string') return false
  if (STOCK_PREP_CHANGE_PLAN_REREAD_CODES.includes(code)) return true
  return CHANGE_PLAN_RECEIPT_CODES.includes(code) && (reason === 'fingerprint_moved' || reason === 'hold_not_in_receipt')
}

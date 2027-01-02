import { ref, shallowRef, computed, nextTick, watch, type Ref, type ComputedRef, type WatchStopHandle } from 'vue'
import { useLocale } from '../../composables/useLocale'
import { getAuthPrincipalKey, parseJwtPayload, readStoredToken } from '../../composables/authPrincipal'
import { authHeaders } from '../../utils/api'
import { GATEWAY_INTERFERENCE, isWriteRefused } from '../../utils/networkErrors'
import type {
  CellChange,
  MetaCapabilityOrigin,
  LinkedRecordSummary,
  MetaAttachment,
  MetaField,
  MetaFieldPermission,
  MetaPage,
  MetaRecord,
  MetaRowActions,
  MetaViewPermission,
  PatchResult,
  PersonSummary,
  PersonalViewConfigOverlay,
} from '../types'
import { MultitableApiClient, multitableClient } from '../api/client'
import { isFieldAlwaysReadOnly, isFieldHumanWriteLocked, isPropertyHiddenField } from '../utils/field-permissions'
import { isBulkFillEmpty } from '../utils/bulk-fill-plan'
import { fillHistoryLabel } from '../utils/meta-bulk-edit-labels'
import { cloneRangeValue, isRangeWritableFieldType, type RangeChange } from '../utils/grid-range-fill'
import { writePersonalConfigMerged } from '../utils/personal-config-write'
import { metaCoreLabel } from '../utils/meta-core-labels'
import { bulkFailureReason } from '../utils/meta-bulk-edit-labels'
import { workbenchLabel } from '../utils/workbench-labels'
import { DEFAULT_GRID_PAGE_SIZE, clampGridPageSize } from '../utils/grid-page-size'
import { resolveRollupFieldProperty, rollupResultType } from '../utils/field-config'
import { CELL_WRITE_SUPERSEDED } from '../utils/cell-write'

// --- Sort / Filter types ---

export interface SortRule {
  fieldId: string
  direction: 'asc' | 'desc'
}

export type FilterOperator =
  | 'is' | 'isNot'
  | 'contains' | 'doesNotContain'
  | 'isEmpty' | 'isNotEmpty'
  | 'greater' | 'greaterEqual' | 'less' | 'lessEqual'

/** `batchRows`: the server would not narrow this read to the batch (or did not say it had), so no row is shown. */
export type GridLoadError = { kind: 'denied' | 'failed'; batchRows?: true }
const BATCH_ROWS_UNAVAILABLE = 'BATCH_ROWS_UNAVAILABLE'

export type FilterConjunction = 'and' | 'or'

export interface FilterRule {
  fieldId: string
  operator: string
  value?: unknown
}

// 2a nested filter groups (mirrors the backend recursive AND/OR tree). A node is EITHER a leaf condition
// OR a (sub)group with its own conjunction. A flat filter is the degenerate case (root group of leaves).
export interface FilterGroup {
  conjunction: FilterConjunction
  conditions: FilterNode[]
}
export type FilterNode = FilterRule | FilterGroup
export function isFilterGroup(node: FilterNode): node is FilterGroup {
  return Array.isArray((node as FilterGroup).conditions)
}
// Authoring depth cap — mirror the backend MAX_FILTER_DEPTH so the UI never builds a filter the server 400s.
export const MAX_FILTER_DEPTH = 5

/**
 * 备料 「查看子件」 / 「查看所有使用位置」 (owner question 2026-11-07): a VIEWER filter — per-browser-tab state that
 * narrows the rows GET /view returns (its `viewerFilter` parameter, backend multitable/viewer-filter.ts) and is
 * NEVER written anywhere: it is not part of `filterRules` / `currentFilterInfo()`, never in the sort/filter
 * baseline, never sets `sortFilterDirty`, so no load can PATCH it into the shared view or PUT it into the
 * personal overlay. Equality (`is`) leaves only, ANDed with the view's own stored filter on the server.
 */
export interface ViewerFilterCondition {
  fieldId: string
  operator: 'is'
  value: string | boolean
}
export interface ViewerFilterState {
  /** What the banner says, e.g. 「正在查看：S-01 的子件」 — composed by the caller. */
  label: string
  conditions: ViewerFilterCondition[]
}

export interface CellEdit {
  recordId: string
  fieldId: string
  oldValue: unknown
  newValue: unknown
  /** The record's version after the edit, or after its last undo or redo: where its next step is sent from. */
  version: number
  oldLinkSummaries?: LinkedRecordSummary[]
  newLinkSummaries?: LinkedRecordSummary[]
  /** 人工补充行 B3: the edit went through PATCH /records/:recordId/manual-fields (undo / redo must too). */
  route?: 'manual'
}

// A previous-entry fill is one atomic /patch and occupies one undo step, even for one cell.
type GridEdit = CellEdit & { additionalCells?: CellEdit[] }
type FillBatch = { current: () => boolean } & (
  | { mode: 'fill' }
  | { mode: 'undo' | 'redo'; cells: CellEdit[]; onConflict: (error: unknown) => Promise<void> }
)

// Only cell checks made before sending the patch can establish a local conflict.
// A load in progress, changed session or malformed acknowledgement leaves the step retryable.
class FillReplayConflict extends Error {}

function isFillReplayConflict(error: unknown) {
  if (error instanceof FillReplayConflict) return true
  const { status, code } = (error ?? {}) as { status?: number; code?: string }
  if (status !== undefined && !isWriteRefused(error)) return false
  if (code === 'PASSWORD_CHANGE_REQUIRED') return false
  // /patch also uses 400 for a row edit denial or lock, and 409 for temporary writer fences.
  return status === 400 || status === 403 || status === 404 || status === 410 || status === 422 || status === 423
    || code === 'VERSION_CONFLICT' || code === 'FORBIDDEN' || code === 'NOT_FOUND'
    || code === 'RECORD_LOCKED' || code === 'STOCK_PREP_ROW_PROTECTED'
}

/**
 * 人工补充行 B3 (ADR adr-stock-prep-manual-rows-20261030 §3.4, N12): a cell that writes through
 * PATCH /records/:recordId/manual-fields — one of the six fillable columns of a manual row — as the workbench decides it
 * from /context's `stockPreparationManualRows` block. `required`: the column must not be cleared (名称 / 总用量 — the
 * route answers 422 to an empty value), so an edit whose undo would clear it never enters the undo stack.
 */
export interface ManualCellWrite {
  required: boolean
}

export interface GridConflictState {
  recordId: string
  fieldId: string
  attemptedValue: unknown
  message: string
  serverVersion?: number
  previousLinkSummaries?: LinkedRecordSummary[]
  nextLinkSummaries?: LinkedRecordSummary[]
}

interface ConflictReload {
  conflict: GridConflictState
  copyVersion?: () => number | undefined
  acceptOffPage: (isCurrent: () => boolean) => Promise<boolean>
}

/**
 * Record inspector v3 PR-B2 (docs/development/multitable-record-inspector-v3-design-20260905.md §1.3
 * "Field-anchored server errors", §4 item 11): a patchCell REJECTION, kept with the HTTP status / error
 * code / server `fieldErrors` map that `client.ts`'s parseJson already attaches to the thrown
 * MultitableApiError but that the composable used to flatten into the single `error.value` string.
 * `patchCell` RETURNS it (round 2: per call — `null` on success and on the local row-action refusal),
 * so a caller (the workbench's `onDrawerPatch`) routes on exactly ITS OWN call's outcome; two in-flight
 * patches can never read each other's failure, which a shared "last failure" ref read after `await`
 * allowed. `fieldErrors` is whatever the server sent, normalised by client.ts (`normalizeFieldErrors`)
 * — this composable never synthesises a map from `message` text (the /patch route on this head emits
 * none; see the PR body pre-check). `message` is the server's text verbatim (may be '' if the server
 * sent none — the caller decides what to show then).
 */
export interface GridPatchFailure {
  recordId: string
  fieldId: string
  attemptedValue: unknown
  status?: number
  code?: string
  message: string
  fieldErrors?: Record<string, string>
}

/** What `retryConflict` returns: `true` once the retried value is stored; `false` when there was no conflict to
 *  retry, or the retry was replaced unsent by a newer write of its cell (whose answer is the cell's); otherwise the
 *  retry's own failure (a `GridPatchFailure`, or just the message when no request was made). */
export type ConflictRetryResult = boolean | { message: string }

/** An undo or redo on its way to the server (see `replayStep`). */
interface HistoryStep {
  /** The entry it was pressed for. */
  edit: CellEdit
  /** The history it was pressed in. */
  historyId: number
  /** A step of its cell ahead of it was not applied: it is not sent. */
  cancelled?: boolean
}

/** A cell write waiting for, or holding, its record's turn (see `writeCell`). */
interface QueuedCellWrite {
  /** Records the rows the write was made on. */
  boundTo: GridWriteIdentity
  fieldId: string
  /** The value written, and the link summaries it set (link fields): the cell shows them until it is answered. */
  value: unknown
  nextLinkSummaries?: LinkedRecordSummary[]
  /** The record was on the page when the cell was written, so the cell showed every earlier write at once, and the
   *  value was made on all of them. */
  inPage: boolean
  /** What the cell held before this write, or before an older write of the same cell made on rows of the same
   *  account that failed or that this one replaced unsent: the write rolls back to it, and is undone to it. */
  oldValue: unknown
  oldLinkSummaries: LinkedRecordSummary[] | undefined
  /** The row this write's value was last put on: the one it was made on, or the one that replaced it while the write
   *  waited (see `showWaiting` in `writeCell`). Only there is it rolled back. */
  shownOn?: MetaRecord
  /** An undo or redo. A newer write of its cell never replaces it unsent: every step goes out, in the order pressed. */
  replay?: HistoryStep
  /** Starts the write's turn, or ends it unsent. */
  wake: (turn: 'send' | typeof CELL_WRITE_SUPERSEDED) => void
}

interface RecordWriteQueue {
  sheetId?: string
  /** The writes waiting their turn, in order (not the one in flight): at most one per cell. */
  waiting: QueuedCellWrite[]
  /** For each version an accepted write was sent with, the version it returned, and the write: the server holds its
   *  value from there on. */
  advanced: Map<number, { to: number; write: QueuedCellWrite }>
}

/** 人工补充行 B3: the value the manual-fields route treats as CLEARING a column (its isClearingManualRowValue rule). */
function isClearingCellValue(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '')
}

type RemoteRecordMergeOptions = {
  linkSummaries?: Record<string, LinkedRecordSummary[]>
  personSummaries?: Record<string, PersonSummary[]>
  attachmentSummaries?: Record<string, MetaAttachment[]>
}

type RemoteRecordPatchOptions = {
  version?: number
  patch: Record<string, unknown>
}

// --- Serialisation helpers ---

// The explicit "no sort" / "no filter" payloads persistSortFilter sends when the toolbar holds no rules.
// buildSortInfo / buildFilterInfoFromNodes return `undefined` for an empty list, and `undefined` is dropped
// by JSON.stringify — the PATCH then carries no such key and the server KEEPS the stored rules, so clearing
// the last sort/filter was never saved (客户反馈 2026-09-24 #5). An explicit empty value is stored as-is by
// PATCH /views/:id and, on the personal path, overrides the shared facet instead of falling back to it.
export function emptySortInfo(): { rules: [] } {
  return { rules: [] }
}
export function emptyFilterInfo(conjunction: FilterConjunction = 'and'): { conjunction: FilterConjunction; conditions: [] } {
  return { conjunction, conditions: [] }
}
// Same shape as the two above, for grouping (#6084): setGroupFields sent `groupInfo: undefined` for "no
// group", which JSON.stringify drops — the PATCH then carried no such key and the server KEPT the stored
// grouping, so clearing it was never saved. `{}` is what `normalizeJson` already treats as "no grouping"
// (server GET /views and syncFromView both read groupInfo.fieldId / .fieldIds off it, absent on `{}`).
export function emptyGroupInfo(): Record<string, unknown> {
  return {}
}

export function buildSortInfo(rules: SortRule[]): { rules: Array<{ fieldId: string; desc: boolean }> } | undefined {
  if (!rules.length) return undefined
  return { rules: rules.map((r) => ({ fieldId: r.fieldId, desc: r.direction === 'desc' })) }
}

function parseSortRules(sortInfo: unknown): SortRule[] {
  const rules = (sortInfo as { rules?: unknown } | null | undefined)?.rules
  return (Array.isArray(rules) ? rules : []).map((r: any) => ({
    fieldId: String(r?.fieldId ?? ''),
    direction: r?.desc ? 'desc' as const : 'asc' as const,
  })).filter((r) => r.fieldId)
}

function filterNodeFieldIds(node: FilterNode): string[] {
  return isFilterGroup(node) ? node.conditions.flatMap(filterNodeFieldIds) : [node.fieldId]
}

export function buildFilterInfo(
  rules: FilterRule[],
  conjunction: FilterConjunction = 'and',
): { conjunction: FilterConjunction; conditions: FilterRule[] } | undefined {
  if (!rules.length) return undefined
  return {
    conjunction,
    conditions: rules.map((r) => ({ fieldId: r.fieldId, operator: r.operator, value: r.value })),
  }
}

// Recursively serialize one filter node (faithful + ORDER-preserving — the round-trip relies on it).
function serializeFilterNode(node: FilterNode): Record<string, unknown> {
  if (isFilterGroup(node)) {
    return { conjunction: node.conjunction, conditions: node.conditions.map(serializeFilterNode) }
  }
  return { fieldId: node.fieldId, operator: node.operator, value: node.value }
}

// Serialize a (possibly nested) root child list into a filterInfo payload. The nesting-aware counterpart
// of buildFilterInfo; when `nodes` are all leaves the output is byte-identical to buildFilterInfo.
export function buildFilterInfoFromNodes(
  nodes: FilterNode[],
  conjunction: FilterConjunction = 'and',
): { conjunction: FilterConjunction; conditions: Record<string, unknown>[] } | undefined {
  if (!nodes.length) return undefined
  return { conjunction, conditions: nodes.map(serializeFilterNode) }
}

// Recursively parse one raw filter node from a stored filterInfo. Depth-bounded (mirrors the backend cap);
// drops malformed leaves, empty groups, ambiguous (group+leaf) nodes, and groups nested past the cap.
function parseFilterNode(raw: unknown, depth: number): FilterNode | null {
  if (!raw || typeof raw !== 'object') return null
  const obj = raw as Record<string, unknown>
  if (Array.isArray(obj.conditions)) {
    if (typeof obj.fieldId === 'string' || typeof obj.operator === 'string') return null // ambiguous shape
    if (depth >= MAX_FILTER_DEPTH) return null // too deep → drop (matches server cap)
    const children = (obj.conditions as unknown[])
      .map((c) => parseFilterNode(c, depth + 1))
      .filter((c): c is FilterNode => c !== null)
    if (!children.length) return null
    return { conjunction: obj.conjunction === 'or' ? 'or' : 'and', conditions: children }
  }
  const fieldId = String(obj.fieldId ?? '')
  if (!fieldId) return null
  return { fieldId, operator: String(obj.operator ?? 'is'), value: obj.value }
}

// Parse a stored filterInfo into the root conjunction + ordered child nodes (leaves and/or groups).
// Returns null when there is no usable filter. Symmetric with buildFilterInfoFromNodes (round-trips).
export function parseFilterTree(filterInfo: unknown): { conjunction: FilterConjunction; nodes: FilterNode[] } | null {
  if (!filterInfo || typeof filterInfo !== 'object') return null
  const obj = filterInfo as Record<string, unknown>
  if (!Array.isArray(obj.conditions)) return null
  const nodes = (obj.conditions as unknown[])
    .map((c) => parseFilterNode(c, 1))
    .filter((c): c is FilterNode => c !== null)
  if (!nodes.length) return null
  return { conjunction: obj.conjunction === 'or' ? 'or' : 'and', nodes }
}

// --- Operator map by field type ---

// Numeric field types (number/currency/percent/rating) share one operator set so
// the menu can't drift. Mirrors the backend isNumericQueryFieldType predicate
// (univer-meta.ts). See docs/development/multitable-typed-query-polish-design-20260603.md.
const NUMERIC_FILTER_OPERATORS: Array<{ value: string; label: string }> = [
  { value: 'is', label: '=' },
  { value: 'isNot', label: '≠' },
  { value: 'greater', label: '>' },
  { value: 'greaterEqual', label: '≥' },
  { value: 'less', label: '<' },
  { value: 'lessEqual', label: '≤' },
  { value: 'between', label: 'between' },
  { value: 'isEmpty', label: 'is empty' },
  { value: 'isNotEmpty', label: 'is not empty' },
]

export const FILTER_OPERATORS_BY_TYPE: Record<string, Array<{ value: string; label: string }>> = {
  string: [
    { value: 'is', label: 'is' },
    { value: 'isNot', label: 'is not' },
    { value: 'contains', label: 'contains' },
    { value: 'doesNotContain', label: 'does not contain' },
    { value: 'isEmpty', label: 'is empty' },
    { value: 'isNotEmpty', label: 'is not empty' },
  ],
  longText: [
    { value: 'is', label: 'is' },
    { value: 'isNot', label: 'is not' },
    { value: 'contains', label: 'contains' },
    { value: 'doesNotContain', label: 'does not contain' },
    { value: 'isEmpty', label: 'is empty' },
    { value: 'isNotEmpty', label: 'is not empty' },
  ],
  barcode: [
    { value: 'is', label: 'is' },
    { value: 'isNot', label: 'is not' },
    { value: 'contains', label: 'contains' },
    { value: 'doesNotContain', label: 'does not contain' },
    { value: 'isEmpty', label: 'is empty' },
    { value: 'isNotEmpty', label: 'is not empty' },
  ],
  qrcode: [
    { value: 'is', label: 'is' },
    { value: 'isNot', label: 'is not' },
    { value: 'contains', label: 'contains' },
    { value: 'doesNotContain', label: 'does not contain' },
    { value: 'isEmpty', label: 'is empty' },
    { value: 'isNotEmpty', label: 'is not empty' },
  ],
  location: [
    { value: 'is', label: 'is' },
    { value: 'isNot', label: 'is not' },
    { value: 'contains', label: 'contains' },
    { value: 'doesNotContain', label: 'does not contain' },
    { value: 'isEmpty', label: 'is empty' },
    { value: 'isNotEmpty', label: 'is not empty' },
  ],
  number: NUMERIC_FILTER_OPERATORS,
  currency: NUMERIC_FILTER_OPERATORS,
  percent: NUMERIC_FILTER_OPERATORS,
  rating: NUMERIC_FILTER_OPERATORS,
  boolean: [
    { value: 'is', label: 'is' },
    { value: 'isNot', label: 'is not' },
  ],
  select: [
    { value: 'is', label: 'is' },
    { value: 'isNot', label: 'is not' },
    { value: 'isAnyOf', label: 'is any of' },
    { value: 'isNoneOf', label: 'is none of' },
    { value: 'isEmpty', label: 'is empty' },
    { value: 'isNotEmpty', label: 'is not empty' },
  ],
  multiSelect: [
    { value: 'contains', label: 'contains' },
    { value: 'doesNotContain', label: 'does not contain' },
    { value: 'isEmpty', label: 'is empty' },
    { value: 'isNotEmpty', label: 'is not empty' },
  ],
  date: [
    { value: 'is', label: 'is' },
    { value: 'isNot', label: 'is not' },
    { value: 'greater', label: 'after' },
    { value: 'less', label: 'before' },
    { value: 'between', label: 'between' },
    // 2a relative-date operators (date fields only — mirrors backend evaluateRelativeDateOp,
    // gated on effectiveType === 'date'). Valueless ops + two N-window ops (last/next N days).
    { value: 'isToday', label: 'is today' },
    { value: 'isYesterday', label: 'is yesterday' },
    { value: 'isTomorrow', label: 'is tomorrow' },
    { value: 'isThisWeek', label: 'is this week' },
    { value: 'isThisMonth', label: 'is this month' },
    { value: 'isOverdue', label: 'is overdue' },
    { value: 'isLastNDays', label: 'in the last N days' },
    { value: 'isNextNDays', label: 'in the next N days' },
    { value: 'isEmpty', label: 'is empty' },
    { value: 'isNotEmpty', label: 'is not empty' },
  ],
  dateTime: [
    { value: 'is', label: 'is' },
    { value: 'isNot', label: 'is not' },
    { value: 'greater', label: 'after' },
    { value: 'less', label: 'before' },
    { value: 'isEmpty', label: 'is empty' },
    { value: 'isNotEmpty', label: 'is not empty' },
  ],
  // 2a filter-by-link (first cut): `is`/`contains` compare against the linked records' permission-filtered
  // DISPLAY strings (backend evaluateLinkFilterCondition); `isEmpty`/`isNotEmpty` test raw link presence.
  // Free-text value (no linked-record picker yet — deferred per design-lock D4). The row renders the
  // default free-text input for is/contains since link is not select-like (MetaFilterConditionRow).
  link: [
    { value: 'is', label: 'is' },
    { value: 'contains', label: 'contains' },
    { value: 'isEmpty', label: 'is empty' },
    { value: 'isNotEmpty', label: 'is not empty' },
  ],
  formula: [
    { value: 'is', label: 'is' },
    { value: 'isNot', label: 'is not' },
    { value: 'isEmpty', label: 'is empty' },
    { value: 'isNotEmpty', label: 'is not empty' },
  ],
  lookup: [
    { value: 'isEmpty', label: 'is empty' },
    { value: 'isNotEmpty', label: 'is not empty' },
  ],
  // Default rollup entry = numeric ops (a count/sum/avg/... rollup). For concatenate/and/or/xor rollups,
  // effectiveFilterTypeKey resolves to string/boolean so the right ops are offered (slice 2b).
  rollup: [
    { value: 'is', label: '=' },
    { value: 'greater', label: '>' },
    { value: 'less', label: '<' },
    { value: 'isEmpty', label: 'is empty' },
    { value: 'isNotEmpty', label: 'is not empty' },
  ],
}

// Slice 2b — the map key to use for a field's filter operators. A rollup's operators depend on its
// aggregation's result kind (concatenate → string, and/or/xor → boolean, else number), mirroring the
// backend resolveEffectiveFieldType. Non-rollup fields key by their own type.
export function effectiveFilterTypeKey(field: { type: string; property?: unknown } | null | undefined): string {
  if (!field) return 'string'
  if (field.type === 'rollup') return rollupResultType(resolveRollupFieldProperty(field.property).aggregation)
  return field.type
}

// --- Main composable ---

const DEFAULT_PAGE_SIZE: number = DEFAULT_GRID_PAGE_SIZE
const SEARCH_DEBOUNCE_MS = 150

type GridWriteIdentity = { principal: string | null; tenant: string | undefined; orgClaim: string } | null

export function readGridWriteIdentity(): GridWriteIdentity {
  try {
    const token = readStoredToken()
    const claim = token ? parseJwtPayload(token)?.tenantId : undefined
    return {
      principal: getAuthPrincipalKey(),
      tenant: authHeaders()['x-tenant-id'],
      orgClaim: typeof claim === 'string' ? claim.trim() : '',
    }
  } catch {
    return null
  }
}

export function sameGridWriteIdentity(left: GridWriteIdentity, right: GridWriteIdentity): boolean {
  return left !== null && right !== null && left.principal === right.principal
    && left.tenant === right.tenant && left.orgClaim === right.orgClaim
}

function sameBinding(left: GridWriteIdentity, right: GridWriteIdentity): boolean {
  return left === right || sameGridWriteIdentity(left, right)
}

// #6075 round 3 (S1): the longest a load waits for sort/filter writes to its view that it did not send itself — an
// earlier 应用's still in flight, or one queued ahead of this load's own. apiFetch has no timeout and the proxy's is
// 300 s, so an unbounded wait let ONE stalled PATCH freeze every later load of that view. Past the bound the load
// reads anyway and the late write still lands (or fails) behind it; persistSortFilter's compare-and-set keeps a late
// settle from touching the state that read installed.
export const SORT_FILTER_WRITE_WAIT_MS = 4000

// Resolves when `pending` settles or after `ms`, whichever is first; never rejects.
function settleWithin(pending: Promise<unknown>, ms: number): Promise<void> {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms)
    const done = () => { clearTimeout(timer); resolve() }
    pending.then(done, done)
  })
}

// A1 infinite-scroll accumulation safety ceiling. Each loadMore() fetches only one page (pageSize rows)
// via offset pagination, so we never approach the server view-load `limit` clamp (max 5000) per fetch —
// this cap bounds total in-memory ROWS only (the DOM is already bounded by the grid windowing). Aligned
// with the server's 5000 view ceiling so the two limits don't silently diverge. On hit we STOP appending
// and log once (NO silent truncation): the user has scrolled past 5000 accumulated rows; narrow via
// filter/search to see further. Generous headroom for any realistic single-view scroll session.
const MAX_ACCUMULATED_ROWS = 5000

function normalizeRecordContextId(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function decodeRoutePart(value: string | undefined): string | undefined {
  if (!value) return undefined
  try {
    const decoded = decodeURIComponent(value)
    return normalizeRecordContextId(decoded)
  } catch {
    return normalizeRecordContextId(value)
  }
}

type RecordCreateLocationSnapshot = {
  pathname?: string
  search?: string
  hash?: string
  href?: string
}

type RecordCreateRouteContext = {
  sheetId?: string
  viewId?: string
  isPublicFormRoute?: boolean
}

function readCurrentLocationSnapshot(): RecordCreateLocationSnapshot {
  try {
    const location = globalThis.location
    return {
      pathname: location?.pathname ?? '',
      search: location?.search ?? '',
      hash: location?.hash ?? '',
      href: location?.href ?? '',
    }
  } catch {
    return {}
  }
}

function parseCreateRecordRouteContext(value: string | undefined): RecordCreateRouteContext {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return {}

  const candidates = [raw]
  try {
    const url = new URL(raw, 'http://metasheet.local')
    candidates.push(url.pathname)
    if (url.hash) candidates.push(url.hash.slice(1))
  } catch {
    const hashIndex = raw.indexOf('#')
    if (hashIndex >= 0) candidates.push(raw.slice(hashIndex + 1))
  }

  for (const candidate of candidates) {
    const normalized = candidate.replace(/^#/, '').split(/[?#]/)[0]
    const segments = normalized.split('/').filter(Boolean)
    const multitableIndex = segments.lastIndexOf('multitable')
    if (multitableIndex < 0) continue
    if (segments[multitableIndex + 1] === 'public-form') {
      return { isPublicFormRoute: true }
    }
    return {
      sheetId: decodeRoutePart(segments[multitableIndex + 1]),
      viewId: decodeRoutePart(segments[multitableIndex + 2]),
    }
  }

  return {}
}

function parseCreateRecordQueryContext(value: string | undefined): { sheetId?: string; viewId?: string } {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (!raw) return {}
  try {
    const url = raw.includes('?')
      ? new URL(raw, 'http://metasheet.local')
      : null
    const search = url?.search ?? (raw.startsWith('?') ? raw : `?${raw}`)
    const params = new URLSearchParams(search)
    return {
      sheetId: decodeRoutePart(params.get('sheetId') ?? undefined),
      viewId: decodeRoutePart(params.get('viewId') ?? undefined),
    }
  } catch {
    return {}
  }
}

export function resolveCreateRecordContext(args: {
  sheetId?: string | null
  viewId?: string | null
  href?: string
  hash?: string
  pathname?: string
  search?: string
}): { sheetId?: string; viewId?: string } {
  const sheetId = normalizeRecordContextId(args.sheetId)
  const viewId = normalizeRecordContextId(args.viewId)
  if (sheetId && viewId) return { sheetId, viewId }

  const location = readCurrentLocationSnapshot()
  const routeCandidates = [
    args.href,
    args.pathname,
    args.hash,
    location.href,
    location.pathname,
    location.hash,
  ]
  let routeSheetId: string | undefined
  let routeViewId: string | undefined
  for (const candidate of routeCandidates) {
    const routeContext = parseCreateRecordRouteContext(candidate)
    if (routeContext.isPublicFormRoute) return { sheetId, viewId }
    routeSheetId = routeSheetId ?? routeContext.sheetId
    routeViewId = routeViewId ?? routeContext.viewId
    if (routeSheetId && routeViewId) break
  }

  const queryCandidates = [
    args.search,
    args.href,
    args.hash,
    location.search,
    location.href,
    location.hash,
  ]
  let querySheetId: string | undefined
  let queryViewId: string | undefined
  for (const candidate of queryCandidates) {
    const queryContext = parseCreateRecordQueryContext(candidate)
    querySheetId = querySheetId ?? queryContext.sheetId
    queryViewId = queryViewId ?? queryContext.viewId
    if (querySheetId && queryViewId) break
  }

  return {
    sheetId: sheetId ?? routeSheetId ?? querySheetId,
    viewId: viewId ?? routeViewId ?? queryViewId,
  }
}

export function useMultitableGrid(opts: {
  sheetId: Ref<string>
  viewId: Ref<string>
  /** Show only this approval batch or automation delivery. Transient, never persisted. */
  batchRows?: Readonly<Ref<string | undefined>>
  sessionEpoch?: Ref<number>
  client?: MultitableApiClient
  // Initial rows per server page. Taken as given (specs drive small/large pages through it); a viewer's own choice
  // goes through setPageSize / resolvePageSize, which only ever apply GRID_PAGE_SIZE_OPTIONS.
  pageSize?: number
  // Rows-per-page the viewer stored for a sheet (客户反馈 2026-10-21), read when a load starts on a sheet other than
  // the one the current size was resolved for. null/undefined => the default. Snapped into GRID_PAGE_SIZE_OPTIONS.
  resolvePageSize?: (sheetId: string) => number | null | undefined
  // Slice 3 (design-lock multitable-personal-views-slice3-fe-toggle-design-lock-20260706.md §3 P2 / G-FE-2):
  // a single toggle-driven write-routing switch. When it returns true for the CURRENT viewId, the in-place
  // config edits below (filter/sort/group/hidden) route to `putPersonalViewConfig` instead of the shared
  // `updateView`. Absent/undefined (or false) ⇒ unchanged shared-write path — flag-off sessions never see
  // this option set at all (usePersonalViewToggle.isPersonalMode is itself flag-gated), so a disabled
  // session never emits a personal-config request from here (G-FE-4).
  isPersonalMode?: (viewId: string) => boolean
  // Owner decision 2026-12-24: true while the server would refuse a write to this view's SHARED settings (the member's
  // grant on the view is read only). Such an edit is not sent; it fails here like the 403 it would get, so every
  // caller's existing failure path runs (sort/filter: onSortFilterWriteFailed and the stored rules shown again).
  // A personal-config write is never held back. Absent ⇒ unchanged.
  isSharedViewConfigLocked?: (viewId: string) => boolean
  // #6075 round 3 (S2): called once for EVERY sort/filter write the server rejected — 403 for a viewer without
  // canManageViews, 400 for a hidden-filter mismatch, a network failure — whichever path sent it (应用, header click,
  // 清除筛选, or any reload that flushes staged edits). The load that sent it goes on to read the view and re-syncs the
  // stored rules over the edit, so without this the edit just vanished. Values-free: the view id only, never the
  // rules or the server's message. A callback rather than `error`: the write can settle during any other grid call,
  // and `error` set then would read as THAT call's failure (e.g. a picker's patchCell), while every loadViewData
  // caller would have to check it. The workbench shows it as a toast.
  // `facet` (owner decision 2026-12-24 follow-up): set when the write that failed was the hidden columns or the
  // grouping (see canSaveViewState); absent for sort/filter, as before.
  onSortFilterWriteFailed?: (viewId: string, facet?: 'hiddenFields' | 'group') => void
  // true ⇒ this member's hide-column / grouping edits are saved to the view, so one the server refused or that failed
  // (anything but a changed session) is reported through onSortFilterWriteFailed and undone — the last stored list is
  // shown again, while the view the write was for is still the one shown. Not when a newer edit replaced it.
  // false / absent ⇒ unchanged: the edit stays as a temporary local one, silently (a viewer without view management).
  canSaveViewState?: () => boolean
  // 人工补充行 B3 (ADR adr-stock-prep-manual-rows-20261030 §3.4, N12): which cells write through
  // PATCH /records/:recordId/manual-fields instead of /patch (the six fillable columns of a manual row; the workbench
  // decides from /context's block, never from the row mark alone). patchCell, undo, redo and the conflict retry all
  // ask it; undo / redo of a cell that can no longer take that route drop the entry instead of replaying it to /patch
  // (which would answer 403). Absent ⇒ every cell writes through /patch, exactly as before. Range fill / paste
  // (patchRange) never consult it: those keep treating the cells as read-only.
  resolveManualCellWrite?: (recordId: string, fieldId: string) => ManualCellWrite | null
  // A write that starts outside patchCell and that the history does not hold yet (an attachment upload or delete;
  // in the drawer, and on a grid upload, the field is patched once it is done). While this returns true, undo and
  // redo do nothing, as during a cell patch (a step would replay an earlier, unrelated edit to the server), also
  // for an edit made since it began.
  holdsHistory?: () => boolean
  // A temporarily unavailable workbench returns null. Only a denial retires the step.
  canReplayFill?: (fieldId: string) => boolean | null
  // Told every undo or redo that was not applied, with the text to show: undo and redo return nothing, and a step
  // nobody hears about looks like a key that does not work. The workbench shows it as a toast.
  onHistoryReplayFailed?: (message: string) => void
  // Told what an undo or redo stored, before the record's next write goes out. The grid shows it on the record's row;
  // a copy the caller holds (the drawer's, of a record that is not on the page) is the caller's to bring up to date.
  onHistoryReplayStored?: (recordId: string, fieldId: string, value: unknown, version: number) => void
  onRowsOwnerChanged?: () => void
}) {
  const client = opts.client ?? multitableClient
  const initialPageSize = opts.pageSize ?? DEFAULT_PAGE_SIZE
  const pageSize = ref<number>(initialPageSize)
  // The sheet the current pageSize was resolved for (resolvePageSize); a load on another sheet re-resolves it.
  let pageSizeResolvedFor: string | null = null
  const { isZh } = useLocale()
  const fallback = (key: Parameters<typeof metaCoreLabel>[0]) => metaCoreLabel(key, isZh.value)

  // Core state
  const fields = ref<MetaField[]>([])
  const rows = ref<MetaRecord[]>([])
  let rowsIdentity = readGridWriteIdentity()
  const linkSummaries = ref<Record<string, Record<string, LinkedRecordSummary[]>>>({})
  // Native person (人员) display source (userId → {id,display}). Read-only here: refreshed on
  // each loadViewData (a person write echoes the userId[] value; display re-hydrates on refetch).
  const personSummaries = ref<Record<string, Record<string, PersonSummary[]>>>({})
  const attachmentSummaries = ref<Record<string, Record<string, MetaAttachment[]>>>({})
  const fieldPermissions = ref<Record<string, MetaFieldPermission>>({})
  // /view folds the saved hidden columns into visible=false. A local toggle
  // cannot turn that old answer into a grant or a confirmed denial.
  let hiddenWhenLoaded = new Set<string>()
  const viewPermission = ref<MetaViewPermission | null>(null)
  // The view `viewPermission` was read for: after a view switch it is still the previous view's until the load lands.
  const viewPermissionViewId = ref<string | null>(null)
  const capabilityOrigin = ref<MetaCapabilityOrigin | null>(null)
  const rowActions = ref<MetaRowActions | null>(null)
  const rowActionOverrides = ref<Record<string, MetaRowActions>>({})
  const loading = ref(false)
  const loadError = ref<GridLoadError | null>(null)
  // A1 infinite-scroll: a SEPARATE in-flight flag for append fetches (loadMore). It must NOT reuse
  // `loading` — `loading` drives the full-screen grid spinner and is set by every full reload, while an
  // append is a quiet background fetch that should not blank the grid. Used to dedup rapid scroll events.
  const loadingMore = ref(false)
  // A1: latched true once accumulation hits MAX_ACCUMULATED_ROWS — surfaced (logged) so truncation is
  // never silent. Cleared on every reset (a reset starts a fresh accumulation from page 1).
  const accumulationCapped = ref(false)
  const error = ref<string | null>(null)
  let rowsGeneration = 0
  function bindRows(identity: GridWriteIdentity, discarded = false) {
    if (discarded || !sameGridWriteIdentity(rowsIdentity, identity)) {
      rowsGeneration++
      clearEditHistory()
      dismissConflict()
      lastBatchId.value = null
      opts.onRowsOwnerChanged?.()
    }
    rowsIdentity = identity
  }
  function isRowsIdentity(identity: GridWriteIdentity) {
    return sameGridWriteIdentity(identity, rowsIdentity)
  }
  function isWriteIdentityCurrent(identity: GridWriteIdentity) {
    return isRowsIdentity(identity) && sameGridWriteIdentity(identity, readGridWriteIdentity())
  }
  function captureWriteGuard(identity = readGridWriteIdentity()) {
    const matchesRows = sameGridWriteIdentity(identity, rowsIdentity)
    return () => {
      // Keep this check synchronous with the client call that reads the session headers.
      if (!matchesRows || !sameGridWriteIdentity(identity, readGridWriteIdentity())
        || !sameGridWriteIdentity(identity, rowsIdentity)) {
        error.value = fallback('grid.errorSessionChanged')
        throw Object.assign(new Error(error.value), { code: 'SESSION_CHANGED' })
      }
    }
  }
  const conflict = ref<GridConflictState | null>(null)
  // W3-5: the batchId of the most recent successful commit (patchCell / bulkPatch), so a caller can
  // surface a "view in history" deep-link without re-deriving it. Cleared on a failed commit (never
  // stale-points at a PRIOR successful batch after a later failure); null before any commit this session.
  const lastBatchId = ref<string | null>(null)
  // Monotonic request id shared by loadViewData (reset/replace) AND loadMore (append). A reset bumps it,
  // so any in-flight append re-checking it AFTER its await bails instead of appending stale, cross-filter
  // rows onto the freshly-reset set. This is the single guard that keeps the masked/filtered/sorted
  // per-fetch contract intact under interleaving (scroll-append racing a filter/sort/search/view change).
  let latestLoadRequestId = 0
  // Append-only token (PR #6479 review): a grouping change must drop an in-flight scroll-append WITHOUT touching
  // latestLoadRequestId — bumping the shared id would also orphan a reset in flight (its rows never land and
  // `loading` is never cleared). loadMore checks both; setGroupFields bumps only this one.
  let appendGeneration = 0
  let rangePending = false
  let activeGridWrites = 0
  // Cell patches whose answer has not come back. A patch joins the undo history only once it succeeds
  // (after its await), so an undo or redo while one is in flight would step over it and replay an earlier,
  // unrelated edit to the server instead: undo and redo do nothing until it settles.
  // Exposed read-only as `pendingCellWriteCount`: a write is counted from its call until it is answered, or replaced
  // unsent by a newer write of its cell, so a caller can tell that leaving the page now may lose one.
  const pendingCellPatches = ref(0)
  const pendingCellWriteCount = computed(() => pendingCellPatches.value)
  // Cell writes go out one at a time per record (`patchCell`), while it has one in flight.
  const recordWriteQueues = new Map<string, RecordWriteQueue>()
  let rangeContextId = 0
  let loadedRangeContextId = -1
  const manualRowsOnly = ref(false)
  const manualFilterResetCount = ref(0)
  const batchRows = computed(() => opts.batchRows?.value)
  // The batch size of the last read. null while unknown.
  const batchRowsTotal = ref<number | null>(null)
  const batchRowsPartial = ref(false)

  // Pagination
  const page = ref<MetaPage>({ offset: 0, limit: initialPageSize, total: 0, hasMore: false })
  const currentPage = computed(() => Math.floor(page.value.offset / pageSize.value) + 1)
  const totalPages = computed(() => Math.max(1, Math.ceil(page.value.total / pageSize.value)))
  // Invalidate immediately, including an away/back roundtrip hidden by Vue's batched watcher.
  watch([opts.sheetId, opts.viewId], () => {
    rangeContextId++
    loadError.value = null
    if (manualRowsOnly.value) {
      resetManualRowsScope(false)
      manualFilterResetCount.value++
    }
  }, { flush: 'sync' })
  // Rows of the batch and of the whole table must not stand in for each other while the next read is on its way.
  watch(batchRows, () => {
    loadError.value = null
    batchRowsTotal.value = null
    batchRowsPartial.value = false
    clearRowScope()
  }, { flush: 'sync' })

  // Field visibility
  const hiddenFieldIds = ref<string[]>([])
  // Slice 3b — per-view (incl. per-user personal overlay) column order. The server already resolves the
  // effective order onto `view.fieldOrder` (applyPersonalViewOverlay); this is the FE CONSUMER that renders
  // columns in that order. Empty ⇒ natural field order (server `field.order`), unchanged from before.
  const fieldOrder = ref<string[]>([])
  const visibleFields = computed(() => {
    const base = fields.value.filter((f) =>
      !hiddenFieldIds.value.includes(f.id)
      && !isPropertyHiddenField(f)
      && fieldPermissions.value[f.id]?.visible !== false,
    )
    if (fieldOrder.value.length === 0) return base
    // Apply fieldOrder as a presentation reorder, FAIL-SOFT (G-FE-5): an id in fieldOrder that no longer
    // maps to a currently-visible field (deleted, hidden, permission-denied, or an unknown/stale id — the
    // backend only whitelists string[], it does not validate sheet membership) is simply skipped — no
    // crash, no blank column. Visible fields NOT named in fieldOrder keep their natural order, appended
    // after the ordered ones, so a partial/stale order never drops a real column.
    const byId = new Map(base.map((f) => [f.id, f]))
    const seen = new Set<string>()
    const ordered: typeof base = []
    for (const id of fieldOrder.value) {
      const f = byId.get(id)
      if (f && !seen.has(id)) { ordered.push(f); seen.add(id) }
    }
    for (const f of base) {
      if (!seen.has(f.id)) ordered.push(f)
    }
    return ordered
  })
  const readOnlyFieldIds = computed(() =>
    fields.value
      .filter((field) => fieldPermissions.value[field.id]?.readOnly === true)
      .map((field) => field.id),
  )

  // Sort
  const sortRules = ref<SortRule[]>([])

  // Filter
  const filterRules = ref<FilterRule[]>([])
  const filterConjunction = ref<FilterConjunction>('and')
  // 2a nested groups: when a loaded view carries nested subgroups, the flat `filterRules` (top-level leaves)
  // cannot represent them, so the FULL ordered tree is preserved here and serialized faithfully on save —
  // a view authored via API/import round-trips without silent flattening. null = pure-flat mode. Any flat
  // edit (add/update/remove/clear) clears this: editing via the flat toolbar commits to the flat shape.
  // The recursive authoring UI (PR-2b) will make this the editable source of truth.
  const nestedFilterNodes = ref<FilterNode[] | null>(null)
  // 2b: editable root subgroups (the nested condition groups authored in the toolbar, recursively). The
  // flat `filterRules` are the root's leaf conditions; `filterGroups` are the root's group children. On save
  // the two are concatenated (leaves then groups) — `nestedFilterNodes` still serves the untouched-view
  // faithful passthrough, and ANY edit clears it so the editable filterRules+filterGroups become the truth.
  const filterGroups = ref<FilterGroup[]>([])
  const sortFilterDirty = ref(false)
  const filterInvalid = ref(false)
  function setFilterInvalid(invalid: boolean) {
    filterInvalid.value = invalid
  }
  // Viewer filter (see ViewerFilterState): transient, never persisted. `viewerFilterParam` is the exact query value
  // every records read of this grid sends (loadViewData, loadMore) and the workbench's footer aggregate reuses.
  const viewerFilter = ref<ViewerFilterState | null>(null)
  // The page offset the grid was on when the viewer filter was set, so clearing it returns to the same page.
  let offsetBeforeViewerFilter = 0
  const viewerFilterParam = computed<string | undefined>(() => (
    viewerFilter.value && viewerFilter.value.conditions.length > 0
      ? JSON.stringify({ conditions: viewerFilter.value.conditions.map((c) => ({ fieldId: c.fieldId, operator: c.operator, value: c.value })) })
      : undefined
  ))
  // WHICH view the sort/filter state above belongs to, plus what this client believes that view stores, exactly
  // as this client serialises it (客户反馈 2026-09-24 #5). Set from the loaded view by syncFromView, and moved to
  // the SENT state by persistSortFilter BEFORE its write's await (#6075 round 2), so a 应用 pressed while a write
  // is in flight diffs against the pending, not-yet-acknowledged state. null ⇒ NOT KNOWN: the view has just
  // switched and its load is still in flight or has FAILED (an empty toolbar means "not loaded yet", not "no
  // rules"), or a 视图管理 save / config revert has just rewritten the view's rules behind the toolbar
  // (discardUnappliedSortFilterEdits). persistSortFilter writes only when this names the target view — otherwise
  // it would wipe the target's stored sort/filter with the unknown/empty state, or, on the create-view path
  // (selectView + an explicit loadViewData that runs BEFORE the view-switch watcher), write the PREVIOUS view's
  // staged rules into the new view — and it writes only the facet(s) that differ from this baseline. Every
  // assignment installs a NEW object, so object identity doubles as the generation for compare-and-set.
  // `identity` / `personal`: whose session read it, and whether it was the user's own (personal) config. Edits staged on
  // it stay with that account, and never move from a personal config to the shared view. A key of '' is not known (see
  // `overtook` in syncFromView): that facet counts as changed.
  type SortFilterBaseline = { viewId: string; sortKey: string; filterKey: string; identity: GridWriteIdentity; personal: boolean; filterChanged?: boolean }
  let sortFilterBaseline: SortFilterBaseline | null = null
  // An 应用 the server did not take: the next read of the view that lands puts the stored rules back over that edit.
  let refusedSortFilter: SortFilterBaseline | null = null
  // Sort/filter writes not settled yet, with the facets each one carries.
  const unsettledWrites = new Set<{ viewId: string; sort: boolean; filter: boolean }>()
  // The rules the rows shown were read with, as opposed to the toolbar's, which may be staged. The sort follows an 应用
  // at once, like the header arrows; the filter changes only when a read lands.
  const appliedSortRules = shallowRef<SortRule[]>([])
  const appliedFilter = shallowRef<{ key: string; fieldIds: string[] } | null>(null)
  const isPersonalConfig = (viewId: string) => opts.isPersonalMode?.(viewId) === true
  // Leaving personal mode (a reset, or a context refresh that finds no saved override) drops what was staged in it: it
  // was meant for this user only, and from here on 应用 writes to the shared view.
  watch(() => [opts.viewId.value, isPersonalConfig(opts.viewId.value)] as const, ([viewId, personal], [previousId, wasPersonal]) => {
    if (viewId !== previousId || personal || !wasPersonal) return
    if (sortFilterDirty.value || filterInvalid.value) {
      filterInvalid.value = false
      sortFilterDirty.value = false
      if (loadedSortFilter) showSortFilter(loadedSortFilter)
    }
    // Read under personal mode: nothing can be saved from it to the shared view, so read that one now.
    if (sortFilterBaseline?.personal) void loadViewData(page.value.offset)
  }, { flush: 'sync' })
  // The stored sort/filter last read, to go back to.
  let loadedSortFilter: { sortInfo?: unknown; filterInfo?: unknown } | null = null
  // An account other than the one that staged the edits must not see them, also when its own read fails.
  function dropOtherAccountsEdits() {
    if (sortFilterBaseline && !sameBinding(sortFilterBaseline.identity, readGridWriteIdentity())) resetSortFilterState()
  }
  if (opts.sessionEpoch) watch(opts.sessionEpoch, dropOtherAccountsEdits, { flush: 'sync' })
  function stagedOn(viewId: string): SortFilterBaseline | null {
    const baseline = sortFilterDirty.value || filterInvalid.value ? sortFilterBaseline : null
    return baseline?.viewId === viewId && !(baseline.personal && !isPersonalConfig(viewId)) ? baseline : null
  }
  // Sort/filter writes still in flight, per view: the tail of that view's write chain (#6075 round 2). Writes to
  // one view are SERIALISED — each is sent only after the previous one settled — so the server applies them in
  // the order the user pressed 应用 (last write wins); and loadViewData reads a view only after the writes to it have
  // settled, so a reload does not show (and re-baseline from) the pre-write rules — waiting at most
  // SORT_FILTER_WRITE_WAIT_MS for writes it did not send itself (#6075 round 3, S1).
  const sortFilterWriteTails = new Map<string, Promise<void>>()
  // The live discardUnappliedSortFilterEdits call (#6075 round 3, S3): only ITS restore may put the discarded
  // baseline / dirty flag back. syncFromView and resetSortFilterState retire it (the state was re-established or
  // forgotten since), and so does a newer discard.
  let liveDiscard: object | null = null
  // WHICH view the column / grouping state (hiddenFieldIds, groupFieldIds, fieldOrder) was loaded from (#6075
  // round 2). null ⇒ not known: the view has just switched and its load is in flight or failed, or the response
  // carried no view. Those facets are written as WHOLE lists (hiding one column PATCHes the full hidden list), so
  // writing them into a view they were not read from replaces that view's own list with the previous view's.
  let viewStateLoadedFor: string | null = null

  // GroupBy — ordered 1..MAX_GROUP_LEVELS group fields (nested / multi-level grouping). The array is the
  // source of truth; `groupFieldId` (level-1, legacy single-field reader) and `groupField` are derived.
  const MAX_GROUP_LEVELS = 3
  const groupFieldIds = ref<string[]>([])
  // The grouping of the most recent setGroupFields call — what every overlapping edit re-asserts once it settles.
  let newestGroupEdit: string[] = []
  // What the view named here stores, as last read or last accepted by the server: a hide-column / grouping edit that
  // was not saved goes back to it (canSaveViewState). Every load installs a NEW object, so an answer that arrives after
  // one (another view, another account, personal mode, a plain reload) finds its own gone and leaves the screen alone.
  // `hiddenEdit`: the number of the newest accepted hide-column edit. `hiddenOpen`: how many are not answered yet.
  // `hiddenRefused`: the newest one was refused.
  let storedViewState: { viewId: string; hiddenFieldIds: string[]; groupFieldIds: string[]; hiddenEdit: number; hiddenOpen: number; hiddenRefused: boolean } | null = null
  // The latest grouping / hide-column edit sent for each view: an older one that fails is not reported, because the
  // newer one sends the whole list again. Per view, so an edit made after a switch is not taken for it.
  const latestGroupEdits = new Map<string, string[]>()
  const latestHiddenEdits = new Map<string, number>()
  let hiddenEdits = 0
  const groupFieldId = computed<string | null>(() => groupFieldIds.value[0] ?? null)
  // Ordered, de-referenced group fields (drops ids that no longer resolve to a loaded field).
  const groupFields = computed(() =>
    groupFieldIds.value
      .map((id) => fields.value.find((f) => f.id === id))
      .filter((f): f is MetaField => !!f),
  )
  const groupField = computed(() => groupFields.value[0] ?? null)

  // Server-side search
  const searchQuery = ref('')
  // A grid may still display its previous rows during search debounce or after a failed
  // refresh. Consumers that send data elsewhere must only offer rows from this query.
  const rowQuery = computed(() => ({
    sheet: opts.sheetId.value, view: opts.viewId.value, session: opts.sessionEpoch?.value,
    search: searchQuery.value, viewerFilter: viewerFilterParam.value, manual: manualRowsOnly.value, batch: batchRows.value,
  }))
  const loadedRowQuery = shallowRef<typeof rowQuery.value | null>(null)
  const rowsMatchQuery = computed(() => !loading.value && !loadError.value && loadedRowQuery.value === rowQuery.value)

  let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null

  function setSearchQuery(q: string) {
    if (q === searchQuery.value) return
    searchQuery.value = q
    if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
    searchDebounceTimer = setTimeout(() => {
      page.value = { ...page.value, offset: 0 }
      loadViewData(0)
    }, SEARCH_DEBOUNCE_MS)
  }

  // Column widths: now owned + persisted by the workbench in `view.config.columnWidths`
  // (persist-display-prefs arc 2026-06-16). The composable no longer holds a localStorage-backed
  // ref — the active widths flow down from the workbench as a prop, so this seam is gone here.

  // Undo/redo
  const editHistory = ref<GridEdit[]>([])
  const historyIndex = ref(-1)
  const canUndo = computed(() => historyIndex.value >= 0)
  const canRedo = computed(() => historyIndex.value < editHistory.value.length - 1)
  // The versions this history's own accepted writes moved each record through (from → to). An undo or redo is sent
  // from the version its entry holds, followed through these: the server then takes it only while nobody else has
  // written the record since. Emptied with the history.
  const ownVersions = new Map<string, Map<number, number>>()
  // Counts the histories: a step pressed in an earlier one is not sent.
  let historyId = 0

  // --- Data loading ---

  function discardPage(identity: GridWriteIdentity) {
    // Clearing the new sheet must not interrupt another sheet's pending saves.
    bindRows(identity, true)
    fields.value = []
    fieldPermissions.value = {}
    hiddenWhenLoaded.clear()
    viewPermission.value = null
    viewPermissionViewId.value = null
    capabilityOrigin.value = null
    rowActions.value = null
    rows.value = []
    linkSummaries.value = {}
    personSummaries.value = {}
    attachmentSummaries.value = {}
    rowActionOverrides.value = {}
    page.value = { offset: 0, limit: pageSize.value, total: 0, hasMore: false }
    accumulationCapped.value = false
  }

  // `size` (setPageSize): read at that page size and adopt it only when the read lands — a failed or superseded
  // read leaves the size, page and rows as they were (never page-N rows labelled with the new size's page math).
  async function loadViewData(offset = 0, size?: number) {
    await readPage(offset, size)
  }

  // A conflict reload may need a second read for a record outside the page. Only the
  // request that actually installed this page can attest that it is still current.
  // `apply`: the user pressed 应用 (or a header sort / 清除筛选). Only then are staged sort/filter edits saved to the view.
  async function readPage(offset: number, size?: number, reload?: ConflictReload, apply = false): Promise<(() => boolean) | undefined> {
    const sid = opts.sheetId.value
    const vid = opts.viewId.value
    if (!sid) return
    let loadIdentity = rowsIdentity
    const requestId = ++latestLoadRequestId
    const contextId = rangeContextId
    const onlyManual = manualRowsOnly.value
    const batch = batchRows.value
    const isCurrentRequest = () => requestId === latestLoadRequestId && sid === opts.sheetId.value
      && vid === opts.viewId.value && onlyManual === manualRowsOnly.value && batch === batchRows.value
    if (opts.resolvePageSize && pageSizeResolvedFor !== sid) {
      pageSizeResolvedFor = sid
      const resolved = clampGridPageSize(opts.resolvePageSize(sid) ?? DEFAULT_PAGE_SIZE)
      if (resolved !== pageSize.value) {
        pageSize.value = resolved
        offset = 0
      }
    }
    const limit = size ?? pageSize.value
    loading.value = true
    error.value = null
    loadError.value = null
    try {
      // On 应用, persist dirty sort/filter before loading; any other read leaves them staged (syncFromView keeps them).
      // And ONLY state that was loaded from `vid` itself. Anything
      // else is either the previous view's (create-view path: selectView + an explicit loadViewData run before
      // the view-switch watcher resets) or not known yet (vid's load in flight / failed). Writing it would put
      // foreign rules into vid, or wipe vid's stored rules with an empty toolbar — drop it instead; the load
      // below establishes vid's real state (客户反馈 2026-09-24 #5).
      // Writes to vid already in flight BEFORE this load (captured before persistSortFilter queues this load's own).
      const writesAhead = vid ? sortFilterWriteTails.get(vid) : undefined
      let ownWrite: Promise<void> | undefined
      if (sortFilterDirty.value && vid) {
        if (!stagedOn(vid)) resetSortFilterState()
        else if (apply && !filterInvalid.value) ownWrite = persistSortFilter(vid)
      }
      // Read-after-write (#6075 round 2): do not read vid while a sort/filter write to it is in flight — a GET that
      // overtakes the PATCH returns the pre-write rules, and syncing from it would show (and baseline) a state the
      // server is about to replace. This load's OWN write, sent at once, is awaited in full, as it always was (a 应用
      // then reads what it wrote). Anything it did not send — an earlier write, or one its own is queued behind —
      // is waited for at most SORT_FILTER_WRITE_WAIT_MS (#6075 round 3, S1): past that the load reads anyway.
      // (Both are awaited: an own write with nothing to send resolves at once, and must not cut the wait short.)
      if (writesAhead) await settleWithin(Promise.all([writesAhead, ownWrite]), SORT_FILTER_WRITE_WAIT_MS)
      else if (ownWrite) await ownWrite
      if (!isCurrentRequest()) return
      const query = rowQuery.value
      loadIdentity = readGridWriteIdentity()
      const ahead = [...unsettledWrites].filter(write => write.viewId === vid)
      const overtook = { sort: ahead.some(write => write.sort), filter: ahead.some(write => write.filter) }
      const current = () => isCurrentRequest() && contextId === rangeContextId
        && sameGridWriteIdentity(loadIdentity, readGridWriteIdentity())
        && (!reload || (conflict.value === reload.conflict && sameGridWriteIdentity(loadIdentity, rowsIdentity)))
      if (reload && !current()) return
      const data = await client.loadView({
        sheetId: sid,
        viewId: vid || undefined,
        limit,
        offset,
        includeLinkSummaries: true,
        search: searchQuery.value || undefined,
        viewerFilter: viewerFilterParam.value,
        manualRowsOnly: onlyManual || undefined,
        batchRows: batch,
      })
      if (!isCurrentRequest() || (reload && !current())) return
      // A server that does not know the parameter answers with the whole table. Never show that as the batch.
      if (batch !== undefined && (!data.meta?.batchRows || (batch.startsWith('a.') && data.view?.id !== vid))) {
        throw Object.assign(new Error(fallback('grid.errorLoadViewData')), { code: BATCH_ROWS_UNAVAILABLE })
      }
      if (!sameBinding(loadIdentity, readGridWriteIdentity())) {
        dropOtherAccountsEdits()
        discardPage(null)
        loadError.value = { kind: 'failed' }
        error.value = fallback('grid.errorLoadViewData')
        return
      }
      const serverPage = data.page
      const serverRows = data.rows ?? []
      if (serverPage && !serverRows.length && offset > 0 && offset >= serverPage.total) {
        const fallbackOffset = Math.max(0, Math.floor(Math.max(serverPage.total - 1, 0) / limit) * limit)
        if (fallbackOffset !== offset) {
          return readPage(fallbackOffset, size, reload)
        }
      }
      if (reload) {
        const { recordId, serverVersion } = reload.conflict
        const incoming = serverRows.find(row => row.id === recordId)
        if (incoming) {
          // A realtime update can advance this row while the page is in flight.
          const shown = rows.value.find(row => row.id === recordId)
          if (incoming.version < Math.max(serverVersion ?? 0, shown?.version ?? 0, reload.copyVersion?.() ?? 0)) return
        } else if (!await reload.acceptOffPage(current) || !current()) {
          // Keep the drawer mounted with its drafts until the record is available off-page.
          return
        }
      }
      if (limit !== pageSize.value) pageSize.value = limit
      fields.value = data.fields ?? []
      bindRows(loadIdentity)
      rows.value = serverRows
      loadedRowQuery.value = (!vid || data.view?.id === vid) && current() ? query : null
      // A replacement starts a fresh accumulation.
      accumulationCapped.value = false
      linkSummaries.value = data.linkSummaries ?? {}
      personSummaries.value = data.personSummaries ?? {}
      attachmentSummaries.value = data.attachmentSummaries ?? {}
      fieldPermissions.value = data.meta?.permissions?.fieldPermissions ?? {}
      hiddenWhenLoaded = new Set(data.view?.hiddenFieldIds ?? [])
      const nextViewPermission = data.view?.id
        ? (data.meta?.permissions?.viewPermissions?.[data.view.id] ?? null)
        : null
      viewPermission.value = nextViewPermission
      viewPermissionViewId.value = data.view?.id ?? null
      capabilityOrigin.value = data.meta?.capabilityOrigin ?? null
      rowActions.value = data.meta?.permissions?.rowActions ?? null
      rowActionOverrides.value = data.meta?.permissions?.rowActionOverrides ?? {}
      if (serverPage) page.value = serverPage
      batchRowsTotal.value = data.meta?.batchRows?.total ?? null
      batchRowsPartial.value = data.meta?.batchRows?.partial === true
      // No view ⇒ the server applied no sort/filter/hidden columns/grouping, so the grid must not claim any
      // (客户反馈 2026-09-24 #5). It stays "not known" too (no baseline, no viewStateLoadedFor): with no view to
      // compare against, nothing may be persisted.
      if (data.view) syncFromView(data.view, vid || undefined, loadIdentity, overtook, data.fields?.length === 0)
      else resetViewState()
      if (contextId === rangeContextId) loadedRangeContextId = contextId
      return current
    } catch (e: any) {
      if (!isCurrentRequest()) return
      // Nothing to show instead: a refused edit stays staged for the user to 应用 again.
      refusedSortFilter = null
      dropOtherAccountsEdits()
      error.value = e.message ?? fallback('grid.errorLoadViewData')
      // A 403 counts as denied only when it carries an error code; a page rewritten on the way and the password-change answer are failed loads.
      const code = e?.code
      const denied = e?.status === 403 && typeof code === 'string' && code.length > 0
        && code !== GATEWAY_INTERFERENCE && code !== 'PASSWORD_CHANGE_REQUIRED'
      const kind = denied ? 'denied' : 'failed'
      const batchRefused = batch !== undefined && code === BATCH_ROWS_UNAVAILABLE
      loadError.value = { kind, ...(batchRefused ? { batchRows: true as const } : {}) }
      // Keep cached rows for a temporary failure within their original view.
      const keepRows = loadedRangeContextId === contextId && kind === 'failed' && !batchRefused && isWriteIdentityCurrent(loadIdentity)
      if (!keepRows) {
        // The grid no longer shows these rows: drop the edit history and the conflict too, as a view switch does.
        if (denied) {
          resetSortFilterState()
          for (const [recordId, queue] of recordWriteQueues) {
            if (queue.sheetId === sid) retireRecordWrites(recordId)
          }
        }
        discardPage(isWriteIdentityCurrent(loadIdentity) ? loadIdentity : null)
      }
    } finally {
      if (requestId === latestLoadRequestId) {
        loading.value = false
        // This request superseded the append even if we decided against installing the page.
        loadingMore.value = false
      }
    }
  }

  // A1 infinite-scroll: can we fetch + APPEND another page? True only when the last load reported more
  // rows server-side and we haven't hit the in-memory ceiling. The grid (MetaGridTable) additionally
  // gates the scroll trigger on the FLAT path (not grouped / not expanded / not printing) — those modes
  // keep the classic footer pager — so this stays a pure "is there a next page" predicate.
  //
  // Only from the top of the set (offset 0, where loadMore pins it): loadMore appends at `rows.length`, which is the
  // next unread row ONLY when the held rows start at row 0. A grid holding a later page (page 4 of a grouped view
  // whose grouping was just removed, or one a reload brought back) would append rows it already holds or skip
  // some (客户反馈 2026-10-21: 100 rows on page 3, 4 rows and no way on from page 4). Such a grid pages with the
  // classic pager instead — MetaGridTable keeps it visible past page 1 even on the flat path.
  const canLoadMore = computed(() => page.value.hasMore && !accumulationCapped.value && page.value.offset === 0)

  // A1: shallow-merge a per-record summary map (recordId → fieldMap) onto the accumulated one. APPEND
  // must MERGE, never replace: a replace would drop every earlier page's link/person/attachment chips
  // (the field-drop / wire-drift class). New keys win for the just-fetched records; existing records are
  // untouched (the fetched page only ever contains NEW record ids on the append path).
  function mergeSummaryMap<T>(
    target: Record<string, Record<string, T[]>>,
    incoming: Record<string, Record<string, T[]>> | undefined,
  ): Record<string, Record<string, T[]>> {
    if (!incoming || Object.keys(incoming).length === 0) return target
    return { ...target, ...incoming }
  }

  // A1 infinite-scroll APPEND. Fetches the NEXT page (offset = current accumulated row count) using the
  // EXISTING offset pagination + the server-side filter/sort/search already persisted on the view, then
  // APPENDS to `rows` so the grid can hold thousands of rows while the windowing keeps the DOM bounded.
  // Deliberately a SEPARATE function from loadViewData (which replaces rows, re-syncs the view, and
  // reassigns fields — all wrong for an append). Offset is PINNED at page.offset = 0 on the infinite path
  // so row numbers + the ~15 "reload after mutation" callers (loadViewData(page.offset)) degrade to a
  // clean reset-to-page-1 rather than a broken middle-window — no per-call-site change needed.
  async function loadMore() {
    const sid = opts.sheetId.value
    const vid = opts.viewId.value
    if (!sid) return
    // Dedup rapid scroll (already appending) + don't race a full reset (loading) + nothing more to fetch.
    if (loadingMore.value || loading.value || !canLoadMore.value) return
    const identity = readGridWriteIdentity()
    if (!sameGridWriteIdentity(identity, rowsIdentity)) {
      error.value = fallback('grid.errorSessionChanged')
      return
    }

    const requestId = ++latestLoadRequestId
    const appendToken = appendGeneration
    const query = rowQuery.value
    const onlyManual = manualRowsOnly.value
    const batch = batchRows.value
    loadingMore.value = true
    const startCount = rows.value.length
    try {
      const data = await client.loadView({
        sheetId: sid,
        viewId: vid || undefined,
        limit: pageSize.value,
        offset: startCount,
        includeLinkSummaries: true,
        search: searchQuery.value || undefined,
        viewerFilter: viewerFilterParam.value,
        manualRowsOnly: onlyManual || undefined,
        batchRows: batch,
      })
      // A reset (filter/sort/search/view/sheet change, or a mutation reload) bumped the id while we were
      // in flight → DROP this page. Appending it would mix stale, cross-filter rows onto the fresh set,
      // breaking the "masked/filtered/sorted per fetch" contract. The reset already replaced rows.
      // A grouping change since (appendGeneration) drops it too: grouped page 1 is one page, not two.
      if (requestId !== latestLoadRequestId || appendToken !== appendGeneration || !isWriteIdentityCurrent(identity)
        || sid !== opts.sheetId.value || vid !== opts.viewId.value || onlyManual !== manualRowsOnly.value || batch !== batchRows.value) return
      if (batch?.startsWith('a.')) {
        // Removed or newly hidden rows can invalidate the previous pages as well as this offset.
        const scope = data.meta?.batchRows
        if (!scope || data.view?.id !== vid || scope.total !== batchRowsTotal.value || (scope.partial === true) !== batchRowsPartial.value) {
          clearRowScope()
          await readPage(0)
          return
        }
      }
      const serverPage = data.page
      const serverRows = data.rows ?? []

      // Append (preserve realtime correctness: patch/merge/remove operate by id over the whole array, so
      // a longer accumulated array is fine). New rows only — the offset guarantees no overlap with held
      // rows; a defensive de-dup by id guards a server that returns a boundary row twice.
      if (serverRows.length) {
        const held = new Set(rows.value.map((r) => r.id))
        const fresh = serverRows.filter((r) => !held.has(r.id))
        if (fresh.length) {
          if (query !== loadedRowQuery.value || (vid && data.view?.id !== vid)) loadedRowQuery.value = null
          rows.value = [...rows.value, ...fresh]
        }
      }
      // MERGE the three display-summary maps by recordId (never replace — see mergeSummaryMap).
      linkSummaries.value = mergeSummaryMap(linkSummaries.value, data.linkSummaries)
      personSummaries.value = mergeSummaryMap(personSummaries.value, data.personSummaries)
      attachmentSummaries.value = mergeSummaryMap(attachmentSummaries.value, data.attachmentSummaries)
      // Per-record row-action overrides are additive too (a denied/locked row in a later page).
      const incomingOverrides = data.meta?.permissions?.rowActionOverrides
      if (incomingOverrides && Object.keys(incomingOverrides).length) {
        rowActionOverrides.value = { ...rowActionOverrides.value, ...incomingOverrides }
      }

      // Pin offset at 0 (infinite path) so row numbers + mutation reloads behave; carry the server total
      // and hasMore forward. End-of-data backstop: a short page (< pageSize) means no more rows even if
      // the server's hasMore lagged.
      const nextHasMore = serverPage ? serverPage.hasMore && serverRows.length >= pageSize.value : false
      page.value = {
        offset: 0,
        limit: pageSize.value,
        total: serverPage?.total ?? rows.value.length,
        hasMore: nextHasMore,
      }

      // Memory ceiling: stop accumulating past MAX_ACCUMULATED_ROWS and surface it (NO silent truncation).
      if (rows.value.length >= MAX_ACCUMULATED_ROWS && page.value.hasMore) {
        accumulationCapped.value = true
        page.value = { ...page.value, hasMore: false }
        console.warn(
          `[multitable] grid accumulation reached the ${MAX_ACCUMULATED_ROWS}-row ceiling; ` +
          'further rows are not loaded — narrow the view with a filter or search to see beyond this point.',
        )
      }
    } catch (cause) {
      if (batch?.startsWith('a.') && (cause as { code?: string } | null)?.code === BATCH_ROWS_UNAVAILABLE
        && requestId === latestLoadRequestId && batch === batchRows.value && sid === opts.sheetId.value && vid === opts.viewId.value) {
        discardPage(null)
        loadError.value = { kind: 'failed', batchRows: true }
      }
      // Other append failures leave the already-held rows intact. The user can scroll to retry.
      // (loadViewData owns the user-facing error surface for the reset path.)
    } finally {
      // Only clear the flag if THIS request is still the latest — a superseding reset manages its own.
      if (requestId === latestLoadRequestId) loadingMore.value = false
    }
  }

  // Empty sort/filter state — what a view with no stored rules (e.g. a freshly created, blank view) shows.
  // It also forgets WHICH view the state came from (sortFilterBaseline = null): until a load establishes the
  // current view's real state, nothing may be persisted.
  function resetSortFilterState() {
    filterInvalid.value = false
    sortRules.value = []
    filterRules.value = []
    filterGroups.value = []
    filterConjunction.value = 'and'
    nestedFilterNodes.value = null
    sortFilterDirty.value = false
    sortFilterBaseline = null
    refusedSortFilter = null
    loadedSortFilter = null
    appliedSortRules.value = []
    appliedFilter.value = null
    liveDiscard = null
  }

  // Everything a view switch must forget (客户反馈 2026-09-24 #5, #6075 round 2): the sort/filter state AND the
  // column / grouping state. Until the incoming view's load lands — or for good, if it fails — the grid shows it
  // blank (all columns, entry order, no grouping, no sort/filter: what the 新视图 hint promises) instead of the
  // previous view's, and none of that state may be written into it (viewStateLoadedFor = null).
  function resetViewState() {
    resetSortFilterState()
    hiddenFieldIds.value = []
    groupFieldIds.value = []
    fieldOrder.value = []
    viewStateLoadedFor = null
  }

  // True only when the column / grouping state was loaded from `viewId` itself — the gate for writing it back.
  // Exposed for the workbench's personal column-reorder write, which derives a whole order from that state.
  function isViewStateLoadedFor(viewId: string): boolean {
    return !!viewId && viewStateLoadedFor === viewId
  }

  // A 视图管理 save or a config revert is about to rewrite stored view config — possibly the current view's sort/filter
  // — behind the toolbar (#6075 round 2). The toolbar's staged, unapplied edits were made against the OLD rules: drop
  // them — no load may PATCH them over what the dialog / revert saves (an unapplied "remove the last sort rule" would
  // send `{ rules: [] }` and wipe the sort the dialog saved), and the caller's follow-up loadViewData re-syncs the
  // toolbar from the view it returns. The baseline is stale too, so it becomes "not known": nothing is written for
  // this view until a load re-establishes it. The caller discards BEFORE it sends its write (#6075 round 3, S3): a
  // realtime reload or a pending search reload running while that write is in flight would otherwise still PATCH the
  // staged edits. The returned `restore` puts the discarded baseline and dirty flag back for a write that FAILED —
  // unless a load re-synced (or a view switch reset) the state meantime, or a newer discard ran; then it does nothing.
  // The toolbar's rules themselves are never touched here, so restoring the flag and baseline brings the edit back.
  function discardUnappliedSortFilterEdits(): () => void {
    const token = {}
    const discardedBaseline = sortFilterBaseline
    const discardedDirty = sortFilterDirty.value
    liveDiscard = token
    sortFilterDirty.value = false
    sortFilterBaseline = null
    return () => {
      if (liveDiscard !== token) return
      liveDiscard = null
      sortFilterBaseline = discardedBaseline
      if (discardedDirty) sortFilterDirty.value = true
    }
  }

  // The toolbar's sort / filter as a persist payload. An empty list is the explicit empty
  // (emptySortInfo / emptyFilterInfo), never `undefined`, so a cleared facet is actually saved.
  function currentSortInfo(): Record<string, unknown> {
    return buildSortInfo(sortRules.value) ?? emptySortInfo()
  }
  function currentFilterInfo(): Record<string, unknown> {
    return (nestedFilterNodes.value
      ? buildFilterInfoFromNodes(nestedFilterNodes.value, filterConjunction.value)
      : buildFilterInfoFromNodes([...filterRules.value, ...filterGroups.value], filterConjunction.value))
      ?? emptyFilterInfo(filterConjunction.value)
  }

  /** Put a stored sort/filter into the toolbar. */
  function showSortFilter(stored: { sortInfo?: unknown; filterInfo?: unknown }) {
    sortRules.value = parseSortRules(stored.sortInfo)
    // Parse server filter (nesting-aware). The flat `filterRules` mirror the top-level LEAF conditions for
    // the current flat toolbar; if the stored filter has any subgroup, the full ordered tree is kept in
    // `nestedFilterNodes` so save round-trips faithfully (the old flat parse silently dropped group nodes —
    // a group has no fieldId, so `.filter(r => r.fieldId)` discarded it and the next save lost it).
    // parseFilterTree returns null for an absent / `{}` / no-conditions filterInfo ⇒ everything cleared.
    const tree = parseFilterTree(stored.filterInfo)
    filterConjunction.value = tree?.conjunction ?? 'and'
    filterRules.value = tree ? tree.nodes.filter((n): n is FilterRule => !isFilterGroup(n)) : []
    filterGroups.value = tree ? tree.nodes.filter((n): n is FilterGroup => isFilterGroup(n)) : []
    nestedFilterNodes.value = tree && tree.nodes.some(isFilterGroup) ? tree.nodes : null
  }

  // `forViewId`: the view the caller asked for (loadViewData passes its request's viewId). The view's own
  // `id` wins when present, so state is only ever attributed to the view it was actually read from.
  // Edits staged in the toolbar on this same view, by the same account, stay staged per facet over the rules just read.
  // `overtook`: the facets a write was still carrying when this read went out (SORT_FILTER_WRITE_WAIT_MS), so what was
  // read may be about to change. A staged edit of such a facet stays staged and is sent on 应用 whatever was read; else
  // undoing the write would look like no change.
  function syncFromView(view: { id?: string; filterInfo?: Record<string, unknown>; sortInfo?: Record<string, unknown>; hiddenFieldIds?: string[]; fieldOrder?: string[] }, forViewId?: string, identity = readGridWriteIdentity(), overtook = { sort: false, filter: false }, emptyFieldList = false) {
    const loadedViewId = typeof view.id === 'string' && view.id ? view.id : (forViewId ?? opts.viewId.value)
    const staged = stagedOn(loadedViewId)
    const before = staged && sameBinding(staged.identity, identity) ? staged : null
    const refused = refusedSortFilter?.viewId === loadedViewId ? refusedSortFilter : null
    refusedSortFilter = null
    const isStaged = (key: string, stored: string, rejected?: string) => key !== stored && key !== rejected
    // An edit that names a column deleted since cannot be saved; it would have the server refuse the other facet too.
    // (A stored rule can name a column this user does not see, so only a column new in the edit counts.)
    const namesOnlyKnown = (staged: string[], stored: string[]) => !fields.value.length
      || staged.every(id => stored.includes(id) || fields.value.some(field => field.id === id))
    const storedNodes = parseFilterTree(view.filterInfo)?.nodes ?? []
    const stagedSort = before && isStaged(JSON.stringify(currentSortInfo()), before.sortKey, refused?.sortKey)
      && namesOnlyKnown(sortRules.value.map(rule => rule.fieldId), parseSortRules(view.sortInfo).map(rule => rule.fieldId))
      ? sortRules.value : null
    // Invalid date text can still have the stored key. Drop the draft if the last visible field is gone.
    const stagedFilter = before && (filterInvalid.value
      ? !emptyFieldList
      : isStaged(JSON.stringify(currentFilterInfo()), before.filterKey, refused?.filterKey))
      && namesOnlyKnown([...filterRules.value, ...filterGroups.value].flatMap(filterNodeFieldIds), storedNodes.flatMap(filterNodeFieldIds))
      ? { rules: filterRules.value, groups: filterGroups.value, conjunction: filterConjunction.value, nested: nestedFilterNodes.value }
      : null
    // The loaded view is AUTHORITATIVE for sort + filter (客户反馈 2026-09-24 #5): a view whose sortInfo has no
    // `rules` array (a new view is created with `sortInfo: {}`) or whose filterInfo has no `conditions` means
    // "no sort" / "no filter", NOT "keep whatever the previous view left in the toolbar". Keeping it showed the
    // previous view's 排序 badge + header arrows on the new view, and the next 应用 / header click / 清除筛选
    // then PERSISTED those foreign rules into it.
    loadedSortFilter = { sortInfo: view.sortInfo, filterInfo: view.filterInfo }
    showSortFilter(loadedSortFilter)
    // Authoritative like sort/filter (#6075 round 2): no hidden list on the loaded view ⇒ every column shown,
    // never "keep the previous view's hidden columns".
    hiddenFieldIds.value = Array.isArray(view.hiddenFieldIds) ? [...view.hiddenFieldIds] : []
    // Slice 3b: capture the effective (server-resolved, personal-overlay-applied) column order for this view.
    // Only string ids are kept; membership is NOT validated here — visibleFields fail-softs stale/unknown ids.
    fieldOrder.value = Array.isArray(view.fieldOrder)
      ? view.fieldOrder.filter((id): id is string => typeof id === 'string')
      : []
    // Dual-read for back-compat: prefer the NEW ordered groupInfo.fieldIds; fall back to the legacy
    // single groupInfo.fieldId so views persisted before nested grouping keep their (one) group level.
    const gi = (view as any).groupInfo as { fieldId?: unknown; fieldIds?: unknown } | undefined
    const rawIds: unknown[] = Array.isArray(gi?.fieldIds)
      ? gi!.fieldIds
      : typeof gi?.fieldId === 'string'
        ? [gi.fieldId]
        : []
    groupFieldIds.value = normalizeGroupFieldIds(rawIds)
    sortFilterDirty.value = false
    // Re-established from the server: a pending discard's restore must not put the stale baseline back over it.
    liveDiscard = null
    // This state now IS the named view's stored sort/filter — the baseline persistSortFilter diffs against.
    sortFilterBaseline = loadedViewId
      ? { viewId: loadedViewId, sortKey: JSON.stringify(currentSortInfo()), filterKey: JSON.stringify(currentFilterInfo()), identity, personal: isPersonalConfig(loadedViewId) }
      : null
    appliedSortRules.value = sortRules.value.map(rule => ({ ...rule }))
    appliedFilter.value = {
      key: JSON.stringify(currentFilterInfo()),
      fieldIds: [...new Set([...filterRules.value, ...filterGroups.value].flatMap(filterNodeFieldIds))],
    }
    if (sortFilterBaseline && stagedSort && overtook.sort) sortFilterBaseline.sortKey = ''
    if (sortFilterBaseline && stagedFilter && before) {
      // A correction may be followed by another read before 应用. Keep the conflict until the edit is dropped.
      sortFilterBaseline.filterChanged = before.filterChanged || (filterInvalid.value && (overtook.filter || before.filterKey !== sortFilterBaseline.filterKey))
      if (overtook.filter) sortFilterBaseline.filterKey = ''
    } else {
      filterInvalid.value = false
    }
    if (stagedSort) sortRules.value = stagedSort
    if (stagedFilter) {
      filterRules.value = stagedFilter.rules
      filterGroups.value = stagedFilter.groups
      filterConjunction.value = stagedFilter.conjunction
      nestedFilterNodes.value = stagedFilter.nested
    }
    sortFilterDirty.value = !!sortFilterBaseline
      && (JSON.stringify(currentSortInfo()) !== sortFilterBaseline.sortKey || JSON.stringify(currentFilterInfo()) !== sortFilterBaseline.filterKey)
    // …and the column / grouping state now IS that view's too (the gate persistHiddenFields / setGroupFields use).
    viewStateLoadedFor = loadedViewId || null
    storedViewState = loadedViewId
      ? { viewId: loadedViewId, hiddenFieldIds: [...hiddenFieldIds.value], groupFieldIds: [...groupFieldIds.value], hiddenEdit: 0, hiddenOpen: 0, hiddenRefused: false }
      : null
  }

  // Slice 3 G-FE-2 write-routing: the ONE switch every in-place config edit below funnels through. ON (for
  // this viewId) → PUT personal-config (actor-scoped, no identity in the request — see client.ts); OFF/absent
  // → the shared updateView path, byte-identical to pre-Slice-3 behavior.
  //
  // Slice 3d: the personal write is ADDITIVE (read-merge-write) — a single-facet edit (e.g. { sortInfo }) must
  // not wipe the actor's other personal facets, because the backend PUT replaces the whole row. See
  // utils/personal-config-write.ts. The shared (updateView) path is unchanged.
  // `personal`: the mode when the user made the edit. A write can wait behind others, and one made for this user only is
  // not sent at all once the view is back in shared mode.
  async function persistViewConfig(vid: string, input: PersonalViewConfigOverlay, checkSession: () => void, personal = isPersonalConfig(vid)) {
    checkSession()
    if (personal && !isPersonalConfig(vid)) throw new Error('personal mode was left before this edit was saved')
    if (personal) {
      await writePersonalConfigMerged({
        getPersonalViewConfig: (viewId) => client.getPersonalViewConfig(viewId),
        putPersonalViewConfig: (viewId, overlay) => {
          checkSession()
          return client.putPersonalViewConfig(viewId, overlay)
        },
      }, vid, input)
    } else {
      if (opts.isSharedViewConfigLocked?.(vid) === true) throw new Error('shared view settings are read-only for this member')
      await client.updateView(vid, input)
    }
  }

  // Queue a sort/filter write behind any write to the same view that is still in flight (see sortFilterWriteTails).
  // With nothing in flight it is sent immediately.
  function enqueueSortFilterWrite(viewId: string, send: () => Promise<void>): Promise<void> {
    const previous = sortFilterWriteTails.get(viewId)
    const write = previous ? previous.then(send) : send()
    const tail: Promise<void> = write.then(() => undefined, () => undefined)
    sortFilterWriteTails.set(viewId, tail)
    void tail.then(() => { if (sortFilterWriteTails.get(viewId) === tail) sortFilterWriteTails.delete(viewId) })
    return write
  }

  async function persistSortFilter(viewId: string) {
    const checkSession = captureWriteGuard()
    // Fail closed: never write sort/filter state that was not loaded FROM this view (see sortFilterBaseline).
    const baseline = sortFilterBaseline
    if (!baseline || baseline.viewId !== viewId) return
    refusedSortFilter = null
    // Send ONLY the facet(s) the user changed against the baseline: a header click must not rewrite the stored
    // filter (nor, in personal mode, pin the shared filter into the overlay). A changed facet goes out with an
    // explicit value — the explicit empty included — so clearing the last rule is actually saved: an omitted key
    // leaves the stored rules in place (shared PATCH) or falls back to the shared rules (personal).
    const sortInfo = currentSortInfo()
    const filterInfo = currentFilterInfo()
    const sortKey = JSON.stringify(sortInfo)
    const filterKey = JSON.stringify(filterInfo)
    const input: PersonalViewConfigOverlay = {}
    if (sortKey !== baseline.sortKey) input.sortInfo = sortInfo
    if (filterKey !== baseline.filterKey) input.filterInfo = filterInfo
    // The staged edits are captured now (sent below, or nothing to send). Cleared HERE, before any await (#6075
    // round 2): an edit made while the write is in flight sets the flag again and must keep it, and a write that
    // settles after a view switch must never clear the NEXT view's flag.
    sortFilterDirty.value = false
    if (!input.sortInfo && !input.filterInfo) return
    if (baseline.filterChanged && input.filterInfo) {
      // Stored filter moved during the invalid date. Report once; do not write the old rules.
      appliedSortRules.value = parseSortRules(loadedSortFilter?.sortInfo)
      opts.onSortFilterWriteFailed?.(viewId)
      return
    }
    // Record what is being sent BEFORE the await (#6075 round 2): from here on this client believes the view
    // stores `sent`, so a 应用 pressed while this write is in flight diffs against it — re-adding the rule this
    // write removes is a real change and is sent (last write wins), not "unchanged" against the stale pre-write
    // baseline and silently dropped.
    const sent: SortFilterBaseline = { ...baseline, sortKey, filterKey, personal: isPersonalConfig(viewId), filterChanged: false }
    sortFilterBaseline = sent
    const unsettled = { viewId, sort: !!input.sortInfo, filter: !!input.filterInfo }
    unsettledWrites.add(unsettled)
    try {
      await enqueueSortFilterWrite(viewId, () => persistViewConfig(viewId, input, checkSession, sent.personal))
    } catch {
      // The write failed, so the view still stores `baseline`. Compare-and-set: roll back ONLY while `sent` is
      // still the current generation. A later 应用 (it diffed against `sent`), a load's re-sync, a view switch or a
      // discard have each installed a newer object, and restoring over it would put a stale — possibly another
      // view's — baseline and dirty flag under the current view. Rolled back, the edit is staged again — but the
      // load that sent it goes on to read the view, and its re-sync replaces the staged edit with the stored rules.
      // Only when that read fails too does the edit stay staged, for the user to press 应用 again. So the failure is
      // always surfaced (#6075 round 3, S2), whether or not the rollback applied.
      if (sortFilterBaseline === sent && !(sent.personal && !isPersonalConfig(viewId))) {
        sortFilterBaseline = baseline
        sortFilterDirty.value = true
        refusedSortFilter = sent
        appliedSortRules.value = parseSortRules(loadedSortFilter?.sortInfo)
      }
      opts.onSortFilterWriteFailed?.(viewId)
    } finally {
      unsettledWrites.delete(unsettled)
    }
  }

  function applySortFilter() {
    if (filterInvalid.value) return
    sortFilterDirty.value = true
    appliedSortRules.value = sortRules.value.map(rule => ({ ...rule }))
    page.value = { ...page.value, offset: 0 }
    void readPage(0, undefined, undefined, true)
  }

  // --- Pagination ---

  function goToPage(p: number) {
    if (filterInvalid.value) {
      // A locked shared toolbar cannot correct the draft. Paging only reads the saved view.
      const vid = opts.viewId.value
      if (!vid || isPersonalConfig(vid) || opts.isSharedViewConfigLocked?.(vid) !== true) return
    }
    const safePage = Math.min(Math.max(1, p), totalPages.value)
    const offset = Math.max(0, (safePage - 1) * pageSize.value)
    if (offset === page.value.offset) return
    loadViewData(offset)
  }

  // --- Field visibility ---

  function toggleFieldVisibility(fieldId: string) {
    const idx = hiddenFieldIds.value.indexOf(fieldId)
    if (idx >= 0) hiddenFieldIds.value.splice(idx, 1)
    else hiddenFieldIds.value.push(fieldId)
    persistHiddenFields()
  }

  // Normalize a raw id list to ordered, blank-free, de-duped, capped at MAX_GROUP_LEVELS. Used by both
  // syncFromView (parse) and setGroupFields (persist) so the in-memory + stored shapes can't diverge.
  function normalizeGroupFieldIds(raw: unknown[]): string[] {
    const out: string[] = []
    for (const id of raw) {
      if (typeof id !== 'string') continue
      const trimmed = id.trim()
      if (trimmed && !out.includes(trimmed)) out.push(trimmed)
      if (out.length >= MAX_GROUP_LEVELS) break
    }
    return out
  }

  // Set the ordered group fields (1..MAX_GROUP_LEVELS). Persists groupInfo.fieldIds (NEW shape) and the
  // legacy groupInfo.fieldId = level-1 so other views (Kanban/Gantt) reading the single-field shape and
  // any older reader keep working. Empty list clears grouping — sent as the explicit emptyGroupInfo()
  // (`{}`), never `undefined` (#6084: `undefined` is dropped by JSON.stringify, the PATCH then carries no
  // groupInfo key, and the server KEPT the stored grouping — clearing was never saved). Same fix shape as
  // #6075's emptySortInfo()/emptyFilterInfo(): a changed facet always goes out with an explicit value.
  //
  // A changed grouping goes back to page 1 (客户反馈 2026-10-21). The grouped grid pages with the footer pager over
  // one server page; the flat grid scrolls, appending from the top of the set. Switching modes on page N kept the
  // page-N rows and offset: un-grouping on page 4 showed its 4 rows with the pager hidden, on pages 2-3 the
  // appends mixed pages; grouping a flat grid that had scrolled in 154 rows grouped all 154 under "1 / 4". So
  // unless the grid already holds exactly page 1, the change reloads page 1 — AFTER the write, so the read sees
  // the new grouping (a read that overtakes it would sync the old grouping back).
  //
  // Edits overlap (PR #6479 review): the toolbar's add-level emits a placeholder level and the field pick emits
  // again at once, so an edit's page-1 reload can land AFTER a newer edit was made — and its syncFromView then
  // puts the grouping stored at read time (the older edit's) over the newer local one, while the newer edit sees
  // page 1 already held and sends no read of its own. So every edit, after its write and after any reload of its
  // own, re-asserts the NEWEST edit's grouping (newestGroupEdit), whichever of them settles last. The same keeps
  // a refused write's grouping local, as it was before this reset (the reload syncs the stored grouping back).
  async function setGroupFields(fieldIds: string[]) {
    const checkSession = captureWriteGuard()
    const next = normalizeGroupFieldIds(fieldIds)
    const changed = next.length !== groupFieldIds.value.length || next.some((id, i) => id !== groupFieldIds.value[i])
    newestGroupEdit = next
    groupFieldIds.value = next
    // A scroll-append in flight was fetched for the flat grid's next rows; landing after a grouping change it
    // would put a second page under grouped "1 / N" (and Next would show it again). Drop it via the append-only
    // token — never the shared request id, which would also orphan a reset in flight. Its own finally still clears
    // loadingMore (the shared id did not move).
    if (changed) appendGeneration++
    const vid = opts.viewId.value
    if (!vid) return
    // Only into the view this grouping was loaded from (#6075 round 2): while the view's load is in flight or has
    // failed, `next` is built on the reset (or another view's) levels and would replace the view's own grouping.
    if (viewStateLoadedFor !== vid) return
    const contextId = rangeContextId
    const reportsFailure = opts.canSaveViewState?.() === true
    latestGroupEdits.set(vid, next)
    // Queued behind the view's other writes in flight (enqueueSortFilterWrite): overlapping edits must reach the
    // server in the order they were made, or an older one committing last leaves stored != screen. Reads of this
    // view (loadViewData) wait for the queue, so a page-1 reload sees the last of them.
    try {
      const personal = isPersonalConfig(vid)
      await enqueueSortFilterWrite(vid, () => persistViewConfig(vid, {
        groupInfo: next.length ? ({ fieldIds: next, fieldId: next[0] } as Record<string, unknown>) : emptyGroupInfo(),
      }, checkSession, personal))
      if (storedViewState?.viewId === vid) storedViewState.groupFieldIds = [...next]
    } catch (e) {
      if ((e as { code?: string })?.code === 'SESSION_CHANGED') return
      // Not saved, and no newer edit is on its way: say so, and while this view is still shown go back to the stored
      // grouping on the rows already held (they were read under it).
      if (reportsFailure && latestGroupEdits.get(vid) === next) {
        opts.onSortFilterWriteFailed?.(vid, 'group')
        if (contextId === rangeContextId && opts.viewId.value === vid && storedViewState?.viewId === vid && newestGroupEdit === next) {
          newestGroupEdit = [...storedViewState.groupFieldIds]
          groupFieldIds.value = newestGroupEdit
          return
        }
      }
    }
    if (contextId !== rangeContextId) return
    // Reload page 1 unless it is already held — and also when a load is still in flight: that read may have gone
    // out before this write and would sync the old grouping back when it lands; a newer read supersedes it.
    if (changed && (loading.value || !(page.value.offset === 0 && rows.value.length <= pageSize.value))) {
      await loadViewData(0)
      if (contextId !== rangeContextId) return
    }
    groupFieldIds.value = newestGroupEdit
  }

  // The viewer picked a rows-per-page option (客户反馈 2026-10-21). Snapped into GRID_PAGE_SIZE_OPTIONS; a new size
  // reloads page 1 — the old offset is a multiple of the old size and would land mid-page.
  async function setPageSize(size: unknown) {
    const next = clampGridPageSize(size)
    if (next === pageSize.value) return
    await loadViewData(0, next)
  }

  // Back-compat single-field setter (level-1 only) kept for callers that still group by one field.
  async function setGroupField(fieldId: string | null) {
    await setGroupFields(fieldId ? [fieldId] : [])
  }

  async function persistHiddenFields() {
    const checkSession = captureWriteGuard()
    const vid = opts.viewId.value
    if (!vid) return
    // Only into the view this hidden list was loaded from (#6075 round 2): the WHOLE list is sent, so toggling a
    // column while the view's load is in flight or has failed would replace its stored hidden columns.
    if (viewStateLoadedFor !== vid) return
    const sent = [...hiddenFieldIds.value]
    const edit = ++hiddenEdits
    latestHiddenEdits.set(vid, edit)
    const reportsFailure = opts.canSaveViewState?.() === true
    const stored = storedViewState
    if (stored) { stored.hiddenOpen++; stored.hiddenRefused = false }
    try {
      await persistViewConfig(vid, { hiddenFieldIds: sent }, checkSession)
      if (stored && edit > stored.hiddenEdit) {
        stored.hiddenEdit = edit
        stored.hiddenFieldIds = sent
      }
    } catch (e) {
      // Not saved. A viewer without view management keeps the local list (silent — will retry on next toggle), and a
      // newer toggle sends the whole list again, this one included: nothing to undo or report for either.
      if ((e as { code?: string })?.code !== 'SESSION_CHANGED' && reportsFailure && latestHiddenEdits.get(vid) === edit) {
        if (stored) stored.hiddenRefused = true
        opts.onSortFilterWriteFailed?.(vid, 'hiddenFields')
      }
    }
    if (!stored) return
    stored.hiddenOpen--
    // The newest edit was refused. An older one may still be on its way, and the next toggle has to contain it, so the
    // screen goes back only once every answer is in and the accepted list is known.
    if (stored.hiddenRefused && stored.hiddenOpen === 0 && storedViewState === stored && opts.viewId.value === vid && viewStateLoadedFor === vid) {
      hiddenFieldIds.value = [...stored.hiddenFieldIds]
    }
  }

  // --- Sort ---

  function addSortRule(rule: SortRule) {
    const idx = sortRules.value.findIndex((r) => r.fieldId === rule.fieldId)
    if (idx >= 0) sortRules.value[idx] = rule
    else sortRules.value.push(rule)
    sortFilterDirty.value = true
  }

  /** `index`: the one rule to remove, for a view stored with the same column twice. */
  function removeSortRule(fieldId: string, index?: number) {
    sortRules.value = sortRules.value.filter((r, at) => r.fieldId !== fieldId || (index !== undefined && at !== index))
    sortFilterDirty.value = true
  }

  // --- Filter ---

  // Editing via the flat toolbar commits to the flat shape: drop any preserved nested tree so the flat
  // `filterRules` become the single source of truth on the next save (no stale nested/flat divergence).
  // PR-2b's recursive authoring UI will replace these flat ops with tree-aware edits.
  function addFilterRule(rule: FilterRule) {
    filterRules.value.push(rule)
    nestedFilterNodes.value = null
    sortFilterDirty.value = true
  }

  function updateFilterRule(index: number, rule: FilterRule) {
    if (index >= 0 && index < filterRules.value.length) {
      filterRules.value[index] = rule
      nestedFilterNodes.value = null
      sortFilterDirty.value = true
    }
  }

  function removeFilterRule(index: number) {
    filterRules.value.splice(index, 1)
    nestedFilterNodes.value = null
    sortFilterDirty.value = true
  }

  function clearFilters() {
    filterInvalid.value = false
    filterRules.value = []
    filterGroups.value = []
    filterConjunction.value = 'and'
    nestedFilterNodes.value = null
    sortFilterDirty.value = true
  }

  // 2b: nested condition-group edits. The recursive MetaFilterGroup emits the whole updated subtree, so an
  // update replaces the group at `index` wholesale. Like the flat ops, any edit drops the untouched-faithful
  // `nestedFilterNodes` cache so filterRules+filterGroups become the single source of truth on save.
  function addFilterGroup(group: FilterGroup) {
    filterGroups.value.push(group)
    nestedFilterNodes.value = null
    sortFilterDirty.value = true
  }
  function updateFilterGroup(index: number, group: FilterGroup) {
    if (index >= 0 && index < filterGroups.value.length) {
      filterGroups.value[index] = group
      nestedFilterNodes.value = null
      sortFilterDirty.value = true
    }
  }
  function removeFilterGroup(index: number) {
    filterGroups.value.splice(index, 1)
    nestedFilterNodes.value = null
    sortFilterDirty.value = true
  }

  // --- Record CRUD ---

  function rejectRowEdit(): false {
    error.value = fallback('grid.errorEditRowBlocked')
    return false
  }

  function rejectRowDelete(reason?: MetaRowActions['deleteBlockedReason']): false {
    // R-66: a PLM row says why (zh = the server's refusal copy); every other refusal keeps the generic text.
    error.value = reason === 'plm_row'
      ? workbenchLabel('notice.plmRowDeleteBlocked', isZh.value)
      : fallback('grid.errorDeleteRowBlocked')
    return false
  }

  function resolveRowActions(recordId?: string | null): MetaRowActions | null {
    if (recordId && rowActionOverrides.value[recordId]) {
      return rowActionOverrides.value[recordId]
    }
    return rowActions.value
  }

  /**
   * The page read after a row was added or deleted. A read the user has asked for meanwhile (another page, another view)
   * arrives first: replaced by this one, it would leave them on the page they had left. Another sheet has no such row.
   */
  async function reloadAfterRowWrite(sheetId: string, viewId: string, identity: GridWriteIdentity) {
    // A view just chosen starts its read in a watcher.
    if (opts.viewId.value !== viewId) await nextTick()
    if (loading.value && opts.sheetId.value === sheetId) {
      await new Promise<void>((resolve) => {
        const stop = watch(loading, (busy) => { if (!busy) { stop(); resolve() } }, { flush: 'sync' })
      })
    }
    if (opts.sheetId.value === sheetId && isWriteIdentityCurrent(identity)) await loadViewData(page.value.offset)
  }

  // Returns the NEW record id on success (客户反馈 2026-10-27: the workbench opens it, so a person does not have to
  // scroll to the bottom to find the empty row), or null with `error` set. Callers that ignore it are unchanged.
  async function createRecord(data?: Record<string, unknown>): Promise<string | null> {
    const writeIdentity = readGridWriteIdentity()
    const checkSession = captureWriteGuard(writeIdentity)
    error.value = null
    const context = resolveCreateRecordContext({
      sheetId: opts.sheetId.value,
      viewId: opts.viewId.value,
    })
    if (!context.sheetId && !context.viewId) {
      error.value = fallback('grid.errorContextRequired')
      return null
    }
    if (!opts.sheetId.value && context.sheetId) opts.sheetId.value = context.sheetId
    if (!opts.viewId.value && context.viewId) opts.viewId.value = context.viewId
    const sheetId = opts.sheetId.value
    const viewId = opts.viewId.value
    try {
      checkSession()
      const { record } = await client.createRecord({
        sheetId: context.sheetId,
        viewId: context.viewId,
        data,
      })
      if (!isWriteIdentityCurrent(writeIdentity)) return null
      await reloadAfterRowWrite(sheetId, viewId, writeIdentity)
      if (!isWriteIdentityCurrent(writeIdentity)) return null
      return record?.id ?? null
    } catch (e: any) {
      if (!isWriteIdentityCurrent(writeIdentity)) return null
      error.value = e.message ?? fallback('grid.errorCreateRecord')
      return null
    }
  }

  // Duplicate / clone a record (design 2026-06-16). The server owns the value-copy + field-mask (a field is
  // copied iff the actor can read AND write it) — there is intentionally NO front-end permission mirror.
  // Returns the NEW record id on success (so the caller can open/select the clone), or null on failure with
  // `error` set; mirrors the create/delete catch shape.
  async function duplicateRecord(recordId: string): Promise<string | null> {
    const writeIdentity = readGridWriteIdentity()
    const checkSession = captureWriteGuard(writeIdentity)
    error.value = null
    const sheetId = opts.sheetId.value
    const viewId = opts.viewId.value
    const context = resolveCreateRecordContext({ sheetId, viewId })
    try {
      checkSession()
      const { record } = await client.duplicateRecord(recordId, {
        sheetId: context.sheetId,
        viewId: context.viewId,
      })
      if (!isWriteIdentityCurrent(writeIdentity)) return null
      await reloadAfterRowWrite(sheetId, viewId, writeIdentity)
      if (!isWriteIdentityCurrent(writeIdentity)) return null
      return record?.id ?? null
    } catch (e: any) {
      if (!isWriteIdentityCurrent(writeIdentity)) return null
      const message = e.message ?? fallback('grid.errorDuplicateRecord')
      error.value = isWriteRefused(e) ? message : `${fallback('grid.copyUnconfirmed')} ${message}`
      return null
    }
  }

  /** `version`: the one the user saw when confirming. A page read since then can hold a newer one, or no such row. */
  async function deleteRecord(recordId: string, version?: number): Promise<boolean> {
    const writeIdentity = readGridWriteIdentity()
    const checkSession = captureWriteGuard(writeIdentity)
    error.value = null
    const deleteActions = resolveRowActions(recordId)
    if (deleteActions?.canDelete === false) return rejectRowDelete(deleteActions.deleteBlockedReason)
    const sheetId = opts.sheetId.value
    const viewId = opts.viewId.value
    try {
      const row = rows.value.find((r) => r.id === recordId)
      checkSession()
      await client.deleteRecord(recordId, version ?? row?.version)
      if (!isWriteIdentityCurrent(writeIdentity)) return false
      await reloadAfterRowWrite(sheetId, viewId, writeIdentity)
      return isWriteIdentityCurrent(writeIdentity)
    } catch (e: any) {
      if (!isWriteIdentityCurrent(writeIdentity)) return false
      error.value = e.message ?? fallback('grid.errorDeleteRecord')
      return false
    }
  }

  function reloadCurrentPage(reload?: ConflictReload) {
    return readPage(page.value.offset, undefined, reload)
  }

  /**
   * Write one cell. The cell shows the value at once; the request goes out in the record's turn.
   * - The server takes a record's write only on the version it was made on, so a write sent before the record's
   *   previous one is answered would be rejected (each part of a date typed, each arrow key in a number box, two
   *   fields left in a row): a record's writes go out one at a time, in order.
   * - A write made on a version one of these writes moved the record away from (the caller read it before the
   *   answer) is sent with the version that write returned, when the record is on the page (its cells show every
   *   write at once, so the value was made on them). Any other version is sent as given: a change from elsewhere
   *   is still a conflict. A record off the page (a deep-linked one) keeps its version: its copy takes a write only
   *   once it is accepted.
   * - A write still waiting when the same cell is written again is not sent (it returns `CELL_WRITE_SUPERSEDED`):
   *   only the cell's newest value goes out, rolled back and undone to what the cell held before the older one
   *   made on rows of the same account.
   * - The record's row keeps showing waiting writes made on rows of the same account, also when it was reloaded
   *   or merged meanwhile (the server's answer to an older write brings its own link summaries for every link
   *   field). A write accepted after the row was reloaded from an older version is shown on it; one rejected is
   *   rolled back where its value was put, to what that row held. An answer older than the row loaded since leaves
   *   the row alone.
   * - It counts as in flight from the call on (undo, redo and range writes are refused until it is answered), and
   *   goes to the sheet and view it was made in; its answer after a move to another sheet or view does not enter
   *   that one's undo history, nor its conflict unless the record is in the rows shown (after a move to another
   *   sheet these are the old sheet's rows until the new sheet's rows land).
   * - An undo or redo (`replay`, see `replayStep`) takes its record's turn like a save, so a save made while it is
   *   out follows it with the version it returned. It is sent from the version its history entry holds, does not
   *   enter the history, raises no conflict to retry, and does not count as a save in flight (the next step can be
   *   pressed at once).
   */
  async function writeCell(
    recordId: string,
    fieldId: string,
    value: unknown,
    version: number,
    options?: {
      writeIdentity?: GridWriteIdentity
      previousLinkSummaries?: LinkedRecordSummary[]
      nextLinkSummaries?: LinkedRecordSummary[]
      /** Told the record's version the server returned for THIS write. */
      onCommitted?: (version: number) => void
      /** false: send the version given, never one of this record's own accepted writes returned (the caller's
       *  copy of the record takes a write only once it is accepted, as an off-page one does). */
      chainVersion?: boolean
      /** What the cell held, for a record that is not on the page (the caller's copy shows it): the write is undone
       *  to it. A write of such a record that names none stays out of the undo history: its undo would empty the
       *  cell. Name it also for an empty cell (`undefined`). */
      previousValue?: unknown
    },
    replay?: HistoryStep,
  ): Promise<GridPatchFailure | typeof CELL_WRITE_SUPERSEDED | null> {
    const rowsIdentityAtCall = rowsIdentity
    const writeIdentity = options?.writeIdentity !== undefined ? options.writeIdentity : readGridWriteIdentity()
    const checkSession = captureWriteGuard(writeIdentity)
    // A refused edit must never replace a pending one, even if the original user returns before its turn.
    if (options?.writeIdentity !== undefined ? !isWriteIdentityCurrent(writeIdentity) : !sameBinding(writeIdentity, rowsIdentity)) {
      error.value = fallback('grid.errorSessionChanged')
      return { recordId, fieldId, attemptedValue: value, code: 'SESSION_CHANGED', message: error.value }
    }
    if (rangePending) return {
      recordId, fieldId, attemptedValue: value, status: 409, code: 'RANGE_BUSY',
      message: fallback('grid.errorPatchCell'),
    }
    // 人工补充行 B3: a fillable cell of a manual row writes through its own route (resolved once, before the write).
    const manualWrite = opts.resolveManualCellWrite?.(recordId, fieldId) ?? null
    // An undo or redo leaves what an earlier save reported, and its conflict to retry, as they are.
    if (!replay) {
      error.value = null
      conflict.value = null
    }
    // PR-B2 (§1.3): the LOCAL row-action refusal never reaches the server and yields no structured
    // failure — `error.value` is set exactly as before (rejectRowEdit) and the caller toasts it.
    if (resolveRowActions(recordId)?.canEdit === false) {
      rejectRowEdit()
      return null
    }
    const row = rows.value.find((r) => r.id === recordId)
    const entryLinkSummaries = options?.previousLinkSummaries ?? linkSummaries.value[recordId]?.[fieldId]
    const write: QueuedCellWrite = {
      boundTo: rowsIdentityAtCall,
      fieldId, value, inPage: Boolean(row), oldValue: row ? row.data[fieldId] : options?.previousValue,
      oldLinkSummaries: entryLinkSummaries, shownOn: row, replay, wake: () => {},
    }
    const sheetId = opts.sheetId.value || undefined
    const viewId = opts.viewId.value || undefined
    const contextId = rangeContextId
    let nextLinkSummaries: LinkedRecordSummary[] | undefined
    let contended = false
    activeGridWrites++
    if (!replay) pendingCellPatches.value++

    // Optimistic update
    if (row) row.data[fieldId] = value
    if (replay) {
      // The link summaries its entry kept for the value (none for a field that is not a link).
      nextLinkSummaries = options?.nextLinkSummaries
      setLinkSummaries(recordId, fieldId, nextLinkSummaries)
      write.nextLinkSummaries = nextLinkSummaries
    } else if (Array.isArray(value) && fields.value.find((field) => field.id === fieldId)?.type === 'link') {
      nextLinkSummaries = options?.nextLinkSummaries ?? entryLinkSummaries?.filter((item) => value.map(String).includes(item.id))
      setLinkSummaries(recordId, fieldId, nextLinkSummaries)
      write.nextLinkSummaries = nextLinkSummaries
    }

    let queue = recordWriteQueues.get(recordId)
    if (!queue) {
      queue = { sheetId, waiting: [], advanced: new Map() }
      recordWriteQueues.set(recordId, queue)
    } else {
      // A waiting save of the cell, never an undo or redo: every step goes out (and none is pressed while a save
      // waits, so it is a save that replaces one).
      const at = queue.waiting.findIndex((queued) => queued.fieldId === fieldId && !queued.replay)
      if (at >= 0) {
        // The newer write goes last, as if the older one had not been made: the undo history keeps the order of edits.
        // It rolls back, and is undone, to what the older one would have been, unless a newer row was loaded between
        // them: it was then made on what that row held, which someone else may have stored.
        const [older] = queue.waiting.splice(at, 1)
        if (sameBinding(older.boundTo, rowsIdentityAtCall)
          && (older.shownOn === row || (older.shownOn && row && row.version < older.shownOn.version))) {
          write.oldValue = older.oldValue
          write.oldLinkSummaries = older.oldLinkSummaries
        }
        older.wake(CELL_WRITE_SUPERSEDED)
      }
      queue.waiting.push(write)
      const turn = await new Promise<'send' | typeof CELL_WRITE_SUPERSEDED>((resolve) => { write.wake = resolve })
      if (turn === CELL_WRITE_SUPERSEDED) {
        activeGridWrites--
        if (!replay) pendingCellPatches.value--
        return CELL_WRITE_SUPERSEDED
      }
    }
    const turns = queue
    // The row as it is now (a reload or a merge replaces it) shows the writes still waiting.
    const showWaiting = () => {
      const live = rows.value.find((r) => r.id === recordId)
      for (const queued of turns.waiting) {
        if (!sameBinding(queued.boundTo, rowsIdentity) || queued.replay?.cancelled) continue
        if (live) {
          // The first time a write is shown on another row than before (the record came onto the page, or its row was
          // loaded again), what that row holds is what the write rolls back to: someone else may have stored it. Not
          // on a row older than the one before, which lacks the writes of this cell stored since.
          if (queued.shownOn !== live) {
            if (!queued.shownOn || live.version >= queued.shownOn.version) {
              queued.oldValue = live.data[queued.fieldId]
              if (queued.shownOn) queued.oldLinkSummaries = linkSummaries.value[recordId]?.[queued.fieldId]
            }
            queued.shownOn = live
          }
          live.data[queued.fieldId] = queued.value
        }
        if (queued.nextLinkSummaries || queued.replay) setLinkSummaries(recordId, queued.fieldId, queued.nextLinkSummaries)
      }
    }
    // What the server holds now, on the row: after a step that was not applied, or one sent past someone else's save.
    const reloadRecord = async () => {
      const shown = () => recordWriteQueues.get(recordId) === turns && contextId === rangeContextId
        && sameBinding(rowsIdentityAtCall, rowsIdentity) && isWriteIdentityCurrent(writeIdentity)
        ? rows.value.find((r) => r.id === recordId) : undefined
      if (!shown()) return
      try {
        const context = await client.getRecord(recordId, { sheetId, viewId })
        const live = shown()
        if (!live || context.record?.id !== recordId || live.version > context.record.version) return
        mergeRemoteRecord(context.record, context)
        showWaiting()
      } catch {
        // The row keeps what it shows.
      }
    }

    let expectedVersion = version
    if (replay) expectedVersion = ownTip(recordId, version)
    else if (write.inPage && options?.chainVersion !== false) {
      for (let next = turns.advanced.get(expectedVersion); next !== undefined && sameBinding(next.write.boundTo, write.boundTo); next = turns.advanced.get(expectedVersion)) {
        expectedVersion = next.to
      }
    }
    // A step back to a cell that held nothing names an empty value: a change that names none is stored as no change
    // (the manual row route refuses it), and a select takes only text.
    const sentValue = !replay || value != null ? value
      : fields.value.find((field) => field.id === fieldId)?.type === 'select' ? '' : null
    // An undo or redo names no view, as before it took a turn here.
    const send = () => manualWrite
      ? client.patchManualRowFields(recordId, {
        sheetId,
        expectedVersion,
        data: { [fieldId]: sentValue },
      })
      : client.patchRecords({
        sheetId,
        viewId: replay ? undefined : viewId,
        changes: [{ recordId, fieldId, value: sentValue, expectedVersion }],
      })

    try {
      if (recordWriteQueues.get(recordId) !== turns) return CELL_WRITE_SUPERSEDED
      checkSession()
      // Pressed in a history emptied since (another sheet or view), or behind a step of its cell that was not applied.
      // And never without a version, which the server would not check.
      if (replay && (replay.cancelled || replay.historyId !== historyId || !Number.isFinite(expectedVersion))) {
        throw new Error(fallback('grid.errorReplayNotDone'))
      }
      let result: PatchResult
      try {
        result = await send()
      } catch (e: any) {
        // The record moved for another reason than this history's own writes. The step still goes, from the version
        // the server named, when the record's history shows that nobody else wrote the cell; otherwise it is refused.
        if (!replay || e?.code !== 'VERSION_CONFLICT' || typeof e.serverVersion !== 'number') throw e
        // Another account may see fewer fields: a change of this one would then be missing from the history.
        checkSession()
        if (!await cellUntouchedSince(sheetId, recordId, fieldId, expectedVersion, e.serverVersion).catch(() => false)) throw e
        if (recordWriteQueues.get(recordId) !== turns) return CELL_WRITE_SUPERSEDED
        checkSession()
        if (replay.historyId !== historyId) throw new Error(fallback('grid.errorReplayNotDone'))
        expectedVersion = e.serverVersion
        contended = true
        result = await send()
      }
      if (recordWriteQueues.get(recordId) !== turns) return CELL_WRITE_SUPERSEDED
      const rowsStillBound = sameBinding(rowsIdentityAtCall, rowsIdentity)
      if (!rowsStillBound) return null
      const committedVersion = (result.updated ?? []).find((update) => update.recordId === recordId)?.version
      if (committedVersion === expectedVersion + 1) {
        turns.advanced.set(expectedVersion, { to: committedVersion, write })
        ownVersions.set(recordId, (ownVersions.get(recordId) ?? new Map<number, number>()).set(expectedVersion, committedVersion))
        if (replay) replay.edit.version = committedVersion
      }
      if (sheetId !== (opts.sheetId.value || undefined)) return null
      const live = rows.value.find((r) => r.id === recordId)
      const liveVersion = live?.version
      // A row loaded since from a version past this write shows what was stored after it: the answer, which is older,
      // leaves the row, its values and its link summaries alone.
      applyPatchResult(typeof committedVersion === 'number' && typeof liveVersion === 'number' && liveVersion > committedVersion
        ? withoutRecord(result, recordId) : result)
      if (typeof committedVersion === 'number' && live && typeof liveVersion === 'number' && liveVersion !== expectedVersion) {
        // The row takes this write's version (above) only when it shows the version this write was sent at, or an older
        // one that only this record's own accepted writes moved on from: it then shows their values too, as the
        // version it takes holds them. Otherwise it keeps its own: a reload that read before another user's change (and
        // landed after it) must not be given a version past data it does not show, so a write made on it conflicts; one
        // that read after this write is newer. This holds for the row the write was made on too, when the write was
        // sent at another version (a caller's copy, sent as given).
        const between: QueuedCellWrite[] = []
        let reached = liveVersion
        for (let next = turns.advanced.get(reached); next !== undefined && reached < expectedVersion && sameBinding(next.write.boundTo, rowsIdentity); next = turns.advanced.get(reached)) {
          reached = next.to
          between.push(next.write)
        }
        if (reached !== expectedVersion) live.version = liveVersion
        else {
          for (const earlier of between) live.data[earlier.fieldId] = earlier.value
          live.version = partialRecordVersion(expectedVersion, committedVersion)
        }
      }
      showWaiting()
      // A waiting write of this cell now rolls back to this write's value, which is stored (one made with the record
      // off the page took the value of the row it was first shown on).
      for (const queued of turns.waiting) {
        if (queued.fieldId !== fieldId || !sameBinding(queued.boundTo, rowsIdentity)) continue
        // Not when the row was replaced by one newer than this write: it shows a value stored after this one, which
        // the waiting write was made on and keeps as its own.
        if (live && live !== row && typeof liveVersion === 'number' && liveVersion > (committedVersion ?? Infinity)) continue
        queued.oldValue = value
        queued.oldLinkSummaries = replay ? nextLinkSummaries : nextLinkSummaries ?? write.oldLinkSummaries
      }
      // W3-5: record the commit's batchId (undefined for a server that predates the seam) so a caller can
      // offer a "view in history" deep-link for THIS commit only — never carries a prior commit's id forward.
      if (!replay) lastBatchId.value = result.batchId ?? null
      if (typeof committedVersion === 'number') {
        // The row was reloaded or merged from a version before this write: it shows the value now stored (unless a
        // newer write of the cell waits, which it shows).
        if (live && live !== row && typeof liveVersion === 'number' && liveVersion < committedVersion
          && !turns.waiting.some((queued) => queued.fieldId === fieldId && sameBinding(queued.boundTo, rowsIdentity))) {
          live.data[fieldId] = value
        }
        options?.onCommitted?.(committedVersion)
      }
      // Push to undo history — 人工补充行 B3 (N12): except a manual cell whose undo would CLEAR a column that must not be
      // cleared (its route refuses it), which is left out of the stack instead of becoming an undo that cannot work.
      // Not after a move to another sheet or view, whose history starts empty. Not a record off the page whose
      // previous value nobody named. Not an undo or redo, whose entry now holds the version it returned (above).
      if (!replay && sameGridWriteIdentity(writeIdentity, rowsIdentity)
        && contextId === rangeContextId && !(manualWrite?.required && isClearingCellValue(write.oldValue))
        && (write.shownOn || (options && 'previousValue' in options))) {
        editHistory.value = editHistory.value.slice(0, historyIndex.value + 1)
        editHistory.value.push({
          recordId, fieldId, oldValue: write.oldValue, newValue: value, version: committedVersion ?? expectedVersion,
          oldLinkSummaries: write.oldLinkSummaries, newLinkSummaries: nextLinkSummaries,
          ...(manualWrite ? { route: 'manual' as const } : {}),
        })
        historyIndex.value = editHistory.value.length - 1
      }
      if (contended) await reloadRecord()
    } catch (e: any) {
      if (recordWriteQueues.get(recordId) !== turns) return CELL_WRITE_SUPERSEDED
      // Revert optimistic update — unless the cell was written again meanwhile: it shows that newer write, which
      // now rolls back (and is undone) to what this one would have, when it was made on this one's value (one made on
      // a row loaded since keeps what that row held). The row as it is now is rolled back, with its link summaries,
      // only when the value was put on it: it is the row the write was made on, or it replaced that one while the
      // write waited. A row loaded since then shows what the server holds.
      const rowsStillBound = sameBinding(rowsIdentityAtCall, rowsIdentity)
      const newer = rowsStillBound
        ? turns.waiting.find((queued) => queued.fieldId === fieldId && sameBinding(queued.boundTo, rowsIdentity))
        : undefined
      if (newer) {
        if (newer.shownOn === write.shownOn) {
          newer.oldValue = write.oldValue
          newer.oldLinkSummaries = write.oldLinkSummaries
        }
      } else {
        if (row) row.data[fieldId] = write.oldValue
        if (rowsStillBound) {
          const live = rows.value.find((r) => r.id === recordId)
          if (write.shownOn === live) {
            if (live) live.data[fieldId] = write.oldValue
            setLinkSummaries(recordId, fieldId, write.oldLinkSummaries)
          }
        }
      }
      // An undo or redo that was not applied stops those of its cell still waiting: they no longer follow from what
      // the cell holds. They are not sent, nor shown any more.
      const refused = replay && !replay.cancelled
      if (refused) {
        for (const queued of turns.waiting) {
          if (queued.replay && queued.fieldId === fieldId) queued.replay.cancelled = true
        }
      }
      if (rowsStillBound) {
        showWaiting()
        if (!replay) lastBatchId.value = null
      }
      if (replay) {
        // No conflict to retry (the retry would write over what the server refused to), and nothing in `error`, which
        // is the saves'. The user is told, the steps of the cell leave the history, and the row shows what the server
        // holds. One stopped behind another says nothing: that one did.
        if (refused) {
          if (replay.historyId === historyId) dropHistorySteps({ cells: [replay.edit] })
          if (rowsStillBound || e?.code === 'SESSION_CHANGED') {
            opts.onHistoryReplayFailed?.(e?.code === 'SESSION_CHANGED' ? e.message
              : fallback(e?.code === 'VERSION_CONFLICT' ? 'grid.errorReplayChangedElsewhere' : 'grid.errorReplayNotDone'))
          }
          await reloadRecord()
        }
        return null
      }
      // After a move, only when the record is in the rows shown: after a move to another view of the sheet it usually
      // is, and the banner's retry works. After a move to another sheet it is not, once that sheet's rows have landed
      // (before that the old sheet's rows are still shown, and the conflict is raised there).
      if (rowsStillBound && sameGridWriteIdentity(writeIdentity, rowsIdentity)
        && e?.code === 'VERSION_CONFLICT' && (contextId === rangeContextId || rows.value.some((r) => r.id === recordId))) {
        conflict.value = {
          recordId,
          fieldId,
          attemptedValue: value,
          message: e.message ?? fallback('grid.errorCellUpdatedElsewhere'),
          serverVersion: typeof e.serverVersion === 'number' ? e.serverVersion : undefined,
          previousLinkSummaries: write.oldLinkSummaries,
          nextLinkSummaries,
        }
      }
      if (rowsStillBound || e?.code === 'SESSION_CHANGED') error.value = e.message ?? fallback('grid.errorPatchCell')
      // PR-B2 (§1.3): additive — return status/code/fieldErrors for THIS call's routing decision.
      return {
        recordId,
        fieldId,
        attemptedValue: value,
        status: typeof e?.status === 'number' ? e.status : undefined,
        code: typeof e?.code === 'string' ? e.code : undefined,
        message: e?.message ?? fallback('grid.errorPatchCell'),
        fieldErrors: e?.fieldErrors && typeof e.fieldErrors === 'object' ? { ...(e.fieldErrors as Record<string, string>) } : undefined,
      }
    } finally {
      activeGridWrites--
      if (!replay) pendingCellPatches.value--
      const next = turns.waiting.shift()
      if (next) next.wake('send')
      else if (recordWriteQueues.get(recordId) === turns) recordWriteQueues.delete(recordId)
    }
    return null
  }

  // A save of one cell (see `writeCell`; only undo and redo name a history step).
  function patchCell(recordId: string, fieldId: string, value: unknown, version: number, options?: Parameters<typeof writeCell>[4]) {
    return writeCell(recordId, fieldId, value, version, options)
  }

  // --- Undo / Redo ---

  // The version a record reached through this history's own accepted writes, from one of its versions on.
  function ownTip(recordId: string, version: number) {
    const own = ownVersions.get(recordId)
    for (let next = own?.get(version); next !== undefined && next > version; next = own?.get(version)) version = next
    return version
  }

  // Whether the record's history shows that nobody else wrote the cell from one version to another: every version in
  // between is one of this history's own writes, or updates the history lists that do not name the field. What it
  // does not show (a version with no entry such as a lock, a delete, more entries than one page) counts as written.
  async function cellUntouchedSince(sheetId: string | undefined, recordId: string, fieldId: string, from: number, to: number) {
    if (!sheetId || to <= from) return false
    const listed = await client.listRecordHistory(sheetId, recordId, { limit: 100 })
    const own = new Set(ownVersions.get(recordId)?.values())
    for (let version = from + 1; version <= to; version++) {
      if (own.has(version)) continue
      const entries = listed.filter((item) => item.version === version)
      if (!entries.length || entries.some((entry) => entry.action !== 'update' || entry.changedFieldIds.includes(fieldId))) return false
    }
    return true
  }

  // Walk outwards from the cursor. Losing an atomic step affects its other cells
  // only farther along that stack. An unapplied redo cannot invalidate an earlier undo.
  function dropHistorySteps(reason: { cells: CellEdit[]; redoOnly?: boolean } | { deniedRecordId: string }) {
    const key = (cell: CellEdit) => JSON.stringify([cell.recordId, cell.fieldId])
    const removed = new Set<number>()
    function scan(start: number, step: 1 | -1) {
      const affected = new Set('cells' in reason ? reason.cells.map(key) : [])
      const matches = (cell: CellEdit) => ('deniedRecordId' in reason && cell.recordId === reason.deniedRecordId)
        || affected.has(key(cell))
      for (let i = start; i >= 0 && i < editHistory.value.length; i += step) {
        const edit = editHistory.value[i]
        if (!matches(edit) && !edit.additionalCells?.some(matches)) continue
        removed.add(i)
        affected.add(key(edit))
        edit.additionalCells?.forEach(cell => affected.add(key(cell)))
      }
    }
    if (!('cells' in reason && reason.redoOnly)) scan(historyIndex.value, -1)
    const applied = removed.size
    scan(historyIndex.value + 1, 1)
    if (!removed.size) return
    editHistory.value = editHistory.value.filter((_, index) => !removed.has(index))
    historyIndex.value -= applied
  }

  function fillReplayAccess(fieldId: string, refreshed?: MetaFieldPermission) {
    const allowed = opts.canReplayFill?.(fieldId)
    if (allowed === null) return 'pending'
    const permission = fieldPermissions.value[fieldId]
    if (permission?.readOnly || refreshed?.readOnly) return 'denied'
    if (hiddenFieldIds.value.includes(fieldId)) return 'hidden'
    if (hiddenWhenLoaded.has(fieldId) && permission?.visible === false) return 'pending'
    return allowed === false || permission?.visible === false || refreshed?.visible === false ? 'denied' : 'available'
  }

  async function replayFill(edit: GridEdit, index: number, direction: 'undo' | 'redo') {
    const epoch = opts.sessionEpoch?.value
    const identity = readGridWriteIdentity()
    const contextId = rangeContextId
    const loadId = latestLoadRequestId
    const history = historyId
    const sameContext = () => contextId === rangeContextId && history === historyId && loadId === latestLoadRequestId
      && opts.sessionEpoch?.value === epoch && isWriteIdentityCurrent(identity)
    const current = () => editHistory.value[index] === edit && sameContext()
    const cells = [edit, ...edit.additionalCells!]
    const changes = cells.map(cell => ({
      recordId: cell.recordId, fieldId: cell.fieldId, value: direction === 'undo' ? cell.oldValue : cell.newValue,
      expectedVersion: ownTip(cell.recordId, cell.version),
    }))
    const onConflict = async (error: unknown) => {
      const changed = error instanceof FillReplayConflict ? error.message === 'RANGE_STALE'
        : (error as { code?: string } | null)?.code === 'VERSION_CONFLICT'
      const ids = [...new Set(cells.map(cell => cell.recordId))]
      let retired = false
      const invalid = new Set<CellEdit>()
      const retire = () => {
        if (!current()) return
        retired = true
        // The whole batch and dependent redos go together. A failed redo
        // never applied its values, so earlier edits need separate evidence.
        dropHistorySteps({ cells, redoOnly: direction === 'redo' })
        for (const id of ids) {
          if (resolveRowActions(id)?.canEdit === false) dropHistorySteps({ deniedRecordId: id })
        }
        opts.onHistoryReplayFailed?.(fallback(changed ? 'grid.errorReplayChangedElsewhere' : 'grid.errorReplayNotDone'))
      }
      function inspect(record: MetaRecord, permissions?: Record<string, MetaFieldPermission>) {
        let conflict = !!record.locked
        changes.forEach(({ recordId, fieldId, expectedVersion }, i) => {
          if (recordId !== record.id || record.version < expectedVersion) return
          const value = record.data[fieldId]
          const mismatched = direction === 'undo' ? value !== cells[i].newValue : !isBulkFillEmpty(value)
          if (record.locked || mismatched || fillReplayAccess(fieldId, permissions?.[fieldId]) === 'denied') {
            invalid.add(cells[i])
            conflict = true
          }
          // A newer version alone invalidates the batch, not every earlier edit in that row.
          if (record.version > expectedVersion) conflict = true
        })
        return conflict
      }
      if (direction === 'redo') {
        const affected = new Set(ids)
        for (const row of rows.value) if (affected.has(row.id)) inspect(row)
        for (const cell of cells) if (fillReplayAccess(cell.fieldId) === 'denied') invalid.add(cell)
      }
      // A page or search can hide a still-editable row. A successful read-back
      // can also confirm a lock or a change to an off-page cell.
      if (!(error instanceof FillReplayConflict && error.message === 'RANGE_OFF_PAGE')) retire()
      await refreshRangeRecords(ids, sameContext, {
        onReplayRead(record, permissions) {
          if (!record || inspect(record, permissions)) retire()
        },
      })
      if (direction === 'redo' && retired && sameContext() && invalid.size) {
        dropHistorySteps({ cells: [...invalid] })
      }
    }
    try {
      await patchRange(changes, { mode: direction, current, cells, onConflict })
      if (current()) historyIndex.value = direction === 'undo' ? index - 1 : index
    } catch (error) {
      if (current()) opts.onHistoryReplayFailed?.(fillHistoryLabel(
        error instanceof Error && error.message === 'RANGE_HIDDEN' ? 'replayHidden' : 'replayFailed', isZh.value,
      ))
    }
  }

  // An undo or redo. What it depends on is settled at the press, before anything is awaited: the session it was
  // pressed in, the history it belongs to and its entry (a later edit, or a move to another sheet, cannot hand it
  // another one). It then takes its record's turn like a save (see `writeCell`), from the version its entry holds:
  // the server takes it only while nobody else has written the record since. A step that is not applied is reported
  // (`onHistoryReplayFailed`).
  function replayStep(direction: 'undo' | 'redo') {
    if (rangePending || pendingCellPatches.value > 0 || opts.holdsHistory?.() || !(direction === 'undo' ? canUndo : canRedo).value) return
    const index = direction === 'undo' ? historyIndex.value : historyIndex.value + 1
    const edit = editHistory.value[index]
    try {
      captureWriteGuard()()
    } catch (e: any) {
      return void opts.onHistoryReplayFailed?.(e.message)
    }
    if (edit.additionalCells) return replayFill(edit, index, direction)
    if (resolveRowActions(edit.recordId)?.canEdit === false) {
      rejectRowEdit()
      return void opts.onHistoryReplayFailed?.(fallback('grid.errorEditRowBlocked'))
    }
    // 人工补充行 B3 (ADR §3.4, N12): undo / redo use the SAME route as the edit. An entry written through
    // PATCH …/manual-fields whose cell can no longer take that route (the block changed, the row is no longer a manual
    // row, the column is no longer writable for this actor) is never replayed to /patch, which would answer 403 on
    // the locked column: the step is refused, with the cell's other steps.
    if (edit.route === 'manual' && !opts.resolveManualCellWrite?.(edit.recordId, edit.fieldId)) {
      dropHistorySteps({ cells: [edit] })
      return void opts.onHistoryReplayFailed?.(fallback('grid.errorReplayNotDone'))
    }
    historyIndex.value = direction === 'undo' ? index - 1 : index
    const { recordId, fieldId } = edit
    const value = direction === 'undo' ? edit.oldValue : edit.newValue
    return writeCell(recordId, fieldId, value, edit.version, {
      nextLinkSummaries: direction === 'undo' ? edit.oldLinkSummaries : edit.newLinkSummaries,
      onCommitted: (version) => opts.onHistoryReplayStored?.(recordId, fieldId, value, version),
    }, { edit, historyId })
  }

  async function undo() {
    await replayStep('undo')
  }

  async function redo() {
    await replayStep('redo')
  }

  async function bulkPatch(args: {
    fieldId: string
    value: unknown
    recordIds: string[]
    /** Dialog writes keep the opening versions, including on retry. */
    expectedVersions?: ReadonlyMap<string, number>
  }): Promise<{ updated: string[]; failed: Array<{ recordId: string; reason: string }> }> {
    const generation = rowsGeneration
    const contextId = rangeContextId
    const offset = page.value.offset
    const checkSession = captureWriteGuard()
    if (rangePending) throw new Error('RANGE_BUSY')
    const type = fields.value.find(field => field.id === args.fieldId)?.type
    const live = new Map(rows.value.map(row => [row.id, row.version]))
    const changes: CellChange[] = []
    const failed: Array<{ recordId: string; reason: string }> = []
    for (const recordId of new Set(args.recordIds)) {
      const shown = live.get(recordId)
      // Only an unbroken chain of our own acknowledged saves can advance the snapshot.
      // A realtime replacement never contributes to ownVersions. A stale reload may
      // have dropped even our own changes, in which case the row needs refreshing.
      const version = (args.expectedVersions ?? live).get(recordId)
      const expectedVersion = args.expectedVersions && version != null ? ownTip(recordId, version) : version
      if (shown == null || expectedVersion == null || !Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || shown < expectedVersion) {
        failed.push({ recordId, reason: fallback('grid.errorRecordVersionUnavailable') })
        continue
      }
      if (recordWriteQueues.has(recordId)) {
        failed.push({ recordId, reason: bulkFailureReason('RANGE_BUSY', isZh.value) })
        continue
      }
      const value = args.value !== null ? args.value : type === 'select' ? ''
        : type === 'multiSelect' || type === 'person' ? [] : null
      changes.push({ recordId, fieldId: args.fieldId, value, expectedVersion })
    }
    if (!changes.length) return { updated: [], failed }

    activeGridWrites++
    try {
      checkSession()
      const result = await client.patchRecords({
        sheetId: opts.sheetId.value || undefined,
        viewId: opts.viewId.value || undefined,
        partialSuccess: true,
        changes,
      })
      if (generation === rowsGeneration && contextId === rangeContextId && offset === page.value.offset) {
        applyBulkPatchResult(result, changes)
        lastBatchId.value = result.batchId ?? null
      }
      const updated = new Set((result.updated ?? []).map(item => item.recordId))
      const failures = new Map(result.failed?.map(item => [item.recordId, item]))
      for (const { recordId } of changes) {
        const failure = failures.get(recordId)
        if (!updated.has(recordId)) failed.push({ recordId, reason: bulkFailureReason(failure?.code, isZh.value, failure?.message) })
      }
      return { updated: [...updated], failed }
    } finally {
      activeGridWrites--
    }
  }

  // /patch can echo just computed fields. Merge the submitted cells for successful rows first,
  // then prefer server values. Never apply an older answer over a newer realtime row.
  function applyBulkPatchResult(result: PatchResult, changes: CellChange[]) {
    const live = new Map(rows.value.map(row => [row.id, row.version]))
    const updated = (result.updated ?? []).filter(item => live.has(item.recordId) && live.get(item.recordId)! <= item.version)
    const applicable = new Set(updated.map(item => item.recordId))
    const data = new Map<string, Record<string, unknown>>()
    for (const change of changes) if (applicable.has(change.recordId)) data.set(change.recordId, { ...data.get(change.recordId), [change.fieldId]: change.value })
    for (const row of result.records ?? []) if (applicable.has(row.recordId)) data.set(row.recordId, { ...data.get(row.recordId), ...row.data })
    const filterSummaries = <T>(summaries: Record<string, T> | undefined) => summaries
      ? Object.fromEntries(Object.entries(summaries).filter(([id]) => applicable.has(id))) : undefined
    applyPatchResult({ ...result, updated, records: [...data].map(([recordId, values]) => ({ recordId, data: values })),
      linkSummaries: filterSummaries(result.linkSummaries), attachmentSummaries: filterSummaries(result.attachmentSummaries) })
    return applicable
  }

  // Commit exactly the previewed cells/versions; the existing API writes all columns of each row atomically.
  async function patchBulkChanges(changes: CellChange[]) {
    const checkSession = captureWriteGuard()
    if (rangePending || activeGridWrites) throw new Error('RANGE_BUSY')
    const sheetId = opts.sheetId.value
    const viewId = opts.viewId.value
    const loadRequestId = latestLoadRequestId
    const contextId = rangeContextId
    if (!sheetId || !changes.length || changes.length > 10000) throw new Error('BULK_INVALID')
    const seen = new Set<string>()
    const versions = new Map<string, number>()
    const captured = changes.map(change => {
      const key = JSON.stringify([change.recordId, change.fieldId])
      if (seen.has(key) || !Number.isSafeInteger(change.expectedVersion) || change.expectedVersion! < 0
        || (versions.has(change.recordId) && versions.get(change.recordId) !== change.expectedVersion)) throw new Error('BULK_INVALID')
      seen.add(key)
      versions.set(change.recordId, change.expectedVersion!)
      return { ...change, value: cloneRangeValue(change.value) }
    })
    activeGridWrites++
    try {
      checkSession()
      const result = await client.patchRecords({ sheetId, viewId: viewId || undefined, partialSuccess: true, changes: captured })
      checkSession()
      const statuses = new Set<string>()
      for (const item of result.updated ?? []) {
        if (!versions.has(item.recordId) || statuses.has(item.recordId) || !Number.isSafeInteger(item.version)
          || item.version <= versions.get(item.recordId)!) throw new Error('BULK_INVALID_RESPONSE')
        statuses.add(item.recordId)
      }
      for (const item of result.failed ?? []) {
        if (!versions.has(item.recordId) || statuses.has(item.recordId)) throw new Error('BULK_INVALID_RESPONSE')
        statuses.add(item.recordId)
      }
      const updated = [...new Set((result.updated ?? []).map(item => item.recordId))]
      const failed = (result.failed ?? []).map(item => ({ recordId: item.recordId, reason: item.message || item.code || fallback('grid.errorPatchFailed') }))
      for (const recordId of versions.keys()) {
        if (!updated.includes(recordId) && !failed.some(item => item.recordId === recordId)) failed.push({ recordId, reason: fallback('grid.errorPatchFailed') })
      }
      const sameContext = () => opts.sheetId.value === sheetId && opts.viewId.value === viewId && latestLoadRequestId === loadRequestId && rangeContextId === contextId
      let refreshRequired = false
      if (sameContext()) {
        const applicable = applyBulkPatchResult(result, captured)
        lastBatchId.value = result.batchId ?? null
        if (updated.length) clearEditHistory()
        const personFields = new Set(fields.value.filter(field => field.type === 'person').map(field => field.id))
        const refreshIds = [...new Set(captured.filter(cell => applicable.has(cell.recordId) && personFields.has(cell.fieldId)).map(cell => cell.recordId))]
        for (let offset = 0; offset < refreshIds.length && sameContext(); offset += 4) {
          await Promise.all(refreshIds.slice(offset, offset + 4).map(async recordId => {
            try {
              const context = await client.getRecord(recordId, { sheetId, viewId: viewId || undefined })
              checkSession()
              if (!sameContext()) return
              const current = rows.value.find(row => row.id === recordId)
              if (context.record.id !== recordId || !Number.isSafeInteger(context.record.version)) throw new Error('BULK_INVALID_RESPONSE')
              if (current && current.version <= context.record.version) {
                rows.value = rows.value.map(row => row.id === recordId ? context.record : row)
                replaceRecordPersonSummaries(recordId, context.personSummaries)
                replaceRecordLinkSummaries(recordId, context.linkSummaries)
                replaceRecordAttachmentSummaries(recordId, context.attachmentSummaries)
              }
            } catch { refreshRequired = true }
          }))
        }
      }
      return { updated, failed, ...(refreshRequired ? { refreshRequired: true } : {}) }
    } finally { activeGridWrites-- }
  }

  const isMap = (value: unknown): value is Record<string, unknown> =>
    value !== null && typeof value === 'object' && !Array.isArray(value)

  // Read back only the affected rows. After a commit the row must include at least
  // its acknowledged revision. After a refused replay there is no such revision.
  async function refreshRangeRecords(
    ids: string[],
    sameContext: () => boolean,
    { committed, onReplayRead }: {
      committed?: Map<string, number>
      onReplayRead?: (row: MetaRecord | null, permissions?: Record<string, MetaFieldPermission>) => void
    },
  ) {
    const sheetId = opts.sheetId.value
    const viewId = opts.viewId.value
    let next = 0
    let refreshFailed = false
    await Promise.all(Array.from({ length: Math.min(4, ids.length) }, async () => {
      while (next < ids.length && sameContext()) {
        const recordId = ids[next++]
        try {
          const context = await client.getRecord(recordId, { sheetId, viewId })
          if (!sameContext()) return
          const record = context.record
          if (!record || record.id !== recordId || !Number.isSafeInteger(record.version)
            || record.version < (committed?.get(recordId) ?? 0) || !isMap(record.data)) {
            throw new Error('RANGE_REFRESH_REQUIRED')
          }
          const live = rows.value.find(row => row.id === recordId)
          if (live && live.version <= record.version) {
            // Include the server's lock/unlock metadata.
            rows.value = rows.value.map(row => row.id === recordId ? { ...record, data: { ...record.data } } : row)
            if (onReplayRead && context.rowActions) rowActionOverrides.value[recordId] = context.rowActions
            replaceRecordLinkSummaries(recordId, context.linkSummaries)
            replaceRecordPersonSummaries(recordId, context.personSummaries)
            replaceRecordAttachmentSummaries(recordId, context.attachmentSummaries)
          }
          if (onReplayRead && (!live || live.version <= record.version)) {
            if (context.rowActions?.canEdit === false) {
              onReplayRead(null)
              dropHistorySteps({ deniedRecordId: recordId })
            } else onReplayRead(record, context.fieldPermissions)
          }
        } catch (error) {
          refreshFailed = true
          const failure = error as { status?: number; code?: string } | null
          if (onReplayRead && sameContext() && ((failure?.status === 403 && failure.code === 'FORBIDDEN')
            || (failure?.status === 404 && (failure.code === 'NOT_FOUND' || failure.code === 'SHEET_DELETED')))) {
            onReplayRead(null)
            discardDeniedRecord(recordId)
          }
        }
      }
    }))
    if (committed && refreshFailed && sameContext()) throw new Error('RANGE_REFRESH_REQUIRED')
  }

  async function patchRange(changes: RangeChange[], batch?: FillBatch): Promise<PatchResult> {
    const writeIdentity = readGridWriteIdentity()
    const checkSession = captureWriteGuard(writeIdentity)
    if (rangePending || activeGridWrites) throw new Error('RANGE_BUSY')
    rangePending = true
    try {
      const sheetId = opts.sheetId.value
      const viewId = opts.viewId.value
      const loadRequestId = latestLoadRequestId
      const contextId = rangeContextId
      if (!sheetId || !viewId || !changes.length || changes.length > 1000) {
        throw new Error('RANGE_INVALID')
      }
      if (loading.value || loadedRangeContextId !== contextId) throw new Error('RANGE_STALE')
      const rowsById = new Map(rows.value.map((row) => [row.id, row]))
      const fieldsById = new Map(fields.value.map((field) => [field.id, field]))
      const visibleIds = new Set(visibleFields.value.map((field) => field.id))
      const seen = new Set<string>()
      const edits: CellEdit[] = []
      const replay = batch && batch.mode !== 'fill' ? batch : undefined
      const CellError = replay ? FillReplayConflict : Error
      let offPage = false
      let hidden = false
      const capturedChanges = changes.map((change, index) => {
        const { recordId, fieldId, value, expectedVersion } = change
        const row = rowsById.get(recordId)
        const field = fieldsById.get(fieldId)
        const cell = JSON.stringify([recordId, fieldId])
        if (replay) {
          const access = fillReplayAccess(fieldId)
          if (access === 'pending') throw new Error('RANGE_STALE')
          // Field grants apply across pages, even when this row needs a read-back.
          if (access === 'denied') throw new FillReplayConflict('RANGE_READ_ONLY')
          if (access === 'hidden') {
            hidden = true
            return change // Another field in this batch may already be denied.
          }
          if (!row) {
            offPage = true
            return change // Still check for definite conflicts in the other rows.
          }
        }
        if (!row || !field || seen.has(cell)) throw new CellError('RANGE_INVALID')
        seen.add(cell)
        if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 0 || row.version !== expectedVersion) {
          throw new CellError('RANGE_STALE')
        }
        if (row.locked === true || resolveRowActions(recordId)?.canEdit === false
          || viewPermission.value?.canAccess === false || !visibleIds.has(fieldId)
          || fieldPermissions.value[fieldId]?.readOnly === true || isFieldAlwaysReadOnly(field)
          || !isRangeWritableFieldType(field.type)) {
          throw new CellError('RANGE_READ_ONLY')
        }
        if (batch) {
          if (isFieldHumanWriteLocked(field) || !['string', 'number', 'select'].includes(field.type)) {
            throw new CellError('RANGE_READ_ONLY')
          }
          // Explicit denials were handled above. Missing grants block the write but leave history intact.
          if (resolveRowActions(recordId)?.canEdit !== true || fieldPermissions.value[fieldId]?.readOnly !== false) {
            throw new Error('RANGE_READ_ONLY')
          }
          const before = row.data[fieldId]
          if (batch.mode === 'undo' ? before !== batch.cells[index].newValue : !isBulkFillEmpty(before)) {
            throw new CellError('RANGE_STALE')
          }
          // Like single-cell undo, explicitly clear absent cells and use the select codec's empty value.
          if (batch.mode === 'fill') edits.push({
            recordId, fieldId, oldValue: before ?? (field.type === 'select' ? '' : null), newValue: value, version: expectedVersion,
          })
        }
        return { recordId, fieldId, value: cloneRangeValue(value), expectedVersion }
      })
      checkSession()
      if (hidden) throw new Error('RANGE_HIDDEN')
      if (offPage) throw new FillReplayConflict('RANGE_OFF_PAGE')
      const assertCurrent = () => {
        if (!batch?.current() || !isWriteIdentityCurrent(writeIdentity) || contextId !== rangeContextId
          || latestLoadRequestId !== loadRequestId) throw new Error('RANGE_STALE')
      }
      const input = { sheetId, viewId, partialSuccess: false, changes: capturedChanges }
      if (batch) assertCurrent()
      const result = batch ? await client.patchRecords(input, assertCurrent) : await client.patchRecords(input)
      if (batch) assertCurrent()
      const expectedVersions = new Map(capturedChanges.map(change => [change.recordId, change.expectedVersion]))
      const updatedIds = new Set<string>()
      const echoIds = new Set<string>()
      if (!isMap(result) || !Array.isArray(result.updated)
        || result.updated.length !== expectedVersions.size
        || (result.failed !== undefined && (!Array.isArray(result.failed) || result.failed.length > 0))
        || (result.batchId !== undefined && typeof result.batchId !== 'string')
        || result.updated.some(update => {
          if (!isMap(update) || !expectedVersions.has(update.recordId) || updatedIds.has(update.recordId)
            || !Number.isSafeInteger(update.version) || update.version <= expectedVersions.get(update.recordId)!) return true
          updatedIds.add(update.recordId)
          return false
        })
        || (result.records !== undefined && (!Array.isArray(result.records) || result.records.some(record => {
          if (!isMap(record) || typeof record.recordId !== 'string' || !isMap(record.data) || echoIds.has(record.recordId)) return true
          echoIds.add(record.recordId)
          return false
        })))
        || [result.linkSummaries, result.attachmentSummaries].some(summaries => summaries !== undefined
          && (!isMap(summaries) || Object.values(summaries).some(fieldMap => !isMap(fieldMap)
            || Object.values(fieldMap).some(value => !Array.isArray(value)))))) {
        throw new Error('RANGE_INVALID')
      }
      // A committed batch can outlive its submitter or the rows it targeted.
      const sameContext = () => opts.sheetId.value === sheetId && opts.viewId.value === viewId
        && latestLoadRequestId === loadRequestId && rangeContextId === contextId
        && isWriteIdentityCurrent(writeIdentity)
      if (sameContext()) {
        // Realtime may already have installed a newer revision for part of this batch.
        const liveVersions = new Map(rows.value.map(row => [row.id, row.version]))
        const superseded = new Set((result.updated ?? [])
          .filter(update => !liveVersions.has(update.recordId) || liveVersions.get(update.recordId)! > update.version)
          .map(update => update.recordId))
        // The API acknowledges primitive writes by version; optional echoes contain computed/canonical data.
        const committedData = new Map<string, Record<string, unknown>>()
        for (const change of capturedChanges) {
          let value = change.value
          // Range dateTime inputs are epoch milliseconds or explicitly zoned text; storage is UTC ISO.
          if (fieldsById.get(change.fieldId)?.type === 'dateTime'
            && (typeof value === 'number' || (typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(value)))) {
            value = new Date(value).toISOString()
          }
          committedData.set(change.recordId, { ...committedData.get(change.recordId), [change.fieldId]: value })
        }
        for (const record of result.records ?? []) {
          if (updatedIds.has(record.recordId)) {
            committedData.set(record.recordId, { ...committedData.get(record.recordId), ...record.data })
          }
        }
        applyPatchResult({
          ...result,
          updated: (result.updated ?? []).filter(update => !superseded.has(update.recordId)),
          records: [...committedData].filter(([recordId]) => !superseded.has(recordId))
            .map(([recordId, data]) => ({ recordId, data })),
          linkSummaries: result.linkSummaries && Object.fromEntries(
            Object.entries(result.linkSummaries).filter(([recordId]) => updatedIds.has(recordId) && !superseded.has(recordId)),
          ),
          attachmentSummaries: result.attachmentSummaries && Object.fromEntries(
            Object.entries(result.attachmentSummaries).filter(([recordId]) => updatedIds.has(recordId) && !superseded.has(recordId)),
          ),
        })
        lastBatchId.value = result.batchId ?? null
        if (batch) {
          // Follow only a contiguous chain of this user's accepted revisions, as for single-cell edits.
          for (const { recordId, version } of result.updated) {
            const before = expectedVersions.get(recordId)!
            if (version === before + 1) ownVersions.set(recordId, (ownVersions.get(recordId) ?? new Map<number, number>()).set(before, version))
          }
          if (batch.mode === 'fill') {
            const versions = new Map(result.updated.map(update => [update.recordId, update.version]))
            for (const edit of edits) {
              edit.version = versions.get(edit.recordId)!
              edit.newValue = committedData.get(edit.recordId)![edit.fieldId]
            }
            const [first, ...additionalCells] = edits
            editHistory.value = [...editHistory.value.slice(0, historyIndex.value + 1), { ...first, additionalCells }]
            historyIndex.value = editHistory.value.length - 1
          }
          return result
        }
        clearEditHistory()
        // Extended types can be normalized server-side and people need directory-backed display names.
        // Read only affected records, with bounded concurrency; never reload or replace another view.
        const scalarTypes = new Set(['string', 'number', 'boolean', 'date', 'dateTime', 'select'])
        const refreshIds = [...new Set(capturedChanges.filter(change =>
          !superseded.has(change.recordId) && !scalarTypes.has(fieldsById.get(change.fieldId)!.type),
        ).map(change => change.recordId))]
        if (refreshIds.length) {
          await refreshRangeRecords(refreshIds, sameContext, { committed: new Map(result.updated.map(row => [row.recordId, row.version])) })
        }
      }
      return result
    } catch (error) {
      // Keep the range write guard until the failed step is retired and the rows are fresh.
      if (batch && batch.mode !== 'fill' && batch.current() && isFillReplayConflict(error)) {
        await batch.onConflict(error)
      }
      throw error
    } finally {
      rangePending = false
    }
  }

  // An answer without what it says of one record: the row shown was loaded from a newer version than the answer's.
  function withoutRecord(result: PatchResult, recordId: string): PatchResult {
    const others = <T>(byRecord?: Record<string, T>) => byRecord
      && Object.fromEntries(Object.entries(byRecord).filter(([id]) => id !== recordId))
    return {
      ...result,
      updated: (result.updated ?? []).filter((update) => update.recordId !== recordId),
      records: (result.records ?? []).filter((record) => record.recordId !== recordId),
      linkSummaries: others(result.linkSummaries),
      attachmentSummaries: others(result.attachmentSummaries),
    }
  }

  // A partial answer cannot account for changes in skipped versions. Keep the
  // older version for comparisons until the whole row is read again.
  function partialRecordVersion(current: number, version?: number) {
    return typeof version === 'number' && version <= current + 1 ? version : current
  }

  function applyPatchResult(result?: PatchResult) {
    if (!result) return
    for (const update of result.updated ?? []) {
      const row = rows.value.find((record) => record.id === update.recordId)
      if (row) row.version = partialRecordVersion(row.version, update.version)
    }
    for (const record of result.records ?? []) {
      const row = rows.value.find((item) => item.id === record.recordId)
      if (row) row.data = { ...row.data, ...record.data }
    }
    if (result.linkSummaries) {
      for (const [recordId, fieldMap] of Object.entries(result.linkSummaries)) {
        for (const [fieldId, summaries] of Object.entries(fieldMap)) {
          setLinkSummaries(recordId, fieldId, summaries)
        }
      }
    }
    if (result.attachmentSummaries) {
      for (const [recordId, fieldMap] of Object.entries(result.attachmentSummaries)) {
        for (const [fieldId, summaries] of Object.entries(fieldMap)) {
          setAttachmentSummaries(recordId, fieldId, summaries)
        }
      }
    }
  }

  function clearEditHistory() {
    editHistory.value = []
    historyIndex.value = -1
    ownVersions.clear()
    historyId++
  }

  function dismissConflict() {
    conflict.value = null
  }

  // The retry answers for itself (`ConflictRetryResult`): it decides from what its own `patchCell` returned, not from
  // `conflict` / `error` read after the await. Those are shared: an older write of the record that fails while the
  // retry waits its turn sets `error`, and a newer write clears both.
  async function retryConflict(): Promise<ConflictRetryResult> {
    const checkSession = captureWriteGuard()
    const pending = conflict.value
    if (!pending) return false

    try {
      checkSession()
    } catch (e) {
      return e as Error & { code: string }
    }

    let row = rows.value.find((record) => record.id === pending.recordId)
    const needsReload = !row || (typeof pending.serverVersion === 'number' && row.version !== pending.serverVersion)
    if (needsReload) {
      await reloadCurrentPage()
      row = rows.value.find((record) => record.id === pending.recordId)
    }
    try {
      checkSession()
    } catch (e) {
      return e as Error & { code: string }
    }
    if (!row) {
      const message = fallback('grid.errorRecordVersionUnavailable')
      error.value = message
      return { message }
    }

    const pendingConflict = pending
    conflict.value = null
    const write = patchCell(row.id, pending.fieldId, pending.attemptedValue, row.version, {
      previousLinkSummaries: pendingConflict.previousLinkSummaries,
      nextLinkSummaries: pendingConflict.nextLinkSummaries,
    })
    // patchCell's local row-action refusal sets `error` before the call returns (and returns no failure).
    const refusedLocally = error.value
    const failure = await write
    if (failure === CELL_WRITE_SUPERSEDED) return false
    if (failure) return failure
    if (refusedLocally) return { message: refusedLocally }
    return true
  }

  function setLinkSummaries(recordId: string, fieldId: string, summaries?: LinkedRecordSummary[]) {
    const currentRecordMap = linkSummaries.value[recordId] ?? {}
    const nextRecordMap = { ...currentRecordMap }
    if (summaries && summaries.length > 0) nextRecordMap[fieldId] = summaries
    else delete nextRecordMap[fieldId]

    if (Object.keys(nextRecordMap).length === 0) {
      const next = { ...linkSummaries.value }
      delete next[recordId]
      linkSummaries.value = next
      return
    }

    linkSummaries.value = {
      ...linkSummaries.value,
      [recordId]: nextRecordMap,
    }
  }

  function setAttachmentSummaries(recordId: string, fieldId: string, summaries?: MetaAttachment[]) {
    const currentRecordMap = attachmentSummaries.value[recordId] ?? {}
    const nextRecordMap = { ...currentRecordMap }
    if (summaries && summaries.length > 0) nextRecordMap[fieldId] = summaries
    else delete nextRecordMap[fieldId]

    if (Object.keys(nextRecordMap).length === 0) {
      const next = { ...attachmentSummaries.value }
      delete next[recordId]
      attachmentSummaries.value = next
      return
    }

    attachmentSummaries.value = {
      ...attachmentSummaries.value,
      [recordId]: nextRecordMap,
    }
  }

  function replaceRecordLinkSummaries(recordId: string, summaries?: Record<string, LinkedRecordSummary[]>) {
    const normalized = summaries && Object.keys(summaries).length > 0 ? summaries : null
    if (!normalized) {
      const next = { ...linkSummaries.value }
      delete next[recordId]
      linkSummaries.value = next
      return
    }
    linkSummaries.value = {
      ...linkSummaries.value,
      [recordId]: normalized,
    }
  }

  function replaceRecordPersonSummaries(recordId: string, summaries?: Record<string, PersonSummary[]>) {
    const normalized = summaries && Object.keys(summaries).length > 0 ? summaries : null
    if (!normalized) {
      const next = { ...personSummaries.value }
      delete next[recordId]
      personSummaries.value = next
      return
    }
    personSummaries.value = {
      ...personSummaries.value,
      [recordId]: normalized,
    }
  }

  function replaceRecordAttachmentSummaries(recordId: string, summaries?: Record<string, MetaAttachment[]>) {
    const normalized = summaries && Object.keys(summaries).length > 0 ? summaries : null
    if (!normalized) {
      const next = { ...attachmentSummaries.value }
      delete next[recordId]
      attachmentSummaries.value = next
      return
    }
    attachmentSummaries.value = {
      ...attachmentSummaries.value,
      [recordId]: normalized,
    }
  }

  function mergeRemoteRecord(record: MetaRecord, options?: RemoteRecordMergeOptions): boolean {
    const index = rows.value.findIndex((row) => row.id === record.id)
    if (index < 0) return false
    const nextRows = [...rows.value]
    nextRows[index] = {
      ...nextRows[index],
      version: record.version,
      data: { ...record.data },
    }
    rows.value = nextRows
    replaceRecordLinkSummaries(record.id, options?.linkSummaries)
    replaceRecordPersonSummaries(record.id, options?.personSummaries)
    replaceRecordAttachmentSummaries(record.id, options?.attachmentSummaries)
    return true
  }

  function applyRemoteRecordPatch(recordId: string, options: RemoteRecordPatchOptions): boolean {
    const index = rows.value.findIndex((row) => row.id === recordId)
    if (index < 0) return false
    const nextRows = [...rows.value]
    const current = nextRows[index]
    nextRows[index] = {
      ...current,
      version: partialRecordVersion(current.version, options.version),
      data: {
        ...current.data,
        ...options.patch,
      },
    }
    rows.value = nextRows
    return true
  }

  function retireRecordWrites(recordId: string) {
    // A write already sent can still answer after the row or even its queue is replaced.
    const turns = recordWriteQueues.get(recordId)
    if (turns) {
      recordWriteQueues.delete(recordId)
      for (const queued of turns.waiting.splice(0)) queued.wake(CELL_WRITE_SUPERSEDED)
    }
  }

  function discardDeniedRecord(recordId: string) {
    retireRecordWrites(recordId)
    removeRemoteRecord(recordId)
    replaceRecordLinkSummaries(recordId)
    replaceRecordPersonSummaries(recordId)
    replaceRecordAttachmentSummaries(recordId)
    delete rowActionOverrides.value[recordId]
    dropHistorySteps({ deniedRecordId: recordId })
    if (conflict.value?.recordId === recordId) dismissConflict()
  }

  function removeRemoteRecord(recordId: string): boolean {
    const nextRows = rows.value.filter((row) => row.id !== recordId)
    if (nextRows.length === rows.value.length) return false
    rows.value = nextRows

    const nextLinkSummaries = { ...linkSummaries.value }
    delete nextLinkSummaries[recordId]
    linkSummaries.value = nextLinkSummaries

    const nextAttachmentSummaries = { ...attachmentSummaries.value }
    delete nextAttachmentSummaries[recordId]
    attachmentSummaries.value = nextAttachmentSummaries

    const nextTotal = Math.max(0, Number(page.value.total ?? nextRows.length) - 1)
    page.value = {
      ...page.value,
      total: nextTotal,
      hasMore: page.value.offset + nextRows.length < nextTotal,
    }
    return true
  }

  // --- Viewer filter (备料 「查看子件」 / 「查看所有使用位置」) ---
  // Set: replaces any previous viewer filter (the view's own filter stays as stored) and reloads from the first page.
  // Clear: drops it and reloads the page the grid was on before. Neither may cause a view-config write (review fix,
  // PR #6805): loadViewData flushes a sort/filter edit staged in the toolbar (not yet 应用) through persistSortFilter,
  // which would PATCH the shared view (or PUT the personal config) from a button that says it changes nothing. So a
  // staged edit is DISCARDED first, as on a view switch: the reload's syncFromView re-syncs the toolbar to the stored
  // view. Should that reload fail, the baseline stays "not known" and a later 应用 writes nothing until a load
  // re-establishes it — the existing fail-closed rule, not a gap. filterRules themselves are never written here.
  function setViewerFilter(state: ViewerFilterState): Promise<void> {
    if (!viewerFilter.value) offsetBeforeViewerFilter = page.value.offset
    viewerFilter.value = { label: state.label, conditions: state.conditions.map((c) => ({ ...c })) }
    page.value = { ...page.value, offset: 0 }
    if (sortFilterDirty.value) discardUnappliedSortFilterEdits()
    return loadViewData(0)
  }
  function clearViewerFilter(): Promise<void> {
    if (!viewerFilter.value) return Promise.resolve()
    viewerFilter.value = null
    const offset = offsetBeforeViewerFilter
    offsetBeforeViewerFilter = 0
    if (sortFilterDirty.value) discardUnappliedSortFilterEdits()
    return loadViewData(offset)
  }

  function resetManualRowsScope(enabled: boolean) {
    manualRowsOnly.value = enabled
    clearRowScope()
  }
  function clearRowScope() {
    // Reset the visible query immediately. A previous page or an append in flight belongs to the old scope.
    rows.value = []
    rowActionOverrides.value = {}
    page.value = { offset: 0, limit: pageSize.value, total: 0, hasMore: false }
  }

  function setManualRowsOnly(enabled: boolean): Promise<void> {
    if (enabled === manualRowsOnly.value || !opts.sheetId.value) return Promise.resolve()
    resetManualRowsScope(enabled)
    return loadViewData(0)
  }

  // --- Watch sheet/view changes ---

  watch(
    [opts.sheetId, opts.viewId, manualFilterResetCount, batchRows],
    ([sheetId, viewId], [previousSheetId, previousViewId]) => {
      if (sheetId === previousSheetId && viewId === previousViewId) {
        // A same-tick roundtrip only needs a read when it cleared manual-only mode, and so does another batch or none.
        // Keep this view's history.
        if (sortFilterDirty.value) discardUnappliedSortFilterEdits()
        if (sheetId) void loadViewData(0)
        return
      }
      // Drop the previous view's sort/filter when the view changes (客户反馈 2026-09-24 #5): until the load's
      // syncFromView lands — or forever, if the load fails — the toolbar and header arrows would otherwise show
      // the OLD view's rules. This watcher is pre-flush, so a caller that switches the view and calls
      // loadViewData in the same tick (onCreateView) runs BEFORE it; that path is covered by loadViewData's
      // sortFilterBaseline check, which is what actually keeps foreign/unknown state from being persisted.
      // The hidden columns / grouping / column order go too (#6075 round 2), and with them the right to write them.
      resetViewState()
      // A viewer filter belongs to the view it was set on: another view or sheet starts without it.
      viewerFilter.value = null
      offsetBeforeViewerFilter = 0
      clearEditHistory()
      dismissConflict()
      if (opts.sheetId.value) loadViewData(0)
    },
    { immediate: true },
  )

  return {
    // State
    fields, rows, linkSummaries, personSummaries, attachmentSummaries, fieldPermissions, viewPermission, viewPermissionViewId, capabilityOrigin, rowActions, rowActionOverrides, loading, error, loadError, conflict, lastBatchId, page, hiddenFieldIds, fieldOrder, visibleFields, readOnlyFieldIds,
    pendingCellWriteCount,
    // A1 infinite-scroll accumulation state
    loadingMore, accumulationCapped,
    sortRules, filterRules, filterConjunction, nestedFilterNodes, filterGroups, sortFilterDirty, filterInvalid, setFilterInvalid, appliedSortRules, appliedFilter,
    viewerFilter, viewerFilterParam, manualRowsOnly, batchRows, batchRowsTotal, batchRowsPartial,
    groupFieldId, groupFieldIds, groupField, groupFields,
    editHistory, historyIndex, canUndo, canRedo,
    searchQuery, rowsMatchQuery,
    // Computed
    currentPage, totalPages, canLoadMore, pageSize,
    // Methods
    captureWriteIdentity: readGridWriteIdentity, isRowsIdentity, isWriteIdentityCurrent,
    loadViewData, loadMore, syncFromView, reloadCurrentPage, goToPage,
    discardUnappliedSortFilterEdits, isViewStateLoadedFor,
    toggleFieldVisibility,
    addSortRule, removeSortRule,
    addFilterRule, updateFilterRule, removeFilterRule, clearFilters,
    addFilterGroup, updateFilterGroup, removeFilterGroup,
    applySortFilter,
    setViewerFilter, clearViewerFilter, setManualRowsOnly,
    createRecord, duplicateRecord, deleteRecord, patchCell, bulkPatch, patchBulkChanges, patchRange,
    // A3: exposed as the single echo-application seam for the AI shortcut
    // run adapter (useAiShortcut synthesizes a PatchResult and feeds it here).
    applyPatchResult,
    mergeRemoteRecord, applyRemoteRecordPatch, removeRemoteRecord, discardDeniedRecord,
    undo, redo, clearEditHistory, dismissConflict, retryConflict,
    setGroupField, setGroupFields, setPageSize,
    setSearchQuery, resolveRowActions,
  }
}

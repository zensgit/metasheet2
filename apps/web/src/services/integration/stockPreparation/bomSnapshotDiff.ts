// Stock Preparation MVP (#3751 — docs/development/stock-preparation-mvp-design-20260707.md)
// per-view service stub: BOM SNAPSHOT BATCH & DIFF (design §"Frontend MVP" view 2).
//
// NAMING: this surface uses 快照批次 / "snapshot batch" (`snapshotBatchId`) deliberately, to avoid
// colliding with the PLM view-state "snapshot" vocabulary and the k3WiseSetup "mapping" vocabulary.
//
// GET-only. Batch lists and comparisons expose counts, flags and internal handles.
// Separately authorized receipt and dispatch reads expose only their documented business fields.
// Neither feeds the comparison export.
import { buildQuerySuffix, parseIntegrationResponse, type IntegrationApiErrorFields, type IntegrationScope } from '../workbench'
import { readPrivatePage } from './privateRead'
import { planInstant } from './refreshChangePlan'

export type StockPreparationSnapshotBatchStatus = 'draft' | 'active' | 'superseded' | 'rejected'

export interface StockPreparationSnapshotBatchSummary {
  snapshotBatchId: string
  snapshotVersion: number
  snapshotStatus: StockPreparationSnapshotBatchStatus | string
  syncRunId: string | null
  lineCount: number
  createdAtPresent: boolean
  /**
   * Backend completeness flag (#4002): true when the multi-step persist path (batch row → lines →
   * run row) did not finish — zero lines OR no matching run row. Values-free boolean only.
   */
  incomplete: boolean
}

export interface StockPreparationSnapshotBatchListResult {
  projectId: string
  batchCount: number
  batches: StockPreparationSnapshotBatchSummary[]
}

export type StockPreparationProjectBatch = Pick<StockPreparationSnapshotBatchSummary, 'snapshotBatchId' | 'snapshotVersion'>

export interface StockPreparationProjectBatchPage {
  batches: StockPreparationProjectBatch[]
  page: { index: number; next: number | null }
}

export const STOCK_PREPARATION_BATCH_CHANGE_KINDS = ['added', 'removed', 'increased', 'decreased', 'specChanged'] as const
export const STOCK_PREPARATION_BATCH_DETAIL_KINDS = [...STOCK_PREPARATION_BATCH_CHANGE_KINDS,
  'unitChanged', 'positionChanged', 'levelChanged', 'parentChanged', 'versionChanged', 'materialChanged', 'nameChanged',
  'perLevelChanged', 'statusChanged', 'contentChanged'] as const
export type StockPreparationBatchChangeKind = typeof STOCK_PREPARATION_BATCH_DETAIL_KINDS[number]

export interface StockPreparationBatchChangeField {
  field: string
  before: string | number | null
  after: string | number | null
}

/** A material whose lines could not be compared for certain. `reason` is a code, never a value. */
export interface StockPreparationBatchReviewItem {
  componentCode: string | null
  componentName: string | null
  /** Tells parts with one drawing number apart. Null too when the server is older and does not send it. */
  specification?: string | null
  reason: string
  beforeLines: number
  afterLines: number
}

export interface StockPreparationSnapshotChanges extends StockPreparationProjectBatch {
  baseSnapshotVersion: number | null
  counts: Partial<Record<StockPreparationBatchChangeKind, number>>
  reviewCount: number
  /** Lines per field whose stored evidence cannot be compared. Absent, like `reviewItems`,
   * when the server is older and compared only additions, removals, quantities and specifications. */
  notCompared?: Record<string, number>
  reviewItems?: StockPreparationBatchReviewItem[]
  page: { index: number; count: number; next: number | null }
  rows: Array<{
    snapshotLineId: string
    componentCode: string | null
    componentName: string | null
    designUnit: string | null
    beforeQuantity: number | null
    afterQuantity: number | null
    beforeSpecification: string | null
    afterSpecification: string | null
    beforeUnit?: string | null
    afterUnit?: string | null
    fields?: StockPreparationBatchChangeField[]
    changes: StockPreparationBatchChangeKind[]
  }>
}

export interface StockPreparationSnapshotReceivedLines {
  snapshotBatchId: string
  snapshotVersion: number
  receivedCount: number
  page: { index: number; count: number; next: number | null }
  rows: Array<{
    snapshotLineId: string
    componentCode: string | null
    componentName: string | null
    specification: string | null
    sourceVersion?: string | null
    designUnit: string | null
    receivedQuantity: number | null
  }>
  protectedSpecReviews?: StockPreparationSnapshotProtectedSpecReview[]
  appliedSpecChanges?: StockPreparationSnapshotAppliedSpecChange[]
  appliedNameChanges?: StockPreparationSnapshotAppliedNameChange[]
  selectedDeferrals?: StockPreparationSnapshotDeferral[]
  standaloneDeferrals?: StockPreparationSnapshotDeferral[]
}

export interface StockPreparationSnapshotDeferral {
  snapshotLineId: string
  deferredAt: string
}

export interface StockPreparationSnapshotProtectedSpecReview {
  snapshotLineId: string
  confirmedAt: string
  invalidatedAt: string
  deferredAt: string | null
  planRecordCount?: 2
}

export interface StockPreparationSnapshotAppliedSpecChange {
  snapshotLineId: string
  beforeSpecification: string | null
  afterSpecification: string
  confirmedAt: string
  writtenAt: string
  reviewedAt: string | null
}

export interface StockPreparationSnapshotAppliedNameChange {
  snapshotLineId: string
  beforeName: string | null
  afterName: string
  confirmedAt: string
  writtenAt: string
  reviewedAt: string | null
}

export interface StockPreparationDispatchRegisteredTarget {
  projectNo: string
  sheetId: string
  registrationId: string
}

export interface StockPreparationSnapshotDispatchHistory {
  snapshotBatchId: string
  snapshotVersion: number
  dispatchedCount: number
  registeredTarget?: StockPreparationDispatchRegisteredTarget
  rows: Array<{
    snapshotLineId: string
    componentCode: string | null
    designUnit: string
    receivedQuantity: number
    comparisonQuantity: number | null
    comparisonBasisBatchVersion?: number
    modelChange?: { priorModel: string; receivedModel: string }
    dispatchedQuantity: number
    recordId: string
    mode: 'supplement' | 'independent'
  }>
}

/** Values-free per-change-kind counts between a batch and its immutable predecessor. */
export interface StockPreparationSnapshotDiffSummary {
  snapshotBatchId: string
  baseSnapshotBatchId: string | null
  changeCounts: {
    added: number
    removed: number
    quantityChanged: number
    unitChanged: number
    versionChanged: number
    pathChanged: number
    missingChildBom: number
    fingerprintChanged: number
    /** Q3a/Q3c: an in-place component-code swap at an unchanged path/parent/version — independent of
     *  `fingerprintChanged` (a row can carry both at once; see the diff engine's compareMatchedRows). */
    componentCodeChanged: number
    /** Q3a/Q3c: an in-place material substitution — independent of `fingerprintChanged`, same reason. */
    materialChanged: number
    /** Only matched parts with a recorded specification on both sides can contribute.
     * Older summaries do not report this category. Absence must not become zero. */
    specChanged?: number
  }
  blockingExceptionCount: number
}

const asNonNegInt = (value: unknown): number | null =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null

function usableId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value === value.trim()
}

// Multitable interpolates the decoded record ID into its record API path.
export function isStockPreparationDispatchLocatorHandle(value: unknown): value is string {
  return usableId(value) && /^[A-Za-z0-9_:.-]{1,128}$/.test(value) && value !== '.' && value !== '..'
}

// Keep only the documented display fields. A bad counter must never turn into a business value
// in a summary card or CSV, and a missing completeness flag must not enable comparison.
function checkedBatches(list: StockPreparationSnapshotBatchListResult, projectId?: string | null): StockPreparationSnapshotBatchListResult {
  const invalid = () => new Error('SNAPSHOT_BATCH_LIST_MALFORMED')
  if (!usableId(list?.projectId) || (projectId != null && list.projectId !== projectId)
    || !Array.isArray(list.batches) || list.batchCount !== list.batches.length) throw invalid()
  const seen = new Set<string>()
  const batches = list.batches.map(batch => {
    if (!usableId(batch?.snapshotBatchId) || seen.has(batch.snapshotBatchId)
      || asNonNegInt(batch.snapshotVersion) === null || asNonNegInt(batch.lineCount) === null
      || typeof batch.createdAtPresent !== 'boolean' || typeof batch.incomplete !== 'boolean'
      || (batch.syncRunId !== null && !usableId(batch.syncRunId))
      || (!batch.incomplete && (!batch.syncRunId || batch.lineCount === 0))) throw invalid()
    seen.add(batch.snapshotBatchId)
    const { snapshotBatchId, snapshotVersion, snapshotStatus, syncRunId, lineCount, createdAtPresent, incomplete } = batch
    return {
      snapshotBatchId, snapshotVersion, syncRunId, lineCount, createdAtPresent, incomplete,
      snapshotStatus: ['draft', 'active', 'superseded', 'rejected'].includes(snapshotStatus) ? snapshotStatus : 'unknown',
    }
  })
  return { projectId: list.projectId, batchCount: batches.length, batches }
}

function checkedCount(value: unknown): number {
  const count = asNonNegInt(value)
  if (count === null) throw new Error('SNAPSHOT_DIFF_MALFORMED')
  return count
}

type SnapshotScope = IntegrationScope & { projectId?: string | null }
export type SnapshotDetailScope = SnapshotScope & { registeredProjectNo?: string }

// The registered-project routes derive tenant and registration from the session.
// A project number is a path selector, never a staging project handle.
export async function listStockPreparationProjectBatches(
  projectNo: string, pageIndex: number,
): Promise<StockPreparationProjectBatchPage> {
  const invalid = () => new Error('PROJECT_SNAPSHOT_BATCHES_MALFORMED')
  if (!usableId(projectNo) || projectNo === '.' || projectNo === '..' || asNonNegInt(pageIndex) === null) throw invalid()
  const result = await readPrivatePage(
    `/api/integration/stock-preparation/projects/${encodeURIComponent(projectNo)}/snapshot-batches?page=${pageIndex}`,
    parseIntegrationResponse<StockPreparationProjectBatchPage>, 'Snapshot session changed',
  )
  if (!Array.isArray(result?.batches) || result.page?.index !== pageIndex) throw invalid()
  const { index, next } = result.page
  if (next !== null && (asNonNegInt(next) === null || next !== index + 1 || !result.batches.length)) throw invalid()
  const ids = new Set<string>()
  const versions = new Set<number>()
  const batches = result.batches.map(batch => {
    if (!usableId(batch?.snapshotBatchId) || batch.snapshotBatchId === '.' || batch.snapshotBatchId === '..'
      || asNonNegInt(batch.snapshotVersion) === null || batch.snapshotVersion < 1
      || ids.has(batch.snapshotBatchId) || versions.has(batch.snapshotVersion)) throw invalid()
    ids.add(batch.snapshotBatchId)
    versions.add(batch.snapshotVersion)
    return { snapshotBatchId: batch.snapshotBatchId, snapshotVersion: batch.snapshotVersion }
  })
  return { batches, page: { index, next } }
}

export async function getStockPreparationSnapshotChanges(
  batch: StockPreparationProjectBatch, pageIndex: number,
): Promise<StockPreparationSnapshotChanges> {
  const invalid = () => new Error('SNAPSHOT_CHANGES_MALFORMED')
  const { snapshotBatchId, snapshotVersion } = batch
  if (!usableId(snapshotBatchId) || snapshotBatchId === '.' || snapshotBatchId === '..'
    || asNonNegInt(snapshotVersion) === null || snapshotVersion < 1 || asNonNegInt(pageIndex) === null) throw invalid()
  const result = await readSnapshot<StockPreparationSnapshotChanges & { details?: StockPreparationSnapshotChanges }>(
    {}, `/${encodeURIComponent(snapshotBatchId)}/changes`, {}, pageIndex,
  )
  // A newer server repeats the comparison in full under `details`. An older one sends only the
  // top level, which stays strict to its own five kinds.
  const details = result?.details
  const source = details ?? result
  const kinds: readonly StockPreparationBatchChangeKind[] = details
    ? STOCK_PREPARATION_BATCH_DETAIL_KINDS : STOCK_PREPARATION_BATCH_CHANGE_KINDS
  const { baseSnapshotVersion } = result ?? {}
  const { page, counts, reviewCount } = source ?? {}
  if (result?.snapshotBatchId !== snapshotBatchId || result.snapshotVersion !== snapshotVersion
    || (baseSnapshotVersion === null ? snapshotVersion !== 1 : baseSnapshotVersion !== snapshotVersion - 1)
    || !page || page.index !== pageIndex || asNonNegInt(page.count) === null || page.count <= pageIndex
    || page.next !== (pageIndex + 1 < page.count ? pageIndex + 1 : null)
    || !counts || kinds.some(kind => asNonNegInt(counts[kind]) === null)
    || typeof reviewCount !== 'number' || asNonNegInt(reviewCount) === null
    || (baseSnapshotVersion === null && reviewCount !== 0)
    || !Array.isArray(source.rows) || (!source.rows.length && !details?.reviewItems?.length && page.count !== 1)
    || source.rows.length > 100) throw invalid()
  const seen = new Set<string>()
  const checkedCounts = Object.fromEntries(kinds.map(kind => [kind, counts[kind]])) as Record<StockPreparationBatchChangeKind, number>
  const observed = Object.fromEntries(kinds.map(kind => [kind, 0])) as Record<StockPreparationBatchChangeKind, number>
  const nullableText = (value: unknown) => value === null || typeof value === 'string'
  const rows = source.rows.map(row => {
    if (!usableId(row?.snapshotLineId) || seen.has(row.snapshotLineId)
      || !Array.isArray(row.changes) || row.changes.length === 0
      || row.changes.some(kind => !kinds.includes(kind))
      || new Set(row.changes).size !== row.changes.length) throw invalid()
    const { snapshotLineId, componentCode, componentName, changes, beforeUnit, afterUnit, fields,
      beforeQuantity, afterQuantity, beforeSpecification, afterSpecification } = row
    const designUnit = details ? (changes.includes('removed') ? beforeUnit : afterUnit) ?? null : row.designUnit
    if ([componentCode, componentName, designUnit, beforeSpecification, afterSpecification]
      .some(value => value !== null && typeof value !== 'string')
      || [beforeQuantity, afterQuantity].some(value => value !== null && !Number.isFinite(value))) throw invalid()
    for (const kind of changes) {
      observed[kind] += 1
      if (observed[kind] > checkedCounts[kind]) throw invalid()
    }
    seen.add(snapshotLineId)
    const checked = { snapshotLineId, componentCode, componentName, designUnit, beforeQuantity, afterQuantity,
      beforeSpecification, afterSpecification, changes }
    if (!details) return checked
    if (!nullableText(beforeUnit) || !nullableText(afterUnit) || !Array.isArray(fields)
      || fields.some(entry => typeof entry?.field !== 'string'
        || [entry.before, entry.after].some(value => !nullableText(value) && !Number.isFinite(value)))) throw invalid()
    return { ...checked, beforeUnit, afterUnit, fields: fields.map(({ field, before, after }) => ({ field, before, after })) }
  })
  if (page.count === 1 && kinds.some(kind => observed[kind] !== checkedCounts[kind])) throw invalid()
  const checkedChanges = { snapshotBatchId, snapshotVersion, baseSnapshotVersion,
    page: { index: pageIndex, count: page.count, next: page.next }, counts: checkedCounts, reviewCount, rows }
  if (!details) return checkedChanges
  const { reviewItems, notCompared } = details
  if (!Array.isArray(reviewItems) || reviewItems.length > 100 || reviewItems.length > reviewCount
    || (page.count === 1 && reviewItems.length !== reviewCount)
    || !notCompared || typeof notCompared !== 'object' || Array.isArray(notCompared)
    || Object.values(notCompared).some(count => asNonNegInt(count) === null)
    || reviewItems.some(item => !item || typeof item.reason !== 'string' || !nullableText(item.componentCode)
      || !nullableText(item.componentName) || !nullableText(item.specification ?? null) || asNonNegInt(item.beforeLines) === null || asNonNegInt(item.afterLines) === null)) throw invalid()
  return { ...checkedChanges, notCompared: { ...notCompared },
    reviewItems: reviewItems.map(({ componentCode, componentName, specification = null, reason, beforeLines, afterLines }) =>
      ({ componentCode, componentName, specification, reason, beforeLines, afterLines })) }
}


// Bind the guard and the query to the same scope, including when callers reuse a reactive object.
// Strict clients need the same comparison vocabulary on both /diff and /diff/rows.
function readSnapshot<T>(
  scope: SnapshotScope, comparisonPath = '', filters: StockPreparationSnapshotDiffRowsFilters = {}, page?: number,
) {
  const { tenantId, workspaceId, projectId } = scope
  const query = buildQuerySuffix({
    tenantId, workspaceId, projectId,
    baseSnapshotBatchId: filters.baseSnapshotBatchId,
    reviewStatus: filters.reviewStatus,
    diffType: filters.diffType,
    page,
  })
  return readPrivatePage(
    `/api/integration/stock-preparation/snapshot-batches${comparisonPath}${query}`,
    parseIntegrationResponse<T>, 'Snapshot session changed',
    () => scope.tenantId === tenantId && scope.workspaceId === workspaceId && scope.projectId === projectId,
    comparisonPath !== '',
  )
}

function readProtectedSpecReviews(raw: unknown, receivedIds: Set<string>): StockPreparationSnapshotProtectedSpecReview[] | undefined {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > receivedIds.size) return undefined
  const seen = new Set<string>()
  const reviews: StockPreparationSnapshotProtectedSpecReview[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return undefined
    const { snapshotLineId, confirmedAt, invalidatedAt, deferredAt, planRecordCount } = item as Record<string, unknown>
    const grouped = Object.prototype.hasOwnProperty.call(item, 'planRecordCount')
    if (Object.keys(item).length !== (grouped ? 5 : 4) || (grouped && planRecordCount !== 2)) return undefined
    if (!usableId(snapshotLineId) || !receivedIds.has(snapshotLineId) || seen.has(snapshotLineId)) return undefined
    const confirmed = planInstant(confirmedAt)
    const invalidated = planInstant(invalidatedAt)
    const deferred = planInstant(deferredAt)
    if (!confirmed || !invalidated || confirmed > invalidated
      || (deferredAt !== null && (!deferred || invalidated > deferred))) return undefined
    seen.add(snapshotLineId)
    reviews.push({ snapshotLineId, confirmedAt: confirmed, invalidatedAt: invalidated, deferredAt: deferred,
      ...(grouped ? { planRecordCount: 2 } : {}),
    })
  }
  return reviews
}

function readAppliedChanges(
  raw: unknown, rows: StockPreparationSnapshotReceivedLines['rows'],
  receivedField: 'specification' | 'componentName',
) {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > rows.length) return undefined
  const name = receivedField === 'componentName'
  const beforeField = name ? 'beforeName' : 'beforeSpecification'
  const afterField = name ? 'afterName' : 'afterSpecification'
  const receivedValues = new Map(rows.map(row => [row.snapshotLineId, row[receivedField]]))
  const seen = new Set<string>()
  const changes = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== 6) return undefined
    const { snapshotLineId, [beforeField]: before, [afterField]: after, confirmedAt, writtenAt, reviewedAt } = item as Record<string, unknown>
    if (!usableId(snapshotLineId) || seen.has(snapshotLineId)
      || typeof after !== 'string' || !after.trim() || receivedValues.get(snapshotLineId) !== after
      || (name && after !== after.trim()) || (before !== null && typeof before !== 'string') || before === after) return undefined
    const confirmed = planInstant(confirmedAt)
    const written = planInstant(writtenAt)
    const reviewed = planInstant(reviewedAt)
    if (!confirmed || !written || confirmed > written || (reviewedAt !== null && (!reviewed || written > reviewed))) return undefined
    seen.add(snapshotLineId)
    changes.push({ snapshotLineId, before, after, confirmedAt: confirmed, writtenAt: written, reviewedAt: reviewed })
  }
  return changes
}

function readDeferrals(raw: unknown, receivedIds: Set<string>): StockPreparationSnapshotDeferral[] | undefined {
  if (!Array.isArray(raw) || !raw.length || raw.length > receivedIds.size) return undefined
  const seen = new Set<string>()
  const deferrals: StockPreparationSnapshotDeferral[] = []
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item) || Object.keys(item).length !== 2) return undefined
    const { snapshotLineId, deferredAt: rawDate } = item as Record<string, unknown>
    const deferredAt = planInstant(rawDate)
    if (!usableId(snapshotLineId) || !receivedIds.has(snapshotLineId) || seen.has(snapshotLineId) || !deferredAt) return undefined
    seen.add(snapshotLineId)
    deferrals.push({ snapshotLineId, deferredAt })
  }
  return deferrals
}

export async function getStockPreparationSnapshotReceivedLines(
  batch: StockPreparationProjectBatch & { lineCount?: number },
  pageIndex: number,
  scope: SnapshotDetailScope,
): Promise<StockPreparationSnapshotReceivedLines> {
  const invalid = () => new Error('SNAPSHOT_RECEIVED_LINES_MALFORMED')
  const { snapshotBatchId, snapshotVersion, lineCount: expectedCount } = batch
  const registered = usableId(scope.registeredProjectNo)
  const size = 100
  if ((!registered && (!usableId(scope.projectId) || expectedCount === undefined))
    || !usableId(snapshotBatchId) || snapshotBatchId === '.' || snapshotBatchId === '..'
    || asNonNegInt(snapshotVersion) === null || snapshotVersion < 1 || asNonNegInt(pageIndex) === null
    || (expectedCount !== undefined && (asNonNegInt(expectedCount) === null
      || pageIndex >= Math.max(1, Math.ceil(expectedCount / size))))) throw invalid()
  const result = await readSnapshot<StockPreparationSnapshotReceivedLines>(
    registered ? {} : scope, `/${encodeURIComponent(snapshotBatchId)}/received-lines`, {}, pageIndex,
  )
  if (result?.snapshotBatchId !== snapshotBatchId || result.snapshotVersion !== snapshotVersion
    || asNonNegInt(result.receivedCount) === null || (expectedCount !== undefined && result.receivedCount !== expectedCount)) throw invalid()
  const lineCount = result.receivedCount
  const count = Math.max(1, Math.ceil(lineCount / size))
  const next = pageIndex + 1 < count ? pageIndex + 1 : null
  if (pageIndex >= count || result.page?.index !== pageIndex || result.page.count !== count
    || result.page.next !== next || !Array.isArray(result.rows)
    || result.rows.length !== Math.min(size, lineCount - pageIndex * size)) throw invalid()
  const seen = new Set<string>()
  const rows = result.rows.map(row => {
    if (!usableId(row?.snapshotLineId) || seen.has(row.snapshotLineId)
      || [row.componentCode, row.componentName, row.specification, row.designUnit].some(cell => cell !== null && typeof cell !== 'string')
      || (row.receivedQuantity !== null && !Number.isFinite(row.receivedQuantity))) throw invalid()
    seen.add(row.snapshotLineId)
    const { snapshotLineId, componentCode, componentName, specification, sourceVersion, designUnit, receivedQuantity } = row
    return { snapshotLineId, componentCode, componentName, specification, designUnit, receivedQuantity,
      ...(sourceVersion === null || (typeof sourceVersion === 'string' && sourceVersion.trim()) ? { sourceVersion } : {}),
    }
  })
  const protectedSpecReviews = readProtectedSpecReviews(result.protectedSpecReviews, seen)
  const appliedSpecChanges = readAppliedChanges(result.appliedSpecChanges, rows, 'specification')
    ?.map(({ before, after, ...change }) => ({ ...change, beforeSpecification: before, afterSpecification: after }))
  const appliedNameChanges = readAppliedChanges(result.appliedNameChanges, rows, 'componentName')
    ?.map(({ before, after, ...change }) => ({ ...change, beforeName: before, afterName: after }))
  const selectedDeferrals = readDeferrals(result.selectedDeferrals, seen)
  const standaloneDeferrals = readDeferrals(result.standaloneDeferrals, seen)
  return {
    snapshotBatchId, snapshotVersion, receivedCount: lineCount, page: { index: pageIndex, count, next }, rows,
    ...(protectedSpecReviews ? { protectedSpecReviews } : {}),
    ...(appliedSpecChanges ? { appliedSpecChanges } : {}),
    ...(appliedNameChanges ? { appliedNameChanges } : {}),
    ...(selectedDeferrals ? { selectedDeferrals } : {}),
    ...(standaloneDeferrals ? { standaloneDeferrals } : {}),
  }
}

export async function getStockPreparationSnapshotDispatchHistory(
  snapshotBatchId: string,
  snapshotVersion: number,
  scope: SnapshotDetailScope = {},
): Promise<StockPreparationSnapshotDispatchHistory> {
  const result = await readSnapshot<StockPreparationSnapshotDispatchHistory>(
    usableId(scope.registeredProjectNo) ? {} : scope, `/${encodeURIComponent(snapshotBatchId)}/dispatch-history`,
  )
  const invalid = () => new Error('SNAPSHOT_DISPATCH_HISTORY_MALFORMED')
  if (result?.snapshotBatchId !== snapshotBatchId || snapshotVersion < 1 || asNonNegInt(snapshotVersion) === null
    || result.snapshotVersion !== snapshotVersion || !Array.isArray(result.rows) || result.dispatchedCount !== result.rows.length) throw invalid()
  const seen = new Set<string>()
  const rows = result.rows.map(row => {
    if (!row || !usableId(row.snapshotLineId) || seen.has(row.snapshotLineId) || !usableId(row.recordId)
      || !usableId(row.designUnit) || (row.componentCode !== null && !usableId(row.componentCode))
      || asNonNegInt(row.receivedQuantity) === null || asNonNegInt(row.dispatchedQuantity) === null || row.dispatchedQuantity <= 0
      || (row.mode !== 'supplement' && row.mode !== 'independent')) throw invalid()
    const { snapshotLineId, recordId, mode, componentCode, designUnit, receivedQuantity, dispatchedQuantity,
      comparisonQuantity, comparisonBasisBatchVersion, modelChange } = row
    if (mode === 'supplement' ? receivedQuantity <= dispatchedQuantity || comparisonQuantity !== receivedQuantity - dispatchedQuantity
      : comparisonQuantity !== null || receivedQuantity !== dispatchedQuantity) throw invalid()
    if (comparisonBasisBatchVersion !== undefined && (mode !== 'supplement'
      || asNonNegInt(comparisonBasisBatchVersion) === null || comparisonBasisBatchVersion < 1
      || comparisonBasisBatchVersion >= snapshotVersion)) throw invalid()
    if (modelChange !== undefined && (mode !== 'supplement' || comparisonBasisBatchVersion !== undefined
      || !usableId(modelChange?.priorModel) || !usableId(modelChange?.receivedModel)
      || modelChange.priorModel === modelChange.receivedModel
      || [...modelChange.priorModel, ...modelChange.receivedModel].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))) throw invalid()
    seen.add(snapshotLineId)
    return { snapshotLineId, recordId, mode, componentCode, designUnit, receivedQuantity, dispatchedQuantity, comparisonQuantity,
      ...(comparisonBasisBatchVersion === undefined ? {} : { comparisonBasisBatchVersion }),
      ...(modelChange ? { modelChange: { priorModel: modelChange.priorModel, receivedModel: modelChange.receivedModel } } : {}) }
  })
  const target = result.registeredTarget
  const registeredTarget = rows.length && usableId(scope.registeredProjectNo)
    && scope.registeredProjectNo !== '.' && scope.registeredProjectNo !== '..' && target?.projectNo === scope.registeredProjectNo
    && isStockPreparationDispatchLocatorHandle(target.sheetId) && isStockPreparationDispatchLocatorHandle(target.registrationId)
    ? { projectNo: target.projectNo, sheetId: target.sheetId, registrationId: target.registrationId }
    : undefined
  return { snapshotBatchId, snapshotVersion, dispatchedCount: rows.length, rows,
    ...(registeredTarget ? { registeredTarget } : {}) }
}

/**
 * List the immutable BOM snapshot batches for a project (newest batch does not overwrite older ones).
 * GET /api/integration/stock-preparation/snapshot-batches
 */
export async function listStockPreparationSnapshotBatches(
  scope: SnapshotScope = {},
  _options?: Pick<RequestInit, 'cache'>, // Retain the legacy parameter. Private reads always bypass the cache.
): Promise<StockPreparationSnapshotBatchListResult> {
  const list = await readSnapshot<StockPreparationSnapshotBatchListResult>(scope)
  return checkedBatches(list, scope.projectId)
}

/**
 * Values-free diff of a snapshot batch against its immutable predecessor batch.
 * GET /api/integration/stock-preparation/snapshot-batches/:snapshotBatchId/diff
 */
export async function getStockPreparationSnapshotDiff(
  snapshotBatchId: string,
  scope: SnapshotScope = {},
  _options?: { cache?: 'no-store' },
): Promise<StockPreparationSnapshotDiffSummary> {
  const summary = await readSnapshot<StockPreparationSnapshotDiffSummary>(
    scope, `/${encodeURIComponent(snapshotBatchId)}/diff`,
  )
  const base = summary?.baseSnapshotBatchId
  // Only an explicit null denotes the first batch. A missing base would accidentally request auto-pick.
  if (!usableId(snapshotBatchId) || summary?.snapshotBatchId !== snapshotBatchId
    || (base !== null && (!usableId(base) || base === snapshotBatchId))) {
    throw new Error('SNAPSHOT_DIFF_MALFORMED')
  }
  const counts = summary.changeCounts
  return {
    snapshotBatchId, baseSnapshotBatchId: base, blockingExceptionCount: checkedCount(summary.blockingExceptionCount),
    changeCounts: {
      added: checkedCount(counts?.added), removed: checkedCount(counts?.removed),
      quantityChanged: checkedCount(counts?.quantityChanged), unitChanged: checkedCount(counts?.unitChanged),
      versionChanged: checkedCount(counts?.versionChanged), pathChanged: checkedCount(counts?.pathChanged),
      missingChildBom: checkedCount(counts?.missingChildBom), fingerprintChanged: checkedCount(counts?.fingerprintChanged),
      componentCodeChanged: checkedCount(counts?.componentCodeChanged), materialChanged: checkedCount(counts?.materialChanged),
      ...(Object.prototype.hasOwnProperty.call(counts, 'specChanged') ? { specChanged: checkedCount(counts.specChanged) } : {}),
    },
  }
}

// ── Values-free-by-construction diff rows ────────────────────────────────────────────────────────
// The row detail is NOT values-free just because the backend projects a whitelist — the CLIENT must
// re-validate at the boundary, because open string types would let a business value planted in a
// whitelisted field (diffId, keyFingerprint, …) render straight into the DOM. So we parse from
// `unknown`, validate every field against the backend's frozen shape, and FAIL-CLOSE the whole envelope
// (throw → the view's unavailable state) if ANY row is invalid — never a silent per-row drop.
//
// These three vocabularies MUST equal the backend's frozen enums (stock-preparation-snapshot-diff.cjs
// DIFF_TYPES / REVIEW_STATUSES / CHANGE_TYPES) — a bomSnapshotDiff.vocab tripwire pins that so a backend
// vocab change (which would otherwise make EVERY row of the new kind invalid → the whole response throws
// unavailable for real diffs) fails CI instead.
export const STOCK_PREP_DIFF_TYPES = ['added', 'removed', 'changed', 'unchanged', 'held'] as const
export const STOCK_PREP_REVIEW_STATUSES = ['ready', 'held'] as const
export const STOCK_PREP_CHANGE_TYPES = [
  'added', 'removed', 'quantity_changed', 'unit_changed', 'version_changed', 'path_changed',
  'parent_changed', 'material_changed', 'spec_changed', 'component_code_changed', 'source_fingerprint_changed',
  'invalid_qty', 'missing_child_bom', 'duplicate_path_key', 'missing_path_key',
] as const

export type StockPreparationDiffType = (typeof STOCK_PREP_DIFF_TYPES)[number]
export type StockPreparationDiffReviewStatus = (typeof STOCK_PREP_REVIEW_STATUSES)[number]
export type StockPreparationDiffChangeType = (typeof STOCK_PREP_CHANGE_TYPES)[number]

// Only the fields the UI actually renders are carried, and every one has a TIGHT validator (enum, a
// prefixed handle, a sha16 fingerprint, or a non-negative int) — no loose pattern-matched string
// survives into the client shape. UI-unused envelope fields (reason, snapshot-line ids, path
// fingerprints, batch ids) are dropped at the boundary rather than pattern-matched, so a business value
// in one of them can never be "values-free by a regex" — it simply isn't part of the client contract.
export interface StockPreparationSnapshotDiffRow {
  diffId: string
  diffType: StockPreparationDiffType
  reviewStatus: StockPreparationDiffReviewStatus
  changeTypes: StockPreparationDiffChangeType[]
  rowCount: number
  keyFingerprint: string | null
}

export interface StockPreparationSnapshotDiffRowsResult {
  rowCount: number
  heldRowCount: number
  rows: StockPreparationSnapshotDiffRow[]
}

/** Optional filters mirroring the two server-validated enum query params. */
export interface StockPreparationSnapshotDiffRowsFilters {
  /** Omit for server auto-pick. An explicit null requires the response to have no predecessor. */
  baseSnapshotBatchId?: string | null
  reviewStatus?: StockPreparationDiffReviewStatus | null
  diffType?: StockPreparationDiffType | null
}

// Exact backend shapes: diffId = `stockprep_diff_<16 hex>` (stableDiffId), fingerprint = `sha16:<16 hex>`
// (stableFingerprint). A planted business value matches neither, so its row fails validation → the whole
// response throws — and because every retained field is one of these tight shapes / an enum / a
// non-negative int, there is no loose pattern left for a value to survive under (owner: REASON_RE /
// HANDLE_RE removed — those fields are gone).
const DIFF_ID_RE = /^stockprep_diff_[0-9a-f]{16}$/
const FINGERPRINT_RE = /^sha16:[0-9a-f]{16}$/
const INVALID = Symbol('invalid')

/** A malformed envelope (not "zero rows") — the caller turns this into the view's unavailable state. */
export const SNAPSHOT_DIFF_ROWS_MALFORMED = 'SNAPSHOT_DIFF_ROWS_MALFORMED'

const asMatch = (v: unknown, re: RegExp): string | null => (typeof v === 'string' && re.test(v) ? v : null)
// null/undefined → null (valid absence); present-but-non-matching → INVALID (row invalid → envelope throws).
function asNullableMatch(v: unknown, re: RegExp): string | null | typeof INVALID {
  if (v === null || v === undefined) return null
  const s = asMatch(v, re)
  return s === null ? INVALID : s
}

function parseDiffRow(raw: unknown): StockPreparationSnapshotDiffRow | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>

  const diffId = asMatch(r.diffId, DIFF_ID_RE)
  if (!diffId) return null
  if (!(STOCK_PREP_DIFF_TYPES as readonly unknown[]).includes(r.diffType)) return null
  if (!(STOCK_PREP_REVIEW_STATUSES as readonly unknown[]).includes(r.reviewStatus)) return null
  if (!Array.isArray(r.changeTypes)) return null
  for (const ct of r.changeTypes) {
    if (!(STOCK_PREP_CHANGE_TYPES as readonly unknown[]).includes(ct)) return null
  }
  const rowCount = asNonNegInt(r.rowCount)
  if (rowCount === null) return null
  // A specification comparison requires a single matched part. Reject impossible
  // combinations before a row can be grouped, simulated or placed in the CSV.
  if (r.changeTypes.includes('spec_changed') && (rowCount !== 1 || r.diffType !== 'changed'
    || new Set(r.changeTypes).size !== r.changeTypes.length
    || r.changeTypes.some(type => ['added', 'removed', 'component_code_changed', 'missing_path_key', 'duplicate_path_key'].includes(type)))) {
    return null
  }
  const keyFp = asNullableMatch(r.keyFingerprint, FINGERPRINT_RE)
  if (keyFp === INVALID) return null

  return {
    diffId,
    diffType: r.diffType as StockPreparationDiffType,
    reviewStatus: r.reviewStatus as StockPreparationDiffReviewStatus,
    changeTypes: (r.changeTypes as StockPreparationDiffChangeType[]).slice(),
    rowCount,
    keyFingerprint: keyFp,
  }
}

/**
 * Parse the /diff/rows body from `unknown`. Fail-closed at the ENVELOPE level: a malformed envelope (not
 * an object / `rows` not an array) OR **any single invalid row** THROWS a fixed coarse token — the caller
 * surfaces the view's unavailable state. We do NOT silently drop invalid rows: dropping would turn an
 * all-invalid response into a false "no diff rows" and a mixed response into a silently-incomplete table
 * (owner). Only a genuinely valid EMPTY `rows: []` is a real no-diffs result (empty state). When every row
 * is valid, all are returned and rowCount/heldRowCount are computed from them.
 */
export function parseStockPreparationSnapshotDiffRowsResult(raw: unknown): StockPreparationSnapshotDiffRowsResult {
  if (!raw || typeof raw !== 'object' || !Array.isArray((raw as Record<string, unknown>).rows)) {
    throw new Error(SNAPSHOT_DIFF_ROWS_MALFORMED)
  }
  const rows: StockPreparationSnapshotDiffRow[] = []
  const seen = new Set<string>()
  for (const rawRow of (raw as Record<string, unknown>).rows as unknown[]) {
    const parsed = parseDiffRow(rawRow)
    // A duplicate path can cover several source lines, but it still has just one diffId.
    if (parsed === null || seen.has(parsed.diffId)) throw new Error(SNAPSHOT_DIFF_ROWS_MALFORMED)
    seen.add(parsed.diffId)
    rows.push(parsed)
  }
  return {
    rowCount: rows.length,
    heldRowCount: rows.filter((r) => r.reviewStatus === 'held').length,
    rows,
  }
}

/**
 * Values-free per-row detail for one snapshot batch's diff (view-2 drill-down under the summary).
 * GET /api/integration/stock-preparation/snapshot-batches/:snapshotBatchId/diff/rows
 * `projectId` rides the scope. The two enum filters are optional and are
 * validated server-side against the frozen vocabularies. The response is re-validated HERE from
 * `unknown` (parseStockPreparationSnapshotDiffRowsResult); a malformed envelope OR any value-bearing /
 * invalid row makes the whole call throw (→ the view's unavailable state), never a silently-dropped row.
 */
export async function listStockPreparationSnapshotDiffRows(
  snapshotBatchId: string,
  scope: SnapshotScope = {},
  filters: StockPreparationSnapshotDiffRowsFilters = {},
): Promise<StockPreparationSnapshotDiffRowsResult> {
  const { baseSnapshotBatchId, reviewStatus, diffType } = filters
  const raw = await readSnapshot<{
    snapshotBatchId?: unknown
    baseSnapshotBatchId?: unknown
    rowCount?: unknown
    heldRowCount?: unknown
  }>(scope, `/${encodeURIComponent(snapshotBatchId)}/diff/rows`, { baseSnapshotBatchId, reviewStatus, diffType })
    .catch(async (error: unknown) => {
      // A replacement can take a formerly complete comparison over the single-read cap.
      // Only retry a pinned pair with the server's exact partition counts. Filtered reads never retry.
      const failure = error as IntegrationApiErrorFields | null
      const counts = failure?.details?.byDiffType
      const limit = failure?.details?.maxRows
      const heldRowCount = asNonNegInt(failure?.details?.heldRowCount)
      if (failure?.status !== 422 || failure.code !== 'SNAPSHOT_READS_ROWS_TOO_LARGE'
        || reviewStatus || diffType || !usableId(baseSnapshotBatchId)
        || limit !== 2000 || heldRowCount === null
        || !counts || typeof counts !== 'object' || Array.isArray(counts)) throw error
      const types = STOCK_PREP_DIFF_TYPES.filter(type => Object.hasOwn(counts, type))
      const expected = counts as Record<string, unknown>
      if (types.length !== Object.keys(counts).length || !types.includes('added') || !types.includes('removed')) throw error
      const rowCount = types.reduce((sum, type) => {
        const count = asNonNegInt(expected[type])
        if (!count || count > limit) throw error
        return sum + count
      }, 0)
      if (rowCount <= limit || rowCount > 2 * limit || heldRowCount > rowCount) throw error
      const groups = await Promise.all(types.map(async type => {
        const group = await listStockPreparationSnapshotDiffRows(snapshotBatchId, scope, { baseSnapshotBatchId, diffType: type })
        if (group.rowCount !== expected[type] || group.rows.some(row => row.diffType !== type)) {
          throw new Error(SNAPSHOT_DIFF_ROWS_MALFORMED)
        }
        return group.rows
      }))
      const rows = groups.flat().sort((a, b) => a.diffId.localeCompare(b.diffId))
      return { snapshotBatchId, baseSnapshotBatchId, rowCount, heldRowCount, rows }
    })
  // Check the pair before dropping the handles. The query omits null, so a new predecessor
  // appearing between the summary and this read can only be detected from the echoed base.
  if (raw?.snapshotBatchId !== snapshotBatchId
    || (baseSnapshotBatchId !== undefined && raw.baseSnapshotBatchId !== baseSnapshotBatchId)) {
    throw new Error(SNAPSHOT_DIFF_ROWS_MALFORMED)
  }
  const parsed = parseStockPreparationSnapshotDiffRowsResult(raw)
  // A truncated response must not become an empty or partial preview. The server counts
  // holds over the complete pair, even when a caller filters the returned rows.
  const held = asNonNegInt(raw.heldRowCount)
  const filtered = reviewStatus || diffType
  if (raw.rowCount !== parsed.rowCount || held === null
    || (filtered ? held < parsed.heldRowCount : held !== parsed.heldRowCount)) {
    throw new Error(SNAPSHOT_DIFF_ROWS_MALFORMED)
  }
  return parsed
}

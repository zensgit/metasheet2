import { apiFetch } from '../../../utils/api'
import { buildQueryString, type IntegrationApiEnvelope, type IntegrationScope } from '../workbench'
import { clampErrorCode } from './projectSync'
import { captureStockPrepSession } from './privateRead'

export const STOCK_PREP_SHORTAGE_PAGE_SIZE = 50

export const STOCK_PREP_SHORTAGE_CONFLICT_REASONS = [
  'default_warehouse_missing',
  'warehouse_changed',
  'not_configured',
  'multiple_sources',
  'source_config_invalid',
  'inventory_missing',
  'inventory_expired',
  'inventory_changed',
  'inventory_unavailable',
  'registry_incomplete',
  'project_read_failed',
  'project_incomplete',
  'project_writing',
  'project_changed',
  'row_limit_exceeded',
] as const

export type StockPrepShortageConflictReason = typeof STOCK_PREP_SHORTAGE_CONFLICT_REASONS[number]

export const STOCK_PREP_SHORTAGE_REVIEW_REASONS = [
  'missing_component_code',
  'unverified_row',
  'code_not_in_stock',
  'warehouse_not_in_stock',
  'missing_unit',
  'stale_stock',
  'reserved_not_configured',
  'reserved_permission_denied',
  'reserved_read_failed',
  'in_transit_not_configured',
  'in_transit_permission_denied',
  'in_transit_read_failed',
  'negative_stock',
  'invalid_quantity',
  'conflicting_line',
  'conflicting_stock',
  'unit_mismatch',
  'missing_stock',
  'scope_incomplete',
  'partial_input',
  'scope_mismatch',
] as const

export type StockPrepShortageReviewReason = typeof STOCK_PREP_SHORTAGE_REVIEW_REASONS[number]
export type StockPrepShortageIncompleteReason = 'pull_required' | 'pull_incomplete'

export interface StockPrepShortageConflictDetails {
  reason: StockPrepShortageConflictReason
  projects: string[]
  affectedProjectCount: number
  retryable: boolean
}

export interface StockPrepShortageProject {
  projectNo: string
  quantity: string | null
  designUnit: string | null
}

export interface StockPrepBatchBalance {
  batchNo: string
  detailCount: number
  onHand: string
  reserved: string
  netAvailable: string
}

export interface StockPrepInventoryBasis {
  onHand: string
  reserved: string
  detailCount: number | null
  batchCount: number | null
  batches: StockPrepBatchBalance[] | null
}

export interface StockPrepShortageItem {
  stockBasis?: StockPrepInventoryBasis
  componentCode: string | null
  designUnit: string | null
  projects: StockPrepShortageProject[]
  projectCount: number
  status: 'ready' | 'review'
  reason: StockPrepShortageReviewReason | null
  demand: string | null
  netAvailable: string | null
  shortage: string | null
  inTransit: string | null
  inTransitReason: 'in_transit_not_configured' | 'in_transit_permission_denied' | 'in_transit_read_failed' | null
}

export interface StockPrepShortageIncompleteProject {
  projectNo: string
  reason: StockPrepShortageIncompleteReason
}

interface StockPrepCodeMatch {
  distinctCodes: number
  matchedCodes: number
  missingCodeRows: number
}

export interface StockPrepOrgShortagePage {
  inventorySnapshot: string
  inventoryRemainingMs: number
  dataAsOf: string
  warehouseCode: string
  warehouseInStock: boolean
  projectCount: number
  excludedIssuedRowCount: number
  complete: boolean
  incompleteProjectCount: number
  incompleteProjects: StockPrepShortageIncompleteProject[]
  computedAt: string
  resultVersion?: string
  total: number
  reviewCount: number
  codeMatch: StockPrepCodeMatch | null
  projectDetailLimit: number
  page: number
  pageSize: number
  items: StockPrepShortageItem[]
}

export interface StockPrepInventorySummary {
  configured: boolean
  reason: string | null
  hasSnapshot: boolean
  dataAsOf: string | null
  finishedAt: string | null
  expired: boolean
  count: number
}

export interface StockPreparationOrgShortageApi {
  getPage(page: number): Promise<StockPrepOrgShortagePage>
  refreshInventory(): Promise<StockPrepInventorySummary>
}

type RefreshConflict = 'multiple_sources' | 'source_config_invalid' | 'source_changed' | 'updating'
type RefreshFailure = 'read' | 'validation'

export class StockPreparationOrgShortageCallError extends Error {
  status: number
  code: string | null
  details: StockPrepShortageConflictDetails | null
  refreshConflict: RefreshConflict | null
  refreshFailure: RefreshFailure | null

  constructor(status: number, code: string | null, details: StockPrepShortageConflictDetails | null = null,
    refreshConflict: RefreshConflict | null = null, refreshFailure: RefreshFailure | null = null) {
    super(`stock-preparation organization shortage call failed (${status})`)
    this.name = 'StockPreparationOrgShortageCallError'
    this.status = status
    this.code = code
    this.details = details
    this.refreshConflict = refreshConflict
    this.refreshFailure = refreshFailure
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value)
}

function isText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function isNullableText(value: unknown): value is string | null {
  return value === null || isText(value)
}

function isNullableUnit(value: unknown): value is string | null {
  return value === null || (typeof value === 'string' && value.trim().length > 0)
}

function isCount(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0
}

function isDate(value: unknown): value is string {
  return isText(value) && Number.isFinite(Date.parse(value))
}

function isNullableDate(value: unknown): value is string | null {
  return value === null || isDate(value)
}

function isDecimal(value: unknown): value is string {
  return typeof value === 'string' && /^(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(value)
}

function isNullableDecimal(value: unknown): value is string | null {
  return value === null || isDecimal(value)
}

function clampProject(raw: unknown): StockPrepShortageProject | null {
  if (!isRecord(raw) || !isText(raw.projectNo) || !isNullableDecimal(raw.quantity)) return null
  const designUnit = raw.designUnit ?? null
  if (!isNullableUnit(designUnit)) return null
  return { projectNo: raw.projectNo, quantity: raw.quantity, designUnit }
}

// Keep the source's decimal strings throughout. A rounded or incomplete breakdown
// beside an exact shortage is misleading, even if the top-level figures look plausible.
function sumMatches(total: string, values: string[]): boolean {
  const split = [total, ...values].map(value => value.split('.'))
  const places = Math.max(...split.map(([, part = '']) => part.length))
  const [expected, ...terms] = split.map(([whole, part = '']) => BigInt(whole + part.padEnd(places, '0')))
  return expected === terms.reduce((sum, n) => sum + n, 0n)
}

function clampBasis(raw: unknown, net: string): StockPrepInventoryBasis | null {
  if (!isRecord(raw)) return null
  const { onHand, reserved, detailCount, batchCount, batches } = raw
  if (!isDecimal(onHand) || !isDecimal(reserved) || !sumMatches(onHand, [reserved, net])
    || (detailCount !== null && (!isCount(detailCount) || detailCount > 100_000))) return null
  if (batchCount === null) {
    return batches === null && detailCount !== 0 ? { onHand, reserved, detailCount, batchCount, batches } : null
  }
  if (!isCount(batchCount) || detailCount === null || batchCount > detailCount) return null
  if (batchCount > 20) return batches === null ? { onHand, reserved, detailCount, batchCount, batches } : null
  if (!Array.isArray(batches) || batches.length !== batchCount) return null
  if (!detailCount && (onHand !== '0' || reserved !== '0' || net !== '0')) return null
  const rows: StockPrepBatchBalance[] = []
  const seen = new Set<string>()
  for (const row of batches) {
    if (!isRecord(row) || !isText(row.batchNo) || row.batchNo.length > 128 || /\p{Cc}/u.test(row.batchNo)
      || seen.has(row.batchNo) || !isCount(row.detailCount) || !row.detailCount || row.detailCount > detailCount
      || !isDecimal(row.onHand) || !isDecimal(row.reserved) || !isDecimal(row.netAvailable)
      || !sumMatches(row.onHand, [row.reserved, row.netAvailable])) return null
    seen.add(row.batchNo)
    rows.push({
      batchNo: row.batchNo, detailCount: row.detailCount, onHand: row.onHand,
      reserved: row.reserved, netAvailable: row.netAvailable,
    })
  }
  if (batchCount && (rows.reduce((n, row) => n + row.detailCount, 0) !== detailCount
    || !sumMatches(onHand, rows.map(row => row.onHand)) || !sumMatches(reserved, rows.map(row => row.reserved)))) return null
  return { onHand, reserved, detailCount, batchCount, batches: rows }
}

function clampItem(raw: unknown): StockPrepShortageItem | null {
  if (!isRecord(raw) || !isNullableText(raw.componentCode) || !isNullableUnit(raw.designUnit)
    || !Array.isArray(raw.projects) || !isCount(raw.projectCount)) return null
  const projects = raw.projects.map(clampProject)
  if (projects.some(project => project === null) || !raw.projectCount || projects.length > raw.projectCount) return null
  if (raw.status === 'ready') {
    if (raw.componentCode === null || raw.designUnit === null
      || !isDecimal(raw.demand) || !isDecimal(raw.netAvailable) || !isDecimal(raw.shortage)
      || !isNullableDecimal(raw.inTransit)) return null
    const inTransitReason = raw.inTransitReason ?? null
    if (inTransitReason !== null && (typeof inTransitReason !== 'string'
      || !['in_transit_not_configured', 'in_transit_permission_denied', 'in_transit_read_failed'].includes(inTransitReason))) return null
    if ((raw.inTransit === null) !== (inTransitReason !== null)) return null
    const stockBasis = raw.stockBasis === undefined ? undefined : clampBasis(raw.stockBasis, raw.netAvailable)
    if (stockBasis === null) return null
    return {
      componentCode: raw.componentCode,
      designUnit: raw.designUnit,
      projects: projects as StockPrepShortageProject[],
      projectCount: raw.projectCount,
      status: 'ready',
      ...(stockBasis && { stockBasis }),
      reason: null,
      demand: raw.demand,
      netAvailable: raw.netAvailable,
      shortage: raw.shortage,
      inTransit: raw.inTransit,
      inTransitReason: inTransitReason as StockPrepShortageItem['inTransitReason'],
    }
  }
  if (raw.status !== 'review' || typeof raw.reason !== 'string'
    || !(STOCK_PREP_SHORTAGE_REVIEW_REASONS as readonly string[]).includes(raw.reason)
    || !isNullableDecimal(raw.demand) || raw.shortage !== null) return null
  return {
    componentCode: raw.componentCode,
    designUnit: raw.designUnit,
    projects: projects as StockPrepShortageProject[],
    projectCount: raw.projectCount,
    status: 'review',
    reason: raw.reason as StockPrepShortageReviewReason,
    demand: raw.demand,
    netAvailable: null,
    shortage: null,
    inTransit: null,
    inTransitReason: null,
  }
}

function clampPage(raw: unknown, requestedPage: number): StockPrepOrgShortagePage | null {
  // dataAsOf alone cannot prove freshness: the capture may have started earlier.
  if (!isRecord(raw) || !isText(raw.inventorySnapshot) || !isDate(raw.dataAsOf) || !isText(raw.warehouseCode)
    || !isCount(raw.inventoryRemainingMs) || raw.inventoryRemainingMs < 1 || raw.inventoryRemainingMs > 86_400_000
    || typeof raw.warehouseInStock !== 'boolean' || !isCount(raw.projectCount) || !isCount(raw.excludedIssuedRowCount)
    || typeof raw.complete !== 'boolean' || !isCount(raw.incompleteProjectCount) || !Array.isArray(raw.incompleteProjects)
    || (raw.resultVersion !== undefined && (typeof raw.resultVersion !== 'string' || !/^[a-f0-9]{64}$/.test(raw.resultVersion)))
    || !isDate(raw.computedAt) || !isCount(raw.total) || !isCount(raw.reviewCount) || !isCount(raw.projectDetailLimit)
    || raw.projectDetailLimit < 1 || raw.page !== requestedPage || raw.pageSize !== STOCK_PREP_SHORTAGE_PAGE_SIZE
    || !Array.isArray(raw.items) || raw.items.length > STOCK_PREP_SHORTAGE_PAGE_SIZE || raw.items.length > raw.total
    || raw.reviewCount > raw.total || raw.incompleteProjectCount > raw.projectCount
    || raw.incompleteProjects.length !== Math.min(200, raw.incompleteProjectCount)
    || raw.items.length !== Math.min(STOCK_PREP_SHORTAGE_PAGE_SIZE,
      Math.max(0, raw.total - (requestedPage - 1) * STOCK_PREP_SHORTAGE_PAGE_SIZE))) return null
  const incompleteProjects: StockPrepShortageIncompleteProject[] = []
  for (const entry of raw.incompleteProjects) {
    if (!isRecord(entry) || !isText(entry.projectNo)
      || (entry.reason !== 'pull_required' && entry.reason !== 'pull_incomplete')) return null
    incompleteProjects.push({ projectNo: entry.projectNo, reason: entry.reason })
  }
  if (raw.complete !== (raw.incompleteProjectCount === 0)) return null
  const items = raw.items.map(clampItem)
  if (items.some(item => item === null)) return null
  const typedItems = items as StockPrepShortageItem[]
  const projectDetailLimit: number = raw.projectDetailLimit
  const projectCount: number = raw.projectCount
  const pageReviews = typedItems.filter(item => item.status === 'review').length
  if (typedItems.some(item => item.projects.length !== Math.min(item.projectCount, projectDetailLimit)
    || item.projectCount > projectCount) || pageReviews > raw.reviewCount
    || typedItems.length - pageReviews > raw.total - raw.reviewCount) return null
  // Older servers have no coverage counts. A single page cannot reconstruct them.
  let codeMatch: StockPrepCodeMatch | null = null
  if (raw.codeMatch !== undefined) {
    if (!isRecord(raw.codeMatch)) return null
    const { distinctCodes, matchedCodes, missingCodeRows } = raw.codeMatch
    if (!isCount(distinctCodes) || !isCount(matchedCodes) || !isCount(missingCodeRows)
      || distinctCodes + missingCodeRows !== raw.total || matchedCodes > distinctCodes
      || matchedCodes < raw.total - raw.reviewCount) return null
    codeMatch = { distinctCodes, matchedCodes, missingCodeRows }
  }
  // Earlier servers returned an artificial zero for every item when the warehouse
  // could not be verified. Keep reliable demand, and withhold all derived figures.
  if (!raw.warehouseInStock) {
    for (const item of typedItems) {
      if (item.status !== 'ready') continue
      item.status = 'review'
      item.reason = 'warehouse_not_in_stock'
      item.netAvailable = item.shortage = item.inTransit = item.inTransitReason = null
      delete item.stockBasis
    }
  }
  return {
    inventorySnapshot: raw.inventorySnapshot,
    inventoryRemainingMs: raw.inventoryRemainingMs,
    dataAsOf: raw.dataAsOf,
    warehouseCode: raw.warehouseCode,
    warehouseInStock: raw.warehouseInStock,
    projectCount: raw.projectCount,
    excludedIssuedRowCount: raw.excludedIssuedRowCount,
    complete: raw.complete,
    incompleteProjectCount: raw.incompleteProjectCount,
    incompleteProjects,
    computedAt: raw.computedAt,
    resultVersion: raw.resultVersion,
    total: raw.total,
    reviewCount: raw.warehouseInStock ? raw.reviewCount : raw.total,
    codeMatch,
    projectDetailLimit: raw.projectDetailLimit,
    page: raw.page,
    pageSize: raw.pageSize,
    items: typedItems,
  }
}

function clampInventorySummary(raw: unknown): StockPrepInventorySummary | null {
  if (!isRecord(raw) || typeof raw.configured !== 'boolean' || !isNullableText(raw.reason)
    || typeof raw.hasSnapshot !== 'boolean' || !isNullableDate(raw.dataAsOf) || !isNullableDate(raw.finishedAt)
    || typeof raw.expired !== 'boolean' || !isCount(raw.count)) return null
  if (raw.configured && (!raw.hasSnapshot || !raw.dataAsOf || !raw.finishedAt || raw.reason !== null)) return null
  if (!raw.configured && (raw.reason !== 'not_configured' || raw.hasSnapshot)) return null
  return {
    configured: raw.configured,
    reason: raw.reason,
    hasSnapshot: raw.hasSnapshot,
    dataAsOf: raw.dataAsOf,
    finishedAt: raw.finishedAt,
    expired: raw.expired,
    count: raw.count,
  }
}

function clampConflictDetails(raw: unknown): StockPrepShortageConflictDetails | null {
  if (!isRecord(raw) || typeof raw.reason !== 'string'
    || !(STOCK_PREP_SHORTAGE_CONFLICT_REASONS as readonly string[]).includes(raw.reason)
    || !Array.isArray(raw.projects) || raw.projects.length > 20 || !raw.projects.every(isText)
    || !isCount(raw.affectedProjectCount) || raw.affectedProjectCount < raw.projects.length
    || typeof raw.retryable !== 'boolean') return null
  return {
    reason: raw.reason as StockPrepShortageConflictReason, projects: [...raw.projects],
    affectedProjectCount: raw.affectedProjectCount, retryable: raw.retryable,
  }
}

function clampRefreshConflict(reason: unknown): RefreshConflict | null {
  return reason === 'multiple_sources' || reason === 'source_config_invalid' || reason === 'source_changed'
    || reason === 'updating' ? reason : null
}

function clampRefreshFailure(status: number, reason: unknown): RefreshFailure | null {
  if ((status === 422 || status === 503) && reason === 'source_read_failed') return 'read'
  if (status === 422 && (reason === 'source_incomplete' || reason === 'source_contract_invalid')) return 'validation'
  return null
}

async function readEnvelope<T>(response: Response, clamp: (raw: unknown) => T | null, assertSession: () => void): Promise<T> {
  let payload: unknown = null
  try { payload = await response.json() } catch { payload = null }
  assertSession()
  const status = response.status
  const envelope = isRecord(payload) ? payload as unknown as IntegrationApiEnvelope<unknown> : null
  if (!response.ok || envelope?.ok === false) {
    const code = clampErrorCode(envelope?.error?.code)
    const details = status === 409 ? envelope?.error?.details : null
    const refresh = code === 'STOCK_PREP_INVENTORY_REFRESH_FAILED'
    throw new StockPreparationOrgShortageCallError(status, code, clampConflictDetails(details),
      refresh ? clampRefreshConflict(details?.reason) : null,
      refresh ? clampRefreshFailure(status, envelope?.error?.details?.reason) : null)
  }
  const data = envelope && envelope.ok === true ? clamp(envelope.data) : null
  if (!data) throw new StockPreparationOrgShortageCallError(status, null)
  return data
}

const BASE = '/api/integration/stock-preparation'

export function createStockPreparationOrgShortageApi(scope: IntegrationScope): StockPreparationOrgShortageApi {
  const { assertSession } = captureStockPrepSession()
  const { tenantId } = scope
  return {
    async getPage(page) {
      if (!Number.isSafeInteger(page) || page < 1) throw new StockPreparationOrgShortageCallError(400, null)
      const suffix = buildQueryString({ tenantId, page, pageSize: STOCK_PREP_SHORTAGE_PAGE_SIZE })
      const response = await apiFetch(`${BASE}/shortage?${suffix}`, { cache: 'no-store', assertSession })
      return readEnvelope(response, raw => clampPage(raw, page), assertSession)
    },
    async refreshInventory() {
      const response = await apiFetch(`${BASE}/inventory/refresh`, { method: 'POST', assertSession })
      return readEnvelope(response, clampInventorySummary, assertSession)
    },
  }
}

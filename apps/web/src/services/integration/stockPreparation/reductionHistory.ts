import type { IntegrationScope } from '../workbench'
import type { StockPreparationDispatchRegisteredTarget, StockPreparationProjectBatch } from './bomSnapshotDiff'
import { parseStockPreparationConfirmResponse } from './confirmApi'
import { postPrivateDecision, readPrivatePage } from './privateRead'

interface ReductionAllocation {
  recordId: string
  recordVersion: number
  afterVersion: number
  model: string
  beforeQuantity: number
  reduceBy: number
  afterQuantity: number
}

interface ReductionReceipt extends StockPreparationProjectBatch {
  operationId: string
  committedAt: string
  snapshotLineId: string
  designUnit: string
  beforeQuantity: number
  requestedReduction: number
  afterQuantity: number
  allocations: ReductionAllocation[]
}

export interface ReductionHistoryPage {
  registeredTarget: StockPreparationDispatchRegisteredTarget
  page: { index: number; next: number | null }
  rows: ReductionReceipt[]
}

interface HistoryQuery {
  projectNo: string
  index: number
  batch?: StockPreparationProjectBatch
}

const pageSize = 20
const operationIdPattern = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid reduction history')
}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
}

function label(value: unknown): value is string {
  return typeof value === 'string' && !!value && value === value.trim() && !/[\p{Cc}\u2028\u2029]/u.test(value)
}

export function isReductionOperationId(value: unknown): value is string {
  return label(value) && operationIdPattern.test(value)
}

function integer(value: unknown, minimum = 1): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= minimum
}

function parseAllocation(value: unknown): ReductionAllocation {
  check(exact(value, ['recordId', 'recordVersion', 'afterVersion', 'model', 'beforeQuantity', 'reduceBy', 'afterQuantity']))
  const { recordId, recordVersion, afterVersion, model, beforeQuantity, reduceBy, afterQuantity } = value
  check(label(recordId) && label(model) && integer(recordVersion) && integer(afterVersion)
    && integer(beforeQuantity) && integer(reduceBy, 0) && integer(afterQuantity)
    && beforeQuantity - reduceBy === afterQuantity && afterVersion === recordVersion + (reduceBy ? 1 : 0))
  return { recordId, recordVersion, afterVersion, model, beforeQuantity, reduceBy, afterQuantity }
}

function parseReceipt(value: unknown): ReductionReceipt {
  check(exact(value, ['operationId', 'committedAt', 'snapshotBatchId', 'snapshotVersion', 'snapshotLineId',
    'designUnit', 'beforeQuantity', 'requestedReduction', 'afterQuantity', 'allocations']))
  const { operationId, committedAt, snapshotBatchId, snapshotVersion, snapshotLineId, designUnit,
    beforeQuantity, requestedReduction, afterQuantity } = value
  check(isReductionOperationId(operationId) && label(snapshotBatchId) && integer(snapshotVersion)
    && label(snapshotLineId) && label(designUnit) && integer(beforeQuantity) && integer(requestedReduction)
    && integer(afterQuantity) && beforeQuantity - requestedReduction === afterQuantity
    && typeof committedAt === 'string' && committedAt.length === 24 && Number.isFinite(Date.parse(committedAt))
    && new Date(committedAt).toISOString() === committedAt && Array.isArray(value.allocations))
  const allocations = value.allocations.map(parseAllocation)
  check(new Set(allocations.map(row => row.recordId)).size === allocations.length
    && allocations.reduce((n, row) => n + row.beforeQuantity, 0) === beforeQuantity
    && allocations.reduce((n, row) => n + row.reduceBy, 0) === requestedReduction)
  return { operationId, committedAt, snapshotBatchId, snapshotVersion, snapshotLineId, designUnit,
    beforeQuantity, requestedReduction, afterQuantity, allocations }
}

function inOrder(first: ReductionReceipt, second: ReductionReceipt): boolean {
  return first.snapshotVersion > second.snapshotVersion
    || (first.snapshotVersion === second.snapshotVersion && first.operationId < second.operationId)
}

// A page is a single proof. Never show partial quantities, mix registrations or
// interpret an empty continuation as an empty project after the list changes.
export function parseReductionHistory(data: unknown, query: HistoryQuery, previous?: ReductionHistoryPage): ReductionHistoryPage {
  check(exact(data, ['registeredTarget', 'page', 'rows']) && exact(data.registeredTarget, ['projectNo', 'sheetId', 'registrationId'])
    && exact(data.page, ['index', 'next']) && Array.isArray(data.rows))
  const { projectNo, sheetId, registrationId } = data.registeredTarget
  const { index, next } = data.page
  check(projectNo === query.projectNo && label(sheetId) && label(registrationId) && index === query.index
    && data.rows.length <= pageSize && (!index || data.rows.length > 0)
    && (next === null || (integer(next) && next === index + 1 && data.rows.length === pageSize)))
  const rows = data.rows.map(parseReceipt)
  let adjacentRows = rows
  if (previous) {
    check(previous.registeredTarget.sheetId === sheetId && previous.registeredTarget.registrationId === registrationId
      && previous.registeredTarget.projectNo === projectNo)
    if (index !== previous.page.index) {
      check(index > previous.page.index ? previous.page.next === index : next === previous.page.index)
      adjacentRows = index > previous.page.index ? [...previous.rows, ...rows] : [...rows, ...previous.rows]
    }
  }
  const batches = new Map<number, string>()
  const sources = new Set<string>()
  const operations = new Set<string>()
  for (const [i, row] of adjacentRows.entries()) {
    const { snapshotVersion, snapshotBatchId, snapshotLineId, operationId } = row
    const key = JSON.stringify([snapshotBatchId, snapshotLineId])
    check(!query.batch || (query.batch.snapshotBatchId === snapshotBatchId && query.batch.snapshotVersion === snapshotVersion))
    check(!operations.has(operationId) && !sources.has(key) && (!i || inOrder(adjacentRows[i - 1], row))
      && (!batches.has(snapshotVersion) || batches.get(snapshotVersion) === snapshotBatchId))
    batches.set(snapshotVersion, snapshotBatchId)
    operations.add(operationId)
    sources.add(key)
  }
  check(new Set(batches.values()).size === batches.size)
  return { registeredTarget: { projectNo, sheetId, registrationId }, page: { index, next }, rows }
}

function refreshPath(projectNo: string, index: number): string {
  check(label(projectNo) && projectNo !== '.' && projectNo !== '..' && integer(index, 0) && Number.isSafeInteger(index * pageSize))
  return `/api/integration/stock-preparation/projects/${encodeURIComponent(projectNo)}/refresh`
}

export async function readReductionHistory(
  scope: IntegrationScope, query: HistoryQuery, current: () => boolean, previous?: ReductionHistoryPage,
): Promise<ReductionHistoryPage> {
  const { projectNo, index, batch } = query
  const path = refreshPath(projectNo, index)
  const params = new URLSearchParams({ page: String(index) })
  if (scope.tenantId?.trim()) params.set('tenantId', scope.tenantId)
  if (batch) {
    check(label(batch.snapshotBatchId) && integer(batch.snapshotVersion))
    params.set('snapshotBatchId', batch.snapshotBatchId)
    params.set('snapshotVersion', String(batch.snapshotVersion))
  }
  return readPrivatePage(`${path}/reductions?${params}`, async response => {
    const data = await parseStockPreparationConfirmResponse<unknown>(response, { requireReceipt: true })
    return parseReductionHistory(data, query, previous)
  }, 'Reduction history session changed', current)
}

// The server derives the actor from the session. Never send a selection or reuse
// the write request to look up a receipt after the original session has ended.
export async function recoverMyReductions(
  scope: IntegrationScope, query: { projectNo: string; index: number; operationId?: string },
  current: () => boolean, previous?: ReductionHistoryPage,
): Promise<ReductionHistoryPage> {
  const { projectNo, index, operationId } = query
  const path = refreshPath(projectNo, index)
  check(operationId === undefined || (index === 0 && isReductionOperationId(operationId)))
  const body: Record<string, unknown> = { page: index }
  if (scope.tenantId?.trim()) body.tenantId = scope.tenantId
  if (operationId !== undefined) body.operationId = operationId
  return postPrivateDecision(`${path}/change-plans/recover-my-reductions`, body, async response => {
    const data = await parseStockPreparationConfirmResponse<unknown>(response, { requireReceipt: true })
    check(exact(data, ['view', 'registeredTarget', 'page', 'rows']) && data.view === 'my_reductions')
    const { registeredTarget, page, rows } = data
    const result = parseReductionHistory({ registeredTarget, page, rows }, { projectNo, index }, previous)
    check(operationId === undefined || (result.rows.length === 1 && result.rows[0].operationId === operationId))
    return result
  }, current, 'Reduction receipt session changed')
}

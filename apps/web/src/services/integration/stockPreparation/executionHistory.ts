import { STOCK_PREP_PULL_BATCH_LABEL_MAX } from './pullBatch'
import {
  STOCK_PREP_UNFINISHED_EXECUTION_STATUSES,
  type StockPrepRecoveryBatchLink as BatchLink,
  type StockPrepRefreshExecution,
} from './refreshRecovery'

export interface ExecutionHistoryItem extends Pick<StockPrepRefreshExecution,
  'id' | 'status' | 'finishedAt' | 'verifiedAt' | 'verifiedResult' | 'written' | 'attemptedWrites' | 'recoverable' | 'closedMode'> {
  startedAt: string
  preCloseStatus?: 'running' | 'partial' | 'failed' | 'aborted'
  binding: Pick<StockPrepRefreshExecution['binding'], 'changePlanBound'>
  batch?: BatchLink | null
  writeCounts?: { created: number; updated: number; inactive: number }
}

export interface ExecutionHistoryPage {
  items: ExecutionHistoryItem[]
  total: number
  nextCursor: string | null
}

const statuses = [...STOCK_PREP_UNFINISHED_EXECUTION_STATUSES, 'succeeded', 'verified_closed']
const results = ['landed', 'nothing_landed', 'mixed', 'unknown']
const closedModes = ['self_verified', 'puller_verified', 'runbook', 'legacy_runbook']

function check(condition: unknown): asserts condition {
  if (!condition) throw new TypeError()
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

// Only the writer's acknowledged counts describe this execution. An ADD can update an existing
// row, and a recovery close does not rewrite the original counts. Never substitute plannedCounts.
function confirmedWriteCounts(raw: Record<string, unknown>): ExecutionHistoryItem['writeCounts'] {
  const { counts, written, attemptedWrites, errorCodes } = raw
  if (raw.status !== 'succeeded' || !count(written) || attemptedWrites !== written || !record(counts)
    || raw.abortCode != null || raw.preCloseStatus != null
    || (errorCodes != null && (!Array.isArray(errorCodes) || errorCodes.length !== 0))
    || ('failed' in counts && counts.failed !== 0)) return
  if (!['created', 'updated', 'inactive'].every(key => Object.prototype.hasOwnProperty.call(counts, key))) return
  const { created, updated, inactive } = counts
  if (!count(created) || !count(updated) || !count(inactive) || created + updated + inactive !== written) return
  return { created, updated, inactive }
}

// The store serializes all three clocks with toISOString(). Reject dates JS would silently roll forward.
function timestamp(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 24) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

function batchLink(raw: unknown): BatchLink | null {
  if (raw === null) return null
  check(record(raw))
  const { batchNo, label, status } = raw
  const hasGroup = Object.prototype.hasOwnProperty.call(raw, 'groupRef')
  if (batchNo === null && label === null && status === null) {
    check(!hasGroup)
    return { batchNo, label, status }
  }
  check(count(batchNo) && batchNo > 0 && typeof status === 'string' && ['open', 'closed', 'void'].includes(status))
  check(typeof label === 'string' && label.length <= STOCK_PREP_PULL_BATCH_LABEL_MAX)
  // Only the ledger's formatted label is displayable. Never reconstruct it from a nearby execution's date.
  const match = /^第([1-9]\d*)批(?:（推定）|（(?:推定，)?(\d{4}-\d{2}-\d{2})）)?$/.exec(label)
    ?? /^Batch ([1-9]\d*)(?: \(inferred\)| \((?:inferred, )?(\d{4}-\d{2}-\d{2})\))?$/.exec(label)
  check(match && match[1] === String(batchNo) && (!match[2] || timestamp(match[2] + 'T00:00:00.000Z')))
  if (!hasGroup) return { batchNo, label, status }
  const { groupRef } = raw
  check(typeof groupRef === 'string' && /^pbg_[0-9a-f]{64}$/.test(groupRef))
  return { batchNo, label, status, groupRef }
}

// A batch may have closed or been voided between page reads. Do not show
// contradictory states as two distinct allocations, or silently keep the first.
function checkBatchGroups(items: ExecutionHistoryItem[]) {
  const groups = new Map<string, BatchLink>()
  for (const { batch } of items) {
    if (!batch?.groupRef) continue
    const prior = groups.get(batch.groupRef)
    if (prior) check(prior.batchNo === batch.batchNo && prior.label === batch.label && prior.status === batch.status)
    else groups.set(batch.groupRef, batch)
  }
}

function historyItem(raw: unknown): ExecutionHistoryItem {
  check(record(raw))
  const { id, status, startedAt, finishedAt, verifiedAt, verifiedResult, closedMode, recoverable, written, attemptedWrites, binding } = raw
  check(typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(id))
  check(typeof status === 'string' && statuses.includes(status))
  check(typeof recoverable === 'boolean' && (status === 'running' || recoverable === STOCK_PREP_UNFINISHED_EXECUTION_STATUSES.includes(status)))
  check(timestamp(startedAt) && (finishedAt === null || timestamp(finishedAt)))
  check(verifiedAt === null || timestamp(verifiedAt))
  check(verifiedResult === null || (typeof verifiedResult === 'string' && results.includes(verifiedResult)))
  check(closedMode === null || (typeof closedMode === 'string' && closedModes.includes(closedMode)))
  // Migrations 103 and 106: a legacy runbook keeps its recorded result, defaulting only missing ones to 'unknown'.
  check((status === 'running') === (finishedAt === null))
  const closed = status === 'verified_closed'
  check(closed === (verifiedAt !== null) && closed === (verifiedResult !== null) && closed === (closedMode !== null))
  check((written === null || count(written)) && (attemptedWrites === null || count(attemptedWrites)))
  if (closedMode === 'self_verified') check(verifiedResult === 'nothing_landed' && written === 0 && attemptedWrites === 0)
  if (closedMode === 'runbook') check(verifiedResult === 'unknown')
  if (closedMode === 'puller_verified') check(verifiedResult !== 'unknown')
  check(record(binding) && typeof binding.changePlanBound === 'boolean')
  const item: ExecutionHistoryItem = {
    id, status, startedAt, finishedAt, verifiedAt, verifiedResult, closedMode, recoverable, written, attemptedWrites,
    binding: { changePlanBound: binding.changePlanBound },
  }
  // Older lists omit the field. Migration 106 backfilled legacy closes as 'unrecorded'.
  const { preCloseStatus } = raw
  if (preCloseStatus != null) {
    check(closed)
    if (preCloseStatus !== 'unrecorded') {
      check(preCloseStatus === 'running' || preCloseStatus === 'partial' || preCloseStatus === 'failed' || preCloseStatus === 'aborted')
      if (closedMode === 'self_verified') check(preCloseStatus === 'failed' || preCloseStatus === 'aborted')
      item.preCloseStatus = preCloseStatus
    }
  }
  if (Object.prototype.hasOwnProperty.call(raw, 'batch')) item.batch = batchLink(raw.batch)
  const writeCounts = confirmedWriteCounts(raw)
  if (writeCounts) item.writeCounts = writeCounts
  return item
}

// A zero-attempt finish and recovery cell P3 keep the original plan confirmed without a reverse
// execution link. P8 also records nothing_landed, but the failed run still owns its confirmation.
export function retainedConfirmation(item: ExecutionHistoryItem): boolean {
  return item.binding.changePlanBound && (item.closedMode === 'self_verified'
    || (item.closedMode === 'puller_verified' && item.preCloseStatus === 'running' && item.verifiedResult === 'nothing_landed'))
}

/** Pass null for a fresh read. Only append to the page returned for this same project and request scope. */
export function mergeExecutionHistory(previous: ExecutionHistoryPage | null, response: unknown): ExecutionHistoryPage {
  try {
    check(record(response))
    const { items: page, total, nextCursor } = response
    check(Array.isArray(page) && page.length <= 20 && count(total) && total <= 5000)
    check(page.length > 0 || total === 0)
    const items = previous ? [...previous.items] : []
    if (previous) {
      check(previous.total === total && previous.nextCursor !== null && previous.nextCursor === items[items.length - 1]?.id)
    }
    // The store pages by started_at DESC, id DESC. A cursor names the last execution, never the batch.
    const seen = new Set(items.map(item => item.id))
    for (const raw of page) {
      const item = historyItem(raw)
      check(!seen.has(item.id))
      const prior = items[items.length - 1]
      if (prior) {
        check(prior.startedAt > item.startedAt || (prior.startedAt === item.startedAt && prior.id > item.id))
        check(('batch' in prior) === ('batch' in item))
      }
      seen.add(item.id)
      items.push(item)
    }
    if (nextCursor === null) check(items.length === total)
    else check(typeof nextCursor === 'string' && items.length < total && nextCursor === items[items.length - 1]?.id)
    checkBatchGroups(items)
    return { items, total, nextCursor }
  } catch {
    // Keep transport details and unexpected response values out of the UI and any error telemetry.
    throw new Error('Invalid execution history')
  }
}

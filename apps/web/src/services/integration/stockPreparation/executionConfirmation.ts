import { parseStockPreparationConfirmResponse, StockPreparationConfirmApiError } from './confirmApi'
import { sharedScopeRefusal } from './refreshReadAccess'

/** A private, read-only projection of the plan originally confirmed for one execution. */
export type ReadExecutionConfirmation = (projectNo: string, executionId: string, query: { recordCursor: number }) => Promise<unknown>
export interface ExecutionConfirmationCalls { readExecutionConfirmation: ReadExecutionConfirmation }

type CellValue = string | number | boolean | null
const machineFieldIds = new Set(['componentCode', 'componentName', 'componentSpec', 'material', 'sourceVersion', 'rawQuantity', 'totalQuantity'])
// Mirrors the extension namespace's forbidden content keys. Installed PLM ownership is checked on the server.
const forbiddenExtensionSuffixes = new Set(['rows', 'records', 'data', 'values', 'content', 'sample', 'payload', 'payloadtemplate', 'rawsql', 'sql', 'query', 'storedprocedure'])
interface ConfirmedRecord {
  key: string
  fields: Record<string, { before: CellValue; after: CellValue }>
}
// One queue item may cover several records. These times describe the queue,
// not PLM receipt, deferral, dispatch or completion.
interface ConfirmationQueueEvidence {
  firstOpenedAt: string
  lastOpenedAt: string
  holdCount: number
  directCount: number
  candidateCount: number
  relationshipCount: number
}
export interface ExecutionConfirmationPage {
  executionId: string
  planFingerprint: string
  confirmedAt: string
  recordCount: number
  recordCursor: number
  nextCursor: number | null
  records: ConfirmedRecord[]
  queueEvidence?: ConfirmationQueueEvidence
}

function check(condition: unknown): asserts condition {
  if (!condition) throw new Error('Invalid execution confirmation')
}

function object(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function exact(value: unknown, keys: string[]): value is Record<string, unknown> {
  return object(value) && Object.keys(value).length === keys.length
    && keys.every(key => Object.prototype.hasOwnProperty.call(value, key))
}

function timestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length === 24 && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString() === value
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 5000
}

const evidenceKeys: (keyof ConfirmationQueueEvidence)[] = [
  'firstOpenedAt', 'lastOpenedAt', 'holdCount', 'directCount', 'candidateCount', 'relationshipCount',
]
function parseQueueEvidence(value: unknown, confirmedAt: string): ConfirmationQueueEvidence {
  check(exact(value, evidenceKeys))
  const { firstOpenedAt, lastOpenedAt, holdCount, directCount, candidateCount, relationshipCount } = value
  check(timestamp(firstOpenedAt) && timestamp(lastOpenedAt) && firstOpenedAt <= lastOpenedAt && lastOpenedAt <= confirmedAt)
  check(count(holdCount) && holdCount > 0 && count(directCount) && count(candidateCount) && count(relationshipCount))
  check(holdCount === directCount + candidateCount + relationshipCount)
  check(holdCount > 1 || firstOpenedAt === lastOpenedAt)
  return { firstOpenedAt, lastOpenedAt, holdCount, directCount, candidateCount, relationshipCount }
}

export async function parseExecutionConfirmationResponse(response: Response): Promise<unknown> {
  if (!response.ok) {
    // Surface only a lost shared grant. A missing plan, its fields and any server
    // error text stay private, even if the server sends a detailed error envelope.
    if ([401, 403, 501, 503].includes(response.status)) {
      const refusal = await parseStockPreparationConfirmResponse(response).then(() => null, sharedScopeRefusal)
      if (refusal) throw new StockPreparationConfirmApiError(refusal.status, refusal.code, null)
    }
    throw new Error('Execution confirmation unavailable')
  }
  const payload: unknown = await response.json().catch(() => null)
  check(exact(payload, ['ok', 'data']) && payload.ok === true)
  return payload.data
}

function cell(value: unknown): value is CellValue {
  return value === null || typeof value === 'boolean' || typeof value === 'string'
    || (typeof value === 'number' && Number.isFinite(value))
}

function recordKey(value: unknown): value is string {
  if (typeof value !== 'string' || !value.trim() || value === 'prototype' || Object.prototype.hasOwnProperty.call(Object.prototype, value)) return false
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index)
    if (code < 32 || (code >= 127 && code <= 159)) return false
  }
  return true
}

/** Accept only full, contiguous pages of the same immutable plan. A refusal discards the entire view. */
export function mergeExecutionConfirmation(
  previous: ExecutionConfirmationPage | null, executionId: string, response: unknown,
): ExecutionConfirmationPage {
  const hasEvidence = object(response) && Object.prototype.hasOwnProperty.call(response, 'queueEvidence')
  const keys = ['executionId', 'planFingerprint', 'confirmedAt', 'recordCount', 'recordCursor', 'nextCursor', 'records']
  if (hasEvidence) keys.push('queueEvidence')
  check(exact(response, keys))
  const { planFingerprint, confirmedAt, recordCount, recordCursor, nextCursor, records } = response
  check(response.executionId === executionId && /^[A-Za-z0-9_.:-]{1,128}$/.test(executionId))
  check(typeof planFingerprint === 'string' && /^[a-f0-9]{64}$/.test(planFingerprint))
  check(timestamp(confirmedAt))
  const queueEvidence = hasEvidence ? parseQueueEvidence(response.queueEvidence, confirmedAt) : undefined
  check(typeof recordCount === 'number' && Number.isInteger(recordCount) && recordCount >= 1 && recordCount <= 5000)
  check(typeof recordCursor === 'number' && recordCursor === (previous ? previous.nextCursor : 0))
  if (previous) {
    check(previous.executionId === executionId && previous.planFingerprint === planFingerprint
      && previous.confirmedAt === confirmedAt && previous.recordCount === recordCount)
    check(evidenceKeys.every(key => previous.queueEvidence?.[key] === queueEvidence?.[key]))
  }
  const start = recordCursor
  check(start < recordCount && start === (previous?.records.length ?? 0))
  check(Array.isArray(records) && records.length === Math.min(20, recordCount - start))
  const expectedNext = start + records.length < recordCount ? start + records.length : null
  check(nextCursor === expectedNext)
  const result = previous ? [...previous.records] : []
  const seen = new Set(result.map(record => record.key))
  for (const row of records) {
    check(exact(row, ['key', 'fields']) && recordKey(row.key) && !seen.has(row.key))
    check(object(row.fields) && Object.keys(row.fields).length > 0)
    const fields: ConfirmedRecord['fields'] = Object.create(null)
    for (const [id, pair] of Object.entries(row.fields)) {
      check(machineFieldIds.has(id) || (/^ext_[a-z][a-zA-Z0-9]{0,63}$/.test(id) && !forbiddenExtensionSuffixes.has(id.slice(4).toLowerCase())))
      check(exact(pair, ['before', 'after']) && cell(pair.before) && cell(pair.after))
      fields[id] = { before: pair.before, after: pair.after }
    }
    seen.add(row.key)
    result.push({ key: row.key, fields })
  }
  return {
    executionId, planFingerprint, confirmedAt, recordCount, recordCursor, nextCursor: expectedNext, records: result,
    ...(queueEvidence ? { queueEvidence } : {}),
  }
}

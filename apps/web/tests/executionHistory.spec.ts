// @vitest-environment node
import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
import { mergeExecutionHistory, retainedConfirmation, type ExecutionHistoryPage } from '../src/services/integration/stockPreparation/executionHistory'
import { mergeExecutionConfirmation, parseExecutionConfirmationResponse } from '../src/services/integration/stockPreparation/executionConfirmation'

const require = createRequire(import.meta.url)
const { createFakeRefreshDb }: {
  createFakeRefreshDb(): { insertOne(table: string, row: object): Promise<unknown> }
} = require('../../../plugins/plugin-integration-core/__tests__/support/stock-preparation-refresh-store-kit.cjs')
const { createStockPreparationContinuationStore, REFRESH_STORE_TABLES }: {
  createStockPreparationContinuationStore(options: object): unknown
  REFRESH_STORE_TABLES: { execution: string }
} = require('../../../plugins/plugin-integration-core/lib/stock-preparation-continuation-store.cjs')
const { listExecutionsRead }: {
  listExecutionsRead(ctx: object, query: object, options?: object): Promise<unknown>
} = require('../../../plugins/plugin-integration-core/lib/stock-preparation-execution-recovery.cjs')
const { world }: {
  world(): {
    ctx: { scope: object }
    execute(records: object[]): Promise<string>
    confirm(records: object[]): Promise<string>
    begin(planId: string): Promise<{ id: string; intentDigest: string }>
    finish(run: { id: string }, status: string, written: number): Promise<unknown>
    store: { closeExecution(input: object, options: object): Promise<unknown> }
  }
} = require('../../../plugins/plugin-integration-core/__tests__/support/stock-preparation-execution-confirmation-kit.cjs')
const { readExecutionConfirmation }: {
  readExecutionConfirmation(ctx: object, request: object): Promise<unknown>
} = require('../../../plugins/plugin-integration-core/lib/stock-preparation-execution-confirmation.cjs')
const { formatPullBatchLabel }: {
  formatPullBatchLabel(options: object): string
} = require('../../../plugins/plugin-integration-core/lib/stock-preparation-pull-batch.cjs')

const now = '2026-12-18T00:00:00.000Z'
const earlier = '2026-12-17T00:00:00.000Z'
const batch = { batchNo: 2, status: 'closed', label: '第2批（2026-12-18）' }
const unavailable = { batchNo: null, status: null, label: null }
const execution = {
  id: 'exec_c', status: 'failed', startedAt: now, finishedAt: now, verifiedAt: null,
  verifiedResult: null, closedMode: null, recoverable: true, written: 0, attemptedWrites: 1,
  binding: { changePlanBound: true },
}
const closed = {
  ...execution, status: 'verified_closed', verifiedAt: now, verifiedResult: 'unknown',
  closedMode: 'legacy_runbook', recoverable: false,
}

function page(items: unknown[], total = items.length, nextCursor: string | null = null) {
  return { items, total, nextCursor }
}

function invalid(response: unknown, prior: ExecutionHistoryPage | null = null) {
  expect(() => mergeExecutionHistory(prior, response)).toThrow(/^Invalid execution history$/)
}

describe('execution history', () => {
  it.each([
    ['succeeded', 2, null, true],
    ['failed', 0, null, false],
    ['aborted', 0, null, false],
    ['running', 0, 'nothing_landed', false],
    ['failed', 1, 'nothing_landed', true],
    ['partial', 1, 'mixed', true],
    ['running', 0, 'landed', true],
    ['running', 0, 'unknown', true],
  ] as const)('preserves the closure path and original binding for %s (%i reported, %s)', async (status, written, result, readable) => {
    const fixture = world()
    const records = [1, 2].map(i => ({
      recordId: 'private_' + i, key: 'part-' + i, fields: { totalQuantity: { before: i, after: i + 1 } },
    }))
    const run = await fixture.begin(await fixture.confirm(records))
    if (status !== 'running') await fixture.finish(run, status, written)
    if (result) {
      const landed = result === 'landed' ? 2 : result === 'mixed' ? 1 : 0
      await fixture.store.closeExecution({
        ...fixture.ctx.scope, executionId: run.id, mode: result === 'unknown' ? 'runbook' : 'puller_verified',
        closedBy: 'private-reader', runbookRef: 'private-ticket',
        lease: { leaseId: 'new-lease', leaseRunId: 'new-run', fencingEpoch: 2 },
        classification: {
          result, intentDigest: run.intentDigest, landedRecordIds: records.slice(0, landed).map(row => row.recordId),
          counts: { intended: 2, landed }, landedAddCount: 0, verifiedCreatedRows: 0,
        },
      }, { holderWithin: vi.fn(), auditWithin: vi.fn() })
    }
    const list = await listExecutionsRead({ ...fixture.ctx, actorId: 'reader', audit: { append: vi.fn() } }, {})
    const [item] = mergeExecutionHistory(null, list).items
    expect(item.preCloseStatus).toBe(status === 'succeeded' ? undefined : status)
    expect(retainedConfirmation(item)).toBe(!readable)
    expect(item.written).toBe(status === 'running' ? null : written)
    expect(JSON.stringify(item)).not.toMatch(/private|part-|intentDigest|runbookRef/)
    const read = readExecutionConfirmation(fixture.ctx, { executionId: item.id })
    if (readable) await expect(read).resolves.toMatchObject({ recordCount: 2 })
    else await expect(read).rejects.toMatchObject({ status: 404 })
  })

  it('keeps absent and unrecorded pre-close states unknown and rejects inconsistent or private tokens', () => {
    for (const preCloseStatus of [null, 'unrecorded']) {
      expect(mergeExecutionHistory(null, page([{ ...closed, preCloseStatus }])).items[0]).toStrictEqual(closed)
    }
    for (const item of [
      { ...closed, preCloseStatus: 'private' }, { ...closed, preCloseStatus: 'succeeded' },
      { ...execution, preCloseStatus: 'failed' },
      { ...closed, closedMode: 'self_verified', verifiedResult: 'nothing_landed', attemptedWrites: 0, preCloseStatus: 'partial' },
    ]) invalid(page([item]))
  })

  it('reads the exact bound plan across two pages without putting confirmed values on the execution list', async () => {
    const fixture = world()
    const records = Array.from({ length: 21 }, (_, i) => ({
      recordId: 'private_' + String(i).padStart(2, '0'), key: 'part-' + i,
      fields: { totalQuantity: { before: i, after: i + 1 }, componentSpec: { before: null, after: 'synthetic-spec' } },
    }))
    const executionId = await fixture.execute(records)
    const list = await listExecutionsRead({ ...fixture.ctx, actorId: 'puller', audit: { append: vi.fn() } }, {})
    expect(JSON.stringify(list)).not.toMatch(/synthetic-spec|private_|part-|planFingerprint|queueEvidence|firstOpenedAt/)
    const [linked] = mergeExecutionHistory(null, list).items
    expect(linked.id).toBe(executionId)
    expect(linked.binding.changePlanBound).toBe(true)
    const read = async (recordCursor: number) => {
      const data = await readExecutionConfirmation(fixture.ctx, { executionId: linked.id, recordCursor: String(recordCursor) })
      return parseExecutionConfirmationResponse(new Response(JSON.stringify({ ok: true, data })))
    }
    const first = mergeExecutionConfirmation(null, linked.id, await read(0))
    expect(first.nextCursor).toBe(20)
    expect(first.queueEvidence).toEqual({
      firstOpenedAt: first.confirmedAt, lastOpenedAt: first.confirmedAt,
      holdCount: records.length, directCount: records.length, candidateCount: 0, relationshipCount: 0,
    })
    const last = mergeExecutionConfirmation(first, linked.id, await read(first.nextCursor!))
    expect(last.queueEvidence).toEqual(first.queueEvidence)
    expect(last.nextCursor).toBeNull()
    expect(last.records).toEqual(records.map(({ key, fields }) => ({ key, fields })))
    expect(first.records).toHaveLength(20)
  })

  it('consumes the audited list and its real cursor order over synthetic in-memory store rows', async () => {
    const db = createFakeRefreshDb()
    const scope = { tenantId: 'tenant_history', sheetId: 'sheet_history', projectNo: 'order_history' }
    const append = vi.fn()
    const ctx = {
      store: createStockPreparationContinuationStore({ db }), scope, actorId: 'reader', audit: { append },
      consult: { lock: { state: { leaseLive: true }, generation: { leaseId: 'exec_c' } } },
    }
    for (const id of ['exec_b', 'exec_c', 'exec_z']) {
      await db.insertOne(REFRESH_STORE_TABLES.execution, {
        id, tenant_id: scope.tenantId, sheet_id: scope.sheetId, project_no: scope.projectNo,
        write_scope_key: 'history', lane: 'small_apply', lease_run_id: 'run-' + id, lease_id: id,
        fencing_epoch: 1, generation: 1, generation_token: 'generation', token_revision: 'rev',
        plan_digest: 'a'.repeat(64), planned_counts: {}, refresh_binding: { changePlanId: 'plan' },
        started_by: 'puller', started_at: id === 'exec_z' ? earlier : now, status: 'running',
      })
    }
    const options = { batchLinkOf: async (id: string) => ({
      linked: true, ...batch, sourceDigest: 'a'.repeat(32), batchId: id === 'exec_b' ? 'pbat_other' : 'pbat_original',
      history: { executionRef: 'small:run-' + id, lane: 'small_apply', origin: 'live', displayDay: '2026-12-18' },
    }) }
    const first = mergeExecutionHistory(null, await listExecutionsRead(ctx, { limit: 1 }, options))
    const groupRef = first.items[0].batch?.groupRef
    expect(groupRef).toMatch(/^pbg_[a-f0-9]{64}$/)
    expect(first).toEqual(page([{
      ...execution, status: 'running', finishedAt: null, recoverable: false, written: null, attemptedWrites: null,
      batch: { ...batch, groupRef },
    }], 3, 'exec_c'))
    const last = mergeExecutionHistory(first, await listExecutionsRead(ctx, { cursor: first.nextCursor }, options))
    expect(last.items.map(item => [item.id, item.recoverable])).toEqual([['exec_c', false], ['exec_b', true], ['exec_z', true]])
    expect(last.items[1].batch?.groupRef).not.toBe(groupRef)
    expect(last.items[2].batch?.groupRef).toBe(groupRef)
    expect(JSON.stringify(last)).not.toMatch(/pbat_|run-exec|sourceDigest|tenant_history/)
    expect(JSON.stringify(append.mock.calls)).not.toContain('pbg_')
    expect(last.nextCursor).toBeNull()
    expect(first.items).toHaveLength(1)
    expect(append).toHaveBeenCalledTimes(2)
  })

  it('scopes the same ledger id to one tenant, registered sheet and project, independently of the reader', async () => {
    const base = { tenantId: 'tenant_history', sheetId: 'sheet_history', projectNo: 'order_history' }
    async function groupFor(scope: typeof base, actorId = 'reader') {
      const db = createFakeRefreshDb()
      await db.insertOne(REFRESH_STORE_TABLES.execution, {
        id: 'exec_same', tenant_id: scope.tenantId, sheet_id: scope.sheetId, project_no: scope.projectNo,
        write_scope_key: 'history', lane: 'small_apply', lease_run_id: 'same-run', lease_id: 'same-lease',
        fencing_epoch: 1, generation: 1, generation_token: 'generation', token_revision: 'rev',
        plan_digest: 'a'.repeat(64), planned_counts: {}, refresh_binding: { changePlanId: 'plan' },
        started_by: 'puller', started_at: now, status: 'running',
      })
      const audit = { append: vi.fn() }
      const result = await listExecutionsRead({
        store: createStockPreparationContinuationStore({ db }), scope, actorId, audit,
        consult: { lock: { state: { leaseLive: false }, generation: { leaseId: null } } },
      }, {}, { batchLinkOf: async () => ({
        linked: true, ...batch, batchId: 'pbat_shared', sourceDigest: 'a'.repeat(32),
        history: { executionRef: 'small:same-run', lane: 'small_apply', origin: 'live', displayDay: '2026-12-18' },
      }) })
      const token = mergeExecutionHistory(null, result).items[0].batch?.groupRef
      expect(token).toMatch(/^pbg_[a-f0-9]{64}$/)
      expect(JSON.stringify(result)).not.toMatch(/pbat_shared|same-run|tenant_history|sheet_history|order_history/)
      expect(JSON.stringify(audit.append.mock.calls)).not.toMatch(/pbg_|pbat_shared|same-run/)
      return token
    }
    const ref = await groupFor(base)
    expect(await groupFor(base, 'second-reader')).toBe(ref)
    expect(new Set([
      ref, await groupFor({ ...base, tenantId: 'another-tenant' }),
      await groupFor({ ...base, sheetId: 'another-sheet' }),
      await groupFor({ ...base, projectNo: 'another-order' }),
    ]).size).toBe(4)
  })

  it('retains only the display fields and keeps absent, unlinked and unavailable batches distinct', () => {
    const raw = {
      ...execution, binding: { changePlanBound: true, continuationCount: 8, extra: 'hidden' },
      counts: { add: 10 }, errorCodes: ['hidden'], abortCode: 'hidden', extra: 'hidden',
    }
    const off = mergeExecutionHistory(null, { ...page([raw]), extra: 'hidden' })
    expect(off).toStrictEqual(page([execution]))
    expect(off.items[0]).not.toHaveProperty('batch')
    for (const link of [null, unavailable, batch]) {
      const input = { ...raw, batch: link && { ...link, extra: 'hidden' } }
      expect(mergeExecutionHistory(null, page([input]))).toStrictEqual(page([{ ...execution, batch: link }]))
    }
  })

  it('preserves distinct executions even if a void batch ordinal is reused', () => {
    const items = [
      { ...execution, batch },
      { ...execution, id: 'exec_b', batch: { ...batch, status: 'void' } },
      { ...execution, id: 'exec_a', batch: null },
    ]
    expect(mergeExecutionHistory(null, page(items))).toStrictEqual(page(items))
  })

  it('keeps verified batch groups distinct across pages even when the number and label were reused', () => {
    const groupRef = 'pbg_' + 'a'.repeat(64)
    const first = mergeExecutionHistory(null, page([{ ...execution, batch: { ...batch, groupRef, raw: 'private' } }], 3, execution.id))
    const next = mergeExecutionHistory(first, page([
      { ...execution, id: 'exec_b', batch: { ...batch, groupRef: 'pbg_' + 'b'.repeat(64), status: 'void' } },
      { ...execution, id: 'exec_a', batch: { ...batch, groupRef } },
    ], 3))
    expect(next.items.map(item => item.batch)).toStrictEqual([
      { ...batch, groupRef }, { ...batch, groupRef: 'pbg_' + 'b'.repeat(64), status: 'void' }, { ...batch, groupRef },
    ])
    for (const different of [
      { ...batch, status: 'open' }, { ...batch, label: '第2批' }, { ...batch, batchNo: 1, label: '第1批' },
    ]) {
      invalid(page([{ ...execution, id: 'exec_b', batch: { ...different, groupRef } }, { ...execution, id: 'exec_a', batch }], 3), first)
    }
    expect(first.items).toHaveLength(1)
  })

  it('never accepts a raw, malformed or unverified grouping key', () => {
    for (const groupRef of [null, '', 7, 'pbat_' + 'a'.repeat(32), 'pbg_' + 'a'.repeat(63), 'pbg_' + 'f'.repeat(64) + '\n']) {
      invalid(page([{ ...execution, batch: { ...batch, groupRef } }]))
    }
    invalid(page([{ ...execution, batch: { ...unavailable, groupRef: 'pbg_' + 'a'.repeat(64) } }]))
  })

  it('projects only acknowledged writes from the audited execution, independently of the plan and batch label', async () => {
    const db = createFakeRefreshDb()
    const scope = { tenantId: 'tenant_history', sheetId: 'sheet_history', projectNo: 'order_history' }
    const append = vi.fn()
    const counts = { created: 2, updated: 3, inactive: 1 }
    await db.insertOne(REFRESH_STORE_TABLES.execution, {
      id: 'exec_ok', tenant_id: scope.tenantId, sheet_id: scope.sheetId, project_no: scope.projectNo,
      lane: 'small_apply', write_scope_key: 'history', lease_run_id: 'run', lease_id: 'exec_ok',
      fencing_epoch: 1, generation: 1, generation_token: 'generation', token_revision: 'rev',
      plan_digest: 'a'.repeat(64), refresh_binding: {}, started_by: 'puller',
      started_at: now, finished_at: now, status: 'succeeded',
      planned_counts: { add: 9, update: 1, inactive: 0 }, written: 6, attempted_writes: 6,
      counts: { ...counts, held: 1, skipped: 2, failed: 0, extra: 'private' }, error_codes: [],
    })
    const result = await listExecutionsRead({
      store: createStockPreparationContinuationStore({ db }), scope, actorId: 'reader', audit: { append },
      consult: { lock: { state: { leaseLive: false }, generation: { leaseId: null } } },
    }, {})
    const [item] = mergeExecutionHistory(null, result).items
    expect(item.writeCounts).toStrictEqual(counts)
    expect(item.written).toBe(6)
    expect(item).not.toHaveProperty('batch')
    expect(JSON.stringify(item)).not.toMatch(/private|plannedCounts|skipped|held|failed/)
    expect(append).toHaveBeenCalledTimes(1)
  })

  it('keeps zero writes explicit and omits unverifiable breakdowns without losing the execution', () => {
    const zero = { created: 0, updated: 0, inactive: 0 }
    const ok = { ...execution, status: 'succeeded', recoverable: false, attemptedWrites: 0 }
    expect(mergeExecutionHistory(null, page([{ ...ok, counts: zero }])).items[0].writeCounts).toEqual(zero)
    for (const counts of [
      undefined, null, [], {}, { created: 0, updated: 0 }, { add: 0, update: 0, inactive: 0 },
      { ...zero, failed: 1 }, { ...zero, failed: null }, { ...zero, updated: 1 }, Object.create(zero),
      ...[-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '0', null, false].map(created => ({ ...zero, created })),
    ]) {
      const result = mergeExecutionHistory(null, page([{ ...ok, counts, plannedCounts: zero }]))
      expect(result).toStrictEqual(page([ok]))
    }
  })

  it('does not infer writes from incomplete, failed or subsequently closed executions', () => {
    const counts = { created: 1, updated: 0, inactive: 0 }
    const done = { ...execution, status: 'succeeded', recoverable: false, written: 1 }
    for (const item of [
      ...['partial', 'aborted', 'failed'].map(status => ({ ...execution, status, written: 1 })),
      ...[true, false].map(recoverable => ({ ...done, status: 'running', finishedAt: null, recoverable })),
      { ...closed, written: 1 }, { ...closed, written: 1, closedMode: 'puller_verified', verifiedResult: 'landed' },
      { ...done, written: null }, { ...done, attemptedWrites: null }, { ...done, attemptedWrites: 2 },
      { ...done, abortCode: 'private' }, { ...done, errorCodes: ['private'] }, { ...done, errorCodes: 'private' },
    ]) {
      const [result] = mergeExecutionHistory(null, page([{ ...item, counts }])).items
      expect(result).not.toHaveProperty('writeCounts')
      expect(result.written).toBe(item.written)
      expect(JSON.stringify(result)).not.toContain('private')
    }
  })

  it('accepts the ledger formatter in both locales, formats and origins', () => {
    for (const locale of ['zh-CN', 'en']) {
      for (const labelFormat of ['ordinal', 'ordinal_date']) {
        for (const kind of ['live', 'inferred']) {
          const label = formatPullBatchLabel({ kind, n: 2, day: '2024-02-29', locale, labelFormat })
          const input = page([{ ...execution, batch: { ...batch, status: 'open', label } }])
          expect(mergeExecutionHistory(null, input)).toStrictEqual(input)
        }
      }
    }
  })

  it('preserves null counts and distinguishes all supported finishes and closure results', () => {
    for (const item of [
      ...['partial', 'aborted', 'failed'].map(status => ({ ...execution, status })),
      { ...execution, status: 'succeeded', written: null, attemptedWrites: null, recoverable: false },
      closed, { ...closed, verifiedResult: 'mixed' }, { ...closed, closedMode: 'runbook' },
      { ...closed, closedMode: 'self_verified', verifiedResult: 'nothing_landed', attemptedWrites: 0 },
      ...['landed', 'mixed', 'nothing_landed'].map(verifiedResult => ({ ...closed, verifiedResult, closedMode: 'puller_verified' })),
    ]) {
      expect(mergeExecutionHistory(null, page([item]))).toStrictEqual(page([item]))
    }
  })

  it('rejects unknown or inconsistent states and clock shapes without leaking the input', () => {
    for (const value of [
      null, [], {}, { ...execution, id: ' ' }, { ...execution, id: 'invalid/input' }, { ...execution, status: 'new_state' },
      { ...execution, recoverable: false }, { ...execution, recoverable: 'true' }, { ...execution, finishedAt: null },
      { ...execution, status: 'running' }, { ...execution, startedAt: null }, { ...execution, startedAt: '2026-02-30T00:00:00.000Z' },
      { ...execution, finishedAt: 'unreadable' }, { ...execution, verifiedAt: now }, { ...execution, verifiedResult: 'landed' },
      { ...execution, closedMode: 'runbook' }, { ...closed, closedMode: 'invalid' }, { ...closed, verifiedResult: 'unprovable' },
      { ...closed, verifiedAt: null }, { ...closed, verifiedResult: null }, { ...closed, closedMode: null },
      { ...closed, closedMode: 'runbook', verifiedResult: 'landed' }, { ...closed, closedMode: 'puller_verified' },
      { ...closed, closedMode: 'self_verified', verifiedResult: 'nothing_landed' },
      { ...execution, binding: null }, { ...execution, binding: { changePlanBound: 1 } },
      { get id() { throw new Error('hidden') } },
    ]) invalid(page([value]))
  })

  it('never coerces missing or malformed counts to zero', () => {
    for (const value of [undefined, -1, 2.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, '0', false]) {
      invalid(page([{ ...execution, written: value }]))
      invalid(page([{ ...execution, attemptedWrites: value }]))
      invalid({ ...page([execution]), total: value })
    }
  })

  it('rejects malformed batch links and a change in batch visibility', () => {
    for (const value of [
      undefined, {}, [], { ...batch, status: 'unknown' }, { ...batch, batchNo: 0 }, { ...batch, batchNo: 3 },
      { ...batch, label: 'hidden' }, { ...batch, label: 'Batch 2 (2025-02-29)' }, { ...batch, label: null },
      { ...unavailable, status: 'closed' },
    ]) invalid(page([{ ...execution, batch: value }]))
    const linked = { ...execution, id: 'exec_b', batch: null }
    invalid(page([execution, linked]))
    invalid(page([linked], 2), mergeExecutionHistory(null, page([execution], 2, execution.id)))
  })

  it('rejects empty progress, totals inconsistent with pagination and mismatched cursors', () => {
    expect(mergeExecutionHistory(null, page([]))).toStrictEqual(page([]))
    const oversized = Array.from({ length: 21 }, (_, i) => ({ ...execution, id: 'exec_' + (99 - i) }))
    for (const response of [
      null, {}, [], { ...page([execution]), items: null }, { items: [execution], total: 1 },
      page([], 1), page([], 0, 'exec_c'), page([execution], 0), page([execution], 2),
      page([execution], 1, execution.id), page([execution], 2, 'exec_a'), page(oversized),
      page([execution], 5001, execution.id),
    ]) invalid(response)
    invalid(page([]), mergeExecutionHistory(null, page([])))
  })

  it('rejects reversed order, duplicate identifiers, cursor cycles and total drift without mutating earlier pages', () => {
    const b = { ...execution, id: 'exec_b' }
    const a = { ...execution, id: 'exec_a' }
    const first = mergeExecutionHistory(null, page([execution], 4, execution.id))
    const second = mergeExecutionHistory(first, page([b], 4, b.id))
    invalid(page([b, execution]))
    invalid(page([execution, { ...execution, startedAt: earlier }]))
    invalid(page([{ ...execution, startedAt: earlier }, b]))
    invalid(page([a], 3), second)
    invalid(page([a], 5, a.id), second)
    invalid(page([a], 4, execution.id), second)
    invalid(page([{ ...execution, startedAt: earlier }], 4, execution.id), second)
    invalid(page([{ ...a, id: 'exec_d' }], 4, 'exec_d'), second)
    invalid(page([a, b], 4), second)
    expect(second).toStrictEqual(page([execution, b], 4, b.id))
  })
})

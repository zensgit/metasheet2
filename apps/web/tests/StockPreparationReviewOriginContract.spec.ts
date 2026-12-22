import { createRequire } from 'node:module'
import { describe, expect, it, vi } from 'vitest'
import { mergeExecutionConfirmation, parseExecutionConfirmationResponse } from '../src/services/integration/stockPreparation/executionConfirmation'
import { reviewOriginFor, stockPrepChangePlanPageUsable, type StockPrepChangePlanPage } from '../src/services/integration/stockPreparation/refreshChangePlan'

// Run both sides of the private read contract over the real in-memory confirmation
// and recovery transactions. Only a separately registered review changes the fingerprint.
const require = createRequire(import.meta.url)
const { world }: {
  world(): {
    ctx: { scope: object }
    execute(rows: object[]): Promise<string>
    confirm(rows: object[]): Promise<string>
    begin(planId: string): Promise<{ id: string; intentDigest: string }>
    finish(run: { id: string }, status: string, written: number): Promise<unknown>
    store: {
      closeExecution(input: object, options: object): Promise<unknown>
      readGovernanceRows(scope: object): Promise<{ changePlans: object[] }>
    }
  }
} = require('../../../plugins/plugin-integration-core/__tests__/support/stock-preparation-execution-confirmation-kit.cjs')
const { readExecutionConfirmation }: {
  readExecutionConfirmation(ctx: object, request: object): Promise<unknown>
} = require('../../../plugins/plugin-integration-core/lib/stock-preparation-execution-confirmation.cjs')
const { readChangePlanCurrent, createReadReceiptStore }: {
  readChangePlanCurrent(ctx: object, query: object): Promise<StockPrepChangePlanPage>
  createReadReceiptStore(input: object): unknown
} = require('../../../plugins/plugin-integration-core/lib/stock-preparation-refresh-decisions.cjs')

function record(index: number) {
  return {
    recordId: 'row_' + String(index).padStart(2, '0'), key: 'SYN-ORIGINAL-' + index,
    fields: { totalQuantity: { before: 4, after: 6, afterCanonical: '6' } },
  }
}

describe('original confirmation and recovered review interoperability', () => {
  it.each([
    ['original', 'succeeded'], ['original', 'landed'],
    ['recovery', 'mixed'], ['recovery', 'unknown'], ['recovery', 'landed'],
  ] as const)('keeps the full confirmation across two pages for %s / %s', async (kind, result) => {
    const fixture = world()
    const { scope } = fixture.ctx
    await fixture.execute([record(99)])
    const records = Array.from({ length: 21 }, (_, index) => record(index))
    const originalId = await fixture.confirm(records)
    const execution = await fixture.begin(originalId)
    if (result === 'succeeded') await fixture.finish(execution, 'succeeded', records.length)
    else {
      if (kind === 'recovery') await fixture.finish(execution, 'partial', 1)
      await fixture.store.closeExecution({
        ...scope, executionId: execution.id, closedBy: 'synthetic-reviewer',
        ...(result === 'unknown' ? { mode: 'runbook', runbookRef: 'TICKET-1' } : { mode: 'puller_verified' }),
        lease: { leaseId: 'lease-recovery', leaseRunId: 'run-recovery', fencingEpoch: 2 },
        classification: {
          result, intentDigest: execution.intentDigest, landedAddCount: 0, verifiedCreatedRows: 0,
          landedRecordIds: result === 'mixed' ? [records[0].recordId] : [],
        },
      }, { holderWithin: vi.fn(), auditWithin: vi.fn() })
    }
    const { changePlans } = await fixture.store.readGovernanceRows(scope)
    expect(changePlans).toHaveLength(1)
    expect(JSON.stringify(changePlans)).not.toMatch(/reviewOrigin|SYN-ORIGINAL|totalQuantity/)
    const append = vi.fn()
    const readSheetRows = vi.fn(async () => [])
    const response = await readChangePlanCurrent({
      ...fixture.ctx, actorId: 'reader', readSheetRows, audit: { append },
      receipts: createReadReceiptStore({ storage: new Map() }),
      consult: {
        ok: true, pilot: { enabled: true }, continuations: [], executions: [], holds: [], changePlans,
        lock: { state: { leaseLive: false, leaseHeld: false }, generation: { leaseId: null } },
        state: { holdSetFingerprint: null, lastComputationSourceContentDigest: null }, decisionVersionObserved: 1,
      },
    }, {})
    const page = JSON.parse(JSON.stringify(response)) as StockPrepChangePlanPage
    expect(stockPrepChangePlanPageUsable(page)).toBe(true)
    const plan = page.current.written!
    const origin = reviewOriginFor(plan)
    const included = result === 'mixed' ? 1 : 21
    expect(origin).toMatchObject({ kind, result, included, executionId: execution.id, expected: { recordCount: 21 } })
    expect(plan.recordCount).toBe(included + 1)
    expect(plan.records.some(row => row.key === 'SYN-ORIGINAL-99' && row.fields?.totalQuantity.reviewOnly)).toBe(true)
    expect(plan.contentMatchesWrite).toBe(false)
    expect(plan.id === originalId).toBe(kind === 'original')
    expect(Object.keys(page.readReceipt!.holds)).toEqual([plan.id])
    expect(append).toHaveBeenCalledOnce()
    expect(JSON.stringify([append.mock.calls, page.readReceipt])).not.toMatch(/reviewOrigin|SYN-ORIGINAL|TICKET-1|totalQuantity/)
    const read = async (recordCursor: number) => {
      const data = await readExecutionConfirmation(fixture.ctx, { executionId: origin!.executionId, recordCursor })
      return parseExecutionConfirmationResponse(new Response(JSON.stringify({ ok: true, data })))
    }
    const first = mergeExecutionConfirmation(null, execution.id, await read(0))
    expect(first).toMatchObject(origin!.expected)
    expect(first.planFingerprint === plan.planFingerprint).toBe(kind === 'original')
    const complete = mergeExecutionConfirmation(first, execution.id, await read(first.nextCursor!))
    expect(complete).toMatchObject(origin!.expected)
    expect(complete.records.map(row => row.key)).toEqual(records.map(row => row.key))
    expect(readSheetRows).toHaveBeenCalledOnce()
  })
})

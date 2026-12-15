import { describe, expect, it } from 'vitest'
import { executeStockHandoffList, executeStockHandoffStatus } from '../../src/commands/stock/handoff.js'
import { executeStockQueueList } from '../../src/commands/stock/queue.js'
import { executeStockStatus } from '../../src/commands/stock/status.js'
import {
  BATCHES_PATH,
  HANDOFF_PATH,
  QUEUE_PATH,
  READY_PATH,
  expectFailure,
  filteredPendingQueue,
  handoff,
  harness,
  invoke,
  pendingQueue,
  readiness,
  response,
  unconfiguredHandoff,
} from './helpers.js'

describe('C07 stock status', () => {
  it('reads ledger, unfiltered queue and handoff once in order', async () => {
    const h = harness({
      [READY_PATH]: readiness(),
      [QUEUE_PATH]: pendingQueue(),
      [HANDOFF_PATH]: handoff(),
    })
    expect(await invoke(h, executeStockStatus, { projectNo: 'DEMO-01' })).toBe(0)
    expect(h.calls).toEqual([
      { method: 'GET', path: READY_PATH },
      { method: 'GET', path: QUEUE_PATH },
      { method: 'GET', path: HANDOFF_PATH },
    ])
    expect(h.json()).toEqual({
      schemaVersion: 1,
      ok: true,
      command: 'stock status',
      data: {
        ledger: { ready: true, missingFieldCount: 0 },
        pending: 2,
        parked: 1,
        handoff: {
          state: 'in_progress',
          configured: true,
          currentStep: 'prep_entry',
          stepIndex: 0,
          stepCount: 3,
          isCurrentHandler: true,
        },
      },
    })
    expect(h.stderr()).toBe('')
  })
})

describe('C08 stock queue list', () => {
  it('filters on the server and limits only displayed rows', async () => {
    const filteredPath = `${QUEUE_PATH}&status=pending`
    const h = harness({ [READY_PATH]: readiness(), [filteredPath]: filteredPendingQueue() })
    expect(await invoke(h, executeStockQueueList, {
      projectNo: 'DEMO-01', status: 'pending', limit: 1,
    })).toBe(0)
    expect(h.calls.map((call) => call.path)).toEqual([READY_PATH, filteredPath])
    expect(h.calls[1].path).not.toContain('limit')
    const result = h.json()
    expect(result.data).toMatchObject({
      projectNo: 'DEMO-01',
      status: 'pending',
      matched: 2,
      shown: 1,
      truncated: true,
      byStatus: { pending: 2, confirmed: 0, superseded: 0 },
      parked: 0,
    })
    expect(result.data.rows).toHaveLength(1)
    expect(result.data.rows[0].resolutionAction).toBeNull()
    expect(Object.keys(result.data.rows[0]).sort()).toEqual([
      'conflictType', 'decisionId', 'resolutionAction', 'status',
    ])
  })

  it('defaults to 20 display rows without sending a limit or status', async () => {
    const rows = Array.from({ length: 21 }, (_, index) => ({
      decisionId: `DEC-${index + 1}`,
      conflictType: 'missing_value',
      status: 'pending',
      resolutionAction: null,
    }))
    const h = harness({
      [READY_PATH]: readiness(),
      [QUEUE_PATH]: response({ ok: true, rowCount: 21, byStatus: { pending: 21 }, parkedCount: 0, rows }),
    })
    expect(await invoke(h, executeStockQueueList, { projectNo: 'DEMO-01' })).toBe(0)
    expect(h.calls.map((call) => call.path)).toEqual([READY_PATH, QUEUE_PATH])
    expect(h.json().data).toMatchObject({ matched: 21, shown: 20, truncated: true, status: null })
    expect(h.json().data.rows).toHaveLength(20)
  })
})

describe('C09 unavailable ledger and queue', () => {
  it('stops before queue and handoff when the ledger is not ready', async () => {
    const h = harness({ [READY_PATH]: readiness(false) })
    expect(await invoke(h, executeStockStatus, { projectNo: 'DEMO-01' })).toBe(6)
    expect(h.calls).toEqual([{ method: 'GET', path: READY_PATH }])
    expectFailure(h, 'stock status', 'LEDGER_NOT_READY', 'ledger')
    expect(h.stdout()).not.toContain('"pending":0')
  })

  it.each([
    [409, 'LEDGER_NOT_READY'],
    [413, 'LIST_LIMIT_EXCEEDED'],
  ])('stops after queue HTTP %i without partial success', async (status, code) => {
    const h = harness({
      [READY_PATH]: readiness(),
      [QUEUE_PATH]: { status, json: { ok: false, error: { message: 'raw server detail' } } },
    })
    expect(await invoke(h, executeStockStatus, { projectNo: 'DEMO-01' })).toBe(6)
    expect(h.calls.map((call) => call.path)).toEqual([READY_PATH, QUEUE_PATH])
    expectFailure(h, 'stock status', code, 'queue')
    expect(h.stdout()).not.toContain('raw server detail')
    expect(h.stdout()).not.toContain('"data"')
  })
})

describe('C10 project handoff states', () => {
  it('keeps queue counts but nulls turn fields when handoff is not configured', async () => {
    const h = harness({
      [READY_PATH]: readiness(),
      [QUEUE_PATH]: pendingQueue(),
      [HANDOFF_PATH]: unconfiguredHandoff(),
    })
    expect(await invoke(h, executeStockStatus, { projectNo: 'DEMO-01' })).toBe(0)
    expect(h.json().data).toMatchObject({
      pending: 2,
      parked: 1,
      handoff: {
        state: 'not_configured', configured: false, currentStep: null,
        stepIndex: null, stepCount: 0, isCurrentHandler: null,
      },
    })
  })

  it('treats the terminal step as in progress until completed is true', async () => {
    const h = harness({
      [HANDOFF_PATH]: handoff({
        stepIndex: 2, currentStepKey: 'final_review', terminal: true,
        completed: false, isCurrentHandler: false,
      }),
    })
    expect(await invoke(h, executeStockHandoffStatus, { projectNo: 'DEMO-01' })).toBe(0)
    expect(h.calls).toEqual([{ method: 'GET', path: HANDOFF_PATH }])
    expect(h.json().data).toMatchObject({
      state: 'in_progress', currentStep: 'final_review', stepIndex: 2, stepCount: 3,
    })
    h.deps.json = false
    expect(await executeStockHandoffStatus({ projectNo: 'DEMO-01' }, h.deps)).toBe(0)
    expect(h.stdout()).toContain('第 3 / 3 步 · 终审')
  })

  it('reports completed only for a completed response', async () => {
    const h = harness({
      [HANDOFF_PATH]: handoff({
        stepIndex: 3, currentStepKey: null, terminal: false,
        completed: true, isCurrentHandler: false,
      }),
    })
    expect(await invoke(h, executeStockHandoffStatus, { projectNo: 'DEMO-01' })).toBe(0)
    expect(h.json().data).toMatchObject({
      state: 'completed', currentStep: null, stepIndex: 3, stepCount: 3, isCurrentHandler: false,
    })
  })
})

describe('C11 handoff failure discards queue results', () => {
  it.each([
    [401, 3, 'AUTH_REQUIRED'],
    [403, 4, 'FORBIDDEN'],
    [501, 7, 'SERVICE_UNAVAILABLE'],
  ])('maps handoff HTTP %i without treating it as unconfigured', async (status, exitCode, code) => {
    const h = harness({
      [READY_PATH]: readiness(),
      [QUEUE_PATH]: pendingQueue(),
      [HANDOFF_PATH]: { status, json: { ok: false, error: { message: 'sensitive server detail' } } },
    })
    expect(await invoke(h, executeStockStatus, { projectNo: 'DEMO-01' })).toBe(exitCode)
    expectFailure(h, 'stock status', code, 'handoff')
    expect(h.stdout()).not.toContain('"pending":2')
    expect(h.stdout()).not.toContain('not_configured')
    expect(h.stdout()).not.toContain('sensitive server detail')
  })

  it('maps a handoff timeout to exit 7', async () => {
    const timeout = new Error('token and raw timeout detail')
    timeout.name = 'TimeoutError'
    const h = harness({
      [READY_PATH]: readiness(),
      [QUEUE_PATH]: pendingQueue(),
      [HANDOFF_PATH]: timeout,
    })
    expect(await invoke(h, executeStockStatus, { projectNo: 'DEMO-01' })).toBe(7)
    expectFailure(h, 'stock status', 'TIMEOUT', 'handoff')
    expect(h.json().error.retryable).toBe(true)
  })
})

describe('C12 handoff batch list', () => {
  it.each([
    [false, '不可用'],
    [true, '当前没有可见的交接批次'],
  ])('preserves available=%s for an empty list', async (available, text) => {
    const h = harness({ [BATCHES_PATH]: response({ available, canCreate: false, batches: [] }) })
    h.deps.json = false
    expect(await invoke(h, executeStockHandoffList, { sheetId: 'demo-sheet' })).toBe(0)
    expect(h.calls).toEqual([{ method: 'GET', path: BATCHES_PATH }])
    expect(h.stdout()).toContain(text)
    expect(h.stdout()).not.toContain('功能已启用')
    expect(h.stdout()).not.toContain('全部办结')
  })

  it('projects only batch id, step and status without reading details', async () => {
    const h = harness({
      [BATCHES_PATH]: response({
        available: true,
        canCreate: true,
        batches: [{
          id: 'BATCH-01', stepKey: 'process', status: 'open',
          projectNo: 'DEMO-01', rows: [{ material: 'secret-material' }],
        }],
      }),
    })
    expect(await invoke(h, executeStockHandoffList, { sheetId: 'demo-sheet' })).toBe(0)
    expect(h.calls).toHaveLength(1)
    expect(h.json().data).toEqual({
      available: true,
      batches: [{ id: 'BATCH-01', stepKey: 'process', status: 'open' }],
    })
    expect(h.stdout()).not.toContain('secret-material')
    expect(h.stdout()).not.toContain('DEMO-01')
  })
})

describe('C16 real zero and default handoff cursor', () => {
  it('preserves a leading-zero project number containing slash without claiming existence', async () => {
    const projectNo = '0DEMO-01/02'
    const queuePath = '/api/integration/stock-preparation/confirmation-decisions?projectNo=0DEMO-01%2F02'
    const handoffPath = '/api/integration/stock-preparation/handoff?projectNo=0DEMO-01%2F02'
    const h = harness({
      [READY_PATH]: readiness(),
      [queuePath]: response({ ok: true, rowCount: 0, byStatus: {}, parkedCount: 0, rows: [] }),
      [handoffPath]: handoff({ projectNo, stepIndex: 0, completed: false, isCurrentHandler: false }),
    })
    expect(await invoke(h, executeStockStatus, { projectNo })).toBe(0)
    expect(h.calls.map((call) => call.path)).toEqual([READY_PATH, queuePath, handoffPath])
    expect(h.json().data).toMatchObject({
      pending: 0,
      parked: 0,
      handoff: { state: 'in_progress', stepIndex: 0, currentStep: 'prep_entry' },
    })
    expect(h.stdout()).not.toContain('项目存在')
    expect(h.stdout()).not.toContain('"state":"completed"')
  })
})

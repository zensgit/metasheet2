import { describe, expect, it } from 'vitest'
import { executeStockHandoffList } from '../../src/commands/stock/handoff.js'
import { executeStockQueueList } from '../../src/commands/stock/queue.js'
import { executeStockStatus } from '../../src/commands/stock/status.js'
import {
  HANDOFF_PATH,
  QUEUE_PATH,
  READY_PATH,
  expectFailure,
  handoff,
  harness,
  invoke,
  pendingQueue,
  readiness,
} from './helpers.js'

function queueResponse(queue: Record<string, unknown>) {
  return { status: 200, json: { ok: true, data: { ok: true, ...queue } } }
}

const validRow = {
  decisionId: 'DEC-001', conflictType: 'missing_value', status: 'pending', resolutionAction: null,
}

describe('C13 invalid successful responses', () => {
  it('rejects a non-JSON/HTML response fallback', async () => {
    const h = harness({ [READY_PATH]: { status: 200, json: '<html>secret response</html>' } })
    expect(await invoke(h, executeStockStatus, { projectNo: 'DEMO-01' })).toBe(1)
    expect(h.calls).toHaveLength(1)
    expectFailure(h, 'stock status', 'INVALID_RESPONSE', 'ledger')
    expect(h.stdout()).not.toContain('secret response')
  })

  it('rejects missing queue fields without manufacturing zeros', async () => {
    const h = harness({
      [READY_PATH]: readiness(),
      [QUEUE_PATH]: queueResponse({ rowCount: 0, byStatus: {}, rows: [] }),
    })
    expect(await invoke(h, executeStockStatus, { projectNo: 'DEMO-01' })).toBe(1)
    expect(h.calls.map((call) => call.path)).toEqual([READY_PATH, QUEUE_PATH])
    expectFailure(h, 'stock status', 'INVALID_RESPONSE', 'queue')
    expect(h.stdout()).not.toContain('"pending":0')
  })

  it('rejects unknown status keys and rows instead of dropping them', async () => {
    const h = harness({
      [READY_PATH]: readiness(),
      [QUEUE_PATH]: queueResponse({
        rowCount: 1,
        byStatus: { unknown: 1 },
        parkedCount: 0,
        rows: [{ ...validRow, status: 'unknown' }],
      }),
    })
    expect(await invoke(h, executeStockStatus, { projectNo: 'DEMO-01' })).toBe(1)
    expectFailure(h, 'stock status', 'INVALID_RESPONSE', 'queue')
    expect(h.stdout()).not.toContain('unknown')
  })

  it.each([
    [{ rowCount: 2, byStatus: { pending: 2 }, parkedCount: 0, rows: [validRow] }],
    [{ rowCount: 1, byStatus: { pending: 1 }, parkedCount: 1, rows: [validRow] }],
    [{ rowCount: 1, byStatus: { confirmed: 1 }, parkedCount: 0, rows: [validRow] }],
  ])('rejects inconsistent queue counts: %j', async (queue) => {
    const h = harness({ [READY_PATH]: readiness(), [QUEUE_PATH]: queueResponse(queue) })
    expect(await invoke(h, executeStockStatus, { projectNo: 'DEMO-01' })).toBe(1)
    expectFailure(h, 'stock status', 'INVALID_RESPONSE', 'queue')
    expect(h.stdout()).not.toContain('"data"')
  })

  it('requires the inner queue ok flag as well as the envelope ok flag', async () => {
    const h = harness({
      [READY_PATH]: readiness(),
      [QUEUE_PATH]: {
        status: 200,
        json: { ok: true, data: { ok: false, rowCount: 0, byStatus: {}, parkedCount: 0, rows: [] } },
      },
    })
    expect(await invoke(h, executeStockStatus, { projectNo: 'DEMO-01' })).toBe(1)
    expectFailure(h, 'stock status', 'INVALID_RESPONSE', 'queue')
  })
})

describe('C14 output redaction', () => {
  const token = 'TOKEN_TEST_MARKER_7f3c'
  const person = 'PERSON_TEST_MARKER_91d2'
  const material = 'MATERIAL_TEST_MARKER_52a8'
  const control = 'CONTROL_TEST_MARKER_64e0\u001b[31m'

  it('never forwards tokens, personal data, material values or control markers', async () => {
    const ready = readiness()
    Object.assign((ready.json as { data: Record<string, unknown> }).data, {
      token, owner: { name: person }, materialValue: material, control,
    })
    const queue = pendingQueue()
    const queueData = (queue.json as { data: { rows: Array<Record<string, unknown>> } }).data
    Object.assign(queueData, { token, materialValue: material, diagnostic: control })
    Object.assign(queueData.rows[0], { resolvedValue: material, notes: person, control })
    const projectHandoff = handoff()
    Object.assign((projectHandoff.json as { data: Record<string, unknown> }).data, {
      token, handlers: [person], materialValue: material, control,
    })
    const h = harness({
      [READY_PATH]: ready,
      [QUEUE_PATH]: queue,
      [HANDOFF_PATH]: projectHandoff,
    })
    expect(await invoke(h, executeStockStatus, { projectNo: 'DEMO-01' })).toBe(0)
    for (const output of [h.stdout(), h.stderr()]) {
      expect(output).not.toContain(token)
      expect(output).not.toContain(person)
      expect(output).not.toContain(material)
      expect(output).not.toContain(control)
      expect(output).not.toContain('\u001b')
    }
  })

  it('uses a fixed error when a thrown exception contains secrets', async () => {
    const h = harness({
      [READY_PATH]: readiness(),
      [QUEUE_PATH]: pendingQueue(),
      [HANDOFF_PATH]: new Error(`${token} ${person} ${material} ${control}`),
    })
    expect(await invoke(h, executeStockStatus, { projectNo: 'DEMO-01' })).toBe(7)
    expectFailure(h, 'stock status', 'SERVICE_UNAVAILABLE', 'handoff')
    expect(h.stdout()).not.toContain(token)
    expect(h.stdout()).not.toContain(person)
    expect(h.stdout()).not.toContain(material)
    expect(h.stdout()).not.toContain(control)
    expect(h.stderr()).toBe('')
  })

  it('rejects control characters in projected fields and emits no raw text', async () => {
    const h = harness({
      [READY_PATH]: readiness(),
      [QUEUE_PATH]: queueResponse({
        rowCount: 1,
        byStatus: { pending: 1 },
        parkedCount: 0,
        rows: [{ ...validRow, conflictType: `bad\n${control}` }],
      }),
    })
    h.deps.json = false
    expect(await invoke(h, executeStockQueueList, { projectNo: 'DEMO-01' })).toBe(1)
    expect(h.stdout()).toBe('')
    expect(h.stderr()).not.toContain(control)
    expect(h.stderr()).not.toContain('\u001b')
    expect(h.stderr()).toBe('确认队列返回的数据不符合约定。\n')
  })
})

describe('stock argument validation', () => {
  it.each(['', '../DEMO-01', '-DEMO-01', 'A'.repeat(81)])('rejects invalid project number %j before I/O', async (projectNo) => {
    const h = harness({})
    expect(await invoke(h, executeStockStatus, { projectNo })).toBe(2)
    expect(h.calls).toHaveLength(0)
    expectFailure(h, 'stock status', 'INVALID_ARGUMENT', 'input')
  })

  it.each([
    [{ projectNo: 'DEMO-01', status: 'unknown' }],
    [{ projectNo: 'DEMO-01', limit: 0 }],
    [{ projectNo: 'DEMO-01', limit: 201 }],
    [{ projectNo: 'DEMO-01', limit: 1.5 }],
    [{ projectNo: 'DEMO-01', limit: Number.NaN }],
  ])('rejects invalid queue options before ledger I/O: %j', async (options) => {
    const h = harness({})
    expect(await invoke(h, executeStockQueueList, options)).toBe(2)
    expect(h.calls).toHaveLength(0)
    expectFailure(h, 'stock queue list', 'INVALID_ARGUMENT', 'input')
  })

  it.each(['', '.', '..', 'sheet/child', 'sheet\\child', 'sheet\nid'])(
    'rejects invalid sheet path segment %j before I/O',
    async (sheetId) => {
      const h = harness({})
      expect(await invoke(h, executeStockHandoffList, { sheetId })).toBe(2)
      expect(h.calls).toHaveLength(0)
      expectFailure(h, 'stock handoff list', 'INVALID_ARGUMENT', 'input')
    },
  )
})

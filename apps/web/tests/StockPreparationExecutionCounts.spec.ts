import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import StockPreparationExecutionHistory from '../src/components/integration/stockPreparation/StockPreparationExecutionHistory.vue'
import { useLocale } from '../src/composables/useLocale'

const now = '2026-12-18T12:00:00.000Z'
const batch = { batchNo: 2, label: '第2批', status: 'closed' }
const success = {
  status: 'succeeded', startedAt: now, finishedAt: now, verifiedAt: null, verifiedResult: null,
  closedMode: null, recoverable: false, binding: { changePlanBound: false },
  written: 6, attemptedWrites: 6, counts: { created: 2, updated: 3, inactive: 1 },
  plannedCounts: { add: 912, update: 419 }, errorCodes: [],
}
let app: App | undefined

async function openHistory(items: unknown[], total = items.length, nextCursor: string | null = null) {
  const root = document.createElement('main')
  const listExecutions = vi.fn().mockResolvedValue({ items, total, nextCursor })
  useLocale().setLocale('zh-CN')
  const api = { listExecutions }
  app = createApp(() => h(StockPreparationExecutionHistory, { projectNo: 'SYN', api }))
  app.mount(root)
  root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-execution-history-toggle"]')!.click()
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
  expect(root.querySelectorAll('details'), root.textContent ?? '').toHaveLength(items.length)
  return { root, listExecutions }
}

afterEach(() => {
  app?.unmount()
  app = undefined
  localStorage.clear()
  sessionStorage.clear()
})

describe('write counts in execution history', () => {
  it('separates reused numbers only by verified ledger records, with local filters and no inferred totals', async () => {
    const first = { ...batch, groupRef: 'pbg_' + 'a'.repeat(64) }
    const reused = { ...batch, groupRef: 'pbg_' + 'b'.repeat(64), status: 'void' }
    const { root, listExecutions } = await openHistory([
      { ...success, id: 'exec_e', batch: first }, { ...success, id: 'exec_d', batch: reused },
      { ...success, id: 'exec_c', batch }, { ...success, id: 'exec_b', batch: null },
    ], 5, 'exec_b')
    const select = async (key: string, value: string) => {
      const control = root.querySelector<HTMLSelectElement>(`[data-testid="stock-prep-execution-history-${key}"]`)!
      expect(control).not.toBeNull()
      control.value = value
      control.dispatchEvent(new Event('change'))
      await nextTick()
    }
    const ledger = () => root.querySelector<HTMLSelectElement>('[data-testid="stock-prep-execution-history-ledger"]')
    const rows = () => [...root.querySelectorAll('details')].map(node => node.querySelector('dd:last-of-type')?.textContent)
    expect(ledger()).toBeNull()
    await select('filter', '2')
    expect(rows()).toEqual(['exec_e', 'exec_d', 'exec_c'])
    expect(root.textContent).toContain('同一批号对应 2 条批次记录')
    expect(ledger()?.options).toHaveLength(4)
    expect(root.innerHTML).not.toContain('pbg_')
    root.querySelector('summary')!.click()
    await nextTick()
    expect(root.querySelector('details[open]')).not.toBeNull()
    await select('ledger', '2')
    expect(rows()).toEqual(['exec_d'])
    expect(root.querySelector('details[open]')).toBeNull()
    expect(root.textContent).toContain('批次记录已作废')
    await select('ledger', 'unverified')
    expect(rows()).toEqual(['exec_c'])
    expect(root.textContent).toContain('归属未核实')
    await select('ledger', '1')
    expect(rows()).toEqual(['exec_e'])
    expect(listExecutions).toHaveBeenCalledTimes(1)
    listExecutions.mockResolvedValueOnce({ items: [{ ...success, id: 'exec_a', batch: first }], total: 5, nextCursor: null })
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-execution-history-more"]')!.click()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(rows()).toEqual(['exec_e', 'exec_a'])
    expect(ledger()?.value).toBe('1')
    expect(ledger()?.selectedOptions[0].textContent).toContain('2 次执行')
    expect(root.textContent).not.toContain('12 行')
    useLocale().setLocale('en')
    await nextTick()
    expect(ledger()?.selectedOptions[0].textContent).toContain('2 executions')
    await select('filter', 'none')
    expect(ledger()).toBeNull()
    expect(rows()).toEqual(['exec_b'])
    await select('filter', '2')
    expect(ledger()?.value).toBe('')
    expect(rows()).toHaveLength(4)
    expect(listExecutions).toHaveBeenCalledTimes(2)
    expect(JSON.stringify(localStorage)).not.toContain('pbg_')
    expect(JSON.stringify(sessionStorage)).not.toContain('pbg_')
  })

  it('withdraws a filtered batch when a later page contradicts its status, then reloads without stale filters', async () => {
    const first = { ...batch, groupRef: 'pbg_' + 'a'.repeat(64), status: 'open' }
    const reused = { ...batch, groupRef: 'pbg_' + 'b'.repeat(64), status: 'void' }
    const { root, listExecutions } = await openHistory([
      { ...success, id: 'exec_c', batch: first }, { ...success, id: 'exec_b', batch: reused },
    ], 3, 'exec_b')
    for (const [index, value] of ['2', '1'].entries()) {
      const control = root.querySelectorAll('select')[index]
      control.value = value
      control.dispatchEvent(new Event('change'))
      await nextTick()
    }
    expect(root.querySelectorAll('details')).toHaveLength(1)
    root.querySelector('summary')!.click()
    await nextTick()
    expect(root.querySelector('details[open]')).toBeTruthy()
    listExecutions.mockResolvedValueOnce({
      items: [{ ...success, id: 'exec_a', batch: { ...first, status: 'closed' } }], total: 3, nextCursor: null,
    })
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-execution-history-more"]')!.click()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(root.querySelector('[role="alert"]')?.textContent).toContain('请重读执行记录')
    expect(root.querySelector('select, details')).toBeNull()
    expect(root.textContent).not.toMatch(/exec_|已作废|未结束/)
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-execution-history-reload"]')!.click()
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(root.querySelectorAll('select')).toHaveLength(1)
    expect(root.querySelector('select')?.value).toBe('')
    expect(root.querySelectorAll('details')).toHaveLength(2)
    expect(root.querySelector('details[open]')).toBeNull()
    expect(listExecutions).toHaveBeenCalledTimes(3)
  })

  it('does not infer a group when only a number is available and distinguishes a missing link', async () => {
    const { root } = await openHistory([
      { ...success, id: 'exec_b', batch }, { ...success, id: 'exec_a', batch: { ...batch, status: 'void' } },
    ])
    const filter = root.querySelector('select')!
    filter.value = '2'
    filter.dispatchEvent(new Event('change'))
    await nextTick()
    expect(root.querySelectorAll('select')).toHaveLength(1)
    expect(root.textContent).toContain('仅有批号，无法确认是否属于同一次拉取')
    expect(root.querySelectorAll('details')).toHaveLength(2)
  })

  it('shows per-execution counts on the collapsed summaries, including zero, without merging reused labels', async () => {
    const { root, listExecutions } = await openHistory([
      { ...success, id: 'exec_c', batch },
      { ...success, id: 'exec_b', batch, written: 0, attemptedWrites: 0, counts: { created: 0, updated: 0, inactive: 0 } },
      { ...success, id: 'exec_a', batch: null, counts: { created: 0, updated: 6, inactive: 0 } },
    ])
    const breakdowns = () => [...root.querySelectorAll('summary [data-testid="stock-prep-execution-history-counts"]')]
      .map(node => [...node.children].map(child => child.textContent))
    expect(breakdowns()).toEqual([
      ['新增 2 行', '更新 3 行', '停用 1 行'],
      ['新增 0 行', '更新 0 行', '停用 0 行'],
      ['新增 0 行', '更新 6 行', '停用 0 行'],
    ])
    expect(root.querySelector('details[open]')).toBeNull()
    expect(root.textContent).toContain('物料总量或实际下发件数')
    expect(root.textContent).not.toMatch(/912|419/)
    const filter = root.querySelector<HTMLSelectElement>('select')!
    filter.value = '2'
    filter.dispatchEvent(new Event('change'))
    await nextTick()
    expect(breakdowns()).toHaveLength(2)
    useLocale().setLocale('en')
    await nextTick()
    expect(breakdowns()[0]).toEqual(['2 added', '3 updated', '1 deactivated'])
    expect(listExecutions).toHaveBeenCalledTimes(1)
  })

  it('distinguishes the original finish from a closure timestamp and keeps unknown history explicit', async () => {
    const closed = { ...success, status: 'verified_closed', verifiedAt: now, closedMode: 'puller_verified' }
    const { root, listExecutions } = await openHistory([
      { ...closed, id: 'exec_e', preCloseStatus: 'running', verifiedResult: 'landed', written: null, attemptedWrites: null },
      { ...closed, id: 'exec_d', preCloseStatus: 'partial', verifiedResult: 'mixed' },
      { ...closed, id: 'exec_c', preCloseStatus: 'failed', verifiedResult: 'nothing_landed', closedMode: 'self_verified', written: 0, attemptedWrites: 0 },
      { ...closed, id: 'exec_b', preCloseStatus: 'unrecorded', verifiedResult: 'unknown', closedMode: 'legacy_runbook' },
      { ...closed, id: 'exec_a', verifiedResult: 'nothing_landed' },
    ])
    const rows = [...root.querySelectorAll('details')]
    const summaries = () => rows.map(row => row.querySelector('summary')?.textContent)
    expect(summaries()[0]).toContain('全部已写入')
    expect(summaries()[1]).toContain('部分已写入')
    expect(summaries()[2]).toContain('自动关闭')
    expect(summaries()[3]).toContain('结果未知')
    expect(summaries()[4]).toContain('均未写入')
    expect(rows[0].textContent).toContain('以关闭时间补记')
    expect(rows[1].textContent).toContain('部分行已确认写入')
    expect(rows[1].textContent).toContain('执行结束时间')
    expect(rows[2].textContent).toContain('失败')
    for (const row of rows.slice(3)) {
      expect(row.textContent).toContain('关闭前状态未记录')
      expect(row.textContent).toContain('实际结束时间未核实')
    }
    useLocale().setLocale('en')
    await nextTick()
    expect(rows[0].textContent).toContain('recorded at closure')
    expect(summaries()[2]).toContain('Automatically closed')
    expect(rows[4].textContent).toContain('actual finish time is unknown')
    expect(listExecutions).toHaveBeenCalledTimes(1)
  })

  it('keeps unavailable, partial and closed outcomes distinct without turning missing numbers into zero', async () => {
    const { root } = await openHistory([
      { ...success, id: 'exec_e', counts: null },
      { ...success, id: 'exec_d', counts: { created: 2, updated: 3, inactive: 2 } },
      { ...success, id: 'exec_c', status: 'partial', recoverable: true, errorCodes: ['PRIVATE_ERROR'] },
      { ...success, id: 'exec_b', status: 'running', finishedAt: null, recoverable: true, written: null, attemptedWrites: null },
      { ...success, id: 'exec_a', status: 'verified_closed', closedMode: 'puller_verified', verifiedResult: 'mixed', verifiedAt: now },
    ])
    expect(root.querySelector('[data-testid="stock-prep-execution-history-counts"]')).toBeNull()
    const notes = [...root.querySelectorAll('[data-testid="stock-prep-execution-history-counts-unavailable"]')]
      .map(node => node.textContent)
    expect(notes).toHaveLength(5)
    expect(notes[0]).toContain('缺少可核实的分项统计')
    expect(notes[1]).toEqual(notes[0])
    expect(notes[2]).toContain('结果待核对')
    expect(notes[3]).toEqual(notes[2])
    expect(notes[4]).toContain('关闭时的核验结果')
    expect(root.textContent).toContain('计划写入的行部分已写入')
    expect(root.textContent).toContain('确认写入 — 行')
    expect(root.textContent).not.toMatch(/新增 0 行|PRIVATE_ERROR|912|419/)
  })
})

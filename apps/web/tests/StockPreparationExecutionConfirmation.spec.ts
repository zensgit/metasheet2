import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, shallowRef, type App } from 'vue'
import StockPreparationExecutionConfirmation from '../src/components/integration/stockPreparation/StockPreparationExecutionConfirmation.vue'
import StockPreparationExecutionHistory from '../src/components/integration/stockPreparation/StockPreparationExecutionHistory.vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { useLocale } from '../src/composables/useLocale'
import { mergeExecutionConfirmation, type ExecutionConfirmationCalls } from '../src/services/integration/stockPreparation/executionConfirmation'
import { createStockPrepRefreshQueueApi } from '../src/services/integration/stockPreparation/refreshQueue'
import { apiFetch } from '../src/utils/api'

vi.mock('../src/utils/api', () => ({ apiFetch: vi.fn() }))
const now = '2026-12-18T12:00:00.000Z'
const fingerprint = 'a'.repeat(64)
const queueEvidence = {
  firstOpenedAt: '2026-12-16T12:00:00.000Z', lastOpenedAt: '2026-12-17T12:00:00.000Z',
  holdCount: 3, directCount: 1, candidateCount: 1, relationshipCount: 1,
}
const privateValue = '合成示例-私有值'
function page(cursor = 0, total = 1, executionId = 'exec_c') {
  const records = Array.from({ length: Math.min(20, total - cursor) }, (_, index) => ({
    key: `SYN-${cursor + index}`, fields: { totalQuantity: { before: 2, after: 5 }, ext_finish: { before: null, after: privateValue } },
  }))
  return { executionId, planFingerprint: fingerprint, confirmedAt: now, recordCount: total, recordCursor: cursor,
    nextCursor: cursor + records.length < total ? cursor + records.length : null, records }
}
function history() {
  return {
    items: ['exec_c', 'exec_b', 'exec_a'].map(id => ({
      id, status: 'succeeded', startedAt: now, finishedAt: now, verifiedAt: null, verifiedResult: null,
      closedMode: null, recoverable: false, written: 1, attemptedWrites: 1, binding: { changePlanBound: id !== 'exec_a' },
    })), total: 3, nextCursor: null,
  }
}
type Reader = ExecutionConfirmationCalls['readExecutionConfirmation']
function service(reader?: Reader, list = history()) {
  return { listExecutions: vi.fn().mockResolvedValue(list), readExecutionConfirmation: reader }
}
const project = ref('SYN-A')
const api = shallowRef(service())
const shown = ref(true)
let app: App | null = null
let root: HTMLElement
const query = (id: string) => root.querySelector<HTMLElement>(`[data-testid="stock-prep-execution-${id}"]`)
const details = () => root.querySelectorAll<HTMLDetailsElement>('details')
async function flush() {
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
  // The panel sees every click first, and Vue then drops a click on a button that was attached in
  // the same millisecond. Nobody clicks that fast, but a test does: let the clock move on.
  const rendered = Date.now()
  while (Date.now() === rendered) await new Promise(resolve => setTimeout(resolve, 1))
}
async function click(element: Element | null) {
  expect(element).toBeTruthy()
  ;(element as HTMLElement).click()
  await flush()
}
async function mount(reader?: Reader, list = history()) {
  api.value = service(reader, list)
  app = createApp(() => shown.value ? h(StockPreparationExecutionHistory, { projectNo: project.value, api: api.value }) : null)
  app.mount(root)
  await click(query('history-toggle'))
}
function pending<T>() {
  let resolve!: (result: T) => void
  const promise = new Promise<T>(done => { resolve = done })
  return { promise, resolve }
}

beforeEach(() => {
  document.body.replaceChildren()
  root = document.createElement('main')
  document.body.append(root)
  localStorage.clear()
  sessionStorage.clear()
  useLocale().setLocale('zh-CN')
  shown.value = true
  project.value = 'SYN-A'
  vi.clearAllMocks()
})
afterEach(() => { app?.unmount(); app = null; root.remove(); vi.restoreAllMocks() })

describe('execution confirmation opened from an original plan', () => {
  const original = { planFingerprint: fingerprint, confirmedAt: now, recordCount: 21 }
  function mountConfirmation(reader: Reader, initial?: typeof original) {
    const expected = ref(initial)
    app = createApp(() => h(StockPreparationExecutionConfirmation, {
      projectNo: 'SYN-A', executionId: 'exec_c', sessionCurrent: () => true, readConfirmation: reader,
      ...(expected.value === undefined ? {} : { expectedConfirmation: expected.value }),
    }))
    app.mount(root)
    return expected
  }

  it.each(['bound', 'unbound'])('reads and appends matching pages only on click (%s)', async mode => {
    const read = vi.fn().mockResolvedValueOnce(page(0, 21)).mockResolvedValueOnce(page(20, 21))
    const expected = mountConfirmation(read, mode === 'bound' ? { ...original } : undefined)
    expect(read).not.toHaveBeenCalled()
    await click(query('confirmation-open'))
    expect(query('confirmation-panel')?.querySelectorAll('tbody')).toHaveLength(20)
    if (expected.value) expected.value = { ...original }
    await nextTick()
    expect(read).toHaveBeenCalledTimes(1)
    await click(query('confirmation-more'))
    expect(read.mock.calls).toEqual([
      ['SYN-A', 'exec_c', { recordCursor: 0 }], ['SYN-A', 'exec_c', { recordCursor: 20 }],
    ])
    expect(query('confirmation-panel')?.querySelectorAll('tbody')).toHaveLength(21)
  })

  it.each([
    { executionId: 'exec_b' }, { planFingerprint: 'b'.repeat(64) },
    { confirmedAt: '2026-12-17T12:00:00.000Z' }, { recordCount: 22 },
  ])('refuses a mismatched first page or subsequent page %#', async override => {
    const different = (cursor: number) => ({ ...page(cursor, override.recordCount ?? 21), ...override })
    const read = vi.fn().mockResolvedValueOnce(different(0)).mockResolvedValueOnce(page(0, 21))
      .mockResolvedValueOnce(different(20))
    mountConfirmation(read, { ...original })
    await click(query('confirmation-open'))
    expect(query('confirmation-error')).toBeTruthy()
    expect(root.textContent).not.toContain(privateValue)
    await click(query('confirmation-open'))
    await click(query('confirmation-open'))
    expect(root.textContent).toContain(privateValue)
    await click(query('confirmation-more'))
    expect(query('confirmation-error')).toBeTruthy()
    expect(root.textContent).not.toContain(privateValue)
    expect(query('confirmation-more')).toBeNull()
  })

  it.each(['fingerprint', 'time', 'count', 'remove', 'add'])('clears loaded fields and ignores a late page on %s', async change => {
    const oldPage = pending<unknown>()
    const read = vi.fn().mockResolvedValueOnce(page(0, 21)).mockReturnValueOnce(oldPage.promise)
    const expected = mountConfirmation(read, change === 'add' ? undefined : { ...original })
    await click(query('confirmation-open'))
    await click(query('confirmation-more'))
    expect(root.textContent).toContain(privateValue)
    if (change === 'add') expected.value = { ...original }
    if (change === 'remove') expected.value = undefined
    if (change === 'fingerprint') expected.value!.planFingerprint = 'b'.repeat(64)
    if (change === 'time') expected.value!.confirmedAt = '2026-12-17T12:00:00.000Z'
    if (change === 'count') expected.value!.recordCount++
    await nextTick()
    expect(query('confirmation-panel')).toBeNull()
    expect(root.textContent).not.toContain(privateValue)
    expect(read).toHaveBeenCalledTimes(2)
    const next = { ...page(0, expected.value?.recordCount ?? 1), ...expected.value }
    read.mockResolvedValueOnce(next)
    await click(query('confirmation-open'))
    const coverage = query('confirmation-coverage')!.textContent
    oldPage.resolve(page(20, 21))
    await flush()
    expect(query('confirmation-coverage')?.textContent).toBe(coverage)
    expect(query('confirmation-error')).toBeNull()
    expect(read).toHaveBeenCalledTimes(3)
  })
})

describe('private execution confirmation', () => {
  it('shows the linked queue only after a private read and keeps its totals separate from filters and execution counts', async () => {
    const read = vi.fn().mockResolvedValue({ ...page(0, 4), queueEvidence })
    await mount(read)
    await click(details()[0].querySelector('summary'))
    expect(query('confirmation-queue')).toBeNull()
    await click(query('confirmation-open'))
    const origin = query('confirmation-queue')!
    expect(origin.textContent).toContain('3 条待确认项，涉及 4 条记录')
    expect(origin.textContent).toContain('常规变更 1 · 疑似换位 1 · 沿用变更 1')
    expect(origin.textContent).not.toMatch(/接收|下发|暂缓|写入|PLM/)
    expect(Array.from(origin.querySelectorAll('time'), el => el.dateTime)).toEqual([queueEvidence.firstOpenedAt, queueEvidence.lastOpenedAt])
    const input = query('confirmation-search') as HTMLInputElement
    input.value = 'SYN-2'
    input.dispatchEvent(new Event('input'))
    await flush()
    expect(query('confirmation-coverage')?.textContent).toContain('显示 1 条记录')
    expect(origin.textContent).toContain('涉及 4 条记录')
    useLocale().setLocale('en-US')
    await flush()
    expect(origin.textContent).toContain('Queue items: 3 · Confirmed records: 4')
    expect(read).toHaveBeenCalledTimes(1)
    await click(details()[1].querySelector('summary'))
    expect(query('confirmation-queue')).toBeNull()
  })
  it('collapses identical opening times and hides absent categories without guessing missing history', async () => {
    const read = vi.fn().mockResolvedValueOnce({ ...page(), queueEvidence: {
      ...queueEvidence, firstOpenedAt: now, lastOpenedAt: now, holdCount: 1, candidateCount: 0, relationshipCount: 0,
    } }).mockResolvedValueOnce(page())
    await mount(read)
    await click(details()[0].querySelector('summary'))
    await click(query('confirmation-open'))
    const origin = query('confirmation-queue')!
    expect(origin.querySelectorAll('time')).toHaveLength(1)
    expect(origin.textContent).not.toMatch(/疑似换位|沿用变更/)
    await click(query('confirmation-open'))
    await click(query('confirmation-open'))
    expect(query('confirmation-queue')).toBeNull()
    expect(query('confirmation-panel')?.textContent).toContain(privateValue)
  })
  it('withdraws already loaded queue evidence and records if a later page changes the source breakdown', async () => {
    const read = vi.fn().mockResolvedValueOnce({ ...page(0, 21), queueEvidence })
      .mockResolvedValueOnce({ ...page(20, 21), queueEvidence: { ...queueEvidence, directCount: 2, candidateCount: 0 } })
    await mount(read)
    await click(details()[0].querySelector('summary'))
    await click(query('confirmation-open'))
    expect(query('confirmation-queue')).toBeTruthy()
    await click(query('confirmation-more'))
    expect(query('confirmation-error')).toBeTruthy()
    expect(query('confirmation-queue')).toBeNull()
    expect(root.textContent).not.toContain(privateValue)
  })
  it('reads only a linked execution on explicit request and appends only a user-requested page', async () => {
    const read = vi.fn<Parameters<Reader>, ReturnType<Reader>>().mockImplementation(async (_, id, { recordCursor }) => page(recordCursor, 21, id))
    await mount(read)
    expect(query('confirmation-open')).toBeNull()
    await click(details()[2].querySelector('summary'))
    expect(query('confirmation-open')).toBeNull()
    await click(details()[0].querySelector('summary'))
    expect(query('confirmation-open')?.textContent).toBe('查看当时确认内容')
    expect(read).not.toHaveBeenCalled()
    const storage = vi.spyOn(Storage.prototype, 'setItem')
    await click(query('confirmation-open'))
    const panel = query('confirmation-panel')!
    expect(read.mock.calls).toEqual([['SYN-A', 'exec_c', { recordCursor: 0 }]])
    expect(panel.textContent).toContain('实际下发数量和本次写入结果须另行核对')
    expect(panel.textContent).toContain('总用量')
    expect(panel.textContent).toContain('ext_finish')
    expect(panel.querySelector('tbody tr')?.textContent).toContain('总量差 +3')
    expect(panel.textContent).not.toContain('补交')
    expect(panel.querySelector('time')?.textContent).toBe(new Date(now).toLocaleString('zh-CN'))
    expect(panel.textContent).not.toContain(fingerprint)
    expect(panel.querySelectorAll('tbody')).toHaveLength(20)
    await click(query('confirmation-more'))
    expect(read.mock.calls[1]).toEqual(['SYN-A', 'exec_c', { recordCursor: 20 }])
    expect(panel.querySelectorAll('tbody')).toHaveLength(21)
    expect(query('confirmation-more')).toBeNull()
    expect(storage).not.toHaveBeenCalled()
    useLocale().setLocale('en')
    await flush()
    expect(panel.textContent).toContain('Total Quantity')
    expect(panel.textContent).toContain('Check actual dispatch quantities and write results separately')
    await click(query('confirmation-open'))
    expect(root.textContent).not.toContain(privateValue)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('filters whole confirmed records locally, keeps mixed changes together and never computes ambiguous deltas', async () => {
    const reader = vi.fn().mockResolvedValue({ ...page(0, 4), records: [
      { key: '导向滑块', fields: { totalQuantity: { before: 4, after: 6 }, componentSpec: { before: 'A', after: 'B' } } },
      { key: '传动轴', fields: { totalQuantity: { before: 5, after: 2 } } },
      { key: '面板', fields: { totalQuantity: { before: '3', after: '5' }, rawQuantity: { before: 1, after: 3 } } },
      { key: '导轨', fields: { material: { before: 'A', after: 'B' }, totalQuantity: { before: 1.5, after: 2 } } },
    ] })
    await mount(reader)
    await click(details()[0].querySelector('summary'))
    await click(query('confirmation-open'))
    const panel = query('confirmation-panel')!
    const select = query('confirmation-filter') as HTMLSelectElement
    const filter = async (value: string) => {
      select.value = value
      select.dispatchEvent(new Event('change'))
      await nextTick()
      return [...panel.querySelectorAll('tbody')].map(body => body.querySelector('th')?.textContent)
    }
    expect([...select.options].map(option => option.textContent)).toEqual(['全部 (4)', '总量增加 (1)', '总量减少 (1)', '规格或材质 (2)', '其他变化 (2)'])
    expect(await filter('increase')).toEqual(['导向滑块'])
    expect(panel.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(panel.textContent).toContain('组件规格')
    expect(panel.textContent).toContain('总量差 +2')
    expect(await filter('decrease')).toEqual(['传动轴'])
    expect(panel.textContent).toContain('总量差 -3')
    expect(await filter('spec')).toEqual(['导向滑块', '导轨'])
    expect(await filter('other')).toEqual(['面板', '导轨'])
    expect(panel.textContent).not.toContain('总量差')
    expect(reader).toHaveBeenCalledTimes(1)
    await click(query('confirmation-open'))
    await click(query('confirmation-open'))
    expect((query('confirmation-filter') as HTMLSelectElement).value).toBe('all')
  })

  it.each([
    ['self_verified', 'failed'], ['self_verified', 'aborted'], ['self_verified', undefined], ['puller_verified', 'running'],
  ])('withdraws private details and skips a retained plan on %s from %s', async (closedMode, preCloseStatus) => {
    const reader = vi.fn().mockResolvedValue(page())
    const list = history()
    Object.assign(list.items[1], {
      status: 'verified_closed', verifiedAt: now, verifiedResult: 'nothing_landed', closedMode, preCloseStatus,
      written: closedMode === 'self_verified' ? 0 : null, attemptedWrites: closedMode === 'self_verified' ? 0 : null,
    })
    await mount(reader, list)
    await click(details()[0].querySelector('summary'))
    await click(query('confirmation-open'))
    expect(root.textContent).toContain(privateValue)
    await click(details()[1].querySelector('summary'))
    expect(details()[1].textContent).toContain('关闭时保留了已确认的计划')
    expect(query('confirmation-open')).toBeNull()
    expect(root.textContent).not.toContain(privateValue)
    expect(reader).toHaveBeenCalledTimes(1)
  })

  it.each(['failed', undefined])('keeps on-demand confirmation available after a no-write check from %s', async preCloseStatus => {
    const reader = vi.fn().mockResolvedValue(page())
    const list = history()
    Object.assign(list.items[0], {
      status: 'verified_closed', verifiedAt: now, verifiedResult: 'nothing_landed', closedMode: 'puller_verified', preCloseStatus,
    })
    await mount(reader, list)
    await click(details()[0].querySelector('summary'))
    expect(reader).not.toHaveBeenCalled()
    await click(query('confirmation-open'))
    expect(reader).toHaveBeenCalledWith('SYN-A', 'exec_c', { recordCursor: 0 })
    expect(root.textContent).toContain(privateValue)
  })

  it('waits for the execution to finish before offering the historical read', async () => {
    const reader = vi.fn()
    const list = history()
    Object.assign(list.items[0], { status: 'running', finishedAt: null, written: null, attemptedWrites: null })
    await mount(reader, list)
    await click(details()[0].querySelector('summary'))
    expect(details()[0].textContent).toContain('本次执行尚未结束')
    expect(query('confirmation-open')).toBeNull()
    expect(reader).not.toHaveBeenCalled()
  })

  it('shows the actual confirmation scope and one position per record, with its total first', async () => {
    const key = JSON.stringify({ projectNo: 'SYN-A', componentSourceId: 'P-1', parentSourceId: 'B-3', path: ['B-3', 'P-1'] })
    const read = vi.fn().mockResolvedValue({ ...page(), records: [{ key, fields: {
      componentSpec: { before: 'M6', after: 'M8' },
      totalQuantity: { before: 4, after: 6 },
      componentName: { before: '甲', after: '乙' },
    } }] })
    await mount(read)
    await click(details()[0].querySelector('summary'))
    await click(query('confirmation-open'))
    const panel = query('confirmation-panel')!
    expect(panel.textContent).toContain('不含仅供复核的字段')
    expect(panel.textContent).toContain('未记录确认时的处置方案版本')
    expect(panel.textContent).not.toContain('标准设备')
    expect(panel.querySelectorAll('tbody th')).toHaveLength(1)
    expect(panel.querySelector('tbody th')?.getAttribute('rowspan')).toBe('3')
    expect(panel.querySelector('tbody tr')?.textContent).toContain('总量差 +2')
    expect(panel.querySelector('tbody strong')?.textContent).toBe('P-1')
    expect(panel.textContent).toContain('上级 · B-3')
    await click(panel.querySelector('tbody summary'))
    expect(panel.querySelector('tbody code')?.textContent).toBe(key)
    expect(panel.querySelector<HTMLDetailsElement>('tbody details')?.open).toBe(true)
    expect(query('confirmation-coverage')?.textContent).toContain('显示 1 条记录，3 处变化')
    expect(read).toHaveBeenCalledOnce()
  })

  it('searches only loaded material identifiers and descriptive changes and keeps every field of each match', async () => {
    const read = vi.fn().mockResolvedValueOnce({ ...page(0, 21), records: [
      { key: 'SYN-0', fields: { componentName: { before: '导向块', after: '导向滑块' }, totalQuantity: { before: 2, after: 5 } } },
      ...page(0, 21).records.slice(1),
    ] }).mockResolvedValueOnce({ ...page(20, 21), records: [
      { key: 'SYN-20', fields: { componentCode: { before: 'WL-08', after: 'S-08' }, componentSpec: { before: 'H20', after: 'H25' } } },
    ] })
    await mount(read)
    await click(details()[0].querySelector('summary'))
    await click(query('confirmation-open'))
    const panel = query('confirmation-panel')!
    const search = query('confirmation-search') as HTMLInputElement
    const find = async (term: string) => {
      search.value = term
      search.dispatchEvent(new Event('input'))
      await nextTick()
      return Array.from(panel.querySelectorAll('tbody'), body => body.querySelector('th')?.textContent)
    }
    expect(await find('导向块')).toEqual(['SYN-0'])
    expect(panel.textContent).toContain('总量差 +3')
    expect(await find('导向滑块')).toEqual(['SYN-0'])
    expect(await find(' syn-18 ')).toEqual(['SYN-18'])
    expect(await find(privateValue)).toEqual([])
    expect(await find('wl-08')).toEqual([])
    expect(query('confirmation-no-results')?.textContent).toContain('仍有记录未加载')
    expect(read).toHaveBeenCalledOnce()
    await click(query('confirmation-more'))
    expect(panel.querySelectorAll('tbody')).toHaveLength(1)
    expect(panel.textContent).toContain('H25')
    expect(query('confirmation-coverage')?.textContent).toContain('已加载 21 / 21')
    const filter = query('confirmation-filter') as HTMLSelectElement
    filter.value = 'increase'
    filter.dispatchEvent(new Event('change'))
    await nextTick()
    expect(query('confirmation-no-results')?.textContent).not.toContain('未加载')
    await click(query('confirmation-reset'))
    expect(panel.querySelectorAll('tbody')).toHaveLength(21)
    expect(search.value).toBe('')
    expect(filter.value).toBe('all')
    expect(await find('h20')).toEqual(['SYN-20'])
    expect(read).toHaveBeenCalledTimes(2)
    await click(query('confirmation-open'))
    expect(query('confirmation-search')).toBeNull()
    expect(root.textContent).not.toContain('H25')
  })

  it('finds the same material at separate positions across pages without matching project or JSON metadata', async () => {
    const key = (part: string, parent: string) => JSON.stringify({
      projectNo: 'SYN-A', componentSourceId: part, parentSourceId: parent, path: ['TOP', parent, part],
    })
    const left = 'LEFT-' + 'A'.repeat(32)
    const first = { key: key('SYN-A', left), fields: {
      totalQuantity: { before: 2, after: 5 }, componentSpec: { before: 'S1', after: 'S2' },
    } }
    const unrelated = { key: key('BASE', 'LEFT'), fields: { material: { before: 'M1', after: 'M2' } } }
    const last = { key: key('SYN-A', 'RIGHT'), fields: { totalQuantity: { before: 5, after: 4 } } }
    const next = pending<unknown>()
    const read = vi.fn().mockResolvedValueOnce({ ...page(0, 21), records: [
      first, unrelated, ...page(0, 21).records.slice(2),
    ] }).mockReturnValueOnce(next.promise)
    await mount(read)
    await click(details()[0].querySelector('summary'))
    await click(query('confirmation-open'))
    const search = query('confirmation-search') as HTMLInputElement
    const find = async (term: string) => {
      search.value = term
      search.dispatchEvent(new Event('input'))
      await nextTick()
    }
    const bodies = () => [...query('confirmation-panel')!.querySelectorAll('tbody')]
    await find('syn-a')
    expect(bodies()).toHaveLength(1)
    expect(bodies()[0].querySelectorAll('tr')).toHaveLength(2)
    await click(query('confirmation-more'))
    await find('TOP / RIGHT')
    expect(bodies()).toHaveLength(0)
    next.resolve({ ...page(20, 21), records: [last] })
    await flush()
    expect(bodies()).toHaveLength(1)
    expect(bodies()[0].querySelector('code')?.textContent).toBe(last.key)
    expect(bodies()[0].textContent).toContain('总量差 -1')
    await find('syn-a')
    expect(bodies().map(body => body.querySelector('code')?.textContent)).toEqual([first.key, last.key])
    expect(bodies().map(body => body.querySelectorAll('tr').length)).toEqual([2, 1])
    await find('parentSourceId')
    expect(bodies()).toHaveLength(0)
    expect(first.key.length).toBeGreaterThan(128)
    expect(search.maxLength < 0 || search.maxLength >= first.key.length).toBe(true)
    await find(first.key)
    expect(bodies()).toHaveLength(1)
    expect(bodies()[0].querySelector('code')?.textContent).toBe(first.key)
    await find(key('SYN-A', left.toLowerCase()))
    expect(bodies()).toHaveLength(0)
    expect(read).toHaveBeenCalledTimes(2)
  })

  it('keeps the newer execution open when a page for the same batch and material position arrives late', async () => {
    const previousPage = pending<unknown>()
    const list = history()
    for (const item of list.items) Object.assign(item, { batch: { batchNo: 2, label: '第2批', status: 'closed' } })
    const read = vi.fn().mockResolvedValueOnce(page(0, 21))
      .mockReturnValueOnce(previousPage.promise)
      .mockResolvedValueOnce({ ...page(0, 1, 'exec_b'), records: [
        { key: 'SYN-20', fields: { totalQuantity: { before: 5, after: 4 } } },
      ] })
    await mount(read, list)
    await click(details()[0].querySelector('summary'))
    await click(query('confirmation-open'))
    await click(query('confirmation-more'))
    await click(details()[1].querySelector('summary'))
    await click(query('confirmation-open'))
    previousPage.resolve(page(20, 21))
    await flush()
    const panel = query('confirmation-panel')!
    expect(panel.querySelectorAll('tbody')).toHaveLength(1)
    expect(panel.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(panel.textContent).toContain('总量差 -1')
    expect(panel.textContent).not.toContain(privateValue)
    expect(read.mock.calls).toEqual([
      ['SYN-A', 'exec_c', { recordCursor: 0 }], ['SYN-A', 'exec_c', { recordCursor: 20 }],
      ['SYN-A', 'exec_b', { recordCursor: 0 }],
    ])
  })

  it('drops private history and the search text when the session silently changes before a local filter', async () => {
    const read = vi.fn().mockResolvedValue(page(0, 2))
    await mount(read)
    await click(details()[0].querySelector('summary'))
    await click(query('confirmation-open'))
    const search = query('confirmation-search') as HTMLInputElement
    localStorage.setItem('auth_token', 'other-synthetic-session')
    search.value = 'SYN'
    search.dispatchEvent(new Event('input'))
    await flush()
    expect(query('confirmation-panel')).toBeNull()
    expect(root.textContent).not.toContain(privateValue)
    expect(read).toHaveBeenCalledOnce()
  })

  it.each(['same batch', 'same ledger record', 'expand another execution'])('withdraws the history on a silent session change before %s', async action => {
    const reader = vi.fn().mockResolvedValue(page())
    const list = history()
    for (const item of list.items) Object.assign(item, {
      batch: { batchNo: 2, label: '第2批', status: 'closed', groupRef: 'pbg_' + (item.id === 'exec_a' ? 'b' : 'a').repeat(64) },
    })
    await mount(reader, list)
    if (action === 'same ledger record') {
      const filter = query('history-filter') as HTMLSelectElement
      filter.value = '2'
      filter.dispatchEvent(new Event('change'))
      await flush()
    }
    await click(details()[0].querySelector('summary'))
    await click(query('confirmation-open'))
    expect(root.textContent).toContain(privateValue)
    localStorage.setItem('auth_token', 'other-synthetic-session')
    if (action === 'same batch' || action === 'same ledger record') {
      const filter = query(action === 'same batch' ? 'history-filter' : 'history-ledger') as HTMLSelectElement
      filter.value = action === 'same batch' ? '2' : '1'
      filter.dispatchEvent(new Event('change'))
      await flush()
    } else await click(details()[1].querySelector('summary'))
    expect(query('history-panel')).toBeNull()
    expect(root.textContent).not.toContain(privateValue)
    expect(reader).toHaveBeenCalledOnce()
    expect(api.value.listExecutions).toHaveBeenCalledOnce()
  })

  it('keeps old clients with only listExecutions usable', async () => {
    await mount()
    await click(details()[0].querySelector('summary'))
    expect(details()[0].open).toBe(true)
    expect(query('confirmation-open')).toBeNull()
  })

  it.each(['detail', 'new row', 'native details', 'reload', 'history', 'project', 'API', 'unmount', 'principal', 'silent session'])
  ('discards rendered fields and a late next-page result on %s change', async reason => {
    const deferred = pending<ReturnType<typeof page>>()
    const read = vi.fn().mockResolvedValueOnce(page(0, 21)).mockReturnValueOnce(deferred.promise)
    await mount(read)
    await click(details()[0].querySelector('summary'))
    await click(query('confirmation-open'))
    expect(root.textContent).toContain(privateValue)
    await click(query('confirmation-more'))
    if (reason === 'detail') await click(query('confirmation-open'))
    if (reason === 'new row') await click(details()[1].querySelector('summary'))
    if (reason === 'native details') {
      details()[0].open = false
      details()[0].dispatchEvent(new Event('toggle'))
    }
    if (reason === 'reload') await click(query('history-reload'))
    if (reason === 'history') await click(query('history-toggle'))
    if (reason === 'project') project.value = 'SYN-B'
    if (reason === 'API') api.value = service(read)
    if (reason === 'unmount') shown.value = false
    if (reason === 'principal') notifyAuthPrincipalChange()
    if (reason === 'silent session') localStorage.setItem('auth_token', 'synthetic-alternate-session')
    deferred.resolve(page(20, 21))
    await flush()
    expect(root.textContent).not.toContain(privateValue)
    expect(query('confirmation-panel')).toBeNull()
    expect(read).toHaveBeenCalledTimes(2)
  })

  it.each(['forbidden', 'changed plan', 'repeated key'])('clears all private fields after %s on the second page', async reason => {
    const read = vi.fn().mockResolvedValueOnce(page(0, 21))
    const second = page(20, 21)
    if (reason === 'forbidden') read.mockRejectedValueOnce(new Error('SYN_RAW_ERROR'))
    else {
      if (reason === 'changed plan') second.planFingerprint = 'b'.repeat(64)
      else second.records[0].key = 'SYN-0'
      read.mockResolvedValueOnce(second)
    }
    await mount(read)
    await click(details()[0].querySelector('summary'))
    await click(query('confirmation-open'))
    await click(query('confirmation-more'))
    expect(query('confirmation-error')).not.toBeNull()
    expect(root.textContent).not.toContain(privateValue)
    expect(root.textContent).not.toContain('SYN_RAW_ERROR')
    expect(query('confirmation-more')).toBeNull()
  })

  it('calls only the scoped GET with no-store and rejects invalid cursor input before fetching', async () => {
    const data = page()
    vi.mocked(apiFetch).mockImplementation(async () => new Response(JSON.stringify({ ok: true, data }), { status: 200 }))
    const read = createStockPrepRefreshQueueApi({ tenantId: 'syn/t', workspaceId: 'ignored' }, { cache: 'force-cache' }).readExecutionConfirmation!
    expect(await read('SYN/P', 'exec_c', { recordCursor: 0 })).toEqual(data)
    expect(vi.mocked(apiFetch).mock.calls).toEqual([[
      '/api/integration/stock-preparation/projects/SYN%2FP/refresh/executions/exec_c/confirmed-changes?tenantId=syn%2Ft&recordCursor=0',
      expect.objectContaining({ cache: 'no-store', assertSession: expect.any(Function) }),
    ]])
    for (const recordCursor of [-1, NaN, 0.1, Infinity]) await expect(read('SYN/P', 'exec_c', { recordCursor })).rejects.toThrow()
    expect(apiFetch).toHaveBeenCalledTimes(1)
    const unscoped = createStockPrepRefreshQueueApi({ tenantId: '  ' }).readExecutionConfirmation!
    await unscoped('SYN/P', 'exec_c', { recordCursor: 20 })
    expect(vi.mocked(apiFetch).mock.calls[1][0]).toMatch(/confirmed-changes\?recordCursor=20$/)
  })
  it('requires an explicit success envelope and never propagates a private refusal message', async () => {
    const read = createStockPrepRefreshQueueApi().readExecutionConfirmation!
    for (const [status, payload] of [
      [200, { data: page() }], [200, { ok: true, data: page(), debug: privateValue }],
      [200, { ok: false }], [403, { ok: false, error: { message: privateValue } }],
    ] as const) {
      vi.mocked(apiFetch).mockResolvedValueOnce(new Response(JSON.stringify(payload), { status }))
      await expect(read('SYN/P', 'exec_c', { recordCursor: 0 })).rejects.toThrow(/^(Invalid execution confirmation|Execution confirmation unavailable)$/)
    }
  })
  it('invalidates the in-flight HTTP guard before it can handle another session’s response', async () => {
    const deferred = pending<Response>()
    vi.mocked(apiFetch).mockReturnValueOnce(deferred.promise)
    const request = createStockPrepRefreshQueueApi().readExecutionConfirmation!('SYN/A', 'exec_c', { recordCursor: 0 })
    const options = vi.mocked(apiFetch).mock.calls[0][1]!
    expect(options.assertSession?.(new Headers())).toBeUndefined()
    notifyAuthPrincipalChange()
    expect(options.signal?.aborted).toBe(true)
    expect(() => options.assertSession?.(new Headers())).toThrow('Execution confirmation session changed')
    deferred.resolve(new Response(JSON.stringify({ ok: true, data: page() })))
    await expect(request).rejects.toThrow('Execution confirmation session changed')
  })
})

describe('execution confirmation response validation', () => {
  it.each([
    { holdCount: 0 }, { holdCount: 1, directCount: 0, relationshipCount: 0 },
    { holdCount: 5001, directCount: 4999 }, { holdCount: '3' }, { directCount: -1, candidateCount: 3 },
    { directCount: 0.5, relationshipCount: 1.5 }, { directCount: null }, { firstOpenedAt: '2026-02-30T12:00:00.000Z' },
    { firstOpenedAt: now }, { lastOpenedAt: '2026-12-18T12:00:00.001Z' }, { holdIds: ['private'] }, { confirmedBy: 'private' },
  ])('rejects malformed, impossible or overbroad queue evidence %#', override => {
    expect(() => mergeExecutionConfirmation(null, 'exec_c', { ...page(), queueEvidence: { ...queueEvidence, ...override } }))
      .toThrow('Invalid execution confirmation')
  })
  it('requires the same optional queue evidence on every page, regardless of property order', () => {
    const first = mergeExecutionConfirmation(null, 'exec_c', { ...page(0, 21), queueEvidence })
    const legacy = mergeExecutionConfirmation(null, 'exec_c', page(0, 21))
    const last = page(20, 21)
    expect(() => mergeExecutionConfirmation(first, 'exec_c', last)).toThrow('Invalid execution confirmation')
    expect(() => mergeExecutionConfirmation(legacy, 'exec_c', { ...last, queueEvidence })).toThrow('Invalid execution confirmation')
    const reverse = Object.fromEntries(Object.entries(queueEvidence).reverse())
    expect(mergeExecutionConfirmation(first, 'exec_c', { ...last, queueEvidence: reverse }).queueEvidence).toEqual(queueEvidence)
  })
  const pair = { before: 0, after: false }
  const row = { key: '示例记录', fields: { totalQuantity: pair } }
  it.each([
    { executionId: 'wrong' }, { confirmedAt: '2026-02-30T00:00:00.000Z' }, { planFingerprint: 'secret' },
    { recordCount: 0 }, { recordCount: 5001 }, { recordCount: 0.5 }, { recordCount: 2 }, { recordCursor: 1 },
    { nextCursor: 1 }, { records: [] }, { sourceContentDigest: 'a'.repeat(64) },
    { records: [{ ...row, recordId: 'SYN-PRIVATE' }] }, { records: [{ ...row, key: 'toString' }] },
    { records: [{ ...row, key: 'A\nB' }] }, { records: [{ ...row, fields: { procurementReply: pair } }] },
    { records: [{ ...row, fields: { ext_pAyload: pair } }] }, { records: [{ ...row, fields: {} }] },
    { records: [{ ...row, fields: { totalQuantity: { before: {}, after: 2 } } }] },
    { records: [{ ...row, fields: { totalQuantity: { ...pair, current: 'SYN-PRIVATE' } } }] },
    { records: [{ ...row, fields: { totalQuantity: pair, material: { ...pair, reviewOnly: true } } }] },
  ])('rejects malformed or overbroad responses %#', overrides => {
    expect(() => mergeExecutionConfirmation(null, 'exec_c', { ...page(), ...overrides })).toThrow('Invalid execution confirmation')
  })
  it('refuses changes to the plan clock, total and cursor between pages', () => {
    const prior = mergeExecutionConfirmation(null, 'exec_c', page(0, 21))
    for (const overrides of [{ confirmedAt: '2026-12-17T12:00:00.000Z' }, { recordCount: 22 }, { recordCursor: 1 }]) {
      expect(() => mergeExecutionConfirmation(prior, 'exec_c', { ...page(20, 21), ...overrides })).toThrow('Invalid execution confirmation')
    }
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, effectScope, h, nextTick, ref, type App } from 'vue'
import { MultitableApiClient, type StockPrepDemandDateResult } from '../src/multitable/api/client'
import { useStockPrepDemandDates } from '../src/multitable/composables/useStockPrepDemandDates'
import MetaGridTable from '../src/multitable/components/MetaGridTable.vue'
import { useLocale } from '../src/composables/useLocale'
import type { MetaField } from '../src/multitable/types'

function batch(ids: string[]): StockPrepDemandDateResult {
  return { available: true, manualDateFieldId: 'date', dates: ids.map(recordId => ({
    recordId, effectiveDemandDate: '2026-12-19', status: 'calculated', valid: true,
  })) }
}

async function settle() {
  await nextTick()
  await new Promise(resolve => setTimeout(resolve, 0))
  await nextTick()
}

describe('Stock-prep date reads', () => {
  it('posts only page IDs in groups of 200 and discards unrequested results', async () => {
    const ids = Array.from({ length: 401 }, (_, index) => 'record-' + index)
    const fetchFn = vi.fn(async (_url: string, init?: RequestInit) => {
      const { recordIds } = JSON.parse(String(init?.body))
      const data = batch([...recordIds, 'unrequested'])
      return new Response(JSON.stringify({ ok: true, data }))
    })
    const client = new MultitableApiClient({ fetchFn })
    const scope = effectScope()
    try {
      const projection = scope.run(() => useStockPrepDemandDates(
        () => ({ sheetId: 'sheet/1', recordIds: ids }), () => () => true,
        (id, records, signal) => client.getStockPrepDemandDates(id, records, signal),
      ))!
      await settle()
      expect(fetchFn.mock.calls.map(([, opts]) => JSON.parse(String(opts?.body)).recordIds.length)).toEqual([200, 200, 1])
      expect(fetchFn.mock.calls.every(([url, opts]) => url === '/api/multitable/sheets/sheet%2F1/stock-prep-effective-demand-dates' && opts?.method === 'POST')).toBe(true)
      expect([...projection.value!.byRecord.keys()]).toEqual(ids)
    } finally { scope.stop() }
  })

  it('clears old and partial results after a late request, access refusal, or failure on a later batch', async () => {
    const context = ref<{ sheetId: string; recordIds: string[] } | null>({ sheetId: 'a', recordIds: ['old'] })
    const load = vi.fn(async (_sheetId: string, ids: string[], _signal: AbortSignal) => batch(ids))
    const scope = effectScope()
    try {
      const projection = scope.run(() => useStockPrepDemandDates(() => context.value, () => () => true, load))!
      await settle()
      expect(projection.value!.byRecord.has('old')).toBe(true)
      let resolveLate!: (data: StockPrepDemandDateResult) => void
      load.mockImplementationOnce(() => new Promise(resolve => { resolveLate = resolve }))
      context.value = { sheetId: 'a', recordIds: ['pending'] }
      await nextTick()
      expect(projection.value).toBeNull()
      context.value = null
      await nextTick()
      expect(load.mock.calls.at(-1)![2].aborted).toBe(true)
      resolveLate(batch(['pending']))
      await settle()
      expect(projection.value).toBeNull()

      load.mockImplementationOnce(async (_, ids) => batch(ids)).mockRejectedValueOnce(new Error('denied'))
      context.value = { sheetId: 'b', recordIds: Array.from({ length: 201 }, (_, i) => String(i)) }
      await settle()
      expect(projection.value).toBeNull()
      load.mockResolvedValueOnce({ available: false, manualDateFieldId: null, dates: [] })
      context.value = { sheetId: 'c', recordIds: ['new'] }
      await settle()
      expect(projection.value).toBeNull()
    } finally { scope.stop() }
  })
})

describe('Stock-prep demand date cell', () => {
  let app: App | undefined
  let root: HTMLDivElement
  afterEach(() => {
    vi.useRealTimers()
    app?.unmount()
    root?.remove()
    useLocale().setLocale('en')
  })
  it.each([false, true])('displays dated and review states and edits only the manual override, grouped=%s', async (grouped) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const rows = [
      { id: 'auto', version: 1, data: { date: null, group: 'A' } },
      { id: 'manual', version: 2, data: { date: '2026-12-30', group: 'A' } },
      { id: 'unresolved', version: 3, data: { date: null, group: 'A' } },
    ]
    const dates = batch(['auto']).dates
    dates.push({ recordId: 'manual', effectiveDemandDate: '2026-12-30', status: 'manual', valid: true })
    dates.push({ recordId: 'unresolved', effectiveDemandDate: null, status: 'needs_review', valid: false })
    const fields: MetaField[] = [{ id: 'date', name: 'Demand date', type: 'date' }, { id: 'group', name: 'Group', type: 'string' }]
    const patchCell = vi.fn()
    useLocale().setLocale('zh-CN')
    root = document.createElement('div')
    document.body.appendChild(root)
    app = createApp({ render: () => h(MetaGridTable, {
      rows, visibleFields: fields, groupFields: grouped ? [fields[1]] : [], currentPage: 1, totalPages: 1, startIndex: 0,
      sortRules: [], loading: false, canEdit: true, canDelete: false, canCreate: false,
      effectiveDemandDates: { fieldId: 'date', byRecord: new Map(dates.map(date => [date.recordId, date])) },
      onPatchCell: patchCell,
    }) })
    app.mount(root)
    await settle()
    const cells = () => Array.from(root.querySelectorAll<HTMLTableCellElement>('.meta-grid__cell')).filter(c => c.querySelector('.meta-grid__demand-date-source'))
    expect(cells().map(c => c.textContent)).toEqual([expect.stringContaining('自动计算'), expect.stringContaining('人工指定'), expect.stringContaining('待核对')])
    expect(cells()[0].textContent).toContain('2026-12-19')
    useLocale().setLocale('en')
    await nextTick()
    expect(cells()[2].textContent).toContain('Needs review')

    async function open(cell: HTMLTableCellElement) {
      cell.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
      await nextTick()
      expect(cell.querySelector('.ms-date__button')).toBeTruthy()
      return cell.querySelector('[data-ms-date] input') as HTMLInputElement
    }
    function confirm(input: HTMLInputElement) {
      // Dispatch after Vue attached both the capture and the input listeners.
      vi.setSystemTime(Date.now() + 1)
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    }
    const untouched = await open(cells()[0])
    expect(untouched.value).toBe('')
    confirm(untouched)
    await settle()
    expect(patchCell).not.toHaveBeenCalled()
    const override = await open(cells()[0])
    override.value = '2026-12-20'
    override.dispatchEvent(new Event('input', { bubbles: true }))
    confirm(override)
    await settle()
    expect(patchCell).toHaveBeenCalledWith('auto', 'date', '2026-12-20', 1)
    const manual = await open(cells()[1])
    expect(manual.value).toBe('2026-12-30')
    manual.value = ''
    manual.dispatchEvent(new Event('input', { bubbles: true }))
    confirm(manual)
    await settle()
    expect(patchCell.mock.calls.at(-1)?.slice(0, 2)).toEqual(['manual', 'date'])
    expect([null, '']).toContain(patchCell.mock.calls.at(-1)?.[2])
  })
})

import { afterEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import { MultitableApiClient } from '../src/multitable/api/client'
import MetaGridTable from '../src/multitable/components/MetaGridTable.vue'
import { useMultitableGrid } from '../src/multitable/composables/useMultitableGrid'
import type { MetaRecord } from '../src/multitable/types'
import { useBatchRowsScope } from '../src/multitable/composables/useBatchRowsScope'
import MetaBatchRowsBanner from '../src/multitable/components/MetaBatchRowsBanner.vue'

const TITLE = { id: 'title', name: 'Title', type: 'string' }
const PARENT = { id: 'parent', name: 'Parent', type: 'string' }
const GROUP = { id: 'group', name: 'Group', type: 'string' }
const plmRows = [1, 2, 3].map((n) => ({ id: `plm-${n}`, version: 1, data: { title: `PLM ${n}`, parent: 'Assembly A' } }))
const manualRows = [1, 2, 3].map((n) => ({ id: `manual-${n}`, version: 1, data: { title: `Manual ${n}`, parent: 'Assembly A' } }))

let app: App<Element> | undefined
let root: HTMLDivElement | undefined
afterEach(() => {
  app?.unmount()
  app = undefined
  root?.remove()
  root = undefined
  useLocale().setLocale('en')
})

function makeServer(options: { manual?: MetaRecord[]; grouped?: boolean; failFiltered?: boolean } = {}) {
  const requests: { url: URL; method: string }[] = []
  let holdNextRead: Promise<void> | undefined
  function pauseNextRead() {
    let release!: () => void
    holdNextRead = new Promise<void>((resolve) => { release = resolve })
    return release
  }
  const client = new MultitableApiClient({
    fetchFn: vi.fn(async (input: string, init?: RequestInit) => {
      const url = new URL(input, 'http://metasheet.local')
      requests.push({ url, method: init?.method ?? 'GET' })
      if (url.pathname.endsWith('view-aggregate')) {
        return new Response(JSON.stringify({ ok: true, data: { aggregates: {} } }))
      }
      const paused = holdNextRead
      holdNextRead = undefined
      if (paused) await paused
      const offset = Number(url.searchParams.get('offset') ?? 0)
      const limit = Number(url.searchParams.get('limit') ?? 2)
      const isFiltered = url.searchParams.get('manualRowsOnly') === 'true'
      if (isFiltered && options.failFiltered) {
        return new Response(JSON.stringify({ ok: false, error: { code: 'FAILED', message: 'failed' } }), { status: 500 })
      }
      const eligibleManualRows = options.manual ?? manualRows
      const rows = isFiltered ? eligibleManualRows : [...plmRows, ...eligibleManualRows]
      return new Response(JSON.stringify({
        ok: true,
        data: {
          fields: [TITLE, PARENT, GROUP],
          rows: rows.slice(offset, offset + limit),
          view: { id: url.searchParams.get('viewId'), name: 'Grid', type: 'grid', groupInfo: options.grouped ? { fieldIds: [GROUP.id] } : {} },
          page: { offset, limit, total: rows.length, hasMore: offset + limit < rows.length },
        },
      }))
    }),
  })
  return { client, requests, pauseNextRead }
}

async function mountGrid(server: ReturnType<typeof makeServer>, options: { writable?: boolean; available?: boolean } = {}) {
  root = document.createElement('div')
  document.body.appendChild(root)
  const sheetId = ref('sheet_stock_prep')
  const viewId = ref('view_grid')
  let grid!: ReturnType<typeof useMultitableGrid>
  const add = vi.fn()
  app = createApp({
    setup() {
      grid = useMultitableGrid({ sheetId, viewId, client: server.client, pageSize: 2 })
      return () => h(MetaGridTable, {
        rows: grid.rows.value,
        visibleFields: grid.visibleFields.value,
        sortRules: grid.sortRules.value,
        loading: grid.loading.value,
        currentPage: grid.currentPage.value,
        totalPages: grid.totalPages.value,
        totalRows: grid.page.value.total,
        startIndex: grid.page.value.offset,
        groupFields: grid.groupFields.value,
        canEdit: options.writable ?? false,
        manualRowCreate: options.writable ?? false,
        manualRowFilterAvailable: options.available ?? true,
        manualRowsOnly: grid.manualRowsOnly.value,
        manualRowFilterError: grid.manualRowsOnly.value && Boolean(grid.error.value),
        searchText: grid.searchQuery.value,
        rowDensity: 'normal',
        onGoToPage: grid.goToPage,
        onToggleManualRowFilter: () => grid.setManualRowsOnly(!grid.manualRowsOnly.value),
        onCreateManualRow: add,
      })
    },
  })
  app.mount(root)
  await vi.waitFor(() => expect(grid.loading.value).toBe(false))
  return { grid, sheetId, viewId, add, root }
}

const toggle = (container: HTMLElement) => container.querySelector<HTMLButtonElement>('[data-testid="grid-manual-row-filter"]')!
const rowIds = (grid: ReturnType<typeof useMultitableGrid>) => grid.rows.value.map(({ id }) => id)

describe('Manual supplementary row grid filter', () => {
  it('queries the full authorized scope before paging and restores PLM rows on exit', async () => {
    useLocale().setLocale('zh-CN')
    const server = makeServer()
    const { grid, root } = await mountGrid(server)
    expect(rowIds(grid)).toEqual(['plm-1', 'plm-2'])
    expect(toggle(root).textContent?.trim()).toBe('只看人工补充行')
    expect(root.querySelector('[data-testid="grid-footer-add-manual-row"]')).toBeNull()

    toggle(root).click()
    await vi.waitFor(() => expect(rowIds(grid)).toEqual(['manual-1', 'manual-2']))
    expect(toggle(root).textContent?.trim()).toBe('显示全部')
    expect(grid.page.value.total).toBe(3)
    expect(grid.totalPages.value).toBe(2)
    expect(root.textContent).toContain('Assembly A')
    expect(root.textContent).not.toContain('PLM 1')
    const next = [...root.querySelectorAll<HTMLButtonElement>('.meta-grid__pagination button')].find((button) => button.textContent?.includes('下一页'))!
    next.click()
    await vi.waitFor(() => expect(rowIds(grid)).toEqual(['manual-3']))

    toggle(root).click()
    await vi.waitFor(() => expect(rowIds(grid)).toEqual(['plm-1', 'plm-2']))
    expect(server.requests.map(({ url, method }) => [method, url.searchParams.get('manualRowsOnly'), url.searchParams.get('offset')])).toEqual([
      ['GET', null, '0'],
      ['GET', 'true', '0'],
      ['GET', 'true', '2'],
      ['GET', null, '0'],
    ])
  })

  it.each([false, true])('keeps the writer add action and the exit on an empty result (grouped=%s)', async (grouped) => {
    const { grid, root, add } = await mountGrid(makeServer({ manual: [], grouped }), { writable: true })
    const addButton = root.querySelector<HTMLButtonElement>('[data-testid="grid-footer-add-manual-row"]')!
    expect(toggle(root).previousElementSibling).toBe(addButton)
    toggle(root).click()
    await vi.waitFor(() => expect(grid.loading.value).toBe(false))
    expect(root.querySelector('[data-testid="grid-manual-rows-empty"]')?.textContent).toContain('No manual supplementary rows')
    expect(toggle(root).textContent?.trim()).toBe('Show all')
    expect(grid.page.value.total).toBe(0)
    addButton.click()
    expect(add).toHaveBeenCalledOnce()
  })

  it('distinguishes a failed read from zero results and can exit the failed scope', async () => {
    const { grid, root } = await mountGrid(makeServer({ failFiltered: true }))
    toggle(root).click()
    await vi.waitFor(() => expect(grid.loading.value).toBe(false))
    expect(root.querySelector('[data-testid="grid-manual-rows-empty"]')?.textContent).toContain('Could not load')
    toggle(root).click()
    await vi.waitFor(() => expect(rowIds(grid)).toEqual(['plm-1', 'plm-2']))
  })

  it('lets a reader exit zero results with no write action', async () => {
    const { grid, root } = await mountGrid(makeServer({ manual: [] }))
    toggle(root).click()
    await vi.waitFor(() => expect(grid.loading.value).toBe(false))
    expect(root.querySelector('[data-testid="grid-footer-add-manual-row"]')).toBeNull()
    expect(toggle(root).textContent?.trim()).toBe('Show all')
    toggle(root).click()
    await vi.waitFor(() => expect(rowIds(grid)).toEqual(['plm-1', 'plm-2']))
  })

  it('hides the filter if the stock-prep read capability is absent', async () => {
    const { root } = await mountGrid(makeServer(), { available: false })
    expect(toggle(root)).toBeNull()
  })

  it('combines search and the viewer filter; a draft view filter stays staged and is not persisted', async () => {
    const server = makeServer()
    const { grid } = await mountGrid(server)
    grid.setSearchQuery('Assembly')
    await grid.setViewerFilter({ label: 'Assembly A', conditions: [{ fieldId: PARENT.id, operator: 'is', value: 'Assembly A' }] })
    const before = [...server.requests.at(-1)!.url.searchParams]
    grid.addFilterRule({ fieldId: TITLE.id, operator: 'contains', value: 'draft' })
    grid.addSortRule({ fieldId: TITLE.id, direction: 'desc' })
    await grid.setManualRowsOnly(true)
    const { url } = server.requests.at(-1)!
    // Nothing of the draft goes along, under any name.
    expect([...url.searchParams].filter(([key]) => key !== 'manualRowsOnly')).toEqual(before)
    expect(url.searchParams.get('manualRowsOnly')).toBe('true')
    expect(url.searchParams.get('search')).toBe('Assembly')
    expect(url.searchParams.get('viewerFilter')).toBe(grid.viewerFilterParam.value)
    const draft = [{ fieldId: TITLE.id, operator: 'contains', value: 'draft' }]
    expect(grid.filterRules.value).toEqual(draft)
    expect(grid.sortFilterDirty.value).toBe(true)
    await grid.setManualRowsOnly(false)
    expect([...server.requests.at(-1)!.url.searchParams]).toEqual(before)
    expect(grid.filterRules.value).toEqual(draft)
    expect(grid.sortRules.value).toEqual([{ fieldId: TITLE.id, direction: 'desc' }])
    expect(grid.sortFilterDirty.value).toBe(true)
    expect(server.requests.every(({ method }) => method === 'GET')).toBe(true)
  })

  it('ignores a late old append and a late filtered result after clearing or switching views', async () => {
    const server = makeServer()
    const { grid, viewId } = await mountGrid(server)
    const releaseAppend = server.pauseNextRead()
    const append = grid.loadMore()
    await grid.setManualRowsOnly(true)
    releaseAppend()
    await append
    expect(rowIds(grid)).toEqual(['manual-1', 'manual-2'])

    await grid.setManualRowsOnly(false)
    const releaseClearedRead = server.pauseNextRead()
    const clearedRead = grid.setManualRowsOnly(true)
    await grid.setManualRowsOnly(false)
    releaseClearedRead()
    await clearedRead
    expect(rowIds(grid)).toEqual(['plm-1', 'plm-2'])

    const releaseFilteredRead = server.pauseNextRead()
    const filteredRead = grid.setManualRowsOnly(true)
    viewId.value = 'view_other'
    await nextTick()
    await vi.waitFor(() => expect(grid.loading.value).toBe(false))
    releaseFilteredRead()
    await filteredRead
    expect(grid.manualRowsOnly.value).toBe(false)
    expect(rowIds(grid)).toEqual(['plm-1', 'plm-2'])
    expect(server.requests.at(-1)?.url.searchParams.get('manualRowsOnly')).toBeNull()

    await grid.setManualRowsOnly(true)
    viewId.value = 'view_grid'
    viewId.value = 'view_other'
    await vi.waitFor(() => expect(rowIds(grid)).toEqual(['plm-1', 'plm-2']))
  })

  it('serializes the same selection in aggregate requests and omits it for all rows', async () => {
    const server = makeServer()
    await server.client.aggregateView({ sheetId: 'sheet_stock_prep', manualRowsOnly: true, statsFields: ['quantity'] })
    await server.client.aggregateView({ sheetId: 'sheet_stock_prep' })
    const [filtered, all] = server.requests
    expect(filtered.url.searchParams.get('manualRowsOnly')).toBe('true')
    expect(filtered.url.searchParams.get('statsFields')).toBe('quantity')
    expect(all.url.searchParams.get('manualRowsOnly')).toBeNull()
  })
})

describe('Batch rows (the source table link of a pushed batch)', () => {
  const all = Array.from({ length: 5 }, (_, n) => ({ id: `row-${n + 1}`, version: 1, data: { title: `Row ${n + 1}` } }))
  const delivery = 'a.145f46c0-b547-45a2-9b42-386643d60d34'
  const batches: Record<string, string[]> = { one: ['row-2', 'row-3', 'row-5'], two: ['row-4'], [delivery]: ['row-2', 'row-3', 'row-5'] }
  type Mode = 'narrows' | 'refuses' | 'ignores the parameter' | 'partial'

  async function openLink(options: { batchRows?: string; viewId?: string; mode?: Mode } = {}) {
    const state = { mode: options.mode ?? 'narrows' as Mode }
    const requests: { url: URL; method: string }[] = []
    let held: Promise<void> | undefined
    const client = new MultitableApiClient({
      fetchFn: vi.fn(async (input: string, init?: RequestInit) => {
        const url = new URL(input, 'http://metasheet.local')
        requests.push({ url, method: init?.method ?? 'GET' })
        const wait = held
        held = undefined
        await wait
        const batch = state.mode === 'ignores the parameter' ? null : url.searchParams.get('batchRows')
        if (batch !== null && (state.mode === 'refuses' || !batches[batch])) {
          return new Response(JSON.stringify({ ok: false, error: { code: 'BATCH_ROWS_UNAVAILABLE', message: 'refused' } }), { status: 404 })
        }
        const partial = batch !== null && state.mode === 'partial'
        const rows = batch === null ? all : all.filter(row => batches[batch].includes(row.id) && (!partial || row.id === 'row-5'))
        const offset = Number(url.searchParams.get('offset') ?? 0)
        const limit = Number(url.searchParams.get('limit'))
        return new Response(JSON.stringify({ ok: true, data: {
          fields: [TITLE, { id: 'due', name: 'Due', type: 'date' }], rows: rows.slice(offset, offset + limit),
          view: { id: url.searchParams.get('viewId'), name: 'Grid', type: 'grid', groupInfo: {} },
          page: { offset, limit, total: rows.length, hasMore: offset + limit < rows.length },
          ...(batch === null ? {} : { meta: { batchRows: { total: rows.length, ...(partial ? { partial } : {}) } } }),
        } }))
      }),
    })
    const sheetId = ref('sheet')
    const viewId = ref('fill')
    const route = ref({ batchRows: 'batchRows' in options ? options.batchRows : 'one', sheetId: 'sheet', viewId: options.viewId ?? 'fill' })
    const opening = ref(false)
    const ended = vi.fn()
    let grid!: ReturnType<typeof useMultitableGrid>
    let scope!: ReturnType<typeof useBatchRowsScope>
    root = document.createElement('div')
    document.body.appendChild(root)
    app = createApp({
      setup() {
        scope = useBatchRowsScope({ sheetId, viewId, route: () => route.value, opening: () => opening.value, onEnd: ended })
        grid = useMultitableGrid({ sheetId, viewId, client, batchRows: scope.batchRows, pageSize: 2 })
        return () => h('div')
      },
    })
    app.mount(root)
    const settle = async () => { await nextTick(); await vi.waitFor(() => expect(grid.loading.value).toBe(false)) }
    await settle()
    return { grid, scope, sheetId, viewId, route, opening, ended, requests, state, settle, hold: () => { let release!: () => void; held = new Promise(done => { release = done }); return release } }
  }
  const asked = (requests: { url: URL }[]) => requests.map(({ url }) => url.searchParams.get('batchRows'))

  it('refreshes the visible batch when previously readable rows disappear during pagination', async () => {
    const { grid, scope, requests, state, settle } = await openLink({ batchRows: delivery })
    expect(rowIds(grid)).toEqual(['row-2', 'row-3'])
    expect(grid.batchRowsPartial.value).toBe(false)
    state.mode = 'partial'
    await grid.loadMore()
    expect(asked(requests)).toEqual([delivery, delivery, delivery])
    expect(rowIds(grid)).toEqual(['row-5'])
    expect(grid.batchRowsPartial.value).toBe(true)
    expect(grid.batchRowsTotal.value).toBe(1)
    scope.endBatchRows()
    await settle()
    expect(grid.batchRowsPartial.value).toBe(false)
  })

  it('clears the previous page if the delivery is refused on the next page', async () => {
    const { grid, state } = await openLink({ batchRows: delivery })
    state.mode = 'refuses'
    await grid.loadMore()
    expect(rowIds(grid)).toEqual([])
    expect(grid.loadError.value).toEqual({ kind: 'failed', batchRows: true })
  })

  it('never reads the whole table for a batch link, pages inside the batch, and returns to all rows on request', async () => {
    const { grid, scope, requests, ended, settle } = await openLink()
    expect(rowIds(grid)).toEqual(['row-2', 'row-3'])
    expect(grid.batchRowsTotal.value).toBe(3)
    expect(grid.page.value.total).toBe(3)
    await grid.loadMore()
    expect(rowIds(grid)).toEqual(['row-2', 'row-3', 'row-5'])
    expect(asked(requests)).toEqual(['one', 'one'])
    scope.endBatchRows()
    expect(rowIds(grid)).toEqual([])
    await settle()
    expect(rowIds(grid)).toEqual(['row-1', 'row-2'])
    expect(asked(requests).at(-1)).toBeNull()
    expect(grid.batchRowsTotal.value).toBeNull()
    expect(ended).toHaveBeenCalledOnce()
    // Only reads: neither the shared view nor a personal one was written.
    expect(requests.every(({ method }) => method === 'GET')).toBe(true)
  })

  it('keeps an invalid date draft unsaved while apply and refresh stay within the batch', async () => {
    const { grid, requests } = await openLink()
    const draft = { fieldId: 'due', operator: 'is', value: '2027-02-29' }
    grid.addFilterRule(draft)
    grid.setFilterInvalid(true)
    grid.applySortFilter()
    await nextTick()
    expect(requests).toHaveLength(1)
    await grid.reloadCurrentPage()
    expect(rowIds(grid)).toEqual(['row-2', 'row-3'])
    expect(grid.batchRowsTotal.value).toBe(3)
    expect(grid.page.value.total).toBe(3)
    expect(grid.filterRules.value).toEqual([draft])
    expect(grid.filterInvalid.value).toBe(true)
    expect(asked(requests)).toEqual(['one', 'one'])
    expect(requests.every(({ method }) => method === 'GET')).toBe(true)
  })

  it('ends on a view or sheet switch and does not come back with the view', async () => {
    const { grid, viewId, sheetId, requests, ended, settle, route } = await openLink()
    viewId.value = 'other'
    await settle()
    expect(ended).toHaveBeenCalledOnce()
    viewId.value = 'fill'
    await settle()
    expect(rowIds(grid)).toEqual(['row-1', 'row-2'])
    expect(asked(requests)).toEqual(['one', null, null])
    route.value = { batchRows: 'two', sheetId: 'sheet', viewId: 'fill' }
    await settle()
    expect(rowIds(grid)).toEqual(['row-4'])
    sheetId.value = 'another'
    await settle()
    expect(asked(requests).at(-1)).toBeNull()
  })

  it('stays narrowed when the linked view is gone and the opening page falls back to another view', async () => {
    const { grid, viewId, opening, requests, ended, settle } = await openLink()
    opening.value = true
    viewId.value = 'fallback'
    await settle()
    expect(rowIds(grid)).toEqual(['row-2', 'row-3'])
    expect(asked(requests)).toEqual(['one', 'one'])
    expect(ended).not.toHaveBeenCalled()
  })

  it.each<Mode>(['refuses', 'ignores the parameter'])('shows no rows when the server %s, and all rows only on request', async (mode) => {
    const { grid, scope, state, settle } = await openLink({ mode })
    expect(rowIds(grid)).toEqual([])
    expect(grid.loadError.value).toEqual({ kind: 'failed', batchRows: true })
    state.mode = 'narrows'
    scope.endBatchRows()
    await settle()
    expect(grid.loadError.value).toBeNull()
    expect(rowIds(grid)).toEqual(['row-1', 'row-2'])
  })

  it('removes rows already shown once a reload is refused', async () => {
    const { grid, state } = await openLink()
    state.mode = 'refuses'
    await grid.reloadCurrentPage()
    expect(rowIds(grid)).toEqual([])
    expect(grid.loadError.value?.batchRows).toBe(true)
  })

  it('drops a late batch answer after the whole table was asked for', async () => {
    const { grid, scope, settle, hold } = await openLink()
    const release = hold()
    const late = grid.reloadCurrentPage()
    await nextTick()
    scope.endBatchRows()
    await settle()
    release()
    await late
    expect(rowIds(grid)).toEqual(['row-1', 'row-2'])
    expect(grid.batchRowsTotal.value).toBeNull()
  })

  it('searches the whole view for a viewer filter set right after the batch was left', async () => {
    const { grid, scope, requests, settle } = await openLink()
    scope.endBatchRows()
    await grid.setViewerFilter({ label: 'whole view', conditions: [{ fieldId: TITLE.id, operator: 'is', value: 'x' }] })
    await settle()
    const last = requests.at(-1)!.url.searchParams
    expect([last.get('batchRows'), last.get('viewerFilter')]).toEqual([null, grid.viewerFilterParam.value])
    expect(requests.some(({ url }) => url.searchParams.has('batchRows') && url.searchParams.has('viewerFilter'))).toBe(false)
    expect(rowIds(grid)).toEqual(['row-1', 'row-2'])
  })

  it('reads all rows without a batch', async () => {
    const { grid, requests } = await openLink({ batchRows: undefined })
    expect(rowIds(grid)).toEqual(['row-1', 'row-2'])
    expect(asked(requests)).toEqual([null])
  })

  it.each([
    [{ shown: 3, total: 3 }, '正在查看本批记录：本批 3 条，当前显示 3 条', ''],
    [{ shown: 1, total: 3 }, '正在查看本批记录：本批 3 条，当前显示 1 条', '其余 2 条被筛选或搜索隐藏。'],
    [{ shown: 0, total: 0, partial: true }, '正在查看本批记录：当前显示 0 条', '部分行已删除或当前不能查看'],
    [{ shown: 1, total: null }, '正在查看本批记录：当前显示 1 条', ''],
    [{ shown: null, total: 3 }, '正在查看本批记录', ''],
    [{ shown: null, total: null, refused: true }, '无法只显示本批记录：这批记录不存在、其中有记录已删除，或您不能查看。', ''],
  ])('says what is shown for %j', (props, title, hint) => {
    const showAll = vi.fn()
    root = document.createElement('div')
    app = createApp({ render: () => h(MetaBatchRowsBanner, { isZh: true, ...props, onShowAll: showAll }) })
    app.mount(root)
    expect(root.querySelector('strong')?.textContent).toBe(title)
    expect(root.querySelector('[data-testid="batch-rows-hint"]')?.textContent ?? '').toBe(hint)
    root.querySelector<HTMLButtonElement>('[data-testid="batch-rows-show-all"]')!.click()
    expect(showAll).toHaveBeenCalledOnce()
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createApp, h as render, nextTick, ref, type App as VueApp } from 'vue'

// 项目查询 was merged into 项目列表 on 2026-12-25. This suite keeps what that page could do, now on the list:
//
//   Q-01 来源 × 状态 × 搜索 are AND; `both` is a subset of `mvp` and of `pull_target`; the chip counts
//        follow the source and the search.
//   Q-02 a link restores the filters and the open summary; unknown values fall back to 「全部」.
//   Q-03 a change is emitted once with the whole state; defaults leave no key in the URL.
//   Q-04 a project's board is read only when its summary is opened, once, never polled.
//   Q-06 / Q-14 without `sources` the filter is off, says why, and cannot empty the list.
//   Q-07 the search term reaches neither storage nor any request.
//   Q-08 the summary's two actions carry the project number and add no second filled button.
//   Q-09 最近导出: 「从未导出过」 only when the server read the whole history.
//   Q-15 the summary's row count never prints 「读不到」 as 0.
//   Q-17 projects removed from the list can still be found.
//   Q-18 an old link's status says how many projects this list groups elsewhere.
//   Q-19 a filtered link says nothing about matches while the list is being read, and after a failed
//        read speaks only for the projects this computer remembers. Neither state gives a count or a total.
// The URL half (which keys are written, the old `?tab=`) is in StockPreparationWorkspace.spec.ts.

const h = vi.hoisted(() => ({ locale: 'zh-CN' as string, apiFetch: vi.fn() }))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({ locale: ref(h.locale), isZh: ref(h.locale === 'zh-CN'), setLocale: vi.fn() }),
}))
vi.mock('../src/utils/api', async () => ({
  ...await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api'),
  apiFetch: h.apiFetch,
}))

import StockPreparationOperatorHome from '../src/components/integration/stockPreparation/StockPreparationOperatorHome.vue'
import {
  removeStockPrepRecentProject,
  type StockPrepRecentProjectEntry,
} from '../src/services/integration/stockPreparation/operatorHomeMemory'
import {
  stockPrepLastExportDisplay,
  stockPrepListQueryFromRoute,
  stockPrepListUrlState,
  type StockPrepListQuery,
} from '../src/services/integration/stockPreparation/projectQuery'

const SCOPE = { tenantId: 'tenant-a', workspaceId: 'workspace-default' }
const A = 'PQ-0001'
const B = 'PQ-0002'
const C = 'PQ-0003'
type Row = Record<string, unknown>

function row(projectNo: string, overrides: Row = {}): Row {
  return { projectId: projectNo, projectNo, projectName: null, projectStatus: 'active', pendingDecisionCount: 0, ...overrides }
}
function directory(projects: Row[], overrides: Row = {}): Row {
  return {
    tenantId: SCOPE.tenantId, directoryReady: true, ledgerReady: true, pullTargetReady: true,
    projectCount: projects.length, pendingProjectCount: 0, lastExportAtMayBeIncomplete: false, projects, ...overrides,
  }
}
const three = () => directory([
  row(A, { projectName: '甲项目', pendingDecisionCount: 2, sources: ['mvp'] }),
  row(B, { projectName: '乙项目', pendingDecisionCount: 1, sources: ['pull_target'] }),
  row(C, { projectName: '丙项目', sources: ['mvp', 'pull_target'] }),
])
function board(projectNo: string, overrides: Row = {}): Row {
  return {
    tenantId: SCOPE.tenantId, projectNo, projectName: null, projectStatus: 'active', snapshotBatchCount: 0,
    openExceptionCount: 0, heldLineCount: 0, readyLineCount: 0, archivedSnapshotPresent: false,
    pullTargetReady: true, pulledRowCount: 12, activePulledRowCount: 11, pulledRowCountBounded: false,
    lastChangedFromPlmAt: null, lastChangedFromPlmBounded: false, pendingDecisionCount: 0,
    directoryReady: true, ledgerReady: true, ...overrides,
  }
}
function answerBoards(boards: Record<string, Row>): void {
  h.apiFetch.mockImplementation(async (path: string) => {
    const no = decodeURIComponent(/\/projects\/([^/?]+)\/board/.exec(path)?.[1] ?? '')
    return boards[no]
      ? new Response(JSON.stringify({ ok: true, data: boards[no] }))
      : new Response(JSON.stringify({ ok: false, error: { code: 'STOCK_PREPARATION_PROJECT_BOARD_NOT_FOUND' } }), { status: 404 })
  })
}
const boardReads = () => h.apiFetch.mock.calls.filter(([path]) => String(path).includes('/board')).length

let app: VueApp | null = null
let root: HTMLElement
let emitted: StockPrepListQuery[]
let navigated: string[][]

async function flush(): Promise<void> {
  for (let i = 0; i < 5; i += 1) {
    await nextTick()
    await new Promise((resolve) => setTimeout(resolve, 0))
  }
}
async function mount(input: { canPull?: boolean; directory?: Row | null; loaded?: boolean; memory?: StockPrepRecentProjectEntry[]; targets?: Row[]; query?: Record<string, unknown> } = {}): Promise<void> {
  app?.unmount()
  root.innerHTML = ''
  emitted = []
  navigated = []
  app = createApp({
    render: () => render(StockPreparationOperatorHome, {
      scope: SCOPE,
      directory: (input.directory === undefined ? three() : input.directory) as never,
      directoryLoaded: input.loaded ?? true,
      canPull: input.canPull ?? true,
      memory: input.memory ?? [],
      projectTargets: input.targets ? { count: input.targets.length, limit: 200, items: input.targets } as never : null,
      listQuery: input.query ? stockPrepListQueryFromRoute(input.query) : null,
      onListQueryChange: (query: StockPrepListQuery) => emitted.push(query),
      onNavigateStage: (...args: string[]) => navigated.push(args),
      onOpenProject: (no: string) => navigated.push(['open-project', no]),
    }),
  })
  app.mount(root)
  await flush()
}
const get = <T extends HTMLElement = HTMLElement>(id: string) => root.querySelector<T>(`[data-testid="${id}"]`)
const home = <T extends HTMLElement = HTMLElement>(id: string) => get<T>(`stock-prep-operator-home-${id}`)
const summary = <T extends HTMLElement = HTMLElement>(id: string) => get<T>(`stock-prep-project-summary-${id}`)
const listed = () => [...root.querySelectorAll('[data-testid="stock-prep-operator-home-card"]')].map((card) => card.getAttribute('data-project-no'))
const card = (no: string) => root.querySelector<HTMLElement>(`[data-testid="stock-prep-operator-home-card"][data-project-no="${no}"]`)!
const chip = (key: string) => home(`filter-${key}`)!.textContent!.replace(/\s+/g, '')
async function setValue(el: HTMLInputElement | HTMLSelectElement, value: string): Promise<void> {
  el.value = value
  el.dispatchEvent(new Event(el instanceof HTMLSelectElement ? 'change' : 'input'))
  await flush()
}
async function check(id: string): Promise<void> {
  home<HTMLInputElement>(id)!.click()
  await flush()
}
async function openSummary(no: string): Promise<void> {
  card(no).querySelector<HTMLButtonElement>('[data-testid="stock-prep-operator-home-card-summary"]')!.click()
  await flush()
}

beforeEach(() => {
  root = document.createElement('div')
  document.body.appendChild(root)
  h.locale = 'zh-CN'
  h.apiFetch.mockReset()
  answerBoards({})
  localStorage.clear()
})
afterEach(() => {
  app?.unmount()
  app = null
  root.remove()
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('更多筛选 (Q-01 / Q-06 / Q-09 / Q-14 / Q-17)', () => {
  it('starts folded and simple; the source filter, the status and the search are AND, and the counts follow', async () => {
    await mount()
    expect(home('more-toggle')!.getAttribute('aria-expanded')).toBe('false')
    expect(home('more-filters')!.style.display).toBe('none')
    expect(home('card-details')).toBeNull()

    home<HTMLButtonElement>('more-toggle')!.click()
    await flush()
    expect(home('more-filters')!.style.display).toBe('')
    const source = home<HTMLSelectElement>('source')!
    expect([...source.options].map((option) => option.textContent)).toEqual(['全部', '平台登记', '自助拉取', '两者都有'])
    await setValue(source, 'mvp')
    expect(listed()).toEqual([A, C])
    expect(chip('all')).toBe('全部2')
    expect(chip('pending_decision')).toBe('待确认1')
    expect(home('more-toggle')!.textContent).toContain('（1）')
    await setValue(source, 'both')
    expect(listed()).toEqual([C])
    await setValue(source, 'pull_target')
    expect(listed()).toEqual([B, C])
    await setValue(home<HTMLInputElement>('search')!, '乙')
    expect(listed()).toEqual([B])
    await setValue(source, 'mvp')
    expect(listed()).toEqual([])
    expect(home('filter-empty')!.textContent).toContain('清除筛选')
    home<HTMLButtonElement>('clear-search')!.click()
    await flush()
    expect(listed()).toEqual([A, B, C])
    expect(source.value).toBe('all')
  })

  it('shows source and last export on every row on request, and never claims 「从未」 without the whole history', async () => {
    const projects = [
      row(A, { sources: ['mvp', 'pull_target'], lastExportAt: '2026-09-01T00:00:00.000Z' }),
      row(B, { sources: ['pull_target'], lastExportAt: null }),
    ]
    const memory = [{ projectNo: C, updatedAt: '2026-09-01T00:00:00.000Z', postureKey: 'ready' as const }]
    await mount({ directory: directory(projects), memory })
    await check('show-details')
    const details = (no: string) => card(no).querySelector('[data-testid="stock-prep-operator-home-card-details"]')!.textContent!
    expect(details(A)).toContain('来源：平台登记 + 自助拉取')
    expect(details(A)).toContain('2026')
    expect(details(B)).toContain('最近导出：从未导出过')
    // A row only this computer remembers: nobody answered for it.
    expect(details(C)).toBe('来源：看不到 · 最近导出：—')

    await mount({ directory: directory(projects, { lastExportAtMayBeIncomplete: true }), query: { detail: '1' } })
    expect(details(B)).toContain('最近导出：—')
    expect(stockPrepLastExportDisplay(null, false)).toBe('never')
    expect(stockPrepLastExportDisplay(null, undefined)).toBe('unknown')
  })

  it('a source link on a deployment that reports no source leaves the list whole and says so', async () => {
    await mount({ directory: directory([row(A), row(B)]), query: { source: 'mvp' } })
    expect(listed()).toEqual([A, B])
    expect(home<HTMLSelectElement>('source')!.disabled).toBe(true)
    expect(home('source-hint')!.dataset.sourceHint).toBe('not_reported')
    expect(home('source-hint')!.textContent).toContain('没有生效')
    expect(home('status-note')!.textContent).toContain('只统计这台电脑打开过的项目')

    // An unreadable list is not the same statement.
    await mount({ directory: null, memory: [{ projectNo: B, updatedAt: '2026-09-01T00:00:00.000Z', postureKey: 'ready' }] })
    expect(listed()).toEqual([B])
    expect(home('source-hint')!.dataset.sourceHint).toBe('directory_unavailable')
    expect(home('source-hint')!.textContent).not.toContain('没有提供')
  })

  it('offers no filters to a tenant with no project', async () => {
    await mount({ directory: directory([]) })
    expect(home('more-toggle')).toBeNull()
    expect(home('more-filters')).toBeNull()
  })

  it('finds a project this computer removed from the list, with its status, without restoring it', async () => {
    removeStockPrepRecentProject(C, SCOPE)
    await mount()
    expect(listed()).toEqual([A, B])
    await setValue(home<HTMLInputElement>('search')!, '丙')
    expect(listed()).toEqual([])
    expect(home('hidden-banner')!.textContent).toContain('其中 1 个符合搜索')
    home<HTMLButtonElement>('show-removed')!.click()
    await flush()
    expect(listed()).toEqual([C])
    expect(card(C).querySelector('[data-testid="stock-prep-operator-home-removed-tag"]')!.textContent).toContain('已从列表移除')
    expect(card(C).querySelector('[data-testid="stock-prep-operator-home-card-remove"]')).toBeNull()
    await check('include-removed')
    expect(listed()).toEqual([])
    // An old 项目查询 link always listed them.
    await mount({ query: { tab: 'project-query' } })
    expect(listed()).toEqual([A, B, C])
    await mount({ query: { removed: '1' }, directory: directory([row(B), row(C)]) })
    card(B).querySelector<HTMLButtonElement>('[data-testid="stock-prep-operator-home-card-remove"]')!.click()
    await flush()
    expect(home('removed-notice')!.textContent).toContain('已标记为从列表移除；因为勾选了一起显示，它仍在下面。')
  })
})

describe('links (Q-02 / Q-03 / Q-16 / Q-18)', () => {
  it('restores filters and the open summary, and ignores unknown values', async () => {
    answerBoards({ [A]: board(A, { pendingDecisionCount: 2 }) })
    await mount({ query: { q: '甲', status: 'pending_decision', source: 'mvp', sel: A } })
    expect(home<HTMLInputElement>('search')!.value).toBe('甲')
    expect(home<HTMLSelectElement>('source')!.value).toBe('mvp')
    expect(home('filter-pending_decision')!.getAttribute('aria-pressed')).toBe('true')
    expect(listed()).toEqual([A])
    expect(get('stock-prep-project-summary')!.dataset.projectNo).toBe(A)
    expect(boardReads()).toBe(1)
    expect(emitted, 'a link is not a change').toEqual([])

    await mount({ query: { status: 'nope', source: ['nope'], sel: 7 } })
    expect(home('filter-all')!.getAttribute('aria-pressed')).toBe('true')
    expect(listed()).toEqual([A, B, C])
    expect(get('stock-prep-project-summary')).toBeNull()
  })

  it('emits the whole state once per change; the URL form drops defaults and round-trips', async () => {
    await mount()
    home<HTMLButtonElement>('filter-pending_decision')!.click()
    await flush()
    expect(emitted).toHaveLength(1)
    expect(stockPrepListUrlState(emitted[0])).toEqual({
      q: undefined, status: 'pending_decision', source: undefined, sel: undefined, pull: undefined, detail: undefined, removed: undefined,
    })
    const full = stockPrepListQueryFromRoute({
      q: '甲'.repeat(200), status: 'fill', source: 'both', sel: ` ${A} `, pull: '1', detail: '1', removed: '1',
    })
    expect(full).toMatchObject({ status: 'fill', source: 'both', selection: A, pullOnly: true, showDetails: true, includeRemoved: true })
    expect(full.search).toHaveLength(120)
    expect(stockPrepListQueryFromRoute(stockPrepListUrlState(full))).toEqual(full)
  })

  it('an old link’s 「可导出」 says how many of its projects this list shows elsewhere', async () => {
    const pulled = { archived: false, missingComponentsCount: 0, pulledRowCount: 4, sources: ['pull_target'] }
    const target = { status: 'active', rowCount: 4, activeRowCount: 4, countsBounded: false, warehouseOpenCount: 0 }
    const input = {
      directory: directory([row(A, pulled), row(B, pulled)]),
      targets: [
        { ...target, projectNo: A, sheetId: 'sheet-a', procurementOpenCount: 0 },
        { ...target, projectNo: B, sheetId: 'sheet-b', procurementOpenCount: 2 },
      ],
    }
    await mount({ ...input, query: { tab: 'project-query', status: 'ready' } })
    expect(listed()).toEqual([A])
    expect(chip('fill')).toBe('待填写1')
    expect(home('old-link-note')!.textContent).toContain('还有 1 个项目也算「可导出」')
    await mount({ ...input, query: { tab: 'home', status: 'ready' } })
    expect(listed()).toEqual([A])
    expect(home('old-link-note')).toBeNull()
  })
})

describe('a filtered link before the list is read, or when it cannot be (Q-19)', () => {
  const memory = [{ projectNo: A, updatedAt: '2026-09-01T00:00:00.000Z', postureKey: 'ready' as const }]
  const links = [{ q: '甲项目' }, { status: 'pending_decision' }]

  it.each(links)('says nothing about matches while the list is being read: %o', async (link) => {
    const query = { tab: 'project-query', sel: A, ...link }
    await mount({ directory: null, loaded: false, memory, query })
    expect(home('loading')).not.toBeNull()
    expect(listed()).toEqual([])
    expect(home('filter-empty')).toBeNull()
    expect(summary('outside-list')).toBeNull()
    // The same link once the list is read: the project was there all along.
    await mount({ memory, query })
    expect(listed()).toContain(A)
  })

  it.each(links)('after a failed read speaks only for what this computer remembers, and never says to pull: %o', async (link) => {
    await mount({ directory: null, memory, query: { tab: 'project-query', ...link } })
    expect(home('empty')!.dataset.emptyState).toBe('directory_unavailable')
    const text = home('filter-empty')!.textContent!
    expect(text).toContain('完整的项目清单这次没有读到')
    expect(text).toContain('这台电脑记得的项目')
    expect(text).not.toMatch(/拉取|PLM|一个项目都没有/)
    home<HTMLButtonElement>('clear-search')!.click()
    await flush()
    expect(listed()).toEqual([A])
  })

  it.each([
    ['being read', false, {}], ['being read', false, { q: '甲项目' }],
    ['unreadable', true, {}], ['unreadable', true, { q: '甲项目' }],
  ] as const)('gives no total and no chip count while the list is %s (loaded: %s, link %o)', async (_state, loaded, query) => {
    await mount({ directory: null, loaded, memory, query })
    const filtered = 'q' in query
    expect(listed()).toEqual(filtered ? [] : [A])
    const chips = [...home('filters')!.querySelectorAll('button')].map((button) => button.textContent!.trim())
    expect(chips.slice(0, 2)).toEqual(['全部', '待确认'])
    expect(chips.join('')).not.toMatch(/\d/)
    expect(get('stock-prep-home-project-total')).toBeNull()
    const footer = get('stock-prep-home-footer')!
    expect(footer.textContent).not.toMatch(/共 \d+ 个项目/)
    expect(footer.textContent!.includes('已筛选')).toBe(filtered)

    await mount({ memory, query })
    expect(chip('all')).toBe(filtered ? '全部1' : '全部3')
    expect(get('stock-prep-home-project-total')!.textContent).toBe(filtered ? '共 1 个项目' : '共 3 个项目')
  })
})

describe('项目摘要 (Q-04 / Q-07 / Q-08 / Q-15)', () => {
  it('reads one board per project asked for, never polls, and closes back to the row', async () => {
    answerBoards({ [A]: board(A, { pendingDecisionCount: 3, pulledRowCount: 1240, activePulledRowCount: 1200 }), [B]: board(B) })
    await mount()
    expect(boardReads()).toBe(0)
    await openSummary(A)
    expect(boardReads()).toBe(1)
    expect(document.activeElement).toBe(summary('title'))
    expect(summary('title')!.textContent).toContain('甲项目 ' + A)
    expect(summary('rows')!.textContent).toContain('1240 行,其中 1200 行还有效')
    expect(summary('pending')!.textContent).toContain('3')
    expect(emitted.at(-1)!.selection).toBe(A)
    await openSummary(A)
    await flush()
    expect(boardReads()).toBe(1)
    await openSummary(B)
    expect(boardReads()).toBe(2)

    summary<HTMLButtonElement>('close')!.click()
    await flush()
    expect(get('stock-prep-project-summary')).toBeNull()
    expect(document.activeElement).toBe(card(B).querySelector('details summary'))
    expect(emitted.at(-1)!.selection).toBe('')
  })

  it('both actions carry the number, for a project with nothing pending too, and stay outlined', async () => {
    answerBoards({ [C]: board(C) })
    await mount()
    await openSummary(C)
    summary<HTMLButtonElement>('open-board')!.click()
    summary<HTMLButtonElement>('open-queue')!.click()
    expect(navigated).toEqual([['open-project', C], ['confirmation-queue', C]])
    expect(get('stock-prep-project-summary')!.querySelector('.sp-home__quick')).toBeNull()
  })

  it('says a failed read in words, and says when the project is not in the filtered list', async () => {
    await mount({ query: { q: '乙', sel: A } })
    expect(summary('error')!.textContent).toContain('还没有拉取过，点「拉取」把数据拉进来。')
    expect(summary('outside-list')).not.toBeNull()
    await mount({ query: { q: '甲', sel: A }, canPull: false })
    expect(summary('error')!.textContent).toContain('还没有拉取过，请联系负责拉取的同事。')
    expect(summary('outside-list')).toBeNull()
  })

  it('never prints an unreadable table or a missing archive as 0', async () => {
    const texts = async (overrides: Row) => {
      answerBoards({ [A]: board(A, overrides) })
      await mount({ query: { sel: A } })
      return { rows: summary('rows')!.textContent!, held: summary('held')!.textContent! }
    }
    const missing = await texts({ pullTargetReady: false, pulledRowCount: 0, activePulledRowCount: 0 })
    expect(missing.rows).toContain('备料主表还没建好')
    expect(missing.rows).not.toContain('0 行')
    expect(missing.held).toContain('管理员还没有留存快照')
    expect((await texts({ pulledRowCount: 0, activePulledRowCount: 0 })).rows).toContain('还没有行')
    expect((await texts({ pulledRowCount: 500, activePulledRowCount: 500, pulledRowCountBounded: true })).rows).toContain('超过 500 行')
    expect((await texts({ archivedSnapshotPresent: true, heldLineCount: 4 })).held).toContain('4')
  })

  it('keeps the project page’s words for the same field', () => {
    const read = (name: string) => readFileSync(join(__dirname, `../src/components/integration/stockPreparation/${name}.vue`), 'utf8')
    for (const sentence of ['备料主表还没建好', '还没有行', '行还有效']) {
      expect(read('StockPreparationProjectSummary')).toContain(sentence)
      expect(read('StockPreparationProjectBoardView')).toContain(sentence)
    }
  })

  it('the search term reaches neither storage nor a request', async () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem')
    const term = '张三的私人备注'
    answerBoards({ [A]: board(A) })
    await mount({ query: { sel: A } })
    await setValue(home<HTMLInputElement>('search')!, term)
    expect(emitted.at(-1)!.search).toBe(term)
    expect(JSON.stringify([setItem.mock.calls, h.apiFetch.mock.calls])).not.toContain(term)
    for (const file of ['components/integration/stockPreparation/StockPreparationProjectSummary.vue', 'services/integration/stockPreparation/projectQuery.ts']) {
      expect(readFileSync(join(__dirname, '../src', file), 'utf8')).not.toMatch(/(localStorage|console)\s*\./)
    }
  })
})

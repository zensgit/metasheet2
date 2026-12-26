import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App as VueApp, type Component } from 'vue'

// Stock Preparation MVP (#3751 — docs/development/stock-preparation-mvp-design-20260707.md).
// Frontend MVP view 1: the readonly PROJECT WORKSPACE view. Covers the loading → data render,
// empty, and error/404-soft states, and pins the values-free contract: the view renders only
// counts / status enums / an internal run handle, never a customer business value, and never the
// raw error body. Mirrors the shell spec's mocking idiom (vi.hoisted holder + mocked locale).

const h = vi.hoisted(() => ({
  locale: 'zh-CN' as string,
  getOverview: vi.fn(),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref(h.locale),
    isZh: ref(h.locale === 'zh-CN'),
    setLocale: vi.fn(),
  }),
}))

vi.mock('../src/services/integration/stockPreparation/projectWorkspace', () => ({
  getStockPreparationWorkspaceOverview: h.getOverview,
}))

import StockPreparationProjectWorkspaceView from '../src/components/integration/stockPreparation/StockPreparationProjectWorkspaceView.vue'
import type { StockPreparationWorkspaceOverview } from '../src/services/integration/stockPreparation/projectWorkspace'

// Business values planted as EXTRA fields on the mocked rows. A values-free view must render NONE
// of them — proving it reads a fixed whitelist rather than stringifying the row.
const PLANTED_DRAWING_NO = 'DWG-88472-A'
const PLANTED_MATERIAL_CODE = 'MAT-ZX9911'
const PLANTED_PROJECT_NAME = '涡轮增压器总成'
const PLANTED_QUANTITY = '73920'
const FORBIDDEN = [PLANTED_DRAWING_NO, PLANTED_MATERIAL_CODE, PLANTED_PROJECT_NAME, PLANTED_QUANTITY]

function overviewWithPlantedExtras(): StockPreparationWorkspaceOverview {
  // lastSyncRunId is intentionally digit-free so a stray digit guard cannot false-positive on it.
  return {
    projectCount: 2,
    statusCounts: { active: 1, paused: 1 },
    projects: [
      {
        projectId: 'proj-alpha',
        projectStatus: 'active',
        lastSyncRunId: 'sync-run-alpha',
        snapshotBatchCount: 4,
        openExceptionCount: 1,
        readyLineCount: 12,
        heldLineCount: 3,
        // Planted business values (not part of the type) — must never reach the DOM.
        drawingNo: PLANTED_DRAWING_NO,
        materialCode: PLANTED_MATERIAL_CODE,
        projectName: PLANTED_PROJECT_NAME,
        quantity: PLANTED_QUANTITY,
      },
      {
        projectId: 'proj-beta',
        projectStatus: 'paused',
        lastSyncRunId: null,
        snapshotBatchCount: 0,
        openExceptionCount: 0,
        readyLineCount: 0,
        heldLineCount: 0,
      },
    ],
  } as unknown as StockPreparationWorkspaceOverview
}

async function flushUi(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('StockPreparationProjectWorkspaceView (readonly, values-free)', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    h.locale = 'zh-CN'
    h.getOverview.mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    vi.clearAllMocks()
  })

  function mountView(props: Record<string, unknown> = {}): HTMLDivElement {
    app = createApp(StockPreparationProjectWorkspaceView as Component, props)
    app.mount(container!)
    return container!
  }

  it('passes on which project the pull panel wants to open', async () => {
    h.getOverview.mockResolvedValue(overviewWithPlantedExtras())
    const onNavigateStage = vi.fn()
    const root = mountView({ onNavigateStage })
    await flushUi()
    const panel = root.querySelector('[data-testid="stock-prep-project-sync"]') as Element & { __vueParentComponent: { emit: (event: string, ...args: unknown[]) => void } }
    panel.__vueParentComponent.emit('navigate-stage', 'confirmation-queue', 'SYN-PULLED')
    expect(onNavigateStage).toHaveBeenCalledWith('confirmation-queue', 'SYN-PULLED')
  })

  it('shows the loading state before the readonly GET settles, then renders the data view', async () => {
    let resolveOverview!: (value: StockPreparationWorkspaceOverview) => void
    h.getOverview.mockReturnValue(
      new Promise<StockPreparationWorkspaceOverview>((resolve) => {
        resolveOverview = resolve
      }),
    )

    const root = mountView()
    await nextTick()
    // Pending: loading indicator only, no data/empty/error.
    expect(root.querySelector('[data-testid="stock-prep-project-loading"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-overview"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-error"]')).toBeNull()

    resolveOverview(overviewWithPlantedExtras())
    await flushUi()

    // Settled: data view, loading gone.
    expect(root.querySelector('[data-testid="stock-prep-project-loading"]')).toBeNull()
    const overview = root.querySelector('[data-testid="stock-prep-project-overview"]')
    expect(overview).not.toBeNull()

    const rows = root.querySelectorAll('[data-testid="stock-prep-project-row"]')
    expect(rows.length).toBe(2)

    // Values-free fields DO render: status enum, counts, and the internal run handle.
    const text = root.textContent || ''
    expect(text).toContain('active')
    expect(text).toContain('paused')
    expect(text).toContain('sync-run-alpha')
    expect(text).toContain('归档快照数')
    expect(text).toContain('最近同步编号')
    expect(text).not.toContain('同步过几次')
    expect(rows[0].querySelectorAll('td')[1].textContent).toBe('4')
    expect(rows[1].querySelectorAll('td')[1].textContent).toBe('0')
    expect(text).toContain('12') // readyLineCount
    // Header summary carries projectCount + statusCounts.
    expect(root.querySelector('[data-testid="stock-prep-project-summary"]')?.textContent).toContain('2')

    // Values-free guard: no planted business value ever reaches the DOM.
    for (const forbidden of FORBIDDEN) {
      expect(text).not.toContain(forbidden)
    }
    // The GET was issued exactly once (readonly, no write retry loop).
    expect(h.getOverview).toHaveBeenCalledTimes(1)
  })

  it('emits select-project with the internal project handle when a row action is clicked', async () => {
    h.getOverview.mockResolvedValue(overviewWithPlantedExtras())
    const onSelectProject = vi.fn()
    const root = mountView({ onSelectProject })
    await flushUi()

    const selectButtons = root.querySelectorAll('[data-testid="stock-prep-project-select"]')
    expect(selectButtons.length).toBe(2)
    ;(selectButtons[0] as HTMLButtonElement).click()
    await flushUi()

    // The internal MetaSheet handle is EMITTED (shared view1→view2 context), never rendered.
    expect(onSelectProject).toHaveBeenCalledTimes(1)
    expect(onSelectProject).toHaveBeenCalledWith('proj-alpha')
    expect(root.textContent || '').not.toContain('proj-alpha')

    ;(selectButtons[1] as HTMLButtonElement).click()
    expect(onSelectProject).toHaveBeenCalledWith('proj-beta')
  })

  // 项目接入 (the sync entry) mounts at the TOP of this view, and every row gains a 刷新 that arms it.
  it('mounts the 项目接入 panel above the table', async () => {
    h.getOverview.mockResolvedValue(overviewWithPlantedExtras())
    const root = mountView()
    await flushUi()
    const panel = root.querySelector('[data-testid="stock-prep-project-sync"]')
    const table = root.querySelector('.sp-project__table-wrap')
    expect(panel).not.toBeNull()
    expect(table).not.toBeNull()
    // DOCUMENT ORDER is the assertion: 接入 above 已接入, so the row-level 刷新 points UP at the
    // input rather than at a control the operator has to go looking for.
    expect(panel!.compareDocumentPosition(table!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('every row carries a 刷新 whose label matches what it does — arms the sync panel, never claims to resync on its own', async () => {
    h.getOverview.mockResolvedValue(overviewWithPlantedExtras())
    const root = mountView()
    await flushUi()

    const refreshButtons = root.querySelectorAll('[data-testid="stock-prep-project-refresh"]')
    expect(refreshButtons.length).toBe(2)
    // The label must NOT promise a resync the click cannot perform (dead-control finding): a bare
    // "Re-sync this project" reads as done-in-one-click, which this button is not.
    const label = refreshButtons[0].getAttribute('aria-label') || ''
    expect(label).not.toBe('重新同步这个项目')
    // It must instead say what the click actually does — point at the field above to sync.
    expect(label).toBe('在上方填写项目号来同步这个项目')

    // Before: no explanation on screen.
    expect(root.querySelector('[data-testid="stock-prep-project-sync-armed"]')).toBeNull()
    ;(refreshButtons[0] as HTMLButtonElement).click()
    await flushUi()

    // After: the panel says WHY the number has to be typed. It must NOT have run anything — this
    // projection is values-free by contract, so the row has no project NUMBER to sync with, and a
    // panel that guessed would pull the wrong project's BOM.
    const armed = root.querySelector('[data-testid="stock-prep-project-sync-armed"]') as HTMLElement
    expect(armed).not.toBeNull()
    expect(armed.textContent).toContain('系统没有保存')
    // The internal handle is still never rendered.
    expect(root.textContent || '').not.toContain('proj-alpha')
  })

  it('describes archive counts and the last sync handle separately in English', async () => {
    h.locale = 'en'
    h.getOverview.mockResolvedValue(overviewWithPlantedExtras())
    const root = mountView()
    await flushUi()
    expect(root.textContent).toContain('Archived snapshots')
    expect(root.textContent).toContain('Last sync run ID')
    expect(root.textContent).toContain('View archived snapshots')
    expect(root.textContent).not.toContain('Times synced')
  })

  it('does not infer that no sync occurred from an empty list of visible projects', async () => {
    h.getOverview.mockResolvedValue({ projectCount: 0, statusCounts: {}, projects: [] })
    const root = mountView()
    await flushUi()

    expect(root.querySelector('[data-testid="stock-prep-project-empty"]')).not.toBeNull()
    expect(root.textContent).toContain('暂无可查看的项目')
    expect(root.querySelector('[data-testid="stock-prep-project-overview"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-error"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-loading"]')).toBeNull()
  })

  it('renders a neutral error state when the GET rejects (404-soft), never the raw error body', async () => {
    const rawBody = 'connectionString=host=erp;pwd=secret-42007;'
    h.getOverview.mockRejectedValue(new Error(`404 Not Found ${rawBody}`))
    const root = mountView()
    await flushUi()

    const errorEl = root.querySelector('[data-testid="stock-prep-project-error"]')
    expect(errorEl).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-overview"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-loading"]')).toBeNull()

    // The raw error body (status text, connection string, secret) must NOT be surfaced.
    const text = root.textContent || ''
    expect(text).not.toContain(rawBody)
    expect(text).not.toContain('secret')
    expect(text).not.toContain('404')
    expect(text).not.toMatch(/\d{5,}/)
  })

  it('renders the English neutral error copy when locale is not zh-CN', async () => {
    h.locale = 'en'
    h.getOverview.mockRejectedValue(new Error('boom'))
    const root = mountView()
    await flushUi()
    const errorEl = root.querySelector('[data-testid="stock-prep-project-error"]') as HTMLElement
    expect(errorEl).not.toBeNull()
    expect(errorEl.textContent).toMatch(/not ready/i)
  })

  // H4-3 (responsive + long-table usability): the error state offers a Retry that re-runs the same
  // readonly load() and recovers — same idiom as the H4-1 dashboard retry.
  it('H4-3: the error state offers a Retry that re-runs load() and recovers', async () => {
    h.getOverview.mockRejectedValue(new Error('boom'))
    const root = mountView()
    await flushUi()
    const retry = root.querySelector('[data-testid="stock-prep-project-retry"]') as HTMLButtonElement | null
    expect(retry).not.toBeNull()
    expect(retry?.getAttribute('aria-label')).toBe('重试读取项目工作台')

    h.getOverview.mockResolvedValue(overviewWithPlantedExtras()) // the retry succeeds
    const callsBefore = h.getOverview.mock.calls.length
    retry!.click()
    await flushUi()
    expect(h.getOverview.mock.calls.length).toBeGreaterThan(callsBefore)
    expect(root.querySelector('[data-testid="stock-prep-project-error"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-overview"]')).not.toBeNull()
  })

  it('H4-3: the retry button is bilingual + carries an accessible name (aria-label)', async () => {
    h.locale = 'en'
    h.getOverview.mockRejectedValue(new Error('boom'))
    const root = mountView()
    await flushUi()
    const retry = root.querySelector('[data-testid="stock-prep-project-retry"]') as HTMLButtonElement
    expect(retry.textContent?.trim()).toBe('Retry')
    expect(retry.getAttribute('aria-label')).toBe('Retry loading the project workspace')
  })

  // H4-3 keyboard: the table wrap is a jsdom-testable, load-bearing scroll region — attribute
  // presence is what a future refactor could silently delete (unlike the CSS focus ring, which
  // jsdom cannot compute and is verified only via the browser harness in the PR description).
  it('H4-3: the table wrap is a keyboard-reachable scroll region (tabindex/role/aria-label)', async () => {
    h.getOverview.mockResolvedValue(overviewWithPlantedExtras())
    const root = mountView()
    await flushUi()
    const wrap = root.querySelector('.sp-project__table-wrap') as HTMLElement
    expect(wrap).not.toBeNull()
    expect(wrap.getAttribute('tabindex')).toBe('0')
    expect(wrap.getAttribute('role')).toBe('region')
    expect(wrap.getAttribute('aria-label')).toBeTruthy()
  })

  // H4-2 keyboard (H4-1 pattern, StockPreparationDashboardView.vue): the error branch unmounts
  // the retry button while the load is in flight, so the browser drops focus to <body>. A keyboard
  // operator who pressed Retry must not be stranded there when the failed state re-renders.
  it('H4-2: a failed retry returns focus to the retry button (our own unmount dropped it to body)', async () => {
    h.getOverview.mockRejectedValue(new Error('503'))
    const root = mountView()
    await flushUi()
    const retry = root.querySelector('[data-testid="stock-prep-project-retry"]') as HTMLButtonElement
    retry.focus()
    expect(document.activeElement).toBe(retry)
    retry.click() // still failing → the button unmounts during the load, dropping focus to <body>, then re-mounts
    await flushUi()
    expect(root.querySelector('[data-testid="stock-prep-project-retry"]')).not.toBeNull()
    expect(document.activeElement).toBe(root.querySelector('[data-testid="stock-prep-project-retry"]'))
  })

  it('H4-2: a retry does NOT steal focus back if the operator Tabbed elsewhere while it was in flight', async () => {
    let releaseRetry: (v: unknown) => void = () => {}
    h.getOverview.mockRejectedValueOnce(new Error('503'))
    const root = mountView()
    await flushUi()
    const retry = root.querySelector('[data-testid="stock-prep-project-retry"]') as HTMLButtonElement
    retry.focus()
    // Hold the retry's load in flight, and fail it again so the retry button is still rendered on settle.
    h.getOverview.mockImplementation(() => new Promise((_res, rej) => { releaseRetry = () => rej(new Error('503')) }))
    retry.click()
    await flushUi()
    // The operator Tabs away to another control WHILE the retry is still loading.
    const elsewhere = document.createElement('button')
    document.body.appendChild(elsewhere)
    elsewhere.focus()
    expect(document.activeElement).toBe(elsewhere)
    releaseRetry(null)
    await flushUi()
    // Focus stays where the operator put it — restoring it here would be focus theft.
    expect(document.activeElement).toBe(elsewhere)
    elsewhere.remove()
  })
})

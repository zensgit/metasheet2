import { createRequire } from 'node:module'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h as renderH, nextTick, ref, type App as VueApp, type Component } from 'vue'

// Stock Preparation MVP (#3751 — docs/development/stock-preparation-mvp-design-20260707.md).
// Frontend MVP view 2: the readonly BOM SNAPSHOT BATCH & DIFF view. Covers the loading → batches
// render, empty (batchCount 0), error/404-soft, select-a-project (no projectId), and select-a-batch
// → diff-summary flows. The default comparison and its export contain only counts, status,
// flags and handles. Received lines and dispatch details are separate on-demand reads.

const h = vi.hoisted(() => ({
  locale: 'zh-CN' as string,
  listBatches: vi.fn(),
  getDiff: vi.fn(),
  listRows: vi.fn(),
  getDispatchHistory: vi.fn(),
  getReceivedLines: vi.fn(),
  downloadCsvFile: vi.fn(),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref(h.locale),
    isZh: ref(h.locale === 'zh-CN'),
    setLocale: vi.fn(),
  }),
}))

vi.mock('../src/services/integration/stockPreparation/stockPrepCsv', () => ({
  downloadCsvFile: h.downloadCsvFile,
}))

vi.mock('../src/services/integration/stockPreparation/bomSnapshotDiff', () => ({
  listStockPreparationSnapshotBatches: h.listBatches,
  getStockPreparationSnapshotDiff: h.getDiff,
  listStockPreparationSnapshotDiffRows: h.listRows,
  getStockPreparationSnapshotDispatchHistory: h.getDispatchHistory,
  getStockPreparationSnapshotReceivedLines: h.getReceivedLines,
}))

import StockPreparationSnapshotDiffView from '../src/components/integration/stockPreparation/StockPreparationSnapshotDiffView.vue'
import { parseIntegrationResponse } from '../src/services/integration/workbench'
import type {
  StockPreparationSnapshotBatchListResult,
  StockPreparationSnapshotDiffSummary,
} from '../src/services/integration/stockPreparation/bomSnapshotDiff'

// Business values planted as EXTRA fields on the mocked rows. A values-free view must render NONE of
// them — proving it reads a fixed whitelist rather than stringifying the row.
const PLANTED_DRAWING_NO = 'DWG-88472-A'
const PLANTED_MATERIAL_CODE = 'MAT-ZX9911'
const PLANTED_PROJECT_NAME = '涡轮增压器总成'
const PLANTED_QUANTITY = '73920'
const FORBIDDEN = [PLANTED_DRAWING_NO, PLANTED_MATERIAL_CODE, PLANTED_PROJECT_NAME, PLANTED_QUANTITY]

// Exercise the same status-bearing Error as the service, with and without a JSON envelope.
function refusedRead(status: 401 | 403) {
  const body = status === 401 ? PLANTED_MATERIAL_CODE : JSON.stringify({
    ok: false, error: { code: 'FORBIDDEN', message: PLANTED_MATERIAL_CODE },
  })
  return parseIntegrationResponse(new Response(body, { status }))
}

function batchListWithPlantedExtras(): StockPreparationSnapshotBatchListResult {
  // syncRunId is intentionally digit-free so a stray digit guard cannot false-positive on it.
  return {
    projectId: 'proj-alpha',
    batchCount: 2,
    batches: [
      {
        snapshotBatchId: 'batch-alpha',
        snapshotVersion: 3,
        snapshotStatus: 'active',
        syncRunId: 'sync-run-alpha',
        lineCount: 7,
        createdAtPresent: true,
        incomplete: false,
        // Planted business values (not part of the type) — must never reach the DOM.
        drawingNo: PLANTED_DRAWING_NO,
        materialCode: PLANTED_MATERIAL_CODE,
        projectName: PLANTED_PROJECT_NAME,
        quantity: PLANTED_QUANTITY,
      },
      {
        // Incomplete batch (#4002 semantics: run row absent → incomplete) — the view must surface
        // the boolean flag and disable this batch's diff entry.
        snapshotBatchId: 'batch-beta',
        snapshotVersion: 2,
        snapshotStatus: 'superseded',
        syncRunId: null,
        lineCount: 4,
        createdAtPresent: false,
        incomplete: true,
      },
    ],
  } as unknown as StockPreparationSnapshotBatchListResult
}

// TWO selectable (complete) batches, so a real A→B switch can be driven — batch-beta above is
// incomplete/disabled, so clicking "the batch-select button" only ever re-selects batch-alpha.
function batchListTwoComplete(): StockPreparationSnapshotBatchListResult {
  return {
    projectId: 'proj-alpha',
    batchCount: 2,
    batches: [
      { snapshotBatchId: 'batch-alpha', snapshotVersion: 3, snapshotStatus: 'active', syncRunId: 'sync-run-alpha', lineCount: 7, createdAtPresent: true, incomplete: false },
      { snapshotBatchId: 'batch-gamma', snapshotVersion: 4, snapshotStatus: 'active', syncRunId: 'sync-run-gamma', lineCount: 9, createdAtPresent: true, incomplete: false },
    ],
  } as unknown as StockPreparationSnapshotBatchListResult
}

// `baseId` distinguishes one batch's summary from another's in the DOM (it renders as a <code> handle),
// so a stale summary is detectable — batch A's `base-of-alpha` must never show while B is selected.
function diffSummary(baseId = 'batch-beta', batchId = 'batch-alpha'): StockPreparationSnapshotDiffSummary {
  return {
    snapshotBatchId: batchId,
    baseSnapshotBatchId: baseId,
    changeCounts: {
      added: 2,
      removed: 1,
      quantityChanged: 3,
      unitChanged: 0,
      versionChanged: 4,
      pathChanged: 0,
      missingChildBom: 1,
      fingerprintChanged: 5,
      componentCodeChanged: 6,
      materialChanged: 7,
    },
    blockingExceptionCount: 1,
  }
}

// `idPrefix` distinguishes one batch's rows from another's, so a stale-batch response is detectable in
// the DOM (batch A's `diff-alpha-*` must never show while batch B is open).
function diffRowsResult(idPrefix = 'diff', batchId = 'batch-alpha'): unknown {
  // Planted business values as EXTRA fields on each row — the values-free table must render NONE of them.
  return {
    snapshotBatchId: batchId,
    baseSnapshotBatchId: 'batch-beta',
    rowCount: 2,
    heldRowCount: 1,
    rows: [
      {
        diffId: `${idPrefix}-one`,
        diffType: 'changed',
        reviewStatus: 'held',
        changeTypes: ['quantity_changed', 'unit_changed'],
        reason: 'unit_mismatch',
        rowCount: 1,
        previousSnapshotLineId: 'line-prev-one',
        currentSnapshotLineId: 'line-cur-one',
        keyFingerprint: 'sha16:0123456789abcdef',
        previousPathKeyFingerprint: 'fedcba9876543210',
        currentPathKeyFingerprint: '0011223344556677',
        drawingNo: PLANTED_DRAWING_NO,
        materialCode: PLANTED_MATERIAL_CODE,
        projectName: PLANTED_PROJECT_NAME,
        quantity: PLANTED_QUANTITY,
      },
      {
        diffId: `${idPrefix}-two`,
        diffType: 'added',
        reviewStatus: 'ready',
        changeTypes: [],
        reason: null,
        rowCount: 4,
        previousSnapshotLineId: null,
        currentSnapshotLineId: 'line-cur-two',
        keyFingerprint: 'sha16:99aabbccddeeff00',
        previousPathKeyFingerprint: null,
        currentPathKeyFingerprint: '7788990011223344',
      },
    ],
  }
}

async function flushUi(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

// Open the row-detail drill-down after a batch's summary is showing.
async function openRowDetail(root: HTMLDivElement): Promise<void> {
  const toggle = root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-toggle"]') as HTMLButtonElement
  toggle.click()
  await flushUi()
}

function filterControls(root: HTMLDivElement) {
  const get = <T extends HTMLElement>(name: string) => root.querySelector<T>(`[data-testid="stock-prep-snapshot-diff-${name}"]`)!
  const group = get<HTMLSelectElement>('group')
  return {
    group,
    held: get<HTMLInputElement>('held-only'),
    technical: get<HTMLInputElement>('technical'),
    clear: get<HTMLButtonElement>('reset-filters'),
    summary: get('filter-summary'),
    rows: () => [...root.querySelectorAll<HTMLTableRowElement>('[data-testid="stock-prep-snapshot-diff-row"]')],
    async choose(value: string) {
      group.value = value
      group.dispatchEvent(new Event('change'))
      await flushUi()
    },
  }
}

describe('StockPreparationSnapshotDiffView (readonly, values-free)', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    h.locale = 'zh-CN'
    h.listBatches.mockReset()
    h.getDiff.mockReset()
    h.listRows.mockReset()
    h.getDispatchHistory.mockReset()
    h.getReceivedLines.mockReset()
    h.downloadCsvFile.mockReset()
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

  function mountView(props: Record<string, unknown> = { projectId: 'proj-alpha' }): HTMLDivElement {
    app = createApp(StockPreparationSnapshotDiffView as Component, props)
    app.mount(container!)
    return container!
  }

  it('shows the loading state before the readonly GET settles, then renders the batches', async () => {
    let resolveList!: (value: StockPreparationSnapshotBatchListResult) => void
    h.listBatches.mockReturnValue(
      new Promise<StockPreparationSnapshotBatchListResult>((resolve) => {
        resolveList = resolve
      }),
    )

    const root = mountView()
    await nextTick()
    // Pending: loading indicator only, no data/empty/error.
    expect(root.querySelector('[data-testid="stock-prep-snapshot-loading"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-overview"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-error"]')).toBeNull()

    resolveList(batchListWithPlantedExtras())
    await flushUi()

    // Settled: overview + rows, loading gone.
    expect(root.querySelector('[data-testid="stock-prep-snapshot-loading"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-overview"]')).not.toBeNull()
    const rows = root.querySelectorAll('[data-testid="stock-prep-snapshot-batch-row"]')
    expect(rows.length).toBe(2)

    // Values-free fields DO render: status enum, counts, internal run handle, recorded indicator.
    const text = root.textContent || ''
    expect(text).toContain('active')
    expect(text).toContain('superseded')
    expect(text).toContain('sync-run-alpha')
    expect(root.querySelector('[data-testid="stock-prep-snapshot-summary"]')?.textContent).toContain('2')
    expect(root.querySelector('[data-testid="stock-prep-snapshot-recorded"]')?.textContent).toContain('已记录')

    // Default: no batch selected → neutral hint, no diff panel yet, diff GET not issued.
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-hint"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff"]')).toBeNull()
    expect(h.getDiff).not.toHaveBeenCalled()

    // The list GET was issued exactly once, scoped to the project handle (readonly, no write retry).
    expect(h.listBatches).toHaveBeenCalledTimes(1)
    expect(h.listBatches).toHaveBeenCalledWith(expect.objectContaining({ projectId: 'proj-alpha' }), { cache: 'no-store' })

    // Values-free guard: no planted business value ever reaches the DOM.
    for (const forbidden of FORBIDDEN) {
      expect(text).not.toContain(forbidden)
    }
  })

  it.each([
    ['zh-CN', '无法据此判断是否已拉取'],
    ['en', 'cannot tell you whether a pull took place'],
  ])('does not infer a missing pull from an empty archive in %s', async (locale, caveat) => {
    h.locale = locale
    h.listBatches.mockResolvedValue({ projectId: 'proj-alpha', batchCount: 0, batches: [] })
    const root = mountView()
    await flushUi()

    expect(root.querySelector('[data-testid="stock-prep-snapshot-empty"]')?.textContent).toContain(caveat)
    expect(root.querySelector('[data-testid="stock-prep-snapshot-overview"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-error"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-loading"]')).toBeNull()
  })

  it('renders a neutral error state when the list GET rejects (404-soft), never the raw error body', async () => {
    const rawBody = 'connectionString=host=erp;pwd=secret-42007;'
    h.listBatches.mockRejectedValue(new Error(`404 Not Found ${rawBody}`))
    const root = mountView()
    await flushUi()

    expect(root.querySelector('[data-testid="stock-prep-snapshot-error"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-overview"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-loading"]')).toBeNull()

    // The raw error body (status text, connection string, secret) must NOT be surfaced.
    const text = root.textContent || ''
    expect(text).not.toContain(rawBody)
    expect(text).not.toContain('secret')
    expect(text).not.toContain('404')
    expect(text).not.toMatch(/\d{5,}/)
  })

  it('renders the English neutral error copy when locale is not zh-CN', async () => {
    h.locale = 'en'
    h.listBatches.mockRejectedValue(new Error('boom'))
    const root = mountView()
    await flushUi()
    const errorEl = root.querySelector('[data-testid="stock-prep-snapshot-error"]') as HTMLElement
    expect(errorEl).not.toBeNull()
    expect(errorEl.textContent).toContain('Snapshots are unavailable')
  })

  it('shows the select-a-project state and issues NO GET when no projectId is provided', async () => {
    const root = mountView({})
    await flushUi()

    expect(root.querySelector('[data-testid="stock-prep-snapshot-no-project"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-overview"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-loading"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-error"]')).toBeNull()
    // No project handle → no readonly GET at all.
    expect(h.listBatches).not.toHaveBeenCalled()
  })

  it('loads and renders the values-free diff summary when a batch is selected', async () => {
    h.listBatches.mockResolvedValue(batchListWithPlantedExtras())
    h.getDiff.mockResolvedValue(diffSummary())
    const root = mountView()
    await flushUi()

    const selectButtons = root.querySelectorAll('[data-testid="stock-prep-snapshot-batch-select"]')
    expect(selectButtons.length).toBe(2)
    ;(selectButtons[0] as HTMLButtonElement).click()
    await flushUi()

    // Diff GET issued once for the clicked batch id (readonly).
    expect(h.getDiff).toHaveBeenCalledTimes(1)
    expect(h.getDiff).toHaveBeenCalledWith('batch-alpha', { projectId: 'proj-alpha' })

    const diffPanel = root.querySelector('[data-testid="stock-prep-snapshot-diff"]') as HTMLElement
    expect(diffPanel).not.toBeNull()
    // Hint gone once a diff is shown.
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-hint"]')).toBeNull()

    // All ten change-count kinds render (Q3c: componentCodeChanged/materialChanged joined the eight).
    const counts = root.querySelectorAll('[data-testid="stock-prep-snapshot-diff-count"]')
    expect(counts.length).toBe(10)
    const kinds = Array.from(counts).map((el) => el.getAttribute('data-kind'))
    expect(kinds).toEqual([
      'added',
      'removed',
      'quantityChanged',
      'unitChanged',
      'versionChanged',
      'pathChanged',
      'missingChildBom',
      'fingerprintChanged',
      'componentCodeChanged',
      'materialChanged',
    ])

    // Blocking-exception count + base-batch handle render (base = predecessor).
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-blocking"]')?.textContent).toMatch(/阻断级异常（含已解决）.*1/)
    const baseEl = root.querySelector('[data-testid="stock-prep-snapshot-diff-base"]') as HTMLElement
    expect(baseEl.textContent).toContain('batch-beta')
  })

  it.each([
    ['zh-CN', '快照版本', '不能只凭号码配对', /快照第 12 版\s*对照\s*快照第 4 版/],
    ['en', 'Snapshot version', 'Matching numbers alone cannot link', /Snapshot version 12\s*compared to\s*snapshot version 4/],
  ] as const)('shows archive versions without inferring pull numbers or sync counts in %s', async (locale, heading, note, comparison) => {
    h.locale = locale
    const list = batchListTwoComplete()
    list.batches[0].snapshotVersion = 12
    h.listBatches.mockResolvedValue(list)
    h.getDiff.mockResolvedValue(diffSummary('batch-gamma'))
    const root = mountView()
    await flushUi()
    expect(root.querySelector('thead th')?.textContent).toBe(heading)
    expect(root.querySelector('[data-testid="stock-prep-snapshot-summary"]')?.textContent).toContain(note)
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-snapshot-batch-select"]')!.click()
    await flushUi()
    const base = root.querySelector('[data-testid="stock-prep-snapshot-diff-base"]')?.textContent
    expect(base).toMatch(comparison)
    expect(base).not.toMatch(/次同步|sync \d+/i)
  })

  it('shows "no predecessor" when the selected batch has no base batch', async () => {
    h.listBatches.mockResolvedValue(batchListWithPlantedExtras())
    h.getDiff.mockResolvedValue({ ...diffSummary(), baseSnapshotBatchId: null })
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="stock-prep-snapshot-batch-select"]') as HTMLButtonElement).click()
    await flushUi()

    const baseEl = root.querySelector('[data-testid="stock-prep-snapshot-diff-base"]') as HTMLElement
    expect(baseEl).not.toBeNull()
    expect(baseEl.textContent).toContain('无前序快照，按空清单对照')
    expect(baseEl.textContent).not.toContain('第一次同步')
    h.listRows.mockResolvedValue({ rowCount: 0, heldRowCount: 0, rows: [] })
    await openRowDetail(root)
    expect(h.listRows).toHaveBeenCalledWith('batch-alpha', { projectId: 'proj-alpha' }, { baseSnapshotBatchId: null })
  })

  it('renders a neutral diff-error state when the diff GET rejects (404-soft)', async () => {
    h.listBatches.mockResolvedValue(batchListWithPlantedExtras())
    h.getDiff.mockRejectedValue(new Error('404 Not Found pwd=secret-99'))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="stock-prep-snapshot-batch-select"]') as HTMLButtonElement).click()
    await flushUi()

    expect(root.querySelector('[data-testid="stock-prep-diff-error"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff"]')).toBeNull()
    const text = root.textContent || ''
    expect(text).not.toContain('secret')
    expect(text).not.toContain('404')
  })

  it('marks an incomplete batch with a values-free badge and disables its diff entry', async () => {
    h.listBatches.mockResolvedValue(batchListWithPlantedExtras())
    h.getDiff.mockResolvedValue(diffSummary())
    const root = mountView()
    await flushUi()

    // Exactly ONE incomplete badge (only batch-beta is incomplete), boolean-derived copy only.
    const badges = root.querySelectorAll('[data-testid="stock-prep-snapshot-incomplete-badge"]')
    expect(badges.length).toBe(1)
    expect(badges[0].textContent).toContain('不完整')
    // The badge sits in the incomplete row, not the complete one.
    const rows = root.querySelectorAll('[data-testid="stock-prep-snapshot-batch-row"]')
    expect(rows[0].querySelector('[data-testid="stock-prep-snapshot-incomplete-badge"]')).toBeNull()
    expect(rows[1].querySelector('[data-testid="stock-prep-snapshot-incomplete-badge"]')).not.toBeNull()

    // Complete batch keeps a live diff entry; the incomplete batch's entry is disabled.
    const selectButtons = root.querySelectorAll('[data-testid="stock-prep-snapshot-batch-select"]')
    expect((selectButtons[0] as HTMLButtonElement).disabled).toBe(false)
    expect((selectButtons[1] as HTMLButtonElement).disabled).toBe(true)

    // Activating the incomplete batch's entry never issues the diff GET (disabled + guard).
    ;(selectButtons[1] as HTMLButtonElement).click()
    await flushUi()
    expect(h.getDiff).not.toHaveBeenCalled()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-hint"]')).not.toBeNull()
  })

  it('renders the English incomplete badge copy when locale is not zh-CN', async () => {
    h.locale = 'en'
    h.listBatches.mockResolvedValue(batchListWithPlantedExtras())
    const root = mountView()
    await flushUi()
    const badge = root.querySelector('[data-testid="stock-prep-snapshot-incomplete-badge"]') as HTMLElement
    expect(badge).not.toBeNull()
    expect(badge.textContent).toMatch(/incomplete/i)
  })

  it('never renders a planted business value even after a batch is selected (values-free)', async () => {
    h.listBatches.mockResolvedValue(batchListWithPlantedExtras())
    h.getDiff.mockResolvedValue(diffSummary())
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="stock-prep-snapshot-batch-select"]') as HTMLButtonElement).click()
    await flushUi()

    const text = root.textContent || ''
    for (const forbidden of FORBIDDEN) {
      expect(text).not.toContain(forbidden)
    }
  })

  // ── view-2 per-row drill-down (/diff/rows) ─────────────────────────────────────────────────────
  async function mountWithDiffShown(summary = diffSummary()): Promise<HTMLDivElement> {
    h.listBatches.mockResolvedValue(batchListWithPlantedExtras())
    h.getDiff.mockResolvedValue(summary)
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="stock-prep-snapshot-batch-select"]') as HTMLButtonElement).click()
    await flushUi()
    return root
  }

  it('opens received lines only on request, keeps dispatch and exports separate, and replaces pages instead of accumulating them', async () => {
    const batches = batchListTwoComplete()
    batches.batches[0].lineCount = 101
    const row = { snapshotLineId: 'line-private', componentCode: 'SYN-A', componentName: '合成零件', specification: 'M2',
      receivedQuantity: 1.25, designUnit: '米', privateField: 'private-value' }
    const first = { snapshotBatchId: 'batch-alpha', snapshotVersion: 3, receivedCount: 101, page: { index: 0, count: 2, next: 1 },
      rows: Array.from({ length: 100 }, (_, index) => ({ ...row, snapshotLineId: 'line-private-' + index })) }
    const last = { ...first, page: { index: 1, count: 2, next: null },
      rows: [{ ...row, componentCode: 'SYN-B', componentName: null, specification: null, receivedQuantity: 0, designUnit: null }] }
    h.listBatches.mockResolvedValue(batches)
    h.getDiff.mockResolvedValue(diffSummary())
    h.getReceivedLines.mockResolvedValueOnce(first).mockResolvedValueOnce(last).mockResolvedValueOnce(first)
    const root = mountView()
    await flushUi()
    const button = (name: string) => root.querySelector<HTMLButtonElement>(`[data-testid="stock-prep-received-lines-${name}"]`)!
    const cells = () => [...root.querySelectorAll('[data-testid="stock-prep-received-lines"] tbody tr:first-child td')].map(cell => cell.textContent)
    ;(root.querySelector('[data-testid="stock-prep-snapshot-batch-select"]') as HTMLButtonElement).click()
    await flushUi()
    expect(h.getReceivedLines).not.toHaveBeenCalled()
    expect(root.textContent).not.toContain('SYN-A')
    button('load').click()
    await flushUi()
    expect(h.getReceivedLines).toHaveBeenCalledWith(batches.batches[0], 0, { projectId: 'proj-alpha' })
    expect(cells()).toEqual(['SYN-A', '合成零件', 'M2', '1.25', '米'])
    expect(root.textContent).not.toMatch(/line-private|private-value/)
    ;(root.querySelector('[data-testid="stock-prep-snapshot-diff-export"]') as HTMLButtonElement).click()
    expect(h.downloadCsvFile).toHaveBeenCalledTimes(1)
    const exported = JSON.stringify(h.downloadCsvFile.mock.calls[0])
    expect(exported).toContain('currentSnapshotBatchId')
    expect(exported).not.toMatch(/SYN-A|合成零件|line-private|private-value|1\.25|M2/)
    expect(button('prev').disabled).toBe(true)
    button('next').click()
    await flushUi()
    expect(h.getReceivedLines).toHaveBeenLastCalledWith(batches.batches[0], 1, { projectId: 'proj-alpha' })
    expect(cells()).toEqual(['SYN-B', '—', '—', '0', '—'])
    expect(root.textContent).not.toContain('SYN-A')
    expect(button('next').disabled).toBe(true)
    button('prev').click()
    await flushUi()
    expect(cells()[0]).toBe('SYN-A')
    button('close').click()
    await flushUi()
    expect(cells()).toEqual([])
    expect(h.getDispatchHistory).not.toHaveBeenCalled()
    expect(h.listRows).not.toHaveBeenCalled()
  })

  it('withdraws received cells on a subsequent PULL denial, without mixing them into the comparison', async () => {
    h.getReceivedLines.mockResolvedValueOnce({ snapshotBatchId: 'batch-alpha', snapshotVersion: 3, receivedCount: 7,
      page: { index: 0, count: 1, next: null }, rows: [{ snapshotLineId: 'line-a', componentCode: 'SYN-RECEIVED' }] })
    h.getDispatchHistory.mockRejectedValueOnce({ status: 403 })
    const root = await mountWithDiffShown()
    ;(root.querySelector('[data-testid="stock-prep-received-lines-load"]') as HTMLButtonElement).click()
    await flushUi()
    expect(root.textContent).toContain('SYN-RECEIVED')
    ;(root.querySelector('[data-testid="stock-prep-dispatch-history-load"]') as HTMLButtonElement).click()
    await flushUi()
    expect(root.textContent).not.toContain('SYN-RECEIVED')
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-export"]')).not.toBeNull()
  })

  it('keeps a 404 for an unbound archive neutral and never presents an empty receipt as zero lines', async () => {
    h.getReceivedLines.mockRejectedValueOnce({ status: 404, message: 'SYNTHETIC-UNBOUND' })
    const root = await mountWithDiffShown()
    ;(root.querySelector('[data-testid="stock-prep-received-lines-load"]') as HTMLButtonElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="stock-prep-received-lines-error"]')?.textContent).toContain('暂时无法读取本批次原始接收明细')
    expect(root.textContent).not.toMatch(/SYNTHETIC-UNBOUND|共接收 0 行/)
    expect(root.querySelector('[data-testid="stock-prep-received-lines"]')).toBeNull()
    expect(h.getDispatchHistory).not.toHaveBeenCalled()
  })

  it('does not expose a rejected response or an earlier batch’s late received lines', async () => {
    let finish!: (value: unknown) => void
    h.getReceivedLines.mockRejectedValueOnce({ status: 403, message: 'SYNTHETIC-DENIED' })
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    const root = await mountWithTwoBatches()
    const load = () => root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-received-lines-load"]')!.click()
    load()
    await flushUi()
    expect(root.textContent).toContain('暂时无法读取本批次原始接收明细')
    expect(root.textContent).not.toContain('SYNTHETIC-DENIED')
    load()
    await flushUi()
    ;(root.querySelectorAll('[data-testid="stock-prep-snapshot-batch-select"]')[1] as HTMLButtonElement).click()
    await flushUi()
    finish({ snapshotBatchId: 'batch-alpha', snapshotVersion: 3, receivedCount: 1, page: { index: 0, count: 1, next: null },
      rows: [{ snapshotLineId: 'line-alpha', componentCode: 'SYNTHETIC-LATE' }] })
    await flushUi()
    expect(root.textContent).not.toContain('SYNTHETIC-LATE')
    expect(root.querySelector('[data-testid="stock-prep-received-lines"]')).toBeNull()
  })

  it('loads the selected batch receipt on demand and shows the received, comparison and dispatched quantities', async () => {
    h.getDispatchHistory.mockResolvedValue({
      snapshotBatchId: 'batch-alpha', snapshotVersion: 3, dispatchedCount: 1,
      rows: [{ snapshotLineId: 'line-alpha', componentCode: 'SYNTHETIC-PART', mode: 'supplement', designUnit: '件',
        receivedQuantity: 6, comparisonQuantity: 5, comparisonBasisBatchVersion: 2, dispatchedQuantity: 1, recordId: 'rec-alpha' }],
    })
    const root = await mountWithDiffShown()
    expect(h.getDispatchHistory).not.toHaveBeenCalled()
    ;(root.querySelector('[data-testid="stock-prep-dispatch-history-load"]') as HTMLButtonElement).click()
    await flushUi()
    expect(h.getDispatchHistory).toHaveBeenCalledWith('batch-alpha', 3, { projectId: 'proj-alpha' })
    const cells = [...root.querySelectorAll('[data-testid="stock-prep-dispatch-history"] tbody td')].map(cell => cell.textContent?.trim())
    expect(cells).toEqual(['SYNTHETIC-PART', '6 件', expect.stringContaining('5 件'), '补差', '1 件'])
    expect(root.querySelector('.sp-snap__basis-origin')?.textContent).toBe('第 2 批独立需求')
  })

  it('shows the earlier model on the original row and the incoming model on the dispatched increment', async () => {
    h.getDispatchHistory.mockResolvedValueOnce({
      snapshotBatchId: 'batch-alpha', snapshotVersion: 3, dispatchedCount: 1,
      rows: [{ snapshotLineId: 'line-alpha', componentCode: 'SYNTHETIC-PART', mode: 'supplement', designUnit: '件',
        receivedQuantity: 6, comparisonQuantity: 4, dispatchedQuantity: 2, recordId: 'rec-alpha',
        modelChange: { priorModel: 'M1', receivedModel: 'M2' } }],
    })
    const root = await mountWithDiffShown()
    ;(root.querySelector('[data-testid="stock-prep-dispatch-history-load"]') as HTMLButtonElement).click()
    await flushUi()
    const earlier = root.querySelector('[data-testid="stock-prep-dispatch-prior-model"]')
    const added = root.querySelector('[data-testid="stock-prep-dispatch-added-model"]')
    expect(earlier?.textContent).toBe('原行型号 M1')
    expect(added?.textContent).toBe('新增行型号 M2')
    expect(earlier?.parentElement?.textContent).toContain('4 件')
    expect(added?.parentElement?.textContent).toContain('2 件')
  })

  it('does NOT fetch the row detail until the operator opens it (lazy)', async () => {
    h.listRows.mockResolvedValue(diffRowsResult())
    const root = await mountWithDiffShown()
    // Summary is shown; the rows GET has not been issued, and the table is absent.
    expect(h.listRows).not.toHaveBeenCalled()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows"]')).toBeNull()
    const toggle = root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-toggle"]')
    expect(toggle).not.toBeNull()
  })

  it('keeps the preview local across batches and drops it when only the tenant changes', async () => {
    const tenant = ref('tenant-A')
    h.listBatches.mockResolvedValue(batchListTwoComplete())
    h.getDiff.mockImplementation(async (id: string) => diffSummary('batch-beta', id))
    h.listRows.mockImplementation(async (id: string) => diffRowsResult('diff', id))
    const root = mountReactiveProject(ref('proj-alpha'), tenant)
    await flushUi()
    async function show(index: number) {
      root.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-snapshot-batch-select"]')[index].click()
      await flushUi()
      await openRowDetail(root)
    }
    const press = async (text: string) => {
      const item = [...root.querySelectorAll('button')].find(button => button.textContent?.trim() === text)
      expect(item).toBeTruthy()
      item!.click()
      await flushUi()
    }
    await show(0)
    expect(root.textContent).not.toContain('非标设备')
    await press('更多')
    await press('非标设备')
    await press('应用到本项目预览')
    const filters = filterControls(root)
    await filters.choose('quantity')
    filters.held.click()
    filters.technical.click()
    await flushUi()
    await show(1)
    expect(filterControls(root).group.value).toBe('all')
    expect(filterControls(root).held.checked).toBe(false)
    expect(filterControls(root).technical.checked).toBe(false)
    expect(root.textContent).toContain('非标设备')
    expect(root.textContent).not.toContain(PLANTED_DRAWING_NO)
    expect(root.textContent).not.toContain('保存到本订单')
    expect(h.listRows).toHaveBeenCalledTimes(2)
    tenant.value = 'tenant-B'
    await flushUi()
    expect(h.listBatches).toHaveBeenLastCalledWith({ tenantId: 'tenant-B', projectId: 'proj-alpha' }, { cache: 'no-store' })
    expect(root.textContent).not.toContain('diff-one')
    await show(0)
    expect(root.textContent).toContain('标准设备')
    expect(root.textContent).not.toContain('非标设备')
  })

  it('filters whole mixed records locally, preserves ordinals and separates empty matches from an empty batch', async () => {
    h.listRows.mockResolvedValue(diffRowsResult())
    const root = await mountWithDiffShown()
    await openRowDetail(root)
    expect(h.listRows).toHaveBeenCalledWith('batch-alpha', { projectId: 'proj-alpha' }, { baseSnapshotBatchId: 'batch-beta' })
    const filters = filterControls(root)
    const totals = () => [...root.querySelectorAll('[data-level] b')].map(el => el.textContent)
    const allTotals = totals()
    expect(filters.group.value).toBe('all')
    expect(filters.group.querySelector('option[value="spec"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-spec-unavailable"]')?.textContent).toContain('无法判断规格是否变化')
    expect(filters.clear.disabled).toBe(true)
    expect(filters.summary.textContent).toContain('显示 2 / 已加载 2 条记录')
    expect(filters.rows()[0].cells[5].style.display).toBe('none')
    expect(filters.rows()[0].cells[2].textContent).toContain('挂起')
    const scroll = root.querySelector<HTMLElement>('.sp-snap__rows-scroll')!
    scroll.scrollTop = 250
    await filters.choose('quantity')
    expect(scroll.scrollTop).toBe(0)
    expect(filters.rows()).toHaveLength(1)
    expect(filters.rows()[0].textContent).toContain('数量变更、单位变更')
    expect(root.textContent).toContain('增减方向、件数和实际下发量需另行核对')
    expect(filters.rows()[0].querySelector('[data-preview-level="must"]')).not.toBeNull()
    await filters.choose('parameters')
    expect(filters.rows()).toHaveLength(1)
    expect(filters.rows()[0].textContent).toContain('数量变更、单位变更')
    expect(root.textContent).not.toContain('增减方向、件数和实际下发量需另行核对')
    await filters.choose('added')
    expect(filters.rows().map(row => row.cells[0].textContent)).toEqual(['2'])
    expect(filters.rows()[0].cells[4].textContent).toBe('4')
    filters.technical.click()
    await flushUi()
    expect(filters.rows()[0].cells[5].style.display).toBe('')
    expect(filters.rows()[0].cells[5].textContent).toBe('diff-two')
    filters.held.click()
    await flushUi()
    expect(filters.rows()).toHaveLength(0)
    expect(filters.summary.textContent).toContain('显示 0 / 已加载 2 条记录')
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-no-matches"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-empty"]')).toBeNull()
    expect(totals()).toEqual(allTotals)
    expect(root.querySelector('[data-kind="quantityChanged"] dd')?.textContent).toBe('3')
    filters.clear.focus()
    filters.clear.click()
    await flushUi()
    expect(document.activeElement).toBe(filters.group)
    expect(filters.rows()).toHaveLength(2)
    expect(filters.held.checked).toBe(false)
    await filters.choose('quantity')
    await openRowDetail(root) // collapse
    await openRowDetail(root) // reuse cached rows, reset local controls
    expect(filterControls(root).group.value).toBe('all')
    expect(filterControls(root).technical.checked).toBe(false)
    expect(h.listRows).toHaveBeenCalledTimes(1)
    expect(h.getDiff).toHaveBeenCalledTimes(1)
    for (const token of FORBIDDEN) expect(root.textContent).not.toContain(token)
  })

  it('shows an explicit zero from a spec-aware summary and describes which rows were compared', async () => {
    const summary = diffSummary()
    summary.changeCounts.specChanged = 0
    const root = await mountWithDiffShown(summary)
    expect(root.querySelector('[data-kind="specChanged"] dd')?.textContent).toBe('0')
    expect(root.querySelector('[data-kind="specChanged"] dt')?.textContent).toBe('规格变化')
    expect(root.querySelector('[data-testid="stock-prep-snapshot-spec-coverage"]')?.textContent).toContain('两侧都有规格')
    expect(root.querySelector('[data-testid="stock-prep-snapshot-spec-unavailable"]')).toBeNull()
  })

  it.each([
    { reported: undefined, tagged: true }, { reported: 0, tagged: true },
    { reported: 1, tagged: false }, { reported: 2, tagged: true },
  ])('refuses inconsistent specification counts before preview or export ($reported, $tagged)', async ({ reported, tagged }) => {
    const summary = diffSummary()
    if (reported !== undefined) summary.changeCounts.specChanged = reported
    h.listRows.mockResolvedValue({ rowCount: 1, heldRowCount: 0, rows: [{
      diffId: 'mismatch', diffType: tagged ? 'changed' : 'unchanged', reviewStatus: 'ready',
      changeTypes: tagged ? ['spec_changed'] : [], rowCount: 1, keyFingerprint: null,
    }] })
    const root = await mountWithDiffShown(summary)
    await openRowDetail(root)
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-error"]')?.textContent).toContain('重新选择该快照')
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-row"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-group"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-retry"]')).toBeNull()
  })

  it('shows spec-only and compound rows in all matching groups and preserves the source hold flags', async () => {
    const summary = diffSummary()
    summary.changeCounts.specChanged = 2
    const base = { diffType: 'changed', keyFingerprint: null, rowCount: 1, componentSpec: 'SYNTHETIC-SPEC-VALUE' }
    h.listRows.mockResolvedValue({ rowCount: 2, heldRowCount: 1, rows: [
      { ...base, diffId: 'single', reviewStatus: 'ready', changeTypes: ['spec_changed'] },
      { ...base, diffId: 'compound', reviewStatus: 'held', changeTypes: ['quantity_changed', 'spec_changed'] },
    ] })
    const root = await mountWithDiffShown(summary)
    await openRowDetail(root)
    const filters = filterControls(root)
    for (const id of ['spec', 'parameters']) {
      await filters.choose(id)
      expect(filters.rows().map(row => row.dataset.reviewStatus)).toEqual(['ready', 'held'])
    }
    expect(filters.group.querySelector('option[value="spec"]')?.textContent).toContain('规格变化 (2)')
    expect(filters.rows()[0].cells[2].textContent).toContain('未挂起')
    expect(filters.rows()[0].cells[3].textContent).toContain('规格变更')
    expect(filters.rows()[0].querySelector('[data-preview-level="must"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-spec-note"]')?.textContent).toContain('实际下发情况请核对业务记录')
    await filters.choose('quantity')
    expect(filters.rows().map(row => row.cells[0].textContent)).toEqual(['2'])
    await filters.choose('spec')
    filters.held.click()
    await flushUi()
    expect(filters.rows().map(row => row.cells[0].textContent)).toEqual(['2'])
    expect(filters.group.querySelector('option[value="spec"]')?.textContent).toContain('规格变化 (2)')
    expect(root.querySelector('[data-kind="specChanged"] dd')?.textContent).toBe('2')
    expect(root.textContent).not.toContain('SYNTHETIC-SPEC-VALUE')
    expect(h.listRows).toHaveBeenCalledTimes(1)
  })

  it('changes only the preview on apply, keeps server holds and omits clean unchanged records from suggestions', async () => {
    const tenant = ref('tenant-A')
    h.listBatches.mockResolvedValue(batchListTwoComplete())
    h.getDiff.mockImplementation(async (id: string) => diffSummary('batch-beta', id))
    h.listRows.mockResolvedValue({ rowCount: 2, heldRowCount: 1, rows: [
      { diffId: 'one', diffType: 'unchanged', reviewStatus: 'ready', changeTypes: [], keyFingerprint: null, rowCount: 1 },
      { diffId: 'two', diffType: 'changed', reviewStatus: 'held', changeTypes: ['version_changed'], keyFingerprint: null, rowCount: 1 },
    ] })
    const root = mountReactiveProject(ref('proj-alpha'), tenant)
    await flushUi()
    const show = async (index: number) => {
      root.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-snapshot-batch-select"]')[index].click()
      await flushUi()
      await openRowDetail(root)
    }
    const press = async (name: string) => {
      const button = [...root.querySelectorAll('button')].find(item => item.textContent?.trim() === name)!
      button.click()
      await flushUi()
    }
    await show(0)
    const suggestions = () => [...root.querySelectorAll<HTMLElement>('[data-preview-level]')].map(el => el.dataset.previewLevel)
    expect(suggestions()).toEqual(['warn'])
    const filters = filterControls(root)
    filters.held.click()
    await flushUi()
    await press('更多')
    await press('售后备件')
    expect(suggestions()).toEqual(['warn'])
    await press('应用到本项目预览')
    expect(suggestions()).toEqual(['log'])
    expect(filters.rows()).toHaveLength(1)
    expect(filters.rows()[0].dataset.reviewStatus).toBe('held')
    expect(filters.rows()[0].textContent).toContain('挂起')
    expect(root.textContent).not.toContain('待处理')
    expect(filters.rows()[0].textContent).toContain('试算 · 仅记录')
    expect(h.listRows).toHaveBeenCalledTimes(1)
    await show(1)
    expect(suggestions()).toEqual(['log'])
    tenant.value = 'tenant-B'
    await flushUi()
    await show(0)
    expect(suggestions()).toEqual(['warn'])
  })

  it.each(['duplicate', 'missing'] as const)('protects unmatched additions after a %s path even when the operator filters out the issue', async problem => {
    const { planBomSnapshotDiffForReview } = createRequire(import.meta.url)(
      '../../../plugins/plugin-integration-core/lib/stock-preparation-snapshot-diff.cjs',
    ) as { planBomSnapshotDiffForReview(input: object): { diffs: unknown[] } }
    const { parseStockPreparationSnapshotDiffRowsResult } = await vi.importActual<
      typeof import('../src/services/integration/stockPreparation/bomSnapshotDiff')
    >('../src/services/integration/stockPreparation/bomSnapshotDiff')
    const part = { childDrawingNo: PLANTED_DRAWING_NO, pathKey: 'synthetic-path', designQty: 1 }
    const previousLines = problem === 'duplicate' ? [part, { ...part }] : [{ ...part, pathKey: null }]
    const { diffs } = planBomSnapshotDiffForReview({
      previousSnapshotBatchId: 'prev', currentSnapshotBatchId: 'current', previousLines, currentLines: [part],
    })
    const detail = parseStockPreparationSnapshotDiffRowsResult({ rows: diffs })
    expect(detail.rows.map(row => row.diffType).sort()).toEqual(['added', 'held'])
    expect(detail.heldRowCount).toBe(2)
    const original = JSON.stringify(detail)
    h.listRows.mockResolvedValue(detail)
    const root = await mountWithDiffShown()
    await openRowDetail(root)
    const filters = filterControls(root)
    const counts = (level: string) => root.querySelector(`.disposition [data-level="${level}"] b`)?.textContent
    expect(counts('must')).toBe('2')
    expect(counts('auto')).toBe('0')
    await filters.choose('added')
    for (const label of ['更多', '售后备件', '应用到本项目预览']) {
      const button = [...root.querySelectorAll('button')].find(item => item.textContent?.trim() === label)!
      button.click()
      await flushUi()
    }
    expect(filters.rows()).toHaveLength(1)
    expect(filters.rows()[0].dataset.diffType).toBe('added')
    expect(filters.rows()[0].dataset.reviewStatus).toBe('held')
    expect(filters.rows()[0].querySelector('[data-preview-level="must"]')).not.toBeNull()
    expect(counts('must')).toBe('2')
    expect(root.textContent).toContain('路径重复或缺失')
    expect(root.textContent).not.toContain(PLANTED_DRAWING_NO)
    expect(h.listRows).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(detail)).toBe(original)
  })

  it('requires review of case-only unit changes without promoting a ready row to a backend hold', async () => {
    const { planBomSnapshotDiffForReview } = createRequire(import.meta.url)(
      '../../../plugins/plugin-integration-core/lib/stock-preparation-snapshot-diff.cjs',
    ) as { planBomSnapshotDiffForReview(input: object): { diffs: unknown[] } }
    const { parseStockPreparationSnapshotDiffRowsResult } = await vi.importActual<
      typeof import('../src/services/integration/stockPreparation/bomSnapshotDiff')
    >('../src/services/integration/stockPreparation/bomSnapshotDiff')
    const original = { pathKey: 'unit-only', childDrawingNo: PLANTED_DRAWING_NO, designQty: 1, designUnit: 'mg' }
    const another = { ...original, pathKey: 'unit-and-quantity' }
    const { diffs } = planBomSnapshotDiffForReview({
      previousSnapshotBatchId: 'prev', currentSnapshotBatchId: 'current',
      previousLines: [original, another],
      currentLines: [{ ...original, designUnit: 'Mg' }, { ...another, designUnit: 'Mg', designQty: 3 }],
    })
    const detail = parseStockPreparationSnapshotDiffRowsResult({ rows: diffs })
    expect(detail.heldRowCount).toBe(1)
    expect(detail.rows.every(row => row.changeTypes.includes('unit_changed'))).toBe(true)
    h.listRows.mockResolvedValue(detail)
    const root = await mountWithDiffShown()
    await openRowDetail(root)
    for (const label of ['更多', '售后备件', '应用到本项目预览']) {
      const button = [...root.querySelectorAll('button')].find(item => item.textContent?.trim() === label)!
      button.click()
      await flushUi()
    }
    const filters = filterControls(root)
    expect(filters.rows().map(row => row.dataset.reviewStatus).sort()).toEqual(['held', 'ready'])
    expect(filters.rows().every(row => row.textContent?.includes('单位变更') && row.querySelector('[data-preview-level="must"]'))).toBe(true)
    expect(root.textContent).not.toContain(PLANTED_DRAWING_NO)
    filters.held.click()
    await flushUi()
    expect(filters.rows()).toHaveLength(1)
    expect(filters.rows()[0].textContent).toContain('数量变更')
  })

  it('keeps historical preview guidance visible even when no records are held', async () => {
    h.listRows.mockResolvedValue({ rowCount: 1, heldRowCount: 0, rows: [
      { diffId: 'one', diffType: 'added', reviewStatus: 'ready', changeTypes: ['added'], keyFingerprint: null, rowCount: 1 },
    ] })
    const root = await mountWithDiffShown()
    await openRowDetail(root)
    const note = root.querySelector('[data-testid="stock-prep-snapshot-preview-note"]')
    expect(note?.textContent).toContain('不读取订单方案')
    expect(note?.textContent).toContain('当时的确认结果')
    expect(note?.textContent).toContain('当前待办')
    expect(root.querySelector('[data-preview-level="auto"]')).not.toBeNull()
    expect(root.textContent).not.toContain('路径重复或缺失')
    expect(root.textContent).not.toContain('保存到本订单')
    await openRowDetail(root)
    expect(root.querySelector('[data-testid="stock-prep-snapshot-preview-note"]')).toBeNull()
  })

  it('keeps compound rollup and unexplained source changes visible for review under a lighter plan', async () => {
    const rows = [
      { diffId: 'a', diffType: 'changed', reviewStatus: 'held', changeTypes: ['version_changed'], keyFingerprint: null, rowCount: 1 },
      { diffId: 'b', diffType: 'changed', reviewStatus: 'held', changeTypes: ['version_changed', 'source_fingerprint_changed'], keyFingerprint: null, rowCount: 1 },
      { diffId: 'c', diffType: 'changed', reviewStatus: 'held', changeTypes: ['quantity_changed', 'version_changed', 'source_fingerprint_changed'], keyFingerprint: null, rowCount: 1 },
    ]
    const source = JSON.stringify(rows)
    h.listRows.mockResolvedValue({ rowCount: 3, heldRowCount: 3, rows })
    const root = await mountWithDiffShown()
    await openRowDetail(root)
    for (const name of ['更多', '售后备件', '应用到本项目预览']) {
      const button = [...root.querySelectorAll('button')].find(item => item.textContent?.trim() === name)!
      button.click()
      await flushUi()
    }
    const filters = filterControls(root)
    const levels = () => filters.rows().map(row => row.querySelector<HTMLElement>('[data-preview-level]')?.dataset.previewLevel)
    expect(levels()).toEqual(['log', 'must', 'must'])
    expect(filters.rows()[1].textContent).toContain('摘要无法列出所有变化')
    await filters.choose('quantity')
    expect(levels()).toEqual(['must'])
    expect(filters.rows()[0].dataset.reviewStatus).toBe('held')
    expect(filters.rows()[0].textContent).toContain('版本变更')
    expect(h.listRows).toHaveBeenCalledTimes(1)
    expect(JSON.stringify(rows)).toBe(source)
  })

  it('labels the real row vocabulary in English and retains the complete technical identifiers on demand', async () => {
    h.locale = 'en'
    h.listRows.mockResolvedValue(diffRowsResult())
    const summary = diffSummary()
    summary.changeCounts.specChanged = 0
    const root = await mountWithDiffShown(summary)
    await openRowDetail(root)
    const filters = filterControls(root)
    expect(root.querySelector('[data-kind="specChanged"] dt')?.textContent).toBe('Specification changed')
    expect(filters.group.querySelector('option[value="spec"]')?.textContent).toContain('Specification changes (0)')
    await filters.choose('parameters')
    expect(filters.rows()[0].textContent).toContain('Quantity changed, Unit changed')
    expect(filters.summary.textContent).toContain('Showing 1 of 2 loaded records')
    filters.technical.click()
    await flushUi()
    expect(filters.rows()[0].cells[6].textContent).toBe('sha16:0123456789abcdef')
    expect(filters.rows()[0].cells[3].textContent).toContain('quantity_changed, unit_changed')
  })

  it('opening the detail loads and renders the values-free diff rows on demand', async () => {
    h.listRows.mockResolvedValue(diffRowsResult())
    const root = await mountWithDiffShown()
    await openRowDetail(root)

    expect(h.listRows).toHaveBeenCalledTimes(1)
    // Scope carries the projectId; the batch id is the first arg.
    expect(h.listRows.mock.calls[0][0]).toBe('batch-alpha')
    const rows = root.querySelectorAll('[data-testid="stock-prep-snapshot-diff-row"]')
    expect(rows.length).toBe(2)

    const text = root.textContent || ''
    // Values-free fields DO render: handle, enums, counts, opaque fingerprint prefix.
    expect(text).toContain('diff-one')
    expect(text).toContain('held')
    expect(text).toContain('added')
    expect(text).toContain('sha16:0123456789abcdef') // the full opaque sha16 handle (22 chars) — was the misleading 4-hex slice
    // The meta line surfaces the counts.
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-meta"]')?.textContent).toContain('2')
  })

  it('never renders a planted business value in the row detail (values-free)', async () => {
    h.listRows.mockResolvedValue(diffRowsResult())
    const root = await mountWithDiffShown()
    await openRowDetail(root)

    const text = root.textContent || ''
    for (const forbidden of FORBIDDEN) {
      expect(text).not.toContain(forbidden)
    }
  })

  it('404-softs the row detail: neutral error state, never the raw body, table absent', async () => {
    h.listRows.mockRejectedValue(new Error('secret-backend-detail MAT-ZX9911'))
    const root = await mountWithDiffShown()
    await openRowDetail(root)

    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-error"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-table"]')).toBeNull()
    expect(root.textContent || '').not.toContain('secret-backend-detail')
  })

  it.each([
    [Object.assign(new Error(PLANTED_DRAWING_NO), { status: 422, code: 'SNAPSHOT_READS_ROWS_TOO_LARGE' }), '超过读取上限'],
    [Object.assign(new Error(PLANTED_DRAWING_NO), { status: 409, code: 'SNAPSHOT_DIFF_BATCH_INCOMPLETE' }), '没有保存完整'],
    [new Error('SNAPSHOT_DIFF_ROWS_MALFORMED'), '更新对照基准'],
  ])('does not present unavailable details as an empty batch or loop on a stale baseline for %#', async (error, message) => {
    h.listRows.mockRejectedValueOnce(error).mockResolvedValueOnce(diffRowsResult())
    const root = await mountWithDiffShown()
    await openRowDetail(root)
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-error"]')?.textContent).toContain(message)
    expect(root.textContent).not.toContain(PLANTED_DRAWING_NO)
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-empty"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-retry"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-group"]')).toBeNull()
    expect(root.querySelectorAll('[data-testid="stock-prep-snapshot-diff-count"]')).toHaveLength(10)
    await openRowDetail(root)
    await openRowDetail(root)
    expect(h.listRows).toHaveBeenCalledTimes(1)
    h.getDiff.mockResolvedValueOnce(diffSummary('new-base'))
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-snapshot-batch-select"]')!.click()
    await flushUi()
    await openRowDetail(root)
    expect(h.listRows).toHaveBeenLastCalledWith('batch-alpha', { projectId: 'proj-alpha' }, { baseSnapshotBatchId: 'new-base' })
    expect(filterControls(root).rows()).toHaveLength(2)
  })

  it('renders the empty state when the batch has zero diff rows', async () => {
    h.listRows.mockResolvedValue({ snapshotBatchId: 'batch-alpha', baseSnapshotBatchId: null, rowCount: 0, heldRowCount: 0, rows: [] })
    const root = await mountWithDiffShown()
    await openRowDetail(root)

    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-empty"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-table"]')).toBeNull()
  })

  // Mount with TWO complete batches; select the first (batch-alpha) and show its summary.
  async function mountWithTwoBatches(): Promise<HTMLDivElement> {
    h.listBatches.mockResolvedValue(batchListTwoComplete())
    h.getDiff.mockImplementation(async (id: string) => diffSummary('batch-beta', id))
    const root = mountView()
    await flushUi()
    ;(root.querySelectorAll('[data-testid="stock-prep-snapshot-batch-select"]')[0] as HTMLButtonElement).click()
    await flushUi()
    return root
  }

  it('drops a dispatch history response when the operator has moved to another batch', async () => {
    let finish!: (value: unknown) => void
    h.getDispatchHistory.mockImplementation(() => new Promise(resolve => { finish = resolve }))
    const root = await mountWithTwoBatches()
    ;(root.querySelector('[data-testid="stock-prep-dispatch-history-load"]') as HTMLButtonElement).click()
    await flushUi()
    ;(root.querySelectorAll('[data-testid="stock-prep-snapshot-batch-select"]')[1] as HTMLButtonElement).click()
    await flushUi()
    finish({ snapshotBatchId: 'batch-alpha', snapshotVersion: 3, dispatchedCount: 1,
      rows: [{ snapshotLineId: 'line-alpha', componentCode: 'SYNTHETIC-LATE', mode: 'independent', designUnit: '件',
        receivedQuantity: 5, comparisonQuantity: null, dispatchedQuantity: 5, recordId: 'rec-alpha' }] })
    await flushUi()
    expect(root.textContent).not.toContain('SYNTHETIC-LATE')
    expect(root.querySelector('[data-testid="stock-prep-dispatch-history"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-dispatch-history-load"]')).not.toBeNull()
  })

  it('a REAL batch switch (A→B) collapses the detail and re-fetches B fresh — B never shows A rows', async () => {
    h.listRows.mockImplementation((batchId: string) =>
      Promise.resolve(batchId === 'batch-gamma' ? diffRowsResult('diff-gamma', 'batch-gamma') : diffRowsResult('diff-alpha', 'batch-alpha')),
    )
    const root = await mountWithTwoBatches()
    await openRowDetail(root)
    expect(h.listRows).toHaveBeenCalledTimes(1)
    expect(root.textContent).toContain('diff-alpha-one')

    // Select the SECOND batch (batch-gamma) — a real switch. The detail collapses.
    ;(root.querySelectorAll('[data-testid="stock-prep-snapshot-batch-select"]')[1] as HTMLButtonElement).click()
    await flushUi()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows"]')).toBeNull()

    // Re-open → a FRESH fetch keyed on batch-gamma; it shows gamma rows, never alpha's.
    await openRowDetail(root)
    expect(h.listRows).toHaveBeenCalledTimes(2)
    expect(h.listRows.mock.calls[1][0]).toBe('batch-gamma')
    expect(root.textContent).toContain('diff-gamma-one')
    expect(root.textContent).not.toContain('diff-alpha-one')
  })

  it('a slow A response arriving AFTER switching to B is discarded (monotonic guard, not cached under B)', async () => {
    // Batch A's rows load is DEFERRED; B's resolves immediately.
    let releaseAlpha!: (v: unknown) => void
    h.listRows.mockImplementation((batchId: string) => {
      if (batchId === 'batch-alpha') return new Promise((resolve) => { releaseAlpha = resolve })
      return Promise.resolve(diffRowsResult('diff-gamma', 'batch-gamma'))
    })
    const root = await mountWithTwoBatches()
    await openRowDetail(root) // opens A → A's rows GET is in flight (deferred)
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-loading"]')).not.toBeNull()

    // Switch to B while A is still pending, and open + resolve B.
    ;(root.querySelectorAll('[data-testid="stock-prep-snapshot-batch-select"]')[1] as HTMLButtonElement).click()
    await flushUi()
    await openRowDetail(root)
    expect(root.textContent).toContain('diff-gamma-one')

    // NOW A's slow response finally arrives — it must be dropped, NOT cached under B.
    releaseAlpha(diffRowsResult('diff-alpha', 'batch-alpha'))
    await flushUi()
    expect(root.textContent).toContain('diff-gamma-one')
    expect(root.textContent).not.toContain('diff-alpha-one')
  })

  // ── sibling async loaders: batch-LIST and diff-SUMMARY must drop stale responses too ─────────────
  // Mount with a REACTIVE projectId so a project switch (the watch) can be driven within one instance.
  function mountReactiveProject(projectIdRef: { value: string }, tenant?: { value: string }): HTMLDivElement {
    app = createApp({ render: () => renderH(StockPreparationSnapshotDiffView as Component, {
      projectId: projectIdRef.value, scope: tenant ? { tenantId: tenant.value } : {},
    }) })
    app.mount(container!)
    return container!
  }

  it('binds all three reads to the same project and drops late rows even when a batch handle is reused', async () => {
    const project = ref('proj-A')
    const tenant = ref('tenant')
    let releaseA!: (result: unknown) => void
    h.listBatches.mockImplementation(async ({ projectId }: { projectId: string }) => ({ ...batchListTwoComplete(), projectId }))
    h.getDiff.mockResolvedValue(diffSummary())
    h.listRows.mockReturnValueOnce(new Promise(resolve => { releaseA = resolve })).mockResolvedValueOnce(diffRowsResult('fresh'))
    const root = mountReactiveProject(project, tenant)
    for (const projectId of ['proj-A', 'proj-B']) {
      project.value = projectId
      await flushUi()
      expect(root.querySelector('[data-testid="stock-prep-snapshot-diff"]')).toBeNull()
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-snapshot-batch-select"]')!.click()
      await flushUi()
      await openRowDetail(root)
      const expected = { projectId, tenantId: tenant.value }
      expect(h.listBatches).toHaveBeenLastCalledWith(expected, { cache: 'no-store' })
      expect(h.getDiff).toHaveBeenLastCalledWith('batch-alpha', expected)
      expect(h.listRows).toHaveBeenLastCalledWith('batch-alpha', expected, { baseSnapshotBatchId: 'batch-beta' })
    }
    expect(root.textContent).toContain('fresh-one')
    releaseA(diffRowsResult('stale'))
    await flushUi()
    expect(root.textContent).not.toContain('stale-one')
    expect(root.textContent).toContain('fresh-one')
  })

  it.each([401, 403] as const)('withdraws all snapshot evidence on HTTP %s and recovers only through the list', async status => {
    h.listRows.mockImplementationOnce(() => refusedRead(status)).mockResolvedValueOnce(diffRowsResult('fresh'))
    const root = await mountWithDiffShown()
    const select = () => root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-snapshot-batch-select"]')!
    const retry = () => root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-snapshot-retry"]')!
    const oldSelect = select()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-export"]')).not.toBeNull()
    await openRowDetail(root)
    await flushUi()
    function expectWithdrawn() {
      expect(root.textContent).toContain('登录状态和查看权限')
      expect(root.textContent).not.toContain(PLANTED_MATERIAL_CODE)
      expect(root.textContent).not.toContain('sync-run-alpha')
      for (const id of ['overview', 'batch-select', 'diff', 'diff-export', 'diff-rows-retry', 'preview-note']) {
        expect(root.querySelector(`[data-testid="stock-prep-snapshot-${id}"]`)).toBeNull()
      }
      expect(retry()).not.toBeNull()
    }
    expectWithdrawn()
    oldSelect.click()
    h.listBatches.mockImplementationOnce(() => refusedRead(status))
    retry().click()
    await flushUi(8)
    expectWithdrawn()
    expect(h.getDiff).toHaveBeenCalledTimes(1)
    expect(h.listRows).toHaveBeenCalledTimes(1)
    retry().click()
    await flushUi()
    expect(h.listBatches).toHaveBeenLastCalledWith({ projectId: 'proj-alpha' }, { cache: 'no-store' })
    expect(select().getAttribute('aria-pressed')).toBe('false')
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-export"]')).toBeNull()
    select().click()
    await flushUi()
    await openRowDetail(root)
    expect(root.textContent).toContain('fresh-one')
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-export"]')).not.toBeNull()
  })

  it('discards a previous batch’s pending rows when the next summary is forbidden', async () => {
    let release!: (rows: unknown) => void
    h.listRows.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
    const root = await mountWithTwoBatches()
    await openRowDetail(root)
    h.getDiff.mockImplementationOnce(() => refusedRead(403))
    root.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-snapshot-batch-select"]')[1].click()
    await flushUi(8)
    expect(root.textContent).toContain('登录状态和查看权限')
    release(diffRowsResult('stale'))
    await flushUi()
    expect(root.textContent).not.toContain('stale-one')
    expect(root.querySelector('[data-testid="stock-prep-snapshot-overview"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-diff-retry"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-retry"]')).not.toBeNull()
  })

  it('ignores a late refusal from another project even when both projects use the same batch handle', async () => {
    const project = ref('proj-A')
    let rejectA!: (error: unknown) => void
    h.listBatches.mockImplementation(async ({ projectId }: { projectId: string }) => ({ ...batchListTwoComplete(), projectId }))
    h.getDiff.mockResolvedValue(diffSummary())
    h.listRows.mockReturnValueOnce(new Promise((_, reject) => { rejectA = reject })).mockResolvedValueOnce(diffRowsResult('fresh'))
    const root = mountReactiveProject(project)
    for (const id of ['proj-A', 'proj-B']) {
      project.value = id
      await flushUi()
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-snapshot-batch-select"]')!.click()
      await flushUi()
      await openRowDetail(root)
    }
    await refusedRead(403).catch(rejectA)
    await flushUi()
    expect(root.textContent).toContain('fresh-one')
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-export"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-error"]')).toBeNull()
  })

  it('a slow batch-LIST response for project A, arriving after switching to B, is dropped (not shown under B)', async () => {
    let releaseA!: (v: StockPreparationSnapshotBatchListResult) => void
    h.listBatches.mockImplementation((scope: { projectId?: string }) => {
      if (scope.projectId === 'proj-A') return new Promise((resolve) => { releaseA = resolve })
      return Promise.resolve({ projectId: 'proj-B', batchCount: 1, batches: [
        { snapshotBatchId: 'batch-in-B', snapshotVersion: 1, snapshotStatus: 'active', syncRunId: 'sync-B', lineCount: 2, createdAtPresent: true, incomplete: false },
      ] } as unknown as StockPreparationSnapshotBatchListResult)
    })
    const projectIdRef = ref('proj-A')
    const root = mountReactiveProject(projectIdRef)
    await nextTick() // project A's list GET is in flight (deferred)

    projectIdRef.value = 'proj-B' // switch — watch fires loadBatches(B), which resolves immediately
    await flushUi()
    expect(root.textContent).toContain('sync-B')

    // A's slow list finally arrives — must be dropped, NOT rendered over B's list.
    releaseA({ projectId: 'proj-A', batchCount: 1, batches: [
      { snapshotBatchId: 'batch-in-A', snapshotVersion: 1, snapshotStatus: 'active', syncRunId: 'sync-A', lineCount: 2, createdAtPresent: true, incomplete: false },
    ] } as unknown as StockPreparationSnapshotBatchListResult)
    await flushUi()
    expect(root.textContent).toContain('sync-B')
    expect(root.textContent).not.toContain('sync-A')
  })

  it('a slow diff-SUMMARY response for batch A, arriving after selecting B, is dropped (not shown under B)', async () => {
    let releaseA!: (v: StockPreparationSnapshotDiffSummary) => void
    h.listBatches.mockResolvedValue(batchListTwoComplete())
    h.getDiff.mockImplementation((batchId: string) => {
      if (batchId === 'batch-alpha') return new Promise((resolve) => { releaseA = resolve })
      return Promise.resolve(diffSummary('base-of-gamma', batchId))
    })
    const root = mountView()
    await flushUi()
    ;(root.querySelectorAll('[data-testid="stock-prep-snapshot-batch-select"]')[0] as HTMLButtonElement).click() // select A → summary in flight
    await flushUi()
    expect(root.querySelector('[data-testid="stock-prep-diff-loading"]')).not.toBeNull()

    ;(root.querySelectorAll('[data-testid="stock-prep-snapshot-batch-select"]')[1] as HTMLButtonElement).click() // select B → resolves
    await flushUi()
    expect(root.textContent).toContain('base-of-gamma')

    // A's slow summary finally arrives — must be dropped, NOT overwrite B's summary.
    releaseA(diffSummary('base-of-alpha'))
    await flushUi()
    expect(root.textContent).toContain('base-of-gamma')
    expect(root.textContent).not.toContain('base-of-alpha')
  })

  // A→B→A: the id-match check alone (projectId/batchId) CANNOT catch this — after returning to A, the id
  // is A again, so only the monotonic SEQ distinguishes the stale first-A load from the fresh third one.
  it('batch-LIST A→B→A: the STALE first-A response is dropped even after returning to project A', async () => {
    let releaseA1!: (v: StockPreparationSnapshotBatchListResult) => void
    let aCall = 0
    const listFor = (proj: string, run: string) => ({ projectId: proj, batchCount: 1, batches: [
      { snapshotBatchId: `batch-${run}`, snapshotVersion: 1, snapshotStatus: 'active', syncRunId: run, lineCount: 2, createdAtPresent: true, incomplete: false },
    ] } as unknown as StockPreparationSnapshotBatchListResult)
    h.listBatches.mockImplementation((scope: { projectId?: string }) => {
      if (scope.projectId === 'proj-A') {
        aCall += 1
        if (aCall === 1) return new Promise((resolve) => { releaseA1 = resolve }) // stale first-A load
        return Promise.resolve(listFor('proj-A', 'sync-A-fresh')) // fresh third load
      }
      return Promise.resolve(listFor('proj-B', 'sync-B'))
    })
    const projectIdRef = ref('proj-A')
    const root = mountReactiveProject(projectIdRef)
    await nextTick() // first-A load in flight (deferred)
    projectIdRef.value = 'proj-B'; await flushUi()
    projectIdRef.value = 'proj-A'; await flushUi() // back to A → fresh third load resolves
    expect(root.textContent).toContain('sync-A-fresh')

    releaseA1(listFor('proj-A', 'sync-A-stale')) // stale first-A now arrives — must be dropped
    await flushUi()
    expect(root.textContent).toContain('sync-A-fresh')
    expect(root.textContent).not.toContain('sync-A-stale')
  })

  it('diff-SUMMARY A→B→A: the STALE first-batch-A summary is dropped even after re-selecting batch A', async () => {
    let releaseA1!: (v: StockPreparationSnapshotDiffSummary) => void
    let aCall = 0
    h.listBatches.mockResolvedValue(batchListTwoComplete())
    h.getDiff.mockImplementation((batchId: string) => {
      if (batchId === 'batch-alpha') {
        aCall += 1
        if (aCall === 1) return new Promise((resolve) => { releaseA1 = resolve }) // stale first select-A
        return Promise.resolve(diffSummary('base-alpha-fresh')) // fresh third select-A
      }
      return Promise.resolve(diffSummary('base-gamma', batchId))
    })
    const root = mountView()
    await flushUi()
    const sel = () => root.querySelectorAll('[data-testid="stock-prep-snapshot-batch-select"]')
    ;(sel()[0] as HTMLButtonElement).click(); await flushUi() // select A → summary #1 deferred
    ;(sel()[1] as HTMLButtonElement).click(); await flushUi() // select B → resolves
    ;(sel()[0] as HTMLButtonElement).click(); await flushUi() // re-select A → fresh summary #3 resolves
    expect(root.textContent).toContain('base-alpha-fresh')

    releaseA1(diffSummary('base-alpha-stale')) // stale first-A summary now arrives — must be dropped
    await flushUi()
    expect(root.textContent).toContain('base-alpha-fresh')
    expect(root.textContent).not.toContain('base-alpha-stale')
  })

  // ── H4-3 (responsive + long-table usability): each of the three error surfaces (batch list, diff
  // summary, row detail) offers a Retry that re-runs the SAME readonly load — same idiom as the H4-1
  // dashboard retry. ──────────────────────────────────────────────────────────────────────────────

  it('H4-3: the batch-list error state offers a Retry that re-runs loadBatches() and recovers', async () => {
    h.listBatches.mockRejectedValue(new Error('boom'))
    const root = mountView()
    await flushUi()
    const retry = root.querySelector('[data-testid="stock-prep-snapshot-retry"]') as HTMLButtonElement | null
    expect(retry).not.toBeNull()
    expect(retry?.getAttribute('aria-label')).toBe('重试读取归档快照')

    h.listBatches.mockResolvedValue(batchListWithPlantedExtras()) // the retry succeeds
    const callsBefore = h.listBatches.mock.calls.length
    retry!.click()
    await flushUi()
    expect(h.listBatches.mock.calls.length).toBeGreaterThan(callsBefore)
    expect(root.querySelector('[data-testid="stock-prep-snapshot-error"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-overview"]')).not.toBeNull()
  })

  it('H4-3: the diff-summary error state offers a Retry that re-fetches for the SAME selected batch', async () => {
    h.listBatches.mockResolvedValue(batchListWithPlantedExtras())
    h.getDiff.mockRejectedValue(new Error('boom'))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="stock-prep-snapshot-batch-select"]') as HTMLButtonElement).click()
    await flushUi()
    const retry = root.querySelector('[data-testid="stock-prep-diff-retry"]') as HTMLButtonElement | null
    expect(retry).not.toBeNull()
    expect(retry?.getAttribute('aria-label')).toBe('重试读取差异')

    h.getDiff.mockResolvedValue(diffSummary()) // the retry succeeds
    const callsBefore = h.getDiff.mock.calls.length
    retry!.click()
    await flushUi()
    expect(h.getDiff.mock.calls.length).toBeGreaterThan(callsBefore)
    expect(h.getDiff.mock.calls.at(-1)?.[0]).toBe('batch-alpha') // same batch, no re-selection
    expect(root.querySelector('[data-testid="stock-prep-diff-error"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff"]')).not.toBeNull()
  })

  it('H4-3: the row-detail error state offers a Retry that re-runs loadRowDetail() and recovers', async () => {
    h.listRows.mockRejectedValue(new Error('boom'))
    const root = await mountWithDiffShown()
    await openRowDetail(root)
    const retry = root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-retry"]') as HTMLButtonElement | null
    expect(retry).not.toBeNull()
    expect(retry?.getAttribute('aria-label')).toBe('重试读取逐行明细')

    h.listRows.mockResolvedValue(diffRowsResult()) // the retry succeeds
    const callsBefore = h.listRows.mock.calls.length
    retry!.click()
    await flushUi()
    expect(h.listRows.mock.calls.length).toBeGreaterThan(callsBefore)
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-error"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-table"]')).not.toBeNull()
  })

  // ── H4-2 keyboard (H4-1 pattern, StockPreparationDashboardView.vue): while a load is in flight the
  // retry button UNMOUNTS (its error branch yields to the loading branch), so the browser drops focus to
  // <body>; on a re-failed retry the button re-mounts and we restore focus — a keyboard operator who
  // pressed Retry must not be stranded at <body>, but focus is never stolen if they Tabbed away. ──────

  it('H4-2: a failed batch-list retry returns focus to the retry button (our own unmount dropped it to body)', async () => {
    h.listBatches.mockRejectedValue(new Error('boom'))
    const root = mountView()
    await flushUi()
    const retry = root.querySelector('[data-testid="stock-prep-snapshot-retry"]') as HTMLButtonElement
    retry.focus()
    expect(document.activeElement).toBe(retry)
    retry.click() // still failing → the button unmounts during the load, dropping focus to <body>, then re-mounts
    await flushUi()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-retry"]')).not.toBeNull()
    expect(document.activeElement).toBe(root.querySelector('[data-testid="stock-prep-snapshot-retry"]'))
  })

  // Review P3-1: the reverse no-steal guard (`document.activeElement === document.body`) is regression-
  // covered in a SECOND view here (not only ProjectWorkspace) since the code is byte-identical across all
  // six. If the operator Tabs away while the retry is in flight, the re-mounted button must NOT steal focus.
  it('H4-2: a batch-list retry does NOT steal focus if the operator Tabbed elsewhere while it was in flight', async () => {
    let releaseRetry: (v: unknown) => void = () => {}
    h.listBatches.mockRejectedValueOnce(new Error('503'))
    const root = mountView()
    await flushUi()
    const retry = root.querySelector('[data-testid="stock-prep-snapshot-retry"]') as HTMLButtonElement
    retry.focus()
    // Hold the retry's load in flight, and fail it again so the retry button is still rendered on settle.
    h.listBatches.mockImplementation(() => new Promise((_res, rej) => { releaseRetry = () => rej(new Error('503')) }))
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

  it('H4-2: a failed diff-summary retry returns focus to the retry button', async () => {
    h.listBatches.mockResolvedValue(batchListWithPlantedExtras())
    h.getDiff.mockRejectedValue(new Error('boom'))
    const root = mountView()
    await flushUi()
    ;(root.querySelector('[data-testid="stock-prep-snapshot-batch-select"]') as HTMLButtonElement).click()
    await flushUi()
    const retry = root.querySelector('[data-testid="stock-prep-diff-retry"]') as HTMLButtonElement
    retry.focus()
    expect(document.activeElement).toBe(retry)
    retry.click() // still failing → the button unmounts during the load, dropping focus to <body>, then re-mounts
    await flushUi()
    expect(root.querySelector('[data-testid="stock-prep-diff-retry"]')).not.toBeNull()
    expect(document.activeElement).toBe(root.querySelector('[data-testid="stock-prep-diff-retry"]'))
  })

  it('H4-2: a failed row-detail retry returns focus to the retry button', async () => {
    h.listRows.mockRejectedValue(new Error('boom'))
    const root = await mountWithDiffShown()
    await openRowDetail(root)
    const retry = root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-retry"]') as HTMLButtonElement
    retry.focus()
    expect(document.activeElement).toBe(retry)
    retry.click() // still failing → the button unmounts during the load, dropping focus to <body>, then re-mounts
    await flushUi()
    expect(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-retry"]')).not.toBeNull()
    expect(document.activeElement).toBe(root.querySelector('[data-testid="stock-prep-snapshot-diff-rows-retry"]'))
  })

  // H4-3 keyboard: BOTH scroll wraps in this view are jsdom-testable, load-bearing scroll regions —
  // attribute presence is what a future refactor could silently delete (unlike the CSS focus ring,
  // which jsdom cannot compute and is verified only via the browser harness in the PR description).
  it('H4-3: the batch-list wrap is a keyboard-reachable scroll region (tabindex/role/aria-label)', async () => {
    h.listBatches.mockResolvedValue(batchListWithPlantedExtras())
    const root = mountView()
    await flushUi()
    const wrap = root.querySelector('.sp-snap__table-wrap') as HTMLElement
    expect(wrap).not.toBeNull()
    expect(wrap.getAttribute('tabindex')).toBe('0')
    expect(wrap.getAttribute('role')).toBe('region')
    expect(wrap.getAttribute('aria-label')).toBeTruthy()
  })

  it('H4-3: the row-detail wrap is a keyboard-reachable scroll region (tabindex/role/aria-label)', async () => {
    h.listRows.mockResolvedValue(diffRowsResult())
    const root = await mountWithDiffShown()
    await openRowDetail(root)
    const wrap = root.querySelector('.sp-snap__rows-scroll') as HTMLElement
    expect(wrap).not.toBeNull()
    expect(wrap.getAttribute('tabindex')).toBe('0')
    expect(wrap.getAttribute('role')).toBe('region')
    expect(wrap.getAttribute('aria-label')).toBeTruthy()
  })
})

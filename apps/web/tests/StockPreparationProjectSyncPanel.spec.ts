import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest'
import { createApp, defineComponent, h as vueH, nextTick, reactive, ref, type App as VueApp, type Component } from 'vue'

// 项目接入 — the PANEL. The DOM half of the entry the owner asked for:
//   「PLM系统接通后,在页面哪里可点击项目号,然后该项目号里的bom就自动导入到我们的多维表中」
//
// What this suite pins that the service suite cannot:
//
//   P-01 R-11 / the operator tier: the sync control is ABSENT for anyone below platform admin, and
//        the reason is rendered in words. This is the browser agreeing with the server refusal —
//        a stock-prep operator holds no `integration:*` code, so the very first call (dry-run,
//        requireAccess(req,'read')) 403s for them.
//   P-02 the plain-language register: a HELD plan renders as 待办 with a route to the queue, and the
//        word 失败/Failed appears nowhere on the panel.
//   P-03 a failed batch archive renders its own FAIL line while the panel's headline still says the
//        import succeeded.
//   P-04 the counts are a SENTENCE, and zero clauses are dropped.
//   P-05 values-free: nothing from a response reaches the DOM except counts and closed tokens; the
//        project number the OPERATOR TYPED is the one business string, and it is theirs.
//   SYNC-STRADDLE (#6591 review, follow-up O2) a 同步 run's outcome belongs to the project, scope and
//        session it was started for: after the board opens another project, the scope moves or the
//        session changes, the run's writes still complete but nothing of it renders and no `synced`.
//   BOARD-MR (R80 verifier F1) the 人工补充行 section, mounted live on the board: it is always about the project the
//        board shows — switch state, reminder and links — and its switch prompt never outlives the project or the
//        session it was opened under; the workspace mount (no seed) still follows the submitted run.

const h = vi.hoisted(() => ({
  locale: 'zh-CN' as string,
  permissions: ['integration:admin'] as string[],
  // BOARD-MR only (production wiring: nothing injected, so the 人工补充行 section is live): when set, the three client
  // factories answer these doubles; otherwise they are the real ones, so every other case is unchanged.
  board: null as null | { sync: unknown; manualRows: unknown },
}))

vi.mock('../src/services/integration/stockPreparation/projectSync', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/integration/stockPreparation/projectSync')>()
  return {
    ...actual,
    createStockPreparationProjectSyncApi: (...args: Parameters<typeof actual.createStockPreparationProjectSyncApi>) => (
      h.board ? h.board.sync as ReturnType<typeof actual.createStockPreparationProjectSyncApi> : actual.createStockPreparationProjectSyncApi(...args)
    ),
  }
})

vi.mock('../src/services/integration/stockPreparation/projectTarget', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/integration/stockPreparation/projectTarget')>()
  return {
    ...actual,
    // The switch-off (legacy) path: no project-target client.
    createStockPreparationProjectTargetApi: (...args: Parameters<typeof actual.createStockPreparationProjectTargetApi>) => (
      h.board ? null : actual.createStockPreparationProjectTargetApi(...args)
    ),
  }
})

vi.mock('../src/services/integration/stockPreparation/projectManualRows', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/integration/stockPreparation/projectManualRows')>()
  return {
    ...actual,
    createStockPreparationManualRowsApi: (...args: Parameters<typeof actual.createStockPreparationManualRowsApi>) => (
      h.board ? h.board.manualRows as ReturnType<typeof actual.createStockPreparationManualRowsApi> : actual.createStockPreparationManualRowsApi(...args)
    ),
  }
})

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref(h.locale),
    isZh: ref(h.locale === 'zh-CN'),
    setLocale: vi.fn(),
  }),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getToken: () => 'session-token',
    clearToken: vi.fn(),
    // `roles` / `permissions` are the shape `workbenchAccess.ts` decides on (it takes the SNAPSHOT,
    // never the expanding probe), so this double has to carry them or every stock-prep predicate
    // reads an empty principal.
    getAccessSnapshot: () => ({ isAdmin: false, email: '', roles: [], permissions: h.permissions }),
    hasPermission: (permission: string) => h.permissions.includes(permission),
  }),
}))

import StockPreparationProjectSyncPanel from '../src/components/integration/stockPreparation/StockPreparationProjectSyncPanel.vue'
import {
  BATCH_ARCHIVE_DISABLED_CODE,
  StockPreparationProjectSyncCallError,
  type StockPreparationDryRunOptions,
  type StockPreparationProjectSyncApi,
} from '../src/services/integration/stockPreparation/projectSync'
import type { StockPreparationLargeBomJobApi } from '../src/services/integration/stockPreparation/largeBomPull'
import { StockPreparationProjectTargetCallError, type StockPreparationProjectTargetApi } from '../src/services/integration/stockPreparation/projectTarget'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'

const PROJECT_NO = 'P2026-001'
const PLANTED_DRAWING = 'DWG-88472-A'
const PLANTED_NAME = '涡轮增压器总成'
const PLANTED_SECRET = 'pwd=secret-42007'

function api(overrides: Partial<StockPreparationProjectSyncApi> = {}): StockPreparationProjectSyncApi {
  return {
    dryRun: vi.fn().mockResolvedValue({
      status: 'ready',
      canApply: true,
      dryRunToken: 'tok_abc',
      counts: { add: 3, update: 2, skip: 7, inactive: 0, manual_confirm: 0 },
      evidence: { note: PLANTED_DRAWING, secret: PLANTED_SECRET },
      projectName: PLANTED_NAME,
    }),
    reconcile: vi.fn().mockResolvedValue({ counts: { created: 2, existing: 0, pending: 2 } }),
    apply: vi.fn().mockResolvedValue({
      status: 'succeeded',
      apply: { counts: { created: 3, updated: 2, inactive: 0, skipped: 7, held: 0, failed: 0 } },
    }),
    archive: vi.fn().mockResolvedValue({ status: 'created', persisted: true, created: { batch: 1, lines: 9, run: 1 } }),
    ...overrides,
  } as StockPreparationProjectSyncApi
}

/** A large-BOM job api double that reaches `done` in one tick of everything. */
function largeBomJobApi(overrides: Partial<StockPreparationLargeBomJobApi> = {}): StockPreparationLargeBomJobApi {
  return {
    startExpansion: vi.fn().mockResolvedValue({ jobId: 'large-bom-expansion-panel-1', status: 'queued', authoritative: false }),
    runExpansion: vi.fn().mockResolvedValue({
      jobId: 'large-bom-expansion-panel-1',
      status: 'completed',
      authoritative: true,
      progress: { rowsExpanded: 500, readCount: 520, frontierRemaining: 0, completedChunks: 1 },
      budgets: { maxRows: 1000, maxPages: 10, maxReadCount: 1200, maxElapsedMs: 30000, maxDepth: 10, maxArtifactChunks: 1 },
    }),
    planExpansion: vi.fn().mockResolvedValue({
      jobId: 'large-bom-expansion-panel-1',
      status: 'completed',
      authoritative: true,
      evidence: { plan: { counts: { add: 40, update: 10, skip: 0, inactive: 0, manual_confirm: 0 } } },
    }),
    startApply: vi.fn().mockResolvedValue({
      jobId: 'large-bom-apply-panel-1',
      status: 'queued',
      counts: { created: 0, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 },
    }),
    runApplyChunk: vi.fn().mockResolvedValue({
      jobId: 'large-bom-apply-panel-1',
      status: 'succeeded',
      counts: { created: 40, updated: 10, inactive: 0, skipped: 0, held: 0, failed: 0 },
    }),
    ...overrides,
  } as StockPreparationLargeBomJobApi
}

async function flushUi(cycles = 6): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('StockPreparationProjectSyncPanel', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    h.locale = 'zh-CN'
    h.permissions = ['integration:admin']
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

  function mountPanel(props: Record<string, unknown> = {}): HTMLDivElement {
    app = createApp(StockPreparationProjectSyncPanel as Component, props)
    app.mount(container!)
    return container!
  }

  async function runSync(root: HTMLElement, projectNo = PROJECT_NO): Promise<void> {
    const input = root.querySelector('[data-testid="stock-prep-project-sync-project-no"]') as HTMLInputElement
    input.value = projectNo
    input.dispatchEvent(new Event('input'))
    await nextTick()
    ;(root.querySelector('[data-testid="stock-prep-project-sync-run"]') as HTMLButtonElement).click()
    await flushUi()
  }

  const reviewContext = 'b'.repeat(64)
  const heldTrial = {
    status: 'suspended', canApply: false, dryRunToken: null, restoredQuantityReviewContext: reviewContext,
    refreshHold: { held: true, holdCount: 0, confirmableCount: 0, holdSetFingerprint: null },
  }
  const reviewBoard = {
    projectNo: PROJECT_NO, canOpenRefreshQueue: true, canOpenProjectBatches: true, refreshStatus: 'executed_pending_settlement',
    scope: { tenantId: 'syn-tenant', workspaceId: 'syn-workspace-a' },
    fillTarget: { sheetId: 'syn-sheet-a', viewId: 'syn-view-a' },
  }
  const privateReviewPage = {
    restoredQuantityReviewContext: reviewContext,
    restoredQuantityReviews: [{
      snapshotLineId: 'syn-original-line', componentCode: 'SYN-RESTORED', model: 'M1',
      receivedQuantity: 4, comparisonQuantity: 6, designUnit: '件',
    }],
    materialRulesBinding: { projectNo: PROJECT_NO, sheetId: 'syn-sheet-a', targetId: 'syn-target-a', version: 1, status: 'active' },
    refresh: {
      readable: true, status: 'executed_pending_settlement', governed: 'pilot', pilot: true,
      counts: { pendingConfirm: 0, openExecutions: 0, pendingReviews: 0 }, holdSetFingerprint: null, decisionVersion: 1,
    },
    proposal: {
      blocked: 'no_content_hold', holdIds: [], recordCount: 0, records: [], candidates: [],
      sourceContentDigest: 'a'.repeat(32), planFingerprint: null, holdSetFingerprint: null,
      structureHoldOpen: false, runbookHoldOpen: false, recordPage: { index: 0, count: 1, size: 100, next: null },
    },
    current: { confirmed: null, written: null },
    readReceipt: null,
  }
  const reviewSelector = '[data-testid="stock-prep-sync-restored-quantity-reviews"]'
  const queueSelector = '[data-testid="stock-prep-project-sync-open-refresh-queue"]'
  const latestButton = '[data-testid="stock-prep-sync-open-latest-quantity-review"]'
  const latestStatus = '[data-testid="stock-prep-sync-latest-quantity-review-status"]'
  const syncArchiveStatus = '[data-testid="stock-prep-project-sync-received-archive"]'
  const checkArchiveStatus = '[data-testid="stock-prep-project-sync-check-received-archive"]'
  const syncArchiveLink = '[data-testid="stock-prep-project-sync-open-project-batches"]'
  const checkArchiveLink = '[data-testid="stock-prep-project-sync-check-open-project-batches"]'
  const coveredDispatchSelector = '[data-testid="stock-prep-sync-already-covered-by-dispatch"]'

  it.each(['sync', 'check'])('explains an already dispatched exact repeat on %s without a duplicate action', async (entry) => {
    const readReview = vi.fn().mockResolvedValue(privateReviewPage)
    const double = api({ dryRun: vi.fn().mockResolvedValue({ ...heldTrial, alreadyCoveredByDispatch: true }),
      readChangePlanForReview: readReview })
    const onReceivedArchiveAvailable = vi.fn()
    const root = mountPanel({ ...reviewBoard, api: double, onReceivedArchiveAvailable })
    if (entry === 'sync') await runSync(root)
    else {
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-sync-check"]')!.click()
      await flushUi()
    }
    const notice = root.querySelector(coveredDispatchSelector)
    expect(notice?.textContent?.trim()).toBe('本次变更已下发，无需重复下发。')
    expect(notice?.querySelector('a, button, input, select')).toBeNull()
    for (const selector of [queueSelector, reviewSelector, syncArchiveStatus, checkArchiveStatus, syncArchiveLink, checkArchiveLink]) {
      expect(root.querySelector(selector)).toBeNull()
    }
    for (const operation of [readReview, double.reconcile, double.apply, double.archive, onReceivedArchiveAvailable]) {
      expect(operation).not.toHaveBeenCalled()
    }
  })

  it.each([
    { restoredQuantityReviewContext: undefined },
    { restoredQuantityReviewContext: 'forged' },
    { alreadyCoveredByDispatch: 'true' },
    { receivedArchive: 'available' },
    { refreshHold: { ...heldTrial.refreshHold, held: false } },
    { refreshHold: { ...heldTrial.refreshHold, holdCount: 1 } },
    { refreshHold: { ...heldTrial.refreshHold, holdSetFingerprint: 'a'.repeat(64) } },
  ])('withholds an unsolicited already dispatched notice from an unproved trial: %o', async overrides => {
    const double = api({ dryRun: vi.fn().mockResolvedValue({ ...heldTrial, alreadyCoveredByDispatch: true, ...overrides }) })
    const root = mountPanel({ ...reviewBoard, api: double })
    await runSync(root)
    expect(root.querySelector(coveredDispatchSelector)).toBeNull()
  })

  it('withdraws an already dispatched notice when the current sheet or pull permissions change', async () => {
    const double = api({ dryRun: vi.fn().mockResolvedValue({ ...heldTrial, alreadyCoveredByDispatch: true }) })
    const board = reactive({ ...reviewBoard })
    app = createApp(() => vueH(StockPreparationProjectSyncPanel as Component, { ...board, api: double }))
    app.mount(container!)
    await runSync(container!)
    expect(container!.querySelector(coveredDispatchSelector)).not.toBeNull()
    board.fillTarget = { ...board.fillTarget, sheetId: 'syn-sheet-b' }
    await flushUi()
    expect(container!.querySelector(coveredDispatchSelector)).toBeNull()
    board.fillTarget = reviewBoard.fillTarget
    await flushUi()
    await runSync(container!)
    expect(container!.querySelector(coveredDispatchSelector)).not.toBeNull()
    h.permissions = ['stock-prep:read']
    notifyAuthPrincipalChange()
    await flushUi()
    expect(container!.querySelector(coveredDispatchSelector)).toBeNull()
  })

  it.each(['sync', 'check'])('opens the current project batches for the verified zero-hold %s raw intake', async (entry) => {
    const double = api({ dryRun: vi.fn().mockResolvedValue({ ...heldTrial, receivedArchive: 'available' }) })
    const onOpenProjectBatches = vi.fn()
    const onReceivedArchiveAvailable = vi.fn()
    const onNavigateStage = vi.fn()
    const root = mountPanel({ ...reviewBoard, api: double, onOpenProjectBatches, onReceivedArchiveAvailable, onNavigateStage })
    if (entry === 'sync') {
      await runSync(root)
      const step = root.querySelector('[data-step="archive"]')
      expect(step?.getAttribute('data-status')).toBe('skip')
      expect(step?.textContent).toContain('已跳过写入后的批次存档')
    } else {
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-sync-check"]')!.click()
      await flushUi()
    }
    const status = root.querySelector(entry === 'sync' ? syncArchiveStatus : checkArchiveStatus)
    expect(status?.getAttribute('data-archive-status')).toBe('available')
    expect(status?.textContent).toContain('本次原始接收已归档')
    expect(root.querySelector(queueSelector)).toBeNull()
    const link = root.querySelector<HTMLButtonElement>(entry === 'sync' ? syncArchiveLink : checkArchiveLink)!
    expect(link.textContent).toContain('按批次查看')
    expect(onOpenProjectBatches).not.toHaveBeenCalled()
    expect(onReceivedArchiveAvailable).toHaveBeenCalledTimes(1)
    link.click()
    expect(onOpenProjectBatches).toHaveBeenCalledTimes(1)
    expect(onNavigateStage).not.toHaveBeenCalled()
    for (const operation of [double.reconcile, double.apply, double.archive]) expect(operation).not.toHaveBeenCalled()
  })

  it('withdraws a previous zero-hold sync archive when a new check cannot archive its raw intake', async () => {
    const double = api({
      dryRun: vi.fn().mockResolvedValueOnce({ ...heldTrial, receivedArchive: 'available' })
        .mockResolvedValueOnce({ ...heldTrial, receivedArchive: 'unavailable' }),
      readChangePlanForReview: vi.fn().mockResolvedValue(privateReviewPage),
    })
    const onReceivedArchiveAvailable = vi.fn()
    const root = mountPanel({ ...reviewBoard, api: double, onReceivedArchiveAvailable })
    await runSync(root)
    expect(root.querySelector(syncArchiveLink)).not.toBeNull()
    root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-sync-check"]')!.click()
    await flushUi()
    expect(root.querySelector(syncArchiveStatus)).toBeNull()
    expect(root.querySelector(syncArchiveLink)).toBeNull()
    expect(root.querySelector(checkArchiveLink)).toBeNull()
    expect(root.querySelector(checkArchiveStatus)?.textContent).toContain('本次原始接收归档暂不可用')
    expect(root.textContent).not.toContain('待确认项仍可处理')
    expect(root.querySelector(reviewSelector)?.textContent).toContain('多出 2 件')
    expect(onReceivedArchiveAvailable).toHaveBeenCalledTimes(1)
  })

  it('does not invent a raw intake archive when the zero-hold dry run does not report one', async () => {
    const onReceivedArchiveAvailable = vi.fn()
    const root = mountPanel({ ...reviewBoard, api: api({ dryRun: vi.fn().mockResolvedValue(heldTrial) }), onReceivedArchiveAvailable })
    await runSync(root)
    expect(root.querySelector(syncArchiveStatus)).toBeNull()
    expect(root.querySelector(syncArchiveLink)).toBeNull()
    expect(onReceivedArchiveAvailable).not.toHaveBeenCalled()
  })

  it('opens the zero-hold raw intake archive for a registered sheet even when its fill view is unavailable', async () => {
    const double = api({ dryRun: vi.fn().mockResolvedValue({ ...heldTrial, receivedArchive: 'available' }) })
    const onOpenProjectBatches = vi.fn()
    const root = mountPanel({ ...reviewBoard, fillTarget: null,
      projectTarget: { status: 'active', sheetId: 'syn-sheet-a' }, api: double, onOpenProjectBatches })
    await runSync(root)
    expect(root.querySelector(syncArchiveStatus)?.getAttribute('data-archive-status')).toBe('available')
    root.querySelector<HTMLButtonElement>(syncArchiveLink)!.click()
    expect(onOpenProjectBatches).toHaveBeenCalledTimes(1)
  })

  it('keeps ordinary pending-item archive wording and actions as before', async () => {
    const double = api({ dryRun: vi.fn().mockResolvedValue({
      ...heldTrial, restoredQuantityReviewContext: undefined, receivedArchive: 'unavailable',
      refreshHold: { held: true, holdCount: 1, confirmableCount: 0 },
    }) })
    const root = mountPanel({ ...reviewBoard, api: double })
    await runSync(root)
    expect(root.querySelector(syncArchiveStatus)?.textContent).toContain('待确认项仍可处理')
    expect(root.querySelector(queueSelector)).not.toBeNull()
    expect(root.querySelector(syncArchiveLink)).toBeNull()
  })

  it('discards an in-flight zero-hold raw intake archive when the project sheet moves away and back', async () => {
    let release!: (plan: unknown) => void
    const plan = new Promise(resolve => { release = resolve })
    const double = api({ dryRun: vi.fn().mockReturnValue(plan) })
    const onReceivedArchiveAvailable = vi.fn()
    const board = reactive({ ...reviewBoard })
    app = createApp(() => vueH(StockPreparationProjectSyncPanel as Component, {
      ...board, api: double, onReceivedArchiveAvailable,
    }))
    app.mount(container!)
    await runSync(container!)
    expect(double.dryRun).toHaveBeenCalledTimes(1)
    board.fillTarget = { ...board.fillTarget, sheetId: 'syn-sheet-b' }
    await flushUi()
    board.fillTarget = reviewBoard.fillTarget
    await flushUi()
    release({ ...heldTrial, receivedArchive: 'available' })
    await flushUi()
    expect(container!.querySelector(syncArchiveStatus)).toBeNull()
    expect(container!.querySelector(syncArchiveLink)).toBeNull()
    expect(onReceivedArchiveAvailable).not.toHaveBeenCalled()
  })

  it('opens the latest quantity review on demand without starting a trial or moving work', async () => {
    const read = vi.fn().mockResolvedValueOnce(privateReviewPage.restoredQuantityReviews).mockResolvedValueOnce([])
    const double = api({ readLatestQuantityReview: read })
    const root = mountPanel({ ...reviewBoard, api: double })
    const button = root.querySelector<HTMLButtonElement>(latestButton)!
    expect(button.textContent).toContain('查看最近一次数量核对')
    expect(read).not.toHaveBeenCalled()
    expect(root.querySelector(reviewSelector)).toBeNull()
    button.click()
    await flushUi()
    expect(read).toHaveBeenCalledWith(PROJECT_NO, reviewBoard.fillTarget.sheetId, expect.any(Function))
    const review = root.querySelector(reviewSelector)
    expect(review?.getAttribute('data-review-source')).toBe('latest')
    expect(review?.textContent).toContain('最近一次试算 PLM 需求 4 件 · 备料记录合计 6 件 · 多出 2 件')
    expect(review?.querySelector('a, button, input, select, textarea, [tabindex]')).toBeNull()
    expect(root.querySelector(queueSelector)).toBeNull()
    button.click()
    await flushUi()
    expect(root.querySelector(reviewSelector)).toBeNull()
    expect(root.querySelector(latestStatus)?.textContent).toContain('当前没有可核实的数量核对结果')
    for (const operation of [double.dryRun, double.reconcile, double.apply, double.archive]) expect(operation).not.toHaveBeenCalled()
  })

  it('keeps the latest quantity review dormant on a board with ordinary pending holds', async () => {
    const read = vi.fn()
    const root = mountPanel({ ...reviewBoard, refreshStatus: 'pending_confirmation', api: api({ readLatestQuantityReview: read }) })
    await flushUi()
    expect(root.querySelector(latestButton)).toBeNull()
    expect(read).not.toHaveBeenCalled()
  })

  it('reports refusal of the latest quantity review without exposing the server message', async () => {
    const read = vi.fn().mockRejectedValue(Object.assign(new Error(PLANTED_SECRET), { status: 403 }))
    const root = mountPanel({ ...reviewBoard, api: api({ readLatestQuantityReview: read }) })
    root.querySelector<HTMLButtonElement>(latestButton)!.click()
    await flushUi()
    expect(root.querySelector(latestStatus)?.textContent).toContain('当前无权查看最近一次数量核对')
    expect(root.querySelector(reviewSelector)).toBeNull()
    expect(root.textContent).not.toContain(PLANTED_SECRET)
  })

  it('withdraws the latest quantity review when the same sheet is reread and ignores its old pending response', async () => {
    let release!: (rows: typeof privateReviewPage.restoredQuantityReviews) => void
    const pending = new Promise<typeof privateReviewPage.restoredQuantityReviews>(resolve => { release = resolve })
    const read = vi.fn().mockResolvedValueOnce(privateReviewPage.restoredQuantityReviews).mockReturnValueOnce(pending)
    const double = api({ readLatestQuantityReview: read })
    const board = reactive({ ...reviewBoard, projectTarget: { status: 'active', sheetId: reviewBoard.fillTarget.sheetId } })
    app = createApp(() => vueH(StockPreparationProjectSyncPanel as Component, { ...board, api: double }))
    app.mount(container!)
    const button = container!.querySelector<HTMLButtonElement>(latestButton)!
    button.click()
    await flushUi()
    expect(container!.querySelector(reviewSelector)).not.toBeNull()
    board.projectTarget = { ...board.projectTarget }
    await flushUi()
    expect(container!.querySelector(reviewSelector)).toBeNull()
    button.click()
    await nextTick()
    expect(read).toHaveBeenCalledTimes(2)
    expect(container!.querySelector(latestStatus)?.getAttribute('data-review-state')).toBe('loading')
    board.projectTarget = { ...board.projectTarget }
    await flushUi()
    release(privateReviewPage.restoredQuantityReviews)
    await flushUi()
    expect(container!.querySelector(reviewSelector)).toBeNull()
    expect(container!.querySelector(latestStatus)).toBeNull()
  })

  it('withdraws the latest quantity review when a fresh trial begins', async () => {
    const read = vi.fn().mockResolvedValue(privateReviewPage.restoredQuantityReviews)
    const double = api({ dryRun: vi.fn().mockReturnValue(new Promise(() => {})), readLatestQuantityReview: read })
    const root = mountPanel({ ...reviewBoard, api: double })
    root.querySelector<HTMLButtonElement>(latestButton)!.click()
    await flushUi()
    expect(root.querySelector(reviewSelector)).not.toBeNull()
    await runSync(root)
    expect(double.dryRun).toHaveBeenCalledTimes(1)
    expect(read).toHaveBeenCalledTimes(1)
    expect(root.querySelector(reviewSelector)).toBeNull()
    expect(root.querySelector<HTMLButtonElement>(latestButton)?.disabled).toBe(true)
  })

  it('clears a displayed latest quantity review and removes its button on pull permission loss', async () => {
    const read = vi.fn().mockResolvedValue(privateReviewPage.restoredQuantityReviews)
    const root = mountPanel({ ...reviewBoard, api: api({ readLatestQuantityReview: read }) })
    root.querySelector<HTMLButtonElement>(latestButton)!.click()
    await flushUi()
    expect(root.querySelector(reviewSelector)).not.toBeNull()
    h.permissions = ['stock-prep:read']
    notifyAuthPrincipalChange()
    await flushUi()
    expect(root.querySelector(reviewSelector)).toBeNull()
    expect(root.querySelector(latestButton)).toBeNull()
    expect(read).toHaveBeenCalledTimes(1)
  })

  it('renders a matching private restored quantity review and withdraws it on a stale trial', async () => {
    const read = vi.fn().mockResolvedValueOnce(privateReviewPage).mockResolvedValueOnce({
      ...privateReviewPage, restoredQuantityReviewContext: 'c'.repeat(64),
    })
    const double = api({ dryRun: vi.fn().mockResolvedValue(heldTrial), readChangePlanForReview: read })
    const root = mountPanel({ ...reviewBoard, api: double })
    await runSync(root)
    expect(read.mock.calls).toEqual([[PROJECT_NO]])
    const review = root.querySelector(reviewSelector)
    expect(review?.textContent).toContain('数量差异待人工核对')
    expect(review?.textContent).toContain('SYN-RESTORED / M1')
    expect(review?.textContent).toContain('本次试算 PLM 需求 4 件 · 备料记录合计 6 件 · 多出 2 件')
    expect(review?.textContent).not.toContain('syn-original-line')
    expect(review?.querySelector('a, button, input, select, textarea, [tabindex]')).toBeNull()
    expect(root.querySelector(queueSelector)).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')?.textContent).toContain('本次试算待确认 0 项')
    expect(root.textContent).not.toContain('在「物料变更确认」里处理')
    await runSync(root)
    expect(read).toHaveBeenCalledTimes(2)
    expect(root.querySelector(reviewSelector)).toBeNull()
    expect(root.querySelector(queueSelector)).toBeNull()
    for (const operation of [double.reconcile, double.apply, double.archive]) expect(operation).not.toHaveBeenCalled()
  })

  it('keeps the original excess and a verified independent demand separate in trial and latest views', async () => {
    const rows = [{ ...privateReviewPage.restoredQuantityReviews[0], comparisonQuantity: 7,
      independentDemand: { snapshotVersion: 8, model: 'M4', quantity: 7 } }]
    const double = api({
      dryRun: vi.fn().mockResolvedValue(heldTrial),
      readChangePlanForReview: vi.fn().mockResolvedValue({ ...privateReviewPage, restoredQuantityReviews: rows }),
      readLatestQuantityReview: vi.fn().mockResolvedValue(rows),
    })
    const root = mountPanel({ ...reviewBoard, api: double })
    await runSync(root)
    const expectReview = (view: string) => {
      const review = root.querySelector(reviewSelector)
      expect(review?.getAttribute('data-review-source')).toBe(view)
      expect(review?.querySelector('[data-testid="stock-prep-restored-original-quantity"]')?.textContent).toContain(
        `${view === 'latest' ? '最近一次试算' : '本次试算'} PLM 需求 4 件 · 原需求记录合计 7 件 · 原需求多出 3 件`,
      )
      expect(review?.querySelector('[data-testid="stock-prep-restored-independent-demand"]')?.textContent).toContain(
        '第 8 批独立需求 M4 × 7 件，单独保留。',
      )
      expect(review?.querySelector('a, button, input, select')).toBeNull()
    }
    expectReview('trial')
    expect(root.querySelector(queueSelector)).toBeNull()
    expect(root.querySelector(syncArchiveStatus)).toBeNull()
    expect(root.querySelector(syncArchiveLink)).toBeNull()
    root.querySelector<HTMLButtonElement>(latestButton)!.click()
    await flushUi()
    expectReview('latest')
    for (const operation of [double.apply, double.reconcile, double.archive]) expect(operation).not.toHaveBeenCalled()
  })

  it('ignores unsolicited restored quantity data on a trial with ordinary holds', async () => {
    const read = vi.fn().mockResolvedValue(privateReviewPage)
    const double = api({
      dryRun: vi.fn().mockResolvedValue({ ...heldTrial, refreshHold: { held: true, holdCount: 1, confirmableCount: 0 },
        restoredQuantityReviews: privateReviewPage.restoredQuantityReviews }),
      readChangePlanForReview: read,
    })
    const root = mountPanel({ ...reviewBoard, api: double })
    await runSync(root)
    expect(read).not.toHaveBeenCalled()
    expect(root.querySelector(reviewSelector)).toBeNull()
    expect(root.querySelector(queueSelector)).not.toBeNull()
  })

  it.each(['sheet', 'project', 'permission', 'active target'])('withdraws an in-flight restored quantity review when the %s changes', async (change) => {
    let release!: (value: unknown) => void
    const read = vi.fn().mockReturnValue(new Promise(resolve => { release = resolve }))
    const double = api({ dryRun: vi.fn().mockResolvedValue(heldTrial), readChangePlanForReview: read })
    const board = reactive({ ...reviewBoard })
    app = createApp(() => vueH(StockPreparationProjectSyncPanel as Component, { ...board, api: double }))
    app.mount(container!)
    await runSync(container!)
    expect(read).toHaveBeenCalledWith(PROJECT_NO)
    expect(container!.querySelector(reviewSelector)).toBeNull()
    if (change === 'sheet') board.fillTarget = { ...board.fillTarget, sheetId: 'syn-sheet-b' }
    else if (change === 'project') board.projectNo = 'P2026-002'
    else if (change === 'active target') board.canOpenProjectBatches = false
    else {
      h.permissions = ['stock-prep:read']
      notifyAuthPrincipalChange()
    }
    release(privateReviewPage)
    await flushUi()
    expect(container!.querySelector(reviewSelector)).toBeNull()
  })

  it('clears a visible restored quantity review across workspaces and ignores an older read for the same project', async () => {
    let release!: (value: unknown) => void
    const stale = new Promise(resolve => { release = resolve })
    const read = vi.fn().mockResolvedValueOnce(privateReviewPage).mockReturnValueOnce(stale).mockResolvedValueOnce(privateReviewPage)
    const double = api({ dryRun: vi.fn().mockResolvedValue(heldTrial), readChangePlanForReview: read })
    const board = reactive({ ...reviewBoard })
    app = createApp(() => vueH(StockPreparationProjectSyncPanel as Component, { ...board, api: double }))
    app.mount(container!)
    await runSync(container!)
    expect(container!.querySelector(reviewSelector)?.textContent).toContain('SYN-RESTORED')
    board.scope = { ...board.scope, workspaceId: 'syn-workspace-b' }
    await flushUi()
    expect(container!.querySelector(reviewSelector)).toBeNull()
    await runSync(container!)
    expect(read).toHaveBeenCalledTimes(2)
    board.scope = { ...board.scope, workspaceId: 'syn-workspace-a' }
    await flushUi()
    await runSync(container!)
    expect(read).toHaveBeenCalledTimes(3)
    release({ ...privateReviewPage, restoredQuantityReviews: [{ ...privateReviewPage.restoredQuantityReviews[0], componentCode: 'SYN-STALE' }] })
    await flushUi()
    expect(container!.querySelector(reviewSelector)?.textContent).toContain('SYN-RESTORED')
    expect(container!.textContent).not.toContain('SYN-STALE')
  })

  it('reads the privately verified restored quantity review after pressing Check without writing or archiving', async () => {
    const read = vi.fn().mockResolvedValue(privateReviewPage)
    const double = api({ dryRun: vi.fn().mockResolvedValue(heldTrial), readChangePlanForReview: read })
    const root = mountPanel({ ...reviewBoard, api: double })
    const check = root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-project-sync-check"]')
    check!.click()
    await flushUi()
    expect(read.mock.calls).toEqual([[PROJECT_NO]])
    expect(root.querySelector(reviewSelector)?.textContent).toContain('多出 2 件')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-check-result"]')?.textContent).toContain('本次试算待确认 0 项')
    expect(root.querySelector(queueSelector)).toBeNull()
    for (const operation of [double.reconcile, double.apply, double.archive]) expect(operation).not.toHaveBeenCalled()
  })

  it('reads the restored quantity review once when an attached job finishes on this board', async () => {
    let release!: () => void
    const read = vi.fn().mockResolvedValue(privateReviewPage)
    const dryRunJobStatus = vi.fn().mockResolvedValueOnce({ status: 'running', elapsedMs: 50 }).mockResolvedValueOnce({
      status: 'succeeded', elapsedMs: 100, restoredQuantityReviewContext: reviewContext,
    })
    const double = api({ dryRunJobStatus, readChangePlanForReview: read })
    const root = mountPanel({ ...reviewBoard, api: double,
      dryRunPollWait: () => new Promise<void>(resolve => { release = resolve }) })
    await flushUi()
    expect(read).not.toHaveBeenCalled()
    release()
    await flushUi()
    expect(read.mock.calls).toEqual([[PROJECT_NO]])
    expect(root.querySelector(reviewSelector)?.textContent).toContain('多出 2 件')
    for (const operation of [double.dryRun, double.reconcile, double.apply, double.archive]) expect(operation).not.toHaveBeenCalled()
  })

  it.each([
    { expanded: 4, existing: 4, add: 0, created: 0 },
    { expanded: 10, existing: 4, add: 6, created: 2 },
  ])('shows the source and target counts at preview and the writer’s own count at apply: %o', async ({ expanded, existing, add, created }) => {
    const double = api({
      dryRun: vi.fn().mockResolvedValue({ status: 'ready', canApply: true, dryRunToken: 'synthetic-token', counts: { add },
        evidence: { expansion: { rowsExpanded: expanded }, plan: { existingRows: existing, note: PLANTED_SECRET } } }),
      apply: vi.fn().mockResolvedValue({ status: 'succeeded', apply: { counts: { created, updated: 0, inactive: 0 } } }),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const preview = root.querySelector('[data-step="dry-run"] [data-testid="stock-prep-project-sync-plan-counts"]')?.textContent?.replaceAll('\u00a0', ' ')
    expect(preview).toContain(`来源 BOM 展开 ${expanded} 行，目标表本项目已有 ${existing} 行，计划新增 ${add} 行`)
    expect(root.querySelector('[data-step="apply"] [data-testid="stock-prep-project-sync-created-count"]')?.textContent).toContain(`实际新增 ${created}\u00a0行`)
    expect(root.textContent).not.toContain(PLANTED_SECRET)
    expect(double.dryRun).toHaveBeenCalledTimes(1)
    expect(double.apply).toHaveBeenCalledTimes(1)
  })

  it('shows unavailable for older responses without row counts', async () => {
    const double = api({ dryRun: vi.fn().mockResolvedValue({ status: 'ready', canApply: true, dryRunToken: 'synthetic-token' }),
      apply: vi.fn().mockResolvedValue({ status: 'succeeded', apply: { counts: {} } }) })
    const root = mountPanel({ api: double })
    await runSync(root)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-plan-counts"]')?.textContent)
      .toContain('来源 BOM 展开 未取得计数，目标表本项目已有 未取得计数，计划新增 未取得计数')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-created-count"]')?.textContent).toContain('实际新增 未取得计数')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')?.getAttribute('data-verdict')).toBe('write_counts_unavailable')
    expect(root.textContent).not.toContain('这次试算没有需要改动的行')
    expect(root.textContent).not.toContain('已经是最新的')
  })

  // ---- P-01 --------------------------------------------------------------------------------
  it('P-01: a platform admin sees the sync control', () => {
    const root = mountPanel({ api: api() })
    expect(root.querySelector('[data-testid="stock-prep-project-sync-run"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-denied"]')).toBeNull()
  })

  // 拉取人员拉数据 (R-33, 2026-10-08; was 一线自己拉数据): the owner first ruled a floor operator may
  // self-serve the pull, then reversed it — pulling belongs to the 拉取人员, a holder of
  // `stock-prep:pull` on top of operate and read. The control follows the server, not the other way
  // round — the plugin suite stock-preparation-operator-pull-gate.test.cjs (P-14) is what proves the
  // server admits the puller and refuses the floor operator.
  it('P-01: the stock-prep PULL tier (read+operate+pull) gets the sync control', () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
    const root = mountPanel({ api: api() })
    expect(root.querySelector('[data-testid="stock-prep-project-sync-run"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-denied"]')).toBeNull()
  })

  it('P-01: the floor operator (read+operate, no pull) no longer gets it, and is sent to the 拉取人员', () => {
    h.permissions = ['stock-prep:read', 'stock-prep:operate']
    const root = mountPanel({ api: api() })
    expect(root.querySelector('[data-testid="stock-prep-project-sync-run"]')).toBeNull()
    const denied = root.querySelector('[data-testid="stock-prep-project-sync-denied"]') as HTMLElement
    expect(denied).not.toBeNull()
    expect(denied.textContent).toContain('请联系拉取人员')
    // …and is NOT told to obtain a permission they already hold.
    expect(denied.textContent).not.toContain('备料操作权限')
  })

  it('P-01: the pull tier is a CONJUNCTION — pull WITHOUT operate, pull WITHOUT read, and operate WITHOUT read all get nothing', () => {
    for (const permissions of [['stock-prep:read', 'stock-prep:pull'], ['stock-prep:operate', 'stock-prep:pull'], ['stock-prep:pull'], ['stock-prep:operate']]) {
      h.permissions = permissions
      const root = mountPanel({ api: api() })
      expect(root.querySelector('[data-testid="stock-prep-project-sync-run"]'), permissions.join('+')).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-project-sync-denied"]'), permissions.join('+')).not.toBeNull()
      app?.unmount()
      app = null
      container!.innerHTML = ''
    }
  })

  it('P-01: neither the integration:write nor the read-only tier gets it, and both are told who does', () => {
    // NOTE the probe this suite injects is an EXACT-match one, so `stock-prep:admin` does not satisfy
    // `stock-prep:pull` here the way the real `useAuth` ladder would. That is deliberate: this
    // assertion is about the codes the panel asks for, and the ladder itself is pinned by
    // stockPrepPermissionMatrix.spec.ts against the live plugin module.
    for (const permissions of [['integration:write'], ['integration:read'], ['stock-prep:read'], []]) {
      h.permissions = permissions
      const root = mountPanel({ api: api() })
      expect(root.querySelector('[data-testid="stock-prep-project-sync-run"]')).toBeNull()
      const denied = root.querySelector('[data-testid="stock-prep-project-sync-denied"]') as HTMLElement
      expect(denied).not.toBeNull()
      // The reason names BOTH tiers that can run it — the 拉取人员 first, the platform administrator
      // second — because sending someone to the wrong person is its own kind of dead end.
      expect(denied.textContent).toContain('拉取人员')
      expect(denied.textContent).toContain('平台管理员')
      app?.unmount()
      app = null
      container!.innerHTML = ''
    }
  })

  // ---- the happy path ----------------------------------------------------------------------
  it('runs the four steps from a typed project number and points at the multitable', async () => {
    const double = api()
    const onOpenMultitable = vi.fn()
    const root = mountPanel({ api: double, onOpenMultitable })
    await runSync(root)

    // R67 ④: the panel hands the dry run its progress / stop-polling options.
    expect(double.dryRun).toHaveBeenCalledWith(PROJECT_NO, expect.objectContaining({ signal: expect.anything(), onProgress: expect.any(Function) }))
    expect(double.apply).toHaveBeenCalledWith(PROJECT_NO, 'tok_abc')

    const steps = root.querySelectorAll('[data-testid="stock-prep-project-sync-step"]')
    expect(steps.length).toBe(4)
    expect((steps[2] as HTMLElement).getAttribute('data-status')).toBe('ok')

    const verdict = root.querySelector('[data-testid="stock-prep-project-sync-verdict"]') as HTMLElement
    expect(verdict.getAttribute('data-verdict')).toBe('imported')
    expect(verdict.textContent).toContain('导入完成')

    const openMultitable = root.querySelector('[data-testid="stock-prep-project-sync-open-multitable"]') as HTMLButtonElement
    expect(openMultitable).not.toBeNull()
    openMultitable.click()
    expect(onOpenMultitable).toHaveBeenCalledTimes(1)
  })

  // ---- 打开备料多维表: THE LABEL AND THE DESTINATION AGREE -----------------------------------
  //
  // The parent owns routing, and until this pass it had nowhere to route: the panel's link always
  // said 「到多维表看数据」 and always landed on the multitable chooser. The operator directory now
  // hands the parent the same tenant-gated `{ sheetId, viewId }` 项目备料页 returns, so the button
  // says which of the two things it will actually do. It still composes NO route itself.

  it('with a fill handle the link names the 备料主表', async () => {
    const root = mountPanel({ api: api(), fillTarget: { sheetId: 'sheet_x', viewId: 'view_x' } })
    await runSync(root)
    const link = root.querySelector('[data-testid="stock-prep-project-sync-open-multitable"]') as HTMLButtonElement
    expect(link.getAttribute('data-fill-target')).toBe('bound')
    expect(link.textContent).toContain('打开备料多维表')
  })

  it('with NO handle it promises only the multitable home — the destination the parent really has', async () => {
    const root = mountPanel({ api: api() })
    await runSync(root)
    const link = root.querySelector('[data-testid="stock-prep-project-sync-open-multitable"]') as HTMLButtonElement
    expect(link.getAttribute('data-fill-target')).toBe('none')
    // 客户反馈 2026-10-21 9a: `/multitable` is the HOME page (新建 Base + template cards), not a workbench.
    expect(link.textContent).toContain('打开多维表首页')
    expect(link.textContent).not.toContain('工作台')
    expect(link.textContent).not.toContain('打开备料多维表')
  })

  it('9a: with NO handle a sentence beside the button says where it lands and that no template is to be chosen', async () => {
    const root = mountPanel({ api: api() })
    await runSync(root)
    const hint = root.querySelector('[data-testid="stock-prep-project-sync-no-sheet-link-hint"]') as HTMLElement
    expect(hint).not.toBeNull()
    expect(hint.textContent).toContain('多维表首页')
    expect(hint.textContent).toContain('由系统或管理员按固定模板建立')
    expect(hint.textContent).toContain('不用在首页选模板')
    expect(hint.textContent).toContain('不要在那里新建 Base')
    // Default mount = 项目工作台: it points at 项目备料, and never promises a re-pull makes a link.
    expect(hint.textContent).toContain('请到「项目列表」打开这个项目')
    expect(hint.textContent).not.toContain('再拉取一次')
    expect(hint.textContent).not.toContain('自动建')
    // It sits in the same next-step row as the button it explains.
    const link = root.querySelector('[data-testid="stock-prep-project-sync-open-multitable"]') as HTMLElement
    expect(hint.parentElement).toBe(link.parentElement)

    h.locale = 'en'
    app?.unmount()
    app = null
    container!.innerHTML = ''
    const en = mountPanel({ api: api() })
    await runSync(en)
    const enHint = en.querySelector('[data-testid="stock-prep-project-sync-no-sheet-link-hint"]') as HTMLElement
    expect(enHint.textContent).toContain('multitable home')
    expect(enHint.textContent).toContain('do not pick a template or create a Base')
  })

  it('round 1 (F1): mounted on 项目备料 the sentence points DOWN this page, not back to the page it is on', async () => {
    const root = mountPanel({ api: api(), noLinkHintContext: 'board' })
    await runSync(root)
    const hint = root.querySelector('[data-testid="stock-prep-project-sync-no-sheet-link-hint"]') as HTMLElement
    expect(hint.textContent).toContain('见本页下方另一个「打开多维表首页」按钮旁的说明')
    expect(hint.textContent).not.toContain('「项目备料」页')
    expect(hint.textContent).not.toContain('再拉取一次')
    expect(hint.textContent).toContain('不用在首页选模板')
  })

  it('9a: WITH a handle there is no such sentence — the button lands on the sheet itself', async () => {
    const root = mountPanel({ api: api(), fillTarget: { sheetId: 'sheet_x', viewId: 'view_x' } })
    await runSync(root)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-multitable"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-no-sheet-link-hint"]')).toBeNull()
  })
  it('uses Chinese totals and the current review state for a successful pull', async () => {
    const root = mountPanel({ api: api(), refreshStatus: 'change_pending_review' })
    await runSync(root)
    expect(root.querySelector('.sp-sync__verdict .sp-sync__token')?.textContent).toMatch(/成功 \d+ · 跳过 \d+ · 失败 0/)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-posture"]')?.textContent).toContain('变更待复核')
  })

  it.each([
    ['TABLE_ACTION_DRY_RUN_TOKEN_MISMATCH', '', '预览后，PLM 或备料表里的数据有了变化。这次没有写入，请重新拉取。'],
    ['TABLE_ACTION_DRY_RUN_TOKEN_INVALID', 'expired', '这次预览已失效，没有写入。请重新拉取。'],
  ])('explains the preview refusal %s', async (code, detailReason, message) => {
    const apply = vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(409, '/apply', { code, detailReason }))
    const root = mountPanel({ api: api({ apply }) })
    await runSync(root)
    expect(root.textContent).toContain(message)
  })

  // ---- P-04 --------------------------------------------------------------------------------
  it('P-04: the plan counts read as a sentence, with the zero clauses dropped', async () => {
    const root = mountPanel({ api: api() })
    await runSync(root)
    const counts = root.querySelector('[data-testid="stock-prep-project-sync-counts"]') as HTMLElement
    expect(counts.textContent).toContain('新增 3 行')
    expect(counts.textContent).toContain('更新 2 行')
    expect(counts.textContent).toContain('7 行已经是最新的')
    // inactive and manual_confirm were 0 — their clauses must not be printed at all.
    expect(counts.textContent).not.toContain('0 行')
  })

  // ---- P-02 --------------------------------------------------------------------------------
  it('P-02: a held plan renders as 待办 — no 失败 anywhere, and a route to the queue', async () => {
    const double = api({
      dryRun: vi.fn().mockResolvedValue({
        status: 'manual_confirm_required',
        canApply: true,
        dryRunToken: 'tok_held',
        counts: { add: 4, update: 0, skip: 0, inactive: 0, manual_confirm: 5 },
      }),
    })
    const onNavigateStage = vi.fn()
    const root = mountPanel({ api: double, onNavigateStage })
    await runSync(root)

    const verdict = root.querySelector('[data-testid="stock-prep-project-sync-verdict"]') as HTMLElement
    expect(verdict.getAttribute('data-verdict')).toBe('held')
    expect(verdict.textContent).toContain('还差一步')

    // A held plan is not a failure. Only the zero total can mention failure.
    const text = root.textContent || ''
    expect(text).not.toMatch(/失败(?! 0)/)
    expect(text).toContain('数据冲突确认')

    // The write step is a SKIP whose reason is rendered with the same weight as an OK line.
    const write = root.querySelector('[data-step="apply"]') as HTMLElement
    expect(write.getAttribute('data-status')).toBe('skip')
    expect(write.textContent).toContain('先不写入')

    // ...and the route out of it carries the pending count.
    const queue = root.querySelector('[data-testid="stock-prep-project-sync-open-queue"]') as HTMLButtonElement
    expect(queue).not.toBeNull()
    expect(queue.textContent).toContain('2') // reconcile's pending count
    queue.click()
    expect(onNavigateStage, 'the queue opens on the project that was pulled').toHaveBeenCalledWith('confirmation-queue', PROJECT_NO)

    expect(double.apply).not.toHaveBeenCalled()
  })

  // A held plan with nothing to answer: the old headline promised that a decision would finish it, and the button led
  // to an empty page.
  it.each([
    ['every row was already decided', { counts: { pending: 0, confirmed: 2 } }, '都已经定过了,不用再定', '要等源系统的数据改了再同步', false],
    ['no page takes the row', { counts: { pending: 0, confirmed: 0 }, evidence: { outOfScopeManualConfirm: { lineage_mismatch: 2 } } }, '没有页面能处理它们', '截图发给平台管理员', false],
    ['one waits and another has no page', { counts: { pending: 1, confirmed: 0 }, evidence: { outOfScopeManualConfirm: { lineage_mismatch: 1 } } }, '没有页面能处理它们', '只定那些还是写不进去', true],
    ['a renamed part waits beside a decided row', { counts: { pending: 0, confirmed: 1 }, evidence: { outOfScopeManualConfirm: { component_identity_conflict: 1 } } },
      '都已经定过了,不用再定', '另外还有 1 行在 PLM 里改了内容', false],
  ])('P-02: %s: says what holds the write, that nothing was written, and links only to a page with work on it', async (_label, reconciled, headline, next, linked) => {
    const double = api({
      dryRun: vi.fn().mockResolvedValue({
        status: 'manual_confirm_required', canApply: true, dryRunToken: 'tok_held', counts: { add: 4, update: 0, skip: 0, inactive: 0, manual_confirm: 2 },
      }),
      reconcile: vi.fn().mockResolvedValue(reconciled),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const verdict = root.querySelector('[data-testid="stock-prep-project-sync-verdict"]') as HTMLElement
    expect(verdict.getAttribute('data-verdict')).toBe('held')
    expect(verdict.textContent).toContain('这次什么都没有写入')
    expect(verdict.textContent).toContain(headline)
    expect(root.querySelector('[data-step="apply"]')?.textContent).toContain(next)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-counts"]')?.textContent).toContain(linked ? '2 行需要人工确认' : '2 行系统拿不准')
    expect(root.textContent).not.toContain('拿个主意')
    expect(root.textContent).not.toMatch(/失败(?! 0)/)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-queue"]') !== null).toBe(linked)
    expect(double.apply).not.toHaveBeenCalled()
  })

  // ---- P-03 --------------------------------------------------------------------------------
  it.each(['PERSIST_PLAN_TOO_LARGE', 'UNLISTED'])('P-03: a failed archive shows %s in technical details while the headline still says imported', async (code) => {
    const double = api({
      archive: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(500, '/mvp-persist', { code })),
    })
    const root = mountPanel({ api: double, projectNo: PROJECT_NO, canOpenProjectBatches: true })
    await runSync(root)

    const verdict = root.querySelector('[data-testid="stock-prep-project-sync-verdict"]') as HTMLElement
    expect(verdict.getAttribute('data-verdict')).toBe('imported')
    expect(verdict.textContent).toContain('导入完成')

    const archive = root.querySelector('[data-step="archive"]') as HTMLElement
    expect(archive.getAttribute('data-status')).toBe('fail')
    expect(archive.textContent).toContain('存档没成功')
    // ...and it says, in the same breath, that the import itself is fine.
    expect(archive.textContent).toContain('导入本身不受影响')
    // 客户反馈 2026-10-21 9b: and it no longer promises that a re-sync fixes what it cannot name.
    expect(archive.textContent).not.toContain('通常就补上了')
    const tech = root.querySelector('[data-testid="stock-prep-project-sync-tech"]') as HTMLElement
    expect(tech.textContent).toContain('BATCH_ARCHIVE_FAILED')
    const details = Array.from(tech.querySelectorAll('[data-testid="stock-prep-project-sync-step-detail"]')).map((el) => el.textContent)
    expect(details).toContain('status=500')
    expect(details).toContain(`code=${code}`)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-project-batches"]')).toBeNull()
  })

  it.each([null, 'ExternalSystemNotFoundError'])('9b: an archive 404 (%s) names the missing PLM source and keeps the status and available code', async (code) => {
    const double = api({
      archive: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(404, '/mvp-persist', { code })),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const verdict = root.querySelector('[data-testid="stock-prep-project-sync-verdict"]') as HTMLElement
    expect(verdict.getAttribute('data-verdict')).toBe('imported')
    const archive = root.querySelector('[data-step="archive"]') as HTMLElement
    expect(archive.getAttribute('data-status')).toBe('fail')
    expect(archive.textContent).toContain('没找到这个项目的 PLM 数据源')
    expect(archive.textContent).not.toContain('通常就补上了')
    const tech = root.querySelector('[data-testid="stock-prep-project-sync-tech"]') as HTMLElement
    expect(tech.textContent).toContain('BATCH_ARCHIVE_SOURCE_SYSTEM_NOT_FOUND')
    const details = Array.from(tech.querySelectorAll('[data-testid="stock-prep-project-sync-step-detail"]')).map((el) => el.textContent)
    expect(details).toContain('status=404')
    if (code) {
      expect(details).toContain(`code=${code}`)
      expect(archive.textContent).not.toContain('没有给错误码')
    } else {
      expect(details.some((text) => (text ?? '').startsWith('code='))).toBe(false)
    }
  })

  it('P-03: the archive being off for this deployment renders as a setting, not a fault', async () => {
    const double = api({
      archive: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(403, '/mvp-persist', { code: BATCH_ARCHIVE_DISABLED_CODE })),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const archive = root.querySelector('[data-step="archive"]') as HTMLElement
    expect(archive.getAttribute('data-status')).toBe('skip')
    expect(archive.textContent).toContain('这是设置,不是故障')
    expect((root.textContent || '')).not.toMatch(/失败(?! 0)/)
  })

  // ---- P-07: 客户反馈 2026-09-24 #2 (裁定见 PR #6074;后端诊断见 #6067) —————————————————————————
  // a dry-run failure names its ACTUAL cause instead of always printing the same "try again" line.
  // The OLD, always-the-same sentence — asserted absent for the two classes it used to wrongly cover.
  const OLD_GENERIC_PLAN_READ_FAILED_ZH = '没能连上取数,试算没有跑起来'

  it.each([
    ['zh-CN', '无法确认物料清单是否完整', '没有写入', '管理员'],
    ['en', 'verify the full BOM', 'No data was written', 'administrator'],
  ])('explains an incomplete page in %s on preview and stops before any write', async (locale, problem, outcome, next) => {
    h.locale = locale
    const double = api({
      dryRun: vi.fn().mockResolvedValue({
        status: 'failed', canApply: false, dryRunToken: null,
        counts: { add: 1, manual_confirm: 1 },
        evidence: { expansion: { errorTypes: ['missing_component', 'read_page_incomplete'], message: PLANTED_SECRET } },
      }),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const step = root.querySelector('[data-step="dry-run"]')
    expect(step?.getAttribute('data-status')).toBe('fail')
    for (const text of [problem, outcome, next]) expect(step?.textContent).toContain(text)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-plan-counts"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-counts"]')).toBeNull()
    expect(root.textContent).not.toContain(PLANTED_SECRET)
    expect(double.reconcile).not.toHaveBeenCalled()
    expect(double.apply).not.toHaveBeenCalled()
  })

  it('explains an incomplete page on a guarded preview', async () => {
    const double = api({
      dryRun: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(409, '/dry-run', {
        code: 'C6_FULL_BATCH_INCOMPLETE', detailReason: 'source_read_page_incomplete',
      })),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    expect(root.querySelector('[data-step="dry-run"]')?.textContent).toContain('无法确认物料清单是否完整')
    expect(double.apply).not.toHaveBeenCalled()
  })

  it('stops on an incomplete page while refreshing the confirmation queue', async () => {
    const double = api({
      dryRun: vi.fn().mockResolvedValue({
        status: 'manual_confirm_required', canApply: true, dryRunToken: 'tok_held', counts: { manual_confirm: 1 },
      }),
      reconcile: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(409, '/reconcile', {
        code: 'STOCK_PREP_READ_PAGE_INCOMPLETE', detailPartial: false,
      })),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    expect(root.querySelector('[data-step="confirm-queue"]')?.textContent).toContain('无法确认物料清单是否完整')
    expect(double.apply).not.toHaveBeenCalled()
    expect(double.archive).not.toHaveBeenCalled()
  })

  it('explains an incomplete page first detected when rechecking the write', async () => {
    const double = api({
      apply: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(409, '/apply', {
        code: 'STOCK_PREP_READ_PAGE_INCOMPLETE', detailPartial: false,
      })),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    expect(root.querySelector('[data-step="apply"]')?.textContent).toContain('无法确认物料清单是否完整')
    expect(double.archive).not.toHaveBeenCalled()
  })

  it('explains an incomplete page ahead of row errors in the background and never plans or applies', async () => {
    const double = api({
      dryRun: vi.fn().mockResolvedValue({ status: 'large_bom_bounded', canApply: false, dryRunToken: null }),
    })
    const jobApi = largeBomJobApi({
      runExpansion: vi.fn().mockResolvedValue({
        status: 'failed', authoritative: false, evidence: { errorTypes: ['missing_component', 'read_page_incomplete'] },
      }),
    })
    const root = mountPanel({ api: double, largeBomApi: jobApi })
    await runSync(root)
    await flushUi()
    const status = root.querySelector('[data-testid="stock-prep-large-bom-status"]')
    expect(status?.textContent).toContain('无法确认物料清单是否完整')
    expect(status?.textContent).toContain('管理员')
    expect(jobApi.planExpansion).not.toHaveBeenCalled()
    expect(jobApi.startApply).not.toHaveBeenCalled()
  })

  it('P-07: a CONNECTION_* dry-run refusal names the broken connection, not the generic retry line', async () => {
    const double = api({
      dryRun: vi.fn().mockRejectedValue(
        new StockPreparationProjectSyncCallError(500, '/dry-run', { code: 'CONNECTION_CANONICAL_UNAVAILABLE' }),
      ),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const plan = root.querySelector('[data-step="dry-run"]') as HTMLElement
    expect(plan.getAttribute('data-status')).toBe('fail')
    expect(plan.textContent).toContain('连接配置失效')
    expect(plan.textContent).not.toContain(OLD_GENERIC_PLAN_READ_FAILED_ZH)
    // The code stays visible in 技术详情 for whoever quotes it to an administrator.
    const tech = root.querySelector('[data-testid="stock-prep-project-sync-tech"]') as HTMLElement
    expect(tech.textContent).toContain('PLAN_READ_FAILED_CONNECTION')
    expect(tech.textContent).toContain('CONNECTION_CANONICAL_UNAVAILABLE')
  })

  it('P-07: a TARGET_SHEET_FOREIGN_PROJECT refusal names the other project, not the generic retry line', async () => {
    const double = api({
      dryRun: vi.fn().mockRejectedValue(
        new StockPreparationProjectSyncCallError(409, '/dry-run', { code: 'TARGET_SHEET_FOREIGN_PROJECT' }),
      ),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const plan = root.querySelector('[data-step="dry-run"]') as HTMLElement
    expect(plan.getAttribute('data-status')).toBe('fail')
    expect(plan.textContent).toContain('其他项目的有效数据')
    expect(plan.textContent).not.toContain(OLD_GENERIC_PLAN_READ_FAILED_ZH)
    const tech = root.querySelector('[data-testid="stock-prep-project-sync-tech"]') as HTMLElement
    expect(tech.textContent).toContain('PLAN_READ_FAILED_FOREIGN_PROJECT')
    expect(tech.textContent).toContain('TARGET_SHEET_FOREIGN_PROJECT')
  })

  it('explains a capacity refusal on interactive apply and skips the archive', async () => {
    const code = 'TABLE_ACTION_CAPACITY_EXCEEDED'
    const double = api({
      apply: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(422, '/apply', { code, detailPartial: false })),
    })
    const root = mountPanel({ api: double })
    await runSync(root)

    const step = root.querySelector('[data-step="apply"]')
    expect(step?.getAttribute('data-status')).toBe('fail')
    expect(step?.textContent).toContain('停用')
    expect(step?.textContent).toContain('无法完整读取')
    expect(step?.textContent).toContain('联系备料管理员')
    expect(step?.textContent).not.toContain(code)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-tech"]')?.textContent).toContain(code)
    expect(double.archive).not.toHaveBeenCalled()
  })

  it.each(['dry-run', 'apply'] as const)('explains existing batch splits when the %s step is blocked', async (blockedStep) => {
    const code = 'STOCK_PREP_SELECTED_APPEND_REVIEW_REQUIRED'
    const failure = new StockPreparationProjectSyncCallError(409, '/refresh', { code, detailPartial: false })
    const reject = vi.fn().mockRejectedValue(failure)
    const double = api(blockedStep === 'dry-run' ? { dryRun: reject } : { apply: reject })
    const root = mountPanel({ api: double, canOpenRefreshQueue: true })
    await runSync(root)

    const step = root.querySelector(`[data-step="${blockedStep}"]`)
    expect(step?.getAttribute('data-status')).toBe('fail')
    expect(step?.textContent).toContain('按批次拆分下发')
    expect(step?.textContent).toContain('与备料负责人核对已下发批次和数量')
    expect(root.textContent).not.toContain('去「物料变更确认」')

    const tech = root.querySelector('[data-testid="stock-prep-project-sync-tech"]')
    expect(tech?.textContent).toContain(code)
    expect(double.archive).not.toHaveBeenCalled()
    if (blockedStep === 'dry-run') expect(double.apply).not.toHaveBeenCalled()
  })

  it('P-07: a bare 403 on the plan is named as a permission refusal', async () => {
    const double = api({
      dryRun: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(403, '/dry-run', {})),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const plan = root.querySelector('[data-step="dry-run"]') as HTMLElement
    expect(plan.getAttribute('data-status')).toBe('fail')
    expect(plan.textContent).toContain('没有从 PLM 拉取')
  })

  it('P-07: a bare 401 on the plan is named as an expired session, not a permission refusal', async () => {
    const double = api({
      dryRun: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(401, '/dry-run', {})),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const plan = root.querySelector('[data-step="dry-run"]') as HTMLElement
    expect(plan.getAttribute('data-status')).toBe('fail')
    expect(plan.textContent).toContain('登录已过期')
    expect(plan.textContent).not.toContain('没有从 PLM 拉取')
    expect(plan.textContent).not.toContain(OLD_GENERIC_PLAN_READ_FAILED_ZH)
    const tech = root.querySelector('[data-testid="stock-prep-project-sync-tech"]') as HTMLElement
    expect(tech.textContent).toContain('PLAN_READ_UNAUTHENTICATED')
  })

  it('P-07: SOURCE_UNAVAILABLE keeps the original "try again shortly" sentence — this IS the transient case', async () => {
    const double = api({
      dryRun: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(503, '/dry-run', { code: 'SOURCE_UNAVAILABLE' })),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const plan = root.querySelector('[data-step="dry-run"]') as HTMLElement
    expect(plan.textContent).toContain(OLD_GENERIC_PLAN_READ_FAILED_ZH)
  })

  it('P-07: an unrecognized dry-run failure asks the operator to screenshot the technical details', async () => {
    const double = api({
      dryRun: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(400, '/dry-run', { code: 'SOME_OTHER_CODE' })),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const plan = root.querySelector('[data-step="dry-run"]') as HTMLElement
    expect(plan.textContent).toContain('截图')
    expect(plan.textContent).not.toContain(OLD_GENERIC_PLAN_READ_FAILED_ZH)
  })

  // ---- P-06: the partial-write headline tells the truth ------------------------------------
  it('P-06: a partial write counts the rows to check and keeps the sheet link', async () => {
    const double = api({
      apply: vi.fn().mockResolvedValue({
        status: 'partial',
        apply: { counts: { created: 2, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 1 } },
      }),
    })
    const root = mountPanel({ api: double })
    await runSync(root)

    const verdict = root.querySelector('[data-testid="stock-prep-project-sync-verdict"]') as HTMLElement
    // THE VERDICT AND THE HEADLINE, both pinned. Asserting only the step reason is what let the false
    // headline ship: the step said WRITE_PARTIAL while the sentence above it said nothing changed.
    expect(verdict.getAttribute('data-verdict')).toBe('partial')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-posture"]')?.textContent?.trim()).toBe('写入结果待核对')
    expect(verdict.textContent).toContain('部分行已确认写入')
    expect(verdict.textContent).not.toContain('数据没有变化')
    expect(verdict.textContent).not.toContain('没有导入成功')

    const count = root.querySelector('[data-testid="stock-prep-project-sync-verdict-count"]') as HTMLElement
    expect(count).not.toBeNull()
    expect(count.textContent).toContain('1 行写入结果待核对')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-created-count"]')?.textContent).toContain('已确认新增 2\u00a0行')
    expect(root.textContent).not.toMatch(/没写进去|没写成|没有写成/)

    // The rows ARE in the sheet, so the way to look at them must be on screen.
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-multitable"]')).not.toBeNull()
  })

  it('asks for a sheet check when the writer reported only failed rows', async () => {
    const double = api({
      apply: vi.fn().mockResolvedValue({
        status: 'failed',
        apply: { counts: { created: 0, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 2 } },
      }),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const verdict = root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')
    expect(verdict?.textContent).toContain('未能确认写入结果')
    expect(verdict?.textContent).toContain('请先核对备料表')
    expect(verdict?.textContent).toContain('失败 1')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-created-count"]')?.textContent).toContain('已确认新增 0\u00a0行')
    expect(root.textContent).not.toMatch(/数据没有变化|这次没有写入数据/)
    expect(double.archive).not.toHaveBeenCalled()
  })

  it('P-06: a genuinely blocked run keeps the "nothing changed" headline and hides the sheet link', async () => {
    const double = api({
      apply: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(500, '/apply')),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const verdict = root.querySelector('[data-testid="stock-prep-project-sync-verdict"]') as HTMLElement
    expect(verdict.getAttribute('data-verdict')).toBe('blocked')
    expect(verdict.textContent).toContain('数据没有变化')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-multitable"]')).toBeNull()
  })

  it('P-06: an archive whose outcome the server did not state makes no claim about it', async () => {
    const double = api({ archive: vi.fn().mockResolvedValue({ status: 'created' }) })
    const onNavigateStage = vi.fn()
    const root = mountPanel({ api: double, canOpenProjectBatches: false, onNavigateStage })
    await runSync(root)
    const archive = root.querySelector('[data-step="archive"]') as HTMLElement
    expect(archive.getAttribute('data-status')).toBe('ok')
    // No positive claim in either direction.
    expect(archive.textContent).not.toContain('之前已经存过了')
    expect(archive.textContent).toContain('没说清')
    // The next step names a page that exists: this draft removes the old snapshot page.
    expect(archive.querySelector('[data-testid="stock-prep-project-sync-step-next"]')?.textContent?.trim())
      .toBe('导入本身不受影响。「按批次查看」里没列出,不代表没有存。')
    expect(archive.textContent).not.toContain('BOM 快照批次与差异')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-project-batches"]')).toBeNull()
    // Nothing here leads to the older snapshot page: no button, under any test id or label.
    expect([...root.querySelectorAll('.sp-sync__next button')].map((button) => button.textContent?.trim()))
      .toEqual(['打开多维表首页'])
    expect(onNavigateStage).not.toHaveBeenCalled()
  })

  it('P-06: a kept archive without a 按批次查看 button says where the batches are, not the retired page', async () => {
    const double = api({ archive: vi.fn().mockResolvedValue({ status: 'created', persisted: true }) })
    const root = mountPanel({ api: double, canOpenProjectBatches: false })
    await runSync(root)
    const archive = root.querySelector('[data-step="archive"]') as HTMLElement
    expect(archive.textContent).toContain('已经存了一份')
    expect(archive.querySelector('[data-testid="stock-prep-project-sync-step-next"]')?.textContent?.trim())
      .toBe('项目表启用后，有拉取权限的账号可在「项目备料」点「按批次查看」。这里只列当前项目表已登记的接收批次，可能少于归档快照。')
    expect(root.textContent).not.toContain('BOM 快照批次与差异')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-project-batches"]')).toBeNull()
  })

  // ---- L-BOM: the audit's second dead-end ---------------------------------------------------
  it.each([true, false])('waits for a row-count confirmation on a recreated shared project with a large BOM (write=%s)', async write => {
    const deletionId = 'fed811eb-3e31-46dc-973b-f6871557eb07'
    const targetApi: StockPreparationProjectTargetApi = {
      get: vi.fn().mockRejectedValue(new StockPreparationProjectTargetCallError(404, 'target', { code: 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED' })),
      create: vi.fn(), list: vi.fn(),
      sharedRecreation: vi.fn().mockResolvedValueOnce({ status: 'deleted', deletionId }).mockResolvedValueOnce({ status: 'ready', deletionId }),
    }
    const double = api({ dryRun: vi.fn()
      .mockRejectedValueOnce(new StockPreparationProjectSyncCallError(409, 'dry-run', { code: 'STOCK_PREPARATION_PROJECT_ABSENT' }))
      .mockResolvedValue({ status: 'large_bom_bounded', canApply: false, counts: {} }) })
    const largeBomApi = largeBomJobApi()
    const root = mountPanel({ api: double, targetApi, largeBomApi, largeBomPollWait: async () => {} })
    const button = (id: string) => root.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)!
    await runSync(root)
    expect(document.activeElement, 'a question asked right after the press leaves the page where it is').not.toBe(button('stock-prep-project-sync-target-prompt'))
    button('stock-prep-shared-recreate').click()
    await vi.waitFor(() => expect(button('stock-prep-project-sync-target-prompt-preview')?.textContent).toContain('50 行'))
    await vi.waitFor(() => expect(document.activeElement).toBe(button('stock-prep-project-sync-target-prompt')))
    expect(button('stock-prep-large-bom-status').textContent).toContain('正在等您确认')
    expect(largeBomApi.startApply).not.toHaveBeenCalled()
    button(write ? 'stock-prep-project-sync-target-prompt-confirm' : 'stock-prep-project-sync-target-prompt-cancel').click()
    await vi.waitFor(() => expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]')?.getAttribute('data-phase')).toBe(write ? 'done' : 'write_declined'))
    expect(largeBomApi.startApply).toHaveBeenCalledTimes(write ? 1 : 0)
  })

  // 「几条都留着」 in the background channel: every way a run reaches it asks with the numbers and writes only on a yes.
  describe('L-BOM kept duplicates', () => {
    const prompt = 'stock-prep-project-sync-target-prompt'
    const q = (root: HTMLElement, id: string) => root.querySelector<HTMLButtonElement>(`[data-testid="${id}"]`)
    const phase = (root: HTMLElement) => q(root, 'stock-prep-large-bom-pull')?.getAttribute('data-phase')
    const bounded = () => api({ dryRun: vi.fn().mockResolvedValue({ status: 'large_bom_bounded', canApply: false, dryRunToken: null, counts: {} }) })
    const keptJobs = () => largeBomJobApi({ planExpansion: vi.fn().mockResolvedValue({
      jobId: 'large-bom-expansion-panel-1', status: 'completed', authoritative: true,
      evidence: { plan: { counts: { add: 40, update: 10, skip: 0, inactive: 0, manual_confirm: 0 }, duplicateExpandedKeyResolution: { resolvedGroupCount: 2, resolvedRowCount: 5 } } },
    }) })
    const target = (status: 'absent' | 'active'): StockPreparationProjectTargetApi => ({
      get: vi.fn().mockResolvedValue({ status, sheetId: status === 'active' ? 'sheet_syn' : null, viewId: null, todoViewId: null, rowCount: 9, activeRowCount: 9, rowCountBounded: false,
        lastPulledAt: null, lastPullOutcome: null, archivedAt: null, may: { create: status === 'absent', archive: false, restore: false } }),
      create: vi.fn().mockResolvedValue({ status: 'active', created: true, sheetId: 'sheet_syn', viewId: null, todoViewId: null }), list: vi.fn(),
    } as unknown as StockPreparationProjectTargetApi)

    const ENTRIES: Array<[string, StockPreparationProjectTargetApi | null]> = [
      ['the shared sheet, which asks nothing else', null], ['a new project', target('absent')], ['a project pulled again', target('active')],
    ]
    const walk = async (targetApi: StockPreparationProjectTargetApi | null, largeBomApi: StockPreparationLargeBomJobApi) => {
      const root = mountPanel({ api: bounded(), targetApi, largeBomApi, largeBomPollWait: async () => {} })
      await runSync(root)
      await flushUi(12)
      if (q(root, prompt)?.dataset.prompt === 'repull') {
        q(root, prompt + '-confirm')!.click()
        await flushUi(12)
      }
      return root
    }

    it.each(ENTRIES.flatMap(([label, targetApi]) => [true, false].map((write) => [label, write, targetApi] as const)))(
      '%s: the note says groups, rows and project first; only a yes starts the write (write=%s)', async (_label, write, targetApi) => {
        vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 0, 1, 14, 32) })
        onTestFinished(() => { vi.useRealTimers() })
        const jobApi = keptJobs()
        const root = await walk(targetApi, jobApi)
        expect(q(root, prompt)?.dataset.prompt).toBe('write')
        // It comes minutes into the run: the page brings the person to the box (not to a button), and the line below says
        // that it waits for them, in the words of the two buttons.
        expect(document.activeElement).toBe(q(root, prompt))
        expect(phase(root)).toBe('awaiting_answer')
        expect(q(root, prompt)?.textContent).toContain('数据读取于 14:32')
        const line = q(root, 'stock-prep-large-bom-status')?.textContent
        expect(line).toContain(`「${q(root, prompt + '-confirm')?.textContent}」或「${q(root, prompt + '-cancel')?.textContent}」`)
        expect(line).not.toContain('正在核对')
        const note = q(root, prompt + '-kept-duplicates')?.textContent
        expect(note).toContain(`有 2 组物料是按「几条都留着」写入的,共 5 行,会写进项目 ${PROJECT_NO} 的备料表。`)
        expect(note).toContain('缺少行号时，系统会按数量等信息匹配旧行')
        expect(note).toContain('请先核对已填内容对应哪一行')
        expect(note).toContain('拿不准就点「先不写」')
        expect(jobApi.startApply).not.toHaveBeenCalled()
        vi.setSystemTime(new Date(2026, 0, 1, 15, 7))
        q(root, prompt + (write ? '-confirm' : '-cancel'))!.click()
        await flushUi(12)
        expect(vi.mocked(jobApi.startApply).mock.calls).toEqual(write ? [['large-bom-expansion-panel-1', { acceptDuplicateResolution: true }]] : [])
        expect(phase(root)).toBe(write ? 'done' : 'write_declined')
        if (write) expect(q(root, 'stock-prep-large-bom-status')?.textContent, 'when it was read, not when it was written').toContain('数据读取于 14:32')
        expect(q(root, prompt)).toBeNull()
      })

    it('a yes given while the note is not on screen starts nothing', async () => {
      const jobApi = keptJobs()
      const root = await walk(null, jobApi)
      q(root, prompt + '-kept-duplicates')!.remove()
      q(root, prompt + '-confirm')!.click()
      await flushUi(12)
      expect(jobApi.startApply).not.toHaveBeenCalled()
      expect(phase(root)).toBe('failed')
    })

    it.each([true, false])('parts renamed in PLM are asked about in the same box, and only a yes starts the write (write=%s)', async (write) => {
      const jobApi = largeBomJobApi({ planExpansion: vi.fn().mockResolvedValue({
        jobId: 'large-bom-expansion-panel-1', status: 'completed', authoritative: true,
        evidence: { plan: { counts: { add: 40, update: 10, skip: 0, inactive: 0, manual_confirm: 2 }, identityChanges: { rowCount: 2, changedFieldCounts: { material: 2 }, onlyHolds: true } } },
      }) })
      const root = await walk(null, jobApi)
      expect(phase(root)).toBe('awaiting_answer')
      expect(q(root, prompt + '-preview')?.textContent).toContain('更新 12')
      expect(q(root, prompt + '-identity-changes')?.textContent).toContain('有 2 行在 PLM 里改了材料。')
      expect(jobApi.startApply).not.toHaveBeenCalled()
      q(root, prompt + (write ? '-confirm' : '-cancel'))!.click()
      await flushUi(12)
      expect(vi.mocked(jobApi.startApply).mock.calls).toEqual(write ? [['large-bom-expansion-panel-1', { acceptIdentityUpdates: true }]] : [])
      expect(phase(root)).toBe(write ? 'done' : 'write_declined')
    })

    it.each([true, false])('old rows that nobody can pair are asked about in the same box, and only a yes starts the write (write=%s)', async (write) => {
      const jobApi = largeBomJobApi({ planExpansion: vi.fn().mockResolvedValue({
        jobId: 'large-bom-expansion-panel-1', status: 'completed', authoritative: true,
        evidence: { plan: { counts: { add: 40, update: 10, skip: 0, inactive: 0, manual_confirm: 3 }, identityChanges: { rowCount: 0, changedFieldCounts: {}, replacedRowCount: 2, replacedLineCount: 1, onlyHolds: true } } },
      }) })
      const root = await walk(null, jobApi)
      expect(phase(root)).toBe('awaiting_answer')
      expect(q(root, prompt + '-preview')?.textContent).toContain('新增 41、更新 10、标成无效 2')
      expect(q(root, prompt + '-identity-changes')?.textContent).toContain('系统分不清表里的 2 行现在对应 PLM 的哪一行')
      expect(jobApi.startApply).not.toHaveBeenCalled()
      q(root, prompt + (write ? '-confirm' : '-cancel'))!.click()
      await flushUi(12)
      expect(vi.mocked(jobApi.startApply).mock.calls).toEqual(write ? [['large-bom-expansion-panel-1', { acceptIdentityUpdates: true, replacedRowCount: 2 }]] : [])
      expect(phase(root)).toBe(write ? 'done' : 'write_declined')
    })

    it('without kept rows a pull into the shared sheet still asks nothing and starts as before', async () => {
      const jobApi = largeBomJobApi()
      const root = await walk(null, jobApi)
      expect(q(root, prompt)).toBeNull()
      expect(vi.mocked(jobApi.startApply).mock.calls).toEqual([['large-bom-expansion-panel-1']])
      expect(phase(root)).toBe('done')
    })
  })

  it('L-BOM: a large_bom_bounded plan mounts the background channel, which drives itself to done', async () => {
    const jobApi = largeBomJobApi()
    const double = api({
      dryRun: vi.fn().mockResolvedValue({
        status: 'large_bom_bounded',
        canApply: false,
        dryRunToken: null,
        counts: { add: 1, manual_confirm: 3 },
      }),
    })
    const onOpenMultitable = vi.fn()
    const root = mountPanel({
      api: double,
      largeBomApi: jobApi,
      largeBomPollWait: vi.fn().mockResolvedValue(undefined),
      onOpenMultitable,
    })
    await runSync(root)

    // The SKIP still renders exactly as before — this fix adds a surface, it does not hide the SKIP.
    const planStep = root.querySelector('[data-step="dry-run"]') as HTMLElement
    expect(planStep.getAttribute('data-status')).toBe('skip')
    expect(planStep.textContent).toContain('太大')
    // The small-BOM apply/archive steps never ran — the plan stopped before them.
    expect(double.apply).not.toHaveBeenCalled()

    // That run's own verdict (没有导入成功), state and counts are about the cut-short preview, not about the project.
    for (const id of ['verdict', 'counts', 'target-rows']) {
      expect(root.querySelector(`[data-testid="stock-prep-project-sync-${id}"]`), id).toBeNull()
    }
    expect(root.textContent).not.toContain('没有导入成功')

    // The background channel is now visible and already driving itself (it starts on its own mount).
    const largeBom = root.querySelector('[data-testid="stock-prep-large-bom-pull"]') as HTMLElement
    expect(largeBom).not.toBeNull()
    expect(jobApi.startExpansion).toHaveBeenCalledWith(PROJECT_NO)

    await flushUi()
    expect(largeBom.getAttribute('data-phase')).toBe('done')
    // It asks about its rows itself, so there is nothing to decide in 「数据冲突确认」.
    expect(root.querySelector('[data-testid="stock-prep-project-sync-open-queue"]')).toBeNull()
    // And the preview that was cut short says nothing about the project: it would now read 「还没拉过」.
    for (const line of ['verdict', 'posture', 'counts', 'target-rows']) {
      expect(root.querySelector(`[data-testid="stock-prep-project-sync-${line}"]`), line).toBeNull()
    }

    // Its deep link is wired to the SAME parent event the small-BOM path's own link uses.
    const link = root.querySelector('[data-testid="stock-prep-large-bom-open-multitable"]') as HTMLButtonElement
    expect(link).not.toBeNull()
    link.click()
    expect(onOpenMultitable).toHaveBeenCalledTimes(1)
  })

  it('round 1 (F1): the background channel inherits the panel\'s mount context for its no-link sentence', async () => {
    const double = api({
      dryRun: vi.fn().mockResolvedValue({ status: 'large_bom_bounded', canApply: false, dryRunToken: null, counts: {} }),
    })
    const root = mountPanel({
      api: double,
      largeBomApi: largeBomJobApi(),
      largeBomPollWait: vi.fn().mockResolvedValue(undefined),
      noLinkHintContext: 'board',
    })
    await runSync(root)
    await flushUi()
    const hint = root.querySelector('[data-testid="stock-prep-large-bom-no-sheet-link-hint"]') as HTMLElement
    expect(hint).not.toBeNull()
    expect(hint.textContent).toContain('见本页下方另一个「打开多维表首页」按钮旁的说明')
    expect(hint.textContent).not.toContain('「项目备料」页')
  })

  it('L-BOM: an ordinary (non-large-BOM) run never mounts the background channel', async () => {
    const root = mountPanel({ api: api(), largeBomApi: largeBomJobApi() })
    await runSync(root)
    expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]')).toBeNull()
  })

  // ---- P-05 --------------------------------------------------------------------------------
  it('P-05: no business value from a response reaches the DOM; the typed number does', async () => {
    const root = mountPanel({ api: api() })
    await runSync(root)
    const text = root.textContent || ''
    for (const forbidden of [PLANTED_DRAWING, PLANTED_NAME, PLANTED_SECRET, 'secret', 'tok_abc']) {
      expect(text).not.toContain(forbidden)
    }
    // The operator's own input is still in their own field.
    const input = root.querySelector('[data-testid="stock-prep-project-sync-project-no"]') as HTMLInputElement
    expect(input.value).toBe(PROJECT_NO)
  })

  it('refuses to run on an empty project number', async () => {
    const double = api()
    const root = mountPanel({ api: double })
    const button = root.querySelector('[data-testid="stock-prep-project-sync-run"]') as HTMLButtonElement
    expect(button.disabled).toBe(true)
    button.click()
    await flushUi()
    expect(double.dryRun).not.toHaveBeenCalled()
  })

  it('renders the four steps as pending before any run', () => {
    const root = mountPanel({ api: api() })
    const steps = root.querySelectorAll('[data-testid="stock-prep-project-sync-step"]')
    expect(steps.length).toBe(4)
    for (const step of steps) expect((step as HTMLElement).getAttribute('data-status')).toBe('pending')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')).toBeNull()
  })

  it('arming from a row 刷新 explains why the number has to be typed and focuses the field', async () => {
    const root = mountPanel({ api: api(), armedAt: 0 })
    expect(root.querySelector('[data-testid="stock-prep-project-sync-armed"]')).toBeNull()

    app!.unmount()
    app = createApp(StockPreparationProjectSyncPanel as Component, { api: api(), armedAt: 1 })
    // Mounting with a non-zero armedAt must NOT arm — only a CHANGE does, so a re-render cannot
    // spontaneously grab focus from wherever the operator is.
    app.mount(container!)
    await flushUi()
    expect(container!.querySelector('[data-testid="stock-prep-project-sync-armed"]')).toBeNull()
  })

  it('is bilingual: the English side renders the same steps and verdict', async () => {
    h.locale = 'en'
    const root = mountPanel({ api: api() })
    await runSync(root)
    const verdict = root.querySelector('[data-testid="stock-prep-project-sync-verdict"]') as HTMLElement
    expect(verdict.textContent).toContain('Imported')
    expect(verdict.textContent).toMatch(/OK \d+ · SKIP \d+ · FAIL 0/)
    expect((root.textContent || '')).toContain('rows added')
  })

  it('keeps the raw outcome code in the technical disclosure for an implementer to grep', async () => {
    const root = mountPanel({ api: api() })
    await runSync(root)
    const tech = root.querySelector('[data-testid="stock-prep-project-sync-tech"]') as HTMLElement
    expect(tech).not.toBeNull()
    expect(tech.textContent).toContain('IMPORTED')
    expect(tech.textContent).toContain('mvp-persist')
    // The disclosure is a real <details> that is CLOSED by default: plain language first.
    expect(tech.tagName.toLowerCase()).toBe('details')
    expect(tech.getAttribute('data-open')).toBe('false')
  })

  // ---- R67 ④ — 试算 through the background job lane -------------------------------------------
  //
  // The run's dry-run step enqueues and polls (projectSync.ts; its wire half is pinned in
  // StockPreparationProjectSync.spec.ts). What the PANEL owns: the progress line with the time taken,
  // stopping the poll when it goes away (the job keeps running server-side), and showing a trial that
  // is still running when it comes back — without ever starting one on its own.

  it('R67-P1: while the background trial runs the panel says so with the elapsed time; the result then renders as before', async () => {
    let finish: (plan: unknown) => void = () => {}
    const double = api({
      dryRun: vi.fn().mockImplementation((_projectNo: string, options?: StockPreparationDryRunOptions) => {
        options?.onProgress?.({ elapsedMs: 83_000, attached: false })
        return new Promise((resolve) => { finish = resolve })
      }),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const line = root.querySelector('[data-testid="stock-prep-project-sync-dry-run-progress"]') as HTMLElement
    expect(line).not.toBeNull()
    expect(line.getAttribute('data-dry-run-progress')).toBe('run')
    expect(line.textContent).toContain('1:23')
    expect(line.textContent).toContain('后台试算')
    finish({ status: 'ready', canApply: true, dryRunToken: 'tok_abc', counts: { add: 3, update: 2, skip: 7, inactive: 0, manual_confirm: 0 } })
    await flushUi(12)
    expect(root.querySelector('[data-testid="stock-prep-project-sync-dry-run-progress"]')).toBeNull()
    expect((root.querySelector('[data-testid="stock-prep-project-sync-verdict"]') as HTMLElement).dataset.verdict).toBe('imported')
    expect(double.apply).toHaveBeenCalledWith(PROJECT_NO, 'tok_abc')
  })

  it('R67-P1 (en): the progress line is bilingual and says leaving does not stop it', async () => {
    h.locale = 'en'
    const double = api({
      dryRun: vi.fn().mockImplementation((_projectNo: string, options?: StockPreparationDryRunOptions) => {
        options?.onProgress?.({ elapsedMs: 5_000, attached: true })
        return new Promise(() => {})
      }),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    const line = root.querySelector('[data-testid="stock-prep-project-sync-dry-run-progress"]') as HTMLElement
    expect(line.getAttribute('data-dry-run-progress')).toBe('attached')
    expect(line.textContent).toContain('0:05')
    expect(line.textContent).toContain('leaving this page does not stop it')
  })

  it('R67-P2: unmounting stops the poll (the signal handed to the dry run is aborted); the job is left running', async () => {
    let seen: AbortSignal | undefined
    const double = api({
      dryRun: vi.fn().mockImplementation((_projectNo: string, options?: StockPreparationDryRunOptions) => {
        seen = options?.signal
        return new Promise(() => {})
      }),
    })
    const root = mountPanel({ api: double })
    await runSync(root)
    expect(seen).toBeDefined()
    expect(seen!.aborted).toBe(false)
    app!.unmount()
    app = null
    expect(seen!.aborted).toBe(true)
  })

  it('R67-P3: re-attach — mounted on a project whose trial is still running, it shows it, polls until it ends, and never starts a run', async () => {
    const statuses = [
      { status: 'running' as const, elapsedMs: 61_000 },
      { status: 'running' as const, elapsedMs: 63_000 },
      { status: 'succeeded' as const, elapsedMs: 64_000 },
    ]
    let release: () => void = () => {}
    const waits: number[] = []
    const dryRunPollWait = vi.fn((ms: number) => {
      waits.push(ms)
      return new Promise<void>((resolve) => { release = resolve })
    })
    const double = api({ dryRunJobStatus: vi.fn().mockImplementation(async () => statuses.shift() ?? null) })
    const root = mountPanel({ api: double, projectNo: PROJECT_NO, dryRunPollWait })
    await flushUi()
    let line = root.querySelector('[data-testid="stock-prep-project-sync-dry-run-progress"]') as HTMLElement
    expect(line).not.toBeNull()
    expect(line.getAttribute('data-dry-run-progress')).toBe('resumed')
    expect(line.textContent).toContain('1:01')
    expect(double.dryRunJobStatus).toHaveBeenCalledWith(PROJECT_NO)
    release()
    await flushUi()
    line = root.querySelector('[data-testid="stock-prep-project-sync-dry-run-progress"]') as HTMLElement
    expect(line.textContent).toContain('1:03')
    release()
    await flushUi()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-dry-run-progress"]')).toBeNull()
    expect(waits).toEqual([2000, 2000])
    expect(double.dryRun).not.toHaveBeenCalled()
    expect(double.apply).not.toHaveBeenCalled()
  })

  it('R67-P3b: unmounting while re-attached stops polling the status', async () => {
    let release: () => void = () => {}
    const dryRunPollWait = vi.fn(() => new Promise<void>((resolve) => { release = resolve }))
    const double = api({ dryRunJobStatus: vi.fn().mockResolvedValue({ status: 'running', elapsedMs: 1_000 }) })
    mountPanel({ api: double, projectNo: PROJECT_NO, dryRunPollWait })
    await flushUi()
    expect(double.dryRunJobStatus).toHaveBeenCalledTimes(1)
    app!.unmount()
    app = null
    release()
    await flushUi()
    expect(double.dryRunJobStatus).toHaveBeenCalledTimes(1)
  })

  it('R67-P4: someone else\'s trial of the project is running — the step says to wait, not 「稍后再试」 for a broken source', async () => {
    const root = mountPanel({
      api: api({
        dryRun: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(409, '/dry-run-jobs', { code: 'STOCK_PREPARATION_DRY_RUN_JOB_IN_PROGRESS' })),
      }),
    })
    await runSync(root)
    const plan = root.querySelector('[data-step="dry-run"]') as HTMLElement
    expect(plan.textContent).toContain('另一位同事')
    expect(plan.textContent).not.toContain('没能连上取数')
    const tech = root.querySelector('[data-testid="stock-prep-project-sync-tech"]') as HTMLElement
    expect(tech.textContent).toContain('PLAN_DRY_RUN_BUSY')
  })

  // ---- SYNC-STRADDLE (#6591 review, follow-up O2) ------------------------------------------
  // The project board keeps this panel mounted across a project switch and only moves its `projectNo`
  // prop, so a run started on project A can land while project B is open. Its writes are A's and stay
  // (the double's apply/archive still run); what must not happen is A's verdict / steps rendering on
  // B's board, or `synced(report-of-A)` driving B's 「下一步」 bar. Synthetic values only.
  describe('SYNC-STRADDLE — a run renders only on the board it was started for', () => {
    const PROJECT_A = 'SYN-PROJ-A'
    const PROJECT_B = 'SYN-PROJ-B'
    const SCOPE = { tenantId: 'tenant-syn', workspaceId: 'workspace-syn' }
    const PLAN = { status: 'ready', canApply: true, dryRunToken: 'tok_syn', counts: { add: 3, update: 0, skip: 0, inactive: 0, manual_confirm: 0 } }
    const APPLIED = { status: 'succeeded', apply: { counts: { created: 3, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 } } }

    beforeEach(() => {
      localStorage.setItem('auth_token', 'synthetic-session-a')
    })
    afterEach(() => {
      localStorage.removeItem('auth_token')
    })

    function held<T>(value: T): { fn: ReturnType<typeof vi.fn>; release: () => void } {
      const releases: Array<() => void> = []
      const fn = vi.fn().mockImplementation(() => new Promise<T>((done) => { releases.push(() => done(value)) }))
      return { fn, release: () => { for (const release of releases.splice(0)) release() } }
    }

    function mountOnBoard(props: Record<string, unknown>) {
      const board = reactive({ projectNo: PROJECT_A, scope: { ...SCOPE } })
      const onSynced = vi.fn()
      const onProjectTargetChanged = vi.fn()
      const Board = defineComponent({
        setup: () => () => vueH(StockPreparationProjectSyncPanel as Component, {
          ...props,
          projectNo: board.projectNo,
          scope: board.scope,
          onSynced,
          onProjectTargetChanged,
        }),
      })
      app = createApp(Board)
      app.mount(container!)
      return { root: container!, board, onSynced, onProjectTargetChanged }
    }

    const verdictOf = (root: HTMLElement) => root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')?.getAttribute('data-verdict') ?? null
    const stepStatuses = (root: HTMLElement) => Array.from(root.querySelectorAll('[data-testid="stock-prep-project-sync-step"]')).map((step) => step.getAttribute('data-status'))
    const press = async (root: HTMLElement, id: string) => {
      const button = root.querySelector(`[data-testid="${id}"]`) as HTMLButtonElement | null
      expect(button, `${id} must render`).not.toBeNull()
      button!.click()
      await flushUi(12)
    }

    /** Press 同步 on A; the plan lands (its step is painted), the write is held mid-flight. */
    async function runOnAHeldAtApply() {
      const apply = held(APPLIED)
      const double = api({ dryRun: vi.fn().mockResolvedValue(PLAN), apply: apply.fn as never })
      const mounted = mountOnBoard({ api: double })
      await flushUi()
      await press(mounted.root, 'stock-prep-project-sync-run')
      expect(double.dryRun).toHaveBeenCalledTimes(1)
      expect((double.dryRun as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(PROJECT_A)
      expect(double.apply).toHaveBeenCalledTimes(1)
      expect(stepStatuses(mounted.root)[0], 'the plan step of the run on A is painted').not.toBe('pending')
      return { ...mounted, double, releaseApply: apply.release }
    }

    it('control: an undisturbed run renders its verdict and tells the board once', async () => {
      const { root, onSynced, releaseApply, double } = await runOnAHeldAtApply()
      releaseApply()
      await flushUi(12)
      expect(verdictOf(root)).toBe('imported')
      expect(onSynced).toHaveBeenCalledTimes(1)
      expect(onSynced.mock.calls[0][0]?.verdict).toBe('imported')
      expect(double.archive).toHaveBeenCalledTimes(1)
    })

    it.each([
      ['the board opened another project', true, (board: { projectNo: string }) => { board.projectNo = PROJECT_B }],
      ['the scope moved', true, (board: { scope: { tenantId: string; workspaceId: string } }) => { board.scope = { ...SCOPE, workspaceId: 'workspace-syn-other' } }],
      ['another principal took the session', true, () => {
        localStorage.setItem('auth_token', 'synthetic-session-other')
        notifyAuthPrincipalChange()
      }],
      ['another tab replaced the session (no notification)', false, () => { localStorage.setItem('auth_token', 'synthetic-session-other-tab') }],
    ] as Array<[string, boolean, (board: any) => void]>)('a run that lands after %s writes, but renders nothing and tells the board nothing', async (_label, notified, change) => {
      const { root, board, onSynced, onProjectTargetChanged, releaseApply, double } = await runOnAHeldAtApply()
      change(board)
      await flushUi()
      if (notified) {
        expect(stepStatuses(root), 'what the panel showed of the run on A is cleared on the switch').toEqual(['pending', 'pending', 'pending', 'pending'])
      }
      releaseApply()
      await flushUi(12)
      // The run itself completed: its write and its archive went through for A.
      expect(double.apply).toHaveBeenCalledTimes(1)
      expect(double.archive).toHaveBeenCalledTimes(1)
      expect((double.archive as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(PROJECT_A)
      // …and nothing of it renders on the board that is open now, or reaches that board.
      expect(verdictOf(root)).toBeNull()
      expect(stepStatuses(root)).toEqual(['pending', 'pending', 'pending', 'pending'])
      expect(onSynced).not.toHaveBeenCalled()
      expect(onProjectTargetChanged).not.toHaveBeenCalled()
      expect((root.querySelector('[data-testid="stock-prep-project-sync-run"]') as HTMLButtonElement).textContent).not.toContain('正在拉取')
    })

    it('a step of the run on A that lands while B is open is not painted there, even before the run ends', async () => {
      const apply = held(APPLIED)
      const archive = held({ status: 'created', persisted: true, created: { batch: 1, lines: 3, run: 1 } })
      const double = api({ dryRun: vi.fn().mockResolvedValue(PLAN), apply: apply.fn as never, archive: archive.fn as never })
      const { root, board, onSynced } = mountOnBoard({ api: double })
      await flushUi()
      await press(root, 'stock-prep-project-sync-run')
      board.projectNo = PROJECT_B
      await flushUi()
      apply.release()
      await flushUi(12)
      expect(double.archive).toHaveBeenCalledTimes(1)
      expect(stepStatuses(root), 'A\'s apply step stays off B\'s board while A\'s archive is still running').toEqual(['pending', 'pending', 'pending', 'pending'])
      archive.release()
      await flushUi(12)
      expect(stepStatuses(root)).toEqual(['pending', 'pending', 'pending', 'pending'])
      expect(verdictOf(root)).toBeNull()
      expect(onSynced).not.toHaveBeenCalled()
    })

    it('back on A after a dropped run: A pulls again normally and renders its own verdict', async () => {
      const { root, board, onSynced, releaseApply, double } = await runOnAHeldAtApply()
      board.projectNo = PROJECT_B
      await flushUi()
      releaseApply()
      await flushUi(12)
      board.projectNo = PROJECT_A
      await flushUi()
      expect(verdictOf(root)).toBeNull()
      ;(double.apply as ReturnType<typeof vi.fn>).mockResolvedValue(APPLIED)
      await press(root, 'stock-prep-project-sync-run')
      expect(verdictOf(root)).toBe('imported')
      expect(onSynced).toHaveBeenCalledTimes(1)
      expect(onSynced.mock.calls[0][0]?.verdict).toBe('imported')
    })

    it('a FINISHED run on A does not leave its verdict on B\'s board', async () => {
      const { root, board, onSynced, releaseApply } = await runOnAHeldAtApply()
      releaseApply()
      await flushUi(12)
      expect(verdictOf(root)).toBe('imported')
      board.projectNo = PROJECT_B
      await flushUi()
      expect(verdictOf(root)).toBeNull()
      expect(stepStatuses(root)).toEqual(['pending', 'pending', 'pending', 'pending'])
      expect(onSynced).toHaveBeenCalledTimes(1)
    })

    // R78 known limitation a: a 「重新拉取」 / 「确认写入」 question belongs to the run that asked it. A yes
    // continues that run's flow for ITS project, so after the board has moved it is answered no — open or late.
    const promptOf = (root: HTMLElement) => root.querySelector('[data-testid="stock-prep-project-sync-target-prompt"]')?.getAttribute('data-prompt') ?? null
    const runButton = (root: HTMLElement) => root.querySelector('[data-testid="stock-prep-project-sync-run"]') as HTMLButtonElement
    const noticeOf = (root: HTMLElement) => root.querySelector('[data-testid="stock-prep-project-sync-target-notice"]')

    /** Press 同步 on A against A's active sheet: the 「重新拉取」 question is open on A, nothing pulled yet. */
    async function repullQuestionOpenOnA() {
      const log: string[] = []
      const double = api({ dryRun: vi.fn().mockResolvedValue(PLAN) })
      const mounted = mountOnBoard({ api: double, targetApi: activeTarget(log) })
      await flushUi()
      await press(mounted.root, 'stock-prep-project-sync-run')
      expect(promptOf(mounted.root)).toBe('repull')
      expect(log).toEqual(['target.get'])
      return { ...mounted, double, log }
    }

    it('R78-a1: the 「重新拉取」 question open on A is answered no when the board opens B — A is not pulled, and B\'s 同步 is usable', async () => {
      const { root, board, double, log, onSynced, onProjectTargetChanged } = await repullQuestionOpenOnA()
      board.projectNo = PROJECT_B
      await flushUi(12)
      expect(promptOf(root), 'no question about A on B\'s board').toBeNull()
      expect(log).toEqual(['target.get'])
      expect(double.dryRun).not.toHaveBeenCalled()
      expect(double.apply).not.toHaveBeenCalled()
      expect(noticeOf(root), 'A\'s 「没有拉取」 notice does not land on B either').toBeNull()
      expect(onSynced).not.toHaveBeenCalled()
      expect(onProjectTargetChanged).not.toHaveBeenCalled()
      expect(runButton(root).disabled).toBe(false)
      expect(runButton(root).textContent).not.toContain('正在')
    })

    it('R78-a2: the 「确认写入」 question open on A (after automatic creation on A) is answered no when the board opens B — the sheet stands, nothing is written', async () => {
      const log: string[] = []
      const double = api({ dryRun: vi.fn().mockResolvedValue(PLAN) })
      const { root, board, onSynced, onProjectTargetChanged } = mountOnBoard({ api: double, targetApi: absentTarget(log) })
      await flushUi()
      await press(root, 'stock-prep-project-sync-run')
      expect(promptOf(root)).toBe('write')
      expect(log).toEqual(['target.get', 'target.create'])
      expect((double.dryRun as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(PROJECT_A)
      board.projectNo = PROJECT_B
      await flushUi(12)
      expect(promptOf(root), 'no write question about A on B\'s board').toBeNull()
      expect(double.apply).not.toHaveBeenCalled()
      expect(double.archive).not.toHaveBeenCalled()
      // The create confirmed on A's own board stands (no undo anywhere); the flow's own re-read of A's counts follows.
      expect(log).toEqual(['target.get', 'target.create', 'target.get'])
      expect(verdictOf(root)).toBeNull()
      expect(stepStatuses(root)).toEqual(['pending', 'pending', 'pending', 'pending'])
      expect(onSynced).not.toHaveBeenCalled()
      expect(onProjectTargetChanged).not.toHaveBeenCalled()
      expect(runButton(root).disabled).toBe(false)
    })

    it('R78-a3: a 「确认写入」 question A\'s trial asks after the board opened B is answered no and never shown — nothing is written', async () => {
      const log: string[] = []
      const plan = held(PLAN)
      const double = api({ dryRun: plan.fn as never })
      const { root, board, onSynced, onProjectTargetChanged } = mountOnBoard({ api: double, targetApi: absentTarget(log) })
      await flushUi()
      await press(root, 'stock-prep-project-sync-run')
      expect(log).toEqual(['target.get', 'target.create'])
      expect(double.dryRun).toHaveBeenCalledTimes(1)
      expect(promptOf(root), 'A\'s trial is still running: nothing asked yet').toBeNull()
      board.projectNo = PROJECT_B
      await flushUi()
      plan.release()
      await flushUi(12)
      expect(promptOf(root), 'A\'s write question never renders on B\'s board').toBeNull()
      expect(double.apply).not.toHaveBeenCalled()
      expect(verdictOf(root)).toBeNull()
      expect(onSynced).not.toHaveBeenCalled()
      expect(onProjectTargetChanged).not.toHaveBeenCalled()
      expect(runButton(root).disabled).toBe(false)
    })

    it('R78-a4: A\'s registry lookup returns after the board opened B — nothing is created', async () => {
      const log: string[] = []
      let releaseRead: () => void = () => {}
      const target = absentTarget(log, { gate: () => new Promise<void>((done) => { releaseRead = done }) })
      const double = api({ dryRun: vi.fn().mockResolvedValue(PLAN) })
      const { root, board, onSynced, onProjectTargetChanged } = mountOnBoard({ api: double, targetApi: target })
      await flushUi()
      await press(root, 'stock-prep-project-sync-run')
      expect(log).toEqual(['target.get'])
      board.projectNo = PROJECT_B
      await flushUi()
      releaseRead()
      await flushUi(12)
      expect(promptOf(root), 'no 「新建」 question about A on B\'s board').toBeNull()
      expect(target.create).not.toHaveBeenCalled()
      expect(double.dryRun).not.toHaveBeenCalled()
      expect(noticeOf(root)).toBeNull()
      expect(onSynced).not.toHaveBeenCalled()
      expect(onProjectTargetChanged).not.toHaveBeenCalled()
      expect(runButton(root).disabled).toBe(false)
    })

    it('R78-a5: another tab replaced the session between the question and the click (no notification) — the yes does not count', async () => {
      const { root, double, onSynced, onProjectTargetChanged } = await repullQuestionOpenOnA()
      localStorage.setItem('auth_token', 'synthetic-session-other-tab')
      await press(root, 'stock-prep-project-sync-target-prompt-confirm')
      expect(double.dryRun, 'A is not pulled under another session').not.toHaveBeenCalled()
      expect(double.apply).not.toHaveBeenCalled()
      expect(promptOf(root)).toBeNull()
      expect(verdictOf(root)).toBeNull()
      expect(noticeOf(root)).toBeNull()
      expect(onSynced).not.toHaveBeenCalled()
      expect(onProjectTargetChanged).not.toHaveBeenCalled()
    })

    it('R78-a6 control: the 「重新拉取」 question answered yes on its own board pulls A and renders A\'s verdict', async () => {
      const { root, double, log, onSynced, onProjectTargetChanged } = await repullQuestionOpenOnA()
      await press(root, 'stock-prep-project-sync-target-prompt-confirm')
      expect((double.dryRun as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(PROJECT_A)
      expect(double.apply).toHaveBeenCalledWith(PROJECT_A, 'tok_syn')
      expect(log).toEqual(['target.get', 'target.get'])
      expect(verdictOf(root)).toBe('imported')
      expect(onSynced).toHaveBeenCalledTimes(1)
      expect(onProjectTargetChanged).toHaveBeenCalledTimes(1)
    })

    it('R78-a7: another principal takes the session while the question is open — it is answered no and goes', async () => {
      const { root, double, onSynced } = await repullQuestionOpenOnA()
      localStorage.setItem('auth_token', 'synthetic-session-other')
      notifyAuthPrincipalChange()
      await flushUi(12)
      expect(promptOf(root)).toBeNull()
      expect(double.dryRun).not.toHaveBeenCalled()
      expect(noticeOf(root)).toBeNull()
      expect(onSynced).not.toHaveBeenCalled()
      expect(runButton(root).disabled).toBe(false)
    })

    const promptProjectNo = (root: HTMLElement) => root.querySelector('[data-testid="stock-prep-project-sync-target-prompt-project-no"]')?.textContent ?? null

    it('checks PLM before the first preview and clears the pending source read on a project switch', async () => {
      const log: string[] = []
      const double = api({ dryRun: vi.fn().mockResolvedValue(PLAN) })
      const target = absentTarget(log)
      const checking = held({ status: 'active', created: true })
      vi.mocked(target.create).mockImplementationOnce(checking.fn)
      const { root, board, onSynced } = mountOnBoard({ api: double, targetApi: target })
      await flushUi()
      await press(root, 'stock-prep-project-sync-run')
      const sourceStatus = () => root.querySelector('[data-testid="stock-prep-project-sync-source-status"]')
      expect(sourceStatus()?.textContent).toContain('正在查询 PLM')
      expect(promptOf(root)).toBeNull()
      expect(double.dryRun).not.toHaveBeenCalled()
      board.projectNo = PROJECT_B
      await flushUi()
      expect(sourceStatus()).toBeNull()
      checking.release()
      await flushUi(12)
      expect(double.dryRun).not.toHaveBeenCalled()
      expect(onSynced).not.toHaveBeenCalled()
      await press(root, 'stock-prep-project-sync-run')
      expect(promptOf(root)).toBe('write')
      expect(promptProjectNo(root)).toBe(PROJECT_B)
      expect(double.apply).not.toHaveBeenCalled()
    })

    it.each([true, false])('a first pull that turns out to be a large BOM asks before its background write (write=%s)', async (write) => {
      const largeBomApi = largeBomJobApi()
      const { root } = mountOnBoard({
        api: api({ dryRun: vi.fn().mockResolvedValue({ status: 'large_bom_bounded', canApply: false, dryRunToken: null, counts: {} }) }),
        targetApi: absentTarget([]), largeBomApi, largeBomPollWait: async () => {},
      })
      await flushUi()
      await press(root, 'stock-prep-project-sync-run')
      await vi.waitFor(() => expect(promptOf(root)).toBe('write'))
      expect(largeBomApi.startApply).not.toHaveBeenCalled()
      await press(root, `stock-prep-project-sync-target-prompt-${write ? 'confirm' : 'cancel'}`)
      await vi.waitFor(() => expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]')?.getAttribute('data-phase')).toBe(write ? 'done' : 'write_declined'))
      expect(largeBomApi.startApply).toHaveBeenCalledTimes(write ? 1 : 0)
    })

    it.each([
      [404, 'STOCK_PREPARATION_PLM_PROJECT_NOT_FOUND', 'PLM 中未找到该项目'],
      [422, 'STOCK_PREPARATION_PLM_PROJECT_EMPTY', '没有可拉取的物料'],
      [422, 'STOCK_PREPARATION_PLM_PROJECT_INCOMPLETE', '有一份启用的物料清单还没有下级物料明细'],
      [409, 'STOCK_PREP_READ_PAGE_INCOMPLETE', '无法确认物料清单是否完整'],
      [503, 'STOCK_PREPARATION_PLM_PROJECT_CHECK_FAILED', '暂时无法查询 PLM'],
      [503, 'STOCK_PREPARATION_PLM_PROJECT_CHECK_SLOW', '核对这个项目的物料超时了'],
    ] as const)('explains the PLM source check result (%i) before presenting a write', async (status, code, text) => {
      const target = absentTarget([])
      vi.mocked(target.create).mockRejectedValue(new StockPreparationProjectTargetCallError(status, 'target', { code }))
      const double = api()
      const { root } = mountOnBoard({ api: double, targetApi: target })
      await flushUi()
      await press(root, 'stock-prep-project-sync-run')
      expect(noticeOf(root)?.textContent).toContain(text)
      expect(promptOf(root)).toBeNull()
      expect(double.dryRun).not.toHaveBeenCalled()
      expect(double.apply).not.toHaveBeenCalled()
    })

    it.each([
      ['tenant', { tenantId: 'tenant-syn-other' }],
      ['workspace', { workspaceId: 'workspace-syn-other' }],
    ] as Array<[string, Partial<typeof SCOPE>]>)('R78-a9 (%s): the 「重新拉取」 question open on A is answered no when the scope moves — A is not pulled, and 同步 is usable', async (_label, other) => {
      const { root, board, double, log, onSynced, onProjectTargetChanged } = await repullQuestionOpenOnA()
      board.scope = { ...SCOPE, ...other } as typeof SCOPE
      await flushUi(12)
      expect(promptOf(root), 'no question from the scope the board left').toBeNull()
      expect(log).toEqual(['target.get'])
      expect(double.dryRun).not.toHaveBeenCalled()
      expect(double.apply).not.toHaveBeenCalled()
      expect(noticeOf(root)).toBeNull()
      expect(onSynced).not.toHaveBeenCalled()
      expect(onProjectTargetChanged).not.toHaveBeenCalled()
      expect(runButton(root).disabled).toBe(false)
    })

    it('R78-a10: A → B → A with the 「重新拉取」 question open on A — the old question does not come back on A, and a fresh 同步 there asks again and its yes counts', async () => {
      const { root, board, double, log, onSynced } = await repullQuestionOpenOnA()
      board.projectNo = PROJECT_B
      await flushUi()
      board.projectNo = PROJECT_A
      await flushUi(12)
      expect(promptOf(root), 'the old question never comes back').toBeNull()
      expect(double.dryRun).not.toHaveBeenCalled()
      expect(noticeOf(root)).toBeNull()
      expect(onSynced).not.toHaveBeenCalled()
      expect(runButton(root).disabled).toBe(false)
      await press(root, 'stock-prep-project-sync-run')
      expect(promptOf(root), 'the fresh run on A asks its own question').toBe('repull')
      await press(root, 'stock-prep-project-sync-target-prompt-confirm')
      expect((double.dryRun as ReturnType<typeof vi.fn>).mock.calls.map((call) => call[0])).toEqual([PROJECT_A])
      expect(double.apply).toHaveBeenCalledWith(PROJECT_A, 'tok_syn')
      expect(log).toEqual(['target.get', 'target.get', 'target.get'])
      expect(verdictOf(root)).toBe('imported')
      expect(onSynced).toHaveBeenCalledTimes(1)
    })

    it('R78-a11: A\'s table was created, and A\'s trial lands after A → B → A — its 「确认写入」 question is not shown even back on A, and nothing is written', async () => {
      const log: string[] = []
      const plan = held(PLAN)
      const double = api({ dryRun: plan.fn as never })
      const { root, board, onSynced, onProjectTargetChanged } = mountOnBoard({ api: double, targetApi: absentTarget(log) })
      await flushUi()
      await press(root, 'stock-prep-project-sync-run')
      expect(log).toEqual(['target.get', 'target.create'])
      expect(promptOf(root), 'A\'s trial is still running: nothing asked yet').toBeNull()
      board.projectNo = PROJECT_B
      await flushUi()
      board.projectNo = PROJECT_A
      await flushUi()
      plan.release()
      await flushUi(12)
      expect(promptOf(root), 'a run the board has left asks nothing, even back on its own project').toBeNull()
      expect(double.apply).not.toHaveBeenCalled()
      expect(double.archive).not.toHaveBeenCalled()
      expect(verdictOf(root)).toBeNull()
      expect(onSynced).not.toHaveBeenCalled()
      expect(onProjectTargetChanged).not.toHaveBeenCalled()
      expect(runButton(root).disabled).toBe(false)
    })

    // R78 known limitation b: on the board the project box is the board's project, a run in flight included.
    const projectBox = (root: HTMLElement) => root.querySelector('[data-testid="stock-prep-project-sync-project-no"]') as HTMLInputElement

    it('R78-b1: the project box follows the board to B while A\'s run is in flight, and the next 同步 there pulls B', async () => {
      const { root, board, releaseApply, double } = await runOnAHeldAtApply()
      expect(projectBox(root).value).toBe(PROJECT_A)
      board.projectNo = PROJECT_B
      await flushUi()
      expect(projectBox(root).value, 'mid-run, the box already shows the board\'s project').toBe(PROJECT_B)
      releaseApply()
      await flushUi(12)
      expect(projectBox(root).value, 'A landing does not put A back').toBe(PROJECT_B)
      ;(double.dryRun as ReturnType<typeof vi.fn>).mockClear()
      ;(double.apply as ReturnType<typeof vi.fn>).mockResolvedValue(APPLIED)
      await press(root, 'stock-prep-project-sync-run')
      expect((double.dryRun as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(PROJECT_B)
      expect(verdictOf(root)).toBe('imported')
    })

    it('R78-b2: B\'s own running trial is looked for once A\'s straddled run has ended (the re-attach probe waits, then runs)', async () => {
      const probed: string[] = []
      const apply = held(APPLIED)
      const double = api({
        dryRun: vi.fn().mockResolvedValue(PLAN),
        apply: apply.fn as never,
        dryRunJobStatus: vi.fn(async (projectNo: string) => { probed.push(projectNo); return null }),
      })
      const { root, board } = mountOnBoard({ api: double })
      await flushUi()
      expect(probed).toEqual([PROJECT_A])
      await press(root, 'stock-prep-project-sync-run')
      expect(double.apply).toHaveBeenCalledTimes(1)
      board.projectNo = PROJECT_B
      await flushUi()
      expect(probed, 'not while A\'s run is in flight').toEqual([PROJECT_A])
      apply.release()
      await flushUi(12)
      expect(probed).toEqual([PROJECT_A, PROJECT_B])
    })

    it('R78-b3: the waiting re-attach probe runs once — a later run on B that ends without a switch does not probe again', async () => {
      const probed: string[] = []
      const apply = held(APPLIED)
      const double = api({
        dryRun: vi.fn().mockResolvedValue(PLAN),
        apply: apply.fn as never,
        dryRunJobStatus: vi.fn(async (projectNo: string) => { probed.push(projectNo); return null }),
      })
      const { root, board } = mountOnBoard({ api: double })
      await flushUi()
      await press(root, 'stock-prep-project-sync-run')
      board.projectNo = PROJECT_B
      await flushUi()
      apply.release()
      await flushUi(12)
      expect(probed).toEqual([PROJECT_A, PROJECT_B])
      ;(double.apply as ReturnType<typeof vi.fn>).mockResolvedValue(APPLIED)
      await press(root, 'stock-prep-project-sync-run')
      expect((double.dryRun as ReturnType<typeof vi.fn>).mock.calls[1][0]).toBe(PROJECT_B)
      expect(verdictOf(root)).toBe('imported')
      await flushUi(12)
      expect(probed, 'no second probe after a run on B with no switch').toEqual([PROJECT_A, PROJECT_B])
    })

    it('R78-b4: A → B → C while A\'s run is in flight — the box shows C, the waiting probe runs once, for C, and the next 同步 pulls C', async () => {
      const PROJECT_C = 'SYN-PROJ-C'
      const probed: string[] = []
      const apply = held(APPLIED)
      const double = api({
        dryRun: vi.fn().mockResolvedValue(PLAN),
        apply: apply.fn as never,
        dryRunJobStatus: vi.fn(async (projectNo: string) => { probed.push(projectNo); return null }),
      })
      const { root, board } = mountOnBoard({ api: double })
      await flushUi()
      expect(probed).toEqual([PROJECT_A])
      await press(root, 'stock-prep-project-sync-run')
      expect(double.apply).toHaveBeenCalledTimes(1)
      board.projectNo = PROJECT_B
      await flushUi()
      board.projectNo = PROJECT_C
      await flushUi()
      expect(projectBox(root).value, 'the box follows every switch, not only the first').toBe(PROJECT_C)
      expect(probed, 'not while A\'s run is in flight').toEqual([PROJECT_A])
      apply.release()
      await flushUi(12)
      expect(probed, 'once, for the project the board is on now').toEqual([PROJECT_A, PROJECT_C])
      ;(double.dryRun as ReturnType<typeof vi.fn>).mockClear()
      ;(double.apply as ReturnType<typeof vi.fn>).mockResolvedValue(APPLIED)
      await press(root, 'stock-prep-project-sync-run')
      expect((double.dryRun as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(PROJECT_C)
      expect(verdictOf(root)).toBe('imported')
    })

    // R78 known limitation c: the trial's progress line belongs to the run (or 核对) that is current. A's poll goes on
    // after the switch — the trial completes for A — but paints nothing on the board that is open now.
    const progressLine = (root: HTMLElement) => root.querySelector('[data-testid="stock-prep-project-sync-dry-run-progress"]')
    function trialWithProgressHeld() {
      const plan = held(PLAN)
      let onProgress: StockPreparationDryRunOptions['onProgress']
      const dryRun = vi.fn((_projectNo: string, options?: StockPreparationDryRunOptions) => {
        onProgress = options?.onProgress
        onProgress?.({ elapsedMs: 83_000, attached: false })
        return plan.fn()
      })
      return { dryRun, tick: (elapsedMs: number) => onProgress?.({ elapsedMs, attached: false }), release: plan.release }
    }

    it.each([
      ['R78-c1', 'the board opened another project', (board: { projectNo: string }) => { board.projectNo = PROJECT_B }],
      ['R78-c2', 'the scope moved', (board: { scope: { tenantId: string; workspaceId: string } }) => { board.scope = { ...SCOPE, workspaceId: 'workspace-syn-other' } }],
    ] as Array<[string, string, (board: any) => void]>)('%s: A\'s trial progress line goes when %s, and the next poll of A\'s trial does not paint it back', async (_id, _label, change) => {
      const trial = trialWithProgressHeld()
      const { root, board } = mountOnBoard({ api: api({ dryRun: trial.dryRun as never }) })
      await flushUi()
      await press(root, 'stock-prep-project-sync-run')
      expect(progressLine(root)?.textContent).toContain('1:23')
      change(board)
      await flushUi()
      expect(progressLine(root), 'cleared on the switch').toBeNull()
      trial.tick(85_000)
      await flushUi()
      expect(progressLine(root), 'A\'s next poll paints nothing here').toBeNull()
      trial.release()
      await flushUi(12)
      expect(progressLine(root)).toBeNull()
      expect(verdictOf(root)).toBeNull()
    })

    it('R78-c3: the 核对 lane — A\'s check progress line goes when the board opens B, and the next poll does not paint it back', async () => {
      const trial = trialWithProgressHeld()
      const double = api({ dryRun: trial.dryRun as never })
      const { root, board, onSynced } = mountOnBoard({ api: double, refreshStatus: 'executed_pending_settlement' })
      await flushUi()
      await press(root, 'stock-prep-project-sync-check')
      expect((double.dryRun as ReturnType<typeof vi.fn>).mock.calls[0][0]).toBe(PROJECT_A)
      expect(progressLine(root)?.textContent).toContain('1:23')
      board.projectNo = PROJECT_B
      await flushUi()
      expect(progressLine(root), 'cleared on the switch').toBeNull()
      trial.tick(85_000)
      await flushUi()
      expect(progressLine(root), 'A\'s next check poll paints nothing here').toBeNull()
      trial.release()
      await flushUi(12)
      expect(progressLine(root)).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-project-sync-check-result"]')).toBeNull()
      expect(onSynced).not.toHaveBeenCalled()
    })

    // The re-attach lane (R67 ④): the 「上次的试算还在后台…」 line a mount's probe painted goes on any invalidation, and
    // the probe that painted it lets go — its polls go to the scope it started under. Nothing is probed for the new
    // scope or session from here (a press of 同步 there still attaches to a trial that is running).
    it.each([
      ['workspace', (board: { scope: { tenantId: string; workspaceId: string } }) => { board.scope = { ...SCOPE, workspaceId: 'workspace-syn-other' } }],
      ['tenant', (board: { scope: { tenantId: string; workspaceId: string } }) => { board.scope = { ...SCOPE, tenantId: 'tenant-syn-other' } }],
      ['session', () => {
        localStorage.setItem('auth_token', 'synthetic-session-other')
        notifyAuthPrincipalChange()
      }],
    ] as Array<[string, (board: any) => void]>)('R78-c4 (%s): the re-attach line of A\'s earlier trial goes on the switch, and the probe started before it does not paint it back', async (_label, change) => {
      let releaseWait: () => void = () => {}
      const wait = vi.fn(() => new Promise<void>((done) => { releaseWait = done }))
      const probed: string[] = []
      const double = api({
        dryRunJobStatus: vi.fn(async (projectNo: string) => { probed.push(projectNo); return { status: 'running' as const, elapsedMs: 83_000 } }),
      })
      const { root, board, onSynced } = mountOnBoard({ api: double, dryRunPollWait: wait })
      await flushUi()
      expect(probed).toEqual([PROJECT_A])
      expect(progressLine(root)?.getAttribute('data-dry-run-progress')).toBe('resumed')
      change(board)
      await flushUi()
      expect(progressLine(root), 'cleared on the switch').toBeNull()
      releaseWait()
      await flushUi(12)
      expect(progressLine(root), 'not painted back from the trial the board has left').toBeNull()
      expect(probed, 'the probe started before the switch polls no more').toEqual([PROJECT_A])
      expect(double.dryRun).not.toHaveBeenCalled()
      expect(onSynced).not.toHaveBeenCalled()
    })

    // The large-BOM background channel is ticked FROM THE PAGE (largeBomPull.ts): unmounting it would cut A's
    // write short. A board switch therefore hides it and lets it finish; a session switch stops it.
    const LARGE_PLAN = { status: 'large_bom_bounded', canApply: false, dryRunToken: null, counts: {} }
    async function largeTrialOnAHeldAtChunk(chunkStatus = 'succeeded', pulled = PROJECT_A) {
      const chunk = held({ jobId: 'large-bom-apply-panel-1', status: chunkStatus, counts: { created: 40, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 } })
      const jobApi = largeBomJobApi({ runApplyChunk: chunk.fn as never })
      const double = api({ dryRun: vi.fn().mockResolvedValue(LARGE_PLAN) })
      const mounted = mountOnBoard({ api: double, largeBomApi: jobApi, largeBomPollWait: vi.fn().mockResolvedValue(undefined) })
      await flushUi()
      await runSync(mounted.root, pulled)
      await flushUi(12)
      const channel = mounted.root.querySelector('[data-testid="stock-prep-large-bom-pull"]') as HTMLElement
      expect(channel, 'the trial on A mounted its background channel').not.toBeNull()
      expect(jobApi.startExpansion).toHaveBeenCalledWith(pulled)
      expect(jobApi.runApplyChunk).toHaveBeenCalledTimes(1)
      expect(channel.getAttribute('data-phase')).toBe('applying')
      expect(mounted.onSynced).toHaveBeenCalledTimes(1)
      return { ...mounted, double, jobApi, channel, releaseChunk: chunk.release }
    }

    it('large BOM: after the board opens B, A\'s background write is hidden there but runs to done', async () => {
      const { root, board, onSynced, jobApi, channel, releaseChunk } = await largeTrialOnAHeldAtChunk()
      board.projectNo = PROJECT_B
      await flushUi()
      expect(verdictOf(root)).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]'), 'still mounted: unmounting would stop A\'s write').toBe(channel)
      expect(channel.style.display, 'not shown on B\'s board').toBe('none')
      releaseChunk()
      await flushUi(12)
      expect(channel.getAttribute('data-phase')).toBe('done')
      expect(jobApi.runApplyChunk).toHaveBeenCalledTimes(1)
      // The channel's own completion is `synced(null)` — "re-read your board", never A's report.
      expect(onSynced.mock.calls.map((call) => call[0])).toEqual([expect.objectContaining({ verdict: expect.any(String) }), null])
    })

    it('large BOM: a background write of a project that was typed in says whose it is, also after a detour, and links to no other sheet', async () => {
      const { root, board, releaseChunk } = await largeTrialOnAHeldAtChunk('succeeded', 'SYN-PROJ-C')
      const part = (id: string) => root.querySelector(`[data-testid="${id}"]`)
      const other = () => part('stock-prep-project-sync-other-project')?.textContent ?? ''
      expect(other()).toContain(`这次操作的是项目 SYN-PROJ-C，当前打开的是 ${PROJECT_A}。`)
      board.projectNo = PROJECT_B
      await flushUi()
      expect(other(), 'nothing of C is shown on B').toBe('')
      board.projectNo = PROJECT_A
      await flushUi()
      expect(verdictOf(root), 'the report is gone; only the background part is back').toBeNull()
      expect(other()).toContain('SYN-PROJ-C')
      releaseChunk()
      await flushUi(12)
      expect(part('stock-prep-large-bom-pull')?.getAttribute('data-phase')).toBe('done')
      expect(part('stock-prep-large-bom-open-multitable'), 'that link would open A').toBeNull()
      expect(part('stock-prep-large-bom-no-sheet-link-hint'), 'nor is A to be looked for').toBeNull()
    })

    // 「几条都留着」 can only be agreed to on A's own board: a question A's channel reaches after the switch, or leaves
    // open across it, is a no. Nothing is written, and A's board says the write was cancelled.
    it.each(['before the question', 'while it is open'])('large BOM with kept rows: the board opens B %s — nothing is asked on B and nothing is written', async (when) => {
      const plan = held({ jobId: 'large-bom-expansion-panel-1', status: 'completed', authoritative: true,
        evidence: { plan: { counts: { add: 2, update: 0, skip: 0, inactive: 0, manual_confirm: 0 }, duplicateExpandedKeyResolution: { resolvedGroupCount: 1, resolvedRowCount: 2 } } } })
      const jobApi = largeBomJobApi({ planExpansion: plan.fn as never })
      const { root, board } = mountOnBoard({ api: api({ dryRun: vi.fn().mockResolvedValue(LARGE_PLAN) }), largeBomApi: jobApi, largeBomPollWait: vi.fn().mockResolvedValue(undefined) })
      await flushUi()
      await press(root, 'stock-prep-project-sync-run')
      if (when === 'while it is open') {
        plan.release()
        await flushUi(12)
        expect(promptOf(root)).toBe('write')
        expect(promptProjectNo(root)).toBe(PROJECT_A)
      }
      board.projectNo = PROJECT_B
      await flushUi()
      plan.release()
      await flushUi(12)
      expect(promptOf(root)).toBeNull()
      expect(jobApi.startApply).not.toHaveBeenCalled()
      board.projectNo = PROJECT_A
      await flushUi()
      const channel = root.querySelector('[data-testid="stock-prep-large-bom-pull"]') as HTMLElement
      expect(channel.getAttribute('data-phase')).toBe('write_declined')
      expect(channel.textContent).toContain('已取消本次写入')
    })

    it('large BOM: a session switch stops the page-driven write (it never continues under another principal)', async () => {
      const { root, jobApi, releaseChunk } = await largeTrialOnAHeldAtChunk()
      localStorage.setItem('auth_token', 'synthetic-session-other')
      notifyAuthPrincipalChange()
      await flushUi()
      expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]')).toBeNull()
      releaseChunk()
      await flushUi(12)
      expect(jobApi.runApplyChunk).toHaveBeenCalledTimes(1)
    })

    it('large BOM: a trial of A that lands after the board opened B starts no background write there', async () => {
      const plan = held(LARGE_PLAN)
      const jobApi = largeBomJobApi()
      const { root, board, onSynced } = mountOnBoard({ api: api({ dryRun: plan.fn as never }), largeBomApi: jobApi, largeBomPollWait: vi.fn().mockResolvedValue(undefined) })
      await flushUi()
      await press(root, 'stock-prep-project-sync-run')
      board.projectNo = PROJECT_B
      await flushUi()
      plan.release()
      await flushUi(12)
      expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]')).toBeNull()
      expect(jobApi.startExpansion).not.toHaveBeenCalled()
      expect(onSynced).not.toHaveBeenCalled()
    })

    // R78 known limitation d: the channel is shown iff the board is back on the context (project + scope) it started on.
    it('R78-d1: A → B → A — A\'s still-running background write is shown again on A (the same channel) and runs to done there', async () => {
      const { root, board, onSynced, jobApi, channel, releaseChunk } = await largeTrialOnAHeldAtChunk()
      board.projectNo = PROJECT_B
      await flushUi()
      expect(channel.style.display, 'hidden on B, as before').toBe('none')
      board.projectNo = PROJECT_A
      await flushUi()
      expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]'), 'the same channel, never remounted').toBe(channel)
      expect(channel.style.display, 'shown again on the board it started on').not.toBe('none')
      releaseChunk()
      await flushUi(12)
      expect(channel.getAttribute('data-phase')).toBe('done')
      expect(channel.style.display).not.toBe('none')
      expect(jobApi.runApplyChunk).toHaveBeenCalledTimes(1)
      expect(onSynced.mock.calls.map((call) => call[0])).toEqual([expect.objectContaining({ verdict: expect.any(String) }), null])
    })

    it.each([
      ['R78-d2', 'workspace', { workspaceId: 'workspace-syn-other' }],
      ['R78-d2', 'tenant', { tenantId: 'tenant-syn-other' }],
    ] as Array<[string, string, Partial<typeof SCOPE>]>)('%s: same project, %s X → Y → X — hidden while the scope differs, shown again when it is back', async (_id, _label, other) => {
      const { board, channel, releaseChunk } = await largeTrialOnAHeldAtChunk()
      board.scope = { ...SCOPE, ...other }
      await flushUi()
      expect(channel.style.display, 'hidden in the other scope').toBe('none')
      board.scope = { ...SCOPE }
      await flushUi()
      expect(channel.style.display, 'shown again in its own scope').not.toBe('none')
      releaseChunk()
      await flushUi(12)
      expect(channel.getAttribute('data-phase')).toBe('done')
    })

    it('R78-d3: while A is written in the background no other run starts, on A or on B; afterwards one does', async () => {
      const { root, board, double, channel, releaseChunk } = await largeTrialOnAHeldAtChunk()
      const button = () => root.querySelector('[data-testid="stock-prep-project-sync-run"]') as HTMLButtonElement
      const why = () => root.querySelector('[data-testid="stock-prep-project-sync-writing"]')?.textContent?.trim() ?? null
      expect(button().disabled, 'another run would cut the write of A off').toBe(true)
      expect(why()).toBe('这个项目还在后台拉取,完成后才能再拉取。')
      board.projectNo = PROJECT_B
      await flushUi()
      expect(button().disabled).toBe(true)
      expect(why()).toContain(`项目「${PROJECT_A}」还在这一页后台拉取`)
      const box = root.querySelector('[data-testid="stock-prep-project-sync-project-no"]') as HTMLInputElement
      box.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter' }))
      await flushUi(12)
      expect(double.dryRun, 'Enter in the box starts nothing either').toHaveBeenCalledTimes(1)
      expect(channel.isConnected).toBe(true)
      releaseChunk()
      await flushUi(12)
      expect(channel.getAttribute('data-phase')).toBe('done')
      expect(why()).toBeNull()
      ;(double.dryRun as ReturnType<typeof vi.fn>).mockResolvedValue(PLAN)
      await press(root, 'stock-prep-project-sync-run')
      expect(verdictOf(root)).toBe('imported')
      expect(root.querySelector('[data-testid="stock-prep-large-bom-pull"]'), 'the finished channel goes').toBeNull()
    })

    function activeTarget(log: string[], options: { restore?: () => Promise<unknown>; archived?: boolean } = {}): StockPreparationProjectTargetApi {
      const state = (archived: boolean) => ({
        status: archived ? 'archived' : 'active',
        targetId: 'syn-registration',
        sheetId: 'sheet_syn_straddle',
        viewId: 'view_syn_straddle',
        todoViewId: 'view_syn_straddle_todo',
        rowCount: 3,
        activeRowCount: 3,
        rowCountBounded: false,
        lastPulledAt: null,
        lastPullOutcome: null,
        archivedAt: null,
        may: { create: false, archive: !archived, restore: archived },
      })
      let archived = options.archived === true
      return {
        get: vi.fn(async () => { log.push('target.get'); return state(archived) }),
        create: vi.fn(async () => { log.push('target.create'); return { status: 'active', created: false, sheetId: 'sheet_syn_straddle', viewId: 'view_syn_straddle', todoViewId: 'view_syn_straddle_todo' } }),
        list: vi.fn(async () => ({ count: 0, limit: 200, items: [] })),
        restore: vi.fn(async () => {
          log.push('target.restore')
          if (options.restore) await options.restore()
          archived = false
          return { status: 'active' }
        }),
      } as unknown as StockPreparationProjectTargetApi
    }

    it.each([false, true])('keeps another submitted project’s run off the board’s controls (restore=%s)', async archived => {
      const double = api({
        archive: vi.fn().mockResolvedValue({ status: 'created', persisted: true, registeredIntakeAvailable: true }),
      })
      const targetApi = activeTarget([], { archived })
      const onReceivedArchiveAvailable = vi.fn()
      const { root, onSynced, onProjectTargetChanged } = mountOnBoard({
        api: double, targetApi, canOpenProjectBatches: true, onReceivedArchiveAvailable, refreshStatus: 'change_pending_review',
      })
      await runSync(root, PROJECT_B)
      if (archived) {
        await press(root, 'stock-prep-project-sync-restore')
        const typed = root.querySelector<HTMLInputElement>('[data-testid="stock-prep-project-sync-restore-input"]')!
        typed.value = PROJECT_B
        typed.dispatchEvent(new Event('input'))
        await flushUi()
        await press(root, 'stock-prep-project-sync-restore-confirm')
        expect(targetApi.restore).toHaveBeenCalledTimes(1)
        expect(onProjectTargetChanged).not.toHaveBeenCalled()
      }
      await press(root, 'stock-prep-project-sync-target-prompt-confirm')

      expect(double.archive).toHaveBeenCalledWith(PROJECT_B)
      expect(root.querySelector('[data-step="archive"]')?.getAttribute('data-status')).toBe('ok')
      expect(root.querySelector('[data-testid="stock-prep-project-sync-open-project-batches"]')).toBeNull()
      expect([...root.querySelectorAll('.sp-sync__next button')].map((button) => button.textContent?.trim()), 'its links open A').toEqual([])
      expect(root.querySelector('[data-testid="stock-prep-project-sync-posture"]'), 'neither the refresh state of A nor a guess about B').toBeNull()
      expect(onSynced.mock.calls).toEqual([[null]])
      expect(onProjectTargetChanged).not.toHaveBeenCalled()
      expect(onReceivedArchiveAvailable).not.toHaveBeenCalled()
    })

    /** No sheet yet, and this caller may create it; active once created. `gate` holds every read before the create. */
    function absentTarget(log: string[], options: { gate?: () => Promise<void> } = {}): StockPreparationProjectTargetApi {
      let created = false
      const state = () => ({
        status: created ? 'active' : 'absent',
        sheetId: created ? 'sheet_syn_straddle' : null,
        viewId: created ? 'view_syn_straddle' : null,
        todoViewId: created ? 'view_syn_straddle_todo' : null,
        rowCount: created ? 0 : null,
        activeRowCount: created ? 0 : null,
        rowCountBounded: created ? false : null,
        lastPulledAt: null,
        lastPullOutcome: null,
        archivedAt: null,
        may: { create: !created, archive: created, restore: false },
      })
      return {
        get: vi.fn(async () => {
          log.push('target.get')
          if (options.gate && !created) await options.gate()
          return state()
        }),
        create: vi.fn(async () => {
          log.push('target.create')
          created = true
          return { status: 'active', created: true, sheetId: 'sheet_syn_straddle', viewId: 'view_syn_straddle', todoViewId: 'view_syn_straddle_todo' }
        }),
        list: vi.fn(async () => ({ count: 0, limit: 200, items: [] })),
      } as unknown as StockPreparationProjectTargetApi
    }

    it('the repair path: a repair of A that lands after the board opened B renders nothing there', async () => {
      const log: string[] = []
      const secondPlan = held(PLAN)
      let dryRuns = 0
      const double = api({
        dryRun: vi.fn().mockImplementation((...args: unknown[]) => {
          dryRuns += 1
          log.push('dryRun')
          if (dryRuns === 1) return Promise.reject(new StockPreparationProjectSyncCallError(422, 'dry-run', { code: 'TARGET_SCHEMA_INCOMPLETE' }))
          return secondPlan.fn(...args)
        }),
      })
      const { root, board, onSynced, onProjectTargetChanged } = mountOnBoard({ api: double, targetApi: activeTarget(log) })
      await flushUi()
      await press(root, 'stock-prep-project-sync-run')
      await press(root, 'stock-prep-project-sync-target-prompt-confirm')
      expect(onSynced).toHaveBeenCalledTimes(1)
      const targetChangesBefore = onProjectTargetChanged.mock.calls.length
      await press(root, 'stock-prep-project-sync-repair-action')
      expect(log).toContain('target.create')
      expect(dryRuns).toBe(2)
      board.projectNo = PROJECT_B
      await flushUi()
      secondPlan.release()
      await flushUi(12)
      expect(double.apply).toHaveBeenCalledTimes(1)
      expect(verdictOf(root)).toBeNull()
      expect(onSynced).toHaveBeenCalledTimes(1)
      expect(onProjectTargetChanged).toHaveBeenCalledTimes(targetChangesBefore)
    })

    it('the restore path: a restore of A that lands after the board opened B starts no pull there', async () => {
      const log: string[] = []
      let releaseRestore: () => void = () => {}
      const double = api({ dryRun: vi.fn().mockImplementation(async () => { log.push('dryRun'); return PLAN }) })
      const { root, board, onSynced, onProjectTargetChanged } = mountOnBoard({
        api: double,
        targetApi: activeTarget(log, { archived: true, restore: () => new Promise<void>((done) => { releaseRestore = done }) }),
      })
      await flushUi()
      await press(root, 'stock-prep-project-sync-run')
      await press(root, 'stock-prep-project-sync-restore')
      const typed = root.querySelector('[data-testid="stock-prep-project-sync-restore-input"]') as HTMLInputElement
      typed.value = PROJECT_A
      typed.dispatchEvent(new Event('input'))
      await flushUi()
      await press(root, 'stock-prep-project-sync-restore-confirm')
      expect(log).toContain('target.restore')
      board.projectNo = PROJECT_B
      await flushUi()
      releaseRestore()
      await flushUi(12)
      // The restore stands (the server did it); the pull it would have started for A is not started on B's board.
      expect(log.filter((entry) => entry === 'dryRun')).toEqual([])
      expect(root.querySelector('[data-testid="stock-prep-project-sync-target-prompt"]'), 'no 「重新拉取」 question about A on B\'s board').toBeNull()
      expect(double.apply).not.toHaveBeenCalled()
      expect(onProjectTargetChanged).not.toHaveBeenCalled()
      expect(onSynced).not.toHaveBeenCalled()
      expect(root.querySelector('[data-testid="stock-prep-project-sync-restore-prompt"]')).toBeNull()
      expect(verdictOf(root)).toBeNull()
    })
  })

  // ---- BOARD-MR (R80 verifier F1) ----------------------------------------------------------------
  // The 人工补充行 section as the BOARD mounts it: production wiring (nothing injected, so the section is live; the
  // three client factories answer doubles, and the run takes the switch-off path). The board keeps this panel mounted
  // across a project switch and only moves `projectNo`. Synthetic values only.
  describe('BOARD-MR — the 人工补充行 section is about the project the board shows', () => {
    const PROJECT_A = 'SYN-PROJ-A'
    const PROJECT_B = 'SYN-PROJ-B'
    const PROJECT_C = 'SYN-PROJ-C'
    const SCOPE = { tenantId: 'tenant-syn', workspaceId: 'workspace-syn' }
    const PLAN = { status: 'ready', canApply: true, dryRunToken: 'tok_syn', counts: { add: 3, update: 0, skip: 0, inactive: 0, manual_confirm: 0 } }
    const ROWS: Record<string, number> = { [PROJECT_A]: 7, [PROJECT_B]: 2, [PROJECT_C]: 4 }

    function manualState(projectNo: string, policy: 'allowed' | 'disabled' = 'allowed') {
      const tag = projectNo.slice(-1).toLowerCase()
      return {
        status: 'active' as const,
        sheetId: `sheet_syn_${tag}`,
        viewId: `view_syn_${tag}`,
        manualRowsSupported: true,
        keyColumn: 'present' as const,
        policy,
        policySource: 'default' as const,
        keyLocked: true,
        lastPull: {
          status: 'recorded' as const,
          at: '2026-11-01T00:00:00.000Z',
          mode: 'apply' as const,
          rowCount: ROWS[projectNo] ?? 0,
          unboundKeyCount: 0,
          matchedManualCount: 1,
          matchedManualRecordIds: [`rec_syn_${tag}`],
          unboundRecordIds: [],
        },
        may: { set: true },
      }
    }

    function doubles() {
      const sync = {
        dryRun: vi.fn().mockResolvedValue(PLAN),
        reconcile: vi.fn().mockResolvedValue({ counts: { created: 2, existing: 0, pending: 2 } }),
        apply: vi.fn().mockResolvedValue({ status: 'succeeded', apply: { counts: { created: 3, updated: 0, inactive: 0, skipped: 0, held: 0, failed: 0 } } }),
        archive: vi.fn().mockResolvedValue({ status: 'created', persisted: true, created: { batch: 1, lines: 3, run: 1 } }),
      }
      const manualRows = {
        get: vi.fn(async (projectNo: string) => manualState(projectNo)),
        set: vi.fn(async (projectNo: string, _confirm: string, policy: 'allowed' | 'disabled') => ({
          ...manualState(projectNo, policy),
          policySource: 'set' as const,
          written: true,
          changed: true,
        })),
      }
      h.board = { sync, manualRows }
      return { sync, manualRows }
    }

    beforeEach(() => {
      h.permissions = ['stock-prep:admin']
      localStorage.setItem('auth_token', 'synthetic-session-a')
    })
    afterEach(() => {
      h.board = null
      localStorage.removeItem('auth_token')
    })

    /** `seeded`: the board (a `projectNo` seed); otherwise the workspace mount (no seed). */
    function mountPanel(seeded = true) {
      const { sync, manualRows } = doubles()
      const board = reactive({ projectNo: PROJECT_A, scope: { ...SCOPE } })
      const Host = defineComponent({
        setup: () => () => vueH(StockPreparationProjectSyncPanel as Component, {
          ...(seeded ? { projectNo: board.projectNo } : {}),
          scope: board.scope,
          runVariant: 'pull',
        }),
      })
      app = createApp(Host)
      app.mount(container!)
      return { root: container!, board, sync, manualRows }
    }

    const q = (root: HTMLElement, id: string) => root.querySelector(`[data-testid="${id}"]`) as HTMLElement | null
    const press = async (root: HTMLElement, id: string) => {
      const button = q(root, id) as HTMLButtonElement | null
      expect(button, `${id} must render`).not.toBeNull()
      button!.click()
      await flushUi(12)
    }
    const typeInto = async (root: HTMLElement, id: string, value: string) => {
      const input = q(root, id) as HTMLInputElement
      input.value = value
      input.dispatchEvent(new Event('input'))
      await flushUi(12)
    }
    const reads = (manualRows: ReturnType<typeof doubles>['manualRows']) => manualRows.get.mock.calls.map((call) => call[0])
    const promptProjectNo = (root: HTMLElement) => q(root, 'stock-prep-project-manual-rows-project-no')?.textContent?.trim() ?? null
    const reminderCount = (root: HTMLElement) => q(root, 'stock-prep-project-manual-rows-count')?.getAttribute('data-count') ?? null
    const links = (root: HTMLElement) => Array.from(root.querySelectorAll('[data-testid="stock-prep-project-manual-rows-matched-link"]')).map((link) => link.getAttribute('href') ?? '')

    async function pullOnA() {
      const mounted = mountPanel()
      await flushUi(12)
      await press(mounted.root, 'stock-prep-project-sync-run')
      expect(mounted.sync.dryRun.mock.calls[0][0]).toBe(PROJECT_A)
      expect(q(mounted.root, 'stock-prep-project-sync-verdict')?.getAttribute('data-verdict')).toBe('imported')
      expect(reads(mounted.manualRows), 'the pull on A re-read A').toEqual([PROJECT_A, PROJECT_A])
      return mounted
    }

    it('BOARD-MR-0 the board mounts the section live, bound to the board project (nothing pulled yet)', async () => {
      const { root, manualRows } = mountPanel()
      await flushUi(12)
      expect(q(root, 'stock-prep-project-manual-rows'), 'the section is mounted and not inert').not.toBeNull()
      expect(reads(manualRows)).toEqual([PROJECT_A])
      expect(reminderCount(root)).toBe(String(ROWS[PROJECT_A]))
      await press(root, 'stock-prep-project-manual-rows-set')
      expect(promptProjectNo(root)).toBe(PROJECT_A)
    })

    it('BOARD-MR-1 after a pull on A, opening B shows B: its switch state, its reminder, its links — and a prompt names B', async () => {
      const { root, board, manualRows } = await pullOnA()
      expect(reminderCount(root)).toBe(String(ROWS[PROJECT_A]))
      expect(links(root).every((href) => href.includes('sheet_syn_a') && href.includes('rec_syn_a'))).toBe(true)
      board.projectNo = PROJECT_B
      await flushUi(12)
      expect(reads(manualRows).at(-1), 'the section re-read the board project').toBe(PROJECT_B)
      expect(reads(manualRows).slice(2).every((projectNo) => projectNo === PROJECT_B), 'nothing re-read A on B\'s board').toBe(true)
      expect(q(root, 'stock-prep-project-manual-rows-status')?.getAttribute('data-policy')).toBe('allowed')
      expect(reminderCount(root), 'B\'s reminder, not A\'s').toBe(String(ROWS[PROJECT_B]))
      const hrefs = links(root)
      expect(hrefs.length).toBe(1)
      expect(hrefs[0]).toContain('sheet_syn_b')
      expect(hrefs[0]).toContain('rec_syn_b')
      expect(hrefs[0]).not.toContain('_syn_a')
      await press(root, 'stock-prep-project-manual-rows-set')
      expect(promptProjectNo(root), 'a prompt opened on B names B').toBe(PROJECT_B)
    })

    it('BOARD-MR-2 an open prompt on A (after a pull on A) closes when the board opens B; nothing is written', async () => {
      const { root, board, manualRows } = await pullOnA()
      await press(root, 'stock-prep-project-manual-rows-set')
      await typeInto(root, 'stock-prep-project-manual-rows-input', PROJECT_A)
      board.projectNo = PROJECT_B
      await flushUi(12)
      expect(q(root, 'stock-prep-project-manual-rows-prompt'), 'no question about A on B\'s board').toBeNull()
      expect(manualRows.set).not.toHaveBeenCalled()
      // Reopened on B, the typed text is gone and the prompt is about B.
      await press(root, 'stock-prep-project-manual-rows-set')
      expect(promptProjectNo(root)).toBe(PROJECT_B)
      expect((q(root, 'stock-prep-project-manual-rows-input') as HTMLInputElement).value).toBe('')
    })

    it('BOARD-MR-3 an open prompt on A closes when another principal takes the session (notified); nothing is written', async () => {
      const { root, manualRows } = await pullOnA()
      await press(root, 'stock-prep-project-manual-rows-set')
      await typeInto(root, 'stock-prep-project-manual-rows-input', PROJECT_A)
      localStorage.setItem('auth_token', 'synthetic-session-other')
      notifyAuthPrincipalChange()
      await flushUi(12)
      expect(q(root, 'stock-prep-project-sync-verdict'), 'the panel itself invalidated').toBeNull()
      expect(q(root, 'stock-prep-project-manual-rows-prompt'), 'no question carried over to another principal').toBeNull()
      expect(manualRows.set).not.toHaveBeenCalled()
    })

    it('BOARD-MR-4 another tab replaced the session (no notification): the confirm click writes nothing and closes the prompt', async () => {
      const { root, manualRows } = await pullOnA()
      await press(root, 'stock-prep-project-manual-rows-set')
      await typeInto(root, 'stock-prep-project-manual-rows-input', PROJECT_A)
      localStorage.setItem('auth_token', 'synthetic-session-other-tab')
      await press(root, 'stock-prep-project-manual-rows-confirm')
      expect(manualRows.set).not.toHaveBeenCalled()
      expect(q(root, 'stock-prep-project-manual-rows-prompt')).toBeNull()
      expect(q(root, 'stock-prep-project-manual-rows-result')).toBeNull()
    })

    it('BOARD-MR-5 control: nothing changes — the confirm on A writes A once and reads it back', async () => {
      const { root, manualRows } = await pullOnA()
      await press(root, 'stock-prep-project-manual-rows-set')
      await typeInto(root, 'stock-prep-project-manual-rows-input', PROJECT_A)
      await press(root, 'stock-prep-project-manual-rows-confirm')
      expect(manualRows.set.mock.calls).toEqual([[PROJECT_A, PROJECT_A, 'disabled']])
      expect(q(root, 'stock-prep-project-manual-rows-result')?.getAttribute('data-result')).toBe('disabled')
      expect(q(root, 'stock-prep-project-manual-rows-status')?.getAttribute('data-policy')).toBe('disabled')
    })

    it('BOARD-MR-6 a pull the operator typed for another project on B\'s board leaves the section on B, and its report does not re-read it', async () => {
      const { root, board, sync, manualRows } = mountPanel()
      board.projectNo = PROJECT_B
      await flushUi(12)
      const before = reads(manualRows).length
      expect(reads(manualRows).at(-1)).toBe(PROJECT_B)
      await typeInto(root, 'stock-prep-project-sync-project-no', PROJECT_C)
      await press(root, 'stock-prep-project-sync-run')
      expect(sync.dryRun.mock.calls[0][0]).toBe(PROJECT_C)
      expect(q(root, 'stock-prep-project-sync-verdict')?.getAttribute('data-verdict')).toBe('imported')
      expect(q(root, 'stock-prep-project-sync-other-project')?.textContent).toContain(`这次操作的是项目 ${PROJECT_C}，当前打开的是 ${PROJECT_B}。`)
      expect(q(root, 'stock-prep-project-sync-open-multitable'), 'that link would open B').toBeNull()
      expect(q(root, 'stock-prep-project-sync-posture'), 'whether C may be exported is not known here').toBeNull()
      expect(reads(manualRows).length, 'C\'s report is not this section\'s run').toBe(before)
      expect(reminderCount(root)).toBe(String(ROWS[PROJECT_B]))
    })

    it('BOARD-MR-7 the workspace mount (no seed) follows the submitted run, as before', async () => {
      const { root, manualRows } = mountPanel(false)
      await flushUi(12)
      expect(reads(manualRows), 'no project yet, no read').toEqual([])
      await typeInto(root, 'stock-prep-project-sync-project-no', PROJECT_A)
      await press(root, 'stock-prep-project-sync-run')
      expect(reads(manualRows).at(-1)).toBe(PROJECT_A)
      expect(q(root, 'stock-prep-project-sync-other-project')).toBeNull()
      expect(reminderCount(root)).toBe(String(ROWS[PROJECT_A]))
    })
  })
})

// ---- 批次标识 BI-3 (R-65): the panel's after-apply line and the pull-batch refusal sentence ---------------------
//
//   PANEL-PB-OUTCOME  记为 / 并入 / 没有新增 / 未标记：原因 from the apply's own answer; nothing for not_installed (P-2)
//                     and nothing at all while the switch is off (no key).
//   PANEL-PB-REFUSAL  a write refused / stopped on a STOCK_PREP_PULL_BATCH_* code reads that code's plain sentence in
//                     step ③; after rows may have landed, no sentence on the panel claims nothing was written (C-5).
describe('StockPreparationProjectSyncPanel — 批次标识 lines (BI-3)', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    h.locale = 'zh-CN'
    h.permissions = ['integration:admin']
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

  async function runWith(overrides: Partial<StockPreparationProjectSyncApi>): Promise<HTMLElement> {
    if (app) app.unmount()
    container!.innerHTML = ''
    app = createApp(StockPreparationProjectSyncPanel as Component, { api: api(overrides) })
    app.mount(container!)
    const root = container!
    const input = root.querySelector('[data-testid="stock-prep-project-sync-project-no"]') as HTMLInputElement
    input.value = PROJECT_NO
    input.dispatchEvent(new Event('input'))
    await nextTick()
    ;(root.querySelector('[data-testid="stock-prep-project-sync-run"]') as HTMLButtonElement).click()
    await flushUi(10)
    return root
  }

  function appliedWith(pullBatch: unknown): Partial<StockPreparationProjectSyncApi> {
    return {
      apply: vi.fn().mockResolvedValue({
        status: 'succeeded',
        apply: { counts: { created: 3, updated: 2, inactive: 0, skipped: 7, held: 0, failed: 0 } },
        ...(pullBatch === undefined ? {} : { pullBatch }),
      }),
    }
  }

  it('PANEL-PB-OUTCOME: each answer says how the write was recorded; not_installed and absent say nothing', async () => {
    const cases: Array<[unknown, string | null, string | null]> = [
      [{ stamped: true, label: '第2批（2026-11-08）', batchNo: 2, joined: false, createdRowCount: 3 }, 'stamped', '本次新增 3 行，记为 第2批（2026-11-08）'],
      [{ stamped: true, label: '第2批（2026-11-08）', batchNo: 2, joined: true, createdRowCount: 1 }, 'stamped', '本次新增 1 行，并入 第2批（2026-11-08）（同一次拉取的重试）'],
      [{ stamped: false, reason: 'no_creates' }, 'no_creates', '本次没有新增物料，不产生新的拉取批次'],
      [{ stamped: false, reason: 'history_gap', gapRows: 4 }, 'unstamped', '本次未标记批次：有 4 行未登记批次，需要管理员补登记'],
      [{ stamped: false, reason: 'some_future_reason' }, 'unstamped', '本次未标记批次：其他原因'],
      [{ stamped: false, reason: 'not_installed' }, null, null],
      [undefined, null, null],
    ]
    let offText: string | null = null
    for (const [pullBatch, kind, zh] of cases) {
      const root = await runWith(appliedWith(pullBatch))
      expect(root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')?.getAttribute('data-verdict')).toBe('imported')
      const line = root.querySelector('[data-testid="stock-prep-project-sync-pull-batch"]')
      if (zh === null) {
        expect(line, JSON.stringify(pullBatch)).toBeNull()
        expect(root.textContent ?? '').not.toContain('批次标识')
        if (pullBatch === undefined) offText = root.textContent ?? ''
      } else {
        expect(line?.textContent?.trim()).toBe(zh)
        expect(line?.getAttribute('data-pull-batch')).toBe(kind)
      }
      // The raw unknown token is never carried onto the panel.
      expect(root.textContent ?? '').not.toContain('some_future_reason')
    }
    // Switch off (no key) and not_installed render the same panel text.
    const notInstalled = await runWith(appliedWith({ stamped: false, reason: 'not_installed' }))
    expect(notInstalled.textContent ?? '').toBe(offText)
  })

  it('keeps an already-confirmed reduction blocked at apply without retrying, archiving or reporting success', async () => {
    const code = 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED'
    const detailReason = 'reduction_requires_review'
    const apply = vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(409, '/apply', {
      code, detailReason, detailPartial: false,
    }))
    const archive = vi.fn()
    const root = await runWith({ apply, archive })
    expect(apply).toHaveBeenCalledTimes(1)
    expect(archive).not.toHaveBeenCalled()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')?.getAttribute('data-verdict')).toBe('blocked')
    const step = root.querySelector('[data-testid="stock-prep-project-sync-step"][data-step="apply"]')
    expect(step?.textContent).toContain('本次拉取未写入，原数量保留')
    expect(step?.textContent).toContain('请在备料表中按型号核对完成情况')
    expect(step?.textContent).not.toContain('再点一次同步')
    expect(step?.textContent).not.toContain(detailReason)

    const unrelated = await runWith({ apply: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(409, '/apply', {
      code, detailReason: 'record_unbound', detailPartial: false,
    })) })
    expect(unrelated.querySelector('[data-step="apply"]')?.textContent).toContain('这一步没有写成,数据没有变化')
  })

  it.each([
    { status: 504 },
    { status: 409, code: 'TABLE_ACTION_DRY_RUN_TOKEN_INVALID' },
    { status: 409, code: 'STOCK_PREP_PROJECT_WRITE_LOCKED' },
    { status: 409, code: 'STOCK_PREP_PROJECT_WRITE_LOCKED', detailReason: 'contention' },
  ].flatMap(answer => [
    { answer, locale: 'zh-CN', falseClaims: ['写入没有完成', '停了下来', '没写进去', '没有变化', '没有写', '还没拉过', '失败 1', '✖', 'FAIL 1'],
      said: '没有等到写入结果', progress: '看不到进度', badge: '待核对' },
    { answer, locale: 'en', falseClaims: ['did not finish', 'stopped part-way', 'could not be written', 'nothing was changed', 'no data was changed', 'othing was written', 'did not write', 'Not pulled yet', 'Failed', '✖', 'FAIL 1'],
      said: 'No answer to the write came back', progress: 'Progress not visible', badge: 'To be checked' },
  ]))('a write whose answer was lost: the whole panel says it is not known, nowhere that it failed or stopped ($locale, $answer)', async ({ answer, locale, falseClaims, said, progress, badge }) => {
    const before = h.locale
    h.locale = locale
    try {
      const { status, ...options } = answer
      const root = await runWith({ apply: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(status, '/apply', options)) })
      const verdict = root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')
      expect(verdict?.getAttribute('data-verdict')).toBe('write_unconfirmed')
      expect(verdict?.textContent).toContain(said)
      expect(verdict?.textContent).toContain(`${locale === 'zh-CN' ? '失败' : 'FAIL'} 0 · ${badge} 1`)
      expect(root.textContent).not.toMatch(/失败(?! 0)/)
      expect(root.querySelector('[data-step="apply"] .sp-sync__status')?.textContent).toBe(badge)
      expect(root.querySelector('[data-testid="stock-prep-project-sync-posture"]')?.textContent).toContain(progress)
      for (const claim of falseClaims) expect(root.textContent).not.toContain(claim)
    } finally {
      h.locale = before
    }
  })

  it('PANEL-PB-REFUSAL: the step reads the pull-batch code; a stop after rows landed never says nothing was written', async () => {
    const stop = (status: number, code: string, detailPartial: boolean, detailReason?: string) => ({
      apply: vi.fn().mockRejectedValue(new StockPreparationProjectSyncCallError(status, '/apply', { code, detailPartial, ...(detailReason ? { detailReason } : {}) })),
    })

    let root = await runWith(stop(409, 'STOCK_PREP_PULL_BATCH_INSTALL_IN_PROGRESS', false))
    let refusal = root.querySelector('[data-testid="stock-prep-project-sync-pull-batch-refusal"]')
    expect(refusal?.textContent).toBe('这张表正在安装批次列,安装完成前不能拉取;这次没有写入。')
    expect(refusal?.getAttribute('data-pull-batch-code')).toBe('STOCK_PREP_PULL_BATCH_INSTALL_IN_PROGRESS')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-step-next"]')?.textContent).toContain('请等安装完成后再拉取')
    expect(root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')?.getAttribute('data-verdict')).toBe('blocked')

    root = await runWith(stop(409, 'STOCK_PREP_PULL_BATCH_CONFLICT', false, 'settings_changed'))
    refusal = root.querySelector('[data-testid="stock-prep-project-sync-pull-batch-refusal"]')
    expect(refusal?.textContent).toBe('这张表的「首次批次」规则刚被修改,这次拉取停了下来。')

    for (const code of ['STOCK_PREP_PULL_BATCH_STORE_FAILED', 'STOCK_PREP_PULL_BATCH_INSTALL_IN_PROGRESS']) {
      root = await runWith(stop(code.endsWith('STORE_FAILED') ? 503 : 409, code, true))
      expect(root.querySelector('[data-testid="stock-prep-project-sync-verdict"]')?.getAttribute('data-verdict'), code).toBe('interrupted')
      refusal = root.querySelector('[data-testid="stock-prep-project-sync-pull-batch-refusal"]')
      expect(refusal?.textContent).toBe('写入中途因批次标识停了下来，可能已写进一部分行（已写入的行不会重复写）。')
      const steps = Array.from(root.querySelectorAll('[data-testid="stock-prep-project-sync-step"]')).map((step) => step.textContent ?? '').join('\n')
      expect(steps, code).not.toContain('数据没有变化')
      expect(steps, code).not.toContain('没有写入')
    }

    // Control: a write failure outside the family keeps WRITE_FAILED's own sentence and no refusal anchor.
    root = await runWith(stop(500, 'SOME_OTHER_FAILURE', false))
    expect(root.querySelector('[data-testid="stock-prep-project-sync-pull-batch-refusal"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-project-sync-step"][data-step="apply"]')?.textContent).toContain('这一步没有写成,数据没有变化')
  })
})

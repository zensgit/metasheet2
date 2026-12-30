import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import type { IntegrationScope } from '../src/services/integration/workbench'
import StockPreparationProjectBatches from '../src/components/integration/stockPreparation/StockPreparationProjectBatches.vue'

const calls = vi.hoisted(() => ({
  list: vi.fn(), received: vi.fn(), history: vi.fn(), changes: vi.fn(), target: vi.fn(), context: vi.fn(), rules: vi.fn(), fillProgress: vi.fn(),
}))
vi.mock('../src/services/integration/stockPreparation/batchFillProgress', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/integration/stockPreparation/batchFillProgress')>(),
  readStockPreparationBatchFillProgress: calls.fillProgress,
}))
vi.mock('../src/services/integration/stockPreparation/projectTarget', () => ({
  createStockPreparationProjectTargetApi: () => ({ get: calls.target }),
  readVerifiedTodoContext: calls.context,
}))
vi.mock('../src/services/integration/stockPreparation/materialChangeRules', () => ({
  createMaterialRulesApi: () => ({ read: calls.rules }),
}))
const locale = ref('zh-CN')
vi.mock('../src/composables/useLocale', () => ({ useLocale: () => ({ locale }) }))
vi.mock('../src/services/integration/stockPreparation/bomSnapshotDiff', async importOriginal => ({
  ...await importOriginal<typeof import('../src/services/integration/stockPreparation/bomSnapshotDiff')>(),
  listStockPreparationProjectBatches: calls.list,
  getStockPreparationSnapshotReceivedLines: calls.received,
  getStockPreparationSnapshotDispatchHistory: calls.history,
  getStockPreparationSnapshotChanges: calls.changes,
}))

const batch = { snapshotBatchId: 'syn-a', snapshotVersion: 3 }
const first = { batches: [batch], page: { index: 0, next: 1 } }
const olderBatch = { snapshotBatchId: 'syn-older', snapshotVersion: 2 }
const olderPage = { batches: [olderBatch], page: { index: 1, next: null } }
const received = { ...batch, receivedCount: 1, page: { index: 0, count: 1, next: null }, rows: [
  { snapshotLineId: 'private', componentCode: 'SYN-CODE', componentName: null, specification: 'SYN-M1', receivedQuantity: 5, designUnit: '件' },
] }
const batchChanges = {
  ...batch, baseSnapshotVersion: 2, counts: { added: 0, removed: 0, increased: 0, decreased: 0, specChanged: 1 }, reviewCount: 0,
  page: { index: 0, count: 1, next: null }, rows: [{
    snapshotLineId: 'private', componentCode: 'SYN-CODE', changes: ['specChanged'],
    beforeQuantity: 5, afterQuantity: 5, beforeSpecification: 'SYN-M0', afterSpecification: 'SYN-M1', designUnit: '件',
  }],
}
const protectedSpecReview = { snapshotLineId: received.rows[0].snapshotLineId, confirmedAt: '2026-12-20T03:00:00.000Z',
  invalidatedAt: '2026-12-20T03:02:00.000Z', deferredAt: '2026-12-20T03:05:00.000Z' }

const registeredTarget = { projectNo: 'SYN-A', registrationId: 'syn-registration-a', sheetId: 'syn-sheet-a' }
const targetState = { status: 'active', sheetId: registeredTarget.sheetId, viewId: 'syn-main-a', todoViewId: 'syn-pending-a' }
const rulesState = { status: 'active', projectNo: 'SYN-A', targetId: registeredTarget.registrationId, sheetId: registeredTarget.sheetId }
const receiptRows = ['first', 'second'].map((suffix, index) => ({
  snapshotLineId: `syn-line-${suffix}`, recordId: `syn-record-${suffix}`, componentCode: `SYN-CODE-${index + 1}`,
  designUnit: '件', receivedQuantity: 5, comparisonQuantity: null, dispatchedQuantity: 5, mode: 'independent',
}))
const dispatchHistory = { ...batch, registeredTarget, dispatchedCount: receiptRows.length, rows: receiptRows }
const fillProgress = { recordCount: 2, visibleCount: 1, visibleIds: [receiptRows[0].recordId], roles: [
  { key: 'purchasing', title: { zh: '采购', en: 'Purchasing' }, mine: true, filled: 1, pendingIds: [] },
  { key: 'planning', title: { zh: '计划', en: 'Planning' }, mine: false, filled: 0, pendingIds: [receiptRows[0].recordId] },
] }

describe('registered project batch picker', () => {
  let app: App
  let router: Router
  let root: HTMLDivElement
  const projectNo = ref('SYN-A')
  const scope = ref<IntegrationScope>({})
  const processingHistoryRevision = ref(0)
  const receivedArchiveRevision = ref(0)
  const picker = ref<InstanceType<typeof StockPreparationProjectBatches> | null>(null)
  let current = true
  const el = (suffix: string) => root.querySelector<HTMLButtonElement>(`[data-testid="stock-prep-${suffix}"]`)
  async function flush() {
    await nextTick()
    await Promise.resolve()
    await nextTick()
  }
  async function press(suffix: string) {
    el(suffix)!.click()
    await flush()
    // A progress read first refreshes the receipt, then awaits the native read.
    if (suffix === 'dispatch-fill-progress-open' || suffix === 'dispatch-fill-progress-refresh') await flush()
  }
  async function select(snapshotBatchId = batch.snapshotBatchId) {
    const picker = root.querySelector<HTMLSelectElement>('select')!
    picker.value = snapshotBatchId
    picker.dispatchEvent(new Event('change'))
    await flush()
  }
  async function showDispatchHistory(history = dispatchHistory) {
    calls.history.mockResolvedValue(history)
    await press('project-batches-open')
    await select()
    await press('dispatch-history-load')
  }
  async function openOlderReceipt() {
    calls.list.mockResolvedValueOnce(first).mockResolvedValueOnce(olderPage)
    calls.history.mockResolvedValueOnce({ ...dispatchHistory, ...olderBatch })
    await press('project-batches-open')
    await press('project-batches-next')
    await select(olderBatch.snapshotBatchId)
    await press('dispatch-history-load')
    await press('dispatch-open-record')
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/multitable/syn-sheet-a/syn-pending-a?recordId=syn-record-first'))
  }

  beforeEach(async () => {
    localStorage.removeItem('workspaceId')
    current = true
    locale.value = 'zh-CN'
    projectNo.value = 'SYN-A'
    scope.value = {}
    processingHistoryRevision.value = 0
    receivedArchiveRevision.value = 0
    calls.list.mockReset().mockResolvedValue(first)
    calls.received.mockReset().mockResolvedValue(received)
    calls.history.mockReset()
    calls.changes.mockReset()
    calls.target.mockReset().mockResolvedValue(targetState)
    calls.context.mockReset().mockResolvedValue(true)
    calls.rules.mockReset().mockResolvedValue(rulesState)
    calls.fillProgress.mockReset().mockResolvedValue(fillProgress)
    router = createRouter({ history: createMemoryHistory(), routes: [
      { path: '/', name: 'integration-stock-preparation', component: { render: () => h(StockPreparationProjectBatches, {
        projectNo: projectNo.value, isCurrent: () => current, scope: scope.value,
        processingHistoryRevision: processingHistoryRevision.value,
        receivedArchiveRevision: receivedArchiveRevision.value,
        ref: picker,
      }) } },
      { path: '/multitable/:sheetId/:viewId', name: 'multitable', component: { render: () => null } },
    ] })
    await router.push('/')
    root = document.createElement('div')
    document.body.appendChild(root)
    app = createApp(() => h(RouterView))
    app.use(router)
    app.mount(root)
  })
  afterEach(() => {
    app.unmount()
    notifyAuthPrincipalChange()
    root.remove()
    localStorage.removeItem('workspaceId')
  })

  it('opens the three batch details together only on demand and does not reread loaded or pending sections', async () => {
    let finishReceived!: (value: unknown) => void
    let finishChanges!: (value: unknown) => void
    let finishHistory!: (value: unknown) => void
    calls.received.mockImplementationOnce(() => new Promise(resolve => { finishReceived = resolve }))
    calls.changes.mockImplementationOnce(() => new Promise(resolve => { finishChanges = resolve }))
    calls.history.mockImplementationOnce(() => new Promise(resolve => { finishHistory = resolve }))
    await press('project-batches-open')
    expect(el('project-batches-detail-open')).toBeNull()
    await select()
    for (const read of [calls.received, calls.changes, calls.history]) expect(read).not.toHaveBeenCalled()

    await press('project-batches-detail-open')
    expect(calls.received).toHaveBeenCalledWith(batch, 0, { registeredProjectNo: 'SYN-A' })
    expect(calls.changes).toHaveBeenCalledWith(batch, 0)
    expect(calls.history).toHaveBeenCalledWith(batch.snapshotBatchId, batch.snapshotVersion, { registeredProjectNo: 'SYN-A' })
    expect(el('project-batches-detail-open')?.disabled).toBe(true)
    await press('project-batches-detail-open')
    finishReceived({ ...received, protectedSpecReviews: [protectedSpecReview] })
    finishChanges(batchChanges)
    finishHistory(dispatchHistory)
    await flush()

    expect(el('received-lines')?.textContent).toContain('SYN-CODE')
    expect(el('protected-spec-review')?.textContent).toContain('原规格受保护')
    expect(el('batch-changes')?.textContent).toContain('SYN-M0 → SYN-M1')
    expect(el('dispatch-history')?.textContent).toContain(receiptRows[0].componentCode)
    expect(el('project-batches-detail-open')?.disabled).toBe(true)
    expect(el('dispatch-history-load')?.textContent).toContain('刷新下发记录')
    for (const read of [calls.received, calls.changes, calls.history]) expect(read).toHaveBeenCalledTimes(1)
    for (const read of [calls.target, calls.context, calls.rules, calls.fillProgress]) expect(read).not.toHaveBeenCalled()
  })

  it('retries only missing batch details and leaves individual controls available', async () => {
    calls.changes.mockRejectedValueOnce({ status: 503 }).mockResolvedValueOnce(batchChanges)
    calls.history.mockResolvedValue(dispatchHistory)
    await press('project-batches-open')
    await select()
    await press('project-batches-detail-open')
    expect(el('received-lines')).not.toBeNull()
    expect(el('dispatch-history')).not.toBeNull()
    expect(el('batch-changes')).toBeNull()
    expect(el('batch-changes-load')?.disabled).toBe(false)
    expect(root.textContent).toContain('暂时无法核对本批变更')

    await press('project-batches-detail-open')
    expect(el('batch-changes')?.textContent).toContain('SYN-M0 → SYN-M1')
    expect(calls.changes).toHaveBeenCalledTimes(2)
    expect(calls.received).toHaveBeenCalledTimes(1)
    expect(calls.history).toHaveBeenCalledTimes(1)
    expect(calls.fillProgress).not.toHaveBeenCalled()
  })

  it('retires a basis link while newer archive membership is being read', async () => {
    let finishList!: (page: typeof first) => void
    calls.list
      .mockResolvedValueOnce({ ...first, batches: [batch, olderBatch] })
      .mockImplementationOnce(() => new Promise(resolve => { finishList = resolve }))
    calls.history.mockResolvedValue({ ...dispatchHistory, dispatchedCount: 1, rows: [{
      ...receiptRows[0],
      comparisonBasisBatchVersion: olderBatch.snapshotVersion,
      comparisonQuantity: 4,
      dispatchedQuantity: 1,
      mode: 'supplement',
    }] })
    await press('project-batches-open')
    await select()
    await press('dispatch-history-load')
    const button = el('history-open-dispatch-basis')!
    expect(button.textContent?.trim()).toBe('查看第 2 批基准')

    receivedArchiveRevision.value = 1
    await flush()
    expect(el('history-open-dispatch-basis')).toBeNull()
    expect(el('dispatch-history')?.textContent).toContain('第 2 批独立需求')
    finishList(first)
    await flush()
    expect(root.querySelector<HTMLSelectElement>('select')?.value).toBe(batch.snapshotBatchId)
    expect(el('history-open-dispatch-basis')).toBeNull()
    expect(calls.history).toHaveBeenCalledTimes(1)
    expect(calls.received).not.toHaveBeenCalled()
    expect(calls.changes).not.toHaveBeenCalled()
  })

  it('drops pending batch detail responses after a rapid selection away and back', async () => {
    let finishReceived!: (value: unknown) => void
    let finishChanges!: (value: unknown) => void
    let finishHistory!: (value: unknown) => void
    calls.list.mockResolvedValueOnce({ batches: [batch, olderBatch], page: { index: 0, next: null } })
    calls.received.mockImplementationOnce(() => new Promise(resolve => { finishReceived = resolve })).mockResolvedValueOnce(received)
    calls.changes.mockImplementationOnce(() => new Promise(resolve => { finishChanges = resolve })).mockResolvedValueOnce(batchChanges)
    calls.history.mockImplementationOnce(() => new Promise(resolve => { finishHistory = resolve })).mockResolvedValueOnce(dispatchHistory)
    await press('project-batches-open')
    await select()
    await press('project-batches-detail-open')

    const picker = root.querySelector<HTMLSelectElement>('select')!
    picker.value = olderBatch.snapshotBatchId
    picker.dispatchEvent(new Event('change'))
    picker.value = batch.snapshotBatchId
    picker.dispatchEvent(new Event('change'))
    await flush()
    await press('project-batches-detail-open')
    finishReceived({ ...received, rows: [{ ...received.rows[0], componentCode: 'SYN-STALE-RECEIVED' }] })
    finishChanges({ ...batchChanges, rows: [{ ...batchChanges.rows[0], componentCode: 'SYN-STALE-CHANGE' }] })
    finishHistory({ ...dispatchHistory, rows: [{ ...receiptRows[0], componentCode: 'SYN-STALE-RECEIPT' }] })
    await flush()

    expect(el('received-lines')?.textContent).toContain('SYN-CODE')
    expect(el('batch-changes')?.textContent).toContain('SYN-CODE')
    expect(el('dispatch-history')?.textContent).toContain(receiptRows[0].componentCode)
    expect(root.textContent).not.toContain('SYN-STALE')
    for (const read of [calls.received, calls.changes, calls.history]) expect(read).toHaveBeenCalledTimes(2)
  })

  it.each([401, 403])('withdraws the batch picker and ignores other pending details on a current %s denial', async status => {
    let finishReceived!: (value: unknown) => void
    let finishHistory!: (value: unknown) => void
    calls.received.mockImplementationOnce(() => new Promise(resolve => { finishReceived = resolve }))
    calls.changes.mockRejectedValueOnce({ status, message: 'SYNTHETIC-PRIVATE' })
    calls.history.mockImplementationOnce(() => new Promise(resolve => { finishHistory = resolve }))
    await press('project-batches-open')
    await select()
    await press('project-batches-detail-open')
    expect(root.querySelector('select')).toBeNull()
    expect(el('project-batches-detail-open')).toBeNull()
    finishReceived(received)
    finishHistory(dispatchHistory)
    await flush()
    expect(el('received-lines')).toBeNull()
    expect(el('batch-changes')).toBeNull()
    expect(el('dispatch-history')).toBeNull()
    expect(root.textContent).not.toMatch(/SYN-CODE|SYNTHETIC-PRIVATE/)
  })

  it('resets a selection before changing pages and uses the page provided by the service', async () => {
    expect(calls.list).not.toHaveBeenCalled()
    await press('project-batches-open')
    expect(calls.list).toHaveBeenCalledWith('SYN-A', 0)
    await select()
    expect(calls.received).not.toHaveBeenCalled()
    await press('received-lines-load')
    expect(calls.received).toHaveBeenCalledWith(batch, 0, { registeredProjectNo: 'SYN-A' })
    expect(root.textContent).toContain('SYN-CODE')
    calls.list.mockResolvedValueOnce({ batches: [{ snapshotBatchId: 'syn-b', snapshotVersion: 2 }], page: { index: 1, next: null } })
    await press('project-batches-next')
    expect(calls.list).toHaveBeenLastCalledWith('SYN-A', 1)
    expect(root.textContent).not.toContain('SYN-CODE')
    expect(root.textContent).toContain('第 2 批')
    expect(el('project-batches-next')?.disabled).toBe(true)
    await press('project-batches-prev')
    expect(calls.list).toHaveBeenLastCalledWith('SYN-A', 0)
    expect(root.querySelector('select')?.value).toBe('')
    expect(calls.history).not.toHaveBeenCalled()
  })

  it('opens the registered picker on demand, preserving the current selection and page', async () => {
    expect(picker.value).not.toBeNull()
    expect(calls.list).not.toHaveBeenCalled()
    current = false
    picker.value?.openProjectBatches()
    await flush()
    expect(calls.list).not.toHaveBeenCalled()
    expect(el('project-batches-open')?.getAttribute('aria-expanded')).toBe('false')

    current = true
    picker.value?.openProjectBatches()
    await flush()
    expect(calls.list).toHaveBeenCalledOnce()
    expect(calls.list).toHaveBeenLastCalledWith('SYN-A', 0)
    expect(document.activeElement).toBe(el('project-batches-open'))

    calls.list.mockResolvedValueOnce(olderPage)
    await press('project-batches-next')
    await select(olderBatch.snapshotBatchId)
    picker.value?.openProjectBatches()
    await flush()
    expect(calls.list).toHaveBeenCalledTimes(2)
    expect(calls.list).toHaveBeenLastCalledWith('SYN-A', 1)
    expect(root.querySelector('select')?.value).toBe(olderBatch.snapshotBatchId)
    expect(el('project-batches-open')?.getAttribute('aria-expanded')).toBe('true')

    current = false
    picker.value?.openProjectBatches()
    await flush()
    expect(calls.list).toHaveBeenCalledTimes(2)
    expect(root.querySelector('select')).toBeNull()
  })

  it('cannot reopen a late list after a project switch or when pull access is lost', async () => {
    let finish!: (value: unknown) => void
    calls.list.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await press('project-batches-open')
    projectNo.value = 'SYN-B'
    await flush()
    finish(first)
    await flush()
    expect(root.querySelector('select')).toBeNull()
    current = false
    await press('project-batches-open')
    expect(calls.list).toHaveBeenCalledTimes(1)
    current = true
    await press('project-batches-open')
    expect(calls.list).toHaveBeenLastCalledWith('SYN-B', 0)
  })

  it('only re-reads the archive after a new receipt while the batch picker is open', async () => {
    receivedArchiveRevision.value++
    await flush()
    expect(calls.list).not.toHaveBeenCalled()

    await press('project-batches-open')
    const newBatch = { snapshotBatchId: 'syn-new', snapshotVersion: 4 }
    calls.list.mockResolvedValueOnce({ ...first, batches: [newBatch, batch] })
    receivedArchiveRevision.value++
    await flush()

    expect(calls.list.mock.calls).toEqual([['SYN-A', 0], ['SYN-A', 0]])
    const picker = root.querySelector('select')!
    expect(Array.from(picker.options, option => option.value)).toEqual(['', newBatch.snapshotBatchId, batch.snapshotBatchId])
    expect(picker.value).toBe('')
    expect(calls.received).not.toHaveBeenCalled()
    expect(calls.history).not.toHaveBeenCalled()
  })

  it('re-reads the current archive page and keeps the verified batch and open details', async () => {
    const otherBatch = { snapshotBatchId: 'syn-other', snapshotVersion: 1 }
    let finishProgress!: (value: unknown) => void
    calls.list.mockResolvedValueOnce(first).mockResolvedValueOnce(olderPage)
      .mockResolvedValueOnce({ ...olderPage, batches: [otherBatch, { ...olderBatch }] })
    calls.received.mockResolvedValueOnce({ ...received, ...olderBatch })
    calls.history.mockResolvedValue({ ...dispatchHistory, ...olderBatch })
    calls.fillProgress.mockImplementationOnce(() => new Promise(resolve => { finishProgress = resolve }))
    await press('project-batches-open')
    await press('project-batches-next')
    await select(olderBatch.snapshotBatchId)
    await press('received-lines-load')
    await press('dispatch-history-load')
    expect(el('received-lines')?.textContent).toContain('SYN-CODE')
    expect(el('dispatch-history')?.textContent).toContain(receiptRows[0].componentCode)
    await press('dispatch-fill-progress-open')
    expect(calls.fillProgress).toHaveBeenCalledTimes(1)

    receivedArchiveRevision.value++
    await flush()

    expect(calls.list.mock.calls).toEqual([['SYN-A', 0], ['SYN-A', 1], ['SYN-A', 1]])
    const picker = root.querySelector('select')!
    expect(Array.from(picker.options, option => option.value)).toEqual(['', otherBatch.snapshotBatchId, olderBatch.snapshotBatchId])
    expect(picker.value).toBe(olderBatch.snapshotBatchId)
    expect(el('received-lines')?.textContent).toContain('SYN-CODE')
    expect(el('dispatch-history')?.textContent).toContain(receiptRows[0].componentCode)
    expect(calls.received).toHaveBeenCalledTimes(1)
    expect(calls.history).toHaveBeenCalledTimes(2)

    finishProgress(fillProgress)
    await flush()
    expect(el('dispatch-fill-progress')?.textContent).toContain('共 2 条已下发记录')
  })

  it.each([
    { reason: 'missing', batches: [olderBatch] },
    { reason: 'version no longer matches', batches: [{ ...batch, snapshotVersion: 4 }, olderBatch] },
  ])('clears a selected batch that is $reason after re-reading the archive', async ({ batches }) => {
    await press('project-batches-open')
    await select()
    await press('received-lines-load')
    expect(el('received-lines')?.textContent).toContain('SYN-CODE')
    calls.list.mockResolvedValueOnce({ ...first, batches })

    receivedArchiveRevision.value++
    await flush()

    expect(root.querySelector('select')?.value).toBe('')
    expect(el('received-lines')).toBeNull()
    expect(calls.received).toHaveBeenCalledTimes(1)
    expect(calls.history).not.toHaveBeenCalled()
  })

  it.each(['closing the picker', 'switching projects', 'changing principal', 'losing permission'])(
    'discards a late refreshed page after %s', async changed => {
      await press('project-batches-open')
      await select()
      await press('received-lines-load')
      let finish!: (value: unknown) => void
      calls.list.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      receivedArchiveRevision.value++
      await flush()
      expect(calls.list).toHaveBeenCalledTimes(2)

      if (changed === 'closing the picker') await press('project-batches-open')
      if (changed === 'switching projects') projectNo.value = 'SYN-B'
      if (changed === 'changing principal') notifyAuthPrincipalChange()
      if (changed === 'losing permission') current = false
      await flush()
      finish(olderPage)
      await flush()

      expect(el('project-batches-open')?.getAttribute('aria-expanded')).toBe('false')
      expect(root.querySelector('select')).toBeNull()
      expect(el('received-lines')).toBeNull()
      expect(calls.received).toHaveBeenCalledTimes(1)
    },
  )

  it('keeps the newly opened project version and ignores a late raw processing response from the previous project', async () => {
    let finish!: (value: unknown) => void
    const otherBatch = { snapshotBatchId: 'syn-other-project', snapshotVersion: batch.snapshotVersion }
    const row = received.rows[0]
    calls.received.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({ ...received, ...otherBatch, rows: [{ ...row, snapshotLineId: 'other-line', sourceVersion: 'SYN-B-V3' }] })
    await press('project-batches-open')
    await select()
    await press('received-lines-load')

    projectNo.value = 'SYN-B'
    calls.list.mockResolvedValueOnce({ ...first, batches: [otherBatch] })
    await flush()
    await press('project-batches-open')
    await select(otherBatch.snapshotBatchId)
    await press('received-lines-load')
    await press('received-source-version-toggle')

    finish({
      ...received,
      rows: [{ ...row, sourceVersion: 'SYN-A-V3' }],
      standaloneDeferrals: [{ snapshotLineId: row.snapshotLineId, deferredAt: '2026-12-20T03:05:00.000Z' }],
    })
    await flush()

    expect(calls.received.mock.calls).toEqual([
      [batch, 0, { registeredProjectNo: 'SYN-A' }],
      [otherBatch, 0, { registeredProjectNo: 'SYN-B' }],
    ])
    expect(el('received-source-version')?.textContent).toBe('SYN-B-V3')
    expect(root.textContent).not.toContain('SYN-A-V3')
    expect(el('locate-received-line')).toBeNull()
    expect(el('protected-spec-reviews')).toBeNull()
  })

  it.each([401, 403])('withdraws batch selection and details on a current %s archive denial', async status => {
    await press('project-batches-open')
    await select()
    await press('received-lines-load')
    calls.list.mockRejectedValueOnce({ status, message: 'SYNTHETIC-PRIVATE' })

    receivedArchiveRevision.value++
    await flush()

    expect(root.querySelector('select')).toBeNull()
    expect(el('received-lines')).toBeNull()
    expect(root.textContent).not.toMatch(/SYN-CODE|SYNTHETIC-PRIVATE/)
  })

  it('re-reads after an archive revision received while the picker is opening', async () => {
    let finish!: (value: unknown) => void
    const newBatch = { snapshotBatchId: 'syn-new', snapshotVersion: 4 }
    calls.list.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({ ...first, batches: [newBatch, batch] })
    await press('project-batches-open')

    receivedArchiveRevision.value++
    await flush()
    receivedArchiveRevision.value++
    await flush()
    expect(calls.list).toHaveBeenCalledTimes(1)
    finish(first)
    await vi.waitFor(() => expect(root.querySelector(`option[value="${newBatch.snapshotBatchId}"]`)).not.toBeNull())

    expect(calls.list.mock.calls).toEqual([['SYN-A', 0], ['SYN-A', 0]])
    expect(root.querySelector('select')?.value).toBe('')
  })

  it('keeps the manually selected page when a background archive refresh finishes late', async () => {
    let finish!: (value: unknown) => void
    calls.list.mockResolvedValueOnce(first)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce(olderPage)
    await press('project-batches-open')

    receivedArchiveRevision.value++
    await flush()
    expect(calls.list.mock.calls).toEqual([['SYN-A', 0], ['SYN-A', 0]])
    await press('project-batches-next')
    await select(olderBatch.snapshotBatchId)
    finish(first)
    await flush()

    expect(calls.list.mock.calls).toEqual([['SYN-A', 0], ['SYN-A', 0], ['SYN-A', 1]])
    expect(root.querySelector('select')?.value).toBe(olderBatch.snapshotBatchId)
    expect(root.querySelector(`option[value="${batch.snapshotBatchId}"]`)).toBeNull()
  })

  it('offers a retry for the failed current page and keeps its results unselected', async () => {
    calls.list.mockResolvedValueOnce(first).mockResolvedValueOnce(olderPage)
      .mockRejectedValueOnce({ status: 503, message: 'SYNTHETIC-PRIVATE' })
      .mockResolvedValueOnce(olderPage)
    calls.received.mockResolvedValueOnce({ ...received, ...olderBatch })
    await press('project-batches-open')
    await press('project-batches-next')
    await select(olderBatch.snapshotBatchId)
    await press('received-lines-load')

    receivedArchiveRevision.value++
    await flush()
    expect(root.querySelector('select')).toBeNull()
    expect(root.textContent).not.toMatch(/SYN-CODE|SYNTHETIC-PRIVATE/)
    el('project-batches-unavailable')!.querySelector('button')!.click()
    await flush()

    expect(calls.list.mock.calls).toEqual([['SYN-A', 0], ['SYN-A', 1], ['SYN-A', 1], ['SYN-A', 1]])
    expect(root.querySelector('select')?.value).toBe('')
    expect(root.querySelector(`option[value="${olderBatch.snapshotBatchId}"]`)).not.toBeNull()
  })

  it('shows archived source versions on demand from the loaded raw page and resets the column on reload or paging', async () => {
    const firstRow = { ...received.rows[0], sourceVersion: 'SYN-V2' }
    const blankRow = { ...received.rows[0], snapshotLineId: 'syn-no-version', sourceVersion: null }
    const firstReceived = { ...received, receivedCount: 101, page: { index: 0, count: 2, next: 1 }, rows: [firstRow, blankRow] }
    const nextReceived = { ...received, receivedCount: 101, page: { index: 1, count: 2, next: null } }
    calls.received.mockResolvedValueOnce(firstReceived).mockResolvedValueOnce(nextReceived).mockResolvedValueOnce(firstReceived)
    const toggle = 'received-source-version-toggle'
    const columnCount = () => el('received-lines')?.querySelectorAll('th').length
    await press('project-batches-open')
    await select()
    expect(el(toggle)).toBeNull()
    await press('received-lines-load')

    expect(columnCount()).toBe(5)
    expect(el(toggle)?.getAttribute('aria-expanded')).toBe('false')
    expect(root.textContent).not.toContain('SYN-V2')
    await press(toggle)
    expect(columnCount()).toBe(6)
    expect(el(toggle)?.getAttribute('aria-expanded')).toBe('true')
    expect([...root.querySelectorAll('[data-testid="stock-prep-received-source-version"]')].map(cell => cell.textContent)).toEqual(['SYN-V2', '—'])
    expect(calls.received).toHaveBeenCalledTimes(1)
    expect(calls.history).not.toHaveBeenCalled()

    await press('received-lines-next')
    expect(columnCount()).toBe(5)
    expect(el(toggle)).toBeNull()
    await press('received-lines-prev')
    expect(columnCount()).toBe(5)
    expect(el(toggle)?.getAttribute('aria-expanded')).toBe('false')
    await press('received-lines-close')
    expect(el(toggle)).toBeNull()
  })

  it('shows the received page’s protected-spec history separately from dispatch and clears it on paging or close', async () => {
    const firstReceived = { ...received, receivedCount: 101, page: { index: 0, count: 2, next: 1 }, protectedSpecReviews: [protectedSpecReview] }
    const secondRow = { ...received.rows[0], snapshotLineId: 'syn-next-line', componentCode: 'SYN-NEXT', specification: 'SYN-M2' }
    const secondReceived = { ...firstReceived, page: { index: 1, count: 2, next: null }, rows: [secondRow],
      protectedSpecReviews: [{ ...protectedSpecReview, snapshotLineId: secondRow.snapshotLineId, deferredAt: null }] }
    calls.received.mockResolvedValueOnce(firstReceived).mockResolvedValueOnce(secondReceived)
    calls.history.mockResolvedValueOnce({ ...batch, dispatchedCount: 0, rows: [] })
    await press('project-batches-open')
    await select()
    await press('received-lines-load')

    expect(el('received-lines')?.querySelector('tbody')?.textContent).toContain('5')
    const history = () => el('protected-spec-reviews')
    expect(history()?.textContent).toContain('本批处理记录')
    expect(history()?.textContent).toContain('SYN-CODE · 接收型号 SYN-M1')
    expect(history()?.textContent).toContain('原规格受保护。本次确认未写入')
    expect(Array.from(history()?.querySelectorAll('time') ?? [], time => time.dateTime)).toEqual([
      protectedSpecReview.confirmedAt, protectedSpecReview.invalidatedAt, protectedSpecReview.deferredAt,
    ])
    await press('dispatch-history-load')
    expect(root.textContent).toContain('本批次暂无已下发记录')
    expect(el('dispatch-history')).toBeNull()

    await press('received-lines-next')
    expect(calls.received).toHaveBeenLastCalledWith(batch, 1, { registeredProjectNo: 'SYN-A' })
    expect(history()?.textContent).toContain('SYN-NEXT · 接收型号 SYN-M2')
    expect(history()?.textContent).not.toContain('SYN-CODE')
    expect(el('protected-spec-deferred')).toBeNull()
    await press('received-lines-close')
    expect(history()).toBeNull()
    expect(root.textContent).toContain('本批次暂无已下发记录')
  })

  it('explains a two-item protected plan once and keeps each material’s history on its own line', async () => {
    const sibling = { ...received.rows[0], snapshotLineId: 'syn-protected-sibling', componentCode: 'SYN-SIBLING', specification: 'SYN-M2' }
    calls.received.mockResolvedValueOnce({ ...received, receivedCount: 2, rows: [received.rows[0], sibling],
      protectedSpecReviews: [
        { ...protectedSpecReview, planRecordCount: 2 },
        { ...protectedSpecReview, snapshotLineId: sibling.snapshotLineId, planRecordCount: 2, deferredAt: null },
      ],
    })
    await press('project-batches-open')
    await select()
    await press('received-lines-load')
    expect(el('protected-spec-plan')?.textContent).toContain('两项规格变更均退回待确认')
    const events = [...root.querySelectorAll('[data-testid="stock-prep-protected-spec-review"]')]
    expect(events).toHaveLength(2)
    expect(events[0].parentElement?.textContent).toContain('SYN-CODE')
    expect(events[1].parentElement?.textContent).toContain('SYN-SIBLING')
    expect(events.every(event => !event.textContent?.includes('采购或仓库已标记完成'))).toBe(true)
    expect(root.querySelectorAll('[data-testid="stock-prep-protected-spec-deferred"]')).toHaveLength(1)
    expect(calls.history).not.toHaveBeenCalled()
  })

  const writtenSpec = {
    snapshotLineId: received.rows[0].snapshotLineId, beforeSpecification: 'SYN-OLD', afterSpecification: 'SYN-M1',
    confirmedAt: '2026-12-20T03:00:00.000Z', writtenAt: '2026-12-20T03:02:00.000Z', reviewedAt: null,
  }
  it.each([
    { history: { protectedSpecReviews: [protectedSpecReview] }, text: '原规格受保护。本次确认未写入' },
    { history: { appliedSpecChanges: [writtenSpec] }, text: '原行规格已写回' },
  ])('re-reads processing history after a pull changes it ($text)', async ({ history, text }) => {
    const secondPage = { ...received, receivedCount: 101, page: { index: 1, count: 2, next: null } }
    calls.received.mockResolvedValueOnce({ ...received, receivedCount: 101, page: { index: 0, count: 2, next: 1 } })
      .mockResolvedValueOnce(secondPage)
      .mockResolvedValueOnce({ ...secondPage, ...history })
    calls.history.mockResolvedValueOnce({ ...batch, dispatchedCount: 0, rows: [] })
    await press('project-batches-open')
    await select()
    await press('received-lines-load')
    await press('received-lines-next')
    await press('dispatch-history-load')
    expect(el('protected-spec-review')).toBeNull()

    processingHistoryRevision.value++
    await flush()

    expect(root.querySelector('select')?.value).toBe(batch.snapshotBatchId)
    expect(calls.list).toHaveBeenCalledTimes(1)
    expect(calls.received).toHaveBeenCalledTimes(3)
    expect(calls.received).toHaveBeenLastCalledWith(batch, 1, { registeredProjectNo: 'SYN-A' })
    expect(el('protected-spec-reviews')?.textContent).toContain(text)
    expect(calls.history).toHaveBeenCalledTimes(1)
    expect(root.textContent).toContain('本批次暂无已下发记录')

    await press('received-lines-close')
    processingHistoryRevision.value++
    await flush()
    expect(calls.received).toHaveBeenCalledTimes(3)
    expect(el('received-lines')).toBeNull()
  })

  it('does not let a pre-pull received-lines request overwrite the refreshed processing history', async () => {
    let finish!: (value: unknown) => void
    calls.received.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({ ...received, protectedSpecReviews: [protectedSpecReview] })
    await press('project-batches-open')
    await select()
    await press('received-lines-load')

    processingHistoryRevision.value++
    await flush()
    expect(el('protected-spec-review')).not.toBeNull()

    finish(received)
    await flush()
    expect(el('protected-spec-review')).not.toBeNull()
    expect(calls.history).not.toHaveBeenCalled()
  })

  it.each([
    { before: 'SYN-M1', reviewedAt: '2026-12-20T03:05:00.000Z' },
    { before: null, reviewedAt: null },
    { before: '', reviewedAt: null },
  ])('shows a specification written to the original row without treating it as a dispatch ($before, $reviewedAt)', async ({ before, reviewedAt }) => {
    const row = { ...received.rows[0], specification: 'SYN-M2', receivedQuantity: 2 }
    const change = { snapshotLineId: row.snapshotLineId, beforeSpecification: before, afterSpecification: row.specification,
      confirmedAt: '2026-12-20T03:00:00.000Z', writtenAt: '2026-12-20T03:02:00.000Z', reviewedAt }
    calls.received.mockResolvedValueOnce({ ...received, rows: [row], appliedSpecChanges: [change] })
    calls.history.mockResolvedValueOnce({ ...batch, dispatchedCount: 0, rows: [] })
    await press('project-batches-open')
    await select()
    await press('received-lines-load')
    const review = el('applied-spec-review')
    expect(review?.textContent).toContain(`原行规格已写回 ${before || '原规格未记录'} → SYN-M2`)
    expect(el('protected-spec-reviews')?.querySelectorAll('h4')).toHaveLength(1)
    expect(Array.from(review?.querySelectorAll('time') ?? [], time => time.dateTime)).toEqual(
      [change.confirmedAt, change.writtenAt, ...(reviewedAt ? [reviewedAt] : [])],
    )
    if (reviewedAt) expect(el('applied-spec-reviewed')?.textContent).toContain('复核时间')
    else expect(review?.textContent).toContain('待复核')
    expect(calls.history).not.toHaveBeenCalled()
    await press('dispatch-history-load')
    expect(root.textContent).toContain('本批次暂无已下发记录')
    expect(el('dispatch-history')).toBeNull()
    expect(el('received-lines')?.querySelector('tbody tr')?.children[3]?.textContent).toBe('2')
    await press('received-lines-close')
    expect(el('applied-spec-review')).toBeNull()
  })

  it.each([
    { beforeName: '示例旧名称', reviewedAt: '2026-12-20T03:05:00.000Z' },
    { beforeName: null, reviewedAt: null },
  ])('shows a name written to the original row in the received batch ($beforeName, $reviewedAt)', async ({ beforeName, reviewedAt }) => {
    const row = { ...received.rows[0], componentName: '示例新名称' }
    const change = { snapshotLineId: row.snapshotLineId, beforeName, afterName: row.componentName,
      confirmedAt: '2026-12-20T03:00:00.000Z', writtenAt: '2026-12-20T03:02:00.000Z', reviewedAt }
    calls.received.mockResolvedValueOnce({ ...received, rows: [row], appliedNameChanges: [change] })
    calls.history.mockResolvedValueOnce({ ...batch, dispatchedCount: 0, rows: [] })
    await press('project-batches-open')
    await select()
    await press('received-lines-load')

    const review = el('applied-name-review')
    expect(review?.closest('li')?.querySelector('strong')?.textContent).toBe(row.componentCode)
    expect(review?.textContent).toContain(`原行名称已写回 ${beforeName ?? '原名称未记录'} → ${row.componentName}`)
    expect(el('protected-spec-reviews')?.querySelector('h4')?.textContent).toBe('本批处理记录')
    expect(Array.from(review?.querySelectorAll('time') ?? [], time => time.dateTime)).toEqual(
      [change.confirmedAt, change.writtenAt, ...(reviewedAt ? [reviewedAt] : [])],
    )
    if (reviewedAt) expect(el('applied-name-reviewed')?.textContent).toContain('复核时间')
    else expect(review?.textContent).toContain('待复核')
    expect(el('applied-spec-review')).toBeNull()
    expect(calls.history).not.toHaveBeenCalled()
    await press('dispatch-history-load')
    expect(root.textContent).toContain('本批次暂无已下发记录')
    expect(el('received-lines')?.querySelector('tbody tr')?.children[1]?.textContent).toBe(row.componentName)
    await press('received-lines-close')
    expect(el('applied-name-review')).toBeNull()
  })

  it.each([
    { reviewedAt: null },
    { reviewedAt: '2026-12-20T03:05:00.000Z' },
  ])('shows a same-row name and specification write with one set of timestamps ($reviewedAt)', async ({ reviewedAt }) => {
    const row = { ...received.rows[0], componentName: '示例新名称', specification: 'SYN-M2', receivedQuantity: 2 }
    const timing = { snapshotLineId: row.snapshotLineId, confirmedAt: '2026-12-20T03:00:00.000Z',
      writtenAt: '2026-12-20T03:02:00.000Z', reviewedAt }
    calls.received.mockResolvedValueOnce({ ...received, rows: [row],
      appliedNameChanges: [{ ...timing, beforeName: '示例旧名称', afterName: row.componentName }],
      appliedSpecChanges: [{ ...timing, beforeSpecification: 'SYN-M1', afterSpecification: row.specification }],
    })
    calls.history.mockResolvedValueOnce({ ...batch, dispatchedCount: 0, rows: [] })
    await press('project-batches-open')
    await select()
    await press('received-lines-load')

    const pair = el('applied-paired-review')
    expect(pair?.closest('li')?.querySelector('strong')?.textContent).toBe(row.componentCode)
    expect(pair?.textContent).toContain('原行名称和规格已写回')
    expect(pair?.textContent).toContain('名称 示例旧名称 → 示例新名称')
    expect(pair?.textContent).toContain('规格 SYN-M1 → SYN-M2')
    expect(Array.from(pair?.querySelectorAll('time') ?? [], time => time.dateTime)).toEqual(
      [timing.confirmedAt, timing.writtenAt, ...(reviewedAt ? [reviewedAt] : [])],
    )
    if (reviewedAt) expect(el('applied-paired-reviewed')?.textContent).toContain('复核时间')
    else expect(pair?.textContent).toContain('待复核')
    expect(el('applied-name-review')).toBeNull()
    expect(el('applied-spec-review')).toBeNull()
    expect(calls.history).not.toHaveBeenCalled()
    await press('dispatch-history-load')
    expect(root.textContent).toContain('本批次暂无已下发记录')
    expect(el('received-lines')?.querySelector('tbody tr')?.children[3]?.textContent).toBe('2')
    await press('received-lines-close')
    expect(el('applied-paired-review')).toBeNull()
  })

  it('preserves separate history when two field writes have different timestamps', async () => {
    const row = { ...received.rows[0], componentName: '示例新名称', specification: 'SYN-M2' }
    const timing = { snapshotLineId: row.snapshotLineId, confirmedAt: '2026-12-20T03:00:00.000Z',
      writtenAt: '2026-12-20T03:02:00.000Z', reviewedAt: null }
    calls.received.mockResolvedValueOnce({ ...received, rows: [row],
      appliedNameChanges: [{ ...timing, beforeName: '示例旧名称', afterName: row.componentName }],
      appliedSpecChanges: [{ ...timing, writtenAt: '2026-12-20T03:05:00.000Z',
        beforeSpecification: 'SYN-M1', afterSpecification: row.specification }],
    })
    await press('project-batches-open')
    await select()
    await press('received-lines-load')

    expect(el('applied-paired-review')).toBeNull()
    expect(el('applied-name-review')?.textContent).toContain('示例新名称')
    expect(el('applied-spec-review')?.textContent).toContain('SYN-M2')
  })

  it('shows a deferred sibling on the received page and only the released material in dispatch history', async () => {
    const heldRow = { ...received.rows[0], snapshotLineId: 'syn-held-line', componentCode: 'SYN-HELD', receivedQuantity: 6 }
    const deferredAt = '2026-12-20T03:05:00.000Z'
    calls.received.mockResolvedValueOnce({ ...received, receivedCount: 2, rows: [...received.rows, heldRow],
      selectedDeferrals: [{ snapshotLineId: heldRow.snapshotLineId, deferredAt }] })
    calls.history.mockResolvedValueOnce({ ...dispatchHistory, dispatchedCount: 1,
      rows: [{ ...receiptRows[0], snapshotLineId: received.rows[0].snapshotLineId, componentCode: received.rows[0].componentCode }] })
    await press('project-batches-open')
    await select()
    await press('received-lines-load')
    expect(el('received-lines')?.querySelector('tbody')?.textContent).toContain('SYN-HELD')
    expect(el('selected-deferral')?.closest('li')?.textContent).toContain('SYN-HELD')
    expect(el('selected-deferral')?.textContent).toContain('下发其他物料时暂缓本项')
    expect(el('selected-deferral')?.querySelector('time')?.dateTime).toBe(deferredAt)
    await press('dispatch-history-load')
    expect(el('dispatch-history')?.textContent).toContain('SYN-CODE')
    expect(el('dispatch-history')?.textContent).not.toContain('SYN-HELD')
    await press('received-lines-close')
    expect(el('selected-deferral')).toBeNull()
    expect(el('dispatch-history')).not.toBeNull()
  })

  it('shows both kinds of deferral for one material with their own timestamps', async () => {
    const { snapshotLineId } = received.rows[0]
    const standaloneAt = '2026-12-20T03:02:00.000Z'
    const selectedAt = '2026-12-20T03:05:00.000Z'
    calls.received.mockResolvedValueOnce({
      ...received,
      standaloneDeferrals: [{ snapshotLineId, deferredAt: standaloneAt }],
      selectedDeferrals: [{ snapshotLineId, deferredAt: selectedAt }],
    })
    await press('project-batches-open')
    await select()
    await press('received-lines-load')

    const history = el('protected-spec-reviews')
    const standalone = el('standalone-deferral')
    const selected = el('selected-deferral')
    expect(history?.querySelector('h4')?.textContent).toBe('本批处理记录')
    expect(history?.querySelectorAll('li')).toHaveLength(1)
    expect(standalone?.closest('li')).toBe(selected?.closest('li'))
    expect(standalone?.closest('li')?.querySelector('strong')?.textContent).toBe('SYN-CODE')
    expect(standalone?.textContent).toContain('已暂缓')
    expect(standalone?.querySelector('time')?.dateTime).toBe(standaloneAt)
    expect(selected?.textContent).toContain('下发其他物料时暂缓本项')
    expect(selected?.querySelector('time')?.dateTime).toBe(selectedAt)
    expect(calls.history).not.toHaveBeenCalled()
    await press('received-lines-close')
    expect(el('protected-spec-reviews')).toBeNull()
  })

  it('filters the current processing page to deferred materials without moving or reloading the original rows', async () => {
    const [deferred] = received.rows
    const written = { ...deferred, snapshotLineId: 'written-line', componentCode: 'SYN-WRITTEN' }
    const protectedDeferred = { ...deferred, snapshotLineId: 'protected-deferred-line', componentCode: 'SYN-PROTECTED' }
    const deferredAt = '2026-12-20T03:05:00.000Z'
    const page = { ...received, receivedCount: 101, page: { index: 0, count: 2, next: 1 },
      rows: [deferred, written, protectedDeferred],
      standaloneDeferrals: [{ snapshotLineId: deferred.snapshotLineId, deferredAt }],
      selectedDeferrals: [{ snapshotLineId: deferred.snapshotLineId, deferredAt }],
      appliedNameChanges: [{
        snapshotLineId: written.snapshotLineId, beforeName: '原名称', afterName: written.componentName,
        confirmedAt: '2026-12-20T03:00:00.000Z', writtenAt: '2026-12-20T03:01:00.000Z', reviewedAt: null,
      }],
      protectedSpecReviews: [{
        snapshotLineId: protectedDeferred.snapshotLineId, confirmedAt: '2026-12-20T03:00:00.000Z',
        invalidatedAt: '2026-12-20T03:02:00.000Z', deferredAt,
      }],
    }
    const other = { ...deferred, snapshotLineId: 'next-page-line', componentCode: 'SYN-OTHER' }
    calls.received.mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ ...received, receivedCount: 101, page: { index: 1, count: 2, next: null }, rows: [other] })
      .mockResolvedValueOnce(page)
    await press('project-batches-open')
    await select()
    await press('received-lines-load')

    const filter = () => el('processing-deferred-filter')
    const history = () => el('protected-spec-reviews')?.querySelectorAll('li')
    expect(history()).toHaveLength(3)
    expect(filter()?.textContent?.trim()).toBe('本页只看暂缓（2）')
    expect(filter()?.getAttribute('aria-pressed')).toBe('false')

    await press('processing-deferred-filter')
    expect(filter()?.getAttribute('aria-pressed')).toBe('true')
    expect(history()).toHaveLength(2)
    expect(el('applied-name-review')).toBeNull()
    expect(el('protected-spec-deferred')).not.toBeNull()
    expect(el('selected-deferral')?.closest('li')).toBe(el('standalone-deferral')?.closest('li'))
    expect(el('received-lines')?.querySelectorAll('tbody tr')).toHaveLength(3)
    expect(calls.received).toHaveBeenCalledTimes(1)
    expect(calls.history).not.toHaveBeenCalled()
    await press('locate-received-line')
    expect((document.activeElement as HTMLElement)?.dataset.receivedLine).toBe(deferred.snapshotLineId)

    await press('processing-deferred-filter')
    expect(history()).toHaveLength(3)
    await press('processing-deferred-filter')
    await press('received-lines-next')
    expect(filter()).toBeNull()
    expect(el('received-lines')?.querySelector('tbody')?.textContent).toContain('SYN-OTHER')
    await press('received-lines-prev')
    expect(filter()?.getAttribute('aria-pressed')).toBe('false')
    expect(history()).toHaveLength(3)
  })

  it('locates the exact received row for a decision even when materials share the same code and model', async () => {
    const row = received.rows[0]
    const earlier = { ...row, snapshotLineId: 'another-received-line' }
    calls.received.mockResolvedValueOnce({ ...received, receivedCount: 2, rows: [earlier, row],
      standaloneDeferrals: [{ snapshotLineId: row.snapshotLineId, deferredAt: '2026-12-20T03:05:00.000Z' }] })
    await press('project-batches-open')
    await select()
    await press('received-lines-load')
    const rows = el('received-lines')!.querySelectorAll('tbody tr')

    await press('locate-received-line')
    expect(document.activeElement).toBe(rows[1])
    expect(calls.received).toHaveBeenCalledTimes(1)
    expect(calls.history).not.toHaveBeenCalled()

    const locator = el('locate-received-line')!
    locator.focus()
    current = false
    locator.click()
    expect(document.activeElement).not.toBe(rows[1])
    await flush()
    expect(el('locate-received-line')).toBeNull()
  })

  it('shows the received model on its own dispatch row only while the matching raw page is open', async () => {
    const [matched, changedQuantity] = receiptRows
    const source = received.rows[0]
    calls.received.mockResolvedValueOnce({ ...received, receivedCount: 3, rows: [
      { ...source, snapshotLineId: matched.snapshotLineId, componentCode: matched.componentCode },
      { ...source, snapshotLineId: changedQuantity.snapshotLineId, componentCode: changedQuantity.componentCode, receivedQuantity: 6, specification: 'SYN-M2' },
      { ...source, snapshotLineId: 'another-source-line', componentCode: changedQuantity.componentCode, specification: 'SYN-M3' },
    ] })
    await showDispatchHistory()
    const rows = () => [...root.querySelectorAll('[data-testid="stock-prep-dispatch-history"] tbody tr')]
    expect(el('dispatch-received-model')).toBeNull()
    expect(calls.received).not.toHaveBeenCalled()

    await press('received-lines-load')
    expect(rows()[0].querySelector('[data-testid="stock-prep-dispatch-received-model"]')?.textContent?.trim()).toBe('型号 SYN-M1')
    expect(rows()[1].querySelector('[data-testid="stock-prep-dispatch-received-model"]')).toBeNull()
    expect(calls.history).toHaveBeenCalledTimes(1)
    expect(calls.received).toHaveBeenCalledTimes(1)
    await press('received-lines-close')
    expect(el('dispatch-received-model')).toBeNull()
    expect(rows()).toHaveLength(2)
  })

  it('locates only verified raw lines from dispatch receipts, including a line without a model', async () => {
    const [matched, stale] = receiptRows
    const source = received.rows[0]
    const rawFor = (receipt: typeof matched) => ({ ...source,
      snapshotLineId: receipt.snapshotLineId, componentCode: receipt.componentCode })
    calls.received.mockResolvedValueOnce({ ...received, receivedCount: 3, rows: [
      { ...rawFor(matched), snapshotLineId: 'similarly-labelled-other-line' },
      { ...rawFor(stale), componentCode: 'DIFFERENT-CODE' },
      { ...rawFor(matched), specification: null },
    ] })
    await showDispatchHistory()
    expect(el('dispatch-locate-received-line')).toBeNull()

    await press('received-lines-load')
    const originalRows = el('received-lines')!.querySelectorAll('tbody tr')
    const receiptRowsInPage = el('dispatch-history')!.querySelectorAll('tbody tr')
    const locator = '[data-testid="stock-prep-dispatch-locate-received-line"]'
    expect(receiptRowsInPage[0].querySelector(locator)).not.toBeNull()
    expect(receiptRowsInPage[1].querySelector(locator)).toBeNull()
    expect(el('dispatch-received-model')).toBeNull()

    await press('dispatch-locate-received-line')
    expect(document.activeElement).toBe(originalRows[2])
    expect(calls.received).toHaveBeenCalledOnce()
    expect(calls.history).toHaveBeenCalledOnce()
    expect(calls.fillProgress).not.toHaveBeenCalled()

    await press('received-lines-close')
    expect(el('dispatch-locate-received-line')).toBeNull()
    expect(receiptRowsInPage).toHaveLength(2)
  })

  it.each(['principal', 'workspace', 'project'])('removes the current values and discards a late detail after %s changes', async change => {
    const writtenRow = { ...received.rows[0], snapshotLineId: 'syn-written-line', componentCode: 'SYN-WRITTEN', specification: 'SYN-M2' }
    calls.received.mockResolvedValueOnce({
      ...received, receivedCount: 2, rows: [...received.rows, writtenRow], protectedSpecReviews: [protectedSpecReview],
      appliedSpecChanges: [{ snapshotLineId: writtenRow.snapshotLineId, beforeSpecification: 'SYN-M1', afterSpecification: writtenRow.specification,
        confirmedAt: '2026-12-20T03:00:00.000Z', writtenAt: '2026-12-20T03:02:00.000Z', reviewedAt: null }],
    })
    await press('project-batches-open')
    await select()
    await press('received-lines-load')
    expect(root.textContent).toContain('SYN-CODE')
    expect(el('protected-spec-reviews')?.querySelectorAll('h4')).toHaveLength(1)
    expect(el('protected-spec-review')?.closest('li')?.textContent).toContain('SYN-CODE')
    expect(el('applied-spec-review')?.closest('li')?.textContent).toContain('SYN-WRITTEN')
    let finish!: (value: unknown) => void
    calls.history.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await press('dispatch-history-load')
    if (change === 'principal') notifyAuthPrincipalChange()
    if (change === 'project') projectNo.value = 'SYN-B'
    if (change === 'workspace') {
      localStorage.setItem('workspaceId', 'SYN-SWITCH')
      window.dispatchEvent(new Event('storage'))
    }
    await flush()
    expect(root.textContent).not.toContain('SYN-CODE')
    expect(el('protected-spec-reviews')).toBeNull()
    expect(root.textContent).not.toContain('SYN-WRITTEN')
    finish({ ...batch, dispatchedCount: 1, rows: [{ snapshotLineId: 'line', componentCode: 'LATE' }] })
    await flush()
    expect(root.textContent).not.toContain('LATE')
    expect(root.querySelector('select')).toBeNull()
  })

  it('verifies the registered target on demand and opens precisely the clicked receipt', async () => {
    let finishTarget!: (value: typeof targetState) => void
    let finishContext!: (available: boolean) => void
    calls.target.mockImplementationOnce(() => new Promise(resolve => { finishTarget = resolve }))
    calls.context.mockImplementationOnce(() => new Promise(resolve => { finishContext = resolve }))
    calls.history.mockResolvedValueOnce(dispatchHistory)
    await press('project-batches-open')
    await select()
    await press('dispatch-history-load')
    expect(calls.target).not.toHaveBeenCalled()
    const buttons = [...root.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-dispatch-open-record"]')]
    expect(buttons).toHaveLength(2)
    buttons[1].click()
    await flush()
    expect(buttons.every(button => button.disabled)).toBe(true)
    expect(calls.target).toHaveBeenCalledWith('SYN-A', expect.any(Function))
    expect(calls.context).not.toHaveBeenCalled()
    expect(calls.rules).not.toHaveBeenCalled()
    finishTarget(targetState)
    await flush()
    expect(calls.context).toHaveBeenCalledWith(targetState.sheetId, targetState.todoViewId, expect.any(Function))
    expect(calls.rules).not.toHaveBeenCalled()
    expect(router.currentRoute.value.fullPath).toBe('/')
    finishContext(true)
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/multitable/syn-sheet-a/syn-pending-a?recordId=syn-record-second'))
    expect(calls.rules).toHaveBeenCalledTimes(1)
    expect(calls.rules).toHaveBeenCalledWith('SYN-A')
  })

  it('restores the exact older receipt on Back once, without querying fill progress or breaking Forward', async () => {
    const history = router.options.history
    history.replace('/', { ...history.state, otherState: 'kept' })
    await openOlderReceipt()
    expect(history.state.stockPrepBatchReturn).toBeUndefined()
    expect(root.querySelector('select')).toBeNull()
    calls.list.mockResolvedValueOnce(olderPage)
    calls.history.mockResolvedValueOnce({ ...dispatchHistory, ...olderBatch })

    router.back()
    await vi.waitFor(() => expect(el('dispatch-history')).not.toBeNull())
    expect(router.currentRoute.value.fullPath).toBe('/')
    expect(history.state.otherState).toBe('kept')
    expect(history.state.stockPrepBatchReturn).toMatch(/^[0-9a-f-]+$/)
    expect(root.querySelector('select')?.value).toBe(olderBatch.snapshotBatchId)
    expect(calls.list).toHaveBeenLastCalledWith('SYN-A', 1)
    expect(calls.history).toHaveBeenLastCalledWith(olderBatch.snapshotBatchId, olderBatch.snapshotVersion, { registeredProjectNo: 'SYN-A' })
    expect(calls.target).toHaveBeenCalledTimes(1)
    expect(calls.rules).toHaveBeenCalledTimes(1)
    expect(calls.fillProgress).not.toHaveBeenCalled()
    calls.received.mockResolvedValueOnce({ ...received, ...olderBatch })
    calls.changes.mockResolvedValueOnce({ ...batchChanges, ...olderBatch, baseSnapshotVersion: 1 })
    await press('project-batches-detail-open')
    expect(calls.received).toHaveBeenLastCalledWith(olderBatch, 0, { registeredProjectNo: 'SYN-A' })
    expect(calls.changes).toHaveBeenLastCalledWith(olderBatch, 0)
    expect(calls.history).toHaveBeenCalledTimes(2)
    expect(calls.fillProgress).not.toHaveBeenCalled()

    router.forward()
    await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('multitable'))
    router.back()
    await vi.waitFor(() => expect(el('project-batches-open')?.getAttribute('aria-expanded')).toBe('false'))
    expect(calls.list).toHaveBeenCalledTimes(3)
    expect(calls.history).toHaveBeenCalledTimes(2)
  })

  it.each(['registration replaced', 'batch moved', 'version changed', 'read unavailable', 'read refused'])(
    'fails closed to the manual picker on Back when the %s', async fault => {
      await openOlderReceipt()
      calls.list.mockResolvedValueOnce(fault === 'batch moved' ? { ...olderPage, batches: [batch] }
        : fault === 'version changed' ? { ...olderPage, batches: [{ ...olderBatch, snapshotVersion: 1 }] } : olderPage)
      if (fault === 'registration replaced') calls.history.mockResolvedValueOnce({
        ...dispatchHistory, ...olderBatch, registeredTarget: { ...registeredTarget, registrationId: 'new-registration' },
      })
      if (fault === 'read refused') calls.history.mockRejectedValueOnce({ status: 403, message: 'PRIVATE-REFUSAL' })
      if (fault === 'read unavailable') calls.history.mockRejectedValueOnce({ status: 503, message: 'PRIVATE-REFUSAL' })

      router.back()
      await vi.waitFor(() => expect(calls.list).toHaveBeenCalledTimes(3))
      await vi.waitFor(() => expect(el('project-batches-open')?.getAttribute('aria-expanded')).toBe('false'))
      expect(root.querySelector('select')).toBeNull()
      expect(el('dispatch-history')).toBeNull()
      expect(calls.history).toHaveBeenCalledTimes(fault === 'batch moved' || fault === 'version changed' ? 1 : 2)
      expect(calls.fillProgress).not.toHaveBeenCalled()
      expect(root.textContent).not.toContain('PRIVATE-REFUSAL')
      const recovery = el('project-batches-return-unavailable')
      if (fault === 'read refused') {
        expect(recovery).toBeNull()
      } else {
        expect(recovery?.getAttribute('role')).toBe('status')
        expect(recovery?.textContent).toContain('按批次查看')
        await press('project-batches-open')
        expect(calls.list).toHaveBeenLastCalledWith('SYN-A', 0)
        expect(el('project-batches-return-unavailable')).toBeNull()
        expect(root.querySelector('select')?.value).toBe('')
      }
    },
  )

  it.each(['principal', 'workspace', 'role', 'unmatched marker'])('ignores the Back locator after %s changes', async change => {
    await openOlderReceipt()
    if (change === 'principal') notifyAuthPrincipalChange()
    if (change === 'workspace') {
      localStorage.setItem('workspaceId', 'SYN-SWITCH')
      window.dispatchEvent(new StorageEvent('storage', { key: 'workspaceId' }))
    }
    if (change === 'role') current = false
    if (change === 'unmatched marker') {
      const history = router.options.history
      history.go(-1, false)
      history.replace('/', { ...history.state, stockPrepBatchReturn: '../other' })
      history.push(router.currentRoute.value.fullPath, {})
    }
    router.back()
    await vi.waitFor(() => expect(el('project-batches-open')?.getAttribute('aria-expanded')).toBe('false'))
    expect(calls.list).toHaveBeenCalledTimes(2)
    expect(calls.history).toHaveBeenCalledTimes(1)
    expect(calls.fillProgress).not.toHaveBeenCalled()
    expect(el('project-batches-return-unavailable')).toBeNull()
  })

  it('does not restore the batch after a guard redirects the record navigation', async () => {
    router.beforeEach(to => to.query.recordId ? '/multitable/syn-sheet-a/other-view' : true)
    await showDispatchHistory()
    await press('dispatch-open-record')
    await vi.waitFor(() => expect(router.currentRoute.value.fullPath).toBe('/multitable/syn-sheet-a/other-view'))
    router.back()
    await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('integration-stock-preparation'))
    await flush()
    expect(calls.list).toHaveBeenCalledTimes(1)
    expect(calls.history).toHaveBeenCalledTimes(1)
    expect(el('project-batches-open')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('ignores the previous session on Back even before a storage notification arrives', async () => {
    localStorage.setItem('auth_token', 'synthetic-first-session')
    try {
      await openOlderReceipt()
      localStorage.setItem('auth_token', 'synthetic-second-session')
      calls.list.mockResolvedValueOnce(olderPage)
      calls.history.mockResolvedValueOnce({ ...dispatchHistory, ...olderBatch })
      router.back()
      await vi.waitFor(() => expect(router.currentRoute.value.name).toBe('integration-stock-preparation'))
      await flush()
      expect(calls.list).toHaveBeenCalledTimes(2)
      expect(calls.history).toHaveBeenCalledTimes(1)
      expect(el('project-batches-open')?.getAttribute('aria-expanded')).toBe('false')
      expect(JSON.stringify(router.options.history.state)).not.toContain('synthetic-first-session')
    } finally {
      localStorage.removeItem('auth_token')
    }
  })

  it('drops a late restored receipt when the workspace changes after Back', async () => {
    await openOlderReceipt()
    calls.list.mockResolvedValueOnce(olderPage)
    let finish!: (value: unknown) => void
    calls.history.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    router.back()
    await vi.waitFor(() => expect(calls.history).toHaveBeenCalledTimes(2))
    localStorage.setItem('workspaceId', 'SYN-SWITCH')
    window.dispatchEvent(new StorageEvent('storage', { key: 'workspaceId' }))
    finish({ ...dispatchHistory, ...olderBatch })
    await flush()
    expect(el('project-batches-open')?.getAttribute('aria-expanded')).toBe('false')
    expect(el('dispatch-history')).toBeNull()
    expect(calls.fillProgress).not.toHaveBeenCalled()
  })

  it.each(['recreated', 'main view', 'no pending view', 'refused'])('offers an unavailable status when the verified destination is %s', async reason => {
    if (reason === 'recreated') calls.rules.mockResolvedValueOnce({ ...rulesState, targetId: 'syn-other-registration' })
    if (reason === 'main view') calls.target.mockResolvedValueOnce({ ...targetState, todoViewId: targetState.viewId })
    if (reason === 'no pending view') calls.context.mockResolvedValueOnce(false)
    if (reason === 'refused') calls.rules.mockRejectedValueOnce(new Error('PRIVATE-REFUSAL'))
    calls.history.mockResolvedValueOnce(dispatchHistory)
    await press('project-batches-open')
    await select()
    await press('dispatch-history-load')
    await press('dispatch-open-record')
    await vi.waitFor(() => expect(el('dispatch-open-unavailable')?.textContent).toContain('暂时无法打开'))
    expect(el('dispatch-open-record')?.disabled).toBe(false)
    expect(root.textContent).not.toContain('PRIVATE-REFUSAL')
    expect(router.currentRoute.value.fullPath).toBe('/')
    if (reason === 'main view') expect(calls.context).not.toHaveBeenCalled()
    if (reason === 'main view' || reason === 'no pending view') expect(calls.rules).not.toHaveBeenCalled()
  })

  it.each(['target', 'context', 'rules'] as const)('withdraws the batch details when the current %s read reports access loss', async read => {
    calls[read].mockRejectedValueOnce({ status: 403, message: 'PRIVATE-REFUSAL' })
    calls.history.mockResolvedValueOnce(dispatchHistory)
    await press('project-batches-open')
    await select()
    await press('received-lines-load')
    await press('dispatch-history-load')
    await press('dispatch-open-record')
    await vi.waitFor(() => expect(el('project-batches-unavailable')).not.toBeNull())
    expect(root.textContent).not.toMatch(/SYN-CODE|PRIVATE-REFUSAL/)
    expect(router.currentRoute.value.fullPath).toBe('/')
  })

  it('discards the pending view check when a different batch is selected', async () => {
    const anotherBatch = { snapshotBatchId: 'syn-b', snapshotVersion: 4 }
    calls.list.mockResolvedValueOnce({ ...first, batches: [batch, anotherBatch] })
    let finish!: (available: boolean) => void
    calls.context.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await showDispatchHistory()
    await press('dispatch-open-record')
    await vi.waitFor(() => expect(calls.context).toHaveBeenCalledTimes(1))

    await select(anotherBatch.snapshotBatchId)
    expect(calls.context.mock.calls[0][2]()).toBe(false)
    finish(true)
    await flush()
    expect(calls.rules).not.toHaveBeenCalled()
    expect(el('dispatch-open-unavailable')).toBeNull()
    expect(router.currentRoute.value.fullPath).toBe('/')
  })

  it.each(['batch', 'scope', 'role'])('drops a late registration check after the selected %s changes', async changed => {
    const anotherBatch = { snapshotBatchId: 'syn-b', snapshotVersion: 4 }
    calls.list.mockResolvedValueOnce({ ...first, batches: [batch, anotherBatch] })
    calls.history.mockResolvedValueOnce(dispatchHistory)
    let finish!: (value: unknown) => void
    calls.rules.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await press('project-batches-open')
    await select()
    await press('dispatch-history-load')
    await press('dispatch-open-record')
    await vi.waitFor(() => expect(calls.rules).toHaveBeenCalledTimes(1))
    if (changed === 'batch') await select(anotherBatch.snapshotBatchId)
    if (changed === 'scope') notifyAuthPrincipalChange()
    if (changed === 'role') current = false
    finish(rulesState)
    await flush()
    expect(router.currentRoute.value.fullPath).toBe('/')
    expect(el('dispatch-open-unavailable')).toBeNull()
  })

  it.each(['legacy', 'unsafe record'])('keeps receipts readable without granting navigation for a %s response', async kind => {
    calls.history.mockResolvedValueOnce({
      ...dispatchHistory,
      ...(kind === 'legacy' ? { registeredTarget: undefined } : {}),
      rows: kind === 'legacy' ? receiptRows : receiptRows.map(row => ({ ...row, recordId: 'syn-record%2funsafe' })),
    })
    await press('project-batches-open')
    await select()
    await press('dispatch-history-load')
    expect(el('dispatch-history')?.textContent).toContain('SYN-CODE-1')
    expect(el('dispatch-open-record')).toBeNull()
    expect(el('dispatch-fill-progress-open')).toBeNull()
    expect(calls.target).not.toHaveBeenCalled()
  })

  it('only reads fill progress on demand and uses the number of returned records for each role', async () => {
    expect(el('dispatch-fill-progress-open')).toBeNull()
    await showDispatchHistory()
    expect(el('dispatch-fill-progress-open')?.getAttribute('aria-expanded')).toBe('false')
    expect(el('dispatch-fill-progress')).toBeNull()
    expect(el('dispatch-fill-progress-refresh')).toBeNull()
    expect(calls.fillProgress).not.toHaveBeenCalled()
    await press('dispatch-fill-progress-open')
    expect(calls.fillProgress).toHaveBeenCalledTimes(1)
    expect(calls.fillProgress).toHaveBeenCalledWith({}, dispatchHistory, expect.any(Function))
    const summary = el('dispatch-fill-progress')
    expect(summary?.textContent).toContain('共 2 条已下发记录，填写进度仅统计其中 1 条')
    const roles = summary?.querySelectorAll('[data-testid="stock-prep-dispatch-fill-progress-role"]')
    expect(roles?.[0].textContent).toMatch(/采购（我的岗位）\s*已填写 1 \/ 1/)
    expect(roles?.[1].textContent).toMatch(/计划\s*已填写 0 \/ 1/)
    expect(summary?.textContent).not.toContain(receiptRows[0].recordId)
    expect(el('dispatch-history')?.querySelectorAll('tbody tr')).toHaveLength(2)
    await press('dispatch-fill-pending')
    expect(el('dispatch-pending-role')?.textContent).toContain('显示计划待填的记录')
    expect(el('dispatch-fill-pending')?.getAttribute('aria-pressed')).toBe('true')
    expect(el('dispatch-history')?.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(el('dispatch-history')?.querySelector('tbody tr')?.textContent).toContain(receiptRows[0].componentCode)
    await press('dispatch-pending-clear')
    expect(el('dispatch-history')?.querySelectorAll('tbody tr')).toHaveLength(2)
    await press('dispatch-fill-pending')
    await press('dispatch-fill-progress-open')
    expect(el('dispatch-pending-role')).toBeNull()
    expect(el('dispatch-history')?.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(calls.fillProgress).toHaveBeenCalledTimes(1)
  })

  it('refreshes the open progress and clears the old counts, field status and role filter until it resolves', async () => {
    const included = receiptRows[1].recordId
    const statuses = () => Array.from(root.querySelectorAll('[data-testid="stock-prep-dispatch-row-fill-status"]'),
      node => node.textContent?.trim())
    const process = { key: 'process', title: { zh: '工艺', en: 'Process engineering' }, mine: false, filled: 0, pendingIds: [included] }
    const planning = { ...fillProgress.roles[1], filled: 1, pendingIds: [] }
    const initial = { ...fillProgress, visibleIds: [included], roles: [process, planning] }
    let finish!: (value: unknown) => void
    calls.fillProgress.mockResolvedValueOnce(initial).mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await showDispatchHistory()
    expect(statuses()).toEqual([])
    await press('dispatch-fill-progress-open')
    expect(statuses()).toEqual(['未纳入填写统计', '待填写：工艺'])
    await press('dispatch-fill-pending')
    expect(statuses()).toEqual(['待填写：工艺'])
    expect(el('dispatch-history')?.textContent).toContain(receiptRows[1].componentCode)
    const readsBeforeRefresh = calls.history.mock.calls.length
    const refresh = el('dispatch-fill-progress-refresh')!
    expect(refresh.textContent?.trim()).toBe('刷新填写进度')
    await press('dispatch-fill-progress-refresh')
    expect(el('dispatch-fill-progress-open')?.getAttribute('aria-expanded')).toBe('true')
    expect(refresh.disabled).toBe(true)
    expect(root.textContent).toContain('正在读取填写进度')
    expect(el('dispatch-fill-progress')).toBeNull()
    expect(el('dispatch-pending-role')).toBeNull()
    expect(el('dispatch-history')?.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(statuses()).toEqual([])
    expect(calls.history).toHaveBeenCalledTimes(readsBeforeRefresh + 1)
    refresh.click()
    expect(calls.history).toHaveBeenCalledTimes(readsBeforeRefresh + 1)
    finish({ ...initial, roles: [{ ...process, filled: 1, pendingIds: [] }, planning] })
    await flush()
    expect(statuses()).toEqual(['未纳入填写统计', '所示岗位已填齐'])
    expect(el('dispatch-fill-pending')).toBeNull()
    await press('dispatch-fill-progress-open')
    expect(statuses()).toEqual([])
    expect(calls.fillProgress).toHaveBeenCalledTimes(2)
  })

  it('names all pending roles for one included record without assigning them to omitted rows', async () => {
    calls.fillProgress.mockResolvedValueOnce({ ...fillProgress, roles: [
      { ...fillProgress.roles[0], filled: 0, pendingIds: [receiptRows[0].recordId] }, fillProgress.roles[1],
    ] })
    await showDispatchHistory()
    await press('dispatch-fill-progress-open')
    expect(Array.from(root.querySelectorAll('[data-testid="stock-prep-dispatch-row-fill-status"]'),
      node => node.textContent?.trim())).toEqual(['待填写：采购、计划', '未纳入填写统计'])
  })

  it('refreshes the same batch on each fill opening and includes a newly dispatched sibling only after its receipt', async () => {
    const supplement = { ...receiptRows[0], mode: 'supplement', comparisonQuantity: 2, dispatchedQuantity: 3 }
    const partial = { ...dispatchHistory, dispatchedCount: 1, rows: [supplement] }
    const complete = { ...dispatchHistory, rows: [supplement, receiptRows[1]] }
    await showDispatchHistory(partial)
    calls.fillProgress.mockResolvedValueOnce({ ...fillProgress, recordCount: 1 })
    await press('dispatch-fill-progress-open')
    expect(calls.history).toHaveBeenCalledTimes(2)
    expect(calls.fillProgress).toHaveBeenCalledWith({}, partial, expect.any(Function))
    expect(el('dispatch-history')?.textContent).not.toContain(receiptRows[1].componentCode)
    await press('dispatch-fill-pending')
    expect(el('dispatch-pending-role')).not.toBeNull()
    await press('dispatch-fill-progress-open')
    calls.history.mockResolvedValueOnce(complete)
    calls.fillProgress.mockResolvedValueOnce({ recordCount: 2, visibleCount: 2, visibleIds: complete.rows.map(row => row.recordId), roles: [
      { ...fillProgress.roles[1], filled: 1, pendingIds: [receiptRows[1].recordId] },
    ] })
    await press('dispatch-fill-progress-open')
    expect(calls.history).toHaveBeenCalledTimes(3)
    expect(calls.history).toHaveBeenLastCalledWith(batch.snapshotBatchId, batch.snapshotVersion, { registeredProjectNo: 'SYN-A' })
    expect(calls.fillProgress).toHaveBeenCalledTimes(2)
    expect(calls.fillProgress).toHaveBeenLastCalledWith({}, complete, expect.any(Function))
    expect(el('dispatch-pending-role')).toBeNull()
    expect(el('dispatch-history')?.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(el('dispatch-fill-progress')?.textContent).toContain('已填写 1 / 2')
    await press('dispatch-fill-pending')
    expect(el('dispatch-history')?.querySelectorAll('tbody tr')).toHaveLength(1)
    expect(el('dispatch-history')?.textContent).toContain(receiptRows[1].componentCode)
  })

  it('can refresh a previously empty dispatch list without leaving the batch or reading progress', async () => {
    calls.history.mockResolvedValueOnce({ ...batch, dispatchedCount: 0, rows: [] })
    await showDispatchHistory()
    expect(root.textContent).toContain('本批次暂无已下发记录')
    expect(el('dispatch-history-load')?.textContent).toContain('刷新下发记录')
    expect(el('dispatch-fill-progress-open')).toBeNull()
    await press('dispatch-history-load')
    expect(el('dispatch-history')?.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(el('dispatch-fill-progress-open')).not.toBeNull()
    expect(calls.fillProgress).not.toHaveBeenCalled()
  })

  it.each(['dispatch-history-load', 'dispatch-fill-progress-open', 'dispatch-fill-progress-refresh'])(
    'withdraws a previously verified batch when a replacement registration returns empty history on %s', async button => {
      await showDispatchHistory()
      calls.changes.mockResolvedValueOnce(batchChanges)
      await press('project-batches-detail-open')
      expect(el('received-lines')).not.toBeNull()
      expect(el('batch-changes')).not.toBeNull()
      if (button === 'dispatch-fill-progress-refresh') await press('dispatch-fill-progress-open')
      // Same project and sheet, but an old physical batch has no receipts under the new registration.
      calls.history.mockResolvedValueOnce({ ...batch, dispatchedCount: 0, rows: [] })
      await press(button)
      expect(el('project-batches-unavailable')).not.toBeNull()
      expect(root.textContent).not.toMatch(/本批次暂无已下发记录|SYN-CODE/)
      expect(el('dispatch-history')).toBeNull()
      expect(el('dispatch-fill-progress')).toBeNull()
      expect(el('received-lines')).toBeNull()
      expect(el('batch-changes')).toBeNull()
      expect(calls.fillProgress).toHaveBeenCalledTimes(button === 'dispatch-fill-progress-refresh' ? 1 : 0)
      expect(calls.list).toHaveBeenCalledTimes(1)
      calls.list.mockResolvedValueOnce({ batches: [], page: { index: 0, next: null } })
      el('project-batches-unavailable')!.querySelector('button')!.click()
      await flush()
      expect(root.textContent).toContain('暂无可查看的接收批次')
    },
  )

  it.each(['registration', 'missing row', 'rebound line'])('rejects a changed %s even after a failed manual history read', async fault => {
    await showDispatchHistory()
    calls.history.mockRejectedValueOnce({ status: 503 })
    await press('dispatch-history-load')
    expect(root.textContent).toContain('暂时无法读取本批次下发记录')
    const rows = fault === 'missing row' ? receiptRows.slice(1) : fault === 'rebound line'
      ? receiptRows.map((row, index) => ({ ...row, recordId: receiptRows[1 - index].recordId })) : receiptRows
    calls.history.mockResolvedValueOnce({ ...dispatchHistory, rows, dispatchedCount: rows.length,
      registeredTarget: fault === 'registration' ? { ...registeredTarget, registrationId: 'new-registration' } : registeredTarget })
    await press('dispatch-history-load')
    expect(el('project-batches-unavailable')).not.toBeNull()
    expect(el('dispatch-history')).toBeNull()
    expect(calls.fillProgress).not.toHaveBeenCalled()
  })

  it('accepts newly dispatched siblings in any order when refreshing a verified receipt', async () => {
    await showDispatchHistory({ ...dispatchHistory, dispatchedCount: 1, rows: receiptRows.slice(0, 1) })
    calls.history.mockResolvedValueOnce({ ...dispatchHistory, rows: [...receiptRows].reverse() })
    await press('dispatch-history-load')
    expect(el('dispatch-history')?.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(el('dispatch-fill-progress-open')).not.toBeNull()
    expect(calls.fillProgress).not.toHaveBeenCalled()
  })

  it('discards a late receipt after collapse and reopening on the same batch', async () => {
    const partial = { ...dispatchHistory, dispatchedCount: 1, rows: receiptRows.slice(0, 1) }
    await showDispatchHistory(partial)
    let finish!: (value: unknown) => void
    calls.history.mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockResolvedValueOnce(dispatchHistory)
    await press('dispatch-fill-progress-open')
    expect(el('dispatch-history-load')?.disabled).toBe(true)
    expect(el('dispatch-open-record')?.disabled).toBe(true)
    expect(calls.fillProgress).not.toHaveBeenCalled()
    await press('dispatch-fill-progress-open')
    await press('dispatch-fill-progress-open')
    finish(partial)
    await flush()
    expect(calls.fillProgress).toHaveBeenCalledTimes(1)
    expect(calls.fillProgress).toHaveBeenCalledWith({}, dispatchHistory, expect.any(Function))
    expect(el('dispatch-history')?.querySelectorAll('tbody tr')).toHaveLength(2)
    expect(el('dispatch-fill-progress')?.textContent).toContain('共 2 条已下发记录')
    expect(el('dispatch-history-load')?.disabled).toBe(false)
    expect(el('dispatch-open-record')?.disabled).toBe(false)
  })

  it('shows the new limit instead of submitting the previous 200 receipt IDs when a sibling lands', async () => {
    const rows = Array.from({ length: 201 }, (_, index) => ({ ...receiptRows[0],
      snapshotLineId: `syn-line-${index}`, recordId: `syn-record-${index}`,
    }))
    await showDispatchHistory({ ...dispatchHistory, dispatchedCount: 200, rows: rows.slice(0, 200) })
    calls.history.mockResolvedValueOnce({ ...dispatchHistory, dispatchedCount: rows.length, rows })
    await press('dispatch-fill-progress-open')
    expect(el('dispatch-history')?.querySelectorAll('tbody tr')).toHaveLength(201)
    expect(el('dispatch-fill-progress-limit')?.textContent).toContain('超过 200 条记录')
    expect(el('dispatch-fill-progress-open')).toBeNull()
    expect(calls.fillProgress).not.toHaveBeenCalled()
  })

  it.each(['registration', 'sheet', 'missing target', 'unavailable'])('withdraws old receipts on %s during fill refresh', async fault => {
    await showDispatchHistory()
    if (fault === 'unavailable') calls.history.mockRejectedValueOnce({ status: 503, message: 'PRIVATE-FAILURE' })
    else calls.history.mockResolvedValueOnce({ ...dispatchHistory,
      registeredTarget: fault === 'missing target' ? undefined : { ...registeredTarget,
        ...(fault === 'registration' ? { registrationId: 'syn-replaced' } : { sheetId: 'syn-replaced' }),
      },
    })
    await press('dispatch-fill-progress-open')
    expect(el('dispatch-history')).toBeNull()
    expect(el('dispatch-fill-progress')).toBeNull()
    expect(root.textContent).not.toMatch(/SYN-CODE|PRIVATE-FAILURE/)
    expect(calls.fillProgress).not.toHaveBeenCalled()
  })

  it.each([401, 403])('withdraws sibling details on a %s during the fill receipt refresh', async status => {
    await showDispatchHistory()
    await press('received-lines-load')
    calls.history.mockRejectedValueOnce({ status, message: 'PRIVATE-REFUSAL' })
    await press('dispatch-fill-progress-open')
    expect(el('project-batches-unavailable')).not.toBeNull()
    expect(root.querySelector('select')).toBeNull()
    expect(root.textContent).not.toMatch(/SYN-CODE|PRIVATE-REFUSAL/)
    expect(calls.fillProgress).not.toHaveBeenCalled()
  })

  it.each(['success', 'denial'])('ignores a late fill receipt %s after navigating to another batch page', async outcome => {
    await showDispatchHistory()
    let finish!: () => void
    calls.history.mockImplementationOnce(() => new Promise((resolve, reject) => {
      finish = () => outcome === 'success' ? resolve(dispatchHistory) : reject({ status: 403 })
    }))
    await press('dispatch-fill-progress-open')
    expect(calls.history).toHaveBeenCalledTimes(2)
    calls.list.mockResolvedValueOnce(olderPage)
    await press('project-batches-next')
    await select(olderBatch.snapshotBatchId)
    finish()
    await flush()
    expect(root.querySelector('select')?.value).toBe(olderBatch.snapshotBatchId)
    expect(el('project-batches-unavailable')).toBeNull()
    expect(el('dispatch-history')).toBeNull()
    expect(calls.fillProgress).not.toHaveBeenCalled()
  })

  it('keeps the dispatch history readable above the fill progress limit without requesting progress', async () => {
    const rows = Array.from({ length: 201 }, (_, index) => ({ ...receiptRows[0],
      snapshotLineId: `syn-line-${index}`, recordId: `syn-record-${index}`,
    }))
    await showDispatchHistory({ ...dispatchHistory, dispatchedCount: rows.length, rows })
    expect(el('dispatch-fill-progress-limit')?.textContent).toContain('超过 200 条记录')
    expect(el('dispatch-fill-progress-limit')?.textContent).toContain('按页查看填写进度')
    expect(el('dispatch-fill-progress-open')).toBeNull()
    expect(el('dispatch-history')?.textContent).toContain('SYN-CODE-1')
    expect(calls.fillProgress).not.toHaveBeenCalled()
  })

  it('discards a collapsed pending result and reports an unavailable reply on reopening', async () => {
    let finish!: (value: unknown) => void
    calls.fillProgress.mockImplementationOnce(() => new Promise(resolve => { finish = resolve })).mockResolvedValueOnce(null)
    await showDispatchHistory()
    await press('dispatch-fill-progress-open')
    expect(root.textContent).toContain('正在读取填写进度')
    await press('dispatch-fill-progress-open')
    await press('dispatch-fill-progress-open')
    finish(fillProgress)
    await flush()
    expect(el('dispatch-fill-progress')).toBeNull()
    expect(el('dispatch-fill-progress-unavailable')?.textContent).toContain('暂时无法读取本批次填写进度')
    expect(el('dispatch-history')).not.toBeNull()
  })

  it.each([401, 403])('withdraws batch history and sibling details on a current %s fill progress refresh denial', async status => {
    calls.fillProgress.mockResolvedValueOnce(fillProgress).mockRejectedValueOnce({ status, message: 'SYNTHETIC-PRIVATE' })
    await showDispatchHistory()
    await press('received-lines-load')
    await press('dispatch-fill-progress-open')
    expect(el('dispatch-fill-progress')).not.toBeNull()
    await press('dispatch-fill-progress-refresh')
    expect(el('project-batches-unavailable')).not.toBeNull()
    expect(root.textContent).not.toMatch(/采购|SYN-CODE|SYNTHETIC-PRIVATE/)
    expect(el('dispatch-history')).toBeNull()
  })

  it.each(['batch', 'project', 'principal', 'workspace', 'scope', 'tab', 'role'])('discards a pending progress read after the current %s changes', async changed => {
    const nextBatch = { snapshotBatchId: 'syn-b', snapshotVersion: 4 }
    calls.list.mockResolvedValueOnce({ ...first, batches: [batch, nextBatch] })
    let finish!: (value: unknown) => void
    calls.fillProgress.mockImplementationOnce(() => new Promise(resolve => { finish = resolve }))
    await showDispatchHistory()
    await press('dispatch-fill-progress-open')
    if (changed === 'batch') await select(nextBatch.snapshotBatchId)
    if (changed === 'project') projectNo.value = 'SYN-B'
    if (changed === 'principal') notifyAuthPrincipalChange()
    if (changed === 'workspace') {
      localStorage.setItem('workspaceId', 'SYN-WORKSPACE')
      window.dispatchEvent(new Event('storage'))
    }
    if (changed === 'scope') scope.value = { workspaceId: 'SYN-WORKSPACE' }
    if (changed === 'tab') await router.push('/?tab=other')
    if (changed === 'role') current = false
    finish(fillProgress)
    await flush()
    expect(el('dispatch-fill-progress')).toBeNull()
    expect(el('dispatch-history')).toBeNull()
    expect(root.textContent).not.toMatch(/采购|SYN-CODE/)
  })

  it('keeps an empty index distinct from an unavailable index and does not leak server text', async () => {
    calls.list.mockRejectedValueOnce(new Error('SYNTHETIC-PRIVATE'))
      .mockResolvedValueOnce({ page: { index: 0, next: null }, batches: [] })
    await press('project-batches-open')
    expect(root.textContent).toContain('暂时无法读取')
    expect(root.textContent).not.toContain('SYNTHETIC-PRIVATE')
    root.querySelectorAll('button')[1].click()
    await flush()
    expect(root.textContent).toContain('暂无可查看的接收批次')
    expect(root.textContent).toContain('换表前的记录或未登记的归档快照不会列出')
    locale.value = 'en'
    await flush()
    expect(root.textContent).toContain('Only receipts registered to this sheet')
    expect(calls.received).not.toHaveBeenCalled()
  })

  it('describes an empty later page without claiming that the whole project has no receipts', async () => {
    calls.list.mockResolvedValueOnce(first).mockResolvedValueOnce({ page: { index: 1, next: null }, batches: [] })
    await press('project-batches-open')
    await press('project-batches-next')
    expect(root.textContent).toContain('本页暂无可查看的接收批次，请返回上一页')
    expect(root.textContent).not.toContain('当前项目表暂无')
    await press('project-batches-prev')
    expect(root.querySelector('select')).not.toBeNull()
    expect(calls.list).toHaveBeenLastCalledWith('SYN-A', 0)
  })

  it('a fresh private access refusal withdraws the entire registered selector and its sibling details', async () => {
    await press('project-batches-open')
    await select()
    await press('received-lines-load')
    calls.history.mockRejectedValueOnce({ status: 403, message: 'PRIVATE-DENIAL' })
    await press('dispatch-history-load')
    expect(root.textContent).not.toMatch(/SYN-CODE|PRIVATE-DENIAL/)
    expect(root.querySelector('select')).toBeNull()
    expect(root.textContent).toContain('暂时无法读取')
  })

  it('presents mixed source changes together without treating the quantities as dispatched', async () => {
    calls.changes.mockResolvedValue({ ...batch, baseSnapshotVersion: 2,
      counts: { added: 1, removed: 0, increased: 1, decreased: 1, specChanged: 1 }, reviewCount: 1,
      page: { index: 0, count: 1, next: null },
      rows: [
        { snapshotLineId: 'new', componentCode: 'SYN-NEW', designUnit: '件', beforeQuantity: null, afterQuantity: 5,
          beforeSpecification: null, afterSpecification: 'M1', changes: ['added'] },
        { snapshotLineId: 'modified', componentCode: 'SYN-MOD', designUnit: '件', beforeQuantity: 4, afterQuantity: 6,
          beforeSpecification: 'M1', afterSpecification: 'M2', changes: ['increased', 'specChanged'] },
        { snapshotLineId: 'reduction', componentCode: 'SYN-DEC', designUnit: '件', beforeQuantity: 6, afterQuantity: 5,
          beforeSpecification: 'X1', afterSpecification: 'X1', changes: ['decreased'] },
      ] })
    await press('project-batches-open')
    await select()
    expect(calls.changes).not.toHaveBeenCalled()
    await press('batch-changes-load')
    expect(calls.changes).toHaveBeenCalledWith(batch, 0)
    const rows = root.querySelectorAll('[data-testid="stock-prep-batch-changes"] tbody tr')
    expect(rows).toHaveLength(3)
    expect(rows[0]?.textContent).toContain('新增物料')
    expect(rows[1]?.textContent).toContain('规格变更')
    expect(rows[1]?.textContent).toContain('M1 → M2')
    expect(rows[2]?.textContent).toContain('6 → 5')
    expect(rows[2]?.textContent).toContain('-1')
    expect(el('batch-changes-counts')?.textContent).toContain('待核对 1')
    expect(calls.history).not.toHaveBeenCalled()
  })

  const showChanges = async (result: Record<string, unknown>) => {
    calls.changes.mockResolvedValue({ ...batch, baseSnapshotVersion: 2, counts: {}, reviewCount: 0,
      page: { index: 0, count: 1, next: null }, rows: [], ...result })
    await press('project-batches-open')
    await select()
    await press('batch-changes-load')
  }

  it('names each changed field with its stored values and lists the materials a person must check', async () => {
    const row = { componentName: null, beforeQuantity: 4, afterQuantity: 4, designUnit: '件', beforeUnit: '件', afterUnit: '件',
      beforeSpecification: 'M1', afterSpecification: 'M1', fields: [] }
    await showChanges({ counts: { versionChanged: 1, unitChanged: 1, positionChanged: 1, contentChanged: 1 }, reviewCount: 1,
      notCompared: {}, reviewItems: [{ componentCode: 'SYN-TWICE', componentName: null, reason: 'position_ambiguous', beforeLines: 2, afterLines: 1 }],
      rows: [
        { ...row, snapshotLineId: 'a', componentCode: 'SYN-VER', changes: ['versionChanged'], fields: [{ field: 'sourceVersion', before: 'A', after: 'B' }] },
        { ...row, snapshotLineId: 'b', componentCode: 'SYN-UNIT', changes: ['unitChanged'], beforeUnit: '千克', afterUnit: null },
        { ...row, snapshotLineId: 'c', componentCode: 'SYN-MOVE', changes: ['positionChanged'], fields: [{ field: 'parentCode', before: null, after: 'TOP' }] },
        { ...row, snapshotLineId: 'd', componentCode: 'SYN-MARK', changes: ['contentChanged'] },
      ] })
    const text = [...root.querySelectorAll('[data-testid="stock-prep-batch-changes"] tbody tr')].map(tr => tr.textContent?.replace(/\s+/g, ' '))
    expect(text[0]).toContain('版本：A → B')
    expect(text[1]).toContain('4 千克 → 4 （未记录单位）')
    expect(text[2]).toContain('上级图号：未记录 → TOP')
    expect(text[3]).toContain('这里不能说明是哪一项')
    expect(el('batch-changes-counts')?.textContent).toContain('单位变更 1')
    expect(el('batch-changes-review')?.textContent).toMatch(/SYN-TWICE.*分不清.*第 2 批 2 行，第 3 批 1 行/s)
    expect(el('batch-changes-none')).toBeNull()
  })

  it('names both parts that share a drawing number by specification, and says why a move is unclear', async () => {
    const item = { componentCode: 'SYN-5782', reason: 'position_ambiguous', beforeLines: 2, afterLines: 2 }
    await showChanges({ reviewCount: 4, notCompared: {}, reviewItems: [
      { ...item, componentName: '螺栓', specification: 'M8x30' }, { ...item, componentName: '螺母', specification: 'M8' },
      { ...item, componentName: '垫圈', reason: 'parent_unclear' }, { ...item, componentCode: null, componentName: '垫片', specification: '2x20', reason: 'code_missing' },
    ] })
    const text = [...el('batch-changes-review')!.querySelectorAll('li')].map(li => li.textContent?.replace(/\s+/g, ' ').trim())
    expect(text[0]).toMatch(/^SYN-5782 螺栓 M8x30 · /)
    expect(text[1]).toMatch(/^SYN-5782 螺母 M8 · /)
    expect(text[2]).toMatch(/^SYN-5782 垫圈 · 分不清它的上级在两批里是不是同一个/)
    expect(text[3]).toMatch(/^垫片 2x20 · 有的行没有图号/)
  })

  it('shows the certain change of a line that has no drawing number in one batch, and says that the list and the table can name one line', async () => {
    await showChanges({ counts: { increased: 1 }, reviewCount: 1, notCompared: {},
      reviewItems: [{ componentCode: 'SYN-PIN', componentName: '销', reason: 'code_missing', beforeLines: 1, afterLines: 1 }],
      rows: [{ snapshotLineId: 'a', componentCode: 'SYN-PIN', componentName: '销', beforeQuantity: 4, afterQuantity: 40, designUnit: '件',
        beforeUnit: '件', afterUnit: '件', beforeSpecification: null, afterSpecification: null, changes: ['increased'], fields: [] }] })
    expect(root.querySelector('[data-testid="stock-prep-batch-changes"] tbody tr')?.textContent).toMatch(/SYN-PIN.*数量增加.*4 → 40 件/s)
    expect(el('batch-changes-review')?.previousElementSibling?.textContent)
      .toBe('以下物料没有比较完整：数量、位置或其他内容可能没有比较，请到 PLM 核对。系统能确定的变化列在变更表里。')
    expect(el('batch-changes-review')?.textContent).toMatch(/SYN-PIN 销 · 有的行没有图号/)
  })

  it('shows the changes of a part that needs review, and says that its quantity was not compared', async () => {
    const own = { ...plainRow, beforeQuantity: null, afterQuantity: null, designUnit: null, beforeUnit: null, afterUnit: null }
    await showChanges({ counts: { versionChanged: 1, specChanged: 1, removed: 1 }, reviewCount: 1, notCompared: {},
      reviewItems: [{ componentCode: 'SYN-7', componentName: '侧板', reason: 'parent_unclear', beforeLines: 1, afterLines: 1 }], rows: [
        { ...own, snapshotLineId: 'a', componentCode: 'SYN-7', changes: ['specChanged', 'versionChanged'], beforeSpecification: '2x20', afterSpecification: '3x20',
          fields: [{ field: 'sourceVersion', before: 'A', after: 'B' }] },
        { ...own, snapshotLineId: 'b', changes: ['removed'] },
      ] })
    expect(amountsOf()).toEqual(['未比较', '—'])
    expect(root.querySelector('[data-testid="stock-prep-batch-changes"] tbody tr')?.textContent).toMatch(/SYN-7.*规格变更、版本变更.*2x20 → 3x20.*版本：A → B/s)
    locale.value = 'en'
    await nextTick()
    expect(amountsOf()).toEqual(['Not compared', '—'])
    expect(el('batch-changes-review')?.previousElementSibling?.textContent).toBe('These materials were not fully compared. '
      + 'Their quantity, position or other content may not have been compared, so check them in PLM. Changes that could be confirmed are in the change table.')
  })

  it('does not point to the change table where there is none', async () => {
    await showChanges({ reviewCount: 1, notCompared: {},
      reviewItems: [{ componentCode: 'SYN-7', componentName: '侧板', reason: 'position_ambiguous', beforeLines: 2, afterLines: 2 }] })
    const text = () => el('batch-changes-review')?.previousElementSibling?.textContent
    expect(root.querySelector('[data-testid="stock-prep-batch-changes"]')).toBeNull()
    expect(text()).toBe('以下物料没有比较完整：数量、位置或其他内容可能没有比较，请到 PLM 核对。')
    locale.value = 'en'
    await nextTick()
    expect(text()).toBe('These materials were not fully compared. Their quantity, position or other content may not have been compared, so check them in PLM.')
  })

  it('says why lines cannot be told apart without calling their positions different, and what a move leaves unchanged', async () => {
    locale.value = 'en'
    await showChanges({ counts: { positionChanged: 1 }, reviewCount: 1, notCompared: {},
      reviewItems: [{ componentCode: 'SYN-PAD', componentName: 'Pad', reason: 'position_ambiguous', beforeLines: 2, afterLines: 2 }],
      rows: [{ snapshotLineId: 'a', componentCode: 'SYN-PIN', componentName: 'Pin', beforeQuantity: 4, afterQuantity: 4, designUnit: 'pc',
        beforeUnit: 'pc', afterUnit: 'pc', beforeSpecification: null, afterSpecification: null, changes: ['positionChanged'], fields: [] }] })
    const texts = () => [el('batch-changes-review'), root.querySelector('[data-testid="stock-prep-batch-changes"] tbody tr td:last-child')]
      .map(node => node?.textContent?.replace(/\s+/g, ' ').trim())
    expect(texts()).toEqual([
      'SYN-PAD Pad · This drawing number has more than one line, and it is unclear which lines of the two batches correspond Batch 2: 2 line(s), batch 3: 2 line(s)',
      'Moved to a different parent line. The recorded parent code, name, version and level did not change'])
    locale.value = 'zh-CN'
    await nextTick()
    expect(texts()[0]).toBe('SYN-PAD Pad · 这个图号不止一行，分不清两批里哪一行对应哪一行 第 2 批 2 行，第 3 批 2 行')
  })

  it('shows a value that was filled in or cleared, and one value for a line that exists in one batch', async () => {
    const row = { componentCode: 'SYN', componentName: null, beforeQuantity: 4, afterQuantity: 4, designUnit: '件', beforeUnit: '件', afterUnit: '件',
      beforeSpecification: null, afterSpecification: null, fields: [] }
    await showChanges({ counts: { specChanged: 2, removed: 1, added: 1 }, reviewCount: 1, notCompared: {},
      reviewItems: [{ componentCode: 'SYN-HALF', componentName: null, reason: 'part_unclear', beforeLines: 1, afterLines: 1 }],
      rows: [
        { ...row, snapshotLineId: 'a', changes: ['specChanged'], afterSpecification: '6x30' },
        { ...row, snapshotLineId: 'b', changes: ['specChanged'], beforeSpecification: '6x30' },
        { ...row, snapshotLineId: 'c', changes: ['removed'], afterQuantity: null, beforeSpecification: 'M8x30', fields: [{ field: 'material', before: '8.8', after: null }] },
        { ...row, snapshotLineId: 'd', changes: ['added'], beforeQuantity: null, afterSpecification: 'M10x40', fields: [{ field: 'material', before: null, after: '10.9' }] },
      ] })
    const cells = [...root.querySelectorAll('[data-testid="stock-prep-batch-changes"] tbody tr')]
      .map(tr => [...tr.querySelectorAll('td')].slice(3).map(td => td.textContent?.trim()))
    expect(cells).toEqual([['未记录 → 6x30', ''], ['6x30 → 未记录', ''], ['M8x30 → —', '材料：8.8'], ['— → M10x40', '材料：10.9']])
    expect(el('batch-changes-review')?.textContent).toMatch(/SYN-HALF · 图号相同，归档的内容不足以判断是不是同一种零件/)
  })

  it('shows a level that changed for a line without a drawing number', async () => {
    await showChanges({ counts: { levelChanged: 1 }, reviewCount: 1, notCompared: {},
      reviewItems: [{ componentCode: null, componentName: '垫片', reason: 'code_missing', beforeLines: 1, afterLines: 1 }],
      rows: [{ snapshotLineId: 'a', componentCode: null, componentName: '垫片', beforeQuantity: 4, afterQuantity: 4, designUnit: '件', beforeUnit: '件',
        afterUnit: '件', beforeSpecification: null, afterSpecification: null, changes: ['levelChanged'], fields: [{ field: 'bomLevel', before: 2, after: 3 }] }] })
    expect(el('batch-changes-counts')?.textContent).toContain('BOM 层级变更 1')
    const row = root.querySelector('[data-testid="stock-prep-batch-changes"] tbody tr')?.textContent
    expect(row).toMatch(/BOM 层级变更.*BOM 层级：2 → 3/s)
    expect(row).not.toContain('位置')
  })

  // The quantity cell of each row.
  const amountsOf = () => [...root.querySelectorAll('[data-testid="stock-prep-batch-changes"] tbody tr')]
    .map(tr => tr.querySelectorAll('td')[2]?.textContent?.replace(/\s+/g, ' ').trim())
  const plainRow = { componentCode: 'SYN', componentName: null, designUnit: '件', beforeUnit: '件', afterUnit: '件', beforeSpecification: null, afterSpecification: null, fields: [] }

  it.each([
    ['a decimal next to a whole number', 100000000000001, 100000000000001.25, '100000000000001 → 100000000000001.25 件 +0.25'],
    ['whole numbers', 100000000000004, 100000000000015, '100000000000004 → 100000000000015 件 +11'],
    ['whole numbers next to a round one', 99999999999999, 100000000000001, '99999999999999 → 100000000000001 件 +2'],
    ['a recorded amount', 1, 1.00000000000001, '1 → 1.00000000000001 件 +0.00000000000001'],
    ['a recorded amount that grows', 1.00000000000001, 2, '1.00000000000001 → 2 件 +0.99999999999999'],
    ['amounts that differ only in the last digits', 0.1234567890123456, 0.1234567890123457, '0.1234567890123456 → 0.1234567890123457 件 +0.0000000000000001'],
    ['a large and a small amount', 10000000, 0.0000012345, '10000000 → 0.0000012345 件 -9,999,999.9999987655'],
    ['decimals whose binary difference is not exact', 0.3, 0.7, '0.3 → 0.7 件 +0.4'],
    ['a difference with zeros at the end', 0.125, 1.625, '0.125 → 1.625 件 +1.5'],
    ['a whole difference of decimals', 0.5, 1000.5, '0.5 → 1000.5 件 +1,000'],
    ['an amount that JavaScript writes with an exponent', 0, 1.5e-7, '0 → 0.00000015 件 +0.00000015'],
    ['small amounts with one digit', 1e-7, 2e-7, '0.0000001 → 0.0000002 件 +0.0000001'],
    ['very large amounts', 1e21, 3e21, '1000000000000000000000 → 3000000000000000000000 件 +2,000,000,000,000,000,000,000'],
  ])('shows both amounts of a change as they were sent, and their exact difference (%s)', async (_name, less, more, expected) => {
    const kinds = more > less ? ['increased', 'decreased'] : ['decreased', 'increased']
    await showChanges({ counts: { increased: 1, decreased: 1 }, notCompared: {}, reviewItems: [], rows: [
      { ...plainRow, snapshotLineId: 'a', beforeQuantity: less, afterQuantity: more, changes: [kinds[0]] },
      { ...plainRow, snapshotLineId: 'b', beforeQuantity: more, afterQuantity: less, changes: [kinds[1]] },
    ] })
    const [, from, to, sign, difference] = /^(\S+) → (\S+) 件 ([+-])(\S+)$/.exec(expected) ?? []
    expect(amountsOf()).toEqual([expected, `${to} → ${from} 件 ${sign === '+' ? '-' : '+'}${difference}`])
  })

  it('shows both amounts wherever they differ, and a difference only for an increase or decrease', async () => {
    const [close, near] = [{ beforeQuantity: 1, afterQuantity: 1.00000000000001 }, { beforeQuantity: 100000000000000, afterQuantity: 100000000000001 }]
    await showChanges({ counts: { versionChanged: 2, unitChanged: 1, perLevelChanged: 1 }, reviewCount: 1, notCompared: {},
      reviewItems: [{ componentCode: 'SYN', componentName: null, reason: 'unit_missing', beforeLines: 2, afterLines: 2 }], rows: [
        { ...plainRow, ...close, snapshotLineId: 'a', designUnit: null, beforeUnit: null, afterUnit: null, changes: ['versionChanged'] },
        { ...plainRow, ...near, snapshotLineId: 'b', designUnit: null, beforeUnit: null, afterUnit: null, changes: ['versionChanged'] },
        { ...plainRow, ...close, snapshotLineId: 'c', afterUnit: '米', changes: ['unitChanged'] },
        { ...plainRow, snapshotLineId: 'd', beforeQuantity: 3, afterQuantity: 3, changes: ['perLevelChanged'], fields: [{ field: 'perLevelQuantity', before: 0.3, after: 0.30000000000000004 }] },
      ] })
    expect(amountsOf()).toEqual(['1 → 1.00000000000001', '100000000000000 → 100000000000001', '1 件 → 1.00000000000001 米', '3 件'])
    expect(root.querySelector('[data-testid="stock-prep-batch-changes"] tbody tr:last-child')?.textContent).toContain('单层用量：0.3 → 0.30000000000000004')
  })

  it('writes small amounts with all their digits also in two units, per level, and where they are negative', async () => {
    await showChanges({ counts: { unitChanged: 1, perLevelChanged: 1, versionChanged: 1 }, notCompared: {}, reviewItems: [], rows: [
      { ...plainRow, snapshotLineId: 'a', beforeQuantity: 2e-7, afterQuantity: 1.25e-10, afterUnit: '米', changes: ['unitChanged'] },
      { ...plainRow, snapshotLineId: 'b', beforeQuantity: 5e-8, afterQuantity: 5e-8, changes: ['perLevelChanged'], fields: [{ field: 'perLevelQuantity', before: 5e-7, after: 0.1 }] },
      { ...plainRow, snapshotLineId: 'c', beforeQuantity: -2.5e-7, afterQuantity: null, changes: ['versionChanged'] },
    ] })
    expect(amountsOf()).toEqual(['0.0000002 件 → 0.000000000125 米', '0.00000005 件', '-0.00000025 → — 件'])
    expect(root.querySelectorAll('[data-testid="stock-prep-batch-changes"] tbody tr')[1]?.textContent).toContain('单层用量：0.0000005 → 0.1')
  })

  it.each([
    [0.3, 0.30000000000000004, '0.3 件'],
    [3 * 0.1, 7 * 0.1, '0.3 → 0.7 件 +0.4'],
    [44.10203999999998, 88.20408, '44.10204 → 88.20408 件 +44.10204'],
    [100000000000000, 100000000000001, '100000000000000 → 100000000000001 件 +1'],
    [1, 1.00000000000001, '1 → 1.00000000000001 件 +0.00000000000001'],
  ])('shows the amounts of an older server without the rounding that it sends (%d to %d)', async (before, after, expected) => {
    await showChanges({ counts: { added: 0, removed: 0, increased: 1, decreased: 0, specChanged: 0 }, reviewCount: 0, rows: [{ snapshotLineId: 'a', componentCode: 'SYN', componentName: null,
      designUnit: '件', beforeQuantity: before, afterQuantity: after, beforeSpecification: null, afterSpecification: null, changes: ['increased'] }] })
    expect(amountsOf()).toEqual([expected])
  })

  it('gives a name that it does not know a general label, also when objects have a property of that name', async () => {
    await showChanges({ counts: { statusChanged: 1 }, reviewCount: 1, notCompared: { constructor: 1, quantity: 2 },
      reviewItems: [{ componentCode: 'SYN', componentName: null, reason: 'toString', beforeLines: 1, afterLines: 1 }],
      rows: [{ snapshotLineId: 'a', componentCode: 'SYN', componentName: null, beforeQuantity: 4, afterQuantity: 4, designUnit: '件', beforeUnit: '件', afterUnit: '件',
        beforeSpecification: null, afterSpecification: null, changes: ['statusChanged'],
        fields: [{ field: 'lineStatus', before: 'active', after: 'valueOf' }, { field: 'hasOwnProperty', before: 'x', after: 'y' }] }] })
    expect(el('batch-changes-not-compared')?.textContent).toContain('其他内容 1 行、数量 2 行')
    expect(el('batch-changes-review')?.textContent).toContain('系统无法自动判断')
    expect(root.querySelector('[data-testid="stock-prep-batch-changes"] tbody tr')?.textContent).toMatch(/状态：有效 → valueOf.*其他内容：x → y/s)
  })

  it.each([
    ['everything compared', { notCompared: {}, reviewItems: [] }, /^按两批都有记录的内容比较，本批未发现变化。$/, null],
    ['some content not recorded', { notCompared: { quantity: 2 }, reviewItems: [] }, /^其余两批都有记录的内容未发现变化。$/, '数量 2 行'],
    ['an older server', {}, /^本批未发现新增或移除，两批都有记录的数量和规格也没有变化。只在一批里有记录的规格，以及版本、材料等其他内容这次没有比较。$/, null],
    ['only review items', { reviewCount: 1, notCompared: {}, reviewItems: [{ componentCode: 'SYN', componentName: null, reason: 'new', beforeLines: 1, afterLines: 0 }] }, null, null],
  ])('says nothing changed only as far as it was compared (%s)', async (_name, result, none, missing) => {
    await showChanges(result)
    if (none) expect(el('batch-changes-none')?.textContent?.trim()).toMatch(none)
    else expect(el('batch-changes-none')).toBeNull()
    expect(el('batch-changes-not-compared')?.textContent ?? '').toContain(missing ?? '')
    expect(el('batch-changes-not-compared') === null).toBe(missing === null)
  })

  it.each([
    [{ status: 409, details: { reason: 'base_missing', target: 'base' } }, 'base_missing', '找不到第 2 批的归档'],
    [{ status: 409, details: { reason: 'incomplete', target: 'current' } }, 'incomplete', '第 3 批的归档不完整'],
    [{ status: 409, details: { reason: 'incomplete_lines', target: 'base' } }, 'incomplete_lines', '第 2 批里有没读全的 BOM 行'],
    [{ status: 409, details: { reason: 'ambiguous_lines', target: 'current' } }, 'ambiguous_lines', '编号重复的明细行'],
    [{ status: 404, details: { reason: 'receipt_missing', target: 'base' } }, 'receipt_missing', /第 2 批的归档读到了，但它在当前项目表没有接收登记.*请到 PLM 核对.*连续两批都有登记/],
    [{ status: 409, code: 'STOCK_PREPARATION_SNAPSHOT_CHANGES_UNAVAILABLE' }, 'unverified', '无法核实上一批'],
    [{ status: 404 }, 'not_found', '重新打开「按批次查看」'],
    [{ status: 409, details: { reason: 'toString' } }, 'read_failed', '不代表没有变化'],
    [{ status: 503 }, 'read_failed', '不代表没有变化'],
  ])('explains an impossible comparison apart from a failed read (%o)', async (error, reason, text) => {
    calls.changes.mockRejectedValueOnce({ message: 'SYNTHETIC-PRIVATE', ...error })
    await press('project-batches-open')
    await select()
    await press('batch-changes-load')
    expect(el('batch-changes-failure')?.dataset.reason).toBe(reason)
    expect(el('batch-changes-failure')?.textContent).toMatch(text)
    expect(root.textContent).not.toMatch(/SYNTHETIC-PRIVATE|未发现/)
    expect(el('batch-changes-load')?.disabled).toBe(false)
  })
})

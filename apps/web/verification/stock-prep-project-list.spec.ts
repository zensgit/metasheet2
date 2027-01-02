import { expect, test, type Page } from '@playwright/test'
import {
  installStockPrepRoutes,
  openStockPrepHarness,
  STOCK_PREP_HARNESS,
  SYN_TENANT_ID,
  SYN_PROJECT_A,
  SYN_PROJECT_B,
  SYN_PROJECT_B_NAME,
  type StockPrepRouteLog,
} from './stock-prep-fixtures'

const home = 'stock-prep-operator-home'
const destination = 'stock-prep-harness-multitable-destination'
const samples = [
  { projectNo: 'XM-26128', projectName: '自动装配线', count: 8, status: '待确认', changed: '2026-12-14T10:15:00Z', pending: 1 },
  { projectNo: 'XM-26121', projectName: '包装输送线', count: 2, status: '待填写', changed: '2026-12-13T16:30:00Z', unfilled: 1 },
  { projectNo: 'XM-26109', projectName: '升降平台', count: 3, status: '可导出', changed: '2026-12-12T08:00:00Z' },
  { projectNo: 'XM-26100', projectName: '装箱工作站', count: 0, status: '还没拉过', changed: null },
  { projectNo: 'XM-26099', projectName: '码垛单元', count: 6, status: '卡住了:缺件 1 种', changed: '2026-12-11T08:00:00Z', missing: 1 },
]
const cardFor = (page: Page, index: number) => page.locator(`[data-testid="${home}-card"][data-project-no="${samples[index].projectNo}"]`)

async function openRegisteredProjects(page: Page, options: { archived?: number; unlisted?: number; overview?: 'ready' | 'absent'; exports?: URL[] } = {}) {
  const log = await installStockPrepRoutes(page, 'ready')
  const reads: string[] = []
  const state: { failure?: 'rebound' | 'forbidden' | 'todo' | 'missing' } = {}
  const projects = samples.map(({ projectName, projectNo, count, pending, changed, missing }, index) => ({
    projectName, projectNo,
    projectId: null, projectStatus: 'active', lastSyncRunId: null,
    snapshotBatchCount: count ? 2 : 0, openExceptionCount: 0, heldLineCount: 0, readyLineCount: 0,
    sources: ['pull_target'], pendingDecisionCount: pending ?? 0, lastChangedFromPlmAt: changed,
    lastChangedFromPlmBounded: false, archived: index === options.archived, pulledRowCount: count,
    refreshBlocked: null, openRefreshHoldCount: 0, pendingReviewCount: 0, missingComponentsCount: missing ?? 0,
  }))
  const items = projects.map(({ projectNo, pulledRowCount, archived }, index) => ({
    projectNo, sheetId: `syn-sheet-${index}`, status: archived ? 'archived' : 'active',
    rowCount: pulledRowCount, activeRowCount: pulledRowCount,
    countsBounded: false, procurementOpenCount: samples[index].unfilled ?? 0, warehouseOpenCount: 0,
  }))
  const listed = items.filter((_, index) => index !== options.unlisted)
  const base = '/api/integration/stock-preparation'
  await page.route(url => url.pathname.startsWith('/api/integration/stock-preparation/'), route => {
    const url = new URL(route.request().url())
    const path = url.pathname
    if (path === base + '/prep-lines/export' && options.exports) {
      expect(route.request().method()).toBe('GET')
      options.exports.push(url)
      return route.fulfill({
        status: 200,
        headers: { 'Content-Disposition': 'attachment; filename="bom-reconciliation-synthetic.xlsx"' },
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        body: 'synthetic workbook',
      })
    }
    const index = items.findIndex(item => path === base + '/projects/' + item.projectNo + '/target')
    if (path !== base + '/operator/projects' && path !== base + '/project-targets' && index < 0) return route.fallback()
    expect(route.request().method()).toBe('GET')
    if (index >= 0) {
      const item = items[index]
      reads.push('target:' + item.projectNo)
      const may = { create: false, archive: false, restore: false }
      const data = state.failure === 'missing' ? { projectNo: item.projectNo, status: 'absent', may } : {
        ...item, may, sheetId: state.failure === 'rebound' ? 'syn-rebound' : item.sheetId,
        viewId: 'syn-fill-' + index, todoViewId: item.rowCount ? 'syn-todo-' + index : null,
      }
      return route.fulfill({ json: { ok: true, data } })
    }
    if (path === base + '/project-targets') {
      const overview = options.overview === 'ready'
        ? { status: 'ready', sheetId: 'syn-overview', activeViewId: 'syn-overview-active' }
        : { status: 'absent', sheetId: null, activeViewId: null }
      return route.fulfill({ json: { ok: true, data: { items: listed, count: listed.length, limit: 200, overview } } })
    }
    return route.fulfill({ json: { ok: true, data: {
      tenantId: SYN_TENANT_ID, directoryReady: true, ledgerReady: true, projectCount: projects.length, pendingProjectCount: 1,
      projects, pullTargetReady: true, directoryMayBeIncomplete: false, pullTargetScanCapped: false,
    } } })
  })
  await page.route(url => url.pathname.startsWith('/api/multitable/context'), route => {
    const url = new URL(route.request().url())
    if (url.pathname !== '/api/multitable/context') return route.fallback()
    expect(route.request().method()).toBe('GET')
    if (options.overview === 'ready' && url.searchParams.get('sheetId') === 'syn-overview') {
      expect(url.searchParams.get('viewId')).toBe('syn-overview-active')
      return route.fulfill({ json: { ok: true, data: { sheet: { id: 'syn-overview' }, capabilities: { canRead: state.failure !== 'forbidden' } } } })
    }
    const index = items.findIndex(item => item.sheetId === url.searchParams.get('sheetId'))
    expect(index).toBeGreaterThanOrEqual(0)
    const { sheetId } = items[index]
    const viewId = 'syn-fill-' + index
    expect(url.searchParams.get('viewId')).toBe(viewId)
    reads.push('context:' + viewId)
    const todo = { todoView: { logicalId: 'prep-todo' } }
    const fill = { fillView: { logicalId: 'prep-fill' } }
    return route.fulfill({ json: { ok: true, data: {
      sheet: { id: sheetId }, capabilities: { canRead: true },
      views: [
        { id: 'syn-todo-' + index, sheetId, type: 'grid', config: { stockPreparation: todo } },
        { id: viewId, sheetId, type: 'grid', config: { stockPreparation: state.failure === 'todo' ? todo : fill } },
      ],
      viewPermissions: { [viewId]: { canAccess: state.failure !== 'forbidden' } },
    } } })
  })
  const actor = options.unlisted === undefined ? 'puller' : 'operator'
  await page.goto(`${STOCK_PREP_HARNESS}?actor=${actor}&scenario=ready&tab=home`)
  // A cold Vite server may still be loading the workbench after the document's load event.
  await page.getByTestId('stock-prep-tabs').waitFor({ state: 'attached' })
  await expect(page.getByTestId(home + '-card-rows')).toHaveCount(listed.filter(item => item.status === 'active').length)
  expect(reads).toEqual([])
  return { log, reads, state }
}

test('总览标题只打开当前可读总览，独立箭头通过键盘展开工具', async ({ page }) => {
  const { state, log } = await openRegisteredProjects(page, { overview: 'ready' })
  const title = page.getByTestId('stock-prep-home-overview-title')
  const arrow = page.getByTestId('stock-prep-home-overview-toggle')
  await expect(title).toHaveText('备料表与项目总览')
  await arrow.focus()
  await page.keyboard.press('Space')
  await expect(arrow).toHaveAttribute('aria-expanded', 'true')
  await expect(page.getByTestId('stock-prep-project-target-list')).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(arrow).toHaveAttribute('aria-expanded', 'false')
  state.failure = 'forbidden'
  await title.click()
  await expect(page.getByTestId('stock-prep-home-overview-hint')).toContainText('权限')
  await expect(arrow).toHaveAttribute('aria-expanded', 'false')
  await expect(page.getByTestId(destination)).toHaveCount(0)
  delete state.failure
  await title.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId(destination)).toHaveAttribute('data-sheet-id', 'syn-overview')
  await expect(page.getByTestId(destination)).toHaveAttribute('data-view-id', 'syn-overview-active')
  expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
})

test('按登记表核对项目状态、有效明细、更新日期及导出前预览', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1350, height: 780 })
  const { log, reads } = await openRegisteredProjects(page)
  const rows = page.getByTestId(home + '-card')
  await expect(rows).toHaveCount(samples.length)
  await expect(page.getByRole('heading', { name: '备料工作台' })).toHaveCSS('font-size', '20px')
  await expect(page.getByTestId(home + '-search')).toHaveCSS('font-size', '14px')
  await expect(page.getByTestId('stock-prep-navigation-toggle')).toHaveCSS('font-size', '14px')
  await expect(rows.first().locator('.sp-home__card-name')).toHaveCSS('font-size', '15px')
  await expect(rows.first().getByTestId(home + '-card-badge')).toHaveCSS('font-size', '13px')
  await expect(rows.first().getByTestId(home + '-card-rows')).toHaveCSS('font-size', '14px')
  for (const [index, { count, status }] of samples.entries()) {
    const card = cardFor(page, index)
    await expect(card.getByTestId(home + '-card-rows')).toHaveText(count + ' 行')
    await expect(card.getByTestId(home + '-card-badge')).toHaveText(status)
    await expect(card.getByTestId('stock-prep-home-open-sheet')).toHaveText('打开表格')
    await expect(card.getByTestId(home + '-card-open')).toHaveText('表设置')
    await expect(card.getByTestId('stock-prep-home-pull-project')).toHaveText('拉取')
  }
  await expect(cardFor(page, 0).getByTestId(home + '-card-action')).toHaveText('去确认')
  await expect(cardFor(page, 1).getByTestId(home + '-card-action')).toHaveCount(0)
  await expect(cardFor(page, 2).getByTestId(home + '-card-action')).toHaveText('导出预览')
  await expect(cardFor(page, 3).getByTestId(home + '-card-action')).toHaveCount(0)
  await expect(cardFor(page, 4).getByTestId(home + '-card-action')).toHaveText('看缺哪些件')
  await expect(page.getByText('继续填写', { exact: true })).toHaveCount(0)
  await expect(page.getByTestId('stock-prep-home-quick-open')).toHaveText('拉取项目')
  await expectNoHorizontalOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('workbench-projects.png'), fullPage: true })
  await page.getByTestId(home + '-filter-fill').click()
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText('包装输送线')
  await page.getByTestId(home + '-filter-ready').click()
  await expect(rows).toHaveCount(1)
  await rows.getByTestId(home + '-card-action').click()
  await expect(page.getByRole('dialog', { name: '导出预览' })).toContainText('升降平台')
  await page.keyboard.press('Escape')
  await page.getByTestId(home + '-filter-all').click()
  await page.setViewportSize({ width: 390, height: 844 })
  await expectNoHorizontalOverflow(page)
  const filters = page.getByTestId(home + '-filters')
  await expect(filters.getByRole('button')).toHaveCount(6)
  await expect.poll(() => filters.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
  await expect(page.getByTestId(home + '-filter-not_pulled')).toBeInViewport({ ratio: 0.99 })
  await page.screenshot({ path: testInfo.outputPath('workbench-projects-mobile.png'), fullPage: true })
  expect(reads).toEqual([])
  await cardFor(page, 0).getByTestId(home + '-card-action').click()
  await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'confirmation-queue')
  await expect(page.getByTestId('stock-prep-confirmation-project-input')).toHaveValue(samples[0].projectNo)
  expectNoUnmockedRoutes(log)
})

test('在导出预览中选 BOM 对账，下载后重新打开仍默认物料清单', async ({ page }, testInfo) => {
  const requests: URL[] = []
  const { log } = await openRegisteredProjects(page, { exports: requests })
  const open = cardFor(page, 2).getByTestId(home + '-card-action')
  await open.click()
  const dialog = page.getByRole('dialog', { name: '导出预览' })
  const material = dialog.getByRole('radio', { name: /物料清单/ })
  const detail = dialog.getByRole('radio', { name: /BOM 对账明细/ })
  await expect(material).toBeChecked()
  await detail.check()
  await expect(detail).toBeChecked()
  await expect(dialog).toContainText('安装位置')
  await page.screenshot({ path: testInfo.outputPath('bom-reconciliation.png') })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect(dialog).toBeInViewport({ ratio: 0.99 })
  expect(await dialog.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: testInfo.outputPath('bom-reconciliation-mobile.png') })
  expect(requests).toHaveLength(0)
  const download = page.waitForEvent('download')
  await page.getByTestId('stock-prep-export-confirm').click()
  expect((await download).suggestedFilename()).toBe('bom-reconciliation-synthetic.xlsx')
  expect(requests).toHaveLength(1)
  expect(requests[0].pathname).toBe('/api/integration/stock-preparation/prep-lines/export')
  expect(requests[0].searchParams.get('projectNo')).toBe(samples[2].projectNo)
  expect(requests[0].searchParams.get('layout')).toBe('reconciliation')
  await open.click()
  await expect(material).toBeChecked()
  await page.keyboard.press('Escape')
  expect(requests).toHaveLength(1)
  expectNoUnmockedRoutes(log)
})

async function expectProjectSheet(page: Page, index: number) {
  const sheet = page.getByTestId(destination)
  await expect(sheet).toHaveAttribute('data-sheet-id', 'syn-sheet-' + index)
  await expect(sheet).toHaveAttribute('data-view-id', 'syn-fill-' + index)
  await expect(sheet).toHaveAttribute('data-record-id', '')
}

function expectOnlySheetReads(log: StockPrepRouteLog) {
  expect(log.calls.filter(call => call.method !== 'GET' || /\/(?:records|board|target|context)$/.test(call.path))).toEqual([])
  expectNoUnmockedRoutes(log)
}

for (const [index, { projectNo, status, count }] of samples.entries()) {
  test(`打开表格 · ${status}（${count} 行）实时核对本项目并直达填写视图`, async ({ page }) => {
    if (!count) await page.setViewportSize({ width: 390, height: 844 })
    const { log, reads } = await openRegisteredProjects(page)
    const card = cardFor(page, index)
    await expect(card.getByTestId(home + '-card-badge')).toHaveText(status)
    await card.getByTestId('stock-prep-home-open-sheet').click()
    await expectProjectSheet(page, index)
    expect(reads).toEqual(['target:' + projectNo, 'context:syn-fill-' + index])
    expectOnlySheetReads(log)
  })
}

for (const [index, label] of ['项目名', '项目号'].entries()) {
  test(`点击${label}直接打开对应项目表格，不进入项目设置或待填视图`, async ({ page }) => {
    const { log, reads } = await openRegisteredProjects(page)
    const title = cardFor(page, index).getByTestId('stock-prep-home-project-sheet')
    await expect(title).toHaveRole('button')
    const { projectNo, projectName } = samples[index]
    await expect(title).toContainText(projectName)
    await expect(title).toContainText(projectNo)
    await title.getByText(index ? projectNo : projectName, { exact: true }).click()
    await expectProjectSheet(page, index)
    expect(reads).toEqual(['target:' + projectNo, 'context:syn-fill-' + index])
    expectOnlySheetReads(log)
  })
}

test('已归档项目可从折叠区打开表格，并保留独立设置入口', async ({ page }) => {
  const { log, reads } = await openRegisteredProjects(page, { archived: 2 })
  await page.getByTestId(home + '-archived-summary').click()
  const card = page.getByTestId(home + '-archived-card')
  await expect(card.getByTestId(home + '-archived-open')).toHaveText('表设置')
  await expect(card.getByTestId('stock-prep-home-project-sheet')).toContainText(samples[2].projectNo)
  await card.getByTestId('stock-prep-home-open-sheet').click()
  await expectProjectSheet(page, 2)
  expect(reads).toEqual(['target:' + samples[2].projectNo, 'context:syn-fill-2'])
  expectOnlySheetReads(log)
})

test('未列入登记清单时，按完整项目号实时核实表格，无需拉取权限', async ({ page }) => {
  const { log, reads } = await openRegisteredProjects(page, { unlisted: 3 })
  await expect(cardFor(page, 3).getByTestId('stock-prep-home-open-sheet')).toBeVisible()
  await page.getByTestId(home + '-search').fill(samples[3].projectNo)
  await page.getByTestId('stock-prep-home-quick-open').click()
  await expectProjectSheet(page, 3)
  expect(reads).toEqual(['target:' + samples[3].projectNo, 'context:syn-fill-3'])
  expectOnlySheetReads(log)
})

for (const failure of ['missing', 'rebound', 'forbidden', 'todo'] as const) {
  test(`项目表格无法核实（${failure}）留在首页，禁止回退到其他表或视图`, async ({ page }) => {
    const { log, reads, state } = await openRegisteredProjects(page)
    state.failure = failure
    const open = cardFor(page, 1).getByTestId('stock-prep-home-open-sheet')
    await open.click()
    await expect(page.getByTestId('stock-prep-home-sheet-unavailable')).toBeVisible()
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'home')
    await expect(page.getByTestId(destination)).toHaveCount(0)
    const expected = ['target:' + samples[1].projectNo]
    if (failure === 'forbidden' || failure === 'todo') expected.push('context:syn-fill-1')
    expect(reads).toEqual(expected)
    if (failure === 'forbidden') {
      delete state.failure
      await open.press('Enter')
      await expectProjectSheet(page, 1)
      expect(reads).toEqual([...expected, ...expected])
    }
    expectOnlySheetReads(log)
  })
}

function expectNoUnmockedRoutes(log: StockPrepRouteLog): void {
  expect(log.unmocked, '项目列表和看板的所有请求都应由合成数据覆盖').toEqual([])
}

async function expectNoHorizontalOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const root = document.documentElement
    return Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth
  })).toBeLessThanOrEqual(1)
}

test('桌面项目列表按名称与状态筛选、清空，再由表设置进入对应看板', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  const log = await openStockPrepHarness(page, { actor: 'operator', scenario: 'ready' })
  const rows = page.getByTestId(home + '-card')
  const a = rows.filter({ hasText: SYN_PROJECT_A })
  const b = rows.filter({ hasText: SYN_PROJECT_B })
  await expect(a).toBeVisible()
  await expect(b).toBeVisible()
  await expectNoHorizontalOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('desktop-project-list.png') })

  const search = page.getByTestId(home + '-search')
  await expect(search).toHaveAccessibleName(/\S/)
  await search.fill(SYN_PROJECT_B_NAME)
  await expect(rows).toHaveCount(1)
  await expect(b).toBeVisible()

  const pending = page.getByTestId(home + '-filter-pending_decision')
  await pending.click()
  await expect(pending).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId(home + '-filter-empty')).toBeVisible()
  await expect(rows).toHaveCount(0)
  await page.getByTestId(home + '-clear-search').click()
  await expect(search).toHaveValue('')
  await expect(page.getByTestId(home + '-filter-all')).toHaveAttribute('aria-pressed', 'true')
  await expect(a).toBeVisible()
  await expect(b).toBeVisible()

  // Project B has no known progress. It must stay out of the blocked group.
  const blocked = page.getByTestId(home + '-filter-blocked')
  await expect(blocked).toHaveCount(0)
  await page.getByTestId(home + '-filter-fill').click()
  await expect(rows).toHaveCount(0)
  await pending.click()
  await expect(pending).toHaveAttribute('aria-pressed', 'true')
  await expect(rows).toHaveCount(1)
  await expect(a).toBeVisible()
  await page.getByTestId(home + '-filter-all').click()
  await expect(b).toBeVisible()
  await expect(b).toHaveAttribute('data-posture', 'unknown')
  const more = b.locator('summary')
  await more.click()
  await expect(b.getByTestId(home + '-card-remove')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(more).toBeFocused()
  await expect(b.getByTestId(home + '-card-remove')).toBeHidden()
  await more.click()
  await b.getByTestId(home + '-card-remove').click()
  await expect(b).toHaveCount(0)
  await expect(search).toBeFocused()
  await expect(page.getByTestId(home + '-removed-notice')).toContainText(SYN_PROJECT_B)
  await page.getByTestId(home + '-restore-all').click()
  await expect(b).toBeVisible()
  await expect(page.getByTestId(home + '-removed-notice')).toHaveCount(0)
  await expect(b.getByTestId(home + '-card-action')).toHaveCount(0)
  await expect(b.getByTestId(home + '-card-open')).toHaveText('表设置')
  // This deployment uses no project sheets: 「打开表格」 opens the project's page.
  await b.getByTestId('stock-prep-home-open-sheet').click()
  await expect(page.getByTestId(destination)).toHaveCount(0)
  expect(log.count('GET', '/context')).toBe(0)
  await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
  await expect(page.getByTestId('stock-prep-project-board-title')).toContainText(SYN_PROJECT_B)
  await expect(page.getByTestId('stock-prep-project-board-status')).toBeVisible()
  await expect(page.getByTestId('stock-prep-project-yida-admin-only')).toContainText('请联系平台管理员')
  await expect(page.getByTestId('stock-prep-project-board-yida')).toHaveCount(0)
  await expect(page.getByTestId('stock-prep-project-yida-toggle')).toHaveCount(0)
  await page.screenshot({ path: testInfo.outputPath('single-project-board.png') })
  const switchButton = page.getByTestId('stock-prep-project-board-switch')
  await switchButton.focus()
  await page.keyboard.press('Enter')
  const number = page.getByTestId('stock-prep-project-board-input')
  await expect(number).toBeFocused()
  await number.fill(SYN_PROJECT_A)
  await number.press('Enter')
  await expect(page.getByTestId('stock-prep-project-board-title')).toContainText(SYN_PROJECT_A)
  expectNoUnmockedRoutes(log)
})

test('390px 屏幕可浏览列表并用键盘定位唯一搜索框及打开帮助', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const log = await openStockPrepHarness(page, { actor: 'operator', scenario: 'ready' })
  await expect(page.getByTestId(home + '-card').filter({ hasText: SYN_PROJECT_A })).toBeVisible()
  await expectNoHorizontalOverflow(page)
  const filters = page.getByTestId(home + '-filters')
  expect(await filters.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: testInfo.outputPath('narrow-project-list.png') })

  const quick = page.getByTestId('stock-prep-home-quick-open')
  await expect(page.getByTestId(home + '-search')).toHaveCSS('font-size', '16px')
  for (const target of [quick, page.getByTestId(home + '-search'), page.getByTestId(home + '-card-open').first()]) {
    expect((await target.boundingBox())?.height).toBeGreaterThanOrEqual(36)
  }
  await expect(quick).toHaveAccessibleName(/\S/)
  await quick.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId(home + '-search')).toBeFocused()
  await expect(page.getByTestId('stock-prep-project-board-input')).toHaveCount(0)
  await expect(page.getByTestId('stock-prep-home-pull-project')).toHaveCount(0)
  await expect(page.getByTestId('stock-prep-home-pull-error')).toContainText('完整项目号')
  expect(log.count('POST', '/dry-run-jobs')).toBe(0)

  const help = page.getByTestId('stock-prep-workbench-help')
  await expect(help).toHaveAccessibleName(/\S/)
  await help.focus()
  await page.keyboard.press('Enter')
  const dialog = page.getByTestId('stock-prep-workbench-help-dialog')
  await expect(dialog).toBeVisible()
  await expect(dialog).toHaveRole('dialog')
  await expect(dialog).toHaveAccessibleName(/\S/)
  await expectNoHorizontalOverflow(page)
  await page.screenshot({ path: testInfo.outputPath('workbench-help.png') })
  const close = page.getByTestId('stock-prep-workbench-help-close')
  await expect(close).toHaveAccessibleName(/\S/)
  await close.focus()
  await page.keyboard.press('Enter')
  await expect(dialog).toBeHidden()
  await expect(help).toBeFocused()
  expectNoUnmockedRoutes(log)
})

test('目录读取被拒绝时显示不可判断状态，不把不可见项目当作空目录', async ({ page }) => {
  const log = await openStockPrepHarness(page, { actor: 'operator', scenario: 'readerOnly', tab: 'home' })
  const empty = page.getByTestId(home + '-empty')
  await expect(empty).toBeVisible()
  await expect(empty).toHaveAttribute('data-empty-state', 'directory_unavailable')
  await expect(page.getByTestId(home + '-card')).toHaveCount(0)
  expectNoUnmockedRoutes(log)
})

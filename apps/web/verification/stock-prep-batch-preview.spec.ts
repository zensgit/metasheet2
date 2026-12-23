import { expect, test, type Locator, type Page } from '@playwright/test'
import { openStockPrepHarness, SYN_PROJECT_A, type StockPrepRouteLog } from './stock-prep-fixtures'

function expectNoUnmockedRoutes(log: StockPrepRouteLog): void {
  expect(log.unmocked).toEqual([])
}

async function captureComparison(page: Page, plan: Locator, path: string) {
  // Capture the rendered business area from the batch heading through the last preview row.
  await plan.evaluate(element => element.scrollIntoView({ block: 'start' }))
  const bounds = await plan.evaluate(element => {
    const start = element.getBoundingClientRect()
    const end = element.querySelector('[data-testid="stock-prep-plan-sheet-preview"]')!.getBoundingClientRect()
    return { x: start.left + window.scrollX, y: start.top + window.scrollY, width: start.width, height: end.bottom - start.top }
  })
  await page.screenshot({ path, clip: bounds, fullPage: true })
}

test('批次比较与备料多维表联动展示补差、独立需求及关联原行', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1440, height: 1000 })
  const log = await openStockPrepHarness(page, {
    actor: 'puller', scenario: 'governedBasisChoice', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
    routes: { deferredDispatchNextBatch: () => false, linkedDeferredHolds: true },
  })
  const plan = page.getByTestId('stock-prep-refresh-change-plan-section')
  const comparison = plan.getByTestId('stock-prep-refresh-change-plan-records')
  const preview = plan.getByTestId('stock-prep-plan-sheet-preview')
  const rows = preview.getByTestId('stock-prep-plan-sheet-row')
  const added = rows.filter({ hasText: '新增行' })
  const quantities = rows.locator('td:nth-child(5)')

  await expect(comparison.getByRole('columnheader')).toHaveText(['物料 / 图号', '原记录 → 本批 PLM', '处理方式', '处理结果'])
  await expect(preview.getByRole('heading', { name: '备料多维表预览' })).toBeVisible()
  await expect(rows).toHaveCount(3)
  const original = await quantities.allTextContents()
  expect(original[0]).toBe('2')
  await expect(comparison.getByTestId('stock-prep-selected-linked-hold')).toHaveCount(2)
  await comparison.getByTestId('stock-prep-selected-dispatch-open').click()
  const panel = plan.getByTestId('stock-prep-selected-dispatch')
  const choice = panel.getByTestId('stock-prep-selected-dispatch-choice')
  await choice.selectOption('supplement-1')
  await expect(added).toHaveCount(1)
  await expect(quantities).toHaveText([original[0], '1', ...original.slice(1)])
  await expect(comparison.getByText('新增行 +1', { exact: true })).toBeVisible()
  await choice.selectOption('independent')
  await expect(quantities).toHaveText([original[0], '6', ...original.slice(1)])
  await expect(added).toContainText('另建独立需求')
  await expect(panel.getByTestId('stock-prep-selected-dispatch-submit')).toBeDisabled()
  await expect(plan.getByTestId('stock-prep-refresh-change-plan-confirm')).toBeDisabled()

  await captureComparison(page, plan, testInfo.outputPath('batch-preview.png'))

  await page.setViewportSize({ width: 390, height: 844 })
  await expect(added).toContainText('新增行')
  expect(await preview.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true)
  await comparison.getByTestId('stock-prep-selected-dispatch-open').click()
  await expect(quantities).toHaveText(original)
  expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
  expectNoUnmockedRoutes(log)
})

test('原行规格预览与已暂缓状态分别来自当前方案和暂缓回执', async ({ page }) => {
  const log = await openStockPrepHarness(page, {
    actor: 'puller', scenario: 'governedSpecOnly', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
  })
  const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
  const row = plan.getByTestId('stock-prep-plan-sheet-row')
  await expect(row.locator('td').nth(1)).toContainText('SYN-M1')
  await plan.getByTestId('stock-prep-preview-original').click()
  await expect(row).toHaveAttribute('data-effect', 'update')
  await expect(row.locator('td').nth(1)).toContainText('SYN-M2')
  await expect(plan.getByTestId('stock-prep-refresh-change-plan-ack').locator('input')).not.toBeChecked()
  expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
  await plan.getByTestId('stock-prep-refresh-defer-record').click()
  await expect(row).toHaveAttribute('data-effect', 'defer')
  await expect(row.locator('td').nth(1)).toContainText('SYN-M1')
  await expect(plan.getByTestId('stock-prep-refresh-change-plan-confirm')).toBeDisabled()
  expect(log.calls.filter(call => call.method !== 'GET').map(call => call.path.split('/').pop())).toEqual(['keep'])
  expectNoUnmockedRoutes(log)
})


test('常规批次对照原项目物料，改原行预览与暂缓记录并列', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1360, height: 1000 })
  const project = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A
  const holdsPath = project + '/refresh/holds'
  const planPath = project + '/refresh/change-plans/current'
  const rulesPath = project + '/target/material-change-rules'
  const [holdsResponse, planResponse, log] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === holdsPath),
    page.waitForResponse(response => new URL(response.url()).pathname === planPath),
    openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedMixedReview', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
      routes: { overlappingArchivedProjects: true, beforeWorkbenchDeferredSummary: async () => {} },
    }),
  ])
  const holds = (await holdsResponse.json()).data
  const plan = (await planResponse.json()).data
  const materials = [
    { part: '传动轴 · CD-101', parent: '传动组件', fields: { totalQuantity: { before: 2, after: 5 } } },
    { part: '直线导轨 · CD-103', parent: '导向组件', fields: { totalQuantity: { before: 8, after: 6 } } },
    { part: '轴承座 · CD-102', parent: '传动组件', fields: {
      componentSpec: { before: '内径 Ø25', after: '内径 Ø30' }, material: { before: 'HT200', after: 'HT250' },
    } },
  ]
  // Retain the fixture's hold identities, page receipts and the existing deferral. Only replace displayed PLM changes.
  expect(holds.page.holds).toHaveLength(materials.length)
  expect(holds.page.holds[1].previouslyKept).toBe(true)
  for (const [index, material] of materials.entries()) {
    const change = holds.page.holds[index].contentChanges[0]
    const key = JSON.stringify({ projectNo: SYN_PROJECT_A, componentSourceId: material.part,
      parentSourceId: material.parent, path: [material.parent, material.part] })
    const original = plan.proposal.records.find((record: { recordId: string }) => record.recordId === change.recordId)
    expect(original).toBeDefined()
    Object.assign(change, { key, fields: material.fields })
    Object.assign(original, { key, fields: material.fields })
  }
  const binding = { ...plan.materialRulesBinding, version: 0 }
  const active = { preset: 'std', name: '标准设备', overrides: {} }
  const answers = new Map<string, unknown>([
    [holdsPath, holds],
    [planPath, { ...plan, materialRulesBinding: binding, materialRulesAtReceipt: { version: 0, active } }],
    [rulesPath, { ...binding, may: { set: false }, rules: { active, saved: [] } }],
  ])
  await page.route(url => url.pathname.startsWith('/api/integration/stock-preparation/'), route => {
    const url = new URL(route.request().url())
    if (route.request().method() !== 'GET' || !answers.has(url.pathname) || url.searchParams.has('history')) {
      return route.fallback()
    }
    return route.fulfill({ json: { ok: true, data: answers.get(url.pathname) } })
  })
  await page.reload()
  const section = page.getByTestId('stock-prep-refresh-change-plan-section')
  const receipt = section.getByTestId('stock-prep-receipt-rules')
  await expect(receipt).toBeVisible()
  await expect(receipt.locator('summary')).toContainText('标准设备')
  const table = section.getByTestId('stock-prep-refresh-change-plan-records')
  const rows = table.getByTestId('stock-prep-refresh-change-plan-row')
  const shaft = rows.filter({ hasText: materials[0].part })
  const rail = rows.filter({ hasText: materials[1].part })
  await expect(shaft.locator('[data-label="原来"]')).toHaveText('2')
  await expect(rail.locator('[data-label="原来"]')).toHaveText('8')
  await expect(table).toContainText('内径 Ø30')
  await expect(table).toContainText('HT250')
  await expect(rail.getByTestId('stock-prep-refresh-defer-record')).toBeDisabled()
  await shaft.getByTestId('stock-prep-preview-original').click()
  const projected = section.getByTestId('stock-prep-plan-sheet-row')
  await expect(projected).toHaveCount(3)
  await expect(projected.nth(0)).toHaveAttribute('data-effect', 'update')
  await expect(projected.nth(0).locator('td').nth(4)).toHaveText('5')
  await expect(projected.nth(1)).toHaveAttribute('data-effect', 'defer')
  await expect(projected.nth(1).locator('td').nth(4)).toHaveText('8')
  await expect(projected.nth(2)).toContainText('内径 Ø25')
  await expect(projected.nth(2)).toContainText('HT200')
  await expect(section.getByTestId('stock-prep-refresh-change-plan-confirm')).toBeDisabled()
  await captureComparison(page, section, testInfo.outputPath('batch-comparison.png'))
  expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
  expectNoUnmockedRoutes(log)
})

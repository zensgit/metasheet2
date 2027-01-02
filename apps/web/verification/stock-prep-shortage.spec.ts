import { expect, test, type Page } from '@playwright/test'
import {
  clickStockPrepTab, openStockPrepHarness, primaryFilledButtonCount, SYN_INVENTORY_REMAINING_MS, SYN_PROJECT_A,
  type StockPrepRouteLog,
} from './stock-prep-fixtures'

// 物料缺口: what only a real browser can answer. Sideways scroll, button chrome, keyboard, blanks inside a unit.

const ROOT = '[data-testid="stock-prep-shortage"]'
const item = (componentCode: string | null, changes: object) => ({
  componentCode, designUnit: '件', projectCount: 1, projects: [{ projectNo: 'SYN-PROJ-0001', quantity: '4' }],
  status: 'review', demand: '4', shortage: null, ...changes,
})
const ANSWER = {
  inventorySnapshot: 'syn-inventory-0001', dataAsOf: '2026-12-30T01:00:00.000Z', warehouseCode: 'SYN-W01',
  inventoryRemainingMs: SYN_INVENTORY_REMAINING_MS,
  warehouseInStock: true, projectCount: 2, excludedIssuedRowCount: 0, complete: false, incompleteProjectCount: 1,
  incompleteProjects: [{ projectNo: 'SYN-PROJ-0002', reason: 'pull_required' }], computedAt: '2026-12-30T02:00:00.000Z',
  total: 6, reviewCount: 4, projectDetailLimit: 200, page: 1, pageSize: 50,
  codeMatch: { distinctCodes: 4, matchedCodes: 3, missingCodeRows: 2 },
  items: [
    item('SYN-PART-WITH-A-LONG-DRAWING-NUMBER-0001', {
      status: 'ready', demand: '123456789012345678.125', netAvailable: '0', shortage: '123456789012345678.125', inTransit: '0',
      projects: [{ projectNo: 'SYN-PROJ-0001', quantity: '123456789012345678.125' }],
    }),
    item('SYN-PART-0002', { status: 'ready', netAvailable: '0', shortage: '4', inTransit: '0' }),
    item('SYN-PART-0003', { reason: 'code_not_in_stock' }),
    item('SYN-PART-0004', { reason: 'unit_mismatch', designUnit: 'kg ' }),
    item(null, { reason: 'missing_component_code', demand: null }),
    item(null, { reason: 'missing_component_code', demand: null }),
  ],
}

function expectNoUnmockedRoutes(log: StockPrepRouteLog): void {
  expect(log.unmocked, 'every request is answered by synthetic data').toEqual([])
}

async function mockShortage(page: Page, status: number, json: object): Promise<void> {
  await page.route(/^https?:\/\/[\w.:-]+\/api\/integration\/stock-preparation\/shortage(?:\?.*)?$/,
    route => route.fulfill({ status, json }))
}

async function open(page: Page, width: number): Promise<StockPrepRouteLog> {
  await page.setViewportSize({ width, height: 900 })
  const log = await openStockPrepHarness(page, { actor: 'reader', scenario: 'ready', tab: 'help' })
  await mockShortage(page, 200, { ok: true, data: ANSWER })
  return log
}

test('平台管理员只刷新一次库存，成功后重新汇总', async ({ page }) => {
  const log = await openStockPrepHarness(page, { actor: 'platform', scenario: 'ready', tab: 'shortage' })
  await expect(page.getByTestId('stock-prep-shortage-table')).toBeVisible()
  await page.getByTestId('stock-prep-shortage-refresh-inventory').click()
  await expect(page.getByTestId('stock-prep-shortage-inventory-notice')).toHaveText('库存已刷新。')
  expect(log.count('GET', '/shortage')).toBe(2)
  expect(log.count('GET', '/inventory/status')).toBe(0)
  expect(log.calls.filter(call => call.path.endsWith('/inventory/refresh')).map(call => [call.method, call.search]))
    .toEqual([['POST', '']])
  expectNoUnmockedRoutes(log)
})

test('物料缺口页静置到库存快照过期，清空数字、匹配率和项目明细，不自动请求', async ({ page }) => {
  await page.clock.install({ time: new Date(ANSWER.dataAsOf) })
  const log = await openStockPrepHarness(page, { actor: 'platform', scenario: 'ready', tab: 'help' })
  // Pause before the first shortage request so network and rendering time do not consume the snapshot lifetime.
  await page.clock.pauseAt(new Date(ANSWER.computedAt))
  await clickStockPrepTab(page, 'shortage')
  const table = page.getByTestId('stock-prep-shortage-table')
  const coverage = page.getByTestId('stock-prep-shortage-code-match')
  const details = page.getByTestId('stock-prep-shortage-project-details')
  await expect(table).toBeVisible()
  // Vue ignores a click stamped in the same millisecond that attached its handler.
  await page.clock.fastForward(1)
  await page.getByTestId('stock-prep-shortage-expand-0').click()
  await expect(details).toContainText(SYN_PROJECT_A)

  await page.clock.fastForward(SYN_INVENTORY_REMAINING_MS - 2)
  await expect(table).toContainText('3.2500')
  await expect(coverage).toContainText('100% (1 / 1)')
  await expect(details).toBeVisible()
  await page.clock.fastForward(1)
  await expect(page.getByTestId('stock-prep-shortage-error')).toContainText('库存快照已过期')
  await expect(table).toHaveCount(0)
  await expect(coverage).toHaveCount(0)
  await expect(details).toHaveCount(0)
  await expect(page.getByTestId('stock-prep-shortage-summary')).toHaveCount(0)
  expect(log.count('GET', '/shortage')).toBe(1)
  expect(log.count('GET', '/inventory/status')).toBe(0)
  expect(log.count('POST', '/inventory/refresh')).toBe(0)
  expectNoUnmockedRoutes(log)
})

test('库存刷新读到不完整数据时先核实旧快照，过期后隐藏缺口和匹配率', async ({ page }) => {
  const log = await openStockPrepHarness(page, { actor: 'platform', scenario: 'ready', tab: 'shortage' })
  await expect(page.getByTestId('stock-prep-shortage-code-match')).toBeVisible()
  let attempts = 0
  await page.route(/^https?:\/\/[\w.:-]+\/api\/integration\/stock-preparation\/inventory\/refresh$/, route => {
    attempts++
    return route.fulfill({ status: 422, json: {
      ok: false, error: { code: 'STOCK_PREP_INVENTORY_REFRESH_FAILED', details: { reason: 'source_incomplete' } },
    } })
  })
  await mockShortage(page, 409, {
    ok: false, error: {
      code: 'STOCK_PREP_SHORTAGE_UNAVAILABLE',
      details: { reason: 'inventory_expired', projects: [], affectedProjectCount: 0, retryable: false },
    },
  })
  await page.getByTestId('stock-prep-shortage-refresh-inventory').click()
  await expect(page.getByTestId('stock-prep-shortage-error')).toContainText('库存快照已过期')
  await expect(page.getByTestId('stock-prep-shortage-inventory-notice')).toContainText('未通过校验')
  await expect(page.getByTestId('stock-prep-shortage-table')).toHaveCount(0)
  await expect(page.getByTestId('stock-prep-shortage-code-match')).toHaveCount(0)
  expect(attempts).toBe(1)
  expectNoUnmockedRoutes(log)
})

for (const sameSnapshot of [true, false]) {
  test(`刷新读取失败后只重试本地汇总，${sameSnapshot ? '原快照保留警示' : '新快照清除警示'}`, async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'platform', scenario: 'ready', tab: 'shortage' })
    const table = page.getByTestId('stock-prep-shortage-table')
    const notice = page.getByTestId('stock-prep-shortage-inventory-notice')
    await expect(table).toContainText('SYN-PART-0001')
    const requests: string[] = []
    page.on('request', request => {
      if (/\/stock-preparation\/(inventory\/refresh|shortage)$/.test(new URL(request.url()).pathname)) {
        requests.push(request.method())
      }
    })
    await page.route(/^https?:\/\/[\w.:-]+\/api\/integration\/stock-preparation\/inventory\/refresh$/, route =>
      route.fulfill({ status: 422, json: {
        ok: false, error: { code: 'STOCK_PREP_INVENTORY_REFRESH_FAILED', details: { reason: 'source_read_failed' } },
      } }))
    await mockShortage(page, 409, {
      ok: false, error: {
        code: 'STOCK_PREP_SHORTAGE_UNAVAILABLE',
        details: { reason: 'project_changed', projects: [], affectedProjectCount: 0, retryable: true },
      },
    })
    await page.getByTestId('stock-prep-shortage-refresh-inventory').click()
    await expect(page.getByTestId('stock-prep-shortage-error')).toContainText('读取期间项目数据已变更')
    await expect(table).toHaveCount(0)
    await expect(notice).toHaveText('未能读取库存来源，请稍后重试。')
    await mockShortage(page, 200, { ok: true, data: {
      ...ANSWER, inventorySnapshot: sameSnapshot ? ANSWER.inventorySnapshot : 'syn-inventory-0002',
    } })
    await page.getByTestId('stock-prep-shortage-retry').click()
    await expect(table).toContainText('SYN-PART-0002')
    if (sameSnapshot) await expect(notice).toHaveText('未能读取库存来源，请稍后重试。下方显示最近一次有效的库存快照。')
    else await expect(notice).toHaveCount(0)
    expect(requests).toEqual(['POST', 'GET', 'GET'])
    expectNoUnmockedRoutes(log)
  })
}

test('没有默认仓库时，备料管理员可以直接打开仓库设置', async ({ page }) => {
  const log = await openStockPrepHarness(page, { actor: 'stockadmin', scenario: 'ready', tab: 'help' })
  await mockShortage(page, 409, {
    ok: false,
    error: {
      code: 'STOCK_PREP_SHORTAGE_UNAVAILABLE',
      details: { reason: 'default_warehouse_missing', projects: [], affectedProjectCount: 0, retryable: false },
    },
  })
  await clickStockPrepTab(page, 'shortage')
  await page.getByTestId('stock-prep-shortage-open-settings').click()
  await expect(page.getByTestId('stock-prep-default-warehouse-panel')).toBeFocused()
  await expect(page.getByTestId('stock-prep-default-warehouse-input')).toBeVisible()
  expect(log.count('PUT', '/default-warehouse')).toBe(0)
  expectNoUnmockedRoutes(log)
})

test('首屏读取时禁止刷新库存，重算后缺口版本不变仍可翻页', async ({ page }) => {
  const log = await openStockPrepHarness(page, { actor: 'platform', scenario: 'ready', tab: 'help' })
  const items = Array.from({ length: 51 }, (_, index) => item(`SYN-PART-${index + 1}`, {
    status: 'ready', netAvailable: '0', shortage: '4', inTransit: '0',
  }))
  const pages: number[] = []
  let releaseFirst!: () => void
  const firstRead = new Promise<void>(resolve => { releaseFirst = resolve })
  await page.route(/^https?:\/\/[\w.:-]+\/api\/integration\/stock-preparation\/shortage(?:\?.*)?$/, async route => {
    const request = route.request()
    if (request.method() !== 'GET') return route.fallback()
    const requestedPage = Number(new URL(request.url()).searchParams.get('page'))
    pages.push(requestedPage)
    if (requestedPage === 1) await firstRead
    const data = {
      ...ANSWER, page: requestedPage, total: items.length, reviewCount: 0, warehouseInStock: true,
      codeMatch: { distinctCodes: items.length, matchedCodes: items.length, missingCodeRows: 0 },
      items: items.slice((requestedPage - 1) * ANSWER.pageSize, requestedPage * ANSWER.pageSize),
      computedAt: requestedPage === 1 ? ANSWER.computedAt : '2026-12-30T03:00:00.000Z',
      resultVersion: 'a'.repeat(64),
    }
    await route.fulfill({ json: { ok: true, data } })
  })

  const refresh = page.getByTestId('stock-prep-shortage-refresh-inventory')
  try {
    await clickStockPrepTab(page, 'shortage')
    await expect.poll(() => pages).toEqual([1])
    await expect(refresh).toBeDisabled()
    await refresh.dispatchEvent('click')
    expect(log.count('POST', '/inventory/refresh')).toBe(0)
  } finally {
    releaseFirst()
  }
  const pagination = page.getByTestId('stock-prep-shortage-pagination')
  await expect(pagination).toContainText('第 1 / 2 页')
  await expect(refresh).toBeEnabled()
  await page.getByTestId('stock-prep-shortage-next').click()
  await expect(pagination).toContainText('第 2 / 2 页')
  await expect(page.getByTestId('stock-prep-shortage-row')).toContainText('SYN-PART-51')
  await expect(page.getByTestId('stock-prep-shortage-data-updated')).toHaveCount(0)
  expect(pages).toEqual([1, 2])
  expect(log.count('POST', '/inventory/refresh')).toBe(0)
  expectNoUnmockedRoutes(log)
})

test('默认仓未出现在快照里时，即使旧接口给出零库存也不显示缺口', async ({ page }) => {
  const log = await openStockPrepHarness(page, { actor: 'reader', scenario: 'ready', tab: 'help' })
  await mockShortage(page, 200, { ok: true, data: { ...ANSWER, warehouseInStock: false } })
  await clickStockPrepTab(page, 'shortage')
  await expect(page.getByTestId('stock-prep-shortage-warehouse-missing')).toContainText('暂不计算可用量和缺口')
  await expect(page.getByTestId('stock-prep-shortage-review-row')).toHaveCount(6)
  await expect(page.getByTestId('stock-prep-shortage-row')).toHaveCount(0)
  await expect(page.getByTestId('stock-prep-shortage-pagination')).toContainText('待核 6 项')
  expectNoUnmockedRoutes(log)
})

const RECONCILIATION = {
  ...ANSWER, complete: true, incompleteProjectCount: 0, incompleteProjects: [],
  total: 5, reviewCount: 2, codeMatch: { distinctCodes: 5, matchedCodes: 4, missingCodeRows: 0 },
  items: [
    item('SYN-STEEL', {
      status: 'ready', demand: '10.25', netAvailable: '5', shortage: '5.25', inTransit: '12', designUnit: 'kg',
      projectCount: 2, projects: [{ projectNo: 'SYN-PROJ-0001', quantity: '6.25' }, { projectNo: 'SYN-PROJ-0002', quantity: '4' }],
      stockBasis: {
        onHand: '6.25', reserved: '1.25', detailCount: 3, batchCount: 2,
        batches: [
          { batchNo: '001', detailCount: 2, onHand: '5.5', reserved: '1', netAvailable: '4.5' },
          { batchNo: '002', detailCount: 1, onHand: '0.75', reserved: '0.25', netAvailable: '0.5' },
        ],
      },
    }),
    item('SYN-WASHER', {
      status: 'ready', netAvailable: '0', shortage: '4', inTransit: '0',
      stockBasis: { onHand: '0', reserved: '0', detailCount: 0, batchCount: 0, batches: [] },
    }),
    item('SYN-ASSY', {
      status: 'ready', demand: '2', projects: [{ projectNo: 'SYN-PROJ-0001', quantity: '2' }],
      netAvailable: '2', shortage: '0', inTransit: '0',
      stockBasis: { onHand: '2', reserved: '0', detailCount: 1, batchCount: 0, batches: [] },
    }),
    item('SYN-NEW', { demand: '5', projects: [{ projectNo: 'SYN-PROJ-0002', quantity: '5' }], reason: 'code_not_in_stock' }),
    item('SYN-WIRE', {
      demand: '1', projects: [{ projectNo: 'SYN-PROJ-0002', quantity: '1' }], reason: 'unit_mismatch', designUnit: '米',
    }),
  ],
}

test('可独立滚动核对长批号和高精度数量，主表不移动', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 900 })
  const log = await openStockPrepHarness(page, { actor: 'reader', scenario: 'ready', tab: 'help' })
  const batch = {
    batchNo: '00-'.repeat(42), detailCount: 2, onHand: '246913578024691356.12469135689',
    reserved: '123456789012345678.00123456789', netAvailable: '123456789012345678.123456789',
  }
  await mockShortage(page, 200, { ok: true, data: {
    ...RECONCILIATION, total: 1, projectCount: 1, reviewCount: 0,
    codeMatch: { distinctCodes: 1, matchedCodes: 1, missingCodeRows: 0 },
    items: [item('SYN-LOT', {
      status: 'ready', netAvailable: batch.netAvailable, shortage: '0', inTransit: '0',
      stockBasis: { onHand: batch.onHand, reserved: batch.reserved, detailCount: 2, batchCount: 1, batches: [batch] },
    })],
  } })
  await clickStockPrepTab(page, 'shortage')
  await page.getByRole('button', { name: 'SYN-LOT' }).press('Enter')
  const main = page.getByTestId('stock-prep-shortage-table-scroll')
  const scroll = page.getByRole('region', { name: '各批次可用量' })
  const row = scroll.locator('tbody tr')
  await expect(row.getByRole('rowheader')).toHaveText(batch.batchNo)
  const available = row.getByRole('cell').last()
  await expect(available).toHaveText(batch.netAvailable)
  for (const width of [390, 320, 901]) {
    await page.setViewportSize({ width, height: 900 })
    await scroll.evaluate(el => { el.scrollLeft = 0 })
    await row.getByRole('rowheader').scrollIntoViewIfNeeded()
    await expect(row.getByRole('rowheader')).toBeInViewport({ ratio: 0.99 })
    const before = await main.evaluate(el => el.scrollLeft)
    // Chromium animates keyboard scrolling. Resizing on the first moving frame can
    // cancel the following key press even when the same region still has focus.
    const position = await scroll.evaluateHandle(el => {
      const ended = { left: 0 }
      el.addEventListener('scrollend', () => { ended.left = el.scrollLeft }, { once: true })
      return ended
    })
    await scroll.press('ArrowRight')
    await expect(scroll).toBeFocused()
    await expect.poll(() => position.evaluate(end => end.left)).toBeGreaterThan(0)
    await position.dispose()
    await scroll.evaluate(el => { el.scrollLeft = el.scrollWidth })
    await expect(available).toBeInViewport({ ratio: 0.99 })
    expect(await main.evaluate(el => el.scrollLeft)).toBe(before)
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
  }
  expectNoUnmockedRoutes(log)
})

for (const width of [1440, 390]) {
  test(`按默认仓核对预留和批次 · ${width}px`, async ({ page }, info) => {
    await page.setViewportSize({ width, height: 940 })
    const log = await openStockPrepHarness(page, { actor: 'reader', scenario: 'ready', tab: 'help' })
    await mockShortage(page, 200, { ok: true, data: RECONCILIATION })
    await clickStockPrepTab(page, 'shortage')
    await expect(page.getByTestId('stock-prep-shortage-code-match')).toContainText('80% (4 / 5)')
    const steel = page.getByRole('button', { name: 'SYN-STEEL' })
    await steel.press('Enter')
    const basis = page.getByTestId('stock-prep-shortage-stock-basis')
    await expect(basis).toContainText('现存 6.25')
    await expect(basis).toContainText('已预留 1.25')
    await expect(basis).toContainText('可用 5 kg')
    await expect(basis).toContainText('3 条库存明细，合计 2 批')
    await expect(basis.getByRole('rowheader')).toHaveText(['001', '002'])
    await expect(page.getByTestId('stock-prep-shortage-row').first()).toContainText('5.25')
    if (width === 390) {
      const total = page.getByTestId('stock-prep-shortage-mobile-total')
      await expect(total).toBeInViewport({ ratio: 0.99 })
      await expect(total).toContainText('总需求 10.25 kg')
      await expect(total).toContainText('缺口 5.25 kg')
      await expect(total).toContainText('在途 12 kg')
    }
    await expect(basis).toBeInViewport({ ratio: 0.99 })
    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(0)
    const batch = page.getByTestId('stock-prep-shortage-batches')
    await expect(batch).toBeInViewport({ ratio: 0.99 })
    const path = info.outputPath(`stock-prep-batch-${width}.png`)
    await page.screenshot({ fullPage: true, path })
    await info.attach(`stock-prep-batch-${width}`, { path, contentType: 'image/png' })
    await page.getByRole('button', { name: 'SYN-WASHER' }).click()
    await expect(basis).toContainText('仅在其他仓库找到该物料')
    await expect(batch).toHaveCount(0)
    await page.getByRole('button', { name: 'SYN-ASSY' }).click()
    await expect(basis).toContainText('不按批次管理')
    await page.getByRole('button', { name: 'SYN-WIRE' }).click()
    await expect(basis).toHaveCount(0)
    expectNoUnmockedRoutes(log)
  })
}

for (const width of [1440, 390]) {
  test(`物料缺口 · ${width}px: warnings, exact figures and keyboard`, async ({ page }, info) => {
    const log = await open(page, width)
    await clickStockPrepTab(page, 'shortage')
    await expect(page.getByTestId('stock-prep-shortage-table')).toBeVisible()
    await expect(page.getByTestId('stock-prep-shortage-incomplete')).toContainText('1 个项目')
    await expect(page.getByTestId('stock-prep-shortage-warehouse-missing')).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-shortage-code-match')).toContainText('75% (3 / 4)')
    await expect(page.getByTestId('stock-prep-shortage-code-match')).toContainText('另有 2 行未填编码')
    await expect(page.getByTestId('stock-prep-shortage-row').first()).toContainText('123456789012345678.125')
    await expect(page.getByTestId('stock-prep-shortage-row').nth(1)).toContainText('有缺口')
    await expect(page.getByTestId('stock-prep-shortage-review-row')).toHaveCount(4)
    await expect(page.getByTestId('stock-prep-shortage-refresh-inventory')).toHaveCount(0)

    expect(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth), 'no sideways scroll').toBeLessThanOrEqual(0)
    expect(await page.getByTestId('stock-prep-shortage-table').getByRole('columnheader').first()
      .evaluate(cell => cell.clientWidth), 'room for a material code').toBeGreaterThanOrEqual(180)
    const scroll = page.getByTestId('stock-prep-shortage-table-scroll')
    if (width === 390) {
      expect(await scroll.evaluate(el => el.scrollWidth > el.clientWidth)).toBe(true)
      await scroll.evaluate(el => { el.scrollLeft = el.scrollWidth })
      await expect(page.getByTestId('stock-prep-shortage-review-row').first().locator('td').last()).toBeInViewport()
      await scroll.evaluate(el => { el.scrollLeft = 0 })
    }
    expect(await primaryFilledButtonCount(page, ROOT), 'solid buttons').toBe(0)
    expect(await page.locator(`${ROOT} button`).evaluateAll(buttons => buttons
      .filter(button => ['outset', 'inset'].includes(getComputedStyle(button).borderTopStyle)).length), 'browser-default buttons').toBe(0)

    // Two rows without a code open one at a time, from the keyboard.
    const nameless = page.getByTestId('stock-prep-shortage-review-row').nth(2).getByRole('button')
    await nameless.focus()
    await page.keyboard.press('Enter')
    await expect(page.getByTestId('stock-prep-shortage-project-details')).toHaveCount(1)
    await expect(nameless).toHaveAttribute('aria-expanded', 'true')
    const path = info.outputPath(`shortage-${width}.png`)
    await page.screenshot({ fullPage: true, path })
    await info.attach(`shortage-${width}`, { path, contentType: 'image/png' })
    await page.keyboard.press('Space')
    await expect(page.getByTestId('stock-prep-shortage-project-details')).toHaveCount(0)
    expectNoUnmockedRoutes(log)
  })
}

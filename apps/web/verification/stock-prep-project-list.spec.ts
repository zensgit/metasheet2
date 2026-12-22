import { expect, test, type Page } from '@playwright/test'
import {
  openStockPrepHarness,
  SYN_PROJECT_A,
  SYN_PROJECT_B,
  SYN_PROJECT_B_NAME,
  type StockPrepRouteLog,
} from './stock-prep-fixtures'

const home = 'stock-prep-operator-home'

function expectNoUnmockedRoutes(log: StockPrepRouteLog): void {
  expect(log.unmocked, '项目列表和看板的所有请求都应由合成数据覆盖').toEqual([])
}

async function expectNoHorizontalOverflow(page: Page) {
  await expect.poll(() => page.evaluate(() => {
    const root = document.documentElement
    return Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth
  })).toBeLessThanOrEqual(1)
}

test('桌面项目列表按名称与状态筛选、清空，再由行主操作进入对应看板', async ({ page }, testInfo) => {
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
  await blocked.click()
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
  await b.getByTestId(home + '-card-action').click()
  await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
  await expect(page.getByTestId('stock-prep-project-board-title')).toContainText(SYN_PROJECT_B)
  await expect(page.getByTestId('stock-prep-project-board-status')).toBeVisible()
  const yida = page.getByTestId('stock-prep-project-board-yida')
  await expect(yida).toBeDisabled()
  await expect(yida).toContainText('需管理员权限')
  await expect(page.getByTestId('stock-prep-project-board-yida-preview-toggle')).toHaveCount(0)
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

test('390px 屏幕可浏览列表并用键盘打开项目号输入框及帮助', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 })
  const log = await openStockPrepHarness(page, { actor: 'operator', scenario: 'ready' })
  await expect(page.getByTestId(home + '-card').filter({ hasText: SYN_PROJECT_A })).toBeVisible()
  await expectNoHorizontalOverflow(page)
  const filters = page.getByTestId(home + '-filters')
  expect(await filters.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1)
  await page.screenshot({ path: testInfo.outputPath('narrow-project-list.png') })

  const quick = page.getByTestId('stock-prep-home-quick-open')
  await expect(quick).toHaveAccessibleName(/\S/)
  await quick.focus()
  await page.keyboard.press('Enter')
  await expect(page.getByTestId('stock-prep-project-board-input')).toBeFocused()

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

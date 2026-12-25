// Real-browser witness for the grid's row menu (owner 2026-12-22): tick rows, right click on the tick, copy, right click,
// paste. Runs with the async Clipboard API and without it (a plain-HTTP deployment reached by IP has none).
import { expect, test, type Page } from '@playwright/test'
import { mkdirSync } from 'node:fs'

const OUT = 'verification-output'
const row = (page: Page, index: number) => page.locator('.meta-grid__row').nth(index)
const checkbox = (page: Page, index: number) => row(page, index).locator('.meta-grid__check-col input')
const menu = (page: Page) => page.locator('.context-menu')
const log = (page: Page) => page.evaluate(() => window.__ROW_MENU__)

for (const secure of [true, false]) {
  test(`copy ticked rows and paste them at the last row (${secure ? 'async clipboard' : 'no async clipboard'})`, async ({ page, context }) => {
    mkdirSync(OUT, { recursive: true })
    if (secure) await context.grantPermissions(['clipboard-read', 'clipboard-write'])
    else await page.addInitScript(() => Object.defineProperty(Navigator.prototype, 'clipboard', { value: undefined }))
    await page.setViewportSize({ width: 1100, height: 640 })
    await page.goto('/verification/grid-row-menu-harness.html')
    await checkbox(page, 2).check()
    await checkbox(page, 4).check()
    await checkbox(page, 4).click({ button: 'right' })
    await page.screenshot({ path: `${OUT}/grid-row-menu.png` })
    await menu(page).getByRole('menuitem', { name: '复制选中的 2 行' }).click()
    await expect(page.getByRole('status')).toContainText('已复制整行')

    // The note leaves on the next right click. That must not scroll the table and close the menu again.
    await checkbox(page, 12).scrollIntoViewIfNeeded()
    await page.waitForTimeout(200)
    await checkbox(page, 12).click({ button: 'right' })
    await page.waitForTimeout(200)
    await expect(menu(page)).toBeVisible()
    await page.screenshot({ path: `${OUT}/grid-row-menu-paste.png` })
    await menu(page).getByRole('menuitem', { name: '粘贴为新行（2 行）' }).click()

    // A cell offers its own commands only.
    await row(page, 12).locator('td').nth(3).click({ button: 'right' })
    await expect(menu(page)).toBeVisible()
    await expect(menu(page).getByRole('menuitem', { name: '复制单元格' })).toBeVisible()
    await expect(menu(page).getByRole('menuitem', { name: /新行|此行|选中的/ })).toHaveCount(0)
    await page.screenshot({ path: `${OUT}/grid-cell-menu.png` })
    await page.keyboard.press('Escape')

    // Ctrl/Cmd+V of the same rows with a cell focused adds rows; it never writes into the cell.
    await row(page, 12).locator('td').nth(3).click()
    await page.keyboard.press('ControlOrMeta+v')
    await expect.poll(() => log(page)).toEqual([['copy', ['r2', 'r4']], ['paste', 'menu'], ['paste', 'keyboard']])
  })
}

test('a row that cannot take the manual commands shows them disabled with the reason', async ({ page }) => {
  mkdirSync(OUT, { recursive: true })
  await page.setViewportSize({ width: 1100, height: 640 })
  await page.goto('/verification/grid-row-menu-harness.html')
  await checkbox(page, 1).click({ button: 'right' })
  const child = menu(page).getByRole('menuitem', { name: /在此组件下新增子件/ })
  await expect(child).toBeDisabled()
  await expect(child).toContainText('这一行缺少图号或名称')
  await expect(menu(page).getByRole('menuitem', { name: '复制为新行' })).toBeEnabled()
  const box = (await menu(page).boundingBox())!
  expect(box.x + box.width).toBeLessThanOrEqual(1100)
  expect(box.y + box.height).toBeLessThanOrEqual(640)
  await page.screenshot({ path: `${OUT}/grid-row-menu-reasons.png` })
})

test('ArrowDown shows a 2px solid outline on the focused menu item', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await page.goto('/verification/grid-row-menu-harness.html')
  await checkbox(page, 3).click({ button: 'right' })
  const enabled = menu(page).getByRole('menuitem', { disabled: false })
  await expect(enabled.first()).toBeFocused()
  await page.keyboard.press('ArrowDown')
  const second = enabled.nth(1)
  await expect(second).toBeFocused()
  await expect(second).toHaveCSS('outline-width', '2px')
  await expect(second).toHaveCSS('outline-style', 'solid')
  await page.keyboard.press('Escape')
  await expect(menu(page)).toBeHidden()
  await expect(page.locator('.meta-grid')).toBeFocused()
})

test('right-click opens the row menu without changing checkbox state', async ({ page }) => {
  await page.setViewportSize({ width: 1100, height: 640 })
  await page.goto('/verification/grid-row-menu-harness.html')
  const row3 = checkbox(page, 3)
  const row1 = checkbox(page, 1)
  await expect(row3).not.toBeChecked()
  await row3.click({ button: 'right' })
  await expect(menu(page).getByRole('menuitem', { disabled: false }).first()).toBeFocused()
  await expect(row3).not.toBeChecked()
  await page.keyboard.press('Escape')
  await expect(menu(page)).toBeHidden()
  await row3.check()
  await row1.check()
  await expect(row3).toBeChecked()
  await expect(row1).toBeChecked()
  await row1.click({ button: 'right' })
  await expect(row3).toBeChecked()
  await expect(row1).toBeChecked()
  await expect(menu(page)).toBeVisible()
  await expect(menu(page).getByRole('menuitem', { disabled: false }).first()).toBeFocused()
  await page.keyboard.press('Escape')
  await expect(menu(page)).toBeHidden()
  await row1.click()
  await expect(row1).not.toBeChecked()
})

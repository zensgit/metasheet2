import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { expect, test } from '@playwright/test'

const command = fileURLToPath(new URL('../../../scripts/ops/stock-prep-joint-reconciliation.mjs', import.meta.url))

for (const width of [390, 1440]) {
  test('synthetic joint reconciliation stays offline and removes stale quantities at ' + width, async ({ page }) => {
    // This standalone report needs no fixtures or API. Every request would be unexpected.
    const unmocked: string[] = []
    const expectNoUnmockedRoutes = () => expect(unmocked, 'report must stay offline').toEqual([])
    const errors: string[] = []
    await page.setViewportSize({ width, height: 850 })
    await page.route('**/*', route => {
      unmocked.push(route.request().method() + ' ' + new URL(route.request().url()).pathname)
      return route.abort()
    })
    page.on('pageerror', error => errors.push(error.message))
    page.on('console', message => {
      if (message.type() === 'error') errors.push(message.text())
    })
    await page.setContent(execFileSync(process.execPath, [command, '--html'], { encoding: 'utf8' }))

    const checkWidth = async () => {
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBe(width)
    }
    const scenarios = page.getByLabel('演练场景')
    const report = page.locator('#report')
    await expect(report).toContainText('5.25 kg 缺口')
    await expect(report).toContainText('单位不一致')
    await expect(report).toContainText('未找到编码')
    await checkWidth()
    await page.getByRole('button', { name: '查看预留分摊' }).click()
    await expect(page.getByText('1.25 kg', { exact: true })).toHaveCount(3)
    await expect(page.locator('tbody tr')).toHaveCount(3)
    await checkWidth()
    await page.getByLabel('核对物料').selectOption('SYN-WASHER')
    await expect(report).toContainText('零明细、零预留')
    await page.getByRole('button', { name: '安装位置' }).click()
    await expect(page.locator('tbody tr')).toHaveCount(6)
    await page.locator('tr').filter({ hasText: 'left' }).locator('summary').click()
    await expect(page.locator('details[open]')).toContainText('父位置 bom-v1-265c697')
    await checkWidth()

    await scenarios.selectOption('aligned')
    await expect(report).toContainText('全部可比')
    await expect(report).toContainText('5.25 kg 缺口')
    for (const name of ['remapped', 'quantity', 'control', 'allocation', 'cutoff', 'drift', 'warehouse']) {
      await scenarios.selectOption(name)
      await expect(report).toContainText('整批阻断')
      await expect(report).not.toContainText('5.25 kg')
      await expect(page.locator('table')).toHaveCount(0)
      await checkWidth()
    }
    await scenarios.selectOption('baseline')
    await expect(page.locator('tbody tr')).toHaveCount(5)
    expect(errors).toEqual([])
    expectNoUnmockedRoutes()
  })
}

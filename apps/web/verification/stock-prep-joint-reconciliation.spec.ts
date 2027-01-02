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
    const checkSemantics = async (rows: number, columns: number) => {
      const grid = page.getByRole('table')
      await expect(grid.getByRole('rowgroup')).toHaveCount(2)
      await expect(grid.getByRole('row')).toHaveCount(rows + 1)
      await expect(grid.getByRole('columnheader')).toHaveCount(columns)
      await expect(grid.getByRole('cell')).toHaveCount(rows * columns)
      expect(await grid.locator('td').evaluateAll(cells => cells.every(cell => {
        const header = document.getElementById(cell.getAttribute('headers') ?? '')
        return header?.getAttribute('scope') === 'col' && header.textContent === cell.firstElementChild?.textContent
      }))).toBe(true)
    }
    const scenarios = page.getByLabel('演练场景')
    const report = page.locator('#report')
    await expect(report).toContainText('5.25 kg 缺口')
    await expect(report).toContainText('单位不一致')
    await expect(report).toContainText('未找到编码')
    await checkSemantics(5, 9)
    await checkWidth()
    await page.getByRole('button', { name: '查看预留分摊' }).click()
    await expect(page.getByText('1.25 kg', { exact: true })).toHaveCount(3)
    await checkSemantics(3, 8)
    await checkWidth()
    await page.getByLabel('核对物料').selectOption({ label: 'SYN-WASHER · 件' })
    await expect(report).toContainText('零明细、零预留')
    await page.getByRole('button', { name: '安装位置' }).click()
    await checkSemantics(6, 9)
    await page.locator('tr').filter({ hasText: 'left' }).locator('summary').click()
    await expect(page.locator('details[open]')).toContainText('父位置 bom-v1-265c697')
    await checkWidth()

    await scenarios.selectOption('aligned')
    await expect(report).toContainText('全部可比')
    await expect(report).toContainText('5.25 kg 缺口')
    await scenarios.selectOption('mixed')
    await expect(report).toContainText('g、kg')
    await expect(report).toContainText('计量单位待核')
    await expect(report).not.toContainText(/undefined|null|5\.25 kg/)
    await page.getByRole('button', { name: '预留与库位' }).click()
    await expect(page.getByText('1 kg', { exact: true })).toHaveCount(3)
    await page.getByLabel('核对物料').selectOption({ label: 'SYN-STEEL · g' })
    await expect(page.getByText('250 g', { exact: true })).toHaveCount(3)
    await checkSemantics(1, 8)
    for (const name of ['remapped', 'quantity', 'control', 'allocation', 'cutoff', 'drift', 'warehouse', 'misplaced']) {
      await scenarios.selectOption(name)
      await expect(report).toContainText('整批阻断')
      if (name === 'allocation') {
        await expect(report).toContainText('同一库位的预留与分摊数量不符')
        await expect(report.getByRole('group', { name: '库存位置' })).toContainText(/0\.75 kg.*批次 001.*库位 L1/)
        await expect(report.getByRole('group', { name: '分摊位置' })).toContainText(/0\.25 kg.*批次 001.*库位 L1/)
      }
      await expect(report).not.toContainText('5.25 kg')
      await expect(page.locator('table')).toHaveCount(0)
      await checkWidth()
    }
    await expect(report).toContainText('分摊明细与库存位置不符')
    await expect(report.getByRole('group', { name: '库存位置' })).toContainText(/0\.25 kg.*批次 001.*库位 L2.*辅助属性 无/)
    await expect(report.getByRole('group', { name: '分摊位置' })).toContainText(/0\.25 kg.*批次 002.*库位 L1.*辅助属性 A1/)
    await scenarios.selectOption('baseline')
    await expect(page.locator('tbody tr')).toHaveCount(5)
    expect(errors).toEqual([])
    expectNoUnmockedRoutes()
  })
}

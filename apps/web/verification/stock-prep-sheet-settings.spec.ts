import { expect, test } from '@playwright/test'
import { defaultPlan } from '../src/services/integration/stockPreparation/materialDisposition'
import type { MaterialChangeRules } from '../src/services/integration/stockPreparation/materialChangeRules'
import {
  openStockPrepHarness,
  SYN_PROJECT_A,
  SYN_PROJECT_B,
  SYN_REGISTERED_DISPATCH_TARGET,
  SYN_TENANT_ID,
  type StockPrepRouteLog,
} from './stock-prep-fixtures'

function expectNoUnmockedRoutes(log: StockPrepRouteLog): void {
  expect(log.unmocked).toEqual([])
}

test('已登记项目的三种物料规则可选，自定义方案仅保存到当前项目表，重开后可核对', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1360, height: 950 })
  const changes: Array<{ method: string; url: string }> = []
  page.on('request', request => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) changes.push({ method: request.method(), url: request.url() })
  })
  const log = await openStockPrepHarness(page, {
    actor: 'stockadmin', scenario: 'archivedReceipts', tab: 'project-board', projectNo: SYN_PROJECT_A,
  })
  const toggle = page.getByTestId('stock-prep-project-material-rules-toggle')
  await expect(toggle).toBeVisible()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(log.calls.filter(call => call.path.endsWith('/material-change-rules'))).toEqual([])

  const registryPath = '/api/integration/stock-preparation/project-targets'
  const rulesPath = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A + '/target/material-change-rules'
  const target = SYN_REGISTERED_DISPATCH_TARGET
  const planName = '售后回填复核'
  let version = 1
  let rules: MaterialChangeRules = { active: defaultPlan('std'), saved: [] }
  const readVersions: number[] = []
  // Keep the shared fixture's refusal for every other method, project and route.
  await page.route(url => url.pathname.startsWith('/api/integration/stock-preparation/'), async route => {
    const request = route.request()
    const url = new URL(request.url())
    if (url.pathname !== registryPath && url.pathname !== rulesPath) return route.fallback()
    expect(url.searchParams.get('tenantId')).toBe(SYN_TENANT_ID)
    if (url.pathname === registryPath && request.method() === 'GET') {
      return route.fulfill({ json: { ok: true, data: { count: 2, limit: 200, items: [
        { status: 'active', projectNo: SYN_PROJECT_B, sheetId: 'syn-sheet-b' },
        { status: 'active', projectNo: SYN_PROJECT_A, sheetId: target.sheetId },
      ] } } })
    }
    if (url.pathname !== rulesPath || url.searchParams.has('history')) return route.fallback()
    if (request.method() === 'POST') {
      const body = request.postDataJSON()
      expect(Object.keys(body).sort()).toEqual(['expectedTargetId', 'expectedVersion', 'rules'])
      expect(body).toEqual({ expectedTargetId: target.registrationId, expectedVersion: 1,
        rules: { active: { ...defaultPlan('spare'), name: planName,
          actions: { quantity_increase: 'choose' }, manual: { purchase_reply: 'reconfirm' },
        }, saved: [] } })
      expect(version).toBe(1)
      rules = body.rules
      version++
    } else if (request.method() === 'GET') {
      readVersions.push(version)
    } else return route.fallback()
    return route.fulfill({ json: { ok: true, data: { projectNo: SYN_PROJECT_A, sheetId: target.sheetId,
      targetId: target.registrationId, status: 'active', version, rules, may: { set: true },
      ...(request.method() === 'POST' ? { written: true } : {}),
    } } })
  })

  await toggle.click()
  const editor = page.getByTestId('material-rules-settings')
  const more = editor.getByRole('button', { name: '更多', exact: true })
  const customize = editor.getByRole('button', { name: '改名或自定义字段' })
  const quantity = editor.getByTestId('stock-prep-rule-quantity_increase')
  const purchaseReply = editor.getByTestId('stock-prep-rule-purchase_reply')
  await expect(editor).toContainText('订单方案 v1')
  await more.click()
  for (const [label, expected] of [['标准设备', 'supplement'], ['非标设备', 'choose'], ['售后备件', 'independent']]) {
    const preset = editor.getByRole('button', { name: label, exact: true })
    await preset.click()
    await expect(preset).toHaveAttribute('aria-pressed', 'true')
    await customize.click()
    await expect(quantity).toHaveValue(expected)
  }
  await editor.getByRole('textbox', { name: '方案名称' }).fill(planName)
  await quantity.selectOption('choose')
  await purchaseReply.selectOption('reconfirm')
  await expect(quantity).toHaveValue('choose')
  await expect(purchaseReply).toHaveValue('reconfirm')
  await editor.getByRole('button', { name: '采用此方案', exact: true }).click()
  expect(changes).toEqual([])
  await editor.getByTestId('stock-prep-project-material-change-rules-set').click()
  await expect(editor).toContainText('订单方案 v2')

  const readsBeforeReload = readVersions.length
  await page.reload()
  await expect(toggle).toHaveAttribute('aria-expanded', 'false')
  expect(readVersions).toHaveLength(readsBeforeReload)
  await toggle.click()
  await expect(editor).toContainText('订单方案 v2')
  expect(readVersions.at(-1)).toBe(2)
  await expect(editor.getByText(planName, { exact: true })).toBeVisible()
  await more.click()
  await customize.click()
  await expect(quantity).toHaveValue('choose')
  await expect(purchaseReply).toHaveValue('reconfirm')
  await editor.screenshot({ path: testInfo.outputPath('material-rule-settings.png') })
  expect(changes.map(({ method, url }) => [method, new URL(url).pathname])).toEqual([['POST', rulesPath]])
  expectNoUnmockedRoutes(log)
})

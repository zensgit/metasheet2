import { expect, test, type Page } from '@playwright/test'
import {
  catalog, commandId, connection, draft, fields, id, initialized, list, preview, setting, token,
} from '../tests/fixtures/yidaTargetSettings'

const owner = '/api/integration/yida-owner-send'
const harness = '/verification/stock-prep-yida-targets-harness.html'
const record = { id: 'record1', label: '合成齿轮' }

function expectNoUnmockedRoutes(unmocked: readonly string[]): void {
  expect(unmocked, '宜搭配置和推送预览的请求都应由合成数据覆盖').toEqual([])
}

async function openTargets(page: Page, baseURL: string | undefined) {
  const origin = new URL(baseURL ?? 'about:blank')
  if (!['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) throw new Error('Local Vite server required')
  const calls: { endpoint: string; body: unknown }[] = []
  const unmocked: string[] = []
  const script = `
    import { createApp, h } from '/@id/vue'
    import Targets from '/src/components/integration/stockPreparation/StockPreparationYidaTargets.vue'
    import '/src/styles/tokens.css'
    import '/src/App.vue?vue&type=style&index=0&lang.css'
    const record = ${JSON.stringify(record)}
    createApp({ render: () => h(Targets, {
      sheetId: 'sheet1', fields: ${JSON.stringify(fields)},
      views: [{ id: 'view1', sheetId: 'sheet1', type: 'grid', name: '备料登记' }],
      availableRows: [record], labels: { [record.id]: record.label }, selectedIds: [record.id],
    }) }).mount('#app')
  `
  const responses = new Map<string, unknown>([
    ['GET /initialization', initialized],
    ['GET /targets', list([1, 2])],
    ['POST /target-settings/list', { settings: [setting(1, { name: '产品资料表' })] }],
    ['GET /connections', { connections: [connection] }],
    ['POST /initialization/connection-test', {
      commandId, mode: 'saved', outcome: 'ok', tokenIssued: true, tokenRetained: false,
      externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok', fields: catalog(2).fields },
    }],
    ['POST /target-settings/draft', { matched: true, draft: draft(1) }],
    ['POST /preview', preview(1)],
  ])
  await page.addInitScript(value => localStorage.setItem('auth_token', value), token)
  await page.route('**/*', async route => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin.origin) {
      unmocked.push('external request')
      return route.abort()
    }
    if (url.pathname === harness) {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html>
        <html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
        <title>宜搭配置合成验收</title></head><body><main id="app"></main><script type="module">${script}</script></body></html>` })
    }
    if (!url.pathname.startsWith('/api/')) return route.continue()
    const endpoint = req.method() + ' ' + url.pathname.slice(owner.length)
    if (url.pathname.startsWith(owner + '/') && responses.has(endpoint)) {
      calls.push({ endpoint, body: req.postDataJSON() })
      return route.fulfill({ json: { ok: true, data: responses.get(endpoint) } })
    }
    unmocked.push(req.method() + ' ' + url.pathname)
    return route.fulfill({ status: 404, json: { ok: false, error: { code: 'UNMOCKED_ROUTE' } } })
  })
  await page.goto(harness)
  await page.getByTestId('sp-push-open').click()
  return { calls, unmocked }
}

for (const [device, width, height] of [['desktop', 1360, 1000], ['mobile', 390, 844]] as const) {
  test(`宜搭配置 · ${device} · 自动匹配和示例预览只读`, async ({ page, baseURL }, testInfo) => {
    await page.setViewportSize({ width, height })
    const { calls, unmocked } = await openTargets(page, baseURL)
    await page.getByTestId('sp-push-settings').click()
    await page.getByTestId('sp-target-edit-2').click()
    await page.getByTestId('sp-target-name').fill('备料测试表')
    await page.getByTestId('sp-yida-reuse-read').click()
    const editor = page.getByTestId('sp-yida-target-editor')
    const column = editor.getByTestId('sp-target-column-component2')
    await expect(column).toHaveValue('column2')
    const before = calls.slice()
    expect(before.map(call => call.endpoint)).toEqual([
      'GET /initialization', 'GET /targets', 'POST /target-settings/list',
      'GET /connections', 'POST /initialization/connection-test',
    ])
    await column.selectOption('')
    await expect(column).toHaveValue('')
    await editor.getByTestId('sp-target-auto-match').click()
    await expect(column).toHaveValue('column2')
    await page.screenshot({ path: testInfo.outputPath('yida-settings-' + device + '.png'), animations: 'disabled' })
    await editor.getByTestId('sp-target-preview-example').click()
    const example = editor.getByTestId('sp-target-example-panel')
    await expect(example).toBeVisible()
    await expect(example).toContainText(fields[2].name)
    await expect(example.locator('dd')).toContainText(['DEMO-001', 'CD-101', '传动轴'])
    await expect(example).not.toContainText(record.label)
    expect(calls).toEqual(before)
    await expect(editor.getByTestId('sp-target-save')).toBeDisabled()
    await example.scrollIntoViewIfNeeded()
    await page.screenshot({ path: testInfo.outputPath('yida-example-' + device + '.png'), animations: 'disabled' })
    await editor.getByTestId('sp-target-remove-component2').click()
    await expect(column).toHaveCount(0)
    await expect(example).toHaveCount(0)
    await editor.getByTestId('sp-target-preview-example').click()
    await expect(example).not.toContainText('传动轴')
    await editor.getByTestId('sp-target-add-pair').click()
    await editor.getByTestId('sp-target-add-picker').selectOption('component2')
    await expect(column).toBeFocused()
    await expect(column).toHaveValue('')
    await column.selectOption('column2')
    expect(calls).toEqual(before)
    await editor.getByTestId('sp-target-cancel').click()
    await page.getByTestId('sp-target-close').click()
    expect(calls).toEqual(before)
    expectNoUnmockedRoutes(unmocked)
  })
}

test('已选记录只为所选目标建立预览，无授权和发送', async ({ page, baseURL }) => {
  const { calls, unmocked } = await openTargets(page, baseURL)
  const pick = page.getByTestId('sp-push-pick-1')
  await expect(pick).toBeVisible()
  await expect(page.getByTestId('sp-push-pick-2')).toHaveCount(0)
  const before = calls.slice()
  await pick.check()
  expect(calls).toEqual(before)
  await page.getByTestId('sp-push-preview').click()
  await expect(page.getByTestId('sp-batch-counts')).toContainText('可授权 1')
  await expect(page.getByTestId('sp-target-send-approved')).toBeDisabled()
  expect(calls.slice(before.length).map(call => call.endpoint)).toEqual(['POST /target-settings/draft', 'POST /preview'])
  expect(calls[before.length].body).toEqual({ sheetId: 'sheet1', recordId: record.id, version: 1, targetRef: id(1) })
  expectNoUnmockedRoutes(unmocked)
})

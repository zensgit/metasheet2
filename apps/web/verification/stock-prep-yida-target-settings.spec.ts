import { expect, test, type Page } from '@playwright/test'
import {
  catalog, commandId, connection, draft, fields, id, initialized, list, preview, setting, settingsList, token,
} from '../tests/fixtures/yidaTargetSettings'

const owner = '/api/integration/yida-owner-send'
const harness = '/verification/stock-prep-yida-targets-harness.html'
const record = { id: 'record1', label: '合成齿轮' }

function expectNoUnmockedRoutes(unmocked: readonly string[]): void {
  expect(unmocked, '宜搭配置和推送预览的请求都应由合成数据覆盖').toEqual([])
}

async function openTargets(page: Page, baseURL: string | undefined, form = catalog(2), projectEntry = false) {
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
      openSettingsOnEntry: ${projectEntry}, sheetId: 'sheet1', fields: ${JSON.stringify(fields)},
      views: [{ id: 'view1', sheetId: 'sheet1', type: 'grid', name: '备料登记' }],
      availableRows: [record], labels: { [record.id]: record.label }, selectedIds: [record.id],
    }) }).mount('#app')
  `
  const responses = new Map<string, unknown>([
    ['GET /initialization', initialized],
    ['GET /targets', list([1, 2])],
    ['POST /target-settings/list', settingsList([setting(1, { name: '产品资料表' })])],
    ['GET /connections', { connections: [connection] }],
    ['POST /connections', { ...connection, name: '合成新连接', connectionId: id(91) }],
    ['POST /initialization/connection-test', {
      commandId, mode: projectEntry ? 'candidate' : 'saved', outcome: 'ok', tokenIssued: true, tokenRetained: false,
      externalWriteAttempted: false, canSend: false, formRead: { outcome: 'ok', fields: form.fields },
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
      return route.fulfill({ status: endpoint === 'POST /connections' ? 201 : 200, json: { ok: true, data: responses.get(endpoint) } })
    }
    unmocked.push(req.method() + ' ' + url.pathname)
    return route.fulfill({ status: 404, json: { ok: false, error: { code: 'UNMOCKED_ROUTE' } } })
  })
  await page.goto(harness)
  if (!projectEntry) await page.getByTestId('sp-push-open').click()
  return { calls, unmocked }
}

test('从项目直开宜搭配置，新增连接后使用已读字段，不触发业务推送', async ({ page, baseURL }, testInfo) => {
  const { calls, unmocked } = await openTargets(page, baseURL, catalog(2), true)
  await page.getByTestId('sp-target-add').click()
  await page.getByTestId('sp-yida-new-open').click()
  const input = (key: string) => page.getByTestId('sp-yida-new-' + key)
  await expect(input('save')).toBeDisabled()
  await page.screenshot({ path: testInfo.outputPath('yida-new-connection.png'), animations: 'disabled' })
  await input('name').fill('合成新连接')
  await input('app').fill(connection.appType)
  await input('form').fill('FORM-SYN')
  for (const key of ['appKey', 'appSecret', 'systemToken', 'userId']) await input(key).fill('SYN-' + key)
  await input('save').click()
  await expect(page.getByTestId('sp-target-column-component2')).toHaveValue('column2')
  expect(calls.map(call => call.endpoint)).toEqual([
    'GET /initialization', 'GET /targets', 'POST /target-settings/list', 'GET /connections',
    'POST /initialization/connection-test', 'POST /connections',
  ])
  expect(calls.at(-2)?.body).toMatchObject({ mode: 'candidate', purpose: 'add-connection' })
  expectNoUnmockedRoutes(unmocked)
})

async function openTargetEditor(page: Page, baseURL: string | undefined, form = catalog(2)) {
  const log = await openTargets(page, baseURL, form)
  await page.getByTestId('sp-push-settings').click()
  await page.getByTestId('sp-target-edit-2').click()
  await page.getByTestId('sp-target-name').fill('备料测试表')
  await page.getByTestId('sp-yida-reuse-read').click()
  const editor = page.getByTestId('sp-yida-target-editor')
  const column = editor.getByTestId('sp-target-column-component2')
  await expect(column).toHaveValue('column2')
  return { ...log, editor, column }
}

for (const [device, width, height] of [['desktop', 1360, 1000], ['mobile', 390, 844]] as const) {
  test('宜搭配置 · ' + device + ' · 选项随表单字段带出，手工改动后显示差异，点按钮才换回', async ({ page, baseURL }, testInfo) => {
    await page.setViewportSize({ width, height })
    const form = catalog(2)
    Object.assign(form.fields[0], { label: '设备编号', componentName: 'SelectField', options: ['设备甲', '设备乙'] })
    const { unmocked, editor } = await openTargetEditor(page, baseURL, form)
    await editor.getByTestId('sp-target-add-pair').click()
    await editor.getByTestId('sp-target-add-picker').selectOption('component0')
    await editor.getByTestId('sp-target-column-component0').selectOption('column0')
    const box = editor.getByTestId('sp-choice-options-component0')
    const note = editor.getByTestId('sp-choice-form-component0')
    // New choices start by writing the text as it is, with no list to fill in.
    const mode = editor.getByTestId('sp-choice-mode-component0')
    await expect(mode).toHaveValue('raw')
    await expect(box).toHaveCount(0)
    await mode.selectOption('original')
    await expect(box).toHaveValue('设备甲\n设备乙')
    await expect(note).toContainText('共 2 个，与上面一致')
    await note.scrollIntoViewIfNeeded()
    await page.screenshot({ path: testInfo.outputPath('yida-form-options-' + device + '.png'), animations: 'disabled' })
    await box.fill('设备甲\n设备丙')
    await expect(note).toContainText('表单里有、上面没有：设备乙')
    await expect(note).toContainText('上面有、表单里没有：设备丙')
    await expect(box).toHaveValue('设备甲\n设备丙')
    await page.screenshot({ path: testInfo.outputPath('yida-form-options-differ-' + device + '.png'), animations: 'disabled' })
    expect(await note.evaluate(node => node.scrollWidth <= node.clientWidth)).toBe(true)
    await note.getByRole('button', { name: '改用表单的选项' }).click()
    await expect(box).toHaveValue('设备甲\n设备乙')
    await expect(box).toBeFocused()
    expectNoUnmockedRoutes(unmocked)
  })

  test('宜搭配置 · ' + device + ' · 项目号可对应不同设备编号，单选与多选均可本地试算', async ({ page, baseURL }, testInfo) => {
    await page.setViewportSize({ width, height })
    const form = catalog(2)
    Object.assign(form.fields[0], { label: '设备编号', componentName: 'SelectField' })
    form.fields[1].componentName = 'MultiSelectField'
    const { calls, unmocked, editor } = await openTargetEditor(page, baseURL, form)
    const before = calls.slice()
    const get = (name: string) => editor.getByTestId(name)
    await page.getByRole('button', { name: '最大化', exact: true }).click()
    await get('sp-target-add-pair').click()
    await get('sp-target-add-picker').selectOption('component0')
    await get('sp-target-column-component0').selectOption('column0')
    await expect(get('sp-choice-component0')).toContainText('不检查是否在宜搭选项中')
    await get('sp-choice-mode-component0').selectOption('original')
    await expect(get('sp-choice-component0')).toContainText('可选的编号')
    await get('sp-choice-options-component0').fill('设备甲\n设备乙')
    await get('sp-choice-mode-component0').selectOption('map')
    await get('sp-choice-from-component0-0').fill('SYN-01')
    await get('sp-choice-value-component0-0').selectOption('设备乙')
    await get('sp-choice-component0').locator('summary').click()
    await get('sp-choice-sample-component0').fill('SYN-02')
    await expect(get('sp-choice-result-component0')).toContainText('阻断')
    await get('sp-choice-sample-component0').fill('SYN-01')
    await expect(get('sp-choice-result-component0')).toContainText('设备乙')
    await get('sp-choice-mode-component1').selectOption('fixed')
    await get('sp-choice-options-component1').fill('生产\n采购')
    for (const name of ['生产', '采购']) await get('sp-choice-component1').getByRole('checkbox', { name }).check()
    await get('sp-choice-component1').locator('summary').click()
    await get('sp-choice-sample-component1').fill('D-01')
    await expect(get('sp-choice-result-component1')).toContainText('生产、采购')
    await get('sp-target-confirm').check()
    await expect(get('sp-target-save')).toBeEnabled()
    const dialog = page.getByTestId('sp-target-dialog')
    const overflow = await dialog.evaluate(panel => Math.max(...[panel, ...panel.children].map(el => el.scrollWidth - el.clientWidth)))
    expect(overflow).toBeLessThanOrEqual(1)
    await get('sp-target-pair-component0').evaluate(element => element.scrollIntoView({ block: 'start' }))
    await page.screenshot({ path: testInfo.outputPath('yida-options-' + device + '.png'), animations: 'disabled' })
    await get('sp-choice-from-component0-0').fill('')
    await expect(get('sp-target-confirm')).not.toBeChecked()
    await expect(get('sp-target-save')).toBeDisabled()
    expect(calls).toEqual(before)
    expectNoUnmockedRoutes(unmocked)
  })

  test(`宜搭配置 · ${device} · 最大化和还原保留未保存的设置与字段对应关系`, async ({ page, baseURL }, testInfo) => {
    await page.setViewportSize({ width, height })
    const { calls, unmocked, editor, column } = await openTargetEditor(page, baseURL)
    const before = calls.slice()
    const dialog = page.getByTestId('sp-target-dialog')
    const maximize = dialog.getByRole('button', { name: '最大化', exact: true })
    const restore = dialog.getByRole('button', { name: '还原', exact: true })
    const view = editor.getByTestId('sp-target-view')
    const enabled = editor.getByTestId('sp-target-enabled')
    await view.selectOption('view1')
    await enabled.uncheck()
    await column.selectOption('')
    const checkDraft = async () => {
      await expect(editor.getByTestId('sp-target-name')).toHaveValue('备料测试表')
      await expect(view).toHaveValue('view1')
      await expect(enabled).not.toBeChecked()
      await expect(column).toHaveValue('')
      const overflow = await dialog.evaluate(panel => Math.max(
        document.documentElement.scrollWidth - window.innerWidth,
        ...[panel, ...panel.children].map(element => element.scrollWidth - element.clientWidth),
      ))
      expect(overflow).toBeLessThanOrEqual(1)
      expect(calls).toEqual(before)
      expectNoUnmockedRoutes(unmocked)
    }
    await checkDraft()
    const initial = await dialog.boundingBox()
    expect(initial?.width).toBeLessThan(width)
    expect(initial?.height).toBeLessThan(height)
    await maximize.click()
    await expect(restore).toBeVisible()
    await expect.poll(() => dialog.boundingBox()).toEqual({ x: 0, y: 0, width, height })
    await checkDraft()
    await page.screenshot({ path: testInfo.outputPath('yida-maximized-' + device + '.png'), animations: 'disabled' })
    await restore.click()
    await expect(maximize).toBeVisible()
    await expect.poll(() => dialog.boundingBox()).toEqual(initial)
    await checkDraft()
    await page.screenshot({ path: testInfo.outputPath('yida-restored-' + device + '.png'), animations: 'disabled' })
  })

  test(`宜搭配置 · ${device} · 自动匹配和示例预览只读`, async ({ page, baseURL }, testInfo) => {
    await page.setViewportSize({ width, height })
    const { calls, unmocked, editor, column } = await openTargetEditor(page, baseURL)
    const before = calls.slice()
    expect(before.map(call => call.endpoint)).toEqual([
      'GET /initialization', 'GET /targets', 'POST /target-settings/list', 'GET /initialization',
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

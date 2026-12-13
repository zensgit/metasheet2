import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { populateImportedTable } from './populate-imported-table.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const { chromium, expect } = createRequire(process.env.R87_PACKAGE_ROOT ? join(process.env.R87_PACKAGE_ROOT, 'package.json') : '/tmp/metasheet-r87-generic-delivery-tgz-extract/metasheet-generic-candidate-v2.5.0-20261213-242b5223f-wc2/package.json')('@playwright/test')
const scenario = process.env.R87_SCENARIO ?? 'purchase'
const scenarios = {
  purchase: { name: '采购申请', title: '采购事项', fields: [{ name: '项目' }, { name: '采购数量' }, { name: '采购结果' }], titles: ['复用办公纸张', '复用打印耗材'], project: '复用办公采购' },
  dispatch: { name: '工单派发', title: '工单名称', fields: [{ name: '项目' }, { name: '负责人' }, { name: '办理结果' }], titles: ['复用设备检修', '复用设备保养', '复用环境巡查'], owners: ['handler', 'handler', 'reviewer'], project: '复用设备维护' },
  inspection: { name: '巡检整改', title: '巡检事项', fields: [{ name: '整改结果' }, { name: '核验结果' }], titles: ['复用配电标识', '复用消防通道'] },
}
const spec = scenarios[scenario]
assert.ok(spec)
const source = JSON.parse(readFileSync(join(here, '../r87-self-service-20261213/prepared-tables.json'), 'utf8')).tables.find(item => item.scenario === scenario)
const origin = new URL(process.env.R87_APP_ORIGIN ?? 'http://127.0.0.1:5198').origin
assert.ok(['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname))
const outputDir = join(here, 'reuse-' + scenario + '-' + new Date().toISOString().replaceAll(/[:.]/g, '-'))
mkdirSync(outputDir, { recursive: true })
const receipt = { status: 'running', scenario, origin, source: source.context, actions: [], assertions: [], screenshots: [], pageErrors: [], blockedExternal: [], uiWrites: [] }
let browser, page
const persist = () => writeFileSync(join(outputDir, 'receipt.json'), JSON.stringify(receipt, null, 2) + '\n')
async function action(label, operation) { receipt.actions.push(label); persist(); console.log(label); return operation() }
async function shot(name, target = page) { await target.screenshot({ path: join(outputDir, name + '.png'), animations: 'disabled' }); receipt.screenshots.push(name + '.png'); persist() }
function data(body) { assert.notEqual(body.ok, false, JSON.stringify(body)); return body.ok === true ? body.data : body }
async function get(path) {
  const response = await page.evaluate(async path => {
    const r = await fetch(path, { method: 'GET', redirect: 'error', headers: { Authorization: 'Bearer ' + localStorage.getItem('auth_token') } })
    return { status: r.status, body: await r.json() }
  }, path)
  assert.equal(response.status, 200, JSON.stringify(response.body)); return data(response.body)
}
async function uiWrite(method, path, label, operation) {
  const [response] = await Promise.all([page.waitForResponse(r => r.request().method() === method && new URL(r.url()).pathname === path), action(label, operation)])
  const body = await response.json(); assert.ok(response.ok(), `${label}: ${response.status()} ${JSON.stringify(body)}`); return data(body)
}
const viewPath = () => `/api/multitable/view?sheetId=${receipt.context.sheetId}&viewId=${receipt.context.viewId}`
function mapConfig(config, sourceFields, destinationFields) {
  const ids = new Map(sourceFields.map((field, index) => [field.id, destinationFields[index].id]))
  const id = value => { assert.ok(ids.has(value), 'Every binding must refer to selected structure'); return ids.get(value) }
  return {
    fields: config.fields.map(field => ({ ...field, id: id(field.id) })),
    workflow: { ...config.workflow, groupFieldIds: config.workflow.groupFieldIds?.map(id) ?? [], ownerFieldId: config.workflow.ownerFieldId ? id(config.workflow.ownerFieldId) : null },
    handlerResults: config.handlerResults ? { ...config.handlerResults, byNode: Object.fromEntries(Object.entries(config.handlerResults.byNode).map(([key, fields]) => [key, fields.map(field => ({ ...field, id: id(field.id) }))])) } : null,
  }
}
try {
  browser = await chromium.launch({ headless: true })
  const context = await browser.newContext({ viewport: { width: 1440, height: 1050 }, locale: 'zh-CN', serviceWorkers: 'block' })
  await context.addInitScript(() => { globalThis.__APPROVAL_MOCK__ = false })
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || ['data:', 'blob:'].includes(url.protocol)) return route.continue()
    receipt.blockedExternal.push(url.origin); return route.abort()
  })
  await context.routeWebSocket('**/*', socket => {
    if (['127.0.0.1', 'localhost', '[::1]'].includes(new URL(socket.url()).hostname)) socket.connectToServer()
    else { receipt.blockedExternal.push(new URL(socket.url()).origin); socket.close() }
  })
  page = await context.newPage(); page.setDefaultTimeout(20000)
  page.on('pageerror', error => receipt.pageErrors.push(error.message))
  page.on('response', response => {
    const method = response.request().method(), path = new URL(response.url()).pathname
    if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && path.startsWith('/api/')) receipt.uiWrites.push({ method, path, status: response.status() })
  })
  await page.goto(origin + '/login')
  await page.locator('input[autocomplete=username]').fill('r87-package-requester@example.invalid')
  await page.locator('input[autocomplete=current-password]').fill('Synthetic-R87-Local-Only!')
  await page.locator('button[type=submit]').click(); await expect(page).not.toHaveURL(/\/login/)
  await page.goto(`${origin}/multitable/${source.context.sheetId}/${source.context.viewId}`)
  receipt.sourceConfig = await get(`/api/multitable/sheets/${source.context.sheetId}/batch-result-config`)
  receipt.sourceView = await get(`/api/multitable/view?sheetId=${source.context.sheetId}&viewId=${source.context.viewId}`)
  await action('从现有表保存配置方案', () => page.locator('[data-action=save-sheet-as-template]').click())
  const dialog = page.getByTestId('save-sheet-as-template-dialog')
  await dialog.getByTestId('save-sheet-as-template-name').fill(spec.name + '复用验收 ' + Date.now())
  await dialog.getByTestId('save-sheet-as-template-batch').check()
  await expect(dialog.getByTestId('save-sheet-as-template-share')).not.toBeChecked()
  await shot('save-proposal-1440', dialog)
  const saved = await uiWrite('POST', '/api/multitable/templates', '保存私有配置模板', () => dialog.locator('[data-action=save-sheet-as-template-submit]').click())
  receipt.savedTemplate = saved.template
  assert.equal(saved.template.visibility, 'private')
  assert.equal(saved.template.sheets.length, 1)
  const descriptor = saved.template.sheets[0]
  assert.equal(descriptor.batchWorkflow.version, 1)
  const templateMapped = mapConfig(receipt.sourceConfig, receipt.sourceView.fields, descriptor.fields)
  for (const key of ['fields', 'workflow', 'handlerResults']) assert.deepEqual(descriptor.batchWorkflow[key], templateMapped[key])
  const serialized = JSON.stringify(descriptor.batchWorkflow)
  for (const field of receipt.sourceView.fields) assert.ok(!serialized.includes(field.id))
  for (const row of receipt.sourceView.rows) assert.ok(!serialized.includes(row.id))
  assert.ok(!serialized.includes('r87-package-'))
  receipt.assertions.push('Saved private descriptor uses local field bindings and contains no source rows, record IDs or person assignments')
  await dialog.getByTestId('save-sheet-as-template-center-link').click()
  const card = page.locator(`[data-template-id="${saved.template.id}"]`)
  const installed = await uiWrite('POST', `/api/multitable/templates/${saved.template.id}/install`, '从模板新建空表', () => card.locator('.meta-template-card__install').click())
  const sheet = installed.sheets[0], view = installed.views.find(v => v.sheetId === sheet.id)
  assert.equal(sheet.batchWorkflowPending, true)
  receipt.context = { sheetId: sheet.id, viewId: view.id, baseId: installed.base.id }
  receipt.sheetUrl = `${origin}/multitable/${sheet.id}/${view.id}`
  receipt.fields = installed.fields.filter(field => field.sheetId === sheet.id)
  await expect(page).toHaveURL(new RegExp(`/multitable/${sheet.id}/${view.id}.*batchSetup=1`))
  assert.deepEqual((await get(viewPath())).rows, [])
  assert.deepEqual(await get(`/api/multitable/sheets/${sheet.id}/batch-pushes`), [])
  assert.deepEqual(receipt.fields.map(({ name, type }) => ({ name, type })), receipt.sourceView.fields.map(({ name, type }) => ({ name, type })))
  const configPath = `/api/multitable/sheets/${sheet.id}/batch-result-config`
  const pending = await get(configPath)
  receipt.pending = pending
  assert.deepEqual(pending.fields, [])
  assert.ok(!pending.workflow?.templateId)
  const expected = mapConfig(descriptor.batchWorkflow, descriptor.fields, receipt.fields)
  for (const key of ['fields', 'workflow', 'handlerResults']) assert.deepEqual(pending.proposal[key], expected[key])
  receipt.assertions.push('Installation creates an empty table and correctly remapped pending settings; active configuration is empty')
  const config = page.locator('.batch-result-config')
  if (!(await config.evaluate(el => el.open))) await config.locator(':scope > summary').click()
  await config.getByTestId('batch-config-proposal-load').click()
  await expect(config.getByTestId('batch-config-template')).toHaveValue(expected.workflow.templateId)
  await expect(config.getByTestId('batch-config-proposal-route')).toBeVisible()
  if (scenario !== 'dispatch') {
    await expect(config.getByTestId('batch-config-proposal-route')).toContainText('备料办理人')
    await expect(config.getByTestId('batch-config-proposal-route')).toContainText('备料审核人')
  } else {
    await expect(config.getByTestId('batch-config-proposal-route')).toContainText('批次负责人')
    await expect(config.getByTestId('batch-config-proposal-route')).not.toContainText('batch_handler_users')
  }
  await expect(config.getByRole('button', { name: '保存配置', exact: true })).toBeDisabled()
  await shot('review-proposal-1440', config)
  await page.setViewportSize({ width: 390, height: 1050 }); await shot('review-proposal-390', config)
  await page.setViewportSize({ width: 1440, height: 1050 })
  await config.getByTestId('batch-config-proposal-ack').check()
  receipt.config = await uiWrite('PUT', configPath, '核对人员流程结果列后启用', () => config.getByRole('button', { name: '保存配置', exact: true }).click())
  for (const key of ['fields', 'workflow', 'handlerResults']) assert.deepEqual(receipt.config[key], expected[key])
  assert.equal((await get(configPath)).proposal, undefined)
  receipt.assertions.push('Explicit review is required; native save activates exactly the mapped settings and consumes the proposal')
  await page.goto(receipt.sheetUrl)
  await populateImportedTable({ page, expect, assert, receipt, spec, scenario, action, uiWrite, get, viewPath, shot })
  assert.deepEqual(receipt.pageErrors, []); assert.deepEqual(receipt.blockedExternal, [])
  receipt.status = 'passed'
} catch (error) {
  receipt.status = 'blocked'; receipt.failure = { message: error.message, stack: error.stack, url: page?.url() }
  if (page && !page.isClosed()) await shot('failure')
  process.exitCode = 1
} finally { persist(); await browser?.close(); console.log(JSON.stringify({ status: receipt.status, receipt: join(outputDir, 'receipt.json'), failure: receipt.failure?.message })) }

import { expect, test, type Page } from '@playwright/test'
import { defaultPlan } from '../src/services/integration/stockPreparation/materialDisposition'
import type { MaterialChangeRules } from '../src/services/integration/stockPreparation/materialChangeRules'
import {
  installStockPrepRoutes, openStockPrepNavigation, STOCK_PREP_HARNESS,
  SYN_PROJECT_A, SYN_PROJECT_B, SYN_REGISTERED_DISPATCH_TARGET, SYN_TENANT_ID,
  type StockPrepActor, type StockPrepRouteLog,
} from './stock-prep-fixtures'

function expectNoUnmockedRoutes(log: StockPrepRouteLog): void {
  expect(log.unmocked).toEqual([])
}

const registryPath = '/api/integration/stock-preparation/project-targets'
const targetPath = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A + '/target'
const rulesPath = targetPath + '/material-change-rules'
const usagePath = '/api/integration/stock-preparation/material-change-rules/usage'
const initial: MaterialChangeRules = { active: defaultPlan('std'), saved: [] }
const target = SYN_REGISTERED_DISPATCH_TARGET
const adjusted = { ...defaultPlan('std'), actions: { quantity_increase: 'choose' as const } }
const adjustedLabel = adjusted.name + '（已调整）'
const copied = { ...adjusted, name: '设备检修', manual: { purchase_reply: 'reconfirm' as const } }

async function openRulesWorld(page: Page, actor: StockPrepActor, tab: string, projectNo?: string) {
  const log = await installStockPrepRoutes(page, 'archivedReceipts')
  const changes: Array<{ method: string; path: string }> = []
  const reads: string[] = []
  const versions: number[] = []
  page.on('request', request => {
    if (!['GET', 'HEAD', 'OPTIONS'].includes(request.method())) {
      changes.push({ method: request.method(), path: new URL(request.url()).pathname })
    }
  })
  let rules = initial
  let version = 1
  const writes: MaterialChangeRules[] = []
  await page.route(url => url.pathname.startsWith('/api/integration/stock-preparation/'), async route => {
    const request = route.request()
    const url = new URL(request.url())
    const path = url.pathname
    if (![registryPath, targetPath, rulesPath, usagePath].includes(path)) return route.fallback()
    expect(url.searchParams.get('tenantId')).toBe(SYN_TENANT_ID)
    if (request.method() === 'GET') reads.push(path)
    if (path === registryPath && request.method() === 'GET') {
      return route.fulfill({ json: { ok: true, data: { count: 2, limit: 200, items: [
        { status: 'active', projectNo: SYN_PROJECT_B, sheetId: 'syn-sheet-b' },
        { status: 'active', projectNo: SYN_PROJECT_A, sheetId: target.sheetId },
      ] } } })
    }
    if (path === usagePath && request.method() === 'GET') {
      const row = { status: 'active', shared: false, readable: true, version: 0, plan: { name: '标准设备', preset: 'std', adjusted: false }, copies: [] }
      return route.fulfill({ json: { ok: true, data: { count: 2, items: [
        { ...row, projectNo: SYN_PROJECT_B, sheetId: 'syn-sheet-b', status: 'archived' },
        { ...row, projectNo: SYN_PROJECT_A, sheetId: target.sheetId, version },
      ] } } })
    }
    if (path !== rulesPath || url.searchParams.has('history')) return route.fallback()
    if (request.method() === 'POST') {
      expect(actor).toBe('stockadmin')
      const body = request.postDataJSON()
      expect(Object.keys(body).sort()).toEqual(['expectedTargetId', 'expectedVersion', 'rules'])
      expect(body.expectedTargetId).toBe(target.registrationId)
      expect(body.expectedVersion).toBe(version)
      rules = body.rules
      writes.push(rules)
      version++
    } else if (request.method() === 'GET') {
      versions.push(version)
    } else return route.fallback()
    return route.fulfill({ json: { ok: true, data: { projectNo: SYN_PROJECT_A, sheetId: target.sheetId,
      targetId: target.registrationId, status: 'active', version, rules, may: { set: actor === 'stockadmin' },
      ...(request.method() === 'POST' ? { written: true } : {}),
    } } })
  })
  const query = new URLSearchParams({ actor, scenario: 'archivedReceipts', tab, harnessBrowserHistory: 'true' })
  if (projectNo) query.set('projectNo', projectNo)
  await page.goto(STOCK_PREP_HARNESS + '?' + query)
  return { log, changes, reads, versions, writes }
}

test('从项目经清单进入规则，调整内置方案后另存为独立副本，刷新保留当前方案', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 1360, height: 950 })
  const { log, reads, changes, versions, writes } = await openRulesWorld(page, 'stockadmin', 'home')
  const card = page.getByTestId('stock-prep-operator-home-card').filter({ hasText: SYN_PROJECT_A })
  await card.getByTestId('stock-prep-operator-home-card-open').click()
  await expect(page.locator('#stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
  // 「表设置」 opens the page at the section it names.
  const settings = page.getByTestId('stock-prep-project-settings-title')
  await expect(settings).toBeFocused()
  await expect(settings).toBeInViewport()
  expect(reads).not.toContain(rulesPath)
  await openStockPrepNavigation(page)
  const tab = page.getByTestId('stock-prep-tab-material-rules')
  await expect(tab).toHaveAccessibleName(/部署与接入.*物料变更规则/)
  await tab.click()
  const view = page.getByTestId('stock-prep-material-rules-view')
  await expect(view).toBeVisible()
  await expect(page.locator('#stock-prep-panel')).toHaveAttribute('data-active', 'material-rules')
  const row = view.getByTestId('stock-prep-material-rules-row').filter({ hasText: SYN_PROJECT_A })
  await expect(row).toContainText('标准设备')
  await row.getByRole('button').click()
  const editor = view.getByTestId('material-rules-settings')
  const name = editor.getByTestId('stock-prep-rule-name')
  const quantity = editor.getByTestId('stock-prep-rule-quantity_increase')
  const purchase = editor.getByTestId('stock-prep-rule-purchase_reply')
  const pick = (label: string) => editor.getByRole('button', { name: label, exact: true })
  const save = editor.getByTestId('stock-prep-project-material-change-rules-set')
  const saveAs = editor.getByTestId('stock-prep-rule-save-as')
  const copyForm = editor.getByTestId('stock-prep-rule-copy-form')
  await expect(name).toHaveValue('标准设备')
  expect(reads).toContain(targetPath)
  for (const [label, value] of [['售后备件', 'independent'], ['非标设备', 'choose'], ['标准设备', 'supplement']]) {
    await pick(label).click()
    await expect(quantity).toHaveValue(value)
  }
  await expect(name).not.toBeEditable()
  await quantity.selectOption('choose')
  await expect(editor.getByTestId('stock-prep-rule-builtin')).toContainText('基于标准设备')
  expect(changes).toEqual([])
  await save.click()
  await expect(pick(adjustedLabel)).toHaveAttribute('aria-pressed', 'true')
  for (const label of ['非标设备', '售后备件']) await expect(pick(label)).toBeVisible()
  const adjustedRules = { active: adjusted, saved: [], builtinOverrides: { std: adjusted } }
  expect(writes).toEqual([adjustedRules])
  await pick('恢复默认').click()
  await expect(quantity).toHaveValue('supplement')
  await pick('取消').click()
  await expect(quantity).toHaveValue('choose')

  await saveAs.click()
  await copyForm.getByRole('textbox').fill('取消副本')
  await copyForm.getByRole('button', { name: '取消' }).click()
  await expect(pick('取消副本')).toHaveCount(0)
  expect(writes).toHaveLength(1)

  await purchase.selectOption('reconfirm')
  await saveAs.click()
  await copyForm.getByRole('textbox').fill(copied.name)
  await copyForm.getByRole('button', { name: '确认另存为' }).click()
  await expect(pick(copied.name)).toHaveAttribute('aria-pressed', 'true')
  expect(writes).toEqual([adjustedRules, { active: copied, saved: [copied], builtinOverrides: { std: adjusted } }])
  await name.fill('取消改名')
  await pick('取消').click()
  await expect(name).toHaveValue(copied.name)
  expect(writes).toHaveLength(2)
  // The harness seeds each fresh document from its outer query. Carry the application's generated
  // deep link into that entry point, then verify a real reload of the same project and plan.
  const generated = new URL(new URL(page.url()).hash.slice(1), page.url())
  expect(generated.pathname).toBe('/stock-prep')
  expect(generated.searchParams.get('tab')).toBe('material-rules')
  expect(generated.searchParams.get('projectNo')).toBe(SYN_PROJECT_A)
  await page.goto(STOCK_PREP_HARNESS + generated.search)
  await expect(pick(copied.name)).toHaveAttribute('aria-pressed', 'true')
  await page.reload()
  await expect(view).toBeVisible()
  await expect.poll(() => new URL(page.url()).searchParams.get('tab')).toBe('material-rules')
  expect(new URL(page.url()).searchParams.get('projectNo')).toBe(SYN_PROJECT_A)
  await expect(pick(copied.name)).toHaveAttribute('aria-pressed', 'true')
  await expect(purchase).toHaveValue('reconfirm')
  expect(versions.at(-1)).toBe(3)
  await pick(adjustedLabel).click()
  await expect(quantity).toHaveValue('choose')
  await expect(purchase).toHaveValue('keep')
  await pick(copied.name).click()
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  await page.screenshot({ path: testInfo.outputPath('material-rule-settings-desktop.png'), fullPage: true })
  await page.setViewportSize({ width: 390, height: 844 })
  await expect.poll(() => page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)).toBeLessThanOrEqual(1)
  await expect(name).toBeVisible()
  await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
  await page.screenshot({ path: testInfo.outputPath('material-rule-settings-mobile.png'), fullPage: true })
  expect(changes).toEqual(Array(2).fill({ method: 'POST', path: rulesPath }))
  expectNoUnmockedRoutes(log)
})

test('未选择项目时列出各表使用的方案，拉取人员按服务端权限只读', async ({ page }) => {
  const { log, reads, changes } = await openRulesWorld(page, 'puller', 'material-rules')
  const view = page.getByTestId('stock-prep-material-rules-view')
  const rows = view.getByTestId('stock-prep-material-rules-row')
  await expect(rows).toHaveCount(2)
  await expect(rows.filter({ hasText: SYN_PROJECT_B })).toContainText('已归档，只读')
  expect(reads).not.toContain(rulesPath)
  await rows.filter({ hasText: SYN_PROJECT_A }).getByRole('button').click()
  await expect(view.getByTestId('stock-prep-rule-name')).toBeDisabled()
  await expect(view.getByTestId('stock-prep-project-material-change-rules-set')).toHaveCount(0)
  await expect(view.getByTestId('stock-prep-rule-save-as')).toHaveCount(0)
  await expect(view).toContainText('只读')
  await view.getByTestId('stock-prep-material-rules-switch').click()
  await expect(rows).toHaveCount(2)
  const route = new URL(new URL(page.url()).hash.slice(1), page.url())
  expect(route.searchParams.get('projectNo')).toBeNull()
  expect(changes).toEqual([])
  expectNoUnmockedRoutes(log)
})

test('仅操作权限无法从规则深链读取订单配置', async ({ page }) => {
  const { log, reads, changes } = await openRulesWorld(page, 'operator', 'material-rules', SYN_PROJECT_A)
  await openStockPrepNavigation(page)
  await expect(page.getByTestId('stock-prep-tab-material-rules')).toHaveCount(0)
  await expect(page.getByTestId('stock-prep-material-rules-view')).toHaveCount(0)
  expect(reads).not.toContain(rulesPath)
  expect(changes).toEqual([])
  expectNoUnmockedRoutes(log)
})

test('从多维表「表设置」打开批次标识：模态、焦点归还，核对期间离开本表不提交', async ({ page }) => {
  const log = await installStockPrepRoutes(page, 'archivedReceipts')
  const settingsPath = '/api/integration/stock-preparation/pull-batch/settings'
  const posts: string[] = []
  page.on('request', request => { if (request.method() === 'POST') posts.push(new URL(request.url()).pathname) })
  const captured = { firstPullBatchRule: 'material', labelFormat: 'ordinal_date', landing: null, placement: 'left' }
  const builtIn = { ...captured, landing: 'promote_prep_fill' }
  const help = (value: string) => ({ 'zh-CN': `合成说明 ${value}`, en: `Synthetic help ${value}` })
  let reads = 0
  let holdRead = false
  let releaseRead = () => {}
  await page.route('**/api/integration/stock-preparation/pull-batch/settings*', async route => {
    reads += 1
    const held = holdRead
    holdRead = false
    if (held) await new Promise<void>(resolve => { releaseRead = resolve })
    await route.fulfill({ json: { ok: true, data: {
      vocabulary: {
        firstPullBatchRule: ['material', 'predecessor_suffix'], labelFormat: ['ordinal_date', 'ordinal'],
        landing: ['promote_prep_fill', 'keep_current'], placement: ['left', 'right'],
      },
      builtIn, tenant: { settings: builtIn, source: 'built_in', version: 0 },
      fixedFacts: { pullBatchMeaning: 'created', formalExport: 'excluded', trashedRowsAreEvidence: false, firstPullBatchColumn: 'shown' },
      locks: { firstPullBatchRule: 'hasStamped', labelFormat: 'hasStamped', landing: 'landingApplied', placement: 'placementApplied' },
      sheetKeys: ['firstPullBatchRule', 'labelFormat'],
      help: { firstPullBatchRule: { material: help('material'), predecessor_suffix: help('predecessor_suffix') } },
      sheets: [{
        projectNo: SYN_PROJECT_A, sheetId: target.sheetId, registryStatus: 'active', captured, labelLocale: 'zh-CN', historyStatus: 'born_empty',
        locks: { firstPullBatchRule: false, labelFormat: false, landing: false, placement: true }, lockedAt: null, version: 2, may: { set: true },
      }],
      unregisteredLedgerRowCount: 0,
    } } })
  })
  await page.goto(STOCK_PREP_HARNESS + '?' + new URLSearchParams({
    actor: 'stockadmin', scenario: 'archivedReceipts', harnessBrowserHistory: 'true', harnessSheetSettings: 'true',
  }))
  await expect(page.locator('#stock-prep-panel')).toBeVisible()
  reads = 0
  await page.evaluate(sheetId => { window.location.hash = `#/multitable/${sheetId}/syn-view-a` }, target.sheetId)
  const trigger = page.locator('summary', { hasText: '表设置' })
  const dialog = page.getByTestId('pull-batch-sheet-settings')
  const openSettings = async () => {
    await trigger.click()
    await page.getByTestId('pull-batch-sheet-open').click()
    await expect(dialog).toBeVisible()
  }
  await openSettings()
  expect(reads).toBe(1)
  await expect(dialog).toContainText('项目 ' + SYN_PROJECT_A)
  expect(await dialog.evaluate(element => element.matches(':modal'))).toBe(true)
  await page.getByTestId('pull-batch-sheet-close').click()
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()

  await openSettings()
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)
  await expect(trigger).toBeFocused()

  await openSettings()
  await dialog.getByTestId('stock-prep-project-pull-batch-settings-set').click()
  await dialog.locator('[data-testid="stock-prep-pull-batch-settings-sheet-option"][data-value="predecessor_suffix"] input').check()
  await dialog.getByTestId('stock-prep-pull-batch-settings-sheet-input').fill(SYN_PROJECT_A)
  holdRead = true
  const before = reads
  posts.length = 0
  await dialog.getByTestId('stock-prep-pull-batch-settings-sheet-save').click()
  await expect.poll(() => reads).toBe(before + 1)
  await page.goBack()
  await expect(page.locator('#stock-prep-panel')).toBeVisible()
  await expect(dialog).toHaveCount(0)
  const answered = page.waitForResponse(response => new URL(response.url()).pathname === settingsPath)
  releaseRead()
  await (await answered).finished()
  await page.evaluate(() => new Promise(resolve => setTimeout(resolve, 200)))
  expect(posts.filter(path => path.endsWith('/target/pull-batch/settings'))).toEqual([])
  expectNoUnmockedRoutes(log)
})

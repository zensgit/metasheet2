// Build first, then run: node apps/web/tests/fixtures/stockPrepWalkthrough/verify.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { captureOrder } from './capture.mjs'
import { captureSnapshots } from './snapshot-capture.mjs'
import { createSnapshotApi } from './snapshot-api.mjs'
import { createPlanReplay } from './replay.mjs'
import { exerciseDefer } from './verify-defer.mjs'
import { exerciseHandoff } from './verify-handoff.mjs'
import { exerciseLightFill } from './verify-light-fill.mjs'
import { exerciseSplit } from './verify-split.mjs'
import { exerciseMixedOrder } from './verify-followup.mjs'
import { exerciseFieldPriorities } from './verify-fields.mjs'

const { chromium, expect } = createRequire(import.meta.url)('@playwright/test')
const output = fileURLToPath(new URL('../../../../../artifacts/prep-disposition-18h/demo/', import.meta.url))
const artifact = name => resolve(output, name)
const file = '同单备料全流程.html'

async function checkRehearsal() {
  const order = await captureOrder()
  const before = JSON.stringify(order)
  const replay = createPlanReplay(order, { preset: 'std' }, value => value, (a, b) => JSON.stringify(a) === JSON.stringify(b))
  const project = order.binding.projectNo
  const saved = await replay.api.materialRules.save(order.binding, { active: { preset: 'spares' }, saved: [] })
  const reread = await replay.api.readChangePlan(project, { recordCursor: 0 })
  assert.equal(saved.version, order.binding.version + 1)
  assert.deepEqual(reread.materialRulesBinding, { ...order.binding, version: saved.version })
  assert.deepEqual(reread.proposal, order.beforePage.proposal)
  await assert.rejects(replay.api.materialRules.save(order.binding, saved.rules))
  const confirm = body => replay.api.confirmChangePlan(project, body)
  const ids = order.materials.map(item => item.id)
  const [shaft, slide] = ids.slice(-2)
  assert.equal(replay.options(shaft), null)
  assert.throws(() => replay.select([shaft], { [shaft]: 'supplement' }))
  assert.throws(() => replay.select([ids[2]]))
  for (const invalid of [
    { holdIds: order.confirmBody.holdIds.slice(1) }, { confirmProjectNo: 'other' },
    { trial: true }, { readReceipt: 'other' }, { planFingerprint: 'other' },
  ]) await assert.rejects(confirm({ ...order.confirmBody, ...invalid }))
  assert.equal(replay.confirmed(), false)
  await confirm(order.confirmBody)
  await assert.rejects(confirm(order.confirmBody))
  for (const invalid of [[], [ids[3]], [ids[1], ids[1]], [ids[0], 'other']]) assert.throws(() => replay.select(invalid))
  const chosen = replay.select([ids[2], ids[4]])
  assert.deepEqual(chosen.map(item => item.id), [ids[2], ids[4]])
  chosen[0].quantity = 100
  for (const choices of [{}, { [shaft]: 'whole' }, { [shaft]: 'increment' },
    { [shaft]: 'independent', [slide]: 'supplement' }, { [shaft]: 'supplement', quantity: 3 }]) {
    assert.throws(() => replay.select([shaft], choices))
  }
  const parts = replay.select([shaft, slide], { [shaft]: 'supplement', [slide]: 'independent' })
  assert.equal(new Set([...ids, ...parts.map(item => item.id)]).size, ids.length + 2)
  assert.deepEqual(parts.map(item => [item.sourceId, item.spec, item.quantity, item.total, item.completed]), [
    [shaft, 'Ø25', 3, 5, false], [slide, 'H25', 6, 10, false],
  ])
  for (const patch of [{ unit: null }, { priorUnit: '套' }, { completed: undefined }, { completed: false },
    { quantity: 1 }, { quantity: 5.5 }, { priorQuantity: 0 }, { spec: 'other' }]) {
    const copy = structuredClone(order)
    Object.assign(copy.materials.find(item => item.id === shaft), patch)
    const changed = createPlanReplay(copy, { preset: 'std' })
    await changed.api.confirmChangePlan(project, copy.confirmBody)
    assert.equal(changed.options(shaft), null)
    assert.throws(() => changed.select([shaft], { [shaft]: 'supplement' }))
    assert.throws(() => changed.select([shaft]))
  }
  assert.equal(JSON.stringify(order), before)
  const captured = await captureSnapshots(order)
  const snapshot = createSnapshotApi(captured)
  const base = '/api/integration/stock-preparation/snapshot-batches?tenantId=tenant-syn&projectId='
  const valid = base + 'prep-syn-26128'
  assert.equal((await snapshot(valid)).status, 200)
  for (const invalid of [base + project, valid + '&projectId=other', valid.replace('tenant-syn', 'another')]) {
    assert.equal((await snapshot(invalid)).status, 403)
  }
  assert.equal((await snapshot(valid, { method: 'POST' })).status, 403)
  const comparison = { cache: 'no-store', headers: { 'X-Stock-Prep-Snapshot-Spec': '1' } }
  for (const { summary } of captured.pairs) {
    const url = valid.replace('snapshot-batches?', 'snapshot-batches/' + encodeURIComponent(summary.snapshotBatchId) + '/diff?')
    assert.equal((await snapshot(url, comparison)).status, 200)
    assert.equal((await snapshot(url)).status, 403)
    assert.equal((await snapshot(url, { ...comparison, headers: {} })).status, 403)
    assert.equal((await snapshot(url, { headers: comparison.headers })).status, 403)
    for (const invalid of [url.replace('prep-syn-26128', project), url.split('&projectId=')[0], url + '&projectId=other']) {
      assert.equal((await snapshot(invalid, comparison)).status, 403)
    }
  }
  for (const received of captured.received) {
    const path = '/snapshot-batches/' + encodeURIComponent(received.snapshotBatchId) + '/received-lines'
    const url = valid.replace('/snapshot-batches?', path + '?') + '&page=0'
    const reply = await snapshot(url, comparison)
    assert.equal(reply.status, 200)
    assert.deepEqual((await reply.json()).data, received)
    for (const invalid of [url.replace('tenant-syn', 'another'), url.replace('prep-syn-26128', project),
      url.replace('page=0', 'page=1'), url.replace(received.snapshotBatchId, 'missing'), url + '&page=0']) {
      assert.equal((await snapshot(invalid, comparison)).status, 403)
    }
    for (const invalid of [{}, { headers: comparison.headers }, { cache: 'no-store' },
      { ...comparison, body: '{}' }, { ...comparison, method: 'POST' }]) {
      assert.equal((await snapshot(url, invalid)).status, 403)
    }
  }
}

async function exercise(browser, width) {
  const context = await browser.newContext({ offline: true, viewport: { width, height: 880 }, locale: 'zh-CN' })
  const page = await context.newPage()
  const screenshots = []
  const errors = []
  const requests = []
  page.on('request', request => { if (!request.url().startsWith('file:')) requests.push(request.resourceType()) })
  page.on('websocket', () => requests.push('websocket'))
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', event => { if (event.type() === 'error') errors.push(event.text()) })
  page.setDefaultTimeout(5000)
  const id = name => page.getByTestId(name)
  const button = name => page.getByRole('button', { name, exact: true })
  const nav = tab => id('walk-nav-' + tab).click()
  const plan = key => id('stock-prep-refresh-change-plan-' + key)
  const sheet = id('walk-sheet')
  const history = id('walk-history')
  const item = (table, code) => table.locator('tbody tr').filter({ hasText: code })
  async function snap(name) {
    await page.evaluate(() => document.fonts.ready)
    const layout = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - innerWidth,
      panels: [...document.querySelectorAll('main, .surface, .ledger, .walk-handoff, .handoffs, nav')]
        .filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1).map(el => el.className),
    }))
    const path = '同单-' + width + '-' + name + '.png'
    await page.screenshot({ path: artifact(path), fullPage: true, animations: 'disabled' })
    screenshots.push(path)
    expect(layout, name).toEqual({ overflow: 0, panels: [] })
  }
  try {
    await page.goto(pathToFileURL(artifact(file)).href)
    await expect(button('待确认')).toBeVisible()
    await snap('工作台')
    await button('待确认').click()
    await expect(id('walk-nav-table')).toBeDisabled()
    await expect(id('walk-nav-tasks')).toBeDisabled()
    await snap('分批接收')
    await id('walk-receive').click()
    await expect(plan('row')).toHaveCount(17)
    await expect(plan('records')).toContainText('总量差 +3')
    await expect(plan('records')).toContainText('总量差 -1')
    await expect(button('售后备件')).toHaveCount(0)
    const advice = id('stock-prep-material-suggestion')
    await expect(advice).toHaveCount(8)
    await expect(advice.first()).toContainText('提示变化')
    await expect(plan('scope')).toHaveCount(1)
    await expect(plan('scope')).toContainText('不代表采购或仓库已经处理')
    // At the top of the desktop page the reviewer should already see a complete
    // material row. On narrow screens the disposition control must be in reach.
    const firstControl = width === 1280 ? plan('row').first() : button('更多')
    expect(await firstControl.evaluate(node => node.getBoundingClientRect().bottom + window.scrollY)).toBeLessThanOrEqual(880)
    await snap('变更对照')
    await exerciseFieldPriorities(page, expect, snap)
    await button('更多').click()
    await button('售后备件').click()
    await expect(advice.first()).toContainText('必须确认')
    await button('应用到本项目预览').click()
    await expect(advice.first()).toContainText('仅记录')
    await id('stock-prep-project-material-change-rules-set').click()
    await expect(page.getByText('已保存到本订单', { exact: false })).toBeVisible()
    await button('重新读取变更计划').click()
    await expect(advice.first()).toContainText('仅记录')
    await id('stock-prep-material-filter-must').click()
    await expect(advice).toHaveCount(6)
    await expect(plan('confirm')).toBeDisabled()
    await expect(plan('ack').locator('input')).toBeDisabled()
    await id('stock-prep-material-filter-clear').click()
    await expect(id('stock-prep-fields-toggle')).toHaveAttribute('aria-expanded', 'true')
    await expect(plan('row')).toHaveCount(21)
    await expect(plan('records').locator('[data-testid="stock-prep-field-level"][data-level="log"]')).toHaveCount(4)
    await snap('售后备件-名称版本仅记录')
    const manual = id('stock-prep-quantity-trial-manual')
    await expect(manual).toHaveCount(2)
    for (const code of ['WL-03', 'WL-05']) {
      await expect(plan('row').filter({ hasText: code })).toContainText('请人工核对')
    }
    const trialButton = id('stock-prep-quantity-trial-toggle')
    await expect(trialButton).toHaveCount(1)
    await trialButton.click()
    await expect(id('stock-prep-quantity-trial')).toContainText('WL-06')
    await expect(id('stock-prep-quantity-trial')).toContainText('180×100 → 200×100')
    await page.getByLabel('本次为独立追加', { exact: true }).check()
    await page.getByLabel('已核实试算条件', { exact: true }).check()
    await expect(id('stock-prep-quantity-trial')).toContainText('全部记录试算合计 7')
    // Use a native number input. A partial sign can look empty to JS while
    // the browser still displays it, even on a row with no prior allocation.
    const trialControl = name => id('stock-prep-quantity-trial').getByLabel(name, { exact: true })
    const verified = trialControl('已核实试算条件')
    await trialControl('本次为独立追加').uncheck()
    await trialControl('本次数量').fill('6')
    await trialControl('记录 1 纳入对照').check()
    await trialControl('记录 1 状态').selectOption('open')
    await trialControl('记录 1 型号').fill('200×100')
    await button('补一条对照记录').click()
    await trialControl('记录 2 数量').fill('5')
    await trialControl('记录 2 型号').fill('200×100')
    await trialControl('记录 2 状态').selectOption('open')
    await trialControl('记录 2 纳入对照').check()
    await trialControl('记录 1 减量').fill('1')
    await verified.check()
    await expect(id('quantity-trial-result')).toContainText('全部记录试算合计 6')
    await trialControl('记录 2 减量').press('-')
    await expect(verified).not.toBeChecked()
    await verified.check()
    await expect(id('quantity-trial-result')).toHaveCount(0)
    await trialControl('记录 2 减量').press('Backspace')
    await expect(verified).not.toBeChecked()
    await verified.check()
    await expect(id('quantity-trial-result')).toContainText('全部记录试算合计 6')
    await button('关闭试算').click()
    await plan('ack').locator('input').check()
    await plan('typed-project-no').fill('XM-26129')
    await expect(plan('confirm')).toBeDisabled()
    await plan('typed-project-no').fill('XM-26128')
    await exerciseDefer(page, expect, snap)
    await plan('ack').locator('input').check()
    await plan('typed-project-no').fill('XM-26128')
    await plan('confirm').click()
    await expect(id('walk-dispatch')).toBeDisabled()
    await nav('history')
    const savedPlan = id('walk-history-saved-plan')
    const confirmation = id('walk-history-confirmation')
    const timeline = confirmation.getByTestId('stock-prep-plan-timeline')
    await expect(timeline.locator('time')).toHaveCount(1)
    await expect(timeline.locator('time')).toHaveAttribute('datetime', '2026-12-18T00:00:00.000Z')
    await expect(timeline).toContainText('原计划确认')
    await expect(timeline).not.toContainText('进入待复核')
    await expect(confirmation).toContainText('没有实际写入时间')
    const rules = id('walk-history-rule-details')
    await expect(savedPlan).toHaveText('售后备件 · v4')
    await expect(id('walk-history-preview-note')).toContainText('不会随确认保存')
    await expect(id('walk-history-progress')).toContainText('待模拟下发')
    await rules.locator('summary').click()
    await expect(rules.locator('dt')).toHaveCount(18)
    await expect(rules.locator('dl > div').filter({ hasText: '版本变更' })).toContainText('仅记录')
    await snap('确认时已保存的方案')
    await rules.locator('summary').click()
    await nav('select')
    await expect(page.getByLabel('交接限位销')).toBeDisabled()
    await page.getByLabel('交接导向滑块').check()
    await id('walk-fill-mode').selectOption({ label: '顺序交接' })
    await snap('选行交接')
    await id('walk-dispatch').click()
    await expect(sheet.locator('tbody tr')).toHaveCount(8)
    await expect(item(sheet, 'WL-04')).toContainText('原行已完成')
    await expect(item(sheet, 'WL-03')).toContainText('5 件')
    await expect(item(sheet, 'WL-03')).toContainText('待填写')
    await expect(item(sheet, 'WL-05')).toContainText('本批未选')
    await id('walk-pending').click()
    await expect(sheet.locator('tbody tr')).toHaveCount(1)
    await expect(item(sheet, 'WL-03')).toHaveCount(1)
    await snap('待填写')
    await id('walk-tasks').click()
    await exerciseHandoff(page, expect, snap)
    await button('查看多维表回填').click()
    const row = item(sheet, 'WL-03')
    for (const value of ['5 件', '岗位已办', '去毛刺', '2026-12-28', '0 天']) await expect(row).toContainText(value)
    await expect(item(sheet, 'WL-04')).toContainText('原行已完成')
    await expect(id('walk-pending')).toHaveText('待填写 0')
    await snap('全部记录')
    await nav('history')
    await expect(savedPlan).toHaveText('售后备件 · v4')
    await expect(id('walk-history-progress')).toContainText('交接结束')
    await expect(id('walk-history-progress')).not.toContainText('工艺已填')
    await expect(item(history, 'WL-03').getByTestId('walk-history-row-progress')).toHaveText('岗位已办')
    await expect(history.getByTestId('walk-history-row-progress')).toHaveCount(1)
    await expect(item(history, 'WL-03')).toContainText('暂缓后已确认')
    await expect(history.locator('tbody tr').filter({ hasText: '暂缓后已确认' })).toHaveCount(1)
    await expect(item(history, 'WL-03')).toContainText('5 件 · 整行交接')
    await expect(item(history, 'WL-03')).toContainText('M6 → M8')
    await expect(item(history, 'WL-03')).toContainText('材料 45钢 → 40Cr')
    await expect(item(history, 'WL-03')).toContainText('名称 导向块 → 导向滑块')
    await expect(item(history, 'WL-03')).toContainText('版本 A → B')
    await expect(item(history, 'WL-03')).toContainText('2 → 5（+3）')
    await expect(item(history, 'WL-05')).toContainText('本批未选')
    await snap('批次回看')
    await button('第 1 批').click()
    await expect(savedPlan).toHaveCount(0)
    await expect(timeline).toHaveCount(0)
    await expect(id('walk-history-no-version')).toContainText('版本未知')
    await expect(id('walk-history-progress')).toHaveCount(0)
    await expect(item(history, 'WL-03')).toContainText('2 件')
    await expect(item(history, 'WL-03')).toContainText('M6')
    await expect(history).not.toContainText('去毛刺')
    await expect(history).not.toContainText('整行交接')
    await button('第 2 批').click()
    await expect(id('stock-prep-snapshot-batch-row')).toHaveCount(0)
    await id('walk-snapshots').click()
    await expect(id('stock-prep-snapshot-batch-row')).toHaveCount(2)
    const diff = key => id('stock-prep-snapshot-diff-' + key)
    const snapshot = id('stock-prep-snapshot-diff-view')
    await id('stock-prep-snapshot-batch-select').first().click()
    await expect(snapshot).toContainText('快照版本和拉取批号分别编号')
    await expect(diff('base')).toHaveText(/快照第 2 版\s*对照\s*快照第 1 版/)
    await diff('rows-toggle').click()
    await expect(diff('row')).toHaveCount(8)
    await diff('held-only').check()
    await expect(diff('row')).toHaveCount(7)
    await expect(snapshot.locator('[data-kind="specChanged"] dd')).toHaveText('4')
    await diff('group').selectOption('spec')
    await expect(diff('row')).toHaveCount(4)
    for (const line of await diff('row').all()) {
      await expect(line).toHaveAttribute('data-review-status', 'held')
      await expect(line).toContainText('数量变更')
      await expect(line).toContainText('规格变更')
    }
    await expect(snapshot).not.toContainText('H25')
    await snap('快照规格变化')
    await diff('group').selectOption('quantity')
    await expect(diff('row')).toHaveCount(5)
    await snapshot.getByRole('button', { name: '更多', exact: true }).click()
    await snapshot.getByRole('button', { name: '售后备件', exact: true }).click()
    await snapshot.getByRole('button', { name: /应用到.+预览/ }).click()
    await expect(diff('row')).toHaveCount(5)
    for (const line of await diff('row').all()) await expect(line).toHaveAttribute('data-review-status', 'held')
    await expect(snapshot).not.toContainText('导向滑块')
    await expect(snapshot).not.toContainText('40Cr')
    await expect(savedPlan).toHaveText('售后备件 · v4')
    await expect(snapshot).not.toContainText('v4')
    await expect(item(history, 'WL-03')).toContainText('5 件 · 整行交接')
    await snap('快照差异')
    await id('stock-prep-snapshot-batch-select').last().click()
    await expect(diff('base')).toContainText('空清单')
    await expect(snapshot.locator('[data-kind="specChanged"] dd')).toHaveText('0')
    await diff('rows-toggle').click()
    await expect(diff('row')).toHaveCount(8)
    await expect(id('stock-prep-snapshot-preview-note')).toContainText('当前待办')
    await expect(snapshot).not.toContainText('40Cr')
    await expect(savedPlan).toHaveText('售后备件 · v4')
    await snap('首份归档与空清单对照')

    const raw = id('stock-prep-received-lines')
    const sourceVersion = id('stock-prep-received-source-version-toggle')
    const archivedSlide = item(raw, 'WL-03')
    await id('stock-prep-snapshot-batch-select').first().click()
    await expect(raw).toHaveCount(0)
    await id('stock-prep-received-lines-load').click()
    await expect(raw.getByRole('columnheader')).toHaveCount(5)
    await expect(sourceVersion).toHaveAttribute('aria-expanded', 'false')
    await expect(archivedSlide.getByRole('cell')).toHaveText(['WL-03', '导向滑块', 'M8', '5', '件'])
    await sourceVersion.click()
    await expect(raw.getByRole('columnheader', { name: 'PLM 源版本' })).toBeVisible()
    await expect(archivedSlide.getByTestId('stock-prep-received-source-version')).toHaveText('B')
    await snap('第二版归档源版本')

    await id('stock-prep-snapshot-batch-select').last().click()
    await expect(raw).toHaveCount(0)
    await id('stock-prep-received-lines-load').click()
    await expect(raw.getByRole('columnheader')).toHaveCount(5)
    await expect(sourceVersion).toHaveAttribute('aria-expanded', 'false')
    await sourceVersion.click()
    await expect(archivedSlide.getByRole('cell')).toHaveText(['WL-03', '导向块', 'M6', '2', '件', 'A'])
    await id('stock-prep-received-lines-close').click()
    await expect(raw).toHaveCount(0)
    await nav('select')
    await expect(id('walk-dispatch')).toHaveCount(0)
    await nav('table')
    await expect(row).toContainText('去毛刺')
    await page.reload()
    await expect(button('待确认')).toBeVisible()
    await expect(sheet).toHaveCount(0)
    await exerciseSplit(page, expect, snap, 'supplement')
    await page.reload()
    await expect(button('待确认')).toBeVisible()
    await expect(sheet).toHaveCount(0)
    await exerciseSplit(page, expect, snap, 'independent')
    await page.reload()
    await exerciseMixedOrder(page, expect, snap)
    await page.reload()
    await exerciseLightFill(page, expect, snap)
    expect(requests).toEqual([])
    expect(errors).toEqual([])
    return { width, screenshots, externalRequests: requests.length, errors: errors.length }
  } catch (error) {
    await page.screenshot({ path: artifact('同单-排查-' + width + '.png'), fullPage: true })
    if (errors.length) console.error(errors)
    throw error
  } finally {
    await context.close()
  }
}

await checkRehearsal()
const html = await readFile(artifact(file), 'utf8')
assert.match(html, /connect-src 'none'/)
assert.doesNotMatch(html, /SYN-PRIVATE-STATUS|<script\b[^>]+src=|<link\b/i)
const executablePath = process.env.DEMO_BROWSER_PATH || 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const browser = await chromium.launch({
  ...(existsSync(executablePath) ? { executablePath } : {}), headless: true,
  args: ['--disable-background-networking', '--disable-sync', '--no-first-run'],
})
try {
  const runs = []
  for (const width of [1280, 390, 320]) {
    runs.push(await exercise(browser, width))
    console.log('Offline order walkthrough passed at ' + width + 'px')
  }
  await writeFile(artifact('同单演练-验证结果.json'), JSON.stringify({
    file, sha256: createHash('sha256').update(html).digest('hex'), browser: browser.version(),
    scope: '本地合成计划回放。正式对照与岗位组件，内存交接与回填，第三、四批为跟随第二批选择的假设试算，无生产写入。', runs,
  }, null, 2) + '\n')
} finally {
  await browser.close()
}

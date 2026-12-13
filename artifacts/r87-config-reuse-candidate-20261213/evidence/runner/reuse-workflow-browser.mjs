import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url))
const { chromium, expect } = createRequire(process.env.R87_PACKAGE_ROOT ? join(process.env.R87_PACKAGE_ROOT, 'package.json') : '/tmp/metasheet-r87-generic-delivery-tgz-extract/metasheet-generic-candidate-v2.5.0-20261213-242b5223f-wc2/package.json')('@playwright/test')
const input = JSON.parse(readFileSync(process.env.R87_TABLE_RECEIPT, 'utf8'))
assert.equal(input.status, 'passed')
const mode = process.env.R87_SCENARIO ?? 'purchase'
assert.ok(['purchase','workorder','inspection'].includes(mode))
const source = process.env.R87_FLOW_RESUME ? JSON.parse(readFileSync(process.env.R87_FLOW_RESUME,'utf8')) : null
const resumedTemplateId = source?.templateId === 'quick-start' ? source.uiWrites.findLast(entry => /\/approval-templates\/[^/]+\/publish$/.test(entry.path))?.path.split('/')[3] : source?.templateId
const origin = process.env.R87_APP_ORIGIN ?? 'http://127.0.0.1:5198'
assert.ok(['127.0.0.1','localhost','[::1]'].includes(new URL(origin).hostname))
const outputDir = join(here, 'workflow-' + mode + '-' + new Date().toISOString().replaceAll(/[:.]/g, '-'))
mkdirSync(outputDir, { recursive: true })
const receipt = { mode, input: process.env.R87_TABLE_RECEIPT, resumedFrom: process.env.R87_FLOW_RESUME, status: 'running', sheetId: input.context.sheetId, viewId: input.context.viewId, templateId: resumedTemplateId ?? input.config?.workflow?.templateId, planId: source?.planId, completed: source?.completed ?? [], assertions: [], actions: [], screenshots: [], pageErrors: [], external: [], uiWrites: [] }
const id = receipt.sheetId
const tableUrl = `${origin}/multitable/${id}/${receipt.viewId}`
const configPath = `/api/multitable/sheets/${id}/batch-result-config`
const batchesPath = `/api/multitable/sheets/${id}/batch-pushes`
const title = { purchase: '采购申请', workorder: '工单派发', inspection: '巡检整改' }[mode]
const resultNames = { purchase: ['采购结果'], workorder: ['办理结果'], inspection: ['整改结果','核验结果'] }[mode]
let browser, activePage, requester, reviewer, handler
function persist() { writeFileSync(join(outputDir,'receipt.json'), JSON.stringify(receipt,null,2)+'\n') }
function progress(name, page = requester) { activePage = page; receipt.actions.push(name); persist(); console.log(name) }
function data(body) { assert.notEqual(body.ok, false, JSON.stringify(body)); return body.ok === true ? body.data : body }
async function get(page,path) {
  const response = await page.evaluate(async path => {
    const response = await fetch(path, { method:'GET', redirect:'error', headers: { Authorization: 'Bearer '+localStorage.getItem('auth_token') } })
    return { status:response.status, body:await response.json() }
  },path)
  assert.equal(response.status,200,JSON.stringify(response.body)); return data(response.body)
}
async function ui(page,method,path,operation) {
  const [response] = await Promise.all([page.waitForResponse(r => r.request().method() === method && (typeof path === 'string' ? new URL(r.url()).pathname === path : path.test(new URL(r.url()).pathname))), operation()])
  const body = await response.json(); assert.ok(response.ok(),`${response.status()} ${JSON.stringify(body)}`); return data(body)
}
async function shot(page,name,locator=page.locator('body')) {
  await locator.screenshot({path:join(outputDir,name+'.png'), animations:'disabled'})
  receipt.screenshots.push(name+'.png'); persist()
}
async function login(role) {
  const context = await browser.newContext({viewport:{width:1440,height:1050},locale:'zh-CN',serviceWorkers:'block'})
  await context.addInitScript(() => { globalThis.__APPROVAL_MOCK__ = false })
  await context.route('**/*', route => {
    const url = new URL(route.request().url())
    if (['127.0.0.1','localhost','[::1]'].includes(url.hostname) || ['data:','blob:'].includes(url.protocol)) return route.continue()
    receipt.external.push(url.origin); return route.abort()
  })
  await context.routeWebSocket('**/*', socket => {
    if (['127.0.0.1','localhost','[::1]'].includes(new URL(socket.url()).hostname)) socket.connectToServer()
    else { receipt.external.push(new URL(socket.url()).origin); socket.close() }
  })
  context.on('page', page => {
    page.setDefaultTimeout(20000)
    page.on('pageerror', error => receipt.pageErrors.push(error.message))
    page.on('response', response => {
      const method = response.request().method(), path = new URL(response.url()).pathname
      if (!['GET','HEAD','OPTIONS'].includes(method) && path.startsWith('/api/')) receipt.uiWrites.push({method,path,status:response.status()})
    })
  })
  const page = await context.newPage(); progress('登录 '+role,page)
  await page.goto(origin+'/login')
  await page.locator('input[autocomplete=username]').fill(`r87-package-${role}@example.invalid`)
  await page.locator('input[autocomplete=current-password]').fill('Synthetic-R87-Local-Only!')
  await page.locator('button[type=submit]').click(); await expect(page).not.toHaveURL(/\/login/)
  return page
}
async function openConfig() {
  await requester.goto(tableUrl)
  await expect(requester.locator('tr.meta-grid__row')).toHaveCount(receipt.recordIds.length)
  await requester.locator('.meta-grid thead input[type=checkbox]').check()
  await requester.getByRole('button',{name:'自动化',exact:true}).click()
  const config = requester.locator('.batch-result-config'); await config.locator(':scope > summary').click()
  await expect(config.getByTestId('batch-config-template')).toBeEnabled(); return config
}
async function dryRun(config) {
  progress('试跑并确认没有批次或来源数据写入')
  const before=await get(requester,batchesPath+'?limit=50'), rows=await get(requester,`/api/multitable/view?sheetId=${id}&viewId=${receipt.viewId}`)
  await config.getByTestId('batch-config-dry-run').click()
  const dialog=requester.getByTestId('record-approval-dialog')
  await dialog.getByTestId('record-approval-field-request_details').fill(title+'试跑')
  receipt.dryRun=await ui(requester,'POST',`/api/multitable/sheets/${id}/batch-workflow-dry-run`,()=>dialog.getByRole('button',{name:'开始试跑',exact:true}).click())
  assert.equal(receipt.dryRun.recordCount,receipt.recordIds.length)
  assert.equal(receipt.dryRun.groups.length, mode==='workorder'?2:1)
  assert.ok(receipt.dryRun.groups.every(group=>group.error===null))
  assert.deepEqual(await get(requester,batchesPath+'?limit=50'),before)
  assert.deepEqual((await get(requester,`/api/multitable/view?sheetId=${id}&viewId=${receipt.viewId}`)).rows,rows.rows)
  receipt.assertions.push('Rehearsal returns expected grouping with no history or row changes'); persist()
  await shot(requester,'dry-run-1440',dialog)
}
async function formal() {
  progress('正式预览并下推')
  await requester.goto(tableUrl); await requester.locator('.meta-grid thead input[type=checkbox]').check()
  await requester.getByTestId('batch-push-open').click()
  const plan=await ui(requester,'POST',batchesPath+'/preview',()=>requester.getByTestId('batch-push-preview').click())
  receipt.planId=plan.id; persist()
  assert.equal(plan.groups.length,mode==='workorder'?2:1)
  await requester.getByTestId('batch-push-choose-flow').click()
  const dialog=requester.getByTestId('record-approval-dialog')
  await expect(dialog.getByTestId('record-approval-template-select')).toHaveValue(receipt.templateId)
  await dialog.getByTestId('record-approval-field-request_details').fill(title+'正式验收')
  await ui(requester,'POST',`/api/multitable/batch-pushes/${plan.id}/route-preview`,()=>dialog.getByTestId('record-approval-submit').click())
  await shot(requester,'formal-preview-1440',dialog)
  await dialog.getByRole('button',{name:'确认下推',exact:true}).click()
  await expect(requester.getByTestId('batch-push-summary')).toContainText(`已下推 ${plan.groups.length} 组`)
  receipt.plan=await get(requester,`/api/multitable/batch-pushes/${plan.id}`); persist()
}
async function approve(instanceId) {
  progress('审核人同意采购申请',reviewer)
  await reviewer.goto(origin+'/approvals/'+instanceId)
  await reviewer.getByTestId('approval-approve-button').click()
  await ui(reviewer,'POST',`/api/approvals/${instanceId}/actions`,()=>reviewer.getByTestId('approval-action-dialog-confirm').click())
}
async function handle(page,instanceId,resultName) {
  progress('办理回填 '+resultName,page)
  await page.goto(origin+'/approvals/'+instanceId)
  const path=`/api/multitable/batch-push-context/${instanceId}`, context=await get(page,path)
  const field=receipt.fields.find(f=>f.name===resultName)
  assert.deepEqual(context.handling.fields.map(f=>f.id),[field.id])
  const editor=page.getByTestId('batch-result-editor')
  await expect(editor).toBeVisible()
  for(const row of context.rows) await editor.locator(`[data-result-row="${row.id}"] fieldset input[type=text]`).fill(resultName+'：验收通过')
  const saved=await ui(page,'POST',path+'/results',()=>editor.getByRole('button',{name:'保存结果并回表',exact:true}).click())
  assert.deepEqual(saved.failed,[]); assert.equal(saved.updated.length,context.rows.length)
  await expect(editor).toContainText(`本环节已保存 ${context.rows.length} / ${context.rows.length} 条`)
  await shot(page,'results-'+resultName+'-'+instanceId,editor)
  await page.getByTestId('approval-handle-button').click()
  return ui(page,'POST',`/api/approvals/${instanceId}/actions`,()=>page.getByTestId('approval-action-dialog-confirm').click())
}
try {
  browser=await chromium.launch({headless:true})
  requester=await login('requester'); handler=await login('handler'); reviewer=await login('reviewer')
  const view=await get(requester,`/api/multitable/view?sheetId=${id}&viewId=${receipt.viewId}`)
  receipt.fields=view.fields; receipt.recordIds=view.rows.map(row=>row.id); assert.ok(receipt.recordIds.length>=2)
  assert.ok(resultNames.every(name=>receipt.fields.some(f=>f.name===name)))
  if(!receipt.planId) {
    const config=await openConfig()
    assert.ok(receipt.templateId, 'The imported configuration must already be reviewed and applied')
    receipt.config = await get(requester, configPath)
    assert.equal(receipt.config.proposal, undefined, 'Pending proposal must have been consumed')
    assert.deepEqual(receipt.config.workflow, input.config.workflow)
    assert.deepEqual(receipt.config.fields, input.config.fields)
    assert.deepEqual(receipt.config.handlerResults, input.config.handlerResults)
    await expect(config.getByTestId('batch-config-template')).toHaveValue(receipt.templateId)
    receipt.assertions.push('Imported configuration persisted without recreating flows or reselecting bindings')
    await dryRun(config); await formal()
  } else receipt.plan=await get(requester,`/api/multitable/batch-pushes/${receipt.planId}`)
  for(const group of receipt.plan.groups) {
    assert.ok(group.instanceId)
    if(receipt.completed.includes(group.instanceId)) continue
    if(mode==='purchase') await approve(group.instanceId)
    const role=mode==='workorder' && group.ownerIds?.includes('r87-package-reviewer') ? reviewer : handler
    const first=await handle(role,group.instanceId,resultNames[0])
    if(mode==='inspection') { assert.equal(first.status,'pending'); const done=await handle(reviewer,group.instanceId,resultNames[1]); assert.equal(done.status,'approved') }
    else assert.equal(first.status,'approved')
    receipt.completed.push(group.instanceId); persist()
  }
  receipt.finalPlan=await get(requester,`/api/multitable/batch-pushes/${receipt.planId}`)
  assert.ok(receipt.finalPlan.groups.every(group=>group.status==='approved'))
  const final=await get(requester,`/api/multitable/view?sheetId=${id}&viewId=${receipt.viewId}`)
  for(const row of final.rows) for(const name of resultNames) assert.equal(row.data[receipt.fields.find(f=>f.name===name).id],name+'：验收通过')
  receipt.assertions.push('All groups complete; all configured source result columns match UI saves')
  assert.deepEqual(receipt.pageErrors,[]); assert.deepEqual(receipt.external,[])
  receipt.status='passed'
} catch(error) {
  receipt.status='blocked'; receipt.failure={message:error.message,stack:error.stack,url:activePage?.url()}
  if(activePage && !activePage.isClosed()) await shot(activePage,'failure')
  process.exitCode=1
} finally { persist(); await browser?.close(); console.log(JSON.stringify({status:receipt.status,receipt:join(outputDir,'receipt.json'),failure:receipt.failure?.message})) }

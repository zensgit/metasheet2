import { readFileSync } from 'node:fs'
import { expect, test } from '@playwright/test'
import type { Locator, Page, Request } from '@playwright/test'
import type BusinessFixture from '../../../scripts/ops/fixtures/qian-nlu-business.json'
import type { MetaViewData } from '../src/multitable/types'
import type { AssistantPurchaseQuery } from '../src/multitable/api/client'
import {
  completedHandoff,
  completedMissingJob,
  qianBoard,
  qianProjects,
  qianPullAction,
  qianTarget,
  warehouseView,
} from './stock-prep-qian-fixtures'

const business: typeof BusinessFixture = JSON.parse(readFileSync(
  new URL('../../../scripts/ops/fixtures/qian-nlu-business.json', import.meta.url), 'utf8',
))
const harness = '/verification/stock-prep-qian-harness.html'
const stockPrep = '/api/integration/stock-preparation'
const board = (projectNo: string) => `${stockPrep}/projects/${projectNo}/board`
const handoff = `${stockPrep}/handoff`
const policy = `/api/multitable/sheets/${qianTarget.sheetId}/business-assistant`
const interpret = `${policy}/stock-preparation-interpret`
const view = '/api/multitable/view'
const purchaseQuery = '/api/multitable/business-assistant/purchase-query'
const completedJob = `/api/integration/table-actions/${qianPullAction}/dry-run-jobs`

function requestKey(request: Request): string {
  return `${request.method()} ${new URL(request.url()).pathname}`
}

function purchaseView(limit: number): MetaViewData {
  const fields: MetaViewData['fields'] = [
    { id: 'project', name: 'Project', type: 'string' },
    { id: 'active', name: 'Active', type: 'boolean' },
    { id: 'choice', name: 'Make or buy', type: 'select', options: [{ value: business.purchaseOption }, { value: '自制' }] },
    { id: 'done', name: 'Purchase complete', type: 'boolean' },
    { id: 'reply', name: 'Purchase reply', type: 'string' },
    { id: 'date', name: 'Reply date', type: 'date' },
    { id: 'name', name: 'Part', type: 'string' },
  ]
  return {
    id: qianTarget.sheetId,
    view: { id: qianTarget.viewId, sheetId: qianTarget.sheetId, name: 'Synthetic purchases', type: 'grid' },
    fields,
    // Include inactive, self-made and other-project rows to exercise the panel's own scope checks.
    rows: business.purchases.slice(0, limit).map(({ id, project, ...data }) => ({
      id, version: 1,
      data: { ...data, project: project === business.project ? qianProjects.first : qianProjects.second, name: 'Part ' + id },
    })),
    meta: {
      stockPreparationProcurementFields: {
        projectNo: 'project', active: 'active', makeOrBuy: 'choice', procurementReply: 'reply',
        procurementDone: 'done', procurementReplyDate: 'date', componentName: 'name',
      },
      permissions: {
        viewPermissions: { [qianTarget.viewId]: { canAccess: true, canConfigure: false, canDelete: false } },
        fieldPermissions: Object.fromEntries(fields.map(({ id }) => [id, { visible: true, readOnly: true }])),
      },
    },
  }
}

async function openHarness(
  page: Page, loadView = warehouseView,
  aggregate?: (input: AssistantPurchaseQuery) => { data: unknown } | { status: number; code: string },
) {
  const calls: Request[] = []
  const unmocked: string[] = []
  const errors: string[] = []
  const state = { authorized: true, revokeAfterJob: false, jobAvailable: true, modelAvailable: true, suggestedIntent: 'warehouse_status' }
  page.on('pageerror', error => errors.push(error.message))

  // Limit interception to the API root. Vite also serves modules such as /src/multitable/api/client.ts.
  await page.route(url => url.pathname.startsWith('/api/'), async route => {
    const request = route.request()
    const key = requestKey(request)
    calls.push(request)
    const reply = (data: unknown, headers?: Record<string, string>) =>
      route.fulfill({ json: { ok: true, data }, headers })

    switch (key) {
      case `GET ${board(qianProjects.first)}`:
        return reply(qianBoard(qianProjects.first), { 'X-Stock-Prep-Board-Assistant': '1' })
      case `GET ${board(qianProjects.second)}`:
        return reply(qianBoard(qianProjects.second), { 'X-Stock-Prep-Board-Assistant': '1' })
      case `POST ${interpret}`:
        return reply(state.modelAvailable
          ? { available: true, intent: state.suggestedIntent }
          : { available: false, intent: 'clarify' })
      case `GET ${policy}`:
        return reply({ enabled: state.authorized, mode: state.authorized ? 'inherit' : 'disabled', canManage: false,
          purchaseQuery: state.authorized && !!aggregate })
      case `POST ${purchaseQuery}`: {
        if (!aggregate || !state.authorized) {
          unmocked.push(key)
          return route.abort()
        }
        const result = aggregate(request.postDataJSON())
        if ('code' in result) return route.fulfill({ status: result.status, json: { ok: false, error: { code: result.code } } })
        return reply(result.data)
      }
      case `GET ${view}`:
        return reply(loadView(Number(new URL(request.url()).searchParams.get('limit'))))
      case `GET ${handoff}`:
        return reply(completedHandoff)
      case `GET ${completedJob}`:
        if (state.revokeAfterJob) state.authorized = false
        if (!state.jobAvailable) return route.fulfill({ status: 404 })
        return reply(completedMissingJob)
      default:
        unmocked.push(key)
        return route.abort()
    }
  })
  await page.goto(harness)
  return { calls, unmocked, errors, state }
}

function expectNoUnmockedRoutes(log: Awaited<ReturnType<typeof openHarness>>): void {
  expect(log.unmocked, 'all requests stay inside the read and interpretation allowlist').toEqual([])
  expect(log.errors, 'the production component renders without browser errors').toEqual([])
}

async function ask(input: Locator, question: string): Promise<void> {
  await input.fill(question)
  await input.press('Enter')
}

function queryOf(request: Request): URLSearchParams {
  return new URL(request.url()).searchParams
}

const languageCases = [
  {
    locale: 'zh-CN',
    viewport: { width: 1440, height: 1000 },
    launcher: '问小千',
    heading: '小千',
    inputLabel: '当前项目的问题',
    followUp: '把这些做成今天的跟进表。',
    missingContext: '请先查询当前项目的未回复或未完成采购项。',
    modelUnavailable: '暂时无法解析输入的问题。你仍可选择下方的常用问题查询。',
    fixedQuestion: '当前项目轮到哪个部门？',
    warehouseQuestion: '现在仓库还有多少工作没处理呀',
    confirm: '按这个问题查询',
    warehouseAnswer: /仓库完成 1 行、未完成 1 行、状态未知 1 行/,
    unverifiedActive: /另有 1 行的有效状态无法核实/,
    readWindow: /首个读取窗口，最多 200 行/,
    handoffQuestion: '轮到谁',
    handoffAnswer: '项目已完成最后一步交接。',
    missingQuestion: '缺哪些件',
    missingSummary: '该次试算发现 1 种缺失零件。',
    missingItem: /^SYN-ROOT-MISSING · 出现 1 次/,
    missingSource: /来源 · 最近一次已完成的 BOM 试算/,
    missingUnavailable: /没有可核对的完整缺件清单。.*该流程可能写入备料表/,
  },
  {
    locale: 'en-US',
    viewport: { width: 390, height: 844 },
    launcher: 'Ask Qian',
    heading: 'Qian',
    inputLabel: 'Question about this project',
    followUp: 'Create a follow-up table from these matches',
    missingContext: 'First, ask which purchases in this project are awaiting a reply or are unfinished.',
    modelUnavailable: 'Free-text questions are temporarily unavailable. Choose a question below to continue.',
    fixedQuestion: 'Which department has the current project handoff?',
    warehouseQuestion: 'What remains for the warehouse on my project?',
    confirm: 'Run this question',
    warehouseAnswer: /1 row is marked complete by the warehouse, 1 incomplete, and 1 unknown/,
    unverifiedActive: /We excluded 1 row because we could not verify the active status/,
    readWindow: /first read window in your current view, up to 200 rows/,
    handoffQuestion: 'Whose turn is it?',
    handoffAnswer: 'The project has completed the final handoff step.',
    missingQuestion: 'Which BOM parts are missing?',
    missingSummary: 'That preview found 1 distinct missing component.',
    missingItem: /^SYN-ROOT-MISSING · 1 occurrence ·/,
    missingSource: /Source · Latest completed BOM preview/,
    missingUnavailable: /No complete missing-component list can currently be verified\..*that workflow may write to the stock table/,
  },
]

for (const labels of languageCases) {
  test.describe(`Qian ${labels.locale} at ${labels.viewport.width}px`, () => {
    test.use({ locale: labels.locale, viewport: labels.viewport })

    test('answers spoken purchase counts and lists locally without mixing their filters', async ({ page }, testInfo) => {
      const api = await openHarness(page, purchaseView)
      api.state.modelAvailable = false
      const zh = labels.locale === 'zh-CN'
      await page.getByRole('button', { name: labels.launcher, exact: true }).click()
      const panel = page.getByRole('dialog', { name: labels.heading, exact: true })
      const input = panel.getByRole('textbox')
      const status = panel.getByRole('status')
      const count = status.getByTestId('purchase-count')
      const rows = status.locator('li button')
      await ask(input, zh ? '帮我看看采购回复那一栏还没写东西的有几行？'
        : 'Could you tally up the parts with no response from purchasing?')
      await status.getByRole('button', { name: business.purchaseOption, exact: true }).click()
      await expect(count.locator('strong')).toHaveText('2')
      await expect(rows).toHaveText(['Part A', 'Part C'])
      await expect(count).toBeInViewport()
      await page.screenshot({ path: testInfo.outputPath(`${labels.locale}-spoken-count.png`) })

      await ask(input, zh ? '咱们这单，哪些物料的采购状态还是未完成？'
        : 'Can you show me which purchases are still marked incomplete?')
      await expect(rows).toHaveText(['Part B', 'Part A'])
      await expect(count).toHaveCount(0)
      const reads = [`GET ${board(qianProjects.first)}`, `GET ${policy}`, `GET ${view}`]
      expect(api.calls.map(requestKey)).toEqual([...reads, ...reads, ...reads])
      expectNoUnmockedRoutes(api)
    })

    test('keeps follow-ups local and offers fixed questions during a model outage', async ({ page }, testInfo) => {
      const api = await openHarness(page)
      api.state.modelAvailable = false
      await page.getByRole('button', { name: labels.launcher, exact: true }).click()
      const panel = page.getByRole('dialog', { name: labels.heading, exact: true })
      const input = panel.getByRole('textbox', { name: labels.inputLabel, exact: true })
      await ask(input, labels.followUp)
      await expect(panel.getByText(labels.missingContext, { exact: true })).toBeVisible()
      expect(api.calls).toHaveLength(0)
      await ask(input, labels.warehouseQuestion)
      const unavailable = panel.getByText(labels.modelUnavailable, { exact: true })
      await expect(unavailable).toBeInViewport({ ratio: 1 })
      await expect(panel.getByText(labels.missingContext)).toHaveCount(0)
      await expect(panel.getByRole('button', { name: labels.confirm, exact: true })).toHaveCount(0)
      await page.screenshot({ path: testInfo.outputPath('qian-offline.png'), fullPage: true })
      if (labels.viewport.width < 400) await page.setViewportSize({ width: labels.viewport.width, height: 480 })
      await panel.getByRole('button', { name: labels.fixedQuestion, exact: true }).click()
      await expect(panel.getByText(labels.handoffAnswer, { exact: true })).toBeInViewport({ ratio: 1 })
      await expect(unavailable).toHaveCount(0)
      expect(api.calls.map(requestKey)).toEqual([
        `GET ${board(qianProjects.first)}`, `POST ${interpret}`,
        `GET ${board(qianProjects.first)}`, `GET ${policy}`, `GET ${handoff}`, `GET ${policy}`,
      ])
      expectNoUnmockedRoutes(api)
    })

    test('confirms a natural question, then reads scoped warehouse, handoff and saved BOM facts', async ({ page }, testInfo) => {
      const api = await openHarness(page)
      await page.getByRole('button', { name: labels.launcher, exact: true }).click()
      const panel = page.getByRole('dialog', { name: labels.heading, exact: true })
      const input = panel.getByRole('textbox', { name: labels.inputLabel, exact: true })
      await expect(panel).toBeInViewport({ ratio: 1 })
      const initialButtons = await panel.getByRole('button').allTextContents()

      await ask(input, labels.warehouseQuestion)
      const confirm = panel.getByRole('button', { name: labels.confirm, exact: true })
      await expect(confirm).toBeVisible()
      expect(api.calls.map(requestKey)).toEqual([`GET ${board(qianProjects.first)}`, `POST ${interpret}`])
      expect(api.calls[1].postDataJSON()).toEqual({ question: labels.warehouseQuestion })
      await expect(panel.getByText(labels.warehouseAnswer)).toHaveCount(0)

      await confirm.click()
      await expect(panel.getByText(labels.warehouseAnswer)).toBeVisible()
      await expect(panel.getByText(labels.unverifiedActive)).toBeVisible()
      await expect(panel.getByText(labels.readWindow)).toBeVisible()
      await page.screenshot({ path: testInfo.outputPath('qian-warehouse.png'), fullPage: true })
      const warehouseReads = api.calls.slice(2)
      expect(warehouseReads.map(requestKey)).toEqual([
        `GET ${board(qianProjects.first)}`, `GET ${policy}`, `GET ${view}`, `GET ${view}`, `GET ${policy}`,
      ])
      const [schemaQuery, dataQuery] = warehouseReads.slice(2, 4).map(queryOf)
      const viewerScope = { ...qianTarget, offset: '0', assistant: 'true' }
      expect(Object.fromEntries(schemaQuery)).toEqual({ ...viewerScope, limit: '1' })
      expect(Object.fromEntries(dataQuery)).toEqual({
        ...viewerScope,
        limit: '200',
        viewerFilter: JSON.stringify({ conditions: [{ fieldId: 'project', operator: 'is', value: qianProjects.first }] }),
      })

      await ask(input, labels.handoffQuestion)
      await expect(panel.getByText(labels.handoffAnswer, { exact: true })).toBeVisible()

      await ask(input, labels.missingQuestion)
      await expect(panel.getByText(labels.missingSummary, { exact: true })).toBeVisible()
      await expect(panel.getByText(labels.missingItem)).toBeVisible()
      await expect(panel.getByText(labels.missingSource)).toBeVisible()
      await expect(panel.getByRole('button')).toHaveText(initialButtons)
      await expect(panel.getByRole('link')).toHaveCount(0)
      await expect(input).toBeFocused()
      await page.screenshot({ path: testInfo.outputPath('qian-missing.png'), fullPage: true })

      expect(api.calls.slice(7).map(requestKey)).toEqual([
        `GET ${board(qianProjects.first)}`, `GET ${policy}`, `GET ${handoff}`, `GET ${policy}`,
        `GET ${board(qianProjects.first)}`, `GET ${policy}`, `GET ${completedJob}`, `GET ${policy}`,
      ])
      const scopedHandoff = api.calls.find(request => requestKey(request) === `GET ${handoff}`)!
      const scopedJob = api.calls.find(request => requestKey(request) === `GET ${completedJob}`)!
      expect(Object.fromEntries(queryOf(scopedHandoff))).toEqual({ tenantId: 'syn-tenant', projectNo: qianProjects.first })
      expect(Object.fromEntries(queryOf(scopedJob))).toEqual({ tenantId: 'syn-tenant', projectNo: qianProjects.first, includeMissingComponents: 'true' })

      api.state.jobAvailable = false
      const beforeMissingJob = api.calls.length
      await ask(input, labels.missingQuestion)
      await expect(panel.getByText(labels.missingUnavailable)).toBeVisible()
      await expect(panel.getByText(labels.missingItem)).toHaveCount(0)
      await expect(panel.getByRole('button')).toHaveText(initialButtons)
      await expect(panel.getByRole('link')).toHaveCount(0)
      await expect(input).toBeFocused()
      await expect(page).toHaveURL(/\/verification\/stock-prep-qian-harness\.html$/)
      expect(api.calls.slice(beforeMissingJob).map(requestKey)).toEqual([
        `GET ${board(qianProjects.first)}`, `GET ${policy}`, `GET ${completedJob}`, `GET ${policy}`,
      ])
      expectNoUnmockedRoutes(api)
    })
  })
}

test.describe('Qian bilingual purchase questions', () => {
  test.use({ locale: 'en-US', viewport: { width: 390, height: 844 } })

  test('counts visible PO lines, narrows the list and restores the count without asking a model', async ({ page }, testInfo) => {
    const api = await openHarness(page, purchaseView)
    api.state.modelAvailable = false
    await page.getByRole('button', { name: 'Ask Qian', exact: true }).click()
    const panel = page.getByRole('dialog', { name: 'Qian', exact: true })
    const input = panel.getByRole('textbox')
    const status = panel.getByRole('status')
    const rows = status.locator('li button')
    const count = status.getByTestId('purchase-count')

    await ask(input, 'How many PO lines do we still have left to complete?')
    await status.getByRole('button', { name: business.purchaseOption, exact: true }).click()
    await expect(count.locator('strong')).toHaveText('2')
    await expect(rows).toHaveText(['Part B', 'Part A'])
    await ask(input, 'Which of these have we heard nothing back on?')
    await expect(rows).toHaveText(['Part A'])
    await expect(count).toHaveCount(0)
    await expect(panel.getByTestId('purchase-context')).toContainText('Awaiting reply and unfinished')
    await page.screenshot({ path: testInfo.outputPath('en-po-lines.png') })
    await ask(input, '撤销上一次筛选')
    await expect(count.locator('strong')).toHaveText('2')
    await expect(rows).toHaveText(['Part B', 'Part A'])
    await ask(input, 'Which PO lines were unfinished on 2026-11-10?')
    await expect(status.getByTestId('purchase-clarify')).toBeVisible()
    await expect(rows).toHaveCount(0)
    const read = [`GET ${board(qianProjects.first)}`, `GET ${policy}`, `GET ${view}`]
    expect(api.calls.map(requestKey)).toEqual([...read, ...read, ...read, ...read])
    expectNoUnmockedRoutes(api)
  })

  test('narrows unchecked purchases to unanswered rows and recounts locally without creating a draft', async ({ page }, testInfo) => {
    const api = await openHarness(page, purchaseView)
    await page.getByRole('button', { name: 'Ask Qian', exact: true }).click()
    const panel = page.getByRole('dialog', { name: 'Qian', exact: true })
    const input = panel.getByRole('textbox', { name: 'Question about this project' })
    const status = panel.getByRole('status')
    const rows = status.locator('li button')
    const context = panel.getByTestId('purchase-context')
    const count = panel.getByTestId('purchase-count')
    const recount = status.getByRole('button', { name: 'How many are left?', exact: true })

    await ask(input, 'Which rows have the “Purchase complete” box unchecked?')
    await status.getByRole('button', { name: business.purchaseOption, exact: true }).click()
    await expect(context).toHaveText(`Current filters · Unfinished · ${business.purchaseOption}`)
    await expect(rows).toHaveText(['Part B', 'Part A'])
    await expect(count).toHaveCount(0)
    await expect(recount).toBeVisible()
    await ask(input, '其中还有几条没回音？')
    const combined = `Current filters · Awaiting reply and unfinished · ${business.purchaseOption}`
    await expect(context).toHaveText(combined)
    await expect(rows).toHaveText(['Part A'])
    await expect(count).toHaveText('Reviewed 4 active rows on this page, with 1 match.')
    await expect(recount).toHaveCount(0)
    await expect(count).toBeInViewport()
    await page.screenshot({ path: testInfo.outputPath('qian-purchase-count.png') })

    // A new question drops the previous completion condition but keeps the confirmed dictionary option.
    await ask(input, 'Count the purchase rows with a blank reply field.')
    await expect(context).toHaveText(`Current filters · Awaiting reply · ${business.purchaseOption}`)
    await expect(count).toHaveText('Reviewed 4 active rows on this page, with 2 matches.')
    await expect(count).toBeInViewport()
    await expect(count.locator('strong')).toHaveText('2')
    await expect(recount).toHaveCount(0)
    await expect(rows).toHaveText(['Part A', 'Part C'])
    await expect(status.locator('form')).toHaveCount(0)

    const reads = [`GET ${board(qianProjects.first)}`, `GET ${policy}`, `GET ${view}`]
    expect(api.calls.map(requestKey)).toEqual([...reads, ...reads, ...reads, ...reads])
    const scope = { ...qianTarget, offset: '0', assistant: 'true' }
    const filtered = {
      ...scope, limit: '200',
      viewerFilter: JSON.stringify({ conditions: [{ fieldId: 'project', operator: 'is', value: qianProjects.first }] }),
    }
    expect(api.calls.filter(request => requestKey(request) === `GET ${view}`).map(request => Object.fromEntries(queryOf(request))))
      .toEqual([{ ...scope, limit: '1' }, filtered, filtered, filtered])
    expectNoUnmockedRoutes(api)
  })

  test('offers a fresh purchase count without silently dropping an unsupported filter', async ({ page }, testInfo) => {
    const api = await openHarness(page, purchaseView)
    api.state.modelAvailable = false
    await page.getByRole('button', { name: 'Ask Qian', exact: true }).click()
    const panel = page.getByRole('dialog', { name: 'Qian', exact: true })
    const input = panel.getByRole('textbox', { name: 'Question about this project' })
    const status = panel.getByRole('status')
    const choices = status.getByTestId('purchase-retry')
    const question = 'Count only my rush purchases.'
    const selected = 'How many purchases have no reply?'
    await ask(input, question)
    await expect(input).toHaveValue(question)
    await expect(status.getByText(/Previous filters won’t carry over/)).toBeVisible()
    await expect(choices.getByRole('button')).toHaveText([selected, 'How many purchases are unfinished?'])
    await expect(choices).toBeInViewport({ ratio: 1 })
    await expect(status.locator('li')).toHaveCount(0)
    const before = [`GET ${board(qianProjects.first)}`, `POST ${interpret}`]
    expect(api.calls.map(requestKey)).toEqual(before)
    await page.screenshot({ path: testInfo.outputPath('qian-purchase-retry.png') })

    await choices.getByRole('button', { name: selected, exact: true }).click()
    await expect(input).toHaveValue(selected)
    await expect(choices).toHaveCount(0)
    await status.getByRole('button', { name: business.purchaseOption, exact: true }).click()
    await expect(status.getByTestId('purchase-count')).toHaveText('Reviewed 4 active rows on this page, with 2 matches.')
    await expect(status.locator('li button')).toHaveText(['Part A', 'Part C'])
    const reads = [`GET ${board(qianProjects.first)}`, `GET ${policy}`, `GET ${view}`]
    expect(api.calls.map(requestKey)).toEqual([...before, ...reads, ...reads])
    expectNoUnmockedRoutes(api)
  })
})

test.describe('Qian purchase choices in Chinese', () => {
  test.use({ locale: 'zh-CN', viewport: { width: 360, height: 800 } })

  test('sends a spoken reply count to the project query and includes a match beyond row 200', async ({ page }, testInfo) => {
    const api = await openHarness(page, purchaseView, () => ({ data: {
      ...qianTarget, projectNo: qianProjects.first, viewName: '合成备料表',
      reviewed: 206, matched: 2, distinctMaterials: 1, truncated: false,
      canCreateFollowUp: false, canSaveView: false,
      rows: [1, 201].map(id => ({
        id: 'part-' + id, label: '合成零件 ' + id, group: 'unanswered', manual: false, replyDate: null,
      })),
    } }))
    api.state.modelAvailable = false
    await page.getByRole('button', { name: '问小千', exact: true }).click()
    const panel = page.getByRole('dialog', { name: '小千', exact: true })
    const status = panel.getByRole('status')
    await ask(panel.getByRole('textbox'), '外购明细里，采购回复空着的有几行？')
    await status.getByRole('button', { name: business.purchaseOption, exact: true }).click()
    await expect(status.getByTestId('purchase-count')).toContainText('本次核对 206 行有效记录，命中 2 行。')
    await expect(status.getByTestId('purchase-count')).toContainText('命中记录涉及 1 种物料。')
    await expect(status.getByTestId('purchase-project-total')).toBeInViewport({ ratio: 1 })
    await expect(status.locator('li button')).toHaveText(['合成零件 1', '合成零件 201'])
    const reads = [`GET ${board(qianProjects.first)}`, `GET ${policy}`]
    expect(api.calls.map(requestKey)).toEqual([...reads, `GET ${view}`, ...reads, `POST ${purchaseQuery}`])
    expect(api.calls.at(-1)?.postDataJSON()).toMatchObject({
      ...qianTarget, projectNo: qianProjects.first, intent: 'unanswered_purchases', filters: {},
    })
    expectNoUnmockedRoutes(api)
    await page.screenshot({ path: testInfo.outputPath('zh-spoken-project-count.png') })
  })

  test('counts all visible purchases while limiting evidence and refuses a partial total on overflow', async ({ page }, testInfo) => {
    let overflow = false
    const api = await openHarness(page, purchaseView, () => overflow
      ? { status: 413, code: 'ASSISTANT_VIEW_TOO_LARGE' }
      : { data: {
        ...qianTarget, projectNo: qianProjects.first, viewName: '合成备料表',
        reviewed: 206, matched: 205, distinctMaterials: 204, truncated: true, canCreateFollowUp: false, canSaveView: false,
        rows: Array.from({ length: 200 }, (_, i) => ({
          id: 'item-' + i, label: '合成零件 ' + (i + 1), group: 'purchased', manual: false, replyDate: null,
        })),
      } })
    await page.getByRole('button', { name: '问小千', exact: true }).click()
    const panel = page.getByRole('dialog', { name: '小千', exact: true })
    const input = panel.getByRole('textbox', { name: '当前项目的问题' })
    const status = panel.getByRole('status')
    await ask(input, '一共有多少外购件？')
    await status.getByRole('button', { name: business.purchaseOption, exact: true }).click()
    await expect(status.getByTestId('purchase-count')).toContainText('命中 205 行。')
    await expect(status.getByTestId('purchase-count')).toContainText('204 种物料')
    await expect(status.getByTestId('purchase-project-total')).toContainText('下方优先预览确定命中项，最多 200 行')
    await expect(status.locator('section strong')).toHaveText('外购 (预览 200)')
    await expect(status.getByTestId('purchase-project-total')).toBeInViewport({ ratio: 1 })
    await expect(status.getByTestId('purchase-partial')).toHaveCount(0)
    await expect(status.locator('li button')).toHaveCount(200)
    await page.screenshot({ path: testInfo.outputPath('zh-project-total.png') })
    overflow = true
    await ask(input, '刷新结果')
    await expect(status.getByTestId('purchase-too-large')).toBeVisible()
    await expect(status.getByTestId('purchase-count')).toHaveCount(0)
    await expect(status.locator('li button')).toHaveCount(0)
    const reads = [`GET ${board(qianProjects.first)}`, `GET ${policy}`]
    expect(api.calls.map(requestKey)).toEqual([...reads, `GET ${view}`, ...reads, `POST ${purchaseQuery}`, ...reads, `POST ${purchaseQuery}`])
    expectNoUnmockedRoutes(api)
  })

  test('combines exact supplier, reply dates and status across turns without sending text to a model', async ({ page }, testInfo) => {
    const dates = { replyDateFrom: '2026-12-01', replyDateTo: '2026-12-13' }
    const supplier = { supplier: '星河' }
    const allFilters = { ...supplier, ...dates }
    const api = await openHarness(page, purchaseView, input => {
      if (input.filters.supplier === '未登记') return { status: 422, code: 'PURCHASE_FILTER_UNAVAILABLE' }
      const ids = input.filters.supplier && input.filters.replyDateFrom ? [1, 201] : [1, 2, 201]
      return { data: {
        ...qianTarget, projectNo: qianProjects.first, viewName: '合成备料表',
        reviewed: 206, matched: ids.length, distinctMaterials: null, truncated: false, canCreateFollowUp: false, canSaveView: false,
        rows: ids.map(id => ({
          id: 'part-' + id, label: '零件 ' + id, manual: false, group: 'replied_unfinished',
          replyDate: id === 1 ? dates.replyDateFrom : dates.replyDateTo,
        })),
      } }
    })
    await page.getByRole('button', { name: '问小千', exact: true }).click()
    const panel = page.getByRole('dialog', { name: '小千', exact: true })
    const input = panel.getByRole('textbox', { name: '当前项目的问题' })
    const status = panel.getByRole('status')
    const rows = status.locator('li button')
    await ask(input, '供应商“星河”，回复日期从2026-12-01到2026-12-13，未完成的外购件有几条？')
    await status.getByRole('button', { name: business.purchaseOption, exact: true }).click()
    await expect(rows).toHaveText(['零件 1', '零件 201'])
    await expect(status.getByTestId('purchase-count').locator('strong')).toHaveText('2')
    await expect(status.getByTestId('purchase-context')).toContainText('供应商 · 星河')
    await expect(status.getByTestId('purchase-context')).toContainText('2026-12-01 – 2026-12-13')
    await expect(status.locator('.follow-up-table')).toHaveCount(0)
    await page.screenshot({ path: testInfo.outputPath('zh-purchase-combination.png') })
    await status.getByRole('button', { name: '去掉供应商条件' }).click()
    await expect(rows).toHaveCount(3)
    await ask(input, 'Only supplier "星河"')
    await expect(rows).toHaveCount(2)
    await status.getByRole('button', { name: '去掉回复日期条件' }).click()
    await expect(rows).toHaveCount(3)
    await status.getByTestId('purchase-undo').click()
    await expect(rows).toHaveCount(2)
    await ask(input, '还有几条')
    await expect(status.getByTestId('purchase-count').locator('strong')).toHaveText('2')
    await ask(input, '把这些做成跟进表')
    await expect(status).toContainText('仅供查看')
    await ask(input, '改看供应商“未登记”')
    await expect(status.getByTestId('purchase-filter-unavailable')).toBeVisible()
    await expect(rows).toHaveCount(0)
    const queries = api.calls.filter(request => requestKey(request) === `POST ${purchaseQuery}`)
    expect(queries.map(request => request.postDataJSON())).toEqual(
      [allFilters, dates, allFilters, supplier, allFilters, allFilters, { ...dates, supplier: '未登记' }].map(filters => ({
        ...qianTarget, projectNo: qianProjects.first, intent: 'unfinished_purchases', purchaseOption: business.purchaseOption,
        fieldId: 'choice', projectFieldId: 'project', filters,
      })))
    expect(queries.every(request => !new URL(request.url()).search)).toBe(true)
    expect(api.calls.filter(request => request.method() !== 'GET').map(requestKey)).toEqual(queries.map(requestKey))
    expectNoUnmockedRoutes(api)
  })

  test('restores a combined filter only after an explicit choice and a fresh authorized query', async ({ page }, testInfo) => {
    const queries: AssistantPurchaseQuery[] = []
    const api = await openHarness(page, purchaseView, input => {
      queries.push(input)
      const ids = queries.length === 1 ? [1, 201] : [queries.length === 2 ? 1 : 201]
      return { data: {
        ...qianTarget, projectNo: qianProjects.first, viewName: '合成备料表',
        reviewed: 206, matched: ids.length, distinctMaterials: 1, truncated: false,
        canCreateFollowUp: false, canSaveView: false,
        rows: ids.map(id => ({
          id: 'part-' + id, label: '合成零件 ' + id, group: 'unanswered_unfinished', manual: false, replyDate: '2026-12-12',
        })),
      } }
    })
    api.state.modelAvailable = false
    await page.getByRole('button', { name: '问小千', exact: true }).click()
    const panel = page.getByRole('dialog', { name: '小千', exact: true })
    const input = panel.getByRole('textbox')
    const rows = panel.getByRole('status').locator('li button')
    await ask(input, '未完成的外购件，供应商为“星河”，回复日期从2026-12-01到2026-12-13有几条？')
    await panel.getByRole('button', { name: business.purchaseOption, exact: true }).click()
    await expect(rows).toHaveCount(2)
    await ask(input, '其中只看供应商“星河”且未回复的有几条？')
    await expect(rows).toHaveText(['合成零件 1'])
    await expect(panel.getByTestId('purchase-context')).toContainText('未回复且未完成')
    await ask(input, '只看回复日期为2026-02-30的')
    await expect(rows).toHaveCount(0)
    await expect(panel.getByTestId('purchase-context')).toHaveCount(0)
    await expect(panel.getByTestId('purchase-restore')).toBeInViewport({ ratio: 1 })
    expect(queries).toHaveLength(2)
    await page.screenshot({ path: testInfo.outputPath('zh-recover-filters.png') })
    await panel.getByTestId('purchase-restore').click()
    await expect(rows).toHaveText(['合成零件 201'])
    await expect(panel.getByTestId('purchase-count').locator('strong')).toHaveText('1')
    await expect(panel.getByTestId('purchase-context')).toContainText('2026-12-01 – 2026-12-13')
    expect(queries[2]).toEqual(queries[1])
    await page.screenshot({ path: testInfo.outputPath('zh-restored-filters.png') })
    await ask(input, '供应商筛选换成“南山”')
    await expect(panel.getByTestId('purchase-context')).toContainText('南山')
    await ask(input, '撤销上一次筛选')
    await expect(panel.getByTestId('purchase-context')).toContainText('星河')
    expect(queries[4]).toEqual(queries[1])
    expect(queries[3]).toEqual({ ...queries[1], filters: { ...queries[1].filters, supplier: '南山' } })
    await panel.getByTestId('purchase-undo').click()
    await expect(panel.getByTestId('purchase-count').locator('strong')).toHaveText('1')
    await expect(rows).toHaveText(['合成零件 201'])
    await expect(panel.getByTestId('purchase-undo')).toHaveCount(0)
    expect(queries[5]).toEqual(queries[0])
    expect(api.calls.filter(request => request.method() !== 'GET').map(requestKey))
      .toEqual(Array(6).fill(`POST ${purchaseQuery}`))
    expectNoUnmockedRoutes(api)
  })

  test('corrects, counts and undoes filters using fresh reads on a phone', async ({ page }, testInfo) => {
    const api = await openHarness(page, purchaseView)
    await page.getByRole('button', { name: '问小千', exact: true }).click()
    const panel = page.getByRole('dialog', { name: '小千', exact: true })
    const input = panel.getByRole('textbox', { name: '当前项目的问题' })
    const status = panel.getByRole('status')
    const rows = status.locator('li button')
    const context = panel.getByTestId('purchase-context')
    const undo = panel.getByTestId('purchase-undo')
    await ask(input, '查未完成')
    await status.getByRole('button', { name: business.purchaseOption, exact: true }).click()
    await expect(rows).toHaveText(['Part B', 'Part A'])
    await ask(input, '其中没回复的呢')
    await expect(rows).toHaveText(['Part A'])
    await expect(context).toContainText('未回复且未完成')
    await expect(undo).toBeInViewport()
    await page.screenshot({ path: testInfo.outputPath('zh-intersection.png') })
    await ask(input, '刚才说错了，只看没回复的，不管是否完成')
    await expect(rows).toHaveText(['Part A', 'Part C'])
    await expect(context).toHaveText('当前条件 · 未回复 · 外购')
    await ask(input, '还有几条')
    const count = panel.getByTestId('purchase-count')
    await expect(count.locator('strong')).toHaveText('2')
    await expect(count).toBeInViewport()
    await page.screenshot({ path: testInfo.outputPath('zh-corrected.png') })
    await undo.click()
    await expect(rows).toHaveText(['Part A'])
    await expect(count).toHaveCount(0)
    await ask(input, 'Undo last filter')
    await expect(rows).toHaveText(['Part B', 'Part A'])
    await expect(undo).toHaveCount(0)

    await panel.getByTestId('purchase-all').click()
    await expect(rows).toHaveText(['Part A', 'Part B', 'Part C'])
    await expect(context).toContainText('全部外购')
    await expect(status.getByRole('button', { name: /生成跟进表|保存共享筛选视图/ })).toHaveCount(0)
    await status.getByRole('button', { name: '其中哪些还没完成？' }).click()
    await expect(rows).toHaveText(['Part B', 'Part A'])
    await status.getByRole('button', { name: '其中哪些还没回复？' }).click()
    await expect(rows).toHaveText(['Part A'])
    await status.getByRole('button', { name: '去掉未完成条件' }).click()
    await expect(rows).toHaveText(['Part A', 'Part C'])
    const reads = [`GET ${board(qianProjects.first)}`, `GET ${policy}`, `GET ${view}`]
    expect(api.calls.map(requestKey)).toEqual(Array.from({ length: 11 }, () => reads).flat())
    expectNoUnmockedRoutes(api)
  })

  test('labels the first window when a second purchase is beyond row 200', async ({ page }, testInfo) => {
    const source = purchaseView(business.purchases.length)
    const items = Array.from({ length: 201 }, (_, index) => {
      const row = source.rows[index === 0 || index === 200 ? 0 : 3]
      return { ...row, id: String(index + 1), data: { ...row.data, name: 'Part ' + (index + 1) } }
    })
    // The assistant view returns projected rows without page metadata.
    const api = await openHarness(page, limit => ({ ...source, rows: items.slice(0, limit) }))
    await page.getByRole('button', { name: '问小千', exact: true }).click()
    const panel = page.getByRole('dialog', { name: '小千', exact: true })
    const input = panel.getByRole('textbox', { name: '当前项目的问题' })
    const status = panel.getByRole('status')
    await ask(input, '全部外购件有多少？')
    await status.getByRole('button', { name: business.purchaseOption, exact: true }).click()
    await expect(status.getByTestId('purchase-count')).toHaveText('本次核对 200 行有效记录，命中 1 行。')
    await expect(status.locator('li button')).toHaveText(['Part 1'])
    const warning = status.getByTestId('purchase-partial')
    await expect(warning).toContainText('项目中可能还有其他匹配项')
    await expect(warning).toBeInViewport({ ratio: 1 })
    await page.screenshot({ path: testInfo.outputPath('zh-partial.png') })
    const reads = [`GET ${board(qianProjects.first)}`, `GET ${policy}`, `GET ${view}`]
    expect(api.calls.map(requestKey)).toEqual([...reads, ...reads])
    expect(api.calls.filter(request => requestKey(request) === `GET ${view}`).map(request => queryOf(request).get('limit')))
      .toEqual(['1', '200'])
    expectNoUnmockedRoutes(api)
  })

  test('replaces a filtered request with an explicit count and allows a narrower follow-up', async ({ page }, testInfo) => {
    const api = await openHarness(page, purchaseView)
    api.state.modelAvailable = false
    await page.getByRole('button', { name: '问小千', exact: true }).click()
    const panel = page.getByRole('dialog', { name: '小千', exact: true })
    const input = panel.getByRole('textbox', { name: '当前项目的问题' })
    const status = panel.getByRole('status')
    const choices = status.getByTestId('purchase-retry')
    await ask(input, '只算我负责的加急采购，有多少？')
    await expect(status.getByText(/新查询不会沿用原来的筛选条件/)).toBeVisible()
    const selected = '有几条采购还没完成？'
    await expect(choices.getByRole('button')).toHaveText(['有几条采购还没回复？', selected])
    await expect(choices).toBeInViewport({ ratio: 1 })
    const before = [`GET ${board(qianProjects.first)}`, `POST ${interpret}`]
    expect(api.calls.map(requestKey)).toEqual(before)
    await page.screenshot({ path: testInfo.outputPath('zh-purchase-retry.png') })

    await choices.getByRole('button', { name: selected, exact: true }).click()
    await expect(input).toHaveValue(selected)
    await status.getByRole('button', { name: business.purchaseOption, exact: true }).click()
    const count = status.getByTestId('purchase-count')
    const rows = status.locator('li button')
    await expect(count.locator('strong')).toHaveText('2')
    await expect(rows).toHaveText(['Part B', 'Part A'])
    await ask(input, '其中还有几条没回音？')
    await expect(count.locator('strong')).toHaveText('1')
    await expect(rows).toHaveText(['Part A'])
    await expect(count).toBeInViewport()
    await page.screenshot({ path: testInfo.outputPath('zh-purchase-count.png') })
    const reads = [`GET ${board(qianProjects.first)}`, `GET ${policy}`, `GET ${view}`]
    expect(api.calls.map(requestKey)).toEqual([...before, ...reads, ...reads, ...reads])
    expectNoUnmockedRoutes(api)
  })
})

for (const scenario of [
  {
    locale: 'zh-CN', launcher: '问小千', title: '小千', question: '采购那边还没收尾的，能帮忙数数吗？',
    intent: 'unfinished_purchases', label: '建议查询 · 未完成', options: ['查看清单', '统计数量'],
    selection: 1, selected: '有几条采购还没完成？', parts: ['Part B', 'Part A'],
  },
  {
    locale: 'en-US', launcher: 'Ask Qian', title: 'Qian', question: 'Still waiting to hear from purchasing?',
    intent: 'unanswered_purchases', label: 'Suggested filter · Awaiting reply', options: ['View list', 'Show count'],
    selection: 0, selected: 'Which purchased items are awaiting a reply?', parts: ['Part A', 'Part C'],
  },
]) {
  test.describe(`Qian purchase confirmation in ${scenario.locale}`, () => {
    test.use({ locale: scenario.locale, viewport: { width: 390, height: 844 } })

    test('waits for a presentation choice before reading any purchase details', async ({ page }, testInfo) => {
      const api = await openHarness(page, purchaseView)
      api.state.suggestedIntent = scenario.intent
      await page.getByRole('button', { name: scenario.launcher, exact: true }).click()
      const panel = page.getByRole('dialog', { name: scenario.title, exact: true })
      const input = panel.getByRole('textbox')
      const status = panel.getByRole('status')
      const options = status.getByTestId('purchase-suggestion')
      await ask(input, scenario.question)
      await expect(status.getByText(scenario.label, { exact: true })).toBeVisible()
      await expect(options.getByRole('button')).toHaveText(scenario.options)
      await expect(options).toBeInViewport({ ratio: 1 })
      await expect(input).toHaveValue(scenario.question)
      const before = [`GET ${board(qianProjects.first)}`, `POST ${interpret}`]
      expect(api.calls.map(requestKey)).toEqual(before)
      expect(api.calls[1].postDataJSON()).toEqual({ question: scenario.question })
      await page.screenshot({ path: testInfo.outputPath(`${scenario.locale}-suggestion.png`) })

      await options.getByRole('button').nth(scenario.selection).click()
      await expect(options).toHaveCount(0)
      await expect(input).toHaveValue(scenario.selected)
      await status.getByRole('button', { name: business.purchaseOption, exact: true }).click()
      await expect(status.locator('li button')).toHaveText(scenario.parts)
      const count = status.getByTestId('purchase-count')
      if (scenario.selection === 1) await expect(count.locator('strong')).toHaveText('2')
      else await expect(count).toHaveCount(0)
      const reads = [`GET ${board(qianProjects.first)}`, `GET ${policy}`, `GET ${view}`]
      expect(api.calls.map(requestKey)).toEqual([...before, ...reads, ...reads])
      expectNoUnmockedRoutes(api)
      await page.screenshot({ path: testInfo.outputPath(`${scenario.locale}-confirmed.png`) })
    })
  })
}

test.describe('Qian project and access changes', () => {
  test.use({ locale: 'en-US', viewport: { width: 1440, height: 1000 } })

  test('clears the prior project and withholds an answer when access changes during the read', async ({ page }) => {
    const api = await openHarness(page)
    await page.getByRole('button', { name: 'Ask Qian', exact: true }).click()
    const panel = page.getByRole('dialog', { name: 'Qian', exact: true })
    const input = panel.getByRole('textbox', { name: 'Question about this project' })
    const evidence = panel.getByText(/^SYN-ROOT-MISSING ·/)
    const question = 'Which BOM parts are missing?'
    await ask(input, question)
    await expect(evidence).toBeVisible()

    await page.getByTestId('qian-switch-project').click()
    await expect(panel).toHaveAccessibleDescription(`Project ${qianProjects.second}`)
    await expect(input).toHaveValue('')
    await expect(evidence).toHaveCount(0)

    const beforeRevocation = api.calls.length
    api.state.revokeAfterJob = true
    await ask(input, question)
    await expect(panel.getByText('The assistant result for this project is unavailable.', { exact: true })).toBeVisible()
    await expect(evidence).toHaveCount(0)
    const revokedRead = api.calls.slice(beforeRevocation)
    expect(revokedRead.map(requestKey)).toEqual([
      `GET ${board(qianProjects.second)}`, `GET ${policy}`, `GET ${completedJob}`, `GET ${policy}`,
    ])
    expect(queryOf(revokedRead[2]).get('projectNo')).toBe(qianProjects.second)
    expectNoUnmockedRoutes(api)
  })
})

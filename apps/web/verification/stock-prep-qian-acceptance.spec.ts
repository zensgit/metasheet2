import { expect, test } from '@playwright/test'
import type { Locator, Page, Request } from '@playwright/test'
import {
  completedHandoff,
  completedMissingJob,
  qianBoard,
  qianProjects,
  qianPullAction,
  qianTarget,
  warehouseView,
} from './stock-prep-qian-fixtures'

const harness = '/verification/stock-prep-qian-harness.html'
const stockPrep = '/api/integration/stock-preparation'
const board = (projectNo: string) => `${stockPrep}/projects/${projectNo}/board`
const handoff = `${stockPrep}/handoff`
const policy = `/api/multitable/sheets/${qianTarget.sheetId}/business-assistant`
const interpret = `${policy}/stock-preparation-interpret`
const view = '/api/multitable/view'
const completedJob = `/api/integration/table-actions/${qianPullAction}/dry-run-jobs`

function requestKey(request: Request): string {
  return `${request.method()} ${new URL(request.url()).pathname}`
}

async function openHarness(page: Page) {
  const calls: Request[] = []
  const unmocked: string[] = []
  const errors: string[] = []
  const state = { authorized: true, revokeAfterJob: false, jobAvailable: true, modelAvailable: true }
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
          ? { available: true, intent: 'warehouse_status' }
          : { available: false, intent: 'clarify' })
      case `GET ${policy}`:
        return reply({ enabled: state.authorized, mode: state.authorized ? 'inherit' : 'disabled', canManage: false })
      case `GET ${view}`:
        return reply(warehouseView(Number(new URL(request.url()).searchParams.get('limit'))))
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
    warehouseAnswer: /warehouse work is complete for 1 rows, incomplete for 1, and unknown for 1/,
    unverifiedActive: /Another 1 rows in this window have an unverifiable active state/,
    readWindow: /first read window in your current view, up to 200 rows/,
    handoffQuestion: 'Whose turn is it?',
    handoffAnswer: 'The project has completed the final handoff step.',
    missingQuestion: 'Which BOM parts are missing?',
    missingSummary: 'That preview found 1 distinct missing components.',
    missingItem: /^SYN-ROOT-MISSING · 1 occurrences/,
    missingSource: /Source · Latest completed BOM preview/,
    missingUnavailable: /No complete missing-component list can currently be verified\..*that workflow may write to the stock table/,
  },
]

for (const labels of languageCases) {
  test.describe(`Qian ${labels.locale} at ${labels.viewport.width}px`, () => {
    test.use({ locale: labels.locale, viewport: labels.viewport })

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

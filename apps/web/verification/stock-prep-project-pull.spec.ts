import { expect, test, type Page } from '@playwright/test'
import { installStockPrepRoutes, STOCK_PREP_HARNESS, SYN_PROJECT_B, SYN_TENANT_ID, type StockPrepRouteLog } from './stock-prep-fixtures'

const projectNo = SYN_PROJECT_B
const sync = 'stock-prep-project-sync-'
const prompt = sync + 'target-prompt'
const refusals = [
  [404, 'STOCK_PREPARATION_PLM_PROJECT_NOT_FOUND', 'PLM 中未找到该项目'],
  [422, 'STOCK_PREPARATION_PLM_PROJECT_EMPTY', 'PLM 中的项目没有可拉取的物料'],
  [403, 'STOCK_PREPARATION_PLM_PROJECT_CHECK_DENIED', '没有查询该 PLM 项目的权限'],
  [503, 'STOCK_PREPARATION_PLM_PROJECT_CHECK_FAILED', '暂时无法查询 PLM'],
  [503, 'STOCK_PREPARATION_PLM_PROJECT_CHECK_SLOW', '核对这个项目的物料超时了'],
] as const

function expectNoUnmockedRoutes(log: StockPrepRouteLog) {
  expect(log.unmocked).toEqual([])
}

// The server owns the PLM read and conditional creation in a single request. This browser
// contract catches a client falling back to an ordinary create or writing after a refused check.
// `kept`: the plan holds one material group the operator chose to keep as several rows (「几条都留着」).
async function installProjectPull(page: Page, existing: boolean, kept = false) {
  const log = await installStockPrepRoutes(page, 'ready')
  const project = '/api/integration/stock-preparation/projects/' + projectNo
  const steps: string[] = []
  const boardReads: number[] = []
  let rowCount = existing ? 9 : 0
  let active = existing
  let sourceScope: string | null = null
  let checked = 0
  let release!: () => void
  const plm = new Promise<void>(resolve => { release = resolve })

  await page.route(url => url.pathname.startsWith('/api/integration/stock-preparation/projects/'), async route => {
    const request = route.request()
    const url = new URL(request.url())
    const sheet = { projectNo, status: 'active', sheetId: 'syn-sheet-b', viewId: 'syn-view-b' }
    if (!existing && url.pathname === project + '/board') {
      expect(request.method()).toBe('GET')
      boardReads.push(rowCount)
      return route.fulfill({ json: { ok: true, data: {
        tenantId: SYN_TENANT_ID, projectNo, projectName: '示例项目 B', projectId: 'syn-project-b', projectStatus: 'active',
        directoryReady: true, ledgerReady: true, pullTargetReady: active, pulledRowCount: rowCount,
        activePulledRowCount: rowCount, pulledRowCountBounded: false, pendingDecisionCount: 0, snapshotBatchCount: rowCount ? 1 : 0,
        readyLineCount: rowCount, openExceptionCount: 0, heldLineCount: 0, lastChangedFromPlmAt: null, lastExportAt: null,
        fillTarget: active ? { sheetId: sheet.sheetId, viewId: sheet.viewId } : null,
      } } })
    }
    if (url.pathname !== project + '/target') return route.fallback()
    if (request.method() === 'GET') {
      const data = active
        ? { ...sheet, rowCount, activeRowCount: existing ? 7 : rowCount, rowCountBounded: false }
        : { projectNo, status: 'absent' }
      return route.fulfill({ json: { ok: true, data: { ...data, may: { create: !active, archive: false, restore: false } } } })
    }
    expect(request.method()).toBe('POST')
    expect(url.searchParams.get('tenantId')).toBe(SYN_TENANT_ID)
    sourceScope = url.search
    expect(request.postDataJSON()).toEqual({ purpose: 'pull' })
    expect(active).toBe(false)
    const refusal = refusals[checked++]
    if (refusal) {
      const [status, code] = refusal
      steps.push(code)
      return route.fulfill({ status, json: { ok: false, error: { code } } })
    }
    steps.push('check')
    await plm
    active = true
    return route.fulfill({ status: 201, json: { ok: true, data: { ...sheet, created: true } } })
  })

  await page.route('**/table-actions/*/dry-run-jobs*', route => {
    const request = route.request()
    if (request.method() === 'POST') {
      expect(active).toBe(true)
      if (!existing) expect(new URL(request.url()).search).toBe(sourceScope)
      expect(request.postDataJSON().parameters).toEqual({ projectNo })
      steps.push('preview')
      return route.fulfill({ status: 202, json: { ok: true, data: { status: 'running' } } })
    }
    if (!steps.includes('preview')) return route.fallback()
    expect(new URL(request.url()).searchParams.get('projectNo')).toBe(projectNo)
    return route.fulfill({ json: { ok: true, data: { status: 'succeeded', result: {
      status: 'ready', canApply: true, dryRunToken: 'syn-project-plan', counts: { add: 3, manual_confirm: 0 },
      ...(kept ? { evidence: { plan: { duplicateExpandedKeyResolution: {
        resolvedGroupCount: 1, resolvedRowCount: 2, heldGroupCount: 0, heldRowCount: 0,
      } } } } : {}),
    } } } })
  })
  await page.route('**/table-actions/*/apply*', route => {
    expect(route.request().postDataJSON()).toEqual({ parameters: { projectNo }, confirm: {
      dryRunToken: 'syn-project-plan', ...(kept ? { acceptDuplicateResolution: true } : {}),
    } })
    steps.push('apply')
    rowCount = 3
    return route.fulfill({ json: { ok: true, data: { status: 'succeeded', apply: { counts: { created: 3 } } } } })
  })
  function noOtherWrites() {
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  }
  return { log, steps, boardReads, release, noOtherWrites }
}

for (const entry of ['首页', '项目内'] as const) {
  test(`${entry}首次拉取先查 PLM，拒绝后可重试，自动建表试算后等用户确认写入`, async ({ page }, testInfo) => {
    const { log, steps, boardReads, release, noOtherWrites } = await installProjectPull(page, false)
    const home = entry === '首页'
    if (home) {
      await page.route('**/stock-preparation/operator/projects*', route => {
        expect(route.request().method()).toBe('GET')
        return route.fulfill({ json: { ok: true, data: {
          tenantId: SYN_TENANT_ID, directoryReady: true, ledgerReady: true, projects: [],
          pendingProjectCount: 0, projectCount: 0, pullTargetReady: true,
        } } })
      })
    }
    await page.goto(`${STOCK_PREP_HARNESS}?actor=puller&scenario=ready&${home ? 'tab=home' : 'projectNo=' + projectNo}`)
    const input = page.getByTestId(home ? 'stock-prep-operator-home-search' : sync + 'project-no')
    const run = page.getByTestId(home ? 'stock-prep-home-quick-open' : sync + 'run')
    const notice = page.getByTestId(home ? 'stock-prep-home-pull-error' : sync + 'target-notice')
    const status = page.getByTestId(home ? 'stock-prep-home-pull-status' : sync + 'source-status')
    if (home) await input.fill(projectNo)
    const expected: string[] = []
    for (const [, code, message] of refusals) {
      await run.click()
      await expect(notice).toContainText(message)
      await expect(input).toHaveValue(projectNo)
      await expect(run).toBeEnabled()
      await expect(page.getByTestId(prompt)).toHaveCount(0)
      await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', home ? 'home' : 'project-board')
      if (home) expect(boardReads).toEqual([])
      expected.push(code)
      expect(steps).toEqual(expected)
      noOtherWrites()
    }

    // Hold the server response so a second click or an early trial cannot race the PLM check.
    await run.evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
    try {
      await expect(status).toContainText('正在查询 PLM')
      await expect(run).toBeDisabled()
      await expect.poll(() => steps).toEqual([...expected, 'check'])
      await expect(page.getByTestId(prompt)).toHaveCount(0)
      noOtherWrites()
    } finally { release() }

    // The first and only question is about writing the materials, never about creating a table.
    await expect(page.getByTestId(prompt)).toHaveAttribute('data-prompt', 'write')
    await expect(page.getByTestId(prompt + '-preview')).toContainText('3')
    await expect(run).toContainText('等待确认')
    if (home) await expect(status).toContainText('等待确认')
    expected.push('check', 'preview')
    expect(steps).toEqual(expected)
    noOtherWrites()
    await page.screenshot({ path: testInfo.outputPath('project-pull-before-write.png'), fullPage: true })
    await page.getByTestId(prompt + '-confirm').click()
    await expect(page.getByTestId(sync + 'verdict')).toHaveAttribute('data-verdict', 'imported')
    await expect(page.getByTestId('stock-prep-project-board-title')).toContainText(projectNo)
    await expect(page.getByTestId('stock-prep-project-board-rows')).toContainText('3')
    expect(boardReads.at(-1)).toBe(3)
    expect(steps).toEqual([...expected, 'apply'])
    expect(log.count('POST', '/mvp-persist')).toBe(1)
    expectNoUnmockedRoutes(log)
  })

  test(`${entry}已有项目保留重拉确认，取消时不建表、不试算、不写入`, async ({ page }) => {
    const { steps, noOtherWrites } = await installProjectPull(page, true)
    const home = entry === '首页'
    await page.goto(`${STOCK_PREP_HARNESS}?actor=puller&scenario=ready&${home ? 'tab=home' : 'projectNo=' + projectNo}`)
    const run = home ? page.getByTestId('stock-prep-operator-home-card').filter({ hasText: projectNo })
      .getByTestId('stock-prep-home-pull-project') : page.getByTestId(sync + 'run')
    await run.click()
    await expect(page.getByTestId(prompt)).toHaveAttribute('data-prompt', 'repull')
    await expect(page.getByTestId(prompt + '-rows')).toContainText('9')
    await expect(page.getByTestId(prompt + '-rows')).toContainText('7')
    await page.getByTestId(prompt + '-cancel').click()
    await expect(page.getByTestId(prompt)).toHaveCount(0)
    await expect(run).toBeEnabled()
    expect(steps).toEqual([])
    noOtherWrites()
  })

  test(`${entry}已有项目含「几条都留着」的物料：看到几组几行才能写，取消不写，确认后写入请求带标记`, async ({ page }, testInfo) => {
    const { steps, noOtherWrites } = await installProjectPull(page, true, true)
    const home = entry === '首页'
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(`${STOCK_PREP_HARNESS}?actor=puller&scenario=ready&${home ? 'tab=home' : 'projectNo=' + projectNo}`)
    const run = home ? page.getByTestId('stock-prep-operator-home-card').filter({ hasText: projectNo })
      .getByTestId('stock-prep-home-pull-project') : page.getByTestId(sync + 'run')
    const note = page.getByTestId(prompt + '-kept-duplicates')
    async function openWritePrompt() {
      await run.click()
      await expect(page.getByTestId(prompt)).toHaveAttribute('data-prompt', 'repull')
      await expect(note).toHaveCount(0)
      await page.getByTestId(prompt + '-confirm').click()
      await expect(page.getByTestId(prompt)).toHaveAttribute('data-prompt', 'write')
      await expect(note).toBeVisible()
      await expect(note).toContainText(`有 1 组物料是按「几条都留着」写入的,共 2 行,会写进项目 ${projectNo} 的备料表`)
    }

    await openWritePrompt()
    await page.getByTestId(prompt + '-cancel').click()
    await expect(page.getByTestId(prompt)).toHaveCount(0)
    await expect(run).toBeEnabled()
    expect(steps).toEqual(['preview'])
    noOtherWrites()

    await openWritePrompt()
    expect(steps).toEqual(['preview', 'preview'])
    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 })
      await page.getByTestId(prompt + '-confirm').scrollIntoViewIfNeeded()
      // 0.99, not 1: scrolling can stop a fraction of a pixel short of the edge.
      await expect(note).toBeInViewport({ ratio: 0.99 })
      await expect(page.getByTestId(prompt + '-confirm')).toBeInViewport({ ratio: 0.99 })
      await page.screenshot({ path: testInfo.outputPath(`kept-duplicates-${width}.png`) })
    }
    await page.getByTestId(prompt + '-confirm').click()
    await expect(page.getByTestId(sync + 'verdict')).toHaveAttribute('data-verdict', 'imported')
    expect(steps).toEqual(['preview', 'preview', 'apply'])
  })

  test(`${entry}大项目走后台拉取、含「几条都留着」的物料：看到几组几行才开始写，取消不写`, async ({ page }, testInfo) => {
    const { steps, noOtherWrites } = await installProjectPull(page, true, true)
    await page.route('**/table-actions/*/dry-run-jobs*', route => route.request().method() === 'GET' && steps.includes('preview')
      ? route.fulfill({ json: { ok: true, data: { status: 'succeeded', result: { status: 'large_bom_bounded', canApply: false, dryRunToken: null, counts: {} } } } })
      : route.fallback())
    let releasePlan = () => {}
    let planHeld = Promise.resolve()
    await page.route('**/large-bom/expansion-jobs**', async route => {
      const [, tail = ''] = new URL(route.request().url()).pathname.split('/expansion-jobs')
      const job = { jobId: 'syn-large', status: 'completed', authoritative: true }
      const answers: Record<string, [string, unknown, unknown]> = {
        '': ['expand', { parameters: { projectNo } }, { ...job, status: 'queued', authoritative: false }],
        '/syn-large/run': ['expanded', {}, job],
        '/syn-large/plan': ['plan', {}, { ...job, evidence: { plan: { counts: { add: 5, update: 0, skip: 0, inactive: 0, manual_confirm: 0 },
          duplicateExpandedKeyResolution: { resolvedGroupCount: 2, resolvedRowCount: 5, heldGroupCount: 0, heldRowCount: 0 } } } }],
        '/syn-large/apply-jobs': ['start', { confirm: { acceptDuplicateResolution: true } }, { jobId: 'syn-write', status: 'queued', counts: {} }],
        '/syn-large/apply-jobs/syn-write/run': ['write', {}, { jobId: 'syn-write', status: 'succeeded', counts: { created: 5 } }],
      }
      const [step, body, data] = answers[tail]
      expect(route.request().postDataJSON()).toEqual(body)
      steps.push(step)
      if (step === 'plan') await planHeld
      return route.fulfill({ json: { ok: true, data } })
    })
    const home = entry === '首页'
    const channel = page.getByTestId('stock-prep-large-bom-pull')
    const note = page.getByTestId(prompt + '-kept-duplicates')
    const asked = ['preview', 'expand', 'expanded', 'plan']
    async function openWritePrompt() {
      planHeld = new Promise<void>(resolve => { releasePlan = resolve })
      await page.goto(`${STOCK_PREP_HARNESS}?actor=puller&scenario=ready&${home ? 'tab=home' : 'projectNo=' + projectNo}`)
      await (home ? page.getByTestId('stock-prep-operator-home-card').filter({ hasText: projectNo })
        .getByTestId('stock-prep-home-pull-project') : page.getByTestId(sync + 'run')).click()
      await expect(page.getByTestId(prompt)).toHaveAttribute('data-prompt', 'repull')
      await page.getByTestId(prompt + '-confirm').click()
      // The person scrolls down to watch the progress line, as the page tells them to; the question comes after that.
      await expect(channel).toHaveAttribute('data-phase', 'planning')
      await channel.evaluate(element => element.scrollIntoView({ block: 'center' }))
      await expect(channel).toBeInViewport({ ratio: 0.99 })
      releasePlan()
      await expect(page.getByTestId(prompt)).toHaveAttribute('data-prompt', 'write')
      await expect(note).toBeInViewport({ ratio: 0.99 })
      await expect(page.getByTestId(prompt + '-confirm')).toBeInViewport({ ratio: 0.99 })
      await expect(page.getByTestId(prompt)).toBeFocused()
      await expect(channel).toContainText('正在等您确认')
      await expect(note).toContainText(`有 2 组物料是按「几条都留着」写入的,共 5 行,会写进项目 ${projectNo} 的备料表`)
    }

    await page.setViewportSize({ width: 1366, height: 768 })
    await openWritePrompt()
    await page.screenshot({ path: testInfo.outputPath('large-kept-duplicates.png') })
    await page.getByTestId(prompt + '-cancel').click()
    await expect(channel).toHaveAttribute('data-phase', 'write_declined')
    expect(steps).toEqual(asked)
    noOtherWrites()

    steps.length = 0
    await page.setViewportSize({ width: 390, height: 844 })
    await openWritePrompt()
    expect(steps).toEqual(asked)
    await page.getByTestId(prompt + '-confirm').click()
    await expect(channel).toHaveAttribute('data-phase', 'done')
    await expect(channel).toContainText('新增 5 行')
    expect(steps).toEqual([...asked, 'start', 'write'])
  })
}

test('大项目还在写入时按浏览器后退：先问一次，留下就继续写，写完再后退不问', async ({ page }) => {
  await installProjectPull(page, true)
  await page.route('**/table-actions/*/dry-run-jobs*', route => route.request().method() === 'GET'
    ? route.fulfill({ json: { ok: true, data: { status: 'succeeded', result: { status: 'large_bom_bounded', canApply: false, dryRunToken: null, counts: {} } } } })
    : route.fallback())
  let releaseWrite!: () => void
  const written = new Promise<void>(resolve => { releaseWrite = resolve })
  await page.route('**/large-bom/expansion-jobs**', async route => {
    const path = new URL(route.request().url()).pathname
    const job = { jobId: 'syn-large', status: 'completed', authoritative: true }
    if (path.endsWith('/syn-write/run')) await written
    const data = path.endsWith('/syn-write/run') ? { jobId: 'syn-write', status: 'succeeded', counts: { created: 5 } }
      : path.endsWith('/apply-jobs') ? { jobId: 'syn-write', status: 'queued', counts: {} }
        : path.endsWith('/plan') ? { ...job, evidence: { plan: { counts: { add: 5, update: 0, skip: 0, inactive: 0, manual_confirm: 0 } } } } : job
    return route.fulfill({ json: { ok: true, data } })
  })
  const questions: string[] = []
  page.on('dialog', async dialog => {
    questions.push(dialog.message())
    await dialog.dismiss()
  })
  await page.goto(`${STOCK_PREP_HARNESS}?actor=puller&scenario=ready&harnessBrowserHistory=true&tab=home`)
  await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'home')
  // Enter it the way the router does. A hand-set hash keeps the old `position`, and a refused Back then goes back once more.
  await page.evaluate(no => {
    const { state } = window.history
    const current = '/stock-prep?projectNo=' + no
    window.history.pushState({ ...state, back: state.current, current, forward: null, position: state.position + 1 }, '', '#' + current)
    window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }))
  }, projectNo)
  await page.getByTestId(sync + 'run').click()
  await page.getByTestId(prompt + '-confirm').click()
  const channel = page.getByTestId('stock-prep-large-bom-pull')
  await expect(channel).toHaveAttribute('data-phase', 'applying')
  const address = page.url()

  await page.evaluate(() => window.history.back())
  await expect.poll(() => questions).toEqual(['还在拉取数据，现在离开会停在半路，备料表可能不完整，要重新拉取才能补齐。确定离开吗？'])
  await expect(page).toHaveURL(address)
  await expect(channel).toHaveAttribute('data-phase', 'applying')
  releaseWrite()
  await expect(channel).toHaveAttribute('data-phase', 'done')

  await page.evaluate(() => window.history.back())
  await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'home')
  expect(questions).toHaveLength(1)
})

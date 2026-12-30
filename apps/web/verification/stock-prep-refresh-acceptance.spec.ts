import { expect, test, type Locator, type Page, type Response, type Route } from '@playwright/test'
import {
  SYN_DISPATCH_FILL_PROGRESS_PATH,
  SYN_DISPATCH_RECORD_ID,
  SYN_HIDDEN_DISPATCH_RECORD_ID,
  SYN_INDEPENDENT_INCREMENT_RECORD_ID,
  SYN_NAME_VERSION_DEFERRED_AT,
  SYN_PROJECT_A,
  SYN_PROJECT_B,
  SYN_REGISTERED_DISPATCH_TARGET,
  SYN_REGISTERED_TODO_VIEW_ID,
  SYN_RENEWED_INCREMENT_RECORD_ID,
  SYN_TENANT_ID,
  clickStockPrepTab,
  openStockPrepHarness,
  type StockPrepRouteLog,
  type StockPrepRouteOptions,
} from './stock-prep-fixtures'

// ---------------------------------------------------------------------------
// 备料分批拉取第一期 step 4 PR-7 —— 「物料变更确认」与项目备料页的分批拉取横幅,在真浏览器里走一遍。
//
// jsdom 的 StockPreparationRefreshQueue.spec.ts 已经钉住了每个分支;这条 lane 证明的是真实组件 +
// 真实 apiFetch + 真实路由在一起时:拉取人员从 rail 进到「物料变更确认」,确认按钮要等两页对照都读过、
// 勾选历史不可查证、输入项目号之后才可用,确认之后页面说「必须重新试算」并把人送回项目备料页;
// 一线(没有 pull)看得到横幅却没有入口;不受分批拉取管辖的项目(`ready` 世界)页面与以前一样,没有横幅。
//
// 夹具世界全是合成的(SYN-PROJ-* / SYN-PART-*),每条用例都断言没有漏网的路由。
// ---------------------------------------------------------------------------

// Keep Vite module requests outside every scenario override. Playwright runs the newest
// handler first, so unmatched API calls must fall through to the shared fixture's 404 guard.
function routeStockPrepApi(
  page: Page,
  matches: (url: URL) => boolean,
  handle: (route: Route) => Promise<void> | void,
  options?: { times: number },
) {
  let remaining = options?.times ?? Infinity
  return page.route(url => url.pathname.startsWith('/api/'), route => {
    if (!remaining || !matches(new URL(route.request().url()))) return route.fallback()
    // Count only matching calls, even when unrelated API traffic arrives first.
    remaining--
    return handle(route)
  })
}

function expectNoUnmockedRoutes(log: StockPrepRouteLog): void {
  expect(log.unmocked, `夹具没有覆盖到的路由:\n${log.unmocked.join('\n')}`).toEqual([])
}

function expectPendingDestinationReads(log: StockPrepRouteLog, since: number, reachesRegistration = true) {
  const target = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A + '/target'
  const context = '/api/multitable/context'
  const rules = target + '/material-change-rules'
  const reads = log.calls.slice(since).filter(call => [target, context, rules].includes(call.path))
  expect(reads.map(({ method, path }) => [method, path])).toEqual([
    ['GET', target], ['GET', context], ...(reachesRegistration ? [['GET', rules]] : []),
  ])
  expect(Object.fromEntries(new URLSearchParams(reads[1].search))).toEqual({
    sheetId: SYN_REGISTERED_DISPATCH_TARGET.sheetId, viewId: SYN_REGISTERED_TODO_VIEW_ID,
  })
}

test.describe('备料分批拉取 step 4 PR-7 —— 物料变更确认', () => {
  test('RA-01 拉取人员:读完两页对照 + 勾选 + 输入项目号才可确认;确认后要求重新试算并回到项目备料', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller',
      scenario: 'governed',
      tab: 'refresh-queue',
      projectNo: SYN_PROJECT_A,
    })
    await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', 'refresh-queue')
    const queue = page.locator('[data-testid="stock-prep-refresh-queue"]')
    await expect(queue).toHaveAttribute('data-refresh-rendering', 'holds')
    await expect(page.locator('[data-testid="stock-prep-refresh-hold"]')).toHaveCount(2)
    // The rail count is the open project's holds, for a puller.
    await expect(page.locator('[data-testid="stock-prep-rail-count-refresh-queue"]')).toHaveText('2')

    const candidate = page.locator('[data-testid="stock-prep-refresh-hold"][data-hold-kind="continuation_candidate"]')
    await expect(candidate.locator('[data-testid="stock-prep-refresh-pages"]')).toContainText('已看 1 / 2 页')
    await candidate.locator('[data-testid="stock-prep-refresh-history-ack"] input').check()
    await candidate.locator('[data-testid="stock-prep-refresh-typed-project-no"]').fill(SYN_PROJECT_A)
    await expect(candidate.locator('[data-testid="stock-prep-refresh-confirm"]')).toBeDisabled()

    await candidate.locator('[data-testid="stock-prep-refresh-next-pair-page"]').click()
    await expect(candidate.locator('[data-testid="stock-prep-refresh-pages"]')).toContainText('已看 2 / 2 页')
    // The second read carried the receipt id the first one issued.
    expect(log.urls('/refresh/holds').some((url) => url.includes('receipt=') && url.includes('pairCursor=1'))).toBe(true)
    await expect(candidate.locator('[data-testid="stock-prep-refresh-confirm"]')).toBeEnabled()

    await candidate.locator('[data-testid="stock-prep-refresh-confirm"]').click()
    await expect(page.locator('[data-testid="stock-prep-refresh-preview-again"]')).toContainText('必须重新试算')
    expect(log.count('POST', '/refresh/continuations/confirm')).toBe(1)
    // No request of this page carries the workspace id (the routes' closed allow-lists would 400 it).
    for (const call of log.calls.filter((entry) => entry.path.includes('/refresh/'))) {
      expect(call.search, call.url).not.toContain('workspaceId')
    }

    await page.locator('[data-testid="stock-prep-refresh-go-preview"]').click()
    await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', 'project-board')
    expectNoUnmockedRoutes(log)
  })

  test('RA-02 项目备料页:拉取人员看见横幅和入口;一线只看见横幅', async ({ page }) => {
    let log = await openStockPrepHarness(page, { actor: 'puller', scenario: 'governed', projectNo: SYN_PROJECT_A })
    const banner = page.locator('[data-testid="stock-prep-project-board-refresh-banner"]')
    await expect(banner).toContainText('本项目有 2 项待拉取人员确认')
    await expect(banner).toHaveAttribute('data-refresh-status', 'pending_confirmation')
    await page.locator('[data-testid="stock-prep-project-board-refresh-open-queue"]').click()
    await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', 'refresh-queue')
    expectNoUnmockedRoutes(log)

    log = await openStockPrepHarness(page, { actor: 'operator', scenario: 'governed', projectNo: SYN_PROJECT_A })
    await expect(page.locator('[data-testid="stock-prep-project-board-refresh-banner"]')).toContainText('待拉取人员确认')
    await expect(page.locator('[data-testid="stock-prep-project-board-refresh-open-queue"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="stock-prep-tab-refresh-queue"]')).toHaveCount(0)
    expectNoUnmockedRoutes(log)
  })

  // 备料分批拉取第一期 step 5 PR-9 (R-77) —— 「变更计划」/「变更复核」 in the real browser.
  test('RA-04 拉取人员:内容变化指向「变更计划」;勾选 + 输入项目号才可确认;确认后要求重新试算并写入', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'puller', scenario: 'governedChangePlan', tab: 'refresh-queue', projectNo: SYN_PROJECT_A })
    const card = page.locator('[data-testid="stock-prep-refresh-hold"][data-hold-kind="content_change"]')
    await expect(card.locator('[data-testid="stock-prep-refresh-content-plan-pointer"]')).toContainText('变更计划')
    await expect(card.locator('[data-testid="stock-prep-refresh-go-change-plan"]')).toBeVisible()
    const plan = page.locator('[data-testid="stock-prep-refresh-change-plan-proposal"]')
    await expect(plan).toContainText('这次有 1 项内容变化')
    await expect(plan).toContainText('总用量')
    const confirm = plan.locator('[data-testid="stock-prep-refresh-change-plan-confirm"]')
    await expect(confirm).toBeDisabled()
    await plan.locator('[data-testid="stock-prep-refresh-change-plan-ack"] input').check()
    await expect(confirm).toBeDisabled()
    await plan.locator('[data-testid="stock-prep-refresh-change-plan-typed-project-no"]').fill(SYN_PROJECT_A)
    await expect(confirm).toBeEnabled()
    await confirm.click()
    const next = page.locator('[data-testid="stock-prep-refresh-preview-again"]')
    await expect(next).toContainText('变更计划')
    await expect(next).toContainText('必须重新试算')
    expect(log.count('POST', '/refresh/change-plans/confirm')).toBe(1)
    for (const call of log.calls.filter((entry) => entry.path.includes('/refresh/'))) {
      expect(call.search, call.url).not.toContain('workspaceId')
    }
    expectNoUnmockedRoutes(log)
  })

  test('RA-34 单条规格变化确认后去试算，确认本身不写入备料表', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedSpecOnly', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
    })
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const comparison = plan.getByTestId('stock-prep-refresh-change-plan-records')
    await expect(comparison).toContainText('SYN-M1')
    await expect(comparison).toContainText('SYN-M2')
    const guide = plan.getByTestId('stock-prep-manual-review-guide')
    await expect(guide).toContainText('数量不变')
    await expect(guide).toContainText('重新试算')
    await expect(plan.getByTestId('stock-prep-refresh-defer-record')).toBeEnabled()
    await expect(plan.getByTestId('stock-prep-selected-dispatch-open')).toHaveCount(0)
    expect(log.calls.filter(call => call.method === 'POST')).toEqual([])

    const confirm = plan.getByTestId('stock-prep-refresh-change-plan-confirm')
    await expect(confirm).toBeDisabled()
    await plan.getByTestId('stock-prep-refresh-change-plan-ack').locator('input').check()
    await plan.getByTestId('stock-prep-refresh-change-plan-typed-project-no').fill(SYN_PROJECT_A)
    await confirm.click()
    await expect(page.getByTestId('stock-prep-refresh-preview-again')).toContainText('必须重新试算')
    await page.getByTestId('stock-prep-refresh-go-preview').click()
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
    expect(log.count('POST', '/refresh/change-plans/confirm')).toBe(1)
    expect(log.count('POST', '/apply')).toBe(0)
    expect(log.count('POST', '/mvp-persist')).toBe(0)
    expectNoUnmockedRoutes(log)
  })

  test('RA-35 整批规格更新被保护后仍可对照原规格并暂缓', async ({ page }) => {
    const path = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh`
    const waitFor = (method: string, tail: string) => page.waitForResponse(response =>
      response.request().method() === method && new URL(response.url()).pathname === path + tail,
    )
    const [initial, log] = await Promise.all([
      waitFor('GET', '/holds'), openStockPrepHarness(page, {
        actor: 'puller', scenario: 'governedSpecOnly', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
        routes: { protectedSpecChange: true },
      }),
    ])
    const { refresh, page: { holds } } = (await initial.json()).data
    const { id, fingerprint } = holds[0]
    expect(refresh.status).toBe('pending_confirmation')
    expect(holds).toHaveLength(1)
    expect(holds[0]).toMatchObject({ status: 'open', previouslyKept: false, contentChanges: [{
      fields: { componentSpec: { before: 'SYN-M1', after: 'SYN-M2' } },
      humanColumnsPresent: { procurementDone: true },
    }] })
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const comparison = plan.getByTestId('stock-prep-refresh-change-plan-records')
    const row = comparison.getByTestId('stock-prep-refresh-change-plan-row')
    const checkSpecs = async () => {
      await expect(row).toHaveCount(1)
      await expect(row).toContainText('组件规格')
      await expect(row.locator('[data-label="原来"]')).toHaveText('SYN-M1')
      await expect(row.locator('[data-label="改为"]')).toHaveText('SYN-M2')
    }
    await checkSpecs()
    await expect(row.getByTestId('stock-prep-material-reason')).toHaveText('已有人工填写')
    const submit = plan.getByTestId('stock-prep-refresh-change-plan-confirm')
    const notice = page.getByTestId('stock-prep-refresh-notice')
    const confirmPath = '/change-plans/confirm'
    const keepPath = `/holds/${id}/keep`
    const writes = () => log.calls.filter(call => call.method !== 'GET').map(({ method, path }) => [method, path])
    await expect(submit).toBeDisabled()
    await plan.getByTestId('stock-prep-refresh-change-plan-ack').locator('input').check()
    await plan.getByTestId('stock-prep-refresh-change-plan-typed-project-no').fill(SYN_PROJECT_A)
    const [refused] = await Promise.all([waitFor('POST', confirmPath), submit.click()])
    expect(refused.status()).toBe(409)
    expect((await refused.json()).error).toMatchObject({
      code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED', details: { reason: 'protected_spec_change', partial: false },
    })
    expect(refused.request().postDataJSON()).toMatchObject({ confirmProjectNo: SYN_PROJECT_A, holdIds: [id] })
    const error = page.getByTestId('stock-prep-refresh-change-plan-error')
    await expect(error).toContainText('有采购或仓库完成标记')
    await expect(error).toContainText('原规格保留在原行')
    await expect(error).toContainText('可继续核对规格变化或暂缓')
    await expect(error).not.toContainText('已写入')
    await expect(page.getByTestId('stock-prep-refresh-preview-again')).toHaveCount(0)
    await expect(plan.getByTestId('stock-prep-manual-review-guide')).toHaveCount(0)
    await expect(plan.getByTestId('stock-prep-selected-dispatch-open')).toHaveCount(0)
    await expect(notice).toHaveCount(0)
    await checkSpecs()
    expect(writes()).toEqual([['POST', path + confirmPath]])

    const defer = plan.getByTestId('stock-prep-refresh-defer-record')
    await expect(defer).toBeEnabled()
    const [deferred] = await Promise.all([waitFor('POST', keepPath), defer.click()])
    expect(deferred.ok()).toBe(true)
    expect(deferred.request().postDataJSON()).toEqual({
      tenantId: SYN_TENANT_ID, confirmProjectNo: SYN_PROJECT_A, holdFingerprint: fingerprint,
    })
    expect((await deferred.json()).data).toEqual({ kept: true, holdId: id })
    await expect(notice).toContainText('已列入暂缓清单')

    const [reread] = await Promise.all([waitFor('GET', '/holds'), page.getByTestId('stock-prep-refresh-holds').click()])
    const current = (await reread.json()).data
    expect(current.refresh.status).toBe('pending_confirmation')
    expect(current.page.holds).toHaveLength(1)
    expect(current.page.holds[0]).toMatchObject({ id, fingerprint, status: 'open', previouslyKept: true })
    await expect(defer).toBeDisabled()
    await checkSpecs()
    await expect(page.getByTestId('stock-prep-refresh-preview-again')).toHaveCount(0)
    expect(writes()).toEqual([['POST', path + confirmPath], ['POST', path + keepPath]])
    expectNoUnmockedRoutes(log)
  })

  const protectedReopenCases = [
    { title: 'RA-36 新试算撤去同批旧确认，可从项目备料返回核对并暂缓', protectedReopen: true, inspectBatch: false },
    { title: 'RA-44 名称与规格确认后遇完工保护，整项重新待确认且可暂缓', protectedReopen: 'name-and-spec', inspectBatch: false },
    { title: 'RA-45 试算触发完工保护后，已展开的原批次自动补上确认失效记录', protectedReopen: 'name-and-spec', inspectBatch: true },
  ] as const
  for (const { title, protectedReopen, inspectBatch } of protectedReopenCases) test(title, async ({ page }) => {
    const queuePath = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh`
    const waitFor = (method: string, path: string) => page.waitForResponse(response =>
      response.request().method() === method && new URL(response.url()).pathname === path && response.ok(),
    )
    const [initial, log] = await Promise.all([
      waitFor('GET', queuePath + '/holds'), openStockPrepHarness(page, {
        actor: 'puller', scenario: 'governedSpecOnly', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
        routes: { reopenProtectedSpecOnPreview: protectedReopen, archivedProtectedSpecReview: inspectBatch },
      }),
    ])
    const [{ id, fingerprint }] = (await initial.json()).data.page.holds
    const proposal = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const comparison = proposal.getByTestId('stock-prep-refresh-change-plan-records')
    const confirmPath = queuePath + '/change-plans/confirm'
    const keepPath = queuePath + `/holds/${id}/keep`
    const jobsPath = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const postPaths = () => log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])

    const name = protectedReopen === 'name-and-spec' ? { before: 'SYN-NAME-05', after: 'SYN-NAME-05A' } : null
    const checkChanges = async () => {
      await expect(comparison.locator('[data-label="原来"]')).toHaveText(name ? ['SYN-M1', name.before] : ['SYN-M1'])
      await expect(comparison.locator('[data-label="改为"]')).toHaveText(name ? ['SYN-M2', name.after] : ['SYN-M2'])
    }
    await checkChanges()
    await proposal.getByTestId('stock-prep-refresh-change-plan-ack').locator('input').check()
    await proposal.getByTestId('stock-prep-refresh-change-plan-typed-project-no').fill(SYN_PROJECT_A)
    const [confirmation, confirmedHolds] = await Promise.all([
      waitFor('POST', confirmPath), waitFor('GET', queuePath + '/holds'),
      proposal.getByTestId('stock-prep-refresh-change-plan-confirm').click(),
    ])
    expect(confirmation.status()).toBe(201)
    expect((await confirmedHolds.json()).data).toMatchObject({ refresh: { status: 'confirmed_pending_execution' }, page: { holds: [] } })
    await expect(page.getByTestId('stock-prep-refresh-preview-again')).toContainText('必须重新试算')
    expect(postPaths()).toEqual([['POST', confirmPath]])

    await page.getByTestId('stock-prep-refresh-go-preview').click()
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const received = page.getByTestId('stock-prep-received-lines').locator('tbody tr')
    const protection = page.getByTestId('stock-prep-protected-spec-review')
    const originalCells = ['SYN-PART-0001', 'SYN-NAME-05A', 'SYN-M2', '5', '件', 'SYN-PART-0002', '示例垫片', 'SYN-M2', '6', '片']
    if (inspectBatch) {
      await page.getByTestId('stock-prep-project-batches-open').click()
      await picker.selectOption({ label: '第 3 批' })
      await page.getByTestId('stock-prep-received-lines-load').click()
      await expect(received.getByRole('cell')).toHaveText(originalCells)
      await expect(protection).toHaveCount(0)
      expect(log.count('GET', '/syn-batch-0003/received-lines')).toBe(1)
    }
    const verdict = page.getByTestId('stock-prep-project-sync-verdict')
    await expect(verdict).toHaveCount(0)
    const run = page.getByTestId('stock-prep-project-sync-run')
    if (inspectBatch) {
      await run.click()
      await expect(page.getByTestId('stock-prep-project-sync-target-prompt')).toHaveAttribute('data-prompt', 'repull')
    }
    const [completedJob] = await Promise.all([
      waitFor('GET', jobsPath),
      (inspectBatch ? page.getByTestId('stock-prep-project-sync-target-prompt-confirm') : run).click(),
    ])
    expect((await completedJob.json()).data.result).toMatchObject({
      status: 'suspended', dryRunToken: null,
      refreshHold: { held: true, holdCount: 1, reopenedReason: 'protected_spec_change' },
    })
    await expect(verdict).toHaveAttribute('data-verdict', 'suspended')
    await expect(verdict).toContainText('旧确认已失效')
    await expect(verdict).toContainText('原规格保留在原行')
    await expect(verdict).toContainText('本批已回到待确认，可重新核对或暂缓')
    expect(postPaths()).toEqual([['POST', confirmPath], ['POST', jobsPath]])
    if (inspectBatch) {
      await expect(protection).toContainText('原规格受保护。本次确认未写入')
      await expect(picker).toHaveValue('syn-batch-0003')
      await expect(received.getByRole('cell')).toHaveText(originalCells)
      await expect(received.last()).toBeVisible()
      await expect(protection).toBeVisible()
      await expect(protection.locator('time')).toHaveCount(2)
      await expect(protection.locator('time').last()).toHaveAttribute('datetime', '2026-12-20T03:02:00.000Z')
      await expect(page.getByTestId('stock-prep-applied-paired-review')).toHaveCount(0)
      expect(log.count('GET', '/dispatch-history')).toBe(0)
      await page.getByTestId('stock-prep-dispatch-history-load').click()
      await expect(page.getByText('本批次暂无已下发记录。', { exact: true })).toBeVisible()
      await expect(protection).toBeVisible()
      expect(log.count('GET', '/syn-batch-0003/received-lines')).toBe(2)
      expect(log.count('POST', '/apply')).toBe(0)
      expectNoUnmockedRoutes(log)
      return
    }

    const [reopened, currentPlan] = await Promise.all([
      waitFor('GET', queuePath + '/holds'), waitFor('GET', queuePath + '/change-plans/current'),
      page.getByTestId('stock-prep-project-sync-open-refresh-queue').click(),
    ])
    expect((await reopened.json()).data).toMatchObject({ refresh: { status: 'pending_confirmation' }, page: { holds: [{
      id, fingerprint, status: 'open', previouslyKept: false,
      contentChanges: [{ fields: { componentSpec: { before: 'SYN-M1', after: 'SYN-M2' }, ...(name ? { componentName: name } : {}) },
        humanColumnsPresent: { procurementDone: true } }],
    }] } })
    expect((await currentPlan.json()).data).toMatchObject({ current: { confirmed: null }, proposal: { holdIds: [id] } })
    await expect(page.getByTestId('stock-prep-refresh-project')).toHaveText(SYN_PROJECT_A)
    await checkChanges()
    await expect(page.getByTestId('stock-prep-refresh-preview-again')).toHaveCount(0)
    const defer = proposal.getByTestId('stock-prep-refresh-defer-record')
    await expect(defer).toBeEnabled()
    const [deferred] = await Promise.all([waitFor('POST', keepPath), defer.click()])
    expect((await deferred.json()).data).toEqual({ kept: true, holdId: id })
    await expect(page.getByTestId('stock-prep-refresh-notice')).toContainText('已列入暂缓清单')
    const [current] = await Promise.all([
      waitFor('GET', queuePath + '/holds'), page.getByTestId('stock-prep-refresh-holds').click(),
    ])
    expect((await current.json()).data).toMatchObject({ refresh: { status: 'pending_confirmation' }, page: { holds: [{
      id, status: 'open', previouslyKept: true,
    }] } })
    expect(postPaths()).toEqual([['POST', confirmPath], ['POST', jobsPath], ['POST', keepPath]])
    expectNoUnmockedRoutes(log)
  })

  for (const { title, archived, nextBatch, restore } of [
    { title: 'RA-46 两项普通规格变更确认后，原批次无法核实时原行完工会阻止重新试算', archived: false },
    { title: 'RA-47 原批次核实后，一行完工使同批两项规格变更一起回到待确认', archived: true },
    { title: 'RA-48 整单退回后暂缓一项，下批只对变化项提示重新核对', archived: true, nextBatch: true },
    { title: 'RA-49 下批恢复已完工项的原型号，只确认剩余一项并保留旧批次记录', archived: true, restore: true },
    { title: 'RA-50 下批归档重试成功后，打开的批次选择器出现新批次并保留旧批次', archived: true, restore: 'retry-archive' as const },
  ]) test(title, async ({ page }) => {
    const queuePath = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh`
    const jobsPath = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const waitFor = (method: string, path: string) => page.waitForResponse(response =>
      response.request().method() === method && new URL(response.url()).pathname === path && response.ok(),
    )
    let originalRowCompleted = false
    const [initial, log] = await Promise.all([
      waitFor('GET', queuePath + '/holds'), openStockPrepHarness(page, {
        actor: 'puller', scenario: 'governedSpecOnly', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
        routes: { completedOriginalSpecRow: () => originalRowCompleted, archivedProtectedSpecReview: archived,
          changeProtectedSpecOnNextPreview: nextBatch, restoreProtectedSpecOnNextPreview: restore },
      }),
    ])
    const { holds } = (await initial.json()).data.page
    expect(holds).toHaveLength(2)
    const holdIds = holds.map((hold: { id: string }) => hold.id).sort()
    const proposal = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const rows = proposal.getByTestId('stock-prep-refresh-change-plan-row')
    await expect(rows).toHaveCount(2)
    await expect(rows.locator('[data-label="原来"]')).toHaveText(['SYN-M1', 'SYN-M1'])
    await expect(rows.locator('[data-label="改为"]')).toHaveText(['SYN-M2', 'SYN-M2'])
    await proposal.getByTestId('stock-prep-refresh-change-plan-ack').locator('input').check()
    await proposal.getByTestId('stock-prep-refresh-change-plan-typed-project-no').fill(SYN_PROJECT_A)
    const confirmPath = queuePath + '/change-plans/confirm'
    const [confirmation] = await Promise.all([
      waitFor('POST', confirmPath), proposal.getByTestId('stock-prep-refresh-change-plan-confirm').click(),
    ])
    expect(confirmation.status()).toBe(201)
    expect(confirmation.request().postDataJSON()).toMatchObject({ holdIds })
    const confirmedPlan = (await confirmation.json()).data
    expect(confirmedPlan).toMatchObject({ recordCount: 2, holdCount: 2, state: 'confirmed_pending_execution' })
    await expect(page.getByTestId('stock-prep-refresh-preview-again')).toContainText('必须重新试算')

    originalRowCompleted = true
    await page.getByTestId('stock-prep-refresh-go-preview').click()
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
    const run = page.getByTestId('stock-prep-project-sync-run')
    const verdict = page.getByTestId('stock-prep-project-sync-verdict')
    if (archived) {
      const picker = page.getByTestId('stock-prep-project-batches-select')
      const received = page.getByTestId('stock-prep-received-lines').locator('tbody tr')
      const reviews = page.getByTestId('stock-prep-protected-spec-review')
      await page.getByTestId('stock-prep-project-batches-open').click()
      await picker.selectOption({ label: '第 3 批' })
      await page.getByTestId('stock-prep-received-lines-load').click()
      await expect(received).toHaveCount(2)
      const originalCells = await received.getByRole('cell').allTextContents()
      await expect(reviews).toHaveCount(0)
      await run.click()
      const [completedJob] = await Promise.all([
        waitFor('GET', jobsPath), page.getByTestId('stock-prep-project-sync-target-prompt-confirm').click(),
      ])
      expect((await completedJob.json()).data.result).toMatchObject({
        status: 'suspended', canApply: false, dryRunToken: null,
        refreshHold: { held: true, holdCount: 2, reopenedReason: 'protected_spec_change' },
      })
      await expect(verdict).toHaveAttribute('data-verdict', 'suspended')
      await expect(page.getByTestId('stock-prep-protected-spec-plan')).toContainText('两项规格变更均退回待确认')
      await expect(reviews).toHaveCount(2)
      await expect(picker).toHaveValue('syn-batch-0003')
      await expect(received.getByRole('cell')).toHaveText(originalCells)
      expect(log.count('GET', '/syn-batch-0003/received-lines')).toBe(2)
      const [reopened, current] = await Promise.all([
        waitFor('GET', queuePath + '/holds'), waitFor('GET', queuePath + '/change-plans/current'),
        page.getByTestId('stock-prep-project-sync-open-refresh-queue').click(),
      ])
      const replacements = (await reopened.json()).data.page.holds
      expect(replacements).toMatchObject(holds.map((hold: { fingerprint: string; contentChanges: { recordId: string }[] }) => ({
        status: 'open', fingerprint: hold.fingerprint, contentChanges: [{ recordId: hold.contentChanges[0].recordId }],
      })))
      const ids = replacements.map((hold: { id: string }) => hold.id).sort()
      expect(ids.every((id: string) => !holdIds.includes(id))).toBe(true)
      expect((await current.json()).data).toMatchObject({
        refresh: { status: 'pending_confirmation' }, current: { confirmed: null }, proposal: { holdIds: ids },
      })
      await expect(rows.locator('[data-label="原来"]')).toHaveText(['SYN-M1', 'SYN-M1'])
      await expect(rows.locator('[data-label="改为"]')).toHaveText(['SYN-M2', 'SYN-M2'])
      if (nextBatch || restore) {
        const [previous, unchanged] = replacements
        const keepPath = queuePath + `/holds/${previous.id}/keep`
        await Promise.all([waitFor('POST', keepPath), rows.first().getByTestId('stock-prep-refresh-defer-record').click()])
        await expect(rows.first().getByTestId('stock-prep-refresh-defer-record')).toHaveText('已暂缓')
        await clickStockPrepTab(page, 'project-board')
        const batches = page.getByTestId('stock-prep-project-batches-open')
        const loadReceived = page.getByTestId('stock-prep-received-lines-load')
        if (restore === 'retry-archive') {
          if (await batches.getAttribute('aria-expanded') !== 'true') await batches.click()
          await picker.selectOption({ label: '第 3 批' })
          await loadReceived.click()
          await expect(received.getByRole('cell')).toHaveText(originalCells)
        }
        const receivedReadsBeforeArchive = log.count('GET', '/received-lines')
        await run.click()
        const [nextJob] = await Promise.all([waitFor('GET', jobsPath), page.getByTestId('stock-prep-project-sync-target-prompt-confirm').click()])
        const nextResult = (await nextJob.json()).data.result
        expect(nextResult).toMatchObject({ status: 'suspended', dryRunToken: null, refreshHold: { holdCount: restore ? 1 : 2 } })
        expect(nextResult.refreshHold.reopenedReason).toBeUndefined()
        if (restore === 'retry-archive') {
          const archiveNotice = page.getByTestId('stock-prep-project-sync-received-archive')
          expect(nextResult.receivedArchive).toBe('unavailable')
          await expect(archiveNotice).toHaveAttribute('data-archive-status', 'unavailable')
          await expect(archiveNotice).toHaveText('原始接收归档暂不可用，待确认项仍可处理。')
          await expect(verdict).toHaveAttribute('data-verdict', 'suspended')
          await expect(page.getByTestId('stock-prep-project-sync-open-refresh-queue')).toBeVisible()
          const newBatch = picker.locator('option[value="syn-batch-0004"]')
          const expectOriginalBatch = async () => {
            await expect(batches).toHaveAttribute('aria-expanded', 'true')
            await expect(picker).toBeVisible()
            await expect(picker).toHaveValue('syn-batch-0003')
            await expect(received.first()).toBeVisible()
            await expect(received.getByRole('cell')).toHaveText(originalCells)
          }
          await expectOriginalBatch()
          await expect(newBatch).toHaveCount(0)
          const batchListPath = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/snapshot-batches`
          let releaseBatchList!: () => void
          const batchListPaused = new Promise<void>(resolve => { releaseBatchList = resolve })
          const isBatchList = (url: URL) => url.pathname === batchListPath && url.search === '?page=0'
          await routeStockPrepApi(page, isBatchList, async route => {
            await batchListPaused
            await route.fallback()
          }, { times: 1 })
          try {
            await run.click()
            const [retriedJob] = await Promise.all([
              waitFor('GET', jobsPath), page.getByTestId('stock-prep-project-sync-target-prompt-confirm').click(),
              page.waitForRequest(request => request.method() === 'GET' && isBatchList(new URL(request.url())), { timeout: 5_000 }),
            ])
            expect((await retriedJob.json()).data.result).toMatchObject({
              status: 'suspended', canApply: false, dryRunToken: null, receivedArchive: 'available', refreshHold: nextResult.refreshHold,
            })
            await expect(verdict).toHaveAttribute('data-verdict', 'suspended')
            await expect(archiveNotice).toHaveAttribute('data-archive-status', 'available')
            await expect(archiveNotice).toHaveText('原始接收已归档，可按批次查看。')
            await expectOriginalBatch()
            await expect(newBatch).toHaveCount(0)
          } finally {
            releaseBatchList()
          }
          await expect(newBatch).toHaveText('第 4 批')
          await expectOriginalBatch()
          expect(log.count('GET', '/received-lines')).toBe(receivedReadsBeforeArchive)
        } else {
          expect(nextResult).not.toHaveProperty('receivedArchive')
          await expect(page.getByTestId('stock-prep-project-sync-received-archive')).toHaveCount(0)
        }
        const [newHolds] = await Promise.all([
          waitFor('GET', queuePath + '/holds'), page.getByTestId('stock-prep-project-sync-open-refresh-queue').click(),
        ])
        const currentHolds = (await newHolds.json()).data.page.holds
        if (restore) {
          expect(currentHolds).toEqual([unchanged])
          await expect(rows).toHaveCount(1)
          await expect(rows.locator('[data-label="改为"]')).toHaveText('SYN-M2')
          await expect(rows.getByTestId('stock-prep-refresh-review-after-deferral')).toHaveCount(0)
        } else {
          const [changed, carried] = currentHolds
          expect(changed.id).not.toBe(previous.id)
          expect(changed).toMatchObject({ previouslyKept: false, reviewAfterDeferral: true, contentChanges: [{
            recordId: previous.contentChanges[0].recordId, fields: { componentSpec: { before: 'SYN-M1', after: 'SYN-M3' } },
          }] })
          expect(carried).toEqual(unchanged)
          await expect(rows.locator('[data-label="改为"]')).toHaveText(['SYN-M3', 'SYN-M2'])
          await expect(rows.first().getByTestId('stock-prep-refresh-review-after-deferral')).toContainText('请重新核对')
          await expect(rows.last().getByTestId('stock-prep-refresh-review-after-deferral')).toHaveCount(0)
        }

        await clickStockPrepTab(page, 'project-board')
        if (await batches.getAttribute('aria-expanded') !== 'true') await batches.click()
        await picker.selectOption({ label: '第 3 批' })
        await loadReceived.click()
        await expect(received.getByRole('cell')).toHaveText(originalCells)
        await expect(reviews.first().getByTestId('stock-prep-protected-spec-deferred')).toHaveCount(1)
        await expect(reviews.last().getByTestId('stock-prep-protected-spec-deferred')).toHaveCount(0)
        await picker.selectOption({ label: '第 4 批' })
        await loadReceived.click()
        await expect(received.nth(0)).toContainText(restore ? 'SYN-M1' : 'SYN-M3')
        await expect(received.nth(1)).toContainText('SYN-M2')
        await expect(reviews).toHaveCount(0)
        await page.getByTestId('stock-prep-dispatch-history-load').click()
        await expect(page.getByText('本批次暂无已下发记录。', { exact: true })).toBeVisible()
        const expectedWrites = [confirmPath, jobsPath, keepPath, jobsPath]
        if (restore === 'retry-archive') expectedWrites.push(jobsPath)
        if (restore) {
          await clickStockPrepTab(page, 'refresh-queue')
          await expect(rows).toHaveCount(1)
          await proposal.getByTestId('stock-prep-refresh-change-plan-ack').locator('input').check()
          await proposal.getByTestId('stock-prep-refresh-change-plan-typed-project-no').fill(SYN_PROJECT_A)
          const [confirmedRemaining] = await Promise.all([
            waitFor('POST', confirmPath), proposal.getByTestId('stock-prep-refresh-change-plan-confirm').click(),
          ])
          expect(confirmedRemaining.request().postDataJSON()).toMatchObject({ holdIds: [unchanged.id] })
          expect((await confirmedRemaining.json()).data).toMatchObject({ recordCount: 1, state: 'confirmed_pending_execution' })
          await expect(page.getByTestId('stock-prep-refresh-preview-again')).toContainText('必须重新试算')
          expectedWrites.push(confirmPath)
        }
        expect(log.calls.filter(call => call.method !== 'GET').map(call => call.path)).toEqual(expectedWrites)
        expectNoUnmockedRoutes(log)
        return
      }
      expect(log.calls.filter(call => call.method !== 'GET').map(call => call.path)).toEqual([confirmPath, jobsPath])
      expectNoUnmockedRoutes(log)
      return
    }
    const [failedJob] = await Promise.all([waitFor('GET', jobsPath), run.click()])
    const { data: job } = await failedJob.json()
    expect(job).toMatchObject({ status: 'failed', error: {
      httpStatus: 409, code: 'STOCK_PREP_CHANGE_PLAN_NOT_ALLOWED', details: { reason: 'protected_spec_change', partial: false },
    } })
    expect(job).not.toHaveProperty('result')
    await expect(verdict).toHaveAttribute('data-verdict', 'blocked')
    const preview = page.locator('[data-testid="stock-prep-project-sync-step"][data-step="dry-run"]')
    await expect(preview).toHaveAttribute('data-status', 'fail')
    await expect(preview.getByTestId('stock-prep-project-sync-step-reason')).toHaveText('有物料已标记完成，本次试算已停止，原行未改动。')
    await expect(preview.getByTestId('stock-prep-project-sync-step-next')).toHaveText('请与备料负责人核对已确认的变更计划，以及采购或仓库的完成标记。')
    await expect(page.getByText(/旧确认已失效|本批已回到待确认/)).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-project-sync-target-prompt-confirm')).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-project-sync-open-refresh-queue')).toHaveCount(0)

    const [current] = await Promise.all([
      waitFor('GET', queuePath + '/change-plans/current'), clickStockPrepTab(page, 'refresh-queue'),
    ])
    expect((await current.json()).data).toMatchObject({
      refresh: { status: 'confirmed_pending_execution' },
      current: { confirmed: { id: confirmedPlan.changePlanId, status: 'confirmed' } },
      proposal: { holdIds: [] },
    })
    await expect(page.getByTestId('stock-prep-refresh-change-plan-confirmed')).toBeVisible()
    expect(log.calls.filter(call => call.method !== 'GET').map(({ method, path }) => [method, path])).toEqual([
      ['POST', confirmPath], ['POST', jobsPath],
    ])
    expectNoUnmockedRoutes(log)
  })

  test('RA-37 暂缓第二批后，第三批规格变化作为新待确认项重新核对', async ({ page }) => {
    const queuePath = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh`
    const jobsPath = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const waitFor = (method: string, path: string) => page.waitForResponse(response =>
      response.request().method() === method && new URL(response.url()).pathname === path && response.ok(),
    )
    const [secondBatch, log] = await Promise.all([
      waitFor('GET', queuePath + '/holds'), openStockPrepHarness(page, {
        actor: 'puller', scenario: 'governedSpecOnly', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
        routes: { changeProtectedSpecOnNextPreview: true },
      }),
    ])
    const { holdSetFingerprint: priorSet, page: { holds: [second] } } = (await secondBatch.json()).data
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const comparison = plan.getByTestId('stock-prep-refresh-change-plan-records')
    const defer = plan.getByTestId('stock-prep-refresh-defer-record')
    await expect(comparison.locator('[data-label="改为"]')).toHaveText('SYN-M2')
    const oldKeepPath = `${queuePath}/holds/${second.id}/keep`
    await Promise.all([waitFor('POST', oldKeepPath), defer.click()])
    const [kept] = await Promise.all([
      waitFor('GET', queuePath + '/holds'), page.getByTestId('stock-prep-refresh-holds').click(),
    ])
    expect((await kept.json()).data).toMatchObject({ refresh: { status: 'pending_confirmation' }, page: { holds: [{
      id: second.id, status: 'open', previouslyKept: true,
    }] } })
    await expect(defer).toBeDisabled()

    await clickStockPrepTab(page, 'project-board')
    const [job] = await Promise.all([waitFor('GET', jobsPath), page.getByTestId('stock-prep-project-sync-run').click()])
    const { result } = (await job.json()).data
    expect(result).toMatchObject({ status: 'suspended', dryRunToken: null, refreshHold: { holdCount: 1 } })
    expect(result.refreshHold.reopenedReason).toBeUndefined()
    const [thirdBatch, currentPlan] = await Promise.all([
      waitFor('GET', queuePath + '/holds'), waitFor('GET', queuePath + '/change-plans/current'),
      page.getByTestId('stock-prep-project-sync-open-refresh-queue').click(),
    ])
    const third = (await thirdBatch.json()).data
    const [changed] = third.page.holds
    expect(third.holdSetFingerprint).not.toBe(priorSet)
    expect(changed.id).not.toBe(second.id)
    expect(third.page.holds).toMatchObject([{ status: 'open', previouslyKept: false, reviewAfterDeferral: true }])
    expect((await currentPlan.json()).data).toMatchObject({ current: { confirmed: null }, proposal: { holdIds: [changed.id] } })
    await expect(comparison.locator('[data-label="原来"]')).toHaveText('SYN-M1')
    await expect(comparison.locator('[data-label="改为"]')).toHaveText('SYN-M3')
    await expect(comparison).not.toContainText('SYN-M2')
    await expect(plan.getByTestId('stock-prep-refresh-review-after-deferral')).toHaveText('与上次暂缓相比有变化，请重新核对。')
    await expect(defer).toHaveCount(1)
    await expect(defer).toBeEnabled()
    await expect(page.getByTestId('stock-prep-refresh-deferred-badge')).toHaveCount(0)
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]))
      .toEqual([['POST', oldKeepPath], ['POST', jobsPath]])
    expectNoUnmockedRoutes(log)
  })

  test('RA-09 整批减量被拒后，保留待核对项且不继续写入或归档', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedProtectedReduction', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
    })
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    await expect(plan.getByTestId('stock-prep-refresh-change-plan-records')).toContainText('-2')
    await plan.getByTestId('stock-prep-refresh-change-plan-ack').locator('input').check()
    await plan.getByTestId('stock-prep-refresh-change-plan-typed-project-no').fill(SYN_PROJECT_A)
    await plan.getByTestId('stock-prep-refresh-change-plan-confirm').click()

    const error = page.getByTestId('stock-prep-refresh-change-plan-error')
    await expect(error).toContainText(/减量|减少/)
    await expect(error).toContainText(/复核|核对/)
    await expect(plan.getByTestId('stock-prep-refresh-change-plan-records')).toContainText('-2')
    await expect(page.getByTestId('stock-prep-refresh-preview-again')).toHaveCount(0)
    expect(log.count('POST', '/refresh/change-plans/confirm')).toBe(1)
    expect(log.count('POST', '/apply')).toBe(0)
    expect(log.count('POST', '/mvp-persist')).toBe(0)
    expectNoUnmockedRoutes(log)
  })

  test('RA-25 混合型号需求降到 5 件，先看减量证据再核对型号', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedMixedReduction', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
    })
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const summary = plan.getByTestId('stock-prep-selected-reduction-summary')
    await expect(summary).toContainText('原需求（第 1 批） · 核对基准 6 件 · 需减 1 件，当前证据最多可减 0 件')
    await expect(summary.getByText('受保护 4 件 · 完成情况待核对 2 件 · 待人工复核')).toBeVisible()
    await expect(plan.getByTestId('stock-prep-refresh-change-plan-records')).toContainText('原行差 +1')
    await expect(plan.getByTestId('stock-prep-selected-dispatch')).toHaveCount(0)
    await plan.getByTestId('stock-prep-selected-dispatch-open').click()

    const panel = plan.getByTestId('stock-prep-selected-dispatch')
    await expect(panel.getByTestId('stock-prep-selected-reduction-intake')).toHaveText('本批 PLM 接收型号 SYN-M2，共 5 件。')
    const detail = panel.getByTestId('stock-prep-selected-reduction')
    await expect(detail.locator('caption')).toHaveText('原需求（第 1 批） · 需减 1 件，最多可减 0 件')
    const protectedModel = detail.getByRole('row').filter({ hasText: 'SYN-M1' })
    const unverifiedModel = detail.getByRole('row').filter({ hasText: 'SYN-M2' })
    await expect(protectedModel.getByRole('cell')).toHaveText(['4', '4', '0', '0'])
    await expect(protectedModel.getByTestId('stock-prep-reduction-execution-signals')).toHaveCount(0)
    await expect(unverifiedModel.getByRole('cell')).toHaveText(['2', '0', '2', '0'])
    const signals = unverifiedModel.getByRole('rowheader').getByTestId('stock-prep-reduction-execution-signals')
    await expect(signals).toBeVisible()
    await expect(signals).toHaveText('已填发料确认日期、实际到货日期，可能已有执行。请核实未执行数量，本项需求暂不可减。')
    const gap = panel.getByTestId('stock-prep-selected-reduction-gap')
    await expect(gap).toContainText('仍需核对如何减 1 件')
    await expect(gap).toContainText('SYN-M2')
    await expect(gap).not.toContainText('SYN-M1')
    await expect(panel.getByTestId('stock-prep-selected-reduction-next-step')).toHaveText(
      /^原记录及现有完成标记继续有效。\s*请向对应岗位核实未执行数量，核实前可保留为待确认。$/,
    )
    const choice = panel.getByTestId('stock-prep-selected-dispatch-choice')
    const independent = '另建独立需求 · 新增 5'
    await expect(choice.locator('option').filter({ hasText: '数量减少，需复核' })).toHaveJSProperty('disabled', true)
    await expect(panel.getByRole('button', { name: /减量/ })).toHaveCount(0)
    await expect(choice.locator('option').filter({ hasText: independent })).toHaveJSProperty('disabled', false)
    const submit = panel.getByTestId('stock-prep-selected-dispatch-submit')
    await expect(submit).toBeDisabled()

    await choice.selectOption({ label: independent })
    await expect(panel.getByTestId('stock-prep-selected-dispatch-basis'))
      .toHaveText('原需求继续保留，独立需求会新增 5 件。原需求的减量仍待核对。')
    await expect(submit).toBeDisabled()
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-84 逐行核对减量并保留原型号，预检通过后仍待确认且未执行扣减', async ({ page }) => {
    const root = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A + '/refresh'
    const path = root + '/change-plans/preflight-reduction'
    const waitFor = (method: string, endpoint: string) => page.waitForResponse(response =>
      response.request().method() === method && new URL(response.url()).pathname === endpoint, { timeout: 10_000 })
    const [current, holds, log] = await Promise.all([
      waitFor('GET', root + '/change-plans/current'), waitFor('GET', root + '/holds'),
      openStockPrepHarness(page, {
        actor: 'puller', scenario: 'governedMixedReduction', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
        routes: { reductionPreflight: true },
      }),
    ])
    const { proposal, refresh, selectedDispatch } = (await current.json()).data
    const { readReceipt } = (await holds.json()).data
    const candidate = selectedDispatch.holds[0].candidates[0]
    const fingerprint = candidate.reduction.preflight.fingerprint
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const summary = plan.getByTestId('stock-prep-selected-reduction-summary')
    await expect(summary).toContainText('核对基准 6 件 · 需减 1 件，当前证据最多可减 1 件')
    const openReview = plan.getByTestId('stock-prep-selected-dispatch-open')
    await openReview.click()
    const panel = plan.getByTestId('stock-prep-selected-dispatch')
    await expect(panel.getByTestId('stock-prep-selected-dispatch-submit')).toHaveCount(0)
    await panel.getByTestId('stock-prep-reduction-edit').click()
    const form = panel.getByTestId('stock-prep-reduction-form')
    const amounts = form.getByTestId('stock-prep-reduction-amount')
    const keep = form.getByTestId('stock-prep-reduction-keep')
    const project = form.getByTestId('stock-prep-reduction-project')
    const submit = form.getByTestId('stock-prep-selected-reduction-preflight')
    await expect(amounts).toHaveCount(2)
    await expect(form).toContainText('SYN-M1 · syn-record-0001 · 版本 3 · 现有 4 件 · 最多可减 1 件')
    await expect(form).toContainText('SYN-M2 · syn-record-0003 · 版本 1 · 现有 2 件 · 最多可减 0 件')
    await expect(submit).toBeDisabled()
    await amounts.first().fill('1')
    await amounts.last().fill('0')
    await expect(form.getByTestId('stock-prep-reduction-total')).toHaveText('已填合计 1 / 需减 1 件')
    await project.fill(SYN_PROJECT_A)
    await expect(submit).toBeDisabled()
    await project.fill(SYN_PROJECT_B)
    await keep.check()
    await expect(submit).toBeDisabled()
    await project.fill(SYN_PROJECT_A)
    await amounts.first().fill('0')
    await amounts.last().fill('1')
    await expect(submit).toBeDisabled()
    await amounts.last().fill('')
    await amounts.first().fill('1')
    await expect(submit).toBeDisabled()
    await amounts.last().fill('0')
    await expect(submit).toBeEnabled()
    const mutations = () => log.calls.filter(call => call.method !== 'GET')
    expect(mutations()).toEqual([])

    const [response] = await Promise.all([waitFor('POST', path), submit.click()])
    const allocations = [
      { recordId: 'syn-record-0001', recordVersion: 3, reduceBy: 1 },
      { recordId: 'syn-record-0003', recordVersion: 1, reduceBy: 0 },
    ]
    expect(response.request().postDataJSON()).toEqual({
      tenantId: SYN_TENANT_ID, confirmProjectNo: SYN_PROJECT_A, holdIds: proposal.holdIds, deferredHoldIds: [],
      holdSetFingerprint: proposal.holdSetFingerprint, planFingerprint: proposal.planFingerprint,
      sourceContentDigest: proposal.sourceContentDigest, decisionVersion: refresh.decisionVersion, readReceipt: readReceipt.id,
      disposition: { mode: 'reduce', holdId: proposal.holdIds[0], comparisonSelection: candidate.selection,
        treatment: 'keep', fingerprint, allocations },
    })
    expect(response.ok()).toBe(true)
    expect((await response.json()).data).toEqual({
      status: 'verified', canApply: false, holdId: proposal.holdIds[0], demandId: candidate.selection.demandId, fingerprint,
      requestedReduction: 1, allocations,
    })
    const verified = form.getByTestId('stock-prep-reduction-verified')
    await expect(verified).toHaveText('仅本次核对通过，未更改备料数量。此处不能执行扣减。')
    await expect(submit).toBeDisabled()
    await amounts.first().fill('0')
    await expect(verified).toHaveCount(0)
    await expect(submit).toBeDisabled()
    await panel.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(panel).toHaveCount(0)
    await expect(openReview).toBeEnabled()
    await expect(summary).toContainText('核对基准 6 件 · 需减 1 件')
    await expect(page.getByTestId('stock-prep-refresh-preview-again')).toHaveCount(0)
    expect(mutations().map(({ method, path, search }) => ({ method, path, search }))).toEqual([{ method: 'POST', path, search: '' }])
    expectNoUnmockedRoutes(log)
  })

  for (const outcome of ['normal', 'lost', 'new-session'] as const) {
    const lost = outcome !== 'normal'
    test(outcome === 'new-session' ? 'RA-88 扣减断线后关闭原会话，在全新会话按本人及操作编号找回，不再提交'
      : lost ? 'RA-86 扣减响应丢失后只核对回执，原操作仅提交一次，再按项目查看扣减明细'
        : 'RA-85 开启扣减后先核对逐行结果，再单独确认一次并刷新待办', async ({ page, browser, baseURL }) => {
      const log = await openStockPrepHarness(page, {
        actor: 'puller', scenario: 'governedMixedReduction', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
        routes: { reductionPreflight: true },
      })
      const root = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A + '/refresh/change-plans/'
      const allocations = [
        { recordId: 'syn-record-0001', recordVersion: 3, reduceBy: 1 },
        { recordId: 'syn-record-0003', recordVersion: 1, reduceBy: 0 },
      ]
      let checked: Record<string, unknown> | undefined
      let applied = 0
      let recovered = 0
      let historyReads = 0
      let submitted: Record<string, unknown> | undefined
      let operationId = ''
      const versioned = [
        { ...allocations[0], afterQuantity: 3, afterVersion: 4 },
        { ...allocations[1], afterQuantity: 2, afterVersion: 1 },
      ]
      const stored = () => ({
        registeredTarget: { projectNo: SYN_PROJECT_A, sheetId: 'syn-sheet', registrationId: 'syn-registration' },
        page: { index: 0, next: null }, rows: [{
          operationId, committedAt: '2026-12-21T10:10:10.000Z', snapshotBatchId: 'syn-batch', snapshotVersion: 4,
          snapshotLineId: 'syn-line', designUnit: '件', beforeQuantity: 6, requestedReduction: 1, afterQuantity: 5,
          allocations: versioned.map((row, i) => ({ ...row, model: i ? 'SYN-M2' : 'SYN-M1', beforeQuantity: i ? 2 : 4 })),
        }],
      })
      await routeStockPrepApi(page, url => url.pathname === '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A + '/refresh/reductions' && !!url.search, async route => {
        historyReads++
        expect(route.request().method()).toBe('GET')
        expect(new URL(route.request().url()).searchParams.get('page')).toBe('0')
        await route.fulfill({ json: { ok: true, data: stored() } })
      })
      await routeStockPrepApi(page, url => url.pathname === root + 'preflight-reduction' && !url.search, async route => {
        const body = route.request().postDataJSON()
        checked = body
        const { holdId, fingerprint, comparisonSelection } = body.disposition
        expect(body.disposition.allocations).toEqual(allocations)
        await route.fulfill({ json: { ok: true, data: {
          status: 'verified', canApply: false, applyEnabled: true, holdId, demandId: comparisonSelection.demandId,
          fingerprint, requestedReduction: 1, allocations,
        } } })
      })
      await routeStockPrepApi(page, url => url.pathname === root + 'apply-reduction' && !url.search, async route => {
        applied++
        const body = route.request().postDataJSON()
        expect(body).toEqual({ ...checked, operationId: expect.stringMatching(/^[a-f0-9-]{36}$/), confirmReduction: true })
        submitted = body
        operationId = body.operationId
        if (lost) return route.abort('connectionreset')
        const { holdId, comparisonSelection } = body.disposition
        await route.fulfill({ json: { ok: true, data: {
          state: 'selection_applied', decisionVersion: body.decisionVersion + 1, selectedHoldIds: [holdId], deferredHoldIds: [],
          receipt: { holdId, mode: 'reduce', demandId: comparisonSelection.demandId, requestedReduction: 1,
            operationId, replayed: false, allocations: versioned },
        } } })
      })
      await routeStockPrepApi(page, url => url.pathname === root + 'recover-reduction' && !url.search, async route => {
        recovered++
        const body = route.request().postDataJSON()
        expect(body).toEqual(submitted)
        if (recovered === 1) return route.fulfill({ status: 409, json: {
          ok: false, error: { code: 'STOCK_PREP_REDUCTION_RECEIPT_UNVERIFIED' },
        } })
        const { holdId, comparisonSelection } = body.disposition
        await route.fulfill({ json: { ok: true, data: {
          state: 'selection_applied', decisionVersion: body.decisionVersion + 1, selectedHoldIds: [holdId], deferredHoldIds: [],
          receipt: { holdId, mode: 'reduce', demandId: comparisonSelection.demandId, requestedReduction: 1,
            operationId, replayed: true, allocations: versioned },
        } } })
      })
      await page.getByTestId('stock-prep-selected-dispatch-open').click()
      await page.getByTestId('stock-prep-reduction-edit').click()
      const form = page.getByTestId('stock-prep-reduction-form')
      const amounts = form.getByTestId('stock-prep-reduction-amount')
      await amounts.first().fill('1')
      await amounts.last().fill('0')
      await form.getByTestId('stock-prep-reduction-keep').check()
      await form.getByTestId('stock-prep-reduction-project').fill(SYN_PROJECT_A)
      const apply = form.getByTestId('stock-prep-selected-reduction-apply')
      await expect(apply).toHaveCount(0)
      await form.getByTestId('stock-prep-selected-reduction-preflight').click()
      await expect(apply).toBeDisabled()
      await expect(form).toContainText('4 → 3 件')
      await expect(form).toContainText('2 → 2 件')
      await form.getByTestId('stock-prep-reduction-confirm').check()
      expect(applied).toBe(0)
      const reread = page.waitForResponse(response => response.request().method() === 'GET'
        && new URL(response.url()).pathname.endsWith('/refresh/holds'))
      await apply.click()
      await reread
      const notice = page.getByTestId('stock-prep-refresh-notice')
      const verify = page.getByTestId('stock-prep-reduction-recover')
      if (outcome === 'new-session') {
        await expect(page.getByTestId('stock-prep-reduction-recovery')).toContainText(operationId)
        expectNoUnmockedRoutes(log)
        await page.close()
        const fresh = await browser.newPage({ baseURL })
        try {
          const nextLog = await openStockPrepHarness(fresh, {
            actor: 'puller', scenario: 'governedMixedReduction', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
          })
          const requests: Record<string, unknown>[] = []
          const unknown = '11111111-1111-4111-8111-222222222222'
          await routeStockPrepApi(fresh, url => url.pathname === root + 'recover-my-reductions' && !url.search, async route => {
            expect(route.request().method()).toBe('POST')
            expect(new URL(route.request().url()).search).toBe('')
            const body = route.request().postDataJSON()
            requests.push(body)
            expect(Object.keys(body).every(key => ['page', 'tenantId', 'operationId'].includes(key))).toBe(true)
            expect(body.page).toBe(0)
            if (body.operationId === unknown) return route.fulfill({ status: 409, json: {
              ok: false, error: { code: 'STOCK_PREP_REDUCTION_RECEIPT_UNVERIFIED' },
            } })
            return route.fulfill({ json: { ok: true, data: { view: 'my_reductions', ...stored() } } })
          })
          await expect(fresh.getByTestId('stock-prep-reduction-recover')).toHaveCount(0)
          const row = fresh.getByTestId('stock-prep-reduction-history-row')
          await fresh.getByTestId('stock-prep-reduction-recover-mine').click()
          await expect(row).toContainText(operationId)
          await expect(row).toContainText('6 → 5 件')
          const id = fresh.getByTestId('stock-prep-reduction-recovery-id')
          const search = fresh.getByTestId('stock-prep-reduction-recovery-search')
          await id.fill(unknown)
          await search.click()
          await expect(fresh.getByTestId('stock-prep-reduction-history-error')).toContainText('请勿重复扣减')
          await expect(row).toHaveCount(0)
          await id.fill(operationId)
          await search.click()
          await expect(row).toContainText(operationId)
          await expect(row).toContainText('保留原量')
          expect(requests.map(body => body.operationId)).toEqual([undefined, unknown, operationId])
          expect(nextLog.calls.filter(call => call.method !== 'GET')).toEqual([])
          expect(fresh.url()).not.toContain(operationId)
          expect(await fresh.evaluate(() => JSON.stringify([localStorage, sessionStorage]))).not.toContain(operationId)
          expectNoUnmockedRoutes(nextLog)
          expect([applied, recovered, historyReads]).toEqual([1, 0, 0])
        } finally { await fresh.close() }
        return
      }
      if (lost) {
        await expect(page.getByTestId('stock-prep-reduction-recovery')).toContainText(operationId)
        expect(recovered).toBe(0)
        await verify.click()
        await expect(page.getByTestId('stock-prep-reduction-unresolved')).toContainText('请勿重复提交')
        await verify.click()
        await expect(notice).toContainText('原扣减回执已核实，当时已减 1，本次未重复扣减')
        expect(recovered).toBe(2)
      } else await expect(notice).toContainText('扣减回执已核对，本组已减 1')
      await expect(verify).toHaveCount(0)
      expect(historyReads).toBe(0)
      await page.getByTestId('stock-prep-reduction-history-load').click()
      const history = page.getByTestId('stock-prep-reduction-history-row')
      await expect(history).toContainText(operationId)
      await expect(history).toContainText('6 → 5 件')
      await expect(history.getByTestId('stock-prep-reduction-history-allocation')).toHaveCount(2)
      await expect(history).toContainText('保留原量')
      await page.getByTestId('stock-prep-reduction-history-close').click()
      await expect(history).toHaveCount(0)
      expect(historyReads).toBe(1)
      await expect(apply).toHaveCount(0)
      expect(applied).toBe(1)
      expectNoUnmockedRoutes(log)
    })
  }

  test('RA-78 两种型号均已完成时提示先同发起人核对需求，关闭后仍待确认', async ({ page }) => {
    const [holds, log] = await Promise.all([
      page.waitForResponse(response => response.request().method() === 'GET'
        && new URL(response.url()).pathname.endsWith(`/projects/${SYN_PROJECT_A}/refresh/holds`), { timeout: 10_000 }),
      openStockPrepHarness(page, {
        actor: 'puller', scenario: 'governedMixedReduction', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
        routes: { fullyProtectedReduction: true },
      }),
    ])
    expect((await holds.json()).data.page.holds).toMatchObject([{ status: 'open',
      contentChanges: [{ fields: { totalQuantity: { before: 4, after: 5 } } }],
    }])
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const record = plan.getByTestId('stock-prep-refresh-change-plan-row').filter({ hasText: 'SYN-PART-0002' })
    const openReview = record.getByTestId('stock-prep-selected-dispatch-open')
    const panel = plan.getByTestId('stock-prep-selected-dispatch')
    await expect(record.getByTestId('stock-prep-selected-reduction-summary')).toHaveText(
      '原需求（第 1 批） · 核对基准 6 件 · 需减 1 件，当前证据最多可减 0 件 · 受保护 6 件 · 待人工复核',
    )
    await openReview.click()
    await expect(panel.getByTestId('stock-prep-selected-reduction-intake')).toHaveText('本批 PLM 接收型号 SYN-M2，共 5 件。')
    const table = panel.getByTestId('stock-prep-selected-reduction')
    await expect(table.locator('caption')).toHaveText('原需求（第 1 批） · 需减 1 件，最多可减 0 件')
    await expect(table.getByRole('row').filter({ hasText: 'SYN-M1' }).getByRole('cell')).toHaveText(['4', '4', '0', '0'])
    await expect(table.getByRole('row').filter({ hasText: 'SYN-M2' }).getByRole('cell')).toHaveText(['2', '2', '0', '0'])
    await expect(table.getByTestId('stock-prep-reduction-execution-signals')).toHaveCount(0)
    await expect(panel.getByTestId('stock-prep-selected-reduction-next-step')).toHaveText(
      /^原记录及现有完成标记继续有效。\s*现有数量均受保护。请与发起人核对本批需求，核对前可保留为待确认。$/,
    )
    await expect(panel.getByTestId('stock-prep-selected-reduction-gap')).toHaveCount(0)
    await expect(panel.getByTestId('stock-prep-selected-dispatch-choice')).toHaveCount(0)
    await expect(panel.getByTestId('stock-prep-selected-dispatch-submit')).toHaveCount(0)
    await panel.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(panel).toHaveCount(0)
    await expect(openReview).toBeEnabled()
    await expect(record).toBeVisible()
    expect(log.count('GET', '/refresh/holds')).toBe(1)
    expect(log.calls.filter(call => call.method !== 'GET' || call.path.includes('/snapshot-batches'))).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-52 独立下发后保留混合型号减量，下一批来源再减时标记重新核对', async ({ page }) => {
    const queuePath = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh`
    const jobsPath = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const waitForRead = (path: string) => page.waitForResponse(response =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === path && response.ok(),
    )
    const [priorHolds, log] = await Promise.all([
      waitForRead(queuePath + '/holds'), openStockPrepHarness(page, {
        actor: 'puller', scenario: 'governedMixedReduction', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
        routes: { changeMixedReductionOnNextPreview: true },
      }),
    ])
    const prior = (await priorHolds.json()).data
    expect(prior.page.holds).toMatchObject([{ status: 'open', previouslyKept: true }])
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const row = plan.getByTestId('stock-prep-refresh-change-plan-row').filter({ hasText: 'SYN-PART-0002' })
    const hold = page.getByTestId('stock-prep-refresh-hold').filter({ hasText: 'SYN-PART-0002' })
    await expect(row).toHaveCount(1)
    await expect(hold.getByTestId('stock-prep-refresh-deferred-badge')).toHaveText('已暂缓 · 仍待确认')
    await expect(row.getByTestId('stock-prep-selected-reduction-summary')).toContainText('核对基准 6 件 · 需减 1 件')
    await expect(hold.getByTestId('stock-prep-refresh-review-after-deferral')).toHaveCount(0)

    await clickStockPrepTab(page, 'project-board')
    const [job] = await Promise.all([waitForRead(jobsPath), page.getByTestId('stock-prep-project-sync-run').click()])
    expect((await job.json()).data.result).toMatchObject({
      status: 'suspended', canApply: false, dryRunToken: null, refreshHold: { holdCount: 1 },
    })
    const [nextHolds, currentPlan] = await Promise.all([
      waitForRead(queuePath + '/holds'), waitForRead(queuePath + '/change-plans/current'),
      page.getByTestId('stock-prep-project-sync-open-refresh-queue').click(),
    ])
    const next = (await nextHolds.json()).data
    const [changed] = next.page.holds
    expect(next.holdSetFingerprint).not.toBe(prior.holdSetFingerprint)
    expect(changed.id).not.toBe(prior.page.holds[0].id)
    expect(next.page.holds).toMatchObject([{ status: 'open', previouslyKept: false, reviewAfterDeferral: true }])
    expect(changed.contentChanges[0].fields).toEqual({ componentSpec: { before: 'SYN-M1', after: 'SYN-M2' } })
    expect((await currentPlan.json()).data).toMatchObject({
      current: { confirmed: null }, proposal: { holdIds: [changed.id] },
      selectedDispatch: { holds: [{ holdId: changed.id, sourceQuantity: 4, allowedModes: [], candidates: [{
        basis: 6, delta: -2, effect: 'review_reduction', selection: { snapshotVersion: 4 },
      }] }] },
    })
    await expect(hold.getByTestId('stock-prep-refresh-review-after-deferral')).toHaveText('与上次暂缓相比有变化，请重新核对。')
    await expect(row.locator('[data-label="原来"]')).toHaveText('SYN-M1')
    await expect(row.locator('[data-label="改为"]')).toHaveText('SYN-M2')
    await expect(hold.getByTestId('stock-prep-refresh-keep')).toBeEnabled()
    const summary = row.getByTestId('stock-prep-selected-reduction-summary')
    await expect(summary).toContainText('核对基准 6 件 · 需减 2 件，当前证据最多可减 0 件')
    await expect(summary).toContainText('受保护 4 件 · 完成情况待核对 2 件 · 待人工复核')
    const open = row.getByTestId('stock-prep-selected-dispatch-open')
    await expect(open).toHaveText('减量复核')
    await open.click()
    const panel = plan.getByTestId('stock-prep-selected-dispatch')
    await expect(panel.getByTestId('stock-prep-selected-reduction-intake')).toHaveText('本批 PLM 接收型号 SYN-M2，共 4 件。')
    await expect(panel.getByTestId('stock-prep-selected-reduction-gap')).toContainText('仍需核对如何减 2 件')
    await expect(panel.getByTestId('stock-prep-selected-dispatch-choice')).toHaveCount(0)
    await expect(panel.getByTestId('stock-prep-selected-dispatch-submit')).toHaveCount(0)
    await expect(panel.getByRole('button')).toHaveText(['关闭', '按批次查看'])
    await panel.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(panel).toHaveCount(0)
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]))
      .toEqual([['POST', jobsPath]])
    expectNoUnmockedRoutes(log)
  })

  test('RA-53 原行型号和数量恢复后，仍可核对已补需求的数量差额', async ({ page }) => {
    const planPath = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh/change-plans/current`
    const [response, log] = await Promise.all([
      page.waitForResponse(result => result.request().method() === 'GET' && new URL(result.url()).pathname === planPath && result.ok()),
      openStockPrepHarness(page, {
        actor: 'puller', scenario: 'governedCoveredSupplement', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
        routes: { restoredQuantityReview: true },
      }),
    ])
    const { proposal, selectedDispatch } = (await response.json()).data
    expect(proposal.holdIds).toHaveLength(1)
    expect(selectedDispatch.holds).toMatchObject([{ holdId: proposal.holdIds[0], candidates: [{ effect: 'no_change' }] }])
    expect(selectedDispatch.restoredQuantityReviews).toEqual([{
      snapshotLineId: 'syn-restored-line-0005', componentCode: 'SYN-PART-0002', model: 'SYN-M1',
      receivedQuantity: 4, comparisonQuantity: 6, designUnit: '件',
    }])
    const review = page.getByTestId('stock-prep-restored-quantity-reviews')
    await expect(review).toBeVisible()
    await expect(review).toContainText('数量差异待人工核对')
    await expect(review).toContainText('SYN-PART-0002')
    await expect(review).toContainText('SYN-M1')
    await expect(review).toContainText('本批 PLM 需求 4 件')
    await expect(review).toContainText('备料记录合计 6 件')
    await expect(review).toContainText('多出 2 件')
    await expect(review.locator('button, input, select, textarea, a')).toHaveCount(0)
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const rows = plan.getByTestId('stock-prep-refresh-change-plan-records')
    await expect(rows).not.toContainText('SYN-PART-0002')
    await expect(plan.getByTestId('stock-prep-selected-no-dispatch')).toBeVisible()
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-54 待确认是零时在试算结果复核数量，过期读取不显示差额', async ({ page }) => {
    const planPath = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh/change-plans/current`
    const jobsPath = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    let read: 'verified' | 'moved' = 'verified'
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedCoveredSupplement', projectNo: SYN_PROJECT_A,
      routes: { holdlessRestoredQuantityReview: () => read },
    })
    const review = page.getByTestId('stock-prep-sync-restored-quantity-reviews')
    const run = page.getByTestId('stock-prep-project-sync-run')
    const repull = page.getByTestId('stock-prep-project-sync-target-prompt')
    const verdict = page.getByTestId('stock-prep-project-sync-verdict')
    const refreshQueue = page.getByTestId('stock-prep-project-sync-open-refresh-queue')
    const waitForRead = (path: string) => page.waitForResponse(response =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === path && response.ok(),
    )
    const preview = async () => {
      await run.click()
      await expect(repull).toHaveAttribute('data-prompt', 'repull')
      const [job, current] = await Promise.all([
        waitForRead(jobsPath), waitForRead(planPath),
        repull.getByTestId('stock-prep-project-sync-target-prompt-confirm').click(),
      ])
      const result = (await job.json()).data.result
      const view = (await current.json()).data
      expect(result).toMatchObject({
        status: 'suspended', canApply: false, dryRunToken: null,
        refreshHold: { held: true, holdCount: 0, confirmableCount: 0, holdSetFingerprint: null },
      })
      expect(result).not.toHaveProperty('restoredQuantityReviews')
      expect(result).not.toHaveProperty('receivedArchive')
      expect(view.proposal).toMatchObject({ blocked: 'no_content_hold', holdIds: [], records: [] })
      expect(view).not.toHaveProperty('selectedDispatch')
      await expect(verdict).toContainText('本次试算待确认 0 项')
      expect(view.restoredQuantityReviews).toEqual([{
        snapshotLineId: 'syn-original-line-0001', componentCode: 'SYN-PART-0002', model: 'SYN-M1',
        receivedQuantity: 4, comparisonQuantity: 6, designUnit: '件',
      }])
      await expect(verdict).toHaveAttribute('data-verdict', 'suspended')
      await expect(refreshQueue).toHaveCount(0)
      return { trialContext: result.restoredQuantityReviewContext, currentContext: view.restoredQuantityReviewContext }
    }

    await expect(review).toHaveCount(0)
    expect(log.count('GET', '/refresh/change-plans/current')).toBe(0)
    const first = await preview()
    expect(first.trialContext).toBe(first.currentContext)
    await expect(review).toContainText('数量差异待人工核对')
    await expect(review).toContainText('SYN-PART-0002')
    await expect(review).toContainText('SYN-M1')
    await expect(review).toContainText('本次试算 PLM 需求 4 件')
    await expect(review).toContainText('备料记录合计 6 件')
    await expect(review).toContainText('多出 2 件')
    await expect(review.locator('button, input, select, textarea, a')).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-project-sync-received-archive')).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-refresh-change-plan-proposal')).toHaveCount(0)

    read = 'moved'
    const second = await preview()
    expect(second.trialContext).not.toBe(second.currentContext)
    await expect(review).toHaveCount(0)
    expect(log.count('GET', '/refresh/change-plans/current')).toBe(2)
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]))
      .toEqual([['POST', jobsPath], ['POST', jobsPath]])
    expect(log.count('GET', '/received-lines')).toBe(0)
    expectNoUnmockedRoutes(log)
  })

  test('RA-55 重开项目页后可查看最近一次数量核对并验证当前登记', async ({ page }) => {
    const projectPath = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}`
    const planPath = projectPath + '/refresh/change-plans/current'
    const bindingPath = projectPath + '/target/material-change-rules'
    const jobsPath = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    let scenario: 'verified' | 'empty' | 'rebind' = 'verified'
    let registration: 'active' | 'replaced' = 'active'
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedCoveredSupplement', projectNo: SYN_PROJECT_A,
      routes: {
        holdlessRestoredQuantityReview: () => 'verified',
        dispatchTargetStatus: () => registration,
        latestQuantityReview: () => {
          if (scenario === 'rebind') registration = 'replaced'
          return scenario === 'empty' ? 'empty' : 'verified'
        },
      },
    })
    const isLatest = (url: URL) => url.pathname === planPath && url.searchParams.get('quantityReview') === 'latest'
    const review = page.getByTestId('stock-prep-sync-restored-quantity-reviews')
    const latest = page.getByTestId('stock-prep-sync-open-latest-quantity-review')
    const repull = page.getByTestId('stock-prep-project-sync-target-prompt')
    await expect(latest).toHaveCount(0)
    await page.getByTestId('stock-prep-project-sync-run').click()
    await expect(repull).toHaveAttribute('data-prompt', 'repull')
    await repull.getByTestId('stock-prep-project-sync-target-prompt-confirm').click()
    await expect(review).toContainText('多出 2 件')
    expect(log.calls.filter(call => isLatest(new URL(call.url)))).toEqual([])

    const beforeReopen = log.calls.length
    await page.reload()
    await expect(latest).toBeVisible()
    await expect(review).toHaveCount(0)
    expect(log.calls.filter(call => isLatest(new URL(call.url)))).toEqual([])

    const load = async () => {
      const beforeClick = log.calls.length
      const [response] = await Promise.all([
        page.waitForResponse(result => result.request().method() === 'GET' && isLatest(new URL(result.url())) && result.ok()),
        latest.click(),
      ])
      await expect(latest).toBeEnabled()
      expect(log.calls.slice(beforeClick).filter(call => call.path === bindingPath || isLatest(new URL(call.url)))
        .map(call => [call.method, call.path])).toEqual([
        ['GET', bindingPath], ['GET', planPath], ['GET', bindingPath],
      ])
      return (await response.json()).data
    }

    expect(await load()).toEqual({
      registeredTarget: SYN_REGISTERED_DISPATCH_TARGET,
      rows: [{
        snapshotLineId: 'syn-original-line-0001', componentCode: 'SYN-PART-0002', model: 'SYN-M1',
        receivedQuantity: 4, comparisonQuantity: 6, designUnit: '件',
      }],
    })
    await expect(review).toHaveAttribute('data-review-source', 'latest')
    await expect(review).toContainText('最近一次试算 PLM 需求 4 件')
    await expect(review).toContainText('SYN-M1')
    await expect(review).toContainText('多出 2 件')
    await expect(review.locator('button, input, select, textarea, a')).toHaveCount(0)

    scenario = 'empty'
    expect(await load()).toEqual({ rows: [] })
    await expect(review).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-sync-latest-quantity-review-status')).toHaveText('当前没有可核实的数量核对结果。')

    scenario = 'rebind'
    expect((await load()).registeredTarget).toEqual(SYN_REGISTERED_DISPATCH_TARGET)
    expect(registration).toBe('replaced')
    await expect(review).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-sync-latest-quantity-review-status')).toHaveText('暂时无法读取最近一次数量核对。')
    expect(log.calls.slice(beforeReopen).filter(call => call.method !== 'GET')).toEqual([])
    expect(log.count('POST', jobsPath)).toBe(1)
    expect(log.count('GET', '/received-lines')).toBe(0)
    expectNoUnmockedRoutes(log)
  })

  test('RA-56 零待确认项的原始收件归档成功后可按批次查看，重试不增加批次', async ({ page }) => {
    const jobsPath = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const snapshotPath = '/api/integration/stock-preparation/snapshot-batches/syn-batch-0005'
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedCoveredSupplement', projectNo: SYN_PROJECT_A,
      routes: { holdlessRestoredQuantityReview: () => 'verified', retryHoldlessIntakeArchive: true },
    })
    const batches = page.getByTestId('stock-prep-project-batches-open')
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const fifth = picker.locator('option[value="syn-batch-0005"]')
    const received = page.getByTestId('stock-prep-received-lines')
    const loadReceived = page.getByTestId('stock-prep-received-lines-load')
    const notice = page.getByTestId('stock-prep-project-sync-received-archive')
    const shortcut = page.getByTestId('stock-prep-project-sync-open-project-batches')
    const run = page.getByTestId('stock-prep-project-sync-run')
    const repull = page.getByTestId('stock-prep-project-sync-target-prompt')
    const waitForRead = (path: string) => page.waitForResponse(response =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === path && response.ok(),
    )
    const preview = async (receivedArchive: 'available' | 'unavailable') => {
      await run.click()
      await expect(repull).toHaveAttribute('data-prompt', 'repull')
      const [response] = await Promise.all([
        waitForRead(jobsPath), repull.getByTestId('stock-prep-project-sync-target-prompt-confirm').click(),
      ])
      const result = (await response.json()).data.result
      expect(result).toMatchObject({
        status: 'suspended', canApply: false, dryRunToken: null, receivedArchive,
        refreshHold: { held: true, holdCount: 0 },
      })
      expect(result).not.toHaveProperty('snapshotBatchId')
      await expect(notice).toHaveAttribute('data-archive-status', receivedArchive)
      await expect(page.getByTestId('stock-prep-project-sync-open-refresh-queue')).toHaveCount(0)
    }

    await batches.click()
    await picker.selectOption({ label: '第 4 批' })
    await loadReceived.click()
    await expect(received.getByRole('cell')).toHaveText(['SYN-PART-0002', '示例导向滑块', 'SYN-M2', '4', '件'])
    expect(log.count('GET', '/syn-batch-0004/received-lines')).toBe(1)

    await preview('unavailable')
    await expect(notice).toHaveText('本次原始接收归档暂不可用。')
    await expect(shortcut).toHaveCount(0)
    await expect(fifth).toHaveCount(0)
    await expect(picker).toHaveValue('syn-batch-0004')

    await preview('available')
    await expect(notice).toHaveText('本次原始接收已归档。')
    await expect(shortcut).toHaveText('按批次查看')
    await expect(fifth).toHaveText('第 5 批')
    await expect(picker).toHaveValue('syn-batch-0004')
    await expect(received.getByRole('cell')).toHaveText(['SYN-PART-0002', '示例导向滑块', 'SYN-M2', '4', '件'])
    expect(log.count('GET', '/syn-batch-0004/received-lines')).toBe(1)
    expect(log.count('GET', '/syn-batch-0005/received-lines')).toBe(0)

    await batches.click()
    await expect(batches).toHaveAttribute('aria-expanded', 'false')
    await shortcut.click()
    await expect(batches).toHaveAttribute('aria-expanded', 'true')
    await picker.selectOption({ label: '第 5 批' })
    const [source] = await Promise.all([waitForRead(snapshotPath + '/received-lines'), loadReceived.click()])
    expect((await source.json()).data).toMatchObject({
      snapshotVersion: 5, receivedCount: 1,
      rows: [{ componentCode: 'SYN-PART-0002', specification: 'SYN-M1', receivedQuantity: 4 }],
    })
    await expect(received.getByRole('cell')).toHaveText(['SYN-PART-0002', '示例导向滑块', 'SYN-M1', '4', '件'])
    const [comparison] = await Promise.all([
      waitForRead(snapshotPath + '/changes'), page.getByTestId('stock-prep-batch-changes-load').click(),
    ])
    expect((await comparison.json()).data).toMatchObject({
      snapshotVersion: 5, baseSnapshotVersion: 4, counts: { specChanged: 1, increased: 0, decreased: 0 },
    })
    await expect(page.getByTestId('stock-prep-batch-changes-baseline')).toHaveText('与 PLM 第 4 批比较')
    await expect(page.getByTestId('stock-prep-batch-changes-counts')).toHaveText('规格变更 1')
    await expect(page.getByTestId('stock-prep-batch-changes')).toContainText('SYN-M2 → SYN-M1')
    const [history] = await Promise.all([
      waitForRead(snapshotPath + '/dispatch-history'), page.getByTestId('stock-prep-dispatch-history-load').click(),
    ])
    expect((await history.json()).data).toMatchObject({ snapshotVersion: 5, dispatchedCount: 0, rows: [] })
    await expect(page.getByText('本批次暂无已下发记录。', { exact: true })).toBeVisible()

    await preview('available')
    await expect(fifth).toHaveCount(1)
    await expect(picker).toHaveValue('syn-batch-0005')
    await expect(received.getByRole('cell')).toHaveText(['SYN-PART-0002', '示例导向滑块', 'SYN-M1', '4', '件'])
    expect(log.count('GET', '/syn-batch-0005/received-lines')).toBe(1)
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]))
      .toEqual([['POST', jobsPath], ['POST', jobsPath], ['POST', jobsPath]])
    expectNoUnmockedRoutes(log)
  })

  test('RA-57 原样重拉已下发的第六批，回到该批只查看新增一件的待填写', async ({ page }) => {
    const jobsPath = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const batchPath = '/api/integration/stock-preparation/snapshot-batches/syn-batch-0006'
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedCoveredSupplement', projectNo: SYN_PROJECT_A,
      query: { harnessBrowserHistory: 'true' },
      routes: {
        repeatCoveredDispatch: true, dispatchTargetStatus: () => 'active', dispatchFillProgressStatus: () => 'visible',
      },
    })
    const run = page.getByTestId('stock-prep-project-sync-run')
    const repull = page.getByTestId('stock-prep-project-sync-target-prompt')
    const covered = page.getByTestId('stock-prep-sync-already-covered-by-dispatch')
    const waitForRead = (path: string) => page.waitForResponse(response =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === path && response.ok(),
    )
    const preview = async () => {
      await run.click()
      await expect(repull).toHaveAttribute('data-prompt', 'repull')
      const [reply] = await Promise.all([
        waitForRead(jobsPath), repull.getByTestId('stock-prep-project-sync-target-prompt-confirm').click(),
      ])
      const result = (await reply.json()).data.result
      expect(result).toMatchObject({
        status: 'suspended', canApply: false, dryRunToken: null, alreadyCoveredByDispatch: true,
        refreshHold: { held: true, holdCount: 0, confirmableCount: 0, holdSetFingerprint: null },
      })
      expect(result).not.toHaveProperty('receivedArchive')
      expect(result).not.toHaveProperty('restoredQuantityReviews')
      await expect(covered).toHaveText('本次变更已下发，无需重复下发。')
      await expect(page.getByTestId('stock-prep-project-sync-open-refresh-queue')).toHaveCount(0)
      await expect(page.getByTestId('stock-prep-project-sync-received-archive')).toHaveCount(0)
      return result.restoredQuantityReviewContext
    }
    await expect(covered).toHaveCount(0)
    const first = await preview()
    const second = await preview()
    expect(first).toMatch(/^[0-9a-f]{64}$/)
    expect(first).not.toBe(second)
    expect(log.count('GET', '/refresh/change-plans/current')).toBe(0)

    await page.getByTestId('stock-prep-project-batches-open').click()
    const picker = page.getByTestId('stock-prep-project-batches-select')
    await expect(picker.locator('option[value="syn-batch-0006"]')).toHaveCount(1)
    await expect(picker.locator('option[value="syn-batch-0007"]')).toHaveCount(0)
    await picker.selectOption({ label: '第 6 批' })
    const [received] = await Promise.all([
      waitForRead(batchPath + '/received-lines'), page.getByTestId('stock-prep-received-lines-load').click(),
    ])
    expect((await received.json()).data).toMatchObject({
      snapshotVersion: 6, rows: [{ specification: 'SYN-M2', receivedQuantity: 7, designUnit: '件' }],
    })
    const [dispatched] = await Promise.all([
      waitForRead(batchPath + '/dispatch-history'), page.getByTestId('stock-prep-dispatch-history-load').click(),
    ])
    expect((await dispatched.json()).data).toMatchObject({
      snapshotVersion: 6, dispatchedCount: 1,
      rows: [{ recordId: SYN_DISPATCH_RECORD_ID, receivedQuantity: 7, comparisonQuantity: 6, dispatchedQuantity: 1 }],
    })
    const history = page.getByTestId('stock-prep-dispatch-history')
    await expect(history.locator('tbody tr')).toHaveCount(1)
    await expect(history.locator('tbody tr')).toContainText('补差')

    const [progressResponse] = await Promise.all([
      page.waitForResponse(result => new URL(result.url()).pathname === SYN_DISPATCH_FILL_PROGRESS_PATH && result.ok()),
      page.getByTestId('stock-prep-dispatch-fill-progress-open').click(),
    ])
    expect(progressResponse.request().postDataJSON()).toEqual({ recordIds: [SYN_DISPATCH_RECORD_ID] })
    const progress = page.getByTestId('stock-prep-dispatch-fill-progress')
    await expect(progress).toContainText('本批次共 1 条已下发记录。')
    const process = progress.getByTestId('stock-prep-dispatch-fill-progress-role').filter({ hasText: '工艺' })
    await expect(process).toContainText('已填写 0 / 1')
    await process.getByTestId('stock-prep-dispatch-fill-pending').click()
    await expect(history.locator('tbody tr')).toContainText('待填写：工艺')
    await history.getByTestId('stock-prep-dispatch-open-record').click()
    const destination = page.getByTestId('stock-prep-harness-multitable-destination')
    await expect(destination).toHaveAttribute('data-sheet-id', SYN_REGISTERED_DISPATCH_TARGET.sheetId)
    await expect(destination).toHaveAttribute('data-view-id', SYN_REGISTERED_TODO_VIEW_ID)
    await expect(destination).toHaveAttribute('data-record-id', SYN_DISPATCH_RECORD_ID)
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])).toEqual([
      ['POST', jobsPath], ['POST', jobsPath], ['POST', SYN_DISPATCH_FILL_PROGRESS_PATH],
    ])
    expectNoUnmockedRoutes(log)
  })

  test('RA-58 新型号数量相同仍待确认，按批看规格变化而非增补', async ({ page }) => {
    const jobs = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedCoveredSupplement', projectNo: SYN_PROJECT_A,
      routes: { repeatCoveredDispatch: 'next-spec' },
    })
    const run = page.getByTestId('stock-prep-project-sync-run')
    const repull = page.getByTestId('stock-prep-project-sync-target-prompt')
    const covered = page.getByTestId('stock-prep-sync-already-covered-by-dispatch')
    const queue = page.getByTestId('stock-prep-project-sync-open-refresh-queue')
    const waitForRead = (path: string) => page.waitForResponse(response =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === path && response.ok(),
    )
    const preview = async () => {
      await run.click()
      await expect(covered).toHaveCount(0)
      await expect(repull).toHaveAttribute('data-prompt', 'repull')
      const [reply] = await Promise.all([
        waitForRead(jobs), repull.getByTestId('stock-prep-project-sync-target-prompt-confirm').click(),
      ])
      return (await reply.json()).data.result
    }

    for (let repeat = 0; repeat < 2; repeat += 1) {
      expect(await preview()).toMatchObject({ alreadyCoveredByDispatch: true })
      await expect(covered).toHaveText('本次变更已下发，无需重复下发。')
      await expect(queue).toHaveCount(0)
    }
    const result = await preview()
    expect(result).toMatchObject({
      status: 'suspended', canApply: false, dryRunToken: null, receivedArchive: 'available',
      refreshHold: { holdCount: 1 },
    })
    expect(result).not.toHaveProperty('alreadyCoveredByDispatch')
    await expect(covered).toHaveCount(0)
    await expect(queue).toBeVisible()

    const batch = '/api/integration/stock-preparation/snapshot-batches/syn-batch-0007'
    await page.getByTestId('stock-prep-project-batches-open').click()
    await page.getByTestId('stock-prep-project-batches-select').selectOption({ label: '第 7 批' })
    const [received] = await Promise.all([
      waitForRead(batch + '/received-lines'), page.getByTestId('stock-prep-received-lines-load').click(),
    ])
    expect((await received.json()).data).toMatchObject({
      snapshotVersion: 7, rows: [{ specification: 'SYN-M3', receivedQuantity: 7 }],
    })
    const [changes] = await Promise.all([
      waitForRead(batch + '/changes'), page.getByTestId('stock-prep-batch-changes-load').click(),
    ])
    expect((await changes.json()).data).toMatchObject({
      baseSnapshotVersion: 6, counts: { increased: 0, decreased: 0, specChanged: 1 },
      rows: [{ beforeSpecification: 'SYN-M2', afterSpecification: 'SYN-M3', beforeQuantity: 7, afterQuantity: 7 }],
    })
    await expect(page.getByTestId('stock-prep-batch-changes-counts')).toHaveText('规格变更 1')
    const [history] = await Promise.all([
      waitForRead(batch + '/dispatch-history'), page.getByTestId('stock-prep-dispatch-history-load').click(),
    ])
    expect((await history.json()).data).toMatchObject({ snapshotVersion: 7, dispatchedCount: 0, rows: [] })

    await queue.click()
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    await expect(plan.getByTestId('stock-prep-selected-specification-review')).toHaveText(
      '本批数量与已核对需求一致，规格有变化。请核对各记录的型号，已完成记录保留原型号。',
    )
    const rows = plan.getByTestId('stock-prep-refresh-change-plan-row')
    await expect(rows.filter({ hasText: '组件规格' })).toContainText('SYN-M3')
    await expect(rows.filter({ hasText: '原行差' })).toContainText('原行差 +3')
    await plan.getByTestId('stock-prep-selected-dispatch-open').click()
    const choices = plan.getByTestId('stock-prep-selected-dispatch-choice')
    await expect(choices.getByRole('option', { name: /基准数量 7 · 数量一致，规格待核对/ })).toHaveAttribute('disabled', '')
    await choices.selectOption({ label: '另建独立需求 · 保留原需求并新增 7' })
    await expect(plan.getByTestId('stock-prep-selected-dispatch-basis')).toHaveText('原需求的现有记录保留，另建独立需求会新增 7。')
    await expect(plan.getByTestId('stock-prep-selected-dispatch-submit')).toBeDisabled()
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]))
      .toEqual([['POST', jobs], ['POST', jobs], ['POST', jobs]])
    expectNoUnmockedRoutes(log)
  })

  test('RA-59 暂缓后清除下发操作，新规格回待确认且旧批保留暂缓', async ({ page }) => {
    const jobs = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const holdsPath = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh/holds`
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedCoveredSupplement', projectNo: SYN_PROJECT_A,
      routes: { repeatCoveredDispatch: 'next-spec' },
    })
    const waitFor = (method: string, path: string) => page.waitForResponse(response =>
      response.request().method() === method && new URL(response.url()).pathname === path && response.ok(),
    )
    const queue = page.getByTestId('stock-prep-project-sync-open-refresh-queue')
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const draft = plan.getByTestId('stock-prep-selected-dispatch')
    const repull = page.getByTestId('stock-prep-project-sync-target-prompt')
    const preview = async () => {
      await page.getByTestId('stock-prep-project-sync-run').click()
      const [reply] = await Promise.all([
        waitFor('GET', jobs), repull.getByTestId('stock-prep-project-sync-target-prompt-confirm').click(),
      ])
      return (await reply.json()).data.result
    }
    const openQueue = async () => {
      const [response] = await Promise.all([waitFor('GET', holdsPath), queue.click()])
      return (await response.json()).data
    }

    const first = await preview()
    const second = await preview()
    expect(first.alreadyCoveredByDispatch).toBe(true)
    expect(second.alreadyCoveredByDispatch).toBe(true)
    const seventh = await preview()
    expect(seventh.refreshHold.holdCount).toBe(1)
    const initial = await openQueue()
    const [previous] = initial.page.holds
    expect(previous).toMatchObject({ previouslyKept: false, contentChanges: [{
      fields: { componentSpec: { before: 'SYN-M1', after: 'SYN-M3' } },
    }] })

    await plan.getByTestId('stock-prep-selected-dispatch-open').click()
    await draft.getByTestId('stock-prep-selected-dispatch-choice').selectOption('independent')
    await draft.getByTestId('stock-prep-selected-dispatch-project-no').fill(SYN_PROJECT_A)
    await expect(draft.getByTestId('stock-prep-selected-dispatch-submit')).toBeEnabled()

    const keepPath = `${holdsPath}/${previous.id}/keep`
    const card = page.getByTestId('stock-prep-refresh-hold').filter({ hasText: 'SYN-PART-0002' })
    const [kept] = await Promise.all([
      waitFor('POST', keepPath), card.getByRole('button', { name: '暂不处理' }).click(),
    ])
    expect(kept.request().postDataJSON()).toMatchObject({ holdFingerprint: previous.fingerprint, confirmProjectNo: SYN_PROJECT_A })
    await expect(draft).toHaveCount(0)
    await expect(card.getByTestId('stock-prep-refresh-deferred-badge')).toHaveText('已暂缓 · 仍待确认')
    await plan.getByTestId('stock-prep-selected-dispatch-open').click()
    await expect(draft.getByTestId('stock-prep-selected-dispatch-choice')).toHaveValue('')
    await expect(draft.getByTestId('stock-prep-selected-dispatch-project-no')).toHaveValue('')
    await expect(draft.getByTestId('stock-prep-selected-dispatch-submit')).toBeDisabled()
    await draft.getByRole('button', { name: '关闭' }).click()

    await clickStockPrepTab(page, 'project-board')
    await preview()
    const same = await openQueue()
    expect(same.holdSetFingerprint).toBe(initial.holdSetFingerprint)
    expect(same.page.holds).toMatchObject([{ id: previous.id, previouslyKept: true }])
    await expect(page.getByTestId('stock-prep-refresh-deferred-toggle')).toBeVisible()

    await clickStockPrepTab(page, 'project-board')
    const eighth = await preview()
    expect(eighth.refreshHold.holdCount).toBe(1)
    expect(eighth).not.toHaveProperty('alreadyCoveredByDispatch')
    const renewed = await openQueue()
    expect(renewed.holdSetFingerprint).not.toBe(initial.holdSetFingerprint)
    expect(renewed.page.holds).toMatchObject([{ previouslyKept: false, reviewAfterDeferral: true, contentChanges: [{
      fields: { componentSpec: { before: 'SYN-M1', after: 'SYN-M4' } },
    }] }])
    expect(renewed.page.holds[0].id).not.toBe(previous.id)
    await expect(card.getByTestId('stock-prep-refresh-review-after-deferral')).toHaveText('与上次暂缓相比有变化，请重新核对。')
    await expect(card.getByRole('button', { name: '暂不处理' })).toBeEnabled()
    await expect(plan.getByTestId('stock-prep-selected-specification-review')).toBeVisible()
    await expect(draft).toHaveCount(0)

    await clickStockPrepTab(page, 'project-board')
    await page.getByTestId('stock-prep-project-batches-open').click()
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const received = page.getByTestId('stock-prep-received-lines')
    const deferred = page.getByTestId('stock-prep-standalone-deferral')
    const snapshot = '/api/integration/stock-preparation/snapshot-batches/syn-batch-000'
    for (const detail of [{ version: 7, model: 'SYN-M3' }, { version: 8, model: 'SYN-M4' }]) {
      await picker.selectOption({ label: '第 ' + detail.version + ' 批' })
      const [source] = await Promise.all([
        waitFor('GET', snapshot + detail.version + '/received-lines'),
        page.getByTestId('stock-prep-received-lines-load').click(),
      ])
      expect((await source.json()).data).toMatchObject({ snapshotVersion: detail.version, rows: [{
        specification: detail.model, receivedQuantity: 7,
      }] })
      await expect(received.getByRole('cell')).toHaveText(['SYN-PART-0002', '示例导向滑块', detail.model, '7', '件'])
      if (detail.version === 7) await expect(deferred).toContainText('已暂缓')
      else await expect(deferred).toHaveCount(0)
      const [history] = await Promise.all([
        waitFor('GET', snapshot + detail.version + '/dispatch-history'),
        page.getByTestId('stock-prep-dispatch-history-load').click(),
      ])
      expect((await history.json()).data).toMatchObject({ snapshotVersion: detail.version, dispatchedCount: 0, rows: [] })
    }
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])).toEqual([
      ['POST', jobs], ['POST', jobs], ['POST', jobs], ['POST', keepPath], ['POST', jobs], ['POST', jobs],
    ])
    expectNoUnmockedRoutes(log)
  })

  test('RA-60 一次查看本批原始接收、变更和实际下发', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedCoveredSupplement', projectNo: SYN_PROJECT_A,
      routes: { repeatCoveredDispatch: true, dispatchTargetStatus: () => 'active', dispatchFillProgressStatus: () => 'visible' },
    })
    const snapshot = '/api/integration/stock-preparation/snapshot-batches/syn-batch-0006'
    const waitForRead = (part: string) => page.waitForResponse(response =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === snapshot + part && response.ok(),
    )
    const overview = page.getByTestId('stock-prep-project-batches-detail-open')
    const count = (part: string) => log.count('GET', '/syn-batch-0006' + part)
    const parts = ['/received-lines', '/changes', '/dispatch-history']
    await page.getByTestId('stock-prep-project-batches-open').click()
    await expect(overview).toHaveCount(0)
    await page.getByTestId('stock-prep-project-batches-select').selectOption({ label: '第 6 批' })
    expect(parts.map(count)).toEqual([0, 0, 0])

    const [received, changed, dispatched] = await Promise.all([
      waitForRead(parts[0]), waitForRead(parts[1]), waitForRead(parts[2]), overview.click(),
    ])
    expect((await received.json()).data).toMatchObject({
      snapshotVersion: 6, rows: [{ specification: 'SYN-M2', receivedQuantity: 7, designUnit: '件' }],
    })
    expect((await changed.json()).data).toMatchObject({
      snapshotVersion: 6, baseSnapshotVersion: 5, counts: { specChanged: 1, increased: 1 },
      rows: [{ beforeSpecification: 'SYN-M1', afterSpecification: 'SYN-M2', beforeQuantity: 4, afterQuantity: 7 }],
    })
    expect((await dispatched.json()).data).toMatchObject({
      snapshotVersion: 6, dispatchedCount: 1,
      rows: [{ recordId: SYN_DISPATCH_RECORD_ID, receivedQuantity: 7, comparisonQuantity: 6, dispatchedQuantity: 1 }],
    })
    const receivedTable = page.getByTestId('stock-prep-received-lines')
    await expect(receivedTable.getByRole('cell')).toHaveText(['SYN-PART-0002', '示例导向滑块', 'SYN-M2', '7', '件'])
    await expect(page.getByTestId('stock-prep-batch-changes')).toContainText('SYN-M1 → SYN-M2')
    const history = page.getByTestId('stock-prep-dispatch-history')
    await expect(history.locator('tbody tr')).toHaveCount(1)
    await expect(history.locator('tbody tr')).toContainText('补差')
    await expect(page.getByTestId('stock-prep-dispatch-fill-progress-open')).toBeVisible()
    await expect(page.getByTestId('stock-prep-dispatch-fill-progress')).toHaveCount(0)
    expect(parts.map(count)).toEqual([1, 1, 1])

    await page.getByTestId('stock-prep-received-lines-close').click()
    await expect(receivedTable).toHaveCount(0)
    await Promise.all([waitForRead(parts[0]), overview.click()])
    await expect(receivedTable.getByRole('cell')).toHaveText(['SYN-PART-0002', '示例导向滑块', 'SYN-M2', '7', '件'])
    expect(parts.map(count)).toEqual([2, 1, 1])
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-61 回到已处理规格的新批需分别核对两个需求', async ({ page }) => {
    const jobs = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedCoveredSupplement', projectNo: SYN_PROJECT_A,
      routes: { repeatCoveredDispatch: 'return-spec' },
    })
    const covered = page.getByTestId('stock-prep-sync-already-covered-by-dispatch')
    const run = page.getByTestId('stock-prep-project-sync-run')
    const repull = page.getByTestId('stock-prep-project-sync-target-prompt')
    const batches = page.getByTestId('stock-prep-project-batches-open')
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const overview = page.getByTestId('stock-prep-project-batches-detail-open')
    const snapshot = '/api/integration/stock-preparation/snapshot-batches/syn-batch-000'
    const waitForRead = (path: string) => page.waitForResponse(response =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === path && response.ok(),
    )
    const preview = async () => {
      await run.click()
      const [reply] = await Promise.all([
        waitForRead(jobs), repull.getByTestId('stock-prep-project-sync-target-prompt-confirm').click(),
      ])
      return (await reply.json()).data.result
    }

    const eighth = await preview()
    expect(eighth).toMatchObject({ alreadyCoveredByDispatch: true, refreshHold: { holdCount: 0 } })
    expect(eighth).not.toHaveProperty('receivedArchive')
    await expect(covered).toHaveText('本次变更已下发，无需重复下发。')
    await batches.click()
    await expect(picker.locator('option[value="syn-batch-0009"]')).toHaveCount(0)
    await picker.selectOption({ label: '第 8 批' })
    const [prior] = await Promise.all([waitForRead(snapshot + '8/dispatch-history'), overview.click()])
    expect((await prior.json()).data).toMatchObject({ snapshotVersion: 8, dispatchedCount: 1,
      rows: [{ mode: 'independent', receivedQuantity: 7, comparisonQuantity: null, dispatchedQuantity: 7 }],
    })

    const ninth = await preview()
    expect(ninth).toMatchObject({ receivedArchive: 'available', refreshHold: { holdCount: 1 }, dryRunToken: null })
    expect(ninth).not.toHaveProperty('alreadyCoveredByDispatch')
    await expect(covered).toHaveCount(0)
    await expect(picker.locator('option[value="syn-batch-0009"]')).toHaveCount(1)
    await expect(picker).toHaveValue('syn-batch-0008')
    await picker.selectOption({ label: '第 9 批' })
    const [raw, changes, history] = await Promise.all([
      waitForRead(snapshot + '9/received-lines'), waitForRead(snapshot + '9/changes'),
      waitForRead(snapshot + '9/dispatch-history'), overview.click(),
    ])
    expect((await raw.json()).data).toMatchObject({ snapshotVersion: 9, rows: [{ specification: 'SYN-M2', receivedQuantity: 7 }] })
    expect((await changes.json()).data).toMatchObject({ baseSnapshotVersion: 8, counts: { specChanged: 1, increased: 0 },
      rows: [{ beforeSpecification: 'SYN-M4', afterSpecification: 'SYN-M2', beforeQuantity: 7, afterQuantity: 7 }],
    })
    expect((await history.json()).data).toMatchObject({ snapshotVersion: 9, dispatchedCount: 0, rows: [] })

    await page.getByTestId('stock-prep-project-sync-open-refresh-queue').click()
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const bases = plan.getByTestId('stock-prep-selected-multiple-quantity-bases')
    await expect(bases).toContainText('本批数量与以下两组已核对需求均一致。请分别核对需求归属及记录型号。')
    await expect(bases.getByRole('listitem')).toHaveText(['原需求（第 1 批） · 基准数量 7', '第 8 批独立需求 · 基准数量 7'])
    await expect(plan.getByTestId('stock-prep-refresh-change-plan-records')).toContainText('原行差 +3')
    await plan.getByTestId('stock-prep-selected-dispatch-open').click()
    const choices = plan.getByTestId('stock-prep-selected-dispatch-choice')
    for (const label of [/原需求（第 1 批）/, /第 8 批独立需求/]) {
      await expect(choices.getByRole('option', { name: label })).toHaveAttribute('disabled', '')
    }
    await choices.selectOption({ label: '另建独立需求 · 保留现有需求并新增 7' })
    await expect(plan.getByTestId('stock-prep-selected-dispatch-basis')).toHaveText('现有需求的记录均保留，另建独立需求会新增 7。')
    await expect(plan.getByTestId('stock-prep-selected-dispatch-submit')).toBeDisabled()
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]))
      .toEqual([['POST', jobs], ['POST', jobs]])
    expectNoUnmockedRoutes(log)
  })

  test('RA-62 恢复原数量和规格时分别显示原需求及独立需求', async ({ page }) => {
    const jobs = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const plan = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh/change-plans/current`
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedCoveredSupplement', projectNo: SYN_PROJECT_A,
      routes: { repeatCoveredDispatch: 'return-spec', dispatchTargetStatus: () => 'active' },
    })
    const waitForRead = (path: string, query?: string) => page.waitForResponse(response => {
      const url = new URL(response.url())
      return response.request().method() === 'GET' && url.pathname === path && response.ok()
        && (query === undefined || url.searchParams.get('quantityReview') === query)
    })
    const review = page.getByTestId('stock-prep-sync-restored-quantity-reviews')
    const quantity = page.getByTestId('stock-prep-restored-original-quantity')
    const separate = page.getByTestId('stock-prep-restored-independent-demand')
    const run = page.getByTestId('stock-prep-project-sync-run')
    const repull = page.getByTestId('stock-prep-project-sync-target-prompt')
    const preview = async () => {
      await run.click()
      const [reply] = await Promise.all([
        waitForRead(jobs), repull.getByTestId('stock-prep-project-sync-target-prompt-confirm').click(),
      ])
      return (await reply.json()).data.result
    }
    expect(await preview()).toMatchObject({ alreadyCoveredByDispatch: true })
    expect(await preview()).toMatchObject({ receivedArchive: 'available', refreshHold: { holdCount: 1 } })
    const [proof, result] = await Promise.all([waitForRead(plan), preview()])
    expect(result).toMatchObject({ status: 'suspended', canApply: false, dryRunToken: null, refreshHold: { holdCount: 0 } })
    expect(result).not.toHaveProperty('alreadyCoveredByDispatch')
    expect(result).not.toHaveProperty('receivedArchive')
    const data = (await proof.json()).data
    const expected = {
      receivedQuantity: 4, comparisonQuantity: 7, designUnit: '件',
      independentDemand: { snapshotVersion: 8, model: 'SYN-M4', quantity: 7 },
    }
    expect(data).toMatchObject({
      restoredQuantityReviewContext: result.restoredQuantityReviewContext, restoredQuantityReviews: [expected],
      proposal: { blocked: 'no_content_hold', holdIds: [] },
    })
    await expect(review).toHaveAttribute('data-review-source', 'trial')
    await expect(quantity).toHaveText('本次试算 PLM 需求 4 件 · 原需求记录合计 7 件 · 原需求多出 3 件')
    await expect(separate).toHaveText('第 8 批独立需求 SYN-M4 × 7 件，单独保留。')
    await expect(review.locator('button, input, select, a')).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-project-sync-open-refresh-queue')).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-project-sync-received-archive')).toHaveCount(0)

    await page.getByTestId('stock-prep-project-batches-open').click()
    const picker = page.getByTestId('stock-prep-project-batches-select')
    await expect(picker.locator('option[value="syn-batch-0009"]')).toHaveCount(1)
    await expect(picker.locator('option').filter({ hasText: '第 10 批' })).toHaveCount(0)

    await page.reload()
    await expect(review).toHaveCount(0)
    const latest = page.getByTestId('stock-prep-sync-open-latest-quantity-review')
    const [fresh] = await Promise.all([waitForRead(plan, 'latest'), latest.click()])
    expect((await fresh.json()).data).toMatchObject({ registeredTarget: SYN_REGISTERED_DISPATCH_TARGET, rows: [expected] })
    await expect(review).toHaveAttribute('data-review-source', 'latest')
    await expect(quantity).toHaveText('最近一次试算 PLM 需求 4 件 · 原需求记录合计 7 件 · 原需求多出 3 件')
    await expect(separate).toHaveText('第 8 批独立需求 SYN-M4 × 7 件，单独保留。')
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]))
      .toEqual([['POST', jobs], ['POST', jobs], ['POST', jobs]])
    expectNoUnmockedRoutes(log)
  })

  test('RA-63 按第八批补一件后从回执与批次详情都打开新增待填写', async ({ page }) => {
    const jobs = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const refresh = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh`
    const dispatch = refresh + '/change-plans/dispatch-selected'
    const snapshot = '/api/integration/stock-preparation/snapshot-batches/syn-batch-'
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedCoveredSupplement', projectNo: SYN_PROJECT_A,
      query: { harnessBrowserHistory: 'true' },
      routes: {
        repeatCoveredDispatch: 'return-spec', dispatchTargetStatus: () => 'active', dispatchFillProgressStatus: () => 'visible',
      },
    })
    const waitFor = (method: string, path: string) => page.waitForResponse(response =>
      response.request().method() === method && new URL(response.url()).pathname === path && response.ok(),
    )
    const run = page.getByTestId('stock-prep-project-sync-run')
    const repull = page.getByTestId('stock-prep-project-sync-target-prompt')
    const preview = async () => {
      await run.click()
      const [reply] = await Promise.all([
        waitFor('GET', jobs), repull.getByTestId('stock-prep-project-sync-target-prompt-confirm').click(),
      ])
      return (await reply.json()).data.result
    }
    expect(await preview()).toMatchObject({ alreadyCoveredByDispatch: true })
    expect(await preview()).toMatchObject({ receivedArchive: 'available', refreshHold: { holdCount: 1 } })
    expect(await preview()).toMatchObject({ refreshHold: { holdCount: 0 } })
    await expect(page.getByTestId('stock-prep-restored-original-quantity')).toContainText('原需求多出 3 件')
    expect(await preview()).toMatchObject({ receivedArchive: 'available', refreshHold: { holdCount: 1 } })
    await expect(page.getByTestId('stock-prep-sync-restored-quantity-reviews')).toHaveCount(0)

    const [read, current] = await Promise.all([
      waitFor('GET', refresh + '/holds'), waitFor('GET', refresh + '/change-plans/current'),
      page.getByTestId('stock-prep-project-sync-open-refresh-queue').click(),
    ])
    const { readReceipt } = (await read.json()).data
    const { proposal, refresh: stamp, selectedDispatch } = (await current.json()).data
    const alternate = selectedDispatch.holds[0].candidates[1].selection
    expect(alternate).toMatchObject({ demandId: 'syn-demand-0008', snapshotVersion: 10 })
    expect(alternate.references).toHaveLength(1)
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    await plan.getByTestId('stock-prep-selected-dispatch-open').click()
    const choice = plan.getByTestId('stock-prep-selected-dispatch-choice')
    await expect(choice).toHaveValue('')
    const label = '第 8 批独立需求 · 基准数量 7 · 补差新增 1'
    await choice.selectOption({ label })
    await expect(plan.getByTestId('stock-prep-selected-dispatch-basis')).toHaveText(label)
    await plan.getByTestId('stock-prep-selected-dispatch-project-no').fill(SYN_PROJECT_A)
    const [dispatched] = await Promise.all([
      waitFor('POST', dispatch), plan.getByTestId('stock-prep-selected-dispatch-submit').click(),
    ])
    expect(dispatched.request().postDataJSON()).toEqual({
      tenantId: SYN_TENANT_ID, confirmProjectNo: SYN_PROJECT_A, holdIds: proposal.holdIds, deferredHoldIds: [],
      holdSetFingerprint: proposal.holdSetFingerprint, planFingerprint: proposal.planFingerprint,
      sourceContentDigest: proposal.sourceContentDigest, decisionVersion: stamp.decisionVersion, readReceipt: readReceipt.id,
      disposition: { holdId: proposal.holdIds[0], mode: 'supplement', comparisonSelection: alternate },
    })
    expect((await dispatched.json()).data.receipt).toMatchObject({
      recordId: SYN_INDEPENDENT_INCREMENT_RECORD_ID, mode: 'supplement', quantity: 1,
    })
    await expect(page.getByTestId('stock-prep-refresh-notice')).toContainText('新增数量 1')
    const direct = page.getByTestId('stock-prep-dispatched-todo')
    await expect(direct).toHaveText('在待填写中打开本行')
    const destination = page.getByTestId('stock-prep-harness-multitable-destination')
    const expectNewRow = async () => {
      await expect(destination).toHaveAttribute('data-sheet-id', SYN_REGISTERED_DISPATCH_TARGET.sheetId)
      await expect(destination).toHaveAttribute('data-view-id', SYN_REGISTERED_TODO_VIEW_ID)
      await expect(destination).toHaveAttribute('data-record-id', SYN_INDEPENDENT_INCREMENT_RECORD_ID)
    }
    await direct.click()
    await expectNewRow()

    await page.goBack()
    await clickStockPrepTab(page, 'project-board')
    await page.getByTestId('stock-prep-project-batches-open').click()
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const overview = page.getByTestId('stock-prep-project-batches-detail-open')
    await picker.selectOption({ label: '第 8 批' })
    const [previous] = await Promise.all([waitFor('GET', snapshot + '0008/dispatch-history'), overview.click()])
    expect((await previous.json()).data).toMatchObject({
      snapshotVersion: 8, dispatchedCount: 1, rows: [{ mode: 'independent', dispatchedQuantity: 7 }],
    })
    await picker.selectOption({ label: '第 10 批' })
    const [received, change, history] = await Promise.all([
      waitFor('GET', snapshot + '0010/received-lines'), waitFor('GET', snapshot + '0010/changes'),
      waitFor('GET', snapshot + '0010/dispatch-history'), overview.click(),
    ])
    expect((await received.json()).data).toMatchObject({ snapshotVersion: 10, rows: [{ specification: 'SYN-M4', receivedQuantity: 8 }] })
    expect((await change.json()).data).toMatchObject({ baseSnapshotVersion: 9, counts: { increased: 1, specChanged: 1 } })
    expect((await history.json()).data).toMatchObject({ snapshotVersion: 10, dispatchedCount: 1,
      rows: [{ recordId: SYN_INDEPENDENT_INCREMENT_RECORD_ID, receivedQuantity: 8, comparisonQuantity: 7,
        comparisonBasisBatchVersion: 8, dispatchedQuantity: 1 }],
    })
    const historyTable = page.getByTestId('stock-prep-dispatch-history')
    await expect(historyTable.locator('tbody tr')).toHaveCount(1)
    await expect(historyTable).toContainText('第 8 批独立需求')
    const [progressRead] = await Promise.all([
      waitFor('POST', SYN_DISPATCH_FILL_PROGRESS_PATH), page.getByTestId('stock-prep-dispatch-fill-progress-open').click(),
    ])
    expect(progressRead.request().postDataJSON()).toEqual({ recordIds: [SYN_INDEPENDENT_INCREMENT_RECORD_ID] })
    const progress = page.getByTestId('stock-prep-dispatch-fill-progress')
    await expect(progress).toContainText('本批次共 1 条已下发记录。')
    const roles = progress.getByTestId('stock-prep-dispatch-fill-progress-role')
    await expect(roles.filter({ hasText: '计划' })).toContainText('已填写 0 / 1')
    const process = roles.filter({ hasText: '工艺' })
    await expect(process).toContainText('已填写 0 / 1')
    await process.getByTestId('stock-prep-dispatch-fill-pending').click()
    await historyTable.getByTestId('stock-prep-dispatch-open-record').click()
    await expectNewRow()
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]))
      .toEqual([['POST', jobs], ['POST', jobs], ['POST', jobs], ['POST', jobs], ['POST', dispatch], ['POST', SYN_DISPATCH_FILL_PROGRESS_PATH]])
    expectNoUnmockedRoutes(log)
  })

  test('RA-68 第十一批减至六件时分别核对原需求和独立需求', async ({ page }) => {
    const jobs = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const project = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A
    const archive = '/api/integration/stock-preparation/snapshot-batches/syn-batch-0011'
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedCoveredSupplement', tab: 'project-board', projectNo: SYN_PROJECT_A,
      routes: {
        repeatCoveredDispatch: 'return-spec', startAfterIndependentIncrement: true, dispatchTargetStatus: () => 'active',
      },
    })
    const waitForRead = (path: string) => page.waitForResponse(response =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === path && response.ok(),
    )
    await page.getByTestId('stock-prep-project-sync-run').click()
    const [job] = await Promise.all([waitForRead(jobs),
      page.getByTestId('stock-prep-project-sync-target-prompt-confirm').click()])
    expect((await job.json()).data.result).toMatchObject({
      status: 'suspended', receivedArchive: 'available', canApply: false, dryRunToken: null, refreshHold: { holdCount: 1 },
    })
    await expect(page.getByTestId('stock-prep-sync-already-covered-by-dispatch')).toHaveCount(0)

    await page.getByTestId('stock-prep-project-batches-open').click()
    await page.getByTestId('stock-prep-project-batches-select').selectOption({ label: '第 11 批' })
    const [raw, changes, history] = await Promise.all([
      waitForRead(archive + '/received-lines'), waitForRead(archive + '/changes'), waitForRead(archive + '/dispatch-history'),
      page.getByTestId('stock-prep-project-batches-detail-open').click(),
    ])
    expect((await raw.json()).data).toMatchObject({ snapshotVersion: 11, rows: [{ specification: 'SYN-M4', receivedQuantity: 6 }] })
    expect((await changes.json()).data).toMatchObject({ baseSnapshotVersion: 10, counts: { decreased: 1, specChanged: 0 },
      rows: [{ beforeSpecification: 'SYN-M4', afterSpecification: 'SYN-M4', beforeQuantity: 8, afterQuantity: 6 }] })
    expect((await history.json()).data).toMatchObject({ snapshotVersion: 11, dispatchedCount: 0, rows: [] })

    const [planRead] = await Promise.all([
      waitForRead(project + '/refresh/change-plans/current'), page.getByTestId('stock-prep-project-sync-open-refresh-queue').click(),
    ])
    const { selectedDispatch } = (await planRead.json()).data
    expect(selectedDispatch.holds).toMatchObject([{ sourceQuantity: 6, allowedModes: ['supplement', 'independent'], candidates: [
      { basis: 7, delta: -1, effect: 'review_reduction', selection: { snapshotVersion: 11 } },
      { basis: 8, delta: -2, effect: 'review_reduction', selection: { snapshotVersion: 11,
        references: [{ recordVersion: 1 }, { recordId: SYN_INDEPENDENT_INCREMENT_RECORD_ID, recordVersion: 3 }] } },
    ] }])
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const summaries = plan.getByTestId('stock-prep-selected-reduction-summary').getByRole('listitem')
    await expect(summaries).toHaveText([
      '原需求（第 1 批） · 核对基准 7 件 · 需减 1 件，当前证据最多可减 0 件 · 受保护 4 件 · 完成情况待核对 3 件 · 待人工复核',
      '第 8 批独立需求 · 核对基准 8 件 · 需减 2 件，当前证据最多可减 0 件 · 完成情况待核对 8 件 · 待人工复核',
    ])
    await expect(plan.getByTestId('stock-prep-refresh-change-plan-records')).toContainText('原行差 +2')
    await plan.getByTestId('stock-prep-selected-dispatch-open').click()
    const panel = plan.getByTestId('stock-prep-selected-dispatch')
    await expect(panel.getByTestId('stock-prep-selected-reduction-intake')).toHaveText('本批 PLM 接收型号 SYN-M4，共 6 件。')
    const tables = panel.getByTestId('stock-prep-selected-reduction')
    await expect(tables.locator('caption')).toHaveText([
      '原需求（第 1 批） · 需减 1 件，最多可减 0 件', '第 8 批独立需求 · 需减 2 件，最多可减 0 件',
    ])
    await expect(tables.nth(0).getByRole('row').filter({ hasText: 'SYN-M1' }).getByRole('cell')).toHaveText(['4', '4', '0', '0'])
    await expect(tables.nth(0).getByRole('row').filter({ hasText: 'SYN-M2' }).getByRole('cell')).toHaveText(['3', '0', '3', '0'])
    await expect(tables.nth(1).getByRole('row').filter({ hasText: 'SYN-M4' }).getByRole('cell')).toHaveText(['8', '0', '8', '0'])
    await expect(panel.getByTestId('stock-prep-selected-reduction-gap')).toHaveText([
      /仍需核对如何减 1 件.*SYN-M2/, /仍需核对如何减 2 件.*SYN-M4/,
    ])
    await expect(panel.getByText('岗位回填进度只记录字段是否已填', { exact: false })).toBeVisible()
    const choices = panel.getByTestId('stock-prep-selected-dispatch-choice')
    await expect(choices).toHaveValue('')
    await expect(choices.locator('option:disabled').filter({ hasText: '数量减少，需复核' })).toHaveCount(2)
    await expect(choices.locator('option:not(:disabled)').filter({ hasText: '另建独立需求 · 新增 6' })).toHaveCount(1)
    await expect(panel.getByTestId('stock-prep-selected-dispatch-submit')).toBeDisabled()
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])).toEqual([['POST', jobs]])
    expectNoUnmockedRoutes(log)
  })

  test('RA-79 从减量复核手选历史基准批次，核对既有下发后返回待确认', async ({ page }) => {
    const project = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}`
    const archive = '/api/integration/stock-preparation/snapshot-batches/syn-batch-'
    const waitFor = (path: string) => page.waitForResponse(reply =>
      reply.request().method() === 'GET' && new URL(reply.url()).pathname === path, { timeout: 10_000 },
    )
    const [initialHolds, log] = await Promise.all([
      waitFor(project + '/refresh/holds'),
      openStockPrepHarness(page, {
        actor: 'puller', scenario: 'governedCoveredSupplement', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
        routes: { repeatCoveredDispatch: 'return-spec', startAfterIndependentIncrement: true, resumeIndependentReduction: true,
          dispatchTargetStatus: () => 'active' },
      }),
    ])
    const before = (await initialHolds.json()).data
    expect(before.page.holds).toMatchObject([{ id: 'syn-hold-content-0011', status: 'open', previouslyKept: false }])
    const proposal = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const openReview = proposal.getByTestId('stock-prep-selected-dispatch-open')
    await openReview.click()
    const panel = proposal.getByTestId('stock-prep-selected-dispatch')
    await expect(panel.getByTestId('stock-prep-selected-reduction-intake')).toHaveText('本批 PLM 接收型号 SYN-M4，共 6 件。')
    await expect(panel.getByTestId('stock-prep-selected-reduction').locator('caption')).toHaveText([
      '原需求（第 1 批） · 需减 1 件，最多可减 0 件',
      '第 8 批独立需求 · 需减 2 件，最多可减 0 件',
    ])
    const openHistory = panel.getByTestId('stock-prep-selected-reduction-open-history')
    await expect(openHistory).toHaveText('按批次查看')
    expect(log.calls.filter(call => call.path.includes('/snapshot-batches'))).toEqual([])
    const [listing] = await Promise.all([waitFor(project + '/snapshot-batches'), openHistory.click()])
    const { batches } = (await listing.json()).data
    expect(batches[0]).toEqual({ snapshotBatchId: 'syn-batch-0011', snapshotVersion: 11 })
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
    await expect(page.getByTestId('stock-prep-project-batches-open')).toHaveAttribute('aria-expanded', 'true')
    const picker = page.getByTestId('stock-prep-project-batches-select')
    await expect(picker).toHaveValue('')
    expect(log.calls.filter(call => call.path.startsWith(archive))).toEqual([])

    const readBatch = async (version: 8 | 10) => {
      const batchPath = archive + String(version).padStart(4, '0')
      await picker.selectOption({ label: `第 ${version} 批` })
      expect(log.calls.filter(call => call.path.startsWith(batchPath))).toEqual([])
      const [raw, changes, dispatched] = await Promise.all([
        waitFor(batchPath + '/received-lines'), waitFor(batchPath + '/changes'), waitFor(batchPath + '/dispatch-history'),
        page.getByTestId('stock-prep-project-batches-detail-open').click(),
      ])
      return Promise.all([raw, changes, dispatched].map(async response => {
        expect(response.ok()).toBe(true)
        return (await response.json()).data
      }))
    }
    expect(await readBatch(8)).toMatchObject([
      { snapshotVersion: 8, rows: [{ specification: 'SYN-M4', receivedQuantity: 7 }] },
      { snapshotVersion: 8, baseSnapshotVersion: 7 },
      { snapshotVersion: 8, dispatchedCount: 1, rows: [{ snapshotLineId: 'syn-batch-0008-line', mode: 'independent',
        comparisonQuantity: null, dispatchedQuantity: 7 }] },
    ])
    expect(await readBatch(10)).toMatchObject([
      { snapshotVersion: 10, rows: [{ specification: 'SYN-M4', receivedQuantity: 8 }] },
      { snapshotVersion: 10, baseSnapshotVersion: 9 },
      { snapshotVersion: 10, dispatchedCount: 1, rows: [{ snapshotLineId: 'syn-batch-0010-line', recordId: SYN_INDEPENDENT_INCREMENT_RECORD_ID,
        mode: 'supplement', comparisonBasisBatchVersion: 8, comparisonQuantity: 7, dispatchedQuantity: 1 }] },
    ])

    const [returned] = await Promise.all([waitFor(project + '/refresh/holds'), clickStockPrepTab(page, 'refresh-queue')])
    expect((await returned.json()).data.page.holds).toEqual(before.page.holds)
    await expect(page.getByTestId('stock-prep-refresh-project')).toHaveText(SYN_PROJECT_A)
    await expect(openReview).toBeEnabled()
    await expect(panel).toHaveCount(0)
    const detailReads = log.calls.filter(call => call.path.startsWith(archive)).map(call => call.path).sort()
    expect(detailReads).toEqual(['0008', '0010'].flatMap(version =>
      ['/changes', '/dispatch-history', '/received-lines'].map(suffix => archive + version + suffix)))
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test.describe('已下发回执的基准批次', () => {
    const archive = '/api/integration/stock-preparation/snapshot-batches/syn-batch-'
    const basisAction = 'stock-prep-history-open-dispatch-basis'

    async function openIncrement(page: Page, dispatchBasisHistory?: StockPrepRouteOptions['dispatchBasisHistory']) {
      const log = await openStockPrepHarness(page, {
        actor: 'puller', scenario: 'governedCoveredSupplement', tab: 'project-board', projectNo: SYN_PROJECT_A,
        routes: { repeatCoveredDispatch: 'return-spec', startAfterIndependentIncrement: true,
          dispatchTargetStatus: () => 'active', dispatchFillProgressStatus: () => 'visible', dispatchBasisHistory },
      })
      await page.getByTestId('stock-prep-project-batches-open').click()
      const picker = page.getByTestId('stock-prep-project-batches-select')
      await picker.selectOption({ label: '第 10 批' })
      return { log, picker }
    }

    async function readDetails(page: Page, version: '0008' | '0010') {
      const replyFor = (suffix: string) => page.waitForResponse(reply =>
        reply.request().method() === 'GET' && new URL(reply.url()).pathname === archive + version + suffix,
        { timeout: 10_000 },
      )
      const [raw, changes, dispatch] = await Promise.all([
        replyFor('/received-lines'), replyFor('/changes'), replyFor('/dispatch-history'),
        page.getByTestId('stock-prep-project-batches-detail-open').click(),
      ])
      return Promise.all([raw, changes, dispatch].map(async reply => {
        expect(reply.ok()).toBe(true)
        return (await reply.json()).data
      }))
    }

    test('RA-80 从第十批补差回执打开当前列表中的第八批，明细仍按需读取', async ({ page }) => {
      const { log, picker } = await openIncrement(page)
      const [raw10, , dispatch10] = await readDetails(page, '0010')
      expect(raw10).toMatchObject({ snapshotVersion: 10, rows: [{ specification: 'SYN-M4', receivedQuantity: 8 }] })
      expect(dispatch10).toMatchObject({ snapshotVersion: 10, registeredTarget: SYN_REGISTERED_DISPATCH_TARGET,
        rows: [{ recordId: SYN_INDEPENDENT_INCREMENT_RECORD_ID, comparisonBasisBatchVersion: 8, comparisonQuantity: 7, dispatchedQuantity: 1 }],
      })
      const history = page.getByTestId('stock-prep-dispatch-history')
      const action = history.getByTestId(basisAction)
      await expect(action).toHaveText('查看第 8 批基准')
      const beforeProgress = log.calls.length
      const [progress] = await Promise.all([
        page.waitForResponse(reply => reply.request().method() === 'POST'
          && new URL(reply.url()).pathname === SYN_DISPATCH_FILL_PROGRESS_PATH, { timeout: 10_000 }),
        page.getByTestId('stock-prep-dispatch-fill-progress-open').click(),
      ])
      expect(progress.ok()).toBe(true)
      expect(progress.request().postDataJSON()).toEqual({ recordIds: [SYN_INDEPENDENT_INCREMENT_RECORD_ID] })
      await expect(page.getByTestId('stock-prep-dispatch-fill-progress')).toContainText('本批次共 1 条已下发记录。')
      const rules = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/target/material-change-rules`
      expect(log.calls.slice(beforeProgress).map(call => [call.method, call.path])).toEqual([
        ['GET', archive + '0010/dispatch-history'], ['GET', rules],
        ['POST', SYN_DISPATCH_FILL_PROGRESS_PATH], ['GET', rules],
      ])
      const beforeJump = log.calls.length
      await action.click()
      await expect(picker).toHaveValue('syn-batch-0008')
      await expect(picker).toBeFocused()
      await expect(page.getByTestId('stock-prep-received-lines')).toHaveCount(0)
      await expect(page.getByTestId('stock-prep-batch-changes')).toHaveCount(0)
      await expect(page.getByTestId('stock-prep-dispatch-fill-progress')).toHaveCount(0)
      await expect(history).toHaveCount(0)
      expect(log.calls.slice(beforeJump)).toEqual([])

      const [raw8, , dispatch8] = await readDetails(page, '0008')
      expect(raw8).toMatchObject({ snapshotVersion: 8, rows: [{ specification: 'SYN-M4', receivedQuantity: 7 }] })
      expect(dispatch8).toMatchObject({ snapshotVersion: 8, dispatchedCount: 1,
        rows: [{ mode: 'independent', comparisonQuantity: null, dispatchedQuantity: 7 }],
      })
      await expect(action).toHaveCount(0)

      const beforeReturn = log.calls.length
      await picker.selectOption({ label: '第 10 批' })
      await expect(history).toHaveCount(0)
      expect(log.calls.slice(beforeReturn)).toEqual([])
      const [returnedRaw, , returnedDispatch] = await readDetails(page, '0010')
      expect(returnedRaw).toEqual(raw10)
      expect(returnedDispatch).toEqual(dispatch10)
      await expect(action).toHaveText('查看第 8 批基准')
      await expect(page.getByTestId('stock-prep-dispatch-fill-progress')).toHaveCount(0)
      const detailReads = log.calls.filter(call => call.path.startsWith(archive)).map(call => call.path).sort()
      expect(detailReads).toEqual(['0008', '0010', '0010'].flatMap(version =>
        ['/changes', '/dispatch-history', '/received-lines'].map(suffix => archive + version + suffix))
        .concat(archive + '0010/dispatch-history').sort())
      expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]))
        .toEqual([['POST', SYN_DISPATCH_FILL_PROGRESS_PATH]])
      expectNoUnmockedRoutes(log)
    })

    for (const [variant, description] of [['missing-batch', '基准批不在当前列表'], ['missing-registration', '回执没有登记证明']] as const) {
      test(`RA-80 ${description}时只显示下发基准文字`, async ({ page }) => {
        const { log, picker } = await openIncrement(page, variant)
        const [, , dispatch] = await readDetails(page, '0010')
        expect(dispatch.rows).toMatchObject([{ comparisonBasisBatchVersion: 8, comparisonQuantity: 7, dispatchedQuantity: 1 }])
        if (variant === 'missing-batch') {
          expect(dispatch.registeredTarget).toEqual(SYN_REGISTERED_DISPATCH_TARGET)
          await expect(picker.getByRole('option', { name: '第 8 批', exact: true })).toHaveCount(0)
        } else {
          expect(dispatch.registeredTarget).toBeUndefined()
          await expect(picker.getByRole('option', { name: '第 8 批', exact: true })).toHaveCount(1)
        }
        const history = page.getByTestId('stock-prep-dispatch-history')
        await expect(history).toContainText('第 8 批独立需求')
        await expect(history.getByTestId(basisAction)).toHaveCount(0)
        expect(log.calls.filter(call => call.path.startsWith(archive + '0008') || call.method !== 'GET')).toEqual([])
        expectNoUnmockedRoutes(log)
      })
    }
  })

  test('RA-69 暂缓第十一批后，第十二批按第八批独立需求补一件', async ({ page }) => {
    const jobs = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const refresh = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A + '/refresh'
    const dispatch = refresh + '/change-plans/dispatch-selected'
    const archive = '/api/integration/stock-preparation/snapshot-batches/syn-batch-'
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedCoveredSupplement', tab: 'project-board', projectNo: SYN_PROJECT_A,
      query: { harnessBrowserHistory: 'true' },
      routes: { repeatCoveredDispatch: 'return-spec', startAfterIndependentIncrement: true, dispatchTargetStatus: () => 'active' },
    })
    const waitFor = (method: string, path: string) => page.waitForResponse(response =>
      response.request().method() === method && new URL(response.url()).pathname === path && response.ok(),
    )
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const choices = plan.getByTestId('stock-prep-selected-dispatch-choice')
    const preview = async () => {
      await page.getByTestId('stock-prep-project-sync-run').click()
      const [job] = await Promise.all([waitFor('GET', jobs),
        page.getByTestId('stock-prep-project-sync-target-prompt-confirm').click()])
      expect((await job.json()).data.result).toMatchObject({
        status: 'suspended', receivedArchive: 'available', dryRunToken: null, canApply: false, refreshHold: { holdCount: 1 },
      })
    }
    const openQueue = async () => {
      const [holds, comparison] = await Promise.all([
        waitFor('GET', refresh + '/holds'), waitFor('GET', refresh + '/change-plans/current'),
        page.getByTestId('stock-prep-project-sync-open-refresh-queue').click(),
      ])
      return { holds: (await holds.json()).data, comparison: (await comparison.json()).data }
    }

    await preview()
    const first = await openQueue()
    const decreased = first.holds.page.holds[0]
    expect(first.comparison.selectedDispatch.holds).toMatchObject([{ sourceQuantity: 6 }])
    await expect(plan.getByTestId('stock-prep-selected-reduction-summary').getByRole('listitem')).toHaveCount(2)
    const inlineKeep = page.getByTestId('stock-prep-refresh-defer-record')
    const keep = await inlineKeep.isVisible() ? inlineKeep : page.getByTestId('stock-prep-refresh-keep')
    const keepPath = refresh + '/holds/' + decreased.id + '/keep'
    const [kept] = await Promise.all([waitFor('POST', keepPath), keep.click()])
    expect(kept.request().postDataJSON()).toEqual({
      tenantId: SYN_TENANT_ID, confirmProjectNo: SYN_PROJECT_A, holdFingerprint: decreased.fingerprint,
    })
    await expect(page.getByText('已暂缓 · 仍待确认', { exact: true })).toBeVisible()

    await clickStockPrepTab(page, 'project-board')
    await preview()
    const next = await openQueue()
    const renewed = next.holds.page.holds[0]
    expect(renewed).toMatchObject({ status: 'open', previouslyKept: false, reviewAfterDeferral: true })
    expect(renewed.id).not.toBe(decreased.id)
    await expect(page.getByTestId('stock-prep-refresh-review-after-deferral')).toHaveText('与上次暂缓相比有变化，请重新核对。')
    const { proposal, refresh: stamp, selectedDispatch } = next.comparison
    const [offer] = selectedDispatch.holds
    expect(offer).toMatchObject({ holdId: renewed.id, sourceQuantity: 9, candidates: [
      { basis: 7, delta: 2, effect: 'supplement', modelTreatmentRequired: true },
      { basis: 8, delta: 1, effect: 'supplement', modelTreatmentRequired: false },
    ] })
    const comparison = offer.candidates[1].selection
    expect(comparison).toMatchObject({ demandId: 'syn-demand-0008', snapshotVersion: 12, snapshotLineId: 'syn-batch-0012-line',
      references: first.comparison.selectedDispatch.holds[0].candidates[1].selection.references })
    expect(comparison.references).toHaveLength(2)
    expect(comparison.references).toContainEqual({ recordId: SYN_INDEPENDENT_INCREMENT_RECORD_ID, recordVersion: 3 })
    await expect(plan.getByTestId('stock-prep-refresh-change-plan-records')).toContainText('原行差 +5')
    await plan.getByTestId('stock-prep-selected-dispatch-open').click()
    await expect(choices).toHaveValue('')
    await expect(choices.locator('option').filter({ hasText: '原需求（第 1 批）' })).toHaveText(
      '原需求（第 1 批） · 保留原有各型号共 7 · 新增 SYN-M4 × 2',
    )
    const selected = '第 8 批独立需求 · 基准数量 8 · 补差新增 1'
    await choices.selectOption({ label: selected })
    await expect(plan.getByTestId('stock-prep-selected-dispatch-basis')).toHaveText(selected)
    await expect(plan.getByTestId('stock-prep-selected-dispatch-project-no')).toHaveValue('')
    await expect(plan.getByTestId('stock-prep-selected-dispatch-submit')).toBeDisabled()
    await plan.getByTestId('stock-prep-selected-dispatch-project-no').fill(SYN_PROJECT_A)
    const [sent] = await Promise.all([waitFor('POST', dispatch), plan.getByTestId('stock-prep-selected-dispatch-submit').click()])
    expect(sent.request().postDataJSON()).toEqual({
      tenantId: SYN_TENANT_ID, confirmProjectNo: SYN_PROJECT_A, holdIds: proposal.holdIds, deferredHoldIds: [],
      holdSetFingerprint: proposal.holdSetFingerprint, planFingerprint: proposal.planFingerprint,
      sourceContentDigest: proposal.sourceContentDigest, decisionVersion: stamp.decisionVersion, readReceipt: next.holds.readReceipt.id,
      disposition: { holdId: renewed.id, mode: 'supplement', comparisonSelection: comparison },
    })
    expect((await sent.json()).data.receipt).toMatchObject({ recordId: SYN_RENEWED_INCREMENT_RECORD_ID, quantity: 1, mode: 'supplement' })

    const pending = page.getByTestId('stock-prep-harness-multitable-destination')
    const openVerifiedRow = async (button: Locator) => {
      const since = log.calls.length
      await button.click()
      await expect(pending).toHaveAttribute('data-sheet-id', SYN_REGISTERED_DISPATCH_TARGET.sheetId)
      await expect(pending).toHaveAttribute('data-view-id', SYN_REGISTERED_TODO_VIEW_ID)
      await expect(pending).toHaveAttribute('data-record-id', SYN_RENEWED_INCREMENT_RECORD_ID)
      expectPendingDestinationReads(log, since)
    }
    await expect(page.getByTestId('stock-prep-refresh-notice')).toContainText('新增数量 1')
    await openVerifiedRow(page.getByTestId('stock-prep-dispatched-todo'))
    await page.goBack()
    await clickStockPrepTab(page, 'project-board')
    await page.getByTestId('stock-prep-project-batches-open').click()
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const loadBatch = async (version: 11 | 12) => {
      const path = archive + '00' + version
      await picker.selectOption({ label: `第 ${version} 批` })
      return Promise.all([waitFor('GET', path + '/received-lines'), waitFor('GET', path + '/changes'),
        waitFor('GET', path + '/dispatch-history'), page.getByTestId('stock-prep-project-batches-detail-open').click()])
    }
    const [oldRaw, , oldHistory] = await loadBatch(11)
    expect((await oldRaw.json()).data).toMatchObject({ rows: [{ specification: 'SYN-M4', receivedQuantity: 6 }],
      standaloneDeferrals: [{ snapshotLineId: 'syn-batch-0011-line' }] })
    await expect(page.getByTestId('stock-prep-standalone-deferral')).toContainText('已暂缓')
    expect((await oldHistory.json()).data).toMatchObject({ snapshotVersion: 11, dispatchedCount: 0, rows: [] })

    const [raw, changes, history] = await loadBatch(12)
    expect((await raw.json()).data).toMatchObject({ rows: [{ specification: 'SYN-M4', receivedQuantity: 9 }] })
    expect((await changes.json()).data).toMatchObject({ baseSnapshotVersion: 11, counts: { increased: 1, specChanged: 0 },
      rows: [{ beforeQuantity: 6, afterQuantity: 9 }] })
    await expect(page.getByTestId('stock-prep-batch-changes-baseline')).toHaveText('与 PLM 第 11 批比较')
    await expect(page.getByTestId('stock-prep-batch-changes')).toContainText('6 → 9 件 +3')
    expect((await history.json()).data).toMatchObject({ snapshotVersion: 12, dispatchedCount: 1, rows: [{
      recordId: SYN_RENEWED_INCREMENT_RECORD_ID, receivedQuantity: 9, comparisonQuantity: 8,
      comparisonBasisBatchVersion: 8, dispatchedQuantity: 1,
    }] })
    const historyTable = page.getByTestId('stock-prep-dispatch-history')
    await expect(historyTable).toContainText('第 8 批独立需求')
    await expect(historyTable.getByTestId('stock-prep-dispatch-received-model')).toHaveText('型号 SYN-M4')
    await openVerifiedRow(historyTable.getByTestId('stock-prep-dispatch-open-record'))
    expect(log.calls.filter(call => call.method !== 'GET').map(call => call.path)).toEqual([jobs, keepPath, jobs, dispatch])
    expectNoUnmockedRoutes(log)
  })

  test('RA-64 回填岗位仅打开当前项目核实的待填写视图', async ({ page }) => {
    const targetPath = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/target`
    const contextPath = '/api/multitable/context'
    const { sheetId } = SYN_REGISTERED_DISPATCH_TARGET
    const viewId = SYN_REGISTERED_TODO_VIEW_ID
    const log = await openStockPrepHarness(page, {
      actor: 'filler', scenario: 'governedCoveredSupplement', tab: 'project-board', projectNo: SYN_PROJECT_A,
      query: { harnessBrowserHistory: 'true' }, routes: { repeatCoveredDispatch: true },
    })
    let canAccess = false
    const contexts: Array<{ method: string; sheet: string | null; view: string | null }> = []
    await routeStockPrepApi(page, url => url.pathname === contextPath, async route => {
      const url = new URL(route.request().url())
      contexts.push({ method: route.request().method(), sheet: url.searchParams.get('sheetId'), view: url.searchParams.get('viewId') })
      await route.fulfill({ status: 200, json: { ok: true, data: {
        sheet: { id: sheetId }, capabilities: { canRead: true },
        views: [{ id: viewId, sheetId, type: 'grid', config: { stockPreparation: { todoView: { logicalId: 'prep-todo' } } } }],
        viewPermissions: { [viewId]: { canAccess } },
      } } })
    })
    const pending = page.getByTestId('stock-prep-project-target-open-todo')
    const status = page.getByTestId('stock-prep-project-target-todo-status')
    const ordinary = page.getByTestId('stock-prep-project-board-open-multitable')
    const destination = page.getByTestId('stock-prep-harness-multitable-destination')
    await expect(pending).toHaveText('打开待填写')
    await expect(ordinary).toBeVisible()
    await expect(page.getByTestId('stock-prep-tab-refresh-queue')).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-project-batches-open')).toHaveCount(0)
    expect(contexts).toEqual([])
    const initial = log.count('GET', targetPath)

    await pending.click()
    await expect(status).toHaveText('暂时无法打开待填写视图，请核对表格访问权限。')
    await expect(destination).toHaveCount(0)
    await expect(ordinary).toBeVisible()
    expect(log.count('GET', targetPath)).toBe(initial + 1)

    canAccess = true
    await pending.click()
    await expect(destination).toHaveAttribute('data-sheet-id', sheetId)
    await expect(destination).toHaveAttribute('data-view-id', viewId)
    await expect(destination).toHaveAttribute('data-record-id', '')
    expect(log.count('GET', targetPath)).toBe(initial + 2)
    expect(contexts).toEqual([
      { method: 'GET', sheet: sheetId, view: viewId },
      { method: 'GET', sheet: sheetId, view: viewId },
    ])
    expect(log.calls.filter(call => /snapshot-batches|refresh\/holds|material-change-rules/.test(call.path))).toEqual([])
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-83 选中一条补差物料后采购登记、刷新仓库核实并撤回，不改表格数量', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'filler', scenario: 'governedCoveredSupplement', tab: 'project-board', projectNo: SYN_PROJECT_A,
      query: { harnessBrowserHistory: 'true', harnessExecutionGrid: 'true' },
      routes: { repeatCoveredDispatch: true, dispatchTargetStatus: () => 'active' },
    })
    const { sheetId, registrationId } = SYN_REGISTERED_DISPATCH_TARGET
    const path = '/api/multitable/sheets/' + sheetId + '/stock-prep-execution-checks'
    const record = { recordId: SYN_DISPATCH_RECORD_ID, recordVersion: 4 }
    const basis = { ...record, registrationId, snapshotBatchId: 'syn-batch-0003', snapshotVersion: 3 }
    const requests: Array<[string, unknown]> = []
    let revision = 0
    let procurement: number | null = null
    let warehouse: number | null = null
    await routeStockPrepApi(page, url => [SYN_DISPATCH_FILL_PROGRESS_PATH, path, path + '/read'].includes(url.pathname), async route => {
      const request = route.request()
      const url = new URL(request.url())
      if (request.method() !== 'POST' || url.search) return route.fallback()
      const body = request.postDataJSON()
      const reply = (data: object) => route.fulfill({ json: { ok: true, data } })
      if (url.pathname === SYN_DISPATCH_FILL_PROGRESS_PATH) {
        const ids: string[] = body.recordIds
        return reply({ available: true, sheetId, executionCheckAvailable: ids.length === 1 && ids[0] === record.recordId,
          rows: ids.map(id => ({ id, version: id === record.recordId ? 4 : 1 })),
          roles: [{ stepKey: 'process', mine: true, fieldIds: ['procurement'], pendingIds: ids },
            { stepKey: 'planning', mine: false, fieldIds: ['warehouse'], pendingIds: ids }] })
      }
      requests.push([url.pathname, body])
      if (url.pathname === path) {
        procurement = body.action === 'withdraw' ? null : body.quantity
        revision++
      }
      return reply({ available: true, sheetId, ...basis, revision, componentSpec: 'SYN-M2', totalQuantity: 2, designUnit: '件',
        status: procurement === null || warehouse === null ? 'pending' : procurement === warehouse ? 'matched' : 'conflict',
        roles: [
          { role: 'procurement', quantity: procurement, canConfirm: procurement === null, canWithdraw: procurement !== null },
          { role: 'warehouse', quantity: warehouse, canConfirm: false, canWithdraw: false },
        ] })
    })
    await page.getByTestId('stock-prep-project-target-open-todo').click()
    const panel = page.getByTestId('stock-prep-light-fill')
    const open = panel.getByRole('button', { name: '核实未执行数量' })
    const row = page.getByRole('row').filter({ hasText: 'SYN-M2' })
    await expect(panel).toContainText('本页 · 参与统计 2 行')
    await expect(open).toHaveCount(0)
    const original = await row.innerText()
    await row.locator('.meta-grid__check-col input').check()
    await expect(panel).toContainText('选中行 · 参与统计 1 行')
    await expect(open).toBeVisible()
    expect(requests).toEqual([])
    await open.click()
    await expect(panel).toContainText('第 3 批')
    await expect(panel).toContainText('型号 SYN-M2 · 原总量 2 件')
    await expect(panel.locator('[data-check-role="warehouse"] button')).toHaveCount(0)
    const input = panel.getByRole('textbox', { name: '采购 · 未执行数量' })
    const confirm = panel.getByRole('button', { name: '登记数量' })
    await input.fill('3')
    await expect(confirm).toBeDisabled()
    await input.fill('2')
    await confirm.click()
    await expect(panel.locator('[data-check-role="procurement"]')).toContainText('已核实 2 件')
    await expect(panel.getByRole('status')).toHaveText('等待岗位核实')
    // The second handler submits independently. Only a new read can expose that confirmation here.
    warehouse = 2
    revision++
    await panel.getByRole('button', { name: '刷新核实记录' }).click()
    await expect(panel.getByRole('status')).toHaveText('两岗数量相符')
    await expect(panel.locator('[data-check-role="warehouse"]')).toContainText('已核实 2 件')
    await panel.getByRole('button', { name: '撤回我的记录' }).click()
    await expect(panel.getByRole('status')).toHaveText('等待岗位核实')
    await expect(input).toHaveValue('')
    await expect(panel.locator('[data-check-role="warehouse"]')).toContainText('已核实 2 件')
    await expect(row).toHaveText(original, { useInnerText: true })
    expect(requests).toEqual([
      [path + '/read', record],
      [path, { ...basis, expectedRevision: 0, role: 'procurement', action: 'confirm', quantity: 2 }],
      [path + '/read', record],
      [path, { ...basis, expectedRevision: 2, role: 'procurement', action: 'withdraw' }],
    ])
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-66 登记表换绑后先重新核对，再由回填人员打开新视图', async ({ page }) => {
    const targetPath = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/target`
    const contextPath = '/api/multitable/context'
    const replacement = { sheetId: 'syn-sheet-rebuilt', viewId: 'syn-view-rebuilt', todoViewId: 'syn-todo-rebuilt' }
    const log = await openStockPrepHarness(page, {
      actor: 'filler', scenario: 'governedCoveredSupplement', tab: 'project-board', projectNo: SYN_PROJECT_A,
      query: { harnessBrowserHistory: 'true' }, routes: { repeatCoveredDispatch: true },
    })
    const pending = page.getByTestId('stock-prep-project-target-open-todo')
    const recheck = page.getByTestId('stock-prep-project-target-recheck')
    const result = page.getByTestId('stock-prep-project-target-recheck-status')
    const destination = page.getByTestId('stock-prep-harness-multitable-destination')
    await expect(pending).toBeVisible()
    await expect(recheck).toHaveCount(0)
    const reads: Array<[string, string]> = []
    const contexts: Array<[string | null, string | null]> = []
    await routeStockPrepApi(page, url => url.pathname === targetPath, route => {
      reads.push([route.request().method(), new URL(route.request().url()).pathname])
      return route.fulfill({ json: { ok: true, data: {
        projectNo: SYN_PROJECT_A, status: 'active', ...replacement, may: { create: false, archive: false, restore: false },
      } } })
    })
    await routeStockPrepApi(page, url => url.pathname === contextPath, route => {
      const url = new URL(route.request().url())
      reads.push([route.request().method(), url.pathname])
      contexts.push([url.searchParams.get('sheetId'), url.searchParams.get('viewId')])
      const { sheetId, todoViewId } = replacement
      return route.fulfill({ json: { ok: true, data: {
        sheet: { id: sheetId }, capabilities: { canRead: true },
        views: [{ id: todoViewId, sheetId, type: 'grid', config: { stockPreparation: { todoView: { logicalId: 'prep-todo' } } } }],
        viewPermissions: { [todoViewId]: { canAccess: true } },
      } } })
    })

    await pending.click()
    await expect(recheck).toHaveText('重新核对登记表')
    await expect(destination).toHaveCount(0)
    expect(reads).toEqual([['GET', targetPath]])

    await recheck.click()
    await expect(result).toHaveAttribute('data-recheck-state', 'active')
    await expect(result).toContainText('请再次点击「打开待填写」')
    await expect(destination).toHaveCount(0)
    await expect(pending).toBeEnabled()
    expect(reads).toEqual([['GET', targetPath], ['GET', targetPath]])

    await pending.click()
    await expect(destination).toHaveAttribute('data-sheet-id', replacement.sheetId)
    await expect(destination).toHaveAttribute('data-view-id', replacement.todoViewId)
    await expect(destination).toHaveAttribute('data-record-id', '')
    expect(contexts).toEqual([[replacement.sheetId, replacement.todoViewId]])
    expect(reads).toEqual([['GET', targetPath], ['GET', targetPath], ['GET', targetPath], ['GET', contextPath]])
    expect(log.calls.filter(call => call.method !== 'GET' || /snapshot-batches|refresh\/holds|material-change-rules/.test(call.path))).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  for (const [kind, label, state] of [
    ['archived', '登记归档', 'archived'],
    ['withdrawn', '撤回登记访问权限', 'unavailable'],
    ['other-project', '响应回传另一项目', 'unavailable'],
  ] as const) {
    test(`RA-67 重新核对遇到${label}时留在项目页`, async ({ page }) => {
      const targetPath = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/target`
      const log = await openStockPrepHarness(page, {
        actor: 'filler', scenario: 'governedCoveredSupplement', tab: 'project-board', projectNo: SYN_PROJECT_A,
        query: { harnessBrowserHistory: 'true' }, routes: { repeatCoveredDispatch: true },
      })
      const pending = page.getByTestId('stock-prep-project-target-open-todo')
      const recheck = page.getByTestId('stock-prep-project-target-recheck')
      const result = page.getByTestId('stock-prep-project-target-recheck-status')
      const statusSection = page.getByTestId('stock-prep-project-target-status')
      const destination = page.getByTestId('stock-prep-harness-multitable-destination')
      await expect(pending).toBeVisible()

      const requests: string[] = []
      let attemptedContext = false
      page.on('request', request => {
        if (new URL(request.url()).pathname === '/api/multitable/context') attemptedContext = true
      })
      await routeStockPrepApi(page, url => url.pathname === targetPath, route => {
        requests.push(route.request().method())
        if (kind === 'withdrawn') {
          return route.fulfill({ status: 403, json: { ok: false, error: { code: 'FORBIDDEN' } } })
        }
        return route.fulfill({ json: { ok: true, data: {
          projectNo: kind === 'archived' ? SYN_PROJECT_A : SYN_PROJECT_B,
          status: kind === 'archived' ? 'archived' : 'active', sheetId: SYN_REGISTERED_DISPATCH_TARGET.sheetId,
          viewId: 'syn-view-a', todoViewId: SYN_REGISTERED_TODO_VIEW_ID, may: { create: false, archive: false, restore: false },
        } } })
      })

      await pending.click()
      await expect(recheck).toBeVisible()
      await recheck.click()
      await expect(result).toHaveAttribute('data-recheck-state', state)
      await expect(pending).toHaveCount(0)
      await expect(destination).toHaveCount(0)
      if (kind === 'archived') {
        await expect(statusSection).toHaveAttribute('data-target-status', 'archived')
      } else {
        await expect(statusSection).toHaveCount(0)
        await expect(page.getByTestId('stock-prep-project-board-open-multitable')).toHaveCount(0)
      }
      expect(requests).toEqual(['GET', 'GET'])
      expect(attemptedContext).toBe(false)
      expect(log.calls.filter(call => call.method !== 'GET' || /snapshot-batches|refresh\/holds|material-change-rules/.test(call.path))).toEqual([])
      expectNoUnmockedRoutes(log)
    })
  }

  test('RA-26 同一页核对 12 条不同处置的物料，无需逐条打开', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedMixedReview', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
    })
    const plan = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const table = plan.getByTestId('stock-prep-refresh-change-plan-records')
    const grouped = plan.getByTestId('stock-prep-material-batch-review')
    await expect(grouped).toHaveText('本页 12 条物料可在下表一起核对，无需逐条打开。')
    await expect(table.getByTestId('stock-prep-refresh-defer-record')).toHaveCount(12)
    await expect(plan.getByTestId('stock-prep-material-filter-must')).toHaveText('必须确认 5')
    await expect(plan.getByTestId('stock-prep-material-filter-warn')).toHaveText('提示变化 4')
    await expect(plan.getByTestId('stock-prep-material-filter-log')).toHaveText('仅记录 3')
    await expect(table.getByText('含未识别字段')).toBeVisible()
    await expect(table.getByText('SYN-NAME-01A')).toHaveCount(0)

    await plan.getByTestId('stock-prep-fields-toggle').click()
    await expect(table.getByText('SYN-NAME-01A')).toBeVisible()
    await expect(table.getByTestId('stock-prep-refresh-change-plan-row')).toHaveCount(20)
    await plan.getByTestId('stock-prep-material-filter-warn').click()
    await expect(grouped).toHaveCount(0)
    await expect(plan.getByTestId('stock-prep-material-filter-summary')).toContainText('4 / 12')
    await expect(table.getByTestId('stock-prep-refresh-defer-record')).toHaveCount(4)
    await expect(plan.getByTestId('stock-prep-refresh-change-plan-confirm')).toBeDisabled()

    await plan.getByTestId('stock-prep-material-filter-clear').click()
    await expect(grouped).toBeVisible()
    await expect(table.getByTestId('stock-prep-refresh-defer-record')).toHaveCount(12)
    expect(log.count('GET', '/refresh/holds')).toBe(1)
    expect(log.count('GET', '/refresh/change-plans/current')).toBe(1)
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-30 同一 PLM 规格变化按订单规则核对，字段配置收在更多，数量仍必须确认', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedMixedReview', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
    })
    const comparison = page.getByTestId('stock-prep-project-material-change-rules-status')
    const more = comparison.getByRole('button', { name: '更多', exact: true })
    const rows = page.getByTestId('stock-prep-refresh-change-plan-records').getByTestId('stock-prep-refresh-change-plan-row')
    const specSuggestions = rows.filter({ hasText: 'SYN-M1' }).filter({ hasText: 'SYN-M2' })
      .getByTestId('stock-prep-material-suggestion').locator('[data-level]')
    const quantityLevels = rows.filter({ hasText: '总用量' }).getByTestId('stock-prep-field-level')
    const customize = comparison.getByRole('button', { name: '改名或自定义字段' })

    await expect(comparison.getByRole('heading', { name: '物料变更对照' })).toBeVisible()
    await expect(page.getByTestId('stock-prep-refresh-project')).toHaveText(SYN_PROJECT_A)
    await expect(comparison.getByText('本单规格提示', { exact: true })).toBeVisible()
    await expect(more).toHaveAttribute('aria-expanded', 'false')
    await expect(customize).toHaveCount(0)
    await expect(specSuggestions).toHaveText(Array(4).fill('提示变化'))
    await expect(quantityLevels).toHaveText(Array(4).fill('必须确认'))

    const openOrder = async (projectNo: string) => {
      await clickStockPrepTab(page, 'home')
      const card = page.locator(`[data-testid="stock-prep-operator-home-card"][data-project-no="${projectNo}"]`)
      await card.getByTestId('stock-prep-operator-home-pull-action').click()
      await expect(page.getByTestId('stock-prep-refresh-project')).toHaveText(projectNo)
    }
    await openOrder(SYN_PROJECT_B)
    await expect(comparison.getByText('本单规格必核对', { exact: true })).toBeVisible()
    await expect(more).toHaveAttribute('aria-expanded', 'false')
    await expect(customize).toHaveCount(0)
    await expect(specSuggestions).toHaveText(Array(4).fill('必须确认'))
    await expect(quantityLevels).toHaveText(Array(4).fill('必须确认'))

    await more.click()
    await expect(customize).toBeVisible()
    await customize.click()
    await expect(comparison.getByRole('combobox', { name: '规格变更' })).toHaveValue('must')
    const quantityRule = comparison.getByRole('combobox', { name: '数量变更' })
    await expect(quantityRule).toBeDisabled()
    await expect(quantityRule.getByRole('option')).toHaveText(['必须确认'])

    await openOrder(SYN_PROJECT_A)
    await expect(more).toHaveAttribute('aria-expanded', 'false')
    await expect(specSuggestions).toHaveText(Array(4).fill('提示变化'))
    expect(log.calls.filter(call => call.path.endsWith('/target/material-change-rules')).map(call => call.path.split('/').at(-3)))
      .toEqual([SYN_PROJECT_A, SYN_PROJECT_B, SYN_PROJECT_A])
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-71 保存本单版本字段规则后，当前处置更新，已下发批次明细保持原样', async ({ page }) => {
    const project = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A
    const rules = project + '/target/material-change-rules'
    const currentPath = project + '/refresh/change-plans/current'
    const jobs = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const batch = '/api/integration/stock-preparation/snapshot-batches/syn-batch-0010'
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedCoveredSupplement', tab: 'project-board', projectNo: SYN_PROJECT_A,
      routes: { repeatCoveredDispatch: 'return-spec', startAfterIndependentIncrement: true,
        editableVersionDisposition: true, dispatchTargetStatus: () => 'active' },
    })
    const read = async (path: string, method = 'GET') => {
      const response = await page.waitForResponse(reply =>
        reply.request().method() === method && new URL(reply.url()).pathname === path
          && (path !== jobs || reply.status() !== 404),
        { timeout: 10_000 },
      )
      expect(response.ok(), `${method} ${path} returned ${response.status()}`).toBe(true)
      return response
    }
    const loadTenthBatch = async () => {
      await page.getByTestId('stock-prep-project-batches-open').click()
      await page.getByTestId('stock-prep-project-batches-select').selectOption({ label: '第 10 批' })
      const [raw, changes, dispatch] = await Promise.all([
        read(batch + '/received-lines'), read(batch + '/changes'), read(batch + '/dispatch-history'),
        page.getByTestId('stock-prep-project-batches-detail-open').click(),
      ])
      await expect(page.getByTestId('stock-prep-dispatch-received-model')).toHaveText('型号 SYN-M4')
      await expect(page.getByTestId('stock-prep-dispatch-history')).toContainText('第 8 批独立需求')
      return Promise.all([raw, changes, dispatch].map(async response => (await response.json()).data))
    }
    const before = await loadTenthBatch()
    expect(before).toMatchObject([
      { snapshotVersion: 10, rows: [{ specification: 'SYN-M4', receivedQuantity: 8 }] },
      { baseSnapshotVersion: 9, counts: { increased: 1, specChanged: 1 } },
      { snapshotVersion: 10, dispatchedCount: 1, rows: [{ recordId: SYN_INDEPENDENT_INCREMENT_RECORD_ID,
        mode: 'supplement', comparisonBasisBatchVersion: 8, comparisonQuantity: 7, dispatchedQuantity: 1 }] },
    ])

    await page.getByTestId('stock-prep-project-sync-run').click()
    await Promise.all([read(jobs), page.getByTestId('stock-prep-project-sync-target-prompt-confirm').click()])
    const [oldPlan] = await Promise.all([read(currentPath), page.getByTestId('stock-prep-project-sync-open-refresh-queue').click()])
    expect((await oldPlan.json()).data.materialRulesBinding.version).toBe(0)
    const comparison = page.getByTestId('stock-prep-project-material-change-rules-status')
    const records = page.getByTestId('stock-prep-refresh-change-plan-records')
    const fieldLevel = (field: string) => records.getByRole('cell', { name: new RegExp(`^${field} `) })
      .getByTestId('stock-prep-field-level')
    await page.getByTestId('stock-prep-fields-toggle').click()
    await expect(fieldLevel('源版本')).toHaveText('提示变化')
    await expect(fieldLevel('总用量')).toHaveText('必须确认')

    await comparison.getByRole('button', { name: '更多', exact: true }).click()
    await comparison.getByRole('button', { name: '改名或自定义字段' }).click()
    const versionRule = comparison.getByRole('combobox', { name: '版本变更', exact: true })
    await expect(versionRule).toHaveValue('warn')
    await versionRule.selectOption('must')
    await comparison.getByRole('button', { name: '应用到本项目预览' }).click()
    const [save] = await Promise.all([read(rules, 'POST'), comparison.getByTestId('stock-prep-project-material-change-rules-set').click()])
    expect((await save.json()).data).toMatchObject({ version: 1, written: true,
      rules: { active: { preset: 'std', overrides: { version_changed: 'must' } }, saved: [] },
    })
    await expect(comparison.getByText('已保存到本订单，仅用于变更分级。', { exact: true })).toBeVisible()

    const [newPlan] = await Promise.all([
      read(currentPath), page.getByTestId('stock-prep-refresh-holds').click(),
    ])
    expect((await newPlan.json()).data.materialRulesBinding.version).toBe(1)
    await expect(fieldLevel('源版本')).toHaveText('必须确认')
    await expect(fieldLevel('总用量')).toHaveText('必须确认')

    await clickStockPrepTab(page, 'project-board')
    expect(await loadTenthBatch()).toEqual(before)
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])).toEqual([
      ['POST', jobs], ['POST', rules],
    ])
    expectNoUnmockedRoutes(log)
  })

  test('RA-72 第二批名称和版本单独暂缓，第三批版本再变时重新待确认', async ({ page }) => {
    const queue = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh`
    const jobs = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const snapshot = '/api/integration/stock-preparation/snapshot-batches/syn-batch-000'
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedSpecOnly', tab: 'project-board', projectNo: SYN_PROJECT_A,
      routes: { deferredNameVersion: true, dispatchTargetStatus: () => 'active' },
    })
    const waitFor = (path: string, method = 'GET') => page.waitForResponse(response =>
      response.request().method() === method && new URL(response.url()).pathname === path && response.ok(),
      { timeout: 10_000 },
    )
    const preview = async () => {
      await page.getByTestId('stock-prep-project-sync-run').click()
      const [result] = await Promise.all([
        waitFor(jobs), page.getByTestId('stock-prep-project-sync-target-prompt-confirm').click(),
      ])
      expect((await result.json()).data.result).toMatchObject({
        receivedArchive: 'available', status: 'suspended', dryRunToken: null, refreshHold: { holdCount: 1 },
      })
    }
    const openQueue = async () => {
      const [holds, plan] = await Promise.all([
        waitFor(queue + '/holds'), waitFor(queue + '/change-plans/current'),
        page.getByTestId('stock-prep-project-sync-open-refresh-queue').click(),
      ])
      const data = (await holds.json()).data
      expect(data.page.holds).toHaveLength(1)
      expect((await plan.json()).data).toMatchObject({ current: { confirmed: null, written: null },
        proposal: { holdIds: [data.page.holds[0].id] },
      })
      return data.page.holds[0]
    }
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const deferral = page.getByTestId('stock-prep-standalone-deferral')
    const rawRow = page.getByTestId('stock-prep-received-lines').getByRole('row').filter({ hasText: 'SYN-PART-0001' })
    const loadBatch = async (version: 2 | 3) => {
      await picker.selectOption('syn-batch-000' + version)
      const [raw, dispatched] = await Promise.all([
        waitFor(snapshot + version + '/received-lines'), waitFor(snapshot + version + '/dispatch-history'),
        page.getByTestId('stock-prep-project-batches-detail-open').click(),
      ])
      expect((await dispatched.json()).data).toEqual({ snapshotBatchId: 'syn-batch-000' + version, snapshotVersion: version,
        dispatchedCount: 0, rows: [],
      })
      await expect(rawRow.getByRole('cell')).toHaveText(['SYN-PART-0001', 'SYN-NAME-B', 'SYN-M1', '4', '件'])
      const revisionToggle = page.getByTestId('stock-prep-received-source-version-toggle')
      await expect(revisionToggle).toHaveAttribute('aria-expanded', 'false')
      const callsBeforeReveal = log.calls.length
      await revisionToggle.click()
      await expect(revisionToggle).toHaveAttribute('aria-expanded', 'true')
      await expect(page.getByRole('columnheader', { name: 'PLM 源版本', exact: true })).toBeVisible()
      await expect(rawRow.getByTestId('stock-prep-received-source-version')).toHaveText('SYN-V' + version)
      expect(log.calls.slice(callsBeforeReveal)).toEqual([])
      await expect(page.getByText('本批次暂无已下发记录。', { exact: true })).toBeVisible()
      const received = (await raw.json()).data
      expect(received.rows).toMatchObject([{ sourceVersion: 'SYN-V' + version }])
      return received
    }

    await preview()
    await page.getByTestId('stock-prep-project-batches-open').click()
    const original = await loadBatch(2)
    expect(original.standaloneDeferrals).toBeUndefined()
    const first = await openQueue()
    const nameChange = { before: 'SYN-NAME-A', after: 'SYN-NAME-B' }
    expect(first).toMatchObject({ status: 'open', previouslyKept: false })
    expect(first.contentChanges[0].fields).toEqual({ componentName: nameChange, sourceVersion: { before: 'SYN-V1', after: 'SYN-V2' } })
    await page.getByTestId('stock-prep-refresh-hold-details').click()
    const hold = page.getByTestId('stock-prep-refresh-hold').filter({ hasText: 'SYN-PART-0001' })
    const keep = queue + '/holds/' + first.id + '/keep'
    const [accepted] = await Promise.all([waitFor(keep, 'POST'), hold.getByRole('button', { name: '暂不处理', exact: true }).click()])
    expect(accepted.request().postDataJSON()).toEqual({
      tenantId: SYN_TENANT_ID, confirmProjectNo: SYN_PROJECT_A, holdFingerprint: first.fingerprint,
    })
    expect((await accepted.json()).data).toEqual({ kept: true, holdId: first.id })
    await expect(page.getByTestId('stock-prep-refresh-notice')).toContainText('已列入暂缓清单')

    await clickStockPrepTab(page, 'project-board')
    await preview()
    const next = await openQueue()
    expect(next.id).not.toBe(first.id)
    expect(next).toMatchObject({ status: 'open', previouslyKept: false, reviewAfterDeferral: true })
    expect(next.contentChanges[0].fields).toEqual({ componentName: nameChange, sourceVersion: { before: 'SYN-V1', after: 'SYN-V3' } })
    const proposal = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    await expect(proposal.getByTestId('stock-prep-refresh-review-after-deferral')).toHaveText('与上次暂缓相比有变化，请重新核对。')
    await expect(proposal.getByTestId('stock-prep-refresh-defer-record')).toBeEnabled()
    await expect(proposal.getByTestId('stock-prep-refresh-change-plan-records')).toContainText('SYN-V3')

    await clickStockPrepTab(page, 'project-board')
    await page.getByTestId('stock-prep-project-batches-open').click()
    const newestRaw = await loadBatch(3)
    expect(newestRaw.standaloneDeferrals).toBeUndefined()
    await expect(deferral).toHaveCount(0)
    expect(await loadBatch(2)).toEqual({ ...original,
      standaloneDeferrals: [{ snapshotLineId: 'syn-batch-0002-line-a', deferredAt: SYN_NAME_VERSION_DEFERRED_AT }],
    })
    await expect(deferral).toHaveCount(1)
    await expect(deferral).toContainText('已暂缓')
    await expect(deferral.locator('time')).toHaveAttribute('datetime', SYN_NAME_VERSION_DEFERRED_AT)
    const callsBeforeLocate = log.calls.length
    await page.getByTestId('stock-prep-locate-received-line').click()
    await expect(rawRow).toHaveAttribute('data-received-line', 'syn-batch-0002-line-a')
    await expect(rawRow).toBeFocused()
    expect(log.calls.slice(callsBeforeLocate)).toEqual([])
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])).toEqual([
      ['POST', jobs], ['POST', keep], ['POST', jobs],
    ])
    expectNoUnmockedRoutes(log)
  })

  test('RA-73 两个订单同名物料的归档版本、暂缓和原行定位各自保留', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedMixedReview', tab: 'home', routes: { overlappingArchivedProjects: true },
    })
    const board = page.getByTestId('stock-prep-project-board')
    const openBatches = page.getByTestId('stock-prep-project-batches-open')
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const raw = page.getByTestId('stock-prep-received-lines')
    const versionToggle = page.getByTestId('stock-prep-received-source-version-toggle')
    const deferral = page.getByTestId('stock-prep-standalone-deferral')
    const processing = page.getByTestId('stock-prep-protected-spec-reviews')
    const deferFilter = page.getByTestId('stock-prep-processing-deferred-filter')
    const written = page.getByTestId('stock-prep-applied-name-review')
    const locate = page.getByTestId('stock-prep-locate-received-line')
    const row = raw.getByRole('row').filter({ hasText: 'SYN-PART-0001' })
    const batchA = 'syn-overlap-a-batch-0002'
    const batchB = 'syn-overlap-b-batch-0002'
    const rawPath = (id: string) => `/api/integration/stock-preparation/snapshot-batches/${id}/received-lines`
    const openProject = async (projectNo: string) => {
      const card = page.locator(`[data-testid="stock-prep-operator-home-card"][data-project-no="${projectNo}"]`)
      await card.getByTestId('stock-prep-operator-home-card-open').click()
      await expect(board).toBeVisible()
      await expect(openBatches).toHaveAttribute('aria-expanded', 'false')
      await expect(raw).toHaveCount(0)
      await expect(deferral).toHaveCount(0)
      await expect(locate).toHaveCount(0)
      await expect(versionToggle).toHaveCount(0)
    }
    const readBatch = async (batchId: string, otherBatchId: string, lineId: string) => {
      await openBatches.click()
      await expect(picker.locator(`option[value="${otherBatchId}"]`)).toHaveCount(0)
      await picker.selectOption({ label: '第 2 批' })
      await expect(picker).toHaveValue(batchId)
      const [response] = await Promise.all([
        page.waitForResponse(reply => reply.request().method() === 'GET' && new URL(reply.url()).pathname === rawPath(batchId),
          { timeout: 10_000 }),
        page.getByTestId('stock-prep-received-lines-load').click(),
      ])
      expect(response.ok()).toBe(true)
      const data = (await response.json()).data
      expect(data).toMatchObject({ snapshotBatchId: batchId, snapshotVersion: 2 })
      expect(data.rows[0].snapshotLineId).toBe(lineId)
      await expect(row).toHaveAttribute('data-received-line', lineId)
      await expect(row.getByRole('cell')).toHaveText(['SYN-PART-0001', 'SYN-SHARED-NAME', 'SYN-M1', '4', '件'])
      await expect(row).not.toBeFocused()
      await expect(versionToggle).toHaveAttribute('aria-expanded', 'false')
      await versionToggle.click()
      return data
    }
    const firstLine = 'syn-overlap-a-line-0002'
    const secondLine = 'syn-overlap-b-line-0002'
    const verifyA = async () => {
      await openProject(SYN_PROJECT_A)
      const data = await readBatch(batchA, batchB, firstLine)
      expect(data.standaloneDeferrals).toEqual([{ snapshotLineId: firstLine, deferredAt: SYN_NAME_VERSION_DEFERRED_AT }])
      await expect(row.getByTestId('stock-prep-received-source-version')).toHaveText('SYN-V2-A')
      await expect(deferral.locator('time')).toHaveAttribute('datetime', SYN_NAME_VERSION_DEFERRED_AT)
      await expect(deferFilter).toHaveAttribute('aria-pressed', 'false')
      await expect(processing.getByRole('listitem')).toHaveCount(2)
      await expect(written).toContainText('SYN-PRIOR-NAME → SYN-WRITTEN-NAME')
      const beforeLocate = log.calls.length
      await deferFilter.click()
      await expect(deferFilter).toHaveAttribute('aria-pressed', 'true')
      await expect(processing.getByRole('listitem')).toHaveCount(1)
      await expect(written).toHaveCount(0)
      await expect(raw.locator('tbody tr')).toHaveCount(2)
      await expect(raw).toContainText('SYN-WRITTEN-NAME')
      await locate.click()
      await expect(row).toBeFocused()
      expect(log.calls.slice(beforeLocate)).toEqual([])
      return data
    }

    const initial = await verifyA()
    await clickStockPrepTab(page, 'home')
    await openProject(SYN_PROJECT_B)
    const current = await readBatch(batchB, batchA, secondLine)
    expect(current.standaloneDeferrals).toBeUndefined()
    await expect(row.getByTestId('stock-prep-received-source-version')).toHaveText('SYN-V2-B')
    await expect(board).not.toContainText('SYN-V2-A')
    await expect(board.locator(`[data-received-line="${firstLine}"]`)).toHaveCount(0)
    await expect(deferral).toHaveCount(0)
    await expect(deferFilter).toHaveCount(0)
    await expect(locate).toHaveCount(0)

    await clickStockPrepTab(page, 'home')
    expect(await verifyA()).toEqual(initial)
    expect(log.calls.filter(call => call.path.endsWith('/received-lines')).map(call => call.path))
      .toEqual([rawPath(batchA), rawPath(batchB), rawPath(batchA)])
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-81 恢复 A 的迟到回执不会影响 B，回到 A 仍可看原批下发与暂缓', async ({ page }) => {
    let releaseRestore!: () => void
    const pendingRestore = new Promise<void>(resolve => { releaseRestore = resolve })
    const targetPath = (projectNo: string) => `/api/integration/stock-preparation/projects/${projectNo}/target`
    const archivePath = '/api/integration/stock-preparation/snapshot-batches/'
    const batchA = 'syn-overlap-a-batch-0002'
    const batchB = 'syn-overlap-b-batch-0002'
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedMixedReview', tab: 'project-board', projectNo: SYN_PROJECT_A,
      routes: { overlappingArchivedProjects: true, beforeOverlappingProjectRestore: () => pendingRestore },
    })
    const waitFor = (path: string, method = 'GET') => page.waitForResponse(reply =>
      reply.request().method() === method && new URL(reply.url()).pathname === path, { timeout: 10_000 },
    )
    const target = page.getByTestId('stock-prep-project-target-status')
    const batches = page.getByTestId('stock-prep-project-batches-open')
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const restore = page.getByTestId('stock-prep-project-target-restore')
    const archive = page.getByTestId('stock-prep-project-target-archive')
    const prompt = page.getByTestId('stock-prep-project-target-lifecycle-prompt')
    const typed = page.getByTestId('stock-prep-project-target-lifecycle-input')
    const confirm = page.getByTestId('stock-prep-project-target-lifecycle-confirm')
    const notice = page.getByTestId('stock-prep-project-target-lifecycle-result')
    const raw = page.getByTestId('stock-prep-received-lines')
    // Archive and restore sit in 「高级」, which closes again whenever the project changes.
    const openAdvanced = () => page.getByTestId('stock-prep-project-advanced').locator('summary').first().click()
    const selectProject = async (projectNo: string) => {
      await page.getByTestId('stock-prep-project-board-switch').click()
      await page.getByTestId('stock-prep-project-board-input').fill(projectNo)
      const [response] = await Promise.all([
        waitFor(targetPath(projectNo)), page.getByTestId('stock-prep-project-board-open').click(),
      ])
      expect(response.ok()).toBe(true)
      return (await response.json()).data
    }
    const readReceived = async (batchId: string) => {
      await batches.click()
      await picker.selectOption(batchId)
      const [response] = await Promise.all([
        waitFor(archivePath + batchId + '/received-lines'), page.getByTestId('stock-prep-received-lines-load').click(),
      ])
      expect(response.ok()).toBe(true)
      return (await response.json()).data
    }

    await expect(target).toHaveAttribute('data-target-status', 'archived')
    await expect(batches).toHaveCount(0)
    const firstTargetReadsA = log.count('GET', targetPath(SYN_PROJECT_A))
    await openAdvanced()
    await restore.click()
    await typed.fill(SYN_PROJECT_A)
    const restoringA = waitFor(targetPath(SYN_PROJECT_A) + '/restore', 'POST')
    try {
      await confirm.click()
      await expect.poll(() => log.count('POST', '/target/restore')).toBe(1)
      expect(await selectProject(SYN_PROJECT_B)).toMatchObject({ projectNo: SYN_PROJECT_B, sheetId: 'syn-sheet-b', status: 'active' })
      await expect(target).toHaveAttribute('data-target-status', 'active')
      await expect(archive).toBeEnabled()
      expect(await readReceived(batchB)).toMatchObject({ snapshotBatchId: batchB,
        rows: [{ snapshotLineId: 'syn-overlap-b-line-0002', sourceVersion: 'SYN-V2-B' }],
      })
      await expect(raw.locator('[data-received-line="syn-overlap-b-line-0002"]')).toBeVisible()
      await openAdvanced()
      await archive.click()
      await typed.fill(SYN_PROJECT_B)
    } finally {
      releaseRestore()
    }
    const response = await restoringA
    expect(response.request().postDataJSON()).toEqual({
      confirmProjectNo: SYN_PROJECT_A, expectedTargetId: SYN_REGISTERED_DISPATCH_TARGET.registrationId,
    })
    expect((await response.json()).data).toMatchObject({ projectNo: SYN_PROJECT_A, sheetId: SYN_REGISTERED_DISPATCH_TARGET.sheetId, status: 'active' })
    await expect(target).toHaveAttribute('data-target-status', 'active')
    await expect(prompt).toHaveAttribute('data-action', 'archive')
    await expect(typed).toHaveValue(SYN_PROJECT_B)
    await expect(confirm).toBeEnabled()
    await expect(notice).toHaveCount(0)
    await expect(picker).toHaveValue(batchB)
    await expect(raw.locator('[data-received-line="syn-overlap-b-line-0002"]')).toBeVisible()
    expect(log.calls.filter(call => call.path.includes(archivePath + batchA))).toEqual([])
    await page.getByTestId('stock-prep-project-target-lifecycle-cancel').click()

    expect(await selectProject(SYN_PROJECT_A)).toMatchObject({ projectNo: SYN_PROJECT_A, sheetId: SYN_REGISTERED_DISPATCH_TARGET.sheetId, status: 'active' })
    expect(log.count('GET', targetPath(SYN_PROJECT_A))).toBe(firstTargetReadsA + 1)
    await expect(notice).toHaveCount(0)
    expect(await readReceived(batchA)).toMatchObject({ snapshotBatchId: batchA, selectedDeferrals: [
      { snapshotLineId: 'syn-overlap-a-line-0002', deferredAt: SYN_NAME_VERSION_DEFERRED_AT },
    ] })
    const [history] = await Promise.all([
      waitFor(archivePath + batchA + '/dispatch-history'), page.getByTestId('stock-prep-dispatch-history-load').click(),
    ])
    expect((await history.json()).data).toMatchObject({ snapshotBatchId: batchA, registeredTarget: SYN_REGISTERED_DISPATCH_TARGET,
      dispatchedCount: 1, rows: [{ recordId: 'syn-overlap-a-record-0002', mode: 'independent', dispatchedQuantity: 3 }],
    })
    const [holds] = await Promise.all([
      waitFor(`/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh/holds`),
      clickStockPrepTab(page, 'refresh-queue'),
    ])
    expect((await holds.json()).data.page.holds).toMatchObject([{ id: 'syn-hold-content-0002', status: 'open', previouslyKept: true }])
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]))
      .toEqual([['POST', targetPath(SYN_PROJECT_A) + '/restore']])
    expectNoUnmockedRoutes(log)
  })

  test('RA-74 工作台按订单查询未处理及暂缓数，已下发的历史回执独立保留', async ({ page }) => {
    let releaseFirstA!: () => void
    const pausedA = new Promise<void>(resolve => { releaseFirstA = resolve })
    let readsA = 0
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedMixedReview', tab: 'home',
      routes: { overlappingArchivedProjects: true, beforeWorkbenchDeferredSummary: async projectNo => {
        if (projectNo === SYN_PROJECT_A && ++readsA === 1) await pausedA
      } },
    })
    const card = (projectNo: string) => page.locator(`[data-testid="stock-prep-operator-home-card"][data-project-no="${projectNo}"]`)
    const lookup = (projectNo: string) => card(projectNo).getByTestId('stock-prep-home-deferred-summary')
    const status = (projectNo: string) => card(projectNo).getByTestId('stock-prep-operator-home-deferred-status')
    const statusA = '当前表还有 3 项未处理，其中 1 项已暂缓'
    const statusB = '当前表还有 2 项未处理，其中 0 项已暂缓'
    const summaryPath = (projectNo: string) => `/api/integration/stock-preparation/projects/${projectNo}/refresh/deferred-summary`
    const waitFor = (path: string) => page.waitForResponse(response =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === path, { timeout: 10_000 },
    )
    const readSummary = async (projectNo: string, text: string, counts: { openCount: number; deferredCount: number }) => {
      const [response] = await Promise.all([waitFor(summaryPath(projectNo)), lookup(projectNo).click()])
      expect(response.ok()).toBe(true)
      expect((await response.json()).data).toEqual(counts)
      await expect(status(projectNo)).toHaveText(text)
    }

    await expect(lookup(SYN_PROJECT_A)).toBeVisible()
    await expect(lookup(SYN_PROJECT_B)).toBeVisible()
    expect(log.count('GET', '/deferred-summary')).toBe(0)
    const delayed = waitFor(summaryPath(SYN_PROJECT_A))
    try {
      await lookup(SYN_PROJECT_A).click()
      await expect(status(SYN_PROJECT_A)).toHaveText('正在查询暂缓数…')
      await readSummary(SYN_PROJECT_B, statusB, { openCount: 2, deferredCount: 0 })
    } finally {
      releaseFirstA()
    }
    expect((await (await delayed).json()).data).toEqual({ openCount: 3, deferredCount: 1 })
    await expect(status(SYN_PROJECT_A)).toHaveCount(0)
    await expect(status(SYN_PROJECT_B)).toHaveText(statusB)
    await readSummary(SYN_PROJECT_A, statusA, { openCount: 3, deferredCount: 1 })
    await expect(status(SYN_PROJECT_B)).toHaveCount(0)

    await card(SYN_PROJECT_A).getByTestId('stock-prep-operator-home-card-open').click()
    await page.getByTestId('stock-prep-project-batches-open').click()
    const picker = page.getByTestId('stock-prep-project-batches-select')
    await picker.selectOption({ label: '第 1 批' })
    await expect(picker).toHaveValue('syn-overlap-a-batch-0001')
    const previous = '/api/integration/stock-preparation/snapshot-batches/syn-overlap-a-batch-0001'
    const [received] = await Promise.all([waitFor(previous + '/received-lines'), page.getByTestId('stock-prep-received-lines-load').click()])
    expect((await received.json()).data).toMatchObject({ snapshotVersion: 1, rows: [
      { snapshotLineId: 'syn-overlap-a-line-0001', componentCode: 'SYN-PART-0002', receivedQuantity: 3 },
    ] })
    const [history] = await Promise.all([waitFor(previous + '/dispatch-history'), page.getByTestId('stock-prep-dispatch-history-load').click()])
    expect((await history.json()).data).toMatchObject({ snapshotVersion: 1, dispatchedCount: 1, rows: [
      { snapshotLineId: 'syn-overlap-a-line-0001', recordId: 'syn-overlap-a-record-0001', mode: 'independent', dispatchedQuantity: 3 },
    ] })
    const receipt = page.getByTestId('stock-prep-dispatch-history')
    await expect(receipt.getByRole('cell').last()).toHaveText('3 件')
    const beforeLocate = log.calls.length
    await receipt.getByTestId('stock-prep-dispatch-locate-received-line').click()
    await expect(page.locator('[data-received-line="syn-overlap-a-line-0001"]')).toBeFocused()
    expect(log.calls.slice(beforeLocate)).toEqual([])

    await page.getByTestId('stock-prep-project-board-back-home').click()
    await expect(lookup(SYN_PROJECT_A)).toBeVisible()
    await expect(status(SYN_PROJECT_A)).toHaveCount(0)
    await expect(status(SYN_PROJECT_B)).toHaveCount(0)
    expect(log.count('GET', '/deferred-summary')).toBe(3)
    await readSummary(SYN_PROJECT_A, statusA, { openCount: 3, deferredCount: 1 })
    expect(log.calls.filter(call => call.path.endsWith('/deferred-summary')).map(call => call.path + call.search))
      .toEqual([SYN_PROJECT_A, SYN_PROJECT_B, SYN_PROJECT_A, SYN_PROJECT_A].map(projectNo => summaryPath(projectNo) + '?tenantId=' + SYN_TENANT_ID))
    expect(log.count('GET', '/refresh/holds')).toBe(0)
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-10 第三批收到 6 件，明确选择第二批独立需求 5 件，按回执只补 1 件', async ({ page }) => {
    const [current, holds, log] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/refresh/change-plans/current')),
      page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/refresh/holds')),
      openStockPrepHarness(page, { actor: 'puller', scenario: 'governedBasisChoice', tab: 'refresh-queue', projectNo: SYN_PROJECT_A }),
    ])
    const { proposal, refresh, selectedDispatch } = (await current.json()).data
    const { readReceipt } = (await holds.json()).data
    const second = selectedDispatch.holds[0].candidates[1].selection
    expect(second).toMatchObject({ demandId: 'syn-demand-0002', snapshotVersion: 3, comparisonFingerprint: 'a'.repeat(64) })
    await expect(page.getByTestId('stock-prep-refresh-change-plan-records')).toContainText('原行差 +4')
    const mutations = () => log.calls.filter(call => call.method !== 'GET')
    await page.getByTestId('stock-prep-selected-dispatch-open').click()
    const panel = page.getByTestId('stock-prep-selected-dispatch')
    await expect(panel).toContainText('本批来源数量 6')
    const choice = panel.getByTestId('stock-prep-selected-dispatch-choice')
    await expect(choice).toHaveValue('')
    const secondLabel = '第 2 批独立需求 · 基准数量 5 · 补差新增 1'
    await expect(choice.locator('option')).toHaveText([
      '请选择', '原需求（第 1 批） · 基准数量 2 · 补差新增 4', secondLabel, '另建独立需求 · 新增 6',
    ])
    const submit = panel.getByTestId('stock-prep-selected-dispatch-submit')
    await panel.getByTestId('stock-prep-selected-dispatch-project-no').fill(SYN_PROJECT_A)
    await expect(submit).toBeDisabled()
    await choice.selectOption({ label: secondLabel })
    await expect(panel.getByTestId('stock-prep-selected-dispatch-basis')).toContainText(secondLabel)
    await expect(submit).toBeEnabled()
    expect(mutations()).toEqual([])

    const path = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A + '/refresh/change-plans/dispatch-selected'
    const [request] = await Promise.all([
      page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === path),
      submit.click(),
    ])
    // Exact echo only. The service computes the quantity, which comes back in its receipt.
    expect(request.postDataJSON()).toEqual({
      tenantId: SYN_TENANT_ID, confirmProjectNo: SYN_PROJECT_A, holdIds: proposal.holdIds, deferredHoldIds: [],
      holdSetFingerprint: proposal.holdSetFingerprint, planFingerprint: proposal.planFingerprint,
      sourceContentDigest: proposal.sourceContentDigest, decisionVersion: refresh.decisionVersion, readReceipt: readReceipt.id,
      disposition: { holdId: proposal.holdIds[0], mode: 'supplement', comparisonSelection: second },
    })
    await expect(page.getByTestId('stock-prep-refresh-notice')).toContainText('下发回执已确认：本行已下发，新增数量 1。')
    await expect(page.getByTestId('stock-prep-selected-dispatch-open')).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-refresh-preview-again')).toHaveCount(0)
    expect(mutations().map(({ method, path, search }) => ({ method, path, search }))).toEqual([{ method: 'POST', path, search: '' }])
    expectNoUnmockedRoutes(log)
  })

  test('RA-23 独立下发一行后，下一批仍可从暂缓清单核对另一行', async ({ page }) => {
    let nextBatch = false
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedBasisChoice', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
      routes: { deferredDispatchNextBatch: () => nextBatch },
    })
    const proposal = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const panel = page.getByTestId('stock-prep-selected-dispatch')
    const choice = panel.getByTestId('stock-prep-selected-dispatch-choice')
    const project = panel.getByTestId('stock-prep-selected-dispatch-project-no')
    const submit = panel.getByTestId('stock-prep-selected-dispatch-submit')
    await expect(proposal).toContainText('SYN-PART-SIBLING')
    await proposal.getByTestId('stock-prep-selected-dispatch-open').click()
    await expect(panel).toContainText('其余 1 项继续暂缓')
    await choice.selectOption({ label: '另建独立需求 · 新增 6' })
    await project.fill(SYN_PROJECT_A)

    const [response] = await Promise.all([
      page.waitForResponse(reply => new URL(reply.url()).pathname.endsWith('/change-plans/dispatch-selected')),
      submit.click(),
    ])
    expect(response.ok()).toBe(true)
    expect(response.request().postDataJSON()).toMatchObject({
      deferredHoldIds: ['syn-hold-content-0002'],
      disposition: { holdId: 'syn-hold-content-0001', mode: 'independent' },
    })
    expect((await response.json()).data).toMatchObject({
      selectedHoldIds: ['syn-hold-content-0001'],
      deferredHoldIds: ['syn-hold-content-0002'],
      receipt: { operationId: 'syn-op-0003', recordId: 'syn-record-0003', mode: 'independent', quantity: 6 },
    })
    await expect(page.getByTestId('stock-prep-refresh-notice')).toContainText('新增数量 6，另外 1 项仍暂缓')
    await expect(proposal).toContainText('SYN-PART-SIBLING')
    await expect(proposal).not.toContainText('SYN-KEY-0001')
    await expect(proposal.getByTestId('stock-prep-selected-dispatch-open')).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-refresh-deferred-summary')).toBeVisible()

    // A new synthetic PLM comparison is available from the next explicit reread.
    // It carries the same unresolved sibling and a fresh fourth-batch choice.
    nextBatch = true
    const [current] = await Promise.all([
      page.waitForResponse(reply => new URL(reply.url()).pathname.endsWith('/change-plans/current')),
      page.getByTestId('stock-prep-refresh-holds').click(),
    ])
    expect((await current.json()).data).toMatchObject({
      proposal: { holdIds: ['syn-hold-content-0002'] },
      selectedDispatch: { holds: [{ holdId: 'syn-hold-content-0002', candidates: [{ selection: { snapshotVersion: 4 } }] }] },
    })

    const [filtered] = await Promise.all([
      page.waitForResponse(reply => new URL(reply.url()).searchParams.get('deferredOnly') === 'true'),
      page.getByTestId('stock-prep-refresh-only-deferred').click(),
    ])
    expect(filtered.request().method()).toBe('GET')
    expect(new URL(filtered.url()).searchParams.get('holdPageIdentity')).toMatch(/^[a-f0-9]{64}$/)
    await expect(page.getByTestId('stock-prep-refresh-filtered')).toContainText('只看暂缓 · 已显示 1 / 1 项')
    const hold = page.getByTestId('stock-prep-refresh-hold')
    await expect(hold).toHaveCount(1)
    await expect(hold.getByTestId('stock-prep-refresh-deferred-badge')).toHaveText('已暂缓 · 仍待确认')
    await expect(hold).toContainText('SYN-PART-SIBLING')
    await expect(hold).toContainText('4 → 7')
    await expect(panel).toHaveCount(0)
    await page.getByTestId('stock-prep-refresh-show-all').click()

    await proposal.getByTestId('stock-prep-selected-dispatch-open').click()
    await expect(panel).toContainText('本批来源数量 7')
    await expect(choice).toHaveValue('')
    await expect(project).toHaveValue('')
    await expect(choice.locator('option')).toHaveText([
      '请选择', '原需求（第 1 批） · 基准数量 4 · 补差新增 3', '另建独立需求 · 新增 7',
    ])
    await expect(submit).toBeDisabled()
    expect(log.calls.filter(call => call.method !== 'GET').map(({ method, path, search }) => ({ method, path, search })))
      .toEqual([{ method: 'POST', path: new URL(response.url()).pathname, search: '' }])
    expectNoUnmockedRoutes(log)
  })

  test('RA-33 同项目写入繁忙后重新读取，独立物料需重新选择才可下发', async ({ page }) => {
    const projectPath = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh`
    const dispatchPath = projectPath + '/change-plans/dispatch-selected'
    const waitFor = (method: string, path: string) => page.waitForResponse(response =>
      response.request().method() === method && new URL(response.url()).pathname === path,
    )
    const current = () => waitFor('GET', projectPath + '/change-plans/current')
    const holds = () => waitFor('GET', projectPath + '/holds')
    const [initialPlan, initialHolds, log] = await Promise.all([
      current(), holds(), openStockPrepHarness(page, {
        actor: 'puller', scenario: 'governedBasisChoice', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
        routes: { selectedDispatchProjectConflict: true },
      }),
    ])
    const selectedId = 'syn-hold-content-0001'
    const siblingId = 'syn-hold-content-0002'
    const bodyFrom = async (plan: Response, pending: Response, deferredHoldIds: string[]) => {
      const { proposal, refresh } = (await plan.json()).data
      const { readReceipt } = (await pending.json()).data
      return {
        tenantId: SYN_TENANT_ID, confirmProjectNo: SYN_PROJECT_A, holdIds: proposal.holdIds, deferredHoldIds,
        holdSetFingerprint: proposal.holdSetFingerprint, planFingerprint: proposal.planFingerprint,
        sourceContentDigest: proposal.sourceContentDigest, decisionVersion: refresh.decisionVersion, readReceipt: readReceipt.id,
        disposition: { holdId: selectedId, mode: 'independent' },
      }
    }
    const mutationPaths = () => log.calls.filter(call => call.method !== 'GET').map(({ method, path }) => [method, path])
    const proposal = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const rows = proposal.getByTestId('stock-prep-refresh-change-plan-row')
    const material = rows.filter({ has: page.getByText('SYN-PART-0002', { exact: true }) })
    const sibling = rows.filter({ has: page.getByText('SYN-PART-SIBLING', { exact: true }) })
    const open = 'stock-prep-selected-dispatch-open'
    const panel = page.getByTestId('stock-prep-selected-dispatch')
    const choice = panel.getByTestId('stock-prep-selected-dispatch-choice')
    const project = panel.getByTestId('stock-prep-selected-dispatch-project-no')
    const submit = panel.getByTestId('stock-prep-selected-dispatch-submit')
    const notice = page.getByTestId('stock-prep-refresh-notice')

    await expect(sibling.getByTestId(open)).toBeEnabled()
    await material.getByTestId(open).click()
    await choice.selectOption({ label: '另建独立需求 · 新增 6' })
    await project.fill(SYN_PROJECT_A)
    expect(mutationPaths()).toEqual([])

    const [refused, freshHolds, freshPlan] = await Promise.all([
      waitFor('POST', dispatchPath), holds(), current(), submit.click(),
    ])
    const firstBody = await bodyFrom(initialPlan, initialHolds, [siblingId])
    expect(firstBody.holdIds).toEqual([selectedId, siblingId])
    expect(refused.request().postDataJSON()).toEqual(firstBody)
    expect(refused.status()).toBe(409)
    expect((await refused.json()).error.code).toBe('STOCK_PREP_PROJECT_WRITE_LOCKED')
    await expect(page.getByTestId('stock-prep-selected-dispatch-error')).toHaveText(
      '备料表当前写入繁忙。请稍后重新读取待确认项，再选择下发方案。',
    )
    await expect(panel).toHaveCount(0)
    await expect(sibling).toHaveCount(0)
    await expect(notice).toHaveCount(0)
    expect(mutationPaths()).toEqual([['POST', dispatchPath]])

    const freshBody = await bodyFrom(freshPlan, freshHolds, [])
    expect(freshBody.holdIds).toEqual([selectedId])
    expect(freshBody.decisionVersion).toBeGreaterThan(firstBody.decisionVersion)
    expect(freshBody.holdSetFingerprint).not.toBe(firstBody.holdSetFingerprint)
    expect(freshBody.planFingerprint).not.toBe(firstBody.planFingerprint)
    expect(freshBody.readReceipt).not.toBe(firstBody.readReceipt)
    await material.getByTestId(open).click()
    await expect(choice).toHaveValue('')
    await expect(project).toHaveValue('')
    await project.fill(SYN_PROJECT_A)
    await expect(submit).toBeDisabled()
    await choice.selectOption({ label: '另建独立需求 · 新增 6' })
    await expect(submit).toBeEnabled()
    expect(mutationPaths()).toEqual([['POST', dispatchPath]])
    const [accepted] = await Promise.all([waitFor('POST', dispatchPath), submit.click()])
    expect(accepted.ok()).toBe(true)
    expect(accepted.request().postDataJSON()).toEqual(freshBody)
    expect((await accepted.json()).data).toMatchObject({ selectedHoldIds: [selectedId], deferredHoldIds: [] })
    await expect(notice).toContainText('下发回执已确认：本行已下发，新增数量 6。')
    expect(mutationPaths()).toEqual([['POST', dispatchPath], ['POST', dispatchPath]])
    expectNoUnmockedRoutes(log)
  })

  test('RA-77 他人先下发后拒绝旧方案，重读只保留仍待确认的另一项', async ({ page }) => {
    let releaseHolds!: () => void
    const pausedHolds = new Promise<void>(resolve => { releaseHolds = resolve })
    let releasePlan!: () => void
    const pausedPlan = new Promise<void>(resolve => { releasePlan = resolve })
    let planReadPaused = false
    const refresh = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh`
    const dispatch = refresh + '/change-plans/dispatch-selected'
    const waitFor = (path: string, method = 'GET') => page.waitForResponse(reply =>
      reply.request().method() === method && new URL(reply.url()).pathname === path, { timeout: 10_000 },
    )
    const [firstHolds, firstPlan, log] = await Promise.all([
      waitFor(refresh + '/holds'), waitFor(refresh + '/change-plans/current'),
      openStockPrepHarness(page, { actor: 'puller', scenario: 'governedBasisChoice', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
        routes: { selectedDispatchProjectConflict: 'other-dispatched', archiveSelectedDispatch: true,
          dispatchTargetStatus: () => 'active', beforePostDispatchHolds: () => pausedHolds,
          beforePostDispatchPlan: () => { planReadPaused = true; return pausedPlan },
        },
      }),
    ])
    const original = (await firstPlan.json()).data
    const originalHolds = (await firstHolds.json()).data
    const selectedId = 'syn-hold-content-0001'
    const siblingId = 'syn-hold-content-0002'
    expect(original.proposal.holdIds).toEqual([selectedId, siblingId])
    const proposal = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const rows = proposal.getByTestId('stock-prep-refresh-change-plan-row')
    const oldMaterial = rows.filter({ hasText: 'SYN-PART-0002' })
    const sibling = rows.filter({ hasText: 'SYN-PART-SIBLING' })
    const action = 'stock-prep-selected-dispatch-open'
    const panel = page.getByTestId('stock-prep-selected-dispatch')
    const choice = panel.getByTestId('stock-prep-selected-dispatch-choice')
    const typed = panel.getByTestId('stock-prep-selected-dispatch-project-no')
    const submit = panel.getByTestId('stock-prep-selected-dispatch-submit')
    const receiptAction = page.getByTestId('stock-prep-dispatched-todo')
    const historyLink = page.getByTestId('stock-prep-dispatch-open-batch-history')
    const railCount = page.getByTestId('stock-prep-rail-count-refresh-queue')
    await expect(railCount).toHaveText('2')
    await oldMaterial.getByTestId(action).click()
    await choice.selectOption({ label: '另建独立需求 · 新增 6' })
    await typed.fill(SYN_PROJECT_A)
    const freshHolds = waitFor(refresh + '/holds')
    const freshPlan = waitFor(refresh + '/change-plans/current')
    try {
      const [refused] = await Promise.all([waitFor(dispatch, 'POST'), submit.click()])
      expect(refused.status()).toBe(409)
      expect((await refused.json()).error).toMatchObject({ code: 'STOCK_PREP_CHANGE_PLAN_STALE', details: { reason: 'hold_set_moved' } })
      expect(refused.request().postDataJSON()).toMatchObject({ holdIds: [selectedId, siblingId], deferredHoldIds: [siblingId],
        confirmProjectNo: SYN_PROJECT_A, disposition: { holdId: selectedId, mode: 'independent' },
        holdSetFingerprint: original.proposal.holdSetFingerprint, planFingerprint: original.proposal.planFingerprint,
        readReceipt: originalHolds.readReceipt.id,
      })
      await expect.poll(() => log.count('GET', '/refresh/holds')).toBe(2)
      await expect(proposal).toBeHidden()
      await expect(page.getByTestId('stock-prep-refresh-hold')).toHaveCount(0)
      await expect(railCount).toHaveCount(0)
      await expect(panel).toHaveCount(0)
      await expect(receiptAction).toHaveCount(0)
      await expect(historyLink).toHaveCount(0)
      releaseHolds()
      const reread = (await (await freshHolds).json()).data
      expect(reread.page.holds).toMatchObject([{ id: siblingId, status: 'open', previouslyKept: false }])
      expect(reread.readReceipt.id).not.toBe(originalHolds.readReceipt.id)
      await expect(railCount).toHaveText('1')
      await expect.poll(() => planReadPaused).toBe(true)
      await expect(page.getByTestId('stock-prep-refresh-change-plan-loading')).toBeVisible()
      await expect(proposal).toBeHidden()
      await expect(oldMaterial).toBeHidden()
      await expect(panel).toHaveCount(0)
      await expect(receiptAction).toHaveCount(0)
      await expect(historyLink).toHaveCount(0)
    } finally {
      releaseHolds()
      releasePlan()
    }
    const current = (await (await freshPlan).json()).data
    expect(current.proposal.holdIds).toEqual([siblingId])
    expect(current.proposal.holdSetFingerprint).not.toBe(original.proposal.holdSetFingerprint)
    await expect(railCount).toHaveText('1')
    await expect(page.getByTestId('stock-prep-selected-dispatch-error')).toContainText('下发依据已变化')
    await expect(oldMaterial).toHaveCount(0)
    await expect(panel).toHaveCount(0)
    await expect(receiptAction).toHaveCount(0)
    await expect(historyLink).toHaveCount(0)
    await sibling.getByTestId(action).click()
    await expect(choice).toHaveValue('')
    await expect(typed).toHaveValue('')
    await expect(choice.locator('option')).toHaveText(['请选择', '独立需求 · 新增 7'])
    await expect(submit).toBeDisabled()
    expect(log.count('GET', '/refresh/holds')).toBe(2)
    expect(log.count('GET', '/refresh/change-plans/current')).toBe(2)

    await clickStockPrepTab(page, 'project-board')
    await page.getByTestId('stock-prep-project-batches-open').click()
    await page.getByTestId('stock-prep-project-batches-select').selectOption('syn-batch-0003')
    const [history] = await Promise.all([
      waitFor('/api/integration/stock-preparation/snapshot-batches/syn-batch-0003/dispatch-history'),
      page.getByTestId('stock-prep-dispatch-history-load').click(),
    ])
    expect((await history.json()).data).toMatchObject({ snapshotVersion: 3, dispatchedCount: 1, rows: [
      { recordId: 'syn-record-other-dispatch', mode: 'independent', comparisonQuantity: null, dispatchedQuantity: 6 },
    ] })
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])).toEqual([['POST', dispatch]])
    expectNoUnmockedRoutes(log)
  })

  const linkedHoldIds = ['syn-hold-content-0002', 'syn-hold-content-0003']

  async function openLinkedDeferredDispatch(page: Page, changedLinkedDeferredChild = false) {
    let nextBatch = false
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedBasisChoice', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
      routes: { deferredDispatchNextBatch: () => nextBatch, linkedDeferredHolds: true, changedLinkedDeferredChild },
    })
    const proposal = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const rows = proposal.getByTestId('stock-prep-refresh-change-plan-row')
    const actionId = 'stock-prep-selected-dispatch-open'
    const parent = rows.filter({ has: page.getByText('SYN-PART-PARENT', { exact: true }) })
    const child = rows.filter({ has: page.getByText('SYN-PART-CHILD', { exact: true }) })
    const unrelated = rows.filter({ has: page.getByText('SYN-PART-0002', { exact: true }) })
    const expectLinkedRows = async () => {
      for (const row of [parent, child]) {
        await expect(row.getByTestId('stock-prep-selected-linked-hold')).toHaveText('与其他物料关联，需一起核对。')
        await expect(row.getByTestId(actionId)).toHaveCount(0)
      }
    }

    await expectLinkedRows()
    await expect(proposal.getByTestId(actionId)).toHaveCount(1)
    await expect(unrelated.getByTestId(actionId)).toBeEnabled()
    await unrelated.getByTestId(actionId).click()
    const panel = proposal.getByTestId('stock-prep-selected-dispatch')
    await expect(panel).toContainText('其余 2 项继续暂缓')
    await panel.getByTestId('stock-prep-selected-dispatch-choice').selectOption({ label: '另建独立需求 · 新增 6' })
    await panel.getByTestId('stock-prep-selected-dispatch-project-no').fill(SYN_PROJECT_A)

    const [response] = await Promise.all([
      page.waitForResponse(reply => new URL(reply.url()).pathname.endsWith('/change-plans/dispatch-selected')),
      panel.getByTestId('stock-prep-selected-dispatch-submit').click(),
    ])
    expect(response.ok()).toBe(true)
    expect(response.request().postDataJSON()).toMatchObject({
      holdIds: ['syn-hold-content-0001', ...linkedHoldIds],
      deferredHoldIds: linkedHoldIds,
      disposition: { holdId: 'syn-hold-content-0001', mode: 'independent' },
    })
    expect((await response.json()).data).toMatchObject({
      selectedHoldIds: ['syn-hold-content-0001'], deferredHoldIds: linkedHoldIds,
    })
    await expect(page.getByTestId('stock-prep-refresh-notice')).toContainText('新增数量 6，另外 2 项仍暂缓')
    await expect(unrelated).toHaveCount(0)
    await expectLinkedRows()

    const readNextBatch = async () => {
      nextBatch = true
      const [current] = await Promise.all([
        page.waitForResponse(reply => new URL(reply.url()).pathname.endsWith('/change-plans/current')),
        page.getByTestId('stock-prep-refresh-holds').click(),
      ])
      return (await current.json()).data
    }
    return { log, proposal, child, actionId, expectLinkedRows, readNextBatch, dispatchPath: new URL(response.url()).pathname }
  }

  test('RA-31 关联的父子物料随批次继续暂缓，仅无关联物料可单独下发', async ({ page }) => {
    const { log, proposal, actionId, expectLinkedRows, readNextBatch, dispatchPath } = await openLinkedDeferredDispatch(page)
    expect(await readNextBatch()).toMatchObject({
      refresh: { decisionVersion: 3 },
      proposal: { holdIds: linkedHoldIds },
      selectedDispatch: { holds: [], linkedHoldIds },
    })
    await expectLinkedRows()
    await expect(proposal.getByTestId(actionId)).toHaveCount(0)
    await page.getByTestId('stock-prep-refresh-only-deferred').click()
    await expect(page.getByTestId('stock-prep-refresh-filtered')).toContainText('只看暂缓 · 已显示 2 / 2 项')
    await expect(page.getByTestId('stock-prep-refresh-hold').getByTestId('stock-prep-refresh-deferred-badge')).toHaveText([
      '已暂缓 · 仍待确认', '已暂缓 · 仍待确认',
    ])
    expect(log.calls.filter(call => call.method !== 'GET').map(({ method, path }) => ({ method, path })))
      .toEqual([{ method: 'POST', path: dispatchPath }])
    expectNoUnmockedRoutes(log)
  })

  test('RA-32 已暂缓子件的来源数量从 6 变为 9 后重新核对，仍与父件关联', async ({ page }) => {
    const { log, proposal, child, actionId, expectLinkedRows, readNextBatch, dispatchPath } = await openLinkedDeferredDispatch(page, true)
    const reminderId = 'stock-prep-refresh-review-after-deferral'
    const deferredBadgeId = 'stock-prep-refresh-deferred-badge'
    const reminder = '与上次暂缓相比有变化，请重新核对。'
    const changedHoldId = 'syn-hold-content-0004'
    const currentHoldIds = [linkedHoldIds[0], changedHoldId]

    const beforeQuantity = child.locator('[data-label="原来"]')
    const afterQuantity = child.locator('[data-label="改为"]')
    await expect(beforeQuantity).toHaveText('4')
    await expect(afterQuantity).toHaveText(/^6(?:\s|$)/)
    expect(await readNextBatch()).toMatchObject({
      refresh: { decisionVersion: 3 },
      proposal: { holdIds: currentHoldIds },
      selectedDispatch: { holds: [], linkedHoldIds: currentHoldIds },
    })
    await expectLinkedRows()
    await expect(proposal.getByTestId(actionId)).toHaveCount(0)
    await expect(beforeQuantity).toHaveText('4')
    await expect(afterQuantity).toHaveText(/^9(?:\s|$)/)

    await page.getByTestId('stock-prep-refresh-only-deferred').click()
    await expect(page.getByTestId('stock-prep-refresh-filtered')).toContainText('只看暂缓 · 已显示 1 / 1 项')
    const holds = page.getByTestId('stock-prep-refresh-hold')
    const childCard = holds.filter({ has: page.getByTestId('stock-prep-refresh-hold-title').getByText('SYN-PART-CHILD') })
    await expect(holds).toHaveCount(1)
    await expect(holds.getByTestId('stock-prep-refresh-hold-title')).toContainText('SYN-PART-PARENT')
    await expect(holds.getByTestId(deferredBadgeId)).toHaveText('已暂缓 · 仍待确认')
    await expect(childCard).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-refresh-review-after-deferral-filter')).toHaveText('请返回全部待确认项，核对暂缓后有变化的物料。')
    await page.getByTestId('stock-prep-refresh-show-all').click()

    await expect(childCard).toContainText('4 → 9')
    await expect(childCard.getByTestId(reminderId)).toBeVisible()
    await expect(childCard.getByTestId(reminderId)).toHaveText(reminder)
    await expect(childCard.getByTestId(deferredBadgeId)).toHaveCount(0)

    const openProjectQueue = async (projectNo: string) => {
      await clickStockPrepTab(page, 'home')
      const card = page.locator(`[data-testid="stock-prep-operator-home-card"][data-project-no="${projectNo}"]`)
      const [holdsResponse] = await Promise.all([
        page.waitForResponse(reply => new URL(reply.url()).pathname.endsWith(`/projects/${projectNo}/refresh/holds`)),
        card.getByTestId('stock-prep-operator-home-pull-action').click(),
      ])
      expect(holdsResponse.ok()).toBe(true)
      await expect(page.getByTestId('stock-prep-refresh-project')).toHaveText(projectNo)
    }
    await openProjectQueue(SYN_PROJECT_B)
    await expect(holds).toHaveCount(2)
    await expect(holds.and(page.locator('[data-hold-kind="continuation_candidate"]'))).toBeVisible()
    await expect(childCard).toHaveCount(0)
    await expect(page.getByTestId(reminderId)).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-refresh-review-after-deferral-filter')).toHaveCount(0)

    await openProjectQueue(SYN_PROJECT_A)
    await page.getByTestId('stock-prep-refresh-only-deferred').click()
    await expect(page.getByTestId('stock-prep-refresh-review-after-deferral-filter')).toBeVisible()
    await page.getByTestId('stock-prep-refresh-show-all').click()
    await expect(childCard.getByTestId(reminderId)).toBeVisible()
    await expect(childCard.getByTestId(reminderId)).toHaveText(reminder)
    const keep = childCard.getByTestId('stock-prep-refresh-keep')
    await expect(keep).toBeEnabled()
    expect(log.calls.filter(call => call.method !== 'GET').map(call => call.path)).toEqual([dispatchPath])

    const [response] = await Promise.all([
      page.waitForResponse(reply => new URL(reply.url()).pathname.endsWith('/holds/' + changedHoldId + '/keep')),
      keep.click(),
    ])
    expect(response.ok()).toBe(true)
    expect(response.request().postDataJSON()).toEqual({
      tenantId: SYN_TENANT_ID, confirmProjectNo: SYN_PROJECT_A, holdFingerprint: '7'.repeat(64),
    })
    await expect(childCard.getByTestId(deferredBadgeId)).toHaveText('已暂缓 · 仍待确认')
    await expect(childCard.getByTestId(reminderId)).toHaveCount(0)
    await expectLinkedRows()
    await page.getByTestId('stock-prep-refresh-only-deferred').click()
    await expect(page.getByTestId('stock-prep-refresh-filtered')).toContainText('只看暂缓 · 已显示 2 / 2 项')
    expect(log.calls.filter(call => call.method !== 'GET').map(({ method, path }) => ({ method, path })))
      .toEqual([{ method: 'POST', path: dispatchPath }, { method: 'POST', path: new URL(response.url()).pathname }])
    expectNoUnmockedRoutes(log)
  })

  test('RA-24 已补足的物料显示数量依据，另一项仍待核对', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedCoveredSupplement', tab: 'refresh-queue', projectNo: SYN_PROJECT_A,
    })
    const proposal = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    const row = proposal.getByTestId('stock-prep-refresh-change-plan-row').filter({ hasText: 'SYN-KEY-0001' })
    await expect(row.getByTestId('stock-prep-selected-no-dispatch')).toHaveText('本批来源数量与已核对的需求数量一致，无需再次下发。')
    const otherHold = page.getByTestId('stock-prep-refresh-hold').filter({ hasText: 'SYN-PART-SIBLING' })
    await expect(otherHold.getByTestId('stock-prep-refresh-deferred-badge')).toHaveText('已暂缓 · 仍待确认')
    await expect(proposal.getByTestId('stock-prep-selected-no-dispatch')).toHaveCount(1)
    await expect(row).toContainText('原行差 +3')

    const openBasis = row.getByTestId('stock-prep-selected-dispatch-open')
    await expect(openBasis).toHaveText('查看数量依据')
    await openBasis.click()
    const basis = proposal.getByTestId('stock-prep-selected-dispatch')
    await expect(basis.getByText('数量核对', { exact: true })).toBeVisible()
    await expect(basis).toContainText('本批来源数量 5')
    await expect(basis.getByTestId('stock-prep-selected-covered-bases')).toContainText('基准数量 5 · 数量未变，无需补差')
    for (const id of ['choice', 'project-no', 'submit']) {
      await expect(basis.getByTestId('stock-prep-selected-dispatch-' + id)).toHaveCount(0)
    }

    await basis.getByRole('button', { name: '关闭', exact: true }).click()
    await expect(openBasis).toBeFocused()
    await expect(otherHold.getByTestId('stock-prep-refresh-deferred-badge')).toBeVisible()
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])

    await proposal.getByTestId('stock-prep-refresh-change-plan-ack').locator('input').check()
    await proposal.getByTestId('stock-prep-refresh-change-plan-typed-project-no').fill(SYN_PROJECT_A)
    const [response] = await Promise.all([
      page.waitForResponse(reply => new URL(reply.url()).pathname.endsWith('/change-plans/confirm')),
      proposal.getByTestId('stock-prep-refresh-change-plan-confirm').click(),
    ])
    expect(response.status()).toBe(409)
    await expect(page.getByTestId('stock-prep-refresh-change-plan-error')).toContainText(/按物料.*下发/)
    await expect(otherHold.getByTestId('stock-prep-refresh-deferred-badge')).toBeVisible()
    await expect(page.getByTestId('stock-prep-refresh-preview-again')).toHaveCount(0)
    expect(log.calls.filter(call => call.method !== 'GET').map(call => call.path)).toEqual([new URL(response.url()).pathname])
    expectNoUnmockedRoutes(log)
  })

  test('RA-05 拉取人员:变更待复核 —— rail 计数 1、横幅入口;读完两页 + 结论 + 项目号才可复核;复核后回到项目备料要核对', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'puller', scenario: 'governedReview', projectNo: SYN_PROJECT_A })
    const banner = page.locator('[data-testid="stock-prep-project-board-refresh-banner"]')
    await expect(banner).toHaveAttribute('data-refresh-status', 'change_pending_review')
    await expect(page.locator('[data-testid="stock-prep-rail-count-refresh-queue"]')).toHaveText('1')
    await page.locator('[data-testid="stock-prep-project-board-refresh-open-queue"]').click()
    await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', 'refresh-queue')
    await expect(page.locator('[data-testid="stock-prep-refresh-queue"]')).toHaveAttribute('data-refresh-rendering', 'review_pending')
    const review = page.locator('[data-testid="stock-prep-refresh-change-review"]')
    await expect(review).toContainText('这份变更计划是您确认的')
    const complete = review.locator('[data-testid="stock-prep-refresh-change-review-complete"]')
    await review.locator('[data-testid="stock-prep-refresh-change-review-conclusion-handled"] input').check()
    await review.locator('[data-testid="stock-prep-refresh-change-review-typed-project-no"]').fill(SYN_PROJECT_A)
    await expect(complete, 'page 2 of 2 not read yet').toBeDisabled()
    await review.locator('[data-testid="stock-prep-refresh-change-review-next"]').click()
    await expect(review.locator('[data-testid="stock-prep-refresh-change-review-pages"]')).toContainText('已看 2 / 2 页')
    await expect(complete).toBeEnabled()
    await complete.click()
    await expect(page.locator('[data-testid="stock-prep-refresh-preview-again"]')).toContainText('核对')
    expect(log.count('POST', '/refresh/change-reviews/complete')).toBe(1)
    await page.locator('[data-testid="stock-prep-refresh-go-preview"]').click()
    await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', 'project-board')
    await expect(page.locator('[data-testid="stock-prep-project-board-refresh-banner"]')).toContainText('待核对')
    await expect(page.locator('[data-testid="stock-prep-project-sync-check"]')).toBeVisible()
    expectNoUnmockedRoutes(log)
  })

  test('RA-06 一线:变更待复核只有横幅,没有入口、没有 rail 计数、没有「物料变更确认」', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'operator', scenario: 'governedReview', projectNo: SYN_PROJECT_A })
    await expect(page.locator('[data-testid="stock-prep-project-board-refresh-banner"]')).toContainText('变更待复核')
    await expect(page.locator('[data-testid="stock-prep-project-board-refresh-open-queue"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="stock-prep-rail-count-refresh-queue"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="stock-prep-tab-refresh-queue"]')).toHaveCount(0)
    expect(log.calls.some((call) => call.path.includes('/change-plans/') || call.path.includes('/change-reviews/'))).toBe(false)
    expectNoUnmockedRoutes(log)
  })

  // 备料分批拉取第一期 step 6a-3 (S6-3, R-91) —— 「物料变更确认」's recovery card in the real browser.
  test('RA-07 拉取人员:失败待恢复 —— 输入项目号才可核对;核对后才可结束;结束要求重新试算(批次开关关着:没有批次行)', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'puller', scenario: 'governedRecovery', tab: 'refresh-queue', projectNo: SYN_PROJECT_A })
    const queue = page.locator('[data-testid="stock-prep-refresh-queue"]')
    await expect(queue).toHaveAttribute('data-refresh-rendering', 'recovery_pending')
    const card = page.locator('[data-testid="stock-prep-refresh-recovery"]')
    await expect(card).toContainText('上次写入未完成')
    const execution = card.locator('[data-testid="stock-prep-refresh-recovery-execution"]')
    await expect(execution).toHaveCount(1)
    await expect(execution.locator('[data-testid="stock-prep-refresh-recover"]')).toBeDisabled()
    await expect(execution.locator('[data-testid="stock-prep-refresh-recovery-close"]')).toBeDisabled()
    // A puller never sees the admin's runbook close.
    await expect(card.locator('[data-testid="stock-prep-refresh-close-unverified"]')).toHaveCount(0)
    await execution.locator('[data-testid="stock-prep-refresh-recovery-typed-project-no"]').fill(SYN_PROJECT_A)
    await execution.locator('[data-testid="stock-prep-refresh-recover"]').click()
    await expect(execution.locator('[data-testid="stock-prep-refresh-recovery-report"]')).toHaveAttribute('data-result', 'mixed')
    await expect(execution.locator('[data-testid="stock-prep-refresh-recovery-counts"]')).toContainText('计划写 3 行')
    await expect(execution.locator('[data-testid="stock-prep-refresh-recovery-pending-entry"]')).toHaveCount(2)
    // N-SWITCH: the switch is off in this world — no batch line anywhere.
    await expect(card.locator('[data-testid="stock-prep-refresh-recovery-execution-batch"]')).toHaveCount(0)
    await expect(card.locator('[data-testid="stock-prep-refresh-recovery-report-batch"]')).toHaveCount(0)
    await expect(execution.locator('[data-testid="stock-prep-refresh-recovery-close"]')).toBeEnabled()
    await execution.locator('[data-testid="stock-prep-refresh-recovery-close"]').click()
    await expect(page.locator('[data-testid="stock-prep-refresh-preview-again"]')).toHaveAttribute('data-preview-again', 'recovered')
    await expect(page.locator('[data-testid="stock-prep-refresh-preview-again"]')).toContainText('请重新试算')
    await expect(card).toHaveCount(0)
    expect(log.count('POST', '/recover')).toBe(2)
    for (const call of log.calls.filter((entry) => entry.path.includes('/refresh/'))) {
      expect(call.search, call.url).not.toContain('workspaceId')
      expect(call.search, call.url).not.toContain('limit=')
    }
    expectNoUnmockedRoutes(log)
  })

  test('RA-08 失败待恢复:拉取人员的横幅带入口;一线只看见「等待拉取人员核对」,不读执行记录', async ({ page }) => {
    let log = await openStockPrepHarness(page, { actor: 'puller', scenario: 'governedRecovery', projectNo: SYN_PROJECT_A })
    const banner = page.locator('[data-testid="stock-prep-project-board-refresh-banner"]')
    await expect(banner).toHaveAttribute('data-refresh-status', 'failed_pending_recovery')
    await expect(banner).toContainText('等待拉取人员核对')
    await page.locator('[data-testid="stock-prep-project-board-refresh-open-queue"]').click()
    await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', 'refresh-queue')
    await expect(page.locator('[data-testid="stock-prep-refresh-recovery"]')).toBeVisible()
    expectNoUnmockedRoutes(log)

    log = await openStockPrepHarness(page, { actor: 'operator', scenario: 'governedRecovery', projectNo: SYN_PROJECT_A })
    await expect(page.locator('[data-testid="stock-prep-project-board-refresh-banner"]')).toContainText('等待拉取人员核对')
    await expect(page.locator('[data-testid="stock-prep-project-board-refresh-open-queue"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="stock-prep-tab-refresh-queue"]')).toHaveCount(0)
    expect(log.calls.some((call) => call.path.includes('/refresh/executions'))).toBe(false)
    expectNoUnmockedRoutes(log)
  })

  test('RA-03 不受分批拉取管辖的项目:没有横幅、没有核对,rail 上也没有计数(休眠)', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'puller', scenario: 'ready', projectNo: SYN_PROJECT_A })
    await expect(page.locator('[data-testid="stock-prep-project-board-title"]')).toBeVisible()
    await expect(page.locator('[data-testid="stock-prep-project-board-refresh-banner"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="stock-prep-project-sync-check"]')).toHaveCount(0)
    await expect(page.locator('[data-testid="stock-prep-rail-count-refresh-queue"]')).toHaveCount(0)
    // The tab is there for a puller — and says 未启用 for this project.
    await clickStockPrepTab(page, 'refresh-queue')
    await expect(page.locator('[data-testid="stock-prep-refresh-queue"]')).toHaveAttribute('data-refresh-rendering', 'not_governed')
    // PR-9 dormancy tripwire: a not-governed project never reads the change plan.
    expect(log.calls.some((call) => call.path.includes('/change-plans/') || call.path.includes('/change-reviews/'))).toBe(false)
    // S6-3 dormancy tripwire: a not-governed project never reads the (audited) executions list.
    expect(log.calls.some((call) => call.path.includes('/refresh/executions'))).toBe(false)
    expectNoUnmockedRoutes(log)
  })
})

test.describe('BOM 归档快照与实际下发', () => {
  async function openArchive(page: Page, routes?: StockPrepRouteOptions) {
    // A platform administrator's old link to the snapshot page opens the named project.
    const log = await openStockPrepHarness(page, {
      actor: 'platform', scenario: 'archivedReceipts', tab: 'bom-snapshot-diff', projectNo: SYN_PROJECT_A, routes,
      query: { projectId: 'syn-retired-project' },
    })
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
    await page.getByTestId('stock-prep-project-batches-open').click()
    const picker = page.getByTestId('stock-prep-project-batches-select')
    await expect(picker.locator('option')).toHaveText(['请选择批次', '第 3 批', '第 2 批'])
    expect(log.count('GET', '/stock-preparation/projects')).toBe(0)
    expect(log.count('GET', '/stock-preparation/snapshot-batches')).toBe(0)
    expect(log.count('GET', `/projects/${SYN_PROJECT_A}/snapshot-batches`)).toBe(1)
    expect(log.calls.some(call => call.url.includes('syn-retired-project'))).toBe(false)
    await picker.selectOption({ label: '第 3 批' })
    await expect(page.getByTestId('stock-prep-dispatch-history-load')).toBeVisible()
    return log
  }

  test('RA-11 点击后才读取原始接收明细，未下发的 5 件仍可查，实际补差单独显示', async ({ page }) => {
    const log = await openArchive(page)
    const received = page.getByTestId('stock-prep-received-lines')
    const history = page.getByTestId('stock-prep-dispatch-history')
    expect(log.count('GET', '/received-lines')).toBe(0)
    expect(log.count('GET', '/dispatch-history')).toBe(0)
    await expect(received).toHaveCount(0)
    await page.getByTestId('stock-prep-received-lines-load').click()
    await expect(received.locator('tbody tr')).toHaveCount(2)
    await expect(received.locator('tbody tr').first().getByRole('cell')).toHaveText(['SYN-PART-0001', '示例支架', 'SYN-M1', '5', '件'])
    await expect(received.locator('tbody tr').last().getByRole('cell')).toHaveText(['SYN-PART-0002', '示例垫片', 'SYN-M2', '6', '片'])
    expect(log.count('GET', '/dispatch-history')).toBe(0)
    await expect(history).toHaveCount(0)
    await page.getByTestId('stock-prep-dispatch-history-load').click()
    await expect(history.locator('tbody tr')).toHaveCount(1)
    await expect(history.getByRole('cell')).toHaveText(['SYN-PART-0002', /^6 片\s+型号 SYN-M2\s*定位原始行$/, /5 片.*第 2 批独立需求/, '补差', '1 片'])
    await expect(history).not.toContainText('SYN-PART-0001')
    await expect(received.locator('tbody tr').first().getByRole('cell')).toHaveText(['SYN-PART-0001', '示例支架', 'SYN-M1', '5', '件'])
    const reads = log.urls('/received-lines')
    expect(reads).toHaveLength(1)
    const requested = new URL(reads[0])
    expect(requested.pathname).toBe('/api/integration/stock-preparation/snapshot-batches/syn-batch-0003/received-lines')
    // The project handle stays on the server: 按批次查看 asks by batch alone.
    expect(requested.search).toBe('?page=0')
    expect(log.count('GET', '/syn-batch-0003/dispatch-history')).toBe(1)
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-38 在同一批分别查看原始接收、规格保护处理记录和实际下发', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'archivedReceipts', tab: 'project-board', projectNo: SYN_PROJECT_A,
      routes: { archivedProtectedSpecReview: true },
    })
    await page.getByTestId('stock-prep-project-batches-open').click()
    const picker = page.getByTestId('stock-prep-project-batches-select')
    await picker.selectOption({ label: '第 3 批' })
    const review = page.getByTestId('stock-prep-protected-spec-reviews')
    await expect(review).toHaveCount(0)
    await page.getByTestId('stock-prep-received-lines-load').click()
    const received = page.getByTestId('stock-prep-received-lines').getByRole('row').filter({ hasText: 'SYN-PART-0001' })
    await expect(received.getByRole('cell')).toHaveText(['SYN-PART-0001', '示例支架', 'SYN-M2', '5', '件'])
    await expect(review.getByRole('heading')).toHaveText('本批处理记录')
    await expect(review.getByTestId('stock-prep-protected-spec-review')).toHaveCount(1)
    await expect(review).toContainText('SYN-PART-0001 · 接收型号 SYN-M2')
    await expect(review).toContainText('确认时间')
    await expect(review).toContainText('确认失效时间')
    await expect(review).toContainText('原规格受保护。本次确认未写入')
    await expect(review.getByTestId('stock-prep-protected-spec-deferred')).toContainText('暂缓时间')
    expect(await review.locator('time').evaluateAll(times => times.map(time => time.getAttribute('datetime')))).toEqual([
      '2026-12-20T03:00:00.000Z', '2026-12-20T03:02:00.000Z', '2026-12-20T03:05:00.000Z',
    ])
    expect(log.count('GET', '/dispatch-history')).toBe(0)
    const [history] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/syn-batch-0003/dispatch-history')),
      page.getByTestId('stock-prep-dispatch-history-load').click(),
    ])
    expect((await history.json()).data).toMatchObject({ dispatchedCount: 0, rows: [] })
    await expect(page.getByText('本批次暂无已下发记录。', { exact: true })).toBeVisible()
    await expect(received.getByRole('cell').nth(3)).toHaveText('5')

    await picker.selectOption({ label: '第 2 批' })
    await expect(review).toHaveCount(0)
    await page.getByTestId('stock-prep-received-lines-load').click()
    await expect(received.getByRole('cell').nth(3)).toHaveText('2')
    await expect(review).toHaveCount(0)
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-51 普通写入可从项目看板打开归档，确认原始接收可用后刷新已展开的批次', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'platform', scenario: 'archivedReceipts', tab: 'project-board', projectNo: SYN_PROJECT_A,
    })
    const batchesPath = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/snapshot-batches`
    const actionPath = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1'
    const archivePath = actionPath + '/mvp-persist'
    const knownBatch = { snapshotBatchId: 'syn-batch-0003', snapshotVersion: 3 }
    const registeredBatch = { snapshotBatchId: 'syn-batch-0004', snapshotVersion: 4 }
    let jobs = 0
    let writes = 0
    let archives = 0
    const batchReads: URL[] = []
    await routeStockPrepApi(page, url => url.pathname === batchesPath, async route => {
      expect(route.request().method()).toBe('GET')
      batchReads.push(new URL(route.request().url()))
      const batches = archives >= 2 ? [registeredBatch, knownBatch] : [knownBatch]
      await route.fulfill({ json: { ok: true, data: { batches, page: { index: 0, next: null } } } })
    })
    await routeStockPrepApi(page, url => url.pathname === actionPath + '/dry-run-jobs', async route => {
      if (route.request().method() === 'POST') {
        jobs++
        await route.fulfill({ status: 202, json: { ok: true, data: { status: 'running' } } })
      } else {
        await route.fulfill({ json: { ok: true, data: { status: 'succeeded', result: {
          status: 'ready', canApply: true, dryRunToken: `syn-post-write-${jobs}`,
          counts: { add: 1, update: 0, skip: 0, inactive: 0, manual_confirm: 0 },
        } } } })
      }
    })
    await routeStockPrepApi(page, url => url.pathname === actionPath + '/apply', async route => {
      writes++
      expect(route.request().postDataJSON()).toMatchObject({
        parameters: { projectNo: SYN_PROJECT_A }, confirm: { dryRunToken: `syn-post-write-${writes}` },
      })
      await route.fulfill({ json: { ok: true, data: { status: 'succeeded', apply: { counts: { created: 1 } } } } })
    })
    await routeStockPrepApi(page, url => url.pathname === archivePath, async route => {
      archives++
      const data = archives === 1 ? { status: 'created', persisted: true, created: { batch: 1 } }
        : { status: 'skipped_existing', persisted: false, registeredIntakeAvailable: true }
      await route.fulfill({ status: archives === 1 ? 201 : 200, json: { ok: true, data } })
    })
    const toggle = page.getByTestId('stock-prep-project-batches-open')
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const workbench = page.getByTestId('stock-prep-panel')
    const run = page.getByTestId('stock-prep-project-sync-run')
    const confirmWrite = page.getByTestId('stock-prep-project-sync-target-prompt-confirm')
    const verdict = page.getByTestId('stock-prep-project-sync-verdict')
    const openProjectBatches = page.getByTestId('stock-prep-project-sync-open-project-batches')
    const openGlobalDiff = page.getByTestId('stock-prep-project-sync-open-diff')
    const archiveStep = page.getByTestId('stock-prep-project-sync-step').and(page.locator('[data-step="archive"]'))
    const archiveNext = archiveStep.getByTestId('stock-prep-project-sync-step-next')
    const newBatchOption = picker.locator(`option[value="${registeredBatch.snapshotBatchId}"]`)
    const sync = async () => {
      await run.click()
      const [response] = await Promise.all([
        page.waitForResponse(result => new URL(result.url()).pathname === archivePath && result.ok()),
        confirmWrite.click(),
      ])
      await expect(verdict).toHaveAttribute('data-verdict', 'imported')
      return (await response.json()).data
    }

    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await expect(openProjectBatches).toHaveCount(0)
    expect(await sync()).not.toHaveProperty('registeredIntakeAvailable')
    await expect(archiveNext).toHaveText('请在「按批次查看」核对本次原始接收是否已列出。')
    await expect(openGlobalDiff).toHaveCount(0)
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    expect(batchReads).toHaveLength(0)

    await expect(openProjectBatches).toHaveText('按批次查看')
    await openProjectBatches.click()
    await expect(workbench).toHaveAttribute('data-active', 'project-board')
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(toggle).toBeFocused()
    await picker.selectOption(knownBatch.snapshotBatchId)
    await expect(newBatchOption).toHaveCount(0)
    expect(batchReads.map(url => url.searchParams.get('page'))).toEqual(['0'])
    expect(log.count('GET', '/received-lines')).toBe(0)
    await page.getByTestId('stock-prep-received-lines-load').click()
    const received = page.getByTestId('stock-prep-received-lines').locator('tbody tr')
    await expect(received).not.toHaveCount(0)
    const original = await received.getByRole('cell').allTextContents()

    expect(await sync()).toMatchObject({ persisted: false, registeredIntakeAvailable: true })
    await expect(archiveNext).toHaveText('本次原始接收可按批次查看。')
    await expect(openGlobalDiff).toHaveCount(0)
    await expect(newBatchOption).toHaveCount(1)
    expect(batchReads.map(url => url.searchParams.get('page'))).toEqual(['0', '0'])
    await expect(picker).toHaveValue(knownBatch.snapshotBatchId)
    await expect(received.getByRole('cell')).toHaveText(original)
    const olderBatchReads = log.count('GET', '/syn-batch-0003/received-lines')

    await openProjectBatches.click()
    await expect(workbench).toHaveAttribute('data-active', 'project-board')
    await expect(toggle).toHaveAttribute('aria-expanded', 'true')
    await expect(picker).toHaveValue(knownBatch.snapshotBatchId)
    await expect(received.getByRole('cell')).toHaveText(original)
    await expect(page.getByTestId('stock-prep-project-sync-received-archive')).toHaveCount(0)
    expect({ jobs, writes, archives, batchReads: batchReads.length }).toEqual({ jobs: 2, writes: 2, archives: 2, batchReads: 2 })
    expect(log.count('GET', '/syn-batch-0003/received-lines')).toBe(olderBatchReads)
    expect(log.count('GET', '/syn-batch-0004/received-lines')).toBe(0)
    expectNoUnmockedRoutes(log)
  })

  test('RA-39 原行规格写回单列处理记录，原始接收 2 件且没有实际下发', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'archivedReceipts', tab: 'project-board', projectNo: SYN_PROJECT_A,
      routes: { archivedAppliedSpecChange: true },
    })
    await page.getByTestId('stock-prep-project-batches-open').click()
    const picker = page.getByTestId('stock-prep-project-batches-select')
    await picker.selectOption({ label: '第 3 批' })
    const applied = page.getByTestId('stock-prep-applied-spec-review')
    await expect(applied).toHaveCount(0)
    await page.getByTestId('stock-prep-received-lines-load').click()
    const received = page.getByTestId('stock-prep-received-lines').locator('tbody tr')
    await expect(received).toHaveCount(1)
    await expect(received.getByRole('cell')).toHaveText(['SYN-PART-0001', '示例支架', 'SYN-M2', '2', '件'])
    await expect(page.getByRole('heading', { name: '本批处理记录' })).toHaveCount(1)
    await expect(applied).toContainText('原行规格已写回')
    await expect(applied).toContainText('SYN-M1 → SYN-M2')
    await expect(applied).toContainText('待复核')
    await expect(applied).not.toContainText('接收数量')
    await expect(page.getByTestId('stock-prep-protected-spec-review')).toHaveCount(0)
    expect(await applied.locator('time').evaluateAll(times => times.map(time => time.getAttribute('datetime')))).toEqual([
      '2026-12-20T03:00:00.000Z', '2026-12-20T03:02:00.000Z',
    ])
    expect(log.count('GET', '/dispatch-history')).toBe(0)
    const [history] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/syn-batch-0003/dispatch-history')),
      page.getByTestId('stock-prep-dispatch-history-load').click(),
    ])
    expect((await history.json()).data).toMatchObject({ dispatchedCount: 0, rows: [] })
    await expect(page.getByText('本批次暂无已下发记录。', { exact: true })).toBeVisible()
    await expect(applied).toBeVisible()
    await page.getByTestId('stock-prep-received-lines-close').click()
    await expect(applied).toHaveCount(0)
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-41 原样试算两次后单独暂缓，只在原批显示且实际下发仍为空', async ({ page }) => {
    const deferredAt = '2026-12-20T03:02:00.000Z'
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedBasisChoice', tab: 'project-board', projectNo: SYN_PROJECT_A,
      routes: { archiveSelectedDispatch: true, dispatchTargetStatus: () => 'active', standaloneDeferralAt: deferredAt },
    })
    const batch = { snapshotBatchId: 'syn-batch-0003', snapshotVersion: 3 }
    const snapshotPath = '/api/integration/stock-preparation/snapshot-batches/' + batch.snapshotBatchId
    const holdsPath = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A + '/refresh/holds'
    const jobsPath = '/api/integration/table-actions/plm.stock-preparation.pull-bom.v1/dry-run-jobs'
    const waitFor = (method: string, path: string) => page.waitForResponse(response =>
      response.request().method() === method && new URL(response.url()).pathname === path && response.ok(),
    )
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const received = page.getByTestId('stock-prep-received-lines')
    const receivedLine = received.getByRole('row').filter({ hasText: 'SYN-PART-0002' })
    const standalone = page.getByTestId('stock-prep-standalone-deferral')
    const openBatch = async () => {
      await page.getByTestId('stock-prep-project-batches-open').click()
      await picker.selectOption(batch.snapshotBatchId)
      const [response] = await Promise.all([
        waitFor('GET', snapshotPath + '/received-lines'), page.getByTestId('stock-prep-received-lines-load').click(),
      ])
      await expect(receivedLine.getByRole('cell')).toHaveText(['SYN-PART-0002', '示例垫片', 'SYN-M2', '6', '片'])
      return (await response.json()).data
    }
    const original = await openBatch()
    expect(original).toMatchObject(batch)
    expect(original.standaloneDeferrals).toBeUndefined()
    await expect(standalone).toHaveCount(0)

    const run = page.getByTestId('stock-prep-project-sync-run')
    const verdict = page.getByTestId('stock-prep-project-sync-verdict')
    const repull = page.getByTestId('stock-prep-project-sync-target-prompt')
    const preview = async () => {
      await run.click()
      await expect(repull).toHaveAttribute('data-prompt', 'repull')
      const [enqueued, completed] = await Promise.all([
        waitFor('POST', jobsPath), waitFor('GET', jobsPath),
        repull.getByTestId('stock-prep-project-sync-target-prompt-confirm').click(),
      ])
      expect(enqueued.status()).toBe(202)
      expect(enqueued.request().postDataJSON()).toMatchObject({ parameters: { projectNo: SYN_PROJECT_A } })
      expect(new URL(completed.url()).searchParams.get('projectNo')).toBe(SYN_PROJECT_A)
      const job = (await completed.json()).data
      expect(job).toMatchObject({
        jobId: (await enqueued.json()).data.jobId, status: 'succeeded',
        result: { status: 'suspended', refreshHold: { held: true, holdCount: 1 }, dryRunToken: null },
      })
      await expect(verdict).toHaveAttribute('data-verdict', 'suspended')
      await expect(run).toBeEnabled()
      return job
    }
    const first = await preview()
    const second = await preview()
    expect(second.jobId).not.toBe(first.jobId)
    expect(second.result.refreshHold).toEqual(first.result.refreshHold)

    const [holdsResponse] = await Promise.all([
      waitFor('GET', holdsPath), page.getByTestId('stock-prep-project-sync-open-refresh-queue').click(),
    ])
    const holds = (await holdsResponse.json()).data
    expect(holds).toMatchObject({ holdSetFingerprint: second.result.refreshHold.holdSetFingerprint, page: { holds: [{
      id: 'syn-hold-content-0001', status: 'open',
    }] } })
    expect(holds.page.holds[0].previouslyKept).not.toBe(true)
    const [{ id, fingerprint }] = holds.page.holds
    const keepPath = `${holdsPath}/${id}/keep`
    const hold = page.getByTestId('stock-prep-refresh-hold').filter({ hasText: 'SYN-PART-0002' })
    const defer = hold.getByRole('button', { name: '暂不处理' })
    await expect(defer).toBeEnabled()
    const [accepted] = await Promise.all([waitFor('POST', keepPath), defer.click()])
    expect(accepted.request().postDataJSON()).toEqual({
      tenantId: SYN_TENANT_ID, confirmProjectNo: SYN_PROJECT_A, holdFingerprint: fingerprint,
    })
    expect((await accepted.json()).data).toEqual({ kept: true, holdId: id })
    await expect(page.getByTestId('stock-prep-refresh-notice')).toContainText('已列入暂缓清单')

    await clickStockPrepTab(page, 'project-board')
    const archived = await openBatch()
    expect(archived).toEqual({
      ...original, standaloneDeferrals: [{ snapshotLineId: 'syn-line-0003', deferredAt }],
    })
    await expect(page.getByRole('heading', { name: '本批处理记录' })).toHaveCount(1)
    await expect(standalone).toHaveCount(1)
    await expect(standalone.locator('..').getByText('SYN-PART-0002', { exact: true })).toBeVisible()
    await expect(standalone).toContainText('已暂缓')
    await expect(standalone.locator('time')).toHaveAttribute('datetime', deferredAt)
    await expect(page.getByTestId('stock-prep-selected-deferral')).toHaveCount(0)

    const [history] = await Promise.all([
      waitFor('GET', snapshotPath + '/dispatch-history'),
      page.getByTestId('stock-prep-dispatch-history-load').click(),
    ])
    expect((await history.json()).data).toMatchObject({ ...batch, dispatchedCount: 0, rows: [] })
    await expect(page.getByText('本批次暂无已下发记录。', { exact: true })).toBeVisible()
    await expect(page.getByTestId('stock-prep-dispatch-fill-progress-open')).toHaveCount(0)
    await expect(standalone).toBeVisible()

    await picker.selectOption({ label: '第 2 批' })
    await expect(standalone).toHaveCount(0)
    const [neighbor] = await Promise.all([
      waitFor('GET', '/api/integration/stock-preparation/snapshot-batches/syn-batch-0002/received-lines'),
      page.getByTestId('stock-prep-received-lines-load').click(),
    ])
    expect((await neighbor.json()).data.standaloneDeferrals).toBeUndefined()
    await expect(receivedLine.getByRole('cell').nth(3)).toHaveText('5')
    await expect(standalone).toHaveCount(0)
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])).toEqual([
      ['POST', jobsPath], ['POST', jobsPath], ['POST', keepPath],
    ])
    expectNoUnmockedRoutes(log)
  })

  test('RA-42 原行名称写回和复核仅在原接收批次展示，实际下发为空', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'archivedReceipts', tab: 'project-board', projectNo: SYN_PROJECT_A,
      routes: { archivedAppliedNameChange: true },
    })
    await page.getByTestId('stock-prep-project-batches-open').click()
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const received = page.getByTestId('stock-prep-received-lines').locator('tbody tr')
    const applied = page.getByTestId('stock-prep-applied-name-review')
    await picker.selectOption({ label: '第 3 批' })
    await page.getByTestId('stock-prep-received-lines-load').click()
    await expect(received.getByRole('cell')).toHaveText(['SYN-PART-0001', '示例加固支架', 'SYN-M1', '2', '件'])
    await expect(page.getByRole('heading', { name: '本批处理记录' })).toHaveCount(1)
    await expect(applied).toContainText('原行名称已写回')
    await expect(applied).toContainText('示例支架 → 示例加固支架')
    await expect(applied.getByTestId('stock-prep-applied-name-reviewed').locator('time')).toHaveAttribute('datetime', '2026-12-20T03:05:00.000Z')
    await expect(page.getByTestId('stock-prep-applied-spec-review')).toHaveCount(0)
    await page.getByTestId('stock-prep-dispatch-history-load').click()
    await expect(page.getByText('本批次暂无已下发记录。', { exact: true })).toBeVisible()
    await expect(applied).toHaveCount(1)

    await picker.selectOption({ label: '第 2 批' })
    await page.getByTestId('stock-prep-received-lines-load').click()
    await expect(received.getByRole('cell')).toHaveText(['SYN-PART-0001', '示例支架', 'SYN-M1', '2', '件'])
    await expect(applied).toHaveCount(0)
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-43 同一原行的名称和规格共用处理记录及时间，实际下发为空', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'archivedReceipts', tab: 'project-board', projectNo: SYN_PROJECT_A,
      routes: { archivedAppliedNameChange: true, archivedAppliedSpecChange: true },
    })
    await page.getByTestId('stock-prep-project-batches-open').click()
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const loadReceived = page.getByTestId('stock-prep-received-lines-load')
    const received = page.getByTestId('stock-prep-received-lines').locator('tbody tr')
    const records = page.getByTestId('stock-prep-protected-spec-reviews')
    const material = records.getByRole('listitem')
    const paired = material.getByTestId('stock-prep-applied-paired-review')
    await picker.selectOption({ label: '第 3 批' })
    await loadReceived.click()
    await expect(received.getByRole('cell')).toHaveText(['SYN-PART-0001', '示例加固支架', 'SYN-M2', '2', '件'])
    await expect(records.getByRole('heading', { name: '本批处理记录' })).toHaveCount(1)
    await expect(material).toHaveCount(1)
    await expect(material.getByText('SYN-PART-0001', { exact: true })).toBeVisible()
    await expect(paired).toContainText('原行名称和规格已写回')
    await expect(paired).toContainText('示例支架 → 示例加固支架')
    await expect(paired).toContainText('SYN-M1 → SYN-M2')
    expect(await records.locator('time').evaluateAll(times => times.map(time => time.getAttribute('datetime')))).toEqual([
      '2026-12-20T03:00:00.000Z', '2026-12-20T03:02:00.000Z', '2026-12-20T03:05:00.000Z',
    ])
    const [history] = await Promise.all([
      page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/syn-batch-0003/dispatch-history')),
      page.getByTestId('stock-prep-dispatch-history-load').click(),
    ])
    expect((await history.json()).data).toMatchObject({ dispatchedCount: 0, rows: [] })
    await expect(page.getByText('本批次暂无已下发记录。', { exact: true })).toBeVisible()
    await expect(paired).toBeVisible()

    await picker.selectOption({ label: '第 2 批' })
    await expect(records).toHaveCount(0)
    await loadReceived.click()
    await expect(received.getByRole('cell')).toHaveText(['SYN-PART-0001', '示例支架', 'SYN-M1', '2', '件'])
    await expect(records).toHaveCount(0)
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-12 切换快照后，较晚返回的前一批原始明细不会覆盖当前批次', async ({ page }) => {
    let release!: () => void
    const paused = new Promise<void>(resolve => { release = resolve })
    const log = await openArchive(page, { beforeReceivedLines: async batch => {
      if (batch === 'syn-batch-0003') await paused
    } })
    const load = page.getByTestId('stock-prep-received-lines-load')
    const received = page.getByTestId('stock-prep-received-lines')
    const late = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/syn-batch-0003/received-lines'))
    try {
      await load.click()
      await expect.poll(() => log.count('GET', '/syn-batch-0003/received-lines')).toBe(1)
      await expect(load).toBeDisabled()
      await page.getByTestId('stock-prep-project-batches-select').selectOption({ label: '第 2 批' })
      await load.click()
      await expect(received.locator('tbody tr').first().getByRole('cell')).toHaveText(['SYN-PART-0001', '示例支架', 'SYN-M1', '2', '件'])
    } finally {
      release()
    }
    await (await late).finished()
    await page.getByTestId('stock-prep-dispatch-history-load').click()
    const currentHistory = page.getByTestId('stock-prep-dispatch-history')
    await expect(currentHistory.getByRole('cell')).toHaveText(['SYN-PART-0002', /^5 片\s+型号 SYN-M2\s*定位原始行$/, '—', '独立新增', '5 片'])
    await expect(currentHistory.getByTestId('stock-prep-dispatch-received-model')).toHaveText('型号 SYN-M2')
    await expect(received.locator('tbody tr').first().getByRole('cell')).toHaveText(['SYN-PART-0001', '示例支架', 'SYN-M1', '2', '件'])
    const currentLine = received.locator('[data-received-line="syn-batch-0002-line-b"]')
    const locate = currentHistory.getByTestId('stock-prep-dispatch-locate-received-line')
    await expect(received.locator('[data-received-line="syn-batch-0003-line-b"]')).toHaveCount(0)
    await expect(currentLine.getByRole('cell')).toHaveText(['SYN-PART-0002', '示例垫片', 'SYN-M2', '5', '片'])
    await expect(currentLine).not.toBeFocused()
    const beforeLocate = log.calls.length
    await locate.click()
    await expect(currentLine).toBeFocused()
    expect(log.calls.slice(beforeLocate)).toEqual([])
    await page.getByTestId('stock-prep-received-lines-close').click()
    await expect(locate).toHaveCount(0)
    await expect(currentHistory.getByRole('cell')).toHaveText(['SYN-PART-0002', '5 片', '—', '独立新增', '5 片'])
    expect(log.count('GET', '/received-lines')).toBe(2)
    expect(log.count('GET', '/syn-batch-0002/dispatch-history')).toBe(1)
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-13 拉取人员从当前项目按批次看接收与下发，不经过管理员快照页', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'puller', scenario: 'archivedReceipts', tab: 'project-board', projectNo: SYN_PROJECT_A })
    const open = page.getByTestId('stock-prep-project-batches-open')
    await expect(open).toBeVisible()
    await expect(page.getByTestId('stock-prep-tab-bom-snapshot-diff')).toHaveCount(0)
    expect(log.count('GET', '/snapshot-batches')).toBe(0)
    await open.click()
    const picker = page.getByTestId('stock-prep-project-batches-select')
    await expect(picker.locator('option')).toHaveText(['请选择批次', '第 3 批', '第 2 批'])
    expect(log.count('GET', '/received-lines')).toBe(0)
    await picker.selectOption({ label: '第 3 批' })
    await expect(page.getByTestId('stock-prep-received-lines-load')).toBeVisible()
    expect(log.count('GET', '/received-lines')).toBe(0)
    await page.getByTestId('stock-prep-received-lines-load').click()
    const received = page.getByTestId('stock-prep-received-lines')
    await expect(received.locator('tbody tr').first().getByRole('cell')).toHaveText(['SYN-PART-0001', '示例支架', 'SYN-M1', '5', '件'])
    expect(log.count('GET', '/dispatch-history')).toBe(0)
    await page.getByTestId('stock-prep-dispatch-history-load').click()
    const history = page.getByTestId('stock-prep-dispatch-history')
    await expect(history.getByRole('cell')).toHaveText(['SYN-PART-0002', /^6 片\s+型号 SYN-M2\s*定位原始行$/, /5 片.*第 2 批独立需求/, '补差', '1 片'])
    await expect(history.getByTestId('stock-prep-dispatch-open-record')).toHaveCount(0)
    await picker.selectOption({ label: '第 2 批' })
    await expect(received).toHaveCount(0)
    await expect(history).toHaveCount(0)
    await page.getByTestId('stock-prep-received-lines-load').click()
    await expect(received.locator('tbody tr').first().getByRole('cell')).toHaveText(['SYN-PART-0001', '示例支架', 'SYN-M1', '2', '件'])
    await open.click()
    await expect(received).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
    const archiveCalls = log.calls.filter(call => call.path.includes('/snapshot-batches'))
    expect(archiveCalls.map(call => call.path + call.search)).toEqual([
      '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A + '/snapshot-batches?page=0',
      '/api/integration/stock-preparation/snapshot-batches/syn-batch-0003/received-lines?page=0',
      '/api/integration/stock-preparation/snapshot-batches/syn-batch-0003/dispatch-history',
      '/api/integration/stock-preparation/snapshot-batches/syn-batch-0002/received-lines?page=0',
    ])
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-14 没有拉取权限的一线人员在相同项目看不到批次入口', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'operator', scenario: 'archivedReceipts', tab: 'project-board', projectNo: SYN_PROJECT_A })
    await expect(page.getByTestId('stock-prep-project-board-status')).toBeVisible()
    await expect(page.getByTestId('stock-prep-project-target-status')).toHaveAttribute('data-target-status', 'active')
    await expect(page.getByTestId('stock-prep-project-batches-open')).toHaveCount(0)
    expect(log.calls.filter(call => call.path.includes('/snapshot-batches'))).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-15 拉取人员切换工作区后立即收起已读取的项目批次', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'puller', scenario: 'archivedReceipts', tab: 'project-board', projectNo: SYN_PROJECT_A })
    await page.getByTestId('stock-prep-project-batches-open').click()
    const picker = page.getByTestId('stock-prep-project-batches-select')
    await picker.selectOption({ label: '第 3 批' })
    await page.getByTestId('stock-prep-received-lines-load').click()
    await expect(page.getByTestId('stock-prep-received-lines')).toContainText('SYN-M1')
    await page.evaluate(() => {
      localStorage.setItem('workspaceId', 'syn-workspace-other')
      window.dispatchEvent(new StorageEvent('storage', { key: 'workspaceId', newValue: 'syn-workspace-other' }))
    })
    await expect(picker).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-received-lines')).toHaveCount(0)
    expect(log.count('GET', '/received-lines')).toBe(1)
    expect(log.count('GET', '/dispatch-history')).toBe(0)
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-16 拉取人员看见本批 PLM 增量，实际下发仍只有已确认的另一条', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'puller', scenario: 'archivedReceipts', tab: 'project-board', projectNo: SYN_PROJECT_A })
    await page.getByTestId('stock-prep-project-batches-open').click()
    await page.getByTestId('stock-prep-project-batches-select').selectOption({ label: '第 3 批' })
    expect(log.count('GET', '/changes')).toBe(0)
    await page.getByTestId('stock-prep-batch-changes-load').click()
    await expect(page.getByTestId('stock-prep-batch-changes-baseline')).toHaveText('与 PLM 第 2 批比较')
    await expect(page.getByTestId('stock-prep-batch-changes-counts')).toHaveText('数量增加 2')
    const rows = page.getByTestId('stock-prep-batch-changes').locator('tbody tr')
    await expect(rows).toHaveCount(2)
    await expect(rows.first()).toContainText('SYN-PART-0001')
    await expect(rows.first()).toContainText('2 → 5 件')
    await expect(rows.first()).toContainText('+3')
    expect(log.count('GET', '/dispatch-history')).toBe(0)
    await page.getByTestId('stock-prep-dispatch-history-load').click()
    const dispatched = page.getByTestId('stock-prep-dispatch-history').locator('tbody tr')
    await expect(dispatched).toHaveCount(1)
    await expect(dispatched.first()).toContainText('SYN-PART-0002')
    await expect(dispatched.first().getByRole('cell').last()).toHaveText('1 片')
    const reads = log.calls.filter(call => call.path.endsWith('/changes'))
    expect(reads.map(call => [call.method, call.search])).toEqual([['GET', '?page=0']])
    expect(log.calls.every(call => call.method === 'GET')).toBe(true)
    expectNoUnmockedRoutes(log)
  })
})

test.describe('批次下发回执与待填写', () => {
  async function openRegisteredReceipt(
    page: Page,
    dispatchTargetStatus: NonNullable<StockPrepRouteOptions['dispatchTargetStatus']>,
    dispatchFillProgressStatus?: StockPrepRouteOptions['dispatchFillProgressStatus'],
    browserHistory = false,
    dispatchPendingViewStatus?: StockPrepRouteOptions['dispatchPendingViewStatus'],
  ) {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'archivedReceipts', tab: 'project-board', projectNo: SYN_PROJECT_A,
      ...(browserHistory ? { query: { harnessBrowserHistory: 'true' } } : {}),
      routes: { dispatchTargetStatus, dispatchFillProgressStatus, dispatchPendingViewStatus },
    })
    await expect(page.getByTestId('stock-prep-project-target-status')).toHaveAttribute('data-target-status', 'active')
    const batches = page.getByTestId('stock-prep-project-batches-open')
    await expect(batches).toHaveText('按批次查看')
    await expect(page.getByTestId('stock-prep-tab-bom-snapshot-diff')).toHaveCount(0)
    await batches.click()
    await page.getByTestId('stock-prep-project-batches-select').selectOption({ label: '第 3 批' })
    await page.getByTestId('stock-prep-dispatch-history-load').click()
    const history = page.getByTestId('stock-prep-dispatch-history')
    await expect(history.locator('tbody tr')).toHaveCount(dispatchFillProgressStatus ? 2 : 1)
    const receipt = history.getByRole('row').filter({ hasText: 'SYN-PART-0002' })
    const openRecord = receipt.getByTestId('stock-prep-dispatch-open-record')
    await expect(openRecord).toBeEnabled()
    return { log, openRecord }
  }

  function expectFreshRegistrationReads(log: StockPrepRouteLog, since: number) {
    expectPendingDestinationReads(log, since)
    expect(log.calls.every(call => call.method === 'GET')).toBe(true)
    expectNoUnmockedRoutes(log)
  }

  test('RA-29 同一项目从待确认下发补差，再按原接收批次打开该条待填写', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedBasisChoice', tab: 'project-board', projectNo: SYN_PROJECT_A,
      query: { harnessBrowserHistory: 'true' },
      routes: { archiveSelectedDispatch: true, dispatchTargetStatus: () => 'active' },
    })
    const batchId = 'syn-batch-0003'
    const historyPath = '/snapshot-batches/' + batchId + '/dispatch-history'
    const receivedPath = '/snapshot-batches/' + batchId + '/received-lines'
    const projectPath = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A
    const dispatchPath = projectPath + '/refresh/change-plans/dispatch-selected'
    const batches = page.getByTestId('stock-prep-project-batches-open')
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const received = page.getByTestId('stock-prep-received-lines').getByRole('cell')
    const originalLines = [
      'SYN-PART-0001', '示例支架', 'SYN-M1', '5', '件',
      'SYN-PART-0002', '示例垫片', 'SYN-M2', '6', '片',
    ]
    const history = page.getByTestId('stock-prep-dispatch-history')

    await batches.click()
    await picker.selectOption(batchId)
    await page.getByTestId('stock-prep-received-lines-load').click()
    await expect(received).toHaveText(originalLines)
    await page.getByTestId('stock-prep-dispatch-history-load').click()
    await expect(page.getByText('本批次暂无已下发记录。', { exact: true })).toBeVisible()

    await page.getByTestId('stock-prep-project-board-refresh-open-queue').click()
    await expect(page.getByTestId('stock-prep-refresh-project')).toHaveText(SYN_PROJECT_A)
    const proposal = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    await expect(proposal).toContainText('SYN-PART-0002')
    await proposal.getByTestId('stock-prep-selected-dispatch-open').click()
    const panel = page.getByTestId('stock-prep-selected-dispatch')
    await panel.getByTestId('stock-prep-selected-dispatch-choice')
      .selectOption({ label: '第 2 批独立需求 · 基准数量 5 · 补差新增 1' })
    await panel.getByTestId('stock-prep-selected-dispatch-project-no').fill(SYN_PROJECT_A)
    const [response] = await Promise.all([
      page.waitForResponse(reply => new URL(reply.url()).pathname === dispatchPath),
      panel.getByTestId('stock-prep-selected-dispatch-submit').click(),
    ])
    expect(response.ok()).toBe(true)
    expect(response.request().postDataJSON()).toMatchObject({
      confirmProjectNo: SYN_PROJECT_A,
      disposition: { comparisonSelection: { snapshotBatchId: batchId, snapshotLineId: 'syn-line-0003' } },
    })
    const { receipt } = (await response.json()).data
    expect(receipt).toMatchObject({ recordId: SYN_DISPATCH_RECORD_ID, mode: 'supplement', quantity: 1 })
    const success = page.getByTestId('stock-prep-refresh-notice')
    await expect(success).toContainText('本行已下发，新增数量 1')

    await success.getByTestId('stock-prep-dispatch-open-batch-history').click()
    await expect(batches).toHaveAttribute('aria-expanded', 'true')
    await expect(picker).toHaveValue('')
    expect(log.count('GET', receivedPath)).toBe(1)
    expect(log.count('GET', historyPath)).toBe(1)
    await picker.selectOption(batchId)
    await page.getByTestId('stock-prep-received-lines-load').click()
    await expect(received).toHaveText(originalLines)
    const [historyResponse] = await Promise.all([
      page.waitForResponse(reply => new URL(reply.url()).pathname.endsWith(historyPath)),
      page.getByTestId('stock-prep-dispatch-history-load').click(),
    ])
    expect((await historyResponse.json()).data.rows).toMatchObject([{
      snapshotLineId: 'syn-line-0003', recordId: receipt.recordId, dispatchedQuantity: receipt.quantity,
    }])
    await expect(history.getByRole('cell')).toHaveText([
      'SYN-PART-0002', /^6 片\s+型号 SYN-M2\s*定位原始行$/, /5 片.*第 2 批独立需求/, '补差', /^1 片\s*$/, '在待填写中打开',
    ])

    // The production embed host receives the archived record locator. The grid is replaced by
    // a probe, and Playwright provides the selected dispatch, archive and registration responses.
    const beforeOpen = log.calls.length
    await history.getByTestId('stock-prep-dispatch-open-record').click()
    const destination = page.locator('.mt-embed-host').getByTestId('stock-prep-harness-multitable-destination')
    await expect(destination).toHaveAttribute('data-sheet-id', SYN_REGISTERED_DISPATCH_TARGET.sheetId)
    await expect(destination).toHaveAttribute('data-view-id', SYN_REGISTERED_TODO_VIEW_ID)
    await expect(destination).toHaveAttribute('data-record-id', receipt.recordId)
    expectPendingDestinationReads(log, beforeOpen)
    expect(log.count('GET', receivedPath)).toBe(2)
    expect(log.count('GET', historyPath)).toBe(2)
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]))
      .toEqual([['POST', dispatchPath]])
    expectNoUnmockedRoutes(log)
  })

  test('RA-75 下发回执缺失时保留待核实提示，原批次仍可查实际下发', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedBasisChoice', tab: 'project-board', projectNo: SYN_PROJECT_A,
      routes: { archiveSelectedDispatch: true, omitSelectedDispatchReceipt: true, dispatchTargetStatus: () => 'active' },
    })
    const refresh = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh`
    const dispatch = refresh + '/change-plans/dispatch-selected'
    const batchId = 'syn-batch-0003'
    const historyPath = `/api/integration/stock-preparation/snapshot-batches/${batchId}/dispatch-history`
    const batches = page.getByTestId('stock-prep-project-batches-open')
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const history = page.getByTestId('stock-prep-dispatch-history')
    const waitFor = (path: string, method = 'GET') => page.waitForResponse(reply =>
      reply.request().method() === method && new URL(reply.url()).pathname === path, { timeout: 10_000 },
    )
    const readHistory = async () => {
      await picker.selectOption(batchId)
      const [response] = await Promise.all([waitFor(historyPath), page.getByTestId('stock-prep-dispatch-history-load').click()])
      expect(response.ok()).toBe(true)
      return (await response.json()).data
    }
    await batches.click()
    expect(await readHistory()).toMatchObject({ snapshotBatchId: batchId, dispatchedCount: 0, rows: [] })
    const [current] = await Promise.all([
      waitFor(refresh + '/change-plans/current'), page.getByTestId('stock-prep-project-board-refresh-open-queue').click(),
    ])
    expect((await current.json()).data.materialRulesBinding).toMatchObject({ projectNo: SYN_PROJECT_A, status: 'active',
      sheetId: SYN_REGISTERED_DISPATCH_TARGET.sheetId, targetId: SYN_REGISTERED_DISPATCH_TARGET.registrationId,
    })
    const proposal = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    await proposal.getByTestId('stock-prep-selected-dispatch-open').click()
    const panel = page.getByTestId('stock-prep-selected-dispatch')
    await panel.getByTestId('stock-prep-selected-dispatch-choice')
      .selectOption({ label: '第 2 批独立需求 · 基准数量 5 · 补差新增 1' })
    await panel.getByTestId('stock-prep-selected-dispatch-project-no').fill(SYN_PROJECT_A)
    const [reply, holds] = await Promise.all([
      waitFor(dispatch, 'POST'), waitFor(refresh + '/holds'), panel.getByTestId('stock-prep-selected-dispatch-submit').click(),
    ])
    expect(reply.ok()).toBe(true)
    const decision = (await reply.json()).data
    expect(decision).toMatchObject({ state: 'selection_applied', selectedHoldIds: ['syn-hold-content-0001'], deferredHoldIds: [] })
    expect(decision.receipt).toBeUndefined()
    expect((await holds.json()).data.page.holds).toEqual([])
    await expect(proposal).toHaveCount(0)
    const notice = page.getByTestId('stock-prep-refresh-notice')
    await expect(notice).toContainText('本次下发结果未能核实。请先到「按批次查看」核对实际下发，再决定是否重试。')
    const openHistory = notice.getByTestId('stock-prep-dispatch-open-batch-history')
    await expect(openHistory).toHaveText('按批次查看')
    await expect(notice.getByRole('button')).toHaveCount(1)
    await expect(page.getByTestId('stock-prep-dispatched-todo')).toHaveCount(0)
    expect(log.count('GET', '/dispatch-history')).toBe(1)

    await openHistory.click()
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
    await expect(batches).toHaveAttribute('aria-expanded', 'true')
    await expect(picker).toHaveValue('')
    await expect(history).toHaveCount(0)
    expect(log.count('GET', '/received-lines')).toBe(0)
    expect(log.count('GET', '/dispatch-history')).toBe(1)
    expect(await readHistory()).toMatchObject({ snapshotBatchId: batchId, snapshotVersion: 3, dispatchedCount: 1,
      rows: [{ snapshotLineId: 'syn-line-0003', recordId: SYN_DISPATCH_RECORD_ID, comparisonBasisBatchVersion: 2,
        receivedQuantity: 6, comparisonQuantity: 5, mode: 'supplement', dispatchedQuantity: 1 }],
    })
    await expect(history.getByRole('cell').nth(4)).toHaveText('1 片')

    const [returned] = await Promise.all([waitFor(refresh + '/holds'), clickStockPrepTab(page, 'refresh-queue')])
    expect(returned.ok()).toBe(true)
    const latest = (await returned.json()).data
    expect(latest).toMatchObject({ refresh: { status: 'complete' }, page: { holds: [] } })
    await expect(page.getByTestId('stock-prep-refresh-project')).toHaveText(SYN_PROJECT_A)
    await expect(proposal).toHaveCount(0)
    await expect(panel).toHaveCount(0)
    await expect(notice).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-dispatched-todo')).toHaveCount(0)
    expect(log.count('GET', '/refresh/holds')).toBe(3)
    expect(log.count('GET', '/dispatch-history')).toBe(2)
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])).toEqual([['POST', dispatch]])
    expectNoUnmockedRoutes(log)
  })

  test('RA-76 回执缺失但仍有暂缓物料时，可从行内提示核对原批次再返回', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedBasisChoice', tab: 'project-board', projectNo: SYN_PROJECT_A,
      routes: { archiveSelectedDispatch: true, omitSelectedDispatchReceipt: true,
        deferredDispatchNextBatch: () => false, dispatchTargetStatus: () => 'active' },
    })
    const refresh = `/api/integration/stock-preparation/projects/${SYN_PROJECT_A}/refresh`
    const dispatch = refresh + '/change-plans/dispatch-selected'
    const batchId = 'syn-batch-0003'
    const archive = `/api/integration/stock-preparation/snapshot-batches/${batchId}`
    const waitFor = (path: string, method = 'GET') => page.waitForResponse(reply =>
      reply.request().method() === method && new URL(reply.url()).pathname === path, { timeout: 10_000 },
    )
    const keptHold = { id: 'syn-hold-content-0002', previouslyKept: true,
      contentChanges: [{ recordId: 'syn-record-sibling' }],
    }
    await page.getByTestId('stock-prep-project-board-refresh-open-queue').click()
    const proposal = page.getByTestId('stock-prep-refresh-change-plan-proposal')
    await proposal.getByTestId('stock-prep-selected-dispatch-open').click()
    const panel = page.getByTestId('stock-prep-selected-dispatch')
    await panel.getByTestId('stock-prep-selected-dispatch-choice').selectOption({ label: '另建独立需求 · 新增 6' })
    await panel.getByTestId('stock-prep-selected-dispatch-project-no').fill(SYN_PROJECT_A)
    const [reply, remaining] = await Promise.all([
      waitFor(dispatch, 'POST'), waitFor(refresh + '/holds'), panel.getByTestId('stock-prep-selected-dispatch-submit').click(),
    ])
    expect(reply.ok()).toBe(true)
    const decision = (await reply.json()).data
    expect(decision).toMatchObject({ state: 'selection_applied', selectedHoldIds: ['syn-hold-content-0001'], deferredHoldIds: [keptHold.id] })
    expect(decision.receipt).toBeUndefined()
    expect((await remaining.json()).data.page.holds).toMatchObject([keptHold])
    const checkSibling = async () => {
      const records = proposal.getByTestId('stock-prep-refresh-change-plan-records')
      await expect(records).toContainText('SYN-PART-SIBLING')
      await expect(records).not.toContainText('SYN-PART-0002')
      const kept = page.getByTestId('stock-prep-refresh-hold').filter({ hasText: 'SYN-PART-SIBLING' })
      await expect(kept.getByTestId('stock-prep-refresh-deferred-badge')).toHaveText('已暂缓 · 仍待确认')
      await expect(panel).toHaveCount(0)
      await expect(page.getByTestId('stock-prep-dispatched-todo')).toHaveCount(0)
    }
    await checkSibling()
    await expect(page.getByTestId('stock-prep-refresh-notice')).toHaveCount(0)
    const problem = page.getByTestId('stock-prep-selected-dispatch-error')
    await expect(problem).toContainText('没有收到可核对的下发回执。请先按批次核对实际下发，再决定是否重试。')
    const historyLink = problem.getByTestId('stock-prep-dispatch-open-batch-history')
    await expect(historyLink).toHaveText('按批次查看')
    await historyLink.click()
    await expect(page.getByTestId('stock-prep-project-batches-open')).toHaveAttribute('aria-expanded', 'true')
    const picker = page.getByTestId('stock-prep-project-batches-select')
    await expect(picker).toHaveValue('')
    expect(log.count('GET', '/dispatch-history')).toBe(0)
    expect(log.count('GET', '/received-lines')).toBe(0)
    await picker.selectOption(batchId)
    const [raw] = await Promise.all([
      waitFor(archive + '/received-lines'), page.getByTestId('stock-prep-received-lines-load').click(),
    ])
    const incoming = (await raw.json()).data
    expect(incoming).toMatchObject({ snapshotBatchId: batchId, snapshotVersion: 3, rows: [
      { snapshotLineId: 'syn-line-sibling', componentCode: 'SYN-PART-SIBLING', receivedQuantity: 7 },
      { snapshotLineId: 'syn-line-0003', componentCode: 'SYN-PART-0002', receivedQuantity: 6 },
    ], selectedDeferrals: [{ snapshotLineId: 'syn-line-sibling' }] })
    await expect(page.getByTestId('stock-prep-selected-deferral').locator('..')).toContainText('SYN-PART-SIBLING')
    const [history] = await Promise.all([
      waitFor(archive + '/dispatch-history'), page.getByTestId('stock-prep-dispatch-history-load').click(),
    ])
    expect((await history.json()).data).toMatchObject({ snapshotBatchId: batchId, dispatchedCount: 1, rows: [
      { snapshotLineId: 'syn-line-0003', recordId: SYN_DISPATCH_RECORD_ID, mode: 'independent',
        comparisonQuantity: null, receivedQuantity: 6, dispatchedQuantity: 6 },
    ] })

    const [returned] = await Promise.all([waitFor(refresh + '/holds'), clickStockPrepTab(page, 'refresh-queue')])
    expect((await returned.json()).data.page.holds).toMatchObject([keptHold])
    await checkSibling()
    await expect(problem).toHaveCount(0)
    expect(log.count('GET', '/received-lines')).toBe(1)
    expect(log.count('GET', '/dispatch-history')).toBe(1)
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])).toEqual([['POST', dispatch]])
    expectNoUnmockedRoutes(log)
  })

  test('RA-40 同批独立下发与暂缓并存，岗位进度只统计实际下发', async ({ page }) => {
    let releaseHolds!: () => void
    const pausedHolds = new Promise<void>(resolve => { releaseHolds = resolve })
    let markPostDispatchRead!: () => void
    const postDispatchRead = new Promise<void>(resolve => { markPostDispatchRead = resolve })
    const log = await openStockPrepHarness(page, {
      actor: 'puller', scenario: 'governedBasisChoice', tab: 'project-board', projectNo: SYN_PROJECT_A,
      routes: { archiveSelectedDispatch: true, deferredDispatchNextBatch: () => false, dispatchTargetStatus: () => 'active',
        beforePostDispatchHolds: async () => { markPostDispatchRead(); await pausedHolds },
      },
    })
    const projectPath = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A
    const planPath = projectPath + '/refresh/change-plans'
    const dispatchPath = planPath + '/dispatch-selected'
    const selectedHoldId = 'syn-hold-content-0001'
    const deferredHoldId = 'syn-hold-content-0002'
    const existingRecordId = 'syn-record-0001'
    const deferredRecordId = 'syn-record-sibling'
    const [initialPlan] = await Promise.all([
      page.waitForResponse(reply => new URL(reply.url()).pathname === planPath + '/current'),
      page.getByTestId('stock-prep-project-board-refresh-open-queue').click(),
    ])
    expect((await initialPlan.json()).data.proposal).toMatchObject({
      holdIds: [selectedHoldId, deferredHoldId],
      records: [{ recordId: existingRecordId }, { recordId: deferredRecordId }],
    })

    await page.getByTestId('stock-prep-selected-dispatch-open').click()
    const selection = page.getByTestId('stock-prep-selected-dispatch')
    const priorPlan = page.getByTestId('stock-prep-refresh-change-plan-records')
    const receiptAction = page.getByTestId('stock-prep-dispatched-todo')
    const hold = page.getByTestId('stock-prep-refresh-hold')
    await expect(priorPlan).toContainText('SYN-PART-0002')
    await expect(selection).toContainText('其余 1 项继续暂缓')
    await selection.getByTestId('stock-prep-selected-dispatch-choice').selectOption({ label: '另建独立需求 · 新增 6' })
    await selection.getByTestId('stock-prep-selected-dispatch-project-no').fill(SYN_PROJECT_A)
    const refreshed = page.waitForResponse(reply => new URL(reply.url()).pathname === projectPath + '/refresh/holds', { timeout: 10_000 })
    const [accepted] = await Promise.all([
      page.waitForResponse(reply => new URL(reply.url()).pathname === dispatchPath),
      selection.getByTestId('stock-prep-selected-dispatch-submit').click(),
    ])
    const result = (await accepted.json()).data
    try {
      expect(accepted.ok()).toBe(true)
      expect(accepted.request().postDataJSON()).toMatchObject({
        holdIds: [selectedHoldId, deferredHoldId], deferredHoldIds: [deferredHoldId],
        disposition: { holdId: selectedHoldId, mode: 'independent' },
      })
      expect(result).toMatchObject({
        selectedHoldIds: [selectedHoldId], deferredHoldIds: [deferredHoldId],
        receipt: { recordId: SYN_DISPATCH_RECORD_ID, mode: 'independent', quantity: 6 },
      })
      await expect.poll(() => log.count('GET', '/refresh/holds')).toBe(2)
      await postDispatchRead
      await expect(page.getByTestId('stock-prep-refresh-notice')).toContainText('新增数量 6，另外 1 项仍暂缓')
      await expect(priorPlan).toHaveCount(0)
      await expect(hold).toHaveCount(0)
      await expect(selection).toHaveCount(0)
      await expect(receiptAction).toHaveCount(0)
    } finally {
      releaseHolds()
    }
    expect((await (await refreshed).json()).data.page.holds).toMatchObject([
      { id: deferredHoldId, previouslyKept: true, contentChanges: [{ recordId: deferredRecordId }] },
    ])
    await expect(receiptAction).toBeEnabled()
    const [deferred] = await Promise.all([
      page.waitForResponse(reply => {
        const url = new URL(reply.url())
        return url.pathname === projectPath + '/refresh/holds' && url.searchParams.get('deferredOnly') === 'true'
      }),
      page.getByTestId('stock-prep-refresh-only-deferred').click(),
    ])
    expect((await deferred.json()).data.page.holds).toMatchObject([
      { id: deferredHoldId, previouslyKept: true, contentChanges: [{ recordId: deferredRecordId }] },
    ])
    await expect(hold).toHaveCount(1)
    await expect(hold).toContainText('SYN-PART-SIBLING')
    await expect(hold.getByTestId('stock-prep-refresh-deferred-badge')).toHaveText('已暂缓 · 仍待确认')

    // Keep the shared selection and registration routes. The shared archive's default rows describe
    // a supplement, so supply the mixed source lines and archive the accepted independent receipt.
    const batch = { snapshotBatchId: 'syn-batch-0003', snapshotVersion: 3 }
    const batchPath = '/api/integration/stock-preparation/snapshot-batches/' + batch.snapshotBatchId
    const selectedLine = { snapshotLineId: 'syn-line-0003', componentCode: 'SYN-PART-0002', designUnit: '片', receivedQuantity: 6 }
    const laterLine = { snapshotLineId: 'syn-line-later', componentCode: 'SYN-PART-LATER', designUnit: '件', receivedQuantity: 3 }
    const deferredLineId = 'syn-line-sibling'
    const deferredAt = '2026-12-20T03:02:00.000Z'
    const laterRecordId = 'syn-record:later'
    let laterDispatchLanded = false
    let historyReads = 0
    await routeStockPrepApi(page, url => url.pathname === batchPath + '/received-lines' && url.search === '?page=0', route => {
      expect(route.request().method()).toBe('GET')
      return route.fulfill({ json: { ok: true, data: {
        ...batch, receivedCount: 3, page: { index: 0, count: 1, next: null }, rows: [
          { snapshotLineId: deferredLineId, componentCode: 'SYN-PART-SIBLING', componentName: '示例关联件',
            specification: 'SYN-M1', designUnit: '件', receivedQuantity: 7 },
          { ...selectedLine, componentName: '示例垫片', specification: 'SYN-M2' },
          { ...laterLine, componentName: '示例紧固件', specification: 'SYN-M3' },
        ], selectedDeferrals: [{ snapshotLineId: deferredLineId, deferredAt }],
      } } })
    })
    await routeStockPrepApi(page, url => url.pathname === batchPath + '/dispatch-history' && url.search === '', route => {
      expect(route.request().method()).toBe('GET')
      historyReads++
      const rows = [{ ...selectedLine, comparisonQuantity: null, recordId: result.receipt.recordId,
        mode: result.receipt.mode, dispatchedQuantity: result.receipt.quantity }]
      if (laterDispatchLanded) rows.push({ ...laterLine, comparisonQuantity: null, recordId: laterRecordId,
        mode: 'independent', dispatchedQuantity: laterLine.receivedQuantity })
      return route.fulfill({ json: { ok: true, data: {
        ...batch, dispatchedCount: rows.length, registeredTarget: SYN_REGISTERED_DISPATCH_TARGET, rows,
      } } })
    })
    const fillRequests: unknown[] = []
    await routeStockPrepApi(page, url => url.pathname === SYN_DISPATCH_FILL_PROGRESS_PATH && url.search === '', route => {
      expect(route.request().method()).toBe('POST')
      fillRequests.push(route.request().postDataJSON())
      return route.fulfill({ json: { ok: true, data: {
        available: true, sheetId: SYN_REGISTERED_DISPATCH_TARGET.sheetId,
        rows: [{ id: result.receipt.recordId, version: 4 }, ...(laterDispatchLanded ? [{ id: laterRecordId, version: 1 }] : [])],
        roles: [
          { stepKey: 'process', mine: false, fieldIds: ['syn-process'], pendingIds: [result.receipt.recordId] },
          { stepKey: 'planning', mine: false, fieldIds: ['syn-planning'], pendingIds: [] },
        ],
      } } })
    })

    await clickStockPrepTab(page, 'project-board')
    await page.getByTestId('stock-prep-project-batches-open').click()
    await page.getByTestId('stock-prep-project-batches-select').selectOption(batch.snapshotBatchId)
    await page.getByTestId('stock-prep-received-lines-load').click()
    const received = page.getByTestId('stock-prep-received-lines')
    await expect(received.getByRole('cell')).toHaveText([
      'SYN-PART-SIBLING', '示例关联件', 'SYN-M1', '7', '件',
      'SYN-PART-0002', '示例垫片', 'SYN-M2', '6', '片',
      'SYN-PART-LATER', '示例紧固件', 'SYN-M3', '3', '件',
    ])
    const historicalDeferral = page.getByTestId('stock-prep-selected-deferral')
    await expect(historicalDeferral.locator('..')).toContainText('SYN-PART-SIBLING')
    await expect(historicalDeferral).toContainText('下发其他物料时暂缓本项')
    await expect(historicalDeferral.locator('time')).toHaveAttribute('datetime', deferredAt)
    await page.getByTestId('stock-prep-dispatch-history-load').click()
    const history = page.getByTestId('stock-prep-dispatch-history')
    const dispatchedCells = ['SYN-PART-0002', /^6 片\s+型号 SYN-M2\s*定位原始行$/, '—', '独立新增', '6 片']
    const openRecordText = '在待填写中打开'
    const pendingCells = [...dispatchedCells, '待填写：工艺', openRecordText]
    await expect(history.getByRole('cell')).toHaveText([...dispatchedCells, openRecordText])
    expect(fillRequests).toEqual([])
    expect(historyReads).toBe(1)

    const toggle = page.getByTestId('stock-prep-dispatch-fill-progress-open')
    await toggle.click()
    const progress = page.getByTestId('stock-prep-dispatch-fill-progress')
    await expect(progress).toContainText('本批次共 1 条已下发记录。')
    const roles = progress.getByTestId('stock-prep-dispatch-fill-progress-role')
    const process = roles.filter({ hasText: '工艺' })
    const planning = roles.filter({ hasText: '计划' })
    await expect(process).toContainText('已填写 0 / 1')
    await expect(planning).toContainText('已填写 1 / 1')
    await expect(planning.getByTestId('stock-prep-dispatch-fill-pending')).toHaveCount(0)
    await process.getByTestId('stock-prep-dispatch-fill-pending').click()
    await expect(page.getByTestId('stock-prep-dispatch-pending-role')).toContainText('工艺待填')
    await expect(history.getByRole('cell')).toHaveText(pendingCells)
    await expect(received).toContainText('SYN-PART-SIBLING')
    expect(fillRequests).toEqual([{ recordIds: [result.receipt.recordId] }])

    // An independent operator dispatches the remaining ready material between progress reads.
    await toggle.click()
    await expect(progress).toHaveCount(0)
    laterDispatchLanded = true
    await toggle.click()
    await expect(progress).toContainText('本批次共 2 条已下发记录。')
    await expect(process).toContainText('已填写 1 / 2')
    await expect(planning).toContainText('已填写 2 / 2')
    await expect(history.getByRole('cell')).toHaveText([
      ...pendingCells, 'SYN-PART-LATER', /^3 件\s+型号 SYN-M3\s*定位原始行$/, '—', '独立新增', '3 件', '所示岗位已填齐', openRecordText,
    ])
    await expect(historicalDeferral).toBeVisible()
    await process.getByTestId('stock-prep-dispatch-fill-pending').click()
    await expect(history.getByRole('cell')).toHaveText(pendingCells)
    await expect(received).toContainText('SYN-PART-SIBLING')
    expect(fillRequests).toEqual([{ recordIds: [result.receipt.recordId] }, { recordIds: [result.receipt.recordId, laterRecordId] }])
    expect(historyReads).toBe(3)
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path])).toEqual([['POST', dispatchPath]])
    expectNoUnmockedRoutes(log)
  })
  test('RA-17 拉取人员从批次下发回执打开登记的待填写视图和指定记录', async ({ page }) => {
    const { log, openRecord } = await openRegisteredReceipt(page, () => 'active')
    const since = log.calls.length
    await openRecord.click()
    // The destination is a probe using the production route and props. It does
    // not exercise the Multitable renderer or its record access policy.
    const destination = page.getByTestId('stock-prep-harness-multitable-destination')
    await expect(destination).toHaveAttribute('data-sheet-id', SYN_REGISTERED_DISPATCH_TARGET.sheetId)
    await expect(destination).toHaveAttribute('data-view-id', SYN_REGISTERED_TODO_VIEW_ID)
    await expect(destination).toHaveAttribute('data-record-id', SYN_DISPATCH_RECORD_ID)
    await expect(destination).toHaveAttribute('data-full-path',
      '/multitable/syn-sheet-a/syn-todo-a?recordId=syn-record:0003')
    expectFreshRegistrationReads(log, since)
  })

  test('RA-70 登记的待填写视图不可访问时不打开其他视图', async ({ page }) => {
    const { log, openRecord } = await openRegisteredReceipt(page, () => 'active', undefined, false, () => 'denied')
    const since = log.calls.length
    const source = page.url()
    await openRecord.click()
    await expect(page.getByTestId('stock-prep-dispatch-open-unavailable')).toBeVisible()
    await expect(page).toHaveURL(source)
    await expect(page.getByTestId('stock-prep-dispatch-history')).toContainText('SYN-PART-0002')
    await expect(page.getByTestId('stock-prep-harness-multitable-destination')).toHaveCount(0)
    expectPendingDestinationReads(log, since, false)
    expect(log.calls.every(call => call.method === 'GET')).toBe(true)
    expectNoUnmockedRoutes(log)
  })

  test('RA-27 从待填写返回后重新核对并打开原接收批次', async ({ page }) => {
    const { log, openRecord } = await openRegisteredReceipt(page, () => 'active', undefined, true)
    const sourceUrl = page.url()
    await page.evaluate(() => window.history.replaceState({ ...window.history.state, syntheticHistoryCanary: true }, ''))
    await openRecord.click()
    const destination = page.locator('.mt-embed-host').getByTestId('stock-prep-harness-multitable-destination')
    await expect(destination).toHaveAttribute('data-full-path', '/multitable/syn-sheet-a/syn-todo-a?recordId=syn-record:0003')
    expect(await page.evaluate(() => window.history.state?.syntheticHistoryCanary)).toBeUndefined()

    await page.goBack()
    await expect(page).toHaveURL(sourceUrl)
    await expect(page.getByTestId('stock-prep-project-batches-select')).toHaveValue('syn-batch-0003')
    await expect(page.getByTestId('stock-prep-dispatch-history')).toContainText('SYN-PART-0002')
    await expect(page.getByTestId('stock-prep-dispatch-fill-progress')).toHaveCount(0)
    expect(log.count('GET', '/snapshot-batches')).toBe(2)
    expect(log.count('GET', '/dispatch-history')).toBe(2)
    expect(log.calls.every(call => call.method === 'GET')).toBe(true)
    expect(await page.evaluate(() => window.history.state?.syntheticHistoryCanary)).toBe(true)

    await page.goForward()
    await expect(destination).toHaveAttribute('data-record-id', SYN_DISPATCH_RECORD_ID)
    expectNoUnmockedRoutes(log)
  })

  test('RA-28 返回原批次时同一表已换绑，收起旧批次供重新选择', async ({ page }) => {
    let status: 'active' | 'replaced' = 'active'
    const { log, openRecord } = await openRegisteredReceipt(page, () => status, undefined, true)
    await openRecord.click()
    await expect(page.locator('.mt-embed-host').getByTestId('stock-prep-harness-multitable-destination')).toBeVisible()
    status = 'replaced'

    const [response] = await Promise.all([
      page.waitForResponse(reply => new URL(reply.url()).pathname.endsWith('/syn-batch-0003/dispatch-history')),
      page.goBack(),
    ])
    expect((await response.json()).data.registeredTarget.registrationId).toBe('syn-registration-replacement')
    await expect(page.getByTestId('stock-prep-project-batches-open')).toHaveAttribute('aria-expanded', 'false')
    await expect(page.getByTestId('stock-prep-project-batches-select')).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-dispatch-history')).toHaveCount(0)
    expect(log.count('GET', '/snapshot-batches')).toBe(2)
    expect(log.count('GET', '/dispatch-history')).toBe(2)
    await expect(page.getByTestId('stock-prep-project-batches-return-unavailable')).toBeVisible()
    const since = log.calls.length
    await page.getByTestId('stock-prep-project-batches-open').click()
    await expect(page.getByTestId('stock-prep-project-batches-select')).toHaveValue('')
    expect(log.calls.slice(since).map(call => [call.method, call.path, call.search])).toEqual([[
      'GET', '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A + '/snapshot-batches', '?page=0',
    ]])
    expect(log.calls.every(call => call.method === 'GET')).toBe(true)
    expectNoUnmockedRoutes(log)
  })

  for (const [failure, label, notice] of [
    ['replaced', '同一表的登记已被替换', 'stock-prep-dispatch-open-unavailable'],
    ['withdrawn', '当前访问权限已撤回', 'stock-prep-project-batches-unavailable'],
  ] as const) {
    test('RA-18 下发回执留在当前页：' + label, async ({ page }) => {
      let targetStatus: 'active' | typeof failure = 'active'
      const { log, openRecord } = await openRegisteredReceipt(page, () => targetStatus)
      await page.getByTestId('stock-prep-received-lines-load').click()
      const received = page.getByTestId('stock-prep-received-lines')
      await expect(received).toContainText('SYN-PART-0001')
      targetStatus = failure
      const since = log.calls.length
      await openRecord.click()
      await expect(page.getByTestId(notice)).toBeVisible()
      const detailsCount = failure === 'withdrawn' ? 0 : 1
      await expect(page.getByTestId('stock-prep-dispatch-history')).toHaveCount(detailsCount)
      await expect(received).toHaveCount(detailsCount)
      await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
      await expect(page.getByTestId('stock-prep-harness-multitable-destination')).toHaveCount(0)
      expectFreshRegistrationReads(log, since)
    })
  }

  function expectFillProgressReads(log: StockPrepRouteLog, since: number, rechecked: boolean, queryCount = 1) {
    const target = '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A + '/target'
    const rules = target + '/material-change-rules'
    const history = '/api/integration/stock-preparation/snapshot-batches/syn-batch-0003/dispatch-history'
    const reads = log.calls.slice(since).filter(call => [target, rules, history, SYN_DISPATCH_FILL_PROGRESS_PATH].includes(call.path))
    expect(reads.map(call => [call.method, call.path])).toEqual(Array.from({ length: queryCount }).flatMap(() => [
      ['GET', history],
      ['GET', rules],
      ['POST', SYN_DISPATCH_FILL_PROGRESS_PATH],
      ...(rechecked ? [['GET', rules]] : []),
    ]))
    // Only the read-only projection uses POST. Catch any handoff,
    // approval, notification or other data mutation via the complete method log.
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]))
      .toEqual(Array.from({ length: queryCount }, () => ['POST', SYN_DISPATCH_FILL_PROGRESS_PATH]))
    expectNoUnmockedRoutes(log)
  }

  test('RA-19 按需查询本批下发记录的岗位进度，权限过滤后的记录不计入分母', async ({ page }) => {
    const { log } = await openRegisteredReceipt(page, () => 'active', () => 'visible')
    const openProgress = page.getByTestId('stock-prep-dispatch-fill-progress-open')
    const summary = page.getByTestId('stock-prep-dispatch-fill-progress')
    await expect(openProgress).toBeEnabled()
    await expect(summary).toHaveCount(0)
    expect(log.count('POST', '/stock-prep-fill-progress')).toBe(0)

    const since = log.calls.length
    const request = page.waitForRequest(req => req.method() === 'POST' && new URL(req.url()).pathname === SYN_DISPATCH_FILL_PROGRESS_PATH)
    await openProgress.click()
    const posted = (await request).postDataJSON() as { recordIds: string[] }
    expect(Object.keys(posted)).toEqual(['recordIds'])
    expect(posted.recordIds.slice().sort()).toEqual([SYN_DISPATCH_RECORD_ID, SYN_HIDDEN_DISPATCH_RECORD_ID].sort())
    await expect(summary).toContainText(/本批次共 2 条已下发记录，填写进度仅统计[^。]* 1 条。/)
    await expect(summary).toContainText(/工艺\s*已填写 0\s*\/\s*1/)
    await expect(summary).toContainText(/计划\s*已填写 1\s*\/\s*1/)
    await expect(summary).not.toContainText(SYN_DISPATCH_RECORD_ID)
    await expect(summary).not.toContainText(SYN_HIDDEN_DISPATCH_RECORD_ID)
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
    const history = page.getByTestId('stock-prep-dispatch-history')
    await expect(history.locator('tbody tr')).toHaveCount(2)
    await summary.getByTestId('stock-prep-dispatch-fill-pending').click()
    await expect(page.getByTestId('stock-prep-dispatch-pending-role')).toContainText('工艺待填')
    await expect(history.locator('tbody tr')).toHaveCount(1)
    await expect(history).toContainText('SYN-PART-0002')
    await expect(history).not.toContainText('SYN-PART-0001')
    await page.getByTestId('stock-prep-dispatch-pending-clear').click()
    await expect(history.locator('tbody tr')).toHaveCount(2)
    expectFillProgressReads(log, since, true)

    await page.getByTestId('stock-prep-project-batches-select').selectOption({ label: '第 2 批' })
    await expect(summary).toHaveCount(0)
    expect(log.count('POST', '/stock-prep-fill-progress')).toBe(1)
  })

  test('RA-82 同表换登记后刷新旧下发回执，撤回批次而不显示未下发', async ({ page }) => {
    const { log } = await openRegisteredReceipt(page, () => 'active', () => 'visible')
    const picker = page.getByTestId('stock-prep-project-batches-select')
    const history = page.getByTestId('stock-prep-dispatch-history')
    const raw = page.getByTestId('stock-prep-received-lines')
    const changes = page.getByTestId('stock-prep-batch-changes')
    const progress = page.getByTestId('stock-prep-dispatch-fill-progress')
    await page.getByTestId('stock-prep-project-batches-detail-open').click()
    await expect(raw).toBeVisible()
    await expect(changes).toBeVisible()
    await page.getByTestId('stock-prep-dispatch-fill-progress-open').click()
    await expect(progress).toBeVisible()
    await expect(history.getByRole('row').filter({ hasText: 'SYN-PART-0002' })).toBeVisible()
    const historyPath = '/api/integration/stock-preparation/snapshot-batches/syn-batch-0003/dispatch-history'
    let staleReads = 0
    await routeStockPrepApi(page, url => url.pathname === historyPath && !url.search, route => {
      expect(route.request().method()).toBe('GET')
      staleReads += 1
      return route.fulfill({ json: { ok: true, data: {
        snapshotBatchId: 'syn-batch-0003', snapshotVersion: 3, dispatchedCount: 0, rows: [],
      } } })
    })
    const refresh = page.getByTestId('stock-prep-dispatch-history-load')
    await expect(refresh).toHaveText('刷新下发记录')
    await refresh.click()
    const unavailable = page.getByTestId('stock-prep-project-batches-unavailable')
    await expect(unavailable.getByRole('button', { name: '重试', exact: true })).toBeVisible()
    await expect(picker).toHaveCount(0)
    await expect(raw).toHaveCount(0)
    await expect(changes).toHaveCount(0)
    await expect(history).toHaveCount(0)
    await expect(progress).toHaveCount(0)
    await expect(page.getByText('本批次暂无已下发记录。', { exact: true })).toHaveCount(0)
    expect(staleReads).toBe(1)
    expect(log.calls.filter(call => call.method !== 'GET').map(call => [call.method, call.path]))
      .toEqual([['POST', SYN_DISPATCH_FILL_PROGRESS_PATH]])
    expectNoUnmockedRoutes(log)
  })

  test('RA-87 只查询选中批次的扣减，撤权后清除同批接收、下发及扣减明细', async ({ page }) => {
    const { log } = await openRegisteredReceipt(page, () => 'active')
    const history = page.getByTestId('stock-prep-dispatch-history')
    const received = page.getByTestId('stock-prep-received-lines')
    await page.getByTestId('stock-prep-received-lines-load').click()
    await expect(received).toContainText('SYN-PART-0001')
    let reads = 0
    await routeStockPrepApi(page, url => url.pathname === '/api/integration/stock-preparation/projects/' + SYN_PROJECT_A + '/refresh/reductions' && !!url.search, async route => {
      const params = new URL(route.request().url()).searchParams
      expect(route.request().method()).toBe('GET')
      expect(params.get('snapshotBatchId')).toBe('syn-batch-0003')
      expect(params.get('snapshotVersion')).toBe('3')
      expect(params.get('page')).toBe('0')
      if (++reads === 2) return route.fulfill({ status: 403, json: {
        ok: false, error: { code: 'STOCK_PREP_SELECTED_APPEND_NOT_ALLOWED' },
      } })
      return route.fulfill({ json: { ok: true, data: {
        registeredTarget: SYN_REGISTERED_DISPATCH_TARGET, page: { index: 0, next: null }, rows: [{
          operationId: '00000000-0000-4000-8000-000000000087', committedAt: '2026-12-21T10:10:10.000Z',
          snapshotBatchId: 'syn-batch-0003', snapshotVersion: 3, snapshotLineId: 'syn-line', designUnit: '件',
          beforeQuantity: 6, requestedReduction: 1, afterQuantity: 5,
          allocations: [{ recordId: 'syn-original', model: 'SYN-REDUCED', beforeQuantity: 6, reduceBy: 1,
            afterQuantity: 5, recordVersion: 3, afterVersion: 4 }],
        }],
      } } })
    })
    const load = page.getByTestId('stock-prep-reduction-history-load')
    await expect(load).toHaveText('查看本批次扣减历史')
    await load.click()
    const row = page.getByTestId('stock-prep-reduction-history-row')
    await expect(row).toContainText('SYN-REDUCED')
    await expect(row).toContainText('6 → 5 件')
    await load.click()
    await expect(page.getByTestId('stock-prep-project-batches-unavailable')).toBeVisible()
    for (const detail of [row, received, history, load]) await expect(detail).toHaveCount(0)
    expect(reads).toBe(2)
    expect(log.calls.filter(call => call.method !== 'GET')).toEqual([])
    expectNoUnmockedRoutes(log)
  })

  test('RA-20 查询本批岗位进度时撤权，关闭批次私有明细', async ({ page }) => {
    const { log } = await openRegisteredReceipt(page, () => 'active', () => 'forbidden')
    const history = page.getByTestId('stock-prep-dispatch-history')
    const received = page.getByTestId('stock-prep-received-lines')
    await page.getByTestId('stock-prep-received-lines-load').click()
    await expect(received).toContainText('SYN-PART-0001')

    const since = log.calls.length
    await page.getByTestId('stock-prep-dispatch-fill-progress-open').click()
    await expect(page.getByTestId('stock-prep-project-batches-unavailable')).toBeVisible()
    await expect(history).toHaveCount(0)
    await expect(received).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-dispatch-fill-progress')).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
    expectFillProgressReads(log, since, false)
  })

  test('RA-21 读到岗位进度后发现原登记被替换，不展示旧进度', async ({ page }) => {
    let target: 'active' | 'replaced' = 'active'
    const { log } = await openRegisteredReceipt(page, () => target, () => {
      target = 'replaced'
      return 'visible'
    })

    const since = log.calls.length
    await page.getByTestId('stock-prep-dispatch-fill-progress-open').click()
    await expect(page.getByTestId('stock-prep-dispatch-fill-progress-unavailable')).toBeVisible()
    await expect(page.getByTestId('stock-prep-dispatch-fill-progress')).toHaveCount(0)
    await expect(page.getByTestId('stock-prep-dispatch-history')).toBeVisible()
    expectFillProgressReads(log, since, true)
  })

  test('RA-22 第二岗位填写后重读同批次，更新进度并清除旧待填筛选', async ({ page }) => {
    // Planning is already filled. An independent process-role edit is simulated
    // by the next synthetic projection response; the browser submits no edit.
    let status: 'visible' | 'completed' = 'visible'
    const { log } = await openRegisteredReceipt(page, () => 'active', () => status)
    const since = log.calls.length
    const batch = page.getByTestId('stock-prep-project-batches-select')
    const history = page.getByTestId('stock-prep-dispatch-history')
    const progress = page.getByTestId('stock-prep-dispatch-fill-progress')
    const toggle = page.getByTestId('stock-prep-dispatch-fill-progress-open')
    const pendingRole = page.getByTestId('stock-prep-dispatch-pending-role')
    const process = progress.getByTestId('stock-prep-dispatch-fill-progress-role').filter({ hasText: '工艺' })
    const planning = progress.getByTestId('stock-prep-dispatch-fill-progress-role').filter({ hasText: '计划' })
    const pending = process.getByTestId('stock-prep-dispatch-fill-pending')
    const statusHeader = history.getByRole('columnheader', { name: '填写状态' })
    const statusCell = 'stock-prep-dispatch-row-fill-status'
    const includedRowStatus = history.getByRole('row').filter({ hasText: 'SYN-PART-0002' }).getByTestId(statusCell)
    const excludedRowStatus = history.getByRole('row').filter({ hasText: 'SYN-PART-0001' }).getByTestId(statusCell)

    await expect(statusHeader).toHaveCount(0)
    await expect(history.getByTestId(statusCell)).toHaveCount(0)
    await toggle.click()
    await expect(process).toContainText('已填写 0 / 1')
    await expect(planning).toContainText('已填写 1 / 1')
    await expect(statusHeader).toBeVisible()
    await expect(includedRowStatus).toHaveText('待填写：工艺')
    await expect(excludedRowStatus).toHaveText('未纳入填写统计')
    await pending.click()
    await expect(pending).toHaveAttribute('aria-pressed', 'true')
    await expect(pendingRole).toContainText('工艺待填')
    await expect(history.locator('tbody tr')).toHaveCount(1)
    await expect(history).toContainText('SYN-PART-0002')

    status = 'completed'
    await toggle.click()
    await expect(progress).toHaveCount(0)
    await expect(pendingRole).toHaveCount(0)
    await expect(statusHeader).toHaveCount(0)
    await expect(history.getByTestId(statusCell)).toHaveCount(0)
    await expect(history.locator('tbody tr')).toHaveCount(2)
    expect(log.count('POST', '/stock-prep-fill-progress')).toBe(1)

    await toggle.click()
    await expect(process).toContainText('已填写 1 / 1')
    await expect(planning).toContainText('已填写 1 / 1')
    await expect(progress).toContainText('本批次共 2 条已下发记录，填写进度仅统计其中 1 条。')
    await expect(includedRowStatus).toHaveText('所示岗位已填齐')
    await expect(excludedRowStatus).toHaveText('未纳入填写统计')
    await expect(progress.getByTestId('stock-prep-dispatch-fill-pending')).toHaveCount(0)
    await expect(pendingRole).toHaveCount(0)
    await expect(history.locator('tbody tr')).toHaveCount(2)
    await expect(batch).toHaveValue('syn-batch-0003')
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
    expect(log.count('GET', '/dispatch-history')).toBe(3)
    expectFillProgressReads(log, since, true, 2)
  })

  test('RA-65 刷新填写进度时先清除旧状态，并留在当前批次', async ({ page }) => {
    let status: 'visible' | 'completed' = 'visible'
    const { log } = await openRegisteredReceipt(page, () => 'active', () => status)
    const since = log.calls.length
    const history = page.getByTestId('stock-prep-dispatch-history')
    const progress = page.getByTestId('stock-prep-dispatch-fill-progress')
    const refresh = page.getByTestId('stock-prep-dispatch-fill-progress-refresh')
    const pendingRole = page.getByTestId('stock-prep-dispatch-pending-role')
    const rowFillStatus = history.getByTestId('stock-prep-dispatch-row-fill-status')

    await page.getByTestId('stock-prep-dispatch-fill-progress-open').click()
    await expect(progress).toContainText(/工艺\s*已填写 0\s*\/\s*1/)
    await progress.getByTestId('stock-prep-dispatch-fill-pending').click()
    await expect(pendingRole).toContainText('工艺待填')
    await expect(history.locator('tbody tr')).toHaveCount(1)

    let markRequested!: () => void
    const requested = new Promise<void>(resolve => { markRequested = resolve })
    let releaseResponse!: () => void
    const responseGate = new Promise<void>(resolve => { releaseResponse = resolve })
    await routeStockPrepApi(page, url => url.pathname === SYN_DISPATCH_FILL_PROGRESS_PATH && !url.search, async route => {
      markRequested()
      await responseGate
      await route.fallback()
    })
    status = 'completed'
    try {
      await refresh.click()
      await expect(refresh).toBeDisabled()
      await expect(page.getByText('正在读取填写进度…')).toBeVisible()
      await requested
      await expect(progress).toHaveCount(0)
      await expect(pendingRole).toHaveCount(0)
      await expect(rowFillStatus).toHaveCount(0)
      await expect(history.locator('tbody tr')).toHaveCount(2)
    } finally {
      releaseResponse()
    }

    await expect(progress).toContainText(/工艺\s*已填写 1\s*\/\s*1/)
    await expect(progress).toContainText(/计划\s*已填写 1\s*\/\s*1/)
    await expect(progress).toContainText('本批次共 2 条已下发记录，填写进度仅统计其中 1 条。')
    await expect(pendingRole).toHaveCount(0)
    await expect(history.locator('tbody tr')).toHaveCount(2)
    await expect(page.getByTestId('stock-prep-project-batches-select')).toHaveValue('syn-batch-0003')
    await expect(refresh).toBeEnabled()
    expectFillProgressReads(log, since, true, 2)
  })
})

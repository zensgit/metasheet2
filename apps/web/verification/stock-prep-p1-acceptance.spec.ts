import { existsSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, test, type Page } from '@playwright/test'
import {
  SYN_PROJECT_A,
  SYN_PROJECT_B,
  SYN_TENANT_ID,
  STOCK_PREP_HARNESS,
  installStockPrepRoutes,
  openStockPrepHarness,
  openStockPrepNavigation,
  primaryFilledButtonCount,
  type StockPrepRouteLog,
} from './stock-prep-fixtures'

// ---------------------------------------------------------------------------
// 备料工作台 —— 设计稿 §6.2 的 P1 七条验收,加上两条 jsdom 天生看不见的回归,以及
// P1-08(2026-09-08 收尾小修波追加):rail 键盘漫游 + 折叠内 tab 不可达 + tablist 里没有裸露的非 tab
// 控件 —— 三件都靠真实 KeyboardEvent 与 focus() 才能证明,jsdom 的镜像版本
// (StockPreparationRail.spec.ts 的 R-05/R-06)只覆盖不需要真实层叠/焦点管理的那一半。
//
// 这条 lane 存在的理由,一句话:jsdom 不跑层叠。它读得到 `hidden` 属性,却不知道那条属性有没有被
// 组件自己的 `display: flex` 盖掉;它读得到 class 名,却不知道 `--ms-color-primary` 解析成了什么。
// 下面凡是用 `getComputedStyle` 的断言,都是只有真浏览器能回答的那一类;其余几条是把「不切 tab」
// 「三行免责常驻」这种流程事实钉在真实网络时序上。
//
// 文件末尾覆盖不同权限的落地页、深链和菜单。
// scripts/ops/stock-prep-browser-ci-wiring.test.mjs 现在有一条机械断言钉住「每个夹具世界、每个
// 夹具身份都至少被一条用例打开过」,免得再长出这种死码。
//
// 本 lane 明确不覆盖的半条(声明在这里,不藏在 PR 正文里):
//   * §6.2 验收 3 的后半「数据冲突确认 tab 独立打开时逐像素一致」—— 没有基线截图,config 里
//     `screenshot: 'off'`。要做就得先立基线并接受它的维护成本;今天不做,所以不声称。
//   * P1-04 只跑了 ok / forbidden 两态。真实世界里还有 500 与超时,那两条与「? 看不到」同一分支。
// ---------------------------------------------------------------------------

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = join(HERE, '..', '..', '..')

// 旧「仪表盘」(dashboard)、旧「备料行」(prep-line) 与 旧「异常队列」(exception-queue) 已于 2026-10-27 下线(owner:「不用就去掉」);
// 「物料映射确认」(material-mapping) 与「单位换算确认」(unit-conversion) 已于 2026-12-24 下线。
const LEGACY_TAB_KEYS = [
  'project-workspace',
  'bom-snapshot-diff',
] as const

function expectNoUnmockedRoutes(log: StockPrepRouteLog): void {
  expect(log.unmocked, `夹具没有覆盖到的路由:\n${log.unmocked.join('\n')}`).toEqual([])
}

/** The token sheet's resolved value for one `--ms-*` colour, read from the live document. */
async function tokenRgb(page: Page, token: string): Promise<string> {
  return page.evaluate((name) => {
    const probe = document.createElement('span')
    probe.style.color = `var(${name})`
    // The workbench defines its own readable greens; resolve tokens where they apply.
    const scope = document.querySelector('.stock-prep') ?? document.body
    scope.appendChild(probe)
    const value = getComputedStyle(probe).color
    probe.remove()
    return value
  }, token)
}

// ---------------------------------------------------------------------------

test.describe('设计稿 §6.2 —— P1 验收', () => {
  for (const entry of ['搜索框', '行尾'] as const) {
    test(`从首页${entry}拉取项目，核对预览后只写入一次并打开对应项目`, async ({ page }, testInfo) => {
      const log = await installStockPrepRoutes(page, 'ready')
      const missing = 'SYN-MISSING-0001'
      const projectNo = SYN_PROJECT_B
      const calls: string[] = []
      let requested = ''
      if (entry === '搜索框') {
        // B is known to the synthetic PLM and board, but not yet present in the operator directory.
        await page.route('**/stock-preparation/operator/projects*', route => {
          expect(route.request().method()).toBe('GET')
          return route.fulfill({ json: { ok: true, data: {
            tenantId: SYN_TENANT_ID, directoryReady: true, ledgerReady: true, projects: [],
            pendingProjectCount: 0, projectCount: 0, pullTargetReady: true,
          } } })
        })
      }
      await page.route('**/table-actions/*/dry-run-jobs*', route => {
        const req = route.request()
        if (req.method() === 'POST') {
          requested = req.postDataJSON().parameters.projectNo
          expect([projectNo, missing]).toContain(requested)
          calls.push('preview:' + requested)
          return route.fulfill({ status: 202, json: { ok: true, data: { status: 'running' } } })
        }
        if (!requested) return route.fallback()
        expect(new URL(req.url()).searchParams.get('projectNo')).toBe(requested)
        const result = requested === missing ? { status: 'not_found', canApply: false, dryRunToken: null }
          : { status: 'ready', canApply: true, dryRunToken: 'syn-home-plan', counts: { add: 3, manual_confirm: 0 } }
        return route.fulfill({ json: { ok: true, data: { status: 'succeeded', result } } })
      })
      await page.route('**/table-actions/*/apply*', route => {
        expect(route.request().postDataJSON()).toEqual({ parameters: { projectNo }, confirm: { dryRunToken: 'syn-home-plan' } })
        calls.push('apply:' + projectNo)
        return route.fulfill({ json: { ok: true, data: { status: 'succeeded', apply: { counts: { created: 3 } } } } })
      })
      const initialTab = entry === '搜索框' ? '&tab=home' : ''
      await page.goto(`${STOCK_PREP_HARNESS}?actor=puller&scenario=ready&harnessBrowserHistory=true${initialTab}`)
      // The harness mounts the workbench asynchronously after the document loads.
      await page.waitForFunction(() => window.__STOCK_PREP_READY__ === true)
      const search = page.getByTestId('stock-prep-operator-home-search')
      const submit = page.getByTestId('stock-prep-home-quick-open')
      const cards = page.getByTestId('stock-prep-operator-home-card')
      const error = page.getByTestId('stock-prep-home-pull-error')
      await expect(search).toBeVisible()
      await expect(page.getByTestId('stock-prep-project-board-input')).toHaveCount(0)
      if (entry === '搜索框') {
        await expect(page.getByTestId('stock-prep-operator-home-empty')).toBeVisible()
        await submit.click()
        await expect(search).toBeFocused()
        await expect(error).toContainText('完整项目号')
        expect(calls).toEqual([])
        await search.fill(missing)
        await submit.click()
        await expect(error).toContainText('PLM 里没有找到这个项目号')
        await expect(error).toHaveRole('alert')
        await expect(search).toHaveValue(missing)
        await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'home')
        expect(page.url()).not.toContain('projectNo=')
        expect(log.count('GET', '/board')).toBe(0)
        expect(log.count('POST', '/mvp-persist')).toBe(0)
        expect(calls).toEqual(['preview:' + missing])
        await page.screenshot({ path: testInfo.outputPath('home-pull-not-found.png') })
        await search.fill(projectNo)
        await expect(error).toHaveCount(0)
        await expect(cards).toHaveCount(0)
      }
      const rowAction = cards.filter({ hasText: projectNo }).getByTestId('stock-prep-home-pull-project')
      const pull = entry === '搜索框' ? submit : rowAction
      await expect(pull).toBeEnabled()
      await pull.evaluate((button: HTMLButtonElement) => { button.click(); button.click() })
      const preview = page.getByTestId('stock-prep-project-sync-target-prompt-preview')
      await expect(preview).toContainText('3')
      await expect(search).toHaveJSProperty('readOnly', true)
      await expect(submit).toBeDisabled()
      if (entry === '行尾') await expect(rowAction).toBeDisabled()
      await expect(page.getByTestId('stock-prep-project-sync-project-no')).toHaveCount(0)
      const previews = [...(entry === '搜索框' ? ['preview:' + missing] : []), 'preview:' + projectNo]
      expect(calls).toEqual(previews)
      expect(log.count('GET', '/board')).toBe(0)
      expect(log.count('POST', '/mvp-persist')).toBe(0)
      await page.getByTestId('stock-prep-project-sync-target-prompt-confirm').click()
      await expect(page.getByTestId('stock-prep-project-board-title')).toContainText(projectNo)
      await expect(page.getByTestId('stock-prep-project-sync-verdict')).toHaveAttribute('data-verdict', 'imported')
      await expect(page.getByTestId('stock-prep-operator-home')).toHaveCount(0)
      await expect(page).toHaveURL(new RegExp('projectNo=' + projectNo))
      expect(calls).toEqual([...previews, 'apply:' + projectNo])
      expect(log.count('POST', '/mvp-persist')).toBe(1)
      // The harness reads location.search on boot and writes the real router location into the hash.
      // Reopen its emitted query verbatim, including any stale tab, then reload without another pull.
      const current = new URL(page.url())
      const projectLink = new URL(current.hash.slice(1), current)
      expect(projectLink.pathname).toBe('/stock-prep')
      expect(projectLink.searchParams.get('projectNo')).toBe(projectNo)
      expect(projectLink.searchParams.get('tab')).not.toBe('home')
      await page.goto(STOCK_PREP_HARNESS + projectLink.search)
      await expect(page.getByTestId('stock-prep-project-board-title')).toContainText(projectNo)
      await page.reload()
      await expect(page.getByTestId('stock-prep-project-board-title')).toContainText(projectNo)
      await expect(page.getByTestId('stock-prep-operator-home')).toHaveCount(0)
      expect(calls).toEqual([...previews, 'apply:' + projectNo])
      expect(log.count('POST', '/mvp-persist')).toBe(1)
      expectNoUnmockedRoutes(log)
    })
  }

  test('a puller reopens a deleted shared project from the home search and confirms a fresh PLM preview', async ({ page }) => {
    const projectNo = 'SYN-DELETED-0003'
    const deletionId = 'cee2e7f0-3ace-4ef6-8e8d-72bc29430155'
    const calls: string[] = []
    let recreated = false
    let previews = 0
    await installStockPrepRoutes(page, 'ready')
    await page.route(`**/projects/${projectNo}/shared-recreation*`, async route => {
      const request = route.request()
      calls.push(request.method())
      if (request.method() === 'POST') {
        expect(request.postDataJSON()).toEqual({ deletionId })
        recreated = true
      }
      await route.fulfill({ json: { ok: true, data: {
        tenantId: SYN_TENANT_ID, projectNo, status: recreated ? 'ready' : 'deleted', deletionId,
      } } })
    })
    await page.route('**/table-actions/*/dry-run-jobs*', async route => {
      if (route.request().method() === 'GET' && !previews) return route.fallback()
      if (!recreated) {
        calls.push('refused')
        return route.fulfill({ status: 409, json: { ok: false, error: { code: 'STOCK_PREPARATION_PROJECT_ABSENT' } } })
      }
      if (route.request().method() === 'POST') {
        calls.push('preview')
        previews++
        return route.fulfill({ status: 202, json: { ok: true, data: { status: 'running' } } })
      }
      return route.fulfill({ json: { ok: true, data: { status: 'succeeded', result: {
        status: 'ready', canApply: true, dryRunToken: `fresh-${previews}`, counts: { add: previews + 1, manual_confirm: 0 },
      } } } })
    })
    await page.route('**/table-actions/*/apply*', async route => {
      expect(route.request().postDataJSON()).toEqual({ parameters: { projectNo }, confirm: { dryRunToken: 'fresh-2' } })
      calls.push('apply')
      await route.fulfill({ json: { ok: true, data: { status: 'succeeded', apply: { counts: { created: 3 } } } } })
    })
    await page.goto(`${STOCK_PREP_HARNESS}?actor=puller&scenario=ready&tab=home`)
    await page.getByTestId('stock-prep-operator-home-search').fill(projectNo)
    const pull = page.getByTestId('stock-prep-home-quick-open')
    await pull.click()
    const reopen = page.getByTestId('stock-prep-shared-recreate')
    await expect(reopen).toBeVisible()
    expect(calls).toEqual(['refused', 'GET'])
    await reopen.click()
    const preview = page.getByTestId('stock-prep-project-sync-target-prompt-preview')
    await expect(preview).toContainText('2')
    expect(calls).toEqual(['refused', 'GET', 'POST', 'preview'])
    await page.getByTestId('stock-prep-project-sync-target-prompt-cancel').click()
    await expect(page.getByTestId('stock-prep-home-pull-status')).toHaveText('项目已恢复，已取消本次写入。')
    await expect(page.getByTestId('stock-prep-operator-home-search')).toHaveValue(projectNo)
    expect(recreated).toBe(true)
    expect(calls).toEqual(['refused', 'GET', 'POST', 'preview'])
    await pull.click()
    await expect(preview).toContainText('3')
    expect(calls).toEqual(['refused', 'GET', 'POST', 'preview', 'GET', 'preview'])
    await page.getByTestId('stock-prep-project-sync-target-prompt-confirm').click()
    await expect(page.getByTestId('stock-prep-project-sync-verdict')).toHaveAttribute('data-verdict', 'imported')
    expect(calls.at(-1)).toBe('apply')
  })

  test('delivery cleanup removes the deleted project from a second browser after a fresh directory read', async ({ page, browser, baseURL }) => {
    const peer = await browser.newPage({ baseURL })
    let deleted = false
    const code = 'A0B1C2D3'
    const counts = { dedicatedSheets: 1, dedicatedRows: 2 }
    const envelope = (data: unknown) => ({ ok: true, data })
    const card = (p: Page, project: string) => p.locator(`[data-testid="stock-prep-operator-home-card"][data-project-no="${project}"]`)
    try {
      for (const p of [page, peer]) {
        await installStockPrepRoutes(p, 'ready')
        await p.route('**/api/integration/stock-preparation/operator/projects*', async route => {
          const recent = new URL(route.request().url()).searchParams.get('recentProjectNos')?.split(',') ?? []
          const projects = (deleted ? [SYN_PROJECT_B] : [SYN_PROJECT_A, SYN_PROJECT_B]).map(projectNo =>
            ({ projectNo, projectName: projectNo, pendingDecisionCount: 0, pulledRowCount: 1 }))
          await route.fulfill({ json: envelope({ tenantId: SYN_TENANT_ID, directoryReady: true, ledgerReady: true,
            pullTargetReady: true, directoryMayBeIncomplete: false, projects, projectCount: projects.length, pendingProjectCount: 0,
            ...(recent.length ? { deletedRecentProjectNos: deleted && recent.includes(SYN_PROJECT_A) ? [SYN_PROJECT_A] : [] } : {}),
          }) })
        })
      }
      await page.route('**/api/admin/access-capabilities', route => route.fulfill({ json: envelope({
        isPlatformAdmin: true, canManageScope: false, delegableNamespaces: [],
      }) }))
      await page.route('**/project-delete/access', route => route.fulfill({ json: envelope({ mayDelete: true }) }))
      await page.route('**/delete/preview', route => route.fulfill({ json: envelope({
        tenantId: SYN_TENANT_ID, projectNo: SYN_PROJECT_A, counts, tables: [
          { sheetId: 'synthetic-sheet', name: '合成项目备料表', kind: 'dedicated', rowCount: 2 },
        ], verificationCode: code, challengeId: 'synthetic-challenge', expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }) }))
      await page.route('**/delete/confirm', async route => {
        expect(route.request().postDataJSON()).toEqual({ challengeId: 'synthetic-challenge', code })
        deleted = true
        await route.fulfill({ json: envelope({ tenantId: SYN_TENANT_ID, projectNo: SYN_PROJECT_A, counts, auditId: 'synthetic-audit' }) })
      })
      await peer.goto(`${STOCK_PREP_HARNESS}?actor=operator&scenario=ready&tab=project-board&projectNo=${SYN_PROJECT_A}`)
      const saved = () => peer.evaluate(project => Object.keys(localStorage).some(key =>
        key.startsWith('metasheet.stockPrep.operatorHomeMemory.v2:') && (localStorage.getItem(key) ?? '').includes(project)), SYN_PROJECT_A)
      await expect.poll(saved).toBe(true)
      // Mount the administrator's workspace in its original session. Changing the token after
      // mount is an account switch and must close the old project when focus returns.
      await page.addInitScript(harness => {
        if (location.pathname === harness) localStorage.setItem('auth_token', 'synthetic-browser-session')
      }, STOCK_PREP_HARNESS)
      await page.goto(`${STOCK_PREP_HARNESS}?actor=platform&scenario=ready&tab=project-board&projectNo=${SYN_PROJECT_A}`)
      await expect(page.getByTestId('stock-prep-navigation-toggle')).toBeVisible()
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')) })
      await expect(page.getByTestId('stock-prep-session-expired')).toHaveCount(0)
      await page.getByTestId('stock-prep-project-delete-open').click()
      await expect(page.getByTestId('stock-prep-project-delete-code')).toHaveText(code)
      await expect(page.getByTestId('stock-prep-project-delete-confirm')).toBeDisabled()
      await page.getByTestId('stock-prep-project-delete-code-input').fill(code)
      await page.getByTestId('stock-prep-project-delete-confirm').click()
      await expect(page.getByTestId('stock-prep-project-delete-success')).toBeVisible()
      expect(deleted).toBe(true)
      expect(await saved()).toBe(true)
      await peer.goto(`${STOCK_PREP_HARNESS}?actor=operator&scenario=ready&tab=home`)
      await expect(card(peer, SYN_PROJECT_B)).toBeVisible()
      await expect(card(peer, SYN_PROJECT_A)).toHaveCount(0)
      await expect.poll(saved).toBe(false)
    } finally {
      await peer.close()
    }
  })

  test('P1-01 rail 仍是一个 tablist、条目 testid 原名、三组齐全,深度工具默认收起(display:none 且不在 Tab 序)', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'platform', scenario: 'ready' })

    await expect(page.getByTestId('stock-prep-tabs')).toBeHidden()
    await openStockPrepNavigation(page)
    const rail = page.locator('[data-testid="stock-prep-tabs"]')
    await expect(rail).toHaveAttribute('role', 'tablist')
    await expect(rail).toHaveAttribute('aria-orientation', 'vertical')

    // 三组,一个不少。组标题不是 tab —— 它没有 role="tab",也没有 stock-prep-tab-* 名字。
    for (const group of ['work', 'deploy', 'help']) {
      await expect(page.locator(`[data-testid="stock-prep-rail-group-${group}"]`)).toHaveCount(1)
      await expect(page.locator(`[data-testid="stock-prep-rail-group-title-${group}"]`)).toBeVisible()
      await expect(page.locator(`[data-testid="stock-prep-rail-group-title-${group}"]`))
        .not.toHaveAttribute('role', 'tab')
    }

    // 条目 testid 原名 + role="tab"。平台管理员看得到全部 15 项(8 常驻 + 7 折叠)。
    // 14 -> 15 是 P2-1 的 项目查询(设计稿 §6.3 第一行),【工作】里排在 项目备料 之后。
    //
    // COUNTED OVER THE WHOLE PAGE, NOT SCOPED TO `rail` (hardening wave, 2026-09-08): 深度工具's
    // disclosure button moved OUT of `[data-testid="stock-prep-tabs"]` so it can never be read as one
    // of the tablist's own accessible children (R-05 in StockPreparationRail.spec.ts has the full
    // reasoning) — which means the seven legacy tabs it folds moved with it, into a NAV-level sibling
    // of the tablist rather than a descendant of it. `rail.locator(...)` would now find only the 10
    // regular items. There is exactly one rail on this page, so scoping to it bought nothing this
    // count actually needed.
    // 15 -> 16 是 备料分批拉取第一期 step 4 PR-7 的 物料变更确认(R-62 ①),【工作】的最后一项,PULL 档 —— 平台管理员经梯子满足。
    // 16 -> 13:旧「仪表盘」/「备料行」/「异常队列」 下线(owner 2026-10-27 不用就去掉),深度工具 7 -> 4。
    // 14 -> 13:「项目备料」只在打开项目后出现,这里没有打开项目。
    // 13 -> 12:项目查询 并入 项目列表(2026-12-25)。
    // 12 -> 10:「物料映射确认」/「单位换算确认」 下线(2026-12-24),深度工具 4 -> 2。
    await expect(page.locator('[data-testid^="stock-prep-tab-"]')).toHaveCount(11)
    for (const key of ['home', 'confirmation-queue', 'shortage', 'refresh-queue', 'getting-started', 'material-rules', 'install', 'ops', 'help']) {
      await expect(page.locator(`[data-testid="stock-prep-tab-${key}"]`)).toHaveAttribute('role', 'tab')
    }
    await expect(page.getByTestId('stock-prep-tab-getting-started')).toHaveText('部署')
    // The tablist owns the 9 non-folded items directly. The two legacy tabs are outside it
    // until 深度工具 is opened. `aria-owns` is what keeps that
    // ARIA-correct rather than merely convenient, and it is asserted (both states) by
    // StockPreparationRail.spec.ts's 「aria-controls / aria-expanded ... and aria-owns follows the
    // fold」 case.
    // 加上物料缺口，没打开项目时常驻项为 9。
    await expect(rail.locator('[data-testid^="stock-prep-tab-"]')).toHaveCount(9)

    // ---- 这条只有真浏览器能答:`hidden` 的全部效力来自 UA 的 `[hidden]{display:none}`,而面板自己
    //      的 `.sp-rail__advanced-panel{display:flex}` 是作者来源、还带 scope 属性,两项都赢它。仓库里
    //      也没有任何全局 `[hidden]` 兜底。所以「默认收起」成不成立,只能问层叠。
    const panel = page.locator('[data-testid="stock-prep-rail-advanced-panel"]')
    await expect(panel).toHaveAttribute('hidden', '')
    const collapsedDisplay = await panel.evaluate((el) => getComputedStyle(el).display)
    expect(collapsedDisplay, '深度工具面板收起时的 computed display').toBe('none')

    // ...而且折叠里的 tab 真的退出了 Tab 序:display:none 的元素 focus() 是空操作。
    const focusable = await page.evaluate((keys) => keys.map((key) => {
      const el = document.querySelector(`[data-testid="stock-prep-tab-${key}"]`) as HTMLElement | null
      if (!el) return 'missing'
      el.focus()
      return document.activeElement === el ? 'focusable' : 'not-focusable'
    }), [...LEGACY_TAB_KEYS])
    expect(focusable, '折叠里的 legacy tab 都不在 Tab 序里').toEqual(
      LEGACY_TAB_KEYS.map(() => 'not-focusable'),
    )

    // 正向对照(防止上面那条因为「元素根本不存在」而空转):展开之后它们立刻可聚焦、可见。
    await page.locator('[data-testid="stock-prep-rail-advanced-toggle"]').click()
    await expect(panel).not.toHaveAttribute('hidden', '')
    expect(await panel.evaluate((el) => getComputedStyle(el).display)).toBe('flex')
    const focusableAfter = await page.evaluate((keys) => keys.map((key) => {
      const el = document.querySelector(`[data-testid="stock-prep-tab-${key}"]`) as HTMLElement | null
      if (!el) return 'missing'
      el.focus()
      return document.activeElement === el ? 'focusable' : 'not-focusable'
    }), [...LEGACY_TAB_KEYS])
    expect(focusableAfter).toEqual(LEGACY_TAB_KEYS.map(() => 'focusable'))
    expectNoUnmockedRoutes(log)
  })

  test('P1-08 [hardening] rail 键盘漫游:方向键只移焦点、回车才切;折叠内 tab 不可达;tablist 里没有裸露的非 tab 内容', async ({ page }) => {
    // 三件事合成一条,按设计裁决原话:「方向键漫游 + 折叠内 tab 不可达 + tablist 直接子节点只有 tab」。
    // The third clause is proved here as the ACCESSIBLE-CONTENT invariant it actually is, in two
    // halves, because a role census alone provably cannot see one of the two failure modes:
    //   * no element inside `[data-testid="stock-prep-tabs"]` carries a role other than tab /
    //     presentation (that is the census), AND
    //   * the tablist's accessible TEXT — everything left after `aria-hidden` subtrees are removed —
    //     is exactly the tab labels. The group headings stay DOM-nested for the CSS grouping, and
    //     `role="presentation"` prunes the `<p>` element while re-parenting its WORDS up into the
    //     tablist; only `aria-hidden="true"` removes those. A census over `getAttribute('role')` can
    //     never see a stray text node, which is exactly how the first cut of this wave passed.
    // What changed for 深度工具's disclosure button is different again: it is no longer a descendant of
    // the tablist AT ALL — a native `<button>` has an implicit role that presentation-on-a-wrapper
    // cannot suppress, so it had to move OUT rather than be re-wrapped.
    const log = await openStockPrepHarness(page, { actor: 'platform', scenario: 'ready' })
    await openStockPrepNavigation(page)
    const tablist = page.locator('[data-testid="stock-prep-tabs"]')

    // ---- 折叠内 tab 不可达 first, so the roving order below is asserted against the SAME collapsed
    //      state the reader actually lands on. ----
    const landing = String(await page.locator('[data-testid="stock-prep-panel"]').getAttribute('data-active') ?? '')
    await page.locator('[data-testid="stock-prep-tab-help"]').focus()
    await page.keyboard.press('ArrowDown')
    // 帮助 is the last VISIBLE tab with 深度工具 collapsed — ArrowDown wraps to the FIRST visible tab,
    // never into the seven folded ones (they are not even in the tab order while `hidden`).
    await expect(page.locator('[data-testid="stock-prep-tab-home"]')).toBeFocused()

    // ---- 方向键漫游, ArrowDown across a run inside 【工作】. MANUAL ACTIVATION (F-ACT in
    //      StockPreparationRail.vue): moving focus selects NOTHING, so the panel must not budge for
    //      the whole roam — asserted after every key, not only at the end. ----
    await page.keyboard.press('ArrowDown')
    await expect(page.locator('[data-testid="stock-prep-tab-confirmation-queue"]')).toBeFocused()
    await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', landing)
    // ArrowRight is a SUPERSET, not a width-gated alternative to ArrowDown (F-KB in
    // StockPreparationRail.vue) — it must move focus too, at this (desktop) width.
    await page.keyboard.press('ArrowRight')
    await expect(page.locator('[data-testid="stock-prep-tab-shortage"]')).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await expect(page.locator('[data-testid="stock-prep-tab-confirmation-queue"]')).toBeFocused()
    // Home jumps to the very first visible tab from anywhere in the list — still without selecting.
    await page.keyboard.press('Home')
    await expect(page.locator('[data-testid="stock-prep-tab-home"]')).toBeFocused()
    await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', landing)

    // ---- ...AND Enter IS WHAT SELECTS. Only a real browser can judge this: the tabs carry no
    //      keydown selection of their own, they are native `<button>`s whose default activation
    //      behaviour turns Enter into the very same click a pointer makes. jsdom does not implement
    //      that behaviour at all, so its mirror case (R-05) can only assert the click path. ----
    await page.keyboard.press('ArrowDown')
    await expect(page.locator('[data-testid="stock-prep-tab-confirmation-queue"]')).toBeFocused()
    await page.keyboard.press('Enter')
    await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', 'confirmation-queue')
    await expect(page.locator('[data-testid="stock-prep-tab-confirmation-queue"]')).toHaveAttribute('aria-selected', 'true')
    const toggle = page.getByTestId('stock-prep-navigation-toggle')
    await expect(toggle).toBeFocused()
    await expect(toggle).toHaveAttribute('aria-expanded', 'false')
    await toggle.press('ArrowDown')
    await expect(page.getByTestId('stock-prep-tab-confirmation-queue')).toBeFocused()
    await page.keyboard.press('Escape')
    await expect(toggle).toBeFocused()
    await openStockPrepNavigation(page)

    // ---- 深度工具's disclosure IS NOT PART OF THE TAB WIDGET, behaviourally and not only in the ARIA
    //      tree. It is the next stop in the tab order after the rail's single roving stop, so a reader
    //      lands on it constantly; ArrowDown there is the most natural "open this" gesture there is.
    //      Before the event-source gate, that keystroke pulled focus into the tablist and — under the
    //      automatic activation this wave first shipped — switched the whole panel, which for a reader
    //      with a project open also closed the project. ----
    await page.keyboard.press('Tab')
    await expect(page.locator('[data-testid="stock-prep-rail-advanced-toggle"]')).toBeFocused()
    for (const key of ['ArrowDown', 'ArrowUp', 'Home', 'End']) {
      await page.keyboard.press(key)
      await expect(
        page.locator('[data-testid="stock-prep-rail-advanced-toggle"]'),
        `${key} 在 disclosure 上不许把焦点拽进 tablist`,
      ).toBeFocused()
      await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', 'confirmation-queue')
    }
    // Enter on the disclosure still does what a disclosure does.
    await page.keyboard.press('Enter')
    await expect(page.locator('[data-testid="stock-prep-rail-advanced-toggle"]')).toHaveAttribute('aria-expanded', 'true')

    // ---- 折叠内 tab 不可达, opened counter-proof: the SAME End key reaches the LAST legacy tab once
    //      the disclosure is open — proving the earlier wrap was about visibility, not a dead key. ----
    await page.locator('[data-testid="stock-prep-tab-help"]').focus()
    await page.keyboard.press('End')
    await expect(page.locator('[data-testid="stock-prep-tab-bom-snapshot-diff"]')).toBeFocused()

    // ---- tablist 直接子节点只有 tab (as the accessible-content invariant, see the note above) ----
    const disclosureOutside = await tablist.evaluate((el, toggleId) => {
      const toggle = document.querySelector(`[data-testid="${toggleId}"]`)
      return toggle !== null && !el.contains(toggle)
    }, 'stock-prep-rail-advanced-toggle')
    expect(disclosureOutside, '深度工具 disclosure 必须不是 tablist 的后代').toBe(true)
    const leakedRoles = await tablist.evaluate((el) => (
      [...el.querySelectorAll('*')]
        .map((node) => node.getAttribute('role'))
        // A null role is NOT a leak by itself — an icon `<span>` inside a tab has none — so the census
        // is over elements that DECLARE a role. The text assertion below is what covers the rest.
        .filter((role) => role !== null && role !== 'tab' && role !== 'presentation')
    ))
    expect(leakedRoles, 'tablist 子树里不该有既非 tab 也非 presentation 的角色').toEqual([])
    const textLeak = await tablist.evaluate((el) => {
      const clone = el.cloneNode(true) as HTMLElement
      for (const hidden of [...clone.querySelectorAll('[aria-hidden="true"]')]) hidden.remove()
      const accessibleText = (clone.textContent ?? '').replace(/\s+/g, '')
      const tabText = [...el.querySelectorAll('[role="tab"]')]
        .map((tab) => (tab.textContent ?? '').replace(/\s+/g, ''))
        .join('')
      return { accessibleText, tabText }
    })
    expect(textLeak.accessibleText, 'tablist 的可访问文字必须只有 tab 的名字 —— 组标题的字不许留在里面')
      .toBe(textLeak.tabText)

    // ---- 名字:role="tablist" 的那个元素自己必须有名,且不和外层 <nav> 同名。 ----
    const names = await tablist.evaluate((el) => ({
      tablist: el.getAttribute('aria-label'),
      nav: el.closest('nav')?.getAttribute('aria-label') ?? null,
    }))
    expect(names.tablist, 'APG 要求 tablist 带 aria-label / aria-labelledby').toBeTruthy()
    expect(names.nav).toBeTruthy()
    expect(names.nav).not.toBe(names.tablist)

    expectNoUnmockedRoutes(log)
  })

  test('P1-02 [源码断言 · 浏览器证明不了] workbenchAccess.ts 与插件侧镜像文件同时在位,rail 清单两边同名', async () => {
    // 这条验收说的是「两边同改、权限矩阵套件全绿」,判定它的是 stockPrepPermissionMatrix.spec.ts
    // (vitest,F-01 逐字段钉死)。浏览器能做的只有一件事:确认那个镜像还在、还是同一份清单,
    // 免得镜像被删掉之后矩阵套件变成一个自己跟自己比的空转。
    const web = join(REPO_ROOT, 'apps', 'web', 'src', 'services', 'integration', 'stockPreparation', 'workbenchAccess.ts')
    const plugin = join(REPO_ROOT, 'plugins', 'plugin-integration-core', 'lib', 'stock-preparation-workbench-access.cjs')
    expect(existsSync(web), 'workbenchAccess.ts').toBe(true)
    expect(existsSync(plugin), '插件侧镜像 stock-preparation-workbench-access.cjs').toBe(true)

    const webSource = readFileSync(web, 'utf8')
    const pluginSource = readFileSync(plugin, 'utf8')
    for (const key of ['home', 'project-board', 'confirmation-queue', 'getting-started', 'install', 'ops', 'help']) {
      expect(webSource, `web 侧 rail 清单缺 ${key}`).toContain(`'${key}'`)
      expect(pluginSource, `插件侧 rail 清单缺 ${key}`).toContain(`'${key}'`)
    }
    expect(pluginSource).toContain('STOCK_PREP_RAIL_GROUPS')
  })

  test('P1-03 就地确认之后,不切 tab 就能看到接下来会怎样', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'operator',
      scenario: 'ready',
      projectNo: SYN_PROJECT_A,
    })
    await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', 'project-board')

    // 面板 2 默认收起(线框 C 的原话),展开之后才在这一页上就地处理。
    const panel = page.locator('[data-testid="stock-prep-project-board-confirm-panel"]')
    await expect(panel).toBeVisible()
    await panel.locator('[data-testid="stock-prep-project-board-confirm-toggle"]').click()

    const embeddedQueue = panel.locator('[data-testid="stock-prep-confirmation-queue"]')
    await expect(embeddedQueue).toBeVisible()
    // embedded 模式下没有第二个项目号输入框 —— 号是宿主给的。
    await expect(embeddedQueue.locator('[data-testid="stock-prep-confirmation-project-input"]')).toHaveCount(0)

    await embeddedQueue.locator('[data-testid="stock-prep-confirmation-queue-refresh"]').click()
    await expect(embeddedQueue.locator('[data-testid="stock-prep-confirmation-row"]')).toHaveCount(1)

    await embeddedQueue.locator('[data-testid="stock-prep-confirmation-select"]').click()
    await embeddedQueue.locator('[data-testid="stock-prep-confirmation-confirm"]').click()
    // `click()` 的 ack 与 route 拦截事件走同一条 CDP 连接、先后无序,所以这里必须轮询而不是即时读
    // 计数 —— 同文件 P0-09 对同类事实用的就是 `expect.poll`。一条 required lane 上的间歇红会卡住
    // 所有备料 PR 的合并。
    await expect
      .poll(() => log.count('POST', '/confirmation-decisions/confirm'), { message: '就地确认必须发出且只发出一次写' })
      .toBe(1)

    // 定过的行留在队列里。这个账号不能拉取,所以说清由拉取人员再同步并确认,不给按钮。
    await expect(embeddedQueue.locator('[data-testid="stock-prep-confirmation-row"]')).toHaveCount(1)
    await expect(embeddedQueue.locator('[data-testid="stock-prep-confirmation-settled"]'))
      .toContainText('选了「几条都留着」的，由拉取人员再同步一次，看过要写几行并确认后写进项目表')
    await expect(embeddedQueue.locator('[data-testid="stock-prep-confirmation-empty-resync"]')).toHaveCount(0)
    // 页面顶部的「下一步」说的是同一件事,也不给按钮。
    const nextStep = page.locator('[data-testid="stock-prep-project-board-next-step"]')
    await expect(nextStep).toHaveAttribute('data-next-step', 'resync')
    await expect(nextStep).toContainText('请联系拉取人员再同步一次,由对方确认后写入')
    await expect(page.locator('[data-testid="stock-prep-project-board-next-step-action"]')).toHaveCount(0)

    // 「不切 tab」不是形容词:整个过程结束时,壳渲染的还是同一个面板。
    await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', 'project-board')
    expectNoUnmockedRoutes(log)
  })

  test('P1-03b 从没有要定的行时,拉取人员仍能在面板里「回到上面再同步一次」', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'puller', scenario: 'ready', projectNo: SYN_PROJECT_A })
    await page.route(url => url.pathname.startsWith('/api/integration/stock-preparation/confirmation-decisions'), route => route.fulfill({
      contentType: 'application/json',
      body: JSON.stringify({ ok: true, data: { rowCount: 0, byStatus: {}, byResolutionAction: {}, parkedCount: 0, rows: [] } }),
    }))
    await page.locator('[data-testid="stock-prep-project-board-confirm-toggle"]').click()
    const empty = page.locator('[data-testid="stock-prep-confirmation-empty"]')
    await expect(empty).toHaveAttribute('data-empty-state', 'nothing_pending')
    // 线框 D ④ 的原话,而且是 embedded 专用那一版 —— 它真的会回到本页上面那块同步面板。
    await expect(empty.locator('[data-testid="stock-prep-confirmation-empty-resync"]')).toContainText('回到上面再同步一次')
    expectNoUnmockedRoutes(log)
  })

  test('P1-04 第⑤步:能读角色目录的账号看到 ✔/⚠ 与角色名+人数,读不到的账号看到「? 看不到」—— 两者都不是「没完成」', async ({ page }) => {
    // 平台管理员:/api/admin/roles 答得上。
    const okLog = await openStockPrepHarness(page, {
      actor: 'platform',
      scenario: 'ready',
      tab: 'getting-started',
      routes: { roleCatalog: 'ok' },
    })
    const okState = page.locator('[data-testid="stock-prep-getting-started-access-state"]')
    await expect(okState).toHaveAttribute('data-state', 'ready')
    await expect(page.locator('[data-testid="stock-prep-getting-started-access-headline"]')).toBeVisible()
    const roles = page.locator('[data-testid="stock-prep-getting-started-access-role"]')
    await expect(roles).toHaveCount(1)
    await expect(roles.first()).toContainText('合成一线角色')
    await expect(roles.first()).toContainText('6 人')
    // 反向断言(线框 B2 的硬规则):只出角色名与人数,零用户身份。
    const rolesText = await roles.allTextContents()
    for (const text of rolesText) {
      expect(text).not.toContain('syn-user')
      expect(text).not.toContain('@')
    }
    await expect(okState).not.toContainText('还没开始')
    expectNoUnmockedRoutes(okLog)

    // stock-prep:admin —— 能开向导,但 /admin/roles 是 requiresAdmin(F10),读不到。
    const deniedLog = await openStockPrepHarness(page, {
      actor: 'stockadmin',
      scenario: 'ready',
      tab: 'getting-started',
      routes: { roleCatalog: 'forbidden' },
    })
    const deniedState = page.locator('[data-testid="stock-prep-getting-started-access-state"]')
    await expect(deniedState).toHaveAttribute('data-state', 'unknown')
    await expect(deniedState).toContainText('看不到')
    await expect(deniedState).not.toContainText('还没开始')
    // 第三态不许借用绿/红:'unknown' 的字色既不是 success 也不是 danger。
    const glyphColor = await deniedState.locator('.stock-prep-gs__glyph').first()
      .evaluate((el) => getComputedStyle(el).color)
    expect(glyphColor).not.toBe(await tokenRgb(page, '--sp-success'))
    expect(glyphColor).not.toBe(await tokenRgb(page, '--sp-danger'))
    // 而地图上的第⑤步也读 unknown,不是「没完成」。
    await expect(page.locator('[data-testid="stock-prep-getting-started-step"][data-step="grant-access"]'))
      .toHaveAttribute('data-badge', 'unknown')
    expectNoUnmockedRoutes(deniedLog)
  })

  test('P1-05 审计面三行免责常驻;主行只出「您 / 其他同事」,零人名', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'platform', scenario: 'ready', tab: 'ops' })

    // 三行免责在查之前就在,而且不是折叠的。
    const caveats = page.locator('[data-testid="stock-prep-ops-audit-caveat"]')
    await expect(caveats).toHaveCount(3)
    for (let index = 0; index < 3; index += 1) await expect(caveats.nth(index)).toBeVisible()
    await expect(caveats.nth(0)).toContainText('查不到审计时，仍可能有过操作')
    await expect(caveats.nth(0)).toContainText('项目删除')

    // 「常驻」的另一半:不可关闭。既不是 <details>(那样默认可收),也没有自己的关闭按钮,而且它
    // 不是被塞在某个可折叠祖先里的。只断言「在」的话,把三行包进一个 <details> 也照样绿。
    const caveatList = page.locator('[data-testid="stock-prep-ops-audit-caveats"]')
    await expect(caveatList).toHaveCount(1)
    await expect(caveatList.locator('button')).toHaveCount(0)
    const dismissible = await caveatList.evaluate((el) => Boolean(el.closest('details')) || el.tagName === 'DETAILS')
    expect(dismissible, '三行免责不许可折叠 / 可关闭').toBe(false)

    await page.locator('[data-testid="stock-prep-ops-audit-project-input"]').fill(SYN_PROJECT_A)
    await page.locator('[data-testid="stock-prep-ops-audit-search"]').click()
    await expect(page.locator('[data-testid="stock-prep-ops-audit-list"]')).toBeVisible()

    // 查完之后三行还在(它是每个分支的兄弟节点,不是某一支里面的)。
    await expect(caveats).toHaveCount(3)
    await expect(caveats.nth(0)).toBeVisible()
    await expect(caveats.nth(0)).toContainText('查不到审计时，仍可能有过操作')

    const rows = page.locator('[data-testid="stock-prep-ops-audit-row"]')
    await expect(rows).toHaveCount(3)
    const who = await page.locator('[data-testid="stock-prep-ops-audit-row-who"]').allTextContents()
    expect(who.length).toBe(3)
    for (const label of who) expect(['您', '其他同事']).toContain(label.trim())
    // 主行的三格里不得出现内部操作者标识 —— 它只允许待在技术详情里。
    for (const testid of ['stock-prep-ops-audit-row-time', 'stock-prep-ops-audit-row-action', 'stock-prep-ops-audit-row-who']) {
      for (const text of await page.locator(`[data-testid="${testid}"]`).allTextContents()) {
        expect(text, `${testid} 不得渲染 actor 原值`).not.toContain('syn-user')
      }
    }
    expectNoUnmockedRoutes(log)
  })

  test('P1-06 健康面:「未检查」既不是绿也不是红;计划任务写「未接入监控」', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'platform', scenario: 'ready', tab: 'ops' })
    await expect(page.locator('[data-testid="stock-prep-ops-health"]')).toBeVisible()

    // 部署自检是手动探(D6 同款),所以进来就是「未检查」。
    const preflightCell = page.locator('[data-testid="stock-prep-ops-cell-preflight"]')
    await expect(preflightCell).toHaveAttribute('data-cell-status', 'idle')
    await expect(preflightCell).toContainText('未检查')

    const success = await tokenRgb(page, '--sp-success')
    const danger = await tokenRgb(page, '--ms-color-danger')
    const badge = preflightCell.locator('.sp-ops__cell-badge')
    const badgeColor = await badge.evaluate((el) => getComputedStyle(el).color)
    expect(badgeColor, '「未检查」不得借用 success 色').not.toBe(success)
    expect(badgeColor, '「未检查」不得借用 danger 色').not.toBe(danger)
    // 而且这条断言不是空的:同一张面板上确实存在一个 success 色的徽标可以对照。
    const successBadges = await page.locator('.sp-ops__cell-badge').evaluateAll(
      (nodes, ok) => nodes.filter((node) => getComputedStyle(node).color === ok).length,
      success,
    )
    expect(successBadges, '对照组:面板上至少有一个真绿徽标').toBeGreaterThan(0)

    const scheduled = page.locator('[data-testid="stock-prep-ops-cell-scheduled-task"]')
    await expect(scheduled).toHaveAttribute('data-cell-status', 'not_monitored')
    await expect(scheduled).toContainText('未接入监控')
    const scheduledColor = await scheduled.locator('.sp-ops__cell-badge').evaluate((el) => getComputedStyle(el).color)
    expect(scheduledColor, '「未接入监控」不得是绿的').not.toBe(success)
    expectNoUnmockedRoutes(log)
  })

  test('P1-07 [源码断言 · 浏览器证明不了] 安装页与源预检的既有 jsdom 套件仍在,并且各自还钉着自己那件事', async () => {
    // 「这一期只改一次」是一句关于 PR 数量的话,浏览器测不了。能测的是设计稿 §6.2 第 7 条点名的
    // 那两套还在、而且还在钉各自的锚点 —— 套件被悄悄删掉的话,这条会红。
    //
    // 这里以前只查了安装页那一套:用例名与注释都写「两套」,函数体里源预检一个字节没碰。删掉整个
    // 源预检套件,当时这条照样绿。
    const installSpec = join(REPO_ROOT, 'apps', 'web', 'tests', 'StockPreparationInstallView.spec.ts')
    expect(existsSync(installSpec), 'StockPreparationInstallView.spec.ts').toBe(true)
    // P1-7 引进来的折叠分节。
    expect(readFileSync(installSpec, 'utf8')).toContain('stock-prep-install-fold')

    const sourcePreflightSpec = join(REPO_ROOT, 'apps', 'web', 'tests', 'StockPreparationSourcePreflight.spec.ts')
    expect(existsSync(sourcePreflightSpec), 'StockPreparationSourcePreflight.spec.ts').toBe(true)
    const sourcePreflightSource = readFileSync(sourcePreflightSpec, 'utf8')
    // 源预检自己那件事:逐项 check 行、blocker 行、以及 go / no-go 的判定 —— P0-07「no-go 不是闸门」
    // 在浏览器侧只证明按钮还能点,判定本身的形状由这一套钉。
    for (const anchor of [
      'stock-prep-source-preflight-check',
      'stock-prep-source-preflight-blocker',
      'stock-prep-source-preflight-verdict',
    ]) {
      expect(sourcePreflightSource, `源预检套件缺锚点 ${anchor}`).toContain(anchor)
    }
  })
})

// ---------------------------------------------------------------------------
// 两条回归,分属两类 —— 类别写在标题里,不含糊
// ---------------------------------------------------------------------------

test.describe('形态回归(jsdom 能写,只是没人写)', () => {
  test('R-01 wizard 形态下,defaults 读 500 时报错条与「复制这条报错」都看得见', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'platform',
      scenario: 'defaults500',
      tab: 'getting-started',
    })
    await expect(page.locator('[data-testid="stock-prep-install"]')).toHaveAttribute('data-mode', 'wizard')
    // 形态确实是 wizard:安装页自己的那些卡片一个都没有渲染。
    await expect(page.locator('[data-testid="stock-prep-install-intro"]')).toHaveCount(0)

    const error = page.locator('[data-testid="stock-prep-install-error"]')
    await expect(error).toBeVisible()
    await expect(error).toContainText('HTTP 500')
    const copy = page.locator('[data-testid="stock-prep-install-error-copy"]')
    await expect(copy).toBeVisible()
    await expect(copy).toBeEnabled()
    // 「看得见」按屏幕算,不按 DOM 算。
    const box = await error.boundingBox()
    expect(box?.width ?? 0).toBeGreaterThan(0)
    expect(box?.height ?? 0).toBeGreaterThan(0)
    expectNoUnmockedRoutes(log)
  })
})

test.describe('jsdom 盲区回归(只有真层叠能答)', () => {
  test('R-02 安装页的折叠分节样式真的生效(不是 UA 默认的 <details>)', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'platform', scenario: 'ready', tab: 'install' })
    // 五段清单收在「会装哪些东西」里。
    await page.locator('[data-testid="stock-prep-install-defaults-drawer"] > summary').click()
    const fold = page.locator('[data-testid="stock-prep-install-fold"]').first()
    await expect(fold).toBeVisible()

    const computed = await fold.evaluate((el) => {
      const summary = el.querySelector('summary') as HTMLElement
      const heading = summary.querySelector('h4') as HTMLElement
      return {
        // UA 默认给 <summary> 的是 `display: list-item` + `list-style-type: disclosure-closed`。
        // 组件的 `list-style: none` 生效了,这两个才会变。
        listStyleType: getComputedStyle(summary).listStyleType,
        // UA 默认 <h4> 是 block;组件把它放回 summary 的那一行上。
        headingDisplay: getComputedStyle(heading).display,
        // 自己画的折叠箭头 —— 只有真层叠会产出这个伪元素。
        marker: getComputedStyle(summary, '::before').content,
        userSelect: getComputedStyle(summary).userSelect,
      }
    })
    expect(computed.listStyleType, '<summary> 的 list-style 被组件覆盖成 none').toBe('none')
    expect(computed.headingDisplay, 'summary 里的 h4 被拉回同一行').toBe('inline')
    expect(computed.marker, '组件自己的折叠箭头').toContain('▸')
    expect(computed.userSelect).toBe('none')
    expectNoUnmockedRoutes(log)
  })
})

test.describe('工作台落地页', () => {
  test('落地 · 平台管理员 + 未装完 → 项目列表', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'platform', scenario: 'fresh' })
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'home')
    await expect(page.getByTestId('stock-prep-operator-home').getByRole('heading', { name: '备料工作台' })).toBeVisible()
    expect(log.count('GET', '/stock-preparation/preflight')).toBe(0)
    expectNoUnmockedRoutes(log)
  })

  test('落地 · 平台管理员 + 已装完 → 项目列表', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'platform', scenario: 'ready' })
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'home')
    await expect(page.getByTestId('stock-prep-operator-home')).toBeVisible()
    expect(log.count('GET', '/stock-preparation/preflight')).toBe(0)
    expectNoUnmockedRoutes(log)
  })

  test('落地 · 一线(operate ∧ read)→ 项目列表,rail 是 四项,打开项目后多出 项目备料', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'operator', scenario: 'ready' })
    await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', 'home')
    await expect(page.locator('[data-testid="stock-prep-operator-home"]')).toBeVisible()

    // 一线这一层的 rail 组成,在真浏览器里点名 —— 之前只有 jsdom 的 StockPreparationRail.spec 见证过
    // 「operator 应看到几项」。项目查询 并入 项目列表(2026-12-25)后是三项,加上 物料缺口 是四项。数目 + 集合都断言:只数个数,换掉
    // 其中一项也照样绿。
    const rail = page.locator('[data-testid="stock-prep-tabs"]')
    await expect(rail.locator('[data-testid^="stock-prep-tab-"]')).toHaveCount(4)
    for (const key of ['home', 'confirmation-queue', 'shortage', 'help']) {
      await expect(rail.locator(`[data-testid="stock-prep-tab-${key}"]`)).toHaveCount(1)
    }
    // 反面:部署与接入整组、深度工具整组都不属于这一层。
    for (const hidden of ['getting-started', 'material-rules', 'install', 'ops']) {
      await expect(rail.locator(`[data-testid="stock-prep-tab-${hidden}"]`)).toHaveCount(0)
    }
    await expect(page.locator('[data-testid="stock-prep-rail-advanced-toggle"]')).toHaveCount(0)

    // 打开项目后「项目备料」出现并高亮,回到列表后消失;导航按钮写当前页名。
    const toggle = page.getByTestId('stock-prep-navigation-toggle')
    const board = page.getByTestId('stock-prep-tab-project-board')
    await expect(toggle).toHaveText('项目列表')
    await page.getByTestId('stock-prep-operator-home-search').fill(SYN_PROJECT_A)
    await page.getByTestId('stock-prep-operator-home-card-open').click()
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
    await expect(toggle).toHaveText('项目备料')
    await openStockPrepNavigation(page)
    await expect(board).toBeVisible()
    await expect(board).toHaveAttribute('aria-selected', 'true')
    await page.getByTestId('stock-prep-tab-home').click()
    await expect(page.getByTestId('stock-prep-operator-home')).toBeVisible()
    await expect(toggle).toHaveText('项目列表')
    await expect(board).toHaveCount(0)

    // 从帮助页的链接回列表,结果和点菜单一样。
    await page.getByTestId('stock-prep-operator-home-search').fill(SYN_PROJECT_A)
    await page.getByTestId('stock-prep-operator-home-card-open').click()
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
    await openStockPrepNavigation(page)
    await page.getByTestId('stock-prep-tab-help').click()
    await page.getByTestId('stock-prep-help-link-daily').click()
    await expect(page.getByTestId('stock-prep-operator-home')).toBeVisible()
    await expect(toggle).toHaveText('项目列表')
    await expect(board).toHaveCount(0)
    await expect(page).not.toHaveURL(/projectNo=/)
    expectNoUnmockedRoutes(log)
  })

  test('落地 · 只读队列观察者(只有 stock-prep:read)→ 数据冲突确认,rail 只剩 数据冲突确认 + 物料缺口 + 帮助', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'reader', scenario: 'ready' })
    await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', 'confirmation-queue')
    await expect(page.locator('[data-testid="stock-prep-confirmation-queue"]')).toBeVisible()

    // R-11「可见即可用」在最窄的主体上:能看见的只有他真能开的三项。这也是反向断言 —— 只读账号
    // 若看得见「项目列表」或「部署」,就是「可见但一点就 403」。
    const rail = page.locator('[data-testid="stock-prep-tabs"]')
    await expect(rail.locator('[data-testid^="stock-prep-tab-"]')).toHaveCount(3)
    for (const visible of ['confirmation-queue', 'shortage', 'help']) {
      await expect(rail.locator(`[data-testid="stock-prep-tab-${visible}"]`)).toHaveCount(1)
    }
    for (const hidden of ['home', 'project-board', 'getting-started', 'install', 'ops']) {
      await expect(rail.locator(`[data-testid="stock-prep-tab-${hidden}"]`)).toHaveCount(0)
    }
    // 深度工具那一组整组不属于他 —— 连折叠开关都不该在。
    await expect(page.locator('[data-testid="stock-prep-rail-advanced-toggle"]')).toHaveCount(0)

    // 而且这个身份连目录都不去读:`confirmationQueue.projectDirectory` 是 OPERATE 层的能力,
    // 视图对没有这项能力的人 `return` 而不是发一个注定 403 的请求。
    expect(log.count('GET', '/operator/projects'), '只读观察者不发目录读').toBe(0)
    expectNoUnmockedRoutes(log)
  })

  test('成员与权限重读后保留隐藏权限，撤回勾选后仍可单独改名', async ({ page }, testInfo) => {
    const log = await installStockPrepRoutes(page, 'ready')
    const id = 'stock-prep_c_00000001'
    const base = '**/stock-preparation/members'
    const patches: unknown[] = []
    let newGrant = false
    let roleName = '备料员'
    await page.route(base, route => route.fulfill({ json: { ok: true, data: {
      enabled: true, actor: { delegated: true, scopeConfigured: true, isPlatformAdmin: false },
      grantableCodes: ['stock-prep:read', 'stock-prep:operate'],
      selectableCodes: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'],
      builtInRoles: [], otherRoles: [],
      customRoles: [{
        id, name: roleName, kind: 'custom', installed: true, editable: true, members: [],
        permissionCodes: newGrant ? ['stock-prep:read', 'stock-prep:pull'] : ['stock-prep:read'],
      }],
    } } }))
    await page.route(`${base}/custom-roles`, route => {
      newGrant = true
      return route.fulfill({ status: 201, json: { ok: true, data: { roleId: 'stock-prep_c_00000002' } } })
    })
    await page.route(`${base}/custom-roles/${id}`, route => {
      const patch = route.request().postDataJSON()
      patches.push(patch)
      roleName = patch.name
      return route.fulfill({ json: { ok: true, data: { roleId: id } } })
    })
    await page.goto(`${STOCK_PREP_HARNESS}?actor=stockadmin&scenario=ready&tab=members`)
    const role = page.getByTestId(`stock-prep-members-role-${id}`)
    const tick = role.getByTestId(`stock-prep-members-custom-role-code-${id}-stock-prep:operate`)
    const save = role.getByTestId('stock-prep-members-custom-role-save')
    await tick.check()
    await role.getByTestId(`stock-prep-members-custom-role-name-${id}`).fill('采购')
    // Creating a second role causes a re-read just after another administrator added pull.
    await page.getByTestId('stock-prep-members-custom-role-new-name').fill('仓管')
    await page.getByTestId('stock-prep-members-custom-role-create').click()
    await expect(role.getByTestId('stock-prep-members-role-limited')).toBeVisible()
    await expect(tick).toBeChecked()
    await expect(tick).toBeDisabled()
    await expect(save).toBeDisabled()
    await testInfo.attach('role-limited', { body: await role.screenshot(), contentType: 'image/png' })
    await role.getByTestId('stock-prep-members-reset-ticks').click()
    await expect(tick).not.toBeChecked()
    await save.click()
    await expect(role.locator('strong').first()).toHaveText('采购')
    await expect(role.getByTestId('stock-prep-members-role-limited')).toBeVisible()
    expect(patches).toEqual([{ name: '采购' }])
    expectNoUnmockedRoutes(log)
  })

  test('落地 · 工作台管理员(stock-prep:admin)→ 与平台管理员同判定,但 rail 里没有深度工具', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'stockadmin', scenario: 'ready' })
    await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'home')
    expect(log.count('GET', '/stock-preparation/preflight')).toBe(0)

    const rail = page.locator('[data-testid="stock-prep-tabs"]')
    // 没打开项目,所以没有「项目备料」。常驻项含物料变更规则 —— `stock-prep:admin` 经梯子满足 PULL,所以 物料变更确认 随码而来。
    // 9 -> 8:项目查询 并入 项目列表(2026-12-25)。
    await expect(rail.locator('[data-testid^="stock-prep-tab-"]')).toHaveCount(9)
    for (const key of ['home', 'confirmation-queue', 'shortage', 'refresh-queue', 'getting-started', 'material-rules', 'install', 'ops', 'help']) {
      await expect(rail.locator(`[data-testid="stock-prep-tab-${key}"]`)).toHaveCount(1)
    }
    await expect(page.locator('[data-testid="stock-prep-rail-advanced-toggle"]')).toHaveCount(0)
    for (const legacy of LEGACY_TAB_KEYS) {
      await expect(rail.locator(`[data-testid="stock-prep-tab-${legacy}"]`)).toHaveCount(0)
    }
    expectNoUnmockedRoutes(log)
  })

  test('readerOnly:目录被 OPERATOR_SCOPE_TENANT_REQUIRED 拒绝时,页面说「判断不了」,而不是「都清了」,也不是报错', async ({ page }) => {
    // 服务端按设计拒绝两类主体的目录读(无自己租户的平台管理员 / 没有宿主成员关系的部署)。这两条
    // 不是故障:它们每次开页都会到,把它们渲染成红色错误条,就是每个管理员每次打开都看见一条假警报。
    // 但也不许静音 —— 静音的那一版让所有人看见「都清了」,而那是一句没人能背书的好消息。
    const log = await openStockPrepHarness(page, {
      actor: 'operator',
      scenario: 'readerOnly',
      tab: 'confirmation-queue',
    })
    await expect(page.locator('[data-testid="stock-prep-confirmation-queue"]')).toBeVisible()
    // 目录读确实发生了,而且确实被拒了 —— 否则下面那条空态断言可能只是「压根没读」。
    await expect
      .poll(() => log.count('GET', '/operator/projects'), { message: 'operate 主体必须去读目录' })
      .toBeGreaterThan(0)

    await page.locator('[data-testid="stock-prep-confirmation-project-input"]').fill(SYN_PROJECT_A)
    await page.locator('[data-testid="stock-prep-confirmation-queue-refresh"]').click()

    const empty = page.locator('[data-testid="stock-prep-confirmation-empty"]')
    await expect(empty).toBeVisible()
    await expect(empty).toHaveAttribute('data-empty-state', 'directory_unavailable')
    await expect(empty).toContainText('无法判断')
    // 反向断言两头:既不是 `nothing_pending` 那句「没有要您拿主意的事」的好消息(那是我们背书不了
    // 的一句话),也不是页面级错误条。
    await expect(empty).not.toContainText('没有要您拿主意的事')
    await expect(empty).not.toHaveAttribute('data-empty-state', 'nothing_pending')
    await expect(page.locator('[data-testid="stock-prep-confirmation-error"]')).toHaveCount(0)
    expectNoUnmockedRoutes(log)
  })

  test('落地 · `?projectNo=` 深链压过一切落地规则 → 项目备料', async ({ page }) => {
    // 平台管理员 + 已装完本来落在 记录与排查;URL 里带着项目号时,链接要的那个页面赢。
    const log = await openStockPrepHarness(page, {
      actor: 'platform',
      scenario: 'ready',
      projectNo: SYN_PROJECT_A,
    })
    await expect(page.locator('[data-testid="stock-prep-panel"]')).toHaveAttribute('data-active', 'project-board')
    await expect(page.locator('[data-testid="stock-prep-project-board-title"]')).toContainText(SYN_PROJECT_A)
    expectNoUnmockedRoutes(log)
  })

  test('角色权限保存冲突后可在页面内重试读取，核对前不自动保存', async ({ page }) => {
    const log = await installStockPrepRoutes(page, 'ready')
    const id = 'stock-prep_c_00000001'
    const base = '**/stock-preparation/members'
    const read = 'stock-prep:read'
    const operate = 'stock-prep:operate'
    const pull = 'stock-prep:pull'
    let codes = [read]
    let failRead = false
    const patches: unknown[] = []
    await page.route(base, route => {
      if (failRead) return route.fulfill({ status: 503, json: { ok: false, error: { code: 'STOCK_PREP_MEMBERS_BUSY' } } })
      return route.fulfill({ json: { ok: true, data: {
        enabled: true, actor: { delegated: false, isPlatformAdmin: true },
        grantableCodes: [read, operate, pull], selectableCodes: [read, operate, pull],
        builtInRoles: [], otherRoles: [],
        customRoles: [{ id, name: '备料员', kind: 'custom', installed: true, editable: true, members: [], permissionCodes: codes }],
      } } })
    })
    await page.route(`${base}/custom-roles/${id}`, route => {
      const patch = route.request().postDataJSON()
      patches.push(patch)
      if (patches.length === 1) {
        return route.fulfill({ status: 409, json: { ok: false, error: { code: 'STOCK_PREP_CUSTOM_ROLE_PERMISSIONS_CONFLICT' } } })
      }
      codes = patch.permissionCodes
      return route.fulfill({ json: { ok: true, data: { roleId: id } } })
    })
    await page.goto(`${STOCK_PREP_HARNESS}?actor=stockadmin&scenario=ready&tab=members`)
    const role = page.getByTestId(`stock-prep-members-role-${id}`)
    const box = (code: string) => role.getByTestId(`stock-prep-members-custom-role-code-${id}-${code}`)
    const save = role.getByTestId('stock-prep-members-custom-role-save')
    const reload = page.getByTestId('stock-prep-members-reload')
    const error = page.getByTestId('stock-prep-members-error')
    await box(operate).check()
    codes = [read, pull]
    await save.click()
    await expect(error).toContainText('本次未保存')
    await expect(box(operate)).toBeChecked()
    failRead = true
    await reload.click()
    await expect(error).toContainText('稍后重试')
    await expect(box(operate)).toBeChecked()
    failRead = false
    await reload.click()
    await expect(role.getByTestId('stock-prep-members-role-changed-by-others')).toBeVisible()
    await expect(box(operate)).toBeChecked()
    await expect(box(pull)).toBeChecked()
    const stale = { permissionCodes: [read, operate], expectedPermissionCodes: [read] }
    expect(patches).toEqual([stale])
    await save.click()
    await expect(page.getByTestId('stock-prep-members-notice')).toContainText('已保存')
    expect(patches).toEqual([stale, { permissionCodes: [read, operate, pull], expectedPermissionCodes: [read, pull] }])
    expectNoUnmockedRoutes(log)
  })

  test('批次标识 BI-3 · 开关打开时项目备料页显示最近拉取批次和一次含义说明', async ({ page }) => {
    const log = await openStockPrepHarness(page, { actor: 'platform', scenario: 'pullBatch', projectNo: SYN_PROJECT_A })
    await expect(page.locator('[data-testid="stock-prep-project-board-title"]')).toContainText(SYN_PROJECT_A)
    const line = page.locator('[data-testid="stock-prep-project-board-pull-batch"]')
    await expect(line).toHaveCount(1)
    await expect(line).toBeVisible()
    await expect(line).toHaveAttribute('data-pull-batch-state', 'ready')
    await expect(line).toContainText('最近拉取批次：第2批（2026-11-08） · 共 2 批')
    const meaning = page.locator('[data-testid="stock-prep-project-board-pull-batch-meaning"]')
    await expect(meaning).toHaveCount(1)
    await expect(meaning).toBeVisible()
    await expect(meaning).toContainText('首次批次：这个物料在本项目第几批拉取时第一次出现；不表示这一行已经备过料。')
    await expect(page.getByText('本次拉取：这一行是在第几批拉取时建立的。')).toHaveCount(1)
    expectNoUnmockedRoutes(log)
  })

  test('批次标识 BI-3 · 开关关着(ready 世界,看板不带 pullBatch 键)时整段不存在', async ({ page }) => {
    const off = await openStockPrepHarness(page, { actor: 'platform', scenario: 'ready', projectNo: SYN_PROJECT_A })
    await expect(page.locator('[data-testid="stock-prep-project-board-title"]')).toContainText(SYN_PROJECT_A)
    await expect(page.locator('[data-testid^="stock-prep-project-board-pull-batch"]')).toHaveCount(0)
    expectNoUnmockedRoutes(off)
  })
})

// ---------------------------------------------------------------------------
// 原「项目查询」的链接 —— 打开项目列表,带着同样的筛选,活得过一次刷新
// ---------------------------------------------------------------------------
//
// 为什么在浏览器里跑:jsdom 侧(StockPreparationProjectQuery.spec.ts / StockPreparationWorkspace.spec.ts)
// 用的是 route 替身,证不了真的 document 重建之后壳还会不会把这条链接带到项目列表。主色填充按钮的个数
// 也得按解析后的色值数。harness 用 `createMemoryHistory()`,所以 `page.reload()` 读回来的是最初那条链接;
// 「筛完之后写出去的 URL」由 jsdom 侧对 `router.replace` 入参的断言负责。
test.describe('原「项目查询」并入项目列表', () => {
  test('`?tab=project-query&sel=…` 打开项目列表,刷新后筛选与摘要仍在,每次只读一次看板;没有第二个主色按钮;搜索词不落本机存储', async ({ page }) => {
    const boardSuffix = `/projects/${SYN_PROJECT_A}/board`
    const log = await openStockPrepHarness(page, {
      actor: 'platform',
      scenario: 'ready',
      tab: 'project-query',
      query: { sel: SYN_PROJECT_A, status: 'pending_decision', source: 'mvp' },
    })
    const restored = async (reads: number) => {
      await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'home')
      await expect(page.getByTestId('stock-prep-operator-home-filter-pending_decision')).toHaveAttribute('aria-pressed', 'true')
      await expect(page.getByTestId('stock-prep-operator-home-source')).toBeVisible()
      await expect(page.getByTestId('stock-prep-operator-home-source')).toHaveValue('mvp')
      await expect(page.locator(`[data-testid="stock-prep-operator-home-card"][data-project-no="${SYN_PROJECT_A}"]`)).toBeVisible()
      await expect(page.getByTestId('stock-prep-operator-home-card-details').first()).toBeVisible()
      await expect(page.getByTestId('stock-prep-project-summary-pending')).toBeVisible()
      await expect.poll(() => log.count('GET', boardSuffix), { message: '每次开页只读一次看板' }).toBe(reads)
    }
    await restored(1)
    await page.reload()
    await page.waitForFunction(
      () => (window as unknown as { __STOCK_PREP_READY__?: boolean }).__STOCK_PREP_READY__ === true,
    )
    await restored(2)

    expect(await primaryFilledButtonCount(page, '[data-testid="stock-prep-project-summary"]'), '摘要里没有主色填充按钮').toBe(0)

    const needle = 'QRY-NEEDLE-7788'
    await page.getByTestId('stock-prep-operator-home-search').fill(needle)
    await expect(page.getByTestId('stock-prep-operator-home-filter-empty')).toBeVisible()
    const stored = await page.evaluate(() => Object.entries({ ...localStorage }).flat().join('\n'))
    expect(stored, '搜索词不得出现在 localStorage 的任何键或值里').not.toContain(needle)
    for (const call of log.calls) expect(call.url, '搜索词不得出现在请求 URL 里').not.toContain(needle)
    expectNoUnmockedRoutes(log)
  })

  test('浏览器的后退、前进和页内链接:地址栏与项目列表的筛选始终一致,逐字输入不丢字', async ({ page }) => {
    const log = await openStockPrepHarness(page, {
      actor: 'operator', scenario: 'ready', projectNo: SYN_PROJECT_A, query: { harnessBrowserHistory: 'true' },
    })
    const panel = page.getByTestId('stock-prep-panel')
    const search = page.getByTestId('stock-prep-operator-home-search')
    const cards = page.getByTestId('stock-prep-operator-home-card')
    const pending = page.getByTestId('stock-prep-operator-home-filter-pending_decision')
    // harness 用 hash 历史:真正的路由地址在 # 后面。
    const routeQuery = () => new URL(new URL(page.url()).hash.slice(1), page.url()).searchParams
    const topLink = () => page.evaluate(() => { window.location.hash = '#/stock-prep' })
    const agrees = async (q: string, only?: string) => {
      await expect(search).toHaveValue(q)
      await expect.poll(() => routeQuery().get('q') ?? '').toBe(q)
      if (only) await expect(cards).toHaveCount(1)
      await expect(cards.filter({ hasText: only ?? SYN_PROJECT_A })).toBeVisible()
      if (!only) await expect(cards.filter({ hasText: SYN_PROJECT_B })).toBeVisible()
    }
    await expect(panel).toHaveAttribute('data-active', 'project-board')

    await topLink()
    await agrees('')
    await search.pressSequentially(SYN_PROJECT_B)
    await agrees(SYN_PROJECT_B, SYN_PROJECT_B)
    await page.goBack()
    await expect(panel).toHaveAttribute('data-active', 'project-board')
    await page.goForward()
    await agrees(SYN_PROJECT_B, SYN_PROJECT_B)

    await topLink()
    await agrees('')
    await search.pressSequentially(SYN_PROJECT_A)
    await pending.click()
    await agrees(SYN_PROJECT_A, SYN_PROJECT_A)
    await page.goBack()
    await agrees(SYN_PROJECT_B, SYN_PROJECT_B)
    await expect(pending).toHaveAttribute('aria-pressed', 'false')
    await page.goForward()
    await agrees(SYN_PROJECT_A, SYN_PROJECT_A)
    await expect(pending).toHaveAttribute('aria-pressed', 'true')
    expectNoUnmockedRoutes(log)
  })

  for (const width of [1440, 390]) {
    test(`${width}px:更多筛选、行内来源和项目摘要都在屏内,菜单里能打开摘要`, async ({ page }) => {
      await page.setViewportSize({ width, height: 900 })
      const log = await openStockPrepHarness(page, { actor: 'operator', scenario: 'ready', tab: 'home' })
      const toggle = page.getByTestId('stock-prep-operator-home-more-toggle')
      await expect(page.getByTestId('stock-prep-operator-home-more-filters')).toBeHidden()
      await toggle.click()
      await expect(toggle).toHaveAttribute('aria-expanded', 'true')
      await page.getByTestId('stock-prep-operator-home-show-details').check()
      const card = page.locator(`[data-testid="stock-prep-operator-home-card"][data-project-no="${SYN_PROJECT_A}"]`)
      await expect(card.getByTestId('stock-prep-operator-home-card-details')).toBeVisible()
      await card.locator('details summary').click()
      await card.getByTestId('stock-prep-operator-home-card-summary').click()
      await expect(page.getByTestId('stock-prep-project-summary-title')).toBeFocused()
      await expect(page.getByTestId('stock-prep-project-summary-rows')).toBeInViewport()
      expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), '不许出现横向滚动').toBeLessThanOrEqual(0)
      await page.getByTestId('stock-prep-project-summary-open-board').click()
      await expect(page.getByTestId('stock-prep-panel')).toHaveAttribute('data-active', 'project-board')
      expectNoUnmockedRoutes(log)
    })
  }
})

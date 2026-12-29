import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App as VueApp, type Component } from 'vue'

/**
 * `confirmationQueue.ts` is the client for the ONLY tab a floor stock-prep operator can see
 * (O1' ruling — docs/development/takeover-beiliao-20260821/o1-ruling-20260829.md §附). It had ZERO
 * spec coverage before this file. That absence is what let the three read routes ship building their
 * request URL as `${path}${query}` — `buildQueryString` (workbench.ts) returns a BARE
 * `a=1&b=2` querystring with no leading `?`, and `apiFetch` (utils/api.ts) does no normalization
 * (`fetch(\`${base}${path}\`)`), so a non-empty query merged straight into the path with no separator,
 * e.g. `/api/.../confirmation-decisionsprojectNo=200000006` — a guaranteed 404. `projectNo` is
 * REQUIRED on the list call and `decisionId` is required on the value-entry call, so those two were
 * ALWAYS broken; the readiness call broke only when tenantId/workspaceId were set.
 *
 * Modeled on approval-comments-client.spec.ts's approach: mock `../src/utils/api`'s `apiFetch`
 * directly and assert on the URL string it was called with.
 */
const apiFetchMock = vi.fn()
vi.mock('../src/utils/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

// P0-8's shell-mounting describe block (below) needs the same three composables every other
// component-level stock-prep spec mocks. Kept as plain module state (not `vi.hoisted`) — the SAME
// idiom `apiFetchMock` above already relies on: both this and the `vi.mock` calls below sit ABOVE
// every `import` in this file, so no reordering is needed for the factories to see them initialised.
const shellState = { locale: 'zh-CN', permissions: ['integration:admin', 'stock-prep:read'] as string[] }

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref(shellState.locale),
    isZh: ref(shellState.locale === 'zh-CN'),
    setLocale: vi.fn(),
  }),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getToken: () => 'session-token',
    clearToken: vi.fn(),
    // `roles` / `permissions` are the shape `workbenchAccess.ts` decides on (it takes the SNAPSHOT,
    // never the expanding probe), so this double has to carry them or every stock-prep predicate
    // reads an empty principal.
    getAccessSnapshot: () => ({ isAdmin: false, email: '', roles: [], permissions: shellState.permissions }),
    hasPermission: (permission: string) => shellState.permissions.includes(permission),
  }),
}))

vi.mock('vue-router', () => ({
  useRoute: () => ({ path: '/stock-prep', fullPath: '/stock-prep', meta: {}, query: {} }),
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
}))

import {
  exportStockPreparationPrepLines,
  listStockPreparationDecisions,
  readStockPreparationDecisionReadiness,
  readStockPreparationValueEntry,
} from '../src/services/integration/stockPreparation/confirmationQueue'
import {
  readStockPreparationOperatorHomeDirectory,
  resetStockPreparationOperatorHomeDirectoryThrottle,
} from '../src/services/integration/stockPreparation/operatorHomeDirectory'
import { StockPreparationConfirmApiError } from '../src/services/integration/stockPreparation/confirmApi'
import StockPreparationWorkspace from '../src/components/integration/stockPreparation/StockPreparationWorkspace.vue'
import StockPreparationConfirmationQueueView from '../src/components/integration/stockPreparation/StockPreparationConfirmationQueueView.vue'
import {
  STOCK_PREP_ADMIN_ACTION_PLAIN,
  STOCK_PREP_EXPORT_TENANT_WALL_CODES,
  stockPrepErrorPlain,
  stockPrepExportTenantWallPlain,
} from '../src/services/integration/stockPreparation/plainLanguage'

function jsonResponse(body: unknown, init: { status?: number; ok?: boolean } = {}): Response {
  const status = init.status ?? 200
  return {
    ok: init.ok ?? (status >= 200 && status < 300),
    status,
    json: async () => body,
  } as unknown as Response
}

beforeEach(() => {
  apiFetchMock.mockReset()
  resetStockPreparationOperatorHomeDirectoryThrottle()
})

describe('confirmationQueue request URLs (O1 — the query string must be separated from the path by "?")', () => {
  it('listStockPreparationDecisions: a projectNo (ALWAYS present — required on this call) is joined with "?", not concatenated bare onto the path', async () => {
    apiFetchMock.mockResolvedValueOnce(jsonResponse({
      ok: true,
      data: { rowCount: 0, byStatus: {}, byResolutionAction: {}, parkedCount: 0, rows: [] },
    }))

    await listStockPreparationDecisions({ projectNo: '200000006' })

    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    const url = apiFetchMock.mock.calls[0]?.[0] as string
    expect(url).toBe('/api/integration/stock-preparation/confirmation-decisions?projectNo=200000006')
    expect(url).toContain('?projectNo=')
    // The historical bug's exact shape — never regress to this.
    expect(url).not.toBe('/api/integration/stock-preparation/confirmation-decisionsprojectNo=200000006')
  })

  it('readStockPreparationValueEntry: a decisionId (ALWAYS present — required on this call) is joined with "?", not concatenated bare onto the path', async () => {
    apiFetchMock.mockResolvedValueOnce(jsonResponse({
      ok: true,
      data: {
        decisionId: 'stockprep_confirm_decision_0123456789abcdef',
        conflictType: null,
        status: null,
        resolutionAction: null,
        inputFingerprint: null,
        valueEntry: { resolvedValue: null, resolvedAuxValue: null, notes: null },
      },
    }))

    await readStockPreparationValueEntry({ decisionId: 'stockprep_confirm_decision_0123456789abcdef' })

    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    const url = apiFetchMock.mock.calls[0]?.[0] as string
    expect(url).toBe('/api/integration/stock-preparation/confirmation-decisions/value-entry?decisionId=stockprep_confirm_decision_0123456789abcdef')
    expect(url).toContain('?decisionId=')
  })

  it('readStockPreparationDecisionReadiness: a set tenantId/workspaceId is joined with "?", not concatenated bare onto the path', async () => {
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: { ready: true } }))

    await readStockPreparationDecisionReadiness({ tenantId: 'default', workspaceId: 'ws_1' })

    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    const url = apiFetchMock.mock.calls[0]?.[0] as string
    expect(url).toBe('/api/integration/stock-preparation/confirmation-decisions/readiness?tenantId=default&workspaceId=ws_1')
    expect(url).toContain('?tenantId=')
  })

  it('readStockPreparationDecisionReadiness: an all-empty scope produces a path with NO trailing "?" (the fix must not overcorrect into a dangling "?")', async () => {
    apiFetchMock.mockResolvedValueOnce(jsonResponse({ ok: true, data: { ready: true } }))

    await readStockPreparationDecisionReadiness({})

    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    const url = apiFetchMock.mock.calls[0]?.[0] as string
    expect(url).toBe('/api/integration/stock-preparation/confirmation-decisions/readiness')
    expect(url.endsWith('?')).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// P0-8 — action → result → AUTO-RELOAD. Mounts the REAL shell (StockPreparationWorkspace), because
// the reconcile call and the reload-after-success wiring both live there, not in the queue view
// alone: the shell owns the POST, and the queue only exposes `loadQueue()` for the shell to call.
// ---------------------------------------------------------------------------

describe('P0-8 — 对账(reconcile)成功后队列自动重读,失败不重读', () => {
  let app: VueApp | null = null
  let container: HTMLDivElement | null = null
  const PROJECT_NO = '200000006'

  function directoryPayload(): Record<string, unknown> {
    return { tenantId: 'default', directoryReady: true, ledgerReady: true, projectCount: 0, pendingProjectCount: 0, projects: [] }
  }

  function queuePayload(rowCount: number): Record<string, unknown> {
    return { rowCount, byStatus: {}, byResolutionAction: {}, parkedCount: 0, rows: [] }
  }

  function ok(data: unknown): Response {
    return new Response(JSON.stringify({ ok: true, data }), { status: 200 })
  }

  async function flush(cycles = 8): Promise<void> {
    for (let turn = 0; turn < cycles; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      await nextTick()
    }
  }

  beforeEach(() => {
    shellState.locale = 'zh-CN'
    shellState.permissions = ['integration:admin', 'stock-prep:read']
    apiFetchMock.mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    vi.clearAllMocks()
  })

  // This administrator starts on 项目列表. Open 数据冲突确认 to exercise its admin controls.
  async function mountShellOnTheQueue(): Promise<void> {
    app = createApp(StockPreparationWorkspace as Component)
    app.mount(container!)
    await flush()
    const tab = container!.querySelector('[data-testid="stock-prep-tab-confirmation-queue"]') as HTMLButtonElement | null
    expect(tab, '数据冲突确认 must still be a tab this actor can open').not.toBeNull()
    tab!.click()
    await flush()
  }

  async function openQueueFor(projectNo: string): Promise<void> {
    await mountShellOnTheQueue()
    const input = container!.querySelector('[data-testid="stock-prep-confirmation-project-input"]') as HTMLInputElement
    input.value = projectNo
    input.dispatchEvent(new Event('input'))
    await nextTick()
    ;(container!.querySelector('[data-testid="stock-prep-confirmation-queue-refresh"]') as HTMLButtonElement).click()
    await flush()
  }

  function countsText(): string {
    return container!.querySelector('[data-testid="stock-prep-confirmation-counts"]')?.textContent ?? ''
  }

  it('a SUCCESSFUL reconcile reloads the queue on THIS SAME tab — no manual refresh needed', async () => {
    let queueGetCount = 0
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = String(init?.method ?? 'GET').toUpperCase()
      const path = String(url)
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (method === 'POST' && path.includes('/confirmation-decisions/reconcile')) {
        return ok({ counts: { created: 0, existing: 0, pending: 5 } })
      }
      if (method === 'GET' && path.includes('/confirmation-decisions')) {
        queueGetCount += 1
        // The FIRST read (the operator's own 刷新列表 press) sees nothing pending; the SECOND — the
        // auto-reload this test is about, pressed by nobody — sees what the reconcile just found.
        return ok(queuePayload(queueGetCount === 1 ? 0 : 5))
      }
      return ok({})
    })

    await openQueueFor(PROJECT_NO)
    expect(queueGetCount, 'the operator\'s own 刷新列表 press').toBe(1)
    expect(countsText()).toContain('0')

    ;(container!.querySelector('[data-testid="stock-prep-confirmation-reconcile"]') as HTMLButtonElement).click()
    await flush()

    expect(queueGetCount, 'the shell reloaded the queue after the reconcile succeeded — nobody pressed refresh a second time').toBe(2)
    expect(countsText()).toContain('5')
  })

  it('a FAILED reconcile does NOT reload the queue — the numbers on screen are exactly what they were', async () => {
    let queueGetCount = 0
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = String(init?.method ?? 'GET').toUpperCase()
      const path = String(url)
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (method === 'POST' && path.includes('/confirmation-decisions/reconcile')) {
        return new Response(JSON.stringify({ ok: false, error: { code: 'FORBIDDEN', message: 'no' } }), { status: 403 })
      }
      if (method === 'GET' && path.includes('/confirmation-decisions')) {
        queueGetCount += 1
        return ok(queuePayload(0))
      }
      return ok({})
    })

    await openQueueFor(PROJECT_NO)
    expect(queueGetCount).toBe(1)

    ;(container!.querySelector('[data-testid="stock-prep-confirmation-reconcile"]') as HTMLButtonElement).click()
    await flush()

    // The refusal DID produce a notice — but it did not trigger a second queue read.
    expect(container!.querySelector('[data-testid="stock-prep-admin-action-notice"]')).not.toBeNull()
    expect(queueGetCount, 'a failure reloads nothing — the numbers on screen stay exactly what they were').toBe(1)
  })

  // 验收 9's other half: 「页面上不再出现『再手动点一次刷新』」. The reload above is only half the fix —
  // while the success sentence still ended with 「请点上面的「刷新列表」」 the screen said both things at
  // once, and the copy contradicted the behaviour rather than describing it.
  it('验收 9: the success notice does not send the reader back to a button the shell already pressed', async () => {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = String(init?.method ?? 'GET').toUpperCase()
      const path = String(url)
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (method === 'POST' && path.includes('/confirmation-decisions/reconcile')) return ok({ counts: {} })
      if (method === 'GET' && path.includes('/confirmation-decisions')) return ok(queuePayload(0))
      return ok({})
    })

    await openQueueFor(PROJECT_NO)
    ;(container!.querySelector('[data-testid="stock-prep-confirmation-reconcile"]') as HTMLButtonElement).click()
    await flush()

    const notice = container!.querySelector('[data-testid="stock-prep-admin-action-notice"]')!
    expect(notice.textContent).toContain('已经重新扫描过一遍')
    expect(notice.textContent, 'the queue was reloaded FOR them — telling them to press it is now a lie').not.toContain('刷新列表')
    // Read from the SHIPPED table, so the sentence cannot be fixed on screen and left stale at source.
    expect(STOCK_PREP_ADMIN_ACTION_PLAIN.RECONCILE_OK.zh).not.toContain('刷新列表')
    expect(STOCK_PREP_ADMIN_ACTION_PLAIN.RECONCILE_OK.en).not.toContain('Refresh the list')
  })

  // I-18 says 「任一管理动作完成 → 动作 → 结果 → 自动重读」, and 建立确认账本 is the action whose result is
  // most visible: it flips `ledgerReady`, which is what the `ledger_missing` empty state (and its
  // 去「部署」 button) hangs off. That flag arrives in the DIRECTORY payload, so the DIRECTORY is what has
  // to be re-read — reloading the queue would leave the dead end sitting there until a manual refresh.
  it('P0-8: a successful 建立确认账本 re-reads the directory, so the ledger_missing dead end does not survive its own fix', async () => {
    shellState.permissions = ['integration:admin', 'stock-prep:read', 'stock-prep:operate']
    let directoryGetCount = 0
    let ledgerReady = false
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const method = String(init?.method ?? 'GET').toUpperCase()
      const path = String(url)
      if (path.includes('/operator/projects')) {
        directoryGetCount += 1
        return ok({ ...directoryPayload(), ledgerReady })
      }
      if (method === 'POST' && path.includes('/confirmation-decisions/ensure')) {
        ledgerReady = true
        return ok({})
      }
      if (method === 'GET' && path.includes('/confirmation-decisions')) return ok(queuePayload(0))
      return ok({})
    })

    await mountShellOnTheQueue()
    expect(directoryGetCount, 'the queue reads its directory once on mount').toBe(1)

    ;(container!.querySelector('[data-testid="stock-prep-confirmation-ensure"]') as HTMLButtonElement).click()
    await flush()

    expect(container!.querySelector('[data-testid="stock-prep-admin-action-notice"]')?.textContent).toContain('确认账本已经就位')
    expect(directoryGetCount, 'and re-reads it once the table it was waiting for exists').toBe(2)
  })
})

// ---------------------------------------------------------------------------
// P1-2 (§6.2 P1-2) — the `embedded` prop, mounted directly (not through the shell): the three claims
// StockPreparationProjectBoardView's own Panel 2 depends on. The non-embedded half of each assertion
// is what proves the "一个字节不改" guarantee — every render checked below with `embedded` OMITTED is
// byte-for-byte the render path this view had before this prop existed.
// ---------------------------------------------------------------------------

describe('P1-2 — the `embedded` prop (composed by StockPreparationProjectBoardView\'s Panel 2)', () => {
  let app: VueApp | null = null
  let container: HTMLDivElement | null = null
  const PROJECT_NO = '200000006'

  function ok(data: unknown): Response {
    return new Response(JSON.stringify({ ok: true, data }), { status: 200 })
  }

  function directoryPayload(pendingDecisionCount = 0): Record<string, unknown> {
    return {
      tenantId: 'default',
      directoryReady: true,
      ledgerReady: true,
      projectCount: 1,
      pendingProjectCount: pendingDecisionCount > 0 ? 1 : 0,
      projects: [{
        projectId: 'stockprep_project_a1',
        projectNo: PROJECT_NO,
        projectName: '示例乙型容器',
        projectStatus: 'active',
        lastSyncRunId: null,
        snapshotBatchCount: 0,
        openExceptionCount: 0,
        heldLineCount: 0,
        readyLineCount: 0,
        pendingDecisionCount,
      }],
    }
  }

  /** Two confirmed, zero pending — `nothing_pending` (the resync button's own empty state) AND a
   *  non-trivial progress ratio (已处理 2 / 共 2) in one fixture. */
  function queuePayload(): Record<string, unknown> {
    return { rowCount: 2, byStatus: { confirmed: 2, pending: 0 }, byResolutionAction: {}, parkedCount: 0, rows: [] }
  }

  /** The bare LIST route only — `/confirmation-decisions` immediately followed by `?` or end of
   *  string. NOT a `path.includes('/confirm')` check: `'/confirmation-decisions'.includes('/confirm')`
   *  is itself `true` (the word "confirmation" starts with "confirm"), which would silently exclude
   *  this exact call — the sibling `/confirmation-decisions/confirm` action route is a DIFFERENT path
   *  with a `/` before the differing suffix, so anchoring on that `/` is what tells them apart. */
  function isDecisionsListUrl(path: string): boolean {
    return /\/confirmation-decisions(\?|$)/.test(path)
  }

  async function flush(cycles = 6): Promise<void> {
    for (let turn = 0; turn < cycles; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      await nextTick()
    }
  }

  beforeEach(() => {
    shellState.locale = 'zh-CN'
    shellState.permissions = ['stock-prep:read', 'stock-prep:operate']
    apiFetchMock.mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    vi.clearAllMocks()
  })

  function mount(props: Record<string, unknown>): HTMLDivElement {
    app = createApp(StockPreparationConfirmationQueueView as Component, {
      scope: { tenantId: 'default' },
      ...props,
    })
    app.mount(container!)
    return container!
  }

  it('P1-2: embedded hides the project-no input and the scope title; non-embedded keeps both unchanged', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      const path = String(url)
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      return ok({})
    })

    const embedded = mount({ projectNo: PROJECT_NO, embedded: true })
    await flush()
    expect(embedded.querySelector('[data-testid="stock-prep-confirmation-project-input"]')).toBeNull()
    expect(embedded.querySelector('[data-testid="stock-prep-confirmation-scope"]')).toBeNull()
    // The controls that act on THIS view alone stay: they do what they say in either mode.
    expect(embedded.querySelector('[data-testid="stock-prep-confirmation-queue-refresh"]')).not.toBeNull()
    expect(
      embedded.querySelector('[data-testid="stock-prep-operator-project-directory"]'),
      'the directory read still decides WHICH empty state 面板 2 shows, so its retry stays',
    ).not.toBeNull()
    app!.unmount()
    app = null
    container!.innerHTML = ''

    const standalone = mount({ projectNo: PROJECT_NO })
    await flush()
    expect(
      standalone.querySelector('[data-testid="stock-prep-confirmation-project-input"]'),
      'non-embedded (the confirmation-queue TAB, unchanged): the input renders exactly as before',
    ).not.toBeNull()
    expect(standalone.querySelector('[data-testid="stock-prep-confirmation-scope"]')).not.toBeNull()
  })

  it('P1-2 (G4): embedded hides the status filter — a filtered `byStatus` would let the host draw a full green bar over open rows', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      const path = String(url)
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      return ok({})
    })

    const embedded = mount({ projectNo: PROJECT_NO, embedded: true })
    await flush()
    expect(
      embedded.querySelector('[data-testid="stock-prep-confirmation-status-filter"]'),
      'the server tallies byStatus over the rows the FILTER returned, and the host 进度条 reads that field',
    ).toBeNull()
    app!.unmount()
    app = null
    container!.innerHTML = ''

    const standalone = mount({ projectNo: PROJECT_NO })
    await flush()
    expect(
      standalone.querySelector('[data-testid="stock-prep-confirmation-status-filter"]'),
      'the TAB keeps it — there is no progress bar there for a filtered tally to mislead',
    ).not.toBeNull()
  })

  it('P1-2 (R-11): embedded renders NO control whose click goes nowhere and NO second way to change project', async () => {
    // `integration:admin` is the code the two PLATFORM_ADMIN_GATE capabilities actually probe
    // (workbenchAccess.ts's `canStockPrepCapability`), so this is the account that sees both buttons.
    shellState.permissions = ['integration:admin', 'stock-prep:read', 'stock-prep:operate']
    apiFetchMock.mockImplementation(async (url: string) => {
      const path = String(url)
      // A project with work waiting — otherwise the worklist is data-empty and proves nothing.
      if (path.includes('/operator/projects')) return ok(directoryPayload(4))
      return ok({})
    })

    const embedded = mount({ projectNo: PROJECT_NO, embedded: true })
    await flush()
    // The two `admin-action` emitters: the host that composes this view is NOT the shell, so nothing
    // would answer them there.
    expect(embedded.querySelector('[data-testid="stock-prep-confirmation-ensure"]')).toBeNull()
    expect(embedded.querySelector('[data-testid="stock-prep-confirmation-reconcile"]')).toBeNull()
    expect(
      embedded.querySelector('[data-testid="stock-prep-confirmation-reconcile-note"]'),
      'and the note describing that scan goes with it — it describes an action that is not on screen',
    ).toBeNull()
    // The cross-project worklist: `pickProject` rewrites this view's OWN projectNo, which in a host
    // would point 面板 2 at another project while the whole page above stayed on this one.
    expect(embedded.querySelector('[data-testid="stock-prep-operator-project-worklist"]')).toBeNull()
    expect(embedded.querySelector('[data-testid="stock-prep-operator-project-pick"]')).toBeNull()
    // G1: the host renders its own 导出 / 通知下一步 for the same project.
    expect(embedded.querySelector('[data-testid="stock-prep-confirmation-export"]')).toBeNull()
    expect(embedded.querySelector('[data-testid="stock-prep-handoff-advance"]')).toBeNull()
    expect(embedded.querySelector('[data-testid="stock-prep-handoff-status"]')).toBeNull()
    app!.unmount()
    app = null
    container!.innerHTML = ''

    // THE OTHER HALF: every one of those is still exactly where it was on the confirmation-queue TAB,
    // for the same account. Nothing above is a capability change.
    const standalone = mount({ projectNo: PROJECT_NO })
    await flush()
    expect(standalone.querySelector('[data-testid="stock-prep-confirmation-ensure"]')).not.toBeNull()
    expect(standalone.querySelector('[data-testid="stock-prep-confirmation-reconcile"]')).not.toBeNull()
    expect(standalone.querySelector('[data-testid="stock-prep-confirmation-reconcile-note"]')).not.toBeNull()
    expect(standalone.querySelector('[data-testid="stock-prep-operator-project-worklist"]')).not.toBeNull()
    expect(standalone.querySelector('[data-testid="stock-prep-operator-project-pick"]')).not.toBeNull()
    expect(standalone.querySelector('[data-testid="stock-prep-confirmation-export"]')).not.toBeNull()
  })

  it('P1-2: embedded fetches the PARENT-supplied projectNo — no typing required to see this project\'s queue', async () => {
    let requestedProjectNo = ''
    apiFetchMock.mockImplementation(async (url: string) => {
      const path = String(url)
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (isDecisionsListUrl(path)) {
        requestedProjectNo = decodeURIComponent(path.match(/projectNo=([^&]+)/)?.[1] ?? '')
        return ok(queuePayload())
      }
      return ok({})
    })

    const root = mount({ projectNo: PROJECT_NO, embedded: true })
    await flush()
    // The input is gone (asserted above); the queue's own 刷新列表 button — untouched by `embedded` —
    // is what a host presses (StockPreparationProjectBoardView's Panel 2 does this via `loadQueue()`
    // through the exposed ref; pressing the same control by hand here proves the SAME code path).
    ;(root.querySelector('[data-testid="stock-prep-confirmation-queue-refresh"]') as HTMLButtonElement).click()
    await flush()
    expect(requestedProjectNo, 'the request went out for the PROP\'S number — nothing was typed').toBe(PROJECT_NO)
    expect(root.querySelector('[data-testid="stock-prep-confirmation-counts"]')?.textContent).toContain('2')
  })

  it('P1-2: embedded routes 「回到上面再同步一次」 through `embedded-resync`, never a tab switch; non-embedded keeps `navigate-stage`', async () => {
    shellState.permissions = ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']
    apiFetchMock.mockImplementation(async (url: string) => {
      const path = String(url)
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (isDecisionsListUrl(path)) return ok(queuePayload())
      return ok({})
    })

    const navigateStageSpy = vi.fn()
    const embeddedResyncSpy = vi.fn()
    const root = mount({
      projectNo: PROJECT_NO,
      embedded: true,
      onNavigateStage: navigateStageSpy,
      onEmbeddedResync: embeddedResyncSpy,
    })
    await flush()
    ;(root.querySelector('[data-testid="stock-prep-confirmation-queue-refresh"]') as HTMLButtonElement).click()
    await flush()
    const resync = root.querySelector('[data-testid="stock-prep-confirmation-empty-resync"]') as HTMLButtonElement
    expect(resync, 'nothing_pending (2 confirmed, 0 pending) renders the closed-loop button').not.toBeNull()
    expect(
      resync.textContent?.trim(),
      '线框 D ④ writes the embedded label out in full — it goes back UP the page, and says so',
    ).toBe('回到上面再同步一次')
    resync.click()
    await flush()
    expect(embeddedResyncSpy, 'embedded mode: the host handles it — the panel is already "上面"').toHaveBeenCalledTimes(1)
    expect(navigateStageSpy, 'and it must NOT also ask the shell to switch tabs').not.toHaveBeenCalled()
    app!.unmount()
    app = null
    container!.innerHTML = ''

    // Non-embedded (the confirmation-queue TAB): the SAME button keeps its ORIGINAL behaviour.
    const standaloneNavigateSpy = vi.fn()
    const standaloneResyncSpy = vi.fn()
    const standalone = mount({
      projectNo: PROJECT_NO,
      onNavigateStage: standaloneNavigateSpy,
      onEmbeddedResync: standaloneResyncSpy,
    })
    await flush()
    ;(standalone.querySelector('[data-testid="stock-prep-confirmation-queue-refresh"]') as HTMLButtonElement).click()
    await flush()
    const standaloneResync = standalone.querySelector('[data-testid="stock-prep-confirmation-empty-resync"]') as HTMLButtonElement
    expect(
      standaloneResync.textContent?.trim(),
      'the TAB keeps the short label it always had — there is no "上面" to go back to from here',
    ).toBe('再同步一次')
    standaloneResync.click()
    await flush()
    expect(standaloneNavigateSpy).toHaveBeenCalledWith('project-board', PROJECT_NO)
    expect(standaloneResyncSpy).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------
// 2026-09-10 field report (a): 数据冲突确认点「导出物料清单(Excel)」→ the export route answers 404
// PREP_LINE_EXPORT_PROJECT_NOT_FOUND when the project table has never had a stock-preparation row
// written to it (e.g. all 1137 rows still sitting in the confirmation queue). The export client
// already forwards `error.code` from the response body (confirmationQueue.ts's
// `exportStockPreparationPrepLines`); this closes the OTHER half — the view must resolve that code
// through `stockPrepErrorPlain`, not the generic write-shaped `STOCK_PREPARATION_EXPORT_REQUEST_FAILED`
// fallback its own `recordError` used before this code had a row in the table.
// ---------------------------------------------------------------------------
describe('2026-09-10: export failure names the actual reason, not the generic write-shaped fallback', () => {
  let app: VueApp | null = null
  let container: HTMLDivElement | null = null
  const PROJECT_NO = '200000006'

  function ok(data: unknown): Response {
    return new Response(JSON.stringify({ ok: true, data }), { status: 200 })
  }

  function directoryPayload(): Record<string, unknown> {
    return { tenantId: 'default', directoryReady: true, ledgerReady: true, projectCount: 0, pendingProjectCount: 0, projects: [] }
  }

  function queuePayload(rows: unknown[] = []): Record<string, unknown> {
    return { rowCount: rows.length, byStatus: {}, byResolutionAction: {}, parkedCount: 0, rows }
  }

  function row(conflictType: string, decisionId = 'decision_1'): Record<string, unknown> {
    return {
      decisionId,
      conflictType,
      status: 'pending',
      resolutionAction: null,
      inputFingerprint: 'sha16:0123456789abcdef',
      sourceRevisionPresent: true,
      confirmedByPresent: false,
      confirmedAtPresent: false,
      notesPresent: false,
      resolvedValuePresent: false,
      resolvedAuxValuePresent: false,
    }
  }

  async function flush(cycles = 8): Promise<void> {
    for (let turn = 0; turn < cycles; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      await nextTick()
    }
  }

  function q(testid: string): HTMLElement | null {
    return container!.querySelector(`[data-testid="${testid}"]`)
  }

  beforeEach(() => {
    shellState.locale = 'zh-CN'
    shellState.permissions = ['stock-prep:read', 'stock-prep:operate']
    apiFetchMock.mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    vi.clearAllMocks()
  })

  function mount(): HTMLDivElement {
    app = createApp(StockPreparationConfirmationQueueView as Component, { scope: { tenantId: 'default' }, projectNo: PROJECT_NO })
    app.mount(container!)
    return container!
  }

  it('a 404 PREP_LINE_EXPORT_PROJECT_NOT_FOUND renders its own plain-language sentence, never the generic export fallback', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      const path = String(url)
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (path.includes('/confirmation-decisions')) return ok(queuePayload())
      if (path.includes('/prep-lines/export')) {
        return new Response(
          JSON.stringify({ ok: false, error: { code: 'PREP_LINE_EXPORT_PROJECT_NOT_FOUND', message: 'no stock-preparation rows exist for this project' } }),
          { status: 404 },
        )
      }
      return ok({})
    })

    mount()
    await flush()
    ;(q('stock-prep-confirmation-export') as HTMLButtonElement).click()
    await flush()

    const errorNode = q('stock-prep-confirmation-error')
    expect(errorNode, 'the export failure must surface on the shared error line').not.toBeNull()
    // PINNED AS A LITERAL, deliberately. Asserting `stockPrepErrorPlain(code).zh` only proved the
    // view called the same lookup this line did — reword the vocabulary entry into anything at all,
    // including an engineering enum, and the assertion still passed. This is the sentence the
    // operator has to be able to act on.
    expect(errorNode!.textContent).toContain('这个项目还没有写入过备料行')
    expect(errorNode!.textContent).toContain(stockPrepErrorPlain('PREP_LINE_EXPORT_PROJECT_NOT_FOUND').zh)
    expect(errorNode!.textContent, 'the read-shaped, actionable sentence — not the generic write fallback').not.toContain('导出没有做完')
    expect(errorNode!.textContent).toContain('PREP_LINE_EXPORT_PROJECT_NOT_FOUND')
  })

  it('「什么情况」renders the plain-language conflict type, with the raw server token kept in `title`', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      const path = String(url)
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (path.includes('/confirmation-decisions')) return ok(queuePayload([row('SOURCE_VALUE_NOT_A_STRING')]))
      return ok({})
    })

    mount()
    await flush()
    ;(q('stock-prep-confirmation-queue-refresh') as HTMLButtonElement).click()
    await flush()

    const cell = q('stock-prep-confirmation-conflict-type')
    expect(cell, '什么情况 cell renders for the row').not.toBeNull()
    expect(cell!.textContent).toBe('源值不是文本(多为数字型属性)')
    expect(cell!.textContent).not.toContain('SOURCE_VALUE_NOT_A_STRING')
    expect(cell!.getAttribute('title')).toBe('SOURCE_VALUE_NOT_A_STRING')
  })

  it('an unknown/future conflict type keeps rendering its raw token (fail-soft), title matches the visible text', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      const path = String(url)
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (path.includes('/confirmation-decisions')) return ok(queuePayload([row('some_future_conflict_type')]))
      return ok({})
    })

    mount()
    await flush()
    ;(q('stock-prep-confirmation-queue-refresh') as HTMLButtonElement).click()
    await flush()

    const cell = q('stock-prep-confirmation-conflict-type')
    expect(cell!.textContent).toBe('some_future_conflict_type')
    expect(cell!.getAttribute('title')).toBe('some_future_conflict_type')
  })

  // -------------------------------------------------------------------------
  // 2026-09-10 field report (b), second half: 「看填过的内容」 (then 「看我填过什么」) used to print the WIRE name next to each
  // plain label (填的值 `resolvedValue` / 附带的值 `resolvedAuxValue` / 备注 `notes`), and the operator
  // read the grey word as the thing being shown. Nothing in the repo asserted this pane's copy, so
  // the whole change was silently revertible. This is that guard: the readback pane carries the plain
  // labels ONLY, while the three names stay verbatim one disclosure away for whoever needs to match a
  // request body against them. Both halves are asserted — the fix is a MOVE, not a deletion.
  // -------------------------------------------------------------------------
  it('「看填过的内容」 shows plain labels only — the request-body field names live in 技术详情, not next to the values', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      const path = String(url)
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      // MUST precede the bare-list branch: the value-entry route is a suffix of the list path.
      if (path.includes('/confirmation-decisions/value-entry')) {
        return ok({
          decisionId: 'decision_1',
          conflictType: 'SOURCE_VALUE_NOT_A_STRING',
          status: 'pending',
          resolutionAction: null,
          inputFingerprint: 'sha16:0123456789abcdef',
          // Deliberately free of the three wire names, so the negative assertions below can only
          // fail on the LABELS — never on a value that happened to echo one.
          valueEntry: { resolvedValue: '12.5', resolvedAuxValue: '千克', notes: '按图纸取整' },
        })
      }
      if (path.includes('/confirmation-decisions')) return ok(queuePayload([row('SOURCE_VALUE_NOT_A_STRING')]))
      return ok({})
    })

    mount()
    await flush()
    ;(q('stock-prep-confirmation-queue-refresh') as HTMLButtonElement).click()
    await flush()
    ;(q('stock-prep-confirmation-value-entry') as HTMLButtonElement).click()
    await flush()

    const pane = q('stock-prep-confirmation-value-entry-pane')
    expect(pane, 'the readback pane opens for an operator-tier actor').not.toBeNull()
    const paneText = pane!.textContent ?? ''
    // The plain labels are what a reader is left with.
    expect(paneText).toContain('填的值')
    expect(paneText).toContain('附带的值')
    expect(paneText).toContain('备注')
    // …and NOT one of the three wire names, which is what the field report tripped over.
    expect(paneText, 'the grey wire name next to 填的值 is what was misread as the value itself').not.toContain('resolvedValue')
    expect(paneText).not.toContain('resolvedAuxValue')
    expect(paneText).not.toContain('notes')
    // The values themselves are untouched — this is a copy change, not a narrowing of the readback.
    expect(q('stock-prep-confirmation-value-entry-value')?.textContent).toBe('12.5')
    expect(q('stock-prep-confirmation-value-entry-aux')?.textContent).toBe('千克')
    expect(q('stock-prep-confirmation-value-entry-notes')?.textContent).toBe('按图纸取整')
    // THE OTHER HALF: an implementer still gets the names verbatim, one disclosure away. (The
    // disclosure keeps its content in the DOM while collapsed — StockPrepTechnicalDetails.vue.)
    const tech = q('stock-prep-confirmation-tech')?.textContent ?? ''
    expect(tech, 'the names moved to 技术详情 — deleting them outright would strip what a support thread matches on').toContain('resolvedValue')
    expect(tech).toContain('resolvedAuxValue')
    expect(tech).toContain('notes')
  })

  // THE EXPORT'S TENANT WALL. The route now refuses, before reading a row, when the deployment's
  // bound 备料主表 is not provably the caller's factory's. The client forwards the code; the view must
  // resolve it to words that name the reason and the person to ask — never a retry invitation.
  it('a 409 PREP_LINE_EXPORT_TARGET_TENANT_MISMATCH is forwarded by the client and rendered as its own sentence', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      const path = String(url)
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (path.includes('/confirmation-decisions')) return ok(queuePayload())
      if (path.includes('/prep-lines/export')) {
        return new Response(
          JSON.stringify({ ok: false, error: { code: 'PREP_LINE_EXPORT_TARGET_TENANT_MISMATCH', message: 'not owned', details: { objectId: 'plm_stock_preparation_main' } } }),
          { status: 409 },
        )
      }
      return ok({})
    })

    const raised = await exportStockPreparationPrepLines({ tenantId: 'default', projectNo: PROJECT_NO })
      .then(() => null, (error: unknown) => error)
    expect(raised).toBeInstanceOf(StockPreparationConfirmApiError)
    expect((raised as StockPreparationConfirmApiError).status).toBe(409)
    expect((raised as StockPreparationConfirmApiError).code).toBe('PREP_LINE_EXPORT_TARGET_TENANT_MISMATCH')

    mount()
    await flush()
    ;(q('stock-prep-confirmation-export') as HTMLButtonElement).click()
    await flush()

    const errorNode = q('stock-prep-confirmation-error')
    expect(errorNode).not.toBeNull()
    // Literals, the way the code-less 404 page test below pins its own: the sentence the operator acts on.
    expect(errorNode!.textContent).toContain('不属于您的工厂')
    expect(errorNode!.textContent).toContain('管理员')
    expect(errorNode!.textContent, 'retrying cannot change a tenant-wall refusal').not.toContain('稍后再点一次')
    expect(errorNode!.textContent, 'not the generic write fallback either').not.toContain('导出没有做完')
    expect(errorNode!.textContent).toContain('PREP_LINE_EXPORT_TARGET_TENANT_MISMATCH')
  })

  it('an export whose row count cannot be read is not called empty', async () => {
    for (const [header, count] of [[null, null], ['0', 0], ['8', 8]] as const) {
      apiFetchMock.mockResolvedValue(new Response('workbook', { status: 200, headers: header === null ? {} : { 'X-Stock-Prep-Export-Row-Count': header } }))
      expect((await exportStockPreparationPrepLines({ tenantId: 'default', projectNo: PROJECT_NO })).activeRowCount).toBe(count)
    }
  })

  it('does not download a response that belongs to a browser scope replaced while export was in flight', async () => {
    const previousToken = localStorage.getItem('auth_token')
    const previousTenant = localStorage.getItem('tenantId')
    const previousWorkspace = localStorage.getItem('workspaceId')
    localStorage.setItem('auth_token', 'stock-prep-export-session-a')
    localStorage.setItem('tenantId', 'stock-prep-export-tenant-a')
    localStorage.setItem('workspaceId', 'stock-prep-export-workspace-a')
    let resolveExport!: (response: Response) => void
    const pendingExport = new Promise<Response>((resolve) => { resolveExport = resolve })
    apiFetchMock.mockImplementation(async (url: string) => {
      const path = String(url)
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (path.includes('/confirmation-decisions')) return ok(queuePayload())
      if (path.includes('/prep-lines/export')) return pendingExport
      return ok({})
    })
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    try {
      mount()
      await flush()
      ;(q('stock-prep-confirmation-export') as HTMLButtonElement).click()
      await nextTick()
      localStorage.setItem('tenantId', 'stock-prep-export-tenant-b')
      localStorage.setItem('workspaceId', 'stock-prep-export-workspace-b')
      resolveExport(new Response('workbook', { status: 200 }))
      await flush()
      expect(click, 'a workbook from the previous account must never reach the download trigger').not.toHaveBeenCalled()
      expect(q('stock-prep-confirmation-error'), 'a session handoff is stale work, not a new export failure').toBeNull()
    } finally {
      click.mockRestore()
      if (previousToken === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previousToken)
      if (previousTenant === null) localStorage.removeItem('tenantId')
      else localStorage.setItem('tenantId', previousTenant)
      if (previousWorkspace === null) localStorage.removeItem('workspaceId')
      else localStorage.setItem('workspaceId', previousWorkspace)
    }
  })

  it('every export tenant-wall code has its own Chinese sentence and a next step, and none is the generic', () => {
    for (const code of STOCK_PREP_EXPORT_TENANT_WALL_CODES) {
      const plain = stockPrepErrorPlain(code)
      expect(plain, code).not.toBe(stockPrepErrorPlain('SOME_CODE_WITH_NO_ROW'))
      expect(plain.zh.length, code).toBeGreaterThan(0)
      expect(plain.zhNext && plain.zhNext.length, `${code} names what to do`).toBeGreaterThan(0)
      expect(`${plain.zh}${plain.zhNext}`, `${code} is not a retry invitation`).not.toContain('稍后再点一次')
      expect(stockPrepExportTenantWallPlain(code)).toBe(plain)
    }
    expect(stockPrepExportTenantWallPlain('PREP_LINE_EXPORT_PROJECT_NOT_FOUND'), 'only the wall codes').toBeNull()
    expect(stockPrepExportTenantWallPlain(undefined)).toBeNull()
  })

  // -------------------------------------------------------------------------
  // THE OTHER HALF OF FIELD REPORT (a), and the one the first cut could not explain: the browser
  // showed `STOCK_PREPARATION_EXPORT_REQUEST_FAILED` — a code NOTHING on the server ever sends; it
  // exists only as this client's fallback (confirmationQueue.ts). So on 222 the body that reached
  // the page had no readable `error.code`, and adding a plain sentence for
  // PREP_LINE_EXPORT_PROJECT_NOT_FOUND alone would have left the observed screen unchanged. These
  // four pin the fallback by STATUS: a 404 no longer degrades to the retry-shaped generic, whatever
  // the body turns out to be, while every other status and every body that DOES carry a code are
  // byte-for-byte what they were.
  // -------------------------------------------------------------------------
  it('a 404 whose body carries no error.code falls back to STOCK_PREPARATION_EXPORT_NOT_FOUND, not the retry-shaped generic', async () => {
    apiFetchMock.mockImplementation(async () => new Response(
      '<html><head><title>404 Not Found</title></head><body>nginx</body></html>',
      { status: 404, headers: { 'Content-Type': 'text/html' } },
    ))

    const raised = await exportStockPreparationPrepLines({ tenantId: 'default', projectNo: PROJECT_NO })
      .then(() => null, (error: unknown) => error)
    expect(raised, 'a non-2xx export must reject, never resolve to an empty download').toBeInstanceOf(StockPreparationConfirmApiError)
    expect((raised as StockPreparationConfirmApiError).status).toBe(404)
    expect(
      (raised as StockPreparationConfirmApiError).code,
      'the code the operator saw on 222 was the generic — a 404 must not produce it',
    ).toBe('STOCK_PREPARATION_EXPORT_NOT_FOUND')
  })

  it('a 404 that DOES carry error.code still forwards the server code untouched', async () => {
    apiFetchMock.mockImplementation(async () => new Response(
      JSON.stringify({ ok: false, error: { code: 'PREP_LINE_EXPORT_PROJECT_NOT_FOUND', message: 'no stock-preparation rows exist for this project' } }),
      { status: 404 },
    ))

    const raised = await exportStockPreparationPrepLines({ tenantId: 'default', projectNo: PROJECT_NO })
      .then(() => null, (error: unknown) => error)
    expect((raised as StockPreparationConfirmApiError).code).toBe('PREP_LINE_EXPORT_PROJECT_NOT_FOUND')
  })

  it('a NON-404 failure keeps the pre-existing generic fallback, unchanged', async () => {
    apiFetchMock.mockImplementation(async () => new Response('upstream exploded', {
      status: 500,
      headers: { 'Content-Type': 'text/plain' },
    }))

    const raised = await exportStockPreparationPrepLines({ tenantId: 'default', projectNo: PROJECT_NO })
      .then(() => null, (error: unknown) => error)
    expect((raised as StockPreparationConfirmApiError).status).toBe(500)
    expect(
      (raised as StockPreparationConfirmApiError).code,
      'only 404 was re-shaped — a 5xx really is "try again shortly"',
    ).toBe('STOCK_PREPARATION_EXPORT_REQUEST_FAILED')
  })

  it('the page turns a code-less 404 into words that do NOT invite an endless retry', async () => {
    apiFetchMock.mockImplementation(async (url: string) => {
      const path = String(url)
      if (path.includes('/operator/projects')) return ok(directoryPayload())
      if (path.includes('/confirmation-decisions')) return ok(queuePayload())
      if (path.includes('/prep-lines/export')) {
        return new Response('<html>404</html>', { status: 404, headers: { 'Content-Type': 'text/html' } })
      }
      return ok({})
    })

    mount()
    await flush()
    ;(q('stock-prep-confirmation-export') as HTMLButtonElement).click()
    await flush()

    const errorNode = q('stock-prep-confirmation-error')
    expect(errorNode).not.toBeNull()
    expect(errorNode!.textContent).toContain(stockPrepErrorPlain('STOCK_PREPARATION_EXPORT_NOT_FOUND').zh)
    // THE SENTENCE THE OPERATOR ACTUALLY SAW ON 222 — it must be gone.
    expect(errorNode!.textContent, 'retrying cannot fix either reading of this 404').not.toContain('稍后再点一次')
    // Both readings are named, neither is asserted as fact.
    expect(errorNode!.textContent).toContain('数据冲突确认')
    expect(errorNode!.textContent).toContain('管理员')
  })
})

describe('数据冲突确认 says what it is for, what happens otherwise, and where the other queue is', () => {
  let app: VueApp | null = null
  let container: HTMLDivElement | null = null
  const PROJECT_NO = '200000006'
  const READER = ['stock-prep:read']
  const OPERATOR = ['stock-prep:read', 'stock-prep:operate']
  const PULLER = [...OPERATOR, 'stock-prep:pull']
  const PLATFORM = ['integration:admin', 'stock-prep:read']

  const ok = (data: unknown): Response => new Response(JSON.stringify({ ok: true, data }), { status: 200 })
  const q = (testid: string): HTMLElement | null => container!.querySelector(`[data-testid="${testid}"]`)
  const text = (testid: string): string => q(testid)?.textContent?.replace(/\s+/g, ' ').trim() ?? ''

  async function flush(cycles = 8): Promise<void> {
    for (let turn = 0; turn < cycles; turn += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      await nextTick()
    }
  }

  function row(decisionId: string, status: string, resolutionAction: string | null = null): Record<string, unknown> {
    return {
      decisionId, conflictType: 'duplicate_expanded_key', status, resolutionAction, inputFingerprint: 'sha16:0123456789abcdef',
      sourceRevisionPresent: true, confirmedByPresent: false, confirmedAtPresent: false,
      notesPresent: false, resolvedValuePresent: false, resolvedAuxValuePresent: false,
    }
  }

  /** A kind this page cannot decide. */
  const sourceRow = (decisionId: string): Record<string, unknown> => ({ ...row(decisionId, 'pending'), conflictType: 'missing_component' })

  async function filterBy(status: string): Promise<void> {
    const filter = container!.querySelector('select') as HTMLSelectElement
    filter.value = status
    filter.dispatchEvent(new Event('change'))
    await nextTick()
  }

  async function typeNumber(value: string): Promise<void> {
    const input = q('stock-prep-confirmation-project-input') as HTMLInputElement
    input.value = value
    input.dispatchEvent(new Event('input'))
    await nextTick()
  }

  function serve(rows: Record<string, unknown>[], project: Record<string, unknown> = {}, directory: Record<string, unknown> = {}): void {
    apiFetchMock.mockImplementation(async (url: string) => {
      const target = new URL(String(url), 'http://x')
      if (target.pathname.endsWith('/operator/projects')) {
        return ok({
          tenantId: 'default', directoryReady: true, ledgerReady: true, projectCount: 1, pendingProjectCount: 1,
          pullTargetReady: true, directoryMayBeIncomplete: false,
          projects: [{ projectId: 'p1', projectNo: PROJECT_NO, projectName: '示例乙型容器', pendingDecisionCount: 2, ...project }],
          ...directory,
        })
      }
      if (target.pathname.endsWith('/confirmation-decisions')) {
        const status = target.searchParams.get('status')
        const hit = status ? rows.filter((entry) => entry.status === status) : rows
        const byStatus: Record<string, number> = {}
        for (const entry of hit) byStatus[String(entry.status)] = (byStatus[String(entry.status)] ?? 0) + 1
        return ok({ rowCount: hit.length, byStatus, byResolutionAction: {}, parkedCount: 0, rows: hit })
      }
      return ok({})
    })
  }

  async function mount(permissions: string[], props: Record<string, unknown> = {}) {
    shellState.permissions = permissions
    app = createApp(StockPreparationConfirmationQueueView as Component, { scope: { tenantId: 'default' }, projectNo: PROJECT_NO, ...props })
    const view = app.mount(container!) as InstanceType<typeof StockPreparationConfirmationQueueView>
    await flush()
    return view
  }

  async function show(): Promise<void> {
    ;(q('stock-prep-confirmation-queue-refresh') as HTMLButtonElement).click()
    await flush()
  }

  beforeEach(() => {
    shellState.locale = 'zh-CN'
    apiFetchMock.mockReset()
    container = document.createElement('div')
    document.body.appendChild(container)
    serve([row('d1', 'pending')])
  })

  afterEach(() => {
    app?.unmount()
    container?.remove()
    app = null
    container = null
  })

  it('opens with one title and the consequence, in both languages', async () => {
    await mount(OPERATOR)
    expect(container!.querySelectorAll('h2')).toHaveLength(1)
    expect(container!.querySelector('h2')!.textContent).toBe('数据冲突确认')
    expect(text('stock-prep-confirmation-lead')).toBe('同步时系统拿不准的行，会列在这里等您来定。没定完之前，同步不会写入这个项目的新数据。')
    expect(q('stock-prep-confirmation-readonly')).toBeNull()
    app!.unmount()
    shellState.locale = 'en-US'
    await mount(OPERATOR)
    expect(text('stock-prep-confirmation-lead')).toContain('syncing does not write this project\'s new data')
    expect(text('stock-prep-confirmation-lead')).not.toMatch(/[\u4e00-\u9fff]/)
  })

  it('gives its old name in the notes, for people with the old manual', async () => {
    await mount(OPERATOR)
    expect(q('stock-prep-confirmation-notes-old-name')!.closest('details')).not.toBeNull()
    expect(text('stock-prep-confirmation-notes-old-name')).toBe('这一页原来叫「确认队列」。')
  })

  it('tells a read-only account that it can only look', async () => {
    await mount(READER)
    expect(text('stock-prep-confirmation-lead')).not.toContain('等您')
    expect(text('stock-prep-confirmation-readonly')).toContain('只能查看')
    serve([row('d1', 'pending'), row('d2', 'confirmed', 'keep_multiple_rows'), sourceRow('d3')])
    await show()
    expect(container!.querySelectorAll('[data-testid="stock-prep-confirmation-row"]')).toHaveLength(3)
    expect(q('stock-prep-confirmation-select')).toBeNull()
    // Nothing on the page may read as if this account had something to handle.
    expect(text('stock-prep-confirmation-counts')).toContain('等人处理: 2')
    expect(container!.querySelector('.stock-prep-confirm__badge[data-status="pending"]')!.textContent).toBe('等确认')
    expect(text('stock-prep-confirmation-counts') + text('stock-prep-confirmation-rows')).not.toContain('等您')
    const answers = [...container!.querySelectorAll('.stock-prep-confirm__act')].map((node) => node.textContent!.replace(/\s+/g, ''))
    expect(answers[0]).toBe('由备料人员处理')
    expect(answers[1]).toBe('不用再处理')
    expect(answers[2]).toContain('请到源系统')
  })

  it('links to 物料变更确认 only for an account that can open it, and carries the known project', async () => {
    const onNavigateStage = vi.fn()
    await mount(PULLER, { onNavigateStage })
    ;(q('stock-prep-confirmation-go-refresh') as HTMLButtonElement).click()
    expect(onNavigateStage).toHaveBeenLastCalledWith('refresh-queue', PROJECT_NO)
    app!.unmount()
    await mount(PULLER, { onNavigateStage, projectNo: '' })
    ;(q('stock-prep-confirmation-go-refresh') as HTMLButtonElement).click()
    expect(onNavigateStage).toHaveBeenLastCalledWith('refresh-queue')

    for (const permissions of [OPERATOR, READER]) {
      app!.unmount()
      await mount(permissions)
      expect(q('stock-prep-confirmation-other-page')!.querySelector('button, a')).toBeNull()
      expect(text('stock-prep-confirmation-other-page')).toContain('由拉取人员在「物料变更确认」处理')
    }
  })

  it('keeps the ledger tools in one named fold that only a platform administrator gets', async () => {
    await mount(PLATFORM)
    const fold = q('stock-prep-confirmation-admin') as HTMLDetailsElement
    expect(fold.open).toBe(false)
    expect(fold.querySelector('summary')!.textContent).toContain('创建确认账本、重新扫描待确认的事')
    for (const id of ['ensure', 'reconcile', 'reconcile-note']) expect(fold.contains(q(`stock-prep-confirmation-${id}`))).toBe(true)
    for (const permissions of [PULLER, OPERATOR, READER]) {
      app!.unmount()
      await mount(permissions)
      expect(q('stock-prep-confirmation-admin')).toBeNull()
    }
  })

  it('embedded: adds no title, note or fold of its own, and no second solid button', async () => {
    await mount(PLATFORM, { embedded: true })
    await show()
    ;(q('stock-prep-confirmation-select') as HTMLButtonElement).click()
    await flush()
    expect(q('stock-prep-confirmation-confirm')).not.toBeNull()
    expect(container!.querySelector('h2, header')).toBeNull()
    for (const id of ['lead', 'other-page', 'admin', 'notes', 'start']) expect(q(`stock-prep-confirmation-${id}`), id).toBeNull()
    expect(container!.querySelector('.stock-prep-confirm__btn--solid')).toBeNull()
  })

  it('has at most one solid button at every step', async () => {
    const solid = (): string[] => [...container!.querySelectorAll('.stock-prep-confirm__btn--solid')].map((node) => node.textContent!.trim())
    await mount(OPERATOR)
    expect(solid()).toEqual(['查看'])
    await show()
    expect(solid()).toEqual([])
    ;(q('stock-prep-confirmation-select') as HTMLButtonElement).click()
    await flush()
    expect(solid()).toEqual(['就这么定'])
    app!.unmount()
    // Nothing was ever decided here, so an ordinary sync works and stays the main button.
    serve([])
    await mount(PULLER)
    await show()
    expect(solid()).toEqual(['再同步一次'])
    app!.unmount()
    await mount(OPERATOR)
    await show()
    expect(solid()).toEqual([])
    expect(text('stock-prep-confirmation-empty')).toContain('请拉取人员再同步一次')
  })

  it('counts only undecided rows as waiting, and says what the saved choices lead to once all are decided', async () => {
    serve([row('d1', 'pending'), row('d2', 'confirmed', 'keep_multiple_rows')])
    await mount(OPERATOR)
    await show()
    expect(text('stock-prep-confirmation-counts')).toContain('等您处理: 1')
    expect(q('stock-prep-confirmation-counts-elsewhere')).toBeNull()
    expect(text('stock-prep-confirmation-counts')).toContain('全部: 2')
    expect(q('stock-prep-confirmation-settled')).toBeNull()
    app!.unmount()
    serve([row('d2', 'confirmed', 'keep_multiple_rows')])
    await mount(OPERATOR)
    await show()
    expect(text('stock-prep-confirmation-counts')).toContain('等您处理: 0')
    expect(text('stock-prep-confirmation-settled')).toBe('没有等您定的行了。选了「几条都留着」的，由拉取人员再同步一次，看过要写几行并确认后写进项目表；项目里有一条选了别的办法，就都先不写。同步后仍没写进去，请联系管理员。')
    expect(q('stock-prep-confirmation-empty-resync')).toBeNull()

    const settled = async (permissions: string[], ...rows: Record<string, unknown>[]): Promise<string> => {
      app!.unmount()
      serve(rows)
      await mount(permissions)
      await show()
      return text('stock-prep-confirmation-settled')
    }
    for (const action of ['accept_current', 'manual_hold']) {
      const held = await settled(PULLER, row('d2', 'confirmed', 'keep_multiple_rows'), row('d3', 'confirmed', action))
      expect(held, action).toContain('有 1 条选了先不采用新数据。源系统里的冲突还没改掉的话，整个项目的新数据都先不写入，要等改好再同步；已经改好并同步过的，不用再管。')
      expect(held, action).toContain('选了「几条都留着」的，由拉取人员再同步一次，看过要写几行并确认后写进项目表；项目里有一条选了别的办法，就都先不写。同步后仍没写进去，请联系管理员。')
      expect(await settled(OPERATOR, row('d3', 'confirmed', action)), action).toContain('再请拉取人员同步')
    }
    // Only outdated rows: nothing was decided, so the ordinary sync is not talked down.
    expect(await settled(PULLER, row('d4', 'superseded', 'keep_multiple_rows'))).toBe('没有等您定的行了。需要最新数据时，可以再同步一次。')
    expect(await settled(OPERATOR, row('d4', 'superseded'))).toBe('没有等您定的行了。需要最新数据时，请拉取人员再同步一次。')
    expect(await settled(READER, row('d2', 'confirmed', 'keep_multiple_rows'))).toContain('没有等着定的行了。')
  })

  it('says how many of the waiting rows this page cannot decide', async () => {
    serve([row('d1', 'pending'), sourceRow('d2'), sourceRow('d3'), { ...sourceRow('d4'), status: 'confirmed' }])
    await mount(OPERATOR)
    await show()
    expect(text('stock-prep-confirmation-counts')).toContain('等您处理: 3（其中 2 条在这一页定不了，办法见各行）')
    expect(q('stock-prep-confirmation-all-unconfirmable-banner')).toBeNull()
  })

  it('a filtered list never claims that nothing is waiting', async () => {
    await mount(OPERATOR)
    await filterBy('confirmed')
    await show()
    expect(text('stock-prep-confirmation-counts')).toContain('筛选')
    expect(text('stock-prep-confirmation-counts')).not.toContain('等您处理')
    expect(q('stock-prep-confirmation-settled')).toBeNull()
    expect(q('stock-prep-confirmation-empty')).toBeNull()
    expect(text('stock-prep-confirmation-filter-empty')).toContain('改回「全部」')

    // The same with rows on screen: the pending one is filtered out, not gone.
    app!.unmount()
    serve([row('d1', 'pending'), row('d2', 'confirmed', 'keep_multiple_rows')])
    await mount(OPERATOR)
    await filterBy('confirmed')
    await show()
    expect(container!.querySelectorAll('[data-testid="stock-prep-confirmation-row"]')).toHaveLength(1)
    expect(q('stock-prep-confirmation-settled')).toBeNull()
  })

  it('describes the rows on screen by the filter they were read with, not by the one just picked', async () => {
    await mount(OPERATOR)
    await show()
    await filterBy('confirmed')
    expect(text('stock-prep-confirmation-counts')).toContain('等您处理: 1')
    expect(text('stock-prep-confirmation-counts')).not.toContain('筛选')
    await show()
    await filterBy('')
    expect(text('stock-prep-confirmation-counts')).toContain('按「已确认」筛选')
  })

  it('without a directory, a filtered empty list says both that it is filtered and that the project cannot be checked', async () => {
    await mount(READER)
    await filterBy('confirmed')
    await show()
    expect(text('stock-prep-confirmation-filter-empty')).toContain('改回「全部」')
    expect(text('stock-prep-confirmation-filter-empty')).toContain('项目清单读不到')
    expect(container!.textContent).not.toContain('当前没有待办')
  })

  it('a filter keeps the button when the last undecided row has been decided', async () => {
    serve([row('d2', 'confirmed', 'keep_multiple_rows')])
    await mount(PULLER)
    await filterBy('pending')
    await show()
    expect(q('stock-prep-confirmation-filter-empty')).toBeNull()
    expect(q('stock-prep-confirmation-empty')!.getAttribute('data-empty-state')).toBe('nothing_pending')
    expect(q('stock-prep-confirmation-empty-resync')).not.toBeNull()
    // The decided row is off screen, so the button may not be the main way out.
    expect(q('stock-prep-confirmation-empty-resync')!.className).not.toContain('--solid')
    expect(text('stock-prep-confirmation-empty-next')).toContain('就都先不写。同步后仍没写进去，请联系管理员。改回「全部」')
  })

  it('a filter keeps the reason when the project number is unknown', async () => {
    serve([])
    for (const status of ['pending', 'confirmed']) {
      app?.unmount()
      await mount(PULLER)
      await typeNumber('200000999')
      await filterBy(status)
      await show()
      expect(q('stock-prep-confirmation-empty')?.getAttribute('data-empty-state'), status).toBe('project_not_found')
      expect(text('stock-prep-confirmation-empty'), status).toContain('这个项目号在系统里查不到')
    }
  })

  it('a filter keeps the reason and the button when the ledger was never created', async () => {
    serve([], {}, { ledgerReady: false })
    await mount([...OPERATOR, 'stock-prep:admin'])
    await filterBy('confirmed')
    await show()
    expect(q('stock-prep-confirmation-empty')?.getAttribute('data-empty-state')).toBe('ledger_missing')
    expect(q('stock-prep-confirmation-empty-go-install')).not.toBeNull()
  })

  it('says, before saving, what each choice leads to and that it is final', async () => {
    await mount(PULLER)
    await show()
    ;(q('stock-prep-confirmation-select') as HTMLButtonElement).click()
    await flush()
    const choice = q('stock-prep-confirmation-form')!.querySelector('select') as HTMLSelectElement
    for (const action of ['keep_multiple_rows', 'accept_current', 'manual_hold']) {
      choice.value = action
      choice.dispatchEvent(new Event('change'))
      await nextTick()
      expect(text('stock-prep-confirmation-action-effect'), action)
        .toBe(action === 'keep_multiple_rows'
          ? '全部定完后再同步，拉取人员看过要写几行并确认，才会写进项目表。项目里有一条选了别的办法，就都先不写。同步后仍没写进去，请联系管理员。保存后不能改。'
          : '整个项目的新数据都先不写入，要等源系统的数据改了再同步。保存后不能改。')
      expect(text('stock-prep-confirmation-form'), action).not.toContain('不影响别人')
    }
    app!.unmount()
    await mount(OPERATOR)
    await show()
    ;(q('stock-prep-confirmation-select') as HTMLButtonElement).click()
    await flush()
    const floorChoice = q('stock-prep-confirmation-form')!.querySelector('select') as HTMLSelectElement
    floorChoice.value = 'manual_hold'
    floorChoice.dispatchEvent(new Event('change'))
    await nextTick()
    expect(text('stock-prep-confirmation-action-effect')).toContain('再请拉取人员同步')
  })

  it('the project list does not count pull holds as work for this page', async () => {
    serve([], { pendingDecisionCount: 5, openRefreshHoldCount: 3 })
    await mount(OPERATOR)
    expect(text('stock-prep-operator-project-pick')).toContain('等您处理: 2')
    expect(text('stock-prep-operator-project-pull-holds')).toBe('另有 3 项在「物料变更确认」')
  })

  it('lists projects by the work this page has for them, and keeps the hold-only ones apart', async () => {
    const projects = [
      { projectId: 'p1', projectNo: '200000001', projectName: '甲', pendingDecisionCount: 10, openRefreshHoldCount: 10 },
      { projectId: 'p2', projectNo: '200000002', projectName: '乙', pendingDecisionCount: 5, openRefreshHoldCount: 0 },
      { projectId: 'p3', projectNo: '200000003', projectName: '丙', pendingDecisionCount: 9, openRefreshHoldCount: 6 },
    ]
    serve([], {}, { projects })
    const picks = (): string[] => [...container!.querySelectorAll('.stock-prep-confirm__worklist-name')].map((node) => node.textContent!)
    const onNavigateStage = vi.fn()
    await mount(PULLER, { projectNo: '', onNavigateStage })
    expect(picks()).toEqual(['乙', '丙'])
    expect(text('stock-prep-operator-hold-only')).toContain('甲 · 10 项')
    ;(q('stock-prep-operator-hold-only-pick') as HTMLButtonElement).click()
    expect(onNavigateStage).toHaveBeenLastCalledWith('refresh-queue', '200000001')

    app!.unmount()
    await mount(OPERATOR, { projectNo: '' })
    expect(picks()).toEqual(['乙', '丙'])
    expect(q('stock-prep-operator-hold-only-pick')).toBeNull()
    expect(text('stock-prep-operator-hold-only')).toBe('另有 1 个项目在等拉取人员处理。')
  })

  it('never opens another project\'s pull holds than the one in the box', async () => {
    const onNavigateStage = vi.fn()
    const go = (): void => (q('stock-prep-confirmation-go-refresh') as HTMLButtonElement).click()
    await mount(PULLER, { onNavigateStage })
    await typeNumber('200000999')
    go()
    await nextTick()
    expect(onNavigateStage).not.toHaveBeenCalled()
    expect(text('stock-prep-confirmation-jump-refused')).toContain('项目清单里没有「200000999」，没有跳转')
    await typeNumber(PROJECT_NO)
    expect(q('stock-prep-confirmation-jump-refused')).toBeNull()
    go()
    expect(onNavigateStage).toHaveBeenLastCalledWith('refresh-queue', PROJECT_NO)

    // No directory to check against: the number still goes along, so the shell cannot fall back to its own.
    app!.unmount()
    resetStockPreparationOperatorHomeDirectoryThrottle()
    apiFetchMock.mockImplementation(async () => new Response(JSON.stringify({ ok: false, error: { code: 'OPERATOR_SCOPE_TENANT_REQUIRED' } }), { status: 403 }))
    await mount(PULLER, { onNavigateStage })
    await typeNumber('200000999')
    go()
    expect(onNavigateStage).toHaveBeenLastCalledWith('refresh-queue', '200000999')
  })

  it('a failed project directory does not turn 查看 into 刷新列表 before any list was read', async () => {
    const button = (): string => text('stock-prep-confirmation-queue-refresh')
    apiFetchMock.mockImplementation(async () => new Response(JSON.stringify({ ok: false, error: { code: 'INTERNAL' } }), { status: 500 }))
    await mount(OPERATOR)
    expect(q('stock-prep-confirmation-error')).not.toBeNull()
    expect(button()).toBe('查看')
    expect(text('stock-prep-confirmation-start')).toContain('点「查看」')
    await show()
    expect(button()).toBe('刷新列表')
    expect(q('stock-prep-confirmation-start')).toBeNull()
  })

  it('the longer notes stay on the page, closed', async () => {
    await mount(OPERATOR)
    const notes = q('stock-prep-confirmation-notes') as HTMLDetailsElement
    expect(notes.open).toBe(false)
    expect(notes.contains(q('stock-prep-confirmation-scope'))).toBe(true)
    expect(text('stock-prep-confirmation-scope')).toContain('列表本身不显示具体内容')
    expect(text('stock-prep-confirmation-notes-outcome')).toContain('再同步时，拉取人员看过要写几行并确认后才写')
    expect(text('stock-prep-confirmation-notes-outcome')).toContain('整个项目的新数据都先不写入')
    expect(notes.textContent).toContain('走后台拉取的项目，拿不准的行不会出现在这里')
  })

  // ---------------------------------------------------------------------------
  // One table per project, which is how customers run it. The server lists those projects only for
  // `includePullTargets=1`, and says `directoryReady: false` because no archive table was ever created.
  // ---------------------------------------------------------------------------

  const CONFLICT = 'P-CONFLICT'
  const CLEAR = 'P-CLEAR'
  let decisions: Record<string, Record<string, unknown>[]> = {}
  let refuseWith: string | null = null
  let unionReads = 0
  let directoryFails = false

  function pulled(projectNo: string, more: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      projectId: null, projectNo, projectName: null, projectStatus: null, lastSyncRunId: null,
      snapshotBatchCount: 0, openExceptionCount: 0, heldLineCount: 0, readyLineCount: 0,
      pendingDecisionCount: (decisions[projectNo] ?? []).filter((entry) => entry.status === 'pending').length,
      sources: ['pull_target'], lastChangedFromPlmAt: null, lastChangedFromPlmBounded: true, lastExportAt: null,
      archived: false, pulledRowCount: 0, missingComponentsCount: null, openRefreshHoldCount: 0, pendingReviewCount: 0, refreshBlocked: null,
      ...more,
    }
  }

  function serveProjectSheets(options: { top?: Record<string, unknown>; extra?: Record<string, unknown>[] } = {}): void {
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const target = new URL(String(url), 'http://x')
      const refuse = (status: number, code: string): Response => new Response(JSON.stringify({ ok: false, error: { code } }), { status })
      if (target.pathname.endsWith('/operator/projects')) {
        const top = { tenantId: 'default', directoryReady: false, ledgerReady: true }
        if (target.searchParams.get('includePullTargets') !== '1') return ok({ ...top, projectCount: 0, pendingProjectCount: 0, projects: [] })
        unionReads += 1
        if (directoryFails) return refuse(500, 'INTERNAL')
        const projects = [pulled(CONFLICT), pulled(CLEAR), ...(options.extra ?? [])]
        return ok({
          ...top, pullTargetReady: true, fillTarget: null, directoryMayBeIncomplete: false, pullTargetScanCapped: false,
          lastExportAtMayBeIncomplete: false, projectCount: projects.length,
          pendingProjectCount: projects.filter((entry) => Number(entry.pendingDecisionCount) > 0).length, projects, ...options.top,
        })
      }
      if (target.pathname.endsWith('/confirmation-decisions/confirm')) {
        if (refuseWith) return refuse(refuseWith.endsWith('NOT_FOUND') ? 404 : 409, refuseWith)
        const body = JSON.parse(String(init?.body)) as { decisionId: string; resolutionAction: string }
        for (const entry of Object.values(decisions).flat()) {
          if (entry.decisionId === body.decisionId) Object.assign(entry, { status: 'confirmed', resolutionAction: body.resolutionAction })
        }
        return ok({ status: 'confirmed' })
      }
      if (target.pathname.endsWith('/confirmation-decisions')) {
        const status = target.searchParams.get('status')
        const rows = (decisions[target.searchParams.get('projectNo') ?? ''] ?? []).filter((entry) => !status || entry.status === status).map((entry) => ({ ...entry }))
        const byStatus: Record<string, number> = {}
        for (const entry of rows) byStatus[String(entry.status)] = (byStatus[String(entry.status)] ?? 0) + 1
        return ok({ rowCount: rows.length, byStatus, byResolutionAction: {}, parkedCount: 0, rows })
      }
      return ok({})
    })
  }

  function startProjectSheets(): void {
    decisions = { [CONFLICT]: [row('d1', 'pending')] }
    refuseWith = null
    unionReads = 0
    directoryFails = false
    resetStockPreparationOperatorHomeDirectoryThrottle()
    serveProjectSheets()
  }

  async function decide(): Promise<void> {
    ;(q('stock-prep-confirmation-select') as HTMLButtonElement).click()
    await flush()
    q('stock-prep-confirmation-form')!.dispatchEvent(new Event('submit', { cancelable: true }))
    await flush()
  }

  it('one table per project: lists the waiting project with the count its own rows show', async () => {
    startProjectSheets()
    await mount(PULLER, { projectNo: '' })
    expect(container!.textContent).not.toContain('还没有任何项目')
    expect(container!.querySelectorAll('[data-testid="stock-prep-operator-project-pick"]')).toHaveLength(1)
    expect(text('stock-prep-operator-project-pick')).toBe(`${CONFLICT}等您处理: 1`)
    expect([...container!.querySelectorAll('datalist option')].map((node) => node.getAttribute('value'))).toEqual([CONFLICT, CLEAR])
    ;(q('stock-prep-operator-project-pick') as HTMLButtonElement).click()
    await flush()
    expect(text('stock-prep-confirmation-counts')).toContain('等您处理: 1')
    // The project list reads the same answer, and that is one request for both.
    const listed = await readStockPreparationOperatorHomeDirectory({ tenantId: 'default' })
    expect(listed.projects.find((entry) => entry.projectNo === CONFLICT)?.pendingDecisionCount).toBe(1)
    expect(listed.pendingProjectCount).toBe(1)
    expect(unionReads).toBe(1)
  })

  it('one table per project: a project with nothing waiting is not reported as an empty system', async () => {
    startProjectSheets()
    await mount(PULLER, { projectNo: CLEAR })
    await show()
    expect(q('stock-prep-confirmation-empty')!.getAttribute('data-empty-state')).toBe('nothing_pending')
    app!.unmount()
    // On the project page the host has read the project, and the plain directory does not know it.
    const before = unionReads
    await mount(PULLER, { projectNo: CLEAR, embedded: true })
    await show()
    expect(q('stock-prep-confirmation-empty')!.getAttribute('data-empty-state')).toBe('nothing_pending')
    expect(unionReads).toBe(before)
  })

  it('one table per project: an archived project is not work waiting here, as on the project list', async () => {
    startProjectSheets()
    serveProjectSheets({ extra: [pulled('P-OLD', { archived: true, pendingDecisionCount: 3 }), pulled('P-OLD-2', { archived: true, pendingDecisionCount: 1, openRefreshHoldCount: 1 })] })
    await mount(PULLER, { projectNo: '' })
    expect(container!.querySelectorAll('[data-testid="stock-prep-operator-project-pick"]')).toHaveLength(1)
    expect(q('stock-prep-operator-hold-only')).toBeNull()
  })

  it('one table per project: 去「物料变更确认」 opens a listed project and refuses only what a complete list lacks', async () => {
    startProjectSheets()
    const onNavigateStage = vi.fn()
    const go = async (): Promise<void> => {
      ;(q('stock-prep-confirmation-go-refresh') as HTMLButtonElement).click()
      await nextTick()
    }
    await mount(PULLER, { projectNo: CONFLICT, onNavigateStage })
    await typeNumber(` ${CLEAR} `)
    await go()
    expect(onNavigateStage).toHaveBeenLastCalledWith('refresh-queue', CLEAR)
    onNavigateStage.mockClear()
    await typeNumber('P-NEW')
    await go()
    expect(onNavigateStage).not.toHaveBeenCalled()
    expect(text('stock-prep-confirmation-jump-refused')).toBe('项目清单里没有「P-NEW」，没有跳转。请核对号码；刚拉取的项目，先点「刷新我的项目」再试。')
    // Pulled meanwhile: what the sentence advises works, and the sentence goes away.
    serveProjectSheets({ extra: [pulled('P-NEW')] })
    ;(q('stock-prep-operator-project-directory') as HTMLButtonElement).click()
    await flush()
    expect(q('stock-prep-confirmation-jump-refused')).toBeNull()
    await go()
    expect(onNavigateStage).toHaveBeenLastCalledWith('refresh-queue', 'P-NEW')

    for (const top of [{ pullTargetReady: false, projects: [], projectCount: 0 }, { directoryMayBeIncomplete: true }]) {
      app!.unmount()
      resetStockPreparationOperatorHomeDirectoryThrottle()
      serveProjectSheets({ top })
      await mount(PULLER, { projectNo: CONFLICT, onNavigateStage })
      await typeNumber('P-UNSEEN')
      await show()
      expect(q('stock-prep-confirmation-empty')!.getAttribute('data-empty-state')).toBe('directory_unavailable')
      await go()
      expect(onNavigateStage).toHaveBeenLastCalledWith('refresh-queue', 'P-UNSEEN')
    }
  })

  it('a saved decision takes the project off the waiting list at once, also within the shared five seconds', async () => {
    startProjectSheets()
    await mount(PULLER, { projectNo: CONFLICT })
    await show()
    await decide()
    expect(text('stock-prep-confirmation-counts')).toContain('等您处理: 0')
    expect(q('stock-prep-operator-project-worklist')).toBeNull()
    expect((await readStockPreparationOperatorHomeDirectory({ tenantId: 'default' })).pendingProjectCount).toBe(0)
    expect(unionReads).toBe(2)
  })

  it('a saved decision whose list cannot be read again leaves no old count and no "not saved" line', async () => {
    startProjectSheets()
    await mount(PULLER, { projectNo: CONFLICT })
    await show()
    directoryFails = true
    await decide()
    expect(decisions[CONFLICT][0].status).toBe('confirmed')
    expect(q('stock-prep-operator-project-worklist')).toBeNull()
    expect(q('stock-prep-confirmation-error')).toBeNull()
  })

  it('offers 我来定… on waiting rows only, and keeps what was decided readable', async () => {
    startProjectSheets()
    decisions[CONFLICT] = [row('d1', 'pending'), row('d2', 'confirmed', 'accept_current'), row('d3', 'superseded', 'keep_multiple_rows'), { ...sourceRow('d4'), status: 'superseded' }]
    await mount(PULLER, { projectNo: CONFLICT })
    await show()
    const cells = [...container!.querySelectorAll('[data-testid="stock-prep-confirmation-row"]')]
    expect(cells.map((node) => node.querySelector('[data-testid="stock-prep-confirmation-select"]') !== null)).toEqual([true, false, false, false])
    expect(cells.map((node) => node.querySelector('[data-testid="stock-prep-confirmation-value-entry"]') !== null)).toEqual([true, true, true, true])
    expect(cells[1].textContent).toContain('已确认')
    expect(cells[1].textContent).toContain('按现在这条算')
    expect(cells.slice(1).map((node) => node.querySelector('.stock-prep-confirm__act')!.textContent!.replace(/\s+/g, ''))).toEqual(Array(3).fill('看填过的内容不用再处理'))
  })

  it('closes the form when a refresh shows that its row has been decided', async () => {
    startProjectSheets()
    await mount(PULLER, { projectNo: CONFLICT })
    await show()
    ;(q('stock-prep-confirmation-select') as HTMLButtonElement).click()
    await flush()
    await show()
    expect(q('stock-prep-confirmation-form')).not.toBeNull()
    Object.assign(decisions[CONFLICT][0], { status: 'confirmed', resolutionAction: 'keep_multiple_rows' })
    await show()
    expect(q('stock-prep-confirmation-form')).toBeNull()
    // Nothing had been typed, so there is nothing to give back.
    expect(q('stock-prep-confirmation-unsaved')).toBeNull()
  })

  it('restores a filtered action and note and stops guarding them after save', async () => {
    startProjectSheets()
    const view = await mount(PULLER, { projectNo: CONFLICT })
    const select = async () => {
      q('stock-prep-confirmation-select')!.click()
      await nextTick()
    }
    const reopen = async () => {
      await filterBy('confirmed')
      await show()
      expect(q('stock-prep-confirmation-form')).toBeNull()
      await filterBy('')
      await show()
      await select()
    }
    await show()
    await select()
    const action = () => q('stock-prep-confirmation-action-select') as HTMLSelectElement
    action().value = 'manual_hold'
    action().dispatchEvent(new Event('change'))
    await reopen()
    expect(action().value).toBe('manual_hold')
    const note = () => q('stock-prep-confirmation-notes-input') as HTMLInputElement
    note().value = '先按样品做'
    note().dispatchEvent(new Event('input'))
    await reopen()
    expect(note().value).toBe('先按样品做')
    await save()
    expect(decisions[CONFLICT][0]).toMatchObject({ status: 'confirmed', resolutionAction: 'manual_hold' })
    expect(q('stock-prep-confirmation-unsaved')).toBeNull()
    expect(view.mayLeave()).toBe(true)
  })

  it('shows what was typed once more when its row stops waiting before it was saved', async () => {
    startProjectSheets()
    decisions[CONFLICT] = [row('d1', 'pending'), row('d2', 'pending')]
    await mount(PULLER, { projectNo: CONFLICT })
    await show()
    ;(q('stock-prep-confirmation-select') as HTMLButtonElement).click()
    await flush()
    for (const [id, value] of [['stock-prep-confirmation-value-input', '12'], ['stock-prep-confirmation-notes-input', '按图纸第二版']]) {
      const input = q(id) as HTMLInputElement
      input.value = value
      input.dispatchEvent(new Event('input'))
    }
    Object.assign(decisions[CONFLICT][0], { status: 'confirmed', resolutionAction: 'accept_current' })
    await show()
    expect(q('stock-prep-confirmation-form')).toBeNull()
    const unsaved = text('stock-prep-confirmation-unsaved')
    for (const part of [CONFLICT, '没有保存', 'd1', '12', '按图纸第二版']) expect(unsaved).toContain(part)
    expect(unsaved).not.toContain('附带的值')
    const marked = [...container!.querySelectorAll('[data-testid="stock-prep-confirmation-row"]')].map((node) => node.className.includes('is-selected'))
    expect(marked).toEqual([true, false])
    // It stays while the next row is opened, so the text can be used there, and goes when dismissed.
    ;(q('stock-prep-confirmation-select') as HTMLButtonElement).click()
    await flush()
    expect((q('stock-prep-confirmation-notes-input') as HTMLInputElement).value).toBe('')
    expect(q('stock-prep-confirmation-unsaved')).not.toBeNull()
    ;(q('stock-prep-confirmation-unsaved-dismiss') as HTMLButtonElement).click()
    await nextTick()
    expect(q('stock-prep-confirmation-unsaved')).toBeNull()
  })

  /** Holds back the answers of the chosen requests until they are released. */
  function holdAnswers(chosen: (target: URL) => boolean): () => void {
    const served = apiFetchMock.getMockImplementation()!
    let release!: () => void
    const held = new Promise<void>((resolve) => { release = resolve })
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => {
      const answer = await served(url, init)
      if (chosen(new URL(String(url), 'http://x'))) await held
      return answer
    })
    return release
  }
  const holdListOf = (projectNo: string): () => void => holdAnswers((target) =>
    target.pathname.endsWith('/confirmation-decisions') && target.searchParams.get('projectNo') === projectNo)
  const shownRows = (): string[] => [...container!.querySelectorAll('[data-testid="stock-prep-confirmation-row"] .stock-prep-confirm__ref')].map((node) => node.textContent!.trim())

  it('the rows of one project never stand under the number of another', async () => {
    startProjectSheets()
    decisions[CLEAR] = [row('d9', 'pending')]
    const release = holdListOf(CONFLICT)
    await mount(PULLER, { projectNo: CONFLICT })
    await show()
    await typeNumber(CLEAR)
    release()
    await flush()
    expect(shownRows()).toEqual([])
    expect(text('stock-prep-confirmation-start')).toContain('点「查看」')
    // The number is put back: the answer that came meanwhile is that project's.
    await typeNumber(CONFLICT)
    expect(shownRows()).toEqual(['d1'])
    ;(q('stock-prep-confirmation-select') as HTMLButtonElement).click()
    await flush()
    await typeNumber(CLEAR)
    expect(shownRows()).toEqual([])
    expect(q('stock-prep-confirmation-form')).toBeNull()
    await show()
    expect(shownRows()).toEqual(['d9'])
  })

  it('a late answer or failure for the number before never replaces the list on screen', async () => {
    for (const fails of [false, true]) {
      app?.unmount()
      startProjectSheets()
      decisions[CLEAR] = [row('d9', 'pending')]
      const served = apiFetchMock.getMockImplementation()!
      if (fails) {
        apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => new URL(String(url), 'http://x').searchParams.get('projectNo') === CONFLICT
          ? new Response(JSON.stringify({ ok: false, error: { code: 'INTERNAL' } }), { status: 500 })
          : served(url, init))
      }
      const release = holdListOf(CONFLICT)
      shellState.permissions = PULLER
      const projectNo = ref(CONFLICT)
      app = createApp({ render: () => h(StockPreparationConfirmationQueueView as Component, { scope: { tenantId: 'default' }, projectNo: projectNo.value, embedded: true }) })
      app.mount(container!)
      await flush()
      await show()
      projectNo.value = CLEAR
      await flush()
      expect(shownRows()).toEqual(['d9'])
      release()
      await flush()
      expect(shownRows(), String(fails)).toEqual(['d9'])
      expect(q('stock-prep-confirmation-error'), String(fails)).toBeNull()
    }
  })

  it('refuses the jump only on an answer that says it read every project, and not after a refresh failed', async () => {
    const onNavigateStage = vi.fn()
    const go = async (): Promise<void> => {
      ;(q('stock-prep-confirmation-go-refresh') as HTMLButtonElement).click()
      await nextTick()
    }
    startProjectSheets()
    // An older server answers without these two.
    serveProjectSheets({ top: { pullTargetReady: undefined, directoryMayBeIncomplete: undefined } })
    await mount(PULLER, { projectNo: CONFLICT, onNavigateStage })
    await typeNumber('P-NEW')
    await go()
    expect(onNavigateStage).toHaveBeenLastCalledWith('refresh-queue', 'P-NEW')

    app!.unmount()
    onNavigateStage.mockClear()
    startProjectSheets()
    await mount(PULLER, { projectNo: CONFLICT, onNavigateStage })
    await typeNumber('P-NEW')
    await go()
    expect(onNavigateStage).not.toHaveBeenCalled()
    expect(q('stock-prep-confirmation-jump-refused')).not.toBeNull()
    directoryFails = true
    ;(q('stock-prep-operator-project-directory') as HTMLButtonElement).click()
    await flush()
    expect(q('stock-prep-confirmation-jump-refused'), 'what was said on the older list does not stay').toBeNull()
    await go()
    expect(onNavigateStage).toHaveBeenLastCalledWith('refresh-queue', 'P-NEW')

    // The same when the server no longer lists projects for this account, which is not reported as an error.
    app!.unmount()
    onNavigateStage.mockClear()
    startProjectSheets()
    await mount(PULLER, { projectNo: CONFLICT, onNavigateStage })
    const served = apiFetchMock.getMockImplementation()!
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => String(url).includes('/operator/projects')
      ? new Response(JSON.stringify({ ok: false, error: { code: 'OPERATOR_SCOPE_DIRECTORY_UNAVAILABLE' } }), { status: 409 })
      : served(url, init))
    ;(q('stock-prep-operator-project-directory') as HTMLButtonElement).click()
    await flush()
    await typeNumber('P-NEW')
    await go()
    expect(onNavigateStage).toHaveBeenLastCalledWith('refresh-queue', 'P-NEW')
  })

  it('a row that somebody else decided meanwhile: says so, reloads and shows their decision', async () => {
    startProjectSheets()
    await mount(PULLER, { projectNo: CONFLICT })
    await filterBy('pending')
    await show()
    Object.assign(decisions[CONFLICT][0], { status: 'confirmed', resolutionAction: 'keep_multiple_rows' })
    refuseWith = 'CONFIRMATION_DECISION_NOT_PENDING'
    await decide()
    const error = text('stock-prep-confirmation-error')
    expect(error).toContain('这一行已经定过了')
    expect(error).toContain('您这次选的没有保存')
    expect(error).not.toContain('再点一次')
    expect(error).toContain('CONFIRMATION_DECISION_NOT_PENDING')
    expect(q('stock-prep-confirmation-form')).toBeNull()
    const shown = container!.querySelector('[data-testid="stock-prep-confirmation-row"]')!
    expect(shown.className).toContain('is-selected')
    expect(shown.textContent).toContain('已确认')
    expect(shown.textContent).toContain('几条都留着')
    expect(text('stock-prep-confirmation-counts')).toContain('等您处理: 0')
    expect(q('stock-prep-operator-project-worklist')).toBeNull()
  })

  it('the other two answers for a row that changed have their own text, and reload as well', async () => {
    for (const [code, sentence] of [
      ['CONFIRMATION_DECISION_REVISION_MISMATCH', '这一行的数据在您打开之后变了,您这次选的没有保存。'],
      ['CONFIRMATION_DECISION_NOT_FOUND', '系统里找不到这一行了。如果您刚才点的是保存,没有存进去。'],
    ]) {
      app?.unmount()
      startProjectSheets()
      await mount(PULLER, { projectNo: CONFLICT })
      await show()
      refuseWith = code
      if (code.endsWith('NOT_FOUND')) decisions[CONFLICT] = []
      const reads = (): number => apiFetchMock.mock.calls.filter((call) => /confirmation-decisions\?/.test(String(call[0]))).length
      const before = reads()
      await decide()
      expect(text('stock-prep-confirmation-error'), code).toContain(sentence)
      expect(reads(), code).toBe(before + 1)
      expect(q('stock-prep-confirmation-form'), code).toBeNull()
    }
  })

  async function typeIntoForm(): Promise<void> {
    ;(q('stock-prep-confirmation-select') as HTMLButtonElement).click()
    await flush()
    for (const [id, value] of [['stock-prep-confirmation-value-input', '77'], ['stock-prep-confirmation-notes-input', '先按样品做']]) {
      const input = q(id) as HTMLInputElement
      input.value = value
      input.dispatchEvent(new Event('input'))
    }
  }
  async function save(): Promise<void> {
    q('stock-prep-confirmation-form')!.dispatchEvent(new Event('submit', { cancelable: true }))
    await flush()
  }

  it('a refused save keeps what was typed on the page, whatever changed on the row', async () => {
    for (const code of ['CONFIRMATION_DECISION_NOT_PENDING', 'CONFIRMATION_DECISION_REVISION_MISMATCH', 'CONFIRMATION_DECISION_NOT_FOUND']) {
      app?.unmount()
      startProjectSheets()
      await mount(PULLER, { projectNo: CONFLICT })
      await show()
      await typeIntoForm()
      refuseWith = code
      await save()
      expect(q('stock-prep-confirmation-form'), code).toBeNull()
      for (const part of [CONFLICT, 'd1', '77', '先按样品做', '没有保存']) expect(text('stock-prep-confirmation-unsaved'), code).toContain(part)
    }
  })

  it('when the list cannot be read again after a save, no old row can be decided and the page says what became of the save', async () => {
    for (const [refusal, sentence] of [[null, '这一条已经保存好了'], ['CONFIRMATION_DECISION_NOT_PENDING', '这一行已经定过了']] as const) {
      app?.unmount()
      startProjectSheets()
      decisions[CONFLICT] = [row('d1', 'pending'), row('d2', 'pending')]
      await mount(PULLER, { projectNo: CONFLICT })
      await show()
      refuseWith = refusal
      const served = apiFetchMock.getMockImplementation()!
      apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => /confirmation-decisions\?/.test(String(url))
        ? new Response(JSON.stringify({ ok: false, error: { code: 'INTERNAL' } }), { status: 500 })
        : served(url, init))
      await decide()
      expect(text('stock-prep-confirmation-error'), sentence).toContain(sentence)
      expect(text('stock-prep-confirmation-error'), sentence).toContain('刷新列表')
      expect(q('stock-prep-confirmation-select'), sentence).toBeNull()

      apiFetchMock.mockImplementation(served)
      await show()
      expect(shownRows(), 'the next read shows the rows again').toHaveLength(2)
      expect(q('stock-prep-confirmation-error'), sentence).toBeNull()
    }
  })

  it('the answer to a save belongs to its own project and row', async () => {
    startProjectSheets()
    decisions[CONFLICT] = [row('d1', 'pending'), row('d2', 'pending')]
    decisions[CLEAR] = [row('d9', 'pending')]
    await mount(PULLER, { projectNo: CONFLICT })
    await show()
    await typeIntoForm()
    refuseWith = 'CONFIRMATION_DECISION_NOT_PENDING'
    const release = holdAnswers((target) => target.pathname.endsWith('/confirm'))
    await save()
    await typeNumber(CLEAR)
    release()
    await flush()
    expect(q('stock-prep-confirmation-error'), 'not under another number').toBeNull()
    expect(text('stock-prep-confirmation-unsaved'), 'but the typed text is not lost').toContain(CONFLICT)
    await typeNumber(CONFLICT)
    expect(text('stock-prep-confirmation-error')).toContain('这一行已经定过了')
    expect(q('stock-prep-confirmation-select'), 'the rows from before the save are not offered').toBeNull()

    // Opening another row ends what was said about the one before.
    await show()
    refuseWith = 'CONFIRMATION_DECISION_NOT_PENDING'
    await decide()
    expect(q('stock-prep-confirmation-error')).not.toBeNull()
    ;[...container!.querySelectorAll<HTMLButtonElement>('[data-testid="stock-prep-confirmation-select"]')].at(-1)!.click()
    await flush()
    expect(q('stock-prep-confirmation-error')).toBeNull()
  })

  it('values read for a row of one project never appear under another number', async () => {
    startProjectSheets()
    decisions[CLEAR] = [row('d9', 'pending')]
    const served = apiFetchMock.getMockImplementation()!
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => String(url).includes('/value-entry')
      ? ok({ decisionId: 'd1', valueEntry: { resolvedValue: '2', resolvedAuxValue: null, notes: null } })
      : served(url, init))
    const release = holdAnswers((target) => target.pathname.endsWith('/value-entry'))
    shellState.permissions = PULLER
    const projectNo = ref(CONFLICT)
    app = createApp({ render: () => h(StockPreparationConfirmationQueueView as Component, { scope: { tenantId: 'default' }, projectNo: projectNo.value, embedded: true }) })
    app.mount(container!)
    await flush()
    await show()
    ;(q('stock-prep-confirmation-value-entry') as HTMLButtonElement).click()
    await flush()
    projectNo.value = CLEAR
    await flush()
    expect(shownRows()).toEqual(['d9'])
    release()
    await flush()
    expect(q('stock-prep-confirmation-value-entry-pane')).toBeNull()
  })

  it('never says who filled something in, because the answer does not', async () => {
    startProjectSheets()
    const served = apiFetchMock.getMockImplementation()!
    apiFetchMock.mockImplementation(async (url: string, init?: RequestInit) => String(url).includes('/value-entry')
      ? ok({ decisionId: 'd1', valueEntry: { resolvedValue: '2', resolvedAuxValue: null, notes: null } })
      : served(url, init))
    for (const [locale, mine] of [['zh-CN', /您|我/], ['en-US', /\b(you|your|I)\b/i]] as const) {
      app?.unmount()
      shellState.locale = locale
      await mount(PULLER, { projectNo: CONFLICT })
      await show()
      expect(text('stock-prep-confirmation-value-entry')).not.toMatch(mine)
      ;(q('stock-prep-confirmation-value-entry') as HTMLButtonElement).click()
      await flush()
      expect(text('stock-prep-confirmation-value-entry-value')).toBe('2')
      expect(text('stock-prep-confirmation-value-entry-pane')).not.toMatch(mine)
    }
  })
})

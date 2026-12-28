import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App, type Component } from 'vue'
import { createMemoryHistory, createRouter } from 'vue-router'
import { ElButton, ElIcon } from 'element-plus'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import StockPreparationProjectBoardView from '../src/components/integration/stockPreparation/StockPreparationProjectBoardView.vue'
import StockPreparationWorkspace from '../src/components/integration/stockPreparation/StockPreparationWorkspace.vue'
import type { StockPreparationOperatorProject } from '../src/services/integration/stockPreparation/confirmationQueue'
import { resetStockPreparationOperatorHomeDirectoryThrottle } from '../src/services/integration/stockPreparation/operatorHomeDirectory'

const mocks = vi.hoisted(() => ({
  permissions: [] as string[],
  apiFetch: vi.fn<[path: string, init?: RequestInit], Promise<Response>>(),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getAccessSnapshot: () => ({ isAdmin: false, roles: [], permissions: mocks.permissions }),
    hasPermission: (code: string) => mocks.permissions.includes(code),
  }),
}))

vi.mock('../src/utils/api', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/utils/api')>(),
  apiFetch: mocks.apiFetch,
}))

const pullOnly = 'SYN-PULL-01'
const mixed = 'SYN-MIXED-02'
const operate = ['stock-prep:read', 'stock-prep:operate']
const pull = [...operate, 'stock-prep:pull']
const scope = { tenantId: 'default', workspaceId: null }
const prefix = '/api/integration/stock-preparation'
const pullButton = '[data-testid="stock-prep-operator-home-pull-action"]'
const cardAction = '[data-testid="stock-prep-operator-home-card-action"]'
const cardOpen = '[data-testid="stock-prep-operator-home-card-open"]'

function directoryRow(projectNo: string, pendingDecisionCount: number): StockPreparationOperatorProject {
  return {
    projectNo, projectId: null, projectName: null, projectStatus: 'active', lastSyncRunId: null,
    snapshotBatchCount: 0, openExceptionCount: 0, heldLineCount: 0, readyLineCount: 0,
    archived: false, sources: ['pull_target'], pulledRowCount: 8, missingComponentsCount: 0,
    refreshBlocked: 'pending_confirmation', openRefreshHoldCount: 2, pendingReviewCount: 0,
    pendingDecisionCount,
  }
}

const projects = [directoryRow(pullOnly, 2), directoryRow(mixed, 5)]

function ok(data: unknown): Response {
  return new Response(JSON.stringify({ ok: true, data }))
}

function directory(rows: StockPreparationOperatorProject[]): Response {
  return ok({
    tenantId: scope.tenantId, directoryReady: true, ledgerReady: true,
    projectCount: rows.length, pendingProjectCount: rows.length, projects: rows,
  })
}

function answerRequest(path: string): Response {
  const endpoint = path.split('?')[0]
  if (endpoint === prefix + '/operator/projects') return directory(projects)
  if (endpoint === prefix + '/project-targets') return ok({ items: [] })
  for (const project of projects) {
    const base = prefix + '/projects/' + project.projectNo
    if (endpoint === base + '/board') {
      return ok({ ...project, tenantId: 'default', directoryReady: true, ledgerReady: true, pullTargetReady: true, activePulledRowCount: 8 })
    }
    if (endpoint === base + '/refresh/holds') {
      return ok({
        refresh: { readable: true, status: 'pending_confirmation', governed: 'pilot', pilot: true, counts: { pendingConfirm: 2, pendingReviews: 0 } },
        page: {
          holds: ['a', 'b'].map(id => ({
            id: project.projectNo + '-' + id, kind: 'continuation_candidate', status: 'open',
            confirmable: false, notConfirmableReason: 'specialist_repair', runbookOnly: true, fingerprint: id.repeat(64),
            candidates: [], verification: null, contentChanges: [], pairPage: null,
          })),
          next: null, limit: 20, pairLimit: 20,
        },
        readReceipt: null,
      })
    }
  }
  if (endpoint === prefix + '/handoff') return ok({ configured: false })
  if (endpoint === prefix + '/confirmation-decisions') {
    const projectNo = new URLSearchParams(path.split('?')[1]).get('projectNo')
    const rows = projectNo === mixed ? [1, 2, 3].map(index => ({
      decisionId: 'SYN-DECISION-' + index, conflictType: 'missing_component', status: 'pending',
      resolutionAction: null, inputFingerprint: null, sourceRevisionPresent: true, confirmedByPresent: false,
      confirmedAtPresent: false, notesPresent: false, resolvedValuePresent: false, resolvedAuxValuePresent: false,
    })) : []
    return ok({ rowCount: rows.length, parkedCount: 0, rows, byStatus: { pending: rows.length }, byResolutionAction: {} })
  }
  // Optional panels may probe their own features when a board opens.
  return new Response(null, { status: 404 })
}

let app: App | undefined
let root: HTMLDivElement

async function mount(component: Component, props: Record<string, unknown> = {}, path = '/stock-prep') {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/stock-prep', component: StockPreparationWorkspace }],
  })
  await router.push(path)
  await router.isReady()
  app = createApp(component, props)
  app.use(router)
  app.component('ElButton', ElButton)
  app.component('ElIcon', ElIcon)
  app.mount(root)
  return router
}

async function card(projectNo: string): Promise<HTMLElement> {
  const selector = `[data-testid="stock-prep-operator-home-card"][data-project-no="${projectNo}"]`
  return vi.waitFor(() => {
    const element = root.querySelector<HTMLElement>(selector)
    expect(element).not.toBeNull()
    return element!
  })
}

function click(host: HTMLElement, selector: string) {
  const button = host.querySelector<HTMLButtonElement>(selector)
  expect(button, selector).not.toBeNull()
  expect(button!.disabled).toBe(false)
  button!.click()
}

function activePanel() {
  return root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')
}

function requestedPaths(): string[] {
  return mocks.apiFetch.mock.calls.map(([url]) => url.split('?')[0])
}

describe('operator home project-card navigation', () => {
  beforeEach(() => {
    root = document.createElement('div')
    document.body.appendChild(root)
    localStorage.clear()
    resetStockPreparationOperatorHomeDirectoryThrottle()
    mocks.permissions = [...pull]
    mocks.apiFetch.mockReset().mockImplementation(async path => answerRequest(path))
    vi.stubGlobal('fetch', vi.fn(() => { throw new Error('Unexpected network request') }))
  })

  afterEach(() => {
    app?.unmount()
    app = undefined
    root.remove()
    localStorage.clear()
    resetStockPreparationOperatorHomeDirectoryThrottle()
    const writes = mocks.apiFetch.mock.calls.filter(([, init]) => (init?.method ?? 'GET').toUpperCase() !== 'GET')
    try {
      expect(writes).toEqual([])
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('emits the exact pull destination synchronously from the board, without opening or reading a board first', async () => {
    const navigate = vi.fn()
    const select = vi.fn()
    await mount(StockPreparationProjectBoardView, { scope, onNavigateStage: navigate, onSelectProjectNo: select })
    const clicked = await card(mixed)
    const readsBeforeClick = requestedPaths()
    click(clicked, pullButton)
    expect(navigate.mock.calls).toEqual([['refresh-queue', mixed]])
    expect(select).not.toHaveBeenCalled()
    await nextTick()
    expect(requestedPaths()).toEqual(readsBeforeClick)
  })

  it('draws no card before the list with its fill state has answered', async () => {
    let answerTargets!: () => void
    const counted = new Promise<void>((resolve) => { answerTargets = resolve })
    const pulled = { ...directoryRow(pullOnly, 0), refreshBlocked: null, openRefreshHoldCount: 0 }
    mocks.apiFetch.mockImplementation(async path => {
      const endpoint = path.split('?')[0]
      if (endpoint === prefix + '/operator/projects') return directory([pulled])
      if (endpoint !== prefix + '/project-targets') return answerRequest(path)
      await counted
      return ok({
        limit: 200,
        items: [{ projectNo: pullOnly, status: 'active', sheetId: 'sheet_syn_1', rowCount: 8, activeRowCount: 8, countsBounded: false, procurementOpenCount: 8, warehouseOpenCount: 8 }],
      })
    })
    await mount(StockPreparationProjectBoardView, { scope })
    await vi.waitFor(() => expect(requestedPaths()).toContain(prefix + '/operator/projects'))
    for (let turn = 0; turn < 8; turn += 1) { await new Promise(resolve => setTimeout(resolve, 0)); await nextTick() }
    expect(root.querySelector('[data-testid="stock-prep-operator-home-card"]')).toBeNull()
    expect(root.textContent).not.toContain('Ready to export')
    answerTargets()
    expect((await card(pullOnly)).textContent).toContain('To fill')
  })

  it('stops waiting for a list that takes too long, and calls no project ready before it has come', async () => {
    let answerTargets!: () => void
    const counted = new Promise<void>((resolve) => { answerTargets = resolve })
    const pulled = { ...directoryRow(pullOnly, 0), refreshBlocked: null, openRefreshHoldCount: 0 }
    const later = globalThis.setTimeout
    const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((run: () => void, ms?: number) => later(run, ms === 5000 ? 1 : ms)) as typeof setTimeout)
    let waitingSince: boolean | null = null
    mocks.apiFetch.mockImplementation(async path => {
      const endpoint = path.split('?')[0]
      if (endpoint === prefix + '/operator/projects') {
        waitingSince ??= timers.mock.calls.some(([, ms]) => ms === 5000)
        return directory([pulled])
      }
      if (endpoint !== prefix + '/project-targets') return answerRequest(path)
      await counted
      return ok({
        limit: 200,
        items: [{ projectNo: pullOnly, status: 'active', sheetId: 'sheet_syn_1', rowCount: 8, activeRowCount: 8, countsBounded: false, procurementOpenCount: 0, warehouseOpenCount: 0 }],
      })
    })
    try {
      await mount(StockPreparationProjectBoardView, { scope })
      expect(waitingSince, 'the wait starts with the list, not after the directory').toBe(true)
      expect((await card(pullOnly)).textContent).toContain('Progress not visible')
      expect((await card(pullOnly)).textContent).not.toContain('Ready to export')
      answerTargets()
      await vi.waitFor(async () => expect((await card(pullOnly)).textContent).toContain('Ready to export'))
    } finally { timers.mockRestore() }
  })

  it('rechecks the current permission if a pull button was rendered before the grant changed', async () => {
    const navigate = vi.fn()
    const select = vi.fn()
    await mount(StockPreparationProjectBoardView, { scope, onNavigateStage: navigate, onSelectProjectNo: select })
    const clicked = await card(pullOnly)
    const readsBeforeClick = requestedPaths()
    mocks.permissions = [...operate]
    click(clicked, pullButton)
    await nextTick()
    expect(navigate).not.toHaveBeenCalled()
    expect(select).not.toHaveBeenCalled()
    expect(requestedPaths()).toEqual(readsBeforeClick)
  })

  it('discards the previous user’s project card on a session switch even if both users may open the pull queue', async () => {
    localStorage.setItem('auth_token', 'synthetic-session-A')
    const navigate = vi.fn()
    await mount(StockPreparationProjectBoardView, { scope, onNavigateStage: navigate })
    const outgoing = await card(pullOnly)
    const incomingProject = 'SYN-INCOMING-03'
    mocks.apiFetch.mockImplementation(async path => path.split('?')[0] === prefix + '/operator/projects'
      ? directory([directoryRow(incomingProject, 2)])
      : answerRequest(path))
    // Another tab switched accounts before the already-painted button received its click.
    localStorage.setItem('auth_token', 'synthetic-session-B')
    click(outgoing, pullButton)
    const incoming = await card(incomingProject)
    expect(navigate).not.toHaveBeenCalled()
    expect(root.contains(outgoing)).toBe(false)
    click(incoming, pullButton)
    expect(navigate.mock.calls).toEqual([['refresh-queue', incomingProject]])
  })

  it('opens the selected project’s pull queue, switches projects, and keeps the mixed card’s ledger action independent', async () => {
    const router = await mount(StockPreparationWorkspace)
    for (const projectNo of [pullOnly, mixed]) {
      const clicked = await card(projectNo)
      expect(activePanel()).toBe('home')
      expect(clicked.querySelector(cardOpen)).not.toBeNull()
      expect(Boolean(clicked.querySelector(cardAction))).toBe(projectNo === mixed)
      click(clicked, pullButton)
      await vi.waitFor(() => {
        expect(activePanel()).toBe('refresh-queue')
        expect(router.currentRoute.value.query.projectNo).toBe(projectNo)
        expect(root.querySelector('[data-testid="stock-prep-refresh-project"]')?.textContent).toBe(projectNo)
        expect(root.querySelectorAll('[data-testid="stock-prep-refresh-hold"]')).toHaveLength(2)
      })
      click(root, '[data-testid="stock-prep-tab-home"]')
    }
    const clicked = await card(mixed)
    expect(requestedPaths().filter(path => path.endsWith('/refresh/holds'))).toEqual(
      [pullOnly, mixed].map(projectNo => `${prefix}/projects/${projectNo}/refresh/holds`),
    )
    expect(requestedPaths().filter(path => /\/(board|handoff|confirmation-decisions)$/.test(path))).toEqual([])
    click(clicked, cardAction)
    await vi.waitFor(() => {
      expect(activePanel()).toBe('confirmation-queue')
      expect(root.querySelector<HTMLInputElement>('[data-testid="stock-prep-confirmation-project-input"]')?.value).toBe(mixed)
      expect(router.currentRoute.value.query.projectNo).toBe(mixed)
    })
    expect(requestedPaths().filter(path => /\/(board|handoff)$/.test(path))).toEqual([])
    click(root, '[data-testid="stock-prep-confirmation-queue-refresh"]')
    await vi.waitFor(() => expect(root.querySelectorAll('[data-testid="stock-prep-confirmation-row"]')).toHaveLength(3))
  })

  it('closes the workspace when a late queue response detects a silent session change', async () => {
    let release!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    mocks.apiFetch.mockImplementation(async path => {
      if (path.split('?')[0].endsWith('/refresh/holds')) await gate
      return answerRequest(path)
    })
    const router = await mount(StockPreparationWorkspace)
    click(await card(mixed), pullButton)
    await vi.waitFor(() => {
      expect(requestedPaths()).toContain(prefix + '/projects/' + mixed + '/refresh/holds')
      expect(router.currentRoute.value.query.projectNo).toBe(mixed)
    })
    const initial = requestedPaths()
    localStorage.setItem('auth_token', 'synthetic-silent-switch')
    release()
    await vi.waitFor(() => {
      expect(root.querySelector('[data-testid="stock-prep-session-expired"]')).not.toBeNull()
      expect(root.textContent).not.toContain(mixed)
      expect(router.currentRoute.value.query.projectNo).toBeUndefined()
    })
    expect(requestedPaths()).toEqual(initial)
  })

  it.each(['cross-tab storage event', 'same-tab session notification'])('clears a loaded pull queue after a %s without issuing requests as the incoming user', async signal => {
    localStorage.setItem('auth_token', 'synthetic-session-A')
    const router = await mount(StockPreparationWorkspace)
    click(await card(mixed), pullButton)
    const hold = '[data-testid="stock-prep-refresh-hold"]'
    const project = '[data-testid="stock-prep-refresh-project"]'
    const count = '[data-testid="stock-prep-rail-count-refresh-queue"]'
    await vi.waitFor(() => {
      expect(root.querySelectorAll(hold)).toHaveLength(2)
      expect(root.querySelector(project)?.textContent).toBe(mixed)
      expect(root.querySelector(count)?.textContent?.trim()).toBe('2')
      expect(router.currentRoute.value.query.projectNo).toBe(mixed)
    })
    const readsBeforeSwitch = requestedPaths()
    // The incoming user also has PULL, so the tier alone cannot protect the old project's data.
    if (signal === 'same-tab session notification') notifyAuthPrincipalChange()
    localStorage.setItem('auth_token', 'synthetic-session-B')
    if (signal === 'cross-tab storage event') {
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token', oldValue: 'synthetic-session-A', newValue: 'synthetic-session-B' }))
    }
    await vi.waitFor(() => {
      expect(root.querySelector(hold)).toBeNull()
      expect(root.querySelector(project)).toBeNull()
      expect(root.querySelector(count)).toBeNull()
      expect(root.textContent).not.toContain(mixed)
      expect(router.currentRoute.value.query.projectNo).toBeUndefined()
    })
    expect(requestedPaths()).toEqual(readsBeforeSwitch)
  })

  it.each([
    ['operator', operate],
    ['operator with legacy integration write', [...operate, 'integration:write']],
  ] as const)('keeps the pull queue closed to the %s, including a stale tab link, and still opens the project', async (_actor, permissions) => {
    mocks.permissions = [...permissions]
    const router = await mount(StockPreparationWorkspace, {}, '/stock-prep?tab=refresh-queue')
    const clicked = await card(pullOnly)
    expect(activePanel()).toBe('home')
    expect(root.querySelector(pullButton)).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-tab-refresh-queue"]')).toBeNull()
    // With only pull holds outstanding, the primary action must never route this operator to the ledger.
    expect(clicked.querySelector(cardAction)).toBeNull()
    expect(clicked.querySelector(cardOpen)?.textContent).toContain('Sheet settings')
    click(clicked, cardOpen)
    await vi.waitFor(() => {
      expect(activePanel()).toBe('project-board')
      expect(router.currentRoute.value.query.projectNo).toBe(pullOnly)
      expect(root.querySelector('[data-testid="stock-prep-project-board-title"]')?.textContent).toContain(pullOnly)
    })
    expect(requestedPaths().filter(path => path.endsWith('/refresh/holds'))).toEqual([])
  })
})

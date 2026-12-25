import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'

// The address bar and 项目列表 say the same thing after Back, Forward, a link and the list's own controls.
// The real shell runs on a real vue-router: the filters used to be lost between its guard and `route`.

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

import StockPreparationWorkspace from '../src/components/integration/stockPreparation/StockPreparationWorkspace.vue'
import { resetStockPreparationOperatorHomeDirectoryThrottle } from '../src/services/integration/stockPreparation/operatorHomeDirectory'

const A = 'SYN-A'
const B = 'SYN-B'
const C = 'SYN-C'
const operator = ['stock-prep:read', 'stock-prep:operate']
const prefix = '/api/integration/stock-preparation'
const row = (projectNo: string, overrides: Record<string, unknown> = {}) => ({
  projectNo, projectId: null, projectName: null, projectStatus: 'active', lastSyncRunId: null,
  snapshotBatchCount: 0, openExceptionCount: 0, heldLineCount: 0, readyLineCount: 0,
  archived: false, sources: ['mvp'], pulledRowCount: 8, missingComponentsCount: 0,
  refreshBlocked: null, openRefreshHoldCount: 0, pendingReviewCount: 0, pendingDecisionCount: 0, ...overrides,
})
let projects: ReturnType<typeof row>[]
const allProjects = [
  row(A, { pendingDecisionCount: 2 }),
  row(B, { sources: ['pull_target'] }),
  row(C, { sources: ['mvp', 'pull_target'], refreshBlocked: 'pending_confirmation', openRefreshHoldCount: 2, pendingDecisionCount: 2 }),
]
const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }))
function answer(path: string): Response {
  const endpoint = path.split('?')[0]
  if (endpoint === prefix + '/operator/projects') {
    return ok({ tenantId: 'default', directoryReady: true, ledgerReady: true, projectCount: projects.length, pendingProjectCount: 2, projects })
  }
  const project = projects.find(({ projectNo }) => endpoint === `${prefix}/projects/${projectNo}/board`)
  if (project) return ok({ ...project, tenantId: 'default', directoryReady: true, ledgerReady: true, pullTargetReady: true, activePulledRowCount: 8 })
  if (endpoint === prefix + '/handoff') return ok({ configured: false })
  return new Response(null, { status: 404 })
}

let app: App | undefined
let root: HTMLDivElement
let router: Router

async function open(path: string): Promise<void> {
  router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/stock-prep', component: StockPreparationWorkspace }] })
  await router.push(path)
  app = createApp(RouterView)
  app.use(router)
  app.mount(root)
  await settle()
}
async function settle(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await nextTick()
    await new Promise(resolve => setTimeout(resolve, 0))
  }
}
async function go(move: () => unknown): Promise<void> {
  move()
  await settle()
}
const get = <T extends HTMLElement = HTMLElement>(id: string) => root.querySelector<T>(`[data-testid="${id}"]`)
const home = <T extends HTMLElement = HTMLElement>(id: string) => get<T>(`stock-prep-operator-home-${id}`)
const panel = () => get('stock-prep-panel')?.dataset.active
const url = () => router.currentRoute.value.fullPath
const reads = (suffix: string) => mocks.apiFetch.mock.calls.filter(([path]) => path.split('?')[0].endsWith(suffix)).length
function type(value: string): void {
  const input = home<HTMLInputElement>('search')!
  input.value = value
  input.dispatchEvent(new Event('input'))
}
/** Everything the URL can carry, as the reader sees it. */
const shown = () => ({
  search: home<HTMLInputElement>('search')?.value,
  status: root.querySelector<HTMLElement>('[data-testid="stock-prep-operator-home-filters"] [aria-pressed="true"]')?.dataset.testid?.replace('stock-prep-operator-home-filter-', ''),
  source: home<HTMLSelectElement>('source')?.value,
  details: home<HTMLInputElement>('show-details')?.checked,
  pull: home('pull-filter')?.getAttribute('aria-pressed'),
  summary: get('stock-prep-project-summary')?.dataset.projectNo,
  rows: [...root.querySelectorAll<HTMLElement>('[data-testid="stock-prep-operator-home-card"]')].map(card => card.dataset.projectNo),
})
const plain = { search: '', status: 'all', source: 'all', details: false, pull: 'false', summary: undefined, rows: expect.arrayContaining([A, B, C]) }

beforeEach(() => {
  root = document.createElement('div')
  document.body.appendChild(root)
  localStorage.clear()
  resetStockPreparationOperatorHomeDirectoryThrottle()
  projects = allProjects
  mocks.permissions = [...operator]
  mocks.apiFetch.mockReset().mockImplementation(async path => answer(path))
})
afterEach(() => {
  app?.unmount()
  app = undefined
  root.remove()
  localStorage.clear()
})

describe('项目列表 follows the address bar', () => {
  it('project page → top link → search → Back → Forward: the search is back in the URL and in the list', async () => {
    await open(`/stock-prep?projectNo=${A}`)
    expect(panel()).toBe('project-board')
    await go(() => router.push('/stock-prep'))
    expect(shown()).toEqual(plain)
    await go(() => type(B))
    expect(url()).toBe(`/stock-prep?tab=home&q=${B}`)

    await go(() => router.back())
    expect(url()).toBe(`/stock-prep?projectNo=${A}`)
    expect(panel()).toBe('project-board')
    await go(() => router.forward())
    expect(url()).toBe(`/stock-prep?tab=home&q=${B}`)
    expect(panel()).toBe('home')
    expect(shown()).toEqual({ ...plain, search: B, rows: [B] })
  })

  // An administrator's own landing page is not the list, so the link's `tab` has to count too.
  it.each([
    ['an operator', operator],
    ['a workbench administrator', [...operator, 'stock-prep:admin', 'integration:admin']],
  ])('a link from a project page to the filtered list keeps every filter for %s, with one summary read', async (_who, permissions) => {
    mocks.permissions = [...permissions]
    await open(`/stock-prep?projectNo=${B}`)
    expect(panel()).toBe('project-board')
    await go(() => router.push(`/stock-prep?tab=home&sel=${A}&status=pending_decision&source=mvp&detail=1&keep=context`))
    expect(panel()).toBe('home')
    expect(shown()).toMatchObject({ status: 'pending_decision', source: 'mvp', details: true, summary: A })
    expect(shown().rows).toEqual(expect.arrayContaining([A, C]))
    expect(shown().rows).not.toContain(B)
    expect(reads(`/projects/${A}/board`)).toBe(1)
    expect(url()).toBe(`/stock-prep?tab=home&sel=${A}&status=pending_decision&source=mvp&detail=1&keep=context`)
  })

  it('filtered list → top link clears every filter; a new search and Back show the first ones again', async () => {
    const first = `/stock-prep?tab=home&q=SYN&status=pending_decision&source=mvp&detail=1&sel=${A}`
    await open(first)
    const filtered = shown()
    expect(filtered).toMatchObject({ search: 'SYN', status: 'pending_decision', source: 'mvp', details: true, summary: A })
    const directoryReads = reads('/operator/projects')
    const replace = vi.spyOn(router, 'replace')

    await go(() => router.push('/stock-prep'))
    expect(url()).toBe('/stock-prep')
    expect(shown()).toEqual(plain)
    expect(replace, 'following the URL writes nothing back').not.toHaveBeenCalled()

    await go(() => type(B))
    expect(url()).toBe(`/stock-prep?tab=home&q=${B}`)
    expect(replace).toHaveBeenCalledTimes(1)
    await go(() => router.back())
    expect(url()).toBe(first)
    expect(shown()).toEqual(filtered)
    await go(() => router.forward())
    expect(shown()).toEqual({ ...plain, search: B, rows: [B] })
    expect(replace).toHaveBeenCalledTimes(1)
    expect(reads('/operator/projects'), 'the list is not read again').toBe(directoryReads)
  })

  it('keeps every keystroke while its own URL writes land, and adds no history entry', async () => {
    await open(`/stock-prep?projectNo=${A}`)
    await go(() => router.push('/stock-prep?keep=context'))
    const push = vi.spyOn(router, 'push')
    let text = ''
    for (const key of 'syn-b ') {
      text += key
      type(text)
      // Uneven gaps: some keystrokes arrive while the previous write is still on its way.
      for (let i = 0; i < text.length; i += 1) await Promise.resolve()
      expect(home<HTMLInputElement>('search')!.value).toBe(text)
    }
    await settle()
    expect(home<HTMLInputElement>('search')!.value).toBe('syn-b ')
    expect(router.currentRoute.value.query).toEqual({ keep: 'context', tab: 'home', q: 'syn-b' })
    expect(push).not.toHaveBeenCalled()
    await go(() => router.back())
    expect(url()).toBe(`/stock-prep?projectNo=${A}`)
  })

  it('`?pull=1` works on load, on Back and from a project page', async () => {
    await open('/stock-prep?pull=1&keep=context')
    const pulls = { ...plain, pull: 'true', rows: [C] }
    expect(shown()).toEqual(pulls)
    expect(url()).toBe('/stock-prep?pull=1&keep=context')
    await go(() => router.push('/stock-prep'))
    expect(shown()).toEqual(plain)
    await go(() => router.back())
    expect(shown()).toEqual(pulls)
    expect(url()).toBe('/stock-prep?pull=1&keep=context')
    await go(() => router.push(`/stock-prep?projectNo=${A}`))
    await go(() => router.push('/stock-prep?tab=home&pull=1'))
    expect(shown()).toEqual(pulls)
  })

  it('drops `pull=1` when no project has material changes, on load and on a link alike', async () => {
    projects = allProjects.slice(0, 2)
    const all = { ...plain, pull: undefined, rows: expect.arrayContaining([A, B]) }
    await open('/stock-prep?tab=home&pull=1')
    expect(shown()).toEqual(all)
    expect(url()).toBe('/stock-prep?tab=home')
    await go(() => router.push('/stock-prep?tab=home&pull=1&q=SYN'))
    expect(shown()).toEqual({ ...all, search: 'SYN' })
    expect(url()).toBe('/stock-prep?tab=home&q=SYN')
    // The link differs from the open list by nothing else.
    await go(() => router.push('/stock-prep?tab=home&pull=1&q=SYN'))
    expect(url()).toBe('/stock-prep?tab=home&q=SYN')
    // From a project page: the list was read a moment ago, and dropping the filter must not cancel the way there.
    await go(() => router.push(`/stock-prep?projectNo=${A}`))
    expect(panel()).toBe('project-board')
    await go(() => router.push('/stock-prep?tab=home&pull=1&q=SYN'))
    expect(panel()).toBe('home')
    expect(url()).toBe('/stock-prep?tab=home&q=SYN')
  })

  it('removed projects follow the URL too', async () => {
    await open('/stock-prep')
    await go(() => root.querySelector<HTMLElement>(`[data-testid="stock-prep-operator-home-card"][data-project-no="${B}"] [data-testid="stock-prep-operator-home-card-remove"]`)!.click())
    expect(shown().rows).not.toContain(B)
    await go(() => router.push('/stock-prep?tab=home&removed=1'))
    expect(shown().rows).toContain(B)
    expect(home<HTMLInputElement>('include-removed')!.checked).toBe(true)
    await go(() => router.back())
    expect(shown().rows).not.toContain(B)
  })
})

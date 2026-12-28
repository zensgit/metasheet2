import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'

// `?pull=1` and `?removed=1`: the address bar and 项目列表 say the same thing on load, on a link and on Back.
// The real shell runs on a real vue-router. The other filters are covered in StockPreparationWorkspace.spec.ts.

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

describe('项目列表 follows `pull` and `removed` in the address bar', () => {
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

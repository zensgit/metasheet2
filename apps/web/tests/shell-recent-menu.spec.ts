/**
 * The 最近 / Recent menu of the platform top bar, mounted in the real App.vue.
 *
 * The harness is the one shell-topbar-groups.spec.ts uses (`vue-router` replaced by `{ useRoute }`
 * alone, `useAuth` by a four-member stub). The person's id, however, is NOT stubbed: the menu reads
 * it from the session token in real browser storage, exactly as the app does, so switching the
 * token here is switching the person.
 *
 * What is pinned: where the menu is and on which bars; the empty state and the footer link; that
 * nothing is fetched before the first open and that base names and access are refreshed; that rows are
 * resolved from live data with every gate applied (a forbidden app, a deleted base, a page 更多 no
 * longer offers are not shown); that person B never sees person A's rows; and the width rule that
 * keeps the bar on one line (stylesheet contract, measured in Chromium).
 */
/* eslint-disable vue/one-component-per-file -- Tests mount isolated apps with local component stubs. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { computed, createApp, h, nextTick, ref, type App as VueApp, type Component } from 'vue'
import App from '../src/App.vue'
import { usePlatformApps, type PlatformAppSummary } from '../src/composables/usePlatformApps'
import { multitableClient } from '../src/multitable/api/client'
import { recordShellRecentBaseOpen, shellRecentStorageKey } from '../src/utils/shellRecentOpens'

type PluginNavItem = { id: string; label: string; path: string; order: number }

const shell = await vi.hoisted(async () => {
  const vue = await import('vue')
  return {
    route: vue.reactive({
      name: '',
      params: {} as Record<string, string>,
      query: {} as Record<string, string>,
      path: '/todo',
      fullPath: '/todo',
      meta: { requiresAuth: true } as Record<string, unknown>,
    }),
    capabilities: vue.reactive({
      loaded: true,
      isPlatformAdmin: false,
      canManageScope: false,
      canManagePermissions: false,
      delegableNamespaces: [] as string[],
    }),
    pluginNavItems: vue.ref([] as PluginNavItem[]),
    locale: vue.ref('zh-CN' as 'zh-CN' | 'en'),
    state: {
      features: new Set<string>(),
      permissions: new Set<string>(),
      token: 'session-token' as string | null,
      snapshot: {
        email: 'user@example.test',
        roles: [] as string[],
        permissions: [] as string[],
        isAdmin: false,
      } as Record<string, unknown>,
      attendanceFocused: false,
      plmFocused: false,
    },
    apiGet: vi.fn(),
    setLocale: vi.fn(),
    clearToken: vi.fn(),
    loadProductFeatures: vi.fn(async () => undefined),
  }
})

vi.mock('vue-router', () => ({
  useRoute: () => shell.route,
}))

vi.mock('../src/composables/usePlugins', () => ({
  usePlugins: () => ({
    navItems: shell.pluginNavItems,
    fetchPlugins: vi.fn().mockResolvedValue(undefined),
  }),
}))

vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({
    loadProductFeatures: shell.loadProductFeatures,
    isAttendanceFocused: () => shell.state.attendanceFocused,
    isPlmWorkbenchFocused: () => shell.state.plmFocused,
    hasFeature: (feature: string) => shell.state.features.has(feature),
    resolveHomePath: () => '/home',
  }),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: shell.locale,
    isZh: computed(() => shell.locale.value === 'zh-CN'),
    setLocale: shell.setLocale,
  }),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    clearToken: shell.clearToken,
    getAccessSnapshot: () => shell.state.snapshot,
    getToken: () => shell.state.token,
    hasPermission: (permission: string) => shell.state.permissions.has(permission),
  }),
}))

vi.mock('../src/composables/adminAccessCapabilities', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/composables/adminAccessCapabilities')>()
  return {
    ...actual,
    adminAccessCapabilitiesState: shell.capabilities,
    reconcileAdminAccessCapabilities: () => undefined,
  }
})

vi.mock('../src/approvals/useApprovalAdminCapability', () => ({
  useApprovalAdminCapability: () => ref('denied'),
}))

vi.mock('../src/approvals/components/ApprovalTodoBadge.vue', () => ({
  default: { name: 'ApprovalTodoBadge', render: () => h('span', { 'data-stub': 'approval-badge' }) },
}))
vi.mock('../src/tasks/TasksTodoBadge.vue', () => ({
  default: { name: 'TasksTodoBadge', render: () => h('span', { 'data-stub': 'tasks-badge' }) },
}))

// The catalog read is the only call the menu makes through this module.
vi.mock('../src/utils/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/api')>()
  return { ...actual, apiGet: shell.apiGet }
})

const b64url = (value: unknown): string => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const fakeJwt = (claims: Record<string, unknown>): string => `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(claims)}.sig`

const USER_A = 'user-a-001'
const USER_B = 'user-b-002'

function signInAs(userId: string | null): void {
  localStorage.removeItem('auth_token')
  if (userId) localStorage.setItem('auth_token', fakeJwt({ userId, email: `${userId}@example.test`, exp: 4102444800 }))
}

const PLUGINS: PluginNavItem[] = [
  { id: 'plugin-demo-quality:board', label: '质量看板', path: '/p/plugin-demo-quality/board', order: 10 },
  { id: 'plugin-demo-equipment:ledger', label: '设备台账', path: '/p/plugin-demo-equipment/ledger', order: 20 },
]

function app(overrides: Partial<PlatformAppSummary> & { id: string; displayName: string }): PlatformAppSummary {
  return {
    pluginId: `plugin-${overrides.id}`,
    pluginName: `plugin-${overrides.id}`,
    pluginStatus: 'active',
    runtimeModel: 'direct',
    boundedContext: { code: overrides.id },
    platformDependencies: [],
    navigation: [],
    permissions: [],
    featureFlags: [],
    objects: [],
    workflows: [],
    integrations: [],
    entryPath: `/apps/${overrides.id}`,
    instance: null,
    ...overrides,
  }
}

const CATALOG: PlatformAppSummary[] = [
  app({ id: 'demo-open', displayName: '示例应用', entryPath: '/p/plugin-demo-open/home' }),
  app({ id: 'demo-forbidden', displayName: '无权应用', permissions: ['demo-forbidden:read'] }),
  app({ id: 'demo-feature-off', displayName: '未开通应用', featureFlags: ['elearning'] }),
]

const BASES = [
  { id: 'base-1', name: '示例项目台账' },
  { id: 'base-2', name: '示例备料清单' },
]

const minutesAgo = (minutes: number): string => new Date(Date.now() - minutes * 60_000 - 1_000).toISOString()

/** Person A's stored list: ids only, newest first, as the app writes it. */
function seedPersonA(): void {
  localStorage.setItem(shellRecentStorageKey(USER_A), JSON.stringify([
    { kind: 'base', id: 'base-1', openedAt: minutesAgo(10), sheetId: 'sheet-1', viewId: 'view-1' },
    { kind: 'app', id: 'demo-forbidden', openedAt: minutesAgo(11) },
    { kind: 'page', id: 'plugin:plugin-demo-equipment/ledger', openedAt: minutesAgo(12) },
    { kind: 'app', id: 'demo-open', openedAt: minutesAgo(13) },
    { kind: 'base', id: 'base-deleted', openedAt: minutesAgo(14), sheetId: 'sheet-x', viewId: 'view-x' },
    { kind: 'page', id: 'plm', openedAt: minutesAgo(15) },
    { kind: 'app', id: 'demo-feature-off', openedAt: minutesAgo(16) },
    { kind: 'page', id: 'plugin:plugin-not-in-more/view', openedAt: minutesAgo(17) },
    { kind: 'page', id: 'data-factory', openedAt: minutesAgo(18) },
  ]))
}

let listBases: ReturnType<typeof vi.spyOn>
let mounted: VueApp<Element> | null = null
let container: HTMLDivElement | null = null

async function flush(cycles = 6): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function mountShell(): Promise<HTMLElement> {
  container = document.createElement('div')
  document.body.appendChild(container)
  mounted = createApp(App as Component)
  mounted.component('RouterView', { render: () => h('div') })
  mounted.component('RouterLink', {
    props: { to: { type: [String, Object], default: '' } },
    render() {
      return h('a', { href: this.$props.to }, this.$slots.default ? this.$slots.default() : [])
    },
  })
  mounted.mount(container)
  await flush()
  return container
}

function unmountShell(): void {
  if (mounted) mounted.unmount()
  if (container) container.remove()
  mounted = null
  container = null
}

function recentMenu(root: ParentNode): HTMLElement | null {
  return root.querySelector<HTMLElement>('[data-shell-nav-menu="recent"]')
}

function recentTrigger(root: ParentNode): HTMLButtonElement {
  return root.querySelector<HTMLButtonElement>('[data-shell-nav-menu-trigger="recent"]') as HTMLButtonElement
}

async function openRecent(root: ParentNode): Promise<void> {
  recentTrigger(root).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
  await flush()
}

async function closeRecent(): Promise<void> {
  document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  await flush()
}

function rows(root: ParentNode): Array<{ kind: string | null; id: string | null; href: string | null; name: string; type: string; time: string }> {
  return Array.from(recentMenu(root)?.querySelectorAll('.nav-recent__item') ?? []).map((row) => ({
    kind: row.getAttribute('data-recent-kind'),
    id: row.getAttribute('data-recent-id'),
    href: row.getAttribute('href'),
    name: (row.querySelector('.nav-recent__name')?.textContent ?? '').trim(),
    type: (row.querySelector('.nav-recent__type')?.textContent ?? '').trim(),
    time: (row.querySelector('.nav-recent__time')?.textContent ?? '').trim(),
  }))
}

function catalogReads(): number {
  return shell.apiGet.mock.calls.filter(([path]) => path === '/api/platform/apps').length
}

/** An ordinary member of staff on the platform bar, who may use PLM and the two plugins. */
function applyMember(): void {
  shell.state.features = new Set(['plm'])
  shell.pluginNavItems.value = PLUGINS
}

beforeEach(() => {
  localStorage.clear()
  shell.route.name = 'todo-center'
  shell.route.params = {}
  shell.route.query = {}
  shell.route.path = '/todo'
  shell.route.fullPath = '/todo'
  shell.route.meta = { requiresAuth: true }
  shell.locale.value = 'zh-CN'
  shell.state.features = new Set()
  shell.state.permissions = new Set()
  shell.state.token = 'session-token'
  shell.state.snapshot = { email: 'user@example.test', roles: [], permissions: [], isAdmin: false }
  shell.state.attendanceFocused = false
  shell.state.plmFocused = false
  shell.capabilities.loaded = true
  shell.capabilities.isPlatformAdmin = false
  shell.pluginNavItems.value = []
  usePlatformApps().apps.value = []
  shell.apiGet.mockImplementation(async (path: string) => {
    if (path === '/api/platform/apps') return { list: CATALOG }
    throw new Error(`unexpected read ${path}`)
  })
  listBases = vi.spyOn(multitableClient, 'listBases').mockImplementation(async () => ({ bases: BASES.map((base) => ({ ...base })) }) as never)
  signInAs(USER_A)
})

afterEach(() => {
  unmountShell()
  vi.restoreAllMocks()
  shell.apiGet.mockReset()
  localStorage.clear()
})

describe('最近: where it is', () => {
  it('places Recent after the empty assistant slot and before directory search and the account menu', async () => {
    const root = await mountShell()
    const actions = root.querySelector('.nav-actions') as HTMLElement
    const [slot, ...menus] = Array.from(actions.children)
    expect(slot?.matches('.nav-assistant-slot:empty')).toBe(true)
    expect(menus.map((child) => child.getAttribute('data-shell-nav-menu') ?? child.getAttribute('aria-label'))).toEqual(['recent', '通讯录', 'account'])
    expect(root.querySelector('.nav-links [data-shell-nav-menu="recent"]')).toBeNull()
    const trigger = recentTrigger(root)
    expect(trigger.getAttribute('aria-haspopup')).toBe('menu')
    // The word is in the trigger (visually hidden on a narrow bar), so it is its accessible name.
    expect(trigger.textContent?.trim()).toBe('最近')
    expect(trigger.querySelector('.nav-recent__icon')?.getAttribute('aria-hidden')).toBe('true')
  })

  it('is not on the attendance-focused or the PLM-focused bar', async () => {
    shell.state.attendanceFocused = true
    const attendance = await mountShell()
    expect(recentMenu(attendance)).toBeNull()
    expect(attendance.querySelector('[data-shell-nav-menu="account"]')).toBeTruthy()
    unmountShell()

    shell.state.attendanceFocused = false
    shell.state.plmFocused = true
    const plm = await mountShell()
    expect(recentMenu(plm)).toBeNull()
    expect(plm.querySelector('[data-shell-nav-menu="account"]')).toBeTruthy()
  })

  it('is not there signed out, nor on a public route', async () => {
    shell.state.token = null
    const signedOut = await mountShell()
    expect(recentMenu(signedOut)).toBeNull()
    unmountShell()

    shell.state.token = 'session-token'
    shell.route.meta = { requiresAuth: false }
    const publicRoute = await mountShell()
    expect(recentMenu(publicRoute)).toBeNull()
  })

  it('keeps its panel in the document while closed, and closes on a navigation', async () => {
    seedPersonA()
    applyMember()
    const root = await mountShell()
    expect(recentMenu(root)?.querySelector('[data-shell-nav-menu-panel]')).toBeTruthy()

    await openRecent(root)
    expect(recentTrigger(root).getAttribute('aria-expanded')).toBe('true')
    shell.route.path = '/plm'
    shell.route.fullPath = '/plm'
    await flush()
    expect(recentTrigger(root).getAttribute('aria-expanded')).toBe('false')
    expect(recentMenu(root)?.querySelector('[data-shell-nav-menu-panel]')).toBeTruthy()
  })
})

describe('最近: empty, and the way to everything else', () => {
  it('says where opened things will appear, and links 查看全部 to 我的应用', async () => {
    const root = await mountShell()
    await openRecent(root)
    expect(rows(root)).toEqual([])
    expect(root.querySelector('[data-testid="nav-recent-empty"]')?.textContent?.trim()).toBe('最近打开的会出现在这里')
    const viewAll = root.querySelector('[data-testid="nav-recent-view-all"]') as HTMLElement
    expect(viewAll.getAttribute('href')).toBe('/home')
    expect(viewAll.getAttribute('role')).toBe('menuitem')
    expect(viewAll.textContent?.trim()).toBe('查看全部')
    // Nothing stored, nothing to resolve, nothing fetched.
    expect(catalogReads()).toBe(0)
    expect(listBases).not.toHaveBeenCalled()
  })

  it('in English too', async () => {
    shell.locale.value = 'en'
    const root = await mountShell()
    await openRecent(root)
    expect(recentTrigger(root).textContent?.trim()).toBe('Recent')
    expect(root.querySelector('[data-testid="nav-recent-empty"]')?.textContent?.trim()).toBe('Things you open will appear here')
    expect(root.querySelector('[data-testid="nav-recent-view-all"]')?.textContent?.trim()).toBe('View all')
  })

  it('shows the empty state, and reads no list, when no user is known', async () => {
    seedPersonA()
    applyMember()
    signInAs(null)
    const root = await mountShell()
    await openRecent(root)
    expect(rows(root)).toEqual([])
    expect(root.querySelector('[data-testid="nav-recent-empty"]')?.textContent?.trim()).toBe('最近打开的会出现在这里')
    expect(catalogReads()).toBe(0)
    expect(listBases).not.toHaveBeenCalled()
  })
})

describe('最近: rows from live data', () => {
  it('shows no row until both lists are read, so rows never shift under the pointer', async () => {
    seedPersonA()
    applyMember()
    let releaseBases: () => void = () => undefined
    listBases.mockImplementation(() => new Promise((done) => {
      releaseBases = () => done({ bases: BASES.map((base) => ({ ...base })) } as never)
    }))
    const root = await mountShell()
    await openRecent(root)
    // The pages and the catalog are known, the bases are not yet: nothing is listed, it says so.
    expect(rows(root)).toEqual([])
    expect(root.querySelector('[data-testid="nav-recent-empty"]')?.textContent?.trim()).toBe('正在加载…')
    releaseBases()
    await flush()
    expect(rows(root).map((row) => row.id)[0]).toBe('base-1')
  })

  it('fetches nothing before opening, then revalidates bases on each open', async () => {
    seedPersonA()
    applyMember()
    const root = await mountShell()
    expect(catalogReads()).toBe(0)
    expect(listBases).not.toHaveBeenCalled()

    await openRecent(root)
    expect(catalogReads()).toBe(1)
    expect(listBases).toHaveBeenCalledTimes(1)
    expect(shell.apiGet).toHaveBeenCalledTimes(1)

    await closeRecent()
    await openRecent(root)
    expect(catalogReads()).toBe(1)
    expect(listBases).toHaveBeenCalledTimes(2)
    expect(listBases).toHaveBeenLastCalledWith({ force: true })
  })

  it('shows what resolves under its live name, type and time, and hides what does not or may not be opened', async () => {
    seedPersonA()
    applyMember()
    const root = await mountShell()
    await openRecent(root)
    expect(rows(root)).toEqual([
      { kind: 'base', id: 'base-1', href: '/multitable/sheet-1/view-1?baseId=base-1', name: '示例项目台账', type: '多维表', time: '10 分钟前' },
      { kind: 'page', id: 'plugin:plugin-demo-equipment/ledger', href: '/p/plugin-demo-equipment/ledger', name: '设备台账', type: '插件页面', time: '12 分钟前' },
      { kind: 'app', id: 'demo-open', href: '/p/plugin-demo-open/home', name: '示例应用', type: '应用', time: '13 分钟前' },
      { kind: 'page', id: 'plm', href: '/plm', name: 'PLM', type: '插件页面', time: '15 分钟前' },
    ])
    // Hidden: an app without its permission, an app whose feature is off, a deleted base, a
    // plugin page 更多 does not offer, and 数据工厂 without integration:write.
    expect(root.querySelector('[data-testid="nav-recent-empty"]')).toBeNull()
  })

  it('follows the gates as they are now: a granted gate shows the row, a removed one hides it', async () => {
    seedPersonA()
    applyMember()
    shell.state.permissions.add('integration:write')
    shell.state.features.delete('plm')
    const root = await mountShell()
    await openRecent(root)
    const ids = rows(root).map((row) => row.id)
    expect(ids).toContain('data-factory')
    expect(ids).not.toContain('plm')
    expect(rows(root).find((row) => row.id === 'data-factory')?.name).toBe('数据工厂')
  })

  it('shows the administrator every catalog app, as the catalog does', async () => {
    seedPersonA()
    applyMember()
    shell.capabilities.isPlatformAdmin = true
    const root = await mountShell()
    await openRecent(root)
    expect(rows(root).map((row) => row.id)).toContain('demo-forbidden')
    // The feature gate still applies to an administrator.
    expect(rows(root).map((row) => row.id)).not.toContain('demo-feature-off')
  })

  it('loads the full catalog even when a deep link already loaded one app', async () => {
    seedPersonA()
    applyMember()
    const detail = CATALOG.find((app) => app.id === 'demo-forbidden')!
    shell.apiGet.mockResolvedValueOnce(detail)
    await usePlatformApps().fetchAppById(detail.id, { syncRuntimeState: false })
    expect(usePlatformApps().apps.value.map((app) => app.id)).toEqual([detail.id])

    const root = await mountShell()
    await openRecent(root)
    expect(catalogReads()).toBe(1)
    expect(rows(root).map((row) => row.name)).toContain('示例应用')
  })

  it('shows a newly opened base, then its renamed label, and hides it after deletion', async () => {
    seedPersonA()
    const root = await mountShell()
    await openRecent(root)
    expect(rows(root).find((row) => row.id === 'base-new')).toBeUndefined()

    listBases.mockResolvedValue({ bases: [...BASES, { id: 'base-new', name: 'New base' }] } as never)
    recordShellRecentBaseOpen('base-new', 'sheet-new', 'view-new')
    await flush()
    expect(rows(root).find((row) => row.id === 'base-new')?.name).toBe('New base')

    listBases.mockResolvedValue({ bases: [...BASES, { id: 'base-new', name: 'Renamed base' }] } as never)
    await closeRecent()
    await openRecent(root)
    expect(rows(root).find((row) => row.id === 'base-new')?.name).toBe('Renamed base')

    listBases.mockResolvedValue({ bases: BASES } as never)
    await closeRecent()
    await openRecent(root)
    expect(rows(root).find((row) => row.id === 'base-new')).toBeUndefined()
  })

  it('shows at most eight rows', async () => {
    shell.pluginNavItems.value = Array.from({ length: 12 }, (_, index) => ({ id: `p${index}`, label: `示例页面${index}`, path: `/p/plugin-demo/p${index}`, order: index }))
    localStorage.setItem(shellRecentStorageKey(USER_A), JSON.stringify(
      Array.from({ length: 12 }, (_, index) => ({ kind: 'page', id: `plugin:plugin-demo/p${index}`, openedAt: minutesAgo(index) })),
    ))
    const root = await mountShell()
    await openRecent(root)
    expect(rows(root).map((row) => row.name)).toEqual(Array.from({ length: 8 }, (_, index) => `示例页面${index}`))
  })

  it('says how long ago in English', async () => {
    seedPersonA()
    applyMember()
    shell.locale.value = 'en'
    const root = await mountShell()
    await openRecent(root)
    expect(rows(root).slice(0, 2).map((row) => [row.type, row.time])).toEqual([
      ['Multitable', '10 minutes ago'],
      ['Plugin page', '12 minutes ago'],
    ])
  })

  it('walks its rows and the footer link with the arrow keys', async () => {
    seedPersonA()
    applyMember()
    const root = await mountShell()
    // A second open: the lists are read on the first one, and rows are held back until they are.
    await openRecent(root)
    await closeRecent()
    const trigger = recentTrigger(root)
    trigger.focus()
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await flush()
    expect(document.activeElement?.getAttribute('data-recent-id')).toBe('base-1')
    ;(document.activeElement as HTMLElement).dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    await flush()
    expect(document.activeElement?.getAttribute('data-testid')).toBe('nav-recent-view-all')
  })
})

describe('recent history on phone and desktop', () => {
  const pages = ['attendance', 'stock-prep', 'todo', 'approvals', 'tasks', 'workflows']
  function seed(user: string, count: number) {
    const list = [
      ...BASES.map(({ id }) => ({ kind: 'base', id, sheetId: id + '-s', viewId: 'v' })),
      ...['plm', 'plugin:plugin-demo-quality/board', 'plugin:plugin-demo-equipment/ledger', 'attendance', 'workflows']
        .map(id => ({ kind: 'page', id })),
    ]
    localStorage.setItem(shellRecentStorageKey(user), JSON.stringify(
      list.slice(0, count).map((entry, i) => ({ ...entry, openedAt: minutesAgo(i + 1) })),
    ))
  }
  function phone() {
    vi.stubGlobal('matchMedia', (query: string) =>
      Object.assign(new EventTarget(), { matches: query === '(max-width: 768px)' }))
    applyMember()
    shell.state.features.add('attendance')
    shell.state.features.add('workflow')
  }
  async function toggle(root: HTMLElement) {
    root.querySelector<HTMLButtonElement>('.nav-burger')!.click()
    await flush()
  }
  async function reopen(root: HTMLElement) {
    await toggle(root)
    await toggle(root)
  }
  function ids(root: HTMLElement) {
    return Array.from(root.querySelectorAll('.nav-mobile-recent [data-recent-id]'), el => el.getAttribute('data-recent-id'))
  }
  afterEach(() => vi.unstubAllGlobals())

  it('preloads once at idle only with recent records and ignores a failed read', async () => {
    phone()
    let runIdle!: () => void
    vi.stubGlobal('requestIdleCallback', (run: () => void) => { runIdle = run })
    await mountShell()
    runIdle()
    await flush()
    expect(listBases).not.toHaveBeenCalled()
    expect(catalogReads()).toBe(0)
    unmountShell()
    seedPersonA()
    listBases.mockRejectedValueOnce(new Error('offline'))
    const root = await mountShell()
    expect(catalogReads()).toBe(0)
    runIdle()
    await flush()
    expect(listBases).toHaveBeenCalledTimes(1)
    expect(catalogReads()).toBe(1)
    await toggle(root)
    expect(root.querySelector('.nav-mobile-recent, .nav-recent__empty')).toBeNull()
    await reopen(root)
    expect(ids(root)).toContain('base-1')
  })

  it('keeps a successful idle read that finishes during a cold open', async () => {
    phone()
    seed(USER_A, 2)
    vi.stubGlobal('requestIdleCallback', (run: () => void) => run())
    let finish!: () => void
    listBases.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ bases: BASES }) }))
    listBases.mockReturnValue(new Promise(() => {}))
    const root = await mountShell()
    expect(listBases).toHaveBeenCalledTimes(1)
    await toggle(root)
    finish()
    await flush()
    expect(ids(root)).toEqual([])
    await reopen(root)
    expect(ids(root)).toEqual(['base-1', 'base-2'])
  })

  it('keeps All, directory and account usable even when the lists never settle', async () => {
    phone()
    seedPersonA()
    shell.apiGet.mockReturnValue(new Promise(() => {}))
    listBases.mockReturnValue(new Promise(() => {}))
    const root = await mountShell()
    await toggle(root)
    expect(root.querySelector<HTMLElement>('#nav-links')!.style.display).not.toBe('none')
    expect(root.querySelector<HTMLElement>('#nav-actions')!.style.display).not.toBe('none')
    expect(root.querySelector('.nav-mobile-recent, .nav-recent__empty')).toBeNull()
    expect(root.querySelector('#nav-links h2')?.textContent).toBe('全部')
    expect(root.querySelector<HTMLButtonElement>('#nav-actions [aria-label="通讯录"]')!.disabled).toBe(false)
    const account = root.querySelector<HTMLButtonElement>('[data-shell-nav-menu-trigger="account"]')!
    account.click()
    await flush()
    expect(account.getAttribute('aria-expanded')).toBe('true')
    const link = root.querySelector<HTMLAnchorElement>('#nav-links a[href="/multitable"]')!
    link.addEventListener('click', event => event.preventDefault())
    link.click()
    await flush()
    expect(root.querySelector('.nav-burger')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('uses the last successful lists immediately and rechecks each even if the other hangs', async () => {
    phone()
    seedPersonA()
    const root = await mountShell()
    await toggle(root)
    expect(root.querySelector('.nav-mobile-recent')).toBeNull()
    await toggle(root)
    let finish!: () => void
    shell.apiGet.mockReturnValue(new Promise(resolve => { finish = () => resolve({ list: [] }) }))
    listBases.mockReturnValue(new Promise(() => {}))
    await toggle(root)
    expect(ids(root)).toEqual(['base-1', 'plugin:plugin-demo-equipment/ledger', 'demo-open', 'plm'])
    expect(catalogReads()).toBe(2)
    expect(listBases).toHaveBeenCalledTimes(2)
    finish()
    await flush()
    expect(ids(root)).toEqual(['base-1', 'plugin:plugin-demo-equipment/ledger', 'plm'])
    shell.apiGet.mockRejectedValue(new Error('offline'))
    listBases.mockRejectedValue(new Error('offline'))
    await reopen(root)
    expect(ids(root)).toEqual(['base-1', 'plugin:plugin-demo-equipment/ledger', 'plm'])
  })

  it('keeps the original slots when the newest base disappears and another becomes available', async () => {
    phone()
    seed(USER_A, 7)
    recordShellRecentBaseOpen('b3', 's3', 'v')
    const root = await mountShell()
    await toggle(root)
    let finish!: () => void
    listBases.mockReturnValue(new Promise(resolve => {
      finish = () => resolve({ bases: [BASES[1], { id: 'b3', name: 'Third' }] })
    }))
    await reopen(root)
    const before = ids(root)
    expect(before).toHaveLength(5)
    expect(before[0]).toBe('base-1')
    const section = root.querySelector('.nav-mobile-recent')!
    const slots = Array.from(section.children)
    finish()
    await flush()
    expect(ids(root)).toEqual(before.slice(1))
    expect(Array.from(section.children)).toEqual(slots)
    expect(section.textContent).not.toContain(BASES[0].name)
    expect(section.textContent).not.toContain('刚才')
    await reopen(root)
    expect(ids(root)[0]).toBe('b3')
  })

  it('keeps an allowed page when it gains a catalog alias and rechecks that app on the next open', async () => {
    phone()
    seedPersonA()
    const root = await mountShell()
    await toggle(root)
    const page = 'plugin:plugin-demo-equipment/ledger'
    shell.apiGet.mockResolvedValue({ list: [app({ id: 'equipment', displayName: 'Equipment', entryPath: PLUGINS[1].path })] })
    await reopen(root)
    expect(ids(root)).toEqual(['base-1', page, 'plm'])
    localStorage.setItem(shellRecentStorageKey(USER_A), JSON.stringify([{ kind: 'page', id: page, openedAt: minutesAgo(1) }]))
    await reopen(root)
    expect(ids(root)).toEqual(['equipment'])
    shell.apiGet.mockResolvedValue({ list: [] })
    await reopen(root)
    expect(ids(root)).toEqual([])
    await reopen(root)
    expect(ids(root)).toEqual([page])
  })

  it.each([USER_B, USER_A])('drops both lists and late responses on a new session for %s', async user => {
    phone()
    seedPersonA()
    localStorage.setItem(shellRecentStorageKey(USER_B), localStorage.getItem(shellRecentStorageKey(USER_A))!)
    const root = await mountShell()
    await toggle(root)
    let finish!: () => void
    await reopen(root)
    expect(ids(root)).toContain('base-1')
    listBases.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ bases: BASES }) }))
    await reopen(root)
    listBases.mockResolvedValue({ bases: [{ id: 'base-1', name: 'New session' }] })
    localStorage.setItem('auth_token', fakeJwt({ userId: user, exp: 4102444801 }))
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    await flush()
    finish()
    await flush()
    expect(ids(root)).toEqual([])
    await reopen(root)
    expect(ids(root)).toContain('demo-open')
    expect(root.querySelector('.nav-mobile-recent')?.textContent).toContain('New session')
  })

  it('keeps the desktop eight, even with six newer mobile pages and records over a week old', async () => {
    shell.state.features = new Set(['attendance', 'workflow'])
    const bases = Array.from({ length: 10 }, (_, i) => ({ id: 'b' + i, name: 'Base ' + i }))
    listBases.mockResolvedValue({ bases } as never)
    localStorage.setItem(shellRecentStorageKey(USER_A), JSON.stringify([
      ...pages.map(id => ({ kind: 'page', id, openedAt: minutesAgo(1) })),
      ...bases.map(({ id }, i) => ({ kind: 'base', id, sheetId: 's', viewId: 'v', openedAt: minutesAgo(12000 + i) })),
    ]))
    const root = await mountShell()
    await openRecent(root)
    expect(rows(root).map(row => row.id)).toEqual(bases.slice(0, 8).map(base => base.id))
    expect(catalogReads()).toBe(0)
  })

  it('resolves the allowed pages only, excludes the current subpage and hides the entire empty section', async () => {
    phone()
    shell.route.name = 'workflow-designer'
    shell.route.path = '/workflows/designer/1'
    localStorage.setItem(shellRecentStorageKey(USER_A), JSON.stringify(
      pages.map(id => ({ kind: 'page', id, openedAt: minutesAgo(1) })),
    ))
    const root = await mountShell()
    expect(catalogReads()).toBe(0)
    await toggle(root)
    expect(recentMenu(root)).toBeNull()
    expect(ids(root)).toEqual(['attendance'])
    expect(catalogReads()).toBe(0)
    const section = root.querySelector('.nav-mobile-recent')!
    expect(section.nextElementSibling).toBe(root.querySelector('#nav-links'))
    expect(section.querySelector('a')?.getAttribute('href')).toBe('/attendance')
    expect(section.querySelector('.nav-recent__type')?.textContent).toBe('应用')
    expect(section.querySelector('.nav-recent__time')?.textContent).toBe('1 分钟前')
    await toggle(root)
    localStorage.removeItem(shellRecentStorageKey(USER_A))
    await toggle(root)
    expect(root.querySelector('.nav-mobile-recent')).toBeNull()
  })

  it('applies catalog and base checks, excluding a whole base even from another view', async () => {
    phone()
    seedPersonA()
    shell.route.name = 'multitable'
    shell.route.path = '/multitable/other/view'
    shell.route.query = { baseId: 'base-1' }
    const root = await mountShell()
    await toggle(root)
    await reopen(root)
    expect(ids(root)).toEqual(['plugin:plugin-demo-equipment/ledger', 'demo-open', 'plm'])
  })

  it('offers all six destinations behind their existing gates and dismisses a recent link', async () => {
    phone()
    shell.route.name = 'my-apps-landing'
    shell.route.path = '/home'
    shell.state.snapshot.permissions = ['stock-prep:read']
    shell.state.features.add('tasks')
    shell.state.permissions = new Set(['approvals:read', 'tasks:read'])
    localStorage.setItem(shellRecentStorageKey(USER_A), JSON.stringify(
      pages.map((id, i) => ({ kind: 'page', id, openedAt: minutesAgo(i) })),
    ))
    const root = await mountShell()
    await toggle(root)
    expect(ids(root)).toEqual(pages)
    const links = Array.from(root.querySelectorAll<HTMLAnchorElement>('.nav-mobile-recent a'))
    expect(links.map(link => link.getAttribute('href'))).toEqual(pages.map(id => '/' + id))
    links[0].addEventListener('click', event => event.preventDefault())
    links[0].click()
    await flush()
    expect(root.querySelector('.nav-burger')?.getAttribute('aria-expanded')).toBe('false')
  })

  it('does not insert late plugin rows above visible destinations or retain a revoked page', async () => {
    phone()
    shell.pluginNavItems.value = PLUGINS.slice(0, 1)
    seed(USER_A, 5)
    const root = await mountShell()
    await toggle(root)
    await reopen(root)
    expect(ids(root)).toHaveLength(4)
    shell.pluginNavItems.value = PLUGINS
    await flush()
    expect(ids(root)).toHaveLength(4)
    shell.pluginNavItems.value = []
    await flush()
    expect(ids(root)).toEqual(['base-1', 'base-2', 'plm'])
  })

  it('avoids loading sources when only expired entries and the current page are stored', async () => {
    phone()
    localStorage.setItem(shellRecentStorageKey(USER_A), JSON.stringify([
      { kind: 'page', id: 'todo', openedAt: minutesAgo(5) },
      { kind: 'app', id: 'demo-open', openedAt: minutesAgo(12000) },
      { kind: 'base', id: 'base-2', sheetId: 's', viewId: 'v', openedAt: minutesAgo(12000) },
    ]))
    const root = await mountShell()
    await toggle(root)
    expect(root.querySelector('.nav-mobile-recent')).toBeNull()
    expect(catalogReads()).toBe(0)
    expect(listBases).not.toHaveBeenCalled()
  })

  it('uses the base actually opened inside the workbench when its URL is stale', async () => {
    phone()
    seed(USER_A, 2)
    shell.route.name = 'multitable'
    shell.route.path = '/multitable/base-1-s/v'
    shell.route.query = { baseId: 'base-1' }
    const root = await mountShell()
    recordShellRecentBaseOpen('base-2', 'another-sheet', 'another-view')
    await toggle(root)
    await reopen(root)
    expect(ids(root)).toEqual(['base-1'])
  })

  it('excludes the current app even when its entry path resolves to a different route', async () => {
    phone()
    seedPersonA()
    shell.route.name = 'platform-app-shell'
    shell.route.path = '/apps/demo-open'
    shell.route.params = { appId: 'demo-open' }
    const root = await mountShell()
    await toggle(root)
    await reopen(root)
    expect(ids(root)).toEqual(['base-1', 'plugin:plugin-demo-equipment/ledger', 'plm'])
  })

  it('finishes a cold read after closing and never inserts a new destination during an open', async () => {
    phone()
    seed(USER_A, 6)
    let finish!: () => void
    listBases.mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ bases: BASES })
    }))
    const root = await mountShell()
    await toggle(root)
    expect(ids(root)).toEqual([])
    await toggle(root)
    finish()
    await flush()
    await toggle(root)
    expect(ids(root)).toHaveLength(6)
    expect(root.querySelector<HTMLElement>('#nav-links')!.style.display).not.toBe('none')
    listBases.mockResolvedValue({ bases: [...BASES, { id: 'b3', name: 'Third' }] } as never)
    recordShellRecentBaseOpen('b3', 's3', 'v')
    await flush()
    expect(root.querySelector('.nav-mobile-recent')!.textContent).not.toContain('刚才')
    await reopen(root)
    expect(ids(root)).not.toContain('b3')
    await reopen(root)
    expect(root.querySelector('.nav-mobile-recent')!.textContent).toContain('刚才')
    expect(ids(root)[0]).toBe('b3')
    expect(listBases).toHaveBeenCalledTimes(4)
  })

  it('puts Just now in the newest row and keeps grouped types in the accessible names only', async () => {
    phone()
    seed(USER_A, 7)
    const extra = [{ id: 'b3', name: 'Long name '.repeat(30) }, { id: 'b4', name: '表四' }]
    listBases.mockResolvedValue({ bases: [...BASES, ...extra] } as never)
    for (const base of extra) recordShellRecentBaseOpen(base.id, base.id, 'v')
    const root = await mountShell()
    await toggle(root)
    await reopen(root)
    const section = root.querySelector('.nav-mobile-recent')!
    const links = Array.from(section.querySelectorAll('a'))
    expect(links).toHaveLength(7)
    expect(Array.from(section.querySelectorAll('h3'), h => h.textContent)).toEqual(['多维表', '应用'])
    expect(links[0].textContent).toContain('刚才')
    expect(section.querySelector('.nav-recent__type')).toBeNull()
    for (const link of links) {
      const label = link.getAttribute('aria-label')
      expect(label).toContain(link.dataset.recentKind === 'base' ? '多维表' : '应用')
      expect(label).toContain(link.querySelector('.nav-recent__name')!.textContent)
      expect(label).toContain(link.querySelector('.nav-recent__time')!.textContent)
    }
  })

  it('remembers grouping per user, resets at four and falls back if storage refuses writes', async () => {
    phone()
    shell.locale.value = 'en'
    seed(USER_A, 7)
    seed(USER_B, 5)
    const root = await mountShell()
    const grouped = () => root.querySelector('.nav-mobile-recent')?.textContent?.includes('Just now')
    await toggle(root)
    await reopen(root)
    expect(grouped()).toBe(true)
    expect(ids(root)).toHaveLength(5)
    expect(new Set(ids(root)).size).toBe(5)
    expect(root.querySelector('.nav-mobile-recent a')?.getAttribute('aria-label')).toContain('Multitable')
    signInAs(USER_B)
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    await flush()
    expect(ids(root)).toEqual([])
    await reopen(root)
    expect(grouped()).toBe(false)
    expect(ids(root)).toHaveLength(5)
    expect(root.querySelector('.nav-mobile-recent .nav-recent__type')?.textContent).toBe('Multitable')
    await toggle(root)
    signInAs(USER_A)
    await reopen(root)
    for (const [count, expected] of [[5, true], [4, false], [6, false], [7, true]] as const) {
      seed(USER_A, count)
      await toggle(root)
      expect(grouped()).toBe(expected)
      await toggle(root)
    }
    seed(USER_A, 5)
    vi.spyOn(localStorage, 'setItem').mockImplementation(() => { throw new Error('full') })
    await toggle(root)
    expect(grouped()).toBe(false)
  })
})

describe('最近: one person never sees another\'s', () => {
  it('shows person B nothing of person A\'s, in the same tab, without a reload', async () => {
    seedPersonA()
    applyMember()
    const root = await mountShell()
    await openRecent(root)
    expect(rows(root).length).toBeGreaterThan(0)
    await closeRecent()

    signInAs(USER_B)
    await openRecent(root)
    expect(rows(root)).toEqual([])
    expect(root.querySelector('[data-testid="nav-recent-empty"]')?.textContent?.trim()).toBe('最近打开的会出现在这里')

    // B's own list: B's rows only, resolved from lists read again for B (the bases list forced).
    localStorage.setItem(shellRecentStorageKey(USER_B), JSON.stringify([
      { kind: 'base', id: 'base-2', openedAt: minutesAgo(1), sheetId: 'sheet-2', viewId: 'view-2' },
    ]))
    await closeRecent()
    await openRecent(root)
    expect(rows(root).map((row) => row.name)).toEqual(['示例备料清单'])
    expect(listBases).toHaveBeenLastCalledWith({ force: true })
    expect(root.textContent).not.toContain('示例项目台账')
    expect(root.textContent).not.toContain('设备台账插件页面')
  })

  it('stops showing A\'s rows when A signs out in another tab', async () => {
    seedPersonA()
    applyMember()
    const root = await mountShell()
    await openRecent(root)
    expect(rows(root).length).toBeGreaterThan(0)
    await closeRecent()

    signInAs(null)
    await openRecent(root)
    expect(rows(root)).toEqual([])
  })
})

// The multitable's old recent-bases list was one key for the whole browser, so it could not say whose
// opens it held. The shell deletes it when it loads (multitable/utils/base-local-state.ts), without
// folding it into anyone's list; recent bases are now kept per person there.
describe('最近: the old browser-wide recent-bases list', () => {
  const LEGACY_RECENT_BASES_KEY = 'metasheet:multitable:recent-base-opens:v1'
  const LEGACY_ENTRIES = JSON.stringify([{ baseId: 'base-2', openedAt: new Date().toISOString() }])

  it('is deleted when the shell loads, and person A still sees their own bases in 最近', async () => {
    localStorage.setItem(LEGACY_RECENT_BASES_KEY, LEGACY_ENTRIES)
    seedPersonA()
    applyMember()
    const root = await mountShell()

    expect(localStorage.getItem(LEGACY_RECENT_BASES_KEY)).toBeNull()
    await openRecent(root)
    const names = rows(root).map((row) => row.name)
    expect(names).toContain('示例项目台账')
    expect(names).not.toContain('示例备料清单')
  })

  it('is deleted when the shell loads with nobody signed in', async () => {
    localStorage.setItem(LEGACY_RECENT_BASES_KEY, LEGACY_ENTRIES)
    signInAs(null)
    shell.state.token = null
    await mountShell()

    expect(localStorage.getItem(LEGACY_RECENT_BASES_KEY)).toBeNull()
  })
})

describe('最近: the width rule that keeps the bar on one line (stylesheet contract)', () => {
  // Measured in Chromium (every gate open, the stress set with a long name and 99+ badges, zh and
  // en, 390px to 1920px): with the clock trigger and the account name's floor at 14ch the English
  // row took a second line at 1440, 1366 and 1280px; with the floor at 10ch below 1600px and the
  // account area's gap at 8px below 1366px it is one line at all of them. Above 1600px the trigger
  // shows its word and caret. These are the declarations that behaviour rests on.
  function resolveWebFile(relativePath: string): string {
    const candidates = [resolve(process.cwd(), relativePath), resolve(process.cwd(), 'apps/web', relativePath)]
    return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
  }

  async function styleOf(relativePath: string): Promise<string> {
    const source = await readFile(resolveWebFile(relativePath), 'utf8')
    const style = source.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? ''
    return style.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\r\n/g, '\n')
  }

  const media = (style: string, width: number): string => style.match(new RegExp(`@media \\(max-width: ${width}px\\) \\{\\n([\\s\\S]*?)\\n\\}\\n`))?.[1] ?? ''
  const ruleIn = (block: string, selector: string): string => block.match(new RegExp(`(?:^|\\n) {2}${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{\\n([^}]+)\\}`))?.[1] ?? ''

  it('reserves a single 44px slot even after removal and protects the mobile name from long times', async () => {
    const style = await styleOf('src/components/layout/ShellRecentMenu.vue')
    expect(style).toMatch(/\.nav-mobile-recent__row\s*\{[^}]*height:\s*44px;/)
    expect(style).toMatch(/\.nav-mobile-recent \.nav-recent__name\s*\{[^}]*min-width:\s*6em;/)
    expect(style).toMatch(/\.nav-mobile-recent \.nav-recent__time\s*\{[^}]*text-overflow:\s*ellipsis;/)
  })

  it('shows the clock alone below 1600px, with the word kept as its accessible name', async () => {
    const style = await styleOf('src/components/layout/ShellRecentMenu.vue')
    const narrow = media(style, 1599)
    expect(narrow).not.toBe('')
    const label = ruleIn(narrow, '.nav-recent .nav-recent__label')
    // Visually hidden, never removed: `display: none` would take the trigger's name with it.
    expect(label).toMatch(/position:\s*absolute;/)
    expect(label).toMatch(/clip:\s*rect\(0, 0, 0, 0\);/)
    expect(label).toMatch(/width:\s*1px;/)
    expect(label).not.toMatch(/display:\s*none/)
    expect(ruleIn(narrow, '.nav-recent > .shell-nav-menu__trigger > .shell-nav-menu__caret')).toMatch(/display:\s*none;/)
    expect(ruleIn(narrow, '.nav-actions > .nav-recent > .shell-nav-menu__trigger')).toMatch(/width:\s*36px;/)
    // No other width tier in this stylesheet: one threshold.
    expect(style.match(/@media \(max-width: \d+px\)/g)).toEqual(['@media (max-width: 1599px)'])
  })

  it('lets the account name give way to 10ch at the same threshold, and narrows the account area\'s gap below 1366px', async () => {
    const style = await styleOf('src/App.vue')
    expect(ruleIn(media(style, 1599), '.nav-actions > .nav-account')).toMatch(/width:\s*calc\(10ch \+ 70px\);/)
    expect(ruleIn(media(style, 1365), '.nav-actions')).toMatch(/gap:\s*8px;/)
    // Above the threshold the floor is still 14ch, and the gap 12px.
    const top = (selector: string): string => style.match(new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{\\n([^}]+)\\}`))?.[1] ?? ''
    expect(top('.nav-actions > .nav-account')).toMatch(/width:\s*calc\(14ch \+ 70px\);/)
    expect(top('.nav-actions')).toMatch(/gap:\s*12px;/)
  })
})

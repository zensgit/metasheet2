/**
 * The attendance sections in the application shell's top bar.
 *
 * The attendance page used to draw its own row of section buttons under the bar — 总览 / 报表 /
 * 管理中心 / 导入 / 流程设计 — on every section, always. The sections are entries of the bar now:
 * the 考勤 menu on the platform bar, direct links on the attendance-focused bar, each a link to
 * `/attendance?tab=<id>`. 导入 has no entry (it is a section of the admin center).
 *
 * The real `App.vue` is mounted on a REAL router, unlike the other shell specs, which replace
 * `vue-router` by a route object. The reason is the crux of this change: these are query-only links
 * to one route, and the router's own "active" marking cannot tell them apart — left alone it marks
 * every one of them, class and `aria-current` alike. Only the real RouterLink shows whether that
 * was handled.
 */
/* eslint-disable vue/one-component-per-file -- Tests mount isolated apps with local page stubs. */
import 'fake-indexeddb/auto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { computed, createApp, h, inject, nextTick, ref, type App as VueApp, type Component } from 'vue'
import { createMemoryHistory, createRouter, type Router } from 'vue-router'
import App from '../src/App.vue'
import SessionOrgSwitcher from '../src/components/SessionOrgSwitcher.vue'
import { shellOrgSwitcherAvailableKey, shellOrgSwitcherPage } from '../src/composables/useShellOrgSwitcher'
import * as api from '../src/utils/api'
import OrgProfileView from '../src/views/OrgProfileView.vue'

const shell = await vi.hoisted(async () => {
  const vue = await import('vue')
  return {
    capabilities: vue.reactive({
      loaded: true,
      isPlatformAdmin: false,
      canManageScope: false,
      canManagePermissions: false,
      delegableNamespaces: [] as string[],
    }),
    locale: vue.ref('zh-CN' as 'zh-CN' | 'en'),
    state: {
      features: new Set<string>(),
      permissions: new Set<string>(),
      attendanceFocused: false,
      plmFocused: false,
    },
  }
})

vi.mock('../src/composables/usePlugins', () => ({
  usePlugins: () => ({
    navItems: ref([]),
    fetchPlugins: vi.fn().mockResolvedValue(undefined),
  }),
}))

vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({
    loadProductFeatures: vi.fn(async () => undefined),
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
    setLocale: vi.fn(),
  }),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    clearToken: vi.fn(),
    getAccessSnapshot: () => ({ email: 'user@example.test', name: '示例用户', roles: [], permissions: [], isAdmin: false }),
    getToken: () => 'session-token',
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

// The two badges have their own specs; here they are inert, so this file makes no request.
vi.mock('../src/approvals/components/ApprovalTodoBadge.vue', () => ({
  default: { name: 'ApprovalTodoBadge', render: () => h('span', { 'data-stub': 'approval-badge' }) },
}))
vi.mock('../src/tasks/TasksTodoBadge.vue', () => ({
  default: { name: 'TasksTodoBadge', render: () => h('span', { 'data-stub': 'tasks-badge' }) },
}))

type Flags = { attendanceAdmin: boolean; workflow: boolean }

const FLAG_SETS: Array<[string, Flags]> = [
  ['neither flag', { attendanceAdmin: false, workflow: false }],
  ['attendanceAdmin only', { attendanceAdmin: true, workflow: false }],
  ['workflow only', { attendanceAdmin: false, workflow: true }],
  ['both flags', { attendanceAdmin: true, workflow: true }],
]

/** The entries these flags must produce. Written from the flags, not from the DOM. */
function expectedEntries(flags: Flags, language: 'zh' | 'en' = 'zh'): Array<{ id: string; href: string; text: string }> {
  const label = (zh: string, en: string): string => (language === 'zh' ? zh : en)
  return [
    { id: 'overview', href: '/attendance?tab=overview', text: label('总览', 'Overview') },
    { id: 'reports', href: '/attendance?tab=reports', text: label('报表', 'Reports') },
    ...(flags.attendanceAdmin ? [{ id: 'admin', href: '/attendance?tab=admin', text: label('管理中心', 'Admin Center') }] : []),
    ...(flags.workflow ? [{ id: 'workflow', href: '/attendance?tab=workflow', text: label('流程设计', 'Workflow Designer') }] : []),
  ]
}

function applyFlags(flags: Flags): void {
  shell.state.features.add('attendance')
  if (flags.attendanceAdmin) shell.state.features.add('attendanceAdmin')
  else shell.state.features.delete('attendanceAdmin')
  if (flags.workflow) shell.state.features.add('workflow')
  else shell.state.features.delete('workflow')
}

const GROUP_PATH = '/attendance/admin/groups/11111111-2222-4333-8444-555555555555/schedule'
const Page: Component = { render: () => h('div', { 'data-page': '' }) }

let app: VueApp<Element> | null = null
let container: HTMLDivElement | null = null
let router: Router | null = null

async function flush(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function mountShell(start = '/apps', page = Page): Promise<HTMLElement> {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/attendance', name: 'attendance', component: page, meta: { requiresAuth: true } },
      { path: '/embedded', component: page, meta: { hideNavbar: true } },
      {
        path: '/attendance/admin/groups/:groupId/schedule',
        name: 'attendance-admin-group-schedule',
        component: Page,
        meta: { requiresAuth: true },
      },
      { path: '/:pathMatch(.*)*', name: 'anywhere-else', component: page, meta: { requiresAuth: true } },
    ],
  })
  await router.push(start)
  await router.isReady()
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp(App as Component)
  app.use(router)
  app.mount(container)
  await flush()
  return container
}

async function goTo(location: string): Promise<void> {
  await router!.push(location)
  await flush()
}

function sectionLinks(root: ParentNode): HTMLAnchorElement[] {
  return Array.from(root.querySelectorAll<HTMLAnchorElement>('a[data-attendance-section]'))
}

function entries(root: ParentNode): Array<{ id: string; href: string; text: string }> {
  return sectionLinks(root).map((link) => ({
    id: link.getAttribute('data-attendance-section') ?? '',
    href: link.getAttribute('href') ?? '',
    text: (link.textContent ?? '').trim(),
  }))
}

/** The ids of the entries marked current, by `aria-current` and by class — which must agree. */
function currentEntries(root: ParentNode): { byAria: string[]; byClass: string[] } {
  const id = (link: Element): string => link.getAttribute('data-attendance-section') ?? ''
  return {
    byAria: sectionLinks(root).filter((link) => link.getAttribute('aria-current') === 'page').map(id),
    byClass: sectionLinks(root).filter((link) => link.classList.contains('nav-link--current')).map(id),
  }
}

function attendanceMenu(root: ParentNode): HTMLElement | null {
  return root.querySelector<HTMLElement>('[data-shell-nav-menu="attendance"]')
}

function attendanceTrigger(root: ParentNode): HTMLButtonElement | null {
  return root.querySelector<HTMLButtonElement>('[data-shell-nav-menu-trigger="attendance"]')
}

function triggerIsMarked(root: ParentNode): boolean {
  return attendanceTrigger(root)?.classList.contains('shell-nav-menu__trigger--active') === true
}

beforeEach(() => {
  shell.locale.value = 'zh-CN'
  shell.state.features = new Set()
  shell.state.permissions = new Set()
  shell.state.attendanceFocused = false
  shell.state.plmFocused = false
  shell.capabilities.loaded = true
  shell.capabilities.isPlatformAdmin = false
  shell.capabilities.canManageScope = false
  shell.capabilities.canManagePermissions = false
})

afterEach(() => {
  if (app) app.unmount()
  if (container) container.remove()
  app = null
  container = null
  router = null
  vi.clearAllMocks()
})

describe('the enterprise switcher in the application shell', () => {
  const membership = {
    currentOrgId: 'first',
    items: [
      { orgId: 'first', name: 'First enterprise', shortName: 'First' },
      { orgId: 'second', name: 'Second enterprise', shortName: 'Second' },
    ],
  }
  const availabilityProbe: Component = {
    setup() {
      const available = inject(shellOrgSwitcherAvailableKey)
      return () => h('output', { 'data-switch-available': '' }, String(available?.value))
    },
  }

  function mockMemberships() {
    localStorage.setItem('auth_token', 'synthetic-shell-member')
    return vi.spyOn(api, 'apiFetch').mockImplementation(async (path) =>
      path === '/api/org-profiles/mine'
        ? new Response(JSON.stringify({ ok: true, data: membership }))
        : new Response(null, { status: 403 }))
  }

  it('labels only the page’s own options, distinguishes equal names, and drops names when the next session cannot load profiles', async () => {
    const orgs = ['alpha', 'bravo', 'charlie']
    const page: Component = {
      setup: () => () => h(SessionOrgSwitcher, { orgs, modelValue: 'alpha', tr: en => en }),
    }
    localStorage.setItem('auth_token', 'fixture-first-session')
    const fetch = vi.spyOn(api, 'apiFetch').mockImplementation(async path => {
      if (path !== '/api/org-profiles/mine' || localStorage.getItem('auth_token') !== 'fixture-first-session') {
        return new Response(null, { status: 503 })
      }
      const items = ['alpha', 'bravo', 'shell-only'].map(orgId => ({
        orgId, name: orgId === 'shell-only' ? 'Another company' : 'Example company', shortName: null,
      }))
      return new Response(JSON.stringify({ ok: true, data: { currentOrgId: 'alpha', items } }))
    })
    const root = await mountShell('/apps', page)
    const options = () => Array.from(root.querySelectorAll<HTMLOptionElement>('select[name="sessionOrgId"] option'))
      .map(option => [option.value, option.text.trim()])
    await vi.waitFor(() => expect(options()).toEqual([
      ['alpha', 'Example company (alpha)'], ['bravo', 'Example company (bravo)'], ['charlie', 'charlie'],
    ]))
    localStorage.setItem('auth_token', 'fixture-second-session')
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    await vi.waitFor(() => expect(options()).toEqual(orgs.map(id => [id, id])))
    expect(fetch.mock.calls.filter(([path]) => path === '/api/org-profiles/mine')).toHaveLength(2)
  })

  async function click(root: ParentNode, selector: string) {
    const button = root.querySelector<HTMLButtonElement>(selector)
    expect(button, selector).not.toBeNull()
    button!.click()
    await flush()
  }

  afterEach(() => {
    localStorage.removeItem('auth_token')
    vi.unstubAllGlobals()
    vi.restoreAllMocks()
  })

  async function mountOrgMenu(mobile: boolean) {
    const screen = Object.assign(new EventTarget(), { matches: mobile })
    vi.stubGlobal('matchMedia', (query: string) =>
      query === '(max-width: 768px)' ? screen : Object.assign(new EventTarget(), { matches: false }),
    )
    const fetch = mockMemberships()
    const root = await mountShell('/apps', availabilityProbe)
    await vi.waitFor(() => expect(root.querySelector('[data-switch-available]')?.textContent).toBe('true'))
    const burger = root.querySelector<HTMLButtonElement>('.nav-burger')!
    if (mobile) await click(root, '.nav-burger')
    const trigger = root.querySelector<HTMLButtonElement>('[data-testid="org-chip-trigger"]')!
    trigger.focus()
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await flush()
    expect(trigger.getAttribute('aria-expanded')).toBe('true')
    expect(root.querySelector('.shell-org-chip__menu')?.contains(document.activeElement)).toBe(true)
    return { root, burger, trigger, screen, fetch }
  }

  it('closes the enterprise menu without a switch when entering mobile layout', async () => {
    const { trigger, screen, fetch, burger } = await mountOrgMenu(false)
    screen.matches = true
    screen.dispatchEvent(new Event('change'))
    await flush()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/org-profiles/mine'])
    expect(document.activeElement === burger).toBe(true)
  })

  it.each(['item', 'trigger'])('closes the enterprise menu before navigation on Escape from its %s', async (target) => {
    const { burger, trigger, fetch } = await mountOrgMenu(true)
    if (target === 'trigger') trigger.focus()
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(burger.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(trigger)
    trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
    expect(burger.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(burger)
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/org-profiles/mine'])
  })

  it('preserves the enterprise confirmation across a layout change until cancelled', async () => {
    const { root, screen, fetch } = await mountOrgMenu(false)
    await click(root, '[data-org-id="second"]')
    const cancel = document.querySelector('[data-testid="org-chip-cancel"]')
    expect(cancel).not.toBeNull()
    screen.matches = true
    screen.dispatchEvent(new Event('change'))
    await flush()
    expect(document.activeElement).toBe(cancel)
    expect(root.closest('[inert]')).not.toBeNull()
    await click(document, '[data-testid="org-chip-cancel"]')
    expect(root.closest('[inert]')).toBeNull()
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/org-profiles/mine'])
  })

  it.each([
    ['wide', 'click'], ['wide', 'Escape'],
    ['folded', 'click'], ['folded', 'Escape'],
    ['phone', 'click'], ['phone', 'Escape'],
    ['back', 'click'], ['back', 'Escape'],
  ])('restores a visible action after cancelling a switch (%s, %s)', async (layout, how) => {
    const { root, screen, fetch, burger, trigger } = await mountOrgMenu(layout === 'phone')
    await click(root, '[data-org-id="second"]')
    const cancel = document.querySelector<HTMLButtonElement>('[data-testid="org-chip-cancel"]')!
    expect(document.activeElement).toBe(cancel)
    if (layout === 'folded' || layout === 'back') {
      screen.matches = true
      screen.dispatchEvent(new Event('change'))
      await flush()
      expect(burger.getAttribute('aria-expanded')).toBe('false')
      if (layout === 'back') {
        screen.matches = false
        screen.dispatchEvent(new Event('change'))
        await flush()
      }
    }
    expect(root.closest('[inert]')).not.toBeNull()
    expect(document.activeElement).toBe(cancel)
    if (how === 'click') await click(document, '[data-testid="org-chip-cancel"]')
    else {
      cancel.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      await flush()
    }
    expect(root.closest('[inert]')).toBeNull()
    expect(document.querySelector('[data-testid="org-chip-confirm"]')).toBeNull()
    expect(trigger.getAttribute('aria-expanded')).toBe('false')
    expect(burger.getAttribute('aria-expanded')).toBe(layout === 'phone' ? 'true' : 'false')
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/org-profiles/mine'])
    expect(document.activeElement).toBe(layout === 'folded' ? burger : trigger)
  })

  it.each(['before', 'during', 'after', 'manual'])('keeps a refused enterprise switch visible when navigation folds (%s)', async timing => {
    const { root, screen, fetch, burger, trigger } = await mountOrgMenu(timing === 'manual')
    async function fold() {
      screen.matches = true
      screen.dispatchEvent(new Event('change'))
      await flush()
    }

    await click(root, '[data-org-id="second"]')
    if (timing === 'before') await fold()
    let refuse!: () => void
    const pending = new Promise<Response>(resolve => {
      refuse = () => resolve(new Response(null, { status: 403 }))
    })
    fetch.mockImplementationOnce(() => pending)
    await click(document, '[data-testid="org-chip-confirm-switch"]')
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2))
    expect(document.activeElement).toBe(timing === 'before' ? burger : trigger)
    if (timing === 'during') await fold()
    if (timing === 'manual') await click(root, '.nav-burger')
    const outside = root.appendChild(document.createElement('button'))
    outside.focus()
    refuse()
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain('切换企业失败'))
    const alert = root.querySelector('[role="alert"]')!
    if (timing === 'after') await fold()
    expect(document.activeElement).toBe(outside)
    expect(burger.getAttribute('aria-expanded')).toBe('false')
    expect(root.querySelectorAll('[role="alert"]')).toHaveLength(1)
    const host = root.querySelector<HTMLElement>('.app-nav > .nav-org-alert')!
    expect(host.contains(alert)).toBe(true)
    expect(host.style.display).not.toBe('none')

    await click(root, '.nav-burger')
    expect(root.querySelector('.nav-actions [role="alert"]')).toBe(alert)
    expect(host.style.display).toBe('none')
    await click(root, '.nav-burger')
    expect(host.contains(alert)).toBe(true)
    screen.matches = false
    screen.dispatchEvent(new Event('change'))
    await flush()
    expect(root.querySelector('.nav-actions [role="alert"]')).toBe(alert)
    expect(root.querySelectorAll('[role="alert"]')).toHaveLength(1)
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/org-profiles/mine', '/api/auth/session-org'])
  })

  it('places the chip between Recent and Account and navigates an administrator to settings', async () => {
    mockMemberships()
    const root = await mountShell('/apps', availabilityProbe)
    await vi.waitFor(() => expect(root.querySelector('[data-switch-available]')?.textContent).toBe('true'))
    const chip = root.querySelector('[data-testid="shell-org-chip"]')
    expect(chip?.previousElementSibling?.getAttribute('data-shell-nav-menu')).toBe('recent')
    const directory = chip?.nextElementSibling
    expect(directory?.getAttribute('aria-label')).toBe('通讯录')
    expect(directory?.nextElementSibling?.getAttribute('data-shell-nav-menu')).toBe('account')
    await click(root, '[data-testid="org-chip-trigger"]')
    expect(root.querySelector('[data-testid="org-chip-settings"]')).toBeNull()
    shell.capabilities.isPlatformAdmin = true
    shell.locale.value = 'en'
    await flush()
    await click(root, '[data-testid="org-chip-trigger"]')
    expect(root.querySelector('[data-testid="org-chip-settings"]')?.textContent).toContain('Enterprise')
    await click(root, '[data-testid="org-chip-settings"]')
    await vi.waitFor(() => expect(router?.currentRoute.value.path).toBe('/admin/org-profile'))
  })

  it('keeps the focused attendance switcher usable when a confirmed switch is refused', async () => {
    const fetch = mockMemberships()
    const reload = vi.spyOn(shellOrgSwitcherPage, 'reload').mockImplementation(() => {})
    shell.state.attendanceFocused = true
    const root = await mountShell('/attendance', availabilityProbe)
    expect(root.querySelector('[data-shell-nav-menu="recent"]')).toBeNull()
    await vi.waitFor(() => expect(root.querySelector('[data-switch-available]')?.textContent).toBe('true'))
    await click(root, '[data-testid="org-chip-trigger"]')
    await click(root, '[data-org-id="second"]')
    expect(fetch.mock.calls.map(([path]) => path)).toEqual(['/api/org-profiles/mine'])
    await click(document, '[data-testid="org-chip-confirm-switch"]')
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledWith('/api/auth/session-org', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ orgId: 'second' }),
    })))
    expect(root.querySelector('[data-testid="org-chip-trigger"]')?.textContent).toContain('First')
    await vi.waitFor(() => expect(root.querySelector('[role="alert"]')?.textContent).toContain('切换企业失败'))
    expect(reload).not.toHaveBeenCalled()
  })

  it('shows the saved profile names in the same shell', async () => {
    localStorage.setItem('auth_token', 'synthetic-shell-member')
    shell.capabilities.isPlatformAdmin = true
    let profile = { ...membership.items[0], version: 3, suggestedName: null }
    const fetch = vi.spyOn(api, 'apiFetch').mockImplementation(async (path, init) => {
      if (path === '/api/org-profiles/mine') {
        const { orgId, name, shortName } = profile
        return new Response(JSON.stringify({
          ok: true, data: { ...membership, items: [{ orgId, name, shortName }, membership.items[1]] },
        }))
      }
      if (path !== '/api/admin/org-profile') return new Response(null, { status: 403 })
      if (init?.method === 'PUT') {
        const { name, shortName } = JSON.parse(String(init.body))
        profile = { ...profile, name, shortName, version: 4 }
      }
      return new Response(JSON.stringify({ ok: true, data: profile }))
    })
    const root = await mountShell('/admin/org-profile', OrgProfileView)
    const trigger = () => root.querySelector('[data-testid="org-chip-trigger"]')
    await vi.waitFor(() => expect(trigger()?.getAttribute('title')).toBe('First enterprise'))
    const form = root.querySelector<HTMLFormElement>('[data-testid="org-profile-form"]')!
    for (const [field, value] of [['name', 'Updated enterprise'], ['short-name', 'Updated']]) {
      const input = form.querySelector<HTMLInputElement>(`[data-testid="org-profile-${field}"]`)!
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
    }
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))

    await vi.waitFor(() => expect(root.querySelector('[data-testid="org-profile-saved"]')).not.toBeNull())
    await vi.waitFor(() => expect(trigger()?.getAttribute('title')).toBe('Updated enterprise'))
    expect(trigger()?.querySelector('bdi')?.textContent).toBe('Updated')
    expect(fetch.mock.calls.filter(([path]) => path === '/api/org-profiles/mine')).toHaveLength(2)
  })

  it('retries an unavailable membership list on the next private path and reuses a successful list', async () => {
    let reads = 0
    const fetch = mockMemberships()
    fetch.mockImplementation(async (path) => {
      if (path !== '/api/org-profiles/mine') return new Response(null, { status: 403 })
      reads += 1
      return reads === 1
        ? new Response(null, { status: 503 })
        : new Response(JSON.stringify({ ok: true, data: membership }))
    })
    const root = await mountShell('/apps', availabilityProbe)
    expect(reads).toBe(1)
    expect(root.querySelector('[data-testid="shell-org-chip"]')).toBeNull()
    await goTo('/apps?view=table')
    expect(reads).toBe(1)

    await goTo('/attendance')
    await vi.waitFor(() => expect(root.querySelector('[data-switch-available]')?.textContent).toBe('true'))
    expect(reads).toBe(2)
    await goTo('/tasks')
    expect(reads).toBe(2)
  })

  it('skips reads on public and hidden navigation and withdraws availability when the bar disappears', async () => {
    const fetch = mockMemberships()
    const root = await mountShell('/login', availabilityProbe)
    expect(fetch).not.toHaveBeenCalled()
    await goTo('/embedded')
    expect(fetch).not.toHaveBeenCalled()
    expect(root.querySelector('[data-switch-available]')?.textContent).toBe('false')
    await goTo('/attendance')
    await vi.waitFor(() => expect(root.querySelector('[data-switch-available]')?.textContent).toBe('true'))
    await goTo('/embedded')
    expect(root.querySelector('[data-switch-available]')?.textContent).toBe('false')
    expect(root.querySelector('[data-testid="shell-org-chip"]')).toBeNull()
  })
})

// Where each location's current entry is, with every flag on. `import` and the group pages have no
// entry of their own; both are the admin center.
const CURRENT_BY_LOCATION: Array<[string, string]> = [
  ['/attendance', 'overview'],
  ['/attendance?tab=overview', 'overview'],
  ['/attendance?tab=reports', 'reports'],
  ['/attendance?tab=admin', 'admin'],
  ['/attendance?tab=admin&section=attendance-admin-groups', 'admin'],
  ['/attendance?tab=workflow', 'workflow'],
  ['/attendance?tab=import', 'admin'],
  [GROUP_PATH, 'admin'],
  [`${GROUP_PATH}?surface=assignments`, 'admin'],
  ['/attendance?tab=payroll', 'overview'],
  // The router matches the route regardless of case and of a trailing slash.
  ['/attendance/?tab=reports', 'reports'],
  ['/Attendance?tab=reports', 'reports'],
]

describe('attendance sections on the platform top bar', () => {
  it.each(['folded', 'inside', 'header', 'dialog', 'expanded', 'desktop', 'moved', 'reopened', 'route'])('restores directory focus only to a folded navigation bar (%s)', async state => {
    const screen = Object.assign(new EventTarget(), { matches: state === 'expanded' })
    vi.stubGlobal('matchMedia', (query: string) =>
      query === '(max-width: 768px)' ? screen : Object.assign(new EventTarget(), { matches: false }),
    )
    const fetch = vi.spyOn(api, 'apiFetch').mockImplementation(async () =>
      Response.json({ ok: true, data: { items: [], departments: [], total: 0, pageSize: 30 } }))
    try {
      const root = await mountShell()
      const burger = root.querySelector<HTMLButtonElement>('.nav-burger')!
      if (state === 'expanded') burger.click()
      const trigger = root.querySelector<HTMLButtonElement>('.nav-actions button[aria-haspopup="dialog"]')!
      const dialog = document.querySelector<HTMLDialogElement>('dialog[aria-labelledby="directory-dialog-title"]')!
      dialog.showModal = () => { dialog.open = true }
      trigger.click()
      await flush()
      expect(dialog.open).toBe(true)
      expect(dialog.querySelector('.results')).not.toBeNull()
      if (state !== 'desktop' && state !== 'expanded') {
        screen.matches = true
        screen.dispatchEvent(new Event('change'))
        await flush()
        expect(burger.getAttribute('aria-expanded')).toBe('false')
      }

      // Native close restores focus before it queues the close event.
      dialog.open = false
      trigger.blur()
      // Both engines can leave focus in the results until Vue unmounts them.
      if (state === 'inside') dialog.querySelector('.results')!.appendChild(document.createElement('input')).focus()
      if (state === 'header') dialog.querySelector<HTMLButtonElement>('header button')!.focus()
      if (state === 'dialog') {
        dialog.tabIndex = -1
        dialog.focus()
      }
      const other = root.appendChild(document.createElement('button'))
      if (state === 'moved') other.focus()
      if (state === 'reopened') trigger.click()
      if (state === 'route') await goTo('/login')
      await flush()
      const previous = document.activeElement
      expect(previous).not.toBe(burger)
      if (['inside', 'header', 'dialog'].includes(state)) expect(dialog.contains(previous)).toBe(true)
      dialog.dispatchEvent(new Event('close'))
      await flush()
      const shouldRestore = ['folded', 'inside', 'header', 'dialog'].includes(state)
      expect(document.activeElement === burger).toBe(shouldRestore)
      if (!shouldRestore) expect(document.activeElement).toBe(previous)
      expect(dialog.isConnected).toBe(state !== 'route')
      expect(!!document.querySelector('dialog[aria-labelledby="directory-dialog-title"] .results')).toBe(state === 'reopened')
      if (state === 'folded') {
        burger.blur()
        dialog.dispatchEvent(new Event('close'))
        await flush()
        expect(document.activeElement).toBe(document.body)
      }
    } finally {
      fetch.mockRestore()
      vi.unstubAllGlobals()
    }
  })

  it('places directory search beside the account and hides it on login', async () => {
    const root = await mountShell()
    const trigger = root.querySelector('.nav-actions button[aria-haspopup="dialog"]')
    expect(trigger?.textContent?.trim()).toBe('')
    expect(trigger?.getAttribute('aria-label')).toBe('通讯录')
    expect(trigger?.getAttribute('title')).toBe('通讯录')
    expect(trigger?.nextElementSibling).toBe(root.querySelector('.nav-account'))
    await goTo('/login')
    expect(root.querySelector('.nav-actions button[aria-haspopup="dialog"]')).toBeNull()
  })

  it('offers 考勤 as a menu, first on the row, where the single link to /attendance used to be', async () => {
    applyFlags({ attendanceAdmin: true, workflow: true })
    const root = await mountShell()

    const menu = attendanceMenu(root)
    expect(menu).toBeTruthy()
    expect(menu?.getAttribute('data-testid')).toBe('nav-attendance')
    expect(root.querySelector('.nav-links')?.firstElementChild).toBe(menu)

    const trigger = attendanceTrigger(root)
    expect(trigger?.textContent?.trim()).toBe('考勤')
    expect(trigger?.getAttribute('aria-haspopup')).toBe('menu')
    expect(trigger?.getAttribute('aria-expanded')).toBe('false')

    // Every section link is a member of that menu, and the row has no bare link to the page left
    // (the brand, outside the row, may still point at it as the home page).
    for (const link of sectionLinks(root)) expect(link.closest('[data-shell-nav-menu="attendance"]')).toBe(menu)
    expect(root.querySelector('nav.app-nav .nav-links a[href="/attendance"]')).toBeNull()
  })

  it.each(FLAG_SETS)('lists exactly the sections the flags open, in order, as menu items (%s)', async (_label, flags) => {
    applyFlags(flags)
    const root = await mountShell()

    expect(entries(root)).toEqual(expectedEntries(flags))
    for (const link of sectionLinks(root)) {
      expect(link.getAttribute('role')).toBe('menuitem')
      expect(link.classList.contains('nav-link')).toBe(true)
    }
    // 导入 is reached from inside the admin center: it has no entry, under any flags.
    expect(root.querySelector('nav.app-nav a[href*="tab=import"]')).toBeNull()
    expect(root.querySelector('nav.app-nav')?.textContent).not.toContain('导入')
  })

  it('labels the menu and its sections in English when the shell is in English', async () => {
    applyFlags({ attendanceAdmin: true, workflow: true })
    shell.locale.value = 'en'
    const root = await mountShell()

    expect(attendanceTrigger(root)?.textContent?.trim()).toBe('Attendance')
    expect(entries(root)).toEqual(expectedEntries({ attendanceAdmin: true, workflow: true }, 'en'))
  })

  // The labels the page's own row used to show, now in the bar: Chinese, with no English left over.
  it('shows the four Chinese section labels without any English fallback text', async () => {
    applyFlags({ attendanceAdmin: true, workflow: true })
    const root = await mountShell('/attendance')

    const labels = entries(root).map((entry) => entry.text)
    expect(labels).toEqual(['总览', '报表', '管理中心', '流程设计'])
    for (const english of ['Overview', 'Reports', 'Admin Center', 'Workflow Designer', 'Import']) {
      expect(labels, english).not.toContain(english)
    }
  })

  it('keeps the gate the 考勤 link had: without the attendance feature there is no menu and no section link', async () => {
    shell.state.features.add('attendanceAdmin')
    shell.state.features.add('workflow')
    const root = await mountShell()

    // Positive control: the platform bar itself rendered (the app catalog is a member of 更多).
    expect(root.querySelector('nav.app-nav [data-shell-nav-menu="more"] a[href="/apps"]')).toBeTruthy()
    expect(attendanceMenu(root)).toBeNull()
    expect(sectionLinks(root)).toEqual([])
    expect(root.querySelector('nav.app-nav .nav-links a[href^="/attendance"]')).toBeNull()
  })

  it.each(CURRENT_BY_LOCATION)('marks exactly one entry as current on %s', async (location, expected) => {
    applyFlags({ attendanceAdmin: true, workflow: true })
    const root = await mountShell(location)

    expect(currentEntries(root)).toEqual({ byAria: [expected], byClass: [expected] })
    expect(triggerIsMarked(root)).toBe(true)
  })

  it('moves the mark as the section changes, one entry at a time', async () => {
    applyFlags({ attendanceAdmin: true, workflow: true })
    const root = await mountShell('/attendance')

    for (const [location, expected] of CURRENT_BY_LOCATION) {
      await goTo(location)
      expect(currentEntries(root), location).toEqual({ byAria: [expected], byClass: [expected] })
    }
  })

  it('marks the overview when the URL names a section the account may not open', async () => {
    applyFlags({ attendanceAdmin: false, workflow: false })
    const root = await mountShell('/attendance?tab=admin')

    expect(entries(root).map((entry) => entry.id)).toEqual(['overview', 'reports'])
    expect(currentEntries(root)).toEqual({ byAria: ['overview'], byClass: ['overview'] })
  })

  it.each(['/apps', '/approvals', '/settings', '/attendance-rules', '/help/attendance/dingtalk-microapp'])(
    'marks no entry and does not highlight the trigger on %s',
    async (location) => {
      applyFlags({ attendanceAdmin: true, workflow: true })
      const root = await mountShell(location)

      expect(currentEntries(root)).toEqual({ byAria: [], byClass: [] })
      expect(triggerIsMarked(root)).toBe(false)
    },
  )

  // Left to itself the router marks EVERY one of these links: they all point at the route that is
  // current, and the query is not part of what it compares.
  it('does not let the router mark the entries: its classes never reach them, on any section', async () => {
    applyFlags({ attendanceAdmin: true, workflow: true })
    const root = await mountShell('/attendance?tab=reports')

    expect(sectionLinks(root)).toHaveLength(4)
    for (const link of sectionLinks(root)) {
      const id = link.getAttribute('data-attendance-section')
      expect(link.classList.contains('router-link-active'), `${id} router-link-active`).toBe(false)
      expect(link.classList.contains('router-link-exact-active'), `${id} router-link-exact-active`).toBe(false)
    }
    expect(root.querySelectorAll('nav.app-nav [aria-current]')).toHaveLength(1)

    // Positive control: the router's marking is alive in this very bar, for an ordinary path link.
    await goTo('/apps')
    const apps = root.querySelector('nav.app-nav [data-shell-nav-menu="more"] a[href="/apps"]')
    expect(apps?.classList.contains('router-link-active')).toBe(true)
    expect(apps?.getAttribute('aria-current')).toBe('page')
    expect(root.querySelectorAll('nav.app-nav [aria-current]')).toHaveLength(1)
  })

  it('closes the open menu when only the section changes', async () => {
    applyFlags({ attendanceAdmin: true, workflow: true })
    const root = await mountShell('/attendance?tab=overview')

    attendanceTrigger(root)!.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    await flush()
    expect(attendanceTrigger(root)?.getAttribute('aria-expanded')).toBe('true')

    // Same route, same path: only the query differs.
    await goTo('/attendance?tab=reports')
    expect(attendanceTrigger(root)?.getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps the entries in the document while the menu is closed', async () => {
    applyFlags({ attendanceAdmin: true, workflow: true })
    const root = await mountShell()

    const panel = attendanceMenu(root)?.querySelector('[data-shell-nav-menu-panel]') as HTMLElement
    expect(panel.style.display).toBe('none')
    expect(panel.querySelectorAll('a[data-attendance-section]')).toHaveLength(4)
  })

  it('keeps attendance separate from the platform work center', async () => {
    // (Without attendanceAdmin, so that 更多 holds the app catalog alone.)
    applyFlags({ attendanceAdmin: false, workflow: true })
    shell.state.features.add('tasks')
    shell.state.permissions.add('approvals:read')
    shell.state.permissions.add('tasks:read')
    const root = await mountShell()

    const row = Array.from(root.querySelector('.nav-links')!.children).map((child) => (
      child.getAttribute('data-shell-nav-menu')
        ? `menu:${child.getAttribute('data-shell-nav-menu')}`
        : child.tagName === 'A' ? `a:${child.getAttribute('href')}` : `${child.tagName.toLowerCase()}.${child.className}`
    ))
    expect(row).toEqual(['menu:attendance', 'a:/multitable', 'a:/workflows', 'div.work-center-nav', 'menu:more'])
    const center = root.querySelector('[data-shell-nav-menu="work-center"]')!
    expect(Array.from(center.querySelectorAll('a'), a => a.getAttribute('href'))).toEqual(['/todo', '/approvals', '/tasks'])
    expect(center.querySelector('[data-stub="tasks-badge"]')).toBeTruthy()
    expect(attendanceMenu(root)?.contains(center)).toBe(false)
  })
})

describe('attendance sections on the attendance-focused top bar', () => {
  beforeEach(() => {
    shell.state.attendanceFocused = true
  })

  it('offers them as direct links on the row, not as a menu', async () => {
    applyFlags({ attendanceAdmin: true, workflow: true })
    const root = await mountShell('/attendance')

    expect(attendanceMenu(root)).toBeNull()
    expect(root.querySelector('nav.app-nav [data-shell-nav-menu-trigger="attendance"]')).toBeNull()
    const links = sectionLinks(root)
    expect(links).toHaveLength(4)
    for (const link of links) {
      expect(link.parentElement?.classList.contains('nav-links')).toBe(true)
      expect(link.classList.contains('nav-link')).toBe(true)
      // A plain link in the bar, not an item of a menu.
      expect(link.hasAttribute('role')).toBe(false)
    }
    expect(root.querySelector('nav.app-nav .nav-links a[href="/attendance"]')).toBeNull()
  })

  it.each(FLAG_SETS)('lists exactly the sections the flags open, in order (%s)', async (_label, flags) => {
    applyFlags(flags)
    const root = await mountShell('/attendance')

    expect(entries(root)).toEqual(expectedEntries(flags))
    expect(root.querySelector('nav.app-nav a[href*="tab=import"]')).toBeNull()
  })

  it.each(CURRENT_BY_LOCATION)('marks exactly one entry as current on %s', async (location, expected) => {
    applyFlags({ attendanceAdmin: true, workflow: true })
    const root = await mountShell(location)

    expect(currentEntries(root)).toEqual({ byAria: [expected], byClass: [expected] })
    for (const link of sectionLinks(root)) {
      expect(link.classList.contains('router-link-active')).toBe(false)
      expect(link.classList.contains('router-link-exact-active')).toBe(false)
    }
  })

  it('marks no entry on a page that is not the attendance page', async () => {
    applyFlags({ attendanceAdmin: true, workflow: true })
    const root = await mountShell('/settings')

    expect(sectionLinks(root)).toHaveLength(4)
    expect(currentEntries(root)).toEqual({ byAria: [], byClass: [] })
  })

  it('keeps the management-scope entry, after the sections, behind its own gate', async () => {
    applyFlags({ attendanceAdmin: false, workflow: false })
    shell.capabilities.canManageScope = true
    const root = await mountShell('/attendance')

    const row = Array.from(root.querySelector('.nav-links')!.children).map((child) => child.getAttribute('href'))
    expect(row).toEqual(['/attendance?tab=overview', '/attendance?tab=reports', '/admin/role-delegation'])
    expect(root.querySelector('[data-testid="nav-focused-management-scope"]')?.getAttribute('href')).toBe('/admin/role-delegation')
  })

  it('does not render the management-scope entry without its capability', async () => {
    applyFlags({ attendanceAdmin: false, workflow: false })
    const root = await mountShell('/attendance')

    expect(root.querySelector('[data-testid="nav-focused-management-scope"]')).toBeNull()
    expect(Array.from(root.querySelector('.nav-links')!.children)).toHaveLength(2)
  })
})

describe('attendance sections on the PLM-focused top bar', () => {
  it('has none: that bar is unchanged', async () => {
    applyFlags({ attendanceAdmin: true, workflow: true })
    shell.state.features.add('plm')
    shell.state.plmFocused = true
    const root = await mountShell('/plm')

    // Positive control: the PLM bar rendered.
    expect(root.querySelector('nav.app-nav a[href="/plm"]')).toBeTruthy()
    expect(attendanceMenu(root)).toBeNull()
    expect(sectionLinks(root)).toEqual([])
    expect(root.querySelector('nav.app-nav .nav-links a[href^="/attendance"]')).toBeNull()
  })
})

describe('attendance sections: how the current entry is styled (stylesheet contract)', () => {
  async function shellStyle(): Promise<string> {
    const source = await readFile(resolve(process.cwd(), 'src/App.vue'), 'utf8')
    return source.slice(source.indexOf('<style')).replace(/\/\*[\s\S]*?\*\//g, '')
  }

  it('gives the current entry the same look as any active entry', async () => {
    const style = await shellStyle()

    expect(style).toContain('.nav-link.router-link-active,\n.nav-link.nav-link--current {')
  })

  // The rule above sets the colour only; the refreshed bar draws "current" in three more rules
  // (the row's text colour, the row's indicator bar, the tinted item inside a menu), and each of
  // them would otherwise pass the attendance sections by: they are never router-link-active.
  it('marks the current entry wherever an active one is marked: on the row, by its indicator, and inside a menu', async () => {
    const style = await shellStyle()
    // The declarations of the rule whose selector list contains `selectors`, consecutively.
    const body = (selectors: string): string => {
      const at = style.indexOf(selectors)
      if (at < 0) return ''
      const open = style.indexOf('{', at)
      return style.slice(open + 1, style.indexOf('}', open))
    }

    // On the row (the attendance-focused bar draws the sections as direct links).
    expect(body('.nav-links > .nav-link.router-link-active,\n.nav-links > .nav-link.nav-link--current,\n')).toMatch(/color:\s*var\(--ms-color-primary\);/)
    expect(body('.nav-links > .nav-link.router-link-active::after,\n.nav-links > .nav-link.nav-link--current::after,\n')).toMatch(/transform:\s*scaleX\(1\);/)
    // Inside a menu (the platform bar's 考勤 menu).
    const inMenu = body('.shell-nav-menu__panel .nav-link.router-link-active,\n.shell-nav-menu__panel .nav-link.nav-link--current {')
    expect(inMenu).toMatch(/background-color:\s*var\(--el-color-primary-light-9\);/)
    expect(inMenu).toMatch(/color:\s*var\(--el-color-primary-dark-2\);/)
  })

  it('leaves the class the router is pointed at without any style of its own', async () => {
    const source = await readFile(resolve(process.cwd(), 'src/App.vue'), 'utf8')
    const style = await shellStyle()

    // The template does point the router's classes at it (so they land on nothing styled)...
    expect(source.split('active-class="nav-link--route-match"').length - 1).toBe(4)
    // ...and no selector in the shell or in the menu component mentions it.
    expect(style).not.toContain('nav-link--route-match')
    const menuSource = await readFile(resolve(process.cwd(), 'src/components/layout/ShellNavMenu.vue'), 'utf8')
    expect(menuSource).not.toContain('nav-link--route-match')
  })
})

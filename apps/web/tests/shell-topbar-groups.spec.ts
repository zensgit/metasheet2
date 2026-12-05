/**
 * The application shell's top bar: what sits on the always-visible row, what lives in the two
 * grouped menus, when a menu's trigger renders at all, which route highlights which trigger, and
 * the account menu at the right.
 *
 * WHY THIS FILE EXISTS. The platform-mode bar used to be a flat run of up to twenty-odd links in a
 * container that scrolled sideways with its scrollbar hidden, so an administrator saw the first
 * seven and nothing told them the rest existed. The entries were regrouped (2026-12-05) WITHOUT
 * touching any entry's gate. Moving a link is exactly the kind of edit that silently changes who
 * sees it, so the gate of every moved entry is re-derived here from an independent oracle, over
 * every combination of the gates.
 *
 * The real `App.vue` is mounted. `vue-router` is replaced by `{ useRoute }` ALONE, as in every
 * other shell spec: the menu component must not need anything else from the router.
 */
/* eslint-disable vue/one-component-per-file -- Tests mount isolated apps with local component stubs. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { existsSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { computed, createApp, h, nextTick, ref, type App as VueApp, type Component } from 'vue'
import App from '../src/App.vue'
import { truncateAccountIdentity } from '../src/utils/accountIdentityDisplay'

type PluginNavItem = { id: string; label: string; path: string; order: number }
type BatchTransferCapability = 'granted' | 'denied' | 'unavailable' | 'pending'

const shell = await vi.hoisted(async () => {
  const vue = await import('vue')
  return {
    route: vue.reactive({
      path: '/apps',
      fullPath: '/apps',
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
      batchTransfer: 'denied' as BatchTransferCapability,
      attendanceFocused: false,
      plmFocused: false,
    },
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

// The same four members every other shell spec stubs `useAuth` with. A snapshot here has a `name`
// only when a test puts one in.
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

// The 批量转交 entry decides for itself whether it renders, from the server's own answer.
vi.mock('../src/approvals/useApprovalAdminCapability', () => ({
  useApprovalAdminCapability: () => ref(shell.state.batchTransfer),
}))

// The two badges have their own specs (approvalNavTodoBadge, tasks-nav-badge, tasks-badge-m4).
// Here they are inert markers, so this file makes no request and opens no socket.
vi.mock('../src/approvals/components/ApprovalTodoBadge.vue', () => ({
  default: { name: 'ApprovalTodoBadge', render: () => h('span', { 'data-stub': 'approval-badge' }) },
}))
vi.mock('../src/tasks/TasksTodoBadge.vue', () => ({
  default: { name: 'TasksTodoBadge', render: () => h('span', { 'data-stub': 'tasks-badge' }) },
}))

const PLUGINS: PluginNavItem[] = [
  { id: 'board', label: '质量看板', path: '/p/plugin-demo-quality/board', order: 10 },
  { id: 'ledger', label: '设备台账', path: '/p/plugin-demo-equipment/ledger', order: 20 },
]

type Gates = {
  users: boolean
  scope: boolean
  permissionSources: boolean
  integration: boolean
  plm: boolean
  attendanceAdmin: boolean
  plugins: boolean
  batchTransfer: boolean
}

const NO_GATES: Gates = {
  users: false,
  scope: false,
  permissionSources: false,
  integration: false,
  plm: false,
  attendanceAdmin: false,
  plugins: false,
  batchTransfer: false,
}

const ALL_GATES: Gates = {
  users: true,
  scope: true,
  permissionSources: true,
  integration: true,
  plm: true,
  attendanceAdmin: true,
  plugins: true,
  batchTransfer: true,
}

/** What the organization menu must contain for these gates. Written from the gates, not the DOM. */
function expectedOrganizationMembers(gates: Gates): string[] {
  return [
    ...(gates.users ? ['/admin/users', '/admin/roles'] : []),
    ...(gates.scope ? ['/admin/role-delegation'] : []),
    ...(gates.permissionSources ? ['/admin/permissions'] : []),
  ]
}

/** What the 更多 menu must contain for these gates. Written from the gates, not the DOM. */
function expectedMoreMembers(gates: Gates): string[] {
  return [
    ...(gates.plugins ? PLUGINS.map((item) => item.path) : []),
    ...(gates.integration ? ['/integrations/workbench'] : []),
    ...(gates.plm ? ['/plm', '/plm/audit'] : []),
    ...(gates.users ? ['/admin/audit', '/admin/automation-executions', '/approvals/metrics'] : []),
    // The entry is mounted only for `canManageUsers`, and then renders only on the server's yes.
    ...(gates.users && gates.batchTransfer ? ['/approvals/batch-transfer'] : []),
    ...(gates.attendanceAdmin ? ['/admin/plugins'] : []),
  ]
}

function applyGates(gates: Gates): void {
  shell.capabilities.loaded = true
  shell.capabilities.isPlatformAdmin = gates.users
  shell.capabilities.canManageScope = gates.scope
  shell.capabilities.canManagePermissions = gates.permissionSources
  if (gates.integration) shell.state.permissions.add('integration:write')
  else shell.state.permissions.delete('integration:write')
  if (gates.plm) shell.state.features.add('plm')
  else shell.state.features.delete('plm')
  if (gates.attendanceAdmin) shell.state.features.add('attendanceAdmin')
  else shell.state.features.delete('attendanceAdmin')
  shell.pluginNavItems.value = gates.plugins ? PLUGINS : []
  shell.state.batchTransfer = gates.batchTransfer ? 'granted' : 'denied'
}

/** Everything on: the principal the layout was measured with. */
function applyFullAdministrator(): void {
  applyGates(ALL_GATES)
  for (const feature of ['attendance', 'workflow', 'tasks']) shell.state.features.add(feature)
  for (const permission of ['approvals:read', 'tasks:read']) shell.state.permissions.add(permission)
  shell.state.snapshot = {
    email: 'admin.user@example.test',
    roles: ['admin'],
    permissions: ['stock-prep:read'],
    isAdmin: true,
  }
}

let app: VueApp<Element> | null = null
let container: HTMLDivElement | null = null

async function flush(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function mountShell(): Promise<HTMLElement> {
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp(App as Component)
  app.component('RouterView', { render: () => h('div') })
  app.component('RouterLink', {
    props: { to: { type: [String, Object], default: '' } },
    render() {
      return h('a', { href: this.$props.to }, this.$slots.default ? this.$slots.default() : [])
    },
  })
  app.mount(container)
  await flush()
  return container
}

function unmountShell(): void {
  if (app) app.unmount()
  if (container) container.remove()
  app = null
  container = null
}

function menu(root: ParentNode, id: string): HTMLElement | null {
  return root.querySelector<HTMLElement>(`[data-shell-nav-menu="${id}"]`)
}

function trigger(root: ParentNode, id: string): HTMLButtonElement | null {
  return root.querySelector<HTMLButtonElement>(`[data-shell-nav-menu-trigger="${id}"]`)
}

function memberLinks(root: ParentNode, id: string): Array<{ href: string | null; text: string }> {
  const panel = menu(root, id)?.querySelector('[data-shell-nav-menu-panel]')
  if (!panel) return []
  return Array.from(panel.querySelectorAll('a')).map((anchor) => ({
    href: anchor.getAttribute('href'),
    text: (anchor.textContent ?? '').trim(),
  }))
}

function memberHrefs(root: ParentNode, id: string): string[] {
  return memberLinks(root, id).map((link) => link.href ?? '')
}

/** The direct children of `.nav-links`, in order: what a person sees without opening anything. */
function alwaysVisibleRow(root: ParentNode): string[] {
  const links = root.querySelector('.nav-links')
  if (!links) return []
  return Array.from(links.children).map((child) => {
    const menuId = child.getAttribute('data-shell-nav-menu')
    if (menuId) return `menu:${menuId}`
    if (child.tagName === 'A') return `a:${child.getAttribute('href')}`
    return `${child.tagName.toLowerCase()}.${child.className}`
  })
}

function activeTriggers(root: ParentNode): string[] {
  return Array.from(root.querySelectorAll('.shell-nav-menu__trigger--active'))
    .map((el) => el.getAttribute('data-shell-nav-menu-trigger') ?? '')
}

function isExpanded(root: ParentNode, id: string): boolean {
  return trigger(root, id)?.getAttribute('aria-expanded') === 'true'
}

function pointerClick(el: Element): void {
  el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
}

async function goTo(path: string): Promise<void> {
  shell.route.path = path
  shell.route.fullPath = path
  await flush()
}

beforeEach(() => {
  shell.route.path = '/apps'
  shell.route.fullPath = '/apps'
  shell.route.meta = { requiresAuth: true }
  shell.locale.value = 'zh-CN'
  shell.state.features = new Set()
  shell.state.permissions = new Set()
  shell.state.token = 'session-token'
  shell.state.snapshot = { email: 'user@example.test', roles: [], permissions: [], isAdmin: false }
  shell.state.attendanceFocused = false
  shell.state.plmFocused = false
  applyGates(NO_GATES)
})

afterEach(() => {
  unmountShell()
  vi.clearAllMocks()
})

describe('top bar: what is always visible and what is grouped', () => {
  it('keeps the daily entries on the always-visible row and puts the rest in two menus', async () => {
    applyFullAdministrator()
    const root = await mountShell()

    expect(alwaysVisibleRow(root)).toEqual([
      'a:/attendance',
      'a:/apps',
      'a:/multitable',
      'a:/workflows',
      'span.nav-approvals',
      'a:/todo',
      'span.nav-tasks',
      'a:/stock-prep',
      'menu:organization',
      'menu:more',
    ])

    expect(memberLinks(root, 'organization')).toEqual([
      { href: '/admin/users', text: '成员与授权' },
      { href: '/admin/roles', text: '角色' },
      { href: '/admin/role-delegation', text: '管理范围' },
      { href: '/admin/permissions', text: '权限来源与例外' },
    ])

    expect(memberLinks(root, 'more')).toEqual([
      { href: '/p/plugin-demo-quality/board', text: '质量看板' },
      { href: '/p/plugin-demo-equipment/ledger', text: '设备台账' },
      { href: '/integrations/workbench', text: '数据工厂' },
      { href: '/plm', text: 'PLM' },
      { href: '/plm/audit', text: 'PLM 审计' },
      { href: '/admin/audit', text: '管理审计' },
      { href: '/admin/automation-executions', text: '自动化运行' },
      { href: '/approvals/metrics', text: '审批 SLA' },
      { href: '/approvals/batch-transfer', text: '批量转交' },
      { href: '/admin/plugins', text: '插件' },
    ])
  })

  it('names the two triggers, and keeps the full group name as the organization menu\'s accessible name', async () => {
    applyFullAdministrator()
    const zh = await mountShell()
    expect(trigger(zh, 'organization')?.textContent?.trim()).toBe('组织与权限')
    expect(trigger(zh, 'more')?.textContent?.trim()).toBe('更多')
    expect(menu(zh, 'organization')?.querySelector('[role="menu"]')?.getAttribute('aria-label')).toBe('组织与权限')
    unmountShell()

    // In English the full group name does not fit the always-visible row at 1280px, so the trigger
    // is shortened; the menu is still named in full for assistive technology.
    shell.locale.value = 'en'
    const en = await mountShell()
    expect(trigger(en, 'organization')?.textContent?.trim()).toBe('Organization')
    expect(trigger(en, 'more')?.textContent?.trim()).toBe('More')
    expect(menu(en, 'organization')?.querySelector('[role="menu"]')?.getAttribute('aria-label'))
      .toBe('Organization and permissions')
  })

  it('never puts an approvals, todo, tasks or stock-preparation entry inside a menu', async () => {
    applyFullAdministrator()
    const root = await mountShell()

    for (const href of ['/attendance', '/apps', '/multitable', '/workflows', '/approvals', '/todo', '/tasks', '/stock-prep']) {
      const anchor = root.querySelector(`.nav-links a[href="${href}"]`)
      expect(anchor, href).toBeTruthy()
      expect(anchor?.closest('[data-shell-nav-menu-panel]'), href).toBeNull()
    }
    // The badge pairs stay single flex items of the row itself, each holding exactly its own link
    // with the badge as that link's SIBLING (the P1b contract; the badges' own specs pin the rest).
    for (const [selector, href, stub] of [
      ['.nav-approvals', '/approvals', 'approval-badge'],
      ['.nav-tasks', '/tasks', 'tasks-badge'],
    ] as const) {
      const pair = root.querySelector(selector) as HTMLElement
      expect(pair.parentElement?.classList.contains('nav-links')).toBe(true)
      expect(Array.from(pair.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toEqual([href])
      const badge = pair.querySelector(`[data-stub="${stub}"]`) as HTMLElement
      expect(badge.parentElement).toBe(pair)
      expect(pair.querySelector('a')?.contains(badge)).toBe(false)
    }
  })

  it('keeps every member in the document while its menu is closed', async () => {
    applyFullAdministrator()
    const root = await mountShell()

    for (const id of ['organization', 'more', 'account']) {
      const panel = menu(root, id)?.querySelector('[data-shell-nav-menu-panel]') as HTMLElement
      expect(isExpanded(root, id), id).toBe(false)
      expect(panel.style.display, id).toBe('none')
      expect(panel.querySelectorAll('a, button').length, id).toBeGreaterThan(0)
    }
  })

  it('an ordinary member of staff sees no grouped menu at all', async () => {
    shell.state.features.add('attendance')
    shell.state.permissions.add('approvals:read')
    const root = await mountShell()

    expect(alwaysVisibleRow(root)).toEqual(['a:/attendance', 'a:/apps', 'a:/multitable', 'span.nav-approvals', 'a:/todo'])
    expect(menu(root, 'organization')).toBeNull()
    expect(menu(root, 'more')).toBeNull()
    expect(root.querySelector('nav')?.textContent).not.toContain('组织与权限')
    expect(root.querySelector('nav')?.textContent).not.toContain('更多')
  })

  it('renders no grouped menu in the two focused product modes, and still renders the account menu', async () => {
    applyFullAdministrator()
    shell.state.attendanceFocused = true
    const attendance = await mountShell()
    expect(menu(attendance, 'organization')).toBeNull()
    expect(menu(attendance, 'more')).toBeNull()
    expect(menu(attendance, 'account')).toBeTruthy()
    unmountShell()

    shell.state.attendanceFocused = false
    shell.state.plmFocused = true
    const plm = await mountShell()
    expect(menu(plm, 'organization')).toBeNull()
    expect(menu(plm, 'more')).toBeNull()
    expect(menu(plm, 'account')).toBeTruthy()
  })
})

describe('top bar: every moved entry keeps its own gate', () => {
  const dimensions: Array<keyof Gates> = [
    'users', 'scope', 'permissionSources', 'integration', 'plm', 'attendanceAdmin', 'plugins', 'batchTransfer',
  ]
  const combinations: Gates[] = Array.from({ length: 2 ** dimensions.length }, (_, mask) => {
    const gates = { ...NO_GATES }
    dimensions.forEach((key, bit) => { gates[key] = (mask & (1 << bit)) !== 0 })
    return gates
  })

  it(`holds over all ${2 ** dimensions.length} gate combinations: exact members, and a trigger exactly when it has one`, async () => {
    expect(combinations).toHaveLength(256)
    let withOrganization = 0
    let withMore = 0

    for (const gates of combinations) {
      applyGates(gates)
      const root = await mountShell()
      const label = JSON.stringify(gates)

      const organization = expectedOrganizationMembers(gates)
      expect(memberHrefs(root, 'organization'), `organization members for ${label}`).toEqual(organization)
      expect(menu(root, 'organization') !== null, `organization trigger for ${label}`).toBe(organization.length > 0)

      const more = expectedMoreMembers(gates)
      expect(memberHrefs(root, 'more'), `more members for ${label}`).toEqual(more)
      expect(menu(root, 'more') !== null, `more trigger for ${label}`).toBe(more.length > 0)

      // None of the grouped entries may also be loose on the row.
      const loose = Array.from(root.querySelectorAll('.nav-links > a')).map((a) => a.getAttribute('href'))
      expect(loose, `loose row entries for ${label}`).toEqual(['/apps', '/multitable'])

      if (organization.length > 0) withOrganization += 1
      if (more.length > 0) withMore += 1
      unmountShell()
    }

    // The loop is not vacuous in either direction. Organization is empty only when its three
    // gates are all off (2^5 of the 256); 更多 is empty only when its five are (2^3) — the
    // 批量转交 answer is deliberately not one of them.
    expect(withOrganization).toBe(256 - 32)
    expect(withMore).toBe(256 - 8)
  })

  it('does not let the self-gating 批量转交 entry be what makes a menu appear', async () => {
    // The server says yes, but this principal is not a platform administrator: the entry is not
    // even mounted, and nothing else is granted, so there is no menu.
    applyGates({ ...NO_GATES, batchTransfer: true })
    const without = await mountShell()
    expect(menu(without, 'more')).toBeNull()
    expect(without.querySelector('[data-testid="nav-approval-batch-transfer"]')).toBeNull()
    unmountShell()

    // A platform administrator the server refuses, or cannot answer for: the menu is there because
    // of the three links that share the entry's `canManageUsers` conjunct, and the entry is absent.
    for (const answer of ['denied', 'unavailable', 'pending'] as const) {
      applyGates({ ...NO_GATES, users: true })
      shell.state.batchTransfer = answer
      const root = await mountShell()
      expect(memberHrefs(root, 'more'), answer).toEqual(['/admin/audit', '/admin/automation-executions', '/approvals/metrics'])
      expect(root.querySelector('[data-testid="nav-approval-batch-transfer"]'), answer).toBeNull()
      unmountShell()
    }
  })

  it('shows nothing administrative while the capability answer is still unknown', async () => {
    applyFullAdministrator()
    shell.capabilities.loaded = false
    const root = await mountShell()

    expect(menu(root, 'organization')).toBeNull()
    // What does not depend on that answer is unaffected.
    expect(memberHrefs(root, 'more')).toEqual([
      '/p/plugin-demo-quality/board',
      '/p/plugin-demo-equipment/ledger',
      '/integrations/workbench',
      '/plm',
      '/plm/audit',
      '/admin/plugins',
    ])
  })
})

describe('top bar: which trigger is highlighted', () => {
  it('highlights exactly the menu that owns the current route, for every member link it renders', async () => {
    applyFullAdministrator()
    const root = await mountShell()

    const owners: Array<[string, string]> = []
    for (const id of ['organization', 'more', 'account']) {
      for (const href of memberHrefs(root, id)) owners.push([id, href])
    }
    // 4 organization + 10 more + 2 account links: a missing link here would mean the walk below
    // silently skipped it.
    expect(owners).toHaveLength(16)

    for (const [id, href] of owners) {
      await goTo(href)
      expect(activeTriggers(root), href).toEqual([id])
    }
  })

  it('treats a page under a member route as that member', async () => {
    applyFullAdministrator()
    const root = await mountShell()

    await goTo('/admin/users/u-001')
    expect(activeTriggers(root)).toEqual(['organization'])
    await goTo('/p/plugin-demo-quality/board/detail')
    expect(activeTriggers(root)).toEqual(['more'])
  })

  it('highlights no trigger on a route that is on the always-visible row or nowhere in the bar', async () => {
    applyFullAdministrator()
    const root = await mountShell()

    for (const path of ['/attendance', '/apps', '/multitable', '/workflows', '/approvals', '/todo', '/tasks', '/stock-prep', '/home', '/administrator', '/plmx']) {
      await goTo(path)
      expect(activeTriggers(root), path).toEqual([])
    }
  })
})

describe('top bar: a navigation closes an open menu', () => {
  // Each menu is wired to the route separately in the template, so each is checked: a menu that
  // stays open across a navigation covers the page it has just taken the person to.
  it.each([
    ['organization', '/admin/roles'],
    ['more', '/plm'],
    ['account', '/settings'],
  ] as const)('closes the open %s menu when the route changes', async (menuId, destination) => {
    applyFullAdministrator()
    const root = await mountShell()

    pointerClick(trigger(root, menuId) as HTMLButtonElement)
    await flush()
    expect(isExpanded(root, menuId)).toBe(true)

    await goTo(destination)
    expect(isExpanded(root, menuId)).toBe(false)
  })

  it('has at most one menu open: opening another closes the first', async () => {
    applyFullAdministrator()
    const root = await mountShell()

    pointerClick(trigger(root, 'organization') as HTMLButtonElement)
    await flush()
    expect(isExpanded(root, 'organization')).toBe(true)

    // A real click on another trigger starts with a press on it, which is outside the open menu.
    const other = trigger(root, 'account') as HTMLButtonElement
    other.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, cancelable: true }))
    pointerClick(other)
    await flush()

    expect(isExpanded(root, 'organization')).toBe(false)
    expect(isExpanded(root, 'account')).toBe(true)
  })
})

describe('top bar: the account menu', () => {
  it('shows the display name on the trigger, with the name and e-mail in the title', async () => {
    shell.state.snapshot = { email: 'user@example.test', name: '示例用户', roles: [], permissions: [], isAdmin: false }
    const root = await mountShell()

    const identity = trigger(root, 'account')?.querySelector('.nav-user') as HTMLElement
    expect(identity.textContent).toBe('示例用户')
    expect(identity.getAttribute('title')).toBe('示例用户 (user@example.test)')
    // The trigger shows the name, not the address.
    expect(trigger(root, 'account')?.textContent).not.toContain('user@example.test')
  })

  it('re-reads the identity on navigation, the way the e-mail is re-read', async () => {
    const root = await mountShell()
    expect(trigger(root, 'account')?.querySelector('.nav-user')?.textContent).toBe('user@example.test')

    // The session finished loading (a sign-in just completed, say) and then the route changed.
    shell.state.snapshot = { email: 'user@example.test', name: '示例用户', roles: [], permissions: [], isAdmin: false }
    await goTo('/multitable')

    expect(trigger(root, 'account')?.querySelector('.nav-user')?.textContent).toBe('示例用户')
  })

  it('shows a name that only becomes known when the session probe of the shell settles, without a navigation', async () => {
    let settle!: () => void
    shell.loadProductFeatures.mockImplementationOnce(() => new Promise<undefined>((resolve) => {
      settle = () => resolve(undefined)
    }))
    const root = await mountShell()
    expect(trigger(root, 'account')?.querySelector('.nav-user')?.textContent).toBe('user@example.test')

    shell.state.snapshot = { email: 'user@example.test', name: '示例用户', roles: [], permissions: [], isAdmin: false }
    await flush()
    // Nothing has told the shell yet.
    expect(trigger(root, 'account')?.querySelector('.nav-user')?.textContent).toBe('user@example.test')

    settle()
    await flush()

    expect(trigger(root, 'account')?.querySelector('.nav-user')?.textContent).toBe('示例用户')
  })

  it('lists the name and, under it, the e-mail at the top of the panel', async () => {
    shell.state.snapshot = { email: 'user@example.test', name: '示例用户', roles: [], permissions: [], isAdmin: false }
    const root = await mountShell()

    const account = menu(root, 'account') as HTMLElement
    expect(account.querySelector('.nav-account__name')?.textContent).toBe('示例用户')
    expect(account.querySelector('.nav-account__email')?.textContent).toBe('user@example.test')
    // Identity lines are not menu items: they sit outside the element with role="menu".
    expect(account.querySelector('[role="menu"] .nav-account__identity')).toBeNull()
  })

  it('falls back to the truncated e-mail when no name is known', async () => {
    const longEmail = 'synth-w4w7-853b767f-u01@w4w7-soak.synthetic'
    for (const name of [undefined, '', '   ', null, 42]) {
      shell.state.snapshot = { email: longEmail, name, roles: [], permissions: [], isAdmin: false }
      const root = await mountShell()
      const identity = trigger(root, 'account')?.querySelector('.nav-user') as HTMLElement
      expect(identity.textContent, String(name)).toBe('…853b767f-u01')
      expect(identity.textContent, String(name)).toBe(truncateAccountIdentity(longEmail))
      expect(identity.getAttribute('title'), String(name)).toBe(longEmail)
      // One identity line only: the address is not repeated as its own secondary line.
      const account = menu(root, 'account') as HTMLElement
      expect(account.querySelector('.nav-account__name')?.textContent, String(name)).toBe(longEmail)
      expect(account.querySelector('.nav-account__email'), String(name)).toBeNull()
      unmountShell()
    }
  })

  it('still renders the menu, under a generic label, for a session with neither a name nor an e-mail', async () => {
    shell.state.snapshot = { email: '', roles: [], permissions: [], isAdmin: false }
    const zh = await mountShell()
    const account = menu(zh, 'account') as HTMLElement
    // Signing out must stay reachable for every signed-in session.
    expect(account).toBeTruthy()
    expect(zh.querySelector('.nav-user')).toBeNull()
    expect(trigger(zh, 'account')?.textContent?.trim()).toBe('账户')
    expect(account.querySelector('.nav-account__identity')).toBeNull()
    expect(Array.from(account.querySelectorAll('button')).some((b) => b.textContent?.includes('退出登录'))).toBe(true)
    unmountShell()

    shell.locale.value = 'en'
    const en = await mountShell()
    expect(trigger(en, 'account')?.textContent?.trim()).toBe('Account')
  })

  it('holds 我的委托, 我的会话 and 退出登录, in that order, as menu items', async () => {
    shell.state.permissions.add('approvals:read')
    const root = await mountShell()

    const items = Array.from((menu(root, 'account') as HTMLElement).querySelectorAll('[role="menu"] [role="menuitem"]'))
    expect(items.map((item) => [item.tagName, item.getAttribute('href'), item.textContent?.trim()])).toEqual([
      ['A', '/my-delegation', '我的委托'],
      ['A', '/settings', '我的会话'],
      ['BUTTON', null, '退出登录'],
    ])
    expect(items[0].getAttribute('data-testid')).toBe('nav-my-delegation')
  })

  it('keeps 我的委托 behind approvals:read', async () => {
    const root = await mountShell()

    expect(root.querySelector('[data-testid="nav-my-delegation"]')).toBeNull()
    expect(memberHrefs(root, 'account')).toEqual(['/settings'])
  })

  it('has moved the language choice off the bar and into the account menu', async () => {
    const root = await mountShell()

    const switchers = root.querySelectorAll('[data-testid="locale-switcher"]')
    expect(switchers).toHaveLength(1)
    const select = switchers[0] as HTMLSelectElement
    expect(select.tagName).toBe('SELECT')
    expect(select.classList.contains('nav-locale__select')).toBe(true)
    expect(select.value).toBe('zh-CN')
    expect(Array.from(select.options).map((option) => option.value)).toEqual(['en', 'zh-CN'])

    const panel = menu(root, 'account')?.querySelector('[data-shell-nav-menu-panel]') as HTMLElement
    expect(panel.contains(select)).toBe(true)
    // Closed panel: nothing about language is on the bar itself.
    expect(panel.style.display).toBe('none')
    // A form control is not a menu item.
    expect(select.closest('[role="menu"]')).toBeNull()
  })

  it('applies a language picked in the account menu', async () => {
    const root = await mountShell()
    const select = root.querySelector('[data-testid="locale-switcher"]') as HTMLSelectElement

    select.value = 'en'
    select.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()

    expect(shell.setLocale).toHaveBeenCalledTimes(1)
    expect(shell.setLocale).toHaveBeenCalledWith('en')
  })

  it('highlights the account trigger on its own pages', async () => {
    shell.state.permissions.add('approvals:read')
    const root = await mountShell()

    await goTo('/settings')
    expect(activeTriggers(root)).toEqual(['account'])
    await goTo('/my-delegation')
    expect(activeTriggers(root)).toEqual(['account'])
  })

  it('renders nothing in the account area for a signed-out shell', async () => {
    shell.state.token = null
    const root = await mountShell()

    const actions = root.querySelector('.nav-actions') as HTMLElement
    expect(actions.children).toHaveLength(0)
    expect(root.querySelector('[data-testid="locale-switcher"]')).toBeNull()
  })

  it('leaves the place for an enterprise chip empty: the account menu is the only thing in the account area', async () => {
    const root = await mountShell()

    const actions = root.querySelector('.nav-actions') as HTMLElement
    expect(Array.from(actions.children).map((child) => child.getAttribute('data-shell-nav-menu'))).toEqual(['account'])
  })
})

describe('top bar: who gives way when the bar is tight (stylesheet contract)', () => {
  // jsdom lays nothing out, so the BEHAVIOUR here was measured in a real browser (Chromium, every
  // gate open, zh and en, 390px to 1920px): the name in the account trigger shrinks first, down
  // to 14ch, and only then does the row of entries wrap; nothing is ever cut off and the page
  // never scrolls sideways. What this pins is the handful of declarations that behaviour rests
  // on, so that an edit which silently undoes it (the row scrolling again, the account area
  // refusing to shrink, the name losing its floor) fails here instead of on someone's screen.
  function resolveWebFile(relativePath: string): string {
    const candidates = [resolve(process.cwd(), relativePath), resolve(process.cwd(), 'apps/web', relativePath)]
    return candidates.find((candidate) => existsSync(candidate)) ?? candidates[0]
  }

  // The shell's stylesheet with its comments removed: the comments explain these very rules and
  // would otherwise match the words being looked for.
  async function shellStyle(): Promise<string> {
    const source = await readFile(resolveWebFile('src/App.vue'), 'utf8')
    const style = source.match(/<style>([\s\S]*?)<\/style>/)?.[1] ?? ''
    return style.replace(/\/\*[\s\S]*?\*\//g, '')
  }

  // The declarations of the rule whose selector is exactly `selector` (at the top level of the
  // stylesheet, not inside a media query).
  function rule(style: string, selector: string): string {
    const lines = style.split('\n')
    const start = lines.findIndex((line) => line === `${selector} {`)
    if (start < 0) return ''
    const end = lines.findIndex((line, index) => index > start && line === '}')
    return lines.slice(start + 1, end < 0 ? undefined : end).join('\n')
  }

  it('reserves the account trigger at a 14ch name and lets it take the free space first', async () => {
    const style = await shellStyle()
    const actions = rule(style, '.nav-actions')
    const account = rule(style, '.nav-actions > .nav-account')
    const accountTrigger = rule(style, '.nav-account > .shell-nav-menu__trigger')
    const name = rule(style, '.nav-user')

    // The account area never shrinks below what it reserves and outgrows the entries 1000 : 1.
    expect(actions).toMatch(/flex:\s*1000 0 auto;/)
    expect(actions).toMatch(/justify-content:\s*flex-end;/)
    expect(actions).not.toMatch(/overflow/)
    // What it reserves: the trigger around a 14ch name; growth stops at the content.
    expect(account).toMatch(/width:\s*calc\(14ch \+ 38px\);/)
    expect(account).toMatch(/max-width:\s*max-content;/)
    expect(account).toMatch(/flex:\s*1 0 auto;/)
    // The trigger and the name inside it may shrink, and the name ends in an ellipsis.
    expect(accountTrigger).toMatch(/flex:\s*0 1 auto;/)
    expect(accountTrigger).toMatch(/min-width:\s*0;/)
    expect(name).toMatch(/flex:\s*0 1 auto;/)
    expect(name).toMatch(/min-width:\s*0;/)
    expect(name).toMatch(/max-width:\s*240px;/)
    expect(name).toMatch(/overflow:\s*hidden;/)
    expect(name).toMatch(/text-overflow:\s*ellipsis;/)
  })

  it('wraps the entries instead of scrolling or clipping them, and lets the bar grow with a second line', async () => {
    const style = await shellStyle()
    const bar = rule(style, '.app-nav')
    const links = rule(style, '.nav-links')

    expect(links).toMatch(/flex-wrap:\s*wrap;/)
    expect(links).not.toMatch(/overflow/)
    // A fixed height would cut the second line off; the bar grows with a wrapped row.
    expect(bar).toMatch(/min-height:\s*50px;/)
    expect(bar).not.toMatch(/(?:^|\s)height:/)
    expect(bar).not.toMatch(/overflow/)
  })

  it('tightens the link padding below 1366px, which is what fits the English row on a 1280px screen', async () => {
    const style = await shellStyle()
    const tightened = style.match(/@media \(max-width: 1365px\) \{\n {2}\.nav-link \{\n([^}]+)\}/)?.[1] ?? ''

    expect(rule(style, '.nav-link')).toMatch(/padding:\s*8px 12px;/)
    expect(tightened).toMatch(/padding:\s*8px 10px;/)
  })
})

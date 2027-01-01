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
import { computed, createApp, defineComponent, h, nextTick, reactive, ref, triggerRef, type App as VueApp, type Component } from 'vue'
import App from '../src/App.vue'
import AssistantLauncher from '../src/components/AssistantLauncher.vue'
import { resolveAccountAvatarTone } from '../src/utils/accountAvatar'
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
    accountDisplayChange: vue.shallowRef<void>(),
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
    accountDisplayChange: shell.accountDisplayChange,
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
    ...(gates.users ? ['/admin/users', '/admin/org-profile', '/admin/roles'] : []),
    ...(gates.scope ? ['/admin/role-delegation'] : []),
    ...(gates.permissionSources ? ['/admin/permissions'] : []),
  ]
}

/** What the 更多 menu must contain for these gates. Written from the gates, not the DOM. */
function expectedMoreMembers(gates: Gates): string[] {
  return [
    // The app catalog has no gate (it had none on the row either), so it is always the first member.
    '/apps',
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

async function mountShell(routeView: Component = { render: () => h('div') }): Promise<HTMLElement> {
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp(App as Component)
  app.component('RouterView', routeView)
  app.component('RouterLink', defineComponent({
    props: { to: { type: [String, Object], default: '' } },
    render() {
      return h('a', { href: this.$props.to }, this.$slots.default ? this.$slots.default() : [])
    },
  }))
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
  vi.unstubAllEnvs()
  vi.clearAllMocks()
})

describe('top bar: what is always visible and what is grouped', () => {
  it('groups work entries and keeps the existing business menus', async () => {
    applyFullAdministrator()
    const root = await mountShell()

    // 考勤 is on the row as before; it is the menu of the attendance sections now
    // (shell-attendance-nav.spec.ts), where it used to be a single link.
    expect(alwaysVisibleRow(root)).toEqual([
      'menu:attendance',
      'a:/multitable',
      'a:/workflows',
      'div.work-center-nav',
      'a:/stock-prep',
      'menu:organization',
      'menu:more',
    ])

    expect(memberLinks(root, 'organization')).toEqual([
      { href: '/admin/users', text: '成员与授权' },
      { href: '/admin/org-profile', text: '企业信息' },
      { href: '/admin/roles', text: '角色' },
      { href: '/admin/role-delegation', text: '管理范围' },
      { href: '/admin/permissions', text: '权限来源与例外' },
    ])

    expect(memberLinks(root, 'more')).toEqual([
      { href: '/apps', text: '应用' },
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

  it('keeps direct access to the work center and stock preparation with shortcuts in the menu', async () => {
    applyFullAdministrator()
    const root = await mountShell()

    for (const href of ['/multitable', '/workflows', '/stock-prep']) {
      const anchor = root.querySelector(`.nav-links a[href="${href}"]`)
      expect(anchor, href).toBeTruthy()
      expect(anchor?.closest('[data-shell-nav-menu-panel]'), href).toBeNull()
    }
    const center = root.querySelector('.nav-links > .work-center-nav')!
    expect(center.querySelector(':scope > a')?.getAttribute('href')).toBe('/todo')
    expect(memberHrefs(root, 'work-center')).toEqual(['/todo', '/approvals', '/tasks'])
    expect(center.querySelector('button button')).toBeNull()
    expect(center.querySelector('[data-stub="tasks-badge"]')?.closest('a')).toBeNull()
  })

  // Owner request (2026-12-05): 应用 leaves the always-visible row. The brand already goes to 我的应用
  // (/home), but that page lists a person's apps without linking to the catalog (/apps), and the
  // only other link to it is the way back from inside an app, so the catalog keeps exactly one
  // entry in the bar: in 更多.
  it('puts the app catalog in 更多, first in its first group, and nowhere on the row', async () => {
    applyFullAdministrator()
    const root = await mountShell()

    const catalog = root.querySelectorAll('nav a[href="/apps"]')
    expect(catalog).toHaveLength(1)
    const entry = catalog[0] as HTMLElement
    expect(entry.closest('[data-shell-nav-menu]')).toBe(menu(root, 'more'))
    expect(entry.parentElement?.classList.contains('nav-links')).toBe(false)
    expect(entry.getAttribute('role')).toBe('menuitem')
    expect(entry.getAttribute('data-testid')).toBe('nav-apps')
    expect(entry.textContent?.trim()).toBe('应用')
    const firstGroup = menu(root, 'more')?.querySelector('[role="menu"] > [role="group"]')
    expect(firstGroup?.querySelector('a')).toBe(entry)
    expect(alwaysVisibleRow(root)).not.toContain('a:/apps')
  })

  it('heads each group of 更多 with a small title, named once for assistive technology', async () => {
    applyFullAdministrator()
    const zh = await mountShell()
    const groups = Array.from(menu(zh, 'more')?.querySelectorAll('[role="menu"] > [role="group"]') ?? [])
    expect(groups.map((group) => group.getAttribute('aria-label'))).toEqual(['业务', '数据与集成', '系统管理'])
    for (const group of groups) {
      const title = group.firstElementChild as HTMLElement
      expect(title.classList.contains('shell-nav-menu__group-title')).toBe(true)
      expect(title.getAttribute('aria-hidden')).toBe('true')
      expect(title.textContent).toBe(group.getAttribute('aria-label'))
      // The title is not something a person can land on.
      expect(title.matches('a, button, [role^="menuitem"]')).toBe(false)
      expect(group.classList.contains('shell-nav-menu__group--titled')).toBe(true)
    }
    unmountShell()

    shell.locale.value = 'en'
    const en = await mountShell()
    expect(Array.from(menu(en, 'more')?.querySelectorAll('[role="menu"] > [role="group"]') ?? [])
      .map((group) => group.getAttribute('aria-label'))).toEqual(['Business', 'Data and integration', 'Administration'])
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

  // Since 应用 moved into 更多 (2026-12-05), 更多 renders for everyone on the platform bar: for an
  // ordinary member of staff it holds the app catalog and nothing else. The organization menu is
  // still behind its own gates.
  it('an ordinary member of staff sees 更多 with the app catalog only, and no organization menu', async () => {
    shell.state.features.add('attendance')
    shell.state.permissions.add('approvals:read')
    const root = await mountShell()

    expect(alwaysVisibleRow(root)).toEqual(['menu:attendance', 'a:/multitable', 'div.work-center-nav', 'menu:more'])
    expect(menu(root, 'organization')).toBeNull()
    expect(root.querySelector('nav')?.textContent).not.toContain('组织与权限')
    expect(memberLinks(root, 'more')).toEqual([{ href: '/apps', text: '应用' }])
    expect(Array.from(menu(root, 'more')?.querySelectorAll('[role="menu"] > [role="group"]') ?? [])
      .map((group) => group.getAttribute('aria-label'))).toEqual(['业务'])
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

  it(`holds over all ${2 ** dimensions.length} gate combinations: exact members, the organization trigger exactly when it has one, 更多 always`, async () => {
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
      // 更多 always holds the app catalog, so it always renders on the platform bar.
      expect(menu(root, 'more') !== null, `more trigger for ${label}`).toBe(true)

      // None of the grouped entries may also be loose on the row (the app catalog included).
      const loose = Array.from(root.querySelectorAll('.nav-links > a')).map((a) => a.getAttribute('href'))
      expect(loose, `loose row entries for ${label}`).toEqual(['/multitable'])

      if (organization.length > 0) withOrganization += 1
      if (more.length > 1) withMore += 1
      unmountShell()
    }

    // The loop is not vacuous in either direction. Organization is empty only when its three
    // gates are all off (2^5 of the 256); 更多 holds more than the catalog unless its five gates
    // are off (2^3) — the 批量转交 answer is deliberately not one of them.
    expect(withOrganization).toBe(256 - 32)
    expect(withMore).toBe(256 - 8)
  })

  it('does not let the self-gating 批量转交 entry be what makes a group appear', async () => {
    // The server says yes, but this principal is not a platform administrator: the entry is not
    // even mounted, and nothing else is granted, so 更多 holds the app catalog alone and has no
    // administration group.
    applyGates({ ...NO_GATES, batchTransfer: true })
    const without = await mountShell()
    expect(memberHrefs(without, 'more')).toEqual(['/apps'])
    expect(menu(without, 'more')?.querySelector('[role="group"][aria-label="系统管理"]')).toBeNull()
    expect(without.querySelector('[data-testid="nav-approval-batch-transfer"]')).toBeNull()
    unmountShell()

    // A platform administrator the server refuses, or cannot answer for: the menu is there because
    // of the three links that share the entry's `canManageUsers` conjunct, and the entry is absent.
    for (const answer of ['denied', 'unavailable', 'pending'] as const) {
      applyGates({ ...NO_GATES, users: true })
      shell.state.batchTransfer = answer
      const root = await mountShell()
      expect(memberHrefs(root, 'more'), answer).toEqual(['/apps', '/admin/audit', '/admin/automation-executions', '/approvals/metrics'])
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
      '/apps',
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
    for (const id of ['work-center', 'organization', 'more', 'account']) {
      for (const href of memberHrefs(root, id)) owners.push([id, href])
    }
    // 3 work center + 5 organization + 11 more (the app catalog included) + 2 account
    // links: a missing link here would mean the walk below silently skipped it.
    expect(owners).toHaveLength(21)
    expect(owners).toContainEqual(['more', '/apps'])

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

    // (/attendance is not in this list: 考勤 is a menu, and its own spec pins when it is marked;
    // /apps is not either: the app catalog is a member of 更多, which the walk above covers.)
    for (const path of ['/multitable', '/workflows', '/stock-prep', '/home', '/administrator', '/plmx', '/appsx']) {
      await goTo(path)
      expect(activeTriggers(root), path).toEqual([])
    }
  })
})

describe('top bar: enterprise profile', () => {
  it('sits beside Members and authorization for a platform admin, in both languages', async () => {
    applyFullAdministrator()
    const zh = await mountShell()
    expect(memberLinks(zh, 'organization').slice(0, 3)).toEqual([
      { href: '/admin/users', text: '成员与授权' },
      { href: '/admin/org-profile', text: '企业信息' },
      { href: '/admin/roles', text: '角色' },
    ])
    // The more menu, the account menu, and 最近 keep their existing entries.
    expect(memberHrefs(zh, 'more')).not.toContain('/admin/org-profile')
    expect(memberHrefs(zh, 'account')).not.toContain('/admin/org-profile')
    expect(Array.from(zh.querySelectorAll('.nav-actions > :not(.nav-assistant-slot:empty)')).map((child) => child.getAttribute('data-shell-nav-menu') ?? child.getAttribute('aria-label')))
      .toEqual(['recent', '通讯录', 'account'])
    unmountShell()

    shell.locale.value = 'en'
    const en = await mountShell()
    expect(memberLinks(en, 'organization').find((link) => link.href === '/admin/org-profile'))
      .toEqual({ href: '/admin/org-profile', text: 'Enterprise Profile' })
    expect(memberLinks(en, 'organization').find((link) => link.href === '/admin/users')?.text)
      .toBe('Members and authorization')
  })

  it('highlights the organization menu on /admin/org-profile and not on similarly named routes', async () => {
    applyFullAdministrator()
    const root = await mountShell()
    expect(memberHrefs(root, 'organization')).toContain('/admin/org-profile')

    await goTo('/admin/org-profile')
    expect(activeTriggers(root)).toEqual(['organization'])
    await goTo('/admin/org-profile/history')
    expect(activeTriggers(root)).toEqual(['organization'])

    for (const path of ['/admin/org-profiles', '/admin/org-profile-settings', '/administrator/org-profile', '/org-profile']) {
      await goTo(path)
      expect(activeTriggers(root), path).toEqual([])
    }
    await goTo('/admin/users')
    expect(activeTriggers(root)).toEqual(['organization'])
    await goTo('/apps')
    expect(activeTriggers(root)).toEqual(['more'])
  })

  it('stays hidden for a member, for delegated scope, while loading, and when signed out', async () => {
    const member = await mountShell()
    expect(member.querySelector('a[href="/admin/org-profile"]')).toBeNull()
    expect(menu(member, 'organization')).toBeNull()
    unmountShell()

    applyGates({ ...NO_GATES, scope: true })
    const scope = await mountShell()
    expect(memberHrefs(scope, 'organization')).toEqual(['/admin/role-delegation'])
    expect(scope.querySelector('a[href="/admin/org-profile"]')).toBeNull()
    unmountShell()

    applyFullAdministrator()
    shell.capabilities.loaded = false
    const loading = await mountShell()
    expect(loading.querySelector('a[href="/admin/org-profile"]')).toBeNull()
    expect(menu(loading, 'organization')).toBeNull()
    unmountShell()

    shell.state.token = null
    applyGates(NO_GATES)
    const signedOut = await mountShell()
    expect(signedOut.querySelector('a[href="/admin/org-profile"]')).toBeNull()
    expect(menu(signedOut, 'organization')).toBeNull()
    expect(menu(signedOut, 'recent')).toBeNull()
    expect(menu(signedOut, 'account')).toBeNull()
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

  it.each(['organization', 'more', 'account'])('closes the hidden %s menu when entering mobile layout', async (id) => {
    const viewport = Object.assign(new EventTarget(), { matches: false })
    vi.stubGlobal('matchMedia', (query: string) =>
      query === '(max-width: 768px)' ? viewport : Object.assign(new EventTarget(), { matches: false }),
    )
    try {
      applyFullAdministrator()
      const root = await mountShell()
      const button = trigger(root, id)!
      button.focus()
      button.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
      await flush()
      expect(isExpanded(root, id)).toBe(true)
      expect(menu(root, id)?.querySelector('[data-shell-nav-menu-panel]')?.contains(document.activeElement)).toBe(true)

      viewport.matches = true
      viewport.dispatchEvent(Object.assign(new Event('change'), { matches: true }))
      await flush()
      expect(isExpanded(root, id)).toBe(false)
      expect(root.querySelector('.nav-burger')?.getAttribute('aria-expanded')).toBe('false')
      expect(root.querySelector('.app-nav--collapsed')).toBeTruthy()
      expect(document.activeElement === root.querySelector('.nav-burger')).toBe(true)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each(['stock', 'brand', 'work center'])('keeps focus visible when folding the bar from %s', async (id) => {
    const viewport = Object.assign(new EventTarget(), { matches: false })
    vi.stubGlobal('matchMedia', (query: string) =>
      query === '(max-width: 768px)' ? viewport : Object.assign(new EventTarget(), { matches: false }),
    )
    try {
      applyFullAdministrator()
      const root = await mountShell()
      const link = id === 'work center' ? trigger(root, 'work-center')!
        : root.querySelector<HTMLElement>(id === 'stock' ? '.nav-links > a[href="/stock-prep"]' : '[data-testid="nav-brand-link"]')!
      link.focus()
      expect(document.activeElement).toBe(link)
      viewport.matches = true
      viewport.dispatchEvent(new Event('change'))
      await flush()
      expect(document.activeElement).toBe(id === 'brand' ? link : root.querySelector('.nav-burger'))
      expect(root.querySelector('.nav-burger')?.getAttribute('aria-expanded')).toBe('false')
    } finally {
      vi.unstubAllGlobals()
    }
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

describe('mobile platform bar', () => {
  beforeEach(() => {
    vi.stubGlobal('matchMedia', (query: string) =>
      Object.assign(new EventTarget(), { matches: query === '(max-width: 768px)' }))
  })
  afterEach(() => vi.unstubAllGlobals())

  function tiles(root: ParentNode) {
    return Array.from(root.querySelectorAll<HTMLElement>('#nav-links a:not([role="menuitem"]), #nav-links [data-shell-nav-menu-trigger]'))
  }

  function panelFor(root: ParentNode, id: string) {
    return document.getElementById(trigger(root, id)!.getAttribute('aria-controls')!)!
  }

  it('folds everything except the brand, title, to-dos and toggle, in one row', async () => {
    applyFullAdministrator()
    shell.route.meta.titleZh = '工作台'.repeat(40)
    const root = await mountShell()
    const brand = root.querySelector('.nav-brand')!
    expect(brand.querySelector('.nav-current strong')?.textContent).toBe(shell.route.meta.titleZh)
    expect(brand.querySelector('bdi')).toBeNull()
    expect(Array.from(brand.querySelectorAll('a,button'), el => el.getAttribute('href') ?? el.className))
      .toEqual(['/home', '/todo', 'nav-burger'])
    const panel = root.querySelector<HTMLElement>('.nav-panel')!
    expect(panel.style.display).toBe('none')
    expect(panel.contains(root.querySelector('#nav-links'))).toBe(true)
    expect(panel.contains(root.querySelector('#nav-actions'))).toBe(true)
    pointerClick(brand.querySelector('button')!)
    await flush()
    expect(panel.style.display).not.toBe('none')
    expect(panel.querySelector('[data-shell-nav-menu="recent"]')).toBeNull()
    expect(Array.from(panel.querySelectorAll('.nav-links :is(h2,h3)'), el => el.textContent)).toEqual(['全部'])
    const entries = tiles(panel)
    expect(entries.map(el => el.getAttribute('data-shell-nav-menu-trigger') ?? el.getAttribute('href')))
      .toEqual(['work-center', 'attendance', '/stock-prep', '/multitable', '/workflows', 'more', 'organization'])
    expect(entries.map(el => el.textContent?.trim())).toEqual(['工作中心', '考勤', '备料', '多维表', '流程', '更多', '组织'])
    expect(panel.querySelector('.nav-links .shell-nav-menu__caret')).toBeNull()
    const icons = entries.map(el => el.querySelector('svg[aria-hidden="true"]')?.innerHTML)
    expect(icons.every(Boolean)).toBe(true)
    expect(new Set(icons).size).toBe(7)
    expect(trigger(root, 'more')?.getAttribute('aria-current')).toBe('page')
    expect(panel.querySelector('.nav-links')?.nextElementSibling).toBe(panel.querySelector('.nav-actions'))
  })

  it('uses the same gates and leaves the unguarded catalog and base list reachable', async () => {
    shell.locale.value = 'en'
    const root = await mountShell()
    pointerClick(root.querySelector('.nav-burger')!)
    await flush()
    expect(root.querySelector('.nav-brand a[href="/todo"],.work-center-nav')).toBeNull()
    expect(root.querySelector('a[href="/stock-prep"],a[href="/workflows"]')).toBeNull()
    expect(menu(root, 'organization')).toBeNull()
    expect(menu(root, 'attendance')).toBeNull()
    expect(memberHrefs(root, 'more')).toEqual(['/apps'])
    expect(tiles(root).map(el => el.textContent?.trim())).toEqual(['Multitable', 'More'])
  })

  it.each([true, false])('puts one expanded panel after its visible row in tab order (full access %s)', async full => {
    applyFullAdministrator()
    if (!full) {
      shell.state.features.delete('attendance')
      shell.state.snapshot.permissions = []
      shell.state.snapshot.isAdmin = false
      shell.state.snapshot.roles = []
    }
    const root = await mountShell()
    pointerClick(root.querySelector('.nav-burger')!)
    await flush()
    const entries = tiles(root)
    expect(entries).toHaveLength(full ? 7 : 5)
    for (const id of full ? ['work-center', 'attendance', 'more', 'organization'] : ['more', 'organization']) {
      const button = trigger(root, id)!
      pointerClick(button)
      await flush()
      expect(root.querySelectorAll('#nav-links button[aria-expanded="true"]')).toHaveLength(1)
      expect(isExpanded(root, id)).toBe(true)
      const panel = panelFor(root, id)
      expect(panel.style.display).not.toBe('none')
      const links = Array.from(panel.querySelectorAll('a'))
      expect(links.length).toBeGreaterThan(0)
      const end = entries.indexOf(button) < 4 ? 4 : entries.length
      const tabStops = Array.from(root.querySelectorAll('#nav-links a, #nav-links button'))
        .filter(el => !el.closest('[style*="display: none"]'))
      expect(tabStops).toEqual([...entries.slice(0, end), ...links, ...entries.slice(end)])
    }
    pointerClick(trigger(root, 'organization')!)
    await flush()
    expect(isExpanded(root, 'organization')).toBe(false)
    expect(root.querySelector('.nav-burger')?.getAttribute('aria-expanded')).toBe('true')
  })

  it('keeps arrow key navigation in the expanded row and marks the owning tile', async () => {
    applyFullAdministrator()
    await goTo('/tasks/42')
    const root = await mountShell()
    pointerClick(root.querySelector('.nav-burger')!)
    await flush()
    const work = trigger(root, 'work-center')!
    expect(tiles(root).filter(el => el.hasAttribute('aria-current'))).toEqual([work])
    work.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }))
    await flush()
    const links = panelFor(root, 'work-center').querySelectorAll('a')
    expect(Array.from(links, link => link.getAttribute('href'))).toEqual(['/todo', '/approvals', '/tasks'])
    expect(document.activeElement).toBe(links[0])
    links[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    expect(document.activeElement).toBe(links[2])
  })

  it('moves an open panel to the next row when a feature becomes available', async () => {
    shell.locale.value = 'en'
    shell.state.features = reactive(new Set(['workflow']))
    shell.state.snapshot.permissions = ['stock-prep:read']
    shell.capabilities.canManageScope = true
    const root = await mountShell()
    pointerClick(root.querySelector('.nav-burger')!)
    await flush()
    const more = trigger(root, 'more')!
    pointerClick(more)
    await flush()
    const panel = panelFor(root, 'more')
    const org = trigger(root, 'organization')!
    expect(tiles(root).map(el => el.textContent?.trim())).toEqual(['Stock prep', 'Multitable', 'Workflows', 'More', 'Org'])
    expect(panel.compareDocumentPosition(org) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    shell.state.features.add('attendance')
    await flush()
    expect(tiles(root)[0].textContent?.trim()).toBe('Attendance')
    expect(isExpanded(root, 'more')).toBe(true)
    expect(org.compareDocumentPosition(panel) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it.each(['attendanceFocused', 'plmFocused'] as const)('keeps the %s bar independent', async mode => {
    applyFullAdministrator()
    shell.state[mode] = true
    const root = await mountShell()
    expect(root.querySelector('.app-nav--mobile-platform,.nav-mobile-todo,.nav-mobile-recent')).toBeNull()
    expect(root.querySelector<HTMLElement>('.nav-links')?.style.display).not.toBe('none')
    expect(root.querySelector('.nav-links > a')).toBeTruthy()
  })

  it.each(['current', 'link', 'escape', 'outside', 'body escape', 'toggle', 'route'])('closes on %s and resets inline menus', async how => {
    applyFullAdministrator()
    const onClick = vi.fn()
    const root = await mountShell({ render: () => h('button', { onClick }) })
    const burger = root.querySelector<HTMLButtonElement>('.nav-burger')!
    burger.click()
    await flush()
    pointerClick(trigger(root, 'more')!)
    await flush()
    expect(isExpanded(root, 'more')).toBe(true)
    const link = panelFor(root, 'more').querySelector<HTMLAnchorElement>(how === 'link' ? 'a[href="/plm"]' : 'a[href="/apps"]')!
    link.focus()
    if (how === 'escape' || how === 'body escape') {
      const escape = (target: HTMLElement) => target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
      escape(how === 'escape' ? link : document.body)
      await flush()
      expect(isExpanded(root, 'more')).toBe(false)
      expect(burger.getAttribute('aria-expanded')).toBe('true')
      expect(document.activeElement).toBe(trigger(root, 'more'))
      escape(how === 'escape' ? trigger(root, 'more')! : document.body)
    } else if (how === 'outside') {
      const backdrop = root.querySelector('.nav-backdrop')!
      backdrop.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
      await flush()
      expect(backdrop.isConnected).toBe(true)
      const click = new MouseEvent('click', { bubbles: true, cancelable: true })
      backdrop.dispatchEvent(click)
      expect(click.defaultPrevented).toBe(true)
    } else if (how === 'toggle') burger.click()
    else if (how === 'route') await goTo('/settings')
    else {
      link.addEventListener('click', e => e.preventDefault())
      pointerClick(link)
    }
    await flush()
    expect(burger.getAttribute('aria-expanded')).toBe('false')
    expect(isExpanded(root, 'more')).toBe(false)
    expect(onClick).not.toHaveBeenCalled()
    if (how !== 'route') expect(document.activeElement).toBe(burger)
  })

  it.each([
    ['/task-lists/list-1', '/tasks'],
    ['/approvals/new/template-1', '/approvals'],
    ['/workflows/designer/1', '/workflows'],
  ])('marks the entry for %s on mobile', async (path, entry) => {
    applyFullAdministrator()
    await goTo(path)
    const root = await mountShell()
    pointerClick(root.querySelector('.nav-burger')!)
    await flush()
    expect(root.querySelector(`#nav-links a[href="${entry}"]`)?.getAttribute('aria-current')).toBe('page')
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

  it('keeps the label, tooltip, avatar and open account panel in sync without navigation', async () => {
    shell.state.snapshot = { ...shell.state.snapshot, name: '甲', email: 'a@example.test' }
    const root = await mountShell()
    trigger(root, 'account')!.click()
    await flush()
    expect(isExpanded(root, 'account')).toBe(true)
    const change = async (name: string, email: string) => {
      shell.state.snapshot = { ...shell.state.snapshot, name, email }
      triggerRef(shell.accountDisplayChange)
      await flush()
      const label = name.trim() || email
      const identity = trigger(root, 'account')?.querySelector('.nav-user')
      const panel = menu(root, 'account')!
      expect(identity?.textContent).toBe(label)
      expect(identity?.getAttribute('title')).toBe(name.trim() ? `${label} (${email})` : email)
      const initial = label[0].toUpperCase()
      expect(trigger(root, 'account')?.querySelector('.nav-avatar')?.getAttribute('data-initial')).toBe(initial)
      expect(panel.querySelector('.nav-avatar')?.getAttribute('data-initial')).toBe(initial)
      expect(panel.querySelector('.nav-account__name')?.textContent).toBe(label)
      expect(panel.querySelector('.nav-account__email')?.textContent).toBe(name.trim() ? email : undefined)
    }
    await change(' ', 'b@example.test')
    await change(' 乙 ', 'b@example.test')
    await change('丙', 'b@example.test')
    shell.state.token = null
    triggerRef(shell.accountDisplayChange)
    await flush()
    expect(trigger(root, 'account')).toBeNull()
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

  it.each(['platform', 'attendance', 'plm'])('links to Personal profile instead of a picker in %s mode when enabled', async (mode) => {
    vi.stubEnv('VITE_ACCOUNT_LOCALE_ENABLED', 'true')
    shell.state.attendanceFocused = mode === 'attendance'
    shell.state.plmFocused = mode === 'plm'
    const root = await mountShell()

    expect(root.querySelector('[data-testid="locale-switcher"], .nav-locale')).toBeNull()
    const profile = menu(root, 'account')?.querySelector('[data-testid="nav-my-profile"]')
    expect(profile?.getAttribute('role')).toBe('menuitem')
    expect(profile?.getAttribute('href')).toBe('/profile')
    expect(profile?.textContent).toBe('个人资料')
    shell.locale.value = 'en'
    await goTo('/profile')
    expect(profile?.textContent).toBe('Personal profile')
    expect(activeTriggers(root)).toEqual(['account'])
  })

  it('keeps the profile entry private when account language is enabled', async () => {
    vi.stubEnv('VITE_ACCOUNT_LOCALE_ENABLED', 'true')
    shell.state.token = null
    const root = await mountShell()
    expect(root.querySelector('[data-testid="nav-my-profile"]')).toBeNull()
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

  it('places the contextual assistant immediately before Recent while its page offers it', async () => {
    const available = ref(true)
    const root = await mountShell({ render: () => available.value ? h(AssistantLauncher, { label: '问小千' }) : null })
    const host = menu(root, 'recent')?.previousElementSibling
    const button = host?.querySelector('button')
    expect(button?.getAttribute('aria-label')).toBe('问小千')
    expect(button?.textContent?.trim()).toBe('问小千')
    expect(root.querySelectorAll('button[aria-label="问小千"]')).toHaveLength(1)
    const actions = root.querySelector('.nav-actions') as HTMLElement
    expect(Array.from(actions.children).slice(1).map(child => child.getAttribute('data-shell-nav-menu') ?? child.getAttribute('aria-label')))
      .toEqual(['recent', '通讯录', 'account'])

    available.value = false
    await flush()
    expect(host?.childElementCount).toBe(0)
    expect(root.querySelector('button[aria-label="问小千"]')).toBeNull()
  })

  it('shows Recent, directory search and Account when the page has no assistant and the enterprise chip is absent', async () => {
    const root = await mountShell()

    const actions = root.querySelector('.nav-actions') as HTMLElement
    expect(Array.from(actions.querySelectorAll(':scope > :not(.nav-assistant-slot:empty)')).map((child) => child.getAttribute('data-shell-nav-menu') ?? child.getAttribute('aria-label'))).toEqual(['recent', '通讯录', 'account'])
  })

  // The avatar (2026-12-05) is decoration: hidden from assistive technology, its character drawn
  // by the stylesheet, so the trigger's text and accessible name are still exactly the identity.
  it('puts an avatar of the name before it on the trigger, without changing the trigger text', async () => {
    shell.state.snapshot = { email: 'admin.user@example.test', name: '示例管理员', roles: [], permissions: [], isAdmin: false }
    const root = await mountShell()

    const button = trigger(root, 'account') as HTMLButtonElement
    const avatar = button.querySelector('.nav-avatar') as HTMLElement
    expect(avatar).toBeTruthy()
    expect(button.firstElementChild).toBe(avatar)
    expect(avatar.getAttribute('aria-hidden')).toBe('true')
    expect(avatar.getAttribute('data-initial')).toBe('示')
    expect(avatar.textContent).toBe('')
    // The tone follows the e-mail (stable when a name is edited): resolveAccountAvatarTone.
    expect(avatar.classList.contains(`nav-avatar--tone-${resolveAccountAvatarTone('admin.user@example.test')}`)).toBe(true)
    expect(button.textContent?.trim()).toBe('示例管理员')

    // The panel header repeats it, larger, next to the name and the e-mail.
    const header = menu(root, 'account')?.querySelector('.nav-account__identity') as HTMLElement
    const large = header.querySelector('.nav-avatar.nav-avatar--large') as HTMLElement
    expect(large.getAttribute('aria-hidden')).toBe('true')
    expect(large.getAttribute('data-initial')).toBe('示')
    expect(header.querySelector('.nav-account__name')?.textContent).toBe('示例管理员')
    expect(header.querySelector('.nav-account__email')?.textContent).toBe('admin.user@example.test')
    expect(large.compareDocumentPosition(header.querySelector('.nav-account__name') as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })

  it('draws the avatar from the e-mail when no name is known, and a neutral glyph when there is neither', async () => {
    shell.state.snapshot = { email: 'user@example.test', roles: [], permissions: [], isAdmin: false }
    const withEmail = await mountShell()
    const avatar = trigger(withEmail, 'account')?.querySelector('.nav-avatar') as HTMLElement
    expect(avatar.getAttribute('data-initial')).toBe('U')
    expect(avatar.querySelector('svg')).toBeNull()
    unmountShell()

    shell.state.snapshot = { email: '', roles: [], permissions: [], isAdmin: false }
    const anonymous = await mountShell()
    const glyph = trigger(anonymous, 'account')?.querySelector('.nav-avatar') as HTMLElement
    expect(glyph.hasAttribute('data-initial')).toBe(false)
    expect(glyph.querySelector('svg')?.getAttribute('focusable')).toBe('false')
    expect(trigger(anonymous, 'account')?.textContent?.trim()).toBe('账户')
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

  it('keeps focused links visible and scrolls the mobile platform panel with inline submenus', async () => {
    const style = await shellStyle()
    expect(style).not.toMatch(/\.app-nav--collapsed[^{}]*> \.nav-links\s*\{[^}]*display:\s*none/)
    expect(style).toMatch(/\.app-nav--mobile-platform \.nav-panel\s*\{[^}]*overflow-y:\s*auto/)
    expect(style).toMatch(/\.app-nav--mobile-platform \.shell-nav-menu__panel[^{]*\{[^}]*position:\s*static/)
    expect(style).toMatch(/\.nav-current > \*\s*\{[^}]*text-overflow:\s*ellipsis/)
    expect(style).toMatch(/\.app-nav--mobile-platform \.nav-link[^{]*\{[^}]*min-height:\s*44px/)
    expect(style).toMatch(/\.nav-backdrop\s*\{[^}]*position:\s*fixed/)
    expect(style).toMatch(/\.nav-current\s*\{[^}]*flex:\s*1;[^}]*min-width:\s*0/)
    const work = await readFile(resolveWebFile('src/todo/WorkCenterNav.vue'), 'utf8')
    const shortcut = work.match(/\.nav-mobile-todo\s*\{([^}]+)\}/)?.[1]
    expect(shortcut).toMatch(/min-height:\s*44px/)
    expect(shortcut).toMatch(/min-width:\s*44px/)
  })

  it('keeps four equal columns on narrow phones with full-width submenus', async () => {
    const style = await shellStyle()
    expect(style).toMatch(/\.app-nav--mobile-platform \.nav-links\s*\{[^}]*display:\s*grid;[^}]*grid-template-columns:\s*repeat\(4, minmax\(0, 1fr\)\)/)
    expect(style).toMatch(/\.app-nav--mobile-platform \.nav-links \.shell-nav-menu__panel\s*\{[^}]*grid-column:\s*1 \/ -1/)
    expect(style).toMatch(/\.nav-links \.shell-nav-menu__trigger\s*\{[^}]*flex-direction:\s*column;[^}]*font-size:\s*12px;/)
    expect(style).toMatch(/@media \(max-height: [^)]+\)[\s\S]*?\.nav-links \.shell-nav-menu__trigger\s*\{[^}]*min-height:\s*44px;/)
  })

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
    expect(account).toMatch(/width:\s*calc\(14ch \+ 70px\);/)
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
    expect(bar).toMatch(/min-height:\s*58px;/)
    expect(bar).not.toMatch(/(?:^|\s)height:/)
    expect(bar).not.toMatch(/overflow/)
  })

  it('tightens the entries in two steps below 1440px, which is what fits the English row on a 1280px screen', async () => {
    const style = await shellStyle()
    const media = (width: number): string => style.match(new RegExp(`@media \\(max-width: ${width}px\\) \\{\\n([\\s\\S]*?)\\n\\}\\n`))?.[1] ?? ''
    const ruleIn = (block: string, selector: string): string => block.match(new RegExp(`(?:^|\\n) {2}${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{\\n([^}]+)\\}`))?.[1] ?? ''

    expect(rule(style, '.nav-link')).toMatch(/padding:\s*8px 14px;/)
    expect(rule(style, '.nav-link')).toMatch(/font-size:\s*15px;/)
    expect(ruleIn(media(1439), '.nav-link')).toMatch(/padding:\s*8px 12px;/)
    expect(ruleIn(media(1439), '.nav-link')).toMatch(/font-size:\s*14px;/)
    expect(ruleIn(media(1365), '.nav-link')).toMatch(/padding:\s*8px 10px;/)
    expect(ruleIn(media(1365), '.app-nav')).toMatch(/padding:\s*0 16px;/)
    expect(ruleIn(media(1365), '.app-nav')).toMatch(/gap:\s*0 12px;/)
  })

  it('keeps each badge 4px from its label at every width tier', async () => {
    const style = await shellStyle()
    const media = (width: number): string => style.match(new RegExp(`@media \\(max-width: ${width}px\\) \\{\\n([\\s\\S]*?)\\n\\}\\n`))?.[1] ?? ''
    const ruleIn = (block: string, selector: string): string => block.match(new RegExp(`(?:^|\\n) {2}${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{\\n([^}]+)\\}`))?.[1] ?? ''
    const padRight = (declarations: string): number => Number(declarations.match(/padding:\s*\d+px (\d+)px;/)?.[1] ?? Number.NaN)
    const marginLeft = (declarations: string): number => Number(declarations.match(/margin-left:\s*(-?\d+)px;/)?.[1] ?? Number.NaN)
    const badge = '.nav-links .work-center-nav > .work-center-nav__badge'

    // The unavailable marker replaces the total and must occupy the same space.
    expect(style.match(/\.nav-links \.work-center-nav > \.work-center-nav__mark,\s+\.nav-links \.nav-approvals > \.approval-todo-badge,\s+\.nav-links \.work-center-nav > \.work-center-nav__badge \{/g)).toHaveLength(3)
    expect(rule(style, badge)).toContain('align-self: center;')
    const tiers = [
      { link: rule(style, '.nav-link'), badge: rule(style, badge) },
      { link: ruleIn(media(1439), '.nav-link'), badge: ruleIn(media(1439), badge) },
      { link: ruleIn(media(1365), '.nav-link'), badge: ruleIn(media(1365), badge) },
    ]
    expect(tiers.map((tier) => padRight(tier.link))).toEqual([14, 12, 10])
    expect(tiers.map((tier) => padRight(tier.link) + marginLeft(tier.badge))).toEqual([4, 4, 4])
    for (const tier of tiers.slice(1)) {
      expect(tier.badge).toContain('margin-right:')
    }
    expect(style).toMatch(/\.nav-links \.nav-approvals > \.approval-todo-badge,\n {2}\.nav-links \.work-center-nav > \.work-center-nav__badge \{\n {4}margin-left: -8px;/)
    expect(style).toMatch(/\.nav-links \.nav-approvals > \.approval-todo-badge,\n {2}\.nav-links \.work-center-nav > \.work-center-nav__badge \{\n {4}margin-left: -6px;/)
  })

  it('lets the reminder failure line wrap inside the menu', async () => {
    const work = await readFile(resolveWebFile('src/todo/WorkCenterNav.vue'), 'utf8')
    const rule = work.match(/\.work-center-nav__reminder-status\s*\{([^}]+)\}/)?.[1] ?? ''
    expect(rule).toMatch(/min-width:\s*0/)
    expect(rule).toMatch(/overflow-wrap:\s*anywhere/)
    expect(rule).not.toMatch(/white-space:\s*nowrap/)
  })
})

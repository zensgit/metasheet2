import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App as VueApp, type Component } from 'vue'

// 备料「成员与权限」— S5b (ADR adr-stock-prep-project-sheets-20261008 §11.4–11.6; register R-39).
//
//   SMW-CLIENT  the members read: 404 ⇒ disabled, 403 ROLE_DELEGATION_SCOPE_REQUIRED ⇒ scope-required,
//               a 200 that is not the page (no `enabled: true`) is NOT the page, any other refusal throws;
//               the custom-role calls send exactly their closed bodies; appoint = assign then admission;
//               revoke = unassign; the main administrator is refused before any request.
//   SMW-CLAMP   the server cannot make the page offer the main administrator; only stock-prep codes pass.
//   SMW-SHELL   the 「成员与权限」 rail item exists only when the read answered (switch on, admitted
//               caller) — hidden for the switch-off 404, for a non-delegated stock-prep:admin holder's 403
//               and while unknown; nobody below the workbench-admin tier even issues the read; a
//               `?tab=members` deep link with the switch off lands elsewhere.
//   SMW-PAGE    built-ins read-only (no save control), the main administrator never appointable, custom
//               roles editable within the grantor's codes, the add-tables control only when project
//               sheets can be listed, the 「不能移除」 line, the scope-required notice alone.
//   SMW-ALIGN   the four members.* manifest rows are byte-equal to the plugin's, and every members control
//               the page renders is one the SERVER grants this actor.
//
// Synthetic ids only.

const h = vi.hoisted(() => ({
  locale: 'zh-CN' as string,
  permissions: ['stock-prep:admin'] as string[],
  roles: [] as string[],
  route: { path: '/stock-prep', fullPath: '/stock-prep', meta: {} as Record<string, unknown>, query: {} as Record<string, unknown> },
  router: { push: vi.fn(), replace: vi.fn() },
  apiFetch: vi.fn(),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({ locale: ref(h.locale), isZh: ref(h.locale === 'zh-CN'), setLocale: vi.fn() }),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    getToken: () => 'session-token',
    clearToken: vi.fn(),
    getAccessSnapshot: () => ({ isAdmin: h.roles.includes('admin'), email: '', roles: h.roles, permissions: h.permissions }),
    hasAdminAccess: () => h.roles.includes('admin'),
    hasPermission: (permission: string) => h.permissions.includes(permission),
  }),
}))

vi.mock('../src/utils/api', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api')
  return { ...actual, apiFetch: h.apiFetch, clearStoredAuthState: vi.fn(), getApiBase: () => 'https://api.example.com' }
})

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return { ...actual, useRoute: () => h.route, useRouter: () => h.router }
})

import StockPreparationMembersView from '../src/components/integration/stockPreparation/StockPreparationMembersView.vue'
import StockPreparationWorkspace from '../src/components/integration/stockPreparation/StockPreparationWorkspace.vue'
import {
  STOCK_PREP_MEMBERS_ERROR_PLAIN,
  StockPrepMembersCallError,
  addStockPrepCustomRoleProjectTargets,
  appointStockPrepMember,
  clampStockPrepMembersView,
  createStockPrepCustomRole,
  readStockPrepMembers,
  revokeStockPrepMember,
  updateStockPrepCustomRole,
  type StockPrepMembersReadOutcome,
} from '../src/services/integration/stockPreparation/members'
import {
  STOCK_PREP_WORKBENCH_CAPABILITIES,
  canOpenStockPrepMembersPage,
  visibleStockPrepControls,
} from '../src/services/integration/stockPreparation/workbenchAccess'
import { resetStockPreparationOperatorHomeDirectoryThrottle } from '../src/services/integration/stockPreparation/operatorHomeDirectory'

// eslint-disable-next-line @typescript-eslint/no-var-requires
const backendAccess = require('../../../plugins/plugin-integration-core/lib/stock-preparation-workbench-access.cjs')

const SCOPE = { tenantId: 'tenant-syn', workspaceId: 'workspace-syn' }
const CUSTOM = 'stock-prep_c_0a1b2c3d'
const SHEET_A = 'sheet_syn_a'
const SHEET_B = 'sheet_syn_b'
const MEMBERS_URL = '/api/integration/stock-preparation/members'

function ok(data: unknown, status = 200): Response {
  return new Response(JSON.stringify({ ok: true, data }), { status })
}

function refused(status: number, code: string): Response {
  return new Response(JSON.stringify({ ok: false, error: { code, message: 'synthetic refusal' } }), { status })
}

function role(id: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    kind: id.startsWith('stock-prep_c_') ? 'custom' : 'builtin',
    installed: true,
    name: id,
    permissionCodes: ['stock-prep:read'],
    otherCodeCount: 0,
    editable: id.startsWith('stock-prep_c_'),
    appointable: id !== 'stock-prep_admin',
    members: [],
    outOfScopeMemberCount: 0,
    ...overrides,
  }
}

function membersPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    enabled: true,
    actor: { isPlatformAdmin: false, delegated: true, scopeConfigured: true },
    grantableCodes: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'],
    selectableCodes: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'],
    builtInRoles: [
      role('stock-prep_admin', { permissionCodes: ['stock-prep:admin'], appointable: false, members: [{ userId: 'u_main', name: '主管', email: null, username: null, admitted: true }] }),
      role('stock-prep_puller', { permissionCodes: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'] }),
      role('stock-prep_developer', { installed: false, appointable: false }),
      role('stock-prep_frontline', { permissionCodes: ['stock-prep:read', 'stock-prep:operate'], members: [{ userId: 'u_floor', name: '甲', email: null, username: null, admitted: false }], outOfScopeMemberCount: 2 }),
    ],
    customRoles: [role(CUSTOM, { name: '仓库只填两张表', sheetIds: [SHEET_A], otherSheetCount: 1 })],
    otherRoles: [],
    audit: { available: true, entries: [{ at: '2026-10-09T00:00:00.000Z', action: 'grant', resourceType: 'user-role', userId: 'u_floor', roleId: 'stock-prep_frontline' }] },
    ...overrides,
  }
}

async function flush(turns = 6): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise((done) => { setTimeout(done, 0) })
    await nextTick()
  }
}

/** Route every read the shell and the page make; `members` is the ONE answer under test. */
function answer(members: () => Response, extra: (url: string, init?: RequestInit) => Response | null = () => null): void {
  h.apiFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    const target = String(url)
    const custom = extra(target, init)
    if (custom) return custom
    if (target === MEMBERS_URL) return members()
    if (target.includes('/stock-preparation/project-targets')) {
      return ok({ count: 2, limit: 200, items: [
        { projectNo: 'PRJ-SYN-A', targetId: 'pt-a', status: 'active', sheetId: SHEET_A },
        { projectNo: 'PRJ-SYN-B', targetId: 'pt-b', status: 'active', sheetId: SHEET_B },
        { projectNo: 'PRJ-SYN-C', targetId: 'pt-c', status: 'archived', sheetId: 'sheet_syn_c' },
      ] })
    }
    if (target.includes('/stock-preparation/preflight')) return ok({ ready: false, blockerCount: 1, blockers: [], posture: {} })
    if (target.includes('/operator/projects')) {
      return ok({ tenantId: 't1', directoryReady: true, ledgerReady: true, projectCount: 0, pendingProjectCount: 0, projects: [] })
    }
    return ok({ eligibleSources: [] })
  })
}

function membersCalls(): string[] {
  return h.apiFetch.mock.calls.map((call) => String(call[0])).filter((url) => url.startsWith(MEMBERS_URL) || url.includes('/role-delegation/'))
}

describe('备料「成员与权限」(S5b, R-39)', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    h.locale = 'zh-CN'
    h.permissions = ['stock-prep:admin']
    h.roles = []
    h.route = { path: '/stock-prep', fullPath: '/stock-prep', meta: {}, query: {} }
    h.apiFetch.mockReset()
    resetStockPreparationOperatorHomeDirectoryThrottle()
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

  async function mountShell(): Promise<HTMLDivElement> {
    app = createApp(StockPreparationWorkspace as Component)
    app.mount(container!)
    await flush()
    return container!
  }

  async function mountPage(outcome: StockPrepMembersReadOutcome): Promise<HTMLDivElement> {
    app = createApp(StockPreparationMembersView as Component, { scope: SCOPE, initialOutcome: outcome })
    app.mount(container!)
    await flush()
    return container!
  }

  // ── SMW-CLIENT ────────────────────────────────────────────────────────────────────────────────

  it('SMW-CLIENT: the read maps 404 to disabled, scope-required to its own outcome, and refuses a 200 that is not the page', async () => {
    h.apiFetch.mockResolvedValueOnce(refused(404, 'STOCK_PREP_MEMBERS_PAGE_DISABLED'))
    expect(await readStockPrepMembers()).toEqual({ kind: 'disabled' })
    h.apiFetch.mockResolvedValueOnce(refused(403, 'ROLE_DELEGATION_SCOPE_REQUIRED'))
    expect(await readStockPrepMembers()).toEqual({ kind: 'scope-required' })
    h.apiFetch.mockResolvedValueOnce(ok(membersPayload()))
    const ready = await readStockPrepMembers()
    expect(ready.kind).toBe('ready')
    // A generic envelope (what an unrelated mock or an older host answers) is NOT the page.
    h.apiFetch.mockResolvedValueOnce(ok({ eligibleSources: [] }))
    await expect(readStockPrepMembers()).rejects.toBeInstanceOf(StockPrepMembersCallError)
    h.apiFetch.mockResolvedValueOnce(refused(403, 'STOCK_PREP_MEMBERS_FORBIDDEN'))
    await expect(readStockPrepMembers()).rejects.toMatchObject({ status: 403, code: 'STOCK_PREP_MEMBERS_FORBIDDEN' })
    // The read carries no query and no body.
    expect(h.apiFetch.mock.calls[0]).toEqual([MEMBERS_URL])
  })

  it('SMW-CLIENT: the custom-role calls send exactly their closed bodies, no query', async () => {
    h.apiFetch.mockImplementation(async () => ok({ roleId: CUSTOM }, 201))
    await createStockPrepCustomRole('采购只读', ['stock-prep:read'])
    await expect(updateStockPrepCustomRole(CUSTOM, { permissionCodes: [] }))
      .rejects.toMatchObject({ status: 400, code: 'STOCK_PREP_CUSTOM_ROLE_CODES_INVALID' })
    await updateStockPrepCustomRole(CUSTOM, { permissionCodes: ['stock-prep:read', 'stock-prep:operate'], expectedPermissionCodes: ['stock-prep:read'] })
    await updateStockPrepCustomRole(CUSTOM, { permissionCodes: ['stock-prep:read'], expectedPermissionCodes: [] })
    await updateStockPrepCustomRole(CUSTOM, { name: '改名' })
    await addStockPrepCustomRoleProjectTargets(CUSTOM, [{ projectNo: 'PRJ-SYN-A', targetId: 'pt-a' }])
    const calls = h.apiFetch.mock.calls.map(([url, init]) => [url, (init as RequestInit).method, JSON.parse(String((init as RequestInit).body))])
    expect(calls).toEqual([
      [`${MEMBERS_URL}/custom-roles`, 'POST', { name: '采购只读', permissionCodes: ['stock-prep:read'] }],
      [`${MEMBERS_URL}/custom-roles/${CUSTOM}`, 'PATCH', { permissionCodes: ['stock-prep:read', 'stock-prep:operate'], expectedPermissionCodes: ['stock-prep:read'] }],
      [`${MEMBERS_URL}/custom-roles/${CUSTOM}`, 'PATCH', { permissionCodes: ['stock-prep:read'], expectedPermissionCodes: [] }],
      [`${MEMBERS_URL}/custom-roles/${CUSTOM}`, 'PATCH', { name: '改名' }],
      [`${MEMBERS_URL}/custom-roles/${CUSTOM}/project-targets`, 'POST', { projectNos: ['PRJ-SYN-A'], expectedTargetIds: { 'PRJ-SYN-A': 'pt-a' } }],
    ])
  })

  it('SMW-CLIENT: appoint = the existing assign route then the stock-prep admission; revoke = unassign; the main administrator never leaves the browser', async () => {
    h.apiFetch.mockImplementation(async () => ok({}))
    expect(await appointStockPrepMember('u_x', 'stock-prep_frontline')).toEqual({ admitted: true })
    await revokeStockPrepMember('u_x', 'stock-prep_frontline')
    expect(h.apiFetch.mock.calls.map(([url, init]) => [url, (init as RequestInit).method, JSON.parse(String((init as RequestInit).body))])).toEqual([
      ['/api/admin/role-delegation/users/u_x/roles/assign', 'POST', { roleId: 'stock-prep_frontline' }],
      ['/api/admin/role-delegation/users/u_x/namespaces/stock-prep/admission', 'PATCH', { enabled: true }],
      ['/api/admin/role-delegation/users/u_x/roles/unassign', 'POST', { roleId: 'stock-prep_frontline' }],
    ])
    h.apiFetch.mockClear()
    await expect(appointStockPrepMember('u_x', 'stock-prep_admin')).rejects.toMatchObject({ code: 'STOCK_PREP_MAIN_ADMIN_NOT_APPOINTABLE_HERE' })
    await expect(revokeStockPrepMember('u_x', 'stock-prep_admin')).rejects.toMatchObject({ code: 'STOCK_PREP_MAIN_ADMIN_NOT_APPOINTABLE_HERE' })
    expect(h.apiFetch).not.toHaveBeenCalled()
    // A role that landed while the admission failed reports it, rather than claiming success.
    h.apiFetch.mockReset()
    h.apiFetch.mockResolvedValueOnce(ok({})).mockResolvedValueOnce(refused(403, 'ROLE_DELEGATION_USER_OUT_OF_SCOPE'))
    expect(await appointStockPrepMember('u_x', 'stock-prep_puller')).toEqual({ admitted: false })
    // Every code this page can meet has its own plain sentence.
    for (const code of ['STOCK_PREP_MEMBERS_FORBIDDEN', 'ROLE_DELEGATION_SCOPE_REQUIRED', 'STOCK_PREP_CUSTOM_ROLE_PLATFORM_CODE_FORBIDDEN', 'STOCK_PREP_CUSTOM_ROLE_EXCEEDS_GRANTOR', 'STOCK_PREP_CUSTOM_ROLE_SHEET_NOT_WRITABLE', 'STOCK_PREP_CUSTOM_ROLE_HAS_PLATFORM_CODES', 'STOCK_PREP_CUSTOM_ROLE_NAME_RESERVED', 'STOCK_PREP_MEMBERS_BUSY', 'STOCK_PREP_BUILTIN_ROLE_READ_ONLY', 'STOCK_PREP_CUSTOM_ROLE_MEMBERS_OUT_OF_SCOPE', 'STOCK_PREP_CUSTOM_ROLE_LIMIT', 'STOCK_PREP_CUSTOM_ROLE_PERMISSIONS_CONFLICT']) {
      expect(STOCK_PREP_MEMBERS_ERROR_PLAIN[code], code).toBeTruthy()
    }
  })

  // ── SMW-CLAMP ─────────────────────────────────────────────────────────────────────────────────

  it('SMW-CLAMP: a server flag cannot make the page offer the main administrator; only stock-prep codes pass', () => {
    const view = clampStockPrepMembersView(membersPayload({
      builtInRoles: [role('stock-prep_admin', { appointable: true, permissionCodes: ['stock-prep:admin', 'multitable:write', '*:*'] })],
    }))
    expect(view?.builtInRoles[0].appointable).toBe(false)
    expect(view?.builtInRoles[0].permissionCodes).toEqual(['stock-prep:admin'])
    expect(clampStockPrepMembersView({ ...membersPayload(), enabled: false })).toBeNull()
  })

  it('SMW-CLAMP (S1): a role carrying anything the page may not hand out is locked, whatever the server\'s other flags say', () => {
    const view = clampStockPrepMembersView(membersPayload({
      builtInRoles: [role('stock-prep_frontline', { otherCodeCount: 1, appointable: true })],
      customRoles: [
        role(CUSTOM, { locked: true, foreignCodeCount: 1, editable: true, appointable: true }),
        role('stock-prep_c_00000001', { otherCodeCount: 2, editable: true, appointable: true }),
        role('stock-prep_c_00000002', { permissionCodes: ['stock-prep:read', 'stock-prep:admin'], editable: true, appointable: true }),
        role('stock-prep_c_00000003', { foreignCodeCount: 1, editable: true, appointable: true }),
        role('stock-prep_c_00000004'),
      ],
    }))!
    for (const r of [...view.builtInRoles, ...view.customRoles.slice(0, 4)]) {
      expect([r.id, r.locked, r.editable, r.appointable]).toEqual([r.id, true, false, false])
    }
    expect([view.customRoles[4].locked, view.customRoles[4].editable, view.customRoles[4].appointable]).toEqual([false, true, true])
    // The main administrator is never "locked" by its own code — it is simply never appointable.
    const main = clampStockPrepMembersView(membersPayload())!.builtInRoles[0]
    expect([main.id, main.locked, main.appointable]).toEqual(['stock-prep_admin', false, false])
  })

  // ── SMW-SHELL ─────────────────────────────────────────────────────────────────────────────────

  it('SMW-SHELL: switch off (404) ⇒ no 「成员与权限」 item, for a workbench admin and a platform admin', async () => {
    for (const actor of [{ permissions: ['stock-prep:admin'], roles: [] as string[] }, { permissions: ['integration:admin'], roles: ['admin'] }]) {
      h.permissions = actor.permissions
      h.roles = actor.roles
      answer(() => refused(404, 'STOCK_PREP_MEMBERS_PAGE_DISABLED'))
      const root = await mountShell()
      expect(membersCalls(), 'the shell asked once').toEqual([MEMBERS_URL])
      expect(root.querySelector('[data-testid="stock-prep-tab-members"]')).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-tab-ops"]')).not.toBeNull()
      app!.unmount()
      app = null
      container!.innerHTML = ''
      h.apiFetch.mockReset()
    }
  })

  it('SMW-SHELL: the item exists once the server answered (200, or the scope-required 403), and not for a refusing host', async () => {
    answer(() => ok(membersPayload()))
    let root = await mountShell()
    const tab = root.querySelector('[data-testid="stock-prep-tab-members"]') as HTMLButtonElement | null
    expect(tab).not.toBeNull()
    tab!.click()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).toBe('members')
    expect(root.querySelector('[data-testid="stock-prep-members-page"]')).not.toBeNull()
    app!.unmount()
    app = null
    container!.innerHTML = ''

    answer(() => refused(403, 'ROLE_DELEGATION_SCOPE_REQUIRED'))
    root = await mountShell()
    ;(root.querySelector('[data-testid="stock-prep-tab-members"]') as HTMLButtonElement).click()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-members-scope-required"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-members-page"]')).toBeNull()
    app!.unmount()
    app = null
    container!.innerHTML = ''

    // A stock-prep:admin holder who is NOT the delegated admin: the host port refuses ⇒ hidden.
    answer(() => refused(403, 'STOCK_PREP_MEMBERS_FORBIDDEN'))
    root = await mountShell()
    expect(root.querySelector('[data-testid="stock-prep-tab-members"]')).toBeNull()
  })

  it('SMW-SHELL: below the workbench-admin tier the read is never issued and the item never renders', async () => {
    for (const permissions of [['stock-prep:read'], ['stock-prep:read', 'stock-prep:operate'], ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull']]) {
      h.permissions = permissions
      h.roles = []
      expect(canOpenStockPrepMembersPage({ roles: [], permissions })).toBe(false)
      answer(() => ok(membersPayload()))
      const root = await mountShell()
      expect(membersCalls(), permissions.join('+')).toEqual([])
      expect(root.querySelector('[data-testid="stock-prep-tab-members"]')).toBeNull()
      app!.unmount()
      app = null
      container!.innerHTML = ''
      h.apiFetch.mockReset()
    }
  })

  it('SMW-SHELL: ?tab=members with the switch off lands on the admin landing, never on the page', async () => {
    h.route = { path: '/stock-prep', fullPath: '/stock-prep?tab=members', meta: {}, query: { tab: 'members' } }
    answer(() => refused(404, 'STOCK_PREP_MEMBERS_PAGE_DISABLED'))
    const root = await mountShell()
    expect(root.querySelector('[data-testid="stock-prep-panel"]')?.getAttribute('data-active')).not.toBe('members')
    expect(root.querySelector('[data-testid="stock-prep-members"]')).toBeNull()
  })

  // ── SMW-PAGE ──────────────────────────────────────────────────────────────────────────────────

  it('keeps the appointment result through failed refresh attempts', async () => {
    let ready = false
    answer(() => ready ? ok(membersPayload()) : refused(503, 'STOCK_PREP_MEMBERS_BUSY'), (url) => {
      if (url.includes('/role-delegation/users?')) return ok({ items: [{ id: 'u_floor', name: '甲' }] })
      if (url.endsWith('/roles/assign')) return ok({})
      if (url.endsWith('/admission')) return refused(503, 'UNAVAILABLE')
      return null
    })
    const initial = membersPayload({ builtInRoles: [role('stock-prep_frontline')], audit: { available: true, entries: [] } })
    const root = await mountPage({ kind: 'ready', view: clampStockPrepMembersView(initial)! })
    const form = root.querySelector('[data-testid="stock-prep-members-appoint-form-stock-prep_frontline"]')!
    form.querySelector<HTMLButtonElement>('[data-testid="stock-prep-members-search"]')!.click()
    await flush()
    form.querySelector<HTMLButtonElement>('[data-testid="stock-prep-members-appoint"]')!.click()
    await flush()
    const reload = () => root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-members-reload"]')!
    const result = () => root.querySelector('[data-testid="stock-prep-members-notice"]')?.textContent
    expect(result()).toContain('已任命，但插件使用还没开通')
    expect(root.querySelector('[data-testid="stock-prep-members-error"]')?.textContent).toContain('重新读取失败')
    reload().click()
    await flush()
    expect(result()).toContain('已任命，但插件使用还没开通')
    ready = true
    reload().click()
    await flush()
    expect(result()).toBeUndefined()
    expect(membersCalls().filter(url => url.endsWith('/roles/assign'))).toHaveLength(1)
    expect(membersCalls().filter(url => url.endsWith('/admission'))).toHaveLength(1)
  })

  it('SMW-PAGE: the built-in floor role is labelled "Operator" in English (owner 2026-10-12, R-39)', async () => {
    h.locale = 'en-US'
    answer(() => ok(membersPayload()))
    const root = await mountPage({ kind: 'ready', view: clampStockPrepMembersView(membersPayload())! })
    const frontline = root.querySelector('[data-testid="stock-prep-members-role-stock-prep_frontline"]')!
    expect(frontline.querySelector('.sp-members__role-title strong')?.textContent).toBe('Operator')
    expect(frontline.textContent).not.toContain('Floor operator')
  })

  it('SMW-PAGE: built-ins read-only, the main administrator never appointable, custom roles editable, tables add-only', async () => {
    answer(() => ok(membersPayload()))
    const root = await mountPage({ kind: 'ready', view: clampStockPrepMembersView(membersPayload())! })
    const admin = root.querySelector('[data-testid="stock-prep-members-role-stock-prep_admin"]')!
    expect(admin.querySelector('[data-testid="stock-prep-members-main-admin-note"]')).not.toBeNull()
    expect(admin.querySelector('[data-testid="stock-prep-members-appoint-form-stock-prep_admin"]')).toBeNull()
    expect(admin.querySelector('[data-testid="stock-prep-members-revoke"]')).toBeNull()
    expect(admin.querySelector('[data-testid="stock-prep-members-custom-role-save"]')).toBeNull()
    const puller = root.querySelector('[data-testid="stock-prep-members-role-stock-prep_puller"]')!
    expect(puller.querySelector('[data-testid="stock-prep-members-appoint-form-stock-prep_puller"]')).not.toBeNull()
    expect(puller.querySelector('[data-testid="stock-prep-members-custom-role-save"]')).toBeNull()
    const developer = root.querySelector('[data-testid="stock-prep-members-role-stock-prep_developer"]')!
    expect(developer.getAttribute('data-installed')).toBe('false')
    expect(developer.querySelector('[data-testid="stock-prep-members-role-not-installed"]')).not.toBeNull()
    const frontline = root.querySelector('[data-testid="stock-prep-members-role-stock-prep_frontline"]')!
    expect(frontline.querySelector('[data-testid="stock-prep-members-admit"]')).not.toBeNull()
    expect(frontline.querySelector('[data-testid="stock-prep-members-out-of-scope"]')?.textContent).toContain('2')
    // owner 2026-10-12 (R-39): the built-in floor role is labelled 「操作人员」 (id unchanged).
    expect(frontline.querySelector('.sp-members__role-title strong')?.textContent).toBe('操作人员')
    expect(frontline.textContent).not.toContain('一线填写')
    const custom = root.querySelector(`[data-testid="stock-prep-members-role-${CUSTOM}"]`)!
    expect(custom.querySelector('[data-testid="stock-prep-members-custom-role-save"]')).not.toBeNull()
    expect(custom.querySelector('[data-testid="stock-prep-members-custom-role-sheets"]')?.textContent).toContain('PRJ-SYN-A')
    // Only ACTIVE sheets the role does not hold yet are offered; nothing offers a removal.
    expect(custom.querySelector(`[data-testid="stock-prep-members-custom-role-table-${CUSTOM}-PRJ-SYN-B"]`)).not.toBeNull()
    expect(custom.querySelector(`[data-testid="stock-prep-members-custom-role-table-${CUSTOM}-PRJ-SYN-A"]`)).toBeNull()
    expect(custom.querySelector(`[data-testid="stock-prep-members-custom-role-table-${CUSTOM}-PRJ-SYN-C"]`)).toBeNull()
    expect(custom.querySelector('[data-testid="stock-prep-members-custom-role-add-tables"]')).not.toBeNull()
    expect(root.textContent).toContain('第一步不支持从角色上移除项目表')
    expect(root.querySelector('[data-testid="stock-prep-members-audit"]')).not.toBeNull()
    // Never shown: credentials, platform switches, platform codes.
    for (const forbidden of ['multitable:', 'integration:', 'workflow:', 'roles:', 'password', '_ENABLED']) {
      expect(root.textContent, forbidden).not.toContain(forbidden)
    }
  })

  it('SMW-PAGE: the editor offers only the codes this grantor may hand out, and a create sends exactly them', async () => {
    const view = clampStockPrepMembersView(membersPayload({ grantableCodes: ['stock-prep:read'] }))!
    answer(() => ok(membersPayload({ grantableCodes: ['stock-prep:read'] })), (url) => (url === `${MEMBERS_URL}/custom-roles` ? ok({ roleId: 'stock-prep_c_ffffffff' }, 201) : null))
    const root = await mountPage({ kind: 'ready', view })
    expect(root.querySelector('[data-testid="stock-prep-members-custom-role-new-code-stock-prep:read"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-members-custom-role-new-code-stock-prep:operate"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-members-custom-role-new-code-stock-prep:admin"]')).toBeNull()
    const name = root.querySelector('[data-testid="stock-prep-members-custom-role-new-name"]') as HTMLInputElement
    name.value = '采购只读'
    name.dispatchEvent(new Event('input'))
    ;(root.querySelector('[data-testid="stock-prep-members-custom-role-new-code-stock-prep:read"]') as HTMLInputElement).click()
    await flush()
    ;(root.querySelector('[data-testid="stock-prep-members-custom-role-create"]') as HTMLButtonElement).click()
    await flush()
    const create = h.apiFetch.mock.calls.find(([url]) => url === `${MEMBERS_URL}/custom-roles`)
    expect(create).toBeTruthy()
    expect(JSON.parse(String((create![1] as RequestInit).body))).toEqual({ name: '采购只读', permissionCodes: ['stock-prep:read'] })
    // After a write the page re-reads the server.
    expect(h.apiFetch.mock.calls.filter(([url]) => url === MEMBERS_URL).length).toBeGreaterThanOrEqual(1)
  })

  it('SMW-PAGE (S1): a locked role says 「含平台权限，需平台管理员处理」 and offers no edit, table, appoint, revoke or admit control', async () => {
    const LOCKED = 'stock-prep_c_0badc0de'
    const member = { userId: 'u_locked_member', name: '丙', email: null, username: null, admitted: false }
    const payload = membersPayload({
      builtInRoles: [
        role('stock-prep_admin', { permissionCodes: ['stock-prep:admin'], appointable: false }),
        role('stock-prep_frontline', { locked: true, foreignCodeCount: 1, otherCodeCount: 1, appointable: false, members: [member] }),
      ],
      customRoles: [
        role(CUSTOM, { name: '仓库只填两张表', sheetIds: [SHEET_A], otherSheetCount: 0 }),
        role(LOCKED, { name: '看似自定义', locked: true, foreignCodeCount: 1, otherCodeCount: 1, editable: false, appointable: false, members: [member], sheetIds: [], otherSheetCount: 0 }),
      ],
    })
    answer(() => ok(payload))
    const root = await mountPage({ kind: 'ready', view: clampStockPrepMembersView(payload)! })
    for (const id of [LOCKED, 'stock-prep_frontline']) {
      const el = root.querySelector(`[data-testid="stock-prep-members-role-${id}"]`)!
      expect(el.querySelector('[data-testid="stock-prep-members-role-locked"]')?.textContent, id).toContain('含平台权限，需平台管理员处理')
      for (const control of ['stock-prep-members-custom-role-save', 'stock-prep-members-custom-role-add-tables', 'stock-prep-members-revoke', 'stock-prep-members-admit', `stock-prep-members-appoint-form-${id}`, `stock-prep-members-custom-role-name-${id}`]) {
        expect(el.querySelector(`[data-testid="${control}"]`), `${id} ${control}`).toBeNull()
      }
      expect(el.querySelector('[data-testid="stock-prep-members-member"]'), `${id}: members are still listed`).not.toBeNull()
    }
    // The unlocked custom role keeps its controls.
    const open = root.querySelector(`[data-testid="stock-prep-members-role-${CUSTOM}"]`)!
    expect(open.querySelector('[data-testid="stock-prep-members-role-locked"]')).toBeNull()
    expect(open.querySelector('[data-testid="stock-prep-members-custom-role-save"]')).not.toBeNull()
    expect(open.querySelector('[data-testid="stock-prep-members-custom-role-add-tables"]')).not.toBeNull()
  })

  it('SMW-PAGE (S11): Save sends only what changed — a rename carries no permissionCodes; nothing changed sends nothing', async () => {
    const ROLE_URL = `${MEMBERS_URL}/custom-roles/${CUSTOM}`
    const patches = () => h.apiFetch.mock.calls.filter(([url, init]) => url === ROLE_URL && (init as RequestInit | undefined)?.method === 'PATCH').map(([, init]) => JSON.parse(String((init as RequestInit).body)))
    const scenarios: Array<[string, (root: HTMLDivElement) => void, Array<Record<string, unknown>>]> = [
      ['rename only', (root) => {
        const input = root.querySelector(`[data-testid="stock-prep-members-custom-role-name-${CUSTOM}"]`) as HTMLInputElement
        input.value = '  改名  '
        input.dispatchEvent(new Event('input'))
      }, [{ name: '改名' }]],
      ['codes only', (root) => {
        (root.querySelector(`[data-testid="stock-prep-members-custom-role-code-${CUSTOM}-stock-prep:operate"]`) as HTMLInputElement).click()
      }, [{ permissionCodes: ['stock-prep:read', 'stock-prep:operate'], expectedPermissionCodes: ['stock-prep:read'] }]],
      ['both', (root) => {
        const input = root.querySelector(`[data-testid="stock-prep-members-custom-role-name-${CUSTOM}"]`) as HTMLInputElement
        input.value = '改名'
        input.dispatchEvent(new Event('input'))
        ;(root.querySelector(`[data-testid="stock-prep-members-custom-role-code-${CUSTOM}-stock-prep:read"]`) as HTMLInputElement).click()
      }, [{ name: '改名', permissionCodes: [], expectedPermissionCodes: ['stock-prep:read'] }]],
      ['nothing', () => {}, []],
    ]
    for (const [name, change, expected] of scenarios) {
      answer(() => ok(membersPayload()), (url, init) => (url === ROLE_URL && init?.method === 'PATCH' ? ok({ roleId: CUSTOM }) : null))
      const root = await mountPage({ kind: 'ready', view: clampStockPrepMembersView(membersPayload())! })
      change(root)
      await flush()
      ;(root.querySelector(`[data-testid="stock-prep-members-role-${CUSTOM}"] [data-testid="stock-prep-members-custom-role-save"]`) as HTMLButtonElement).click()
      await flush()
      expect(patches(), name).toEqual(expected)
      if (expected.length === 0) expect(root.querySelector('[data-testid="stock-prep-members-notice"]')?.textContent).toContain('没有需要保存的修改')
      app!.unmount()
      app = null
      container!.innerHTML = ''
      h.apiFetch.mockReset()
    }
  })

  it('keeps the other role’s rename on reread and clears the saved edit before reread', async () => {
    const other = 'stock-prep_c_ffffffff'
    const roles = [role(CUSTOM, { name: 'A' }), role(other, { name: 'B' })]
    h.route.query = { tab: 'members' }
    answer(() => ok(membersPayload({ customRoles: roles })))
    const root = await mountShell()
    const name = (id: string) => root.querySelector<HTMLInputElement>(`[data-testid="stock-prep-members-custom-role-name-${id}"]`)!
    const save = (id: string) => root.querySelector<HTMLButtonElement>(
      `[data-testid="stock-prep-members-role-${id}"] [data-testid="stock-prep-members-custom-role-save"]`,
    )!
    const canLeave = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
    for (const id of [CUSTOM, other]) {
      name(id).value += '1'
      name(id).dispatchEvent(new Event('input'))
    }
    roles[0].name = 'A1'
    h.apiFetch.mockResolvedValueOnce(ok({ roleId: CUSTOM }))
    save(CUSTOM).click()
    await flush()
    expect(membersCalls()).toEqual([MEMBERS_URL, `${MEMBERS_URL}/custom-roles/${CUSTOM}`, MEMBERS_URL])
    expect(name(other).value).toBe('B1')
    expect(canLeave()).toBe(false)

    let finish!: (response: Response) => void
    h.apiFetch.mockResolvedValueOnce(ok({ roleId: other })).mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
    save(other).click()
    await flush()
    expect(root.querySelector('[data-testid="stock-prep-members-notice"]')?.textContent).toContain('已保存')
    expect(save(other).disabled).toBe(true)
    expect(canLeave()).toBe(true)
    roles[1].name = 'B1'
    finish(ok(membersPayload({ customRoles: roles })))
    await flush()
  })

  describe('a re-read while a custom role has unsaved edits', () => {
    const ROLE_URL = `${MEMBERS_URL}/custom-roles/${CUSTOM}`
    const box = (root: HTMLElement, code: string) => root.querySelector<HTMLInputElement>(`[data-testid="stock-prep-members-custom-role-code-${CUSTOM}-stock-prep:${code}"]`)!
    const nameInput = (root: HTMLElement) => root.querySelector<HTMLInputElement>(`[data-testid="stock-prep-members-custom-role-name-${CUSTOM}"]`)!
    const changedNotice = (root: HTMLElement) => root.querySelector(`[data-testid="stock-prep-members-role-${CUSTOM}"] [data-testid="stock-prep-members-role-changed-by-others"]`)?.textContent ?? null
    const ticked = (root: HTMLElement) => ['read', 'operate', 'pull'].filter((code) => box(root, code)?.checked)
    const rename = (root: HTMLElement, value: string) => {
      nameInput(root).value = value
      nameInput(root).dispatchEvent(new Event('input'))
    }
    /** Another action on the page (turning on one member's plugin access) makes it read the server again. */
    const reread = async (root: HTMLElement) => {
      const before = membersCalls().filter((url) => url === MEMBERS_URL).length
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-members-admit"]')!.click()
      await flush()
      expect(membersCalls().filter((url) => url === MEMBERS_URL).length).toBe(before + 1)
    }
    const save = async (root: HTMLElement) => {
      root.querySelector<HTMLButtonElement>(`[data-testid="stock-prep-members-role-${CUSTOM}"] [data-testid="stock-prep-members-custom-role-save"]`)!.click()
      await flush()
      return h.apiFetch.mock.calls.filter(([url]) => url === ROLE_URL).map(([, init]) => JSON.parse(String((init as RequestInit).body)))
    }
    /** `server` is the stored role: change it to act as the other administrator. A save is applied to it. */
    async function open(codes: string[], grantable = ['read', 'operate', 'pull']) {
      const full = (list: string[]) => list.map((code) => `stock-prep:${code}`)
      const server = { name: 'A', codes, grantable }
      const payload = () => membersPayload({
        grantableCodes: full(server.grantable),
        customRoles: [role(CUSTOM, { name: server.name, permissionCodes: full(server.codes) })],
      })
      answer(() => ok(payload()), (url, init) => {
        if (url !== ROLE_URL) return null
        const body = JSON.parse(String(init!.body)) as { name?: string; permissionCodes?: string[]; expectedPermissionCodes?: string[] }
        if (body.permissionCodes && (body.expectedPermissionCodes?.length !== server.codes.length
          || !full(server.codes).every(code => body.expectedPermissionCodes?.includes(code)))) {
          return refused(409, 'STOCK_PREP_CUSTOM_ROLE_PERMISSIONS_CONFLICT')
        }
        if (body.name !== undefined) server.name = body.name
        if (body.permissionCodes) server.codes = body.permissionCodes.map((code) => code.replace('stock-prep:', ''))
        return ok({ roleId: CUSTOM })
      })
      const root = await mountPage({ kind: 'ready', view: clampStockPrepMembersView(payload())! })
      return { root, server }
    }

    it('keeps edits on 409 and on a failed read, then saves against the newer permissions only after review', async () => {
      const { root, server } = await open(['read'])
      const reload = () => root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-members-reload"]')
      const error = () => root.querySelector('[data-testid="stock-prep-members-error"]')?.textContent
      rename(root, '采购')
      box(root, 'operate').click()
      server.codes = ['read', 'pull']
      const stale = { name: '采购', permissionCodes: ['stock-prep:read', 'stock-prep:operate'], expectedPermissionCodes: ['stock-prep:read'] }
      expect(await save(root)).toEqual([stale])
      expect(membersCalls()).toEqual([ROLE_URL])
      expect(error()).toContain('重新读取权限')
      expect(root.querySelector('[data-testid="stock-prep-members-notice"]')).toBeNull()
      expect(server.name).toBe('A')
      expect(ticked(root)).toEqual(['read', 'operate'])

      h.apiFetch.mockResolvedValueOnce(refused(503, 'STOCK_PREP_MEMBERS_BUSY'))
      reload()!.click()
      await flush()
      expect(error()).toContain('稍后重试')
      expect(nameInput(root).value).toBe('采购')
      expect(ticked(root)).toEqual(['read', 'operate'])
      reload()!.click()
      await flush()
      expect(membersCalls()).toEqual([ROLE_URL, MEMBERS_URL, MEMBERS_URL])
      expect(error()).toBeUndefined()
      expect(reload()).toBeNull()
      expect(changedNotice(root)).toContain('这个角色刚被别人改过')
      expect(ticked(root)).toEqual(['read', 'operate', 'pull'])
      expect(nameInput(root).value).toBe('采购')
      expect(server.codes).toEqual(['read', 'pull'])
      expect(await save(root)).toEqual([stale, {
        name: '采购', permissionCodes: ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'],
        expectedPermissionCodes: ['stock-prep:read', 'stock-prep:pull'],
      }])
      expect(server.codes).toEqual(['read', 'operate', 'pull'])
      expect(changedNotice(root)).toBeNull()
    })

    it('rechecks pending project selections against the latest registrations after a 409', async () => {
      const { root, server } = await open(['read'])
      const table = (suffix: string) => root.querySelector<HTMLInputElement>(
        `[data-testid="stock-prep-members-custom-role-table-${CUSTOM}-PRJ-SYN-${suffix}"]`,
      )!
      const add = () => root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-members-custom-role-add-tables"]')
      table('A').click()
      await nextTick()
      table('B').click()
      await nextTick()
      box(root, 'operate').click()
      server.codes = ['read', 'pull']
      await save(root)
      expect(table('A').checked).toBe(true)
      expect(table('B').checked).toBe(true)

      let finish!: (response: Response) => void
      h.apiFetch.mockResolvedValueOnce(ok(membersPayload({
        customRoles: [role(CUSTOM, { name: server.name, permissionCodes: ['stock-prep:read', 'stock-prep:pull'] })],
      }))).mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve }))
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-members-reload"]')!.click()
      await flush()
      expect(add()?.disabled ?? true).toBe(true)
      add()?.click()
      await flush()
      expect(membersCalls()).toEqual([ROLE_URL, MEMBERS_URL])
      finish(ok({ items: [
        { projectNo: 'PRJ-SYN-A', targetId: 'pt-a', status: 'active', sheetId: SHEET_A },
        { projectNo: 'PRJ-SYN-B', targetId: 'pt-rebuilt', status: 'active', sheetId: SHEET_B },
      ] }))
      await flush()
      expect(table('A').checked).toBe(true)
      expect(table('B').checked).toBe(false)
      expect(ticked(root)).toEqual(['read', 'operate', 'pull'])

      add()!.click()
      await flush()
      const grants = h.apiFetch.mock.calls.filter(([url]) => url === `${ROLE_URL}/project-targets`)
      expect(grants.map(([, init]) => JSON.parse(String((init as RequestInit).body)))).toEqual([
        { projectNos: ['PRJ-SYN-A'], expectedTargetIds: { 'PRJ-SYN-A': 'pt-a' } },
      ])
      expect(table('A').checked).toBe(false)
    })

    it('distinguishes a committed save from a failed refresh and retries only the read', async () => {
      const { root, server } = await open(['read'])
      box(root, 'operate').click()
      h.apiFetch.mockResolvedValueOnce(ok({ roleId: CUSTOM })).mockResolvedValueOnce(refused(503, 'STOCK_PREP_MEMBERS_BUSY'))
      expect(await save(root)).toEqual([{
        permissionCodes: ['stock-prep:read', 'stock-prep:operate'], expectedPermissionCodes: ['stock-prep:read'],
      }])
      expect(membersCalls()).toEqual([ROLE_URL, MEMBERS_URL])
      expect(root.textContent).toContain('已保存，但重新读取失败')
      expect(root.textContent).not.toContain('操作没有成功')
      server.codes = ['read', 'operate', 'pull']
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-members-reload"]')!.click()
      await flush()
      expect(membersCalls()).toEqual([ROLE_URL, MEMBERS_URL, MEMBERS_URL])
      expect(ticked(root)).toEqual(['read', 'operate', 'pull'])
      expect(root.querySelector('[data-testid="stock-prep-members-error"]')).toBeNull()
      expect(root.querySelector('[data-testid="stock-prep-members-reload"]')).toBeNull()
    })

    it('refreshes an initially empty role after a conflict', async () => {
      const { root, server } = await open([], ['read', 'operate'])
      box(root, 'read').click()
      server.codes = ['pull']
      const stale = { permissionCodes: ['stock-prep:read'], expectedPermissionCodes: [] }
      expect(await save(root)).toEqual([stale])
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-members-reload"]')!.click()
      await flush()
      expect(box(root, 'read').checked).toBe(true)
      expect(box(root, 'read').disabled).toBe(true)
      expect(box(root, 'pull')).toBeNull()
      expect(await save(root)).toEqual([stale])
      expect(server.codes).toEqual(['pull'])
    })

    it('offers a fresh read after a 403', async () => {
      const { root, server } = await open(['read', 'pull'])
      rename(root, '采购')
      box(root, 'pull').click()
      server.grantable = ['read', 'operate']
      h.apiFetch.mockResolvedValueOnce(refused(403, 'STOCK_PREP_CUSTOM_ROLE_EXCEEDS_GRANTOR'))
      const stale = { name: '采购', permissionCodes: ['stock-prep:read'], expectedPermissionCodes: ['stock-prep:read', 'stock-prep:pull'] }
      expect(await save(root)).toEqual([stale])
      expect(root.querySelector('[data-testid="stock-prep-members-error"]')?.textContent).toContain('不能授予')
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-members-reload"]')!.click()
      await flush()
      expect(box(root, 'pull')).toBeNull()
      expect(box(root, 'read').disabled).toBe(true)
      expect(nameInput(root).value).toBe('采购')
      expect(await save(root)).toEqual([stale, { name: '采购' }])
      expect(server.codes).toEqual(['read', 'pull'])
    })

    it.each([
      ['others added a code', ['read'], 'operate', ['read', 'pull'], ['read', 'operate', 'pull']],
      ['others removed a code', ['read', 'pull'], 'operate', ['read'], ['read', 'operate']],
      ['others added a code while the user removed one', ['read', 'operate'], 'operate', ['read', 'operate', 'pull'], ['read', 'pull']],
    ])('%s: it survives, and so does the user\'s own tick', async (_name, start, toggled, others, expected) => {
      const { root, server } = await open(start)
      box(root, toggled).click()
      server.codes = others
      await reread(root)
      expect(ticked(root)).toEqual(expected)
      expect(changedNotice(root)).toContain('这个角色刚被别人改过')
      expect(changedNotice(root)).not.toContain('名称也被别人改成了')
      // A second re-read with nothing new keeps both the edit and the notice.
      await reread(root)
      expect(ticked(root)).toEqual(expected)
      expect(changedNotice(root)).not.toBeNull()

      expect(await save(root)).toEqual([{
        permissionCodes: expected.map((code) => `stock-prep:${code}`),
        expectedPermissionCodes: others.map((code) => `stock-prep:${code}`),
      }])
      expect(ticked(root)).toEqual(expected)
      expect(changedNotice(root)).toBeNull()
    })

    it('both renamed: keeps the typed name, says so, and a save leaves the other administrator\'s codes alone', async () => {
      const { root, server } = await open(['read'])
      rename(root, '我的名称')
      server.name = '别人的名称'
      server.codes = ['read', 'pull']
      await reread(root)
      expect(nameInput(root).value).toBe('我的名称')
      expect(ticked(root)).toEqual(['read', 'pull'])
      expect(changedNotice(root)).toContain('名称也被别人改成了「别人的名称」')
      expect(await save(root)).toEqual([{ name: '我的名称' }])
      expect(server.codes).toEqual(['read', 'pull'])
      expect(changedNotice(root)).toBeNull()
    })

    it.each([
      ['with a re-read in between', true],
      ['without a re-read', false],
    ])('both renamed, then the user takes the other name: a later name is not called a clash (%s)', async (_name, readAgain) => {
      const { root, server } = await open(['read'])
      box(root, 'operate').click()
      rename(root, '我的名称')
      server.name = '别人的名称'
      await reread(root)
      expect(changedNotice(root)).toContain('名称也被别人改成了「别人的名称」')
      rename(root, '别人的名称')
      await nextTick()
      if (readAgain) await reread(root)
      rename(root, '新的名称')
      await nextTick()
      // The tick is still the one made before the others' change, so the notice itself stays.
      expect(changedNotice(root)).toContain('这个角色刚被别人改过')
      expect(changedNotice(root)).not.toContain('名称也被别人改成了')
    })

    it('only others renamed: takes the new name, keeps the tick, and does not claim a name was kept', async () => {
      const { root, server } = await open(['read'])
      box(root, 'operate').click()
      server.name = '别人的名称'
      await reread(root)
      expect(nameInput(root).value).toBe('别人的名称')
      expect(changedNotice(root)).toContain('这个角色刚被别人改过')
      expect(changedNotice(root)).not.toContain('名称也被别人改成了')
      expect(await save(root)).toMatchObject([{ permissionCodes: ['stock-prep:read', 'stock-prep:operate'] }])
    })

    it('shows no notice when nobody else changed the role, or when the user has nothing unsaved', async () => {
      const { root, server } = await open(['read'])
      box(root, 'operate').click()
      await reread(root)
      expect(ticked(root)).toEqual(['read', 'operate'])
      expect(changedNotice(root)).toBeNull()

      server.codes = ['read', 'pull']
      await reread(root)
      expect(changedNotice(root)).not.toBeNull()
      box(root, 'operate').click()
      await nextTick()
      expect(changedNotice(root), 'the user took the edit back').toBeNull()
      box(root, 'operate').click()
      await nextTick()
      expect(changedNotice(root), 'a new edit made on the already up-to-date role').toBeNull()
      box(root, 'operate').click()
      server.codes = ['read']
      await reread(root)
      expect(ticked(root)).toEqual(['read'])
      expect(changedNotice(root)).toBeNull()
    })

    it('never replaces the role with a partial set after someone adds a code the user cannot edit', async () => {
      const { root, server } = await open(['read'], ['read', 'operate'])
      box(root, 'operate').click()
      server.codes = ['read', 'pull']
      await reread(root)
      expect(box(root, 'pull')).toBeNull()
      expect(changedNotice(root)).not.toBeNull()
      expect(await save(root)).toEqual([])
      expect(server.codes).toEqual(['read', 'pull'])
      expect(ticked(root)).toEqual(['read', 'operate'])
      expect(root.querySelector('[data-testid="stock-prep-members-role-limited"]')?.textContent).toContain('请让有完整权限的管理员修改')

      // Reverting only the ticks leaves the typed name intact. A rename is still allowed.
      rename(root, '采购')
      root.querySelector<HTMLButtonElement>('[data-testid="stock-prep-members-reset-ticks"]')!.click()
      await nextTick()
      expect(ticked(root)).toEqual(['read'])
      expect(await save(root)).toEqual([{ name: '采购' }])
      expect(server.codes).toEqual(['read', 'pull'])
    })

    it('keeps a partial editor read-only until the full role becomes editable again', async () => {
      const { root, server } = await open(['read', 'pull'], ['read', 'operate'])
      expect(box(root, 'operate').disabled).toBe(true)
      expect(await save(root)).toEqual([])
      server.grantable.push('pull')
      await reread(root)
      expect(box(root, 'operate').disabled).toBe(false)
      box(root, 'operate').click()
      const requests = await save(root)
      expect(requests).toHaveLength(1)
      expect([...requests[0].permissionCodes].sort()).toEqual(['stock-prep:operate', 'stock-prep:pull', 'stock-prep:read'])
    })

    it('a stored code that only now becomes editable stays ticked and is not taken for someone else\'s change', async () => {
      const { root, server } = await open(['read', 'pull'], ['read', 'operate'])
      rename(root, '采购')
      server.grantable = ['read', 'operate', 'pull']
      await reread(root)
      expect(ticked(root)).toEqual(['read', 'pull'])
      expect(nameInput(root).value).toBe('采购')
      expect(changedNotice(root)).toBeNull()
    })
  })

  it('SMW-PAGE: the add-tables control only exists when project sheets can be listed', async () => {
    answer(() => ok(membersPayload()), (url) => (url.includes('/project-targets') ? refused(404, 'STOCK_PREPARATION_PROJECT_SHEETS_DISABLED') : null))
    const root = await mountPage({ kind: 'ready', view: clampStockPrepMembersView(membersPayload())! })
    expect(root.querySelector('[data-testid="stock-prep-members-custom-role-add-tables"]')).toBeNull()
    expect(root.querySelector('[data-testid="stock-prep-members-custom-role-save"]')).not.toBeNull()
  })

  it('SMW-PAGE: scope-required renders the notice and no control at all', async () => {
    const root = await mountPage({ kind: 'scope-required' })
    expect(root.querySelector('[data-testid="stock-prep-members-scope-required"]')).not.toBeNull()
    for (const capability of STOCK_PREP_WORKBENCH_CAPABILITIES.filter((entry) => entry.capability.startsWith('members.'))) {
      expect(root.querySelector(`[data-testid="${capability.control}"]`), capability.control!).toBeNull()
    }
  })

  // ── SMW-ALIGN ─────────────────────────────────────────────────────────────────────────────────

  it('SMW-ALIGN: the members rows are byte-equal to the plugin manifest, and every rendered members control is one the SERVER grants', async () => {
    const pick = (rows: readonly Record<string, unknown>[]) => rows.filter((row) => String(row.capability).startsWith('members.'))
    expect(JSON.stringify(pick(STOCK_PREP_WORKBENCH_CAPABILITIES as unknown as Record<string, unknown>[])))
      .toBe(JSON.stringify(pick(backendAccess.STOCK_PREP_WORKBENCH_CAPABILITIES)))
    const membersControls = STOCK_PREP_WORKBENCH_CAPABILITIES.filter((entry) => entry.capability.startsWith('members.')).map((entry) => entry.control as string)
    for (const actor of [{ roles: [] as string[], permissions: ['stock-prep:admin'] }, { roles: ['admin'], permissions: ['integration:admin'] }]) {
      h.roles = actor.roles
      h.permissions = actor.permissions
      answer(() => ok(membersPayload()))
      const root = await mountPage({ kind: 'ready', view: clampStockPrepMembersView(membersPayload())! })
      const rendered = membersControls.filter((control) => root.querySelector(`[data-testid="${control}"]`) !== null).sort()
      const serverGranted = (backendAccess.grantedStockPrepCapabilities([...actor.permissions, ...actor.roles.map((r) => `role:${r}`)]) as string[])
      const grantedControls = STOCK_PREP_WORKBENCH_CAPABILITIES.filter((entry) => serverGranted.includes(entry.capability)).map((entry) => entry.control)
      for (const control of rendered) expect(grantedControls, `${control} must be server-granted`).toContain(control)
      // With a custom role and listable sheets the page renders all four: nothing granted is hidden.
      expect(rendered).toEqual([...membersControls].sort())
      expect(visibleStockPrepControls(actor)).toEqual(expect.arrayContaining(membersControls))
      app!.unmount()
      app = null
      container!.innerHTML = ''
    }
    // Below the tier nobody is granted any members capability, on either side.
    for (const permissions of [['stock-prep:read'], ['stock-prep:read', 'stock-prep:operate', 'stock-prep:pull'], ['stock-prep:*'], ['*:*']]) {
      expect((backendAccess.grantedStockPrepCapabilities(permissions) as string[]).filter((id) => id.startsWith('members.')), permissions.join('+')).toEqual([])
      expect(visibleStockPrepControls({ roles: [], permissions }).filter((control) => membersControls.includes(control))).toEqual([])
    }
  })
})

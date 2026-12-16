/**
 * Role member add/remove on the roles page.
 * Confirmation is frozen to the user and role shown in the dialog. Opening the dialog
 * previews once. Confirm posts one commit receipt. Recovery is GET. There is no
 * assign or unassign fallback.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'
import { useAuth } from '../src/composables/useAuth'
import { ADMIN_AUTHORIZATION_PENDING_STORAGE_KEY } from '../src/utils/adminAuthorizationOperation'
import RoleManagementView from '../src/views/RoleManagementView.vue'

const apiFetchMock = vi.fn()

vi.mock('../src/utils/api', () => ({
  apiFetch: (...args: unknown[]) => apiFetchMock(...args),
}))

const PERMISSIONS = [
  { code: 'attendance:read', name: 'Attendance Read', description: 'Read attendance records and summaries' },
  { code: 'stock-prep:read', name: 'Stock Prep Read', description: null },
  { code: 'custom:note', name: 'Floor only', description: 'Keep this note', category: '现场' },
]

type RoleRow = {
  id: string
  name: string
  permissions: string[]
  memberCount: number
  updatedAt?: string | null
  admissionNamespaces?: unknown
}

const UPDATED_AT = '2026-11-11T03:04:05.000Z'
const PREVIEW_PATH = '/api/admin/authorization-operations/preview'
const COMMIT_PATH = '/api/admin/authorization-operations'

type FetchInit = { method?: string; body?: string }
type JsonResult = ReturnType<typeof jsonResponse>

function roleRow(overrides: Partial<RoleRow> & Pick<RoleRow, 'id' | 'name'>): RoleRow {
  return {
    permissions: [],
    memberCount: 1,
    updatedAt: UPDATED_AT,
    ...overrides,
  }
}

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  }
}

function accessBody(userId: string, roles: string[], name = '甲一') {
  return {
    ok: true,
    data: {
      user: { id: userId, name },
      roles,
      permissions: ['attendance:read'],
      isAdmin: roles.includes('admin'),
    },
  }
}

type Deferred = {
  resolve: (value: ReturnType<typeof jsonResponse>) => void
  reject: (reason?: unknown) => void
}

function defer(bucket: Deferred[]): Promise<ReturnType<typeof jsonResponse>> {
  return new Promise((resolve, reject) => {
    bucket.push({ resolve, reject })
  })
}

async function flushUi(cycles = 12): Promise<void> {
  for (let index = 0; index < cycles; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function parseBody(init?: FetchInit): Record<string, unknown> | null {
  return init?.body ? JSON.parse(init.body) as Record<string, unknown> : null
}

function actionOf(body: Record<string, unknown> | null): { kind: string; roleId: string } | null {
  const action = body?.action
  if (!action || typeof action !== 'object') return null
  const kind = (action as { kind?: unknown }).kind
  const roleId = (action as { roleId?: unknown }).roleId
  if (typeof kind !== 'string' || typeof roleId !== 'string' || !roleId) return null
  return { kind, roleId }
}

type RolePreviewShape = 'role-only' | 'stock-prep-derived-close' | 'unavailable'

let rolePreviewShape: RolePreviewShape = 'role-only'

function impactFor(action: { kind: string; roleId: string } | null) {
  const roleId = action?.roleId || 'role'
  const revoke = action?.kind === 'role.revoke'
  const derivedClose = revoke && rolePreviewShape === 'stock-prep-derived-close'
  return {
    sourceChanges: [{
      source: 'role',
      id: roleId,
      operation: revoke ? 'revoke' as const : 'assign' as const,
      changed: true,
    }],
    admissionChanges: derivedClose
      ? [{ namespace: 'stock-prep', before: true, after: false, cause: 'role_revoke' as const }]
      : [],
    scopeCleanup: [],
    effectiveBefore: [],
    effectiveAfter: [{
      code: derivedClose ? 'stock-prep:read' : 'attendance:read',
      sources: [{ kind: 'role' as const, id: roleId }],
      effective: !revoke,
    }],
    retainedOtherGrants: [],
    warnings: [] as string[],
  }
}

function previewPayload(action: { kind: string; roleId: string } | null) {
  return {
    expectedVersion: `version-${action?.roleId || 'role'}`,
    impact: impactFor(action),
  }
}

let lastCommitted: { id: string; payload: Record<string, unknown> } | null = null

function committedPayload(body: Record<string, unknown> | null): Record<string, unknown> {
  const action = actionOf(body)
  const clientOperationId = body?.clientOperationId
  const payload = {
    status: 'committed',
    clientOperationId,
    receipt: {
      targetUserId: body?.targetUserId,
      action: body?.action,
      impact: impactFor(action),
      resultVersion: 'version-2',
    },
  }
  if (typeof clientOperationId === 'string') lastCommitted = { id: clientOperationId, payload }
  return payload
}

function operationIdFromUrl(url: string): string | null {
  const match = url.match(/^\/api\/admin\/authorization-operations\/([^/]+)$/)
  return match?.[1] ? decodeURIComponent(match[1]) : null
}

function isLegacyRoleWrite(url: string): boolean {
  return url.includes('/roles/assign') || url.includes('/roles/unassign')
}

function authorizationResult(
  url: string,
  init: FetchInit | undefined,
  onCommit?: (url: string, body: Record<string, unknown>) => JsonResult | Promise<JsonResult>,
): JsonResult | Promise<JsonResult> | null {
  const method = init?.method || 'GET'
  if (isLegacyRoleWrite(url)) throw new Error(`old role route ${method} ${url}`)
  if (method === 'POST' && url === PREVIEW_PATH) {
    if (rolePreviewShape === 'unavailable') return jsonResponse({}, 503)
    return jsonResponse(previewPayload(actionOf(parseBody(init))))
  }
  if (method === 'POST' && url === COMMIT_PATH) {
    const body = parseBody(init) || {}
    if (onCommit) return onCommit(url, body)
    return jsonResponse(committedPayload(body))
  }
  if (method === 'GET') {
    const operationId = operationIdFromUrl(url)
    if (!operationId) return null
    if (lastCommitted?.id === operationId) return jsonResponse(lastCommitted.payload)
    return jsonResponse({ status: 'unknown_or_pending', clientOperationId: operationId })
  }
  return null
}

let container: HTMLElement | null = null
let app: App<Element> | null = null
let router: Router | null = null

function rootText(): string {
  return container?.textContent || ''
}

function feedback(): string {
  return container?.querySelector('.role-members__feedback')?.textContent?.trim() || ''
}

function postCalls(): Array<{ url: string; body: Record<string, unknown> | null }> {
  return apiFetchMock.mock.calls.flatMap((call) => {
    const [url, init] = call as [unknown, { method?: string; body?: string } | undefined]
    if (init?.method !== 'POST') return []
    return [{ url: String(url), body: init.body ? JSON.parse(init.body) as Record<string, unknown> : null }]
  })
}

function memberGets(): string[] {
  return apiFetchMock.mock.calls.flatMap((call) => {
    const url = String(call[0])
    const init = call[1] as { method?: string } | undefined
    if (init?.method && init.method !== 'GET') return []
    if (!url.includes('/members')) return []
    return [url]
  })
}

function roleGets(): number {
  return apiFetchMock.mock.calls.filter((call) => String(call[0]) === '/api/admin/roles' && !(call[1] as { method?: string } | undefined)?.method).length
}

function previewCalls(): Array<{ url: string; body: Record<string, unknown> | null }> {
  return postCalls().filter((call) => call.url === PREVIEW_PATH)
}

function commitCalls(): Array<{ url: string; body: Record<string, unknown> | null }> {
  return postCalls().filter((call) => call.url === COMMIT_PATH)
}

function accessGets(): string[] {
  return apiFetchMock.mock.calls.flatMap((call) => {
    const url = String(call[0])
    const init = call[1] as { method?: string } | undefined
    if (init?.method && init.method !== 'GET') return []
    if (!/\/api\/admin\/users\/[^/]+\/access$/.test(url)) return []
    return [url]
  })
}

function operationGets(): string[] {
  return apiFetchMock.mock.calls.flatMap((call) => {
    const url = String(call[0])
    const init = call[1] as { method?: string } | undefined
    if (init?.method && init.method !== 'GET') return []
    if (!operationIdFromUrl(url)) return []
    return [url]
  })
}

function expectNoLegacyRoleWrite(): void {
  expect(postCalls().filter((call) => isLegacyRoleWrite(call.url))).toEqual([])
}

function serverLine(testId: string): string {
  return container?.querySelector(`[data-testid="${testId}"]`)?.textContent?.trim() || ''
}

function roleButton(id: string): HTMLButtonElement {
  const button = Array.from(container?.querySelectorAll('.admin-page__item') || []).find((item) => (
    item.querySelector('span')?.textContent === id
  ))
  if (!button) throw new Error(`role ${id} not found`)
  return button as HTMLButtonElement
}

function memberRow(id: string): HTMLButtonElement {
  const button = container?.querySelector(`[data-role-member-row][data-user-id="${id}"]`)
  if (!button) throw new Error(`member ${id} not found`)
  return button as HTMLButtonElement
}

function candidateRow(id: string): HTMLButtonElement {
  const button = container?.querySelector(`[data-role-member-candidate][data-user-id="${id}"]`)
  if (!button) throw new Error(`candidate ${id} not found`)
  return button as HTMLButtonElement
}

async function selectMember(id: string): Promise<void> {
  memberRow(id).click()
  // Add and remove stay disabled until this selection renders.
  await flushUi()
}

function clickAdd(): void {
  const button = container?.querySelector('[data-role-member-add]') as HTMLButtonElement | null
  if (!button) throw new Error('add button missing')
  button.click()
}

function clickRemove(): void {
  const button = container?.querySelector('[data-role-member-remove]') as HTMLButtonElement | null
  if (!button) throw new Error('remove button missing')
  button.click()
}

function confirmButton(): HTMLButtonElement {
  const button = container?.querySelector('[data-testid="admin-authorization-confirm"]') as HTMLButtonElement | null
  if (!button) throw new Error('confirm button missing')
  return button
}

function cancelButton(): HTMLButtonElement {
  const button = container?.querySelector('[data-testid="admin-authorization-cancel"]') as HTMLButtonElement | null
  if (!button) throw new Error('cancel button missing')
  return button
}

function dialogText(): string {
  return container?.querySelector('[data-testid="admin-authorization-dialog"]')?.textContent || ''
}

function setPhrase(value: string): void {
  const input = container?.querySelector('[data-testid="admin-authorization-phrase"]') as HTMLInputElement | null
  if (!input) throw new Error('phrase input missing')
  input.value = value
  input.dispatchEvent(new Event('input'))
}

function nameInput(): HTMLInputElement {
  const input = container?.querySelector('[data-role-name-input]') as HTMLInputElement | null
  if (!input) throw new Error('name input missing')
  return input
}

function permissionBox(code: string): HTMLInputElement {
  const input = container?.querySelector(`[data-permission-code="${code}"] input`) as HTMLInputElement | null
  if (!input) throw new Error(`checkbox ${code} missing`)
  return input
}

function activeCount(): string {
  return container?.querySelector('.admin-page__item--active small')?.textContent?.trim() || ''
}

async function mountView(): Promise<void> {
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp(RoleManagementView)
  app.mount(container)
  await flushUi()
}

async function mountRouted(query: Record<string, string>): Promise<void> {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/admin/roles', component: RoleManagementView }],
  })
  await router.push({ path: '/admin/roles', query })
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp({ render: () => h(RouterView) })
  app.use(router)
  app.mount(container)
  await router.isReady()
  await flushUi()
}

function install(options: {
  roles: RoleRow[]
  members?: (roleId: string, page: number) => { items: Array<{ id: string; displayName: string; email?: string }>; total: number } | Promise<{ items: Array<{ id: string; displayName: string; email?: string }>; total: number }>
  access?: (userId: string) => ReturnType<typeof jsonResponse> | Promise<ReturnType<typeof jsonResponse>>
  search?: (url: string) => ReturnType<typeof jsonResponse> | Promise<ReturnType<typeof jsonResponse>>
  onCommit?: (url: string, body: Record<string, unknown>) => ReturnType<typeof jsonResponse> | Promise<ReturnType<typeof jsonResponse>>
}): void {
  apiFetchMock.mockImplementation(async (url: string, init?: FetchInit) => {
    const method = init?.method || 'GET'
    const authorization = await authorizationResult(url, init, options.onCommit)
    if (authorization) return authorization
    if (url === '/api/permissions') return jsonResponse({ ok: true, data: PERMISSIONS })
    if (url === '/api/admin/roles' && method === 'GET') {
      return jsonResponse({ ok: true, data: { items: options.roles, total: options.roles.length } })
    }
    const members = url.match(/^\/api\/admin\/roles\/([^/]+)\/members/)
    if (members && method === 'GET') {
      const roleId = decodeURIComponent(members[1] || '')
      const page = Number(new URL(url, 'http://local.test').searchParams.get('page') || '1')
      const pageData = await Promise.resolve(options.members?.(roleId, page) ?? { items: [], total: 0 })
      return jsonResponse({ ok: true, data: { items: pageData.items, page, pageSize: 20, total: pageData.total } })
    }
    const access = url.match(/^\/api\/admin\/users\/([^/]+)\/access$/)
    if (access && method === 'GET') {
      if (!options.access) throw new Error(`unexpected access ${url}`)
      return options.access(decodeURIComponent(access[1] || ''))
    }
    if (url.startsWith('/api/admin/users?') && method === 'GET') {
      if (!options.search) throw new Error(`unexpected search ${url}`)
      return options.search(url)
    }
    throw new Error(`unexpected call ${method} ${url}`)
  })
}

beforeEach(() => {
  apiFetchMock.mockReset()
  lastCommitted = null
  rolePreviewShape = 'role-only'
  sessionStorage.removeItem(ADMIN_AUTHORIZATION_PENDING_STORAGE_KEY)
  useAuth().primeSession({ data: { user: { id: 'principal-1', name: '管理员' } } })
})

afterEach(() => {
  app?.unmount()
  app = null
  router = null
  container?.remove()
  container = null
  sessionStorage.removeItem(ADMIN_AUTHORIZATION_PENDING_STORAGE_KEY)
  useAuth().primeSession(null)
})

describe('RoleManagementView member authorization', () => {
  it('groups permissions with the business name first and the code second', async () => {
    install({
      roles: [roleRow({ id: 'attendance_admin', name: 'Attendance Admin', permissions: ['attendance:read'] })],
    })
    await mountView()
    const attendance = container?.querySelector('[data-permission-group="attendance"]')
    const custom = container?.querySelector('[data-permission-group="现场"]')
    expect(attendance?.querySelector('h4')?.textContent).toContain('考勤')
    expect(attendance?.querySelector('h4')?.textContent).toContain('attendance')
    expect(attendance?.querySelector('strong')?.textContent).toBe('考勤读取')
    expect(attendance?.querySelector('[data-permission-code="attendance:read"] .admin-page__technical-code')?.textContent).toContain('attendance:read')
    expect(attendance?.textContent).not.toContain('Attendance Read')
    expect(custom?.textContent).toContain('Floor only')
    expect(custom?.textContent).toContain('custom:note')
    expect(attendance?.textContent).not.toContain('Floor only')
  })

  it('does not select the first member, and a deep link only selects the requested role and user', async () => {
    install({
      roles: [
        roleRow({ id: 'attendance_admin', name: 'Attendance Admin', permissions: ['attendance:read'], memberCount: 2 }),
        roleRow({ id: 'other-role', name: 'Other', memberCount: 1 }),
      ],
      members: () => ({
        items: [
          { id: 'user-1', displayName: '甲一', email: 'secret@example.test' },
          { id: 'user-2', displayName: '甲二' },
        ],
        total: 2,
      }),
      access: (userId) => jsonResponse(accessBody(userId, ['attendance_admin'], '深链甲')),
    })
    await mountView()
    roleButton('attendance_admin').click()
    await flushUi()
    expect(rootText()).toContain('尚未选择用户')
    expect(container?.querySelector('[aria-pressed="true"]')).toBeNull()
    expect(rootText()).not.toContain('secret@example.test')
    expect(postCalls()).toHaveLength(0)

    app?.unmount()
    container?.remove()
    await mountRouted({ roleId: 'attendance_admin', userId: 'user-9' })
    expect(container?.querySelector('.admin-page__item--active span')?.textContent).toBe('attendance_admin')
    expect(container?.querySelector('.role-members__selected')?.getAttribute('data-user-id')).toBe('user-9')
    expect(rootText()).toContain('深链甲')
    expect(postCalls()).toHaveLength(0)

    app?.unmount()
    container?.remove()
    await mountRouted({ roleId: 'missing-role', userId: 'user-9' })
    expect(container?.querySelector('.admin-page__item--active')).toBeNull()
    expect(rootText()).toContain('没有打开角色 missing-role')
    expect(rootText()).not.toContain('深链甲')
    expect(postCalls()).toHaveLength(0)
  })

  it('ignores a stale deep-link access reply when the route moves A to B to A', async () => {
    const pending: Deferred[] = []
    install({
      roles: [
        roleRow({ id: 'role-a', name: 'Role A', memberCount: 1 }),
        roleRow({ id: 'role-b', name: 'Role B', memberCount: 1 }),
      ],
      members: (roleId) => ({ items: [{ id: `${roleId}-member`, displayName: roleId }], total: 1 }),
      access: () => defer(pending),
    })
    await mountRouted({ roleId: 'role-a', userId: 'user-a' })
    if (!router) throw new Error('router missing')
    await router.replace({ path: '/admin/roles', query: { roleId: 'role-b', userId: 'user-b' } })
    await flushUi()
    await router.replace({ path: '/admin/roles', query: { roleId: 'role-a', userId: 'user-a' } })
    await flushUi()
    expect(pending.length).toBeGreaterThanOrEqual(3)
    const oldest = pending[0]
    const newest = pending[pending.length - 1]
    if (!oldest || !newest) throw new Error('expected deferred access reads')
    newest.resolve(jsonResponse(accessBody('user-a', ['role-a'], '当前甲')))
    await flushUi()
    expect(container?.querySelector('.role-members__selected')?.textContent).toContain('当前甲')
    oldest.resolve(jsonResponse(accessBody('user-a', ['role-a'], '过期甲')))
    await flushUi()
    expect(rootText()).toContain('当前甲')
    expect(rootText()).not.toContain('过期甲')
    expect(postCalls()).toHaveLength(0)
  })

  it('searches and pages users without selecting the first result or writing', async () => {
    const seen: string[] = []
    install({
      roles: [roleRow({ id: 'attendance_admin', name: 'Attendance Admin', permissions: ['attendance:read'] })],
      members: () => ({ items: [], total: 0 }),
      search: (url) => {
        seen.push(url)
        const page = Number(new URL(url, 'http://local.test').searchParams.get('page') || '1')
        if (page === 1) {
          return jsonResponse({
            ok: true,
            data: {
              items: [
                { id: 'user-1', name: '甲一', email: 'secret@example.test' },
                { id: 'user-2', name: '甲二', email: 'other@example.test' },
              ],
              page: 1,
              pageSize: 20,
              total: 21,
            },
          })
        }
        return jsonResponse({
          ok: true,
          data: {
            items: [{ id: 'user-3', name: '乙三', email: 'secret@example.test' }],
            page: 2,
            pageSize: 20,
            total: 21,
          },
        })
      },
    })
    await mountView()
    roleButton('attendance_admin').click()
    await flushUi()
    const query = container?.querySelector('[data-role-member-query]') as HTMLInputElement
    query.value = '甲'
    query.dispatchEvent(new Event('input'))
    ;(container?.querySelector('[data-role-member-search]') as HTMLButtonElement).click()
    await flushUi()
    expect(seen[0]).toContain('q=%E7%94%B2')
    expect(seen[0]).toContain('page=1')
    expect(seen[0]).toContain('pageSize=20')
    expect(container?.querySelector('[aria-pressed="true"]')).toBeNull()
    expect(rootText()).not.toContain('secret@example.test')
    candidateRow('user-2').click()
    await flushUi()
    expect(container?.querySelector('.role-members__selected')?.getAttribute('data-user-id')).toBe('user-2')
    expect(postCalls()).toHaveLength(0)
    ;(container?.querySelector('.role-members__search-next') as HTMLButtonElement).click()
    await flushUi()
    expect(seen.at(-1)).toContain('page=2')
    expect(container?.querySelector('[data-role-member-candidate][aria-pressed="true"]')).toBeNull()
    expect(rootText()).toContain('乙三')
    expect(postCalls()).toHaveLength(0)
  })

  it.each([
    ['add', 'cancel'],
    ['remove', 'escape'],
    ['remove', 'change-member'],
  ])('returns focus after %s unless the selected member changes (%s)', async (action, exit) => {
    install({
      roles: [roleRow({ id: 'role-a', name: 'Role A', memberCount: 2 })],
      members: () => ({
        items: [{ id: 'user-1', displayName: '甲一' }, { id: 'user-2', displayName: '甲二' }],
        total: 2,
      }),
      access: userId => jsonResponse(accessBody(userId, action === 'add' ? [] : ['role-a'])),
    })
    await mountView()
    roleButton('role-a').click()
    await flushUi()
    await selectMember('user-1')
    const trigger = container!.querySelector<HTMLButtonElement>(`[data-role-member-${action}]`)!
    trigger.focus()
    trigger.click()
    // Chromium blurs the disabled button before the access read completes.
    trigger.blur()
    await flushUi()
    expect(document.activeElement).toBe(container!.querySelector('[data-testid="admin-authorization-dialog"]'))

    if (exit === 'cancel') cancelButton().click()
    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    if (exit === 'change-member') {
      memberRow('user-2').focus()
      memberRow('user-2').click()
    }
    await flushUi()
    expect(dialogText()).toBe('')
    expect(document.activeElement).toBe(exit === 'change-member' ? memberRow('user-2') : trigger)
    expect(feedback()).toBe('')
    expect(postCalls().map(call => call.url)).toEqual([PREVIEW_PATH])
  })

  it('does not post until confirm, and cancel or a wrong platform-admin phrase writes nothing', async () => {
    install({
      roles: [
        roleRow({
          id: 'attendance_admin',
          name: 'Attendance Admin',
          permissions: ['attendance:read'],
          admissionNamespaces: ['attendance'],
        }),
        roleRow({ id: 'admin', name: 'admin', permissions: [], memberCount: 1, admissionNamespaces: [] }),
      ],
      members: (roleId) => ({
        items: [{ id: 'user-1', displayName: '甲一' }],
        total: roleId === 'admin' ? 1 : 1,
      }),
      access: (userId) => jsonResponse(accessBody(userId, ['attendance_admin'])),
    })
    await mountView()
    roleButton('attendance_admin').click()
    await flushUi()
    await selectMember('user-1')
    clickAdd()
    await flushUi()
    expect(container?.querySelector('[data-testid="admin-authorization-dialog"]')).toBeTruthy()
    expect(dialogText()).toContain('attendance:read')
    expect(dialogText()).toContain('不写入直接权限')
    expect(dialogText()).toContain('也不开通插件使用')
    expect(container?.querySelector('[data-testid="admin-authorization-direct-permissions"]')?.textContent).toContain('无')
    expect(previewCalls()).toHaveLength(1)
    expect(previewCalls()[0]?.body).toEqual({
      targetUserId: 'user-1',
      action: { kind: 'role.assign', roleId: 'attendance_admin' },
      admissionChanges: [],
    })
    expect(commitCalls()).toHaveLength(0)
    cancelButton().click()
    await flushUi()
    expect(commitCalls()).toHaveLength(0)
    expect(container?.querySelector('[data-testid="admin-authorization-dialog"]')).toBeNull()

    roleButton('admin').click()
    await flushUi()
    await selectMember('user-1')
    clickRemove()
    await flushUi()
    expect(dialogText()).toContain('取消平台管理员')
    expect(previewCalls()).toHaveLength(2)
    expect(previewCalls()[1]?.body).toEqual({
      targetUserId: 'user-1',
      action: { kind: 'role.revoke', roleId: 'admin' },
      admissionChanges: [],
    })
    setPhrase('取消')
    await flushUi()
    expect(confirmButton().disabled).toBe(true)
    confirmButton().click()
    confirmButton().dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(commitCalls()).toHaveLength(0)
    expectNoLegacyRoleWrite()
    expect(permissionBox('attendance:read').checked).toBe(false)
  })

  it('assigns with the catalog token and reloads the readback without clearing later editor edits', async () => {
    const pending: Deferred[] = []
    let memberReads = 0
    let capturedCommit: Record<string, unknown> | null = null
    install({
      roles: [roleRow({
        id: 'attendance_admin',
        name: 'Attendance Admin',
        permissions: ['attendance:read'],
        memberCount: 1,
        admissionNamespaces: ['attendance'],
      })],
      members: () => {
        memberReads += 1
        if (memberReads > 1) {
          return {
            items: [{ id: 'user-1', displayName: '甲一' }, { id: 'user-9', displayName: '新成员' }],
            total: 2,
          }
        }
        return { items: [{ id: 'user-1', displayName: '甲一' }], total: 1 }
      },
      access: (userId) => jsonResponse(accessBody(userId, ['attendance_admin'])),
      onCommit: (_url, body) => {
        capturedCommit = body
        return defer(pending)
      },
    })

    await mountView()
    roleButton('attendance_admin').click()
    await flushUi()
    const readsBefore = roleGets()
    await selectMember('user-1')
    clickAdd()
    await flushUi()
    expect(previewCalls()).toHaveLength(1)
    expect(previewCalls()[0]?.body).toEqual({
      targetUserId: 'user-1',
      action: { kind: 'role.assign', roleId: 'attendance_admin' },
      admissionChanges: [],
    })
    expect(previewCalls()[0]?.body).not.toHaveProperty('expectedUpdatedAt')
    expect(commitCalls()).toHaveLength(0)
    confirmButton().click()
    expect(commitCalls()).toHaveLength(1)
    expect(commitCalls()[0]?.url).toBe(COMMIT_PATH)
    expect(commitCalls()[0]?.body).toMatchObject({
      targetUserId: 'user-1',
      action: { kind: 'role.assign', roleId: 'attendance_admin' },
      admissionChanges: [],
      expectedVersion: 'version-attendance_admin',
    })
    expect(commitCalls()[0]?.body?.clientOperationId).toEqual(expect.any(String))
    expect(commitCalls()[0]?.body).not.toHaveProperty('expectedUpdatedAt')
    expectNoLegacyRoleWrite()
    nameInput().value = '临时名称'
    nameInput().dispatchEvent(new Event('input'))
    permissionBox('custom:note').checked = true
    permissionBox('custom:note').dispatchEvent(new Event('change'))
    await flushUi()
    pending[0]?.resolve(jsonResponse(committedPayload(capturedCommit)))
    await flushUi(24)
    expect(feedback()).toBe('已核对同一用户的角色成员状态。')
    expect(container?.querySelector('[data-testid="role-member-authorization-phase"]')?.textContent).toBe('已核对同一用户的角色成员状态。')
    expect(accessGets()).toEqual([
      '/api/admin/users/user-1/access',
      '/api/admin/users/user-1/access',
    ])
    expect(operationGets()).toHaveLength(0)
    expect(activeCount()).toBe('成员数：2')
    expect(rootText()).toContain('新成员')
    expect(nameInput().value).toBe('临时名称')
    expect(permissionBox('attendance:read').checked).toBe(true)
    expect(permissionBox('custom:note').checked).toBe(true)
    expect(roleGets()).toBe(readsBefore)
  })

  it('omits the version token when the catalog has none, and an incomplete readback does not change the count', async () => {
    install({
      roles: [roleRow({
        id: 'custom-role',
        name: 'Floor Captain',
        permissions: ['custom:note'],
        memberCount: 4,
        updatedAt: null,
      })],
      members: () => ({ items: [{ id: 'user-4', displayName: '丁' }], total: 4 }),
      access: (userId) => jsonResponse({ ok: true, data: { user: { id: userId, name: '丁' } } }),
      onCommit: (_url, body) => {
        expect(body).toMatchObject({
          targetUserId: 'user-4',
          action: { kind: 'role.assign', roleId: 'custom-role' },
          admissionChanges: [],
          expectedVersion: 'version-custom-role',
        })
        expect(body).not.toHaveProperty('expectedUpdatedAt')
        return jsonResponse(committedPayload(body))
      },
    })
    await mountView()
    roleButton('custom-role').click()
    await flushUi()
    expect(activeCount()).toBe('成员数：4')
    await selectMember('user-4')
    clickAdd()
    await flushUi()
    confirmButton().click()
    await flushUi()
    expect(previewCalls()).toHaveLength(1)
    expect(previewCalls()[0]?.body).not.toHaveProperty('expectedUpdatedAt')
    expect(commitCalls()).toHaveLength(1)
    expect(accessGets()).toEqual([
      '/api/admin/users/user-4/access',
      '/api/admin/users/user-4/access',
    ])
    expect(operationGets()).toHaveLength(0)
    expectNoLegacyRoleWrite()
    expect(feedback()).toBe('回执已记录。角色回读还没有对上。')
    expect(activeCount()).toBe('成员数：4')
    expect(rootText()).toContain('丁')
    expect(container?.querySelector('.role-members__selected')?.getAttribute('data-user-id')).toBe('user-4')
  })

  it('unassign lists a possible admission close, and unknown metadata does not claim there is no change', async () => {
    install({
      roles: [
        roleRow({
          id: 'stock-prep_admin',
          name: '备料主管理员',
          permissions: ['stock-prep:read'],
          admissionNamespaces: ['stock-prep'],
        }),
        roleRow({
          id: 'other-role',
          name: 'Other',
          admissionNamespaces: ['stock-prep'],
        }),
        roleRow({
          id: 'custom-role',
          name: 'Floor Captain',
          permissions: ['custom:note'],
          memberCount: 1,
          updatedAt: UPDATED_AT,
        }),
      ],
      members: () => ({ items: [{ id: 'user-1', displayName: '甲一' }], total: 1 }),
      access: (userId) => jsonResponse(accessBody(userId, ['stock-prep_admin'])),
    })
    await mountView()
    roleButton('stock-prep_admin').click()
    await flushUi()
    await selectMember('user-1')
    rolePreviewShape = 'stock-prep-derived-close'
    clickRemove()
    await flushUi()
    expect(serverLine('admin-authorization-explicit-admissions')).toBe('显式准入：无')
    expect(serverLine('admin-authorization-derived-admissions')).toBe('派生准入：关闭 stock-prep')
    expect(dialogText()).toContain('stock-prep:read')
    expect(dialogText()).not.toContain('开通 attendance')
    expect(previewCalls()).toHaveLength(1)
    expect(previewCalls()[0]?.body).toEqual({
      targetUserId: 'user-1',
      action: { kind: 'role.revoke', roleId: 'stock-prep_admin' },
      admissionChanges: [],
    })
    expect(commitCalls()).toHaveLength(0)
    expectNoLegacyRoleWrite()
    cancelButton().click()
    await flushUi()
    rolePreviewShape = 'role-only'

    apiFetchMock.mockImplementation(async (url: string, init?: FetchInit) => {
      const authorization = await authorizationResult(url, init)
      if (authorization) return authorization
      if (url === '/api/permissions') return jsonResponse({ ok: true, data: PERMISSIONS })
      if (url === '/api/admin/roles') {
        return jsonResponse({
          ok: true,
          data: {
            items: [
              roleRow({
                id: 'stock-prep_admin',
                name: '备料主管理员',
                permissions: ['stock-prep:read'],
                admissionNamespaces: ['stock-prep'],
              }),
              roleRow({ id: 'other-role', name: 'Other', admissionNamespaces: ['stock-prep'] }),
            ],
            total: 2,
          },
        })
      }
      if (String(url).includes('/members')) {
        return jsonResponse({ ok: true, data: { items: [{ id: 'user-1', displayName: '甲一' }], page: 1, pageSize: 20, total: 1 } })
      }
      if (String(url).endsWith('/access')) return jsonResponse(accessBody('user-1', ['stock-prep_admin', 'other-role']))
      throw new Error(`unexpected call ${init?.method || 'GET'} ${url}`)
    })
    roleButton('other-role').click()
    await flushUi()
    roleButton('stock-prep_admin').click()
    await flushUi()
    await selectMember('user-1')
    clickRemove()
    await flushUi()
    expect(serverLine('admin-authorization-explicit-admissions')).toBe('显式准入：无')
    expect(serverLine('admin-authorization-derived-admissions')).toBe('派生准入：无')
    expect(dialogText()).toContain('按目前的角色目录，这次撤销不会关闭插件使用')
    expect(dialogText()).not.toContain('可能会关闭插件使用')
    cancelButton().click()
    await flushUi()

    apiFetchMock.mockImplementation(async (url: string, init?: FetchInit) => {
      const authorization = await authorizationResult(url, init)
      if (authorization) return authorization
      if (url === '/api/permissions') return jsonResponse({ ok: true, data: PERMISSIONS })
      if (url === '/api/admin/roles') {
        return jsonResponse({
          ok: true,
          data: {
            items: [roleRow({ id: 'custom-role', name: 'Floor Captain', permissions: ['custom:note'] })],
            total: 1,
          },
        })
      }
      if (String(url).includes('/members')) {
        return jsonResponse({ ok: true, data: { items: [{ id: 'user-1', displayName: '甲一' }], page: 1, pageSize: 20, total: 1 } })
      }
      if (String(url).endsWith('/access')) return jsonResponse(accessBody('user-1', ['custom-role']))
      throw new Error(`unexpected call ${init?.method || 'GET'} ${url}`)
    })
    roleButton('custom-role').click()
    await flushUi()
    await selectMember('user-1')
    clickRemove()
    await flushUi()
    expect(serverLine('admin-authorization-explicit-admissions')).toBe('显式准入：无')
    expect(serverLine('admin-authorization-derived-admissions')).toBe('派生准入：无')
    expect(dialogText()).toContain('目前看不出这次会不会关闭插件使用')
    expect(dialogText()).not.toContain('按目前的角色目录，这次撤销不会关闭插件使用')
    cancelButton().click()
    await flushUi()

    apiFetchMock.mockImplementation(async (url: string, init?: FetchInit) => {
      const authorization = await authorizationResult(url, init)
      if (authorization) return authorization
      if (url === '/api/permissions') return jsonResponse({ ok: true, data: PERMISSIONS })
      if (url === '/api/admin/roles') {
        return jsonResponse({
          ok: true,
          data: {
            items: [roleRow({
              id: 'stock-prep_admin',
              name: '备料主管理员',
              permissions: ['stock-prep:read'],
              admissionNamespaces: ['stock-prep'],
            })],
            total: 1,
          },
        })
      }
      if (String(url).includes('/members')) {
        return jsonResponse({ ok: true, data: { items: [{ id: 'user-1', displayName: '甲一' }], page: 1, pageSize: 20, total: 1 } })
      }
      if (String(url).endsWith('/access')) return jsonResponse({ ok: false, error: { message: 'down' } }, 503)
      throw new Error(`unexpected call ${init?.method || 'GET'} ${url}`)
    })
    roleButton('stock-prep_admin').click()
    await flushUi()
    await selectMember('user-1')
    rolePreviewShape = 'unavailable'
    clickRemove()
    await flushUi()
    expect(container?.querySelector('[data-testid="admin-authorization-server-impact"]')).toBeNull()
    expect(container?.querySelector('[data-testid="admin-authorization-admissions-unknown"]')?.textContent).toContain('目前看不出这次会不会改变插件使用')
    expect(dialogText()).not.toContain('按目前的角色目录，这次撤销不会关闭插件使用')
    expect(dialogText()).not.toContain('派生准入：无')
    expect(commitCalls()).toHaveLength(0)
    expect(previewCalls()).toHaveLength(4)
    expectNoLegacyRoleWrite()
  })

  it('keeps the editor when membership is blocked, and refuses last-admin and stale-version writes without changing state', async () => {
    install({
      roles: [
        roleRow({
          id: 'admin',
          name: 'admin',
          permissions: [],
          memberCount: 1,
          admissionNamespaces: [],
        }),
        roleRow({
          id: 'attendance_admin',
          name: 'Attendance Admin',
          permissions: ['attendance:read'],
          memberCount: 3,
          admissionNamespaces: ['attendance'],
        }),
      ],
      members: (roleId) => ({
        items: [{ id: 'user-1', displayName: '甲一' }],
        total: roleId === 'attendance_admin' ? 3 : 1,
      }),
      access: (userId) => jsonResponse(accessBody(userId, ['admin'], '甲一')),
      onCommit: (_url, body) => {
        const action = actionOf(body)
        if (action?.kind === 'role.revoke' && action.roleId === 'admin') {
          return jsonResponse({ ok: false, error: { code: 'LAST_PLATFORM_ADMIN', message: '至少保留一名可登录的平台管理员' } }, 409)
        }
        return jsonResponse({ ok: false, error: { code: 'ROLE_MODIFIED', message: 'role row changed' } }, 409)
      },
    })
    await mountView()
    roleButton('attendance_admin').click()
    await flushUi()
    permissionBox('custom:note').checked = true
    permissionBox('custom:note').dispatchEvent(new Event('change'))
    await flushUi()
    expect(container?.querySelector('[data-role-members-locked]')?.textContent).toContain('成员变更已暂停')
    expect((container?.querySelector('[data-role-member-add]') as HTMLButtonElement).disabled).toBe(true)
    const add = container?.querySelector('[data-role-member-add]') as HTMLButtonElement
    add.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()
    expect(postCalls()).toHaveLength(0)
    expect(permissionBox('custom:note').checked).toBe(true)
    expect(nameInput().value).toBe('考勤管理员')

    const discard = container?.querySelector('[data-role-leave-discard]')
    expect(discard).toBeNull()
    permissionBox('custom:note').checked = false
    permissionBox('custom:note').dispatchEvent(new Event('change'))
    await flushUi()

    roleButton('admin').click()
    await flushUi()
    await selectMember('user-1')
    clickRemove()
    await flushUi()
    setPhrase('取消平台管理员')
    await flushUi()
    const readsBefore = roleGets()
    confirmButton().click()
    await flushUi()
    expect(previewCalls()).toHaveLength(1)
    expect(commitCalls()).toHaveLength(1)
    expect(commitCalls()[0]?.body).toMatchObject({
      targetUserId: 'user-1',
      action: { kind: 'role.revoke', roleId: 'admin' },
      admissionChanges: [],
      expectedVersion: 'version-admin',
    })
    expect(commitCalls()[0]?.body).not.toHaveProperty('expectedUpdatedAt')
    expectNoLegacyRoleWrite()
    expect(feedback()).toBe('这次没有写入。请重新预览后再确认。')
    expect(rootText()).toContain('甲一')
    expect(container?.querySelector('.role-members__selected')?.getAttribute('data-user-id')).toBe('user-1')
    expect(activeCount()).toBe('成员数：1')
    expect(roleGets()).toBe(readsBefore)
    expect(operationGets()).toHaveLength(0)

    roleButton('attendance_admin').click()
    await flushUi()
    await selectMember('user-1')
    clickAdd()
    await flushUi()
    confirmButton().click()
    await flushUi()
    expect(previewCalls()).toHaveLength(2)
    expect(commitCalls()).toHaveLength(2)
    expect(commitCalls()[1]?.body).toMatchObject({
      targetUserId: 'user-1',
      action: { kind: 'role.assign', roleId: 'attendance_admin' },
      admissionChanges: [],
    })
    expect(commitCalls()[1]?.body).not.toHaveProperty('expectedUpdatedAt')
    expectNoLegacyRoleWrite()
    expect(feedback()).toBe('这次没有写入。请重新预览后再确认。')
    expect(activeCount()).toBe('成员数：3')
    expect(container?.querySelector('.role-members__selected')?.getAttribute('data-user-id')).toBe('user-1')
    expect(permissionBox('attendance:read').checked).toBe(true)
    expect(permissionBox('custom:note').checked).toBe(false)
    expect(roleGets()).toBe(readsBefore)
    expect(operationGets()).toHaveLength(0)
  })

  it('refuses a confirm after the user or role changes, and ignores a stale assign reply', async () => {
    const pending: Deferred[] = []
    let capturedCommit: Record<string, unknown> | null = null
    install({
      roles: [
        roleRow({ id: 'role-a', name: 'Role A', permissions: ['attendance:read'], memberCount: 1, admissionNamespaces: [] }),
        roleRow({ id: 'role-b', name: 'Role B', memberCount: 7, admissionNamespaces: [] }),
      ],
      members: (roleId) => ({
        items: roleId === 'role-b'
          ? [{ id: 'user-b', displayName: '乙成员' }]
          : [
              { id: 'user-1', displayName: '甲一' },
              { id: 'user-2', displayName: '甲二' },
            ],
        total: roleId === 'role-b' ? 7 : 2,
      }),
      access: (userId) => jsonResponse(accessBody(userId, [], '甲一')),
      onCommit: (_url, body) => {
        capturedCommit = body
        return defer(pending)
      },
    })
    await mountView()
    roleButton('role-a').click()
    await flushUi()
    await selectMember('user-1')
    clickAdd()
    await flushUi()
    memberRow('user-2').click()
    await flushUi()
    expect(previewCalls()).toHaveLength(1)
    expect(commitCalls()).toHaveLength(0)
    expectNoLegacyRoleWrite()
    expect(container?.querySelector('[data-testid="admin-authorization-dialog"]')).toBeNull()
    expect(feedback()).toBe('确认对象已变化，本次未写入。')

    await selectMember('user-1')
    clickAdd()
    await flushUi()
    confirmButton().click()
    expect(previewCalls()).toHaveLength(2)
    expect(commitCalls()).toHaveLength(1)
    expect(commitCalls()[0]?.body).toMatchObject({
      targetUserId: 'user-1',
      action: { kind: 'role.assign', roleId: 'role-a' },
      admissionChanges: [],
    })
    roleButton('role-b').click()
    await flushUi()
    roleButton('role-a').click()
    await flushUi()
    const getsAfterSwitch = memberGets().length
    pending[0]?.resolve(jsonResponse(committedPayload(capturedCommit)))
    await flushUi()
    expect(memberGets()).toHaveLength(getsAfterSwitch)
    expect(commitCalls()).toHaveLength(1)
    expect(operationGets()).toHaveLength(0)
    expectNoLegacyRoleWrite()
    expect(feedback()).not.toContain('已分配角色')
    expect(container?.querySelector('.admin-page__item--active span')?.textContent).toBe('role-a')
    expect(rootText()).toContain('甲一')
    expect(activeCount()).toBe('成员数：2')
  })

  it('keeps a manual member when a deferred deep-link access read returns', async () => {
    const pending: Deferred[] = []
    install({
      roles: [roleRow({ id: 'role-a', name: 'Role A', memberCount: 2, admissionNamespaces: [] })],
      members: () => ({
        items: [
          { id: 'user-a', displayName: '名单甲' },
          { id: 'user-b', displayName: '名单乙' },
        ],
        total: 2,
      }),
      access: () => defer(pending),
    })
    await mountRouted({ roleId: 'role-a', userId: 'user-a' })
    expect(pending.length).toBeGreaterThanOrEqual(1)
    memberRow('user-b').click()
    await flushUi()
    expect(container?.querySelector('.role-members__selected')?.getAttribute('data-user-id')).toBe('user-b')
    for (const item of pending) item.resolve(jsonResponse(accessBody('user-a', ['role-a'], '过期深链')))
    await flushUi()
    expect(container?.querySelector('.role-members__selected')?.getAttribute('data-user-id')).toBe('user-b')
    expect(container?.querySelector('.role-members__selected')?.textContent).toContain('名单乙')
    expect(rootText()).not.toContain('过期深链')
    expect(postCalls()).toHaveLength(0)
  })

  it('closes a pending member confirmation when the leave flow locks the editor', async () => {
    install({
      roles: [
        roleRow({ id: 'role-a', name: 'Role A', permissions: ['attendance:read'], memberCount: 1, admissionNamespaces: [] }),
        roleRow({ id: 'role-b', name: 'Role B', memberCount: 1, admissionNamespaces: [] }),
      ],
      members: () => ({ items: [{ id: 'user-1', displayName: '甲一' }], total: 1 }),
      access: (userId) => jsonResponse(accessBody(userId, [], '甲一')),
      onCommit: () => {
        throw new Error('member write during leave')
      },
    })
    await mountView()
    roleButton('role-a').click()
    await flushUi()
    await selectMember('user-1')
    clickAdd()
    await flushUi()
    expect(container?.querySelector('[data-testid="admin-authorization-dialog"]')).toBeTruthy()
    expect(previewCalls()).toHaveLength(1)
    expect(commitCalls()).toHaveLength(0)
    nameInput().value = '临时名称'
    nameInput().dispatchEvent(new Event('input'))
    await flushUi()
    expect(container?.querySelector('[data-testid="admin-authorization-dialog"]')).toBeNull()
    expect(feedback()).toContain('成员变更已暂停')
    roleButton('role-b').click()
    await flushUi()
    expect(commitCalls()).toHaveLength(0)
    expect(previewCalls()).toHaveLength(1)
    expectNoLegacyRoleWrite()
    expect(container?.querySelector('[data-testid="admin-authorization-dialog"]')).toBeNull()
    expect(container?.querySelector('[data-role-leave-shield]')).toBeTruthy()
    ;(container?.querySelector('[data-role-leave-stay]') as HTMLButtonElement).click()
    await flushUi()
    expect(commitCalls()).toHaveLength(0)
    expect(previewCalls()).toHaveLength(1)
    expect(nameInput().value).toBe('临时名称')
    expect(container?.querySelector('.admin-page__item--active span')?.textContent).toBe('role-a')
    expect(container?.querySelector('[data-testid="admin-authorization-dialog"]')).toBeNull()
  })

  it('drops a member roster read that resolves after the panel is gone', async () => {
    let releaseMembers: ((page: { items: Array<{ id: string; displayName: string }>; total: number }) => void) | null = null
    install({
      roles: [roleRow({ id: 'role-a', name: 'Role A', memberCount: 1, admissionNamespaces: [] })],
      members: () => new Promise((resolve) => {
        releaseMembers = resolve
      }),
    })
    await mountView()
    roleButton('role-a').click()
    await flushUi()
    expect(releaseMembers).toBeTruthy()
    ;(container?.querySelector('[data-role-cancel]') as HTMLButtonElement).click()
    await flushUi()
    expect(container?.querySelector('.role-members')).toBeNull()
    releaseMembers?.({ items: [{ id: 'user-9', displayName: '迟到成员' }], total: 99 })
    await flushUi()
    expect(roleButton('role-a').querySelector('small')?.textContent).toBe('成员数：1')
    expect(rootText()).not.toContain('迟到成员')
  })
})

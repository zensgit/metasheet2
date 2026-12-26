import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App as VueApp } from 'vue'
import StockPreparationYidaSetupEntry from '../src/components/integration/stockPreparation/StockPreparationYidaSetupEntry.vue'
import { getAuthPrincipalKey, notifyAuthPrincipalChange, readAuthSessionSignature } from '../src/composables/authPrincipal'
import { useLocale } from '../src/composables/useLocale'
import { requestYidaSetupOpen, takeYidaSetupOpen } from '../src/services/integration/stockPreparation/yidaSetupArrival'

// 宜搭首次接入 under 「数据来源与体检」. Mocked HTTP/jsdom only: synthetic identifiers, no real session, YiDa or database.
const h = vi.hoisted(() => ({ permissions: [] as string[], roles: [] as string[] }))
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ getAccessSnapshot: () => ({ isAdmin: h.roles.includes('admin'), roles: h.roles, permissions: h.permissions }) }),
}))

const endpoint = '/api/integration/yida-owner-send/initialization'
const part = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/u, '')
const jwt = (claims: Record<string, unknown>) => `${part({ alg: 'HS256' })}.${part({ tenantId: 'SYN-ORG', ...claims })}.c3ludGhldGlj`
const ready = { commandId: '11111111-1111-4111-8111-111111111111', status: 'ready', draft: null, canSend: false, tokenIssued: false,
  externalWriteAttempted: false, sendEnabled: false, connectionTestEnabled: true, formFieldsReadEnabled: true }
const initialized = { ...ready, status: 'initialized', draft: { targetRef: '33333333-3333-4333-8333-333333333333',
  operationId: '44444444-4444-4444-8444-444444444444', status: 'unverified', identityKind: 'local-unverified', canSend: false, canApply: false,
  tokenIssued: false, externalWriteAttempted: false, rowCount: 1, rows: [{ rowKey: '55555555-5555-4555-8555-555555555555', index: 0 }], reused: false } }
const ok = (data: unknown) => new Response(JSON.stringify({ ok: true, data }), { status: 200, headers: { 'Content-Type': 'application/json' } })
const failure = (code: string, status: number) => new Response(JSON.stringify({ ok: false, error: { code } }), { status, headers: { 'Content-Type': 'application/json' } })
async function flush() { for (let i = 0; i < 30; i++) await Promise.resolve(); await nextTick() }

const fetchSpy = vi.fn()
let app: VueApp<Element> | null = null
let root: HTMLDivElement
const find = <T extends HTMLElement = HTMLElement>(id: string) => root.querySelector<T>(`[data-testid="${id}"]`)
const entry = () => find('stock-prep-yida-setup-entry')
const panel = () => find('stock-prep-yida-preview-panel')
const status = () => find('stock-prep-yida-setup-status')!.textContent
const input = (id: string) => find<HTMLInputElement>('sp-yida-' + id)!
async function mount() { app = createApp(StockPreparationYidaSetupEntry); app.mount(root); await flush() }
function unmount() { app?.unmount(); app = null }
async function toggle() { find<HTMLButtonElement>('stock-prep-yida-setup-toggle')!.click(); await flush() }

beforeEach(() => {
  localStorage.clear()
  useLocale().setLocale('zh-CN')
  localStorage.setItem('auth_token', jwt({ sub: 'SYN-A', iat: 1 }))
  localStorage.setItem('user_permissions', '["integration:admin"]')
  h.permissions = ['integration:admin']; h.roles = []
  fetchSpy.mockReset().mockImplementation(async () => ok(ready)); vi.stubGlobal('fetch', fetchSpy)
  root = document.createElement('div'); document.body.append(root)
})
afterEach(() => { unmount(); root.remove(); takeYidaSetupOpen(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); localStorage.clear() })

it.each<[string, string[], string[], boolean]>([
  ['floor operator', ['stock-prep:read', 'stock-prep:operate'], [], false],
  ['workbench admin', ['stock-prep:admin'], [], false],
  ['*:* without the admin role', ['*:*'], [], false],
  ['integration:* wildcard', ['integration:*'], [], false],
  ['users:write holder', ['stock-prep:admin', 'users:write'], [], false],
  ['integration:admin code', ['integration:admin'], [], true],
  ['role:admin code', ['role:admin'], [], true],
  ['admin role', [], ['admin'], true],
])('renders only for a platform administrator (%s)', async (_name, permissions, roles, expected) => {
  h.permissions = permissions; h.roles = roles
  requestYidaSetupOpen()
  await mount()
  expect(entry() !== null).toBe(expected)
  expect(panel() !== null).toBe(expected)
  if (!expected) expect(fetchSpy).not.toHaveBeenCalled()
})

it('closed, it is one line that sends nothing and does not guess the status', async () => {
  await mount()
  window.dispatchEvent(new Event('focus')); window.dispatchEvent(new Event('storage')); await flush()
  expect(status()).toBe('尚未读取接入状态，打开后显示')
  expect(entry()!.children).toHaveLength(1)
  expect(entry()!.querySelectorAll('button')).toHaveLength(1)
  expect(find('stock-prep-yida-setup-toggle')!.getAttribute('aria-expanded')).toBe('false')
  expect(fetchSpy).not.toHaveBeenCalled()
})

it.each([
  ['未接入', ready],
  ['已接入', { ...initialized, multiTargetEnabled: true }],
  ['已接入，但服务器未开多目标', initialized],
])('opened, it reads the status once and says %s, also after it is collapsed', async (text, state) => {
  fetchSpy.mockImplementation(async () => ok(state))
  await mount(); await toggle()
  expect(fetchSpy.mock.calls.map(([url, init]) => [init.method, url])).toEqual([['GET', endpoint]])
  expect(status()).toBe(text)
  expect(entry()!.textContent).toContain('整个部署只需做一次。日常配置在各项目的「表设置」里。')
  await toggle()
  expect(panel()).toBeNull()
  expect(status()).toBe(text)
  expect(fetchSpy).toHaveBeenCalledOnce()
})

it.each([['YIDA_INITIALIZATION_DENIED', 403], ['YIDA_INITIALIZATION_UNAVAILABLE', 503]])('claims no status after %s', async (code, http) => {
  fetchSpy.mockImplementation(async () => failure(code, http))
  await mount(); await toggle()
  expect(status()).toBe('暂时无法确认接入状态')
  await toggle()
  expect(status()).toBe('尚未读取接入状态，打开后显示')
})

it('drops a read that was cut short', async () => {
  fetchSpy.mockReturnValue(new Promise<Response>(() => {}))
  await mount(); await toggle()
  expect(status()).toBe('正在读取接入状态…')
  await toggle()
  expect(fetchSpy.mock.calls[0][1].signal.aborted).toBe(true)
  expect(status()).toBe('尚未读取接入状态，打开后显示')
})

it('speaks English too', async () => {
  useLocale().setLocale('en')
  fetchSpy.mockImplementation(async () => ok(initialized))
  await mount()
  expect(status()).toBe('Setup status not read yet. Open to see it.')
  await toggle()
  expect(status()).toBe('Set up, but multiple targets are off on the server')
  expect(find('sp-yida-where-next')!.textContent).toContain('Sheet settings')
})

it('keeps the local rehearsal available without a session, with no request and nothing stored', async () => {
  localStorage.removeItem('auth_token')
  const set = vi.spyOn(Storage.prototype, 'setItem'), remove = vi.spyOn(Storage.prototype, 'removeItem')
  await mount(); await toggle()
  expect(find('sp-yida-steps')!.textContent).toContain('保存启用')
  find<HTMLButtonElement>('sp-yida-example-primary')!.click(); await flush()
  expect(input('rows').value).not.toBe('')
  expect(find('sp-yida-owner-open')).toBeNull()
  expect(find('stock-prep-yida-owner-send-panel')).toBeNull()
  for (const spy of [fetchSpy, set, remove]) expect(spy).not.toHaveBeenCalled()
})

describe('follows the session', () => {
  async function populate(): Promise<void> {
    await mount(); await toggle()
    find<HTMLButtonElement>('sp-yida-example-primary')!.click()
    for (const [id, value] of [['app-type', 'APP_SYN01'], ['appSecret', 'SYN-SECRET']]) {
      input(id).value = value; input(id).dispatchEvent(new Event('input'))
    }
    await flush()
    expect(input('rows').value).not.toBe('')
    expect(input('appSecret').value).toBe('SYN-SECRET')
  }
  async function expectBlankOnReopen(): Promise<void> {
    expect(panel()).toBeNull()
    expect(status()).toBe('尚未读取接入状态，打开后显示')
    await toggle()
    for (const id of ['rows', 'app-type', 'appSecret']) expect(input(id).value, id).toBe('')
  }

  it('closes when another account signs in', async () => {
    await populate()
    notifyAuthPrincipalChange()
    localStorage.setItem('auth_token', jwt({ sub: 'SYN-B' }))
    await flush()
    await expectBlankOnReopen()
  })

  it('closes on a new token of the same account', async () => {
    await populate()
    const principal = getAuthPrincipalKey(), session = readAuthSessionSignature()
    notifyAuthPrincipalChange()
    localStorage.setItem('auth_token', jwt({ sub: 'SYN-A', iat: 2 }))
    expect(getAuthPrincipalKey()).toBe(principal)
    expect(readAuthSessionSignature()).not.toBe(session)
    await flush()
    await expectBlankOnReopen()
  })

  it('closes before it reopens when a token changed without any event', async () => {
    await populate()
    localStorage.setItem('auth_token', jwt({ sub: 'SYN-B' }))
    await toggle()
    await expectBlankOnReopen()
  })

  it.each([
    ['user_permissions', '[]', 'storage'], ['user_permissions', '[]', 'focus'], ['user_roles', '["admin"]', 'storage'],
    ['tenantId', 'SYN-OTHER', 'storage'], ['workspaceId', 'SYN-OTHER', 'focus'],
  ])('closes when %s becomes %s, noticed on %s', async (key, value, event) => {
    await populate()
    localStorage.setItem(key, value)
    window.dispatchEvent(event === 'storage' ? new StorageEvent('storage', { key }) : new Event('focus'))
    await flush()
    await expectBlankOnReopen()
  })

  it('disappears when the account loses the administrator right', async () => {
    await populate()
    h.permissions = ['stock-prep:admin']
    localStorage.setItem('user_permissions', '["stock-prep:admin"]')
    window.dispatchEvent(new StorageEvent('storage', { key: 'user_permissions' }))
    await flush()
    expect(entry()).toBeNull()
    expect(panel()).toBeNull()
  })

  it('stays open and keeps what was typed when nothing changed; an auth notification empties the form', async () => {
    await populate()
    const rows = input('rows').value
    window.dispatchEvent(new Event('focus')); window.dispatchEvent(new StorageEvent('storage', { key: 'syn-unrelated' }))
    await flush()
    expect(input('appSecret').value).toBe('SYN-SECRET')
    expect(input('rows').value).toBe(rows)
    // The YiDa client's own rule, older than this entry: any auth notification empties the form, even for the same session.
    notifyAuthPrincipalChange()
    await flush()
    expect(input('appSecret').value).toBe('')
    expect(input('rows').value).toBe('')
    expect(panel()).not.toBeNull()
  })

  it('removes its listeners', async () => {
    const added = vi.spyOn(window, 'addEventListener'), removed = vi.spyOn(window, 'removeEventListener')
    await mount()
    const mine = added.mock.calls.filter(([, listener]) => typeof listener === 'function' && listener.name === 'checkSession')
    expect(mine.map(([type]) => type).sort()).toEqual(['focus', 'storage'])
    unmount()
    for (const [type, listener] of mine) expect(removed.mock.calls.some(call => call[0] === type && call[1] === listener)).toBe(true)
  })
})

describe('an arrival from a project', () => {
  it('opens once', async () => {
    requestYidaSetupOpen()
    await mount()
    expect(panel()).not.toBeNull()
    expect(document.activeElement).toBe(find('stock-prep-yida-setup-toggle'))
    unmount(); await mount()
    expect(panel()).toBeNull()
  })

  it('does not count for another session', async () => {
    requestYidaSetupOpen()
    localStorage.setItem('auth_token', jwt({ sub: 'SYN-B' }))
    await mount()
    expect(panel()).toBeNull()
    expect(fetchSpy).not.toHaveBeenCalled()
  })
})

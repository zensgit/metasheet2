import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import { createApp, nextTick, type App } from 'vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import * as authPrincipal from '../src/composables/authPrincipal'
import { useLocale } from '../src/composables/useLocale'
import { shellOrgProfilesRefreshKey } from '../src/composables/useShellOrgSwitcher'
import OrgProfileView from '../src/views/OrgProfileView.vue'
import * as orgLogo from '../src/utils/orgLogo'
import { EXPLICIT_SESSION_ORG_KEY } from '../src/utils/explicitSessionOrg'

const clipboard = vi.hoisted(() => ({
  canCopyText: vi.fn(() => true),
  copyText: vi.fn(async () => true),
}))

const apiFetchMock = vi.hoisted(() => vi.fn())

vi.mock('../src/utils/clipboard', () => ({
  canCopyText: () => clipboard.canCopyText(),
  copyText: (text: string) => clipboard.copyText(text),
}))

vi.mock('../src/utils/api', () => ({
  apiFetch: (path: string, init?: RequestInit) => apiFetchMock(path, init),
}))

const ORG_PROFILE_PATH = '/api/admin/org-profile'

function pathnameOf(input: unknown): string {
  return new URL(String(input), 'http://localhost').pathname
}

function isOrgProfilePath(input: unknown): boolean {
  return pathnameOf(input) === ORG_PROFILE_PATH
}

function jsonResponse(payload: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  }
}

function errorBody(code: string, details?: { field: string; reason: string }) {
  return {
    ok: false,
    error: {
      code,
      message: code,
      ...(details ? { details } : {}),
    },
  }
}

type Profile = {
  orgId: string
  name: string | null
  shortName: string | null
  version: number
  suggestedName: string | null
}

function profile(overrides: Partial<Profile> = {}): Profile {
  return {
    orgId: 'org-acme',
    name: '示例精密',
    shortName: '示例',
    version: 3,
    suggestedName: null,
    ...overrides,
  }
}

async function flushUi(): Promise<void> {
  for (let index = 0; index < 8; index += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

const SESSION_STORAGE_KEYS = ['auth_token', 'jwt', 'devToken', 'metasheet.explicitSessionOrg.v1']

function clearSessionStorage(): void {
  for (const key of SESSION_STORAGE_KEYS) localStorage.removeItem(key)
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

function methodOf(init?: RequestInit): string {
  return String(init?.method ?? 'GET').toUpperCase()
}

function expectNoQuery(input: unknown): void {
  const url = new URL(String(input), 'http://localhost')
  expect(isOrgProfilePath(input)).toBe(true)
  expect(url.search).toBe('')
  expect(String(input)).not.toContain('?')
}

describe('enterprise profile page', () => {
  let app: App<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    apiFetchMock.mockReset()
    clipboard.canCopyText.mockReset()
    clipboard.canCopyText.mockReturnValue(true)
    clipboard.copyText.mockReset()
    clipboard.copyText.mockResolvedValue(true)
    useLocale().setLocale('zh-CN')
    clearSessionStorage()
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    vi.restoreAllMocks()
    app?.unmount()
    app = null
    container?.remove()
    container = null
    clearSessionStorage()
  })

  async function mountView(refreshShellProfiles?: () => void): Promise<void> {
    app = createApp(OrgProfileView)
    if (refreshShellProfiles) app.provide(shellOrgProfilesRefreshKey, refreshShellProfiles)
    app.mount(container!)
    await flushUi()
  }

  const sampleLogo = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAAAAAA6mKC9AAAAEklEQVR4nGNsYEAFTGj8ESYAAJmQAKAMtRNaAAAAAElFTkSuQmCC'

  async function pickLogo(): Promise<void> {
    const input = container!.querySelector<HTMLInputElement>('input[type=file]')!
    const file = new File([Uint8Array.from(atob(sampleLogo.split(',')[1]), ch => ch.charCodeAt(0))], 'sample.png', { type: 'image/png' })
    Object.defineProperty(input, 'files', { configurable: true, value: [file] })
    input.dispatchEvent(new Event('change', { bubbles: true }))
    await flushUi()
  }

  it('drops a file whose preview finishes after another tab switches organizations at the same profile version', async () => {
    const prepared = deferred<string>()
    vi.spyOn(orgLogo, 'prepareOrgLogo').mockReturnValue(prepared.promise)
    localStorage.setItem('auth_token', 'synthetic-a')
    installRead(profile({ orgId: 'fixture-a' }))
    await mountView()
    await pickLogo()
    localStorage.setItem('auth_token', 'synthetic-b')
    installRead(profile({ orgId: 'fixture-b' }))
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    await flushUi()
    prepared.resolve(sampleLogo)
    await flushUi()
    expect(container?.querySelector('[data-testid="org-profile-org-id"]')?.textContent).toBe('fixture-b')
    const saveLogo = container?.querySelector<HTMLButtonElement>('[data-testid="org-logo-save"]')
    expect(saveLogo == null || saveLogo.disabled).toBe(true)
    expect(container?.querySelector('img')).toBeNull()
    expect(apiFetchMock.mock.calls.every(([, init]) => methodOf(init) === 'GET')).toBe(true)
  })

  it('saves a prepared logo separately from unsaved text, updates the shared version and refreshes the shell', async () => {
    vi.spyOn(orgLogo, 'prepareOrgLogo').mockResolvedValue(sampleLogo)
    localStorage.setItem('auth_token', 'fixture-session')
    const refresh = vi.fn()
    apiFetchMock.mockImplementation((path, init) => {
      if (path === ORG_PROFILE_PATH && methodOf(init) === 'GET') {
        return Promise.resolve(jsonResponse({ ok: true, data: profile() }))
      }
      if (path === ORG_PROFILE_PATH + '/logo') {
        expect(methodOf(init)).toBe('PUT')
        expect(JSON.parse(init.body)).toEqual({ base64: sampleLogo.split(',')[1], expectedVersion: 3 })
        expect(() => init.assertSession(new Headers({ authorization: 'Bearer fixture-session' }))).not.toThrow()
        expect(() => init.assertSession(new Headers({ authorization: 'Bearer other-session' }))).toThrow()
        return Promise.resolve(jsonResponse({ ok: true, data: { orgId: 'org-acme', version: 4, logo: sampleLogo } }))
      }
      expect(path).toBe(ORG_PROFILE_PATH)
      expect(JSON.parse(init.body)).toEqual({ name: 'Pending name', shortName: '示例', expectedVersion: 4 })
      return Promise.resolve(jsonResponse({ ok: true, data: profile({ name: 'Pending name', version: 5 }) }))
    })
    await mountView(refresh)
    await typeInto(nameInput(), 'Pending name')
    await pickLogo()
    container!.querySelector<HTMLButtonElement>('[data-testid="org-logo-save"]')!.click()
    await flushUi()
    expect(refresh).toHaveBeenCalledOnce()
    expect(nameInput().value).toBe('Pending name')
    await save()
    expect(refresh).toHaveBeenCalledTimes(2)
  })

  it.each(['PUT', 'DELETE'])('pins %s to the original read even when storage changes between the click check and request headers', async (method) => {
    vi.spyOn(orgLogo, 'prepareOrgLogo').mockResolvedValue(sampleLogo)
    localStorage.setItem('auth_token', 'fixture-a')
    const originalSignature = authPrincipal.readAuthSessionSignature()
    let transmitted = 0
    apiFetchMock.mockImplementation((path, init) => {
      const token = localStorage.getItem('auth_token')
      init.assertSession(new Headers({ authorization: 'Bearer ' + token }))
      if (path === ORG_PROFILE_PATH) {
        return Promise.resolve(jsonResponse({ ok: true, data: { ...profile({ orgId: token! }), logo: sampleLogo } }))
      }
      transmitted++
      return Promise.resolve(jsonResponse({ ok: true, data: { orgId: token, version: 4, logo: method === 'DELETE' ? null : sampleLogo } }))
    })
    await mountView()
    if (method === 'PUT') await pickLogo()
    vi.spyOn(authPrincipal, 'readAuthSessionSignature').mockImplementationOnce(() => {
      localStorage.setItem('auth_token', 'fixture-b')
      return originalSignature
    })
    container!.querySelector<HTMLButtonElement>(method === 'PUT' ? '[data-testid="org-logo-save"]' : '[data-testid="org-logo-remove"]')!.click()
    await flushUi()
    expect(transmitted).toBe(0)
    expect(container?.querySelector('[data-testid="org-profile-org-id"]')?.textContent).toBe('fixture-b')
  })

  it('loads B automatically when the other tab publishes its ready marker after clearing the A draft', async () => {
    const exp = Math.floor(Date.now() / 1000) + 1800
    const token = (org: string) => 'fixture.' + btoa(JSON.stringify({ sub: 'member', tenantId: org, exp })) + '.fixture'
    localStorage.setItem('auth_token', token('A'))
    installRead(profile({ orgId: 'A' }))
    await mountView()
    await typeInto(nameInput(), 'unsaved A')
    const notifyMarker = () => window.dispatchEvent(new StorageEvent('storage', { key: EXPLICIT_SESSION_ORG_KEY }))
    localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({ state: 'changing', epoch: 'transition' }))
    notifyMarker()
    await flushUi()
    expect(container?.querySelector('[data-testid="org-profile-form"]')).toBeNull()
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
    const next = token('B')
    localStorage.setItem('auth_token', next)
    localStorage.setItem('jwt', next)
    localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({ state: 'ready', epoch: 'transition', actor: 'member', tenantId: 'B', exp, token: next }))
    installRead(profile({ orgId: 'B', name: 'Company B' }))
    notifyMarker()
    await flushUi()
    expect(container?.querySelector('[data-testid="org-profile-org-id"]')?.textContent).toBe('B')
    expect(nameInput().value).toBe('Company B')
    expect(apiFetchMock.mock.calls.map(([,init]) => methodOf(init))).toEqual(['GET', 'GET'])
    localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({ state: 'changing', epoch: 'second' }))
    notifyMarker()
    await flushUi()
    expect(container?.textContent).not.toContain('已重新载入')
  })

  it('refreshes the shell from a confirming read after a logo removal loses its reply', async () => {
    localStorage.setItem('auth_token', 'fixture-session')
    let removed = false
    const refresh = vi.fn()
    apiFetchMock.mockImplementation((path, init) => {
      if (path === ORG_PROFILE_PATH) {
        return Promise.resolve(jsonResponse({ ok: true, data: { ...profile({ version: removed ? 4 : 3 }), logo: removed ? null : sampleLogo } }))
      }
      expect(methodOf(init)).toBe('DELETE')
      expect(removed).toBe(false)
      removed = true
      throw new TypeError('Connection closed')
    })
    await mountView(refresh)
    container!.querySelector<HTMLButtonElement>('[data-testid="org-logo-remove"]')!.click()
    await flushUi()
    expect(refresh).not.toHaveBeenCalled()
    expect(container?.textContent).toContain('未能确认修改结果')
    container!.querySelector<HTMLButtonElement>('[data-testid="org-logo-reload"]')!.click()
    await flushUi()
    expect(refresh).toHaveBeenCalledOnce()
    expect(container?.querySelector('img')).toBeNull()
  })

  function nameInput(): HTMLInputElement {
    const input = container?.querySelector('[data-testid="org-profile-name"]')
    if (!(input instanceof HTMLInputElement)) throw new Error('missing name input')
    return input
  }

  function shortInput(): HTMLInputElement {
    const input = container?.querySelector('[data-testid="org-profile-short-name"]')
    if (!(input instanceof HTMLInputElement)) throw new Error('missing short-name input')
    return input
  }

  async function typeInto(input: HTMLInputElement, value: string): Promise<void> {
    input.value = value
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await nextTick()
  }

  async function save(): Promise<void> {
    const form = container?.querySelector('[data-testid="org-profile-form"]')
    if (!(form instanceof HTMLFormElement)) throw new Error('missing form')
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flushUi()
  }

  function installRead(data: Profile | { status: number; code: string }, write?: (init?: RequestInit) => ReturnType<typeof jsonResponse>) {
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      const method = String(init?.method ?? 'GET').toUpperCase()
      if (method === 'PUT') {
        if (!write) return Promise.reject(new Error('unexpected PUT'))
        return Promise.resolve(write(init))
      }
      if ('status' in data) return Promise.resolve(jsonResponse(errorBody(data.code), data.status))
      return Promise.resolve(jsonResponse({ ok: true, data }))
    })
  }

  it('registers /admin/org-profile with the same access meta as user management', async () => {
    const source = await readFile('src/router/appRoutes.ts', 'utf8')
    const start = source.indexOf("path: '/admin/org-profile'")
    expect(start).toBeGreaterThanOrEqual(0)
    const end = source.indexOf('\n  {', start + 1)
    const block = source.slice(start, end === -1 ? undefined : end)
    expect(block).toContain("name: 'org-profile'")
    expect(block).toContain("component: () => import('../views/OrgProfileView.vue')")
    expect(block).toContain('requiresAuth: true')
    expect(block).toContain('requiresAdmin: true')
    expect(block).toContain("title: 'Enterprise Profile'")
    expect(block).toContain("titleZh: '企业信息'")
  })

  it('renders names as text and previews the short name', async () => {
    const hostile = '<script>alert(1)</script>'
    installRead(profile({ name: hostile, shortName: null, suggestedName: null }))
    await mountView()

    expect(container?.querySelector('script')).toBeNull()
    expect(container?.textContent).toContain('企业信息')
    expect(container?.textContent).toContain('系统内部标识，改名不会改变它')
    expect(container?.textContent).toContain('用于右上角，留空则显示全称')
    expect(container?.textContent).toContain(hostile)
    const orgId = container?.querySelector('[data-testid="org-profile-org-id"]')
    expect(orgId?.tagName).toBe('BDI')
    expect(orgId?.getAttribute('dir')).toBe('auto')
    expect(orgId?.textContent).toBe('org-acme')
    expect(nameInput().value).toBe(hostile)
    const preview = container?.querySelector('[data-testid="org-profile-preview-text"]')
    expect(preview?.tagName).toBe('BDI')
    expect(preview?.getAttribute('dir')).toBe('auto')
    expect(preview?.textContent).toBe(hostile)
    expect(preview?.getAttribute('title')).toBe(hostile)
    expect(preview?.parentElement?.className).toContain('org-profile__chip')
    expect(preview?.innerHTML.toLowerCase()).not.toContain('<script')
    expect(preview?.getAttribute('style') ?? '').not.toContain(hostile)
    expectNoQuery(apiFetchMock.mock.calls[0]?.[0])
  })

  it('previews the short name, and the full name when the short name is empty', async () => {
    installRead(profile({ name: '示例精密', shortName: '示例' }))
    await mountView()
    let preview = container?.querySelector('[data-testid="org-profile-preview-text"]')
    expect(preview?.textContent).toBe('示例')
    expect(preview?.getAttribute('title')).toBe('示例精密')

    await typeInto(shortInput(), '   ')
    preview = container?.querySelector('[data-testid="org-profile-preview-text"]')
    expect(preview?.textContent).toBe('示例精密')
    expect(preview?.getAttribute('title')).toBe('示例精密')
  })

  it('copies the organization id and hides the button when copying is unavailable', async () => {
    installRead(profile())
    await mountView()
    const row = container?.querySelector('[data-testid="org-profile-org-row"]')
    const button = row?.querySelector('[data-testid="org-profile-copy"]')
    expect(row?.querySelector('[data-testid="org-profile-org-id"]')).not.toBeNull()
    if (!(button instanceof HTMLButtonElement)) throw new Error('missing copy button')
    button.click()
    await flushUi()
    expect(clipboard.copyText).toHaveBeenCalledWith('org-acme')
    expect(container?.textContent).toContain('已复制')

    app?.unmount()
    clipboard.canCopyText.mockReturnValue(false)
    clipboard.copyText.mockClear()
    installRead(profile())
    await mountView()
    expect(container?.querySelector('[data-testid="org-profile-copy"]')).toBeNull()
    expect(clipboard.copyText).not.toHaveBeenCalled()
  })

  it('fills the DingTalk name into the form and does not save it', async () => {
    installRead(profile({ name: null, shortName: null, version: 0, suggestedName: '钉钉示例企业' }))
    await mountView()
    expect(container?.textContent).toContain('填入钉钉企业名称')
    const button = container?.querySelector('[data-testid="org-profile-suggest"]')
    if (!(button instanceof HTMLButtonElement)) throw new Error('missing suggestion button')
    button.click()
    await flushUi()
    expect(nameInput().value).toBe('钉钉示例企业')
    expect(apiFetchMock.mock.calls.filter((call) => String((call[1] as RequestInit | undefined)?.method).toUpperCase() === 'PUT')).toHaveLength(0)
    expect(container?.querySelector('[data-testid="org-profile-saved"]')).toBeNull()
  })

  it('saves exactly name, shortName and expectedVersion, then keeps the returned version', async () => {
    const writes: unknown[] = []
    installRead(profile({ version: 3 }), (init) => {
      const body = JSON.parse(String(init?.body)) as { name: string; shortName: string | null }
      writes.push(body)
      const first = writes.length === 1
      return jsonResponse({
        ok: true,
        data: {
          orgId: 'org-acme',
          name: '北料示例',
          shortName: first ? null : '新',
          version: first ? 8 : 9,
        },
      })
    })
    await mountView()
    await typeInto(nameInput(), '  新示例精密  ')
    await typeInto(shortInput(), '   ')
    await save()

    expect(writes).toEqual([{ name: '新示例精密', shortName: null, expectedVersion: 3 }])
    expect(Object.keys(writes[0] as object)).toEqual(['name', 'shortName', 'expectedVersion'])
    expect(writes[0]).not.toHaveProperty('orgId')
    expect(writes[0]).not.toHaveProperty('tenantId')
    expect(container?.textContent).toContain('已保存')
    expect(nameInput().value).toBe('北料示例')
    expect(shortInput().value).toBe('')

    await typeInto(shortInput(), '新称')
    await save()
    expect(writes[1]).toEqual({ name: '北料示例', shortName: '新称', expectedVersion: 8 })
    expect(shortInput().value).toBe('新')
    for (const call of apiFetchMock.mock.calls) expectNoQuery(call[0])
  })

  it('shows a version conflict and reloads without keeping the stale form', async () => {
    let readName = '示例精密'
    let readVersion = 3
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      const method = String(init?.method ?? 'GET').toUpperCase()
      if (method === 'PUT') return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_VERSION_CONFLICT'), 409))
      return Promise.resolve(jsonResponse({
        ok: true,
        data: profile({ name: readName, version: readVersion }),
      }))
    })
    await mountView()
    await typeInto(nameInput(), '我改的名称')
    await save()

    expect(container?.textContent).toContain('已被他人修改。重新载入会用服务器上的内容替换你当前的修改')
    expect(container?.querySelector('[data-testid="org-profile-reload"]')?.textContent).toContain('重新载入')
    expect(container?.querySelector('[data-testid="org-profile-reload"]')).not.toBeNull()
    expect(nameInput().value).toBe('我改的名称')
    expect(apiFetchMock.mock.calls.filter((call) => String((call[1] as RequestInit | undefined)?.method ?? 'GET').toUpperCase() === 'GET')).toHaveLength(1)

    readName = '别人保存的名称'
    readVersion = 5
    const reload = container?.querySelector('[data-testid="org-profile-reload"]')
    if (!(reload instanceof HTMLButtonElement)) throw new Error('missing reload')
    reload.click()
    await flushUi()
    expect(nameInput().value).toBe('别人保存的名称')
    expect(container?.querySelector('[data-testid="org-profile-conflict"]')).toBeNull()
  })

  it('stays read-only when the session has no organization', async () => {
    installRead({ status: 409, code: 'SESSION_ORG_REQUIRED' })
    await mountView()

    expect(container?.textContent).toContain('当前会话没有选定企业，请先在右上角选择企业')
    expect(container?.querySelector('[data-testid="org-profile-readonly"]')?.getAttribute('data-readonly')).toBe('true')
    expect(container?.querySelector('input, textarea, [contenteditable="true"]')).toBeNull()
    expect(container?.querySelector('[data-testid="org-profile-form"]')).toBeNull()
    expect(container?.querySelector('[data-testid="org-profile-save"]')).toBeNull()
    expect(container?.textContent).not.toContain('没有权限')
  })

  it('asks for a new sign-in on 401 and hides the form', async () => {
    installRead({ status: 401, code: 'UNAUTHENTICATED' })
    await mountView()
    expect(container?.textContent).toContain('登录已失效，请重新登录')
    expect(container?.querySelector('[data-testid="org-profile-form"]')).toBeNull()
  })

  it.each(['FORBIDDEN', 'SESSION_ORG_NOT_MEMBER'])('hides the form on 403 %s', async (code) => {
    installRead({ status: 403, code })
    await mountView()
    expect(container?.querySelector('[data-testid="org-profile-forbidden"]')?.textContent).toContain('你没有查看或编辑企业信息的权限，请联系平台管理员。')
    expect(container?.querySelector('[data-testid="org-profile-form"]')).toBeNull()
    expect(container?.querySelector('input')).toBeNull()
  })

  it('shows a 400 reason on the matching field and a generic message for an unknown reason', async () => {
    installRead(profile(), () => jsonResponse(errorBody('ORG_PROFILE_INVALID', {
      field: 'name',
      reason: 'mixed_script',
    }), 400))
    await mountView()
    await save()
    expect(container?.querySelector('[data-testid="org-profile-name-error"]')?.textContent).toContain('不能混用拉丁、希腊和西里尔字母')
    expect(container?.querySelector('[data-testid="org-profile-short-error"]')).toBeNull()

    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      if (String(init?.method).toUpperCase() === 'PUT') {
        return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_INVALID', {
          field: 'shortName',
          reason: 'totally_unknown',
        }), 400))
      }
      return Promise.resolve(jsonResponse({ ok: true, data: profile() }))
    })
    await save()
    const shortError = container?.querySelector('[data-testid="org-profile-short-error"]')
    expect(shortError?.textContent).toContain('未能保存，请修改后重试')
    expect(shortError?.textContent).not.toContain('totally_unknown')
    expect(container?.querySelector('[data-testid="org-profile-name-error"]')).toBeNull()
  })

  it('blocks an empty full name before sending a write', async () => {
    installRead(profile({ name: '示例精密', version: 1 }))
    await mountView()
    await typeInto(nameInput(), '   ')
    await save()
    expect(container?.textContent).toContain('请填写企业全称')
    expect(apiFetchMock.mock.calls.filter((call) => String((call[1] as RequestInit | undefined)?.method).toUpperCase() === 'PUT')).toHaveLength(0)
  })

  it('offers a retry when the profile cannot be loaded', async () => {
    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_UNAVAILABLE'), 503))
    })
    await mountView()
    expect(container?.textContent).toContain('请稍后重试')
    expect(container?.querySelector('[data-testid="org-profile-form"]')).toBeNull()

    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return Promise.resolve(jsonResponse({ ok: true, data: profile() }))
    })
    const retry = container?.querySelector('[data-testid="org-profile-retry"]')
    if (!(retry instanceof HTMLButtonElement)) throw new Error('missing retry')
    retry.click()
    await flushUi()
    expect(nameInput().value).toBe('示例精密')
  })

  it('keeps the draft when a save fails on the network and reconciles it before another write', async () => {
    const refreshShellProfiles = vi.fn()
    const methods: string[] = []
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      const method = methodOf(init)
      methods.push(method)
      if (method === 'PUT') return Promise.reject(new TypeError('Failed to fetch'))
      const reads = methods.filter((item) => item === 'GET').length
      const data = reads === 1
        ? profile()
        : profile({ name: '仍在的名称', shortName: '示例', version: 8 })
      return Promise.resolve(jsonResponse({ ok: true, data }))
    })
    await mountView(refreshShellProfiles)
    await typeInto(nameInput(), '仍在的名称')
    await save()
    expect(refreshShellProfiles).not.toHaveBeenCalled()
    expect(nameInput().value).toBe('仍在的名称')
    expect(container?.textContent).toContain('请稍后重试')
    const retry = container?.querySelector('[data-testid="org-profile-retry"]')
    if (!(retry instanceof HTMLButtonElement)) throw new Error('missing retry')
    retry.click()
    await flushUi()
    expect(methods).toEqual(['GET', 'PUT', 'GET'])
    expect(refreshShellProfiles).toHaveBeenCalledTimes(1)
    expect(container?.textContent).toContain('已保存')
    expect(nameInput().value).toBe('仍在的名称')
  })

  it('uses the English copy when the locale is English', async () => {
    useLocale().setLocale('en')
    installRead(profile())
    await mountView()
    expect(container?.textContent).toContain('Enterprise Profile')
    expect(container?.textContent).toContain('Used in the top-right corner. Leave it empty to show the full name.')
    expect(container?.textContent).toContain('This is an internal identifier. Renaming the enterprise does not change it.')
  })

  it('does not render names with v-html', async () => {
    const source = await readFile('src/views/OrgProfileView.vue', 'utf8')
    expect(source.includes('v-html')).toBe(false)
    expect(source.includes(':style')).toBe(false)
  })

  it('shows a loading state until the profile arrives', async () => {
    const pending = deferred<ReturnType<typeof jsonResponse>>()
    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return pending.promise
    })
    await mountView()
    expect(container?.textContent).toContain('正在加载企业信息')
    expect(container?.querySelector('[data-testid="org-profile-name"]')).toBeNull()

    pending.resolve(jsonResponse({ ok: true, data: profile({ name: '加载完成', shortName: null }) }))
    await flushUi()
    expect(nameInput().value).toBe('加载完成')
  })

  it('does not apply a profile that arrives after the page is gone', async () => {
    const pending = deferred<ReturnType<typeof jsonResponse>>()
    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return pending.promise
    })
    await mountView()
    expect(container?.textContent).toContain('正在加载企业信息')
    app?.unmount()
    app = null
    pending.resolve(jsonResponse({ ok: true, data: profile({ name: '迟到的名称' }) }))
    await flushUi()
    expect(container?.textContent ?? '').not.toContain('迟到的名称')
    expect(document.body.textContent ?? '').not.toContain('迟到的名称')
    expect(apiFetchMock).toHaveBeenCalledTimes(1)
  })

  it('blocks reload and suggestion while a save is in flight', async () => {
    const pending = deferred<ReturnType<typeof jsonResponse>>()
    const methods: string[] = []
    let writes = 0
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      const method = methodOf(init)
      methods.push(method)
      if (method === 'PUT') {
        writes += 1
        if (writes === 1) return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_VERSION_CONFLICT'), 409))
        return pending.promise
      }
      return Promise.resolve(jsonResponse({ ok: true, data: profile({ suggestedName: '钉钉示例企业' }) }))
    })
    await mountView()
    await save()
    await save()

    const reload = container?.querySelector('[data-testid="org-profile-reload"]')
    const suggest = container?.querySelector('[data-testid="org-profile-suggest"]')
    const saveButton = container?.querySelector('[data-testid="org-profile-save"]')
    if (!(reload instanceof HTMLButtonElement)) throw new Error('missing reload')
    if (!(suggest instanceof HTMLButtonElement)) throw new Error('missing suggestion')
    if (!(saveButton instanceof HTMLButtonElement)) throw new Error('missing save')
    expect(reload.disabled).toBe(true)
    expect(suggest.disabled).toBe(true)
    expect(saveButton.disabled).toBe(true)
    expect(nameInput().readOnly).toBe(true)
    expect(shortInput().readOnly).toBe(true)

    reload.disabled = false
    reload.click()
    suggest.disabled = false
    suggest.click()
    await save()
    await flushUi()
    expect(methods.filter((method) => method === 'GET')).toHaveLength(1)
    expect(methods.filter((method) => method === 'PUT')).toHaveLength(2)
    expect(nameInput().value).not.toBe('钉钉示例企业')

    pending.resolve(jsonResponse({
      ok: true,
      data: { orgId: 'org-acme', name: '服务端名称', shortName: '示例', version: 4 },
    }))
    await flushUi()
    expect(methods.filter((method) => method === 'GET')).toHaveLength(1)
    expect(nameInput().value).toBe('服务端名称')
    expect(nameInput().readOnly).toBe(false)
  })

  it('does not save a draft after the session changes', async () => {
    let reads = 0
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      if (methodOf(init) === 'PUT') return Promise.reject(new Error('PUT must not be sent'))
      reads += 1
      const data = reads === 1
        ? profile({ name: '原企业', shortName: null, version: 2 })
        : profile({ name: '另一企业', shortName: null, version: 1 })
      return Promise.resolve(jsonResponse({ ok: true, data }))
    })
    await mountView()
    await typeInto(nameInput(), '原企业的草稿')
    localStorage.setItem('auth_token', 'session-b')
    await save()
    expect(apiFetchMock.mock.calls.filter((call) => methodOf(call[1] as RequestInit | undefined) === 'PUT')).toHaveLength(0)
    expect(reads).toBe(2)
    expect(container?.textContent).toContain('登录状态或企业已变化，已重新载入')
    expect(nameInput().value).toBe('另一企业')
  })

  it('discards a save response when the session changes while saving', async () => {
    const refreshShellProfiles = vi.fn()
    const pending = deferred<ReturnType<typeof jsonResponse>>()
    const methods: string[] = []
    let reads = 0
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      const method = methodOf(init)
      methods.push(method)
      if (method === 'PUT') return pending.promise
      reads += 1
      const data = reads === 1
        ? profile({ name: '原企业', shortName: '示例', version: 3 })
        : profile({ name: '重新载入的企业', shortName: null, version: 9 })
      return Promise.resolve(jsonResponse({ ok: true, data }))
    })
    await mountView(refreshShellProfiles)
    await typeInto(nameInput(), '我想保存的')
    await save()
    expect(nameInput().readOnly).toBe(true)
    localStorage.setItem('auth_token', 'session-b')
    pending.resolve(jsonResponse({
      ok: true,
      data: { orgId: 'org-b', name: '被污染的名称', shortName: null, version: 2 },
    }))
    await flushUi()
    expect(methods.filter((method) => method === 'PUT')).toHaveLength(1)
    expect(refreshShellProfiles).not.toHaveBeenCalled()
    expect(reads).toBe(2)
    expect(nameInput().value).toBe('重新载入的企业')
    expect(container?.textContent ?? '').not.toContain('被污染的名称')
    expect(container?.textContent).toContain('登录状态或企业已变化，已重新载入')
  })

  it('reloads after this tab changes the login session', async () => {
    let reads = 0
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      if (methodOf(init) === 'PUT') return Promise.reject(new Error('PUT must not be sent'))
      reads += 1
      const data = reads === 1
        ? profile({ name: '原企业', shortName: null, version: 2 })
        : profile({ name: '另一企业', shortName: null, version: 4 })
      return Promise.resolve(jsonResponse({ ok: true, data }))
    })
    await mountView()
    notifyAuthPrincipalChange()
    localStorage.setItem('auth_token', 'session-b')
    await flushUi()
    expect(reads).toBe(2)
    expect(nameInput().value).toBe('另一企业')
    expect(container?.textContent).toContain('登录状态或企业已变化，已重新载入')
  })

  it('reloads when another tab writes the session token', async () => {
    let reads = 0
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      if (methodOf(init) === 'PUT') return Promise.reject(new Error('PUT must not be sent'))
      reads += 1
      const data = reads === 1
        ? profile({ name: '原企业', shortName: null, version: 2 })
        : profile({ name: '另一企业', shortName: null, version: 5 })
      return Promise.resolve(jsonResponse({ ok: true, data }))
    })
    await mountView()
    localStorage.setItem('auth_token', 'session-b')
    window.dispatchEvent(new StorageEvent('storage', {
      key: 'auth_token',
      newValue: 'session-b',
    }))
    await flushUi()
    expect(reads).toBe(2)
    expect(nameInput().value).toBe('另一企业')
    expect(container?.textContent).toContain('登录状态或企业已变化，已重新载入')
  })

  it('hides the form when a save is forbidden', async () => {
    installRead(profile(), () => jsonResponse(errorBody('FORBIDDEN'), 403))
    await mountView()
    await save()
    expect(container?.querySelector('[data-testid="org-profile-forbidden"]')?.textContent).toContain('你没有查看或编辑企业信息的权限，请联系平台管理员。')
    expect(container?.querySelector('[data-testid="org-profile-form"]')).toBeNull()
    expect(container?.querySelector('input')).toBeNull()
  })

  it('becomes read-only when a save finds no session organization', async () => {
    installRead(profile(), () => jsonResponse(errorBody('SESSION_ORG_REQUIRED'), 409))
    await mountView()
    await typeInto(nameInput(), '还没送出的草稿')
    await save()
    expect(container?.textContent).toContain('当前会话没有选定企业，请先在右上角选择企业')
    expect(container?.querySelector('[data-testid="org-profile-readonly"]')?.getAttribute('data-readonly')).toBe('true')
    expect(container?.querySelector('input, textarea, [contenteditable="true"]')).toBeNull()
    expect(container?.querySelector('[data-testid="org-profile-form"]')).toBeNull()
  })

  it('retries a profile load after a network error', async () => {
    let calls = 0
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      calls += 1
      if (calls === 1) return Promise.reject(new TypeError('Failed to fetch'))
      expect(methodOf(init)).toBe('GET')
      return Promise.resolve(jsonResponse({ ok: true, data: profile({ name: '网络恢复' }) }))
    })
    await mountView()
    expect(container?.textContent).toContain('请稍后重试')
    expect(container?.querySelector('[data-testid="org-profile-form"]')).toBeNull()
    const retry = container?.querySelector('[data-testid="org-profile-retry"]')
    if (!(retry instanceof HTMLButtonElement)) throw new Error('missing retry')
    retry.click()
    await flushUi()
    expect(calls).toBe(2)
    expect(nameInput().value).toBe('网络恢复')
  })

  it('reconciles an ambiguous save when the server already has the draft', async () => {
    const methods: string[] = []
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      const method = methodOf(init)
      methods.push(method)
      if (method === 'PUT') {
        const writes = methods.filter((item) => item === 'PUT').length
        if (writes === 1) return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_UNAVAILABLE'), 503))
        return Promise.resolve(jsonResponse({
          ok: true,
          data: { orgId: 'org-acme', name: '仍在的名称', shortName: '示例', version: 9 },
        }))
      }
      const reads = methods.filter((item) => item === 'GET').length
      const data = reads === 1
        ? profile({ name: '示例精密', shortName: '示例', version: 3 })
        : profile({ name: '仍在的名称', shortName: '示例', version: 8 })
      return Promise.resolve(jsonResponse({ ok: true, data }))
    })
    await mountView()
    await typeInto(nameInput(), '仍在的名称')
    await save()
    expect(container?.textContent).toContain('请稍后重试')
    const retry = container?.querySelector('[data-testid="org-profile-retry"]')
    if (!(retry instanceof HTMLButtonElement)) throw new Error('missing retry')
    retry.click()
    await flushUi()
    expect(methods).toEqual(['GET', 'PUT', 'GET'])
    expect(container?.textContent).toContain('已保存')
    expect(nameInput().value).toBe('仍在的名称')

    await save()
    const followUp = JSON.parse(String((apiFetchMock.mock.calls[3]?.[1] as RequestInit).body)) as Record<string, unknown>
    expect(followUp).toEqual({ name: '仍在的名称', shortName: '示例', expectedVersion: 8 })
  })

  it('keeps the draft when an ambiguous save finds a different server profile', async () => {
    const methods: string[] = []
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      const method = methodOf(init)
      methods.push(method)
      if (method === 'PUT') {
        const writes = methods.filter((item) => item === 'PUT').length
        if (writes === 1) return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_UNAVAILABLE'), 503))
        return Promise.resolve(jsonResponse({
          ok: true,
          data: { orgId: 'org-acme', name: '已再次保存', shortName: '服', version: 7 },
        }))
      }
      const reads = methods.filter((item) => item === 'GET').length
      const data = reads === 1
        ? profile({ name: '示例精密', shortName: '示例', version: 3 })
        : profile({ name: '服务器名称', shortName: '服', version: 6 })
      return Promise.resolve(jsonResponse({ ok: true, data }))
    })
    await mountView()
    await typeInto(nameInput(), '我想保存的名称')
    await save()
    const retry = container?.querySelector('[data-testid="org-profile-retry"]')
    if (!(retry instanceof HTMLButtonElement)) throw new Error('missing retry')
    retry.click()
    await flushUi()
    expect(methods).toEqual(['GET', 'PUT', 'GET'])
    expect(container?.textContent).toContain('服务器上的当前内容：全称 服务器名称，简称 服')
    expect(container?.querySelector('[data-testid="org-profile-saved"]')).toBeNull()
    expect(nameInput().value).toBe('我想保存的名称')
    expect(shortInput().value).toBe('示例')

    await save()
    const followUp = JSON.parse(String((apiFetchMock.mock.calls[3]?.[1] as RequestInit).body)) as Record<string, unknown>
    expect(followUp).toEqual({ name: '我想保存的名称', shortName: '示例', expectedVersion: 6 })
  })

  it('keeps edits made after an ambiguous save when that save is confirmed', async () => {
    const methods: string[] = []
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      const method = methodOf(init)
      methods.push(method)
      if (method === 'PUT') {
        const writes = methods.filter((item) => item === 'PUT').length
        if (writes === 1) return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_UNAVAILABLE'), 503))
        return Promise.resolve(jsonResponse({
          ok: true,
          data: { orgId: 'org-acme', name: 'Beta', shortName: '示例', version: 5 },
        }))
      }
      const reads = methods.filter((item) => item === 'GET').length
      const data = reads === 1
        ? profile({ name: '示例精密', shortName: '示例', version: 3 })
        : profile({ name: 'Alpha', shortName: '示例', version: 4 })
      return Promise.resolve(jsonResponse({ ok: true, data }))
    })
    await mountView()
    await typeInto(nameInput(), 'Alpha')
    await save()
    await typeInto(nameInput(), 'Beta')
    await save()
    expect(methods).toEqual(['GET', 'PUT', 'GET'])
    expect(nameInput().value).toBe('Beta')
    expect(shortInput().value).toBe('示例')
    expect(container?.textContent).toContain('上次的保存已生效；你之后的修改尚未保存')
    expect(container?.querySelector('[data-testid="org-profile-saved"]')).toBeNull()
    expect(container?.textContent ?? '').not.toContain('已保存')

    await save()
    const followUp = JSON.parse(String((apiFetchMock.mock.calls[3]?.[1] as RequestInit).body)) as Record<string, unknown>
    expect(followUp).toEqual({ name: 'Beta', shortName: '示例', expectedVersion: 4 })
  })

  it('blocks a second retry while an ambiguous save is being checked', async () => {
    const pending = deferred<ReturnType<typeof jsonResponse>>()
    const methods: string[] = []
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      const method = methodOf(init)
      methods.push(method)
      if (method === 'PUT') return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_UNAVAILABLE'), 503))
      if (methods.filter((item) => item === 'GET').length > 1) return pending.promise
      return Promise.resolve(jsonResponse({ ok: true, data: profile() }))
    })
    await mountView()
    await save()
    const retry = container?.querySelector('[data-testid="org-profile-retry"]')
    if (!(retry instanceof HTMLButtonElement)) throw new Error('missing retry')
    retry.click()
    await flushUi()
    const again = container?.querySelector('[data-testid="org-profile-retry"]')
    if (!(again instanceof HTMLButtonElement)) throw new Error('missing retry during reconcile')
    expect(again.disabled).toBe(true)
    expect(container?.querySelector('[data-testid="org-profile-save"]')).toBeInstanceOf(HTMLButtonElement)
    expect((container?.querySelector('[data-testid="org-profile-save"]') as HTMLButtonElement).disabled).toBe(true)
    again.disabled = false
    again.click()
    await save()
    await flushUi()
    expect(methods.filter((method) => method === 'GET')).toHaveLength(2)
    expect(methods.filter((method) => method === 'PUT')).toHaveLength(1)
  })

  it('treats a malformed profile as unavailable and does not apply it', async () => {
    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return Promise.resolve(jsonResponse({
        ok: true,
        data: { orgId: 'org-acme', name: '越界名称', shortName: null, version: 2147483648, suggestedName: null },
      }))
    })
    await mountView()
    expect(container?.querySelector('[data-testid="org-profile-form"]')).toBeNull()
    expect(container?.textContent).toContain('请稍后重试')
    expect(container?.textContent).not.toContain('越界名称')

    app?.unmount()
    apiFetchMock.mockImplementation((input: unknown) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      return Promise.resolve(jsonResponse({
        ok: true,
        data: { orgId: 'org-acme', name: '带着名称', shortName: null, version: 0, suggestedName: null },
      }))
    })
    await mountView()
    expect(container?.querySelector('[data-testid="org-profile-form"]')).toBeNull()
    expect(container?.textContent).not.toContain('带着名称')
  })

  it('does not apply a saved version of 0', async () => {
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      if (methodOf(init) === 'PUT') {
        return Promise.resolve(jsonResponse({
          ok: true,
          data: { orgId: 'org-acme', name: '不该替换', shortName: null, version: 0 },
        }))
      }
      return Promise.resolve(jsonResponse({ ok: true, data: profile({ name: '我的草稿', shortName: '示例', version: 3 }) }))
    })
    await mountView()
    await save()
    expect(nameInput().value).toBe('我的草稿')
    expect(container?.textContent).not.toContain('不该替换')
    expect(container?.textContent).toContain('请稍后重试')
    expect(apiFetchMock.mock.calls.filter((call) => methodOf(call[1] as RequestInit | undefined) === 'PUT')).toHaveLength(1)
  })

  it('does not show a spoofed field reason for a 400 that is not ORG_PROFILE_INVALID', async () => {
    installRead(profile(), () => jsonResponse(errorBody('ORG_PROFILE_UNKNOWN_FIELDS', {
      field: 'name',
      reason: 'mixed_script',
    }), 400))
    await mountView()
    await save()
    expect(container?.querySelector('[data-testid="org-profile-name-error"]')).toBeNull()
    expect(container?.querySelector('[data-testid="org-profile-form-error"]')?.textContent).toContain('企业信息未能保存，请检查后重试')
    expect(container?.textContent).not.toContain('不能混用拉丁、希腊和西里尔字母')
  })

  it('shows a generic message when the reason is constructor', async () => {
    installRead(profile(), () => jsonResponse(errorBody('ORG_PROFILE_INVALID', {
      field: 'name',
      reason: 'constructor',
    }), 400))
    await mountView()
    await save()
    const error = container?.querySelector('[data-testid="org-profile-name-error"]')
    expect(error?.textContent).toContain('未能保存，请修改后重试')
    expect(error?.textContent).not.toContain('constructor')
  })

  it.each([
    ['not_string', '请填写文字'],
    ['invalid_unicode', '包含无法保存的字符'],
    ['newline', '不能包含换行'],
    ['control_character', '不能包含控制字符'],
    ['bidi_control', '不能包含方向控制符'],
    ['zero_width', '不能包含不可见字符'],
    ['blank_character', '不能包含不显示的字符'],
    ['empty', '请填写企业全称'],
    ['too_long', '企业全称最多 60 个字符'],
    ['combining_marks', '叠加符号过多'],
    ['no_letter_or_number', '须至少包含一个字母或数字'],
    ['mixed_script', '不能混用拉丁、希腊和西里尔字母'],
  ] as const)('shows copy for the server reason %s', async (reason, copy) => {
    installRead(profile(), () => jsonResponse(errorBody('ORG_PROFILE_INVALID', {
      field: 'name',
      reason,
    }), 400))
    await mountView()
    await save()
    const error = container?.querySelector('[data-testid="org-profile-name-error"]')
    expect(error?.textContent).toContain(copy)
    expect(error?.textContent).not.toContain(reason)
  })

  it('drops the visible draft when the session changes during a load', async () => {
    const pending = deferred<ReturnType<typeof jsonResponse>>()
    let reads = 0
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      if (methodOf(init) === 'PUT') return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_VERSION_CONFLICT'), 409))
      reads += 1
      if (reads === 1) return Promise.resolve(jsonResponse({ ok: true, data: profile({ name: '原企业', shortName: '原称', version: 3 }) }))
      if (reads === 2) return pending.promise
      return Promise.resolve(jsonResponse({ ok: true, data: profile({ name: '新企业', shortName: null, version: 1 }) }))
    })
    await mountView()
    await save()
    const reload = container?.querySelector('[data-testid="org-profile-reload"]')
    if (!(reload instanceof HTMLButtonElement)) throw new Error('missing reload')
    reload.click()
    await flushUi()
    expect(nameInput().value).toBe('原企业')
    notifyAuthPrincipalChange()
    localStorage.setItem('auth_token', 'session-b')
    await flushUi()
    expect(nameInput().value).toBe('')
    expect(shortInput().value).toBe('')
    expect(container?.querySelector('[data-testid="org-profile-preview-text"]')).toBeNull()
    expect(container?.querySelector('[data-testid="org-profile-server-changed"]')).toBeNull()
    expect(nameInput().readOnly).toBe(true)
    expect((container?.querySelector('[data-testid="org-profile-save"]') as HTMLButtonElement).disabled).toBe(true)
    expect(container?.textContent).toContain('登录状态或企业已变化，正在重新载入')
    expect(container?.textContent ?? '').not.toContain('原企业')
    expect(container?.textContent ?? '').not.toContain('原称')
    pending.resolve(jsonResponse(errorBody('ORG_PROFILE_UNAVAILABLE'), 503))
    await flushUi()
    expect(container?.textContent ?? '').not.toContain('原企业')
    expect(container?.textContent ?? '').not.toContain('原称')
    expect(nameInput().value).toBe('新企业')
    expect(container?.textContent).toContain('登录状态或企业已变化，已重新载入')
    expect(reads).toBe(3)
  })

  it('clears the form when a reload starts under a different session and fails', async () => {
    const pending = deferred<ReturnType<typeof jsonResponse>>()
    let reads = 0
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      if (methodOf(init) === 'PUT') return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_VERSION_CONFLICT'), 409))
      reads += 1
      if (reads === 1) return Promise.resolve(jsonResponse({ ok: true, data: profile({ name: '原企业', shortName: null, version: 3 }) }))
      return pending.promise
    })
    await mountView()
    await save()
    localStorage.setItem('auth_token', 'session-b')
    const reload = container?.querySelector('[data-testid="org-profile-reload"]')
    if (!(reload instanceof HTMLButtonElement)) throw new Error('missing reload')
    reload.click()
    await flushUi()
    expect(container?.querySelector('[data-testid="org-profile-name"]')).toBeNull()
    expect(container?.textContent ?? '').not.toContain('原企业')
    pending.resolve(jsonResponse(errorBody('ORG_PROFILE_UNAVAILABLE'), 503))
    await flushUi()
    expect(container?.querySelector('[data-testid="org-profile-form"]')).toBeNull()
    expect(container?.textContent ?? '').not.toContain('原企业')
    expect(container?.textContent).toContain('请稍后重试')
    expect(reads).toBe(2)
  })

  it('locks the inputs while an ambiguous save is being reconciled', async () => {
    const pending = deferred<ReturnType<typeof jsonResponse>>()
    let reads = 0
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      if (methodOf(init) === 'PUT') return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_UNAVAILABLE'), 503))
      reads += 1
      if (reads === 1) return Promise.resolve(jsonResponse({ ok: true, data: profile({ name: '示例精密', shortName: '示例', version: 3 }) }))
      return pending.promise
    })
    await mountView()
    await typeInto(nameInput(), '我想保存的名称')
    await save()
    const retry = container?.querySelector('[data-testid="org-profile-retry"]')
    if (!(retry instanceof HTMLButtonElement)) throw new Error('missing retry')
    retry.click()
    await flushUi()
    expect(nameInput().readOnly).toBe(true)
    expect(shortInput().readOnly).toBe(true)
    pending.resolve(jsonResponse({
      ok: true,
      data: profile({ name: '我想保存的名称', shortName: '示例', version: 8 }),
    }))
    await flushUi()
    expect(nameInput().readOnly).toBe(false)
    expect(container?.textContent).toContain('已保存')
  })

  it('reconciles instead of sending another write while a save result is unknown', async () => {
    const methods: string[] = []
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      const method = methodOf(init)
      methods.push(method)
      if (method === 'PUT') return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_UNAVAILABLE'), 503))
      const reads = methods.filter((item) => item === 'GET').length
      const data = reads === 1
        ? profile({ name: '示例精密', shortName: '示例', version: 3 })
        : profile({ name: '仍在的名称', shortName: '示例', version: 8 })
      return Promise.resolve(jsonResponse({ ok: true, data }))
    })
    await mountView()
    await typeInto(nameInput(), '仍在的名称')
    await save()
    await save()
    expect(methods).toEqual(['GET', 'PUT', 'GET'])
    expect(container?.textContent).toContain('已保存')
    expect(nameInput().value).toBe('仍在的名称')
  })

  it.each([
    [403, 'SESSION_ORG_NOT_MEMBER', 'org-profile-forbidden', '你没有查看或编辑企业信息的权限，请联系平台管理员。'],
    [401, 'UNAUTHENTICATED', 'org-profile-unauthenticated', '登录已失效，请重新登录'],
    [409, 'SESSION_ORG_REQUIRED', 'org-profile-session-org', '当前会话没有选定企业，请先在右上角选择企业'],
  ] as const)('leaves the form when reconciling meets %s %s', async (status, code, testId, copy) => {
    let reads = 0
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      if (methodOf(init) === 'PUT') return Promise.resolve(jsonResponse(errorBody('ORG_PROFILE_UNAVAILABLE'), 503))
      reads += 1
      if (reads === 1) return Promise.resolve(jsonResponse({ ok: true, data: profile() }))
      return Promise.resolve(jsonResponse(errorBody(code), status))
    })
    await mountView()
    await save()
    const retry = container?.querySelector('[data-testid="org-profile-retry"]')
    if (!(retry instanceof HTMLButtonElement)) throw new Error('missing retry')
    retry.click()
    await flushUi()
    expect(container?.querySelector('[data-testid="org-profile-form"]')).toBeNull()
    expect(container?.querySelector('input')).toBeNull()
    expect(container?.querySelector(`[data-testid="${testId}"]`)?.textContent).toContain(copy)
  })
})

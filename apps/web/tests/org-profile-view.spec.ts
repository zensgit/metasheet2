import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { readFile } from 'node:fs/promises'
import { createApp, nextTick, type App } from 'vue'
import { useLocale } from '../src/composables/useLocale'
import OrgProfileView from '../src/views/OrgProfileView.vue'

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
    container = document.createElement('div')
    document.body.appendChild(container)
  })

  afterEach(() => {
    app?.unmount()
    app = null
    container?.remove()
    container = null
  })

  async function mountView(): Promise<void> {
    app = createApp(OrgProfileView)
    app.mount(container!)
    await flushUi()
  }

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
    const button = container?.querySelector('[data-testid="org-profile-copy"]')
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
      return jsonResponse({
        ok: true,
        data: {
          orgId: 'org-acme',
          name: body.name,
          shortName: body.shortName,
          version: 3 + writes.length,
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
    expect(nameInput().value).toBe('新示例精密')

    await typeInto(shortInput(), '新称')
    await save()
    expect(writes[1]).toEqual({ name: '新示例精密', shortName: '新称', expectedVersion: 4 })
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

    expect(container?.textContent).toContain('已被他人修改，请刷新')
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
    expect(container?.querySelector('[data-testid="org-profile-forbidden"]')?.textContent).toContain('没有权限')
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

  it('keeps the typed name when a save fails on the network', async () => {
    let failWrite = true
    apiFetchMock.mockImplementation((input: unknown, init?: RequestInit) => {
      if (!isOrgProfilePath(input)) return Promise.reject(new Error(`unexpected ${pathnameOf(input)}`))
      if (String(init?.method).toUpperCase() === 'PUT') {
        if (failWrite) return Promise.reject(new TypeError('Failed to fetch'))
        return Promise.resolve(jsonResponse({
          ok: true,
          data: { orgId: 'org-acme', name: '仍在的名称', shortName: '示例', version: 4 },
        }))
      }
      return Promise.resolve(jsonResponse({ ok: true, data: profile() }))
    })
    await mountView()
    await typeInto(nameInput(), '仍在的名称')
    await save()
    expect(nameInput().value).toBe('仍在的名称')
    expect(container?.textContent).toContain('请稍后重试')
    failWrite = false
    const retry = container?.querySelector('[data-testid="org-profile-retry"]')
    if (!(retry instanceof HTMLButtonElement)) throw new Error('missing retry')
    retry.click()
    await flushUi()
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
})

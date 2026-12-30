import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, type App as VueApp, type Component } from 'vue'
import { validatePassword } from '../../../packages/core-backend/src/auth/password-policy'
import * as clipboard from '../src/utils/clipboard'
import { generatePassword } from '../src/utils/passwordRequirements'

const mocks = vi.hoisted(() => ({
  routerReplace: vi.fn().mockResolvedValue(undefined),
  loadProductFeatures: vi.fn().mockResolvedValue(undefined),
  resolveHomePath: vi.fn(() => '/attendance'),
  apiFetch: vi.fn(),
  clearStoredAuthState: vi.fn(),
}))

vi.mock('vue-router', () => ({
  useRouter: () => ({
    replace: mocks.routerReplace,
  }),
}))

vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({
    loadProductFeatures: mocks.loadProductFeatures,
    resolveHomePath: mocks.resolveHomePath,
  }),
}))

vi.mock('../src/utils/api', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api')
  return {
    ...actual,
    apiFetch: mocks.apiFetch,
    clearStoredAuthState: mocks.clearStoredAuthState,
  }
})

async function flushUi(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function createMemoryStorage(): Storage {
  const store = new Map<string, string>()
  return {
    get length() {
      return store.size
    },
    clear: () => store.clear(),
    getItem: (key: string) => store.get(key) ?? null,
    key: (index: number) => Array.from(store.keys())[index] ?? null,
    removeItem: (key: string) => {
      store.delete(key)
    },
    setItem: (key: string, value: string) => {
      store.set(key, String(value))
    },
  } as Storage
}

function installMemoryStorage(storage: Storage): void {
  Object.defineProperty(globalThis, 'localStorage', { value: storage, configurable: true })
  Object.defineProperty(window, 'localStorage', { value: storage, configurable: true })
}

function resetAuthStorage(): void {
  const keys = [
    'auth_token',
    'jwt',
    'devToken',
    'metasheet_locale',
    'metasheet_features',
    'metasheet_product_mode',
    'user_permissions',
    'user_roles',
  ]
  for (const key of keys) {
    window.localStorage.removeItem(key)
  }
}

describe('ForcePasswordChangeView', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null
  let ForcePasswordChangeViewComponent: Component
  const originalFetch = globalThis.fetch
  const originalLocalStorage = globalThis.localStorage

  async function mountPage(): Promise<HTMLDivElement> {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(ForcePasswordChangeViewComponent)
    app.mount(container)
    await flushUi(6)
    return container
  }

  beforeEach(async () => {
    installMemoryStorage(createMemoryStorage())
    resetAuthStorage()
    window.sessionStorage.clear()
    window.localStorage.setItem('auth_token', 'forced-token')
    window.localStorage.setItem('metasheet_locale', 'zh-CN')
    vi.clearAllMocks()
    globalThis.fetch = vi.fn(async (input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/auth/me')) {
        return new Response(JSON.stringify({
          success: true,
          data: {
            user: {
              id: 'user-1',
              email: 'forced@example.com',
              role: 'user',
              permissions: ['attendance:read'],
              must_change_password: true,
            },
            features: {
              attendance: true,
              workflow: false,
              mode: 'attendance',
            },
          },
        }), { status: 200 })
      }
      throw new Error(`Unexpected fetch call: ${String(input)}`)
    }) as typeof fetch

    mocks.apiFetch.mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        success: true,
        data: {
          token: 'fresh-token',
          user: {
            id: 'user-1',
            email: 'forced@example.com',
            role: 'user',
            permissions: ['attendance:read'],
            must_change_password: false,
          },
          features: {
            attendance: true,
            workflow: false,
            mode: 'attendance',
          },
        },
      }),
    })

    ForcePasswordChangeViewComponent = (await import('../src/views/ForcePasswordChangeView.vue')).default as Component
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    globalThis.fetch = originalFetch
    installMemoryStorage(originalLocalStorage)
    vi.restoreAllMocks()
  })

  it('fills both fields with a policy-compliant password and reports success only after copying', async () => {
    let finishCopy!: (copied: boolean) => void
    const copy = vi.spyOn(clipboard, 'copyText').mockImplementation(() => new Promise((resolve) => { finishCopy = resolve }))
    const page = await mountPage()
    const generate = page.querySelector<HTMLButtonElement>('[data-testid="generate-password"]')!
    generate.click()
    await flushUi()

    const [password, confirmation] = Array.from(page.querySelectorAll<HTMLInputElement>('input'))
    const generated = password!.value
    expect(validatePassword(generated)).toEqual({ valid: true, reasons: [], errors: [] })
    expect(confirmation!.value).toBe(generated)
    expect(password!.type).toBe('password')
    expect(copy).toHaveBeenCalledTimes(1)
    expect(copy).toHaveBeenCalledWith(generated)
    expect(page.querySelector('[role="status"]')?.textContent ?? '').not.toMatch(/已复制/)
    expect(mocks.apiFetch).not.toHaveBeenCalled()

    finishCopy(true)
    await flushUi()
    expect(page.querySelector('[role="status"]')?.textContent).toMatch(/已复制/)
    expect(page.textContent).not.toContain(generated)
    copy.mockResolvedValue(true)
    generate.click()
    await flushUi()
    const replacement = password!.value
    expect(replacement).not.toBe(generated)
    expect(validatePassword(replacement).valid).toBe(true)
    expect(confirmation!.value).toBe(replacement)
    expect(copy).toHaveBeenLastCalledWith(replacement)
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    page.querySelector<HTMLButtonElement>('button[type="submit"]')!.click()
    await flushUi()
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/auth/password/change', expect.objectContaining({
      body: JSON.stringify({ password: replacement }),
    }))
  })

  it('keeps a masked password available for manual selection if clipboard copying fails', async () => {
    const copy = vi.spyOn(clipboard, 'copyText').mockResolvedValue(false)
    const page = await mountPage()
    page.querySelector<HTMLButtonElement>('[data-testid="generate-password"]')!.click()
    await flushUi()
    const password = page.querySelector<HTMLInputElement>('#force-password-new')!
    const generated = password.value
    expect(copy).toHaveBeenCalledWith(generated)
    expect(password.type).toBe('password')
    expect(page.querySelector('[role="status"]')?.textContent).toMatch(/手动复制/)
    page.querySelector<HTMLButtonElement>('[data-testid="select-password"]')!.click()
    await flushUi()
    expect(document.activeElement).toBe(password)
    expect(password.type).toBe('text')
    expect(password.value).toBe(generated)
    expect([password.selectionStart, password.selectionEnd]).toEqual([0, generated.length])
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    password.value = 'TypedManually9'
    password.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi()
    expect(page.querySelector('[data-testid="select-password"]')).toBeNull()
    expect(page.querySelector('[role="status"]')?.textContent ?? '').not.toMatch(/手动复制/)
  })

  it('discards candidates missing characters or containing weak fragments anywhere in the password', () => {
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const weakFragments = ['PaSsWoRd', '123456', 'qWeRtY', 'aBc123', 'LeTmEiN', 'AdMiN']
    const candidates = [
      'Aa', 'a9', 'A9',
      ...weakFragments.map(fragment => `Zy9${fragment}`),
      'SafeValue5',
    ]
    const random = vi.spyOn(globalThis.crypto, 'getRandomValues')
    for (const candidate of candidates) {
      random.mockImplementationOnce(buffer => {
        const bytes = buffer as Uint8Array
        const padded = candidate.padEnd(bytes.length, candidate[0]!)
        bytes.set(Array.from(padded, char => alphabet.indexOf(char)))
        return buffer
      })
    }
    const generated = generatePassword()
    expect(random).toHaveBeenCalledTimes(candidates.length)
    expect(validatePassword(generated)).toEqual({ valid: true, reasons: [], errors: [] })
  })

  it('ignores a late copy result after the user edits the generated password', async () => {
    let finishCopy!: (copied: boolean) => void
    vi.spyOn(clipboard, 'copyText').mockImplementation(() => new Promise((resolve) => { finishCopy = resolve }))
    const page = await mountPage()
    page.querySelector<HTMLButtonElement>('[data-testid="generate-password"]')!.click()
    await flushUi()
    const password = page.querySelector<HTMLInputElement>('#force-password-new')!
    password.value = 'TypedManually9'
    password.dispatchEvent(new Event('input', { bubbles: true }))
    finishCopy(true)
    await flushUi()
    expect(page.querySelector('[role="status"]')?.textContent ?? '').not.toMatch(/已复制/)
    expect(password.value).toBe('TypedManually9')
    expect(mocks.apiFetch).not.toHaveBeenCalled()
  })

  it('preserves manual entry when secure random generation is unavailable', async () => {
    vi.spyOn(globalThis.crypto, 'getRandomValues').mockImplementation(() => { throw new Error('Unavailable') })
    const copy = vi.spyOn(clipboard, 'copyText')
    const page = await mountPage()
    for (const field of page.querySelectorAll<HTMLInputElement>('input')) {
      field.value = 'TypedManually9'
      field.dispatchEvent(new Event('input', { bubbles: true }))
    }
    page.querySelector<HTMLButtonElement>('[data-testid="generate-password"]')!.click()
    await flushUi()
    expect(copy).not.toHaveBeenCalled()
    expect(page.querySelector('[role="status"]')?.textContent).toContain('手动填写')
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(Array.from(page.querySelectorAll<HTMLInputElement>('input'), field => field.value)).toEqual(['TypedManually9', 'TypedManually9'])
    page.querySelector<HTMLButtonElement>('button[type="submit"]')!.click()
    await flushUi()
    expect(mocks.apiFetch).toHaveBeenCalledWith('/api/auth/password/change', expect.objectContaining({
      body: JSON.stringify({ password: 'TypedManually9' }),
    }))
  })

  it('changes the password and redirects back to the resolved home path', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)

    app = createApp(ForcePasswordChangeViewComponent)
    app.mount(container)
    await flushUi(6)

    const inputs = Array.from(container.querySelectorAll('input[type="password"]')) as HTMLInputElement[]
    expect(inputs).toHaveLength(2)

    inputs[0]!.value = 'WelcomePass9A'
    inputs[0]!.dispatchEvent(new Event('input', { bubbles: true }))
    inputs[1]!.value = 'WelcomePass9A'
    inputs[1]!.dispatchEvent(new Event('input', { bubbles: true }))
    await flushUi(2)

    const submitButton = container.querySelector('button[type="submit"]') as HTMLButtonElement | null
    submitButton?.click()
    await flushUi(8)

    expect(mocks.apiFetch).toHaveBeenCalledWith(
      '/api/auth/password/change',
      expect.objectContaining({
        method: 'POST',
        suppressUnauthorizedRedirect: true,
        body: JSON.stringify({ password: 'WelcomePass9A' }),
      }),
    )
    expect(window.localStorage.getItem('auth_token')).toBe('fresh-token')
    expect(mocks.loadProductFeatures).toHaveBeenCalledWith(true, { skipSessionProbe: true })
    expect(mocks.routerReplace).toHaveBeenCalledWith('/attendance')
  })

  it('shows the full password requirements before submission', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)

    app = createApp(ForcePasswordChangeViewComponent)
    app.mount(container)
    await flushUi(6)

    const requirements = container.querySelector('[data-testid="password-requirements"]')
    expect(requirements?.textContent).toContain('密码要求')
    expect(requirements?.textContent).toContain('8-128 位字符')
    expect(requirements?.textContent).toContain('至少包含 1 个小写字母')
    expect(requirements?.textContent).toContain('至少包含 1 个大写字母')
    expect(requirements?.textContent).toContain('至少包含 1 个数字')
    expect(requirements?.textContent).toContain('常见弱口令片段')
  })

  it('allows signing out from the forced password change page', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)

    app = createApp(ForcePasswordChangeViewComponent)
    app.mount(container)
    await flushUi(6)

    const logoutButton = container.querySelector('.force-password-logout') as HTMLButtonElement | null
    expect(logoutButton?.textContent).toContain('退出登录')

    logoutButton?.click()
    logoutButton?.click()
    await flushUi(8)

    expect(mocks.apiFetch).toHaveBeenCalledWith(
      '/api/auth/logout',
      expect.objectContaining({
        method: 'POST',
        headers: { Authorization: 'Bearer forced-token' },
        suppressUnauthorizedRedirect: true,
      }),
    )
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    expect(window.localStorage.getItem('auth_token')).toBeNull()
    expect(mocks.clearStoredAuthState).toHaveBeenCalled()
    expect(mocks.routerReplace).toHaveBeenCalledWith('/login')
    expect(window.sessionStorage.getItem('metasheet_logout_unconfirmed')).toBeNull()
    expect(window.sessionStorage.getItem('metasheet_explicit_logout')).toBe('1')
  })

  it('clears the session before the server answers', async () => {
    window.localStorage.setItem('auth_token', 'forced-token')
    const page = await mountPage()
    mocks.apiFetch.mockReset()
    let answer!: (response: { ok: boolean; status: number }) => void
    mocks.apiFetch.mockImplementation(() => new Promise((resolve) => { answer = resolve }))

    page.querySelector<HTMLButtonElement>('.force-password-logout')!.click()
    await flushUi(8)
    expect(window.localStorage.getItem('auth_token')).toBeNull()
    expect(mocks.routerReplace).not.toHaveBeenCalled()

    answer({ ok: true, status: 200 })
    await flushUi(8)
    expect(window.sessionStorage.getItem('metasheet_logout_unconfirmed')).toBeNull()
    expect(mocks.routerReplace).toHaveBeenCalledWith('/login')
  })

  it.each([
    ['network', true],
    [500, true],
    [401, false],
  ] as const)('clears the session and redirects after %s', async (outcome, noticeExpected) => {
    if (outcome === 'network') {
      mocks.apiFetch.mockRejectedValue(new TypeError('offline'))
    } else {
      mocks.apiFetch.mockResolvedValue({ ok: false, status: outcome })
    }
    const page = await mountPage()

    page.querySelector<HTMLButtonElement>('.force-password-logout')!.click()
    await flushUi(8)

    expect(window.localStorage.getItem('auth_token')).toBeNull()
    expect(mocks.clearStoredAuthState).toHaveBeenCalled()
    expect(mocks.routerReplace).toHaveBeenCalledWith('/login')
    expect(window.sessionStorage.getItem('metasheet_logout_unconfirmed')).toBe(noticeExpected ? '1' : null)
  })
})

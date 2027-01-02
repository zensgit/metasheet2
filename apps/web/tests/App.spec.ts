import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App as VueApp, type Component } from 'vue'
import App from '../src/App.vue'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { useAuth } from '../src/composables/useAuth'
import { setMultitableApiErrorLocaleResolver } from '../src/multitable/api/client'
import { truncateAccountIdentity } from '../src/utils/accountIdentityDisplay'

function fakeJwt(payload: Record<string, unknown>): string {
  const base64url = (input: string): string =>
    Buffer.from(input, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
  const header = base64url(JSON.stringify({ alg: 'none', typ: 'JWT' }))
  const body = base64url(JSON.stringify(payload))
  return `${header}.${body}.signature`
}

const mocks = vi.hoisted(() => ({
  route: {
    name: '',
    path: '/login',
    fullPath: '/login',
    meta: {
      hideNavbar: true,
      requiresGuest: true,
    } as Record<string, unknown>,
  },
  loadProductFeatures: vi.fn().mockResolvedValue(undefined),
  fetchPlugins: vi.fn().mockResolvedValue(undefined),
  getApiBase: vi.fn(() => 'https://api.example.com'),
  clearStoredAuthState: vi.fn(),
  // Brand-link cases: the top-left brand must follow resolveHomePath(), so the mock exposes the
  // focus flags and the resolver as configurable state instead of constants.
  focus: { attendance: false, plm: false },
  resolveHomePath: vi.fn(() => '/home'),
}))

vi.mock('vue-router', () => ({
  useRoute: () => mocks.route,
}))

vi.mock('../src/composables/usePlugins', () => ({
  usePlugins: () => ({
    navItems: ref([]),
    fetchPlugins: mocks.fetchPlugins,
  }),
}))

vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({
    loadProductFeatures: mocks.loadProductFeatures,
    isAttendanceFocused: () => mocks.focus.attendance,
    isPlmWorkbenchFocused: () => mocks.focus.plm,
    hasFeature: () => false,
    resolveHomePath: mocks.resolveHomePath,
  }),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref('zh-CN'),
    isZh: ref(true),
    setLocale: vi.fn(),
  }),
}))

vi.mock('../src/utils/api', async () => {
  const actual = await vi.importActual<typeof import('../src/utils/api')>('../src/utils/api')
  return {
    ...actual,
    clearStoredAuthState: mocks.clearStoredAuthState,
    getApiBase: mocks.getApiBase,
  }
})

async function flushUi(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('App guest bootstrap', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null
  const originalFetch = globalThis.fetch
  const originalLocation = window.location

  beforeEach(() => {
    mocks.route.name = ''
    mocks.route.path = '/login'
    mocks.route.fullPath = '/login'
    mocks.route.meta = {
      hideNavbar: true,
      requiresGuest: true,
    }
    mocks.loadProductFeatures.mockResolvedValue(undefined)
    mocks.fetchPlugins.mockResolvedValue(undefined)
    mocks.getApiBase.mockReturnValue('https://api.example.com')
    mocks.clearStoredAuthState.mockImplementation(() => {
      for (const key of [
        'auth_token',
        'jwt',
        'devToken',
        'tenantId',
        'workspaceId',
        'metasheet_features',
        'metasheet_product_mode',
        'user_permissions',
        'user_roles',
      ]) {
        window.localStorage.removeItem(key)
      }
    })
    window.localStorage.clear()
    window.sessionStorage.clear()
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as typeof fetch
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      writable: true,
      configurable: true,
    })
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    setMultitableApiErrorLocaleResolver(undefined)
    globalThis.fetch = originalFetch
    Object.defineProperty(window, 'location', {
      value: originalLocation,
      writable: true,
      configurable: true,
    })
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  function mountApprovalEditor() {
    mocks.route.name = 'approval-create'
    mocks.route.fullPath = mocks.route.path = '/approvals/new/a'
    mocks.route.meta = {}
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(App as Component)
    app.component('router-view', { render: () => h('input') })
    app.component('router-link', { render: () => h('a') })
    return { vm: app.mount(container), container }
  }

  it('discards the approval date draft when the template changes, preserving it for the same template', async () => {
    const { vm, container } = mountApprovalEditor()
    const input = container.querySelector<HTMLInputElement>('main input')!
    input.value = '2027-02-29'

    mocks.route.fullPath += '?tab=details'
    vm.$forceUpdate()
    await nextTick()
    expect(container.querySelector('main input')).toBe(input)
    expect(input.value).toBe('2027-02-29')

    mocks.route.fullPath = mocks.route.path = '/approvals/new/b'
    vm.$forceUpdate()
    await nextTick()
    expect(container.querySelector<HTMLInputElement>('main input')?.value).toBe('')
  })

  it('rebuilds the approval draft on account or organization change and keeps it on a same-session permission refresh', async () => {
    const auth = useAuth()
    auth.setToken(fakeJwt({ sub: 'user-a', tenantId: 'org-a' }))
    const { container } = mountApprovalEditor()
    await flushUi()
    const input = container.querySelector<HTMLInputElement>('main input')!
    input.value = '2026-12-25'

    window.localStorage.setItem('user_permissions', JSON.stringify(['approvals:write']))
    window.dispatchEvent(new StorageEvent('storage', {
      key: 'user_permissions',
      newValue: window.localStorage.getItem('user_permissions'),
    }))
    notifyAuthPrincipalChange()
    await flushUi()
    expect(container.querySelector('main input')).toBe(input)
    expect(input.value).toBe('2026-12-25')

    // The same person signs in again in another tab, then here.
    const again = fakeJwt({ sub: 'user-a', tenantId: 'org-a', iat: 2 })
    window.localStorage.setItem('auth_token', again)
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token', newValue: again }))
    await flushUi()
    auth.setToken(fakeJwt({ sub: 'user-a', tenantId: 'org-a', iat: 3 }))
    await flushUi()
    expect(container.querySelector('main input')).toBe(input)
    expect(input.value).toBe('2026-12-25')

    auth.setToken(fakeJwt({ sub: 'user-b', tenantId: 'org-a' }))
    await flushUi()
    const afterAccount = container.querySelector<HTMLInputElement>('main input')
    expect(afterAccount).toBeTruthy()
    expect(afterAccount).not.toBe(input)
    expect(afterAccount!.value).toBe('')

    afterAccount!.value = '2026-12-26'
    auth.setToken(fakeJwt({ sub: 'user-b', tenantId: 'org-b' }))
    await flushUi()
    const afterOrg = container.querySelector<HTMLInputElement>('main input')
    expect(afterOrg).not.toBe(afterAccount)
    expect(afterOrg!.value).toBe('')

    afterOrg!.value = '2026-12-27'
    const nextToken = fakeJwt({ sub: 'user-c', tenantId: 'org-b' })
    window.localStorage.setItem('auth_token', nextToken)
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token', newValue: nextToken }))
    await flushUi()
    expect(container.querySelector<HTMLInputElement>('main input')?.value).toBe('')
  })

  it('skips session probing and plugin fetches on guest routes', async () => {
    container = document.createElement('div')
    document.body.appendChild(container)

    app = createApp(App as Component)
    app.component('router-view', { render: () => h('div') })
    app.component('router-link', {
      props: ['to'],
      render() {
        return h('a', { href: this.$props.to }, this.$slots.default ? this.$slots.default() : [])
      },
    })

    app.mount(container)
    await flushUi()

    expect(mocks.loadProductFeatures).toHaveBeenCalledTimes(1)
    expect(mocks.loadProductFeatures).toHaveBeenCalledWith(false, { skipSessionProbe: true })
    expect(mocks.fetchPlugins).not.toHaveBeenCalled()
  })

  it.each(['completed', 'rejected', 'stalled'])('hides the active route and bounds the logout wait (%s)', async outcome => {
    const assign = vi.fn()
    Object.defineProperty(window, 'location', {
      value: { ...originalLocation, assign },
      configurable: true,
    })
    useAuth().setToken('session-token')
    const { container } = mountApprovalEditor()
    await flushUi()
    const signOut = Array.from(container.querySelectorAll('button')).find(button => button.textContent?.includes('退出登录'))!
    expect(container.querySelector('main input')).not.toBeNull()

    let finish!: () => void
    const pending = new Promise<Response>((resolve, reject) => {
      finish = () => outcome === 'rejected' ? reject(new TypeError('Load failed')) : resolve(new Response())
    })
    vi.mocked(globalThis.fetch).mockClear().mockReturnValueOnce(pending)
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      signOut.click()
      signOut.click()
      await flushUi()
      expect(assign).not.toHaveBeenCalled()
      expect(localStorage.getItem('auth_token')).toBeNull()
      expect(window.sessionStorage.getItem('metasheet_explicit_logout')).toBe('1')
      expect(container.querySelector('main input, .app-nav')).toBeNull()
      expect(container.querySelector('[role="status"]')?.textContent).toContain('正在退出登录')
      expect(globalThis.fetch).toHaveBeenCalledTimes(1)
      expect(vi.mocked(globalThis.fetch).mock.calls[0][0]).toBe('https://api.example.com/api/auth/logout')
      if (outcome === 'stalled') {
        await vi.advanceTimersByTimeAsync(2999)
        expect(assign).not.toHaveBeenCalled()
        await vi.advanceTimersByTimeAsync(1)
      } else {
        finish()
        await flushUi()
      }
      expect(assign).toHaveBeenCalledWith('/login')
      expect(window.sessionStorage.getItem('metasheet_logout_unconfirmed')).toBe(outcome === 'completed' ? null : '1')
      // A blocked navigation must allow a retry without remounting the old account.
      expect(container.querySelector('main input, .app-nav')).toBeNull()
      expect(container.querySelector('main a')?.getAttribute('href')).toBe('/login')
      if (outcome === 'stalled') finish()
      await vi.advanceTimersByTimeAsync(2000)
      expect(assign).toHaveBeenCalledTimes(1)
      expect(globalThis.fetch).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('clears local auth state and redirects after sign out', async () => {
    const assign = vi.fn()
    Object.defineProperty(window, 'location', {
      value: {
        ...originalLocation,
        assign,
        href: 'https://app.example.com/attendance?tab=admin',
        origin: 'https://app.example.com',
        pathname: '/attendance',
        search: '?tab=admin',
        hash: '',
      },
      writable: true,
      configurable: true,
    })

    mocks.route.path = '/attendance'
    mocks.route.fullPath = '/attendance?tab=admin'
    mocks.route.meta = {}
    window.localStorage.setItem('auth_token', 'session-token')
    window.localStorage.setItem('jwt', 'session-token')
    window.localStorage.setItem('devToken', 'dev-token')
    window.localStorage.setItem('metasheet_features', '{"attendance":true}')
    window.localStorage.setItem('metasheet_product_mode', 'attendance')
    window.localStorage.setItem('user_permissions', '["attendance:admin"]')
    window.localStorage.setItem('user_roles', '["admin"]')
    // Every request the shell makes, with the token visible AT THE MOMENT it was issued. The
    // previous form recorded only the token, so it doubled as an incidental "exactly one request"
    // guard; recording the URL keeps that guard (the enumeration below is exhaustive) while letting
    // the assertion say what it is actually about — that the logout POST is issued AFTER local
    // state is cleared.
    const fetchLog: Array<{ url: string; authToken: string | null }> = []
    vi.mocked(globalThis.fetch).mockImplementation(async (input: RequestInfo | URL) => {
      fetchLog.push({ url: String(input), authToken: window.localStorage.getItem('auth_token') })
      return new Response('{}', { status: 200 })
    })

    container = document.createElement('div')
    document.body.appendChild(container)

    app = createApp(App as Component)
    app.component('router-view', { render: () => h('div') })
    app.component('router-link', {
      props: ['to'],
      render() {
        return h('a', { href: this.$props.to }, this.$slots.default ? this.$slots.default() : [])
      },
    })

    app.mount(container)
    await flushUi()

    const signOutButton = Array.from(container.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('退出登录')) as HTMLButtonElement | undefined
    expect(signOutButton).toBeTruthy()

    signOutButton?.click()
    await flushUi()

    expect(globalThis.fetch).toHaveBeenCalledWith('https://api.example.com/api/auth/logout', {
      method: 'POST',
      keepalive: true,
      headers: {
        Authorization: 'Bearer session-token',
      },
    })
    expect(mocks.clearStoredAuthState).toHaveBeenCalledTimes(1)
    // Check every request and the session in storage at the moment it was issued.
    // B-2 (todo-center-design-lock v2.14 §4) added `GET /api/todo/count`: `ApprovalTodoBadge`
    // reads the todo-center aggregate on mount (`todo/api.ts` has no dev/test mock, so it fires
    // for real here). Task-feature M2's `GET /api/tasks/pending-count` (the tasks nav badge) is
    // ABSENT here on purpose: this mock store reports every product feature off, and with the tasks
    // feature off (TASKS_ENABLED not exactly 'true' on the server) the shell must not render the
    // tasks entry or poll its badge — even for this administrator.
    // The admin 批量转交 entry is also absent: this mount does not run the router capability
    // refresh, and a token role is not platform-admin authority, so the shell does not issue
    // GET /api/approvals/admin/capability. A stray request added later still reddens this line.
    // The organization picker reads its list on signed-in mount, before sign-out clears storage.
    expect(fetchLog.map(({ url, authToken }) => [new URL(url).pathname, authToken])).toEqual([
      ['/api/todo/count', 'session-token'],
      ['/api/org-profiles/mine', 'session-token'],
      ['/api/auth/logout', null],
    ])
    for (const key of [
      'auth_token',
      'jwt',
      'devToken',
      'metasheet_features',
      'metasheet_product_mode',
      'user_permissions',
      'user_roles',
    ]) {
      expect(window.localStorage.getItem(key)).toBeNull()
    }
    expect(assign).toHaveBeenCalledWith('/login')
    expect(window.sessionStorage.getItem('metasheet_logout_unconfirmed')).toBeNull()
    expect(window.sessionStorage.getItem('metasheet_explicit_logout')).toBe('1')
  })

  it('sends one request and redirects with a notice marker after a three-second timeout', async () => {
    const assign = vi.fn()
    Object.defineProperty(window, 'location', {
      value: {
        ...originalLocation,
        assign,
        href: 'https://app.example.com/attendance',
        origin: 'https://app.example.com',
        pathname: '/attendance',
        search: '',
        hash: '',
      },
      writable: true,
      configurable: true,
    })
    window.localStorage.setItem('auth_token', 'session-token')
    vi.mocked(globalThis.fetch).mockImplementation((input: RequestInfo | URL) => {
      if (String(input).endsWith('/api/auth/logout')) return new Promise<Response>(() => {})
      return Promise.resolve(new Response('{}', { status: 200 }))
    })
    const { container: mounted } = mountApprovalEditor()
    await flushUi()
    vi.useFakeTimers()

    const signOutButton = Array.from(mounted.querySelectorAll('button'))
      .find((button) => button.textContent?.includes('退出登录'))!
    signOutButton.click()
    signOutButton.click()
    await flushUi()

    expect(window.localStorage.getItem('auth_token')).toBeNull()
    expect(mocks.clearStoredAuthState).toHaveBeenCalledTimes(1)
    expect(vi.mocked(globalThis.fetch).mock.calls.filter(([input]) => (
      String(input).endsWith('/api/auth/logout')
    ))).toHaveLength(1)
    expect(assign).not.toHaveBeenCalled()

    expect(window.sessionStorage.getItem('metasheet_logout_unconfirmed')).toBe('1')
    expect(window.sessionStorage.getItem('metasheet_explicit_logout')).toBe('1')

    await vi.advanceTimersByTimeAsync(2999)
    expect(assign).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    await flushUi()

    expect(window.sessionStorage.getItem('metasheet_logout_unconfirmed')).toBe('1')
    expect(assign).toHaveBeenCalledWith('/login')
    expect(signOutButton.disabled).toBe(false)
  })
})

describe('App top-bar account identity display', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    mocks.route.path = '/attendance'
    mocks.route.fullPath = '/attendance'
    mocks.route.meta = {}
    mocks.loadProductFeatures.mockResolvedValue(undefined)
    mocks.fetchPlugins.mockResolvedValue(undefined)
    mocks.getApiBase.mockReturnValue('https://api.example.com')
    window.localStorage.clear()
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as typeof fetch
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    setMultitableApiErrorLocaleResolver(undefined)
    window.localStorage.clear()
    vi.clearAllMocks()
  })

  async function mountApp(): Promise<HTMLDivElement> {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(App as Component)
    app.component('router-view', { render: () => h('div') })
    app.component('router-link', {
      props: ['to'],
      render() {
        return h('a', { href: this.$props.to }, this.$slots.default ? this.$slots.default() : [])
      },
    })
    app.mount(container)
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve()
      await nextTick()
    }
    return container
  }

  it('reveals the directory search only when the landscape keyboard covers it', async () => {
    const viewport = Object.assign(new EventTarget(), { height: 156, offsetTop: 12, scale: 1 })
    let landscape = true
    vi.stubGlobal('visualViewport', viewport)
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: landscape && query.includes('landscape') && query.includes('coarse'),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    }))
    try {
      const el = await mountApp()
      const main = el.querySelector<HTMLElement>('.app-main')!
      main.innerHTML = '<main class="directory"><form class="filters"><label><input type="search"></label><button>查询</button></form></main><dialog open><input type="search"></dialog>'
      const search = main.querySelector<HTMLInputElement>('.filters input')!
      const directory = main.querySelector<HTMLElement>('main.directory')!
      // Emulate a short list with no scroll range until the page adds space.
      const unused = 47
      let top = 0
      vi.spyOn(directory, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 89 - top, 808, 295 - unused))
      Object.defineProperty(main, 'scrollTop', {
        get: () => top,
        set: (value: number) => { top = Math.min(value, Math.max(0, (parseFloat(directory.style.marginBottom) || 0) - unused)) },
      })
      const frame = () => new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
      const resize = async () => {
        viewport.dispatchEvent(new Event('resize'))
        await frame()
      }
      vi.spyOn(main, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 89, 808, 295))
      vi.spyOn(search, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 216 - main.scrollTop, 220, 40))
      search.focus()
      await resize()
      expect(search.getBoundingClientRect().bottom).toBeLessThanOrEqual(168)
      expect(search.getBoundingClientRect().top).toBeGreaterThanOrEqual(89)
      const scroll = main.scrollTop
      await resize()
      expect(main.scrollTop).toBe(scroll)
      expect(directory.style.marginBottom).toBe('141px')
      expect(main.style.paddingBottom).toBe('')
      viewport.height = window.innerHeight
      viewport.offsetTop = 0
      await resize()
      expect(directory.style.marginBottom).toBe('')
      main.scrollTop = 0
      viewport.height = 156
      viewport.scale = 2
      await resize()
      expect(main.scrollTop).toBe(0)
      viewport.scale = 1
      landscape = false
      await resize()
      expect(main.scrollTop).toBe(0)
      landscape = true
      await resize()
      expect(main.scrollTop).toBe(106)
      // Clearing on blur can move the button between pointer down and click.
      main.querySelector('button')!.focus()
      expect(directory.style.marginBottom).toBe('153px')
      await frame()
      expect(directory.style.marginBottom).toBe('')
      search.focus()
      await frame()
      main.querySelector<HTMLInputElement>('dialog input')!.focus()
      await frame()
      expect(directory.style.marginBottom).toBe('')
      main.scrollTop = 0
      await resize()
      expect(main.scrollTop).toBe(0)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('exposes both navigation regions and returns focus when the mobile menu closes', async () => {
    mocks.route.meta = { titleZh: '角色管理' }
    const el = await mountApp()
    const toggle = el.querySelector<HTMLButtonElement>('.app-nav button[aria-controls="nav-links nav-actions"]')!
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    expect(el.querySelector('.nav-brand')?.textContent).toContain('角色管理')
    expect(el.querySelector('#nav-links')).toBe(el.querySelector('.nav-links'))
    expect(el.querySelector('#nav-actions')).toBe(el.querySelector('.nav-actions'))
    toggle.click()
    await nextTick()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(toggle)
    const link = el.querySelector<HTMLElement>('.brand-link')!
    link.focus()
    link.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await nextTick()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(document.activeElement).toBe(toggle)
  })

  it('carries the FULL account name on title and keeps the distinguishing tail visible for the real staging-trial shape', async () => {
    // The exact production shape (GATE-5047 P1) — 43 chars, 20-char shared domain — not a
    // simplified stand-in. See accountIdentityDisplay.spec.ts for the full contract.
    const longEmail = 'synth-w4w7-853b767f-u01@w4w7-soak.synthetic'
    const token = fakeJwt({ email: longEmail })
    window.localStorage.setItem('auth_token', token)
    window.localStorage.setItem('jwt', token)

    const el = await mountApp()
    const navUser = el.querySelector('.nav-user') as HTMLElement | null
    expect(navUser).toBeTruthy()

    // Full value must be recoverable regardless of visible truncation.
    expect(navUser?.getAttribute('title')).toBe(longEmail)

    // The visible text must retain the distinguishing suffix. This is an exact literal
    // (not just endsWith/derived-from-the-function) so the assertion still discriminates
    // if the wiring stops calling truncateAccountIdentity at all; the truncation shape
    // itself is that function's own contract, covered exhaustively in
    // tests/accountIdentityDisplay.spec.ts.
    expect(navUser?.textContent).toBe('…853b767f-u01')
    expect(navUser?.textContent).toBe(truncateAccountIdentity(longEmail))
    expect(navUser?.textContent).not.toBe(longEmail)
    expect(navUser?.textContent?.endsWith('853b767f-u01')).toBe(true)
  })

  it('two real staging-trial accounts sharing the same org+domain render DISTINCT top-bar text', async () => {
    const accountA = 'synth-w4w7-853b767f-u01@w4w7-soak.synthetic'
    const accountB = 'synth-w4w7-853b767f-u02@w4w7-soak.synthetic'

    window.localStorage.setItem('auth_token', fakeJwt({ email: accountA }))
    window.localStorage.setItem('jwt', fakeJwt({ email: accountA }))
    const elA = await mountApp()
    const textA = (elA.querySelector('.nav-user') as HTMLElement | null)?.textContent
    elA.remove()
    if (app) app.unmount()
    app = null

    window.localStorage.setItem('auth_token', fakeJwt({ email: accountB }))
    window.localStorage.setItem('jwt', fakeJwt({ email: accountB }))
    const elB = await mountApp()
    const textB = (elB.querySelector('.nav-user') as HTMLElement | null)?.textContent

    expect(textA).toBe('…853b767f-u01')
    expect(textB).toBe('…853b767f-u02')
    expect(textA).not.toBe(textB)
  })

  it('renders a short account name unchanged, with title still present', async () => {
    const shortEmail = 'a@b.io'
    const token = fakeJwt({ email: shortEmail })
    window.localStorage.setItem('auth_token', token)
    window.localStorage.setItem('jwt', token)

    const el = await mountApp()
    const navUser = el.querySelector('.nav-user') as HTMLElement | null
    expect(navUser?.getAttribute('title')).toBe(shortEmail)
    expect(navUser?.textContent).toBe(shortEmail)
  })

  it('renders nothing when there is no account email (no title, no element)', async () => {
    const token = fakeJwt({}) // no email claim
    window.localStorage.setItem('auth_token', token)
    window.localStorage.setItem('jwt', token)

    const el = await mountApp()
    expect(el.querySelector('.nav-user')).toBeNull()
  })

  // Account menu (2026-12-05): the trigger shows the person's NAME. These go through the real
  // `useAuth`, so they cover the whole path: session payload -> access snapshot -> shell.
  it('shows the display name of the signed-in session instead of the e-mail', async () => {
    const email = 'user@example.test'
    const auth = useAuth()
    auth.setToken(fakeJwt({ userId: 'u-001', email }))
    auth.primeSession({ success: true, data: { user: { id: 'u-001', email, name: '示例用户' }, features: {} } })

    const el = await mountApp()
    const navUser = el.querySelector('.nav-user') as HTMLElement | null

    expect(navUser?.textContent).toBe('示例用户')
    expect(navUser?.getAttribute('title')).toBe(`示例用户 (${email})`)
    // The address is still there to be read, as the secondary line inside the account menu.
    expect(el.querySelector('.nav-account__name')?.textContent).toBe('示例用户')
    expect(el.querySelector('.nav-account__email')?.textContent).toBe(email)
  })

  it('shows the e-mail, not the previous person\'s name, once the token in storage is someone else\'s', async () => {
    const auth = useAuth()
    auth.setToken(fakeJwt({ userId: 'u-001', email: 'user.a@example.test' }))
    auth.primeSession({ success: true, data: { user: { id: 'u-001', name: '示例用户甲' }, features: {} } })
    // Another tab signed in as someone else; this tab has not loaded that session.
    const other = fakeJwt({ userId: 'u-002', email: 'user.b@example.test' })
    window.localStorage.setItem('auth_token', other)
    window.localStorage.setItem('jwt', other)

    const el = await mountApp()
    const navUser = el.querySelector('.nav-user') as HTMLElement | null

    expect(navUser?.textContent).toBe('user.b@example.test')
    expect(navUser?.getAttribute('title')).toBe('user.b@example.test')
    expect(el.querySelector('nav')?.textContent).not.toContain('示例用户甲')
  })
})

describe('App top-bar brand link (owner request 2026-09-14: brand goes back to the landing page)', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    mocks.route.path = '/multitable'
    mocks.route.fullPath = '/multitable'
    mocks.route.meta = {}
    mocks.focus.attendance = false
    mocks.focus.plm = false
    mocks.resolveHomePath.mockReturnValue('/home')
    mocks.loadProductFeatures.mockResolvedValue(undefined)
    mocks.fetchPlugins.mockResolvedValue(undefined)
    mocks.getApiBase.mockReturnValue('https://api.example.com')
    window.localStorage.clear()
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as typeof fetch
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    mocks.focus.attendance = false
    mocks.focus.plm = false
    setMultitableApiErrorLocaleResolver(undefined)
    window.localStorage.clear()
    vi.clearAllMocks()
  })

  async function mountApp(): Promise<HTMLDivElement> {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(App as Component)
    app.component('router-view', { render: () => h('div') })
    app.component('router-link', {
      props: ['to'],
      render() {
        return h('a', { href: this.$props.to }, this.$slots.default ? this.$slots.default() : [])
      },
    })
    app.mount(container)
    await flushUi()
    return container
  }

  function brandLink(root: HTMLDivElement): HTMLAnchorElement | null {
    return root.querySelector('[data-testid="nav-brand-link"]') as HTMLAnchorElement | null
  }

  it('renders the brand as a router-link whose target is resolveHomePath() (platform mode: /home)', async () => {
    const root = await mountApp()
    const link = brandLink(root)
    expect(link).not.toBeNull()
    expect(link!.tagName).toBe('A')
    expect(link!.getAttribute('href')).toBe('/home')
    expect(link!.textContent?.trim()).toBe('MetaSheet')
    expect(mocks.resolveHomePath).toHaveBeenCalled()
  })

  it('follows resolveHomePath() in a focused product mode instead of hard-coding /home', async () => {
    mocks.focus.attendance = true
    mocks.resolveHomePath.mockReturnValue('/attendance')
    const root = await mountApp()
    const link = brandLink(root)
    expect(link).not.toBeNull()
    expect(link!.getAttribute('href')).toBe('/attendance')
    // brandText switches to the attendance label in focus mode — the link wraps whatever the brand says.
    expect(link!.textContent?.trim()).not.toBe('')
    expect(link!.textContent?.trim()).not.toBe('MetaSheet')
  })

  it('is absent when the navbar is hidden (guest routes keep no brand link)', async () => {
    mocks.route.path = '/login'
    mocks.route.fullPath = '/login'
    mocks.route.meta = { hideNavbar: true, requiresGuest: true }
    const root = await mountApp()
    expect(brandLink(root)).toBeNull()
  })
})

describe('App primary nav after the 外接数据源 fold (整合切片 2026-09-09)', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    mocks.route.path = '/attendance'
    mocks.route.fullPath = '/attendance'
    mocks.route.meta = {}
    mocks.loadProductFeatures.mockResolvedValue(undefined)
    mocks.fetchPlugins.mockResolvedValue(undefined)
    mocks.getApiBase.mockReturnValue('https://api.example.com')
    window.localStorage.clear()
    globalThis.fetch = vi.fn(async () => new Response('{}', { status: 200 })) as typeof fetch
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    setMultitableApiErrorLocaleResolver(undefined)
    window.localStorage.clear()
    vi.clearAllMocks()
  })

  async function mountApp(): Promise<HTMLDivElement> {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(App as Component)
    app.component('router-view', { render: () => h('div') })
    app.component('router-link', {
      props: ['to'],
      render() {
        return h('a', { href: this.$props.to, class: 'nav-link' }, this.$slots.default ? this.$slots.default() : [])
      },
    })
    app.mount(container)
    for (let i = 0; i < 4; i += 1) {
      await Promise.resolve()
      await nextTick()
    }
    return container
  }

  function navHrefs(el: HTMLElement): string[] {
    return Array.from(el.querySelectorAll('.nav-links a')).map((anchor) => anchor.getAttribute('href') ?? '')
  }

  it('drops the /data-sources entry while keeping the 数据工厂 entry it folded into', async () => {
    // Same principal the retired entry was gated on (integration:write) — so this is not "the
    // link is missing because the gate is closed", it is "the link is gone for the very
    // principal that used to see it, and its destination is still one click away".
    const token = fakeJwt({ email: 'nav-probe@example.test' })
    window.localStorage.setItem('auth_token', token)
    window.localStorage.setItem('jwt', token)
    window.localStorage.setItem('user_permissions', JSON.stringify(['integration:write']))

    const el = await mountApp()
    const hrefs = navHrefs(el)
    expect(hrefs).toContain('/integrations/workbench')
    expect(hrefs).not.toContain('/data-sources')
    expect(el.querySelector('.nav-links a[href="/data-sources"]')).toBeNull()
  })

  it('renders no /data-sources entry for a principal without integration:write either', async () => {
    const token = fakeJwt({ email: 'nav-probe@example.test' })
    window.localStorage.setItem('auth_token', token)
    window.localStorage.setItem('jwt', token)
    window.localStorage.setItem('user_permissions', JSON.stringify([]))

    const el = await mountApp()
    expect(navHrefs(el)).not.toContain('/data-sources')
  })
})

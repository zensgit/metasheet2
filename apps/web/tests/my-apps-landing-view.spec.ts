import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App as VueApp, type Component } from 'vue'

const FAVORITE_BASES_KEY = 'metasheet:multitable:favorite-base-ids:v1'
// The browser-wide list the landing used to read. It is no longer read or written; it is deleted.
const LEGACY_RECENT_BASES_KEY = 'metasheet:multitable:recent-base-opens:v1'
const recentBasesKey = (userId: string): string => `metasheet:multitable:recent-base-opens:v2:user:${encodeURIComponent(userId)}`

const b64url = (value: unknown): string => btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
const fakeJwt = (claims: Record<string, unknown>): string => `${b64url({ alg: 'HS256', typ: 'JWT' })}.${b64url(claims)}.sig`
const USER_A = 'user-a-001'
const USER_B = 'user-b-002'

// The person is whoever's session token is in real browser storage, as in the app.
function signIn(userId: string): void {
  localStorage.setItem('auth_token', fakeJwt({ userId, email: `${userId}@example.test`, exp: 4102444800 }))
}

const mocks = vi.hoisted(() => {
  // A tiny stand-in for the REAL appRoutes.ts meta these two paths carry today (`/p/:plugin/:viewId`
  // has no gate; `/stock-prep` requires `stock-prep:read` — see appRoutes.ts). The component under
  // test only cares about the resolved `meta`, not vue-router's own path-matching, so this fixture
  // keeps the spec a focused unit test of MyAppsLandingView's OWN reachability filter.
  const routeMetaFixture: Record<string, Record<string, unknown>> = {
    '/p/plugin-after-sales/after-sales': { requiresAuth: true },
    '/stock-prep': { requiresAuth: true, permissions: ['stock-prep:read'] },
  }
  return {
    push: vi.fn(),
    resolve: vi.fn((path: string) => ({ path, meta: routeMetaFixture[path] ?? {} })),
    listBases: vi.fn(),
    loadContext: vi.fn(),
    apiGet: vi.fn(),
  }
})

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return {
    ...actual,
    useRouter: () => ({ push: mocks.push, resolve: mocks.resolve }),
  }
})

vi.mock('../src/multitable/api/client', () => ({
  multitableClient: {
    listBases: mocks.listBases,
    loadContext: mocks.loadContext,
  },
}))

vi.mock('../src/utils/api', () => ({
  apiGet: (...args: unknown[]) => mocks.apiGet(...args),
}))

function afterSalesFixture(): Record<string, unknown> {
  return {
    id: 'after-sales',
    pluginId: 'plugin-after-sales',
    pluginName: 'plugin-after-sales',
    pluginStatus: 'active',
    displayName: 'After Sales',
    runtimeModel: 'instance',
    boundedContext: {
      code: 'after-sales',
      description: 'Service tickets, warranty handling, dispatch, and closure feedback.',
    },
    platformDependencies: [],
    navigation: [
      { id: 'after-sales-home', title: 'After Sales', path: '/p/plugin-after-sales/after-sales', location: 'main-nav' },
    ],
    permissions: [],
    featureFlags: [],
    objects: [],
    workflows: [],
    integrations: [],
    entryPath: '/p/plugin-after-sales/after-sales',
    instance: null,
  }
}

function stockPrepFixture(): Record<string, unknown> {
  return {
    id: 'stock-preparation',
    pluginId: 'plugin-integration-core',
    pluginName: 'plugin-integration-core',
    pluginStatus: 'active',
    displayName: 'BOM备料',
    valueStatement: '从 PLM 拉取项目 BOM，逐层展开为备料明细；冲突交人工确认，人工列永不被系统覆盖。',
    runtimeModel: 'direct',
    boundedContext: { code: 'stock-preparation' },
    platformDependencies: [],
    navigation: [
      { id: 'stock-prep-confirmation-queue', title: 'BOM备料', path: '/stock-prep', location: 'main-nav' },
    ],
    permissions: [],
    featureFlags: [],
    objects: [],
    workflows: [],
    integrations: [],
    entryPath: '/stock-prep',
    instance: null,
  }
}

async function flushUi(cycles = 6): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function findButton(container: HTMLElement, text: string, opts: { exact?: boolean } = {}): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button')).find((node) => {
    const content = node.textContent?.trim() ?? ''
    return opts.exact ? content === text : content.includes(text)
  })
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`Button not found: ${text}`)
  }
  return button
}

describe('MyAppsLandingView', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    vi.resetModules()
    localStorage.clear()
    mocks.push.mockReset()
    mocks.listBases.mockReset()
    mocks.loadContext.mockReset()
    mocks.apiGet.mockReset()
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    localStorage.removeItem(FAVORITE_BASES_KEY)
    localStorage.clear()
  })

  async function mountView(): Promise<HTMLDivElement> {
    const View = (await import('../src/views/MyAppsLandingView.vue')).default
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(View as Component)
    app.component('router-link', {
      props: ['to'],
      render() {
        const href = typeof this.$props.to === 'string' ? this.$props.to : JSON.stringify(this.$props.to)
        return h('a', { href, 'data-router-link-to': href }, this.$slots.default ? this.$slots.default() : [])
      },
    })
    app.mount(container)
    await flushUi()
    return container
  }

  it('renders an app card with the manifest value statement and links 进入 to the entry route', async () => {
    mocks.apiGet.mockResolvedValue({ list: [afterSalesFixture()] })
    mocks.listBases.mockResolvedValue({ bases: [] })

    const root = await mountView()

    expect(root.querySelector('a[href="/employee-directory"]')?.textContent).toBe('内部通讯录')
    const card = root.querySelector('[data-testid="my-apps-landing-app-card"]')
    expect(card).not.toBeNull()
    expect(card?.textContent).toContain('After Sales')
    expect(card?.textContent).toContain('Service tickets, warranty handling, dispatch, and closure feedback.')
    const link = card?.querySelector('a[data-router-link-to]')
    expect(link?.getAttribute('href')).toBe('/p/plugin-after-sales/after-sales')
  })

  it.each([null, 'inactive', 'active', 'failed'])('only shows active elearning instances (%s), leaving other apps unchanged', async (status) => {
    const elearning = { ...afterSalesFixture(), id: 'elearning', displayName: 'Cloud classroom', instance: status ? { status } : null }
    mocks.apiGet.mockResolvedValue({ list: [afterSalesFixture(), elearning] })
    mocks.listBases.mockResolvedValue({ bases: [] })
    const root = await mountView()
    expect(root.textContent).toContain('After Sales')
    expect(root.textContent?.includes('Cloud classroom')).toBe(status === 'active')
  })

  it('hides a card whose entry route requires a permission the catalog reader does not hold, without inventing new permission logic', async () => {
    // No `user_permissions` in localStorage -> useAuth().hasPermission('stock-prep:read') is false
    // by the SAME real predicate the router guard itself uses (no permission logic added here).
    mocks.apiGet.mockResolvedValue({ list: [afterSalesFixture(), stockPrepFixture()] })
    mocks.listBases.mockResolvedValue({ bases: [] })

    const root = await mountView()

    const cards = Array.from(root.querySelectorAll('[data-testid="my-apps-landing-app-card"]'))
    expect(cards.map((node) => node.textContent)).toEqual([expect.stringContaining('After Sales')])
    expect(root.textContent).not.toContain('BOM备料')
  })

  it('shows the gated card once the reader holds the permission its entry route requires', async () => {
    localStorage.setItem('user_permissions', JSON.stringify(['stock-prep:read']))
    mocks.apiGet.mockResolvedValue({ list: [stockPrepFixture()] })
    mocks.listBases.mockResolvedValue({ bases: [] })

    const root = await mountView()

    const card = root.querySelector('[data-testid="my-apps-landing-app-card"]')
    expect(card?.textContent).toContain('BOM备料')
    expect(card?.textContent).toContain('从 PLM 拉取项目 BOM')
  })

  it('renders the empty state, not a crash, when the platform apps catalog is empty', async () => {
    mocks.apiGet.mockResolvedValue({ list: [] })
    mocks.listBases.mockResolvedValue({ bases: [] })

    const root = await mountView()

    expect(root.querySelector('[data-testid="my-apps-landing-empty-apps"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="my-apps-landing-app-card"]')).toBeNull()
  })

  it("lists 最近打开的 Base cards from the signed-in person's own recent opens and opens one through multitableClient", async () => {
    signIn(USER_A)
    localStorage.setItem(
      recentBasesKey(USER_A),
      JSON.stringify([{ baseId: 'base_ops', openedAt: '2026-08-30T00:00:00.000Z' }]),
    )
    mocks.apiGet.mockResolvedValue({ list: [] })
    mocks.listBases.mockResolvedValue({ bases: [{ id: 'base_ops', name: 'Ops Base', color: '#0f766e' }] })
    mocks.loadContext.mockResolvedValue({
      base: { id: 'base_ops', name: 'Ops Base' },
      sheet: { id: 'sheet_ops', baseId: 'base_ops', name: 'Orders' },
      sheets: [{ id: 'sheet_ops', baseId: 'base_ops', name: 'Orders' }],
      views: [{ id: 'view_grid', sheetId: 'sheet_ops', name: 'Grid', type: 'grid' }],
      capabilities: {},
    })

    const root = await mountView()

    const card = root.querySelector('[data-testid="my-apps-landing-base-card"]')
    expect(card?.textContent).toContain('Ops Base')
    expect(card?.textContent).toContain('最近打开')

    findButton(root, '打开', { exact: true }).click()
    await flushUi()

    const { AppRouteNames } = await import('../src/router/types')
    expect(mocks.listBases).toHaveBeenCalledWith({ force: true })
    expect(mocks.loadContext).toHaveBeenCalledWith({ baseId: 'base_ops' })
    expect(mocks.push).toHaveBeenCalledWith({
      name: AppRouteNames.MULTITABLE,
      params: { sheetId: 'sheet_ops', viewId: 'view_grid' },
      query: { baseId: 'base_ops' },
    })
  })

  it('renders the empty-bases state when nothing has been opened recently', async () => {
    mocks.apiGet.mockResolvedValue({ list: [] })
    mocks.listBases.mockResolvedValue({ bases: [{ id: 'base_ops', name: 'Ops Base' }] })

    const root = await mountView()

    expect(root.querySelector('[data-testid="my-apps-landing-empty-bases"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="my-apps-landing-base-card"]')).toBeNull()
  })

  describe('最近打开的 Base is one list per person', () => {
    const OPS_CONTEXT = {
      base: { id: 'base_ops', name: 'Ops Base' },
      sheet: { id: 'sheet_ops', baseId: 'base_ops', name: 'Orders' },
      sheets: [{ id: 'sheet_ops', baseId: 'base_ops', name: 'Orders' }],
      views: [{ id: 'view_grid', sheetId: 'sheet_ops', name: 'Grid', type: 'grid' }],
      capabilities: {},
    }

    it("does not show person A's recent bases to person B on the same browser, even for a base B may open", async () => {
      // Person A opens Ops Base (through the same helper every open path uses).
      signIn(USER_A)
      const { rememberRecentBaseOpen } = await import('../src/multitable/utils/base-local-state')
      rememberRecentBaseOpen('base_ops')
      signIn(USER_B)
      mocks.apiGet.mockResolvedValue({ list: [] })
      mocks.listBases.mockResolvedValue({ bases: [{ id: 'base_ops', name: 'Ops Base' }] })

      const root = await mountView()

      expect(root.querySelector('[data-testid="my-apps-landing-empty-bases"]')).not.toBeNull()
      expect(root.querySelector('[data-testid="my-apps-landing-base-card"]')).toBeNull()
    })

    it.each(['this tab', 'another tab'])('replaces the open page’s recent bases after a switch in %s', async (tab) => {
      signIn(USER_A)
      localStorage.setItem(recentBasesKey(USER_A), JSON.stringify([{ baseId: 'base_ops', openedAt: '2026-08-30T00:00:00.000Z' }]))
      localStorage.setItem(recentBasesKey(USER_B), JSON.stringify([{ baseId: 'base_b', openedAt: '2026-08-30T00:00:00.000Z' }]))
      mocks.apiGet.mockResolvedValue({ list: [] })
      mocks.listBases.mockResolvedValue({ bases: [
        { id: 'base_ops', name: 'Ops Base' },
        { id: 'base_b', name: 'Second Base' },
      ] })

      const root = await mountView()
      const cardNames = () => Array.from(root.querySelectorAll('[data-testid="my-apps-landing-base-card"]'), (card) => card.textContent)
      expect(cardNames()).toEqual([expect.stringContaining('Ops Base')])

      if (tab === 'this tab') {
        const { useAuth } = await import('../src/composables/useAuth')
        useAuth().setToken(fakeJwt({ userId: USER_B, exp: 4102444800 }))
      } else {
        signIn(USER_B)
        window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      }
      await flushUi()
      expect(cardNames()).toEqual([expect.stringContaining('Second Base')])
      expect(mocks.listBases).toHaveBeenLastCalledWith({ force: true })
    })

    it('does not record or navigate a base open whose response arrives for a previous account', async () => {
      signIn(USER_A)
      const original = JSON.stringify([{ baseId: 'base_ops', openedAt: '2026-08-30T00:00:00.000Z' }])
      localStorage.setItem(recentBasesKey(USER_A), original)
      mocks.apiGet.mockResolvedValue({ list: [] })
      mocks.listBases.mockResolvedValue({ bases: [{ id: 'base_ops', name: 'Ops Base' }] })
      let release!: (context: typeof OPS_CONTEXT) => void
      mocks.loadContext.mockReturnValue(new Promise<typeof OPS_CONTEXT>((resolve) => { release = resolve }))

      const root = await mountView()
      findButton(root, '打开', { exact: true }).click()
      signIn(USER_B)
      // Let the old reply win the race against the browser's cross-tab storage event.
      release(OPS_CONTEXT)
      await flushUi()
      expect(localStorage.getItem(recentBasesKey(USER_B))).toBeNull()
      expect(localStorage.getItem(recentBasesKey(USER_A))).toBe(original)
      expect(mocks.push).not.toHaveBeenCalled()
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      await flushUi()
      expect(root.querySelector('[data-testid="my-apps-landing-empty-bases"]')).not.toBeNull()
    })

    it('shows person A the bases A opened, through the same helper', async () => {
      signIn(USER_A)
      const { rememberRecentBaseOpen } = await import('../src/multitable/utils/base-local-state')
      rememberRecentBaseOpen('base_ops')
      mocks.apiGet.mockResolvedValue({ list: [] })
      mocks.listBases.mockResolvedValue({ bases: [{ id: 'base_ops', name: 'Ops Base' }] })

      const root = await mountView()

      expect(root.querySelector('[data-testid="my-apps-landing-base-card"]')?.textContent).toContain('Ops Base')
      expect(root.querySelector('[data-testid="my-apps-landing-empty-bases"]')).toBeNull()
    })

    it('shows the empty state when no person is known, whatever is stored', async () => {
      signIn(USER_A)
      const { rememberRecentBaseOpen } = await import('../src/multitable/utils/base-local-state')
      rememberRecentBaseOpen('base_ops')
      localStorage.removeItem('auth_token')
      mocks.apiGet.mockResolvedValue({ list: [] })
      mocks.listBases.mockResolvedValue({ bases: [{ id: 'base_ops', name: 'Ops Base' }] })

      const root = await mountView()

      expect(root.querySelector('[data-testid="my-apps-landing-empty-bases"]')).not.toBeNull()
      expect(root.querySelector('[data-testid="my-apps-landing-base-card"]')).toBeNull()
    })

    it("records an open from the landing in the person's own list only", async () => {
      signIn(USER_A)
      localStorage.setItem(recentBasesKey(USER_A), JSON.stringify([{ baseId: 'base_ops', openedAt: '2026-08-30T00:00:00.000Z' }]))
      mocks.apiGet.mockResolvedValue({ list: [] })
      mocks.listBases.mockResolvedValue({ bases: [{ id: 'base_ops', name: 'Ops Base' }] })
      mocks.loadContext.mockResolvedValue(OPS_CONTEXT)

      const root = await mountView()
      findButton(root, '打开', { exact: true }).click()
      await flushUi()

      const stored = JSON.parse(localStorage.getItem(recentBasesKey(USER_A)) ?? '[]') as Array<Record<string, unknown>>
      expect(stored.map((entry) => entry.baseId)).toEqual(['base_ops'])
      expect(stored[0]?.openedAt).not.toBe('2026-08-30T00:00:00.000Z')
      expect(localStorage.getItem(LEGACY_RECENT_BASES_KEY)).toBeNull()
      expect(localStorage.getItem(recentBasesKey(USER_B))).toBeNull()
    })

    it('deletes the old browser-wide list and does not show its entries', async () => {
      localStorage.setItem(LEGACY_RECENT_BASES_KEY, JSON.stringify([{ baseId: 'base_ops', openedAt: '2026-08-30T00:00:00.000Z' }]))
      signIn(USER_A)
      mocks.apiGet.mockResolvedValue({ list: [] })
      mocks.listBases.mockResolvedValue({ bases: [{ id: 'base_ops', name: 'Ops Base' }] })

      const root = await mountView()

      expect(localStorage.getItem(LEGACY_RECENT_BASES_KEY)).toBeNull()
      expect(localStorage.getItem(recentBasesKey(USER_A))).toBeNull()
      expect(root.querySelector('[data-testid="my-apps-landing-empty-bases"]')).not.toBeNull()
      expect(root.querySelector('[data-testid="my-apps-landing-base-card"]')).toBeNull()
    })
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, type App as VueApp, type Component } from 'vue'
import MultitableHomeView from '../src/views/MultitableHomeView.vue'
import { AppRouteNames } from '../src/router/types'
import { useAuth } from '../src/composables/useAuth'
import { useLocale } from '../src/composables/useLocale'

const mocks = vi.hoisted(() => ({
  push: vi.fn(),
  listBases: vi.fn(),
  listBasesWithCounts: vi.fn(),
  listTemplates: vi.fn(),
  loadContext: vi.fn(),
  createBase: vi.fn(),
  createSheet: vi.fn(),
  installTemplate: vi.fn(),
  renameBase: vi.fn(),
}))

// The browser-wide favorites list this view used to read and write. It is no longer read or written.
const LEGACY_FAVORITE_BASES_KEY = 'metasheet:multitable:favorite-base-ids:v1'
const favoriteBasesKey = (userId: string): string => `metasheet:multitable:favorite-base-ids:v2:user:${encodeURIComponent(userId)}`
// The browser-wide list this view used to read and write. It is no longer read or written.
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
function favoriteBaseKeys(): string[] {
  const keys: string[] = []
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index)
    if (key && key.startsWith('metasheet:multitable:favorite-base-ids')) keys.push(key)
  }
  return keys.sort()
}
function recentBaseKeys(): string[] {
  const keys: string[] = []
  for (let index = 0; index < localStorage.length; index += 1) {
    const key = localStorage.key(index)
    if (key && key.startsWith('metasheet:multitable:recent-base-opens')) keys.push(key)
  }
  return keys.sort()
}
// Rename affordance (feat/multitable-rename): this view has no per-base capability from
// listBases(), so canRenameBase mirrors the server's canManageFields gate via the REAL
// useAuth().hasPermission() (no useAuth mock here — see tests/useAuth.spec.ts for the same
// user_permissions -> hasPermission() wiring this exercises end-to-end).
const USER_PERMISSIONS_KEY = 'user_permissions'

vi.mock('vue-router', async () => {
  const actual = await vi.importActual<typeof import('vue-router')>('vue-router')
  return {
    ...actual,
    useRouter: () => ({
      push: mocks.push,
    }),
  }
})

vi.mock('../src/multitable/api/client', () => ({
  multitableClient: {
    listBases: mocks.listBases,
    listBasesWithCounts: mocks.listBasesWithCounts,
    listTemplates: mocks.listTemplates,
    loadContext: mocks.loadContext,
    createBase: mocks.createBase,
    createSheet: mocks.createSheet,
    installTemplate: mocks.installTemplate,
    renameBase: mocks.renameBase,
  },
}))

async function flushUi(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function findButton(container: HTMLElement, text: string, opts: { exact?: boolean } = {}): HTMLButtonElement {
  const button = Array.from(container.querySelectorAll('button'))
    .find((node) => {
      const content = node.textContent?.trim() ?? ''
      return opts.exact ? content === text : content.includes(text)
    })
  if (!(button instanceof HTMLButtonElement)) {
    throw new Error(`Button not found: ${text}`)
  }
  return button
}

function findCardButton(container: HTMLElement, cardTitle: string, buttonText: string): HTMLButtonElement {
  const card = Array.from(container.querySelectorAll('.multitable-home__card'))
    .find((node) => node.textContent?.includes(cardTitle))
  if (!(card instanceof HTMLElement)) {
    throw new Error(`Card not found: ${cardTitle}`)
  }
  const button = Array.from(card.querySelectorAll('button')).find(node => node.getAttribute('aria-label') === `${buttonText} ${cardTitle}`)
  if (!button) throw new Error(`Missing action: ${buttonText} ${cardTitle}`)
  return button
}

// Main marks a favorited base by its star button (aria-pressed, 「取消收藏 <name>」), not by a 已收藏 text badge.
function favoritedBaseNames(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('.multitable-home__card button[aria-pressed="true"][aria-label^="取消收藏 "]'))
    .map((node) => (node.getAttribute('aria-label') ?? '').slice('取消收藏 '.length))
}

function readBaseCardNames(container: HTMLElement): string[] {
  return Array.from(container.querySelectorAll('.multitable-home__card h3'))
    .map((node) => node.textContent?.trim() ?? '')
}

describe('MultitableHomeView', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  // MetaTemplateCard is now locale-aware (T2 i18n). These specs assert the
  // Chinese product copy, so pin zh-CN before each mount; jsdom's default
  // resolveInitialLocale() would otherwise yield 'en'.
  beforeEach(() => {
    useLocale().setLocale('zh-CN')
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    for (const key of favoriteBaseKeys()) localStorage.removeItem(key)
    for (const key of recentBaseKeys()) localStorage.removeItem(key)
    localStorage.removeItem('auth_token')
    localStorage.removeItem('jwt')
    for (const key of ['layout', 'sort', 'sortField', 'direction', 'templates']) localStorage.removeItem('metasheet:multitable:home:' + key)
    localStorage.removeItem(USER_PERMISSIONS_KEY)
    useLocale().setLocale('en')
    vi.clearAllMocks()
  })

  function mountView() {
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(MultitableHomeView as Component)
    app.component('router-link', {
      props: ['to'],
      render() {
        const href = typeof this.$props.to === 'string' ? this.$props.to : JSON.stringify(this.$props.to)
        return h('a', { href, 'data-router-link-to': href }, this.$slots.default ? this.$slots.default() : [])
      },
    })
    app.mount(container)
    return container
  }

  it('remembers the template disclosure, list layout and natural name ordering', async () => {
    mocks.listBases.mockResolvedValue({ bases: [{ id: 'b', name: '项目10' }, { id: 'a', name: '项目2' }] })
    mocks.listTemplates.mockResolvedValue({ templates: [] })
    let root = mountView()
    await flushUi()
    expect(root.querySelector('[aria-controls="home-templates"]')?.getAttribute('aria-expanded')).toBe('false')
    findButton(root, '模板快速开始').click()
    findButton(root, '列表').click()
    const sort = root.querySelector('select')!
    sort.value = 'name'
    sort.dispatchEvent(new Event('change'))
    await flushUi()
    expect(readBaseCardNames(root)).toEqual(['项目2', '项目10'])
    root.querySelector<HTMLButtonElement>('.multitable-home__direction')!.click()
    await flushUi()
    app!.unmount()
    root.remove()
    root = mountView()
    await flushUi()
    expect(readBaseCardNames(root)).toEqual(['项目10', '项目2'])
    expect(root.querySelector('.multitable-home__grid--list')).not.toBeNull()
    expect(root.querySelector('[aria-controls="home-templates"]')?.getAttribute('aria-expanded')).toBe('true')
  })

  it.each(['createdAt', 'creatorName', 'recordCount', 'lastOpenedAt'])('sorts %s in both directions with unknown values last', async (key) => {
    const bases = [
      { id: 'b', name: 'Beta', createdAt: '2026-02-01', creatorName: 'Zhou', recordCount: 12 },
      { id: 'a', name: 'Alpha', createdAt: '2026-01-01', creatorName: 'Chen', recordCount: 2 },
      { id: 'c', name: 'Unknown' },
    ]
    signIn(USER_A)
    localStorage.setItem(recentBasesKey(USER_A), JSON.stringify(bases.slice(0, 2).map(b => ({ baseId: b.id, openedAt: b.createdAt }))))
    mocks.listBases.mockResolvedValue({ bases })
    mocks.listBasesWithCounts.mockResolvedValue({ bases })
    mocks.listTemplates.mockResolvedValue({ templates: [] })
    const root = mountView()
    await flushUi()
    const select = root.querySelector('select')!
    select.value = key
    select.dispatchEvent(new Event('change'))
    await flushUi()
    expect(readBaseCardNames(root)).toEqual(['Alpha', 'Beta', 'Unknown'])
    root.querySelector<HTMLButtonElement>('.multitable-home__direction')!.click()
    await flushUi()
    expect(readBaseCardNames(root)).toEqual(['Beta', 'Alpha', 'Unknown'])
    expect(mocks.listBasesWithCounts).toHaveBeenCalledTimes(key === 'recordCount' ? 1 : 0)
  })

  it('starts with IDs collapsed and lets each row reveal its complete ID independently', async () => {
    mocks.listBases.mockResolvedValue({ bases: [{ id: 'base_a', name: 'Alpha' }, { id: 'base_b', name: 'Beta' }] })
    mocks.listTemplates.mockResolvedValue({ templates: [] })
    const root = mountView()
    await flushUi()
    const [first, second] = root.querySelectorAll<HTMLButtonElement>('.multitable-home__id-toggle')
    const id = root.querySelector<HTMLElement>('#home-base-id-base_a')!
    expect(first.textContent?.trim()).toBe('')
    expect(first.classList.contains('mt-button--ghost')).toBe(true)
    expect(id.style.display).toBe('none')
    first.click()
    await flushUi()
    expect(first.getAttribute('aria-expanded')).toBe('true')
    expect(id.style.display).not.toBe('none')
    expect(first.classList.contains('mt-button--primary')).toBe(true)
    expect(second.classList.contains('mt-button--ghost')).toBe(true)
    expect(id.textContent).toBe('base_a')
    expect(second.getAttribute('aria-expanded')).toBe('false')
    findButton(root, '列表').click()
    await flushUi()
    expect(first.getAttribute('aria-expanded')).toBe('true')
    first.click()
    await flushUi()
    expect(first.classList.contains('mt-button--ghost')).toBe(true)
    expect(id.style.display).toBe('none')
  })

  it('lists bases and opens the first sheet/view for a base', async () => {
    mocks.listBases.mockResolvedValue({
      bases: [{ id: 'base_ops', name: 'Ops Base', color: '#0f766e' }],
    })
    mocks.listTemplates.mockResolvedValue({ templates: [] })
    mocks.loadContext.mockResolvedValue({
      base: { id: 'base_ops', name: 'Ops Base' },
      sheet: { id: 'sheet_ops', baseId: 'base_ops', name: 'Orders' },
      sheets: [{ id: 'sheet_ops', baseId: 'base_ops', name: 'Orders' }],
      views: [{ id: 'view_grid', sheetId: 'sheet_ops', name: 'Grid', type: 'grid' }],
      capabilities: {},
    })

    const root = mountView()
    await flushUi()

    expect(root.textContent).toContain('Ops Base')

    findCardButton(root, 'Ops Base', '打开').click()
    await flushUi()

    expect(mocks.loadContext).toHaveBeenCalledWith({ baseId: 'base_ops' })
    expect(mocks.push).toHaveBeenCalledWith({
      name: AppRouteNames.MULTITABLE,
      params: { sheetId: 'sheet_ops', viewId: 'view_grid' },
      query: { baseId: 'base_ops' },
    })
  })

  it('does not expose the legacy Grid/Spreadsheets transition copy in the subtitle (#1669)', async () => {
    mocks.listBases.mockResolvedValue({ bases: [] })
    mocks.listTemplates.mockResolvedValue({ templates: [] })

    const root = mountView()
    await flushUi()

    const subtitle = root.querySelector('.multitable-home__subtitle')
    expect(subtitle?.textContent?.trim()).toBe('打开 Base、继续清洗表或从模板开始。')
    expect(subtitle?.textContent).not.toContain('Grid 和 Spreadsheets')
    expect(subtitle?.textContent).not.toContain('默认工作入口收敛')
  })

  it('filters visible bases by name or id without changing the loaded list', async () => {
    mocks.listBases.mockResolvedValue({
      bases: [
        { id: 'base_ops', name: 'Ops Base', color: '#0f766e' },
        { id: 'base_sales', name: 'Sales Pipeline', color: '#f97316' },
      ],
    })
    mocks.listTemplates.mockResolvedValue({ templates: [] })

    const root = mountView()
    await flushUi()

    expect(root.textContent).toContain('Ops Base')
    expect(root.textContent).toContain('Sales Pipeline')
    expect(root.textContent).toContain('2 个')

    const search = root.querySelector('input[aria-label="Search bases"]')
    expect(search).toBeInstanceOf(HTMLInputElement)
    ;(search as HTMLInputElement).value = 'sales'
    search?.dispatchEvent(new Event('input'))
    await flushUi()

    expect(root.textContent).not.toContain('Ops Base')
    expect(root.textContent).toContain('Sales Pipeline')
    expect(root.textContent).toContain('显示 1 / 2 个')

    ;(search as HTMLInputElement).value = 'missing'
    search?.dispatchEvent(new Event('input'))
    await flushUi()

    expect(root.textContent).toContain('没有匹配的 Base')
    expect(root.textContent).not.toContain('暂无可访问的 Base')
  })

  it('promotes favorite bases and persists the favorite marker', async () => {
    signIn(USER_A)
    mocks.listBases.mockResolvedValue({
      bases: [
        { id: 'base_ops', name: 'Ops Base', color: '#0f766e' },
        { id: 'base_sales', name: 'Sales Pipeline', color: '#f97316' },
      ],
    })
    mocks.listTemplates.mockResolvedValue({ templates: [] })

    const root = mountView()
    await flushUi()

    expect(readBaseCardNames(root)).toEqual(['Ops Base', 'Sales Pipeline'])

    findCardButton(root, 'Sales Pipeline', '收藏').click()
    await flushUi()

    expect(readBaseCardNames(root)).toEqual(['Sales Pipeline', 'Ops Base'])
    expect(JSON.parse(localStorage.getItem(favoriteBasesKey(USER_A)) ?? '[]')).toEqual(['base_sales'])
    expect(favoriteBaseKeys()).toEqual([favoriteBasesKey(USER_A)])
    expect(root.querySelector('.multitable-home__card .multitable-home__badges')).toBeNull()
    expect(findCardButton(root, 'Sales Pipeline', '打开').closest('h3')).not.toBeNull()
    findButton(root, '我的收藏 (1)').click()
    await flushUi()
    expect(readBaseCardNames(root)).toEqual(['Sales Pipeline'])
    expect(findCardButton(root, 'Sales Pipeline', '打开').textContent?.trim()).toBe('Sales Pipeline')
    findCardButton(root, 'Sales Pipeline', '取消收藏').click()
    await flushUi()
    expect(root.textContent).toContain('还没有收藏的多维表')
    findButton(root, '全部', { exact: true }).click()
    await flushUi()
    expect(readBaseCardNames(root).length).toBeGreaterThan(1)
    expect(JSON.parse(localStorage.getItem(favoriteBasesKey(USER_A)) ?? '[]')).toEqual([])
  })

  it('promotes recently opened bases without pinning them above favorites', async () => {
    mocks.listBases.mockResolvedValue({
      bases: [
        { id: 'base_ops', name: 'Ops Base', color: '#0f766e' },
        { id: 'base_sales', name: 'Sales Pipeline', color: '#f97316' },
        { id: 'base_hr', name: 'Hiring Base', color: '#9333ea' },
      ],
    })
    mocks.listTemplates.mockResolvedValue({ templates: [] })
    mocks.loadContext.mockResolvedValue({
      base: { id: 'base_sales', name: 'Sales Pipeline' },
      sheet: { id: 'sheet_sales', baseId: 'base_sales', name: 'Deals' },
      sheets: [{ id: 'sheet_sales', baseId: 'base_sales', name: 'Deals' }],
      views: [{ id: 'view_sales', sheetId: 'sheet_sales', name: 'Grid', type: 'grid' }],
      capabilities: {},
    })
    signIn(USER_A)
    localStorage.setItem(favoriteBasesKey(USER_A), JSON.stringify(['base_hr']))

    const root = mountView()
    await flushUi()

    expect(readBaseCardNames(root)).toEqual(['Hiring Base', 'Ops Base', 'Sales Pipeline'])

    findCardButton(root, 'Sales Pipeline', '打开').click()
    await flushUi()

    expect(readBaseCardNames(root)).toEqual(['Hiring Base', 'Sales Pipeline', 'Ops Base'])
    expect(root.querySelector('.multitable-home__badges')).not.toBeNull()
    expect(JSON.parse(localStorage.getItem(recentBasesKey(USER_A)) ?? '[]')).toEqual([
      { baseId: 'base_sales', openedAt: expect.any(String) },
    ])
    expect(recentBaseKeys()).toEqual([recentBasesKey(USER_A)])
  })

  describe('最近打开 is one list per person', () => {
    const SALES_CONTEXT = {
      base: { id: 'base_sales', name: 'Sales Pipeline' },
      sheet: { id: 'sheet_sales', baseId: 'base_sales', name: 'Deals' },
      sheets: [{ id: 'sheet_sales', baseId: 'base_sales', name: 'Deals' }],
      views: [{ id: 'view_sales', sheetId: 'sheet_sales', name: 'Grid', type: 'grid' }],
      capabilities: {},
    }
    const BASES = {
      bases: [
        { id: 'base_ops', name: 'Ops Base', color: '#0f766e' },
        { id: 'base_sales', name: 'Sales Pipeline', color: '#f97316' },
      ],
    }

    it('does not mark or promote person A\'s recent bases for person B on the same browser', async () => {
      mocks.listBases.mockResolvedValue(BASES)
      mocks.listTemplates.mockResolvedValue({ templates: [] })
      mocks.loadContext.mockResolvedValue(SALES_CONTEXT)

      // Person A opens Sales Pipeline here.
      signIn(USER_A)
      let root = mountView()
      await flushUi()
      findCardButton(root, 'Sales Pipeline', '打开').click()
      await flushUi()
      expect(root.querySelector('.multitable-home__badges')).not.toBeNull()
      app!.unmount()
      container!.remove()

      // Person B signs in on the same browser.
      signIn(USER_B)
      root = mountView()
      await flushUi()

      expect(readBaseCardNames(root)).toEqual(['Ops Base', 'Sales Pipeline'])
      expect(root.querySelector('.multitable-home__badges')).toBeNull()
      app!.unmount()
      container!.remove()

      // And A, back again, still has theirs.
      signIn(USER_A)
      root = mountView()
      await flushUi()
      expect(readBaseCardNames(root)).toEqual(['Sales Pipeline', 'Ops Base'])
      expect(root.querySelector('.multitable-home__badges')).not.toBeNull()
    })

    it('refreshes the mounted home list and recent marks when the login changes', async () => {
      signIn(USER_A)
      localStorage.setItem(recentBasesKey(USER_A), JSON.stringify([{ baseId: 'base_sales', openedAt: '2026-11-30T00:00:00.000Z' }]))
      localStorage.setItem(recentBasesKey(USER_B), JSON.stringify([{ baseId: 'base_ops', openedAt: '2026-11-30T00:00:00.000Z' }]))
      mocks.listBases.mockResolvedValue({ bases: [...BASES.bases].reverse() })
      mocks.listTemplates.mockResolvedValue({ templates: [] })
      const root = mountView()
      await flushUi()
      expect(readBaseCardNames(root)).toEqual(['Sales Pipeline', 'Ops Base'])

      useAuth().setToken(fakeJwt({ userId: USER_B, exp: 4102444800 }))
      await flushUi()

      expect(readBaseCardNames(root)).toEqual(['Ops Base', 'Sales Pipeline'])
      const marked = Array.from(root.querySelectorAll('.multitable-home__card')).filter((card) => card.querySelector('.multitable-home__badges'))
      expect(marked.map((card) => card.querySelector('h3')?.textContent?.trim())).toEqual(['Ops Base'])
      expect(mocks.listBases).toHaveBeenLastCalledWith({ force: true })
    })

    it('discards an open from the previous account before the storage event is delivered', async () => {
      signIn(USER_A)
      mocks.listBases.mockResolvedValue(BASES)
      mocks.listTemplates.mockResolvedValue({ templates: [] })
      let finish!: (context: typeof SALES_CONTEXT) => void
      mocks.loadContext.mockReturnValue(new Promise<typeof SALES_CONTEXT>((resolve) => { finish = resolve }))
      const root = mountView()
      await flushUi()

      findCardButton(root, 'Sales Pipeline', '打开').click()
      expect(mocks.loadContext).toHaveBeenCalledWith({ baseId: 'base_sales' })
      signIn(USER_B)
      finish(SALES_CONTEXT)
      await flushUi()

      expect(mocks.push).not.toHaveBeenCalled()
      expect(recentBaseKeys()).toEqual([])
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      await flushUi()
      expect(readBaseCardNames(root)).toEqual(['Ops Base', 'Sales Pipeline'])
      expect(root.querySelector('.multitable-home__badges')).toBeNull()
    })

    it('shows person A their own recent bases', async () => {
      signIn(USER_A)
      localStorage.setItem(recentBasesKey(USER_A), JSON.stringify([{ baseId: 'base_sales', openedAt: '2026-11-30T00:00:00.000Z' }]))
      mocks.listBases.mockResolvedValue(BASES)
      mocks.listTemplates.mockResolvedValue({ templates: [] })

      const root = mountView()
      await flushUi()

      expect(readBaseCardNames(root)).toEqual(['Sales Pipeline', 'Ops Base'])
      expect(root.querySelector('.multitable-home__badges')).not.toBeNull()
    })

    it('records nothing, and marks nothing, when no person is known', async () => {
      mocks.listBases.mockResolvedValue(BASES)
      mocks.listTemplates.mockResolvedValue({ templates: [] })
      mocks.loadContext.mockResolvedValue(SALES_CONTEXT)

      const root = mountView()
      await flushUi()
      findCardButton(root, 'Sales Pipeline', '打开').click()
      await flushUi()

      expect(mocks.push).toHaveBeenCalled()
      expect(recentBaseKeys()).toEqual([])
      expect(readBaseCardNames(root)).toEqual(['Ops Base', 'Sales Pipeline'])
      expect(root.querySelector('.multitable-home__badges')).toBeNull()
    })

    it('deletes the old browser-wide list and does not import it', async () => {
      localStorage.setItem(LEGACY_RECENT_BASES_KEY, JSON.stringify([{ baseId: 'base_sales', openedAt: '2026-11-30T00:00:00.000Z' }]))
      signIn(USER_A)
      mocks.listBases.mockResolvedValue(BASES)
      mocks.listTemplates.mockResolvedValue({ templates: [] })

      const root = mountView()
      await flushUi()

      expect(localStorage.getItem(LEGACY_RECENT_BASES_KEY)).toBeNull()
      expect(recentBaseKeys()).toEqual([])
      expect(readBaseCardNames(root)).toEqual(['Ops Base', 'Sales Pipeline'])
      expect(root.querySelector('.multitable-home__badges')).toBeNull()
    })
  })

  describe('收藏 is one list per person', () => {
    const BASES = {
      bases: [
        { id: 'base_ops', name: 'Ops Base', color: '#0f766e' },
        { id: 'base_sales', name: 'Sales Pipeline', color: '#f97316' },
      ],
    }

    it('does not mark or promote person A\'s favorites for person B on the same browser', async () => {
      mocks.listBases.mockResolvedValue(BASES)
      mocks.listTemplates.mockResolvedValue({ templates: [] })

      // Person A favorites Sales Pipeline here.
      signIn(USER_A)
      let root = mountView()
      await flushUi()
      findCardButton(root, 'Sales Pipeline', '收藏').click()
      await flushUi()
      expect(readBaseCardNames(root)).toEqual(['Sales Pipeline', 'Ops Base'])
      expect(favoritedBaseNames(root)).toEqual(['Sales Pipeline'])
      app!.unmount()
      container!.remove()

      // Person B signs in on the same browser.
      signIn(USER_B)
      root = mountView()
      await flushUi()

      expect(readBaseCardNames(root)).toEqual(['Ops Base', 'Sales Pipeline'])
      expect(favoritedBaseNames(root)).toEqual([])
      app!.unmount()
      container!.remove()

      // And A, back again, still has theirs.
      signIn(USER_A)
      root = mountView()
      await flushUi()
      expect(readBaseCardNames(root)).toEqual(['Sales Pipeline', 'Ops Base'])
      expect(favoritedBaseNames(root)).toEqual(['Sales Pipeline'])
      expect(favoriteBaseKeys()).toEqual([favoriteBasesKey(USER_A)])
    })

    it('stores nothing, and marks nothing, when no person is known', async () => {
      mocks.listBases.mockResolvedValue(BASES)
      mocks.listTemplates.mockResolvedValue({ templates: [] })

      const root = mountView()
      await flushUi()
      findCardButton(root, 'Sales Pipeline', '收藏').click()
      await flushUi()

      expect(favoriteBaseKeys()).toEqual([])
      expect(readBaseCardNames(root)).toEqual(['Ops Base', 'Sales Pipeline'])
      expect(favoritedBaseNames(root)).toEqual([])
    })

    it('deletes the old browser-wide favorites and does not import them', async () => {
      localStorage.setItem(LEGACY_FAVORITE_BASES_KEY, JSON.stringify(['base_sales']))
      signIn(USER_A)
      mocks.listBases.mockResolvedValue(BASES)
      mocks.listTemplates.mockResolvedValue({ templates: [] })

      const root = mountView()
      await flushUi()

      expect(localStorage.getItem(LEGACY_FAVORITE_BASES_KEY)).toBeNull()
      expect(favoriteBaseKeys()).toEqual([])
      expect(readBaseCardNames(root)).toEqual(['Ops Base', 'Sales Pipeline'])
      expect(favoritedBaseNames(root)).toEqual([])
    })
  })

  it('creates a base with a seeded sheet before opening multitable', async () => {
    mocks.listBases.mockResolvedValue({ bases: [] })
    mocks.listTemplates.mockResolvedValue({ templates: [] })
    mocks.createBase.mockResolvedValue({ base: { id: 'base_new', name: 'Project Tracker' } })
    mocks.createSheet.mockResolvedValue({ sheet: { id: 'sheet_new', baseId: 'base_new', name: 'Sheet 1', seeded: true } })
    mocks.loadContext.mockResolvedValue({
      base: { id: 'base_new', name: 'Project Tracker' },
      sheet: { id: 'sheet_new', baseId: 'base_new', name: 'Sheet 1' },
      sheets: [{ id: 'sheet_new', baseId: 'base_new', name: 'Sheet 1' }],
      views: [{ id: 'view_new', sheetId: 'sheet_new', name: 'Grid', type: 'grid' }],
      capabilities: {},
    })

    const root = mountView()
    await flushUi()

    const input = root.querySelector('input[aria-label="Base name"]')
    expect(input).toBeInstanceOf(HTMLInputElement)
    ;(input as HTMLInputElement).value = 'Project Tracker'
    input?.dispatchEvent(new Event('input'))

    findButton(root, '创建并打开').click()
    await flushUi()

    expect(mocks.createBase).toHaveBeenCalledWith({ name: 'Project Tracker' })
    expect(mocks.createSheet).toHaveBeenCalledWith({ baseId: 'base_new', name: 'Sheet 1', seed: true })
    expect(mocks.loadContext).toHaveBeenCalledWith({ baseId: 'base_new', sheetId: 'sheet_new' })
    expect(mocks.push).toHaveBeenCalledWith({
      name: AppRouteNames.MULTITABLE,
      params: { sheetId: 'sheet_new', viewId: 'view_new' },
      query: { baseId: 'base_new' },
    })
  })

  // #5861 回归锁 —— 「使用模板」在途时的第二下点击不许再打一次 installTemplate。
  // 客户就是在响应被静默丢掉时连点,装出了 4 个同名 Base(222 只读核对)。闸门本体是
  // useTemplateInstall.installAndOpen 开头的 `if (installingTemplateId.value) return null`
  // 加卡片的 :disabled="installing";本用例把它钉住 —— 去掉任一条本用例就红。
  // (权威去重在服务端:同一意图窗口内只落一个 Base，见 core-backend 的
  //  multitable-template-install-dedupe.test.ts;客户端另有在途合并，见 multitable-phase3.spec.ts。)
  it('ignores a second 使用模板 click while an install is still running', async () => {
    mocks.listBases.mockResolvedValue({ bases: [] })
    mocks.listTemplates.mockResolvedValue({
      templates: [
        {
          id: 'project-tracker',
          name: 'Project Tracker',
          description: 'Track launch tasks and owners.',
          category: 'Project management',
          icon: 'P',
          color: '#2563eb',
          sheets: [{ id: 'template-sheet', name: 'Tasks', fields: [], views: [{ id: 'template-view-grid', name: 'Grid', type: 'grid' }] }],
        },
      ],
    })
    // 永不 resolve —— 模拟「响应被网络静默吞掉」,installing 一直是 true。
    mocks.installTemplate.mockImplementation(() => new Promise(() => {}))

    const root = mountView()
    await flushUi()

    const button = findButton(root, '使用模板')
    button.click()
    await flushUi()
    expect(mocks.installTemplate).toHaveBeenCalledTimes(1)

    // 第二下、第三下:即使绕开按钮的 disabled 直接派发 click,也不许再发一次请求。
    button.click()
    button.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flushUi()

    expect(mocks.installTemplate).toHaveBeenCalledTimes(1)
    // 按钮本身也处于禁用态(卡片的 :installing 绑定)。
    expect(button.disabled).toBe(true)
  })

  it('loads templates and opens an installed template base', async () => {
    mocks.listBases.mockResolvedValue({ bases: [] })
    mocks.listTemplates.mockResolvedValue({
      templates: [
        {
          id: 'project-tracker',
          name: 'Project Tracker',
          description: 'Track launch tasks and owners.',
          category: 'Project management',
          icon: 'P',
          color: '#2563eb',
          sheets: [
            {
              id: 'template-sheet',
              name: 'Tasks',
              fields: [],
              views: [
                { id: 'template-view-grid', name: 'Grid', type: 'grid' },
                { id: 'template-view-kanban', name: 'Kanban', type: 'kanban' },
              ],
            },
          ],
        },
      ],
    })
    mocks.installTemplate.mockResolvedValue({
      template: { id: 'project-tracker', name: 'Project Tracker' },
      base: { id: 'base_template', name: 'Project Tracker Base' },
      sheets: [{ id: 'sheet_template', baseId: 'base_template', name: 'Tasks' }],
      fields: [],
      views: [{ id: 'view_template', sheetId: 'sheet_template', name: 'Grid', type: 'grid' }],
    })

    const root = mountView()
    await flushUi()

    expect(root.textContent).toContain('Project Tracker')
    // MetaTemplateCard now renders 3 metrics: sheets · fields · views.
    // Project Tracker template has 1 sheet, 0 fields (mock), 2 views.
    expect(root.textContent).toContain('1 个数据表 · 0 个字段 · 2 个视图')

    findButton(root, '使用模板').click()
    await flushUi()

    expect(mocks.installTemplate).toHaveBeenCalledWith('project-tracker', { baseName: 'Project Tracker Base' })
    expect(mocks.push).toHaveBeenCalledWith({
      name: AppRouteNames.MULTITABLE,
      params: { sheetId: 'sheet_template', viewId: 'view_template' },
      query: { baseId: 'base_template' },
    })
  })

  it('renders a link to the template center in the template section header', async () => {
    mocks.listBases.mockResolvedValue({ bases: [] })
    mocks.listTemplates.mockResolvedValue({ templates: [] })

    const root = mountView()
    await flushUi()

    const link = root.querySelector<HTMLElement>('[data-testid="multitable-home-template-center-link"]')
    expect(link).not.toBeNull()
    expect(link?.textContent?.trim()).toContain('查看全部模板')
    expect(link?.getAttribute('data-router-link-to')).toContain(AppRouteNames.MULTITABLE_TEMPLATES)
  })

  // Rename affordance (feat/multitable-rename). Hiding is UX only: the server is the real
  // enforcement (PATCH /api/multitable/bases/:id gates on canManageFields — an admin role or the
  // multitable:manage-schema permission). This view has no per-base capability, so it mirrors that
  // gate via the REAL useAuth().hasPermission(), driven end-to-end through the same
  // user_permissions localStorage key useAuth.spec.ts exercises directly.
  describe('base rename affordance', () => {
    it('hides the rename affordance by default (no multitable:manage-schema permission)', async () => {
      mocks.listBases.mockResolvedValue({
        bases: [{ id: 'base_ops', name: 'Ops Base', color: '#0f766e' }],
      })
      mocks.listTemplates.mockResolvedValue({ templates: [] })

      const root = mountView()
      await flushUi()

      expect(root.querySelector('[data-testid="home-base-rename"]')).toBeNull()
    })

    it('shows the rename affordance with multitable:manage-schema and renames via client.renameBase with the TRIMMED name', async () => {
      localStorage.setItem(USER_PERMISSIONS_KEY, JSON.stringify(['multitable:manage-schema']))
      mocks.listBases.mockResolvedValue({
        bases: [{ id: 'base_ops', name: 'Ops Base', color: '#0f766e' }],
      })
      mocks.listTemplates.mockResolvedValue({ templates: [] })
      mocks.renameBase.mockResolvedValue({ base: { id: 'base_ops', name: 'Ops Base Renamed' } })

      const root = mountView()
      await flushUi()

      const renameBtn = root.querySelector<HTMLButtonElement>('[data-testid="home-base-rename"]')
      expect(renameBtn).not.toBeNull()
      renameBtn!.click()
      await flushUi()

      const input = root.querySelector<HTMLInputElement>('[data-testid="home-base-rename-input"]')
      expect(input).not.toBeNull()
      input!.value = '  Ops Base Renamed  '
      input!.dispatchEvent(new Event('input'))
      await flushUi()

      root.querySelector<HTMLButtonElement>('[data-testid="home-base-rename-confirm"]')?.click()
      await flushUi()

      expect(mocks.renameBase).toHaveBeenCalledWith('base_ops', 'Ops Base Renamed')
      expect(readBaseCardNames(root)).toEqual(['Ops Base Renamed'])
      expect(root.querySelector('.multitable-home__error')).toBeNull()
    })

    it('a rejected client.renameBase (simulating the server 403) surfaces as an error message, not a silent success, and the card name is unchanged', async () => {
      const message = 'Renaming requires schema authority: an admin role or the multitable:manage-schema permission. multitable:write alone is not sufficient.'
      localStorage.setItem(USER_PERMISSIONS_KEY, JSON.stringify(['multitable:manage-schema']))
      mocks.listBases.mockResolvedValue({
        bases: [{ id: 'base_ops', name: 'Ops Base', color: '#0f766e' }],
      })
      mocks.listTemplates.mockResolvedValue({ templates: [] })
      mocks.renameBase.mockRejectedValue(new Error(message))

      const root = mountView()
      await flushUi()

      root.querySelector<HTMLButtonElement>('[data-testid="home-base-rename"]')?.click()
      await flushUi()
      const input = root.querySelector<HTMLInputElement>('[data-testid="home-base-rename-input"]')!
      input.value = 'Ops Base Renamed'
      input.dispatchEvent(new Event('input'))
      await flushUi()
      root.querySelector<HTMLButtonElement>('[data-testid="home-base-rename-confirm"]')?.click()
      await flushUi()

      expect(mocks.renameBase).toHaveBeenCalledWith('base_ops', 'Ops Base Renamed')
      expect(root.querySelector('.multitable-home__error')?.textContent).toBe(message)
      expect(readBaseCardNames(root)).toEqual(['Ops Base']) // name unchanged on failure
    })

    it('confirming with an unchanged name does NOT call client.renameBase', async () => {
      localStorage.setItem(USER_PERMISSIONS_KEY, JSON.stringify(['multitable:manage-schema']))
      mocks.listBases.mockResolvedValue({
        bases: [{ id: 'base_ops', name: 'Ops Base', color: '#0f766e' }],
      })
      mocks.listTemplates.mockResolvedValue({ templates: [] })

      const root = mountView()
      await flushUi()

      root.querySelector<HTMLButtonElement>('[data-testid="home-base-rename"]')?.click()
      await flushUi()
      root.querySelector<HTMLButtonElement>('[data-testid="home-base-rename-confirm"]')?.click()
      await flushUi()

      expect(mocks.renameBase).not.toHaveBeenCalled()
    })

    it('Escape cancels the rename without calling client.renameBase', async () => {
      localStorage.setItem(USER_PERMISSIONS_KEY, JSON.stringify(['multitable:manage-schema']))
      mocks.listBases.mockResolvedValue({
        bases: [{ id: 'base_ops', name: 'Ops Base', color: '#0f766e' }],
      })
      mocks.listTemplates.mockResolvedValue({ templates: [] })

      const root = mountView()
      await flushUi()

      root.querySelector<HTMLButtonElement>('[data-testid="home-base-rename"]')?.click()
      await flushUi()
      const input = root.querySelector<HTMLInputElement>('[data-testid="home-base-rename-input"]')!
      input.value = 'Should not be saved'
      input.dispatchEvent(new Event('input'))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await flushUi()

      expect(mocks.renameBase).not.toHaveBeenCalled()
      expect(root.querySelector('[data-testid="home-base-rename-input"]')).toBeNull()
      expect(readBaseCardNames(root)).toEqual(['Ops Base'])
    })
  })
})

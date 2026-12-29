import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App as VueApp, type Component } from 'vue'
import { TOKEN_KEYS } from '../src/composables/authPrincipal'
import { notifyTasksChanged } from '../src/tasks/tasksBadgeBus'

// P1b slice 1 — the app-level 待办 badge on the top-nav 审批中心 entry.
// B-2 (todo-center-design-lock v2.14 §4/判据 B) — the badge now reads the todo-center's own
// aggregation endpoint instead of the approvals-only one:
//
// The badge reuses the SERVER-OWNED pending count `/api/todo/count` (`getTodoCount`) exposes, plus
// the `todo:counts-updated` realtime push routed through `useTodoCountsRealtime` — repointed off
// `approval:counts-updated`/`useApprovalCountsRealtime` now that `services/todo-realtime.ts` computes
// the push from the SAME shared query `/api/todo/count` reads (B-2 step 6/7; see
// `ApprovalTodoBadge.vue`'s file-level note for why subscribing to both would be wrong, not merely
// redundant). Both halves are mocked here so they can be driven independently:
//   * the initial read proves the badge is bound to the fetched count (not a constant), and
//   * the captured `onCountsUpdated` callback proves a later push moves the rendered number.
//
// `useTodoCountsRealtime` is mocked rather than exercised because the real composable deliberately
// opens no socket under MODE==='test' (see its onMounted) — mocking it is the only way to reach the
// callback at all. The composable's own normalizer (malformed-push handling, the socket lifecycle)
// is exercised for real in `apps/web/tests/todoCountsRealtime.spec.ts`, not here.

const getTodoCountSpy = vi.fn()
const getTaskSettingsSpy = vi.fn()
const fetchPendingCountSpy = vi.fn()
vi.mock('../src/tasks/tasksApi', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/tasks/tasksApi')>(),
  getTaskSettings: (options: unknown) => getTaskSettingsSpy(options),
  fetchPendingCount: () => fetchPendingCountSpy(),
}))
vi.mock('../src/todo/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/todo/api')>()
  return {
    ...actual,
    getTodoCount: (...args: unknown[]) => getTodoCountSpy(...args),
  }
})

type CountsCallback = (payload: {
  count: number
  sources: Record<string, string>
  degraded?: boolean
}) => void

let capturedOnCountsUpdated: CountsCallback | null = null
let capturedOnReconnected: (() => void) | null = null
const realtimeCallCount = { value: 0 }
vi.mock('../src/todo/useTodoCountsRealtime', () => ({
  useTodoCountsRealtime: (options: { onCountsUpdated: CountsCallback; onReconnected?: () => void }) => {
    realtimeCallCount.value += 1
    // Round-2 item 3: the composable is the one call in the badge's setup that reaches outside the
    // component, and the badge now lives in the APP SHELL — an escaping throw would blank the whole
    // nav, not just the badge.
    if (mocks.realtimeThrows) throw new Error('realtime composable exploded')
    capturedOnCountsUpdated = options.onCountsUpdated
    capturedOnReconnected = options.onReconnected ?? null
    return { reconnect: vi.fn(), disconnect: vi.fn() }
  },
}))

const mocks = vi.hoisted(() => ({
  permissions: ['approvals:read'] as string[],
  isZh: true,
  realtimeThrows: false,
  routePath: '/multitable',
  routeMeta: { requiresAuth: true } as Record<string, unknown>,
  plmFocused: false,
  features: [] as string[],
}))

vi.mock('../src/tasks/useTasksCountsRealtime', () => ({
  useTasksCountsRealtime: () => ({ disconnect: vi.fn() }),
}))

vi.mock('vue-router', () => ({
  useRoute: () => ({ path: mocks.routePath, fullPath: mocks.routePath, meta: mocks.routeMeta }),
}))

vi.mock('../src/composables/usePlugins', () => ({
  usePlugins: () => ({ navItems: ref([]), fetchPlugins: vi.fn().mockResolvedValue(undefined) }),
}))

vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({
    resolveHomePath: () => '/home', // App.vue brand link (#5700) reads it; the brand target itself is pinned in App.spec.ts
    loadProductFeatures: vi.fn().mockResolvedValue(undefined),
    isAttendanceFocused: () => false,
    isPlmWorkbenchFocused: () => mocks.plmFocused,
    hasFeature: (feature: string) => mocks.features.includes(feature),
  }),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref(mocks.isZh ? 'zh-CN' : 'en'),
    isZh: ref(mocks.isZh),
    setLocale: vi.fn(),
  }),
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    clearToken: vi.fn(),
    getAccessSnapshot: () => ({
      email: 'approver@test.local',
      roles: ['approval_viewer'],
      permissions: mocks.permissions,
      isAdmin: false,
    }),
    getToken: () => 'session-token',
    hasPermission: (permission: string) => mocks.permissions.includes(permission),
  }),
}))

vi.mock('../src/utils/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/utils/api')>()
  return { ...actual, getApiBase: () => 'http://example.test' }
})

async function flushUi(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('app-level approval todo badge', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    mocks.permissions = ['approvals:read']
    mocks.isZh = true
    mocks.realtimeThrows = false
    mocks.routePath = '/multitable'
    mocks.routeMeta = { requiresAuth: true }
    // The standalone approval badge belongs to the focused shell.
    mocks.plmFocused = true
    mocks.features = []
    capturedOnCountsUpdated = null
    capturedOnReconnected = null
    realtimeCallCount.value = 0
    fetchPendingCountSpy.mockReset().mockResolvedValue({ kind: 'ok', count: 1 })
    getTaskSettingsSpy.mockReset().mockResolvedValue({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    getTodoCountSpy.mockReset()
    getTodoCountSpy.mockResolvedValue({ count: 0, sources: { approval: 'ok' } })
    // 判据 E tests drive `getAuthPrincipalKey()` through real storage — start from a clean slate so
    // no prior test's token (or lack of one) leaks in.
    for (const key of TOKEN_KEYS) localStorage.removeItem(key)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    for (const key of TOKEN_KEYS) localStorage.removeItem(key)
    vi.useRealTimers()
    vi.clearAllMocks()
  })

  async function mountApp(): Promise<HTMLElement> {
    const { default: App } = await import('../src/App.vue')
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

  function badgeOf(root: HTMLElement): HTMLElement | null {
    return root.querySelector('[data-testid="approval-todo-badge"]')
  }

  function unavailableBadgeOf(root: HTMLElement): HTMLElement | null {
    return root.querySelector('[data-testid="approval-todo-badge-unavailable"]')
  }

  it('renders the fetched pending count beside the 审批中心 nav entry', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 7, sources: { approval: 'ok' } })
    const root = await mountApp()

    expect(getTodoCountSpy).toHaveBeenCalledTimes(1)
    const badge = badgeOf(root)
    expect(badge).toBeTruthy()
    expect(badge?.textContent?.trim()).toBe('7')
    expect(unavailableBadgeOf(root)).toBeNull()
  })

  it('leaves the nav link text itself untouched (the badge is a sibling, not a child)', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 7, sources: { approval: 'ok' } })
    const root = await mountApp()

    const link = Array.from(root.querySelectorAll('a')).find((a) => a.getAttribute('href') === '/approvals')
    expect(link).toBeTruthy()
    expect(link!.textContent?.trim()).toBe('审批中心')
    expect(link!.querySelector('[data-testid="approval-todo-badge"]')).toBeNull()
  })

  it('groups the badge with its own nav link in ONE flex item, not as a peer nav entry', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 7, sources: { approval: 'ok' } })
    const root = await mountApp()

    const badge = badgeOf(root)!
    const group = badge.parentElement!
    expect(group.className).toContain('nav-approvals')
    // `.nav-links` puts its gap BETWEEN flex items; the badge must share one item with its label,
    // and that item must contain no other nav link.
    const linksInGroup = Array.from(group.querySelectorAll('a')).map((a) => a.getAttribute('href'))
    expect(linksInGroup).toEqual(['/approvals'])
    expect(group.parentElement?.className).toContain('nav-links')
  })

  function platformSession(both = false): void {
    mocks.plmFocused = false
    localStorage.setItem(TOKEN_KEYS[0], 'viewer-a')
    if (both) {
      mocks.features = ['tasks']
      mocks.permissions = ['approvals:read', 'tasks:read']
    }
  }

  function total(root: HTMLElement) {
    return root.querySelector('[data-testid="nav-work-center-count"]')?.textContent?.trim()
  }

  async function toggleMenu(root: HTMLElement) {
    root.querySelector<HTMLElement>('[data-shell-nav-menu-trigger="work-center"]')!.click()
    await flushUi(8)
  }

  it.each([
    { isZh: true, count: 112, status: 'ok', text: '99+', label: '112 条待办' },
    { isZh: false, count: 0, status: 'ok', text: '0', label: '0 to-dos' },
    { isZh: true, count: 3, status: 'unavailable', text: '!', label: '部分待办暂不可用' },
    { isZh: false, count: 3, status: 'unavailable', text: '!', label: 'Some to-dos are unavailable' },
  ])('shares one work count with the mobile shortcut ($label)', async ({ isZh, count, status, text, label }) => {
    platformSession(true)
    mocks.isZh = isZh
    getTodoCountSpy.mockResolvedValue({ count, sources: { approval: 'ok', task: status, handler: 'ok' } })
    const viewport = Object.assign(new EventTarget(), { matches: true })
    vi.stubGlobal('matchMedia', (query: string) =>
      query === '(max-width: 768px)' ? viewport : Object.assign(new EventTarget(), { matches: false }),
    )
    try {
      const root = await mountApp()
      const shortcut = root.querySelector('.nav-brand a[href="/todo"]')!
      expect(shortcut).toBeTruthy()
      expect(shortcut.textContent).toContain(isZh ? '待办' : 'To-dos')
      const burger = root.querySelector<HTMLButtonElement>('.nav-burger')!
      burger.click()
      await flushUi()
      const tile = root.querySelector('[data-shell-nav-menu-trigger="work-center"]')!
      for (const entry of [shortcut, tile]) {
        const mark = entry.querySelector('[role="img"]')
        if (count === 0) {
          expect(mark).toBeNull()
          expect(entry.textContent).not.toContain('0')
          expect(entry.getAttribute('aria-label') ?? '').not.toContain('0')
        } else {
          expect(mark?.textContent).toBe(text)
          expect(mark?.getAttribute('aria-label')).toBe(label)
        }
      }
      burger.click()
      await flushUi()
      viewport.matches = false
      viewport.dispatchEvent(new Event('change'))
      await flushUi()
      expect(root.querySelector('.nav-brand a[href="/todo"]')).toBeNull()
      const desktop = root.querySelector('.work-center-nav > [role="img"]')!
      expect(desktop.textContent).toBe(text)
      expect(desktop.getAttribute('aria-label')).toBe(label)
      expect(getTodoCountSpy.mock.calls).toEqual([[{ sources: ['approval', 'task', 'handler'] }]])
      expect(realtimeCallCount.value).toBe(1)
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([{ mobile: true }, { mobile: false }])('shows zero counts in the open menu on desktop only (mobile: $mobile)', async ({ mobile }) => {
    platformSession(true)
    getTodoCountSpy.mockImplementation(async ({ sources }) => ({ count: 0, sources: Object.fromEntries(sources.map((s: string) => [s, 'ok'])) }))
    fetchPendingCountSpy.mockResolvedValue({ kind: 'ok', count: 0 })
    vi.stubGlobal('matchMedia', (query: string) =>
      Object.assign(new EventTarget(), { matches: mobile && query === '(max-width: 768px)' }))
    try {
      const root = await mountApp()
      if (mobile) root.querySelector<HTMLButtonElement>('.nav-burger')!.click()
      await flushUi()
      await toggleMenu(root)
      const reminder = () => root.querySelector<HTMLElement>('[data-testid="nav-work-center-reminder"]')!
      expect(Array.from(root.querySelectorAll('.work-center-nav__count'), el => el.textContent)).toEqual(mobile ? [] : ['0', '0', '0'])
      expect(reminder().style.display).toBe(mobile ? 'none' : '')
      await toggleMenu(root)
      fetchPendingCountSpy.mockResolvedValue({ kind: 'ok', count: 2 })
      await toggleMenu(root)
      expect(reminder().style.display).toBe('')
      expect(reminder().textContent).toContain('2')
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('opens the work tile for the three counts without a second aggregate read', async () => {
    platformSession(true)
    getTodoCountSpy.mockResolvedValueOnce({ count: 8, sources: { approval: 'ok', task: 'ok' } })
      .mockResolvedValueOnce({ count: 3, sources: { approval: 'ok' } })
      .mockResolvedValueOnce({ count: 5, sources: { task: 'ok' } })
    vi.stubGlobal('matchMedia', (query: string) =>
      Object.assign(new EventTarget(), { matches: query === '(max-width: 768px)' }))
    try {
      const root = await mountApp()
      root.querySelector<HTMLButtonElement>('.nav-burger')!.click()
      await flushUi()
      expect(root.querySelector('.work-center-nav > a')).toBeNull()
      await toggleMenu(root)
      expect(Array.from(root.querySelectorAll('.work-center-nav__count'), el => el.textContent)).toEqual(['8', '3', '5'])
      expect(getTodoCountSpy.mock.calls.map(([arg]) => arg.sources)).toEqual([['approval', 'task', 'handler'], ['approval'], ['task']])
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it.each([true, false])('opens to-dos directly and exposes only approvals (zh %s)', async (isZh) => {
    platformSession()
    mocks.isZh = isZh
    getTodoCountSpy.mockResolvedValue({ count: 112, sources: { approval: 'ok' } })
    const root = await mountApp()
    const title = root.querySelector('[data-testid="nav-work-center"]')!
    expect(title.getAttribute('href')).toBe('/todo')
    expect(title.textContent?.trim()).toBe(isZh ? '工作中心' : 'Work Center')
    expect(total(root)).toBe('99+')
    await toggleMenu(root)
    expect(root.querySelector('[data-testid="nav-todo-center"]')?.textContent).toContain(isZh ? '我的待办' : 'My to-dos')
    expect(root.querySelector('[data-testid="nav-approvals"]')?.getAttribute('href')).toBe('/approvals')
    expect(root.querySelector('[data-testid="nav-tasks"]')).toBeNull()
    expect(getTodoCountSpy.mock.calls).toEqual([[{ sources: ['approval', 'handler'] }]])
    expect(getTaskSettingsSpy).not.toHaveBeenCalled()
  })

  it.each(['overdue', 'overdue_or_today', 'off'])('uses the aggregate and keeps %s reminders separate', async (badgeScope) => {
    platformSession(true)
    getTaskSettingsSpy.mockResolvedValue({ kind: 'ok', settings: { badgeScope } })
    getTodoCountSpy.mockResolvedValueOnce({ count: 8, sources: { approval: 'ok', task: 'ok' } })
      .mockResolvedValueOnce({ count: 3, sources: { approval: 'ok' } })
      .mockResolvedValueOnce({ count: 5, sources: { task: 'ok' } })
    const root = await mountApp()
    expect(getTodoCountSpy.mock.calls).toEqual([[{ sources: ['approval', 'task', 'handler'] }]])
    expect(getTaskSettingsSpy).not.toHaveBeenCalled()
    expect(total(root)).toBe('8')
    await toggleMenu(root)
    expect(getTodoCountSpy.mock.calls.slice(1)).toEqual([[{ sources: ['approval'] }], [{ sources: ['task'] }]])
    expect(root.querySelector('[data-testid="nav-approvals"]')?.textContent).toContain('3')
    expect(root.querySelector('[data-testid="nav-tasks"]')?.textContent).toContain('5')
    const footer = root.querySelector('[data-testid="nav-work-center-reminder"]') as HTMLElement
    if (badgeScope === 'off') expect(footer.style.display).toBe('none')
    else expect(footer.textContent).toContain(badgeScope === 'overdue' ? '逾期' : '今天到期')
    expect(root.querySelector('[data-testid="nav-work-center-reminder-link"]')?.getAttribute('href') ?? null)
      .toBe(badgeScope === 'off' ? null : badgeScope === 'overdue' ? '/todo?due=overdue' : '/todo?due=due_now')
    expect(total(root)).toBe('8')
  })

  it.each([true, false])('includes process steps only in My to-dos (zh %s)', async isZh => {
    platformSession(true)
    mocks.isZh = isZh
    getTodoCountSpy.mockResolvedValueOnce({ count: 10, sources: { approval: 'ok', task: 'ok', handler: 'ok' } })
      .mockResolvedValueOnce({ count: 3, sources: { approval: 'ok' } })
      .mockResolvedValueOnce({ count: 5, sources: { task: 'ok' } })
      .mockResolvedValueOnce({ count: 2, sources: { handler: 'ok' } })
    const root = await mountApp()
    expect(getTodoCountSpy.mock.calls).toEqual([[{ sources: ['approval', 'task', 'handler'] }]])
    await toggleMenu(root)
    expect(total(root)).toBe('10')
    expect(root.querySelector('[data-testid="nav-approvals"]')?.textContent).toContain('3')
    expect(root.querySelector('[data-testid="nav-tasks"]')?.textContent).toContain('5')
    expect(root.querySelector('[data-testid="nav-todo-center"]')?.textContent).toContain(isZh ? '含办理 2' : 'Includes 2 process steps')
    expect(getTodoCountSpy.mock.calls.slice(1)).toEqual([[{ sources: ['approval'] }], [{ sources: ['task'] }], [{ sources: ['handler'] }]])
  })

  it('keeps the healthy approval subtotal when the process step source is unavailable', async () => {
    platformSession()
    getTodoCountSpy.mockImplementation(async ({ sources }) => sources.length > 1
      ? { count: 3, sources: { approval: 'ok', handler: 'unavailable' } }
      : { count: 3, sources: { approval: 'ok' } })
    const root = await mountApp()
    await toggleMenu(root)
    expect(total(root)).toBeUndefined()
    expect(root.querySelector('[data-testid="nav-work-center-partial"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="nav-approvals"]')?.textContent).toContain('3')
    expect(root.querySelector('[data-testid="nav-todo-center"]')?.textContent).not.toContain('含办理')
  })

  it('keeps the process step subtotal during an explicit approval outage', async () => {
    platformSession()
    getTodoCountSpy.mockImplementation(async ({ sources }) => sources.length > 1
      ? { count: 2, sources: { approval: 'unavailable', handler: 'ok' } }
      : { count: 2, sources: { handler: 'ok' } })
    const root = await mountApp()
    await toggleMenu(root)
    expect(total(root)).toBeUndefined()
    expect(root.querySelector('[data-testid="nav-approvals"]')?.textContent).toBe('审批中心')
    expect(root.querySelector('[data-testid="nav-todo-center"]')?.textContent).toContain('含办理 2')
  })

  it.each(['omitted', 'denied'])('retires both approval subtotals when one permission is %s', async outcome => {
    platformSession(true)
    let finish!: (value: unknown) => void
    getTodoCountSpy.mockResolvedValueOnce({ count: 10, sources: { approval: 'ok', handler: 'ok', task: 'ok' } })
      .mockImplementationOnce(async () => {
        if (outcome === 'denied') throw new Error('API error: 403 Forbidden')
        return { count: 0, sources: {} }
      })
      .mockResolvedValueOnce({ count: 5, sources: { task: 'ok' } })
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const root = await mountApp()
    await toggleMenu(root)
    finish({ count: 2, sources: { handler: 'ok' } })
    await flushUi(8)
    expect(total(root)).toBeUndefined()
    expect(root.querySelector('[data-testid="nav-approvals"]')?.textContent).toBe('审批中心')
    expect(root.querySelector('[data-testid="nav-todo-center"]')?.textContent).not.toContain('含办理')
    expect(root.querySelector('[data-testid="nav-tasks"]')?.textContent).toContain('5')
  })

  it('waits for the initial aggregate before requesting menu subtotals', async () => {
    platformSession()
    let finish!: (value: unknown) => void
    getTodoCountSpy.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({ count: 3, sources: { approval: 'ok' } })
      .mockResolvedValueOnce({ count: 2, sources: { handler: 'ok' } })
    const root = await mountApp()
    await toggleMenu(root)
    expect(getTodoCountSpy).toHaveBeenCalledTimes(1)
    finish({ count: 5, sources: { approval: 'ok', handler: 'ok' } })
    await flushUi(8)
    expect(total(root)).toBe('5')
    expect(root.querySelector('[data-testid="nav-todo-center"]')?.textContent).toContain('含办理 2')
  })

  it('ignores the first handler subtotal when the menu closes and reopens', async () => {
    platformSession()
    let finish!: (value: unknown) => void
    getTodoCountSpy.mockResolvedValueOnce({ count: 5, sources: { approval: 'ok', handler: 'ok' } })
      .mockResolvedValueOnce({ count: 3, sources: { approval: 'ok' } })
      .mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({ count: 3, sources: { approval: 'ok' } })
      .mockResolvedValueOnce({ count: 2, sources: { handler: 'ok' } })
    const root = await mountApp()
    expect(getTodoCountSpy).toHaveBeenCalledTimes(1)
    await toggleMenu(root)
    await toggleMenu(root)
    await toggleMenu(root)
    finish({ count: 9, sources: { handler: 'ok' } })
    await flushUi(8)
    expect(root.querySelector('[data-testid="nav-todo-center"]')?.textContent).toContain('含办理 2')
    expect(total(root)).toBe('5')
  })

  it('ignores a late healthy total after a newer unavailable process step response', async () => {
    platformSession()
    let finish!: (value: unknown) => void
    getTodoCountSpy.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      .mockResolvedValueOnce({ count: 3, sources: { approval: 'ok', handler: 'unavailable' } })
    const root = await mountApp()
    window.dispatchEvent(new Event('focus'))
    await flushUi(8)
    finish({ count: 5, sources: { approval: 'ok', handler: 'ok' } })
    await flushUi(8)
    expect(total(root)).toBeUndefined()
    expect(root.querySelector('[data-testid="nav-work-center-partial"]')).not.toBeNull()
    expect(getTodoCountSpy.mock.calls).toEqual(Array(2).fill([{ sources: ['approval', 'handler'] }]))
  })

  it('drops late step reads and stale approval counts when focus refresh loses both sources', async () => {
    platformSession(true)
    let finish!: (value: unknown) => void
    const late = new Promise(resolve => { finish = resolve })
    let withdrawn = false
    getTodoCountSpy.mockImplementation(async ({ sources }) => {
      if (sources.length > 1) return withdrawn
        ? { count: 5, sources: { task: 'ok' } }
        : { count: 10, sources: { approval: 'ok', task: 'ok', handler: 'ok' } }
      if (sources[0] === 'handler') return late
      if (sources[0] === 'approval') return { count: 3, sources: { approval: 'ok' } }
      return { count: 5, sources: { task: 'ok' } }
    })
    const root = await mountApp()
    await toggleMenu(root)
    expect(getTodoCountSpy).toHaveBeenCalledWith({ sources: ['handler'] })
    expect(root.querySelector('[data-testid="nav-approvals"]')?.textContent).toContain('3')
    withdrawn = true
    window.dispatchEvent(new Event('focus'))
    await flushUi(8)
    finish({ count: 2, sources: { handler: 'ok' } })
    await flushUi(8)
    expect(total(root)).toBeUndefined()
    expect(root.querySelector('[data-testid="nav-approvals"]')?.textContent).toBe('审批中心')
    expect(root.querySelector('[data-testid="nav-todo-center"]')?.textContent).not.toContain('含办理')
    expect(root.querySelector('[data-testid="nav-tasks"]')?.textContent).toContain('5')
  })

  it('refreshes the reminder number and label together when opened and polled', async () => {
    vi.useFakeTimers()
    platformSession(true)
    getTodoCountSpy.mockImplementation(async ({ sources }) => sources.length === 3
      ? { count: 8, sources: { approval: 'ok', task: 'ok' } }
      : { count: sources[0] === 'approval' ? 3 : 5, sources: { [sources[0]]: 'ok' } })
    const root = await mountApp()
    const reminder = () => root.querySelector('[data-testid="nav-work-center-reminder"]')!.textContent
    expect(fetchPendingCountSpy).toHaveBeenCalledTimes(1)
    getTaskSettingsSpy.mockResolvedValue({ kind: 'ok', settings: { badgeScope: 'overdue_or_today' } })
    fetchPendingCountSpy.mockResolvedValue({ kind: 'ok', count: 4 })
    await toggleMenu(root)
    expect(reminder()).toContain('今天到期')
    expect(reminder()).toContain('4')
    expect(getTaskSettingsSpy).toHaveBeenCalledWith({ suppressUnauthorizedRedirect: true })
    getTaskSettingsSpy.mockResolvedValue({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    fetchPendingCountSpy.mockResolvedValue({ kind: 'ok', count: 1 })
    await vi.advanceTimersByTimeAsync(60_000)
    await flushUi()
    expect(reminder()).not.toContain('今天到期')
    expect(reminder()).toContain('1')
    expect(total(root)).toBe('8')
  })

  it('never combines totals from disagreeing source snapshots', async () => {
    platformSession(true)
    getTodoCountSpy.mockResolvedValueOnce({ count: 8, sources: { approval: 'ok', task: 'ok' } })
      .mockResolvedValueOnce({ count: 3, sources: { approval: 'ok' } })
      .mockResolvedValueOnce({ count: 6, sources: { task: 'ok' } })
    const root = await mountApp()
    expect(total(root)).toBe('8')
    await toggleMenu(root)
    expect(total(root)).toBeUndefined()
    expect(root.querySelector('[data-testid="nav-work-center-partial"]')?.textContent).toBe('部分待办暂不可用')
  })

  it('retains the healthy count without painting a degraded aggregate', async () => {
    platformSession(true)
    getTodoCountSpy.mockResolvedValueOnce({ count: 3, sources: { approval: 'ok', task: 'unavailable' } })
      .mockResolvedValueOnce({ count: 3, sources: { approval: 'ok', task: 'unavailable' } })
      .mockResolvedValueOnce({ count: 3, sources: { approval: 'ok' } })
      .mockRejectedValueOnce(new Error('unavailable'))
    const root = await mountApp()
    await toggleMenu(root)
    expect(total(root)).toBeUndefined()
    expect(root.querySelector('[data-testid="nav-work-center-partial"]')?.textContent).toBe('部分待办暂不可用')
    expect(root.querySelector('[data-testid="nav-approvals"]')?.textContent).toContain('3')
    expect(root.querySelector('[data-testid="nav-tasks"]')?.textContent).toBe('任务中心')
  })

  it('re-evaluates source access in place on grant changes and replaces the socket on account changes', async () => {
    platformSession(true)
    const root = await mountApp()
    mocks.permissions = ['tasks:read']
    window.dispatchEvent(new StorageEvent('storage', { key: 'user_permissions' }))
    await flushUi()
    expect(root.querySelector('[data-testid="nav-approvals"]')).toBeNull()
    expect(getTodoCountSpy).toHaveBeenLastCalledWith({ sources: ['task'] })
    const old = realtimeCallCount.value
    localStorage.setItem(TOKEN_KEYS[0], 'viewer-b')
    window.dispatchEvent(new StorageEvent('storage', { key: TOKEN_KEYS[0] }))
    await flushUi()
    expect(realtimeCallCount.value).toBe(old + 1)
    mocks.permissions = []
    window.dispatchEvent(new StorageEvent('storage', { key: 'user_roles' }))
    await flushUi()
    expect(root.querySelector('[data-testid="nav-work-center"]')).toBeNull()
  })

  it('keeps partial totals unavailable until opening again successfully rechecks the aggregate', async () => {
    platformSession(true)
    const aggregate = { count: 8, sources: { approval: 'ok', task: 'ok' } }
    let offline = true
    getTodoCountSpy.mockImplementation(async ({ sources }) => {
      if (sources.length === 3) return aggregate
      if (sources[0] === 'approval') return { count: 3, sources: { approval: 'ok' } }
      if (offline) throw new Error('unavailable')
      return { count: 5, sources: { task: 'ok' } }
    })
    const root = await mountApp()
    await toggleMenu(root)
    expect(total(root)).toBeUndefined()
    await toggleMenu(root)
    expect(total(root)).toBeUndefined()
    offline = false
    await toggleMenu(root)
    expect(total(root)).toBe('8')
    expect(getTodoCountSpy.mock.calls.filter(([opts]) => opts.sources.length === 3).length).toBeGreaterThan(1)
  })

  it('drops a late aggregate across tabs and refreshes the full number on an approval push', async () => {
    platformSession(true)
    let answer!: (value: unknown) => void
    const sources = { approval: 'ok', task: 'ok' }
    getTodoCountSpy.mockReturnValueOnce(new Promise(resolve => { answer = resolve }))
      .mockResolvedValueOnce({ count: 8, sources })
      .mockResolvedValueOnce({ count: 9, sources })
    const root = await mountApp()
    localStorage.setItem(TOKEN_KEYS[0], 'viewer-b')
    window.dispatchEvent(new StorageEvent('storage', { key: TOKEN_KEYS[0] }))
    await flushUi()
    answer({ count: 32, sources })
    await flushUi()
    expect(total(root)).toBe('8')
    capturedOnCountsUpdated!({ count: 1, sources: { approval: 'ok' } })
    await flushUi()
    expect(total(root)).toBe('9')
  })

  it('does not read personal counts on a public route', async () => {
    platformSession(true)
    mocks.routePath = '/login'
    const root = await mountApp()
    await toggleMenu(root)
    expect(getTodoCountSpy).not.toHaveBeenCalled()
    expect(getTaskSettingsSpy).not.toHaveBeenCalled()
    expect(total(root)).toBeUndefined()
  })

  it('the badge reads the approval source only', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 2, sources: { approval: 'ok' } })
    await mountApp()

    expect(getTodoCountSpy).toHaveBeenCalledTimes(1)
    expect(getTodoCountSpy).toHaveBeenCalledWith({ sources: ['approval'] })
  })

  it('task access alone requests the task source without any approval links', async () => {
    platformSession()
    getTodoCountSpy.mockResolvedValue({ count: 5, sources: { task: 'ok' } })
    mocks.permissions = ['tasks:read']
    mocks.features = ['tasks']
    const root = await mountApp()

    expect(root.querySelector('[data-testid="nav-todo-center"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="nav-tasks"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="nav-approvals"]')).toBeNull()
    expect(badgeOf(root)).toBeNull()
    expect(getTodoCountSpy.mock.calls).toEqual([[{ sources: ['task'] }]])
    expect(total(root)).toBe('5')
  })

  it('recovers a task-only total after reconnect without a following task event', async () => {
    vi.useFakeTimers()
    platformSession()
    mocks.permissions = ['tasks:read']
    mocks.features = ['tasks']
    getTodoCountSpy.mockResolvedValueOnce({ count: 5, sources: { task: 'ok' } })
      .mockResolvedValueOnce({ count: 2, sources: { task: 'ok' } })
    const root = await mountApp()
    expect(total(root)).toBe('5')

    capturedOnReconnected!()
    await vi.advanceTimersByTimeAsync(499)
    expect(getTodoCountSpy).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await flushUi()

    expect(total(root)).toBe('2')
    expect(getTodoCountSpy.mock.calls).toEqual([[{ sources: ['task'] }], [{ sources: ['task'] }]])
  })

  it('refreshes a mixed-source aggregate and open breakdown after reconnect without another event', async () => {
    vi.useFakeTimers()
    platformSession(true)
    getTodoCountSpy.mockResolvedValueOnce({ count: 10, sources: { approval: 'ok', task: 'ok', handler: 'ok' } })
      .mockResolvedValueOnce({ count: 3, sources: { approval: 'ok' } })
      .mockResolvedValueOnce({ count: 5, sources: { task: 'ok' } })
      .mockResolvedValueOnce({ count: 2, sources: { handler: 'ok' } })
      .mockResolvedValueOnce({ count: 6, sources: { approval: 'ok', task: 'ok', handler: 'ok' } })
      .mockResolvedValueOnce({ count: 1, sources: { approval: 'ok' } })
      .mockResolvedValueOnce({ count: 4, sources: { task: 'ok' } })
      .mockResolvedValueOnce({ count: 1, sources: { handler: 'ok' } })
    const root = await mountApp()
    await toggleMenu(root)
    expect(total(root)).toBe('10')

    capturedOnReconnected!()
    await vi.advanceTimersByTimeAsync(500)
    await flushUi(8)

    expect(total(root)).toBe('6')
    expect(root.querySelector('[data-testid="nav-approvals"]')?.textContent).toContain('1')
    expect(root.querySelector('[data-testid="nav-tasks"]')?.textContent).toContain('4')
    expect(root.querySelector('[data-testid="nav-todo-center"]')?.textContent).toContain('含办理 1')
    expect(getTodoCountSpy.mock.calls.filter(([options]) => options.sources.length === 3)).toHaveLength(2)
  })

  it('task access without the tasks feature shows no 待办中心 link', async () => {
    platformSession()
    mocks.permissions = ['tasks:read']
    mocks.features = []
    const root = await mountApp()

    expect(root.querySelector('[data-testid="nav-todo-center"]')).toBeNull()
  })

  it('PLM focus hides unsupported routes even for an approval reader', async () => {
    mocks.plmFocused = true
    mocks.features = ['tasks']

    mocks.permissions = ['tasks:read']
    let root = await mountApp()
    expect(root.querySelector('[data-testid="nav-todo-center"]')).toBeNull()
    app?.unmount()
    container?.remove()

    mocks.permissions = ['approvals:read']
    root = await mountApp()
    expect(root.querySelector('[data-testid="nav-todo-center"]')).toBeNull()
    expect(root.querySelector('a[href="/approvals"]')).not.toBeNull()
    expect(root.querySelector('a[href="/tasks"]')).toBeNull()
  })

  it('re-reads the approval count with the current viewer permissions on realtime updates', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 1, sources: { approval: 'ok' } })
    const root = await mountApp()
    expect(badgeOf(root)?.textContent?.trim()).toBe('1')
    const before = getTodoCountSpy.mock.calls.length
    getTodoCountSpy.mockResolvedValue({ count: 4, sources: { approval: 'ok' } })
    capturedOnCountsUpdated!({ count: 2, sources: { approval: 'ok' } })
    await flushUi()
    expect(badgeOf(root)?.textContent?.trim()).toBe('4')
    expect(getTodoCountSpy).toHaveBeenCalledTimes(before + 1)
    expect(getTodoCountSpy).toHaveBeenLastCalledWith({ sources: ['approval'] })
  })

  it('shows the unavailable state if the authenticated re-read fails after a push', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 1, sources: { approval: 'ok' } })
    const root = await mountApp()
    expect(badgeOf(root)?.textContent?.trim()).toBe('1')
    getTodoCountSpy.mockResolvedValue({ count: 0, sources: { approval: 'unavailable' } })
    capturedOnCountsUpdated!({ count: 3, sources: { approval: 'ok' } })
    await flushUi()
    expect(unavailableBadgeOf(root)).toBeTruthy()
    expect(badgeOf(root)).toBeNull()
  })

  it('E3 (sign-out): a push arriving on the still-open socket after sign-out must not repaint', async () => {
    localStorage.setItem('auth_token', 'principal-1-token')
    getTodoCountSpy.mockResolvedValue({ count: 2, sources: { approval: 'ok' } })
    const root = await mountApp()
    expect(badgeOf(root)?.textContent?.trim()).toBe('2')

    for (const key of TOKEN_KEYS) localStorage.removeItem(key)
    const { notifyAuthPrincipalChange } = await import('../src/composables/authPrincipal')
    notifyAuthPrincipalChange()
    await flushUi()
    // Sign-out issues no re-read of its own (`hasSession()` is false); confirms the state below
    // reflects the push guard, not a genuinely fetched empty/unavailable state.
    expect(badgeOf(root)).toBeNull()
    expect(unavailableBadgeOf(root)).toBeNull()

    const reads = getTodoCountSpy.mock.calls.length
    capturedOnCountsUpdated!({ count: 9, sources: { approval: 'ok' } })
    await flushUi()
    expect(getTodoCountSpy).toHaveBeenCalledTimes(reads)

    expect(badgeOf(root)).toBeNull()
    expect(unavailableBadgeOf(root)).toBeNull()
  })

  it('hides the badge when there is nothing pending', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 0, sources: { approval: 'ok' } })
    const root = await mountApp()
    expect(badgeOf(root)).toBeNull()
    expect(unavailableBadgeOf(root)).toBeNull()
  })

  // ───────────────────────────────────────────────────────────────────────────
  // 判据 B (badge cell), todo-center-design-lock v2.14 §4/§5: a response that is not
  // trustworthy — a thrown read, a legacy `degraded: true` flag, or any source reporting
  // `unavailable` — must render a DISCRIMINABLE "不可用" state, never the same "0" (no badge)
  // that a genuinely empty todo list renders as. The first of these three is also the mutation
  // guard: reverting the badge's catch block to the old `applyCount(0)` (i.e. dropping
  // `isUnavailable`) makes this test red, because the unavailable testid would never appear.
  // ───────────────────────────────────────────────────────────────────────────
  it('renders a discriminable unavailable state when the count read throws (mutation guard: catch must not collapse to applyCount(0))', async () => {
    getTodoCountSpy.mockRejectedValue(new Error('network error'))
    const root = await mountApp()

    const unavailable = unavailableBadgeOf(root)
    expect(unavailable).toBeTruthy()
    expect(unavailable?.textContent?.trim()).toBe('!')
    // Not the same shape as "zero pending" — the plain numeric badge must be absent.
    expect(badgeOf(root)).toBeNull()
  })

  it('renders a discriminable unavailable state when the response carries a stubbed `degraded: true` flag (backend cannot emit this in this lane — see todo/api.ts)', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 0, sources: { approval: 'ok' }, degraded: true })
    const root = await mountApp()

    expect(unavailableBadgeOf(root)).toBeTruthy()
    expect(badgeOf(root)).toBeNull()
  })

  it('renders a discriminable unavailable state when any source reports `unavailable`, even with a nonzero count (does not trust the number)', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 3, sources: { approval: 'unavailable' } })
    const root = await mountApp()

    expect(unavailableBadgeOf(root)).toBeTruthy()
    // The stale/untrustworthy count must not leak through as a plain numeric badge either.
    expect(badgeOf(root)).toBeNull()
  })

  it('carries the label in the unavailable state\'s aria-label so it stays anchored to the same nav entry', async () => {
    getTodoCountSpy.mockRejectedValue(new Error('network error'))
    let root = await mountApp()
    expect(unavailableBadgeOf(root)?.getAttribute('aria-label')).toBe('待办审批(数据不可用)')
    if (app) app.unmount()
    app = null
    container?.remove()
    container = null

    mocks.isZh = false
    root = await mountApp()
    expect(unavailableBadgeOf(root)?.getAttribute('aria-label')).toBe('Pending approvals (data unavailable)')
  })

  it('caps the rendered figure at 99+', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 1200, sources: { approval: 'ok' } })
    const root = await mountApp()
    expect(badgeOf(root)?.textContent?.trim()).toBe('99+')
  })

  it('carries a values-free label in zh and en', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 3, sources: { approval: 'ok' } })

    let root = await mountApp()
    expect(badgeOf(root)?.getAttribute('aria-label')).toBe('待办审批')
    if (app) app.unmount()
    app = null
    container?.remove()
    container = null

    mocks.isZh = false
    root = await mountApp()
    expect(badgeOf(root)?.getAttribute('aria-label')).toBe('Pending approvals')
    // The badge text is the count alone — the label never carries row content.
    expect(badgeOf(root)?.textContent?.trim()).toBe('3')
  })

  it('renders no badge (and reads no count) for a principal without approvals:read', async () => {
    mocks.permissions = []
    getTodoCountSpy.mockResolvedValue({ count: 7, sources: { approval: 'ok' } })
    const root = await mountApp()

    expect(badgeOf(root)).toBeNull()
    expect(getTodoCountSpy).not.toHaveBeenCalled()
  })

  // B-2: with neither approval nor task access there is no entry into the page. The route accepts the
  // same two permissions (`appRoutes.ts`).
  it('renders no work center for a principal with neither grant', async () => {
    platformSession()
    mocks.permissions = []
    const root = await mountApp()
    expect(root.querySelector('[data-testid="nav-work-center"]')).toBeNull()
    expect(getTodoCountSpy).not.toHaveBeenCalled()
  })

  it('renders no 待办中心 nav-link for a principal without approvals:read', async () => {
    mocks.permissions = []
    getTodoCountSpy.mockResolvedValue({ count: 7, sources: { approval: 'ok' } })
    const root = await mountApp()

    expect(root.querySelector('[data-testid="nav-todo-center"]')).toBeNull()
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Round-2 item 5 — no network read on a public route, mirroring App.vue's own
  // `isPublicRoute` suppression (`loadProductFeatures(..., {skipSessionProbe})`
  // and the early return before `fetchPlugins()`).
  //
  // Latent, not live: every route `isPublicRoute` admits today also carries
  // `hideNavbar: true`, so the nav — and therefore the badge — does not render on
  // any of them. This closes the divergence before the first public route with a
  // visible nav makes it reachable.
  // ───────────────────────────────────────────────────────────────────────────
  it('issues no count read on a public route (non-path arm: requiresAuth === false)', async () => {
    mocks.routePath = '/public-thing'
    mocks.routeMeta = { requiresAuth: false }
    getTodoCountSpy.mockResolvedValue({ count: 7, sources: { approval: 'ok' } })
    const root = await mountApp()

    expect(getTodoCountSpy).not.toHaveBeenCalled()
    expect(badgeOf(root)).toBeNull()
    // Positive control that the shell itself DID render here — the absence above is the guard,
    // not a nav that failed to mount.
    expect(Array.from(root.querySelectorAll('a')).map((a) => a.getAttribute('href'))).toContain('/approvals')
  })

  it('issues no count read on /login, and DOES on an ordinary gated route (positive control)', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 7, sources: { approval: 'ok' } })
    mocks.routePath = '/login'
    mocks.routeMeta = {}
    let root = await mountApp()
    expect(getTodoCountSpy).not.toHaveBeenCalled()
    if (app) app.unmount()
    app = null
    container?.remove()
    container = null

    mocks.routePath = '/multitable'
    mocks.routeMeta = { requiresAuth: true }
    root = await mountApp()
    expect(getTodoCountSpy).toHaveBeenCalledTimes(1)
    expect(badgeOf(root)).toBeTruthy()
  })

  // ───────────────────────────────────────────────────────────────────────────
  // Round-2 item 3 — the badge cannot take the app shell down. TWO independent
  // guards, each pinned by its own test so neither can cover for the other:
  //   (a) the try/catch inside the badge around the realtime composable, and
  //   (b) ShellChromeBoundary around the badge in App.vue.
  // ───────────────────────────────────────────────────────────────────────────
  it('(a) a THROWING realtime composable leaves the nav AND the badge intact', async () => {
    mocks.realtimeThrows = true
    getTodoCountSpy.mockResolvedValue({ count: 7, sources: { approval: 'ok' } })
    const root = await mountApp()

    // The throw really happened — otherwise this test asserts nothing.
    expect(realtimeCallCount.value).toBeGreaterThan(0)
    // Shell intact: specific sibling entries, not merely "some markup exists".
    const hrefs = Array.from(root.querySelectorAll('a')).map((a) => a.getAttribute('href'))
    expect(hrefs).toContain('/approvals')
    expect(hrefs).toContain('/settings')
    // …and the badge still renders the fetched count. Losing realtime degrades the badge to
    // "read once on mount"; it does not remove it.
    expect(badgeOf(root)?.textContent?.trim()).toBe('7')
    expect(capturedOnCountsUpdated).toBeNull()
  })

  it('(b) a badge that throws for ANY other reason renders the nav WITHOUT the badge', async () => {
    const throwingSetup = vi.fn(() => { throw new Error('badge component exploded') })
    vi.resetModules()
    vi.doMock('../src/approvals/components/ApprovalTodoBadge.vue', async () => {
      const { defineComponent } = await import('vue')
      return { default: defineComponent({ name: 'ApprovalTodoBadge', props: { label: String }, setup: throwingSetup }) }
    })
    try {
      const root = await mountApp()

      expect(throwingSetup).toHaveBeenCalled()
      const hrefs = Array.from(root.querySelectorAll('a')).map((a) => a.getAttribute('href'))
      expect(hrefs).toContain('/approvals')
      expect(hrefs).toContain('/settings')
      // The 审批中心 link is untouched; only its decoration is gone.
      const link = Array.from(root.querySelectorAll('a')).find((a) => a.getAttribute('href') === '/approvals')
      expect(link!.textContent?.trim()).toBe('审批中心')
      expect(badgeOf(root)).toBeNull()
    } finally {
      vi.doUnmock('../src/approvals/components/ApprovalTodoBadge.vue')
      vi.resetModules()
    }
  })

  // ───────────────────────────────────────────────────────────────────────────
  // 判据 E (代数守卫), todo-center-design-lock v2.14 §5: a logout or an org switch must void any
  // `getTodoCount()` read still in flight for the departing principal. Constructed as a real race
  // (deferred promises resolved in a chosen order), not a sleep — and driven through the REAL
  // `authPrincipal.ts` module (not a mock), the same primitive `useApprovalAdminCapability` already
  // uses for the admin-capability read on this same nav shell.
  //
  // Two bumps, two tests, each isolating the ONE that matters — walking either mutant (delete just
  // that bump) against the OTHER test leaves it green, which is why both exist:
  //   * E1: a session remains, so the transition's OWN read supersedes the stale one — pins
  //     `refresh()`'s own generation bump.
  //   * E2: no session remains, so NOTHING supersedes the in-flight read from the inside — pins the
  //     listener's bump, the one `useApprovalAdminCapability`'s docblock calls out by name (round-7:
  //     "a transition that issues no new read... must still retire the read already in flight").
  // ───────────────────────────────────────────────────────────────────────────
  it('E1 (principal swap, session present): a stale read settling AFTER the transition must not overwrite the count the transition\'s own read fetched', async () => {
    // Dynamically imported, and only AFTER `mountApp()` below: an earlier test in this file
    // ("(b) a badge that throws...") calls `vi.resetModules()` in its `finally`, which replaces
    // the module registry `mountApp()`'s own `await import('../src/App.vue')` resolves against. A
    // STATIC top-of-file import of `notifyAuthPrincipalChange` captured a reference into the OLD
    // registry — calling it would notify listeners on a `Set` the mounted badge never subscribed
    // to, and the transition would silently no-op (measured: the badge's re-read count stayed at 1
    // instead of 2 until this was switched to a dynamic import taken from the current registry).
    localStorage.setItem('auth_token', 'principal-1-token')
    let resolveStale: ((value: { count: number; sources: Record<string, string> }) => void) | null = null
    const stale = new Promise((resolve) => { resolveStale = resolve as typeof resolveStale })
    getTodoCountSpy.mockReturnValueOnce(stale) // the mount-time read; left unresolved for now.

    const root = await mountApp()
    expect(getTodoCountSpy).toHaveBeenCalledTimes(1)
    // Nothing has resolved yet: neither state a genuinely-fetched principal would show.
    expect(badgeOf(root)).toBeNull()
    expect(unavailableBadgeOf(root)).toBeNull()

    // Org switch: a session remains, so the transition issues its own read, which resolves first.
    getTodoCountSpy.mockResolvedValueOnce({ count: 9, sources: { approval: 'ok' } })
    localStorage.setItem('auth_token', 'principal-2-token')
    const { notifyAuthPrincipalChange } = await import('../src/composables/authPrincipal')
    notifyAuthPrincipalChange()
    await flushUi()

    expect(getTodoCountSpy).toHaveBeenCalledTimes(2)
    expect(badgeOf(root)?.textContent?.trim()).toBe('9')

    // The FIRST (stale) read — for the principal that has left — resolves late.
    resolveStale!({ count: 42, sources: { approval: 'ok' } })
    await flushUi()

    // Mutation guard: deleting `refresh()`'s `if (mine !== generation) return` pair makes this red
    // (the badge would flip to 42, the stale value, right here).
    expect(badgeOf(root)?.textContent?.trim()).toBe('9')
    expect(unavailableBadgeOf(root)).toBeNull()
  })

  it('E2 (sign-out, no session): a read still in flight at sign-out must not paint the departed principal\'s count once it resolves', async () => {
    localStorage.setItem('auth_token', 'principal-1-token')
    let resolveStale: ((value: { count: number; sources: Record<string, string> }) => void) | null = null
    const stale = new Promise((resolve) => { resolveStale = resolve as typeof resolveStale })
    getTodoCountSpy.mockReturnValueOnce(stale) // the mount-time read; left unresolved for now.

    const root = await mountApp()
    expect(getTodoCountSpy).toHaveBeenCalledTimes(1)

    // Sign-out: no session remains, so the transition issues NO read of its own (`hasSession()` is
    // false) — the only thing that can retire the read above is the listener's bump.
    for (const key of TOKEN_KEYS) localStorage.removeItem(key)
    // Dynamically imported for the same reason as E1 above — must resolve against the module
    // registry `mountApp()`'s `App.vue` import actually used, not a stale pre-`resetModules()` one.
    const { notifyAuthPrincipalChange } = await import('../src/composables/authPrincipal')
    notifyAuthPrincipalChange()
    await flushUi()
    expect(getTodoCountSpy).toHaveBeenCalledTimes(1) // confirms no re-read was issued.

    // The stale mount-time read resolves AFTER the sign-out.
    resolveStale!({ count: 42, sources: { approval: 'ok' } })
    await flushUi()

    // Mutation guard: deleting the LISTENER's `generation += 1` (keeping `refresh()`'s own bump)
    // makes this red — with no second read ever issued, `refresh()`'s own `mine` still matches the
    // unbumped counter when the stale promise finally settles, and 42 gets painted.
    expect(badgeOf(root)).toBeNull()
    expect(unavailableBadgeOf(root)).toBeNull()
    // Positive control disambiguating WHY nothing rendered: `pendingCount === 0` alone would look
    // identical whether the stale 42 was voided or simply never arrived. No further call happened
    // after the sign-out — the late resolve was the SAME already-in-flight promise settling, not a
    // new read — so the badge's "nothing rendered" state is provably the vote against 42, not a
    // coincidence of an unrelated empty read.
    expect(getTodoCountSpy).toHaveBeenCalledTimes(1)
  })

  function sessionJwt(actor: string, tenantId: string): string {
    const payload = btoa(JSON.stringify({ sub: actor, userId: actor, tenantId, exp: 4_000_000_000 }))
    return `e30.${payload}.sig`
  }

  function stubHealthyTotals(): void {
    getTodoCountSpy.mockImplementation(async ({ sources }) => ({
      count: 8,
      sources: Object.fromEntries(sources.map((source: string) => [source, 'ok'])),
    }))
  }

  async function openWorkMenu(root: HTMLElement, mobile: boolean): Promise<void> {
    if (mobile) {
      root.querySelector<HTMLButtonElement>('.nav-burger')!.click()
      await flushUi()
    }
    await toggleMenu(root)
  }

  function reminderFooter(root: HTMLElement): HTMLElement {
    return root.querySelector('[data-testid="nav-work-center-reminder"]') as HTMLElement
  }

  it.each([
    { failure: 'count', mobile: false, isZh: true, text: '提醒暂不可用' },
    { failure: 'count', mobile: true, isZh: true, text: '提醒暂不可用' },
    { failure: 'settings', mobile: false, isZh: false, text: 'Reminder unavailable' },
    { failure: 'settings', mobile: true, isZh: false, text: 'Reminder unavailable' },
  ])('shows the reminder failure instead of an empty row ($failure, mobile: $mobile, zh: $isZh)', async ({ failure, mobile, isZh, text }) => {
    platformSession(true)
    mocks.isZh = isZh
    stubHealthyTotals()
    if (failure === 'count') {
      fetchPendingCountSpy.mockResolvedValue({ kind: 'error', status: 500 })
      getTaskSettingsSpy.mockResolvedValue({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    } else {
      fetchPendingCountSpy.mockResolvedValue({ kind: 'ok', count: 3 })
      getTaskSettingsSpy.mockResolvedValue({ kind: 'error', status: 503 })
    }
    if (mobile) {
      vi.stubGlobal('matchMedia', (query: string) =>
        Object.assign(new EventTarget(), { matches: query === '(max-width: 768px)' }))
    }
    try {
      const root = await mountApp()
      await openWorkMenu(root, mobile)
      const footer = reminderFooter(root)
      expect(footer.style.display).toBe('')
      expect(footer.querySelector('[data-testid="nav-work-center-reminder-unavailable"]')?.textContent).toBe(text)
      expect(footer.querySelector('[data-testid="nav-work-center-reminder-link"]')).toBeNull()
      if (failure === 'count') expect(footer.textContent).not.toMatch(/\d/)
      expect((footer.querySelector('[data-testid="tasks-todo-badge"]') as HTMLElement).style.display).toBe('none')
    } finally {
      if (mobile) vi.unstubAllGlobals()
    }
  })

  it('shows a settings failure on a phone even when the count is zero', async () => {
    platformSession(true)
    stubHealthyTotals()
    fetchPendingCountSpy.mockResolvedValue({ kind: 'ok', count: 0 })
    getTaskSettingsSpy.mockResolvedValue({ kind: 'error', status: 500 })
    vi.stubGlobal('matchMedia', (query: string) =>
      Object.assign(new EventTarget(), { matches: query === '(max-width: 768px)' }))
    try {
      const root = await mountApp()
      await openWorkMenu(root, true)
      const footer = reminderFooter(root)
      expect(footer.style.display).toBe('')
      expect(footer.querySelector('[data-testid="nav-work-center-reminder-unavailable"]')?.textContent).toBe('提醒暂不可用')
      expect(footer.querySelector('[data-testid="nav-work-center-reminder-link"]')).toBeNull()
    } finally {
      vi.unstubAllGlobals()
    }
  })

  it('keeps a turned-off reminder hidden', async () => {
    platformSession(true)
    stubHealthyTotals()
    fetchPendingCountSpy.mockResolvedValue({ kind: 'ok', count: 0, badgeScope: 'off' })
    getTaskSettingsSpy.mockResolvedValue({ kind: 'error', status: 500 })
    const root = await mountApp()
    await toggleMenu(root)
    const footer = reminderFooter(root)
    expect(footer.style.display).toBe('none')
    expect(footer.querySelector('[data-testid="nav-work-center-reminder-unavailable"]')).toBeNull()
    expect(footer.querySelector('[data-testid="nav-work-center-reminder-link"]')).toBeNull()
  })

  it('does not show a reminder failure before the first open read settles', async () => {
    platformSession(true)
    stubHealthyTotals()
    let opened = false
    let resolveCount!: (value: unknown) => void
    let resolveSettings!: (value: unknown) => void
    fetchPendingCountSpy.mockImplementation(() => opened
      ? new Promise((resolve) => { resolveCount = resolve })
      : Promise.resolve({ kind: 'ok', count: 4 }))
    getTaskSettingsSpy.mockImplementation(() => new Promise((resolve) => { resolveSettings = resolve }))
    const root = await mountApp()
    opened = true
    await toggleMenu(root)
    const footer = reminderFooter(root)
    expect(footer.textContent ?? '').not.toContain('提醒暂不可用')
    expect(footer.querySelector('[data-testid="nav-work-center-reminder-unavailable"]')).toBeNull()
    resolveCount({ kind: 'error', status: 500 })
    resolveSettings({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    await flushUi()
    expect(footer.querySelector('[data-testid="nav-work-center-reminder-unavailable"]')?.textContent).toBe('提醒暂不可用')
    expect(footer.querySelector('[data-testid="nav-work-center-reminder-link"]')).toBeNull()
    expect(footer.textContent).not.toContain('4')
    expect(footer.querySelector('[data-testid="tasks-todo-badge"]')?.getAttribute('data-count')).toBe('')
  })

  it('drops the previous reminder number when a later refresh fails, then shows the new range', async () => {
    vi.useFakeTimers()
    platformSession(true)
    stubHealthyTotals()
    fetchPendingCountSpy.mockResolvedValue({ kind: 'ok', count: 4 })
    getTaskSettingsSpy.mockResolvedValue({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    const root = await mountApp()
    await toggleMenu(root)
    expect(reminderFooter(root).textContent).toContain('仅逾期')
    expect(reminderFooter(root).textContent).toContain('4')
    fetchPendingCountSpy.mockResolvedValue({ kind: 'error', status: 500 })
    await vi.advanceTimersByTimeAsync(60_000)
    await flushUi()
    const failed = reminderFooter(root)
    expect(failed.style.display).toBe('')
    expect(failed.querySelector('[data-testid="nav-work-center-reminder-unavailable"]')?.textContent).toBe('提醒暂不可用')
    expect(failed.querySelector('[data-testid="nav-work-center-reminder-link"]')).toBeNull()
    expect(failed.textContent).not.toContain('4')
    expect(failed.querySelector('[data-testid="tasks-todo-badge"]')?.getAttribute('data-count')).toBe('')
    fetchPendingCountSpy.mockResolvedValue({ kind: 'ok', count: 1 })
    getTaskSettingsSpy.mockResolvedValue({ kind: 'ok', settings: { badgeScope: 'overdue_or_today' } })
    await vi.advanceTimersByTimeAsync(60_000)
    await flushUi()
    const restored = reminderFooter(root)
    expect(restored.querySelector('[data-testid="nav-work-center-reminder-unavailable"]')).toBeNull()
    expect(restored.textContent).toContain('今天到期')
    expect(restored.textContent).toContain('1')
    expect(restored.querySelector('[data-testid="nav-work-center-reminder-link"]')?.getAttribute('href')).toBe('/todo?due=due_now')
  })

  it('replaces the reminder label when a later settings read fails and keeps the new count', async () => {
    vi.useFakeTimers()
    platformSession(true)
    stubHealthyTotals()
    fetchPendingCountSpy.mockResolvedValue({ kind: 'ok', count: 4 })
    getTaskSettingsSpy.mockResolvedValue({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    const root = await mountApp()
    await toggleMenu(root)
    fetchPendingCountSpy.mockResolvedValue({ kind: 'ok', count: 6 })
    getTaskSettingsSpy.mockResolvedValue({ kind: 'error', status: 500 })
    await vi.advanceTimersByTimeAsync(60_000)
    await flushUi()
    const footer = reminderFooter(root)
    expect(footer.querySelector('[data-testid="nav-work-center-reminder-unavailable"]')?.textContent).toBe('提醒暂不可用')
    expect(footer.querySelector('[data-testid="nav-work-center-reminder-link"]')).toBeNull()
    expect(footer.textContent).not.toContain('仅逾期')
    expect(footer.querySelector('[data-testid="tasks-todo-badge"]')?.getAttribute('data-count')).toBe('6')
    expect(footer.textContent).not.toContain('4')
  })

  it('drops a late reminder after an account switch and shows the new read', async () => {
    vi.useFakeTimers()
    platformSession(true)
    stubHealthyTotals()
    let phase: 'first' | 'hold' | 'next' = 'first'
    let releaseCount!: (value: unknown) => void
    let releaseSettings!: (value: unknown) => void
    fetchPendingCountSpy.mockImplementation(() => {
      if (phase === 'hold') return new Promise((resolve) => { releaseCount = resolve })
      if (phase === 'next') return Promise.resolve({ kind: 'error', status: 500 })
      return Promise.resolve({ kind: 'ok', count: 4 })
    })
    getTaskSettingsSpy.mockImplementation(() => {
      if (phase === 'hold') return new Promise((resolve) => { releaseSettings = resolve })
      if (phase === 'next') return Promise.resolve({ kind: 'ok', settings: { badgeScope: 'overdue' } })
      return Promise.resolve({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    })
    const root = await mountApp()
    await toggleMenu(root)
    expect(reminderFooter(root).textContent).toContain('4')
    phase = 'hold'
    await vi.advanceTimersByTimeAsync(60_000)
    phase = 'next'
    localStorage.setItem(TOKEN_KEYS[0], 'viewer-b')
    window.dispatchEvent(new StorageEvent('storage', { key: TOKEN_KEYS[0], newValue: 'viewer-b' }))
    await flushUi()
    releaseCount({ kind: 'ok', count: 99 })
    releaseSettings({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    await flushUi()
    await toggleMenu(root)
    const footer = reminderFooter(root)
    expect(footer.textContent).not.toContain('99')
    expect(footer.querySelector('[data-testid="nav-work-center-reminder-unavailable"]')?.textContent).toBe('提醒暂不可用')
    expect(footer.querySelector('[data-testid="nav-work-center-reminder-link"]')).toBeNull()
  })

  it('drops a late reminder after an organization switch and shows the new range', async () => {
    vi.useFakeTimers()
    platformSession(true)
    localStorage.setItem(TOKEN_KEYS[0], sessionJwt('actor-a', 'org-1'))
    localStorage.setItem('jwt', sessionJwt('actor-a', 'org-1'))
    stubHealthyTotals()
    let phase: 'first' | 'hold' | 'next' = 'first'
    let releaseCount!: (value: unknown) => void
    let releaseSettings!: (value: unknown) => void
    fetchPendingCountSpy.mockImplementation(() => {
      if (phase === 'hold') return new Promise((resolve) => { releaseCount = resolve })
      if (phase === 'next') return Promise.resolve({ kind: 'ok', count: 2 })
      return Promise.resolve({ kind: 'ok', count: 4 })
    })
    getTaskSettingsSpy.mockImplementation(() => {
      if (phase === 'hold') return new Promise((resolve) => { releaseSettings = resolve })
      if (phase === 'next') return Promise.resolve({ kind: 'ok', settings: { badgeScope: 'overdue_or_today' } })
      return Promise.resolve({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    })
    const root = await mountApp()
    await toggleMenu(root)
    expect(reminderFooter(root).textContent).toContain('仅逾期')
    phase = 'hold'
    await vi.advanceTimersByTimeAsync(60_000)
    phase = 'next'
    const next = sessionJwt('actor-a', 'org-2')
    localStorage.setItem(TOKEN_KEYS[0], next)
    localStorage.setItem('jwt', next)
    const { notifyAuthPrincipalChange } = await import('../src/composables/authPrincipal')
    notifyAuthPrincipalChange()
    await flushUi()
    releaseCount({ kind: 'ok', count: 99 })
    releaseSettings({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    await flushUi()
    await toggleMenu(root)
    const footer = reminderFooter(root)
    expect(footer.textContent).not.toContain('99')
    expect(footer.textContent).not.toContain('仅逾期')
    expect(footer.textContent).toContain('今天到期')
    expect(footer.textContent).toContain('2')
    expect(footer.querySelector('[data-testid="nav-work-center-reminder-link"]')?.getAttribute('href')).toBe('/todo?due=due_now')
  })

  it('drops a late reminder after leaving and keeps no timer or listener', async () => {
    vi.useFakeTimers()
    platformSession(true)
    stubHealthyTotals()
    let releaseCount!: (value: unknown) => void
    let releaseSettings!: (value: unknown) => void
    let opened = false
    fetchPendingCountSpy.mockImplementation(() => opened
      ? new Promise((resolve) => { releaseCount = resolve })
      : Promise.resolve({ kind: 'ok', count: 4 }))
    getTaskSettingsSpy.mockImplementation(() => new Promise((resolve) => { releaseSettings = resolve }))
    const root = await mountApp()
    opened = true
    await toggleMenu(root)
    const pendingCalls = fetchPendingCountSpy.mock.calls.length
    const todoCalls = getTodoCountSpy.mock.calls.length
    expect(typeof releaseCount).toBe('function')
    app?.unmount()
    app = null
    container?.remove()
    container = null
    releaseCount({ kind: 'ok', count: 99 })
    releaseSettings({ kind: 'ok', settings: { badgeScope: 'overdue' } })
    window.dispatchEvent(new Event('focus'))
    notifyTasksChanged()
    await flushUi()
    await vi.advanceTimersByTimeAsync(180_000)
    expect(fetchPendingCountSpy).toHaveBeenCalledTimes(pendingCalls)
    expect(getTodoCountSpy).toHaveBeenCalledTimes(todoCalls)
    expect(vi.getTimerCount()).toBe(0)
    expect(root.textContent).not.toContain('99')
    expect(root.querySelector('[data-testid="nav-work-center-reminder-link"]')).toBeNull()
  })
})

// Preload the shell during collection; mountApp keeps its dynamic import for module resets.
await import('../src/App.vue')

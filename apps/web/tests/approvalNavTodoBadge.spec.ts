import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App as VueApp, type Component } from 'vue'
import { TOKEN_KEYS } from '../src/composables/authPrincipal'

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
const realtimeCallCount = { value: 0 }
vi.mock('../src/todo/useTodoCountsRealtime', () => ({
  useTodoCountsRealtime: (options: { onCountsUpdated: CountsCallback }) => {
    realtimeCallCount.value += 1
    // Round-2 item 3: the composable is the one call in the badge's setup that reaches outside the
    // component, and the badge now lives in the APP SHELL — an escaping throw would blank the whole
    // nav, not just the badge.
    if (mocks.realtimeThrows) throw new Error('realtime composable exploded')
    capturedOnCountsUpdated = options.onCountsUpdated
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

// The tasks badge has its own spec and its own network reads; here only its presence in the nav matters.
vi.mock('../src/tasks/TasksTodoBadge.vue', () => ({
  default: { render: () => null },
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
    mocks.plmFocused = false
    mocks.features = []
    capturedOnCountsUpdated = null
    realtimeCallCount.value = 0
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

  // B-2 (todo-center-design-lock v2.14 §2 "前端壳" row: 中心替换/推广该徽标). Before this test, the
  // todo center page (routed at /todo) was reachable only by typing the URL — nothing in the shell
  // linked to it. A SEPARATE nav-link, not a repurposing of the 审批中心 link or the badge's own
  // (non-existent) href, so the P1b "badge is a sibling, never a child" contract the test above
  // pins stays intact — this entry is a peer of `.nav-approvals`, not inside it.
  it('renders a 待办中心 nav-link to /todo, as a PEER of the 审批中心 group (not inside it)', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 0, sources: { approval: 'ok' } })
    const root = await mountApp()

    const todoLink = root.querySelector('[data-testid="nav-todo-center"]')
    expect(todoLink).toBeTruthy()
    expect(todoLink!.getAttribute('href')).toBe('/todo')
    expect(todoLink!.textContent?.trim()).toBe('待办中心')
    // Mutation guard companion to the test above: /todo must NOT have landed inside the
    // `.nav-approvals` flex item (that assertion already pins its link set to exactly ['/approvals']).
    expect(todoLink!.closest('.nav-approvals')).toBeNull()
  })

  it('renders the 待办中心 nav-link in English under the en locale', async () => {
    mocks.isZh = false
    getTodoCountSpy.mockResolvedValue({ count: 0, sources: { approval: 'ok' } })
    const root = await mountApp()

    expect(root.querySelector('[data-testid="nav-todo-center"]')?.textContent?.trim()).toBe('Todo Center')
  })

  it('the badge reads the approval source only', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 2, sources: { approval: 'ok' } })
    await mountApp()

    expect(getTodoCountSpy).toHaveBeenCalledTimes(1)
    expect(getTodoCountSpy).toHaveBeenCalledWith({ sources: ['approval'] })
  })

  it('task access alone shows the 待办中心 link in the platform shell, with no approval badge and no count read', async () => {
    mocks.permissions = ['tasks:read']
    mocks.features = ['tasks']
    const root = await mountApp()

    expect(root.querySelector('[data-testid="nav-todo-center"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="nav-tasks"]')).not.toBeNull()
    expect(badgeOf(root)).toBeNull()
    expect(getTodoCountSpy).not.toHaveBeenCalled()
  })

  it('task access without the tasks feature shows no 待办中心 link', async () => {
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

  it('updates from the realtime counts composable without any further fetch', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 1, sources: { approval: 'ok' } })
    const root = await mountApp()
    expect(badgeOf(root)?.textContent?.trim()).toBe('1')

    const fetchCallsBefore = getTodoCountSpy.mock.calls.length
    expect(capturedOnCountsUpdated).toBeTypeOf('function')
    capturedOnCountsUpdated!({ count: 4, sources: { approval: 'ok' } })
    await flushUi()

    expect(badgeOf(root)?.textContent?.trim()).toBe('4')
    // No-auto-reload discipline: a push moves the number and triggers no additional read.
    expect(getTodoCountSpy.mock.calls.length).toBe(fetchCallsBefore)
  })

  // Mutation guard for `handleCountsUpdated` reusing `applyResult()`: the PRIOR handler set
  // `isUnavailable.value = false` unconditionally on every push, which was itself a second,
  // divergent "is this trustworthy" judgment (the file-level note above names this explicitly).
  // Restoring that unconditional reset makes this test red — a push reporting a source as
  // `unavailable` must render the discriminable state, not the plain numeric badge.
  it('renders the discriminable unavailable state when a realtime push itself reports a source unavailable (mutation guard: push handler must not force isUnavailable=false)', async () => {
    getTodoCountSpy.mockResolvedValue({ count: 1, sources: { approval: 'ok' } })
    const root = await mountApp()
    expect(badgeOf(root)?.textContent?.trim()).toBe('1')

    capturedOnCountsUpdated!({ count: 3, sources: { approval: 'unavailable' } })
    await flushUi()

    expect(unavailableBadgeOf(root)).toBeTruthy()
    expect(badgeOf(root)).toBeNull()
  })

  // 判据 E, push half (sign-out): see `ApprovalTodoBadge.vue`'s file-level note — this closes the
  // sign-out gap left open by the socket never being reconnected on a transition. Mutation guard
  // (P3 hygiene, 2026-09-19: corrected from a stale description — the component does not call
  // `hasSession()` inside `handleCountsUpdated`; the guard is the `acceptPushes` flag, set by the
  // auth-transition listener's own deferred check below): deleting `handleCountsUpdated`'s
  // `if (!acceptPushes) return` makes this red (the badge would repaint '9' after sign-out).
  // Re-run 2026-09-19: `cp` backup → delete that line → `npx vitest run approvalNavTodoBadge` →
  // 1 failed / 22 passed (this test, at the `expect(badgeOf(root)).toBeNull()` assertion right
  // after the push) → `cp` restore → `cmp` byte-identical → 23/23 green again.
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

    capturedOnCountsUpdated!({ count: 9, sources: { approval: 'ok' } })
    await flushUi()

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
})

// Preload the shell during collection; mountApp keeps its dynamic import for module resets.
await import('../src/App.vue')

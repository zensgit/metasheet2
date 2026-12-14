import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, h, nextTick, ref, type App as VueApp, type Component } from 'vue'
import { TOKEN_KEYS } from '../src/composables/authPrincipal'
import { TASKS_SIGNAL_WINDOW_MS } from '../src/tasks/useTasksBadge'

// B-2 phase 2 (todo-center-design-lock v2.14 §4 front-end half) — the 待办中心 page.
//
// Two things this suite exists to pin, in order of how likely they are to regress silently:
//
//   1. GROUPING COMES FROM `sources`, NOT FROM `items`. A source reporting `unavailable`
//      contributes zero items by construction (`pending-source-registry.ts`'s fail-closed catch),
//      so an items-driven render would make that source's group vanish — byte-identical to "this
//      source was checked and had nothing" (`ok` + 0 items). Lock §5 判据 B's negative control
//      names exactly this pair as required to render differently. The `unavailable`/`empty-ok`
//      pair below is the direct test of that; the mutation-guard test drives the point home by
//      constructing a response an items-only reducer would collapse.
//
//   2. 判据 E (代数守卫): a logout or a principal swap must void a `getTodoItems()` read still in
//      flight for the departing principal. Copied WHOLE from `ApprovalTodoBadge.vue`'s mechanism
//      (two independent generation bumps — see that file and `approvalNavTodoBadge.spec.ts`'s E1/E2
//      for why neither bump alone covers both transitions) and driven through the REAL
//      `authPrincipal.ts` module, not a mock, as those tests do.
//   3. REALTIME (B-2 step 8): `todo:counts-updated` triggers the SAME generation-guarded
//      `refresh()` mount and 判据 E already use — the push carries no items (`{ count, sources }`),
//      so there is no cheaper reaction. `useTodoCountsRealtime` is mocked at module level exactly
//      like `approvalNavTodoBadge.spec.ts` mocks it for the badge — the composable's own normalizer
//      and socket lifecycle are exercised for real in `apps/web/tests/todoCountsRealtime.spec.ts`,
//      not here. The sign-out half of 判据 E for the push path (`acceptPushes`) mirrors the badge's
//      own E3 test.
const getTodoItemsSpy = vi.fn()
vi.mock('../src/todo/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/todo/api')>()
  return {
    ...actual,
    getTodoItems: (...args: unknown[]) => getTodoItemsSpy(...args),
  }
})

const quick = vi.hoisted(() => ({
  canWrite: false, get: vi.fn(), post: vi.fn(), viewer: vi.fn(), notify: vi.fn(),
}))
vi.mock('../src/tasks/tasksApi', async importOriginal => ({
  ...await importOriginal<typeof import('../src/tasks/tasksApi')>(),
  getTask: quick.get, completeTask: quick.post,
}))
vi.mock('../src/tasks/tasksBadgeBus', () => ({ notifyTasksChanged: quick.notify }))
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ hasPermission: (code: string) => code !== 'tasks:write' || quick.canWrite, getCurrentUserId: quick.viewer }),
}))
vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({ hasFeature: () => true, isAttendanceFocused: () => false, isPlmWorkbenchFocused: () => false }),
}))

type CountsCallback = (payload: { count: number; sources: Record<string, string> }) => void

let capturedOnCountsUpdated: CountsCallback | null = null
let capturedOnTasksCountsUpdated: (() => void) | null = null
vi.mock('../src/todo/useTodoCountsRealtime', () => ({
  useTodoCountsRealtime: (options: { onCountsUpdated: CountsCallback; onTasksCountsUpdated?: () => void }) => {
    capturedOnCountsUpdated = options.onCountsUpdated
    capturedOnTasksCountsUpdated = options.onTasksCountsUpdated ?? null
    return { reconnect: vi.fn(), disconnect: vi.fn() }
  },
}))

const mocks = vi.hoisted(() => ({ isZh: true }))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref(mocks.isZh ? 'zh-CN' : 'en'),
    isZh: ref(mocks.isZh),
    setLocale: vi.fn(),
  }),
}))

async function flushUi(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

describe('todo center view', () => {
  let app: VueApp<Element> | null = null
  let container: HTMLDivElement | null = null

  beforeEach(() => {
    mocks.isZh = true
    quick.canWrite = false
    getTodoItemsSpy.mockReset()
    getTodoItemsSpy.mockResolvedValue({ items: [], sources: {} })
    capturedOnCountsUpdated = null
    capturedOnTasksCountsUpdated = null
    // 判据 E tests drive `getAuthPrincipalKey()` through real storage — start clean.
    for (const key of TOKEN_KEYS) localStorage.removeItem(key)
  })

  afterEach(() => {
    if (app) app.unmount()
    if (container) container.remove()
    app = null
    container = null
    capturedOnCountsUpdated = null
    capturedOnTasksCountsUpdated = null
    vi.useRealTimers()
    for (const key of TOKEN_KEYS) localStorage.removeItem(key)
    vi.clearAllMocks()
  })

  async function mountView(): Promise<HTMLElement> {
    const { default: TodoCenterView } = await import('../src/todo/views/TodoCenterView.vue')
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(TodoCenterView as Component)
    app.component('router-link', {
      props: ['to'],
      render() {
        return h('a', { href: this.$props.to, 'data-router-link-to': this.$props.to }, this.$slots.default ? this.$slots.default() : [])
      },
    })
    app.mount(container)
    await flushUi()
    return container
  }

  function groupOf(root: HTMLElement, source: string): HTMLElement | null {
    return root.querySelector(`[data-testid="todo-center-group-${source}"]`)
  }

  it('renders an ok source\'s items, each linking to its href', async () => {
    getTodoItemsSpy.mockResolvedValue({
      items: [
        { source: 'approval', id: 'inst-1', title: '请假申请', href: '/approvals/inst-1', updatedAt: '2026-09-18T00:00:00.000Z' },
      ],
      sources: { approval: 'ok' },
    })

    const root = await mountView()
    const group = groupOf(root, 'approval')
    expect(group).not.toBeNull()
    expect(group?.querySelector('[data-testid="todo-center-group-unavailable"]')).toBeNull()
    expect(group?.querySelector('[data-testid="todo-center-group-empty"]')).toBeNull()
    const link = group?.querySelector('[data-testid="todo-center-item"]')
    expect(link?.getAttribute('href')).toBe('/approvals/inst-1')
    expect(link?.textContent).toContain('请假申请')
  })

  it('renders "checked, nothing pending" for an ok source with zero items — NOT the same shape as unavailable', async () => {
    getTodoItemsSpy.mockResolvedValue({ items: [], sources: { approval: 'ok' } })

    const root = await mountView()
    const group = groupOf(root, 'approval')
    expect(group?.querySelector('[data-testid="todo-center-group-empty"]')).not.toBeNull()
    expect(group?.querySelector('[data-testid="todo-center-group-unavailable"]')).toBeNull()
  })

  it('renders "could not check" for an unavailable source — NOT the same shape as ok+0', async () => {
    getTodoItemsSpy.mockResolvedValue({ items: [], sources: { approval: 'unavailable' } })

    const root = await mountView()
    const group = groupOf(root, 'approval')
    expect(group?.querySelector('[data-testid="todo-center-group-unavailable"]')).not.toBeNull()
    expect(group?.querySelector('[data-testid="todo-center-group-empty"]')).toBeNull()
  })

  // H-4 (B-3 polish) — the reworded "could not be checked" copy (real-browser-acceptance-20260920.md
  // item ③): must not name the internal `PendingSourceRegistry` grouping concept ("来源"/"source")
  // the way the pre-polish string did, and must render in the requested locale.
  it('unavailable copy is productized (no internal "source" vocabulary) and locale-aware', async () => {
    getTodoItemsSpy.mockResolvedValue({ items: [], sources: { approval: 'unavailable' } })

    const rootZh = await mountView()
    const zhText = groupOf(rootZh, 'approval')?.querySelector('[data-testid="todo-center-group-unavailable"]')?.textContent
    expect(zhText).toBe('暂时无法查看，请稍后重试')
    expect(zhText).not.toContain('来源')

    // Unmount before remounting under a different locale — `mountView()` doesn't tear down a prior
    // instance itself (every other test in this file calls it exactly once).
    app?.unmount()
    container?.remove()
    mocks.isZh = false
    getTodoItemsSpy.mockResolvedValue({ items: [], sources: { approval: 'unavailable' } })
    const rootEn = await mountView()
    const enText = groupOf(rootEn, 'approval')?.querySelector('[data-testid="todo-center-group-unavailable"]')?.textContent
    expect(enText).toBe("Can't be shown right now — please try again shortly.")
    expect(enText?.toLowerCase()).not.toContain('source')
  })

  it('mutation guard: a response with an unavailable source among ok sources must still render that source\'s own unavailable group (grouping must come from `sources`, not survive as a shape derivable from `items` alone)', async () => {
    getTodoItemsSpy.mockResolvedValue({
      items: [
        { source: 'approval', id: 'inst-1', title: '请假申请', href: '/approvals/inst-1', updatedAt: '2026-09-18T00:00:00.000Z' },
      ],
      sources: { approval: 'ok', comment: 'unavailable' },
    })

    const root = await mountView()
    // The `comment` source contributes ZERO items (fail-closed) yet must still render its own
    // group, discriminably marked unavailable — deleting the `sources`-driven grouping in favor of
    // `[...new Set(items.map(i => i.source))]` makes this group vanish entirely, reddening this
    // assertion (verified by hand: cp the component aside, swap the reducer, run this test alone,
    // cp restore, cmp — the mutant drops from 2 rendered groups to 1).
    expect(groupOf(root, 'approval')).not.toBeNull()
    const commentGroup = groupOf(root, 'comment')
    expect(commentGroup).not.toBeNull()
    expect(commentGroup?.querySelector('[data-testid="todo-center-group-unavailable"]')).not.toBeNull()
  })

  // F-5 closure (real-browser-acceptance-20260920.md): `updatedAt` (always present) and `dueAt`
  // (optional) must actually reach the DOM, not just sit unused on `PendingItem`.
  it('renders updatedAt for every item, and dueAt only when the source supplies one', async () => {
    getTodoItemsSpy.mockResolvedValue({
      items: [
        { source: 'approval', id: 'no-due', title: '无截止单', href: '/approvals/no-due', updatedAt: '2026-09-18T03:04:00.000Z' },
        { source: 'approval', id: 'with-due', title: '有截止单', href: '/approvals/with-due', updatedAt: '2026-09-18T03:04:00.000Z', dueAt: '2026-09-25T00:00:00.000Z' },
      ],
      sources: { approval: 'ok' },
    })

    const root = await mountView()
    const links = Array.from(root.querySelectorAll('[data-testid="todo-center-item"]'))
    const byHref = (href: string) => links.find((el) => el.getAttribute('href') === href)

    const noDue = byHref('/approvals/no-due')
    expect(noDue?.querySelector('[data-testid="todo-center-item-updated-at"]')?.textContent).toContain('更新于')
    expect(noDue?.querySelector('[data-testid="todo-center-item-due-at"]')).toBeNull()

    const withDue = byHref('/approvals/with-due')
    expect(withDue?.querySelector('[data-testid="todo-center-item-updated-at"]')?.textContent).toContain('更新于')
    expect(withDue?.querySelector('[data-testid="todo-center-item-due-at"]')?.textContent).toContain('截止')
  })

  it.each([
    { label: 'an approval with a due date', source: 'approval', dueTime: null },
    { label: 'a timed task with a due date', source: 'task', dueTime: '09:30:00' },
  ])('hides the due line for $label without a due timestamp', async ({ source, dueTime }) => {
    getTodoItemsSpy.mockResolvedValue({
      items: [{ source, id: 'no-instant', title: 'Pending item', href: source === 'task' ? '/tasks/no-instant' : '/approvals/no-instant', updatedAt: '2031-01-01T00:00:00.000Z', dueDate: '2031-01-03', dueTime }],
      sources: { [source]: 'ok' },
    })

    const root = await mountView()
    expect(root.querySelector('[data-testid="todo-center-item-meta"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="todo-center-item-due-at"]')).toBeNull()
  })

  it.each([
    { locale: 'Chinese', isZh: true, dueTime: null, dueAt: '2031-01-04T09:59:59.999Z' },
    { locale: 'English', isZh: false, dueTime: undefined, dueAt: '2031-01-04T09:59:59.999Z' },
    { locale: 'English', isZh: false, dueTime: null, dueAt: undefined },
  ])('shows only the stored all-day date in $locale with due time $dueTime and instant $dueAt', async ({ isZh, dueTime, dueAt }) => {
    mocks.isZh = isZh
    getTodoItemsSpy.mockResolvedValue({
      items: [{ source: 'task', id: 'all-day', title: 'All-day task', href: '/tasks/all-day', updatedAt: '2031-01-01T00:00:00.000Z', dueDate: '2031-01-03', dueTime, dueAt }],
      sources: { task: 'ok' },
    })

    const root = await mountView()
    expect(root.querySelector('[data-testid="todo-center-item-due-at"]')?.textContent)
      .toBe(`${isZh ? '截止' : 'Due'} 2031-01-03`)
  })

  it.each([{ locale: 'Chinese', isZh: true }, { locale: 'English', isZh: false }])('keeps instant formatting for timed tasks, approvals and older responses in $locale', async ({ isZh }) => {
    mocks.isZh = isZh
    const dueAt = '2031-01-03T01:30:00.000Z'
    const common = { title: 'Pending item', updatedAt: '2031-01-01T00:00:00.000Z', dueAt }
    getTodoItemsSpy.mockResolvedValue({
      items: [
        { ...common, source: 'task', id: 'timed', href: '/tasks/timed', dueDate: '2031-01-03', dueTime: '09:30:00' },
        { ...common, source: 'approval', id: 'approval', href: '/approvals/approval' },
        { ...common, source: 'task', id: 'legacy', href: '/tasks/legacy' },
        { ...common, source: 'approval', id: 'approval-date', href: '/approvals/approval-date', dueDate: '2031-01-03', dueTime: null },
      ],
      sources: { task: 'ok', approval: 'ok' },
    })

    const root = await mountView()
    const lines = Array.from(root.querySelectorAll('[data-testid="todo-center-item-due-at"]'))
    expect(lines).toHaveLength(4)
    for (const line of lines) {
      expect(line.textContent).toBe(`${isZh ? '截止' : 'Due'} ${new Date(dueAt).toLocaleString(isZh ? 'zh-CN' : 'en-US')}`)
    }
  })

  it('renders updatedAt/dueAt in English when the locale is en, and passes an unparseable value through unchanged rather than "Invalid Date"', async () => {
    mocks.isZh = false
    getTodoItemsSpy.mockResolvedValue({
      items: [
        { source: 'approval', id: 'bad-date', title: 'Bad date item', href: '/approvals/bad-date', updatedAt: 'not-a-date' },
      ],
      sources: { approval: 'ok' },
    })

    const root = await mountView()
    const link = root.querySelector('[data-testid="todo-center-item"]')
    const updatedText = link?.querySelector('[data-testid="todo-center-item-updated-at"]')?.textContent
    expect(updatedText).toContain('Updated')
    expect(updatedText).not.toContain('Invalid Date')
    expect(updatedText).toContain('not-a-date')
  })

  // Defensive guard, not a live production path today (`PendingItem.updatedAt` is a required
  // string): a future source violating that contract at runtime must not render the literal word
  // "undefined"/"null" — mirrors the class of leak `approvals/detailField.ts`'s `formatDisplayDate`
  // already guards against for unparseable values.
  it('renders nothing (not "Updated undefined") if a future source sends a missing updatedAt', async () => {
    getTodoItemsSpy.mockResolvedValue({
      items: [
        { source: 'approval', id: 'missing-updated-at', title: '缺字段单', href: '/approvals/missing-updated-at', updatedAt: undefined as unknown as string },
      ],
      sources: { approval: 'ok' },
    })

    const root = await mountView()
    const link = root.querySelector('[data-testid="todo-center-item"]')
    const updatedText = link?.querySelector('[data-testid="todo-center-item-updated-at"]')?.textContent
    expect(updatedText).toBe('')
    expect(updatedText).not.toContain('undefined')
  })

  it('renders a view-only pill for actionable:false, and no pill when actionable is absent or true', async () => {
    getTodoItemsSpy.mockResolvedValue({
      items: [
        { source: 'approval', id: 'view-only', title: '仅查看单', href: '/approvals/view-only', updatedAt: '2026-09-18T00:00:00.000Z', actionable: false },
        { source: 'approval', id: 'actionable', title: '可处理单', href: '/approvals/actionable', updatedAt: '2026-09-18T00:00:00.000Z', actionable: true },
        { source: 'approval', id: 'no-notion', title: '无标记单', href: '/approvals/no-notion', updatedAt: '2026-09-18T00:00:00.000Z' },
      ],
      sources: { approval: 'ok' },
    })

    const root = await mountView()
    const links = Array.from(root.querySelectorAll('[data-testid="todo-center-item"]'))
    const byHref = (href: string) => links.find((el) => el.getAttribute('href') === href)

    expect(byHref('/approvals/view-only')?.querySelector('[data-testid="todo-center-item-view-only"]')).not.toBeNull()
    expect(byHref('/approvals/actionable')?.querySelector('[data-testid="todo-center-item-view-only"]')).toBeNull()
    expect(byHref('/approvals/no-notion')?.querySelector('[data-testid="todo-center-item-view-only"]')).toBeNull()
  })

  // P3-6 (gate `impl-gate-B2-round1-20260918.md`): `approvalItemHref` only ever emits
  // `/approvals/<id>` today — these hrefs are synthetic, standing in for a hypothetical future
  // source. The stub `router-link` here is a plain `<a :href>` (see `mountView` above), so this
  // proves the component's OWN predicate fires and withholds the anchor for a non-site-relative
  // href — it does not, and cannot, prove anything about real vue-router's runtime behavior on
  // such a string.
  it('renders a malformed (non-site-relative) href as an inert row, not a link that would silently fail to navigate', async () => {
    getTodoItemsSpy.mockResolvedValue({
      items: [
        { source: 'approval', id: 'off-site', title: '站外地址', href: 'https://evil.example.com/x', updatedAt: '2026-09-18T00:00:00.000Z' },
        { source: 'approval', id: 'protocol-relative', title: '协议相对', href: '//evil.example.com/x', updatedAt: '2026-09-18T00:00:00.000Z' },
        { source: 'approval', id: 'scheme', title: '危险协议', href: 'javascript:alert(1)', updatedAt: '2026-09-18T00:00:00.000Z' },
        { source: 'approval', id: 'ok-one', title: '正常条目', href: '/approvals/ok-one', updatedAt: '2026-09-18T00:00:00.000Z' },
      ],
      sources: { approval: 'ok' },
    })
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {})

    const root = await mountView()
    const group = groupOf(root, 'approval')
    // Assert absence via the stub's own marker (`data-router-link-to`), not merely a missing
    // `data-testid`, so a mutant that keeps the router-link but drops only the testid would still
    // be caught.
    const links = Array.from(group?.querySelectorAll('[data-router-link-to]') ?? [])
    const inertRows = Array.from(group?.querySelectorAll('[data-testid="todo-center-item-unlinkable"]') ?? [])

    expect(links).toHaveLength(1)
    expect(links[0].getAttribute('data-router-link-to')).toBe('/approvals/ok-one')
    expect(inertRows).toHaveLength(3)
    expect(inertRows.map((el) => el.textContent).join('|')).toContain('站外地址')
    expect(inertRows.map((el) => el.textContent).join('|')).toContain('协议相对')
    expect(inertRows.map((el) => el.textContent).join('|')).toContain('危险协议')
    // Not silent: each malformed href is logged, not swallowed.
    expect(errorSpy).toHaveBeenCalledTimes(3)

    errorSpy.mockRestore()
  })

  it('renders a page-level load-failed state (distinct from any per-source unavailable group) when the read throws', async () => {
    getTodoItemsSpy.mockRejectedValue(new Error('network down'))

    const root = await mountView()
    expect(root.querySelector('[data-testid="todo-center-load-failed"]')).not.toBeNull()
    expect(root.querySelector('[data-testid^="todo-center-group-"]')).toBeNull()
  })

  // ───────────────────────────────────────────────────────────────────────────
  // 判据 E (代数守卫) — see file header. Constructed as a real race (deferred promises resolved in
  // a chosen order), not a sleep, through the REAL `authPrincipal.ts` module.
  // ───────────────────────────────────────────────────────────────────────────
  it('E1 (principal swap, session present): a stale read settling AFTER the transition must not overwrite the list the transition\'s own read fetched', async () => {
    localStorage.setItem('auth_token', 'principal-1-token')
    let resolveStale: ((value: { items: unknown[]; sources: Record<string, string> }) => void) | null = null
    const stale = new Promise((resolve) => { resolveStale = resolve as typeof resolveStale })
    getTodoItemsSpy.mockReturnValueOnce(stale)

    const root = await mountView()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
    expect(groupOf(root, 'approval')).toBeNull()

    getTodoItemsSpy.mockResolvedValueOnce({
      items: [{ source: 'approval', id: 'fresh', title: '新会话待办', href: '/approvals/fresh', updatedAt: '2026-09-18T00:00:00.000Z' }],
      sources: { approval: 'ok' },
    })
    localStorage.setItem('auth_token', 'principal-2-token')
    const { notifyAuthPrincipalChange } = await import('../src/composables/authPrincipal')
    notifyAuthPrincipalChange()
    await flushUi()

    expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)
    expect(groupOf(root, 'approval')?.textContent).toContain('新会话待办')

    // The FIRST (stale) read — for the principal that has left — resolves late.
    resolveStale!({
      items: [{ source: 'approval', id: 'stale', title: '旧会话待办', href: '/approvals/stale', updatedAt: '2026-09-18T00:00:00.000Z' }],
      sources: { approval: 'ok' },
    })
    await flushUi()

    // Mutation guard: deleting `refresh()`'s `if (mine !== generation) return` pair makes this red
    // (the list would flip to the stale item right here).
    expect(groupOf(root, 'approval')?.textContent).toContain('新会话待办')
    expect(groupOf(root, 'approval')?.textContent).not.toContain('旧会话待办')
  })

  it('E2 (sign-out, no session): a read still in flight at sign-out must not paint the departed principal\'s list once it resolves', async () => {
    localStorage.setItem('auth_token', 'principal-1-token')
    let resolveStale: ((value: { items: unknown[]; sources: Record<string, string> }) => void) | null = null
    const stale = new Promise((resolve) => { resolveStale = resolve as typeof resolveStale })
    getTodoItemsSpy.mockReturnValueOnce(stale)

    const root = await mountView()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)

    for (const key of TOKEN_KEYS) localStorage.removeItem(key)
    const { notifyAuthPrincipalChange } = await import('../src/composables/authPrincipal')
    notifyAuthPrincipalChange()
    await flushUi()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1) // confirms no re-read was issued (no session).

    resolveStale!({
      items: [{ source: 'approval', id: 'stale', title: '旧会话待办', href: '/approvals/stale', updatedAt: '2026-09-18T00:00:00.000Z' }],
      sources: { approval: 'ok' },
    })
    await flushUi()

    // Mutation guard: deleting the LISTENER's `generation += 1` (keeping `refresh()`'s own bump)
    // makes this red — with no second read ever issued, `refresh()`'s own `mine` still matches the
    // unbumped counter when the stale promise finally settles, and the departed principal's item
    // gets painted.
    expect(groupOf(root, 'approval')).toBeNull()
    expect(root.textContent).not.toContain('旧会话待办')
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
  })

  // ───────────────────────────────────────────────────────────────────────────
  // REALTIME (B-2 step 8) — see file header. `useTodoCountsRealtime` is mocked; its own
  // normalizer/socket lifecycle is exercised for real in `todoCountsRealtime.spec.ts`.
  // ───────────────────────────────────────────────────────────────────────────
  it('re-runs the same generation-guarded refresh on a todo:counts-updated push, rather than judging the pushed payload directly', async () => {
    getTodoItemsSpy.mockResolvedValueOnce({ items: [], sources: { approval: 'ok' } })
    const root = await mountView()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
    expect(groupOf(root, 'approval')?.querySelector('[data-testid="todo-center-group-empty"]')).not.toBeNull()

    getTodoItemsSpy.mockResolvedValueOnce({
      items: [{ source: 'approval', id: 'pushed', title: '推送到达', href: '/approvals/pushed', updatedAt: '2026-09-18T00:00:00.000Z' }],
      sources: { approval: 'ok' },
    })
    expect(capturedOnCountsUpdated).toBeTypeOf('function')
    capturedOnCountsUpdated!({ count: 1, sources: { approval: 'ok' } })
    await flushUi()

    // Mutation guard: the push payload alone carries no items — if `handleCountsUpdated` were
    // changed to paint from the payload instead of calling `refresh()`, this second read would
    // never happen and the list would stay empty.
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)
    expect(groupOf(root, 'approval')?.textContent).toContain('推送到达')
  })

  it('a push landing on the still-open socket after a CONFIRMED sign-out must not issue a new read (mirrors the badge\'s E3)', async () => {
    localStorage.setItem('auth_token', 'principal-1-token')
    getTodoItemsSpy.mockResolvedValueOnce({ items: [], sources: { approval: 'ok' } })
    const root = await mountView()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)

    for (const key of TOKEN_KEYS) localStorage.removeItem(key)
    const { notifyAuthPrincipalChange } = await import('../src/composables/authPrincipal')
    notifyAuthPrincipalChange()
    await flushUi()
    // Sign-out issues no re-read of its own (`hasSession()` is false) — confirms the assertion
    // below reflects the push gate, not a coincidentally-idle refresh.
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
    expect(groupOf(root, 'approval')).toBeNull()

    capturedOnCountsUpdated!({ count: 9, sources: { approval: 'ok' } })
    await flushUi()

    // Mutation guard: deleting `acceptPushes` (or its `= false` assignment on confirmed sign-out)
    // makes this red — the push would trigger a THIRD `getTodoItems()` call for a departed
    // principal.
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
    expect(groupOf(root, 'approval')).toBeNull()
  })

  // ───────────────────────────────────────────────────────────────────────────
  // TASK SOURCE — the group, and the folded refresh on task count signals.
  // ───────────────────────────────────────────────────────────────────────────
  it('renders a task source under the 任务 heading with links to the task pages', async () => {
    getTodoItemsSpy.mockResolvedValue({
      items: [{ source: 'task', id: 'task-1', title: '复核物料', href: '/tasks/task-1', updatedAt: '2026-09-18T00:00:00.000Z' }],
      sources: { task: 'ok' },
    })
    const root = await mountView()

    const group = groupOf(root, 'task')
    expect(group?.querySelector('h2')?.textContent).toBe('任务')
    expect(group?.querySelector('[data-router-link-to="/tasks/task-1"]')?.textContent).toContain('复核物料')
    expect(groupOf(root, 'approval')).toBeNull()
  })

  it('labels the task source in English', async () => {
    mocks.isZh = false
    getTodoItemsSpy.mockResolvedValue({ items: [], sources: { task: 'ok' } })
    const root = await mountView()

    expect(groupOf(root, 'task')?.querySelector('h2')?.textContent).toBe('Tasks')
  })

  // The task source lists at most one task page (100 rows) while its count is not capped, so a task
  // group showing exactly that many rows says so and links to the task page. The line must not promise
  // that every task is there: the task page reads one default page as well.
  function rows(source: string, n: number): Array<Record<string, string>> {
    return Array.from({ length: n }, (_, i) => ({
      source,
      id: `${source}-${i}`,
      title: `${source} ${i}`,
      href: source === 'task' ? `/tasks/${source}-${i}` : `/approvals/${source}-${i}`,
      updatedAt: '2026-09-18T00:00:00.000Z',
    }))
  }

  it('a task group showing 100 rows says at most the 100 most recent are shown and links to the task page', async () => {
    getTodoItemsSpy.mockResolvedValue({ items: rows('task', 100), sources: { task: 'ok' } })
    const root = await mountView()

    const group = groupOf(root, 'task')
    expect(group?.querySelectorAll('[data-testid="todo-center-item"]').length).toBe(100)
    const capped = group?.querySelector('[data-testid="todo-center-group-capped"]')
    expect(capped?.textContent).toContain('最多显示最近更新的 100 条任务。打开任务页')
    expect(capped?.textContent).not.toContain('全部')
    const link = capped?.querySelector('[data-testid="todo-center-group-capped-link"]')
    expect(link?.getAttribute('data-router-link-to')).toBe('/tasks')
    expect(link?.textContent).toBe('打开任务页')
  })

  it('the same line in English', async () => {
    mocks.isZh = false
    getTodoItemsSpy.mockResolvedValue({ items: rows('task', 100), sources: { task: 'ok' } })
    const root = await mountView()

    const capped = groupOf(root, 'task')?.querySelector('[data-testid="todo-center-group-capped"]')
    expect(capped?.textContent).toContain('Showing at most the 100 most recently updated tasks.')
    expect(capped?.textContent).not.toMatch(/\ball\b/i)
    expect(capped?.querySelector('[data-router-link-to="/tasks"]')?.textContent).toBe('Open the Tasks page')
  })

  it('a task group showing 99 rows has no such line', async () => {
    getTodoItemsSpy.mockResolvedValue({ items: rows('task', 99), sources: { task: 'ok' } })
    const root = await mountView()

    const group = groupOf(root, 'task')
    expect(group?.querySelectorAll('[data-testid="todo-center-item"]').length).toBe(99)
    expect(group?.querySelector('[data-testid="todo-center-group-capped"]')).toBeNull()
  })

  it('the approval group never shows the line, even with 100 rows', async () => {
    getTodoItemsSpy.mockResolvedValue({
      items: [...rows('approval', 100), ...rows('task', 1)],
      sources: { approval: 'ok', task: 'ok' },
    })
    const root = await mountView()

    const approvals = groupOf(root, 'approval')
    expect(approvals?.querySelectorAll('[data-testid="todo-center-item"]').length).toBe(100)
    expect(approvals?.querySelector('[data-testid="todo-center-group-capped"]')).toBeNull()
    expect(root.querySelector('[data-testid="todo-center-group-capped"]')).toBeNull()
  })

  it('folds the task signals inside one window into one read, none before it closes', async () => {
    await mountView()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
    vi.useFakeTimers()

    capturedOnTasksCountsUpdated!()
    capturedOnTasksCountsUpdated!()
    capturedOnTasksCountsUpdated!()
    await flushUi()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(TASKS_SIGNAL_WINDOW_MS - 1)
    await flushUi()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)

    vi.advanceTimersByTime(1)
    await flushUi()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)

    // The next signal opens a new window.
    capturedOnTasksCountsUpdated!()
    vi.advanceTimersByTime(TASKS_SIGNAL_WINDOW_MS)
    await flushUi()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(3)
  })

  it('a window still open at unmount issues no read', async () => {
    await mountView()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
    vi.useFakeTimers()

    capturedOnTasksCountsUpdated!()
    app!.unmount()
    app = null
    vi.advanceTimersByTime(TASKS_SIGNAL_WINDOW_MS)
    await flushUi()

    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
  })

  it('after a confirmed sign-out, an open window and a later task signal issue no read', async () => {
    localStorage.setItem('auth_token', 'principal-1-token')
    await mountView()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
    vi.useFakeTimers()

    capturedOnTasksCountsUpdated!()
    for (const key of TOKEN_KEYS) localStorage.removeItem(key)
    const { notifyAuthPrincipalChange } = await import('../src/composables/authPrincipal')
    notifyAuthPrincipalChange()
    await flushUi()

    vi.advanceTimersByTime(TASKS_SIGNAL_WINDOW_MS)
    await flushUi()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)

    capturedOnTasksCountsUpdated!()
    vi.advanceTimersByTime(TASKS_SIGNAL_WINDOW_MS)
    await flushUi()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
  })

  describe('personal task completion', () => {
    const item = { source: 'task', id: 'tsk_1', title: 'Review', href: '/tasks/tsk_1', updatedAt: '2026-12-10T00:00:00Z' }
    const list = { sources: { task: 'ok' }, items: [item] }
    const detail = {
      ...item, canComplete: true, status: 'open', version: 3, completionMode: 'all',
      assignees: [{ userId: 'me', completedAt: null }, { userId: 'other', completedAt: null }],
    }
    const selector = '[data-testid="todo-quick-complete"]'
    const button = (root: HTMLElement) => root.querySelector<HTMLButtonElement>(selector)!
    const confirm = (root: HTMLElement) => root.querySelector<HTMLButtonElement>('[data-testid="todo-quick-confirm"]')!
    const notice = (root: HTMLElement) => root.querySelector('[data-testid="todo-quick-notice"]')

    beforeEach(() => {
      localStorage.setItem(TOKEN_KEYS[0], 'session-one')
      quick.canWrite = true
      getTodoItemsSpy.mockResolvedValue(list)
      quick.get.mockReset().mockResolvedValue({ kind: 'ok', task: detail })
      quick.post.mockReset().mockResolvedValue({ kind: 'ok', done: false })
      quick.viewer.mockReset().mockResolvedValue('me')
    })

    it.each([
      ['late detail', 'missing'], ['confirmation', 'missing'],
      ['late detail', 'denied'], ['confirmation', 'denied'],
      ['late detail', 'unavailable'], ['confirmation', 'unavailable'],
    ])('retires a %s when the task source is %s', async (scenario, access) => {
      let finish!: (value: unknown) => void
      if (scenario === 'late detail') {
        quick.get.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      } else {
        quick.get.mockResolvedValueOnce({ kind: 'ok', task: { ...detail, completionMode: 'any' } })
      }
      const root = await mountView()
      button(root).click()
      await flushUi(10)
      expect(quick.get).toHaveBeenCalledTimes(1)
      if (scenario === 'confirmation') expect(confirm(root)).not.toBeNull()

      if (access === 'denied') {
        getTodoItemsSpy.mockRejectedValueOnce(new Error('HTTP 403'))
      } else {
        const sources = access === 'missing' ? { approval: 'ok' } : { task: 'unavailable' }
        getTodoItemsSpy.mockResolvedValueOnce({ items: [], sources })
      }
      capturedOnCountsUpdated!({ count: 0, sources: { approval: 'ok' } })
      await flushUi(8)
      expect(root.querySelector('a[href="/tasks/tsk_1"]')).toBeNull()

      capturedOnCountsUpdated!({ count: 1, sources: { task: 'ok' } })
      await flushUi(8)
      if (scenario === 'late detail') finish({ kind: 'ok', task: detail })
      await flushUi(10)
      expect(quick.post).not.toHaveBeenCalled()
      expect(confirm(root)).toBeNull()
      expect(button(root).disabled).toBe(false)
    })

    it('keeps details separate and reloads personal pending even if the team is not done', async () => {
      const root = await mountView()
      expect(button(root).closest('a')).toBeNull()
      getTodoItemsSpy.mockResolvedValue({ sources: { task: 'ok' }, items: [] })
      button(root).click()
      button(root).click()
      await flushUi(12)
      expect(quick.get).toHaveBeenCalledTimes(1)
      expect(quick.post).toHaveBeenCalledTimes(1)
      expect(quick.post).toHaveBeenCalledWith(item.id, {
        pending: { version: 3, completionMode: 'all' }, assertSession: expect.any(Function),
      })
      expect(quick.notify).toHaveBeenCalledTimes(1)
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)
      expect(button(root)).toBeNull()
      expect(notice(root)?.textContent).toContain('已完成')
    })

    it('does not offer a quick action for read-only, view-only or mismatched entries', async () => {
      quick.canWrite = false
      const root = await mountView()
      expect(button(root)).toBeNull()
      quick.canWrite = true
      getTodoItemsSpy.mockResolvedValue({
        sources: { task: 'ok', approval: 'ok' },
        items: [
          { ...item, actionable: false },
          { ...item, id: 'tsk_2' },
          { ...item, source: 'approval', href: '/approvals/tsk_1', actionable: true },
        ],
      })
      capturedOnCountsUpdated?.({ count: 3, sources: { task: 'ok', approval: 'ok' } })
      await flushUi()
      expect(button(root)).toBeNull()
      expect(quick.get).not.toHaveBeenCalled()
    })

    it.each([
      { canComplete: false }, { id: 'other' }, { status: 'done' }, { title: 'renamed' }, { version: undefined },
      { assignees: [{ userId: 'other', completedAt: null }] },
      { assignees: [{ userId: 'me', completedAt: '2026-12-10T00:00:00Z' }] },
    ])('does not submit a stale assignment %j', async override => {
      quick.get.mockResolvedValue({ kind: 'ok', task: { ...detail, ...override } })
      const root = await mountView()
      button(root).click()
      await flushUi(12)
      expect(quick.post).not.toHaveBeenCalled()
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)
      expect(notice(root)?.textContent).not.toContain('已完成')
    })

    it.each([
      { kind: 'forbidden' }, { kind: 'not_found' }, { kind: 'error', status: 409 },
      { kind: 'error', status: 422 }, { kind: 'error', status: 0 },
    ])('never automatically repeats a rejected or uncertain write %j', async failure => {
      quick.post.mockResolvedValue(failure)
      const root = await mountView()
      button(root).click()
      await flushUi(12)
      expect(quick.post).toHaveBeenCalledTimes(1)
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)
      expect(notice(root)?.textContent).toBeTruthy()
      expect(notice(root)?.textContent).not.toContain('已完成')
    })

    it('confirms any-mode completion inline and reads again before completing everyone', async () => {
      quick.get.mockResolvedValue({ kind: 'ok', task: { ...detail, completionMode: 'any' } })
      const root = await mountView()
      button(root).click()
      await flushUi(10)
      expect(quick.post).not.toHaveBeenCalled()
      expect(button(root)).toBeNull()
      expect(confirm(root).textContent).toContain('完成整项任务')
      root.querySelector<HTMLButtonElement>('[data-testid="todo-quick-cancel"]')!.click()
      expect(quick.post).not.toHaveBeenCalled()
      await flushUi()
      button(root).click()
      await flushUi(10)
      expect(quick.post).not.toHaveBeenCalled()
      confirm(root).click()
      await flushUi(10)
      expect(quick.get).toHaveBeenCalledTimes(3)
      expect(quick.post).toHaveBeenCalledTimes(1)
      expect(quick.post).toHaveBeenCalledWith(item.id, {
        pending: { version: 3, completionMode: 'any' }, assertSession: expect.any(Function),
      })
    })

    it.each([{ completionMode: 'any', version: 4 }, { completionMode: 'all' }])('invalidates confirmation after %j', async update => {
      quick.get.mockResolvedValueOnce({ kind: 'ok', task: { ...detail, completionMode: 'any' } })
        .mockResolvedValueOnce({ kind: 'ok', task: { ...detail, ...update } })
      const root = await mountView()
      const first = button(root)
      first.click()
      await flushUi(10)
      expect(first.isConnected).toBe(false)
      first.click()
      await flushUi()
      expect(quick.post).not.toHaveBeenCalled()
      confirm(root).click()
      await flushUi(10)
      expect(quick.post).not.toHaveBeenCalled()
      expect(notice(root)?.textContent).not.toContain('已完成')
    })

    it('ignores a late write response after a role switch, without releasing the next action', async () => {
      let release!: (value: unknown) => void
      let releaseNext!: (value: unknown) => void
      quick.post.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
        .mockReturnValueOnce(new Promise(resolve => { releaseNext = resolve }))
      const root = await mountView()
      button(root).click()
      await flushUi(10)
      const first = quick.post.mock.calls[0][1]
      window.dispatchEvent(new StorageEvent('storage', { key: 'user_roles' }))
      await flushUi()
      button(root).click()
      await flushUi(10)
      expect(first.assertSession).toThrow()
      release({ kind: 'ok', done: true })
      await flushUi()
      expect(quick.notify).not.toHaveBeenCalled()
      expect(notice(root)).toBeNull()
      expect(button(root).disabled).toBe(true)
      releaseNext({ kind: 'ok', done: true })
      await flushUi(10)
      expect(quick.notify).toHaveBeenCalledTimes(1)
      expect(button(root).disabled).toBe(false)
    })

    it('honors a successful write when the follow-up read fails and never invents an empty list', async () => {
      const root = await mountView()
      getTodoItemsSpy.mockRejectedValueOnce(new Error('offline'))
      button(root).click()
      await flushUi(12)
      expect(quick.post).toHaveBeenCalledTimes(1)
      expect(notice(root)?.textContent).toContain('已完成')
      expect(root.querySelector('[data-testid="todo-center-load-failed"]')).not.toBeNull()
      expect(root.querySelector('[data-testid="todo-center-group-empty"]')).toBeNull()
    })

    it('retires an old request even if the next viewer sees the same task id', async () => {
      let release!: (value: unknown) => void
      quick.get.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
      const root = await mountView()
      button(root).click()
      await flushUi()
      const guard = quick.get.mock.calls[0][1]
      localStorage.setItem(TOKEN_KEYS[0], 'session-two')
      window.dispatchEvent(new StorageEvent('storage', { key: TOKEN_KEYS[0] }))
      await flushUi()
      expect(guard).toThrow()
      release({ kind: 'ok', task: detail })
      await flushUi(10)
      expect(quick.post).not.toHaveBeenCalled()
      expect(notice(root)).toBeNull()
      expect(button(root).disabled).toBe(false)
    })

    it('blocks an in-flight detail read when write access is withdrawn', async () => {
      const root = await mountView()
      button(root).click()
      quick.canWrite = false
      window.dispatchEvent(new StorageEvent('storage', { key: 'user_permissions' }))
      await flushUi(10)
      expect(quick.post).not.toHaveBeenCalled()
      expect(button(root)).toBeNull()
      expect(notice(root)).toBeNull()
    })
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { computed, createApp, defineComponent, h, nextTick, ref, type App as VueApp, type Component } from 'vue'
import { createMemoryHistory, createRouter, isNavigationFailure, NavigationFailureType, type Router } from 'vue-router'
import type { PendingItem } from '../src/todo/api'
import { cameFromTodo, installTodoReturn, rememberTodoPosition, takeTodoPosition, type TodoPosition } from '../src/todo/todoReturn'
import { compareTodoItems } from '../src/todo/todoSort'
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
const getTaskPageSpy = vi.fn()
vi.mock('../src/todo/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/todo/api')>()
  return {
    ...actual,
    getTodoItems: (...args: unknown[]) => getTodoItemsSpy(...args),
    getTodoTaskPage: (...args: unknown[]) => getTaskPageSpy(...args),
  }
})

const quick = vi.hoisted(() => ({
  canWrite: false, enabled: true, focused: false,
  create: vi.fn(), get: vi.fn(), post: vi.fn(), viewer: vi.fn(), notify: vi.fn(),
}))
// Company-zone display (2026-12-17): attendance todo items. `attendanceRead` gates the company-zone
// read; the device zone is pinned so the fallback text does not follow the host zone.
const zoneMocks = vi.hoisted(() => ({
  attendanceRead: true,
  deviceZone: 'America/New_York' as string | null,
  deviceZoneReads: 0,
  rowLabels: 0,
  listApprovals: vi.fn(),
  realListApprovals: undefined as unknown as typeof import('../src/approvals/api').listApprovals,
}))
// `approvals/api.ts` reads this once at load; without it the real `listApprovals` answers from its
// dev mock data and never reaches `fetch`.
vi.hoisted(() => { (globalThis as { __APPROVAL_MOCK__?: boolean }).__APPROVAL_MOCK__ = false })
vi.mock('../src/approvals/api', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/approvals/api')>()
  zoneMocks.realListApprovals = actual.listApprovals
  return { ...actual, listApprovals: (...args: unknown[]) => zoneMocks.listApprovals(...args) }
})
vi.mock('../src/views/attendance/attendanceCompanyZoneDisplay', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/views/attendance/attendanceCompanyZoneDisplay')>()
  return {
    ...actual,
    readDeviceTimezone: () => { zoneMocks.deviceZoneReads += 1; return zoneMocks.deviceZone },
    formatAttendanceRowInstant: (...args: Parameters<typeof actual.formatAttendanceRowInstant>) => {
      zoneMocks.rowLabels += 1
      return actual.formatAttendanceRowInstant(...args)
    },
  }
})
vi.mock('../src/tasks/tasksApi', async importOriginal => ({
  ...await importOriginal<typeof import('../src/tasks/tasksApi')>(),
  createTask: quick.create, getTask: quick.get, completeTask: quick.post,
}))
vi.mock('../src/tasks/tasksBadgeBus', () => ({ notifyTasksChanged: quick.notify }))
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({
    hasPermission: (code: string) => code === 'attendance:read' ? zoneMocks.attendanceRead : (code !== 'tasks:write' || quick.canWrite),
    getCurrentUserId: quick.viewer,
  }),
}))
vi.mock('../src/stores/featureFlags', () => ({
  useFeatureFlags: () => ({ hasFeature: () => quick.enabled, isAttendanceFocused: () => quick.focused, isPlmWorkbenchFocused: () => false }),
}))

type CountsCallback = (payload: { count: number; sources: Record<string, string> }) => void

let capturedOnCountsUpdated: CountsCallback | null = null
let capturedOnTasksCountsUpdated: (() => void) | null = null
let capturedOnReconnected: (() => void) | null = null
vi.mock('../src/todo/useTodoCountsRealtime', () => ({
  useTodoCountsRealtime: (options: { onCountsUpdated: CountsCallback; onTasksCountsUpdated?: () => void; onReconnected?: () => void }) => {
    capturedOnCountsUpdated = options.onCountsUpdated
    capturedOnTasksCountsUpdated = options.onTasksCountsUpdated ?? null
    capturedOnReconnected = options.onReconnected ?? null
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
    quick.enabled = true
    quick.focused = false
    zoneMocks.attendanceRead = true
    zoneMocks.deviceZone = 'America/New_York'
    zoneMocks.deviceZoneReads = 0
    zoneMocks.rowLabels = 0
    zoneMocks.listApprovals.mockReset().mockResolvedValue({ data: [], total: 0 })
    getTodoItemsSpy.mockReset()
    getTaskPageSpy.mockReset()
    getTodoItemsSpy.mockResolvedValue({ items: [], sources: {} })
    capturedOnCountsUpdated = null
    capturedOnTasksCountsUpdated = null
    capturedOnReconnected = null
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
    capturedOnReconnected = null
    vi.useRealTimers()
    for (const key of TOKEN_KEYS) localStorage.removeItem(key)
    vi.clearAllMocks()
  })

  async function mountView(dueLink?: string): Promise<HTMLElement> {
    const { default: TodoCenterView } = await import('../src/todo/views/TodoCenterView.vue')
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp(TodoCenterView as Component, { dueLink })
    app.component('RouterLink', defineComponent({
      props: { to: { type: String, required: true } },
      render() {
        return h('a', { href: this.$props.to, 'data-router-link-to': this.$props.to }, this.$slots.default ? this.$slots.default() : [])
      },
    }))
    app.mount(container)
    await flushUi()
    return container
  }

  function groupOf(root: HTMLElement, source: string): HTMLElement | null {
    return root.querySelector(`[data-testid="todo-center-group-${source}"]`)
  }

  async function search(root: HTMLElement, value: string): Promise<void> {
    const field = root.querySelector<HTMLInputElement>('[data-testid="todo-search"]')!
    field.value = value
    field.dispatchEvent(new Event('input'))
    await flushUi()
  }

  it.each(['/approvals/one', '/tasks/two'])('restores only a clicked detail in the same session via %s', async (href) => {
    const { createRouter, createMemoryHistory } = await import('vue-router')
    const { installTodoReturn, cameFromTodo, takeTodoPosition } = await import('../src/todo/todoReturn')
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/todo', name: 'todo-center', component: {} },
        { path: '/tasks/:id', name: 'task-detail', component: {} },
        { path: '/approvals/:id', name: 'approval-detail', component: {} },
      ],
    })
    localStorage.setItem(TOKEN_KEYS[0], 'session-one')
    const stop = installTodoReturn(router)
    try {
      await router.push(href)
      expect(cameFromTodo(href)).toBe(false)
      await router.push('/todo')
      getTodoItemsSpy.mockResolvedValue({
        items: [{ source: 'task', id: 'row', href, title: 'One', updatedAt: '2030-01-01T00:00:00Z' }],
        sources: { task: 'ok' },
      })
      const root = await mountView()
      root.classList.add('app-main')
      await search(root, 'On')
      root.scrollTop = 317
      const link = root.querySelector('[data-testid="todo-center-item"]')!
      const click = (ctrlKey = false) => {
        const event = new MouseEvent('click', { bubbles: true, cancelable: true, ctrlKey })
        link.addEventListener('click', e => e.preventDefault(), { once: true })
        link.dispatchEvent(event)
      }

      click()
      await router.push('/tasks/different')
      expect(cameFromTodo('/tasks/different')).toBe(false)
      expect(cameFromTodo(href)).toBe(false)
      await router.push('/todo')
      expect(takeTodoPosition()).toBeNull()

      click(true)
      await router.push(href)
      expect(cameFromTodo(href)).toBe(false)
      await router.push('/todo')
      click()
      await router.push(href)
      expect(cameFromTodo(href)).toBe(true)
      expect(cameFromTodo(href + '?source=other')).toBe(false)
      await router.push('/todo')
      expect(takeTodoPosition()).toEqual({ scrollTop: 317, source: 'all', sort: 'updated', page: 1, query: 'On' })
      expect(takeTodoPosition()).toBeNull()

      click()
      await router.push(href)
      await router.push('/tasks/other')
      expect(cameFromTodo('/tasks/other')).toBe(false)
      await router.push('/todo')
      expect(takeTodoPosition()).toBeNull()

      click()
      await router.push(href)
      const cachedOrigin = computed(() => cameFromTodo(href))
      expect(cachedOrigin.value).toBe(true)
      localStorage.setItem(TOKEN_KEYS[0], 'session-two')
      window.dispatchEvent(new StorageEvent('storage', { key: TOKEN_KEYS[0] }))
      expect(cachedOrigin.value).toBe(false)
      expect(cameFromTodo(href)).toBe(false)
      await router.push('/todo')
      expect(takeTodoPosition()).toBeNull()
    } finally {
      stop()
    }
  })

  describe('return to My to-dos', () => {
    const task = '/tasks/t1'
    const first: TodoPosition = { scrollTop: 31, query: '', source: 'all', sort: 'updated', page: 1 }
    const second: TodoPosition = { scrollTop: 317, query: 'Task', source: 'task', sort: 'due', page: 2 }
    let router: Router
    let stop: () => void

    beforeEach(async () => {
      router = createRouter({
        history: createMemoryHistory(),
        routes: [
          { path: '/todo', name: 'todo-center', component: {} },
          { path: '/tasks/:id', name: 'task-detail', component: {} },
        ],
      })
      stop = installTodoReturn(router)
      await router.push('/todo')
    })

    afterEach(() => stop())

    async function holdTask(href: string, position: TodoPosition | null) {
      let release!: (error?: Error) => void
      const stopGuard = router.beforeEach(() => new Promise<void>((resolve, reject) => {
        release = error => error ? reject(error) : resolve()
      }))
      if (position) rememberTodoPosition(href, position)
      const done = router.push(href)
      await vi.waitFor(() => expect(release).toBeDefined())
      stopGuard()
      return { done, release }
    }

    async function navigateTwice(firstHref: string, secondPosition: TodoPosition | null, order: number[]) {
      const navigations = [await holdTask(firstHref, first), await holdTask(task, secondPosition)]
      for (const index of order) {
        navigations[index].release()
        await navigations[index].done
      }
      expect(isNavigationFailure(await navigations[0].done, NavigationFailureType.cancelled)).toBe(true)
      expect(await navigations[1].done).toBeUndefined()
    }

    it.each([
      ['same task twice, first click settles first', task, [0, 1]],
      ['same task twice, first click settles last', task, [1, 0]],
      ['another task first, first click settles first', '/tasks/t2', [0, 1]],
      ['another task first, first click settles last', '/tasks/t2', [1, 0]],
    ])('restores the position of the second click once (%s)', async (_name, href, order) => {
      await navigateTwice(href, second, order)
      expect(cameFromTodo(task)).toBe(true)
      expect(takeTodoPosition()).toBeNull()
      await router.push('/todo')
      expect(takeTodoPosition()).toEqual(second)
      expect(takeTodoPosition()).toBeNull()
    })

    it.each([
      ['click settles first', [0, 1]],
      ['click settles last', [1, 0]],
    ])('does not give a replaced click to another navigation to the same task (%s)', async (_name, order) => {
      await navigateTwice(task, null, order)
      expect(cameFromTodo(task)).toBe(false)
      await router.push('/todo')
      expect(takeTodoPosition()).toBeNull()
    })

    it('forgets the click on a retry after a guard throws', async () => {
      const stopErrors = router.onError(() => {})
      const click = await holdTask(task, first)
      click.release(new Error('guard failed'))
      await expect(click.done).rejects.toThrow('guard failed')
      stopErrors()
      expect(await router.push(task)).toBeUndefined()
      expect(cameFromTodo(task)).toBe(false)
    })

    it('forgets an in-flight click on a session reset with the same signature', async () => {
      const { notifyAuthPrincipalChange } = await import('../src/composables/authPrincipal')
      const click = await holdTask(task, first)
      notifyAuthPrincipalChange()
      click.release()
      expect(await click.done).toBeUndefined()
      expect(cameFromTodo(task)).toBe(false)
      await router.push('/todo')
      expect(takeTodoPosition()).toBeNull()
    })

    it('rejects a changed session at arrival even before a storage event', async () => {
      const click = await holdTask(task, first)
      localStorage.setItem(TOKEN_KEYS[0], 'session-two')
      click.release()
      expect(await click.done).toBeUndefined()
      // Restore the original signature so the check on read cannot hide a stale click.
      localStorage.removeItem(TOKEN_KEYS[0])
      expect(cameFromTodo(task)).toBe(false)
    })

    it('discards an unclaimed click on a duplicate navigation', async () => {
      rememberTodoPosition(task, first)
      expect(isNavigationFailure(await router.push('/todo'), NavigationFailureType.duplicated)).toBe(true)
      await router.push(task)
      expect(cameFromTodo(task)).toBe(false)
    })

    it('keeps the current return on duplicate and aborted navigations', async () => {
      rememberTodoPosition(task, first)
      await router.push(task)
      expect(isNavigationFailure(await router.push(task), NavigationFailureType.duplicated)).toBe(true)
      expect(cameFromTodo(task)).toBe(true)
      const unblock = router.beforeEach(() => false)
      expect(isNavigationFailure(await router.push('/todo'), NavigationFailureType.aborted)).toBe(true)
      expect(cameFromTodo(task)).toBe(true)
      unblock()
      await router.push('/todo')
      expect(takeTodoPosition()).toEqual(first)
    })

    it('lets a reinstalled hook claim the next click', async () => {
      stop()
      stop = installTodoReturn(router)
      rememberTodoPosition(task, first)
      await router.push(task)
      expect(cameFromTodo(task)).toBe(true)
    })
  })

  it.each([false, true])('restores the remounted list only after a same-session refresh (switch %s)', async (switchSession) => {
    const { createRouter, createMemoryHistory } = await import('vue-router')
    const { installTodoReturn, rememberTodoPosition } = await import('../src/todo/todoReturn')
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/todo', name: 'todo-center', component: {} },
        { path: '/tasks/:id', name: 'task-detail', component: {} },
      ],
    })
    localStorage.setItem(TOKEN_KEYS[0], 'viewer-a')
    const stop = installTodoReturn(router)
    try {
      await router.push('/todo')
      rememberTodoPosition('/tasks/x', { scrollTop: 317, source: 'task', sort: 'due', page: 1, query: 'task' })
      await router.push('/tasks/x')
      await router.push('/todo')
      let finish!: (value: unknown) => void
      getTodoItemsSpy.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      const root = await mountView()
      root.classList.add('app-main')
      expect(root.scrollTop).toBe(0)
      if (switchSession) localStorage.setItem(TOKEN_KEYS[0], 'viewer-b')
      finish({ items: rows('task', 2), sources: { task: 'ok' } })
      await flushUi()
      expect(root.scrollTop).toBe(switchSession ? 0 : 317)
      expect(root.querySelectorAll('[data-testid="todo-center-item"]')).toHaveLength(switchSession ? 0 : 2)
    } finally {
      stop()
    }
  })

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
  it('keeps background loading out of the layout after rows have rendered', async () => {
    let finishInitial!: (value: unknown) => void
    getTodoItemsSpy.mockReturnValueOnce(new Promise(resolve => { finishInitial = resolve }))
    const root = await mountView()
    const initial = root.querySelector<HTMLElement>('[data-testid="todo-center-loading"]')!
    expect(initial.textContent).toBe('加载中…')
    expect(initial.classList).not.toContain('todo-center__status--background')

    const response = { items: rows('approval', 1), sources: { approval: 'ok' } }
    finishInitial(response)
    await flushUi()
    expect(root.querySelector('[data-testid="todo-center-item"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="todo-center-loading"]')).toBeNull()

    let finishRefresh!: (value: unknown) => void
    getTodoItemsSpy.mockReturnValueOnce(new Promise(resolve => { finishRefresh = resolve }))
    capturedOnCountsUpdated!({ count: 1, sources: { approval: 'ok' } })
    await flushUi()
    const background = root.querySelector<HTMLElement>('[data-testid="todo-center-loading"]')!
    expect(background.textContent).toBe('加载中…')
    expect(background.getAttribute('role')).toBe('status')
    expect(background.classList).toContain('todo-center__status--background')
    expect(root.querySelector('[data-testid="todo-center-item"]')).not.toBeNull()

    finishRefresh(response)
    await flushUi()
    expect(root.querySelector('[data-testid="todo-center-loading"]')).toBeNull()
    expect(root.querySelector('[data-testid="todo-center-item"]')).not.toBeNull()
  })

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

  it('refreshes a task-only search into mixed sources after reconnect without a following event', async () => {
    vi.useFakeTimers()
    const oldTask = { ...rows('task', 1)[0], title: 'Needle old' }
    const freshTask = { ...rows('task', 1)[0], id: 'task-fresh', href: '/tasks/task-fresh', title: 'Needle fresh' }
    const approval = { ...rows('approval', 1)[0], title: 'Needle approval' }
    getTodoItemsSpy.mockResolvedValueOnce({ items: [oldTask], sources: { task: 'ok' } })
      .mockResolvedValueOnce({ items: [freshTask, approval], sources: { task: 'ok', approval: 'ok' } })
    const root = await mountView()
    await search(root, 'needle')
    expect(root.querySelector('a[href="/tasks/task-0"]')).not.toBeNull()

    capturedOnReconnected!()
    await vi.advanceTimersByTimeAsync(499)
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await flushUi(8)

    expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)
    expect(root.querySelector<HTMLInputElement>('[data-testid="todo-search"]')?.value).toBe('needle')
    expect(root.querySelector('a[href="/tasks/task-0"]')).toBeNull()
    expect(root.querySelector('a[href="/tasks/task-fresh"]')).not.toBeNull()
    expect(root.querySelector('a[href="/approvals/approval-0"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="todo-filter-all"] span')?.textContent).toBe('2')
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
  it.each([[true, '办理'], [false, 'Process steps']] as const)('labels process steps separately and refreshes them on focus (%s)', async (zh, heading) => {
    mocks.isZh = zh
    getTodoItemsSpy.mockResolvedValueOnce({
      items: rows('handler', 1),
      sources: { approval: 'ok', handler: 'ok' },
    }).mockResolvedValue({ items: [], sources: { approval: 'ok', handler: 'ok' } })
    const root = await mountView()
    const group = groupOf(root, 'handler')
    expect(group?.querySelector('h2')?.textContent).toBe(heading)
    expect(group?.querySelector('[data-router-link-to="/approvals/handler-0"]')?.textContent).toContain('handler 0')
    expect(groupOf(root, 'approval')?.querySelector('[data-router-link-to]')).toBeNull()
    window.dispatchEvent(new Event('focus'))
    await flushUi()
    expect(groupOf(root, 'handler')?.querySelector('[data-router-link-to]')).toBeNull()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)
  })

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

  it('sorts instants and local all-day dates, then invalid or missing dates last', () => {
    const makeItem = (fields: Partial<PendingItem>): PendingItem => ({
      source: 'task', id: 'one', updatedAt: '2026-01-01T00:00:00Z', title: 'Task', href: '/tasks/one', ...fields,
    })
    const end = new Date(2026, 0, 1, 23, 59, 59, 999).toISOString()
    const items = [
      makeItem({ id: 'missing' }),
      makeItem({ id: 'bad', dueDate: '2026-02-30' }),
      makeItem({ id: 'next', dueAt: new Date(Date.parse(end) + 1).toISOString() }),
      makeItem({ id: 'timed', dueAt: end }),
      makeItem({ id: 'all-day', dueDate: '2026-01-01', dueTime: '', dueAt: '2027-01-01T00:00:00Z' }),
      makeItem({ id: 'first', source: 'approval', dueDate: '2031-01-01', dueAt: '2025-12-01T00:00:00Z' }),
    ]
    items.sort((a, b) => compareTodoItems(a, b, 'due'))
    expect(items.map(item => item.id)).toEqual(['first', 'all-day', 'timed', 'next', 'bad', 'missing'])
  })

  function rows(source: string, n: number): PendingItem[] {
    return Array.from({ length: n }, (_, i) => ({
      source,
      id: `${source}-${i}`,
      title: `${source} ${i}`,
      href: source === 'task' ? `/tasks/${source}-${i}` : `/approvals/${source}-${i}`,
      updatedAt: '2026-09-18T00:00:00.000Z',
    }))
  }

  it.each([403, 500])('distinguishes HTTP %s on page three from an incomplete search', async status => {
    const tasks = rows('task', 205)
    const others = [...rows('handler', 1), ...rows('approval', 1)]
    getTodoItemsSpy.mockResolvedValueOnce({
      items: [...tasks.slice(0, 100), ...others], sources: { task: 'ok', handler: 'ok', approval: 'ok' },
    }).mockResolvedValueOnce({ items: tasks.slice(0, 1), sources: { task: 'ok' } })
    const { getTodoTaskPage } = await vi.importActual<typeof import('../src/todo/api')>('../src/todo/api')
    let finish!: (response: Response) => void
    const request = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    try {
      getTaskPageSpy.mockResolvedValueOnce({ items: tasks.slice(99, 199), total: tasks.length })
        .mockImplementationOnce(getTodoTaskPage)
      const root = await mountView()
      await flushUi(8)
      expect(request.mock.calls[0][0]).toMatch(/pending\?limit=100&offset=198$/)
      root.querySelector<HTMLElement>('[data-testid="todo-filter-task"]')!.click()
      await search(root, 'task 0')
      expect(root.querySelector('a[href="/tasks/task-0"]')).not.toBeNull()
      finish(new Response('', { status, statusText: '403' }))
      await flushUi(15)
      if (status === 500) {
        expect(root.querySelector('[data-testid="todo-more-failed"] button')).not.toBeNull()
        expect(root.querySelector('a[href="/tasks/task-0"]')).not.toBeNull()
        expect(root.querySelector('[data-testid="todo-filter-task"]')?.getAttribute('aria-pressed')).toBe('true')
        return
      }
      expect(root.querySelector('[data-testid="todo-filter-task"]')).toBeNull()
      expect(root.querySelector('[data-testid="todo-filter-all"]')?.getAttribute('aria-pressed')).toBe('true')
      expect(root.querySelector('[data-testid="todo-more-failed"]')).toBeNull()
      expect(root.querySelector('a[href^="/tasks/"]')).toBeNull()
      await search(root, 'task 123')
      expect(root.querySelector('[data-testid="todo-no-match"]')).not.toBeNull()
      await search(root, '')
      expect(root.querySelector('[data-testid="todo-filter-all"] span')?.textContent).toBe('2')
      expect(root.querySelector('a[href="/approvals/approval-0"]')).not.toBeNull()
      expect(root.querySelector('a[href="/approvals/handler-0"]')).not.toBeNull()
      window.dispatchEvent(new Event('focus'))
      await flushUi()
      expect(root.querySelector('a[href="/tasks/task-0"]')).not.toBeNull()
    } finally {
      request.mockRestore()
    }
  })

  it('ignores a previous session’s late denial after a switch', async () => {
    const { getTodoTaskPage } = await vi.importActual<typeof import('../src/todo/api')>('../src/todo/api')
    const fresh = { ...rows('task', 1)[0], id: 'fresh', href: '/tasks/fresh', title: 'New inbox' }
    localStorage.setItem('auth_token', 'before')
    getTodoItemsSpy.mockResolvedValueOnce({ items: rows('task', 100), sources: { task: 'ok' } })
      .mockResolvedValueOnce({ items: [fresh], sources: { task: 'ok' } })
    let finish!: (response: Response) => void
    const request = vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    try {
      getTaskPageSpy.mockImplementationOnce(getTodoTaskPage)
      const root = await mountView()
      expect(request).toHaveBeenCalledOnce()
      localStorage.setItem('auth_token', 'after')
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      await flushUi(8)
      expect(root.querySelector('a[href="/tasks/fresh"]')).not.toBeNull()
      finish(new Response('', { status: 403 }))
      await flushUi(12)
      expect(root.querySelector('a[href="/tasks/fresh"]')).not.toBeNull()
      expect(root.querySelector('a[href="/tasks/task-0"]')).toBeNull()
      expect(root.querySelector('[data-testid="todo-more-failed"]')).toBeNull()
    } finally {
      request.mockRestore()
    }
  })

  it('removes a withdrawn process step before a slow task continuation returns', async () => {
    const tasks = rows('task', 101)
    let finish!: (value: unknown) => void
    getTodoItemsSpy.mockResolvedValueOnce({ items: rows('handler', 1), sources: { handler: 'ok' } })
      .mockResolvedValueOnce({ items: tasks.slice(0, 100), sources: { task: 'ok' } })
    getTaskPageSpy.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const root = await mountView()
    root.querySelector<HTMLElement>('[data-testid="todo-filter-handler"]')!.click()
    await flushUi()
    expect(root.querySelector('a[href="/approvals/handler-0"]')).not.toBeNull()
    window.dispatchEvent(new Event('focus'))
    await flushUi(8)
    expect(getTaskPageSpy).toHaveBeenCalledWith(99)
    expect(root.querySelector('a[href="/approvals/handler-0"]')).toBeNull()
    expect(root.querySelector('[data-testid="todo-filter-handler"]')).toBeNull()
    expect(root.querySelector('[data-testid="todo-filter-all"]')?.getAttribute('aria-pressed')).toBe('true')
    finish({ items: tasks.slice(99), total: 101 })
    await flushUi(8)
    expect(root.querySelector('[data-testid="todo-filter-all"]')?.textContent).toContain('101')
  })

  it('filters process steps separately and clears a withdrawn source on focus', async () => {
    const items = [...rows('approval', 1), ...rows('handler', 2)]
    getTodoItemsSpy.mockResolvedValueOnce({ items, sources: { approval: 'ok', handler: 'ok' } })
      .mockResolvedValueOnce({ items: rows('approval', 1), sources: { approval: 'ok' } })
    const root = await mountView()
    const filter = root.querySelector<HTMLElement>('[data-testid="todo-filter-handler"]')!
    expect(filter.textContent).toContain('办理')
    filter.click()
    await search(root, 'Ｈandler 1')
    expect(filter.getAttribute('aria-pressed')).toBe('true')
    expect(groupOf(root, 'approval')).toBeNull()
    expect(Array.from(root.querySelectorAll('a'), link => link.getAttribute('href'))).toEqual(['/approvals/handler-1'])
    window.dispatchEvent(new Event('focus'))
    await flushUi(8)
    expect(root.querySelector('[data-testid="todo-filter-handler"]')).toBeNull()
    expect(root.querySelector('[data-testid="todo-filter-all"]')?.getAttribute('aria-pressed')).toBe('true')
    expect(root.querySelectorAll('a')).toHaveLength(0)
  })

  it('matches visible titles before paging, updates source counts and clears without fetching', async () => {
    const tasks = rows('task', 105)
    tasks[104].title = '采购 ＡＢＣ[1] 清单'
    const approval = { ...rows('approval', 1)[0], title: '出差 Abc[1] 申请' }
    getTodoItemsSpy.mockResolvedValue({ items: [approval, ...tasks.slice(0, 100)], sources: { approval: 'ok', task: 'ok' } })
    getTaskPageSpy.mockResolvedValue({ items: tasks.slice(99), total: 105 })
    const root = await mountView()
    const links = () => Array.from(root.querySelectorAll('a'), a => a.getAttribute('href')).sort()
    const counts = () => ['all', 'approval', 'task'].map(key =>
      root.querySelector(`[data-testid="todo-filter-${key}"] span`)?.textContent)
    await search(root, '  abc[1]　')
    expect(links()).toEqual([approval.href, tasks[104].href])
    expect(counts()).toEqual(['2', '1', '1'])
    root.querySelector<HTMLElement>('[data-testid="todo-filter-task"]')!.click()
    await flushUi()
    expect(links()).toEqual([tasks[104].href])
    await search(root, 'task-104')
    expect(links()).toEqual([])
    expect(root.querySelector('[data-testid="todo-no-match"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="todo-center-group-empty"]')).toBeNull()
    await search(root, '   ')
    expect(links()).toHaveLength(100)
    root.querySelector<HTMLElement>('[data-testid="todo-next"]')!.click()
    await flushUi()
    expect(links()).toHaveLength(5)
    await search(root, '采购')
    expect(links()).toEqual([tasks[104].href])
    root.querySelector<HTMLElement>('[data-testid="todo-search-clear"]')!.click()
    await flushUi()
    expect(links()).toHaveLength(100)
    expect(counts()).toEqual(['106', '1', '105'])
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
    expect(getTaskPageSpy).toHaveBeenCalledTimes(1)
  })

  describe('search index and order reuse', () => {
    it('preserves normalized matching, stable updated ties, and due order with missing or invalid dates', async () => {
      const items: PendingItem[] = [
        { source: 'task', id: 'stable-task', title: 'Needle stable task', href: '/tasks/stable-task', updatedAt: '2026-01-03T00:00:00Z' },
        { source: 'approval', id: 'stable-approval', title: 'needle stable approval', href: '/approvals/stable-approval', updatedAt: '2026-01-03T00:00:00Z', dueAt: 'invalid' },
        { source: 'task', id: 'timed', title: 'NEEDLE timed', href: '/tasks/timed', updatedAt: '2026-01-02T00:00:00Z', dueAt: '2026-01-03T00:00:00Z' },
        { source: 'task', id: 'all-day', title: 'ＮＥＥＤＬＥ all day', href: '/tasks/all-day', updatedAt: '2026-01-04T00:00:00Z', dueDate: '2026-01-01', dueTime: null },
        { source: 'approval', id: 'invalid-updated', title: 'needle invalid updated', href: '/approvals/invalid-updated', updatedAt: 'invalid' },
      ]
      getTodoItemsSpy.mockResolvedValue({ items, sources: { task: 'ok', approval: 'ok' } })
      const root = await mountView()
      const ids = () => Array.from(root.querySelectorAll('[data-testid="todo-center-item"]'), link => link.getAttribute('href')?.split('/').pop())

      await search(root, 'needle')
      expect(ids()).toEqual(['all-day', 'stable-task', 'stable-approval', 'timed', 'invalid-updated'])
      await search(root, '  ＮＥＥＤＬＥ　')
      expect(ids()).toEqual(['all-day', 'stable-task', 'stable-approval', 'timed', 'invalid-updated'])

      const sort = root.querySelector<HTMLSelectElement>('[data-testid="todo-sort"]')!
      sort.value = 'due'
      sort.dispatchEvent(new Event('change'))
      await flushUi()
      expect(ids()).toEqual(['all-day', 'timed', 'stable-approval', 'stable-task', 'invalid-updated'])

      root.querySelector<HTMLElement>('[data-testid="todo-filter-task"]')!.click()
      await flushUi()
      expect(ids()).toEqual(['all-day', 'timed', 'stable-task'])
      expect(root.querySelector('[data-testid="todo-filter-all"] span')?.textContent).toBe('5')
      expect(root.querySelector('[data-testid="todo-filter-approval"] span')?.textContent).toBe('2')
      expect(root.querySelector('[data-testid="todo-filter-task"] span')?.textContent).toBe('3')
    })

    it('does not reindex titles or parse sort dates for repeated queries, and rebuilds on a data change', async () => {
      const items = rows('task', 4).map((item, index) => ({ ...item, title: `${index === 0 ? 'Old unique' : 'Shared'} needle ${index}` }))
      const titles = new Set(items.map(item => item.title))
      const originalNormalize = String.prototype.normalize
      let titleNormalizations = 0
      const normalizeSpy = vi.spyOn(String.prototype, 'normalize').mockImplementation(function (this: string, form?: string) {
        if (titles.has(String(this))) titleNormalizations += 1
        return originalNormalize.call(this, form)
      })
      const parseSpy = vi.spyOn(Date, 'parse')
      try {
        getTodoItemsSpy.mockResolvedValue({ items, sources: { task: 'ok' } })
        const root = await mountView()
        expect(titleNormalizations).toBe(items.length)
        const initialParses = parseSpy.mock.calls.length

        await search(root, 'needle')
        await search(root, 'NEEDLE')
        await search(root, '')
        await search(root, '  needle  ')
        root.querySelector<HTMLElement>('[data-testid="todo-filter-task"]')!.click()
        await flushUi()
        root.querySelector<HTMLElement>('[data-testid="todo-filter-all"]')!.click()
        await flushUi()
        expect(titleNormalizations).toBe(items.length)
        expect(parseSpy).toHaveBeenCalledTimes(initialParses)

        const sort = root.querySelector<HTMLSelectElement>('[data-testid="todo-sort"]')!
        sort.value = 'due'
        sort.dispatchEvent(new Event('change'))
        await flushUi()
        const dueParses = parseSpy.mock.calls.length
        expect(dueParses).toBeGreaterThan(initialParses)
        await search(root, 'shared')
        await search(root, 'needle')
        await search(root, '')
        expect(titleNormalizations).toBe(items.length)
        expect(parseSpy).toHaveBeenCalledTimes(dueParses)

        sort.value = 'updated'
        sort.dispatchEvent(new Event('change'))
        await flushUi()
        sort.value = 'due'
        sort.dispatchEvent(new Event('change'))
        await flushUi()
        expect(parseSpy).toHaveBeenCalledTimes(dueParses)

        const replacement = { ...items[0], title: 'Fresh replacement' }
        titles.add(replacement.title)
        getTodoItemsSpy.mockResolvedValueOnce({ items: [replacement, ...items.slice(1)], sources: { task: 'ok' } })
        capturedOnCountsUpdated!({ count: items.length, sources: { task: 'ok' } })
        await flushUi()
        expect(titleNormalizations).toBe(items.length * 2)
        expect(parseSpy.mock.calls.length).toBeGreaterThan(dueParses)
        expect(root.textContent).not.toContain('Old unique needle')

        const rebuiltParses = parseSpy.mock.calls.length
        await search(root, 'old unique')
        expect(root.querySelectorAll('[data-testid="todo-center-item"]')).toHaveLength(0)
        await search(root, 'fresh')
        expect(root.querySelector('[data-testid="todo-center-item"]')?.textContent).toContain('Fresh replacement')
        await search(root, '')
        expect(titleNormalizations).toBe(items.length * 2)
        expect(parseSpy).toHaveBeenCalledTimes(rebuiltParses)

        // The inactive order was also built before the refresh.
        sort.value = 'updated'
        sort.dispatchEvent(new Event('change'))
        await flushUi()
        expect(root.textContent).toContain('Fresh replacement')
        expect(root.textContent).not.toContain('Old unique needle')
        expect(titleNormalizations).toBe(items.length * 2)
      } finally {
        normalizeSpy.mockRestore()
        parseSpy.mockRestore()
      }
    })
  })

  it('waits for Chinese composition to finish and keeps the search across count refreshes', async () => {
    const task = { ...rows('task', 1)[0], title: '采购申请' }
    getTodoItemsSpy.mockResolvedValueOnce({ items: [task, ...rows('approval', 1)], sources: { task: 'ok', approval: 'ok' } })
      .mockResolvedValueOnce({ items: [{ ...task, title: '报告' }], sources: { task: 'ok', approval: 'ok' } })
    const root = await mountView()
    const field = root.querySelector<HTMLInputElement>('[data-testid="todo-search"]')!
    field.dispatchEvent(new Event('compositionstart'))
    await search(root, 'cai')
    expect(root.querySelectorAll('a')).toHaveLength(2)
    field.value = '采购'
    field.dispatchEvent(new Event('compositionend'))
    await flushUi()
    expect(root.querySelectorAll('a')).toHaveLength(1)
    capturedOnCountsUpdated!({ count: 1, sources: { task: 'ok' } })
    await flushUi()
    expect(field.value).toBe('采购')
    expect(root.querySelectorAll('a')).toHaveLength(0)
    expect(root.querySelector('[data-testid="todo-no-match"]')).not.toBeNull()
  })

  it('does not announce a miss before the page with the matching title arrives', async () => {
    const tasks = rows('task', 101)
    let finish!: (value: unknown) => void
    getTodoItemsSpy.mockResolvedValue({ items: tasks.slice(0, 100), sources: { task: 'ok' } })
    getTaskPageSpy.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const root = await mountView()
    await search(root, 'task 100')
    expect(root.querySelectorAll('a')).toHaveLength(0)
    expect(root.querySelector('[data-testid="todo-no-match"]')).toBeNull()
    finish({ items: tasks.slice(99), total: 101 })
    await flushUi()
    expect(root.querySelector('a')?.getAttribute('href')).toBe(tasks[100].href)
  })

  it('reports the loss of every source without also claiming the query had no matches', async () => {
    getTodoItemsSpy.mockResolvedValueOnce({ items: rows('task', 1), sources: { task: 'ok' } })
      .mockResolvedValueOnce({ items: [], sources: {} })
    const root = await mountView()
    await search(root, 'task')
    capturedOnCountsUpdated!({ count: 0, sources: {} })
    await flushUi()
    expect(root.querySelector('[data-testid="todo-center-no-sources"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="todo-no-match"]')).toBeNull()
  })

  it('keeps failed and unavailable sources distinct from a confirmed miss, including on retry', async () => {
    const tasks = rows('task', 101)
    getTodoItemsSpy.mockResolvedValue({ items: tasks.slice(0, 100), sources: { task: 'ok', approval: 'unavailable' } })
    getTaskPageSpy.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ items: tasks.slice(99), total: 101 })
    const root = await mountView()
    await search(root, 'task 100')
    expect(root.querySelector('[data-testid="todo-no-match"]')).toBeNull()
    expect(root.querySelector('[data-testid="todo-center-group-unavailable"]')).not.toBeNull()
    root.querySelector<HTMLElement>('[data-testid="todo-more-failed"] button')!.click()
    await flushUi(8)
    expect(root.querySelectorAll('a')).toHaveLength(1)
    expect(root.querySelector('a')?.getAttribute('href')).toBe(tasks[100].href)
    await search(root, 'missing')
    expect(root.querySelector('[data-testid="todo-no-match"]')).toBeNull()
    expect(root.querySelector('[data-testid="todo-filter-all"] span')?.textContent).toBe('—')
    root.querySelector<HTMLElement>('[data-testid="todo-filter-task"]')!.click()
    await flushUi()
    expect(root.querySelector('[data-testid="todo-no-match"]')).not.toBeNull()
  })

  it('loads 205 tasks, keeps approval IDs separate and sorts across all pages before slicing', async () => {
    const tasks = rows('task', 205)
    const early = { ...tasks[204], dueDate: '2026-01-02', dueTime: null }
    const approval = { ...rows('approval', 1)[0], id: early.id, dueAt: '2026-01-03T12:00:00Z' }
    getTodoItemsSpy.mockResolvedValue({ items: [...tasks.slice(0, 100), approval], sources: { approval: 'ok', task: 'ok' } })
    getTaskPageSpy.mockResolvedValueOnce({ items: tasks.slice(99, 199), total: 205 })
      .mockResolvedValueOnce({ items: [...tasks.slice(198, 204), early], total: 205 })
    const root = await mountView()
    await flushUi()
    expect(getTaskPageSpy.mock.calls.map(call => call[0])).toEqual([99, 198])
    const links = () => Array.from(root.querySelectorAll('[data-testid="todo-center-item"]'), el => el.getAttribute('href'))
    expect(root.querySelector('[data-testid="todo-filter-all"]')?.textContent).toContain('206')
    expect(links()).toHaveLength(100)
    const sort = root.querySelector('[data-testid="todo-sort"]') as HTMLSelectElement
    sort.value = 'due'
    sort.dispatchEvent(new Event('change'))
    await flushUi()
    expect(links().slice(0, 2)).toEqual(['/tasks/task-204', '/approvals/approval-0'])

    const click = async (id: string) => {
      root.querySelector<HTMLElement>(`[data-testid="todo-${id}"]`)!.click()
      await flushUi()
    }
    await click('filter-task')
    const shown = [...links()]
    await click('next')
    shown.push(...links())
    await click('next')
    shown.push(...links())
    expect(shown).toHaveLength(205)
    expect(new Set(shown)).toEqual(new Set(tasks.map(t => t.href)))
    await click('filter-approval')
    expect(links()).toEqual(['/approvals/approval-0'])
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
  })

  it.each([100, 101])('retries a restored second page and clamps only after a complete read (%s tasks)', async (total) => {
    const { createRouter, createMemoryHistory } = await import('vue-router')
    const { installTodoReturn, rememberTodoPosition } = await import('../src/todo/todoReturn')
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/todo', name: 'todo-center', component: {} },
        { path: '/tasks/:id', name: 'task-detail', component: {} },
      ],
    })
    localStorage.setItem(TOKEN_KEYS[0], 'viewer')
    const stop = installTodoReturn(router)
    try {
      await router.push('/todo')
      rememberTodoPosition('/tasks/x', { scrollTop: 200, source: 'task', sort: 'due', page: 2, query: 'Task' })
      await router.push('/tasks/x')
      await router.push('/todo')
      const tasks = rows('task', total)
      getTodoItemsSpy.mockResolvedValue({ items: tasks.slice(0, 100), sources: { task: 'ok' } })
      getTaskPageSpy.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ items: tasks.slice(99), total })
      const root = await mountView()
      root.classList.add('app-main')
      expect(root.scrollTop).toBe(0)
      root.querySelector<HTMLElement>('[data-testid="todo-more-failed"] button')!.click()
      await flushUi(8)
      expect(root.querySelector('[data-testid="todo-filter-task"]')?.getAttribute('aria-pressed')).toBe('true')
      expect(root.querySelector<HTMLSelectElement>('[data-testid="todo-sort"]')?.value).toBe('due')
      expect(root.querySelector<HTMLInputElement>('[data-testid="todo-search"]')?.value).toBe('Task')
      expect(root.querySelectorAll('[data-testid="todo-center-item"]')).toHaveLength(total === 101 ? 1 : 100)
      expect(root.scrollTop).toBe(200)
    } finally {
      stop()
    }
  })

  it('does not label a repeated or malformed first page complete', async () => {
    const one = rows('task', 1)[0]
    getTodoItemsSpy.mockResolvedValue({ items: [one, one, { ...one, id: '' }], sources: { task: 'ok' } })
    const root = await mountView()
    expect(root.querySelectorAll('[data-testid="todo-center-item"]')).toHaveLength(1)
    expect(root.querySelector('[data-testid="todo-more-failed"]')).not.toBeNull()
    expect(getTaskPageSpy).not.toHaveBeenCalled()
  })

  it('stops at a non-advancing full page and allows a retry after a second failure', async () => {
    const tasks = rows('task', 100)
    getTodoItemsSpy.mockResolvedValueOnce({ items: tasks, sources: { task: 'ok' } })
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce({ items: tasks, sources: { task: 'ok' } })
    getTaskPageSpy.mockResolvedValueOnce({ items: tasks, total: 400 })
      .mockResolvedValueOnce({ items: tasks.slice(99), total: 100 })
    const root = await mountView()
    expect(getTaskPageSpy).toHaveBeenCalledTimes(1)
    root.querySelector<HTMLElement>('[data-testid="todo-more-failed"] button')!.click()
    await flushUi()
    root.querySelector<HTMLElement>('[data-testid="todo-center-load-failed"] button')!.click()
    await flushUi(8)
    expect(root.querySelector('[data-testid="todo-filter-all"]')?.textContent).toContain('100')
    expect(root.querySelector('[data-testid="todo-more-failed"]')).toBeNull()
  })

  it('offers a refresh when completion on page one would hide the last matching title', async () => {
    const tasks = rows('task', 101)
    tasks[100].title = 'Last matching title'
    const remaining = tasks.slice(1)
    getTodoItemsSpy.mockResolvedValueOnce({ items: tasks.slice(0, 100), sources: { task: 'ok' } })
      .mockResolvedValueOnce({ items: remaining, sources: { task: 'ok' } })
    getTaskPageSpy.mockImplementation(async (offset: number) => ({ items: remaining.slice(offset), total: 100 }))
    const root = await mountView()
    await search(root, 'last matching')
    expect(root.querySelector('[data-testid="todo-more-failed"]')).not.toBeNull()
    expect(root.querySelector('[data-testid="todo-no-match"]')).toBeNull()
    root.querySelector<HTMLElement>('[data-testid="todo-more-failed"] button')!.click()
    await flushUi(8)
    expect(root.querySelector('[data-testid="todo-more-failed"]')).toBeNull()
    expect(root.querySelector('[data-testid="todo-center-item"]')?.textContent).toContain('Last matching title')
  })

  it('verifies exactly 100 items using the last row without reporting truncation', async () => {
    getTodoItemsSpy.mockResolvedValue({ items: rows('task', 100), sources: { task: 'ok' } })
    getTaskPageSpy.mockResolvedValue({ items: rows('task', 100).slice(99), total: 100 })
    const root = await mountView()
    expect(getTaskPageSpy).toHaveBeenCalledTimes(1)
    expect(root.querySelector('[data-testid="todo-more-failed"]')).toBeNull()
    expect(root.querySelector('[data-testid="todo-filter-task"]')?.textContent).toContain('100')
  })

  it.each([true, false])('keeps healthy rows and offers retry on overlap or failure (overlap %s)', async (overlap) => {
    const tasks = rows('task', 101)
    getTodoItemsSpy.mockResolvedValue({ items: tasks.slice(0, 100), sources: { task: 'ok' } })
    if (overlap) getTaskPageSpy.mockResolvedValueOnce({ items: [tasks[0]], total: 101 })
    else getTaskPageSpy.mockRejectedValueOnce(new Error('unavailable'))
    getTaskPageSpy.mockResolvedValueOnce({ items: tasks.slice(99), total: 101 })
    const root = await mountView()
    expect(root.querySelectorAll('[data-testid="todo-center-item"]')).toHaveLength(100)
    expect(root.querySelector('[data-testid="todo-filter-all"]')?.textContent).not.toContain('100')
    root.querySelector<HTMLElement>('[data-testid="todo-more-failed"] button')!.click()
    await flushUi(8)
    expect(root.querySelector('[data-testid="todo-filter-all"]')?.textContent).toContain('101')
    expect(root.querySelector('[data-testid="todo-more-failed"]')).toBeNull()
  })

  it('drops task rows as soon as permissions change without a token change', async () => {
    localStorage.setItem(TOKEN_KEYS[0], 'viewer')
    getTodoItemsSpy.mockResolvedValueOnce({ items: rows('task', 2), sources: { task: 'ok' } })
      .mockResolvedValueOnce({ items: rows('approval', 1), sources: { approval: 'ok' } })
    const root = await mountView()
    expect(groupOf(root, 'task')).not.toBeNull()
    await search(root, 'task 1')
    window.dispatchEvent(new StorageEvent('storage', { key: 'user_permissions' }))
    await flushUi(8)
    expect(groupOf(root, 'task')).toBeNull()
    expect(root.querySelector('[data-testid="todo-filter-task"]')).toBeNull()
    expect(root.querySelector<HTMLInputElement>('[data-testid="todo-search"]')?.value).toBe('')
    expect(root.querySelectorAll('a')).toHaveLength(1)
    expect(groupOf(root, 'approval')).not.toBeNull()
    expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)
  })

  it('does not read another page after an account change during the continuation read', async () => {
    localStorage.setItem(TOKEN_KEYS[0], 'viewer-one')
    getTodoItemsSpy.mockResolvedValue({ items: rows('task', 100), sources: { task: 'ok' } })
    let finish!: (value: unknown) => void
    getTaskPageSpy.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    const root = await mountView()
    localStorage.setItem(TOKEN_KEYS[0], 'viewer-two')
    finish({ items: rows('task', 200).slice(99, 199), total: 205 })
    await flushUi()
    expect(getTaskPageSpy).toHaveBeenCalledTimes(1)
    expect(root.querySelectorAll('[data-testid="todo-center-item"]')).toHaveLength(0)
  })

  it('does not request more tasks for 99 rows', async () => {
    getTodoItemsSpy.mockResolvedValue({ items: rows('task', 99), sources: { task: 'ok' } })
    const root = await mountView()

    const group = groupOf(root, 'task')
    expect(group?.querySelectorAll('[data-testid="todo-center-item"]').length).toBe(99)
    expect(getTaskPageSpy).not.toHaveBeenCalled()
  })

  it('does not request more tasks for 100 approvals', async () => {
    getTodoItemsSpy.mockResolvedValue({
      items: [...rows('approval', 100), ...rows('task', 1)],
      sources: { approval: 'ok', task: 'ok' },
    })
    const root = await mountView()

    const approvals = groupOf(root, 'approval')
    expect(approvals?.querySelectorAll('[data-testid="todo-center-item"]').length).toBe(100)
    expect(getTaskPageSpy).not.toHaveBeenCalled()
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

  describe('due date filters', () => {
    const localInstant = (day: string, time = '12:00:00.000') => new Date(`${day}T${time}`).toISOString()
    const ids = (root: HTMLElement) => Array.from(
      root.querySelectorAll('[data-testid="todo-center-item"]'),
      item => item.getAttribute('href')?.split('/').pop(),
    )
    const dueItem = (id: string, fields: Partial<PendingItem> = {}): PendingItem => ({
      ...rows('task', 1)[0], id, title: id, href: `/tasks/${id}`, ...fields,
    })

    async function chooseDue(root: HTMLElement, value: string): Promise<void> {
      const select = root.querySelector<HTMLSelectElement>('[data-testid="todo-due-filter"]')!
      select.value = value
      select.dispatchEvent(new Event('change'))
      await flushUi()
    }

    async function enterDueDate(root: HTMLElement, value: string): Promise<void> {
      const input = root.querySelector<HTMLInputElement>('[data-testid="todo-due-date"]')!
      input.value = value
      input.dispatchEvent(new Event('input'))
      await flushUi()
    }

    it.each([
      ['due_now', ['late', 'earlier', 'tonight', 'allday']],
      ['overdue', ['late', 'earlier']],
      ['nonsense', ['late', 'earlier', 'tonight', 'allday', 'later', 'undated', 'approval']],
    ])('opens the tasks a reminder link counts (%s) and lets the viewer change them', async (link, want) => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-16T12:00:00.000'))
      const at = (time: string) => ({ dueAt: new Date(time).toISOString(), dueDate: time.slice(0, 10), dueTime: time.slice(11, 16) })
      getTodoItemsSpy.mockResolvedValue({
        items: [
          dueItem('late', { dueDate: '2026-12-15', dueTime: null }),
          dueItem('earlier', at('2026-12-16T09:00')),
          dueItem('tonight', at('2026-12-16T23:59')),
          dueItem('allday', { dueDate: '2026-12-16', dueTime: null }),
          dueItem('later', at('2026-12-17T00:00')),
          dueItem('undated'),
          { ...rows('approval', 1)[0], id: 'approval', title: 'approval', href: '/approvals/approval', dueAt: new Date('2026-12-16T08:00').toISOString() },
        ],
        sources: { approval: 'ok', task: 'ok' },
      })
      const { default: View } = await import('../src/todo/views/TodoCenterView.vue')
      const replace = vi.fn()
      const dueLink = ref<string | undefined>(link)
      container = document.createElement('div')
      document.body.appendChild(container)
      app = createApp(defineComponent({ render: () => h(View as Component, { dueLink: dueLink.value }) }))
      app.component('RouterLink', defineComponent({ props: ['to'], render() { return h('a', { href: this.to }, this.$slots.default?.()) } }))
      app.config.globalProperties.$router = { replace } as never
      app.mount(container)
      await flushUi()
      expect(ids(container).sort()).toEqual([...want].sort())
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
      expect(replace.mock.calls).toEqual(link === 'nonsense' ? [] : [['/todo']])
      dueLink.value = undefined
      await chooseDue(container, 'all')
      expect(ids(container)).toContain('undated')
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
    })

    it.each(['overdue', 'due_now'])('reads once per %s reminder on the open page and reports read failures', async link => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-12-16T12:00:00.000'))
      const { default: View } = await import('../src/todo/views/TodoCenterView.vue')
      const dueLink = ref<string>()
      const old = dueItem('undated')
      const late = dueItem('late', { dueDate: '2026-12-15', dueTime: null })
      const today = dueItem('today', { dueDate: '2026-12-16', dueTime: null })
      const sources = { task: 'ok' }
      getTodoItemsSpy.mockResolvedValueOnce({ items: [old], sources })
      container = document.createElement('div')
      document.body.appendChild(container)
      app = createApp({ render: () => h(View, { dueLink: dueLink.value }) })
      app.component('RouterLink', defineComponent({ props: ['to'], render() { return h('a', { href: this.to }) } }))
      app.config.globalProperties.$router = { replace: () => { dueLink.value = undefined } } as never
      app.mount(container)
      await flushUi()
      expect(ids(container)).toEqual(['undated'])
      await search(container, 'undated')
      let finish!: (value: unknown) => void
      getTodoItemsSpy.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      dueLink.value = link
      await flushUi()
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)
      expect(container.querySelector('[data-testid="todo-center-loading"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="todo-no-match"]')).toBeNull()
      finish({ items: [old, late, today], sources })
      await flushUi()
      expect(ids(container)).toEqual(link === 'overdue' ? ['late'] : ['late', 'today'])
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)

      capturedOnTasksCountsUpdated!()
      let fail!: (error: Error) => void
      getTodoItemsSpy.mockReturnValueOnce(new Promise((_, reject) => { fail = reject }))
      dueLink.value = link
      await flushUi()
      expect(ids(container)).toEqual([])
      expect(container.querySelector('[data-testid="todo-no-match"]')).toBeNull()
      fail(new Error('offline'))
      vi.advanceTimersByTime(TASKS_SIGNAL_WINDOW_MS)
      await flushUi()
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(3)
      expect(container.querySelector('[data-testid="todo-center-load-failed"]')).not.toBeNull()
      expect(container.querySelector('[data-testid="todo-no-match"]')).toBeNull()
    })

    it.each(['missing task source', 'HTTP 403', 'HTTP 500'])('reports a failed reminder read (%s) instead of an empty result', async failure => {
      const { default: View } = await import('../src/todo/views/TodoCenterView.vue')
      const { TaskPageAccessDenied } = await import('../src/todo/api')
      const dueLink = ref<string>()
      const sources = { task: 'ok', approval: 'ok' }
      getTodoItemsSpy.mockResolvedValueOnce({ items: [dueItem('old')], sources })
        .mockResolvedValue(failure === 'missing task source'
          ? { items: [], sources: { approval: 'ok' } }
          : { items: rows('task', 100), sources })
      getTaskPageSpy.mockRejectedValue(failure === 'HTTP 403' ? new TaskPageAccessDenied() : new Error('HTTP 500'))
      container = document.createElement('div')
      document.body.appendChild(container)
      app = createApp({ render: () => h(View, { dueLink: dueLink.value }) })
      app.component('RouterLink', defineComponent({ props: ['to'], render() { return h('a', { href: this.to }) } }))
      app.config.globalProperties.$router = { replace: () => { dueLink.value = undefined } } as never
      app.mount(container)
      await flushUi()
      dueLink.value = 'overdue'
      await flushUi(10)
      if (failure !== 'missing task source') expect(getTaskPageSpy).toHaveBeenCalledWith(99)
      const error = failure === 'HTTP 500' ? 'todo-more-failed' : 'todo-center-load-failed'
      const retry = () => container!.querySelector<HTMLButtonElement>(`[data-testid="${error}"] button`)
      expect(container.querySelector('[data-testid="todo-no-match"]')).toBeNull()
      expect(retry()).not.toBeNull()
      retry()!.click()
      await flushUi(10)
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(3)
      expect(retry()).not.toBeNull()
      expect(container.querySelector('[data-testid="todo-no-match"]')).toBeNull()
      getTodoItemsSpy.mockResolvedValueOnce({ items: [dueItem('late', { dueDate: '2000-01-01' })], sources })
      retry()!.click()
      await flushUi(10)
      expect(retry()).toBeNull()
      expect(ids(container)).toEqual(['late'])
    })

    it.each(['same source', 'same due', 'other source', 'other due'])('handles a reminder page denial after choosing %s', async choice => {
      const { TaskPageAccessDenied } = await import('../src/todo/api')
      const sources = { task: 'ok', approval: 'ok' }
      getTodoItemsSpy.mockResolvedValueOnce({ items: rows('task', 100), sources })
      let deny!: (error: Error) => void
      getTaskPageSpy.mockReturnValueOnce(new Promise((_, reject) => { deny = reject }))
      const root = await mountView('overdue')
      expect(getTaskPageSpy).toHaveBeenCalledWith(99)
      expect(root.querySelector('[data-testid="todo-filter-task"]')?.getAttribute('aria-pressed')).toBe('true')
      if (choice.endsWith('source')) {
        const source = choice === 'same source' ? 'task' : 'approval'
        root.querySelector<HTMLButtonElement>(`[data-testid="todo-filter-${source}"]`)!.click()
      } else {
        await chooseDue(root, choice === 'same due' ? 'overdue' : 'all')
      }
      deny(new TaskPageAccessDenied())
      await flushUi(10)
      const retry = root.querySelector<HTMLButtonElement>('[data-testid="todo-center-load-failed"] button')
      if (choice.startsWith('other')) {
        expect(retry).toBeNull()
        expect(root.querySelector('[data-testid="todo-filter-approval"]')).not.toBeNull()
        return
      }
      expect(root.querySelector('[data-testid="todo-no-match"]')).toBeNull()
      expect(retry).not.toBeNull()
      getTodoItemsSpy.mockResolvedValueOnce({ items: [dueItem('late', { dueDate: '2000-01-01' })], sources })
      retry!.click()
      await flushUi(10)
      expect(ids(root)).toEqual(['late'])
    })

    it('offers every mode and never reuses an old custom day for an empty or invalid draft', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-16T12:00:00.000'))
      getTodoItemsSpy.mockResolvedValue({
        items: [
          dueItem('undated'),
          dueItem('selected', { dueDate: '2026-12-16', dueTime: null }),
          dueItem('other', { dueDate: '2026-12-17', dueTime: null }),
        ],
        sources: { task: 'ok' },
      })
      const root = await mountView()
      const select = root.querySelector<HTMLSelectElement>('[data-testid="todo-due-filter"]')!
      expect(Array.from(select.options, option => option.value)).toEqual(['all', 'today', 'tomorrow', 'week', 'overdue', 'due_now', 'date'])
      expect(root.querySelector('[data-testid="todo-due-date"]')).toBeNull()
      expect(ids(root)).toEqual(['undated', 'selected', 'other'])

      await chooseDue(root, 'date')
      const input = root.querySelector<HTMLInputElement>('[data-testid="todo-due-date"]')!
      expect(input.value).toBe('')
      expect(ids(root)).toEqual([])
      await enterDueDate(root, '20261216')
      expect(input.value).toBe('2026-12-16')
      expect(ids(root)).toEqual(['selected'])

      await enterDueDate(root, '2027-02-29')
      expect(input.value).toBe('2027-02-29')
      expect(input.getAttribute('aria-invalid')).toBe('true')
      expect(ids(root)).toEqual([])
      await enterDueDate(root, '')
      expect(select.value).toBe('all')
      expect(root.querySelector('[data-testid="todo-due-date"]')).toBeNull()
      expect(ids(root)).toEqual(['undated', 'selected', 'other'])
    })

    it('keeps an invalid custom draft through a failed refresh and accepts a new valid day on retry', async () => {
      getTodoItemsSpy.mockResolvedValue({
        items: [
          dueItem('day-a', { dueDate: '2026-12-16', dueTime: null }),
          dueItem('day-b', { dueDate: '2026-12-17', dueTime: null }),
        ],
        sources: { task: 'ok' },
      })
      const root = await mountView()
      await chooseDue(root, 'date')
      await enterDueDate(root, '2026-12-16')
      expect(ids(root)).toEqual(['day-a'])
      await enterDueDate(root, '2027-02-29')
      expect(ids(root)).toEqual([])

      getTodoItemsSpy.mockRejectedValueOnce(new Error('offline'))
      capturedOnCountsUpdated!({ count: 2, sources: { task: 'ok' } })
      await flushUi(8)
      expect(root.querySelector('[data-testid="todo-center-load-failed"]')).not.toBeNull()
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)
      root.querySelector<HTMLElement>('[data-testid="todo-center-load-failed"] button')!.click()
      await flushUi(8)

      const retried = root.querySelector<HTMLInputElement>('[data-testid="todo-due-date"]')!
      expect(root.querySelector<HTMLSelectElement>('[data-testid="todo-due-filter"]')?.value).toBe('date')
      expect(retried.value).toBe('2027-02-29')
      expect(retried.getAttribute('aria-invalid')).toBe('true')
      expect(ids(root)).toEqual([])
      await enterDueDate(root, '2026-12-17')
      expect(retried.value).toBe('2026-12-17')
      expect(retried.getAttribute('aria-invalid')).not.toBe('true')
      expect(ids(root)).toEqual(['day-b'])
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(3)
    })

    it('shows a confirmed empty result for a valid custom day without requiring a keyword', async () => {
      getTodoItemsSpy.mockResolvedValue({
        items: [dueItem('day-a', { dueDate: '2026-12-16', dueTime: null })],
        sources: { task: 'ok' },
      })
      const root = await mountView()
      await chooseDue(root, 'date')
      await enterDueDate(root, '2026-12-17')
      expect(root.querySelector<HTMLInputElement>('[data-testid="todo-search"]')?.value).toBe('')
      expect(ids(root)).toEqual([])
      expect(root.querySelector('[data-testid="todo-no-match"]')).not.toBeNull()
    })

    it('uses the stored day for all-day tasks and the viewer-local day for timed tasks', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-16T12:00:00.000'))
      getTodoItemsSpy.mockResolvedValue({
        items: [
          dueItem('undated'),
          dueItem('all-day-today', { dueDate: '2026-12-16', dueTime: null, dueAt: localInstant('2026-12-15', '23:00:00.000') }),
          dueItem('all-day-other', { dueDate: '2026-12-15', dueTime: null, dueAt: localInstant('2026-12-16', '13:00:00.000') }),
          dueItem('timed-today', { dueDate: '2026-12-17', dueTime: '09:00:00', dueAt: localInstant('2026-12-16', '23:59:59.999') }),
          dueItem('timed-other', { dueDate: '2026-12-16', dueTime: '09:00:00', dueAt: localInstant('2026-12-17', '00:00:00.000') }),
          dueItem('timed-before-midnight', { dueAt: localInstant('2026-12-15', '23:59:59.999'), dueTime: '23:59:59' }),
        ],
        sources: { task: 'ok' },
      })
      const root = await mountView()

      await chooseDue(root, 'today')
      expect(ids(root)).toEqual(['all-day-today', 'timed-today'])
      await chooseDue(root, 'tomorrow')
      expect(ids(root)).toEqual(['timed-other'])
      await chooseDue(root, 'date')
      await enterDueDate(root, '2026-12-15')
      expect(ids(root)).toEqual(['all-day-other', 'timed-before-midnight'])
      await chooseDue(root, 'all')
      expect(ids(root)).toContain('undated')
    })

    it('includes Monday through the instant before next Monday in this week', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-16T12:00:00.000'))
      getTodoItemsSpy.mockResolvedValue({
        items: [
          dueItem('undated'),
          dueItem('previous-sunday', { dueDate: '2026-12-13', dueTime: null }),
          dueItem('monday', { dueDate: '2026-12-14', dueTime: null }),
          dueItem('sunday', { dueDate: '2026-12-20', dueTime: null }),
          dueItem('next-monday', { dueDate: '2026-12-21', dueTime: null }),
          dueItem('timed-sunday', { dueAt: localInstant('2026-12-20', '23:59:59.999'), dueTime: '23:59:59' }),
          dueItem('timed-next-monday', { dueAt: localInstant('2026-12-21', '00:00:00.000'), dueTime: '00:00:00' }),
        ],
        sources: { task: 'ok' },
      })
      const root = await mountView()
      await chooseDue(root, 'week')
      expect(ids(root)).toEqual(['monday', 'sunday', 'timed-sunday'])
    })

    it('uses strict overdue instants and re-evaluates deadlines and civil days on visibility', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-16T23:59:59.999'))
      const previousVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
      try {
        getTodoItemsSpy.mockResolvedValue({
          items: [
            dueItem('undated'),
            dueItem('yesterday', { dueDate: '2026-12-15', dueTime: null, dueAt: localInstant('2027-01-01') }),
            dueItem('today', { dueDate: '2026-12-16', dueTime: null, dueAt: localInstant('2026-01-01') }),
            dueItem('before', { dueAt: localInstant('2026-12-16', '23:59:59.998'), dueTime: '23:59:59' }),
            dueItem('equal', { dueAt: localInstant('2026-12-16', '23:59:59.999'), dueTime: '23:59:59' }),
            dueItem('next', { dueAt: localInstant('2026-12-17', '00:00:00.000'), dueTime: '00:00:00' }),
            dueItem('tomorrow', { dueDate: '2026-12-17', dueTime: null }),
          ],
          sources: { task: 'ok' },
        })
        const root = await mountView()
        await chooseDue(root, 'overdue')
        expect(ids(root)).toEqual(['yesterday', 'before'])

        vi.setSystemTime(new Date('2026-12-17T00:00:00.000'))
        document.dispatchEvent(new Event('visibilitychange'))
        await flushUi()
        expect(ids(root)).toEqual(['yesterday', 'today', 'before', 'equal'])
        await chooseDue(root, 'today')
        expect(ids(root)).toEqual(['next', 'tomorrow'])
        expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
      } finally {
        if (previousVisibility) Object.defineProperty(document, 'visibilityState', previousVisibility)
        else Reflect.deleteProperty(document, 'visibilityState')
      }
    })

    it('uses the new day for Today when the calendar stays open past midnight', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-12-16T23:59:59.900'))
      getTodoItemsSpy.mockResolvedValue({
        items: [dueItem('next', { dueDate: '2026-12-17', dueTime: null })], sources: { task: 'ok' },
      })
      const root = await mountView()
      await chooseDue(root, 'date')
      root.querySelector<HTMLButtonElement>('[data-ms-date-button]')!.click()
      await flushUi()
      await vi.advanceTimersByTimeAsync(101)
      root.querySelector<HTMLButtonElement>('[data-ms-date-quick="today"]')!.click()
      await flushUi()
      expect(ids(root)).toEqual(['next'])
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
    })

    it('clamps a restored page at midnight even if a continuation still needs a retry', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-12-16T23:59:59.900'))
      const { createRouter, createMemoryHistory } = await import('vue-router')
      const { installTodoReturn, rememberTodoPosition } = await import('../src/todo/todoReturn')
      const router = createRouter({ history: createMemoryHistory(), routes: [
        { path: '/todo', name: 'todo-center', component: {} },
        { path: '/tasks/:id', name: 'task-detail', component: {} },
      ] })
      localStorage.setItem(TOKEN_KEYS[0], 'viewer')
      const stop = installTodoReturn(router)
      try {
        await router.push('/todo')
        rememberTodoPosition('/tasks/x', { scrollTop: 0, source: 'task', sort: 'due', page: 2, query: '', due: 'today' })
        await router.push('/tasks/x')
        await router.push('/todo')
        const tasks = rows('task', 199).map((item, i) => ({
          ...item, dueDate: i === 0 ? '2026-12-17' : '2026-12-16', dueTime: null,
        }))
        getTodoItemsSpy.mockResolvedValue({ items: tasks.slice(0, 100), sources: { task: 'ok' } })
        getTaskPageSpy.mockResolvedValueOnce({ items: tasks.slice(99), total: 205 })
          .mockRejectedValueOnce(new Error('offline'))
        const root = await mountView()
        await flushUi(8)
        expect(ids(root)).toHaveLength(98)
        await vi.advanceTimersByTimeAsync(101)
        await flushUi()
        expect(ids(root)).toEqual(['task-0'])
        expect(root.querySelector('[data-testid="todo-more-failed"]')).not.toBeNull()
        expect(getTaskPageSpy).toHaveBeenCalledTimes(2)
      } finally {
        stop()
      }
    })

    it('refreshes overdue and civil-day membership on foreground timers without another read', async () => {
      vi.useFakeTimers()
      vi.setSystemTime(new Date('2026-12-16T23:59:59.998'))
      const previousVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
      try {
        getTodoItemsSpy.mockResolvedValue({
          items: [
            dueItem('all-day-today', { dueDate: '2026-12-16', dueTime: null }),
            dueItem('timed-deadline', { dueAt: localInstant('2026-12-16', '23:59:59.999'), dueTime: '23:59:59' }),
            dueItem('all-day-tomorrow', { dueDate: '2026-12-17', dueTime: null }),
          ],
          sources: { task: 'ok' },
        })
        const root = await mountView()
        await chooseDue(root, 'overdue')
        expect(ids(root)).toEqual([])

        await vi.advanceTimersByTimeAsync(1)
        await flushUi()
        expect(ids(root)).toEqual([])
        await vi.advanceTimersByTimeAsync(1)
        await flushUi()
        expect(ids(root)).toEqual(['all-day-today', 'timed-deadline'])
        expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
        expect(getTaskPageSpy).not.toHaveBeenCalled()
      } finally {
        if (previousVisibility) Object.defineProperty(document, 'visibilityState', previousVisibility)
        else Reflect.deleteProperty(document, 'visibilityState')
      }
    })

    it('shares date filtering with counts, search, due sorting and lexicographic pagination without another read', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-16T12:00:00.000'))
      const tasks: PendingItem[] = rows('task', 105).map(item => ({
        ...item, dueDate: '2026-12-16', dueTime: null, dueAt: localInstant('2026-12-17'),
      }))
      tasks[0] = { ...tasks[0], dueTime: '08:00:00', dueAt: localInstant('2026-12-16', '08:00:00.000') }
      tasks[103].title = 'Needle last'
      tasks[104] = { ...tasks[104], dueDate: null, dueTime: null, dueAt: null }
      const approval = { ...rows('approval', 1)[0], dueAt: localInstant('2026-12-17') }
      getTodoItemsSpy.mockResolvedValue({ items: [...tasks.slice(0, 100), approval], sources: { task: 'ok', approval: 'ok' } })
      getTaskPageSpy.mockResolvedValue({ items: tasks.slice(99), total: tasks.length })
      const root = await mountView()
      const counts = () => ['all', 'task', 'approval'].map(key =>
        root.querySelector(`[data-testid="todo-filter-${key}"] span`)?.textContent)

      await chooseDue(root, 'today')
      expect(counts()).toEqual(['104', '104', '0'])
      const sort = root.querySelector<HTMLSelectElement>('[data-testid="todo-sort"]')!
      sort.value = 'due'
      sort.dispatchEvent(new Event('change'))
      await flushUi()
      expect(ids(root)[0]).toBe('task-0')
      await search(root, 'task 104')
      expect(ids(root)).toEqual([])
      expect(root.querySelector('[data-testid="todo-no-match"]')).not.toBeNull()
      await search(root, 'needle last')
      expect(ids(root)).toEqual(['task-103'])
      expect(counts()).toEqual(['1', '1', '0'])
      await search(root, '')
      expect(ids(root)).toHaveLength(100)
      root.querySelector<HTMLElement>('[data-testid="todo-next"]')!.click()
      await flushUi()
      expect(ids(root)).toEqual(['task-96', 'task-97', 'task-98', 'task-99'])
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(1)
      expect(getTaskPageSpy).toHaveBeenCalledTimes(1)
    })

    it('does not repaint a selected-day task after withdrawal while its continuation is pending', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-16T12:00:00.000'))
      localStorage.setItem(TOKEN_KEYS[0], 'viewer')
      const tasks = rows('task', 100).map(item => ({ ...item, dueDate: '2026-12-16', dueTime: null }))
      const approval = { ...rows('approval', 1)[0], dueAt: localInstant('2026-12-16', '13:00:00.000') }
      let finishContinuation!: (value: unknown) => void
      getTodoItemsSpy.mockResolvedValueOnce({ items: tasks, sources: { task: 'ok' } })
        .mockResolvedValueOnce({ items: [approval], sources: { approval: 'ok' } })
      getTaskPageSpy.mockReturnValueOnce(new Promise(resolve => { finishContinuation = resolve }))
      const root = await mountView()
      await chooseDue(root, 'date')
      await enterDueDate(root, '2026-12-16')
      expect(root.querySelector('a[href="/tasks/task-0"]')).not.toBeNull()
      expect(getTaskPageSpy).toHaveBeenCalledTimes(1)

      capturedOnCountsUpdated!({ count: 1, sources: { approval: 'ok' } })
      await flushUi(8)
      expect(root.querySelector('a[href="/tasks/task-0"]')).toBeNull()
      expect(root.querySelector('a[href="/approvals/approval-0"]')).not.toBeNull()
      finishContinuation({ items: tasks.slice(99), total: tasks.length })
      await flushUi(8)
      expect(root.querySelector('a[href^="/tasks/"]')).toBeNull()
      expect(root.querySelector('a[href="/approvals/approval-0"]')).not.toBeNull()
      expect(root.querySelector<HTMLSelectElement>('[data-testid="todo-due-filter"]')?.value).toBe('date')
      expect(root.querySelector<HTMLInputElement>('[data-testid="todo-due-date"]')?.value).toBe('2026-12-16')
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)
      expect(getTaskPageSpy).toHaveBeenCalledTimes(1)
    })

    it('restores a custom day after detail return and clears it on identity switch', async () => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-16T12:00:00.000'))
      const { createRouter, createMemoryHistory } = await import('vue-router')
      const { installTodoReturn } = await import('../src/todo/todoReturn')
      const router = createRouter({
        history: createMemoryHistory(),
        routes: [
          { path: '/todo', name: 'todo-center', component: {} },
          { path: '/tasks/:id', name: 'task-detail', component: {} },
        ],
      })
      localStorage.setItem(TOKEN_KEYS[0], 'viewer-a')
      const stop = installTodoReturn(router)
      try {
        await router.push('/todo')
        getTodoItemsSpy.mockResolvedValue({
          items: [
            dueItem('selected', { dueDate: '2026-12-16', dueTime: null }),
            dueItem('other', { dueDate: '2026-12-17', dueTime: null }),
            dueItem('undated'),
          ],
          sources: { task: 'ok' },
        })
        const first = await mountView()
        await chooseDue(first, 'date')
        await enterDueDate(first, '2026-12-16')
        const link = first.querySelector('[data-testid="todo-center-item"]')!
        link.addEventListener('click', event => event.preventDefault(), { once: true })
        link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        await router.push('/tasks/selected')
        await router.push('/todo')
        app?.unmount()
        container?.remove()

        const restored = await mountView()
        expect(restored.querySelector<HTMLSelectElement>('[data-testid="todo-due-filter"]')?.value).toBe('date')
        expect(restored.querySelector<HTMLInputElement>('[data-testid="todo-due-date"]')?.value).toBe('2026-12-16')
        expect(ids(restored)).toEqual(['selected'])

        localStorage.setItem(TOKEN_KEYS[0], 'viewer-b')
        window.dispatchEvent(new StorageEvent('storage', { key: TOKEN_KEYS[0] }))
        await flushUi(8)
        expect(restored.querySelector<HTMLSelectElement>('[data-testid="todo-due-filter"]')?.value).toBe('all')
        expect(restored.querySelector('[data-testid="todo-due-date"]')).toBeNull()
        expect(ids(restored)).toEqual(['selected', 'other', 'undated'])
      } finally {
        stop()
      }
    })
  })

  describe('personal task creation', () => {
    const input = (root: HTMLElement) => root.querySelector<HTMLInputElement>('[data-testid="todo-create-title"]')!
    const save = (root: HTMLElement) => root.querySelector<HTMLButtonElement>('[data-testid="todo-create-submit"]')!
    const notice = (root: HTMLElement) => root.querySelector('[data-testid="todo-create-notice"]')
    const saved = { kind: 'ok', id: 'tsk_1' }
    async function typeTitle(root: HTMLElement, title: string) {
      input(root).value = title
      input(root).dispatchEvent(new Event('input'))
      await nextTick()
    }
    function enter(target: HTMLElement, options: KeyboardEventInit = {}) {
      return target.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, ...options }))
    }

    beforeEach(() => {
      localStorage.setItem(TOKEN_KEYS[0], 'session-one')
      quick.canWrite = true
      quick.create.mockReset().mockResolvedValue(saved)
    })

    it.each(['canWrite', 'enabled', 'focused'] as const)('requires a visible, writable tasks entry (%s)', async gate => {
      quick[gate] = !quick[gate]
      const root = await mountView()
      expect(input(root)).toBeNull()
      expect(save(root)).toBeNull()
      quick[gate] = !quick[gate]
      window.dispatchEvent(new StorageEvent('storage', { key: 'user_permissions' }))
      await flushUi()
      expect(input(root)).not.toBeNull()
    })

    it('creates only a title, keeps filters and links to the hidden task after refreshing', async () => {
      getTodoItemsSpy.mockResolvedValue({ items: rows('task', 1), sources: { task: 'ok', approval: 'ok' } })
      const root = await mountView()
      root.querySelector<HTMLButtonElement>('[data-testid="todo-filter-task"]')!.click()
      await search(root, 'task')
      const due = root.querySelector<HTMLSelectElement>('[data-testid="todo-due-filter"]')!
      due.value = 'today'
      due.dispatchEvent(new Event('change'))
      expect(input(root).getAttribute('aria-label')).toBe('记给自己')
      await typeTitle(root, '  查看设备  ')
      enter(input(root))
      await flushUi()
      expect(quick.create).toHaveBeenCalledWith({ title: '查看设备', createKey: expect.any(String) })
      expect(quick.notify).toHaveBeenCalledTimes(1)
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)
      expect(input(root).value).toBe('')
      expect(due.value).toBe('today')
      expect(root.querySelector<HTMLInputElement>('[data-testid="todo-search"]')!.value).toBe('task')
      expect(root.querySelector('[data-testid="todo-filter-task"]')?.getAttribute('aria-pressed')).toBe('true')
      expect(root.querySelector('[data-testid="todo-no-match"]')).not.toBeNull()
      expect(notice(root)?.textContent).toContain('已记下')
      expect(notice(root)?.querySelector('a')?.getAttribute('href')).toBe('/tasks/tsk_1')
    })

    it('rejects invalid titles and ignores composition, held Enter and duplicate clicks', async () => {
      const root = await mountView()
      for (const invalid of ['  ', '\u200b', 'a\0b', '\ud800']) {
        await typeTitle(root, invalid)
        enter(input(root))
        save(root).click()
      }
      await typeTitle(root, '巡线')
      input(root).dispatchEvent(new Event('compositionstart'))
      enter(input(root))
      input(root).dispatchEvent(new Event('compositionend'))
      enter(input(root), { isComposing: true })
      enter(input(root), { keyCode: 229 })
      enter(input(root), { repeat: true })
      expect(enter(save(root), { repeat: true })).toBe(false)
      expect(quick.create).not.toHaveBeenCalled()
      save(root).click()
      save(root).click()
      await flushUi()
      expect(quick.create).toHaveBeenCalledTimes(1)
    })

    it('lets the title shrink beside the button in normal flow', async () => {
      const root = await mountView()
      root.style.width = '320px'
      const { default: source } = await import('../src/todo/views/TodoCenterView.vue?raw')
      const style = document.createElement('style')
      style.textContent = source.split('<style scoped>')[1].split('</style>')[0]
      root.append(style)
      const row = getComputedStyle(input(root).parentElement!)
      expect(row.display).toBe('flex')
      expect(['fixed', 'absolute', 'sticky']).not.toContain(row.position)
      expect(getComputedStyle(input(root)).minWidth).toMatch(/^0(px)?$/)
    })

    it('discards unfinished composition and late input from the previous account', async () => {
      const root = await mountView()
      const field = input(root)
      field.dispatchEvent(new Event('compositionstart'))
      await typeTitle(root, '旧草稿')
      localStorage.setItem(TOKEN_KEYS[0], 'session-two')
      window.dispatchEvent(new StorageEvent('storage', { key: TOKEN_KEYS[0] }))
      field.dispatchEvent(new Event('input'))
      await flushUi()
      expect(input(root).value).toBe('')
      field.dispatchEvent(new Event('compositionend'))
      field.dispatchEvent(new Event('input'))
      await flushUi()
      expect(input(root).value).toBe('')
    })

    it('rejects a silent session change before submit or before a response', async () => {
      const root = await mountView()
      await typeTitle(root, 'old')
      localStorage.setItem(TOKEN_KEYS[0], 'second')
      save(root).click()
      await flushUi()
      expect(quick.create).not.toHaveBeenCalled()
      expect(input(root).value).toBe('')
      window.dispatchEvent(new StorageEvent('storage', { key: TOKEN_KEYS[0] }))
      await flushUi()
      await typeTitle(root, 'second')
      save(root).click()
      localStorage.setItem(TOKEN_KEYS[0], 'third')
      await flushUi()
      expect(quick.create).toHaveBeenCalledTimes(1)
      expect(quick.notify).not.toHaveBeenCalled()
      expect(notice(root)).toBeNull()
      expect(input(root).value).toBe('')
    })

    it('warns before using a fresh key after a conflict', async () => {
      quick.create.mockResolvedValueOnce({ kind: 'error', status: 409 })
      const root = await mountView()
      await typeTitle(root, 'Inspect')
      save(root).click()
      await flushUi()
      expect(notice(root)?.textContent).toContain('请先核对')
      expect(quick.create).toHaveBeenCalledTimes(1)
      save(root).click()
      expect(quick.create.mock.calls[1][0].createKey).not.toBe(quick.create.mock.calls[0][0].createKey)
    })

    it.each([0, 200, 408, 503])('only retries on request with the same key after status %s', async status => {
      mocks.isZh = false
      quick.create.mockResolvedValueOnce({ kind: 'error', status })
      const root = await mountView()
      await typeTitle(root, 'Inspect')
      save(root).click()
      await flushUi()
      expect(quick.create).toHaveBeenCalledTimes(1)
      expect(quick.notify).not.toHaveBeenCalled()
      expect(input(root).value).toBe('Inspect')
      expect(notice(root)?.textContent).toContain('may already')
      expect(save(root).textContent).toBe('Retry')
      save(root).click()
      await flushUi()
      expect(quick.create.mock.calls[1][0].createKey).toBe(quick.create.mock.calls[0][0].createKey)
      expect(notice(root)?.textContent).toContain('Saved')
      await typeTitle(root, 'Inspect')
      save(root).click()
      expect(quick.create.mock.calls[2][0].createKey).not.toBe(quick.create.mock.calls[0][0].createKey)
    })

    it.each(['account', 'organization'])('drops the draft, key and late result on %s change', async change => {
      const { notifyAuthPrincipalChange } = await import('../src/composables/authPrincipal')
      let finish!: (value: unknown) => void
      quick.create.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      const root = await mountView()
      await typeTitle(root, 'Inspect')
      save(root).click()
      await nextTick()
      expect(input(root).readOnly).toBe(true)
      if (change === 'account') localStorage.setItem(TOKEN_KEYS[0], 'session-two')
      notifyAuthPrincipalChange()
      await flushUi()
      expect(input(root).value).toBe('')
      await typeTitle(root, 'Inspect')
      save(root).click()
      await flushUi()
      expect(quick.create.mock.calls[1][0].createKey).not.toBe(quick.create.mock.calls[0][0].createKey)
      finish({ kind: 'ok', id: 'tsk_old' })
      await flushUi()
      expect(notice(root)?.querySelector('a')?.getAttribute('href')).toBe('/tasks/tsk_1')
      expect(quick.notify).toHaveBeenCalledTimes(1)
      expect(getTodoItemsSpy).toHaveBeenCalledTimes(3)
      notifyAuthPrincipalChange()
      await nextTick()
      expect(notice(root)).toBeNull()
    })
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
      ['completed', { kind: 'ok', done: true }, '任务已完成'],
      ['personal', { kind: 'ok', done: false }, '你已完成，其他负责人仍需处理'],
      ['uncertain', { kind: 'error', status: 0 }, '无法确认结果，请先核对任务状态'],
    ] as const)('announces the %s result once and links the task after refresh', async (_kind, saved, message) => {
      quick.post.mockResolvedValueOnce(saved)
      const root = await mountView()
      getTodoItemsSpy.mockResolvedValueOnce({ ...list, items: [] })
      button(root).click()
      await flushUi(12)
      expect(button(root)).toBeNull()
      const result = notice(root)!
      expect(result.textContent).toContain(message)
      const link = result.querySelector('a')
      expect(link?.getAttribute('data-router-link-to')).toBe(item.href)
      expect(link?.textContent).toBe(`查看详情 · ${item.title}`)
      const announcements = Array.from(root.querySelectorAll('[role="status"], [role="alert"], [aria-live]'))
        .filter(region => region.textContent?.includes(item.title))
      expect(announcements).toEqual([result.closest('[role="status"]')])
      expect(announcements[0].textContent?.split(item.title)).toHaveLength(2)
    })

    it('replaces the title and link on consecutive completions and wraps long titles', async () => {
      mocks.isZh = false
      const next = { ...item, id: 'tsk_2', href: '/tasks/tsk_2', title: 'A'.repeat(300) }
      getTodoItemsSpy.mockResolvedValueOnce(list).mockResolvedValueOnce({ ...list, items: [next] })
        .mockResolvedValueOnce({ ...list, items: [] })
      quick.get.mockResolvedValueOnce({ kind: 'ok', task: detail })
        .mockResolvedValueOnce({ kind: 'ok', task: { ...detail, ...next } })
      quick.post.mockResolvedValue({ kind: 'ok', done: true })
      const root = await mountView()
      button(root).click()
      await flushUi(12)
      expect(notice(root)?.querySelector('a')?.textContent).toBe('View details · Review')
      expect(notice(root)?.querySelector('a')?.getAttribute('href')).toBe(item.href)
      button(root).click()
      await flushUi(12)
      const result = notice(root)!
      expect(result.textContent).not.toContain(item.title)
      expect(result.textContent).toContain('Task completed.')
      const link = result.querySelector('a')!
      expect(link.textContent).toBe(`View details · ${next.title}`)
      expect(link.getAttribute('href')).toBe(next.href)
      // Vitest does not load the component's stylesheet into jsdom.
      const { default: source } = await import('../src/todo/views/TodoCenterView.vue?raw')
      const style = document.createElement('style')
      style.textContent = source.split('<style scoped>')[1].split('</style>')[0]
      root.append(style)
      expect(getComputedStyle(link).overflowWrap).toBe('anywhere')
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

    it('retires an old confirmation when reconnect finds task permission revoked', async () => {
      vi.useFakeTimers()
      quick.get.mockResolvedValueOnce({ kind: 'ok', task: { ...detail, completionMode: 'any' } })
      const root = await mountView()
      button(root).click()
      await flushUi(10)
      expect(confirm(root)).not.toBeNull()

      getTodoItemsSpy.mockResolvedValueOnce({ items: [], sources: { approval: 'ok' } })
      capturedOnReconnected!()
      await vi.advanceTimersByTimeAsync(500)
      await flushUi(10)

      expect(quick.post).not.toHaveBeenCalled()
      expect(confirm(root)).toBeNull()
      expect(button(root)).toBeNull()
      expect(groupOf(root, 'task')).toBeNull()
    })

    it.each(['absent', 'no longer actionable'])('retires the confirmation when the task is %s after reconnect', async state => {
      vi.useFakeTimers()
      quick.get.mockResolvedValue({ kind: 'ok', task: { ...detail, completionMode: 'any' } })
      const root = await mountView()
      button(root).click()
      await flushUi(10)
      expect(confirm(root)).not.toBeNull()

      const items = state === 'absent' ? [] : [{ ...item, actionable: false }]
      getTodoItemsSpy.mockResolvedValueOnce({ items, sources: { task: 'ok' } })
        .mockResolvedValueOnce(list)
      capturedOnReconnected!()
      await vi.advanceTimersByTimeAsync(TASKS_SIGNAL_WINDOW_MS)
      await flushUi(10)
      expect(root.querySelectorAll('a[href="/tasks/tsk_1"]')).toHaveLength(items.length)
      expect(confirm(root)).toBeNull()

      capturedOnCountsUpdated!({ count: 1, sources: { task: 'ok' } })
      await flushUi(10)
      expect(confirm(root)).toBeNull()
      expect(button(root)).not.toBeNull()

      button(root).click()
      await flushUi(10)
      expect(quick.get).toHaveBeenCalledTimes(2)
      expect(quick.post).not.toHaveBeenCalled()
      expect(confirm(root)).not.toBeNull()
    })

    it('retires a late pre-submit detail read when a complete reconnect read omits the row', async () => {
      vi.useFakeTimers()
      let finish!: (value: unknown) => void
      quick.get.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      const root = await mountView()
      button(root).click()
      await flushUi()
      expect(quick.get).toHaveBeenCalledTimes(1)

      getTodoItemsSpy.mockResolvedValueOnce({ items: [], sources: { task: 'ok' } })
      capturedOnReconnected!()
      await vi.advanceTimersByTimeAsync(TASKS_SIGNAL_WINDOW_MS)
      await flushUi(10)
      expect(button(root)).toBeNull()

      // Reassignment can restore exactly the same ID and version before the old GET returns.
      getTodoItemsSpy.mockResolvedValueOnce(list)
      capturedOnCountsUpdated!({ count: 1, sources: { task: 'ok' } })
      await flushUi(10)
      finish({ kind: 'ok', task: detail })
      await flushUi(10)
      expect(quick.post).not.toHaveBeenCalled()
      expect(notice(root)).toBeNull()
      expect(button(root).disabled).toBe(false)
      expect(confirm(root)).toBeNull()
    })

    it.each(['loaded', 'interrupted'])('keeps a hidden confirmation during pagination when the next page is %s', async state => {
      vi.useFakeTimers()
      quick.get.mockResolvedValueOnce({ kind: 'ok', task: { ...detail, completionMode: 'any' } })
      const root = await mountView()
      button(root).click()
      await flushUi(10)
      expect(confirm(root)).not.toBeNull()
      await search(root, 'Review 2')

      const tasks = Array.from({ length: 101 }, (_, index) => index === 100 ? item : {
        ...item,
        id: `tsk_${index + 2}`,
        title: `Review ${index + 2}`,
        href: `/tasks/tsk_${index + 2}`,
      })
      let finish!: (value: unknown) => void
      getTodoItemsSpy.mockResolvedValueOnce({ items: tasks.slice(0, 100), sources: { task: 'ok' } })
      getTaskPageSpy.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      capturedOnReconnected!()
      await vi.advanceTimersByTimeAsync(TASKS_SIGNAL_WINDOW_MS)
      await flushUi(10)
      expect(getTaskPageSpy).toHaveBeenCalledWith(99)

      finish({ items: state === 'loaded' ? tasks.slice(99) : [], total: 101 })
      await flushUi(12)
      if (state === 'interrupted') {
        expect(root.querySelector('[data-testid="todo-more-failed"]')).not.toBeNull()
        capturedOnCountsUpdated!({ count: 1, sources: { task: 'ok' } })
        await flushUi(10)
      }
      await search(root, '')
      if (state === 'loaded') root.querySelector<HTMLElement>('[data-testid="todo-next"]')!.click()
      await flushUi()
      expect(confirm(root)).not.toBeNull()
      expect(quick.post).not.toHaveBeenCalled()
    })

    it('keeps an already-sent POST alive through an empty authoritative refresh and shows its result', async () => {
      vi.useFakeTimers()
      let release!: (value: unknown) => void
      quick.post.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
      const root = await mountView()
      button(root).click()
      await flushUi(10)
      expect(quick.post).toHaveBeenCalledTimes(1)

      const empty = { items: [], sources: { task: 'ok' } }
      getTodoItemsSpy.mockResolvedValueOnce(empty).mockResolvedValueOnce(empty)
      capturedOnReconnected!()
      await vi.advanceTimersByTimeAsync(TASKS_SIGNAL_WINDOW_MS)
      await flushUi(10)
      expect(notice(root)).toBeNull()

      release({ kind: 'ok', done: false })
      await flushUi(12)
      expect(quick.notify).toHaveBeenCalledTimes(1)
      expect(notice(root)?.textContent).toContain('已完成')
      expect(quick.post).toHaveBeenCalledTimes(1)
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
      expect(notice(root)?.querySelector('a')).toBeNull()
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

    const earlier = { ...item, id: 'tsk_2', href: '/tasks/tsk_2', title: 'Earlier' }
    const later = { ...item, id: 'tsk_3', href: '/tasks/tsk_3', title: 'Later' }
    const anyDetail = { kind: 'ok', task: { ...detail, completionMode: 'any' } }
    const cancel = (root: HTMLElement) => root.querySelector<HTMLButtonElement>('[data-testid="todo-quick-cancel"]')!
    function completeFor(root: HTMLElement, task: PendingItem): HTMLButtonElement {
      return button(root.querySelector(`li a[href="${task.href}"]`)!.closest('li')!)
    }

    async function askToComplete(items: PendingItem[] = [item]): Promise<HTMLElement> {
      quick.get.mockResolvedValue(anyDetail)
      quick.post.mockResolvedValue({ kind: 'ok', done: true })
      getTodoItemsSpy.mockResolvedValueOnce({ items, sources: { task: 'ok', approval: 'ok' } })
      const root = await mountView()
      const start = completeFor(root, item)
      start.focus()
      start.click()
      await flushUi(10)
      return root
    }

    it('focuses confirm and returns to the same task on cancel', async () => {
      const root = await askToComplete([earlier, item, later])
      expect(document.activeElement).toBe(confirm(root))
      cancel(root).focus()
      cancel(root).click()
      await flushUi()
      expect(document.activeElement).toBe(completeFor(root, item))
    })

    it.each(['confirm', 'cancel', 'next task'])('blocks only held Enter on %s', async target => {
      const root = await askToComplete([item, later])
      if (target === 'next task') {
        getTodoItemsSpy.mockResolvedValueOnce({ ...list, items: [later] })
        confirm(root).click()
        await flushUi(12)
        quick.get.mockResolvedValueOnce({ kind: 'ok', task: { ...detail, ...later } })
      }
      if (target === 'cancel') cancel(root).focus()
      const control = target === 'next task' ? completeFor(root, later) : target === 'cancel' ? cancel(root) : confirm(root)
      expect(document.activeElement).toBe(control)
      const keydown = (key: string, repeat: boolean) => control.dispatchEvent(
        new KeyboardEvent('keydown', { key, repeat, bubbles: true, cancelable: true }),
      )
      expect(keydown('Enter', false)).toBe(true)
      expect(keydown(' ', true)).toBe(true)
      // jsdom does not click a button for an uncancelled Enter.
      if (keydown('Enter', true)) control.click()
      await flushUi(12)
      expect(quick.post).toHaveBeenCalledTimes(target === 'next task' ? 1 : 0)
      expect(document.activeElement).toBe(control)
    })

    it.each(['next', 'previous', 'heading', 'left and blurred'])('respects focus after direct completion (%s)', async target => {
      const items = target === 'previous' ? [earlier, later, item] : target === 'heading' ? [item] : [earlier, item, later]
      getTodoItemsSpy.mockResolvedValueOnce({ ...list, items })
        .mockResolvedValueOnce({ ...list, items: items.filter(entry => entry !== item) })
      const root = await mountView()
      const start = completeFor(root, item)
      start.focus()
      start.click()
      if (target === 'left and blurred') {
        const field = root.querySelector<HTMLInputElement>('[data-testid="todo-search"]')!
        field.focus()
        field.blur()
      }
      await flushUi(12)
      expect(quick.post).toHaveBeenCalledTimes(1)
      expect(root.querySelector(`li a[href="${item.href}"]`)).toBeNull()
      const expected = target === 'heading' ? root.querySelector('h1') : target === 'left and blurred'
        ? document.body : completeFor(root, later)
      expect(document.activeElement).toBe(expected)
    })

    it('focuses the next task once when completing during pagination', async () => {
      const items = [item, later, ...rows('task', 98)]
      let finish!: (value: unknown) => void
      getTaskPageSpy.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
      getTodoItemsSpy.mockResolvedValueOnce({ ...list, items })
        .mockResolvedValueOnce({ ...list, items: items.slice(1) })
      const root = await mountView()
      expect(getTaskPageSpy).toHaveBeenCalledWith(99)
      expect(root.querySelector('[data-testid="todo-center-loading"]')).not.toBeNull()
      const start = completeFor(root, item)
      start.focus()
      start.click()
      await flushUi(12)
      expect(quick.post).toHaveBeenCalledTimes(1)
      expect(root.querySelectorAll('li[data-todo-key]')).toHaveLength(99)
      expect(document.activeElement).toBe(completeFor(root, later))
      const search = root.querySelector<HTMLInputElement>('[data-testid="todo-search"]')!
      search.focus()
      finish({ items: items.slice(99), total: 100 })
      await flushUi(10)
      expect(document.activeElement).toBe(search)
      expect(root.querySelectorAll('li[data-todo-key]')).toHaveLength(99)
    })

    it.each(['page end', 'signal first', 'completion first', 'moved away'])('keeps the next task focused across page reads (%s)', async scenario => {
      vi.useFakeTimers()
      const tasks = Array.from({ length: 102 }, (_, i) => ({
        ...item, id: `tsk_${i + 1}`, href: `/tasks/tsk_${i + 1}`, title: `Task ${i + 1}`,
      }))
      const index = scenario === 'page end' ? 99 : 0
      const remaining = tasks.filter((_, i) => i !== index)
      if (scenario === 'signal first') [remaining[0], remaining[1]] = [remaining[1], remaining[0]]
      getTodoItemsSpy.mockResolvedValueOnce({ ...list, items: tasks.slice(0, 100) })
        .mockResolvedValue({ ...list, items: remaining.slice(0, 100) })
      const pages: Array<(value: unknown) => void> = []
      getTaskPageSpy.mockImplementation(() => new Promise(resolve => { pages.push(resolve) }))
      quick.get.mockResolvedValueOnce({ kind: 'ok', task: { ...detail, ...tasks[index] } })
      const root = await mountView()
      expect(pages).toHaveLength(1)
      const start = completeFor(root, tasks[index])
      start.focus()
      start.click()
      await flushUi(12)
      expect(quick.post).toHaveBeenCalledTimes(1)
      expect(pages).toHaveLength(2)
      const lastPage = { items: remaining.slice(99), total: remaining.length }
      if (scenario !== 'page end') {
        capturedOnTasksCountsUpdated!()
        await vi.advanceTimersByTimeAsync(TASKS_SIGNAL_WINDOW_MS)
        expect(pages).toHaveLength(3)
        const [first, last] = scenario === 'signal first' ? [pages[2], pages[1]] : [pages[1], pages[2]]
        first(lastPage)
        await flushUi(12)
        expect(document.activeElement).toBe(document.body)
        if (scenario === 'moved away') {
          const field = root.querySelector<HTMLInputElement>('[data-testid="todo-search"]')!
          field.focus()
          field.blur()
        }
        last(lastPage)
      } else {
        pages[1](lastPage)
      }
      pages[0]({ items: tasks.slice(99), total: tasks.length })
      await flushUi(12)
      expect(root.querySelector('[data-testid="todo-center-loading"]')).toBeNull()
      expect(document.activeElement).toBe(scenario === 'moved away' ? document.body : completeFor(root, tasks[index + 1]))
    })

    it.each(['next', 'previous', 'heading', 'link'] as const)('focuses the %s after confirmed completion', async target => {
      const approval = { ...later, source: 'approval', id: item.id, href: '/approvals/review' }
      const items = target === 'next' ? [earlier, item, later] : target === 'previous' ? [earlier, later, item]
        : target === 'link' ? [item, approval] : [item]
      const root = await askToComplete(items)
      getTodoItemsSpy.mockResolvedValueOnce({ items: items.filter(entry => entry !== item), sources: { task: 'ok', approval: 'ok' } })
      confirm(root).click()
      await flushUi(12)
      const expected = target === 'heading' ? root.querySelector('h1') : target === 'link'
        ? root.querySelector('li a') : completeFor(root, later)
      expect(document.activeElement).toBe(expected)
    })

    it.each(['unfocused', 'search', 'left and blurred', 'pointer', 'click', 'refresh', 'filter'] as const)(
      'does not pull focus to a late confirmation after %s', async change => {
        let release!: (value: unknown) => void
        quick.get.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
        const root = await mountView()
        const field = root.querySelector<HTMLInputElement>('[data-testid="todo-search"]')!
        if (change !== 'unfocused') button(root).focus()
        button(root).click()
        await flushUi()
        expect(confirm(root)).toBeNull()
        if (change === 'search' || change === 'left and blurred') field.focus()
        if (change === 'left and blurred') field.blur()
        if (change === 'pointer') root.querySelector('h1')!.dispatchEvent(new Event('pointerdown', { bubbles: true }))
        if (change === 'click') root.querySelector('h1')!.click()
        if (change === 'refresh') capturedOnCountsUpdated!({ count: 1, sources: list.sources })
        if (change === 'filter') {
          await search(root, 'Rev')
          await search(root, '')
        }
        await flushUi()
        release(anyDetail)
        await flushUi(10)
        expect(confirm(root)).not.toBeNull()
        expect(document.activeElement).toBe(change === 'search' ? field : document.body)
      },
    )

    it('leaves focus elsewhere when cancel swaps the buttons', async () => {
      const root = await askToComplete()
      cancel(root).click()
      const field = root.querySelector<HTMLInputElement>('[data-testid="todo-search"]')!
      field.focus()
      await flushUi()
      expect(document.activeElement).toBe(field)
    })

    it('does not advance during a pending write or after rejection', async () => {
      const root = await askToComplete([item, later])
      let release!: (value: unknown) => void
      quick.post.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
      confirm(root).click()
      await flushUi(10)
      expect(quick.post).toHaveBeenCalledTimes(1)
      expect(document.activeElement).toBe(document.body)
      release({ kind: 'error', status: 409 })
      await flushUi(12)
      expect(notice(root)?.textContent).toContain('暂时无法完成')
      expect(document.activeElement).toBe(document.body)
    })

    it.each(['stay', 'typing', 'external refresh', 'account change', 'silent switch', 'failed read'] as const)(
      'waits for the completion read and respects %s', async change => {
        const root = await askToComplete([item, later])
        let release!: (value: unknown) => void
        getTodoItemsSpy.mockReturnValueOnce(new Promise(resolve => { release = resolve }))
        confirm(root).click()
        await flushUi(10)
        expect(getTodoItemsSpy).toHaveBeenCalledTimes(2)
        expect(document.activeElement).toBe(document.body)
        const field = root.querySelector<HTMLInputElement>('[data-testid="todo-search"]')!
        if (change === 'typing') {
          field.focus()
          await search(root, 'Lat')
        }
        if (change === 'external refresh') {
          getTodoItemsSpy.mockResolvedValueOnce({ ...list, items: [later] })
          capturedOnCountsUpdated!({ count: 1, sources: list.sources })
        }
        if (change === 'account change' || change === 'silent switch') {
          localStorage.setItem(TOKEN_KEYS[0], 'session-two')
          if (change === 'account change') window.dispatchEvent(new StorageEvent('storage', { key: TOKEN_KEYS[0] }))
        }
        await flushUi()
        release(change === 'failed read' ? Promise.reject(new Error('offline')) : { ...list, items: [later] })
        await flushUi(12)
        const expected = change === 'stay' ? completeFor(root, later) : change === 'typing' ? field : document.body
        expect(document.activeElement).toBe(expected)
      },
    )

    it.each([true, false])('wraps the confirmation below a long title at 390px (zh=%s)', async zh => {
      mocks.isZh = zh
      const long = { ...item, title: 'A'.repeat(300) }
      quick.get.mockResolvedValueOnce({ kind: 'ok', task: { ...anyDetail.task, ...long } })
      const root = await askToComplete([long])
      const { default: source } = await import('../src/todo/views/TodoCenterView.vue?raw')
      const style = document.createElement('style')
      style.textContent = source.split('<style scoped>')[1].split('</style>')[0]
      root.append(style)
      // jsdom parses media rules but does not apply them for a viewport.
      for (const rule of Array.from(style.sheet!.cssRules)) {
        if (!(rule instanceof CSSMediaRule)) continue
        const maxWidth = rule.conditionText.match(/^\(max-width:\s*(\d+)px\)$/)
        if (maxWidth && Number(maxWidth[1]) >= 390) {
          style.textContent += Array.from(rule.cssRules, entry => entry.cssText).join('\n')
        }
      }
      const actions = confirm(root).parentElement!
      const row = actions.closest('li')!
      const link = row.querySelector('a')!
      expect(actions.previousElementSibling).toBe(link)
      expect(confirm(root).textContent).toBe(zh ? '确认完成整项任务' : 'Confirm for everyone')
      expect(cancel(root).textContent).toBe(zh ? '取消' : 'Cancel')
      expect(link.textContent).toContain(long.title)
      expect(getComputedStyle(link).overflowWrap).toBe('anywhere')
      expect(getComputedStyle(link).minWidth).toBe('0')
      expect(getComputedStyle(row).display).toBe('flex')
      expect(getComputedStyle(row).flexWrap).toBe('wrap')
      expect(getComputedStyle(actions).display).toBe('flex')
      expect(getComputedStyle(actions).flexBasis).toBe('100%')
      expect(getComputedStyle(actions).flexWrap).toBe('wrap')
      for (const action of [confirm(root), cancel(root)]) {
        expect(getComputedStyle(action).flexShrink).toBe('0')
        expect(getComputedStyle(action).maxWidth).toBe('100%')
        expect(getComputedStyle(action).whiteSpace).toBe('nowrap')
      }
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

  describe('attendance items in the company zone (owner ruling 2026-12-17)', () => {
    const UPDATED = '2026-12-05T02:00:00.000Z'
    const attendanceItem = (id: string, request = 'r1') => ({ source: 'approval', id, title: '考勤审批 · 请假', href: `/approval/attendance?requestId=${request}`,
      updatedAt: UPDATED, actionable: true, workflowKey: 'attendance.request' })
    const nativeItem = { source: 'approval', id: 'apv_native', title: '采购申请', href: '/approvals/apv_native', updatedAt: UPDATED,
      actionable: true, workflowKey: 'approval-product-template' }
    // The company-zone read goes through the real apiFetch; only the network is replaced.
    let fetchSpy: ReturnType<typeof vi.spyOn> | null = null
    afterEach(() => { fetchSpy?.mockRestore(); fetchSpy = null })
    const rulesMeCalls = () => (fetchSpy?.mock.calls ?? []).filter(([input]) => String(input).includes('/api/attendance/rules/me'))
    const rulesMe = (zone = 'Asia/Shanghai') => new Response(JSON.stringify({ ok: true, data: { orgId: 'org-a', attendanceTimeContext: {
      resolvedForInstant: UPDATED, effectiveTimezone: zone, timezoneSource: 'system_default', mode: 'default_only',
      policyVersion: 1, referenceId: 'rule-a', version: 1, nextEffectiveBoundary: null,
      currentLocalDate: new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date(UPDATED)),
    } } }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    const pendingList = (orgs: Record<string, string>) => ({
      data: Object.entries(orgs).map(([id, orgId]) => ({ id, workflowKey: 'attendance.request', formSnapshot: { orgId } })),
      total: Object.keys(orgs).length,
    })
    function serveZone(orgs: Record<string, string>, answer: () => Response | Promise<Response> = () => rulesMe()) {
      fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => String(input).includes('/api/attendance/rules/me')
        ? answer() : new Response('{}', { status: 404 }))
      zoneMocks.listApprovals.mockResolvedValue(pendingList(orgs))
    }
    const DEVICE_TIME = '更新于 2026/12/4 21:00:00 (-05:00 · 纽约)'
    const COMPANY_TIME = '更新于 2026/12/5 10:00:00 (+08:00 · 北京)'
    const ITEM = '/approval/attendance?requestId=r1'
    async function listRefresh(cycles = 12): Promise<void> {
      capturedOnCountsUpdated!({ count: 1, sources: { approval: 'ok' } })
      await flushUi(cycles)
    }
    const updated = (root: HTMLElement, href: string) => Array.from(root.querySelectorAll('[data-testid="todo-center-item"]'))
      .find(el => el.getAttribute('data-router-link-to') === href)
      ?.querySelector('[data-testid="todo-center-item-updated-at"]')?.textContent?.trim()

    it('shows an attendance item of the reader\'s organization in the company zone; other items unchanged', async () => {
      serveZone({ apv_att: 'org-a' })
      getTodoItemsSpy.mockResolvedValue({ items: [attendanceItem('apv_att'), nativeItem], sources: { approval: 'ok' } })
      const root = await mountView()
      await vi.waitFor(() => expect(updated(root, '/approval/attendance?requestId=r1')).toBe('更新于 2026/12/5 10:00:00 (+08:00 · 北京)'))

      expect(updated(root, '/approvals/apv_native')).toBe(`更新于 ${new Date(UPDATED).toLocaleString('zh-CN')}`)
      expect(zoneMocks.listApprovals).toHaveBeenCalledWith(
        expect.objectContaining({ tab: 'pending', workflowKey: 'attendance.request' }), expect.any(Function))
      expect(rulesMeCalls()).toHaveLength(1)
    })

    it('labels the device zone for an attendance item the pending list does not return, and does not ask again', async () => {
      serveZone({ apv_other: 'org-a' })
      getTodoItemsSpy.mockImplementation(async () => ({ items: [attendanceItem('apv_att')], sources: { approval: 'ok' } }))
      const root = await mountView()
      await vi.waitFor(() => expect(updated(root, ITEM)).toBe(DEVICE_TIME))
      expect(zoneMocks.listApprovals).toHaveBeenCalledTimes(1)

      await listRefresh()
      expect(updated(root, ITEM)).toBe(DEVICE_TIME)
      expect(zoneMocks.listApprovals).toHaveBeenCalledTimes(1)

      // A new item is asked for once; the one the list did not return is not what triggers a read.
      zoneMocks.listApprovals.mockResolvedValue(pendingList({ apv_new: 'org-a' }))
      getTodoItemsSpy.mockImplementation(async () => ({ items: [attendanceItem('apv_att'), attendanceItem('apv_new', 'r2')], sources: { approval: 'ok' } }))
      await listRefresh()
      expect(updated(root, '/approval/attendance?requestId=r2')).toBe(COMPANY_TIME)
      expect(updated(root, ITEM)).toBe(DEVICE_TIME)
      await listRefresh()
      expect(zoneMocks.listApprovals).toHaveBeenCalledTimes(2)
    })

    it('a new attendance item waits alone: items whose organization is known keep their time', async () => {
      serveZone({ apv_att: 'org-a' })
      getTodoItemsSpy.mockResolvedValue({ items: [attendanceItem('apv_att')], sources: { approval: 'ok' } })
      const root = await mountView()
      await vi.waitFor(() => expect(updated(root, ITEM)).toBe(COMPANY_TIME))

      let release!: (value: unknown) => void
      zoneMocks.listApprovals.mockReturnValue(new Promise(resolve => { release = resolve }))
      getTodoItemsSpy.mockResolvedValue({ items: [attendanceItem('apv_att'), attendanceItem('apv_new', 'r2')], sources: { approval: 'ok' } })
      await listRefresh()
      expect(updated(root, ITEM)).toBe(COMPANY_TIME)
      expect(updated(root, '/approval/attendance?requestId=r2')).toBe('更新于 …')

      release(pendingList({ apv_att: 'org-a', apv_new: 'org-a' }))
      await flushUi(12)
      expect(updated(root, ITEM)).toBe(COMPANY_TIME)
      expect(updated(root, '/approval/attendance?requestId=r2')).toBe(COMPANY_TIME)
    })

    it('a list refresh reads the zone again after a failed read, shows the device time meanwhile, then stops asking', async () => {
      let release!: (value: Response) => void
      const answers = [
        () => new Response('{}', { status: 503 }),
        () => new Response('{}', { status: 503 }),
        () => new Promise<Response>(resolve => { release = resolve }),
      ]
      serveZone({ apv_att: 'org-a' }, () => answers.shift()!())
      getTodoItemsSpy.mockImplementation(async () => ({ items: [attendanceItem('apv_att')], sources: { approval: 'ok' } }))
      const root = await mountView()
      await vi.waitFor(() => expect(updated(root, ITEM)).toBe(DEVICE_TIME))
      await flushUi(12)
      expect(rulesMeCalls()).toHaveLength(1)

      await listRefresh()
      expect(rulesMeCalls()).toHaveLength(2)
      await listRefresh()
      expect(rulesMeCalls()).toHaveLength(3)
      expect(updated(root, ITEM)).toBe(DEVICE_TIME)

      release(rulesMe())
      await vi.waitFor(() => expect(updated(root, ITEM)).toBe(COMPANY_TIME))
      await listRefresh()
      expect(rulesMeCalls()).toHaveLength(3)
      expect(zoneMocks.listApprovals).toHaveBeenCalledTimes(1)
    })

    it('a list refresh repeats a failed organization lookup, shows the device time meanwhile, then stops asking', async () => {
      serveZone({})
      let release!: (value: unknown) => void
      zoneMocks.listApprovals.mockReset()
        .mockRejectedValueOnce(new Error('503'))
        .mockRejectedValueOnce(new Error('503'))
        .mockReturnValueOnce(new Promise(resolve => { release = resolve }))
      getTodoItemsSpy.mockImplementation(async () => ({ items: [attendanceItem('apv_att')], sources: { approval: 'ok' } }))
      const root = await mountView()
      await vi.waitFor(() => expect(updated(root, ITEM)).toBe(DEVICE_TIME))
      await flushUi(12)
      expect(zoneMocks.listApprovals).toHaveBeenCalledTimes(1)

      await listRefresh()
      expect(zoneMocks.listApprovals).toHaveBeenCalledTimes(2)
      await listRefresh()
      expect(zoneMocks.listApprovals).toHaveBeenCalledTimes(3)
      expect(updated(root, ITEM)).toBe(DEVICE_TIME)
      // The lookup is still running: another refresh does not send a second one.
      await listRefresh()
      expect(zoneMocks.listApprovals).toHaveBeenCalledTimes(3)

      release(pendingList({ apv_att: 'org-a' }))
      await vi.waitFor(() => expect(updated(root, ITEM)).toBe(COMPANY_TIME))
      await listRefresh()
      expect(zoneMocks.listApprovals).toHaveBeenCalledTimes(3)
      expect(rulesMeCalls()).toHaveLength(1)
    })

    it('a default rule saved as UTC is a company zone that is not set: the item uses the labeled device zone', async () => {
      serveZone({ apv_att: 'org-a' }, () => rulesMe('UTC'))
      getTodoItemsSpy.mockImplementation(async () => ({ items: [attendanceItem('apv_att')], sources: { approval: 'ok' } }))
      const root = await mountView()
      await vi.waitFor(() => expect(rulesMeCalls()).toHaveLength(1))
      await flushUi(12)
      expect(updated(root, ITEM)).toBe(DEVICE_TIME)
      await listRefresh()
      expect(rulesMeCalls()).toHaveLength(1)
    })

    it('a New York company: items from both halves of the year each carry their own offset', async () => {
      zoneMocks.deviceZone = 'Asia/Kolkata'
      serveZone({ apv_att: 'org-a', apv_new: 'org-a' }, () => rulesMe('America/New_York'))
      getTodoItemsSpy.mockResolvedValue({ items: [
        attendanceItem('apv_att'), { ...attendanceItem('apv_new', 'r2'), updatedAt: '2026-07-05T02:00:00.000Z' },
      ], sources: { approval: 'ok' } })
      const root = await mountView()
      await vi.waitFor(() => expect(updated(root, ITEM)).toBe('更新于 2026/12/4 21:00:00 (-05:00 · 纽约)'))
      expect(updated(root, '/approval/attendance?requestId=r2')).toBe('更新于 2026/7/4 22:00:00 (-04:00 · 纽约)')
    })

    it('typing in the search box rebuilds no attendance label, and the device zone is read once', async () => {
      serveZone({ apv_att: 'org-a', apv_new: 'org-a' })
      getTodoItemsSpy.mockImplementation(async () => ({
        items: [attendanceItem('apv_att'), attendanceItem('apv_new', 'r2'), nativeItem], sources: { approval: 'ok' },
      }))
      const root = await mountView()
      await vi.waitFor(() => expect(updated(root, ITEM)).toBe(COMPANY_TIME))
      await flushUi(12)

      const built = zoneMocks.rowLabels
      expect(built).toBeGreaterThan(0)
      for (const text of ['考', '考勤', '考勤审批']) await search(root, text)
      expect(updated(root, ITEM)).toBe(COMPANY_TIME)
      expect(zoneMocks.rowLabels).toBe(built)
      await listRefresh()
      expect(zoneMocks.deviceZoneReads).toBe(1)
    })

    it('labels the device zone for an attendance item of another organization', async () => {
      serveZone({ apv_att: 'org-b' })
      getTodoItemsSpy.mockResolvedValue({ items: [attendanceItem('apv_att')], sources: { approval: 'ok' } })
      const root = await mountView()
      await vi.waitFor(() => expect(zoneMocks.listApprovals).toHaveBeenCalled())
      await flushUi()
      expect(updated(root, '/approval/attendance?requestId=r1')).toBe('更新于 2026/12/4 21:00:00 (-05:00 · 纽约)')
    })

    it('without attendance read: no reads, and the attendance item uses the labeled device zone', async () => {
      zoneMocks.attendanceRead = false
      serveZone({ apv_att: 'org-a' })
      getTodoItemsSpy.mockResolvedValue({ items: [attendanceItem('apv_att')], sources: { approval: 'ok' } })
      const root = await mountView()

      expect(updated(root, '/approval/attendance?requestId=r1')).toBe('更新于 2026/12/4 21:00:00 (-05:00 · 纽约)')
      expect(rulesMeCalls()).toHaveLength(0)
      expect(zoneMocks.listApprovals).not.toHaveBeenCalled()
    })

    it('a page without attendance items sends no company-zone read', async () => {
      serveZone({})
      getTodoItemsSpy.mockResolvedValue({ items: [nativeItem], sources: { approval: 'ok' } })
      await mountView()
      expect(rulesMeCalls()).toHaveLength(0)
      expect(zoneMocks.listApprovals).not.toHaveBeenCalled()
    })

    it('attendance read granted after the first render switches the item to the company zone', async () => {
      localStorage.setItem(TOKEN_KEYS[0], 'viewer')
      zoneMocks.attendanceRead = false
      serveZone({ apv_att: 'org-a' })
      getTodoItemsSpy.mockImplementation(async () => ({ items: [attendanceItem('apv_att')], sources: { approval: 'ok' } }))
      const root = await mountView()
      expect(updated(root, '/approval/attendance?requestId=r1')).toBe('更新于 2026/12/4 21:00:00 (-05:00 · 纽约)')
      expect(rulesMeCalls()).toHaveLength(0)

      zoneMocks.attendanceRead = true
      window.dispatchEvent(new StorageEvent('storage', { key: 'user_permissions' }))
      await flushUi(12)
      expect(updated(root, '/approval/attendance?requestId=r1')).toBe('更新于 2026/12/5 10:00:00 (+08:00 · 北京)')
      expect(rulesMeCalls()).toHaveLength(1)
      expect(zoneMocks.listApprovals).toHaveBeenCalledTimes(1)
    })

    describe('a 401 for one of the two extra reads, both sent through the real clients', () => {
      const RULES_ME = '/api/attendance/rules/me'
      const PENDING_LIST = '/api/approvals?'
      let release: () => void = () => {}
      beforeEach(() => {
        // apiFetch ignores further 401s for 3 s after one sign-out; a fake timer ends that window
        // between cases, so an unguarded 401 is seen in every case.
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      })
      afterEach(() => { vi.runOnlyPendingTimers() })

      async function mountWithHeld401(held: string): Promise<void> {
        const gate = new Promise<void>((resolve) => { release = resolve })
        fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
          if (!String(input).includes(held)) return new Response('{}', { status: 404 })
          await gate
          return new Response('{}', { status: 401 })
        })
        zoneMocks.listApprovals.mockImplementation(zoneMocks.realListApprovals)
        getTodoItemsSpy.mockResolvedValue({ items: [attendanceItem('apv_att')], sources: { approval: 'ok' } })
        localStorage.setItem(TOKEN_KEYS[0], 'viewer-one')
        await mountView()
        const sent = fetchSpy.mock.calls.filter(([input]) => String(input).includes(held))
        expect(sent).toHaveLength(1)
        expect(new Headers(sent[0]![1]?.headers).get('Authorization')).toBe('Bearer viewer-one')
      }

      it.each([RULES_ME, PENDING_LIST])('%s: a retired session\'s late 401 does not sign out the new account', async (held) => {
        await mountWithHeld401(held)
        localStorage.setItem(TOKEN_KEYS[0], 'viewer-two')
        release()
        await flushUi(12)
        expect(localStorage.getItem(TOKEN_KEYS[0])).toBe('viewer-two')
      })

      it.each([RULES_ME, PENDING_LIST])('%s: a 401 for the current session still signs it out', async (held) => {
        await mountWithHeld401(held)
        release()
        await flushUi(12)
        expect(localStorage.getItem(TOKEN_KEYS[0])).toBeNull()
      })
    })
  })
})

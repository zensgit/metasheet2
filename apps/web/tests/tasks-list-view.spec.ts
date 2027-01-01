import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'

const CREATE_KEY = /^[0-9a-f-]{36}$/

const h = vi.hoisted(() => ({
  loadTasksContext: vi.fn(),
  listTasks: vi.fn(),
  getTask: vi.fn(),
  // M3: a detail-route mount (the boundary test near the bottom of this file) now also reads
  // comments and resolves the viewer's own id. Neither is exercised by this file's own
  // assertions (see tasks-detail-m3.spec.ts) — stubbed to harmless defaults so that mount does
  // not throw.
  listComments: vi.fn(),
  getCurrentUserId: vi.fn(),
  createTask: vi.fn(),
  completeTask: vi.fn(),
  reopenTask: vi.fn(),
  notifyTasksChanged: vi.fn(),
  // M4 FE-4: a detail-route mount also reads the viewer's lists, and the editor / lists section can
  // send their writes. None is exercised here (tasks-detail-m4.spec.ts covers them) — stubbed so
  // that mount does not throw.
  listAllTaskLists: vi.fn(),
  patchTask: vi.fn(),
  addTaskToList: vi.fn(),
  removeTaskFromList: vi.fn(),
  resolveViewerTimeZone: vi.fn(),
  // M4 FE-5: a list-route mount also mounts the lists sidebar, which reads one page of the viewer's
  // lists and can create one. Neither is exercised here (tasks-lists-sidebar.spec.ts covers them)
  // — stubbed so that mount does not throw.
  listTaskLists: vi.fn(),
  createTaskList: vi.fn(),
  // M4 FE-7: the assigned view's rows render through the personal grouping board, which reads the
  // viewer's groups and placements. Neither is exercised here (tasks-groups.spec.ts covers them) —
  // stubbed with the answer for a viewer without groups (the synthetic default group, no
  // placements), under which the board shows the rows in the plain list's order.
  listUserGroups: vi.fn(),
  listUserGroupItems: vi.fn(),
  route: { params: {} as Record<string, string> },
  router: { push: vi.fn() },
}))

// M3: `useRouter` added — TasksView's delete-task action pushes `/tasks` on success (its own
// coverage is in tasks-detail-m3.spec.ts); this file never triggers it, but the composable is
// called unconditionally at setup, so it must resolve to SOMETHING or every mount here throws.
vi.mock('vue-router', () => ({
  useRoute: () => h.route,
  useRouter: () => h.router,
}))

vi.mock('../src/tasks/tasksContext', () => ({
  loadTasksContext: h.loadTasksContext,
}))

vi.mock('../src/tasks/tasksApi', () => ({
  listTasks: h.listTasks,
  getTask: h.getTask,
  // Package 1b: the detail page reads the names on the task; a bare stub answers undefined,
  // which the page reads as "no names" and leaves the ids as they are.
  getTaskPeople: vi.fn(),
  getParentCandidates: vi.fn(),
  listComments: h.listComments,
  createTask: h.createTask,
  completeTask: h.completeTask,
  reopenTask: h.reopenTask,
  listAllTaskLists: h.listAllTaskLists,
  patchTask: h.patchTask,
  addTaskToList: h.addTaskToList,
  removeTaskFromList: h.removeTaskFromList,
  resolveViewerTimeZone: h.resolveViewerTimeZone,
  listTaskLists: h.listTaskLists,
  createTaskList: h.createTaskList,
  listUserGroups: h.listUserGroups,
  listUserGroupItems: h.listUserGroupItems,
}))

vi.mock('../src/tasks/tasksBadgeBus', () => ({
  notifyTasksChanged: h.notifyTasksChanged,
}))

// M3: `useAuth().getCurrentUserId()` is called once a detail route is entered (own-comment /
// leave-button gating, covered in tasks-detail-m3.spec.ts). Defaults to an unresolved id here.
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ getCurrentUserId: h.getCurrentUserId }),
}))

// M4 FE-0: TasksView reads `useLocale()` for every string it renders (`tasks/labels.ts`). jsdom
// reports `navigator.language` as en-US, so pin the Chinese table here — the same mock shape
// tasks-badge.spec.ts uses — and every copy assertion in this file stays exactly as written.
vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref('zh-CN'),
    isZh: ref(true),
    setLocale: vi.fn(),
  }),
}))

import TasksView from '../src/views/tasks/TasksView.vue'
import { TASKS_FMT_ZH, TASKS_ZH } from '../src/tasks/labels'
import { formatViewerInstant } from '../src/tasks/tasksDateDisplay'

let app: App | null = null
let host: HTMLElement | null = null

async function flush(cycles = 4): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function mountReady(): Promise<HTMLElement> {
  host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp(TasksView)
  app.mount(host)
  await flush()
  return host
}

function shown(el: HTMLElement, testid: string): HTMLElement | null {
  return el.querySelector(`[data-testid="${testid}"]`)
}

/** A manually-resolvable promise, for tests that need to hold one action "in flight" while a
 *  SECOND, independent action resolves first (P3-iii below). */
function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolveFn!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolveFn = res
  })
  return { promise, resolve: resolveFn }
}

function taskItem(over: Partial<{
  id: string
  title: string
  status: 'open' | 'done'
  completion_mode: 'all' | 'any'
  created_by: string
  due_at: string | null
  due_date: string | null
  due_time: string | null
  time_zone: string | null
}> = {}) {
  return {
    id: 't1',
    title: 'Task One',
    status: 'open' as const,
    completion_mode: 'all' as const,
    created_by: 'u1',
    due_at: null,
    ...over,
  }
}

beforeEach(() => {
  h.route.params = {}
  h.loadTasksContext.mockReset().mockResolvedValue({ state: 'ready', orgId: 'org1' })
  h.listTasks.mockReset()
  h.getTask.mockReset().mockResolvedValue({ kind: 'not_found' })
  h.createTask.mockReset()
  h.completeTask.mockReset()
  h.reopenTask.mockReset()
  h.notifyTasksChanged.mockReset()
  h.listComments.mockReset().mockResolvedValue({ kind: 'ok', items: [] })
  h.getCurrentUserId.mockReset().mockResolvedValue(null)
  h.router.push.mockReset()
  h.listAllTaskLists.mockReset().mockResolvedValue({ kind: 'ok', items: [], total: 0 })
  h.patchTask.mockReset()
  h.addTaskToList.mockReset()
  h.removeTaskFromList.mockReset()
  h.resolveViewerTimeZone.mockReset().mockReturnValue('UTC')
  h.listTaskLists.mockReset().mockResolvedValue({ kind: 'ok', items: [], total: 0 })
  h.createTaskList.mockReset()
  h.listUserGroups.mockReset().mockResolvedValue({
    kind: 'ok',
    items: [{ id: null, scope: 'user', name: '默认分组', position: 0, isDefault: true }],
    total: 1,
  })
  h.listUserGroupItems.mockReset().mockResolvedValue({ kind: 'ok', items: [], total: 0 })
})

afterEach(() => {
  app?.unmount()
  host?.remove()
  app = null
  host = null
  // The status switch remembers its choice in this browser's storage; no cell may leak one.
  localStorage.removeItem('metasheet.tasks.statusFilter')
})

describe('TasksView ready-state list rendering (gate: empty vs error must never look the same)', () => {
  it('renders tasks-list for a non-empty ok response', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem()] })
    const el = await mountReady()

    expect(shown(el, 'tasks-list')).toBeTruthy()
    expect(shown(el, 'tasks-list-empty')).toBeNull()
    expect(shown(el, 'tasks-list-error')).toBeNull()
    expect(el.textContent).toContain('Task One')
  })

  it('drops a late first page after a silent account switch and loads the new reader’s first page', async () => {
    const original = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'reader-a')
    try {
      const pending = deferred<{ kind: 'ok'; items: ReturnType<typeof taskItem>[] }>()
      h.listTasks.mockReturnValueOnce(pending.promise)
        .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 'new', title: 'Visible to B' })] })
      const el = await mountReady()
      localStorage.setItem('auth_token', 'reader-b')
      pending.resolve({ kind: 'ok', items: [taskItem({ title: 'Late A response', due_date: '2000-01-01', due_time: null, time_zone: 'UTC' })] })
      await flush(16)
      expect(h.loadTasksContext).toHaveBeenCalledTimes(2)
      expect(h.listTasks).toHaveBeenCalledTimes(2)
      expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
      expect(el.textContent).toContain('Visible to B')
      expect(el.textContent).not.toContain('Late A response')
      expect(shown(el, 'tasks-list-item-due')).toBeNull()
      expect(shown(el, 'tasks-list-item-overdue')).toBeNull()
    } finally {
      if (original === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', original)
    }
  })

  it.each(['assigned', 'following'] as const)('clears loaded %s rows and their deadlines before fetching the new organization', async (view) => {
    const original = localStorage.getItem('auth_token')
    const token = (org: string) => `h.${btoa(JSON.stringify({ sub: 'same-reader', tenantId: org }))}.s`
    localStorage.setItem('auth_token', token('org-a'))
    try {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem({ title: 'Only in the first org', due_date: '2000-01-01', due_time: null, time_zone: 'UTC' })] })
      const el = await mountReady()
      if (view === 'following') {
        shown(el, 'tasks-view-switch-following')!.click()
        await flush()
      }
      const firstOrgReads = view === 'following' ? 2 : 1
      expect(h.listTasks).toHaveBeenCalledTimes(firstOrgReads)
      expect(shown(el, 'tasks-list-item-due')?.textContent).toBe('2000-01-01')
      expect(shown(el, 'tasks-list-item-overdue')?.textContent).toBe('已逾期')
      expect(el.textContent).toContain('Only in the first org')
      const nextContext = deferred<{ state: 'forbidden' }>()
      h.loadTasksContext.mockReturnValueOnce(nextContext.promise)
      localStorage.setItem('auth_token', token('org-b'))
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      await flush()
      expect(el.textContent).not.toContain('Only in the first org')
      expect(shown(el, 'tasks-list-item-due')).toBeNull()
      expect(shown(el, 'tasks-list-item-overdue')).toBeNull()
      expect(h.listTasks).toHaveBeenCalledTimes(firstOrgReads)
      nextContext.resolve({ state: 'forbidden' })
      await flush()
      expect(shown(el, 'tasks-view-forbidden')).not.toBeNull()
      expect(h.listTasks).toHaveBeenCalledTimes(firstOrgReads)
    } finally {
      if (original === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', original)
    }
  })

  it('shows the returned subtask progress in both the assigned board and the flat view', async () => {
    const legacy = taskItem({ id: 'legacy' })
    const leaf = { ...taskItem({ id: 'leaf' }), subtask_progress: { done: 0, total: 0 } }
    const parent = taskItem({ id: 'parent', due_date: '2000-01-01', due_time: null, due_at: '2000-01-01T23:59:59.999Z', time_zone: 'UTC' })
    h.listTasks.mockResolvedValueOnce({ kind: 'ok', items: [legacy, leaf, { ...parent, subtask_progress: { done: 1, total: 2 } }] })
    const el = await mountReady()
    const progress = () => Array.from(el.querySelectorAll('[data-testid="task-subtask-progress"]'), (node) => node.textContent?.trim())
    expect(progress()).toEqual(['子任务已完成 1/2'])
    expect(el.querySelectorAll('[data-testid="tasks-list-item-due"]')).toHaveLength(1)
    expect(shown(el, 'tasks-list-item-overdue')?.textContent).toBe('已逾期')
    h.listTasks.mockResolvedValueOnce({ kind: 'ok', items: [{ ...parent, subtask_progress: { done: 2, total: 2 } }] })
    ;(shown(el, 'tasks-view-switch-following') as HTMLButtonElement).click()
    await flush()
    expect(progress()).toEqual(['子任务已完成 2/2'])
    expect(el.querySelectorAll('[data-testid="tasks-list-item-due"]')).toHaveLength(1)
    expect(shown(el, 'tasks-list-item-overdue')?.textContent).toBe('已逾期')
    expect(h.getTask).not.toHaveBeenCalled()
  })

  it('removes the previous reader’s progress as soon as a storage change is observed', async () => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'first-progress-reader')
    try {
      h.listTasks.mockResolvedValueOnce({ kind: 'ok', items: [{ ...taskItem(), subtask_progress: { done: 1, total: 2 } }] })
        .mockResolvedValueOnce({ kind: 'ok', items: [{ ...taskItem(), subtask_progress: { done: 0, total: 3 } }] })
      const el = await mountReady()
      expect(shown(el, 'task-subtask-progress')?.textContent?.trim()).toBe('子任务已完成 1/2')
      localStorage.setItem('auth_token', 'next-progress-reader')
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      await flush(16)
      expect(shown(el, 'task-subtask-progress')?.textContent?.trim()).toBe('子任务已完成 0/3')
      expect(h.getTask).not.toHaveBeenCalled()
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  // `due_at` used to render as the raw ISO instant. It now goes through the SAME viewer-local
  // formatter the detail page already uses (`tasksDateDisplay.ts`) — mirrored here for the list
  // row, comparing against a live call to the same function (not a hardcoded string) so this
  // stays correct regardless of the host machine's own time zone.
  it('formats a row due_at viewer-local (not the raw ISO instant)', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem({ id: 't1', due_at: '2026-10-01T09:00:00Z' })] })
    const el = await mountReady()

    const due = shown(el, 'tasks-list-item-due')
    expect(due?.textContent).toBe(formatViewerInstant('2026-10-01T09:00:00Z'))
    expect(due?.textContent).not.toBe('2026-10-01T09:00:00Z')
  })

  it('updates timed and floating overdue labels in grouped and flat rows as deadlines pass', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-02T09:59:59.999Z'))
      h.resolveViewerTimeZone.mockReturnValue('Pacific/Kiritimati')
      const date = { due_date: '2026-12-02', due_time: null, time_zone: 'Pacific/Pago_Pago' }
      const timed = { ...date, due_time: '10:00:00', due_at: '2026-12-02T10:00:00.000Z', time_zone: 'UTC' }
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [
        taskItem({ ...date, id: 'floating', title: 'Floating', due_at: '2026-12-03T10:59:59.999Z' }),
        taskItem({ ...timed, id: 'instant', title: 'Instant' }),
        taskItem({ ...date, id: 'done', title: 'Done', status: 'done', due_date: '2025-01-01' }),
        taskItem({ id: 'undated' }),
        taskItem({ id: 'legacy', due_at: '2025-01-01T00:00:00Z' }),
      ] })
      const el = await mountReady()
      const marked = () => Array.from(el.querySelectorAll('[data-testid="tasks-list-item"]'))
        .filter((row) => row.querySelector('[data-testid="tasks-list-item-overdue"]'))
        .map((row) => row.querySelector('[data-testid="tasks-list-item-link"]')?.textContent)
      expect(shown(el, 'tasks-list-item-due')?.textContent).toBe('2026-12-02')
      expect(marked()).toEqual([])
      await vi.advanceTimersByTimeAsync(1) // Viewer midnight and exact timed deadline.
      expect(marked()).toEqual(['Floating'])
      await vi.advanceTimersByTimeAsync(1)
      expect(marked()).toEqual(['Floating', 'Instant'])
      shown(el, 'tasks-view-switch-following')!.click()
      await flush()
      expect(marked()).toEqual(['Floating', 'Instant'])
      expect(shown(el, 'tasks-list-item-overdue')?.textContent).toBe('已逾期')
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['', 'Invalid/Zone'])('uses each task zone when the viewer zone is %j', async (zone) => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2026-12-02T10:00:00Z'))
      h.resolveViewerTimeZone.mockReturnValue(zone)
      const date = { due_date: '2026-12-02', due_time: null, due_at: null }
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [
        taskItem({ ...date, id: 'east', time_zone: 'Pacific/Kiritimati' }),
        taskItem({ ...date, id: 'west', time_zone: 'Pacific/Pago_Pago' }),
      ] })
      const el = await mountReady()
      const rows = el.querySelectorAll('[data-testid="tasks-list-item"]')
      expect(Array.from(rows, (row) => row.querySelector('[data-testid="tasks-list-item-overdue"]')?.textContent ?? null)).toEqual(['已逾期', null])
      expect(Array.from(rows, (row) => row.querySelector('[data-testid="tasks-list-item-due"]')?.textContent)).toEqual(['2026-12-02', '2026-12-02'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('re-checks a far-future unfinished timed row every 60 seconds', async () => {
    // Isolate the overdue timeout from the board's independent refresh interval.
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    try {
      vi.setSystemTime(new Date('2026-12-02T00:00:00.000Z'))
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [
        taskItem({
          id: 'far',
          title: 'Far',
          due_date: '2099-01-01',
          due_time: '00:00:00',
          due_at: '2099-01-01T00:00:00.000Z',
          time_zone: 'UTC',
        }),
      ] })
      const el = await mountReady()
      expect(shown(el, 'tasks-list-item-overdue')).toBeNull()
      expect(timeout).toHaveBeenCalledWith(expect.any(Function), 60_000)
      const armed = () => timeout.mock.calls.filter((call) => call[1] === 60_000).length
      const before = armed()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(shown(el, 'tasks-list-item-overdue')).toBeNull()
      expect(armed()).toBe(before + 1)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(shown(el, 'tasks-list-item-overdue')).toBeNull()
      expect(armed()).toBe(before + 2)
    } finally {
      timeout.mockRestore()
      vi.useRealTimers()
    }
  })

  it('keeps a timed row due in ten minutes unmarked through each 60 second re-check and marks it one millisecond after the deadline', async () => {
    vi.useFakeTimers()
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    try {
      vi.setSystemTime(new Date('2026-12-02T00:00:00.000Z'))
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [
        taskItem({
          id: 'soon',
          title: 'Soon',
          due_date: '2026-12-02',
          due_time: '00:10:00',
          due_at: '2026-12-02T00:10:00.000Z',
          time_zone: 'UTC',
        }),
      ] })
      const el = await mountReady()
      const delays = () => timeout.mock.calls.map((call) => call[1])
      expect(shown(el, 'tasks-list-item-overdue')).toBeNull()
      expect(delays().at(-1)).toBe(60_000)
      for (let minute = 0; minute < 9; minute += 1) {
        await vi.advanceTimersByTimeAsync(60_000)
        expect(shown(el, 'tasks-list-item-overdue')).toBeNull()
        expect(delays().at(-1)).toBe(60_000)
      }
      await vi.advanceTimersByTimeAsync(60_000)
      expect(shown(el, 'tasks-list-item-overdue')).toBeNull()
      expect(delays().at(-1)).toBe(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(shown(el, 'tasks-list-item-overdue')?.textContent).toBe('已逾期')
    } finally {
      timeout.mockRestore()
      vi.useRealTimers()
    }
  })

  it('marks a timed row overdue as soon as the page becomes visible after the deadline', async () => {
    vi.useFakeTimers()
    const previousVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    try {
      vi.setSystemTime(new Date('2026-12-02T00:00:00.000Z'))
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [
        taskItem({
          id: 'soon',
          title: 'Soon',
          due_date: '2026-12-02',
          due_time: '00:05:00',
          due_at: '2026-12-02T00:05:00.000Z',
          time_zone: 'UTC',
        }),
      ] })
      const el = await mountReady()
      expect(shown(el, 'tasks-list-item-overdue')).toBeNull()
      // The armed timer stays pending: only the clock moves, the way a slept tab wakes up late.
      vi.setSystemTime(new Date('2026-12-02T00:05:00.001Z'))
      expect(shown(el, 'tasks-list-item-overdue')).toBeNull()
      document.dispatchEvent(new Event('visibilitychange'))
      await flush()
      expect(shown(el, 'tasks-list-item-overdue')?.textContent).toBe('已逾期')
    } finally {
      if (previousVisibility) Object.defineProperty(document, 'visibilityState', previousVisibility)
      else Reflect.deleteProperty(document, 'visibilityState')
      vi.useRealTimers()
    }
  })

  it('leaves no timer or live listener after the list unmounts', async () => {
    vi.useFakeTimers()
    const previousVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    try {
      vi.setSystemTime(new Date('2026-12-02T00:00:00.000Z'))
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [
        taskItem({
          id: 'soon',
          title: 'Soon',
          due_date: '2026-12-02',
          due_time: '00:10:00',
          due_at: '2026-12-02T00:10:00.000Z',
          time_zone: 'UTC',
        }),
      ] })
      const el = await mountReady()
      expect(shown(el, 'tasks-list-item-overdue')).toBeNull()
      expect(vi.getTimerCount()).toBeGreaterThan(0)
      // The deadline is still ahead. Becoming visible must keep the one pending timer.
      const armed = vi.getTimerCount()
      document.dispatchEvent(new Event('visibilitychange'))
      await flush()
      expect(vi.getTimerCount()).toBe(armed)
      app!.unmount()
      app = null
      expect(vi.getTimerCount()).toBe(0)
      // A listener left behind would arm a new timer here.
      document.dispatchEvent(new Event('visibilitychange'))
      await flush()
      expect(vi.getTimerCount()).toBe(0)
    } finally {
      if (previousVisibility) Object.defineProperty(document, 'visibilityState', previousVisibility)
      else Reflect.deleteProperty(document, 'visibilityState')
      vi.useRealTimers()
    }
  })

  it('marks an all-day row overdue at the Asia/Kathmandu viewer midnight', async () => {
    vi.useFakeTimers()
    try {
      // 1 ms before 00:00 in Asia/Kathmandu (UTC+05:45). That midnight is 18:15Z, so a one-hour tick does not fire.
      vi.setSystemTime(new Date('2026-12-02T18:14:59.999Z'))
      h.resolveViewerTimeZone.mockReturnValue('Asia/Kathmandu')
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [
        taskItem({
          id: 'all-day',
          title: 'All day',
          due_date: '2026-12-02',
          due_time: null,
          due_at: null,
          time_zone: 'UTC',
        }),
      ] })
      const el = await mountReady()
      expect(shown(el, 'tasks-list-item-overdue')).toBeNull()
      await vi.advanceTimersByTimeAsync(1)
      expect(shown(el, 'tasks-list-item-overdue')?.textContent).toBe('已逾期')
    } finally {
      vi.useRealTimers()
    }
  })

  it('renders no due element for a row with due_at: null', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem({ id: 't1', due_at: null })] })
    const el = await mountReady()

    expect(shown(el, 'tasks-list-item-due')).toBeNull()
  })

  it('renders tasks-list-empty for a 200 with zero items', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    const el = await mountReady()

    expect(shown(el, 'tasks-list-empty')).toBeTruthy()
    expect(shown(el, 'tasks-list')).toBeNull()
    expect(shown(el, 'tasks-list-error')).toBeNull()
  })

  it('renders tasks-list-error (NOT tasks-list-empty) for predicate_error, and shows no org-missing guidance', async () => {
    h.listTasks.mockResolvedValue({ kind: 'predicate_error' })
    const el = await mountReady()

    const errorEl = shown(el, 'tasks-list-error')
    expect(errorEl).toBeTruthy()
    expect(shown(el, 'tasks-list-empty')).toBeNull()
    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
  })

  it('renders tasks-list-error for a generic error, distinct from the empty-state text', async () => {
    h.listTasks.mockResolvedValue({ kind: 'error', status: 500 })
    const el = await mountReady()

    const errorEl = shown(el, 'tasks-list-error')
    expect(errorEl).toBeTruthy()
    expect(errorEl?.textContent).not.toBe('暂无任务')
  })

  it('shows the org-missing guidance (reusing tasks-view-org-missing) when the list read reports org_missing', async () => {
    h.listTasks.mockResolvedValue({ kind: 'org_missing' })
    const el = await mountReady()

    expect(shown(el, 'tasks-view-org-missing')).toBeTruthy()
    expect(shown(el, 'tasks-list')).toBeNull()
    expect(shown(el, 'tasks-list-empty')).toBeNull()
    expect(shown(el, 'tasks-list-error')).toBeNull()
  })
})

describe('TasksView view switcher', () => {
  it('defaults to the assigned view and re-fetches the newly selected view on switch', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    const el = await mountReady()

    // G2-core: every list read carries the status filter; with nothing remembered it is `open`.
    expect(h.listTasks).toHaveBeenCalledWith('assigned', undefined, 'open')

    const followingButton = shown(el, 'tasks-view-switch-following') as HTMLButtonElement
    followingButton.click()
    await flush()

    expect(h.listTasks).toHaveBeenLastCalledWith('following', undefined, 'open')
  })
})

// The row complete / reopen cells below use "any" mode rows: an "all" mode row has no inline
// buttons and links to the task detail instead (tasks-detail-view.spec.ts covers that).
describe('TasksView create / complete / reopen mutations', () => {
  it('submitting the create form calls createTask (no assignees key) then refreshes the list', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    h.createTask.mockResolvedValue({ kind: 'ok', id: 't9' })
    const el = await mountReady()
    expect(h.listTasks).toHaveBeenCalledTimes(1)

    const titleInput = shown(el, 'tasks-create-title') as HTMLInputElement
    titleInput.value = 'New task'
    titleInput.dispatchEvent(new Event('input'))
    await flush()

    const form = shown(el, 'tasks-create-form') as HTMLFormElement
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()

    expect(h.createTask).toHaveBeenCalledWith({ title: 'New task', completionMode: 'all', createKey: expect.stringMatching(CREATE_KEY) })
    expect(h.listTasks).toHaveBeenCalledTimes(2)
    // P3: a successful mutation nudges the nav badge instead of waiting out its poll window.
    expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it('create returning a generic error renders the create-error message and issues no badge refresh', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    h.createTask.mockResolvedValue({ kind: 'error', status: 500 })
    const el = await mountReady()

    const titleInput = shown(el, 'tasks-create-title') as HTMLInputElement
    titleInput.value = 'New task'
    titleInput.dispatchEvent(new Event('input'))
    await flush()
    const form = shown(el, 'tasks-create-form') as HTMLFormElement
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()

    expect(shown(el, 'tasks-create-error')?.textContent?.trim()).toBe('创建任务失败，请稍后重试')
    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
    // Only ONE list read (the initial mount) — a failed create must not refresh the list either.
    expect(h.listTasks).toHaveBeenCalledTimes(1)
    expect(h.notifyTasksChanged).not.toHaveBeenCalled()
  })
  it('create returning invalid_title says the title is the problem, not \'retry later\'', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    h.createTask.mockResolvedValue({ kind: 'invalid_title' })
    const el = await mountReady()

    const titleInput = shown(el, 'tasks-create-title') as HTMLInputElement
    titleInput.value = 'New task'
    titleInput.dispatchEvent(new Event('input'))
    await flush()
    const form = shown(el, 'tasks-create-form') as HTMLFormElement
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()

    expect(shown(el, 'tasks-create-error')?.textContent?.trim()).toBe('标题为空或包含无法保存的字符')
    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
    // Only ONE list read (the initial mount) — a failed create must not refresh the list either.
    expect(h.listTasks).toHaveBeenCalledTimes(1)
    expect(h.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('create returning org_missing (422 ORG_MISSING) shows the org-missing guidance', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    h.createTask.mockResolvedValue({ kind: 'org_missing' })
    const el = await mountReady()

    const titleInput = shown(el, 'tasks-create-title') as HTMLInputElement
    titleInput.value = 'New task'
    titleInput.dispatchEvent(new Event('input'))
    await flush()
    const form = shown(el, 'tasks-create-form') as HTMLFormElement
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()

    expect(shown(el, 'tasks-view-org-missing')).toBeTruthy()
  })

  it('clicking complete calls completeTask for that row id and refreshes the list', async () => {
    h.listTasks
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't1', status: 'open', completion_mode: 'any' })] })
      .mockResolvedValueOnce({ kind: 'ok', items: [] })
    h.completeTask.mockResolvedValue({ kind: 'ok', done: true })
    const el = await mountReady()

    const completeButton = shown(el, 'tasks-complete-button') as HTMLButtonElement
    completeButton.click()
    await flush()

    expect(h.completeTask).toHaveBeenCalledWith('t1', { wholeTaskConfirmed: false })
    expect(h.listTasks).toHaveBeenCalledTimes(2)
    expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(shown(el, 'tasks-action-error')).toBeNull()
  })

  it('removes the overdue marker from the completed row under the all-status filter', async () => {
    const row = taskItem({
      completion_mode: 'any', due_date: '2000-01-01', due_time: null, time_zone: 'UTC',
    })
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [row] })
    h.completeTask.mockResolvedValue({ kind: 'ok', done: true })
    const el = await mountReady()
    shown(el, 'tasks-status-switch-all')!.click()
    await flush()
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'all')
    expect(shown(el, 'tasks-list-item-overdue')?.textContent).toBe('已逾期')

    h.listTasks.mockResolvedValue({ kind: 'ok', items: [{ ...row, status: 'done' }] })
    shown(el, 'tasks-complete-button')!.click()
    await flush()
    expect(h.completeTask).toHaveBeenCalledWith(row.id, { wholeTaskConfirmed: false })
    expect(shown(el, 'tasks-reopen-button')).not.toBeNull()
    expect(shown(el, 'tasks-list-item-link')?.textContent).toBe(row.title)
    expect(shown(el, 'tasks-list-item-due')?.textContent).toBe(row.due_date)
    expect(shown(el, 'tasks-list-item-overdue')).toBeNull()
  })

  it('clicking reopen sends scope self and refreshes the list', async () => {
    h.listTasks
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't2', status: 'done', completion_mode: 'any' })] })
      .mockResolvedValueOnce({ kind: 'ok', items: [] })
    h.reopenTask.mockResolvedValue({ kind: 'ok' })
    const el = await mountReady()

    const reopenButton = shown(el, 'tasks-reopen-button') as HTMLButtonElement
    reopenButton.click()
    await flush()

    expect(h.reopenTask).toHaveBeenCalledWith('t2', 'self', undefined, false)
    expect(h.listTasks).toHaveBeenCalledTimes(2)
    expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(shown(el, 'tasks-action-error')).toBeNull()
  })

  describe.each([
    { action: 'complete', status: 'open', request: h.completeTask, success: { kind: 'ok', done: true } },
    { action: 'reopen', status: 'done', request: h.reopenTask, success: { kind: 'ok' } },
  ] as const)('$action row action', ({ action, status, request, success }) => {
    const row = taskItem({ status, completion_mode: 'any' })
    const page = { kind: 'ok', items: [row] }
    const button = (el: HTMLElement, index = 0) =>
      el.querySelectorAll<HTMLButtonElement>(`[data-testid="tasks-${action}-button"]`)[index]

    it('blocks a second click on the same row while another row can still send', async () => {
      const other = { ...row, id: 't2', title: 'Task Two' }
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [row, other] })
      const first = deferred<typeof success>()
      const second = deferred<{ kind: 'forbidden' }>()
      request.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      const el = await mountReady()

      // Both clicks reach the handler before Vue can render the disabled attribute.
      button(el).click()
      button(el).click()
      await flush()
      expect(request).toHaveBeenCalledTimes(1)
      expect(button(el).disabled).toBe(true)
      expect(button(el, 1).disabled).toBe(false)

      button(el, 1).click()
      await flush()
      expect(request.mock.calls.map(([id]) => id)).toEqual([row.id, other.id])
      expect(button(el).disabled).toBe(true)
      expect(button(el, 1).disabled).toBe(true)

      second.resolve({ kind: 'forbidden' })
      await flush()
      expect(button(el).disabled).toBe(true)
      expect(button(el, 1).disabled).toBe(false)
      first.resolve(success)
      await flush()
      expect(h.listTasks).toHaveBeenCalledTimes(2)
      expect(button(el).disabled).toBe(false)
    })

    it('ignores the second click of a double click but not a key press', async () => {
      h.listTasks.mockResolvedValue(page)
      request.mockResolvedValue(success)
      const el = await mountReady()
      const click = async (detail: number) => {
        button(el).dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))
        await flush()
      }
      await click(1)
      await click(2)
      expect(request).toHaveBeenCalledTimes(1)
      await click(0)
      expect(request).toHaveBeenCalledTimes(2)
    })

    it('keeps the row disabled until the success reload settles', async () => {
      const reload = deferred<typeof page>()
      h.listTasks.mockResolvedValue(page)
      request.mockResolvedValue(success)
      const el = await mountReady()
      h.listTasks.mockReturnValueOnce(reload.promise)
      button(el).click()
      await flush()
      expect(shown(el, 'tasks-list-loading')).not.toBeNull()

      // Loading unmounts the rows. Show the same task in another view while the reload is pending.
      shown(el, 'tasks-view-switch-following')!.click()
      await flush()
      expect(button(el).disabled).toBe(true)
      reload.resolve(page)
      await flush()
      expect(button(el).disabled).toBe(false)
    })

    it.each([{ kind: 'forbidden' }, { kind: 'error', status: 500 }])('allows a retry after $kind', async (result) => {
      h.listTasks.mockResolvedValue(page)
      request.mockResolvedValue(result)
      const el = await mountReady()
      button(el).click()
      await flush()
      expect(button(el).disabled).toBe(false)
      button(el).click()
      await flush()
      expect(request).toHaveBeenCalledTimes(2)
    })

    it('releases the row when the request settles after a view switch', async () => {
      const pending = deferred<typeof success>()
      h.listTasks.mockResolvedValue(page)
      request.mockReturnValue(pending.promise)
      const el = await mountReady()
      button(el).click()
      await flush()
      shown(el, 'tasks-view-switch-following')!.click()
      await flush()
      expect(button(el).disabled).toBe(true)
      pending.resolve(success)
      await flush()
      expect(button(el).disabled).toBe(false)
      expect(h.listTasks).toHaveBeenCalledTimes(2)
    })

    it('gives a new reader free rows, which an answer to the earlier reader does not release', async () => {
      const previous = localStorage.getItem('auth_token')
      localStorage.setItem('auth_token', 'reader-a')
      try {
        const earlier = deferred<typeof success>()
        const own = deferred<typeof success>()
        h.listTasks.mockResolvedValue(page)
        request.mockReturnValueOnce(earlier.promise).mockReturnValueOnce(own.promise)
        const el = await mountReady()
        button(el).click()
        await flush()
        expect(button(el).disabled).toBe(true)

        localStorage.setItem('auth_token', 'reader-b')
        window.dispatchEvent(new Event('storage'))
        await flush(16)
        expect(button(el).disabled).toBe(false)
        button(el).click()
        await flush()
        expect(request).toHaveBeenCalledTimes(2)
        earlier.resolve(success)
        await flush()
        expect(button(el).disabled).toBe(true)
        own.resolve(success)
        await flush()
        expect(button(el).disabled).toBe(false)
      } finally {
        if (previous === null) localStorage.removeItem('auth_token')
        else localStorage.setItem('auth_token', previous)
      }
    })
  })

  it.each(['assigned', 'following'] as const)('names the complete and reopen buttons by task title in %s', async (view) => {
    const open = taskItem({ title: 'Review order', completion_mode: 'any' })
    const done = taskItem({ id: 't2', title: 'Pack order', status: 'done', completion_mode: 'any' })
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [open, done] })
    const el = await mountReady()
    if (view === 'following') shown(el, 'tasks-view-switch-following')!.click()
    await flush()
    const complete = shown(el, 'tasks-complete-button')?.getAttribute('aria-label')
    const reopen = shown(el, 'tasks-reopen-button')?.getAttribute('aria-label')
    expect(complete).toBe(TASKS_FMT_ZH.rowCompleteNamed(open.title))
    expect(complete).toContain(open.title)
    expect(reopen).toBe(TASKS_FMT_ZH.rowReopenNamed(done.title))
    expect(reopen).toContain(done.title)
  })

  // P2-a: `completeTask`/`reopenTask` reporting `org_missing` (the same 422 ORG_MISSING trigger
  // `createTask` already covers above) must show the SAME org-guidance block, not a silently
  // dropped click or the generic action-error message.
  it('completing a task that reports org_missing shows the org-missing guidance (not the generic action error)', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem({ id: 't1', status: 'open', completion_mode: 'any' })] })
    h.completeTask.mockResolvedValue({ kind: 'org_missing' })
    const el = await mountReady()

    const completeButton = shown(el, 'tasks-complete-button') as HTMLButtonElement
    completeButton.click()
    await flush()

    expect(shown(el, 'tasks-view-org-missing')).toBeTruthy()
    expect(shown(el, 'tasks-list')).toBeNull()
    expect(shown(el, 'tasks-action-error')).toBeNull()
    // No refresh on org_missing — same discipline as every other non-ok action result.
    expect(h.listTasks).toHaveBeenCalledTimes(1)
    expect(h.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('reopening a task that reports org_missing shows the org-missing guidance (not the generic action error)', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem({ id: 't2', status: 'done', completion_mode: 'any' })] })
    h.reopenTask.mockResolvedValue({ kind: 'org_missing' })
    const el = await mountReady()

    const reopenButton = shown(el, 'tasks-reopen-button') as HTMLButtonElement
    reopenButton.click()
    await flush()

    expect(shown(el, 'tasks-view-org-missing')).toBeTruthy()
    expect(shown(el, 'tasks-list')).toBeNull()
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(h.listTasks).toHaveBeenCalledTimes(1)
    expect(h.notifyTasksChanged).not.toHaveBeenCalled()
  })

  // P2-4: complete/reopen results other than ok/org_missing used to be silently dropped — the
  // click just did nothing. Each must now render a visible, per-result error AND leave the list
  // (the row the action failed on) exactly as it was, so a retry is still possible.
  describe('complete/reopen non-ok results surface a visible action error (P2-4)', () => {
    it.each([
      ['forbidden', { kind: 'forbidden' }, '您没有权限修改此任务'],
      ['not_found', { kind: 'not_found' }, '操作失败，请稍后重试'],
      ['error', { kind: 'error', status: 500 }, '操作失败，请稍后重试'],
    ] as const)('complete -> %s shows the action error and keeps the list', async (_label, result, expectedText) => {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem({ id: 't1', status: 'open', completion_mode: 'any' })] })
      h.completeTask.mockResolvedValue(result)
      const el = await mountReady()

      const completeButton = shown(el, 'tasks-complete-button') as HTMLButtonElement
      completeButton.click()
      await flush()

      const errorEl = shown(el, 'tasks-action-error')
      expect(errorEl).toBeTruthy()
      expect(errorEl?.textContent?.trim()).toBe(expectedText)
      // No second list read — the failed action does not refresh, but the ORIGINAL list stays.
      expect(h.listTasks).toHaveBeenCalledTimes(1)
      expect(shown(el, 'tasks-list')).toBeTruthy()
      expect(el.textContent).toContain('Task One')
      expect(h.notifyTasksChanged).not.toHaveBeenCalled()
      expect(shown(el, 'tasks-view-org-missing')).toBeNull()
    })

    it.each([
      ['forbidden', { kind: 'forbidden' }, '您没有权限修改此任务'],
      ['not_found', { kind: 'not_found' }, '操作失败，请稍后重试'],
      ['error', { kind: 'error', status: 500 }, '操作失败，请稍后重试'],
    ] as const)('reopen -> %s shows the action error and keeps the list', async (_label, result, expectedText) => {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem({ id: 't2', status: 'done', completion_mode: 'any' })] })
      h.reopenTask.mockResolvedValue(result)
      const el = await mountReady()

      const reopenButton = shown(el, 'tasks-reopen-button') as HTMLButtonElement
      reopenButton.click()
      await flush()

      const errorEl = shown(el, 'tasks-action-error')
      expect(errorEl).toBeTruthy()
      expect(errorEl?.textContent?.trim()).toBe(expectedText)
      expect(h.listTasks).toHaveBeenCalledTimes(1)
      expect(shown(el, 'tasks-list')).toBeTruthy()
      expect(h.notifyTasksChanged).not.toHaveBeenCalled()
    })

    it('a fresh action clears a stale error from the PREVIOUS action', async () => {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem({ id: 't1', status: 'open', completion_mode: 'any' })] })
      h.completeTask
        .mockResolvedValueOnce({ kind: 'forbidden' })
        .mockResolvedValueOnce({ kind: 'ok', done: true })
      const el = await mountReady()

      const completeButton = shown(el, 'tasks-complete-button') as HTMLButtonElement
      completeButton.click()
      await flush()
      expect(shown(el, 'tasks-action-error')).toBeTruthy()

      completeButton.click()
      await flush()
      expect(shown(el, 'tasks-action-error')).toBeNull()
    })

    // P3(iv): the mirror of the test above, for `onReopen`'s OWN `actionErrorKind.value = null`
    // reset (~:263) — the complete-only test above cannot exercise this: it never calls
    // `reopenTask` at all, so it would stay green even if reopen's own reset were deleted.
    it('a fresh reopen clears a stale action error from a PREVIOUS reopen', async () => {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem({ id: 't2', status: 'done', completion_mode: 'any' })] })
      h.reopenTask
        .mockResolvedValueOnce({ kind: 'forbidden' })
        .mockResolvedValueOnce({ kind: 'ok' })
      const el = await mountReady()

      const reopenButton = shown(el, 'tasks-reopen-button') as HTMLButtonElement
      reopenButton.click()
      await flush()
      expect(shown(el, 'tasks-action-error')).toBeTruthy()

      reopenButton.click()
      await flush()
      expect(shown(el, 'tasks-action-error')).toBeNull()
    })
  })
})

// P3(iii): once EITHER action sets `orgMissingFromAction`, the guidance block replaces the entire
// ready UI — including the complete/reopen buttons themselves — so the only way to reach "a LATER
// action succeeds while the flag is stuck true" is for a SECOND, independent action to already be
// in flight when the first one flips the flag. Each test below holds one action pending with a
// `deferred()`, triggers the OTHER action to set the guidance flag, then resolves the pending one
// with 'ok' and checks the guidance clears.
describe('TasksView resets a stale orgMissingFromAction when a later action succeeds (P3-iii)', () => {
  it('a pending complete resolving ok AFTER a reopen set org_missing clears the guidance block', async () => {
    h.listTasks.mockResolvedValue({
      kind: 'ok',
      items: [taskItem({ id: 't1', status: 'open', completion_mode: 'any' }), taskItem({ id: 't2', status: 'done', completion_mode: 'any' })],
    })
    const completeDeferred = deferred<{ kind: 'ok'; done: boolean }>()
    h.completeTask.mockReturnValue(completeDeferred.promise)
    h.reopenTask.mockResolvedValue({ kind: 'org_missing' })
    const el = await mountReady()

    const completeButton = shown(el, 'tasks-complete-button') as HTMLButtonElement
    completeButton.click()
    await flush()
    expect(h.completeTask).toHaveBeenCalledWith('t1', { wholeTaskConfirmed: false })

    const reopenButton = shown(el, 'tasks-reopen-button') as HTMLButtonElement
    reopenButton.click()
    await flush()
    expect(shown(el, 'tasks-view-org-missing')).toBeTruthy()

    // The list read the guidance-clearing `loadList()` below triggers.
    h.listTasks.mockResolvedValueOnce({ kind: 'ok', items: [] })
    completeDeferred.resolve({ kind: 'ok', done: true })
    await flush()

    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
    expect(shown(el, 'tasks-list-empty')).toBeTruthy()
  })

  it('a pending reopen resolving ok AFTER a complete set org_missing clears the guidance block', async () => {
    h.listTasks.mockResolvedValue({
      kind: 'ok',
      items: [taskItem({ id: 't1', status: 'open', completion_mode: 'any' }), taskItem({ id: 't2', status: 'done', completion_mode: 'any' })],
    })
    const reopenDeferred = deferred<{ kind: 'ok' }>()
    h.reopenTask.mockReturnValue(reopenDeferred.promise)
    h.completeTask.mockResolvedValue({ kind: 'org_missing' })
    const el = await mountReady()

    const reopenButton = shown(el, 'tasks-reopen-button') as HTMLButtonElement
    reopenButton.click()
    await flush()
    expect(h.reopenTask).toHaveBeenCalledWith('t2', 'self', undefined, false)

    const completeButton = shown(el, 'tasks-complete-button') as HTMLButtonElement
    completeButton.click()
    await flush()
    expect(shown(el, 'tasks-view-org-missing')).toBeTruthy()

    h.listTasks.mockResolvedValueOnce({ kind: 'ok', items: [] })
    reopenDeferred.resolve({ kind: 'ok' })
    await flush()

    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
    expect(shown(el, 'tasks-list-empty')).toBeTruthy()
  })
})

// Mirrors the detail page's own navigate-away guard (`taskId.value !== id`, see
// `tasks-detail-view.spec.ts`'s "navigate-away while a complete/reopen request is pending" block)
// for the LIST side: a row action (or the create form) started on one list VIEW must not paint its
// banner/guidance over a DIFFERENT view the viewer switched to before the response landed. The
// navigate-to-`/tasks/:id` half of this guard needs a REAL router (a mocked, non-reactive `route`
// object here can't simulate that transition) and lives in `tasks-view-transitions.spec.ts`
// instead.
describe('TasksView list — late action result after switching list view (M2 list-page-token guard)', () => {
  it('a PENDING error from complete that settles AFTER switching list view shows no banner, and does not reload the new view', async () => {
    h.listTasks
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't1', status: 'open', completion_mode: 'any' })] })
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't9', title: 'Following Item', status: 'open' })] })
    const pendingComplete = deferred<{ kind: 'error'; status: number }>()
    h.completeTask.mockReturnValue(pendingComplete.promise)
    const el = await mountReady()

    const completeButton = shown(el, 'tasks-complete-button') as HTMLButtonElement
    completeButton.click()
    await flush()

    const followingButton = shown(el, 'tasks-view-switch-following') as HTMLButtonElement
    followingButton.click()
    await flush()
    expect(el.textContent).toContain('Following Item')
    expect(h.listTasks).toHaveBeenCalledTimes(2)

    pendingComplete.resolve({ kind: 'error', status: 500 })
    await flush()

    // A mutant that drops the page-token check would set `actionErrorKind` here (the ONLY thing
    // that could produce this banner) and leave the abandoned "Following Item" view undisturbed
    // either way — the banner is what proves the guard fired, not the list content.
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(el.textContent).toContain('Following Item')
    expect(h.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('a PENDING org_missing from complete that settles AFTER switching list view shows no guidance banner', async () => {
    h.listTasks
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't1', status: 'open', completion_mode: 'any' })] })
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't9', title: 'Following Item', status: 'open' })] })
    const pendingComplete = deferred<{ kind: 'org_missing' }>()
    h.completeTask.mockReturnValue(pendingComplete.promise)
    const el = await mountReady()

    const completeButton = shown(el, 'tasks-complete-button') as HTMLButtonElement
    completeButton.click()
    await flush()

    const followingButton = shown(el, 'tasks-view-switch-following') as HTMLButtonElement
    followingButton.click()
    await flush()

    pendingComplete.resolve({ kind: 'org_missing' })
    await flush()

    // Without the guard, `applyActionOutcome('org_missing')` sets `orgMissingFromAction`, which
    // replaces the ENTIRE ready UI (including the "Following Item" view the viewer switched to).
    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
    expect(el.textContent).toContain('Following Item')
  })

  it('a PENDING ok from reopen that settles AFTER switching list view still notifies the badge bus but does not issue a needless extra reload', async () => {
    h.listTasks
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't2', status: 'done', completion_mode: 'any' })] })
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't9', title: 'Following Item', status: 'open' })] })
    const pendingReopen = deferred<{ kind: 'ok' }>()
    h.reopenTask.mockReturnValue(pendingReopen.promise)
    const el = await mountReady()

    const reopenButton = shown(el, 'tasks-reopen-button') as HTMLButtonElement
    reopenButton.click()
    await flush()

    const followingButton = shown(el, 'tasks-view-switch-following') as HTMLButtonElement
    followingButton.click()
    await flush()
    expect(h.listTasks).toHaveBeenCalledTimes(2)

    pendingReopen.resolve({ kind: 'ok' })
    await flush()

    // Still exactly 2 list reads — "following" is now the CURRENT view (the viewer switched TO
    // it), so a mutant that drops the guard wouldn't show wrong data here; it would just let this
    // stale 'ok' call `loadList()` a needless THIRD time, re-fetching the same current view. The
    // badge bus still hears about it: the mutation really happened server-side.
    expect(h.listTasks).toHaveBeenCalledTimes(2)
    expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(el.textContent).toContain('Following Item')
  })

  it('a PENDING org_missing from create that settles AFTER switching list view shows no guidance banner', async () => {
    h.listTasks
      .mockResolvedValueOnce({ kind: 'ok', items: [] })
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't9', title: 'Following Item', status: 'open' })] })
    const pendingCreate = deferred<{ kind: 'org_missing' }>()
    h.createTask.mockReturnValue(pendingCreate.promise)
    const el = await mountReady()

    const titleInput = shown(el, 'tasks-create-title') as HTMLInputElement
    titleInput.value = 'New task'
    titleInput.dispatchEvent(new Event('input'))
    await flush()
    const form = shown(el, 'tasks-create-form') as HTMLFormElement
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()

    const followingButton = shown(el, 'tasks-view-switch-following') as HTMLButtonElement
    followingButton.click()
    await flush()

    pendingCreate.resolve({ kind: 'org_missing' })
    await flush()

    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
    expect(el.textContent).toContain('Following Item')
  })

  // The task really was created server-side even though the viewer switched away before hearing
  // back — leaving the typed title sitting in the input would invite a duplicate submit the next
  // time they're back on the list, even though nothing failed.
  it('a PENDING ok from create that settles AFTER switching list view still clears the title and notifies, without a needless extra reload', async () => {
    h.listTasks
      .mockResolvedValueOnce({ kind: 'ok', items: [] })
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't9', title: 'Following Item', status: 'open' })] })
    const pendingCreate = deferred<{ kind: 'ok'; id: string }>()
    h.createTask.mockReturnValue(pendingCreate.promise)
    const el = await mountReady()

    const titleInput = shown(el, 'tasks-create-title') as HTMLInputElement
    titleInput.value = 'New task'
    titleInput.dispatchEvent(new Event('input'))
    await flush()
    const form = shown(el, 'tasks-create-form') as HTMLFormElement
    form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()

    const followingButton = shown(el, 'tasks-view-switch-following') as HTMLButtonElement
    followingButton.click()
    await flush()
    expect(h.listTasks).toHaveBeenCalledTimes(2)

    pendingCreate.resolve({ kind: 'ok', id: 't10' })
    await flush()

    expect(titleInput.value).toBe('')
    expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
    // Still exactly 2 list reads — a mutant that drops the guard would let this stale 'ok' call
    // `loadList()` a needless THIRD time.
    expect(h.listTasks).toHaveBeenCalledTimes(2)
    expect(el.textContent).toContain('Following Item')
  })
})

// The full `/tasks/:id` render/action/guard surface (backend PR #6062, `GET /api/tasks/:id`) lives
// in `tasks-detail-view.spec.ts`. This file keeps only the boundary check that matters HERE: a
// detail-route mount must never trigger the LIST read this file otherwise exercises exhaustively.
describe('TasksView /tasks/:id boundary', () => {
  it('issues no list read for a /tasks/:id route (it loads the detail instead)', async () => {
    h.route.params = { id: 'tsk_1' }
    const el = await mountReady()

    expect(h.getTask).toHaveBeenCalledWith('tsk_1')
    expect(h.listTasks).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-list')).toBeNull()
    expect(shown(el, 'tasks-list-empty')).toBeNull()
  })
})

// The create form omits `remindAt` so the server can apply the creator's reminder setting
// to the supplied deadline. A subsequent deadline edit reschedules a matching default.
// With the date left empty the create body stays `{ title, completionMode }`.
describe('TasksView create form — optional due date', () => {
  async function fillTitle(el: HTMLElement, title = 'New task'): Promise<void> {
    const titleInput = shown(el, 'tasks-create-title') as HTMLInputElement
    titleInput.value = title
    titleInput.dispatchEvent(new Event('input'))
    await flush()
  }

  async function setControl(el: HTMLElement, testid: string, value: string): Promise<void> {
    const input = shown(el, testid) as HTMLInputElement | HTMLSelectElement
    input.value = value
    input.dispatchEvent(new Event(input instanceof HTMLSelectElement ? 'change' : 'input'))
    await flush()
  }

  async function submit(el: HTMLElement): Promise<void> {
    ;(shown(el, 'tasks-create-form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
  }

  function sentBody(): Record<string, unknown> {
    expect(h.createTask).toHaveBeenCalledTimes(1)
    return h.createTask.mock.calls[0][0] as Record<string, unknown>
  }

  function createDraftValues(el: HTMLElement) {
    return {
      title: (shown(el, 'tasks-create-title') as HTMLInputElement).value,
      date: (shown(el, 'tasks-create-due-date') as HTMLInputElement).value,
      time: (shown(el, 'tasks-create-due-time') as HTMLInputElement).value,
      mode: (shown(el, 'tasks-create-completion-mode') as HTMLSelectElement).value,
    }
  }

  async function fillSharedDraft(el: HTMLElement): Promise<void> {
    await fillTitle(el, 'Shared title')
    await setControl(el, 'tasks-create-due-date', '2031-03-04')
    await setControl(el, 'tasks-create-due-time', '09:30')
  }

  function expectResetForm(el: HTMLElement): void {
    expect(createDraftValues(el)).toEqual({ title: '', date: '', time: '', mode: 'all' })
    expect((shown(el, 'tasks-create-assign-self') as HTMLInputElement).checked).toBe(true)
    expect(shown(el, 'tasks-create-assignee')).toBeNull()
    expect(shown(el, 'tasks-create-error')).toBeNull()
    expect(shown(el, 'tasks-create-due-error')).toBeNull()
    expect((shown(el, 'tasks-create-due-time') as HTMLInputElement).disabled).toBe(true)
    expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(true)
  }

  describe.each(['the original list view', 'a different list view'] as const)('create succeeds on %s', (view) => {
    it.each([
      ['title', 'tasks-create-title', 'Revised title'],
      ['date', 'tasks-create-due-date', '2031-03-05'],
      ['time', 'tasks-create-due-time', '10:30'],
      ['mode', 'tasks-create-completion-mode', 'any'],
    ] as const)('keeps the whole draft when only its %s changed during create', async (field, testid, value) => {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
      const pending = deferred<{ kind: 'ok'; id: string }>()
      h.createTask.mockReturnValueOnce(pending.promise)
      const el = await mountReady()
      await fillTitle(el, '  Shared title  ')
      await setControl(el, 'tasks-create-due-date', '2031-03-04')
      await setControl(el, 'tasks-create-due-time', '09:30')
      await submit(el)
      expect(sentBody()).toEqual({
        title: 'Shared title', dueDate: '2031-03-04', dueTime: '09:30', timeZone: 'UTC', completionMode: 'all',
        createKey: expect.stringMatching(CREATE_KEY),
      })
      const draft = createDraftValues(el)
      expect(shown(el, testid)?.matches(':disabled')).toBe(false)
      await setControl(el, testid, value)
      if (view === 'a different list view') {
        ;(shown(el, 'tasks-view-switch-following') as HTMLButtonElement).click()
        await flush()
      }
      const readsBeforeSuccess = h.listTasks.mock.calls.length
      pending.resolve({ kind: 'ok', id: 'new-task' })
      await flush()
      expect(createDraftValues(el)).toEqual({ ...draft, [field]: value })
      expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(false)
      expect(h.createTask).toHaveBeenCalledTimes(1)
      expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
      expect(h.listTasks).toHaveBeenCalledTimes(readsBeforeSuccess + (view === 'the original list view' ? 1 : 0))
    })
  })

  it.each([
    { action: 'clears', change: 'an organization switch', org: 'org-b', iat: 1 },
    { action: 'keeps', change: 'a token refresh', org: 'org-a', iat: 2 },
  ])('$action the same user’s draft and error after $change', async ({ org, iat }) => {
    const previous = localStorage.getItem('auth_token')
    const token = (tenantId: string, issued: number) => `h.${btoa(JSON.stringify({ sub: 'creator-a', tenantId, iat: issued }))}.s`
    localStorage.setItem('auth_token', token('org-a', 1))
    try {
      h.getCurrentUserId.mockResolvedValue('creator-a')
      h.loadTasksContext.mockResolvedValue({ state: 'ready', orgId: 'org-a' })
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
      h.createTask.mockResolvedValue({ kind: 'invalid_title' })
      const el = await mountReady()
      await fillSharedDraft(el)
      await setControl(el, 'tasks-create-completion-mode', 'any')
      shown(el, 'tasks-create-assign-self')!.click()
      await flush()
      await submit(el)
      const draft = { title: 'Shared title', date: '2031-03-04', time: '09:30', mode: 'any' }
      expect(createDraftValues(el)).toEqual(draft)
      expect((shown(el, 'tasks-create-assign-self') as HTMLInputElement).checked).toBe(false)
      expect(shown(el, 'tasks-create-error')?.textContent).toBe(TASKS_ZH.createInvalidTitle)

      h.loadTasksContext.mockResolvedValue({ state: 'ready', orgId: org })
      localStorage.setItem('auth_token', token(org, iat))
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      await flush(16)
      if (org === 'org-a') {
        expect(createDraftValues(el)).toEqual(draft)
        expect((shown(el, 'tasks-create-assign-self') as HTMLInputElement).checked).toBe(false)
        expect(shown(el, 'tasks-create-error')?.textContent).toBe(TASKS_ZH.createInvalidTitle)
        expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(false)
        expect(h.loadTasksContext).toHaveBeenCalledTimes(1)
      } else {
        expectResetForm(el)
        expect(h.loadTasksContext).toHaveBeenCalledTimes(2)
      }
      expect(h.createTask).toHaveBeenCalledTimes(1)
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('keeps B’s re-entered identical draft and title error when A succeeds', async () => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'creator-a')
    try {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
      h.getCurrentUserId.mockResolvedValue('creator-a')
      const first = deferred<{ kind: 'ok'; id: string }>()
      h.createTask.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ kind: 'invalid_title' })
      const el = await mountReady()
      await fillSharedDraft(el)
      await setControl(el, 'tasks-create-completion-mode', 'any')
      await submit(el)

      localStorage.setItem('auth_token', 'creator-b')
      h.getCurrentUserId.mockResolvedValue('creator-b')
      window.dispatchEvent(new Event('storage'))
      await flush(16)
      expectResetForm(el)
      await fillSharedDraft(el)
      await setControl(el, 'tasks-create-completion-mode', 'any')
      await submit(el)
      const body = {
        title: 'Shared title', dueDate: '2031-03-04', dueTime: '09:30', timeZone: 'UTC', completionMode: 'any',
        createKey: expect.stringMatching(CREATE_KEY),
      }
      expect(h.createTask.mock.calls).toEqual([[body], [body]])
      const draft = createDraftValues(el)
      const failure = shown(el, 'tasks-create-error')?.textContent
      expect(failure).toBe(TASKS_ZH.createInvalidTitle)
      expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(false)
      first.resolve({ kind: 'ok', id: 'old-task' })
      await flush(16)
      expect(createDraftValues(el)).toEqual(draft)
      expect(shown(el, 'tasks-create-error')?.textContent).toBe(failure)
      expect((shown(el, 'tasks-create-assign-self') as HTMLInputElement).checked).toBe(true)
      expect(shown(el, 'tasks-create-assignee')).toBeNull()
      expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(false)
      expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
      expect(h.listTasks).toHaveBeenCalledTimes(2)
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('clears missing-organization guidance from the previous personal task action and shows the new reader’s rows', async () => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'creator-a')
    try {
      h.listTasks.mockResolvedValueOnce({ kind: 'ok', items: [] })
        .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ title: 'Visible to B' })] })
      h.createTask.mockResolvedValue({ kind: 'org_missing' })
      const el = await mountReady()
      await fillTitle(el)
      await submit(el)
      expect(shown(el, 'tasks-view-org-missing')).not.toBeNull()
      localStorage.setItem('auth_token', 'creator-b')
      window.dispatchEvent(new Event('storage'))
      await flush(16)
      expect(shown(el, 'tasks-view-org-missing')).toBeNull()
      expect(el.textContent).toContain('Visible to B')
      expect(h.listTasks).toHaveBeenCalledTimes(2)
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('refreshes A’s rows but keeps the retyped title after A switches to B and back', async () => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'creator-a')
    try {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
      const created = deferred<{ kind: 'ok'; id: string }>()
      h.createTask.mockReturnValueOnce(created.promise)
      const el = await mountReady()
      await fillTitle(el, 'Submitted row')
      await submit(el)
      for (const reader of ['creator-b', 'creator-a']) {
        localStorage.setItem('auth_token', reader)
        window.dispatchEvent(new Event('storage'))
        await flush(16)
        expectResetForm(el)
        await fillTitle(el, reader === 'creator-b' ? 'B draft' : 'Submitted row')
      }
      expect(h.listTasks).toHaveBeenCalledTimes(3)
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem({ id: 'created-row', title: 'Submitted row' })] })
      created.resolve({ kind: 'ok', id: 'created-row' })
      await flush(16)
      expect(shown(el, 'tasks-list-item-link')?.textContent).toBe('Submitted row')
      expect((shown(el, 'tasks-create-title') as HTMLInputElement).value).toBe('Submitted row')
      expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(false)
      expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
      expect(h.listTasks).toHaveBeenCalledTimes(4)
      expect(h.createTask).toHaveBeenCalledTimes(1)
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('blocks resubmission when a late success reveals a silent account switch', async () => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'creator-a')
    try {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
      const created = deferred<{ kind: 'ok'; id: string }>()
      h.createTask.mockReturnValueOnce(created.promise)
      const el = await mountReady()
      await fillTitle(el, '  Already created  ')
      await submit(el)
      expect(h.createTask.mock.calls[0][0].title).toBe('Already created')
      localStorage.setItem('auth_token', 'creator-b')
      created.resolve({ kind: 'ok', id: 'old-task' })
      await flush(16)
      expect((shown(el, 'tasks-create-title') as HTMLInputElement).value).toBe('')
      await submit(el)
      expect(h.createTask).toHaveBeenCalledTimes(1)
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('keeps B’s retyped title and added date after a lookup detects a silent switch and A succeeds', async () => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'creator-a')
    try {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
      const lookup = deferred<string>()
      h.getCurrentUserId.mockReturnValueOnce(lookup.promise).mockResolvedValue('creator-b')
      const created = deferred<{ kind: 'ok'; id: string }>()
      h.createTask.mockReturnValueOnce(created.promise)
      const el = await mountReady()
      await fillTitle(el, 'Submitted by A')
      await submit(el)
      localStorage.setItem('auth_token', 'creator-b')
      lookup.resolve('creator-a')
      await flush(16)
      expectResetForm(el)
      await fillTitle(el, 'Submitted by A')
      await setControl(el, 'tasks-create-due-date', '2031-03-04')
      created.resolve({ kind: 'ok', id: 'old-task' })
      await flush(16)
      expect((shown(el, 'tasks-create-title') as HTMLInputElement).value).toBe('Submitted by A')
      expect((shown(el, 'tasks-create-due-date') as HTMLInputElement).value).toBe('2031-03-04')
      expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(false)
      expect(h.createTask).toHaveBeenCalledTimes(1)
      expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it.each([
    ['title', 'tasks-create-title', 'B draft'],
    ['date', 'tasks-create-due-date', '2031-03-05'],
    ['time', 'tasks-create-due-time', '10:30'],
    ['completion mode', 'tasks-create-completion-mode', 'any'],
    ['creator assignment', 'tasks-create-assign-self', 'false'],
  ])('keeps B’s re-entered draft differing only in %s when A succeeds', async (_field, testid, value) => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'creator-a')
    try {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
      const created = deferred<{ kind: 'ok'; id: string }>()
      h.createTask.mockReturnValueOnce(created.promise)
      const el = await mountReady()
      await fillSharedDraft(el)
      await submit(el)
      localStorage.setItem('auth_token', 'creator-b')
      window.dispatchEvent(new Event('storage'))
      await flush(16)
      expectResetForm(el)
      await fillSharedDraft(el)
      if (testid === 'tasks-create-assign-self') {
        ;(shown(el, testid) as HTMLInputElement).click()
        await flush()
      } else if (testid === 'tasks-create-completion-mode') {
        const select = shown(el, testid) as HTMLSelectElement
        select.value = value
        select.dispatchEvent(new Event('change'))
        await flush()
      } else {
        await setControl(el, testid, value)
      }
      created.resolve({ kind: 'ok', id: 'old-task' })
      await flush(16)
      expect((shown(el, 'tasks-create-title') as HTMLInputElement).value).toBe(testid === 'tasks-create-title' ? value : 'Shared title')
      expect((shown(el, 'tasks-create-due-date') as HTMLInputElement).value).toBe(testid === 'tasks-create-due-date' ? value : '2031-03-04')
      expect((shown(el, 'tasks-create-due-time') as HTMLInputElement).value).toBe(testid === 'tasks-create-due-time' ? value : '09:30')
      expect((shown(el, 'tasks-create-completion-mode') as HTMLSelectElement).value).toBe(testid === 'tasks-create-completion-mode' ? value : 'all')
      expect((shown(el, 'tasks-create-assign-self') as HTMLInputElement).checked).toBe(testid !== 'tasks-create-assign-self')
      expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(false)
      expect(h.createTask).toHaveBeenCalledTimes(1)
      expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('keeps B’s identical resubmission disabled and intact when A succeeds first', async () => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'creator-a')
    try {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
      const first = deferred<{ kind: 'ok'; id: string }>()
      const second = deferred<{ kind: 'ok'; id: string }>()
      h.createTask.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
      const el = await mountReady()
      await fillSharedDraft(el)
      await submit(el)
      expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(true)
      localStorage.setItem('auth_token', 'creator-b')
      window.dispatchEvent(new Event('storage'))
      await flush(16)
      expectResetForm(el)
      await fillSharedDraft(el)
      expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(false)
      await submit(el)
      expect(h.createTask).toHaveBeenCalledTimes(2)
      expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(true)
      const body = {
        title: 'Shared title', dueDate: '2031-03-04', dueTime: '09:30', timeZone: 'UTC', completionMode: 'all',
        createKey: expect.stringMatching(CREATE_KEY),
      }
      expect(h.createTask.mock.calls).toEqual([[body], [body]])
      first.resolve({ kind: 'ok', id: 'old-task' })
      await flush(16)
      expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
      expect((shown(el, 'tasks-create-title') as HTMLInputElement).value).toBe('Shared title')
      expect((shown(el, 'tasks-create-due-date') as HTMLInputElement).value).toBe('2031-03-04')
      expect((shown(el, 'tasks-create-due-time') as HTMLInputElement).value).toBe('09:30')
      expect((shown(el, 'tasks-create-completion-mode') as HTMLSelectElement).value).toBe('all')
      expect((shown(el, 'tasks-create-assign-self') as HTMLInputElement).checked).toBe(true)
      expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(true)
      await submit(el)
      expect(h.createTask).toHaveBeenCalledTimes(2)
      second.resolve({ kind: 'ok', id: 'new-task' })
      await flush(16)
      expect(h.notifyTasksChanged).toHaveBeenCalledTimes(2)
      expect((shown(el, 'tasks-create-title') as HTMLInputElement).value).toBe('')
      await fillTitle(el, 'Next draft')
      expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(false)
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('keeps the dated draft while the title is composing and clears it on a later create after composition ends', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    const pending = deferred<{ kind: 'ok'; id: string }>()
    h.createTask.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ kind: 'ok', id: 'later-task' })
    const el = await mountReady()
    await fillTitle(el, 'Shared title')
    await setControl(el, 'tasks-create-due-date', '2031-03-04')
    await setControl(el, 'tasks-create-due-time', '09:30')
    await submit(el)
    const title = shown(el, 'tasks-create-title') as HTMLInputElement
    title.dispatchEvent(new Event('compositionstart'))
    pending.resolve({ kind: 'ok', id: 'new-task' })
    await flush()
    expect(createDraftValues(el)).toEqual({
      title: 'Shared title', date: '2031-03-04', time: '09:30', mode: 'all',
    })
    expect(h.createTask).toHaveBeenCalledTimes(1)
    title.dispatchEvent(new Event('compositionend'))
    await flush()
    expect(createDraftValues(el)).toEqual({
      title: 'Shared title', date: '2031-03-04', time: '09:30', mode: 'all',
    })
    await submit(el)
    expect(createDraftValues(el)).toEqual({ title: '', date: '', time: '', mode: 'all' })
    expect(h.createTask).toHaveBeenCalledTimes(2)
  })

  it('clears an unchanged draft when change ends title composition', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    h.createTask.mockResolvedValue({ kind: 'ok', id: 'new-task' })
    const el = await mountReady()
    await fillTitle(el, 'Shared title')
    const title = shown(el, 'tasks-create-title') as HTMLInputElement
    title.dispatchEvent(new Event('compositionstart'))
    title.dispatchEvent(new Event('change'))

    await submit(el)

    expect(createDraftValues(el)).toEqual({ title: '', date: '', time: '', mode: 'all' })
    expect(h.createTask).toHaveBeenCalledTimes(1)
  })

  it('ends A’s composition on switch and clears B’s retyped title only on B’s success', async () => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'creator-a')
    try {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
      const created = deferred<{ kind: 'ok'; id: string }>()
      h.createTask.mockReturnValueOnce(created.promise).mockResolvedValueOnce({ kind: 'ok', id: 'new-task' })
      const el = await mountReady()
      await fillTitle(el, 'Shared title')
      const firstTitle = shown(el, 'tasks-create-title') as HTMLInputElement
      firstTitle.dispatchEvent(new Event('compositionstart'))
      await submit(el)

      localStorage.setItem('auth_token', 'creator-b')
      window.dispatchEvent(new Event('storage'))
      await flush(16)
      const remountedTitle = shown(el, 'tasks-create-title') as HTMLInputElement
      expect(firstTitle.isConnected).toBe(false)
      expect(remountedTitle).not.toBe(firstTitle)
      expectResetForm(el)
      await fillTitle(el, 'Shared title')
      expect(remountedTitle.value).toBe('Shared title')

      created.resolve({ kind: 'ok', id: 'old-task' })
      await flush(16)
      expect(remountedTitle.value).toBe('Shared title')
      expect(h.createTask).toHaveBeenCalledTimes(1)
      await submit(el)
      expect(remountedTitle.value).toBe('')
      expect(h.createTask).toHaveBeenCalledTimes(2)
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('keeps B’s re-entered draft and time zone error when A succeeds after B’s preflight fails', async () => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'creator-a')
    try {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
      const first = deferred<{ kind: 'ok'; id: string }>()
      h.createTask.mockReturnValueOnce(first.promise)
      const el = await mountReady()
      await fillSharedDraft(el)
      await submit(el)

      localStorage.setItem('auth_token', 'creator-b')
      window.dispatchEvent(new Event('storage'))
      await flush(16)
      expectResetForm(el)
      await fillSharedDraft(el)
      h.resolveViewerTimeZone.mockReturnValue('')
      await submit(el)
      const body = {
        title: 'Shared title', dueDate: '2031-03-04', dueTime: '09:30', timeZone: 'UTC', completionMode: 'all',
        createKey: expect.stringMatching(CREATE_KEY),
      }
      expect(h.createTask.mock.calls).toEqual([[body]])
      expect(shown(el, 'tasks-create-due-error')?.textContent?.trim()).toBe(TASKS_ZH.createDueZoneUnavailable)
      expect(createDraftValues(el)).toEqual({
        title: 'Shared title', date: '2031-03-04', time: '09:30', mode: 'all',
      })

      first.resolve({ kind: 'ok', id: 'old-task' })
      await flush(16)
      expect(createDraftValues(el)).toEqual({
        title: 'Shared title', date: '2031-03-04', time: '09:30', mode: 'all',
      })
      expect(shown(el, 'tasks-create-due-error')?.textContent?.trim()).toBe(TASKS_ZH.createDueZoneUnavailable)
      expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
      localStorage.setItem('auth_token', 'creator-c')
      window.dispatchEvent(new Event('storage'))
      await flush(16)
      expectResetForm(el)
      expect(h.createTask.mock.calls).toEqual([[body]])
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('clears B’s draft on a blocked submit and keeps C’s retyped draft and error when A succeeds', async () => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'creator-a')
    try {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
      const first = deferred<{ kind: 'ok'; id: string }>()
      h.createTask.mockReturnValueOnce(first.promise)
      const el = await mountReady()
      await fillSharedDraft(el)
      await submit(el)

      localStorage.setItem('auth_token', 'creator-b')
      window.dispatchEvent(new Event('storage'))
      await flush(16)
      expectResetForm(el)
      await fillSharedDraft(el)
      localStorage.setItem('auth_token', 'creator-c')
      await submit(el)
      const body = {
        title: 'Shared title', dueDate: '2031-03-04', dueTime: '09:30', timeZone: 'UTC', completionMode: 'all',
        createKey: expect.stringMatching(CREATE_KEY),
      }
      expect(h.createTask.mock.calls).toEqual([[body]])
      expect(shown(el, 'tasks-create-error')?.textContent?.trim()).toBe(TASKS_ZH.createFailed)
      expect(createDraftValues(el)).toEqual({ title: '', date: '', time: '', mode: 'all' })
      expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(true)
      await fillSharedDraft(el)
      expect(createDraftValues(el)).toEqual({
        title: 'Shared title', date: '2031-03-04', time: '09:30', mode: 'all',
      })

      first.resolve({ kind: 'ok', id: 'old-task' })
      await flush(16)
      expect(createDraftValues(el)).toEqual({
        title: 'Shared title', date: '2031-03-04', time: '09:30', mode: 'all',
      })
      expect(shown(el, 'tasks-create-error')?.textContent?.trim()).toBe(TASKS_ZH.createFailed)
      expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
      localStorage.setItem('auth_token', 'creator-a')
      window.dispatchEvent(new Event('storage'))
      await flush(16)
      expectResetForm(el)
      expect(h.createTask.mock.calls).toEqual([[body]])
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('a date and a time send dueDate, dueTime and the browser zone, and no remindAt key', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    h.createTask.mockResolvedValue({ kind: 'ok', id: 't9' })
    h.resolveViewerTimeZone.mockReturnValue('Asia/Shanghai')
    const el = await mountReady()

    await fillTitle(el)
    await setControl(el, 'tasks-create-due-date', '2031-03-04')
    await setControl(el, 'tasks-create-due-time', '09:30')
    await submit(el)

    const body = sentBody()
    expect(Object.keys(body).sort()).toEqual(['completionMode', 'createKey', 'dueDate', 'dueTime', 'timeZone', 'title'])
    expect(body).toEqual({
      title: 'New task', completionMode: 'all', dueDate: '2031-03-04', dueTime: '09:30', timeZone: 'Asia/Shanghai',
      createKey: expect.stringMatching(CREATE_KEY),
    })
    expect('remindAt' in body).toBe(false)
  })

  it('a date alone (all-day) sends dueDate and the zone, with no dueTime and no remindAt key', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    h.createTask.mockResolvedValue({ kind: 'ok', id: 't9' })
    h.resolveViewerTimeZone.mockReturnValue('Europe/Berlin')
    const el = await mountReady()

    await fillTitle(el)
    await setControl(el, 'tasks-create-due-date', '2031-03-04')
    await submit(el)

    expect(sentBody()).toEqual({
      title: 'New task', completionMode: 'all', dueDate: '2031-03-04', timeZone: 'Europe/Berlin',
      createKey: expect.stringMatching(CREATE_KEY),
    })
    expect(Object.keys(sentBody()).sort()).toEqual(['completionMode', 'createKey', 'dueDate', 'timeZone', 'title'])
  })

  it('a time control value with seconds is sent in the minutes form', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    h.createTask.mockResolvedValue({ kind: 'ok', id: 't9' })
    h.resolveViewerTimeZone.mockReturnValue('UTC')
    const el = await mountReady()

    await fillTitle(el)
    await setControl(el, 'tasks-create-due-date', '2031-03-04')
    await setControl(el, 'tasks-create-due-time', '23:05:00')
    await submit(el)

    expect(sentBody().dueTime).toBe('23:05')
  })

  it('no date: the body keeps only title and completionMode, a stray time is dropped, and the zone is not read', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    h.createTask.mockResolvedValue({ kind: 'ok', id: 't9' })
    const el = await mountReady()

    // The time control is off without a date.
    expect((shown(el, 'tasks-create-due-time') as HTMLInputElement).disabled).toBe(true)
    expect(shown(el, 'tasks-create-due-note')).toBeNull()
    await fillTitle(el)
    await setControl(el, 'tasks-create-due-time', '09:30')
    await submit(el)

    expect(Object.keys(sentBody()).sort()).toEqual(['completionMode', 'createKey', 'title'])
    expect(h.resolveViewerTimeZone).not.toHaveBeenCalled()
  })

  it('a date turns on the time control and shows the reminder note; clearing it clears the time', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    const el = await mountReady()

    await setControl(el, 'tasks-create-due-date', '2031-03-04')
    const time = shown(el, 'tasks-create-due-time') as HTMLInputElement
    expect(time.disabled).toBe(false)
    expect(shown(el, 'tasks-create-due-note')?.textContent?.trim()).toBe('将按任务设置中的「新任务的缺省提醒」生成提醒')
    expect(shown(el, 'tasks-create-due-date')?.getAttribute('aria-describedby')).toBe('tasks-create-due-note')

    await setControl(el, 'tasks-create-due-time', '09:30')
    await setControl(el, 'tasks-create-due-date', '')
    expect(time.value).toBe('')
    expect(time.disabled).toBe(true)
    expect(shown(el, 'tasks-create-due-note')).toBeNull()
  })

  it('a successful create empties the title, the date and the time', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    h.createTask.mockResolvedValue({ kind: 'ok', id: 't9' })
    h.resolveViewerTimeZone.mockReturnValue('UTC')
    const el = await mountReady()

    await fillTitle(el)
    await setControl(el, 'tasks-create-due-date', '2031-03-04')
    await setControl(el, 'tasks-create-due-time', '09:30')
    ;(shown(el, 'tasks-create-due-date') as HTMLInputElement).click()
    await flush()
    expect(el.querySelector('[data-ms-date-popup]')).not.toBeNull()
    await submit(el)

    expect((shown(el, 'tasks-create-title') as HTMLInputElement).value).toBe('')
    expect((shown(el, 'tasks-create-due-date') as HTMLInputElement).value).toBe('')
    expect((shown(el, 'tasks-create-due-time') as HTMLInputElement).value).toBe('')
    expect(el.querySelector('[data-ms-date-popup]')).toBeNull()
  })

  it('a browser zone that is not a usable name sends nothing and says how to set the date instead', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    h.resolveViewerTimeZone.mockReturnValue('')
    const el = await mountReady()

    await fillTitle(el)
    await setControl(el, 'tasks-create-due-date', '2031-03-04')
    await submit(el)

    expect(h.createTask).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-create-due-error')?.textContent?.trim()).toBe('无法读取浏览器时区：请先不填截止日期创建，再到任务详情中设置')
    // The typed values stay for the viewer to change.
    expect((shown(el, 'tasks-create-title') as HTMLInputElement).value).toBe('New task')
    expect((shown(el, 'tasks-create-due-date') as HTMLInputElement).value).toBe('2031-03-04')

    // Emptying the date and submitting again creates the task without one and drops the message.
    h.createTask.mockResolvedValue({ kind: 'ok', id: 't9' })
    await setControl(el, 'tasks-create-due-date', '')
    await submit(el)
    expect(Object.keys(sentBody()).sort()).toEqual(['completionMode', 'createKey', 'title'])
    expect(shown(el, 'tasks-create-due-error')).toBeNull()
  })

  it('the due message goes away as soon as the viewer edits the time or the date', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    h.resolveViewerTimeZone.mockReturnValue('')
    const el = await mountReady()

    await fillTitle(el)
    await setControl(el, 'tasks-create-due-date', '2031-03-04')
    await submit(el)
    expect(shown(el, 'tasks-create-due-error')).not.toBeNull()

    await setControl(el, 'tasks-create-due-time', '09:30')
    expect(shown(el, 'tasks-create-due-error')).toBeNull()

    await submit(el)
    expect(shown(el, 'tasks-create-due-error')).not.toBeNull()

    await setControl(el, 'tasks-create-due-date', '')
    expect(shown(el, 'tasks-create-due-error')).toBeNull()
    expect(h.createTask).not.toHaveBeenCalled()
  })

  it('keeps real input contracts while quick selection, month navigation and date edits preserve the time', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    const el = await mountReady()
    const form = shown(el, 'tasks-create-form') as HTMLFormElement
    const bubbled: string[] = []
    form.addEventListener('input', () => bubbled.push('input'))
    form.addEventListener('change', () => bubbled.push('change'))
    const date = shown(el, 'tasks-create-due-date') as HTMLInputElement
    const time = shown(el, 'tasks-create-due-time') as HTMLInputElement
    expect(date.type).toBe('text')
    expect(time.type).toBe('text')
    expect(date.labels?.[0]?.textContent?.trim()).toBe(TASKS_ZH.createDueDateLabel)
    expect(time.labels?.[0]?.textContent?.trim()).toBe(TASKS_ZH.createDueTimeLabel)
    expect(date.getAttribute('aria-label')).toBe(TASKS_ZH.createDueDateLabel)
    expect(time.getAttribute('aria-label')).toBe(TASKS_ZH.createDueTimeLabel)

    date.value = '20261225'
    date.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(date.value).toBe('2026-12-25')
    expect(time.disabled).toBe(false)
    time.value = '1730'
    time.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    expect(time.value).toBe('17:30')
    date.value = '2026/12/26'
    date.dispatchEvent(new Event('change', { bubbles: true }))
    await flush()
    expect(date.value).toBe('2026-12-26')
    expect(time.value).toBe('17:30')
    expect(bubbled).toEqual([])

    date.click()
    await flush()
    const nextMonth = el.querySelector<HTMLButtonElement>('[data-ms-date-popup] [aria-label="下个月"]')!
    nextMonth.click()
    await flush()
    expect(date.value).toBe('2026-12-26')
    expect(time.value).toBe('17:30')
    expect(el.querySelector('[data-ms-date-popup]')).not.toBeNull()
    expect(h.createTask).not.toHaveBeenCalled()
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    nextMonth.dispatchEvent(escape)
    await flush()
    expect(escape.defaultPrevented).toBe(true)
    expect(el.querySelector('[data-ms-date-popup]')).toBeNull()
    expect(shown(el, 'tasks-create-form')).not.toBeNull()

    date.click()
    await flush()
    el.querySelector<HTMLButtonElement>('[data-ms-date-quick="today"]')!.click()
    await flush()
    const now = new Date()
    const today = `${String(now.getFullYear()).padStart(4, '0')}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`
    expect(date.value).toBe(today)
    expect(date.getAttribute('aria-label')).toBe(TASKS_ZH.createDueDateLabel)
    expect(time.value).toBe('17:30')
    expect(h.createTask).not.toHaveBeenCalled()
    expect(bubbled).toEqual([])
  })

  it('commits only complete date words after confirmation, then submits the correction without parsing the title', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-21T12:00:00'))
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
      h.createTask.mockResolvedValue({ kind: 'ok', id: 'date-word-create' })
      const el = await mountReady()
      await fillTitle(el, '今天 17:30')
      const date = shown(el, 'tasks-create-due-date') as HTMLInputElement
      const time = shown(el, 'tasks-create-due-time') as HTMLInputElement

      for (const raw of ['今', '今天']) {
        date.value = raw
        date.dispatchEvent(new Event('input', { bubbles: true }))
        await flush()
        expect(date.value).toBe(raw)
        expect(time.disabled).toBe(true)
        expect(shown(el, 'tasks-create-due-note')).toBeNull()
      }
      date.value = ' 今天 '
      date.dispatchEvent(new Event('change', { bubbles: true }))
      await flush()
      expect(date.value).toBe('2026-12-21')
      expect(time.disabled).toBe(false)
      await setControl(el, 'tasks-create-due-time', '17:30')

      date.dispatchEvent(new Event('compositionstart', { bubbles: true }))
      for (const raw of ['今', '今天', '今天或', '今天或明天']) {
        date.value = raw
        date.dispatchEvent(new InputEvent('input', { bubbles: true, data: raw, isComposing: true }))
        await flush()
        expect(date.value).toBe(raw)
        expect(time.value).toBe('17:30')
      }
      date.dispatchEvent(new Event('compositionend', { bubbles: true }))
      for (const raw of ['今天或明天', '今天 17:30', 'please schedule today']) {
        date.value = raw
        date.dispatchEvent(new Event('change', { bubbles: true }))
        await flush()
        expect(date.value).toBe(raw)
        expect(date.getAttribute('aria-invalid')).toBe('true')
        expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(true)
        await submit(el)
        expect(h.createTask).not.toHaveBeenCalled()
      }

      date.value = ' ToMoRrOw '
      date.dispatchEvent(new Event('input', { bubbles: true }))
      await flush()
      expect(date.value).toBe(' ToMoRrOw ')
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      // Vue ignores a bubbling key event stamped at the capture listener's mount time.
      vi.setSystemTime(Date.now() + 1)
      date.dispatchEvent(enter)
      await flush()
      expect(enter.defaultPrevented).toBe(true)
      expect(date.value).toBe('2026-12-22')
      expect(time.value).toBe('17:30')
      await submit(el)
      expect(sentBody()).toMatchObject({
        title: '今天 17:30',
        dueDate: '2026-12-22',
        dueTime: '17:30',
        timeZone: 'UTC',
      })
      expect(sentBody()).not.toHaveProperty('remindAt')
    } finally {
      vi.useRealTimers()
    }
  })

  it('writes neither an invalid nor an unfinished date draft, then submits the corrected date and kept time', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    h.createTask.mockResolvedValue({ kind: 'ok', id: 'corrected-date' })
    const el = await mountReady()
    await fillTitle(el)
    await setControl(el, 'tasks-create-due-date', '2027-02-27')
    await setControl(el, 'tasks-create-due-time', '17:30')
    const date = shown(el, 'tasks-create-due-date') as HTMLInputElement

    await setControl(el, 'tasks-create-due-date', '2027-02-29')
    expect(date.value).toBe('2027-02-29')
    expect(date.getAttribute('aria-invalid')).toBe('true')
    expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(true)
    const composingEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true, isComposing: true })
    date.dispatchEvent(composingEnter)
    expect(composingEnter.defaultPrevented).toBe(false)
    const calendarButton = date.parentElement!.querySelector<HTMLButtonElement>('[data-ms-date-button]')!
    calendarButton.click()
    await flush()
    expect(el.querySelector('[data-ms-date-popup]')).not.toBeNull()
    const invalidEnter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
    date.dispatchEvent(invalidEnter)
    await flush()
    await submit(el)
    expect(invalidEnter.defaultPrevented).toBe(true)
    expect(el.querySelector('[data-ms-date-error]')?.textContent).toContain('日期无效')
    expect(h.createTask).not.toHaveBeenCalled()

    await setControl(el, 'tasks-create-due-date', '2027-02')
    expect(date.value).toBe('2027-02')
    expect(el.querySelector('[data-ms-date-error]')?.textContent).toContain('请输入完整日期')
    await submit(el)
    expect(h.createTask).not.toHaveBeenCalled()

    await setControl(el, 'tasks-create-due-date', '2027/02/28')
    expect(date.value).toBe('2027-02-28')
    expect(date.getAttribute('aria-invalid')).not.toBe('true')
    expect((shown(el, 'tasks-create-due-time') as HTMLInputElement).value).toBe('17:30')
    expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(false)
    await submit(el)
    expect(sentBody()).toMatchObject({ dueDate: '2027-02-28', dueTime: '17:30', timeZone: 'UTC' })
  })

  it.each(['', '09:30'] as const)('clearing the date drops an unfinished time draft, its error and every due key (accepted time %j)', async (acceptedTime) => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    h.createTask.mockResolvedValue({ kind: 'ok', id: 'without-date' })
    const el = await mountReady()
    await fillTitle(el)
    await setControl(el, 'tasks-create-due-date', '2031-03-04')
    const time = shown(el, 'tasks-create-due-time') as HTMLInputElement
    if (acceptedTime) await setControl(el, 'tasks-create-due-time', acceptedTime)
    await setControl(el, 'tasks-create-due-time', '09:')
    expect(time.value).toBe('09:')
    expect(time.getAttribute('aria-invalid')).toBe('true')
    expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(true)

    await setControl(el, 'tasks-create-due-date', '')
    const clearedTime = shown(el, 'tasks-create-due-time') as HTMLInputElement
    expect(clearedTime.value).toBe('')
    expect(clearedTime.disabled).toBe(true)
    expect(clearedTime.getAttribute('aria-invalid')).not.toBe('true')
    expect(el.querySelector('.ms-time-picker__error')).toBeNull()
    await submit(el)
    expect(Object.keys(sentBody()).sort()).toEqual(['completionMode', 'createKey', 'title'])
  })

  it.each(['2031-02-30', '2031-02'])('clears accepted values, the date draft %s and its popup on account switch', async (draft) => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'date-creator-a')
    try {
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
      const el = await mountReady()
      await fillTitle(el, 'Shared dated draft')
      await setControl(el, 'tasks-create-due-date', '2031-03-04')
      await setControl(el, 'tasks-create-due-time', '09:30')
      await setControl(el, 'tasks-create-due-date', draft)
      const oldDate = shown(el, 'tasks-create-due-date') as HTMLInputElement
      oldDate.click()
      await flush()
      expect(oldDate.value).toBe(draft)
      expect(oldDate.getAttribute('aria-invalid')).toBe('true')
      expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(true)
      expect(el.querySelector('[data-ms-date-popup]')).not.toBeNull()

      localStorage.setItem('auth_token', 'date-creator-b')
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      await flush(16)
      const date = shown(el, 'tasks-create-due-date') as HTMLInputElement
      expect(date).not.toBe(oldDate)
      expectResetForm(el)
      expect(date.getAttribute('aria-invalid')).not.toBe('true')
      expect(el.querySelector('[data-ms-date-popup]')).toBeNull()
      expect(el.querySelector('[data-ms-date-error]')).toBeNull()
      await fillTitle(el, 'Shared dated draft')
      expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(false)
      await setControl(el, 'tasks-create-due-date', '2031-03-04')
      await setControl(el, 'tasks-create-due-time', '09:30')
      expect(date.value).toBe('2031-03-04')
      expect((shown(el, 'tasks-create-due-time') as HTMLInputElement).value).toBe('09:30')
      expect((shown(el, 'tasks-create-title') as HTMLInputElement).value).toBe('Shared dated draft')
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it.each([false, true])('preserves a pending date word when an older create succeeds (IME %s)', async ime => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    const pending = deferred<{ kind: 'ok'; id: string }>()
    h.createTask.mockReturnValueOnce(pending.promise)
    const el = await mountReady()
    await fillTitle(el, 'Still editing')
    await setControl(el, 'tasks-create-due-date', '2031-03-04')
    await submit(el)
    expect(h.createTask).toHaveBeenCalledOnce()
    const date = shown(el, 'tasks-create-due-date') as HTMLInputElement
    date.focus()
    if (ime) date.dispatchEvent(new Event('compositionstart', { bubbles: true }))
    date.value = '明天'
    date.dispatchEvent(new InputEvent('input', { bubbles: true, isComposing: ime }))
    await flush()
    pending.resolve({ kind: 'ok', id: 'created-before-word' })
    await flush()
    expect((shown(el, 'tasks-create-title') as HTMLInputElement).value).toBe('Still editing')
    expect(shown(el, 'tasks-create-due-date')).toBe(date)
    expect(date.value).toBe('明天')
    if (ime) {
      date.blur()
      date.dispatchEvent(new Event('compositionend', { bubbles: true }))
      date.dispatchEvent(new Event('input', { bubbles: true }))
      await flush()
    }
    await submit(el)
    expect(h.createTask).toHaveBeenCalledOnce()
    date.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
    expect(date.value).toBe('2031-03-04')
    expect((shown(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(false)
  })

  it('keeps a changed child error draft and its popup when the preceding valid create finishes', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
    const pending = deferred<{ kind: 'ok'; id: string }>()
    h.createTask.mockReturnValueOnce(pending.promise)
    const el = await mountReady()
    await fillTitle(el, 'Keep current title')
    await setControl(el, 'tasks-create-due-date', '2031-03-04')
    await setControl(el, 'tasks-create-due-time', '09:30')
    await submit(el)
    expect(h.createTask).toHaveBeenCalledTimes(1)
    await setControl(el, 'tasks-create-due-date', '2031-02-30')
    const date = shown(el, 'tasks-create-due-date') as HTMLInputElement
    date.click()
    await flush()
    expect(date.getAttribute('aria-invalid')).toBe('true')
    expect(el.querySelector('[data-ms-date-popup]')).not.toBeNull()

    pending.resolve({ kind: 'ok', id: 'created-before-invalid-draft' })
    await flush()
    expect((shown(el, 'tasks-create-title') as HTMLInputElement).value).toBe('Keep current title')
    expect((shown(el, 'tasks-create-due-date') as HTMLInputElement).value).toBe('2031-02-30')
    expect((shown(el, 'tasks-create-due-time') as HTMLInputElement).value).toBe('09:30')
    expect((shown(el, 'tasks-create-due-date') as HTMLInputElement).getAttribute('aria-invalid')).toBe('true')
    expect(el.querySelector('[data-ms-date-popup]')).not.toBeNull()
    expect(h.createTask).toHaveBeenCalledTimes(1)
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App as VueApp } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'

/**
 * M2 frontend — `/tasks/:id` detail surface (backend PR #6062, `GET /api/tasks/:id`).
 *
 * Mounted through a REAL router (same idiom as `tasks-view-transitions.spec.ts`), not a mocked
 * `useRoute()` stub: the id-change / stale-response guards below need Vue to reuse the SAME
 * `TasksView.vue` instance across a route change, which a static params object cannot simulate.
 * `getTask`/`completeTask`/`reopenTask`/`listTasks`/`createTask` and `notifyTasksChanged` are the
 * only things mocked — everything else (router, component) is real.
 */

const h_ = vi.hoisted(() => ({
  isZh: { value: true },
  loadTasksContext: vi.fn(),
  getTask: vi.fn(),
  listTaskActivity: vi.fn(),
  listTasks: vi.fn(),
  createTask: vi.fn(),
  completeTask: vi.fn(),
  reopenTask: vi.fn(),
  notifyTasksChanged: vi.fn(),
  // M3: every detail mount now also reads comments and resolves the viewer's own id. This file's
  // own M2 assertions do not exercise either — that surface lives in tasks-detail-m3.spec.ts —
  // so both are stubbed to harmless defaults purely so a detail mount does not throw.
  listComments: vi.fn(),
  getCurrentUserId: vi.fn(),
  // M4 FE-4: every detail entry also reads the viewer's lists, and the editor / lists section can
  // send their writes. None is exercised here (tasks-detail-m4.spec.ts covers them) — stubbed so a
  // detail mount does not throw.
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
}))

vi.mock('../src/tasks/tasksContext', () => ({
  loadTasksContext: h_.loadTasksContext,
}))

vi.mock('../src/tasks/tasksApi', () => ({
  getTask: h_.getTask,
  // Package 1b: the detail page reads the names on the task; a bare stub answers undefined,
  // which the page reads as "no names" and leaves the ids as they are.
  getTaskPeople: vi.fn(),
  getParentCandidates: vi.fn(),
  listTasks: h_.listTasks,
  createTask: h_.createTask,
  completeTask: h_.completeTask,
  reopenTask: h_.reopenTask,
  listComments: h_.listComments,
  listAllTaskLists: h_.listAllTaskLists,
  patchTask: h_.patchTask,
  addTaskToList: h_.addTaskToList,
  removeTaskFromList: h_.removeTaskFromList,
  resolveViewerTimeZone: h_.resolveViewerTimeZone,
  listTaskLists: h_.listTaskLists,
  createTaskList: h_.createTaskList,
  listUserGroups: h_.listUserGroups,
  listUserGroupItems: h_.listUserGroupItems,
}))

vi.mock('../src/tasks/taskActivityApi', () => ({
  listTaskActivity: h_.listTaskActivity,
}))

vi.mock('../src/tasks/tasksBadgeBus', () => ({
  notifyTasksChanged: h_.notifyTasksChanged,
}))

// M3: `useAuth().getCurrentUserId()` is called once a detail route is entered (own-comment /
// leave-button gating, covered in tasks-detail-m3.spec.ts). Defaults to an unresolved id here —
// this file mounts a REAL router, so `useRouter` needs no mock (unlike tasks-view.spec.ts /
// tasks-list-view.spec.ts, which stub `vue-router` entirely).
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ getCurrentUserId: h_.getCurrentUserId }),
}))

// M4 FE-0: TasksView reads `useLocale()` for every string it renders (`tasks/labels.ts`). jsdom
// reports `navigator.language` as en-US, so pin the Chinese table here — the same mock shape
// tasks-badge.spec.ts uses — and every copy assertion in this file stays exactly as written.
vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref('zh-CN'),
    isZh: h_.isZh,
    setLocale: vi.fn(),
  }),
}))

import TasksView from '../src/views/tasks/TasksView.vue'
import { formatDueDisplay, formatViewerInstant } from '../src/tasks/tasksDateDisplay'

interface TaskDetailFixture {
  id: string
  title: string
  status: 'open' | 'done'
  completionMode: 'all' | 'any'
  createdBy: string
  dueAt: string | null
  dueDate: string | null
  dueTime: string | null
  timeZone: string | null
  assignees: { userId: string; completedAt: string | null }[]
  canComplete: boolean
  canReopen: boolean
  // Editor fields: present only where a cell needs the detail editor on screen.
  version?: number
  description?: string | null
  startDate?: string | null
  startTime?: string | null
  remindAt?: string | null
}

function taskDetail(over: Partial<TaskDetailFixture> = {}): TaskDetailFixture {
  return {
    id: 't1',
    title: 'Task One',
    status: 'open',
    completionMode: 'all',
    createdBy: 'u1',
    dueAt: null,
    dueDate: null,
    dueTime: null,
    timeZone: null,
    assignees: [],
    canComplete: true,
    canReopen: true,
    ...over,
  }
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolveFn!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolveFn = res
  })
  return { promise, resolve: resolveFn }
}

let app: VueApp<Element> | null = null
let container: HTMLDivElement | null = null
let router: Router | null = null

async function flush(cycles = 6): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

async function mountAt(path: string): Promise<HTMLElement> {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/tasks', component: TasksView },
      { path: '/tasks/:id', component: TasksView },
    ],
  })
  const RootShell = defineComponent({
    name: 'RootShell',
    render: () => h(RouterView),
  })
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp(RootShell)
  app.use(router)
  app.mount(container)
  await router.push(path)
  await router.isReady()
  await flush()
  return container
}

function shown(el: HTMLElement, testid: string): HTMLElement | null {
  return el.querySelector(`[data-testid="${testid}"]`)
}

let viewerTimeZoneSpy: ReturnType<typeof pinViewerTimeZone> | undefined

function pinViewerTimeZone(timeZone: string) {
  const DateTimeFormat = Intl.DateTimeFormat
  const spy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation((locale, options) => (
    new DateTimeFormat(locale, { timeZone, ...options })
  ))
  viewerTimeZoneSpy = spy
  return spy
}

beforeEach(() => {
  h_.isZh.value = true
  window.localStorage.removeItem('auth_token')
  h_.loadTasksContext.mockReset().mockResolvedValue({ state: 'ready', orgId: 'org1' })
  h_.getTask.mockReset().mockResolvedValue({ kind: 'ok', task: taskDetail() })
  h_.listTaskActivity.mockReset().mockResolvedValue({ kind: 'ok', items: [], nextCursor: null })
  h_.listTasks.mockReset().mockResolvedValue({ kind: 'ok', items: [] })
  h_.createTask.mockReset()
  h_.completeTask.mockReset()
  h_.reopenTask.mockReset()
  h_.notifyTasksChanged.mockReset()
  h_.listComments.mockReset().mockResolvedValue({ kind: 'ok', items: [] })
  h_.getCurrentUserId.mockReset().mockResolvedValue(null)
  h_.listAllTaskLists.mockReset().mockResolvedValue({ kind: 'ok', items: [], total: 0 })
  h_.patchTask.mockReset()
  h_.addTaskToList.mockReset()
  h_.removeTaskFromList.mockReset()
  h_.resolveViewerTimeZone.mockReset().mockReturnValue('UTC')
  h_.listTaskLists.mockReset().mockResolvedValue({ kind: 'ok', items: [], total: 0 })
  h_.createTaskList.mockReset()
  h_.listUserGroups.mockReset().mockResolvedValue({
    kind: 'ok',
    items: [{ id: null, scope: 'user', name: '默认分组', position: 0, isDefault: true }],
    total: 1,
  })
  h_.listUserGroupItems.mockReset().mockResolvedValue({ kind: 'ok', items: [], total: 0 })
})

afterEach(() => {
  viewerTimeZoneSpy?.mockRestore()
  viewerTimeZoneSpy = undefined
  app?.unmount()
  container?.remove()
  app = null
  container = null
  router = null
  window.localStorage.removeItem('auth_token')
})

describe('TasksView detail — render states', () => {
  it('shows the loading state before getTask resolves, then the detail on resolution', async () => {
    const pending = deferred<{ kind: 'ok'; task: TaskDetailFixture }>()
    h_.getTask.mockReturnValue(pending.promise)

    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-loading')).toBeTruthy()
    expect(shown(el, 'tasks-detail')).toBeNull()

    pending.resolve({ kind: 'ok', task: taskDetail() })
    await flush()

    expect(shown(el, 'tasks-detail-loading')).toBeNull()
    expect(shown(el, 'tasks-detail')).toBeTruthy()
  })

  it('renders title, status, completion mode and each assignee completedAt state for the ok result', async () => {
    h_.getTask.mockResolvedValue({
      kind: 'ok',
      task: taskDetail({
        title: 'Ship the release',
        status: 'done',
        completionMode: 'any',
        assignees: [
          { userId: 'u1', completedAt: '2026-09-20T10:00:00Z' },
          { userId: 'u2', completedAt: null },
        ],
      }),
    })
    const el = await mountAt('/tasks/t1')

    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Ship the release')
    expect(shown(el, 'tasks-detail-status')?.textContent).toBe('已完成')
    expect(shown(el, 'tasks-detail-completion-mode')?.textContent).toBe('任一负责人完成')

    const assigneeRows = el.querySelectorAll('[data-testid="tasks-detail-assignee"]')
    expect(assigneeRows).toHaveLength(2)
    expect(assigneeRows[0].textContent).toContain('u1')
    // P3-3: viewer-local, not the raw ISO instant the wire sends.
    expect(assigneeRows[0].textContent).toContain(`已完成于 ${formatViewerInstant('2026-09-20T10:00:00Z')}`)
    expect(assigneeRows[0].textContent).not.toContain('2026-09-20T10:00:00Z')
    expect(assigneeRows[1].textContent).toContain('u2')
    expect(assigneeRows[1].textContent).toContain('未完成')
  })

  it('renders not-found and error as DISTINCT states (different testid, different text)', async () => {
    h_.getTask.mockResolvedValue({ kind: 'not_found' })
    const notFoundEl = await mountAt('/tasks/missing')
    const notFoundNode = shown(notFoundEl, 'tasks-detail-not-found')
    expect(notFoundNode).toBeTruthy()
    expect(shown(notFoundEl, 'tasks-detail-error')).toBeNull()

    app?.unmount()
    container?.remove()

    h_.getTask.mockResolvedValue({ kind: 'error', status: 500 })
    const errorEl = await mountAt('/tasks/broken')
    const errorNode = shown(errorEl, 'tasks-detail-error')
    expect(errorNode).toBeTruthy()
    expect(shown(errorEl, 'tasks-detail-not-found')).toBeNull()

    expect(errorNode?.textContent).not.toBe(notFoundNode?.textContent)
  })

  it('renders forbidden distinctly from both not-found and error', async () => {
    h_.getTask.mockResolvedValue({ kind: 'forbidden' })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-forbidden')).toBeTruthy()
    expect(shown(el, 'tasks-detail-not-found')).toBeNull()
    expect(shown(el, 'tasks-detail-error')).toBeNull()
  })

  it('has a back link to /tasks (real router-rendered <a href>, not just a truthy attribute)', async () => {
    const el = await mountAt('/tasks/t1')
    const link = shown(el, 'tasks-detail-back-link')
    expect(link?.tagName).toBe('A')
    expect(link?.getAttribute('href')).toBe('/tasks')
  })
})

describe('TasksView detail — complete/reopen buttons are STATUS-gated, not just role-gated', () => {
  it('shows complete only when status is open AND canComplete is true', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'open', canComplete: true }) })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-complete-button')).toBeTruthy()
  })

  it('hides complete when status is DONE even though canComplete is true (role alone is not enough)', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'done', canComplete: true, canReopen: false }) })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-complete-button')).toBeNull()
  })

  it('hides complete when canComplete is false even though status is open', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'open', canComplete: false }) })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-complete-button')).toBeNull()
  })

  it('shows reopen only when status is done AND canReopen is true', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'done', canReopen: true }) })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-reopen-button')).toBeTruthy()
  })

  it('hides reopen when status is OPEN even though canReopen is true', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'open', canReopen: true, canComplete: false }) })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-reopen-button')).toBeNull()
  })

  it('hides reopen when canReopen is false even though status is done', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'done', canReopen: false }) })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-reopen-button')).toBeNull()
  })
})

describe('TasksView detail — due display (all-day vs timed)', () => {
  it('shows the stored all-day date when the detail body includes a derived dueAt', async () => {
    pinViewerTimeZone('Asia/Tokyo')
    h_.getTask.mockResolvedValue({
      kind: 'ok',
      task: taskDetail({
        dueAt: '2031-03-15T15:59:59.999Z',
        dueDate: '2031-03-15',
        dueTime: null,
        timeZone: 'Asia/Shanghai',
      }),
    })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-due')?.textContent).toBe('2031-03-15（Asia/Shanghai）')
  })

  it('shows dueAt viewer-local (not the raw ISO instant) for a TIMED task, even when dueDate/dueTime are also present (P3-3)', async () => {
    h_.getTask.mockResolvedValue({
      kind: 'ok',
      task: taskDetail({
        dueAt: '2026-10-01T09:00:00Z',
        dueDate: '2026-09-30',
        dueTime: '08:00:00',
        timeZone: 'Asia/Shanghai',
      }),
    })
    const el = await mountAt('/tasks/t1')
    const due = shown(el, 'tasks-detail-due')
    expect(due?.textContent).toBe(formatViewerInstant('2026-10-01T09:00:00Z'))
    expect(due?.textContent).not.toBe('2026-10-01T09:00:00Z')
    expect(due?.textContent).not.toContain('2026-09-30')
  })

  it('shows dueDate + timeZone for an ALL-DAY task with no dueTime (dueAt null)', async () => {
    h_.getTask.mockResolvedValue({
      kind: 'ok',
      task: taskDetail({ dueAt: null, dueDate: '2026-10-05', dueTime: null, timeZone: 'Asia/Shanghai' }),
    })
    const el = await mountAt('/tasks/t1')
    const due = shown(el, 'tasks-detail-due')
    expect(due?.textContent).toBe('2026-10-05（Asia/Shanghai）')
  })

  // P3-3: `dueTime` used to be silently dropped whenever `dueAt` was null, even though the backend
  // sent it alongside `dueDate` — the viewer had no way to see WHEN on the due date the task was
  // actually due, only which day.
  it('shows dueDate + dueTime + timeZone for an ALL-DAY task that also carries a dueTime (dueAt null)', async () => {
    h_.getTask.mockResolvedValue({
      kind: 'ok',
      task: taskDetail({ dueAt: null, dueDate: '2026-10-05', dueTime: '08:30:00', timeZone: 'Asia/Shanghai' }),
    })
    const el = await mountAt('/tasks/t1')
    const due = shown(el, 'tasks-detail-due')
    expect(due?.textContent).toBe('2026-10-05 08:30（Asia/Shanghai）')
  })

  it('shows a "no due date" placeholder when both dueAt and dueDate are null', async () => {
    h_.getTask.mockResolvedValue({
      kind: 'ok',
      task: taskDetail({ dueAt: null, dueDate: null, dueTime: null, timeZone: null }),
    })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-due')?.textContent).toBe('无截止日期')
  })
})

// Explicit or spy-pinned time zones keep fixed-instant formatting independent of the host's zone.
describe('tasksDateDisplay — viewer-local formatting for a fixed instant under a fixed TZ (P3-3)', () => {
  it('formats an absolute instant zh-CN medium/short, 24h, for an explicit timeZone', () => {
    expect(formatViewerInstant('2026-10-01T09:30:00Z', 'Asia/Shanghai')).toBe('2026年10月1日 17:30')
    expect(formatViewerInstant('2026-10-01T09:30:00Z', 'America/New_York')).toBe('2026年10月1日 05:30')
  })

  it('formats timed tasks from dueAt in the viewer zone even when stored date and time are present', () => {
    pinViewerTimeZone('America/New_York')
    expect(
      formatDueDisplay({ dueAt: '2026-10-01T09:30:00Z', dueDate: '2026-09-30', dueTime: '08:00:00', timeZone: null }),
    ).toBe('2026年10月1日 05:30')
  })

  it.each([
    ['Asia/Tokyo', null, 'Asia/Shanghai', '2031-03-15（Asia/Shanghai）'],
    ['America/New_York', null, 'Asia/Shanghai', '2031-03-15（Asia/Shanghai）'],
    ['Asia/Tokyo', null, null, '2031-03-15'],
    ['America/New_York', null, null, '2031-03-15'],
    ['Asia/Tokyo', '', 'Asia/Shanghai', '2031-03-15（Asia/Shanghai）'],
    ['America/New_York', '', 'Asia/Shanghai', '2031-03-15（Asia/Shanghai）'],
  ] as const)('keeps the stored all-day date for viewer %s, dueTime %j and task zone %j', (viewerZone, dueTime, timeZone, expected) => {
    const formatter = pinViewerTimeZone(viewerZone)
    expect(formatDueDisplay({
      dueAt: '2031-03-15T15:59:59.999Z',
      dueDate: '2031-03-15',
      dueTime,
      timeZone,
    })).toBe(expected)
    expect(formatter).not.toHaveBeenCalled()
  })

  it('formatDueDisplay joins dueDate + dueTime (HH:MM) + timeZone for an ALL-DAY task with a time (dueAt null)', () => {
    expect(
      formatDueDisplay({ dueAt: null, dueDate: '2026-10-05', dueTime: '08:30:00', timeZone: 'Asia/Shanghai' }),
    ).toBe('2026-10-05 08:30（Asia/Shanghai）')
  })

  it('formatDueDisplay shows just dueDate + timeZone when dueTime is absent', () => {
    expect(
      formatDueDisplay({ dueAt: null, dueDate: '2026-10-05', dueTime: null, timeZone: 'Asia/Shanghai' }),
    ).toBe('2026-10-05（Asia/Shanghai）')
  })

  it('formatDueDisplay falls back to the placeholder when nothing is set', () => {
    expect(formatDueDisplay({ dueAt: null, dueDate: null, dueTime: null, timeZone: null })).toBe('无截止日期')
  })
})

describe('TasksView detail — completing for everyone', () => {
  const assignees = ['u1', 'u2'].map((userId) => ({ userId, completedAt: null }))
  const shared = taskDetail({ completionMode: 'any', version: 7, assignees })

  beforeEach(() => {
    h_.getCurrentUserId.mockResolvedValue('u1')
    h_.getTask.mockResolvedValue({ kind: 'ok', task: shared })
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: true })
  })

  it('asks before completing for everyone and returns focus on cancel', async () => {
    const el = await mountAt('/tasks/t1')
    const open = shown(el, 'tasks-detail-complete-button')!
    expect(open.textContent).toBe('完成整项')
    open.focus()
    open.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    await flush()
    const yes = shown(el, 'tasks-detail-complete-confirm-yes')!
    expect(document.activeElement).toBe(yes)
    expect(yes.textContent).toBe('确认完成')
    expect(yes.getAttribute('aria-describedby')).toBe('tasks-detail-complete-prompt')
    expect(document.getElementById('tasks-detail-complete-prompt')?.textContent).toBe('这会完成所有负责人的部分。确认完成吗？')
    expect(h_.completeTask).not.toHaveBeenCalled()
    yes.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }))
    const held = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
    yes.dispatchEvent(held)
    expect(held.defaultPrevented).toBe(true)
    await flush()
    expect(h_.completeTask).not.toHaveBeenCalled()
    shown(el, 'tasks-detail-complete-confirm-cancel')!.click()
    await flush()
    expect(shown(el, 'tasks-detail-complete-confirm')).toBeNull()
    expect(document.activeElement).toBe(shown(el, 'tasks-detail-complete-button'))
    expect(h_.completeTask).not.toHaveBeenCalled()
  })

  it('confirms once with the displayed version and mode and keeps the 409 warning', async () => {
    const el = await mountAt('/tasks/t1')
    h_.completeTask.mockResolvedValueOnce({ kind: 'error', status: 409 })
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: { ...shared, version: 8 } })
    shown(el, 'tasks-detail-complete-button')!.click()
    await flush()
    expect(h_.completeTask).not.toHaveBeenCalled()
    const yes = shown(el, 'tasks-detail-complete-confirm-yes')!
    yes.click()
    yes.click()
    await flush()
    expect(h_.completeTask.mock.calls).toEqual([['t1', {
      pending: { version: 7, completionMode: 'any' }, wholeTaskConfirmed: true, assertSession: expect.any(Function),
    }]])
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(shown(el, 'tasks-action-error')?.textContent?.trim()).toBe('任务刚刚有变化，这次没有执行完成操作。请核对最新内容')
    expect(shown(el, 'tasks-detail-complete-confirm')).toBeNull()
    expect(shown(el, 'tasks-detail-complete-button')?.textContent).toBe('完成整项')
  })

  it('drops the confirmation when navigating to another shared task', async () => {
    const el = await mountAt('/tasks/t1')
    shown(el, 'tasks-detail-complete-button')!.click()
    await flush()
    expect(shown(el, 'tasks-detail-complete-confirm')).toBeTruthy()
    h_.getTask.mockResolvedValue({ kind: 'ok', task: { ...shared, id: 't2' } })
    await router!.push('/tasks/t2')
    await flush()
    expect(shown(el, 'tasks-detail-complete-confirm')).toBeNull()
    expect(shown(el, 'tasks-detail-complete-button')?.textContent).toBe('完成整项')
    expect(h_.completeTask).not.toHaveBeenCalled()
  })

  const everyone = { ...shared, canReopen: true }
  const both = [['open', 'complete', h_.completeTask], ['done', 'reopen', h_.reopenTask]] as const

  it('asks before reopening for everyone, and sends only after the answer', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: { ...everyone, status: 'done' } })
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    const el = await mountAt('/tasks/t1')
    const open = shown(el, 'tasks-detail-reopen-button')!
    expect(open.textContent).toBe('重启整项')
    open.click()
    await flush()
    expect(document.getElementById('tasks-detail-reopen-prompt')?.textContent).toBe('这会重启所有负责人的部分。确认重启吗？')
    expect(document.activeElement).toBe(shown(el, 'tasks-detail-reopen-confirm-yes'))
    shown(el, 'tasks-detail-reopen-confirm-cancel')!.click()
    await flush()
    expect(document.activeElement).toBe(shown(el, 'tasks-detail-reopen-button'))
    expect(h_.reopenTask).not.toHaveBeenCalled()
    shown(el, 'tasks-detail-reopen-button')!.click()
    await flush()
    shown(el, 'tasks-detail-reopen-confirm-yes')!.click()
    await flush()
    expect(h_.reopenTask.mock.calls).toEqual([['t1', 'self', undefined, true]])
  })

  it.each(both)('asks when the server says an %s task grew, then %s sends the answer once', async (status, action, send) => {
    const mine = { ...everyone, status, assignees: assignees.slice(0, 1) }
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: mine }).mockResolvedValue({ kind: 'ok', task: { ...everyone, status } })
    send.mockResolvedValueOnce({ kind: 'error', status: 409, unconfirmed: true }).mockResolvedValue({ kind: 'ok', done: true })
    const el = await mountAt('/tasks/t1')
    shown(el, `tasks-detail-${action}-button`)!.focus()
    shown(el, `tasks-detail-${action}-button`)!.click()
    await flush()
    expect(send).toHaveBeenCalledTimes(1)
    expect(send.mock.calls[0]).toContainEqual(action === 'complete' ? expect.objectContaining({ wholeTaskConfirmed: false }) : false)
    expect(shown(el, 'tasks-action-error')).toBeNull()
    // The page opened this question itself, so a second Enter must not answer yes.
    expect(document.activeElement).toBe(shown(el, `tasks-detail-${action}-confirm-cancel`))
    shown(el, `tasks-detail-${action}-confirm-yes`)!.click()
    await flush()
    expect(send).toHaveBeenCalledTimes(2)
    expect(send.mock.calls[1]).toContainEqual(action === 'complete' ? expect.objectContaining({ wholeTaskConfirmed: true }) : true)
  })

  it.each(both)('says an %s task changed when %s no longer applies after the refusal', async (status, action, send) => {
    const mine = { ...everyone, status, assignees: assignees.slice(0, 1) }
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: mine })
      .mockResolvedValue({ kind: 'ok', task: { ...everyone, status: status === 'open' ? 'done' : 'open' } })
    send.mockResolvedValueOnce({ kind: 'error', status: 409, unconfirmed: true })
    const el = await mountAt('/tasks/t1')
    shown(el, `tasks-detail-${action}-button`)!.click()
    await flush()
    expect(shown(el, 'tasks-action-error')?.textContent?.trim()).toBe(
      action === 'complete' ? '任务刚刚有变化，这次没有执行完成操作。请核对最新内容' : '任务刚刚有变化，这次没有重启。请核对最新内容')
    expect(el.querySelector('.tasks-view__complete-confirm')).toBeNull()
    expect(send).toHaveBeenCalledTimes(1)
  })

  it('asks nothing after the viewer has left the task it was refused for', async () => {
    const answer = deferred<unknown>()
    h_.getTask.mockResolvedValue({ kind: 'ok', task: { ...everyone, assignees: assignees.slice(0, 1) } })
    h_.completeTask.mockReturnValueOnce(answer.promise)
    const el = await mountAt('/tasks/t1')
    shown(el, 'tasks-detail-complete-button')!.click()
    await flush()
    h_.getTask.mockResolvedValue({ kind: 'ok', task: { ...everyone, id: 't2' } })
    await router!.push('/tasks/t2')
    await flush()
    answer.resolve({ kind: 'error', status: 409, unconfirmed: true })
    await flush()
    expect(shown(el, 'tasks-detail-complete-confirm')).toBeNull()
    expect(shown(el, 'tasks-action-error')).toBeNull()
  })

  it.each(['left', 'failed'])('asks nothing when the reread after a refusal is late or fails (%s)', async (end) => {
    const reread = deferred<unknown>()
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: { ...everyone, assignees: assignees.slice(0, 1) } })
      .mockReturnValueOnce(reread.promise).mockResolvedValue({ kind: 'ok', task: { ...everyone, id: 't2' } })
    h_.completeTask.mockResolvedValueOnce({ kind: 'error', status: 409, unconfirmed: true })
    const el = await mountAt('/tasks/t1')
    shown(el, 'tasks-detail-complete-button')!.click()
    await flush()
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    if (end === 'left') await router!.push('/tasks/t2')
    await flush()
    reread.resolve(end === 'left' ? { kind: 'ok', task: everyone } : { kind: 'error', status: 503 })
    await flush()
    expect(shown(el, 'tasks-detail-complete-confirm')).toBeNull()
    if (end === 'left') expect(shown(el, 'tasks-action-error')).toBeNull()
    else expect(shown(el, 'tasks-action-error')?.textContent).toContain('这次没有执行完成操作')
  })

  it.each([['any', 0], ['any', 1], ['all', 2]] as const)('completes directly for %s with %i assignees', async (completionMode, count) => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ completionMode, assignees: assignees.slice(0, count) }) })
    const el = await mountAt('/tasks/t1')
    const open = shown(el, 'tasks-detail-complete-button')!
    expect(open.textContent).toBe('完成')
    open.click()
    await flush()
    expect(h_.completeTask.mock.calls).toEqual([['t1', { wholeTaskConfirmed: false }]])
    expect(shown(el, 'tasks-detail-complete-confirm')).toBeNull()
  })
})

describe('TasksView detail — complete/reopen actions', () => {
  it('a successful complete reloads the detail (getTask called again) and notifies the badge bus', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'open', canComplete: true }) })
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: true })
    const el = await mountAt('/tasks/t1')
    expect(h_.getTask).toHaveBeenCalledTimes(1)

    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'done', canReopen: true }) })
    ;(shown(el, 'tasks-detail-complete-button') as HTMLButtonElement).click()
    await flush()

    expect(h_.completeTask).toHaveBeenCalledWith('t1', { wholeTaskConfirmed: false })
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(shown(el, 'tasks-detail-status')?.textContent).toBe('已完成')
  })

  it('a successful reopen sends scope "self", reloads the detail, and notifies the badge bus', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'done', canReopen: true }) })
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    const el = await mountAt('/tasks/t1')

    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'open', canComplete: true }) })
    ;(shown(el, 'tasks-detail-reopen-button') as HTMLButtonElement).click()
    await flush()

    expect(h_.reopenTask).toHaveBeenCalledWith('t1', 'self', undefined, false)
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it.each([
    { from: 'open', first: 'complete', second: 'reopen' },
    { from: 'done', first: 'reopen', second: 'complete' },
  ] as const)('the second click of a double click on $first does not $second', async ({ from, first, second }) => {
    const both = { canComplete: true, canReopen: true, assignees: [{ userId: 'u1', completedAt: from === 'done' ? '2026-12-01T00:00:00Z' : null }] }
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: true })
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ ...both, completionMode: 'any', status: from }) })
    const el = await mountAt('/tasks/t1')
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ ...both, completionMode: 'any', status: from === 'open' ? 'done' : 'open' }) })
    const click = async (action: string, detail: number) => {
      const button = shown(el, `tasks-detail-${action}-button`) as HTMLButtonElement
      expect(button.disabled).toBe(false)
      button.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))
      await flush()
    }
    const sent = () => [h_.completeTask.mock.calls.length, h_.reopenTask.mock.calls.length]
    await click(first, 1)
    const once = sent()
    await click(second, 2)
    expect(sent()).toEqual(once)
    await click(second, 0)
    expect(sent()).toEqual([1, 1])
  })

  it('a forbidden action result shows tasks-action-error with the permission message and does NOT reload', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'open', canComplete: true }) })
    h_.completeTask.mockResolvedValue({ kind: 'forbidden' })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-complete-button') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-action-error')?.textContent).toBe('您没有权限修改此任务')
    expect(h_.getTask).toHaveBeenCalledTimes(1)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('a generic-error action result shows tasks-action-error with the generic message', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'open', canComplete: true }) })
    h_.completeTask.mockResolvedValue({ kind: 'error', status: 500 })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-complete-button') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-action-error')?.textContent).toBe('操作失败，请稍后重试')
  })

  it('an org_missing (422) action result replaces the detail with the org-guidance block', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'open', canComplete: true }) })
    h_.completeTask.mockResolvedValue({ kind: 'org_missing' })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-complete-button') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-view-org-missing')).toBeTruthy()
    expect(shown(el, 'tasks-detail')).toBeNull()
  })

  // P3-1: the complete-side negative paths above (forbidden / error / org_missing) were tested;
  // the reopen side of the SAME `applyActionOutcome` call sites (~:415/onDetailReopen) was not.
  it('a forbidden REOPEN result shows tasks-action-error with the permission message and does NOT reload', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'done', canReopen: true }) })
    h_.reopenTask.mockResolvedValue({ kind: 'forbidden' })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-reopen-button') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-action-error')?.textContent).toBe('您没有权限修改此任务')
    expect(h_.getTask).toHaveBeenCalledTimes(1)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('a generic-error REOPEN result shows tasks-action-error with the generic message', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'done', canReopen: true }) })
    h_.reopenTask.mockResolvedValue({ kind: 'error', status: 500 })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-reopen-button') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-action-error')?.textContent).toBe('操作失败，请稍后重试')
  })

  it('an org_missing (422) REOPEN result replaces the detail with the org-guidance block', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'done', canReopen: true }) })
    h_.reopenTask.mockResolvedValue({ kind: 'org_missing' })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-reopen-button') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-view-org-missing')).toBeTruthy()
    expect(shown(el, 'tasks-detail')).toBeNull()
  })
})

// P2-2: `actionErrorKind` is reset at the START of each detail action (complete, reopen) and in
// the id watch; a successful `applyActionOutcome('ok')` does NOT touch it. Each is its own guard;
// each gets its own test below. The M3 detail actions clear it at their own start as well — those
// clears are pinned in tasks-detail-m3.spec.ts.
describe('TasksView detail — actionError resets (P2-2)', () => {
  it('a failed complete, then a successful retry, clears the "操作失败" banner', async () => {
    h_.getTask.mockImplementation(async (id: string) =>
      ({ kind: 'ok', task: taskDetail({ id, status: 'open', canComplete: true }) }))
    h_.completeTask
      .mockResolvedValueOnce({ kind: 'error', status: 500 })
      .mockResolvedValueOnce({ kind: 'ok', done: true })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-complete-button') as HTMLButtonElement).click()
    await flush()
    expect(shown(el, 'tasks-action-error')?.textContent).toBe('操作失败，请稍后重试')

    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ id: 't1', status: 'done', canReopen: true }) })
    ;(shown(el, 'tasks-detail-complete-button') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-action-error')).toBeNull()
  })

  it('a failed reopen, then a successful retry, clears the "操作失败" banner', async () => {
    h_.getTask.mockImplementation(async (id: string) =>
      ({ kind: 'ok', task: taskDetail({ id, status: 'done', canReopen: true }) }))
    h_.reopenTask
      .mockResolvedValueOnce({ kind: 'error', status: 500 })
      .mockResolvedValueOnce({ kind: 'ok' })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-reopen-button') as HTMLButtonElement).click()
    await flush()
    expect(shown(el, 'tasks-action-error')?.textContent).toBe('操作失败，请稍后重试')

    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ id: 't1', status: 'open', canComplete: true }) })
    ;(shown(el, 'tasks-detail-reopen-button') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-action-error')).toBeNull()
  })

  it('a SETTLED 403 on t1, then navigating to t2, clears the permission banner (id-watch reset)', async () => {
    h_.getTask.mockImplementation(async (id: string) =>
      ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}`, status: 'open', canComplete: true }) }))
    h_.completeTask.mockResolvedValue({ kind: 'forbidden' })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-complete-button') as HTMLButtonElement).click()
    await flush()
    expect(shown(el, 'tasks-action-error')?.textContent).toBe('您没有权限修改此任务')

    await router!.push('/tasks/t2')
    await flush()

    expect(shown(el, 'tasks-action-error')).toBeNull()
  })
})

// P2-1 / P3-2: `onDetailComplete`/`onDetailReopen` check `taskId.value !== id` AFTER the await —
// BEFORE applying the result via `applyActionOutcome` (P3-2's fix: that check used to run only
// around the reload, so a stale result's banner/guidance still leaked onto wherever the viewer had
// since navigated). Each scenario below is a distinct way for that single guard to matter.
describe('TasksView detail — navigate-away while a complete/reopen request is pending (P2-1 / P3-2)', () => {
  it('completing t1 while navigating to t2: a late ok keeps t2 shown, notifies the badge, and the next click targets t2', async () => {
    const pendingComplete = deferred<{ kind: 'ok'; done: boolean }>()
    h_.getTask.mockImplementation(async (id: string) =>
      ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}`, status: 'open', canComplete: true }) }))
    h_.completeTask.mockReturnValueOnce(pendingComplete.promise).mockResolvedValue({ kind: 'ok', done: true })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-complete-button') as HTMLButtonElement).click()
    await flush()
    await router!.push('/tasks/t2')
    await flush()
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')

    pendingComplete.resolve({ kind: 'ok', done: true })
    await flush()

    // Still t2 — a mutant that drops the pre-`applyActionOutcome` id check would reload id 't1'
    // here (the ONLY thing that could paint 'Title-t1' back over the screen) and clobber this.
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')
    expect(el.textContent).not.toContain('Title-t1')
    // A late 'ok' still happened server-side — the shared badge bus must still hear about it once
    // (P3-2's fix keeps this call; it just skips the banner/reload).
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)

    ;(shown(el, 'tasks-detail-complete-button') as HTMLButtonElement | null)?.click()
    await flush()
    expect(h_.completeTask).toHaveBeenLastCalledWith('t2', { wholeTaskConfirmed: false })
  })

  it('reopening t1 while navigating to t2: a late ok keeps t2 shown, and the next click targets t2', async () => {
    const pendingReopen = deferred<{ kind: 'ok' }>()
    h_.getTask.mockImplementation(async (id: string) =>
      ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}`, status: 'done', canReopen: true }) }))
    h_.reopenTask.mockReturnValueOnce(pendingReopen.promise).mockResolvedValue({ kind: 'ok' })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-reopen-button') as HTMLButtonElement).click()
    await flush()
    await router!.push('/tasks/t2')
    await flush()
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')

    pendingReopen.resolve({ kind: 'ok' })
    await flush()

    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')
    expect(el.textContent).not.toContain('Title-t1')

    // Same as the complete case above: the mutation happened server-side, so the badge still
    // needs to hear about it even though nothing else about this outcome is applied.
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)

    ;(shown(el, 'tasks-detail-reopen-button') as HTMLButtonElement | null)?.click()
    await flush()
    expect(h_.reopenTask).toHaveBeenLastCalledWith('t2', 'self', undefined, false)
  })

  it.each([
    ['forbidden', { kind: 'forbidden' as const }],
    ['error', { kind: 'error' as const, status: 500 }],
    ['org_missing', { kind: 'org_missing' as const }],
  ])('a PENDING %s from t1 that settles AFTER navigating to t2 shows NO banner/guidance on t2', async (_label, result) => {
    const pendingComplete = deferred<typeof result>()
    h_.getTask.mockImplementation(async (id: string) =>
      ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}`, status: 'open', canComplete: true }) }))
    h_.completeTask.mockReturnValueOnce(pendingComplete.promise)
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-complete-button') as HTMLButtonElement).click()
    await flush()
    await router!.push('/tasks/t2')
    await flush()

    pendingComplete.resolve(result)
    await flush()

    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')
  })

  it('a PENDING error from a detail action that settles AFTER navigating BACK to the list shows NO banner on the list', async () => {
    const pendingComplete = deferred<{ kind: 'error'; status: number }>()
    h_.completeTask.mockReturnValueOnce(pendingComplete.promise)
    h_.listTasks.mockResolvedValue({
      kind: 'ok',
      items: [{ id: 't9', title: 'Row', status: 'open', completion_mode: 'all', created_by: 'u1', due_at: null }],
    })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-complete-button') as HTMLButtonElement).click()
    await flush()
    await router!.push('/tasks')
    await flush()

    pendingComplete.resolve({ kind: 'error', status: 500 })
    await flush()

    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(shown(el, 'tasks-list')).toBeTruthy()
  })
})

// NIT: a request in flight disables the SAME action's own button so a second click can't fire a
// second overlapping request.
describe('TasksView detail — action buttons disabled while a request is in flight (NIT)', () => {
  it('disables the complete button while completeTask is pending, and re-enables once it settles', async () => {
    const pendingComplete = deferred<{ kind: 'ok'; done: boolean }>()
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'open', canComplete: true }) })
    h_.completeTask.mockReturnValue(pendingComplete.promise)
    const el = await mountAt('/tasks/t1')

    const button = shown(el, 'tasks-detail-complete-button') as HTMLButtonElement
    expect(button.disabled).toBe(false)

    button.click()
    await flush()
    expect(button.disabled).toBe(true)

    // A second click while disabled must not fire a second request — asserted via call count
    // rather than relying on jsdom to suppress a programmatic `.click()` on a disabled control.
    button.click()
    await flush()
    expect(h_.completeTask).toHaveBeenCalledTimes(1)

    pendingComplete.resolve({ kind: 'ok', done: true })
    await flush()
    expect((shown(el, 'tasks-detail-complete-button') as HTMLButtonElement | null)?.disabled).toBe(false)
  })

  it('disables the reopen button while reopenTask is pending, and re-enables once it settles', async () => {
    const pendingReopen = deferred<{ kind: 'ok' }>()
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'done', canReopen: true }) })
    h_.reopenTask.mockReturnValue(pendingReopen.promise)
    const el = await mountAt('/tasks/t1')

    const button = shown(el, 'tasks-detail-reopen-button') as HTMLButtonElement
    expect(button.disabled).toBe(false)

    button.click()
    await flush()
    expect(button.disabled).toBe(true)

    button.click()
    await flush()
    expect(h_.reopenTask).toHaveBeenCalledTimes(1)

    pendingReopen.resolve({ kind: 'ok' })
    await flush()
    expect((shown(el, 'tasks-detail-reopen-button') as HTMLButtonElement | null)?.disabled).toBe(false)
  })
})

describe('TasksView detail — subtask actions across visits', () => {
  const row = { id: 'child', title: 'Pack', status: 'open', completionMode: 'any', depth: 1 } as const
  const child = { kind: 'ok', task: { ...taskDetail(row), parentId: 't1' } }
  const written = { kind: 'ok', done: true }
  const toggle = (el: HTMLElement) => shown(el, 'tasks-detail-child-toggle') as HTMLInputElement
  const complete = (el: HTMLElement) => shown(el, 'tasks-detail-complete-button') as HTMLButtonElement

  function signIn(sub: string, tenantId: string): void {
    const payload = Buffer.from(JSON.stringify({ sub, tenantId })).toString('base64url')
    localStorage.setItem('auth_token', `e30.${payload}.signature`)
  }

  beforeEach(() => {
    signIn('u1', 'org1')
    // Reuse the row id so a stale message or focus request has a target on the next visit.
    h_.getTask.mockImplementation(async (id: string) => ({
      kind: 'ok', task: { ...taskDetail({ id, title: id }), children: [row] },
    }))
    h_.completeTask.mockResolvedValue(written)
  })

  it('shares the parent lock from the first click and writes only once on a double click', async () => {
    const read = deferred<unknown>()
    const write = deferred<unknown>()
    const el = await mountAt('/tasks/t1')
    h_.getTask.mockReturnValueOnce(read.promise)
    h_.completeTask.mockReturnValueOnce(write.promise)
    toggle(el).click()
    toggle(el).click()
    await flush()
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(toggle(el).disabled).toBe(true)
    expect(complete(el).disabled).toBe(true)
    expect(h_.completeTask).not.toHaveBeenCalled()

    read.resolve(child)
    await flush()
    expect(toggle(el).disabled).toBe(true)
    expect(complete(el).disabled).toBe(true)
    write.resolve(written)
    await flush()
    expect(h_.completeTask).toHaveBeenCalledTimes(1)
    expect(toggle(el).disabled).toBe(false)
    expect(complete(el).disabled).toBe(false)
  })

  it.each([[2, 0], [0, 1]])('a second click with detail %s after the first has finished reopens %s times', async (detail, reopened) => {
    const done = { ...row, status: 'done' } as const
    const el = await mountAt('/tasks/t1')
    h_.getTask.mockResolvedValueOnce(child)
      .mockResolvedValueOnce({ kind: 'ok', task: { ...taskDetail(), children: [done] } })
      .mockResolvedValueOnce({ kind: 'ok', task: { ...child.task, status: 'done' } })
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    const click = (count: number) => toggle(el).dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: count }))
    click(detail === 0 ? 0 : 1)
    await flush()
    expect(toggle(el).checked).toBe(true)
    expect(toggle(el).disabled).toBe(false)
    expect(click(detail)).toBe(false)
    await flush()
    expect(h_.completeTask).toHaveBeenCalledTimes(1)
    expect(h_.reopenTask).toHaveBeenCalledTimes(reopened)
  })

  for (const phase of ['preflight', 'write', 'parent reload']) {
    it.each(['task change', 'A → B → A', 'silent account change', 'organization change', 'unmount'])(
      `ignores a late ${phase} after %s and notifies once per successful write`,
      async (change) => {
        const late = deferred<unknown>()
        const el = await mountAt('/tasks/t1')
        h_.getTask.mockReturnValueOnce(phase === 'preflight' ? late.promise : Promise.resolve(child))
        if (phase === 'write') h_.completeTask.mockReturnValueOnce(late.promise)
        if (phase === 'parent reload') h_.getTask.mockReturnValueOnce(late.promise)
        toggle(el).click()
        await flush()
        const reads = phase === 'parent reload' ? ['t1', 'child', 't1'] : ['t1', 'child']
        expect(h_.getTask.mock.calls.map(([id]) => id)).toEqual(reads)
        expect(h_.completeTask).toHaveBeenCalledTimes(phase === 'preflight' ? 0 : 1)

        if (change === 'unmount') {
          app!.unmount()
          app = null
        } else if (change === 'silent account change') {
          const assertSession = h_.getTask.mock.calls[1][1]
          expect(assertSession).not.toThrow()
          signIn('u2', 'org1')
          expect(assertSession).toThrow('TODO_SESSION_CHANGED')
          reads.push('t1')
        } else if (change === 'organization change') {
          signIn('u1', 'org2')
          window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
          reads.push('t1')
        } else {
          await router!.push('/tasks/t2')
          reads.push('t2')
          if (change === 'A → B → A') {
            await router!.push('/tasks/t1')
            reads.push('t1')
          }
        }
        await flush()
        late.resolve(phase === 'preflight' ? child : phase === 'write' ? written : { kind: 'error' })
        await flush()
        expect(h_.completeTask).toHaveBeenCalledTimes(phase === 'preflight' ? 0 : 1)
        expect(h_.reopenTask).not.toHaveBeenCalled()
        expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(phase === 'preflight' ? 0 : 1)
        expect(h_.getTask.mock.calls.map(([id]) => id)).toEqual(reads)
        if (change === 'unmount') return
        expect(shown(el, 'tasks-detail-title')?.textContent).toBe(change === 'task change' ? 't2' : 't1')
        expect(shown(el, 'tasks-detail-child-message')).toBeNull()
        expect(toggle(el).disabled).toBe(false)
        expect(document.activeElement).toBe(document.body)
      },
    )
  }

  it('a late refusal cannot show guidance or release a newer parent action', async () => {
    const first = deferred<unknown>()
    const next = deferred<unknown>()
    const el = await mountAt('/tasks/t1')
    h_.getTask.mockResolvedValueOnce(child)
    h_.completeTask.mockReturnValueOnce(first.promise).mockReturnValueOnce(next.promise)
    toggle(el).click()
    await flush()
    await router!.push('/tasks/t2')
    await flush()
    complete(el).click()
    await flush()
    expect(toggle(el).disabled).toBe(true)
    first.resolve({ kind: 'org_missing' })
    await flush()
    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
    expect(toggle(el).disabled).toBe(true)
    expect(complete(el).disabled).toBe(true)
    next.resolve(written)
    await flush()
    expect(toggle(el).disabled).toBe(false)
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it('drops the retry and its focus request when leaving a failed parent refresh', async () => {
    const retry = deferred<unknown>()
    const el = await mountAt('/tasks/t1')
    h_.getTask.mockResolvedValueOnce(child).mockResolvedValueOnce({ kind: 'error' }).mockReturnValueOnce(retry.promise)
    toggle(el).click()
    await flush()
    const button = shown(el, 'tasks-detail-child-retry') as HTMLButtonElement
    button.click()
    await flush()
    expect(button.disabled).toBe(true)
    await router!.push('/tasks/t2')
    await flush()
    expect(shown(el, 'tasks-detail-child-retry')).toBeNull()
    retry.resolve({ kind: 'error' })
    await flush()
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('t2')
    expect(shown(el, 'tasks-detail-child-refresh-error')).toBeNull()
    expect(document.activeElement).toBe(document.body)
    expect(h_.completeTask).toHaveBeenCalledTimes(1)
  })

  it.each(['confirm', 'message'])('clears a visible child %s on task and organization changes', async (state) => {
    const el = await mountAt('/tasks/t1')
    const target = `tasks-detail-child-${state}`
    for (const change of ['organization', 'task']) {
      h_.getTask.mockResolvedValueOnce(state === 'confirm'
        ? { kind: 'ok', task: { ...child.task, assignees: [{ userId: 'other', completedAt: null }] } }
        : { kind: 'forbidden' })
      toggle(el).click()
      await flush()
      expect(shown(el, target)).toBeTruthy()
      if (change === 'organization') {
        signIn('u1', 'org2')
        window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      } else {
        await router!.push('/tasks/t2')
      }
      await flush()
      expect(toggle(el).disabled).toBe(false)
      expect(shown(el, target)).toBeNull()
    }
    expect(h_.completeTask).not.toHaveBeenCalled()
  })
})

describe('TasksView detail — id change on the SAME component instance (real router)', () => {
  it('calls getTask again with the new id when navigating between two different /tasks/:id routes', async () => {
    h_.getTask.mockImplementation(async (id: string) => ({ kind: 'ok', task: taskDetail({ id, title: `Task ${id}` }) }))

    const el = await mountAt('/tasks/tsk_a')
    expect(el.textContent).toContain('Task tsk_a')
    expect(h_.getTask).toHaveBeenCalledTimes(1)

    await router!.push('/tasks/tsk_b')
    await flush()

    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(h_.getTask).toHaveBeenNthCalledWith(2, 'tsk_b')
    expect(el.textContent).toContain('Task tsk_b')
    expect(el.textContent).not.toContain('Task tsk_a')
  })

  it("keeps the NEWER id's detail when an OLDER id's getTask resolves LAST (stale-response guard)", async () => {
    const first = deferred<{ kind: 'ok'; task: TaskDetailFixture }>()
    const second = deferred<{ kind: 'ok'; task: TaskDetailFixture }>()
    h_.getTask.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const el = await mountAt('/tasks/tsk_a')
    expect(shown(el, 'tasks-detail-loading')).toBeTruthy()

    await router!.push('/tasks/tsk_b')
    await flush()
    expect(h_.getTask).toHaveBeenCalledTimes(2)

    // The NEWER (tsk_b) request resolves FIRST.
    second.resolve({ kind: 'ok', task: taskDetail({ id: 'tsk_b', title: 'B Task' }) })
    await flush()
    expect(el.textContent).toContain('B Task')

    // …then the OLDER (tsk_a), superseded request resolves LAST. The generation guard must
    // discard it — without the guard, this would stomp the already-rendered newer task.
    first.resolve({ kind: 'ok', task: taskDetail({ id: 'tsk_a', title: 'A Task' }) })
    await flush()

    expect(el.textContent).toContain('B Task')
    expect(el.textContent).not.toContain('A Task')
  })

  it("an older id's NOT_FOUND resolving after a newer id's OK does not clobber the shown task", async () => {
    const first = deferred<{ kind: 'not_found' }>()
    const second = deferred<{ kind: 'ok'; task: TaskDetailFixture }>()
    h_.getTask.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const el = await mountAt('/tasks/tsk_a')
    await router!.push('/tasks/tsk_b')
    await flush()

    second.resolve({ kind: 'ok', task: taskDetail({ id: 'tsk_b', title: 'B Task' }) })
    await flush()
    first.resolve({ kind: 'not_found' })
    await flush()

    expect(shown(el, 'tasks-detail-not-found')).toBeNull()
    expect(el.textContent).toContain('B Task')
  })
})

describe('TasksView list — row links to /tasks/:id (real router)', () => {
  it('renders each row title as a real <a href="/tasks/:id">, and following that href loads the detail', async () => {
    h_.listTasks.mockResolvedValue({
      kind: 'ok',
      items: [
        { id: 't1', title: 'Row One', status: 'open', completion_mode: 'all', created_by: 'u1', due_at: null },
      ],
    })
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ id: 't1', title: 'Row One' }) })

    const el = await mountAt('/tasks')
    const link = shown(el, 'tasks-list-item-link') as HTMLAnchorElement
    expect(link.tagName).toBe('A')
    expect(link.getAttribute('href')).toBe('/tasks/t1')
    expect(link.textContent).toBe('Row One')
    expect(h_.getTask).not.toHaveBeenCalled()

    // Drives the navigation through `router.push` (the same robust pattern the id-change tests
    // above use) rather than a synthetic DOM `click()`: a RouterLink's click handler kicks off a
    // navigation whose guard/resolve chain resolves across more microtask ticks than jsdom's
    // synthetic click + a bounded flush reliably observes, which is a jsdom/timing property, not
    // something this component controls. The `href` assertion above already proves the link's
    // TARGET is correct; following that exact target path here proves it actually loads the
    // right task, i.e. the same "click a row -> see its detail" behavior end to end.
    await router!.push(link.getAttribute('href') as string)
    await flush()

    expect(h_.getTask).toHaveBeenCalledWith('t1')
    expect(shown(el, 'tasks-detail')).toBeTruthy()
    expect(shown(el, 'tasks-list')).toBeNull()
  })

  // NIT: the row link interpolates the raw id into `:to`. An unencoded id containing "/" would
  // split across TWO path segments, which `/tasks/:id` (a single-segment param) does not match.
  it('encodeURIComponent-encodes the id in the row link, so an id containing "/" still round-trips', async () => {
    h_.listTasks.mockResolvedValue({
      kind: 'ok',
      items: [
        { id: 'a/b', title: 'Slash Row', status: 'open', completion_mode: 'all', created_by: 'u1', due_at: null },
      ],
    })
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ id: 'a/b', title: 'Slash Row' }) })

    const el = await mountAt('/tasks')
    const link = shown(el, 'tasks-list-item-link') as HTMLAnchorElement
    expect(link.getAttribute('href')).toBe('/tasks/a%2Fb')

    await router!.push(link.getAttribute('href') as string)
    await flush()

    expect(h_.getTask).toHaveBeenCalledWith('a/b')
    expect(shown(el, 'tasks-detail')).toBeTruthy()
  })
})

// A list row carries the task's completion mode but not the viewer's own assignee state, so on an
// "all" mode row an inline complete / reopen could succeed and change nothing. Such a row links to
// the task detail instead (where the buttons are gated); an "any" mode row keeps its buttons. The
// assigned view renders its rows on the grouping board, the other views as the flat list.
describe('TasksView list — an "all" mode row offers complete / reopen on the task detail', () => {
  const ROWS = [
    { id: 't1', title: 'All Open', status: 'open', completion_mode: 'all', created_by: 'u1', due_at: null },
    { id: 't2', title: 'All Done', status: 'done', completion_mode: 'all', created_by: 'u1', due_at: null },
    { id: 't3', title: 'Any Open', status: 'open', completion_mode: 'any', created_by: 'u1', due_at: null },
    { id: 't4', title: 'Any Done', status: 'done', completion_mode: 'any', created_by: 'u1', due_at: null },
  ]

  /** Per row, in order: the row's complete / reopen control as [test id, text, href]. */
  function rowActions(el: HTMLElement): Array<[string, string, string | null]> {
    return Array.from(el.querySelectorAll('[data-testid="tasks-list-item"]')).map((row) => {
      const action = row.querySelector<HTMLElement>(
        '[data-testid="tasks-row-detail-action"], [data-testid="tasks-complete-button"], [data-testid="tasks-reopen-button"]',
      ) as HTMLElement
      return [action.getAttribute('data-testid') ?? '', action.textContent?.trim() ?? '', action.getAttribute('href')]
    })
  }

  const EXPECTED: Array<[string, string, string | null]> = [
    ['tasks-row-detail-action', '在任务详情中完成', '/tasks/t1'],
    ['tasks-row-detail-action', '在任务详情中重启', '/tasks/t2'],
    ['tasks-complete-button', '完成', null],
    ['tasks-reopen-button', '重启', null],
  ]

  it('on the assigned view\'s board and on the flat list of another view alike', async () => {
    h_.listTasks.mockResolvedValue({ kind: 'ok', items: ROWS })
    const el = await mountAt('/tasks')
    expect(el.querySelector('[data-testid="tasks-list"][data-scope]')).toBeTruthy()
    expect(rowActions(el)).toEqual(EXPECTED)

    ;(shown(el, 'tasks-view-switch-following') as HTMLButtonElement).click()
    await flush()
    expect(el.querySelector('[data-testid="tasks-list"]')?.tagName).toBe('UL')
    expect(rowActions(el)).toEqual(EXPECTED)
  })

  it('following the row action opens that task\'s detail and sends nothing', async () => {
    h_.listTasks.mockResolvedValue({ kind: 'ok', items: ROWS })
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ id: 't1', title: 'All Open' }) })
    const el = await mountAt('/tasks')
    const link = shown(el, 'tasks-row-detail-action') as HTMLAnchorElement
    expect(link.tagName).toBe('A')

    // `router.push` on the link's own target, as the row-link cells above do (see there).
    await router!.push(link.getAttribute('href') as string)
    await flush()
    expect(h_.getTask).toHaveBeenCalledWith('t1')
    expect(shown(el, 'tasks-detail')).toBeTruthy()
    expect(h_.completeTask).not.toHaveBeenCalled()
    expect(h_.reopenTask).not.toHaveBeenCalled()
  })

  it('the inline buttons of an "any" mode row still complete and reopen in place', async () => {
    h_.listTasks.mockResolvedValue({ kind: 'ok', items: ROWS })
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: true })
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    const el = await mountAt('/tasks')
    ;(shown(el, 'tasks-complete-button') as HTMLButtonElement).click()
    await flush()
    expect(h_.completeTask).toHaveBeenCalledWith('t3', { wholeTaskConfirmed: false })
    ;(shown(el, 'tasks-reopen-button') as HTMLButtonElement).click()
    await flush()
    expect(h_.reopenTask).toHaveBeenCalledWith('t4', 'self', undefined, false)
    expect(h_.getTask).not.toHaveBeenCalled()
  })
})

// In "all assignees complete" mode the server answers 200 to a complete or a reopen (scope self)
// that changes nothing: a complete stamps only the caller's own assignee row, a self reopen clears
// only it. The detail page turns such a button off and says why, once the viewer's id is known;
// any mode, a task with no assignees, and an unknown viewer id keep the button as before. Each
// cell below sets an off case beside an on case, so each fails if the rule is taken out.
describe('TasksView detail — complete / reopen that would change nothing', () => {
  const OPEN_ALL_OTHERS = taskDetail({
    status: 'open',
    completionMode: 'all',
    createdBy: 'u1',
    assignees: [{ userId: 'u2', completedAt: null }],
    canComplete: true,
  })

  async function mountAsViewer(task: TaskDetailFixture, viewer: string | null): Promise<HTMLElement> {
    h_.getTask.mockResolvedValue({ kind: 'ok', task })
    h_.getCurrentUserId.mockResolvedValue(viewer)
    return mountAt('/tasks/t1')
  }

  function button(el: HTMLElement, testid: string): HTMLButtonElement {
    const found = shown(el, testid)
    expect(found, testid).toBeTruthy()
    return found as HTMLButtonElement
  }

  it('complete is off for a creator who is not an assignee, with the reason; on for an open assignee', async () => {
    const el = await mountAsViewer(OPEN_ALL_OTHERS, 'u1')
    const complete = button(el, 'tasks-detail-complete-button')
    expect(complete.disabled).toBe(true)
    expect(shown(el, 'tasks-detail-complete-reason')?.textContent).toBe('你不是此任务的负责人：「全部负责人完成」模式下由各负责人完成自己的部分')
    expect(complete.getAttribute('aria-describedby')).toBe('tasks-detail-complete-reason')
    complete.click()
    await flush()
    expect(h_.completeTask).not.toHaveBeenCalled()

    app?.unmount()
    container?.remove()
    const el2 = await mountAsViewer(OPEN_ALL_OTHERS, 'u2')
    const complete2 = button(el2, 'tasks-detail-complete-button')
    expect(complete2.disabled).toBe(false)
    expect(complete2.hasAttribute('aria-describedby')).toBe(false)
    expect(shown(el2, 'tasks-detail-complete-reason')).toBeNull()
  })

  it('complete is off for an assignee whose own part is done while others are open; on once it is not', async () => {
    const partDone = taskDetail({
      status: 'open',
      completionMode: 'all',
      assignees: [
        { userId: 'u1', completedAt: '2026-10-01T09:00:00Z' },
        { userId: 'u2', completedAt: null },
      ],
      canComplete: true,
    })
    const el = await mountAsViewer(partDone, 'u1')
    expect(button(el, 'tasks-detail-complete-button').disabled).toBe(true)
    expect(shown(el, 'tasks-detail-complete-reason')?.textContent).toBe('你已完成自己的部分，正在等待其他负责人完成')

    app?.unmount()
    container?.remove()
    const el2 = await mountAsViewer(partDone, 'u2')
    expect(button(el2, 'tasks-detail-complete-button').disabled).toBe(false)
    expect(shown(el2, 'tasks-detail-complete-reason')).toBeNull()
  })

  it('complete stays on in any mode and for a task with no assignees; off for the same viewer in all mode', async () => {
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: true })
    const el = await mountAsViewer(taskDetail({ ...OPEN_ALL_OTHERS, completionMode: 'any' }), 'u1')
    expect(button(el, 'tasks-detail-complete-button').disabled).toBe(false)
    expect(shown(el, 'tasks-detail-complete-reason')).toBeNull()
    // It is somebody else's part, so it asks first.
    button(el, 'tasks-detail-complete-button').click()
    await flush()
    expect(h_.completeTask).not.toHaveBeenCalled()
    button(el, 'tasks-detail-complete-confirm-yes').click()
    await flush()
    expect(h_.completeTask).toHaveBeenCalledWith('t1', { wholeTaskConfirmed: true })

    app?.unmount()
    container?.remove()
    const el2 = await mountAsViewer(taskDetail({ ...OPEN_ALL_OTHERS, assignees: [] }), 'u1')
    expect(button(el2, 'tasks-detail-complete-button').disabled).toBe(false)

    app?.unmount()
    container?.remove()
    const el3 = await mountAsViewer(OPEN_ALL_OTHERS, 'u1')
    expect(button(el3, 'tasks-detail-complete-button').disabled).toBe(true)
  })

  it('complete stays on for a non-assignee when every assignee row is already done (the task is then marked done); off while one is open', async () => {
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: true })
    const allRowsDone = taskDetail({
      ...OPEN_ALL_OTHERS,
      assignees: [
        { userId: 'u2', completedAt: '2026-10-01T09:00:00Z' },
        { userId: 'u3', completedAt: '2026-10-01T10:00:00Z' },
      ],
    })
    const el = await mountAsViewer(allRowsDone, 'u1')
    expect(button(el, 'tasks-detail-complete-button').disabled).toBe(false)
    expect(shown(el, 'tasks-detail-complete-reason')).toBeNull()
    button(el, 'tasks-detail-complete-button').click()
    await flush()
    expect(h_.completeTask).toHaveBeenCalledWith('t1', { wholeTaskConfirmed: false })

    app?.unmount()
    container?.remove()
    const el2 = await mountAsViewer(
      taskDetail({ ...allRowsDone, assignees: [{ userId: 'u2', completedAt: '2026-10-01T09:00:00Z' }, { userId: 'u3', completedAt: null }] }),
      'u1',
    )
    expect(button(el2, 'tasks-detail-complete-button').disabled).toBe(true)
  })

  it('an unknown viewer id (unresolved, or still resolving) keeps complete on; a known one turns it off', async () => {
    const el = await mountAsViewer(OPEN_ALL_OTHERS, null)
    expect(button(el, 'tasks-detail-complete-button').disabled).toBe(false)
    expect(shown(el, 'tasks-detail-complete-reason')).toBeNull()

    app?.unmount()
    container?.remove()
    const viewer = deferred<string | null>()
    h_.getTask.mockResolvedValue({ kind: 'ok', task: OPEN_ALL_OTHERS })
    h_.getCurrentUserId.mockReturnValue(viewer.promise)
    const el2 = await mountAt('/tasks/t1')
    expect(button(el2, 'tasks-detail-complete-button').disabled).toBe(false)
    viewer.resolve('u1')
    await flush()
    expect(button(el2, 'tasks-detail-complete-button').disabled).toBe(true)
    expect(shown(el2, 'tasks-detail-complete-reason')).toBeTruthy()
  })

  it('reopen (self) is off for a non-assignee when every assignee is done, with the reason; on for a done assignee', async () => {
    const doneAll = taskDetail({
      status: 'done',
      completionMode: 'all',
      createdBy: 'u1',
      assignees: [
        { userId: 'u2', completedAt: '2026-10-01T09:00:00Z' },
        { userId: 'u3', completedAt: '2026-10-01T10:00:00Z' },
      ],
      canReopen: true,
    })
    const el = await mountAsViewer(doneAll, 'u1')
    const reopen = button(el, 'tasks-detail-reopen-button')
    expect(reopen.disabled).toBe(true)
    expect(shown(el, 'tasks-detail-reopen-reason')?.textContent).toBe('你没有已完成的部分可以重启')
    expect(reopen.getAttribute('aria-describedby')).toBe('tasks-detail-reopen-reason')
    reopen.click()
    await flush()
    expect(h_.reopenTask).not.toHaveBeenCalled()

    app?.unmount()
    container?.remove()
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    const el2 = await mountAsViewer(doneAll, 'u2')
    const reopen2 = button(el2, 'tasks-detail-reopen-button')
    expect(reopen2.disabled).toBe(false)
    expect(shown(el2, 'tasks-detail-reopen-reason')).toBeNull()
    reopen2.click()
    await flush()
    expect(h_.reopenTask).toHaveBeenCalledWith('t1', 'self', undefined, false)
  })

  it('reopen (self) stays on for a non-assignee when a done task still has an open row (it does reopen), off when none', async () => {
    const carried = taskDetail({
      status: 'done',
      completionMode: 'all',
      assignees: [
        { userId: 'u2', completedAt: '2026-10-01T09:00:00Z' },
        { userId: 'u3', completedAt: null },
      ],
      canReopen: true,
    })
    const el = await mountAsViewer(carried, 'u1')
    expect(button(el, 'tasks-detail-reopen-button').disabled).toBe(false)
    expect(shown(el, 'tasks-detail-reopen-reason')).toBeNull()

    app?.unmount()
    container?.remove()
    const el2 = await mountAsViewer(
      taskDetail({ ...carried, assignees: [{ userId: 'u2', completedAt: '2026-10-01T09:00:00Z' }] }),
      'u1',
    )
    expect(button(el2, 'tasks-detail-reopen-button').disabled).toBe(true)
  })

  it('reopen stays on in any mode for a non-assignee; off for the same viewer in all mode', async () => {
    const doneAny = taskDetail({
      status: 'done',
      completionMode: 'any',
      assignees: [{ userId: 'u2', completedAt: '2026-10-01T09:00:00Z' }],
      canReopen: true,
    })
    const el = await mountAsViewer(doneAny, 'u1')
    expect(button(el, 'tasks-detail-reopen-button').disabled).toBe(false)

    app?.unmount()
    container?.remove()
    const el2 = await mountAsViewer(taskDetail({ ...doneAny, completionMode: 'all' }), 'u1')
    expect(button(el2, 'tasks-detail-reopen-button').disabled).toBe(true)
  })
})

// A done "all" mode task: the server reopens every assignee's part on scope `all`, for every
// caller it lets reopen (the detail's `canReopen`), while the plain reopen button sends scope
// `self`. The page offers the second action when there is an assignee other than the viewer.
describe('TasksView detail — reopen for every assignee (scope all)', () => {
  const DONE_ALL = taskDetail({
    status: 'done',
    completionMode: 'all',
    createdBy: 'u1',
    assignees: [
      { userId: 'u2', completedAt: '2026-10-01T09:00:00Z' },
      { userId: 'u3', completedAt: '2026-10-01T10:00:00Z' },
    ],
    canReopen: true,
  })

  async function mountAsViewer(task: TaskDetailFixture, viewer: string | null): Promise<HTMLElement> {
    h_.getTask.mockResolvedValue({ kind: 'ok', task })
    h_.getCurrentUserId.mockResolvedValue(viewer)
    return mountAt('/tasks/t1')
  }

  async function remount(task: TaskDetailFixture, viewer: string | null): Promise<HTMLElement> {
    app?.unmount()
    container?.remove()
    return mountAsViewer(task, viewer)
  }

  /** 重启全部 asks first: opens its confirmation, then confirms. */
  async function reopenAllConfirmed(el: HTMLElement): Promise<void> {
    ;(shown(el, 'tasks-detail-reopen-all-button') as HTMLButtonElement).click()
    await flush()
    ;(shown(el, 'tasks-detail-reopen-all-confirm-yes') as HTMLButtonElement).click()
    await flush()
  }

  it('a creator who is not an assignee can reopen the task for everyone: scope all, then the detail reloads', async () => {
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    const el = await mountAsViewer(DONE_ALL, 'u1')
    expect((shown(el, 'tasks-detail-reopen-button') as HTMLButtonElement).disabled).toBe(true)
    const all = shown(el, 'tasks-detail-reopen-all-button') as HTMLButtonElement
    expect(all.textContent).toBe('重启全部')
    expect(all.disabled).toBe(false)

    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ ...DONE_ALL, status: 'open' }) })
    await reopenAllConfirmed(el)
    expect(h_.reopenTask).toHaveBeenCalledTimes(1)
    expect(h_.reopenTask).toHaveBeenCalledWith('t1', 'all', undefined, true)
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(shown(el, 'tasks-detail-status')?.textContent).toBe('进行中')
  })

  it('an assignee the server lets reopen is offered it too, and the plain reopen still sends scope self', async () => {
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    const el = await mountAsViewer(DONE_ALL, 'u2')
    expect(shown(el, 'tasks-detail-reopen-all-button')).toBeTruthy()
    ;(shown(el, 'tasks-detail-reopen-button') as HTMLButtonElement).click()
    await flush()
    expect(h_.reopenTask).toHaveBeenLastCalledWith('t1', 'self', undefined, false)
  })

  it('not offered without canReopen, in any mode, on an open task, with no assignees, or when the viewer is the only assignee', async () => {
    const offered = await mountAsViewer(DONE_ALL, 'u1')
    expect(shown(offered, 'tasks-detail-reopen-all-button')).toBeTruthy()

    let el = await remount(taskDetail({ ...DONE_ALL, canReopen: false }), 'u1')
    expect(shown(el, 'tasks-detail-reopen-all-button')).toBeNull()
    el = await remount(taskDetail({ ...DONE_ALL, completionMode: 'any' }), 'u1')
    expect(shown(el, 'tasks-detail-reopen-all-button')).toBeNull()
    el = await remount(taskDetail({ ...DONE_ALL, status: 'open', canComplete: true }), 'u1')
    expect(shown(el, 'tasks-detail-reopen-all-button')).toBeNull()
    el = await remount(taskDetail({ ...DONE_ALL, assignees: [] }), 'u1')
    expect(shown(el, 'tasks-detail-reopen-all-button')).toBeNull()
    el = await remount(taskDetail({ ...DONE_ALL, assignees: [{ userId: 'u1', completedAt: '2026-10-01T09:00:00Z' }] }), 'u1')
    expect(shown(el, 'tasks-detail-reopen-all-button')).toBeNull()
  })

  it('with the viewer id unknown it is offered for any assignee, and the plain reopen stays on', async () => {
    const el = await mountAsViewer(DONE_ALL, null)
    expect(shown(el, 'tasks-detail-reopen-all-button')).toBeTruthy()
    expect((shown(el, 'tasks-detail-reopen-button') as HTMLButtonElement).disabled).toBe(false)
  })

  it('one detail action at a time: both reopen buttons are off while one is in flight', async () => {
    const pending = deferred<unknown>()
    h_.reopenTask.mockReturnValue(pending.promise)
    const el = await mountAsViewer(DONE_ALL, 'u2')
    await reopenAllConfirmed(el)
    expect((shown(el, 'tasks-detail-reopen-all-confirm-yes') as HTMLButtonElement).disabled).toBe(true)
    expect((shown(el, 'tasks-detail-reopen-all-confirm-cancel') as HTMLButtonElement).disabled).toBe(true)
    expect((shown(el, 'tasks-detail-reopen-button') as HTMLButtonElement).disabled).toBe(true)
    ;(shown(el, 'tasks-detail-reopen-all-confirm-yes') as HTMLButtonElement).click()
    await flush()
    expect(h_.reopenTask).toHaveBeenCalledTimes(1)
    pending.resolve({ kind: 'ok' })
    await flush()
  })

  it('a failed reopen for everyone shows the action banner, does not reload and leaves the confirmation open', async () => {
    h_.reopenTask.mockResolvedValue({ kind: 'forbidden' })
    const el = await mountAsViewer(DONE_ALL, 'u1')
    await reopenAllConfirmed(el)
    expect(shown(el, 'tasks-action-error')?.textContent).toBe('您没有权限修改此任务')
    expect(h_.getTask).toHaveBeenCalledTimes(1)
    expect(shown(el, 'tasks-detail-reopen-all-confirm')).toBeTruthy()
  })

  it.each([
    ['reopen-all-button', 'reopen-all-confirm-yes', true], ['delete', 'delete-confirm-yes', true],
    ['reopen-all-button', 'reopen-all-confirm-yes', false], ['delete', 'delete-confirm-yes', false],
  ])('%s: a reread takes the question back only if the task changed (%s, changed %s)', async (open, yes, changed) => {
    const child = { id: 't2', title: 'Child', status: 'open' as const, completionMode: 'all' as const, dueAt: null, canComplete: true }
    const task = { ...DONE_ALL, children: [child] }
    const el = await mountAsViewer(task, 'u1')
    ;(shown(el, `tasks-detail-${open}`) as HTMLButtonElement).click()
    await flush()
    expect(shown(el, `tasks-detail-${yes}`)).toBeTruthy()
    const reads = h_.getTask.mock.calls.length
    const base = taskDetail(task)
    h_.getTask.mockResolvedValue({ kind: 'ok', task: changed
      ? { ...base, assignees: [...base.assignees, { userId: 'u9', completedAt: null }] } : base })
    ;(shown(el, 'tasks-detail-child-toggle') as HTMLInputElement).click()
    await flush(30)
    expect(h_.getTask.mock.calls.length).toBeGreaterThan(reads)
    expect(!!shown(el, `tasks-detail-${yes}`)).toBe(!changed)
    expect(shown(el, `tasks-detail-${open}`) !== null).toBe(changed)
  })

  it('重启全部 asks first: the click alone sends nothing, and cancelling sends nothing and brings the button back', async () => {
    const el = await mountAsViewer(DONE_ALL, 'u1')
    ;(shown(el, 'tasks-detail-reopen-all-button') as HTMLButtonElement).click()
    await flush()
    expect(h_.reopenTask).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-detail-reopen-all-button')).toBeNull()
    expect(shown(el, 'tasks-detail-reopen-all-prompt')?.textContent).toBe('确认重启全部负责人的部分？已完成的负责人需要重新完成。')
    const yes = shown(el, 'tasks-detail-reopen-all-confirm-yes') as HTMLButtonElement
    expect(yes.textContent).toBe('确认重启全部')
    expect(yes.getAttribute('aria-describedby')).toBe('tasks-detail-reopen-all-prompt')
    expect(document.activeElement).toBe(yes)

    ;(shown(el, 'tasks-detail-reopen-all-confirm-cancel') as HTMLButtonElement).click()
    await flush()
    expect(h_.reopenTask).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-detail-reopen-all-confirm')).toBeNull()
    expect(document.activeElement).toBe(shown(el, 'tasks-detail-reopen-all-button'))
    expect(h_.getTask).toHaveBeenCalledTimes(1)
  })

  it('reopen all blocks held Enter and accepts a fresh press', async () => {
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    const el = await mountAsViewer(DONE_ALL, 'u1')
    const open = shown(el, 'tasks-detail-reopen-all-button')!
    open.focus()
    // jsdom leaves the native button click to the test.
    const enter = (button: HTMLElement, repeat: boolean) => {
      const key = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })
      if (button.dispatchEvent(key)) button.click()
      return key.defaultPrevented
    }
    expect(enter(open, false)).toBe(false)
    await flush()
    const yes = shown(el, 'tasks-detail-reopen-all-confirm-yes')!
    expect(document.activeElement).toBe(yes)
    expect(enter(yes, true)).toBe(true)
    expect(h_.reopenTask).not.toHaveBeenCalled()
    yes.dispatchEvent(new KeyboardEvent('keyup', { key: 'Enter', bubbles: true }))
    expect(enter(yes, false)).toBe(false)
    await flush()
    expect(h_.reopenTask.mock.calls).toEqual([['t1', 'all', undefined, true]])
  })

  it('an open confirmation does not outlive its task: another task\'s detail starts from the button', async () => {
    const el = await mountAsViewer(DONE_ALL, 'u1')
    ;(shown(el, 'tasks-detail-reopen-all-button') as HTMLButtonElement).click()
    await flush()
    expect(shown(el, 'tasks-detail-reopen-all-confirm')).toBeTruthy()

    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ ...DONE_ALL, id: 't2' }) })
    await router!.push('/tasks/t2')
    await flush()
    expect(h_.getTask).toHaveBeenLastCalledWith('t2')
    expect(shown(el, 'tasks-detail-reopen-all-confirm')).toBeNull()
    expect(shown(el, 'tasks-detail-reopen-all-button')).toBeTruthy()
    expect(h_.reopenTask).not.toHaveBeenCalled()
  })

  it.each([3, 4])('an editor save closes reopen all and starts activity afresh (read v%s)', async (version) => {
    const editable = taskDetail({
      ...DONE_ALL,
      version: 3,
      description: null,
      startDate: null,
      startTime: null,
      remindAt: null,
    })
    h_.patchTask.mockResolvedValue({ kind: 'ok', id: 't1', version: 4 })
    const el = await mountAsViewer(editable, 'u1')
    const created = { eventType: 'created', occurredAt: '2026-12-18T00:00:00Z', actorName: '备料员' }
    h_.listTaskActivity.mockResolvedValueOnce({ kind: 'ok', items: [created], nextCursor: null })
    const activity = shown(el, 'tasks-detail-activity-toggle')!
    activity.click()
    await flush()
    expect(shown(el, 'tasks-detail-activity-event')).toBeTruthy()
    ;(shown(el, 'tasks-detail-reopen-all-button') as HTMLButtonElement).click()
    await flush()
    expect(shown(el, 'tasks-detail-reopen-all-confirm')).toBeTruthy()

    const title = shown(el, 'tasks-detail-editor-title') as HTMLInputElement
    title.value = 'Task One renamed'
    title.dispatchEvent(new Event('input'))
    await flush()
    if (version === 4) h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: { ...editable, title: title.value, version } })
    ;(shown(el, 'tasks-detail-editor-submit') as HTMLButtonElement).click()
    await flush()
    expect(h_.patchTask).toHaveBeenCalledTimes(1)
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe(version === 4 ? 'Task One renamed' : editable.title)
    const toggle = shown(el, 'tasks-detail-activity-toggle')
    expect(toggle).toBeTruthy()
    expect(toggle).not.toBe(activity)
    expect(toggle?.getAttribute('aria-expanded')).toBe('false')
    expect(shown(el, 'tasks-detail-activity-event')).toBeNull()
    expect(shown(el, 'tasks-detail-reopen-all-confirm')).toBeNull()
    expect(shown(el, 'tasks-detail-reopen-all-button')).toBeTruthy()
    expect(h_.reopenTask).not.toHaveBeenCalled()
  })
})


describe('TasksView detail — on-demand activity (C6)', () => {
  const created = { eventType: 'created' as const, occurredAt: '2026-12-18T00:00:00.123456Z', actorName: '备料员' }
  const commented = { eventType: 'commented' as const, occurredAt: '2026-12-18T00:00:00.123455Z', actorName: null }

  function toggle(el: HTMLElement): HTMLButtonElement {
    return shown(el, 'tasks-detail-activity-toggle') as HTMLButtonElement
  }

  function rows(el: HTMLElement): NodeListOf<HTMLElement> {
    return el.querySelectorAll('[data-testid="tasks-detail-activity-event"]')
  }

  it('loads on first expansion with accessible state, shows empty, clears on collapse and reloads on reopen', async () => {
    const pending = deferred<unknown>()
    h_.listTaskActivity.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')
    expect(h_.listTaskActivity).not.toHaveBeenCalled()
    expect(toggle(el).getAttribute('aria-expanded')).toBe('false')
    expect(toggle(el).getAttribute('aria-controls')).toBe('tasks-detail-activity-panel')

    toggle(el).click()
    await flush()
    expect(toggle(el).getAttribute('aria-expanded')).toBe('true')
    expect(shown(el, 'tasks-detail-activity-loading')?.getAttribute('role')).toBe('status')
    expect(shown(el, 'tasks-detail-activity-panel')?.getAttribute('aria-busy')).toBe('true')
    expect(h_.listTaskActivity).toHaveBeenCalledWith('t1', { limit: 20 })

    pending.resolve({ kind: 'ok', items: [], nextCursor: null })
    await flush()
    expect(shown(el, 'tasks-detail-activity-empty')).toBeTruthy()
    expect(shown(el, 'tasks-detail-activity-panel')?.getAttribute('aria-busy')).toBe('false')

    toggle(el).click()
    await flush()
    expect(shown(el, 'tasks-detail-activity-panel')).toBeNull()
    toggle(el).click()
    await flush()
    expect(h_.listTaskActivity).toHaveBeenCalledTimes(2)
    expect(shown(el, 'tasks-detail-activity-empty')).toBeTruthy()
  })

  it('offers first-page error retry and renders safe actor, type and timestamp content', async () => {
    h_.listTaskActivity.mockResolvedValueOnce({ kind: 'error', status: 500 })
      .mockResolvedValueOnce({ kind: 'ok', items: [created], nextCursor: null })
    const el = await mountAt('/tasks/t1')
    toggle(el).click()
    await flush()
    expect(shown(el, 'tasks-detail-activity-error')?.getAttribute('role')).toBe('alert')

    ;(shown(el, 'tasks-detail-activity-retry') as HTMLButtonElement).click()
    await flush()
    expect(rows(el)).toHaveLength(1)
    expect(shown(el, 'tasks-detail-activity-event-actor')?.textContent).toBe('备料员')
    expect(shown(el, 'tasks-detail-activity-event-type')?.textContent).toBe('创建了任务')
    expect(shown(el, 'tasks-detail-activity-event-time')?.getAttribute('datetime')).toBe(created.occurredAt)
    expect(shown(el, 'tasks-detail-activity-more')).toBeNull()
  })

  it('keeps loaded rows on transient next-page failure and retries the same cursor', async () => {
    const second = deferred<unknown>()
    h_.listTaskActivity.mockResolvedValueOnce({ kind: 'ok', items: [created], nextCursor: 'cursor-1' })
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce({ kind: 'ok', items: [commented], nextCursor: null })
    const el = await mountAt('/tasks/t1')
    toggle(el).click()
    await flush()
    const more = shown(el, 'tasks-detail-activity-more') as HTMLButtonElement
    more.click()
    await flush()
    expect(more.disabled).toBe(true)
    expect(h_.listTaskActivity).toHaveBeenNthCalledWith(2, 't1', { limit: 20, cursor: 'cursor-1' })

    second.resolve({ kind: 'error', status: 0 })
    await flush()
    expect(rows(el)).toHaveLength(1)
    expect(shown(el, 'tasks-detail-activity-more-error')).toBeTruthy()
    expect((shown(el, 'tasks-detail-activity-more') as HTMLButtonElement).disabled).toBe(false)

    ;(shown(el, 'tasks-detail-activity-more') as HTMLButtonElement).click()
    await flush()
    expect(h_.listTaskActivity).toHaveBeenNthCalledWith(3, 't1', { limit: 20, cursor: 'cursor-1' })
    expect(rows(el)).toHaveLength(2)
    expect(shown(el, 'tasks-detail-activity-more-error')).toBeNull()
    expect(shown(el, 'tasks-detail-activity-more')).toBeNull()
    expect(el.querySelectorAll('[data-testid="tasks-detail-activity-event-actor"]')[1].textContent).toBe('未知成员')
  })

  it('clears already loaded rows on next-page denial', async () => {
    h_.listTaskActivity.mockResolvedValueOnce({ kind: 'ok', items: [created], nextCursor: 'cursor-1' })
      .mockResolvedValueOnce({ kind: 'denied' })
    const el = await mountAt('/tasks/t1')
    toggle(el).click()
    await flush()
    ;(shown(el, 'tasks-detail-activity-more') as HTMLButtonElement).click()
    await flush()
    expect(shown(el, 'tasks-detail-activity-denied')).toBeTruthy()
    expect(rows(el)).toHaveLength(0)
    expect(shown(el, 'tasks-detail-activity-more')).toBeNull()
  })

  it('ignores a response from a collapsed panel and from the previous task id', async () => {
    const first = deferred<unknown>()
    h_.getTask.mockImplementation(async (id: string) => ({ kind: 'ok', task: taskDetail({ id }) }))
    h_.listTaskActivity.mockReturnValueOnce(first.promise)
    const el = await mountAt('/tasks/t1')
    toggle(el).click()
    await flush()

    toggle(el).click()
    await flush()
    first.resolve({ kind: 'ok', items: [created], nextCursor: null })
    await flush()
    expect(shown(el, 'tasks-detail-activity-panel')).toBeNull()

    const second = deferred<unknown>()
    h_.listTaskActivity.mockReturnValueOnce(second.promise)
    toggle(el).click()
    await flush()
    await router!.push('/tasks/t2')
    await flush()
    second.resolve({ kind: 'ok', items: [created], nextCursor: null })
    await flush()
    expect(toggle(el).getAttribute('aria-expanded')).toBe('false')
    expect(rows(el)).toHaveLength(0)

    h_.listTaskActivity.mockResolvedValueOnce({ kind: 'ok', items: [commented], nextCursor: null })
    toggle(el).click()
    await flush()
    expect(h_.listTaskActivity).toHaveBeenLastCalledWith('t2', { limit: 20 })
    expect(rows(el)).toHaveLength(1)
    expect(shown(el, 'tasks-detail-activity-event-type')?.textContent).toBe('发表了评论')
  })

  it('clears on organization/session change and ignores late responses after unmount', async () => {
    const token = (orgId: string) => {
      const payload = Buffer.from(JSON.stringify({ sub: 'viewer', userId: 'viewer', tenantId: orgId })).toString('base64url')
      return `e30.${payload}.signature`
    }
    window.localStorage.setItem('auth_token', token('org1'))
    const pending = deferred<unknown>()
    h_.listTaskActivity.mockResolvedValueOnce({ kind: 'ok', items: [created], nextCursor: null })
      .mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    toggle(el).click()
    await flush()
    expect(rows(el)).toHaveLength(1)

    window.localStorage.setItem('auth_token', token('org2'))
    window.dispatchEvent(new Event('storage'))
    await flush()
    expect(toggle(el).getAttribute('aria-expanded')).toBe('false')
    expect(rows(el)).toHaveLength(0)

    toggle(el).click()
    await flush()
    app?.unmount()
    pending.resolve({ kind: 'ok', items: [created], nextCursor: null })
    await flush()
    expect(h_.listTaskActivity).toHaveBeenCalledTimes(2)
  })

  it('uses the local English activity translations', async () => {
    h_.isZh.value = false
    const el = await mountAt('/tasks/t1')
    expect(toggle(el).textContent).toBe('View task activity')
    toggle(el).click()
    await flush()
    expect(shown(el, 'tasks-detail-activity-empty')?.textContent).toBe('No task activity yet.')
  })
})

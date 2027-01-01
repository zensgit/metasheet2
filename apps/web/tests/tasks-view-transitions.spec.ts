import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App as VueApp } from 'vue'
import { createMemoryHistory, createRouter, isNavigationFailure, NavigationFailureType, RouterView, type Router } from 'vue-router'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'

/**
 * P2-2 — two TasksView.vue guards that `tasks-view.spec.ts` / `tasks-list-view.spec.ts` cannot
 * exercise because both mock `vue-router` with a plain, non-reactive `{ params }` object:
 *
 *   1. The `watch(taskId, ...)` — navigating between `/tasks` and `/tasks/:id` (either direction,
 *      including detail -> a DIFFERENT detail id) on the SAME component instance must (re)load the
 *      right data source (list vs. detail). This needs a REAL router: Vue only reuses one component
 *      instance across a route change when the matched record's `component` is the same reference,
 *      which a static params object can never simulate. M2's own detail-generation guard (the
 *      analogous stale-response race, scoped to `getTask`) is covered in `tasks-detail-view.spec.ts`
 *      instead, alongside the rest of the detail surface.
 *   2. The list-generation guard (`listGeneration`) — switching views while a previous view's
 *      request is still pending, then resolving the OLDER (superseded) request LAST, must not
 *      overwrite the newer view's already-rendered data.
 *   3. The list-page-token guard (`listPageToken`) — a list row's complete/reopen (or the create
 *      form) started while showing `/tasks`, then navigating to `/tasks/:id` BEFORE the response
 *      lands, must not paint a late forbidden/error/org_missing banner over the detail page now
 *      showing. Mirrors `tasks-detail-view.spec.ts`'s own "navigate-away while a complete/reopen
 *      request is pending" block, from the list side. The switch-list-view half of this same guard
 *      needs no real navigation and is covered in `tasks-list-view.spec.ts` instead.
 *
 * Mount pattern follows this repo's established real-router idiom (see
 * `approval-form-builder-route-leak.spec.ts` / `dataSourcesRouteRedirect.spec.ts`): a real
 * `createRouter`/`createMemoryHistory` with both `/tasks` and `/tasks/:id` pointed at the real
 * `TasksView.vue`, rendered through an actual `<router-view>` inside a tiny root shell.
 */

const h_ = vi.hoisted(() => ({
  loadTasksContext: vi.fn(),
  listTasks: vi.fn(),
  getTask: vi.fn(),
  deleteTask: vi.fn(),
  createTask: vi.fn(),
  completeTask: vi.fn(),
  reopenTask: vi.fn(),
  notifyTasksChanged: vi.fn(),
  // M3: every detail mount now also reads comments and resolves the viewer's own id. This file's
  // own P2-2 transition assertions do not exercise either — that surface lives in
  // tasks-detail-m3.spec.ts — so both are stubbed to harmless defaults purely so a detail mount
  // does not throw.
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
  listTasks: h_.listTasks,
  getTask: h_.getTask,
  deleteTask: h_.deleteTask,
  // Package 1b: the detail page reads the names on the task; a bare stub answers undefined,
  // which the page reads as "no names" and leaves the ids as they are.
  getTaskPeople: vi.fn(),
  getParentCandidates: vi.fn(),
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

vi.mock('../src/tasks/tasksBadgeBus', () => ({
  notifyTasksChanged: h_.notifyTasksChanged,
}))

// M3: `useAuth().getCurrentUserId()` is called once a detail route is entered. Defaults to an
// unresolved id here — this file mounts a REAL router, so `useRouter` needs no mock.
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ getCurrentUserId: h_.getCurrentUserId }),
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
import { TASK_SEARCH_DEBOUNCE_MS } from '../src/tasks/tasksSearch'
import { installTaskListReturn, rememberTaskListOrigin, takeTaskListState, taskListOrigin } from '../src/tasks/taskListReturn'
import { installTodoReturn, rememberTodoPosition } from '../src/todo/todoReturn'
import { notifyAuthPrincipalChange, TOKEN_KEYS } from '../src/composables/authPrincipal'
import { EXPLICIT_SESSION_ORG_KEY } from '../src/utils/explicitSessionOrg'

function taskItem(over: Partial<{ id: string; title: string; status: 'open' | 'done'; completion_mode: 'all' | 'any' }> = {}) {
  return {
    id: 't1',
    title: 'Task',
    status: 'open' as const,
    completion_mode: 'all' as const,
    created_by: 'u1',
    due_at: null,
    ...over,
  }
}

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

beforeEach(() => {
  h_.loadTasksContext.mockReset().mockResolvedValue({ state: 'ready', orgId: 'org1' })
  h_.listTasks.mockReset().mockResolvedValue({ kind: 'ok', items: [] })
  h_.getTask.mockReset().mockResolvedValue({ kind: 'not_found' })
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
  app?.unmount()
  container?.remove()
  app = null
  container = null
  router = null
  // The status switch remembers its choice in this browser's storage; no cell may leak one.
  window.localStorage.removeItem('metasheet.tasks.statusFilter')
})

describe('TasksView route-id watch — real router, SAME component instance (P2-2)', () => {
  it('loads the list when navigating from /tasks/:id back to /tasks without remounting', async () => {
    const el = await mountAt('/tasks/tsk_1')
    expect(el.querySelector('[data-testid="tasks-detail-not-found"]')).toBeTruthy()
    expect(h_.getTask).toHaveBeenCalledTimes(1)
    expect(h_.getTask).toHaveBeenCalledWith('tsk_1')
    expect(h_.listTasks).not.toHaveBeenCalled()

    h_.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem({ id: 't9', title: 'Reloaded' })] })
    await router!.push('/tasks')
    await flush()

    expect(h_.listTasks).toHaveBeenCalledTimes(1)
    expect(el.textContent).toContain('Reloaded')
    expect(el.querySelector('[data-testid="tasks-detail-not-found"]')).toBeNull()
  })

  it('reloads the detail (does NOT reload the list) when navigating between two DIFFERENT /tasks/:id detail routes', async () => {
    const el = await mountAt('/tasks/tsk_1')
    await router!.push('/tasks/tsk_2')
    await flush()

    expect(h_.listTasks).not.toHaveBeenCalled()
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(h_.getTask).toHaveBeenNthCalledWith(1, 'tsk_1')
    expect(h_.getTask).toHaveBeenNthCalledWith(2, 'tsk_2')
    expect(el.querySelector('[data-testid="tasks-detail-not-found"]')).toBeTruthy()
  })

  it('does NOT reload the list a second time when navigating /tasks -> /tasks/:id -> /tasks (only the id->none edge reloads)', async () => {
    const el = await mountAt('/tasks')
    expect(h_.listTasks).toHaveBeenCalledTimes(1) // initial onMounted load

    await router!.push('/tasks/tsk_1')
    await flush()
    expect(h_.listTasks).toHaveBeenCalledTimes(1) // list -> detail: no new read
    expect(h_.getTask).toHaveBeenCalledTimes(1) // list -> detail: exactly one detail read
    expect(el.querySelector('[data-testid="tasks-detail-not-found"]')).toBeTruthy()

    await router!.push('/tasks')
    await flush()
    expect(h_.listTasks).toHaveBeenCalledTimes(2) // detail -> list: exactly one more read
  })
})

describe('TasksView title search across a route change — SAME component instance', () => {
  function typeSearch(el: HTMLElement, text: string): void {
    const input = el.querySelector('[data-testid="tasks-search-input"]') as HTMLInputElement
    input.value = text
    input.dispatchEvent(new Event('input'))
  }

  it('text still waiting on the debounce reads nothing on the task page, and the list on the way back reads under it', async () => {
    const el = await mountAt('/tasks')
    expect(h_.listTasks).toHaveBeenCalledTimes(1)
    typeSearch(el, 'alpha')
    await flush()
    await router!.push('/tasks/tsk_1')
    await flush()
    await new Promise((resolve) => setTimeout(resolve, TASK_SEARCH_DEBOUNCE_MS + 20))
    await flush()
    expect(h_.listTasks).toHaveBeenCalledTimes(1)

    await router!.push('/tasks')
    await flush()
    expect(h_.listTasks).toHaveBeenCalledTimes(2)
    expect(h_.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open', 'alpha')
    expect((el.querySelector('[data-testid="tasks-search-input"]') as HTMLInputElement).value).toBe('alpha')
  })
})

describe('TasksView list-generation guard — out-of-order resolution (P2-2)', () => {
  it("keeps the NEWER view's data when an OLDER, superseded request resolves LAST", async () => {
    const first = deferred<{ kind: 'ok'; items: ReturnType<typeof taskItem>[] }>()
    const second = deferred<{ kind: 'ok'; items: ReturnType<typeof taskItem>[] }>()
    h_.listTasks.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const el = await mountAt('/tasks')
    // The initial (assigned-view) load is still pending.
    expect(el.querySelector('[data-testid="tasks-list-loading"]')).toBeTruthy()

    const followingButton = el.querySelector('[data-testid="tasks-view-switch-following"]') as HTMLButtonElement
    followingButton.click()
    await flush()
    expect(h_.listTasks).toHaveBeenCalledTimes(2)

    // Resolve the NEWER (following) request first…
    second.resolve({ kind: 'ok', items: [taskItem({ id: 'new', title: 'Following Item' })] })
    await flush()
    expect(el.textContent).toContain('Following Item')

    // …then the OLDER (assigned), superseded request resolves LAST. The generation guard must
    // discard it — without the guard, this would stomp the already-rendered newer data.
    first.resolve({ kind: 'ok', items: [taskItem({ id: 'old', title: 'Assigned Item' })] })
    await flush()

    expect(el.textContent).toContain('Following Item')
    expect(el.textContent).not.toContain('Assigned Item')
  })

  it('an older request resolving with an ERROR after a newer OK does not clobber the shown data', async () => {
    const first = deferred<{ kind: 'error'; status: number }>()
    const second = deferred<{ kind: 'ok'; items: ReturnType<typeof taskItem>[] }>()
    h_.listTasks.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)

    const el = await mountAt('/tasks')
    const followingButton = el.querySelector('[data-testid="tasks-view-switch-following"]') as HTMLButtonElement
    followingButton.click()
    await flush()

    second.resolve({ kind: 'ok', items: [taskItem({ id: 'new', title: 'Following Item' })] })
    await flush()
    first.resolve({ kind: 'error', status: 500 })
    await flush()

    expect(el.querySelector('[data-testid="tasks-list-error"]')).toBeNull()
    expect(el.textContent).toContain('Following Item')
  })
})

// P2-2 item 3 (see file header) — the list-page-token guard's navigate-to-detail half. Mirrors
// `tasks-detail-view.spec.ts`'s "navigate-away while a complete/reopen request is pending" block,
// from the list side: a row action started on `/tasks` must not paint its outcome over the
// `/tasks/:id` page the viewer navigated to before the response landed.
describe('TasksView list row action — navigate to /tasks/:id while pending (list-page-token guard)', () => {
  it('completing t1 on the list, then navigating to /tasks/t2 before it resolves: a late ok notifies the badge but does not reload the abandoned list', async () => {
    h_.listTasks.mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't1', status: 'open', completion_mode: 'any' })] })
    h_.getTask.mockImplementation(async (id: string) =>
      ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}` }) }))
    const pendingComplete = deferred<{ kind: 'ok'; done: boolean }>()
    h_.completeTask.mockReturnValue(pendingComplete.promise)
    const el = await mountAt('/tasks')

    ;(shown(el, 'tasks-complete-button') as HTMLButtonElement).click()
    await flush()
    await router!.push('/tasks/t2')
    await flush()
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')

    pendingComplete.resolve({ kind: 'ok', done: true })
    await flush()

    // Still t2, and only the ONE list read from mounting — a mutant that drops the page-token
    // check would call `loadList()` again here (the ONLY thing that could produce a second read).
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')
    expect(h_.listTasks).toHaveBeenCalledTimes(1)
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it('reopening t2 on the list, then navigating to /tasks/t1 before it resolves: a late ok notifies the badge but does not reload the abandoned list', async () => {
    h_.listTasks.mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't2', status: 'done', completion_mode: 'any' })] })
    h_.getTask.mockImplementation(async (id: string) =>
      ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}` }) }))
    const pendingReopen = deferred<{ kind: 'ok' }>()
    h_.reopenTask.mockReturnValue(pendingReopen.promise)
    const el = await mountAt('/tasks')

    ;(shown(el, 'tasks-reopen-button') as HTMLButtonElement).click()
    await flush()
    await router!.push('/tasks/t1')
    await flush()
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t1')

    pendingReopen.resolve({ kind: 'ok' })
    await flush()

    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t1')
    expect(h_.listTasks).toHaveBeenCalledTimes(1)
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['forbidden', { kind: 'forbidden' as const }],
    ['error', { kind: 'error' as const, status: 500 }],
    ['org_missing', { kind: 'org_missing' as const }],
  ])('a PENDING %s from a list COMPLETE that settles AFTER navigating to /tasks/t2 shows NO banner/guidance on t2', async (_label, result) => {
    h_.listTasks.mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't1', status: 'open', completion_mode: 'any' })] })
    h_.getTask.mockImplementation(async (id: string) =>
      ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}` }) }))
    const pendingComplete = deferred<typeof result>()
    h_.completeTask.mockReturnValueOnce(pendingComplete.promise)
    const el = await mountAt('/tasks')

    ;(shown(el, 'tasks-complete-button') as HTMLButtonElement).click()
    await flush()
    await router!.push('/tasks/t2')
    await flush()

    pendingComplete.resolve(result)
    await flush()

    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')
  })

  it.each([
    ['forbidden', { kind: 'forbidden' as const }],
    ['error', { kind: 'error' as const, status: 500 }],
    ['org_missing', { kind: 'org_missing' as const }],
  ])('a PENDING %s from a list REOPEN that settles AFTER navigating to /tasks/t2 shows NO banner/guidance on t2', async (_label, result) => {
    h_.listTasks.mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't2', status: 'done', completion_mode: 'any' })] })
    h_.getTask.mockImplementation(async (id: string) =>
      ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}` }) }))
    const pendingReopen = deferred<typeof result>()
    h_.reopenTask.mockReturnValueOnce(pendingReopen.promise)
    const el = await mountAt('/tasks')

    ;(shown(el, 'tasks-reopen-button') as HTMLButtonElement).click()
    await flush()
    await router!.push('/tasks/t2')
    await flush()

    pendingReopen.resolve(result)
    await flush()

    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')
  })
})

describe('TasksView list READ in flight when navigating to /tasks/:id', () => {
  it('a late org_missing from the list read does not show org guidance on the detail page', async () => {
    const pendingList = deferred<{ kind: 'org_missing' }>()
    h_.listTasks.mockReturnValueOnce(pendingList.promise)
    h_.getTask.mockImplementation(async (id: string) =>
      ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}` }) }))
    const el = await mountAt('/tasks')

    await router!.push('/tasks/t2')
    await flush()
    pendingList.resolve({ kind: 'org_missing' })
    await flush()

    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')
  })
})

// The notice a create shows while 已完成 hides the new task links to that task's page. Following the
// link changes the route on the same component instance, and the notice must not come back when
// the viewer returns to /tasks: by then the task may be completed and listed under 已完成.
describe('TasksView hidden-by-filter create notice — its link and a route change', () => {
  it('following the notice link opens the new task, and back on /tasks the notice is gone', async () => {
    window.localStorage.setItem('metasheet.tasks.statusFilter', 'done')
    h_.createTask.mockResolvedValueOnce({ kind: 'ok', id: 'n1' })
    h_.getTask.mockImplementation(async (id: string) =>
      ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}` }) }))
    const el = await mountAt('/tasks')
    expect(h_.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'done')

    const input = shown(el, 'tasks-create-title') as HTMLInputElement
    input.value = 'Fresh Task'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-create-form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
    expect(h_.createTask).toHaveBeenCalledTimes(1)
    expect(shown(el, 'tasks-create-hidden-notice')).not.toBeNull()

    const link = shown(el, 'tasks-create-hidden-open-task') as HTMLAnchorElement
    expect(link.tagName).toBe('A')
    expect(link.getAttribute('href')).toBe('/tasks/n1')
    link.click()
    // The link's navigation does not land within one flush in jsdom.
    for (let i = 0; i < 4; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0))
      await flush()
    }
    expect(router!.currentRoute.value.path).toBe('/tasks/n1')
    expect(h_.getTask).toHaveBeenCalledWith('n1')
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-n1')

    await router!.push('/tasks')
    await flush()
    expect(router!.currentRoute.value.path).toBe('/tasks')
    expect(h_.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'done')
    expect(shown(el, 'tasks-create-hidden-notice')).toBeNull()
  })
})

describe('TasksView return from a named task list', () => {
  let stopList: () => void
  let stopTodo: () => void

  async function mountNamed(path: string) {
    const stub = defineComponent({ render: () => null })
    router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: '/tasks', name: 'tasks', component: TasksView },
        { path: '/tasks/:id', name: 'task-detail', component: TasksView },
        { path: '/task-lists/:id', name: 'task-list-detail', component: stub },
        { path: '/todo', name: 'todo-center', component: stub },
      ],
    })
    stopTodo = installTodoReturn(router)
    stopList = installTaskListReturn(router)
    await router.push(path)
    container = document.createElement('div')
    document.body.appendChild(container)
    app = createApp({ render: () => h(RouterView) })
    app.use(router)
    app.mount(container)
    await flush()
    return router
  }

  afterEach(() => {
    stopList()
    stopTodo()
    for (const key of TOKEN_KEYS) localStorage.removeItem(key)
    localStorage.removeItem(EXPLICIT_SESSION_ORG_KEY)
  })

  async function openFromList(listId = 'tl_1') {
    const nav = await mountNamed('/task-lists/' + encodeURIComponent(listId))
    rememberTaskListOrigin('/tasks/t1', listId)
    await nav.push('/tasks/t1')
    await flush()
    return nav
  }

  function selectOrganization(tenantId: string): void {
    const exp = 4102444800
    const token = `h.${btoa(JSON.stringify({ sub: 'viewer', tenantId, exp }))}.s`
    localStorage.setItem(TOKEN_KEYS[0], token)
    localStorage.setItem(TOKEN_KEYS[1], token)
    localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({
      state: 'ready', token, actor: 'viewer', tenantId, exp, epoch: tenantId,
    }))
  }

  function expectBack(href = '/tasks', text = '返回任务列表'): void {
    const link = shown(container!, 'tasks-detail-back-link')
    expect(link?.getAttribute('href')).toBe(href)
    expect(link?.textContent).toContain(text)
  }

  it.each([
    ['tl_1', '/task-lists/tl_1'],
    ['a/b c', '/task-lists/a%2Fb%20c'],
  ])('links the clicked task back to list %s', async (id, href) => {
    await openFromList(id)
    expectBack(href, '返回清单')
    expect(taskListOrigin('/tasks/t1?other')).toBeNull()
    expect(taskListOrigin(undefined)).toBeNull()
  })

  it('drops the list on another task and does not restore it on browser Back', async () => {
    const nav = await openFromList()
    await nav.push('/tasks/t2')
    await flush()
    expectBack()
    expect(taskListOrigin('/tasks/t1')).toBeNull()
    nav.back()
    await vi.waitFor(() => expect(nav.currentRoute.value.path).toBe('/tasks/t1'))
    expectBack()
  })

  it('returns to /tasks on a direct load', async () => {
    await mountNamed('/tasks/t1')
    expectBack()
  })

  it('returns raw search, status and due order together once after completing a task in detail', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail() })
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: true })
    const nav = await mountNamed('/task-lists/tl_1')
    rememberTaskListOrigin('/tasks/t1', 'tl_1', 'due', '  Plan  ', 'done')
    await nav.push('/tasks/t1')
    await flush()
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'done' }) })
    shown(container!, 'tasks-detail-complete-button')!.click()
    await flush()
    expect(shown(container!, 'tasks-detail-status')?.textContent).toBe('已完成')
    expectBack('/task-lists/tl_1', '返回清单')
    shown(container!, 'tasks-detail-back-link')!.click()
    await vi.waitFor(() => expect(nav.currentRoute.value.fullPath).toBe('/task-lists/tl_1'))
    expect(takeTaskListState('tl_1')).toEqual({ sort: 'due', search: '  Plan  ', status: 'done', overdueOnly: false, assignee: null })
    expect(takeTaskListState('tl_1')).toEqual({ sort: 'list', search: '', status: 'all', overdueOnly: false, assignee: null })
  })

  it.each(['another list', 'another account', 'another organization', 'a detour'])('drops the return state for %s', async (change) => {
    if (change === 'another organization') selectOrganization('org1')
    const nav = await mountNamed('/task-lists/tl_1')
    rememberTaskListOrigin('/tasks/t1', 'tl_1', 'due', '  Plan  ', 'done')
    await nav.push('/tasks/t1')
    if (change === 'a detour') await nav.push('/tasks')
    const listId = change === 'another list' ? 'tl_2' : 'tl_1'
    await nav.push('/task-lists/' + listId)
    if (change === 'another account') localStorage.setItem(TOKEN_KEYS[0], 'session-two')
    if (change === 'another organization') selectOrganization('org2')
    expect(takeTaskListState(listId)).toEqual({ sort: 'list', search: '', status: 'all', overdueOnly: false, assignee: null })
  })

  it('drops the list search and people filter when only the organization header changes', async () => {
    localStorage.setItem(TOKEN_KEYS[0], 'session-one')
    localStorage.setItem('tenantId', 'org1')
    try {
      const nav = await mountNamed('/task-lists/tl_1')
      rememberTaskListOrigin('/tasks/t1', 'tl_1', 'due', 'Private', 'open', true, 'u1')
      await nav.push('/tasks/t1')
      await nav.push('/task-lists/tl_1')
      localStorage.setItem('tenantId', 'org2')
      expect(takeTaskListState('tl_1')).toEqual({ sort: 'list', search: '', status: 'all', overdueOnly: false, assignee: null })
    } finally {
      localStorage.removeItem('tenantId')
    }
  })

  it('rejects a remembered href for another task', async () => {
    const nav = await mountNamed('/task-lists/tl_1')
    rememberTaskListOrigin('/tasks/t2', 'tl_1')
    await nav.push('/tasks/t1')
    await flush()
    expectBack()
    expect(taskListOrigin('/tasks/t2')).toBeNull()
  })

  it('requires both the named list source and the task detail destination', async () => {
    const nav = await mountNamed('/task-lists/tl_1')
    rememberTaskListOrigin('/tasks', 'tl_1')
    await nav.push('/tasks')
    expect(taskListOrigin('/tasks')).toBeNull()
    rememberTaskListOrigin('/tasks/t1', 'tl_1')
    await nav.push('/tasks/t1')
    await flush()
    expectBack()
  })

  it('rejects a click if the session signature changes before navigation', async () => {
    const nav = await mountNamed('/task-lists/tl_1')
    rememberTaskListOrigin('/tasks/t1', 'tl_1')
    localStorage.setItem(TOKEN_KEYS[0], 'session-two')
    await nav.push('/tasks/t1')
    await flush()
    expectBack()
    localStorage.removeItem(TOKEN_KEYS[0])
    expect(taskListOrigin('/tasks/t1')).toBeNull()
  })

  it('checks the signature on read and updates the visible link on a session change', async () => {
    await openFromList()
    expectBack('/task-lists/tl_1', '返回清单')
    localStorage.setItem(TOKEN_KEYS[0], 'session-two')
    expect(taskListOrigin('/tasks/t1')).toBeNull()
    window.dispatchEvent(new StorageEvent('storage', { key: TOKEN_KEYS[0] }))
    await flush()
    expectBack()
    localStorage.removeItem(TOKEN_KEYS[0])
    expect(taskListOrigin('/tasks/t1')).toBeNull()
  })

  it('clears a pending click on a session reset even with the same signature', async () => {
    const nav = await mountNamed('/task-lists/tl_1')
    rememberTaskListOrigin('/tasks/t1', 'tl_1')
    notifyAuthPrincipalChange()
    await nav.push('/tasks/t1')
    await flush()
    expectBack()
  })

  it('never accepts two matching invalid signatures', async () => {
    localStorage.setItem(EXPLICIT_SESSION_ORG_KEY, JSON.stringify({ state: 'changing' }))
    await openFromList()
    expectBack()
  })

  it('consumes a failed navigation without keeping the click for a retry', async () => {
    const nav = await mountNamed('/task-lists/tl_1')
    const unblock = nav.beforeEach(() => false)
    rememberTaskListOrigin('/tasks/t1', 'tl_1')
    expect(await nav.push('/tasks/t1')).toBeTruthy()
    expect(taskListOrigin('/tasks/t1')).toBeNull()
    unblock()
    await nav.push('/tasks/t1')
    await flush()
    expectBack()
  })

  /** Holds each navigation at a guard, as the app's own guard does while it asks the server. */
  function holdNavigations(nav: Router): Array<(result?: false | Error) => void> {
    const held: Array<(result?: false | Error) => void> = []
    nav.beforeEach(() => new Promise<void | false>((resolve, reject) => {
      held.push((result) => { if (result instanceof Error) reject(result); else resolve(result) })
    }))
    return held
  }

  async function clickTask(nav: Router, held: unknown[], href: string) {
    const count = held.length
    rememberTaskListOrigin(href, 'tl_1')
    const done = nav.push(href)
    await vi.waitFor(() => expect(held).toHaveLength(count + 1))
    return { done }
  }

  it.each([
    ['the same task twice, first click settling first', '/tasks/t1', [0, 1]],
    ['the same task twice, first click settling last', '/tasks/t1', [1, 0]],
    ['another task first, first click settling first', '/tasks/t2', [0, 1]],
    ['another task first, first click settling last', '/tasks/t2', [1, 0]],
  ])('keeps the list when a second click takes over a navigation in progress: %s', async (_name, first, order) => {
    const nav = await mountNamed('/task-lists/tl_1')
    const held = holdNavigations(nav)
    const clicks = [await clickTask(nav, held, first), await clickTask(nav, held, '/tasks/t1')]
    for (const index of order) {
      held[index]()
      await clicks[index].done
    }
    expect(isNavigationFailure(await clicks[0].done, NavigationFailureType.cancelled)).toBe(true)
    expect(await clicks[1].done).toBeUndefined()
    await flush()
    expectBack('/task-lists/tl_1', '返回清单')
  })

  it('gives the click of a replaced navigation to no other navigation to the same task', async () => {
    const nav = await mountNamed('/task-lists/tl_1')
    const held = holdNavigations(nav)
    const { done } = await clickTask(nav, held, '/tasks/t1')
    const other = nav.push('/tasks/t1')
    await vi.waitFor(() => expect(held).toHaveLength(2))
    held[0]()
    await done
    held[1]()
    await other
    await flush()
    expectBack()
  })

  it('forgets a click whose navigation throws', async () => {
    const nav = await mountNamed('/task-lists/tl_1')
    const stopErrors = nav.onError(() => {})
    const held = holdNavigations(nav)
    const { done } = await clickTask(nav, held, '/tasks/t1')
    held[0](new Error('guard failed'))
    await expect(done).rejects.toThrow('guard failed')
    stopErrors()
    const retry = nav.push('/tasks/t1')
    await vi.waitFor(() => expect(held).toHaveLength(2))
    held[1]()
    await retry
    await flush()
    expectBack()
  })

  it('forgets a click when the session is reset while its navigation is in progress', async () => {
    const nav = await mountNamed('/task-lists/tl_1')
    const held = holdNavigations(nav)
    const { done } = await clickTask(nav, held, '/tasks/t1')
    notifyAuthPrincipalChange()
    held[0]()
    await done
    await flush()
    expectBack()
  })

  it('clears the current hop even when navigation away fails', async () => {
    const nav = await openFromList()
    nav.beforeEach(() => false)
    expect(await nav.push('/tasks')).toBeTruthy()
    await flush()
    expect(nav.currentRoute.value.path).toBe('/tasks/t1')
    expectBack()
  })

  it.each(['return link', 'browser Back'])('keeps due order after cancelling %s to continue a comment', async (way) => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail() })
    const nav = await mountNamed('/task-lists/tl_1')
    rememberTaskListOrigin('/tasks/t1', 'tl_1', 'due')
    await nav.push('/tasks/t1')
    await flush()
    const input = shown(container!, 'tasks-detail-comment-input') as HTMLTextAreaElement
    input.value = 'Unsent'
    input.dispatchEvent(new Event('input'))
    const leave = () => way === 'browser Back' ? nav.back() : shown(container!, 'tasks-detail-back-link')!.click()
    leave()
    await flush(30)
    shown(container!, 'tasks-description-continue')!.click()
    await flush(30)
    expect(nav.options.history.location).toBe('/tasks/t1')
    expectBack('/task-lists/tl_1', '返回清单')
    expect(input.value).toBe('Unsent')
    leave()
    await flush(30)
    shown(container!, 'tasks-description-discard')!.click()
    await flush(30)
    expect(nav.currentRoute.value.path).toBe('/task-lists/tl_1')
    expect(takeTaskListState('tl_1')).toEqual({ sort: 'due', search: '', status: 'all', overdueOnly: false, assignee: null })
    expect(takeTaskListState('tl_1')).toEqual({ sort: 'list', search: '', status: 'all', overdueOnly: false, assignee: null })
  })

  it('keeps the return to the originating list after continuing a description edit', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: { ...taskDetail(), description: null, version: 1 } })
    const nav = await openFromList()
    const input = shown(container!, 'tasks-detail-editor-description') as HTMLTextAreaElement
    input.value = 'Mine'
    input.dispatchEvent(new Event('input'))
    const link = shown(container!, 'tasks-detail-back-link')!
    link.focus()
    link.click()
    await flush(30)
    shown(container!, 'tasks-description-continue')!.click()
    await flush(30)
    expect(nav.currentRoute.value.path).toBe('/tasks/t1')
    expectBack('/task-lists/tl_1', '返回清单')
    expect(document.activeElement).toBe(link)
    expect(input.value).toBe('Mine')
    link.click()
    await flush(30)
    shown(container!, 'tasks-description-discard')!.click()
    await flush(30)
    expect(nav.currentRoute.value.path).toBe('/task-lists/tl_1')
  })

  it('keeps guarding a restored description when the title is still edited', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: { ...taskDetail(), description: 'Original', version: 1 } })
    const nav = await openFromList()
    const edit = (field: string, value: string) => {
      const input = shown(container!, `tasks-detail-editor-${field}`) as HTMLInputElement
      input.value = value
      input.dispatchEvent(new Event('input'))
    }
    edit('title', 'Edited')
    edit('description', 'Changed')
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
    edit('description', 'Original')
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false)
    const leave = nav.push('/task-lists/tl_1')
    await flush(30)
    expect(nav.currentRoute.value.path).toBe('/tasks/t1')
    shown(container!, 'tasks-description-discard')!.click()
    await leave
    expect(nav.currentRoute.value.path).toBe('/task-lists/tl_1')
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
  })

  it('returns to the originating list after confirming delete', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail() })
    h_.deleteTask.mockResolvedValue({ kind: 'ok', id: 't1', deleted: true })
    const nav = await openFromList()
    shown(container!, 'tasks-detail-delete')!.click()
    await flush()
    shown(container!, 'tasks-detail-delete-confirm-yes')!.click()
    await vi.waitFor(() => expect(nav.currentRoute.value.fullPath).toBe('/task-lists/tl_1'))
    expect(h_.deleteTask).toHaveBeenCalledWith('t1')
  })

  it.each([true, false])('removes the dirty form immediately after delete even if navigation is blocked (%s)', async (blocked) => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: { ...taskDetail(), description: null, version: 1 } })
    h_.deleteTask.mockReset().mockResolvedValue({ kind: 'ok', id: 't1', deleted: true })
    const nav = await openFromList()
    const input = shown(container!, 'tasks-detail-editor-description') as HTMLTextAreaElement
    input.value = 'Draft'
    input.dispatchEvent(new Event('input'))
    if (blocked) nav.beforeEach(() => false)
    shown(container!, 'tasks-detail-delete')!.click()
    await flush()
    shown(container!, 'tasks-detail-delete-confirm-yes')!.click()
    await flush()
    expect(h_.deleteTask).not.toHaveBeenCalled()
    expect(shown(container!, 'tasks-description-leave')?.textContent).toContain('任务有未保存的修改')
    shown(container!, 'tasks-description-continue')!.click()
    await flush()
    expect(input.value).toBe('Draft')
    expect(h_.deleteTask).not.toHaveBeenCalled()
    const comment = shown(container!, 'tasks-detail-comment-input') as HTMLTextAreaElement
    comment.value = 'Unsent'
    comment.dispatchEvent(new Event('input'))
    shown(container!, 'tasks-detail-delete-confirm-yes')!.click()
    await flush()
    expect(shown(container!, 'tasks-description-leave')?.textContent).toContain('有未保存的评论')
    shown(container!, 'tasks-description-discard')!.click()
    await flush(30)
    expect(h_.deleteTask).toHaveBeenCalledWith('t1')
    expect(shown(container!, 'tasks-description-leave')).toBeNull()
    expect(shown(container!, 'tasks-detail-comment-draft')).toBeNull()
    expect(shown(container!, 'tasks-detail-editor')).toBeNull()
    expect(shown(container!, 'tasks-detail-delete-section')).toBeNull()
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true)
    expect(nav.currentRoute.value.fullPath).toBe(blocked ? '/tasks/t1' : '/task-lists/tl_1')
  })

  it('keeps the existing return to My to-dos', async () => {
    const nav = await mountNamed('/todo')
    rememberTodoPosition('/tasks/t1', { scrollTop: 0, query: '', source: 'task', sort: 'updated', page: 1 })
    await nav.push('/tasks/t1')
    await flush()
    expectBack('/todo', '返回我的待办')
  })
})

describe('main.ts and the return to a named task list', () => {
  it('installs the return hook once on the app router', () => {
    const source = readFileSync(resolve(__dirname, '../src/main.ts'), 'utf8')
    expect(source.match(/^installTaskListReturn\(router\)/gm)).toHaveLength(1)
    expect(source.indexOf('installTaskListReturn(router)')).toBeGreaterThan(source.indexOf('const router = createRouter('))
  })
})

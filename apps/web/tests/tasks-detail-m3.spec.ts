import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App as VueApp } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'

/**
 * M3 frontend — `/tasks/:id` detail surface additions (backend contract
 * `docs/development/task-m3-backend-design-20260928.md`): subtasks/parent, assignee/follower
 * membership, completion-mode switch, comments, delete. The backend is NOT implemented yet —
 * every call below is mocked; see tasks-api-m3.spec.ts for the wire-level contract coverage.
 *
 * Mounted through a REAL router (same idiom as tasks-detail-view.spec.ts): the delete action's
 * navigation to `/tasks` needs a real `useRouter()`, and the late-result guard below needs Vue to
 * reuse the SAME component instance across a route change.
 */

const h_ = vi.hoisted(() => ({
  loadTasksContext: vi.fn(),
  getTask: vi.fn(),
  listTasks: vi.fn(),
  createTask: vi.fn(),
  completeTask: vi.fn(),
  reopenTask: vi.fn(),
  notifyTasksChanged: vi.fn(),
  listComments: vi.fn(),
  getCurrentUserId: vi.fn(),
  setParent: vi.fn(),
  getParentCandidates: vi.fn(),
  addAssignee: vi.fn(),
  removeAssignee: vi.fn(),
  replaceAssignee: vi.fn(),
  searchPeople: vi.fn(),
  getTaskPeople: vi.fn(),
  setCompletionMode: vi.fn(),
  addFollower: vi.fn(),
  removeFollower: vi.fn(),
  leaveTask: vi.fn(),
  createComment: vi.fn(),
  editComment: vi.fn(),
  deleteComment: vi.fn(),
  deleteTask: vi.fn(),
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

vi.mock('../src/tasks/tasksApi', async () => {
  const actual = await vi.importActual<typeof import('../src/tasks/tasksApi')>('../src/tasks/tasksApi')
  return {
    // `checkCommentBody` is the REAL implementation — it is a pure function this file wants to
    // exercise through the UI exactly as production does, not re-stub.
    checkCommentBody: actual.checkCommentBody,
    getTask: h_.getTask,
    // Package 1b: the detail page reads the names on the task; a bare stub answers undefined,
    // which the page reads as "no names" and leaves the ids as they are.
    getTaskPeople: h_.getTaskPeople,
    searchPeople: h_.searchPeople,
    listTasks: h_.listTasks,
    createTask: h_.createTask,
    completeTask: h_.completeTask,
    reopenTask: h_.reopenTask,
    listComments: h_.listComments,
    setParent: h_.setParent,
    // The parent picker's read, and the real path-segment check the task picker applies to the
    // rows it hands back.
    getParentCandidates: h_.getParentCandidates,
    isPathSafeSegment: actual.isPathSafeSegment,
    addAssignee: h_.addAssignee,
    removeAssignee: h_.removeAssignee,
    replaceAssignee: h_.replaceAssignee,
    setCompletionMode: h_.setCompletionMode,
    addFollower: h_.addFollower,
    removeFollower: h_.removeFollower,
    leaveTask: h_.leaveTask,
    createComment: h_.createComment,
    editComment: h_.editComment,
    deleteComment: h_.deleteComment,
    deleteTask: h_.deleteTask,
    listAllTaskLists: h_.listAllTaskLists,
    patchTask: h_.patchTask,
    addTaskToList: h_.addTaskToList,
    removeTaskFromList: h_.removeTaskFromList,
    resolveViewerTimeZone: h_.resolveViewerTimeZone,
    listTaskLists: h_.listTaskLists,
    createTaskList: h_.createTaskList,
    listUserGroups: h_.listUserGroups,
    listUserGroupItems: h_.listUserGroupItems,
  }
})

vi.mock('../src/tasks/tasksBadgeBus', () => ({
  notifyTasksChanged: h_.notifyTasksChanged,
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ getCurrentUserId: h_.getCurrentUserId }),
}))

// M4 FE-0: TasksView reads `useLocale()` for every string it renders (`tasks/labels.ts`). jsdom
// reports `navigator.language` as en-US, so pin the Chinese table here — the same mock shape
// tasks-badge.spec.ts uses — and every copy assertion in this file stays exactly as written.
vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref('zh-CN'),
    isZh,
    setLocale: vi.fn(),
  }),
}))

import TasksView from '../src/views/tasks/TasksView.vue'

const isZh = ref(true)

interface TaskChildFixture {
  id: string
  title: string
  status: 'open' | 'done'
  completionMode: 'all' | 'any'
  depth: number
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
  canComment?: boolean
  parentId: string | null
  depth: number
  children: TaskChildFixture[]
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
    parentId: null,
    depth: 0,
    children: [],
    ...over,
  }
}

function comment(over: Partial<{
  id: string
  taskId: string
  authorId: string
  body: string | null
  deleted: boolean
  createdAt: string
}> = {}) {
  return {
    id: 'c1',
    taskId: 't1',
    authorId: 'u1',
    body: 'hello',
    deleted: false,
    createdAt: '2026-09-28T00:00:00.000Z',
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

async function flush(cycles = 8): Promise<void> {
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

function shownAll(el: HTMLElement, testid: string): HTMLElement[] {
  return Array.from(el.querySelectorAll(`[data-testid="${testid}"]`))
}

function unloadPrevented(): boolean {
  return !window.dispatchEvent(new Event('beforeunload', { cancelable: true }))
}

async function discardAndGo(el: HTMLElement, path: string): Promise<void> {
  const leave = router!.push(path)
  await flush(30)
  expect(shownAll(el, 'tasks-description-leave')).toHaveLength(1)
  expect(router!.currentRoute.value.path).toBe('/tasks/t1')
  clickOn(el, 'tasks-description-discard')
  await leave
  await flush()
  expect(router!.currentRoute.value.path).toBe(path)
  expect(unloadPrevented()).toBe(false)
}

beforeEach(() => {
  isZh.value = true
  h_.loadTasksContext.mockReset().mockResolvedValue({ state: 'ready', orgId: 'org1' })
  h_.getTask.mockReset().mockResolvedValue({ kind: 'ok', task: taskDetail() })
  h_.listTasks.mockReset().mockResolvedValue({ kind: 'ok', items: [] })
  h_.createTask.mockReset()
  h_.completeTask.mockReset()
  h_.reopenTask.mockReset()
  h_.notifyTasksChanged.mockReset()
  h_.listComments.mockReset().mockResolvedValue({ kind: 'ok', items: [], total: 0 })
  h_.getCurrentUserId.mockReset().mockResolvedValue(null)
  h_.setParent.mockReset()
  h_.getParentCandidates.mockReset().mockResolvedValue({ kind: 'ok', items: [] })
  h_.addAssignee.mockReset()
  h_.removeAssignee.mockReset()
  h_.replaceAssignee.mockReset()
  h_.searchPeople.mockReset()
  h_.getTaskPeople.mockReset()
  h_.setCompletionMode.mockReset()
  h_.addFollower.mockReset()
  h_.removeFollower.mockReset()
  h_.leaveTask.mockReset()
  h_.createComment.mockReset()
  h_.editComment.mockReset()
  h_.deleteComment.mockReset()
  h_.deleteTask.mockReset()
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
})

// ---------------------------------------------------------------------------------------------
// Subtasks / parent (§3.1, §3.2)
// ---------------------------------------------------------------------------------------------

describe('TasksView detail — subtasks section', () => {
  it('renders depth, the parent link, and each child as a link, and 暂无子任务 when there are none', async () => {
    h_.getTask.mockImplementation(async (id: string) => ({
      kind: 'ok',
      task: id === 'p1' ? taskDetail({ id: 'p1', title: 'Parent One' }) : taskDetail({
        parentId: 'p1',
        depth: 2,
        children: [
          { id: 'c1', title: 'Child One', status: 'open', completionMode: 'all', depth: 3 },
          { id: 'c2', title: 'Child Two', status: 'done', completionMode: 'any', depth: 3 },
        ],
      }),
    }))
    const el = await mountAt('/tasks/t1')

    expect(shown(el, 'tasks-detail-depth')?.textContent).toContain('2')
    const parentLink = shown(el, 'tasks-detail-parent')?.querySelector('a')
    expect(parentLink?.getAttribute('href')).toBe('/tasks/p1')
    expect(parentLink?.textContent).toBe('Parent One')
    expect(h_.getTask.mock.calls).toEqual([['t1'], ['p1', expect.any(Function)]])

    const children = shownAll(el, 'tasks-detail-child')
    expect(children).toHaveLength(2)
    expect(children[0].querySelector('a')?.getAttribute('href')).toBe('/tasks/c1')
    expect(children[0].textContent).toContain('Child One')
    expect(children[1].textContent).toContain('Child Two')
    expect(children[1].textContent).toContain('已完成')
    expect(shown(el, 'task-subtask-progress')?.textContent?.trim()).toBe('子任务已完成 1/2')
    expect(shown(el, 'tasks-detail-children-empty')).toBeNull()
  })

  it.each(['forbidden', 'not_found'] as const)('keeps the safe parent id when its authorized read is %s', async (kind) => {
    h_.getTask.mockImplementation(async (id: string) => id === 'p1'
      ? { kind }
      : { kind: 'ok', task: taskDetail({ parentId: 'p1' }) })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-parent-link')?.textContent).toBe('p1')
    expect(shown(el, 'tasks-detail-parent-retry')).toBeNull()
  })

  it('retries a transient parent-title read with localized accessible copy', async () => {
    let parentReads = 0
    h_.getTask.mockImplementation(async (id: string) => {
      if (id !== 'p1') return { kind: 'ok', task: taskDetail({ parentId: 'p1' }) }
      parentReads += 1
      return parentReads === 1
        ? { kind: 'error', status: 500 }
        : { kind: 'ok', task: taskDetail({ id: 'p1', title: 'Parent One' }) }
    })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-parent-link')?.textContent).toBe('p1')
    expect(shown(el, 'tasks-detail-parent-retry')?.textContent).toBe('重试')
    isZh.value = false
    await flush()
    expect(shown(el, 'tasks-detail-parent-retry')?.textContent).toBe('Retry')
    clickOn(el, 'tasks-detail-parent-retry')
    await flush()
    expect(shown(el, 'tasks-detail-parent-link')?.textContent).toBe('Parent One')
    expect(shown(el, 'tasks-detail-parent-retry')).toBeNull()
    expect(h_.getTask.mock.calls).toEqual([['t1'], ['p1', expect.any(Function)], ['p1', expect.any(Function)]])
  })

  it('drops late parent titles across a p1-p2-p1 ABA transition', async () => {
    const oldP1 = deferred<unknown>()
    const middleP2 = deferred<unknown>()
    const freshP1 = deferred<unknown>()
    let p1Reads = 0
    h_.getTask.mockImplementation((id: string) => {
      if (id === 'p1') {
        p1Reads += 1
        return p1Reads === 1 ? oldP1.promise : freshP1.promise
      }
      if (id === 'p2') return middleP2.promise
      return Promise.resolve({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}`, parentId: id === 't2' ? 'p2' : 'p1' }) })
    })
    const el = await mountAt('/tasks/t1')
    await router!.push('/tasks/t2')
    await flush()
    await router!.push('/tasks/t1')
    await flush()
    oldP1.resolve({ kind: 'ok', task: taskDetail({ id: 'p1', title: 'Stale p1' }) })
    middleP2.resolve({ kind: 'ok', task: taskDetail({ id: 'p2', title: 'Stale p2' }) })
    await flush()
    expect(shown(el, 'tasks-detail-parent-link')?.textContent).toBe('p1')
    freshP1.resolve({ kind: 'ok', task: taskDetail({ id: 'p1', title: 'Fresh p1' }) })
    await flush()
    expect(shown(el, 'tasks-detail-parent-link')?.textContent).toBe('Fresh p1')
  })

  it('invalidates an in-flight parent title on an account switch and keeps only the new reader’s title', async () => {
    const oldTitle = deferred<unknown>()
    const newTitle = deferred<unknown>()
    let parentReads = 0
    h_.getTask.mockImplementation((id: string) => {
      if (id === 'p1') {
        parentReads += 1
        return parentReads === 1 ? oldTitle.promise : newTitle.promise
      }
      return Promise.resolve({ kind: 'ok', task: taskDetail({ id, parentId: 'p1' }) })
    })
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'parent-reader-a')
    try {
      const el = await mountAt('/tasks/t1')
      expect(shown(el, 'tasks-detail-parent-link')?.textContent).toBe('p1')
      const guard = h_.getTask.mock.calls.find(([id]) => id === 'p1')?.[1]
      expect(guard).not.toThrow()
      localStorage.setItem('auth_token', 'parent-reader-b')
      expect(guard).toThrow('TODO_SESSION_CHANGED')
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      await flush()
      oldTitle.resolve({ kind: 'ok', task: taskDetail({ id: 'p1', title: 'Old reader title' }) })
      await flush()
      expect(shown(el, 'tasks-detail-parent-link')?.textContent).toBe('p1')
      newTitle.resolve({ kind: 'ok', task: taskDetail({ id: 'p1', title: 'New reader title' }) })
      await flush()
      expect(shown(el, 'tasks-detail-parent-link')?.textContent).toBe('New reader title')
      expect(h_.getTask.mock.calls.filter(([id]) => id === 'p1')).toHaveLength(2)
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('shows 暂无子任务 and no parent link for a root task with no children', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ parentId: null, children: [] }) })
    const el = await mountAt('/tasks/t1')

    expect(shown(el, 'task-subtask-progress')?.textContent?.trim()).toBe('子任务已完成 0/0')
    expect(shown(el, 'tasks-detail-children-empty')).toBeTruthy()
    expect(shown(el, 'tasks-detail-parent')).toBeNull()
    expect(shown(el, 'tasks-detail-make-independent')).toBeNull()
  })

  it.each(['before', 'after'] as const)('drops child progress when the viewer switches %s the detail returns', async (when) => {
    const detail = deferred<{ kind: 'ok'; task: TaskDetailFixture }>()
    const children: TaskChildFixture[] = [{ id: 'old-child', title: 'Child', status: 'done', completionMode: 'all', depth: 1 }]
    h_.getTask.mockReturnValueOnce(detail.promise).mockResolvedValueOnce({ kind: 'ok', task: taskDetail({ children: [] }) })
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'first-viewer')
    try {
      const el = await mountAt('/tasks/t1')
      const result = { kind: 'ok' as const, task: taskDetail({ children }) }
      if (when === 'after') {
        detail.resolve(result)
        await flush()
        expect(shown(el, 'task-subtask-progress')?.textContent?.trim()).toBe('子任务已完成 1/1')
      }
      localStorage.setItem('auth_token', 'second-viewer')
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      if (when === 'before') detail.resolve(result)
      await vi.waitFor(() => expect(shown(el, 'task-subtask-progress')?.textContent?.trim()).toBe('子任务已完成 0/0'))
      expect(shownAll(el, 'tasks-detail-child')).toEqual([])
      expect(shown(el, 'tasks-detail-children-empty')).toBeTruthy()
      expect(h_.getTask.mock.calls).toEqual([['t1'], ['t1']])
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('shows the "make independent" button only when the task has a parent', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ parentId: 'p1' }) })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-make-independent')).toBeTruthy()
  })

  it('submitting the set-parent form calls setParent with the trimmed input, then reloads and notifies on success', async () => {
    h_.setParent.mockResolvedValue({ kind: 'ok', id: 't1', parentId: 'p9', depth: 1 })
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-set-parent-input') as HTMLInputElement
    input.value = '  p9  '
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-set-parent-submit') as HTMLButtonElement).click()
    await flush()

    expect(h_.setParent).toHaveBeenCalledWith('t1', 'p9')
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect((shown(el, 'tasks-detail-set-parent-input') as HTMLInputElement).value).toBe('')
  })

  it('clicking "make independent" calls setParent with null', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ parentId: 'p1' }) })
    h_.setParent.mockResolvedValue({ kind: 'ok', id: 't1', parentId: null, depth: 0 })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-make-independent') as HTMLButtonElement).click()
    await flush()

    expect(h_.setParent).toHaveBeenCalledWith('t1', null)
  })

  it('shows the exact 无效的父任务 message for INVALID_PARENT, not the DEPTH_EXCEEDED message', async () => {
    h_.setParent.mockResolvedValue({ kind: 'validation', code: 'INVALID_PARENT' })
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-set-parent-input') as HTMLInputElement
    input.value = 'bad'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-set-parent-submit') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-detail-parent-error')?.textContent).toBe('无效的父任务')
  })

  it('shows the exact 任务层级已达上限 message for DEPTH_EXCEEDED, not the INVALID_PARENT message', async () => {
    h_.setParent.mockResolvedValue({ kind: 'validation', code: 'DEPTH_EXCEEDED' })
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-set-parent-input') as HTMLInputElement
    input.value = 'deep'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-set-parent-submit') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-detail-parent-error')?.textContent).toBe('任务层级已达上限')
  })

  it('an org_missing (422) setParent result replaces the detail with the org-guidance block', async () => {
    h_.setParent.mockResolvedValue({ kind: 'org_missing' })
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-set-parent-input') as HTMLInputElement
    input.value = 'p1'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-set-parent-submit') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-view-org-missing')).toBeTruthy()
    expect(shown(el, 'tasks-detail')).toBeNull()
  })

  it('a forbidden setParent result shows the generic tasks-action-error banner', async () => {
    h_.setParent.mockResolvedValue({ kind: 'forbidden' })
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-set-parent-input') as HTMLInputElement
    input.value = 'p1'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-set-parent-submit') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-action-error')?.textContent).toBe('您没有权限修改此任务')
  })

  it('disables every detail action button while setParent is pending (shared detailActionPending)', async () => {
    const pending = deferred<{ kind: 'ok'; id: string; parentId: string | null; depth: number }>()
    h_.setParent.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-set-parent-input') as HTMLInputElement
    input.value = 'p1'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-set-parent-submit') as HTMLButtonElement).click()
    await flush()

    expect((shown(el, 'tasks-detail-set-parent-submit') as HTMLButtonElement).disabled).toBe(true)
    // `tasks-detail-add-assignee-submit` is ALSO conditioned on its own input being non-empty —
    // it stays disabled here regardless of `detailActionPending`, so it is not a useful re-enable
    // probe. `tasks-detail-comment-submit` has no such second condition (only `detailActionPending`
    // gates it), so it isolates the ONE thing this test is about.
    expect((shown(el, 'tasks-detail-add-assignee-submit') as HTMLButtonElement).disabled).toBe(true)
    expect((shown(el, 'tasks-detail-delete') as HTMLButtonElement).disabled).toBe(true)
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(true)

    pending.resolve({ kind: 'ok', id: 't1', parentId: 'p1', depth: 1 })
    await flush()

    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(false)
    expect((shown(el, 'tasks-detail-delete') as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('TasksView detail — complete and reopen a subtask', () => {
  const row: TaskChildFixture = { id: 'c1', title: 'Pack', status: 'open', completionMode: 'all', depth: 1 }
  const anyRow: TaskChildFixture = { ...row, completionMode: 'any' }
  const mine = { userId: 'u1', completedAt: null }
  const other = { userId: 'u2', completedAt: null }
  const completedAt = '2026-10-10T10:00:00Z'
  const toggle = (el: HTMLElement) => shown(el, 'tasks-detail-child-toggle') as HTMLInputElement
  const message = (el: HTMLElement) => shown(el, 'tasks-detail-child-message')!
  const reads = () => h_.getTask.mock.calls.map(([id]) => id)
  const parent = (children: TaskChildFixture[]) => ({ kind: 'ok', task: taskDetail({ children }) })
  const detail = (over: Partial<TaskDetailFixture> & { version?: number } = {}) => ({
    kind: 'ok', task: { ...taskDetail({ ...row, parentId: 't1' }), version: 4, ...over },
  })

  function mountChildren(children = [row], canEdit = true): Promise<HTMLElement> {
    h_.getCurrentUserId.mockResolvedValue('u1')
    h_.getTask.mockResolvedValue({ kind: 'ok', task: { ...taskDetail({ children, canComplete: canEdit, canReopen: canEdit }), canEdit } })
    return mountAt('/tasks/t1')
  }

  function expectNoWrite(): void {
    expect(h_.completeTask).not.toHaveBeenCalled()
    expect(h_.reopenTask).not.toHaveBeenCalled()
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  }

  it('mounts ten native toggles beside the links without extra reads and disambiguates matching titles', async () => {
    const children = Array.from({ length: 10 }, (_, i) => ({ ...row, id: `c${i}` }))
    children[9].status = 'done'
    const el = await mountChildren(children)
    expect(reads()).toEqual(['t1'])
    const boxes = shownAll(el, 'tasks-detail-child-toggle') as HTMLInputElement[]
    expect(boxes).toHaveLength(10)
    expect(new Set(boxes.map((box) => box.getAttribute('aria-label'))).size).toBe(10)
    expect(boxes[0].matches('input[type=checkbox]')).toBe(true)
    expect(boxes[0].nextElementSibling?.getAttribute('href')).toBe('/tasks/c0')
    expect(boxes[0].getAttribute('aria-label')).toContain('完成子任务「Pack」')
    expect(boxes[9].getAttribute('aria-label')).toContain('重启子任务「Pack」')
    expect(boxes[9].checked).toBe(true)
    isZh.value = false
    await flush()
    expect(boxes[0].getAttribute('aria-label')).toContain('Complete subtask "Pack"')
    expect(boxes[9].getAttribute('aria-label')).toContain('Reopen subtask "Pack"')
    expect(reads()).toEqual(['t1'])
  })

  it.each([false, true])('reads child, completes my part, then reads the read-only parent in place (last assignee: %s)', async (last) => {
    const el = await mountChildren([row], false)
    const box = toggle(el)
    expect(box.disabled).toBe(false)
    expect(box.getAttribute('aria-label')).toBe('完成子任务「Pack」')
    h_.getTask.mockResolvedValueOnce(detail({ assignees: [mine, last ? { ...other, completedAt } : other] }))
      .mockResolvedValueOnce(parent([{ ...row, id: 'c9' }, { ...row, status: last ? 'done' : 'open' }]))
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: last })
    box.focus()
    // jsdom does not synthesize the click that a native checkbox emits on Space.
    for (const type of ['keydown', 'keyup']) {
      expect(box.dispatchEvent(new KeyboardEvent(type, { key: ' ', bubbles: true, cancelable: true }))).toBe(true)
    }
    expect(box.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }))).toBe(false)
    expect(box.checked).toBe(false)
    await flush()
    const assertSession = h_.getTask.mock.calls[1][1]
    expect(assertSession).toEqual(expect.any(Function))
    expect(h_.getTask.mock.calls).toEqual([['t1'], ['c1', assertSession], ['t1', assertSession]])
    expect(h_.completeTask.mock.calls).toEqual([['c1', { pending: { version: 4, completionMode: 'all' }, wholeTaskConfirmed: false, assertSession }]])
    const write = h_.completeTask.mock.invocationCallOrder[0]
    expect(write).toBeGreaterThan(h_.getTask.mock.invocationCallOrder[1])
    expect(write).toBeLessThan(h_.getTask.mock.invocationCallOrder[2])
    expect(h_.reopenTask).not.toHaveBeenCalled()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(router!.currentRoute.value.fullPath).toBe('/tasks/t1')
    const [inserted, target] = shownAll(el, 'tasks-detail-child')
    expect(shown(inserted, 'tasks-detail-child-message')).toBeNull()
    expect(toggle(target).checked).toBe(last)
    expect(document.activeElement).toBe(toggle(target))
    expect(shown(el, 'task-subtask-progress')?.textContent).toContain(last ? '1/2' : '0/2')
    expect(message(target).getAttribute('role')).toBe('status')
    expect(message(el).textContent).toContain(last ? '子任务已完成' : '你的部分已完成，正在等待其他负责人')
    isZh.value = false
    await flush()
    expect(message(el).textContent).toContain(last ? 'Subtask completed' : 'Waiting for the other assignees')
  })

  it('does not claim personal completion without pending and takes progress only from the parent', async () => {
    const el = await mountChildren()
    h_.getTask.mockResolvedValueOnce(detail({ assignees: [mine], version: undefined }))
      .mockResolvedValueOnce(parent([{ ...row, status: 'done' }]))
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: false })
    toggle(el).click()
    await flush()
    expect(h_.completeTask.mock.calls[0][1].pending).toBeUndefined()
    expect(message(el).textContent).toContain('子任务已完成')
    expect(toggle(el).checked).toBe(true)
    expect(shown(el, 'task-subtask-progress')?.textContent).toContain('1/1')
  })

  it('says the subtask is still open after a completion sent without pending that left it open', async () => {
    const el = await mountChildren()
    h_.getTask.mockResolvedValueOnce(detail({ assignees: [mine, other], version: undefined })).mockResolvedValueOnce(parent([row]))
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: false })
    toggle(el).click()
    await flush()
    expect(h_.completeTask.mock.calls[0][1].pending).toBeUndefined()
    expect(message(el).textContent).toContain('子任务仍在进行中')
    isZh.value = false
    await flush()
    expect(message(el).textContent).toContain('still in progress')
  })

  it.each<[string, TaskChildFixture['status'], Partial<TaskDetailFixture>, string]>([
    ['cannot complete', 'open', { canComplete: false }, '没有权限修改'],
    ['cannot reopen', 'done', { canReopen: false }, '没有权限修改'],
    ['not assigned', 'open', { assignees: [other] }, '你不是此任务的负责人'],
    ['already complete', 'open', { assignees: [{ ...mine, completedAt }, other] }, '你已完成自己的部分'],
    ['nothing to reopen', 'done', { assignees: [{ ...other, completedAt }] }, '没有已完成的部分可以重启'],
  ])('refuses on an editable parent when the child says %s', async (_reason, status, over, copy) => {
    const el = await mountChildren([{ ...row, status }])
    h_.getTask.mockResolvedValueOnce(detail({ status, ...over }))
    toggle(el).click()
    await flush()
    expectNoWrite()
    expect(reads()).toEqual(['t1', 'c1'])
    expect(message(el).getAttribute('role')).toBe('alert')
    expect(message(el).textContent).toContain(copy)
    expect(toggle(el).checked).toBe(status === 'done')
  })

  it.each([
    { parentId: 't2' }, { title: 'Renamed' }, { status: 'done' }, { completionMode: 'any' }, { id: 'c9' },
  ] as const)('refreshes without reversing a changed child (%j)', async (change) => {
    const el = await mountChildren()
    h_.getTask.mockResolvedValueOnce(detail(change))
    toggle(el).click()
    await flush()
    expectNoWrite()
    expect(reads()).toEqual(['t1', 'c1', 't1'])
    expect(message(el).textContent).toContain('子任务已变更，请重新核对')
    expect(message(el).getAttribute('role')).toBe('alert')
  })

  it.each([
    ['not_found', '子任务已不可用'], ['forbidden', '没有权限查看此子任务'], ['error', '未能读取子任务'],
  ])('explains a %s preflight without writing and only refreshes a missing child', async (kind, copy) => {
    const el = await mountChildren()
    h_.getTask.mockResolvedValueOnce({ kind }).mockResolvedValueOnce(parent([]))
    toggle(el).click()
    await flush()
    expectNoWrite()
    expect(message(el).textContent).toContain(copy)
    expect(message(el).getAttribute('role')).toBe('alert')
    expect(reads()).toEqual(kind === 'not_found' ? ['t1', 'c1', 't1'] : ['t1', 'c1'])
    if (kind === 'not_found') {
      const section = shown(el, 'tasks-detail-subtasks-section')!
      expect(shown(el, 'tasks-detail-child')).toBeNull()
      expect(message(section)).toBe(message(el))
      expect(document.activeElement).toBe(section.querySelector('h3[tabindex="-1"]'))
    }
  })

  it('moves the only confirmation between rows and restores focus on cancel or non-IME Escape', async () => {
    const second = { ...anyRow, id: 'c2' }
    const el = await mountChildren([anyRow, second])
    const [firstRow, secondRow] = shownAll(el, 'tasks-detail-child')
    for (const child of [anyRow, second, anyRow]) {
      h_.getTask.mockResolvedValueOnce(detail({ ...child, assignees: [other] }))
    }
    toggle(firstRow).click()
    await flush()
    expect(document.activeElement).toBe(shown(firstRow, 'tasks-detail-child-confirm'))
    expect(toggle(secondRow).disabled).toBe(false)
    toggle(secondRow).click()
    await flush()
    expect(shown(firstRow, 'tasks-detail-child-confirm')).toBeNull()
    expect(document.activeElement).toBe(shown(secondRow, 'tasks-detail-child-confirm'))
    clickOn(secondRow, 'tasks-detail-child-cancel')
    await flush()
    expect(document.activeElement).toBe(toggle(secondRow))
    expect(shown(el, 'tasks-detail-child-confirm')).toBeNull()
    toggle(firstRow).click()
    await flush()
    const confirm = shown(firstRow, 'tasks-detail-child-confirm')!
    for (const extra of [{ isComposing: true }, { keyCode: 229 }, {}]) {
      expect(shown(el, 'tasks-detail-child-confirm')).toBe(confirm)
      confirm.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...extra }))
      await flush()
    }
    expect(shown(el, 'tasks-detail-child-confirm')).toBeNull()
    expect(document.activeElement).toBe(toggle(firstRow))
    expect(reads()).toEqual(['t1', 'c1', 'c2', 'c1'])
    expectNoWrite()
  })

  function escape(target: HTMLElement, extra: KeyboardEventInit = {}): boolean {
    const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...extra })
    target.dispatchEvent(event)
    return event.defaultPrevented
  }

  it('Escape on another child checkbox leaves the open confirmation and focus alone', async () => {
    const el = await mountChildren([anyRow, { ...anyRow, id: 'c2' }])
    const [first, second] = shownAll(el, 'tasks-detail-child')
    h_.getTask.mockResolvedValueOnce(detail({ ...anyRow, assignees: [other] }))
    toggle(first).click()
    await flush()
    const confirm = shown(first, 'tasks-detail-child-confirm')!
    expect(document.activeElement).toBe(confirm)
    toggle(second).focus()
    expect(escape(toggle(second))).toBe(false)
    await flush()
    expect(document.activeElement).toBe(toggle(second))
    expect(shown(first, 'tasks-detail-child-confirm')).toBe(confirm)
    expectNoWrite()
  })

  it.each([['open', 'yes'], ['done', 'cancel']] as const)('Escape closes only the focused confirmation and preserves drafts (%s child, %s button)', async (status, action) => {
    const child = { ...anyRow, status }
    h_.getCurrentUserId.mockResolvedValue('u1')
    h_.getTask.mockResolvedValue({
      kind: 'ok',
      task: { ...taskDetail({ status: 'done', assignees: [{ ...other, completedAt }], children: [child] }), listIds: ['l1', 'l2'] },
    })
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment(), comment({ id: 'c2' })], total: 2 })
    const el = await mountAt('/tasks/t1')
    const [first, second] = shownAll(el, 'tasks-detail-comment')
    const list = shownAll(el, 'tasks-detail-lists-item')[1]
    h_.getTask.mockResolvedValueOnce(detail({ ...child, assignees: [mine, other] }))
    toggle(el).click()
    await flush()
    clickOn(first, 'tasks-detail-comment-edit')
    await flush()
    typeInto(first, 'tasks-detail-comment-edit-input', 'unfinished edit')
    typeInto(el, 'tasks-detail-comment-input', 'new draft')
    clickOn(second, 'tasks-detail-comment-delete')
    clickOn(el, 'tasks-detail-delete')
    clickOn(list, 'tasks-detail-lists-remove')
    clickOn(el, 'tasks-detail-reopen-all-button')
    await flush()

    const draft = shown(el, 'tasks-detail-comment-input')!
    draft.focus()
    expect(escape(draft)).toBe(false)
    await flush()
    expect(document.activeElement).toBe(draft)
    const prompts = [
      [second, 'comment-delete-confirm', 'comment-delete'],
      [el, 'child', 'child-toggle'],
      [list, 'lists-remove-confirm', 'lists-remove'],
      [el, 'reopen-all-confirm', 'reopen-all-button'],
      [el, 'delete-confirm', 'delete'],
    ] as const
    for (const [scope, prompt, opener] of prompts) {
      const control = `tasks-detail-${prompt}-${prompt === 'child' && action === 'yes' ? 'confirm' : action}`
      const button = shown(scope, control)!
      expect(button, control).toBeTruthy()
      button.focus()
      if (action === 'yes') {
        for (const repeat of [true, false]) {
          const enter = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })
          button.dispatchEvent(enter)
          expect(enter.defaultPrevented, control).toBe(repeat)
        }
      }
      expect(escape(button, { isComposing: true })).toBe(false)
      expect(escape(button, { keyCode: 229 })).toBe(false)
      await flush()
      expect(document.activeElement).toBe(button)
      expect(escape(button)).toBe(true)
      await flush()
      expect(shown(scope, control)).toBeNull()
      expect(document.activeElement).toBe(shown(scope, `tasks-detail-${opener}`))
      expect((shown(first, 'tasks-detail-comment-edit-input') as HTMLTextAreaElement).value).toBe('unfinished edit')
      expect((shown(el, 'tasks-detail-comment-input') as HTMLTextAreaElement).value).toBe('new draft')
    }
    expectNoWrite()
    expect(h_.deleteComment).not.toHaveBeenCalled()
    expect(h_.deleteTask).not.toHaveBeenCalled()
    expect(h_.removeTaskFromList).not.toHaveBeenCalled()
  })

  it('Escape leaves confirmations open while a detail request is pending', async () => {
    const el = await mountChildren([anyRow])
    h_.getTask.mockResolvedValueOnce(detail({ ...anyRow, assignees: [other] }))
    toggle(el).click()
    await flush()
    clickOn(el, 'tasks-detail-delete')
    await flush()
    const pending = deferred<unknown>()
    h_.deleteTask.mockReturnValue(pending.promise)
    const yes = shown(el, 'tasks-detail-delete-confirm-yes')!
    expect(document.activeElement).toBe(yes)
    expect(yes.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, cancelable: true }))).toBe(false)
    yes.click()
    escape(yes)
    await flush()
    escape(shown(el, 'tasks-detail-child-confirm')!)
    await flush()
    expect(shown(el, 'tasks-detail-delete-confirm-yes')).toBe(yes)
    expect(shown(el, 'tasks-detail-child-confirm')).toBeTruthy()
    pending.resolve({ kind: 'forbidden' })
    await flush()
  })

  it.each(['open', 'done'] as const)('confirms the any-mode effect for %s, then uses a fresh read and only self for reopen', async (status) => {
    const child = { ...anyRow, status }
    const el = await mountChildren([child])
    const check = { ...child, assignees: [mine, other] }
    h_.getTask.mockResolvedValueOnce(detail(check)).mockResolvedValueOnce(detail({ ...check, version: 7 }))
      .mockResolvedValueOnce(parent([{ ...child, status: status === 'open' ? 'done' : 'open' }]))
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: true })
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    toggle(el).click()
    await flush()
    expectNoWrite()
    expect(reads()).toEqual(['t1', 'c1'])
    const button = shown(el, 'tasks-detail-child-confirm')!
    const prompt = document.getElementById(button.getAttribute('aria-describedby')!)!
    expect(prompt.textContent).toContain(status === 'open' ? '完成所有负责人的部分' : '重启所有负责人的部分')
    isZh.value = false
    await flush()
    expect(prompt.textContent).toContain(status === 'open' ? "complete every assignee's part" : "reopen every assignee's part")
    button.click()
    await flush()
    expect(reads()).toEqual(['t1', 'c1', 'c1', 't1'])
    const assertSession = h_.getTask.mock.calls[2][1]
    expect(assertSession).toEqual(expect.any(Function))
    if (status === 'open') {
      expect(h_.completeTask.mock.calls).toEqual([['c1', { pending: { version: 7, completionMode: 'any' }, wholeTaskConfirmed: true, assertSession }]])
      expect(h_.reopenTask).not.toHaveBeenCalled()
    } else {
      expect(h_.reopenTask.mock.calls).toEqual([['c1', 'self', assertSession, true]])
      expect(h_.completeTask).not.toHaveBeenCalled()
    }
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(message(el).textContent).toContain(status === 'open' ? 'Subtask completed' : 'Subtask reopened')
  })

  it('rechecks the clicked row on confirmation and refuses a changed status', async () => {
    const clicked = { ...anyRow }
    const el = await mountChildren([clicked])
    h_.getTask.mockResolvedValueOnce(detail({ ...anyRow, assignees: [other] }))
      .mockResolvedValueOnce(detail({ ...anyRow, status: 'done' }))
    toggle(el).click()
    await flush()
    clicked.status = 'done'
    clickOn(el, 'tasks-detail-child-confirm')
    await flush()
    expectNoWrite()
    expect(reads()).toEqual(['t1', 'c1', 'c1', 't1'])
    expect(message(el).textContent).toContain('请重新核对')
  })

  it('reopens only my all-mode part without confirmation and leaves focus where I moved it', async () => {
    const child: TaskChildFixture = { ...row, status: 'done' }
    const el = await mountChildren([child])
    const reload = deferred<unknown>()
    h_.getTask.mockResolvedValueOnce(detail({ ...child, assignees: [{ ...mine, completedAt }, { ...other, completedAt }] }))
      .mockReturnValueOnce(reload.promise)
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    toggle(el).click()
    expect(toggle(el).checked).toBe(true)
    await flush()
    expect(h_.reopenTask.mock.calls).toEqual([['c1', 'self', h_.getTask.mock.calls[1][1], false]])
    expect(shown(el, 'tasks-detail-loading')).toBeNull()
    expect(toggle(el).disabled).toBe(true)
    const back = shown(el, 'tasks-detail-back-link')!
    back.focus()
    reload.resolve(parent([row]))
    await flush()
    expect(toggle(el).checked).toBe(false)
    expect(document.activeElement).toBe(back)
    expect(message(el).textContent).toContain('子任务已重启')
  })

  it.each([409, 0, 500, 200])('only reloads after write status %s, never retries unconditionally', async (status) => {
    const el = await mountChildren()
    h_.getTask.mockResolvedValueOnce(detail({ assignees: [mine] }))
    h_.completeTask.mockResolvedValue({ kind: 'error', status })
    toggle(el).click()
    await flush()
    expect(h_.completeTask).toHaveBeenCalledTimes(1)
    expect(h_.completeTask.mock.calls[0][1].pending).toEqual({ version: 4, completionMode: 'all' })
    expect(h_.reopenTask).not.toHaveBeenCalled()
    expect(reads()).toEqual(['t1', 'c1', 't1'])
    expect(message(el).getAttribute('role')).toBe('alert')
    expect(message(el).textContent).toContain(status === 409 ? '请重新核对' : '结果未知，请核对')
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it.each(['forbidden', 'not_found', 'org_missing'])('uses the existing %s write landing and reloads only on 404', async (kind) => {
    const el = await mountChildren()
    h_.getTask.mockResolvedValueOnce(detail())
    h_.completeTask.mockResolvedValue({ kind })
    toggle(el).click()
    await flush()
    expect(shown(el, kind === 'org_missing' ? 'tasks-view-org-missing' : 'tasks-action-error')).toBeTruthy()
    expect(reads()).toEqual(kind === 'not_found' ? ['t1', 'c1', 't1'] : ['t1', 'c1'])
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it.each([true, false])('retries only the parent read after refresh failure (accepted: %s)', async (accepted) => {
    const el = await mountChildren()
    h_.getTask.mockResolvedValueOnce(detail()).mockResolvedValueOnce({ kind: 'error' })
    h_.completeTask.mockResolvedValue(accepted ? { kind: 'ok', done: true } : { kind: 'error', status: 0 })
    toggle(el).click()
    await flush()
    expect(shown(el, 'tasks-detail-error')).toBeTruthy()
    const failure = shown(el, 'tasks-detail-child-refresh-error')!
    expect(failure.getAttribute('role')).toBe('alert')
    expect(failure.textContent).toContain(accepted ? '操作已受理，刷新失败' : '结果未知，刷新失败')
    if (!accepted) expect(failure.textContent).not.toContain('已受理')
    isZh.value = false
    await flush()
    expect(failure.textContent).toContain(accepted ? 'action was accepted' : 'result is unknown')
    clickOn(el, 'tasks-detail-child-retry')
    await flush()
    expect(reads()).toEqual(['t1', 'c1', 't1', 't1'])
    expect(h_.completeTask).toHaveBeenCalledTimes(1)
    expect(h_.reopenTask).not.toHaveBeenCalled()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(accepted ? 1 : 0)
    expect(shown(el, 'tasks-detail-child-refresh-error')).toBeNull()
    expect(message(el).getAttribute('role')).toBe(accepted ? 'status' : 'alert')
    expect(document.activeElement).toBe(toggle(el))
  })

  it('leaves the comment box alone while a subtask is completed and the parent is read again', async () => {
    const el = await mountChildren()
    const write = deferred<unknown>()
    h_.getTask.mockResolvedValueOnce(detail()).mockResolvedValueOnce(parent([{ ...row, status: 'done' }]))
    h_.completeTask.mockReturnValue(write.promise)
    toggle(el).click()
    await flush()
    const comment = shown(el, 'tasks-detail-comment-input')!
    comment.focus()
    write.resolve({ kind: 'ok', done: true })
    await flush()
    expect(toggle(el).checked).toBe(true)
    expect(shown(el, 'tasks-detail-comment-input')).toBe(comment)
    expect(document.activeElement).toBe(comment)
  })

  it('shows the any-mode confirmation without taking focus from the comment box', async () => {
    const el = await mountChildren([anyRow])
    const check = deferred<unknown>()
    h_.getTask.mockReturnValueOnce(check.promise)
    toggle(el).click()
    await flush()
    const comment = shown(el, 'tasks-detail-comment-input')!
    comment.focus()
    check.resolve(detail({ ...anyRow, assignees: [mine, other] }))
    await flush()
    expect(shown(el, 'tasks-detail-child-confirm')).toBeTruthy()
    expect(document.activeElement).toBe(comment)
    expectNoWrite()
  })

  it.each([false, true])('does not claim a reopen that left the subtask done (after a retry: %s)', async (retry) => {
    const child: TaskChildFixture = { ...row, status: 'done' }
    const el = await mountChildren([child])
    h_.getTask.mockResolvedValueOnce(detail({ ...child, assignees: [{ ...mine, completedAt }] }))
    if (retry) h_.getTask.mockResolvedValueOnce({ kind: 'error' })
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    toggle(el).click()
    await flush()
    if (retry) {
      clickOn(el, 'tasks-detail-child-retry')
      await flush()
    }
    expect(message(el).textContent).toContain('子任务仍是已完成状态')
  })

  it('drops the message and an open confirmation when another parent action reads the task again', async () => {
    const second = { ...anyRow, id: 'c2' }
    const el = await mountChildren([row, second])
    h_.getTask.mockResolvedValueOnce(detail()).mockResolvedValueOnce(parent([{ ...row, status: 'done' }, second]))
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: true })
    toggle(el).click()
    await flush()
    expect(message(el).textContent).toContain('子任务已完成')
    h_.setParent.mockResolvedValue({ kind: 'ok', id: 't1', parentId: 'p1', depth: 1 })
    const reparent = async () => {
      const input = shown(el, 'tasks-detail-set-parent-input') as HTMLInputElement
      input.value = 'p1'
      input.dispatchEvent(new Event('input'))
      await flush()
      clickOn(el, 'tasks-detail-set-parent-submit')
      await flush()
    }
    await reparent()
    expect(shown(el, 'tasks-detail-child-message')).toBeNull()
    h_.getTask.mockResolvedValueOnce(detail({ ...second, assignees: [mine, other] }))
    ;(shownAll(el, 'tasks-detail-child-toggle')[1] as HTMLInputElement).click()
    await flush()
    expect(shown(el, 'tasks-detail-child-confirm')).toBeTruthy()
    await reparent()
    expect(shown(el, 'tasks-detail-child-confirm')).toBeNull()
  })

  it('claims nothing about a reopen until the parent has been read again', async () => {
    const child: TaskChildFixture = { ...row, status: 'done' }
    const el = await mountChildren([child])
    const reload = deferred<unknown>()
    h_.getTask.mockResolvedValueOnce(detail({ ...child, assignees: [{ ...mine, completedAt }] })).mockReturnValueOnce(reload.promise)
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    toggle(el).click()
    await flush()
    expect(h_.reopenTask).toHaveBeenCalledTimes(1)
    expect(shown(el, 'tasks-detail-child-message')).toBeNull()
    reload.resolve(parent([child]))
    await flush()
    expect(message(el).textContent).toContain('子任务仍是已完成状态')
  })

  it.each([
    [false, 'done', '子任务已完成'], [false, 'open', '你的部分已完成'], [true, 'open', '子任务仍在进行中'], [true, 'done', '子任务已完成'],
  ] as const)('after a late retry the message follows the row (completed: %s, row now %s)', async (done, status, copy) => {
    const el = await mountChildren()
    h_.getTask.mockResolvedValueOnce(detail({ assignees: [mine, other] })).mockResolvedValueOnce({ kind: 'error' })
      .mockResolvedValueOnce(parent([{ ...row, status }]))
    h_.completeTask.mockResolvedValue({ kind: 'ok', done })
    toggle(el).click()
    await flush()
    clickOn(el, 'tasks-detail-child-retry')
    await flush()
    expect(toggle(el).checked).toBe(status === 'done')
    expect(message(el).textContent).toContain(copy)
  })

  it('says a reopened subtask is no longer available when the late retry does not list it', async () => {
    const child: TaskChildFixture = { ...row, status: 'done' }
    const el = await mountChildren([child])
    h_.getTask.mockResolvedValueOnce(detail({ ...child, assignees: [{ ...mine, completedAt }] })).mockResolvedValueOnce({ kind: 'error' })
      .mockResolvedValueOnce(parent([]))
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    toggle(el).click()
    await flush()
    clickOn(el, 'tasks-detail-child-retry')
    await flush()
    expect(shown(el, 'tasks-detail-children-empty')).toBeTruthy()
    expect(message(el).textContent).toBe('子任务已不可用')
    isZh.value = false
    await flush()
    expect(message(el).textContent).toBe('This subtask is no longer available.')
  })

  it('does not say my part is complete when the late retry reads an open any-mode subtask', async () => {
    const el = await mountChildren()
    h_.getTask.mockResolvedValueOnce(detail({ assignees: [mine, other] })).mockResolvedValueOnce({ kind: 'error' })
      .mockResolvedValueOnce(parent([anyRow]))
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: false })
    toggle(el).click()
    await flush()
    clickOn(el, 'tasks-detail-child-retry')
    await flush()
    expect(message(el).textContent).toContain('子任务仍在进行中')
  })

  it('a reopen whose first refresh failed is still reported once the row reads open', async () => {
    const child: TaskChildFixture = { ...row, status: 'done' }
    const el = await mountChildren([child])
    h_.getTask.mockResolvedValueOnce(detail({ ...child, assignees: [{ ...mine, completedAt }] })).mockResolvedValueOnce({ kind: 'error' })
      .mockResolvedValueOnce(parent([row]))
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    toggle(el).click()
    await flush()
    clickOn(el, 'tasks-detail-child-retry')
    await flush()
    expect(message(el).textContent).toContain('子任务已重启')
  })

  it('does not take focus when the box being typed in goes away with the reload', async () => {
    const el = await mountChildren()
    const reload = deferred<unknown>()
    h_.getTask.mockResolvedValueOnce(detail()).mockReturnValueOnce(reload.promise)
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: true })
    toggle(el).click()
    await flush()
    shown(el, 'tasks-detail-comment-input')!.focus()
    const next = parent([{ ...row, status: 'done' }])
    reload.resolve({ ...next, task: { ...next.task, canComment: false } })
    await flush()
    expect(shown(el, 'tasks-detail-comment-input')).toBeNull()
    expect(document.activeElement).toBe(document.body)
  })

  it('does not take focus when the other subtask the viewer went to goes away with the reload', async () => {
    const second = { ...row, id: 'c2' }
    const el = await mountChildren([row, second])
    const reload = deferred<unknown>()
    h_.getTask.mockResolvedValueOnce(detail()).mockReturnValueOnce(reload.promise)
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: true })
    toggle(el).focus()
    toggle(el).click()
    await flush()
    const link = shownAll(el, 'tasks-detail-child')[1].querySelector('a')!
    link.focus()
    reload.resolve(parent([{ ...row, status: 'done' }]))
    await flush()
    expect(link.isConnected).toBe(false)
    expect(document.activeElement).toBe(document.body)
  })

  it('leaves no focus listener on the document after an action the viewer walked away from', async () => {
    const added = vi.spyOn(document, 'addEventListener')
    const removed = vi.spyOn(document, 'removeEventListener')
    try {
      const el = await mountChildren()
      h_.getTask.mockReturnValueOnce(new Promise(() => undefined))
      toggle(el).click()
      await router!.push('/tasks/t2')
      await flush()
      app!.unmount()
      app = null
      const focusin = (calls: unknown[][]) => calls.filter(([type]) => type === 'focusin').map(([, listener]) => listener)
      expect(focusin(added.mock.calls)).toHaveLength(2)
      expect(focusin(removed.mock.calls)).toEqual(expect.arrayContaining(focusin(added.mock.calls)))
    } finally {
      added.mockRestore()
      removed.mockRestore()
    }
  })

  it('keeps a subtask alert on the page, not announced again, while a comment is posted', async () => {
    const el = await mountChildren()
    h_.getTask.mockResolvedValueOnce({ kind: 'error' })
    toggle(el).click()
    await flush()
    const alert = message(el)
    expect(alert.getAttribute('role')).toBe('alert')
    const post = deferred<unknown>()
    h_.createComment.mockReturnValue(post.promise)
    const input = shown(el, 'tasks-detail-comment-input') as HTMLTextAreaElement
    input.value = 'hello'
    input.dispatchEvent(new Event('input'))
    clickOn(el, 'tasks-detail-comment-submit')
    await flush()
    expect(h_.createComment).toHaveBeenCalledTimes(1)
    expect(message(el)).toBe(alert)
    post.resolve({ kind: 'ok', comment: comment() })
    await flush()
    expect(message(el)).toBe(alert)
  })

  it('names the subtask, and its place among equal titles, on the confirm button', async () => {
    const second = { ...anyRow, id: 'c2' }
    const el = await mountChildren([anyRow, second])
    h_.getTask.mockResolvedValueOnce(detail({ ...second, assignees: [other] }))
    toggle(shownAll(el, 'tasks-detail-child')[1]).click()
    await flush()
    const confirm = shown(el, 'tasks-detail-child-confirm')!
    expect(confirm.getAttribute('aria-label')).toBe('确认完成 完成子任务「Pack」（第 2 项）')
    isZh.value = false
    await flush()
    expect(confirm.getAttribute('aria-label')).toBe('Confirm completion Complete subtask "Pack" (item 2)')
  })

  it('reads the parent title again after a subtask action and keeps the old one meanwhile', async () => {
    h_.getCurrentUserId.mockResolvedValue('u1')
    const own = (over: Partial<TaskDetailFixture>) => ({ kind: 'ok', task: taskDetail({ parentId: 'p1', depth: 1, children: [row], ...over }) })
    const above = (title: string) => ({ kind: 'ok', task: taskDetail({ id: 'p1', title }) })
    const title = deferred<unknown>()
    h_.getTask.mockResolvedValueOnce(own({})).mockResolvedValueOnce(above('Old name')).mockResolvedValueOnce(detail())
      .mockResolvedValueOnce(own({ children: [{ ...row, status: 'done' }] })).mockReturnValueOnce(title.promise)
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: true })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-parent-link')?.textContent).toBe('Old name')
    toggle(el).click()
    await flush()
    expect(reads()).toEqual(['t1', 'p1', 'c1', 't1', 'p1'])
    expect(shown(el, 'tasks-detail-parent-link')?.textContent).toBe('Old name')
    title.resolve(above('New name'))
    await flush()
    expect(shown(el, 'tasks-detail-parent-link')?.textContent).toBe('New name')
  })

  it.each([['forbidden', 'p1', false], ['not_found', 'p1', false], ['error', 'Old name', true]] as const)(
    'a parent title already shown and then read again as %s shows %s (retry: %s)',
    async (kind, text, retry) => {
      const own = () => ({ kind: 'ok', task: taskDetail({ parentId: 'p1', depth: 1, children: [row] }) })
      h_.getTask.mockResolvedValueOnce(own()).mockResolvedValueOnce({ kind: 'ok', task: taskDetail({ id: 'p1', title: 'Old name' }) })
        .mockResolvedValueOnce(detail({ title: 'Renamed' })).mockResolvedValueOnce(own()).mockResolvedValueOnce({ kind })
      const el = await mountAt('/tasks/t1')
      const link = shown(el, 'tasks-detail-parent-link')!
      expect(link.textContent).toBe('Old name')
      toggle(el).click()
      await flush()
      expect(reads()).toEqual(['t1', 'p1', 'c1', 't1', 'p1'])
      expect(shown(el, 'tasks-detail-parent-link')).toBe(link)
      expect(link.textContent).toBe(text)
      expect(shown(el, 'tasks-detail-parent-retry') !== null).toBe(retry)
    },
  )

  it('drops the retry when the parent is gone by then', async () => {
    const el = await mountChildren()
    h_.getTask.mockResolvedValueOnce(detail()).mockResolvedValueOnce({ kind: 'error' }).mockResolvedValueOnce({ kind: 'not_found' })
    h_.completeTask.mockResolvedValue({ kind: 'ok', done: true })
    toggle(el).click()
    await flush()
    clickOn(el, 'tasks-detail-child-retry')
    await flush()
    expect(shown(el, 'tasks-detail-not-found')).toBeTruthy()
    expect(shown(el, 'tasks-detail-child-refresh-error')).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------
// Assignees / completion mode (§3.3, §3.4)
// ---------------------------------------------------------------------------------------------

describe('TasksView detail — assignee replacement', () => {
  const replace = 'tasks-detail-assignee-replace'
  const yes = 'tasks-detail-membership-confirm-yes'
  const prompt = 'tasks-detail-membership-prompt'
  const notice = 'tasks-detail-membership-notice'
  const error = 'tasks-detail-membership-error'
  const picker = 'task-people-picker'
  const done = [
    { userId: 'u1', completedAt: '2026-09-28T08:00:00Z' },
    { userId: 'u2', completedAt: '2026-09-28T09:30:00Z' },
  ]
  const old = { userId: 'u3', completedAt: null }
  const next = { userId: 'u4', completedAt: null }
  const updated = () => taskDetail({ assignees: [...done, next] })
  const rows = (el: HTMLElement) => shownAll(el, 'tasks-detail-assignee').map(row => row.dataset.assigneeId)
  const check = (el: HTMLElement, id: string) => el.querySelector<HTMLInputElement>(`[data-person-id="${id}"] input`)!

  beforeEach(() => {
    vi.useFakeTimers()
    h_.getCurrentUserId.mockResolvedValue('u1')
    h_.getTask.mockImplementation(async (id: string) => ({ kind: 'ok', task: taskDetail({ id, assignees: [...done, old] }) }))
    h_.getTaskPeople.mockResolvedValue({ kind: 'ok', people: new Map([['u3', { name: 'Alex', status: 'inactive' }]]) })
    h_.searchPeople.mockResolvedValue({
      kind: 'ok', hasMore: false, requiresQuery: false,
      items: ['u1', 'u2', 'u3', 'u4', 'u5', 'u6'].map(id => ({ id, name: id === 'u4' ? 'Sam' : id, detail: '', canUseTasks: id !== 'u6' })),
    })
  })
  afterEach(() => { vi.useRealTimers() })

  async function search(el: HTMLElement, term = 'a'): Promise<void> {
    typeInto(el, 'task-people-picker-search', term)
    await vi.advanceTimersByTimeAsync(300)
    await flush()
  }

  async function pick(el: HTMLElement, confirm = true): Promise<void> {
    clickOn(el, replace)
    await flush()
    await search(el)
    check(el, 'u4').click()
    await flush()
    if (confirm) {
      clickOn(el, 'task-people-picker-confirm')
      await flush()
      expect(shown(el, yes)).toBeTruthy()
    }
    expect(h_.replaceAssignee).not.toHaveBeenCalled()
  }

  it.each([
    ['manager', 'open', false, true, true],
    ['list editor', 'open', true, false, false],
    ['legacy editor', 'open', true, undefined, true],
    ['legacy reader', 'open', false, undefined, false],
    ['done task', 'done', true, true, false],
  ] as const)('offers only unfinished rows for the %s', async (_case, status, canEdit, canManageMembers, visible) => {
    const task = { ...taskDetail({ status, assignees: [...done, old] }), canEdit, canManageMembers }
    h_.getTask.mockResolvedValue({ kind: 'ok', task })
    const el = await mountAt('/tasks/t1')
    expect(shownAll(el, replace).map(button => button.closest('li')?.dataset.assigneeId)).toEqual(visible ? ['u3'] : [])
    expect(shownAll(el, 'tasks-detail-assignee-remove')).toHaveLength((canManageMembers ?? canEdit) ? 3 : 0)
  })

  it('warns while the switched viewer is unknown and after revalidation fails', async () => {
    const previous = localStorage.getItem('auth_token')
    const viewer = deferred<string | null>()
    try {
      const el = await mountAt('/tasks/t1')
      h_.getCurrentUserId.mockReturnValueOnce(viewer.promise)
      localStorage.setItem('auth_token', 'switched-viewer')
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      await flush()
      expect(h_.getTask).toHaveBeenCalledTimes(2)
      await pick(el)
      expect(shown(el, prompt)?.textContent).toContain('你可能无法再查看此任务')
      viewer.resolve(null)
      await flush()
      expect(shown(el, prompt)?.textContent).toContain('你可能无法再查看此任务')
      h_.replaceAssignee.mockResolvedValue({ kind: 'forbidden' })
      typeInto(el, 'tasks-detail-comment-input', 'draft')
      clickOn(el, yes)
      await flush()
      expect(shown(el, 'tasks-description-continue')).toBeTruthy()
      expect(h_.replaceAssignee).not.toHaveBeenCalled()
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it.each(['replace', 'add follower'])('recovers an edited comment after a failed member reread (%s)', async action => {
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment()], total: 1 })
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    typeInto(el, 'tasks-detail-comment-edit-input', 'unfinished edit')
    h_.getTask.mockResolvedValueOnce({ kind: 'error', status: 500 })
    if (action === 'replace') {
      h_.replaceAssignee.mockResolvedValue({ kind: 'ok', task: updated() })
      await pick(el)
      clickOn(el, yes)
    } else {
      h_.addFollower.mockResolvedValue({ kind: 'ok', task: { followers: ['f1'] } })
      typeInto(el, 'tasks-detail-add-follower-input', 'f1')
      submitForm(el, 'tasks-detail-add-follower-form')
    }
    await flush()
    expect(shown(el, 'tasks-detail-error')).toBeTruthy()
    const leave = router!.push('/tasks')
    await flush(30)
    clickOn(el, 'tasks-description-continue')
    await leave
    await flush()
    expect(shown(el, 'tasks-detail-retry')).toBeTruthy()
    clickOn(el, 'tasks-detail-retry')
    await flush()
    expect((shown(el, 'tasks-detail-comment-edit-input') as HTMLTextAreaElement).value).toBe('unfinished edit')
    expect(unloadPrevented()).toBe(true)
    expect(h_.listComments).toHaveBeenCalledTimes(1)
  })

  it('limits the assignee picker to one eligible outsider across searches and resets on cancel', async () => {
    const el = await mountAt('/tasks/t1')
    await pick(el, false)
    expect(shown(el, picker)?.getAttribute('aria-label')).toBe('选择接手人')
    for (const id of ['u1', 'u2', 'u3', 'u5', 'u6']) expect(check(el, id).disabled).toBe(true)
    check(el, 'u4').click()
    await flush()
    for (const id of ['u1', 'u2', 'u3', 'u6']) expect(check(el, id).disabled).toBe(true)
    expect(check(el, 'u5').disabled).toBe(false)
    check(el, 'u4').click()
    h_.searchPeople.mockResolvedValueOnce({ kind: 'ok', items: [{ id: 'u7', name: 'May', canUseTasks: true }] })
    await search(el, 'May')
    expect(check(el, 'u7').disabled).toBe(true)
    clickOn(el, 'task-people-picker-cancel')
    await flush()
    expect(document.activeElement).toBe(shown(el, replace))
    expect(shown(el, yes)).toBeNull()
    clickOn(el, 'tasks-detail-pick-assignee')
    await flush()
    await search(el)
    expect(check(el, 'u3').disabled).toBe(false)
    expect(h_.addAssignee).not.toHaveBeenCalled()
  })

  it('names the handoff, guards Enter and double clicks, and cancels back to the row', async () => {
    const el = await mountAt('/tasks/t1')
    const opener = shown(el, replace)!
    expect(opener.textContent).toBe('换人')
    expect(opener.getAttribute('aria-label')).toBe('换人，原负责人「Alex」')
    await pick(el)
    expect(shown(el, prompt)?.textContent).toBe('把「Alex」未完成的部分交给「Sam」？')
    const button = shown(el, yes)!
    expect(button.getAttribute('aria-describedby')).toBe(shown(el, prompt)!.id)
    expect(document.activeElement).toBe(button)
    for (const control of [opener, button]) {
      const held = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
      control.dispatchEvent(held)
      expect(held.defaultPrevented).toBe(true)
    }
    isZh.value = false
    await flush()
    expect(opener.getAttribute('aria-label')).toBe('Replace assignee "Alex"')
    expect(shown(el, prompt)?.textContent).toBe('Transfer unfinished work from "Alex" to "Sam"?')
    vi.advanceTimersByTime(1)
    button.dispatchEvent(new MouseEvent('click', { detail: 2 }))
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
    expect(document.activeElement).toBe(opener)
    await pick(el)
    clickOn(el, 'tasks-detail-membership-confirm-cancel')
    await flush()
    expect(document.activeElement).toBe(opener)
    expect(h_.replaceAssignee).not.toHaveBeenCalled()
    expect(h_.addAssignee).not.toHaveBeenCalled()
    expect(h_.removeAssignee).not.toHaveBeenCalled()
  })

  it('shows the returned roster before the reread and keeps both completion times and the draft', async () => {
    const el = await mountAt('/tasks/t1')
    const completed = () => shownAll(el, 'tasks-detail-assignee-status').slice(0, 2).map(row => row.textContent)
    const before = completed()
    const read = deferred<unknown>()
    h_.getTask.mockReturnValueOnce(read.promise)
    h_.replaceAssignee.mockResolvedValue({ kind: 'ok', task: updated() })
    typeInto(el, 'tasks-detail-comment-input', 'draft')
    await pick(el)
    const confirm = shown(el, yes)!
    confirm.click()
    confirm.click()
    await flush()
    expect(h_.replaceAssignee.mock.calls).toEqual([['t1', 'u3', 'u4']])
    expect(h_.addAssignee).not.toHaveBeenCalled()
    expect(h_.removeAssignee).not.toHaveBeenCalled()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(rows(el)).toEqual(['u1', 'u2', 'u4'])
    expect(completed()).toEqual(before)
    expect((shown(el, replace) as HTMLButtonElement).disabled).toBe(true)
    read.resolve({ kind: 'ok', task: { ...updated(), canManageMembers: false } })
    await flush()
    expect(shown(el, replace)).toBeNull()
    expect(shown(el, notice)?.textContent).toBe('已换人。')
    expect(shown(el, notice)?.parentElement?.getAttribute('role')).toBe('status')
    expect(document.activeElement).toBe(el.querySelector('[data-assignee-id="u4"]'))
    expect((shown(el, 'tasks-detail-comment-input') as HTMLTextAreaElement).value).toBe('draft')
    expect(unloadPrevented()).toBe(true)
    await discardAndGo(el, '/tasks')
  })

  it('does not take focus back after the viewer moved away', async () => {
    const el = await mountAt('/tasks/t1')
    const result = deferred<unknown>()
    h_.replaceAssignee.mockReturnValue(result.promise)
    h_.getTask.mockResolvedValue({ kind: 'ok', task: updated() })
    await pick(el)
    clickOn(el, yes)
    const other = shown(el, 'tasks-detail-back-link')!
    other.focus()
    other.blur()
    result.resolve({ kind: 'ok', task: updated() })
    await flush()
    expect(document.activeElement).toBe(document.body)
    expect(shown(el, notice)).toBeTruthy()
  })

  it('distinguishes identical names and allows long rows and prompts to wrap at 390 px', async () => {
    const name = 'Alex'.repeat(40)
    h_.getTaskPeople.mockResolvedValue({ kind: 'ok', people: new Map([['u3', { name, status: 'active' }]]) })
    h_.searchPeople.mockResolvedValue({ kind: 'ok', items: [{ id: 'u4', name, canUseTasks: true }] })
    const el = await mountAt('/tasks/t1')
    await pick(el)
    expect(shown(el, prompt)?.textContent).toBe(`把「${name} · u3」未完成的部分交给「${name} · u4」？`)
    const source = (await import('../src/views/tasks/TasksView.vue?raw')).default
    expect(source).toMatch(/@media \(max-width: 720px\)[\s\S]*?\.tasks-view__detail-assignee\s*\{[^}]*flex-wrap:\s*wrap;/)
    expect(source).toMatch(/\.tasks-view__detail-assignee-id\s*\{[^}]*overflow-wrap:\s*anywhere;/)
    expect(source).toMatch(/#tasks-detail-membership-prompt\s*\{[^}]*overflow-wrap:\s*anywhere;/)
    expect(source).toMatch(/#tasks-detail-membership-prompt\s*\{[^}]*flex-basis: 100%;[^}]*min-height: 2lh;/)
  })

  it.each([
    ['u4', 'b***', 'a***'],
    ['u5', 'b***', 'b***'],
    ['u5', 'a***', 'a*** · u5'],
  ])('keeps the selected namesake’s picker detail after another search (%s, %s)', async (id, second, expected) => {
    h_.searchPeople.mockResolvedValueOnce({ kind: 'ok', items: [
      { id: 'u4', name: 'Sam', detail: 'a***', canUseTasks: true },
      { id: 'u5', name: 'Sam', detail: second, canUseTasks: true },
    ] }).mockResolvedValueOnce({ kind: 'ok', items: [] })
    const el = await mountAt('/tasks/t1')
    clickOn(el, replace)
    await flush()
    await search(el, 'Sam')
    check(el, id).click()
    await search(el, 'May')
    clickOn(el, 'task-people-picker-confirm')
    await flush()
    expect(shown(el, prompt)?.textContent).toBe(`把「Alex」未完成的部分交给「Sam · ${expected}」？`)
  })

  it.each([
    ['after', 'b***', 'a***'],
    ['after', 'a***', 'a*** · u4'],
    ['before', 'a***', 'a*** · u4'],
  ])('remembers a namesake found %s selecting the replacement by id (%s)', async (when, detail, expected) => {
    const sam = { id: 'u4', name: 'Sam', detail: 'a***', canUseTasks: true }
    h_.searchPeople.mockImplementation(async (term: string) => ({
      kind: 'ok', items: term === 'Sam' ? [sam, { ...sam, id: 'u5', detail }] : [sam],
    }))
    const el = await mountAt('/tasks/t1')
    clickOn(el, replace)
    await flush()
    if (when === 'before') await search(el, 'Sam')
    await search(el, 'u4')
    check(el, 'u4').click()
    await flush()
    if (when === 'after') await search(el, 'Sam')
    clickOn(el, 'task-people-picker-confirm')
    await flush()
    expect(shown(el, prompt)?.textContent).toBe(`把「Alex」未完成的部分交给「Sam · ${expected}」？`)

    clickOn(el, 'tasks-detail-membership-confirm-cancel')
    await flush()
    await pick(el)
    expect(shown(el, prompt)?.textContent).toBe('把「Alex」未完成的部分交给「Sam」？')
  })

  it.each([
    ['Sam', 'Sam · a***'],
    ['May', 'Sam'],
  ])('adds the picker detail only for a namesake on the roster (%s)', async (other, expected) => {
    h_.getTaskPeople.mockResolvedValue({ kind: 'ok', people: new Map([
      ['u2', { name: other, status: 'active' }],
      ['u3', { name: 'Alex', status: 'active' }],
    ]) })
    h_.searchPeople.mockResolvedValue({ kind: 'ok', items: [{ id: 'u4', name: 'Sam', detail: 'a***', canUseTasks: true }] })
    const el = await mountAt('/tasks/t1')
    await pick(el)
    expect(shown(el, prompt)?.textContent).toBe(`把「Alex」未完成的部分交给「${expected}」？`)
  })

  it('keeps unsaved edits and the leave warning after a conflict refresh', async () => {
    const fields = { version: 1, description: 'old', startDate: null, startTime: null, remindAt: null }
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: { ...taskDetail({ assignees: [...done, old] }), ...fields } })
      .mockResolvedValue({ kind: 'ok', task: { ...updated(), ...fields, version: 2, description: 'changed' } })
    h_.replaceAssignee.mockResolvedValue({ kind: 'conflict', code: 'ASSIGNEES_CHANGED' })
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-editor-description', 'unsaved')
    await pick(el)
    clickOn(el, yes)
    await flush()
    expect((shown(el, 'tasks-detail-editor-description') as HTMLTextAreaElement).value).toBe('unsaved')
    expect(shown(el, 'tasks-detail-editor-server-updated')).toBeTruthy()
    expect(unloadPrevented()).toBe(true)
    await discardAndGo(el, '/tasks/t2')
  })

  it.each([
    ['picker', 'task'], ['confirmation', 'task'],
    ['picker', 'account'], ['confirmation', 'account'],
    ['picker', 'roster'], ['confirmation', 'roster'],
  ])('drops the %s when the %s changes', async (stage, change) => {
    const previous = localStorage.getItem('auth_token')
    try {
      const el = await mountAt('/tasks/t1')
      await pick(el, stage === 'confirmation')
      const stale = shown(el, stage === 'confirmation' ? yes : 'task-people-picker-confirm')!
      if (change === 'task') {
        await router!.push('/tasks/t2')
        await router!.push('/tasks/t1')
      } else if (change === 'account') {
        localStorage.setItem('auth_token', 'new-viewer')
        window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      } else {
        h_.addFollower.mockResolvedValue({ kind: 'ok', task: { followers: ['f1'] } })
        h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ assignees: [done[0], old] }) })
        typeInto(el, 'tasks-detail-add-follower-input', 'f1')
        submitForm(el, 'tasks-detail-add-follower-form')
      }
      await flush()
      expect(h_.getTask.mock.calls.length).toBeGreaterThan(1)
      expect(shown(el, picker)).toBeNull()
      expect(shown(el, yes)).toBeNull()
      stale.click()
      await flush()
      expect(shown(el, yes)).toBeNull()
      expect(h_.replaceAssignee).not.toHaveBeenCalled()
      expect(h_.addAssignee).not.toHaveBeenCalled()
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('ignores a late success after leaving and returning to the same task', async () => {
    const el = await mountAt('/tasks/t1')
    const write = deferred<unknown>()
    h_.replaceAssignee.mockReturnValue(write.promise)
    await pick(el)
    clickOn(el, yes)
    await router!.push('/tasks/t2')
    await router!.push('/tasks/t1')
    await flush()
    write.resolve({ kind: 'ok', task: updated() })
    await flush()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(h_.getTask).toHaveBeenCalledTimes(3)
    expect(rows(el)).toEqual(['u1', 'u2', 'u3'])
    expect(shown(el, notice)).toBeNull()
  })

  it.each([
    ['ASSIGNEES_CHANGED', '负责人名单已变化，请核对后重新选择。'],
    ['ASSIGNEE_COMPLETED', '此人或任务已完成，不能换人。'],
  ])('rereads once without retry on %s', async (code, message) => {
    const el = await mountAt('/tasks/t1')
    h_.replaceAssignee.mockResolvedValue({ kind: 'conflict', code })
    const task = code === 'ASSIGNEES_CHANGED' ? updated() : taskDetail({ assignees: [...done, { ...old, completedAt: done[0].completedAt }] })
    h_.getTask.mockResolvedValue({ kind: 'ok', task })
    await pick(el)
    clickOn(el, yes)
    await flush()
    expect(shown(el, error)?.textContent).toBe(message)
    expect(shown(el, error)?.getAttribute('role')).toBe('alert')
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(shown(el, yes)).toBeNull()
    expect(el.querySelector('[data-assignee-id="u3"] [data-testid="tasks-detail-assignee-replace"]')).toBeNull()
    expect(h_.replaceAssignee).toHaveBeenCalledTimes(1)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it.each([
    ['INACTIVE_ORG_MEMBER', '该用户不在当前组织或已停用'],
    ['ASSIGNEE_TASK_ACCESS_REQUIRED', '对方还不能使用任务功能，请管理员先为其开通任务权限。'],
  ])('uses the add error for %s', async (code, message) => {
    const el = await mountAt('/tasks/t1')
    h_.replaceAssignee.mockResolvedValue({ kind: 'validation', code })
    await pick(el)
    clickOn(el, yes)
    await flush()
    expect(shown(el, error)?.textContent).toBe(message)
    expect(h_.getTask).toHaveBeenCalledTimes(1)
    expect(rows(el)).toEqual(['u1', 'u2', 'u3'])
    expect(shown(el, notice)).toBeNull()
  })

  it.each([0, 200, 503])('uses the reread roster for an uncertain result (%i)', async (status) => {
    const el = await mountAt('/tasks/t1')
    h_.replaceAssignee.mockResolvedValue({ kind: 'error', status })
    if (status !== 503) h_.getTask.mockResolvedValue({ kind: 'ok', task: updated() })
    await pick(el)
    clickOn(el, yes)
    await flush()
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(rows(el)).toEqual(['u1', 'u2', status === 503 ? 'u3' : 'u4'])
    expect(shown(el, error)?.textContent).toBe('未收到明确的换人结果，请核对负责人名单。')
    expect(shown(el, notice)).toBeNull()
    expect(h_.replaceAssignee).toHaveBeenCalledTimes(1)
  })

  it.each(['ok', 'not_found', 'forbidden', 'error'])('checks a replacement 404 against a fresh detail (%s)', async kind => {
    const el = await mountAt('/tasks/t1')
    h_.replaceAssignee.mockResolvedValue({ kind: 'not_found' })
    const read = deferred<unknown>()
    h_.getTask.mockReturnValueOnce(read.promise)
    await pick(el)
    clickOn(el, yes)
    await flush()
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(shown(el, error)).toBeNull()
    read.resolve({ kind, task: taskDetail({ assignees: [...done, old] }) })
    await flush()
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    if (kind === 'ok') {
      expect(shown(el, error)?.textContent).toBe('当前服务版本不支持换人，请分别添加和移除')
      expect(shown(el, 'tasks-detail-not-found')).toBeNull()
      expect(shown(el, 'tasks-action-error')).toBeNull()
      isZh.value = false
      await flush()
      expect(shown(el, error)?.textContent).toContain('Add and remove them separately')
    } else {
      expect(shown(el, `tasks-detail-${kind.replace('_', '-')}`)).toBeTruthy()
      expect(el.textContent).not.toContain('当前服务版本')
    }
    expect(h_.addAssignee).not.toHaveBeenCalled()
    expect(h_.removeAssignee).not.toHaveBeenCalled()
    expect(h_.replaceAssignee).toHaveBeenCalledTimes(1)
  })

  it.each(['not_found', 'forbidden'])('warns before replacing myself and drops inaccessible detail (%s)', async kind => {
    h_.getCurrentUserId.mockResolvedValue('u3')
    const el = await mountAt('/tasks/t1')
    h_.replaceAssignee.mockResolvedValue({ kind: 'ok', task: updated() })
    h_.getTask.mockResolvedValue({ kind })
    typeInto(el, 'tasks-detail-comment-input', 'draft')
    await pick(el)
    expect(shown(el, prompt)?.textContent).toContain('换掉自己后，你可能无法再查看此任务。请先保存更改。')
    clickOn(el, yes)
    await flush()
    expect(h_.replaceAssignee).not.toHaveBeenCalled()
    clickOn(el, 'tasks-description-continue')
    await flush()
    expect((shown(el, 'tasks-detail-comment-input') as HTMLTextAreaElement).value).toBe('draft')
    await pick(el)
    clickOn(el, yes)
    await flush()
    expect(h_.replaceAssignee).not.toHaveBeenCalled()
    clickOn(el, 'tasks-description-discard')
    await flush()
    expect(h_.replaceAssignee).toHaveBeenCalledTimes(1)
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    expect(shown(el, 'tasks-detail')).toBeNull()
    expect(shown(el, `tasks-detail-${kind.replace('_', '-')}`)).toBeTruthy()
    expect((shown(el, 'tasks-detail-comment-draft') as HTMLTextAreaElement).value).toBe('draft')
    expect(unloadPrevented()).toBe(true)
    expect(el.textContent).not.toContain('当前服务版本')
  })
})

describe('TasksView detail — assignees and completion mode', () => {
  const done = { userId: 'u1', completedAt: '2026-09-28T00:00:00.000Z' }
  const pending = { userId: 'u2', completedAt: null }
  const confirm = 'tasks-detail-membership-confirm-yes'
  const cancel = 'tasks-detail-membership-confirm-cancel'
  const prompt = 'tasks-detail-membership-prompt'
  const notice = 'tasks-detail-membership-notice'
  const select = 'tasks-detail-completion-mode-select'
  const remove = 'tasks-detail-assignee-remove'

  function switchTo(el: HTMLElement, mode: 'any' | 'all'): void {
    const control = shown(el, select) as HTMLSelectElement
    control.value = mode
    control.dispatchEvent(new Event('change'))
  }

  it.each(['mode', 'remove'])('announces unexpected completion after %s without a preflight read', async (action) => {
    const original = taskDetail({ assignees: [{ ...done, completedAt: null }, pending] })
    const updated = taskDetail({ status: 'done', completionMode: action === 'mode' ? 'any' : 'all', assignees: [done] })
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: original }).mockResolvedValue({ kind: 'ok', task: updated })
    const write = action === 'mode' ? h_.setCompletionMode : h_.removeAssignee
    const result = deferred<unknown>()
    write.mockReturnValue(result.promise)
    const el = await mountAt('/tasks/t1')
    const live = shown(el, 'tasks-detail-membership-live')!
    expect(live.getAttribute('role')).toBe('status')
    if (action === 'mode') switchTo(el, 'any')
    else shownAll(el, remove)[1].click()
    await flush()
    expect(write).toHaveBeenCalledTimes(1)
    expect(h_.getTask).toHaveBeenCalledTimes(1)
    expect(shown(el, notice)).toBeNull()
    result.resolve({ kind: 'ok', task: updated })
    await flush()
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(shown(live, notice)?.textContent).toBe('整个任务已标记为完成。本次操作前后任务状态有变化，请核对。')
  })

  it('announces an unexpected reopen after adding by id and clears it on the next write', async () => {
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: taskDetail({ status: 'done', completionMode: 'any' }) })
      .mockResolvedValue({ kind: 'ok', task: taskDetail({ assignees: [pending] }) })
    h_.addAssignee.mockResolvedValue({ kind: 'ok', task: taskDetail({ assignees: [pending] }) })
    h_.completeTask.mockResolvedValue({ kind: 'forbidden' })
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-add-assignee-input', 'u2')
    submitForm(el, 'tasks-detail-add-assignee-form')
    await flush()
    expect(shown(el, notice)?.textContent).toBe('任务已重新打开。本次操作前后任务状态有变化，请核对。')
    clickOn(el, 'tasks-detail-complete-button')
    await flush()
    expect(h_.completeTask).toHaveBeenCalledTimes(1)
    expect(shown(el, notice)).toBeNull()
  })

  it.each(['unchanged', 'failed refresh', 'confirmed'])('keeps the status notice silent after an add (%s)', async (scenario) => {
    const original = taskDetail({
      status: scenario === 'unchanged' ? 'open' : 'done',
      completionMode: scenario === 'failed refresh' ? 'any' : 'all',
      assignees: [scenario === 'unchanged' ? { ...done, completedAt: null } : done],
    })
    const updated = taskDetail({ assignees: [done, pending] })
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: original })
      .mockResolvedValue(scenario === 'failed refresh' ? { kind: 'error' } : { kind: 'ok', task: updated })
    h_.addAssignee.mockResolvedValue({ kind: 'ok', task: updated })
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-add-assignee-input', 'u2')
    submitForm(el, 'tasks-detail-add-assignee-form')
    await flush()
    if (scenario === 'confirmed') {
      clickOn(el, confirm)
      await flush()
    }
    expect(h_.addAssignee).toHaveBeenCalledTimes(1)
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(shown(el, notice)).toBeNull()
  })

  it.each(['mode', 'remove'] as const)('confirms whole-task completion before %s and returns focus only to its opener', async (action) => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ assignees: [done, pending] }) })
    const write = action === 'mode' ? h_.setCompletionMode : h_.removeAssignee
    write.mockResolvedValue({ kind: 'ok' })
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-delete')
    await flush()
    const opener = action === 'mode' ? shown(el, select)! : shownAll(el, remove)[1]
    const open = async () => {
      opener.focus()
      if (action === 'mode') switchTo(el, 'any')
      else opener.click()
      await flush()
      expect(write).not.toHaveBeenCalled()
      expect((shown(el, select) as HTMLSelectElement).value).toBe('all')
      expect(shown(el, prompt)?.textContent).toContain('这会把整个任务标记为完成')
      expect(shown(el, prompt)?.textContent).toContain(action === 'mode' ? '任一负责人完成' : 'u2')
      expect(document.activeElement).toBe(shown(el, confirm))
    }
    await open()
    const button = shown(el, confirm)!
    expect(button.getAttribute('aria-describedby')).toBe(shown(el, prompt)!.id)
    for (const repeat of [true, false]) {
      const enter = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })
      button.dispatchEvent(enter)
      expect(enter.defaultPrevented).toBe(repeat)
    }
    button.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', isComposing: true, bubbles: true }))
    await flush()
    expect(shown(el, confirm)).toBe(button)
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    button.dispatchEvent(escape)
    await flush()
    expect(escape.defaultPrevented).toBe(true)
    expect(shown(el, confirm)).toBeNull()
    expect(shown(el, 'tasks-detail-delete-confirm')).toBeTruthy()
    expect(document.activeElement).toBe(opener)
    await open()
    clickOn(el, cancel)
    await flush()
    expect(document.activeElement).toBe(opener)
    await open()
    clickOn(el, confirm)
    await flush()
    expect(write.mock.calls).toEqual([['t1', action === 'mode' ? 'any' : 'u2']])
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(shown(el, confirm)).toBeNull()
  })

  it.each([
    ['no completed row', 'open', 'all', [pending], 'any'],
    ['already done', 'done', 'all', [done], 'any'],
    ['any to all', 'done', 'any', [done, pending], 'all'],
    ['last row', 'open', 'all', [pending], 'remove'],
    ['another unfinished row', 'open', 'all', [done, pending, { userId: 'u3', completedAt: null }], 'remove'],
    ['any removal', 'open', 'any', [done, pending], 'remove'],
    ['done removal', 'done', 'all', [done, pending], 'remove'],
  ] as const)('writes immediately without a status change: %s', async (_case, status, completionMode, assignees, action) => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status, completionMode, assignees: [...assignees] }) })
    h_.removeAssignee.mockResolvedValue({ kind: 'ok' })
    h_.setCompletionMode.mockResolvedValue({ kind: 'ok' })
    const el = await mountAt('/tasks/t1')
    if (action === 'remove') shownAll(el, remove)[assignees.length - 1].click()
    else switchTo(el, action)
    await flush()
    expect(shown(el, prompt)).toBeNull()
    if (action === 'remove') expect(h_.removeAssignee).toHaveBeenCalledTimes(1)
    else expect(h_.setCompletionMode).toHaveBeenCalledWith('t1', action)
  })

  it.each(['mode', 'remove'] as const)('drops a stale %s confirmation after a detail refresh', async (action) => {
    const original = taskDetail({ assignees: [done, pending] })
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: original })
      .mockResolvedValueOnce({ kind: 'ok', task: taskDetail({ assignees: [{ ...done, completedAt: null }, pending] }) })
      .mockResolvedValue({ kind: 'ok', task: original })
    h_.addFollower.mockResolvedValue({ kind: 'ok', task: { followers: ['f1'] } })
    const el = await mountAt('/tasks/t1')
    if (action === 'mode') switchTo(el, 'any')
    else shownAll(el, remove)[1].click()
    await flush()
    expect(shown(el, confirm)).toBeTruthy()
    for (const id of ['f1', 'f2']) {
      typeInto(el, 'tasks-detail-add-follower-input', id)
      submitForm(el, 'tasks-detail-add-follower-form')
      await flush()
      expect(shown(el, confirm)).toBeNull()
    }
    expect(h_.getTask).toHaveBeenCalledTimes(3)
    expect(h_.setCompletionMode).not.toHaveBeenCalled()
    expect(h_.removeAssignee).not.toHaveBeenCalled()
  })

  it('does not carry a confirmation to another task with the same assignees', async () => {
    h_.getTask.mockImplementation(async (id: string) => ({ kind: 'ok', task: taskDetail({ id, assignees: [done, pending] }) }))
    const el = await mountAt('/tasks/t1')
    switchTo(el, 'any')
    await flush()
    expect(shown(el, confirm)).toBeTruthy()
    await router!.push('/tasks/t2')
    await flush()
    expect(shown(el, confirm)).toBeNull()
    expect(h_.setCompletionMode).not.toHaveBeenCalled()
  })

  it('confirms reopening for a new id and invalidates the old prompt on edit', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'done', assignees: [done] }) })
    h_.addAssignee.mockResolvedValue({ kind: 'ok' })
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-add-assignee-by-id-toggle')
    typeInto(el, 'tasks-detail-add-assignee-input', 'u2')
    await flush()
    clickOn(el, 'tasks-detail-add-assignee-submit')
    await flush()
    expect(shown(el, prompt)?.textContent).toContain('重新打开已完成的任务')
    expect(document.activeElement).toBe(shown(el, confirm))
    typeInto(el, 'tasks-detail-add-assignee-input', 'u3')
    await flush()
    expect(shown(el, confirm)).toBeNull()
    clickOn(el, 'tasks-detail-add-assignee-submit')
    await flush()
    expect(shown(el, prompt)?.textContent).toContain('u3')
    expect(h_.addAssignee).not.toHaveBeenCalled()
    clickOn(el, confirm)
    await flush()
    expect(h_.addAssignee.mock.calls).toEqual([['t1', 'u3']])
  })

  it('returns a cancelled keyboard add to the id input and drops the prompt when folded', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'done' }) })
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-add-assignee-by-id-toggle')
    await flush()
    const input = shown(el, 'tasks-detail-add-assignee-input')!
    input.focus()
    typeInto(el, 'tasks-detail-add-assignee-input', 'u2')
    submitForm(el, 'tasks-detail-add-assignee-form')
    await flush()
    clickOn(el, cancel)
    await flush()
    expect(document.activeElement).toBe(input)
    submitForm(el, 'tasks-detail-add-assignee-form')
    await flush()
    expect(shown(el, confirm)).toBeTruthy()
    clickOn(el, 'tasks-detail-add-assignee-by-id-toggle')
    await flush()
    expect(shown(el, confirm)).toBeNull()
    expect(h_.addAssignee).not.toHaveBeenCalled()
  })

  it.each([
    ['existing id', 'all', [done], 'u1'],
    ['any mode', 'any', [done], 'u2'],
    ['invalid id', 'all', [done], 'bad id'],
    ['full roster', 'all', Array.from({ length: 50 }, (_, i) => ({ ...done, userId: String(i) })), 'u2'],
  ] as const)('no reopen step for %s', async (_case, completionMode, assignees, id) => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ status: 'done', completionMode, assignees: [...assignees] }) })
    h_.addAssignee.mockResolvedValue({ kind: 'ok' })
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-add-assignee-input', id)
    submitForm(el, 'tasks-detail-add-assignee-form')
    await flush()
    expect(shown(el, confirm)).toBeNull()
    expect(h_.addAssignee).toHaveBeenCalledWith('t1', id)
  })

  it('adding an assignee calls addAssignee, reloads, notifies, and clears the input', async () => {
    h_.addAssignee.mockResolvedValue({ kind: 'ok', task: { id: 't1', status: 'open', completionMode: 'all', assignees: [{ userId: 'u9', completedAt: null }] } })
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: taskDetail() })
      .mockResolvedValue({ kind: 'ok', task: taskDetail({ assignees: [{ userId: 'u9', completedAt: null }] }) })
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-add-assignee-input') as HTMLInputElement
    input.value = 'u9'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-add-assignee-submit') as HTMLButtonElement).click()
    await flush()

    expect(h_.addAssignee).toHaveBeenCalledWith('t1', 'u9')
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(el.textContent).toContain('u9')
    expect((shown(el, 'tasks-detail-add-assignee-input') as HTMLInputElement).value).toBe('')
  })

  it('clicking remove on an assignee row calls removeAssignee with that row\'s userId', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ assignees: [{ userId: 'u1', completedAt: null }, { userId: 'u2', completedAt: null }] }) })
    h_.removeAssignee.mockResolvedValue({ kind: 'ok', task: { id: 't1', status: 'open', completionMode: 'all', assignees: [{ userId: 'u1', completedAt: null }] } })
    const el = await mountAt('/tasks/t1')

    const rows = shownAll(el, 'tasks-detail-assignee')
    ;(rows[1].querySelector('[data-testid="tasks-detail-assignee-remove"]') as HTMLButtonElement).click()
    await flush()

    expect(h_.removeAssignee).toHaveBeenCalledWith('t1', 'u2')
  })

  it('changing the completion-mode select calls setCompletionMode with the new mode', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ completionMode: 'all' }) })
    h_.setCompletionMode.mockResolvedValue({ kind: 'ok', task: { id: 't1', status: 'open', completionMode: 'any', assignees: [] } })
    const el = await mountAt('/tasks/t1')

    const select = shown(el, 'tasks-detail-completion-mode-select') as HTMLSelectElement
    select.value = 'any'
    select.dispatchEvent(new Event('change'))
    await flush()

    expect(h_.setCompletionMode).toHaveBeenCalledWith('t1', 'any')
  })

  it('selecting the SAME completion mode as current does not call setCompletionMode', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ completionMode: 'all' }) })
    const el = await mountAt('/tasks/t1')

    const select = shown(el, 'tasks-detail-completion-mode-select') as HTMLSelectElement
    select.value = 'all'
    select.dispatchEvent(new Event('change'))
    await flush()

    expect(h_.setCompletionMode).not.toHaveBeenCalled()
  })

  it('shows the exact 人数已达上限 message for a LIMIT validation on addAssignee', async () => {
    h_.addAssignee.mockResolvedValue({ kind: 'validation', code: 'LIMIT' })
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-add-assignee-input') as HTMLInputElement
    input.value = 'u9'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-add-assignee-submit') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-detail-membership-error')?.textContent).toBe('人数已达上限')
  })

  it('shows the exact 无效的用户 message for an INVALID_ASSIGNEES validation on addAssignee', async () => {
    h_.addAssignee.mockResolvedValue({ kind: 'validation', code: 'INVALID_ASSIGNEES' })
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-add-assignee-input') as HTMLInputElement
    input.value = 'bad id'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-add-assignee-submit') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-detail-membership-error')?.textContent).toBe('无效的用户')
  })

  it('shows the exact 无效的完成模式 message for an INVALID_MODE validation', async () => {
    h_.setCompletionMode.mockResolvedValue({ kind: 'validation', code: 'INVALID_MODE' })
    const el = await mountAt('/tasks/t1')

    const select = shown(el, 'tasks-detail-completion-mode-select') as HTMLSelectElement
    select.value = 'any'
    select.dispatchEvent(new Event('change'))
    await flush()

    expect(shown(el, 'tasks-detail-membership-error')?.textContent).toBe('无效的完成模式')
  })
})

// ---------------------------------------------------------------------------------------------
// Followers / leave (§3.5)
// ---------------------------------------------------------------------------------------------

describe('TasksView detail — reopen all during a refresh', () => {
  const task = {
    ...taskDetail({ status: 'done', assignees: [{ userId: 'u2', completedAt: '2026-10-10T10:00:00Z' }] }),
    version: 3, followers: ['u5'],
  }
  const prompt = 'tasks-detail-reopen-all-confirm'
  const opener = 'tasks-detail-reopen-all-button'

  async function openConfirm(button = opener) {
    h_.getTask.mockResolvedValue({ kind: 'ok', task })
    h_.addFollower.mockResolvedValue({ kind: 'ok', task: { followers: task.followers } })
    const el = await mountAt('/tasks/t1')
    clickOn(el, button)
    await flush()
    return el
  }

  async function addAgain(el: HTMLElement) {
    typeInto(el, 'tasks-detail-add-follower-input', 'u5')
    submitForm(el, 'tasks-detail-add-follower-form')
    await flush()
  }

  it('keeps reopen all after a no-op self reopen but closes it after reopening for everyone', async () => {
    h_.getCurrentUserId.mockRejectedValueOnce(new Error())
    h_.reopenTask.mockResolvedValue({ kind: 'ok' })
    const el = await openConfirm()
    const confirmation = shown(el, prompt)
    expect(confirmation).toBeTruthy()
    clickOn(el, 'tasks-detail-reopen-button')
    await flush()
    expect(h_.reopenTask).toHaveBeenCalledWith('t1', 'self', undefined, false)
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(shown(el, prompt)).toBe(confirmation)

    clickOn(el, 'tasks-detail-reopen-all-confirm-yes')
    await flush()
    expect(h_.reopenTask).toHaveBeenLastCalledWith('t1', 'all', undefined, true)
    expect(shown(el, prompt)).toBeNull()
    expect(shown(el, opener)).toBeTruthy()
  })

  it('keeps activity on a subtask refresh even when the parent version changes with reopen all open', async () => {
    const child = { id: 'c1', title: 'Child', status: 'open', completionMode: 'all', depth: 1 }
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: { ...task, children: [child] } })
    const el = await openConfirm()
    const activity = shown(el, 'tasks-detail-activity-section')
    expect(activity).toBeTruthy()
    h_.getTask.mockResolvedValueOnce({ kind: 'not_found' }).mockResolvedValueOnce({ kind: 'ok', task: { ...task, version: 4 } })
    clickOn(el, 'tasks-detail-child-toggle')
    await flush()
    expect(shown(el, opener)).toBeTruthy()
    expect(shown(el, 'tasks-detail-activity-section')).toBe(activity)
  })

  it('keeps reopen all open when adding an existing follower returns the same task', async () => {
    const el = await openConfirm()
    const read = deferred<unknown>()
    h_.getTask.mockReturnValueOnce(read.promise)
    await addAgain(el)
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    const pending = shown(el, prompt)
    read.resolve({ kind: 'ok', task: { ...task, assignees: task.assignees.map(row => ({ ...row })) } })
    await flush()
    expect(shown(el, prompt)).toBeTruthy()
    expect(shown(el, prompt)).toBe(pending)
    expect(shown(el, opener)).toBeNull()
  })

  it.each([
    ['version', { version: 4 }], ['status', { status: 'open' }],
    ['assignee', { assignees: [{ ...task.assignees[0], userId: 'u3' }] }], ['permission', { canReopen: false }],
  ] as const)('drops reopen all after a change in %s, even if the original task returns', async (_, change) => {
    const el = await openConfirm()
    expect(shown(el, prompt)).toBeTruthy()
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: { ...task, ...change } })
    await addAgain(el)
    expect(shown(el, prompt)).toBeNull()
    await addAgain(el)
    expect(shown(el, opener)).toBeTruthy()
  })

  it.each(['error', 'forbidden', 'not_found'])('drops reopen all when the read returns %s and the user retries', async kind => {
    const el = await openConfirm()
    typeInto(el, 'tasks-detail-comment-input', 'draft')
    h_.getTask.mockResolvedValueOnce({ kind })
    await addAgain(el)
    expect(shown(el, prompt)).toBeNull()
    clickOn(el, 'tasks-detail-retry')
    await flush()
    expect(shown(el, opener)).toBeTruthy()
  })

  it('drops reopen all when a failed subtask refresh keeps the old detail mounted', async () => {
    const child = { id: 'c1', title: 'Child', status: 'open', completionMode: 'all', depth: 1 }
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: { ...task, children: [child] } })
    const el = await openConfirm()
    h_.getTask.mockResolvedValueOnce({ kind: 'not_found' }).mockResolvedValueOnce({ kind: 'error' })
    clickOn(el, 'tasks-detail-child-toggle')
    await flush()
    clickOn(el, 'tasks-detail-child-retry')
    await flush()
    expect(shown(el, opener)).toBeTruthy()
  })

  it.each([opener, 'tasks-detail-delete'])('returns focus to %s once a stale confirmation closes and the button is enabled', async button => {
    const el = await openConfirm(button)
    const yes = button === opener ? 'tasks-detail-reopen-all-confirm-yes' : 'tasks-detail-delete-confirm-yes'
    expect(document.activeElement).toBe(shown(el, yes))
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: { ...task, version: 4 } })
    await addAgain(el)
    expect(shown(el, yes)).toBeNull()
    expect(document.activeElement).toBe(shown(el, button))
  })

  it('does not focus the opener when focus was outside the stale confirmation', async () => {
    const el = await openConfirm()
    shown(el, 'tasks-detail-reopen-all-confirm-yes')!.blur()
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: { ...task, version: 4 } })
    await addAgain(el)
    expect(shown(el, opener)).toBeTruthy()
    expect(document.activeElement).toBe(document.body)
  })

  it('leaves focus alone if the viewer moved while the restored button was disabled', async () => {
    const el = await openConfirm()
    const back = shown(el, 'tasks-detail-back-link')!
    let moved = false
    const observer = new MutationObserver(() => {
      if (!shown(el, opener)?.matches(':disabled')) return
      back.focus()
      back.blur()
      moved = true
    })
    observer.observe(el, { childList: true, subtree: true })
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task: { ...task, version: 4 } })
    await addAgain(el)
    observer.disconnect()
    expect(moved).toBe(true)
    expect(shown(el, opener)?.matches(':enabled')).toBe(true)
    expect(document.activeElement).toBe(document.body)
  })
})

describe('TasksView detail — followers and leave', () => {
  it('shows "关注人列表在有变更后才会显示" (not a list) until a follower response has been seen', async () => {
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-followers-unknown')).toBeTruthy()
    expect(shown(el, 'tasks-detail-followers')).toBeNull()
    expect(shown(el, 'tasks-detail-leave')).toBeNull()
  })

  it('adding a follower calls addFollower and then renders the returned followers list', async () => {
    h_.addFollower.mockResolvedValue({ kind: 'ok', task: { id: 't1', followers: ['u5'] } })
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-add-follower-input') as HTMLInputElement
    input.value = 'u5'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-add-follower-submit') as HTMLButtonElement).click()
    await flush()

    expect(h_.addFollower).toHaveBeenCalledWith('t1', 'u5')
    expect(shown(el, 'tasks-detail-followers-unknown')).toBeNull()
    expect(shownAll(el, 'tasks-detail-follower')).toHaveLength(1)
    expect(shown(el, 'tasks-detail-followers')?.textContent).toContain('u5')
    // A follower write notifies once and re-reads the detail so its abilities are current.
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(h_.getTask).toHaveBeenCalledTimes(2)
  })

  it('shows the Leave button once the viewer\'s own id is confirmed IN the followers response', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.addFollower.mockResolvedValue({ kind: 'ok', task: { id: 't1', followers: ['viewer1'] } })
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-add-follower-input') as HTMLInputElement
    input.value = 'viewer1'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-add-follower-submit') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-detail-leave')).toBeTruthy()
  })

  it('does NOT show Leave when a followers response exists but the viewer\'s id is not in it', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.addFollower.mockResolvedValue({ kind: 'ok', task: { id: 't1', followers: ['someoneElse'] } })
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-add-follower-input') as HTMLInputElement
    input.value = 'someoneElse'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-add-follower-submit') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-detail-leave')).toBeNull()
  })

  it('does NOT show Leave when the viewer\'s own id could not be resolved, even with a followers response', async () => {
    h_.getCurrentUserId.mockResolvedValue(null)
    h_.addFollower.mockResolvedValue({ kind: 'ok', task: { id: 't1', followers: ['u1'] } })
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-add-follower-input') as HTMLInputElement
    input.value = 'u1'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-add-follower-submit') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-detail-leave')).toBeNull()
  })

  it('clicking remove on a follower row calls removeFollower with that row\'s userId', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.addFollower.mockResolvedValue({ kind: 'ok', task: { id: 't1', followers: ['viewer1', 'u2'] } })
    h_.removeFollower.mockResolvedValue({ kind: 'ok', task: { id: 't1', followers: ['viewer1'] } })
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-add-follower-input') as HTMLInputElement
    input.value = 'x'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-add-follower-submit') as HTMLButtonElement).click()
    await flush()

    const rows = shownAll(el, 'tasks-detail-follower')
    const u2Row = rows.find((row) => row.textContent?.includes('u2'))!
    ;(u2Row.querySelector('[data-testid="tasks-detail-follower-remove"]') as HTMLButtonElement).click()
    await flush()

    expect(h_.removeFollower).toHaveBeenCalledWith('t1', 'u2')
  })

  it('clicking Leave calls leaveTask and updates the followers list from the response', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.addFollower.mockResolvedValue({ kind: 'ok', task: { id: 't1', followers: ['viewer1'] } })
    h_.leaveTask.mockResolvedValue({ kind: 'ok', task: { id: 't1', followers: [] } })
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-add-follower-input') as HTMLInputElement
    input.value = 'viewer1'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-add-follower-submit') as HTMLButtonElement).click()
    await flush()
    expect(shown(el, 'tasks-detail-leave')).toBeTruthy()

    ;(shown(el, 'tasks-detail-leave') as HTMLButtonElement).click()
    await flush()

    expect(h_.leaveTask).toHaveBeenCalledWith('t1')
    expect(shown(el, 'tasks-detail-leave')).toBeNull()
  })

  it('after Leave, a detail body that still says canLeave: true is re-read and the button follows it', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.getTask
      .mockResolvedValueOnce({ kind: 'ok', task: { ...taskDetail(), followers: ['viewer1'], canLeave: true } })
      .mockResolvedValueOnce({ kind: 'ok', task: { ...taskDetail(), followers: [], canLeave: false } })
    h_.leaveTask.mockResolvedValue({ kind: 'ok', task: { id: 't1', followers: [] } })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-leave')).toBeTruthy()

    clickOn(el, 'tasks-detail-leave')
    await flush(20)

    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(shown(el, 'tasks-detail-leave')).toBeNull()
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
  })

  it('after Leave, a re-read that is a 404 (the viewer was only a follower) returns to the list', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.getTask
      .mockResolvedValueOnce({ kind: 'ok', task: { ...taskDetail(), followers: ['viewer1'], canLeave: true } })
      .mockResolvedValue({ kind: 'not_found' })
    h_.leaveTask.mockResolvedValue({ kind: 'ok', task: { id: 't1', followers: [] } })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-leave')).toBeTruthy()

    const returned = new Promise<void>(resolve => router!.afterEach(() => resolve()))
    clickOn(el, 'tasks-detail-leave')
    await returned

    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(shown(el, 'tasks-detail-leave')).toBeNull()
    expect(router!.currentRoute.value.path).toBe('/tasks')
  })

  it('removing a follower re-reads the detail, so the viewer\'s own Leave follows the server', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.getTask
      .mockResolvedValueOnce({ kind: 'ok', task: { ...taskDetail(), followers: ['viewer1', 'u2'], canLeave: true } })
      .mockResolvedValueOnce({ kind: 'ok', task: { ...taskDetail(), followers: ['u2'], canLeave: false } })
    h_.removeFollower.mockResolvedValue({ kind: 'ok', task: { id: 't1', followers: ['u2'] } })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-leave')).toBeTruthy()

    const viewerRow = shownAll(el, 'tasks-detail-follower').find((row) => row.textContent?.includes('viewer1'))!
    ;(viewerRow.querySelector('[data-testid="tasks-detail-follower-remove"]') as HTMLButtonElement).click()
    await flush(20)

    expect(h_.removeFollower).toHaveBeenCalledWith('t1', 'viewer1')
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(shown(el, 'tasks-detail-leave')).toBeNull()
  })

  it('a 404 re-read after ADDING a follower does not navigate away (only leaving ends access)', async () => {
    h_.getTask
      .mockResolvedValueOnce({ kind: 'ok', task: taskDetail() })
      .mockResolvedValue({ kind: 'not_found' })
    h_.addFollower.mockResolvedValue({ kind: 'ok', task: { id: 't1', followers: ['u5'] } })
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-add-follower-input', 'u5')
    await flush()
    clickOn(el, 'tasks-detail-add-follower-submit')
    await flush(20)

    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
  })
})

// ---------------------------------------------------------------------------------------------
// Comments (§3.6)
// ---------------------------------------------------------------------------------------------

describe('TasksView detail — comment delivery', () => {
  const inputId = 'tasks-detail-comment-input'
  const formId = 'tasks-detail-comment-form'
  const originalId = 'tasks-detail-comment-original'
  const reloadId = 'tasks-detail-comments-reload'
  const staleId = 'tasks-detail-comments-stale'
  const missingId = 'tasks-detail-comment-missing'
  const warning = '无法确认发布结果，评论可能已经发出。重发前请先查看评论列表。'
  const resend = '这条评论之前已经发出，后来被修改或删除。要再发一条，请重新发表这段内容（确认原文后点击「发表评论」）。'
  const conflict = { kind: 'conflict', code: 'CREATE_KEY_CONFLICT' }
  const thread = (...items: ReturnType<typeof comment>[]) => ({ kind: 'ok', items, total: items.length })
  const old = comment({ id: 'old' })
  const posted = comment({ id: 'posted' })

  beforeEach(() => {
    h_.getCurrentUserId.mockResolvedValue('u1')
  })

  async function post(el: HTMLElement, body = 'hello'): Promise<void> {
    typeInto(el, inputId, body)
    submitForm(el, formId)
    await flush()
  }

  function recoveryField(el: HTMLElement, id = originalId): HTMLTextAreaElement {
    const field = shown(el, id)
    expect(field).toBeInstanceOf(HTMLTextAreaElement)
    return field as HTMLTextAreaElement
  }

  async function postWithFailedReread(): Promise<HTMLElement> {
    h_.listComments.mockResolvedValueOnce(thread(old)).mockResolvedValueOnce({ kind: 'error', status: 503 })
    h_.createComment.mockResolvedValueOnce({ kind: 'error', status: 0 })
    const el = await mountAt('/tasks/t1')
    await post(el)
    return el
  }

  it.each([
    ['leave', 'tasks-detail-leave', h_.leaveTask],
    ['delete', 'tasks-detail-delete-confirm-yes', h_.deleteTask],
    ['remove assignee', 'tasks-detail-assignee-remove', h_.removeAssignee],
    ['remove follower', 'tasks-detail-follower-remove', h_.removeFollower],
  ] as const)('asks before writing with an edited comment (%s)', async (action, button, write) => {
    const task = {
      ...taskDetail({ createdBy: 'creator', assignees: action === 'remove assignee' ? [{ userId: 'u1', completedAt: null }] : [] }),
      followers: ['u1'], canLeave: true, canEdit: action !== 'leave',
    }
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task }).mockResolvedValue({ kind: 'not_found' })
    h_.listComments.mockResolvedValue(thread(old))
    write.mockResolvedValue({ kind: 'ok', task: { followers: [] } })
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    typeInto(el, 'tasks-detail-comment-edit-input', 'unfinished edit')
    if (action === 'delete') {
      clickOn(el, 'tasks-detail-delete')
      await flush()
    }
    clickOn(el, button)
    await flush(30)
    expect(write).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-description-leave')?.textContent).toContain('有未保存的评论')
    clickOn(el, 'tasks-description-continue')
    await flush()
    expect(write).not.toHaveBeenCalled()
    expect((shown(el, 'tasks-detail-comment-edit-input') as HTMLTextAreaElement).value).toBe('unfinished edit')
    clickOn(el, button)
    await flush()
    expect(write).not.toHaveBeenCalled()
    clickOn(el, 'tasks-description-discard')
    await flush(30)
    expect(write).toHaveBeenCalledTimes(1)
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    if (action === 'leave' || action === 'delete') {
      expect(router!.currentRoute.value.path).toBe('/tasks')
      expect(unloadPrevented()).toBe(false)
    }
  })

  it.each([
    ['leave', 'new', 'tasks-detail-leave', h_.leaveTask],
    ['leave', 'edit', 'tasks-detail-leave', h_.leaveTask],
    ['delete', 'new', 'tasks-detail-delete-confirm-yes', h_.deleteTask],
    ['delete', 'edit', 'tasks-detail-delete-confirm-yes', h_.deleteTask],
    ['remove myself', 'edit', 'tasks-detail-assignee-remove', h_.removeAssignee],
  ] as const)('keeps later typing for copying after %s (%s)', async (action, field, button, write) => {
    const task = {
      ...taskDetail({ createdBy: 'other', assignees: action === 'leave' ? [] : [{ userId: 'u1', completedAt: null }] }),
      followers: ['u1'], canLeave: true, canEdit: action !== 'leave',
    }
    h_.getTask.mockResolvedValueOnce({ kind: 'ok', task }).mockResolvedValue({ kind: 'not_found' })
    h_.listComments.mockResolvedValue(thread(old))
    const pending = deferred<unknown>()
    write.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    const edit = 'tasks-detail-comment-edit-input'
    const hadDraft = action !== 'leave' || field !== 'new'
    if (hadDraft) {
      typeInto(el, inputId, 'old comment')
      typeInto(el, edit, 'old edit')
    }
    if (action === 'delete') {
      clickOn(el, 'tasks-detail-delete')
      await flush()
    }
    clickOn(el, button)
    await flush()
    if (hadDraft) clickOn(el, 'tasks-description-discard')
    expect(write).toHaveBeenCalledTimes(1)
    typeInto(el, field === 'edit' ? edit : inputId, 'keep this\n')
    pending.resolve({ kind: 'ok', task: { followers: [] } })
    await flush(30)
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    expect(shown(el, 'tasks-detail-not-found')).toBeTruthy()
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    const draft = recoveryField(el, field === 'edit' ? 'tasks-detail-comment-edit-draft' : 'tasks-detail-comment-draft')
    expect(draft.readOnly).toBe(true)
    expect(draft.value).toBe('keep this\n')
    if (action !== 'remove myself') {
      expect(shown(el, field === 'edit' ? 'tasks-detail-comment-draft' : 'tasks-detail-comment-edit-draft')).toBeNull()
    }
    expect(unloadPrevented()).toBe(true)
    await discardAndGo(el, '/tasks')
  })

  it('keeps a task edit received before delete disables the form', async () => {
    const pending = deferred<unknown>()
    h_.getTask.mockResolvedValue({ kind: 'ok', task: { ...taskDetail(), description: null, version: 1 } })
    h_.deleteTask.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-delete')
    await flush()
    clickOn(el, 'tasks-detail-delete-confirm-yes')
    expect(h_.deleteTask).toHaveBeenCalledTimes(1)
    typeInto(el, 'tasks-detail-editor-description', 'keep this')
    pending.resolve({ kind: 'ok' })
    await flush(30)
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    expect(recoveryField(el, 'tasks-detail-draft-description').value).toBe('keep this')
    expect(unloadPrevented()).toBe(true)
  })

  it.each(['user_permissions', 'user_roles'])('expires a pending delete when %s changes', async key => {
    h_.deleteTask.mockResolvedValue({ kind: 'forbidden' })
    const el = await mountAt('/tasks/t1')
    typeInto(el, inputId, 'keep this')
    clickOn(el, 'tasks-detail-delete')
    await flush()
    clickOn(el, 'tasks-detail-delete-confirm-yes')
    await flush()
    const discard = shown(el, 'tasks-description-discard')!
    expect(discard).toBeTruthy()
    window.dispatchEvent(new StorageEvent('storage', {
      key, oldValue: key === 'user_roles' ? '["admin"]' : '["tasks:write"]', newValue: '[]',
    }))
    await flush()
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    discard.click()
    await flush()
    expect(h_.deleteTask).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    expect(recoveryField(el, inputId).value).toBe('keep this')
    expect(unloadPrevented()).toBe(true)
  })

  it('expires self-removal even if the remaining assignee reopens before discard', async () => {
    const task = ref(taskDetail({ assignees: [{ userId: 'u1', completedAt: null }, { userId: 'u2', completedAt: null }] }))
    h_.getTask.mockResolvedValue({ kind: 'ok', task: task.value })
    h_.removeAssignee.mockResolvedValue({ kind: 'forbidden' })
    const el = await mountAt('/tasks/t1')
    typeInto(el, inputId, 'keep this')
    clickOn(el, 'tasks-detail-assignee-remove')
    await flush()
    const discard = shown(el, 'tasks-description-discard')!
    task.value.assignees[1].completedAt = '2031-03-15T01:30:00.000Z'
    task.value.assignees[1].completedAt = null
    discard.click()
    await flush()
    expect(h_.removeAssignee).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    expect(recoveryField(el, inputId).value).toBe('keep this')
  })

  it('does not approve deletion when a return replaces the draft prompt', async () => {
    h_.deleteTask.mockResolvedValue({ kind: 'forbidden' })
    const el = await mountAt('/tasks/t1')
    typeInto(el, inputId, 'not posted')
    clickOn(el, 'tasks-detail-delete')
    await flush()
    clickOn(el, 'tasks-detail-delete-confirm-yes')
    await flush()
    expect(shown(el, 'tasks-description-leave')).toBeTruthy()
    await discardAndGo(el, '/tasks')
    expect(h_.deleteTask).not.toHaveBeenCalled()
  })

  it('drops a hidden comment edit on account switch before retry', async () => {
    const previous = localStorage.getItem('auth_token')
    try {
      h_.listComments.mockResolvedValue(thread(old))
      const el = await mountAt('/tasks/t1')
      clickOn(el, 'tasks-detail-comment-edit')
      await flush()
      typeInto(el, 'tasks-detail-comment-edit-input', 'private edit')
      h_.getTask.mockResolvedValueOnce({ kind: 'error', status: 500 })
      h_.addAssignee.mockResolvedValue({ kind: 'ok' })
      typeInto(el, 'tasks-detail-add-assignee-input', 'u9')
      submitForm(el, 'tasks-detail-add-assignee-form')
      await flush()
      expect(shown(el, 'tasks-detail-retry')).toBeTruthy()
      h_.getCurrentUserId.mockResolvedValue('u2')
      localStorage.setItem('auth_token', 'other-viewer')
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      await flush()
      expect(shown(el, 'tasks-detail-comment-body')?.textContent).toBe(old.body)
      expect(shown(el, 'tasks-detail-comment-edit-input')).toBeNull()
      expect(shown(el, 'tasks-detail-retry')).toBeNull()
      expect(unloadPrevented()).toBe(false)
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it.each(['post', 'edit'])('exempts only the pending %s and protects later typing', async (action) => {
    const pending = deferred<unknown>()
    const edit = action === 'edit'
    const field = edit ? 'tasks-detail-comment-edit-input' : inputId
    const button = edit ? 'tasks-detail-comment-edit-save' : 'tasks-detail-comment-submit'
    const write = edit ? h_.editComment : h_.createComment
    h_.listComments.mockResolvedValue(thread(old))
    write.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    typeInto(el, field, 'sent')
    expect(unloadPrevented()).toBe(true)
    clickOn(el, button)
    await flush()
    expect(unloadPrevented()).toBe(false)
    const other = edit ? inputId : 'tasks-detail-comment-edit-input'
    typeInto(el, other, 'another draft')
    expect(unloadPrevented()).toBe(true)
    typeInto(el, other, edit ? '' : old.body!)
    expect(unloadPrevented()).toBe(false)
    typeInto(el, field, 'sent\n')
    expect(unloadPrevented()).toBe(true)
    const saved = comment({ id: edit ? 'old' : 'posted', body: 'sent' })
    pending.resolve({ kind: 'ok', comment: saved })
    await flush()
    expect(unloadPrevented()).toBe(true)
    typeInto(el, field, edit ? 'sent' : '')
    expect(unloadPrevented()).toBe(false)
    typeInto(el, field, 'again')
    write.mockResolvedValueOnce({ kind: 'validation', code: 'COMMENT_TOO_LONG' })
    clickOn(el, button)
    await flush()
    expect(unloadPrevented()).toBe(true)
    write.mockResolvedValueOnce({ kind: 'ok', comment: { ...saved, body: 'again' } })
    clickOn(el, button)
    await flush()
    expect(unloadPrevented()).toBe(false)
  })

  it('exempts the unconfirmed original but protects a new draft beside it', async () => {
    const el = await postWithFailedReread()
    expect(recoveryField(el).value).toBe('hello')
    expect(unloadPrevented()).toBe(false)
    typeInto(el, inputId, 'hello\n')
    expect(unloadPrevented()).toBe(true)
    typeInto(el, inputId, 'hello')
    h_.listComments.mockResolvedValueOnce(thread(old))
    clickOn(el, reloadId)
    await flush()
    expect(shown(el, missingId)).toBeTruthy()
    expect(unloadPrevented()).toBe(false)
    typeInto(el, inputId, 'another comment')
    await discardAndGo(el, '/tasks')
    expect(h_.createComment).toHaveBeenCalledTimes(1)
  })

  it.each(['permission', 'deleted row', 'missing row', 'unreadable task'])('allows discard after losing access (%s)', async (loss) => {
    h_.listComments.mockResolvedValueOnce(thread(old))
    const el = await mountAt('/tasks/t1')
    if (loss === 'permission') {
      typeInto(el, inputId, 'private draft')
    } else {
      clickOn(el, 'tasks-detail-comment-edit')
      await flush()
      typeInto(el, 'tasks-detail-comment-edit-input', 'private edit')
    }
    if (loss.endsWith('row')) {
      h_.createComment.mockResolvedValueOnce({ kind: 'error', status: 503 })
      h_.listComments.mockResolvedValueOnce(loss === 'deleted row' ? thread({ ...old, deleted: true, body: null }) : thread())
      await post(el, 'unknown')
      expect(shown(el, missingId)).toBeTruthy()
    } else {
      h_.completeTask.mockResolvedValueOnce({ kind: 'ok', done: true })
      h_.getTask.mockResolvedValueOnce(loss === 'permission'
        ? { kind: 'ok', task: taskDetail({ canComment: false }) } : { kind: 'not_found' })
      clickOn(el, 'tasks-detail-complete-button')
      await flush()
      expect(shown(el, inputId)).toBeNull()
    }
    expect(unloadPrevented()).toBe(true)
    await discardAndGo(el, '/tasks')
  })

  const a = 'cafe\u0301\n'
  const b = ' B '
  const c = 'C\n'
  const invalid = 'x'.repeat(5001)
  const failed = { kind: 'error', status: 503 }
  const partial = { ...thread(), total: 1 }
  const foundB = thread(comment({ body: 'B\n' }))
  type Step = { send?: string; read?: typeof failed | ReturnType<typeof thread>; originals: string[]; retry?: string[] }

  it.each<[string, Step[]]>([
    ['retry without the last newline', [
      { send: c, read: thread(), originals: [c], retry: [c] },
      { send: 'C', originals: [] },
    ]],
    ['validation after a failed read', [
      { send: a, read: thread(), originals: [a], retry: [a] },
      { send: b, read: failed, originals: [a, b], retry: [a] },
      { send: invalid, originals: [a, b], retry: [a] },
      { send: 'café', originals: [b] },
      { read: foundB, originals: [] },
    ]],
    ['partial read and unrelated receipt', [
      { send: b, read: failed, originals: [b] },
      { send: a, read: partial, originals: [b, a] },
      { send: 'other', originals: [b, a] },
      { read: foundB, originals: [a], retry: [a] },
      { send: 'café', originals: [] },
    ]],
    ['three posts checked together', [
      { send: a, read: thread(), originals: [a], retry: [a] },
      { send: b, read: failed, originals: [a, b], retry: [a] },
      { send: c, read: failed, originals: [a, b, c], retry: [a] },
      { read: partial, originals: [a, b, c], retry: [a] },
      { read: thread(comment({ body: 'café' }), comment({ id: 'c', body: 'C' })), originals: [b], retry: [b] },
      { send: 'B', originals: [] },
    ]],
    ['latest spelling on retry', [
      { send: a, read: thread(), originals: [a], retry: [a] },
      { send: 'café', read: failed, originals: ['café'] },
      { send: invalid, originals: ['café'] },
      { send: 'café', originals: [] },
    ]],
    ['retry before a complete read', [
      { send: a, read: failed, originals: [a] },
      { send: b, read: failed, originals: [a, b] },
      { send: 'café', originals: [b] },
      { read: foundB, originals: [] },
    ]],
  ])('keeps originals and offers a retry only for verified absences (%s)', async (_name, steps) => {
    const el = await mountAt('/tasks/t1')
    for (const { send, read, originals, retry = [] } of steps) {
      if (read) h_.listComments.mockResolvedValueOnce(read)
      if (!send) {
        clickOn(el, reloadId)
        await flush()
      } else if (send === invalid) {
        const count = h_.createComment.mock.calls.length
        await post(el, send)
        expect(h_.createComment).toHaveBeenCalledTimes(count)
        expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe('评论内容过长')
      } else {
        h_.createComment.mockResolvedValueOnce(read ? failed : { kind: 'ok', comment: comment({ id: send, body: send }) })
        await post(el, send)
      }
      const rows = shownAll(el, 'tasks-detail-comment-attempt')
      expect(rows.map((row) => {
        const field = recoveryField(row)
        expect(field.readOnly).toBe(true)
        expect(field.disabled).toBe(false)
        return field.value
      })).toEqual(originals)
      expect(rows.filter((row) => row.textContent!.includes('可以重发')).map((row) => recoveryField(row).value)).toEqual(retry)
      expect(shownAll(el, reloadId)).toHaveLength(retry.length < originals.length ? 1 : 0)
    }
  })

  it.each([0, 503, 200, undefined])('confirms a new own comment after status %s without reposting', async (status) => {
    const sent = ' \u200bcafe\u0301\n'
    const saved = comment({ id: 'new', body: 'café' })
    h_.listComments.mockResolvedValueOnce(thread(old)).mockResolvedValueOnce(thread(old, saved, posted))
    h_.createComment.mockResolvedValue({ kind: 'error', status })
    const el = await mountAt('/tasks/t1')
    await post(el, sent)

    expect(h_.createComment.mock.calls).toEqual([['t1', sent, expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/)]])
    expect(h_.listComments.mock.calls.map(([id]) => id)).toEqual(['t1', 't1'])
    expect(shownAll(el, 'tasks-detail-comment').map((row) => row.dataset.commentId)).toEqual(['old', 'new', 'posted'])
    expect((shown(el, inputId) as HTMLTextAreaElement).value).toBe('')
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(shown(el, 'tasks-detail-comment-error')).toBeNull()
    expect(shown(el, originalId)).toBeNull()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it.each([
    { reason: 'only an old match', before: thread(old), after: thread(old) },
    { reason: 'another author', before: thread(), after: thread(comment({ authorId: 'u2' })) },
    { reason: 'different text', before: thread(), after: thread(comment({ body: 'Hello' })) },
    { reason: 'another task', before: thread(), after: thread(comment({ taskId: 't2' })) },
    { reason: 'unknown viewer', before: thread(), after: thread(posted) },
    { reason: 'missing baseline', before: { kind: 'error' }, after: thread(posted) },
    { reason: 'partial baseline', before: { ...thread(old), total: 2 }, after: thread(old, posted) },
    { reason: 'partial reread', before: thread(), after: { ...thread(posted), total: 2001 } },
    { reason: 'failed reread', before: thread(old), after: { kind: 'error', status: 500 } },
  ])('keeps the draft and warns before retrying with $reason', async ({ reason, before, after }) => {
    if (reason === 'unknown viewer') h_.getCurrentUserId.mockResolvedValue(null)
    h_.listComments.mockResolvedValueOnce(before).mockResolvedValueOnce(after)
    h_.createComment.mockResolvedValue({ kind: 'error', status: 502 })
    const el = await mountAt('/tasks/t1')
    await post(el)

    expect(h_.listComments).toHaveBeenCalledTimes(2)
    expect(h_.createComment).toHaveBeenCalledTimes(1)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe(warning)
    expect((shown(el, inputId) as HTMLTextAreaElement).value).toBe('hello')
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(false)
    if (reason === 'partial reread') expect(shown(el, 'tasks-detail-comments-truncated')).toBeTruthy()
    if (reason === 'failed reread') expect(shown(el, 'tasks-detail-comment')?.dataset.commentId).toBe('old')
    if (['unknown viewer', 'missing baseline', 'partial baseline', 'partial reread', 'failed reread'].includes(reason)) {
      expect(shown(el, missingId)).toBeNull()
      if (['unknown viewer', 'missing baseline', 'partial baseline'].includes(reason)) {
        expect(shown(el, staleId)?.textContent).toContain('无法核对，请勿重发')
      }
    } else {
      expect(shown(el, missingId)?.textContent).toContain('可以重发')
    }
  })

  it('marks stale comments and retries only the read until the post is confirmed', async () => {
    const el = await postWithFailedReread()
    expect(shown(el, staleId)?.textContent).toBe('评论列表未更新，请先重新读取，暂勿重发。')
    expect(shown(el, reloadId)?.textContent).toBe('重新读取评论')
    isZh.value = false
    h_.listComments.mockRejectedValueOnce(new Error('offline'))
    clickOn(el, reloadId)
    await flush()
    expect(shown(el, staleId)?.textContent).toBe('The comment list hasn’t been updated. Reload comments before posting again.')
    expect(shown(el, reloadId)?.textContent).toBe('Reload comments')
    expect(shown(el, 'tasks-detail-comment')?.dataset.commentId).toBe('old')
    expect(shown(el, missingId)).toBeNull()
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()

    const read = deferred<unknown>()
    h_.listComments.mockReturnValueOnce(read.promise)
    clickOn(el, reloadId)
    clickOn(el, reloadId)
    submitForm(el, formId)
    await flush()
    expect(h_.listComments.mock.calls.map(([id]) => id)).toEqual(['t1', 't1', 't1', 't1'])
    expect((shown(el, reloadId) as HTMLButtonElement).disabled).toBe(true)
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(true)
    read.resolve(thread(old, posted))
    await flush()
    expect(h_.createComment.mock.calls).toEqual([['t1', 'hello', expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/)]])
    expect(shownAll(el, 'tasks-detail-comment').map((row) => row.dataset.commentId)).toEqual(['old', 'posted'])
    expect(recoveryField(el, inputId).value).toBe('')
    expect(shown(el, 'tasks-detail-comment-error')).toBeNull()
    expect(shown(el, staleId)).toBeNull()
    expect(shown(el, reloadId)).toBeNull()
    expect(shown(el, missingId)).toBeNull()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it('offers reposting only after a full retry without a new live match', async () => {
    const el = await postWithFailedReread()
    typeInto(el, inputId, 'next')
    h_.listComments.mockResolvedValueOnce(thread(
      old,
      comment({ id: 'other', authorId: 'u2' }),
      comment({ id: 'elsewhere', taskId: 't2' }),
      comment({ id: 'different', body: 'next' }),
      // Keep matching text so only the deleted flag rules this row out.
      comment({ id: 'gone', deleted: true }),
    ))
    clickOn(el, reloadId)
    await flush()
    expect(shown(el, missingId)?.textContent).toBe('已读取全部评论，未找到这条新评论，可以重发。')
    expect(shown(el, staleId)).toBeNull()
    expect(shown(el, reloadId)).toBeNull()
    expect(shownAll(el, 'tasks-detail-comment')).toHaveLength(5)
    expect(recoveryField(el, inputId).value).toBe('next')
    expect(recoveryField(el).value).toBe('hello')
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
    expect(h_.createComment).toHaveBeenCalledTimes(1)
    isZh.value = false
    await flush()
    expect(shown(el, missingId)?.textContent).toContain('You can post it again.')
    h_.createComment.mockResolvedValueOnce({ kind: 'ok', comment: posted })
    await post(el)
    expect(shown(el, missingId)).toBeNull()
    expect(shown(el, 'tasks-detail-comment-error')).toBeNull()
    expect(shown(el, originalId)).toBeNull()
  })

  it('keeps the pre-post ids when a partial retry already includes the new comment', async () => {
    const el = await postWithFailedReread()
    h_.listComments.mockResolvedValueOnce({ ...thread(old, posted), total: 2001 }).mockResolvedValueOnce(thread(old, posted))
    isZh.value = false
    clickOn(el, reloadId)
    await flush()
    expect(shownAll(el, 'tasks-detail-comment')).toHaveLength(2)
    expect(shown(el, staleId)?.textContent).toContain('Only some comments were loaded.')
    expect(shown(el, missingId)).toBeNull()
    expect(recoveryField(el, inputId).value).toBe('hello')
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
    clickOn(el, reloadId)
    await flush()
    expect(shown(el, 'tasks-detail-comments-truncated')).toBeNull()
    expect(shown(el, reloadId)).toBeNull()
    expect(recoveryField(el, inputId).value).toBe('')
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it('keeps the stale notice through a refusal until that post succeeds', async () => {
    const el = await postWithFailedReread()
    const next = deferred<unknown>()
    h_.createComment.mockReturnValueOnce(next.promise)
    await post(el, 'next')
    expect(shown(el, staleId)).toBeTruthy()
    next.resolve({ kind: 'validation', code: 'COMMENT_TOO_LONG' })
    await flush()
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe('评论内容过长')
    expect(recoveryField(el).value).toBe('hello')
    expect(shown(el, staleId)).toBeTruthy()
    expect(shown(el, reloadId)).toBeTruthy()
    h_.createComment.mockResolvedValueOnce({ kind: 'ok', comment: posted })
    await post(el)
    expect(shown(el, reloadId)).toBeNull()
    expect(shown(el, staleId)).toBeNull()
    expect(h_.listComments).toHaveBeenCalledTimes(2)
  })

  it.each(['saved', 'missing', 'already visible'])('keeps the first post independent of the next receipt when it is %s', async (outcome) => {
    const first = deferred<unknown>()
    const next = comment({ id: 'next', body: 'next' })
    h_.listComments.mockResolvedValueOnce(thread(old)).mockResolvedValueOnce(
      outcome === 'already visible' ? { ...thread(old, posted), total: 3 } : { kind: 'error', status: 503 },
    )
    h_.createComment.mockReturnValueOnce(first.promise).mockResolvedValueOnce({ kind: 'ok', comment: next })
    const el = await mountAt('/tasks/t1')
    await post(el, ' hello ')
    typeInto(el, inputId, 'next')
    first.resolve({ kind: 'error', status: 0 })
    await flush()
    expect(recoveryField(el).value).toBe(' hello ')
    submitForm(el, formId)
    await flush()
    expect(recoveryField(el, inputId).value).toBe('')
    expect(h_.listComments).toHaveBeenCalledTimes(2)
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe(warning)
    expect(shown(el, staleId)).toBeTruthy()
    if (outcome === 'already visible') expect(shown(el, staleId)?.textContent).toContain('评论未读全')
    expect(shown(el, missingId)).toBeNull()
    expect(recoveryField(el).value).toBe(' hello ')
    h_.listComments.mockResolvedValueOnce(outcome === 'missing' ? thread(old, next) : thread(old, posted, next))
    clickOn(el, reloadId)
    await flush()
    expect(h_.listComments).toHaveBeenCalledTimes(3)
    expect(h_.createComment).toHaveBeenCalledTimes(2)
    expect(shown(el, reloadId)).toBeNull()
    if (outcome === 'missing') {
      expect(shown(el, missingId)).toBeTruthy()
      expect(recoveryField(el).value).toBe(' hello ')
    } else {
      expect(shown(el, originalId)).toBeNull()
      expect(shown(el, 'tasks-detail-comment-error')).toBeNull()
    }
  })

  it.each(['automatic', 'manual'])('checks all outstanding posts in one %s read', async (mode) => {
    const el = await postWithFailedReread()
    const both = thread(old, posted, comment({ id: 'second', body: 'second' }))
    h_.createComment.mockResolvedValueOnce({ kind: 'error', status: 503 })
    if (mode === 'manual') h_.listComments.mockResolvedValueOnce({ kind: 'error', status: 503 })
    h_.listComments.mockResolvedValueOnce(both)
    await post(el, 'second')
    if (mode === 'manual') {
      expect(shownAll(el, reloadId)).toHaveLength(1)
      expect(recoveryField(el).value).toBe('hello')
      clickOn(el, reloadId)
      await flush()
    }
    expect(h_.listComments).toHaveBeenCalledTimes(mode === 'manual' ? 4 : 3)
    expect(h_.createComment).toHaveBeenCalledTimes(2)
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(2)
    expect(shown(el, 'tasks-detail-comment-error')).toBeNull()
    expect(shown(el, reloadId)).toBeNull()
    expect(shown(el, originalId)).toBeNull()
    expect(recoveryField(el, inputId).value).toBe('')
  })

  it.each(['edit', 'delete'])('settles A when posting B restores the thread, before %s', async (action) => {
    const next = comment({ id: 'next', body: 'B' })
    const changed = comment(action === 'edit' ? { id: 'posted', body: 'edited' } : { id: 'posted', deleted: true, body: null })
    h_.listComments.mockResolvedValueOnce(thread()).mockResolvedValueOnce({ kind: 'not_found' })
      .mockResolvedValueOnce(thread(posted, next)).mockResolvedValueOnce(thread(changed, next))
    h_.createComment.mockResolvedValueOnce(failed).mockResolvedValueOnce({ kind: 'ok', comment: next }).mockResolvedValueOnce(failed)
    const el = await mountAt('/tasks/t1')
    await post(el)
    expect(recoveryField(el).value).toBe('hello')
    await post(el, 'B')
    expect(shownAll(el, 'tasks-detail-comment-body').map((node) => node.textContent)).toEqual(['hello', 'B'])
    expect(shown(el, originalId)).toBeNull()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(2)

    if (action === 'edit') {
      h_.editComment.mockResolvedValueOnce({ kind: 'ok', comment: changed })
      clickOn(el, 'tasks-detail-comment-edit')
      await flush()
      typeInto(el, 'tasks-detail-comment-edit-input', 'edited')
      clickOn(el, 'tasks-detail-comment-edit-save')
    } else {
      h_.deleteComment.mockResolvedValueOnce({ kind: 'ok', comment: changed })
      clickOn(el, 'tasks-detail-comment-delete')
      await flush()
      clickOn(el, 'tasks-detail-comment-delete-confirm-yes')
    }
    await flush()
    expect(shown(el, 'tasks-detail-comment-body')?.textContent).toBe(action === 'edit' ? 'edited' : '已删除')
    await post(el, 'C')
    expect(shownAll(el, originalId).map((field) => (field as HTMLTextAreaElement).value)).toEqual(['C'])
    expect(shownAll(el, missingId)).toHaveLength(1)
  })

  const sentKeys = () => h_.createComment.mock.calls.map((args) => args[2])

  // A and B are interchangeable. Checking every prefix also covers one and two sends.
  const outcomes = ['receipt', 'found', 'missing', 'failed'] as const
  const later = [...outcomes, '409', 'edited'] as const
  const sequences = ['AAA', 'AAB', 'ABA', 'ABB'].flatMap((texts) =>
    outcomes.flatMap((first) => later.flatMap((second) => later.map((third) =>
      ({ texts, results: [first, second, third] })))))

  it.each(sequences)('keeps only open retries for $texts with $results', async ({ texts, results }) => {
    const saved: ReturnType<typeof comment>[] = []
    const open = new Map<string, { key: string; body: string; missing: boolean }>()
    const used = new Set<string>()
    h_.listComments.mockImplementation(async () => thread(...saved))
    const el = await mountAt('/tasks/t1')
    for (const [i, result] of results.entries()) {
      const text = texts[i]
      const body = [' ' + text, text + '\n', text][i]
      const row = comment({ id: String(i), body: result === 'edited' ? 'changed' : text })
      if (result === 'receipt' || result === 'edited' || result === 'found') saved.push(row)
      if (result === 'failed') h_.listComments.mockResolvedValueOnce(failed)
      if (result === 'receipt' || result === 'edited') h_.createComment.mockResolvedValueOnce({ kind: 'ok', comment: row })
      else h_.createComment.mockResolvedValueOnce(result === '409' ? conflict : failed)
      await post(el, body)

      expect(h_.createComment).toHaveBeenCalledTimes(i + 1)
      const key = sentKeys()[i]
      expect(key).toMatch(/^[A-Za-z0-9_-]{8,64}$/)
      if (open.has(text)) expect(key).toBe(open.get(text)!.key)
      else expect(used.has(key)).toBe(false)
      used.add(key)
      if (result === 'missing' || result === 'failed') open.set(text, { key, body, missing: false })
      else open.delete(text)
      if (result === 'missing' || result === 'found' || result === '409') {
        for (const entry of open.values()) entry.missing = true
      }
      expect(shownAll(el, 'tasks-detail-comment').map((node) => node.dataset.commentId)).toEqual(saved.map((item) => item.id))
      const attempts = shownAll(el, 'tasks-detail-comment-attempt')
      const originals = (id: string) => attempts.filter((node) => shown(node, id)).map((node) => recoveryField(node).value).sort()
      const pending = [...open.values()]
      expect(originals(missingId)).toEqual(pending.filter((entry) => entry.missing).map((entry) => entry.body).sort())
      expect(originals(staleId)).toEqual(pending.filter((entry) => !entry.missing).map((entry) => entry.body).sort())
    }
  })

  it('resends an unconfirmed text under its key, and gives a new comment a new key', async () => {
    h_.listComments.mockResolvedValue(thread())
    h_.createComment.mockResolvedValueOnce(failed).mockResolvedValueOnce(failed).mockResolvedValueOnce(failed)
      .mockResolvedValueOnce({ kind: 'ok', comment: posted })
      .mockResolvedValueOnce({ kind: 'ok', comment: comment({ id: 'again' }) })
    const el = await mountAt('/tasks/t1')
    await post(el, 'hello')
    await post(el, 'other')
    await post(el, 'hello\n')
    await post(el, 'hello')
    await post(el, 'hello')
    const [first, other, trimmed, retry, next] = sentKeys()
    expect(first).toMatch(/^[A-Za-z0-9_-]{8,64}$/)
    expect([trimmed, retry]).toEqual([first, first])
    expect(new Set([first, other, next]).size).toBe(3)
  })

  it('a reread settles the latest spelling and spends its key', async () => {
    h_.listComments.mockResolvedValueOnce(thread()).mockResolvedValueOnce(failed).mockResolvedValueOnce(failed)
      .mockResolvedValue(thread(posted))
    h_.createComment.mockResolvedValueOnce(failed).mockResolvedValueOnce(failed)
      .mockResolvedValueOnce({ kind: 'ok', comment: comment({ id: 'again' }) })
    const el = await mountAt('/tasks/t1')
    await post(el, 'hello')
    await post(el, 'hello\n')
    expect(shownAll(el, originalId)).toHaveLength(1)
    expect(recoveryField(el).value).toBe('hello\n')
    clickOn(el, reloadId)
    await flush()
    expect(shownAll(el, originalId)).toHaveLength(0)
    expect(shown(el, missingId)).toBeNull()
    await post(el, 'hello')
    const [first, retry, anew] = sentKeys()
    expect(retry).toBe(first)
    expect(anew).not.toBe(first)
  })

  it('a refused comment does not lend its key to the next one', async () => {
    h_.createComment.mockResolvedValueOnce({ kind: 'forbidden' }).mockResolvedValueOnce({ kind: 'ok', comment: posted })
    const el = await mountAt('/tasks/t1')
    await post(el)
    await post(el)
    expect(new Set(sentKeys()).size).toBe(2)
  })

  it.each(['partial reread', 'old row returns', 'no baseline'])('reuses the first comment ids on retry (%s)', async (scenario) => {
    h_.listComments.mockResolvedValueOnce(scenario === 'no baseline' ? failed : thread(old))
      .mockResolvedValueOnce(scenario === 'partial reread' ? { ...thread(old, posted), total: 3 } : thread())
      .mockResolvedValueOnce(scenario === 'old row returns' ? thread(old) : thread(old, posted))
    h_.createComment.mockResolvedValue(failed)
    const el = await mountAt('/tasks/t1')
    await post(el)
    expect(recoveryField(el).value).toBe('hello')
    await post(el, ' hello ')
    expect(sentKeys()[1]).toBe(sentKeys()[0])
    expect(!!shown(el, missingId)).toBe(scenario === 'old row returns')
    expect(!!shown(el, staleId)).toBe(scenario === 'no baseline')
    if (scenario === 'partial reread') expect(shown(el, originalId)).toBeNull()
    else expect(recoveryField(el).value).toBe(' hello ')
  })

  it('a refused retry keeps the open key and latest spelling', async () => {
    const pending = deferred<unknown>()
    h_.createComment.mockResolvedValueOnce(failed).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ kind: 'ok', comment: posted })
    const el = await mountAt('/tasks/t1')
    await post(el)
    expect(shown(el, missingId)).toBeTruthy()
    await post(el, 'hello\n')
    expect(shown(el, missingId)).toBeNull()
    typeInto(el, inputId, 'next')
    pending.resolve({ kind: 'forbidden' })
    await flush()
    expect(shownAll(el, originalId)).toHaveLength(1)
    expect(recoveryField(el).value).toBe('hello\n')
    await post(el)
    expect(new Set(sentKeys()).size).toBe(1)
    expect(shown(el, originalId)).toBeNull()
  })

  it('a retry answered with a comment already on screen updates it in place', async () => {
    const edited = comment({ id: 'posted', body: 'edited elsewhere' })
    const later = comment({ id: 'later', body: 'later', authorId: 'u2' })
    h_.listComments.mockResolvedValueOnce(thread()).mockResolvedValue(thread(edited, later))
    h_.createComment.mockResolvedValueOnce(failed).mockResolvedValueOnce({ kind: 'ok', comment: edited })
    const el = await mountAt('/tasks/t1')
    await post(el)
    await post(el)
    expect(shownAll(el, 'tasks-detail-comment-body').map((node) => node.textContent)).toEqual(['edited elsewhere', 'later'])
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe(resend)
    expect(recoveryField(el, inputId).value).toBe('hello')
    expect(unloadPrevented()).toBe(false)
    expect(shown(el, missingId)).toBeNull()
    expect(shown(el, originalId)).toBeNull()
  })

  it('says a comment had arrived and was deleted, keeps the text, and posts it anew next time', async () => {
    h_.listComments.mockResolvedValue(thread())
    h_.createComment.mockResolvedValueOnce(failed).mockResolvedValueOnce(conflict)
      .mockResolvedValueOnce({ kind: 'ok', comment: posted })
    const el = await mountAt('/tasks/t1')
    await post(el)
    await post(el)
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe(resend)
    expect(shown(el, missingId)).toBeNull()
    expect(unloadPrevented()).toBe(false)
    expect((shown(el, inputId) as HTMLTextAreaElement).value).toBe('hello')
    expect(shown(el, originalId)).toBeNull()
    await post(el)
    const [first, retry, anew] = sentKeys()
    expect(retry).toBe(first)
    expect(anew).not.toBe(first)
    expect((shown(el, inputId) as HTMLTextAreaElement).value).toBe('')
  })

  it.each(['409', 'edited'])('keeps the exact original beside the %s warning when the draft changes', async (result) => {
    const pending = deferred<unknown>()
    h_.createComment.mockResolvedValueOnce(failed).mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ kind: 'ok', comment: posted })
    const el = await mountAt('/tasks/t1')
    await post(el)
    const sent = ' hello\n'
    await post(el, sent)
    typeInto(el, inputId, 'next')
    pending.resolve(result === '409' ? conflict : { kind: 'ok', comment: comment({ body: 'edited' }) })
    await flush()
    const notice = shown(el, 'tasks-detail-comment-error')!
    expect(notice.textContent).toBe(resend)
    expect(notice.textContent).toContain(shown(el, 'tasks-detail-comment-submit')!.textContent)
    const original = recoveryField(notice.closest<HTMLElement>('[role="alert"]')!)
    expect(original.readOnly).toBe(true)
    expect(original.disabled).toBe(false)
    expect(original.value).toBe(sent)
    original.select()
    expect([original.selectionStart, original.selectionEnd]).toEqual([0, sent.length])
    expect(recoveryField(el, inputId).value).toBe('next')
    expect(shown(el, missingId)).toBeNull()
    expect(shown(el, reloadId)).toBeNull()
    isZh.value = false
    await flush()
    expect(notice.textContent).toContain('edited or deleted')
    expect(notice.textContent).toContain('Post comment')
    expect(notice.textContent).toContain(shown(el, 'tasks-detail-comment-submit')!.textContent)
    await post(el, original.value)
    const [first, retry, next] = sentKeys()
    expect(retry).toBe(first)
    expect(next).not.toBe(first)
    expect(recoveryField(el, inputId).value).toBe('')
    expect(shown(el, 'tasks-detail-comment-error')).toBeNull()
    expect(shown(el, originalId)).toBeNull()
  })

  it('an edited receipt cannot confirm a different pending text', async () => {
    const edited = comment({ body: 'B' })
    h_.listComments.mockResolvedValueOnce(thread()).mockResolvedValueOnce(failed).mockResolvedValueOnce(failed)
      .mockResolvedValueOnce(thread(edited))
    h_.createComment.mockResolvedValueOnce(failed).mockResolvedValueOnce(failed).mockResolvedValueOnce({ kind: 'ok', comment: edited })
    const el = await mountAt('/tasks/t1')
    await post(el, 'B')
    await post(el)
    await post(el)
    expect(shown(el, 'tasks-detail-comment-body')?.textContent).toBe('B')
    clickOn(el, reloadId)
    await flush()
    expect(recoveryField(el).value).toBe('B')
    expect(shown(el, missingId)).toBeTruthy()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it.each([['unknown', failed], ['refused', { kind: 'forbidden' }]])('does not offer a resend from a read that began before the latest send (%s)', async (_name, last) => {
    const pending = deferred<unknown>()
    const sending = deferred<unknown>()
    h_.listComments.mockResolvedValueOnce(thread(old)).mockResolvedValueOnce({ kind: 'error' }).mockResolvedValueOnce({ kind: 'error' })
      .mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ kind: 'error' })
    h_.createComment.mockResolvedValueOnce(failed).mockResolvedValueOnce(failed).mockResolvedValueOnce(conflict).mockReturnValueOnce(sending.promise)
    const el = await mountAt('/tasks/t1')
    await post(el)
    await post(el, 'B')
    await post(el)
    await post(el, 'B')
    sending.resolve(last)
    await flush()
    pending.resolve(thread(old))
    await flush()
    expect(shown(el, missingId)).toBeNull()
    expect(shown(el, reloadId)).not.toBeNull()
  })

  it('discards a pending conflict reread after a successful post', async () => {
    const pending = deferred<unknown>()
    h_.listComments.mockResolvedValueOnce(thread(old)).mockResolvedValueOnce(thread(old)).mockReturnValueOnce(pending.promise)
    h_.createComment.mockResolvedValueOnce(failed).mockResolvedValueOnce(conflict).mockResolvedValueOnce({ kind: 'ok', comment: posted })
    const el = await mountAt('/tasks/t1')
    await post(el)
    await post(el)
    expect(h_.listComments).toHaveBeenCalledTimes(3)
    const superseded = h_.listComments.mock.calls[2][1].isSuperseded
    expect(superseded()).toBe(false)
    await post(el)
    expect(superseded()).toBe(true)
    pending.resolve(thread(old))
    await flush()
    expect(shownAll(el, 'tasks-detail-comment').map((node) => node.dataset.commentId)).toEqual(['old', 'posted'])
  })

  it('waits for a full read even when the viewer arrives after a partial match', async () => {
    const viewer = deferred<string>()
    h_.getCurrentUserId.mockReturnValueOnce(viewer.promise)
    h_.listComments.mockResolvedValueOnce(thread()).mockResolvedValueOnce({ ...thread(posted), total: 2 }).mockResolvedValueOnce(thread(posted))
    h_.createComment.mockResolvedValueOnce(failed)
    const el = await mountAt('/tasks/t1')
    await post(el)
    viewer.resolve('u1')
    await flush()
    expect(recoveryField(el).value).toBe('hello')
    expect(shown(el, missingId)).toBeNull()
    clickOn(el, reloadId)
    await flush()
    expect(shown(el, originalId)).toBeNull()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it('settles a displayed comment as soon as the viewer becomes known', async () => {
    const viewer = deferred<string>()
    h_.getCurrentUserId.mockReturnValueOnce(viewer.promise)
    const next = comment({ id: 'next', body: 'B' })
    h_.listComments.mockResolvedValueOnce(thread()).mockResolvedValueOnce({ kind: 'not_found' }).mockResolvedValueOnce(thread(posted, next))
    h_.createComment.mockResolvedValueOnce(failed).mockResolvedValueOnce({ kind: 'ok', comment: next })
    const el = await mountAt('/tasks/t1')
    await post(el)
    await post(el, 'B')
    expect(recoveryField(el).value).toBe('hello')
    viewer.resolve('u1')
    await flush()
    expect(shown(el, originalId)).toBeNull()
    expect(shown(el, missingId)).toBeNull()
    expect(h_.listComments).toHaveBeenCalledTimes(3)
  })

  it('does not call a post missing just because the viewer became known', async () => {
    const viewer = deferred<string>()
    h_.getCurrentUserId.mockReturnValueOnce(viewer.promise)
    h_.listComments.mockResolvedValue(thread())
    h_.createComment.mockResolvedValueOnce(failed)
    const el = await mountAt('/tasks/t1')
    await post(el)
    viewer.resolve('u1')
    await flush()
    expect(recoveryField(el).value).toBe('hello')
    expect(shown(el, missingId)).toBeNull()
  })

  it('checks earlier rows when merging a receipt after the viewer becomes known', async () => {
    const viewer = deferred<string>()
    h_.getCurrentUserId.mockReturnValueOnce(viewer.promise)
    h_.listComments.mockResolvedValueOnce(thread()).mockResolvedValueOnce(thread(posted))
    h_.createComment.mockResolvedValueOnce(failed).mockResolvedValueOnce({ kind: 'ok', comment: comment({ id: 'next', body: 'B' }) })
    const el = await mountAt('/tasks/t1')
    await post(el)
    expect(recoveryField(el).value).toBe('hello')
    viewer.resolve('u1')
    await flush()
    await post(el, 'B')
    expect(h_.listComments).toHaveBeenCalledTimes(2)
    expect(shown(el, originalId)).toBeNull()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(2)
  })

  it.each([
    ['收到', 'receipt'], ['收到\n', 'receipt'], ['收到', 'reread'], ['收到\n', 'reread'],
  ])('settles one normalized retry (%j, %s)', async (retry, source) => {
    const originals = ['收到\n', '收到']
    const receipt = comment({ id: 'retry', body: '收到' })
    h_.createComment.mockResolvedValue(failed)
    const el = await mountAt('/tasks/t1')
    for (const body of originals) await post(el, body)
    expect(shownAll(el, missingId)).toHaveLength(1)
    expect(shownAll(el, originalId)).toHaveLength(1)
    expect(recoveryField(el).value).toBe('收到')
    if (source === 'receipt') h_.createComment.mockResolvedValueOnce({ kind: 'ok', comment: receipt })
    else h_.listComments.mockResolvedValueOnce(thread(receipt))
    await post(el, retry)
    expect(new Set(sentKeys()).size).toBe(1)
    expect(shownAll(el, originalId)).toHaveLength(0)
    expect(recoveryField(el, inputId).value).toBe('')
    expect(shown(el, missingId)).toBeNull()
    h_.listComments.mockResolvedValueOnce(thread(receipt))
    await post(el, 'other')
    expect(shownAll(el, originalId).map((field) => (field as HTMLTextAreaElement).value))
      .toEqual(['other'])
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it('keeps only the missing original when the second post is confirmed by a full read', async () => {
    const el = await postWithFailedReread()
    h_.createComment.mockResolvedValueOnce({ kind: 'error', status: 503 })
    h_.listComments.mockResolvedValueOnce(thread(old, comment({ id: 'second', body: 'second' })))
    await post(el, 'second')
    expect(shown(el, missingId)).toBeTruthy()
    expect(shown(el, reloadId)).toBeNull()
    expect(recoveryField(el).value).toBe('hello')
    expect(recoveryField(el, inputId).value).toBe('')
  })

  it('does not let a previously missing post claim a later match', async () => {
    h_.createComment.mockResolvedValue({ kind: 'error', status: 503 })
    const el = await mountAt('/tasks/t1')
    await post(el, ' hello ')
    expect(shown(el, missingId)).toBeTruthy()
    h_.listComments.mockResolvedValueOnce(thread(posted))
    await post(el)
    expect(recoveryField(el, inputId).value).toBe('')
    expect(shown(el, originalId)).toBeNull()
    expect(shown(el, missingId)).toBeNull()
    // The same server row now predates the next attempt.
    h_.listComments.mockResolvedValueOnce(thread(posted))
    await post(el, ' hello ')
    expect(shown(el, missingId)).toBeTruthy()
    expect(recoveryField(el).value).toBe(' hello ')
    h_.listComments.mockResolvedValueOnce(thread(posted, comment({ id: 'retry' })))
    await post(el, ' hello ')
    expect(shown(el, missingId)).toBeNull()
    expect(shown(el, originalId)).toBeNull()
  })

  it.each([
    { source: 'receipt', body: ' hello ' },
    { source: 'reread', body: ' hello ' },
    { source: 'reread', body: 'hello' },
  ])('clears the single retry after a $source for "$body"', async ({ source, body }) => {
    const el = await postWithFailedReread()
    if (source === 'receipt') {
      h_.createComment.mockResolvedValueOnce({ kind: 'error', status: 503 })
      h_.listComments.mockResolvedValueOnce({ kind: 'error', status: 503 })
      await post(el)
      expect(shownAll(el, originalId)).toHaveLength(1)
      expect(recoveryField(el).value).toBe('hello')
    }
    h_.createComment.mockResolvedValueOnce(source === 'receipt'
      ? { kind: 'ok', comment: posted }
      : { kind: 'error', status: 503 })
    h_.listComments.mockResolvedValueOnce(thread(old, posted))
    await post(el, body)
    expect(new Set(sentKeys()).size).toBe(1)
    expect(shown(el, originalId)).toBeNull()
    expect(shown(el, missingId)).toBeNull()
    expect(shown(el, reloadId)).toBeNull()
    if (source === 'receipt') {
      h_.createComment.mockResolvedValueOnce(failed)
      await post(el, 'other')
      expect(shownAll(el, originalId).map((field) => (field as HTMLTextAreaElement).value)).toEqual(['other'])
      expect(shown(el, missingId)).toBeTruthy()
    }
    expect(shown(el, reloadId)).toBeNull()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it('confirms the normalized original on retry and keeps other originals and the new draft', async () => {
    const first = deferred<unknown>()
    const second = deferred<unknown>()
    h_.createComment.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const el = await mountAt('/tasks/t1')
    await post(el, 'earlier')
    const sent = '  cafe\u0301\n'
    typeInto(el, inputId, sent)
    first.resolve({ kind: 'forbidden' })
    await flush()
    submitForm(el, formId)
    typeInto(el, inputId, 'next')
    h_.listComments.mockRejectedValueOnce(new Error('offline'))
    second.resolve({ kind: 'error', status: 502 })
    await flush()
    const originals = () => shownAll(el, originalId).map((field) => (field as HTMLTextAreaElement).value)
    expect(originals()).toEqual(['earlier', sent])
    h_.listComments.mockResolvedValueOnce(thread(comment({ body: 'café' })))
    clickOn(el, reloadId)
    await flush()
    expect(originals()).toEqual(['earlier'])
    expect(recoveryField(el, inputId).value).toBe('next')
    expect(shown(el, 'tasks-detail-comment-error')).toBeNull()
    expect(shown(el, reloadId)).toBeNull()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it.each(['stale', 'missing'])('keeps the %s post notice through edits and deletes', async (state) => {
    const el = await postWithFailedReread()
    if (state === 'missing') {
      h_.listComments.mockResolvedValueOnce(thread(old))
      clickOn(el, reloadId)
      await flush()
    }
    const noticeId = state === 'stale' ? staleId : missingId
    const notice = shown(el, noticeId)?.textContent
    expect(notice).toBeTruthy()
    h_.editComment.mockResolvedValueOnce({ kind: 'ok', comment: comment({ id: 'old', body: 'edited' }) })
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    typeInto(el, 'tasks-detail-comment-edit-input', 'edited')
    clickOn(el, 'tasks-detail-comment-edit-save')
    await flush()
    expect(shown(el, noticeId)?.textContent).toBe(notice)
    expect(recoveryField(el).value).toBe('hello')
    h_.deleteComment.mockResolvedValueOnce({ kind: 'validation', code: 'UNKNOWN' })
      .mockResolvedValueOnce({ kind: 'ok', comment: comment({ id: 'old', deleted: true, body: null }) })
    clickOn(el, 'tasks-detail-comment-delete')
    await flush()
    clickOn(el, 'tasks-detail-comment-delete-confirm-yes')
    await flush()
    expect(shown(el, noticeId)?.textContent).toBe(notice)
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).toContain('操作失败')
    clickOn(el, 'tasks-detail-comment-delete-confirm-yes')
    await flush()
    expect(shown(el, 'tasks-detail-comment-body')?.textContent).toBe('已删除')
    expect(shown(el, noticeId)?.textContent).toBe(notice)
    expect(recoveryField(el).value).toBe('hello')
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe(warning)
    expect(!!shown(el, reloadId)).toBe(state === 'stale')
    if (state === 'stale') {
      h_.listComments.mockResolvedValueOnce(thread(comment({ id: 'old', deleted: true, body: null }), posted))
      clickOn(el, reloadId)
      await flush()
      expect(shown(el, noticeId)).toBeNull()
      expect(recoveryField(el, inputId).value).toBe('')
    }
  })

  it('keeps appended rows, the editor and delete confirmation across capped rereads', async () => {
    const prefix = Array.from({ length: 2000 }, (_, i) => comment({ id: String(i), deleted: true, body: null }))
    h_.listComments.mockResolvedValueOnce(thread(...prefix)).mockResolvedValue({ ...thread(...prefix), total: 2003 })
    h_.createComment.mockResolvedValueOnce({ kind: 'ok', comment: old })
      .mockResolvedValueOnce({ kind: 'ok', comment: posted })
      .mockResolvedValueOnce({ kind: 'error', status: 502 })
    const el = await mountAt('/tasks/t1')
    await post(el)
    await post(el)
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    const editor = recoveryField(el, 'tasks-detail-comment-edit-input')
    typeInto(el, 'tasks-detail-comment-edit-input', 'unsaved edit')
    clickOn(el, 'tasks-detail-comment-delete')
    await flush()
    const confirm = shown(el, 'tasks-detail-comment-delete-confirm-yes')
    expect(confirm).toBeTruthy()
    await post(el, 'unconfirmed')
    for (const read of ['automatic', 'manual']) {
      if (read === 'manual') {
        clickOn(el, reloadId)
        await flush()
      }
      expect(shownAll(el, 'tasks-detail-comment').length).toBe(2002)
      expect(shown(el, 'tasks-detail-comment-edit-input')).toBe(editor)
      expect(editor.value).toBe('unsaved edit')
      expect(shown(el, 'tasks-detail-comment-delete-confirm-yes')).toBe(confirm)
      expect(shown(el, 'tasks-detail-comments-truncated')).toBeTruthy()
      expect(shown(el, staleId)?.textContent).toBe('评论未读全，暂时无法确认，请勿重发。')
      expect(shown(el, missingId)).toBeNull()
      expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe(warning)
      expect(recoveryField(el, inputId).value).toBe('unconfirmed')
    }
    expect(h_.listComments).toHaveBeenCalledTimes(3)
    expect(h_.createComment).toHaveBeenCalledTimes(3)
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(2)
  })

  it.each([
    { failure: { kind: 'forbidden' }, errorId: 'tasks-action-error' },
    { failure: { kind: 'not_found' }, errorId: 'tasks-action-error' },
    { failure: { kind: 'validation', code: 'COMMENT_TOO_LONG' }, errorId: 'tasks-detail-comment-error' },
    { failure: { kind: 'org_missing' }, errorId: 'tasks-view-org-missing' },
    { failure: { kind: 'error', status: 422 }, errorId: 'tasks-action-error' },
  ])('does not reread after refusal $failure', async ({ failure, errorId }) => {
    h_.createComment.mockResolvedValue(failure)
    const el = await mountAt('/tasks/t1')
    await post(el)
    expect(h_.listComments).toHaveBeenCalledTimes(1)
    expect(shown(el, errorId)).toBeTruthy()
    expect(el.textContent).not.toContain(warning)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('blocks a second post through the reread and keeps the next draft on confirmation', async () => {
    const read = deferred<unknown>()
    h_.listComments.mockResolvedValueOnce(thread(old)).mockReturnValueOnce(read.promise)
    h_.createComment.mockRejectedValueOnce(new Error('offline'))
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    const editor = shown(el, 'tasks-detail-comment-edit-input')
    await post(el)
    expect(h_.listComments).toHaveBeenCalledTimes(2)
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(true)
    await post(el, 'next')
    expect(h_.createComment).toHaveBeenCalledTimes(1)
    read.resolve(thread(old, posted))
    await flush()
    expect(shown(el, 'tasks-detail-comment-edit-input')).toBe(editor)
    expect((shown(el, inputId) as HTMLTextAreaElement).value).toBe('next')
    expect(shown(el, originalId)).toBeNull()
    expect(shown(el, 'tasks-detail-comment-error')).toBeNull()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it.each(['refused', 'unconfirmed'])('keeps the exact original selectable beside a new draft when %s', async (outcome) => {
    const pending = deferred<unknown>()
    h_.createComment.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    const sent = '  第一行\n第二行\n'
    await post(el, sent)
    typeInto(el, inputId, '下一条')
    h_.listComments.mockRejectedValueOnce(new Error('offline'))
    pending.resolve(outcome === 'refused' ? { kind: 'validation', code: 'COMMENT_TOO_LONG' } : { kind: 'error', status: 0 })
    await flush()

    const original = recoveryField(el)
    expect(original.readOnly).toBe(true)
    expect(original.disabled).toBe(false)
    expect(original.value).toBe(sent)
    original.select()
    expect([original.selectionStart, original.selectionEnd]).toEqual([0, sent.length])
    expect(original.closest('label')?.textContent).toContain('发送时的原文（可选中复制）')
    expect((shown(el, inputId) as HTMLTextAreaElement).value).toBe('下一条')
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe(outcome === 'refused' ? '评论内容过长' : warning)
    isZh.value = false
    await flush()
    expect(original.closest('label')?.textContent).toContain('Original comment (select to copy)')
    if (outcome === 'unconfirmed') {
      expect(shown(el, 'tasks-detail-comment-error')?.textContent).toContain('Check the comment list before posting again.')
    }
    h_.createComment.mockResolvedValueOnce({ kind: 'ok', comment: comment({ id: 'next', body: '下一条' }) })
      .mockResolvedValueOnce({ kind: 'ok', comment: comment({ id: 'sent', body: sent }) })
    submitForm(el, formId)
    await flush()
    expect(recoveryField(el).value).toBe(sent)
    await post(el, original.value)
    expect(h_.createComment.mock.calls.map(([, body]) => body)).toEqual([sent, '下一条', sent])
    expect(shown(el, originalId)).toBeNull()
  })

  it('keeps both texts accessible when missing organization guidance hides the form', async () => {
    const pending = deferred<unknown>()
    h_.createComment.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    await post(el)
    typeInto(el, inputId, 'next')
    pending.resolve({ kind: 'org_missing' })
    await flush()
    expect(shown(el, 'tasks-view-org-missing')).toBeTruthy()
    expect(shown(el, formId)).toBeNull()
    expect(recoveryField(el).value).toBe('hello')
    expect(recoveryField(el, 'tasks-detail-comment-draft').value).toBe('next')
  })

  it.each([
    [failed, 'error'], [{ kind: 'not_found' }, 'not-found'], [{ kind: 'forbidden' }, 'forbidden'],
  ] as const)('keeps both texts selectable through detail failure and recovery (%s)', async (failure, state) => {
    const el = await postWithFailedReread()
    typeInto(el, inputId, 'next\n')
    h_.completeTask.mockResolvedValueOnce({ kind: 'ok', done: true })
    h_.getTask.mockResolvedValueOnce(failure).mockResolvedValueOnce({ kind: 'ok', task: taskDetail({ status: 'done' }) })
    clickOn(el, 'tasks-detail-complete-button')
    await flush()
    expect(shown(el, `tasks-detail-${state}`)).toBeTruthy()
    expect(shown(el, formId)).toBeNull()
    for (const [id, value] of [[originalId, 'hello'], ['tasks-detail-comment-draft', 'next\n']]) {
      const field = recoveryField(el, id)
      expect(field.readOnly).toBe(true)
      expect(field.disabled).toBe(false)
      expect(field.value).toBe(value)
      field.select()
      expect([field.selectionStart, field.selectionEnd]).toEqual([0, value.length])
    }
    clickOn(el, 'tasks-detail-retry')
    await flush()
    expect(shown(el, 'tasks-detail-comment-draft')).toBeNull()
    expect(recoveryField(el, inputId).value).toBe('next\n')
    expect(recoveryField(el).value).toBe('hello')
    expect(shown(el, staleId)).toBeTruthy()
    expect(h_.completeTask).toHaveBeenCalledTimes(1)
    expect(h_.createComment).toHaveBeenCalledTimes(1)
    expect(h_.listComments).toHaveBeenCalledTimes(2)
  })

  it.each(['receipt', 'reread'])('keeps a newline added while waiting for a %s', async (source) => {
    const pending = deferred<unknown>()
    h_.createComment.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    await post(el)
    typeInto(el, inputId, 'hello\n')
    h_.listComments.mockResolvedValueOnce(thread(posted))
    pending.resolve(source === 'receipt' ? { kind: 'ok', comment: posted } : failed)
    await flush()
    expect(shown(el, originalId)).toBeNull()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(recoveryField(el, inputId).value).toBe('hello\n')
  })

  it.each(['compositionend', 'change'])('clears a posted comment after cancelling composition via %s', async event => {
    const pending = deferred<unknown>()
    h_.createComment.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    await post(el)
    const input = recoveryField(el, inputId)
    input.dispatchEvent(new Event('compositionstart'))
    typeInto(el, inputId, 'hellopin')
    pending.resolve({ kind: 'ok', comment: posted })
    await flush()
    expect(input.value).toBe('hellopin')
    input.value = 'hello'
    input.dispatchEvent(new Event(event))
    await flush()
    expect(input.value).toBe('')
    expect(unloadPrevented()).toBe(false)
    clickOn(el, 'tasks-detail-back-link')
    await flush(30)
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    expect(router!.currentRoute.value.path).toBe('/tasks')
  })

  it('keeps the original if a refusal arrives during composition', async () => {
    const pending = deferred<unknown>()
    h_.createComment.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    await post(el)
    const input = shown(el, inputId) as HTMLTextAreaElement
    input.dispatchEvent(new Event('compositionstart'))
    typeInto(el, inputId, '新')
    pending.resolve({ kind: 'forbidden' })
    await flush()
    input.dispatchEvent(new Event('compositionend'))
    await flush()
    expect(input.value).toBe('新')
    expect(recoveryField(el).value).toBe('hello')
  })

  it.each(['edit', 'post'])('preserves composition across a successful %s and saves the committed text', async (action) => {
    const edit = action === 'edit'
    const field = edit ? 'tasks-detail-comment-edit-input' : inputId
    const button = edit ? 'tasks-detail-comment-edit-save' : 'tasks-detail-comment-submit'
    const write = edit ? h_.editComment : h_.createComment
    const pending = deferred<unknown>()
    h_.listComments.mockResolvedValue(thread(old))
    write.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    if (edit) {
      clickOn(el, 'tasks-detail-comment-edit')
      await flush()
    }
    const input = shown(el, field) as HTMLTextAreaElement
    typeInto(el, field, '新')
    clickOn(el, button)
    await flush()
    input.dispatchEvent(new Event('compositionstart'))
    typeInto(el, field, '新ping')
    pending.resolve({ kind: 'ok', comment: comment({ id: edit ? 'old' : 'posted', body: '新' }) })
    await flush()
    expect(shown(el, field)).toBe(input)
    expect(input.value).toBe('新ping')
    input.value = '新评论'
    input.dispatchEvent(new Event('compositionend'))
    await flush()
    write.mockResolvedValueOnce({ kind: 'ok', comment: comment({ id: edit ? 'old' : 'second', body: '新评论' }) })
    clickOn(el, button)
    await flush()
    expect(write.mock.calls.map((args) => args[edit ? 2 : 1])).toEqual(['新', '新评论'])
    if (edit) expect(shown(el, field)).toBeNull()
    else expect(input.value).toBe('')
  })

  it('keeps the post model during composition and resets composition on remount', async () => {
    const pending = deferred<unknown>()
    h_.createComment.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ kind: 'ok', comment: comment({ id: 'another', body: 'another' }) })
    h_.addAssignee.mockResolvedValue({ kind: 'ok' })
    const el = await mountAt('/tasks/t1')
    await post(el)
    const first = shown(el, inputId)!
    first.dispatchEvent(new Event('compositionstart'))
    pending.resolve({ kind: 'ok', comment: posted })
    await flush()
    // Vue leaves the DOM alone while composing. A remount reveals the actual model.
    typeInto(el, 'tasks-detail-add-assignee-input', 'u9')
    submitForm(el, 'tasks-detail-add-assignee-form')
    await flush()
    const remounted = shown(el, inputId) as HTMLTextAreaElement
    expect(remounted).not.toBe(first)
    expect(remounted.value).toBe('hello')
    await post(el, 'another')
    expect(remounted.value).toBe('')
  })

  it('ends composition on change in both comment fields', async () => {
    h_.listComments.mockResolvedValue(thread(old))
    h_.createComment.mockResolvedValue({ kind: 'ok', comment: comment({ id: 'posted', body: '评论' }) })
    h_.editComment.mockResolvedValue({ kind: 'ok', comment: old })
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    for (const field of [inputId, 'tasks-detail-comment-edit-input']) {
      const input = shown(el, field)!
      input.dispatchEvent(new Event('compositionstart'))
      typeInto(el, field, '评论')
      input.dispatchEvent(new Event('change'))
    }
    submitForm(el, formId)
    await flush()
    expect((shown(el, inputId) as HTMLTextAreaElement).value).toBe('')
    clickOn(el, 'tasks-detail-comment-edit-save')
    await flush()
    expect(shown(el, 'tasks-detail-comment-edit-input')).toBeNull()
  })

  it('resets composition when a comment editor is cancelled', async () => {
    h_.listComments.mockResolvedValue(thread(old))
    h_.editComment.mockResolvedValue({ kind: 'ok', comment: old })
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    shown(el, 'tasks-detail-comment-edit-input')!.dispatchEvent(new Event('compositionstart'))
    clickOn(el, 'tasks-detail-comment-edit-cancel')
    await flush()
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    clickOn(el, 'tasks-detail-comment-edit-save')
    await flush()
    expect(h_.editComment).toHaveBeenCalledTimes(1)
    expect(shown(el, 'tasks-detail-comment-edit-input')).toBeNull()
  })

  it('keeps both texts without another read when a late post fails after returning to the same task', async () => {
    const pending = deferred<unknown>()
    h_.createComment.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    await post(el)
    await router!.push('/tasks')
    await router!.push('/tasks/t1')
    await flush()
    typeInto(el, inputId, 'current')
    pending.resolve({ kind: 'error', status: 500 })
    await flush()
    expect(h_.listComments).toHaveBeenCalledTimes(2)
    expect(h_.createComment).toHaveBeenCalledTimes(1)
    expect(recoveryField(el).readOnly).toBe(true)
    expect(recoveryField(el).value).toBe('hello')
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe(warning)
    expect((shown(el, inputId) as HTMLTextAreaElement).value).toBe('current')
    h_.createComment.mockResolvedValueOnce({ kind: 'ok', comment: posted })
    await post(el, recoveryField(el).value)
    expect(sentKeys()[1]).toBe(sentKeys()[0])
  })

  describe('comment recovery across visits', () => {
    const editId = 'tasks-detail-comment-edit-input'
    const editDraftId = 'tasks-detail-comment-edit-draft'
    const body = '  交接\n明天继续\n'

    beforeEach(() => {
      h_.getTask.mockImplementation(async (id: string) => ({ kind: 'ok', task: taskDetail({ id }) }))
      h_.listComments.mockImplementation(async (id: string) => id === 't1' ? thread(old) : thread())
    })

    async function visit(path: string): Promise<void> {
      await router!.push(path)
      await flush(20)
      expect(router!.currentRoute.value.path).toBe(path)
    }

    async function startEdit(el: HTMLElement) {
      const pending = deferred<unknown>()
      h_.editComment.mockReturnValueOnce(pending.promise)
      clickOn(el, 'tasks-detail-comment-edit')
      await flush()
      typeInto(el, editId, body)
      clickOn(el, 'tasks-detail-comment-edit-save')
      await flush()
      expect(unloadPrevented()).toBe(false)
      return pending
    }

    it.each(['offline', 'refused', 'missing', 'unmounted', 'returned'])('recovers the exact post and retries only on demand (%s)', async (when) => {
      const pending = deferred<unknown>()
      h_.createComment.mockReturnValueOnce(pending.promise)
      const el = await mountAt('/tasks/t1')
      router!.addRoute({ path: '/other', component: { render: () => h('div') } })
      await post(el, body)
      expect(unloadPrevented()).toBe(false)
      if (when === 'missing') {
        pending.resolve(failed)
        await flush()
        expect(shown(el, missingId)).toBeTruthy()
      }
      await visit(when === 'unmounted' ? '/other' : '/tasks/t2')
      if (when !== 'unmounted') expect(recoveryField(el, inputId).value).toBe('')
      if (when === 'returned') await visit('/tasks/t1')
      if (when !== 'missing') pending.resolve(when === 'refused' ? { kind: 'forbidden' } : failed)
      await flush()
      if (when !== 'returned') await visit('/tasks/t1')
      expect(recoveryField(el, inputId).value).toBe(body)
      expect(h_.createComment).toHaveBeenCalledTimes(1)
      h_.createComment.mockResolvedValueOnce({ kind: 'ok', comment: comment({ id: 'saved', body }) })
      submitForm(el, formId)
      await flush()
      expect(h_.createComment.mock.calls[1]).toEqual(['t1', body, sentKeys()[0]])
      await visit('/tasks')
      await visit('/tasks/t1')
      expect(recoveryField(el, inputId).value).toBe('')
      expect(shown(el, originalId)).toBeNull()
    })

    it.each(['success', 'reread'])('removes the recovered post on %s and retires its key', async (outcome) => {
      const el = await mountAt('/tasks/t1')
      const pending = deferred<unknown>()
      h_.createComment.mockReturnValueOnce(pending.promise)
      await post(el)
      await visit('/tasks')
      pending.resolve(outcome === 'success' ? { kind: 'ok', comment: posted } : failed)
      await flush()
      if (outcome === 'reread') h_.listComments.mockResolvedValueOnce(thread(old, posted))
      await visit('/tasks/t1')
      expect(shown(el, originalId)).toBeNull()
      expect(recoveryField(el, inputId).value).toBe('')
      expect(h_.createComment).toHaveBeenCalledTimes(1)
      h_.createComment.mockResolvedValueOnce({ kind: 'ok', comment: comment({ id: 'again' }) })
      await post(el)
      expect(sentKeys()[1]).not.toBe(sentKeys()[0])
    })

    it('does not resurrect a post already found on return when its response fails late', async () => {
      const pending = deferred<unknown>()
      h_.createComment.mockReturnValueOnce(pending.promise)
      const el = await mountAt('/tasks/t1')
      await post(el)
      await visit('/tasks')
      h_.listComments.mockResolvedValueOnce(thread(old, posted))
      await visit('/tasks/t1')
      pending.resolve(failed)
      await flush()
      expect(recoveryField(el, inputId).value).toBe('')
      expect(shown(el, originalId)).toBeNull()
      expect(shownAll(el, 'tasks-detail-comment')).toHaveLength(2)
      expect(h_.createComment).toHaveBeenCalledTimes(1)
      expect(h_.listComments).toHaveBeenCalledTimes(2)
    })

    it('keeps a recovered edit copyable if a later read replaces the row with a tombstone', async () => {
      const el = await mountAt('/tasks/t1')
      const pending = await startEdit(el)
      await visit('/tasks')
      pending.resolve(failed)
      await visit('/tasks/t1')
      expect(recoveryField(el, editId).value).toBe(body)
      h_.createComment.mockResolvedValueOnce(failed)
      h_.listComments.mockResolvedValueOnce(thread({ ...old, deleted: true, body: null }))
      await post(el, 'next')
      expect(shown(el, 'tasks-detail-comment-edit-save')).toBeNull()
      expect(recoveryField(el, editDraftId).readOnly).toBe(true)
      expect(recoveryField(el, editDraftId).value).toBe(body)
      expect(unloadPrevented()).toBe(true)
    })

    it.each(['failed', 'deleted', 'missing', 'new edit', 'success'])('keeps an edit after leaving during save (%s)', async (outcome) => {
      const el = await mountAt('/tasks/t1')
      const pending = await startEdit(el)
      await visit('/tasks')
      if (outcome === 'new edit') {
        await visit('/tasks/t1')
        clickOn(el, 'tasks-detail-comment-edit')
        await flush()
        typeInto(el, editId, '新的修改')
      }
      pending.resolve(outcome === 'success' ? { kind: 'ok', comment: { ...old, body } } : failed)
      await flush()
      if (outcome === 'deleted') h_.listComments.mockResolvedValueOnce(thread({ ...old, deleted: true, body: null }))
      if (outcome === 'missing') h_.listComments.mockResolvedValueOnce(thread())
      if (outcome !== 'new edit') await visit('/tasks/t1')
      expect(h_.editComment).toHaveBeenCalledTimes(1)
      if (outcome === 'success') {
        expect(shown(el, editId)).toBeNull()
        expect(shown(el, editDraftId)).toBeNull()
      } else if (outcome === 'failed') {
        expect(recoveryField(el, editId).value).toBe(body)
        expect(shown(el, 'tasks-detail-comment-edit-error')?.textContent).toContain('修改未保存')
        expect(unloadPrevented()).toBe(true)
        h_.editComment.mockResolvedValueOnce({ kind: 'ok', comment: { ...old, body } })
        clickOn(el, 'tasks-detail-comment-edit-save')
        await flush()
        expect(h_.editComment.mock.calls[1]).toEqual(['t1', 'old', body])
        await visit('/tasks')
        await visit('/tasks/t1')
        expect(shown(el, editId)).toBeNull()
        expect(shown(el, editDraftId)).toBeNull()
      } else {
        expect(recoveryField(el, editDraftId).readOnly).toBe(true)
        expect(recoveryField(el, editDraftId).value).toBe(body)
        if (outcome === 'new edit') expect(recoveryField(el, editId).value).toBe('新的修改')
        else expect(shown(el, 'tasks-detail-comment-edit-save')).toBeNull()
        if (outcome === 'deleted') expect(shown(el, 'tasks-detail-comment-body')?.textContent).toBe('已删除')
      }
    })

    it.each(['account', 'org'])('clears pending and unconfirmed comments on %s change, even after switching back', async (change) => {
      const token = (sub: string, tenantId: string) => `h.${btoa(JSON.stringify({ sub, tenantId }))}.s`
      const first = token('u1', 'a')
      const previous = localStorage.getItem('auth_token')
      const switchTo = (next: string) => {
        localStorage.setItem('auth_token', next)
        window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      }
      try {
        switchTo(first)
        const el = await mountAt('/tasks/t1')
        h_.createComment.mockResolvedValueOnce(failed)
        await post(el)
        const edit = await startEdit(el)
        await visit('/tasks/t2')
        const pending = deferred<unknown>()
        h_.createComment.mockReturnValueOnce(pending.promise)
        await post(el, body)
        switchTo(change === 'account' ? token('u2', 'a') : token('u1', 'b'))
        await flush(20)
        switchTo(first)
        await flush(20)
        pending.resolve(failed)
        edit.resolve(failed)
        await flush()
        expect(recoveryField(el, inputId).value).toBe('')
        expect(shown(el, originalId)).toBeNull()
        await visit('/tasks/t1')
        expect(recoveryField(el, inputId).value).toBe('')
        expect(shown(el, originalId)).toBeNull()
        expect(shown(el, editId)).toBeNull()
        expect(shown(el, editDraftId)).toBeNull()
        h_.createComment.mockResolvedValueOnce({ kind: 'ok', comment: posted })
        await post(el)
        expect(sentKeys()[2]).not.toBe(sentKeys()[0])
      } finally {
        if (previous === null) localStorage.removeItem('auth_token')
        else localStorage.setItem('auth_token', previous)
      }
    })
  })

  it.each(['task', 'account', 'task during retry', 'account during retry'])('discards originals and late rereads when switching %s', async (scope) => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'first-viewer')
    try {
      const pending = deferred<unknown>()
      h_.createComment.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({ kind: 'error', status: 503 })
      const el = await mountAt('/tasks/t1')
      await post(el, 'original')
      typeInto(el, inputId, 'next')
      pending.resolve({ kind: 'forbidden' })
      await flush()
      expect(recoveryField(el).value).toBe('original')
      const read = deferred<unknown>()
      if (scope.endsWith('during retry')) h_.listComments.mockResolvedValueOnce({ kind: 'error' })
      h_.listComments.mockReturnValueOnce(read.promise)
      await post(el, 'late')
      if (scope.endsWith('during retry')) {
        expect(shown(el, staleId)).toBeTruthy()
        clickOn(el, reloadId)
        await flush()
      }
      const probe = h_.listComments.mock.calls.at(-1)?.[1].isSuperseded
      expect(probe()).toBe(false)
      if (scope.startsWith('task')) {
        h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ id: 't2' }) })
        await router!.push('/tasks/t2')
      } else {
        localStorage.setItem('auth_token', 'second-viewer')
        h_.getCurrentUserId.mockResolvedValue('u2')
        window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      }
      await flush()
      expect(probe()).toBe(true)
      expect(shown(el, staleId)).toBeNull()
      expect(shown(el, reloadId)).toBeNull()
      expect(shown(el, originalId)).toBeNull()
      expect((shown(el, inputId) as HTMLTextAreaElement).value).toBe('')
      typeInto(el, inputId, 'current')
      read.resolve(thread(comment({ body: 'late' })))
      await flush()
      expect(shown(el, 'tasks-detail-comment')).toBeNull()
      expect(shown(el, 'tasks-detail-comment-error')).toBeNull()
      expect(shown(el, originalId)).toBeNull()
      expect((shown(el, inputId) as HTMLTextAreaElement).value).toBe('current')
      expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })
})

describe('TasksView detail — comments', () => {
  it('renders a live comment\'s body and a tombstone as 已删除', async () => {
    h_.listComments.mockResolvedValue({
      kind: 'ok',
      items: [comment({ id: 'c1', body: 'hello there' }), comment({ id: 'c2', deleted: true, body: null })],
    })
    const el = await mountAt('/tasks/t1')

    const rows = shownAll(el, 'tasks-detail-comment')
    expect(rows).toHaveLength(2)
    expect(rows[0].querySelector('[data-testid="tasks-detail-comment-body"]')?.textContent).toBe('hello there')
    expect(rows[1].querySelector('[data-testid="tasks-detail-comment-body"]')?.textContent).toBe('已删除')
  })

  it('preserves line breaks in the comment body', async () => {
    const body = 'First line\n  Second line'
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ body })] })
    const el = await mountAt('/tasks/t1')

    const rendered = shown(el, 'tasks-detail-comment-body')
    expect(rendered?.classList.contains('tasks-view__comment-body')).toBe(true)
    expect(rendered?.textContent).toBe(body)
    const source = (await import('../src/views/tasks/TasksView.vue?raw')).default
    expect(source).toMatch(/\.tasks-view__comment-body\s*\{[^}]*white-space:\s*pre-wrap;/)
  })

  it('shows the creation time on live and deleted comments', async () => {
    const { formatViewerInstant } = await import('../src/tasks/tasksDateDisplay')
    const items = [
      comment({ id: 'c1', createdAt: '2026-09-28T10:15:00Z' }),
      comment({ id: 'c2', deleted: true, body: null, createdAt: '2026-09-29T12:30:00+08:00' }),
    ]
    h_.listComments.mockResolvedValue({ kind: 'ok', items })
    const el = await mountAt('/tasks/t1')

    const rows = shownAll(el, 'tasks-detail-comment')
    expect(rows).toHaveLength(items.length)
    rows.forEach((row, index) => {
      const { createdAt } = items[index]
      const time = row.querySelector('time[data-testid="tasks-detail-comment-time"]')
      expect(time?.getAttribute('datetime')).toBe(createdAt)
      expect(time?.textContent).toBe(formatViewerInstant(createdAt, undefined, 'zh-CN'))
    })
  })

  it('keeps the next comment typed while a comment is being sent, and shows the sent one once', async () => {
    const sent = comment({ id: 'c9', body: 'First' })
    const first = deferred<{ kind: 'ok'; comment: typeof sent }>()
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [sent] })
    h_.createComment.mockReturnValueOnce(first.promise)
    const el = await mountAt('/tasks/t1')
    const input = shown(el, 'tasks-detail-comment-input') as HTMLTextAreaElement
    const type = async (value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input'))
      await flush()
    }
    const send = async () => {
      shown(el, 'tasks-detail-comment-form')!.dispatchEvent(new Event('submit', { cancelable: true }))
      await flush()
    }
    await type('First')
    await send()
    await type('Second')
    first.resolve({ kind: 'ok', comment: sent })
    await flush()
    expect(input.value).toBe('Second')
    expect(shownAll(el, 'tasks-detail-comment')).toHaveLength(1)
    h_.createComment.mockResolvedValueOnce({ kind: 'ok', comment: comment({ id: 'c10', body: 'Second' }) })
    await send()
    expect(h_.createComment.mock.calls.map(([, body]) => body)).toEqual(['First', 'Second'])
    expect(input.value).toBe('')
    expect(shownAll(el, 'tasks-detail-comment')).toHaveLength(2)
  })

  it('keeps an edit changed while it is being saved open, and closes it once saved as it stands', async () => {
    const saved = (body: string) => ({ kind: 'ok', comment: comment({ id: 'c1', body }) })
    const first = deferred<ReturnType<typeof saved>>()
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c1', body: 'Old' })] })
    h_.editComment.mockReturnValueOnce(first.promise)
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    const input = shown(el, 'tasks-detail-comment-edit-input') as HTMLTextAreaElement
    const type = async (value: string) => {
      input.value = value
      input.dispatchEvent(new Event('input'))
      await flush()
    }
    await type('New')
    clickOn(el, 'tasks-detail-comment-edit-save')
    await flush()
    await type('Newer')
    first.resolve(saved('New'))
    await flush()
    expect((shown(el, 'tasks-detail-comment-edit-input') as HTMLTextAreaElement).value).toBe('Newer')
    h_.editComment.mockResolvedValueOnce(saved('Newer'))
    clickOn(el, 'tasks-detail-comment-edit-save')
    await flush()
    expect(shown(el, 'tasks-detail-comment-edit-input')).toBeNull()
    expect(shown(el, 'tasks-detail-comment-body')?.textContent).toBe('Newer')
  })

  it('names both comment textareas and the three by-id inputs', async () => {
    h_.getCurrentUserId.mockResolvedValue('u1')
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment()] })
    const el = await mountAt('/tasks/t1')

    expect(shown(el, 'tasks-detail-add-assignee-input')?.getAttribute('aria-label')).toBe('添加负责人（用户ID）')
    expect(shown(el, 'tasks-detail-set-parent-input')?.getAttribute('aria-label')).toBe('设为子任务（填写父任务ID）')
    expect(shown(el, 'tasks-detail-add-follower-input')?.getAttribute('aria-label')).toBe('添加关注人（用户ID）')
    expect(shown(el, 'tasks-detail-comment-input')?.getAttribute('aria-label')).toBe('评论内容')
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    expect(shown(el, 'tasks-detail-comment-edit-input')?.getAttribute('aria-label')).toBe('编辑评论内容')
  })

  it('a listComments error shows tasks-detail-comments-error WITHOUT blanking the rendered task', async () => {
    h_.listComments.mockResolvedValue({ kind: 'error', status: 500 })
    const el = await mountAt('/tasks/t1')

    expect(shown(el, 'tasks-detail-comments-error')).toBeTruthy()
    expect(shown(el, 'tasks-detail')).toBeTruthy()
    expect(shown(el, 'tasks-detail-title')).toBeTruthy()
  })

  it('submitting a non-blank comment calls createComment and appends it to the list on success', async () => {
    h_.createComment.mockResolvedValue({ kind: 'ok', comment: comment({ id: 'c9', body: 'new one' }) })
    const el = await mountAt('/tasks/t1')

    const textarea = shown(el, 'tasks-detail-comment-input') as HTMLTextAreaElement
    textarea.value = 'new one'
    textarea.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).click()
    await flush()

    expect(h_.createComment).toHaveBeenCalledWith('t1', 'new one', expect.stringMatching(/^[A-Za-z0-9_-]{8,64}$/))
    expect(shownAll(el, 'tasks-detail-comment')).toHaveLength(1)
    expect((shown(el, 'tasks-detail-comment-input') as HTMLTextAreaElement).value).toBe('')
  })

  it('a blank comment is rejected CLIENT-SIDE — createComment is never called', async () => {
    const el = await mountAt('/tasks/t1')

    const textarea = shown(el, 'tasks-detail-comment-input') as HTMLTextAreaElement
    textarea.value = '   '
    textarea.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).click()
    await flush()

    expect(h_.createComment).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe('评论内容不能为空')
  })

  it('a >5000-code-point comment is rejected CLIENT-SIDE — createComment is never called', async () => {
    const el = await mountAt('/tasks/t1')

    const textarea = shown(el, 'tasks-detail-comment-input') as HTMLTextAreaElement
    textarea.value = 'x'.repeat(5001)
    textarea.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).click()
    await flush()

    expect(h_.createComment).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe('评论内容过长')
  })

  it('a SERVER-side COMMENT_TOO_LONG validation (defense in depth) shows the same exact message', async () => {
    h_.createComment.mockResolvedValue({ kind: 'validation', code: 'COMMENT_TOO_LONG' })
    const el = await mountAt('/tasks/t1')

    const textarea = shown(el, 'tasks-detail-comment-input') as HTMLTextAreaElement
    textarea.value = 'looks fine client-side'
    textarea.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).click()
    await flush()

    expect(h_.createComment).toHaveBeenCalled()
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe('评论内容过长')
  })

  describe('own-comment gating (edit/delete)', () => {
    it('shows edit/delete ONLY on the viewer\'s own comment when the current-user id resolves', async () => {
      h_.getCurrentUserId.mockResolvedValue('viewer1')
      h_.listComments.mockResolvedValue({
        kind: 'ok',
        items: [comment({ id: 'mine', authorId: 'viewer1' }), comment({ id: 'theirs', authorId: 'someoneElse' })],
      })
      const el = await mountAt('/tasks/t1')

      const rows = shownAll(el, 'tasks-detail-comment')
      const mineRow = rows.find((r) => r.textContent?.includes('viewer1'))!
      const theirsRow = rows.find((r) => r.textContent?.includes('someoneElse'))!
      expect(mineRow.querySelector('[data-testid="tasks-detail-comment-edit"]')).toBeTruthy()
      expect(mineRow.querySelector('[data-testid="tasks-detail-comment-delete"]')).toBeTruthy()
      expect(theirsRow.querySelector('[data-testid="tasks-detail-comment-edit"]')).toBeNull()
      expect(theirsRow.querySelector('[data-testid="tasks-detail-comment-delete"]')).toBeNull()
    })

    it('falls back to showing edit/delete on EVERY comment when the viewer id cannot be resolved', async () => {
      h_.getCurrentUserId.mockResolvedValue(null)
      h_.listComments.mockResolvedValue({
        kind: 'ok',
        items: [comment({ id: 'a', authorId: 'someone' }), comment({ id: 'b', authorId: 'someoneElse' })],
      })
      const el = await mountAt('/tasks/t1')

      expect(shownAll(el, 'tasks-detail-comment-edit')).toHaveLength(2)
      expect(shownAll(el, 'tasks-detail-comment-delete')).toHaveLength(2)
    })

    it('never shows edit/delete on a tombstone, even for the viewer\'s own (fallback) comments', async () => {
      h_.getCurrentUserId.mockResolvedValue(null)
      h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'a', deleted: true, body: null })] })
      const el = await mountAt('/tasks/t1')

      expect(shown(el, 'tasks-detail-comment-edit')).toBeNull()
      expect(shown(el, 'tasks-detail-comment-delete')).toBeNull()
    })

    it('while the viewer id is still resolving (pending), edit/delete are hidden on every comment', async () => {
      const pendingId = deferred<string | null>()
      h_.getCurrentUserId.mockReturnValue(pendingId.promise)
      h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'a', authorId: 'u1' })] })
      const el = await mountAt('/tasks/t1')

      expect(shown(el, 'tasks-detail-comment-edit')).toBeNull()

      pendingId.resolve('u1')
      await flush()
      expect(shown(el, 'tasks-detail-comment-edit')).toBeTruthy()
    })
  })

  it('editing a comment: start edit, save calls editComment, and updates the row in place', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c1', authorId: 'viewer1', body: 'old' })] })
    h_.editComment.mockResolvedValue({ kind: 'ok', comment: comment({ id: 'c1', authorId: 'viewer1', body: 'new' }) })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-comment-edit') as HTMLButtonElement).click()
    await flush()
    const editInput = shown(el, 'tasks-detail-comment-edit-input') as HTMLTextAreaElement
    expect(editInput.value).toBe('old')
    editInput.value = 'new'
    editInput.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-comment-edit-save') as HTMLButtonElement).click()
    await flush()

    expect(h_.editComment).toHaveBeenCalledWith('t1', 'c1', 'new')
    expect(shown(el, 'tasks-detail-comment-edit-input')).toBeNull()
    expect(shown(el, 'tasks-detail-comment-body')?.textContent).toBe('new')
  })

  it('cancel-editing discards the draft without calling editComment', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c1', authorId: 'viewer1', body: 'old' })] })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-comment-edit') as HTMLButtonElement).click()
    await flush()
    ;(shown(el, 'tasks-detail-comment-edit-cancel') as HTMLButtonElement).click()
    await flush()

    expect(h_.editComment).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-detail-comment-body')?.textContent).toBe('old')
  })

  it('deleting a comment calls deleteComment and replaces the row with the returned tombstone', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c1', authorId: 'viewer1', body: 'bye' })] })
    h_.deleteComment.mockResolvedValue({ kind: 'ok', comment: comment({ id: 'c1', authorId: 'viewer1', deleted: true, body: null }) })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-comment-delete') as HTMLButtonElement).click()
    await flush()
    ;(shown(el, 'tasks-detail-comment-delete-confirm-yes') as HTMLButtonElement).click()
    await flush()

    expect(h_.deleteComment).toHaveBeenCalledWith('t1', 'c1')
    expect(shown(el, 'tasks-detail-comment-body')?.textContent).toBe('已删除')
    expect(shown(el, 'tasks-detail-comment-edit')).toBeNull()
  })

  function mountOwnComments(...ids: string[]): Promise<HTMLElement> {
    h_.getCurrentUserId.mockResolvedValue('u1')
    h_.listComments.mockResolvedValue({ kind: 'ok', items: ids.map((id) => comment({ id })), total: ids.length })
    return mountAt('/tasks/t1')
  }

  it.each(['switch', 'cancel'])('asks before a dirty comment %s and returns focus to the same edit', async (action) => {
    const el = await mountOwnComments('a', 'b', 'c')
    const [first, second, third] = shownAll(el, 'tasks-detail-comment')
    const request = () => action === 'switch'
      ? clickOn(second, 'tasks-detail-comment-edit') : clickOn(first, 'tasks-detail-comment-edit-cancel')
    clickOn(first, 'tasks-detail-comment-edit')
    await flush()
    const input = shown(first, 'tasks-detail-comment-edit-input') as HTMLTextAreaElement
    const draft = '长评论\n'.repeat(500)
    typeInto(first, 'tasks-detail-comment-edit-input', draft)
    typeInto(el, 'tasks-detail-comment-input', 'next')
    clickOn(third, 'tasks-detail-comment-delete')
    await flush()
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    request()
    await flush()
    expect(shownAll(el, 'tasks-description-leave')).toHaveLength(1)
    const prompt = shown(el, 'tasks-description-leave')!
    expect(prompt.getAttribute('role')).toBe('group')
    expect(prompt.getAttribute('aria-labelledby')).toBe('tasks-description-prompt')
    expect(prompt.querySelector('#tasks-description-prompt')?.textContent).toBe('要放弃对这条评论的修改吗？')
    const keep = shown(prompt, 'tasks-description-continue')!
    expect(keep.getAttribute('aria-describedby')).toBe('tasks-description-prompt')
    expect(document.activeElement).toBe(keep)
    const repeat = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
    keep.dispatchEvent(repeat)
    expect(repeat.defaultPrevented).toBe(true)
    keep.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true }))
    await flush()
    expect(shown(el, 'tasks-description-leave')).toBe(prompt)
    if (action === 'switch') keep.click()
    else keep.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    expect(document.activeElement).toBe(input)
    expect(input.value).toBe(draft)
    expect(shown(third, 'tasks-detail-comment-delete-prompt')).toBeTruthy()
    request()
    await flush()
    clickOn(el, 'tasks-description-discard')
    await flush()
    expect(shown(first, 'tasks-detail-comment-body')?.textContent).toBe('hello')
    expect(!!shown(second, 'tasks-detail-comment-edit-input')).toBe(action === 'switch')
    expect((shown(el, 'tasks-detail-comment-input') as HTMLTextAreaElement).value).toBe('next')
    expect(h_.editComment).not.toHaveBeenCalled()
    expect(h_.deleteComment).not.toHaveBeenCalled()
  })

  it('switches a reverted edit directly and ignores blank new comments', async () => {
    const el = await mountOwnComments('a', 'b')
    const [first, second] = shownAll(el, 'tasks-detail-comment')
    typeInto(el, 'tasks-detail-comment-input', ' \n\t\u200b')
    clickOn(first, 'tasks-detail-comment-edit')
    await flush()
    expect(unloadPrevented()).toBe(false)
    typeInto(first, 'tasks-detail-comment-edit-input', '')
    expect(unloadPrevented()).toBe(true)
    typeInto(first, 'tasks-detail-comment-edit-input', 'hello')
    expect(unloadPrevented()).toBe(false)
    clickOn(second, 'tasks-detail-comment-edit')
    await flush()
    expect(shown(second, 'tasks-detail-comment-edit-input')).toBeTruthy()
    clickOn(second, 'tasks-detail-comment-edit-cancel')
    await flush()
    expect(shown(el, 'tasks-detail-comment-edit-input')).toBeNull()
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    expect(unloadPrevented()).toBe(false)
  })

  it('Delete shows the comment prompt and focuses Confirm without sending a request', async () => {
    const el = await mountOwnComments('c1')
    clickOn(el, 'tasks-detail-comment-delete')
    await flush()

    expect(h_.deleteComment).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-detail-comment-edit')).toBeNull()
    expect(shown(el, 'tasks-detail-comment-delete')).toBeNull()
    const prompt = shown(el, 'tasks-detail-comment-delete-prompt')
    const confirm = shown(el, 'tasks-detail-comment-delete-confirm-yes')
    expect(prompt?.id).toBe('tasks-detail-comment-delete-prompt')
    expect(prompt?.textContent).toBe('确认删除这条评论？删除后无法恢复。')
    expect(confirm?.getAttribute('aria-describedby')).toBe(prompt?.id)
    expect(confirm?.textContent).toBe('确认删除')
    expect(shown(el, 'tasks-detail-comment-delete-confirm-cancel')?.textContent).toBe('取消')
    expect(document.activeElement).toBe(confirm)
  })

  it('Cancel restores Edit and Delete and focuses the same comment’s Delete without sending a request', async () => {
    const el = await mountOwnComments('c1', 'c2')
    const second = shownAll(el, 'tasks-detail-comment')[1]
    clickOn(second, 'tasks-detail-comment-delete')
    await flush()
    clickOn(second, 'tasks-detail-comment-delete-confirm-cancel')
    await flush()

    expect(h_.deleteComment).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-detail-comment-delete-prompt')).toBeNull()
    expect(shown(el, 'tasks-detail-comment-delete-confirm-yes')).toBeNull()
    expect(shown(el, 'tasks-detail-comment-delete-confirm-cancel')).toBeNull()
    expect(shown(second, 'tasks-detail-comment-edit')).toBeTruthy()
    expect(shown(second, 'tasks-detail-comment-delete')).toBeTruthy()
    expect(document.activeElement).toBe(shown(second, 'tasks-detail-comment-delete'))
  })

  it('Confirm deletes only the selected comment once and disables both buttons while pending', async () => {
    const pending = deferred<unknown>()
    h_.deleteComment.mockReturnValue(pending.promise)
    const el = await mountOwnComments('c1', 'c2')
    const [first, second] = shownAll(el, 'tasks-detail-comment')
    clickOn(second, 'tasks-detail-comment-delete')
    await flush()
    clickOn(second, 'tasks-detail-comment-delete-confirm-yes')
    // Click again before Vue renders the disabled buttons.
    clickOn(second, 'tasks-detail-comment-delete-confirm-yes')
    await flush()

    expect(h_.deleteComment.mock.calls).toEqual([['t1', 'c2']])
    expect((shown(second, 'tasks-detail-comment-delete-confirm-yes') as HTMLButtonElement).disabled).toBe(true)
    expect((shown(second, 'tasks-detail-comment-delete-confirm-cancel') as HTMLButtonElement).disabled).toBe(true)
    pending.resolve({ kind: 'ok', comment: comment({ id: 'c2', deleted: true, body: null }) })
    await flush()

    expect(shown(el, 'tasks-detail-comment-delete-prompt')).toBeNull()
    expect(shown(first, 'tasks-detail-comment-body')?.textContent).toBe('hello')
    expect(shown(second, 'tasks-detail-comment-body')?.textContent).toBe('已删除')
  })

  it.each([
    { failure: { kind: 'validation', code: 'UNKNOWN' }, errorId: 'tasks-detail-comment-error' },
    { failure: { kind: 'not_found' }, errorId: 'tasks-action-error' },
  ])('a failed comment delete keeps the confirmation open and shows $errorId', async ({ failure, errorId }) => {
    h_.deleteComment.mockResolvedValue(failure)
    const el = await mountOwnComments('c1')
    clickOn(el, 'tasks-detail-comment-delete')
    await flush()
    clickOn(el, 'tasks-detail-comment-delete-confirm-yes')
    await flush()

    expect(shown(el, errorId)?.textContent?.trim()).toBe('操作失败，请稍后重试')
    expect(shown(el, 'tasks-detail-comment-body')?.textContent).toBe('hello')
    expect(shown(el, 'tasks-detail-comment-delete-prompt')).toBeTruthy()
    expect((shown(el, 'tasks-detail-comment-delete-confirm-yes') as HTMLButtonElement).disabled).toBe(false)
    expect((shown(el, 'tasks-detail-comment-delete-confirm-cancel') as HTMLButtonElement).disabled).toBe(false)
  })

  it('a held Enter does not press Confirm; a fresh one is left alone', async () => {
    const el = await mountOwnComments('c1')
    clickOn(el, 'tasks-detail-comment-delete')
    await flush()
    const confirm = shown(el, 'tasks-detail-comment-delete-confirm-yes')!
    const press = (repeat: boolean) => {
      const event = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })
      confirm.dispatchEvent(event)
      return event.defaultPrevented
    }

    expect(press(true)).toBe(true)
    expect(press(false)).toBe(false)
  })

  it.each([
    { outcome: 'success', result: { kind: 'ok', comment: comment({ id: 'c2', deleted: true, body: null }) } },
    { outcome: 'refusal', result: { kind: 'validation', code: 'UNKNOWN' } },
  ])('focus dropped by the disabled Confirm returns to the comment after $outcome', async ({ outcome, result }) => {
    const pending = deferred<unknown>()
    h_.deleteComment.mockReturnValue(pending.promise)
    const el = await mountOwnComments('c1', 'c2')
    const second = shownAll(el, 'tasks-detail-comment')[1]
    clickOn(second, 'tasks-detail-comment-delete')
    await flush()
    clickOn(second, 'tasks-detail-comment-delete-confirm-yes')
    await flush()
    // A browser drops focus when the button is disabled; jsdom does not, and cannot blur it either.
    const input = shown(el, 'tasks-detail-comment-input')!
    input.focus()
    input.blur()
    expect(document.activeElement).toBe(document.body)
    pending.resolve(result)
    await flush()

    expect(document.activeElement).toBe(outcome === 'success' ? second : shown(second, 'tasks-detail-comment-delete-confirm-yes'))
  })

  it('a comment delete leaves focus where the viewer moved it meanwhile', async () => {
    const pending = deferred<unknown>()
    h_.deleteComment.mockReturnValue(pending.promise)
    const el = await mountOwnComments('c1')
    clickOn(el, 'tasks-detail-comment-delete')
    await flush()
    clickOn(el, 'tasks-detail-comment-delete-confirm-yes')
    await flush()
    const input = shown(el, 'tasks-detail-comment-input')!
    input.focus()
    pending.resolve({ kind: 'ok', comment: comment({ id: 'c1', deleted: true, body: null }) })
    await flush()

    expect(document.activeElement).toBe(input)
  })

  it.each([
    { result: { kind: 'validation', code: 'UNKNOWN' }, errorId: 'tasks-detail-comment-error' },
    { result: { kind: 'not_found' }, errorId: 'tasks-action-error' },
  ])('an earlier refusal in $errorId is cleared by Cancel and by asking about another comment', async ({ result, errorId }) => {
    h_.deleteComment.mockResolvedValue(result)
    const el = await mountOwnComments('c1', 'c2')
    const [first, second] = shownAll(el, 'tasks-detail-comment')
    const refuseFirst = async () => {
      clickOn(first, 'tasks-detail-comment-delete')
      await flush()
      clickOn(first, 'tasks-detail-comment-delete-confirm-yes')
      await flush()
      expect(shown(el, errorId)).toBeTruthy()
    }
    await refuseFirst()
    clickOn(first, 'tasks-detail-comment-delete-confirm-cancel')
    await flush()
    expect(shown(el, errorId)).toBeNull()
    await refuseFirst()
    clickOn(second, 'tasks-detail-comment-delete')
    await flush()
    expect(shown(el, errorId)).toBeNull()
  })

  it.each(['tasks-detail-comment-edit', 'a refused post'])('the page error of a refused delete is cleared by %s', async (next) => {
    h_.deleteComment.mockResolvedValue({ kind: 'not_found' })
    const el = await mountOwnComments('c1', 'c2')
    const [first, second] = shownAll(el, 'tasks-detail-comment')
    clickOn(first, 'tasks-detail-comment-delete')
    await flush()
    clickOn(first, 'tasks-detail-comment-delete-confirm-yes')
    await flush()
    expect(shown(el, 'tasks-action-error')).toBeTruthy()
    if (next === 'tasks-detail-comment-edit') clickOn(second, next)
    else shown(el, 'tasks-detail-comment-form')!.dispatchEvent(new Event('submit', { cancelable: true }))
    await flush()
    expect(shown(el, 'tasks-action-error')).toBeNull()
  })

  it('asking to delete a comment and cancelling keep the error of a refused post', async () => {
    h_.deleteComment.mockResolvedValue({ kind: 'validation', code: 'UNKNOWN' })
    const el = await mountOwnComments('c1')
    const postNothing = async () => {
      shown(el, 'tasks-detail-comment-form')!.dispatchEvent(new Event('submit', { cancelable: true }))
      await flush()
    }
    await postNothing()
    const refused = shown(el, 'tasks-detail-comment-error')?.textContent
    expect(refused).toBeTruthy()
    clickOn(el, 'tasks-detail-comment-delete')
    await flush()
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe(refused)
    // The refused post also replaces the message of a delete refused before it.
    clickOn(el, 'tasks-detail-comment-delete-confirm-yes')
    await flush()
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).not.toBe(refused)
    await postNothing()
    clickOn(el, 'tasks-detail-comment-delete-confirm-cancel')
    await flush()
    expect(shown(el, 'tasks-detail-comment-error')?.textContent).toBe(refused)
  })

  it('losing the permission closes the confirmation, and regaining it does not reopen it', async () => {
    h_.addAssignee.mockResolvedValue({ kind: 'ok', task: { id: 't1', status: 'open', completionMode: 'all', assignees: [] } })
    const el = await mountOwnComments('c1')
    clickOn(el, 'tasks-detail-comment-delete')
    await flush()
    const reload = async (canComment: boolean) => {
      h_.getTask.mockResolvedValue({ kind: 'ok', task: taskDetail({ canComment }) })
      const input = shown(el, 'tasks-detail-add-assignee-input') as HTMLInputElement
      input.value = 'u9'
      input.dispatchEvent(new Event('input'))
      await flush()
      input.closest('form')!.dispatchEvent(new Event('submit', { cancelable: true }))
      await flush()
    }
    await reload(true)
    expect(shown(el, 'tasks-detail-comment-delete-prompt')).toBeTruthy()
    await reload(false)
    expect(shown(el, 'tasks-detail-comment-delete-prompt')).toBeNull()
    expect(shown(el, 'tasks-detail-comment-delete')).toBeNull()
    await reload(true)
    expect(shown(el, 'tasks-detail-comment-delete')).toBeTruthy()
    expect(shown(el, 'tasks-detail-comment-delete-prompt')).toBeNull()
  })

  it('editing another comment closes the delete confirmation', async () => {
    const el = await mountOwnComments('c1', 'c2')
    const [first, second] = shownAll(el, 'tasks-detail-comment')
    clickOn(first, 'tasks-detail-comment-delete')
    await flush()
    expect(shown(first, 'tasks-detail-comment-delete-prompt')).toBeTruthy()
    clickOn(second, 'tasks-detail-comment-edit')
    await flush()

    expect(shown(second, 'tasks-detail-comment-edit-input')).toBeTruthy()
    expect(shown(el, 'tasks-detail-comment-delete-prompt')).toBeNull()
    expect(shown(first, 'tasks-detail-comment-delete')).toBeTruthy()
    expect(h_.deleteComment).not.toHaveBeenCalled()
  })

  it('leaving the task and coming back closes the comment delete confirmation', async () => {
    const el = await mountOwnComments('c1')
    clickOn(el, 'tasks-detail-comment-delete')
    await flush()
    expect(shown(el, 'tasks-detail-comment-delete-prompt')).toBeTruthy()
    await router!.push('/tasks')
    await flush()
    await router!.push('/tasks/t1')
    await flush()

    expect(shown(el, 'tasks-detail-comment-delete-prompt')).toBeNull()
    expect(shown(el, 'tasks-detail-comment-delete')).toBeTruthy()
    expect(h_.deleteComment).not.toHaveBeenCalled()
  })

  it('Delete on a second comment moves the only confirmation and its focus to that row', async () => {
    const el = await mountOwnComments('c1', 'c2')
    const [first, second] = shownAll(el, 'tasks-detail-comment')
    clickOn(first, 'tasks-detail-comment-delete')
    await flush()
    expect(shown(first, 'tasks-detail-comment-delete-prompt')).toBeTruthy()
    clickOn(second, 'tasks-detail-comment-delete')
    await flush()

    expect(shownAll(el, 'tasks-detail-comment-delete-prompt')).toHaveLength(1)
    expect(shown(first, 'tasks-detail-comment-edit')).toBeTruthy()
    expect(shown(first, 'tasks-detail-comment-delete')).toBeTruthy()
    expect(shown(second, 'tasks-detail-comment-delete-prompt')).toBeTruthy()
    expect(document.activeElement).toBe(shown(second, 'tasks-detail-comment-delete-confirm-yes'))
    expect(h_.deleteComment).not.toHaveBeenCalled()
  })

  it('another author’s comment and an own tombstone offer no Delete or confirmation', async () => {
    h_.getCurrentUserId.mockResolvedValue('u1')
    h_.listComments.mockResolvedValue({
      kind: 'ok',
      items: [comment({ id: 'theirs', authorId: 'u2' }), comment({ id: 'deleted', deleted: true, body: null })],
    })
    const el = await mountAt('/tasks/t1')

    expect(shownAll(el, 'tasks-detail-comment')).toHaveLength(2)
    expect(shown(el, 'tasks-detail-comment-delete')).toBeNull()
    expect(shown(el, 'tasks-detail-comment-delete-prompt')).toBeNull()
    expect(shown(el, 'tasks-detail-comment-delete-confirm-yes')).toBeNull()
    expect(shown(el, 'tasks-detail-comment-delete-confirm-cancel')).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------
// Delete task (§3.7)
// ---------------------------------------------------------------------------------------------

describe('TasksView detail — delete task', () => {
  it('clicking delete shows an inline confirm step, NOT window.confirm, and deleteTask is not yet called', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm')
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-delete') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-detail-delete-confirm')).toBeTruthy()
    expect(shown(el, 'tasks-detail-delete')).toBeNull()
    expect(h_.deleteTask).not.toHaveBeenCalled()
    expect(confirmSpy).not.toHaveBeenCalled()
  })

  it('cancelling the confirm step hides it again without calling deleteTask', async () => {
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-delete') as HTMLButtonElement).click()
    await flush()
    ;(shown(el, 'tasks-detail-delete-confirm-cancel') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-detail-delete-confirm')).toBeNull()
    expect(shown(el, 'tasks-detail-delete')).toBeTruthy()
    expect(h_.deleteTask).not.toHaveBeenCalled()
  })

  it('confirming delete calls deleteTask, notifies the badge, and navigates to /tasks on success', async () => {
    h_.deleteTask.mockResolvedValue({ kind: 'ok', id: 't1', deleted: true })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-delete') as HTMLButtonElement).click()
    await flush()
    ;(shown(el, 'tasks-detail-delete-confirm-yes') as HTMLButtonElement).click()
    // More cycles than the default: this chain is deleteTask's own await PLUS router.push's
    // internal navigation-guard resolution, which takes more microtask hops than a plain state
    // update.
    await flush(20)

    expect(h_.deleteTask).toHaveBeenCalledWith('t1')
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(router!.currentRoute.value.path).toBe('/tasks')
  })

  it('a 409 HAS_CHILDREN shows 请先删除子任务 inline, stays on the confirm step\'s page, and does not navigate', async () => {
    h_.deleteTask.mockResolvedValue({ kind: 'conflict', code: 'HAS_CHILDREN' })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-delete') as HTMLButtonElement).click()
    await flush()
    ;(shown(el, 'tasks-detail-delete-confirm-yes') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-detail-delete-error')?.textContent).toBe('请先删除子任务')
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    expect(shown(el, 'tasks-detail')).toBeTruthy()
  })

  it('a 409 TASK_BUSY shows a retry message inline and does not navigate', async () => {
    h_.deleteTask.mockResolvedValue({ kind: 'conflict', code: 'TASK_BUSY' })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-delete') as HTMLButtonElement).click()
    await flush()
    ;(shown(el, 'tasks-detail-delete-confirm-yes') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-detail-delete-error')?.textContent).toBe('任务正在被修改，请稍后重试')
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
  })

  it('a comment containing U+0000 is stopped client-side with its own message, no request sent', async () => {
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-comment-input', 'a\u0000b')
    await flush()
    submitForm(el, 'tasks-detail-comment-form')
    await flush()

    expect(h_.createComment).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-detail-comment-error')?.textContent?.trim()).toBe('评论包含无法保存的字符')
  })

  it('a server 422 COMMENT_INVALID_CHAR maps to the same message', async () => {
    h_.createComment.mockResolvedValue({ kind: 'validation', code: 'COMMENT_INVALID_CHAR' })
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-comment-input', 'hello')
    await flush()
    submitForm(el, 'tasks-detail-comment-form')
    await flush()

    expect(h_.createComment).toHaveBeenCalledTimes(1)
    expect(shown(el, 'tasks-detail-comment-error')?.textContent?.trim()).toBe('评论包含无法保存的字符')
  })

  it('a forbidden delete result shows the generic tasks-action-error banner and does not navigate', async () => {
    h_.deleteTask.mockResolvedValue({ kind: 'forbidden' })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-delete') as HTMLButtonElement).click()
    await flush()
    ;(shown(el, 'tasks-detail-delete-confirm-yes') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-action-error')?.textContent).toBe('您没有权限修改此任务')
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
  })

  it('an org_missing (422) delete result replaces the detail with the org-guidance block', async () => {
    h_.deleteTask.mockResolvedValue({ kind: 'org_missing' })
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-delete') as HTMLButtonElement).click()
    await flush()
    ;(shown(el, 'tasks-detail-delete-confirm-yes') as HTMLButtonElement).click()
    await flush()

    expect(shown(el, 'tasks-view-org-missing')).toBeTruthy()
  })

  it('disables the confirm/cancel buttons while deleteTask is pending', async () => {
    const pending = deferred<{ kind: 'ok'; id: string; deleted: true }>()
    h_.deleteTask.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')

    ;(shown(el, 'tasks-detail-delete') as HTMLButtonElement).click()
    await flush()
    ;(shown(el, 'tasks-detail-delete-confirm-yes') as HTMLButtonElement).click()
    await flush()

    expect((shown(el, 'tasks-detail-delete-confirm-yes') as HTMLButtonElement).disabled).toBe(true)
    expect((shown(el, 'tasks-detail-delete-confirm-cancel') as HTMLButtonElement).disabled).toBe(true)

    pending.resolve({ kind: 'ok', id: 't1', deleted: true })
    await flush()
  })
})

// ---------------------------------------------------------------------------------------------
// Late-result guard for M3 actions (token-based, not `taskId.value !== id` — see the "UNLIKE
// onDetailComplete/onDetailReopen" comment above the M3 handlers in TasksView.vue).
// ---------------------------------------------------------------------------------------------

describe('TasksView detail — M3 action late-result guard', () => {
  it('setParent on t1 while navigating to t2: a late ok does not reload t1 over t2, but still notifies the badge', async () => {
    const pendingSetParent = deferred<{ kind: 'ok'; id: string; parentId: string | null; depth: number }>()
    h_.getTask.mockImplementation(async (id: string) => ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}` }) }))
    h_.setParent.mockReturnValue(pendingSetParent.promise)
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-set-parent-input') as HTMLInputElement
    input.value = 'p1'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-set-parent-submit') as HTMLButtonElement).click()
    await flush()

    await router!.push('/tasks/t2')
    await flush()
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')

    pendingSetParent.resolve({ kind: 'ok', id: 't1', parentId: 'p1', depth: 1 })
    await flush()

    // Still t2 — a mutant that drops the token check (or restores the weaker `taskId.value !== id`
    // check, which cannot distinguish "still t1" from "left and came back to t1") would call
    // `loadDetail('t1')` here and clobber this.
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')
    expect(el.textContent).not.toContain('Title-t1')
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it('the token guard also catches "left t1 for the list, then came back to t1" — taskId.value alone would not', async () => {
    const pendingSetParent = deferred<{ kind: 'ok'; id: string; parentId: string | null; depth: number }>()
    h_.getTask.mockImplementation(async (id: string) => ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}` }) }))
    h_.setParent.mockReturnValue(pendingSetParent.promise)
    const el = await mountAt('/tasks/t1')

    const input = shown(el, 'tasks-detail-set-parent-input') as HTMLInputElement
    input.value = 'p1'
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-detail-set-parent-submit') as HTMLButtonElement).click()
    await flush()

    // Leave t1 for the list, then come straight back to t1 — `taskId.value` ends up 't1' again,
    // identical to where the pending action started, but TWO navigation edges happened.
    await router!.push('/tasks')
    await flush()
    await router!.push('/tasks/t1')
    await flush()
    const getTaskCallsBeforeResolve = h_.getTask.mock.calls.length

    pendingSetParent.resolve({ kind: 'ok', id: 't1', parentId: 'p1', depth: 1 })
    await flush()

    // No EXTRA getTask call beyond whatever the two navigations themselves already triggered.
    expect(h_.getTask.mock.calls.length).toBe(getTaskCallsBeforeResolve)
  })
})

// ---------------------------------------------------------------------------------------------
// Review round 1 (M3 frontend): Leave gating from the detail body, per-handler late-result and
// pending guards, navigation resets, the edit pre-check, the generic-banner fallback, and error
// text mappings. Every block here was added because a mutant of the guard it pins survived the
// earlier suite.
// ---------------------------------------------------------------------------------------------

function typeInto(el: HTMLElement, testid: string, value: string): void {
  const input = shown(el, testid) as HTMLInputElement | HTMLTextAreaElement
  input.value = value
  input.dispatchEvent(new Event('input'))
}

function clickOn(el: HTMLElement, testid: string): void {
  ;(shown(el, testid) as HTMLButtonElement).click()
}

function submitForm(el: HTMLElement, testid: string): void {
  ;(shown(el, testid) as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }))
}

describe('TasksView detail — row abilities from the detail body (contract §3.2)', () => {
  const EDIT_CONTROLS = [
    'tasks-detail-assignee-remove',
    'tasks-detail-add-assignee-form',
    'tasks-detail-completion-mode-select',
    'tasks-detail-set-parent-form',
    'tasks-detail-make-independent',
    'tasks-detail-follower-remove',
    'tasks-detail-add-follower-form',
  ]
  const COMMENT_CONTROLS = ['tasks-detail-comment-form', 'tasks-detail-comment-edit', 'tasks-detail-comment-delete']
  const DELETE_CONTROLS = ['tasks-detail-delete-section', 'tasks-detail-delete']

  async function mountWith(flags: Record<string, boolean>): Promise<HTMLElement> {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.getTask.mockResolvedValue({
      kind: 'ok',
      task: {
        ...taskDetail({ parentId: 'p1', depth: 1, assignees: [{ userId: 'u2', completedAt: null }] }),
        followers: ['u5'],
        ...flags,
      },
    })
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c1', authorId: 'viewer1' })], total: 1 })
    return mountAt('/tasks/t1')
  }

  it('control: with no ability flags in the body every control renders (older body)', async () => {
    const el = await mountWith({})
    for (const testid of [...EDIT_CONTROLS, ...COMMENT_CONTROLS, ...DELETE_CONTROLS]) {
      expect(shown(el, testid), testid).toBeTruthy()
    }
  })

  it('control: all three flags true renders every control', async () => {
    const el = await mountWith({ canEdit: true, canDelete: true, canComment: true })
    for (const testid of [...EDIT_CONTROLS, ...COMMENT_CONTROLS, ...DELETE_CONTROLS]) {
      expect(shown(el, testid), testid).toBeTruthy()
    }
  })

  it('canEdit: false hides membership, completion-mode and parent controls only', async () => {
    const el = await mountWith({ canEdit: false, canDelete: true, canComment: true })
    for (const testid of EDIT_CONTROLS) expect(shown(el, testid), testid).toBeNull()
    for (const testid of [...COMMENT_CONTROLS, ...DELETE_CONTROLS]) expect(shown(el, testid), testid).toBeTruthy()
    // The read-only content stays: the assignee row, the follower row and the parent link.
    expect(shownAll(el, 'tasks-detail-assignee').length).toBeGreaterThan(0)
    expect(shownAll(el, 'tasks-detail-follower')).toHaveLength(1)
    expect(shown(el, 'tasks-detail-parent')).toBeTruthy()
  })

  it('canDelete: false hides the delete section only', async () => {
    const el = await mountWith({ canEdit: true, canDelete: false, canComment: true })
    for (const testid of DELETE_CONTROLS) expect(shown(el, testid), testid).toBeNull()
    for (const testid of [...EDIT_CONTROLS, ...COMMENT_CONTROLS]) expect(shown(el, testid), testid).toBeTruthy()
  })

  it('canComment: false hides the composer and own-comment edit/delete, and keeps the thread readable', async () => {
    const el = await mountWith({ canEdit: true, canDelete: true, canComment: false })
    for (const testid of COMMENT_CONTROLS) expect(shown(el, testid), testid).toBeNull()
    for (const testid of [...EDIT_CONTROLS, ...DELETE_CONTROLS]) expect(shown(el, testid), testid).toBeTruthy()
    expect(shownAll(el, 'tasks-detail-comment')).toHaveLength(1)
  })
})

describe('TasksView detail — a comment thread longer than the client reads', () => {
  it('says so when the loaded items are fewer than total', async () => {
    h_.listComments.mockResolvedValue({
      kind: 'ok',
      items: [comment({ id: 'c1' }), comment({ id: 'c2' })],
      total: 5,
    })
    const el = await mountAt('/tasks/t1')
    expect(shownAll(el, 'tasks-detail-comment')).toHaveLength(2)
    expect(shown(el, 'tasks-detail-comments-truncated')?.textContent).toBe('评论较多，未全部显示；较新的评论可能不在下方列表中')
  })

  it('passes a supersede probe that turns true once a newer comments read starts', async () => {
    const el = await mountAt('/tasks/t1')
    const firstProbe = h_.listComments.mock.calls.at(-1)?.[1]?.isSuperseded as (() => boolean) | undefined
    expect(typeof firstProbe).toBe('function')
    expect(firstProbe?.()).toBe(false)
    await router!.push('/tasks/t2')
    await flush()
    expect(firstProbe?.()).toBe(true)
    expect(shown(el, 'tasks-detail')).toBeTruthy()
  })

  it('shows no hint when the whole thread was loaded', async () => {
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c1' })], total: 1 })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-comments-truncated')).toBeNull()
  })
})

describe('TasksView detail — Leave and followers from the detail body', () => {
  it('shows Leave when the detail body says canLeave: true, with no follower write first', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.getTask.mockResolvedValue({ kind: 'ok', task: { ...taskDetail(), canLeave: true } })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-leave')).toBeTruthy()
  })

  it('hides Leave when the detail body says canLeave: false, even if the viewer is in its followers', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.getTask.mockResolvedValue({ kind: 'ok', task: { ...taskDetail(), followers: ['viewer1'], canLeave: false } })
    const el = await mountAt('/tasks/t1')
    expect(shownAll(el, 'tasks-detail-follower')).toHaveLength(1)
    expect(shown(el, 'tasks-detail-leave')).toBeNull()
  })

  it('renders the follower list straight from the detail body when it carries one', async () => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: { ...taskDetail(), followers: ['u5', 'u6'] } })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-followers-unknown')).toBeNull()
    expect(shownAll(el, 'tasks-detail-follower')).toHaveLength(2)
  })
})

describe('TasksView detail — late results on the other M3 handlers', () => {
  beforeEach(() => {
    h_.getTask.mockImplementation(async (id: string) => ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}` }) }))
  })

  it('addAssignee: a late ok for t1 leaves t2 and the draft typed on t2 alone, and still notifies', async () => {
    const pending = deferred<unknown>()
    h_.addAssignee.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-add-assignee-input', 'u9')
    await flush()
    clickOn(el, 'tasks-detail-add-assignee-submit')
    await flush()

    await router!.push('/tasks/t2')
    await flush()
    typeInto(el, 'tasks-detail-add-assignee-input', 'draft-on-t2')
    await flush()
    const getTaskCalls = h_.getTask.mock.calls.length

    pending.resolve({ kind: 'ok', task: { id: 't1', status: 'open', completionMode: 'all', assignees: [] } })
    await flush()

    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')
    expect((shown(el, 'tasks-detail-add-assignee-input') as HTMLInputElement).value).toBe('draft-on-t2')
    expect(h_.getTask.mock.calls.length).toBe(getTaskCalls)
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it('deleteComment: a late 403 for t1 shows no banner on t2', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c1', authorId: 'viewer1' })] })
    const pending = deferred<unknown>()
    h_.deleteComment.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-comment-delete')
    await flush()
    clickOn(el, 'tasks-detail-comment-delete-confirm-yes')
    await flush()

    await router!.push('/tasks/t2')
    await flush()
    pending.resolve({ kind: 'forbidden' })
    await flush()

    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')
    expect(shown(el, 'tasks-action-error')).toBeNull()
  })

  it('deleteComment: a late 403 after t1 -> list -> t1 shows no banner either (token, not id)', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c1', authorId: 'viewer1' })] })
    const pending = deferred<unknown>()
    h_.deleteComment.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-comment-delete')
    await flush()
    clickOn(el, 'tasks-detail-comment-delete-confirm-yes')
    await flush()

    await router!.push('/tasks')
    await flush()
    await router!.push('/tasks/t1')
    await flush()
    pending.resolve({ kind: 'forbidden' })
    await flush()

    expect(shown(el, 'tasks-action-error')).toBeNull()
  })

  it('deleteTask: a late ok for t1 does not pull the viewer off t2, but still notifies', async () => {
    const pending = deferred<unknown>()
    h_.deleteTask.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-delete')
    await flush()
    clickOn(el, 'tasks-detail-delete-confirm-yes')
    await flush()

    await router!.push('/tasks/t2')
    await flush()
    pending.resolve({ kind: 'ok', id: 't1', deleted: true })
    await flush()
    // Let any navigation the late result might start run to completion before asserting.
    await new Promise((resolve) => setTimeout(resolve, 0))
    await flush()

    expect(router!.currentRoute.value.fullPath).toBe('/tasks/t2')
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it('addFollower: a late ok for t1 leaves t2\'s followers unknown, and still notifies', async () => {
    const pending = deferred<unknown>()
    h_.addFollower.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-add-follower-input', 'u5')
    await flush()
    clickOn(el, 'tasks-detail-add-follower-submit')
    await flush()

    await router!.push('/tasks/t2')
    await flush()
    pending.resolve({ kind: 'ok', task: { id: 't1', followers: ['u5'] } })
    await flush()

    expect(shown(el, 'tasks-detail-followers-unknown')).toBeTruthy()
    expect(shown(el, 'tasks-detail-followers')).toBeNull()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it('a late result for t1 does not clear the pending flag of an action already running on t2', async () => {
    const onT1 = deferred<unknown>()
    const onT2 = deferred<unknown>()
    h_.setParent.mockReturnValue(onT1.promise)
    h_.addAssignee.mockReturnValue(onT2.promise)
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-set-parent-input', 'p1')
    await flush()
    clickOn(el, 'tasks-detail-set-parent-submit')
    await flush()

    await router!.push('/tasks/t2')
    await flush()
    typeInto(el, 'tasks-detail-add-assignee-input', 'u9')
    await flush()
    clickOn(el, 'tasks-detail-add-assignee-submit')
    await flush()
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(true)

    onT1.resolve({ kind: 'ok', id: 't1', parentId: 'p1', depth: 1 })
    await flush()
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(true)

    onT2.resolve({ kind: 'ok', task: { id: 't2', status: 'open', completionMode: 'all', assignees: [] } })
    await flush()
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('TasksView detail — per-task state resets on navigation', () => {
  beforeEach(() => {
    h_.getTask.mockImplementation(async (id: string) => ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}` }) }))
  })

  it('a follower list and Leave learned on t1 do not carry over to t2', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.addFollower.mockResolvedValue({ kind: 'ok', task: { id: 't1', followers: ['viewer1'] } })
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-add-follower-input', 'viewer1')
    await flush()
    clickOn(el, 'tasks-detail-add-follower-submit')
    await flush()
    expect(shown(el, 'tasks-detail-leave')).toBeTruthy()

    await router!.push('/tasks/t2')
    await flush()

    expect(shown(el, 'tasks-detail-followers-unknown')).toBeTruthy()
    expect(shown(el, 'tasks-detail-followers')).toBeNull()
    expect(shown(el, 'tasks-detail-leave')).toBeNull()
  })

  it('a delete confirm opened on t1 is not armed on t2', async () => {
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-delete')
    await flush()
    expect(shown(el, 'tasks-detail-delete-confirm')).toBeTruthy()

    await router!.push('/tasks/t2')
    await flush()

    expect(shown(el, 'tasks-detail-delete-confirm')).toBeNull()
    expect(h_.deleteTask).not.toHaveBeenCalled()
  })

  it('comments for t1 that arrive after t2\'s never replace t2\'s comments', async () => {
    const forT1 = deferred<unknown>()
    const forT2 = deferred<unknown>()
    h_.listComments.mockImplementation((id: string) => (id === 't1' ? forT1.promise : forT2.promise))
    const el = await mountAt('/tasks/t1')
    await router!.push('/tasks/t2')
    await flush()

    forT2.resolve({ kind: 'ok', items: [comment({ id: 'c2', taskId: 't2', body: 'from-t2' })], total: 1 })
    await flush()
    forT1.resolve({ kind: 'ok', items: [comment({ id: 'c1', taskId: 't1', body: 'from-t1' })], total: 1 })
    await flush()

    const bodies = shownAll(el, 'tasks-detail-comment-body').map((node) => node.textContent)
    expect(bodies).toEqual(['from-t2'])
  })
})

describe('TasksView detail — one action at a time', () => {
  it('setCompletionMode: a second change while the first is pending is ignored', async () => {
    const pending = deferred<unknown>()
    h_.setCompletionMode.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')
    const select = shown(el, 'tasks-detail-completion-mode-select') as HTMLSelectElement
    select.value = 'any'
    select.dispatchEvent(new Event('change'))
    await flush()
    select.value = 'any'
    select.dispatchEvent(new Event('change'))
    await flush()

    expect(h_.setCompletionMode).toHaveBeenCalledTimes(1)
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(true)
    pending.resolve({ kind: 'ok', task: { id: 't1', status: 'open', completionMode: 'any', assignees: [] } })
    await flush()
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(false)
  })

  it('addAssignee: a second submit while the first is pending is ignored', async () => {
    const pending = deferred<unknown>()
    h_.addAssignee.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-add-assignee-input', 'u9')
    await flush()
    submitForm(el, 'tasks-detail-add-assignee-form')
    await flush()
    submitForm(el, 'tasks-detail-add-assignee-form')
    await flush()

    expect(h_.addAssignee).toHaveBeenCalledTimes(1)
    expect((shown(el, 'tasks-detail-add-assignee-submit') as HTMLButtonElement).disabled).toBe(true)
    pending.resolve({ kind: 'ok', task: { id: 't1', status: 'open', completionMode: 'all', assignees: [] } })
    await flush()
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(false)
  })

  it('addFollower: a second submit while the first is pending is ignored', async () => {
    const pending = deferred<unknown>()
    h_.addFollower.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-add-follower-input', 'u5')
    await flush()
    submitForm(el, 'tasks-detail-add-follower-form')
    await flush()
    submitForm(el, 'tasks-detail-add-follower-form')
    await flush()

    expect(h_.addFollower).toHaveBeenCalledTimes(1)
    expect((shown(el, 'tasks-detail-add-follower-submit') as HTMLButtonElement).disabled).toBe(true)
    pending.resolve({ kind: 'ok', task: { id: 't1', followers: ['u5'] } })
    await flush()
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(false)
  })

  it('createComment: a second submit while the first is pending is ignored', async () => {
    const pending = deferred<unknown>()
    h_.createComment.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-comment-input', 'hello')
    await flush()
    submitForm(el, 'tasks-detail-comment-form')
    await flush()
    submitForm(el, 'tasks-detail-comment-form')
    await flush()

    expect(h_.createComment).toHaveBeenCalledTimes(1)
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(true)
    pending.resolve({ kind: 'ok', comment: comment({ id: 'c9', body: 'hello' }) })
    await flush()
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(false)
  })

  it('deleteComment: a second click while the first is pending is ignored', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c1', authorId: 'viewer1' })] })
    const pending = deferred<unknown>()
    h_.deleteComment.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-comment-delete')
    await flush()
    clickOn(el, 'tasks-detail-comment-delete-confirm-yes')
    await flush()
    clickOn(el, 'tasks-detail-comment-delete-confirm-yes')
    await flush()

    expect(h_.deleteComment).toHaveBeenCalledTimes(1)
    pending.resolve({ kind: 'ok', comment: comment({ id: 'c1', authorId: 'viewer1', deleted: true, body: null }) })
    await flush()
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(false)
  })

  it('saving an edited comment: a second click while the first is pending is ignored', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c1', authorId: 'viewer1', body: 'old' })] })
    const pending = deferred<unknown>()
    h_.editComment.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    typeInto(el, 'tasks-detail-comment-edit-input', 'new')
    await flush()
    clickOn(el, 'tasks-detail-comment-edit-save')
    await flush()
    clickOn(el, 'tasks-detail-comment-edit-save')
    await flush()

    expect(h_.editComment).toHaveBeenCalledTimes(1)
    pending.resolve({ kind: 'ok', comment: comment({ id: 'c1', authorId: 'viewer1', body: 'new' }) })
    await flush()
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(false)
  })
})

describe('TasksView detail — edit pre-check, generic fallback, error text', () => {
  async function startEditingOwnComment(): Promise<HTMLElement> {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c1', authorId: 'viewer1', body: 'old' })] })
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    return el
  }

  it('an edit to a blank body is rejected client-side with 评论内容不能为空', async () => {
    const el = await startEditingOwnComment()
    typeInto(el, 'tasks-detail-comment-edit-input', '   ')
    await flush()
    clickOn(el, 'tasks-detail-comment-edit-save')
    await flush()
    expect(h_.editComment).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-detail-comment-edit-error')?.textContent).toBe('评论内容不能为空')
  })

  it('an edit over 5000 code points is rejected client-side with 评论内容过长', async () => {
    const el = await startEditingOwnComment()
    typeInto(el, 'tasks-detail-comment-edit-input', 'x'.repeat(5001))
    await flush()
    clickOn(el, 'tasks-detail-comment-edit-save')
    await flush()
    expect(h_.editComment).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-detail-comment-edit-error')?.textContent).toBe('评论内容过长')
  })

  it('a server-side COMMENT_TOO_LONG on edit shows 评论内容过长 next to the editor', async () => {
    h_.editComment.mockResolvedValue({ kind: 'validation', code: 'COMMENT_TOO_LONG' })
    const el = await startEditingOwnComment()
    typeInto(el, 'tasks-detail-comment-edit-input', 'new')
    await flush()
    clickOn(el, 'tasks-detail-comment-edit-save')
    await flush()
    expect(shown(el, 'tasks-detail-comment-edit-error')?.textContent).toBe('评论内容过长')
  })

  it('a validation result on delete (no per-call handler) falls back to the generic banner and stays on the task', async () => {
    h_.deleteTask.mockResolvedValue({ kind: 'validation', code: 'SOMETHING' })
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-delete')
    await flush()
    clickOn(el, 'tasks-detail-delete-confirm-yes')
    await flush()
    expect(shown(el, 'tasks-action-error')?.textContent?.trim()).toBe('操作失败，请稍后重试')
    expect(router!.currentRoute.value.fullPath).toBe('/tasks/t1')
  })

  it('a conflict result on setParent (no per-call handler) falls back to the generic banner', async () => {
    h_.setParent.mockResolvedValue({ kind: 'conflict', code: 'SOMETHING' })
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-set-parent-input', 'p1')
    await flush()
    clickOn(el, 'tasks-detail-set-parent-submit')
    await flush()
    expect(shown(el, 'tasks-action-error')?.textContent?.trim()).toBe('操作失败，请稍后重试')
    expect(shown(el, 'tasks-detail-parent-error')).toBeNull()
  })

  it('a LIMIT validation on addFollower shows 人数已达上限 next to the follower form', async () => {
    h_.addFollower.mockResolvedValue({ kind: 'validation', code: 'LIMIT' })
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-add-follower-input', 'u5')
    await flush()
    clickOn(el, 'tasks-detail-add-follower-submit')
    await flush()
    expect(shown(el, 'tasks-detail-follower-error')?.textContent?.trim()).toBe('人数已达上限')
  })

  it('shows the comments loading state while listComments is pending', async () => {
    const pending = deferred<unknown>()
    h_.listComments.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-comments-loading')).toBeTruthy()
    pending.resolve({ kind: 'ok', items: [] })
    await flush()
    expect(shown(el, 'tasks-detail-comments-loading')).toBeNull()
  })

  it('when resolving the viewer id throws, comments fall back to the id-unavailable mode without an unhandled rejection', async () => {
    h_.getCurrentUserId.mockRejectedValue(new Error('auth unavailable'))
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'a', authorId: 'someone' })] })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-comment-edit')).toBeTruthy()
  })
})

// ---------------------------------------------------------------------------------------------
// Review round 1, re-verified items: each M3 handler clears a stale banner at its start and
// notifies the badge once on success; draft inputs, inline errors and an open comment editor do
// not survive a navigation; a comment posted while the list is not loaded still shows up.
// ---------------------------------------------------------------------------------------------

type ActionRow = {
  name: string
  mock: keyof typeof h_
  task?: Partial<TaskDetailFixture> & { followers?: string[]; canLeave?: boolean }
  ownComment?: boolean
  act: (el: HTMLElement) => Promise<void>
  ok: unknown
}

const membershipOk = { kind: 'ok', task: { id: 't1', status: 'open', completionMode: 'all', assignees: [] } }
const followersOk = { kind: 'ok', task: { id: 't1', followers: [] } }

const ACTION_ROWS: ActionRow[] = [
  {
    name: 'setParent', mock: 'setParent', ok: { kind: 'ok', id: 't1', parentId: 'p1', depth: 1 },
    act: async (el) => { typeInto(el, 'tasks-detail-set-parent-input', 'p1'); await flush(); clickOn(el, 'tasks-detail-set-parent-submit') },
  },
  {
    name: 'makeIndependent', mock: 'setParent', task: { parentId: 'p0', depth: 1 }, ok: { kind: 'ok', id: 't1', parentId: null, depth: 0 },
    act: async (el) => { clickOn(el, 'tasks-detail-make-independent') },
  },
  {
    name: 'addAssignee', mock: 'addAssignee', ok: membershipOk,
    act: async (el) => { typeInto(el, 'tasks-detail-add-assignee-input', 'u9'); await flush(); clickOn(el, 'tasks-detail-add-assignee-submit') },
  },
  {
    name: 'removeAssignee', mock: 'removeAssignee', task: { assignees: [{ userId: 'u2', completedAt: null }] }, ok: membershipOk,
    act: async (el) => { clickOn(el, 'tasks-detail-assignee-remove') },
  },
  {
    name: 'setCompletionMode', mock: 'setCompletionMode', ok: membershipOk,
    act: async (el) => {
      const select = shown(el, 'tasks-detail-completion-mode-select') as HTMLSelectElement
      select.value = 'any'
      select.dispatchEvent(new Event('change'))
    },
  },
  {
    name: 'addFollower', mock: 'addFollower', ok: followersOk,
    act: async (el) => { typeInto(el, 'tasks-detail-add-follower-input', 'u5'); await flush(); clickOn(el, 'tasks-detail-add-follower-submit') },
  },
  {
    name: 'removeFollower', mock: 'removeFollower', task: { followers: ['u5'] }, ok: followersOk,
    act: async (el) => { clickOn(el, 'tasks-detail-follower-remove') },
  },
  {
    name: 'leave', mock: 'leaveTask', task: { canLeave: true }, ok: followersOk,
    act: async (el) => { clickOn(el, 'tasks-detail-leave') },
  },
  {
    name: 'createComment', mock: 'createComment', ok: { kind: 'ok', comment: comment({ id: 'c9', body: 'hi' }) },
    act: async (el) => { typeInto(el, 'tasks-detail-comment-input', 'hi'); await flush(); clickOn(el, 'tasks-detail-comment-submit') },
  },
  {
    name: 'saveEditComment', mock: 'editComment', ownComment: true, ok: { kind: 'ok', comment: comment({ id: 'c1', authorId: 'viewer1', body: 'new' }) },
    act: async (el) => {
      clickOn(el, 'tasks-detail-comment-edit')
      await flush()
      typeInto(el, 'tasks-detail-comment-edit-input', 'new')
      await flush()
      clickOn(el, 'tasks-detail-comment-edit-save')
    },
  },
  {
    name: 'deleteComment', mock: 'deleteComment', ownComment: true, ok: { kind: 'ok', comment: comment({ id: 'c1', authorId: 'viewer1', deleted: true, body: null }) },
    act: async (el) => { clickOn(el, 'tasks-detail-comment-delete'); await flush(); clickOn(el, 'tasks-detail-comment-delete-confirm-yes') },
  },
  {
    name: 'deleteTask', mock: 'deleteTask', ok: { kind: 'ok', id: 't1', deleted: true },
    act: async (el) => { clickOn(el, 'tasks-detail-delete'); await flush(); clickOn(el, 'tasks-detail-delete-confirm-yes') },
  },
]

describe('TasksView detail — every M3 action clears a stale banner at its start and notifies once on success', () => {
  it.each(ACTION_ROWS.map((row) => [row.name, row] as const))('%s', async (_name, row) => {
    h_.getTask.mockResolvedValue({ kind: 'ok', task: { ...taskDetail(row.task), ...(row.task ?? {}) } })
    if (row.ownComment) {
      h_.getCurrentUserId.mockResolvedValue('viewer1')
      h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c1', authorId: 'viewer1', body: 'old' })] })
    }
    h_.completeTask.mockResolvedValue({ kind: 'forbidden' })
    const pending = deferred<unknown>()
    ;(h_[row.mock] as ReturnType<typeof vi.fn>).mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')

    // A different action leaves a banner behind first.
    clickOn(el, 'tasks-detail-complete-button')
    await flush()
    expect(shown(el, 'tasks-action-error')?.textContent?.trim()).toBe('您没有权限修改此任务')

    await row.act(el)
    await flush()
    // Cleared at the START of the action, while its request is still in flight.
    expect(h_[row.mock]).toHaveBeenCalledTimes(1)
    expect(shown(el, 'tasks-action-error')).toBeNull()

    pending.resolve(row.ok)
    await flush()
    await new Promise((resolve) => setTimeout(resolve, 0))
    await flush()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })
})

describe('TasksView detail — drafts, inline errors and the comment editor do not survive a navigation', () => {
  beforeEach(() => {
    h_.getTask.mockImplementation(async (id: string) => ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}` }) }))
  })

  it('draft inputs typed on t1 are empty on t2', async () => {
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-set-parent-input', 'p1')
    typeInto(el, 'tasks-detail-add-assignee-input', 'u9')
    typeInto(el, 'tasks-detail-add-follower-input', 'u5')
    typeInto(el, 'tasks-detail-comment-input', 'draft')
    await flush()

    await discardAndGo(el, '/tasks/t2')

    for (const testid of ['tasks-detail-set-parent-input', 'tasks-detail-add-assignee-input', 'tasks-detail-add-follower-input', 'tasks-detail-comment-input']) {
      expect((shown(el, testid) as HTMLInputElement).value, testid).toBe('')
    }
  })

  it('inline errors raised on t1 are gone on t2', async () => {
    h_.setParent.mockResolvedValue({ kind: 'validation', code: 'INVALID_PARENT' })
    h_.addAssignee.mockResolvedValue({ kind: 'validation', code: 'LIMIT' })
    h_.addFollower.mockResolvedValue({ kind: 'validation', code: 'LIMIT' })
    h_.deleteTask.mockResolvedValue({ kind: 'conflict', code: 'HAS_CHILDREN' })
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-set-parent-input', 'p1')
    await flush()
    clickOn(el, 'tasks-detail-set-parent-submit')
    await flush()
    typeInto(el, 'tasks-detail-add-assignee-input', 'u9')
    await flush()
    clickOn(el, 'tasks-detail-add-assignee-submit')
    await flush()
    typeInto(el, 'tasks-detail-add-follower-input', 'u5')
    await flush()
    clickOn(el, 'tasks-detail-add-follower-submit')
    await flush()
    typeInto(el, 'tasks-detail-comment-input', '   ')
    await flush()
    clickOn(el, 'tasks-detail-comment-submit')
    await flush()
    clickOn(el, 'tasks-detail-delete')
    await flush()
    clickOn(el, 'tasks-detail-delete-confirm-yes')
    await flush()
    const errorIds = ['tasks-detail-parent-error', 'tasks-detail-membership-error', 'tasks-detail-follower-error', 'tasks-detail-comment-error', 'tasks-detail-delete-error']
    for (const testid of errorIds) expect(shown(el, testid), `${testid} raised on t1`).toBeTruthy()

    await router!.push('/tasks/t2')
    await flush()

    for (const testid of errorIds) expect(shown(el, testid), `${testid} on t2`).toBeNull()
  })

  it('an open comment editor does not survive leaving the task and coming back', async () => {
    h_.getCurrentUserId.mockResolvedValue('viewer1')
    h_.listComments.mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c1', authorId: 'viewer1', body: 'old' })] })
    const el = await mountAt('/tasks/t1')
    clickOn(el, 'tasks-detail-comment-edit')
    await flush()
    typeInto(el, 'tasks-detail-comment-edit-input', 'half-typed')
    await flush()

    await discardAndGo(el, '/tasks')
    await router!.push('/tasks/t1')
    await flush()

    expect(shown(el, 'tasks-detail-comment-edit-input')).toBeNull()
    expect(shown(el, 'tasks-detail-comment-body')?.textContent).toBe('old')
  })
})

describe('TasksView detail — a comment posted while the list is not loaded still appears', () => {
  it('after a failed list read, a successful post re-reads the list and shows the new comment', async () => {
    h_.listComments
      .mockResolvedValueOnce({ kind: 'error' })
      .mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c9', body: 'posted' })] })
    h_.createComment.mockResolvedValue({ kind: 'ok', comment: comment({ id: 'c9', body: 'posted' }) })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-comments-error')).toBeTruthy()

    typeInto(el, 'tasks-detail-comment-input', 'posted')
    await flush()
    clickOn(el, 'tasks-detail-comment-submit')
    await flush()

    expect(h_.listComments).toHaveBeenCalledTimes(2)
    expect(shown(el, 'tasks-detail-comments-error')).toBeNull()
    expect(shownAll(el, 'tasks-detail-comment-body').map((node) => node.textContent)).toEqual(['posted'])
  })

  it('while the first list read is still in flight, the post re-reads and the older in-flight result is discarded', async () => {
    const first = deferred<unknown>()
    h_.listComments
      .mockReturnValueOnce(first.promise)
      .mockResolvedValue({ kind: 'ok', items: [comment({ id: 'c0', body: 'older' }), comment({ id: 'c9', body: 'posted' })] })
    h_.createComment.mockResolvedValue({ kind: 'ok', comment: comment({ id: 'c9', body: 'posted' }) })
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-comments-loading')).toBeTruthy()

    typeInto(el, 'tasks-detail-comment-input', 'posted')
    await flush()
    clickOn(el, 'tasks-detail-comment-submit')
    await flush()
    first.resolve({ kind: 'ok', items: [comment({ id: 'c0', body: 'older' })] })
    await flush()

    expect(shownAll(el, 'tasks-detail-comment-body').map((node) => node.textContent)).toEqual(['older', 'posted'])
  })
})

// ---------------------------------------------------------------------------------------------
// The parent picked by title: a picker over the task's parent candidates, read when it opens and
// filtered here. The task-id form stays, folded under a toggle.
// ---------------------------------------------------------------------------------------------

describe('TasksView detail — the parent picked by title', () => {
  const candidate = (id: string, title: string) => ({ id, title })

  async function openParentPicker(el: HTMLElement): Promise<void> {
    clickOn(el, 'tasks-detail-pick-parent')
    await flush()
  }

  async function search(el: HTMLElement, value: string): Promise<void> {
    typeInto(el, 'task-picker-search', value)
    await flush()
  }

  function rowIds(el: HTMLElement): string[] {
    return shownAll(el, 'task-picker-row').map((row) => row.getAttribute('data-task-id') ?? '')
  }

  function choose(el: HTMLElement, id: string): void {
    el.querySelector<HTMLInputElement>(`[data-testid="task-picker-row"][data-task-id="${id}"] input[type="radio"]`)!.click()
  }

  async function pick(el: HTMLElement, term: string, id: string): Promise<void> {
    await openParentPicker(el)
    await search(el, term)
    choose(el, id)
    await flush()
    clickOn(el, 'task-picker-confirm')
    await flush()
  }

  it('the pick button sits next to a task-id form that is folded until its toggle opens it', async () => {
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-pick-parent')?.textContent).toBe('选择父任务')
    const toggle = shown(el, 'tasks-detail-set-parent-by-id-toggle') as HTMLButtonElement
    const form = shown(el, 'tasks-detail-set-parent-form') as HTMLFormElement
    expect(toggle.textContent).toBe('按任务 ID 设置')
    expect(form.style.display).toBe('none')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    toggle.click()
    await flush()
    expect(form.style.display).toBe('')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    toggle.click()
    await flush()
    expect(form.style.display).toBe('none')
  })

  it('the candidates are not read on mount; each opening reads them once, and typing reads nothing more', async () => {
    h_.getParentCandidates.mockResolvedValue({ kind: 'ok', items: [candidate('p1', 'Alpha')] })
    const el = await mountAt('/tasks/t1')
    expect(h_.getParentCandidates).not.toHaveBeenCalled()
    await openParentPicker(el)
    expect(h_.getParentCandidates.mock.calls).toEqual([['t1']])
    await search(el, 'A')
    await search(el, 'Al')
    expect(rowIds(el)).toEqual(['p1'])
    expect(h_.getParentCandidates).toHaveBeenCalledTimes(1)
    clickOn(el, 'task-picker-cancel')
    await flush()
    expect(shown(el, 'task-picker')).toBeNull()
    await openParentPicker(el)
    expect(h_.getParentCandidates.mock.calls).toEqual([['t1'], ['t1']])
  })

  it('a blank term shows the hint; a term filters the titles, ignoring case', async () => {
    h_.getParentCandidates.mockResolvedValue({ kind: 'ok', items: [candidate('p1', 'Alpha'), candidate('p2', 'Beta'), candidate('p3', 'alphabet')] })
    const el = await mountAt('/tasks/t1')
    await openParentPicker(el)
    expect(shown(el, 'task-picker-type-hint')?.textContent).toBe('输入标题开始搜索')
    expect(shown(el, 'task-picker-list')).toBeNull()
    await search(el, '   ')
    expect(shown(el, 'task-picker-type-hint')).toBeTruthy()
    await search(el, 'ALPH')
    expect(shown(el, 'task-picker-type-hint')).toBeNull()
    expect(rowIds(el)).toEqual(['p1', 'p3'])
    expect(shownAll(el, 'task-picker-title').map((node) => node.textContent)).toEqual(['Alpha', 'alphabet'])
    expect(shownAll(el, 'task-picker-id')).toEqual([])
  })

  it('rows that share a title also show their ids', async () => {
    h_.getParentCandidates.mockResolvedValue({ kind: 'ok', items: [candidate('p1', 'Same'), candidate('p2', 'Same'), candidate('p3', 'Other')] })
    const el = await mountAt('/tasks/t1')
    await openParentPicker(el)
    await search(el, 'e')
    expect(rowIds(el)).toEqual(['p1', 'p2', 'p3'])
    const ids = shownAll(el, 'task-picker-row').map((row) => row.querySelector('[data-testid="task-picker-id"]')?.textContent ?? null)
    expect(ids).toEqual(['p1', 'p2', null])
  })

  it('pages more than 50 local matches without another read and resets the window on each query', async () => {
    h_.getParentCandidates.mockResolvedValue({ kind: 'ok', items: Array.from({ length: 51 }, (_, i) => candidate(`p${i}`, `Alpha ${i}`)) })
    const el = await mountAt('/tasks/t1')
    await openParentPicker(el)
    await search(el, 'alpha')
    expect(shownAll(el, 'task-picker-row')).toHaveLength(50)
    clickOn(el, 'task-picker-load-more')
    await flush()
    expect(shownAll(el, 'task-picker-row')).toHaveLength(51)
    expect(h_.getParentCandidates).toHaveBeenCalledTimes(1)
    expect(shown(el, 'task-picker-load-more')).toBeNull()
    await search(el, 'a')
    expect(shownAll(el, 'task-picker-row')).toHaveLength(50)
    await search(el, 'Alpha 50')
    expect(rowIds(el)).toEqual(['p50'])
    expect(shown(el, 'task-picker-load-more')).toBeNull()
    await search(el, 'zzz')
    expect(shown(el, 'task-picker-list')).toBeNull()
    expect(shown(el, 'task-picker-empty')?.textContent).toBe('没有匹配的任务')
  })

  it('keeps focus in the picker when the last local page removes the load-more button, so Escape still closes it', async () => {
    h_.getParentCandidates.mockResolvedValue({ kind: 'ok', items: Array.from({ length: 101 }, (_, i) => candidate(`p${i}`, `Alpha ${i}`)) })
    const el = await mountAt('/tasks/t1')
    await openParentPicker(el)
    await search(el, 'alpha')
    const loadMore = shown(el, 'task-picker-load-more') as HTMLButtonElement
    loadMore.focus()
    expect(document.activeElement).toBe(loadMore)
    loadMore.click()
    await flush()
    expect(shownAll(el, 'task-picker-row')).toHaveLength(100)
    expect(document.activeElement).toBe(loadMore)
    loadMore.click()
    await flush()
    expect(shownAll(el, 'task-picker-row')).toHaveLength(101)
    expect(shown(el, 'task-picker-load-more')).toBeNull()
    expect(shown(el, 'task-picker')!.contains(document.activeElement)).toBe(true)
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flush()
    expect(shown(el, 'task-picker')).toBeNull()
  })

  it('disambiguates duplicate titles across local pages and keeps the original selection', async () => {
    h_.getParentCandidates.mockResolvedValue({ kind: 'ok', items: Array.from({ length: 51 }, (_, i) => candidate(`p${i}`, 'Same')) })
    const el = await mountAt('/tasks/t1')
    await openParentPicker(el)
    await search(el, 'same')
    expect(shownAll(el, 'task-picker-id')).toHaveLength(50)
    choose(el, 'p0')
    await flush()
    clickOn(el, 'task-picker-load-more')
    await flush()
    expect(shownAll(el, 'task-picker-row')).toHaveLength(51)
    expect(shownAll(el, 'task-picker-id')).toHaveLength(51)
    expect((el.querySelector('[data-task-id="p0"] input[type="radio"]') as HTMLInputElement).checked).toBe(true)
    expect((shown(el, 'task-picker-confirm') as HTMLButtonElement).disabled).toBe(false)
  })

  it.each([
    ['forbidden', () => Promise.resolve({ kind: 'forbidden' }), '您没有权限修改此任务'],
    ['not found', () => Promise.resolve({ kind: 'not_found' }), '加载任务失败，请稍后重试'],
    ['a failed read', () => Promise.resolve({ kind: 'error', status: 500 }), '加载任务失败，请稍后重试'],
    ['a call that throws', () => Promise.reject(new Error('boom')), '加载任务失败，请稍后重试'],
  ] as const)('candidates answered %s show their copy, with no rows', async (_label, reply, copy) => {
    h_.getParentCandidates.mockImplementation(reply)
    const el = await mountAt('/tasks/t1')
    await openParentPicker(el)
    expect(shown(el, 'task-picker-error')?.textContent).toBe(copy)
    await search(el, 'a')
    expect(shown(el, 'task-picker-error')?.textContent).toBe(copy)
    expect(shown(el, 'task-picker-list')).toBeNull()
    expect((shown(el, 'task-picker-confirm') as HTMLButtonElement).disabled).toBe(true)
  })

  it('confirm sets the chosen parent, then the badge hears it and the task is read again; the task-id form keeps its text', async () => {
    h_.getParentCandidates.mockResolvedValue({ kind: 'ok', items: [candidate('p1', 'Alpha'), candidate('p2', 'Beta')] })
    h_.setParent.mockResolvedValue({ kind: 'ok', id: 't1', parentId: 'p2', depth: 1 })
    const el = await mountAt('/tasks/t1')
    typeInto(el, 'tasks-detail-set-parent-input', 'typed')
    await flush()
    expect(shown(el, 'task-picker-confirm')).toBeNull()
    await openParentPicker(el)
    await search(el, 'a')
    expect((shown(el, 'task-picker-confirm') as HTMLButtonElement).disabled).toBe(true)
    choose(el, 'p2')
    await flush()
    expect((shown(el, 'task-picker-confirm') as HTMLButtonElement).disabled).toBe(false)
    clickOn(el, 'task-picker-confirm')
    await flush()
    expect(h_.setParent.mock.calls).toEqual([['t1', 'p2']])
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(h_.getTask).toHaveBeenCalledTimes(2)
    expect(shown(el, 'task-picker')).toBeNull()
    expect((shown(el, 'tasks-detail-set-parent-input') as HTMLInputElement).value).toBe('typed')
  })

  it.each([
    ['INVALID_PARENT', '无效的父任务'],
    ['DEPTH_EXCEEDED', '任务层级已达上限'],
  ] as const)('a pick answered %s shows its copy next to the parent controls', async (code, copy) => {
    h_.getParentCandidates.mockResolvedValue({ kind: 'ok', items: [candidate('p1', 'Alpha')] })
    h_.setParent.mockResolvedValue({ kind: 'validation', code })
    const el = await mountAt('/tasks/t1')
    await pick(el, 'Al', 'p1')
    expect(shown(el, 'tasks-detail-parent-error')?.textContent?.trim()).toBe(copy)
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(h_.getTask).toHaveBeenCalledTimes(1)
  })

  it('a pick answered 404 shows the page action error, not the parent error', async () => {
    h_.getParentCandidates.mockResolvedValue({ kind: 'ok', items: [candidate('p1', 'Alpha')] })
    h_.setParent.mockResolvedValue({ kind: 'not_found' })
    const el = await mountAt('/tasks/t1')
    await pick(el, 'Al', 'p1')
    expect(shown(el, 'tasks-action-error')?.textContent?.trim()).toBe('操作失败，请稍后重试')
    expect(shown(el, 'tasks-detail-parent-error')).toBeNull()
  })

  it('the pick button is disabled while the parent is being set', async () => {
    const pending = deferred<{ kind: 'ok'; id: string; parentId: string | null; depth: number }>()
    h_.getParentCandidates.mockResolvedValue({ kind: 'ok', items: [candidate('p1', 'Alpha')] })
    h_.setParent.mockReturnValue(pending.promise)
    const el = await mountAt('/tasks/t1')
    await pick(el, 'Al', 'p1')
    expect((shown(el, 'tasks-detail-pick-parent') as HTMLButtonElement).disabled).toBe(true)
    expect((shown(el, 'tasks-detail-comment-submit') as HTMLButtonElement).disabled).toBe(true)
    pending.resolve({ kind: 'ok', id: 't1', parentId: 'p1', depth: 1 })
    await flush()
    expect((shown(el, 'tasks-detail-pick-parent') as HTMLButtonElement).disabled).toBe(false)
  })

  it('candidates that land after the picker was closed and opened again are dropped', async () => {
    const first = deferred<unknown>()
    const second = deferred<unknown>()
    h_.getParentCandidates.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise)
    const el = await mountAt('/tasks/t1')
    await openParentPicker(el)
    clickOn(el, 'task-picker-cancel')
    await flush()
    await openParentPicker(el)
    await search(el, 'a')
    first.resolve({ kind: 'ok', items: [candidate('p1', 'Alpha')] })
    await flush()
    expect(rowIds(el)).toEqual([])
    expect(shown(el, 'task-picker-loading')).toBeTruthy()
    second.resolve({ kind: 'ok', items: [candidate('p2', 'Another')] })
    await flush()
    expect(rowIds(el)).toEqual(['p2'])
  })

  it('candidates for the task left behind that land after a move to another task are dropped', async () => {
    const forT1 = deferred<unknown>()
    const forT2 = deferred<unknown>()
    h_.getTask.mockImplementation(async (id: string) => ({ kind: 'ok', task: taskDetail({ id, title: `Title-${id}` }) }))
    h_.getParentCandidates.mockImplementation((id: string) => (id === 't1' ? forT1.promise : forT2.promise))
    const el = await mountAt('/tasks/t1')
    await openParentPicker(el)
    await router!.push('/tasks/t2')
    await flush()
    expect(shown(el, 'tasks-detail-title')?.textContent).toBe('Title-t2')
    expect(shown(el, 'task-picker')).toBeNull()
    await openParentPicker(el)
    await search(el, 'a')
    forT1.resolve({ kind: 'ok', items: [candidate('p1', 'Alpha')] })
    await flush()
    expect(rowIds(el)).toEqual([])
    forT2.resolve({ kind: 'ok', items: [candidate('p2', 'Another')] })
    await flush()
    expect(rowIds(el)).toEqual(['p2'])
    expect(h_.getParentCandidates.mock.calls).toEqual([['t1'], ['t2']])
  })

  it('Escape closes the picker only; closing puts focus back on the pick button', async () => {
    const el = await mountAt('/tasks/t1')
    const reached: string[] = []
    el.addEventListener('keydown', (event) => { reached.push(event.key) })
    ;(shown(el, 'tasks-detail-pick-parent') as HTMLButtonElement).focus()
    await openParentPicker(el)
    expect(document.activeElement).toBe(shown(el, 'task-picker-search'))
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    shown(el, 'task-picker-search')!.dispatchEvent(escape)
    await flush()
    expect(escape.defaultPrevented).toBe(true)
    expect(reached).toEqual([])
    expect(shown(el, 'task-picker')).toBeNull()
    expect(shown(el, 'tasks-detail')).toBeTruthy()
    expect(document.activeElement).toBe(shown(el, 'tasks-detail-pick-parent'))
    await openParentPicker(el)
    clickOn(el, 'task-picker-cancel')
    await flush()
    expect(shown(el, 'task-picker')).toBeNull()
    expect(document.activeElement).toBe(shown(el, 'tasks-detail-pick-parent'))
  })
})

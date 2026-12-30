import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from 'vitest'
import { createApp, effectScope, nextTick, ref, shallowRef, watch, type App, type EffectScope } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'

const mocks = vi.hoisted(() => ({
  identity: 'viewer-a',
  loadTasksContext: vi.fn(),
  listTasks: vi.fn(),
  getTask: vi.fn(),
  listComments: vi.fn(),
  listAllTaskLists: vi.fn(),
  listUserGroups: vi.fn(),
  listUserGroupItems: vi.fn(),
  placeTaskInUserGroup: vi.fn(),
  getCurrentUserId: vi.fn(),
  createTask: vi.fn(),
  completeTask: vi.fn(),
  reopenTask: vi.fn(),
  deleteTask: vi.fn(),
}))

vi.mock('../src/tasks/recordTaskDispatchIdentity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/tasks/recordTaskDispatchIdentity')>()),
  readDispatchIdentity: () => mocks.identity,
}))
vi.mock('../src/tasks/tasksContext', () => ({ loadTasksContext: mocks.loadTasksContext }))
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ getCurrentUserId: mocks.getCurrentUserId }),
}))
vi.mock('../src/tasks/tasksApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/tasks/tasksApi')>()),
  listTasks: mocks.listTasks,
  getTask: mocks.getTask,
  getTaskPeople: async () => ({ kind: 'ok', people: new Map() }),
  listComments: mocks.listComments,
  listAllTaskLists: mocks.listAllTaskLists,
  listUserGroups: mocks.listUserGroups,
  listUserGroupItems: mocks.listUserGroupItems,
  placeTaskInUserGroup: mocks.placeTaskInUserGroup,
  createTask: mocks.createTask,
  completeTask: mocks.completeTask,
  reopenTask: mocks.reopenTask,
  deleteTask: mocks.deleteTask,
}))
vi.mock('../src/tasks/tasksBadgeBus', () => ({ notifyTasksChanged: vi.fn() }))
vi.mock('../src/views/tasks/TaskListsSidebar.vue', () => ({ default: { render: () => null } }))
vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({ isZh, locale: ref('zh-CN'), setLocale: vi.fn() }),
}))

import type { ListTasksResult, TaskListItem } from '../src/tasks/tasksApi'
import { TASKS_EN, TASKS_FMT_EN, TASKS_FMT_ZH, TASKS_ZH } from '../src/tasks/labels'
import { groupTaskRowsByDue, TASK_DUE_GROUP_ORDER, useTaskDueGroups, type TaskDueGroup } from '../src/tasks/tasksDueGroups'
import { TASK_SEARCH_DEBOUNCE_MS } from '../src/tasks/tasksSearch'
import TasksView from '../src/views/tasks/TasksView.vue'

const isZh = ref(true)
let app: App | null = null
let host: HTMLElement | null = null
let router: Router

function row(id: string, title = `Task ${id}`): TaskListItem {
  return { id, title, status: 'open', completion_mode: 'any', created_by: 'viewer', due_at: null }
}

function rows(count: number, prefix = 'task'): TaskListItem[] {
  return Array.from({ length: count }, (_, index) => row(`${prefix}-${index}`))
}

function ok(items: TaskListItem[], total = items.length): ListTasksResult {
  return { kind: 'ok', items, total }
}

const page = (items: TaskListItem[], nextCursor: string | null, total = 9): ListTasksResult => ({ kind: 'ok', items, total, nextCursor })

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void; reject: (reason: Error) => void } {
  let resolve!: (value: T) => void
  let reject!: (reason: Error) => void
  const promise = new Promise<T>((done, fail) => {
    resolve = done
    reject = fail
  })
  return { promise, resolve, reject }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function query<T extends HTMLElement = HTMLElement>(id: string): T | null {
  return host!.querySelector<T>(`[data-testid="${id}"]`)
}

function control<T extends HTMLElement = HTMLElement>(id: string): T {
  const found = query<T>(id)
  expect(found, id).not.toBeNull()
  return found!
}

function titles(): string[] {
  return Array.from(host!.querySelectorAll('[data-testid="tasks-list-item-link"]')).map((link) => link.textContent ?? '')
}

async function click(id: string): Promise<void> {
  control<HTMLButtonElement>(id).click()
  await flush()
}

async function search(value: string): Promise<void> {
  const input = control<HTMLInputElement>('tasks-search-input')
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await flush()
  await vi.advanceTimersByTimeAsync(TASK_SEARCH_DEBOUNCE_MS)
  await flush()
}

async function mount(): Promise<void> {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/tasks', component: TasksView },
      { path: '/tasks/:id', component: TasksView },
    ],
  })
  await router.push('/tasks')
  await router.isReady()
  host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp(RouterView)
  app.use(router)
  app.mount(host)
  await flush()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  window.localStorage.clear()
  isZh.value = true
  mocks.identity = 'viewer-a'
  mocks.loadTasksContext.mockResolvedValue({ state: 'ready', orgId: 'org-a' })
  mocks.listTasks.mockResolvedValue(ok([]))
  mocks.getTask.mockResolvedValue({ kind: 'not_found' })
  mocks.listComments.mockResolvedValue({ kind: 'ok', items: [], total: 0 })
  mocks.listAllTaskLists.mockResolvedValue({ kind: 'ok', items: [], total: 0 })
  mocks.listUserGroups.mockResolvedValue({
    kind: 'ok', items: [{ id: 'group-default', scope: 'user', name: '默认分组', position: 0, isDefault: true }], total: 1,
  })
  mocks.listUserGroupItems.mockResolvedValue({ kind: 'ok', items: [], total: 0 })
  mocks.getCurrentUserId.mockResolvedValue('viewer')
  mocks.createTask.mockResolvedValue({ kind: 'ok', id: 'created-task' })
  mocks.completeTask.mockResolvedValue({ kind: 'ok', done: true })
  mocks.reopenTask.mockResolvedValue({ kind: 'ok', done: false })
})

afterEach(() => {
  app?.unmount()
  host?.remove()
  app = null
  host = null
  window.localStorage.clear()
  vi.useRealTimers()
})

describe('task list pagination', () => {
  it('loads 205 tasks in three pages and enables sorting only after the last page', async () => {
    const all = rows(205)
    const second = deferred<ListTasksResult>()
    mocks.listTasks.mockResolvedValueOnce(ok(all.slice(0, 100), 205))
      .mockReturnValueOnce(second.promise)
      .mockResolvedValueOnce(ok(all.slice(200), 205))
    mocks.listUserGroupItems.mockResolvedValue({
      kind: 'ok',
      items: all.slice(0, 2).map((item, position) => ({ taskId: item.id, groupId: 'group-default', position })),
      total: 2,
    })
    await mount()
    expect(titles()).toEqual(all.slice(0, 100).map((item) => item.title))
    expect(control('tasks-list-load-more').textContent).toBe(TASKS_ZH.loadMore)
    expect(control('tasks-list-truncated').textContent).toBe(TASKS_FMT_ZH.listTruncated(100, 205))
    expect(control('tasks-groups-reorder-off').textContent?.trim()).toBe(TASKS_ZH.groupsReorderOff)
    expect(host!.querySelectorAll('[data-testid="tasks-groups-reorder-off"], [data-testid="tasks-list-load-more-reorder-off"]')).toHaveLength(1)
    const handle = control('tasks-group-drag-handle')
    expect(handle.getAttribute('draggable')).toBe('false')
    expect(control<HTMLButtonElement>('tasks-group-move-down').disabled).toBe(true)
    expect(control<HTMLButtonElement>('tasks-group-add-to-order').disabled).toBe(true)
    handle.dispatchEvent(new MouseEvent('dragstart', { bubbles: true, cancelable: true }))
    control('tasks-list-item').dispatchEvent(new MouseEvent('drop', { bubbles: true, cancelable: true }))
    control('tasks-group-move-down').dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flush()
    expect(mocks.placeTaskInUserGroup).not.toHaveBeenCalled()

    await click('tasks-list-load-more')
    control('tasks-list-load-more').dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flush()
    expect(control<HTMLButtonElement>('tasks-list-load-more').disabled).toBe(true)
    expect(control('tasks-list-load-more').textContent).toBe(TASKS_ZH.loading)
    expect(titles()).toHaveLength(100)
    expect(mocks.listTasks).toHaveBeenCalledTimes(2)
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { offset: 100 }, 'open')
    second.resolve(ok(all.slice(100, 200), 205))
    await flush()
    expect(titles()).toEqual(all.slice(0, 200).map((item) => item.title))
    expect(handle.getAttribute('draggable')).toBe('false')
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { offset: 200 }, 'open')
    expect(titles()).toEqual(all.map((item) => item.title))
    expect(query('tasks-list-load-more')).toBeNull()
    expect(query('tasks-list-truncated')).toBeNull()
    expect(query('tasks-groups-reorder-off')).toBeNull()
    expect(handle.getAttribute('draggable')).toBe('true')
    expect(control<HTMLButtonElement>('tasks-group-move-down').disabled).toBe(false)
    expect(mocks.listUserGroups).toHaveBeenCalledTimes(1)
    expect(mocks.listUserGroupItems).toHaveBeenCalledTimes(1)
  })

  it.each(['following', 'created', 'delegated', 'any_role'] as const)('keeps view, status and title search on more pages in %s', async (view) => {
    const all = rows(101)
    mocks.listTasks.mockImplementation((_view: string, page?: { offset: number }) => Promise.resolve(ok(all.slice(page?.offset ?? 0, (page?.offset ?? 0) + 100), 101)))
    await mount()
    await click(`tasks-view-switch-${view}`)
    await click('tasks-status-switch-done')
    await search('  drawings  ')
    expect(control('tasks-list').tagName).toBe('UL')
    expect(query('tasks-groups-reorder-off')).toBeNull()
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith(view, { offset: 100 }, 'done', 'drawings')
    expect(titles()).toHaveLength(101)
    expect(query('tasks-list-load-more')).toBeNull()
  })

  it('keeps one row per task and advances by the number of rows read when pages overlap', async () => {
    mocks.listTasks.mockResolvedValueOnce(ok([row('a'), row('b')], 4))
      .mockResolvedValueOnce(ok([row('b', 'Updated title'), row('c')], 4))
      .mockResolvedValueOnce(ok([row('d')], 4))
    await mount()
    await click('tasks-list-load-more')
    expect(titles()).toEqual(['Task a', 'Updated title', 'Task c'])
    expect(control('tasks-list-truncated').textContent).toBe(TASKS_FMT_ZH.listTruncated(3, 4))
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { offset: 4 }, 'open')
    expect(titles()).toEqual(['Task a', 'Updated title', 'Task c', 'Task d'])
    expect(query('tasks-list-load-more')).toBeNull()
  })

  it.each(['error', 'forbidden', 'not_found', 'predicate_error'] as const)('preserves loaded rows and retries the same page after %s', async (kind) => {
    mocks.listTasks.mockResolvedValueOnce(ok([row('a')], 2))
      .mockResolvedValueOnce({ kind })
      .mockResolvedValueOnce(ok([row('b')], 2))
    await mount()
    await click('tasks-list-load-more')
    expect(titles()).toEqual(['Task a'])
    expect(control('tasks-list-load-more-error').textContent).toBe(TASKS_ZH.listLoadMoreFailed)
    expect(query('tasks-view-org-missing')).toBeNull()
    expect(control<HTMLButtonElement>('tasks-list-load-more').disabled).toBe(false)
    expect(control<HTMLButtonElement>('tasks-group-add-to-order').disabled).toBe(true)
    await click('tasks-list-load-more')
    expect(mocks.listTasks.mock.calls.slice(1)).toEqual([
      ['assigned', { offset: 1 }, 'open'], ['assigned', { offset: 1 }, 'open'],
    ])
    expect(titles()).toEqual(['Task a', 'Task b'])
    expect(query('tasks-list-load-more-error')).toBeNull()
  })

  it('keeps retry available if loading another page rejects', async () => {
    mocks.listTasks.mockResolvedValueOnce(ok([row('a')], 2)).mockRejectedValueOnce(new Error('Unavailable'))
    await mount()
    await click('tasks-list-load-more')
    expect(titles()).toEqual(['Task a'])
    expect(control('tasks-list-load-more-error').getAttribute('role')).toBe('alert')
    expect(control<HTMLButtonElement>('tasks-list-load-more').disabled).toBe(false)
  })

  it('restarts from the first page after shifted rows leave an empty page with tasks still missing', async () => {
    const restart = deferred<ListTasksResult>()
    mocks.listTasks.mockResolvedValueOnce(ok([row('a'), row('b')], 4))
      .mockResolvedValueOnce(ok([row('b'), row('c')], 4))
      .mockResolvedValueOnce(ok([], 4))
      .mockReturnValueOnce(restart.promise)
      .mockResolvedValueOnce(ok([row('b'), row('c')], 4))
    await mount()
    await click('tasks-list-load-more')
    expect(titles()).toEqual(['Task a', 'Task b', 'Task c'])
    expect(control<HTMLButtonElement>('tasks-group-add-to-order').disabled).toBe(true)
    await click('tasks-list-load-more')
    expect(mocks.listTasks.mock.calls).toEqual([
      ['assigned', undefined, 'open'],
      ['assigned', { offset: 2 }, 'open'],
      ['assigned', { offset: 4 }, 'open'],
      ['assigned', undefined, 'open'],
    ])
    control('tasks-list-loading')
    expect(query('tasks-list-load-more')).toBeNull()
    restart.resolve(ok([row('d'), row('a')], 4))
    await flush()
    expect(titles()).toEqual(['Task d', 'Task a'])
    expect(control<HTMLButtonElement>('tasks-group-add-to-order').disabled).toBe(true)
    expect(query('tasks-list-load-more-error')).toBeNull()
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { offset: 2 }, 'open')
    expect(titles()).toEqual(['Task d', 'Task a', 'Task b', 'Task c'])
    expect(query('tasks-list-load-more')).toBeNull()
    expect(control<HTMLButtonElement>('tasks-group-add-to-order').disabled).toBe(false)
  })

  it('shows a list error if restarting after an empty page fails', async () => {
    mocks.listTasks.mockResolvedValueOnce(ok([row('a')], 2))
      .mockResolvedValueOnce(ok([], 2)).mockResolvedValueOnce({ kind: 'error' })
    await mount()
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    expect(control('tasks-list-error').textContent?.trim()).toBe(TASKS_ZH.listLoadFailed)
    expect(query('tasks-list-load-more')).toBeNull()
    expect(titles()).toEqual([])
  })

  it.each(['silent', 'announced', 'away and back'] as const)('restarts before reading another page after an account change that is %s', async (change) => {
    mocks.listTasks.mockResolvedValueOnce(ok([row('old')], 2))
      .mockResolvedValueOnce(ok([row('new-a')], 2))
      .mockResolvedValueOnce(ok([row('new-b')], 2))
    await mount()
    mocks.identity = 'viewer-b'
    if (change !== 'silent') window.dispatchEvent(new Event('storage'))
    if (change === 'away and back') {
      mocks.identity = 'viewer-a'
      window.dispatchEvent(new Event('storage'))
    }
    await click('tasks-list-load-more')
    expect(mocks.listTasks.mock.calls).toEqual([
      ['assigned', undefined, 'open'], ['assigned', undefined, 'open'],
    ])
    expect(titles()).toEqual(['Task new-a'])
    expect(query('tasks-list-load-more-error')).toBeNull()
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { offset: 1 }, 'open')
    expect(titles()).toEqual(['Task new-a', 'Task new-b'])
  })

  it.each(['ok', 'org_missing', 'error', 'reject'] as const)('restarts after a silent account change during a page read ending with %s', async (outcome) => {
    const pending = deferred<ListTasksResult>()
    const restart = deferred<ListTasksResult>()
    mocks.listTasks.mockResolvedValueOnce(ok([row('old')], 2))
      .mockReturnValueOnce(pending.promise).mockReturnValueOnce(restart.promise)
      .mockResolvedValueOnce(ok([row('new-b')], 2))
    await mount()
    await click('tasks-list-load-more')
    mocks.identity = 'viewer-b'
    if (outcome === 'reject') pending.reject(new Error('Unavailable'))
    else pending.resolve(outcome === 'ok' ? ok([row('old-more')], 2) : { kind: outcome })
    await flush()
    expect(mocks.listTasks).toHaveBeenCalledTimes(3)
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    control('tasks-list-loading')
    expect(query('tasks-view-org-missing')).toBeNull()
    expect(query('tasks-list-load-more-error')).toBeNull()
    expect(titles()).toEqual([])
    restart.resolve(ok([row('new-a')], 2))
    await flush()
    expect(titles()).toEqual(['Task new-a'])
    await click('tasks-list-load-more')
    expect(titles()).toEqual(['Task new-a', 'Task new-b'])
    expect(query('tasks-list-load-more')).toBeNull()
  })

  it.each(['announced', 'away and back'] as const)('restarts after an observed account change during a page read that is %s', async (change) => {
    const pending = deferred<ListTasksResult>()
    mocks.listTasks.mockResolvedValueOnce(ok([row('old')], 2))
      .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(ok([row('new')]))
    await mount()
    await click('tasks-list-load-more')
    mocks.identity = 'viewer-b'
    window.dispatchEvent(new Event('storage'))
    if (change === 'away and back') {
      mocks.identity = 'viewer-a'
      window.dispatchEvent(new Event('storage'))
    }
    await flush()
    pending.resolve(ok([row('old-more')], 2))
    await flush()
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    expect(titles()).toEqual(['Task new'])
    expect(query('tasks-list-load-more')).toBeNull()
    expect(query('tasks-list-load-more-error')).toBeNull()
  })

  it('finishes if the total falls to the number of tasks already loaded', async () => {
    mocks.listTasks.mockResolvedValueOnce(ok([row('a')], 2)).mockResolvedValueOnce(ok([], 1))
    await mount()
    await click('tasks-list-load-more')
    expect(titles()).toEqual(['Task a'])
    expect(query('tasks-list-load-more')).toBeNull()
    expect(query('tasks-list-load-more-error')).toBeNull()
    expect(control<HTMLButtonElement>('tasks-group-add-to-order').disabled).toBe(false)
  })

  it.each([ok([]), ok(rows(100)), { kind: 'ok', items: [row('a')] }])('does not offer another page for a complete or uncounted list', async (result) => {
    mocks.listTasks.mockResolvedValue(result)
    await mount()
    expect(query('tasks-list-load-more')).toBeNull()
    expect(query('tasks-list-truncated')).toBeNull()
    expect(mocks.listTasks).toHaveBeenCalledTimes(1)
  })

  it('shows the organization prompt if another page needs an organization', async () => {
    mocks.listTasks.mockResolvedValueOnce(ok([row('a')], 2)).mockResolvedValueOnce({ kind: 'org_missing' })
    await mount()
    await click('tasks-list-load-more')
    control('tasks-view-org-missing')
    expect(query('tasks-list')).toBeNull()
    expect(query('tasks-list-load-more')).toBeNull()
  })

  it.each(['view', 'status', 'search', 'route'] as const)('resets pagination on a %s change and ignores an old page while the new page is pending', async (change) => {
    const oldPage = deferred<ListTasksResult>()
    const newPage = deferred<ListTasksResult>()
    mocks.listTasks.mockResolvedValueOnce(ok([row('old')], 2))
      .mockReturnValueOnce(oldPage.promise)
      .mockResolvedValueOnce(ok([row('new-a'), row('new-b')], 3))
      .mockReturnValueOnce(newPage.promise)
    await mount()
    await click('tasks-list-load-more')
    if (change === 'view') await click('tasks-view-switch-following')
    if (change === 'status') await click('tasks-status-switch-all')
    if (change === 'search') await search('new')
    if (change === 'route') {
      await router.push('/tasks/detail')
      await flush()
      await router.push('/tasks')
      await flush()
    }
    expect(mocks.listTasks.mock.calls[2]?.[1]).toBeUndefined()
    expect(titles()).toEqual(['Task new-a', 'Task new-b'])
    await click('tasks-list-load-more')
    expect(mocks.listTasks.mock.calls[3]?.[1]).toEqual({ offset: 2 })
    oldPage.resolve(ok([row('old-more')], 2))
    await flush()
    expect(titles()).toEqual(['Task new-a', 'Task new-b'])
    expect(control<HTMLButtonElement>('tasks-list-load-more').disabled).toBe(true)
    newPage.resolve(ok([row('new-c')], 3))
    await flush()
    expect(titles()).toEqual(['Task new-a', 'Task new-b', 'Task new-c'])
    expect(query('tasks-list-load-more')).toBeNull()
  })

  it('ignores a late organization response after navigation to a task', async () => {
    const oldPage = deferred<ListTasksResult>()
    mocks.listTasks.mockResolvedValueOnce(ok([row('a')], 2)).mockReturnValueOnce(oldPage.promise)
    await mount()
    await click('tasks-list-load-more')
    await router.push('/tasks/detail')
    await flush()
    oldPage.resolve({ kind: 'org_missing' })
    await flush()
    expect(query('tasks-view-org-missing')).toBeNull()
    control('tasks-detail-not-found')
  })

  it('drops a late quiet refresh after a silent account switch and loads the new reader’s first page', async () => {
    const pending = deferred<ListTasksResult>()
    const fresh = deferred<ListTasksResult>()
    mocks.listTasks.mockResolvedValueOnce(ok([row('a')], 2))
      .mockReturnValueOnce(pending.promise).mockReturnValueOnce(fresh.promise)
    await mount()
    expect(titles()).toEqual(['Task a'])
    await click('tasks-groups-refresh')
    mocks.identity = 'viewer-b'
    pending.resolve(ok([row('late-a')]))
    await flush()
    expect(titles()).toEqual([])
    expect(mocks.loadTasksContext).toHaveBeenCalledTimes(2)
    expect(mocks.listTasks).toHaveBeenCalledTimes(3)
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    fresh.resolve(ok([row('b')]))
    await flush()
    expect(titles()).toEqual(['Task b'])
  })

  it('refreshes from the first page and disables load more until the refresh finishes', async () => {
    const oldPage = deferred<ListTasksResult>()
    const refresh = deferred<ListTasksResult>()
    mocks.listTasks.mockResolvedValueOnce(ok([row('old')], 2))
      .mockReturnValueOnce(oldPage.promise).mockReturnValueOnce(refresh.promise)
      .mockResolvedValueOnce(ok([row('new-c')], 3))
    await mount()
    await click('tasks-list-load-more')
    await click('tasks-groups-refresh')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    control('tasks-list-load-more').dispatchEvent(new MouseEvent('click', { bubbles: true }))
    await flush()
    expect(mocks.listTasks).toHaveBeenCalledTimes(3)
    expect(control<HTMLButtonElement>('tasks-list-load-more').disabled).toBe(true)
    oldPage.resolve(ok([row('old-more')], 2))
    await flush()
    expect(titles()).toEqual(['Task old'])
    refresh.resolve(ok([row('new-a'), row('new-b')], 3))
    await flush()
    expect(titles()).toEqual(['Task new-a', 'Task new-b'])
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { offset: 2 }, 'open')
    expect(titles()).toEqual(['Task new-a', 'Task new-b', 'Task new-c'])
  })

  it.each(['create', 'complete', 'reopen'] as const)('starts pagination again after %s reloads the list', async (action) => {
    mocks.listTasks.mockResolvedValueOnce(ok([{ ...row('a'), status: action === 'reopen' ? 'done' : 'open' }], 3))
      .mockResolvedValueOnce(ok([row('b')], 3))
      .mockResolvedValueOnce(ok([row('fresh')], 2))
      .mockResolvedValueOnce(ok([row('last')], 2))
    await mount()
    await click('tasks-list-load-more')
    if (action === 'create') {
      const input = control<HTMLInputElement>('tasks-create-title')
      input.value = 'New task'
      input.dispatchEvent(new Event('input', { bubbles: true }))
      await flush()
      control('tasks-create-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await flush()
    } else {
      await click(action === 'reopen' ? 'tasks-reopen-button' : 'tasks-complete-button')
    }
    expect(titles()).toEqual(['Task fresh'])
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { offset: 1 }, 'open')
    expect(titles()).toEqual(['Task fresh', 'Task last'])
  })

  it('updates the paging controls, explanation and retry text when the language changes', async () => {
    mocks.listTasks.mockResolvedValueOnce(ok([row('a')], 2)).mockResolvedValueOnce({ kind: 'error' })
    await mount()
    await click('tasks-list-load-more')
    isZh.value = false
    await flush()
    expect(control('tasks-list-load-more').textContent).toBe(TASKS_EN.loadMore)
    expect(control('tasks-list-load-more-error').textContent).toBe(TASKS_EN.listLoadMoreFailed)
    expect(control('tasks-groups-reorder-off').textContent?.trim()).toBe(TASKS_EN.groupsReorderOff)
    expect(host!.querySelectorAll('[data-testid="tasks-groups-reorder-off"], [data-testid="tasks-list-load-more-reorder-off"]')).toHaveLength(1)
    expect(control('tasks-list-truncated').textContent).toBe(TASKS_FMT_EN.listTruncated(1, 2))
  })
})

describe('cursor task pagination', () => {
  it.each(['complete', 'reopen'] as const)('restores three pages with fresh cursors and focuses the next row after %s', async (action) => {
    mocks.listTasks.mockResolvedValueOnce(page([row('a')], 'old-2'))
      .mockResolvedValueOnce(page([{ ...row('b'), status: action === 'reopen' ? 'done' : 'open' }], 'old-3'))
      .mockResolvedValueOnce(page([row('c')], null))
      .mockResolvedValueOnce(page([row('a')], 'fresh-2'))
      .mockResolvedValueOnce(page([row('a', 'Updated'), row('x')], 'fresh-3'))
      .mockResolvedValueOnce(page([row('c')], 'fresh-4'))
      .mockResolvedValueOnce(page([row('d')], null))
    await mount()
    await click('tasks-list-load-more')
    await click('tasks-list-load-more')
    const button = host!.querySelector<HTMLButtonElement>(`[data-task-id="b"] [data-testid="tasks-${action}-button"]`)!
    button.focus()
    button.click()
    await flush()
    expect(mocks.listTasks.mock.calls.slice(3)).toEqual([
      ['assigned', undefined, 'open'],
      ['assigned', { cursor: 'fresh-2' }, 'open'],
      ['assigned', { cursor: 'fresh-3' }, 'open'],
    ])
    expect(titles()).toEqual(['Updated', 'Task x', 'Task c'])
    expect(document.activeElement).toBe(host!.querySelector('[data-task-id="c"]'))
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { cursor: 'fresh-4' }, 'open')
    expect(titles()).toEqual(['Updated', 'Task x', 'Task c', 'Task d'])
  })

  it('restores loaded pages when deletion returns from the task detail', async () => {
    mocks.listTasks.mockResolvedValueOnce(page([row('a')], 'old'))
      .mockResolvedValueOnce(page([row('b')], null))
      .mockResolvedValueOnce(page([row('a')], 'fresh'))
      .mockResolvedValueOnce(page([row('c')], null))
    mocks.getTask.mockResolvedValueOnce({
      kind: 'ok',
      task: {
        id: 'b', title: 'Task b', status: 'open', completionMode: 'any', createdBy: 'viewer',
        dueAt: null, dueDate: null, dueTime: null, timeZone: null, assignees: [], canComplete: true,
        canReopen: false, parentId: null, depth: 0, children: [], canDelete: true,
      },
    })
    mocks.deleteTask.mockResolvedValueOnce({ kind: 'ok' })
    await mount()
    await click('tasks-list-load-more')
    await router.push('/tasks/b')
    await flush()
    await click('tasks-detail-delete')
    await click('tasks-detail-delete-confirm-yes')
    await flush()
    expect(mocks.deleteTask).toHaveBeenCalledWith('b')
    expect(router.currentRoute.value.path).toBe('/tasks')
    expect(mocks.listTasks.mock.calls.slice(2)).toEqual([
      ['assigned', undefined, 'open'], ['assigned', { cursor: 'fresh' }, 'open'],
    ])
    expect(titles()).toEqual(['Task a', 'Task c'])
  })

  it.each(['account', 'pending search'])('forgets the previous page count on returning to a changed %s', async (change) => {
    mocks.listTasks.mockResolvedValueOnce(page([row('a')], 'old'))
      .mockResolvedValueOnce(page([row('b')], null))
      .mockResolvedValueOnce(page([row('current')], 'more'))
    await mount()
    await click('tasks-list-load-more')
    if (change === 'pending search') {
      const input = control<HTMLInputElement>('tasks-search-input')
      input.value = 'current'
      input.dispatchEvent(new Event('input'))
    }
    await router.push('/tasks/b')
    await flush()
    if (change === 'account') {
      mocks.identity = 'viewer-b'
      window.dispatchEvent(new Event('storage'))
      await flush()
    }
    await router.push('/tasks')
    await flush()
    expect(mocks.listTasks).toHaveBeenCalledTimes(3)
    expect(titles()).toEqual(['Task current'])
    control('tasks-list-load-more')
  })

  it.each(['error', 'reject'])('keeps the automatic refresh prefix and retries the failed cursor after %s', async (failure) => {
    mocks.listTasks.mockResolvedValueOnce(page([row('a')], 'old-2'))
      .mockResolvedValueOnce(page([row('b')], 'old-3'))
      .mockResolvedValueOnce(page([row('c')], null))
      .mockResolvedValueOnce(page([row('d')], 'fresh-2'))
      .mockResolvedValueOnce(page([row('e')], 'fresh-3'))
      .mockImplementationOnce(async () => {
        if (failure === 'reject') throw new Error('Unavailable')
        return { kind: 'error' }
      })
      .mockResolvedValueOnce(page([row('f')], null))
    await mount()
    await click('tasks-list-load-more')
    await click('tasks-list-load-more')
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(titles()).toEqual(['Task d', 'Task e'])
    expect(control('tasks-list-load-more-error').textContent).toBe(TASKS_ZH.listLoadMoreFailed)
    await click('tasks-list-load-more')
    expect(mocks.listTasks.mock.calls.slice(3).map((call) => call[1])).toEqual([
      undefined, { cursor: 'fresh-2' }, { cursor: 'fresh-3' }, { cursor: 'fresh-3' },
    ])
    expect(titles()).toEqual(['Task d', 'Task e', 'Task f'])
    expect(query('tasks-list-load-more-error')).toBeNull()
  })

  it('keeps focus on a later row throughout an automatic refresh', async () => {
    const second = deferred<ListTasksResult>()
    mocks.listTasks.mockResolvedValueOnce(page([row('a')], 'old'))
      .mockResolvedValueOnce(page([row('b')], null))
      .mockResolvedValueOnce(page([row('x')], 'fresh'))
      .mockReturnValueOnce(second.promise)
    await mount()
    await click('tasks-list-load-more')
    const link = host!.querySelector<HTMLElement>('[data-task-id="b"] [data-testid="tasks-list-item-link"]')!
    link.focus()
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { cursor: 'fresh' }, 'open')
    expect(titles()).toEqual(['Task a', 'Task b'])
    expect(document.activeElement).toBe(link)
    second.resolve(page([row('b', 'Updated')], null))
    await flush()
    expect(titles()).toEqual(['Task x', 'Updated'])
    expect(document.activeElement).toBe(link)
  })

  it('skips automatic refresh beyond ten pages but still reloads ten after completion', async () => {
    let index = 0
    mocks.listTasks.mockImplementation(async () => page([row(String(++index))], `after-${index}`))
    await mount()
    for (let i = 1; i < 11; i += 1) await click('tasks-list-load-more')
    const before = titles()
    expect(before).toHaveLength(11)
    window.dispatchEvent(new Event('focus'))
    await flush()
    await flush()
    expect(mocks.listTasks).toHaveBeenCalledTimes(11)
    expect(titles()).toEqual(before)
    await click('tasks-complete-button')
    await flush()
    expect(mocks.listTasks).toHaveBeenCalledTimes(21)
    expect(titles()).toHaveLength(10)
    window.dispatchEvent(new Event('focus'))
    await flush()
    await flush()
    expect(mocks.listTasks).toHaveBeenCalledTimes(31)
  })

  it('bounds refresh at ten pages and leaves the next cursor available', async () => {
    let index = 0
    mocks.listTasks.mockImplementation(async () => page([row(String(++index))], `after-${index}`))
    await mount()
    for (let i = 1; i < 11; i += 1) await click('tasks-list-load-more')
    expect(titles()).toHaveLength(11)
    await click('tasks-groups-refresh')
    await flush()
    expect(mocks.listTasks).toHaveBeenCalledTimes(21)
    expect(titles()).toHaveLength(10)
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { cursor: 'after-21' }, 'open')
    expect(titles()).toHaveLength(11)
  })

  it('uses the quiet refresh cursor even when the refreshed total is already loaded', async () => {
    mocks.listTasks.mockResolvedValueOnce({ ...ok([row('a')], 1), nextCursor: 'after-a' })
      .mockResolvedValueOnce({ ...ok([row('r')], 1), nextCursor: 'after-r' })
      .mockResolvedValueOnce({ ...ok([row('s')], 2), nextCursor: null })
    await mount()
    await click('tasks-groups-refresh')
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { cursor: 'after-r' }, 'open')
    expect(titles()).toEqual(['Task r', 'Task s'])
    expect(query('tasks-list-load-more')).toBeNull()
  })

  it('hides the count at or above total while retaining cursor load more', async () => {
    mocks.listTasks.mockResolvedValueOnce({ ...ok([row('a')], 2), nextCursor: 'after-a' })
      .mockResolvedValueOnce({ ...ok([row('b')], 2), nextCursor: 'after-b' })
      .mockResolvedValueOnce({ ...ok([row('c')], 2), nextCursor: 'after-c' })
    await mount()
    expect(control('tasks-list-truncated').textContent).toBe(TASKS_FMT_ZH.listTruncated(1, 2))
    await click('tasks-list-load-more')
    expect(titles()).toHaveLength(2)
    expect(query('tasks-list-truncated')).toBeNull()
    control('tasks-list-load-more')
    await click('tasks-list-load-more')
    expect(titles()).toHaveLength(3)
    expect(query('tasks-list-truncated')).toBeNull()
    control('tasks-list-load-more')
  })

  it('restarts in offset mode when a cursor response omits nextCursor', async () => {
    mocks.listTasks.mockResolvedValueOnce({ ...ok([row('old')], 3), nextCursor: 'after-old' })
      .mockResolvedValueOnce(ok([row('repeated')], 3))
      .mockResolvedValueOnce(ok([row('a')], 3))
      .mockResolvedValueOnce(ok([row('b')], 3))
      .mockResolvedValueOnce(ok([row('c')], 3))
    await mount()
    await click('tasks-list-load-more')
    expect(mocks.listTasks.mock.calls[1]).toEqual(['assigned', { cursor: 'after-old' }, 'open'])
    expect(mocks.listTasks).toHaveBeenCalledTimes(3)
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    expect(titles()).toEqual(['Task a'])
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { offset: 1 }, 'open')
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { offset: 2 }, 'open')
    expect(titles()).toEqual(['Task a', 'Task b', 'Task c'])
    expect(query('tasks-list-load-more')).toBeNull()
  })

  it('offers a manual restart when the last delegated page is empty and a task is missing', async () => {
    await mount()
    mocks.listTasks.mockClear().mockResolvedValueOnce(page(rows(100), 'after-100', 101))
      .mockResolvedValueOnce(page([], null, 101))
      .mockResolvedValueOnce(page([row('moved')], 'fresh', 101))
    await click('tasks-view-switch-delegated')
    expect(query('tasks-list-reload')).toBeNull()
    expect(control('tasks-list-load-more').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, cancelable: true }))).toBe(false)
    await click('tasks-list-load-more')
    expect(titles()).toHaveLength(100)
    expect(query('tasks-list-load-more')).toBeNull()
    expect(mocks.listTasks).toHaveBeenCalledTimes(2)
    expect(control('tasks-list-changed').textContent).toBe('浏览期间列表有变化，可能有任务没显示')
    const reload = control<HTMLButtonElement>('tasks-list-reload')
    expect(reload.textContent).toBe('从第一页重新加载')
    expect(reload.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, cancelable: true }))).toBe(false)
    isZh.value = false
    await flush()
    expect(control('tasks-list-changed').textContent).toBe(TASKS_EN.listChanged)
    expect(reload.textContent).toBe(TASKS_EN.listReloadFirstPage)
    await click('tasks-list-reload')
    expect(mocks.listTasks).toHaveBeenCalledTimes(3)
    expect(mocks.listTasks).toHaveBeenLastCalledWith('delegated', undefined, 'open')
    expect(titles()).toEqual(['Task moved'])
    expect(query('tasks-list-reload')).toBeNull()
  })

  it.each([1, 3])('compares distinct rows with the last total of %i in either direction', async (total) => {
    mocks.listTasks.mockResolvedValueOnce(page([row('a')], 'next', 2))
      .mockResolvedValueOnce(page([row('a'), row('b')], null, total))
    await mount()
    await click('tasks-list-load-more')
    expect(titles()).toHaveLength(2)
    expect(control('tasks-list-changed').textContent).toBe(TASKS_ZH.listChanged)
    expect(mocks.listTasks).toHaveBeenCalledTimes(2)
  })

  it('uses each cursor, deduplicates rows, and stops at null regardless of total', async () => {
    mocks.listTasks.mockResolvedValueOnce({ ...ok([row('a')], 1), nextCursor: 'after-a' })
      .mockResolvedValueOnce({ ...ok([row('a', 'Updated'), row('b')], 2), nextCursor: 'after-b' })
      .mockResolvedValueOnce({ ...ok([row('c')], 99), nextCursor: null })
    await mount()
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { cursor: 'after-a' }, 'open')
    expect(titles()).toEqual(['Updated', 'Task b'])
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { cursor: 'after-b' }, 'open')
    expect(titles()).toEqual(['Updated', 'Task b', 'Task c'])
    expect(query('tasks-list-load-more')).toBeNull()
  })

  it('uses offset when nextCursor is absent', async () => {
    mocks.listTasks.mockResolvedValueOnce(ok([row('a')], 2)).mockResolvedValueOnce(ok([row('b')], 2))
    await mount()
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { offset: 1 }, 'open')
    expect(titles()).toEqual(['Task a', 'Task b'])
  })

  it('does not append when the first page has a null cursor', async () => {
    mocks.listTasks.mockResolvedValueOnce({ ...ok([row('a')], 99), nextCursor: null })
    await mount()
    expect(query('tasks-list-load-more')).toBeNull()
    expect(mocks.listTasks).toHaveBeenCalledTimes(1)
  })

  it.each(['refresh', 'session'] as const)('ignores a cursor append superseded by %s', async (change) => {
    const pending = deferred<ListTasksResult>()
    mocks.listTasks.mockResolvedValueOnce({ ...ok([row('a')], 2), nextCursor: 'after-a' })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ...ok([row('fresh')]), nextCursor: null })
    await mount()
    await click('tasks-list-load-more')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { cursor: 'after-a' }, 'open')
    if (change === 'refresh') await click('tasks-groups-refresh')
    else {
      mocks.identity = 'viewer-b'
      window.dispatchEvent(new Event('storage'))
      await flush()
    }
    pending.resolve({ ...ok([row('stale')]), nextCursor: 'stale-more' })
    await flush()
    expect(titles()).toEqual(['Task fresh'])
    expect(query('tasks-list-load-more')).toBeNull()
    expect(query('tasks-list-load-more-error')).toBeNull()
  })
})

describe('task rows grouped by due date', () => {
  const SHANGHAI = 'Asia/Shanghai'
  const NEW_YORK = 'America/New_York'
  const NO_IDS: ReadonlySet<string> = new Set()

  function allDay(id: string, dueDate: string, zone: string | null = SHANGHAI): TaskListItem {
    return { ...row(id), due_at: null, due_date: dueDate, due_time: null, time_zone: zone }
  }

  /** The stored wall-clock columns are deliberately wrong: only the instant may place the row. */
  function timed(id: string, dueAt: string): TaskListItem {
    return { ...row(id), due_at: dueAt, due_date: '1999-01-01', due_time: '09:00:00', time_zone: 'UTC' }
  }

  function byKey(groups: readonly TaskDueGroup[]): Record<string, string[]> {
    return Object.fromEntries(groups.map((group) => [group.key, group.items.map((item) => item.id)]))
  }

  function grouped(
    items: readonly TaskListItem[], now: string | number, viewerZone: string, overdueIds = NO_IDS,
  ): Record<string, string[]> {
    return byKey(groupTaskRowsByDue(items, {
      overdueIds, viewerZone, now: typeof now === 'number' ? now : Date.parse(now),
    }))
  }

  /** A row id is the group the row belongs in, with an optional suffix after a dash. */
  function expectEachInOwnGroup(items: readonly TaskListItem[], now: string | number, viewerZone: string): void {
    const result = grouped(items, now, viewerZone)
    for (const [key, ids] of Object.entries(result)) {
      for (const id of ids) expect(id.split('-')[0], id).toBe(key)
    }
    expect(Object.values(result).flat().sort()).toEqual(items.map((item) => item.id).sort())
  }

  // Wednesday 2026-12-23 in each zone, at the first and last minute of that day.
  it.each([
    [SHANGHAI, '2026-12-22T16:00:00Z'], [SHANGHAI, '2026-12-23T15:59:59Z'],
    [NEW_YORK, '2026-12-23T05:00:00Z'], [NEW_YORK, '2026-12-24T04:59:59Z'],
  ])('places all-day rows at every boundary in %s at %s', (zone, now) => {
    expectEachInOwnGroup([
      allDay('earlier', '2026-12-22'),
      allDay('today', '2026-12-23'),
      allDay('tomorrow', '2026-12-24'),
      allDay('week-first', '2026-12-25'),
      allDay('week-last', '2026-12-27'),
      allDay('later-monday', '2026-12-28'),
      allDay('later-year', '2027-12-23'),
    ], now, zone)
  })

  it.each([
    [SHANGHAI, '+08:00'],
    [NEW_YORK, '-05:00'],
  ])('places timed rows at every viewer-day boundary in %s', (zone, offset) => {
    const at = (day: string, time: string) => new Date(`${day}T${time}${offset}`).toISOString()
    expectEachInOwnGroup([
      timed('earlier', at('2026-12-22', '23:59:59')),
      timed('today-start', at('2026-12-23', '00:00:00')),
      timed('today-end', at('2026-12-23', '23:59:59')),
      timed('tomorrow-start', at('2026-12-24', '00:00:00')),
      timed('tomorrow-end', at('2026-12-24', '23:59:59')),
      timed('week-start', at('2026-12-25', '00:00:00')),
      timed('week-end', at('2026-12-27', '23:59:59')),
      timed('later', at('2026-12-28', '00:00:00')),
    ], at('2026-12-23', '12:00:00'), zone)
  })

  it('uses the viewer day of a timed row, not its UTC date', () => {
    // 00:30 on the 24th in Shanghai is still the 23rd in UTC and in New York.
    const item = timed('a', '2026-12-23T16:30:00Z')
    expect(grouped([item], '2026-12-23T02:00:00Z', SHANGHAI)).toEqual({ tomorrow: ['a'] })
    expect(grouped([item], '2026-12-23T16:10:00Z', SHANGHAI)).toEqual({ today: ['a'] })
    expect(grouped([item], '2026-12-23T16:10:00Z', NEW_YORK)).toEqual({ today: ['a'] })
  })

  it('takes today for an all-day row from the viewer zone, not from the task zone', () => {
    // The 24th in Shanghai, still the 23rd in New York.
    const now = '2026-12-23T18:00:00Z'
    expect(grouped([allDay('a', '2026-12-24', NEW_YORK)], now, SHANGHAI)).toEqual({ today: ['a'] })
    expect(grouped([allDay('a', '2026-12-24', SHANGHAI)], now, NEW_YORK)).toEqual({ tomorrow: ['a'] })
    // The server also sends the end of that day in the task zone, already the 25th in Shanghai.
    const stored = { ...allDay('a', '2026-12-24', NEW_YORK), due_at: '2026-12-25T04:59:59.999Z' }
    expect(grouped([stored], now, SHANGHAI)).toEqual({ today: ['a'] })
  })

  it('places timed rows whose year does not have four digits on the right side of today', () => {
    expectEachInOwnGroup(
      [timed('earlier', '0999-06-01T12:00:00Z'), timed('later', '9999-12-31T20:00:00Z')], '2026-12-23T18:00:00Z', SHANGHAI,
    )
  })

  it.each([
    [SHANGHAI, '2026-12-26T04:00:00Z', '2026-12-27T04:00:00Z'],
    [NEW_YORK, '2026-12-26T17:00:00Z', '2026-12-27T17:00:00Z'],
  ])('ends the week on Sunday when today is a Saturday or a Sunday in %s', (zone, saturday, sunday) => {
    const items = [
      allDay('sat', '2026-12-26'), allDay('sun', '2026-12-27'), allDay('mon', '2026-12-28'), allDay('tue', '2026-12-29'),
    ]
    expect(grouped(items, saturday, zone)).toEqual({ today: ['sat'], tomorrow: ['sun'], later: ['mon', 'tue'] })
    expect(grouped(items, sunday, zone)).toEqual({ today: ['sun'], tomorrow: ['mon'], later: ['tue'], earlier: ['sat'] })
  })

  it('counts civil days across the two New York clock-change days of 2026', () => {
    // 2026-03-08 has 23 hours. From its midnight, 23.5 hours later is already the 9th.
    const spring = [
      timed('today-end', '2026-03-09T03:59:59Z'), timed('tomorrow-start', '2026-03-09T04:00:00Z'),
      timed('tomorrow-half', '2026-03-09T04:30:00Z'), timed('later', '2026-03-10T04:00:00Z'),
      timed('earlier', '2026-03-08T04:59:59Z'), allDay('today', '2026-03-08'), allDay('tomorrow', '2026-03-09'),
    ]
    expectEachInOwnGroup(spring, '2026-03-08T05:00:00Z', NEW_YORK)
    expectEachInOwnGroup(spring, '2026-03-09T03:59:00Z', NEW_YORK)
    // 2026-11-01 has 25 hours. From its midnight, 24.5 hours later is still the 1st.
    const autumn = [
      timed('today-late', '2026-11-02T04:30:00Z'), timed('today-end', '2026-11-02T04:59:59Z'),
      timed('tomorrow-start', '2026-11-02T05:00:00Z'), timed('later', '2026-11-03T05:00:00Z'),
      timed('earlier', '2026-11-01T03:59:59Z'), allDay('today', '2026-11-01'), allDay('tomorrow', '2026-11-02'),
    ]
    expectEachInOwnGroup(autumn, '2026-11-01T04:00:00Z', NEW_YORK)
    expectEachInOwnGroup(autumn, '2026-11-02T04:59:00Z', NEW_YORK)
    // The day before each change: its tomorrow is the short or the long day.
    expect(grouped([timed('a', '2026-03-09T03:59:59Z')], '2026-03-07T12:00:00Z', NEW_YORK)).toEqual({ tomorrow: ['a'] })
    expect(grouped([timed('a', '2026-11-02T04:59:59Z')], '2026-10-31T12:00:00Z', NEW_YORK)).toEqual({ tomorrow: ['a'] })
  })

  it('takes the overdue group from the given set alone', () => {
    const now = '2026-12-23T04:00:00Z'
    const items = [
      allDay('past', '2026-12-01'), allDay('future', '2027-01-01'), timed('timed', '2026-12-24T04:00:00Z'),
      row('undated'), { ...allDay('done', '2026-12-23'), status: 'done' as const },
    ]
    expect(grouped(items, now, SHANGHAI, new Set(items.map((item) => item.id)))).toEqual({
      overdue: ['past', 'future', 'timed', 'undated', 'done'],
    })
    // Open, past and not in the set: the group must not run ahead of the marker.
    expect(grouped([allDay('day', '2026-12-22'), timed('instant', '2026-12-22T04:00:00Z')], now, SHANGHAI))
      .toEqual({ earlier: ['day', 'instant'] })
    expect(grouped([timed('minutes-ago', '2026-12-23T03:50:00Z')], now, SHANGHAI)).toEqual({ today: ['minutes-ago'] })
  })

  it('places done rows by their day', () => {
    const done = (item: TaskListItem): TaskListItem => ({ ...item, status: 'done' })
    expectEachInOwnGroup([
      done(allDay('earlier-day', '2026-12-22')), done(timed('earlier-instant', '2026-12-22T04:00:00Z')),
      done(allDay('today', '2026-12-23')), done(allDay('later', '2026-12-28')), done(row('none')),
    ], '2026-12-23T04:00:00Z', SHANGHAI)
  })

  it('places older-server rows by their instant and rows without a usable due under none', () => {
    const older = (id: string, dueAt: string): TaskListItem => ({ ...row(id), due_at: dueAt })
    expectEachInOwnGroup([
      older('today', '2026-12-23T15:59:59Z'), older('tomorrow', '2026-12-23T16:00:00Z'),
      row('none-empty'), older('none-unparseable', 'not a date'), allDay('none-malformed', '2026-02-30'),
      { ...row('none-modern'), due_date: null, due_time: null, time_zone: null },
      // `due_time` missing is not `null`, so the date column alone does not make it an all-day row.
      { ...row('none-partial'), due_date: '2026-12-23' },
    ], '2026-12-23T04:00:00Z', SHANGHAI)
  })

  it.each(['', 'Not/AZone'])('falls back when the viewer zone is "%s"', (zone) => {
    // An all-day row takes today from its own zone: the 24th in Shanghai, the 23rd in New York.
    expect(grouped([allDay('cn', '2026-12-24', SHANGHAI), allDay('us', '2026-12-24', NEW_YORK)], '2026-12-23T18:00:00Z', zone))
      .toEqual({ today: ['cn'], tomorrow: ['us'] })
    // Everything else uses the browser's local clock, whatever zone the test machine is in.
    const local = (day: number, hour: number, minute: number) => new Date(2026, 11, day, hour, minute)
    const items = [
      timed('today-start', local(23, 0, 0).toISOString()), timed('today-end', local(23, 23, 59).toISOString()),
      timed('tomorrow', local(24, 0, 0).toISOString()), timed('week', local(27, 23, 59).toISOString()),
      timed('later', local(28, 0, 0).toISOString()), timed('earlier', local(22, 23, 59).toISOString()),
      allDay('today-no-zone', '2026-12-23', null), allDay('tomorrow-bad-zone', '2026-12-24', 'Also/Bad'),
    ]
    expectEachInOwnGroup(items, local(23, 0, 1).getTime(), zone)
    expectEachInOwnGroup(items, local(23, 23, 58).getTime(), zone)
  })

  it('keeps the group order and the row order, leaves out empty groups and does not change its input', () => {
    expect(TASK_DUE_GROUP_ORDER).toEqual(['overdue', 'today', 'tomorrow', 'week', 'later', 'earlier', 'none'])
    const items = [
      row('none-1'), allDay('earlier-1', '2026-12-01'), allDay('later-1', '2027-01-02'), allDay('week-1', '2026-12-26'),
      allDay('later-2', '2027-01-01'), allDay('tomorrow-1', '2026-12-24'), allDay('today-1', '2026-12-23'),
      allDay('late', '2026-12-02'), row('none-2'), allDay('week-2', '2026-12-25'),
    ]
    const before = structuredClone(items)
    const sameObjects = [...items]
    const input = { overdueIds: new Set(['late', 'not-loaded']), now: Date.parse('2026-12-23T04:00:00Z'), viewerZone: SHANGHAI }
    const groups = groupTaskRowsByDue(items, input)
    expect(groups.map((group) => [group.key, group.items.map((item) => item.id)])).toEqual([
      ['overdue', ['late']], ['today', ['today-1']], ['tomorrow', ['tomorrow-1']], ['week', ['week-1', 'week-2']],
      ['later', ['later-1', 'later-2']], ['earlier', ['earlier-1']], ['none', ['none-1', 'none-2']],
    ])
    expect(items).toEqual(before)
    expect(items.every((item, index) => item === sameObjects[index])).toBe(true)
    expect(new Set(groups.flatMap((group) => group.items))).toEqual(new Set(items))
    expect(groupTaskRowsByDue([allDay('b', '2027-01-01'), row('a')], input).map((group) => group.key)).toEqual(['later', 'none'])
    expect(groupTaskRowsByDue([], input)).toEqual([])
  })

  describe('kept current by useTaskDueGroups', () => {
    let scope: EffectScope
    let viewerZone = SHANGHAI
    let visibility: DocumentVisibilityState = 'visible'
    let originalVisibility: PropertyDescriptor | undefined
    let zoneSpy: MockInstance

    beforeEach(() => {
      scope = effectScope()
      viewerZone = SHANGHAI
      visibility = 'visible'
      originalVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility })
      const actual = Intl.DateTimeFormat.prototype.resolvedOptions
      zoneSpy = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions').mockImplementation(function (this: Intl.DateTimeFormat) {
        return { ...actual.call(this), timeZone: viewerZone }
      })
    })

    afterEach(() => {
      scope.stop()
      zoneSpy.mockRestore()
      if (originalVisibility) Object.defineProperty(document, 'visibilityState', originalVisibility)
      else Reflect.deleteProperty(document, 'visibilityState')
    })

    function start(items: readonly TaskListItem[], overdueIds: ReadonlySet<string> = NO_IDS) {
      const source = shallowRef(items)
      const overdue = shallowRef(overdueIds)
      const groups = scope.run(() => useTaskDueGroups(() => source.value, () => overdue.value))!
      return { source, overdue, groups }
    }

    it('moves a row from tomorrow to today when the viewer day changes', () => {
      vi.setSystemTime(new Date('2026-12-23T15:58:30Z'))
      const { groups } = start([allDay('day', '2026-12-24'), timed('instant', '2026-12-24T01:00:00Z')])
      expect(byKey(groups.value)).toEqual({ tomorrow: ['day', 'instant'] })
      expect(vi.getTimerCount()).toBe(1)
      vi.advanceTimersByTime(89_999)
      expect(byKey(groups.value)).toEqual({ tomorrow: ['day', 'instant'] })
      vi.advanceTimersByTime(1)
      expect(byKey(groups.value)).toEqual({ today: ['day', 'instant'] })
      expect(vi.getTimerCount()).toBe(1)
    })

    it('checks at each UTC minute boundary, not at a fixed interval from the start', () => {
      vi.setSystemTime(new Date('2026-12-23T15:59:45.250Z'))
      const { groups } = start([allDay('a', '2026-12-24')])
      vi.advanceTimersByTime(14_749)
      expect(byKey(groups.value)).toEqual({ tomorrow: ['a'] })
      vi.advanceTimersByTime(1)
      expect(byKey(groups.value)).toEqual({ today: ['a'] })
      const timeout = vi.spyOn(globalThis, 'setTimeout')
      try {
        vi.advanceTimersByTime(59_999)
        expect(timeout).not.toHaveBeenCalled()
        vi.advanceTimersByTime(1)
        expect(timeout.mock.calls.map(([, delay]) => delay)).toEqual([60_000])
      } finally {
        timeout.mockRestore()
      }
    })

    it('waits at most 60 seconds when the clock is set back during a check', () => {
      vi.setSystemTime(new Date('2026-12-23T15:55:30Z'))
      const now = vi.spyOn(Date, 'now').mockReturnValueOnce(Date.parse('2026-12-23T16:00:30Z'))
      try {
        const { groups } = start([allDay('a', '2026-12-24')])
        expect(byKey(groups.value)).toEqual({ today: ['a'] })
        vi.advanceTimersByTime(60_000)
        expect(byKey(groups.value)).toEqual({ tomorrow: ['a'] })
      } finally {
        now.mockRestore()
      }
    })

    it('reads the viewer zone again on each check', () => {
      vi.setSystemTime(new Date('2026-12-23T18:00:30Z'))
      const { groups } = start([allDay('a', '2026-12-24')])
      expect(byKey(groups.value)).toEqual({ today: ['a'] })
      viewerZone = NEW_YORK
      vi.advanceTimersByTime(30_000)
      expect(byKey(groups.value)).toEqual({ tomorrow: ['a'] })
    })

    it('checks at once when the page becomes visible, and not when it is hidden', () => {
      vi.setSystemTime(new Date('2026-12-23T04:00:00Z'))
      const { groups } = start([allDay('a', '2026-12-24')])
      // The clock moves on without running timers, as in a sleeping computer.
      vi.setSystemTime(new Date('2026-12-24T04:00:00Z'))
      visibility = 'hidden'
      document.dispatchEvent(new Event('visibilitychange'))
      expect(byKey(groups.value)).toEqual({ tomorrow: ['a'] })
      visibility = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
      expect(byKey(groups.value)).toEqual({ today: ['a'] })
      expect(vi.getTimerCount()).toBe(1)
    })

    it('follows the rows and the overdue set, and runs a timer only while a row has a due day', async () => {
      vi.setSystemTime(new Date('2026-12-23T04:00:00Z'))
      const { source, overdue, groups } = start([])
      expect(groups.value).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
      source.value = [row('undated'), { ...row('broken'), due_at: 'not a date' }]
      await nextTick()
      expect(byKey(groups.value)).toEqual({ none: ['undated', 'broken'] })
      expect(vi.getTimerCount()).toBe(0)
      expect(zoneSpy).not.toHaveBeenCalled()
      source.value = [timed('a', '2026-12-23T04:00:10Z')]
      await nextTick()
      expect(byKey(groups.value)).toEqual({ today: ['a'] })
      expect(vi.getTimerCount()).toBe(1)
      overdue.value = new Set(['a'])
      await nextTick()
      expect(byKey(groups.value)).toEqual({ overdue: ['a'] })
      expect(vi.getTimerCount()).toBe(1)
      source.value = []
      await nextTick()
      expect(groups.value).toEqual([])
      expect(vi.getTimerCount()).toBe(0)
    })

    it('leaves no timer and no listener after its scope stops', async () => {
      vi.setSystemTime(new Date('2026-12-23T15:59:30Z'))
      const added = vi.spyOn(document, 'addEventListener')
      const removed = vi.spyOn(document, 'removeEventListener')
      const listeners = (spy: typeof added | typeof removed) =>
        spy.mock.calls.filter(([type]) => type === 'visibilitychange').map(([, listener]) => listener)
      try {
        const { source, groups } = start([allDay('a', '2026-12-24')])
        source.value = [allDay('a', '2026-12-24'), allDay('b', '2026-12-24')]
        await nextTick()
        expect(listeners(added)).toHaveLength(2)
        expect(vi.getTimerCount()).toBe(1)
        scope.stop()
        expect(vi.getTimerCount()).toBe(0)
        expect(listeners(removed)).toEqual(listeners(added))
        const last = groups.value
        vi.setSystemTime(new Date('2026-12-24T04:00:00Z'))
        document.dispatchEvent(new Event('visibilitychange'))
        vi.advanceTimersByTime(120_000)
        expect(groups.value).toBe(last)
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        added.mockRestore()
        removed.mockRestore()
      }
    })

    it('leaves no timer when a synchronous watcher of the groups stops the scope', () => {
      vi.setSystemTime(new Date('2026-12-23T15:59:30Z'))
      const { groups } = start([allDay('a', '2026-12-24')])
      const stopWatching = watch(groups, () => scope.stop(), { flush: 'sync' })
      try {
        vi.advanceTimersByTime(30_000)
        expect(byKey(groups.value)).toEqual({ today: ['a'] })
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        stopWatching()
      }
    })

    it('follows a new order of the same rows inside one group', async () => {
      vi.setSystemTime(new Date('2026-12-23T04:00:00Z'))
      const [a, b] = [allDay('a', '2026-12-24'), allDay('b', '2026-12-24')]
      const { source, groups } = start([a, b])
      const first = groups.value
      source.value = [b, a]
      await nextTick()
      expect(groups.value).not.toBe(first)
      expect(byKey(groups.value)).toEqual({ tomorrow: ['b', 'a'] })
    })

    it('keeps the same value while nothing changed and replaces it for a reloaded row', async () => {
      vi.setSystemTime(new Date('2026-12-23T04:00:00Z'))
      const item = allDay('a', '2026-12-24')
      const { source, overdue, groups } = start([item])
      const first = groups.value
      vi.advanceTimersByTime(180_000)
      document.dispatchEvent(new Event('visibilitychange'))
      source.value = [item]
      overdue.value = new Set()
      await nextTick()
      expect(groups.value).toBe(first)
      const renamed = { ...item, title: 'Renamed' }
      source.value = [renamed]
      await nextTick()
      expect(groups.value).not.toBe(first)
      expect(groups.value[0].items[0]).toBe(renamed)
    })
  })
})

describe('due filter and order across pages', () => {
  const today = { due: 'today', sort: null }
  const byDue = { due: 'any', sort: 'due_asc' }

  async function choose(id: string, value: string): Promise<void> {
    const select = control<HTMLSelectElement>(id)
    select.value = value
    select.dispatchEvent(new Event('change'))
    await flush()
  }

  const valueOf = (id: string) => control<HTMLSelectElement>(id).value

  it('keeps one read for one page and carries the same choices through a later refill', async () => {
    mocks.listTasks.mockResolvedValue(page([row('a')], 'second'))
    await mount()
    await click('tasks-view-switch-created')
    await click('tasks-status-switch-all')
    await search('Task')
    await choose('tasks-due-filter', 'none')
    await choose('tasks-sort', 'updated_desc')
    mocks.listTasks.mockClear()
    const choices = { due: 'none', sort: 'updated_desc' }
    const first = ['created', undefined, 'all', 'Task', choices]
    await click('tasks-complete-button')
    expect(mocks.listTasks.mock.calls).toEqual([first])
    mocks.listTasks.mockResolvedValueOnce(page([row('b')], null))
      .mockResolvedValueOnce(page([row('a'), row('x')], 'new'))
      .mockResolvedValueOnce(page([row('a', 'Updated'), row('c')], null))
    await click('tasks-list-load-more')
    await click('tasks-list-refresh')
    expect(mocks.listTasks.mock.calls.slice(2)).toEqual([first, ['created', { cursor: 'new' }, 'all', 'Task', choices]])
    expect(titles()).toEqual(['Task x', 'Updated', 'Task c'])
  })

  it.each(['view', 'status', 'search', 'filter', 'sort', 'account'])('drops a late refill and resets to one page when %s changes', async (change) => {
    const late = deferred<ListTasksResult>()
    mocks.listTasks.mockResolvedValueOnce(page([row('a')], 'old'))
      .mockResolvedValueOnce(page([row('b')], null))
      .mockResolvedValueOnce(page([row('first')], 'refill'))
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(page([row('current')], 'more'))
      .mockResolvedValueOnce(page([row('new')], 'next'))
    await mount()
    await click('tasks-list-load-more')
    await click('tasks-groups-refresh')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { cursor: 'refill' }, 'open')
    if (change === 'view') await click('tasks-view-switch-following')
    if (change === 'status') await click('tasks-status-switch-all')
    if (change === 'search') await search('current')
    if (change === 'filter') await choose('tasks-due-filter', 'none')
    if (change === 'sort') await choose('tasks-sort', 'updated_desc')
    if (change === 'account') {
      mocks.identity = 'viewer-b'
      window.dispatchEvent(new Event('storage'))
      await flush()
    }
    expect(titles()).toEqual(['Task current'])
    late.resolve(page([row('stale')], 'stale-more'))
    await flush()
    expect(titles()).toEqual(['Task current'])
    await click('tasks-complete-button')
    expect(mocks.listTasks.mock.calls.slice(4).map((call) => call[1])).toEqual([undefined, undefined])
    expect(titles()).toEqual(['Task new'])
  })

  it('sends the same choice with the first page, a further page and a quiet refresh', async () => {
    mocks.listTasks.mockResolvedValueOnce(page([row('all')], null))
      .mockResolvedValueOnce(page([row('a')], 'after-a'))
      .mockResolvedValueOnce(page([row('b')], null))
      .mockResolvedValueOnce(page([row('c')], null))
    await mount()
    await choose('tasks-due-filter', 'today')
    await click('tasks-list-load-more')
    expect(titles()).toEqual(['Task a', 'Task b'])
    await click('tasks-groups-refresh')
    expect(titles()).toEqual(['Task c'])
    expect(mocks.listTasks.mock.calls.slice(1)).toEqual([
      ['assigned', undefined, 'open', '', today],
      ['assigned', { cursor: 'after-a' }, 'open', '', today],
      ['assigned', undefined, 'open', '', today],
    ])
  })

  it.each(['stay', 'search', 'removed row'])('restores keyboard focus when a filtered board refresh is forbidden on page two (%s)', async (move) => {
    const second = deferred<ListTasksResult>()
    mocks.listTasks.mockResolvedValueOnce(page([], null))
      .mockResolvedValueOnce(page([row('a')], 'old'))
      .mockResolvedValueOnce(page([row('b')], null))
      .mockResolvedValueOnce(page([row('c')], 'fresh'))
      .mockReturnValueOnce(second.promise)
    await mount()
    await choose('tasks-due-filter', 'none')
    await click('tasks-list-load-more')
    const refresh = control('tasks-groups-refresh')
    refresh.focus()
    await click('tasks-groups-refresh')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', { cursor: 'fresh' }, 'open', '', { due: 'none', sort: null })
    refresh.blur()
    if (move === 'search') control('tasks-search-input').focus()
    if (move === 'removed row') control('tasks-list-item-link').focus()
    second.resolve({ kind: 'forbidden' })
    await flush()
    expect(query('tasks-groups-refresh')).toBeNull()
    expect(control('tasks-list-error').textContent?.trim()).toBe(TASKS_ZH.listLoadFailed)
    const retry = control('tasks-list-refresh')
    expect(document.activeElement).toBe(move === 'stay' ? retry : move === 'search' ? control('tasks-search-input') : document.body)
  })

  it('drops a late answer to the choice before', async () => {
    const slow = deferred<ListTasksResult>()
    mocks.listTasks.mockResolvedValueOnce(page([], null)).mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce(page([row('new')], null))
    await mount()
    await choose('tasks-due-filter', 'today')
    await choose('tasks-due-filter', 'week')
    slow.resolve(page([row('late')], null))
    await flush()
    expect(titles()).toEqual(['Task new'])
  })

  it('drops a late further page of the order before', async () => {
    const slow = deferred<ListTasksResult>()
    mocks.listTasks.mockResolvedValueOnce(page([row('a')], 'after-a')).mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce(page([row('new')], null))
    await mount()
    await click('tasks-list-load-more')
    await choose('tasks-sort', 'created_desc')
    slow.resolve(page([row('late')], null))
    await flush()
    expect(titles()).toEqual(['Task new'])
    expect(query('tasks-list-load-more')).toBeNull()
  })

  it.each([
    ['tasks-due-filter', 'today'],
    ['tasks-sort', 'due_asc'],
  ])('says when the server does not support %s, keeps the choice and lets it be changed', async (id, value) => {
    mocks.listTasks.mockResolvedValueOnce(page([row('all')], null)).mockResolvedValueOnce({ kind: 'unsupported' })
      .mockResolvedValueOnce(page([row('all')], null))
    await mount()
    await choose(id, value)
    expect(control('tasks-list-error').textContent?.trim()).toBe(TASKS_ZH.listQueryUnsupported)
    expect(control('tasks-list-error').getAttribute('role')).toBe('alert')
    expect(titles()).toEqual([])
    expect(valueOf(id)).toBe(value)
    isZh.value = false
    await flush()
    expect(control('tasks-list-error').textContent?.trim()).toBe(TASKS_EN.listQueryUnsupported)
    await choose(id, id === 'tasks-sort' ? 'default' : 'any')
    expect(titles()).toEqual(['Task all'])
  })

  it('does not merge a further page the server did not filter, and says so', async () => {
    mocks.listTasks.mockResolvedValueOnce(page([], null)).mockResolvedValueOnce(page([row('a')], 'after-a'))
      .mockResolvedValueOnce({ kind: 'unsupported' })
    await mount()
    await choose('tasks-due-filter', 'today')
    await click('tasks-list-load-more')
    expect(titles()).toEqual(['Task a'])
    expect(control('tasks-list-load-more-error').textContent?.trim()).toBe(TASKS_ZH.listQueryUnsupported)
    expect(valueOf('tasks-due-filter')).toBe('today')
  })

  it.each(['by hand', 'by itself'])('replaces the rows with the message when a refresh %s is no longer filtered', async (how) => {
    mocks.listTasks.mockResolvedValueOnce(page([], null)).mockResolvedValueOnce(page([row('a')], null))
      .mockResolvedValue({ kind: 'unsupported' })
    await mount()
    await choose('tasks-due-filter', 'none')
    if (how === 'by hand') await click('tasks-groups-refresh')
    else {
      window.dispatchEvent(new Event('focus'))
      await flush()
    }
    expect(titles()).toEqual([])
    expect(control('tasks-list-error').textContent?.trim()).toBe(TASKS_ZH.listQueryUnsupported)
  })

  const refused: ListTasksResult = { kind: 'error', status: 422, code: 'INVALID_CURSOR' }

  it('reads page one again once when the cursor is refused', async () => {
    mocks.listTasks.mockResolvedValueOnce(page([], null)).mockResolvedValueOnce(page([row('a')], 'after-a'))
      .mockResolvedValueOnce(refused).mockResolvedValueOnce(page([row('fresh')], null))
    await mount()
    await choose('tasks-sort', 'due_asc')
    await click('tasks-list-load-more')
    expect(titles()).toEqual(['Task fresh'])
    expect(mocks.listTasks.mock.calls.slice(2)).toEqual([
      ['assigned', { cursor: 'after-a' }, 'open', '', byDue], ['assigned', undefined, 'open', '', byDue],
    ])
  })

  it.each([
    [refused, TASKS_ZH.listLoadFailed],
    [{ kind: 'unsupported' } as const, TASKS_ZH.listQueryUnsupported],
  ])('stops after that one read when it fails too (%j)', async (answer, message) => {
    mocks.listTasks.mockResolvedValueOnce(page([], null)).mockResolvedValueOnce(page([row('a')], 'after-a'))
      .mockResolvedValueOnce(refused).mockResolvedValue(answer)
    await mount()
    await choose('tasks-sort', 'due_asc')
    await click('tasks-list-load-more')
    await vi.advanceTimersByTimeAsync(120_000)
    await flush()
    expect(mocks.listTasks).toHaveBeenCalledTimes(4)
    expect(control('tasks-list-error').textContent?.trim()).toBe(message)
  })

  it('keeps the loaded rows and the retry when a plain cursor is refused', async () => {
    mocks.listTasks.mockResolvedValueOnce(page([row('a')], 'after-a')).mockResolvedValueOnce(refused)
    await mount()
    await click('tasks-list-load-more')
    expect(titles()).toEqual(['Task a'])
    expect(control('tasks-list-load-more-error').textContent?.trim()).toBe(TASKS_ZH.listLoadMoreFailed)
    expect(mocks.listTasks).toHaveBeenCalledTimes(2)
  })

  it('takes the rows away when a further page is forbidden', async () => {
    mocks.listTasks.mockResolvedValueOnce(page([], null)).mockResolvedValueOnce(page([row('a')], 'after-a'))
      .mockResolvedValueOnce({ kind: 'forbidden' })
    await mount()
    await choose('tasks-due-filter', 'week')
    await click('tasks-list-load-more')
    expect(titles()).toEqual([])
    expect(control('tasks-list-error').textContent?.trim()).toBe(TASKS_ZH.listLoadFailed)
  })

  it.each([
    ['tasks-sort', 'updated_desc', ['Task b', 'Again', 'Task c']],
    ['tasks-due-filter', 'week', ['Again', 'Task b', 'Task c']],
  ])('puts a repeated task where %s=%s has it', async (id, value, expected) => {
    mocks.listTasks.mockResolvedValueOnce(page([], null)).mockResolvedValueOnce(page([row('a'), row('b')], 'after-b'))
      .mockResolvedValueOnce(page([row('a', 'Again'), row('c')], null))
    await mount()
    await choose(id, value)
    await click('tasks-list-load-more')
    expect(titles()).toEqual(expected)
  })

  describe('when the viewer day or zone changes', () => {
    let zone: MockInstance

    beforeEach(() => {
      vi.setSystemTime(new Date(2026, 11, 23, 23, 50))
      zone = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      setZone('Asia/Taipei')
      mocks.listTasks.mockResolvedValueOnce(page([], null)).mockResolvedValueOnce(page([row('a')], 'after-a'))
        .mockResolvedValue(page([row('fresh')], 'after-fresh'))
    })
    afterEach(() => zone.mockRestore())

    function setZone(timeZone: string): void {
      zone.mockReturnValue({ timeZone })
    }

    async function comeBack(): Promise<void> {
      document.dispatchEvent(new Event('visibilitychange'))
      await flush()
    }

    it.each(['day', 'zone'])('reads page one again instead of the next page after a new %s', async (what) => {
      await mount()
      await click('tasks-view-switch-created')
      mocks.listTasks.mockClear()
      mocks.listTasks.mockResolvedValueOnce(page([row('a')], 'after-a'))
      await choose('tasks-due-filter', 'today')
      if (what === 'day') vi.setSystemTime(new Date(2026, 11, 24, 0, 1))
      else setZone('America/New_York')
      await click('tasks-list-load-more')
      expect(titles()).toEqual(['Task fresh'])
      await click('tasks-list-load-more')
      expect(mocks.listTasks.mock.calls).toEqual([
        ['created', undefined, 'open', '', today],
        ['created', undefined, 'open', '', today],
        ['created', { cursor: 'after-fresh' }, 'open', '', today],
      ])
    })

    it('reads page one again on coming back to the page, once per change', async () => {
      await mount()
      await click('tasks-view-switch-created')
      await choose('tasks-due-filter', 'overdue')
      const before = mocks.listTasks.mock.calls.length
      await comeBack()
      expect(mocks.listTasks).toHaveBeenCalledTimes(before)
      setZone('America/New_York')
      await comeBack()
      await comeBack()
      expect(mocks.listTasks).toHaveBeenCalledTimes(before + 1)
    })

    it('skips the automatic day check refresh beyond ten pages', async () => {
      await mount()
      await click('tasks-view-switch-created')
      let index = 0
      mocks.listTasks.mockClear().mockImplementation(async () => page([row(String(++index))], `after-${index}`))
      await choose('tasks-due-filter', 'today')
      for (let i = 1; i < 11; i += 1) await click('tasks-list-load-more')
      await vi.advanceTimersByTimeAsync(12 * 60_000)
      await comeBack()
      expect(mocks.listTasks).toHaveBeenCalledTimes(11)
      expect(titles()).toHaveLength(11)
    })

    it('reads page one again within a minute of midnight on an open page', async () => {
      await mount()
      await click('tasks-view-switch-created')
      await choose('tasks-due-filter', 'tomorrow')
      const before = mocks.listTasks.mock.calls.length
      await vi.advanceTimersByTimeAsync(9 * 60_000)
      expect(mocks.listTasks).toHaveBeenCalledTimes(before)
      await vi.advanceTimersByTimeAsync(3 * 60_000)
      expect(mocks.listTasks).toHaveBeenCalledTimes(before + 1)
    })

    it.each([
      ['tasks-due-filter', 'none'],
      ['tasks-sort', 'due_asc'],
    ])('goes on to the next page under %s=%s, which no day changes', async (id, value) => {
      await mount()
      await choose(id, value)
      setZone('America/New_York')
      await click('tasks-list-load-more')
      expect(mocks.listTasks.mock.calls[2][1]).toEqual({ cursor: 'after-a' })
    })

    it('leaves the task page alone, and no timer behind', async () => {
      await mount()
      await choose('tasks-due-filter', 'today')
      await router.push('/tasks/a')
      await flush()
      const before = mocks.listTasks.mock.calls.length
      setZone('America/New_York')
      await comeBack()
      app!.unmount()
      app = null
      await comeBack()
      await vi.advanceTimersByTimeAsync(120_000)
      expect(mocks.listTasks).toHaveBeenCalledTimes(before)
      expect(vi.getTimerCount()).toBe(0)
    })
  })

  it('a chosen order and the grouping by due date exclude each other, the later choice wins', async () => {
    mocks.listTasks.mockResolvedValue(page([row('b'), row('a')], null))
    await mount()
    await choose('tasks-group-by', 'due')
    expect(mocks.listTasks).toHaveBeenCalledTimes(1)
    await choose('tasks-sort', 'due_asc')
    expect(valueOf('tasks-group-by')).toBe('default')
    expect(query('tasks-list-group')).toBeNull()
    expect(titles()).toEqual(['Task b', 'Task a'])
    expect(mocks.listTasks).toHaveBeenCalledTimes(2)
    await choose('tasks-group-by', 'due')
    expect(valueOf('tasks-sort')).toBe('default')
    expect(query('tasks-list-group')).not.toBeNull()
    expect(mocks.listTasks).toHaveBeenCalledTimes(3)
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    await choose('tasks-due-filter', 'none')
    expect(valueOf('tasks-group-by')).toBe('due')
  })
})

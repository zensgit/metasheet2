/**
 * G2-core (design task-g2-core-design-20261011.md §4, §6): the /tasks list page's status switch
 * 未完成 / 已完成 / 全部 — default 未完成 (`open`), every list read carries the status, the choice is
 * remembered per browser in localStorage, and a storage that throws or holds garbage falls back to
 * the default without breaking the page. The mocks and helpers are the ones tasks-list-view.spec.ts
 * uses; storage is cleared before and after every cell so a remembered choice cannot leak.
 *
 * The `search|` cells at the end cover the title search box beside the switch: the debounce, what a
 * read carries, what clearing restores, and that a late answer or action cannot paint over a newer
 * query. The debounce runs on fake timers there and only there.
 */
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
import { formatViewerInstant } from '../src/tasks/tasksDateDisplay'
import { dueFilterHidesNewTask } from '../src/tasks/tasksListQuery'
import { TASK_SEARCH_DEBOUNCE_MS, TASK_SEARCH_MAX_LENGTH, taskSearchTerm, titleHoldsTaskSearch } from '../src/tasks/tasksSearch'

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
  viewerCompleted: unknown
  viewerAssigned: unknown
  completion_mode: 'all' | 'any'
  created_by: string
  due_at: string | null
  completed_at: unknown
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
})


const KEY = 'metasheet.tasks.statusFilter'

function clearStorage(): void {
  try {
    window.localStorage.clear()
  } catch {
    // jsdom always has it; nothing to clear otherwise.
  }
}

beforeEach(() => {
  clearStorage()
  h.listTasks.mockResolvedValue({ kind: 'ok', items: [] })
})

afterEach(() => {
  vi.restoreAllMocks()
  clearStorage()
})

function statusButton(el: HTMLElement, value: 'open' | 'done' | 'all'): HTMLButtonElement {
  const button = shown(el, `tasks-status-switch-${value}`) as HTMLButtonElement | null
  if (!button) throw new Error(`no status button ${value}`)
  return button
}

function pressed(el: HTMLElement): string[] {
  return (['open', 'done', 'all'] as const).filter((value) => statusButton(el, value).getAttribute('aria-pressed') === 'true')
}

describe('G2-core status switch — default and labels', () => {
  it('g2core|fe|default: with nothing remembered the first read is `open` and 未完成 is pressed', async () => {
    const el = await mountReady()
    expect(h.listTasks).toHaveBeenCalledTimes(1)
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    expect(pressed(el)).toEqual(['open'])
    // The pressed option stays enabled: keyboard focus stays on it after activation and
    // screen-reader focus mode can reach it. Only `aria-pressed` marks it.
    expect((['open', 'done', 'all'] as const).map((value) => statusButton(el, value).disabled)).toEqual([false, false, false])
  })

  it('g2core|fe|labels: the three buttons read 未完成 / 已完成 / 全部 in a nav named 任务状态', async () => {
    const el = await mountReady()
    expect(statusButton(el, 'open').textContent?.trim()).toBe('未完成')
    expect(statusButton(el, 'done').textContent?.trim()).toBe('已完成')
    expect(statusButton(el, 'all').textContent?.trim()).toBe('全部')
    expect(shown(el, 'tasks-status-switcher')?.getAttribute('aria-label')).toBe('任务状态')
  })
})

describe('G2-core status switch — switching', () => {
  it('g2core|fe|switch: each status re-reads the current view with that status, `all` sent explicitly', async () => {
    const el = await mountReady()
    statusButton(el, 'done').click()
    await flush()
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'done')
    expect(pressed(el)).toEqual(['done'])
    statusButton(el, 'all').click()
    await flush()
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'all')
    expect(pressed(el)).toEqual(['all'])
    expect(h.listTasks).toHaveBeenCalledTimes(3)
  })

  it('g2core|fe|orthogonal: switching the view keeps the status, switching the status keeps the view', async () => {
    const el = await mountReady()
    statusButton(el, 'done').click()
    await flush()
    ;(shown(el, 'tasks-view-switch-created') as HTMLButtonElement).click()
    await flush()
    expect(h.listTasks).toHaveBeenLastCalledWith('created', undefined, 'done')
    statusButton(el, 'open').click()
    await flush()
    expect(h.listTasks).toHaveBeenLastCalledWith('created', undefined, 'open')
  })

  it('g2core|fe|same: pressing the current status (an enabled button) does not read again', async () => {
    const el = await mountReady()
    const current = statusButton(el, 'open')
    expect(current.disabled).toBe(false)
    current.focus()
    current.click()
    await flush()
    expect(h.listTasks).toHaveBeenCalledTimes(1)
    expect(pressed(el)).toEqual(['open'])
    expect(document.activeElement).toBe(current)
  })

  it('g2core|fe|late: a slow answer for the previous status cannot paint over the new one', async () => {
    const slow = deferred<{ kind: 'ok'; items: ReturnType<typeof taskItem>[] }>()
    h.listTasks.mockReset()
      .mockResolvedValueOnce({ kind: 'ok', items: [] })
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 'all1', title: 'Fresh All' })] })
    const el = await mountReady()
    statusButton(el, 'done').click()
    await flush()
    statusButton(el, 'all').click()
    await flush()
    slow.resolve({ kind: 'ok', items: [taskItem({ id: 'done1', title: 'Stale Done', status: 'done' })] })
    await flush()
    expect(el.textContent).toContain('Fresh All')
    expect(el.textContent).not.toContain('Stale Done')
  })

  // An "any" mode row: an "all" mode row has no inline complete and links to the task detail.
  it('g2core|fe|reload after complete keeps the status', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem({ id: 't1', completion_mode: 'any' })] })
    h.completeTask.mockResolvedValue({ kind: 'ok' })
    const el = await mountReady()
    statusButton(el, 'all').click()
    await flush()
    ;(shown(el, 'tasks-complete-button') as HTMLButtonElement).click()
    await flush()
    expect(h.completeTask).toHaveBeenCalledWith('t1', { wholeTaskConfirmed: false })
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'all')
  })

  it.each([
    ['open', 'stay'],
    ['all', 'stay'],
    ['done', 'stay'],
    ['open', 'left during load'],
  ] as const)('focuses the current %s switch after a failed row reload (%s)', async (status, move) => {
    window.localStorage.setItem(KEY, status)
    const done = status === 'done'
    const item = taskItem({ status: done ? 'done' : 'open', completion_mode: 'any' })
    const pending = deferred<{ kind: 'error'; status: number }>()
    h.listTasks.mockResolvedValueOnce({ kind: 'ok', items: [item] }).mockReturnValueOnce(pending.promise)
    h.completeTask.mockResolvedValue({ kind: 'ok' })
    h.reopenTask.mockResolvedValue({ kind: 'ok' })
    const el = await mountReady()
    const action = shown(el, done ? 'tasks-reopen-button' : 'tasks-complete-button')!
    action.focus()
    action.click()
    await flush()
    expect(shown(el, 'tasks-list-loading')).not.toBeNull()
    if (move === 'left during load') {
      const search = shown(el, 'tasks-search-input')!
      search.focus()
      search.blur()
    }
    pending.resolve({ kind: 'error', status: 500 })
    await flush()
    expect(shown(el, 'tasks-list-error')).not.toBeNull()
    expect(document.activeElement).toBe(move === 'stay' ? statusButton(el, status) : document.body)
  })
})

describe('G2-core status switch — remembered per browser', () => {
  it('g2core|fe|persist: a switch is written to storage and a new mount starts from it', async () => {
    const el = await mountReady()
    statusButton(el, 'done').click()
    await flush()
    expect(window.localStorage.getItem(KEY)).toBe('done')
    app?.unmount()
    host?.remove()
    h.listTasks.mockClear()
    const again = await mountReady()
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'done')
    expect(pressed(again)).toEqual(['done'])
  })

  it.each(['all', 'done', 'open'] as const)('g2core|fe|stored %s: the first read uses it', async (value) => {
    window.localStorage.setItem(KEY, value)
    const el = await mountReady()
    expect(h.listTasks).toHaveBeenCalledTimes(1)
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, value)
    expect(pressed(el)).toEqual([value])
  })

  it.each(['', 'DONE', 'closed', 'null', '"done"', ' all'])('g2core|fe|stored garbage %j: falls back to open', async (value) => {
    window.localStorage.setItem(KEY, value)
    const el = await mountReady()
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    expect(pressed(el)).toEqual(['open'])
  })

  it('g2core|fe|getItem throws: the page mounts with open and still switches', async () => {
    // A stored `done` that cannot be read: the throw, not an empty store, is what yields `open`.
    window.localStorage.setItem(KEY, 'done')
    const getItem = vi.spyOn(window.localStorage, 'getItem').mockImplementation(() => {
      throw new Error('SecurityError')
    })
    const el = await mountReady()
    expect(getItem).toHaveBeenCalledWith(KEY)
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    statusButton(el, 'done').click()
    await flush()
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'done')
    expect(pressed(el)).toEqual(['done'])
  })

  it('g2core|fe|setItem throws: the switch still applies for this page and nothing escapes', async () => {
    const setItem = vi.spyOn(window.localStorage, 'setItem').mockImplementation(() => {
      throw new Error('QuotaExceededError')
    })
    const el = await mountReady()
    statusButton(el, 'all').click()
    await flush()
    expect(setItem).toHaveBeenCalledWith(KEY, 'all')
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'all')
    expect(pressed(el)).toEqual(['all'])
    expect(shown(el, 'tasks-list-error')).toBeNull()
  })

  it('g2core|fe|localStorage accessor throws: open, and switching still works', async () => {
    const descriptor = Object.getOwnPropertyDescriptor(window, 'localStorage')
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      get() {
        throw new Error('SecurityError')
      },
    })
    try {
      const el = await mountReady()
      expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
      statusButton(el, 'done').click()
      await flush()
      expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'done')
    } finally {
      if (descriptor) Object.defineProperty(window, 'localStorage', descriptor)
    }
  })
})

// The status analogues of the view switch's page-token cells (tasks-list-view.spec.ts, "late action
// result after switching list view"): `switchStatus` moves the page on like `switchView`, so a row
// action or create started under the previous status must not act on the new status's rows.
// The row complete / reopen cells use "any" mode rows: an "all" mode row has no inline buttons and
// links to the task detail instead.
describe('G2-core status switch — late action result after switching status (list-page-token guard)', () => {
  function submitCreate(el: HTMLElement): void {
    const titleInput = shown(el, 'tasks-create-title') as HTMLInputElement
    titleInput.value = 'New task'
    titleInput.dispatchEvent(new Event('input'))
  }

  it('g2core|fe|token|a pending error from complete settling after a status switch shows no banner and does not reload', async () => {
    h.listTasks
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't1', status: 'open', completion_mode: 'any' })] })
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't9', title: 'Done Item', status: 'done' })] })
    const pendingComplete = deferred<{ kind: 'error'; status: number }>()
    h.completeTask.mockReturnValue(pendingComplete.promise)
    const el = await mountReady()
    ;(shown(el, 'tasks-complete-button') as HTMLButtonElement).click()
    await flush()
    statusButton(el, 'done').click()
    await flush()
    expect(el.textContent).toContain('Done Item')
    expect(h.listTasks).toHaveBeenCalledTimes(2)

    pendingComplete.resolve({ kind: 'error', status: 500 })
    await flush()
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(h.listTasks).toHaveBeenCalledTimes(2)
    expect(el.textContent).toContain('Done Item')
    expect(h.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('g2core|fe|token|a pending org_missing from complete settling after a status switch shows no guidance block', async () => {
    h.listTasks
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't1', status: 'open', completion_mode: 'any' })] })
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't9', title: 'Done Item', status: 'done' })] })
    const pendingComplete = deferred<{ kind: 'org_missing' }>()
    h.completeTask.mockReturnValue(pendingComplete.promise)
    const el = await mountReady()
    ;(shown(el, 'tasks-complete-button') as HTMLButtonElement).click()
    await flush()
    statusButton(el, 'done').click()
    await flush()

    pendingComplete.resolve({ kind: 'org_missing' })
    await flush()
    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
    expect(el.textContent).toContain('Done Item')
  })

  it('g2core|fe|token|a pending ok from reopen settling after a status switch notifies the badge bus without a needless reload', async () => {
    h.listTasks
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't2', status: 'done', completion_mode: 'any' })] })
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't9', title: 'All Item', status: 'open' })] })
    const pendingReopen = deferred<{ kind: 'ok' }>()
    h.reopenTask.mockReturnValue(pendingReopen.promise)
    const el = await mountReady()
    ;(shown(el, 'tasks-reopen-button') as HTMLButtonElement).click()
    await flush()
    statusButton(el, 'all').click()
    await flush()
    expect(h.listTasks).toHaveBeenCalledTimes(2)

    pendingReopen.resolve({ kind: 'ok' })
    await flush()
    expect(h.listTasks).toHaveBeenCalledTimes(2)
    expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(el.textContent).toContain('All Item')
  })

  it('g2core|fe|token|a pending org_missing from create settling after a status switch shows no guidance block', async () => {
    h.listTasks
      .mockResolvedValueOnce({ kind: 'ok', items: [] })
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't9', title: 'Done Item', status: 'done' })] })
    const pendingCreate = deferred<{ kind: 'org_missing' }>()
    h.createTask.mockReturnValue(pendingCreate.promise)
    const el = await mountReady()
    submitCreate(el)
    await flush()
    ;(shown(el, 'tasks-create-form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
    statusButton(el, 'done').click()
    await flush()

    pendingCreate.resolve({ kind: 'org_missing' })
    await flush()
    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
    expect(el.textContent).toContain('Done Item')
  })

  it('g2core|fe|token|a pending ok from create settling after a status switch clears the title and notifies, without a needless reload', async () => {
    h.listTasks
      .mockResolvedValueOnce({ kind: 'ok', items: [] })
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 't9', title: 'Done Item', status: 'done' })] })
    const pendingCreate = deferred<{ kind: 'ok'; id: string }>()
    h.createTask.mockReturnValue(pendingCreate.promise)
    const el = await mountReady()
    submitCreate(el)
    await flush()
    ;(shown(el, 'tasks-create-form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
    statusButton(el, 'done').click()
    await flush()
    expect(h.listTasks).toHaveBeenCalledTimes(2)

    pendingCreate.resolve({ kind: 'ok', id: 't10' })
    await flush()
    expect((shown(el, 'tasks-create-title') as HTMLInputElement).value).toBe('')
    expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(h.listTasks).toHaveBeenCalledTimes(2)
    expect(el.textContent).toContain('Done Item')
    // The create belongs to the page it started on: no hidden-by-filter notice on the page now showing.
    expect(shown(el, 'tasks-create-hidden-notice')).toBeNull()
  })
})

// The empty line names the status it was read under (NIT from the G2-core gate).
describe('G2-core status switch — the empty line', () => {
  it('g2core|fe|empty: 未完成 / 已完成 / 全部 each name their own empty set', async () => {
    const el = await mountReady()
    expect(shown(el, 'tasks-list-empty')?.textContent?.trim()).toBe('暂无未完成任务')
    statusButton(el, 'done').click()
    await flush()
    expect(shown(el, 'tasks-list-empty')?.textContent?.trim()).toBe('暂无已完成任务')
    statusButton(el, 'all').click()
    await flush()
    expect(shown(el, 'tasks-list-empty')?.textContent?.trim()).toBe('暂无任务')
  })
})

// The status filter together with #6390 (merged from main): an "all" mode row offers its complete
// / reopen on the task detail instead of inline, and the create form carries an optional due date.
// The fake backend below filters by `status` as the server does (`tasks.status`), so each cell
// sees the rows the real list read would return under the switch.
describe('G2-core status switch — with the all-mode row link and the create due date', () => {
  type Row = ReturnType<typeof taskItem>
  let rows: Row[] = []

  function serveRows(): void {
    h.listTasks.mockImplementation(async (_view: string, _page: unknown, status?: 'open' | 'done' | 'all') => {
      const items = rows.filter((row) => status === undefined || status === 'all' || row.status === status)
      return { kind: 'ok', items, total: items.length }
    })
  }

  /** title -> the row's own action: the detail link's text, or the inline button. */
  function rowActions(el: HTMLElement): Record<string, string> {
    const out: Record<string, string> = {}
    for (const link of Array.from(el.querySelectorAll('[data-testid="tasks-list-item-link"]'))) {
      const row = link.parentElement as HTMLElement
      const detail = row.querySelector('[data-testid="tasks-row-detail-action"]')
      out[link.textContent?.trim() ?? ''] = detail
        ? `detail:${detail.textContent?.trim()}`
        : row.querySelector('[data-testid="tasks-complete-button"]')
          ? 'complete'
          : row.querySelector('[data-testid="tasks-reopen-button"]')
            ? 'reopen'
            : 'none'
    }
    return out
  }

  function onBoard(el: HTMLElement): boolean {
    return el.querySelector('[data-testid="tasks-group"]') !== null
  }

  async function setControl(el: HTMLElement, testid: string, value: string): Promise<void> {
    const input = shown(el, testid) as HTMLInputElement
    input.value = value
    input.dispatchEvent(new Event('input'))
    await flush()
  }

  beforeEach(() => {
    rows = [
      taskItem({ id: 'a1', title: 'All Open', status: 'open', completion_mode: 'all' }),
      taskItem({ id: 'a2', title: 'All Done', status: 'done', completion_mode: 'all' }),
      taskItem({ id: 'y1', title: 'Any Open', status: 'open', completion_mode: 'any' }),
      taskItem({ id: 'y2', title: 'Any Done', status: 'done', completion_mode: 'any' }),
    ]
    serveRows()
  })

  const EXPECTED = {
    open: { 'All Open': 'detail:在任务详情中完成', 'Any Open': 'complete' },
    done: { 'All Done': 'detail:在任务详情中重启', 'Any Done': 'reopen' },
    all: {
      'All Open': 'detail:在任务详情中完成',
      'All Done': 'detail:在任务详情中重启',
      'Any Open': 'complete',
      'Any Done': 'reopen',
    },
  } as const

  it.each(['assigned', 'created'])('completed_at | %s describes only valid completions to the title link', async (view) => {
    const when = '2026-12-25T13:05:30.123+08:00'
    rows = [
      taskItem({ id: 'done', status: 'done', completed_at: when }),
      taskItem({ id: 'open', completed_at: when }),
      taskItem({ id: 'old', status: 'done' }),
      ...[null, [when], 'bad', '2026-12-25', '2026-12-25T13:05:30', '2026-02-30T13:05:30Z', '2026-12-25T25:05:30Z']
        .map((completed_at, i) => taskItem({ id: `bad-${i}`, status: 'done', completed_at })),
    ]
    window.localStorage.setItem(KEY, 'all')
    const el = await mountReady()
    if (view === 'created') shown(el, 'tasks-view-switch-created')!.click()
    await flush(12)
    expect(onBoard(el)).toBe(view === 'assigned')
    expect(el.querySelectorAll('[data-testid="tasks-list-item-link"]')).toHaveLength(rows.length)
    const row = el.querySelector<HTMLElement>('[data-task-id="done"]')!
    const time = shown(row, 'tasks-list-item-completed-at')!
    expect(time?.tagName).toBe('TIME')
    expect(time.getAttribute('datetime')).toBe(when)
    expect(time.textContent).toBe(`已完成于 ${formatViewerInstant(when)}`)
    expect(document.getElementById(shown(row, 'tasks-list-item-link')!.getAttribute('aria-describedby')!)).toBe(time)
    expect(time.classList.contains('tasks-view__item-status')).toBe(true)
    for (const { id, status } of rows.slice(1)) {
      const other = el.querySelector<HTMLElement>(`[data-task-id="${id}"]`)!
      expect(shown(other, 'tasks-list-item-completed-at')).toBeNull()
      expect(other.querySelector('.tasks-view__item-status')?.textContent).toBe(status === 'done' ? '已完成' : '进行中')
    }
  })

  it.each(['assigned', 'created'])('viewerCompleted | %s shows waiting only on open rows and keeps their titles accessible', async (view) => {
    rows = [
      ...rows.map((row) => ({ ...row, viewerCompleted: true })),
      taskItem({ id: 'old', title: 'Old' }),
      taskItem({ id: 'invalid', title: 'Invalid', completion_mode: 'any', viewerCompleted: 'true' }),
      taskItem({ id: 'todo', title: 'Todo', viewerCompleted: false }),
    ]
    const el = await mountReady()
    if (view === 'created') shown(el, 'tasks-view-switch-created')!.click()
    await flush(12)
    expect(onBoard(el)).toBe(view === 'assigned')
    expect(pressed(el)).toEqual(['open'])
    const openActions = {
      'All Open': 'none', 'Any Open': 'none', Old: 'detail:在任务详情中完成', Invalid: 'complete', Todo: 'detail:在任务详情中完成',
    }
    expect(rowActions(el)).toEqual(openActions)
    for (const id of ['a1', 'y1', 'old', 'invalid', 'todo']) {
      const row = el.querySelector<HTMLElement>(`[data-task-id="${id}"]`)!
      const status = row.querySelector('.tasks-view__item-status')!
      const title = shown(row, 'tasks-list-item-link')!
      const waiting = id === 'a1' || id === 'y1'
      expect(status.textContent).toBe(waiting ? '我的部分已完成，等待其他人' : '进行中')
      if (waiting) {
        expect(document.getElementById(title.getAttribute('aria-describedby')!)).toBe(status)
        expect(row.textContent).not.toContain('在任务详情中完成')
      }
    }
    statusButton(el, 'all').click()
    await flush(12)
    expect(h.listTasks).toHaveBeenLastCalledWith(view, undefined, 'all')
    expect(rowActions(el)).toEqual({ ...openActions, ...EXPECTED.done })
    for (const id of ['a2', 'y2']) {
      expect(el.querySelector(`[data-task-id="${id}"] .tasks-view__item-status`)?.textContent).toBe('已完成')
    }
  })

  it.each([
    ['u1', { mine: 'reopen', follow: 'none', made: 'complete', old: 'complete' }],
    [null, { mine: 'reopen', follow: 'complete', made: 'complete', old: 'complete' }],
  ])('viewerAssigned | a task only followed offers no complete or reopen (viewer %s)', async (viewer, want) => {
    h.getCurrentUserId.mockResolvedValue(viewer)
    const any = { completion_mode: 'any' as const, created_by: 'u9' }
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [
      taskItem({ id: 'mine', ...any, status: 'done', viewerAssigned: true }),
      taskItem({ id: 'follow', ...any, viewerAssigned: false }),
      taskItem({ id: 'made', ...any, created_by: 'u1', viewerAssigned: false }),
      taskItem({ id: 'old', ...any }),
    ] })
    const el = await mountReady()
    await flush(12)
    const offered = Object.fromEntries([...el.querySelectorAll<HTMLElement>('[data-task-id]')].map((row) => [
      row.dataset.taskId, shown(row, 'tasks-complete-button') ? 'complete' : shown(row, 'tasks-reopen-button') ? 'reopen' : 'none',
    ]))
    expect(offered).toEqual(want)
    expect(el.querySelector('[data-task-id="follow"] [data-testid="tasks-list-item-link"]')).not.toBeNull()
  })

  it.each([true, false])('viewerCompleted | reload decides whether to wait (%s) after inline completion', async (viewerCompleted) => {
    rows = [taskItem({ completion_mode: 'any' })]
    h.completeTask.mockResolvedValue({ kind: 'ok', done: false })
    const el = await mountReady()
    const reload = deferred<{ kind: 'ok'; items: Row[] }>()
    h.listTasks.mockReturnValueOnce(reload.promise)
    shown(el, 'tasks-complete-button')!.click()
    await flush()
    expect(h.completeTask).toHaveBeenCalledWith('t1', { wholeTaskConfirmed: false })
    expect(h.listTasks).toHaveBeenCalledTimes(2)
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    expect(el.textContent).not.toContain('我的部分已完成，等待其他人')
    reload.resolve({ kind: 'ok', items: [taskItem({ viewerCompleted })] })
    await flush(12)
    expect(el.querySelector('.tasks-view__item-status')?.textContent).toBe(viewerCompleted ? '我的部分已完成，等待其他人' : '进行中')
    expect(rowActions(el)).toEqual({ 'Task One': viewerCompleted ? 'none' : 'detail:在任务详情中完成' })
  })

  it('g2core|fe|6390|on the assigned view board, every status shows all-mode rows as a detail link and any-mode rows with their inline action', async () => {
    // The board mounts with the rows and then reads the groups and the placements: two more flushes.
    const el = await mountReady()
    await flush(8)
    expect(onBoard(el)).toBe(true)
    expect(rowActions(el)).toEqual(EXPECTED.open)
    for (const status of ['done', 'all', 'open'] as const) {
      statusButton(el, status).click()
      await flush(12)
      expect(onBoard(el)).toBe(true)
      expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, status)
      expect(rowActions(el)).toEqual(EXPECTED[status])
    }
    expect(h.completeTask).not.toHaveBeenCalled()
    expect(h.reopenTask).not.toHaveBeenCalled()
  })

  it('g2core|fe|6390|on a flat list view, every status shows all-mode rows as a detail link and any-mode rows with their inline action', async () => {
    const el = await mountReady()
    ;(shown(el, 'tasks-view-switch-created') as HTMLButtonElement).click()
    await flush()
    expect(onBoard(el)).toBe(false)
    expect(rowActions(el)).toEqual(EXPECTED.open)
    for (const status of ['done', 'all', 'open'] as const) {
      statusButton(el, status).click()
      await flush()
      expect(onBoard(el)).toBe(false)
      expect(h.listTasks).toHaveBeenLastCalledWith('created', undefined, status)
      expect(rowActions(el)).toEqual(EXPECTED[status])
    }
    expect(h.completeTask).not.toHaveBeenCalled()
    expect(h.reopenTask).not.toHaveBeenCalled()
  })

  it('g2core|fe|6390|an inline complete under 未完成 reloads under 未完成, and the completed row leaves the list', async () => {
    h.completeTask.mockImplementation(async (id: string) => {
      rows = rows.map((row) => (row.id === id ? { ...row, status: 'done' as const } : row))
      return { kind: 'ok', done: true }
    })
    const el = await mountReady()
    ;(Array.from(el.querySelectorAll('[data-testid="tasks-complete-button"]'))[0] as HTMLButtonElement).click()
    await flush()
    expect(h.completeTask).toHaveBeenCalledWith('y1', { wholeTaskConfirmed: false })
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    expect(rowActions(el)).toEqual({ 'All Open': 'detail:在任务详情中完成' })
  })

  // A create while 已完成 is on is sent with its due date, the form is cleared, and the reload
  // stays under 已完成 (the remembered choice is not switched for the viewer), so the new (open)
  // task is not in the list: an inline notice says so, and its action moves the switch to 未完成.
  it('g2core|fe|6390|a create with a due date while 已完成 is on: sent with the due keys, form cleared, reload stays under 已完成, the notice leads to it', async () => {
    h.createTask.mockImplementation(async (body: { title: string; completionMode: 'all' | 'any' }) => {
      rows = [...rows, taskItem({ id: 'n1', title: body.title, status: 'open', completion_mode: body.completionMode })]
      return { kind: 'ok', id: 'n1' }
    })
    const el = await mountReady()
    statusButton(el, 'done').click()
    await flush()

    await setControl(el, 'tasks-create-title', 'Fresh Task')
    await setControl(el, 'tasks-create-due-date', '2031-03-04')
    await setControl(el, 'tasks-create-due-time', '09:30')
    ;(shown(el, 'tasks-create-form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()

    expect(h.createTask).toHaveBeenCalledTimes(1)
    expect(h.createTask.mock.calls[0][0]).toEqual({
      title: 'Fresh Task',
      completionMode: 'all',
      dueDate: '2031-03-04',
      dueTime: '09:30',
      timeZone: 'UTC',
      createKey: expect.stringMatching(CREATE_KEY),
    })
    expect(h.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'done')
    expect(pressed(el)).toEqual(['done'])
    expect((shown(el, 'tasks-create-title') as HTMLInputElement).value).toBe('')
    expect((shown(el, 'tasks-create-due-date') as HTMLInputElement).value).toBe('')
    expect((shown(el, 'tasks-create-due-time') as HTMLInputElement).value).toBe('')
    expect(rowActions(el)).toEqual(EXPECTED.done)
    expect(shown(el, 'tasks-create-hidden-notice')).not.toBeNull()
    expect(window.localStorage.getItem(KEY)).toBe('done')

    ;(shown(el, 'tasks-create-hidden-show-open') as HTMLButtonElement).click()
    await flush()
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    expect(pressed(el)).toEqual(['open'])
    expect(window.localStorage.getItem(KEY)).toBe('open')
    expect(shown(el, 'tasks-create-hidden-notice')).toBeNull()
    expect(rowActions(el)).toEqual({ ...EXPECTED.open, 'Fresh Task': 'detail:在任务详情中完成' })
  })
})

// A create while 已完成 is on makes a task the reloaded list leaves out (a new task is never
// completed). The page says so inline, without a dialog and without switching the remembered
// filter, and always offers the new task's page. In a view that lists the creator's new task
// (分配给我 / 我创建的 / 任一角色) it also offers the 未完成 switch; in 关注中 / 我委派的, which leave the
// new task out under any status, it offers only the task's page and does not put the hiding down
// to the filter alone. Under 未完成 and 全部 nothing is said. The notice goes with the next create
// (whatever its outcome) and with a status or view switch.
describe('G2-core status switch — a new task the filter leaves out', () => {
  type Row = ReturnType<typeof taskItem>
  let rows: Row[] = []
  let nextId = 0
  // Tasks the create form made: the creator is their only assignee and nobody follows them, so the
  // server leaves them out of 关注中 and 我委派的 under any status. The fake list read does the same.
  let created = new Set<string>()

  beforeEach(() => {
    rows = [taskItem({ id: 'd1', title: 'Old Done', status: 'done', completion_mode: 'any' })]
    nextId = 0
    created = new Set()
    h.listTasks.mockImplementation(async (view: string, _page: unknown, status?: 'open' | 'done' | 'all') => {
      const items = rows.filter((row) =>
        (status === undefined || status === 'all' || row.status === status)
        && !((view === 'following' || view === 'delegated') && created.has(row.id)))
      return { kind: 'ok', items, total: items.length }
    })
    h.createTask.mockImplementation(async (body: { title: string; completionMode: 'all' | 'any' }) => {
      nextId += 1
      const id = `n${nextId}`
      created.add(id)
      rows = [...rows, taskItem({ id, title: body.title, status: 'open', completion_mode: body.completionMode })]
      return { kind: 'ok', id }
    })
  })

  async function create(el: HTMLElement, title: string): Promise<void> {
    const input = shown(el, 'tasks-create-title') as HTMLInputElement
    input.value = title
    input.dispatchEvent(new Event('input'))
    await flush()
    ;(shown(el, 'tasks-create-form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
  }

  function titles(el: HTMLElement): string[] {
    return Array.from(el.querySelectorAll('[data-testid="tasks-list-item-link"]')).map((link) => link.textContent?.trim() ?? '')
  }

  function notice(el: HTMLElement): HTMLElement | null {
    return shown(el, 'tasks-create-hidden-notice')
  }

  it('says when the reminder time of the new task had already passed, until the next create', async () => {
    const el = await mountReady()
    const live = shown(el, 'tasks-create-reminder-live')
    expect(live?.getAttribute('role')).toBe('status')
    expect(live?.textContent?.trim()).toBe('')
    h.createTask.mockResolvedValueOnce({ kind: 'ok', id: 'late', reminderMissed: true })
    await create(el, 'Late')
    expect(live?.textContent).toContain('任务已创建，但提醒时间已过，不会发送提醒。')
    expect(live?.querySelector('[to]')?.getAttribute('to')).toBe('/tasks/late')
    await create(el, 'Next')
    expect(live?.textContent?.trim()).toBe('')
    h.createTask.mockResolvedValueOnce({ kind: 'ok', id: 'late', reminderMissed: true })
    await create(el, 'Late again')
    expect(live?.textContent?.trim()).not.toBe('')
    statusButton(el, 'done').click()
    await flush()
    expect(live?.textContent?.trim()).toBe('')
  })

  it('g2core|fe|hidden|under 已完成 a create shows the inline notice with its two ways to the task, and the list stays under 已完成', async () => {
    window.localStorage.setItem(KEY, 'done')
    const el = await mountReady()
    expect(notice(el)).toBeNull()
    // The live region is on the page before anything is said in it (empty, no text), so the
    // notice is a change inside an existing polite region rather than a region that appears.
    const live = shown(el, 'tasks-create-hidden-live')
    expect(live?.getAttribute('role')).toBe('status')
    expect(live?.textContent?.trim()).toBe('')
    await create(el, 'Fresh Task')

    expect(h.createTask).toHaveBeenCalledTimes(1)
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'done')
    expect(pressed(el)).toEqual(['done'])
    expect(titles(el)).toEqual(['Old Done'])
    const box = notice(el)
    expect(box).not.toBeNull()
    // The same region element now carries the notice.
    expect(shown(el, 'tasks-create-hidden-live')).toBe(live)
    expect(box?.closest('[role="status"]')).toBe(live)
    expect(shown(el, 'tasks-create-hidden-text')?.textContent?.trim()).toBe(
      '任务已创建。新任务尚未完成，当前筛选为「已完成」，所以列表中不显示它。',
    )
    expect(shown(el, 'tasks-create-hidden-show-open')?.textContent?.trim()).toBe('查看未完成任务')
    const link = shown(el, 'tasks-create-hidden-open-task')
    expect(link?.textContent?.trim()).toBe('打开新任务')
    expect(link?.getAttribute('to')).toBe('/tasks/n1')
    // Not a list row: the row walkers above do not see the notice's link.
    expect(el.querySelectorAll('[data-testid="tasks-list-item-link"]').length).toBe(1)
  })

  it('g2core|fe|hidden|the notice action switches to 未完成 (remembered), shows the new task and clears the notice', async () => {
    window.localStorage.setItem(KEY, 'done')
    const el = await mountReady()
    await create(el, 'Fresh Task')
    expect(notice(el)).not.toBeNull()

    ;(shown(el, 'tasks-create-hidden-show-open') as HTMLButtonElement).click()
    await flush()
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
    expect(pressed(el)).toEqual(['open'])
    expect(window.localStorage.getItem(KEY)).toBe('open')
    expect(titles(el)).toEqual(['Fresh Task'])
    expect(notice(el)).toBeNull()
    // The pressed button went away with the notice: focus is on the 未完成 switch, not the page body.
    expect(document.activeElement).toBe(statusButton(el, 'open'))
  })

  it('g2core|fe|hidden|the new task id in the link is encoded as a path segment', async () => {
    h.createTask.mockResolvedValueOnce({ kind: 'ok', id: 'a/b c' })
    window.localStorage.setItem(KEY, 'done')
    const el = await mountReady()
    await create(el, 'Odd Id')
    expect(shown(el, 'tasks-create-hidden-open-task')?.getAttribute('to')).toBe('/tasks/a%2Fb%20c')
  })

  it.each(['created', 'any_role'] as const)('g2core|fe|hidden|in the %s view under 已完成 the notice offers the 未完成 switch, which shows the new task', async (view) => {
    window.localStorage.setItem(KEY, 'done')
    const el = await mountReady()
    ;(shown(el, `tasks-view-switch-${view}`) as HTMLButtonElement).click()
    await flush()
    await create(el, 'Fresh Task')
    expect(h.listTasks).toHaveBeenLastCalledWith(view, undefined, 'done')
    expect(shown(el, 'tasks-create-hidden-text')?.textContent?.trim()).toBe(
      '任务已创建。新任务尚未完成，当前筛选为「已完成」，所以列表中不显示它。',
    )
    expect(shown(el, 'tasks-create-hidden-open-task')?.getAttribute('to')).toBe('/tasks/n1')

    ;(shown(el, 'tasks-create-hidden-show-open') as HTMLButtonElement).click()
    await flush()
    expect(h.listTasks).toHaveBeenLastCalledWith(view, undefined, 'open')
    expect(titles(el)).toContain('Fresh Task')
    expect(notice(el)).toBeNull()
  })

  it.each(['following', 'delegated'] as const)('g2core|fe|hidden|in the %s view under 已完成 the notice offers only the new task\'s page, not the 未完成 switch', async (view) => {
    window.localStorage.setItem(KEY, 'done')
    const el = await mountReady()
    ;(shown(el, `tasks-view-switch-${view}`) as HTMLButtonElement).click()
    await flush()
    await create(el, 'Fresh Task')
    expect(h.createTask).toHaveBeenCalledTimes(1)
    expect(h.listTasks).toHaveBeenLastCalledWith(view, undefined, 'done')
    expect(titles(el)).toEqual(['Old Done'])
    expect(notice(el)?.closest('[role="status"]')?.getAttribute('data-testid')).toBe('tasks-create-hidden-live')
    expect(shown(el, 'tasks-create-hidden-text')?.textContent?.trim()).toBe('任务已创建。当前视图和筛选下，列表中不显示它。')
    expect(shown(el, 'tasks-create-hidden-show-open')).toBeNull()
    const link = shown(el, 'tasks-create-hidden-open-task')
    expect(link?.textContent?.trim()).toBe('打开新任务')
    expect(link?.getAttribute('to')).toBe('/tasks/n1')
    expect(pressed(el)).toEqual(['done'])
    expect(window.localStorage.getItem(KEY)).toBe('done')
  })

  it.each(['open', 'all'] as const)('g2core|fe|hidden|under %s a create shows the new task in the list and no notice', async (status) => {
    window.localStorage.setItem(KEY, status)
    const el = await mountReady()
    await create(el, 'Fresh Task')
    expect(h.createTask).toHaveBeenCalledTimes(1)
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, status)
    expect(titles(el)).toContain('Fresh Task')
    expect(notice(el)).toBeNull()
  })

  it.each(['open', 'all'] as const)('g2core|fe|hidden|switching from 已完成 to %s clears the notice', async (status) => {
    window.localStorage.setItem(KEY, 'done')
    const el = await mountReady()
    await create(el, 'Fresh Task')
    expect(notice(el)).not.toBeNull()
    statusButton(el, status).click()
    await flush()
    expect(notice(el)).toBeNull()
    expect(titles(el)).toContain('Fresh Task')
  })

  it('g2core|fe|hidden|switching the view clears the notice (the status stays 已完成)', async () => {
    window.localStorage.setItem(KEY, 'done')
    const el = await mountReady()
    await create(el, 'Fresh Task')
    expect(notice(el)).not.toBeNull()
    ;(shown(el, 'tasks-view-switch-created') as HTMLButtonElement).click()
    await flush()
    expect(h.listTasks).toHaveBeenLastCalledWith('created', undefined, 'done')
    expect(notice(el)).toBeNull()
  })

  it('g2core|fe|hidden|the next create clears the notice: a failed one shows only its error', async () => {
    window.localStorage.setItem(KEY, 'done')
    const el = await mountReady()
    await create(el, 'Fresh Task')
    expect(notice(el)).not.toBeNull()

    h.createTask.mockResolvedValueOnce({ kind: 'error', status: 500 })
    await create(el, 'Second Task')
    expect(h.createTask).toHaveBeenCalledTimes(2)
    expect(notice(el)).toBeNull()
    expect(shown(el, 'tasks-create-error')?.textContent?.trim()).toBe('创建任务失败，请稍后重试')
  })

  it('g2core|fe|hidden|the next create clears the notice: one stopped by the due-date pre-check shows only that message', async () => {
    window.localStorage.setItem(KEY, 'done')
    const el = await mountReady()
    await create(el, 'Fresh Task')
    expect(notice(el)).not.toBeNull()

    h.resolveViewerTimeZone.mockReturnValue('')
    const due = shown(el, 'tasks-create-due-date') as HTMLInputElement
    due.value = '2031-03-04'
    due.dispatchEvent(new Event('input'))
    await create(el, 'Second Task')
    expect(h.createTask).toHaveBeenCalledTimes(1)
    expect(shown(el, 'tasks-create-due-error')).not.toBeNull()
    expect(notice(el)).toBeNull()
  })

  it('g2core|fe|hidden|a second create under 已完成 points the notice at the newest task', async () => {
    window.localStorage.setItem(KEY, 'done')
    const el = await mountReady()
    await create(el, 'First Task')
    expect(shown(el, 'tasks-create-hidden-open-task')?.getAttribute('to')).toBe('/tasks/n1')
    await create(el, 'Second Task')
    expect(h.createTask).toHaveBeenCalledTimes(2)
    expect(shown(el, 'tasks-create-hidden-open-task')?.getAttribute('to')).toBe('/tasks/n2')
    expect(el.querySelectorAll('[data-testid="tasks-create-hidden-notice"]').length).toBe(1)
  })
})

describe('title search on the list page', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  })

  afterEach(() => {
    vi.useRealTimers()
  })

  function box(el: HTMLElement): HTMLInputElement {
    const input = shown(el, 'tasks-search-input') as HTMLInputElement | null
    if (!input) throw new Error('no search input')
    return input
  }

  async function type(el: HTMLElement, text: string): Promise<void> {
    box(el).value = text
    box(el).dispatchEvent(new Event('input'))
    await flush()
  }

  async function elapse(ms: number = TASK_SEARCH_DEBOUNCE_MS): Promise<void> {
    vi.advanceTimersByTime(ms)
    await flush()
  }

  async function search(el: HTMLElement, text: string): Promise<void> {
    await type(el, text)
    await elapse()
  }

  function titles(el: HTMLElement): string[] {
    return Array.from(el.querySelectorAll('[data-testid="tasks-list-item-link"]')).map((link) => link.textContent?.trim() ?? '')
  }

  it('search|fe|the box is named and limited, and an unsearched page reads with three arguments', async () => {
    const el = await mountReady()
    expect(box(el).getAttribute('aria-label')).toBe('按标题搜索任务')
    expect(box(el).getAttribute('maxlength')).toBe(String(TASK_SEARCH_MAX_LENGTH))
    expect(h.listTasks.mock.calls).toEqual([['assigned', undefined, 'open']])
  })

  it('search|fe|debounce: no read until the window closes, then one read carrying the text', async () => {
    const el = await mountReady()
    await type(el, 'alpha')
    expect(h.listTasks).toHaveBeenCalledTimes(1)
    await elapse(TASK_SEARCH_DEBOUNCE_MS - 1)
    expect(h.listTasks).toHaveBeenCalledTimes(1)
    await elapse(1)
    expect(h.listTasks).toHaveBeenCalledTimes(2)
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open', 'alpha')
  })

  it('search|fe|debounce: a burst of typing is one read of the last text', async () => {
    const el = await mountReady()
    await type(el, 'a')
    await elapse(TASK_SEARCH_DEBOUNCE_MS - 1)
    await type(el, 'al')
    await elapse(TASK_SEARCH_DEBOUNCE_MS - 1)
    await type(el, 'alp')
    expect(h.listTasks).toHaveBeenCalledTimes(1)
    await elapse()
    expect(h.listTasks).toHaveBeenCalledTimes(2)
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open', 'alp')
  })

  it('search|fe|an unfinished IME composition is not searched; its end is', async () => {
    const el = await mountReady()
    box(el).dispatchEvent(new Event('compositionstart'))
    await type(el, 'zhong')
    await elapse()
    expect(h.listTasks).toHaveBeenCalledTimes(1)
    box(el).value = '中'
    box(el).dispatchEvent(new Event('compositionend'))
    await flush()
    await elapse()
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open', '中')
    expect(h.listTasks).toHaveBeenCalledTimes(2)
  })

  it('search|fe|the text is trimmed, and a change only in edge blanks reads nothing', async () => {
    const el = await mountReady()
    await search(el, '  alpha ')
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open', 'alpha')
    await search(el, 'alpha   ')
    expect(h.listTasks).toHaveBeenCalledTimes(2)
  })

  it('search|fe|blanks alone on an unsearched page read nothing', async () => {
    const el = await mountReady()
    await search(el, '    ')
    expect(h.listTasks).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['leading U+200B', '\u200Balpha'],
    ['trailing U+200D', 'alpha\u200D'],
    ['leading U+FEFF', '\uFEFFalpha'],
    ['leading U+0085', '\u0085alpha'],
  ])('search|fe|a %s is not part of the term: the read carries the text, and a change only in it reads nothing', async (_label, pasted) => {
    const el = await mountReady()
    await search(el, pasted)
    expect(h.listTasks).toHaveBeenCalledTimes(2)
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open', 'alpha')
    await search(el, 'alpha')
    expect(h.listTasks).toHaveBeenCalledTimes(2)
  })

  it('search|fe|nothing but zero-width marks reads as no search: no read when unsearched, the whole list otherwise', async () => {
    const el = await mountReady()
    await search(el, '\u200B')
    expect(h.listTasks).toHaveBeenCalledTimes(1)
    await search(el, 'alpha')
    expect(h.listTasks).toHaveBeenCalledTimes(2)
    await type(el, '\u200B\uFEFF')
    expect(h.listTasks).toHaveBeenCalledTimes(3)
    expect(h.listTasks.mock.calls.at(-1)).toEqual(['assigned', undefined, 'open'])
  })

  it('search|fe|clearing restores the whole list at once, with the three-argument read', async () => {
    h.listTasks.mockImplementation(async (_view: string, _page: unknown, _status: unknown, q?: string) => ({
      kind: 'ok',
      items: q ? [taskItem({ id: 't1', title: 'Match' })] : [taskItem({ id: 't1', title: 'Match' }), taskItem({ id: 't2', title: 'Other' })],
    }))
    const el = await mountReady()
    await search(el, 'mat')
    await flush(12)
    expect(titles(el)).toEqual(['Match'])
    await type(el, '')
    await flush(12)
    expect(h.listTasks.mock.calls.at(-1)).toEqual(['assigned', undefined, 'open'])
    expect(titles(el)).toEqual(['Match', 'Other'])
    await elapse()
    expect(h.listTasks).toHaveBeenCalledTimes(3)
  })

  it('search|fe|clearing inside the window drops the waiting read', async () => {
    const el = await mountReady()
    await type(el, 'alpha')
    await type(el, '')
    await elapse()
    expect(h.listTasks).toHaveBeenCalledTimes(1)
  })

  it('search|fe|a slow answer for the older text cannot paint over the newer one', async () => {
    const slow = deferred<{ kind: 'ok'; items: ReturnType<typeof taskItem>[] }>()
    const el = await mountReady()
    ;(shown(el, 'tasks-view-switch-created') as HTMLButtonElement).click()
    await flush()
    h.listTasks.mockReset()
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 'n1', title: 'Newer Match' })] })
    await search(el, 'ol')
    await search(el, 'new')
    expect(titles(el)).toEqual(['Newer Match'])
    slow.resolve({ kind: 'ok', items: [taskItem({ id: 'o1', title: 'Older Match' })] })
    await flush()
    expect(titles(el)).toEqual(['Newer Match'])
  })

  it('search|fe|a slow answer for the older text cannot paint over the list restored by clearing', async () => {
    const slow = deferred<{ kind: 'ok'; items: ReturnType<typeof taskItem>[] }>()
    const el = await mountReady()
    ;(shown(el, 'tasks-view-switch-created') as HTMLButtonElement).click()
    await flush()
    h.listTasks.mockReset()
      .mockReturnValueOnce(slow.promise)
      .mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ id: 'w1', title: 'Whole List' })] })
    await search(el, 'ol')
    await type(el, '')
    expect(titles(el)).toEqual(['Whole List'])
    slow.resolve({ kind: 'ok', items: [taskItem({ id: 'o1', title: 'Older Match' })] })
    await flush()
    expect(titles(el)).toEqual(['Whole List'])
  })

  it('search|fe|the text stays across view and status switches, and those reads carry it', async () => {
    const el = await mountReady()
    await search(el, 'alpha')
    ;(shown(el, 'tasks-view-switch-created') as HTMLButtonElement).click()
    await flush()
    expect(h.listTasks).toHaveBeenLastCalledWith('created', undefined, 'open', 'alpha')
    statusButton(el, 'done').click()
    await flush()
    expect(h.listTasks).toHaveBeenLastCalledWith('created', undefined, 'done', 'alpha')
    expect(box(el).value).toBe('alpha')
  })

  it('search|fe|a reload after a row action stays under the text', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem({ id: 't1', completion_mode: 'any' })] })
    h.completeTask.mockResolvedValue({ kind: 'ok' })
    const el = await mountReady()
    ;(shown(el, 'tasks-view-switch-created') as HTMLButtonElement).click()
    await flush()
    await search(el, 'task')
    ;(shown(el, 'tasks-complete-button') as HTMLButtonElement).click()
    await flush()
    expect(h.completeTask).toHaveBeenCalledWith('t1', { wholeTaskConfirmed: false })
    expect(h.listTasks).toHaveBeenLastCalledWith('created', undefined, 'open', 'task')
  })

  it('search|fe|a row action settling after a new query shows no banner and does not reload', async () => {
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [taskItem({ id: 't1', status: 'open', completion_mode: 'any' })] })
    const pendingComplete = deferred<{ kind: 'error'; status: number }>()
    h.completeTask.mockReturnValue(pendingComplete.promise)
    const el = await mountReady()
    ;(shown(el, 'tasks-view-switch-created') as HTMLButtonElement).click()
    await flush()
    ;(shown(el, 'tasks-complete-button') as HTMLButtonElement).click()
    await flush()
    await search(el, 'task')
    const reads = h.listTasks.mock.calls.length
    pendingComplete.resolve({ kind: 'error', status: 500 })
    await flush()
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(h.listTasks).toHaveBeenCalledTimes(reads)
  })

  it('search|fe|an empty answer says no title matches, not that there are no tasks', async () => {
    const el = await mountReady()
    expect(shown(el, 'tasks-list-empty')?.textContent?.trim()).toBe('暂无未完成任务')
    await search(el, 'nothing')
    expect(shown(el, 'tasks-list-empty')?.textContent?.trim()).toBe('当前筛选下没有标题匹配的任务')
    await type(el, '')
    expect(shown(el, 'tasks-list-empty')?.textContent?.trim()).toBe('暂无未完成任务')
  })

  it('search|fe|the no-match text changes inside a live region that stays on the page', async () => {
    const pending = deferred<{ kind: 'ok'; items: never[] }>()
    const el = await mountReady()
    const live = shown(el, 'tasks-list-empty-live')
    expect(live?.getAttribute('role')).toBe('status')
    h.listTasks.mockReturnValueOnce(pending.promise)
    await search(el, 'nothing')
    expect(shown(el, 'tasks-list-loading')).not.toBeNull()
    expect(shown(el, 'tasks-list-empty')).toBeNull()
    expect(shown(el, 'tasks-list-empty-live')).toBe(live)
    expect(live?.textContent?.trim()).toBe('')
    pending.resolve({ kind: 'ok', items: [] })
    await flush()
    expect(shown(el, 'tasks-list-empty-live')).toBe(live)
    expect(shown(el, 'tasks-list-empty')?.closest('[role="status"]')).toBe(live)
    expect(live?.textContent?.trim()).toBe('当前筛选下没有标题匹配的任务')
  })

  it('search|fe|a refused text reads as such; any other failure keeps the generic line', async () => {
    const el = await mountReady()
    h.listTasks.mockResolvedValue({ kind: 'error', status: 422, code: 'INVALID_QUERY' })
    await search(el, 'refused')
    expect(shown(el, 'tasks-list-error')?.textContent?.trim()).toBe('搜索内容无效，请修改后重试')
    expect(shown(el, 'tasks-list-error')?.getAttribute('role')).toBe('alert')
    h.listTasks.mockResolvedValue({ kind: 'error', status: 500 })
    await search(el, 'alpha')
    expect(shown(el, 'tasks-list-error')?.textContent?.trim()).toBe('加载任务失败，请稍后重试')
  })

  it.each(['INVALID_CURSOR', undefined])('search|fe|a 422 about something else (%s) is not blamed on the text', async (code) => {
    const el = await mountReady()
    h.listTasks.mockResolvedValue({ kind: 'error', status: 422, code })
    await search(el, 'alpha')
    expect(shown(el, 'tasks-list-error')?.textContent?.trim()).toBe('加载任务失败，请稍后重试')
  })

  it('search|fe|a 422 answered to an unsearched read keeps the ordinary load-failed message', async () => {
    h.listTasks.mockResolvedValue({ kind: 'error', status: 422 })
    const el = await mountReady()
    expect(h.listTasks.mock.calls).toEqual([['assigned', undefined, 'open']])
    expect(shown(el, 'tasks-list-error')?.textContent?.trim()).toBe('加载任务失败，请稍后重试')
  })

  it('search|fe|the box keeps its element and focus while the rows reload', async () => {
    const el = await mountReady()
    const input = box(el)
    input.focus()
    await search(el, 'alpha')
    expect(box(el)).toBe(input)
    expect(document.activeElement).toBe(input)
  })

  it('search|fe|unmounting inside the window drops the waiting read', async () => {
    const el = await mountReady()
    await type(el, 'alpha')
    app?.unmount()
    host?.remove()
    app = null
    await elapse()
    expect(h.listTasks).toHaveBeenCalledTimes(1)
  })

  describe('a new task the search leaves out', () => {
    async function create(el: HTMLElement, title: string): Promise<void> {
      const input = shown(el, 'tasks-create-title') as HTMLInputElement
      input.value = title
      input.dispatchEvent(new Event('input'))
      await flush()
      ;(shown(el, 'tasks-create-form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await flush()
    }

    beforeEach(() => {
      h.createTask.mockResolvedValue({ kind: 'ok', id: 'n1' })
    })

    it('search|fe|hidden|a title without the text gets the notice with the task\'s page and no status switch', async () => {
      const el = await mountReady()
      await search(el, 'alpha')
      await create(el, 'Beta plan')
      expect(shown(el, 'tasks-create-hidden-text')?.textContent?.trim()).toBe('任务已创建。当前搜索条件下，列表中不显示它。')
      expect(shown(el, 'tasks-create-hidden-show-open')).toBeNull()
      expect(shown(el, 'tasks-create-hidden-open-task')?.getAttribute('to')).toBe('/tasks/n1')
      expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open', 'alpha')
    })

    it.each([
      ['assigned', 'open'],
      ['created', 'all'],
      ['any_role', 'open'],
    ] as const)('search|fe|hidden|in the %s view under %s, where only the search leaves it out, the notice names the search; clearing the search ends it', async (view, status) => {
      window.localStorage.setItem(KEY, status)
      const el = await mountReady()
      ;(shown(el, `tasks-view-switch-${view}`) as HTMLButtonElement).click()
      await flush()
      await search(el, 'alpha')
      await create(el, 'Beta plan')
      expect(shown(el, 'tasks-create-hidden-text')?.textContent?.trim()).toBe('任务已创建。当前搜索条件下，列表中不显示它。')
      expect(shown(el, 'tasks-create-hidden-show-open')).toBeNull()
      await type(el, '')
      expect(shown(el, 'tasks-create-hidden-notice')).toBeNull()
    })

    it.each(['open', 'done'] as const)('search|fe|hidden|in 我委派的 under %s the view\'s copy stands over the search\'s, and clearing the search keeps it', async (status) => {
      window.localStorage.setItem(KEY, status)
      const el = await mountReady()
      ;(shown(el, 'tasks-view-switch-delegated') as HTMLButtonElement).click()
      await flush()
      await search(el, 'alpha')
      await create(el, 'Beta plan')
      expect(shown(el, 'tasks-create-hidden-text')?.textContent?.trim()).toBe('任务已创建。当前视图和筛选下，列表中不显示它。')
      expect(shown(el, 'tasks-create-hidden-show-open')).toBeNull()
      await type(el, '')
      expect(h.listTasks.mock.calls.at(-1)).toEqual(['delegated', undefined, status])
      expect(shown(el, 'tasks-create-hidden-text')?.textContent?.trim()).toBe(status === 'open'
        ? '任务已创建。当前视图下，列表中不显示它。'
        : '任务已创建。当前视图和筛选下，列表中不显示它。')
      expect(shown(el, 'tasks-create-hidden-show-open')).toBeNull()
      expect(shown(el, 'tasks-create-hidden-open-task')?.getAttribute('to')).toBe('/tasks/n1')
    })

    it('search|fe|hidden|under 已完成 a title without the text keeps the status copy and its switch, and clearing the search keeps them', async () => {
      window.localStorage.setItem(KEY, 'done')
      const el = await mountReady()
      await search(el, 'alpha')
      await create(el, 'Beta plan')
      const statusCopy = '任务已创建。新任务尚未完成，当前筛选为「已完成」，所以列表中不显示它。'
      expect(shown(el, 'tasks-create-hidden-text')?.textContent?.trim()).toBe(statusCopy)
      expect(shown(el, 'tasks-create-hidden-show-open')).not.toBeNull()
      await type(el, '')
      expect(h.listTasks.mock.calls.at(-1)).toEqual(['assigned', undefined, 'done'])
      expect(shown(el, 'tasks-create-hidden-text')?.textContent?.trim()).toBe(statusCopy)
      expect(shown(el, 'tasks-create-hidden-show-open')).not.toBeNull()
      expect(shown(el, 'tasks-create-hidden-open-task')?.getAttribute('to')).toBe('/tasks/n1')
    })

    it.each(['new row', 'other row', 'empty', 'failed', 'left during load'] as const)(
      'keyboard Show open keeps the search and focuses the new row or the open switch (%s)', async (result) => {
        window.localStorage.setItem(KEY, 'done')
        const el = await mountReady()
        await search(el, '采购')
        const title = result === 'new row' ? '采购计划' : '发货计划'
        await create(el, title)
        const pending = deferred<{ kind: 'ok'; items: ReturnType<typeof taskItem>[] } | { kind: 'error'; status: number }>()
        h.listTasks.mockReturnValueOnce(pending.promise)
        const showOpen = shown(el, 'tasks-create-hidden-show-open')!
        showOpen.focus()
        showOpen.click()
        await flush()
        expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open', '采购')
        expect(shown(el, 'tasks-list-loading')).not.toBeNull()
        expect(document.activeElement).toBe(document.body)
        if (result === 'left during load') {
          box(el).focus()
          box(el).blur()
        }
        const items = result === 'empty' ? [] : [taskItem({ title: '采购清单' })]
        if (result === 'new row') items.push(taskItem({ id: 'n1', title }))
        pending.resolve(result === 'failed' ? { kind: 'error', status: 500 } : { kind: 'ok', items })
        await flush()
        expect(box(el).value).toBe('采购')
        const expected = result === 'new row' ? el.querySelector('[data-task-id="n1"]')
          : result === 'left during load' ? document.body : statusButton(el, 'open')
        expect(document.activeElement).toBe(expected)
      },
    )

    it('search|fe|hidden|a pasted leading zero-width mark in the box does not make the notice contradict the list', async () => {
      const el = await mountReady()
      await search(el, '\u200Balpha')
      await create(el, 'Alpha plan')
      expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open', 'alpha')
      expect(shown(el, 'tasks-create-hidden-notice')).toBeNull()
    })

    it('search|fe|hidden|a title holding the text, in any case, gets no notice', async () => {
      const el = await mountReady()
      await search(el, 'alpha')
      await create(el, 'The ALPHA plan')
      expect(shown(el, 'tasks-create-hidden-notice')).toBeNull()
    })

    it('search|fe|hidden|under 已完成 a title holding the text keeps the status notice and its switch', async () => {
      window.localStorage.setItem(KEY, 'done')
      const el = await mountReady()
      await search(el, 'alpha')
      await create(el, 'Alpha plan')
      expect(shown(el, 'tasks-create-hidden-text')?.textContent?.trim()).toBe('任务已创建。新任务尚未完成，当前筛选为「已完成」，所以列表中不显示它。')
      expect(shown(el, 'tasks-create-hidden-show-open')).not.toBeNull()
    })

    it('search|fe|hidden|a new query clears the notice', async () => {
      const el = await mountReady()
      await search(el, 'alpha')
      await create(el, 'Beta plan')
      expect(shown(el, 'tasks-create-hidden-notice')).not.toBeNull()
      await search(el, 'beta')
      expect(shown(el, 'tasks-create-hidden-notice')).toBeNull()
    })

    it('search|fe|hidden|the match rule ignores case and composition form', () => {
      expect(titleHoldsTaskSearch('The ALPHA plan', 'alpha')).toBe(true)
      expect(titleHoldsTaskSearch('café menu', 'café')).toBe(true)
      expect(titleHoldsTaskSearch('100% done', '%')).toBe(true)
      expect(titleHoldsTaskSearch('snakeXcase', '_')).toBe(false)
      expect(titleHoldsTaskSearch('\u200BAlpha plan', '\u200Balpha\u0085')).toBe(true)
      expect(taskSearchTerm(' \u200B\uFEFF\u0085 ')).toBe('')
    })
  })
})

describe('due filter and order beside the status switch', () => {
  async function choose(el: HTMLElement, testid: string, value: string): Promise<void> {
    const select = shown(el, testid) as HTMLSelectElement
    select.value = value
    select.dispatchEvent(new Event('change'))
    await flush()
  }

  const valueOf = (el: HTMLElement, testid: string) => (shown(el, testid) as HTMLSelectElement).value
  const optionsOf = (el: HTMLElement, testid: string) =>
    Array.from((shown(el, testid) as HTMLSelectElement).options, (option) => [option.value, option.text])

  beforeEach(() => {
    window.localStorage.clear()
    h.listTasks.mockResolvedValue({ kind: 'ok', items: [], total: 0, nextCursor: null })
  })
  afterEach(() => window.localStorage.clear())

  it('both are labelled selects that start at the default, which sends nothing new', async () => {
    const el = await mountReady()
    expect((shown(el, 'tasks-due-filter') as HTMLSelectElement).labels?.[0]?.textContent).toBe('截止日期')
    expect((shown(el, 'tasks-sort') as HTMLSelectElement).labels?.[0]?.textContent).toBe('排序方式')
    expect(optionsOf(el, 'tasks-due-filter')).toEqual([
      ['any', '不限'], ['overdue', '已逾期'], ['today', '今天截止'], ['tomorrow', '明天截止'], ['week', '本周截止'], ['none', '无截止日期'],
    ])
    expect(optionsOf(el, 'tasks-sort')).toEqual([
      ['default', '默认'], ['updated_desc', '最近更新'], ['created_desc', '最近创建'], ['due_asc', '截止最早'],
    ])
    expect([valueOf(el, 'tasks-due-filter'), valueOf(el, 'tasks-sort')]).toEqual(['any', 'default'])
    expect(h.listTasks.mock.calls).toEqual([['assigned', undefined, 'open']])
    expect(h.resolveViewerTimeZone).not.toHaveBeenCalled()
    const refresh = shown(el, 'tasks-list-refresh') as HTMLButtonElement
    expect(refresh.disabled).toBe(false)
    refresh.click()
    await flush()
    expect(h.listTasks.mock.calls.slice(1)).toEqual([['assigned', undefined, 'open']])
  })

  it('each choice is one read from page one, and going back to the default is the plain read', async () => {
    const el = await mountReady()
    await choose(el, 'tasks-due-filter', 'week')
    await choose(el, 'tasks-sort', 'due_asc')
    await choose(el, 'tasks-due-filter', 'any')
    await choose(el, 'tasks-sort', 'default')
    expect(h.listTasks.mock.calls).toEqual([
      ['assigned', undefined, 'open'],
      ['assigned', undefined, 'open', '', { due: 'week', sort: null }],
      ['assigned', undefined, 'open', '', { due: 'week', sort: 'due_asc' }],
      ['assigned', undefined, 'open', '', { due: 'any', sort: 'due_asc' }],
      ['assigned', undefined, 'open'],
    ])
  })

  it('both stay across views and statuses, and a fresh page starts at the default', async () => {
    const el = await mountReady()
    await choose(el, 'tasks-due-filter', 'today')
    await choose(el, 'tasks-sort', 'created_desc')
    ;(shown(el, 'tasks-view-switch-created') as HTMLButtonElement).click()
    await flush()
    ;(shown(el, 'tasks-status-switch-all') as HTMLButtonElement).click()
    await flush()
    expect(h.listTasks).toHaveBeenLastCalledWith('created', undefined, 'all', '', { due: 'today', sort: 'created_desc' })
    app?.unmount()
    host?.remove()
    h.listTasks.mockClear()
    const fresh = await mountReady()
    expect([valueOf(fresh, 'tasks-due-filter'), valueOf(fresh, 'tasks-sort')]).toEqual(['any', 'default'])
    expect(h.listTasks.mock.calls).toEqual([['assigned', undefined, 'all']])
  })

  it('已完成 does not offer 已逾期, and switching to it drops a chosen 已逾期 in one read', async () => {
    const el = await mountReady()
    await choose(el, 'tasks-due-filter', 'overdue')
    expect(shown(el, 'tasks-due-filter-note')?.textContent).toBe('「已逾期」以本次查询的时间为准。')
    h.listTasks.mockClear()
    ;(shown(el, 'tasks-status-switch-done') as HTMLButtonElement).click()
    await flush()
    expect(h.listTasks.mock.calls).toEqual([['assigned', undefined, 'done']])
    expect(valueOf(el, 'tasks-due-filter')).toBe('any')
    expect(optionsOf(el, 'tasks-due-filter').map(([value]) => value)).toEqual(['any', 'today', 'tomorrow', 'week', 'done_week', 'none'])
    expect(shown(el, 'tasks-due-filter-note')).toBeNull()
    await choose(el, 'tasks-due-filter', 'week')
    ;(shown(el, 'tasks-status-switch-open') as HTMLButtonElement).click()
    await flush()
    expect(valueOf(el, 'tasks-due-filter')).toBe('week')
    expect(optionsOf(el, 'tasks-due-filter').map(([value]) => value)).toContain('overdue')
  })

  it('done_week | keeps all or done and resets once on open', async () => {
    const el = await mountReady()
    const select = shown(el, 'tasks-due-filter') as HTMLSelectElement
    statusButton(el, 'all').click()
    await flush()
    expect(optionsOf(el, 'tasks-due-filter')).toContainEqual(['done_week', '本周完成'])
    expect(select.labels?.[0]?.textContent).toBe('截止或完成日期')
    h.listTasks.mockClear()
    await choose(el, 'tasks-due-filter', 'done_week')
    expect(pressed(el)).toEqual(['all'])
    expect(window.localStorage.getItem(KEY)).toBe('all')
    const note = shown(el, 'tasks-due-filter-note')!
    expect(note.textContent).toBe('按实际完成时间筛选，本周从周一算起。')
    expect(document.getElementById(select.getAttribute('aria-describedby')!)).toBe(note)
    statusButton(el, 'done').click()
    await flush()
    expect(valueOf(el, 'tasks-due-filter')).toBe('done_week')
    expect(select.labels?.[0]?.textContent).toBe('截止或完成日期')
    statusButton(el, 'open').click()
    await flush()
    expect(h.listTasks.mock.calls).toEqual([
      ['assigned', undefined, 'all', '', { due: 'done_week', sort: null }],
      ['assigned', undefined, 'done', '', { due: 'done_week', sort: null }],
      ['assigned', undefined, 'open'],
    ])
    expect(valueOf(el, 'tasks-due-filter')).toBe('any')
    expect(optionsOf(el, 'tasks-due-filter').map(([value]) => value)).not.toContain('done_week')
    expect(select.labels?.[0]?.textContent).toBe('截止日期')
    expect(shown(el, 'tasks-due-filter-note')).toBeNull()
    expect(select.hasAttribute('aria-describedby')).toBe(false)
  })

  it('done_week | narrow date controls and status can wrap', async () => {
    const source = (await import('../src/views/tasks/TasksView.vue?raw')).default
    expect(source).toMatch(/@media \(max-width: 720px\)[^@]*\n\s*\.tasks-view__list-choice[^{]*\{[^}]*flex-wrap:\s*wrap;/)
    expect(source).toMatch(/\.tasks-view__list-choice select\s*\{[^}]*min-width:\s*0;[^}]*max-width:\s*100%;/)
    expect(source).toMatch(/\.tasks-view__item-status\s*\{[^}]*max-width:\s*100%;[^}]*overflow-wrap:\s*anywhere;/)
  })

  it('done_week | search, view, more and refresh keep the query', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      window.localStorage.setItem(KEY, 'done')
      const el = await mountReady()
      await choose(el, 'tasks-due-filter', 'done_week')
      await choose(el, 'tasks-sort', 'created_desc')
      h.listTasks.mockClear()
      const input = shown(el, 'tasks-search-input') as HTMLInputElement
      input.value = 'report'
      input.dispatchEvent(new Event('input'))
      await flush()
      vi.advanceTimersByTime(TASK_SEARCH_DEBOUNCE_MS)
      await flush()
      const page = (id: string, nextCursor: string | null) =>
        ({ kind: 'ok', items: [taskItem({ id, status: 'done' })], total: 2, nextCursor })
      h.listTasks.mockResolvedValueOnce(page('a', 'first')).mockResolvedValueOnce(page('b', null))
        .mockResolvedValueOnce(page('a', 'fresh')).mockResolvedValueOnce(page('c', null))
      shown(el, 'tasks-view-switch-created')!.click()
      await flush()
      shown(el, 'tasks-list-load-more')!.click()
      await flush()
      const ids = () => Array.from(el.querySelectorAll('[data-task-id]'), (row) => row.getAttribute('data-task-id'))
      expect(ids()).toEqual(['a', 'b'])
      shown(el, 'tasks-list-refresh')!.click()
      await flush()
      const query = { due: 'done_week', sort: 'created_desc' }
      expect(h.listTasks.mock.calls).toEqual([
        ['assigned', undefined, 'done', 'report', query],
        ['created', undefined, 'done', 'report', query],
        ['created', { cursor: 'first' }, 'done', 'report', query],
        ['created', undefined, 'done', 'report', query],
        ['created', { cursor: 'fresh' }, 'done', 'report', query],
      ])
      expect(ids()).toEqual(['a', 'c'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('done_week | grouping keeps earlier, later and undated tasks', async () => {
    window.localStorage.setItem(KEY, 'done')
    const el = await mountReady()
    await choose(el, 'tasks-group-by', 'due')
    const completed_at = '2026-12-25T13:00:00.000Z'
    const items = [
      taskItem({ id: 'none', status: 'done', completed_at }),
      taskItem({ id: 'earlier', status: 'done', completed_at, due_at: '2001-01-01T12:00:00Z' }),
      taskItem({ id: 'later', status: 'done', completed_at, due_at: '2099-01-01T12:00:00Z' }),
    ]
    h.listTasks.mockResolvedValue({ kind: 'ok', items, total: items.length, nextCursor: null })
    await choose(el, 'tasks-due-filter', 'done_week')
    expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'done', '', { due: 'done_week', sort: null })
    const groups = el.querySelectorAll<HTMLElement>('[data-testid="tasks-list-group"]')
    expect(Array.from(groups, (group) => [group.dataset.group, group.nextElementSibling?.getAttribute('data-task-id')]))
      .toEqual([['later', 'later'], ['earlier', 'earlier'], ['none', 'none']])
    expect(el.querySelectorAll('[data-testid="tasks-list-item"]')).toHaveLength(3)
    expect(el.querySelectorAll('[data-testid="tasks-list-item-completed-at"]')).toHaveLength(3)
  })

  it('an empty answer names the filters, and offers a refresh that keeps them', async () => {
    const el = await mountReady()
    await choose(el, 'tasks-due-filter', 'overdue')
    expect(shown(el, 'tasks-list-empty')?.textContent?.trim()).toBe('没有符合当前筛选的任务')
    ;(shown(el, 'tasks-list-refresh') as HTMLButtonElement).click()
    await flush()
    expect(h.listTasks.mock.calls.slice(1)).toEqual([
      ['assigned', undefined, 'open', '', { due: 'overdue', sort: null }],
      ['assigned', undefined, 'open', '', { due: 'overdue', sort: null }],
    ])
  })

  it('says by what an order by due date goes', async () => {
    const el = await mountReady()
    expect(shown(el, 'tasks-sort-note')).toBeNull()
    await choose(el, 'tasks-sort', 'due_asc')
    expect(shown(el, 'tasks-sort-note')?.textContent).toBe('按截止时刻排序，全天任务算到当天结束。')
  })

  describe('when the day of the viewer changes', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
      vi.setSystemTime(new Date(2026, 11, 23, 23, 59, 45))
    })
    afterEach(() => vi.useRealTimers())

    const reads = () => h.listTasks.mock.calls.length
    async function wait(ms: number): Promise<void> {
      vi.advanceTimersByTime(ms)
      await flush()
    }

    it('reads the relative filter again, one read at a time and once a day', async () => {
      const el = await mountReady()
      // Isolate the day check from the personal list's 30-second refresh.
      shown(el, 'tasks-view-switch-created')!.click()
      await flush()
      await choose(el, 'tasks-due-filter', 'today')
      const before = reads()
      let finish!: (value: unknown) => void
      h.listTasks.mockReturnValueOnce(new Promise((resolve) => { finish = resolve }))
      await wait(60_000)
      expect(reads()).toBe(before + 1)
      // Still being read: the next check does not start a second one.
      await wait(60_000)
      expect(reads()).toBe(before + 1)
      finish({ kind: 'ok', items: [], total: 0, nextCursor: null })
      await flush()
      await wait(120_000)
      expect(reads()).toBe(before + 1)
    })

    it('done_week | rereads once from Sunday to Monday', async () => {
      vi.setSystemTime(new Date(2026, 11, 27, 23, 59, 45))
      window.localStorage.setItem(KEY, 'all')
      const el = await mountReady()
      // Personal groups also refresh every 30 seconds.
      shown(el, 'tasks-view-switch-created')!.click()
      await flush()
      h.listTasks.mockResolvedValueOnce({ kind: 'ok', items: [taskItem({ status: 'done' })], total: 1, nextCursor: null })
      await choose(el, 'tasks-due-filter', 'done_week')
      expect(shown(el, 'tasks-list-item-link')).not.toBeNull()
      h.listTasks.mockClear()
      await wait(60_000)
      expect(shown(el, 'tasks-list-item-link')).toBeNull()
      await wait(60_000)
      expect(h.listTasks.mock.calls).toEqual([['created', undefined, 'all', '', { due: 'done_week', sort: null }]])
    })

    it('leaves a filter that does not depend on the day alone', async () => {
      const el = await mountReady()
      shown(el, 'tasks-view-switch-created')!.click()
      await flush()
      await choose(el, 'tasks-due-filter', 'none')
      const before = reads()
      await wait(180_000)
      expect(reads()).toBe(before)
    })

    it.each(['today', 'none'])('refreshes the empty personal %s filter just once per interval across midnight', async (due) => {
      const el = await mountReady()
      await choose(el, 'tasks-due-filter', due)
      h.listTasks.mockClear()
      expect(vi.getTimerCount()).toBe(1)
      await wait(30_000)
      expect(reads()).toBe(1)
      await wait(30_000)
      expect(reads()).toBe(2)
      expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open', '', { due, sort: null })
    })
  })

  it('keeps the create key across due, order and status changes', async () => {
    const el = await mountReady()
    h.createTask.mockResolvedValue({ kind: 'error', status: 0 })
    const input = shown(el, 'tasks-create-title') as HTMLInputElement
    input.value = 'Same draft'
    input.dispatchEvent(new Event('input'))
    await flush()
    const submit = async () => {
      ;(shown(el, 'tasks-create-form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await flush()
    }
    await submit()
    await choose(el, 'tasks-due-filter', 'today')
    await submit()
    await choose(el, 'tasks-sort', 'created_desc')
    await submit()
    ;(shown(el, 'tasks-status-switch-all') as HTMLButtonElement).click()
    await flush()
    await submit()
    const keys = h.createTask.mock.calls.map(([body]) => body.createKey)
    expect(keys).toHaveLength(4)
    expect(keys[0]).toMatch(CREATE_KEY)
    expect([keys[1], keys[2]]).toEqual([keys[0], keys[0]])
    expect(keys[3]).toBe(keys[0])
  })

  it('keeps the create key on token refresh but changes it on an organization switch', async () => {
    const setSession = (tenantId: string, revision: number) => {
      const payload = btoa(JSON.stringify({ sub: 'same-reader', tenantId, revision }))
      localStorage.setItem('auth_token', `h.${payload}.s`)
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
    }
    setSession('org-a', 1)
    h.createTask.mockResolvedValue({ kind: 'error', status: 0 })
    const el = await mountReady()
    for (const [org, revision] of [['org-a', 1], ['org-a', 2], ['org-b', 3]] as const) {
      setSession(org, revision)
      await flush()
      const input = shown(el, 'tasks-create-title') as HTMLInputElement
      input.value = 'Same draft'
      input.dispatchEvent(new Event('input'))
      await flush()
      ;(shown(el, 'tasks-create-form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await flush()
    }
    const keys = h.createTask.mock.calls.map(([body]) => body.createKey)
    expect(keys).toHaveLength(3)
    expect(keys[0]).toMatch(CREATE_KEY)
    expect(keys[1]).toBe(keys[0])
    expect(keys[2]).toMatch(CREATE_KEY)
    expect(keys[2]).not.toBe(keys[0])
  })

  describe('a new task the due filter leaves out', () => {
    async function create(el: HTMLElement): Promise<void> {
      const input = shown(el, 'tasks-create-title') as HTMLInputElement
      input.value = 'New one'
      input.dispatchEvent(new Event('input'))
      await flush()
      ;(shown(el, 'tasks-create-form') as HTMLFormElement).dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await flush()
    }
    const copy = (el: HTMLElement) => shown(el, 'tasks-create-hidden-text')?.textContent?.trim()

    beforeEach(() => {
      h.createTask.mockResolvedValue({ kind: 'ok', id: 'n1' })
    })

    it('done_week | creation explains the filter and links to the task', async () => {
      window.localStorage.setItem(KEY, 'all')
      const el = await mountReady()
      await choose(el, 'tasks-due-filter', 'done_week')
      await create(el)
      expect(copy(el)).toBe('任务已创建。新任务尚未完成，当前筛选为「本周完成」，所以列表中不显示它。')
      expect(shown(el, 'tasks-create-hidden-open-task')?.getAttribute('to')).toBe('/tasks/n1')
      expect(shown(el, 'tasks-create-hidden-show-open')).toBeNull()
      expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'all', '', { due: 'done_week', sort: null })
      statusButton(el, 'done').click()
      await flush()
      await create(el)
      expect(copy(el)).toBe('任务已创建。新任务尚未完成，当前筛选为「已完成」，所以列表中不显示它。')
      shown(el, 'tasks-create-hidden-show-open')!.click()
      await flush()
      expect(h.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open')
      expect(shown(el, 'tasks-create-hidden-notice')).toBeNull()
    })

    it('is announced with a link to it until the filter changes', async () => {
      const el = await mountReady()
      await choose(el, 'tasks-due-filter', 'today')
      await create(el)
      expect(copy(el)).toBe('任务已创建。当前截止日期筛选下，列表中不显示它。')
      expect(shown(el, 'tasks-create-hidden-show-open')).toBeNull()
      expect(shown(el, 'tasks-create-hidden-open-task')?.getAttribute('to')).toBe('/tasks/n1')
      await choose(el, 'tasks-due-filter', 'none')
      expect(shown(el, 'tasks-create-hidden-notice')).toBeNull()
    })

    it('is no longer announced once the list shows it', async () => {
      const el = await mountReady()
      await choose(el, 'tasks-due-filter', 'overdue')
      await create(el)
      expect(copy(el)).toBe('任务已创建。当前截止日期筛选下，列表中不显示它。')
      const item = { id: 'n1', title: 'New one', status: 'open', completion_mode: 'all', created_by: 'u1', due_at: null }
      h.listTasks.mockResolvedValue({ kind: 'ok', items: [item], total: 1, nextCursor: null })
      ;(shown(el, 'tasks-list-refresh') as HTMLButtonElement).click()
      await flush()
      expect(shown(el, 'tasks-create-hidden-notice')).toBeNull()
    })

    it('is not announced when the filter includes it, or when only the order was chosen', async () => {
      const el = await mountReady()
      await choose(el, 'tasks-due-filter', 'none')
      await create(el)
      expect(shown(el, 'tasks-create-hidden-notice')).toBeNull()
      await choose(el, 'tasks-due-filter', 'any')
      await choose(el, 'tasks-sort', 'due_asc')
      await create(el)
      expect(shown(el, 'tasks-create-hidden-notice')).toBeNull()
    })

    it('keeps the status copy under 已完成 and the view copy in 关注中', async () => {
      const el = await mountReady()
      ;(shown(el, 'tasks-status-switch-done') as HTMLButtonElement).click()
      await flush()
      await choose(el, 'tasks-due-filter', 'today')
      await create(el)
      expect(copy(el)).toBe('任务已创建。新任务尚未完成，当前筛选为「已完成」，所以列表中不显示它。')
      ;(shown(el, 'tasks-status-switch-open') as HTMLButtonElement).click()
      await flush()
      ;(shown(el, 'tasks-view-switch-following') as HTMLButtonElement).click()
      await flush()
      await create(el)
      expect(copy(el)).toBe('任务已创建。当前视图和筛选下，列表中不显示它。')
    })

    it('goes by the same day and overdue rules as the to-do page', () => {
      // A Wednesday, in the zone the tests run in.
      const now = new Date(2026, 11, 23, 15)
      const hides = (due: Parameters<typeof dueFilterHidesNewTask>[0], dueDate?: string, dueTime?: string) =>
        dueFilterHidesNewTask(due, { ...(dueDate ? { dueDate } : {}), ...(dueTime ? { dueTime } : {}) }, now)
      expect(hides('any')).toBe(false)
      expect([hides('done_week'), hides('done_week', '2026-12-23'), hides('done_week', '2026-12-23', '15:00')]).toEqual([true, true, true])
      expect([hides('none'), hides('none', '2026-12-23')]).toEqual([false, true])
      for (const due of ['overdue', 'today', 'tomorrow', 'week'] as const) expect(hides(due), due).toBe(true)
      expect([hides('today', '2026-12-23'), hides('today', '2026-12-23', '09:00'), hides('today', '2026-12-24')]).toEqual([false, false, true])
      expect([hides('tomorrow', '2026-12-24', '23:59'), hides('tomorrow', '2026-12-23')]).toEqual([false, true])
      expect(['2026-12-20', '2026-12-21', '2026-12-27', '2026-12-28'].map((day) => hides('week', day))).toEqual([true, false, false, true])
      expect([hides('overdue', '2026-12-22'), hides('overdue', '2026-12-23')]).toEqual([false, true])
      expect([hides('overdue', '2026-12-23', '14:59'), hides('overdue', '2026-12-23', '15:00')]).toEqual([false, true])
    })
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'

const CREATE_KEY = /^[0-9a-f-]{36}$/

const mocks = vi.hoisted(() => ({
  loadTasksContext: vi.fn(),
  listTasks: vi.fn(),
  getTask: vi.fn(),
  listComments: vi.fn(),
  listAllTaskLists: vi.fn(),
  getCurrentUserId: vi.fn(),
  createTask: vi.fn(),
  addAssignee: vi.fn(),
  searchPeople: vi.fn(),
  notifyTasksChanged: vi.fn(),
  identity: 'viewer-a',
}))

vi.mock('../src/tasks/tasksContext', () => ({ loadTasksContext: mocks.loadTasksContext }))
vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ getCurrentUserId: mocks.getCurrentUserId }),
}))
vi.mock('../src/tasks/recordTaskDispatchIdentity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/tasks/recordTaskDispatchIdentity')>()),
  readDispatchIdentity: () => mocks.identity,
}))
vi.mock('../src/tasks/tasksApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/tasks/tasksApi')>()),
  listTasks: mocks.listTasks,
  getTask: mocks.getTask,
  getTaskPeople: vi.fn(),
  listComments: mocks.listComments,
  listAllTaskLists: mocks.listAllTaskLists,
  createTask: mocks.createTask,
  addAssignee: mocks.addAssignee,
  searchPeople: mocks.searchPeople,
}))
vi.mock('../src/tasks/tasksBadgeBus', () => ({ notifyTasksChanged: mocks.notifyTasksChanged }))
vi.mock('../src/tasks/taskActivityApi', () => ({
  listTaskActivity: async () => ({ kind: 'ok', items: [], nextCursor: null }),
}))
vi.mock('../src/views/tasks/TaskListsSidebar.vue', () => ({ default: { render: () => null } }))
vi.mock('../src/views/tasks/TaskPersonalGroups.vue', () => ({ default: { render: () => null } }))
vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({ isZh, locale: ref('zh-CN'), setLocale: vi.fn() }),
}))

import { TASKS_EN, TASKS_ZH } from '../src/tasks/labels'
import { TASK_SEARCH_DEBOUNCE_MS } from '../src/tasks/tasksSearch'
import { viewListsNewTask } from '../src/tasks/tasksStatusFilter'
import TasksView from '../src/views/tasks/TasksView.vue'

const isZh = ref(true)
let app: App | null = null
let host: HTMLElement | null = null
let router: Router

const people = [
  { id: 'creator', name: '林青', detail: '', canUseTasks: true },
  { id: 'person-a', name: '张三', detail: '', canUseTasks: true },
  { id: 'person-b', name: '李四', detail: '', canUseTasks: true },
  { id: 'person-blocked', name: '王五', detail: '', canUseTasks: false },
]

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 8; i += 1) {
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

async function type(id: string, value: string): Promise<void> {
  const input = control<HTMLInputElement>(id)
  input.value = value
  input.dispatchEvent(new Event('input', { bubbles: true }))
  await flush()
}

async function openPicker(): Promise<void> {
  control<HTMLButtonElement>('tasks-create-pick-assignees').click()
  await flush()
  await type('task-people-picker-search', '人')
  await vi.advanceTimersByTimeAsync(300)
  await flush()
}

function personCheck(id: string): HTMLInputElement {
  const input = host!.querySelector<HTMLInputElement>(`[data-testid="task-people-picker-row"][data-person-id="${id}"] input`)
  expect(input).not.toBeNull()
  return input!
}

async function pick(...ids: string[]): Promise<void> {
  await openPicker()
  for (const id of ids) personCheck(id).click()
  await flush()
  control<HTMLButtonElement>('task-people-picker-confirm').click()
  await flush()
}

async function toggleSelf(): Promise<void> {
  control<HTMLInputElement>('tasks-create-assign-self').click()
  await flush()
}

async function submit(): Promise<void> {
  await type('tasks-create-title', 'Review drawings')
  control<HTMLFormElement>('tasks-create-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
  await flush()
}

beforeEach(() => {
  vi.useFakeTimers()
  vi.resetAllMocks()
  window.localStorage.clear()
  isZh.value = true
  mocks.identity = 'viewer-a'
  mocks.loadTasksContext.mockResolvedValue({ state: 'ready', orgId: 'org-a' })
  mocks.listTasks.mockResolvedValue({ kind: 'ok', items: [], total: 0 })
  mocks.getTask.mockResolvedValue({ kind: 'not_found' })
  mocks.listComments.mockResolvedValue({ kind: 'ok', items: [], total: 0 })
  mocks.listAllTaskLists.mockResolvedValue({ kind: 'ok', items: [], total: 0 })
  mocks.getCurrentUserId.mockResolvedValue('creator')
  mocks.createTask.mockResolvedValue({ kind: 'ok', id: 'new-task' })
  mocks.searchPeople.mockResolvedValue({ kind: 'ok', items: people, hasMore: false, requiresQuery: false })
})

afterEach(() => {
  app?.unmount()
  host?.remove()
  app = null
  host = null
  vi.useRealTimers()
  window.localStorage.clear()
})

describe('phone task controls', () => {
  const filters = 'tasks-filters-toggle'
  const options = 'tasks-create-options-toggle'

  beforeEach(() => {
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }))
  })
  afterEach(() => { vi.unstubAllGlobals() })

  async function click(id: string) {
    control(id).click()
    await flush()
  }

  async function select(id: string, value: string) {
    const field = control<HTMLSelectElement>(id)
    field.value = value
    field.dispatchEvent(new Event('change'))
    await flush()
  }

  it('counts only applied filters and restores them on return', async () => {
    await mount()
    await click('tasks-view-switch-created')
    await click('tasks-status-switch-all')
    await click(filters)
    expect(control(filters).textContent).toBe('筛选')
    await select('tasks-due-filter', 'overdue')
    await select('tasks-sort', 'due_asc')
    await type('tasks-search-input', ' 图纸 ')
    await click(filters)
    expect(control(filters).textContent).toBe('筛选 (2)')
    await vi.advanceTimersByTimeAsync(TASK_SEARCH_DEBOUNCE_MS)
    expect(control(filters).textContent).toBe('筛选 (3)')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('created', undefined, 'all', '图纸', { due: 'overdue', sort: 'due_asc' })
    await router.push('/tasks?view=created')
    await flush()
    expect(control(filters).textContent).toBe('筛选 (3)')
    await click(filters)
    await select('tasks-group-by', 'due')
    expect(control<HTMLSelectElement>('tasks-sort').value).toBe('default')
    expect(control(filters).textContent).toBe('筛选 (3)')
    await click('tasks-status-switch-done')
    await router.push('/tasks/t1')
    await router.push('/tasks')
    await flush()
    expect(control(filters).getAttribute('aria-expanded')).toBe('false')
    expect(control(filters).textContent).toBe('筛选 (2)')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('created', undefined, 'done', '图纸')
    expect(control<HTMLInputElement>('tasks-search-input').value).toBe(' 图纸 ')
    expect(control<HTMLSelectElement>('tasks-group-by').value).toBe('due')
  })

  it('resets disclosure state on account switch without resetting the existing due filter', async () => {
    await mount()
    await click('tasks-lists-toggle')
    await click(filters)
    await select('tasks-due-filter', 'today')
    await type('tasks-search-input', '图纸')
    await vi.advanceTimersByTimeAsync(TASK_SEARCH_DEBOUNCE_MS)
    await click(options)
    await toggleSelf()
    mocks.identity = 'viewer-b'
    window.dispatchEvent(new Event('storage'))
    await flush()
    for (const id of ['tasks-lists-toggle', filters, options]) expect(control(id).getAttribute('aria-expanded')).toBe('false')
    expect(control(filters).textContent).toBe('筛选 (1)')
    expect(mocks.listTasks).toHaveBeenLastCalledWith('assigned', undefined, 'open', '', { due: 'today', sort: null })
    expect(control(options).textContent).toBe('更多选项')
  })

  it('marks non-default options in both languages and submits the folded draft', async () => {
    await mount()
    await click(options)
    await toggleSelf()
    await click(options)
    expect(control(options).textContent).toContain('已设置')
    await click(options)
    await toggleSelf()
    await pick('person-a')
    await click(options)
    expect(control(options).textContent).toContain('已设置')
    await click(options)
    await type('tasks-create-due-date', '2031-03-04')
    await type('tasks-create-due-time', '09:30')
    await select('tasks-create-completion-mode', 'any')
    await click(options)
    await submit()
    expect(mocks.createTask.mock.calls[0][0]).toMatchObject({
      completionMode: 'any', assignees: ['creator', 'person-a'], dueDate: '2031-03-04', dueTime: '09:30',
    })
    expect(control(options).textContent).toContain('已设置')
    isZh.value = false
    await flush()
    expect(control(options).textContent).toBe('More options (set)')
    expect(control(filters).textContent).toBe('Filters')
    await click(options)
    await select('tasks-create-completion-mode', 'all')
    await click(options)
    expect(control(options).textContent).toBe('More options')
  })

  it.each(['date', 'time'])('opens the invalid %s draft on a real submit click without writing', async (field) => {
    await mount()
    await type('tasks-create-title', '图纸')
    await click(options)
    if (field === 'time') await type('tasks-create-due-date', '2031-03-04')
    const id = `tasks-create-due-${field}`
    const draft = field === 'date' ? '2031-02-30' : '09:'
    await type(id, draft)
    await click(options)
    expect(control(options).textContent).toContain('已设置')
    await click('tasks-create-submit')
    expect(mocks.createTask).not.toHaveBeenCalled()
    expect(control(options).getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(control(id))
    expect(control<HTMLInputElement>(id).value).toBe(draft)
  })

  it.each([
    ['INVALID_DATE', 'due-date'],
    ['INACTIVE_ORG_MEMBER', 'pick-assignees'],
    ['ASSIGNEE_TASK_ACCESS_REQUIRED', 'pick-assignees'],
    ['INVALID_MODE', 'completion-mode'],
  ])('reveals and focuses the field rejected with %s', async (code, field) => {
    mocks.createTask.mockResolvedValueOnce({ kind: 'validation', code })
    await mount()
    await click(options)
    await type('tasks-create-due-date', '2031-03-04')
    await click(options)
    expect(control(options).textContent).toContain('已设置')
    await submit()
    expect(control(options).getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(control(`tasks-create-${field}`))
  })

  it('keeps unrelated failures folded and uses an enabled field when the picker is unavailable', async () => {
    mocks.getCurrentUserId.mockResolvedValue(null)
    mocks.createTask.mockResolvedValueOnce({ kind: 'invalid_title' })
      .mockResolvedValueOnce({ kind: 'validation', code: 'INVALID_ASSIGNEES' })
    await mount()
    await submit()
    expect(control(options).getAttribute('aria-expanded')).toBe('false')
    await submit()
    expect(control(options).getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(control('tasks-create-assign-self'))
  })
})

describe('Choosing assignees when creating a task', () => {
  it('starts with Me checked and keeps the default create request until people are added', async () => {
    await mount()
    expect(control<HTMLInputElement>('tasks-create-assign-self').checked).toBe(true)
    expect(mocks.searchPeople).not.toHaveBeenCalled()
    await submit()
    expect(mocks.createTask).toHaveBeenCalledTimes(1)
    expect(mocks.createTask).toHaveBeenCalledWith({ title: 'Review drawings', completionMode: 'all', createKey: expect.stringMatching(CREATE_KEY) })
  })

  it('can remove the creator and create with nobody assigned', async () => {
    await mount()
    await toggleSelf()
    await submit()
    expect(mocks.createTask).toHaveBeenCalledTimes(1)
    expect(mocks.createTask).toHaveBeenCalledWith({ title: 'Review drawings', completionMode: 'all', assignees: [], createKey: expect.stringMatching(CREATE_KEY) })
    expect(query('tasks-create-hidden-notice')).not.toBeNull()
    expect(control('tasks-create-hidden-text').textContent).toBe(TASKS_ZH.createdHiddenByView)
    expect(query('tasks-create-hidden-show-open')).toBeNull()
    expect(control<HTMLAnchorElement>('tasks-create-hidden-open-task').getAttribute('href')).toBe('/tasks/new-task')
  })

  it('submits the creator and all chosen people together, displaying their names', async () => {
    await mount()
    await pick('person-a', 'person-b')
    expect(host!.querySelectorAll('[data-testid="tasks-create-assignee"]')).toHaveLength(2)
    expect(control('tasks-create-form').textContent).toContain('张三')
    expect(control('tasks-create-form').textContent).toContain('李四')
    expect(mocks.createTask).not.toHaveBeenCalled()
    expect(mocks.addAssignee).not.toHaveBeenCalled()
    await submit()
    expect(mocks.createTask).toHaveBeenCalledTimes(1)
    expect(mocks.createTask).toHaveBeenCalledWith({ title: 'Review drawings', completionMode: 'all', assignees: ['creator', 'person-a', 'person-b'], createKey: expect.stringMatching(CREATE_KEY) })
    expect(mocks.addAssignee).not.toHaveBeenCalled()
    expect(mocks.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it('keeps only the chosen people when Me is unchecked', async () => {
    await mount()
    await pick('person-a')
    await toggleSelf()
    await submit()
    expect(mocks.createTask.mock.calls[0][0].assignees).toEqual(['person-a'])
  })

  it('names each chosen chip and remove button by the people still selected', async () => {
    const choice = (id: string, name: string) => ({ id, name, detail: '', canUseTasks: true })
    mocks.searchPeople.mockResolvedValue({
      kind: 'ok', hasMore: false, requiresQuery: false,
      items: [
        choice('creator', 'Unique label'),
        choice('person-a', 'Shared label'),
        choice('person-b', 'Shared label'),
        choice('person-c', 'Unique label'),
        choice('person-d', ''),
        choice('person-e', 'shared label'),
        choice('person-f', 'Shared label '),
      ],
    })
    const chips = () => [...host!.querySelectorAll('[data-testid="tasks-create-assignee"]')].map((chip) => [
      chip.getAttribute('data-person-id'),
      chip.querySelector('span')?.textContent,
      chip.querySelector('button')?.getAttribute('aria-label'),
      chip.querySelector('button')?.textContent,
    ])
    const remove = TASKS_ZH.remove

    await mount()
    await pick('person-c')
    await pick('creator', 'person-c')
    expect(chips()).toEqual([['person-c', 'Unique label', `${remove} Unique label`, remove]])

    await pick('person-a', 'person-b', 'person-d', 'person-e', 'person-f')
    expect(chips()).toEqual([
      ['person-c', 'Unique label', `${remove} Unique label`, remove],
      ['person-a', 'Shared label · person-a', `${remove} Shared label · person-a`, remove],
      ['person-b', 'Shared label · person-b', `${remove} Shared label · person-b`, remove],
      ['person-d', 'person-d', `${remove} person-d`, remove],
      ['person-e', 'shared label', `${remove} shared label`, remove],
      ['person-f', 'Shared label ', `${remove} Shared label `, remove],
    ])

    host!.querySelector<HTMLButtonElement>('[data-person-id="person-a"] [data-testid="tasks-create-assignee-remove"]')!.click()
    await flush()
    expect(chips()).toEqual([
      ['person-c', 'Unique label', `${remove} Unique label`, remove],
      ['person-b', 'Shared label', `${remove} Shared label`, remove],
      ['person-d', 'person-d', `${remove} person-d`, remove],
      ['person-e', 'shared label', `${remove} shared label`, remove],
      ['person-f', 'Shared label ', `${remove} Shared label `, remove],
    ])
  })

  it('merges repeated picks and treats choosing the creator as selecting Me', async () => {
    await mount()
    await toggleSelf()
    await pick('person-a')
    await pick('creator', 'person-a', 'person-b')
    expect(control<HTMLInputElement>('tasks-create-assign-self').checked).toBe(true)
    expect(host!.querySelectorAll('[data-testid="tasks-create-assignee"]')).toHaveLength(2)
    await submit()
    expect(mocks.createTask.mock.calls[0][0].assignees).toEqual(['creator', 'person-a', 'person-b'])
  })

  it('removes a chosen person without changing the remaining selection', async () => {
    await mount()
    await pick('person-a', 'person-b')
    const remove = host!.querySelector<HTMLButtonElement>('[data-testid="tasks-create-assignee"][data-person-id="person-a"] button')!
    remove.click()
    await flush()
    await submit()
    expect(mocks.createTask.mock.calls[0][0].assignees).toEqual(['creator', 'person-b'])
  })

  it('marks people without task access and never adds them to the draft', async () => {
    await mount()
    await openPicker()
    expect(personCheck('person-blocked').disabled).toBe(true)
    expect(control('task-people-picker-no-access').textContent).toBe(TASKS_ZH.peopleCannotUseTasks)
    personCheck('person-blocked').click()
    personCheck('person-a').click()
    await flush()
    control<HTMLButtonElement>('task-people-picker-confirm').click()
    await flush()
    await submit()
    expect(mocks.createTask.mock.calls[0][0].assignees).toEqual(['creator', 'person-a'])
  })

  it('cancels unconfirmed picks and returns focus to the picker button', async () => {
    await mount()
    await pick('person-a')
    await openPicker()
    personCheck('person-b').click()
    await flush()
    control<HTMLButtonElement>('task-people-picker-cancel').click()
    await flush()
    expect(document.activeElement).toBe(control('tasks-create-pick-assignees'))
    await submit()
    expect(mocks.createTask.mock.calls[0][0].assignees).toEqual(['creator', 'person-a'])
  })

  it('keeps the selected people after a failed create and retries the same draft', async () => {
    mocks.createTask.mockResolvedValueOnce({ kind: 'validation', code: 'INACTIVE_ORG_MEMBER' })
    await mount()
    await pick('person-a')
    await toggleSelf()
    await submit()
    expect(query('tasks-create-error')).not.toBeNull()
    expect(control<HTMLInputElement>('tasks-create-title').value).toBe('Review drawings')
    expect(control<HTMLInputElement>('tasks-create-assign-self').checked).toBe(false)
    expect(control('tasks-create-assignee').textContent).toContain('张三')
    await submit()
    expect(mocks.createTask.mock.calls.map(([input]) => input.assignees)).toEqual([['person-a'], ['person-a']])
  })

  it('resets the next task to Me after a successful create', async () => {
    await mount()
    await pick('person-a')
    await toggleSelf()
    await submit()
    expect(control<HTMLInputElement>('tasks-create-assign-self').checked).toBe(true)
    expect(query('tasks-create-assignee')).toBeNull()
    expect(control<HTMLInputElement>('tasks-create-title').value).toBe('')
    await submit()
    expect(mocks.createTask.mock.calls[1][0]).toEqual({ title: 'Review drawings', completionMode: 'all', createKey: expect.stringMatching(CREATE_KEY) })
  })

  it('disables selection during creation and submits only once', async () => {
    const pending = deferred<{ kind: 'ok'; id: string }>()
    mocks.createTask.mockReturnValue(pending.promise)
    await mount()
    await pick('person-a')
    await submit()
    for (const id of ['tasks-create-assign-self', 'tasks-create-assignee-remove', 'tasks-create-pick-assignees']) {
      expect(control(id).matches(':disabled')).toBe(true)
    }
    await submit()
    expect(mocks.createTask).toHaveBeenCalledTimes(1)
    pending.resolve({ kind: 'ok', id: 'new-task' })
    await flush()
    expect(control('tasks-create-pick-assignees').matches(':disabled')).toBe(false)
  })

  it('keeps default and empty selection usable when the current user cannot be identified', async () => {
    mocks.getCurrentUserId.mockResolvedValue(null)
    await mount()
    expect(control<HTMLButtonElement>('tasks-create-pick-assignees').disabled).toBe(true)
    expect(host!.textContent).toContain(TASKS_ZH.createPeopleUnavailable)
    await submit()
    expect(mocks.createTask.mock.calls[0][0]).not.toHaveProperty('assignees')
    await toggleSelf()
    await submit()
    expect(mocks.createTask.mock.calls[1][0].assignees).toEqual([])
  })

  it('clears chosen names on an account change and uses the new creator for later picks', async () => {
    await mount()
    await pick('person-a')
    await openPicker()
    mocks.identity = 'viewer-b'
    mocks.getCurrentUserId.mockResolvedValue('creator-b')
    window.dispatchEvent(new Event('storage'))
    await flush()
    expect(query('task-people-picker')).toBeNull()
    expect(query('tasks-create-assignee')).toBeNull()
    await pick('person-b')
    await submit()
    expect(mocks.createTask.mock.calls[0][0].assignees).toEqual(['creator-b', 'person-b'])
  })

  it.each(['creator unchecked', 'another assignee'] as const)(
    'resets A’s draft with %s when a late success reveals the switch to B', async (selection) => {
      const created = deferred<{ kind: 'ok'; id: string }>()
      mocks.createTask.mockReturnValueOnce(created.promise)
      await mount()
      if (selection === 'creator unchecked') await toggleSelf()
      else await pick('person-a')
      await submit()
      mocks.identity = 'viewer-b'
      mocks.getCurrentUserId.mockResolvedValue('creator-b')
      // The late result itself detects this otherwise silent switch and resets people.
      created.resolve({ kind: 'ok', id: 'old-task' })
      await flush()
      expect(control<HTMLInputElement>('tasks-create-title').value).toBe('')
      expect(control<HTMLInputElement>('tasks-create-assign-self').checked).toBe(true)
      expect(query('tasks-create-assignee')).toBeNull()
      control<HTMLFormElement>('tasks-create-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
      await flush()
      expect(mocks.createTask).toHaveBeenCalledTimes(1)
    },
  )

  it.each(['creator unchecked', 'another assignee'] as const)(
    'keeps B’s retyped title and matching selection (%s) when A succeeds', async (selection) => {
      const created = deferred<{ kind: 'ok'; id: string }>()
      mocks.createTask.mockReturnValueOnce(created.promise)
      await mount()
      if (selection === 'creator unchecked') await toggleSelf()
      else await pick('person-a')
      await submit()
      mocks.identity = 'viewer-b'
      mocks.getCurrentUserId.mockResolvedValue('creator-b')
      window.dispatchEvent(new Event('storage'))
      await flush()
      expect(control<HTMLInputElement>('tasks-create-title').value).toBe('')
      expect(control<HTMLInputElement>('tasks-create-assign-self').checked).toBe(true)
      expect(query('tasks-create-assignee')).toBeNull()
      expect(control<HTMLButtonElement>('tasks-create-submit').disabled).toBe(true)
      await type('tasks-create-title', 'Review drawings')
      if (selection === 'creator unchecked') await toggleSelf()
      else await pick('person-a')
      created.resolve({ kind: 'ok', id: 'old-task' })
      await flush()
      expect(control<HTMLInputElement>('tasks-create-title').value).toBe('Review drawings')
      expect(control<HTMLInputElement>('tasks-create-assign-self').checked).toBe(selection !== 'creator unchecked')
      expect([...host!.querySelectorAll('[data-testid="tasks-create-assignee"]')].map((node) => node.textContent?.trim()))
        .toEqual(selection === 'creator unchecked' ? [] : ['张三移除'])
      expect(control<HTMLButtonElement>('tasks-create-submit').disabled).toBe(false)
      expect(mocks.createTask).toHaveBeenCalledTimes(1)
      expect(mocks.notifyTasksChanged).toHaveBeenCalledTimes(1)
    },
  )

  it('keeps B’s open picker and selection when A’s create succeeds', async () => {
    const created = deferred<{ kind: 'ok'; id: string }>()
    mocks.createTask.mockReturnValueOnce(created.promise)
    await mount()
    await submit()
    mocks.identity = 'viewer-b'
    mocks.getCurrentUserId.mockResolvedValue('creator-b')
    window.dispatchEvent(new Event('storage'))
    await flush()
    expect(control<HTMLInputElement>('tasks-create-title').value).toBe('')
    await openPicker()
    personCheck('person-b').click()
    await flush()
    created.resolve({ kind: 'ok', id: 'old-task' })
    await flush()
    expect(control<HTMLInputElement>('tasks-create-title').value).toBe('')
    expect(query('task-people-picker')).not.toBeNull()
    expect(personCheck('person-b').checked).toBe(true)
    control<HTMLButtonElement>('task-people-picker-confirm').click()
    await flush()
    expect(control('tasks-create-assignee').getAttribute('data-person-id')).toBe('person-b')
    expect(mocks.listTasks).toHaveBeenCalledTimes(2)
  })

  it('keeps B’s draft and validation error when A’s create fails late', async () => {
    const pending = deferred<{ kind: 'invalid_title' }>()
    mocks.createTask.mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ kind: 'validation', code: 'INACTIVE_ORG_MEMBER' })
    await mount()
    await submit()
    mocks.identity = 'viewer-b'
    mocks.getCurrentUserId.mockResolvedValue('creator-b')
    window.dispatchEvent(new Event('storage'))
    await flush()
    expect(control<HTMLInputElement>('tasks-create-title').value).toBe('')
    await pick('person-b')
    await submit()
    expect(control('tasks-create-error').textContent).toBe(TASKS_ZH.codeInactiveOrgMember)
    pending.resolve({ kind: 'invalid_title' })
    await flush()
    expect(control('tasks-create-error').textContent).toBe(TASKS_ZH.codeInactiveOrgMember)
    expect(control<HTMLInputElement>('tasks-create-title').value).toBe('Review drawings')
    expect(control('tasks-create-assignee').getAttribute('data-person-id')).toBe('person-b')
    expect(control<HTMLButtonElement>('tasks-create-submit').disabled).toBe(false)
    expect(mocks.createTask).toHaveBeenCalledTimes(2)
    expect(mocks.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it.each(['detail page', 'pending context', 'failed create'] as const)(
    'keeps the returning reader’s current page when an earlier submission settles with a %s', async (scenario) => {
      const created = deferred<{ kind: 'ok'; id: string } | { kind: 'invalid_title' }>()
      mocks.createTask.mockReturnValueOnce(created.promise)
      await mount()
      await submit()
      mocks.identity = 'viewer-b'
      window.dispatchEvent(new Event('storage'))
      await flush()
      const context = deferred<{ state: 'ready'; orgId: string }>()
      if (scenario === 'pending context') mocks.loadTasksContext.mockReturnValueOnce(context.promise)
      mocks.identity = 'viewer-a'
      window.dispatchEvent(new Event('storage'))
      await flush()
      if (scenario === 'detail page') {
        await router.push('/tasks/existing-task')
        await flush()
      }
      const reads = mocks.listTasks.mock.calls.length
      created.resolve(scenario === 'failed create' ? { kind: 'invalid_title' } : { kind: 'ok', id: 'created-task' })
      await flush()
      expect(mocks.listTasks).toHaveBeenCalledTimes(reads)
      expect(query('tasks-create-error')).toBeNull()
      if (scenario === 'pending context') {
        context.resolve({ state: 'ready', orgId: 'org-a' })
        await flush()
        expect(mocks.listTasks).toHaveBeenCalledTimes(reads + 1)
      }
    },
  )

  it('re-reads Me after an account change when the cached user still belongs to the previous account', async () => {
    await mount()
    mocks.identity = 'viewer-b'
    mocks.getCurrentUserId.mockImplementation((_force = false, options: { revalidate?: boolean } = {}) =>
      Promise.resolve(options.revalidate === true ? 'creator-b' : 'creator'))
    window.dispatchEvent(new Event('storage'))
    await flush()
    await pick('person-a')
    await submit()
    expect(mocks.getCurrentUserId).toHaveBeenLastCalledWith(false, { revalidate: true })
    expect(mocks.createTask).toHaveBeenCalledTimes(1)
    expect(mocks.createTask.mock.calls[0][0].assignees).toEqual(['creator-b', 'person-a'])
  })

  it.each([
    { kind: 'invalid_title' },
    { kind: 'validation', code: 'INACTIVE_ORG_MEMBER' },
  ])('clears A’s draft and replaces $kind with the blocked submit error on a silent switch', async (failure) => {
    mocks.createTask.mockResolvedValueOnce(failure)
    await mount()
    await pick('person-a')
    await submit()
    expect(query('tasks-create-error')).not.toBeNull()
    expect(control('tasks-create-error').textContent).toBe(
      failure.kind === 'invalid_title' ? TASKS_ZH.createInvalidTitle : TASKS_ZH.codeInactiveOrgMember,
    )
    expect(control<HTMLInputElement>('tasks-create-title').value).toBe('Review drawings')
    mocks.identity = 'viewer-b'
    mocks.getCurrentUserId.mockResolvedValue('creator-b')
    await submit()
    expect(mocks.createTask).toHaveBeenCalledTimes(1)
    expect(control('tasks-create-error').textContent).toBe(TASKS_ZH.createFailed)
    expect(control<HTMLInputElement>('tasks-create-title').value).toBe('')
    expect(control<HTMLButtonElement>('tasks-create-submit').disabled).toBe(true)
    expect(query('tasks-create-assignee')).toBeNull()
    await pick('person-b')
    await submit()
    expect(mocks.createTask).toHaveBeenCalledTimes(2)
    expect(mocks.createTask.mock.calls[1][0].title).toBe('Review drawings')
    expect(mocks.createTask.mock.calls[1][0].assignees).toEqual(['creator-b', 'person-b'])
    expect(query('tasks-create-error')).toBeNull()
  })

  it('ignores a previous account lookup that finishes after the account changes', async () => {
    const pending = deferred<string | null>()
    mocks.getCurrentUserId.mockReturnValueOnce(pending.promise)
    await mount()
    expect(control<HTMLButtonElement>('tasks-create-pick-assignees').disabled).toBe(true)
    mocks.identity = 'viewer-b'
    mocks.getCurrentUserId.mockResolvedValue('creator-b')
    window.dispatchEvent(new Event('storage'))
    await flush()
    pending.resolve('creator')
    await flush()
    await pick('person-a')
    await submit()
    expect(mocks.createTask.mock.calls[0][0].assignees).toEqual(['creator-b', 'person-a'])
  })

  it('closes the picker on navigation and keeps the confirmed draft on return', async () => {
    await mount()
    await pick('person-a')
    await openPicker()
    await router.push('/tasks/existing-task')
    await flush()
    expect(query('task-people-picker')).toBeNull()
    await router.push('/tasks')
    await flush()
    expect(query('task-people-picker')).toBeNull()
    expect(control('tasks-create-assignee').textContent).toContain('张三')
  })

  it('updates the assignee labels when the language changes', async () => {
    await mount()
    expect(control('tasks-create-form').textContent).toContain(TASKS_ZH.createAssigneesLabel)
    isZh.value = false
    await flush()
    expect(control('tasks-create-form').textContent).toContain(TASKS_EN.createAssigneesLabel)
    expect(control('tasks-create-assign-self').parentElement!.textContent?.trim()).toBe(TASKS_EN.createAssignSelf)
    expect(control('tasks-create-pick-assignees').textContent).toBe(TASKS_EN.pickAssignee)
  })

  it.each([
    ['following', true],
    ['delegated', true],
    ['following', false],
    ['delegated', false],
  ] as const)('names only the view for a default create in %s with Chinese enabled %s', async (view, chinese) => {
    isZh.value = chinese
    await mount()
    control<HTMLButtonElement>(`tasks-view-switch-${view}`).click()
    await flush()
    await submit()
    expect(mocks.createTask).toHaveBeenCalledWith({ title: 'Review drawings', completionMode: 'all', createKey: expect.stringMatching(CREATE_KEY) })
    expect(control('tasks-create-hidden-text').textContent).toBe((chinese ? TASKS_ZH : TASKS_EN).createdHiddenByView)
    expect(query('tasks-create-hidden-show-open')).toBeNull()
    expect(control<HTMLAnchorElement>('tasks-create-hidden-open-task').getAttribute('href')).toBe('/tasks/new-task')
  })

  it('offers the incomplete filter for a task delegated to another person', async () => {
    window.localStorage.setItem('metasheet.tasks.statusFilter', 'done')
    await mount()
    control<HTMLButtonElement>('tasks-view-switch-delegated').click()
    await flush()
    await pick('person-a')
    await submit()
    expect(query('tasks-create-hidden-show-open')).not.toBeNull()
    expect(control('tasks-create-hidden-text').textContent).toBe(TASKS_ZH.createdHiddenByFilter)
  })

  it('does not offer the incomplete filter when the creator was removed from Assigned to me', async () => {
    window.localStorage.setItem('metasheet.tasks.statusFilter', 'done')
    await mount()
    await pick('person-a')
    await toggleSelf()
    await submit()
    expect(query('tasks-create-hidden-show-open')).toBeNull()
    expect(control('tasks-create-hidden-text').textContent).toBe(TASKS_ZH.createdHiddenByViewAndFilter)
  })
})

describe('C3 ordinary create retry identity', () => {
  it('keeps the key through Created by me, search and a detail round trip', async () => {
    mocks.createTask.mockResolvedValue({ kind: 'error', status: 0 })
    mocks.getTask.mockResolvedValueOnce({
      kind: 'ok',
      task: {
        id: 't1', title: 'Existing task', status: 'open', completionMode: 'all', createdBy: 'creator',
        assignees: [], dueAt: null, dueDate: null, dueTime: null, timeZone: null, canComplete: false, canReopen: false,
      },
    })
    await mount()
    await submit()
    const first = mocks.createTask.mock.calls[0][0]
    expect(first.createKey).toMatch(CREATE_KEY)
    control('tasks-view-switch-created').click()
    await flush()
    await type('tasks-search-input', 'Review')
    await vi.advanceTimersByTimeAsync(TASK_SEARCH_DEBOUNCE_MS)
    expect(mocks.listTasks).toHaveBeenLastCalledWith('created', undefined, 'open', 'Review')
    control('tasks-view-switch-assigned').click()
    await flush()
    await router.push('/tasks/t1')
    await flush()
    expect(mocks.getTask).toHaveBeenCalledWith('t1')
    expect(control('tasks-detail-title').textContent).toBe('Existing task')
    await router.push('/tasks')
    await flush()
    expect(control<HTMLInputElement>('tasks-create-title').value).toBe(first.title)
    control<HTMLFormElement>('tasks-create-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
    expect(mocks.createTask.mock.calls).toEqual([[first], [first]])
  })

  it('recovers each pending key after edits and retires only the successful one', async () => {
    mocks.createTask
      .mockResolvedValueOnce({ kind: 'error', status: 0 })
      .mockResolvedValueOnce({ kind: 'error', status: 200 })
      .mockResolvedValueOnce({ kind: 'ok', id: 'original' })
      .mockResolvedValue({ kind: 'error', status: 0 })
    await mount()
    await submit()
    await toggleSelf()
    await submit()
    await toggleSelf()
    await submit()
    await toggleSelf()
    await submit()
    await toggleSelf()
    await submit()
    const [original, edited, retryOriginal, retryEdited, fresh] = mocks.createTask.mock.calls.map(([body]) => body)
    expect(original.createKey).toMatch(CREATE_KEY)
    expect(edited.assignees).toEqual([])
    expect(edited.createKey).toMatch(CREATE_KEY)
    expect(edited.createKey).not.toBe(original.createKey)
    expect(retryOriginal).toEqual(original)
    expect(retryEdited).toEqual(edited)
    expect(fresh.createKey).toMatch(CREATE_KEY)
    expect(fresh.createKey).not.toBe(original.createKey)
  })

  it.each([0, 200, 408, 500, 503])('explains safe same-page retry for an unconfirmed create (%i)', async (status) => {
    mocks.createTask.mockResolvedValueOnce({ kind: 'error', status })
    await mount()
    await submit()
    expect(host!.textContent).toContain('任务可能已经建好')
    expect(host!.textContent).toContain('直接再次提交不会重复创建')
    isZh.value = false
    await flush()
    expect(host!.textContent).toContain('The task may already exist')
    expect(host!.textContent).toContain('duplicate')
    await submit()
    expect(mocks.createTask.mock.calls[1][0]).toEqual(mocks.createTask.mock.calls[0][0])
    expect(host!.textContent).not.toContain('The task may already exist')
  })

  it('asks for verification on 409, then creates anew with a new key', async () => {
    mocks.createTask.mockResolvedValueOnce({ kind: 'error', status: 409 })
    await mount()
    await submit()
    expect(control('tasks-create-error').textContent).toContain('请先核对')
    expect(host!.textContent).not.toContain('不会重复')
    isZh.value = false
    await flush()
    expect(control('tasks-create-error').textContent).toContain('Check "Created by me" first')
    await submit()
    const [[first], [second]] = mocks.createTask.mock.calls
    expect(second).toEqual({ ...first, createKey: expect.stringMatching(CREATE_KEY) })
    expect(second.createKey).not.toBe(first.createKey)
  })

  it('keeps the key after a view switch hides a 409 until the retry shows the warning', async () => {
    const conflict = { kind: 'error' as const, status: 409 }
    const retry = deferred<typeof conflict>()
    mocks.createTask
      .mockResolvedValueOnce({ kind: 'error', status: 0 })
      .mockReturnValueOnce(retry.promise)
      .mockResolvedValueOnce(conflict)
    await mount()
    await submit()
    const first = mocks.createTask.mock.calls[0][0]
    expect(first.createKey).toMatch(CREATE_KEY)
    await submit()
    control('tasks-view-switch-created').click()
    await flush()
    retry.resolve(conflict)
    await flush()
    expect(query('tasks-create-error')).toBeNull()

    await submit()
    expect(mocks.createTask.mock.calls).toEqual([[first], [first], [first]])
    expect(control('tasks-create-error').textContent).toContain('请先核对')
    await submit()
    const fresh = mocks.createTask.mock.calls[3][0]
    expect(fresh).toEqual({ ...first, createKey: expect.stringMatching(CREATE_KEY) })
    expect(fresh.createKey).not.toBe(first.createKey)
    expect(query('tasks-create-error')).toBeNull()
    expect(control<HTMLInputElement>('tasks-create-title').value).toBe('')
  })

  it('keeps one key through lost responses, revocation and transient errors until confirmed success', async () => {
    mocks.createTask
      .mockResolvedValueOnce({ kind: 'error', status: 0 })
      .mockResolvedValueOnce({ kind: 'validation', code: 'INACTIVE_ORG_MEMBER' })
      .mockResolvedValueOnce({ kind: 'error', status: 503 })
      .mockResolvedValueOnce({ kind: 'error', status: 429 })
      .mockResolvedValueOnce({ kind: 'error', status: 200 })
      .mockResolvedValueOnce({ kind: 'ok', id: 'replayed-task' })
      .mockResolvedValueOnce({ kind: 'ok', id: 'next-task' })
    await mount()
    await submit()
    const firstKey = mocks.createTask.mock.calls[0][0].createKey as string
    expect(firstKey).toMatch(CREATE_KEY)
    for (let i = 1; i < 6; i++) await submit()
    expect(mocks.createTask.mock.calls.map(([input]) => input.createKey)).toEqual(Array(6).fill(firstKey))
    await submit()
    expect(mocks.createTask.mock.calls[6][0].createKey).toMatch(CREATE_KEY)
    expect(mocks.createTask.mock.calls[6][0].createKey).not.toBe(firstKey)
  })

  it('uses a fresh key after the payload changes', async () => {
    mocks.createTask.mockResolvedValueOnce({ kind: 'error', status: 0 }).mockResolvedValue({ kind: 'ok', id: 'new-task' })
    await mount()
    await submit()
    const firstKey = mocks.createTask.mock.calls[0][0].createKey
    await type('tasks-create-title', 'Different intent')
    control<HTMLFormElement>('tasks-create-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
    expect(mocks.createTask.mock.calls[1][0].title).toBe('Different intent')
    expect(mocks.createTask.mock.calls[1][0].createKey).not.toBe(firstKey)
  })

  it('drops the old attempt on an identity switch even when the next payload is identical', async () => {
    mocks.createTask.mockResolvedValueOnce({ kind: 'error', status: 0 }).mockResolvedValue({ kind: 'ok', id: 'new-task' })
    await mount()
    await submit()
    const firstKey = mocks.createTask.mock.calls[0][0].createKey
    mocks.identity = 'viewer-b'
    mocks.getCurrentUserId.mockResolvedValue('creator-b')
    window.dispatchEvent(new Event('storage'))
    await flush()
    await submit()
    expect(mocks.createTask).toHaveBeenCalledTimes(2)
    expect(mocks.createTask.mock.calls[1][0].title).toBe('Review drawings')
    expect(mocks.createTask.mock.calls[1][0].createKey).not.toBe(firstKey)
  })
})

describe('New task visibility for the chosen assignees', () => {
  it.each([
    [true, false, true, false],
    [false, false, false, false],
    [true, true, true, true],
    [false, true, false, true],
  ])('handles creator selected %s and others selected %s', (creator, others, assigned, delegated) => {
    expect(viewListsNewTask('assigned', creator, others)).toBe(assigned)
    expect(viewListsNewTask('delegated', creator, others)).toBe(delegated)
    expect(viewListsNewTask('following', creator, others)).toBe(false)
    expect(viewListsNewTask('created', creator, others)).toBe(true)
    expect(viewListsNewTask('any_role', creator, others)).toBe(true)
  })
})

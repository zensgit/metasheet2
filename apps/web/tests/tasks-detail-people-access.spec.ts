import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, nextTick, ref, type App } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'

const mocks = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  loadTasksContext: vi.fn(),
  getTask: vi.fn(),
  getTaskPeople: vi.fn(),
  listComments: vi.fn(),
  listAllTaskLists: vi.fn(),
  completeTask: vi.fn(),
  addFollower: vi.fn(),
  identity: 'viewer-a',
}))

vi.mock('../src/utils/api', () => ({ apiFetch: mocks.apiFetch, authHeaders: () => ({}) }))
vi.mock('../src/tasks/tasksContext', () => ({ loadTasksContext: mocks.loadTasksContext }))
vi.mock('../src/composables/useAuth', () => ({ useAuth: () => ({ getCurrentUserId: async () => 'viewer' }) }))
vi.mock('../src/tasks/recordTaskDispatchIdentity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/tasks/recordTaskDispatchIdentity')>()),
  readDispatchIdentity: () => mocks.identity,
}))
vi.mock('../src/tasks/tasksBadgeBus', () => ({ notifyTasksChanged: vi.fn() }))
vi.mock('../src/tasks/tasksApi', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../src/tasks/tasksApi')>()),
  getTask: mocks.getTask,
  getTaskPeople: mocks.getTaskPeople,
  listComments: mocks.listComments,
  listAllTaskLists: mocks.listAllTaskLists,
  completeTask: mocks.completeTask,
  addFollower: mocks.addFollower,
}))
vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({ isZh, locale: ref('zh-CN'), setLocale: vi.fn() }),
}))

import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { TASKS_EN, TASKS_ZH } from '../src/tasks/labels'
import { createTaskPeopleNames } from '../src/tasks/taskPeopleNames'
import type { GetTaskResult, PersonOption, TaskDetail } from '../src/tasks/tasksApi'
import TasksView from '../src/views/tasks/TasksView.vue'

const isZh = ref(true)
let app: App | null = null
let host: HTMLElement | null = null
let router: Router

function task(overrides: Partial<TaskDetail> = {}): TaskDetail {
  return {
    id: 'task-a', title: 'Review drawings', status: 'open', completionMode: 'any',
    createdBy: 'creator', dueAt: null, dueDate: null, dueTime: null, timeZone: null,
    assignees: ['blocked', 'allowed', 'unknown', 'unnamed'].map((userId) => ({ userId, completedAt: null })),
    followers: ['blocked', 'watcher', 'unknown'],
    canComplete: true, canReopen: false, canEdit: true, canManageMembers: false,
    parentId: null, depth: 0, children: [],
    ...overrides,
  }
}

function person(id: string, canUseTasks: boolean, name = ''): PersonOption {
  return { id, name, detail: '', canUseTasks }
}

const options = [person('blocked', false, '林青'), person('allowed', true, '陈晨'), person('unnamed', false), person('watcher', false, '周晓')]

function response(status = 200, items: unknown[] = options): Response {
  return { status, json: async () => ({ items, truncated: false }) } as Response
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

async function flush(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

function rows(role: 'assignee' | 'follower'): HTMLElement[] {
  return [...host!.querySelectorAll<HTMLElement>(`[data-testid="tasks-detail-${role}"]`)]
}

function marks(root: ParentNode = host!): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('[data-testid="tasks-detail-person-no-access"]')]
}

async function mount(): Promise<void> {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/tasks', component: { render: () => null } },
      { path: '/tasks/:id', component: TasksView },
    ],
  })
  await router.push('/tasks/task-a')
  await router.isReady()
  host = document.createElement('div')
  document.body.appendChild(host)
  app = createApp(RouterView)
  app.use(router)
  app.mount(host)
  await flush()
}

async function refreshDetail(): Promise<void> {
  const button = host!.querySelector<HTMLButtonElement>('[data-testid="tasks-detail-complete-button"]')!
  expect(button.disabled).toBe(false)
  const sent = mocks.completeTask.mock.calls.length
  button.click()
  await flush()
  expect(mocks.completeTask).toHaveBeenCalledTimes(sent)
  // Focusing the confirmation queues a zero-delay selectionchange in jsdom.
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0)
  host!.querySelector<HTMLButtonElement>('[data-testid="tasks-detail-complete-confirm-yes"]')!.click()
  await flush()
  expect(mocks.completeTask).toHaveBeenCalledTimes(sent + 1)
}

async function refreshWithNewFollower(): Promise<void> {
  mocks.getTask.mockResolvedValue({ kind: 'ok', task: task({ followers: ['blocked', 'watcher', 'unknown', 'new-follower'] }) })
  await refreshDetail()
}

beforeEach(() => {
  vi.resetAllMocks()
  window.localStorage.clear()
  window.localStorage.setItem('auth_token', 'test-session-a')
  isZh.value = true
  mocks.identity = 'viewer-a'
  mocks.loadTasksContext.mockResolvedValue({ state: 'ready', orgId: 'org-a' })
  mocks.getTask.mockResolvedValue({ kind: 'ok', task: task() })
  mocks.getTaskPeople.mockResolvedValue({
    kind: 'ok',
    people: new Map([
      ['blocked', { name: '林青', status: 'active' }],
      ['allowed', { name: '陈晨', status: 'active' }],
      ['watcher', { name: '周晓', status: 'active' }],
      ['unknown', { name: '', status: 'inactive' }],
    ]),
  })
  mocks.listComments.mockResolvedValue({ kind: 'ok', items: [], total: 0 })
  mocks.listAllTaskLists.mockResolvedValue({ kind: 'ok', items: [], total: 0 })
  mocks.completeTask.mockResolvedValue({ kind: 'ok', done: false })
  mocks.apiFetch.mockResolvedValue(response())
})

afterEach(() => {
  app?.unmount()
  host?.remove()
  app = null
  host = null
  window.localStorage.clear()
})

describe('Task member access marks', () => {
  it('marks answered assignees and followers for an editor, including an editor who cannot manage members', async () => {
    await mount()
    expect(rows('assignee').map((row) => marks(row).length)).toEqual([1, 0, 0, 1])
    expect(rows('follower').map((row) => marks(row).length)).toEqual([1, 1, 0])
    expect(marks().map((mark) => mark.textContent)).toEqual(Array(4).fill(TASKS_ZH.peopleCannotUseTasks))
    expect(rows('assignee')[0].textContent).toContain('林青')
    expect(rows('assignee')[3].textContent).toContain('unnamed')
    expect(rows('assignee')[2].querySelector('[data-testid="tasks-detail-person-inactive"]')).not.toBeNull()
    expect(mocks.apiFetch.mock.calls.map(([url]) => url)).toEqual(['/api/tasks/people?ids=blocked,allowed,unknown,unnamed,watcher'])
    isZh.value = false
    await flush()
    expect(marks().map((mark) => mark.textContent)).toEqual(Array(4).fill(TASKS_EN.peopleCannotUseTasks))
  })

  it.each([false, undefined])('does not look up access without an explicit edit permission (%s)', async (canEdit) => {
    mocks.getTask.mockResolvedValue({ kind: 'ok', task: task({ canEdit, canManageMembers: true }) })
    await mount()
    expect(mocks.apiFetch).not.toHaveBeenCalled()
    expect(marks()).toHaveLength(0)
    expect(rows('assignee')[0].textContent).toContain('林青')
  })

  it.each<[string, unknown[]]>([
    ['missing', []],
    ['malformed', [{ id: 'blocked', name: '林青', detail: '', canUseTasks: 'false' }]],
  ])('does not mark a %s answer, and looks up again after editing is restored', async (_kind, items) => {
    mocks.apiFetch.mockResolvedValueOnce(response(200, items))
    await mount()
    expect(marks()).toHaveLength(0)
    mocks.getTask.mockResolvedValueOnce({ kind: 'ok', task: task({ canEdit: false }) })
    await refreshDetail()
    expect(marks()).toHaveLength(0)
    await refreshDetail()
    expect(marks()).toHaveLength(4)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
  })

  it.each([403, 429, 500])('does not retain the previous task marks when the next lookup fails with %s', async (status) => {
    await mount()
    expect(marks()).toHaveLength(4)
    mocks.getTask.mockResolvedValue({ kind: 'ok', task: task({ id: 'task-b' }) })
    mocks.apiFetch.mockResolvedValueOnce(response(status))
    await router.push('/tasks/task-b')
    await flush()
    expect(marks()).toHaveLength(0)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
    expect(rows('assignee')[0].textContent).toContain('林青')
  })

  it('does not retain the previous task marks after a transport failure', async () => {
    await mount()
    expect(marks()).toHaveLength(4)
    mocks.getTask.mockResolvedValue({ kind: 'ok', task: task({ id: 'task-b' }) })
    mocks.apiFetch.mockRejectedValueOnce(new TypeError('Connection unavailable'))
    await router.push('/tasks/task-b')
    await flush()
    expect(marks()).toHaveLength(0)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
  })

  it('keeps answered marks after refreshing the same task without repeating the lookup', async () => {
    await mount()
    expect(marks()).toHaveLength(4)
    const pending = deferred<GetTaskResult>()
    mocks.getTask.mockReturnValueOnce(pending.promise)
    await refreshDetail()
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    pending.resolve({ kind: 'ok', task: task({ title: 'Updated drawings' }) })
    await flush()
    expect(marks()).toHaveLength(4)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
  })

  it('keeps existing marks while looking up only a newly added follower', async () => {
    mocks.getTask.mockResolvedValue({ kind: 'ok', task: task({ canManageMembers: true }) })
    await mount()
    expect(marks()).toHaveLength(4)
    const pending = deferred<Response>()
    mocks.apiFetch.mockReturnValueOnce(pending.promise)
    mocks.addFollower.mockResolvedValue({ kind: 'ok', task: { id: 'task-a', followers: ['blocked', 'watcher', 'unknown', 'new-follower'] } })
    mocks.getTask.mockResolvedValue({ kind: 'ok', task: task({ canManageMembers: true, followers: undefined }) })
    host!.querySelector<HTMLButtonElement>('[data-testid="tasks-detail-add-follower-by-id-toggle"]')!.click()
    await flush()
    const input = host!.querySelector<HTMLInputElement>('[data-testid="tasks-detail-add-follower-input"]')!
    input.value = 'new-follower'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await flush()
    host!.querySelector<HTMLFormElement>('[data-testid="tasks-detail-add-follower-form"]')!.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }))
    await flush()
    expect(mocks.addFollower).toHaveBeenCalledWith('task-a', 'new-follower')
    expect(rows('follower')).toHaveLength(4)
    expect(marks()).toHaveLength(4)
    expect(mocks.apiFetch.mock.calls.map(([url]) => url)).toEqual([
      '/api/tasks/people?ids=blocked,allowed,unknown,unnamed,watcher',
      '/api/tasks/people?ids=new-follower',
    ])
    await refreshDetail()
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
    expect(marks()).toHaveLength(4)
    pending.resolve(response(200, [person('new-follower', false)]))
    await flush()
    expect(marks()).toHaveLength(5)
    expect(rows('follower').map((row) => marks(row).length)).toEqual([1, 1, 0, 1])
  })

  it('clears marks when edit permission changes and ignores the previous pending lookup', async () => {
    await mount()
    expect(marks()).toHaveLength(4)
    const pending = deferred<Response>()
    mocks.apiFetch.mockReturnValueOnce(pending.promise)
    await refreshWithNewFollower()
    expect(marks()).toHaveLength(4)
    mocks.getTask.mockResolvedValue({ kind: 'ok', task: task({ canEdit: false }) })
    await refreshDetail()
    expect(marks()).toHaveLength(0)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(2)
    mocks.apiFetch.mockResolvedValue(response(200, []))
    await refreshWithNewFollower()
    expect(marks()).toHaveLength(0)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(3)
    pending.resolve(response(200, [person('new-follower', false)]))
    await flush()
    expect(marks()).toHaveLength(0)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(3)
  })

  it('refreshes marks for changed members without adding the creator to the lookup', async () => {
    await mount()
    expect(marks()).toHaveLength(4)
    mocks.getTask.mockResolvedValue({ kind: 'ok', task: task({ assignees: [], followers: ['new-follower'] }) })
    mocks.apiFetch.mockResolvedValueOnce(response(200, [person('new-follower', false)]))
    await refreshDetail()
    expect(rows('assignee')).toHaveLength(0)
    expect(rows('follower')).toHaveLength(1)
    expect(marks()).toHaveLength(1)
    expect(mocks.apiFetch).toHaveBeenLastCalledWith('/api/tasks/people?ids=new-follower', { assertSession: expect.any(Function) })
  })

  it('resolves more than fifty members in parts without losing follower marks', async () => {
    const ids = Array.from({ length: 56 }, (_, index) => `person-${index}`)
    mocks.getTask.mockResolvedValue({ kind: 'ok', task: task({
      assignees: ids.slice(0, 50).map((userId) => ({ userId, completedAt: null })),
      followers: [ids[0], ...ids.slice(50)],
    }) })
    mocks.apiFetch.mockImplementation(async (url: string) => {
      const requested = new URLSearchParams(url.split('?')[1]).get('ids')!.split(',')
      return response(200, requested.map((id) => person(id, false)))
    })
    await mount()
    expect(mocks.apiFetch.mock.calls.map(([url]) => new URLSearchParams(String(url).split('?')[1]).get('ids')!.split(','))).toEqual([ids.slice(0, 50), ids.slice(50)])
    expect(rows('assignee').every((row) => marks(row).length === 1)).toBe(true)
    expect(rows('follower').every((row) => marks(row).length === 1)).toBe(true)
  })

  it('discards a pending lookup after navigating to another task', async () => {
    await mount()
    expect(marks()).toHaveLength(4)
    const pending = deferred<Response>()
    mocks.apiFetch.mockReturnValueOnce(pending.promise)
    await refreshWithNewFollower()
    mocks.getTask.mockResolvedValue({ kind: 'ok', task: task({ id: 'task-b', followers: ['blocked', 'watcher', 'unknown', 'new-follower'] }) })
    mocks.apiFetch.mockResolvedValue(response(200, []))
    await router.push('/tasks/task-b')
    await flush()
    pending.resolve(response(200, [person('new-follower', false)]))
    await flush()
    expect(marks()).toHaveLength(0)
    expect(rows('assignee')).toHaveLength(4)
    expect(rows('follower')).toHaveLength(4)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(3)
  })

  it.each(['session', 'storage', 'unobserved'])('discards access after a %s identity change', async (signal) => {
    await mount()
    expect(marks()).toHaveLength(4)
    const pending = deferred<Response>()
    if (signal === 'unobserved') {
      mocks.apiFetch.mockReturnValueOnce(pending.promise)
      await refreshWithNewFollower()
    }
    const detailReads = mocks.getTask.mock.calls.length
    const directoryReads = mocks.apiFetch.mock.calls.length
    mocks.getTask.mockResolvedValue({ kind: 'ok', task: task({
      title: 'Second reader detail',
      canEdit: false,
      assignees: [{ userId: 'blocked', completedAt: null }],
      followers: ['b-follower'],
    }) })
    mocks.getTaskPeople.mockResolvedValue({ kind: 'ok', people: new Map([
      ['blocked', { name: 'Current assignee', status: 'active' }],
      ['b-follower', { name: 'Current follower', status: 'active' }],
    ]) })
    mocks.identity = 'viewer-b'
    window.localStorage.setItem('auth_token', 'test-session-b')
    if (signal === 'session') notifyAuthPrincipalChange()
    if (signal === 'storage') window.dispatchEvent(new Event('storage'))
    pending.resolve(response())
    await flush()
    expect(mocks.getTask).toHaveBeenCalledTimes(detailReads + 1)
    expect(mocks.apiFetch).toHaveBeenCalledTimes(directoryReads)
    expect(host!.textContent).toContain('Second reader detail')
    expect(rows('assignee').map((row) => row.firstElementChild?.textContent)).toEqual(['Current assignee'])
    expect(rows('follower').map((row) => row.firstElementChild?.textContent)).toEqual(['Current follower'])
    expect(marks()).toHaveLength(0)
  })

  it('does not send remaining lookup parts after unmount', async () => {
    const pending = deferred<Response>()
    mocks.getTask.mockResolvedValue({ kind: 'ok', task: task({
      followers: Array.from({ length: 56 }, (_, index) => `follower-${index}`),
    }) })
    mocks.apiFetch.mockReturnValue(pending.promise)
    await mount()
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
    app!.unmount()
    app = null
    pending.resolve(response())
    await flush()
    expect(mocks.apiFetch).toHaveBeenCalledTimes(1)
  })
})

describe('Retrying task people lookups', () => {
  let lookup: ReturnType<typeof createTaskPeopleNames> | undefined

  function startLookup(onSwitch?: () => void) {
    lookup = createTaskPeopleNames({ onSwitch })
    return lookup
  }

  const lookupUrls = () => mocks.apiFetch.mock.calls.map(([url]) => url)
  const lookupUrl = (...ids: string[]) => `/api/tasks/people?ids=${ids.join(',')}`
  const taskMemberUrl = lookupUrl('blocked', 'allowed', 'unknown', 'unnamed', 'watcher')

  async function switchLookupIdentity(): Promise<void> {
    mocks.identity = 'viewer-b'
    window.localStorage.setItem('auth_token', 'test-session-b')
    notifyAuthPrincipalChange()
    await flush()
  }

  beforeEach(() => {
    vi.useFakeTimers()
  })

  afterEach(() => {
    app?.unmount()
    app = null
    lookup?.dispose()
    lookup = undefined
    vi.useRealTimers()
  })

  it('retries a 500 after five seconds and adds the returned name', async () => {
    const names = startLookup()
    const url = lookupUrl('directory-only')
    mocks.apiFetch
      .mockResolvedValueOnce(response(500))
      .mockResolvedValueOnce(response(200, [person('directory-only', true, 'Directory label')]))

    await names.request(['directory-only'])
    expect(lookupUrls()).toEqual([url])
    expect(names.nameOf('directory-only')).toBe('')
    await vi.advanceTimersByTimeAsync(4999)
    expect(lookupUrls()).toEqual([url])
    await vi.advanceTimersByTimeAsync(1)
    expect(lookupUrls()).toEqual([url, url])
    expect(names.nameOf('directory-only')).toBe('Directory label')
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each([
    ['a thrown fetch', () => mocks.apiFetch.mockRejectedValueOnce(new TypeError('Connection unavailable'))],
    ['a 429', () => mocks.apiFetch.mockResolvedValueOnce(response(429))],
    ['a 503', () => mocks.apiFetch.mockResolvedValueOnce(response(503))],
  ])('retries %s', async (_failure, failNextFetch) => {
    const names = startLookup()
    failNextFetch()
    await names.request(['blocked'])
    expect(lookupUrls()).toEqual([lookupUrl('blocked')])
    await vi.advanceTimersByTimeAsync(5000)
    expect(lookupUrls()).toEqual([lookupUrl('blocked'), lookupUrl('blocked')])
    expect(names.nameOf('blocked')).toBe(options[0].name)
  })

  it('stops after a 403 without leaving a retry timer', async () => {
    const names = startLookup()
    mocks.apiFetch.mockResolvedValueOnce(response(403))
    await names.request(['first'])
    expect(vi.getTimerCount()).toBe(0)
    await names.request(['second'])
    await vi.advanceTimersByTimeAsync(70_000)
    expect(lookupUrls()).toEqual([lookupUrl('first')])
  })

  it('cancels an armed retry on a 403 and leaves no timer when a pending failure arrives', async () => {
    const names = startLookup()
    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await names.request(['queued'])
    expect(vi.getTimerCount()).toBe(1)

    const late = deferred<Response>()
    mocks.apiFetch.mockReturnValueOnce(late.promise).mockResolvedValueOnce(response(403))
    const inFlight = names.request(['in-flight'])
    await names.request(['forbidden'])
    expect(vi.getTimerCount()).toBe(0)
    late.resolve(response(500))
    await inFlight
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(70_000)
    expect(lookupUrls()).toEqual([lookupUrl('queued'), lookupUrl('in-flight'), lookupUrl('forbidden')])
  })

  it.each([
    ['a 404', () => response(404)],
    ['a 422', () => response(422)],
    ['a malformed 200', () => response(200, [{}])],
    ['a missing organization', () => ({ status: 422, json: async () => ({ error: { code: 'ORG_MISSING' } }) }) as Response],
  ])('leaves ids available for an explicit request after %s without retrying', async (_failure, reply) => {
    const names = startLookup()
    mocks.apiFetch.mockResolvedValueOnce(reply())
    await names.request(['blocked'])
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(70_000)
    expect(lookupUrls()).toEqual([lookupUrl('blocked')])
    await names.request(['blocked'])
    expect(lookupUrls()).toEqual([lookupUrl('blocked'), lookupUrl('blocked')])
    expect(names.nameOf('blocked')).toBe(options[0].name)
  })

  it('sends at zero, five, twenty and sixty-five seconds and then waits for an explicit request', async () => {
    const names = startLookup()
    const url = lookupUrl('blocked')
    mocks.apiFetch.mockResolvedValue(response(500))

    await names.request(['blocked'])
    expect(lookupUrls()).toEqual([url])
    await vi.advanceTimersByTimeAsync(4999)
    expect(lookupUrls()).toEqual([url])
    await vi.advanceTimersByTimeAsync(1)
    expect(lookupUrls()).toEqual([url, url])
    await vi.advanceTimersByTimeAsync(14_999)
    expect(lookupUrls()).toEqual([url, url])
    await vi.advanceTimersByTimeAsync(1)
    expect(lookupUrls()).toEqual([url, url, url])
    await vi.advanceTimersByTimeAsync(44_999)
    expect(lookupUrls()).toEqual([url, url, url])
    await vi.advanceTimersByTimeAsync(1)
    expect(lookupUrls()).toEqual([url, url, url, url])
    await vi.advanceTimersByTimeAsync(600_000)
    expect(lookupUrls()).toEqual([url, url, url, url])

    await names.request([])
    await names.request(['blocked'])
    expect(lookupUrls()).toEqual([url, url, url, url, url])
    expect(vi.getTimerCount()).toBe(0)
  })

  it('keeps the retry step when fifty ids succeed and the remaining ten fail', async () => {
    const names = startLookup()
    const ids = Array.from({ length: 60 }, (_, index) => `person-${index}`)
    const firstPart = lookupUrl(...ids.slice(0, 50))
    const lastPart = lookupUrl(...ids.slice(50))
    mocks.apiFetch
      .mockResolvedValue(response(500))
      .mockResolvedValueOnce(response(500))
      .mockResolvedValueOnce(response(200, [person(ids[0], true, 'Directory label')]))

    await names.request(ids)
    expect(lookupUrls()).toEqual([firstPart])
    await vi.advanceTimersByTimeAsync(5000)
    expect(lookupUrls()).toEqual([firstPart, firstPart, lastPart])
    expect(names.nameOf(ids[0])).toBe('Directory label')
    await vi.advanceTimersByTimeAsync(5000)
    expect(lookupUrls()).toEqual([firstPart, firstPart, lastPart])
    await vi.advanceTimersByTimeAsync(10_000)
    expect(lookupUrls()).toEqual([firstPart, firstPart, lastPart, lastPart])
    await vi.advanceTimersByTimeAsync(45_000)
    expect(lookupUrls()).toEqual([firstPart, firstPart, lastPart, lastPart, lastPart])
    await vi.advanceTimersByTimeAsync(600_000)
    expect(lookupUrls()).toEqual([firstPart, firstPart, lastPart, lastPart, lastPart])
  })

  it('starts the next failure at five seconds after a fully successful retry', async () => {
    const names = startLookup()
    const first = lookupUrl('first')
    const second = lookupUrl('second')
    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await names.request(['first'])
    await vi.advanceTimersByTimeAsync(5000)
    expect(lookupUrls()).toEqual([first, first])

    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await names.request(['second'])
    await vi.advanceTimersByTimeAsync(4999)
    expect(lookupUrls()).toEqual([first, first, second])
    await vi.advanceTimersByTimeAsync(1)
    expect(lookupUrls()).toEqual([first, first, second, second])
  })

  it.each(['automatic', 'explicit'])('keeps the retry budget when an unrelated lookup succeeds during an %s retry', async (retrySource) => {
    const names = startLookup()
    const retriedUrl = lookupUrl('blocked')
    const unrelatedUrl = lookupUrl('allowed')
    const late = deferred<Response>()
    mocks.apiFetch
      .mockResolvedValue(response(500))
      .mockResolvedValueOnce(response(500))
      .mockReturnValueOnce(late.promise)
      .mockResolvedValueOnce(response())
    await names.request(['blocked'])

    const explicitRetry = retrySource === 'explicit' ? names.request(['blocked']) : undefined
    await vi.advanceTimersByTimeAsync(5000)
    expect(lookupUrls()).toEqual([retriedUrl, retriedUrl])
    await names.request(['allowed'])
    expect(names.nameOf('allowed')).toBe(options[1].name)
    late.resolve(response(500))
    await explicitRetry
    await flush()

    await vi.advanceTimersByTimeAsync(14_999)
    expect(lookupUrls()).toEqual([retriedUrl, retriedUrl, unrelatedUrl])
    await vi.advanceTimersByTimeAsync(1)
    expect(lookupUrls()).toEqual([retriedUrl, retriedUrl, unrelatedUrl, retriedUrl])
    await vi.advanceTimersByTimeAsync(45_000)
    expect(lookupUrls()).toEqual([retriedUrl, retriedUrl, unrelatedUrl, retriedUrl, retriedUrl])
    await vi.advanceTimersByTimeAsync(600_000)
    expect(lookupUrls()).toEqual([retriedUrl, retriedUrl, unrelatedUrl, retriedUrl, retriedUrl])
  })

  it.each([404, 422, 200])('cancels the queued retry after an explicit lookup returns a definitive %s failure', async (status) => {
    const names = startLookup()
    const url = lookupUrl('blocked')
    mocks.apiFetch.mockResolvedValueOnce(response(500)).mockResolvedValueOnce(response(status, [{}]))
    await names.request(['blocked'])
    expect(vi.getTimerCount()).toBe(1)

    await names.request(['blocked'])
    expect(lookupUrls()).toEqual([url, url])
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(5000)
    expect(lookupUrls()).toEqual([url, url])

    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await names.request(['blocked'])
    await vi.advanceTimersByTimeAsync(14_999)
    expect(lookupUrls()).toEqual([url, url, url])
    await vi.advanceTimersByTimeAsync(1)
    expect(lookupUrls()).toEqual([url, url, url, url])
    expect(names.nameOf('blocked')).toBe(options[0].name)
  })

  it('preserves the timer for other queued ids after a definitive explicit lookup failure', async () => {
    const names = startLookup()
    const first = lookupUrl('blocked')
    const second = lookupUrl('allowed')
    mocks.apiFetch
      .mockResolvedValueOnce(response(500))
      .mockResolvedValueOnce(response(500))
      .mockResolvedValueOnce(response(404))
    await names.request(['blocked'])
    await names.request(['allowed'])
    await names.request(['blocked'])
    expect(vi.getTimerCount()).toBe(1)

    await vi.advanceTimersByTimeAsync(5000)
    expect(lookupUrls()).toEqual([first, second, first, second])
    expect(names.nameOf('allowed')).toBe(options[1].name)
    expect(names.nameOf('blocked')).toBe('')
  })

  it('cancels the retry and resets the delay when an explicit request succeeds', async () => {
    const names = startLookup()
    const first = lookupUrl('first')
    const second = lookupUrl('second')
    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await names.request(['first'])
    expect(vi.getTimerCount()).toBe(1)
    await names.request(['first'])
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(5000)
    expect(lookupUrls()).toEqual([first, first])

    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await names.request(['second'])
    await vi.advanceTimersByTimeAsync(4999)
    expect(lookupUrls()).toEqual([first, first, second])
    await vi.advanceTimersByTimeAsync(1)
    expect(lookupUrls()).toEqual([first, first, second, second])
  })

  it('shares the first timer across failures and skips ids already requested again', async () => {
    const names = startLookup()
    const first = lookupUrl('first', 'second')
    const third = lookupUrl('third')
    mocks.apiFetch.mockResolvedValueOnce(response(500)).mockResolvedValueOnce(response(500))
    await names.request(['first', 'second'])
    await vi.advanceTimersByTimeAsync(1000)
    await names.request(['third'])
    expect(vi.getTimerCount()).toBe(1)

    await names.request(['second'])
    expect(vi.getTimerCount()).toBe(1)
    const late = deferred<Response>()
    mocks.apiFetch.mockReturnValueOnce(late.promise).mockResolvedValueOnce(response(500))
    const inFlight = names.request(['first'])
    await vi.advanceTimersByTimeAsync(3999)
    expect(lookupUrls()).toEqual([first, third, lookupUrl('second'), lookupUrl('first')])
    await vi.advanceTimersByTimeAsync(1)
    expect(lookupUrls()).toEqual([first, third, lookupUrl('second'), lookupUrl('first'), third])
    late.resolve(response(200, []))
    await inFlight
    await vi.advanceTimersByTimeAsync(14_999)
    expect(lookupUrls()).toEqual([first, third, lookupUrl('second'), lookupUrl('first'), third])
    await vi.advanceTimersByTimeAsync(1)
    expect(lookupUrls()).toEqual([first, third, lookupUrl('second'), lookupUrl('first'), third, third])
  })

  it('includes a new failure when the last retry timer is already armed', async () => {
    const names = startLookup()
    const first = lookupUrl('first')
    mocks.apiFetch.mockResolvedValue(response(500))
    await names.request(['first'])
    await vi.advanceTimersByTimeAsync(20_000)
    expect(lookupUrls()).toEqual([first, first, first])
    await names.request(['second'])
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(45_000)
    expect(lookupUrls()).toEqual([first, first, first, lookupUrl('second'), lookupUrl('first', 'second')])
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['forbidden', 'not_found', 'error'] as const)('drops a queued member lookup when the open task reloads as %s', async (kind) => {
    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await mount()
    expect(lookupUrls()).toEqual([taskMemberUrl])
    expect(vi.getTimerCount()).toBe(1)

    mocks.getTask.mockResolvedValueOnce({ kind })
    await refreshDetail()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(70_000)
    expect(lookupUrls()).toEqual([taskMemberUrl])
  })

  it('keeps a queued member lookup while the open task is still reloading', async () => {
    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await mount()
    mocks.getTask.mockReturnValueOnce(deferred<GetTaskResult>().promise)
    await refreshDetail()
    expect(mocks.getTask).toHaveBeenCalledTimes(2)

    await vi.advanceTimersByTimeAsync(4999)
    expect(lookupUrls()).toEqual([taskMemberUrl])
    await vi.advanceTimersByTimeAsync(1)
    expect(lookupUrls()).toEqual([taskMemberUrl, taskMemberUrl])
  })

  it('looks up the members again when the task is opened again after a failed reload', async () => {
    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await mount()
    mocks.getTask.mockResolvedValueOnce({ kind: 'forbidden' })
    await refreshDetail()

    mocks.getTask.mockResolvedValueOnce({ kind: 'ok', task: task({
      id: 'task-b', canEdit: false, assignees: [], followers: [],
    }) })
    await router.push('/tasks/task-b')
    await flush()
    expect(lookupUrls()).toEqual([taskMemberUrl])
    await router.push('/tasks/task-a')
    await flush()
    expect(lookupUrls()).toEqual([taskMemberUrl, taskMemberUrl])
    expect(marks()).toHaveLength(4)
  })

  it('sends no retry after the detail page unmounts', async () => {
    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await mount()
    expect(lookupUrls()).toEqual([taskMemberUrl])
    app!.unmount()
    app = null
    await vi.advanceTimersByTimeAsync(70_000)
    expect(lookupUrls()).toEqual([taskMemberUrl])
  })

  it('cancels the timer when a lookup is disposed', async () => {
    const names = startLookup()
    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await names.request(['blocked'])
    expect(vi.getTimerCount()).toBe(1)
    names.dispose()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(70_000)
    expect(lookupUrls()).toEqual([lookupUrl('blocked')])
  })

  it('clears the retry for old ids when moving to another task', async () => {
    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await mount()
    expect(lookupUrls()).toEqual([taskMemberUrl])

    mocks.getTask.mockResolvedValue({ kind: 'ok', task: task({
      id: 'task-b', assignees: [{ userId: 'new-assignee', completedAt: null }], followers: ['new-follower'],
    }) })
    mocks.getTaskPeople.mockResolvedValue({ kind: 'ok', people: new Map() })
    await router.push('/tasks/task-b')
    await flush()
    const current = lookupUrl('new-assignee', 'new-follower')
    expect(lookupUrls()).toEqual([taskMemberUrl, current])
    await vi.advanceTimersByTimeAsync(70_000)
    expect(lookupUrls()).toEqual([taskMemberUrl, current])
  })

  it('detects an unobserved identity switch when the timer fires without sending old ids', async () => {
    const onSwitch = vi.fn()
    const names = startLookup(onSwitch)
    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await names.request(['blocked'])
    expect(vi.getTimerCount()).toBe(1)
    mocks.identity = 'viewer-b'
    await vi.advanceTimersByTimeAsync(70_000)
    expect(onSwitch).toHaveBeenCalledTimes(1)
    expect(names.identitySwitches()).toBe(1)
    expect(lookupUrls()).toEqual([lookupUrl('blocked')])
    expect(vi.getTimerCount()).toBe(0)
  })

  it.each(['clear', 'identity switch'])('cancels the old timer and resets the delay after %s', async (event) => {
    const names = startLookup()
    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await names.request(['former'])
    expect(vi.getTimerCount()).toBe(1)
    if (event === 'clear') names.clear()
    else await switchLookupIdentity()
    expect(vi.getTimerCount()).toBe(0)

    mocks.apiFetch.mockResolvedValueOnce(response(500))
    await names.request(['current'])
    await vi.advanceTimersByTimeAsync(5000)
    expect(lookupUrls()).toEqual([lookupUrl('former'), lookupUrl('current'), lookupUrl('current')])
  })

  it.each(['clear', 'disposal', 'identity switch'])('drops a retry answer that lands after %s', async (event) => {
    const names = startLookup()
    const late = deferred<Response>()
    mocks.apiFetch.mockResolvedValueOnce(response(500)).mockReturnValueOnce(late.promise)
    await names.request(['blocked'])
    await vi.advanceTimersByTimeAsync(5000)
    expect(lookupUrls()).toEqual([lookupUrl('blocked'), lookupUrl('blocked')])
    if (event === 'clear') names.clear()
    else if (event === 'disposal') names.dispose()
    else await switchLookupIdentity()
    late.resolve(response())
    await flush()
    expect(names.nameOf('blocked')).toBe('')
    expect([...names.taskAccess.value]).toEqual([])
  })
})

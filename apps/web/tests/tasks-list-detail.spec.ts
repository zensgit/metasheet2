import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App as VueApp } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'

/**
 * M4 FE-5 — the list page `/task-lists/:id` (TaskListView.vue; docs/development/task-m4-frontend-
 * design-20261007.md §2.1, §2.4, §4.0, §4.2, §5.1, §10.1).
 *
 * Backend: the list routes (`GET` / `PATCH /api/task-lists/:id`, `…/archive`, `…/unarchive`,
 * `…/events`, PR-3a S5) and the item routes (`GET` / `POST …/items`, `DELETE …/items/:taskId`,
 * PR-3a S7) are built on the PR-3a branch, not on main; the page is shown to survive a backend
 * without the item routes (one that answers them 404).
 *
 * Mock face: `apiFetch` plays the backend by path over a small in-memory state (writes change what
 * the next read returns), so the REAL tasksApi client builds every request and parses every answer —
 * request bodies are asserted as the client serialized them. Also mocked: `loadTasksContext`,
 * `notifyTasksChanged` (the badge bus, which no list write may touch), `useAuth` (the viewer's own
 * id) and `useLocale` (ZH). The lists bus is the real module; cells subscribe a spy to it. The
 * router is real: `/task-lists/:id` on TaskListView (the instance is reused across ids), `/tasks` and
 * `/tasks/:id` on a stand-in page.
 */

const h_ = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  loadTasksContext: vi.fn(),
  rememberTaskListOrigin: vi.fn(),
  notifyTasksChanged: vi.fn(),
  getCurrentUserId: vi.fn(),
  /** `GET /api/task-lists/:id` (decoded id) -> the response, or a promise of it. */
  listReply: vi.fn(),
  /** `PATCH /api/task-lists/:id` (id, serialized body). */
  renameReply: vi.fn(),
  /** `POST /api/task-lists/:id/archive` (id). */
  archiveReply: vi.fn(),
  /** `POST /api/task-lists/:id/unarchive` (id). */
  unarchiveReply: vi.fn(),
  /** `GET /api/task-lists/:id/items?…` (id, query). */
  itemsReply: vi.fn(),
  /** `POST /api/task-lists/:id/items` (id, serialized body). */
  addItemReply: vi.fn(),
  /** `DELETE /api/task-lists/:id/items/:taskId` (id, task id). */
  removeItemReply: vi.fn(),
  /** `GET /api/task-lists/:id/events?…` (id, query). */
  eventsReply: vi.fn(),
  /** `GET /api/tasks?view=&status=&q=` (view, status, q) -> the response; an empty page by default. */
  tasksReply: vi.fn(),
  createReply: vi.fn(),
  /** `GET /api/tasks/people?…` (query): the people lookup that names the activity's actors. */
  peopleReply: vi.fn(),
}))

vi.mock('../src/utils/api', () => ({
  apiFetch: h_.apiFetch,
  // No org header: the account-switch cells compare the token's subject.
  authHeaders: () => ({}),
}))

vi.mock('../src/tasks/tasksContext', () => ({
  loadTasksContext: h_.loadTasksContext,
}))

vi.mock('../src/tasks/taskListReturn', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/tasks/taskListReturn')>()
  return { ...actual, rememberTaskListOrigin: h_.rememberTaskListOrigin.mockImplementation(actual.rememberTaskListOrigin) }
})

vi.mock('../src/tasks/tasksBadgeBus', () => ({
  notifyTasksChanged: h_.notifyTasksChanged,
  onTasksChanged: () => () => undefined,
}))

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ getCurrentUserId: h_.getCurrentUserId }),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref('zh-CN'),
    isZh: ref(true),
    setLocale: vi.fn(),
  }),
}))

import TaskListView from '../src/views/tasks/TaskListView.vue'
import * as tasksApi from '../src/tasks/tasksApi'
import { onListsChanged } from '../src/tasks/tasksListsBus'
import { formatViewerInstant } from '../src/tasks/tasksDateDisplay'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { TASKS_ZH } from '../src/tasks/labels'
import { sortTasksByDue } from '../src/tasks/tasksDueOrder'
import { installTaskListReturn } from '../src/tasks/taskListReturn'

// ---------------------------------------------------------------------------------------------
// Fixtures and the fake backend
// ---------------------------------------------------------------------------------------------

function listBody(id: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    name: `Name-${id}`,
    createdBy: 'u1',
    ownerId: 'u1',
    archivedAt: null,
    createdAt: '2031-01-01T00:00:00.000Z',
    updatedAt: '2031-01-01T00:00:00.000Z',
    myRole: 'owner',
    ...over,
  }
}

function item(id: string, title: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, title, status: 'open', completion_mode: 'all', created_by: 'u1', due_at: null, ...over }
}

function event(id: string, eventType: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  return { id, listId: 'tl_1', actorId: 'u1', eventType, payload: {}, occurredAt: '2031-03-01T08:00:00.000Z', ...over }
}

/** What the fake backend holds; writes change it, so a re-read shows the write. */
let lists: Record<string, Record<string, unknown>> = {}
let items: Record<string, Array<Record<string, unknown>>> = {}
let events: Record<string, Array<Record<string, unknown>>> = {}

function page(all: Array<Record<string, unknown>>, query: string): Response {
  const offset = Number(new URLSearchParams(query).get('offset'))
  return jsonResponse(200, { items: all.slice(offset, offset + 100), total: all.length })
}

function jsonResponse(status: number, body: unknown): Response {
  return { status, json: async () => body } as unknown as Response
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolveFn!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolveFn = res
  })
  return { promise, resolve: resolveFn }
}

const NOT_FOUND = () => jsonResponse(404, { error: { code: 'NOT_FOUND' } })

type FetchInit = { method?: string; body?: string } | undefined

/** Requests the fake backend has no route for. Checked empty after every cell. */
let unexpected: string[] = []

async function fakeFetch(path: string, init?: FetchInit): Promise<Response> {
  const method = init?.method ?? 'GET'
  const [pathname, query = ''] = path.split('?')
  let match: RegExpExecArray | null
  if ((match = /^\/api\/task-lists\/([^/]+)$/.exec(pathname))) {
    const id = decodeURIComponent(match[1])
    if (method === 'GET') return h_.listReply(id)
    if (method === 'PATCH') return h_.renameReply(id, init?.body)
  }
  if (method === 'POST' && (match = /^\/api\/task-lists\/([^/]+)\/archive$/.exec(pathname))) return h_.archiveReply(decodeURIComponent(match[1]))
  if (method === 'POST' && (match = /^\/api\/task-lists\/([^/]+)\/unarchive$/.exec(pathname))) return h_.unarchiveReply(decodeURIComponent(match[1]))
  if ((match = /^\/api\/task-lists\/([^/]+)\/items$/.exec(pathname))) {
    const id = decodeURIComponent(match[1])
    if (method === 'GET') return h_.itemsReply(id, query)
    if (method === 'POST') return h_.addItemReply(id, init?.body)
  }
  if (method === 'DELETE' && (match = /^\/api\/task-lists\/([^/]+)\/items\/([^/]+)$/.exec(pathname))) {
    return h_.removeItemReply(decodeURIComponent(match[1]), decodeURIComponent(match[2]))
  }
  if (method === 'GET' && (match = /^\/api\/task-lists\/([^/]+)\/events$/.exec(pathname))) return h_.eventsReply(decodeURIComponent(match[1]), query)
  // The people lookup that names the activity's actors (`h_.peopleReply`; names nobody by default).
  if (method === 'GET' && pathname === '/api/tasks/people') return h_.peopleReply(query)
  // M4 FE-7: the grouping board's two reads — a list with no custom groups and no placements yet
  // (tasks-groups.spec.ts covers the board itself).
  if (method === 'GET' && (match = /^\/api\/task-lists\/([^/]+)\/groups$/.exec(pathname))) {
    return page([{ id: `tg_${decodeURIComponent(match[1])}`, scope: 'list', name: '默认分组', position: 0, isDefault: true }], query)
  }
  if (method === 'GET' && /^\/api\/task-lists\/[^/]+\/group-items$/.test(pathname)) return page([], query)
  // The task picker's search.
  if (method === 'POST' && pathname === '/api/tasks') return h_.createReply(init?.body)
  if (method === 'GET' && pathname === '/api/tasks') {
    const params = new URLSearchParams(query)
    return h_.tasksReply(params.get('view'), params.get('status'), params.get('q'), {
      cursor: params.get('cursor'),
      offset: params.get('offset') === null ? null : Number(params.get('offset')),
    })
  }
  unexpected.push(`${method} ${path}`)
  return jsonResponse(599, {})
}

function fetchCalls(): Array<[string, FetchInit]> {
  return h_.apiFetch.mock.calls as Array<[string, FetchInit]>
}

function requests(method: string, path: string): Array<[string, FetchInit]> {
  return fetchCalls().filter(([p, init]) => p === path && (init?.method ?? 'GET') === method)
}

function listReads(id = 'tl_1'): number {
  return requests('GET', `/api/task-lists/${id}`).length
}

function itemReads(id = 'tl_1'): number {
  return fetchCalls().filter(([p, init]) => p.startsWith(`/api/task-lists/${id}/items?`) && (init?.method ?? 'GET') === 'GET').length
}

/** Every write request the client sent. */
function writes(): Array<[string, FetchInit]> {
  return fetchCalls().filter(([, init]) => (init?.method ?? 'GET') !== 'GET')
}

// ---------------------------------------------------------------------------------------------
// Mount helpers
// ---------------------------------------------------------------------------------------------

let app: VueApp<Element> | null = null
let container: HTMLDivElement | null = null
let router: Router | null = null
const busListeners: Array<() => void> = []

async function flush(cycles = 12): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

const OtherPage = defineComponent({
  name: 'OtherPage',
  render: () => h('p', { 'data-testid': 'other-page' }, 'other page'),
})

async function mountAt(path: string): Promise<HTMLElement> {
  router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/tasks', component: OtherPage },
      { path: '/tasks/:id', name: 'task-detail', component: OtherPage },
      { path: '/task-lists/:id', name: 'task-list-detail', component: TaskListView },
    ],
  })
  const RootShell = { name: 'RootShell', render: () => h(RouterView) }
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

async function go(path: string): Promise<void> {
  await router!.push(path)
  await flush()
}

function watchBus(): ReturnType<typeof vi.fn> {
  const spy = vi.fn()
  busListeners.push(onListsChanged(spy))
  return spy
}

function shown(el: HTMLElement, testid: string): HTMLElement | null {
  return el.querySelector(`[data-testid="${testid}"]`)
}

function shownAll(el: HTMLElement, testid: string): HTMLElement[] {
  return Array.from(el.querySelectorAll(`[data-testid="${testid}"]`))
}

function must(el: HTMLElement, testid: string): HTMLElement {
  const found = shown(el, testid)
  expect(found, `expected [data-testid="${testid}"]`).toBeTruthy()
  return found as HTMLElement
}

function text(el: HTMLElement, testid: string): string {
  return must(el, testid).textContent?.trim() ?? ''
}

function disabled(el: HTMLElement, testid: string): boolean {
  return (must(el, testid) as HTMLButtonElement | HTMLInputElement).disabled
}

async function click(el: HTMLElement, testid: string): Promise<void> {
  ;(must(el, testid) as HTMLButtonElement).click()
  await flush()
}

async function typeInto(el: HTMLElement, testid: string, value: string): Promise<void> {
  const input = must(el, testid) as HTMLInputElement
  input.value = value
  input.dispatchEvent(new Event('input'))
  await flush()
}

/** Submits a form the way Enter does; also reaches the handler while its button is disabled. */
async function submit(el: HTMLElement, testid: string): Promise<void> {
  must(el, testid).dispatchEvent(new Event('submit', { cancelable: true }))
  await flush()
}

async function rename(el: HTMLElement, value: string): Promise<void> {
  await click(el, 'tasks-list-detail-rename')
  await typeInto(el, 'tasks-list-detail-rename-input', value)
  await submit(el, 'tasks-list-detail-rename-form')
}

async function addTask(el: HTMLElement, value: string): Promise<void> {
  await typeInto(el, 'tasks-list-detail-add-task-input', value)
  await submit(el, 'tasks-list-detail-add-task-form')
}

/** The rows of the items section as `[task id, title]`. */
function itemRows(el: HTMLElement): Array<[string, string]> {
  return shownAll(el, 'tasks-list-detail-item').map((row) => [
    row.getAttribute('data-task-id') ?? '',
    row.querySelector('[data-testid="tasks-list-detail-item-link"]')?.textContent?.trim() ?? '',
  ])
}

/** The activity panel is open only while its body is mounted and the toggle says so. */
function eventsPanelOpen(el: HTMLElement): boolean {
  return shown(el, 'tasks-list-detail-events') !== null
    && shown(el, 'tasks-list-detail-events-toggle')?.getAttribute('aria-expanded') === 'true'
}

/** Which write controls the page shows. */
function controls(el: HTMLElement): Record<string, boolean> {
  return {
    rename: shown(el, 'tasks-list-detail-rename') !== null,
    archive: shown(el, 'tasks-list-detail-archive') !== null,
    unarchive: shown(el, 'tasks-list-detail-unarchive') !== null,
    addTask: shown(el, 'tasks-list-detail-add-task-form') !== null,
    removeTask: shown(el, 'tasks-list-detail-item-remove') !== null,
  }
}

beforeEach(() => {
  unexpected = []
  lists = {
    tl_1: listBody('tl_1', { name: 'Groceries' }),
    tl_2: listBody('tl_2', { name: 'Chores' }),
  }
  items = {
    tl_1: [item('t1', 'Task One', { due_at: '2031-03-15T02:00:00.000Z' }), item('t2', 'Task Two', { status: 'done' })],
    tl_2: [item('t3', 'Task Three')],
  }
  events = { tl_1: [], tl_2: [] }
  h_.apiFetch.mockReset().mockImplementation(fakeFetch)
  h_.loadTasksContext.mockReset().mockResolvedValue({ state: 'ready', orgId: 'org1' })
  h_.notifyTasksChanged.mockReset()
  h_.createReply.mockReset().mockImplementation(() => jsonResponse(200, { id: 'fresh-task', version: 1 }))
  h_.getCurrentUserId.mockReset().mockResolvedValue('u1')
  h_.listReply.mockReset().mockImplementation((id: string) => (lists[id] ? jsonResponse(200, lists[id]) : NOT_FOUND()))
  h_.renameReply.mockReset().mockImplementation((id: string, body: string) => {
    lists[id] = { ...lists[id], name: JSON.parse(body).name, updatedAt: '2031-02-01T00:00:00.000Z' }
    return jsonResponse(200, lists[id])
  })
  h_.archiveReply.mockReset().mockImplementation((id: string) => {
    lists[id] = { ...lists[id], archivedAt: '2031-02-01T00:00:00.000Z' }
    return jsonResponse(200, lists[id])
  })
  h_.unarchiveReply.mockReset().mockImplementation((id: string) => {
    lists[id] = { ...lists[id], archivedAt: null }
    return jsonResponse(200, lists[id])
  })
  h_.itemsReply.mockReset().mockImplementation((id: string, query: string) => page(items[id] ?? [], query))
  h_.addItemReply.mockReset().mockImplementation((id: string, body: string) => {
    const taskId = JSON.parse(body).taskId as string
    items[id] = [...(items[id] ?? []), item(taskId, `Title-${taskId}`)]
    return jsonResponse(200, { listId: id, taskId })
  })
  h_.removeItemReply.mockReset().mockImplementation((id: string, taskId: string) => {
    items[id] = (items[id] ?? []).filter((row) => row.id !== taskId)
    return jsonResponse(200, { listId: id, taskId })
  })
  h_.eventsReply.mockReset().mockImplementation((id: string, query: string) => page(events[id] ?? [], query))
  h_.tasksReply.mockReset().mockImplementation(() => jsonResponse(200, { items: [], total: 0 }))
  h_.peopleReply.mockReset().mockImplementation(() => jsonResponse(200, { items: [], truncated: false }))
})

afterEach(() => {
  while (busListeners.length > 0) busListeners.pop()!()
  app?.unmount()
  container?.remove()
  app = null
  container = null
  router = null
  expect(unexpected).toEqual([])
})

// ---------------------------------------------------------------------------------------------
// Context and page states
// ---------------------------------------------------------------------------------------------

describe('list page — context and page states', () => {
  it.each(['notified', 'silent'] as const)('a %s account change discards late list details and items and reads the new role', async (change) => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'list-reader-a')
    try {
      const oldList = deferred<Response>()
      const oldItems = deferred<Response>()
      const oldUser = deferred<string>()
      h_.getCurrentUserId.mockReturnValueOnce(oldUser.promise).mockResolvedValue('new-reader')
      h_.listReply.mockReturnValueOnce(oldList.promise)
      h_.itemsReply.mockReturnValueOnce(oldItems.promise)
      const el = await mountAt('/task-lists/tl_1')
      lists.tl_1 = listBody('tl_1', { name: 'New account list', myRole: 'read' })
      items.tl_1 = [item('new-task', 'New account task')]
      localStorage.setItem('auth_token', 'list-reader-b')
      if (change === 'notified') window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
      oldItems.resolve(jsonResponse(200, { items: [item('old-task', 'Private old task', { due_date: '2000-01-01', due_time: null, time_zone: 'UTC' })], total: 1 }))
      await flush()
      oldList.resolve(jsonResponse(200, listBody('tl_1', { name: 'Private old list', myRole: 'owner' })))
      oldUser.resolve('u1')
      await flush()

      expect(listReads()).toBe(2)
      expect(itemReads()).toBe(2)
      expect(text(el, 'tasks-list-detail-title')).toBe('New account list')
      expect(itemRows(el)).toEqual([['new-task', 'New account task']])
      expect(shown(el, 'tasks-list-detail-role')?.dataset.role).toBe('read')
      expect(shown(el, 'tasks-list-detail-rename')).toBeNull()
      expect(shown(el, 'tasks-list-detail-archive')).toBeNull()
      expect(h_.getCurrentUserId).toHaveBeenLastCalledWith(false, { revalidate: true })
      expect(el.textContent).not.toContain('Private old')
      expect(shown(el, 'tasks-list-detail-item-due')).toBeNull()
      expect(shown(el, 'tasks-list-detail-item-overdue')).toBeNull()
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('shows loading while the context read is in flight, and reads nothing else yet', async () => {
    const context = deferred<unknown>()
    h_.loadTasksContext.mockReturnValue(context.promise)
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, 'tasks-list-detail-loading')).toBe('加载中…')
    expect(fetchCalls()).toEqual([])
    context.resolve({ state: 'ready', orgId: 'org1' })
    await flush()
    expect(text(el, 'tasks-list-detail-title')).toBe('Groceries')
  })

  it.each([
    ['org_missing', 'tasks-view-org-missing', '请先选择一个组织后再查看任务'],
    ['unavailable', 'tasks-view-unavailable', '任务功能未启用或当前服务不支持'],
    ['forbidden', 'tasks-view-forbidden', '您没有权限查看任务'],
    ['error', 'tasks-view-error', '加载任务时出现错误，请稍后重试'],
  ] as const)('context %s renders the TasksView block and sends no list request', async (state, testid, copy) => {
    h_.loadTasksContext.mockResolvedValue({ state })
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, testid)).toBe(copy)
    expect(shown(el, 'tasks-list-detail')).toBeNull()
    expect(fetchCalls()).toEqual([])
  })

  it('ok: the name heads the page, with my role; the list and its items were read once each, in parallel', async () => {
    const list = deferred<Response>()
    const rows = deferred<Response>()
    h_.listReply.mockImplementation(() => list.promise)
    h_.itemsReply.mockImplementation(() => rows.promise)
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, 'tasks-list-detail-loading')).toBe('加载中…')
    expect(text(el, 'tasks-list-detail-title')).toBe('任务清单')
    // Both requests are out before either answers.
    expect(listReads()).toBe(1)
    expect(itemReads()).toBe(1)
    list.resolve(jsonResponse(200, lists.tl_1))
    rows.resolve(page(items.tl_1, 'offset=0'))
    await flush()
    expect(text(el, 'tasks-list-detail-title')).toBe('Groceries')
    expect(text(el, 'tasks-list-detail-role')).toBe('我的角色：所有者')
    expect(shown(el, 'tasks-list-detail-archived')).toBeNull()
    expect(requests('GET', '/api/task-lists/tl_1/items?limit=100&offset=0')).toHaveLength(1)
  })

  it('not_found on a 404: its own copy and test id, no controls, no items section', async () => {
    h_.listReply.mockImplementation(NOT_FOUND)
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, 'tasks-list-detail-not-found')).toBe('清单不存在或你不是成员')
    expect(shown(el, 'tasks-list-detail-forbidden')).toBeNull()
    expect(shown(el, 'tasks-list-detail')).toBeNull()
    expect(text(el, 'tasks-list-detail-title')).toBe('任务清单')
  })

  it('forbidden on a 403: its own copy and test id, told apart from not_found', async () => {
    h_.listReply.mockImplementation(() => jsonResponse(403, { error: 'Insufficient permissions' }))
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, 'tasks-list-detail-forbidden')).toBe('您没有权限查看此清单')
    expect(shown(el, 'tasks-list-detail-not-found')).toBeNull()
    expect(shown(el, 'tasks-list-detail')).toBeNull()
  })

  it.each([
    ['a 500', () => jsonResponse(500, {})],
    ['a malformed 200', () => jsonResponse(200, { id: 'tl_1', name: 'x' })],
    ['a closed-set role the client does not know', () => jsonResponse(200, listBody('tl_1', { myRole: 'admin' }))],
    ['a transport failure', () => Promise.reject(new Error('offline'))],
  ] as const)('error on %s', async (_label, reply) => {
    h_.listReply.mockImplementation(reply)
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, 'tasks-list-detail-error')).toBe('加载清单失败，请稍后重试')
    expect(must(el, 'tasks-list-detail-error').getAttribute('role')).toBe('alert')
    expect(shown(el, 'tasks-list-detail-not-found')).toBeNull()
  })

  it.each(['..', '%2E%2E', '.', '%2E'])('an id that is not a safe path segment (%s) is not_found and never reaches the transport', async (segment) => {
    const el = await mountAt(`/task-lists/${segment}`)
    must(el, 'tasks-list-detail-not-found')
    expect(fetchCalls().filter(([path]) => path.startsWith('/api/task-lists'))).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------
// Items (PR-3a S7)
// ---------------------------------------------------------------------------------------------

describe('list page — items', () => {
  it.each([
    [503, 'error', 'stay'], [403, 'forbidden', 'stay'], [404, 'not-found', 'stay'],
    [503, 'error', 'back link'], [403, 'forbidden', 'removed row'], [404, 'not-found', 'unfocused'],
  ] as const)('focuses the title only if focus stayed on refresh when the list read fails (%s, %s, %s)', async (status, state, move) => {
    const el = await mountAt('/task-lists/tl_1')
    const list = deferred<Response>()
    h_.listReply.mockReturnValueOnce(list.promise)
    items.tl_1 = [item('new', 'New row')]
    const refresh = must(el, 'tasks-groups-refresh')
    const back = must(el, 'tasks-list-detail-back-link')
    if (move !== 'unfocused') refresh.focus()
    refresh.click()
    await flush()
    expect(itemRows(el)).toEqual([['new', 'New row']])
    expect(disabled(el, 'tasks-groups-refresh')).toBe(true)
    refresh.blur()
    if (move === 'back link') back.focus()
    if (move === 'removed row') must(el, 'tasks-list-detail-item-link').focus()

    list.resolve(jsonResponse(status, {}))
    await flush()
    must(el, `tasks-list-detail-${state}`)
    expect(refresh.isConnected).toBe(false)
    expect(document.activeElement).toBe(
      move === 'stay' ? must(el, 'tasks-list-detail-title') : move === 'back link' ? back : document.body,
    )
  })

  it.each(['stay', 'back link', 'removed row', 'unfocused'] as const)(
    'focuses the title after a 503 removes the board only if focus stayed on refresh (%s)',
    async (move) => {
      const el = await mountAt('/task-lists/tl_1')
      const rows = deferred<Response>()
      h_.itemsReply.mockReturnValueOnce(rows.promise)
      const refresh = must(el, 'tasks-groups-refresh')
      const back = must(el, 'tasks-list-detail-back-link')
      if (move !== 'unfocused') refresh.focus()
      refresh.click()
      await flush()
      expect(disabled(el, 'tasks-groups-refresh')).toBe(true)
      // jsdom keeps focus on a disabled button until it is blurred.
      refresh.blur()
      if (move === 'back link') back.focus()
      if (move === 'removed row') must(el, 'tasks-list-detail-item-link').focus()

      rows.resolve(jsonResponse(503, {}))
      await flush()
      must(el, 'tasks-list-detail-items-unavailable')
      expect(refresh.isConnected).toBe(false)
      expect(document.activeElement).toBe(
        move === 'stay' ? must(el, 'tasks-list-detail-title') : move === 'back link' ? back : document.body,
      )
    },
  )

  it('marks a timed row overdue when its deadline passes while the named list stays open', async () => {
    vi.useFakeTimers()
    const timeout = vi.spyOn(globalThis, 'setTimeout')
    try {
      vi.setSystemTime(new Date('2026-12-02T00:00:00.000Z'))
      items.tl_1 = [item('t1', 'Soon', {
        due_date: '2026-12-02',
        due_time: '00:01:30',
        due_at: '2026-12-02T00:01:30.000Z',
        time_zone: 'UTC',
      })]
      const el = await mountAt('/task-lists/tl_1')
      expect(shown(el, 'tasks-list-detail-item-overdue')).toBeNull()
      expect(timeout).toHaveBeenCalledWith(expect.any(Function), 60_000)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(shown(el, 'tasks-list-detail-item-overdue')).toBeNull()
      expect(timeout).toHaveBeenCalledWith(expect.any(Function), 30_001)
      await click(el, 'tasks-list-summary-overdue')
      expect(text(el, 'tasks-list-summary-overdue')).toBe('其中逾期 0')
      expect(itemRows(el)).toEqual([])
      await vi.advanceTimersByTimeAsync(30_000)
      expect(shown(el, 'tasks-list-detail-item-overdue')).toBeNull()
      await vi.advanceTimersByTimeAsync(1)
      expect(text(el, 'tasks-list-summary-overdue')).toBe('其中逾期 1')
      expect(shown(el, 'tasks-list-detail-item-overdue')?.textContent).toBe('已逾期')
    } finally {
      timeout.mockRestore()
      vi.useRealTimers()
    }
  })

  it('shows an overdue floating date only on the open named-list item', async () => {
    const date = { due_date: '2000-01-01', due_time: null, due_at: null, time_zone: 'Pacific/Kiritimati' }
    items.tl_1 = [item('t1', 'Old', date), item('t2', 'Done', { ...date, status: 'done' }), item('t3', 'Undated')]
    const el = await mountAt('/task-lists/tl_1')
    const rows = shownAll(el, 'tasks-list-detail-item')
    expect(rows.map((row) => row.querySelector('[data-testid="tasks-list-detail-item-overdue"]')?.textContent ?? null)).toEqual(['已逾期', null, null])
    expect(rows.map((row) => row.querySelector('[data-testid="tasks-list-detail-item-due"]')?.textContent ?? null)).toEqual(['2000-01-01', '2000-01-01', null])
  })

  it('swaps which open named-list row is overdue on quiet refresh and keeps both rows when the overdue set stays the same size', async () => {
    const overdue = { due_date: '2000-01-01', due_time: null, due_at: null, time_zone: 'UTC' }
    const scheduled = { due_date: '2099-01-01', due_time: null, due_at: null, time_zone: 'UTC' }
    items.tl_1 = [item('t1', 'Alpha', overdue), item('t2', 'Beta', scheduled)]
    const el = await mountAt('/task-lists/tl_1')
    const overdueByTask = () => shownAll(el, 'tasks-list-detail-item').map((row) => [
      row.getAttribute('data-task-id'),
      row.querySelector('[data-testid="tasks-list-detail-item-overdue"]')?.textContent ?? null,
    ])
    expect(itemRows(el)).toEqual([['t1', 'Alpha'], ['t2', 'Beta']])
    expect(overdueByTask()).toEqual([['t1', '已逾期'], ['t2', null]])
    const itemsReply = deferred<Response>()
    const listReply = deferred<Response>()
    h_.itemsReply.mockImplementationOnce(() => itemsReply.promise)
    h_.listReply.mockImplementationOnce(() => listReply.promise)
    items.tl_1 = [item('t1', 'Alpha', scheduled), item('t2', 'Beta', overdue)]
    must(el, 'tasks-groups-refresh').click()
    await flush()
    expect(itemRows(el)).toEqual([['t1', 'Alpha'], ['t2', 'Beta']])
    expect(overdueByTask()).toEqual([['t1', '已逾期'], ['t2', null]])
    expect(shown(el, 'tasks-list-detail-loading')).toBeNull()
    expect(shown(el, 'tasks-list-detail-items-loading')).toBeNull()
    itemsReply.resolve(page(items.tl_1, 'offset=0'))
    listReply.resolve(jsonResponse(200, lists.tl_1))
    await flush()
    expect(itemRows(el)).toEqual([['t1', 'Alpha'], ['t2', 'Beta']])
    expect(overdueByTask()).toEqual([['t1', null], ['t2', '已逾期']])
    expect(shown(el, 'tasks-list-detail-items-loading')).toBeNull()
  })

  it('shows the returned subtask counts on the matching list item without reading the task', async () => {
    items.tl_1 = [
      item('p', 'Parent', { due_date: '2000-01-01', due_time: null, due_at: '2000-01-01T23:59:59.999Z', time_zone: 'UTC', subtask_progress: { done: 0, total: 2 } }),
      item('leaf', 'Leaf', { subtask_progress: { done: 0, total: 0 } }),
      item('legacy', 'Legacy'),
    ]
    const el = await mountAt('/task-lists/tl_1')
    const rows = shownAll(el, 'tasks-list-detail-item')
    expect(rows.map((row) => shown(row, 'task-subtask-progress')?.textContent?.trim() ?? null)).toEqual(['子任务已完成 0/2', null, null])
    expect(requests('GET', '/api/tasks/p')).toHaveLength(0)
    expect(rows[0].querySelectorAll('[data-testid="tasks-list-detail-item-due"]')).toHaveLength(1)
    expect(shown(rows[0], 'tasks-list-detail-item-due')?.textContent).toBe('2000-01-01')
    expect(shown(rows[0], 'tasks-list-detail-item-overdue')?.textContent).toBe('已逾期')
  })

  it('rows link to the task page and show status and the due instant', async () => {
    const el = await mountAt('/task-lists/tl_1')
    expect(itemRows(el)).toEqual([
      ['t1', 'Task One'],
      ['t2', 'Task Two'],
    ])
    expect(shownAll(el, 'tasks-list-detail-item-link').map((link) => link.getAttribute('href'))).toEqual(['/tasks/t1', '/tasks/t2'])
    expect(shownAll(el, 'tasks-list-detail-item-status').map((node) => node.textContent?.trim())).toEqual(['进行中', '已完成'])
    expect(text(el, 'tasks-list-detail-item-due')).toBe(formatViewerInstant('2031-03-15T02:00:00.000Z', undefined, 'zh-CN'))
    expect(shownAll(el, 'tasks-list-detail-item-due')).toHaveLength(1)
  })

  it('a late list-items response cannot reveal the old reader’s subtask count', async () => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'old-progress-reader')
    try {
      const response = deferred<Response>()
      h_.itemsReply.mockReturnValueOnce(response.promise)
        .mockReturnValueOnce(jsonResponse(200, { items: [item('new', 'New parent', { subtask_progress: { done: 0, total: 2 } })], total: 1 }))
      const el = await mountAt('/task-lists/tl_1')
      localStorage.setItem('auth_token', 'new-progress-reader')
      response.resolve(jsonResponse(200, {
        items: [item('p', 'Parent', { subtask_progress: { done: 1, total: 3 } })], total: 1,
      }))
      await vi.waitFor(() => expect(itemRows(el)).toEqual([['new', 'New parent']]))
      expect(shownAll(el, 'task-subtask-progress').map((node) => node.textContent?.trim())).toEqual(['子任务已完成 0/2'])
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('opening a task from a row sends no list read for the task id (the list page does not take it as a list id)', async () => {
    const el = await mountAt('/task-lists/tl_1')
    const before = fetchCalls().length
    await go(must(el, 'tasks-list-detail-item-link').getAttribute('href') as string)
    await flush()
    must(el, 'other-page')
    expect(fetchCalls().slice(before)).toEqual([])
  })

  it('empty: its own copy, and the add form still shows', async () => {
    items.tl_1 = []
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, 'tasks-list-detail-items-empty')).toBe('清单中还没有任务')
    must(el, 'tasks-list-detail-add-task-form')
  })

  it('a 404 on the items read (no item routes yet) keeps the page: header and controls stay, the items are unavailable', async () => {
    h_.itemsReply.mockImplementation(NOT_FOUND)
    const el = await mountAt('/task-lists/tl_1')
    must(el, 'tasks-list-detail')
    expect(shown(el, 'tasks-list-detail-not-found')).toBeNull()
    expect(text(el, 'tasks-list-detail-title')).toBe('Groceries')
    expect(text(el, 'tasks-list-detail-items-unavailable')).toBe('暂时无法读取清单中的任务')
    must(el, 'tasks-list-detail-rename')
    must(el, 'tasks-list-detail-archive')
    expect(shown(el, 'tasks-list-detail-add-task-form')).toBeNull()
  })

  it.each([
    ['a 500', () => jsonResponse(500, {})],
    ['a 403', () => jsonResponse(403, { error: 'Insufficient permissions' })],
    ['a malformed row', () => jsonResponse(200, { items: [{ id: 't1' }], total: 1 })],
  ] as const)('%s on the items read: the items are unavailable, the page stays', async (_label, reply) => {
    h_.itemsReply.mockImplementation(reply)
    const el = await mountAt('/task-lists/tl_1')
    must(el, 'tasks-list-detail-items-unavailable')
    must(el, 'tasks-list-detail-rename')
  })

  it('the degraded no-org body on the items read switches to the org guidance block', async () => {
    h_.itemsReply.mockImplementation(() => jsonResponse(200, { items: [], degraded: true, reason: 'org_missing' }))
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, 'tasks-view-org-missing')).toBe('请先选择一个组织后再查看任务')
    expect(shown(el, 'tasks-list-detail')).toBeNull()
  })

  it('a read cut short at the page bound says not every task is shown', async () => {
    items.tl_1 = Array.from({ length: 2100 }, (_, i) => item(`t${i}`, `Task ${i}`))
    const el = await mountAt('/task-lists/tl_1')
    // Twenty pages are read one after another.
    await flush(200)
    expect(itemReads()).toBe(20)
    expect(shownAll(el, 'tasks-list-detail-item')).toHaveLength(2000)
    expect(text(el, 'tasks-list-detail-items-truncated')).toBe('清单中的任务较多，未全部显示')
  })

  it('follows item cursors and hides the truncation notice when the cursor ends', async () => {
    h_.itemsReply.mockImplementation((_id: string, query: string) => {
      const cursor = new URLSearchParams(query).get('cursor')
      return jsonResponse(200, cursor === 'after-first'
        ? { items: [item('b', 'Second')], total: 99, nextCursor: null }
        : { items: [item('a', 'First')], total: 1, nextCursor: 'after-first' })
    })
    const el = await mountAt('/task-lists/tl_1')
    await flush(100)
    expect(itemReads()).toBe(2)
    expect(shownAll(el, 'tasks-list-detail-item')).toHaveLength(2)
    expect(shown(el, 'tasks-list-detail-items-truncated')).toBeNull()
  })

  it('a complete read shows no truncation notice', async () => {
    const el = await mountAt('/task-lists/tl_1')
    expect(shown(el, 'tasks-list-detail-items-truncated')).toBeNull()
  })
})

describe('list page — local filters', () => {
  const search = (el: HTMLElement) => must(el, 'tasks-list-detail-search') as HTMLInputElement
  const status = (el: HTMLElement) => must(el, 'tasks-list-detail-status') as HTMLSelectElement
  const sort = (el: HTMLElement) => must(el, 'tasks-list-detail-sort') as HTMLSelectElement
  const ids = (el: HTMLElement) => itemRows(el).map(([id]) => id)

  async function chooseStatus(el: HTMLElement, value: string): Promise<void> {
    status(el).value = value
    status(el).dispatchEvent(new Event('change'))
    await flush()
  }

  async function chooseSort(el: HTMLElement, value: 'list' | 'due'): Promise<void> {
    sort(el).value = value
    sort(el).dispatchEvent(new Event('change'))
    await flush()
  }

  const filters = 'tasks-list-detail-filters-toggle'
  const organize = 'tasks-group-organize'
  const assignee = 'tasks-list-detail-assignee'
  const rowPeople = 'tasks-list-detail-item-assignees'

  async function choosePerson(el: HTMLElement, name: string): Promise<void> {
    const select = must(el, assignee) as HTMLSelectElement
    select.selectedIndex = Array.from(select.options).findIndex(option => option.text === name)
    expect(select.selectedIndex).toBeGreaterThanOrEqual(0)
    select.dispatchEvent(new Event('change'))
    await flush()
  }

  it('shows unfinished people first and filters all names including those past the first three', async () => {
    phone()
    const alex = { userId: 'u1', name: 'Alex', completedAt: null }
    const finished = { userId: 'u2', name: 'Alex', completedAt: '2026-01-01T00:00:00Z' }
    items.tl_1 = [
      item('a', 'First', { assignees: [finished, alex, { ...alex, userId: 'u3', name: null },
        { ...alex, userId: 'u4', name: 'Chen' }] }),
      item('b', 'Second', { status: 'done', assignees: [finished] }),
      item('c', 'Third', { assignees: [] }), item('d', 'Unknown'),
    ]
    const el = await mountAt('/task-lists/tl_1')
    busListeners.push(installTaskListReturn(router!))
    const rows = shownAll(el, 'tasks-list-detail-item')
    expect(text(rows[0], rowPeople)).toContain('Alex · u1、u3、Chen 等 4 人')
    expect(text(rows[0], rowPeople)).not.toContain('u2')
    expect(text(rows[1], rowPeople)).toContain('Alex · u2 已完成')
    expect(text(rows[2], rowPeople)).toBe('无人负责')
    expect(shown(rows[3], rowPeople)).toBeNull()
    await click(el, filters)
    const select = must(el, assignee) as HTMLSelectElement
    expect(select.labels?.[0].textContent).toBe('负责人')
    expect(Array.from(select.options, o => o.text)).toEqual(['全部负责人', 'Alex · u2', 'Alex · u1', 'u3', 'Chen', '无人负责'])
    await choosePerson(el, '无人负责')
    expect(ids(el)).toEqual(['c'])
    await choosePerson(el, 'Alex · u2')
    expect(ids(el)).toEqual(['a', 'b'])
    await click(el, 'tasks-list-summary-open')
    expect(ids(el)).toEqual(['a'])
    expect(text(el, 'tasks-groups-hidden-by-filter')).toContain('3')
    expect(fetchCalls()).toHaveLength(4)
    await new Promise(resolve => setTimeout(resolve, 5))
    await click(el, 'tasks-list-detail-item-link')
    await vi.waitFor(() => expect(router!.currentRoute.value.fullPath).toBe('/tasks/a'))
    await go('/task-lists/tl_1')
    expect(text(el, filters)).toBe('筛选 (2)')
    expect(ids(el)).toEqual(['a'])
    await click(el, filters)
    await click(el, 'tasks-list-detail-clear-filters')
    expect(ids(el)).toEqual(['a', 'b', 'c', 'd'])
    expect(h_.peopleReply).not.toHaveBeenCalled()
  })

  it('drops people and the active filter when the next response omits assignees or has malformed data', async () => {
    items.tl_1[0].assignees = [{ userId: 'u1', name: 'Sam', completedAt: null }]
    const el = await mountAt('/task-lists/tl_1')
    await choosePerson(el, 'Sam')
    expect(ids(el)).toEqual(['t1'])
    items.tl_1 = [item('x', 'Other'), item('y', 'Bad', { assignees: [{ userId: 'x' }] })]
    await click(el, 'tasks-groups-refresh')
    expect(shown(el, assignee)).toBeNull()
    expect(shown(el, rowPeople)).toBeNull()
    expect(shown(el, 'tasks-list-detail-clear-filters')).toBeNull()
    expect(ids(el)).toEqual(['x', 'y'])
  })

  it('removes withdrawn assignees even when a sibling group read fails', async () => {
    items.tl_1 = [item('a', 'Old', { assignees: [{ userId: 'x', name: 'Private', completedAt: null }] })]
    const el = await mountAt('/task-lists/tl_1')
    await choosePerson(el, 'Private')
    items.tl_1 = [item('a', 'Changed')]
    h_.apiFetch.mockImplementation((path, init) => path.includes('/groups?') ? jsonResponse(503, {}) : fakeFetch(path, init))
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(itemRows(el)).toEqual([['a', 'Old']])
    expect(shown(el, assignee)).toBeNull()
    expect(shown(el, rowPeople)).toBeNull()
  })

  function phone() {
    const media = Object.assign(new EventTarget(), { matches: true })
    const match = vi.fn(() => media)
    vi.stubGlobal('matchMedia', match)
    return async (width: number) => {
      expect(match).toHaveBeenCalledWith('(max-width: 640px)')
      media.matches = width <= 640
      media.dispatchEvent(Object.assign(new Event('change'), { matches: media.matches }))
      await flush()
    }
  }

  afterEach(() => { vi.unstubAllGlobals() })

  it('filters from loaded totals and restores overdue, title and phone count on return', async () => {
    const resize = phone()
    const old = { due_date: '2000-01-01', due_time: null, time_zone: 'UTC' }
    items.tl_1 = [
      item('a', 'Line A', old), item('b', 'Line B', { ...old, status: 'done' }),
      item('c', 'Line C'), item('d', 'Other', old),
    ]
    const el = await mountAt('/task-lists/tl_1')
    await resize(320)
    busListeners.push(installTaskListReturn(router!))
    const totals = () => ['done', 'open', 'overdue'].map(key => text(el, 'tasks-list-summary-' + key))
    expect(totals()).toEqual(['已完成 1', '未完成 3', '其中逾期 2'])
    await click(el, filters)
    await typeInto(el, 'tasks-list-detail-search', 'Line')
    await click(el, 'tasks-list-summary-done')
    expect(ids(el)).toEqual(['b'])
    await click(el, 'tasks-list-summary-open')
    expect(ids(el)).toEqual(['a', 'c'])
    await click(el, 'tasks-list-summary-overdue')
    expect(ids(el)).toEqual(['a'])
    const pressed = must(el, 'tasks-list-summary-overdue')
    expect(pressed.getAttribute('aria-pressed')).toBe('true')
    expect(pressed.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, cancelable: true }))).toBe(false)
    expect(totals()).toEqual(['已完成 1', '未完成 3', '其中逾期 2'])
    expect(text(el, 'tasks-groups-hidden-by-filter')).toContain('3')
    expect(itemReads()).toBe(1)
    await new Promise(resolve => setTimeout(resolve, 5))
    await click(el, 'tasks-list-detail-item-link')
    await vi.waitFor(() => expect(router!.currentRoute.value.fullPath).toBe('/tasks/a'))
    await go('/task-lists/tl_1')
    expect(text(el, filters)).toBe('筛选 (2)')
    expect(ids(el)).toEqual(['a'])
    await click(el, filters)
    const overdue = must(el, 'tasks-list-detail-overdue') as HTMLInputElement
    expect(overdue.checked).toBe(true)
    expect(overdue.labels?.[0].textContent?.trim()).toBe('仅逾期')
    await chooseStatus(el, 'done')
    expect(overdue.checked).toBe(false)
    expect(ids(el)).toEqual(['b'])
    await click(el, 'tasks-list-detail-overdue')
    expect(ids(el)).toEqual(['a'])
    await click(el, 'tasks-list-detail-clear-filters')
    expect(ids(el)).toEqual(['a', 'b', 'c', 'd'])
    expect(text(el, filters)).toBe('筛选')
  })

  it('counts active phone list filters and preserves fields, focus and requests across 640px', async () => {
    const resize = phone()
    const el = await mountAt('/task-lists/tl_1')
    const toggle = must(el, filters)
    const panel = document.getElementById(toggle.getAttribute('aria-controls')!)!
    expect(text(el, filters)).toBe('筛选')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(panel.hidden).toBe(true)
    for (const field of [search(el), status(el), sort(el)]) expect(field.closest('[inert]')).toBe(panel)
    const reads = fetchCalls().length
    await click(el, filters)
    expect(panel.hidden || panel.hasAttribute('inert')).toBe(false)
    await typeInto(el, 'tasks-list-detail-search', '  ')
    expect(text(el, filters)).toBe('筛选')
    await typeInto(el, 'tasks-list-detail-search', 'Two')
    await chooseStatus(el, 'done')
    await chooseSort(el, 'due')
    await click(el, filters)
    expect(text(el, filters)).toBe('筛选 (3)')
    expect(panel.hidden).toBe(true)
    expect(ids(el)).toEqual(['t2'])
    const input = search(el)
    await resize(641)
    expect(shown(el, filters)).toBeNull()
    expect(document.activeElement).toBe(input)
    await resize(640)
    expect(document.activeElement).toBe(input)
    expect(must(el, filters).getAttribute('aria-expanded')).toBe('true')
    expect([input.value, status(el).value, sort(el).value]).toEqual(['Two', 'done', 'due'])
    await click(el, 'tasks-list-detail-clear-filters')
    expect(text(el, filters)).toBe('筛选 (1)')
    expect(fetchCalls()).toHaveLength(reads)
  })

  it('reveals phone list filters before restoring search focus when a row disappears', async () => {
    phone()
    const el = await mountAt('/task-lists/tl_1')
    await click(el, filters)
    await chooseStatus(el, 'done')
    await click(el, filters)
    await click(el, organize)
    await click(el, 'tasks-list-detail-item-remove')
    items.tl_1 = [item('t2', 'Task Two')]
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(document.activeElement).toBe(search(el))
    expect(search(el).closest('[hidden], [inert]')).toBeNull()
  })

  it.each(['removed', 'refused', 'moved on'])('restores phone list removal focus when needed (%s)', async (outcome) => {
    const resize = phone()
    const pending = deferred<Response>()
    if (outcome !== 'removed') h_.removeItemReply.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/task-lists/tl_1')
    if (outcome === 'refused') await resize(641)
    else await click(el, organize)
    await click(el, 'tasks-list-detail-item-remove')
    await click(el, 'tasks-list-detail-item-remove-confirm-yes')
    if (outcome === 'refused') {
      // jsdom can leave focus on a disabled button after blur.
      const link = must(el, 'tasks-list-detail-back-link')
      link.focus()
      link.blur()
      expect(document.activeElement).toBe(document.body)
      await resize(320)
      expect(must(el, organize).getAttribute('aria-expanded')).toBe('true')
    }
    if (outcome === 'moved on') must(el, filters).focus()
    if (outcome !== 'removed') {
      pending.resolve(jsonResponse(500, {}))
      await flush()
    }
    const target = outcome === 'moved on' ? filters : outcome === 'removed' ? organize : 'tasks-list-detail-item-remove'
    expect(document.activeElement).toBe(must(el, target))
  })

  it.each(['rotated failure', 'rotated success', 'failed reload'])('restores list removal focus after %s', async (outcome) => {
    const resize = phone()
    const pending = deferred<Response>()
    h_.removeItemReply.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, organize)
    const row = shownAll(el, 'tasks-list-detail-item')[1]
    await click(row, 'tasks-list-detail-item-remove')
    await click(row, 'tasks-list-detail-item-remove-confirm-yes')
    if (outcome === 'failed reload') h_.itemsReply.mockReturnValueOnce(jsonResponse(503, {}))
    else await resize(844)
    if (outcome === 'rotated failure') pending.resolve(jsonResponse(500, {}))
    else {
      items.tl_1.pop()
      pending.resolve(jsonResponse(200, { listId: 'tl_1', taskId: 't2' }))
    }
    await flush()
    if (outcome === 'failed reload') must(el, 'tasks-list-detail-items-unavailable')
    expect(document.activeElement).toBe(outcome === 'rotated failure'
      ? must(row, 'tasks-list-detail-item-remove') : must(el, 'tasks-list-detail-title'))
  })

  it.each([true, false])('keeps removal focus in the group loaded during confirmation (group still has tasks: %s)', async (remaining) => {
    phone()
    const groups = deferred<Response>()
    const pending = deferred<Response>()
    h_.removeItemReply.mockReturnValueOnce(pending.promise)
    if (remaining) items.tl_1.push(item('t3', 'Third'))
    h_.apiFetch.mockImplementation((path: string, init?: FetchInit) => {
      if (path.startsWith('/api/task-lists/tl_1/groups?')) return groups.promise
      if (path.startsWith('/api/task-lists/tl_1/group-items?')) return page(
        items.tl_1.slice(1).map(({ id }, position) => ({ groupId: 'work', taskId: id, position })), '',
      )
      return fakeFetch(path, init)
    })
    const el = await mountAt('/task-lists/tl_1')
    await click(el, organize)
    await click(shownAll(el, 'tasks-list-detail-item')[1], 'tasks-list-detail-item-remove')
    await click(el, 'tasks-list-detail-item-remove-confirm-yes')
    groups.resolve(page([
      { id: 'home', scope: 'list', name: 'Home', position: 0, isDefault: true },
      { id: 'work', scope: 'list', name: 'Work', position: 1, isDefault: false },
    ], ''))
    await flush()
    items.tl_1.splice(1, 1)
    pending.resolve(jsonResponse(200, { listId: 'tl_1', taskId: 't2' }))
    await flush()
    const work = shownAll(el, 'tasks-group')[1]
    expect(document.activeElement).toBe(remaining ? must(work, organize) : must(el, 'tasks-list-detail-title'))
  })

  it('leaves focus alone when a failed reload unmounts the row the reader moved to during removal', async () => {
    const reload = deferred<Response>()
    const el = await mountAt('/task-lists/tl_1')
    h_.itemsReply.mockReturnValueOnce(reload.promise)
    await click(el, 'tasks-list-detail-item-remove')
    await click(el, 'tasks-list-detail-item-remove-confirm-yes')
    shownAll(el, 'tasks-list-detail-item-link')[1].focus()
    reload.resolve(jsonResponse(503, {}))
    await flush()
    must(el, 'tasks-list-detail-items-unavailable')
    expect(document.activeElement).toBe(document.body)
  })

  it('leaves focus alone after the last activity page replaces load more during removal', async () => {
    phone()
    const pending = deferred<Response>()
    h_.removeItemReply.mockReturnValueOnce(pending.promise)
    events.tl_1 = Array.from({ length: 101 }, (_, i) => event(`ev${i}`, 'renamed'))
    const el = await mountAt('/task-lists/tl_1')
    await click(el, organize)
    await click(el, 'tasks-list-detail-item-remove')
    await click(el, 'tasks-list-detail-item-remove-confirm-yes')
    await click(el, 'tasks-list-detail-events-toggle')
    must(el, 'tasks-list-detail-events-more').focus()
    await click(el, 'tasks-list-detail-events-more')
    expect(shown(el, 'tasks-list-detail-events-more')).toBeNull()
    expect(document.activeElement).toBe(document.body)
    pending.resolve(jsonResponse(500, {}))
    await flush()
    must(el, 'tasks-list-detail-banner')
    expect(document.activeElement).toBe(document.body)
  })

  it.each(['list', 'account'])('folds phone list filters and group controls on a new %s', async (change) => {
    phone()
    const previous = localStorage.getItem('auth_token')
    try {
      const el = await mountAt('/task-lists/tl_1')
      await click(el, filters)
      await click(el, organize)
      if (change === 'list') await go('/task-lists/tl_2')
      else {
        localStorage.setItem('auth_token', 'another-list-reader')
        window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
        await flush()
      }
      for (const id of [filters, organize]) expect(must(el, id).getAttribute('aria-expanded')).toBe('false')
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('sizes phone list controls and checkbox labels and wraps long names', async () => {
    const source = (await import('../src/views/tasks/TaskListView.vue?raw')).default
    const create = (await import('../src/views/tasks/TaskListCreateForm.vue?raw')).default
    const compact = source.split('@media (max-width: 640px)')[1]
    expect(compact).toMatch(/\.tasks-list-page--compact :deep\(:is\(button, select, input, a\)\)\s*\{[^}]*min-height: 32px;[^}]*max-width: 100%;/)
    expect(compact).toMatch(/\.tasks-list-page--compact :deep\(a\)\s*\{[^}]*display: inline-flex;/)
    expect(compact).toMatch(/\.tasks-list-page--compact\s*\{[^}]*overflow-wrap: anywhere;/)
    expect(compact).toMatch(/\.tasks-list-page__filters\[hidden\]\s*\{[^}]*display: none;/)
    expect(source).toMatch(/\.tasks-list-page__summary,[^{]*\{[^}]*flex-wrap: wrap;/)
    expect(source).toMatch(/\.tasks-list-page__assignees\s*\{[^}]*overflow-wrap: anywhere;/)
    expect(create).toMatch(/\.list-create-task textarea,\s*\.list-create-task__preview,[^{]*\{[^}]*min-width: 0;[^}]*max-width: 100%;/)
    expect(create).toMatch(/\.list-create-task__preview\s*\{[^}]*overflow-wrap: anywhere;/)
    expect(create.split('@media (max-width: 640px)')[1]).toMatch(/fieldset label\s*\{[^}]*display: inline-flex;[^}]*min-height: 32px;/)
  })

  it.each(['return link', 'browser Back', 'phone Back'] as const)('restores due order with fresh rows via %s', async (way) => {
    if (way === 'phone Back') phone()
    items.tl_1 = [item('t1', 'Undated'), item('t2', 'Early', { due_at: '2031-03-01T08:00:00Z' })]
    const el = await mountAt('/task-lists/tl_1')
    busListeners.push(installTaskListReturn(router!))
    const storage = vi.spyOn(Storage.prototype, 'setItem')
    try {
      if (way === 'phone Back') await click(el, filters)
      await chooseSort(el, 'due')
      // Vue can skip the link's click after capture if it was mounted in the same millisecond.
      await new Promise(resolve => setTimeout(resolve, 5))
      await click(el, 'tasks-list-detail-item-link')
      await vi.waitFor(() => expect(router!.currentRoute.value.fullPath).toBe('/tasks/t2'))
      items.tl_1[1].status = 'done'
      if (way !== 'return link') router!.back()
      else await go('/task-lists/tl_1')
      await vi.waitFor(() => expect(router!.currentRoute.value.fullPath).toBe('/task-lists/tl_1'))
      await flush()
      expect(sort(el).value).toBe('due')
      if (way === 'phone Back') {
        expect(text(el, filters)).toBe('筛选 (1)')
        expect(must(el, filters).getAttribute('aria-expanded')).toBe('false')
      }
      expect(ids(el)).toEqual(['t2', 't1'])
      expect(text(el, 'tasks-list-detail-item-status')).toBe(TASKS_ZH.statusDone)
      expect(storage).not.toHaveBeenCalled()
      await go('/tasks')
      await go('/task-lists/tl_1')
      expect(sort(el).value).toBe('list')
    } finally {
      storage.mockRestore()
    }
  })

  it('restores raw search, status and due order together, including the collapsed phone count and a late old response', async () => {
    phone()
    const el = await mountAt('/task-lists/tl_1')
    busListeners.push(installTaskListReturn(router!))
    const storage = vi.spyOn(Storage.prototype, 'setItem')
    const late = deferred<Response>()
    try {
      await click(el, filters)
      await typeInto(el, 'tasks-list-detail-search', '  Two  ')
      await chooseStatus(el, 'done')
      await chooseSort(el, 'due')
      await click(el, filters)
      expect(text(el, filters)).toBe('筛选 (3)')
      expect(ids(el)).toEqual(['t2'])

      h_.itemsReply.mockReturnValueOnce(late.promise)
      window.dispatchEvent(new Event('focus'))
      await flush()
      expect(itemReads()).toBe(2)
      await new Promise(resolve => setTimeout(resolve, 5))
      await click(el, 'tasks-list-detail-item-link')
      await vi.waitFor(() => expect(router!.currentRoute.value.fullPath).toBe('/tasks/t2'))
      await go('/task-lists/tl_1')
      expect([search(el).value, status(el).value, sort(el).value]).toEqual(['  Two  ', 'done', 'due'])
      expect(text(el, filters)).toBe('筛选 (3)')
      expect(must(el, filters).getAttribute('aria-expanded')).toBe('false')
      expect(ids(el)).toEqual(['t2'])
      expect(storage).not.toHaveBeenCalled()

      late.resolve(page([item('stale', 'Stale old response')], 'offset=0'))
      await flush()
      expect(ids(el)).toEqual(['t2'])
      expect(shown(el, 'tasks-list-detail-item-link').textContent).toContain('Task Two')
      await go('/tasks')
      await go('/task-lists/tl_1')
      expect([search(el).value, status(el).value, sort(el).value]).toEqual(['', 'all', 'list'])
      expect(ids(el)).toEqual(['t1', 't2'])
    } finally {
      storage.mockRestore()
    }
  })

  it('does not hand the search text to an account that replaced the reader without a notice', async () => {
    const previous = localStorage.getItem('auth_token')
    localStorage.setItem('auth_token', 'list-reader-a')
    try {
      const el = await mountAt('/task-lists/tl_1')
      busListeners.push(installTaskListReturn(router!))
      await typeInto(el, 'tasks-list-detail-search', 'Two')
      const link = must(el, 'tasks-list-detail-item-link')
      localStorage.setItem('auth_token', 'list-reader-b')
      link.click()
      await vi.waitFor(() => expect(router!.currentRoute.value.fullPath).toBe('/tasks/t2'))
      await go('/task-lists/tl_1')
      expect([search(el).value, status(el).value]).toEqual(['', 'all'])
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('shows the existing filtered-empty state when restored search and status match nothing', async () => {
    const el = await mountAt('/task-lists/tl_1')
    busListeners.push(installTaskListReturn(router!))
    await typeInto(el, 'tasks-list-detail-search', 'Two')
    await chooseStatus(el, 'done')
    await chooseSort(el, 'due')
    await new Promise(resolve => setTimeout(resolve, 5))
    await click(el, 'tasks-list-detail-item-link')
    await vi.waitFor(() => expect(router!.currentRoute.value.fullPath).toBe('/tasks/t2'))
    items.tl_1 = [item('t1', 'Task One'), item('t2', 'Task Two')]
    await go('/task-lists/tl_1')

    expect([search(el).value, status(el).value, sort(el).value]).toEqual(['Two', 'done', 'due'])
    expect(ids(el)).toEqual([])
    expect(shown(el, 'tasks-list-detail-items-empty')).toBeNull()
    expect(text(el, 'tasks-list-detail-items-filtered-empty')).toBe('没有符合当前筛选条件的任务。')
  })

  it('switches locally between the board and earliest due without losing focus', async () => {
    const early = { due_at: '2031-02-01T09:00:00Z' }
    items.tl_1 = [
      item('none', 'Undated'), item('later', 'All day', { due_date: '2031-02-03', due_time: null, time_zone: 'UTC' }),
      item('b', 'First tie', early), item('a', 'Second tie', early), item('other', 'Also undated'),
    ]
    h_.apiFetch.mockImplementation((path: string, init?: FetchInit) => {
      if (path.startsWith('/api/task-lists/tl_1/groups?')) return page([
        { id: 'home', scope: 'list', name: 'Home', position: 0, isDefault: true },
        { id: 'work', scope: 'list', name: 'Work', position: 1, isDefault: false },
      ], '')
      if (path.startsWith('/api/task-lists/tl_1/group-items?')) return page([
        { groupId: 'home', taskId: 'later', position: 0 },
        { groupId: 'work', taskId: 'b', position: 0 },
      ], '')
      return fakeFetch(path, init)
    })
    const el = await mountAt('/task-lists/tl_1')
    const boardOrder = ['later', 'none', 'a', 'other', 'b']
    const control = sort(el)
    expect(control.value).toBe('list')
    expect(control.disabled).toBe(false)
    expect(ids(el)).toEqual(boardOrder)
    const moves = ['tasks-group-drag-handle', 'tasks-group-move-up', 'tasks-group-move-down', 'tasks-group-move-to', 'tasks-group-add-to-order']
    for (const move of moves) must(el, move)
    const calls = fetchCalls().length
    const storage = [localStorage.length, sessionStorage.length]
    control.focus()
    await chooseSort(el, 'due')
    expect(document.activeElement).toBe(control)
    expect(ids(must(el, 'tasks-list-detail-items'))).toEqual(['b', 'a', 'later', 'none', 'other'])
    for (const id of [...moves, 'tasks-group', 'tasks-groups-create-form', 'tasks-groups-unavailable', 'tasks-list-detail-clear-filters']) {
      expect(shown(el, id), id).toBeNull()
    }
    expect(fetchCalls()).toHaveLength(calls)
    expect([localStorage.length, sessionStorage.length]).toEqual(storage)
    await chooseSort(el, 'list')
    expect(document.activeElement).toBe(control)
    expect(shownAll(el, 'tasks-group')).toHaveLength(2)
    expect(ids(el)).toEqual(boardOrder)
    for (const move of moves) must(el, move)
    expect(fetchCalls()).toHaveLength(calls)
    expect([localStorage.length, sessionStorage.length]).toEqual(storage)
    expect(writes()).toEqual([])
  })

  it('keeps row details and keyboard removal in due order', async () => {
    items.tl_1 = [
      item('done', 'Done', { status: 'done' }),
      item('p', 'Parent', { due_date: '2000-01-01', due_time: null, time_zone: 'UTC', subtask_progress: { done: 1, total: 2 } }),
    ]
    const el = await mountAt('/task-lists/tl_1')
    await chooseSort(el, 'due')
    const [parent, done] = shownAll(el, 'tasks-list-detail-item')
    expect(must(parent, 'tasks-list-detail-item-link').getAttribute('href')).toBe('/tasks/p')
    expect(text(parent, 'tasks-list-detail-item-status')).toBe('进行中')
    expect(text(done, 'tasks-list-detail-item-status')).toBe('已完成')
    expect(text(parent, 'task-subtask-progress')).toBe('子任务已完成 1/2')
    expect(text(parent, 'tasks-list-detail-item-due')).toBe('2000-01-01')
    expect(text(parent, 'tasks-list-detail-item-overdue')).toBe('已逾期')
    await click(parent, 'tasks-list-detail-item-remove')
    const yes = must(parent, 'tasks-list-detail-item-remove-confirm-yes')
    expect(document.activeElement).toBe(yes)
    yes.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await flush()
    expect(document.activeElement).toBe(must(parent, 'tasks-list-detail-item-remove'))
    expect(writes()).toEqual([])
  })

  it('sorts search and status results for a reader and keeps due order on clear', async () => {
    lists.tl_1.myRole = 'read'
    items.tl_1 = [
      item('a', 'Plan'), item('b', 'Other'), item('c', 'Plan done', { status: 'done' }),
      item('d', 'Plan today', { due_at: '2031-02-01T09:00:00Z' }),
    ]
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(el, 'tasks-list-detail-search', 'plan')
    expect(sort(el).disabled).toBe(false)
    await chooseSort(el, 'due')
    await chooseStatus(el, 'open')
    expect(ids(el)).toEqual(['d', 'a'])
    expect(text(el, 'tasks-groups-hidden-by-filter')).toBe('另有 2 项不在当前筛选结果中')
    await click(el, 'tasks-list-detail-clear-filters')
    expect(sort(el).value).toBe('due')
    expect(ids(el)).toEqual(['d', 'a', 'b', 'c'])
    expect(shown(el, 'tasks-list-detail-item-remove')).toBeNull()
    expect(fetchCalls()).toHaveLength(4)
  })

  it('keeps due order after creation, removal and completion on automatic refresh', async () => {
    items.tl_1.reverse()
    const el = await mountAt('/task-lists/tl_1')
    await chooseSort(el, 'due')
    await typeInto(el, 'list-create-title', 'Title-fresh-task')
    await submit(el, 'list-create-form')
    await flush()
    expect(sort(el).value).toBe('due')
    expect(ids(el)).toEqual(['t1', 't2', 'fresh-task'])
    const second = shownAll(el, 'tasks-list-detail-item')[1]
    await click(second, 'tasks-list-detail-item-remove')
    await click(second, 'tasks-list-detail-item-remove-confirm-yes')
    expect(h_.removeItemReply).toHaveBeenCalledWith('tl_1', 't2')
    expect(sort(el).value).toBe('due')
    expect(ids(el)).toEqual(['t1', 'fresh-task'])
    items.tl_1 = [
      { ...items.tl_1[0], status: 'done' }, { ...items.tl_1[1], due_at: '2030-01-01T00:00:00Z' },
    ]
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(sort(el).value).toBe('due')
    expect(ids(el)).toEqual(['fresh-task', 't1'])
    expect(text(shownAll(el, 'tasks-list-detail-item')[1], 'tasks-list-detail-item-status')).toBe('已完成')
  })

  it('describes partial due order until a full manual refresh', async () => {
    h_.itemsReply.mockResolvedValueOnce(jsonResponse(200, { items: items.tl_1, total: 3 }))
      .mockResolvedValueOnce(jsonResponse(200, { items: [], total: 3 }))
    const el = await mountAt('/task-lists/tl_1')
    await chooseSort(el, 'due')
    expect(text(el, 'tasks-list-detail-items-truncated')).toBe('清单中的任务较多，未全部显示')
    expect(text(el, 'tasks-list-detail-filter-scope')).toBe('搜索、筛选和排序仅限已加载的任务。')
    expect(sort(el).getAttribute('aria-describedby')).toBe('tasks-list-detail-sort-note tasks-list-detail-filter-scope')
    items.tl_1.push(item('third', 'Third', { due_at: '2030-01-01T00:00:00Z' }))
    await click(el, 'tasks-groups-refresh')
    expect(sort(el).value).toBe('due')
    expect(ids(el)).toEqual(['third', 't1', 't2'])
    expect(shown(el, 'tasks-list-detail-items-truncated')).toBeNull()
    expect(shown(el, 'tasks-list-detail-filter-scope')).toBeNull()
    expect(sort(el).getAttribute('aria-describedby')).toBe('tasks-list-detail-sort-note')
    expect(writes()).toEqual([])
  })

  it.each(['stay', 'row'])('keeps due order on retry and respects focus during refresh (%s)', async (focus) => {
    const el = await mountAt('/task-lists/tl_1')
    await chooseSort(el, 'due')
    const rows = deferred<Response>()
    h_.itemsReply.mockReturnValueOnce(rows.promise)
    const refresh = must(el, 'tasks-groups-refresh')
    refresh.focus()
    await click(el, 'tasks-groups-refresh')
    expect(disabled(el, 'tasks-groups-refresh')).toBe(true)
    refresh.blur()
    if (focus === 'row') must(el, 'tasks-list-detail-item-link').focus()
    rows.resolve(jsonResponse(503, {}))
    await flush()
    expect(document.activeElement).toBe(focus === 'stay' ? must(el, 'tasks-list-detail-title') : document.body)
    await click(el, 'tasks-list-detail-items-retry')
    expect(sort(el).value).toBe('due')
    must(el, 'tasks-list-detail-items')
  })

  it('starts with all rows and combines normalized literal titles and status without a request', async () => {
    lists.tl_1.myRole = 'read'
    items.tl_1 = [
      item('a', 'First Cafe\u0301 [A]'),
      item('b', 'CAFÉ [a] report', { status: 'done' }),
      item('café [a]', 'Café a'),
    ]
    const el = await mountAt('/task-lists/tl_1')
    expect([search(el).value, status(el).value]).toEqual(['', 'all'])
    expect(ids(el)).toEqual(['a', 'b', 'café [a]'])
    expect(shown(el, 'tasks-list-detail-clear-filters')).toBeNull()
    expect(shown(el, 'tasks-list-detail-filter-scope')).toBeNull()
    expect(shown(el, 'tasks-groups-hidden-by-filter')).toBeNull()
    const calls = fetchCalls().length
    expect(calls).toBe(4)
    await typeInto(el, 'tasks-list-detail-search', ' \u200bCaFé [A]\u200d ')
    expect(ids(el)).toEqual(['a', 'b'])
    await chooseStatus(el, 'open')
    expect(ids(el)).toEqual(['a'])
    await chooseStatus(el, 'done')
    expect(ids(el)).toEqual(['b'])
    await chooseStatus(el, 'all')
    await typeInto(el, 'tasks-list-detail-search', ' \ufeff\u200c ')
    expect(ids(el)).toEqual(['a', 'b', 'café [a]'])
    expect(shown(el, 'tasks-list-detail-clear-filters')).toBeNull()
    expect(shown(el, 'tasks-list-detail-item-remove')).toBeNull()
    expect(fetchCalls()).toHaveLength(calls)
  })

  it('keeps the committed search until composition ends', async () => {
    items.tl_1 = [item('a', '中文'), item('b', 'English')]
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(el, 'tasks-list-detail-search', 'English')
    search(el).dispatchEvent(new CompositionEvent('compositionstart'))
    await typeInto(el, 'tasks-list-detail-search', 'zhong')
    expect(ids(el)).toEqual(['b'])
    search(el).value = '中'
    search(el).dispatchEvent(new CompositionEvent('compositionend'))
    await flush()
    expect(ids(el)).toEqual(['a'])
    expect(fetchCalls()).toHaveLength(4)
  })

  it('sends no delayed search and keeps hidden tasks out of the add picker', async () => {
    vi.useFakeTimers()
    try {
      const el = await mountAt('/task-lists/tl_1')
      await typeInto(el, 'tasks-list-detail-search', 'One')
      await vi.advanceTimersByTimeAsync(500)
      expect(fetchCalls()).toHaveLength(4)
      h_.tasksReply.mockResolvedValue(jsonResponse(200, { items: [items.tl_1[1], item('t3', 'Two more')], total: 2 }))
      await click(el, 'tasks-list-detail-pick-task')
      await typeInto(el, 'task-picker-search', 'Two')
      await vi.advanceTimersByTimeAsync(500)
      await flush()
      expect(shownAll(el, 'task-picker-row').map(row => row.getAttribute('data-task-id'))).toEqual(['t3'])
    } finally {
      vi.useRealTimers()
    }
  })

  it('explains a filtered empty board and clears both fields once with focus on search', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(el, 'tasks-list-detail-search', 'two')
    await chooseStatus(el, 'open')
    expect(ids(el)).toEqual([])
    expect(shown(el, 'tasks-list-detail-items-empty')).toBeNull()
    expect(text(el, 'tasks-list-detail-items-filtered-empty')).toBe('没有符合当前筛选条件的任务。')
    must(el, 'tasks-group')
    const clear = must(el, 'tasks-list-detail-clear-filters')
    clear.focus()
    const held = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, cancelable: true })
    clear.dispatchEvent(held)
    expect(held.defaultPrevented).toBe(true)
    clear.dispatchEvent(new MouseEvent('click', { detail: 2 }))
    await flush()
    expect(ids(el)).toEqual([])
    await click(el, 'tasks-list-detail-clear-filters')
    expect(document.activeElement).toBe(search(el))
    expect([search(el).value, status(el).value]).toEqual(['', 'all'])
    expect(ids(el)).toEqual(['t1', 't2'])
    expect(shown(el, 'tasks-list-detail-items-filtered-empty')).toBeNull()
    expect(fetchCalls()).toHaveLength(4)
  })

  it('limits the scope to loaded rows until a complete cursor read', async () => {
    h_.itemsReply.mockResolvedValueOnce(jsonResponse(200, { items: items.tl_1, total: 3 }))
      .mockResolvedValueOnce(jsonResponse(200, { items: [], total: 3 }))
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, 'tasks-list-summary-scope')).toBe('仅统计已加载任务。')
    expect(text(el, 'tasks-list-summary-open')).toBe('未完成 1')
    expect(text(el, 'tasks-list-detail-filter-scope')).toBe('搜索和筛选仅限已加载的任务。')
    await typeInto(el, 'tasks-list-detail-search', 'three')
    expect(itemReads()).toBe(2)
    expect(text(el, 'tasks-groups-hidden-by-filter')).toBe('另有 2 项不在当前筛选结果中')
    must(el, 'tasks-list-detail-items-filtered-empty')
    h_.itemsReply.mockResolvedValueOnce(jsonResponse(200, {
      items: [...items.tl_1, item('t3', 'Three')], total: 99, nextCursor: null,
    }))
    await click(el, 'tasks-groups-refresh')
    expect(shown(el, 'tasks-list-summary-scope')).toBeNull()
    expect(text(el, 'tasks-list-summary-open')).toBe('未完成 2')
    expect(shown(el, 'tasks-list-detail-filter-scope')).toBeNull()
    expect(ids(el)).toEqual(['t3'])
  })

  it('keeps filters on automatic refresh and moves focus when a reopened row disappears', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(el, 'tasks-list-detail-search', 'Two')
    await chooseStatus(el, 'done')
    await click(el, 'tasks-list-detail-item-remove')
    expect(document.activeElement).toBe(must(el, 'tasks-list-detail-item-remove-confirm-yes'))
    items.tl_1 = [item('t2', 'Task Two'), item('t3', 'Other', { status: 'done' })]
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(itemReads()).toBe(2)
    expect([search(el).value, status(el).value]).toEqual(['Two', 'done'])
    expect(ids(el)).toEqual([])
    expect(text(el, 'tasks-list-detail-reopened-hidden')).toBe('有任务已重启，但不符合当前筛选条件。')
    expect(document.activeElement).toBe(search(el))
    await click(el, 'tasks-list-detail-clear-filters')
    expect(ids(el)).toEqual(['t2', 't3'])
    expect(shown(el, 'tasks-list-detail-item-remove-confirm')).toBeNull()
    expect(shown(el, 'tasks-list-detail-reopened-hidden')).toBeNull()
    expect(writes()).toEqual([])
  })

  it('keeps focus outside the filtered row and does not mistake a rename for a reopen', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(el, 'tasks-list-detail-search', 'two')
    status(el).focus()
    items.tl_1 = [item('t2', 'Other', { status: 'done' })]
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(ids(el)).toEqual([])
    expect(document.activeElement).toBe(status(el))
    expect(shown(el, 'tasks-list-detail-reopened-hidden')).toBeNull()
  })

  it.each(['list', 'account'])('resets both filters on a different %s', async (change) => {
    const previous = localStorage.getItem('auth_token')
    try {
      const el = await mountAt('/task-lists/tl_1')
      await typeInto(el, 'tasks-list-detail-search', 'One')
      await chooseStatus(el, 'done')
      await chooseSort(el, 'due')
      expect(sort(el).value).toBe('due')
      if (change === 'list') await go('/task-lists/tl_2')
      else {
        localStorage.setItem('auth_token', 'another-list-reader')
        window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
        await flush()
      }
      expect([search(el).value, status(el).value]).toEqual(['', 'all'])
      expect(sort(el).value).toBe('list')
      must(el, 'tasks-group')
      expect(ids(el)).toEqual(change === 'list' ? ['t3'] : ['t1', 't2'])
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('uses the current filters when creation finishes and reveals the new task on clear', async () => {
    const create = deferred<Response>()
    h_.createReply.mockReturnValueOnce(create.promise)
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(el, 'list-create-title', 'Title-fresh-task')
    await submit(el, 'list-create-form')
    await chooseStatus(el, 'done')
    expect(shown(el, 'tasks-list-detail-created-hidden')).toBeNull()
    create.resolve(jsonResponse(200, { id: 'fresh-task', version: 1 }))
    await flush(24)
    expect(ids(el)).toEqual(['t2'])
    expect(must(el, 'tasks-list-detail-created-hidden').getAttribute('role')).toBe('status')
    await click(el, 'tasks-list-detail-clear-filters')
    expect(ids(el)).toEqual(['t1', 't2', 'fresh-task'])
    expect(shown(el, 'tasks-list-detail-created-hidden')).toBeNull()
  })

  it('clears the creation notice when a refresh shows the new task', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await chooseStatus(el, 'done')
    await typeInto(el, 'list-create-title', 'Title-fresh-task')
    await submit(el, 'list-create-form')
    await flush()
    expect(ids(el)).toEqual(['t2'])
    must(el, 'tasks-list-detail-created-hidden')

    await click(el, 'tasks-groups-refresh')
    must(el, 'tasks-list-detail-created-hidden')
    items.tl_1 = items.tl_1.map(row => row.id === 'fresh-task' ? { ...row, status: 'done' } : row)
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(ids(el)).toEqual(['t2', 'fresh-task'])
    expect(shown(el, 'tasks-list-detail-created-hidden')).toBeNull()
  })

  it.each(['title', 'status', 'matching'])('reports a hidden creation only after a successful add retry (%s)', async (reason) => {
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(el, 'tasks-list-detail-search', reason === 'title' ? 'Other' : 'plAn')
    await chooseStatus(el, reason === 'status' ? 'done' : 'all')
    h_.addItemReply.mockImplementationOnce(NOT_FOUND)
    await typeInto(el, 'list-create-title', ' Plan ')
    await submit(el, 'list-create-form')
    must(el, 'list-create-message')
    expect(shown(el, 'tasks-list-detail-created-hidden')).toBeNull()
    h_.itemsReply.mockResolvedValueOnce(jsonResponse(200, { items: [...items.tl_1, item('fresh-task', 'Plan')], total: 4 }))
      .mockResolvedValueOnce(jsonResponse(200, { items: [], total: 4 }))
    await click(el, 'list-create-submit')
    await flush()
    expect(h_.createReply).toHaveBeenCalledTimes(1)
    if (reason === 'matching') expect(shown(el, 'tasks-list-detail-created-hidden')).toBeNull()
    else expect(text(el, 'tasks-list-detail-created-hidden')).toBe('任务已创建并加入清单，但不符合当前筛选条件。')
    await click(el, 'tasks-list-detail-clear-filters')
    expect(shown(el, 'tasks-list-detail-created-hidden')).toBeNull()
  })

  it.each([
    ['Plan', 'all', true],
    ['Revised', 'all', false],
    ['Revised', 'open', true],
    ['Revised', 'done', false],
  ] as const)('checks the refreshed task after an add retry (%s, %s)', async (search, status, hidden) => {
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(el, 'tasks-list-detail-search', search)
    await chooseStatus(el, status)
    h_.addItemReply.mockImplementationOnce(NOT_FOUND)
    await typeInto(el, 'list-create-title', 'Plan')
    await submit(el, 'list-create-form')
    const rows = deferred<Response>()
    const refreshed = [...items.tl_1, item('fresh-task', 'Revised', { status: 'done' })]
    h_.itemsReply.mockReturnValueOnce(rows.promise)
    await click(el, 'list-create-submit')
    expect(shown(el, 'tasks-list-detail-created-hidden')).toBeNull()
    rows.resolve(page(refreshed, 'offset=0'))
    await flush()
    expect(ids(el).includes('fresh-task')).toBe(!hidden)
    expect(!!shown(el, 'tasks-list-detail-created-hidden')).toBe(hidden)
  })

  it.each(['missing', 'failed'])('does not infer a hidden task after an add retry when the row is %s', async (reason) => {
    const el = await mountAt('/task-lists/tl_1')
    await chooseStatus(el, 'done')
    h_.addItemReply.mockImplementationOnce(NOT_FOUND)
    await typeInto(el, 'list-create-title', 'Plan')
    await submit(el, 'list-create-form')
    h_.itemsReply.mockResolvedValueOnce(reason === 'missing' ? page(items.tl_1, 'offset=0') : jsonResponse(500, {}))
    await click(el, 'list-create-submit')
    await flush()
    expect(itemReads()).toBe(2)
    expect(shown(el, 'list-create-message')).toBeNull()
    expect(shown(el, 'tasks-list-detail-created-hidden')).toBeNull()
  })

  it('wraps the filter controls and lets them shrink on narrow screens', async () => {
    const el = await mountAt('/task-lists/tl_1')
    expect(sort(el).matches('.tasks-list-page__filters > div > select')).toBe(true)
    const source = (await import('../src/views/tasks/TaskListView.vue?raw')).default
    expect(source).toMatch(/\.tasks-list-page__filters\s*\{[^}]*flex-wrap:\s*wrap;/)
    expect(source).toMatch(/\.tasks-list-page__filters > div\s*\{[^}]*min-width:\s*0;/)
    expect(source).toMatch(/\.tasks-list-page__filters input,\s*\.tasks-list-page__filters select\s*\{[^}]*max-width:\s*100%;/)
  })
})

// ---------------------------------------------------------------------------------------------
// Controls by role (design §5.1)
// ---------------------------------------------------------------------------------------------

describe('list page — controls by role', () => {
  it('owner: rename, archive, add a task, remove a task', async () => {
    const el = await mountAt('/task-lists/tl_1')
    expect(controls(el)).toEqual({ rename: true, archive: true, unarchive: false, addTask: true, removeTask: true })
    expect(must(el, 'tasks-list-detail-role').getAttribute('data-role')).toBe('owner')
  })

  it('edit: the same controls as the owner', async () => {
    lists.tl_1 = listBody('tl_1', { myRole: 'edit', createdBy: 'u9', ownerId: 'u9' })
    const el = await mountAt('/task-lists/tl_1')
    expect(controls(el)).toEqual({ rename: true, archive: true, unarchive: false, addTask: true, removeTask: true })
    expect(text(el, 'tasks-list-detail-role')).toBe('我的角色：可编辑')
  })

  it('read, not the creator: no write control at all', async () => {
    lists.tl_1 = listBody('tl_1', { myRole: 'read', createdBy: 'u9', ownerId: 'u9' })
    const el = await mountAt('/task-lists/tl_1')
    expect(controls(el)).toEqual({ rename: false, archive: false, unarchive: false, addTask: false, removeTask: false })
    expect(text(el, 'tasks-list-detail-role')).toBe('我的角色：只读')
    expect(itemRows(el)).toHaveLength(2)
  })

  it('read and the creator: archive only', async () => {
    lists.tl_1 = listBody('tl_1', { myRole: 'read', createdBy: 'u1', ownerId: 'u9' })
    const el = await mountAt('/task-lists/tl_1')
    expect(controls(el)).toEqual({ rename: false, archive: true, unarchive: false, addTask: false, removeTask: false })
  })

  it('read and the creator of an archived list: unarchive only', async () => {
    lists.tl_1 = listBody('tl_1', { myRole: 'read', createdBy: 'u1', ownerId: 'u9', archivedAt: '2031-02-01T00:00:00.000Z' })
    const el = await mountAt('/task-lists/tl_1')
    expect(controls(el)).toEqual({ rename: false, archive: false, unarchive: true, addTask: false, removeTask: false })
  })

  it('read, the creator, but the viewer id could not be resolved: the creator half stays hidden', async () => {
    lists.tl_1 = listBody('tl_1', { myRole: 'read', createdBy: 'u1', ownerId: 'u9' })
    h_.getCurrentUserId.mockResolvedValue(null)
    const el = await mountAt('/task-lists/tl_1')
    expect(controls(el).archive).toBe(false)
  })

  it('read, the creator, while the viewer id is still resolving: hidden until it is known', async () => {
    lists.tl_1 = listBody('tl_1', { myRole: 'read', createdBy: 'u1', ownerId: 'u9' })
    const viewer = deferred<string | null>()
    h_.getCurrentUserId.mockReturnValue(viewer.promise)
    const el = await mountAt('/task-lists/tl_1')
    expect(controls(el).archive).toBe(false)
    viewer.resolve('u1')
    await flush()
    expect(controls(el).archive).toBe(true)
  })

  it('read, the creator, when resolving the viewer id throws: hidden', async () => {
    lists.tl_1 = listBody('tl_1', { myRole: 'read', createdBy: 'u1', ownerId: 'u9' })
    h_.getCurrentUserId.mockRejectedValue(new Error('no session'))
    const el = await mountAt('/task-lists/tl_1')
    expect(controls(el).archive).toBe(false)
  })

  it('an archived list owned by me: the archived mark and unarchive instead of archive', async () => {
    lists.tl_1 = listBody('tl_1', { archivedAt: '2031-02-01T00:00:00.000Z' })
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, 'tasks-list-detail-archived')).toBe('已归档')
    expect(controls(el)).toEqual({ rename: true, archive: false, unarchive: true, addTask: true, removeTask: true })
  })

  it('there is no delete control for the list', async () => {
    const el = await mountAt('/task-lists/tl_1')
    const texts = Array.from(el.querySelectorAll('button')).map((button) => button.textContent?.trim())
    expect(texts).not.toContain('删除')
    expect(texts).not.toContain('删除清单')
  })
})

// ---------------------------------------------------------------------------------------------
// Rename
// ---------------------------------------------------------------------------------------------

describe('list page — rename', () => {
  it('opens prefilled with the current name; cancel closes it and sends nothing', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-rename')
    expect((must(el, 'tasks-list-detail-rename-input') as HTMLInputElement).value).toBe('Groceries')
    await click(el, 'tasks-list-detail-rename-cancel')
    expect(shown(el, 'tasks-list-detail-rename-form')).toBeNull()
    must(el, 'tasks-list-detail-rename')
    expect(writes()).toEqual([])
  })

  it('ok: the body carries the normalized name, the form closes, the list is read again and the lists bus hears it once', async () => {
    const bus = watchBus()
    const el = await mountAt('/task-lists/tl_1')
    await rename(el, '  Weekly shop  ')
    expect(requests('PATCH', '/api/task-lists/tl_1').map(([, init]) => init?.body)).toEqual([JSON.stringify({ name: 'Weekly shop' })])
    expect(shown(el, 'tasks-list-detail-rename-form')).toBeNull()
    expect(listReads()).toBe(2)
    expect(text(el, 'tasks-list-detail-title')).toBe('Weekly shop')
    expect(bus).toHaveBeenCalledTimes(1)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('the same name, typed again, is still sent (the server answers a no-op 200) and the list is read again', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-rename')
    await typeInto(el, 'tasks-list-detail-rename-input', 'Other')
    await typeInto(el, 'tasks-list-detail-rename-input', lists.tl_1.name)
    await submit(el, 'tasks-list-detail-rename-form')
    expect(requests('PATCH', '/api/task-lists/tl_1')).toHaveLength(1)
    expect(listReads()).toBe(2)
  })

  it('the save button is disabled while the name is blank', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-rename')
    await typeInto(el, 'tasks-list-detail-rename-input', '   ')
    expect(disabled(el, 'tasks-list-detail-rename-submit')).toBe(true)
  })

  it.each([
    ['zero-width marks only', '​‌', '名称不能为空'],
    ['101 code points', '\u{1F600}'.repeat(101), '名称过长'],
    ['U+0000', 'a\u0000b', '名称不能为空'],
  ] as const)('pre-check (%s) renders inline and sends nothing', async (_label, value, copy) => {
    const el = await mountAt('/task-lists/tl_1')
    await rename(el, value)
    expect(text(el, 'tasks-list-detail-rename-error')).toBe(copy)
    expect(must(el, 'tasks-list-detail-rename-input').getAttribute('aria-invalid')).toBe('true')
    expect(must(el, 'tasks-list-detail-rename-input').getAttribute('aria-describedby')).toBe('tasks-list-detail-rename-error')
    expect(writes()).toEqual([])
  })

  it('100 code points pass the pre-check', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await rename(el, '\u{1F600}'.repeat(100))
    expect(requests('PATCH', '/api/task-lists/tl_1')).toHaveLength(1)
  })

  it.each([
    ['INVALID_NAME', '名称不能为空'],
    ['NAME_TOO_LONG', '名称过长'],
    ['SOMETHING_NEW', '操作失败，请稍后重试'],
  ] as const)('the server answering 422 %s renders inline; the form stays open and the list is not read again', async (code, copy) => {
    h_.renameReply.mockImplementation(() => jsonResponse(422, { error: { code } }))
    const bus = watchBus()
    const el = await mountAt('/task-lists/tl_1')
    await rename(el, 'Weekly shop')
    expect(text(el, 'tasks-list-detail-rename-error')).toBe(copy)
    expect((must(el, 'tasks-list-detail-rename-input') as HTMLInputElement).value).toBe('Weekly shop')
    expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
    expect(listReads()).toBe(1)
    expect(bus).not.toHaveBeenCalled()
  })

  it.each([
    ['404', NOT_FOUND, '清单不可用或你已不是成员'],
    ['403', () => jsonResponse(403, { error: 'Insufficient permissions' }), '您没有权限修改此清单'],
    ['500', () => jsonResponse(500, {}), '操作失败，请稍后重试'],
    ['a malformed 200', () => jsonResponse(200, { id: 'tl_1' }), '操作失败，请稍后重试'],
    ['a transport failure', () => Promise.reject(new Error('offline')), '操作失败，请稍后重试'],
  ] as const)('a %s takes the page banner', async (_label, reply, copy) => {
    h_.renameReply.mockImplementation(reply)
    const el = await mountAt('/task-lists/tl_1')
    await rename(el, 'Weekly shop')
    expect(text(el, 'tasks-list-detail-banner')).toBe(copy)
    expect(must(el, 'tasks-list-detail-banner').getAttribute('role')).toBe('alert')
    expect(shown(el, 'tasks-list-detail-rename-error')).toBeNull()
  })

  it('422 ORG_MISSING switches to the org guidance block', async () => {
    h_.renameReply.mockImplementation(() => jsonResponse(422, { error: { code: 'ORG_MISSING' } }))
    const el = await mountAt('/task-lists/tl_1')
    await rename(el, 'Weekly shop')
    must(el, 'tasks-view-org-missing')
    expect(shown(el, 'tasks-list-detail')).toBeNull()
  })

  it('typing again clears the inline error', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await rename(el, '​')
    must(el, 'tasks-list-detail-rename-error')
    await typeInto(el, 'tasks-list-detail-rename-input', 'Weekly shop')
    expect(shown(el, 'tasks-list-detail-rename-error')).toBeNull()
  })

  it('the next write clears the banner of the last one', async () => {
    h_.renameReply.mockImplementationOnce(() => jsonResponse(500, {}))
    const el = await mountAt('/task-lists/tl_1')
    await rename(el, 'Weekly shop')
    must(el, 'tasks-list-detail-banner')
    await submit(el, 'tasks-list-detail-rename-form')
    expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------
// Archive / unarchive
// ---------------------------------------------------------------------------------------------

describe('list page — archive and unarchive', () => {
  it('archive: POST …/archive with no body, the list is read again, the mark and unarchive appear, the lists bus hears it', async () => {
    const bus = watchBus()
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-archive')
    expect(requests('POST', '/api/task-lists/tl_1/archive')).toEqual([['/api/task-lists/tl_1/archive', { method: 'POST' }]])
    expect(listReads()).toBe(2)
    expect(text(el, 'tasks-list-detail-archived')).toBe('已归档')
    expect(shown(el, 'tasks-list-detail-archive')).toBeNull()
    expect(text(el, 'tasks-list-detail-unarchive')).toBe('取消归档')
    expect(bus).toHaveBeenCalledTimes(1)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('unarchive: POST …/unarchive, the list is read again, the mark goes, the lists bus hears it', async () => {
    lists.tl_1 = listBody('tl_1', { archivedAt: '2031-02-01T00:00:00.000Z' })
    const bus = watchBus()
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-unarchive')
    expect(requests('POST', '/api/task-lists/tl_1/unarchive')).toHaveLength(1)
    expect(requests('POST', '/api/task-lists/tl_1/archive')).toHaveLength(0)
    expect(listReads()).toBe(2)
    expect(shown(el, 'tasks-list-detail-archived')).toBeNull()
    must(el, 'tasks-list-detail-archive')
    expect(bus).toHaveBeenCalledTimes(1)
  })

  it('the page shows what the re-read says, not the write response', async () => {
    h_.archiveReply.mockImplementation((id: string) => jsonResponse(200, { ...lists[id], archivedAt: '2031-02-01T00:00:00.000Z' }))
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-archive')
    // The fake server state was not changed by that reply, so the re-read still says not archived.
    expect(shown(el, 'tasks-list-detail-archived')).toBeNull()
    expect(listReads()).toBe(2)
  })

  it.each([
    ['404', NOT_FOUND, '清单不可用或你已不是成员'],
    ['403', () => jsonResponse(403, { error: 'Insufficient permissions' }), '您没有权限修改此清单'],
    ['500', () => jsonResponse(500, {}), '操作失败，请稍后重试'],
    ['an unexpected 422 code', () => jsonResponse(422, { error: { code: 'SOMETHING_NEW' } }), '操作失败，请稍后重试'],
  ] as const)('archive answered with a %s: the page banner, nothing re-read, the bus silent', async (_label, reply, copy) => {
    h_.archiveReply.mockImplementation(reply)
    const bus = watchBus()
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-archive')
    expect(text(el, 'tasks-list-detail-banner')).toBe(copy)
    expect(listReads()).toBe(1)
    expect(bus).not.toHaveBeenCalled()
  })

  it('archive answered 422 ORG_MISSING switches to the org guidance block', async () => {
    h_.archiveReply.mockImplementation(() => jsonResponse(422, { error: { code: 'ORG_MISSING' } }))
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-archive')
    must(el, 'tasks-view-org-missing')
  })
})

// ---------------------------------------------------------------------------------------------
// Add a task / remove a task (PR-3a S7)
// ---------------------------------------------------------------------------------------------

describe('list page — add a task', () => {
  it('the submit button is disabled for a blank id, and a submitted blank id sends nothing', async () => {
    const el = await mountAt('/task-lists/tl_1')
    expect(disabled(el, 'tasks-list-detail-add-task-submit')).toBe(true)
    await addTask(el, '   ')
    expect(writes()).toEqual([])
  })

  it('ok: the trimmed id is sent, the input clears and the items are read again; no bus hears it', async () => {
    const bus = watchBus()
    const el = await mountAt('/task-lists/tl_1')
    await addTask(el, '  t9  ')
    expect(requests('POST', '/api/task-lists/tl_1/items').map(([, init]) => init?.body)).toEqual([JSON.stringify({ taskId: 't9' })])
    expect((must(el, 'tasks-list-detail-add-task-input') as HTMLInputElement).value).toBe('')
    expect(itemReads()).toBe(2)
    expect(itemRows(el).map((row) => row[0])).toEqual(['t1', 't2', 't9'])
    expect(listReads()).toBe(1)
    expect(bus).not.toHaveBeenCalled()
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it.each([
    ['422 INVALID_TASK', () => jsonResponse(422, { error: { code: 'INVALID_TASK' } }), '无效的任务'],
    ['422 LIMIT', () => jsonResponse(422, { error: { code: 'LIMIT' } }), '一个任务最多属于 10 个清单'],
    ['422 with a code outside the contract', () => jsonResponse(422, { error: { code: 'SOMETHING_NEW' } }), '操作失败，请稍后重试'],
    ['404', NOT_FOUND, '任务不存在、你不是它的创建人或负责人，或清单不可用'],
  ] as const)('%s renders next to the form and keeps the typed id', async (_label, reply, copy) => {
    h_.addItemReply.mockImplementation(reply)
    const el = await mountAt('/task-lists/tl_1')
    await addTask(el, 't9')
    expect(text(el, 'tasks-list-detail-add-task-error')).toBe(copy)
    expect(must(el, 'tasks-list-detail-add-task-input').getAttribute('aria-invalid')).toBe('true')
    expect((must(el, 'tasks-list-detail-add-task-input') as HTMLInputElement).value).toBe('t9')
    expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
    expect(itemReads()).toBe(1)
  })

  it.each([
    ['403', () => jsonResponse(403, { error: 'Insufficient permissions' }), '您没有权限修改此清单'],
    ['500', () => jsonResponse(500, {}), '操作失败，请稍后重试'],
  ] as const)('a %s takes the page banner', async (_label, reply, copy) => {
    h_.addItemReply.mockImplementation(reply)
    const el = await mountAt('/task-lists/tl_1')
    await addTask(el, 't9')
    expect(text(el, 'tasks-list-detail-banner')).toBe(copy)
    expect(shown(el, 'tasks-list-detail-add-task-error')).toBeNull()
  })

  it('422 ORG_MISSING switches to the org guidance block', async () => {
    h_.addItemReply.mockImplementation(() => jsonResponse(422, { error: { code: 'ORG_MISSING' } }))
    const el = await mountAt('/task-lists/tl_1')
    await addTask(el, 't9')
    must(el, 'tasks-view-org-missing')
  })

  it('typing again clears the inline error', async () => {
    h_.addItemReply.mockImplementation(NOT_FOUND)
    const el = await mountAt('/task-lists/tl_1')
    await addTask(el, 't9')
    must(el, 'tasks-list-detail-add-task-error')
    await typeInto(el, 'tasks-list-detail-add-task-input', 't8')
    expect(shown(el, 'tasks-list-detail-add-task-error')).toBeNull()
  })
})

describe('list page — remove a task', () => {
  it('asks first, inline: the remove button opens a confirmation, cancel sends nothing', async () => {
    const el = await mountAt('/task-lists/tl_1')
    expect(must(el, 'tasks-list-detail-item-remove').getAttribute('aria-label')).toBe('将「Task One」移出清单')
    await click(el, 'tasks-list-detail-item-remove')
    expect(text(el, 'tasks-list-detail-item-remove-confirm')).toContain('确认将此任务移出清单？')
    await click(el, 'tasks-list-detail-item-remove-confirm-cancel')
    expect(shown(el, 'tasks-list-detail-item-remove-confirm')).toBeNull()
    expect(writes()).toEqual([])
  })

  it('confirmed: DELETE …/items/:taskId, then the items are read again; no bus hears it', async () => {
    const bus = watchBus()
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-item-remove')
    await click(el, 'tasks-list-detail-item-remove-confirm-yes')
    expect(requests('DELETE', '/api/task-lists/tl_1/items/t1')).toEqual([['/api/task-lists/tl_1/items/t1', { method: 'DELETE' }]])
    expect(itemReads()).toBe(2)
    expect(itemRows(el).map((row) => row[0])).toEqual(['t2'])
    expect(bus).not.toHaveBeenCalled()
  })

  it('a task id that is not a safe path segment never reaches the transport', async () => {
    items.tl_1 = [item('..', 'Dots')]
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-item-remove')
    await click(el, 'tasks-list-detail-item-remove-confirm-yes')
    expect(writes()).toEqual([])
    expect(text(el, 'tasks-list-detail-banner')).toBe('清单不可用或你已不是成员')
  })

  it.each([
    ['404', NOT_FOUND, '清单不可用或你已不是成员'],
    ['403', () => jsonResponse(403, { error: 'Insufficient permissions' }), '您没有权限修改此清单'],
    ['500', () => jsonResponse(500, {}), '操作失败，请稍后重试'],
  ] as const)('a %s takes the page banner; the confirmation closes; nothing is re-read', async (_label, reply, copy) => {
    h_.removeItemReply.mockImplementation(reply)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-item-remove')
    await click(el, 'tasks-list-detail-item-remove-confirm-yes')
    expect(text(el, 'tasks-list-detail-banner')).toBe(copy)
    expect(shown(el, 'tasks-list-detail-item-remove-confirm')).toBeNull()
    expect(itemReads()).toBe(1)
  })
})

// ---------------------------------------------------------------------------------------------
// One write at a time
// ---------------------------------------------------------------------------------------------

// [fe-50]: the remove confirmation and the rename form each replace the button that opened them, and
// cancel brings it back; the control the viewer used is gone either way. Each cell focuses the
// control it activates (a keyboard user's Enter) and checks the exact control focus moved to.
describe('list page — focus when the remove confirmation or the rename form opens and closes ([fe-50])', () => {
  async function press(control: HTMLElement): Promise<void> {
    control.focus()
    control.click()
    await flush()
  }

  function rowOf(el: HTMLElement, taskId: string): HTMLElement {
    const found = shownAll(el, 'tasks-list-detail-item').find((row) => row.getAttribute('data-task-id') === taskId)
    expect(found, `expected the row of ${taskId}`).toBeTruthy()
    return found as HTMLElement
  }

  it("opening a task's remove confirmation focuses its confirm button, which the prompt describes", async () => {
    const el = await mountAt('/task-lists/tl_1')
    await press(must(rowOf(el, 't2'), 'tasks-list-detail-item-remove'))
    const yes = must(rowOf(el, 't2'), 'tasks-list-detail-item-remove-confirm-yes')
    expect(document.activeElement).toBe(yes)
    const prompt = must(rowOf(el, 't2'), 'tasks-list-detail-item-remove-prompt')
    expect(prompt.textContent?.trim()).toBe('确认将此任务移出清单？')
    expect(yes.getAttribute('aria-describedby')).toBe(prompt.id)
    expect(document.getElementById(prompt.id)).toBe(prompt)
  })

  it("cancelling it focuses that task's remove button again", async () => {
    const el = await mountAt('/task-lists/tl_1')
    await press(must(rowOf(el, 't2'), 'tasks-list-detail-item-remove'))
    await press(must(rowOf(el, 't2'), 'tasks-list-detail-item-remove-confirm-cancel'))
    expect(shown(el, 'tasks-list-detail-item-remove-confirm')).toBeNull()
    expect(document.activeElement).toBe(must(rowOf(el, 't2'), 'tasks-list-detail-item-remove'))
    expect(writes()).toEqual([])
  })

  it.each([true, false])('does not undo a rename someone else made while the form was open and untouched (seen here: %s)', async (seen) => {
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-rename')
    lists.tl_1 = listBody('tl_1', { name: 'Theirs' })
    if (seen) {
      window.dispatchEvent(new Event('blur'))
      window.dispatchEvent(new Event('focus'))
      await flush(32)
      expect(text(el, 'tasks-list-detail-title')).toBe('Theirs')
    }
    await submit(el, 'tasks-list-detail-rename-form')
    await flush()
    expect(requests('PATCH', '/api/task-lists/tl_1')).toEqual([])
    expect(shown(el, 'tasks-list-detail-rename-form')).toBeNull()
    expect(document.activeElement).toBe(must(el, 'tasks-list-detail-rename'))
  })

  it('keeps a lost list off the page when an older read answers late', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(el, 'list-create-title', 'Mine')
    h_.createReply.mockReturnValueOnce(NOT_FOUND())
    await click(el, 'list-create-submit')
    const old = deferred<Response>()
    h_.listReply.mockReturnValueOnce(old.promise).mockReturnValueOnce(NOT_FOUND())
    await click(el, 'list-create-reload')
    window.dispatchEvent(new Event('blur'))
    window.dispatchEvent(new Event('focus'))
    await flush(32)
    must(el, 'tasks-list-detail-not-found')
    old.resolve(jsonResponse(200, lists.tl_1))
    await flush(32)
    must(el, 'tasks-list-detail-not-found')
    expect(shown(el, 'tasks-list-detail')).toBeNull()
  })

  it('opening rename focuses the name input', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await press(must(el, 'tasks-list-detail-rename'))
    expect(document.activeElement).toBe(must(el, 'tasks-list-detail-rename-input'))
  })

  it('cancelling rename focuses the rename button again', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await press(must(el, 'tasks-list-detail-rename'))
    await press(must(el, 'tasks-list-detail-rename-cancel'))
    expect(shown(el, 'tasks-list-detail-rename-form')).toBeNull()
    expect(document.activeElement).toBe(must(el, 'tasks-list-detail-rename'))
    expect(writes()).toEqual([])
  })
})

describe('list page — one write at a time', () => {
  it('while a rename is in flight every write control is disabled, and other submits send nothing', async () => {
    const pending = deferred<Response>()
    h_.renameReply.mockImplementation(() => pending.promise)
    const el = await mountAt('/task-lists/tl_1')
    await rename(el, 'Weekly shop')
    expect(must(el, 'tasks-list-detail').getAttribute('aria-busy')).toBe('true')
    for (const id of [
      'tasks-list-detail-rename-input',
      'tasks-list-detail-rename-submit',
      'tasks-list-detail-rename-cancel',
      'tasks-list-detail-archive',
      'tasks-list-detail-add-task-input',
      'tasks-list-detail-add-task-submit',
      'tasks-list-detail-pick-task',
      'list-create-title',
      'list-create-submit',
      'tasks-list-detail-item-remove',
    ]) {
      expect(disabled(el, id), id).toBe(true)
    }
    await submit(el, 'tasks-list-detail-rename-form')
    await typeInto(el, 'list-create-title', 'Second write')
    await submit(el, 'list-create-form')
    await typeInto(el, 'tasks-list-detail-add-task-input', 't9')
    await submit(el, 'tasks-list-detail-add-task-form')
    expect(writes()).toHaveLength(1)
    pending.resolve(jsonResponse(200, { ...lists.tl_1, name: 'Weekly shop' }))
    await flush()
    expect(disabled(el, 'tasks-list-detail-archive')).toBe(false)
  })

  it('while archive is in flight a second click and a rename send nothing', async () => {
    const pending = deferred<Response>()
    h_.archiveReply.mockImplementation(() => pending.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-archive')
    expect(disabled(el, 'tasks-list-detail-archive')).toBe(true)
    expect(disabled(el, 'tasks-list-detail-rename')).toBe(true)
    ;(must(el, 'tasks-list-detail-archive') as HTMLButtonElement).disabled = false
    await click(el, 'tasks-list-detail-archive')
    expect(writes()).toHaveLength(1)
    pending.resolve(jsonResponse(200, lists.tl_1))
    await flush()
  })

  it('while an add is in flight the remove and archive controls are disabled; a remove confirmation sends nothing', async () => {
    const pending = deferred<Response>()
    h_.addItemReply.mockImplementation(() => pending.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-item-remove')
    await addTask(el, 't9')
    expect(disabled(el, 'tasks-list-detail-item-remove-confirm-yes')).toBe(true)
    expect(disabled(el, 'tasks-list-detail-archive')).toBe(true)
    ;(must(el, 'tasks-list-detail-item-remove-confirm-yes') as HTMLButtonElement).disabled = false
    await click(el, 'tasks-list-detail-item-remove-confirm-yes')
    expect(writes()).toHaveLength(1)
    pending.resolve(jsonResponse(200, { listId: 'tl_1', taskId: 't9' }))
    await flush()
  })

  it('the controls come back after the re-read that follows an ok, not before', async () => {
    const reread = deferred<Response>()
    let reads = 0
    h_.listReply.mockImplementation((id: string) => {
      reads += 1
      return reads === 2 ? reread.promise : jsonResponse(200, lists[id])
    })
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-archive')
    // The archive answered; the re-read is still out: the page keeps its content, writes stay off.
    must(el, 'tasks-list-detail')
    expect(disabled(el, 'tasks-list-detail-rename')).toBe(true)
    reread.resolve(jsonResponse(200, lists.tl_1))
    await flush()
    expect(disabled(el, 'tasks-list-detail-rename')).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------
// Route edges and late results
// ---------------------------------------------------------------------------------------------

describe('list page — another list, and results that land late', () => {
  it('a route edge resets drafts, errors, the confirmation, the banner and the activity panel, then reads the new list', async () => {
    h_.addItemReply.mockImplementation(NOT_FOUND)
    h_.archiveReply.mockImplementation(() => jsonResponse(500, {}))
    // t1 is in both lists, so a confirmation left open on it would show on the new list too.
    items.tl_2 = [item('t3', 'Task Three'), item('t1', 'Task One')]
    const el = await mountAt('/task-lists/tl_1')
    await addTask(el, 't9')
    must(el, 'tasks-list-detail-add-task-error')
    await click(el, 'tasks-list-detail-item-remove')
    await click(el, 'tasks-list-detail-rename')
    await typeInto(el, 'tasks-list-detail-rename-input', '​')
    await submit(el, 'tasks-list-detail-rename-form')
    must(el, 'tasks-list-detail-rename-error')
    await click(el, 'tasks-list-detail-events-toggle')
    must(el, 'tasks-list-detail-events')
    // Last before the edge: every other write here clears the banner when it starts.
    await click(el, 'tasks-list-detail-archive')
    must(el, 'tasks-list-detail-banner')
    must(el, 'tasks-list-detail-add-task-error')
    must(el, 'tasks-list-detail-item-remove-confirm')
    must(el, 'tasks-list-detail-rename-error')

    await go('/task-lists/tl_2')
    expect(text(el, 'tasks-list-detail-title')).toBe('Chores')
    expect(listReads('tl_2')).toBe(1)
    expect(itemReads('tl_2')).toBe(1)
    expect(itemRows(el)).toEqual([['t3', 'Task Three'], ['t1', 'Task One']])
    expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
    expect(shown(el, 'tasks-list-detail-add-task-error')).toBeNull()
    expect((must(el, 'tasks-list-detail-add-task-input') as HTMLInputElement).value).toBe('')
    expect(shown(el, 'tasks-list-detail-item-remove-confirm')).toBeNull()
    expect(shown(el, 'tasks-list-detail-rename-form')).toBeNull()
    expect(shown(el, 'tasks-list-detail-events')).toBeNull()
    expect(must(el, 'tasks-list-detail-events-toggle').getAttribute('aria-expanded')).toBe('false')
  })

  it('a list read that lands after the route moved on does not paint over the new list', async () => {
    const first = deferred<Response>()
    h_.listReply.mockImplementation((id: string) => (id === 'tl_1' ? first.promise : jsonResponse(200, lists[id])))
    const el = await mountAt('/task-lists/tl_1')
    await go('/task-lists/tl_2')
    expect(text(el, 'tasks-list-detail-title')).toBe('Chores')
    first.resolve(jsonResponse(200, lists.tl_1))
    await flush()
    expect(text(el, 'tasks-list-detail-title')).toBe('Chores')
  })

  it('an items read that lands after the route moved on does not paint over the new list', async () => {
    const first = deferred<Response>()
    h_.itemsReply.mockImplementation((id: string, query: string) => (id === 'tl_1' ? first.promise : page(items[id], query)))
    const el = await mountAt('/task-lists/tl_1')
    await go('/task-lists/tl_2')
    expect(itemRows(el)).toEqual([['t3', 'Task Three']])
    first.resolve(page(items.tl_1, 'offset=0'))
    await flush()
    expect(itemRows(el)).toEqual([['t3', 'Task Three']])
  })

  it('an archive answered after the route moved on: no re-read, nothing painted on the new list, the bus still hears it once', async () => {
    const pending = deferred<Response>()
    h_.archiveReply.mockImplementation(() => pending.promise)
    const bus = watchBus()
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-archive')
    await go('/task-lists/tl_2')
    expect(disabled(el, 'tasks-list-detail-archive')).toBe(false)
    pending.resolve(jsonResponse(200, { ...lists.tl_1, archivedAt: '2031-02-01T00:00:00.000Z' }))
    await flush()
    expect(listReads('tl_1')).toBe(1)
    // Not re-read under the list now showing either.
    expect(listReads('tl_2')).toBe(1)
    expect(text(el, 'tasks-list-detail-title')).toBe('Chores')
    expect(shown(el, 'tasks-list-detail-archived')).toBeNull()
    expect(bus).toHaveBeenCalledTimes(1)
  })

  it('a rename answered with a 403 after the route moved on paints no banner', async () => {
    const pending = deferred<Response>()
    h_.renameReply.mockImplementation(() => pending.promise)
    const el = await mountAt('/task-lists/tl_1')
    await rename(el, 'Weekly shop')
    await go('/task-lists/tl_2')
    pending.resolve(jsonResponse(403, { error: 'Insufficient permissions' }))
    await flush()
    expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
  })

  it('an add answered with a 404 after the route moved on paints no inline error', async () => {
    const pending = deferred<Response>()
    h_.addItemReply.mockImplementation(() => pending.promise)
    const el = await mountAt('/task-lists/tl_1')
    await addTask(el, 't9')
    await go('/task-lists/tl_2')
    pending.resolve(NOT_FOUND())
    await flush()
    expect(shown(el, 'tasks-list-detail-add-task-error')).toBeNull()
  })

  it('a remove answered after the route moved on reads nothing — not the old list\'s items, nothing for the new list either', async () => {
    const pending = deferred<Response>()
    h_.removeItemReply.mockImplementation(() => pending.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-item-remove')
    await click(el, 'tasks-list-detail-item-remove-confirm-yes')
    await go('/task-lists/tl_2')
    const before = fetchCalls().length
    pending.resolve(jsonResponse(200, { listId: 'tl_1', taskId: 't1' }))
    await flush()
    expect(fetchCalls().slice(before)).toEqual([])
    expect(itemReads('tl_1')).toBe(1)
    expect(itemRows(el)).toEqual([['t3', 'Task Three']])
  })

  it('a remove answered with a 404 after the route moved on paints no banner', async () => {
    const pending = deferred<Response>()
    h_.removeItemReply.mockImplementation(() => pending.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-item-remove')
    await click(el, 'tasks-list-detail-item-remove-confirm-yes')
    await go('/task-lists/tl_2')
    pending.resolve(NOT_FOUND())
    await flush()
    expect(text(el, 'tasks-list-detail-title')).toBe('Chores')
    expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
  })

  // Left for a task page: that route has an `:id` too, so a result acted on after leaving would
  // read under the task's id.
  it('a rename answered after the page was left for a task: no list read at all, the bus still hears it once', async () => {
    const pending = deferred<Response>()
    h_.renameReply.mockImplementation(() => pending.promise)
    const bus = watchBus()
    const el = await mountAt('/task-lists/tl_1')
    await rename(el, 'Weekly shop')
    await go('/tasks/t1')
    must(el, 'other-page')
    const before = fetchCalls().length
    pending.resolve(jsonResponse(200, { ...lists.tl_1, name: 'Weekly shop' }))
    await flush()
    expect(fetchCalls().slice(before)).toEqual([])
    expect(listReads()).toBe(1)
    expect(bus).toHaveBeenCalledTimes(1)
  })

  it('an add answered after the page was left for a task: no items read at all', async () => {
    const pending = deferred<Response>()
    h_.addItemReply.mockImplementation(() => pending.promise)
    const el = await mountAt('/task-lists/tl_1')
    await addTask(el, 't9')
    await go('/tasks/t1')
    const before = fetchCalls().length
    pending.resolve(jsonResponse(200, { listId: 'tl_1', taskId: 't9' }))
    await flush()
    expect(fetchCalls().slice(before)).toEqual([])
    expect(itemReads()).toBe(1)
  })

  it('a remove answered after the page was left for a task: no request at all, none under the task id', async () => {
    const pending = deferred<Response>()
    h_.removeItemReply.mockImplementation(() => pending.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-item-remove')
    await click(el, 'tasks-list-detail-item-remove-confirm-yes')
    await go('/tasks/t1')
    must(el, 'other-page')
    const before = fetchCalls().length
    pending.resolve(jsonResponse(200, { listId: 'tl_1', taskId: 't1' }))
    await flush()
    expect(fetchCalls().slice(before)).toEqual([])
  })

  it('a context read that lands after the page was left sends no list request', async () => {
    const context = deferred<{ state: string; orgId: string }>()
    h_.loadTasksContext.mockImplementation(() => context.promise)
    const el = await mountAt('/task-lists/tl_1')
    must(el, 'tasks-list-detail-loading')
    await go('/tasks/t1')
    must(el, 'other-page')
    const before = fetchCalls().length
    context.resolve({ state: 'ready', orgId: 'org1' })
    await flush()
    expect(fetchCalls().slice(before)).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------
// The activity panel (`…/events`, PR-3a S5)
// ---------------------------------------------------------------------------------------------

describe('list page — activity', () => {
  it('is closed until asked for, and nothing is read before', async () => {
    const el = await mountAt('/task-lists/tl_1')
    expect(must(el, 'tasks-list-detail-events-toggle').getAttribute('aria-expanded')).toBe('false')
    expect(text(el, 'tasks-list-detail-events-toggle')).toBe('动态')
    expect(shown(el, 'tasks-list-detail-events')).toBeNull()
    expect(fetchCalls().filter(([path]) => path.includes('/events'))).toEqual([])
  })

  it('opening reads the first page; each event shows who, the word for its type and when; an unknown type shows as sent', async () => {
    events.tl_1 = [
      event('ev3', 'archived', { actorId: 'u2' }),
      event('ev2', 'renamed'),
      event('ev1', 'something_new'),
    ]
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(must(el, 'tasks-list-detail-events-toggle').getAttribute('aria-expanded')).toBe('true')
    expect(requests('GET', '/api/task-lists/tl_1/events?limit=100&offset=0')).toHaveLength(1)
    const rows = shownAll(el, 'tasks-list-detail-event').map((row) => [
      row.getAttribute('data-event-type'),
      row.querySelector('[data-testid="tasks-list-detail-event-actor"]')?.textContent?.trim(),
      row.querySelector('[data-testid="tasks-list-detail-event-type"]')?.textContent?.trim(),
    ])
    expect(rows).toEqual([
      ['archived', 'u2', '归档了清单'],
      ['renamed', 'u1', '重命名了清单'],
      ['something_new', 'u1', 'something_new'],
    ])
    expect(text(el, 'tasks-list-detail-event-time')).toBe(formatViewerInstant('2031-03-01T08:00:00.000Z', undefined, 'zh-CN'))
  })

  it('every word of the closed set renders its copy', async () => {
    const words: Array<[string, string]> = [
      ['created', '创建了清单'],
      ['renamed', '重命名了清单'],
      ['archived', '归档了清单'],
      ['unarchived', '取消归档了清单'],
      ['owner_transferred', '转让了所有权'],
      ['member_added', '添加了成员'],
      ['member_removed', '移除了成员'],
      ['member_role_changed', '更改了成员角色'],
      ['item_added', '加入了任务'],
      ['item_removed', '移出了任务'],
      ['group_created', '新建了分组'],
      ['group_renamed', '重命名了分组'],
      ['group_deleted', '删除了分组'],
      ['field_bound', '绑定了字段'],
      ['field_unbound', '解绑了字段'],
    ]
    events.tl_1 = words.map(([type], i) => event(`ev${i}`, type))
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(shownAll(el, 'tasks-list-detail-event-type').map((node) => node.textContent?.trim())).toEqual(words.map(([, copy]) => copy))
  })

  it('empty and failed reads are told apart', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(text(el, 'tasks-list-detail-events-empty')).toBe('暂无动态')
    await click(el, 'tasks-list-detail-events-toggle')
    h_.eventsReply.mockImplementation(NOT_FOUND)
    await click(el, 'tasks-list-detail-events-toggle')
    expect(text(el, 'tasks-list-detail-events-error')).toBe('加载动态失败，请稍后重试')
    expect(shown(el, 'tasks-list-detail-events-empty')).toBeNull()
  })

  it('load more pages by 100 until total; a row seen twice is kept once', async () => {
    events.tl_1 = Array.from({ length: 150 }, (_, i) => event(`ev${String(i).padStart(3, '0')}`, 'renamed'))
    h_.eventsReply.mockImplementation((id: string, query: string) => {
      const offset = Number(new URLSearchParams(query).get('offset'))
      if (offset === 0) return page(events[id], query)
      return jsonResponse(200, { items: [events[id][99], ...events[id].slice(100)], total: 150 })
    })
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(shownAll(el, 'tasks-list-detail-event')).toHaveLength(100)
    expect(text(el, 'tasks-list-detail-events-more')).toBe('加载更多')
    await click(el, 'tasks-list-detail-events-more')
    expect(requests('GET', '/api/task-lists/tl_1/events?limit=100&offset=100')).toHaveLength(1)
    expect(shownAll(el, 'tasks-list-detail-event')).toHaveLength(150)
    expect(shown(el, 'tasks-list-detail-events-more')).toBeNull()
  })

  it('a failed next page keeps the rows and says so', async () => {
    events.tl_1 = Array.from({ length: 150 }, (_, i) => event(`ev${i}`, 'renamed'))
    h_.eventsReply.mockImplementation((id: string, query: string) =>
      Number(new URLSearchParams(query).get('offset')) === 0 ? page(events[id], query) : jsonResponse(500, {}),
    )
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    await click(el, 'tasks-list-detail-events-more')
    expect(shownAll(el, 'tasks-list-detail-event')).toHaveLength(100)
    expect(text(el, 'tasks-list-detail-events-more-error')).toBe('加载动态失败，请稍后重试')
  })

  it("a next page of the old list that lands after the route moved on stays out of the new list's activity", async () => {
    events.tl_1 = Array.from({ length: 150 }, (_, i) => event(`ev${String(i).padStart(3, '0')}`, 'renamed'))
    events.tl_2 = [event('ev_b', 'created', { listId: 'tl_2' })]
    const more = deferred<Response>()
    h_.eventsReply.mockImplementation((id: string, query: string) =>
      id === 'tl_1' && Number(new URLSearchParams(query).get('offset')) === 100 ? more.promise : page(events[id], query),
    )
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    await click(el, 'tasks-list-detail-events-more')
    await go('/task-lists/tl_2')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(shownAll(el, 'tasks-list-detail-event')).toHaveLength(1)
    more.resolve(page(events.tl_1, 'offset=100'))
    await flush()
    expect(shownAll(el, 'tasks-list-detail-event')).toHaveLength(1)
    expect(shown(el, 'tasks-list-detail-events-more')).toBeNull()
  })

  it('a read that lands after the panel was closed is dropped; reopening reads again', async () => {
    const first = deferred<Response>()
    h_.eventsReply.mockImplementationOnce(() => first.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    must(el, 'tasks-list-detail-events-loading')
    await click(el, 'tasks-list-detail-events-toggle')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(text(el, 'tasks-list-detail-events-empty')).toBe('暂无动态')
    first.resolve(jsonResponse(200, { items: [event('ev_old', 'created')], total: 1 }))
    await flush()
    expect(shown(el, 'tasks-list-detail-event')).toBeNull()
    expect(requests('GET', '/api/task-lists/tl_1/events?limit=100&offset=0')).toHaveLength(2)
  })

  it('an activity read that lands after the route moved on does not open on the new list', async () => {
    const first = deferred<Response>()
    h_.eventsReply.mockImplementationOnce(() => first.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    await go('/task-lists/tl_2')
    first.resolve(jsonResponse(200, { items: [event('ev_old', 'created')], total: 1 }))
    await flush()
    expect(shown(el, 'tasks-list-detail-events')).toBeNull()
    await click(el, 'tasks-list-detail-events-toggle')
    expect(requests('GET', '/api/task-lists/tl_2/events?limit=100&offset=0')).toHaveLength(1)
    expect(shown(el, 'tasks-list-detail-event')).toBeNull()
  })

  it('the degraded no-org body on the activity read switches to the org guidance block', async () => {
    h_.eventsReply.mockImplementation(() => jsonResponse(200, { items: [], degraded: true, reason: 'org_missing' }))
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    must(el, 'tasks-view-org-missing')
  })
})

describe('list page — activity — names', () => {
  /** The ids of each people lookup, in the order they were sent. */
  const lookups = () => h_.peopleReply.mock.calls.map(([query]) => (new URLSearchParams(query as string).get('ids') ?? '').split(','))
  const actorTexts = (el: HTMLElement) => shownAll(el, 'tasks-list-detail-event-actor').map((node) => node.textContent?.trim())
  /** A lookup answer naming each `[id, name]`. */
  const named = (people: Array<[string, string]>) =>
    jsonResponse(200, { items: people.map(([id, name]) => ({ id, name, detail: '', canUseTasks: true })), truncated: false })
  /** 150 events: the first page by u1 only, the second by u1 and u2. */
  const twoPages = () =>
    Array.from({ length: 150 }, (_, i) => event(`ev${String(i).padStart(3, '0')}`, 'renamed', { actorId: i < 100 || i % 2 === 0 ? 'u1' : 'u2' }))
  /** `count` events, each by its own actor u0, u1, …, in that order. */
  const ownActors = (count: number) =>
    Array.from({ length: count }, (_, i) => event(`ev${String(i).padStart(2, '0')}`, 'renamed', { actorId: `u${i}` }))

  it('names replace the actor ids, one lookup for the distinct actors of the page; an actor it leaves out, or whose id holds a comma, stays an id', async () => {
    events.tl_1 = [
      event('ev5', 'archived', { actorId: 'u2' }),
      event('ev4', 'renamed'),
      event('ev3', 'renamed'),
      event('ev2', 'created', { actorId: 'u3' }),
      event('ev1', 'created', { actorId: 'u,9' }),
    ]
    h_.peopleReply.mockImplementation(() => named([['u1', 'Ann'], ['u2', 'Bo'], ['u,9', 'Cy']]))
    const el = await mountAt('/task-lists/tl_1')
    expect(lookups()).toEqual([])
    await click(el, 'tasks-list-detail-events-toggle')
    await flush()
    expect(lookups()).toEqual([['u2', 'u1', 'u3']])
    expect(actorTexts(el)).toEqual(['Bo', 'Ann', 'Ann', 'u3', 'u,9'])
  })

  it('a page that lands after the panel closed is not looked up; reopening looks up the page it reads', async () => {
    events.tl_1 = [event('ev1', 'renamed', { actorId: 'u2' })]
    const first = deferred<Response>()
    h_.eventsReply.mockImplementationOnce(() => first.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    await click(el, 'tasks-list-detail-events-toggle')
    first.resolve(jsonResponse(200, { items: [event('ev_old', 'created', { actorId: 'u9' })], total: 1 }))
    await flush()
    expect(lookups()).toEqual([])
    await click(el, 'tasks-list-detail-events-toggle')
    await flush()
    expect(lookups()).toEqual([['u2']])
  })

  it('load more looks up only the actors not asked yet', async () => {
    events.tl_1 = twoPages()
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    await flush()
    expect(lookups()).toEqual([['u1']])
    await click(el, 'tasks-list-detail-events-more')
    await flush()
    expect(lookups()).toEqual([['u1'], ['u2']])
  })

  it('sixty actors are looked up as fifty, then ten once the first answer is in', async () => {
    events.tl_1 = ownActors(60)
    const firstLookup = deferred<Response>()
    h_.peopleReply.mockImplementationOnce(() => firstLookup.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    await flush()
    expect(lookups().map((ids) => ids.length)).toEqual([50])
    expect(lookups()[0]).toEqual(Array.from({ length: 50 }, (_, i) => `u${i}`))
    firstLookup.resolve(named([['u0', 'Ann']]))
    await flush()
    expect(lookups().map((ids) => ids.length)).toEqual([50, 10])
    expect(lookups()[1]).toEqual(Array.from({ length: 10 }, (_, i) => `u${50 + i}`))
    expect(actorTexts(el).slice(0, 2)).toEqual(['Ann', 'u1'])
  })

  it('twenty actors with 255-character ids are looked up as sixteen and four, each part at most 4096 characters', async () => {
    const longId = (i: number) => `${'a'.repeat(253)}${String(i).padStart(2, '0')}`
    events.tl_1 = Array.from({ length: 20 }, (_, i) => event(`ev${String(i).padStart(2, '0')}`, 'renamed', { actorId: longId(i) }))
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    await flush()
    expect(lookups().map((ids) => ids.length)).toEqual([16, 4])
    expect(lookups().map((ids) => ids.join(',').length)).toEqual([4095, 1023])
    expect(actorTexts(el)[0]).toBe(longId(0))
  })

  it('a 403 lookup leaves the ids, and nothing is looked up again: not on reopening, not for the new actor of the next page', async () => {
    events.tl_1 = twoPages()
    h_.peopleReply.mockImplementation(() => jsonResponse(403, { error: 'Insufficient permissions' }))
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    await flush()
    expect(lookups()).toEqual([['u1']])
    expect(actorTexts(el)[0]).toBe('u1')
    await click(el, 'tasks-list-detail-events-toggle')
    await click(el, 'tasks-list-detail-events-toggle')
    await click(el, 'tasks-list-detail-events-more')
    await flush()
    expect(lookups()).toEqual([['u1']])
    expect(actorTexts(el)).toContain('u2')
  })

  it.each([
    ['a 429', () => jsonResponse(429, { error: { code: 'RATE_LIMITED' } })],
    ['a 500', () => jsonResponse(500, {})],
    ['a malformed 200', () => jsonResponse(200, { items: [{ id: 'u1' }], truncated: false })],
    ['a transport failure', () => Promise.reject(new TypeError('network down'))],
  ] as const)("%s leaves the IDs visible until reopening retries the lookup", async (_label, reply) => {
    events.tl_1 = twoPages()
    h_.peopleReply.mockImplementationOnce(reply).mockImplementation(() => named([['u1', 'Ann'], ['u2', 'Bo']]))
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    await flush()
    expect(actorTexts(el)[0]).toBe('u1')
    await click(el, 'tasks-list-detail-events-toggle')
    await click(el, 'tasks-list-detail-events-toggle')
    await click(el, 'tasks-list-detail-events-more')
    await flush()
    expect(lookups()).toEqual([['u1'], ['u1'], ['u2']])
    expect(new Set(actorTexts(el))).toEqual(new Set(['Ann', 'Bo']))
  })

  it('reopening retries the failed and unsent batches while keeping successful names', async () => {
    const ids = Array.from({ length: 34 }, (_, i) => 'a'.repeat(253) + String(i).padStart(2, '0'))
    events.tl_1 = ids.map((id, i) => event(String(i), 'renamed', { actorId: id }))
    h_.peopleReply.mockImplementationOnce(() => named([[ids[0], 'Ann']]))
      .mockImplementationOnce(() => jsonResponse(500, {}))
      .mockImplementationOnce(() => named([[ids[16], 'Bo']]))
      .mockImplementationOnce(() => named([[ids[32], 'Cy']]))
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    await flush()
    expect(lookups()).toEqual([ids.slice(0, 16), ids.slice(16, 32)])
    expect(actorTexts(el)[16]).toBe(ids[16])
    await click(el, 'tasks-list-detail-events-toggle')
    await click(el, 'tasks-list-detail-events-toggle')
    await flush()
    expect(lookups()).toEqual([ids.slice(0, 16), ids.slice(16, 32), ids.slice(16, 32), ids.slice(32)])
    expect([0, 16, 32].map((index) => actorTexts(el)[index])).toEqual(['Ann', 'Bo', 'Cy'])
  })

  it("a route edge drops the old list's names: the new list's actor is asked again, and shows its id until the answer", async () => {
    events.tl_1 = [event('ev1', 'renamed', { actorId: 'u2' })]
    events.tl_2 = [event('ev_b', 'created', { listId: 'tl_2', actorId: 'u2' })]
    h_.peopleReply.mockImplementationOnce(() => named([['u2', 'Bo']]))
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    await flush()
    expect(actorTexts(el)).toEqual(['Bo'])
    const second = deferred<Response>()
    h_.peopleReply.mockImplementationOnce(() => second.promise)
    await go('/task-lists/tl_2')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(lookups()).toEqual([['u2'], ['u2']])
    expect(actorTexts(el)).toEqual(['u2'])
    second.resolve(named([['u2', 'Bo']]))
    await flush()
    expect(actorTexts(el)).toEqual(['Bo'])
  })

  it('a lookup answered after the route moved on names nothing on the new list', async () => {
    events.tl_1 = [event('ev1', 'renamed', { actorId: 'u2' })]
    events.tl_2 = [event('ev_b', 'created', { listId: 'tl_2', actorId: 'u2' })]
    const late = deferred<Response>()
    h_.peopleReply.mockImplementationOnce(() => late.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    await go('/task-lists/tl_2')
    await click(el, 'tasks-list-detail-events-toggle')
    await flush()
    late.resolve(named([['u2', 'Bo']]))
    await flush()
    expect(lookups()).toEqual([['u2'], ['u2']])
    expect(actorTexts(el)).toEqual(['u2'])
  })

  it('nothing is looked up once the page is left: the rest of a split lookup is not sent', async () => {
    events.tl_1 = ownActors(60)
    const firstLookup = deferred<Response>()
    h_.peopleReply.mockImplementationOnce(() => firstLookup.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    await go('/tasks')
    must(el, 'other-page')
    firstLookup.resolve(named([['u0', 'Ann']]))
    await flush()
    expect(lookups().map((ids) => ids.length)).toEqual([50])
  })

  describe('account switches', () => {
    const fakeToken = (payload: Record<string, unknown>) => `h.${btoa(JSON.stringify(payload)).replace(/=+$/, '')}.s`
    const TOKEN_A = fakeToken({ sub: 'u1', exp: 4102444800 })
    const TOKEN_A_REFRESHED = fakeToken({ sub: 'u1', exp: 4102448400 })
    const TOKEN_B = fakeToken({ sub: 'u9', exp: 4102444800 })
    /** Another tab signs in: the shared storage changes and this tab is told nothing. */
    const signIn = (token: string) => localStorage.setItem('auth_token', token)
    /** The same, plus the `storage` event a browser delivers to the other tabs. */
    const signInElsewhereWithEvent = (token: string) => {
      signIn(token)
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token', newValue: token }))
    }
    /** A sign-in in this tab: the session switch `useAuth` announces. */
    const signInHere = (token: string) => {
      signIn(token)
      notifyAuthPrincipalChange()
    }

    beforeEach(() => {
      localStorage.removeItem('auth_token')
      signIn(TOKEN_A)
      events.tl_1 = [event('ev1', 'renamed', { actorId: 'u2' })]
      h_.peopleReply.mockImplementation(() => named(localStorage.getItem('auth_token') === TOKEN_A ? [['u2', 'Bo']] : []))
    })

    afterEach(() => {
      localStorage.removeItem('auth_token')
    })

    for (const [how, switchTo] of [
      ['another tab (a storage change)', signInElsewhereWithEvent],
      ['this tab (a session switch)', signInHere],
    ] as Array<[string, (token: string) => void]>) {
      it(`a switch to another account from ${how} closes the activity and drops the previous name`, async () => {
        const el = await mountAt('/task-lists/tl_1')
        await click(el, 'tasks-list-detail-events-toggle')
        await flush()
        expect(actorTexts(el)).toEqual(['Bo'])
        switchTo(TOKEN_B)
        await flush()
        expect(eventsPanelOpen(el)).toBe(false)
        await click(el, 'tasks-list-detail-events-toggle')
        expect(actorTexts(el)).toEqual(['u2'])
      })

      it(`a lookup asked before a switch seen from ${how} that lands after it is dropped`, async () => {
        const late = deferred<Response>()
        h_.peopleReply.mockImplementationOnce(() => late.promise)
        const el = await mountAt('/task-lists/tl_1')
        await click(el, 'tasks-list-detail-events-toggle')
        expect(lookups()).toEqual([['u2']])
        switchTo(TOKEN_B)
        await flush()
        late.resolve(named([['u2', 'Bo']]))
        await flush()
        expect(eventsPanelOpen(el)).toBe(false)
        expect(actorTexts(el)).toEqual([])
        await click(el, 'tasks-list-detail-events-toggle')
        expect(actorTexts(el)).toEqual(['u2'])
      })
    }

    it('a lookup that lands after a silent switch to another account is dropped', async () => {
      const late = deferred<Response>()
      h_.peopleReply.mockImplementationOnce(() => late.promise)
      const el = await mountAt('/task-lists/tl_1')
      await click(el, 'tasks-list-detail-events-toggle')
      expect(lookups()).toEqual([['u2']])
      signIn(TOKEN_B)
      late.resolve(named([['u2', 'Bo']]))
      await flush()
      await vi.waitFor(() => expect(eventsPanelOpen(el)).toBe(false))
      expect(actorTexts(el)).toEqual([])
      await click(el, 'tasks-list-detail-events-toggle')
      expect(actorTexts(el)).toEqual(['u2'])
    })

    it('negative control: a token refresh for the same person keeps the names and the open activity', async () => {
      const el = await mountAt('/task-lists/tl_1')
      await click(el, 'tasks-list-detail-events-toggle')
      await flush()
      expect(actorTexts(el)).toEqual(['Bo'])
      signInElsewhereWithEvent(TOKEN_A_REFRESHED)
      notifyAuthPrincipalChange()
      await flush()
      expect(eventsPanelOpen(el)).toBe(true)
      expect(actorTexts(el)).toEqual(['Bo'])
    })
  })
})

// ---------------------------------------------------------------------------------------------
// List-scoped actor names. A paged event carries actorName (a string or null). The directory is
// not asked for those rows. A row that omits the field stays on the directory lookup.
// ---------------------------------------------------------------------------------------------

describe('list page — activity — scoped names', () => {
  const lookups = () => h_.peopleReply.mock.calls.map(([query]) => (new URLSearchParams(query as string).get('ids') ?? '').split(','))
  const actorTexts = (el: HTMLElement) => shownAll(el, 'tasks-list-detail-event-actor').map((node) => node.textContent?.trim())
  const namedPeople = (people: Array<[string, string]>) =>
    jsonResponse(200, { items: people.map(([id, name]) => ({ id, name, detail: '', canUseTasks: true })), truncated: false })
  const eventReads = () => fetchCalls().map(([path]) => path).filter((path) => path.includes('/events?'))
  const fakeToken = (payload: Record<string, unknown>) => `h.${btoa(JSON.stringify(payload)).replace(/=+$/, '')}.s`
  const TOKEN_A = fakeToken({ sub: 'u1', exp: 4102444800 })
  const TOKEN_A_REFRESHED = fakeToken({ sub: 'u1', exp: 4102448400 })
  const TOKEN_B = fakeToken({ sub: 'u9', exp: 4102444800 })
  const signIn = (token: string) => localStorage.setItem('auth_token', token)
  const signInElsewhereWithEvent = (token: string) => {
    signIn(token)
    window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token', newValue: token }))
  }
  const signInHere = (token: string) => {
    signIn(token)
    notifyAuthPrincipalChange()
  }

  beforeEach(() => {
    h_.peopleReply.mockImplementation(() => namedPeople([
      ['u1', 'Directory'],
      ['u2', 'Directory'],
      ['u3', 'Directory'],
      ['u4', 'Directory'],
      ['u9', 'Directory'],
    ]))
  })

  it('shows each list actor name or id, including a blank name, and does not look anyone up', async () => {
    events.tl_1 = [
      event('ev1', 'renamed', { actorId: 'u2', actorName: ' Ann ' }),
      event('ev2', 'created', { actorId: 'u3', actorName: null }),
      event('ev3', 'archived', { actorId: 'u4', actorName: '   ' }),
    ]
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(actorTexts(el)).toEqual(['Ann', 'u3', 'u4'])
    expect(lookups()).toEqual([])
  })

  it('distinguishes actors with the same scoped name and keeps unnamed scoped rows as ids', async () => {
    events.tl_1 = [
      event('ev1', 'renamed', { actorId: 'u1', actorName: 'Shared label' }),
      event('ev2', 'created', { actorId: 'u2', actorName: 'Shared label' }),
      event('ev3', 'renamed', { actorId: 'u3', actorName: null }),
      event('ev4', 'created', { actorId: 'u4', actorName: '   ' }),
      event('ev5', 'archived', { actorId: 'u3' }),
      event('ev6', 'created', { actorId: 'u4' }),
    ]
    h_.peopleReply.mockResolvedValue(namedPeople([['u3', 'Directory label'], ['u4', 'Other label']]))
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(actorTexts(el)).toEqual(['Shared label · u1', 'Shared label · u2', 'u3', 'u4', 'Directory label', 'Other label'])
    expect(lookups()).toEqual([['u3', 'u4']])
  })

  it('keeps the plain name when one actor appears on several events', async () => {
    events.tl_1 = [
      event('ev1', 'renamed', { actorId: 'u1', actorName: 'Shared label' }),
      event('ev2', 'created', { actorId: 'u1', actorName: 'Shared label' }),
      event('ev3', 'archived', { actorId: 'u1' }),
    ]
    h_.peopleReply.mockResolvedValue(namedPeople([['u1', 'Shared label']]))
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(actorTexts(el)).toEqual(['Shared label', 'Shared label', 'Shared label'])
    expect(lookups()).toEqual([['u1']])
  })

  it('updates both actor labels when a directory name arrives and matches a scoped name', async () => {
    events.tl_1 = [
      event('ev1', 'renamed', { actorId: 'u1', actorName: 'Shared label' }),
      event('ev2', 'created', { actorId: 'u2' }),
    ]
    const lookup = deferred<Response>()
    h_.peopleReply.mockReturnValueOnce(lookup.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(actorTexts(el)).toEqual(['Shared label', 'u2'])

    lookup.resolve(namedPeople([['u2', 'Shared label']]))
    await flush()
    expect(actorTexts(el)).toEqual(['Shared label · u1', 'Shared label · u2'])
    expect(lookups()).toEqual([['u2']])
  })

  it('updates earlier actor labels when loading another person with the same name', async () => {
    events.tl_1 = [
      ...Array.from({ length: 100 }, (_, index) => event(`ev${index}`, 'renamed', { actorId: 'u1', actorName: 'Shared label' })),
      event('ev100', 'created', { actorId: 'u2', actorName: 'Shared label' }),
    ]
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(actorTexts(el)).toEqual(Array(100).fill('Shared label'))
    await click(el, 'tasks-list-detail-events-more')
    expect(actorTexts(el)).toEqual([...Array(100).fill('Shared label · u1'), 'Shared label · u2'])
    expect(lookups()).toEqual([])
  })

  it('reopening reads the new list actor name and still does not look anyone up', async () => {
    events.tl_1 = [event('ev1', 'renamed', { actorId: 'u2', actorName: 'Ann' })]
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(actorTexts(el)).toEqual(['Ann'])
    events.tl_1 = [event('ev2', 'renamed', { actorId: 'u2', actorName: 'Bo' })]
    await click(el, 'tasks-list-detail-events-toggle')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(actorTexts(el)).toEqual(['Bo'])
    expect(lookups()).toEqual([])
  })

  it('reopening onto events that omit actorName looks those actors up and drops the old list name', async () => {
    events.tl_1 = [event('ev1', 'renamed', { actorId: 'u2', actorName: 'Ann' })]
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    events.tl_1 = [event('ev1', 'renamed', { actorId: 'u2' })]
    h_.peopleReply.mockImplementation(() => namedPeople([['u2', 'Bo']]))
    await click(el, 'tasks-list-detail-events-toggle')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(lookups()).toEqual([['u2']])
    expect(actorTexts(el)).toEqual(['Bo'])
  })

  it('a later page of list actor names does not look anyone up', async () => {
    events.tl_1 = [
      ...Array.from({ length: 100 }, (_, index) => event(`ev${index}`, 'renamed', { actorId: `p${index}`, actorName: index === 0 ? 'Ann' : null })),
      event('ev100', 'renamed', { actorId: 'q0', actorName: 'Bo' }),
      event('ev101', 'created', { actorId: 'q1', actorName: null }),
    ]
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(actorTexts(el)[0]).toBe('Ann')
    expect(lookups()).toEqual([])
    await click(el, 'tasks-list-detail-events-more')
    expect(eventReads()).toEqual([
      '/api/task-lists/tl_1/events?limit=100&offset=0',
      '/api/task-lists/tl_1/events?limit=100&offset=100',
    ])
    expect(actorTexts(el)[100]).toBe('Bo')
    expect(actorTexts(el)[101]).toBe('q1')
    expect(lookups()).toEqual([])
  })

  it('a later page that omits actorName looks up only those actors, and the first page keeps its list name', async () => {
    events.tl_1 = [
      ...Array.from({ length: 100 }, (_, index) => event(`ev${index}`, 'renamed', { actorId: 'u1', actorName: 'Ann' })),
      event('ev100', 'renamed', { actorId: 'u2' }),
      event('ev101', 'created', { actorId: 'u1' }),
    ]
    h_.peopleReply.mockImplementation(() => namedPeople([['u1', 'Directory'], ['u2', 'Bo']]))
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(lookups()).toEqual([])
    expect(actorTexts(el)[0]).toBe('Ann')
    await click(el, 'tasks-list-detail-events-more')
    expect(lookups()).toEqual([['u2', 'u1']])
    expect(actorTexts(el)[0]).toBe('Ann')
    expect(actorTexts(el)[100]).toBe('Bo')
    expect(actorTexts(el)[101]).toBe('Directory')
  })

  it('a route edge drops the previous list actor name', async () => {
    events.tl_1 = [event('ev1', 'renamed', { actorId: 'u2', actorName: 'Ann' })]
    events.tl_2 = [event('ev_b', 'created', { listId: 'tl_2', actorId: 'u9', actorName: 'Bo' })]
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(actorTexts(el)).toEqual(['Ann'])
    await go('/task-lists/tl_2')
    await click(el, 'tasks-list-detail-events-toggle')
    expect(actorTexts(el)).toEqual(['Bo'])
    expect(lookups()).toEqual([])
  })

  it('an activity read that lands after the route moves on does not show the previous actor name', async () => {
    const late = deferred<Response>()
    h_.eventsReply.mockImplementationOnce(() => late.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-events-toggle')
    await go('/task-lists/tl_2')
    events.tl_2 = [event('ev_b', 'created', { listId: 'tl_2', actorId: 'u9', actorName: 'Bo' })]
    await click(el, 'tasks-list-detail-events-toggle')
    expect(actorTexts(el)).toEqual(['Bo'])
    late.resolve(jsonResponse(200, { items: [event('ev_old', 'created', { actorId: 'u9', actorName: 'Ann' })], total: 1 }))
    await flush()
    expect(actorTexts(el)).toEqual(['Bo'])
    expect(lookups()).toEqual([])
  })

  describe('account switches', () => {
    beforeEach(() => {
      localStorage.removeItem('auth_token')
      signIn(TOKEN_A)
      events.tl_1 = [event('ev1', 'renamed', { actorId: 'u2', actorName: 'Ann' })]
    })

    afterEach(() => {
      localStorage.removeItem('auth_token')
    })

    for (const [how, switchTo] of [
      ['another tab (a storage change)', signInElsewhereWithEvent],
      ['this tab (a session switch)', signInHere],
    ] as Array<[string, (token: string) => void]>) {
      it(`a switch to another account from ${how} closes the activity and does not look anyone up`, async () => {
        const el = await mountAt('/task-lists/tl_1')
        await click(el, 'tasks-list-detail-events-toggle')
        expect(actorTexts(el)).toEqual(['Ann'])
        events.tl_1 = [event('new-event', 'renamed', { actorId: 'new-actor', actorName: 'New actor' })]
        switchTo(TOKEN_B)
        await flush()
        expect(eventsPanelOpen(el)).toBe(false)
        expect(lookups()).toEqual([])
        await click(el, 'tasks-list-detail-events-toggle')
        expect(actorTexts(el)).toEqual(['New actor'])
        expect(lookups()).toEqual([])
      })
    }

    it('a token refresh for the same person keeps the list actor name and the open activity', async () => {
      const el = await mountAt('/task-lists/tl_1')
      await click(el, 'tasks-list-detail-events-toggle')
      expect(actorTexts(el)).toEqual(['Ann'])
      signInElsewhereWithEvent(TOKEN_A_REFRESHED)
      notifyAuthPrincipalChange()
      await flush()
      expect(eventsPanelOpen(el)).toBe(true)
      expect(actorTexts(el)).toEqual(['Ann'])
      expect(lookups()).toEqual([])
    })

    it('an old activity page landing after a notified switch stays closed and does not supply names', async () => {
      const late = deferred<Response>()
      h_.eventsReply.mockImplementationOnce(() => late.promise)
      const el = await mountAt('/task-lists/tl_1')
      await click(el, 'tasks-list-detail-events-toggle')
      events.tl_1 = [event('new-event', 'renamed', { actorId: 'new-actor', actorName: 'New actor' })]
      signInHere(TOKEN_B)
      late.resolve(jsonResponse(200, { items: [
        event('ev1', 'renamed', { actorId: 'u2', actorName: 'Ann' }),
        event('ev2', 'renamed', { actorId: 'u3' }),
      ], total: 2 }))
      await flush()
      expect(eventsPanelOpen(el)).toBe(false)
      expect(actorTexts(el)).toEqual([])
      expect(lookups()).toEqual([])
      await click(el, 'tasks-list-detail-events-toggle')
      expect(actorTexts(el)).toEqual(['New actor'])
      expect(lookups()).toEqual([])
    })

    it('a silent switch discovered by opening the activity closes it; the next open shows the new name', async () => {
      const el = await mountAt('/task-lists/tl_1')
      await click(el, 'tasks-list-detail-events-toggle')
      expect(actorTexts(el)).toEqual(['Ann'])
      await click(el, 'tasks-list-detail-events-toggle')
      signIn(TOKEN_B)
      events.tl_1 = [event('ev1', 'renamed', { actorId: 'u2', actorName: 'Bo' })]
      await click(el, 'tasks-list-detail-events-toggle')
      expect(eventsPanelOpen(el)).toBe(false)
      await click(el, 'tasks-list-detail-events-toggle')
      expect(actorTexts(el)).toEqual(['Bo'])
      expect(lookups()).toEqual([])
    })

    it('an old activity page landing after a silent switch stays closed until the new account opens it', async () => {
      const late = deferred<Response>()
      h_.eventsReply.mockImplementationOnce(() => late.promise)
      const el = await mountAt('/task-lists/tl_1')
      await click(el, 'tasks-list-detail-events-toggle')
      events.tl_1 = [event('new-event', 'renamed', { actorId: 'new-actor', actorName: 'New actor' })]
      signIn(TOKEN_B)
      late.resolve(jsonResponse(200, { items: [event('ev1', 'renamed', { actorId: 'u2', actorName: 'Ann' })], total: 1 }))
      await flush()
      await vi.waitFor(() => expect(eventsPanelOpen(el)).toBe(false))
      expect(actorTexts(el)).toEqual([])
      expect(lookups()).toEqual([])
      await click(el, 'tasks-list-detail-events-toggle')
      expect(actorTexts(el)).toEqual(['New actor'])
      expect(lookups()).toEqual([])
    })

    it('a same-account refresh keeps every open named-list panel and an account reset closes them', async () => {
      const el = await mountAt('/task-lists/tl_1')
      await typeInto(el, 'list-create-title', 'Draft title')
      await click(el, 'tasks-list-detail-events-toggle')
      await click(el, 'tasks-list-detail-rename')
      await click(el, 'tasks-list-detail-add-task-by-id-toggle')
      await click(el, 'tasks-list-detail-item-remove')
      await click(el, 'tasks-list-detail-pick-task')
      expect(eventsPanelOpen(el)).toBe(true)
      expect((must(el, 'list-create-title') as HTMLInputElement).value).toBe('Draft title')
      expect((must(el, 'tasks-list-detail-rename-input') as HTMLInputElement).value).toBe('Groceries')
      expect(must(el, 'tasks-list-detail-add-task-form').style.display).toBe('')
      must(el, 'tasks-list-detail-item-remove-confirm')
      must(el, 'task-picker')

      signInElsewhereWithEvent(TOKEN_A_REFRESHED)
      notifyAuthPrincipalChange()
      await flush()
      expect(eventsPanelOpen(el)).toBe(true)
      expect(actorTexts(el)).toEqual(['Ann'])
      expect((must(el, 'list-create-title') as HTMLInputElement).value).toBe('Draft title')
      expect((must(el, 'tasks-list-detail-rename-input') as HTMLInputElement).value).toBe('Groceries')
      expect(must(el, 'tasks-list-detail-add-task-form').style.display).toBe('')
      must(el, 'tasks-list-detail-item-remove-confirm')
      must(el, 'task-picker')

      signInHere(TOKEN_B)
      await flush()
      expect(eventsPanelOpen(el)).toBe(false)
      expect((must(el, 'list-create-title') as HTMLInputElement).value).toBe('')
      expect(shown(el, 'tasks-list-detail-rename-form')).toBeNull()
      expect(must(el, 'tasks-list-detail-add-task-form').style.display).toBe('none')
      expect(shown(el, 'tasks-list-detail-item-remove-confirm')).toBeNull()
      expect(shown(el, 'task-picker')).toBeNull()
      expect(text(el, 'tasks-list-detail-title')).toBe('Groceries')
    })
  })
})

// ---------------------------------------------------------------------------------------------
// A task picked by title: the picker searches the viewer's created and assigned tasks after a
// pause; the task-id form stays, folded under a toggle.
// ---------------------------------------------------------------------------------------------

describe('list page — a task picked by title', () => {
  afterEach(() => { localStorage.removeItem('auth_token') })
  const pause = () => new Promise<void>((resolve) => setTimeout(resolve, 350))

  const found = (rows: Array<Record<string, unknown>>, total = rows.length) => jsonResponse(200, { items: rows, total })
  const cursorFound = (rows: Array<Record<string, unknown>>, nextCursor: string | null, total = rows.length) => jsonResponse(200, { items: rows, total, nextCursor })
  type SearchPage = { cursor: string | null; offset: number | null }

  function taskSearches(): Array<{ view: string | null; status: string | null; q: string | null }> {
    return fetchCalls()
      .filter(([path, init]) => path.startsWith('/api/tasks?') && (init?.method ?? 'GET') === 'GET')
      .map(([path]) => {
        const params = new URLSearchParams(path.split('?')[1])
        return { view: params.get('view'), status: params.get('status'), q: params.get('q') }
      })
  }

  function taskSearchPages(): Array<{ view: string | null; cursor: string | null; offset: string | null }> {
    return fetchCalls()
      .filter(([path, init]) => path.startsWith('/api/tasks?') && (init?.method ?? 'GET') === 'GET')
      .map(([path]) => {
        const params = new URLSearchParams(path.split('?')[1])
        return { view: params.get('view'), cursor: params.get('cursor'), offset: params.get('offset') }
      })
  }

  function placementReads(id = 'tl_1'): number {
    return fetchCalls().filter(([path]) => path.startsWith(`/api/task-lists/${id}/group-items?`)).length
  }

  async function openTaskPicker(el: HTMLElement): Promise<void> {
    await click(el, 'tasks-list-detail-pick-task')
  }

  async function searchTasks(el: HTMLElement, value: string): Promise<void> {
    await typeInto(el, 'task-picker-search', value)
    await pause()
    await flush()
  }

  function pickerRowIds(el: HTMLElement): string[] {
    return shownAll(el, 'task-picker-row').map((row) => row.getAttribute('data-task-id') ?? '')
  }

  function choose(el: HTMLElement, id: string): void {
    el.querySelector<HTMLInputElement>(`[data-testid="task-picker-row"][data-task-id="${id}"] input[type="radio"]`)!.click()
  }

  /** A new reader opens a fresh picker; forcing its disabled confirm still sends no write. */
  async function expectFreshPickerWithoutAdd(el: HTMLElement): Promise<void> {
    expect(shown(el, 'task-picker')).toBeNull()
    expect(requests('POST', '/api/task-lists/tl_1/items')).toEqual([])
    await openTaskPicker(el)
    expect(pickerRowIds(el)).toEqual([])
    expect(text(el, 'task-picker-type-hint')).toBe('输入标题开始搜索')
    expect((must(el, 'task-picker-search') as HTMLInputElement).value).toBe('')
    expect(disabled(el, 'task-picker-confirm')).toBe(true)
    ;(must(el, 'task-picker-confirm') as HTMLButtonElement).disabled = false
    await click(el, 'task-picker-confirm')
    expect(requests('POST', '/api/task-lists/tl_1/items')).toEqual([])
  }

  it('the pick button sits next to a task-id form folded under its toggle; nothing is read on mount or for a blank term', async () => {
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, 'tasks-list-detail-pick-task')).toBe('选择任务')
    const form = must(el, 'tasks-list-detail-add-task-form')
    const toggle = must(el, 'tasks-list-detail-add-task-by-id-toggle')
    expect(toggle.textContent?.trim()).toBe('按任务 ID 加入')
    expect(form.style.display).toBe('none')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    await click(el, 'tasks-list-detail-add-task-by-id-toggle')
    expect(form.style.display).toBe('')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    await openTaskPicker(el)
    expect(text(el, 'task-picker-type-hint')).toBe('输入标题开始搜索')
    await searchTasks(el, '   ')
    expect(text(el, 'task-picker-type-hint')).toBe('输入标题开始搜索')
    expect(taskSearches()).toEqual([])
  })

  it('a term is searched once after the pause, in the created and the assigned views, any status, as normalized', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await typeInto(el, 'task-picker-search', '  Plan  ')
    expect(taskSearches()).toEqual([])
    await pause()
    await flush()
    expect(taskSearches()).toEqual([
      { view: 'created', status: 'all', q: 'Plan' },
      { view: 'assigned', status: 'all', q: 'Plan' },
    ])
  })

  it('answers to an older term are dropped', async () => {
    const late = deferred<Response>()
    h_.tasksReply.mockImplementation((_view: string, _status: string, q: string) => (q === 'Pl' ? late.promise : found([item('t7', 'Plan A')])))
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Pl')
    expect(shown(el, 'task-picker-loading')).toBeTruthy()
    await searchTasks(el, 'Plan')
    expect(pickerRowIds(el)).toEqual(['t7'])
    late.resolve(found([item('t6', 'Pl old')]))
    await flush()
    expect(pickerRowIds(el)).toEqual(['t7'])
  })

  it('an older answer arriving during the pause before the next search never supplies a choice', async () => {
    const late = deferred<Response>()
    h_.tasksReply.mockImplementation((view: string, _status: string, q: string) => {
      if (view === 'assigned') return found([])
      return q === 'Pl' ? late.promise : found([item('t7', 'Plan A')])
    })
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Pl')
    await typeInto(el, 'task-picker-search', 'Plan')
    late.resolve(found([item('t6', 'Pl old')]))
    await flush()
    expect(taskSearches().map((read) => read.q)).toEqual(['Pl', 'Pl'])
    expect(pickerRowIds(el)).toEqual([])
    expect(disabled(el, 'task-picker-confirm')).toBe(true)
    await pause()
    await flush()
    expect(pickerRowIds(el)).toEqual(['t7'])
  })

  it('rows are merged by id, created first; tasks already in the list are left out; a done task is marked; a blank title shows the id', async () => {
    h_.tasksReply.mockImplementation((view: string) => (view === 'created'
      ? found([item('t5', 'Plan E'), item('t1', 'Task One'), item('t6', 'Plan F', { status: 'done' })])
      : found([item('t6', 'Plan F', { status: 'done' }), item('t8', '  ')])))
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Plan')
    expect(pickerRowIds(el)).toEqual(['t5', 't6', 't8'])
    const rows = shownAll(el, 'task-picker-row').map((row) => [
      row.querySelector('[data-testid="task-picker-title"]')?.textContent,
      row.querySelector('[data-testid="task-picker-done"]')?.textContent ?? null,
    ])
    expect(rows).toEqual([['Plan E', null], ['Plan F', '已完成'], ['t8', null]])
  })

  it("when the list's items were read only in part, no task is left out", async () => {
    h_.itemsReply.mockImplementation((id: string, query: string) => {
      const offset = Number(new URLSearchParams(query).get('offset'))
      return jsonResponse(200, { items: offset === 0 ? items[id] : [], total: 5 })
    })
    h_.tasksReply.mockImplementation(() => found([item('t1', 'Task One'), item('t5', 'Task Five')]))
    const el = await mountAt('/task-lists/tl_1')
    must(el, 'tasks-list-detail-items-truncated')
    await openTaskPicker(el)
    await searchTasks(el, 'Task')
    expect(pickerRowIds(el)).toEqual(['t1', 't5'])
  })

  it.each([
    ['a row whose id cannot be placed in a path', () => found([item('t5', 'Plan E'), item('..', 'Plan Up')]), '加载任务失败，请稍后重试'],
    ['a row with a status outside open and done', () => found([item('t5', 'Plan E', { status: 'archived' })]), '加载任务失败，请稍后重试'],
    ['a 500', () => jsonResponse(500, {}), '加载任务失败，请稍后重试'],
    ['a 403', () => jsonResponse(403, { error: 'Insufficient permissions' }), '您没有权限修改此任务'],
    ['the degraded no-org body', () => jsonResponse(200, { degraded: true, reason: 'org_missing', items: [] }), '请先选择一个组织后再查看任务'],
  ] as const)('%s in the assigned view shows its copy and no rows', async (_label, reply, copy) => {
    h_.tasksReply.mockImplementation((view: string) => (view === 'assigned' ? reply() : found([item('t5', 'Plan E')])))
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Plan')
    expect(text(el, 'task-picker-error')).toBe(copy)
    expect(pickerRowIds(el)).toEqual([])
    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
  })

  it('confirm adds the chosen task, then the items and the placements are read again; the task-id form keeps its text', async () => {
    h_.tasksReply.mockImplementation((view: string) => (view === 'created' ? found([item('t9', 'Plan Nine')]) : found([])))
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(el, 'tasks-list-detail-add-task-input', 'typed')
    await openTaskPicker(el)
    await searchTasks(el, 'Plan')
    expect(disabled(el, 'task-picker-confirm')).toBe(true)
    choose(el, 't9')
    await flush()
    await click(el, 'task-picker-confirm')
    expect(requests('POST', '/api/task-lists/tl_1/items').map(([, init]) => init?.body)).toEqual([JSON.stringify({ taskId: 't9' })])
    expect(shown(el, 'task-picker')).toBeNull()
    expect(itemReads()).toBe(2)
    expect(placementReads()).toBe(2)
    expect(itemRows(el).map((row) => row[0])).toEqual(['t1', 't2', 't9'])
    expect((must(el, 'tasks-list-detail-add-task-input') as HTMLInputElement).value).toBe('typed')
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it.each([
    ['404', NOT_FOUND, '任务不存在、你不是它的创建人或负责人，或清单不可用'],
    ['422 LIMIT', () => jsonResponse(422, { error: { code: 'LIMIT' } }), '一个任务最多属于 10 个清单'],
  ] as const)('a pick answered %s shows its copy at the add error, outside the folded form', async (_label, reply, copy) => {
    h_.addItemReply.mockImplementation(reply)
    h_.tasksReply.mockImplementation(() => found([item('t9', 'Plan Nine')]))
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Plan')
    choose(el, 't9')
    await flush()
    await click(el, 'task-picker-confirm')
    const error = must(el, 'tasks-list-detail-add-task-error')
    expect(error.textContent?.trim()).toBe(copy)
    expect(error.closest('form')).toBeNull()
    expect(must(el, 'tasks-list-detail-add-task-form').style.display).toBe('none')
    expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
    expect(itemReads()).toBe(1)
  })

  it('reveals more than 50 buffered rows locally and offers continuation for a partial stream', async () => {
    h_.tasksReply.mockImplementation((view: string, _status: string, q: string) => {
      if (q === 'Many') return view === 'created' ? found(Array.from({ length: 51 }, (_, i) => item(`m${i}`, `Many ${i}`))) : found([])
      return view === 'assigned' ? found([item('t5', 'Cut five')], 120) : found([])
    })
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Many')
    expect(shownAll(el, 'task-picker-row')).toHaveLength(50)
    const reads = taskSearches().length
    await click(el, 'task-picker-load-more')
    expect(shownAll(el, 'task-picker-row')).toHaveLength(51)
    expect(taskSearches()).toHaveLength(reads)
    expect(shown(el, 'task-picker-load-more')).toBeNull()
    await searchTasks(el, 'Cut')
    expect(pickerRowIds(el)).toEqual(['t5'])
    expect(text(el, 'task-picker-load-more')).toBe('加载更多')
  })

  it('continues created by cursor and assigned by offset independently, keeping duplicate titles and the choice stable', async () => {
    h_.tasksReply.mockImplementation((view: string, _status: string, _q: string, page: SearchPage) => {
      if (view === 'assigned') {
        const offset = page.offset ?? 0
        return found([item(`a${offset}`, 'Same')], 3)
      }
      if (page.cursor === 'after-c0') return cursorFound([item('c1', 'Same')], 'after-c1', 3)
      if (page.cursor === 'after-c1') return cursorFound([item('c2', 'Same')], null, 3)
      return cursorFound([item('c0', 'Same')], 'after-c0', 3)
    })
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Same')
    expect(pickerRowIds(el)).toEqual(['c0', 'a0'])
    expect(shownAll(el, 'task-picker-id').map((node) => node.textContent)).toEqual(['c0', 'a0'])
    choose(el, 'c0')
    await flush()
    await click(el, 'task-picker-load-more')
    expect(pickerRowIds(el)).toEqual(['c0', 'a0', 'c1', 'a1'])
    await click(el, 'task-picker-load-more')
    expect(pickerRowIds(el)).toEqual(['c0', 'a0', 'c1', 'a1', 'c2', 'a2'])
    expect(shownAll(el, 'task-picker-id')).toHaveLength(6)
    expect((must(el, 'task-picker-confirm') as HTMLButtonElement).disabled).toBe(false)
    expect((el.querySelector('[data-task-id="c0"] input[type="radio"]') as HTMLInputElement).checked).toBe(true)
    expect(shown(el, 'task-picker-load-more')).toBeNull()
    expect(taskSearchPages()).toEqual([
      { view: 'created', cursor: null, offset: null },
      { view: 'assigned', cursor: null, offset: null },
      { view: 'created', cursor: 'after-c0', offset: null },
      { view: 'assigned', cursor: null, offset: '1' },
      { view: 'created', cursor: 'after-c1', offset: null },
      { view: 'assigned', cursor: null, offset: '2' },
    ])
  })

  it.each([0, 1])('keeps focus in the picker when a remote continuation disables and removes the button (click detail %i)', async (detail) => {
    const late = deferred<Response>()
    h_.tasksReply.mockImplementation((view: string, _status: string, _q: string, page: SearchPage) => {
      if (view === 'assigned') return found([])
      return page.cursor === 'after-c0' ? late.promise : cursorFound([item('c0', 'Created zero')], 'after-c0', 2)
    })
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Task')
    const loadMore = must(el, 'task-picker-load-more') as HTMLButtonElement
    loadMore.focus()
    expect(document.activeElement).toBe(loadMore)
    loadMore.dispatchEvent(new MouseEvent('click', { bubbles: true, detail }))
    await flush()
    expect(loadMore.disabled).toBe(true)
    expect(document.activeElement).not.toBe(loadMore)
    expect(must(el, 'task-picker').contains(document.activeElement)).toBe(true)
    late.resolve(cursorFound([item('c1', 'Created one')], null, 2))
    await flush()
    expect(pickerRowIds(el)).toEqual(['c0', 'c1'])
    expect(shown(el, 'task-picker-load-more')).toBeNull()
    expect(must(el, 'task-picker').contains(document.activeElement)).toBe(true)
  })

  it('deduplicates and excludes ids across streams and pages by raw offsets', async () => {
    h_.tasksReply.mockImplementation((view: string, _status: string, _q: string, page: SearchPage) => {
      if (view === 'created') {
        return page.cursor === 'more-created'
          ? cursorFound([item('t2', 'Excluded'), item('c0', 'Duplicate'), item('c1', 'Created one')], null, 4)
          : cursorFound([item('t1', 'Excluded'), item('c0', 'Duplicate')], 'more-created', 4)
      }
      return page.offset === 1
        ? found([item('a0', 'Duplicate assigned'), item('a1', 'Assigned one')], 2)
        : found([item('a0', 'Duplicate assigned')], 2)
    })
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Task')
    expect(pickerRowIds(el)).toEqual(['c0', 'a0'])
    await click(el, 'task-picker-load-more')
    expect(pickerRowIds(el)).toEqual(['c0', 'a0', 'c1', 'a1'])
    expect(taskSearchPages().slice(2)).toEqual([
      { view: 'created', cursor: 'more-created', offset: null },
      { view: 'assigned', cursor: null, offset: '1' },
    ])
  })

  it('offers the next server page when every loaded row is excluded', async () => {
    h_.tasksReply.mockImplementation((view: string, _status: string, _q: string, page: SearchPage) => {
      if (view === 'assigned') return found([])
      return page.cursor === 'after-excluded'
        ? cursorFound(Array.from({ length: 51 }, (_, index) => item(`c${index}`, `Visible ${index}`)), null)
        : cursorFound([item('t1', 'Excluded')], 'after-excluded')
    })
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Task')
    expect(pickerRowIds(el)).toEqual([])
    must(el, 'task-picker-empty')
    await click(el, 'task-picker-load-more')
    expect(shownAll(el, 'task-picker-row')).toHaveLength(50)
    await click(el, 'task-picker-load-more')
    expect(shownAll(el, 'task-picker-row')).toHaveLength(51)
    expect(shown(el, 'task-picker-load-more')).toBeNull()
  })

  it.each(['cursor', 'offset'] as const)('stops a %s stream after an empty page even if its metadata promises more', async (mode) => {
    h_.tasksReply.mockImplementation((view: string, _status: string, _q: string, page: SearchPage) => {
      if (view === 'assigned') return found([])
      if (mode === 'cursor') {
        return page.cursor === 'after-c0' ? cursorFound([], 'after-empty', 2) : cursorFound([item('c0', 'Created')], 'after-c0', 2)
      }
      return page.offset === 1 ? found([], 2) : found([item('c0', 'Created')], 2)
    })
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Task')
    await click(el, 'task-picker-load-more')
    expect(pickerRowIds(el)).toEqual(['c0'])
    expect(shown(el, 'task-picker-load-more')).toBeNull()
    expect(taskSearchPages()).toHaveLength(3)
  })

  it('stops a cursor stream whose next page closes an A-B-A cycle', async () => {
    h_.tasksReply.mockImplementation((view: string, _status: string, _q: string, page: SearchPage) => {
      if (view === 'assigned') return found([])
      if (page.cursor === 'A') return cursorFound([item('c1', 'Created one')], 'B', 4)
      if (page.cursor === 'B') return cursorFound([item('c2', 'Created two')], 'A', 4)
      return cursorFound([item('c0', 'Created zero')], 'A', 4)
    })
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Task')
    await click(el, 'task-picker-load-more')
    await click(el, 'task-picker-load-more')
    expect(pickerRowIds(el)).toEqual(['c0', 'c1', 'c2'])
    expect(shown(el, 'task-picker-load-more')).toBeNull()
    expect(taskSearchPages().filter((call) => call.view === 'created').map((call) => call.cursor)).toEqual([null, 'A', 'B'])
  })

  it('keeps rows and the choice after a transient page failure and retries the same cursor', async () => {
    let continuation = 0
    h_.tasksReply.mockImplementation((view: string, _status: string, _q: string, page: SearchPage) => {
      if (view === 'assigned') return found([])
      if (page.cursor === 'after-c0') {
        continuation += 1
        return continuation === 1 ? jsonResponse(500, {}) : cursorFound([item('c1', 'Created one')], null, 2)
      }
      return cursorFound([item('c0', 'Created zero')], 'after-c0', 2)
    })
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Task')
    choose(el, 'c0')
    await flush()
    await click(el, 'task-picker-load-more')
    expect(pickerRowIds(el)).toEqual(['c0'])
    expect(text(el, 'task-picker-load-more-error')).toBe('加载任务失败，请稍后重试')
    expect(disabled(el, 'task-picker-confirm')).toBe(false)
    await click(el, 'task-picker-load-more')
    expect(pickerRowIds(el)).toEqual(['c0', 'c1'])
    expect(disabled(el, 'task-picker-confirm')).toBe(false)
    expect(taskSearchPages().filter((call) => call.view === 'created').map((call) => call.cursor)).toEqual([null, 'after-c0', 'after-c0'])
  })

  it.each([
    [401, 500, '您没有权限修改此任务'],
    [404, 403, '您没有权限修改此任务'],
    [500, 404, '加载任务失败，请稍后重试'],
    ['org_missing', 500, '请先选择一个组织后再查看任务'],
    ['predicate_error', 500, '加载任务失败，请稍后重试'],
  ] as const)('clears all rows and the choice when continuation answers %s and %s', async (createdStatus, assignedStatus, copy) => {
    h_.tasksReply.mockImplementation((view: string, _status: string, _q: string, page: SearchPage) => {
      if (view === 'created') {
        if (page.cursor !== 'after-c0') return cursorFound([item('c0', 'Created zero')], 'after-c0', 2)
        return typeof createdStatus === 'number'
          ? jsonResponse(createdStatus, {})
          : jsonResponse(200, { degraded: true, reason: createdStatus, items: [], total: 0 })
      }
      return page.offset === 1 ? jsonResponse(assignedStatus, {}) : found([item('a0', 'Assigned zero')], 2)
    })
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Task')
    choose(el, 'c0')
    await flush()
    await click(el, 'task-picker-load-more')
    expect(text(el, 'task-picker-error')).toBe(copy)
    expect(pickerRowIds(el)).toEqual([])
    expect(shown(el, 'task-picker-load-more')).toBeNull()
    expect(shown(el, 'task-picker-load-more-error')).toBeNull()
    expect(disabled(el, 'task-picker-confirm')).toBe(true)
  })

  it('clears the rows and choice as soon as one continuation is denied, before the other stream settles', async () => {
    const assignedContinuation = deferred<Response>()
    h_.tasksReply.mockImplementation((view: string, _status: string, _q: string, page: SearchPage) => {
      if (view === 'created') {
        return page.cursor === 'after-c0'
          ? jsonResponse(403, { error: 'Insufficient permissions' })
          : cursorFound([item('c0', 'Created zero')], 'after-c0', 2)
      }
      return page.offset === 1 ? assignedContinuation.promise : found([item('a0', 'Assigned zero')], 2)
    })
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Task')
    choose(el, 'c0')
    await flush()
    expect(disabled(el, 'task-picker-confirm')).toBe(false)
    await click(el, 'task-picker-load-more')
    expect(taskSearchPages().slice(2)).toEqual([
      { view: 'created', cursor: 'after-c0', offset: null },
      { view: 'assigned', cursor: null, offset: '1' },
    ])
    await click(el, 'task-picker-confirm')
    expect(requests('POST', '/api/task-lists/tl_1/items')).toHaveLength(0)
    expect(text(el, 'task-picker-error')).toBe('您没有权限修改此任务')
    expect(pickerRowIds(el)).toEqual([])
    expect(disabled(el, 'task-picker-confirm')).toBe(true)
    assignedContinuation.resolve(found([item('a1', 'Assigned one')], 2))
    await flush()
    expect(text(el, 'task-picker-error')).toBe('您没有权限修改此任务')
    expect(pickerRowIds(el)).toEqual([])
    expect(shown(el, 'task-picker-load-more')).toBeNull()
    expect(shown(el, 'task-picker-load-more-error')).toBeNull()
    expect(disabled(el, 'task-picker-confirm')).toBe(true)
  })

  it('a late continuation denial cannot clear the new query or its choice', async () => {
    const late = deferred<Response>()
    h_.tasksReply.mockImplementation((view: string, _status: string, query: string, page: SearchPage) => {
      if (view === 'assigned') return found([])
      if (query === 'Fresh') return found([item('fresh', 'Fresh')])
      return page.cursor === 'after-c0' ? late.promise : cursorFound([item('c0', 'Created zero')], 'after-c0', 2)
    })
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Created')
    await click(el, 'task-picker-load-more')
    await searchTasks(el, 'Fresh')
    choose(el, 'fresh')
    late.resolve(jsonResponse(403, {}))
    await flush()
    expect(pickerRowIds(el)).toEqual(['fresh'])
    expect(disabled(el, 'task-picker-confirm')).toBe(false)
  })

  it.each(['switch', 'logout'] as const)('drops a late continuation after a silent account %s', async (change) => {
    localStorage.setItem('auth_token', 'picker-reader-a')
    const late = deferred<Response>()
    h_.tasksReply.mockImplementation((view: string, _status: string, _q: string, page: SearchPage) => {
      if (view === 'assigned') return found([])
      return page.cursor === 'after-c0' ? late.promise : cursorFound([item('c0', 'Old account')], 'after-c0', 2)
    })
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Task')
    await click(el, 'task-picker-load-more')
    if (change === 'switch') localStorage.setItem('auth_token', 'picker-reader-b')
    else localStorage.removeItem('auth_token')
    late.resolve(cursorFound([item('c1', 'Denied late title')], null, 2))
    await flush()
    await expectFreshPickerWithoutAdd(el)
    expect(shown(el, 'tasks-list-detail-add-task-error')).toBeNull()
  })

  it('a route edge closes the picker, folds the form, and an answer for the old list is not shown', async () => {
    const late = deferred<Response>()
    h_.tasksReply.mockImplementation(() => late.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-add-task-by-id-toggle')
    await openTaskPicker(el)
    await searchTasks(el, 'Plan')
    expect(shown(el, 'task-picker-loading')).toBeTruthy()
    await go('/task-lists/tl_2')
    expect(text(el, 'tasks-list-detail-title')).toBe('Chores')
    expect(shown(el, 'task-picker')).toBeNull()
    expect(must(el, 'tasks-list-detail-add-task-form').style.display).toBe('none')
    expect(must(el, 'tasks-list-detail-add-task-by-id-toggle').getAttribute('aria-expanded')).toBe('false')
    late.resolve(found([item('t7', 'Plan A')]))
    await flush()
    await openTaskPicker(el)
    expect(pickerRowIds(el)).toEqual([])
    expect(text(el, 'task-picker-type-hint')).toBe('输入标题开始搜索')
  })

  it('Tab and Shift+Tab stay inside the picker', async () => {
    h_.tasksReply.mockImplementation((view: string) => (view === 'created' ? found([item('t9', 'Plan Nine')]) : found([])))
    const el = await mountAt('/task-lists/tl_1')
    await openTaskPicker(el)
    await searchTasks(el, 'Plan')
    choose(el, 't9')
    await flush()
    const reached: string[] = []
    el.addEventListener('keydown', (event) => { reached.push(event.key) })
    const press = (from: HTMLElement, shiftKey: boolean) => {
      from.focus()
      expect(document.activeElement).toBe(from)
      const event = new KeyboardEvent('keydown', { key: 'Tab', shiftKey, bubbles: true, cancelable: true })
      from.dispatchEvent(event)
      return event
    }
    expect(press(must(el, 'task-picker-confirm'), false).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(must(el, 'task-picker-search'))
    expect(press(must(el, 'task-picker-search'), true).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(must(el, 'task-picker-confirm'))
    expect(reached).toEqual([])
  })

  describe('with a signed-in account', () => {
    /** A JWT-shaped token the app's own payload reader understands (header and signature are not read). */
    const fakeToken = (payload: Record<string, unknown>) => `h.${btoa(JSON.stringify(payload)).replace(/=+$/, '')}.s`

    afterEach(() => {
      localStorage.removeItem('auth_token')
    })

    it('a search answer received after a silent account switch closes the list picker', async () => {
      localStorage.setItem('auth_token', fakeToken({ sub: 'u1' }))
      const late = deferred<Response>()
      h_.tasksReply.mockImplementation((view: string) => view === 'created' ? late.promise : found([]))
      const el = await mountAt('/task-lists/tl_1')
      await openTaskPicker(el)
      await searchTasks(el, 'Plan')
      must(el, 'task-picker-loading')
      localStorage.setItem('auth_token', fakeToken({ sub: 'u9' }))
      late.resolve(found([item('t9', 'Plan Nine')]))
      await flush()
      await expectFreshPickerWithoutAdd(el)
    })

    it('a silent account switch after choosing a task closes the picker and sends no add', async () => {
      localStorage.setItem('auth_token', fakeToken({ sub: 'u1' }))
      h_.tasksReply.mockImplementation((view: string) => view === 'created' ? found([item('t9', 'Plan Nine')]) : found([]))
      const el = await mountAt('/task-lists/tl_1')
      await openTaskPicker(el)
      await searchTasks(el, 'Plan')
      choose(el, 't9')
      await flush()
      expect(disabled(el, 'task-picker-confirm')).toBe(false)
      localStorage.setItem('auth_token', fakeToken({ sub: 'u9' }))
      await click(el, 'task-picker-confirm')
      await expectFreshPickerWithoutAdd(el)
    })

    it('another account signing in elsewhere closes the picker and confirm sends nothing', async () => {
      localStorage.setItem('auth_token', fakeToken({ sub: 'u1', exp: 4102444800 }))
      h_.tasksReply.mockImplementation((view: string) => (view === 'created' ? found([item('t9', 'Plan Nine')]) : found([])))
      const el = await mountAt('/task-lists/tl_1')
      await openTaskPicker(el)
      await searchTasks(el, 'Plan')
      choose(el, 't9')
      await flush()
      expect(disabled(el, 'task-picker-confirm')).toBe(false)
      const other = fakeToken({ sub: 'u9', exp: 4102444800 })
      localStorage.setItem('auth_token', other)
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token', newValue: other }))
      await flush()
      await expectFreshPickerWithoutAdd(el)
    })

    it('a token refresh for the same account keeps the picker rows and the choice', async () => {
      const current = fakeToken({ sub: 'u1', exp: 4102444800 })
      localStorage.setItem('auth_token', current)
      h_.tasksReply.mockImplementation((view: string) => (view === 'created' ? found([item('t9', 'Plan Nine')]) : found([])))
      const el = await mountAt('/task-lists/tl_1')
      await openTaskPicker(el)
      await searchTasks(el, 'Plan')
      choose(el, 't9')
      await flush()
      const refreshed = fakeToken({ sub: 'u1', exp: 4102448400 })
      localStorage.setItem('auth_token', refreshed)
      window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token', newValue: refreshed }))
      notifyAuthPrincipalChange()
      await flush()
      expect(pickerRowIds(el)).toEqual(['t9'])
      expect((must(el, 'task-picker-search') as HTMLInputElement).value).toBe('Plan')
      expect(disabled(el, 'task-picker-confirm')).toBe(false)
    })
  })
})

describe('creating a task in the current list', () => {
  const titleInput = (el: HTMLElement) => must(el, 'list-create-title') as HTMLInputElement
  const writeBodies = () => writes().map(([path, init]) => [path, JSON.parse(init?.body ?? '{}')])
  const CREATE_KEY = /^[0-9a-f-]{36}$/
  const createWrite = ['/api/tasks', { title: 'Plan', listId: 'tl_1', createKey: expect.stringMatching(CREATE_KEY) }]
  const addWrite = ['/api/task-lists/tl_1/items', { taskId: 'fresh-task' }]
  const createdNotAdded = '任务已创建，但没有加入这个清单。'
  const retryHowToContinue = '操作失败，请稍后重试'

  const toggle = 'list-create-assignees-toggle'
  const picker = 'list-create-pick-assignees'
  const self = 'list-create-assign-self'
  const chip = 'list-create-assignee'

  async function pick(el: HTMLElement, ...ids: string[]): Promise<void> {
    if (!shown(el, picker)) await click(el, toggle)
    await click(el, picker)
    const searchId = 'task-people-picker-search'
    expect(document.activeElement).toBe(must(el, searchId))
    h_.peopleReply.mockResolvedValueOnce(jsonResponse(200, {
      items: ids.map(id => ({ id, name: 'Ann', detail: '', canUseTasks: true })),
      hasMore: false, requiresQuery: false,
    }))
    vi.useFakeTimers()
    try {
      await typeInto(el, searchId, 'Ann')
      await vi.advanceTimersByTimeAsync(300)
    } finally {
      vi.useRealTimers()
    }
    const checks = el.querySelectorAll<HTMLInputElement>('[data-testid="task-people-picker-check"]')
    expect(checks).toHaveLength(ids.length)
    checks.forEach(check => check.click())
    await flush()
    await click(el, 'task-people-picker-confirm')
    expect(document.activeElement).toBe(must(el, picker))
  }

  describe('pasting list tasks', () => {
    const paste = 'list-paste-toggle'
    const input = 'list-paste-input'
    const preview = 'list-paste-preview'
    const confirm = 'list-paste-confirm'
    const retry = 'list-paste-retry'
    const results = (el: HTMLElement) => shownAll(el, 'list-paste-status').map(row => row.textContent?.trim())
    const listed = (id: string) => jsonResponse(200, { id, version: 1, listed: true })

    async function previewRows(el: HTMLElement, raw: string): Promise<void> {
      await click(el, paste)
      expect(document.activeElement).toBe(must(el, input))
      expect((must(el, input) as HTMLTextAreaElement).labels[0].textContent).toBe(TASKS_ZH.listPasteTitles)
      await typeInto(el, input, raw)
      await click(el, preview)
      expect(writes()).toEqual([])
    }

    it('previews the first nonblank cells, sends duplicate titles serially and retries only unsettled rows with their keys', async () => {
      const zone = vi.spyOn(tasksApi, 'resolveViewerTimeZone').mockReturnValue('Pacific/Chatham')
      try {
        const el = await mountAt('/task-lists/tl_1')
        await pick(el, 'u2')
        await click(el, 'list-create-options-toggle')
        await typeInto(el, 'list-create-due-date', '2031-03-04')
        await typeInto(el, 'list-create-due-time', '16:00:00')
        await previewRows(el, ' \t One \tIgnore\r\n \t\u200b \n One\n\tTwo\tLate')
        expect(document.activeElement?.getAttribute('aria-label')).toBe(TASKS_ZH.listPaste)
        expect(must(el, confirm).dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Enter', repeat: true, bubbles: true, cancelable: true,
        }))).toBe(false)
        expect(shownAll(el, 'list-paste-row').map(row => text(row, 'list-paste-title'))).toEqual(['One', 'One', 'Two'])
        expect(must(el, self).matches(':disabled')).toBe(true)
        expect(disabled(el, 'list-create-due-date')).toBe(true)
        await submit(el, 'list-create-form')
        expect(writes()).toEqual([])
        const first = deferred<Response>()
        h_.createReply.mockReturnValueOnce(first.promise)
          .mockResolvedValueOnce(jsonResponse(422, { error: { code: 'INVALID_TITLE' } }))
          .mockResolvedValueOnce(jsonResponse(503, {}))
        await click(el, confirm)
        expect(disabled(el, paste)).toBe(true)
        expect(writes()).toHaveLength(1)
        expect(itemReads()).toBe(1)
        first.resolve(listed('a'))
        await flush(48)
        const original = writeBodies()
        expect(original).toEqual(['One', 'One', 'Two'].map(title => ['/api/tasks', {
          title, listId: 'tl_1', assignees: ['u1', 'u2'], dueDate: '2031-03-04', dueTime: '16:00',
          timeZone: 'Pacific/Chatham', createKey: expect.stringMatching(CREATE_KEY),
        }]))
        expect(new Set(original.map(([, body]) => body.createKey)).size).toBe(3)
        expect(results(el)).toEqual(['成功', '失败', '结果待核对'])
        expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
        expect(itemReads()).toBe(2)
        expect(must(el, retry).dispatchEvent(new KeyboardEvent('keydown', {
          key: 'Enter', repeat: true, bubbles: true, cancelable: true,
        }))).toBe(false)
        must(el, retry).dispatchEvent(new MouseEvent('click', { detail: 2, bubbles: true }))
        expect(writes()).toHaveLength(3)
        zone.mockReturnValue('UTC')
        h_.createReply.mockResolvedValueOnce(listed('b')).mockResolvedValueOnce(listed('c'))
        await click(el, retry)
        await flush(32)
        expect(writeBodies().slice(3)).toEqual(original.slice(1))
        expect(results(el)).toEqual(['成功', '成功', '成功'])
        expect(itemReads()).toBe(3)
        expect(shown(el, retry)).toBeNull()
      } finally {
        zone.mockRestore()
      }
    })

    it('flags invalid titles in preview, rejects over 50 nonblank lines and preserves the single draft', async () => {
      const el = await mountAt('/task-lists/tl_1')
      await typeInto(el, 'list-create-title', 'Single')
      await previewRows(el, 'A\n' + '长'.repeat(201) + '\nNo\u0000title')
      const rows = shownAll(el, 'list-paste-row')
      expect(rows[1].textContent).toContain('200')
      expect(rows[2].textContent).toContain(TASKS_ZH.createInvalidTitle)
      expect(disabled(el, confirm)).toBe(true)
      await click(el, 'list-paste-edit')
      await typeInto(el, input, 'A\n'.repeat(51))
      await click(el, preview)
      expect(text(el, 'list-paste-error')).toContain('50')
      expect(shown(el, confirm)).toBeNull()
      await typeInto(el, input, ' \t\u200b\n')
      await click(el, preview)
      expect(shown(el, confirm)).toBeNull()
      await typeInto(el, input, '😀'.repeat(200) + '\n\n' + 'A\n'.repeat(49))
      await click(el, preview)
      expect(shownAll(el, 'list-paste-row')).toHaveLength(50)
      expect(disabled(el, confirm)).toBe(false)
      await click(el, paste)
      expect(titleInput(el).value).toBe('Single')
      expect(writes()).toEqual([])
    })

    it('checks folded due fields before preview and retries only the add on a legacy server', async () => {
      const el = await mountAt('/task-lists/tl_1')
      await click(el, toggle)
      await click(el, self)
      await click(el, 'list-create-options-toggle')
      await typeInto(el, 'list-create-due-time', '11:00')
      await click(el, 'list-create-options-toggle')
      await previewRows(el, 'Plan')
      expect(text(el, 'list-create-due-error')).toBe(TASKS_ZH.codeInvalidDate)
      expect(shown(el, confirm)).toBeNull()
      await typeInto(el, 'list-create-due-time', '')
      await click(el, preview)
      h_.addItemReply.mockResolvedValueOnce(jsonResponse(503, {}))
      await click(el, confirm)
      await flush()
      expect(results(el)).toEqual(['结果待核对'])
      expect(text(el, 'list-paste-row')).toContain('任务已创建，重试只会加入清单。')
      expect(itemReads()).toBe(2)
      await click(el, retry)
      await flush()
      expect(writeBodies()).toEqual([['/api/tasks', {
        title: 'Plan', listId: 'tl_1', createKey: expect.stringMatching(CREATE_KEY), assignees: [],
      }], addWrite, addWrite])
      expect(results(el)).toEqual(['成功'])
      expect(itemReads()).toBe(3)
    })

    it.each(['list', 'account', 'org', 'exit'])('stops remaining rows and ignores a late batch answer on %s change', async change => {
      const previous = localStorage.getItem('auth_token')
      const signIn = (sub: string, tenantId: string) =>
        localStorage.setItem('auth_token', 'h.' + btoa(JSON.stringify({ sub, tenantId, exp: 4102444800 })) + '.s')
      try {
        signIn('viewer', 'org1')
        const late = deferred<Response>()
        h_.createReply.mockReturnValueOnce(late.promise)
        const el = await mountAt('/task-lists/tl_1')
        await previewRows(el, 'Private\nNever send')
        await click(el, confirm)
        expect(writes()).toHaveLength(1)
        if (change === 'list' || change === 'exit') await go(change === 'list' ? '/task-lists/tl_2' : '/tasks')
        else {
          signIn(change === 'account' ? 'other' : 'viewer', change === 'org' ? 'org2' : 'org1')
          window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
          await flush()
        }
        expect(shown(el, 'list-paste-row')).toBeNull()
        if (change !== 'exit') {
          await click(el, paste)
          expect((must(el, input) as HTMLTextAreaElement).value).toBe('')
          await typeInto(el, input, 'New')
        }
        const reads = itemReads()
        late.resolve(jsonResponse(200, { id: 'old', version: 1, reminderMissed: true }))
        await flush(32)
        expect(writes()).toHaveLength(1)
        expect(itemReads()).toBe(reads)
        expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
        expect(el.textContent).not.toContain('Private')
        if (change !== 'exit') expect((must(el, input) as HTMLTextAreaElement).value).toBe('New')
      } finally {
        if (previous === null) localStorage.removeItem('auth_token')
        else localStorage.setItem('auth_token', previous)
      }
    })
  })

  describe('optional due date and time', () => {
    const options = 'list-create-options-toggle'
    const date = 'list-create-due-date'
    const time = 'list-create-due-time'
    const missed = 'list-create-reminder-missed'
    const due = { dueDate: '2031-03-04', timeZone: 'Pacific/Chatham' }
    const listed = { id: 'fresh-task', version: 1, listed: true }

    beforeEach(() => {
      vi.spyOn(tasksApi, 'resolveViewerTimeZone').mockReturnValue(due.timeZone)
    })
    afterEach(() => { vi.restoreAllMocks() })

    async function setDue(el: HTMLElement): Promise<void> {
      await click(el, options)
      await typeInto(el, date, due.dueDate)
      await typeInto(el, time, '16:00:00')
    }

    it('keeps the search after opening the missed-reminder link', async () => {
      h_.createReply.mockResolvedValueOnce(jsonResponse(200, { ...listed, reminderMissed: true }))
      const el = await mountAt('/task-lists/tl_1')
      busListeners.push(installTaskListReturn(router!))
      await typeInto(el, 'tasks-list-detail-search', 'Two')
      await setDue(el)
      await start(el)
      must(el, missed).querySelector('a')!.click()
      await vi.waitFor(() => expect(router!.currentRoute.value.fullPath).toBe('/tasks/fresh-task'))
      await go('/task-lists/tl_1')
      expect((must(el, 'tasks-list-detail-search') as HTMLInputElement).value).toBe('Two')
    })

    it('sends the picked people, deadline and viewer zone together, then resets both panels', async () => {
      h_.createReply.mockResolvedValueOnce(jsonResponse(200, { ...listed, reminderMissed: true }))
      const el = await mountAt('/task-lists/tl_1')
      expect(must(el, options).getAttribute('aria-expanded')).toBe('false')
      expect(shown(el, date)).toBeNull()
      expect(shown(el, time)).toBeNull()
      await pick(el, 'u2')
      await setDue(el)
      expect(text(el, 'list-create-due-note')).toBe(TASKS_ZH.createDueRemindNote)
      await click(el, options)
      await start(el)
      expect(writeBodies()).toEqual([['/api/tasks', {
        title: 'Plan', listId: 'tl_1', assignees: ['u1', 'u2'], ...due, dueTime: '16:00', createKey: expect.stringMatching(CREATE_KEY),
      }]])
      expect(text(el, missed)).toContain(TASKS_ZH.createReminderMissed)
      const link = must(el, missed).querySelector('a')!
      expect(link.textContent).toBe(TASKS_ZH.createReminderSet)
      expect(link.getAttribute('href')).toBe('/tasks/fresh-task')
      expect(must(el, options).getAttribute('aria-expanded')).toBe('false')
      expect(shown(el, chip)).toBeNull()
      await click(el, options)
      for (const id of [date, time]) expect((must(el, id) as HTMLInputElement).value).toBe('')
      await start(el)
      expect(writeBodies().slice(1)).toEqual([createWrite, addWrite])
      expect(shown(el, missed)).toBeNull()
    })

    it('rejects a time alone and invalid edits even when folded, then sends an all-day date', async () => {
      const el = await mountAt('/task-lists/tl_1')
      await click(el, options)
      await typeInto(el, time, '16:00')
      await start(el)
      expect(writes()).toEqual([])
      expect(text(el, 'list-create-due-error')).toBe(TASKS_ZH.codeInvalidDate)
      await typeInto(el, date, due.dueDate)
      expect(shown(el, 'list-create-due-error')).toBeNull()
      for (const [id, invalid, valid] of [[date, '2031-02-30', due.dueDate], [time, '16:', '']]) {
        await typeInto(el, id, invalid)
        expect(disabled(el, 'list-create-submit')).toBe(true)
        await click(el, options)
        await click(el, 'list-create-submit')
        expect(writes()).toEqual([])
        expect(must(el, options).getAttribute('aria-expanded')).toBe('true')
        expect((must(el, id) as HTMLInputElement).value).toBe(invalid)
        await typeInto(el, id, valid)
      }
      await click(el, 'list-create-submit')
      expect(writeBodies()[0][1]).toEqual({ title: 'Plan', listId: 'tl_1', ...due, createKey: expect.stringMatching(CREATE_KEY) })
    })

    it('requires a usable zone only with a date and clears the time when the date is removed', async () => {
      vi.mocked(tasksApi.resolveViewerTimeZone).mockReturnValue('')
      const el = await mountAt('/task-lists/tl_1')
      await setDue(el)
      await start(el)
      expect(writes()).toEqual([])
      expect(text(el, 'list-create-due-error')).toBe(TASKS_ZH.createDueZoneUnavailable)
      await typeInto(el, date, '')
      expect((must(el, time) as HTMLInputElement).value).toBe('')
      await click(el, 'list-create-submit')
      expect(writeBodies()).toEqual([createWrite, addWrite])
    })

    it('rechecks the zone on retry and reveals the server date error without the stale zone warning', async () => {
      const el = await mountAt('/task-lists/tl_1')
      await setDue(el)
      vi.mocked(tasksApi.resolveViewerTimeZone).mockReturnValueOnce('')
      await start(el)
      expect(text(el, 'list-create-due-error')).toBe(TASKS_ZH.createDueZoneUnavailable)
      await click(el, options)
      h_.createReply.mockResolvedValueOnce(jsonResponse(422, { error: { code: 'INVALID_DATE' } }))
      await click(el, 'list-create-submit')
      expect(shown(el, 'list-create-due-error')).toBeNull()
      expect(text(el, 'list-create-message')).toBe(TASKS_ZH.codeInvalidDate)
      expect(must(el, options).getAttribute('aria-expanded')).toBe('true')
      expect((must(el, time) as HTMLInputElement).value).toBe('16:00')
    })

    it('keys retries by date and time and keeps a missed reminder through an add-only retry', async () => {
      h_.createReply.mockResolvedValueOnce(jsonResponse(503, {})).mockResolvedValueOnce(jsonResponse(503, {}))
        .mockResolvedValueOnce(jsonResponse(503, {}))
        .mockResolvedValueOnce(jsonResponse(200, { id: 'fresh-task', version: 1, reminderMissed: true }))
      h_.addItemReply.mockResolvedValueOnce(jsonResponse(503, {}))
      const el = await mountAt('/task-lists/tl_1')
      await setDue(el)
      await start(el)
      for (const [day, hour] of [['2031-03-05', '16:00'], [due.dueDate, '17:00'], [due.dueDate, '16:00']]) {
        await typeInto(el, date, day)
        await typeInto(el, time, hour)
        await click(el, 'list-create-submit')
      }
      const [first, day, hour, retry] = writeBodies()
      expect(new Set([first, day, hour].map(([, body]) => body.createKey)).size).toBe(3)
      expect(retry).toEqual(first)
      expectRetryOffer(el)
      expect(disabled(el, date)).toBe(true)
      expect(disabled(el, time)).toBe(true)
      expect(text(el, missed)).toContain(TASKS_ZH.createReminderMissed)
      await click(el, 'list-create-submit')
      expect(writeBodies()).toEqual([first, day, hour, retry, addWrite, addWrite])
      expect(text(el, missed)).toContain(TASKS_ZH.createReminderMissed)
      await click(el, options)
      expect((must(el, date) as HTMLInputElement).value).toBe('')
    })

    it('removes an open calendar and its listeners on page exit', async () => {
      const el = await mountAt('/task-lists/tl_1')
      await click(el, options)
      const onWindow = vi.spyOn(window, 'addEventListener')
      const offWindow = vi.spyOn(window, 'removeEventListener')
      const onDocument = vi.spyOn(document, 'addEventListener')
      const offDocument = vi.spyOn(document, 'removeEventListener')
      vi.useFakeTimers()
      try {
        await click(el, date)
        expect(el.querySelector('[data-ms-date-popup]')).toBeTruthy()
        await go('/tasks')
        expect(el.querySelector('[data-ms-date-popup]')).toBeNull()
        for (const name of ['scroll', 'resize']) {
          const call = onWindow.mock.calls.find(([event]) => event === name)!
          expect(offWindow).toHaveBeenCalledWith(...call)
        }
        expect(offDocument).toHaveBeenCalledWith(...onDocument.mock.calls.find(([event]) => event === 'pointerdown')!)
        expect(vi.getTimerCount()).toBe(0)
      } finally {
        vi.useRealTimers()
      }
    })

    it.each(['list', 'account', 'org', 'exit'])('discards a late reminder and protects the new draft on %s change', async (change) => {
      const signIn = (sub: string, tenantId: string) =>
        localStorage.setItem('auth_token', 'h.' + btoa(JSON.stringify({ sub, tenantId, exp: 4102444800 })) + '.s')
      const previous = localStorage.getItem('auth_token')
      try {
        signIn('viewer', 'org1')
        const late = deferred<Response>()
        const adding = change === 'org' || change === 'exit'
        if (adding) {
          h_.createReply.mockResolvedValueOnce(jsonResponse(200, { id: 'old', version: 1, reminderMissed: true }))
          h_.addItemReply.mockReturnValueOnce(late.promise)
        } else h_.createReply.mockReturnValueOnce(late.promise)
        const el = await mountAt('/task-lists/tl_1')
        await setDue(el)
        await start(el)
        if (adding) expect(text(el, missed)).toContain(TASKS_ZH.createReminderMissed)
        expect(disabled(el, date)).toBe(true)
        expect(disabled(el, time)).toBe(true)
        if (change === 'list' || change === 'exit') await go(change === 'list' ? '/task-lists/tl_2' : '/tasks')
        else {
          signIn(change === 'account' ? 'other' : 'viewer', change === 'org' ? 'org2' : 'org1')
          window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
          await flush()
        }
        if (change !== 'exit') {
          await click(el, options)
          expect((must(el, date) as HTMLInputElement).value).toBe('')
          await typeInto(el, date, '2031-05-06')
        }
        const reads = itemReads()
        late.resolve(jsonResponse(200, adding ? { listId: 'tl_1', taskId: 'old' } : { id: 'old', version: 1, reminderMissed: true }))
        await flush()
        expect(itemReads()).toBe(reads)
        expect(writes()).toHaveLength(adding ? 2 : 1)
        expect(shown(el, missed)).toBeNull()
        if (change !== 'exit') expect((must(el, date) as HTMLInputElement).value).toBe('2031-05-06')
      } finally {
        if (previous === null) localStorage.removeItem('auth_token')
        else localStorage.setItem('auth_token', previous)
      }
    })
  })

  it('picks names, disambiguates duplicates and restores focus on cancel and confirm', async () => {
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, toggle)).toBe('负责人')
    expect(shown(el, picker)).toBeNull()
    await click(el, toggle)
    await click(el, picker)
    await click(el, 'task-people-picker-cancel')
    expect(document.activeElement).toBe(must(el, picker))
    await click(el, self)
    await pick(el, 'u1', 'u2', 'u3')
    await pick(el, 'u2')
    expect((must(el, self) as HTMLInputElement).checked).toBe(true)
    expect(el.querySelectorAll('[data-testid="list-create-assignee"]')).toHaveLength(2)
    expect(text(el, chip)).toContain('Ann · u2')
    expect(el.textContent).toContain('Ann · u3')
    await click(el, 'list-create-assignee-remove')
    expect(must(el, chip).querySelector('span')?.textContent).toBe('Ann')
    await click(el, toggle)
    await start(el)
    expect(writeBodies()).toEqual([['/api/tasks', {
      title: 'Plan', listId: 'tl_1', createKey: expect.stringMatching(CREATE_KEY), assignees: ['u1', 'u3'],
    }], addWrite])
    expect(titleInput(el).value).toBe('')
    await click(el, toggle)
    expect(shown(el, chip)).toBeNull()
  })

  it('sends explicit empty assignees and restores self after success', async () => {
    h_.getCurrentUserId.mockResolvedValue(null)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, toggle)
    expect(disabled(el, picker)).toBe(true)
    await click(el, self)
    await start(el)
    expect(writeBodies()[0][1].assignees).toEqual([])
    expect(shown(el, self)).toBeNull()
    await click(el, toggle)
    expect((must(el, self) as HTMLInputElement).checked).toBe(true)
  })

  it('counts self towards the 50 person limit across searches', async () => {
    const el = await mountAt('/task-lists/tl_1')
    const ids = Array.from({ length: 50 }, (_, index) => `p${index}`)
    await pick(el, ...ids.slice(0, 25))
    await pick(el, ...ids.slice(25))
    await start(el)
    expect(writes()).toEqual([])
    expect(text(el, 'list-create-message')).toBe('人数已达上限')
    await click(el, self)
    await click(el, 'list-create-submit')
    expect(writeBodies()[0][1].assignees).toEqual(ids)
  })

  it.each([
    ['ASSIGNEE_TASK_ACCESS_REQUIRED', '对方还不能使用任务功能，请管理员先为其开通任务权限。'],
    ['INACTIVE_ORG_MEMBER', '该用户不在当前组织或已停用'],
  ])('preserves selected people and title on %s', async (code, message) => {
    h_.createReply.mockResolvedValueOnce(jsonResponse(422, { error: { code } }))
    const el = await mountAt('/task-lists/tl_1')
    await pick(el, 'u2')
    await start(el)
    expect(text(el, 'list-create-message')).toBe(message)
    expect(titleInput(el).value).toBe('  Plan  ')
    expect(text(el, chip)).toContain('Ann')
    expect(writes()).toHaveLength(1)
  })

  it('keys uncertain creates by people and retries only the add after creation', async () => {
    h_.createReply.mockResolvedValueOnce(jsonResponse(503, {})).mockResolvedValueOnce(jsonResponse(503, {}))
    h_.addItemReply.mockResolvedValueOnce(jsonResponse(503, {}))
    const el = await mountAt('/task-lists/tl_1')
    await pick(el, 'u2')
    await start(el)
    await click(el, self)
    await click(el, 'list-create-submit')
    await click(el, self)
    await click(el, 'list-create-submit')
    const [first, changed, retry] = writeBodies()
    expect(first[1].assignees).toEqual(['u1', 'u2'])
    expect(changed[1].assignees).toEqual(['u2'])
    expect(changed[1].createKey).not.toBe(first[1].createKey)
    expect(retry).toEqual(first)
    expectRetryOffer(el)
    expect(text(el, chip)).toContain('Ann')
    expect(disabled(el, picker)).toBe(true)
    await click(el, self)
    await click(el, 'list-create-submit')
    expect(writeBodies()).toEqual([first, changed, retry, addWrite, addWrite])
  })

  it('keeps the key of an unconfirmed draft while another one is created', async () => {
    h_.createReply.mockResolvedValueOnce(jsonResponse(503, {}))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    await typeInto(el, 'list-create-title', 'Another')
    await click(el, 'list-create-submit')
    expect(titleInput(el).value).toBe('')
    await start(el)
    const creates = writeBodies().filter(([path]) => path === '/api/tasks').map(([, body]) => body)
    expect(creates).toHaveLength(3)
    expect(creates[2]).toEqual(creates[0])
    expect(creates[1].createKey).not.toBe(creates[0].createKey)
  })

  it('keeps an unconfirmed draft and its people through a failed read of the items', async () => {
    h_.createReply.mockResolvedValueOnce(jsonResponse(503, {}))
    const el = await mountAt('/task-lists/tl_1')
    await pick(el, 'u2')
    await start(el)
    const [first] = writeBodies()
    h_.itemsReply.mockImplementationOnce(() => jsonResponse(503, {}))
    await typeInto(el, 'list-create-title', 'Another')
    await click(el, 'list-create-submit')
    must(el, 'tasks-list-detail-items-unavailable')
    expect((el.querySelector('[data-testid="list-create-form"]')!.parentElement as HTMLElement).style.display).toBe('none')
    await click(el, 'tasks-list-detail-items-retry')
    expect(shown(el, 'tasks-list-detail-items-unavailable')).toBeNull()
    expect((el.querySelector('[data-testid="list-create-form"]')!.parentElement as HTMLElement).style.display).toBe('')
    await pick(el, 'u2')
    await start(el)
    expect(writeBodies().filter(([path]) => path === '/api/tasks').at(-1)).toEqual(first)
  })

  it('drops the kept draft when the member can only read by the time the items come back', async () => {
    const el = await mountAt('/task-lists/tl_1')
    h_.itemsReply.mockImplementationOnce(() => jsonResponse(503, {}))
    await start(el)
    must(el, 'tasks-list-detail-items-unavailable')
    lists.tl_1.myRole = 'read'
    await click(el, 'tasks-list-detail-items-retry')
    expect(shown(el, 'tasks-list-detail-items-unavailable')).toBeNull()
    expect(el.querySelector('[data-testid="list-create-form"]')).toBeNull()
  })

  it('keeps the draft but not the form while the role cannot be checked', async () => {
    const el = await mountAt('/task-lists/tl_1')
    h_.createReply.mockResolvedValueOnce(jsonResponse(503, {}))
    await start(el)
    const [first] = writeBodies()
    h_.itemsReply.mockImplementationOnce(() => jsonResponse(503, {}))
    await typeInto(el, 'list-create-title', 'Another')
    await click(el, 'list-create-submit')
    h_.listReply.mockReturnValueOnce(jsonResponse(503, {}))
    await click(el, 'tasks-list-detail-items-retry')
    must(el, 'tasks-list-detail-items-unavailable')
    expect((el.querySelector('[data-testid="list-create-form"]')!.parentElement as HTMLElement).style.display).toBe('none')
    await click(el, 'tasks-list-detail-items-retry')
    await start(el)
    expect(writeBodies().filter(([path]) => path === '/api/tasks').at(-1)).toEqual(first)
  })

  it('asks for a check after a key conflict, then creates the same draft with a new key', async () => {
    h_.createReply.mockResolvedValueOnce(jsonResponse(503, {}))
      .mockResolvedValueOnce(jsonResponse(409, { error: { code: 'CREATE_KEY_CONFLICT' } }))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    await click(el, 'list-create-submit')
    expect(text(el, 'list-create-message')).toBe(TASKS_ZH.createKeyConflict)
    await click(el, 'list-create-submit')
    const [first, second, third] = writeBodies()
    expect(second).toEqual(first)
    expect(third[1]).toEqual({ ...first[1], createKey: expect.stringMatching(CREATE_KEY) })
    expect(third[1].createKey).not.toBe(first[1].createKey)
  })

  it('blocks repeated Enter and double clicks even after a fast failure', async () => {
    h_.createReply.mockResolvedValueOnce(jsonResponse(503, {}))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    const enter = new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true })
    expect(titleInput(el).dispatchEvent(enter)).toBe(false)
    const second = new MouseEvent('click', { detail: 2, bubbles: true, cancelable: true })
    expect(must(el, 'list-create-submit').dispatchEvent(second)).toBe(false)
    await flush()
    expect(writeBodies()).toEqual([createWrite])
  })

  it.each(['list', 'account'])('locks selection and protects the new draft across a %s switch', async (change) => {
    const previous = localStorage.getItem('auth_token')
    try {
      const create = deferred<Response>()
      h_.createReply.mockReturnValueOnce(create.promise)
      const el = await mountAt('/task-lists/tl_1')
      await pick(el, 'u2')
      await click(el, self)
      await start(el)
      expect(disabled(el, toggle)).toBe(true)
      expect(disabled(el, picker)).toBe(true)
      expect(must(el, self).matches(':disabled')).toBe(true)
      if (change === 'list') await go('/task-lists/tl_2')
      else {
        localStorage.setItem('auth_token', 'another-list-reader')
        window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
        await flush()
      }
      expect(titleInput(el).value).toBe('')
      expect(shown(el, picker)).toBeNull()
      await click(el, toggle)
      expect(shown(el, chip)).toBeNull()
      expect((must(el, self) as HTMLInputElement).checked).toBe(true)
      await pick(el, 'u3')
      await typeInto(el, 'list-create-title', 'New draft')
      create.resolve(jsonResponse(200, { id: 'old', version: 1 }))
      await flush()
      expect(writes()).toHaveLength(1)
      expect(titleInput(el).value).toBe('New draft')
      expect(must(el, chip).dataset.personId).toBe('u3')
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  async function start(el: HTMLElement): Promise<void> {
    await typeInto(el, 'list-create-title', '  Plan  ')
    await submit(el, 'list-create-form')
  }

  /** The retry offer: the explanation, the trimmed title, and a link that uses the returned task id. */
  function expectRetryOffer(el: HTMLElement, taskId = 'fresh-task', title = 'Plan'): void {
    const message = must(el, 'list-create-message')
    const link = must(el, 'list-create-task-link') as HTMLAnchorElement
    expect(message.contains(link)).toBe(true)
    expect(link.textContent?.trim()).toBe(title)
    expect(link.getAttribute('href')).toBe(`/tasks/${taskId}`)
    const reason = shown(el, 'list-create-retry-reason')
    const explanation = (message.textContent ?? '')
      .replace(link.textContent ?? '', '')
      .replace(reason && message.contains(reason) ? reason.textContent ?? '' : '', '')
      .replace(/\s+/g, '')
    expect(explanation).toBe(createdNotAdded)
    expect(text(el, 'list-create-submit')).toBe('重试加入')
    expect(titleInput(el).readOnly).toBe(true)
  }

  function expectRetryHowToContinue(el: HTMLElement): void {
    const reason = must(el, 'list-create-retry-reason')
    expect(reason.textContent?.trim()).toBe(retryHowToContinue)
    expect(reason).not.toBe(must(el, 'list-create-message'))
    expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
  }

  it('refreshes once without a separate add when creation confirms listed', async () => {
    h_.createReply.mockResolvedValueOnce(jsonResponse(200, { id: 'fresh-task', version: 1, listed: true }))
    const el = await mountAt('/task-lists/tl_2')
    const rows = deferred<Response>()
    h_.itemsReply.mockReturnValueOnce(rows.promise)
    await start(el)
    expect(writeBodies()).toEqual([['/api/tasks', { title: 'Plan', listId: 'tl_2', createKey: expect.stringMatching(CREATE_KEY) }]])
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(disabled(el, 'list-create-submit')).toBe(true)
    expect(must(el, 'tasks-list-detail').getAttribute('aria-busy')).toBe('true')
    rows.resolve(page([...items.tl_2, item('fresh-task', 'Plan')], 'offset=0'))
    await flush()
    expect(itemReads('tl_2')).toBe(2)
    expect(fetchCalls().filter(([path]) => path.startsWith('/api/task-lists/tl_2/group-items?'))).toHaveLength(2)
    expect(itemRows(el)).toEqual([['t3', 'Task Three'], ['fresh-task', 'Plan']])
    expect(titleInput(el).value).toBe('')
    expect(titleInput(el).disabled).toBe(false)
    expect(shown(el, 'list-create-message')).toBeNull()
  })

  it('replays an unconfirmed list create with the same key and shows the task once', async () => {
    h_.createReply
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(jsonResponse(503, {}))
      .mockResolvedValueOnce(jsonResponse(200, { id: 'fresh-task', listed: true }))
      .mockResolvedValueOnce(jsonResponse(200, { id: 'fresh-task', version: 1, listed: true }))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    const [first] = writeBodies()
    expect(first).toEqual(createWrite)
    items.tl_1.push(item('fresh-task', 'Plan'))
    for (let count = 1; count <= 3; count++) {
      expect(text(el, 'list-create-message')).toBe(TASKS_ZH.createUnconfirmed)
      expect(titleInput(el).value).toBe('  Plan  ')
      expect(itemReads()).toBe(1)
      expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
      await click(el, 'list-create-submit')
    }
    expect(writeBodies()).toEqual([first, first, first, first])
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(itemReads()).toBe(2)
    expect(itemRows(el)).toEqual([['t1', 'Task One'], ['t2', 'Task Two'], ['fresh-task', 'Plan']])
    expect(shown(el, 'list-create-message')).toBeNull()
    expect(titleInput(el).value).toBe('')
  })

  it.each([
    [404, { error: { code: 'NOT_FOUND' } }],
    [422, { error: { code: 'INVALID_LIST' } }],
  ] as const)('offers a reload without losing the draft when list creation fails (%s)', async (status, body) => {
    h_.createReply.mockResolvedValueOnce(jsonResponse(status, body))
    const el = await mountAt('/task-lists/tl_1')
    await pick(el, 'u2')
    await click(el, self)
    await start(el)
    const message = must(el, 'list-create-message')
    expect(message.textContent?.trim()).toBe('清单不可用，任务未创建。')
    expect(message.getAttribute('role')).toBe('alert')
    expect(titleInput(el).getAttribute('aria-describedby')).toBe(message.id)
    expect(titleInput(el).readOnly).toBe(false)
    expect(shown(el, 'list-create-task-link')).toBeNull()
    expect(text(el, 'list-create-submit')).toBe('创建并加入清单')
    const reload = must(el, 'list-create-reload')
    expect(reload.getAttribute('type')).toBe('button')
    expect(reload.getAttribute('aria-describedby')).toBe(message.id)
    expect(reload.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }))).toBe(false)
    expect(listReads()).toBe(1)
    expect(itemReads()).toBe(1)
    await click(el, 'list-create-reload')
    expect(listReads()).toBe(2)
    expect(itemReads()).toBe(2)
    expect(document.activeElement).toBe(must(el, 'tasks-list-detail-title'))
    expect(titleInput(el).value).toBe('  Plan  ')
    expect((must(el, self) as HTMLInputElement).checked).toBe(false)
    expect(must(el, chip).dataset.personId).toBe('u2')
    expect(writeBodies()).toEqual([['/api/tasks', {
      title: 'Plan', listId: 'tl_1', createKey: expect.stringMatching(CREATE_KEY), assignees: ['u2'],
    }]])
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
    await typeInto(el, 'list-create-title', 'Revised')
    expect(shown(el, 'list-create-reload')).toBeNull()
    expect(shown(el, 'list-create-message')).toBeNull()
  })

  it('sends no create while the list is read again', async () => {
    h_.createReply.mockResolvedValueOnce(jsonResponse(404, { error: { code: 'NOT_FOUND' } }))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    const read = deferred<Response>()
    h_.listReply.mockReturnValueOnce(read.promise)
    await click(el, 'list-create-reload')
    expect((must(el, 'list-create-submit') as HTMLButtonElement).disabled).toBe(true)
    await submit(el, 'list-create-form')
    expect(h_.createReply).toHaveBeenCalledTimes(1)
    read.resolve(jsonResponse(200, lists.tl_1))
    await flush()
    await click(el, 'list-create-submit')
    expect(h_.createReply).toHaveBeenCalledTimes(2)
    expect(titleInput(el).value).toBe('')
  })

  it('waits for creation, adds the returned task once, and keeps write controls busy until the refreshed rows arrive', async () => {
    lists.tl_1.myRole = 'edit'
    const create = deferred<Response>()
    const add = deferred<Response>()
    const rows = deferred<Response>()
    h_.createReply.mockReturnValueOnce(create.promise)
    h_.addItemReply.mockReturnValueOnce(add.promise)
    const el = await mountAt('/task-lists/tl_1')
    h_.itemsReply.mockReturnValueOnce(rows.promise)
    await typeInto(el, 'list-create-title', '  ')
    expect(disabled(el, 'list-create-submit')).toBe(true)
    await submit(el, 'list-create-form')
    expect(writeBodies()).toEqual([])
    await start(el)
    await submit(el, 'list-create-form')
    expect(writeBodies()).toEqual([createWrite])
    expect(titleInput(el).disabled).toBe(true)
    expect(disabled(el, 'tasks-list-detail-pick-task')).toBe(true)
    create.resolve(jsonResponse(200, { id: 'fresh-task', version: 1 }))
    await flush()
    expect(writeBodies()).toEqual([createWrite, addWrite])
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    await submit(el, 'list-create-form')
    expect(writeBodies()).toEqual([createWrite, addWrite])
    add.resolve(jsonResponse(200, { listId: 'tl_1', taskId: 'fresh-task' }))
    await flush()
    expect(itemReads()).toBe(2)
    expect(fetchCalls().filter(([path]) => path.startsWith('/api/task-lists/tl_1/group-items?'))).toHaveLength(2)
    expect(must(el, 'tasks-list-detail').getAttribute('aria-busy')).toBe('true')
    rows.resolve(page([...items.tl_1, item('fresh-task', 'Plan')], 'offset=0'))
    await flush()
    expect(itemRows(el)).toEqual([['t1', 'Task One'], ['t2', 'Task Two'], ['fresh-task', 'Plan']])
    expect(titleInput(el).value).toBe('')
    expect(titleInput(el).disabled).toBe(false)
    expect(shown(el, 'list-create-message')).toBeNull()
  })

  it.each(['edit', 'read'] as const)('keeps the add retry only while the refreshed role permits it (%s)', async (role) => {
    lists.tl_1.myRole = 'edit'
    h_.addItemReply.mockResolvedValueOnce(jsonResponse(403, {}))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    expectRetryOffer(el)
    expect(text(el, 'tasks-list-detail-banner')).toBe('您没有权限修改此清单')
    const reads = listReads()
    lists.tl_1.myRole = role
    await click(el, 'tasks-groups-refresh')
    expect(listReads()).toBe(reads + 1)
    expect(must(el, 'tasks-list-detail-role').getAttribute('data-role')).toBe(role)
    if (role === 'read') {
      expect(shown(el, 'list-create-form')).toBeNull()
      expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
    } else {
      expectRetryOffer(el)
      expect(text(el, 'tasks-list-detail-banner')).toBe('您没有权限修改此清单')
    }
    expect(writeBodies()).toEqual([createWrite, addWrite])
  })

  it('removes a same-account add retry on quiet downgrade and leaves a fresh form when edit access returns', async () => {
    lists.tl_1.myRole = 'edit'
    h_.addItemReply.mockResolvedValueOnce(jsonResponse(403, {}))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    expectRetryOffer(el)
    expect(text(el, 'tasks-list-detail-banner')).toBe('您没有权限修改此清单')
    lists.tl_1.myRole = 'read'
    await click(el, 'tasks-groups-refresh')
    expect(must(el, 'tasks-list-detail-role').getAttribute('data-role')).toBe('read')
    expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
    expect(shown(el, 'list-create-form')).toBeNull()
    lists.tl_1.myRole = 'edit'
    await click(el, 'tasks-groups-refresh')
    expect(titleInput(el).readOnly).toBe(false)
    expect(titleInput(el).value).toBe('')
    expect(shown(el, 'list-create-message')).toBeNull()
    expect(writeBodies()).toEqual([createWrite, addWrite])
  })

  it('preserves a later rename error when the refreshed role becomes read-only', async () => {
    lists.tl_1.myRole = 'edit'
    h_.addItemReply.mockResolvedValueOnce(jsonResponse(403, {}))
    h_.renameReply.mockResolvedValueOnce(jsonResponse(403, {}))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    await rename(el, 'Renamed')
    expect(text(el, 'tasks-list-detail-banner')).toBe('您没有权限修改此清单')
    const reads = listReads()
    lists.tl_1.myRole = 'read'
    await click(el, 'tasks-groups-refresh')
    expect(listReads()).toBe(reads + 1)
    expect(must(el, 'tasks-list-detail-role').getAttribute('data-role')).toBe('read')
    expect(shown(el, 'list-create-form')).toBeNull()
    expect(text(el, 'tasks-list-detail-banner')).toBe('您没有权限修改此清单')
    expect(writeBodies()).toEqual([createWrite, addWrite, ['/api/task-lists/tl_1', { name: 'Renamed' }]])
  })

  it('keeps the created task after repeated add failures and retries the same ID until the add succeeds', async () => {
    h_.addItemReply.mockResolvedValueOnce(jsonResponse(422, { error: { code: 'ORG_MISSING' } }))
      .mockResolvedValueOnce(jsonResponse(500, {}))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    expect(writeBodies()).toEqual([createWrite, addWrite])
    expectRetryOffer(el)
    expect(shown(el, 'list-create-retry-reason')).toBeNull()
    expect(text(el, 'tasks-list-detail-banner')).toBe('请先选择一个组织后再查看任务')
    expect(itemRows(el).map(([id]) => id)).toEqual(['t1', 't2'])
    expect(itemReads()).toBe(1)
    await click(el, 'list-create-submit')
    expect(writeBodies()).toEqual([createWrite, addWrite, addWrite])
    expectRetryOffer(el)
    expectRetryHowToContinue(el)
    await click(el, 'list-create-submit')
    expect(writeBodies()).toEqual([createWrite, addWrite, addWrite, addWrite])
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(itemReads()).toBe(2)
    expect(itemRows(el).map(([id]) => id)).toEqual(['t1', 't2', 'fresh-task'])
    expect(shown(el, 'list-create-message')).toBeNull()
    expect(titleInput(el).readOnly).toBe(false)
    expect(text(el, 'list-create-submit')).toBe('创建并加入清单')
  })

  it.each([
    [422, { error: { code: 'INVALID_TITLE' } }, '标题为空或包含无法保存的字符'],
    [503, {}, TASKS_ZH.createUnconfirmed],
    [429, {}, '创建任务失败，请稍后重试'],
  ] as const)('keeps the editable title after an unsuccessful creation (%s) and sends no add', async (status, body, copy) => {
    h_.createReply.mockResolvedValueOnce(jsonResponse(status, body))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    expect(writeBodies()).toEqual([createWrite])
    expect(text(el, 'list-create-message')).toBe(copy)
    expect(titleInput(el).value).toBe('  Plan  ')
    expect(titleInput(el).readOnly).toBe(false)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
    await typeInto(el, 'list-create-title', 'Revised')
    expect(shown(el, 'list-create-message')).toBeNull()
    await click(el, 'list-create-submit')
    expect(writeBodies()).toEqual([createWrite, ['/api/tasks', { title: 'Revised', listId: 'tl_1', createKey: expect.stringMatching(CREATE_KEY) }], addWrite])
  })

  it.each([
    [403, '您没有权限修改此清单'],
    [404, '清单不可用或你已不是成员'],
  ] as const)('clears old errors when creation starts and shows the list message with the retry after add returns %s', async (status, copy) => {
    const create = deferred<Response>()
    h_.addItemReply.mockImplementationOnce(NOT_FOUND)
    h_.renameReply.mockResolvedValueOnce(jsonResponse(403, {}))
    h_.createReply.mockReturnValueOnce(create.promise)
    const el = await mountAt('/task-lists/tl_1')
    await addTask(el, 'missing')
    await rename(el, 'Renamed')
    must(el, 'tasks-list-detail-add-task-error')
    must(el, 'tasks-list-detail-banner')
    h_.addItemReply.mockResolvedValueOnce(jsonResponse(status, {}))
    await start(el)
    expect(shown(el, 'tasks-list-detail-add-task-error')).toBeNull()
    expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
    create.resolve(jsonResponse(200, { id: 'fresh-task', version: 1 }))
    await flush()
    expect(text(el, 'tasks-list-detail-banner')).toBe(copy)
    expectRetryOffer(el)
    expect(shown(el, 'list-create-retry-reason')).toBeNull()
    await click(el, 'list-create-submit')
    expect(requests('POST', '/api/tasks')).toHaveLength(1)
    expect(h_.addItemReply.mock.calls.slice(1)).toEqual([
      ['tl_1', JSON.stringify({ taskId: 'fresh-task' })],
      ['tl_1', JSON.stringify({ taskId: 'fresh-task' })],
    ])
    expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
    expect(shown(el, 'list-create-message')).toBeNull()
  })

  it('shows organization guidance when task creation needs an organization', async () => {
    h_.createReply.mockResolvedValueOnce(jsonResponse(422, { error: { code: 'ORG_MISSING' } }))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    expect(writeBodies()).toEqual([createWrite])
    expect(text(el, 'tasks-view-org-missing')).toBe('请先选择一个组织后再查看任务')
  })

  it('hides creation alongside the other add controls for a reader or when items are unavailable', async () => {
    lists.tl_1.myRole = 'read'
    const el = await mountAt('/task-lists/tl_1')
    expect(shown(el, 'list-create-form')).toBeNull()
    h_.itemsReply.mockImplementation(NOT_FOUND)
    await go('/task-lists/tl_2')
    must(el, 'tasks-list-detail-items-unavailable')
    expect(shown(el, 'list-create-form')).toBeNull()
    expect(writeBodies()).toEqual([])
  })

  it('cancelling the retry empties the title, restores editing and the original action, returns focus, and keeps the created task', async () => {
    h_.addItemReply.mockResolvedValueOnce(jsonResponse(403, {}))
    const el = await mountAt('/task-lists/tl_1')
    expect(shown(el, 'list-create-cancel')).toBeNull()
    await start(el)
    const cancel = must(el, 'list-create-cancel')
    expectRetryOffer(el)
    expect(text(el, 'tasks-list-detail-banner')).toBe('您没有权限修改此清单')
    expect(titleInput(el).value).toBe('  Plan  ')
    expect(cancel.textContent?.trim()).toBe('取消')
    cancel.focus()
    cancel.click()
    await flush()
    expect(document.activeElement).toBe(titleInput(el))
    expect(titleInput(el).value).toBe('')
    expect(titleInput(el).readOnly).toBe(false)
    expect(titleInput(el).disabled).toBe(false)
    expect(titleInput(el).getAttribute('aria-describedby')).toBeNull()
    expect(text(el, 'list-create-submit')).toBe('创建并加入清单')
    expect(shown(el, 'list-create-cancel')).toBeNull()
    expect(shown(el, 'list-create-message')).toBeNull()
    expect(shown(el, 'list-create-retry-reason')).toBeNull()
    expect(shown(el, 'list-create-task-link')).toBeNull()
    expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
    expect(writes().filter(([, init]) => init?.method === 'DELETE')).toEqual([])
    expect(writeBodies()).toEqual([createWrite, addWrite])
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(itemRows(el).map(([id]) => id)).toEqual(['t1', 't2'])
    h_.createReply.mockResolvedValueOnce(jsonResponse(200, { id: 'next-task', version: 1 }))
    await typeInto(el, 'list-create-title', 'Next')
    await submit(el, 'list-create-form')
    expect(writeBodies()).toEqual([
      createWrite,
      addWrite,
      ['/api/tasks', { title: 'Next', listId: 'tl_1', createKey: expect.stringMatching(CREATE_KEY) }],
      ['/api/task-lists/tl_1/items', { taskId: 'next-task' }],
    ])
    expect(writes().filter(([, init]) => init?.method === 'DELETE')).toEqual([])
  })

  it('cancelling a retry keeps a subsequent rename error visible', async () => {
    h_.addItemReply.mockResolvedValueOnce(jsonResponse(403, {}))
    h_.renameReply.mockResolvedValueOnce(jsonResponse(403, {}))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    await rename(el, 'Weekly shop')
    expect(requests('PATCH', '/api/task-lists/tl_1')).toHaveLength(1)
    expect(text(el, 'tasks-list-detail-banner')).toBe('您没有权限修改此清单')
    await click(el, 'list-create-cancel')
    expect(shown(el, 'list-create-message')).toBeNull()
    expect(text(el, 'tasks-list-detail-banner')).toBe('您没有权限修改此清单')
  })

  it('the retry links the trimmed title to the created task', async () => {
    h_.createReply.mockResolvedValueOnce(jsonResponse(200, { id: 'task_kept', version: 1 }))
    h_.addItemReply.mockResolvedValueOnce(jsonResponse(422, { error: { code: 'INVALID_TASK' } }))
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(el, 'list-create-title', '  Alpha Beta  ')
    await submit(el, 'list-create-form')
    expect(writeBodies()).toEqual([
      ['/api/tasks', { title: 'Alpha Beta', listId: 'tl_1', createKey: expect.stringMatching(CREATE_KEY) }],
      ['/api/task-lists/tl_1/items', { taskId: 'task_kept' }],
    ])
    expect(titleInput(el).value).toBe('  Alpha Beta  ')
    expectRetryOffer(el, 'task_kept', 'Alpha Beta')
    expect(itemRows(el).map(([id]) => id)).toEqual(['t1', 't2'])
    expect(writes().filter(([, init]) => init?.method === 'DELETE')).toEqual([])
  })

  it.each([
    ['is refused', () => jsonResponse(422, { error: { code: 'INVALID_TASK' } })],
    ['needs another try', () => jsonResponse(409, { error: { code: 'TASK_BUSY' } })],
    ['does not go through', () => jsonResponse(500, {})],
  ] as const)('when adding %s, a separate hint explains how to continue', async (_situation, reply) => {
    h_.addItemReply.mockImplementationOnce(reply)
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    expect(writeBodies()).toEqual([createWrite, addWrite])
    expectRetryHowToContinue(el)
    expectRetryOffer(el)
    expect(text(el, 'list-create-retry-reason')).not.toBe('无效的任务')
    expect(text(el, 'list-create-retry-reason')).not.toBe('任务正在被修改，请稍后重试')
    expect(text(el, 'list-create-retry-reason')).not.toBe('一个任务最多属于 10 个清单')
    expect(requests('POST', '/api/tasks')).toHaveLength(1)
    expect(itemRows(el).map(([id]) => id)).toEqual(['t1', 't2'])
  })

  it('a later failure replaces the earlier hint, while the form stays busy until the answer arrives', async () => {
    const waiting = deferred<Response>()
    h_.addItemReply
      .mockResolvedValueOnce(jsonResponse(422, { error: { code: 'INVALID_TASK' } }))
      .mockReturnValueOnce(waiting.promise)
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    expectRetryHowToContinue(el)
    await click(el, 'list-create-submit')
    expect(must(el, 'tasks-list-detail').getAttribute('aria-busy')).toBe('true')
    expect(disabled(el, 'list-create-title')).toBe(true)
    expect(disabled(el, 'list-create-submit')).toBe(true)
    expect(disabled(el, 'list-create-cancel')).toBe(true)
    expect(disabled(el, 'tasks-list-detail-pick-task')).toBe(true)
    await click(el, 'list-create-cancel')
    await click(el, 'list-create-submit')
    expect(writeBodies()).toEqual([createWrite, addWrite, addWrite])
    expect(titleInput(el).value).toBe('  Plan  ')
    waiting.resolve(jsonResponse(409, { error: { code: 'TASK_BUSY' } }))
    await flush()
    expectRetryOffer(el)
    expectRetryHowToContinue(el)
    expect(el.textContent ?? '').not.toContain('无效的任务')
    expect(disabled(el, 'list-create-cancel')).toBe(false)
    h_.addItemReply.mockResolvedValueOnce(jsonResponse(403, {}))
    await click(el, 'list-create-submit')
    expectRetryOffer(el)
    expect(shown(el, 'list-create-retry-reason')).toBeNull()
    expect(text(el, 'tasks-list-detail-banner')).toBe('您没有权限修改此清单')
    expect(el.textContent ?? '').not.toContain('任务正在被修改，请稍后重试')
    expect(requests('POST', '/api/tasks')).toHaveLength(1)
    expect(writes().filter(([, init]) => init?.method === 'DELETE')).toEqual([])
  })

  it('a creation that finishes after moving to another list sends no add and preserves the new draft', async () => {
    const create = deferred<Response>()
    h_.createReply.mockReturnValueOnce(create.promise)
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    await go('/task-lists/tl_2')
    await typeInto(el, 'list-create-title', 'Other draft')
    create.resolve(jsonResponse(200, { id: 'fresh-task', version: 1 }))
    await flush()
    expect(writeBodies()).toEqual([createWrite])
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(titleInput(el).value).toBe('Other draft')
    expect(text(el, 'list-create-submit')).toBe('创建并加入清单')
  })

  it('a retry finishing on another list cannot offer another retry there', async () => {
    const add = deferred<Response>()
    h_.addItemReply.mockImplementationOnce(NOT_FOUND).mockReturnValueOnce(add.promise)
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    await click(el, 'list-create-submit')
    await go('/task-lists/tl_2')
    add.resolve(jsonResponse(503, {}))
    await flush()
    expect(writeBodies()).toEqual([createWrite, addWrite, addWrite])
    expect(shown(el, 'list-create-message')).toBeNull()
    expect(titleInput(el).value).toBe('')
    expect(text(el, 'list-create-submit')).toBe('创建并加入清单')
  })

  it('C3 reuses one createKey through lost and bad responses without adding until the original id returns', async () => {
    h_.createReply
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce(jsonResponse(422, { error: { code: 'INACTIVE_ORG_MEMBER' } }))
      .mockResolvedValueOnce(jsonResponse(503, {}))
      .mockResolvedValueOnce(jsonResponse(200, { id: 'fresh-task' }))
      .mockResolvedValueOnce(jsonResponse(200, {}))
      .mockResolvedValueOnce(jsonResponse(200, { id: 'fresh-task', version: 1 }))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    const firstKey = JSON.parse(requests('POST', '/api/tasks')[0][1]?.body ?? '{}').createKey as string
    expect(firstKey).toMatch(CREATE_KEY)
    for (let i = 0; i < 4; i++) await click(el, 'list-create-submit')
    expect(requests('POST', '/api/task-lists/tl_1/items')).toHaveLength(0)
    await click(el, 'list-create-submit')
    const keys = requests('POST', '/api/tasks').map(([, init]) => JSON.parse(init?.body ?? '{}').createKey)
    expect(keys).toEqual(Array(6).fill(firstKey))
    expect(writeBodies().at(-1)).toEqual(addWrite)
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
  })

  it('C3 rotates createKey for different intent', async () => {
    h_.createReply.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    const firstKey = JSON.parse(requests('POST', '/api/tasks')[0][1]?.body ?? '{}').createKey
    await typeInto(el, 'list-create-title', 'Revised')
    await click(el, 'list-create-submit')
    const second = JSON.parse(requests('POST', '/api/tasks')[1][1]?.body ?? '{}')
    expect(second.title).toBe('Revised')
    expect(second.createKey).not.toBe(firstKey)
  })

  it('C3 rotates createKey on a list switch and never adds the stale result to the new list', async () => {
    h_.createReply.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const el = await mountAt('/task-lists/tl_1')
    await start(el)
    const firstKey = JSON.parse(requests('POST', '/api/tasks')[0][1]?.body ?? '{}').createKey
    await go('/task-lists/tl_2')
    await start(el)
    const creates = requests('POST', '/api/tasks')
    expect(creates).toHaveLength(2)
    expect(JSON.parse(creates[1][1]?.body ?? '{}').listId).toBe('tl_2')
    expect(JSON.parse(creates[1][1]?.body ?? '{}').createKey).not.toBe(firstKey)
    expect(requests('POST', '/api/task-lists/tl_1/items')).toHaveLength(0)
    expect(requests('POST', '/api/task-lists/tl_2/items')).toHaveLength(1)
  })

  describe('account changes', () => {
    const signIn = (sub: string) => localStorage.setItem('auth_token', 'h.' + btoa(JSON.stringify({ sub, exp: 4102444800 })) + '.s')

    beforeEach(() => { signIn('viewer') })
    afterEach(() => { localStorage.removeItem('auth_token') })

    it.each(['list switch', 'account switch', 'page exit'])('ignores a late listed response after a %s', async (change) => {
      const create = deferred<Response>()
      h_.createReply.mockReturnValueOnce(create.promise)
      const el = await mountAt('/task-lists/tl_1')
      await start(el)
      if (change === 'account switch') {
        signIn('other')
        notifyAuthPrincipalChange()
        await flush()
      } else {
        await go(change === 'list switch' ? '/task-lists/tl_2' : '/tasks')
      }
      if (change !== 'page exit') await typeInto(el, 'list-create-title', 'Other draft')
      const reads = fetchCalls().length
      create.resolve(jsonResponse(200, { id: 'fresh-task', version: 1, listed: true }))
      await flush()
      expect(fetchCalls()).toHaveLength(reads)
      expect(writeBodies()).toEqual([createWrite])
      expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
      expect(shown(el, 'list-create-message')).toBeNull()
      if (change === 'page exit') must(el, 'other-page')
      else expect(titleInput(el).value).toBe('Other draft')
    })

    it('discards a late quiet rename read before applying the old role and reloads every board resource for the new reader', async () => {
      const el = await mountAt('/task-lists/tl_1')
      const late = deferred<Response>()
      const newList = deferred<Response>()
      h_.listReply.mockReturnValueOnce(late.promise).mockReturnValueOnce(newList.promise)
      await rename(el, 'Renamed by A')
      expect(listReads()).toBe(2)
      const callsBeforeSwitch = fetchCalls().length
      items.tl_1 = [item('new-task', 'Visible to B')]
      signIn('other')
      late.resolve(jsonResponse(200, listBody('tl_1', { name: 'Late A name', myRole: 'read' })))
      await flush()
      expect(el.textContent).not.toContain('Late A name')
      expect(shown(el, 'tasks-list-detail-role')).toBeNull()
      expect(fetchCalls().slice(callsBeforeSwitch).map(([path]) => path.split('?')[0]).sort()).toEqual([
        '/api/task-lists/tl_1', '/api/task-lists/tl_1/group-items', '/api/task-lists/tl_1/groups', '/api/task-lists/tl_1/items',
      ])
      newList.resolve(jsonResponse(200, listBody('tl_1', { name: 'B list', myRole: 'edit' })))
      await flush()
      expect(text(el, 'tasks-list-detail-title')).toBe('B list')
      expect(must(el, 'tasks-list-detail-role').getAttribute('data-role')).toBe('edit')
      expect(itemRows(el)).toEqual([['new-task', 'Visible to B']])
      expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
      expect(shown(el, 'list-create-message')).toBeNull()
      expect(titleInput(el).readOnly).toBe(false)
    })

    it('keeps the new creator’s add retry and banner when a late read-only refresh returns for the old account', async () => {
      const el = await mountAt('/task-lists/tl_1')
      const late = deferred<Response>()
      h_.listReply.mockReturnValueOnce(late.promise)
      await click(el, 'tasks-groups-refresh')
      expect(listReads()).toBe(2)
      lists.tl_1 = listBody('tl_1', { name: 'B list', myRole: 'edit' })
      signIn('other')
      notifyAuthPrincipalChange()
      await flush()
      expect(listReads()).toBe(3)
      h_.addItemReply.mockResolvedValueOnce(jsonResponse(403, {}))
      await start(el)
      expectRetryOffer(el)
      expect(text(el, 'tasks-list-detail-banner')).toBe('您没有权限修改此清单')
      late.resolve(jsonResponse(200, listBody('tl_1', { name: 'Late A name', myRole: 'read' })))
      await flush()
      expect(text(el, 'tasks-list-detail-title')).toBe('B list')
      expect(must(el, 'tasks-list-detail-role').getAttribute('data-role')).toBe('edit')
      expect(text(el, 'tasks-list-detail-banner')).toBe('您没有权限修改此清单')
      expectRetryOffer(el)
      expect(writeBodies()).toEqual([createWrite, addWrite])
    })

    it('clears the previous account’s missing organization after a switch to a ready list reader', async () => {
      h_.itemsReply.mockResolvedValueOnce(jsonResponse(200, { items: [], degraded: true, reason: 'org_missing' }))
      const el = await mountAt('/task-lists/tl_1')
      must(el, 'tasks-view-org-missing')
      lists.tl_1 = listBody('tl_1', { name: 'B list', myRole: 'read' })
      signIn('other')
      notifyAuthPrincipalChange()
      await flush()
      expect(shown(el, 'tasks-view-org-missing')).toBeNull()
      expect(text(el, 'tasks-list-detail-title')).toBe('B list')
      expect(must(el, 'tasks-list-detail-role').getAttribute('data-role')).toBe('read')
    })

    it('drops an in-flight creation after switching away and back before the answer', async () => {
      const create = deferred<Response>()
      h_.createReply.mockReturnValueOnce(create.promise)
      const el = await mountAt('/task-lists/tl_1')
      await start(el)
      signIn('other')
      notifyAuthPrincipalChange()
      await flush()
      signIn('viewer')
      notifyAuthPrincipalChange()
      await flush()
      create.resolve(jsonResponse(200, { id: 'fresh-task', version: 1 }))
      await flush()
      expect(writeBodies()).toEqual([createWrite])
      expect(titleInput(el).value).toBe('')
      expect(shown(el, 'list-create-message')).toBeNull()
    })

    it('C3 drops the previous account’s uncertain create key', async () => {
      h_.createReply.mockRejectedValueOnce(new TypeError('Failed to fetch'))
      const el = await mountAt('/task-lists/tl_1')
      await start(el)
      const firstKey = JSON.parse(requests('POST', '/api/tasks')[0][1]?.body ?? '{}').createKey
      signIn('other')
      notifyAuthPrincipalChange()
      await flush()
      await start(el)
      const creates = requests('POST', '/api/tasks')
      expect(creates).toHaveLength(2)
      expect(JSON.parse(creates[1][1]?.body ?? '{}').createKey).not.toBe(firstKey)
    })

    it('a silent account change before retry clears the previous title and sends nothing', async () => {
      h_.addItemReply.mockImplementationOnce(NOT_FOUND)
      const el = await mountAt('/task-lists/tl_1')
      await start(el)
      expect(text(el, 'list-create-submit')).toBe('重试加入')
      signIn('other')
      await click(el, 'list-create-submit')
      expect(writeBodies()).toEqual([createWrite, addWrite])
      expect(titleInput(el).value).toBe('')
      expect(shown(el, 'list-create-message')).toBeNull()
      expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
    })

    it('a rename that finishes after an account switch keeps the new reader’s title and notifies once', async () => {
      const pending = deferred<Response>()
      h_.renameReply.mockImplementation(() => pending.promise)
      const bus = watchBus()
      const el = await mountAt('/task-lists/tl_1')
      await rename(el, 'Renamed by A')
      const reads = listReads()
      lists.tl_1 = listBody('tl_1', { name: 'B list', myRole: 'read' })
      signIn('other')
      notifyAuthPrincipalChange()
      pending.resolve(jsonResponse(200, listBody('tl_1', { name: 'Renamed by A' })))
      await flush()
      expect(text(el, 'tasks-list-detail-title')).toBe('B list')
      expect(must(el, 'tasks-list-detail-role').getAttribute('data-role')).toBe('read')
      expect(shown(el, 'tasks-list-detail-rename-form')).toBeNull()
      expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
      expect(listReads()).toBe(reads + 1)
      expect(bus).toHaveBeenCalledTimes(1)
    })

    it('an archive that finishes after an account switch does not mark the new reader and notifies once', async () => {
      const pending = deferred<Response>()
      h_.archiveReply.mockImplementation(() => pending.promise)
      const bus = watchBus()
      const el = await mountAt('/task-lists/tl_1')
      await click(el, 'tasks-list-detail-archive')
      const reads = listReads()
      lists.tl_1 = listBody('tl_1', { name: 'B list', myRole: 'read' })
      signIn('other')
      notifyAuthPrincipalChange()
      pending.resolve(jsonResponse(200, { ...lists.tl_1, archivedAt: '2031-02-01T00:00:00.000Z' }))
      await flush()
      expect(shown(el, 'tasks-list-detail-archived')).toBeNull()
      expect(text(el, 'tasks-list-detail-title')).toBe('B list')
      expect(must(el, 'tasks-list-detail-role').getAttribute('data-role')).toBe('read')
      expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
      expect(listReads()).toBe(reads + 1)
      expect(bus).toHaveBeenCalledTimes(1)
    })
    it.each(['rename', 'archive'] as const)('a failed stale %s neither notifies nor changes the new reader', async (operation) => {
      const pending = deferred<Response>()
      if (operation === 'rename') h_.renameReply.mockImplementation(() => pending.promise)
      else h_.archiveReply.mockImplementation(() => pending.promise)
      const bus = watchBus()
      const el = await mountAt('/task-lists/tl_1')
      if (operation === 'rename') await rename(el, 'Renamed by A')
      else await click(el, 'tasks-list-detail-archive')
      lists.tl_1 = listBody('tl_1', { name: 'B list', myRole: 'read' })
      signIn('other')
      notifyAuthPrincipalChange()
      await flush()
      pending.resolve(jsonResponse(503, {}))
      await flush()
      expect(text(el, 'tasks-list-detail-title')).toBe('B list')
      expect(must(el, 'tasks-list-detail-role').getAttribute('data-role')).toBe('read')
      expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
      expect(shown(el, 'tasks-list-detail-archived')).toBeNull()
      expect(bus).not.toHaveBeenCalled()
    })
  })
})

describe('list page — task link origin', () => {
  beforeEach(() => { h_.rememberTaskListOrigin.mockClear() })

  it.each([
    ['tl_1', 't1', '/tasks/t1'],
    ['tl_2', 't+2', '/tasks/t%2B2'],
  ])('a plain left click records the unchanged task href and list id on %s', async (listId, taskId, href) => {
    items[listId] = [item(taskId, 'Task')]
    const el = await mountAt(`/task-lists/${listId}`)
    expect(must(el, 'tasks-list-detail-item-link').getAttribute('href')).toBe(href)
    await click(el, 'tasks-list-detail-item-link')
    expect(h_.rememberTaskListOrigin).toHaveBeenCalledTimes(1)
    expect(h_.rememberTaskListOrigin).toHaveBeenCalledWith(href, listId, 'list', '', 'all', false, null)
    await vi.waitFor(() => expect(router!.currentRoute.value.fullPath).toBe(href))
  })

  it.each([
    ['ctrl', { ctrlKey: true }],
    ['meta', { metaKey: true }],
    ['shift', { shiftKey: true }],
    ['alt', { altKey: true }],
    ['middle button', { button: 1 }],
  ] as const)('a click with %s records no list origin', async (_label, init) => {
    const el = await mountAt('/task-lists/tl_1')
    const link = must(el, 'tasks-list-detail-item-link')
    link.addEventListener('click', event => event.preventDefault(), { once: true })
    link.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, ...init }))
    expect(h_.rememberTaskListOrigin).not.toHaveBeenCalled()
  })

  it('an already prevented click records no list origin', async () => {
    const el = await mountAt('/task-lists/tl_1')
    const event = new MouseEvent('click', { bubbles: true, cancelable: true })
    event.preventDefault()
    must(el, 'tasks-list-detail-item-link').dispatchEvent(event)
    expect(h_.rememberTaskListOrigin).not.toHaveBeenCalled()
  })
})

const at = (local: string) => ({ due_at: new Date(local).toISOString(), due_date: local.slice(0, 10), due_time: local.slice(11, 16) })

it('orders timed and all-day tasks by when they are due here, with undated ones last in their given order', () => {
  const rows = [
    { id: 'none1', due_at: null, due_date: null, due_time: null },
    { id: 'next', ...at('2031-03-15T00:00') },
    { id: 'allday', due_at: null, due_date: '2031-03-14', due_time: null },
    { id: 'evening', ...at('2031-03-14T20:00') },
    { id: 'none2', due_at: null, due_date: null, due_time: null },
    { id: 'morning', ...at('2031-03-14T09:00') },
    { id: 'morning2', ...at('2031-03-14T09:00') },
  ]
  const before = rows.map((row) => row.id)
  expect(sortTasksByDue(rows).map((row) => row.id)).toEqual(['morning', 'morning2', 'evening', 'allday', 'next', 'none1', 'none2'])
  expect(rows.map((row) => row.id)).toEqual(before)
})

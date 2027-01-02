import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App as VueApp } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'

/**
 * M4 FE-4 — the `/tasks/:id` editor (TaskDetailEditor.vue) and lists section (TaskDetailLists.vue),
 * both stateless children of TasksView, whose state and writes live in TasksView
 * (docs/development/task-m4-frontend-design-20261007.md §4.3, §7.2, §7.3, §10.1).
 *
 * Backend: `PATCH /api/tasks/:id` and the detail's S4 fields (PR-3a S4), the detail's `listIds`
 * and the list-item routes (S7), and the detail's `canManageMembers` are built on the PR-3a
 * branch, not on main. A detail body without `listIds` or `canManageMembers` (an older backend) is
 * covered too, and so is main's M3 body, which carries `version` but none of the S4 keys. FE-8 adds
 * the member-control cells (`canManageMembers`) and the 422 `INACTIVE_ORG_MEMBER` cells of the
 * assignee, follower and create forms at the end. Package 1b's account-switch cells sign in with a
 * JWT-shaped token in `localStorage` and switch it, silently or with the storage event / session
 * switch this tab would get; `authHeaders` is stubbed to carry no org header, so the identity those
 * cells compare is the token's subject and, in the org-switch cell, its org claim.
 *
 * Mock face: `apiFetch` plays the backend by path, so the REAL tasksApi client builds every request
 * and parses every answer — request bodies are asserted as the client serialized them. Also mocked:
 * `loadTasksContext`, `notifyTasksChanged`, `useAuth`, `useLocale` (ZH), and
 * `resolveViewerTimeZone`, which answers a fixed zone that is neither UTC nor the zone of the
 * machine running the cells. The router (both `/tasks` and `/tasks/:id` on the one TasksView, so
 * the instance is reused across route changes) and the components are real.
 */

const DEFAULT_REMINDER_HINT = '与默认时间一致的提醒会随截止日期调整。给原本没有截止日期和提醒的任务添加截止日期时，可能会按创建人的设置添加提醒。'

const h_ = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  loadTasksContext: vi.fn(),
  notifyTasksChanged: vi.fn(),
  resolveViewerTimeZone: vi.fn(),
  getCurrentUserId: vi.fn(),
  /** `GET /api/tasks/:id` (the decoded id) -> the response, or a promise of it. */
  detailReply: vi.fn(),
  peopleReply: vi.fn(),
  peopleResolveReply: vi.fn(),
  peopleSearchReply: vi.fn(),
  /** `GET /api/tasks/:id/comments?…` (decoded id, query) -> the response; an empty thread by default. */
  commentsReply: vi.fn(),
  /** `GET /api/task-lists?…` (the query) -> the response, or a promise of it. */
  myListsReply: vi.fn(),
  /** `PATCH /api/tasks/:id` (id, serialized body) -> the response, or a promise of it. */
  patchReply: vi.fn(),
  nudgeReply: vi.fn(),
  /** `POST /api/task-lists/:id/items` (list id, serialized body) -> the response. */
  addItemReply: vi.fn(),
  /** `DELETE /api/task-lists/:id/items/:taskId` (list id, task id) -> the response. */
  removeItemReply: vi.fn(),
  /** `POST /api/tasks/:id/assignees` (id, serialized body) -> the response. */
  assigneeReply: vi.fn(),
  /** `POST /api/tasks/:id/complete` (id) -> the response. */
  completeReply: vi.fn(),
  /** FE-8: `POST /api/tasks/:id/followers` (id, serialized body) -> the response. */
  followerReply: vi.fn(),
  /** FE-8: `POST /api/tasks` (serialized body) -> the response. */
  createReply: vi.fn(),
  /** Package 2 (S-G2): the locale the next mount reads (`useLocale().isZh`); ZH unless a cell says. */
  zh: true,
}))

vi.mock('../src/utils/api', () => ({
  apiFetch: h_.apiFetch,
  authHeaders: () => ({}),
}))

vi.mock('../src/tasks/tasksContext', () => ({
  loadTasksContext: h_.loadTasksContext,
}))

vi.mock('../src/tasks/tasksBadgeBus', () => ({
  notifyTasksChanged: h_.notifyTasksChanged,
  onTasksChanged: () => () => undefined,
}))

vi.mock('../src/tasks/tasksApi', async () => {
  const actual = await vi.importActual<typeof import('../src/tasks/tasksApi')>('../src/tasks/tasksApi')
  return { ...actual, resolveViewerTimeZone: h_.resolveViewerTimeZone }
})

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ getCurrentUserId: h_.getCurrentUserId }),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref(h_.zh ? 'zh-CN' : 'en'),
    isZh: ref(h_.zh),
    setLocale: vi.fn(),
  }),
}))

import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'
import { notifyListsChanged } from '../src/tasks/tasksListsBus'
import TasksView from '../src/views/tasks/TasksView.vue'
import TaskDetailEditor from '../src/views/tasks/TaskDetailEditor.vue'
import { initDraft, type TaskDraft } from '../src/tasks/tasksDraft'
import type { TaskDetail } from '../src/tasks/tasksApi'
import { formatViewerInstant } from '../src/tasks/tasksDateDisplay'
import { isPlainSourceSegment, taskSourceRecordPath, taskTextParts } from '../src/tasks/taskSourceLink'
import type { TaskDetailSource } from '../src/tasks/tasksApi'
import { TASKS_ZH } from '../src/tasks/labels'

// ---------------------------------------------------------------------------------------------
// Fixtures and the fake backend
// ---------------------------------------------------------------------------------------------

/** The browser zone every cell sees unless it says otherwise. */
const BROWSER_ZONE = 'Pacific/Chatham'

/** A detail body in the server's shape: a timed due date whose time carries seconds, a `null`
 *  description, a canonical zone, a reminder, `version`, the abilities and `listIds`. */
function detailBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 't1',
    title: 'Plan',
    status: 'open',
    completionMode: 'all',
    createdBy: 'u1',
    dueAt: '2031-03-15T02:00:00.000Z',
    dueDate: '2031-03-15',
    dueTime: '10:00:00',
    timeZone: 'Asia/Shanghai',
    assignees: [{ userId: 'u1', completedAt: null }],
    canComplete: true,
    canReopen: true,
    parentId: null,
    depth: 0,
    children: [],
    canEdit: true,
    canDelete: true,
    canComment: true,
    version: 3,
    description: null,
    startDate: null,
    startTime: null,
    remindAt: '2031-03-15T01:30:00.000Z',
    listIds: ['tl_a'],
    ...over,
  }
}

/** No dates, no zone, no reminder. */
const BARE = Object.freeze({ dueAt: null, dueDate: null, dueTime: null, timeZone: null, remindAt: null })

/** The body main's M3 backend answers (`getTask` on main, #6229), key for key: `version` is there;
 *  none of the S4 keys, no `listIds`, no `canManageMembers`; a second assignee so the member
 *  controls have a row to act on. */
function mainM3Body(): Record<string, unknown> {
  return {
    id: 't1',
    title: 'Plan',
    status: 'open',
    completionMode: 'all',
    createdBy: 'u1',
    dueAt: '2031-03-15T02:00:00.000Z',
    dueDate: '2031-03-15',
    dueTime: '10:00:00',
    timeZone: 'Asia/Shanghai',
    assignees: [{ userId: 'u1', completedAt: null }, { userId: 'u2', completedAt: null }],
    canComplete: true,
    canReopen: true,
    followers: [],
    canEdit: true,
    canDelete: true,
    canComment: true,
    canLeave: false,
    version: 3,
    parentId: null,
    depth: 0,
    children: [],
  }
}

function taskList(id: string, name: string, myRole: 'read' | 'edit' | 'owner'): Record<string, unknown> {
  return {
    id,
    name,
    createdBy: 'u1',
    ownerId: 'u1',
    archivedAt: null,
    createdAt: '2031-01-01T00:00:00.000Z',
    updatedAt: '2031-01-01T00:00:00.000Z',
    myRole,
  }
}

/** The viewer's lists: an owner list holding the task, an edit list and a read list that do not. */
const MY_LISTS = [taskList('tl_a', 'Alpha', 'owner'), taskList('tl_b', 'Beta', 'edit'), taskList('tl_c', 'Gamma', 'read')]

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

type FetchInit = { method?: string; body?: string } | undefined

/** Requests the fake backend has no route for. Checked empty after every cell. */
let unexpected: string[] = []

async function fakeFetch(path: string, init?: FetchInit): Promise<Response> {
  const method = init?.method ?? 'GET'
  const [pathname, query = ''] = path.split('?')
  let match: RegExpExecArray | null
  if (method === 'GET' && pathname === '/api/tasks') return jsonResponse(200, { items: [], total: 0 })
  // Keep member lookups separate from the people picker's searches.
  // Answered before the task-id pattern below, which `/api/tasks/people` would otherwise match.
  if (method === 'GET' && pathname === '/api/tasks/people') {
    return new URLSearchParams(query).has('ids') ? h_.peopleResolveReply(query) : h_.peopleSearchReply(query)
  }
  if ((match = /^\/api\/tasks\/([^/]+)$/.exec(pathname))) {
    const id = decodeURIComponent(match[1])
    if (method === 'GET') return h_.detailReply(id)
    if (method === 'PATCH') return h_.patchReply(id, init?.body)
  }
  if (method === 'GET' && (match = /^\/api\/tasks\/([^/]+)\/comments$/.exec(pathname))) return h_.commentsReply(decodeURIComponent(match[1]), query)
  // Package 1b: the names on the task (`h_.peopleReply`; none by default).
  if (method === 'GET' && (match = /^\/api\/tasks\/([^/]+)\/people$/.exec(pathname))) return h_.peopleReply(decodeURIComponent(match[1]))
  if (method === 'GET' && pathname === '/api/task-lists') return h_.myListsReply(query)
  if (method === 'POST' && (match = /^\/api\/task-lists\/([^/]+)\/items$/.exec(pathname))) {
    return h_.addItemReply(decodeURIComponent(match[1]), init?.body)
  }
  if (method === 'DELETE' && (match = /^\/api\/task-lists\/([^/]+)\/items\/([^/]+)$/.exec(pathname))) {
    return h_.removeItemReply(decodeURIComponent(match[1]), decodeURIComponent(match[2]))
  }
  if (method === 'POST' && (match = /^\/api\/tasks\/([^/]+)\/assignees$/.exec(pathname))) {
    return h_.assigneeReply(decodeURIComponent(match[1]), init?.body)
  }
  if (method === 'POST' && (match = /^\/api\/tasks\/([^/]+)\/complete$/.exec(pathname))) {
    return h_.completeReply(decodeURIComponent(match[1]))
  }
  if (method === 'POST' && pathname === '/api/tasks/t1/nudge') return h_.nudgeReply()
  if (method === 'POST' && (match = /^\/api\/tasks\/([^/]+)\/followers$/.exec(pathname))) {
    return h_.followerReply(decodeURIComponent(match[1]), init?.body)
  }
  if (method === 'POST' && pathname === '/api/tasks') return h_.createReply(init?.body)
  unexpected.push(`${method} ${path}`)
  return jsonResponse(599, {})
}

function fetchCalls(): Array<[string, FetchInit]> {
  return h_.apiFetch.mock.calls as Array<[string, FetchInit]>
}

function requests(method: string, path: string): Array<[string, FetchInit]> {
  return fetchCalls().filter(([p, init]) => p === path && (init?.method ?? 'GET') === method)
}

/** The bodies of every `PATCH /api/tasks/:id`, exactly as the client serialized them. */
function patchBodies(id = 't1'): string[] {
  return requests('PATCH', `/api/tasks/${id}`).map(([, init]) => init?.body as string)
}

function detailReads(id = 't1'): number {
  return requests('GET', `/api/tasks/${id}`).length
}

/** `datetime-local` value of an instant in the local time of the machine running the cell. */
function localInput(iso: string): string {
  const date = new Date(iso)
  const pad = (value: number, width = 2) => String(value).padStart(width, '0')
  return `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function localParts(iso: string): { date: string; time: string } {
  const [date = '', time = ''] = localInput(iso).split('T')
  return { date, time }
}

/** The reminder's two real inputs: the date keeps `remind-at-input`, the clock has its own id. */
function expectReminder(el: HTMLElement, iso: string): void {
  const parts = localParts(iso)
  const date = control(el, 'remind-at-input')
  const time = control(el, 'remind-at-time')
  expect(date.id).toBe('tasks-detail-editor-remind-at-input')
  expect(date.value).toBe(parts.date)
  expect(time.id).toBe('tasks-detail-editor-remind-at-time')
  expect(time.value).toBe(parts.time)
}

async function setReminder(el: HTMLElement, dateTime: string): Promise<void> {
  const [date = '', time = ''] = dateTime.split('T')
  await changeTo(el, 'remind-at-input', date)
  await changeTo(el, 'remind-at-time', time)
}

// ---------------------------------------------------------------------------------------------
// Mount helpers
// ---------------------------------------------------------------------------------------------

let app: VueApp<Element> | null = null
let container: HTMLDivElement | null = null
let router: Router | null = null

async function flush(cycles = 12): Promise<void> {
  for (let i = 0; i < cycles; i += 1) {
    await Promise.resolve()
    await nextTick()
  }
}

const MultitableStub = { name: 'MultitableStub', render: () => h('div') }

async function mountAt(path: string, base?: string): Promise<HTMLElement> {
  router = createRouter({
    history: createMemoryHistory(base),
    routes: [
      { path: '/tasks', component: TasksView },
      { path: '/tasks/:id', component: TasksView },
      { path: '/approvals/:id', component: { render: () => h('div') } },
      { path: '/multitable/:sheetId/:viewId', component: MultitableStub },
    ],
  })
  const RootShell = defineComponent({ name: 'RootShell', render: () => h(RouterView) })
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp(RootShell)
  app.use(router)
  // With no Devtools listener in jsdom, Vue Router queues the plugin and retains the app.
  const owner = app
  app.onUnmount(() => {
    const plugins: unknown = Reflect.get(window, '__VUE_DEVTOOLS_PLUGINS__')
    if (!Array.isArray(plugins)) return
    const index = plugins.findIndex(entry =>
      entry?.pluginDescriptor?.app === owner && entry.pluginDescriptor.packageName === 'vue-router',
    )
    if (index >= 0) plugins.splice(index, 1)
  })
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

async function discardAndGo(el: HTMLElement, path: string): Promise<void> {
  const leave = go(path)
  await flush(30)
  await click(el, 'tasks-description-discard')
  await leave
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

/** An editor control by its testid suffix. */
function control(el: HTMLElement, name: string): HTMLInputElement {
  return must(el, `tasks-detail-editor-${name}`) as HTMLInputElement
}

async function typeInto(el: HTMLElement, name: string, value: string): Promise<void> {
  const input = control(el, name)
  input.value = value
  input.dispatchEvent(new Event('input'))
  await flush()
}

async function changeTo(el: HTMLElement, name: string, value: string): Promise<void> {
  const input = control(el, name)
  input.value = value
  input.dispatchEvent(new Event('change'))
  await flush()
}

async function click(el: HTMLElement, testid: string): Promise<void> {
  ;(must(el, testid) as HTMLButtonElement).click()
  await flush()
}

async function save(el: HTMLElement): Promise<void> {
  await click(el, 'tasks-detail-editor-submit')
}

/** Every inline error node of the editor, so a cell can assert there is exactly one. */
function editorErrors(el: HTMLElement): HTMLElement[] {
  return Array.from(el.querySelectorAll('[data-testid^="tasks-detail-editor-"][data-testid$="error"]'))
}

function disabled(el: HTMLElement, testid: string): boolean {
  return (must(el, testid) as HTMLButtonElement).disabled
}

beforeEach(() => {
  unexpected = []
  h_.zh = true
  h_.apiFetch.mockReset().mockImplementation(fakeFetch)
  h_.loadTasksContext.mockReset().mockResolvedValue({ state: 'ready', orgId: 'org1' })
  h_.notifyTasksChanged.mockReset()
  h_.resolveViewerTimeZone.mockReset().mockReturnValue(BROWSER_ZONE)
  h_.getCurrentUserId.mockReset().mockResolvedValue('u1')
  h_.detailReply.mockReset().mockImplementation((id: string) => jsonResponse(200, detailBody({ id, title: id === 't1' ? 'Plan' : `Title-${id}` })))
  h_.peopleReply.mockReset().mockImplementation(() => jsonResponse(200, { people: {} }))
  h_.peopleResolveReply.mockReset().mockImplementation(() => jsonResponse(200, { items: [], truncated: false }))
  h_.peopleSearchReply.mockReset().mockImplementation(() => jsonResponse(200, { items: [], hasMore: false, requiresQuery: true, limit: 20, minQueryLength: 1 }))
  h_.commentsReply.mockReset().mockImplementation(() => jsonResponse(200, { items: [], total: 0 }))
  h_.myListsReply.mockReset().mockImplementation((query: string) => {
    const offset = Number(new URLSearchParams(query).get('offset'))
    return jsonResponse(200, { items: offset === 0 ? MY_LISTS : [], total: MY_LISTS.length })
  })
  h_.patchReply.mockReset().mockImplementation((id: string) => jsonResponse(200, { id, version: 4 }))
  h_.addItemReply.mockReset().mockImplementation((listId: string) => jsonResponse(200, { listId, taskId: 't1' }))
  h_.removeItemReply.mockReset().mockImplementation((listId: string, taskId: string) => jsonResponse(200, { listId, taskId }))
  h_.assigneeReply.mockReset().mockImplementation((id: string) =>
    jsonResponse(200, { id, status: 'open', completionMode: 'all', assignees: [{ userId: 'u1', completedAt: null }, { userId: 'u2', completedAt: null }] }),
  )
  h_.completeReply.mockReset().mockImplementation(() => jsonResponse(200, { done: true }))
  h_.followerReply.mockReset().mockImplementation((id: string) => jsonResponse(200, { id, followers: ['u5', 'u9'] }))
  h_.createReply.mockReset().mockImplementation(() => jsonResponse(200, { id: 't9', version: 1 }))
})

afterEach(() => {
  app?.unmount()
  container?.remove()
  app = null
  container = null
  router = null
  expect(unexpected, 'requests the fake backend has no route for').toEqual([])
})

describe('Create from task', () => {
  const title = (el: HTMLElement) => must(el, 'tasks-create-title') as HTMLInputElement
  const mode = (el: HTMLElement) => must(el, 'tasks-create-completion-mode') as HTMLSelectElement
  const bodies = () => requests('POST', '/api/tasks').map(([, init]) => JSON.parse(init!.body!) as Record<string, unknown>)

  async function start(el: HTMLElement): Promise<void> {
    must(el, 'tasks-detail-create-from').click()
    await flush(30)
  }

  function checkEnter(button: HTMLElement): void {
    for (const repeat of [false, true]) {
      const event = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })
      button.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(repeat)
    }
  }

  function expectSelected(el: HTMLElement, value: string): void {
    const input = title(el)
    expect(input.value).toBe(value)
    expect(document.activeElement).toBe(input)
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, value.length])
  }

  it('opens once for a read-only completed task and submits only the two fields on request', async () => {
    const name = '每周复盘 #3 & 4'
    h_.getCurrentUserId.mockResolvedValue(null)
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({
      title: name, completionMode: 'any', status: 'done', canEdit: false, canDelete: false,
      canComplete: false, canReopen: false, canManageMembers: false, canComment: false,
      followers: ['u2'], description: 'Private', startDate: '2031-03-14', parentId: 'p1', depth: 1,
      children: [{ id: 'c1', title: 'Part', status: 'done', completionMode: 'all', depth: 2 }],
      source: { kind: 'multitable_record', sheetId: 's', recordId: 'r', viewId: 'v', baseId: null },
    })))
    const el = await mountAt('/tasks/t1')
    const button = must(el, 'tasks-detail-create-from')
    expect(button.textContent).toBe('以此新建')
    expect(button.getAttribute('type')).toBe('button')
    checkEnter(button)
    const push = vi.spyOn(router!, 'push')
    button.dispatchEvent(new MouseEvent('click', { detail: 2 }))
    expect(push).not.toHaveBeenCalled()
    button.click()
    button.click()
    await flush(30)
    expect(push).toHaveBeenCalledTimes(1)
    push.mockRestore()
    expect(router!.currentRoute.value.fullPath).toBe('/tasks')
    expect(shown(el, 'tasks-create-replace')).toBeNull()
    expectSelected(el, name)
    checkEnter(title(el))
    expect(mode(el).value).toBe('any')
    expect((must(el, 'tasks-create-assign-self') as HTMLInputElement).checked).toBe(true)
    expect(bodies()).toEqual([])
    await click(el, 'tasks-create-submit')
    expect(bodies()).toEqual([{ title: name, completionMode: 'any', createKey: expect.stringMatching(/^[0-9a-f-]{36}$/) }])
  })

  it('waits for the leave guard and uses the saved title only after discard', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Unsaved')
    const button = must(el, 'tasks-detail-create-from')
    button.focus()
    await start(el)
    expect(document.activeElement).toBe(must(el, 'tasks-description-continue'))
    await click(el, 'tasks-description-continue')
    await flush(30)
    expect(document.activeElement).toBe(button)
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    expect(control(el, 'title').value).toBe('Unsaved')
    await start(el)
    await click(el, 'tasks-description-discard')
    await flush(30)
    expectSelected(el, 'Plan')
    expect(shown(el, 'tasks-create-replace')).toBeNull()
    expect(patchBodies()).toEqual([])
    expect(bodies()).toEqual([])
  })

  it('waits for a save in flight, so it offers the saved title', async () => {
    const save = deferred<Response>()
    h_.patchReply.mockReturnValueOnce(save.promise)
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Renamed')
    await click(el, 'tasks-detail-editor-submit')
    const disabled = () => (must(el, 'tasks-detail-create-from') as HTMLButtonElement).disabled
    expect(disabled()).toBe(true)
    h_.detailReply.mockImplementation((id: string) => jsonResponse(200, detailBody({ id, title: 'Renamed' })))
    save.resolve(jsonResponse(200, { id: 't1', version: 4 }))
    await flush(30)
    expect(disabled()).toBe(false)
    await start(el)
    expectSelected(el, 'Renamed')
  })

  it('does not bring back the date that was being replaced when the draft is kept', async () => {
    const el = await mountAt('/tasks')
    const set = async (id: string, value: string) => {
      const input = must(el, id) as HTMLInputElement
      input.value = value
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      await flush()
    }
    await set('tasks-create-title', 'Draft')
    await set('tasks-create-due-date', '2031-03-04')
    await set('tasks-create-due-date', '2031-03-0')
    expect((must(el, 'tasks-create-submit') as HTMLButtonElement).disabled).toBe(true)
    await go('/tasks/t1')
    await start(el)
    await click(el, 'tasks-create-keep')
    expect((must(el, 'tasks-create-due-date') as HTMLInputElement).value).toBe('')
    await click(el, 'tasks-create-submit')
    expect(bodies()).toEqual([{ title: 'Draft', completionMode: 'all', createKey: expect.any(String) }])
  })

  it('shows and sends a title with a line break as one line', async () => {
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ title: '10\n20' })))
    const el = await mountAt('/tasks/t1')
    await start(el)
    expectSelected(el, '10 20')
    const second = new MouseEvent('click', { detail: 2, bubbles: true, cancelable: true })
    expect(must(el, 'tasks-create-submit').dispatchEvent(second)).toBe(false)
    expect(bodies()).toEqual([])
    await click(el, 'tasks-create-submit')
    expect(bodies().map((body) => body.title)).toEqual(['10 20'])
  })

  it('treats the mode retained after a successful create as an empty form', async () => {
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ completionMode: 'any' })))
    const el = await mountAt('/tasks/t1')
    await start(el)
    await click(el, 'tasks-create-submit')
    expect(title(el).value).toBe('')
    expect(mode(el).value).toBe('any')
    await go('/tasks/t2')
    await start(el)
    expect(shown(el, 'tasks-create-replace')).toBeNull()
    expectSelected(el, 'Title-t2')
    expect(mode(el).value).toBe('all')
  })

  it('forgets a cancelled request on an ordinary return to the list', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'description', 'Mine')
    await start(el)
    await click(el, 'tasks-description-continue')
    await discardAndGo(el, '/tasks')
    expect(title(el).value).toBe('')
    expect(shown(el, 'tasks-create-replace')).toBeNull()
  })

  it.each(['title', 'completion-mode', 'assign-self', 'due-date'])('protects a draft with only %s changed', async (field) => {
    const el = await mountAt('/tasks')
    const id = `tasks-create-${field}`
    const input = must(el, id) as HTMLInputElement
    if (field === 'assign-self') input.click()
    else {
      input.value = field === 'title' ? 'Mine' : field === 'due-date' ? '2031-03-04' : 'any'
      input.dispatchEvent(new Event(field === 'completion-mode' ? 'change' : 'input'))
    }
    const read = () => {
      const current = must(el, id) as HTMLInputElement
      return field === 'assign-self' ? current.checked : current.value
    }
    const original = read()
    await go('/tasks/t1')
    await start(el)
    const replace = must(el, 'tasks-create-replace')
    expect(document.activeElement).toBe(replace)
    expect(must(el, 'tasks-create-form').contains(replace)).toBe(true)
    expect(text(el, 'tasks-create-replace')).toBe('用「Plan」替换当前内容')
    expect(text(el, 'tasks-create-keep')).toBe('保留当前内容')
    checkEnter(replace)
    checkEnter(must(el, 'tasks-create-keep'))
    replace.dispatchEvent(new MouseEvent('click', { detail: 2 }))
    await flush()
    expect(read()).toBe(original)
    await click(el, 'tasks-create-keep')
    expect(read()).toBe(original)
    expect(document.activeElement).toBe(title(el))
    expect(shown(el, 'tasks-create-replace')).toBeNull()
    await go('/tasks/t1')
    await start(el)
    await click(el, 'tasks-create-replace')
    expectSelected(el, 'Plan')
    expect(mode(el).value).toBe('all')
    expect(shown(el, 'tasks-create-keep')).toBeNull()
    expect(bodies()).toEqual([])
    await click(el, 'tasks-create-submit')
    expect(bodies()).toEqual([{ title: 'Plan', completionMode: 'all', createKey: expect.any(String) }])
  })

  it('never replays a prefill or a pending choice on Back, Forward, re-entry or remount', async () => {
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ completionMode: 'any' })))
    const el = await mountAt('/tasks/t1')
    await start(el)
    expectSelected(el, 'Plan')
    router!.back()
    await flush(30)
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    router!.forward()
    await flush(30)
    expect(title(el).value).toBe('')
    expect(mode(el).value).toBe('all')
    await go('/tasks/t1')
    await start(el)
    title(el).value = 'My edits'
    title(el).dispatchEvent(new Event('input'))
    await go('/tasks/t1')
    await start(el)
    must(el, 'tasks-create-replace')
    await go('/tasks/t1')
    await go('/tasks')
    expect(shown(el, 'tasks-create-replace')).toBeNull()
    expect(title(el).value).toBe('My edits')
    app!.unmount()
    el.remove()
    const fresh = await mountAt('/tasks')
    expect(title(fresh).value).toBe('')
    expect(shown(fresh, 'tasks-create-replace')).toBeNull()
  })

  it('reuses a pending key by content and changes it for a different mode', async () => {
    h_.createReply.mockImplementation(() => jsonResponse(503, {}))
    const el = await mountAt('/tasks')
    title(el).value = 'Plan'
    title(el).dispatchEvent(new Event('input'))
    await flush()
    await click(el, 'tasks-create-submit')
    for (const completionMode of ['all', 'any']) {
      h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ completionMode })))
      await go('/tasks/t1')
      await start(el)
      await click(el, 'tasks-create-replace')
      expect(shown(el, 'tasks-create-error')).toBeNull()
      await click(el, 'tasks-create-submit')
    }
    const [first, same, changed] = bodies()
    expect(same).toEqual(first)
    expect(changed.completionMode).toBe('any')
    expect(changed.createKey).not.toBe(first.createKey)
  })

  it('keeps a replacement when an identical earlier request succeeds late', async () => {
    const pending = deferred<Response>()
    h_.createReply.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    await start(el)
    await click(el, 'tasks-create-submit')
    await go('/tasks/t1')
    await start(el)
    const replace = must(el, 'tasks-create-replace')
    replace.click()
    replace.click()
    await flush()
    pending.resolve(jsonResponse(200, { id: 't9', version: 1 }))
    await flush()
    expectSelected(el, 'Plan')
    expect(bodies()).toHaveLength(1)
  })

  it.each(['long', 'unstorable'])('keeps the %s title intact and shows the usual rejection', async (kind) => {
    const name = kind === 'long' ? 'a'.repeat(4096) : 'a\u0000b'
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ title: name })))
    h_.createReply.mockReturnValueOnce(jsonResponse(422, { error: { code: 'INVALID_TITLE' } }))
    const el = await mountAt('/tasks/t1')
    await start(el)
    expectSelected(el, name)
    await click(el, 'tasks-create-submit')
    expect(bodies()[0].title).toBe(name)
    expect(text(el, 'tasks-create-error')).toBe('标题为空或包含无法保存的字符')
  })

  it('wraps the English choices for an unbroken title on narrow screens', async () => {
    h_.zh = false
    const name = 'X'.repeat(400)
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ title: name })))
    const el = await mountAt('/tasks')
    await click(el, 'tasks-create-assign-self')
    await go('/tasks/t1')
    expect(text(el, 'tasks-detail-create-from')).toBe('Create from this task')
    await start(el)
    expect(text(el, 'tasks-create-keep')).toBe('Keep current draft')
    expect(text(el, 'tasks-create-replace')).toBe(`Replace current draft with "${name}"`)
    expect(must(el, 'tasks-create-replace').closest('.tasks-view__prefill')).toBeTruthy()
    const source = (await import('../src/views/tasks/TasksView.vue?raw')).default
    expect(source).toMatch(/\.tasks-view__prefill\s*\{[^}]*flex-wrap:\s*wrap;/)
    expect(source).toMatch(/\.tasks-view__prefill button\s*\{[^}]*max-width:\s*100%;[^}]*overflow-wrap:\s*anywhere;/)
  })
})

// ---------------------------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------------------------

describe('phone task editor', () => {
  const toggle = 'tasks-detail-editor-toggle'
  const panel = 'tasks-detail-editor'

  afterEach(() => { vi.unstubAllGlobals() })

  function viewport(width = 390) {
    const media = Object.assign(new EventTarget(), { matches: width <= 640 })
    const match = vi.fn(() => media)
    vi.stubGlobal('matchMedia', match)
    return async (next: number) => {
      expect(match).toHaveBeenCalledWith('(max-width: 640px)')
      media.matches = next <= 640
      media.dispatchEvent(Object.assign(new Event('change'), { matches: media.matches }))
      await flush()
    }
  }

  it.each([641, undefined])('keeps the wide controls in order at %s or without matchMedia', async (width) => {
    if (width) viewport(width)
    else vi.stubGlobal('matchMedia', undefined)
    const el = await mountAt('/tasks/t1')
    expect(shown(el, toggle)).toBeNull()
    const order = ['tasks-detail-complete-button', 'tasks-detail-editor-title', 'tasks-detail-editor-description',
      'tasks-detail-editor-due-date', 'tasks-detail-editor-submit', 'tasks-detail-comment-input']
    const visible = Array.from(el.querySelectorAll<HTMLElement>('button, input, textarea')).filter(node => !node.closest('[hidden], [inert]'))
    expect(visible.map(node => node.dataset.testid).filter(id => id && order.includes(id))).toEqual(order)
  })

  it('keeps the summary, completion and comment outside the folded form', async () => {
    viewport()
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ title: '检查设备', listIds: [] })))
    const el = await mountAt('/tasks/t1')
    const button = must(el, toggle)
    const editor = must(el, panel)
    expect(text(el, toggle)).toBe('编辑任务')
    expect(button.getAttribute('aria-controls')).toBe(editor.id)
    expect(button.getAttribute('aria-expanded')).toBe('false')
    expect(editor.hidden).toBe(true)
    expect(must(el, 'tasks-detail-editor-form').closest('[inert]')).toBe(editor)
    for (const id of ['title', 'due', 'assignees', 'complete-button', 'comment-input']) {
      expect(must(el, `tasks-detail-${id}`).closest('[hidden], [inert]')).toBeNull()
    }
    await click(el, toggle)
    expect(button.getAttribute('aria-expanded')).toBe('true')
    expect(editor.hidden || editor.hasAttribute('inert')).toBe(false)
  })

  it('completes a task and posts a comment without opening the editor', async () => {
    viewport(390)
    const task = detailBody({ title: '点检设备', listIds: [] })
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, task))
      .mockReturnValueOnce(jsonResponse(200, { ...task, status: 'done', version: 4 }))
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-complete-button')
    expect(requests('POST', '/api/tasks/t1/complete')).toHaveLength(1)
    expect(text(el, 'tasks-detail-status')).toBe(TASKS_ZH.statusDone)
    const post = { id: 'c1', taskId: 't1', authorId: 'u1', body: '已检查', deleted: false, createdAt: '2031-03-15T02:00:00Z' }
    h_.apiFetch.mockResolvedValueOnce(jsonResponse(200, post))
    h_.commentsReply.mockReturnValueOnce(jsonResponse(200, { items: [post], total: 1 }))
    typeComment(el, post.body)
    await click(el, 'tasks-detail-comment-submit')
    expect(requests('POST', '/api/tasks/t1/comments')).toHaveLength(1)
    expect(text(el, 'tasks-detail-comment-body')).toBe(post.body)
    expect(must(el, panel).hidden).toBe(true)
    expect(patchBodies()).toEqual([])
  })

  it('puts the comment input before secondary sections and older comments on phones', async () => {
    const source = (await import('../src/views/tasks/TasksView.vue?raw')).default
    const phone = source.split('@media (max-width: 640px)')[1]
    expect(phone).toMatch(/\.tasks-view--detail-compact \.tasks-view__detail\s*\{[^}]*gap: 4px;/)
    expect(phone).toMatch(/\.tasks-view--detail-compact :is\(\.tasks-detail-lists, \.tasks-view__subtasks, \.tasks-view__followers,[^{]*\{[^}]*order: 1;/)
    expect(phone).toMatch(/\.tasks-view--detail-compact \.tasks-view__comments > ul\s*\{[^}]*order: 1;/)
  })

  it.each([390, 1280])('keeps the comment editable while long names arrive at %s px', async (width) => {
    viewport(width)
    const late = deferred<Response>()
    const name = '长名字'.repeat(30)
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ followers: ['u5'] })))
    h_.peopleReply.mockReturnValueOnce(late.promise)
    h_.commentsReply.mockReturnValueOnce(jsonResponse(200, {
      items: [{ id: 'c1', taskId: 't1', authorId: 'u1', body: '已检查', deleted: false, createdAt: '2031-03-15T02:00:00Z' }], total: 1,
    }))
    const el = await mountAt('/tasks/t1')
    const edit = must(el, 'tasks-detail-comment-edit')
    expect(text(el, 'tasks-detail-comment-body')).toBe('已检查')
    expect(text(el, 'tasks-detail-comment-author')).toBe('u1')
    const names = () => Array.from(el.querySelectorAll<HTMLElement>(':is(.tasks-view__detail-creator, .tasks-view__person) > .tasks-view__person-name'), node => node.title)
    expect(names()).toEqual(['u1', 'u1', 'u5', 'u1'])
    late.resolve(jsonResponse(200, { people: {
      u1: { name, status: 'inactive' }, u5: { name: '关注人' + name, status: 'active' },
    } }))
    await flush()
    expect(names()).toEqual([name, name, '关注人' + name, name])
    expect(must(el, 'tasks-detail-comment-author-inactive').parentElement).toBe(must(el, 'tasks-detail-comment-author').parentElement)
    expect(must(el, 'tasks-detail-comment-edit')).toBe(edit)
    edit.click()
    await flush()
    expect((must(el, 'tasks-detail-comment-edit-input') as HTMLTextAreaElement).value).toBe('已检查')
  })

  it('reserves one line for names and marks before the action buttons at all widths', async () => {
    const css = (await import('../src/views/tasks/TasksView.vue?raw')).default.split('<style scoped>')[1].split('@media')[0]
    expect(css).toMatch(/\.tasks-view__detail-creator,\s*\.tasks-view__person\s*\{[^}]*display: inline-flex;[^}]*height: 1.5em;[^}]*white-space: nowrap;/)
    expect(css).toMatch(/\.tasks-view__person\s*\{[^}]*width: min\(16rem, 100%\);/)
    expect(css).toMatch(/\.tasks-view__person-name\s*\{[^}]*line-height: 1.5;[^}]*overflow: hidden;[^}]*text-overflow: ellipsis;/)
  })

  it('sizes detail controls and wraps long text on phones', async () => {
    const source = (await import('../src/views/tasks/TasksView.vue?raw')).default
    const phone = source.split('@media (max-width: 640px)')[1]
    expect(phone).toMatch(/\.tasks-view--detail-compact :deep\(:is\(button, select, input, textarea, a\)\)\s*\{[^}]*min-height: 32px;[^}]*max-width: 100%;/)
    expect(phone).toMatch(/\.tasks-view--detail-compact :deep\(a\)\s*\{[^}]*display: inline-flex;/)
    expect(phone).toMatch(/\.tasks-view--detail-compact\s*\{[^}]*overflow-wrap: anywhere;/)
    expect(phone).toMatch(/\.tasks-view__create-comment\s*\{[^}]*flex-wrap: wrap;/)
  })

  it('guards a folded draft and resets on a new task', async () => {
    viewport()
    const el = await mountAt('/tasks/t1')
    await click(el, toggle)
    await typeInto(el, 'title', 'Mine')
    await click(el, toggle)
    expect(document.activeElement).toBe(must(el, toggle))
    expect(text(el, toggle)).toContain('未保存')
    expect(unloadPrevented()).toBe(true)
    const leave = go('/tasks/t2')
    await flush(30)
    expect(text(el, 'tasks-description-leave')).toContain('任务有未保存的修改')
    await click(el, 'tasks-description-continue')
    await leave
    await click(el, toggle)
    expect(control(el, 'title').value).toBe('Mine')
    await discardAndGo(el, '/tasks/t2')
    expect(must(el, panel).hidden).toBe(true)
    expect(text(el, toggle)).toBe('编辑任务')
  })

  it('preserves focus and an unfinished date across 640px without requests', async () => {
    const resize = viewport(640)
    h_.zh = false
    const el = await mountAt('/tasks/t1')
    const reads = fetchCalls().length
    expect(text(el, toggle)).toBe('Edit task')
    await click(el, toggle)
    await changeTo(el, 'due-date', '2026-12')
    await click(el, toggle)
    expect(text(el, toggle)).toMatch(/unsaved/i)
    expect(unloadPrevented()).toBe(true)
    const leave = go('/tasks')
    await flush(30)
    expect(text(el, 'tasks-description-leave')).toContain('You have unsaved changes to this task.')
    await click(el, 'tasks-description-continue')
    await leave
    const title = control(el, 'title')
    await resize(641)
    expect(shown(el, toggle)).toBeNull()
    expect(document.activeElement).toBe(title)
    await resize(320)
    expect(document.activeElement).toBe(title)
    expect(title.closest('[hidden], [inert]')).toBeNull()
    expect(control(el, 'due-date').value).toBe('2026-12')
    expect(fetchCalls()).toHaveLength(reads)
  })

  it('guards a folded date after widening until the user discards it', async () => {
    const resize = viewport()
    const el = await mountAt('/tasks/t1')
    await click(el, toggle)
    await changeTo(el, 'due-date', '2026-12')
    await click(el, toggle)
    await resize(844)
    expect(unloadPrevented()).toBe(true)
    await click(el, 'tasks-detail-back-link')
    await flush()
    must(el, 'tasks-description-leave')
    await click(el, 'tasks-description-continue')
    expect(control(el, 'due-date').value).toBe('2026-12')
    await discardAndGo(el, '/tasks')
    expect(router!.currentRoute.value.path).toBe('/tasks')
    expect(unloadPrevented()).toBe(false)
  })

  it.each(['delete', 'leave', 'leave with access'])('discards the folded date on %s', async (action) => {
    viewport()
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ canLeave: true, followers: ['u1'] })))
    const el = await mountAt('/tasks/t1')
    await click(el, toggle)
    await changeTo(el, 'due-date', '2026-12')
    await click(el, toggle)
    if (action === 'delete') await click(el, 'tasks-detail-delete')
    await click(el, action === 'delete' ? 'tasks-detail-delete-confirm-yes' : 'tasks-detail-leave')
    must(el, 'tasks-description-leave')
    h_.apiFetch.mockResolvedValueOnce(jsonResponse(200, action === 'delete' ? { id: 't1', deleted: true } : { id: 't1', followers: [] }))
    if (action === 'leave') h_.detailReply.mockReturnValueOnce(jsonResponse(404, {}))
    await click(el, 'tasks-description-discard')
    await flush(30)
    if (action === 'leave with access') {
      expect(control(el, 'due-date').value).toBe('2026-12')
      expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    } else {
      expect(router!.currentRoute.value.path).toBe('/tasks')
    }
    expect(unloadPrevented()).toBe(action === 'leave with access')
  })

  it.each([390, 844])('does not save a cleared due date after a refused delete at %i', async (width) => {
    viewport(width)
    const el = await mountAt('/tasks/t1')
    if (width === 390) await click(el, toggle)
    await changeTo(el, 'due-date', '')
    await changeTo(el, 'due-date', '2026-12')
    await click(el, 'tasks-detail-delete')
    await click(el, 'tasks-detail-delete-confirm-yes')
    h_.apiFetch.mockResolvedValueOnce(jsonResponse(409, { error: { code: 'HAS_CHILDREN' } }))
    await click(el, 'tasks-description-discard')
    await flush(30)
    expect(control(el, 'due-date').value).toBe('2026-12')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    expect(patchBodies()).toEqual([])
  })

  it.each([390, 844])('focuses the invalid title with the leave prompt open at %i', async (width) => {
    viewport(width)
    const el = await mountAt('/tasks/t1')
    if (width === 390) await click(el, toggle)
    await typeInto(el, 'title', '')
    await click(el, 'tasks-detail-back-link')
    await flush()
    must(el, 'tasks-description-leave')
    control(el, 'submit').focus()
    await save(el)
    must(el, 'tasks-detail-editor-title-error')
    expect(document.activeElement).toBe(control(el, 'title'))
    expect(patchBodies()).toEqual([])
  })

  it.each([
    ['prompt', 422], ['comment', 422], ['prompt', 409], ['comment', 409],
  ] as const)('respects focus on the %s when a pending save returns %i during navigation', async (target, status) => {
    const pending = deferred<Response>()
    h_.patchReply.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    const leave = go('/tasks')
    await flush(30)
    expect(document.activeElement).toBe(must(el, 'tasks-description-saving'))
    const comment = target === 'comment' ? typeComment(el, 'Still here') : null
    comment?.focus()
    const code = status === 409 ? 'VERSION_CONFLICT' : 'INVALID_TITLE'
    pending.resolve(jsonResponse(status, { error: { code } }))
    await flush()
    const errorTarget = status === 409 ? 'tasks-detail-editor-heading' : 'tasks-detail-editor-title'
    expect(document.activeElement).toBe(comment ?? must(el, errorTarget))
    await click(el, 'tasks-description-continue')
    await leave
  })

  it.each([409, 500])('focuses the wide editor heading on %i when focus stays in the editor', async (status) => {
    viewport(844)
    h_.patchReply.mockReturnValueOnce(jsonResponse(status, { error: { code: 'VERSION_CONFLICT' } }))
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    control(el, 'submit').focus()
    await save(el)
    expect(document.activeElement).toBe(must(el, 'tasks-detail-editor-heading'))
  })

  it.each([409, 422])('keeps the same focused comment after widening and a late %i', async (status) => {
    const resize = viewport()
    const pending = deferred<Response>()
    h_.patchReply.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    await click(el, toggle)
    await typeInto(el, 'title', 'Mine')
    await save(el)
    await click(el, toggle)
    const comment = typeComment(el, '正在检查')
    comment.focus()
    await resize(844)
    const code = status === 409 ? 'VERSION_CONFLICT' : 'INVALID_TITLE'
    pending.resolve(jsonResponse(status, { error: { code }, currentVersion: 4 }))
    await flush(30)
    must(el, status === 409 ? 'tasks-detail-editor-conflict' : 'tasks-detail-editor-title-error')
    expect(must(el, 'tasks-detail-comment-input')).toBe(comment)
    expect(document.activeElement).toBe(comment)
    expect(comment.value).toBe('正在检查')
  })

  it.each([390, 844])('leaves focus alone after the last activity page removes Load more during save at %i', async (width) => {
    viewport(width)
    const pending = deferred<Response>()
    h_.patchReply.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    if (width === 390) await click(el, toggle)
    await typeInto(el, 'title', 'Mine')
    await save(el)
    if (width === 390) await click(el, toggle)
    const event = { eventType: 'created', occurredAt: '2031-03-15T02:00:00Z', actorName: 'Sam' }
    h_.apiFetch.mockResolvedValueOnce(jsonResponse(200, { items: [event], nextCursor: 'next' }))
      .mockResolvedValueOnce(jsonResponse(200, { items: [event], nextCursor: null }))
    await click(el, 'tasks-detail-activity-toggle')
    // Some browsers do not focus a clicked button.
    if (width === 390) must(el, 'tasks-detail-activity-more').focus()
    await click(el, 'tasks-detail-activity-more')
    expect(shown(el, 'tasks-detail-activity-more')).toBeNull()
    expect(shownAll(el, 'tasks-detail-activity-event')).toHaveLength(2)
    expect(document.activeElement).toBe(document.body)
    pending.resolve(jsonResponse(422, { error: { code: 'INVALID_TITLE' } }))
    await flush()
    must(el, 'tasks-detail-editor-title-error')
    expect(document.activeElement).toBe(document.body)
  })

  it('focuses the first invalid field without sending a patch', async () => {
    viewport()
    const el = await mountAt('/tasks/t1')
    await click(el, toggle)
    await typeInto(el, 'title', ' ')
    await save(el)
    expect(document.activeElement).toBe(control(el, 'title'))
    expect(must(el, panel).hidden).toBe(false)
    expect(patchBodies()).toEqual([])
  })

  it.each([
    [422, 'INVALID_DESCRIPTION', 'description'],
    [409, 'VERSION_CONFLICT', 'heading'],
    [500, 'INTERNAL', 'heading'],
    [422, 'INVALID_DESCRIPTION', 'comment'],
    [409, 'VERSION_CONFLICT', 'comment'],
  ] as const)('reopens after %i %s with focus on %s', async (status, code, target) => {
    viewport()
    const pending = deferred<Response>()
    h_.patchReply.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    await click(el, toggle)
    await typeInto(el, 'title', 'Mine')
    await save(el)
    await click(el, toggle)
    expect(must(el, panel).hidden).toBe(true)
    const comment = target === 'comment' ? typeComment(el, '正在检查') : null
    comment?.focus()
    pending.resolve(jsonResponse(status, { error: { code }, currentVersion: 4 }))
    await flush(30)
    expect(must(el, toggle).getAttribute('aria-expanded')).toBe('true')
    expect(control(el, 'title').closest('[hidden], [inert]')).toBeNull()
    expect(control(el, 'title').value).toBe('Mine')
    expect(document.activeElement).toBe(comment ?? must(el, `tasks-detail-editor-${target}`))
    if (comment) expect(comment.value).toBe('正在检查')
  })
})

describe('FE-4 editor — when it renders', () => {
  it('renders for an editable task with a version, its controls holding the task in the canonical form', async () => {
    const el = await mountAt('/tasks/t1')
    must(el, 'tasks-detail-editor')
    expect(control(el, 'title').value).toBe('Plan')
    expect((must(el, 'tasks-detail-editor-description') as HTMLTextAreaElement).value).toBe('')
    expect(control(el, 'due-date').value).toBe('2031-03-15')
    expect(control(el, 'due-time').value).toBe('10:00')
    expect(control(el, 'start-date').value).toBe('')
    expect(control(el, 'start-time').value).toBe('')
    expect(control(el, 'time-zone').value).toBe('Asia/Shanghai')
    expect(control(el, 'remind-at').checked).toBe(true)
    expect(control(el, 'remind-none').checked).toBe(false)
    expect(control(el, 'due-date').id).toBe('tasks-detail-editor-due-date')
    expect(control(el, 'due-time').id).toBe('tasks-detail-editor-due-time')
    expect(control(el, 'start-date').id).toBe('tasks-detail-editor-start-date')
    expect(control(el, 'start-time').id).toBe('tasks-detail-editor-start-time')
    expectReminder(el, '2031-03-15T01:30:00.000Z')
    expect(must(el, 'tasks-detail-editor').getAttribute('data-phase')).toBe('idle')
    expect(text(el, 'tasks-detail-editor-description-count')).toBe('0 / 20000 字')
  })

  it('does not render without a version, and the read-only rows still show the S4 fields', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, (() => {
      const body = detailBody({ description: 'Notes' })
      delete body.version
      return body
    })()))
    const el = await mountAt('/tasks/t1')
    must(el, 'tasks-detail')
    expect(shown(el, 'tasks-detail-editor')).toBeNull()
    expect(text(el, 'tasks-detail-description')).toBe('描述：Notes')
  })

  it('does not render when the abilities say the viewer cannot edit', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ canEdit: false })))
    const el = await mountAt('/tasks/t1')
    must(el, 'tasks-detail')
    expect(shown(el, 'tasks-detail-editor')).toBeNull()
  })

  it('renders when the body carries no abilities at all (an absent flag hides nothing)', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, (() => {
      const body = detailBody()
      delete body.canEdit
      delete body.canDelete
      delete body.canComment
      return body
    })()))
    const el = await mountAt('/tasks/t1')
    must(el, 'tasks-detail-editor')
  })

  it("main's M3 body (version present, no S4 keys): no editor, no read-only rows, no lists section, no PATCH; the M3 sections and member controls render as on main", async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, mainM3Body()))
    const el = await mountAt('/tasks/t1')
    must(el, 'tasks-detail')
    expect(shown(el, 'tasks-detail-editor')).toBeNull()
    expect(shown(el, 'tasks-detail-start')).toBeNull()
    expect(shown(el, 'tasks-detail-description')).toBeNull()
    expect(shown(el, 'tasks-detail-remind')).toBeNull()
    expect(shown(el, 'tasks-detail-lists')).toBeNull()
    must(el, 'tasks-detail-subtasks-section')
    must(el, 'tasks-detail-comments')
    must(el, 'tasks-detail-delete-section')
    expect(shownAll(el, 'tasks-detail-assignee-remove')).toHaveLength(2)
    must(el, 'tasks-detail-add-assignee-form')
    must(el, 'tasks-detail-completion-mode-select')
    must(el, 'tasks-detail-add-follower-form')
    must(el, 'tasks-detail-complete-button')
    expect(patchBodies()).toEqual([])
  })
})

describe('FE-4 — the read-only rows', () => {
  it('start date with its time in the minutes form and the zone, the description as given, the reminder viewer-local', async () => {
    h_.detailReply.mockImplementation(() =>
      jsonResponse(200, detailBody({ startDate: '2031-03-10', startTime: '09:30:00', description: 'Line one\nLine two' })),
    )
    const el = await mountAt('/tasks/t1')
    expect(text(el, 'tasks-detail-start')).toBe('开始：2031-03-10 09:30（Asia/Shanghai）')
    expect(must(el, 'tasks-detail-description').textContent).toBe('描述：Line one\nLine two')
    expect(text(el, 'tasks-detail-remind')).toBe(`提醒：${formatViewerInstant('2031-03-15T01:30:00.000Z')}`)
  })

  it('the empty values: no start date, no description, no reminder', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ ...BARE })))
    const el = await mountAt('/tasks/t1')
    expect(text(el, 'tasks-detail-start')).toBe('开始：无开始日期')
    expect(text(el, 'tasks-detail-description')).toBe('描述：无描述')
    expect(text(el, 'tasks-detail-remind')).toBe('提醒：不提醒')
  })
})

// ---------------------------------------------------------------------------------------------
// The canonical form (`HH:MM`, `null` description) and the request bodies
// ---------------------------------------------------------------------------------------------

describe('FE-4 editor — an untouched draft sends nothing', () => {
  it('a server-shaped task (time with seconds, null description) leaves the submit button disabled, and a submit sends no PATCH and notifies nothing', async () => {
    const el = await mountAt('/tasks/t1')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    must(el, 'tasks-detail-editor-form').dispatchEvent(new Event('submit', { cancelable: true }))
    await flush()
    expect(patchBodies()).toEqual([])
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-detail-editor-discard')).toBeNull()
  })

  it('typing a value and then the original value back disables the submit button again', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'New')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
    await typeInto(el, 'title', 'Plan')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
  })
})

describe('reminding the unfinished assignees', () => {
  const button = 'tasks-detail-nudge'
  const notice = 'tasks-detail-nudge-notice'

  it('is not offered without the word of the server', async () => {
    expect(shown(await mountAt('/tasks/t1'), button)).toBeNull()
  })

  it('sends one request at a time and says how many people it reaches', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ canNudge: true })))
    const el = await mountAt('/tasks/t1')
    const reads = requests('GET', '/api/tasks/t1').length
    const answer = deferred<Response>()
    h_.nudgeReply.mockReset().mockReturnValueOnce(answer.promise)
    await click(el, button)
    await click(el, button)
    expect(requests('POST', '/api/tasks/t1/nudge')).toHaveLength(1)
    answer.resolve(jsonResponse(200, { id: 't1', notified: 2 }))
    await flush()
    expect(text(el, notice)).toBe('正在通过钉钉提醒 2 人')
    expect(requests('GET', '/api/tasks/t1')).toHaveLength(reads)
    h_.nudgeReply.mockReturnValueOnce(jsonResponse(409, { error: { code: 'NUDGE_TOO_SOON' } }))
    await click(el, button)
    expect(text(el, notice)).toBe('一小时内已经提醒过，请晚点再试')
  })

  it('reads the task again when everybody has finished meanwhile, and keeps the reason on screen', async () => {
    h_.detailReply.mockImplementationOnce(() => jsonResponse(200, detailBody({ canNudge: true })))
    const el = await mountAt('/tasks/t1')
    h_.nudgeReply.mockReset().mockReturnValueOnce(jsonResponse(409, { error: { code: 'TASK_NOT_OPEN' } }))
    await click(el, button)
    expect(shown(el, button)).toBeNull()
    expect(text(el, notice)).toBe('任务已完成，不用再提醒')
  })
})

describe('FE-4 editor — request bodies', () => {
  it('only the title changed: the body is exactly { expectedVersion, title }, with the version of the detail on screen', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'New')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"title":"New"}'])
  })

  it('the title is sent trimmed', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', '  New  ')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"title":"New"}'])
  })

  it('a changed due date carries the zone in the same body and no reminder', async () => {
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03-16')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"dueDate":"2031-03-16","timeZone":"Asia/Shanghai"}'])
  })

  it('says when a save set a reminder already past, until the next save', async () => {
    const note = 'tasks-edit-reminder-missed'
    const el = await mountAt('/tasks/t1')
    expect(shown(el, note)).toBeNull()
    h_.patchReply.mockImplementationOnce(() => jsonResponse(200, { id: 't1', version: 4, remindAt: '2020-01-01T00:00:00.000Z', reminderMissed: true }))
    await changeTo(el, 'due-date', '2020-01-01')
    await save(el)
    expect(text(el, note)).toBe('修改已保存，但提醒时间已过，不会发送提醒。需要提醒请另设时间。')
    // The read after the save replaces the detail; the live region is not part of it.
    expect(shown(el, note)?.closest('[data-testid="tasks-detail"]')).toBeNull()
    await typeInto(el, 'title', 'New')
    await save(el)
    expect(shown(el, note)).toBeNull()
  })

  it('a time control reporting zero seconds is sent in the minutes form', async () => {
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-time', '10:30:00')
    expect(control(el, 'due-time').value).toBe('10:30')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"dueTime":"10:30","timeZone":"Asia/Shanghai"}'])
  })

  it('clearing the due date clears its time control and sends both as null', async () => {
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '')
    expect(control(el, 'due-time').value).toBe('')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"dueDate":null,"dueTime":null}'])
  })

  it("the first date on a task without a zone takes the browser's zone, which the body carries", async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ ...BARE })))
    const el = await mountAt('/tasks/t1')
    expect(control(el, 'time-zone').value).toBe('')
    await changeTo(el, 'start-date', '2031-03-10')
    expect(control(el, 'time-zone').value).toBe(BROWSER_ZONE)
    expect(shown(el, 'tasks-detail-editor-keep-reminder')).toBeNull()
    await save(el)
    expect(patchBodies()).toEqual([`{"expectedVersion":3,"startDate":"2031-03-10","timeZone":"${BROWSER_ZONE}"}`])
  })

  it('a date added to a task that already has a zone keeps that zone', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ ...BARE, timeZone: 'Asia/Tokyo' })))
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03-20')
    expect(control(el, 'time-zone').value).toBe('Asia/Tokyo')
    expect(text(el, 'tasks-detail-editor-remind-hint')).toBe(DEFAULT_REMINDER_HINT)
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"dueDate":"2031-03-20","timeZone":"Asia/Tokyo"}'])
  })

  it('a zone change alone carries only the zone', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'time-zone', 'Asia/Tokyo')
    expect(text(el, 'tasks-detail-editor-keep-reminder')).toBe('保留原提醒')
    expect(text(el, 'tasks-detail-editor-remind-hint')).toBe(DEFAULT_REMINDER_HINT)
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"timeZone":"Asia/Tokyo"}'])
  })

  it('clearing the zone of a task without dates sends timeZone null', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ ...BARE, timeZone: 'Asia/Tokyo' })))
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'time-zone', '')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"timeZone":null}'])
  })

  it("the browser-zone button fills the zone without submitting", async () => {
    const el = await mountAt('/tasks/t1')
    expect(must(el, 'tasks-detail-editor-use-browser-zone').getAttribute('type')).toBe('button')
    await click(el, 'tasks-detail-editor-use-browser-zone')
    expect(control(el, 'time-zone').value).toBe(BROWSER_ZONE)
    expect(patchBodies()).toEqual([])
    await save(el)
    expect(patchBodies()).toEqual([`{"expectedVersion":3,"timeZone":"${BROWSER_ZONE}"}`])
  })

  it("clearing the description sends ''", async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ description: 'Notes' })))
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'description', '')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"description":""}'])
  })

  it('choosing "no reminder" sends remindAt null', async () => {
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-editor-remind-none')
    expect(shown(el, 'tasks-detail-editor-remind-at-input')).toBeNull()
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"remindAt":null}'])
  })

  it('a reminder time entered in local time is sent as the ISO instant', async () => {
    const el = await mountAt('/tasks/t1')
    await setReminder(el, '2031-03-16T09:30')
    await save(el)
    const sent = new Date(2031, 2, 16, 9, 30).toISOString()
    expect(patchBodies()).toEqual([`{"expectedVersion":3,"remindAt":"${sent}"}`])
  })

  it('a reminder added to a task without one: choose "at a set time", then the time', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ remindAt: null })))
    const el = await mountAt('/tasks/t1')
    expect(control(el, 'remind-none').checked).toBe(true)
    await click(el, 'tasks-detail-editor-remind-at')
    expect(control(el, 'remind-at-input').value).toBe('')
    expect(control(el, 'remind-at-time').value).toBe('')
    await setReminder(el, '2031-03-14T18:00')
    await save(el)
    const sent = new Date(2031, 2, 14, 18, 0).toISOString()
    expect(patchBodies()).toEqual([`{"expectedVersion":3,"remindAt":"${sent}"}`])
  })

  it('the reminder enters a body only when touched; a changed due date explains when the reminder follows', async () => {
    let reads = 0
    const remindAt = '2031-03-20T01:30:00.000Z'
    h_.patchReply.mockImplementation(() => jsonResponse(200, { id: 't1', version: 4, remindAt }))
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody(++reads === 1 ? {} : { version: 4, dueDate: '2031-03-20', remindAt })))
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-editor-remind-hint')).toBeNull()
    await changeTo(el, 'due-date', '2031-03-20')
    expect(text(el, 'tasks-detail-editor-remind-hint')).toBe(DEFAULT_REMINDER_HINT)
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"dueDate":"2031-03-20","timeZone":"Asia/Shanghai"}'])
    expectReminder(el, remindAt)
    expect(reads).toBe(2)
  })

  it('a change of the due time alone shows that note too', async () => {
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-time', '11:00')
    expect(text(el, 'tasks-detail-editor-remind-hint')).toBe(DEFAULT_REMINDER_HINT)
  })

  it.each([
    ['existing time', '2031-03-15T01:30:47.123Z'],
    ['no reminder', null],
  ] as const)('keeps the original reminder with one click after a deadline edit: %s', async (_label, original) => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ remindAt: original })))
    const el = await mountAt('/tasks/t1')
    const action = 'tasks-detail-editor-keep-reminder'
    expect(shown(el, action)).toBeNull()
    expect(shown(el, 'tasks-detail-editor-keep-reminder-status')).toBeNull()
    await changeTo(el, 'due-date', '2031-03-20')
    expect(text(el, action)).toBe('保留原提醒')
    expect(shown(el, 'tasks-detail-editor-keep-reminder-status')).toBeNull()
    await click(el, action)
    expect(patchBodies()).toEqual([])
    expect(text(el, 'tasks-detail-editor-keep-reminder-status')).toBe(
      original === null ? '保存后仍不提醒。' : '保存时将保留原提醒时刻。',
    )
    await save(el)
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([
      { expectedVersion: 3, dueDate: '2031-03-20', timeZone: 'Asia/Shanghai', remindAt: original },
    ])
  })

  it('removes the keep action when the deadline edit is undone', async () => {
    const el = await mountAt('/tasks/t1')
    const previous = control(el, 'due-date').value
    await changeTo(el, 'due-date', '2031-03-20')
    await click(el, 'tasks-detail-editor-keep-reminder')
    await changeTo(el, 'due-date', previous)
    expect(shown(el, 'tasks-detail-editor-keep-reminder')).toBeNull()
    expect(shown(el, 'tasks-detail-editor-keep-reminder-status')).toBeNull()
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    expect(patchBodies()).toEqual([])
  })

  it('undoing the deadline while the title stays changed saves the title without a reminder or due fields', async () => {
    const el = await mountAt('/tasks/t1')
    const previous = control(el, 'due-date').value
    await changeTo(el, 'due-date', '2031-03-20')
    await click(el, 'tasks-detail-editor-keep-reminder')
    await typeInto(el, 'title', 'Mine')
    await changeTo(el, 'due-date', previous)
    await save(el)
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([{ expectedVersion: 3, title: 'Mine' }])
  })

  it('a start-date edit on a dated task does not show reminder keep controls or notes', async () => {
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'start-date', '2031-03-10')
    expect(shown(el, 'tasks-detail-editor-keep-reminder')).toBeNull()
    expect(shown(el, 'tasks-detail-editor-keep-reminder-status')).toBeNull()
    expect(shown(el, 'tasks-detail-editor-remind-hint')).toBeNull()
    expect(shown(el, 'tasks-detail-editor-reminder-reloaded')).toBeNull()
    await save(el)
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([{ expectedVersion: 3, startDate: '2031-03-10', timeZone: 'Asia/Shanghai' }])
  })

  it('disables keeping the reminder while the deadline save is pending', async () => {
    const pending = deferred<Response>()
    h_.patchReply.mockImplementationOnce(() => pending.promise)
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03-20')
    await save(el)
    expect(disabled(el, 'tasks-detail-editor-keep-reminder')).toBe(true)
    await click(el, 'tasks-detail-editor-keep-reminder')
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([
      { expectedVersion: 3, dueDate: '2031-03-20', timeZone: 'Asia/Shanghai' },
    ])
    pending.resolve(jsonResponse(200, { id: 't1', version: 4 }))
    await flush()
  })

  it('can keep the saved reminder after editing its time, then choose a different reminder', async () => {
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-time', '11:00')
    await setReminder(el, '2031-03-20T08:00')
    await click(el, 'tasks-detail-editor-keep-reminder')
    expectReminder(el, '2031-03-15T01:30:00.000Z')
    await click(el, 'tasks-detail-editor-remind-none')
    await save(el)
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([
      { expectedVersion: 3, dueTime: '11:00', timeZone: 'Asia/Shanghai', remindAt: null },
    ])
  })

  it('a reselected reminder enters the same request as a changed deadline, even at its previous instant', async () => {
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03-20')
    await click(el, 'tasks-detail-editor-remind-none')
    await click(el, 'tasks-detail-editor-remind-at')
    await setReminder(el, localInput('2031-03-15T01:30:00.000Z'))
    expect(shown(el, 'tasks-detail-editor-remind-hint')).toBeNull()
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"dueDate":"2031-03-20","timeZone":"Asia/Shanghai","remindAt":"2031-03-15T01:30:00.000Z"}'])
  })

  it('touching the reminder hides that note', async () => {
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03-20')
    await setReminder(el, '2031-03-20T08:00')
    expect(shown(el, 'tasks-detail-editor-remind-hint')).toBeNull()
  })

  it('several fields at once, each in the canonical form', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'New')
    await typeInto(el, 'description', 'd')
    await changeTo(el, 'start-date', '2031-03-10')
    await changeTo(el, 'start-time', '09:00')
    await save(el)
    expect(patchBodies()).toEqual([
      '{"expectedVersion":3,"title":"New","description":"d","startDate":"2031-03-10","startTime":"09:00","timeZone":"Asia/Shanghai"}',
    ])
  })

  it('the description counter counts code points', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'description', '😀😀a')
    expect(text(el, 'tasks-detail-editor-description-count')).toBe('3 / 20000 字')
  })
})

// ---------------------------------------------------------------------------------------------
// Pre-checks: no request, the code next to its field, focus on that field
// ---------------------------------------------------------------------------------------------

describe('FE-4 editor — pre-checks', () => {
  it('a blank title: INVALID_TITLE next to the title, focus there, nothing sent', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', '   ')
    await save(el)
    expect(patchBodies()).toEqual([])
    expect(text(el, 'tasks-detail-editor-title-error')).toBe('标题不能为空')
    expect(editorErrors(el)).toHaveLength(1)
    expect(control(el, 'title').getAttribute('aria-invalid')).toBe('true')
    expect(document.activeElement).toBe(control(el, 'title'))
  })

  it('a description of 20001 code points: INVALID_DESCRIPTION, nothing sent; 20000 code points are sent', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'description', '😀'.repeat(20001))
    expect(text(el, 'tasks-detail-editor-description-count')).toBe('20001 / 20000 字')
    await save(el)
    expect(patchBodies()).toEqual([])
    expect(text(el, 'tasks-detail-editor-description-error')).toBe('描述过长或包含无法保存的字符')
    expect(editorErrors(el)).toHaveLength(1)

    await typeInto(el, 'description', '😀'.repeat(20000))
    await save(el)
    expect(patchBodies()).toHaveLength(1)
  })

  it('a description holding U+0000: INVALID_DESCRIPTION, nothing sent', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'description', 'a\u0000b')
    await save(el)
    expect(patchBodies()).toEqual([])
    expect(text(el, 'tasks-detail-editor-description-error')).toBe('描述过长或包含无法保存的字符')
  })

  it('a due time without a due date: INVALID_DATE next to the due time, nothing sent', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ ...BARE, timeZone: 'Asia/Tokyo' })))
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-time', '10:00')
    await save(el)
    expect(patchBodies()).toEqual([])
    expect(text(el, 'tasks-detail-editor-due-time-error')).toBe('日期或时间格式不正确')
    expect(editorErrors(el)).toHaveLength(1)
    expect(document.activeElement).toBe(control(el, 'due-time'))
  })

  it('a start time without a start date: INVALID_DATE next to the start time, nothing sent', async () => {
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'start-time', '08:00')
    await save(el)
    expect(patchBodies()).toEqual([])
    expect(text(el, 'tasks-detail-editor-start-time-error')).toBe('日期或时间格式不正确')
    expect(editorErrors(el)).toHaveLength(1)
  })

  it('a dated task with its zone cleared: TIME_ZONE_REQUIRED next to the zone, focus moves to the zone input, nothing sent', async () => {
    const el = await mountAt('/tasks/t1')
    control(el, 'title').focus()
    await typeInto(el, 'time-zone', '')
    await save(el)
    expect(patchBodies()).toEqual([])
    expect(text(el, 'tasks-detail-editor-time-zone-error')).toBe('设置日期时必须指定时区')
    expect(editorErrors(el)).toHaveLength(1)
    expect(document.activeElement).toBe(control(el, 'time-zone'))
  })

  it('an unknown zone name: INVALID_TIME_ZONE next to the zone, nothing sent', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'time-zone', 'Not/AZone')
    await save(el)
    expect(patchBodies()).toEqual([])
    expect(text(el, 'tasks-detail-editor-time-zone-error')).toBe('无效的时区')
    expect(editorErrors(el)).toHaveLength(1)
  })

  it('an offset form is not a zone name either', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'time-zone', '+08:00')
    await save(el)
    expect(patchBodies()).toEqual([])
    expect(text(el, 'tasks-detail-editor-time-zone-error')).toBe('无效的时区')
  })

  it('a case variant of a zone name passes the pre-check', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'time-zone', 'asia/tokyo')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"timeZone":"asia/tokyo"}'])
  })

  it('"at a set time" without a time: INVALID_REMIND_AT next to the reminder, nothing sent', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ remindAt: null })))
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-editor-remind-at')
    await save(el)
    expect(patchBodies()).toEqual([])
    expect(text(el, 'tasks-detail-editor-remind-at-error')).toBe('提醒时刻格式不正确')
    expect(editorErrors(el)).toHaveLength(1)
    expect(document.activeElement).toBe(control(el, 'remind-at-input'))
  })

  it('the title is checked first when several fields fail', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', '')
    await typeInto(el, 'time-zone', 'Not/AZone')
    await save(el)
    expect(editorErrors(el).map((node) => node.getAttribute('data-testid'))).toEqual(['tasks-detail-editor-title-error'])
  })

  it('the next edit clears the inline error', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', '')
    await save(el)
    must(el, 'tasks-detail-editor-title-error')
    await typeInto(el, 'title', 'N')
    expect(editorErrors(el)).toEqual([])
  })
})

// ---------------------------------------------------------------------------------------------
// The server's answers
// ---------------------------------------------------------------------------------------------

describe('FE-4 editor — a 422 code renders next to its field', () => {
  it.each([
    ['INVALID_TITLE', 'title', 'tasks-detail-editor-title-error', '标题不能为空'],
    ['INVALID_DESCRIPTION', 'title', 'tasks-detail-editor-description-error', '描述过长或包含无法保存的字符'],
    ['INVALID_TIME_ZONE', 'title', 'tasks-detail-editor-time-zone-error', '无效的时区'],
    ['TIME_ZONE_REQUIRED', 'title', 'tasks-detail-editor-time-zone-error', '设置日期时必须指定时区'],
    ['INVALID_REMIND_AT', 'title', 'tasks-detail-editor-remind-at-error', '提醒时刻格式不正确'],
    ['INVALID_DATE', 'due date', 'tasks-detail-editor-due-date-error', '日期或时间格式不正确'],
    ['INVALID_DATE', 'due time', 'tasks-detail-editor-due-time-error', '日期或时间格式不正确'],
    ['INVALID_DATE', 'start date', 'tasks-detail-editor-start-date-error', '日期或时间格式不正确'],
    ['INVALID_DATE', 'zone', 'tasks-detail-editor-due-date-error', '日期或时间格式不正确'],
    ['NOT_IN_THE_CONTRACT', 'title', 'tasks-detail-editor-error', '操作失败，请稍后重试'],
  ])('%s (the request changed the %s) -> %s', async (code, changed, testid, copy) => {
    h_.patchReply.mockImplementation(() => jsonResponse(422, { error: { code } }))
    const el = await mountAt('/tasks/t1')
    if (changed === 'title') await typeInto(el, 'title', 'New')
    if (changed === 'due date') await changeTo(el, 'due-date', '2031-03-16')
    if (changed === 'due time') await changeTo(el, 'due-time', '11:00')
    if (changed === 'start date') await changeTo(el, 'start-date', '2031-03-10')
    if (changed === 'zone') await typeInto(el, 'time-zone', 'America/New_York')
    await save(el)
    expect(patchBodies()).toHaveLength(1)
    expect(text(el, testid)).toBe(copy)
    expect(editorErrors(el)).toHaveLength(1)
    expect(must(el, testid).getAttribute('role')).toBe('alert')
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
    expect(detailReads()).toBe(1)
    expect(must(el, 'tasks-detail-editor').getAttribute('data-phase')).toBe('idle')
    // The draft is kept: the submit button is still enabled for another try.
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
  })

  it('INVALID_VERSION takes the page banner with its own copy, not a field', async () => {
    h_.patchReply.mockImplementation(() => jsonResponse(422, { error: { code: 'INVALID_VERSION' } }))
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'New')
    await save(el)
    expect(text(el, 'tasks-action-error')).toBe('版本信息缺失，请刷新页面')
    expect(editorErrors(el)).toEqual([])
  })

  it('a 409 code other than VERSION_CONFLICT renders next to the submit button and does not reload', async () => {
    h_.patchReply.mockImplementation(() => jsonResponse(409, { error: { code: 'TASK_BUSY' } }))
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'New')
    await save(el)
    expect(text(el, 'tasks-detail-editor-error')).toBe('任务正在被修改，请稍后重试')
    expect(detailReads()).toBe(1)
    expect(shown(el, 'tasks-detail-editor-conflict')).toBeNull()
  })
})

describe('FE-4 editor — other failures use the shared detail handling', () => {
  it.each([
    [403, { error: { code: 'FORBIDDEN' } }, '您没有权限修改此任务'],
    [404, { error: { code: 'NOT_FOUND' } }, '操作失败，请稍后重试'],
    [500, { error: { code: 'INTERNAL' } }, '操作失败，请稍后重试'],
  ])('HTTP %s -> the page banner, the draft kept', async (status, body, copy) => {
    h_.patchReply.mockImplementation(() => jsonResponse(status, body))
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'New')
    await save(el)
    expect(text(el, 'tasks-action-error')).toBe(copy)
    expect(control(el, 'title').value).toBe('New')
    expect(editorErrors(el)).toEqual([])
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('a transport failure -> the page banner', async () => {
    h_.patchReply.mockImplementation(() => Promise.reject(new Error('offline')))
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'New')
    await save(el)
    expect(text(el, 'tasks-action-error')).toBe('操作失败，请稍后重试')
  })

  it('422 ORG_MISSING -> the org guidance block', async () => {
    h_.patchReply.mockImplementation(() => jsonResponse(422, { error: { code: 'ORG_MISSING' } }))
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'New')
    await save(el)
    must(el, 'tasks-view-org-missing')
    expect(shown(el, 'tasks-detail')).toBeNull()
  })
})

describe('FE-4 editor — a saved edit', () => {
  it('reloads the task, starts a fresh draft from the reloaded values, and does not notify the badge for a title change', async () => {
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      return jsonResponse(200, detailBody(reads === 1 ? {} : { title: 'New', version: 4 }))
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'New')
    await save(el)
    expect(detailReads()).toBe(2)
    expect(control(el, 'title').value).toBe('New')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    expect(must(el, 'tasks-detail-editor').getAttribute('data-phase')).toBe('idle')
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
    expect(shown(el, 'tasks-detail-editor-server-updated')).toBeNull()
  })

  it.each([
    ['the due date', async (el: HTMLElement) => changeTo(el, 'due-date', '2031-03-16'), 1],
    ['the due time', async (el: HTMLElement) => changeTo(el, 'due-time', '11:00'), 1],
    ['the zone', async (el: HTMLElement) => typeInto(el, 'time-zone', 'Asia/Tokyo'), 1],
    ['the start date (the body carries the zone with it)', async (el: HTMLElement) => changeTo(el, 'start-date', '2031-03-10'), 1],
    ['the description', async (el: HTMLElement) => typeInto(el, 'description', 'd'), 0],
    ['the reminder', async (el: HTMLElement) => click(el, 'tasks-detail-editor-remind-none'), 0],
  ])('notifies the badge when the patch carries the due date, its time or the zone — %s', async (_label, edit, times) => {
    const el = await mountAt('/tasks/t1')
    await edit(el)
    await save(el)
    expect(patchBodies()).toHaveLength(1)
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(times)
  })

  it('the next save uses the reloaded version', async () => {
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      return jsonResponse(200, detailBody(reads === 1 ? {} : { title: 'New', version: 4 }))
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'New')
    await save(el)
    await typeInto(el, 'title', 'Newer')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"title":"New"}', '{"expectedVersion":4,"title":"Newer"}'])
  })
})

// ---------------------------------------------------------------------------------------------
// 409 VERSION_CONFLICT (design §7.3)
// ---------------------------------------------------------------------------------------------

describe('FE-4 editor — 409 VERSION_CONFLICT', () => {
  function conflictOnce(currentVersion?: unknown): void {
    h_.patchReply.mockImplementationOnce(() =>
      jsonResponse(409, currentVersion === undefined ? { error: { code: 'VERSION_CONFLICT' } } : { error: { code: 'VERSION_CONFLICT' }, currentVersion }),
    )
  }

  it('reloads the task, keeps the draft and shows the version from the 409 body', async () => {
    conflictOnce(4)
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      return jsonResponse(200, detailBody(reads === 1 ? {} : { version: 4 }))
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    expect(detailReads()).toBe(2)
    expect(text(el, 'tasks-detail-editor-conflict')).toBe('任务已被他人修改（当前版本 4），已载入最新内容，请核对后再保存')
    expect(must(el, 'tasks-detail-editor-conflict').getAttribute('role')).toBe('alert')
    expect(must(el, 'tasks-detail-editor').getAttribute('data-phase')).toBe('conflict')
    expect(control(el, 'title').value).toBe('Mine')
    expect(shown(el, 'tasks-detail-editor-server-updated')).toBeNull()
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
    must(el, 'tasks-detail-editor-discard')
  })

  it('the next save uses the RELOADED version, not the 409 body\'s currentVersion', async () => {
    conflictOnce(4)
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      // Someone saved once more between the 409 and the reload.
      return jsonResponse(200, detailBody(reads === 1 ? {} : { version: 5 }))
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    expect(text(el, 'tasks-detail-editor-conflict')).toContain('当前版本 4')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"title":"Mine"}', '{"expectedVersion":5,"title":"Mine"}'])
    expect(shown(el, 'tasks-detail-editor-conflict')).toBeNull()
  })

  it("keeps the fields the viewer changed and takes the reloaded values for the others ([fe-19]), so the next save does not write back over someone else's change", async () => {
    conflictOnce(4)
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      return jsonResponse(200, detailBody(reads === 1 ? {} : { version: 4, description: 'Theirs', timeZone: 'Asia/Tokyo' }))
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    expect(control(el, 'title').value).toBe('Mine')
    expect((must(el, 'tasks-detail-editor-description') as HTMLTextAreaElement).value).toBe('Theirs')
    expect(control(el, 'time-zone').value).toBe('Asia/Tokyo')
    await save(el)
    expect(patchBodies()[1]).toBe('{"expectedVersion":4,"title":"Mine"}')
  })

  it.each([
    ['keep saved time', '2031-03-15T01:30:47.123Z', true],
    ['keep no reminder', null, true],
    ['same instant', '2031-03-15T01:30:00.000Z', true],
    ['explicit null', null, true],
    ['untouched default', '2031-03-15T01:30:00.000Z', false],
  ] as const)('adopts a concurrently changed reminder when retrying a deadline edit after 409: %s', async (selection, original, explicit) => {
    conflictOnce(4)
    const concurrentReminder = '2031-03-16T01:30:00.000Z'
    let reads = 0
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody(++reads === 1
      ? { remindAt: original }
      : { version: 4, remindAt: concurrentReminder })))
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03-20')
    if (selection === 'keep saved time' || selection === 'keep no reminder') {
      await click(el, 'tasks-detail-editor-keep-reminder')
    } else if (explicit && original !== null) {
      await click(el, 'tasks-detail-editor-remind-none')
      await click(el, 'tasks-detail-editor-remind-at')
      await setReminder(el, localInput(original))
    } else if (explicit) {
      await click(el, 'tasks-detail-editor-remind-at')
      await click(el, 'tasks-detail-editor-remind-none')
    }
    const fields = { dueDate: '2031-03-20', timeZone: 'Asia/Shanghai', ...(explicit ? { remindAt: original } : {}) }
    await save(el)
    must(el, 'tasks-detail-editor-conflict')
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([{ expectedVersion: 3, ...fields }])
    if (explicit) {
      expect(text(el, 'tasks-detail-editor-reminder-reloaded')).toBe('已保存的提醒已有变化，现显示最新设置。如需保留这一设置，请点「保留原提醒」。')
      expect(must(el, 'tasks-detail-editor-keep-reminder').getAttribute('aria-describedby')?.split(' ')).toContain('tasks-detail-editor-reminder-reloaded')
    } else {
      expect(shown(el, 'tasks-detail-editor-reminder-reloaded')).toBeNull()
    }
    expect(shown(el, 'tasks-detail-editor-remind-hint')).not.toBeNull()
    expect(shown(el, 'tasks-detail-editor-keep-reminder-status')).toBeNull()
    expect(control(el, 'remind-at').checked).toBe(true)
    expect(control(el, 'remind-none').checked).toBe(false)
    expectReminder(el, concurrentReminder)
    await save(el)
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([
      { expectedVersion: 3, ...fields },
      { expectedVersion: 4, dueDate: '2031-03-20', timeZone: 'Asia/Shanghai' },
    ])
  })

  it("[fe-19] a reminder touched and left at its value takes the reloaded one; the next save does not send the old reminder over it", async () => {
    conflictOnce(4)
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      return jsonResponse(200, detailBody(reads === 1 ? {} : { version: 4, remindAt: '2031-03-16T01:30:00.000Z' }))
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    // Touched: the same time entered again.
    await setReminder(el, localInput('2031-03-15T01:30:00.000Z'))
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"title":"Mine"}'])
    must(el, 'tasks-detail-editor-conflict')
    expectReminder(el, '2031-03-16T01:30:00.000Z')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"title":"Mine"}', '{"expectedVersion":4,"title":"Mine"}'])
  })

  it('[fe-19] after that reload the reminder counts as untouched again: a due-date change explains when the reminder follows', async () => {
    conflictOnce(4)
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      return jsonResponse(200, detailBody(reads === 1 ? {} : { version: 4, remindAt: '2031-03-16T01:30:00.000Z' }))
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await setReminder(el, localInput('2031-03-15T01:30:00.000Z'))
    await save(el)
    must(el, 'tasks-detail-editor-conflict')
    await changeTo(el, 'due-date', '2031-03-20')
    expect(text(el, 'tasks-detail-editor-remind-hint')).toBe(DEFAULT_REMINDER_HINT)
  })

  it("[fe-19] across two reloads: a reload after the 409 rebases on the 409 reload, so the first reload's values never count as the viewer's", async () => {
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      if (reads === 1) return jsonResponse(200, detailBody())
      if (reads === 2) return jsonResponse(200, detailBody({ version: 4, title: 'Theirs1' }))
      return jsonResponse(200, detailBody({ version: 5, title: 'Theirs2' }))
    })
    let patches = 0
    h_.patchReply.mockImplementation((id: string) => {
      patches += 1
      return patches === 1 ? jsonResponse(409, { error: { code: 'VERSION_CONFLICT' }, currentVersion: 4 }) : jsonResponse(200, { id, version: 6 })
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'description', 'Mine')
    await save(el)
    expect(must(el, 'tasks-detail-editor').getAttribute('data-phase')).toBe('conflict')
    expect(control(el, 'title').value).toBe('Theirs1')
    // Any other detail action reloads the task again; someone renamed it in between.
    await click(el, 'tasks-detail-complete-button')
    expect(control(el, 'title').value).toBe('Theirs2')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"description":"Mine"}', '{"expectedVersion":5,"description":"Mine"}'])
  })

  it.each([
    ['my open part', 'u1', [{ userId: 'u1', completedAt: null }, { userId: 'u2', completedAt: null }], { pending: { version: 3, completionMode: 'all' }, wholeTaskConfirmed: false }],
    ['a creator without a part', 'u7', [{ userId: 'u2', completedAt: null }], { wholeTaskConfirmed: true }],
    ['an unknown viewer', null, [{ userId: 'u1', completedAt: null }], { wholeTaskConfirmed: false }],
  ])('completing states what was on screen only for %s', async (_name, viewer, assignees, sent) => {
    h_.getCurrentUserId.mockResolvedValue(viewer)
    h_.detailReply.mockImplementation((id: string) => jsonResponse(200, detailBody({ id, createdBy: 'u7', assignees, completionMode: viewer === 'u7' ? 'any' : 'all' })))
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-complete-button')
    if (viewer === 'u7') await click(el, 'tasks-detail-complete-confirm-yes')
    const [[, init]] = requests('POST', '/api/tasks/t1/complete')
    expect(init?.body === undefined ? null : JSON.parse(init.body)).toEqual(sent)
  })

  it('a completion refused because the task changed reads it again and says it was not completed', async () => {
    h_.completeReply.mockImplementationOnce(() => jsonResponse(409, { error: { code: 'PENDING_CHANGED' } }))
    const el = await mountAt('/tasks/t1')
    h_.detailReply.mockImplementation((id: string) => jsonResponse(200, detailBody({ id, completionMode: 'any' })))
    await click(el, 'tasks-detail-complete-button')
    expect(text(el, 'tasks-action-error')).toBe(TASKS_ZH.completeChanged)
    expect(detailReads()).toBe(2)
    await click(el, 'tasks-detail-complete-button')
    expect(JSON.parse(requests('POST', '/api/tasks/t1/complete')[1][1]!.body!)).toEqual({ pending: { version: 3, completionMode: 'any' }, wholeTaskConfirmed: false })
    expect(shown(el, 'tasks-action-error')).toBeNull()
  })

  it('keeps unsaved text when the read after a refused completion fails', async () => {
    h_.completeReply.mockImplementationOnce(() => jsonResponse(409, { error: { code: 'PENDING_CHANGED' } }))
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'description', 'Mine')
    h_.detailReply.mockImplementationOnce(() => jsonResponse(503, {}))
    await click(el, 'tasks-detail-complete-button')
    expect(detailReads()).toBe(2)
    expect(text(el, 'tasks-action-error')).toBe(TASKS_ZH.completeChanged)
    expect(control(el, 'description').value).toBe('Mine')
  })

  it('a 409 body without a usable currentVersion shows the message without a version', async () => {
    conflictOnce('4')
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    expect(text(el, 'tasks-detail-editor-conflict')).toBe('任务已被他人修改，已载入最新内容，请核对后再保存')
    expect(detailReads()).toBe(2)
  })

  it('a failed reload after the 409 shows the detail error state; nothing is sent again', async () => {
    conflictOnce(4)
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      return reads === 1 ? jsonResponse(200, detailBody()) : jsonResponse(500, {})
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    expect(text(el, 'tasks-detail-error')).toBe('加载任务详情失败，请稍后重试')
    expect(shown(el, 'tasks-detail-editor')).toBeNull()
    expect(detailReads()).toBe(2)
    expect(patchBodies()).toHaveLength(1)
  })

  it('keeps a copyable draft after 409 then 503 and retries with the reloaded version', async () => {
    conflictOnce(4)
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await typeInto(el, 'description', 'First\nSecond')
    h_.detailReply.mockReturnValueOnce(jsonResponse(503, {}))
    await save(el)
    must(el, 'tasks-detail-error')
    expect(shown(el, 'tasks-detail-editor')).toBeNull()
    const title = must(el, 'tasks-detail-draft-title') as HTMLInputElement
    const description = must(el, 'tasks-detail-draft-description') as HTMLTextAreaElement
    expect(title.value).toBe('Mine')
    expect(description.value).toBe('First\nSecond')
    for (const field of [title, description]) {
      expect(field.readOnly).toBe(true)
      expect(field.disabled).toBe(false)
      field.select()
      expect(field.selectionEnd).toBe(field.value.length)
    }
    expect(text(el, 'tasks-detail-retry')).toBe('重新读取任务详情')
    expect(unloadPrevented()).toBe(true)
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ version: 5, title: 'Theirs' })))
    await click(el, 'tasks-detail-retry')
    expect(patchBodies()).toHaveLength(1)
    expect(shown(el, 'tasks-detail-draft-title')).toBeNull()
    expect(control(el, 'title').value).toBe('Mine')
    expect(control(el, 'description').value).toBe('First\nSecond')
    expect(text(el, 'tasks-detail-editor-conflict')).toContain('当前版本 4')
    await save(el)
    expect(JSON.parse(patchBodies()[1])).toEqual({ expectedVersion: 5, title: 'Mine', description: 'First\nSecond' })
  })

  it.each([404, 403])('keeps the draft copyable when the reload after a conflict ends in %s', async (status) => {
    conflictOnce(4)
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await typeInto(el, 'description', 'First')
    h_.detailReply.mockReturnValueOnce(jsonResponse(503, {})).mockReturnValueOnce(jsonResponse(status, {}))
    await save(el)
    await click(el, 'tasks-detail-retry')
    expect(shown(el, 'tasks-detail-error')).toBeNull()
    expect((must(el, 'tasks-detail-draft-title') as HTMLInputElement).value).toBe('Mine')
    expect((must(el, 'tasks-detail-draft-description') as HTMLTextAreaElement).value).toBe('First')
    must(el, 'tasks-detail-retry')
  })

  it('"discard my changes" puts the task\'s current values back and leaves the conflict state', async () => {
    conflictOnce(4)
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      return jsonResponse(200, detailBody(reads === 1 ? {} : { version: 4, title: 'Theirs' }))
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    expect(must(el, 'tasks-detail-editor-discard').getAttribute('type')).toBe('button')
    await click(el, 'tasks-detail-editor-discard')
    expect(control(el, 'title').value).toBe('Theirs')
    expect(shown(el, 'tasks-detail-editor-conflict')).toBeNull()
    expect(must(el, 'tasks-detail-editor').getAttribute('data-phase')).toBe('idle')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    expect(shown(el, 'tasks-detail-editor-discard')).toBeNull()
    expect(patchBodies()).toHaveLength(1)
  })

  it('[fe-50] "discard my changes" takes its own button away, so focus moves to the editor heading', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    const discard = must(el, 'tasks-detail-editor-discard')
    discard.focus()
    discard.click()
    await flush()
    expect(shown(el, 'tasks-detail-editor-discard')).toBeNull()
    const heading = must(el, 'tasks-detail-editor-heading')
    expect(heading.textContent?.trim()).toBe('编辑任务')
    expect(document.activeElement).toBe(heading)
  })

  it('a 422 on the save after the conflict leaves the conflict state for the field error', async () => {
    conflictOnce(4)
    h_.patchReply.mockImplementationOnce(() => jsonResponse(422, { error: { code: 'INVALID_TITLE' } }))
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    await save(el)
    expect(shown(el, 'tasks-detail-editor-conflict')).toBeNull()
    expect(text(el, 'tasks-detail-editor-title-error')).toBe('标题不能为空')
    expect(must(el, 'tasks-detail-editor').getAttribute('data-phase')).toBe('idle')
  })
})

// ---------------------------------------------------------------------------------------------
// The draft across reloads and route edges
// ---------------------------------------------------------------------------------------------

describe('FE-4 editor — the draft across reloads and route edges', () => {
  async function addAssignee(el: HTMLElement): Promise<void> {
    const input = must(el, 'tasks-detail-add-assignee-input') as HTMLInputElement
    input.value = 'u2'
    input.dispatchEvent(new Event('input'))
    await flush()
    await click(el, 'tasks-detail-add-assignee-submit')
  }

  it.each([
    ['time becomes none', '2031-03-15T01:30:47.123Z', null, false],
    ['none becomes time', null, '2031-03-16T01:30:49.456Z', false],
    ['keep latest none again', '2031-03-15T01:30:47.123Z', null, true],
    ['keep latest milliseconds again', null, '2031-03-16T01:30:49.456Z', true],
  ] as const)('refreshes a kept reminder after completing the task without a conflict: %s', async (_label, original, latest, keepAgain) => {
    let reads = 0
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody(++reads === 1
      ? { remindAt: original }
      : { version: 4, status: 'done', remindAt: latest })))
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03-20')
    await click(el, 'tasks-detail-editor-keep-reminder')
    expect(shown(el, 'tasks-detail-editor-keep-reminder-status')).not.toBeNull()
    await click(el, 'tasks-detail-complete-button')
    expect(requests('POST', '/api/tasks/t1/complete')).toHaveLength(1)
    expect(detailReads()).toBe(2)
    expect(shown(el, 'tasks-detail-editor-conflict')).toBeNull()
    expect(shown(el, 'tasks-detail-editor-reminder-reloaded')).not.toBeNull()
    expect(shown(el, 'tasks-detail-editor-remind-hint')).not.toBeNull()
    expect(shown(el, 'tasks-detail-editor-keep-reminder-status')).toBeNull()
    expect(control(el, 'remind-none').checked).toBe(latest === null)
    expect(control(el, 'remind-at').checked).toBe(latest !== null)
    if (latest === null) expect(shown(el, 'tasks-detail-editor-remind-at-input')).toBeNull()
    else expectReminder(el, latest)
    if (keepAgain) {
      await click(el, 'tasks-detail-editor-keep-reminder')
      expect(shown(el, 'tasks-detail-editor-reminder-reloaded')).toBeNull()
      expect(shown(el, 'tasks-detail-editor-remind-hint')).toBeNull()
      expect(shown(el, 'tasks-detail-editor-keep-reminder-status')).not.toBeNull()
    }
    await save(el)
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([
      { expectedVersion: 4, dueDate: '2031-03-20', timeZone: 'Asia/Shanghai', ...(keepAgain ? { remindAt: latest } : {}) },
    ])
  })

  it.each(['conflict', 'complete'] as const)('keeps a genuinely changed manual reminder across a %s reload', async (reload) => {
    const manual = new Date(2031, 2, 20, 8, 0).toISOString()
    let reads = 0
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody(++reads === 1
      ? {}
      : { version: 4, remindAt: '2031-03-16T01:30:49.456Z' })))
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03-20')
    await setReminder(el, localInput(manual))
    const fields = { dueDate: '2031-03-20', timeZone: 'Asia/Shanghai', remindAt: manual }
    if (reload === 'conflict') {
      h_.patchReply.mockImplementationOnce(() => jsonResponse(409, { error: { code: 'VERSION_CONFLICT' }, currentVersion: 4 }))
      await save(el)
    } else await click(el, 'tasks-detail-complete-button')
    expect(detailReads()).toBe(2)
    expect(shown(el, 'tasks-detail-editor-reminder-reloaded')).toBeNull()
    expect(shown(el, 'tasks-detail-editor-remind-hint')).toBeNull()
    expect(shown(el, 'tasks-detail-editor-keep-reminder-status')).toBeNull()
    expect(control(el, 'remind-at').checked).toBe(true)
    expectReminder(el, manual)
    await save(el)
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([
      ...(reload === 'conflict' ? [{ expectedVersion: 3, ...fields }] : []),
      { expectedVersion: 4, ...fields },
    ])
  })

  it.each(['2031-03-15T01:30:47.123Z', null] as const)('retains the keep selection when a conflict reload has the same saved reminder: %j', async (original) => {
    let reads = 0
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ version: ++reads === 1 ? 3 : 4, remindAt: original })))
    h_.patchReply.mockImplementationOnce(() => jsonResponse(409, { error: { code: 'VERSION_CONFLICT' }, currentVersion: 4 }))
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03-20')
    await click(el, 'tasks-detail-editor-keep-reminder')
    await save(el)
    expect(shown(el, 'tasks-detail-editor-reminder-reloaded')).toBeNull()
    expect(shown(el, 'tasks-detail-editor-remind-hint')).toBeNull()
    expect(shown(el, 'tasks-detail-editor-keep-reminder-status')).not.toBeNull()
    expect(control(el, 'remind-none').checked).toBe(original === null)
    expect(control(el, 'remind-at').checked).toBe(original !== null)
    await save(el)
    const fields = { dueDate: '2031-03-20', timeZone: 'Asia/Shanghai', remindAt: original }
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([
      { expectedVersion: 3, ...fields }, { expectedVersion: 4, ...fields },
    ])
  })

  it('a conflict reload drops a kept reminder and shows the note, a later reload with the same reminder keeps the note, and choosing no reminder clears it', async () => {
    const original = '2031-03-15T01:30:47.123Z'
    const latest = '2031-03-16T01:30:49.456Z'
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      if (reads === 1) return jsonResponse(200, detailBody({ remindAt: original }))
      if (reads === 2) return jsonResponse(200, detailBody({ version: 4, remindAt: latest }))
      return jsonResponse(200, detailBody({ version: 5, remindAt: latest, title: 'Reloaded' }))
    })
    h_.patchReply.mockImplementationOnce(() => jsonResponse(409, { error: { code: 'VERSION_CONFLICT' }, currentVersion: 4 }))
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03-20')
    await click(el, 'tasks-detail-editor-keep-reminder')
    await save(el)
    expect(shown(el, 'tasks-detail-editor-reminder-reloaded')).not.toBeNull()
    expect(shown(el, 'tasks-detail-editor-keep-reminder-status')).toBeNull()
    await click(el, 'tasks-detail-complete-button')
    expect(control(el, 'title').value).toBe('Reloaded')
    expect(shown(el, 'tasks-detail-editor-reminder-reloaded')).not.toBeNull()
    expect(shown(el, 'tasks-detail-editor-keep-reminder-status')).toBeNull()
    await click(el, 'tasks-detail-editor-remind-none')
    expect(shown(el, 'tasks-detail-editor-reminder-reloaded')).toBeNull()
    expect(shown(el, 'tasks-detail-editor-keep-reminder-status')).toBeNull()
    await save(el)
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([
      { expectedVersion: 3, dueDate: '2031-03-20', timeZone: 'Asia/Shanghai', remindAt: original },
      { expectedVersion: 5, dueDate: '2031-03-20', timeZone: 'Asia/Shanghai', remindAt: null },
    ])
  })

  it('a reload that adds a reminder shows no note when the reminder was never touched and started empty', async () => {
    const added = '2031-03-16T01:30:49.456Z'
    let reads = 0
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody(++reads === 1
      ? { remindAt: null }
      : { version: 4, remindAt: added })))
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03-20')
    await click(el, 'tasks-detail-complete-button')
    expect(detailReads()).toBe(2)
    expect(control(el, 'remind-at').checked).toBe(true)
    expectReminder(el, added)
    expect(shown(el, 'tasks-detail-editor-reminder-reloaded')).toBeNull()
  })

  it('a clean draft clears the note, so a new deadline edit does not bring it back', async () => {
    let reads = 0
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody(++reads === 1
      ? { remindAt: '2031-03-15T01:30:47.123Z' }
      : { version: 4, remindAt: '2031-03-16T01:30:49.456Z' })))
    h_.patchReply.mockImplementationOnce(() => jsonResponse(409, { error: { code: 'VERSION_CONFLICT' }, currentVersion: 4 }))
    const el = await mountAt('/tasks/t1')
    const previous = control(el, 'due-date').value
    await changeTo(el, 'due-date', '2031-03-20')
    await click(el, 'tasks-detail-editor-keep-reminder')
    await save(el)
    must(el, 'tasks-detail-editor-reminder-reloaded')
    await changeTo(el, 'due-date', previous)
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    await changeTo(el, 'due-date', '2031-03-21')
    must(el, 'tasks-detail-editor-keep-reminder')
    expect(shown(el, 'tasks-detail-editor-reminder-reloaded')).toBeNull()
  })

  it('a reload that already holds the new deadline leaves no note for a later deadline edit', async () => {
    let reads = 0
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody(++reads === 1
      ? { remindAt: '2031-03-15T01:30:47.123Z' }
      : { version: 4, dueAt: '2031-03-20T02:00:00.000Z', dueDate: '2031-03-20', remindAt: '2031-03-20T01:30:00.000Z' })))
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03-20')
    await click(el, 'tasks-detail-editor-keep-reminder')
    await click(el, 'tasks-detail-complete-button')
    expect(detailReads()).toBe(2)
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    await changeTo(el, 'due-date', '2031-03-21')
    must(el, 'tasks-detail-editor-keep-reminder')
    expect(shown(el, 'tasks-detail-editor-reminder-reloaded')).toBeNull()
  })

  it('exposes the reloaded reminder as a status and the keep button as pressed only once chosen, and the note goes away when the deadline change is undone', async () => {
    let reads = 0
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody(++reads === 1
      ? { remindAt: '2031-03-15T01:30:47.123Z' }
      : { version: 4, remindAt: '2031-03-16T01:30:49.456Z' })))
    h_.patchReply.mockImplementationOnce(() => jsonResponse(409, { error: { code: 'VERSION_CONFLICT' }, currentVersion: 4 }))
    const el = await mountAt('/tasks/t1')
    const previous = control(el, 'due-date').value
    // The title stays edited, so putting the due date back leaves other edits in place. The note then hides only because the deadline change is gone.
    await typeInto(el, 'title', 'Mine')
    await changeTo(el, 'due-date', '2031-03-20')
    expect(must(el, 'tasks-detail-editor-keep-reminder').getAttribute('aria-pressed')).toBe('false')
    await click(el, 'tasks-detail-editor-keep-reminder')
    expect(must(el, 'tasks-detail-editor-keep-reminder').getAttribute('aria-pressed')).toBe('true')
    await save(el)
    expect(must(el, 'tasks-detail-editor-reminder-reloaded').getAttribute('role')).toBe('status')
    await changeTo(el, 'due-date', previous)
    expect(shown(el, 'tasks-detail-editor-reminder-reloaded')).toBeNull()
    expect(control(el, 'title').value).toBe('Mine')
  })

  it.each([
    ['2031-03-18', false, false],
    ['2031-03', true, false],
    ['2031-03', true, true],
  ] as const)('completing a subtask preserves the parent draft, date text %s and unsent comment (incomplete: %s, retry: %s)', async (date, incomplete, retry) => {
    const child = { id: 't2', title: 'Part', status: 'open', completionMode: 'all', depth: 1 }
    const reload = deferred<Response>()
    h_.detailReply
      .mockReturnValueOnce(jsonResponse(200, detailBody({ children: [child] })))
      .mockReturnValueOnce(jsonResponse(200, detailBody({ ...child, parentId: 't1' })))
      .mockReturnValueOnce(reload.promise)
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await changeTo(el, 'due-date', date)
    const comment = must(el, 'tasks-detail-comment-input') as HTMLTextAreaElement
    comment.value = 'Still typing'
    comment.dispatchEvent(new Event('input'))
    await click(el, 'tasks-detail-child-toggle')
    expect(requests('POST', '/api/tasks/t2/complete')).toHaveLength(1)
    expect(detailReads()).toBe(2)
    if (incomplete) {
      const toggle = must(el, 'tasks-detail-child-toggle') as HTMLInputElement
      expect(toggle.disabled).toBe(true)
      expect(toggle.checked).toBe(false)
    }
    const refreshed = jsonResponse(200, detailBody({ description: 'Updated', children: [{ ...child, status: 'done' }] }))
    reload.resolve(retry ? jsonResponse(503, {}) : refreshed)
    await flush()
    if (retry) {
      expect(must(el, 'tasks-detail-error').getAttribute('role')).toBe('alert')
      expect(must(el, 'tasks-detail').style.display).toBe('none')
      h_.detailReply.mockReturnValueOnce(refreshed)
      await click(el, 'tasks-detail-child-retry')
      expect(detailReads()).toBe(3)
      expect(requests('POST', '/api/tasks/t2/complete')).toHaveLength(1)
      expect(must(el, 'tasks-detail').style.display).not.toBe('none')
    }
    expect(disabled(el, 'tasks-detail-child-toggle')).toBe(false)
    expect(control(el, 'description').value).toBe('Updated')
    expect(control(el, 'title').value).toBe('Mine')
    expect(control(el, 'due-date').value).toBe(date)
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(incomplete)
    expect((must(el, 'tasks-detail-comment-input') as HTMLTextAreaElement).value).toBe('Still typing')
    expect(patchBodies()).toEqual([])
  })

  it.each([false, true])('a subtask reload mentions a server update only when this task changed (%s)', async (changed) => {
    const child = { id: 't2', title: 'Part', status: 'open', completionMode: 'all', depth: 1 }
    h_.detailReply
      .mockReturnValueOnce(jsonResponse(200, detailBody({ children: [child] })))
      .mockReturnValueOnce(jsonResponse(200, detailBody({ ...child, parentId: 't1' })))
      .mockReturnValueOnce(jsonResponse(200, detailBody({ children: [{ ...child, status: 'done' }], ...(changed ? { version: 4, description: 'Updated' } : {}) })))
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await click(el, 'tasks-detail-child-toggle')
    expect(control(el, 'title').value).toBe('Mine')
    expect(shown(el, 'tasks-detail-editor-server-updated') !== null).toBe(changed)
  })

  it('a chosen list that the reload shows as holding the task goes back to the placeholder', async () => {
    const child = { id: 't2', title: 'Part', status: 'open', completionMode: 'all', depth: 1 }
    h_.detailReply
      .mockReturnValueOnce(jsonResponse(200, detailBody({ listIds: [], children: [child] })))
      .mockReturnValueOnce(jsonResponse(200, detailBody({ ...child, parentId: 't1' })))
      .mockReturnValueOnce(jsonResponse(200, detailBody({ listIds: ['tl_b'], children: [{ ...child, status: 'done' }] })))
    const el = await mountAt('/tasks/t1')
    const select = must(el, 'tasks-detail-lists-add-select') as HTMLSelectElement
    select.value = 'tl_b'
    select.dispatchEvent(new Event('change'))
    await flush()
    await click(el, 'tasks-detail-child-toggle')
    expect((must(el, 'tasks-detail-lists-add-select') as HTMLSelectElement).selectedIndex).toBe(0)
  })

  it.each([403, 404])('drops even an unfinished editor when a subtask refresh loses access (%s)', async (status) => {
    const child = { id: 't2', title: 'Part', status: 'open', completionMode: 'all', depth: 1 }
    h_.detailReply
      .mockReturnValueOnce(jsonResponse(200, detailBody({ children: [child] })))
      .mockReturnValueOnce(jsonResponse(200, detailBody({ ...child, parentId: 't1' })))
      .mockReturnValueOnce(jsonResponse(status, {}))
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03')
    await click(el, 'tasks-detail-child-toggle')
    expect(shown(el, 'tasks-detail')).toBeNull()
    expect(shown(el, status === 403 ? 'tasks-detail-forbidden' : 'tasks-detail-not-found')).toBeTruthy()
    // Reading again cannot help here, so no retry is offered.
    expect(shown(el, 'tasks-detail-child-refresh-error')).toBeNull()
  })

  it('an unsaved draft survives an M3 action\'s reload, and the viewer is told the server changed', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await addAssignee(el)
    expect(requests('POST', '/api/tasks/t1/assignees')).toHaveLength(1)
    expect(detailReads()).toBe(2)
    expect(control(el, 'title').value).toBe('Mine')
    expect(text(el, 'tasks-detail-editor-server-updated')).toBe('服务端已更新；你未保存的修改仍保留')
    expect(must(el, 'tasks-detail-editor-server-updated').getAttribute('role')).toBe('status')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"title":"Mine"}'])
  })

  it('across that reload, a field the viewer did not change takes the reloaded value', async () => {
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      return jsonResponse(200, detailBody(reads === 1 ? {} : { version: 4, startDate: '2031-03-01' }))
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await addAssignee(el)
    expect(control(el, 'start-date').value).toBe('2031-03-01')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":4,"title":"Mine"}'])
  })

  it("[fe-19] across two such reloads the second rebases on the first, so the first reload's values never count as the viewer's", async () => {
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      if (reads === 1) return jsonResponse(200, detailBody())
      if (reads === 2) return jsonResponse(200, detailBody({ version: 4, title: 'Theirs1' }))
      return jsonResponse(200, detailBody({ version: 5, title: 'Theirs2' }))
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'description', 'Mine')
    await addAssignee(el)
    expect(control(el, 'title').value).toBe('Theirs1')
    await click(el, 'tasks-detail-complete-button')
    expect(control(el, 'title').value).toBe('Theirs2')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":5,"description":"Mine"}'])
  })

  it('a reload that brings the server to the draft leaves nothing unsaved: no notice, nothing to save', async () => {
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      return jsonResponse(200, detailBody(reads === 1 ? {} : { version: 4, title: 'Mine' }))
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await addAssignee(el)
    expect(detailReads()).toBe(2)
    expect(control(el, 'title').value).toBe('Mine')
    expect(shown(el, 'tasks-detail-editor-server-updated')).toBeNull()
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
  })

  it('a clean draft takes the reloaded values with no notice', async () => {
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      return jsonResponse(200, detailBody(reads === 1 ? {} : { version: 4, title: 'Renamed' }))
    })
    const el = await mountAt('/tasks/t1')
    await addAssignee(el)
    expect(control(el, 'title').value).toBe('Renamed')
    expect(shown(el, 'tasks-detail-editor-server-updated')).toBeNull()
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
  })

  it('a route edge drops the draft: another task shows its own values, and coming back shows the server values', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await discardAndGo(el, '/tasks/t2')
    expect(control(el, 'title').value).toBe('Title-t2')
    expect(shown(el, 'tasks-detail-editor-server-updated')).toBeNull()
    await go('/tasks/t1')
    expect(control(el, 'title').value).toBe('Plan')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
  })

  it('a route edge drops a conflict state and an inline error', async () => {
    h_.patchReply.mockImplementationOnce(() => jsonResponse(409, { error: { code: 'VERSION_CONFLICT' }, currentVersion: 4 }))
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    must(el, 'tasks-detail-editor-conflict')
    await discardAndGo(el, '/tasks/t2')
    expect(shown(el, 'tasks-detail-editor-conflict')).toBeNull()
    expect(must(el, 'tasks-detail-editor').getAttribute('data-phase')).toBe('idle')
    await typeInto(el, 'title', '')
    await save(el)
    must(el, 'tasks-detail-editor-title-error')
    await discardAndGo(el, '/tasks/t1')
    expect(editorErrors(el)).toEqual([])
  })
})

function unloadPrevented(): boolean {
  const event = new Event('beforeunload', { cancelable: true })
  window.dispatchEvent(event)
  return event.defaultPrevented
}

function typeComment(el: HTMLElement, value: string, field = 'tasks-detail-comment-input'): HTMLTextAreaElement {
  const input = must(el, field) as HTMLTextAreaElement
  input.value = value
  input.dispatchEvent(new Event('input'))
  return input
}

describe('task leave prompt', () => {
  it('guards a new comment on Back, Forward, the list link and other pages', async () => {
    const el = await mountAt('/tasks/a')
    await go('/tasks/b')
    await go('/tasks/c')
    router!.back()
    await flush(30)
    const input = typeComment(el, 'Still typing')
    expect(unloadPrevented()).toBe(true)
    for (const leave of [() => router!.back(), () => router!.forward(), () => must(el, 'tasks-detail-back-link').click()]) {
      input.focus()
      leave()
      await flush(30)
      expect(router!.currentRoute.value.path).toBe('/tasks/b')
      expect(text(el, 'tasks-description-leave')).toContain('有未保存的评论')
      expect(document.activeElement).toBe(must(el, 'tasks-description-continue'))
      await click(el, 'tasks-description-continue')
      await flush(30)
      expect(router!.options.history.location).toBe('/tasks/b')
      expect(document.activeElement).toBe(input)
      expect(input.value).toBe('Still typing')
    }
    await go('/tasks/b?tab=details#top')
    expect(input.value).toBe('Still typing')
    await discardAndGo(el, '/multitable/s/v')
    expect(router!.currentRoute.value.path).toBe('/multitable/s/v')
    expect(unloadPrevented()).toBe(false)
  })

  it('asks once for task and comment drafts and keeps both on continue', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Not saved')
    const input = typeComment(el, 'Not sent')
    const leave = go('/tasks/t2')
    await flush(30)
    expect(shownAll(el, 'tasks-description-leave')).toHaveLength(1)
    expect(text(el, 'tasks-description-leave')).toContain('任务有未保存的修改')
    expect(text(el, 'tasks-description-leave')).toContain('有未保存的评论')
    await click(el, 'tasks-description-continue')
    await leave
    expect(control(el, 'title').value).toBe('Not saved')
    expect(input.value).toBe('Not sent')
    await discardAndGo(el, '/tasks/t2')
    expect(router!.currentRoute.value.path).toBe('/tasks/t2')
    expect(unloadPrevented()).toBe(false)
  })

  it('keeps a waiting navigation guarded when only the task save succeeds', async () => {
    const pending = deferred<Response>()
    h_.patchReply.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Saving')
    typeComment(el, 'Not sent')
    await save(el)
    const leave = go('/tasks/t2')
    await flush(30)
    must(el, 'tasks-description-saving')
    pending.resolve(jsonResponse(200, { id: 't1', version: 4 }))
    await flush(30)
    expect(detailReads('t2')).toBe(0)
    expect(unloadPrevented()).toBe(true)
    expect(text(el, 'tasks-description-leave')).toContain('有未保存的评论')
    expect(text(el, 'tasks-description-leave')).not.toContain('任务有未保存的修改')
    expect((must(el, 'tasks-detail-comment-input') as HTMLTextAreaElement).value).toBe('Not sent')
    await click(el, 'tasks-description-discard')
    await leave
    expect(router!.currentRoute.value.path).toBe('/tasks/t2')
  })

  it('guards a title edit but ignores reverted changes and same-task query changes', async () => {
    const el = await mountAt('/tasks/t1')
    expect(unloadPrevented()).toBe(false)
    await typeInto(el, 'description', ' ')
    expect(unloadPrevented()).toBe(true)
    await go('/tasks/t1?tab=details#top')
    expect(control(el, 'description').value).toBe(' ')
    await typeInto(el, 'description', '')
    expect(unloadPrevented()).toBe(false)
    await typeInto(el, 'title', 'Title only')
    expect(unloadPrevented()).toBe(true)
    const leave = go('/tasks/t2')
    await flush(30)
    expect(text(el, 'tasks-description-leave')).toContain('任务有未保存的修改')
    await click(el, 'tasks-description-discard')
    await leave
    expect(control(el, 'title').value).toBe('Title-t2')
  })

  it('guards reminder edits in English', async () => {
    h_.zh = false
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-editor-remind-none')
    expect(unloadPrevented()).toBe(true)
    const leave = go('/tasks')
    await flush(30)
    expect(text(el, 'tasks-description-leave')).toContain('You have unsaved changes to this task.')
    await click(el, 'tasks-description-continue')
    await leave
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
  })

  it.each(['continue', 'discard'])('keeps the address, editor and write together after two Back presses and %s', async (choice) => {
    const el = await mountAt('/tasks/a')
    await go('/tasks/b')
    await go('/tasks/c')
    await typeInto(el, 'description', 'From C')
    router!.back()
    await flush(30)
    must(el, 'tasks-description-leave')
    router!.back()
    await flush(30)
    expect(shownAll(el, 'tasks-description-leave')).toHaveLength(1)
    await save(el)
    expect(h_.patchReply).not.toHaveBeenCalled()
    await click(el, `tasks-description-${choice}`)
    await flush(30)
    const id = choice === 'discard' ? 'a' : 'c'
    expect(router!.options.history.location).toBe(`/tasks/${id}`)
    expect(router!.currentRoute.value.fullPath).toBe(`/tasks/${id}`)
    expect(text(el, 'tasks-detail-title')).toBe(`Title-${id}`)
    expect(control(el, 'title').value).toBe(`Title-${id}`)
    expect(control(el, 'description').value).toBe(choice === 'discard' ? '' : 'From C')
    await typeInto(el, 'title', 'After navigation')
    await save(el)
    expect(h_.patchReply.mock.calls.map(([task]) => task)).toEqual([id])
  })

  it('restores all Back presses even when an intermediate navigation never reaches the prompt', async () => {
    const el = await mountAt('/tasks/a')
    await go('/tasks/b')
    await go('/tasks/c')
    await go('/tasks/d')
    await typeInto(el, 'description', 'From D')
    router!.back()
    await flush(30)
    must(el, 'tasks-description-leave')
    router!.back()
    router!.back()
    await flush(30)
    expect(router!.options.history.location).toBe('/tasks/a')
    await click(el, 'tasks-description-continue')
    await flush(30)
    expect(router!.options.history.location).toBe('/tasks/d')
    expect(router!.currentRoute.value.path).toBe('/tasks/d')
    expect(control(el, 'description').value).toBe('From D')
  })

  it('stays on the task when the draft becomes clean while deciding', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'description', 'Rewrite')
    const leave = go('/tasks/t2')
    await flush(30)
    must(el, 'tasks-description-leave')
    control(el, 'description').focus()
    await typeInto(el, 'description', '')
    await leave
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    expect(router!.options.history.location).toBe('/tasks/t1')
    expect(detailReads('t2')).toBe(0)
    expect(document.activeElement).toBe(control(el, 'description'))
    await typeInto(el, 'description', 'Replacement')
    expect(unloadPrevented()).toBe(true)
  })

  it('guards child, parent and back links, ignores held Enter and restores focus on cancel', async () => {
    const child = { id: 't2', title: 'Part', status: 'open', completionMode: 'any', depth: 2 }
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ parentId: 'p1', depth: 1, children: [child], description: 'Old' })))
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'description', '')
    const link = must(el, 'tasks-detail-child').querySelector('a')!
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    link.focus()
    link.click()
    await flush(30)
    expect(confirm).not.toHaveBeenCalled()
    confirm.mockRestore()
    expect(detailReads('t2')).toBe(0)
    expect(text(el, 'tasks-description-continue')).toBe('继续编辑')
    expect(text(el, 'tasks-description-discard')).toBe('放弃修改')
    expect(document.activeElement).toBe(must(el, 'tasks-description-continue'))
    for (const id of ['tasks-description-continue', 'tasks-description-discard']) {
      for (const repeat of [true, false]) {
        const enter = new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })
        must(el, id).dispatchEvent(enter)
        expect(enter.defaultPrevented).toBe(repeat)
      }
    }
    await click(el, 'tasks-description-continue')
    expect(document.activeElement).toBe(link)
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    expect(control(el, 'description').value).toBe('')
    await click(el, 'tasks-detail-back-link')
    await flush()
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    await click(el, 'tasks-description-continue')
    await click(el, 'tasks-detail-parent-link')
    await flush()
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    await click(el, 'tasks-description-discard')
    await flush()
    expect(router!.currentRoute.value.path).toBe('/tasks/p1')
    expect(unloadPrevented()).toBe(false)
    expect(patchBodies()).toEqual([])
  })

  it('holds browser Back and navigation outside the task view even with the same id', async () => {
    const el = await mountAt('/tasks')
    await go('/tasks/t1')
    await typeInto(el, 'description', 'Mine')
    router!.back()
    await flush(30)
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    await click(el, 'tasks-description-continue')
    expect(control(el, 'description').value).toBe('Mine')
    router!.addRoute({ path: '/task-lists/:id', component: MultitableStub })
    const leave = router!.push('/task-lists/t1')
    await flush(30)
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    await click(el, 'tasks-description-discard')
    await leave
    expect(router!.currentRoute.value.path).toBe('/task-lists/t1')
    expect(unloadPrevented()).toBe(false)
    await go('/tasks/t1')
    expect(control(el, 'description').value).toBe('')
  })

  it.each([500, 409])('allows Escape during save and still protects the draft after a %i', async (status) => {
    const pending = deferred<Response>()
    h_.patchReply.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'description', 'Mine')
    await save(el)
    expect(unloadPrevented()).toBe(true)
    const back = must(el, 'tasks-detail-back-link')
    back.focus()
    back.click()
    await flush(30)
    const saving = must(el, 'tasks-description-saving')
    expect(saving.textContent).toContain('正在保存')
    expect(shown(el, 'tasks-description-discard')).toBeNull()
    expect(document.activeElement).toBe(saving)
    saving.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, isComposing: true }))
    await flush()
    must(el, 'tasks-description-leave')
    saving.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flush()
    expect(document.activeElement).toBe(back)
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    pending.resolve(jsonResponse(status, status === 409 ? { error: { code: 'VERSION_CONFLICT' }, currentVersion: 4 } : {}))
    await flush()
    expect(unloadPrevented()).toBe(true)
    const leave = router!.push('/tasks/t2')
    await flush(30)
    must(el, 'tasks-description-discard')
    await click(el, 'tasks-description-continue')
    await leave
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    expect(control(el, 'description').value).toBe('Mine')
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ description: 'Mine', version: 5 })))
    await save(el)
    expect(control(el, 'description').value).toBe('Mine')
    expect(unloadPrevented()).toBe(false)
    await go('/tasks')
    expect(router!.currentRoute.value.path).toBe('/tasks')
  })

  it.each(['offline', 'validation'])('offers both choices only once the save fails (%s)', async (failure) => {
    const pending = deferred<void>()
    h_.patchReply.mockImplementationOnce(async () => {
      await pending.promise
      if (failure === 'offline') throw new Error('offline')
      return jsonResponse(422, { error: { code: 'INVALID_TITLE' } })
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Saving')
    await save(el)
    const leave = go('/tasks/t2')
    await flush(30)
    expect(text(el, 'tasks-description-leave')).toContain('正在保存')
    expect(shown(el, 'tasks-description-discard')).toBeNull()
    pending.resolve()
    await flush(30)
    expect(shown(el, 'tasks-description-saving')).toBeNull()
    expect(text(el, 'tasks-description-leave').includes('修改可能已保存')).toBe(failure === 'offline')
    expect(text(el, 'tasks-description-continue')).toBe('继续编辑')
    expect(text(el, 'tasks-description-discard')).toBe('放弃修改')
    expect(control(el, 'title').value).toBe('Saving')
    expect(detailReads('t2')).toBe(0)
    await click(el, 'tasks-description-discard')
    await leave
    expect(router!.currentRoute.value.path).toBe('/tasks/t2')
  })

  it('releases a waiting navigation only after a successful save', async () => {
    const pending = deferred<Response>()
    h_.patchReply.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'description', 'Mine')
    await save(el)
    const leave = router!.push('/tasks/t2')
    await flush(30)
    must(el, 'tasks-description-leave')
    expect(detailReads('t2')).toBe(0)
    expect(shown(el, 'tasks-description-discard')).toBeNull()
    pending.resolve(jsonResponse(200, { id: 't1', version: 4 }))
    await flush(30)
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    await leave
    expect(router!.currentRoute.value.path).toBe('/tasks/t2')
    expect(unloadPrevented()).toBe(false)
  })

  it('uses the last destination when another navigation interrupts a pending save', async () => {
    const pending = deferred<Response>()
    h_.patchReply.mockReturnValueOnce(pending.promise)
    const el = await mountAt('/tasks/a')
    await go('/tasks/b')
    await typeInto(el, 'title', 'Saving B')
    await save(el)
    router!.back()
    await flush(30)
    must(el, 'tasks-description-saving')
    const leave = go('/tasks/c')
    await flush(30)
    expect(shown(el, 'tasks-description-discard')).toBeNull()
    pending.resolve(jsonResponse(200, { id: 'b', version: 4 }))
    await leave
    expect(router!.options.history.location).toBe('/tasks/c')
    expect(router!.currentRoute.value.path).toBe('/tasks/c')
    expect(control(el, 'title').value).toBe('Title-c')
    expect(detailReads('a')).toBe(1)
    expect(h_.patchReply.mock.calls.map(([id]) => id)).toEqual(['b'])
  })
})

// ---------------------------------------------------------------------------------------------
// One action at a time across the whole detail page
// ---------------------------------------------------------------------------------------------

describe('FE-4 — one detail action at a time', () => {
  it('while the editor saves, the M3 actions and the lists section are disabled, and a second submit sends nothing', async () => {
    const pending = deferred<Response>()
    h_.patchReply.mockImplementationOnce(() => pending.promise)
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    expect(must(el, 'tasks-detail-editor').getAttribute('data-phase')).toBe('pending')
    expect(disabled(el, 'tasks-detail-complete-button')).toBe(true)
    expect(disabled(el, 'tasks-detail-delete')).toBe(true)
    expect(disabled(el, 'tasks-detail-lists-remove')).toBe(true)
    expect(disabled(el, 'tasks-detail-lists-add-submit')).toBe(true)
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    expect(control(el, 'title').disabled).toBe(true)
    must(el, 'tasks-detail-editor-form').dispatchEvent(new Event('submit', { cancelable: true }))
    await flush()
    expect(patchBodies()).toHaveLength(1)

    pending.resolve(jsonResponse(200, { id: 't1', version: 4 }))
    await flush()
    expect(disabled(el, 'tasks-detail-complete-button')).toBe(false)
  })

  it('while an M3 action is in flight, the editor and the lists section are disabled, and their submits send nothing', async () => {
    const pending = deferred<Response>()
    h_.completeReply.mockImplementationOnce(() => pending.promise)
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    const select = must(el, 'tasks-detail-lists-add-select') as HTMLSelectElement
    select.value = 'tl_b'
    select.dispatchEvent(new Event('change'))
    await flush()
    await click(el, 'tasks-detail-complete-button')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    expect(control(el, 'title').disabled).toBe(true)
    expect(control(el, 'time-zone').disabled).toBe(true)
    expect(disabled(el, 'tasks-detail-editor-use-browser-zone')).toBe(true)
    expect(disabled(el, 'tasks-detail-lists-remove')).toBe(true)
    expect(disabled(el, 'tasks-detail-lists-add-submit')).toBe(true)
    must(el, 'tasks-detail-editor-form').dispatchEvent(new Event('submit', { cancelable: true }))
    must(el, 'tasks-detail-lists-add-form').dispatchEvent(new Event('submit', { cancelable: true }))
    await flush()
    expect(patchBodies()).toEqual([])
    expect(requests('POST', '/api/task-lists/tl_b/items')).toEqual([])

    pending.resolve(jsonResponse(200, { done: true }))
    await flush()
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
  })

  it('while a task is being added to a list, the M3 actions and the editor are disabled', async () => {
    const pending = deferred<Response>()
    h_.addItemReply.mockImplementationOnce(() => pending.promise)
    const el = await mountAt('/tasks/t1')
    const select = must(el, 'tasks-detail-lists-add-select') as HTMLSelectElement
    select.value = 'tl_b'
    select.dispatchEvent(new Event('change'))
    await flush()
    await click(el, 'tasks-detail-lists-add-submit')
    expect(requests('POST', '/api/task-lists/tl_b/items')).toHaveLength(1)
    expect(disabled(el, 'tasks-detail-complete-button')).toBe(true)
    expect(disabled(el, 'tasks-detail-delete')).toBe(true)
    expect(control(el, 'title').disabled).toBe(true)
    expect(disabled(el, 'tasks-detail-lists-remove')).toBe(true)

    pending.resolve(jsonResponse(200, { listId: 'tl_b', taskId: 't1' }))
    await flush()
    expect(disabled(el, 'tasks-detail-complete-button')).toBe(false)
  })

  it('while a task is being removed from a list, the M3 actions, the editor and the picker are disabled', async () => {
    const pending = deferred<Response>()
    h_.removeItemReply.mockImplementationOnce(() => pending.promise)
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-lists-remove')
    await click(el, 'tasks-detail-lists-remove-confirm-yes')
    expect(requests('DELETE', '/api/task-lists/tl_a/items/t1')).toHaveLength(1)
    expect(disabled(el, 'tasks-detail-complete-button')).toBe(true)
    expect(disabled(el, 'tasks-detail-delete')).toBe(true)
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    expect(control(el, 'title').disabled).toBe(true)
    expect(disabled(el, 'tasks-detail-lists-add-submit')).toBe(true)
    expect(disabled(el, 'tasks-detail-lists-remove-confirm-yes')).toBe(true)

    pending.resolve(jsonResponse(200, { listId: 'tl_a', taskId: 't1' }))
    await flush()
    expect(disabled(el, 'tasks-detail-complete-button')).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------
// Results that land after a route edge
// ---------------------------------------------------------------------------------------------

describe('FE-4 — late results', () => {
  // A login redirect can interrupt a save. Reuse the view to exercise its action token across routes.
  async function redirectToLogin(): Promise<void> {
    router!.addRoute({ path: '/login', component: TasksView })
    await go('/login')
  }

  it('a save answered after moving to another task touches nothing there; a due-date change still notifies the badge', async () => {
    const pending = deferred<Response>()
    h_.patchReply.mockImplementationOnce(() => pending.promise)
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03-16')
    await save(el)
    await redirectToLogin()
    await go('/tasks/t2')
    pending.resolve(jsonResponse(200, { id: 't1', version: 4 }))
    await flush()
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(detailReads('t1')).toBe(1)
    expect(control(el, 'title').value).toBe('Title-t2')
    expect(control(el, 'due-date').value).toBe('2031-03-15')
    expect(disabled(el, 'tasks-detail-complete-button')).toBe(false)
  })

  it('a title-only save answered late does not notify', async () => {
    const pending = deferred<Response>()
    h_.patchReply.mockImplementationOnce(() => pending.promise)
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    await redirectToLogin()
    await go('/tasks/t2')
    pending.resolve(jsonResponse(200, { id: 't1', version: 4 }))
    await flush()
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('leave and come back to the same task: a late 409 neither reloads nor shows a conflict', async () => {
    const pending = deferred<Response>()
    h_.patchReply.mockImplementationOnce(() => pending.promise)
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    await redirectToLogin()
    await go('/tasks')
    await go('/tasks/t1')
    expect(detailReads()).toBe(2)
    pending.resolve(jsonResponse(409, { error: { code: 'VERSION_CONFLICT' }, currentVersion: 4 }))
    await flush()
    expect(detailReads()).toBe(2)
    expect(shown(el, 'tasks-detail-editor-conflict')).toBeNull()
    expect(control(el, 'title').value).toBe('Plan')
  })

  it('leave and come back to the same task: a late 422 paints no field error', async () => {
    const pending = deferred<Response>()
    h_.patchReply.mockImplementationOnce(() => pending.promise)
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    await redirectToLogin()
    await go('/tasks')
    await go('/tasks/t1')
    pending.resolve(jsonResponse(422, { error: { code: 'INVALID_TITLE' } }))
    await flush()
    expect(editorErrors(el)).toEqual([])
    expect(shown(el, 'tasks-action-error')).toBeNull()
  })

  it('leave and come back while the reload after a 409 is in flight: the page shown afterwards is not in conflict', async () => {
    h_.patchReply.mockImplementationOnce(() => jsonResponse(409, { error: { code: 'VERSION_CONFLICT' }, currentVersion: 4 }))
    const slowReload = deferred<Response>()
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      return reads === 2 ? slowReload.promise : jsonResponse(200, detailBody())
    })
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await save(el)
    await discardAndGo(el, '/tasks')
    await go('/tasks/t1')
    expect(must(el, 'tasks-detail-editor').getAttribute('data-phase')).toBe('idle')
    slowReload.resolve(jsonResponse(200, detailBody({ version: 4 })))
    await flush()
    expect(must(el, 'tasks-detail-editor').getAttribute('data-phase')).toBe('idle')
    expect(shown(el, 'tasks-detail-editor-conflict')).toBeNull()
    expect(control(el, 'title').value).toBe('Plan')
  })

  it('an add answered after moving to another task reloads nothing and paints no error', async () => {
    const pending = deferred<Response>()
    h_.addItemReply.mockImplementationOnce(() => pending.promise)
    const el = await mountAt('/tasks/t1')
    const select = must(el, 'tasks-detail-lists-add-select') as HTMLSelectElement
    select.value = 'tl_b'
    select.dispatchEvent(new Event('change'))
    await flush()
    await click(el, 'tasks-detail-lists-add-submit')
    await go('/tasks/t2')
    pending.resolve(jsonResponse(404, { error: { code: 'NOT_FOUND' } }))
    await flush()
    expect(detailReads('t1')).toBe(1)
    expect(shown(el, 'tasks-detail-lists-error')).toBeNull()
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  async function removeFromAlphaThenMoveToT2(el: HTMLElement): Promise<void> {
    await click(el, 'tasks-detail-lists-remove')
    await click(el, 'tasks-detail-lists-remove-confirm-yes')
    expect(requests('DELETE', '/api/task-lists/tl_a/items/t1')).toHaveLength(1)
    await go('/tasks/t2')
  }

  it('a remove answered 404 after moving to another task paints no banner there', async () => {
    const pending = deferred<Response>()
    h_.removeItemReply.mockImplementationOnce(() => pending.promise)
    const el = await mountAt('/tasks/t1')
    await removeFromAlphaThenMoveToT2(el)
    pending.resolve(jsonResponse(404, { error: { code: 'NOT_FOUND' } }))
    await flush()
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(control(el, 'title').value).toBe('Title-t2')
  })

  it('a remove answered ok after moving to another task does not reload the task it came from', async () => {
    const pending = deferred<Response>()
    h_.removeItemReply.mockImplementationOnce(() => pending.promise)
    const el = await mountAt('/tasks/t1')
    await removeFromAlphaThenMoveToT2(el)
    pending.resolve(jsonResponse(200, { listId: 'tl_a', taskId: 't1' }))
    await flush()
    expect(detailReads('t1')).toBe(1)
    expect(control(el, 'title').value).toBe('Title-t2')
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------------------------
// The lists section
// ---------------------------------------------------------------------------------------------

describe('FE-4 lists section', () => {
  function listRows(el: HTMLElement): Array<{ id: string | null; name: string; notMember: boolean }> {
    return shownAll(el, 'tasks-detail-lists-item').map((row) => ({
      id: row.getAttribute('data-list-id'),
      name: row.querySelector('[data-testid="tasks-detail-lists-item-name"]')?.textContent ?? '',
      notMember: row.querySelector('[data-testid="tasks-detail-lists-not-member"]') !== null,
    }))
  }

  function pickerOptions(el: HTMLElement): string[] {
    return Array.from((must(el, 'tasks-detail-lists-add-select') as HTMLSelectElement).options).map((option) => option.value)
  }

  async function pick(el: HTMLElement, listId: string): Promise<void> {
    const select = must(el, 'tasks-detail-lists-add-select') as HTMLSelectElement
    select.value = listId
    select.dispatchEvent(new Event('change'))
    await flush()
  }

  it('is absent when the detail carries no listIds, and the viewer\'s lists are still read once on entry', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, (() => {
      const body = detailBody()
      delete body.listIds
      return body
    })()))
    const el = await mountAt('/tasks/t1')
    must(el, 'tasks-detail-editor')
    expect(shown(el, 'tasks-detail-lists')).toBeNull()
    expect(requests('GET', '/api/task-lists?includeArchived=true&limit=100&offset=0')).toHaveLength(1)
  })

  it('names the lists that are mine and marks an id that is not one of them', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ listIds: ['tl_a', 'tl_x'] })))
    const el = await mountAt('/tasks/t1')
    expect(listRows(el)).toEqual([
      { id: 'tl_a', name: 'Alpha', notMember: false },
      { id: 'tl_x', name: 'tl_x', notMember: true },
    ])
    expect(text(el, 'tasks-detail-lists-not-member')).toBe('（你不是成员）')
  })

  it('an empty listIds says the task is in no list', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ listIds: [] })))
    const el = await mountAt('/tasks/t1')
    expect(text(el, 'tasks-detail-lists-empty')).toBe('尚未加入任何清单')
    expect(shownAll(el, 'tasks-detail-lists-item')).toEqual([])
  })

  it('while my lists are loading, ids show as they are and the picker waits', async () => {
    const pending = deferred<Response>()
    h_.myListsReply.mockImplementation(() => pending.promise)
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ listIds: ['tl_a', 'tl_x'] })))
    const el = await mountAt('/tasks/t1')
    expect(listRows(el)).toEqual([
      { id: 'tl_a', name: 'tl_a', notMember: false },
      { id: 'tl_x', name: 'tl_x', notMember: false },
    ])
    must(el, 'tasks-detail-lists-mine-loading')
    expect(shown(el, 'tasks-detail-lists-add-form')).toBeNull()
    pending.resolve(jsonResponse(200, { items: MY_LISTS, total: MY_LISTS.length }))
    await flush()
    expect(listRows(el)[0]).toEqual({ id: 'tl_a', name: 'Alpha', notMember: false })
    must(el, 'tasks-detail-lists-add-form')
  })

  it('when my lists cannot be read, ids show as they are, a note says why, and there is no picker', async () => {
    h_.myListsReply.mockImplementation(() => jsonResponse(500, {}))
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ listIds: ['tl_a', 'tl_x'] })))
    const el = await mountAt('/tasks/t1')
    expect(listRows(el).map((row) => [row.name, row.notMember])).toEqual([['tl_a', false], ['tl_x', false]])
    expect(text(el, 'tasks-detail-lists-mine-unavailable')).toBe('暂时无法读取你的清单，清单以 ID 显示')
    expect(shown(el, 'tasks-detail-lists-add-form')).toBeNull()
    must(el, 'tasks-detail')
  })

  it('when my lists are cut short at the page bound, an unknown id is not marked as not mine', async () => {
    h_.myListsReply.mockImplementation((query: string) => {
      const offset = Number(new URLSearchParams(query).get('offset'))
      return jsonResponse(200, { items: offset === 0 ? MY_LISTS : [], total: 3000 })
    })
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ listIds: ['tl_a', 'tl_x'] })))
    const el = await mountAt('/tasks/t1')
    expect(listRows(el)).toEqual([
      { id: 'tl_a', name: 'Alpha', notMember: false },
      { id: 'tl_x', name: 'tl_x', notMember: false },
    ])
  })

  it('reads every page of my lists, archived ones included', async () => {
    const second = taskList('tl_z', 'Zeta', 'edit')
    h_.myListsReply.mockImplementation((query: string) => {
      const offset = Number(new URLSearchParams(query).get('offset'))
      return jsonResponse(200, { items: offset === 0 ? MY_LISTS : offset === 3 ? [second] : [], total: 4 })
    })
    const el = await mountAt('/tasks/t1')
    expect(requests('GET', '/api/task-lists?includeArchived=true&limit=100&offset=0')).toHaveLength(1)
    expect(requests('GET', '/api/task-lists?includeArchived=true&limit=100&offset=3')).toHaveLength(1)
    expect(pickerOptions(el)).toEqual(['', 'tl_b', 'tl_z'])
  })

  it('the picker offers only my edit / owner lists that do not hold the task yet', async () => {
    const el = await mountAt('/tasks/t1')
    expect(pickerOptions(el)).toEqual(['', 'tl_b'])
    expect(disabled(el, 'tasks-detail-lists-add-submit')).toBe(true)
  })

  it.each([[true, '已归档'], [false, 'Archived']] as const)('marks archived rows and options without changing eligibility (zh=%s)', async (zh, mark) => {
    h_.zh = zh
    const items = MY_LISTS.map((list) => ({ ...list, archivedAt: list.updatedAt }))
    h_.myListsReply.mockImplementation(() => jsonResponse(200, { items, total: items.length }))
    const el = await mountAt('/tasks/t1')
    expect(listRows(el)[0].name).toBe(`Alpha · ${mark}`)
    expect(pickerOptions(el)).toEqual(['', 'tl_b'])
    const option = (must(el, 'tasks-detail-lists-add-select') as HTMLSelectElement).options[1]
    expect(option.text).toBe(`Beta · ${mark}`)
    expect(option.disabled).toBe(false)
    await pick(el, 'tl_b')
    await click(el, 'tasks-detail-lists-add-submit')
    expect(requests('POST', '/api/task-lists/tl_b/items')).toHaveLength(1)
  })

  it('distinguishes shared list names across rows, remove buttons and options', async () => {
    const items = [
      taskList('tl_a', 'Alpha', 'owner'),
      taskList('tl_b', 'Alpha', 'edit'),
      taskList('tl_c', 'Beta', 'owner'),
      taskList('tl_d', 'Beta', 'edit'),
      taskList('tl_e', 'Gamma', 'read'),
      taskList('tl_f', 'Gamma', 'owner'),
    ]
    h_.myListsReply.mockImplementation(() => jsonResponse(200, { items, total: items.length }))
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ listIds: ['tl_a', 'tl_e', 'tl_f'] })))
    const el = await mountAt('/tasks/t1')
    expect(listRows(el).map((row) => row.name)).toEqual(['Alpha · tl_a', 'Gamma · tl_e', 'Gamma · tl_f'])
    expect(must(el, 'tasks-detail-lists-remove').getAttribute('aria-label')).toBe('将此任务移出「Alpha · tl_a」')
    const select = must(el, 'tasks-detail-lists-add-select') as HTMLSelectElement
    expect(Array.from(select.options).slice(1).map((option) => option.text)).toEqual(['Alpha · tl_b', 'Beta · tl_c', 'Beta · tl_d'])
  })

  it('with nothing to offer, the picker is replaced by a note', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ listIds: ['tl_a', 'tl_b'] })))
    const el = await mountAt('/tasks/t1')
    expect(text(el, 'tasks-detail-lists-no-candidates')).toBe('没有可加入的清单')
    expect(shown(el, 'tasks-detail-lists-add-form')).toBeNull()
  })

  it('protects an incomplete draft through a same-task list refresh', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'due-date', '2031-03-16')
    await typeInto(el, 'due-date', '2031-02-29')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    await pick(el, 'tl_b')
    await click(el, 'tasks-detail-lists-add-submit')
    expect(detailReads()).toBe(2)
    expect(control(el, 'due-date').value).toBe('2031-02-29')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    await save(el)
    expect(requests('PATCH', '/api/tasks/t1')).toHaveLength(0)
  })

  it('keeps a directly invalidated due date through a list refresh, then Escape adopts the latest date', async () => {
    let reads = 0
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody(++reads === 1 ? {} : {
      version: reads === 2 ? 4 : 5,
      title: reads === 2 ? 'Plan' : 'Mine',
      dueAt: '2031-03-20T02:00:00.000Z',
      dueDate: '2031-03-20',
      listIds: ['tl_a', 'tl_b'],
    })))
    const el = await mountAt('/tasks/t1')
    expect(control(el, 'due-date').value).toBe('2031-03-15')
    await typeInto(el, 'title', 'Mine')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
    await typeInto(el, 'due-date', '2031-02-29')
    expect(control(el, 'due-date').value).toBe('2031-02-29')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    await pick(el, 'tl_b')
    await click(el, 'tasks-detail-lists-add-submit')
    expect(detailReads()).toBe(2)
    expect(control(el, 'title').value).toBe('Mine')
    expect(control(el, 'title').disabled).toBe(false)
    expect(control(el, 'due-date').value).toBe('2031-02-29')
    expect(control(el, 'due-date').disabled).toBe(false)
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    await save(el)
    expect(patchBodies()).toEqual([])
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    control(el, 'due-date').dispatchEvent(escape)
    await flush()
    expect(escape.defaultPrevented).toBe(true)
    expect(control(el, 'due-date').value).toBe('2031-03-20')
    expect(control(el, 'title').value).toBe('Mine')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
    await save(el)
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([{ expectedVersion: 4, title: 'Mine' }])
  })

  it.each(['today', 'numeric', 'escape'] as const)('handles %s after a same-task reload with a pending date', async (recovery) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-21T03:00:00Z'))
      const original = '2026-12-21'
      const latest = '2026-12-22'
      let reads = 0
      h_.detailReply.mockImplementation(() => {
        reads += 1
        const dueDate = reads === 2 ? latest : original
        return jsonResponse(200, detailBody({
          version: reads + 2,
          dueAt: `${dueDate}T02:00:00.000Z`,
          dueDate,
          listIds: reads === 1 ? ['tl_a'] : ['tl_a', 'tl_b'],
        }))
      })
      const el = await mountAt('/tasks/t1')
      const draftText = recovery === 'numeric' ? '2026-12-' : '明天'
      await typeInto(el, 'due-date', draftText)
      expect(control(el, 'due-date').value).toBe(draftText)
      await pick(el, 'tl_b')
      await click(el, 'tasks-detail-lists-add-submit')
      expect(detailReads()).toBe(2)
      expect(control(el, 'due-date').value).toBe(draftText)

      if (recovery === 'today') {
        await typeInto(el, 'due-date', '今天')
        const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
        vi.setSystemTime(Date.now() + 1)
        control(el, 'due-date').dispatchEvent(enter)
        await flush()
        expect(enter.defaultPrevented).toBe(true)
      } else if (recovery === 'numeric') {
        await typeInto(el, 'due-date', '20261221')
      } else {
        const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        vi.setSystemTime(Date.now() + 1)
        control(el, 'due-date').dispatchEvent(escape)
        await flush()
        expect(escape.defaultPrevented).toBe(true)
      }

      expect(control(el, 'due-date').value).toBe(recovery === 'escape' ? latest : original)
      expect(disabled(el, 'tasks-detail-editor-submit')).toBe(recovery === 'escape')
      await save(el)
      if (recovery === 'escape') {
        expect(patchBodies()).toEqual([])
        expect(detailReads()).toBe(2)
      } else {
        expect(patchBodies().map((body) => JSON.parse(body))).toEqual([{
          expectedVersion: 4,
          dueDate: original,
          timeZone: 'Asia/Shanghai',
        }])
        expect(detailReads()).toBe(3)
        expect(control(el, 'due-date').value).toBe(original)
      }
    } finally {
      vi.useRealTimers()
    }
  })

  const REMINDER_RELOADS = [
    ['today', 'moved'],
    ['today', 'cleared'],
    ['numeric', 'moved'],
    ['numeric', 'cleared'],
    ['escape', 'moved'],
    ['escape', 'cleared'],
    ['today', 'unchanged'],
  ] as const

  async function handlesReminderAfterSameTaskReload(
    recovery: (typeof REMINDER_RELOADS)[number][0],
    server: (typeof REMINDER_RELOADS)[number][1],
    scene: {
      now: Date
      original: string
      moved: string
      numericDraft: string
      numericDone: string
      missingMinute: boolean
      held?: 'date' | 'time'
    },
  ): Promise<void> {
    vi.setSystemTime(scene.now)
    const { original, moved } = scene
    const serverRemindAt = server === 'cleared' ? null : server === 'moved' ? moved : original
    const reconfirm = recovery !== 'escape' && server !== 'unchanged'
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      const remindAt = reads === 2 || (reads > 2 && !reconfirm) ? serverRemindAt : original
      return jsonResponse(200, detailBody({
        version: reads + 2,
        title: reads > 2 ? 'Mine' : 'Plan',
        remindAt,
        listIds: reads === 1 ? ['tl_a'] : ['tl_a', 'tl_b'],
      }))
    })
    const el = await mountAt('/tasks/t1')
    expectReminder(el, original)
    await typeInto(el, 'title', 'Mine')
    if (scene.held) {
      const holdingDate = scene.held === 'date'
      const field = holdingDate ? 'remind-at-input' : 'remind-at-time'
      const other = holdingDate ? 'remind-at-time' : 'remind-at-input'
      const partial = holdingDate ? scene.numericDraft : '02:'
      await typeInto(el, field, partial)
      await typeInto(el, other, holdingDate ? '04:50' : '2027-03-16')
      await typeInto(el, other, holdingDate ? '02:30' : localParts(original).date)
      expect(control(el, field).value).toBe(partial)
      expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
      if (!holdingDate) {
        const retract = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        vi.setSystemTime(Date.now() + 1)
        control(el, 'remind-at-time').dispatchEvent(retract)
        await flush()
        expect(retract.defaultPrevented).toBe(true)
        expect(control(el, field).value).toBe('02:30')
      }
    }
    if (scene.missingMinute) {
      await setReminder(el, '2027-03-14T02:30')
      expect(control(el, 'remind-at-input').value).toBe('2027-03-14')
      expect(control(el, 'remind-at-time').value).toBe('02:30')
      expect(control(el, 'remind-at-time').getAttribute('aria-invalid')).toBe('true')
      expect(text(el, 'tasks-detail-editor-remind-at-gap')).toBe('本地时区不存在这个时间，请另选提醒时间。')
      expect(patchBodies()).toEqual([])
    }
    const draftText = recovery === 'numeric' ? scene.numericDraft : '今'
    await typeInto(el, 'remind-at-input', draftText)
    expect(control(el, 'remind-at-input').value).toBe(draftText)
    await pick(el, 'tl_b')
    await click(el, 'tasks-detail-lists-add-submit')
    expect(detailReads()).toBe(2)
    expect(control(el, 'title').value).toBe('Mine')
    expect(control(el, 'remind-at-input').value).toBe(draftText)
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)

    const press = (key: 'Enter' | 'Escape'): KeyboardEvent => {
      const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true })
      vi.setSystemTime(Date.now() + 1)
      control(el, 'remind-at-input').dispatchEvent(event)
      return event
    }
    if (recovery === 'today') {
      await typeInto(el, 'remind-at-input', '今天')
      const enter = press('Enter')
      await flush()
      expect(enter.defaultPrevented).toBe(true)
    } else if (recovery === 'numeric') {
      await typeInto(el, 'remind-at-input', scene.numericDone)
    } else if (scene.missingMinute) {
      const retract = press('Escape')
      await flush()
      expect(retract.defaultPrevented).toBe(true)
      expect(control(el, 'remind-at-input').value).toBe('2027-03-14')
      expect(control(el, 'remind-at-time').value).toBe('02:30')
      expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
      const escape = press('Escape')
      await flush()
      expect(escape.defaultPrevented).toBe(true)
    } else {
      const escape = press('Escape')
      await flush()
      expect(escape.defaultPrevented).toBe(true)
    }

    if (recovery === 'escape' && server === 'cleared') {
      expect(control(el, 'remind-none').checked).toBe(true)
      expect(shown(el, 'tasks-detail-editor-remind-at-input')).toBeNull()
    } else if (recovery === 'escape') {
      expectReminder(el, moved)
    } else {
      expectReminder(el, original)
    }
    expect(shown(el, 'tasks-detail-editor-keep-reminder')).toBeNull()
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
    await save(el)
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([
      reconfirm
        ? { expectedVersion: 4, title: 'Mine', remindAt: original }
        : { expectedVersion: 4, title: 'Mine' },
    ])
    expect(detailReads()).toBe(3)
    if (reconfirm) expectReminder(el, original)
  }

  it.each(REMINDER_RELOADS)('handles %s after a same-task reload (server reminder %s)', async (recovery, server) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      await handlesReminderAfterSameTaskReload(recovery, server, {
        now: new Date(2026, 11, 21, 11, 0, 0),
        original: new Date(2026, 11, 21, 9, 30, 47, 123).toISOString(),
        moved: new Date(2026, 11, 22, 15, 45, 8, 9).toISOString(),
        numericDraft: '2026-12-',
        numericDone: '20261221',
        missingMinute: false,
      })
    } finally {
      vi.useRealTimers()
    }
  })

  async function handlesMissingLocalMinute(
    recovery: (typeof REMINDER_RELOADS)[number][0],
    server: (typeof REMINDER_RELOADS)[number][1],
    held?: 'date' | 'time',
  ): Promise<void> {
    vi.useFakeTimers({ toFake: ['Date'] })
    const proto = Date.prototype
    const nativeSetHours = proto.setHours
    proto.setHours = function (this: Date, ...args: Parameters<Date['setHours']>): number {
      const [hours, ...rest] = args
      const nextHour = this.getFullYear() === 2027 && this.getMonth() === 2 && this.getDate() === 14 && hours === 2 && rest[0] === 30 ? 3 : hours
      return nativeSetHours.apply(this, [nextHour, ...rest])
    }
    try {
      await handlesReminderAfterSameTaskReload(recovery, server, {
        now: new Date(2027, 2, 13, 11, 0, 0),
        original: new Date(2027, 2, 13, 2, 30, 47, 123).toISOString(),
        moved: new Date(2027, 2, 15, 15, 45, 8, 9).toISOString(),
        numericDraft: '2027-03-',
        numericDone: '20270313',
        missingMinute: true,
        held,
      })
    } finally {
      proto.setHours = nativeSetHours
      vi.useRealTimers()
    }
  }

  it.each(REMINDER_RELOADS)('handles %s after a missing local minute and a same-task reload (server reminder %s)', async (recovery, server) => {
    await handlesMissingLocalMinute(recovery, server)
  })

  it.each([
    ['today', 'moved', 'date'],
    ['numeric', 'cleared', 'time'],
  ] as const)('handles %s after a missing local minute and a same-task reload (server reminder %s, held %s)', async (recovery, server, held) => {
    await handlesMissingLocalMinute(recovery, server, held)
  })

  it.each([
    ['a direct correction', 'direct'],
    ['a correction after adding a list', 'reload'],
    ['a compact correction', 'compact'],
    ['Escape', 'escape'],
    ['a reverted deadline', 'revert'],
  ] as const)('reconfirming the original reminder during a deadline edit: %s', async (_label, how) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date(2026, 11, 21, 11, 0, 0))
      const saved = new Date(2026, 11, 21, 9, 30, 47, 123).toISOString()
      const clock = localParts(saved).time
      const incomplete = clock.slice(0, -1)
      const reload = how === 'reload'
      const expectedVersion = reload ? 4 : 3
      let reads = 0
      h_.detailReply.mockImplementation(() => {
        reads += 1
        return jsonResponse(200, detailBody({
          version: reads + 2,
          dueTime: reads + 2 > expectedVersion ? '11:00:00' : '10:00:00',
          remindAt: saved,
          listIds: reload && reads > 1 ? ['tl_a', 'tl_b'] : ['tl_a'],
        }))
      })
      const el = await mountAt('/tasks/t1')
      expectReminder(el, saved)
      await changeTo(el, 'due-time', '11:00')
      const keep = 'tasks-detail-editor-keep-reminder'
      expect(must(el, keep).getAttribute('aria-pressed')).toBe('false')
      expect(text(el, 'tasks-detail-editor-remind-hint')).toBe(DEFAULT_REMINDER_HINT)
      await typeInto(el, 'remind-at-time', incomplete)
      if (reload) {
        await pick(el, 'tl_b')
        await click(el, 'tasks-detail-lists-add-submit')
        expect(detailReads()).toBe(2)
        expect(patchBodies()).toEqual([])
      }
      expect(control(el, 'due-time').value).toBe('11:00')
      expect(control(el, 'remind-at-time').value).toBe(incomplete)
      expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
      if (how === 'escape') {
        const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        vi.setSystemTime(Date.now() + 1)
        control(el, 'remind-at-time').dispatchEvent(escape)
        await flush()
        expect(escape.defaultPrevented).toBe(true)
        expect(must(el, keep).getAttribute('aria-pressed')).toBe('false')
        expect(text(el, 'tasks-detail-editor-remind-hint')).toBe(DEFAULT_REMINDER_HINT)
      } else {
        const field = control(el, 'remind-at-time')
        await typeInto(el, 'remind-at-time', how === 'compact' ? clock.replace(':', '') : clock)
        field.dispatchEvent(new Event('change', { bubbles: true }))
        field.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
        await flush()
        expect(must(el, keep).getAttribute('aria-pressed')).toBe('true')
        expect(shown(el, 'tasks-detail-editor-remind-hint')).toBeNull()
      }
      expectReminder(el, saved)
      expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
      if (how === 'revert') {
        await changeTo(el, 'due-time', '10:00')
        expect(control(el, 'due-time').value).toBe('10:00')
        expect(shown(el, keep)).toBeNull()
        expect(shown(el, 'tasks-detail-editor-remind-hint')).toBeNull()
        expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
        expect(patchBodies()).toEqual([])
        expect(detailReads()).toBe(1)
        return
      }
      expect(patchBodies()).toEqual([])
      await save(el)
      expect(patchBodies().map((body) => JSON.parse(body))).toEqual([{
        expectedVersion,
        dueTime: '11:00',
        timeZone: 'Asia/Shanghai',
        ...(how === 'escape' ? {} : { remindAt: saved }),
      }])
      expect(detailReads()).toBe(reload ? 3 : 2)
      expectReminder(el, saved)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['unchanged', 'restored'])('cancelling date composition leaves the reminder untouched: %s', async (mode) => {
    const remindAt = '2031-03-15T01:30:00.000Z'
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ remindAt })))
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-time', '11:00')
    const field = control(el, 'remind-at-input')
    const original = field.value
    field.dispatchEvent(new CompositionEvent('compositionstart'))
    if (mode === 'restored') await typeInto(el, 'remind-at-input', '明')
    await flush()
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    field.value = original
    field.dispatchEvent(new CompositionEvent('compositionend', { data: '' }))
    await flush()
    await typeInto(el, 'remind-at-input', original)
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
    expectReminder(el, remindAt)
    await save(el)
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([{
      expectedVersion: 3, dueTime: '11:00', timeZone: 'Asia/Shanghai',
    }])
  })

  it.each(['click', 'Enter', 'Escape'] as const)('calendar reselection during a deadline edit: %s', async (action) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      const remindAt = '2031-03-15T01:30:47.123Z'
      h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ remindAt })))
      const el = await mountAt('/tasks/t1')
      await changeTo(el, 'due-time', '11:00')
      const keep = 'tasks-detail-editor-keep-reminder'
      const calendar = control(el, 'remind-at-input').closest('[data-ms-date]')!
      calendar.querySelector<HTMLButtonElement>('[data-ms-date-button]')!.click()
      await flush()
      const day = calendar.querySelector<HTMLButtonElement>('[data-date][aria-selected="true"]')!
      expect(day.dataset.date).toBe(localParts(remindAt).date)
      expect(must(el, keep).getAttribute('aria-pressed')).toBe('false')
      if (action === 'click') day.click()
      else {
        expect(document.activeElement).toBe(day)
        for (const key of action === 'Escape' ? ['ArrowRight', 'Escape'] : ['Enter']) {
          vi.setSystemTime(Date.now() + 1)
          document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }))
          await flush()
          if (key === 'ArrowRight') expect(document.activeElement?.getAttribute('aria-selected')).toBe('false')
        }
      }
      await flush()
      expect(calendar.querySelector('[data-ms-date-popup]')).toBeNull()
      expect(must(el, keep).getAttribute('aria-pressed')).toBe(String(action !== 'Escape'))
      expectReminder(el, remindAt)
      expect(patchBodies()).toEqual([])
      await save(el)
      expect(patchBodies().map((body) => JSON.parse(body))).toEqual([{
        expectedVersion: 3, dueTime: '11:00', timeZone: 'Asia/Shanghai', ...(action === 'Escape' ? {} : { remindAt }),
      }])
    } finally {
      vi.useRealTimers()
    }
  })

  it('calendar reselection ignores an incomplete reminder clock', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date(2026, 11, 21, 11, 0, 0))
      const saved = new Date(2026, 11, 21, 9, 30, 47, 123).toISOString()
      const savedDate = localParts(saved).date
      let reads = 0
      h_.detailReply.mockImplementation(() => {
        reads += 1
        return jsonResponse(200, detailBody({
          version: reads + 2,
          dueTime: reads > 1 ? '11:00:00' : '10:00:00',
          remindAt: saved,
        }))
      })
      const el = await mountAt('/tasks/t1')
      expectReminder(el, saved)
      await changeTo(el, 'due-time', '11:00')
      await typeInto(el, 'remind-at-time', '09:3')

      const calendar = control(el, 'remind-at-input').closest('[data-ms-date]') as HTMLElement
      ;(calendar.querySelector('[data-ms-date-button]') as HTMLButtonElement).click()
      await flush()
      const selectedDay = calendar.querySelector(
        `[data-ms-date-popup] [data-date="${savedDate}"]`,
      ) as HTMLElement
      expect(selectedDay.getAttribute('aria-selected')).toBe('true')
      selectedDay.click()
      await flush()
      expect(control(el, 'remind-at-time').value).toBe('09:3')
      expect(control(el, 'remind-at-input').value).toBe(savedDate)
      expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
      expect(patchBodies()).toEqual([])

      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      vi.setSystemTime(Date.now() + 1)
      control(el, 'remind-at-time').dispatchEvent(escape)
      await flush()
      expect(escape.defaultPrevented).toBe(true)
      expectReminder(el, saved)
      expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
      expect(patchBodies()).toEqual([])
      await save(el)
      expect(patchBodies().map((body) => JSON.parse(body))).toEqual([{
        expectedVersion: 3,
        dueTime: '11:00',
        timeZone: 'Asia/Shanghai',
      }])
      expect(detailReads()).toBe(2)
      expectReminder(el, saved)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['calendar', 'moved', 'Escape'],
    ['calendar', 'cleared', 'Escape'],
    ['calendar', 'no peer', 'Escape'],
    ['date', 'moved', 'Escape'],
    ['clock', 'moved', 'Escape'],
    ['clock', 'cleared', 'Escape'],
    ['new date', 'moved', 'Escape'],
    ['new clock', 'cleared', 'Escape'],
    ['new clock', 'no peer', 'Escape'],
    ['new date', 'moved', 'complete'],
    ['calendar', 'moved', 'complete'],
    ['clock', 'cleared', 'complete'],
    ['clear and restore clock', 'moved', 'Escape'],
    ['clear and restore clock', 'cleared', 'Escape'],
    ['clear and type new clock', 'moved', 'Escape'],
    ['clear and type new clock', 'cleared', 'Escape'],
    ['clear and type new clock', 'no peer', 'Escape'],
    ['clear and restore clock', 'cleared', 'complete'],
    ['clear and type new clock', 'moved', 'complete'],
    ['clear and type new clock', 'moved', 'clear date'],
    ['clear and confirm date', 'moved', 'complete'],
    ['clear full clock', 'moved', 'Escape'],
    ['retype full clock', 'cleared', 'Escape'],
    ['retype full clock', 'moved', 'complete'],
    ['replace clock', 'moved', 'Escape'],
    ['replace date', 'cleared', 'Escape'],
    ['replace date', 'moved', 'complete'],
  ] as const)('two incomplete reminder fields during a deadline edit: %s first, %s, %s last', async (first, server, last) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date(2031, 2, 15, 11))
      const reload = server !== 'no peer'
      const expectedVersion = reload ? 4 : 3
      const original = reload ? '2031-03-15T01:30:47.123Z' : '2031-03-15T01:30:00.000Z'
      const latest = server === 'cleared' ? null : reload ? '2031-03-16T04:45:08.009Z' : original
      const fullClock = first === 'clear full clock' || first === 'retype full clock' || first === 'replace clock'
      const restore = first === 'clear and restore clock' || first === 'clear full clock'
      const retype = first === 'clear and type new clock' || first === 'retype full clock'
      const leaveClockEmpty = first === 'clear and confirm date'
      const choice = new Date(original)
      if (first === 'new date' || first === 'replace date') choice.setDate(choice.getDate() + 2)
      if (first === 'new clock' || first === 'replace clock' || retype) choice.setMinutes(choice.getMinutes() + 1, 0, 0)
      const selected = choice.toISOString()
      const beforeSave = last === 'complete' ? selected : latest
      const afterSave = reload ? beforeSave : '2031-03-16T01:30:00.000Z'
      const { date, time } = localParts(original)
      let reads = 0
      h_.detailReply.mockImplementation(() => {
        const version = ++reads + 2
        const saved = version > expectedVersion
        return jsonResponse(200, detailBody({
          version,
          dueDate: saved ? '2031-03-16' : '2031-03-15',
          dueAt: saved ? '2031-03-16T02:00:00.000Z' : '2031-03-15T02:00:00.000Z',
          remindAt: saved ? afterSave : reads === 1 ? original : latest,
          listIds: reload && reads > 1 ? ['tl_a', 'tl_b'] : ['tl_a'],
        }))
      })
      const el = await mountAt('/tasks/t1')
      expectReminder(el, original)
      await changeTo(el, 'due-date', '2031-03-16')
      const initialTime = fullClock ? time : time.slice(0, -1)
      const initialDate = first === 'replace date' ? date : date.slice(0, -1)
      if (!fullClock) await typeInto(el, 'remind-at-time', initialTime)
      if (first !== 'replace date') await typeInto(el, 'remind-at-input', initialDate)
      expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
      if (reload) {
        await pick(el, 'tl_b')
        await click(el, 'tasks-detail-lists-add-submit')
        expect(detailReads()).toBe(2)
      }
      expect(control(el, 'remind-at-input').value).toBe(initialDate)
      expect(control(el, 'remind-at-time').value).toBe(initialTime)

      const clockFirst = first === 'clock' || first === 'new clock' || fullClock || restore || retype
      const corrected = clockFirst ? 'remind-at-time' : 'remind-at-input'
      const part = clockFirst ? localParts(selected).time : localParts(selected).date
      if (restore || retype || leaveClockEmpty) {
        if (restore && !fullClock) {
          await typeInto(el, 'remind-at-time', time)
          expect(control(el, 'remind-at-time').value).toBe(time)
        }
        // Clearing is a separate input event while the date is still incomplete.
        await typeInto(el, 'remind-at-time', '')
        expect(control(el, 'remind-at-time').value).toBe('')
        expect(control(el, 'remind-at-time').getAttribute('aria-invalid')).toBe('true')
        expect(control(el, 'remind-at-input').value).toBe(date.slice(0, -1))
        expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
        if (retype) {
          for (let i = 1; i < part.length; i++) await typeInto(el, corrected, part.slice(0, i))
        }
      }
      if (first === 'calendar') {
        const calendar = control(el, 'remind-at-input').closest('[data-ms-date]')!
        calendar.querySelector<HTMLButtonElement>('[data-ms-date-button]')!.click()
        await flush()
        const day = calendar.querySelector<HTMLButtonElement>('[data-date][aria-selected="true"]')!
        expect(day.dataset.date).toBe(date)
        day.click()
        await flush()
      } else {
        await typeInto(el, corrected, part)
      }
      const held = clockFirst ? 'remind-at-input' : 'remind-at-time'
      const value = clockFirst ? date : time
      expect(control(el, corrected).value).toBe(part)
      if (leaveClockEmpty) expect(control(el, held).value).toBe('')
      else expect(control(el, held).value).toBe(value.slice(0, -1))
      expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
      expect(patchBodies()).toEqual([])
      if (last === 'clear date') {
        await typeInto(el, held, '')
        expect(control(el, 'remind-at-input').value).toBe('')
        expect(control(el, 'remind-at-time').value).toBe('')
        await save(el)
        expect(patchBodies()).toEqual([])
        expect(text(el, 'tasks-detail-editor-remind-at-error')).toBe('提醒时刻格式不正确')
        return
      }
      if (last === 'Escape') {
        const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        vi.setSystemTime(Date.now() + 1)
        control(el, held).dispatchEvent(escape)
        await flush()
        expect(escape.defaultPrevented).toBe(true)
      } else {
        await typeInto(el, held, value)
      }
      expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
      const follows = shown(el, 'tasks-detail-editor-remind-hint') !== null
      const visible = control(el, 'remind-none').checked ? null : {
        date: control(el, 'remind-at-input').value,
        time: control(el, 'remind-at-time').value,
      }
      await save(el)
      expect(patchBodies().map((body) => JSON.parse(body))).toEqual([{
        expectedVersion, dueDate: '2031-03-16', timeZone: 'Asia/Shanghai',
        ...(last === 'complete' ? { remindAt: selected } : {}),
      }])
      expect(follows).toBe(last === 'Escape')
      expect(visible).toEqual(beforeSave === null ? null : localParts(beforeSave))
      expect(detailReads()).toBe(reload ? 3 : 2)
      if (afterSave === null) expect(control(el, 'remind-none').checked).toBe(true)
      else expectReminder(el, afterSave)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([
    ['a moved reminder with an edited title', 'moved', '0930', true, 'original', 'original'],
    ['a cleared reminder without a title edit', 'cleared', '09:30', false, 'original', 'original'],
    ['Escape', 'moved', 'escape', true, 'moved', 'none'],
    ['an unchanged server reminder', 'original', '09:30', true, 'original', 'none'],
    ['a different minute', 'moved', '09:31', false, 'other', 'other'],
  ] as const)('handles %s after a list reload with an incomplete time', async (_label, server, typed, editTitle, show, send) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date(2026, 11, 21, 11, 0, 0))
      const instant = {
        original: new Date(2026, 11, 21, 9, 30, 47, 123).toISOString(),
        moved: new Date(2026, 11, 22, 15, 45, 8, 9).toISOString(),
        other: new Date(2026, 11, 21, 9, 31, 0, 0).toISOString(),
      }
      const originalDate = localParts(instant.original).date
      const awayDate = localParts(instant.moved).date
      const expectedReminder = instant[show]
      const serverRemindAt = server === 'cleared' ? null : instant[server]
      const patch: { expectedVersion: number; title?: string; remindAt?: string } = { expectedVersion: 4 }
      if (editTitle) patch.title = 'Mine'
      if (send !== 'none') patch.remindAt = instant[send]
      const replies = [instant.original, serverRemindAt, expectedReminder]
      let reads = 0
      h_.detailReply.mockImplementation(() => {
        reads += 1
        return jsonResponse(200, detailBody({
          version: reads + 2,
          title: reads > 2 && editTitle ? 'Mine' : 'Plan',
          remindAt: replies[reads - 1],
          listIds: reads === 1 ? ['tl_a'] : ['tl_a', 'tl_b'],
        }))
      })
      const el = await mountAt('/tasks/t1')
      expectReminder(el, instant.original)
      if (editTitle) await typeInto(el, 'title', 'Mine')
      await typeInto(el, 'remind-at-time', '09:3')
      await typeInto(el, 'remind-at-input', awayDate)
      expect(control(el, 'remind-at-input').value).toBe(awayDate)
      await typeInto(el, 'remind-at-input', originalDate)
      expect(control(el, 'remind-at-time').value).toBe('09:3')
      expect(control(el, 'remind-at-input').value).toBe(originalDate)
      await pick(el, 'tl_b')
      await click(el, 'tasks-detail-lists-add-submit')
      expect(detailReads()).toBe(2)
      expect(patchBodies()).toEqual([])
      expect(control(el, 'remind-at-time').value).toBe('09:3')
      expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
      if (typed === 'escape') {
        const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        vi.setSystemTime(Date.now() + 1)
        control(el, 'remind-at-time').dispatchEvent(escape)
        await flush()
        expect(escape.defaultPrevented).toBe(true)
      } else {
        const field = control(el, 'remind-at-time')
        await typeInto(el, 'remind-at-time', typed)
        field.dispatchEvent(new Event('change', { bubbles: true }))
        field.dispatchEvent(new FocusEvent('blur', { bubbles: true }))
        await flush()
      }
      expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
      expectReminder(el, expectedReminder)
      await save(el)
      expect(patchBodies().map((body) => JSON.parse(body))).toEqual([patch])
      expect(detailReads()).toBe(3)
      expectReminder(el, expectedReminder)
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['no reminder', 'escape'] as const)('keeps a directly invalidated reminder through a list refresh that clears it: %s restores saving', async (recovery) => {
    let reads = 0
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody(++reads === 1 ? {} : {
      version: reads === 2 ? 4 : 5,
      title: reads === 2 ? 'Plan' : 'Mine',
      remindAt: null,
      listIds: ['tl_a', 'tl_b'],
    })))
    const el = await mountAt('/tasks/t1')
    expectReminder(el, '2031-03-15T01:30:00.000Z')
    await typeInto(el, 'title', 'Mine')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
    await typeInto(el, 'remind-at-input', '2031-02-29')
    expect(control(el, 'remind-at-input').value).toBe('2031-02-29')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    await pick(el, 'tl_b')
    await click(el, 'tasks-detail-lists-add-submit')
    expect(detailReads()).toBe(2)
    expect(control(el, 'title').value).toBe('Mine')
    expect(control(el, 'remind-at-input').value).toBe('2031-02-29')
    expect(control(el, 'remind-at-input').disabled).toBe(false)
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    await save(el)
    expect(patchBodies()).toEqual([])
    if (recovery === 'no reminder') {
      await click(el, 'tasks-detail-editor-remind-none')
    } else {
      const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      control(el, 'remind-at-input').dispatchEvent(escape)
      await flush()
      expect(escape.defaultPrevented).toBe(true)
    }
    expect(control(el, 'title').value).toBe('Mine')
    expect(control(el, 'remind-none').checked).toBe(true)
    expect(shown(el, 'tasks-detail-editor-remind-at-input')).toBeNull()
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
    await save(el)
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([{ expectedVersion: 4, title: 'Mine' }])
  })

  it.each([
    ['11:45', '03:45'],
    ['10:00', '02:00'],
  ])('keeps a directly invalidated due time through a list refresh and saves %s', async (corrected, utc) => {
    let reads = 0
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody(++reads === 1 ? {} : {
      version: reads === 2 ? 4 : 5,
      title: reads === 2 ? 'Plan' : 'Mine',
      dueAt: reads === 2 ? '2031-03-15T04:00:00.000Z' : `2031-03-15T${utc}:00.000Z`,
      dueTime: reads === 2 ? '12:00:00' : corrected + ':00',
      listIds: ['tl_a', 'tl_b'],
    })))
    const el = await mountAt('/tasks/t1')
    expect(control(el, 'due-time').value).toBe('10:00')
    await typeInto(el, 'title', 'Mine')
    await typeInto(el, 'due-time', '25:00')
    expect(control(el, 'due-time').value).toBe('25:00')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    await pick(el, 'tl_b')
    await click(el, 'tasks-detail-lists-add-submit')
    expect(detailReads()).toBe(2)
    expect(control(el, 'due-time').value).toBe('25:00')
    expect(control(el, 'due-time').disabled).toBe(false)
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    await save(el)
    expect(patchBodies()).toEqual([])
    await changeTo(el, 'due-time', corrected)
    expect(control(el, 'due-time').value).toBe(corrected)
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
    await save(el)
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([{
      expectedVersion: 4,
      title: 'Mine',
      dueTime: corrected,
      timeZone: 'Asia/Shanghai',
    }])
  })

  it('distinguishes the start and due time inputs by their own label text', async () => {
    const el = await mountAt('/tasks/t1')
    const labels = (['start', 'due'] as const).map((field) => {
      const input = control(el, `${field}-time`)
      const label = el.querySelector<HTMLLabelElement>(`label[for="${input.id}"]`)
      expect(label).not.toBeNull()
      expect(input.getAttribute('aria-label')).toBe(label?.textContent?.trim())
      return input.getAttribute('aria-label')
    })
    expect(labels[0]).not.toBe(labels[1])
  })

  it('uses the task calendar for quick dates, including after a zone change', async () => {
    vi.setSystemTime(new Date('2026-12-20T03:00:00Z'))
    try {
      const el = await mountAt('/tasks/t1')
      for (const [zone, day] of [['America/Los_Angeles', '2026-12-19'], ['Asia/Shanghai', '2026-12-20']] as const) {
        await typeInto(el, 'time-zone', zone)
        control(el, 'due-date').click()
        await flush()
        const today = el.querySelector<HTMLButtonElement>('[data-ms-date-quick=today]')!
        today.click()
        await flush()
        expect(control(el, 'due-date').value).toBe(day)
        expect(control(el, 'due-time').value).toBe('10:00')
      }
      expect(patchBodies()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('resolves the next Monday at confirmation across midnight in the task zone', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-20T15:59:00Z'))
      const el = await mountAt('/tasks/t1')
      await typeInto(el, 'time-zone', 'Asia/Shanghai')
      control(el, 'due-date').focus()
      await typeInto(el, 'due-date', '下周一')
      expect(control(el, 'due-date').value).toBe('下周一')
      vi.setSystemTime(new Date('2026-12-20T16:01:00Z'))
      control(el, 'due-date').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))
      await flush()
      expect(control(el, 'due-date').value).toBe('2026-12-28')
      expect(control(el, 'due-time').value).toBe('10:00')
      expect(patchBodies()).toEqual([])
    } finally {
      vi.useRealTimers()
    }
  })

  it('uses the task calendar for start and due date words on blur and Enter, then saves both dates', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-21T03:00:00Z'))
      const el = await mountAt('/tasks/t1')
      control(el, 'start-date').focus()
      await typeInto(el, 'start-date', '明天')
      expect(control(el, 'start-date').value).toBe('明天')
      control(el, 'start-date').blur()
      await flush()
      expect(control(el, 'start-date').value).toBe('2026-12-22')
      expect(control(el, 'start-time').value).toBe('')

      await typeInto(el, 'due-date', 'next MONDAY')
      expect(control(el, 'due-date').value).toBe('next MONDAY')
      const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
      // Vue ignores a bubbling key event stamped at the capture listener's mount time.
      vi.setSystemTime(Date.now() + 1)
      control(el, 'due-date').dispatchEvent(enter)
      await flush()
      expect(enter.defaultPrevented).toBe(true)
      expect(control(el, 'due-date').value).toBe('2026-12-28')
      expect(control(el, 'due-time').value).toBe('10:00')
      expect(patchBodies()).toEqual([])

      await save(el)
      expect(patchBodies().map((body) => JSON.parse(body))).toEqual([{
        expectedVersion: 3,
        dueDate: '2026-12-28',
        startDate: '2026-12-22',
        timeZone: 'Asia/Shanghai',
      }])
    } finally {
      vi.useRealTimers()
    }
  })

  it.each(['word', 'button'] as const)('uses the padded task zone for quick-date %ss when the browser is still Sunday', async (channel) => {
    vi.useFakeTimers({ toFake: ['Date'] })
    const localDate = [
      vi.spyOn(Date.prototype, 'getFullYear').mockReturnValue(2026),
      vi.spyOn(Date.prototype, 'getMonth').mockReturnValue(11),
      vi.spyOn(Date.prototype, 'getDate').mockReturnValue(20),
    ]
    try {
      vi.setSystemTime(new Date('2026-12-20T16:01:00Z'))
      h_.resolveViewerTimeZone.mockReturnValue('America/Los_Angeles')
      let reads = 0
      h_.detailReply.mockImplementation(() => {
        reads += 1
        const dueDate = reads === 1 ? '2031-03-15' : reads === 2 ? '2026-12-21' : '2026-12-28'
        return jsonResponse(200, detailBody({
          version: reads + 2,
          dueAt: `${dueDate}T02:00:00.000Z`,
          dueDate,
          timeZone: ' Asia/Shanghai ',
        }))
      })
      const el = await mountAt('/tasks/t1')
      expect(control(el, 'time-zone').value).toBe(' Asia/Shanghai ')

      const choose = async (word: string, quick: string) => {
        if (channel === 'word') {
          await typeInto(el, 'due-date', word)
          const enter = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true })
          vi.setSystemTime(Date.now() + 1)
          control(el, 'due-date').dispatchEvent(enter)
          await flush()
          expect(enter.defaultPrevented).toBe(true)
        } else {
          control(el, 'due-date').click()
          await flush()
          el.querySelector<HTMLButtonElement>(`[data-ms-date-quick="${quick}"]`)!.click()
          await flush()
        }
      }

      await choose('今天', 'today')
      expect(control(el, 'due-date').value).toBe('2026-12-21')
      await save(el)
      expect(control(el, 'due-date').value).toBe('2026-12-21')
      await choose('下周一', 'next-monday')
      expect(control(el, 'due-date').value).toBe('2026-12-28')
      await save(el)
      expect(control(el, 'due-date').value).toBe('2026-12-28')
      expect(patchBodies().map((body) => JSON.parse(body))).toEqual([
        { expectedVersion: 3, dueDate: '2026-12-21', timeZone: ' Asia/Shanghai ' },
        { expectedVersion: 4, dueDate: '2026-12-28', timeZone: ' Asia/Shanghai ' },
      ])
    } finally {
      for (const spy of localDate) spy.mockRestore()
      vi.useRealTimers()
    }
  })

  it('does not rewrite stored seconds on an unrelated title edit', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ dueTime: '10:30:15' })))
    const el = await mountAt('/tasks/t1')
    expect(control(el, 'due-time').value).toBe('10:30')
    await typeInto(el, 'title', 'Title only')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"title":"Title only"}'])
  })

  it('adding sends the task id to the chosen list, reloads the task, and does not notify the badge', async () => {
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      return jsonResponse(200, detailBody(reads === 1 ? {} : { listIds: ['tl_a', 'tl_b'] }))
    })
    const el = await mountAt('/tasks/t1')
    await pick(el, 'tl_b')
    expect(disabled(el, 'tasks-detail-lists-add-submit')).toBe(false)
    await click(el, 'tasks-detail-lists-add-submit')
    expect(requests('POST', '/api/task-lists/tl_b/items').map(([, init]) => init?.body)).toEqual(['{"taskId":"t1"}'])
    expect(detailReads()).toBe(2)
    expect(listRows(el).map((row) => row.name)).toEqual(['Alpha', 'Beta'])
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it.each([
    [404, { error: { code: 'NOT_FOUND' } }, '无法加入：你需要是该任务的创建人或负责人'],
    [422, { error: { code: 'LIMIT' } }, '一个任务最多属于 10 个清单'],
    [422, { error: { code: 'INVALID_TASK' } }, '无效的任务'],
    [422, { error: { code: 'NOT_IN_THE_CONTRACT' } }, '操作失败，请稍后重试'],
  ])('an add answered %s %j renders inline: %s', async (status, body, copy) => {
    h_.addItemReply.mockImplementation(() => jsonResponse(status, body))
    const el = await mountAt('/tasks/t1')
    await pick(el, 'tl_b')
    await click(el, 'tasks-detail-lists-add-submit')
    expect(text(el, 'tasks-detail-lists-error')).toBe(copy)
    expect(must(el, 'tasks-detail-lists-error').getAttribute('role')).toBe('alert')
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(detailReads()).toBe(1)
  })

  it('an add answered 403 takes the page banner', async () => {
    h_.addItemReply.mockImplementation(() => jsonResponse(403, { error: { code: 'FORBIDDEN' } }))
    const el = await mountAt('/tasks/t1')
    await pick(el, 'tl_b')
    await click(el, 'tasks-detail-lists-add-submit')
    expect(text(el, 'tasks-action-error')).toBe('您没有权限修改此任务')
    expect(shown(el, 'tasks-detail-lists-error')).toBeNull()
  })

  it('removing asks first; cancelling sends nothing', async () => {
    const el = await mountAt('/tasks/t1')
    expect(must(el, 'tasks-detail-lists-remove').getAttribute('aria-label')).toBe('将此任务移出「Alpha」')
    await click(el, 'tasks-detail-lists-remove')
    must(el, 'tasks-detail-lists-remove-confirm')
    expect(fetchCalls().filter(([, init]) => init?.method === 'DELETE')).toEqual([])
    await click(el, 'tasks-detail-lists-remove-confirm-cancel')
    expect(shown(el, 'tasks-detail-lists-remove-confirm')).toBeNull()
    must(el, 'tasks-detail-lists-remove')
    expect(fetchCalls().filter(([, init]) => init?.method === 'DELETE')).toEqual([])
  })

  it('a chosen list stays chosen while my lists are read again, and is dropped once I may not add to it', async () => {
    const el = await mountAt('/tasks/t1')
    const chosen = () => (must(el, 'tasks-detail-lists-add-select') as HTMLSelectElement).value
    await pick(el, 'tl_b')
    const again = deferred<Response>()
    h_.myListsReply.mockReturnValueOnce(again.promise)
    notifyListsChanged()
    await flush()
    must(el, 'tasks-detail-lists-mine-loading')
    again.resolve(jsonResponse(200, { items: MY_LISTS, total: MY_LISTS.length }))
    await flush()
    expect(chosen()).toBe('tl_b')
    const readOnly = [taskList('tl_b', 'Beta', 'read'), taskList('tl_c', 'Gamma', 'edit')]
    h_.myListsReply.mockReturnValueOnce(jsonResponse(200, { items: readOnly, total: readOnly.length }))
    notifyListsChanged()
    await flush()
    expect((must(el, 'tasks-detail-lists-add-select') as HTMLSelectElement).selectedIndex).toBe(0)
  })

  it('an open remove confirmation does not come back with a list that left the task and returned', async () => {
    const child = { id: 't2', title: 'Part', status: 'open', completionMode: 'all', depth: 1 }
    const parent = (listIds: string[]) => jsonResponse(200, detailBody({ listIds, children: [child] }))
    const changed = () => jsonResponse(200, detailBody({ ...child, parentId: 't9' }))
    h_.detailReply.mockReturnValueOnce(parent(['tl_b'])).mockReturnValueOnce(changed()).mockReturnValueOnce(parent([]))
      .mockReturnValueOnce(changed()).mockReturnValueOnce(parent(['tl_b']))
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-lists-remove')
    must(el, 'tasks-detail-lists-remove-confirm')
    await click(el, 'tasks-detail-child-toggle')
    must(el, 'tasks-detail-lists-empty')
    await click(el, 'tasks-detail-child-toggle')
    must(el, 'tasks-detail-lists-remove')
    expect(shown(el, 'tasks-detail-lists-remove-confirm')).toBeNull()
  })

  // [fe-50]: the confirmation replaces the row's remove button and cancel brings it back. The cells
  // focus the control they activate (a keyboard user's Enter) and act on the second row, so the
  // first row's controls are never the right answer by accident.
  it("[fe-50] opening a row's remove confirmation focuses its confirm button, which the prompt describes", async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ listIds: ['tl_a', 'tl_b'] })))
    const el = await mountAt('/tasks/t1')
    const row = shownAll(el, 'tasks-detail-lists-item')[1]
    expect(row.getAttribute('data-list-id')).toBe('tl_b')
    const trigger = must(row, 'tasks-detail-lists-remove')
    trigger.focus()
    trigger.click()
    await flush()
    const yes = must(row, 'tasks-detail-lists-remove-confirm-yes')
    expect(document.activeElement).toBe(yes)
    const prompt = must(row, 'tasks-detail-lists-remove-prompt')
    expect(prompt.textContent?.trim()).toBe('确认将此任务移出该清单？')
    expect(yes.getAttribute('aria-describedby')).toBe(prompt.id)
    expect(document.getElementById(prompt.id)).toBe(prompt)
  })

  it("[fe-50] cancelling it focuses that row's remove button again", async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ listIds: ['tl_a', 'tl_b'] })))
    const el = await mountAt('/tasks/t1')
    const row = shownAll(el, 'tasks-detail-lists-item')[1]
    const trigger = must(row, 'tasks-detail-lists-remove')
    trigger.focus()
    trigger.click()
    await flush()
    const cancel = must(row, 'tasks-detail-lists-remove-confirm-cancel')
    cancel.focus()
    cancel.click()
    await flush()
    expect(shown(el, 'tasks-detail-lists-remove-confirm')).toBeNull()
    expect(document.activeElement).toBe(must(row, 'tasks-detail-lists-remove'))
    expect(fetchCalls().filter(([, init]) => init?.method === 'DELETE')).toEqual([])
  })

  it('confirming sends DELETE for the task in that list, reloads the task, and does not notify the badge', async () => {
    let reads = 0
    h_.detailReply.mockImplementation(() => {
      reads += 1
      return jsonResponse(200, detailBody(reads === 1 ? {} : { listIds: [] }))
    })
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-lists-remove')
    await click(el, 'tasks-detail-lists-remove-confirm-yes')
    expect(requests('DELETE', '/api/task-lists/tl_a/items/t1')).toHaveLength(1)
    expect(detailReads()).toBe(2)
    must(el, 'tasks-detail-lists-empty')
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('every row offers removal, the rows of lists that are not mine included', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ listIds: ['tl_a', 'tl_x'] })))
    const el = await mountAt('/tasks/t1')
    expect(shownAll(el, 'tasks-detail-lists-remove')).toHaveLength(2)
  })

  it('a remove answered 404 takes the page banner', async () => {
    h_.removeItemReply.mockImplementation(() => jsonResponse(404, { error: { code: 'NOT_FOUND' } }))
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-lists-remove')
    await click(el, 'tasks-detail-lists-remove-confirm-yes')
    expect(text(el, 'tasks-action-error')).toBe('操作失败，请稍后重试')
    expect(detailReads()).toBe(1)
  })

  it('a list id that is not a safe path segment never reaches the transport: remove ends in the banner, add in the inline copy', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ listIds: ['..'] })))
    h_.myListsReply.mockImplementation(() => jsonResponse(200, { items: [taskList('.', 'Dot', 'edit')], total: 1 }))
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-lists-remove')
    await click(el, 'tasks-detail-lists-remove-confirm-yes')
    expect(text(el, 'tasks-action-error')).toBe('操作失败，请稍后重试')
    await pick(el, '.')
    await click(el, 'tasks-detail-lists-add-submit')
    expect(text(el, 'tasks-detail-lists-error')).toBe('无法加入：你需要是该任务的创建人或负责人')
    const writes = fetchCalls().filter(([, init]) => init?.method === 'POST' || init?.method === 'DELETE')
    expect(writes).toEqual([])
  })

  it('a viewer who cannot edit the task sees the lists without add or remove controls', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ canEdit: false })))
    const el = await mountAt('/tasks/t1')
    expect(listRows(el).map((row) => row.name)).toEqual(['Alpha'])
    expect(shown(el, 'tasks-detail-lists-remove')).toBeNull()
    expect(shown(el, 'tasks-detail-lists-add-form')).toBeNull()
  })

  it('a my-lists read that lands after moving to another task does not name that task\'s lists', async () => {
    const t1Lists = deferred<Response>()
    let listReads = 0
    h_.myListsReply.mockImplementation(() => {
      listReads += 1
      return listReads === 1 ? t1Lists.promise : jsonResponse(200, { items: [taskList('tl_a', 'Second read', 'owner')], total: 1 })
    })
    const el = await mountAt('/tasks/t1')
    await go('/tasks/t2')
    expect(listRows(el)[0].name).toBe('Second read')
    t1Lists.resolve(jsonResponse(200, { items: MY_LISTS, total: MY_LISTS.length }))
    await flush()
    expect(listRows(el)[0].name).toBe('Second read')
  })

  it('a route edge clears the inline error of the lists section', async () => {
    h_.addItemReply.mockImplementation(() => jsonResponse(422, { error: { code: 'LIMIT' } }))
    const el = await mountAt('/tasks/t1')
    await pick(el, 'tl_b')
    await click(el, 'tasks-detail-lists-add-submit')
    must(el, 'tasks-detail-lists-error')
    await go('/tasks/t2')
    expect(shown(el, 'tasks-detail-lists-error')).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------
// FE-8 — the member controls follow `canManageMembers` (PR-3a)
//
// `[fe-45]` ruled 2026-10-07: adding or removing an assignee or a follower takes a
// direct role on the task (creator or assignee); the detail's `canManageMembers` reports it, and
// the four member controls follow it rather than `canEdit`, which a viewer who edits the task only
// through a list also has. `[fe-46]` (this frontend's own fallback): a body without the key falls
// back to `canEdit`. `[fe-47]`: the lists section's add picker follows the same ability; removal
// stays on `canEdit`.
// ---------------------------------------------------------------------------------------------

/** The four controls `canManageMembers` gates. */
const MEMBER_CONTROLS = [
  'tasks-detail-assignee-remove',
  'tasks-detail-add-assignee-form',
  'tasks-detail-follower-remove',
  'tasks-detail-add-follower-form',
] as const

/** Controls that stay on `canEdit`. */
const EDIT_CONTROLS = [
  'tasks-detail-completion-mode-select',
  'tasks-detail-set-parent-form',
  'tasks-detail-make-independent',
  'tasks-detail-pick-parent',
  'tasks-detail-editor',
] as const

type MemberFlags = { canEdit?: boolean; canManageMembers?: boolean }

/** A detail body with an assignee besides the viewer, a follower and a parent, so every member and
 *  edit control has something to render on; each of the two abilities is set, or deleted when the
 *  flag is not given (an older body). */
function memberBody(flags: MemberFlags, over: Record<string, unknown> = {}): Record<string, unknown> {
  const body = detailBody({
    assignees: [{ userId: 'u1', completedAt: null }, { userId: 'u2', completedAt: null }],
    followers: ['u5'],
    canLeave: false,
    parentId: 'p1',
    depth: 1,
    ...over,
  })
  for (const key of ['canEdit', 'canManageMembers'] as const) {
    if (flags[key] === undefined) delete body[key]
    else body[key] = flags[key]
  }
  return body
}

const MEMBER_COMBOS: Array<[string, MemberFlags, boolean]> = [
  ['canManageMembers true with canEdit true (the creator or an assignee) shows it', { canEdit: true, canManageMembers: true }, true],
  ['canManageMembers false with canEdit true (edits only through a list) hides it', { canEdit: true, canManageMembers: false }, false],
  ['canManageMembers true with canEdit false shows it (the flag alone decides)', { canEdit: false, canManageMembers: true }, true],
  ['canManageMembers false with canEdit false hides it', { canEdit: false, canManageMembers: false }, false],
  ['no canManageMembers with canEdit true (an older body) falls back to canEdit and shows it', { canEdit: true }, true],
  ['no canManageMembers with canEdit false (an older body) falls back to canEdit and hides it', { canEdit: false }, false],
  ['neither flag (an older body) shows it: an absent flag hides nothing', {}, true],
]

describe.each(MEMBER_CONTROLS)('FE-8 member control %s follows canManageMembers ([fe-45] [fe-46])', (testid) => {
  it.each(MEMBER_COMBOS)('%s', async (_label, flags, visible) => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody(flags)))
    const el = await mountAt('/tasks/t1')
    must(el, 'tasks-detail')
    if (visible) must(el, testid)
    else expect(shown(el, testid)).toBeNull()
  })
})

describe('FE-8 — completion mode, the parent, the editor and Leave do not follow canManageMembers', () => {
  it.each(EDIT_CONTROLS)('%s shows for canEdit: true with canManageMembers: false', async (testid) => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({ canEdit: true, canManageMembers: false })))
    const el = await mountAt('/tasks/t1')
    must(el, testid)
  })

  it.each(EDIT_CONTROLS)('%s stays hidden for canEdit: false with canManageMembers: true', async (testid) => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({ canEdit: false, canManageMembers: true })))
    const el = await mountAt('/tasks/t1')
    must(el, 'tasks-detail')
    expect(shown(el, testid)).toBeNull()
  })

  it('Leave follows canLeave: shown for a follower without member management, hidden for a manager who may not leave', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({ canEdit: true, canManageMembers: false }, { canLeave: true })))
    const el = await mountAt('/tasks/t1')
    must(el, 'tasks-detail-leave')
    for (const testid of MEMBER_CONTROLS) expect(shown(el, testid), testid).toBeNull()
    app?.unmount()
    container?.remove()
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({ canEdit: true, canManageMembers: true }, { canLeave: false })))
    const el2 = await mountAt('/tasks/t1')
    expect(shown(el2, 'tasks-detail-leave')).toBeNull()
    must(el2, 'tasks-detail-add-assignee-form')
  })

  it('a viewer who edits the task only through a list: field edits save, member controls are gone, rows stay readable, removal from a list stays and the add picker is gone', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({ canEdit: true, canManageMembers: false })))
    const el = await mountAt('/tasks/t1')
    for (const testid of MEMBER_CONTROLS) expect(shown(el, testid), testid).toBeNull()
    for (const testid of EDIT_CONTROLS) must(el, testid)
    expect(shown(el, 'tasks-detail-leave')).toBeNull()
    expect(shownAll(el, 'tasks-detail-assignee')).toHaveLength(2)
    expect(shownAll(el, 'tasks-detail-follower')).toHaveLength(1)
    must(el, 'tasks-detail-lists-remove')
    expect(shown(el, 'tasks-detail-lists-add-form')).toBeNull()
    expect(shown(el, 'tasks-detail-lists-no-candidates')).toBeNull()
    expect(shown(el, 'tasks-detail-lists-mine-loading')).toBeNull()

    await typeInto(el, 'title', 'Renamed')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"title":"Renamed"}'])
    expect(detailReads()).toBe(2)
    for (const testid of MEMBER_CONTROLS) expect(shown(el, testid), testid).toBeNull()
  })
})

describe('FE-8 — the lists section: the add picker follows the member-management ability, removal follows canEdit ([fe-47])', () => {
  it.each([
    ['canManageMembers true', { canEdit: true, canManageMembers: true }, true, true],
    ['canManageMembers false (edits only through a list)', { canEdit: true, canManageMembers: false }, false, true],
    ['no canManageMembers, canEdit true (falls back)', { canEdit: true }, true, true],
    ['no canManageMembers, canEdit false (falls back)', { canEdit: false }, false, false],
  ] as Array<[string, MemberFlags, boolean, boolean]>)('%s', async (_label, flags, picker, removal) => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody(flags)))
    const el = await mountAt('/tasks/t1')
    must(el, 'tasks-detail-lists')
    if (picker) must(el, 'tasks-detail-lists-add-form')
    else expect(shown(el, 'tasks-detail-lists-add-form')).toBeNull()
    if (removal) must(el, 'tasks-detail-lists-remove')
    else expect(shown(el, 'tasks-detail-lists-remove')).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------
// FE-8 — 422 INACTIVE_ORG_MEMBER (PR-3a S9; R17 / N2, ruled 2026-10-07) at the task's member adds
// and on the create form: one code, one copy (`labels.ts` `codeInactiveOrgMember`)
// ---------------------------------------------------------------------------------------------

describe('FE-8 — 422 INACTIVE_ORG_MEMBER at the task member adds and the create form', () => {
  const INACTIVE = '该用户不在当前组织或已停用'
  const TASK_ACCESS = '对方还不能使用任务功能，请管理员先为其开通任务权限。'
  const inactive = () => jsonResponse(422, { error: { code: 'INACTIVE_ORG_MEMBER' } })

  async function submitInto(el: HTMLElement, input: string, form: string, value: string): Promise<void> {
    const field = must(el, input) as HTMLInputElement
    field.value = value
    field.dispatchEvent(new Event('input'))
    await flush()
    ;(must(el, form) as HTMLFormElement).dispatchEvent(new Event('submit', { cancelable: true }))
    await flush()
  }

  it('an assignee add answered INACTIVE_ORG_MEMBER says so next to the assignee form, and nothing else moves', async () => {
    h_.assigneeReply.mockImplementation(() => inactive())
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({ canEdit: true, canManageMembers: true })))
    const el = await mountAt('/tasks/t1')
    await submitInto(el, 'tasks-detail-add-assignee-input', 'tasks-detail-add-assignee-form', 'u9')
    expect(requests('POST', '/api/tasks/t1/assignees').map(([, init]) => init?.body)).toEqual(['{"userId":"u9"}'])
    expect(text(el, 'tasks-detail-membership-error')).toBe(INACTIVE)
    expect(must(el, 'tasks-detail-membership-error').getAttribute('role')).toBe('alert')
    expect(shown(el, 'tasks-detail-follower-error')).toBeNull()
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect((must(el, 'tasks-detail-add-assignee-input') as HTMLInputElement).value).toBe('u9')
    expect(detailReads()).toBe(1)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('a follower add answered INACTIVE_ORG_MEMBER says so next to the follower form, and nothing else moves', async () => {
    h_.followerReply.mockImplementation(() => inactive())
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({ canEdit: true, canManageMembers: true })))
    const el = await mountAt('/tasks/t1')
    await submitInto(el, 'tasks-detail-add-follower-input', 'tasks-detail-add-follower-form', 'u9')
    expect(requests('POST', '/api/tasks/t1/followers').map(([, init]) => init?.body)).toEqual(['{"userId":"u9"}'])
    expect(text(el, 'tasks-detail-follower-error')).toBe(INACTIVE)
    expect(must(el, 'tasks-detail-follower-error').getAttribute('role')).toBe('alert')
    expect(shown(el, 'tasks-detail-membership-error')).toBeNull()
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(shownAll(el, 'tasks-detail-follower').map((row) => row.textContent?.trim())).toEqual([expect.stringContaining('u5')])
    expect(detailReads()).toBe(1)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('a create answered INACTIVE_ORG_MEMBER shows that code\'s copy under the create form; the form itself names no assignee', async () => {
    h_.createReply.mockImplementation(() => inactive())
    const el = await mountAt('/tasks')
    await submitInto(el, 'tasks-create-title', 'tasks-create-form', 'New task')
    const bodies = requests('POST', '/api/tasks').map(([, init]) => JSON.parse(init?.body as string) as Record<string, unknown>)
    expect(bodies).toEqual([{
      title: 'New task', completionMode: 'all', createKey: expect.stringMatching(/^[0-9a-f-]{36}$/),
    }])
    expect(Object.keys(bodies[0])).toEqual(['title', 'completionMode', 'createKey'])
    expect(text(el, 'tasks-create-error')).toBe(INACTIVE)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('a create answered with a 422 code outside the createTask allowlist keeps the generic copy', async () => {
    h_.createReply.mockImplementation(() => jsonResponse(422, { error: { code: 'INVALID_DESCRIPTION' } }))
    const el = await mountAt('/tasks')
    await submitInto(el, 'tasks-create-title', 'tasks-create-form', 'New task')
    expect(text(el, 'tasks-create-error')).toBe('创建任务失败，请稍后重试')
  })

  it('an assignee add answered ASSIGNEE_TASK_ACCESS_REQUIRED says the person needs task access, next to the assignee form', async () => {
    h_.assigneeReply.mockImplementation(() => jsonResponse(422, { error: { code: 'ASSIGNEE_TASK_ACCESS_REQUIRED' } }))
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({ canEdit: true, canManageMembers: true })))
    const el = await mountAt('/tasks/t1')
    await submitInto(el, 'tasks-detail-add-assignee-input', 'tasks-detail-add-assignee-form', 'u9')
    expect(requests('POST', '/api/tasks/t1/assignees').map(([, init]) => init?.body)).toEqual(['{"userId":"u9"}'])
    expect(text(el, 'tasks-detail-membership-error')).toBe(TASK_ACCESS)
    expect(must(el, 'tasks-detail-membership-error').getAttribute('role')).toBe('alert')
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect((must(el, 'tasks-detail-add-assignee-input') as HTMLInputElement).value).toBe('u9')
    expect(detailReads()).toBe(1)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('a create answered ASSIGNEE_TASK_ACCESS_REQUIRED shows that code\'s copy under the create form', async () => {
    h_.createReply.mockImplementation(() => jsonResponse(422, { error: { code: 'ASSIGNEE_TASK_ACCESS_REQUIRED' } }))
    const el = await mountAt('/tasks')
    await submitInto(el, 'tasks-create-title', 'tasks-create-form', 'New task')
    expect(requests('POST', '/api/tasks')).toHaveLength(1)
    expect(text(el, 'tasks-create-error')).toBe(TASK_ACCESS)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('a later create failure without a code drops the previous code: a 500 after INACTIVE_ORG_MEMBER shows the generic copy', async () => {
    h_.createReply.mockImplementationOnce(() => inactive()).mockImplementationOnce(() => jsonResponse(500, {}))
    const el = await mountAt('/tasks')
    await submitInto(el, 'tasks-create-title', 'tasks-create-form', 'New task')
    expect(text(el, 'tasks-create-error')).toBe(INACTIVE)
    await submitInto(el, 'tasks-create-title', 'tasks-create-form', 'New task')
    expect(requests('POST', '/api/tasks')).toHaveLength(2)
    expect(text(el, 'tasks-create-error')).toBe('创建任务失败，请稍后重试')
  })
})

// ---------------------------------------------------------------------------------------------
// Package 2 (S-G2): the source row — the record a dispatched task came from
// ---------------------------------------------------------------------------------------------

/** A detail `source` in the service's shape. */
function sourceBody(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { kind: 'multitable_record', sheetId: 'sht_1', recordId: 'rec_1', viewId: 'viw_1', baseId: null, ...over }
}

/** Every request the page sent, as `METHOD path`. */
function sentRequests(): string[] {
  return fetchCalls().map(([path, init]) => `${init?.method ?? 'GET'} ${path}`)
}

describe('package 2 — the link helper (tasks/taskSourceLink.ts)', () => {
  it('builds the record route from the ids: the view segment, then baseId and recordId in the query', () => {
    expect(taskSourceRecordPath({ kind: 'multitable_record', sheetId: 'sht_1', recordId: 'rec_1', viewId: 'viw_1', baseId: null }))
      .toBe('/multitable/sht_1/viw_1?recordId=rec_1')
    expect(taskSourceRecordPath({ kind: 'multitable_record', sheetId: 'sht_1', recordId: 'rec_1', viewId: 'viw_1', baseId: 'bse_1' }))
      .toBe('/multitable/sht_1/viw_1?baseId=bse_1&recordId=rec_1')
  })

  it('encodes every id', () => {
    expect(taskSourceRecordPath({ kind: 'multitable_record', sheetId: 'a&b', recordId: 'r=1&x', viewId: 'v+1', baseId: 'b&c' }))
      .toBe('/multitable/a%26b/v%2B1?baseId=b%26c&recordId=r%3D1%26x')
  })

  it('refuses a source without a view: the route needs a view segment', () => {
    expect(taskSourceRecordPath({ kind: 'multitable_record', sheetId: 'sht_1', recordId: 'rec_1', viewId: null, baseId: 'bse_1' })).toBeNull()
  })

  it.each([
    ['sheetId', '../admin'],
    ['sheetId', 'sht/1'],
    ['viewId', 'viw?x=1'],
    ['viewId', '..'],
    ['recordId', 'rec#1'],
    ['recordId', 'rec%2F1'],
    ['recordId', ''],
    ['baseId', 'bse\\1'],
    ['baseId', 'b c'],
  ])('refuses a source whose %s is %j', (key, value) => {
    const source = { kind: 'multitable_record', sheetId: 'sht_1', recordId: 'rec_1', viewId: 'viw_1', baseId: null, [key]: value } as TaskDetailSource
    expect(taskSourceRecordPath(source)).toBeNull()
  })

  it('the segment rule is the service\'s source-id rule', () => {
    for (const ok of ['sht_1', 'rec_0f3c', 'a.b', '...', 'x'.repeat(255), '!~']) expect(isPlainSourceSegment(ok)).toBe(true)
    for (const bad of ['', '.', '..', 'x'.repeat(256), 'a/b', 'a?b', 'a#b', 'a%b', 'a\\b', 'a b', '记录', 1, null, undefined]) {
      expect(isPlainSourceSegment(bad)).toBe(false)
    }
  })
})

describe('links in task text', () => {
  it('leaves the punctuation that ends a sentence out of the address', () => {
    for (const end of ['.', ',', '?', '...', ';', "'"]) {
      expect(taskTextParts(`see /approvals/a-1${end} ok`, 'https://a.test', ''), end).toEqual([
        { text: 'see ' }, { text: '/approvals/a-1', to: '/approvals/a-1' }, { text: `${end} ok` },
      ])
    }
  })

  it('links only local details and records under the router base, keeping the original text and edits', async () => {
    const approval = '/app/approvals/a-1?from=tasks#step'
    const record = '/app/multitable/s/v?baseId=b&recordId=r%2B1#comments'
    const copied = '/app/multitable/s/v?baseId=b#recordId=r2'
    const description = `请看${location.origin}${approval}，再看（${record}）。\n<b>原文</b>`
    const body = `记录 (${location.origin}${copied})！审批：${approval}；`
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ description })))
    h_.commentsReply.mockReturnValueOnce(jsonResponse(200, {
      items: [{ id: 'c1', taskId: 't1', authorId: 'u1', body, deleted: false, createdAt: '2031-03-15T02:00:00Z' }], total: 1,
    }))
    const el = await mountAt('/tasks/t1', '/app/')
    const detail = must(el, 'tasks-detail-description')
    const comment = must(el, 'tasks-detail-comment-body')
    expect(detail.textContent).toBe(`描述：${description}`)
    expect(detail.querySelector('b')).toBeNull()
    expect(comment.textContent).toBe(body)
    const links = (node: HTMLElement) => Array.from(node.querySelectorAll('a'), a => [a.textContent, a.getAttribute('href')])
    expect(links(detail)).toEqual([[location.origin + approval, approval], [record, record]])
    expect(links(comment)).toEqual([[location.origin + copied, copied], [approval, approval]])
    expect(control(el, 'description').value).toBe(description)
    await click(el, 'tasks-detail-comment-edit')
    expect((must(el, 'tasks-detail-comment-edit-input') as HTMLTextAreaElement).value).toBe(body)
    expect(shown(el, 'tasks-detail-comment-body')).toBeNull()
  })

  it('leaves other routes, origins, schemes and malformed IDs as text beside a valid link', async () => {
    const description = [
      'https://outside.invalid/app/approvals/a', '//outside.invalid/app/approvals/a',
      'javascript:/app/approvals/a', 'javascript:' + location.origin + '/app/approvals/a',
      'javascript:alert(/app/approvals/a)', '/app/%61pprovals/a',
      location.origin + '/approvals/a', '/app2/approvals/a', '/app/tasks/t1', '/app/approvals/a%2Fb',
      '/app/approvals/%zz', '/app/approvals/pending', '/app/approvals/history', '/app/approvals/metrics',
      '/app/approvals/new/t', '/app/approvals/attendance', '/app/approvals/batch-transfer',
      '/app/multitable/s/v', '/app/multitable/s/v?recordId=', '/app/multitable/s/v#otherrecordId=r',
      '/app/multitable/templates/v?recordId=r', '/app/multitable/comments/inbox#recordId=r',
      '/app/approvals/a',
    ].join(' ')
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ description })))
    const node = must(await mountAt('/tasks/t1', '/app/'), 'tasks-detail-description')
    expect(node.textContent).toBe(`描述：${description}`)
    expect(Array.from(node.querySelectorAll('a'), a => a.getAttribute('href'))).toEqual(['/app/approvals/a'])
  })

  it('runs the leave prompt when following a pasted link with a draft', async () => {
    const path = '/approvals/a?from=task#step'
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ description: path })))
    const el = await mountAt('/tasks/t1')
    const draft = typeComment(el, 'Still typing')
    const link = must(el, 'tasks-detail-description').querySelector('a')!
    expect(link).not.toBeNull()
    link.click()
    await flush(30)
    expect(text(el, 'tasks-description-leave')).toContain('有未保存的评论')
    await click(el, 'tasks-description-continue')
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    expect(draft.value).toBe('Still typing')
    link.click()
    await flush(30)
    await click(el, 'tasks-description-discard')
    await flush(30)
    expect(router!.currentRoute.value.fullPath).toBe(path)
  })
})

describe('package 2 — the source row on /tasks/:id', () => {
  it('shows 来源：多维表记录 with a link to the record, and reads nothing from the record', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ source: sourceBody() })))
    const el = await mountAt('/tasks/t1')
    expect(text(el, 'tasks-detail-source')).toBe('来源：多维表记录')
    const link = must(el, 'tasks-detail-source-link') as HTMLAnchorElement
    expect(link.tagName).toBe('A')
    expect(link.getAttribute('href')).toBe('/multitable/sht_1/viw_1?recordId=rec_1')
    expect(link.textContent?.trim()).toBe('多维表记录')
    expect(shown(el, 'tasks-detail-source-plain')).toBeNull()
    expect(sentRequests().filter((request) => !/ \/api\/(tasks|task-lists)\b/.test(request))).toEqual([])
  })

  it('carries the base id in the link when the source has one', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ source: sourceBody({ baseId: 'bse_1' }) })))
    const el = await mountAt('/tasks/t1')
    expect(must(el, 'tasks-detail-source-link').getAttribute('href')).toBe('/multitable/sht_1/viw_1?baseId=bse_1&recordId=rec_1')
  })

  it('resolves the link through the router: an app served under a sub-path links under it', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ source: sourceBody() })))
    const el = await mountAt('/tasks/t1', '/app/')
    expect(must(el, 'tasks-detail-source-link').getAttribute('href')).toBe('/app/multitable/sht_1/viw_1?recordId=rec_1')
  })

  it('shows the row without a link when the source has no view', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ source: sourceBody({ viewId: null }) })))
    const el = await mountAt('/tasks/t1')
    expect(text(el, 'tasks-detail-source')).toBe('来源：多维表记录')
    expect(shown(el, 'tasks-detail-source-link')).toBeNull()
    expect(text(el, 'tasks-detail-source-plain')).toBe('多维表记录')
    expect(el.querySelector('[data-testid="tasks-detail-source"] a')).toBeNull()
  })

  it('shows the row without a link when an id is not a plain path segment', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ source: sourceBody({ sheetId: '../sht_evil' }) })))
    const el = await mountAt('/tasks/t1')
    expect(text(el, 'tasks-detail-source')).toBe('来源：多维表记录')
    expect(el.querySelector('[data-testid="tasks-detail-source"] a')).toBeNull()
    expect(el.innerHTML).not.toContain('sht_evil')
  })

  it('shows no source row for a task without a source', async () => {
    const el = await mountAt('/tasks/t1')
    must(el, 'tasks-detail')
    expect(shown(el, 'tasks-detail-source')).toBeNull()
  })

  it('a malformed source makes the detail fail to load, like any malformed body', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ source: sourceBody({ kind: 'approval' }) })))
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail')).toBeNull()
    expect(text(el, 'tasks-detail-error')).toBe('加载任务详情失败，请稍后重试')
  })

  it('an older task keeps the source line its description holds, beside the row (the dispatch no longer writes one)', async () => {
    const description = '来源：/multitable/sht_1/viw_1?recordId=rec_1'
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ description, source: sourceBody() })))
    const el = await mountAt('/tasks/t1')
    expect(text(el, 'tasks-detail-description')).toBe(`描述：${description}`)
    expect(text(el, 'tasks-detail-source')).toBe('来源：多维表记录')
    expect(patchBodies()).toEqual([])
  })

  it('reads in English under the English locale', async () => {
    h_.zh = false
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ source: sourceBody() })))
    const el = await mountAt('/tasks/t1')
    expect(text(el, 'tasks-detail-source')).toBe('Source: Multitable record')
    expect(must(el, 'tasks-detail-source-link').textContent?.trim()).toBe('Multitable record')
  })

  it('shows the row in English without a link too', async () => {
    h_.zh = false
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ source: sourceBody({ viewId: null }) })))
    const el = await mountAt('/tasks/t1')
    expect(text(el, 'tasks-detail-source')).toBe('Source: Multitable record')
    expect(shown(el, 'tasks-detail-source-link')).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------
// Package 1b: the names on the task (`GET /api/tasks/:id/people`) and the people picker on the
// assignee and follower forms. The user-id forms stay, folded under a toggle.
// ---------------------------------------------------------------------------------------------

describe('package 1b — the names on the task', () => {
  const body = () => memberBody({ canEdit: true, canManageMembers: true }, {
    assignees: [{ userId: 'u1', completedAt: null }, { userId: 'u2', completedAt: null }, { userId: 'u3', completedAt: null }],
  })

  function assigneeTexts(el: HTMLElement): string[] {
    return shownAll(el, 'tasks-detail-assignee').map((row) => row.querySelector('.tasks-view__detail-assignee-id')?.textContent?.trim() ?? '')
  }

  it('names replace the ids, a person no longer active carries 已停用, and an id the answer does not name stays as it is', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, body()))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: '张三', status: 'active' },
      u2: { name: '李四', status: 'inactive' },
      u5: { name: '王五', status: 'inactive' },
    } }))
    const el = await mountAt('/tasks/t1')
    expect(requests('GET', '/api/tasks/t1/people')).toHaveLength(1)
    expect(assigneeTexts(el)).toEqual(['张三', '李四', 'u3'])
    const rows = shownAll(el, 'tasks-detail-assignee')
    expect(rows.map((row) => row.querySelector('[data-testid="tasks-detail-person-inactive"]')?.textContent ?? null)).toEqual([null, '已停用', null])
    const follower = must(el, 'tasks-detail-follower')
    expect(follower.textContent).toContain('王五')
    expect(follower.querySelector('[data-testid="tasks-detail-person-inactive"]')?.textContent).toBe('已停用')
  })

  const unusable: Array<[string, () => Response | Promise<Response>]> = [
    ['a 404', () => jsonResponse(404, { error: { code: 'NOT_FOUND' } })],
    ['a 403', () => jsonResponse(403, {})],
    ['a 500', () => jsonResponse(500, {})],
    ['a 200 with a malformed entry', () => jsonResponse(200, { people: { u1: { name: 7, status: 'active' } } })],
    ['a 200 of another shape', () => jsonResponse(200, { items: [] })],
    ['a transport failure', () => Promise.reject(new TypeError('network down'))],
  ]
  for (const [name, reply] of unusable) {
    it(`${name} leaves the ids, shows no mark, and the rest of the page as it was`, async () => {
      h_.detailReply.mockImplementation(() => jsonResponse(200, body()))
      h_.peopleReply.mockImplementation(reply)
      const el = await mountAt('/tasks/t1')
      expect(assigneeTexts(el)).toEqual(['u1', 'u2', 'u3'])
      expect(shownAll(el, 'tasks-detail-person-inactive')).toEqual([])
      expect(text(el, 'tasks-detail-title')).toBe('Plan')
      expect(must(el, 'tasks-detail-follower').textContent).toContain('u5')
      must(el, 'tasks-detail-pick-assignee')
      must(el, 'tasks-detail-add-assignee-form')
      expect(shown(el, 'tasks-action-error')).toBeNull()
    })
  }

  it('an answer for a task the viewer has since left is not applied', async () => {
    const late = deferred<Response>()
    h_.detailReply.mockImplementation((id: string) => jsonResponse(200, memberBody({ canEdit: true, canManageMembers: true }, { id, title: id })))
    h_.peopleReply.mockImplementationOnce(() => late.promise)
    const el = await mountAt('/tasks/t1')
    await go('/tasks/t2')
    late.resolve(jsonResponse(200, { people: { u1: { name: '张三', status: 'inactive' } } }))
    await flush()
    expect(assigneeTexts(el)).toEqual(['u1', 'u2'])
    expect(shownAll(el, 'tasks-detail-person-inactive')).toEqual([])
  })

  const commentRow = (id: string, authorId: string, over: Record<string, unknown> = {}) =>
    ({ id, taskId: 't1', authorId, body: `Body ${id}`, deleted: false, createdAt: '2031-03-01T08:00:00.000Z', ...over })
  const thread = (...items: Array<Record<string, unknown>>) => () => jsonResponse(200, { items, total: items.length })
  const authorTexts = (el: HTMLElement) => shownAll(el, 'tasks-detail-comment-author').map((node) => node.textContent?.trim())

  it.each([
    ['Chinese', {
      zh: true, remove: '移除', edit: '编辑', deleteText: '删除',
      assigneeNames: ['移除负责人「Shared label · u1」', '移除负责人「Shared label · u2」'],
      followerName: '移除关注人「Shared label · u5」',
      editName: '编辑「Shared label · u1」的评论', deleteName: '删除「Shared label · u1」的评论',
    }],
    ['English', {
      zh: false, remove: 'Remove', edit: 'Edit', deleteText: 'Delete',
      assigneeNames: ['Remove assignee "Shared label · u1"', 'Remove assignee "Shared label · u2"'],
      followerName: 'Remove follower "Shared label · u5"',
      editName: 'Edit comment by "Shared label · u1"', deleteName: 'Delete comment by "Shared label · u1"',
    }],
  ] as const)('names detail buttons after the displayed person in %s', async (_locale, {
    zh, remove, edit, deleteText, assigneeNames, followerName, editName, deleteName,
  }) => {
    h_.zh = zh
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({
      canEdit: true, canManageMembers: true,
    }, {
      assignees: [{ userId: 'u1', completedAt: null }, { userId: 'u2', completedAt: null }],
      followers: ['u5'],
    })))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: 'Shared label', status: 'active' },
      u2: { name: 'Shared label', status: 'active' },
      u5: { name: 'Shared label', status: 'active' },
    } }))
    h_.commentsReply.mockImplementation(thread(commentRow('c1', 'u1'), commentRow('c2', 'u2')))
    const el = await mountAt('/tasks/t1')
    const buttonLabels = (testId: string) => shownAll(el, testId).map((button) => [
      button.textContent?.trim(),
      button.getAttribute('aria-label'),
    ])
    expect(assigneeTexts(el)).toEqual(['Shared label · u1', 'Shared label · u2'])
    expect(authorTexts(el)).toEqual(['Shared label · u1', 'Shared label · u2'])
    expect(buttonLabels('tasks-detail-assignee-remove')).toEqual(assigneeNames.map((name) => [remove, name]))
    expect(buttonLabels('tasks-detail-follower-remove')).toEqual([[remove, followerName]])
    expect(buttonLabels('tasks-detail-comment-edit')).toEqual([[edit, editName]])
    expect(buttonLabels('tasks-detail-comment-delete')).toEqual([[deleteText, deleteName]])
  })

  it("names detail buttons with the plain name when the person's name is unique", async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({
      canEdit: true, canManageMembers: true,
    }, {
      assignees: [{ userId: 'u1', completedAt: null }],
      followers: ['u5'],
    })))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: '张三', status: 'active' },
      u5: { name: '王五', status: 'active' },
    } }))
    h_.commentsReply.mockImplementation(thread(commentRow('c1', 'u1')))
    const el = await mountAt('/tasks/t1')
    expect(must(el, 'tasks-detail-assignee-remove').getAttribute('aria-label')).toBe('移除负责人「张三」')
    expect(must(el, 'tasks-detail-follower-remove').getAttribute('aria-label')).toBe('移除关注人「王五」')
    expect(must(el, 'tasks-detail-comment-edit').getAttribute('aria-label')).toBe('编辑「张三」的评论')
    expect(must(el, 'tasks-detail-comment-delete').getAttribute('aria-label')).toBe('删除「张三」的评论')
  })

  it('disambiguates two assignees while keeping inactive and task access marks on their ids', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, body()))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: 'Shared name', status: 'active' },
      u2: { name: 'Shared name', status: 'inactive' },
    } }))
    h_.peopleResolveReply.mockImplementation(() => jsonResponse(200, {
      items: [{ id: 'u2', name: 'Shared name', detail: '', canUseTasks: false }], truncated: false,
    }))
    h_.commentsReply.mockImplementation(thread(commentRow('c1', 'u2')))
    const el = await mountAt('/tasks/t1')
    expect(assigneeTexts(el)).toEqual(['Shared name · u1', 'Shared name · u2', 'u3'])
    const rows = shownAll(el, 'tasks-detail-assignee')
    expect(rows.map((row) => row.querySelector('[data-testid="tasks-detail-person-inactive"]') !== null)).toEqual([false, true, false])
    expect(rows.map((row) => row.querySelector('[data-testid="tasks-detail-person-no-access"]') !== null)).toEqual([false, true, false])
    expect(authorTexts(el)).toEqual(['Shared name · u2'])
    expect(shownAll(el, 'tasks-detail-comment-author-inactive')).toHaveLength(1)
    expect(must(el, 'tasks-detail-comment-author').getAttribute('data-author-id')).toBe('u2')
  })

  it('disambiguates an assignee and a follower and removes the follower by id', async () => {
    let followers = ['u5']
    h_.detailReply.mockImplementation(() => jsonResponse(200, { ...body(), followers }))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: 'Shared name', status: 'active' },
      u5: { name: 'Shared name', status: 'active' },
    } }))
    h_.apiFetch.mockImplementation((path: string, init?: FetchInit) => {
      if (init?.method !== 'DELETE' || path !== '/api/tasks/t1/followers/u5') return fakeFetch(path, init)
      followers = []
      return jsonResponse(200, { id: 't1', followers })
    })
    const el = await mountAt('/tasks/t1')
    expect(assigneeTexts(el)).toEqual(['Shared name · u1', 'u2', 'u3'])
    expect(must(el, 'tasks-detail-follower').querySelector('span')?.textContent).toBe('Shared name · u5')
    await click(el, 'tasks-detail-follower-remove')
    expect(requests('DELETE', '/api/tasks/t1/followers/u5')).toHaveLength(1)
    expect(assigneeTexts(el)).toEqual(['Shared name', 'u2', 'u3'])
  })

  it('counts a repeated creator once and keeps unnamed people as ids without counting an undisplayed person', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, { ...body(), createdBy: 'u1', followers: ['u1', 'u5'] }))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: 'Unique name', status: 'active' },
      u2: { name: '', status: 'active' },
      u5: { name: 'u3', status: 'active' },
      u9: { name: 'Unique name', status: 'active' },
    } }))
    h_.commentsReply.mockImplementation(thread(commentRow('c1', 'u1'), commentRow('c2', 'u1'), commentRow('c3', 'u2')))
    const el = await mountAt('/tasks/t1')
    expect(text(el, 'tasks-detail-creator')).toBe('创建人：Unique name')
    expect(assigneeTexts(el)).toEqual(['Unique name', 'u2', 'u3'])
    expect(shownAll(el, 'tasks-detail-follower').map((row) => row.querySelector('span')?.textContent)).toEqual(['Unique name', 'u3'])
    expect(authorTexts(el)).toEqual(['Unique name', 'Unique name', 'u2'])
  })

  it('distinguishes an inactive creator from a namesake without another lookup', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, { ...body(), createdBy: 'u9', followers: ['u1', 'u5'] }))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: '张三', status: 'active' },
      u9: { name: '张三', status: 'inactive' },
    } }))
    h_.commentsReply.mockImplementation(thread(commentRow('c1', 'u1')))
    const el = await mountAt('/tasks/t1')
    expect(must(el, 'tasks-detail-title').nextElementSibling).toBe(must(el, 'tasks-detail-creator'))
    expect(text(el, 'tasks-detail-creator')).toContain('创建人：张三 · u9')
    expect(text(must(el, 'tasks-detail-creator'), 'tasks-detail-creator-inactive')).toBe('已停用')
    expect(assigneeTexts(el)).toEqual(['张三 · u1', 'u2', 'u3'])
    expect(must(el, 'tasks-detail-follower').querySelector('span')?.textContent).toBe('张三 · u1')
    expect(authorTexts(el)).toEqual(['张三 · u1'])
    expect(requests('GET', '/api/tasks/t1/people')).toHaveLength(1)
    expect(resolvedIdBatches()).toEqual([['u1', 'u2', 'u3', 'u5']])
    expect(h_.peopleSearchReply).not.toHaveBeenCalled()
  })

  it('shows the unnamed creator by id without a directory lookup', async () => {
    h_.zh = false
    h_.detailReply.mockImplementation(() => jsonResponse(200, { ...body(), createdBy: 'u9', canEdit: false }))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: { u9: { name: '', status: 'active' } } }))
    const el = await mountAt('/tasks/t1')
    expect(text(el, 'tasks-detail-creator')).toBe('Creator: u9')
    expect(requests('GET', '/api/tasks/t1/people')).toHaveLength(1)
    expect(resolvedIdBatches()).toEqual([])
    expect(h_.peopleSearchReply).not.toHaveBeenCalled()
  })

  it('updates both labels when a comment author lookup reveals a shared name', async () => {
    const lookup = deferred<Response>()
    h_.detailReply.mockImplementation(() => jsonResponse(200, { ...body(), canEdit: false }))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: 'Shared name', status: 'active' },
    } }))
    h_.commentsReply.mockImplementation(thread(commentRow('c1', 'u8', { body: null, deleted: true })))
    h_.peopleResolveReply.mockImplementation(() => lookup.promise)
    const el = await mountAt('/tasks/t1')
    expect(assigneeTexts(el)).toEqual(['Shared name', 'u2', 'u3'])
    expect(authorTexts(el)).toEqual(['u8'])
    lookup.resolve(jsonResponse(200, { items: [{ id: 'u8', name: 'Shared name', detail: '', canUseTasks: true }], truncated: false }))
    await flush()
    expect(assigneeTexts(el)).toEqual(['Shared name · u1', 'u2', 'u3'])
    expect(authorTexts(el)).toEqual(['Shared name · u8'])
  })

  it('counts only visible comment authors while a comment is being edited', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, { ...body(), createdBy: 'u2', assignees: [{ userId: 'u2', completedAt: null }] }))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: 'Shared name', status: 'active' },
      u2: { name: 'Shared name', status: 'active' },
    } }))
    h_.commentsReply.mockImplementation(thread(commentRow('c1', 'u1')))
    const el = await mountAt('/tasks/t1')
    expect(assigneeTexts(el)).toEqual(['Shared name · u2'])
    expect(authorTexts(el)).toEqual(['Shared name · u1'])
    await click(el, 'tasks-detail-comment-edit')
    expect(authorTexts(el)).toEqual([])
    expect(assigneeTexts(el)).toEqual(['Shared name'])
    await click(el, 'tasks-detail-comment-edit-cancel')
    expect(assigneeTexts(el)).toEqual(['Shared name · u2'])
    expect(authorTexts(el)).toEqual(['Shared name · u1'])
  })

  it('adds ids to both shared names when task people arrive after a directory name is shown', async () => {
    const late = deferred<Response>()
    h_.detailReply.mockImplementation(() => jsonResponse(200, body()))
    h_.peopleReply.mockImplementation(() => late.promise)
    h_.peopleResolveReply.mockImplementation(() => jsonResponse(200, {
      items: [{ id: 'u1', name: 'Shared name', detail: '', canUseTasks: true }], truncated: false,
    }))
    const el = await mountAt('/tasks/t1')
    expect(assigneeTexts(el)).toEqual(['Shared name', 'u2', 'u3'])
    expect(shownAll(el, 'tasks-detail-follower').map((row) => row.querySelector('span')?.textContent)).toEqual(['u5'])
    late.resolve(jsonResponse(200, { people: { u5: { name: 'Shared name', status: 'active' } } }))
    await flush()
    expect(shownAll(el, 'tasks-detail-follower').map((row) => row.querySelector('span')?.textContent)).toEqual(['Shared name · u5'])
    expect(assigneeTexts(el)).toEqual(['Shared name · u1', 'u2', 'u3'])
  })

  it('still counts an author while one comment is edited and another is shown', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, { ...body(), assignees: [{ userId: 'u2', completedAt: null }] }))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: 'Shared name', status: 'active' },
      u2: { name: 'Shared name', status: 'active' },
    } }))
    h_.commentsReply.mockImplementation(thread(commentRow('c1', 'u1'), commentRow('c2', 'u1')))
    const el = await mountAt('/tasks/t1')
    expect(assigneeTexts(el)).toEqual(['Shared name · u2'])
    expect(authorTexts(el)).toEqual(['Shared name · u1', 'Shared name · u1'])
    await click(el, 'tasks-detail-comment-edit')
    expect(authorTexts(el)).toEqual(['Shared name · u1'])
    expect(assigneeTexts(el)).toEqual(['Shared name · u2'])
  })

  function resolvedIdBatches(): string[][] {
    return h_.peopleResolveReply.mock.calls.map(([query]) => new URLSearchParams(query as string).get('ids')?.split(',') ?? [])
  }

  it('comment authors use task names, including tombstones; assignees and followers are looked up for access, and an author the task does not name is looked up on its own', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, body()))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: '张三', status: 'active' },
      u5: { name: '王五', status: 'active' },
    } }))
    h_.commentsReply.mockImplementation(thread(
      commentRow('c1', 'u1'),
      commentRow('c2', 'u5', { body: null, deleted: true }),
      commentRow('c3', 'u8'),
    ))
    const el = await mountAt('/tasks/t1')
    expect(authorTexts(el)).toEqual(['张三', '王五', 'u8'])
    expect(shownAll(el, 'tasks-detail-comment-author').map((node) => node.getAttribute('data-author-id'))).toEqual(['u1', 'u5', 'u8'])
    expect(shownAll(el, 'tasks-detail-comment-author-inactive')).toEqual([])
    expect(requests('GET', '/api/tasks/t1/people')).toHaveLength(1)
    expect(h_.peopleSearchReply).not.toHaveBeenCalled()
    expect(resolvedIdBatches()).toEqual([['u1', 'u2', 'u3', 'u5'], ['u8']])
    expect(fetchCalls().filter(([path]) => path.startsWith('/api/tasks/people')).map(([path]) => path)).toEqual([
      '/api/tasks/people?ids=u1,u2,u3,u5',
      '/api/tasks/people?ids=u8',
    ])
  })

  it('a read-only viewer sees task names, looks up only an author the task does not name, and does not search', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, { ...body(), canEdit: false }))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: '张三', status: 'active' },
      u5: { name: '王五', status: 'active' },
    } }))
    h_.commentsReply.mockImplementation(thread(
      commentRow('c1', 'u1'),
      commentRow('c2', 'u5', { body: null, deleted: true }),
      commentRow('c3', 'u8'),
    ))
    h_.peopleResolveReply.mockImplementation((query: string) => {
      const ids = new URLSearchParams(query).get('ids')?.split(',') ?? []
      const items = ids.filter((id) => id === 'u8').map((id) => ({ id, name: '钱七', detail: '', canUseTasks: true }))
      return jsonResponse(200, { items, truncated: false })
    })
    const el = await mountAt('/tasks/t1')
    expect(authorTexts(el)).toEqual(['张三', '王五', '钱七'])
    expect(shownAll(el, 'tasks-detail-comment-author').map((node) => node.getAttribute('data-author-id'))).toEqual(['u1', 'u5', 'u8'])
    expect(shownAll(el, 'tasks-detail-comment-author-inactive')).toEqual([])
    expect(shownAll(el, 'tasks-detail-person-no-access')).toEqual([])
    expect(requests('GET', '/api/tasks/t1/people')).toHaveLength(1)
    expect(h_.peopleSearchReply).not.toHaveBeenCalled()
    expect(resolvedIdBatches()).toEqual([['u8']])
    expect(fetchCalls().filter(([path]) => path.startsWith('/api/tasks/people')).map(([path]) => path)).toEqual(['/api/tasks/people?ids=u8'])
  })

  it("a former member's comment carries 已停用 under its own mark; the marks on the assignee and follower rows count as before", async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, body()))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u2: { name: '李四', status: 'inactive' },
      u5: { name: '王五', status: 'active' },
    } }))
    h_.commentsReply.mockImplementation(thread(commentRow('c1', 'u2'), commentRow('c2', 'u5')))
    const el = await mountAt('/tasks/t1')
    expect(authorTexts(el)).toEqual(['李四', '王五'])
    const marks = shownAll(el, 'tasks-detail-comment-author-inactive')
    expect(marks.map((node) => node.textContent?.trim())).toEqual(['已停用'])
    expect(marks[0].closest('[data-testid="tasks-detail-comment"]')?.querySelector('[data-testid="tasks-detail-comment-author"]')?.getAttribute('data-author-id')).toBe('u2')
    expect(shownAll(el, 'tasks-detail-person-inactive')).toHaveLength(1)
  })

  it("edit and delete still go by the author's id: shown on the viewer's own comment, not on another's with the same name", async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, body()))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: 'Shared name', status: 'active' },
      u2: { name: 'Shared name', status: 'active' },
    } }))
    h_.commentsReply.mockImplementation(thread(commentRow('c1', 'u1'), commentRow('c2', 'u2')))
    const el = await mountAt('/tasks/t1')
    const commentRows = shownAll(el, 'tasks-detail-comment')
    expect(commentRows.map((row) => row.querySelector('[data-testid="tasks-detail-comment-author"]')?.textContent?.trim())).toEqual(['Shared name · u1', 'Shared name · u2'])
    expect(commentRows.map((row) => row.querySelector('[data-testid="tasks-detail-comment-edit"]') !== null)).toEqual([true, false])
    expect(commentRows.map((row) => row.querySelector('[data-testid="tasks-detail-comment-delete"]') !== null)).toEqual([true, false])
  })

  it('a names read that fails leaves the comment authors as ids, with no mark', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, body()))
    h_.peopleReply.mockImplementation(() => jsonResponse(500, {}))
    h_.commentsReply.mockImplementation(thread(commentRow('c1', 'u1'), commentRow('c2', 'u2')))
    const el = await mountAt('/tasks/t1')
    expect(authorTexts(el)).toEqual(['u1', 'u2'])
    expect(shownAll(el, 'tasks-detail-comment-author-inactive')).toEqual([])
  })

  it('a task name wins over the directory, and an author outside the task shows the directory name', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, body()))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: '张三', status: 'active' },
      u2: { name: '李四', status: 'active' },
    } }))
    h_.commentsReply.mockImplementation(thread(commentRow('c1', 'u1'), commentRow('c2', 'u8')))
    h_.peopleResolveReply.mockImplementation((query: string) => {
      const ids = new URLSearchParams(query).get('ids')?.split(',') ?? []
      const named: Record<string, string> = { u1: '目录张三', u2: '目录李四', u8: '钱七' }
      const items = ids.flatMap((id) => {
        if (id === 'u2') return [{ id, name: named[id], detail: '', canUseTasks: false }]
        if (named[id] === undefined) return []
        return [{ id, name: named[id], detail: '', canUseTasks: true }]
      })
      return jsonResponse(200, { items, truncated: false })
    })
    const el = await mountAt('/tasks/t1')
    expect(authorTexts(el)).toEqual(['张三', '钱七'])
    expect(assigneeTexts(el)).toEqual(['张三', '李四', 'u3'])
    expect(shownAll(el, 'tasks-detail-assignee').map((row) => row.querySelector('[data-testid="tasks-detail-person-no-access"]') !== null)).toEqual([false, true, false])
    expect(shownAll(el, 'tasks-detail-comment-author-inactive')).toEqual([])
    expect(resolvedIdBatches()).toEqual([['u1', 'u2', 'u3', 'u5'], ['u8']])
  })

  for (const first of ['the comments', 'the task people'] as const) {
    it(`with ${first} finishing first, an author the task does not name is asked for once both reads have settled`, async () => {
      const taskPeopleRead = deferred<Response>()
      const commentRead = deferred<Response>()
      h_.detailReply.mockImplementation(() => jsonResponse(200, { ...body(), canEdit: false }))
      h_.peopleReply.mockImplementation(() => taskPeopleRead.promise)
      h_.commentsReply.mockImplementation(() => commentRead.promise)
      h_.peopleResolveReply.mockImplementation((query: string) => {
        const ids = new URLSearchParams(query).get('ids')?.split(',') ?? []
        const items = ids.filter((id) => id === 'u8').map((id) => ({ id, name: '钱七', detail: '', canUseTasks: true }))
        return jsonResponse(200, { items, truncated: false })
      })
      const el = await mountAt('/tasks/t1')
      expect(resolvedIdBatches()).toEqual([])
      const peopleBody = jsonResponse(200, { people: { u1: { name: '张三', status: 'active' } } })
      const commentsBody = jsonResponse(200, { items: [commentRow('c1', 'u1'), commentRow('c2', 'u8')], total: 2 })
      if (first === 'the comments') {
        commentRead.resolve(commentsBody)
        await flush()
        expect(resolvedIdBatches()).toEqual([])
        expect(authorTexts(el)).toEqual(['u1', 'u8'])
        taskPeopleRead.resolve(peopleBody)
      } else {
        taskPeopleRead.resolve(peopleBody)
        await flush()
        expect(resolvedIdBatches()).toEqual([])
        expect(shown(el, 'tasks-detail-comments-list')).toBeNull()
        commentRead.resolve(commentsBody)
      }
      await flush()
      expect(resolvedIdBatches()).toEqual([['u8']])
      expect(authorTexts(el)).toEqual(['张三', '钱七'])
    })
  }

  it('an old comment uses the directory name after its author is removed as an assignee', async () => {
    const me = { userId: 'u1', completedAt: null }
    const author = { userId: 'u2', completedAt: null }
    let assignees = [author, me]
    h_.detailReply.mockImplementation(() => jsonResponse(200, { ...body(), assignees }))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: assignees.includes(author)
      ? { u2: { name: 'Task name', status: 'active' } } : {} }))
    h_.commentsReply.mockImplementation(thread(commentRow('c1', 'u2')))
    h_.peopleResolveReply.mockImplementation((query: string) => {
      const ids = new URLSearchParams(query).get('ids')?.split(',') ?? []
      const items = ids.includes('u2') ? [{ id: 'u2', name: 'Directory name', detail: '', canUseTasks: true }] : []
      return jsonResponse(200, { items, truncated: false })
    })
    h_.apiFetch.mockImplementation((path: string, init?: FetchInit) => {
      if (init?.method !== 'DELETE' || path !== '/api/tasks/t1/assignees/u2') return fakeFetch(path, init)
      assignees = [me]
      return jsonResponse(200, { id: 't1', status: 'open', completionMode: 'all', assignees })
    })

    const el = await mountAt('/tasks/t1')
    expect(assigneeTexts(el)).toEqual(['Task name', 'u1'])
    expect(authorTexts(el)).toEqual(['Task name'])
    await click(el, 'tasks-detail-assignee-remove')
    expect(requests('DELETE', '/api/tasks/t1/assignees/u2')).toHaveLength(1)
    expect(h_.peopleReply).toHaveBeenCalledTimes(2)
    expect(assigneeTexts(el)).toEqual(['u1'])
    expect(h_.commentsReply).toHaveBeenCalledTimes(1)
    expect(authorTexts(el)).toEqual(['Directory name'])
  })

  it('one lookup lists each missing author once, including a repeated id', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, {
      ...body(),
      assignees: [{ userId: 'u2', completedAt: null }, { userId: 'u3', completedAt: null }],
    }))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {
      u1: { name: '张三', status: 'active' },
      u2: { name: '李四', status: 'active' },
    } }))
    h_.commentsReply.mockImplementation(thread(
      commentRow('c1', 'u1'),
      commentRow('c2', 'u8'),
      commentRow('c3', 'u8'),
      commentRow('c4', 'u4'),
    ))
    h_.peopleResolveReply.mockImplementation((query: string) => {
      const ids = new URLSearchParams(query).get('ids')?.split(',') ?? []
      const named: Record<string, string> = { u1: '目录张三', u8: '钱七', u4: '孙八' }
      const items = ids.filter((id) => named[id] !== undefined).map((id) => ({ id, name: named[id], detail: '', canUseTasks: true }))
      return jsonResponse(200, { items, truncated: false })
    })
    const el = await mountAt('/tasks/t1')
    expect(authorTexts(el)).toEqual(['张三', '钱七', '钱七', '孙八'])
    expect(shownAll(el, 'tasks-detail-comment-author-inactive')).toEqual([])
    expect(resolvedIdBatches()).toEqual([['u2', 'u3', 'u5'], ['u8', 'u4']])
  })

  it('a forbidden lookup still shows the author id and does not ask for the next task', async () => {
    h_.detailReply.mockImplementation((id: string) => jsonResponse(200, { ...body(), id, canEdit: false }))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {} }))
    h_.commentsReply.mockImplementation((id: string) => jsonResponse(200, {
      items: [commentRow(id === 't1' ? 'c1' : 'c2', id === 't1' ? 'u8' : 'u9', { taskId: id })],
      total: 1,
    }))
    h_.peopleResolveReply.mockImplementation(() => jsonResponse(403, {}))
    const el = await mountAt('/tasks/t1')
    expect(authorTexts(el)).toEqual(['u8'])
    expect(resolvedIdBatches()).toEqual([['u8']])
    await go('/tasks/t2')
    expect(authorTexts(el)).toEqual(['u9'])
    expect(resolvedIdBatches()).toEqual([['u8']])
  })

  it('a failed lookup leaves the author id and the next task asks again', async () => {
    h_.detailReply.mockImplementation((id: string) => jsonResponse(200, { ...body(), id, canEdit: false }))
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {} }))
    h_.commentsReply.mockImplementation((id: string) => jsonResponse(200, {
      items: [commentRow(id === 't1' ? 'c1' : 'c2', id === 't1' ? 'u8' : 'u9', { taskId: id })],
      total: 1,
    }))
    h_.peopleResolveReply.mockImplementationOnce(() => jsonResponse(500, {}))
    h_.peopleResolveReply.mockImplementation((query: string) => {
      const ids = new URLSearchParams(query).get('ids')?.split(',') ?? []
      const items = ids.filter((id) => id === 'u9').map((id) => ({ id, name: '钱七', detail: '', canUseTasks: true }))
      return jsonResponse(200, { items, truncated: false })
    })
    const el = await mountAt('/tasks/t1')
    expect(authorTexts(el)).toEqual(['u8'])
    expect(resolvedIdBatches()).toEqual([['u8']])
    await go('/tasks/t2')
    expect(authorTexts(el)).toEqual(['钱七'])
    expect(resolvedIdBatches()).toEqual([['u8'], ['u9']])
  })
})

describe('package 1b — the people picker on the detail page', () => {
  const pickerRow = (el: HTMLElement, id: string) => el.querySelector<HTMLElement>(`[data-testid="task-people-picker-row"][data-person-id="${id}"]`)

  async function searchFor(el: HTMLElement, term: string): Promise<void> {
    const input = must(el, 'task-people-picker-search') as HTMLInputElement
    input.value = term
    input.dispatchEvent(new Event('input'))
    await new Promise<void>((resolve) => setTimeout(resolve, 350))
    await flush()
  }

  function tick(el: HTMLElement, id: string): void {
    pickerRow(el, id)!.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()
  }

  function found(items: Array<{ id: string; name: string; canUseTasks: boolean }>): Response {
    return jsonResponse(200, {
      items: items.map((item) => ({ ...item, detail: `${item.id}***@example.test` })),
      hasMore: false,
      requiresQuery: false,
      limit: 20,
    })
  }

  async function confirmOne(el: HTMLElement, kind: 'assignee' | 'follower'): Promise<void> {
    h_.peopleSearchReply.mockImplementationOnce(() => found([{ id: 'u7', name: '赵六', canUseTasks: true }]))
    const button = `tasks-detail-pick-${kind}`
    must(el, button).focus()
    await click(el, button)
    await searchFor(el, '赵')
    const tab = () => document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true }))
    tab()
    expect(document.activeElement).toBe(must(el, 'task-people-picker-check'))
    tick(el, 'u7')
    await flush()
    tab()
    tab()
    expect(document.activeElement).toBe(must(el, 'task-people-picker-confirm'))
    await click(el, 'task-people-picker-confirm')
  }

  beforeEach(() => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({ canEdit: true, canManageMembers: true })))
  })

  it('the user-id forms are folded under their toggles, which unfold them', async () => {
    const el = await mountAt('/tasks/t1')
    for (const [toggle, form] of [
      ['tasks-detail-add-assignee-by-id-toggle', 'tasks-detail-add-assignee-form'],
      ['tasks-detail-add-follower-by-id-toggle', 'tasks-detail-add-follower-form'],
    ] as const) {
      expect(must(el, form).style.display, form).toBe('none')
      expect(must(el, toggle).getAttribute('aria-expanded')).toBe('false')
      await click(el, toggle)
      expect(must(el, form).style.display, form).toBe('')
      expect(must(el, toggle).getAttribute('aria-expanded')).toBe('true')
    }
  })

  it('opens empty with the "type a name" hint; a term is searched once after the pause', async () => {
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-pick-assignee')
    expect(text(el, 'task-people-picker-type-hint')).toBe('输入姓名开始搜索')
    expect(shown(el, 'task-people-picker-empty')).toBeNull()
    expect(h_.peopleSearchReply).not.toHaveBeenCalled()
    h_.peopleSearchReply.mockImplementation(() => found([{ id: 'u7', name: '赵六', canUseTasks: true }]))
    const input = must(el, 'task-people-picker-search') as HTMLInputElement
    input.value = '赵'
    input.dispatchEvent(new Event('input'))
    await searchFor(el, '赵六')
    expect(h_.peopleSearchReply.mock.calls.map(([query]) => new URLSearchParams(query as string).get('q'))).toEqual(['赵六'])
    expect(text(el, 'task-people-picker-name')).toBe('赵六')
    expect(text(el, 'task-people-picker-detail')).toBe('u7***@example.test')
  })

  it('two people picked are added in the order ticked, one write each, then the task is read again once', async () => {
    h_.peopleSearchReply.mockImplementation(() => found([
      { id: 'u7', name: '赵六', canUseTasks: true },
      { id: 'u8', name: '钱七', canUseTasks: true },
    ]))
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-pick-assignee')
    await searchFor(el, '六')
    tick(el, 'u8')
    tick(el, 'u7')
    await flush()
    expect(text(el, 'task-people-picker-count')).toBe('已选人数：2')
    await click(el, 'task-people-picker-confirm')
    await flush()
    await flush()
    expect(requests('POST', '/api/tasks/t1/assignees').map(([, init]) => init?.body)).toEqual(['{"userId":"u8"}', '{"userId":"u7"}'])
    expect(detailReads()).toBe(2)
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(shown(el, 'task-people-picker')).toBeNull()
    expect(shown(el, 'tasks-detail-membership-error')).toBeNull()
    expect(shown(el, 'tasks-detail-batch')).toBeNull()
  })

  it('stops at the first refusal and shows its code next to the assignee form', async () => {
    h_.peopleSearchReply.mockImplementation(() => found([
      { id: 'u7', name: '赵六', canUseTasks: true },
      { id: 'u8', name: '钱七', canUseTasks: true },
      { id: 'u9', name: '孙八', canUseTasks: true },
    ]))
    h_.assigneeReply
      .mockImplementationOnce((id: string) => jsonResponse(200, { id, status: 'open', completionMode: 'all', assignees: [{ userId: 'u1', completedAt: null }, { userId: 'u7', completedAt: null }] }))
      .mockImplementationOnce(() => jsonResponse(422, { error: { code: 'ASSIGNEE_TASK_ACCESS_REQUIRED' } }))
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-pick-assignee')
    await searchFor(el, '赵')
    for (const id of ['u7', 'u8', 'u9']) tick(el, id)
    await flush()
    await click(el, 'task-people-picker-confirm')
    await flush()
    await flush()
    expect(requests('POST', '/api/tasks/t1/assignees').map(([, init]) => init?.body)).toEqual(['{"userId":"u7"}', '{"userId":"u8"}'])
    expect(text(el, 'tasks-detail-membership-error')).toBe('对方还不能使用任务功能，请管理员先为其开通任务权限。')
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(detailReads()).toBe(2)
    expect(document.activeElement).toBe(must(el, 'tasks-detail-pick-assignee'))
    expect(text(el, 'tasks-detail-batch-added')).toBe('已添加：赵六')
    expect(text(el, 'tasks-detail-batch-stopped')).toContain('添加失败：钱七')
    expect(text(el, 'tasks-detail-batch-stopped')).toContain('请管理员先为其开通任务权限')
    expect(text(el, 'tasks-detail-batch-untouched')).toBe('还没尝试：孙八')
    must(el, 'tasks-detail-batch-retry').focus()
    await click(el, 'tasks-detail-batch-retry')
    await flush()
    expect(h_.assigneeReply.mock.calls.map(([, body]) => body)).toEqual([
      '{"userId":"u7"}', '{"userId":"u8"}', '{"userId":"u8"}', '{"userId":"u9"}',
    ])
    expect(shown(el, 'tasks-detail-batch')).toBeNull()
    expect(shown(el, 'tasks-detail-membership-error')).toBeNull()
    expect(document.activeElement).toBe(must(el, 'tasks-detail-pick-assignee'))
  })

  it('counts only new assignees waiting in the batch leave prompt', async () => {
    const first = deferred<Response>()
    h_.assigneeReply.mockReturnValueOnce(first.promise)
    h_.peopleSearchReply.mockImplementation(() => found([
      { id: 'u7', name: '赵六', canUseTasks: true },
      { id: 'u2', name: '李四', canUseTasks: true },
      { id: 'u8', name: '钱七', canUseTasks: true },
      { id: 'u9', name: '孙八', canUseTasks: true },
    ]))
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-pick-assignee')
    await searchFor(el, '赵')
    for (const id of ['u7', 'u2', 'u8', 'u9']) tick(el, id)
    await flush()
    await click(el, 'task-people-picker-confirm')
    const leave = go('/tasks')
    await flush(30)
    expect(text(el, 'tasks-description-leave')).toContain('还有 2 人没添加')
    await click(el, 'tasks-description-continue')
    await leave
    first.resolve(jsonResponse(422, { error: { code: 'LIMIT' } }))
    await flush(30)
    expect(text(el, 'tasks-detail-batch-stopped')).toContain('添加失败：赵六')
    expect(unloadPrevented()).toBe(false)
  })

  it.each([false, true])('omits existing assignees from a stopped batch (also added someone new: %s)', async (addNew) => {
    h_.peopleSearchReply.mockImplementation(() => found([
      { id: 'u2', name: '李四', canUseTasks: true },
      { id: 'u7', name: '赵六', canUseTasks: true },
      { id: 'u8', name: '钱七', canUseTasks: true },
      { id: 'u9', name: '孙八', canUseTasks: true },
    ]))
    const el = await mountAt('/tasks/t1')
    h_.assigneeReply.mockResolvedValueOnce(jsonResponse(200, memberBody({ canEdit: true })))
    if (addNew) {
      const assignees = ['u1', 'u2', 'u7'].map((userId) => ({ userId, completedAt: null }))
      h_.assigneeReply.mockResolvedValueOnce(jsonResponse(200, { id: 't1', status: 'open', completionMode: 'all', assignees }))
      h_.detailReply.mockResolvedValueOnce(jsonResponse(200, detailBody({ assignees })))
    }
    h_.assigneeReply.mockResolvedValueOnce(jsonResponse(422, { error: { code: 'LIMIT' } }))
    await click(el, 'tasks-detail-pick-assignee')
    await searchFor(el, '李')
    tick(el, 'u2')
    if (addNew) tick(el, 'u7')
    tick(el, 'u8')
    tick(el, 'u9')
    await flush()
    await click(el, 'task-people-picker-confirm')
    await flush()
    expect(text(el, 'tasks-detail-batch-stopped')).toContain('添加失败：钱七')
    expect(text(el, 'tasks-detail-batch-untouched')).toBe('还没尝试：孙八')
    if (addNew) expect(text(el, 'tasks-detail-batch-added')).toBe('已添加：赵六')
    else expect(shown(el, 'tasks-detail-batch-added')).toBeNull()
  })

  it.each([0, 200, 503])('marks an uncertain follower as pending verification (%s) and can skip to untouched names', async (status) => {
    h_.peopleSearchReply.mockImplementation(() => found([
      { id: 'u7', name: '林林', canUseTasks: true },
      { id: 'u8', name: '林林', canUseTasks: true },
      { id: 'u9', name: '', canUseTasks: true },
    ]))
    h_.followerReply.mockResolvedValueOnce(jsonResponse(200, { id: 't1', followers: ['u8'] }))
    if (status) h_.followerReply.mockResolvedValueOnce(jsonResponse(status, {}))
    else h_.followerReply.mockRejectedValueOnce(new Error('offline'))
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-pick-follower')
    await searchFor(el, '林')
    for (const id of ['u8', 'u7', 'u9']) tick(el, id)
    await flush()
    await click(el, 'task-people-picker-confirm')
    await flush()
    expect(text(el, 'tasks-detail-batch-added')).toBe('已添加：林林 · u8')
    expect(text(el, 'tasks-detail-batch-stopped')).toContain('待核对：林林 · u7')
    expect(text(el, 'tasks-detail-batch-stopped')).toContain('未收到明确的添加结果')
    expect(text(el, 'tasks-detail-batch-untouched')).toBe('还没尝试：u9')
    expect(shown(el, 'tasks-action-error')).toBeNull()
    expect(h_.followerReply).toHaveBeenCalledTimes(2)
    expect(document.activeElement).toBe(must(el, 'tasks-detail-pick-follower'))
    const held = deferred<Response>()
    h_.followerReply.mockReturnValueOnce(held.promise)
    must(el, 'tasks-detail-batch-skip').focus()
    await click(el, 'tasks-detail-batch-skip')
    expect(shown(el, 'tasks-detail-batch')).toBeNull()
    expect(h_.followerReply.mock.calls.map(([, body]) => body)).toEqual(['{"userId":"u8"}', '{"userId":"u7"}', '{"userId":"u9"}'])
    const back = must(el, 'tasks-detail-back-link')
    back.focus()
    held.resolve(jsonResponse(200, { id: 't1', followers: ['u8', 'u9'] }))
    await flush()
    expect(document.activeElement).toBe(back)
    expect(shown(el, 'tasks-detail-batch')).toBeNull()
  })

  it('confirms reopening once for a selection with an existing and a new assignee', async () => {
    h_.zh = false
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({
      status: 'done', assignees: [{ userId: 'u1', completedAt: '2031-03-15T02:00:00.000Z' }],
    })))
    h_.peopleSearchReply.mockImplementation(() => found([
      { id: 'u1', name: 'Alex', canUseTasks: true }, { id: 'u7', name: 'Sam', canUseTasks: true },
    ]))
    const el = await mountAt('/tasks/t1')
    const yes = 'tasks-detail-membership-confirm-yes'
    for (const answer of ['cancel', 'yes']) {
      await click(el, 'tasks-detail-pick-assignee')
      await searchFor(el, 'a')
      tick(el, 'u1')
      tick(el, 'u7')
      await flush()
      await click(el, 'task-people-picker-confirm')
      expect(document.activeElement).toBe(must(el, yes))
      expect(text(el, 'tasks-detail-membership-prompt')).toContain('Alex, Sam')
      expect(text(el, 'tasks-detail-membership-prompt')).toContain('This will reopen the completed task.')
      expect(h_.assigneeReply).not.toHaveBeenCalled()
      await click(el, `tasks-detail-membership-confirm-${answer}`)
      await flush()
      expect(document.activeElement).toBe(must(el, 'tasks-detail-pick-assignee'))
    }
    expect(h_.assigneeReply.mock.calls.map(([, body]) => body)).toEqual(['{"userId":"u1"}', '{"userId":"u7"}'])
    expect(shown(el, 'tasks-detail-batch')).toBeNull()
  })

  it('assignee mode: someone who cannot use tasks yet is marked and cannot be ticked; follower mode: marked and can be', async () => {
    h_.peopleSearchReply.mockImplementation(() => found([
      { id: 'u7', name: '赵六', canUseTasks: false },
      { id: 'u8', name: '钱七', canUseTasks: true },
    ]))
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-pick-assignee')
    await searchFor(el, '六')
    const blocked = pickerRow(el, 'u7')!
    expect(blocked.textContent).toContain('还不能使用任务')
    expect(blocked.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled).toBe(true)
    expect(blocked.querySelector('label')!.getAttribute('title')).toBe('需管理员为其开通任务权限后才能被指派')
    tick(el, 'u7')
    await flush()
    expect(text(el, 'task-people-picker-count')).toBe('已选人数：0')
    expect((must(el, 'task-people-picker-confirm') as HTMLButtonElement).disabled).toBe(true)
    await click(el, 'task-people-picker-cancel')
    expect(requests('POST', '/api/tasks/t1/assignees')).toEqual([])

    await click(el, 'tasks-detail-pick-follower')
    await searchFor(el, '六')
    const marked = pickerRow(el, 'u7')!
    expect(marked.textContent).toContain('还不能使用任务')
    expect(marked.querySelector<HTMLInputElement>('input[type="checkbox"]')!.disabled).toBe(false)
    tick(el, 'u7')
    await flush()
    await click(el, 'task-people-picker-confirm')
    await flush()
    await flush()
    expect(requests('POST', '/api/tasks/t1/followers').map(([, init]) => init?.body)).toEqual(['{"userId":"u7"}'])
  })

  it('cancel puts focus back on the pick button the picker was opened from', async () => {
    const el = await mountAt('/tasks/t1')
    must(el, 'tasks-detail-pick-assignee').focus()
    await click(el, 'tasks-detail-pick-assignee')
    expect(document.activeElement).toBe(must(el, 'task-people-picker-search'))
    await click(el, 'task-people-picker-cancel')
    expect(shown(el, 'task-people-picker')).toBeNull()
    expect(document.activeElement).toBe(must(el, 'tasks-detail-pick-assignee'))
  })

  it('Escape returns focus to the follower button without writing', async () => {
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-pick-follower')
    must(el, 'task-people-picker-search').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    await flush()
    expect(shown(el, 'task-people-picker')).toBeNull()
    expect(document.activeElement).toBe(must(el, 'tasks-detail-pick-follower'))
    expect(h_.followerReply).not.toHaveBeenCalled()
  })

  for (const button of ['tasks-detail-pick-assignee', 'tasks-detail-pick-follower']) {
    it(`opened by a click that does not focus ${button} (macOS Safari), cancel still puts focus back on it`, async () => {
      const el = await mountAt('/tasks/t1')
      // Focus is on another control; the click itself moves none (a click in jsdom never does).
      const other = button === 'tasks-detail-pick-assignee' ? 'tasks-detail-pick-follower' : 'tasks-detail-pick-assignee'
      must(el, other).focus()
      await click(el, button)
      expect(document.activeElement).toBe(must(el, 'task-people-picker-search'))
      await click(el, 'task-people-picker-cancel')
      expect(shown(el, 'task-people-picker')).toBeNull()
      expect(document.activeElement).toBe(must(el, button))
    })
  }

  it('confirm while the add is out leaves focus alone: the pick button is disabled and has no dialog around it', async () => {
    h_.peopleSearchReply.mockImplementation(() => found([{ id: 'u7', name: '赵六', canUseTasks: true }]))
    const held = deferred<Response>()
    h_.assigneeReply.mockImplementationOnce(() => held.promise)
    const el = await mountAt('/tasks/t1')
    must(el, 'tasks-detail-pick-assignee').focus()
    await click(el, 'tasks-detail-pick-assignee')
    await searchFor(el, '赵')
    tick(el, 'u7')
    await flush()
    const focus = vi.spyOn(must(el, 'tasks-detail-pick-assignee'), 'focus')
    must(el, 'task-people-picker-confirm').focus()
    await click(el, 'task-people-picker-confirm')
    await flush()
    expect(shown(el, 'task-people-picker')).toBeNull()
    expect(requests('POST', '/api/tasks/t1/assignees').map(([, init]) => init?.body)).toEqual(['{"userId":"u7"}'])
    expect(disabled(el, 'tasks-detail-pick-assignee')).toBe(true)
    expect(must(el, 'tasks-detail-pick-assignee').closest('[role="dialog"]')).toBeNull()
    expect(document.activeElement).toBe(document.body)
    expect(focus).not.toHaveBeenCalled()
    focus.mockRestore()
    held.resolve(jsonResponse(200, { id: 't1', status: 'open', completionMode: 'all', assignees: [{ userId: 'u1', completedAt: null }, { userId: 'u7', completedAt: null }] }))
    await flush()
    await flush()
    expect(disabled(el, 'tasks-detail-pick-assignee')).toBe(false)
    expect(document.activeElement).toBe(must(el, 'tasks-detail-pick-assignee'))
  })

  it('follower confirm waits for the refreshed button', async () => {
    const el = await mountAt('/tasks/t1')
    const refresh = deferred<Response>()
    h_.detailReply.mockImplementationOnce(() => refresh.promise)
    await confirmOne(el, 'follower')
    expect(detailReads()).toBe(2)
    must(el, 'tasks-detail-loading')
    expect(document.activeElement).toBe(document.body)
    refresh.resolve(jsonResponse(200, memberBody({ canManageMembers: true }, { followers: ['u5', 'u7'] })))
    await flush()
    expect(disabled(el, 'tasks-detail-pick-follower')).toBe(false)
    expect(document.activeElement).toBe(must(el, 'tasks-detail-pick-follower'))
  })

  for (const [kind, zh, heading] of [
    ['assignee', true, '负责人'],
    ['assignee', false, 'Assignees'],
    ['follower', true, '关注人'],
    ['follower', false, 'Followers'],
  ] as const) {
    it(`focuses the ${heading} heading when the ${kind} button disappears`, async () => {
      h_.zh = zh
      const el = await mountAt('/tasks/t1')
      h_.detailReply.mockImplementationOnce(() => jsonResponse(200, memberBody({ canEdit: true, canManageMembers: false })))
      await confirmOne(el, kind)
      expect(shown(el, `tasks-detail-pick-${kind}`)).toBeNull()
      expect(document.activeElement?.tagName).toBe('H3')
      expect(document.activeElement?.textContent).toBe(heading)
    })
  }

  it('a refused write returns focus to the enabled opener without a refresh', async () => {
    const el = await mountAt('/tasks/t1')
    h_.followerReply.mockImplementationOnce(() => jsonResponse(422, { error: { code: 'INACTIVE_ORG_MEMBER' } }))
    await confirmOne(el, 'follower')
    must(el, 'tasks-detail-follower-error')
    expect(detailReads()).toBe(1)
    expect(disabled(el, 'tasks-detail-pick-follower')).toBe(false)
    expect(document.activeElement).toBe(must(el, 'tasks-detail-pick-follower'))
  })

  it('a failed refresh moves focus to the detail heading', async () => {
    const el = await mountAt('/tasks/t1')
    h_.detailReply.mockImplementationOnce(() => jsonResponse(500, {}))
    await confirmOne(el, 'assignee')
    must(el, 'tasks-detail-error')
    expect(document.activeElement).toBe(el.querySelector('h1'))
  })

  it('keeps focus on the back link chosen during the refresh', async () => {
    const el = await mountAt('/tasks/t1')
    const refresh = deferred<Response>()
    h_.detailReply.mockImplementationOnce(() => refresh.promise)
    await confirmOne(el, 'assignee')
    must(el, 'tasks-detail-loading')
    const back = must(el, 'tasks-detail-back-link')
    back.focus()
    refresh.resolve(jsonResponse(200, memberBody({ canManageMembers: true })))
    await flush()
    must(el, 'tasks-detail-pick-assignee')
    expect(document.activeElement).toBe(back)
  })

  it('does not reclaim focus if the refresh removes the control the user chose', async () => {
    const held = deferred<Response>()
    h_.followerReply.mockImplementationOnce(() => held.promise)
    const el = await mountAt('/tasks/t1')
    await confirmOne(el, 'follower')
    const toggle = must(el, 'tasks-detail-add-follower-by-id-toggle')
    toggle.focus()
    expect(document.activeElement).toBe(toggle)
    held.resolve(jsonResponse(200, { id: 't1', followers: ['u5', 'u7'] }))
    await flush()
    expect(toggle.isConnected).toBe(false)
    must(el, 'tasks-detail-pick-follower')
    expect(document.activeElement).toBe(document.body)
  })

  it('does not restore focus after the window loses focus during a failed write', async () => {
    const held = deferred<Response>()
    h_.assigneeReply.mockImplementationOnce(() => held.promise)
    const el = await mountAt('/tasks/t1')
    await confirmOne(el, 'assignee')
    window.dispatchEvent(new Event('blur'))
    held.resolve(jsonResponse(422, { error: { code: 'INACTIVE_ORG_MEMBER' } }))
    await flush()
    must(el, 'tasks-detail-membership-error')
    expect(document.activeElement).toBe(document.body)
  })

  for (const [visit, path] of [['switching tasks', '/tasks/t2'], ['leaving the page', '/multitable/sheet/view']] as const) {
    it(`ignores a late confirm after ${visit} and returning to the same task`, async () => {
      h_.detailReply.mockImplementation((id: string) => jsonResponse(200, memberBody({ canManageMembers: true }, { id })))
      const held = deferred<Response>()
      h_.followerReply.mockImplementationOnce(() => held.promise)
      const el = await mountAt('/tasks/t1')
      await confirmOne(el, 'follower')
      expect(disabled(el, 'tasks-detail-pick-follower')).toBe(true)
      await go(path)
      await go('/tasks/t1')
      held.resolve(jsonResponse(200, { id: 't1', followers: ['u5', 'u7'] }))
      await flush()
      expect(disabled(el, 'tasks-detail-pick-follower')).toBe(false)
      expect(document.activeElement).toBe(document.body)
    })
  }

  it('the pick buttons follow the member controls: a viewer who cannot manage members has neither', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({ canEdit: true, canManageMembers: false })))
    const el = await mountAt('/tasks/t1')
    expect(shown(el, 'tasks-detail-pick-assignee')).toBeNull()
    expect(shown(el, 'tasks-detail-pick-follower')).toBeNull()
  })
})

// ---------------------------------------------------------------------------------------------
// Package 1b: account switches. The names on the task and the picker's rows belong to the account
// they were read under; a switch drops them, a late answer from before it is not applied, a batch
// of picked people being added ends, and a token refresh for the same person changes nothing.
// ---------------------------------------------------------------------------------------------

describe('package 1b — account switches on the detail page', () => {
  /** A JWT-shaped token the app's own payload reader understands (header and signature are not read). */
  const fakeToken = (payload: Record<string, unknown>) => `h.${btoa(JSON.stringify(payload)).replace(/=+$/, '')}.s`
  const TOKEN_A = fakeToken({ sub: 'u1', exp: 4102444800 })
  const TOKEN_A_REFRESHED = fakeToken({ sub: 'u1', exp: 4102448400 })
  const TOKEN_B = fakeToken({ sub: 'u9', exp: 4102444800 })

  const signIn = (token: string) => localStorage.setItem('auth_token', token)
  /** Another tab signs in: the shared storage changes and this tab is told nothing. */
  const signInSilently = (token: string) => signIn(token)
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

  it('drops reopen all on an account switch even for identical task data', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({}, { status: 'done' })))
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-reopen-all-button')
    must(el, 'tasks-detail-reopen-all-confirm')
    signInHere(TOKEN_B)
    await flush()
    must(el, 'tasks-detail-reopen-all-button')
    expect(shown(el, 'tasks-detail-reopen-all-confirm')).toBeNull()
  })

  const NAMES = { people: {
    u1: { name: '张三', status: 'active' },
    u2: { name: '李四', status: 'inactive' },
  } }

  function assigneeTexts(el: HTMLElement): string[] {
    return shownAll(el, 'tasks-detail-assignee').map((row) => row.querySelector('.tasks-view__detail-assignee-id')?.textContent?.trim() ?? '')
  }

  const pickerRows = (el: HTMLElement) =>
    Array.from(el.querySelectorAll<HTMLElement>('[data-testid="task-people-picker-row"]')).map((row) => row.dataset.personId)

  async function searchFor(el: HTMLElement, term: string): Promise<void> {
    const input = must(el, 'task-people-picker-search') as HTMLInputElement
    input.value = term
    input.dispatchEvent(new Event('input'))
    await new Promise<void>((resolve) => setTimeout(resolve, 350))
    await flush()
  }

  const searched = () => h_.peopleSearchReply.mock.calls.map(([query]) => new URLSearchParams(query as string).get('q'))

  beforeEach(() => {
    localStorage.removeItem('auth_token')
    signIn(TOKEN_A)
    h_.detailReply.mockImplementation((id: string) => jsonResponse(200, memberBody({ canEdit: true, canManageMembers: true }, { id })))
    h_.peopleReply.mockImplementation((id: string) => jsonResponse(200,
      id === 't1' && localStorage.getItem('auth_token') === TOKEN_B ? { people: {} } : NAMES))
    h_.peopleSearchReply.mockImplementation(() => jsonResponse(200, {
      items: [{ id: 'u7', name: '赵六', detail: 'zl***@example.test', canUseTasks: true }],
      hasMore: false,
      requiresQuery: false,
      limit: 20,
    }))
  })

  afterEach(() => {
    localStorage.removeItem('auth_token')
  })

  it('Create from task protects picked assignees and clears them only on replacement', async () => {
    const el = await mountAt('/tasks')
    await click(el, 'tasks-create-pick-assignees')
    await searchFor(el, '赵')
    await click(el, 'task-people-picker-check')
    await click(el, 'task-people-picker-confirm')
    await go('/tasks/t1')
    await click(el, 'tasks-detail-create-from')
    await flush(30)
    expect(text(el, 'tasks-create-assignee')).toContain('赵六')
    await click(el, 'tasks-create-replace')
    expect(shown(el, 'tasks-create-assignee')).toBeNull()
  })

  it.each(['account', 'organization'])('Create from task clears the offer and the filled form on %s switch', async (kind) => {
    const change = () => kind === 'account' ? signInHere(TOKEN_B) : signInElsewhereWithEvent(fakeToken({ sub: 'u1', tenantId: 'other' }))
    const el = await mountAt('/tasks')
    await click(el, 'tasks-create-assign-self')
    await go('/tasks/t1')
    await click(el, 'tasks-detail-create-from')
    await flush(30)
    must(el, 'tasks-create-replace')
    change()
    await flush()
    expect(shown(el, 'tasks-create-replace')).toBeNull()
    signInElsewhereWithEvent(TOKEN_A)
    await flush()
    await go('/tasks/t1')
    await click(el, 'tasks-detail-create-from')
    await flush(30)
    expect((must(el, 'tasks-create-title') as HTMLInputElement).value).toBe('Plan')
    change()
    await flush()
    expect((must(el, 'tasks-create-title') as HTMLInputElement).value).toBe('')
  })

  it('Create from task drops a navigation spanning an account switch and back', async () => {
    const el = await mountAt('/tasks/t1')
    const guard = deferred<boolean>()
    router!.beforeEach(() => guard.promise)
    await click(el, 'tasks-detail-create-from')
    signInElsewhereWithEvent(TOKEN_B)
    await flush()
    signInElsewhereWithEvent(TOKEN_A)
    await flush()
    guard.resolve(true)
    await flush(30)
    expect((must(el, 'tasks-create-title') as HTMLInputElement).value).toBe('')
    expect(shown(el, 'tasks-create-replace')).toBeNull()
  })

  it('Create from task lets the new account start while the previous navigation is pending', async () => {
    const el = await mountAt('/tasks/t1')
    const guard = deferred<boolean>()
    const stop = router!.beforeEach(() => guard.promise)
    await click(el, 'tasks-detail-create-from')
    stop()
    h_.detailReply.mockReturnValueOnce(jsonResponse(200, detailBody({ title: 'New account' })))
    signInElsewhereWithEvent(TOKEN_B)
    await flush()
    await click(el, 'tasks-detail-create-from')
    await flush(30)
    guard.resolve(true)
    await flush(30)
    expect((must(el, 'tasks-create-title') as HTMLInputElement).value).toBe('New account')
  })

  it('clears the copyable conflict draft on account switch', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Private title')
    await typeInto(el, 'description', 'Private notes')
    h_.patchReply.mockReturnValueOnce(jsonResponse(409, { error: { code: 'VERSION_CONFLICT' } }))
    h_.detailReply.mockReturnValueOnce(jsonResponse(503, {}))
    await save(el)
    must(el, 'tasks-detail-draft-title')
    must(el, 'tasks-detail-draft-description')
    signInElsewhereWithEvent(TOKEN_B)
    await flush()
    expect(shown(el, 'tasks-detail-draft-title')).toBeNull()
    expect(shown(el, 'tasks-detail-draft-description')).toBeNull()
    expect(shown(el, 'tasks-detail-retry')).toBeNull()
    expect(control(el, 'title').value).toBe('Plan')
    expect(control(el, 'description').value).toBe('')
    expect(unloadPrevented()).toBe(false)
  })

  it.each(['account', 'organization'])('clears both comment drafts and the prompt on %s switch', async (kind) => {
    commentThread('u1')
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-comment-edit')
    typeComment(el, 'Private edit', 'tasks-detail-comment-edit-input')
    typeComment(el, 'Private post')
    await click(el, 'tasks-detail-comment-edit-cancel')
    must(el, 'tasks-description-leave')
    const leave = go('/tasks/t2')
    await flush(30)
    expect(shownAll(el, 'tasks-description-leave')).toHaveLength(1)
    expect(text(el, 'tasks-description-leave')).toContain('有未保存的评论')
    if (kind === 'account') signInHere(TOKEN_B)
    else signInElsewhereWithEvent(fakeToken({ sub: 'u1', tenantId: 'other' }))
    await leave
    await flush()
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    expect(shown(el, 'tasks-detail-comment-edit-input')).toBeNull()
    expect((must(el, 'tasks-detail-comment-input') as HTMLTextAreaElement).value).toBe('')
    expect(unloadPrevented()).toBe(false)
    await go('/tasks/t2')
    expect(router!.currentRoute.value.path).toBe('/tasks/t2')
  })

  it('phone task editor folds on account switch', async ({ onTestFinished }) => {
    vi.stubGlobal('matchMedia', () => Object.assign(new EventTarget(), { matches: true }))
    onTestFinished(() => { vi.unstubAllGlobals() })
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-editor-toggle')
    await typeInto(el, 'title', 'Private')
    signInHere(TOKEN_B)
    await flush(30)
    expect(must(el, 'tasks-detail-editor').hidden).toBe(true)
    expect(text(el, 'tasks-detail-editor-toggle')).toBe('编辑任务')
    expect(control(el, 'title').value).toBe('Plan')
  })

  it('description leave prompt survives a token refresh and clears on account switch', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'description', 'Private')
    const leave = router!.push('/tasks/t2')
    await flush(30)
    signInHere(TOKEN_A_REFRESHED)
    await flush()
    must(el, 'tasks-description-leave')
    signInElsewhereWithEvent(TOKEN_B)
    await flush()
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    await leave
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    expect(control(el, 'description').value).toBe('')
    expect(unloadPrevented()).toBe(false)
    await go('/tasks/t2')
    expect(control(el, 'description').value).toBe('')
  })

  it('description leave prompt does not block a login redirect or an unload after session loss', async () => {
    const el = await mountAt('/tasks/t1')
    router!.addRoute({ path: '/login', component: MultitableStub })
    await typeInto(el, 'description', 'Private')
    expect(unloadPrevented()).toBe(true)
    localStorage.removeItem('auth_token')
    expect(unloadPrevented()).toBe(false)
    signIn(TOKEN_A)
    const login = router!.push('/login?redirect=/tasks')
    await flush(30)
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    await login
    expect(router!.currentRoute.value.path).toBe('/login')
    expect(unloadPrevented()).toBe(false)
  })

  it('description leave prompt lets a silent account switch navigate without the previous draft', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'description', 'Private')
    signInSilently(TOKEN_B)
    const leave = router!.push('/tasks/t2')
    await flush(30)
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    await leave
    expect(router!.currentRoute.value.path).toBe('/tasks/t2')
    expect(control(el, 'description').value).toBe('')
    expect(unloadPrevented()).toBe(false)
  })

  it('keeps the new reader’s title and role when the previous reader’s detail arrives last', async () => {
    const first = deferred<Response>()
    h_.detailReply.mockImplementationOnce(() => first.promise)
      .mockImplementationOnce(() => jsonResponse(200, memberBody({ canEdit: false, canManageMembers: false }, { title: 'Reader B title' })))
    const el = await mountAt('/tasks/t1')
    signInElsewhereWithEvent(TOKEN_B)
    await flush()
    expect(el.textContent).toContain('Reader B title')
    expect(shown(el, 'tasks-detail-pick-assignee')).toBeNull()
    first.resolve(jsonResponse(200, memberBody({ canEdit: true, canManageMembers: true }, { title: 'Reader A title' })))
    await flush()
    expect(requests('GET', '/api/tasks/t1')).toHaveLength(2)
    expect(el.textContent).toContain('Reader B title')
    expect(el.textContent).not.toContain('Reader A title')
    expect(shown(el, 'tasks-detail-pick-assignee')).toBeNull()
  })

  it('a silent switch first seen by a superseded parent title resets the whole page', async () => {
    const titles = [deferred<Response>(), deferred<Response>()]
    let asked = 0
    const child = { id: 't2', title: 'Part', status: 'open', completionMode: 'any', depth: 1 }
    h_.detailReply.mockImplementation((id: string) => id === 'p1' ? titles[asked++]?.promise ?? jsonResponse(404, {})
      : id === 't2' ? jsonResponse(200, detailBody({ ...child, parentId: 't1', assignees: [], canComplete: true }))
      : jsonResponse(200, memberBody({}, { parentId: 'p1', children: [child], title: localStorage.getItem('auth_token') === TOKEN_B ? 'Reader B title' : 'Reader A title' })))
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-child-toggle')
    expect(h_.completeReply).toHaveBeenCalledTimes(1)
    expect(asked).toBe(2)
    titles[1].resolve(jsonResponse(200, detailBody({ id: 'p1', title: 'Parent of A' })))
    await flush()
    expect(el.textContent).toContain('Parent of A')
    signInSilently(TOKEN_B)
    titles[0].resolve(jsonResponse(200, detailBody({ id: 'p1', title: 'Parent of A' })))
    await flush()
    expect(el.textContent).toContain('Reader B title')
    expect(el.textContent).not.toContain('Reader A title')
    expect(el.textContent).not.toContain('Parent of A')
  })

  it('a silent switch first seen by a late parent title resets the whole page', async () => {
    const title = deferred<Response>()
    h_.detailReply.mockImplementation((id: string) => id === 'p1' ? title.promise
      : jsonResponse(200, memberBody({}, { parentId: 'p1', title: localStorage.getItem('auth_token') === TOKEN_B ? 'Reader B title' : 'Reader A title' })))
    const el = await mountAt('/tasks/t1')
    const comment = must(el, 'tasks-detail-comment-input') as HTMLTextAreaElement
    comment.value = 'Draft of A'
    comment.dispatchEvent(new Event('input'))
    await flush()
    signInSilently(TOKEN_B)
    title.resolve(jsonResponse(200, detailBody({ id: 'p1', title: 'Parent of A' })))
    await flush()
    expect(el.textContent).toContain('Reader B title')
    expect(el.textContent).not.toContain('Reader A title')
    expect((must(el, 'tasks-detail-comment-input') as HTMLTextAreaElement).value).toBe('')
  })

  for (const [how, switchTo] of [
    ['another tab (a storage change)', signInElsewhereWithEvent],
    ['this tab (a session switch)', signInHere],
  ] as Array<[string, (token: string) => void]>) {
    it(`a switch to another account from ${how}: the names held are dropped and the open picker closes`, async () => {
      const el = await mountAt('/tasks/t1')
      expect(assigneeTexts(el)).toEqual(['张三', '李四'])
      await click(el, 'tasks-detail-pick-assignee')
      await searchFor(el, '赵')
      expect(pickerRows(el)).toEqual(['u7'])
      switchTo(TOKEN_B)
      await flush()
      expect(assigneeTexts(el)).toEqual(['u1', 'u2'])
      expect(shownAll(el, 'tasks-detail-person-inactive')).toEqual([])
      expect(shown(el, 'task-people-picker')).toBeNull()
      expect(el.textContent).not.toContain('赵六')
      expect(el.textContent).not.toContain('zl***@example.test')
    })

    it(`a names answer asked before a switch seen from ${how} that lands after it is dropped`, async () => {
      const late = deferred<Response>()
      h_.peopleReply.mockImplementationOnce(() => late.promise)
      const el = await mountAt('/tasks/t1')
      expect(requests('GET', '/api/tasks/t1/people')).toHaveLength(1)
      switchTo(TOKEN_B)
      await flush()
      late.resolve(jsonResponse(200, NAMES))
      await flush()
      expect(assigneeTexts(el)).toEqual(['u1', 'u2'])
      expect(shownAll(el, 'tasks-detail-person-inactive')).toEqual([])
    })
  }

  it('a switch to another org for the same person, seen from another tab, drops the names and closes the picker', async () => {
    signIn(fakeToken({ sub: 'u1', tenantId: 'org_1', exp: 4102444800 }))
    const el = await mountAt('/tasks/t1')
    expect(assigneeTexts(el)).toEqual(['张三', '李四'])
    await click(el, 'tasks-detail-pick-assignee')
    await searchFor(el, '赵')
    expect(pickerRows(el)).toEqual(['u7'])
    h_.peopleReply.mockImplementation(() => jsonResponse(200, { people: {} }))
    signInElsewhereWithEvent(fakeToken({ sub: 'u1', tenantId: 'org_2', exp: 4102444800 }))
    await flush()
    expect(assigneeTexts(el)).toEqual(['u1', 'u2'])
    expect(shownAll(el, 'tasks-detail-person-inactive')).toEqual([])
    expect(shown(el, 'task-people-picker')).toBeNull()
    expect(el.textContent).not.toContain('zl***@example.test')
  })

  it("a switch to another account from another tab drops the comment authors' names and their mark with the rest", async () => {
    h_.commentsReply.mockImplementation(() => jsonResponse(200, { items: [
      { id: 'c1', taskId: 't1', authorId: 'u1', body: 'Hello', deleted: false, createdAt: '2031-03-01T08:00:00.000Z' },
      { id: 'c2', taskId: 't1', authorId: 'u2', body: 'Hi', deleted: false, createdAt: '2031-03-01T08:00:00.000Z' },
    ], total: 2 }))
    const el = await mountAt('/tasks/t1')
    const authors = () => shownAll(el, 'tasks-detail-comment-author').map((node) => node.textContent?.trim())
    expect(authors()).toEqual(['张三', '李四'])
    expect(shownAll(el, 'tasks-detail-comment-author-inactive')).toHaveLength(1)
    signInElsewhereWithEvent(TOKEN_B)
    await flush()
    expect(authors()).toEqual(['u1', 'u2'])
    expect(shownAll(el, 'tasks-detail-comment-author-inactive')).toEqual([])
  })

  function commentThread(...ids: string[]): void {
    const items = ids.map((authorId, i) => ({
      id: `c${i}`, taskId: 't1', authorId, body: 'Hello', deleted: false, createdAt: '2031-03-01T08:00:00.000Z',
    }))
    h_.commentsReply.mockImplementation(() => jsonResponse(200, { items, total: items.length }))
  }
  const authorTexts = (el: HTMLElement) => shownAll(el, 'tasks-detail-comment-author').map((node) => node.textContent?.trim())
  const directoryAuthor = { id: 'u8', name: '钱七', detail: '', canUseTasks: true }
  function serveDirectoryAuthor(): void {
    h_.peopleResolveReply.mockImplementation((query: string) => {
      const ids = new URLSearchParams(query).get('ids')?.split(',') ?? []
      return jsonResponse(200, { items: ids.includes('u8') && localStorage.getItem('auth_token') === TOKEN_A ? [directoryAuthor] : [], truncated: false })
    })
  }

  it('a directory name for an author outside the task drops back to the id when another tab switches the account', async () => {
    commentThread('u8')
    serveDirectoryAuthor()
    const el = await mountAt('/tasks/t1')
    expect(authorTexts(el)).toEqual(['钱七'])
    expect(shown(el, 'tasks-detail-comment-author')?.getAttribute('data-author-id')).toBe('u8')
    signInElsewhereWithEvent(TOKEN_B)
    await flush()
    expect(authorTexts(el)).toEqual(['u8'])
  })

  it('a picker search that notices a silent account switch clears a directory name on a comment', async () => {
    commentThread('u8')
    serveDirectoryAuthor()
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-pick-assignee')
    expect(authorTexts(el)).toEqual(['钱七'])
    signInSilently(TOKEN_B)
    await searchFor(el, '赵')
    expect(h_.peopleSearchReply).not.toHaveBeenCalled()
    expect(shown(el, 'task-people-picker')).toBeNull()
    expect(authorTexts(el)).toEqual(['u8'])
  })

  it('a directory answer that notices a silent account switch clears task names and discards its late author name', async () => {
    commentThread('u1', 'u8')
    const late = deferred<Response>()
    h_.peopleResolveReply.mockImplementation((query: string) => {
      const ids = new URLSearchParams(query).get('ids')?.split(',') ?? []
      return ids.includes('u8') && localStorage.getItem('auth_token') === TOKEN_A ? late.promise : jsonResponse(200, { items: [], truncated: false })
    })
    const el = await mountAt('/tasks/t1')
    expect(authorTexts(el)).toEqual(['张三', 'u8'])
    expect(requests('GET', '/api/tasks/people?ids=u8')).toHaveLength(1)
    signInSilently(TOKEN_B)
    late.resolve(jsonResponse(200, { items: [directoryAuthor], truncated: false }))
    await flush()
    expect(authorTexts(el)).toEqual(['u1', 'u8'])
    expect(assigneeTexts(el)).toEqual(['u1', 'u2'])
  })

  it('after a silent switch with no read out, the next task read shows the new account\'s names', async () => {
    const el = await mountAt('/tasks/t1')
    expect(assigneeTexts(el)).toEqual(['张三', '李四'])
    signInSilently(TOKEN_B)
    await go('/tasks/t2')
    await flush()
    expect(requests('GET', '/api/tasks/t2/people')).toHaveLength(1)
    expect(assigneeTexts(el)).toEqual(['张三', '李四'])
  })

  it('a names answer asked under one account that lands after a silent switch is dropped; the next task read loads the new account\'s names', async () => {
    const late = deferred<Response>()
    h_.peopleReply.mockImplementationOnce(() => late.promise)
    const el = await mountAt('/tasks/t1')
    expect(requests('GET', '/api/tasks/t1/people')).toHaveLength(1)
    signInSilently(TOKEN_B)
    late.resolve(jsonResponse(200, NAMES))
    await flush()
    expect(assigneeTexts(el)).toEqual(['u1', 'u2'])
    expect(shownAll(el, 'tasks-detail-person-inactive')).toEqual([])
    await go('/tasks/t2')
    await flush()
    expect(requests('GET', '/api/tasks/t2/people')).toHaveLength(1)
    expect(assigneeTexts(el)).toEqual(['张三', '李四'])
  })

  it('after a silent switch the picker sends nothing and closes; opened again, it searches under the new account', async () => {
    const el = await mountAt('/tasks/t1')
    signInSilently(TOKEN_B)
    await click(el, 'tasks-detail-pick-assignee')
    await searchFor(el, '赵')
    expect(h_.peopleSearchReply).not.toHaveBeenCalled()
    expect(shown(el, 'task-people-picker')).toBeNull()
    expect(assigneeTexts(el)).toEqual(['u1', 'u2'])
    await click(el, 'tasks-detail-pick-assignee')
    await searchFor(el, '赵')
    expect(searched()).toEqual(['赵'])
    expect(pickerRows(el)).toEqual(['u7'])
  })

  it('negative control: a token refresh for the same person keeps the names and the open picker\'s rows, and the next search is sent', async () => {
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-pick-assignee')
    await searchFor(el, '赵')
    signInElsewhereWithEvent(TOKEN_A_REFRESHED)
    notifyAuthPrincipalChange()
    await flush()
    expect(assigneeTexts(el)).toEqual(['张三', '李四'])
    expect(pickerRows(el)).toEqual(['u7'])
    await searchFor(el, '赵六')
    expect(searched()).toEqual(['赵', '赵六'])
    expect(pickerRows(el)).toEqual(['u7'])
  })

  it('negative control: signed in and not switching, the names show and a search shows its rows', async () => {
    const el = await mountAt('/tasks/t1')
    expect(assigneeTexts(el)).toEqual(['张三', '李四'])
    await click(el, 'tasks-detail-pick-follower')
    await searchFor(el, '赵')
    expect(searched()).toEqual(['赵'])
    expect(text(el, 'task-people-picker-name')).toBe('赵六')
    expect(text(el, 'task-people-picker-detail')).toBe('zl***@example.test')
  })

  // The picker's people are added one write at a time under the account the batch started under. A
  // switch seen before a write or while one is out ends the batch: the rest is not sent and that
  // answer is not applied; a switch away and back does not resume it.
  const PICK = { assignee: 'tasks-detail-pick-assignee', follower: 'tasks-detail-pick-follower' } as const
  const ADD_PATH = { assignee: '/api/tasks/t1/assignees', follower: '/api/tasks/t1/followers' } as const
  const ADD_ERROR = { assignee: 'tasks-detail-membership-error', follower: 'tasks-detail-follower-error' } as const
  type MemberKind = keyof typeof PICK

  function tickPerson(el: HTMLElement, id: string): void {
    el.querySelector<HTMLElement>(`[data-testid="task-people-picker-row"][data-person-id="${id}"]`)!
      .querySelector<HTMLInputElement>('input[type="checkbox"]')!.click()
  }

  /** Opens the picker for `kind` and ticks u7, then u8 (not yet confirmed). */
  async function tickTwo(el: HTMLElement, kind: MemberKind): Promise<void> {
    h_.peopleSearchReply.mockImplementation(() => jsonResponse(200, {
      items: [
        { id: 'u7', name: '赵六', detail: 'zl***@example.test', canUseTasks: true },
        { id: 'u8', name: '钱七', detail: 'qq***@example.test', canUseTasks: true },
      ],
      hasMore: false,
      requiresQuery: false,
      limit: 20,
    }))
    await click(el, PICK[kind])
    await searchFor(el, '六')
    tickPerson(el, 'u7')
    tickPerson(el, 'u8')
    await flush()
    expect(text(el, 'task-people-picker-count')).toBe('已选人数：2')
  }

  /** The first add of `kind` waits for the cell to answer it; later ones use the default reply. */
  function holdFirstAdd(kind: MemberKind): { resolve: (value: Response) => void } {
    const held = deferred<Response>()
    ;(kind === 'assignee' ? h_.assigneeReply : h_.followerReply).mockImplementationOnce(() => held.promise)
    return held
  }

  /** A successful answer to the add of u7. */
  const addedU7 = (kind: MemberKind) => kind === 'assignee'
    ? jsonResponse(200, { id: 't1', status: 'open', completionMode: 'all', assignees: [{ userId: 'u1', completedAt: null }, { userId: 'u2', completedAt: null }, { userId: 'u7', completedAt: null }] })
    : jsonResponse(200, { id: 't1', followers: ['u5', 'u7'] })

  const addBodies = (kind: MemberKind) => requests('POST', ADD_PATH[kind]).map(([, init]) => init?.body)
  const followerTexts = (el: HTMLElement) => shownAll(el, 'tasks-detail-follower').map((row) => row.querySelector('span')?.textContent?.trim() ?? '')

  it.each(['assignee', 'follower'] as const)('pauses a %s batch at the leave prompt and resumes on stay', async (kind) => {
    const first = holdFirstAdd(kind)
    const el = await mountAt('/tasks/t1')
    await tickTwo(el, kind)
    await click(el, 'task-people-picker-confirm')
    expect(unloadPrevented()).toBe(true)
    await click(el, 'tasks-detail-back-link')
    await flush(30)
    expect(text(el, 'tasks-description-leave')).toContain('还有 1 人没添加')
    expect(text(el, 'tasks-description-leave')).toContain('1 人正在添加')
    expect(text(el, 'tasks-description-continue')).toBe('留下')
    expect(text(el, 'tasks-description-discard')).toBe('离开')
    first.resolve(addedU7(kind))
    await flush(30)
    expect(addBodies(kind)).toEqual(['{"userId":"u7"}'])
    expect(text(el, 'tasks-description-leave')).not.toContain('正在添加')
    expect(unloadPrevented()).toBe(true)
    await click(el, 'tasks-description-continue')
    await flush(30)
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    expect(addBodies(kind)).toEqual(['{"userId":"u7"}', '{"userId":"u8"}'])
    expect(unloadPrevented()).toBe(false)
  })

  it.each([
    ['assignee', 'failure'], ['follower', 'failure'], ['assignee', 'success'],
    ['follower', 'account'], ['assignee', 'organization'],
  ] as const)('settles a slow return when the final %s add ends with %s', async (kind, outcome) => {
    const last = deferred<Response>()
    const guard = deferred<boolean>()
    const reply = kind === 'assignee' ? h_.assigneeReply : h_.followerReply
    reply.mockReturnValueOnce(addedU7(kind)).mockReturnValueOnce(last.promise)
    const mounting = mountAt('/tasks/t1')
    router!.beforeEach(to => to.path === '/tasks' ? guard.promise : true)
    const el = await mounting
    await tickTwo(el, kind)
    await click(el, 'task-people-picker-confirm')
    await flush(30)
    expect(addBodies(kind)).toHaveLength(2)
    const leave = go('/tasks')
    await flush(30)
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    if (outcome === 'account') signInHere(TOKEN_B)
    if (outcome === 'organization') signInElsewhereWithEvent(fakeToken({ sub: 'u1', tenantId: 'other' }))
    last.resolve(outcome === 'success' ? addedU7(kind) : jsonResponse(422, { error: { code: 'LIMIT' } }))
    await flush(30)
    guard.resolve(true)
    await leave
    expect(router!.currentRoute.value.path).toBe(outcome === 'success' ? '/tasks' : '/tasks/t1')
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    expect(unloadPrevented()).toBe(false)
    if (outcome === 'failure') {
      expect(text(el, 'tasks-detail-batch-stopped')).toContain('添加失败：钱七')
      const retry = must(el, 'tasks-detail-batch-retry')
      expect(retry.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, bubbles: true, cancelable: true }))).toBe(false)
      await go('/tasks')
      expect(router!.currentRoute.value.path).toBe('/tasks')
    } else expect(shown(el, 'tasks-detail-batch')).toBeNull()
  })

  it('a retry of the one person left is a batch too: leaving asks, and a second failure keeps the page', async () => {
    const last = deferred<Response>()
    h_.assigneeReply.mockReturnValueOnce(addedU7('assignee'))
      .mockReturnValueOnce(jsonResponse(503, {})).mockReturnValueOnce(last.promise)
    const el = await mountAt('/tasks/t1')
    await tickTwo(el, 'assignee')
    await click(el, 'task-people-picker-confirm')
    await flush(30)
    await click(el, 'tasks-detail-batch-retry')
    await flush(30)
    await click(el, 'tasks-detail-back-link')
    await flush(30)
    expect(text(el, 'tasks-description-leave')).toContain('1 人正在添加')
    last.resolve(jsonResponse(503, {}))
    await flush(30)
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    expect(text(el, 'tasks-detail-batch-stopped')).toContain('钱七')
  })

  it('restores both Back presses when a batch fails before the router finishes checking', async () => {
    const last = deferred<Response>()
    const guard = deferred<boolean>()
    h_.assigneeReply.mockReturnValueOnce(addedU7('assignee')).mockReturnValueOnce(last.promise)
    const mounting = mountAt('/tasks/t3')
    router!.beforeEach(() => addBodies('assignee').length ? guard.promise : true)
    const el = await mounting
    await go('/tasks/t2')
    await go('/tasks/t1')
    await tickTwo(el, 'assignee')
    await click(el, 'task-people-picker-confirm')
    await flush(30)
    router!.back()
    router!.back()
    await flush(30)
    expect(router!.options.history.location).toBe('/tasks/t3')
    last.resolve(jsonResponse(422, { error: { code: 'LIMIT' } }))
    await flush(30)
    guard.resolve(true)
    await flush(50)
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    expect(router!.options.history.location).toBe('/tasks/t1')
    expect(text(el, 'tasks-detail-batch-stopped')).toContain('添加失败：钱七')
  })

  it.each([[true, false], [true, true], [false, false]])('ends the leave prompt when the last add answers (ok %s, draft %s)', async (ok, draft) => {
    const last = deferred<Response>()
    h_.assigneeReply.mockImplementationOnce(() => addedU7('assignee')).mockImplementationOnce(() => last.promise)
    const el = await mountAt('/tasks/t1')
    if (draft) typeComment(el, 'also unsaved')
    await tickTwo(el, 'assignee')
    await click(el, 'task-people-picker-confirm')
    await flush(30)
    await click(el, 'tasks-detail-back-link')
    await flush(30)
    expect(text(el, 'tasks-description-leave')).toContain('1 人正在添加')
    last.resolve(ok ? addedU7('assignee') : jsonResponse(500, {}))
    await flush(30)
    // A draft still has its question, and a failure is shown on the page.
    expect(router!.currentRoute.value.path).toBe(ok && !draft ? '/tasks' : '/tasks/t1')
    if (draft) expect(text(el, 'tasks-description-leave')).toContain('有未保存的评论')
    else expect(shown(el, 'tasks-description-leave')).toBeNull()
  })

  it.each(['assignee', 'follower'] as const)('leaves once the last new %s was added, although a member follows in the pick', async (kind) => {
    const first = holdFirstAdd(kind)
    const el = await mountAt('/tasks/t1')
    await tickTwo(el, kind)
    // u8 joins elsewhere before the confirm, so only u7 is new.
    const known = kind === 'assignee' ? 'u2' : 'u5'
    h_.peopleSearchReply.mockImplementation(() => jsonResponse(200, {
      items: [{ id: known, name: '老成员', detail: 'm***@example.test', canUseTasks: true }], hasMore: false, requiresQuery: false, limit: 20,
    }))
    tickPerson(el, 'u8')
    await searchFor(el, '老')
    tickPerson(el, known)
    await flush()
    await click(el, 'task-people-picker-confirm')
    await click(el, 'tasks-detail-back-link')
    await flush(30)
    expect(text(el, 'tasks-description-leave')).toContain('1 人正在添加')
    first.resolve(addedU7(kind))
    await flush(30)
    expect(addBodies(kind)).toEqual(['{"userId":"u7"}', `{"userId":"${known}"}`])
    expect(router!.currentRoute.value.path).toBe('/tasks')
  })

  it('stays when the last add answers during an unfinished input method entry', async () => {
    const last = deferred<Response>()
    h_.assigneeReply.mockImplementationOnce(() => addedU7('assignee')).mockImplementationOnce(() => last.promise)
    const el = await mountAt('/tasks/t1')
    await tickTwo(el, 'assignee')
    await click(el, 'task-people-picker-confirm')
    await flush(30)
    await click(el, 'tasks-detail-back-link')
    await flush(30)
    const input = must(el, 'tasks-detail-comment-input') as HTMLTextAreaElement
    input.focus()
    input.dispatchEvent(new CompositionEvent('compositionstart'))
    input.value = 'ni'
    input.dispatchEvent(new Event('input'))
    last.resolve(addedU7('assignee'))
    await flush(30)
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    expect(shown(el, 'tasks-description-leave')).toBeNull()
  })

  it.each(['before', 'after'] as const)('stops a batch on confirmed leave %s the first response', async (when) => {
    const first = holdFirstAdd('assignee')
    const el = await mountAt('/tasks/t1')
    typeComment(el, 'also unsaved')
    await tickTwo(el, 'assignee')
    await click(el, 'task-people-picker-confirm')
    const leave = go('/tasks/t2')
    await flush(30)
    expect(shownAll(el, 'tasks-description-leave')).toHaveLength(1)
    expect(text(el, 'tasks-description-leave')).toContain('有未保存的评论')
    expect(text(el, 'tasks-description-leave')).toContain('还有 1 人没添加')
    if (when === 'after') {
      first.resolve(addedU7('assignee'))
      await flush(30)
    }
    await click(el, 'tasks-description-discard')
    await leave
    if (when === 'before') first.resolve(addedU7('assignee'))
    await flush(30)
    expect(addBodies('assignee')).toEqual(['{"userId":"u7"}'])
    expect(router!.currentRoute.value.path).toBe('/tasks/t2')
    expect(unloadPrevented()).toBe(false)
    expect(shown(el, 'tasks-detail-batch')).toBeNull()
  })

  it.each(['account', 'org', 'unmount'])('drops a waiting batch and its leave guard on %s', async (change) => {
    const first = holdFirstAdd('follower')
    const el = await mountAt('/tasks/t1')
    await tickTwo(el, 'follower')
    await click(el, 'task-people-picker-confirm')
    const leave = go('/tasks')
    await flush(30)
    must(el, 'tasks-description-leave')
    if (change === 'unmount') {
      app!.unmount()
      app = null
    } else {
      signInHere(change === 'account' ? TOKEN_B : fakeToken({ sub: 'u1', tenantId: 'other' }))
    }
    await leave
    expect(unloadPrevented()).toBe(false)
    first.resolve(addedU7('follower'))
    await flush(30)
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    expect(addBodies('follower')).toEqual(['{"userId":"u7"}'])
  })

  it.each(['task', 'account', 'picker', 'id'] as const)('clears a stopped batch on a new %s', async (change) => {
    const el = await mountAt('/tasks/t1')
    h_.followerReply.mockResolvedValueOnce(jsonResponse(422, { error: { code: 'LIMIT' } }))
    await tickTwo(el, 'follower')
    await click(el, 'task-people-picker-confirm')
    expect(shown(el, 'tasks-detail-batch-added')).toBeNull()
    expect(text(el, 'tasks-detail-batch-stopped')).toContain('添加失败：赵六')
    expect(text(el, 'tasks-detail-batch-stopped')).toContain('人数已达上限')
    expect(text(el, 'tasks-detail-batch-untouched')).toBe('还没尝试：钱七')
    expect(addBodies('follower')).toEqual(['{"userId":"u7"}'])
    if (change === 'task') await go('/tasks/t2')
    else if (change === 'account') signInHere(TOKEN_B)
    else if (change === 'picker') await click(el, PICK.assignee)
    else {
      await click(el, 'tasks-detail-add-assignee-by-id-toggle')
      const input = must(el, 'tasks-detail-add-assignee-input') as HTMLInputElement
      input.value = 'u3'
      input.dispatchEvent(new Event('input'))
      await flush()
      await click(el, 'tasks-detail-add-assignee-submit')
    }
    await flush()
    expect(shown(el, 'tasks-detail-batch')).toBeNull()
    expect(shown(el, ADD_ERROR.follower)).toBeNull()
  })

  it('omits a known follower from the added names without announcing a task status change', async () => {
    h_.detailReply.mockResolvedValueOnce(jsonResponse(200, detailBody({ followers: ['u7'] })))
      .mockResolvedValueOnce(jsonResponse(200, detailBody({ status: 'done' })))
    h_.followerReply.mockResolvedValueOnce(addedU7('follower')).mockResolvedValueOnce(jsonResponse(422, { error: { code: 'LIMIT' } }))
    const el = await mountAt('/tasks/t1')
    await tickTwo(el, 'follower')
    await click(el, 'task-people-picker-confirm')
    await flush()
    expect(text(el, 'tasks-detail-batch-stopped')).toContain('添加失败：钱七')
    expect(shown(el, 'tasks-detail-batch-added')).toBeNull()
    expect(shown(el, 'tasks-detail-membership-notice')).toBeNull()
  })

  it.each(['task', 'account'])('clears an unexpected batch status change on a new %s', async (change) => {
    const el = await mountAt('/tasks/t1')
    h_.detailReply.mockResolvedValueOnce(jsonResponse(200, detailBody({ status: 'done' })))
    await tickTwo(el, 'assignee')
    await click(el, 'task-people-picker-confirm')
    await flush()
    expect(text(el, 'tasks-detail-membership-notice')).toContain('整个任务已标记为完成')
    if (change === 'task') await go('/tasks/t2')
    else signInHere(TOKEN_B)
    await flush()
    must(el, 'tasks-detail')
    expect(shown(el, 'tasks-detail-membership-notice')).toBeNull()
  })

  it('checks reopening on retry and retains the last failed name until success', async () => {
    const el = await mountAt('/tasks/t1')
    h_.assigneeReply.mockResolvedValueOnce(addedU7('assignee'))
      .mockResolvedValueOnce(jsonResponse(422, { error: { code: 'INACTIVE_ORG_MEMBER' } }))
      .mockResolvedValueOnce(jsonResponse(403, {}))
    h_.detailReply.mockResolvedValueOnce(jsonResponse(200, detailBody({ status: 'done' })))
    await tickTwo(el, 'assignee')
    await click(el, 'task-people-picker-confirm')
    await flush()
    expect(shown(el, 'tasks-detail-batch-untouched')).toBeNull()
    expect(text(el, 'tasks-detail-membership-notice')).toContain('整个任务已标记为完成')
    const retry = 'tasks-detail-batch-retry'
    await click(el, retry)
    expect(shown(el, 'tasks-detail-membership-notice')).toBeNull()
    expect(text(el, 'tasks-detail-membership-prompt')).toContain('重新打开')
    expect(addBodies('assignee')).toHaveLength(2)
    await click(el, 'tasks-detail-membership-confirm-cancel')
    expect(document.activeElement).toBe(must(el, retry))
    await click(el, retry)
    await click(el, 'tasks-detail-membership-confirm-yes')
    expect(text(el, 'tasks-detail-batch-stopped')).toContain('添加失败：钱七')
    expect(text(el, 'tasks-detail-batch-stopped')).toContain('您没有权限修改此任务')
    expect(addBodies('assignee')).toEqual(['{"userId":"u7"}', '{"userId":"u8"}', '{"userId":"u8"}'])
    await click(el, retry)
    await click(el, 'tasks-detail-membership-confirm-yes')
    await flush()
    expect(shown(el, 'tasks-detail-batch')).toBeNull()
    expect(shown(el, 'tasks-detail-membership-notice')).toBeNull()
    expect(document.activeElement).toBe(must(el, PICK.assignee))
  })

  it('does not send the remaining names across a silent account switch', async () => {
    const el = await mountAt('/tasks/t1')
    h_.assigneeReply.mockResolvedValueOnce(jsonResponse(403, {}))
    await tickTwo(el, 'assignee')
    await click(el, 'task-people-picker-confirm')
    signInSilently(TOKEN_B)
    await click(el, 'tasks-detail-batch-retry')
    await flush()
    expect(addBodies('assignee')).toEqual(['{"userId":"u7"}'])
    expect(shown(el, 'tasks-detail-batch')).toBeNull()
  })

  it.each(['permission', 'completion', 'unchanged'])('expires self-removal after a batch reread (%s)', async change => {
    const el = await mountAt('/tasks/t1')
    h_.followerReply.mockResolvedValueOnce(jsonResponse(403, {}))
    await tickTwo(el, 'follower')
    await click(el, 'task-people-picker-confirm')
    typeComment(el, 'keep this')
    await click(el, 'tasks-detail-assignee-remove')
    const discard = must(el, 'tasks-description-discard')
    h_.detailReply.mockResolvedValueOnce(jsonResponse(200, memberBody({
      canEdit: true, canManageMembers: change !== 'permission',
    }, {
      assignees: [
        { userId: 'u1', completedAt: null },
        { userId: 'u2', completedAt: change === 'completion' ? '2031-03-15T01:30:00.000Z' : null },
      ],
    })))
    await click(el, 'tasks-detail-batch-retry')
    await flush()
    expect(detailReads()).toBe(2)
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    discard.click()
    await flush()
    expect(requests('DELETE', '/api/tasks/t1/assignees/u1')).toHaveLength(0)
    expect(shown(el, 'tasks-description-leave')).toBeNull()
    expect((must(el, 'tasks-detail-comment-input') as HTMLTextAreaElement).value).toBe('keep this')
    expect(unloadPrevented()).toBe(true)
    if (change === 'permission') expect(shown(el, 'tasks-detail-assignee-remove')).toBeNull()
    if (change === 'completion') {
      await click(el, 'tasks-detail-assignee-remove')
      expect(text(el, 'tasks-detail-membership-prompt')).toContain('完成')
    }
  })

  it('returns focus after a retry click that did not focus the button', async () => {
    const el = await mountAt('/tasks/t1')
    h_.followerReply.mockResolvedValueOnce(jsonResponse(403, {}))
    await tickTwo(el, 'follower')
    await click(el, 'task-people-picker-confirm')
    expect(document.activeElement).toBe(must(el, PICK.follower))
    await click(el, 'tasks-detail-batch-retry')
    await flush()
    expect(addBodies('follower')).toEqual(['{"userId":"u7"}', '{"userId":"u7"}', '{"userId":"u8"}'])
    expect(document.activeElement).toBe(must(el, PICK.follower))
    expect(shown(el, 'tasks-detail-batch')).toBeNull()
  })

  it('drops a pending assignee retry when adding a follower by id', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ status: 'done' })))
    h_.assigneeReply.mockResolvedValueOnce(jsonResponse(403, {}))
    const el = await mountAt('/tasks/t1')
    await tickTwo(el, 'assignee')
    await click(el, 'task-people-picker-confirm')
    await click(el, 'tasks-detail-membership-confirm-yes')
    await click(el, 'tasks-detail-batch-retry')
    must(el, 'tasks-detail-membership-confirm-yes')
    await click(el, 'tasks-detail-add-follower-by-id-toggle')
    const input = must(el, 'tasks-detail-add-follower-input') as HTMLInputElement
    input.value = 'u3'
    input.dispatchEvent(new Event('input'))
    await flush()
    await click(el, 'tasks-detail-add-follower-submit')
    await flush()
    expect(addBodies('follower')).toEqual(['{"userId":"u3"}'])
    expect(shown(el, 'tasks-detail-membership-confirm-yes')).toBeNull()
    expect(shown(el, 'tasks-detail-batch')).toBeNull()
    expect(addBodies('assignee')).toEqual(['{"userId":"u7"}'])
  })

  for (const kind of ['assignee', 'follower'] as const) {
    for (const [how, switchTo] of [
      ['another tab (a storage change)', signInElsewhereWithEvent],
      ['this tab (a session switch)', signInHere],
      ['another tab, silently', signInSilently],
    ] as Array<[string, (token: string) => void]>) {
      it(`${kind} batch: a switch to another account from ${how} while the first add is out sends no second add and applies no answer`, async () => {
        const first = holdFirstAdd(kind)
        const el = await mountAt('/tasks/t1')
        await tickTwo(el, kind)
        await click(el, 'task-people-picker-confirm')
        expect(addBodies(kind)).toEqual(['{"userId":"u7"}'])
        switchTo(TOKEN_B)
        await flush()
        first.resolve(addedU7(kind))
        await flush()
        await flush()
        expect(addBodies(kind)).toEqual(['{"userId":"u7"}'])
        expect(detailReads()).toBe(2)
        expect(followerTexts(el)).toEqual(['u5'])
        expect(shown(el, ADD_ERROR[kind])).toBeNull()
        expect(shown(el, 'tasks-action-error')).toBeNull()
        expect(disabled(el, PICK[kind])).toBe(false)
      })
    }

    it(`${kind} batch: a refusal of the first add that lands after a switch is not shown, and the second add is not sent`, async () => {
      const first = holdFirstAdd(kind)
      const el = await mountAt('/tasks/t1')
      await tickTwo(el, kind)
      await click(el, 'task-people-picker-confirm')
      signInSilently(TOKEN_B)
      first.resolve(jsonResponse(422, { error: { code: 'INACTIVE_ORG_MEMBER' } }))
      await flush()
      await flush()
      expect(addBodies(kind)).toEqual(['{"userId":"u7"}'])
      expect(shown(el, ADD_ERROR[kind])).toBeNull()
      expect(shown(el, 'tasks-action-error')).toBeNull()
      expect(detailReads()).toBe(2)
    })

    for (const [how, switchTo] of [
      ['another tab (storage changes)', signInElsewhereWithEvent],
      ['this tab (session switches)', signInHere],
    ] as Array<[string, (token: string) => void]>) {
      it(`${kind} batch: a switch to another account and back from ${how} while the first add is out does not resume the batch`, async () => {
        const first = holdFirstAdd(kind)
        const el = await mountAt('/tasks/t1')
        await tickTwo(el, kind)
        await click(el, 'task-people-picker-confirm')
        switchTo(TOKEN_B)
        await flush()
        switchTo(TOKEN_A)
        await flush()
        first.resolve(addedU7(kind))
        await flush()
        await flush()
        expect(addBodies(kind)).toEqual(['{"userId":"u7"}'])
        expect(detailReads()).toBe(3)
        expect(followerTexts(el)).toEqual(['u5'])
        expect(disabled(el, PICK[kind])).toBe(false)
      })
    }

    // The picker's own confirm check turns this one away first; the batch's check before its first
    // add stands behind it.
    it(`${kind} batch: after a silent switch with two people ticked, confirming sends nothing`, async () => {
      const el = await mountAt('/tasks/t1')
      await tickTwo(el, kind)
      signInSilently(TOKEN_B)
      await click(el, 'task-people-picker-confirm')
      await flush()
      expect(addBodies(kind)).toEqual([])
      expect(detailReads()).toBe(2)
      expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
    })

    it(`negative control, ${kind} batch: with no switch, both adds are sent in the order ticked and the task is read again once`, async () => {
      const first = holdFirstAdd(kind)
      const el = await mountAt('/tasks/t1')
      await tickTwo(el, kind)
      await click(el, 'task-people-picker-confirm')
      expect(addBodies(kind)).toEqual(['{"userId":"u7"}'])
      first.resolve(addedU7(kind))
      await flush()
      await flush()
      expect(addBodies(kind)).toEqual(['{"userId":"u7"}', '{"userId":"u8"}'])
      expect(detailReads()).toBe(2)
      expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
      expect(shown(el, ADD_ERROR[kind])).toBeNull()
    })

    it(`negative control, ${kind} batch: a token refresh for the same person while the first add is out keeps the batch going`, async () => {
      const first = holdFirstAdd(kind)
      const el = await mountAt('/tasks/t1')
      await tickTwo(el, kind)
      await click(el, 'task-people-picker-confirm')
      signInElsewhereWithEvent(TOKEN_A_REFRESHED)
      notifyAuthPrincipalChange()
      await flush()
      first.resolve(addedU7(kind))
      await flush()
      await flush()
      expect(addBodies(kind)).toEqual(['{"userId":"u7"}', '{"userId":"u8"}'])
      expect(detailReads()).toBe(2)
      expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    })
  }
})

describe('the parent picked by title — nothing is read before the picker opens', () => {
  it('an editable task page sends no parent-candidates request', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({ canEdit: true, canManageMembers: true })))
    const el = await mountAt('/tasks/t1')
    must(el, 'tasks-detail-pick-parent')
    expect(fetchCalls().filter(([path]) => path.includes('/parent-candidates'))).toEqual([])
  })
})

describe('the parent picked by title — account switches', () => {
  /** A JWT-shaped token the app's own payload reader understands (header and signature are not read). */
  const fakeToken = (payload: Record<string, unknown>) => `h.${btoa(JSON.stringify(payload)).replace(/=+$/, '')}.s`
  const TOKEN_A = fakeToken({ sub: 'u1', exp: 4102444800 })
  const TOKEN_B = fakeToken({ sub: 'u9', exp: 4102444800 })

  const signIn = (token: string) => localStorage.setItem('auth_token', token)
  /** Another tab signs in: the shared storage changes and this tab is told nothing. */
  const signInSilently = (token: string) => signIn(token)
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

  /** `GET /api/tasks/:id/parent-candidates` (the decoded id) -> the response, or a promise of it. */
  const candidatesReply = vi.fn()

  const parentRows = (el: HTMLElement) => shownAll(el, 'task-picker-row').map((row) => row.dataset.taskId)

  async function searchParents(el: HTMLElement, value: string): Promise<void> {
    const input = must(el, 'task-picker-search') as HTMLInputElement
    input.value = value
    input.dispatchEvent(new Event('input'))
    await flush()
  }

  beforeEach(() => {
    localStorage.removeItem('auth_token')
    signIn(TOKEN_A)
    h_.detailReply.mockImplementation(() => jsonResponse(200, memberBody({ canEdit: true, canManageMembers: true })))
    candidatesReply.mockReset().mockImplementation(() => jsonResponse(200, { items: [{ id: 'p7', title: 'Launch plan' }] }))
    // The candidates read is answered here; every other request goes to the file's fake backend.
    h_.apiFetch.mockImplementation((path: string, init?: FetchInit) => {
      const match = /^\/api\/tasks\/([^/]+)\/parent-candidates$/.exec(path)
      return match ? candidatesReply(decodeURIComponent(match[1])) : fakeFetch(path, init)
    })
  })

  afterEach(() => {
    localStorage.removeItem('auth_token')
  })

  for (const [how, switchTo] of [
    ['another tab (a storage change)', signInElsewhereWithEvent],
    ['this tab (a session switch)', signInHere],
  ] as Array<[string, (token: string) => void]>) {
    it(`a switch to another account from ${how} closes the picker, drops its rows and folds the task-id form`, async () => {
      const el = await mountAt('/tasks/t1')
      await click(el, 'tasks-detail-set-parent-by-id-toggle')
      expect(must(el, 'tasks-detail-set-parent-form').style.display).toBe('')
      await click(el, 'tasks-detail-pick-parent')
      await searchParents(el, 'Launch')
      expect(parentRows(el)).toEqual(['p7'])
      switchTo(TOKEN_B)
      await flush()
      expect(shown(el, 'task-picker')).toBeNull()
      expect(el.textContent).not.toContain('Launch plan')
      expect(must(el, 'tasks-detail-set-parent-form').style.display).toBe('none')
    })
  }

  it('a candidates answer asked under one account that lands after a silent switch is not shown', async () => {
    const late = deferred<Response>()
    candidatesReply.mockImplementationOnce(() => late.promise)
    const el = await mountAt('/tasks/t1')
    await click(el, 'tasks-detail-pick-parent')
    expect(candidatesReply.mock.calls).toEqual([['t1']])
    await searchParents(el, 'Launch')
    signInSilently(TOKEN_B)
    late.resolve(jsonResponse(200, { items: [{ id: 'p7', title: 'Launch plan' }] }))
    await flush()
    expect(shown(el, 'task-picker')).toBeNull()
    expect(parentRows(el)).toEqual([])
    expect(el.textContent).not.toContain('Launch plan')
    candidatesReply.mockImplementationOnce(() => jsonResponse(200, { items: [{ id: 'p8', title: 'New plan' }] }))
    await click(el, 'tasks-detail-pick-parent')
    await searchParents(el, 'plan')
    expect(parentRows(el)).toEqual(['p8'])
  })
})

// ---------------------------------------------------------------------------------------------
// D2 — shared date and time inputs on the detail editor
// ---------------------------------------------------------------------------------------------

describe('D2 detail editor — shared date and time inputs', () => {
  function editorTask(over: Partial<TaskDetail> = {}): TaskDetail {
    return {
      id: 't1',
      title: 'Plan',
      status: 'open',
      completionMode: 'all',
      createdBy: 'u1',
      dueAt: '2031-03-15T02:00:00.000Z',
      dueDate: '2031-03-15',
      dueTime: '10:00:00',
      timeZone: 'Asia/Shanghai',
      assignees: [],
      canComplete: true,
      canReopen: false,
      parentId: null,
      depth: 0,
      children: [],
      description: '',
      startDate: null,
      startTime: null,
      remindAt: '2031-03-15T01:30:47.123Z',
      version: 3,
      ...over,
    } as TaskDetail
  }

  async function mountEditor(over: Partial<TaskDetail> = {}) {
    const task = editorTask(over)
    const draft = ref(initDraft(task))
    const updates: TaskDraft[] = []
    const submitted: unknown[] = []
    const Host = () => h(TaskDetailEditor, {
      task,
      draft: draft.value,
      phase: 'idle',
      conflictVersion: null,
      fieldErrors: {},
      serverUpdated: false,
      pending: false,
      reminderReloaded: false,
      'onUpdate:draft': (next: TaskDraft) => {
        updates.push(next)
        draft.value = next
      },
      onSubmit: (patch: unknown) => {
        submitted.push(patch)
      },
      onDiscard: () => {
        draft.value = initDraft(task)
      },
    })
    const host = document.createElement('div')
    document.body.appendChild(host)
    const localApp = createApp(Host)
    localApp.mount(host)
    await flush()
    return {
      host,
      updates,
      submitted,
      async close() {
        localApp.unmount()
        host.remove()
      },
    }
  }

  it('clearing a date emits one draft in which that date and its time are both null', async () => {
    const mounted = await mountEditor()
    try {
      await changeTo(mounted.host, 'due-date', '')
      expect(mounted.updates).toHaveLength(1)
      expect(mounted.updates[0]).toMatchObject({ dueDate: null, dueTime: null })
      expect(control(mounted.host, 'due-date').value).toBe('')
      expect(control(mounted.host, 'due-time').value).toBe('')
    } finally {
      await mounted.close()
    }
  })

  it('a later same-turn reminder clear does not put the previous due date back', async () => {
    const mounted = await mountEditor()
    try {
      await changeTo(mounted.host, 'remind-at-input', '')
      expect(mounted.updates.length).toBeGreaterThan(0)
      expect(mounted.updates.every((row) => row.dueDate === '2031-03-15' && row.dueTime === '10:00')).toBe(true)
      expect(mounted.updates[mounted.updates.length - 1]?.remindAt).toBe('')
      expect(control(mounted.host, 'remind-at-time').value).toBe('')
    } finally {
      await mounted.close()
    }
  })

  it('the first date and its zone are the same draft update', async () => {
    const mounted = await mountEditor({
      dueAt: null,
      dueDate: null,
      dueTime: null,
      timeZone: null,
      remindAt: null,
    })
    try {
      await changeTo(mounted.host, 'start-date', '2031-03-10')
      expect(mounted.updates).toHaveLength(1)
      expect(mounted.updates[0]).toMatchObject({
        startDate: '2031-03-10',
        startTime: null,
        timeZone: BROWSER_ZONE,
      })
    } finally {
      await mounted.close()
    }
  })

  it('an invalid date emits nothing and a form submit does not send the previous value', async () => {
    const mounted = await mountEditor()
    try {
      await changeTo(mounted.host, 'due-date', '2027-02-29')
      expect(mounted.updates).toEqual([])
      expect(control(mounted.host, 'due-date').value).toBe('2027-02-29')
      expect(disabled(mounted.host, 'tasks-detail-editor-submit')).toBe(true)
      must(mounted.host, 'tasks-detail-editor-form').dispatchEvent(new Event('submit', { cancelable: true }))
      await flush()
      expect(mounted.submitted).toEqual([])
      expect(control(mounted.host, 'due-date').value).toBe('2027-02-29')
    } finally {
      await mounted.close()
    }
  })

  it('opens quick dates, leaves Tab alone, and Escape restores the last accepted date', async () => {
    const el = await mountAt('/tasks/t1')
    const date = control(el, 'due-date')
    date.click()
    await flush()
    expect(el.querySelector('[data-ms-date-quick="today"]')?.textContent).toBe('今天')
    expect(el.querySelector('[data-ms-date-quick="tomorrow"]')?.textContent).toBe('明天')
    expect(el.querySelector('[data-ms-date-quick="next-monday"]')?.textContent).toBe('下周一')
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true })
    date.dispatchEvent(tab)
    expect(tab.defaultPrevented).toBe(false)
    date.dispatchEvent(new FocusEvent('focusout', { bubbles: true, relatedTarget: control(el, 'title') }))
    await flush()
    expect(el.querySelector('[data-ms-date-popup]')).toBeNull()
    expect(date.value).toBe('2031-03-15')

    await changeTo(el, 'due-date', '2027-02-29')
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    control(el, 'due-date').dispatchEvent(escape)
    await flush()
    expect(escape.defaultPrevented).toBe(true)
    expect(control(el, 'due-date').value).toBe('2031-03-15')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
  })

  it('a compact date keeps the existing time, and a real leap day is accepted', async () => {
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '20310316')
    expect(control(el, 'due-date').value).toBe('2031-03-16')
    expect(control(el, 'due-time').value).toBe('10:00')
    await changeTo(el, 'due-date', '20280229')
    expect(control(el, 'due-date').value).toBe('2028-02-29')
    expect(control(el, 'due-time').value).toBe('10:00')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"dueDate":"2028-02-29","timeZone":"Asia/Shanghai"}'])
  })

  it('the calendar clear removes the due date and its time together', async () => {
    const el = await mountAt('/tasks/t1')
    control(el, 'due-date').click()
    await flush()
    ;(el.querySelector('[data-ms-date-clear]') as HTMLButtonElement).click()
    await flush()
    expect(control(el, 'due-date').value).toBe('')
    expect(control(el, 'due-time').value).toBe('')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"dueDate":null,"dueTime":null}'])
  })

  it('clearing a start date clears its time in the same request', async () => {
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({
      startDate: '2031-03-10',
      startTime: '09:30:00',
    })))
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'start-date', '')
    expect(control(el, 'start-time').value).toBe('')
    await save(el)
    expect(patchBodies().map((body) => JSON.parse(body))).toEqual([{
      expectedVersion: 3,
      startDate: null,
      startTime: null,
      timeZone: 'Asia/Shanghai',
    }])
  })

  it('a non-zero seconds time stays uncommitted and cannot save the previous time', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'due-time', '10:30:15')
    await changeTo(el, 'due-time', '10:30:15')
    expect(control(el, 'due-time').value).toBe('10:30:15')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    must(el, 'tasks-detail-editor-form').dispatchEvent(new Event('submit', { cancelable: true }))
    await flush()
    expect(patchBodies()).toEqual([])
    expect(control(el, 'due-time').value).toBe('10:30:15')
  })

  it('an incomplete date blocks the button and the form, including when the title already differs', async () => {
    const el = await mountAt('/tasks/t1')
    await typeInto(el, 'title', 'Mine')
    await changeTo(el, 'due-date', '2026-12')
    expect(control(el, 'due-date').value).toBe('2026-12')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    must(el, 'tasks-detail-editor-form').dispatchEvent(new Event('submit', { cancelable: true }))
    await flush()
    expect(patchBodies()).toEqual([])
    expect(control(el, 'due-date').value).toBe('2026-12')
    expect(control(el, 'title').value).toBe('Mine')
  })

  it('discard and a record switch drop an invalid date draft', async () => {
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2027-02-29')
    await click(el, 'tasks-detail-editor-discard')
    expect(control(el, 'due-date').value).toBe('2031-03-15')
    expect(shown(el, 'tasks-detail-editor-discard')).toBeNull()
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)

    await changeTo(el, 'due-date', '20270229')
    expect(unloadPrevented()).toBe(true)
    await discardAndGo(el, '/tasks/t2')
    expect(control(el, 'due-date').value).toBe('2031-03-15')
    expect(control(el, 'title').value).toBe('Title-t2')
  })

  it('a pending action disables the date field without dropping the invalid draft; the same-task reload preserves it', async () => {
    const pending = deferred<Response>()
    h_.completeReply.mockImplementationOnce(() => pending.promise)
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2027-02-29')
    await click(el, 'tasks-detail-complete-button')
    expect(control(el, 'due-date').disabled).toBe(true)
    expect(control(el, 'due-date').value).toBe('2027-02-29')
    pending.resolve(jsonResponse(200, { done: true }))
    await flush()
    expect(control(el, 'due-date').value).toBe('2027-02-29')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    expect(control(el, 'due-date').disabled).toBe(false)
  })

  it('changing only the reminder date keeps the saved seconds, and an untouched reminder is not rewritten', async () => {
    const original = '2031-03-15T01:30:47.123Z'
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ remindAt: original })))
    const el = await mountAt('/tasks/t1')
    expectReminder(el, original)
    await typeInto(el, 'title', 'Mine')
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"title":"Mine"}'])

    const previous = new Date(original)
    await changeTo(el, 'remind-at-input', '2032-01-02')
    await save(el)
    const sent = new Date(JSON.parse(patchBodies()[1] ?? '').remindAt as string)
    expect(sent.getFullYear()).toBe(2032)
    expect(sent.getMonth()).toBe(0)
    expect(sent.getDate()).toBe(2)
    expect(sent.getHours()).toBe(previous.getHours())
    expect(sent.getMinutes()).toBe(previous.getMinutes())
    expect(sent.getSeconds()).toBe(previous.getSeconds())
    expect(sent.getMilliseconds()).toBe(previous.getMilliseconds())
  })

  it('uses the local calendar for a reminder date word and keeps the saved seconds', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
      vi.setSystemTime(new Date('2026-12-21T12:00:00'))
      const original = '2031-03-15T01:30:47.123Z'
      h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ remindAt: original })))
      const el = await mountAt('/tasks/t1')
      expectReminder(el, original)
      await changeTo(el, 'remind-at-input', ' ToDay ')
      expect(control(el, 'remind-at-input').value).toBe('2026-12-21')
      expect(control(el, 'remind-at-time').value).toBe(localParts(original).time)
      await save(el)

      expect(patchBodies()).toHaveLength(1)
      const patch = JSON.parse(patchBodies()[0]) as { expectedVersion: number; remindAt: string }
      expect(Object.keys(patch).sort()).toEqual(['expectedVersion', 'remindAt'])
      const sent = new Date(patch.remindAt)
      const previous = new Date(original)
      expect(localParts(sent.toISOString())).toEqual({ date: '2026-12-21', time: localParts(original).time })
      expect(sent.getSeconds()).toBe(previous.getSeconds())
      expect(sent.getMilliseconds()).toBe(previous.getMilliseconds())
    } finally {
      vi.useRealTimers()
    }
  })

  it('clearing the reminder date clears its time and does not submit the previous instant', async () => {
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'remind-at-input', '')
    expect(control(el, 'remind-at-input').value).toBe('')
    expect(control(el, 'remind-at-time').value).toBe('')
    await save(el)
    expect(patchBodies()).toEqual([])
    expect(text(el, 'tasks-detail-editor-remind-at-error')).toBe('提醒时刻格式不正确')
    expect(document.activeElement).toBe(control(el, 'remind-at-input'))
  })

  it('clearing a valid date drops an invalid time the remount does not report', async () => {
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-time', '25:00')
    expect(control(el, 'due-time').value).toBe('25:00')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    await changeTo(el, 'due-date', '')
    expect(control(el, 'due-date').value).toBe('')
    expect(control(el, 'due-time').value).toBe('')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
    await save(el)
    expect(patchBodies()).toEqual(['{"expectedVersion":3,"dueDate":null,"dueTime":null}'])
  })

  it('keeping the saved reminder clears a date without a time and remounts only that reminder', async () => {
    const el = await mountAt('/tasks/t1')
    await changeTo(el, 'due-date', '2031-03-16')
    await changeTo(el, 'start-date', '2027-02-29')
    await changeTo(el, 'remind-at-time', '')
    expect(control(el, 'remind-at-time').value).toBe('')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(true)
    await click(el, 'tasks-detail-editor-keep-reminder')
    expectReminder(el, '2031-03-15T01:30:00.000Z')
    expect(control(el, 'due-date').value).toBe('2031-03-16')
    expect(control(el, 'start-date').value).toBe('2027-02-29')
    const escape = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
    control(el, 'start-date').dispatchEvent(escape)
    await flush()
    expect(control(el, 'start-date').value).toBe('')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
    await save(el)
    expect(JSON.parse(patchBodies()[0] ?? '')).toEqual({
      expectedVersion: 3,
      dueDate: '2031-03-16',
      timeZone: 'Asia/Shanghai',
      remindAt: '2031-03-15T01:30:00.000Z',
    })
  })

  it('does not silently shift a reminder if the local clock skips the requested minute', async () => {
    // The full-stack test pins all three browsers to Los Angeles. Exercise the local runner's
    // actual zone here, including a valid 02:30 when this zone does not observe the transition.
    const local = new Date(2027, 2, 14, 2, 30)
    const skipped = local.getHours() !== 2 || local.getMinutes() !== 30
    const el = await mountAt('/tasks/t1')
    await setReminder(el, '2027-03-14T02:30')
    expect(control(el, 'remind-at-input').value).toBe('2027-03-14')
    expect(control(el, 'remind-at-time').value).toBe('02:30')
    expect(control(el, 'remind-at-time').getAttribute('aria-invalid') === 'true').toBe(skipped)
    await typeInto(el, 'title', 'Mine')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(skipped)
    must(el, 'tasks-detail-editor-form').dispatchEvent(new Event('submit', { cancelable: true }))
    await flush()
    if (skipped) {
      expect(patchBodies()).toEqual([])
      expect(control(el, 'title').value).toBe('Mine')
      expect(control(el, 'remind-at-time').value).toBe('02:30')
    } else {
      expect(patchBodies().map(body => JSON.parse(body))).toEqual([
        { expectedVersion: 3, title: 'Mine', remindAt: local.toISOString() },
      ])
    }
  })

  it('changing the reminder date away and back keeps the original later instant', async () => {
    const repeated = { iso: '2026-11-01T09:30:45.123Z', otherDate: '2026-11-03' }
    h_.detailReply.mockImplementation(() => jsonResponse(200, detailBody({ remindAt: repeated.iso })))
    const el = await mountAt('/tasks/t1')
    const parts = localParts(repeated.iso)
    expectReminder(el, repeated.iso)
    await changeTo(el, 'remind-at-input', repeated.otherDate)
    expect(control(el, 'remind-at-time').value).toBe(parts.time)
    await changeTo(el, 'remind-at-input', parts.date)
    expect(control(el, 'remind-at-time').value).toBe(parts.time)
    await typeInto(el, 'title', 'Mine')
    expect(disabled(el, 'tasks-detail-editor-submit')).toBe(false)
    await save(el)
    expect(JSON.parse(patchBodies()[0] ?? '')).toEqual({ expectedVersion: 3, title: 'Mine' })
  })
})

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App as VueApp } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'

/**
 * M4 FE-7 — the grouping board in both scopes: the list page's groups on `/task-lists/:id`
 * (TaskListView) and the assigned view's personal groups on `/tasks` (TaskPersonalGroups in
 * TasksView), both through TaskGroupBoard.vue; and the board's pure rules
 * (src/tasks/tasksGroupBoard.ts). docs/development/task-m4-frontend-design-20261007.md §2.4, §4.4,
 * §4.6, §6, §10.1.
 *
 * Backend: the group routes are PR-3a S8 plus the two C8 order actions. These
 * cells are coded to that contract (PR-3a verification §S8.10) and mock the transport.
 *
 * Mock face: `apiFetch` plays the backend by path over a small in-memory state that applies a
 * placement the way the contract does — the position counts the target group's visible tasks
 * without the moved one, the group is renumbered densely, the personal default group's row lands on
 * the first write that needs it, a placements read renumbers each group densely — so the REAL
 * tasksApi client builds every request and parses every answer, and request bodies are asserted as
 * serialized. Also mocked: `loadTasksContext`, the badge bus, `useAuth` (the viewer's own id) and
 * `useLocale` (ZH by default). The router is real: `/tasks` and `/tasks/:id` on TasksView, `/task-lists/:id` on
 * TaskListView.
 */

const h_ = vi.hoisted(() => ({
  isZh: true,
  apiFetch: vi.fn(),
  loadTasksContext: vi.fn(),
  notifyTasksChanged: vi.fn(),
  getCurrentUserId: vi.fn(),
  /** `GET /api/tasks?view=…` (the view, then the G2-core `status` or null). */
  tasksReply: vi.fn(),
  /** `POST /api/tasks/:id/complete` (task id). */
  completeReply: vi.fn(),
  /** `GET /api/task-groups?…` (query). */
  userGroupsReply: vi.fn(),
  /** `GET /api/task-groups/items?…` (query). */
  userPlacementsReply: vi.fn(),
  /** `PUT /api/task-groups/items/:taskId` (task id, serialized body). */
  userPlaceReply: vi.fn(),
  /** `POST /api/task-groups` (serialized body). */
  userCreateReply: vi.fn(),
  /** `PATCH /api/task-groups/:groupId` (group id, serialized body). */
  userRenameReply: vi.fn(),
  /** `DELETE /api/task-groups/:groupId` (group id). */
  userDeleteReply: vi.fn(),
  /** `PUT /api/task-groups/order` (serialized body). */
  userOrderReply: vi.fn(),
  /** `GET /api/task-lists/:id` (list id). */
  listReply: vi.fn(),
  /** `PATCH /api/task-lists/:id` (list id, serialized body). */
  listRenameReply: vi.fn(),
  /** `GET /api/task-lists/:id/items?…` (list id, query). */
  itemsReply: vi.fn(),
  /** `POST /api/task-lists/:id/items` (list id, serialized body). */
  addItemReply: vi.fn(),
  /** `DELETE /api/task-lists/:id/items/:taskId` (list id, task id). */
  removeItemReply: vi.fn(),
  /** `GET /api/task-lists/:id/groups?…` (list id, query). */
  listGroupsReply: vi.fn(),
  /** `GET /api/task-lists/:id/group-items?…` (list id, query). */
  listPlacementsReply: vi.fn(),
  /** `PUT /api/task-lists/:id/group-items/:taskId` (list id, task id, serialized body). */
  listPlaceReply: vi.fn(),
  /** `POST /api/task-lists/:id/groups` (list id, serialized body). */
  listCreateReply: vi.fn(),
  /** `PATCH /api/task-lists/:id/groups/:groupId` (list id, group id, serialized body). */
  listGroupRenameReply: vi.fn(),
  /** `DELETE /api/task-lists/:id/groups/:groupId` (list id, group id). */
  listGroupDeleteReply: vi.fn(),
  /** `PUT /api/task-lists/:id/groups/order` (list id, serialized body). */
  listOrderReply: vi.fn(),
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

vi.mock('../src/composables/useAuth', () => ({
  useAuth: () => ({ getCurrentUserId: h_.getCurrentUserId }),
}))

vi.mock('../src/composables/useLocale', () => ({
  useLocale: () => ({
    locale: ref(h_.isZh ? 'zh-CN' : 'en-US'),
    isZh: ref(h_.isZh),
    setLocale: vi.fn(),
  }),
}))

import TasksView from '../src/views/tasks/TasksView.vue'
import TaskListView from '../src/views/tasks/TaskListView.vue'
import { TASK_SEARCH_DEBOUNCE_MS } from '../src/tasks/tasksSearch'
import {
  DEFAULT_GROUP_KEY,
  applyMove,
  buildBoardModel,
  planDrop,
  planJoinOrder,
  planMove,
  planStep,
  planToGroup,
  shownIds,
} from '../src/tasks/tasksGroupBoard'
import type { TaskGroup, TaskListItem, TaskPlacement } from '../src/tasks/tasksApi'
import { applyGroupOrder, planGroupOrderStep } from '../src/tasks/tasksGroupOrder'

// ---------------------------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------------------------

type Row = TaskListItem
type Group = TaskGroup
type Placement = TaskPlacement

function row(id: string, over: Partial<Row> = {}): Row {
  return { id, title: `Title-${id}`, status: 'open', completion_mode: 'all', created_by: 'u1', due_at: null, ...over }
}

function userGroup(id: string | null, name: string, position: number, isDefault = false): Group {
  return { id, scope: 'user', name, position, isDefault }
}

function listGroup(id: string, name: string, position: number, isDefault = false): Group {
  return { id, scope: 'list', name, position, isDefault }
}

function at(groupId: string, taskId: string, position: number): Placement {
  return { groupId, taskId, position }
}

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

function detailBody(id: string): Record<string, unknown> {
  return {
    id,
    title: `Title-${id}`,
    status: 'open',
    completionMode: 'all',
    createdBy: 'u1',
    dueAt: null,
    dueDate: null,
    dueTime: null,
    timeZone: null,
    assignees: [],
    canComplete: true,
    canReopen: false,
    parentId: null,
    depth: 0,
    children: [],
  }
}

/** The id the personal default group's row gets on the first write that needs it. */
const LANDED = 'tg_landed'

// ---------------------------------------------------------------------------------------------
// The fake backend
// ---------------------------------------------------------------------------------------------

/** The assigned view's rows (every view answers with them). */
let assigned: Row[] = []
let userGroups: Group[] = []
let userPlacements: Placement[] = []
let lists: Record<string, Record<string, unknown>> = {}
let listRows: Record<string, Row[]> = {}
let listGroups: Record<string, Group[]> = {}
let listPlacements: Record<string, Placement[]> = {}
let createdSeq = 0

function jsonResponse(status: number, body: unknown): Response {
  return { status, json: async () => body } as unknown as Response
}

function codeResponse(code: string, status = 422): Response {
  return jsonResponse(status, { error: { code } })
}

const NOT_FOUND = (): Response => jsonResponse(404, { error: { code: 'NOT_FOUND' } })

function page(all: unknown[], query: string): Response {
  const offset = Number(new URLSearchParams(query).get('offset'))
  return jsonResponse(200, { items: all.slice(offset, offset + 100), total: all.length })
}

function compareText(a: string, b: string): number {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function byPlacement(a: Placement, b: Placement): number {
  return a.position - b.position || compareText(a.taskId, b.taskId)
}

/** A placements read as the server answers it: only the visible rows' placements, renumbered
 *  densely inside each group, by group id, then position. */
function placementsPage(all: Placement[], visible: Row[], query: string): Response {
  const ids = new Set(visible.map((item) => item.id))
  const byGroup = new Map<string, Placement[]>()
  for (const placement of all) {
    if (!ids.has(placement.taskId)) continue
    byGroup.set(placement.groupId, [...(byGroup.get(placement.groupId) ?? []), placement])
  }
  const out: Placement[] = []
  for (const groupId of [...byGroup.keys()].sort(compareText)) {
    ;[...(byGroup.get(groupId) as Placement[])].sort(byPlacement).forEach((placement, index) => {
      out.push({ groupId, taskId: placement.taskId, position: index })
    })
  }
  return page(out, query)
}

/** `PUT …/:taskId` `{ groupId, position }` as the contract applies it. */
function applyPlace(groups: Group[], placements: Placement[], visible: Row[], taskId: string, rawBody: string | undefined): Response {
  const { groupId, position, expectedGroupId } = JSON.parse(rawBody ?? '{}') as { groupId: string | null; position: number; expectedGroupId?: string | null }
  const target = groupId === null ? groups.find((group) => group.isDefault) : groups.find((group) => group.id === groupId)
  if (!target) return codeResponse('INVALID_GROUP')
  const ids = new Set(visible.map((item) => item.id))
  const targetId = target.id ?? LANDED
  if (expectedGroupId !== undefined) {
    const fallback = groups.find((group) => group.isDefault)?.id
    const now = placements.find((placement) => placement.taskId === taskId)?.groupId ?? fallback
    if (now !== (expectedGroupId ?? fallback)) return codeResponse('TASK_GROUP_CHANGED', 409)
  }
  const others = placements
    .filter((placement) => placement.groupId === targetId && placement.taskId !== taskId && ids.has(placement.taskId))
    .sort(byPlacement)
  if (!Number.isInteger(position) || position < 0 || position > others.length) return codeResponse('INVALID_POSITION')
  target.id = targetId
  others.splice(position, 0, { groupId: targetId, taskId, position })
  const rest = placements.filter((placement) => placement.taskId !== taskId && placement.groupId !== targetId)
  placements.splice(0, placements.length, ...rest, ...others.map((placement, index) => ({ groupId: targetId, taskId: placement.taskId, position: index })))
  return jsonResponse(200, { taskId, groupId: targetId, position })
}

function applyCreate(groups: Group[], scope: 'list' | 'user', rawBody: string | undefined): Response {
  const { name } = JSON.parse(rawBody ?? '{}') as { name: string }
  if (groups.length >= 50) return codeResponse('LIMIT')
  const fallback = groups.find((group) => group.isDefault)
  if (fallback && fallback.id === null) fallback.id = LANDED
  createdSeq += 1
  const group: Group = { id: `tg_new${createdSeq}`, scope, name, position: groups.length, isDefault: false }
  groups.push(group)
  return jsonResponse(200, group)
}

function applyRename(groups: Group[], groupId: string, rawBody: string | undefined): Response {
  const group = groups.find((item) => item.id === groupId)
  if (!group) return NOT_FOUND()
  group.name = (JSON.parse(rawBody ?? '{}') as { name: string }).name
  return jsonResponse(200, group)
}

function applyDelete(groups: Group[], placements: Placement[], groupId: string): Response {
  const index = groups.findIndex((group) => group.id === groupId)
  if (index < 0) return NOT_FOUND()
  if (groups[index].isDefault) return codeResponse('IS_DEFAULT')
  groups.splice(index, 1)
  placements.splice(0, placements.length, ...placements.filter((placement) => placement.groupId !== groupId))
  ;[...groups].sort((a, b) => a.position - b.position || compareText(a.id ?? '', b.id ?? '')).forEach((group, place) => {
    group.position = place
  })
  return jsonResponse(200, { id: groupId, deleted: true, reassignedTo: groups.find((group) => group.isDefault)?.id })
}

function applyOrder(groups: Group[], rawBody: string | undefined): Response {
  const input = JSON.parse(rawBody ?? '{}') as { expectedOrder?: unknown; order?: unknown }
  const sorted = [...groups].sort((a, b) => a.position - b.position || compareText(a.id ?? '', b.id ?? ''))
  const current = sorted.map((group) => group.id)
  if (JSON.stringify(current) !== JSON.stringify(input.expectedOrder)) return codeResponse('GROUP_ORDER_CONFLICT', 409)
  if (!Array.isArray(input.order) || input.order.length !== current.length || input.order.some((id) => !current.includes(id))) {
    return codeResponse('INVALID_GROUP_ORDER')
  }
  const byId = new Map(groups.map((group) => [group.id, group]))
  const items = input.order.map((id, position) => {
    const group = byId.get(id) as Group
    group.position = position
    return group
  })
  return jsonResponse(200, { items, total: items.length })
}

type FetchInit = { method?: string; body?: string; assertSession?: () => void } | undefined

/** Requests the fake backend has no route for. Checked empty after every cell. */
let unexpected: string[] = []

async function fakeFetch(path: string, init?: FetchInit): Promise<Response> {
  const method = init?.method ?? 'GET'
  const [pathname, query = ''] = path.split('?')
  let match: RegExpExecArray | null
  if (method === 'GET' && pathname === '/api/tasks') {
    const params = new URLSearchParams(query)
    return h_.tasksReply(params.get('view'), params.get('status'), params)
  }
  if (method === 'GET' && (match = /^\/api\/tasks\/([^/]+)$/.exec(pathname))) return jsonResponse(200, detailBody(decodeURIComponent(match[1])))
  if (method === 'GET' && /^\/api\/tasks\/[^/]+\/comments$/.test(pathname)) return jsonResponse(200, { items: [], total: 0 })
  // Package 1b: the detail page reads the names on the task; none known here.
  if (method === 'GET' && /^\/api\/tasks\/[^/]+\/people$/.test(pathname)) return jsonResponse(200, { people: {} })
  if (method === 'POST' && (match = /^\/api\/tasks\/([^/]+)\/complete$/.exec(pathname))) return h_.completeReply(decodeURIComponent(match[1]))
  // The lists sidebar on /tasks and the detail page's "my lists".
  if (method === 'GET' && pathname === '/api/task-lists') return page([], query)
  if (method === 'GET' && pathname === '/api/task-groups') return h_.userGroupsReply(query)
  if (method === 'GET' && pathname === '/api/task-groups/items') return h_.userPlacementsReply(query)
  if (method === 'PUT' && (match = /^\/api\/task-groups\/items\/([^/]+)$/.exec(pathname))) {
    return h_.userPlaceReply(decodeURIComponent(match[1]), init?.body)
  }
  if (method === 'POST' && pathname === '/api/task-groups') return h_.userCreateReply(init?.body)
  if (method === 'PUT' && pathname === '/api/task-groups/order') return h_.userOrderReply(init?.body)
  if ((match = /^\/api\/task-groups\/([^/]+)$/.exec(pathname))) {
    const groupId = decodeURIComponent(match[1])
    if (method === 'PATCH') return h_.userRenameReply(groupId, init?.body)
    if (method === 'DELETE') return h_.userDeleteReply(groupId)
  }
  if ((match = /^\/api\/task-lists\/([^/]+)$/.exec(pathname))) {
    const id = decodeURIComponent(match[1])
    if (method === 'GET') return h_.listReply(id)
    if (method === 'PATCH') return h_.listRenameReply(id, init?.body)
  }
  if ((match = /^\/api\/task-lists\/([^/]+)\/items$/.exec(pathname))) {
    const id = decodeURIComponent(match[1])
    if (method === 'GET') return h_.itemsReply(id, query)
    if (method === 'POST') return h_.addItemReply(id, init?.body)
  }
  if (method === 'DELETE' && (match = /^\/api\/task-lists\/([^/]+)\/items\/([^/]+)$/.exec(pathname))) {
    return h_.removeItemReply(decodeURIComponent(match[1]), decodeURIComponent(match[2]))
  }
  if ((match = /^\/api\/task-lists\/([^/]+)\/groups$/.exec(pathname))) {
    const id = decodeURIComponent(match[1])
    if (method === 'GET') return h_.listGroupsReply(id, query)
    if (method === 'POST') return h_.listCreateReply(id, init?.body)
  }
  if (method === 'PUT' && (match = /^\/api\/task-lists\/([^/]+)\/groups\/order$/.exec(pathname))) {
    return h_.listOrderReply(decodeURIComponent(match[1]), init?.body)
  }
  if ((match = /^\/api\/task-lists\/([^/]+)\/groups\/([^/]+)$/.exec(pathname))) {
    const id = decodeURIComponent(match[1])
    const groupId = decodeURIComponent(match[2])
    if (method === 'PATCH') return h_.listGroupRenameReply(id, groupId, init?.body)
    if (method === 'DELETE') return h_.listGroupDeleteReply(id, groupId)
  }
  if (method === 'GET' && (match = /^\/api\/task-lists\/([^/]+)\/group-items$/.exec(pathname))) {
    return h_.listPlacementsReply(decodeURIComponent(match[1]), query)
  }
  if (method === 'PUT' && (match = /^\/api\/task-lists\/([^/]+)\/group-items\/([^/]+)$/.exec(pathname))) {
    return h_.listPlaceReply(decodeURIComponent(match[1]), decodeURIComponent(match[2]), init?.body)
  }
  unexpected.push(`${method} ${path}`)
  return jsonResponse(599, {})
}

function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
  let resolveFn!: (value: T) => void
  const promise = new Promise<T>((res) => {
    resolveFn = res
  })
  return { promise, resolve: resolveFn }
}

// ---------------------------------------------------------------------------------------------
// Request helpers
// ---------------------------------------------------------------------------------------------

// G2-core: the list page always sends its status filter; with nothing remembered it is `open`.
const ASSIGNED = '/api/tasks?view=assigned&status=open'
const USER_GROUPS = '/api/task-groups?limit=100&offset=0'
const USER_PLACEMENTS = '/api/task-groups/items?limit=100&offset=0'

function listPath(id: string, suffix: string): string {
  return `/api/task-lists/${id}${suffix}`
}

function listGroupsRead(id = 'tl_1'): string {
  return listPath(id, '/groups?limit=100&offset=0')
}

function listPlacementsRead(id = 'tl_1'): string {
  return listPath(id, '/group-items?limit=100&offset=0')
}

function listItemsRead(id = 'tl_1'): string {
  return listPath(id, '/items?limit=100&offset=0')
}

function calls(): Array<[string, FetchInit]> {
  return h_.apiFetch.mock.calls as Array<[string, FetchInit]>
}

/** GET requests to exactly `path`. */
function reads(path: string): number {
  return calls().filter(([p, init]) => p === path && (init?.method ?? 'GET') === 'GET').length
}

/** Every write as `METHOD path body`. */
function writes(): string[] {
  return calls()
    .filter(([, init]) => (init?.method ?? 'GET') !== 'GET')
    .map(([p, init]) => `${init?.method} ${p}${init?.body === undefined ? '' : ` ${init.body}`}`)
}

// ---------------------------------------------------------------------------------------------
// Mount and DOM helpers
// ---------------------------------------------------------------------------------------------

let app: VueApp<Element> | null = null
let container: HTMLDivElement | null = null
let router: Router | null = null

async function flush(cycles = 40): Promise<void> {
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
      { path: '/task-lists/:id', component: TaskListView },
    ],
  })
  const RootShell = defineComponent({ name: 'RootShell', render: () => h(RouterView) })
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

function shown(el: ParentNode, testid: string): HTMLElement | null {
  return el.querySelector(`[data-testid="${testid}"]`)
}

function shownAll(el: ParentNode, testid: string): HTMLElement[] {
  return Array.from(el.querySelectorAll(`[data-testid="${testid}"]`))
}

function must(el: ParentNode, testid: string): HTMLElement {
  const found = shown(el, testid)
  expect(found, `expected [data-testid="${testid}"]`).toBeTruthy()
  return found as HTMLElement
}

function text(el: ParentNode, testid: string): string {
  return must(el, testid).textContent?.trim() ?? ''
}

/** The board's root, or `null` while the rows render flat. */
function board(el: HTMLElement): HTMLElement | null {
  return el.querySelector('[data-testid="tasks-list"][data-scope]')
}

function ids(list: Element | null): string[] {
  return list ? Array.from(list.children).map((child) => child.getAttribute('data-task-id') ?? '') : []
}

interface SectionView {
  id: string
  isDefault: boolean
  name: string
  count: string
  ordered: string[]
  tail: string[]
}

function sections(el: HTMLElement): SectionView[] {
  const root = board(el)
  if (!root) return []
  return shownAll(root, 'tasks-group').map((section) => ({
    id: section.getAttribute('data-group-id') ?? '',
    isDefault: section.getAttribute('data-default') === 'true',
    name: shown(section, 'tasks-group-name')?.textContent?.trim() ?? '',
    count: shown(section, 'tasks-group-count')?.textContent?.trim() ?? '',
    ordered: ids(shown(section, 'tasks-group-items')),
    tail: ids(shown(section, 'tasks-group-unsorted')),
  }))
}

/** `[group id, placed rows, tail rows]` per section, in board order. */
function layout(el: HTMLElement): Array<[string, string[], string[]]> {
  return sections(el).map((section) => [section.id, section.ordered, section.tail])
}

function section(el: HTMLElement, groupId: string): HTMLElement {
  const found = shownAll(el, 'tasks-group').find((item) => item.getAttribute('data-group-id') === groupId)
  expect(found, `expected the section of group "${groupId}"`).toBeTruthy()
  return found as HTMLElement
}

/** The row of `taskId` (board or flat). */
function rowOf(el: HTMLElement, taskId: string): HTMLElement {
  const found = Array.from(el.querySelectorAll<HTMLElement>('[data-task-id]')).find((item) => item.getAttribute('data-task-id') === taskId)
  expect(found, `expected the row of "${taskId}"`).toBeTruthy()
  return found as HTMLElement
}

function inRow(el: HTMLElement, taskId: string, testid: string): HTMLElement {
  return must(rowOf(el, taskId), testid)
}

/** Every row's task id in document order, by the rows' test id. */
function rowOrder(el: HTMLElement, testid: string): string[] {
  return shownAll(el, testid).map((item) => item.getAttribute('data-task-id') ?? '')
}

async function clickIn(el: HTMLElement, taskId: string, testid: string): Promise<void> {
  inRow(el, taskId, testid).click()
  await flush()
}

async function click(el: HTMLElement, testid: string): Promise<void> {
  must(el, testid).click()
  await flush()
}

async function pick(el: HTMLElement, taskId: string, value: string): Promise<void> {
  const select = inRow(el, taskId, 'tasks-group-move-to') as HTMLSelectElement
  select.value = value
  select.dispatchEvent(new Event('change'))
  await flush()
}

async function typeInto(input: HTMLElement, value: string): Promise<void> {
  ;(input as HTMLInputElement).value = value
  input.dispatchEvent(new Event('input'))
  await flush()
}

async function submit(form: HTMLElement): Promise<void> {
  form.dispatchEvent(new Event('submit', { cancelable: true }))
  await flush()
}

async function createGroup(el: HTMLElement, name: string): Promise<void> {
  await typeInto(must(el, 'tasks-groups-create-input'), name)
  await submit(must(el, 'tasks-groups-create-form'))
}

function dragEvent(type: string, clientY = 0): MouseEvent {
  return new MouseEvent(type, { bubbles: true, cancelable: true, clientY })
}

/** Drags `taskId` by its handle and drops it on a row (its lower half when `after`; jsdom's boxes
 *  are all zero, so `clientY: 1` is past the middle) or on a group's free space. */
async function drag(el: HTMLElement, taskId: string, target: { row?: string; after?: boolean; group?: string }): Promise<void> {
  const handle = inRow(el, taskId, 'tasks-group-drag-handle')
  handle.dispatchEvent(dragEvent('dragstart'))
  const dropOn = target.row !== undefined ? rowOf(el, target.row) : section(el, target.group as string)
  dropOn.dispatchEvent(dragEvent('dragover'))
  dropOn.dispatchEvent(dragEvent('drop', target.after ? 1 : 0))
  handle.dispatchEvent(dragEvent('dragend'))
  await flush()
}

function disabled(element: HTMLElement): boolean {
  return (element as HTMLButtonElement | HTMLInputElement | HTMLSelectElement).disabled
}

/** Which move controls of the row are usable. */
function moveState(el: HTMLElement, taskId: string): Record<string, boolean | null> {
  const rowElement = rowOf(el, taskId)
  const state = (testid: string): boolean | null => {
    const found = shown(rowElement, testid)
    return found === null ? null : !disabled(found)
  }
  return {
    up: state('tasks-group-move-up'),
    down: state('tasks-group-move-down'),
    join: state('tasks-group-add-to-order'),
    select: state('tasks-group-move-to'),
  }
}

/** Whether each of the board's own controls is usable (the host's row content left out). */
function boardControlsEnabled(el: HTMLElement): boolean[] {
  const root = board(el) as HTMLElement
  return Array.from(root.querySelectorAll<HTMLElement>('[data-testid^="tasks-group"]'))
    .filter((element) => ['BUTTON', 'INPUT', 'SELECT'].includes(element.tagName))
    .map((element) => !disabled(element))
}

function handles(el: HTMLElement): string[] {
  return shownAll(el, 'tasks-group-drag-handle').map((handle) => handle.getAttribute('draggable') ?? '')
}

// ---------------------------------------------------------------------------------------------
// Personal fixtures
// ---------------------------------------------------------------------------------------------

/** A viewer without groups: the synthetic default group (no id), no placements. */
function seedPlain(): void {
  assigned = [row('t1', { title: 'Task One', due_at: '2031-03-15T02:00:00.000Z' }), row('t2', { title: 'Task Two', status: 'done' }), row('t3'), row('t4')]
  userGroups = [userGroup(null, '默认分组', 0, true)]
  userPlacements = []
}

/** The default group (landed) holds t5, t2, t6; Alpha holds t4, t1; Beta is empty; t3 is
 *  unsorted. The server keeps the groups and the placements out of board order. */
function seedGrouped(): void {
  assigned = ['t1', 't2', 't3', 't4', 't5', 't6'].map((id) => row(id))
  userGroups = [userGroup('tg_b', 'Beta', 2), userGroup('tg_def', '默认分组', 0, true), userGroup('tg_a', 'Alpha', 1)]
  userPlacements = [at('tg_a', 't1', 1), at('tg_def', 't2', 1), at('tg_a', 't4', 0), at('tg_def', 't5', 0), at('tg_def', 't6', 2)]
}

const GROUPED_LAYOUT: Array<[string, string[], string[]]> = [
  ['tg_def', ['t5', 't2', 't6'], ['t3']],
  ['tg_a', ['t4', 't1'], []],
  ['tg_b', [], []],
]

beforeEach(() => {
  h_.isZh = true
  unexpected = []
  createdSeq = 0
  seedPlain()
  lists = {
    tl_1: listBody('tl_1', { name: 'Groceries' }),
    tl_2: listBody('tl_2', { name: 'Chores' }),
  }
  listRows = {
    tl_1: [row('t1', { title: 'Task One', due_at: '2031-03-15T02:00:00.000Z' }), row('t2', { title: 'Task Two', status: 'done' }), row('t3', { title: 'Task Three' })],
    tl_2: [row('t7', { title: 'Task Seven' })],
  }
  listGroups = {
    tl_1: [listGroup('tg_l1', '默认分组', 0, true), listGroup('tg_x', 'Doing', 1)],
    tl_2: [listGroup('tg_l2', '默认分组', 0, true)],
  }
  listPlacements = { tl_1: [at('tg_x', 't3', 0)], tl_2: [] }

  h_.apiFetch.mockReset().mockImplementation(fakeFetch)
  h_.loadTasksContext.mockReset().mockResolvedValue({ state: 'ready', orgId: 'org1' })
  h_.notifyTasksChanged.mockReset()
  h_.getCurrentUserId.mockReset().mockResolvedValue('u1')
  h_.tasksReply.mockReset().mockImplementation(() => jsonResponse(200, { items: assigned, total: assigned.length }))
  h_.completeReply.mockReset().mockImplementation(() => jsonResponse(200, { done: true }))
  h_.userGroupsReply.mockReset().mockImplementation((query: string) => page(userGroups, query))
  h_.userPlacementsReply.mockReset().mockImplementation((query: string) => placementsPage(userPlacements, assigned, query))
  h_.userPlaceReply.mockReset().mockImplementation((taskId: string, body: string) => applyPlace(userGroups, userPlacements, assigned, taskId, body))
  h_.userCreateReply.mockReset().mockImplementation((body: string) => applyCreate(userGroups, 'user', body))
  h_.userRenameReply.mockReset().mockImplementation((groupId: string, body: string) => applyRename(userGroups, groupId, body))
  h_.userDeleteReply.mockReset().mockImplementation((groupId: string) => applyDelete(userGroups, userPlacements, groupId))
  h_.userOrderReply.mockReset().mockImplementation((body: string) => applyOrder(userGroups, body))
  h_.listReply.mockReset().mockImplementation((id: string) => (lists[id] ? jsonResponse(200, lists[id]) : NOT_FOUND()))
  h_.listRenameReply.mockReset().mockImplementation((id: string, body: string) => {
    lists[id] = { ...lists[id], name: JSON.parse(body).name }
    return jsonResponse(200, lists[id])
  })
  h_.itemsReply.mockReset().mockImplementation((id: string, query: string) => page(listRows[id] ?? [], query))
  h_.addItemReply.mockReset().mockImplementation((id: string, body: string) => {
    const taskId = JSON.parse(body).taskId as string
    listRows[id] = [...(listRows[id] ?? []), row(taskId)]
    return jsonResponse(200, { listId: id, taskId })
  })
  h_.removeItemReply.mockReset().mockImplementation((id: string, taskId: string) => {
    listRows[id] = (listRows[id] ?? []).filter((item) => item.id !== taskId)
    return jsonResponse(200, { listId: id, taskId })
  })
  h_.listGroupsReply.mockReset().mockImplementation((id: string, query: string) => page(listGroups[id] ?? [], query))
  h_.listPlacementsReply.mockReset().mockImplementation((id: string, query: string) =>
    placementsPage(listPlacements[id] ?? [], listRows[id] ?? [], query),
  )
  h_.listPlaceReply.mockReset().mockImplementation((id: string, taskId: string, body: string) =>
    applyPlace(listGroups[id], listPlacements[id], listRows[id], taskId, body),
  )
  h_.listCreateReply.mockReset().mockImplementation((id: string, body: string) => applyCreate(listGroups[id], 'list', body))
  h_.listGroupRenameReply.mockReset().mockImplementation((id: string, groupId: string, body: string) =>
    applyRename(listGroups[id], groupId, body),
  )
  h_.listGroupDeleteReply.mockReset().mockImplementation((id: string, groupId: string) =>
    applyDelete(listGroups[id], listPlacements[id], groupId),
  )
  h_.listOrderReply.mockReset().mockImplementation((id: string, body: string) => applyOrder(listGroups[id], body))
})

afterEach(() => {
  app?.unmount()
  vi.useRealTimers()
  container?.remove()
  app = null
  container = null
  router = null
  expect(unexpected).toEqual([])
})

// ---------------------------------------------------------------------------------------------
// The board's rules (pure)
// ---------------------------------------------------------------------------------------------

describe('board rules — the order (tasksGroupBoard.ts)', () => {
  it('groups by position, then id in code-unit order: an upper-case id sorts before a lower-case one', () => {
    const model = buildBoardModel(
      [listGroup('tg_a', 'a', 1), listGroup('tg_B', 'B', 1), listGroup('tg_d', 'D', 0, true), listGroup('tg_c', 'c', 0)],
      [],
      [],
    )
    expect(model?.groups.map((group) => group.id)).toEqual(['tg_c', 'tg_d', 'tg_B', 'tg_a'])
  })

  it('placed rows by placement position, then task id in code-unit order; the tail keeps the rows\' own order', () => {
    const items = [row('t9'), row('tb'), row('tB'), row('t1'), row('t0')]
    const model = buildBoardModel([listGroup('tg_d', 'D', 0, true)], [at('tg_d', 'tb', 3), at('tg_d', 'tB', 3), at('tg_d', 't1', 1)], items)
    expect(model?.ordered[DEFAULT_GROUP_KEY]).toEqual(['t1', 'tB', 'tb'])
    expect(model?.tail).toEqual(['t9', 't0'])
    expect(model?.consistent).toBe(true)
  })

  it('every group has a list, the default group under its own key; the others under their ids', () => {
    const model = buildBoardModel([listGroup('tg_d', 'D', 0, true), listGroup('tg_x', 'X', 1)], [at('tg_x', 't1', 0)], [row('t1'), row('t2')])
    expect(model?.ordered).toEqual({ [DEFAULT_GROUP_KEY]: [], tg_x: ['t1'] })
    expect(model?.tail).toEqual(['t2'])
  })

  it('a placement in the default group\'s own id lands in the default group', () => {
    const model = buildBoardModel([listGroup('tg_d', 'D', 0, true)], [at('tg_d', 't2', 0)], [row('t1'), row('t2')])
    expect(model?.ordered[DEFAULT_GROUP_KEY]).toEqual(['t2'])
    expect(model?.consistent).toBe(true)
  })

  it('a placement in a group the board does not have shows in the default group\'s order, merged by position — the board is not consistent', () => {
    const model = buildBoardModel(
      [listGroup('tg_d', 'D', 0, true)],
      [at('tg_d', 't1', 0), at('tg_d', 't3', 1), at('tg_gone', 't2', 0)],
      [row('t1'), row('t2'), row('t3'), row('t4')],
    )
    expect(model?.ordered[DEFAULT_GROUP_KEY]).toEqual(['t1', 't2', 't3'])
    expect(model?.tail).toEqual(['t4'])
    expect(model?.consistent).toBe(false)
  })

  it('a placement of a task that is not a row is not shown — the board is not consistent', () => {
    const model = buildBoardModel([listGroup('tg_d', 'D', 0, true)], [at('tg_d', 't9', 0), at('tg_d', 't1', 1)], [row('t1'), row('t2')])
    expect(model?.ordered[DEFAULT_GROUP_KEY]).toEqual(['t1'])
    expect(model?.tail).toEqual(['t2'])
    expect(model?.consistent).toBe(false)
  })

  it('the personal default group without an id holds the tail; the board is consistent', () => {
    const model = buildBoardModel([userGroup(null, 'D', 0, true)], [], [row('t1'), row('t2')])
    expect(model?.ordered).toEqual({ [DEFAULT_GROUP_KEY]: [] })
    expect(model?.tail).toEqual(['t1', 't2'])
    expect(model?.consistent).toBe(true)
  })

  it.each([
    ['no default group', [listGroup('tg_a', 'A', 0)]],
    ['two default groups', [listGroup('tg_a', 'A', 0, true), listGroup('tg_b', 'B', 1, true)]],
    ['two groups with one id', [listGroup('tg_d', 'D', 0, true), listGroup('tg_a', 'A', 1), listGroup('tg_a', 'A2', 2)]],
    ['a group with an empty id', [listGroup('tg_d', 'D', 0, true), listGroup('', 'A', 1)]],
    ['a group other than the default without an id', [listGroup('tg_d', 'D', 0, true), userGroup(null, 'A', 1)]],
  ] as const)('groups that cannot hold a board: %s', (_label, groups) => {
    expect(buildBoardModel([...groups], [], [row('t1')])).toBeNull()
  })
})

describe('board rules — moves (tasksGroupBoard.ts)', () => {
  // Default: A, B, C placed, T unsorted. Group X: X placed.
  const items = ['A', 'B', 'C', 'T', 'X'].map((id) => row(id))
  const groups = [listGroup('tg_d', 'D', 0, true), listGroup('tg_x', 'X', 1)]
  const placements = [at('tg_d', 'A', 0), at('tg_d', 'B', 1), at('tg_d', 'C', 2), at('tg_x', 'X', 0)]
  const model = () => buildBoardModel(groups, placements, items)!

  it('up and down step inside the group; the default group is null', () => {
    expect(planStep(model(), 'B', -1)).toEqual({ taskId: 'B', key: DEFAULT_GROUP_KEY, groupId: null, position: 0 })
    expect(planStep(model(), 'B', 1)).toEqual({ taskId: 'B', key: DEFAULT_GROUP_KEY, groupId: null, position: 2 })
    expect(planStep(model(), 'A', 1)).toEqual({ taskId: 'A', key: DEFAULT_GROUP_KEY, groupId: null, position: 1 })
  })

  it('no step past either end, and none for a tail row', () => {
    expect(planStep(model(), 'A', -1)).toBeNull()
    expect(planStep(model(), 'C', 1)).toBeNull()
    expect(planStep(model(), 'X', 1)).toBeNull()
    expect(planStep(model(), 'T', -1)).toBeNull()
    expect(planStep(model(), 'T', 1)).toBeNull()
  })

  it('a tail row joins the default group\'s order at its end; a placed row does not join', () => {
    expect(planJoinOrder(model(), 'T')).toEqual({ taskId: 'T', key: DEFAULT_GROUP_KEY, groupId: null, position: 3 })
    expect(planJoinOrder(model(), 'A')).toBeNull()
    // A row placed in another group: its position in that group is inside the default group's range.
    expect(planJoinOrder(model(), 'X')).toBeNull()
  })

  it('to another group: the end of its order, under its id; to the default group: null', () => {
    expect(planToGroup(model(), 'A', 'tg_x')).toEqual({ taskId: 'A', key: 'tg_x', groupId: 'tg_x', position: 1 })
    expect(planToGroup(model(), 'X', DEFAULT_GROUP_KEY)).toEqual({ taskId: 'X', key: DEFAULT_GROUP_KEY, groupId: null, position: 3 })
    expect(planToGroup(model(), 'T', 'tg_x')).toEqual({ taskId: 'T', key: 'tg_x', groupId: 'tg_x', position: 1 })
  })

  it('to the task\'s own group, or to a group the board does not have: no move', () => {
    expect(planToGroup(model(), 'A', DEFAULT_GROUP_KEY)).toBeNull()
    expect(planToGroup(model(), 'T', DEFAULT_GROUP_KEY)).toBeNull()
    expect(planToGroup(model(), 'X', 'tg_x')).toBeNull()
    expect(planToGroup(model(), 'A', 'tg_nope')).toBeNull()
  })

  it('a drop before a row counts that row\'s index without the moved task; after it, one more', () => {
    expect(planDrop(model(), 'A', DEFAULT_GROUP_KEY, 'C', false)).toEqual({ taskId: 'A', key: DEFAULT_GROUP_KEY, groupId: null, position: 1 })
    expect(planDrop(model(), 'A', DEFAULT_GROUP_KEY, 'C', true)).toEqual({ taskId: 'A', key: DEFAULT_GROUP_KEY, groupId: null, position: 2 })
    expect(planDrop(model(), 'C', DEFAULT_GROUP_KEY, 'A', false)).toEqual({ taskId: 'C', key: DEFAULT_GROUP_KEY, groupId: null, position: 0 })
    expect(planDrop(model(), 'X', DEFAULT_GROUP_KEY, 'B', true)).toEqual({ taskId: 'X', key: DEFAULT_GROUP_KEY, groupId: null, position: 2 })
  })

  it('a drop on the task\'s own place, or on the task itself: no move', () => {
    expect(planDrop(model(), 'B', DEFAULT_GROUP_KEY, 'C', false)).toBeNull()
    expect(planDrop(model(), 'B', DEFAULT_GROUP_KEY, 'A', true)).toBeNull()
    expect(planDrop(model(), 'B', DEFAULT_GROUP_KEY, 'B', false)).toBeNull()
  })

  it('a drop on a group\'s free space or on the unsorted tail goes to the end of that group\'s order', () => {
    expect(planDrop(model(), 'A', 'tg_x', null, false)).toEqual({ taskId: 'A', key: 'tg_x', groupId: 'tg_x', position: 1 })
    expect(planDrop(model(), 'X', DEFAULT_GROUP_KEY, 'T', false)).toEqual({ taskId: 'X', key: DEFAULT_GROUP_KEY, groupId: null, position: 3 })
    expect(planDrop(model(), 'A', DEFAULT_GROUP_KEY, 'T', false)).toEqual({ taskId: 'A', key: DEFAULT_GROUP_KEY, groupId: null, position: 2 })
  })

  it('positions outside the visible set without the task are refused', () => {
    expect(planMove(model(), 'A', DEFAULT_GROUP_KEY, 3)).toBeNull()
    expect(planMove(model(), 'A', DEFAULT_GROUP_KEY, -1)).toBeNull()
    expect(planMove(model(), 'A', DEFAULT_GROUP_KEY, 0.5)).toBeNull()
    expect(planMove(model(), 'A', DEFAULT_GROUP_KEY, 2)).toEqual({ taskId: 'A', key: DEFAULT_GROUP_KEY, groupId: null, position: 2 })
    expect(planMove(model(), 'T', 'tg_x', 2)).toBeNull()
    expect(planMove(model(), 'nope', 'tg_x', 0)).toBeNull()
  })

  it('applying a move takes the task out of its place (the tail included) and puts it at the position', () => {
    const joined = applyMove(model(), planJoinOrder(model(), 'T')!)
    expect(joined.ordered[DEFAULT_GROUP_KEY]).toEqual(['A', 'B', 'C', 'T'])
    expect(joined.tail).toEqual([])
    const crossed = applyMove(model(), planToGroup(model(), 'A', 'tg_x')!)
    expect(crossed.ordered).toEqual({ [DEFAULT_GROUP_KEY]: ['B', 'C'], tg_x: ['X', 'A'] })
    const front = applyMove(model(), planMove(model(), 'X', DEFAULT_GROUP_KEY, 0)!)
    expect(front.ordered[DEFAULT_GROUP_KEY]).toEqual(['X', 'A', 'B', 'C'])
    expect(front.ordered.tg_x).toEqual([])
  })
})

// G2-core (design task-g2-core-design-20261011.md §4.1): the host filtered the rows by status, so a
// placement whose task is not a row is a hidden entry: kept in the index space, never shown.
describe('board rules — rows filtered by status (tasksGroupBoard.ts, G2-core)', () => {
  // Default: A, h (hidden), B placed, T unsorted. Group X: h2 (hidden), X placed.
  const items = ['A', 'B', 'T', 'X'].map((id) => row(id))
  const groups = [listGroup('tg_d', 'D', 0, true), listGroup('tg_x', 'X', 1)]
  const placements = [at('tg_d', 'A', 0), at('tg_d', 'h', 1), at('tg_d', 'B', 2), at('tg_x', 'h2', 0), at('tg_x', 'X', 1)]
  const model = () => buildBoardModel(groups, placements, items, { rowsFiltered: true })!

  it('g2core|rules|a placement of a task that is not a row stays in its group\'s order as a hidden entry; the board is consistent', () => {
    expect(model().ordered).toEqual({ [DEFAULT_GROUP_KEY]: ['A', 'h', 'B'], tg_x: ['h2', 'X'] })
    expect(model().hidden).toEqual(['h', 'h2'])
    expect(model().tail).toEqual(['T'])
    expect(model().consistent).toBe(true)
    expect(shownIds(model(), DEFAULT_GROUP_KEY)).toEqual(['A', 'B'])
    expect(shownIds(model(), 'tg_x')).toEqual(['X'])
  })

  it('g2core|rules|without the filter the same reads keep the [fe-35] rule: not shown, not consistent, nothing hidden', () => {
    const plain = buildBoardModel(groups, placements, items)!
    expect(plain.ordered).toEqual({ [DEFAULT_GROUP_KEY]: ['A', 'B'], tg_x: ['X'] })
    expect(plain.hidden).toEqual([])
    expect(plain.consistent).toBe(false)
  })

  it('g2core|rules|a hidden entry in a group the board does not have still makes the board inconsistent', () => {
    const odd = buildBoardModel(groups, [...placements, at('tg_gone', 'h3', 0)], items, { rowsFiltered: true })!
    expect(odd.consistent).toBe(false)
  })

  it('g2core|rules|a step passes over hidden entries to the next shown row, and its position counts them', () => {
    expect(planStep(model(), 'B', -1)).toEqual({ taskId: 'B', key: DEFAULT_GROUP_KEY, groupId: null, position: 0 })
    expect(planStep(model(), 'A', 1)).toEqual({ taskId: 'A', key: DEFAULT_GROUP_KEY, groupId: null, position: 2 })
    // Only hidden entries above X: no step up; none below B.
    expect(planStep(model(), 'X', -1)).toBeNull()
    expect(planStep(model(), 'B', 1)).toBeNull()
  })

  it('g2core|rules|joins, group moves and drops count the hidden entries (the server\'s index space)', () => {
    expect(planJoinOrder(model(), 'T')).toEqual({ taskId: 'T', key: DEFAULT_GROUP_KEY, groupId: null, position: 3 })
    expect(planToGroup(model(), 'A', 'tg_x')).toEqual({ taskId: 'A', key: 'tg_x', groupId: 'tg_x', position: 2 })
    expect(planDrop(model(), 'A', DEFAULT_GROUP_KEY, 'B', true)).toEqual({ taskId: 'A', key: DEFAULT_GROUP_KEY, groupId: null, position: 2 })
    expect(planDrop(model(), 'X', DEFAULT_GROUP_KEY, 'B', false)).toEqual({ taskId: 'X', key: DEFAULT_GROUP_KEY, groupId: null, position: 2 })
  })

  it('g2core|rules|applying a move keeps the hidden entries hidden', () => {
    const moved = applyMove(model(), planStep(model(), 'B', -1)!)
    expect(moved.ordered[DEFAULT_GROUP_KEY]).toEqual(['B', 'A', 'h'])
    expect(moved.hidden).toEqual(['h', 'h2'])
    expect(shownIds(moved, DEFAULT_GROUP_KEY)).toEqual(['B', 'A'])
  })
})

// ---------------------------------------------------------------------------------------------
// /tasks — the assigned view
// ---------------------------------------------------------------------------------------------

const VIEW_STATE_IDS = [
  'tasks-detail',
  'tasks-detail-not-found',
  'tasks-detail-forbidden',
  'tasks-detail-error',
  'tasks-detail-loading',
  'tasks-view-org-missing',
  'tasks-view-unavailable',
  'tasks-view-forbidden',
  'tasks-view-error',
  'tasks-list-empty',
  'tasks-list-error',
  'tasks-list-loading',
]

describe('/tasks — the assigned view\'s states (design §2.4)', () => {
  it('while the task list loads: no board and no group read', async () => {
    const pending = deferred<Response>()
    h_.tasksReply.mockImplementation(() => pending.promise)
    const el = await mountAt('/tasks')
    must(el, 'tasks-list-loading')
    expect(reads(USER_GROUPS) + reads(USER_PLACEMENTS)).toBe(0)
    pending.resolve(jsonResponse(200, { items: [], total: 0 }))
    await flush()
  })

  it.each([
    ['empty', () => jsonResponse(200, { items: [], total: 0 }), 'tasks-list-empty'],
    ['a failure', () => jsonResponse(500, {}), 'tasks-list-error'],
  ] as const)('a task list that is %s: the list\'s own state, no board, no group read', async (_label, reply, stateId) => {
    h_.tasksReply.mockImplementation(reply)
    const el = await mountAt('/tasks')
    must(el, stateId)
    expect(shown(el, 'tasks-list')).toBeNull()
    expect(reads(USER_GROUPS) + reads(USER_PLACEMENTS)).toBe(0)
  })

  it.each(['assigned', 'following'] as const)('%s: a list read that stopped short of its total says how many tasks it shows of how many; a complete read says nothing', async (view) => {
    const items = [...assigned]
    h_.tasksReply.mockImplementation(() => jsonResponse(200, { items, total: items.length + 150 }))
    const el = await mountAt('/tasks')
    if (view !== 'assigned') await click(el, `tasks-view-switch-${view}`)
    expect(must(el, 'tasks-list-truncated').textContent).toBe(`共 ${items.length + 150} 条任务，已加载 ${items.length} 条；可加载更多或按标题搜索`)
    h_.tasksReply.mockImplementation(() => jsonResponse(200, { items, total: items.length }))
    await click(el, view === 'assigned' ? 'tasks-view-switch-following' : 'tasks-view-switch-assigned')
    expect(shown(el, 'tasks-list-truncated')).toBeNull()
  })

  it('the board\'s refresh re-reads the list in place: the sentence follows the new total', async () => {
    const items = [...assigned]
    h_.tasksReply.mockImplementation(() => jsonResponse(200, { items, total: items.length + 150 }))
    const el = await mountAt('/tasks')
    expect(must(el, 'tasks-list-truncated').textContent).toContain(`共 ${items.length + 150} 条任务`)
    h_.tasksReply.mockImplementation(() => jsonResponse(200, { items, total: items.length + 40 }))
    await click(el, 'tasks-groups-refresh')
    expect(must(el, 'tasks-list-truncated').textContent).toContain(`共 ${items.length + 40} 条任务`)
    h_.tasksReply.mockImplementation(() => jsonResponse(200, { items, total: items.length }))
    await click(el, 'tasks-groups-refresh')
    expect(shown(el, 'tasks-list-truncated')).toBeNull()
  })

  it('another view: the plain list, and no group read for it', async () => {
    const el = await mountAt('/tasks')
    expect(reads(USER_GROUPS)).toBe(1)
    await click(el, 'tasks-view-switch-following')
    const list = must(el, 'tasks-list')
    expect(list.tagName).toBe('UL')
    expect(board(el)).toBeNull()
    expect(shownAll(el, 'tasks-list-item').map((item) => item.querySelector('a')?.textContent)).toEqual(['Task One', 'Task Two', 'Title-t3', 'Title-t4'])
    expect(reads(USER_GROUPS)).toBe(1)
    expect(reads(USER_PLACEMENTS)).toBe(1)
  })

  it('both group reads in flight: the plain list in the list\'s order, no notice, no board; both read once, together', async () => {
    const groups = deferred<Response>()
    const placements = deferred<Response>()
    h_.userGroupsReply.mockImplementation(() => groups.promise)
    h_.userPlacementsReply.mockImplementation(() => placements.promise)
    const el = await mountAt('/tasks')
    expect(reads(USER_GROUPS)).toBe(1)
    expect(reads(USER_PLACEMENTS)).toBe(1)
    expect(must(el, 'tasks-list').tagName).toBe('UL')
    expect(board(el)).toBeNull()
    expect(rowOrder(el, 'tasks-list-item')).toEqual(['t1', 't2', 't3', 't4'])
    expect(shown(el, 'tasks-groups-unavailable')).toBeNull()
    groups.resolve(page(userGroups, 'offset=0'))
    await flush()
    expect(board(el)).toBeNull()
    placements.resolve(page([], 'offset=0'))
    await flush()
    expect(board(el)).not.toBeNull()
  })

  it.each([
    ['the groups read fails', () => h_.userGroupsReply.mockImplementation(() => jsonResponse(500, {}))],
    ['the groups read is a 404', () => h_.userGroupsReply.mockImplementation(NOT_FOUND)],
    ['the groups read is a 403', () => h_.userGroupsReply.mockImplementation(() => jsonResponse(403, { error: 'Insufficient permissions' }))],
    ['the groups read reports no org', () => h_.userGroupsReply.mockImplementation(() => jsonResponse(200, { items: [], degraded: true, reason: 'org_missing' }))],
    ['the groups read is malformed', () => h_.userGroupsReply.mockImplementation(() => jsonResponse(200, { items: [userGroup(null, 'D', 0, false)], total: 1 }))],
    ['the placements read fails', () => h_.userPlacementsReply.mockImplementation(() => jsonResponse(500, {}))],
    ['the placements read is malformed', () => h_.userPlacementsReply.mockImplementation(() => jsonResponse(200, { items: [{ groupId: 1 }], total: 1 }))],
    ['the groups cannot hold a board', () => {
      userGroups = [userGroup('tg_a', 'A', 0, true), userGroup('tg_b', 'B', 1, true)]
    }],
  ] as const)('%s: the plain list with the "groups unavailable" notice; the rows stay', async (_label, arrange) => {
    arrange()
    const el = await mountAt('/tasks')
    expect(text(el, 'tasks-groups-unavailable')).toBe('分组不可用')
    expect(must(el, 'tasks-groups-unavailable').getAttribute('role')).toBe('status')
    expect(must(el, 'tasks-list').tagName).toBe('UL')
    expect(rowOrder(el, 'tasks-list-item')).toEqual(['t1', 't2', 't3', 't4'])
    expect(board(el)).toBeNull()
    expect(shown(el, 'tasks-view-org-missing')).toBeNull()
  })

  it('both in: the board carries the tasks-list id, and no other list-state id is inside it or anywhere', async () => {
    const el = await mountAt('/tasks')
    const root = board(el) as HTMLElement
    expect(root).not.toBeNull()
    expect(root.getAttribute('data-scope')).toBe('user')
    expect(shownAll(el, 'tasks-list')).toEqual([root])
    for (const id of VIEW_STATE_IDS) expect(shown(el, id), id).toBeNull()
  })

  it.each(['stay', 'search', 'removed row', 'unfocused'] as const)('hands the failed read refresh to the enabled board button only if focus stayed (%s)', async (move) => {
    h_.userGroupsReply.mockResolvedValueOnce(jsonResponse(500, {}))
    const el = await mountAt('/tasks')
    const retry = must(el, 'tasks-groups-refresh')
    const groups = deferred<Response>()
    const rows = deferred<Response>()
    h_.userGroupsReply.mockReturnValueOnce(groups.promise)
    h_.tasksReply.mockReturnValueOnce(rows.promise)
    if (move !== 'unfocused') retry.focus()
    retry.click()
    await flush()
    expect(disabled(retry)).toBe(true)
    // jsdom keeps focus on a disabled button until it is blurred.
    retry.blur()
    if (move === 'search') must(el, 'tasks-search-input').focus()
    if (move === 'removed row') {
      inRow(el, 't3', 'tasks-list-item-link').focus()
      assigned = assigned.filter((item) => item.id !== 't3')
      rows.resolve(page(assigned, ''))
      await flush()
      expect(document.activeElement).toBe(document.body)
    }
    groups.resolve(page(userGroups, ''))
    await flush()
    expect(retry.isConnected).toBe(false)
    const refresh = must(board(el)!, 'tasks-groups-refresh')
    if (move !== 'removed row') {
      expect(disabled(refresh)).toBe(true)
      rows.resolve(page(assigned, ''))
      await flush()
    }
    expect(disabled(refresh)).toBe(false)
    expect(document.activeElement).toBe(move === 'stay' ? refresh : move === 'search' ? must(el, 'tasks-search-input') : document.body)
    if (move === 'stay') {
      const enter = (repeat: boolean) => new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })
      expect(refresh.dispatchEvent(enter(true))).toBe(false)
      expect(refresh.dispatchEvent(enter(false))).toBe(true)
    }
  })

  it.each(['stay', 'left during load'] as const)('hands board refresh to the flat button after a failed group read (%s)', async (move) => {
    const el = await mountAt('/tasks')
    const refresh = must(board(el)!, 'tasks-groups-refresh')
    const rows = deferred<Response>()
    h_.tasksReply.mockReturnValueOnce(rows.promise)
    h_.userGroupsReply.mockResolvedValueOnce(jsonResponse(500, {}))
    refresh.focus()
    refresh.click()
    await nextTick()
    expect(disabled(refresh)).toBe(true)
    refresh.blur()
    await flush()
    expect(board(el)).toBeNull()
    const retry = must(el, 'tasks-groups-refresh')
    expect(disabled(retry)).toBe(true)
    expect(retry.textContent).toBe('刷新')
    if (move === 'left during load') {
      const search = must(el, 'tasks-search-input')
      search.focus()
      search.blur()
    }
    rows.resolve(page(assigned, ''))
    await flush()
    expect(disabled(retry)).toBe(false)
    expect(document.activeElement).toBe(move === 'stay' ? retry : document.body)
    const enter = (repeat: boolean) => new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })
    expect(retry.dispatchEvent(enter(true))).toBe(false)
    expect(retry.dispatchEvent(enter(false))).toBe(true)
  })

  it('no groups and no placements: every row in the default group\'s unsorted tail, in the list\'s order', async () => {
    const el = await mountAt('/tasks')
    expect(layout(el)).toEqual([['', [], ['t1', 't2', 't3', 't4']]])
    const hrefs = (): Array<string | null> => shownAll(el, 'tasks-list-item-link').map((link) => link.getAttribute('href'))
    const onBoard = hrefs()
    expect(onBoard).toEqual(['/tasks/t1', '/tasks/t2', '/tasks/t3', '/tasks/t4'])
    await click(el, 'tasks-view-switch-following')
    expect(board(el)).toBeNull()
    expect(hrefs()).toEqual(onBoard)
  })

  it('each board row\'s content is the plain list\'s row markup, element for element', async () => {
    const el = await mountAt('/tasks')
    const fromBoard = shownAll(el, 'tasks-list-item').map((item) =>
      Array.from(item.children)
        .filter((child) => !child.matches('.tasks-group-board__handle, .tasks-group-board__moves'))
        .map((child) => child.outerHTML),
    )
    await click(el, 'tasks-view-switch-following')
    const fromPlain = shownAll(el, 'tasks-list-item').map((item) => Array.from(item.children).map((child) => child.outerHTML))
    expect(fromBoard).toEqual(fromPlain)
    expect(fromBoard[0].length).toBe(4)
  })

  it('a group read answered after the view changed is dropped', async () => {
    const groups = deferred<Response>()
    h_.userGroupsReply.mockImplementation(() => groups.promise)
    const el = await mountAt('/tasks')
    await click(el, 'tasks-view-switch-following')
    groups.resolve(page(userGroups, 'offset=0'))
    await flush()
    expect(board(el)).toBeNull()
    expect(shown(el, 'tasks-groups-unavailable')).toBeNull()
    expect(must(el, 'tasks-list').tagName).toBe('UL')
  })
})

describe('/tasks — the board\'s order and default group', () => {
  it('groups by position then id, placed rows by position, the unsorted tail last in the default group', async () => {
    seedGrouped()
    const el = await mountAt('/tasks')
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    expect(sections(el).map((item) => [item.name, item.count, item.isDefault])).toEqual([
      ['默认分组', '4 项', true],
      ['Alpha', '2 项', false],
      ['Beta', '0 项', false],
    ])
    expect(text(section(el, 'tg_def'), 'tasks-group-unsorted-heading')).toBe('未排序')
    expect(text(section(el, 'tg_b'), 'tasks-group-empty')).toBe('此分组暂无任务')
    expect(shown(section(el, 'tg_a'), 'tasks-group-empty')).toBeNull()
    expect(shown(section(el, 'tg_a'), 'tasks-group-unsorted')).toBeNull()
    expect(rowOrder(el, 'tasks-list-item')).toEqual(['t5', 't2', 't6', 't3', 't4', 't1'])
  })

  it('ties in the server\'s positions are broken by task id in code-unit order', async () => {
    assigned = ['ta', 'tB', 't1'].map((id) => row(id))
    userGroups = [userGroup('tg_def', '默认分组', 0, true)]
    h_.userPlacementsReply.mockImplementation((query: string) => page([at('tg_def', 'ta', 3), at('tg_def', 'tB', 3)], query))
    const el = await mountAt('/tasks')
    expect(layout(el)).toEqual([['tg_def', ['tB', 'ta'], ['t1']]])
  })

  it('the default group without an id: no delete, rename disabled with the hint; the other groups have both', async () => {
    const el = await mountAt('/tasks')
    const fallback = section(el, '')
    expect(fallback.getAttribute('data-default')).toBe('true')
    const rename = must(fallback, 'tasks-group-rename') as HTMLButtonElement
    expect(rename.disabled).toBe(true)
    expect(text(fallback, 'tasks-group-rename-hint')).toBe('首次排序或新建分组后可改名')
    expect(rename.getAttribute('aria-describedby')).toBe(must(fallback, 'tasks-group-rename-hint').id)
    expect(shown(fallback, 'tasks-group-delete')).toBeNull()
    rename.disabled = false
    rename.click()
    await flush()
    expect(shown(el, 'tasks-group-rename-form')).toBeNull()
  })

  it('a landed default group can be renamed and still has no delete', async () => {
    seedGrouped()
    const el = await mountAt('/tasks')
    const fallback = section(el, 'tg_def')
    expect(disabled(must(fallback, 'tasks-group-rename'))).toBe(false)
    expect(shown(fallback, 'tasks-group-rename-hint')).toBeNull()
    expect(shown(fallback, 'tasks-group-delete')).toBeNull()
    must(section(el, 'tg_a'), 'tasks-group-delete')
  })

  it('a placement in a group the board does not have: shown in the default group\'s order, moves off with a notice', async () => {
    seedGrouped()
    userPlacements = [...userPlacements, at('tg_gone', 't3', 0)]
    const el = await mountAt('/tasks')
    // t3 and t5 share position 0: the task id breaks the tie.
    expect(layout(el)[0]).toEqual(['tg_def', ['t3', 't5', 't2', 't6'], []])
    expect(text(el, 'tasks-groups-reorder-off')).toBe('部分任务未显示，排序已停用')
    expect(moveState(el, 't2')).toEqual({ up: false, down: false, join: null, select: false })
    expect(handles(el).every((value) => value === 'false')).toBe(true)
    // Group writes stay usable.
    expect(disabled(must(el, 'tasks-groups-create-input'))).toBe(false)
    // A move control forced back on still sends nothing while the board is not consistent.
    const up = inRow(el, 't2', 'tasks-group-move-up') as HTMLButtonElement
    up.disabled = false
    up.click()
    await flush()
    await pick(el, 't2', 'tg_b')
    expect(writes()).toEqual([])
  })

  it('the notice stays away while a write is out, and comes back after it', async () => {
    seedGrouped()
    userPlacements = [...userPlacements, at('tg_gone', 't3', 0)]
    const answer = deferred<Response>()
    h_.userCreateReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/tasks')
    must(el, 'tasks-groups-reorder-off')
    await createGroup(el, 'Sprint')
    expect(shown(el, 'tasks-groups-reorder-off')).toBeNull()
    answer.resolve(applyCreate(userGroups, 'user', '{"name":"Sprint"}'))
    await flush()
    must(el, 'tasks-groups-reorder-off')
  })

  it('a placement of a task that is not a row (the task list stops at its page): not shown, moves off with a notice', async () => {
    seedGrouped()
    h_.tasksReply.mockImplementation(() => jsonResponse(200, { items: assigned.filter((item) => item.id !== 't1'), total: 6 }))
    const el = await mountAt('/tasks')
    expect(layout(el)[1]).toEqual(['tg_a', ['t4'], []])
    must(el, 'tasks-groups-reorder-off')
    expect(moveState(el, 't4')).toEqual({ up: false, down: false, join: null, select: false })
  })

  it('a placements read cut short: moves off with a notice', async () => {
    seedGrouped()
    h_.userPlacementsReply.mockImplementation((query: string) => {
      const offset = Number(new URLSearchParams(query).get('offset'))
      return jsonResponse(200, { items: offset === 0 ? [at('tg_def', 't5', 0)] : [], total: 9 })
    })
    const el = await mountAt('/tasks')
    must(el, 'tasks-groups-reorder-off')
    expect(moveState(el, 't5').select).toBe(false)
  })

  it('a groups read cut short: moves off with a notice', async () => {
    seedGrouped()
    h_.userGroupsReply.mockImplementation(() => jsonResponse(200, { items: userGroups, total: 4 }))
    const el = await mountAt('/tasks')
    must(el, 'tasks-groups-reorder-off')
    expect(moveState(el, 't2').up).toBe(false)
  })

  it('a consistent board: no notice, moves on', async () => {
    seedGrouped()
    const el = await mountAt('/tasks')
    expect(shown(el, 'tasks-groups-reorder-off')).toBeNull()
    expect(handles(el).every((value) => value === 'true')).toBe(true)
  })
})

describe('/tasks — keyboard moves (design §6.3)', () => {
  beforeEach(() => {
    seedGrouped()
  })

  it('the first placed row has no up, the last no down; the tail rows have "join the order" and no step', async () => {
    const el = await mountAt('/tasks')
    expect(moveState(el, 't5')).toEqual({ up: false, down: true, join: null, select: true })
    expect(moveState(el, 't2')).toEqual({ up: true, down: true, join: null, select: true })
    expect(moveState(el, 't6')).toEqual({ up: true, down: false, join: null, select: true })
    expect(moveState(el, 't3')).toEqual({ up: null, down: null, join: true, select: true })
    expect(moveState(el, 't4')).toEqual({ up: false, down: true, join: null, select: true })
    expect(moveState(el, 't1')).toEqual({ up: true, down: false, join: null, select: true })
    expect(text(rowOf(el, 't3'), 'tasks-group-add-to-order')).toBe('加入排序')
  })

  it('the controls name their task', async () => {
    const el = await mountAt('/tasks')
    expect(inRow(el, 't2', 'tasks-group-move-up').getAttribute('aria-label')).toBe('将「Title-t2」上移一位')
    expect(inRow(el, 't2', 'tasks-group-move-down').getAttribute('aria-label')).toBe('将「Title-t2」下移一位')
    expect(inRow(el, 't2', 'tasks-group-move-to').getAttribute('aria-label')).toBe('将「Title-t2」移到分组')
    expect(inRow(el, 't3', 'tasks-group-add-to-order').getAttribute('aria-label')).toBe('将「Title-t3」加入排序')
    expect(inRow(el, 't2', 'tasks-group-drag-handle').getAttribute('aria-label')).toBe('拖动以排序')
  })

  it('up: one PUT naming the default group null and the index one less; the board shows the server\'s order after', async () => {
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-move-up')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t2 {"groupId":null,"position":0,"expectedGroupId":null}'])
    expect(layout(el)[0]).toEqual(['tg_def', ['t2', 't5', 't6'], ['t3']])
  })

  it('down inside a custom group names that group', async () => {
    const el = await mountAt('/tasks')
    await clickIn(el, 't4', 'tasks-group-move-down')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t4 {"groupId":"tg_a","position":1,"expectedGroupId":"tg_a"}'])
    expect(layout(el)[1]).toEqual(['tg_a', ['t1', 't4'], []])
  })

  it('a tail row joins the order at its end', async () => {
    const el = await mountAt('/tasks')
    await clickIn(el, 't3', 'tasks-group-add-to-order')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t3 {"groupId":null,"position":3,"expectedGroupId":null}'])
    expect(layout(el)[0]).toEqual(['tg_def', ['t5', 't2', 't6', 't3'], []])
  })

  it.each([
    ['t5', 'tg_b', '{"groupId":"tg_b","position":0}', [['tg_def', ['t2', 't6'], ['t3']], ['tg_a', ['t4', 't1'], []], ['tg_b', ['t5'], []]]],
    ['t4', '', '{"groupId":null,"position":3}', [['tg_def', ['t5', 't2', 't6', 't4'], ['t3']], ['tg_a', ['t1'], []], ['tg_b', [], []]]],
    ['t3', 'tg_a', '{"groupId":"tg_a","position":2}', [['tg_def', ['t5', 't2', 't6'], []], ['tg_a', ['t4', 't1', 't3'], []], ['tg_b', [], []]]],
  ] as const)('the group select moves %s to the end of the picked group (%s)', async (taskId, value, body, after) => {
    const el = await mountAt('/tasks')
    expect((inRow(el, taskId, 'tasks-group-move-to') as HTMLSelectElement).value).toBe(taskId === 't3' ? '' : taskId === 't5' ? '' : 'tg_a')
    await pick(el, taskId, value)
    expect(writes()).toEqual([`PUT /api/task-groups/items/${taskId} ${body}`])
    expect(layout(el)).toEqual(after)
  })

  it('the select offers every group by name, in board order', async () => {
    const el = await mountAt('/tasks')
    const options = Array.from((inRow(el, 't2', 'tasks-group-move-to') as HTMLSelectElement).options).map((option) => [option.value, option.textContent])
    expect(options).toEqual([['', '默认分组'], ['tg_a', 'Alpha'], ['tg_b', 'Beta']])
  })

  it.each([
    ['a placed row picking its own group', 't1', 'tg_a'],
    ['a tail row picking the default group', 't3', ''],
  ])('%s sends nothing', async (_label, taskId, value) => {
    const el = await mountAt('/tasks')
    await pick(el, taskId, value)
    expect(writes()).toEqual([])
  })

  it('after a move, focus is on the same control of the same task', async () => {
    const el = await mountAt('/tasks')
    await clickIn(el, 't6', 'tasks-group-move-up')
    expect(document.activeElement).toBe(inRow(el, 't6', 'tasks-group-move-up'))
  })

  it.each([
    ['down to the last place', 't2', 'tasks-group-move-down'],
    ['up to the first place', 't2', 'tasks-group-move-up'],
    ['joining the order', 't3', 'tasks-group-add-to-order'],
  ])('after %s the control is disabled or gone: focus is on the task\'s group select', async (_label, taskId, testid) => {
    const el = await mountAt('/tasks')
    await clickIn(el, taskId, testid)
    expect(document.activeElement).toBe(inRow(el, taskId, 'tasks-group-move-to'))
  })

  it('after a pick, focus is on the task\'s group select in its new group', async () => {
    const el = await mountAt('/tasks')
    await pick(el, 't5', 'tg_b')
    const select = inRow(el, 't5', 'tasks-group-move-to') as HTMLSelectElement
    expect(document.activeElement).toBe(select)
    expect(select.value).toBe('tg_b')
  })

  it('the live region says "saving" while the PUT is out, then the new place; a move to another group names it', async () => {
    const answer = deferred<Response>()
    h_.userPlaceReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/tasks')
    const live = must(el, 'tasks-groups-live')
    expect(live.getAttribute('aria-live')).toBe('polite')
    await clickIn(el, 't6', 'tasks-group-move-up')
    expect(text(el, 'tasks-groups-live')).toBe('正在保存顺序')
    answer.resolve(applyPlace(userGroups, userPlacements, assigned, 't6', '{"groupId":null,"position":1}'))
    await flush()
    expect(text(el, 'tasks-groups-live')).toBe('已移到第 2 位')
    await pick(el, 't5', 'tg_b')
    expect(text(el, 'tasks-groups-live')).toBe('已移到「Beta」第 1 位')
  })

  it('the move shows at once; while its PUT is out every board control is disabled, every handle undraggable, the board busy', async () => {
    const answer = deferred<Response>()
    h_.userPlaceReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-move-up')
    expect(layout(el)[0]).toEqual(['tg_def', ['t2', 't5', 't6'], ['t3']])
    expect(boardControlsEnabled(el).every((enabled) => !enabled)).toBe(true)
    expect(handles(el).every((value) => value === 'false')).toBe(true)
    expect(board(el)?.getAttribute('aria-busy')).toBe('true')
    // The reorder notice is not shown just because a write is in flight.
    expect(shown(el, 'tasks-groups-reorder-off')).toBeNull()
    answer.resolve(applyPlace(userGroups, userPlacements, assigned, 't2', '{"groupId":null,"position":0}'))
    await flush()
    expect(board(el)?.getAttribute('aria-busy')).toBe('false')
    expect(moveState(el, 't6')).toEqual({ up: true, down: false, join: null, select: true })
  })

  it('one move at a time: a second move while the first is out sends nothing', async () => {
    const answer = deferred<Response>()
    h_.userPlaceReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-move-up')
    const down = inRow(el, 't4', 'tasks-group-move-down') as HTMLButtonElement
    down.disabled = false
    down.click()
    await flush()
    await pick(el, 't1', 'tg_b')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t2 {"groupId":null,"position":0,"expectedGroupId":null}'])
    // The refused pick does not stay in the select: it still shows the task's group.
    expect((inRow(el, 't1', 'tasks-group-move-to') as HTMLSelectElement).value).toBe('tg_a')
    answer.resolve(applyPlace(userGroups, userPlacements, assigned, 't2', '{"groupId":null,"position":0}'))
    await flush()
  })

  it('a sort on an old page does not take a task back out of the group it was moved to since', async () => {
    const el = await mountAt('/tasks')
    userPlacements = [...userPlacements.filter((placement) => placement.taskId !== 't2'), at('tg_b', 't2', 0)]
    await clickIn(el, 't2', 'tasks-group-move-up')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t2 {"groupId":null,"position":0,"expectedGroupId":null}'])
    expect(text(el, 'tasks-groups-banner')).toContain('这条任务已被移到别的分组，没有调整顺序。已显示最新分组。')
    expect(layout(el)).toEqual([['tg_def', ['t5', 't6'], ['t3']], ['tg_a', ['t4', 't1'], []], ['tg_b', ['t2'], []]])
  })

  it('two moves in the same tick send one request', async () => {
    const el = await mountAt('/tasks')
    inRow(el, 't2', 'tasks-group-move-up').click()
    inRow(el, 't4', 'tasks-group-move-down').click()
    await flush()
    expect(writes()).toEqual(['PUT /api/task-groups/items/t2 {"groupId":null,"position":0,"expectedGroupId":null}'])
  })

  it('an ok re-reads the groups and the placements once each, and not the rows', async () => {
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-move-up')
    expect(reads(USER_GROUPS)).toBe(2)
    expect(reads(USER_PLACEMENTS)).toBe(2)
    expect(reads(ASSIGNED)).toBe(1)
  })

  it('after an ok the board shows the server\'s order, not its own guess', async () => {
    h_.userPlaceReply.mockImplementationOnce((taskId: string) => jsonResponse(200, { taskId, groupId: 'tg_def', position: 0 }))
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-move-up')
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
  })

  it('positions come from the board\'s own order, not from the numbers the server sent', async () => {
    h_.userPlacementsReply.mockImplementation((query: string) =>
      page([at('tg_def', 't5', 0), at('tg_def', 't2', 4), at('tg_def', 't6', 9), at('tg_a', 't4', 2), at('tg_a', 't1', 7)], query),
    )
    const el = await mountAt('/tasks')
    expect(layout(el)[0]).toEqual(['tg_def', ['t5', 't2', 't6'], ['t3']])
    await clickIn(el, 't6', 'tasks-group-move-up')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t6 {"groupId":null,"position":1,"expectedGroupId":null}'])
  })
})

describe.each(['task', 'group'] as const)('focus after a %s move', (kind) => {
  it.each([
    ['success', 'stay'], ['success', 'search'], ['success', 'button'], ['success', 'already searching'],
    ['success', 'click without focus'], ['success', 'window blur'],
    ['failure', 'stay'], ['failure', 'search'], ['failure', 'blur'],
    ['conflict', 'stay'], ['conflict', 'search'], ['conflict', 'blur'],
  ])('restores focus only if it stayed through %s (%s)', async (outcome, focus) => {
    seedGrouped()
    const el = await mountAt('/tasks')
    const reply = kind === 'task' ? h_.userPlaceReply : h_.userOrderReply
    const pending = deferred<Response>()
    if (outcome === 'failure') {
      reply.mockReturnValueOnce(pending.promise)
    } else {
      if (outcome === 'conflict') {
        reply.mockReturnValueOnce(codeResponse(kind === 'task' ? 'INVALID_POSITION' : 'GROUP_ORDER_CONFLICT', 409))
      }
      h_.userGroupsReply.mockReturnValueOnce(pending.promise)
    }

    const action = () => kind === 'task'
      ? inRow(el, 't2', 'tasks-group-move-up')
      : must(section(el, 'tg_a'), 'tasks-group-column-up')
    const search = must(el, 'tasks-search-input')
    const button = must(el, 'tasks-status-switch-open')
    const start = action()
    if (focus === 'already searching') search.focus()
    else start.focus()
    start.click()
    await flush()
    expect(board(el)?.getAttribute('aria-busy')).toBe('true')
    expect(reads(USER_GROUPS)).toBe(outcome === 'failure' ? 1 : 2)
    // jsdom keeps focus on disabled buttons.
    start.blur()
    let expected = document.body
    if (focus === 'button' || focus === 'click without focus') {
      if (focus === 'button') {
        button.focus()
        expected = button
      }
      button.click()
    } else if (focus === 'window blur') {
      window.dispatchEvent(new Event('blur'))
    } else if (focus !== 'stay') {
      search.focus()
      await typeInto(search, 'Title')
      if (focus === 'blur') search.blur()
      else expected = search
    }
    pending.resolve(outcome === 'failure' ? jsonResponse(500, {}) : page(userGroups, ''))
    await flush()
    expect(board(el)?.getAttribute('aria-busy')).toBe('false')
    if (focus === 'stay') {
      const fallback = kind === 'task'
        ? inRow(el, 't2', 'tasks-group-move-to')
        : must(section(el, 'tg_a'), 'tasks-group-column-down')
      expect(document.activeElement).toBe(outcome === 'success' ? fallback : action())
    } else {
      expect(document.activeElement).toBe(expected)
    }
  })
})

describe('/tasks — a failed move', () => {
  beforeEach(() => {
    seedGrouped()
  })

  it.each([
    ['INVALID_POSITION', '位置已变化，请刷新后重试'],
    ['INVALID_GROUP', '分组不存在'],
  ])('%s: the order goes back, the banner says why, the groups and the placements are read again', async (code, copy) => {
    h_.userPlaceReply.mockImplementationOnce(() => codeResponse(code))
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-move-up')
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    expect(text(el, 'tasks-groups-banner')).toBe(copy)
    expect(must(el, 'tasks-groups-banner').getAttribute('role')).toBe('alert')
    expect(reads(USER_GROUPS)).toBe(2)
    expect(reads(USER_PLACEMENTS)).toBe(2)
    expect(reads(ASSIGNED)).toBe(1)
    expect(text(el, 'tasks-groups-live')).toBe('')
  })

  it('a 404: the order goes back, the banner says so, and the rows, the groups and the placements are read again — in place', async () => {
    h_.userPlaceReply.mockImplementationOnce(NOT_FOUND)
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-move-up')
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    expect(text(el, 'tasks-groups-banner')).toBe('任务或分组已不可用')
    expect(reads(ASSIGNED)).toBe(2)
    expect(reads(USER_GROUPS)).toBe(2)
    expect(reads(USER_PLACEMENTS)).toBe(2)
    // The rows were read again without the list leaving the screen: the board and its banner stay.
    expect(board(el)).not.toBeNull()
  })

  it.each([
    ['a 403', () => jsonResponse(403, { error: 'Insufficient permissions' }), '您没有权限调整分组'],
    ['a 500', () => jsonResponse(500, {}), '操作失败，请稍后重试'],
    ['a malformed 200', () => jsonResponse(200, { taskId: 't2' }), '操作失败，请稍后重试'],
    ['a code outside the contract', () => codeResponse('SOMETHING_ELSE'), '操作失败，请稍后重试'],
  ] as const)('%s: the order goes back, the banner says why, nothing is read again', async (_label, reply, copy) => {
    h_.userPlaceReply.mockImplementationOnce(reply)
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-move-up')
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    expect(text(el, 'tasks-groups-banner')).toBe(copy)
    expect(reads(USER_GROUPS)).toBe(1)
    expect(reads(USER_PLACEMENTS)).toBe(1)
    expect(reads(ASSIGNED)).toBe(1)
  })

  it('a transport failure reads as a failure', async () => {
    h_.userPlaceReply.mockImplementationOnce(() => Promise.reject(new Error('offline')))
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-move-up')
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    expect(text(el, 'tasks-groups-banner')).toBe('操作失败，请稍后重试')
  })

  it('ORG_MISSING: the page shows the org guidance block', async () => {
    h_.userPlaceReply.mockImplementationOnce(() => codeResponse('ORG_MISSING'))
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-move-up')
    must(el, 'tasks-view-org-missing')
    expect(board(el)).toBeNull()
  })

  it('the next write clears the banner', async () => {
    h_.userPlaceReply.mockImplementationOnce(() => codeResponse('INVALID_GROUP'))
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-move-up')
    must(el, 'tasks-groups-banner')
    await clickIn(el, 't2', 'tasks-group-move-up')
    expect(shown(el, 'tasks-groups-banner')).toBeNull()
  })
})

describe('/tasks — the personal default group\'s first write', () => {
  it('the first move names the default group null; after it the task is in the default group\'s order and the group can be renamed', async () => {
    const el = await mountAt('/tasks')
    expect(section(el, '').getAttribute('data-default')).toBe('true')
    await clickIn(el, 't2', 'tasks-group-add-to-order')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t2 {"groupId":null,"position":0,"expectedGroupId":null}'])
    expect(reads(USER_GROUPS)).toBe(2)
    expect(layout(el)).toEqual([[LANDED, ['t2'], ['t1', 't3', 't4']]])
    expect(disabled(must(section(el, LANDED), 'tasks-group-rename'))).toBe(false)
    expect(shown(el, 'tasks-group-rename-hint')).toBeNull()
    expect(shown(el, 'tasks-groups-reorder-off')).toBeNull()
  })

  it('a later move into the landed default group still names it null', async () => {
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-add-to-order')
    await clickIn(el, 't3', 'tasks-group-add-to-order')
    expect(writes()).toEqual([
      'PUT /api/task-groups/items/t2 {"groupId":null,"position":0,"expectedGroupId":null}',
      'PUT /api/task-groups/items/t3 {"groupId":null,"position":1,"expectedGroupId":null}',
    ])
  })

  it('creating the first group: the default group lands and both show', async () => {
    const el = await mountAt('/tasks')
    await createGroup(el, 'Today')
    expect(sections(el).map((item) => [item.id, item.name])).toEqual([
      [LANDED, '默认分组'],
      ['tg_new1', 'Today'],
    ])
  })
})

describe('/tasks — drag and drop (design §6.2)', () => {
  beforeEach(() => {
    seedGrouped()
  })

  it('before a row: that row\'s index', async () => {
    const el = await mountAt('/tasks')
    await drag(el, 't1', { row: 't4' })
    expect(writes()).toEqual(['PUT /api/task-groups/items/t1 {"groupId":"tg_a","position":0,"expectedGroupId":"tg_a"}'])
    expect(layout(el)[1]).toEqual(['tg_a', ['t1', 't4'], []])
  })

  it('on a row\'s lower half: after it', async () => {
    const el = await mountAt('/tasks')
    await drag(el, 't5', { row: 't6', after: true })
    expect(writes()).toEqual(['PUT /api/task-groups/items/t5 {"groupId":null,"position":2,"expectedGroupId":null}'])
    expect(layout(el)[0]).toEqual(['tg_def', ['t2', 't6', 't5'], ['t3']])
  })

  it('past the task\'s own place, the index counts the rows without the task', async () => {
    const el = await mountAt('/tasks')
    await drag(el, 't5', { row: 't6' })
    expect(writes()).toEqual(['PUT /api/task-groups/items/t5 {"groupId":null,"position":1,"expectedGroupId":null}'])
    expect(layout(el)[0]).toEqual(['tg_def', ['t2', 't5', 't6'], ['t3']])
  })

  it('across groups, before a row', async () => {
    const el = await mountAt('/tasks')
    await drag(el, 't4', { row: 't2' })
    expect(writes()).toEqual(['PUT /api/task-groups/items/t4 {"groupId":null,"position":1}'])
    expect(layout(el)[0]).toEqual(['tg_def', ['t5', 't4', 't2', 't6'], ['t3']])
  })

  it.each([
    ['an empty group', 't4', 'tg_b', '{"groupId":"tg_b","position":0}'],
    ['a group with rows', 't5', 'tg_a', '{"groupId":"tg_a","position":2}'],
  ])('on %s\'s free space: the end of its order', async (_label, taskId, groupId, body) => {
    const el = await mountAt('/tasks')
    await drag(el, taskId, { group: groupId })
    expect(writes()).toEqual([`PUT /api/task-groups/items/${taskId} ${body}`])
  })

  it('on the unsorted tail: the end of the default group\'s order', async () => {
    const el = await mountAt('/tasks')
    await drag(el, 't4', { row: 't3' })
    expect(writes()).toEqual(['PUT /api/task-groups/items/t4 {"groupId":null,"position":3}'])
    expect(layout(el)[0]).toEqual(['tg_def', ['t5', 't2', 't6', 't4'], ['t3']])
  })

  it.each([
    ['back on its own place', { row: 't6' }],
    ['on itself', { row: 't2' }],
    ['on its own place from below', { row: 't5', after: true }],
  ])('a drop %s sends nothing', async (_label, target) => {
    const el = await mountAt('/tasks')
    await drag(el, 't2', target)
    expect(writes()).toEqual([])
  })

  it('the unsorted tail\'s rows have no handle and nothing in them is draggable', async () => {
    const el = await mountAt('/tasks')
    const tail = must(section(el, 'tg_def'), 'tasks-group-unsorted')
    expect(shown(tail, 'tasks-group-drag-handle')).toBeNull()
    expect(tail.querySelector('[draggable="true"]')).toBeNull()
    expect(handles(el)).toEqual(['true', 'true', 'true', 'true', 'true'])
  })

  it('while a write is out no handle is draggable, a drag does not start, and a drop sends nothing', async () => {
    const answer = deferred<Response>()
    h_.userPlaceReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-move-up')
    expect(handles(el).every((value) => value === 'false')).toBe(true)
    const start = dragEvent('dragstart')
    inRow(el, 't4', 'tasks-group-drag-handle').dispatchEvent(start)
    expect(start.defaultPrevented).toBe(true)
    rowOf(el, 't1').dispatchEvent(dragEvent('drop'))
    await flush()
    expect(writes()).toEqual(['PUT /api/task-groups/items/t2 {"groupId":null,"position":0,"expectedGroupId":null}'])
    answer.resolve(applyPlace(userGroups, userPlacements, assigned, 't2', '{"groupId":null,"position":0}'))
    await flush()
  })

  it('a drop with nothing dragged from the board sends nothing and is left to the browser', async () => {
    const el = await mountAt('/tasks')
    const drop = dragEvent('drop')
    rowOf(el, 't1').dispatchEvent(drop)
    section(el, 'tg_b').dispatchEvent(dragEvent('drop'))
    await flush()
    expect(drop.defaultPrevented).toBe(false)
    expect(writes()).toEqual([])
  })

  it('a dragover while dragging allows the drop; without a drag it does not', async () => {
    const el = await mountAt('/tasks')
    const idle = dragEvent('dragover')
    rowOf(el, 't1').dispatchEvent(idle)
    expect(idle.defaultPrevented).toBe(false)
    inRow(el, 't2', 'tasks-group-drag-handle').dispatchEvent(dragEvent('dragstart'))
    const over = dragEvent('dragover')
    rowOf(el, 't1').dispatchEvent(over)
    expect(over.defaultPrevented).toBe(true)
    inRow(el, 't2', 'tasks-group-drag-handle').dispatchEvent(dragEvent('dragend'))
    const after = dragEvent('dragover')
    rowOf(el, 't1').dispatchEvent(after)
    expect(after.defaultPrevented).toBe(false)
  })
})

describe('group writes across accounts', () => {
  afterEach(() => { localStorage.removeItem('auth_token') })

  it.each(['/tasks', '/task-lists/tl_1'])('does not submit the old group draft when %s detects a silent switch', async (path) => {
    localStorage.setItem('auth_token', 'group-reader-a')
    const el = await mountAt(path)
    await typeInto(must(el, 'tasks-groups-create-input'), 'A group')
    const readPath = path === '/tasks' ? USER_GROUPS : listGroupsRead()
    const readsBefore = reads(readPath)
    localStorage.setItem('auth_token', 'group-reader-b')
    await submit(must(el, 'tasks-groups-create-form'))
    expect(writes()).toEqual([])
    expect(reads(readPath)).toBe(readsBefore + 1)
    expect((must(el, 'tasks-groups-create-input') as HTMLInputElement).value).toBe('')
  })
})

describe('account-scoped group responses', () => {
  beforeEach(() => { localStorage.setItem('auth_token', 'group-reader-a') })
  afterEach(() => { localStorage.removeItem('auth_token') })

  function switchBoard(path: string, notify = false): void {
    const newRows = [row('b1', { title: 'Reader B row' })]
    const newGroups = [path === '/tasks' ? userGroup('gb', 'Reader B group', 0, true) : listGroup('gb', 'Reader B group', 0, true)]
    const newPlacements = [at('gb', 'b1', 0)]
    if (path === '/tasks') {
      assigned = newRows
      userGroups = newGroups
      userPlacements = newPlacements
    } else {
      listRows.tl_1 = newRows
      listGroups.tl_1 = newGroups
      listPlacements.tl_1 = newPlacements
    }
    localStorage.setItem('auth_token', 'group-reader-b')
    if (notify) window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
  }

  function expectSecondBoard(el: HTMLElement): void {
    expect(sections(el).map((group) => group.name)).toEqual(['Reader B group'])
    expect(layout(el)).toEqual([['gb', ['b1'], []]])
    expect(el.textContent).toContain('Reader B row')
    expect(el.textContent).not.toContain('Task One')
  }

  it.each(['groups', 'last placement page', 'first placement page'] as const)('rejects the old personal %s response after a silent switch', async (source) => {
    const late = deferred<Response>()
    const held = source === 'groups' ? h_.userGroupsReply : h_.userPlacementsReply
    held.mockReturnValueOnce(late.promise)
    const el = await mountAt('/tasks')
    expect(reads(ASSIGNED)).toBe(1)
    expect(reads(USER_GROUPS)).toBe(1)
    expect(reads(USER_PLACEMENTS)).toBe(1)
    switchBoard('/tasks')
    const items = source === 'groups' ? [userGroup('ga', 'Late A group', 0, true)] : [at('ga', 't1', 0)]
    late.resolve(jsonResponse(200, { items, total: source === 'first placement page' ? 2 : 1 }))
    await flush()
    expect(reads('/api/task-groups/items?limit=100&offset=1')).toBe(0)
    expect(reads(ASSIGNED)).toBe(2)
    expect(reads(USER_GROUPS)).toBe(2)
    expect(reads(USER_PLACEMENTS)).toBe(2)
    expectSecondBoard(el)
  })

  it('keeps the remounted personal board when both old reads settle after a notified switch', async () => {
    const groups = deferred<Response>()
    const placements = deferred<Response>()
    h_.userGroupsReply.mockReturnValueOnce(groups.promise)
    h_.userPlacementsReply.mockReturnValueOnce(placements.promise)
    const el = await mountAt('/tasks')
    switchBoard('/tasks', true)
    await flush()
    expectSecondBoard(el)
    groups.resolve(jsonResponse(200, { items: [userGroup('ga', 'Late A group', 0, true)], total: 1 }))
    placements.resolve(jsonResponse(200, { items: [at('ga', 't1', 0)], total: 2 }))
    await flush()
    expectSecondBoard(el)
    expect(reads('/api/task-groups/items?limit=100&offset=1')).toBe(0)
    expect([reads(ASSIGNED), reads(USER_GROUPS), reads(USER_PLACEMENTS)]).toEqual([2, 2, 2])
  })

  describe.each(['/tasks', '/task-lists/tl_1'])('%s', (path) => {
    const personal = path === '/tasks'
    const rowsPath = personal ? ASSIGNED : listItemsRead()
    const groupsPath = personal ? USER_GROUPS : listGroupsRead()
    const placementsPath = personal ? USER_PLACEMENTS : listPlacementsRead()
    const createPath = personal ? '/api/task-groups' : '/api/task-lists/tl_1/groups'

    it('finishes a same-account create and reloads only the group data', async () => {
      const el = await mountAt(path)
      await createGroup(el, 'Confirmed')
      expect(writes()).toEqual(['POST ' + createPath + ' {"name":"Confirmed"}'])
      expect(sections(el).map((group) => group.name)).toContain('Confirmed')
      expect((must(el, 'tasks-groups-create-input') as HTMLInputElement).value).toBe('')
      expect([reads(rowsPath), reads(groupsPath), reads(placementsPath)]).toEqual([1, 2, 2])
    })

    it('discards the old optimistic move and reads the new board once when a placement succeeds after a silent switch', async () => {
      const late = deferred<Response>()
      const place = personal ? h_.userPlaceReply : h_.listPlaceReply
      place.mockReturnValueOnce(late.promise)
      const el = await mountAt(path)
      await clickIn(el, 't2', 'tasks-group-add-to-order')
      const target = personal ? '/api/task-groups/items/t2' : '/api/task-lists/tl_1/group-items/t2'
      expect(writes()).toEqual(['PUT ' + target + ' {"groupId":null,"position":0,"expectedGroupId":null}'])
      expect(layout(el)[0][1]).toEqual(['t2'])
      switchBoard(path)
      late.resolve(jsonResponse(200, { taskId: 't2', groupId: personal ? LANDED : 'tg_l1', position: 0 }))
      await flush()
      expect([reads(rowsPath), reads(groupsPath), reads(placementsPath)]).toEqual([2, 2, 2])
      expectSecondBoard(el)
      expect(writes()).toHaveLength(1)
    })

    it.each(['silent', 'notified'] as const)('discards a pending create response after a %s switch', async (mode) => {
      const late = deferred<Response>()
      const create = personal ? h_.userCreateReply : h_.listCreateReply
      create.mockReturnValueOnce(late.promise)
      const el = await mountAt(path)
      await createGroup(el, 'Old group')
      expect(writes()).toEqual(['POST ' + createPath + ' {"name":"Old group"}'])
      const draft = mode === 'notified' ? 'B draft' : ''
      switchBoard(path, mode === 'notified')
      if (mode === 'notified') {
        await flush()
        expectSecondBoard(el)
        await typeInto(must(el, 'tasks-groups-create-input'), draft)
      }
      late.resolve(jsonResponse(200, personal ? userGroup('old', 'Old group', 1) : listGroup('old', 'Old group', 1)))
      await flush()
      expect([reads(rowsPath), reads(groupsPath), reads(placementsPath)]).toEqual([2, 2, 2])
      expectSecondBoard(el)
      expect((must(el, 'tasks-groups-create-input') as HTMLInputElement).value).toBe(draft)
      expect(writes()).toHaveLength(1)
    })
  })
})

describe('/tasks — group writes', () => {
  beforeEach(() => {
    seedGrouped()
  })

  it('create: the normalized name; an ok clears the input and re-reads the groups and the placements', async () => {
    const el = await mountAt('/tasks')
    expect(must(el, 'tasks-groups-create-input').getAttribute('placeholder')).toBe('分组名称')
    await createGroup(el, '  Sprint  ')
    expect(writes()).toEqual(['POST /api/task-groups {"name":"Sprint"}'])
    expect((must(el, 'tasks-groups-create-input') as HTMLInputElement).value).toBe('')
    expect(reads(USER_GROUPS)).toBe(2)
    expect(reads(USER_PLACEMENTS)).toBe(2)
    expect(sections(el).map((item) => item.name)).toEqual(['默认分组', 'Alpha', 'Beta', 'Sprint'])
  })

  it.each([
    ['only zero-width characters', '​​', '名称不能为空'],
    ['a U+0000', 'a\u0000b', '名称不能为空'],
    ['101 code points', 'x'.repeat(101), '名称过长'],
  ])('create pre-check, %s: the code next to the form and no request', async (_label, name, copy) => {
    const el = await mountAt('/tasks')
    await createGroup(el, name)
    expect(writes()).toEqual([])
    expect(text(el, 'tasks-groups-create-error')).toBe(copy)
    const input = must(el, 'tasks-groups-create-input')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.getAttribute('aria-describedby')).toBe('tasks-groups-create-error')
  })

  it('create with 100 code points is sent', async () => {
    const el = await mountAt('/tasks')
    await createGroup(el, 'y'.repeat(100))
    expect(writes()).toEqual([`POST /api/task-groups {"name":"${'y'.repeat(100)}"}`])
  })

  it.each([
    ['INVALID_NAME', '名称不能为空'],
    ['NAME_TOO_LONG', '名称过长'],
    ['LIMIT', '分组数已达上限'],
    ['SOMETHING_ELSE', '操作失败，请稍后重试'],
  ])('create answered %s: the copy next to the form, the input kept, nothing read again', async (code, copy) => {
    h_.userCreateReply.mockImplementationOnce(() => codeResponse(code))
    const el = await mountAt('/tasks')
    await createGroup(el, 'Sprint')
    expect(text(el, 'tasks-groups-create-error')).toBe(copy)
    expect(text(el, 'tasks-groups-create-error')).not.toBe('人数已达上限')
    expect((must(el, 'tasks-groups-create-input') as HTMLInputElement).value).toBe('Sprint')
    expect(shown(el, 'tasks-groups-banner')).toBeNull()
    expect(reads(USER_GROUPS)).toBe(1)
  })

  it('typing again clears the create error', async () => {
    h_.userCreateReply.mockImplementationOnce(() => codeResponse('INVALID_NAME'))
    const el = await mountAt('/tasks')
    await createGroup(el, 'Sprint')
    must(el, 'tasks-groups-create-error')
    await typeInto(must(el, 'tasks-groups-create-input'), 'Sprint 2')
    expect(shown(el, 'tasks-groups-create-error')).toBeNull()
  })

  it.each([
    ['a 403', () => jsonResponse(403, { error: 'Insufficient permissions' }), '您没有权限调整分组', 1],
    ['a 404', NOT_FOUND, '任务或分组已不可用', 2],
    ['a 500', () => jsonResponse(500, {}), '操作失败，请稍后重试', 1],
  ] as const)('create answered %s: the banner; a 404 also reads everything again', async (_label, reply, copy, groupReads) => {
    h_.userCreateReply.mockImplementationOnce(reply)
    const el = await mountAt('/tasks')
    await createGroup(el, 'Sprint')
    expect(text(el, 'tasks-groups-banner')).toBe(copy)
    expect(shown(el, 'tasks-groups-create-error')).toBeNull()
    expect(reads(USER_GROUPS)).toBe(groupReads)
    expect(reads(ASSIGNED)).toBe(groupReads)
  })

  it('create answered ORG_MISSING: the org guidance block', async () => {
    h_.userCreateReply.mockImplementationOnce(() => codeResponse('ORG_MISSING'))
    const el = await mountAt('/tasks')
    await createGroup(el, 'Sprint')
    must(el, 'tasks-view-org-missing')
  })

  it('at 50 groups, the default included: create is disabled with the cap\'s copy, and a dispatched submit sends nothing', async () => {
    userGroups = [userGroup('tg_def', '默认分组', 0, true), ...Array.from({ length: 49 }, (_v, index) => userGroup(`tg_${String(index).padStart(2, '0')}`, `G${index}`, index + 1))]
    userPlacements = []
    const el = await mountAt('/tasks')
    expect(disabled(must(el, 'tasks-groups-create-input'))).toBe(true)
    expect(disabled(must(el, 'tasks-groups-create-submit'))).toBe(true)
    expect(text(el, 'tasks-groups-create-limit')).toBe('分组数已达上限')
    await typeInto(must(el, 'tasks-groups-create-input'), 'One more')
    await submit(must(el, 'tasks-groups-create-form'))
    expect(writes()).toEqual([])
    expect(shown(el, 'tasks-groups-create-error')).toBeNull()
  })

  it('at 49 groups create is open', async () => {
    userGroups = [userGroup('tg_def', '默认分组', 0, true), ...Array.from({ length: 48 }, (_v, index) => userGroup(`tg_${String(index).padStart(2, '0')}`, `G${index}`, index + 1))]
    userPlacements = []
    const el = await mountAt('/tasks')
    expect(disabled(must(el, 'tasks-groups-create-input'))).toBe(false)
    expect(shown(el, 'tasks-groups-create-limit')).toBeNull()
    await createGroup(el, 'Fiftieth')
    expect(writes()).toEqual(['POST /api/task-groups {"name":"Fiftieth"}'])
  })

  it('rename: opens prefilled, cancel sends nothing; save sends the normalized name and re-reads', async () => {
    const el = await mountAt('/tasks')
    const alpha = section(el, 'tg_a')
    expect(must(alpha, 'tasks-group-rename').getAttribute('aria-label')).toBe('重命名分组「Alpha」')
    await click(alpha, 'tasks-group-rename')
    expect((must(el, 'tasks-group-rename-input') as HTMLInputElement).value).toBe('Alpha')
    await click(el, 'tasks-group-rename-cancel')
    expect(shown(el, 'tasks-group-rename-form')).toBeNull()
    expect(writes()).toEqual([])
    await click(section(el, 'tg_a'), 'tasks-group-rename')
    await typeInto(must(el, 'tasks-group-rename-input'), ' Alpha 2 ')
    await submit(must(el, 'tasks-group-rename-form'))
    expect(writes()).toEqual(['PATCH /api/task-groups/tg_a {"name":"Alpha 2"}'])
    expect(shown(el, 'tasks-group-rename-form')).toBeNull()
    expect(sections(el)[1].name).toBe('Alpha 2')
    expect(reads(USER_GROUPS)).toBe(2)
  })

  it('rename to the same name still sends it', async () => {
    const el = await mountAt('/tasks')
    await click(section(el, 'tg_a'), 'tasks-group-rename')
    await submit(must(el, 'tasks-group-rename-form'))
    expect(writes()).toEqual(['PATCH /api/task-groups/tg_a {"name":"Alpha"}'])
  })

  it.each([
    ['the pre-check', () => undefined, '​', '名称不能为空', 0],
    ['INVALID_NAME', () => h_.userRenameReply.mockImplementationOnce(() => codeResponse('INVALID_NAME')), 'Alpha 2', '名称不能为空', 1],
    ['NAME_TOO_LONG', () => h_.userRenameReply.mockImplementationOnce(() => codeResponse('NAME_TOO_LONG')), 'Alpha 2', '名称过长', 1],
  ] as const)('rename refused by %s: the code next to the input, the form stays', async (_label, arrange, name, copy, sent) => {
    arrange()
    const el = await mountAt('/tasks')
    await click(section(el, 'tg_a'), 'tasks-group-rename')
    await typeInto(must(el, 'tasks-group-rename-input'), name)
    await submit(must(el, 'tasks-group-rename-form'))
    expect(writes()).toHaveLength(sent)
    expect(text(el, 'tasks-group-rename-error')).toBe(copy)
    const input = must(el, 'tasks-group-rename-input')
    expect(input.getAttribute('aria-invalid')).toBe('true')
    expect(input.getAttribute('aria-describedby')).toBe(must(el, 'tasks-group-rename-error').id)
    expect(shown(el, 'tasks-groups-banner')).toBeNull()
  })

  it('rename answered 404: the banner and everything read again', async () => {
    h_.userRenameReply.mockImplementationOnce(NOT_FOUND)
    const el = await mountAt('/tasks')
    await click(section(el, 'tg_a'), 'tasks-group-rename')
    await submit(must(el, 'tasks-group-rename-form'))
    expect(text(el, 'tasks-groups-banner')).toBe('任务或分组已不可用')
    expect(reads(ASSIGNED)).toBe(2)
    expect(reads(USER_GROUPS)).toBe(2)
  })

  it('delete asks first; cancel sends nothing', async () => {
    const el = await mountAt('/tasks')
    const alpha = section(el, 'tg_a')
    expect(must(alpha, 'tasks-group-delete').getAttribute('aria-label')).toBe('删除分组「Alpha」')
    await click(alpha, 'tasks-group-delete')
    expect(text(alpha, 'tasks-group-delete-confirm')).toContain('确认删除分组「Alpha」？其中的任务将回到默认分组')
    expect(shownAll(el, 'tasks-group-delete-confirm')).toHaveLength(1)
    must(section(el, 'tg_b'), 'tasks-group-delete')
    await click(alpha, 'tasks-group-delete-confirm-cancel')
    expect(shown(el, 'tasks-group-delete-confirm')).toBeNull()
    expect(writes()).toEqual([])
  })

  it('delete: DELETE, then the groups and the placements read again; the group\'s tasks are back in the default group', async () => {
    const el = await mountAt('/tasks')
    await click(section(el, 'tg_a'), 'tasks-group-delete')
    await click(section(el, 'tg_a'), 'tasks-group-delete-confirm-yes')
    expect(writes()).toEqual(['DELETE /api/task-groups/tg_a'])
    expect(reads(USER_GROUPS)).toBe(2)
    expect(reads(USER_PLACEMENTS)).toBe(2)
    expect(layout(el)).toEqual([
      ['tg_def', ['t5', 't2', 't6'], ['t1', 't3', 't4']],
      ['tg_b', [], []],
    ])
  })

  it('delete answered IS_DEFAULT: the copy next to that group\'s controls, not the banner', async () => {
    h_.userDeleteReply.mockImplementationOnce(() => codeResponse('IS_DEFAULT'))
    const el = await mountAt('/tasks')
    await click(section(el, 'tg_a'), 'tasks-group-delete')
    await click(section(el, 'tg_a'), 'tasks-group-delete-confirm-yes')
    expect(text(section(el, 'tg_a'), 'tasks-group-delete-error')).toBe('默认分组不能删除')
    expect(shownAll(el, 'tasks-group-delete-error')).toHaveLength(1)
    expect(shown(el, 'tasks-groups-banner')).toBeNull()
    expect(shown(el, 'tasks-group-delete-confirm')).toBeNull()
  })

  it('the next board write clears a delete error', async () => {
    h_.userDeleteReply.mockImplementationOnce(() => codeResponse('IS_DEFAULT'))
    const el = await mountAt('/tasks')
    await click(section(el, 'tg_a'), 'tasks-group-delete')
    await click(section(el, 'tg_a'), 'tasks-group-delete-confirm-yes')
    must(section(el, 'tg_a'), 'tasks-group-delete-error')
    await clickIn(el, 't2', 'tasks-group-move-up')
    expect(writes()).toEqual(['DELETE /api/task-groups/tg_a', 'PUT /api/task-groups/items/t2 {"groupId":null,"position":0,"expectedGroupId":null}'])
    expect(shown(el, 'tasks-group-delete-error')).toBeNull()
  })

  it('delete answered 404: the banner and everything read again', async () => {
    h_.userDeleteReply.mockImplementationOnce(NOT_FOUND)
    const el = await mountAt('/tasks')
    await click(section(el, 'tg_a'), 'tasks-group-delete')
    await click(section(el, 'tg_a'), 'tasks-group-delete-confirm-yes')
    expect(text(el, 'tasks-groups-banner')).toBe('任务或分组已不可用')
    expect(reads(ASSIGNED)).toBe(2)
  })

  it('while a group write is out, the moves are disabled too', async () => {
    const answer = deferred<Response>()
    h_.userCreateReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/tasks')
    await createGroup(el, 'Sprint')
    expect(boardControlsEnabled(el).every((enabled) => !enabled)).toBe(true)
    answer.resolve(applyCreate(userGroups, 'user', '{"name":"Sprint"}'))
    await flush()
    expect(moveState(el, 't2').up).toBe(true)
  })
})

// [fe-50]: a group's rename form and its delete confirmation replace the button that opened them,
// and cancel brings it back. Each cell focuses the control it activates (a keyboard user's Enter)
// and checks the exact control focus moved to — on Beta, the last group, so the first group's
// controls of the same kind are never the right answer by accident.
describe('/tasks — focus when a group\'s rename or delete confirmation opens and closes ([fe-50])', () => {
  beforeEach(() => {
    seedGrouped()
  })

  async function press(control: HTMLElement): Promise<void> {
    control.focus()
    control.click()
    await flush()
  }

  function keyPrevented(target: HTMLElement, key: string, extra: KeyboardEventInit = {}): boolean {
    const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...extra })
    target.dispatchEvent(event)
    return event.defaultPrevented
  }

  it.each(['yes', 'cancel'])('group delete ignores held Enter and takes Escape only inside the prompt (%s)', async (action) => {
    const el = await mountAt('/tasks')
    const group = section(el, 'tg_b')
    await press(must(group, 'tasks-group-delete'))
    const yes = must(group, 'tasks-group-delete-confirm-yes')
    expect(document.activeElement).toBe(yes)
    expect(keyPrevented(yes, 'Enter', { repeat: true })).toBe(true)
    expect(keyPrevented(yes, 'Enter')).toBe(false)
    const other = must(section(el, 'tg_a'), 'tasks-group-delete')
    other.focus()
    expect(keyPrevented(other, 'Escape')).toBe(false)
    const button = must(group, `tasks-group-delete-confirm-${action}`)
    button.focus()
    expect(keyPrevented(button, 'Escape', { isComposing: true })).toBe(false)
    expect(keyPrevented(button, 'Escape', { keyCode: 229 })).toBe(false)
    await flush()
    expect(document.activeElement).toBe(button)
    expect(keyPrevented(button, 'Escape')).toBe(true)
    await flush()
    expect(shown(el, 'tasks-group-delete-confirm')).toBeNull()
    expect(document.activeElement).toBe(must(group, 'tasks-group-delete'))
    expect(writes()).toEqual([])
  })

  it('Escape leaves group delete open while the write is pending', async () => {
    const answer = deferred<Response>()
    h_.userDeleteReply.mockReturnValueOnce(answer.promise)
    const el = await mountAt('/tasks')
    await press(must(section(el, 'tg_b'), 'tasks-group-delete'))
    const yes = must(el, 'tasks-group-delete-confirm-yes')
    await press(yes)
    expect(keyPrevented(yes, 'Escape')).toBe(false)
    await flush()
    expect(must(el, 'tasks-group-delete-confirm-yes')).toBe(yes)
    answer.resolve(codeResponse('IS_DEFAULT'))
    await flush()
  })

  it.each(['grouped', 'unsorted', 'flat'])('list removal ignores held Enter and Escape cancels only that row (%s)', async (layout) => {
    if (layout === 'flat') h_.listGroupsReply.mockImplementationOnce(() => jsonResponse(503, {}))
    const el = await mountAt('/task-lists/tl_1')
    if (layout === 'grouped') await press(must(section(el, 'tg_x'), 'tasks-group-delete'))
    const taskId = layout === 'unsorted' ? 't2' : 't3'
    await press(inRow(el, taskId, 'tasks-list-detail-item-remove'))
    const yes = inRow(el, taskId, 'tasks-list-detail-item-remove-confirm-yes')
    expect(document.activeElement).toBe(yes)
    expect(keyPrevented(yes, 'Enter', { repeat: true })).toBe(true)
    expect(keyPrevented(yes, 'Enter')).toBe(false)
    expect(keyPrevented(yes, 'Escape', { isComposing: true })).toBe(false)
    expect(keyPrevented(yes, 'Escape')).toBe(true)
    await flush()
    expect(document.activeElement).toBe(inRow(el, taskId, 'tasks-list-detail-item-remove'))
    if (layout === 'grouped') must(el, 'tasks-group-delete-confirm')
    expect(writes()).toEqual([])
  })

  it("opening a group's delete confirmation focuses its confirm button, which the prompt describes", async () => {
    const el = await mountAt('/tasks')
    await press(must(section(el, 'tg_b'), 'tasks-group-delete'))
    const yes = must(section(el, 'tg_b'), 'tasks-group-delete-confirm-yes')
    expect(document.activeElement).toBe(yes)
    const prompt = must(section(el, 'tg_b'), 'tasks-group-delete-prompt')
    expect(prompt.textContent?.trim()).toBe('确认删除分组「Beta」？其中的任务将回到默认分组')
    expect(yes.getAttribute('aria-describedby')).toBe(prompt.id)
    expect(document.getElementById(prompt.id)).toBe(prompt)
  })

  it("cancelling it focuses that group's delete button again", async () => {
    const el = await mountAt('/tasks')
    await press(must(section(el, 'tg_b'), 'tasks-group-delete'))
    await press(must(section(el, 'tg_b'), 'tasks-group-delete-confirm-cancel'))
    expect(shown(el, 'tasks-group-delete-confirm')).toBeNull()
    expect(document.activeElement).toBe(must(section(el, 'tg_b'), 'tasks-group-delete'))
    expect(writes()).toEqual([])
  })

  it("opening a group's rename focuses the name input", async () => {
    const el = await mountAt('/tasks')
    await press(must(section(el, 'tg_b'), 'tasks-group-rename'))
    expect(document.activeElement).toBe(must(section(el, 'tg_b'), 'tasks-group-rename-input'))
  })

  it("cancelling a group's rename focuses that group's rename button again", async () => {
    const el = await mountAt('/tasks')
    await press(must(section(el, 'tg_b'), 'tasks-group-rename'))
    await press(must(section(el, 'tg_b'), 'tasks-group-rename-cancel'))
    expect(shown(el, 'tasks-group-rename-form')).toBeNull()
    expect(document.activeElement).toBe(must(section(el, 'tg_b'), 'tasks-group-rename'))
    expect(writes()).toEqual([])
  })
})

describe('C8 — persistent group column order', () => {
  it('the pure plan carries the exact baseline and target while item placements and the unsorted tail stay in their groups', () => {
    const groups = [listGroup('tg_d', 'Default', 0, true), listGroup('tg_a', 'A', 1), listGroup('tg_b', 'B', 2)]
    const placements = [at('tg_a', 'A', 0), at('tg_b', 'B', 0)]
    const model = buildBoardModel(groups, placements, [row('A'), row('B'), row('T')])!
    const plan = planGroupOrderStep(model.groups, 'tg_b', -1)
    expect(plan).toEqual({ groupId: 'tg_b', expectedOrder: ['tg_d', 'tg_a', 'tg_b'], order: ['tg_d', 'tg_b', 'tg_a'] })
    const applied = applyGroupOrder(model, plan!.order)
    expect(applied.groups.map((group) => [group.id, group.position])).toEqual([['tg_d', 0], ['tg_b', 1], ['tg_a', 2]])
    expect(applied.ordered).toEqual(model.ordered)
    expect(applied.tail).toEqual(['T'])
    expect(planGroupOrderStep([userGroup(null, 'Default', 0, true), userGroup('tg_a', 'A', 1)], 'tg_a', -1)).toBeNull()
  })

  it.each([
    ['/tasks', 'tg_b', 'up', ['/api/tasks', '/api/task-groups', '/api/task-groups/items', '/api/task-groups/order']],
    ['/task-lists/tl_1', 'tg_l1', 'down', ['/api/task-lists/tl_1', '/api/task-lists/tl_1/groups', '/api/task-lists/tl_1/items', '/api/task-lists/tl_1/groups/order']],
  ] as const)('guards %s reads and order writes against a late denial after a login switch', async (path, group, direction, paths) => {
    seedGrouped()
    const previous = localStorage.getItem('auth_token')
    try {
      localStorage.setItem('auth_token', 'first-reader')
      const el = await mountAt(path)
      ;(must(section(el, group), 'tasks-group-column-' + direction) as HTMLButtonElement).click()
      await flush()
      const guards = paths.map(route => calls().find(([url]) => url.split('?')[0] === route)?.[1]?.assertSession)
      for (const guard of guards) expect(guard).not.toThrow()
      localStorage.setItem('auth_token', 'second-reader')
      for (const guard of guards) expect(guard).toThrow('TODO_SESSION_CHANGED')
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('personal columns use native named buttons, persist the default in the exact permutation, retain every placement and tail, and restore keyboard focus', async () => {
    seedGrouped()
    const before = JSON.stringify(userPlacements)
    const el = await mountAt('/tasks')
    const betaDown = must(section(el, 'tg_b'), 'tasks-group-column-up')
    expect(betaDown.tagName).toBe('BUTTON')
    expect(betaDown.getAttribute('aria-label')).toBe('将分组「Beta」上移一位')
    betaDown.focus()
    ;(betaDown as HTMLButtonElement).click()
    await flush()
    expect(writes()).toEqual([
      'PUT /api/task-groups/order {"expectedOrder":["tg_def","tg_a","tg_b"],"order":["tg_def","tg_b","tg_a"]}',
    ])
    expect(layout(el)).toEqual([GROUPED_LAYOUT[0], GROUPED_LAYOUT[2], GROUPED_LAYOUT[1]])
    expect(JSON.stringify(userPlacements)).toBe(before)
    expect(text(el, 'tasks-groups-live')).toBe('分组「Beta」已移到第 2 位')
    expect(document.activeElement).toBe(must(section(el, 'tg_b'), 'tasks-group-column-up'))

    ;(must(section(el, 'tg_def'), 'tasks-group-column-down') as HTMLButtonElement).click()
    await flush()
    expect(writes()[1]).toBe(
      'PUT /api/task-groups/order {"expectedOrder":["tg_def","tg_b","tg_a"],"order":["tg_b","tg_def","tg_a"]}',
    )
    expect(layout(el)).toEqual([GROUPED_LAYOUT[2], GROUPED_LAYOUT[0], GROUPED_LAYOUT[1]])
    expect(layout(el)[1][2]).toEqual(['t3'])
    expect(JSON.stringify(userPlacements)).toBe(before)
  })

  it('list columns use the list action and keep the default group\'s unsorted tail with it', async () => {
    const before = JSON.stringify(listPlacements.tl_1)
    const el = await mountAt('/task-lists/tl_1')
    ;(must(section(el, 'tg_l1'), 'tasks-group-column-down') as HTMLButtonElement).click()
    await flush()
    expect(writes()).toEqual([
      'PUT /api/task-lists/tl_1/groups/order {"expectedOrder":["tg_l1","tg_x"],"order":["tg_x","tg_l1"]}',
    ])
    expect(layout(el)).toEqual([['tg_x', ['t3'], []], ['tg_l1', [], ['t1', 't2']]])
    expect(JSON.stringify(listPlacements.tl_1)).toBe(before)
  })

  it('a stale baseline restores the server board, reloads group data, and names the conflict', async () => {
    seedGrouped()
    h_.userOrderReply.mockImplementationOnce(() => codeResponse('GROUP_ORDER_CONFLICT', 409))
    const el = await mountAt('/tasks')
    ;(must(section(el, 'tg_b'), 'tasks-group-column-up') as HTMLButtonElement).click()
    await flush()
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    expect(text(el, 'tasks-groups-banner')).toBe('分组顺序已被他人更改，已载入最新顺序，请核对后再试')
    expect(reads(USER_GROUPS)).toBe(2)
    expect(reads(USER_PLACEMENTS)).toBe(2)
    expect(reads(ASSIGNED)).toBe(1)
  })

  it.each([
    ['ids outside the submitted order', () => ({ items: [userGroup('tg_def', 'Default', 0, true), userGroup('tg_a', 'Alpha', 1), userGroup('tg_b', 'Beta', 2)], total: 3 })],
    ['a null persisted id', () => ({ items: [userGroup('tg_def', 'Default', 0, true), userGroup('tg_b', 'Beta', 1), userGroup(null, 'Alpha', 2)], total: 3 })],
    ['duplicate ids', () => ({ items: [userGroup('tg_def', 'Default', 0, true), userGroup('tg_b', 'Beta', 1), userGroup('tg_b', 'Beta', 2)], total: 3 })],
    ['no default group', () => ({ items: [userGroup('tg_def', 'Default', 0, false), userGroup('tg_b', 'Beta', 1), userGroup('tg_a', 'Alpha', 2)], total: 3 })],
    ['a misleading total', () => ({ items: [userGroup('tg_def', 'Default', 0, true), userGroup('tg_b', 'Beta', 1), userGroup('tg_a', 'Alpha', 2)], total: 99 })],
    ['non-dense positions', () => ({ items: [userGroup('tg_def', 'Default', 0, true), userGroup('tg_b', 'Beta', 4), userGroup('tg_a', 'Alpha', 2)], total: 3 })],
  ] as const)('a 200 with %s is an error, never a successful optimistic reorder', async (_label, body) => {
    seedGrouped()
    h_.userOrderReply.mockImplementationOnce(() => jsonResponse(200, body()))
    const el = await mountAt('/tasks')
    ;(must(section(el, 'tg_b'), 'tasks-group-column-up') as HTMLButtonElement).click()
    await flush()
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    expect(text(el, 'tasks-groups-banner')).toBe('操作失败，请稍后重试')
    expect(text(el, 'tasks-groups-live')).toBe('')
  })

  it('synthetic-only, incomplete and shared-pending boards send no order write even when a control is forced enabled', async () => {
    let el = await mountAt('/tasks')
    const synthetic = must(section(el, ''), 'tasks-group-column-down') as HTMLButtonElement
    expect(synthetic.disabled).toBe(true)
    synthetic.disabled = false
    synthetic.click()
    await flush()
    expect(writes()).toEqual([])
    app?.unmount()

    seedGrouped()
    h_.userGroupsReply.mockImplementation(() => jsonResponse(200, { items: userGroups, total: 4 }))
    el = await mountAt('/tasks')
    const incomplete = must(section(el, 'tg_b'), 'tasks-group-column-up') as HTMLButtonElement
    expect(incomplete.disabled).toBe(true)
    incomplete.disabled = false
    incomplete.click()
    await flush()
    expect(writes()).toEqual([])
    app?.unmount()

    userGroups = [userGroup('tg_def', '默认分组', 0, true), userGroup('tg_a', 'Alpha', 1), userGroup('tg_b', 'Beta', 2)]
    const answer = deferred<Response>()
    h_.userCreateReply.mockImplementationOnce(() => answer.promise)
    el = await mountAt('/tasks')
    await createGroup(el, 'Sprint')
    const pending = must(section(el, 'tg_b'), 'tasks-group-column-up') as HTMLButtonElement
    pending.disabled = false
    pending.click()
    await flush()
    expect(writes()).toEqual(['POST /api/task-groups {"name":"Sprint"}'])
    answer.resolve(applyCreate(userGroups, 'user', '{"name":"Sprint"}'))
    await flush()
  })
})

describe('C8 — automatic board refresh safety', () => {
  beforeEach(() => {
    vi.useFakeTimers()
  })

  it('hands one refresh timer back and forth between the board and the empty personal list', async () => {
    const el = await mountAt('/tasks')
    assigned = []
    await vi.advanceTimersByTimeAsync(30_000)
    must(el, 'tasks-list-empty')
    expect(vi.getTimerCount()).toBe(1)
    const search = must(el, 'tasks-search-input')
    search.focus()
    h_.tasksReply.mockResolvedValueOnce(jsonResponse(503, {}))
    await click(el, 'tasks-list-refresh')
    must(el, 'tasks-list-empty')
    expect(document.activeElement).toBe(search)
    h_.tasksReply.mockResolvedValueOnce(jsonResponse(503, {}))
    await vi.advanceTimersByTimeAsync(30_000)
    must(el, 'tasks-list-empty')
    expect(document.activeElement).toBe(search)
    window.dispatchEvent(new Event('focus'))
    await flush()
    assigned = [row('new')]
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(reads(ASSIGNED)).toBe(6)
    expect(board(el)?.textContent).toContain('Title-new')
    expect(shown(el, 'tasks-list-refresh')).toBeNull()
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(30_000)
    expect(reads(ASSIGNED)).toBe(7)
    expect(reads(USER_GROUPS)).toBe(4)
  })

  it('moves focus from the empty refresh button to the one of the board', async () => {
    assigned = []
    const el = await mountAt('/tasks')
    must(el, 'tasks-list-refresh').focus()
    assigned = [row('new')]
    await vi.advanceTimersByTimeAsync(30_000)
    expect(board(el)?.textContent).toContain('Title-new')
    expect(document.activeElement).toBe(must(el, 'tasks-groups-refresh'))
  })

  it('keeps refreshing an empty search even while the old query is in flight', async () => {
    assigned = []
    const el = await mountAt('/tasks')
    const late = deferred<Response>()
    h_.tasksReply.mockReturnValueOnce(late.promise)
    window.dispatchEvent(new Event('focus'))
    document.dispatchEvent(new Event('visibilitychange'))
    await flush()
    expect(reads(ASSIGNED)).toBe(2)
    await typeInto(must(el, 'tasks-search-input'), 'fresh')
    await vi.advanceTimersByTimeAsync(TASK_SEARCH_DEBOUNCE_MS)
    must(el, 'tasks-list-empty')
    must(el, 'tasks-list-refresh')
    assigned = [row('fresh')]
    await vi.advanceTimersByTimeAsync(30_000)
    expect(h_.tasksReply).toHaveBeenCalledTimes(4)
    expect(h_.tasksReply.mock.calls[3][2].get('q')).toBe('fresh')
    late.resolve(page([row('old')], ''))
    await flush()
    expect(board(el)?.textContent).toContain('Title-fresh')
    expect(el.textContent).not.toContain('Title-old')
  })

  it.each(['account', 'org', 'detail'])('drops a late empty-list read on %s change and cleans up on unmount', async (change) => {
    const token = (sub: string, tenantId: string) => `x.${btoa(JSON.stringify({ sub, tenantId }))}.x`
    localStorage.setItem('auth_token', token('a', 'one'))
    try {
      assigned = []
      const el = await mountAt('/tasks')
      const late = deferred<Response>()
      h_.tasksReply.mockReturnValueOnce(late.promise)
      await vi.advanceTimersByTimeAsync(30_000)
      expect(reads(ASSIGNED)).toBe(2)
      if (change === 'detail') {
        await go('/tasks/t1')
        await vi.advanceTimersByTimeAsync(30_000)
        expect(reads(ASSIGNED)).toBe(2)
      } else {
        localStorage.setItem('auth_token', change === 'org' ? token('a', 'two') : token('b', 'one'))
        window.dispatchEvent(new Event('storage'))
        await flush()
        expect(reads(ASSIGNED)).toBe(3)
      }
      late.resolve(jsonResponse(200, { degraded: true, reason: 'org_missing' }))
      await flush()
      if (change === 'detail') await go('/tasks')
      must(el, 'tasks-list-empty')
      app!.unmount()
      app = null
      expect(vi.getTimerCount()).toBe(0)
      window.dispatchEvent(new Event('focus'))
      document.dispatchEvent(new Event('visibilitychange'))
      await flush()
      expect(reads(ASSIGNED)).toBe(3)
    } finally {
      localStorage.removeItem('auth_token')
    }
  })

  it('does not read while hidden and refreshes once when visible again', async () => {
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden')
    try {
      await mountAt('/tasks')
      await vi.advanceTimersByTimeAsync(30_000)
      window.dispatchEvent(new Event('focus'))
      await flush()
      expect(reads(ASSIGNED)).toBe(1)
      expect(reads(USER_GROUPS)).toBe(1)
      visibility.mockReturnValue('visible')
      document.dispatchEvent(new Event('visibilitychange'))
      await flush()
      expect(reads(ASSIGNED)).toBe(2)
      expect(reads(USER_GROUPS)).toBe(2)
    } finally {
      visibility.mockRestore()
    }
  })

  it('refreshes a visible first-page board with changes made elsewhere and keeps manual refresh available', async () => {
    seedGrouped()
    const el = await mountAt('/tasks')
    userGroups = [userGroup('tg_def', '默认分组', 0, true), userGroup('tg_b', 'Beta', 1), userGroup('tg_a', 'Alpha', 2)]
    assigned = assigned.map((item) => item.id === 't1' ? { ...item, title: 'Changed elsewhere' } : item)
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    expect(sections(el).map((group) => group.id)).toEqual(['tg_def', 'tg_b', 'tg_a'])
    expect(el.textContent).toContain('Changed elsewhere')
    expect(reads(ASSIGNED)).toBe(2)
    await click(el, 'tasks-groups-refresh')
    expect(reads(ASSIGNED)).toBe(3)
  })

  it.each(['stay', 'search', 'left during load'] as const)('hands flat refresh to the board after automatic recovery (%s)', async (move) => {
    h_.isZh = false
    h_.userGroupsReply.mockResolvedValueOnce(jsonResponse(500, {}))
    const el = await mountAt('/tasks')
    const retry = must(el, 'tasks-groups-refresh')
    const groups = deferred<Response>()
    h_.userGroupsReply.mockReturnValueOnce(groups.promise)
    retry.focus()
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(document.activeElement).toBe(retry)
    const search = must(el, 'tasks-search-input')
    if (move !== 'stay') search.focus()
    if (move === 'left during load') search.blur()
    groups.resolve(page(userGroups, ''))
    await flush()
    const refresh = must(board(el)!, 'tasks-groups-refresh')
    expect(refresh.textContent).toBe('Refresh')
    expect(document.activeElement).toBe(move === 'stay' ? refresh : move === 'search' ? search : document.body)
  })

  it('applies items-404 then list-404 as one revoke: stale title, rename, activity, manager controls, picker and board all retire', async () => {
    const el = await mountAt('/task-lists/tl_1')
    const items = deferred<Response>()
    const list = deferred<Response>()
    h_.itemsReply.mockImplementationOnce(() => items.promise)
    h_.listReply.mockImplementationOnce(() => list.promise)
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    items.resolve(NOT_FOUND())
    await flush()
    expect(text(el, 'tasks-list-detail-title')).toBe('Groceries')
    list.resolve(NOT_FOUND())
    await flush()
    must(el, 'tasks-list-detail-not-found')
    expect(text(el, 'tasks-list-detail-title')).toBe('任务清单')
    expect(board(el)).toBeNull()
    for (const testid of [
      'tasks-list-detail-rename',
      'tasks-list-detail-events-toggle',
      'tasks-list-detail-pick-task',
      'list-create-form',
    ]) expect(shown(el, testid), testid).toBeNull()
    expect(reads(listItemsRead())).toBe(2)
  })

  it('simultaneous offline failures retain the last good list, board, create/add drafts and picker; focus retries with newer data', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(must(el, 'list-create-title'), 'Unsaved create draft')
    await typeInto(must(el, 'tasks-list-detail-add-task-input'), 'Unsaved add draft')
    await click(el, 'tasks-list-detail-pick-task')
    must(el, 'task-picker')
    h_.listReply.mockImplementationOnce(() => jsonResponse(503, {}))
    h_.itemsReply.mockImplementationOnce(() => jsonResponse(503, {}))
    h_.listGroupsReply.mockImplementationOnce(() => jsonResponse(503, {}))
    h_.listPlacementsReply.mockImplementationOnce(() => jsonResponse(503, {}))
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    expect(text(el, 'tasks-list-detail-title')).toBe('Groceries')
    expect(board(el)).not.toBeNull()
    expect((must(el, 'list-create-title') as HTMLInputElement).value).toBe('Unsaved create draft')
    expect((must(el, 'tasks-list-detail-add-task-input') as HTMLInputElement).value).toBe('Unsaved add draft')
    must(el, 'task-picker')
    expect(shown(el, 'tasks-list-detail-items-unavailable')).toBeNull()

    lists.tl_1 = { ...lists.tl_1, name: 'Fresh after retry' }
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(text(el, 'tasks-list-detail-title')).toBe('Fresh after retry')
    expect((must(el, 'list-create-title') as HTMLInputElement).value).toBe('Unsaved create draft')
    expect((must(el, 'tasks-list-detail-add-task-input') as HTMLInputElement).value).toBe('Unsaved add draft')
    must(el, 'task-picker')
  })

  it('retires a remove confirmation when its target disappears from a successful complete items read, without clearing other drafts', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(must(el, 'tasks-list-detail-add-task-input'), 'keep-this-draft')
    await clickIn(el, 't2', 'tasks-list-detail-item-remove')
    must(el, 'tasks-list-detail-item-remove-confirm')
    listRows.tl_1 = listRows.tl_1.filter((item) => item.id !== 't2')
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    expect(shown(el, 'tasks-list-detail-item-remove-confirm')).toBeNull()
    expect(shown(el, 'tasks-list-detail-item-remove')).not.toBeNull()
    expect((must(el, 'tasks-list-detail-add-task-input') as HTMLInputElement).value).toBe('keep-this-draft')
    expect(must(el, 'tasks-list-detail').getAttribute('aria-busy')).toBe('false')

    listRows.tl_1 = [...listRows.tl_1, row('t2')]
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(shown(el, 'tasks-list-detail-item-remove-confirm')).toBeNull()
    expect((must(el, 'tasks-list-detail-add-task-input') as HTMLInputElement).value).toBe('keep-this-draft')
  })

  it('invalidates a snapshot that was already running when confirmation and picker opened, then applies downgrade without revival on restoration', async () => {
    const el = await mountAt('/task-lists/tl_1')
    const staleList = deferred<Response>()
    h_.listReply.mockImplementationOnce(() => staleList.promise)
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    await clickIn(el, 't2', 'tasks-list-detail-item-remove')
    await click(el, 'tasks-list-detail-pick-task')
    staleList.resolve(jsonResponse(200, listBody('tl_1', { name: 'Stale owner response', myRole: 'owner' })))
    await flush()
    expect(text(el, 'tasks-list-detail-title')).toBe('Groceries')
    must(el, 'tasks-list-detail-item-remove-confirm')
    must(el, 'task-picker')

    lists.tl_1 = listBody('tl_1', { myRole: 'read', createdBy: 'u9', ownerId: 'u9' })
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(shown(el, 'tasks-list-detail-item-remove-confirm')).toBeNull()
    expect(shown(el, 'task-picker')).toBeNull()
    lists.tl_1 = listBody('tl_1', { myRole: 'owner' })
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(shown(el, 'tasks-list-detail-item-remove-confirm')).toBeNull()
    expect(shown(el, 'task-picker')).toBeNull()
  })

  it('losing manage closes confirmation and picker without reviving them when edit returns, and preserves unrelated drafts', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(must(el, 'tasks-list-detail-add-task-input'), 'keep-this-draft')
    await clickIn(el, 't2', 'tasks-list-detail-item-remove')
    await click(el, 'tasks-list-detail-pick-task')
    must(el, 'tasks-list-detail-item-remove-confirm')
    must(el, 'task-picker')
    lists.tl_1 = listBody('tl_1', { myRole: 'read', createdBy: 'u9', ownerId: 'u9' })
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    expect(shown(el, 'tasks-list-detail-item-remove-confirm')).toBeNull()
    expect(shown(el, 'task-picker')).toBeNull()
    expect(shown(el, 'tasks-list-detail-pick-task')).toBeNull()

    lists.tl_1 = listBody('tl_1', { myRole: 'owner' })
    window.dispatchEvent(new Event('focus'))
    await flush()
    must(el, 'tasks-list-detail-pick-task')
    expect(shown(el, 'tasks-list-detail-item-remove-confirm')).toBeNull()
    expect(shown(el, 'task-picker')).toBeNull()
    expect((must(el, 'tasks-list-detail-add-task-input') as HTMLInputElement).value).toBe('keep-this-draft')
    expect(must(el, 'tasks-list-detail').getAttribute('aria-busy')).toBe('false')
  })

  it.each(['items', 'groups', 'placements'] as const)('personal automatic %s failure retains the previous successful board and a later focus retries', async (source) => {
    seedGrouped()
    const el = await mountAt('/tasks')
    const reply = source === 'items' ? h_.tasksReply : source === 'groups' ? h_.userGroupsReply : h_.userPlacementsReply
    reply.mockImplementationOnce(() => jsonResponse(503, {}))
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    expect(board(el)).not.toBeNull()
    expect(shown(el, 'tasks-groups-unavailable')).toBeNull()
    expect(shown(el, 'tasks-list-error')).toBeNull()

    userGroups = [userGroup('tg_def', '默认分组', 0, true), userGroup('tg_b', 'Beta', 1), userGroup('tg_a', 'Alpha', 2)]
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(sections(el).map((group) => group.id)).toEqual(['tg_def', 'tg_b', 'tg_a'])
  })

  it.each(['org_missing', 'forbidden'] as const)('clears expanded personal rows on a %s group read', async (reason) => {
    h_.tasksReply.mockImplementationOnce(() => jsonResponse(200, { items: assigned, total: 5 }))
    const el = await mountAt('/tasks')
    h_.tasksReply.mockImplementationOnce(() => jsonResponse(200, { items: [row('t5')], total: 5 }))
    await click(el, 'tasks-list-load-more')
    expect(rowOrder(el, 'tasks-list-item')).toHaveLength(5)
    if (reason === 'org_missing') {
      h_.userGroupsReply.mockImplementationOnce(() => jsonResponse(200, { items: [], degraded: true, reason }))
    } else {
      h_.userPlacementsReply.mockImplementationOnce(() => jsonResponse(403, {}))
    }
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(rowOrder(el, 'tasks-list-item')).toEqual([])
    must(el, reason === 'org_missing' ? 'tasks-view-org-missing' : 'tasks-list-error')
    expect(writes()).toEqual([])
  })

  it.each(['role', 'item', 'replacement'] as const)('honors lost %s even if the simultaneous placement read fails', async (reason) => {
    const el = await mountAt('/task-lists/tl_1')
    await clickIn(el, 't2', 'tasks-list-detail-item-remove')
    must(el, 'tasks-list-detail-item-remove-confirm')
    if (reason === 'role') {
      await click(el, 'tasks-list-detail-pick-task')
      lists.tl_1 = listBody('tl_1', { myRole: 'read', createdBy: 'u9', ownerId: 'u9' })
    } else {
      listRows.tl_1 = listRows.tl_1.filter((item) => item.id !== 't2')
      if (reason === 'replacement') listRows.tl_1.push(row('replacement'))
    }
    h_.listPlacementsReply.mockImplementationOnce(() => jsonResponse(503, {}))
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(shown(el, 'tasks-list-detail-item-remove-confirm')).toBeNull()
    if (reason === 'role') {
      expect(shown(el, 'task-picker')).toBeNull()
      expect(shown(el, 'tasks-list-detail-pick-task')).toBeNull()
      lists.tl_1 = listBody('tl_1', { myRole: 'owner' })
    } else {
      expect(rowOrder(el, 'tasks-list-detail-item')).not.toContain('t2')
      listRows.tl_1 = [...listRows.tl_1, row('t2')]
    }
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(shown(el, 'tasks-list-detail-item-remove-confirm')).toBeNull()
    expect(shown(el, 'task-picker')).toBeNull()
    expect(writes()).toEqual([])
  })

  it('personal automatic org_missing still clears the board for org guidance', async () => {
    seedGrouped()
    const el = await mountAt('/tasks')
    h_.tasksReply.mockImplementationOnce(() => jsonResponse(200, { items: [], degraded: true, reason: 'org_missing' }))
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    must(el, 'tasks-view-org-missing')
    expect(board(el)).toBeNull()
  })

  it('a draft started during an automatic read supersedes its response and remains intact', async () => {
    seedGrouped()
    const el = await mountAt('/tasks')
    const late = deferred<Response>()
    h_.userGroupsReply.mockImplementationOnce(() => late.promise)
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    expect(reads(USER_GROUPS)).toBe(2)
    await typeInto(must(el, 'tasks-groups-create-input'), 'Draft during refresh')
    late.resolve(jsonResponse(503, {}))
    await flush()
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    expect((must(el, 'tasks-groups-create-input') as HTMLInputElement).value).toBe('Draft during refresh')
    expect(shown(el, 'tasks-groups-unavailable')).toBeNull()
  })

  it('a drag started during an automatic read supersedes its response and can still drop afterwards', async () => {
    seedGrouped()
    const el = await mountAt('/tasks')
    const late = deferred<Response>()
    h_.userGroupsReply.mockImplementationOnce(() => late.promise)
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    const handle = inRow(el, 't2', 'tasks-group-drag-handle')
    handle.dispatchEvent(dragEvent('dragstart'))
    late.resolve(jsonResponse(200, { items: [userGroup('tg_def', '默认分组', 0, true)], total: 1 }))
    await flush()
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    rowOf(el, 't6').dispatchEvent(dragEvent('drop', 1))
    handle.dispatchEvent(dragEvent('dragend'))
    await flush()
    expect(writes()).toEqual(['PUT /api/task-groups/items/t2 {"groupId":null,"position":2,"expectedGroupId":null}'])
    expect(layout(el)[0]).toEqual(['tg_def', ['t5', 't6', 't2'], ['t3']])
  })

  it('a late automatic failure cannot replace a newer manual refresh result', async () => {
    seedGrouped()
    const el = await mountAt('/tasks')
    const late = deferred<Response>()
    h_.tasksReply.mockImplementationOnce(() => late.promise)
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    expect(reads(ASSIGNED)).toBe(2)
    await click(el, 'tasks-groups-refresh')
    expect(reads(ASSIGNED)).toBe(3)
    late.resolve(jsonResponse(500, {}))
    await flush()
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    expect(shown(el, 'tasks-list-error')).toBeNull()
  })

  it('does not interrupt Load More or collapse expanded rows on timer; the first-page manual reload still works', async () => {
    const el = await mountAt('/tasks')
    h_.tasksReply.mockImplementation(() => jsonResponse(200, { items: assigned, total: 105 }))
    window.dispatchEvent(new Event('focus'))
    await flush()
    const nextPage = ASSIGNED + '&limit=100&offset=4'
    const more = deferred<Response>()
    h_.tasksReply.mockImplementationOnce(() => more.promise)
    ;(must(el, 'tasks-list-load-more') as HTMLButtonElement).click()
    await flush()
    expect([reads(ASSIGNED), reads(nextPage)]).toEqual([2, 1])
    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    expect([reads(ASSIGNED), reads(nextPage)]).toEqual([2, 1])
    more.resolve(jsonResponse(200, { items: [row('t5')], total: 105 }))
    await flush()
    expect(rowOrder(el, 'tasks-list-item')).toEqual(['t1', 't2', 't3', 't4', 't5'])

    await vi.advanceTimersByTimeAsync(30_000)
    await flush()
    expect([reads(ASSIGNED), reads(nextPage)]).toEqual([2, 1])
    expect(rowOrder(el, 'tasks-list-item')).toEqual(['t1', 't2', 't3', 't4', 't5'])
    await click(el, 'tasks-groups-refresh')
    expect([reads(ASSIGNED), reads(nextPage)]).toEqual([3, 1])
    expect(rowOrder(el, 'tasks-list-item')).toEqual(['t1', 't2', 't3', 't4'])
  })

  it.each(['groups', 'placements'] as const)('keeps the newer automatic layout when the initial %s read resolves late', async (source) => {
    const initial = deferred<Response>()
    const reply = source === 'groups' ? h_.listGroupsReply : h_.listPlacementsReply
    const stale = source === 'groups' ? listGroups.tl_1 : listPlacements.tl_1
    reply.mockImplementationOnce(() => initial.promise)
    const el = await mountAt('/task-lists/tl_1')
    expect(rowOrder(el, 'tasks-list-detail-item')).toEqual(['t1', 't2', 't3'])
    expect(board(el)).toBeNull()

    listGroups.tl_1 = [listGroup('tg_x', 'Doing', 0), listGroup('tg_l1', '默认分组', 1, true)]
    listPlacements.tl_1 = [at('tg_x', 't1', 0), at('tg_x', 't3', 1)]
    window.dispatchEvent(new Event('focus'))
    await flush()
    const fresh = [['tg_x', ['t1', 't3'], []], ['tg_l1', [], ['t2']]]
    expect(layout(el)).toEqual(fresh)

    initial.resolve(jsonResponse(200, { items: stale, total: stale.length }))
    await flush()
    expect(layout(el)).toEqual(fresh)
    expect(writes()).toEqual([])
  })

  it('keeps the pending first read usable when an automatic snapshot is incomplete', async () => {
    const initial = deferred<Response>()
    h_.listGroupsReply.mockImplementationOnce(() => initial.promise)
    const el = await mountAt('/task-lists/tl_1')
    h_.listPlacementsReply.mockImplementationOnce(() => jsonResponse(503, {}))
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(reads(listGroupsRead())).toBe(2)
    expect(board(el)).toBeNull()

    initial.resolve(jsonResponse(200, { items: listGroups.tl_1, total: 2 }))
    await flush()
    expect(layout(el)).toEqual([['tg_l1', [], ['t1', 't2']], ['tg_x', ['t3'], []]])
    expect(writes()).toEqual([])
  })

  it('retains the Load More failure message when an automatic read also fails', async () => {
    h_.tasksReply.mockImplementationOnce(() => jsonResponse(200, { items: assigned, total: 5 }))
    const el = await mountAt('/tasks')
    h_.tasksReply.mockImplementation(() => jsonResponse(503, {}))
    await click(el, 'tasks-list-load-more')
    must(el, 'tasks-list-load-more-error')
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(reads(ASSIGNED)).toBe(2)
    must(el, 'tasks-list-load-more-error')
    expect(disabled(must(el, 'tasks-list-load-more'))).toBe(false)
    expect(writes()).toEqual([])
  })

  it('lets Load More win over a pending focus refresh and keeps manual refresh unchanged', async () => {
    h_.tasksReply.mockImplementationOnce(() => jsonResponse(200, { items: assigned, total: 5 }))
    const el = await mountAt('/tasks')
    must(el, 'tasks-list-load-more')

    const automatic = deferred<Response>()
    h_.tasksReply.mockImplementationOnce(() => automatic.promise)
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(reads(ASSIGNED)).toBe(2)
    const loadMore = must(el, 'tasks-list-load-more') as HTMLButtonElement
    expect(loadMore.disabled).toBe(false)

    const nextPage = ASSIGNED + '&limit=100&offset=4'
    h_.tasksReply.mockImplementationOnce(() => jsonResponse(200, { items: [row('t5')], total: 5 }))
    loadMore.click()
    loadMore.click()
    await flush()
    expect(reads(nextPage)).toBe(1)
    expect(rowOrder(el, 'tasks-list-item')).toEqual(['t1', 't2', 't3', 't4', 't5'])

    automatic.resolve(jsonResponse(200, { items: assigned, total: 5 }))
    await flush()
    expect(rowOrder(el, 'tasks-list-item')).toEqual(['t1', 't2', 't3', 't4', 't5'])

    h_.tasksReply.mockImplementation(() => jsonResponse(200, { items: assigned, total: 5 }))
    await click(el, 'tasks-groups-refresh')
    expect([reads(ASSIGNED), reads(nextPage)]).toEqual([3, 1])
    expect(rowOrder(el, 'tasks-list-item')).toEqual(['t1', 't2', 't3', 't4'])
    expect(disabled(must(el, 'tasks-list-load-more'))).toBe(false)
    expect(writes()).toEqual([])
  })
})

describe('/tasks — refresh', () => {
  beforeEach(() => {
    seedGrouped()
  })

  it('reads the rows, the groups and the placements again, holding the controls until they are back', async () => {
    const el = await mountAt('/tasks')
    const placements = deferred<Response>()
    h_.userPlacementsReply.mockImplementationOnce(() => placements.promise)
    userPlacements.splice(0, userPlacements.length, at('tg_def', 't2', 0))
    await click(el, 'tasks-groups-refresh')
    expect(reads(ASSIGNED)).toBe(2)
    expect(reads(USER_GROUPS)).toBe(2)
    expect(reads(USER_PLACEMENTS)).toBe(2)
    expect(boardControlsEnabled(el).every((enabled) => !enabled)).toBe(true)
    placements.resolve(placementsPage(userPlacements, assigned, 'offset=0'))
    await flush()
    expect(layout(el)[0]).toEqual(['tg_def', ['t2'], ['t1', 't3', 't4', 't5', 't6']])
    expect(disabled(must(el, 'tasks-groups-refresh'))).toBe(false)
    expect(writes()).toEqual([])
  })
})

describe('/tasks — a refresh whose row read reports no org', () => {
  it('shows the org guidance block', async () => {
    seedGrouped()
    let assignedReads = 0
    h_.tasksReply.mockImplementation(() => {
      assignedReads += 1
      return assignedReads === 2
        ? jsonResponse(200, { items: [], degraded: true, reason: 'org_missing' })
        : jsonResponse(200, { items: assigned, total: assigned.length })
    })
    const el = await mountAt('/tasks')
    await click(el, 'tasks-groups-refresh')
    expect(assignedReads).toBe(2)
    expect(text(el, 'tasks-view-org-missing')).toBe('请先选择一个组织后再查看任务')
    expect(shown(el, 'tasks-list-error')).toBeNull()
  })
})

describe('/tasks — the row actions stay the page\'s', () => {
  it('complete on a board row: the page\'s complete, then the list and its groups are read again', async () => {
    seedGrouped()
    // An "any" mode row: an "all" mode row offers its complete on the task detail instead.
    assigned = assigned.map((item) => (item.id === 't2' ? { ...item, completion_mode: 'any' } : item))
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-complete-button')
    expect(writes()).toEqual(['POST /api/tasks/t2/complete {"wholeTaskConfirmed":false}'])
    expect(h_.notifyTasksChanged).toHaveBeenCalledTimes(1)
    expect(reads(ASSIGNED)).toBe(2)
    expect(reads(USER_GROUPS)).toBe(2)
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
  })

  it('an "all" mode board row has no complete or reopen of its own: it links to the task detail, and nothing is written', async () => {
    seedGrouped()
    assigned = assigned.map((item) => (item.id === 't3' ? { ...item, status: 'done' } : item))
    const el = await mountAt('/tasks')
    const toComplete = inRow(el, 't2', 'tasks-row-detail-action')
    expect(toComplete.tagName).toBe('A')
    expect(toComplete.getAttribute('href')).toBe('/tasks/t2')
    expect(toComplete.textContent).toBe('在任务详情中完成')
    const toReopen = inRow(el, 't3', 'tasks-row-detail-action')
    expect(toReopen.getAttribute('href')).toBe('/tasks/t3')
    expect(toReopen.textContent).toBe('在任务详情中重启')
    expect(shownAll(el, 'tasks-complete-button')).toEqual([])
    expect(shownAll(el, 'tasks-reopen-button')).toEqual([])
    expect(writes()).toEqual([])
  })
})

describe('/tasks — answers that land after the board left', () => {
  beforeEach(() => {
    seedGrouped()
  })

  it('a move answered after the view changed reads nothing; back on the assigned view a fresh board is usable', async () => {
    const answer = deferred<Response>()
    h_.userPlaceReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-move-up')
    await click(el, 'tasks-view-switch-following')
    const before = calls().length
    answer.resolve(applyPlace(userGroups, userPlacements, assigned, 't2', '{"groupId":null,"position":0}'))
    await flush()
    expect(calls().slice(before)).toEqual([])
    await click(el, 'tasks-view-switch-assigned')
    expect(reads(USER_GROUPS)).toBe(2)
    expect(moveState(el, 't6').up).toBe(true)
    expect(shown(el, 'tasks-groups-banner')).toBeNull()
  })

  it('a move answered after leaving to a task page reads nothing at all', async () => {
    const answer = deferred<Response>()
    h_.userPlaceReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/tasks')
    await clickIn(el, 't2', 'tasks-group-move-up')
    await go('/tasks/t1')
    const before = calls().length
    answer.resolve(NOT_FOUND())
    await flush()
    expect(calls().slice(before)).toEqual([])
  })

  it('a create answered after the view changed reads nothing', async () => {
    const answer = deferred<Response>()
    h_.userCreateReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/tasks')
    await createGroup(el, 'Sprint')
    await click(el, 'tasks-view-switch-following')
    const before = calls().length
    answer.resolve(applyCreate(userGroups, 'user', '{"name":"Sprint"}'))
    await flush()
    expect(calls().slice(before)).toEqual([])
  })

  it('a rename answered after the view changed reads nothing', async () => {
    const answer = deferred<Response>()
    h_.userRenameReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/tasks')
    await click(section(el, 'tg_a'), 'tasks-group-rename')
    await typeInto(must(el, 'tasks-group-rename-input'), 'Alpha 2')
    await submit(must(el, 'tasks-group-rename-form'))
    await click(el, 'tasks-view-switch-following')
    const before = calls().length
    answer.resolve(applyRename(userGroups, 'tg_a', '{"name":"Alpha 2"}'))
    await flush()
    expect(calls().slice(before)).toEqual([])
  })

  it('a delete answered after the view changed reads nothing', async () => {
    const answer = deferred<Response>()
    h_.userDeleteReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/tasks')
    await click(section(el, 'tg_a'), 'tasks-group-delete')
    await click(section(el, 'tg_a'), 'tasks-group-delete-confirm-yes')
    await click(el, 'tasks-view-switch-following')
    const before = calls().length
    answer.resolve(applyDelete(userGroups, userPlacements, 'tg_a'))
    await flush()
    expect(calls().slice(before)).toEqual([])
  })

  it("a refresh whose row read lands after the view changed does not paint the assigned rows under the new view", async () => {
    const late = deferred<Response>()
    let assignedReads = 0
    h_.tasksReply.mockImplementation((view: string) => {
      if (view === 'assigned') {
        assignedReads += 1
        return assignedReads === 2 ? late.promise : jsonResponse(200, { items: assigned, total: assigned.length })
      }
      return jsonResponse(200, { items: [row('t9', { title: 'Following Nine' })], total: 1 })
    })
    const el = await mountAt('/tasks')
    await click(el, 'tasks-groups-refresh')
    expect(assignedReads).toBe(2)
    await click(el, 'tasks-view-switch-following')
    const titles = (): Array<string | undefined> => shownAll(el, 'tasks-list-item-link').map((link) => link.textContent?.trim())
    expect(titles()).toEqual(['Following Nine'])
    late.resolve(jsonResponse(200, { items: assigned, total: assigned.length }))
    await flush()
    expect(titles()).toEqual(['Following Nine'])
  })
})

// ---------------------------------------------------------------------------------------------
// /task-lists/:id — the list scope
// ---------------------------------------------------------------------------------------------

/** Which of the page's own write controls are usable. */
function pageControls(el: HTMLElement): Record<string, boolean> {
  const usable = (testid: string): boolean => !disabled(must(el, testid))
  return {
    rename: usable('tasks-list-detail-rename'),
    archive: usable('tasks-list-detail-archive'),
    addTask: usable('tasks-list-detail-add-task-input'),
    pickTask: usable('tasks-list-detail-pick-task'),
    removeTask: shownAll(el, 'tasks-list-detail-item-remove').every((button) => !disabled(button)),
    members: usable('tasks-list-detail-members'),
  }
}

describe('/task-lists/:id — the reads', () => {
  it('the list, its items, its groups and its placements are all out before any answers', async () => {
    const list = deferred<Response>()
    const rows = deferred<Response>()
    const groups = deferred<Response>()
    const placements = deferred<Response>()
    h_.listReply.mockImplementation(() => list.promise)
    h_.itemsReply.mockImplementation(() => rows.promise)
    h_.listGroupsReply.mockImplementation(() => groups.promise)
    h_.listPlacementsReply.mockImplementation(() => placements.promise)
    const el = await mountAt('/task-lists/tl_1')
    expect(reads(listPath('tl_1', ''))).toBe(1)
    expect(reads(listItemsRead())).toBe(1)
    expect(reads(listGroupsRead())).toBe(1)
    expect(reads(listPlacementsRead())).toBe(1)
    list.resolve(jsonResponse(200, lists.tl_1))
    rows.resolve(page(listRows.tl_1, 'offset=0'))
    await flush()
    // The items show flat until the group reads are in.
    expect(rowOrder(el, 'tasks-list-detail-item')).toEqual(['t1', 't2', 't3'])
    must(el, 'tasks-list-detail-items')
    expect(board(el)).toBeNull()
    groups.resolve(page(listGroups.tl_1, 'offset=0'))
    placements.resolve(placementsPage(listPlacements.tl_1, listRows.tl_1, 'offset=0'))
    await flush()
    expect(board(el)?.getAttribute('data-scope')).toBe('list')
  })

  it('the board: the list\'s rows under their own ids, each row\'s content the page\'s', async () => {
    const el = await mountAt('/task-lists/tl_1')
    expect(layout(el)).toEqual([
      ['tg_l1', [], ['t1', 't2']],
      ['tg_x', ['t3'], []],
    ])
    expect(shown(el, 'tasks-list-detail-items')).toBeNull()
    expect(rowOrder(el, 'tasks-list-detail-item')).toEqual(['t1', 't2', 't3'])
    expect(shownAll(el, 'tasks-list-item')).toEqual([])
    expect(shownAll(el, 'tasks-list-detail-item-link').map((link) => link.getAttribute('href'))).toEqual(['/tasks/t1', '/tasks/t2', '/tasks/t3'])
    expect(shownAll(el, 'tasks-list-detail-item-status').map((node) => node.textContent?.trim())).toEqual(['进行中', '已完成', '进行中'])
    expect(shownAll(el, 'tasks-list-detail-item-due')).toHaveLength(1)
    expect(shownAll(el, 'tasks-list-detail-item-remove')).toHaveLength(3)
  })

  it.each([
    ['the groups read fails', () => h_.listGroupsReply.mockImplementation(() => jsonResponse(500, {}))],
    ['the groups read is a 404', () => h_.listGroupsReply.mockImplementation(NOT_FOUND)],
    ['the placements read fails', () => h_.listPlacementsReply.mockImplementation(() => jsonResponse(500, {}))],
    ['the groups have no default group', () => {
      listGroups.tl_1 = [listGroup('tg_x', 'Doing', 1)]
    }],
  ] as const)('%s: the items flat with the notice; the page and its controls stay', async (_label, arrange) => {
    arrange()
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, 'tasks-groups-unavailable')).toBe('分组不可用')
    must(el, 'tasks-list-detail-items')
    expect(rowOrder(el, 'tasks-list-detail-item')).toEqual(['t1', 't2', 't3'])
    expect(board(el)).toBeNull()
    expect(pageControls(el)).toEqual({ rename: true, archive: true, addTask: true, pickTask: true, removeTask: true, members: true })
  })

  it('a groups read that reports no org: the org guidance block', async () => {
    h_.listGroupsReply.mockImplementation(() => jsonResponse(200, { items: [], degraded: true, reason: 'org_missing' }))
    const el = await mountAt('/task-lists/tl_1')
    must(el, 'tasks-view-org-missing')
  })

  it('a placements read that reports no org: the org guidance block', async () => {
    h_.listPlacementsReply.mockImplementation(() => jsonResponse(200, { items: [], degraded: true, reason: 'org_missing' }))
    const el = await mountAt('/task-lists/tl_1')
    must(el, 'tasks-view-org-missing')
  })

  it('an empty list still shows its groups, under the empty-state copy', async () => {
    listRows.tl_1 = []
    listPlacements.tl_1 = []
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, 'tasks-list-detail-items-empty')).toBe('清单中还没有任务')
    expect(layout(el)).toEqual([
      ['tg_l1', [], []],
      ['tg_x', [], []],
    ])
    must(el, 'tasks-groups-create-form')
  })

  it.each([
    ['the items read', () => h_.itemsReply.mockImplementation((_id: string, query: string) => {
      const offset = Number(new URLSearchParams(query).get('offset'))
      return jsonResponse(200, { items: offset === 0 ? listRows.tl_1 : [], total: 9 })
    })],
    ['the placements read', () => h_.listPlacementsReply.mockImplementation((_id: string, query: string) => {
      const offset = Number(new URLSearchParams(query).get('offset'))
      return jsonResponse(200, { items: offset === 0 ? [at('tg_x', 't3', 0)] : [], total: 9 })
    })],
    ['the groups read', () => h_.listGroupsReply.mockImplementation(() => jsonResponse(200, { items: listGroups.tl_1, total: 3 }))],
  ] as const)('%s cut short: the board shows, the moves are off with the notice, the group forms stay', async (_label, arrange) => {
    arrange()
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, 'tasks-groups-reorder-off')).toBe('部分任务未显示，排序已停用')
    expect(moveState(el, 't3')).toEqual({ up: false, down: false, join: null, select: false })
    expect(moveState(el, 't1').join).toBe(false)
    expect(handles(el).every((value) => value === 'false')).toBe(true)
    expect(disabled(must(el, 'tasks-groups-create-input'))).toBe(false)
  })
})

describe('/task-lists/:id — filtered board', () => {
  beforeEach(() => {
    listRows.tl_1 = [
      row('t1', { title: 'Keep one' }), row('t2', { status: 'done' }),
      row('t3', { title: 'Keep three' }), row('t4', { status: 'done' }),
    ]
    listPlacements.tl_1 = ['t1', 't2', 't3'].map((id, index) => at('tg_x', id, index))
  })

  it('keeps hidden placements and disables dragging while filtering by assignee', async () => {
    const person = { userId: 'u1', name: 'Alex', completedAt: null }
    listRows.tl_1 = [row('t1', { assignees: [person] }), row('t2', { assignees: [] }), row('t3', { assignees: [person] })]
    const el = await mountAt('/task-lists/tl_1')
    const select = must(el, 'tasks-list-detail-assignee') as HTMLSelectElement
    select.value = 'u1'
    select.dispatchEvent(new Event('change'))
    await flush()
    expect(layout(el)[1]).toEqual(['tg_x', ['t1', 't3'], []])
    expect(handles(el)).toEqual(['false', 'false'])
    expect(moveState(el, 't1').down).toBe(true)
    await drag(el, 't3', { row: 't1' })
    expect(writes()).toEqual([])
  })

  it('blocks drag sorting under the overdue filter and restores it on clear', async () => {
    const old = { due_date: '2000-01-01', due_time: null, time_zone: 'UTC' }
    listRows.tl_1 = [row('t1', old), row('t2'), row('t3', old)]
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-summary-overdue')
    expect(handles(el)).toEqual(['false', 'false'])
    await drag(el, 't3', { row: 't1' })
    expect(writes()).toEqual([])
    await click(el, 'tasks-list-detail-clear-filters')
    expect(handles(el)).toEqual(['true', 'true', 'true'])
  })

  it.each(['status', 'title'])('counts hidden placed and unsorted rows and moves past a hidden position under a %s filter', async (filter) => {
    const el = await mountAt('/task-lists/tl_1')
    const before = calls().length
    if (filter === 'status') {
      const status = must(el, 'tasks-list-detail-status') as HTMLSelectElement
      status.value = 'open'
      status.dispatchEvent(new Event('change'))
      await flush()
    } else {
      await typeInto(must(el, 'tasks-list-detail-search'), 'keep')
    }
    expect(calls()).toHaveLength(before)
    expect(layout(el)).toEqual([['tg_l1', [], []], ['tg_x', ['t1', 't3'], []]])
    expect(shownAll(el, 'tasks-groups-hidden-by-filter')).toHaveLength(1)
    expect(text(el, 'tasks-groups-hidden-by-filter')).toBe('另有 2 项不在当前筛选结果中')
    inRow(el, 't1', 'tasks-group-move-down').focus()
    await clickIn(el, 't1', 'tasks-group-move-down')
    expect(writes()).toEqual(['PUT /api/task-lists/tl_1/group-items/t1 {"groupId":"tg_x","position":2,"expectedGroupId":"tg_x"}'])
    expect(document.activeElement).toBe(inRow(el, 't1', 'tasks-group-move-to'))
    expect(layout(el)[1]).toEqual(['tg_x', ['t3', 't1'], []])

    await click(el, 'tasks-list-detail-clear-filters')
    expect(layout(el)).toEqual([['tg_l1', [], ['t4']], ['tg_x', ['t2', 't3', 't1'], []]])
    expect(shown(el, 'tasks-groups-hidden-by-filter')).toBeNull()
  })

  it('filters flat rows while groups are unavailable and keeps the query on recovery', async () => {
    h_.listGroupsReply.mockResolvedValueOnce(jsonResponse(503, {}))
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(must(el, 'tasks-list-detail-search'), 'keep')
    expect(rowOrder(el, 'tasks-list-detail-item')).toEqual(['t1', 't3'])
    expect(text(el, 'tasks-groups-hidden-by-filter')).toBe('另有 2 项不在当前筛选结果中')
    must(el, 'tasks-groups-unavailable')
    await click(el, 'tasks-groups-refresh')
    expect(layout(el)).toEqual([['tg_l1', [], []], ['tg_x', ['t1', 't3'], []]])
  })

  it.each(['missing row', 'truncated items'])('keeps moves disabled under a filter with %s', async (reason) => {
    if (reason === 'missing row') {
      h_.listPlacementsReply.mockReturnValueOnce(page([...listPlacements.tl_1, at('tg_x', 'missing', 3)], ''))
    } else {
      h_.itemsReply.mockReturnValueOnce(jsonResponse(200, { items: listRows.tl_1, total: 5 }))
        .mockReturnValueOnce(jsonResponse(200, { items: [], total: 5 }))
    }
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(must(el, 'tasks-list-detail-search'), 'keep')
    expect(layout(el)[1]).toEqual(['tg_x', ['t1', 't3'], []])
    must(el, 'tasks-groups-reorder-off')
    const down = inRow(el, 't1', 'tasks-group-move-down') as HTMLButtonElement
    expect(down.disabled).toBe(true)
    down.disabled = false
    await clickIn(el, 't1', 'tasks-group-move-down')
    expect(writes()).toEqual([])
  })
})

describe('phone list groups', () => {
  const organize = 'tasks-group-organize'
  const remove = 'tasks-list-detail-item-remove'
  const join = 'tasks-group-add-to-order'
  const select = 'tasks-group-move-to'
  let media: EventTarget & { matches: boolean }

  beforeEach(() => {
    media = Object.assign(new EventTarget(), { matches: true })
    vi.stubGlobal('matchMedia', () => media)
  })
  afterEach(() => { vi.unstubAllGlobals() })

  async function resize(narrow: boolean) {
    media.matches = narrow
    media.dispatchEvent(Object.assign(new Event('change'), { matches: narrow }))
    await flush()
  }

  it('organizes one group including its unsorted tail, leaving only title, status and due when closed', async () => {
    listRows.tl_1[0].subtask_progress = { done: 1, total: 3 }
    listPlacements.tl_1.push(at('tg_l1', 't2', 0))
    const el = await mountAt('/task-lists/tl_1')
    const group = section(el, 'tg_l1')
    const toggle = must(group, organize)
    expect(shownAll(el, organize)).toHaveLength(2)
    expect(toggle.textContent).toBe('整理')
    expect(toggle.getAttribute('aria-controls')).toBe(group.id)
    expect(group.id).toBeTruthy()
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(Array.from(rowOf(el, 't1').children, node => node.getAttribute('data-testid'))).toEqual([
      'tasks-list-detail-item-link', 'tasks-list-detail-item-status', 'tasks-list-detail-item-due',
    ])
    expect(el.querySelector('[data-task-id] :is(button, select, [draggable])')).toBeNull()
    await click(group, organize)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(shownAll(el, remove)).toHaveLength(2)
    expect(shownAll(el, select)).toHaveLength(2)
    must(rowOf(el, 't1'), 'task-subtask-progress')
    must(rowOf(el, 't1'), join)
    must(rowOf(el, 't2'), 'tasks-group-move-down')
    expect(shown(rowOf(el, 't3'), remove)).toBeNull()
    await clickIn(el, 't2', remove)
    expect(document.activeElement).toBe(inRow(el, 't2', remove + '-confirm-yes'))
    await clickIn(el, 't2', remove + '-confirm-cancel')
    expect(document.activeElement).toBe(inRow(el, 't2', remove))
    await click(group, organize)
    expect(document.activeElement).toBe(toggle)
    expect(el.querySelector('[data-task-id] :is(button, select, [draggable])')).toBeNull()
  })

  it('offers no organize button to readers on flat or grouped rows', async () => {
    for (const id of ['tl_1', 'tl_2']) lists[id] = listBody(id, { myRole: 'read', ownerId: 'u9', createdBy: 'u9' })
    h_.listGroupsReply.mockImplementationOnce(NOT_FOUND)
    const el = await mountAt('/task-lists/tl_1')
    must(el, 'tasks-list-detail-items')
    expect(shown(el, organize)).toBeNull()
    await go('/task-lists/tl_2')
    expect(board(el)).toBeTruthy()
    expect(shown(el, organize)).toBeNull()
  })

  it('keeps flat removal behind one toggle for editors', async () => {
    h_.isZh = false
    lists.tl_1 = listBody('tl_1', { myRole: 'edit', ownerId: 'u9' })
    h_.listGroupsReply.mockImplementationOnce(NOT_FOUND)
    const el = await mountAt('/task-lists/tl_1')
    expect(shown(el, remove)).toBeNull()
    expect(text(el, organize)).toBe('Organize')
    expect(must(el, organize).getAttribute('aria-controls')).toBe(must(el, 'tasks-list-detail-items').id)
    await click(el, organize)
    expect(shownAll(el, remove)).toHaveLength(3)
    await resize(false)
    expect(document.activeElement).toBe(inRow(el, 't1', remove))
  })

  it('keeps organize open when groups arrive during a flat removal that fails', async () => {
    const groups = deferred<Response>()
    const removal = deferred<Response>()
    h_.listGroupsReply.mockReturnValueOnce(groups.promise)
    h_.removeItemReply.mockReturnValueOnce(removal.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, organize)
    await clickIn(el, 't3', remove)
    await clickIn(el, 't3', remove + '-confirm-yes')
    groups.resolve(page(listGroups.tl_1, ''))
    await flush()
    const toggle = must(section(el, 'tg_x'), organize)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(disabled(toggle)).toBe(true)
    expect(disabled(inRow(el, 't3', remove + '-confirm-yes'))).toBe(true)
    removal.resolve(jsonResponse(500, {}))
    await flush()
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(disabled(toggle)).toBe(false)
    expect(document.activeElement).toBe(inRow(el, 't3', remove))
  })

  it('keeps organize open when a refresh falls back to flat rows with the same permissions', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await click(section(el, 'tg_x'), organize)
    h_.listPlacementsReply.mockResolvedValueOnce(jsonResponse(500, {}))
    await click(el, 'tasks-groups-refresh')
    must(el, 'tasks-groups-unavailable')
    expect(must(el, organize).getAttribute('aria-expanded')).toBe('true')
    must(rowOf(el, 't3'), remove)
  })

  it('reveals the destination and restores the same task after a join, cross-group move and step', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await click(section(el, 'tg_l1'), organize)
    inRow(el, 't1', join).focus()
    await clickIn(el, 't1', join)
    expect(document.activeElement).toBe(inRow(el, 't1', select))
    await pick(el, 't1', 'tg_x')
    expect(document.activeElement).toBe(inRow(el, 't1', select))
    expect(must(section(el, 'tg_x'), organize).getAttribute('aria-expanded')).toBe('true')
    inRow(el, 't1', 'tasks-group-move-up').focus()
    await clickIn(el, 't1', 'tasks-group-move-up')
    expect(document.activeElement).toBe(inRow(el, 't1', select))
    expect(writes()).toHaveLength(3)
  })

  it('keeps a dragged task visible for organizing while the move is pending', async () => {
    const move = deferred<Response>()
    h_.listPlaceReply.mockReturnValueOnce(move.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(section(el, 'tg_x'), organize)
    await drag(el, 't3', { group: 'tg_l1' })
    expect(must(section(el, 'tg_l1'), organize).getAttribute('aria-expanded')).toBe('true')
    expect(disabled(inRow(el, 't3', select))).toBe(true)
    move.resolve(codeResponse('INVALID_GROUP'))
    await flush()
    expect(disabled(inRow(el, 't3', select))).toBe(false)
  })

  it('stays open during a move and reveals the server group on late failure without stealing focus', async () => {
    const late = deferred<Response>()
    h_.listPlaceReply.mockReturnValueOnce(late.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(section(el, 'tg_l1'), organize)
    inRow(el, 't1', join).focus()
    await clickIn(el, 't1', join)
    await resize(false)
    await resize(true)
    const toggle = must(section(el, 'tg_l1'), organize)
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    expect(disabled(toggle)).toBe(true)
    const other = must(el, 'tasks-list-detail-members')
    other.focus()
    listPlacements.tl_1.push(at('tg_x', 't1', 1))
    late.resolve(codeResponse('INVALID_POSITION'))
    await flush()
    expect(must(section(el, 'tg_x'), organize).getAttribute('aria-expanded')).toBe('true')
    expect(document.activeElement).toBe(other)
  })

  it('retains focused controls across widths without reading again and resets on another list', async () => {
    media.matches = false
    const el = await mountAt('/task-lists/tl_1')
    const before = calls().length
    expect(shown(el, organize)).toBeNull()
    const move = inRow(el, 't3', select)
    move.focus()
    await resize(true)
    expect(document.activeElement).toBe(move)
    expect(shown(rowOf(el, 't1'), join)).toBeNull()
    await click(section(el, 'tg_l1'), organize)
    await resize(false)
    expect(document.activeElement).toBe(inRow(el, 't1', remove))
    expect(calls()).toHaveLength(before)
    await resize(true)
    expect(document.activeElement).toBe(inRow(el, 't1', remove))
    await go('/task-lists/tl_2')
    expect(must(el, organize).getAttribute('aria-expanded')).toBe('false')
  })

  it('keeps row controls in wide order without matchMedia', async () => {
    vi.stubGlobal('matchMedia', undefined)
    const el = await mountAt('/task-lists/tl_1')
    expect(shown(el, organize)).toBeNull()
    const order = (id: string) => Array.from(rowOf(el, id).querySelectorAll('button, a, select'), node => node.getAttribute('data-testid'))
    expect(order('t1')).toEqual(['tasks-list-detail-item-link', remove, join, select])
    expect(order('t3')).toEqual(['tasks-list-detail-item-link', remove, 'tasks-group-move-up', 'tasks-group-move-down', select])
  })

  it('wraps long group names and keeps compact row spacing within the phone breakpoint', async () => {
    const source = (await import('../src/views/tasks/TaskGroupBoard.vue?raw')).default
    const phone = source.split('@media (max-width: 640px)')[1]
    expect(phone).toMatch(/\.tasks-group-board--compact\s*\{[^}]*overflow-wrap: anywhere;/)
    expect(phone).toMatch(/\.tasks-group-board--compact \.tasks-group-board__row\s*\{[^}]*padding: 4px 0;/)
  })
})

describe('/task-lists/:id — who may change the groups', () => {
  it.each(['owner', 'edit'] as const)('%s: moves, handles and the group forms', async (role) => {
    lists.tl_1 = listBody('tl_1', { myRole: role, ownerId: role === 'owner' ? 'u1' : 'u9' })
    const el = await mountAt('/task-lists/tl_1')
    expect(moveState(el, 't3')).toEqual({ up: false, down: false, join: null, select: true })
    expect(moveState(el, 't1').join).toBe(true)
    expect(handles(el)).toEqual(['true'])
    must(el, 'tasks-groups-create-form')
    must(section(el, 'tg_x'), 'tasks-group-rename')
    must(section(el, 'tg_x'), 'tasks-group-delete')
  })

  it('read: the order only — no move control, no handle, no group form, no notice; refresh stays', async () => {
    lists.tl_1 = listBody('tl_1', { myRole: 'read', createdBy: 'u9', ownerId: 'u9' })
    const el = await mountAt('/task-lists/tl_1')
    expect(layout(el)).toEqual([
      ['tg_l1', [], ['t1', 't2']],
      ['tg_x', ['t3'], []],
    ])
    for (const testid of [
      'tasks-group-move-up',
      'tasks-group-move-down',
      'tasks-group-add-to-order',
      'tasks-group-move-to',
      'tasks-group-drag-handle',
      'tasks-group-column-up',
      'tasks-group-column-down',
      'tasks-groups-create-form',
      'tasks-group-rename',
      'tasks-group-delete',
      'tasks-groups-reorder-off',
    ]) {
      expect(shown(el, testid), testid).toBeNull()
    }
    must(el, 'tasks-groups-refresh')
  })
})

describe('/task-lists/:id — moves and group writes', () => {
  it('the list\'s default group has an id and is still sent as null', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await clickIn(el, 't2', 'tasks-group-add-to-order')
    expect(writes()).toEqual(['PUT /api/task-lists/tl_1/group-items/t2 {"groupId":null,"position":0,"expectedGroupId":null}'])
    expect(layout(el)[0]).toEqual(['tg_l1', ['t2'], ['t1']])
    expect(reads(listGroupsRead())).toBe(2)
    expect(reads(listPlacementsRead())).toBe(2)
    expect(reads(listItemsRead())).toBe(1)
    expect(reads(listPath('tl_1', ''))).toBe(1)
  })

  it('to a custom group by the select, and by a drag', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await pick(el, 't1', 'tg_x')
    await clickIn(el, 't2', 'tasks-group-add-to-order')
    await drag(el, 't2', { row: 't3' })
    expect(writes()).toEqual([
      'PUT /api/task-lists/tl_1/group-items/t1 {"groupId":"tg_x","position":1}',
      'PUT /api/task-lists/tl_1/group-items/t2 {"groupId":null,"position":0,"expectedGroupId":null}',
      'PUT /api/task-lists/tl_1/group-items/t2 {"groupId":"tg_x","position":0}',
    ])
    expect(layout(el)).toEqual([
      ['tg_l1', [], []],
      ['tg_x', ['t2', 't3', 't1'], []],
    ])
  })

  it('create, rename and delete go to the list\'s group paths', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await createGroup(el, 'Done')
    await click(section(el, 'tg_x'), 'tasks-group-rename')
    await typeInto(must(el, 'tasks-group-rename-input'), 'Doing now')
    await submit(must(el, 'tasks-group-rename-form'))
    await click(section(el, 'tg_new1'), 'tasks-group-delete')
    await click(section(el, 'tg_new1'), 'tasks-group-delete-confirm-yes')
    expect(writes()).toEqual([
      'POST /api/task-lists/tl_1/groups {"name":"Done"}',
      'PATCH /api/task-lists/tl_1/groups/tg_x {"name":"Doing now"}',
      'DELETE /api/task-lists/tl_1/groups/tg_new1',
    ])
    expect(sections(el).map((item) => item.name)).toEqual(['默认分组', 'Doing now'])
  })

  it('a 404 on a move: the board\'s banner; the list, the items, the groups and the placements read again; the page stays', async () => {
    h_.listPlaceReply.mockImplementationOnce(NOT_FOUND)
    const el = await mountAt('/task-lists/tl_1')
    await clickIn(el, 't2', 'tasks-group-add-to-order')
    expect(text(el, 'tasks-groups-banner')).toBe('任务或分组已不可用')
    expect(reads(listPath('tl_1', ''))).toBe(2)
    expect(reads(listItemsRead())).toBe(2)
    expect(reads(listGroupsRead())).toBe(2)
    expect(reads(listPlacementsRead())).toBe(2)
    expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
    must(el, 'tasks-list-detail')
  })

  it('a 404 on a move after the viewer lost the list: the page turns to not_found', async () => {
    h_.listPlaceReply.mockImplementationOnce(() => {
      delete lists.tl_1
      return NOT_FOUND()
    })
    const el = await mountAt('/task-lists/tl_1')
    await clickIn(el, 't2', 'tasks-group-add-to-order')
    expect(text(el, 'tasks-list-detail-not-found')).toBe('清单不存在或你不是成员')
    expect(board(el)).toBeNull()
  })

  it('a 404 on a move that finds the viewer now only reads the list: the move controls go away', async () => {
    h_.listPlaceReply.mockImplementationOnce(() => {
      lists.tl_1 = listBody('tl_1', { name: 'Groceries', myRole: 'read', createdBy: 'u9', ownerId: 'u9' })
      return NOT_FOUND()
    })
    const el = await mountAt('/task-lists/tl_1')
    await clickIn(el, 't2', 'tasks-group-add-to-order')
    expect(text(el, 'tasks-groups-banner')).toBe('任务或分组已不可用')
    expect(shown(el, 'tasks-group-move-to')).toBeNull()
    expect(shown(el, 'tasks-groups-create-form')).toBeNull()
    expect(text(el, 'tasks-list-detail-role')).toBe('我的角色：只读')
  })

  it('refresh reads the list, the items, the groups and the placements again', async () => {
    const el = await mountAt('/task-lists/tl_1')
    lists.tl_1 = { ...lists.tl_1, name: 'Groceries 2' }
    await click(el, 'tasks-groups-refresh')
    expect(reads(listPath('tl_1', ''))).toBe(2)
    expect(reads(listItemsRead())).toBe(2)
    expect(reads(listGroupsRead())).toBe(2)
    expect(reads(listPlacementsRead())).toBe(2)
    expect(text(el, 'tasks-list-detail-title')).toBe('Groceries 2')
  })

  it('a refresh whose items read fails takes the board away and hands the page its controls back', async () => {
    const el = await mountAt('/task-lists/tl_1')
    const rows = deferred<Response>()
    h_.itemsReply.mockImplementationOnce(() => rows.promise)
    await click(el, 'tasks-groups-refresh')
    expect(disabled(must(el, 'tasks-list-detail-rename'))).toBe(true)
    rows.resolve(jsonResponse(500, {}))
    await flush()
    must(el, 'tasks-list-detail-items-unavailable')
    expect(board(el)).toBeNull()
    expect(disabled(must(el, 'tasks-list-detail-rename'))).toBe(false)
    expect(must(el, 'tasks-list-detail').getAttribute('aria-busy')).toBe('false')
  })
})

describe('/task-lists/:id — one write at a time with the page', () => {
  it('keeps focus in the members dialog opened during a move', async () => {
    const el = await mountAt('/task-lists/tl_1')
    const answer = deferred<Response>()
    h_.listPlaceReply.mockReturnValueOnce(answer.promise)
    inRow(el, 't2', 'tasks-group-add-to-order').focus()
    await clickIn(el, 't2', 'tasks-group-add-to-order')
    h_.apiFetch.mockResolvedValueOnce(page([], ''))
    await click(el, 'tasks-list-detail-members')
    const title = must(el, 'tasks-list-members-title')
    expect(document.activeElement).toBe(title)
    answer.resolve(applyPlace(listGroups.tl_1, listPlacements.tl_1, listRows.tl_1, 't2', '{"groupId":null,"position":0}'))
    await flush()
    expect(document.activeElement).toBe(title)
  })

  it('a board write disables the page\'s write controls; the members button stays', async () => {
    const answer = deferred<Response>()
    h_.listPlaceReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/task-lists/tl_1')
    await clickIn(el, 't2', 'tasks-group-add-to-order')
    expect(pageControls(el)).toEqual({ rename: false, archive: false, addTask: false, pickTask: false, removeTask: false, members: true })
    expect(must(el, 'tasks-list-detail').getAttribute('aria-busy')).toBe('true')
    answer.resolve(applyPlace(listGroups.tl_1, listPlacements.tl_1, listRows.tl_1, 't2', '{"groupId":null,"position":0}'))
    await flush()
    expect(pageControls(el)).toEqual({ rename: true, archive: true, addTask: true, pickTask: true, removeTask: true, members: true })
  })

  it('a page write disables the board: no move, no handle, no group form; a dispatched move sends nothing', async () => {
    const answer = deferred<Response>()
    h_.listRenameReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-rename')
    await typeInto(must(el, 'tasks-list-detail-rename-input'), 'Groceries')
    await submit(must(el, 'tasks-list-detail-rename-form'))
    expect(boardControlsEnabled(el).every((enabled) => !enabled)).toBe(true)
    expect(handles(el).every((value) => value === 'false')).toBe(true)
    const join = inRow(el, 't2', 'tasks-group-add-to-order') as HTMLButtonElement
    join.disabled = false
    join.click()
    await flush()
    expect(writes()).toEqual(['PATCH /api/task-lists/tl_1 {"name":"Groceries"}'])
    answer.resolve(jsonResponse(200, lists.tl_1))
    await flush()
    expect(moveState(el, 't2').join).toBe(true)
  })

  it('adding a task re-reads the items and the placements, not the groups', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await typeInto(must(el, 'tasks-list-detail-add-task-input'), 't9')
    await submit(must(el, 'tasks-list-detail-add-task-form'))
    expect(reads(listItemsRead())).toBe(2)
    expect(reads(listPlacementsRead())).toBe(2)
    expect(reads(listGroupsRead())).toBe(1)
    expect(layout(el)[0]).toEqual(['tg_l1', [], ['t1', 't2', 't9']])
  })

  it('removing a task re-reads the items and the placements, not the groups; its placement goes with it', async () => {
    const el = await mountAt('/task-lists/tl_1')
    await clickIn(el, 't3', 'tasks-list-detail-item-remove')
    await clickIn(el, 't3', 'tasks-list-detail-item-remove-confirm-yes')
    expect(writes()).toEqual(['DELETE /api/task-lists/tl_1/items/t3'])
    expect(reads(listItemsRead())).toBe(2)
    expect(reads(listPlacementsRead())).toBe(2)
    expect(reads(listGroupsRead())).toBe(1)
    expect(layout(el)).toEqual([
      ['tg_l1', [], ['t1', 't2']],
      ['tg_x', [], []],
    ])
    expect(shown(el, 'tasks-groups-reorder-off')).toBeNull()
  })

  it('a board write that reports no org: the page\'s guidance block', async () => {
    h_.listPlaceReply.mockImplementationOnce(() => codeResponse('ORG_MISSING'))
    const el = await mountAt('/task-lists/tl_1')
    await clickIn(el, 't2', 'tasks-group-add-to-order')
    must(el, 'tasks-view-org-missing')
  })
})

describe('/task-lists/:id — answers that land after the page moved on', () => {
  it('does not focus the same task on another list when the move finishes', async () => {
    listRows.tl_2.push(row('t2'))
    const answer = deferred<Response>()
    h_.listPlaceReply.mockReturnValueOnce(answer.promise)
    const el = await mountAt('/task-lists/tl_1')
    inRow(el, 't2', 'tasks-group-add-to-order').focus()
    await clickIn(el, 't2', 'tasks-group-add-to-order')
    await go('/task-lists/tl_2')
    const nextAction = inRow(el, 't7', 'tasks-group-add-to-order')
    nextAction.focus()
    answer.resolve(applyPlace(listGroups.tl_1, listPlacements.tl_1, listRows.tl_1, 't2', '{"groupId":null,"position":0}'))
    await flush()
    expect(document.activeElement).toBe(nextAction)
  })

  it('a move answered after switching lists reads nothing for either list; the new list\'s board is usable', async () => {
    const answer = deferred<Response>()
    h_.listPlaceReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/task-lists/tl_1')
    await clickIn(el, 't2', 'tasks-group-add-to-order')
    await go('/task-lists/tl_2')
    expect(reads(listGroupsRead('tl_2'))).toBe(1)
    const before = calls().length
    answer.resolve(applyPlace(listGroups.tl_1, listPlacements.tl_1, listRows.tl_1, 't2', '{"groupId":null,"position":0}'))
    await flush()
    expect(calls().slice(before)).toEqual([])
    expect(reads(listGroupsRead('tl_2'))).toBe(1)
    expect(reads(listGroupsRead('tl_1'))).toBe(1)
    expect(layout(el)).toEqual([['tg_l2', [], ['t7']]])
    expect(moveState(el, 't7').join).toBe(true)
    expect(disabled(must(el, 'tasks-list-detail-rename'))).toBe(false)
  })

  it('a move answered after leaving to a task page reads nothing at all — not under that page\'s id either', async () => {
    const answer = deferred<Response>()
    h_.listPlaceReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/task-lists/tl_1')
    await clickIn(el, 't2', 'tasks-group-add-to-order')
    await go('/tasks/t1')
    const before = calls().length
    answer.resolve(NOT_FOUND())
    await flush()
    expect(calls().slice(before)).toEqual([])
    expect(reads(listGroupsRead('t1'))).toBe(0)
    expect(reads(listItemsRead('t1'))).toBe(0)
  })

  it('a group rename answered after leaving to a task page reads nothing at all — not under that page\'s id either', async () => {
    const answer = deferred<Response>()
    h_.listGroupRenameReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(section(el, 'tg_x'), 'tasks-group-rename')
    await typeInto(must(el, 'tasks-group-rename-input'), 'Doing now')
    await submit(must(el, 'tasks-group-rename-form'))
    await go('/tasks/t1')
    const before = calls().length
    answer.resolve(applyRename(listGroups.tl_1, 'tg_x', '{"name":"Doing now"}'))
    await flush()
    expect(calls().slice(before)).toEqual([])
  })

  it('a group delete answered after leaving to a task page reads nothing at all — not under that page\'s id either', async () => {
    const answer = deferred<Response>()
    h_.listGroupDeleteReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(section(el, 'tg_x'), 'tasks-group-delete')
    await click(section(el, 'tg_x'), 'tasks-group-delete-confirm-yes')
    await go('/tasks/t1')
    const before = calls().length
    answer.resolve(applyDelete(listGroups.tl_1, listPlacements.tl_1, 'tg_x'))
    await flush()
    expect(calls().slice(before)).toEqual([])
  })

  it('a group read of the old list answered after switching lists does not paint the new one', async () => {
    const oldGroups = deferred<Response>()
    h_.listGroupsReply.mockImplementationOnce(() => oldGroups.promise)
    const el = await mountAt('/task-lists/tl_1')
    await go('/task-lists/tl_2')
    oldGroups.resolve(page([listGroup('tg_old', 'Stale', 0, true)], 'offset=0'))
    await flush()
    expect(layout(el)).toEqual([['tg_l2', [], ['t7']]])
  })

  it('a placements read of the old list answered after switching lists does not paint the new one', async () => {
    const oldPlacements = deferred<Response>()
    h_.listPlacementsReply.mockImplementationOnce(() => oldPlacements.promise)
    const el = await mountAt('/task-lists/tl_1')
    await go('/task-lists/tl_2')
    oldPlacements.resolve(page([at('tg_l2', 't7', 0)], 'offset=0'))
    await flush()
    expect(layout(el)).toEqual([['tg_l2', [], ['t7']]])
  })
})

describe('/tasks — title search and the board', () => {
  async function typeSearch(el: HTMLElement, text: string): Promise<void> {
    const input = shown(el, 'tasks-search-input') as HTMLInputElement
    input.value = text
    input.dispatchEvent(new Event('input'))
    await flush()
    await new Promise((resolve) => setTimeout(resolve, TASK_SEARCH_DEBOUNCE_MS + 20))
    await flush()
  }

  beforeEach(() => {
    window.localStorage.setItem('metasheet.tasks.statusFilter', 'all')
  })
  afterEach(() => {
    window.localStorage.removeItem('metasheet.tasks.statusFilter')
  })

  it('search|board|under 全部 a placed task the search leaves out is a hidden entry: moves stay on, the line names the search', async () => {
    seedGrouped()
    const el = await mountAt('/tasks')
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    h_.tasksReply.mockImplementation(() => {
      const items = assigned.filter((item) => item.id !== 't2')
      return jsonResponse(200, { items, total: items.length })
    })
    await typeSearch(el, 'task')
    expect(reads('/api/tasks?view=assigned&status=all&q=task')).toBe(1)
    expect(layout(el)).toEqual([
      ['tg_def', ['t5', 't6'], ['t3']],
      ['tg_a', ['t4', 't1'], []],
      ['tg_b', [], []],
    ])
    expect(shown(el, 'tasks-groups-reorder-off')).toBeNull()
    expect(text(el, 'tasks-groups-hidden-by-filter')).toBe('另有 1 项已分组任务不在当前搜索结果中，未显示')
    expect(moveState(el, 't5')).toEqual({ up: false, down: true, join: null, select: true })
  })

  it('search|board|a step under search still counts the hidden task in the position it sends', async () => {
    seedGrouped()
    const el = await mountAt('/tasks')
    h_.tasksReply.mockImplementation(() => {
      const items = assigned.filter((item) => item.id !== 't2')
      return jsonResponse(200, { items, total: items.length })
    })
    await typeSearch(el, 'task')
    await clickIn(el, 't6', 'tasks-group-move-up')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t6 {"groupId":null,"position":0,"expectedGroupId":null}'])
    // The server's order: t6, t5, t2 — the hidden task keeps its place in the index space.
    expect(userPlacements.filter((p) => p.groupId === 'tg_def').sort((a, b) => a.position - b.position).map((p) => p.taskId)).toEqual(['t6', 't5', 't2'])
  })
})

// ---------------------------------------------------------------------------------------------
// G2-core (design task-g2-core-design-20261011.md §4.1): the status filter and the assigned
// view's board. The placements read is not filtered by status (its visible set is the assigned
// view, open and done, numbered densely), so under 未完成 a placed completed task names a task that
// is not a row. The board keeps it as a hidden entry: counted in every move's position, never
// shown, named by a status line, and moves stay on. Without a filter (全部), or when the row read
// was cut short by its page, the existing [fe-35] rule still holds moves off. The fake backend here
// honours `status` the way the server does; the cells above keep the fake that ignores it.
// ---------------------------------------------------------------------------------------------

describe('/tasks — the status filter and the board (G2-core)', () => {
  function clearStorage(): void {
    try {
      window.localStorage.clear()
    } catch {
      // Nothing to clear.
    }
  }

  function byStatus(_view: string | null, status: string | null): Response {
    const items = status === 'open' || status === 'done' ? assigned.filter((item) => item.status === status) : assigned
    return jsonResponse(200, { items, total: items.length })
  }

  /** seedGrouped with t2 (placed in the default group, between t5 and t6) completed. */
  function seedWithPlacedDone(): void {
    seedGrouped()
    assigned = assigned.map((item) => (item.id === 't2' ? { ...item, status: 'done' as const } : item))
    h_.tasksReply.mockImplementation(byStatus)
  }

  beforeEach(clearStorage)
  afterEach(clearStorage)

  it.each(['link', 'show open', 'search', 'outside', 'left during load'] as const)('moves focus to the new row only from inside the disappearing notice (%s)', async (focus) => {
    window.localStorage.setItem('metasheet.tasks.statusFilter', 'done')
    const el = await mountAt('/tasks')
    await typeInto(must(el, 'tasks-create-title'), 'Fresh')
    h_.apiFetch.mockResolvedValueOnce(jsonResponse(200, { id: 'fresh', version: 1 }))
    await submit(must(el, 'tasks-create-form'))
    const notice = must(el, 'tasks-create-hidden-notice')
    const pending = deferred<Response>()
    h_.tasksReply.mockReturnValueOnce(pending.promise)
    const showOpen = focus === 'show open' || focus === 'left during load'
    if (showOpen) {
      const button = must(notice, 'tasks-create-hidden-show-open')
      button.focus()
      button.click()
    } else {
      if (focus !== 'outside') must(notice, 'tasks-create-hidden-open-task').focus()
      must(el, 'tasks-groups-refresh').click()
    }
    await flush()
    if (focus === 'search') must(el, 'tasks-search-input').focus()
    if (focus === 'left during load') {
      const search = must(el, 'tasks-search-input')
      search.focus()
      search.blur()
    }
    pending.resolve(page([row('other'), row('fresh', { title: 'Fresh', status: showOpen ? 'open' : 'done' })], ''))
    await flush()
    expect(notice.isConnected).toBe(false)
    const expected = focus === 'link' || focus === 'show open' ? rowOf(el, 'fresh')
      : focus === 'search' ? must(el, 'tasks-search-input') : document.body
    expect(document.activeElement).toBe(expected)
  })

  it('g2core|board|under the default 未完成 a placed completed task is a hidden entry: moves stay on, a status line names it', async () => {
    seedWithPlacedDone()
    const el = await mountAt('/tasks')
    expect(reads('/api/tasks?view=assigned&status=open')).toBe(1)
    expect(layout(el)).toEqual([
      ['tg_def', ['t5', 't6'], ['t3']],
      ['tg_a', ['t4', 't1'], []],
      ['tg_b', [], []],
    ])
    expect(shown(el, 'tasks-groups-reorder-off')).toBeNull()
    expect(text(el, 'tasks-groups-hidden-by-filter')).toBe('另有 1 项已分组任务不在当前状态筛选中，未显示')
    expect(moveState(el, 't5')).toEqual({ up: false, down: true, join: null, select: true })
    expect(moveState(el, 't6')).toEqual({ up: true, down: false, join: null, select: true })
    expect(moveState(el, 't1')).toEqual({ up: true, down: false, join: null, select: true })
    expect(handles(el).every((value) => value === 'true')).toBe(true)
    expect(text(section(el, 'tg_def'), 'tasks-group-count')).toBe('3 项')
  })

  it('g2core|board|under 未完成 a step up past the hidden task sends the server\'s position (it counts the hidden task)', async () => {
    seedWithPlacedDone()
    const el = await mountAt('/tasks')
    await clickIn(el, 't6', 'tasks-group-move-up')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t6 {"groupId":null,"position":0,"expectedGroupId":null}'])
    expect(layout(el)[0]).toEqual(['tg_def', ['t6', 't5'], ['t3']])
    expect(text(el, 'tasks-groups-live')).toBe('已移到第 1 位')
    // The server's order: t6, t5, t2 — the hidden task keeps its place in the index space.
    expect(userPlacements.filter((p) => p.groupId === 'tg_def').sort((a, b) => a.position - b.position).map((p) => p.taskId)).toEqual(['t6', 't5', 't2'])
  })

  it('g2core|board|under 未完成 a step down past the hidden task lands after the next shown row; the live region names the shown place', async () => {
    seedWithPlacedDone()
    const el = await mountAt('/tasks')
    await clickIn(el, 't5', 'tasks-group-move-down')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t5 {"groupId":null,"position":2,"expectedGroupId":null}'])
    expect(layout(el)[0]).toEqual(['tg_def', ['t6', 't5'], ['t3']])
    expect(text(el, 'tasks-groups-live')).toBe('已移到第 2 位')
  })

  it('g2core|board|under 未完成 the other groups keep their moves, and a move to the default group counts the hidden task', async () => {
    seedWithPlacedDone()
    const el = await mountAt('/tasks')
    await clickIn(el, 't1', 'tasks-group-move-up')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t1 {"groupId":"tg_a","position":0,"expectedGroupId":"tg_a"}'])
    await pick(el, 't4', '')
    expect(writes()[1]).toBe('PUT /api/task-groups/items/t4 {"groupId":null,"position":3}')
    expect(layout(el)[0]).toEqual(['tg_def', ['t5', 't6', 't4'], ['t3']])
  })

  it('g2core|board|under 未完成 a drag before a shown row counts the hidden task', async () => {
    seedWithPlacedDone()
    const el = await mountAt('/tasks')
    await drag(el, 't4', { row: 't6' })
    expect(writes()).toEqual(['PUT /api/task-groups/items/t4 {"groupId":null,"position":2}'])
    expect(layout(el)[0]).toEqual(['tg_def', ['t5', 't4', 't6'], ['t3']])
  })

  it('g2core|board|while the PUT is out the moved order shows without the hidden task (no row for it is rendered)', async () => {
    seedWithPlacedDone()
    const answer = deferred<Response>()
    h_.userPlaceReply.mockImplementationOnce(() => answer.promise)
    const el = await mountAt('/tasks')
    await clickIn(el, 't6', 'tasks-group-move-up')
    expect(text(el, 'tasks-groups-live')).toBe('正在保存顺序')
    expect(layout(el)[0]).toEqual(['tg_def', ['t6', 't5'], ['t3']])
    expect(el.querySelector('[data-task-id="t2"]')).toBeNull()
    answer.resolve(applyPlace(userGroups, userPlacements, assigned, 't6', '{"groupId":null,"position":0}'))
    await flush()
    expect(layout(el)[0]).toEqual(['tg_def', ['t6', 't5'], ['t3']])
  })

  it('g2core|board|under 已完成 the open placed tasks are hidden entries and the completed one can still move', async () => {
    seedWithPlacedDone()
    const el = await mountAt('/tasks')
    ;(must(el, 'tasks-status-switch-done') as HTMLButtonElement).click()
    await flush()
    expect(reads('/api/tasks?view=assigned&status=done')).toBe(1)
    expect(layout(el)).toEqual([
      ['tg_def', ['t2'], []],
      ['tg_a', [], []],
      ['tg_b', [], []],
    ])
    expect(shown(el, 'tasks-groups-reorder-off')).toBeNull()
    expect(text(el, 'tasks-groups-hidden-by-filter')).toBe('另有 4 项已分组任务不在当前状态筛选中，未显示')
    expect(moveState(el, 't2')).toEqual({ up: false, down: false, join: null, select: true })
    await pick(el, 't2', 'tg_a')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t2 {"groupId":"tg_a","position":2}'])
  })

  it('g2core|board|全部 shows the completed task again: no hidden entries, and the PUT counts it as a row', async () => {
    seedWithPlacedDone()
    const el = await mountAt('/tasks')
    must(el, 'tasks-groups-hidden-by-filter')
    ;(must(el, 'tasks-status-switch-all') as HTMLButtonElement).click()
    await flush()
    expect(reads('/api/tasks?view=assigned&status=all')).toBe(1)
    expect(shown(el, 'tasks-groups-reorder-off')).toBeNull()
    expect(shown(el, 'tasks-groups-hidden-by-filter')).toBeNull()
    expect(layout(el)[0]).toEqual(['tg_def', ['t5', 't2', 't6'], ['t3']])
    await clickIn(el, 't6', 'tasks-group-move-up')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t6 {"groupId":null,"position":1,"expectedGroupId":null}'])
    expect(layout(el)[0]).toEqual(['tg_def', ['t5', 't6', 't2'], ['t3']])
  })

  it('g2core|board|under 全部 a placement whose task is not a row still holds moves off ([fe-35] unchanged without a filter)', async () => {
    seedGrouped()
    h_.tasksReply.mockImplementation(() => {
      const items = assigned.filter((item) => item.id !== 't2')
      return jsonResponse(200, { items, total: items.length })
    })
    try {
      window.localStorage.setItem('metasheet.tasks.statusFilter', 'all')
    } catch {
      // jsdom always has it.
    }
    const el = await mountAt('/tasks')
    expect(reads('/api/tasks?view=assigned&status=all')).toBe(1)
    expect(text(el, 'tasks-groups-reorder-off')).toBe('部分任务未显示，排序已停用')
    expect(shown(el, 'tasks-groups-hidden-by-filter')).toBeNull()
    expect(moveState(el, 't6')).toEqual({ up: false, down: false, join: null, select: false })
  })

  it('g2core|board|under 未完成 a row read cut short by its page still holds moves off: a missing row is not taken for a filtered one', async () => {
    seedWithPlacedDone()
    h_.tasksReply.mockImplementation((_view: string | null, status: string | null) => {
      const items = assigned.filter((item) => item.status === status && item.id !== 't1')
      return jsonResponse(200, { items, total: items.length + 1 })
    })
    const el = await mountAt('/tasks')
    expect(text(el, 'tasks-groups-reorder-off')).toBe('部分任务未显示，排序已停用')
    expect(shown(el, 'tasks-groups-hidden-by-filter')).toBeNull()
    expect(moveState(el, 't6')).toEqual({ up: false, down: false, join: null, select: false })
  })

  it('g2core|board|with no completed task placed, the default 未完成 board keeps its moves', async () => {
    seedGrouped()
    h_.tasksReply.mockImplementation(byStatus)
    const el = await mountAt('/tasks')
    expect(reads('/api/tasks?view=assigned&status=open')).toBe(1)
    expect(shown(el, 'tasks-groups-reorder-off')).toBeNull()
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    await clickIn(el, 't2', 'tasks-group-move-up')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t2 {"groupId":null,"position":0,"expectedGroupId":null}'])
  })
})

describe('/tasks — assignee progress and whole-task completion', () => {
  const progress = { done: 2, total: 3 }
  const shared = (id: string) => row(id, { completion_mode: 'any', assignee_progress: { done: 0, total: 2 } })

  it.each([true, false])('associates the visible create mode label with its select in a wrapping field (zh %s)', async (zh) => {
    h_.isZh = zh
    const el = await mountAt('/tasks')
    const mode = must(el, 'tasks-create-completion-mode') as HTMLSelectElement
    const label = mode.labels?.[0]
    expect(label?.textContent).toBe(zh ? '完成方式' : 'Completion mode')
    expect(label?.hidden).toBe(false)
    expect(mode.closest('.tasks-view__list-choice')?.contains(label!)).toBe(true)
  })

  it.each([true, false])('separates assignee and subtask counts on both layouts (zh %s)', async (zh) => {
    h_.isZh = zh
    assigned = [
      row('waiting', { viewerCompleted: true, assignee_progress: progress, subtask_progress: { done: 1, total: 4 } }),
      row('start', { assignee_progress: { done: 0, total: 2 } }),
      row('done', { status: 'done', assignee_progress: { done: 3, total: 3 } }),
      row('one', { assignee_progress: { done: 0, total: 1 } }), row('old'),
      row('bad', { assignee_progress: { done: 4, total: 3 } }), shared('any'),
    ]
    const el = await mountAt('/tasks')
    for (const layout of ['board', 'flat']) {
      if (layout === 'flat') await click(el, 'tasks-view-switch-following')
      expect(shownAll(el, 'tasks-list-item')).toHaveLength(assigned.length)
      expect(shownAll(el, 'task-assignee-progress')).toHaveLength(2)
      const waiting = rowOf(el, 'waiting')
      expect(text(waiting, 'task-assignee-progress')).toBe(zh ? '负责人 2/3' : 'Assignees 2/3')
      expect(must(waiting, 'task-assignee-progress').getAttribute('aria-label')).toBe(
        zh ? '3 位负责人中 2 位已完成' : '2 of 3 assignees have completed their part',
      )
      expect(text(waiting, 'task-subtask-progress')).toBe(zh ? '子任务已完成 1/4' : 'Subtasks completed 1/4')
      expect(text(rowOf(el, 'start'), 'task-assignee-progress')).toBe(zh ? '负责人 0/2' : 'Assignees 0/2')
      expect(text(rowOf(el, 'any'), 'tasks-complete-button')).toBe(zh ? '完成整项' : 'Complete for everyone')
    }
  })

  it.each(['board', 'flat'])('confirms only one row, blocks held Enter and double clicks, and restores focus on cancel (%s)', async (layout) => {
    assigned = [shared('a'), shared('b')]
    const el = await mountAt('/tasks')
    if (layout === 'flat') await click(el, 'tasks-view-switch-created')
    const open = inRow(el, 'a', 'tasks-complete-button')
    expect(open.getAttribute('aria-label')).toContain('完成整项 Title-a')
    open.focus()
    open.dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 1 }))
    await flush()
    const yes = inRow(el, 'a', 'tasks-complete-confirm-yes')
    expect(document.activeElement).toBe(yes)
    expect(yes.getAttribute('aria-describedby')).toBe('tasks-complete-prompt')
    // Vue drops a key that reaches a button in the millisecond the button appeared.
    await new Promise((resolve) => setTimeout(resolve, 5))
    expect(document.getElementById('tasks-complete-prompt')?.textContent).toBe('这会完成所有负责人的部分。确认完成吗？')
    expect(yes.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: true, cancelable: true, bubbles: true }))).toBe(false)
    expect(yes.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', repeat: false, cancelable: true, bubbles: true }))).toBe(true)
    yes.dispatchEvent(new MouseEvent('click', { detail: 2, bubbles: true }))
    await flush()
    expect(writes()).toEqual([])
    await clickIn(el, 'b', 'tasks-complete-button')
    expect(shownAll(el, 'tasks-complete-confirm')).toEqual([inRow(el, 'b', 'tasks-complete-confirm')])
    expect(document.activeElement).toBe(inRow(el, 'b', 'tasks-complete-confirm-yes'))
    yes.click()
    await clickIn(el, 'b', 'tasks-complete-confirm-cancel')
    expect(shown(el, 'tasks-complete-confirm')).toBeNull()
    expect(document.activeElement).toBe(inRow(el, 'b', 'tasks-complete-button'))
    expect(writes()).toEqual([])
  })

  it.each(['board', 'flat', 'moved'])('submits once after confirmation and follows row focus unless the viewer moved (%s)', async (layout) => {
    assigned = [shared('a'), shared('b')]
    const el = await mountAt('/tasks')
    if (layout === 'flat') await click(el, 'tasks-view-switch-created')
    const reply = deferred<Response>()
    h_.completeReply.mockReturnValueOnce(reply.promise)
    await clickIn(el, 'a', 'tasks-complete-button')
    expect(writes()).toEqual([])
    const yes = inRow(el, 'a', 'tasks-complete-confirm-yes')
    yes.click()
    yes.click()
    await flush()
    expect(writes()).toEqual(['POST /api/tasks/a/complete {"wholeTaskConfirmed":true}'])
    const search = must(el, 'tasks-search-input')
    if (layout === 'moved') search.focus()
    assigned = [shared('b')]
    reply.resolve(jsonResponse(200, { done: true }))
    await flush()
    expect(shown(el, 'tasks-complete-confirm')).toBeNull()
    expect(document.activeElement).toBe(layout === 'moved' ? search : rowOf(el, 'b'))
  })

  it('completes directly for missing, invalid, zero and single assignee counts', async () => {
    assigned = [undefined, { done: -1, total: 3 }, { done: 0, total: 0 }, { done: 0, total: 1 }]
      .map((assignee_progress, i) => row(String(i), { completion_mode: 'any', assignee_progress }))
    const el = await mountAt('/tasks')
    for (const { id } of assigned) {
      expect(text(rowOf(el, id), 'tasks-complete-button')).toBe('完成')
      await clickIn(el, id, 'tasks-complete-button')
      expect(shown(el, 'tasks-complete-confirm')).toBeNull()
    }
    expect(h_.completeReply.mock.calls).toEqual([['0'], ['1'], ['2'], ['3']])
  })

  it.each(['board', 'flat', 'moved', 'gone'])('asks on the row when the server says it now covers someone else (%s)', async (layout) => {
    assigned = ['a', 'b'].map((id) => row(id, { completion_mode: 'any', assignee_progress: { done: 0, total: 1 } }))
    const el = await mountAt('/tasks')
    if (layout === 'flat') await click(el, 'tasks-view-switch-created')
    h_.completeReply.mockImplementationOnce(() => {
      // The reread carries no count, so only the refusal says it covers someone else.
      assigned = (layout === 'gone' ? ['b'] : ['a', 'b']).map((id) => row(id, { completion_mode: 'any' }))
      return jsonResponse(409, { error: { code: 'WHOLE_TASK_UNCONFIRMED' } })
    })
    const button = inRow(el, 'a', 'tasks-complete-button')
    button.focus()
    button.click()
    const search = must(el, 'tasks-search-input')
    if (layout === 'moved') search.focus()
    await flush()
    if (layout === 'gone') {
      expect(shown(el, 'tasks-complete-confirm')).toBeNull()
      expect(text(el, 'tasks-action-error')).toBe('任务刚刚有变化，这次没有执行完成操作。请核对最新内容')
      return
    }
    const yes = inRow(el, 'a', 'tasks-complete-confirm-yes')
    // The page opened this question itself, so a second Enter must not answer yes.
    expect(document.activeElement).toBe(layout === 'moved' ? search : inRow(el, 'a', 'tasks-complete-confirm-cancel'))
    expect(shown(el, 'tasks-action-error')).toBeNull()
    yes.click()
    await flush()
    expect(writes()).toEqual([false, true].map((sent) => `POST /api/tasks/a/complete {"wholeTaskConfirmed":${sent}}`))
  })

  it('asks on a done row when the server says the reopen now covers someone else', async () => {
    const mine = row('a', { status: 'done', completion_mode: 'any', assignee_progress: { done: 1, total: 1 } })
    assigned = [mine]
    const el = await mountAt('/tasks')
    h_.apiFetch.mockImplementationOnce(async () => {
      assigned = [{ ...mine, assignee_progress: { done: 2, total: 2 } }]
      return jsonResponse(409, { error: { code: 'WHOLE_TASK_UNCONFIRMED' } })
    })
    await clickIn(el, 'a', 'tasks-reopen-button')
    expect(text(el, 'tasks-reopen-prompt')).toBe('这会重启所有负责人的部分。确认重启吗？')
    expect(shown(el, 'tasks-action-error')).toBeNull()
    h_.apiFetch.mockResolvedValueOnce(jsonResponse(200, { ok: true }))
    await clickIn(el, 'a', 'tasks-reopen-confirm-yes')
    expect(writes()).toEqual([false, true].map((sent) => `POST /api/tasks/a/reopen {"scope":"self","wholeTaskConfirmed":${sent}}`))
  })

  it('does not pull the focus from the title of the row back to the question when the groups arrive late', async () => {
    seedGrouped()
    assigned = [shared('a')]
    const groups = deferred<Response>()
    h_.userGroupsReply.mockImplementation(() => groups.promise)
    const el = await mountAt('/tasks')
    await clickIn(el, 'a', 'tasks-complete-button')
    rowOf(el, 'a').querySelector('a')!.focus()
    groups.resolve(page(userGroups, ''))
    await flush()
    expect(board(el)).not.toBeNull()
    expect(document.activeElement).toBe(rowOf(el, 'a'))
  })

  it.each(['yes', 'cancel'])('keeps the focused answer when the groups arrive late (%s)', async (answer) => {
    seedGrouped()
    assigned = [shared('a')]
    const groups = deferred<Response>()
    h_.userGroupsReply.mockImplementation(() => groups.promise)
    const el = await mountAt('/tasks')
    expect(board(el)).toBeNull()
    await clickIn(el, 'a', 'tasks-complete-button')
    inRow(el, 'a', `tasks-complete-confirm-${answer}`).focus()
    groups.resolve(page(userGroups, ''))
    await flush()
    expect(board(el)).not.toBeNull()
    expect(document.activeElement).toBe(inRow(el, 'a', `tasks-complete-confirm-${answer}`))
  })

  it('asks nothing in another view when the reread after a refusal answers late', async () => {
    assigned = [row('a', { completion_mode: 'any', assignee_progress: { done: 0, total: 1 } })]
    const el = await mountAt('/tasks')
    const late = deferred<Response>()
    h_.completeReply.mockImplementationOnce(() => {
      h_.tasksReply.mockReturnValueOnce(late.promise)
      return jsonResponse(409, { error: { code: 'WHOLE_TASK_UNCONFIRMED' } })
    })
    await clickIn(el, 'a', 'tasks-complete-button')
    await click(el, 'tasks-view-switch-created')
    late.resolve(page(assigned, ''))
    await flush()
    rowOf(el, 'a')
    expect(shown(el, 'tasks-complete-confirm')).toBeNull()
    expect(shown(el, 'tasks-action-error')).toBeNull()
  })

  it('asks first when the only assignee is someone else', async () => {
    assigned = [row('a', { completion_mode: 'any', viewerAssigned: false, assignee_progress: { done: 0, total: 1 } })]
    const el = await mountAt('/tasks')
    expect(text(rowOf(el, 'a'), 'tasks-complete-button')).toBe('完成整项')
    await clickIn(el, 'a', 'tasks-complete-button')
    must(el, 'tasks-complete-confirm')
    expect(writes()).toEqual([])
  })

  it('asks before a done row is reopened for everyone', async () => {
    assigned = [{ ...shared('a'), status: 'done' }]
    const el = await mountAt('/tasks')
    expect(text(rowOf(el, 'a'), 'tasks-reopen-button')).toBe('重启整项')
    await clickIn(el, 'a', 'tasks-reopen-button')
    expect(text(el, 'tasks-reopen-prompt')).toBe('这会重启所有负责人的部分。确认重启吗？')
    expect(writes()).toEqual([])
    h_.apiFetch.mockResolvedValueOnce(jsonResponse(200, { ok: true }))
    await clickIn(el, 'a', 'tasks-reopen-confirm-yes')
    expect(writes()).toEqual(['POST /api/tasks/a/reopen {"scope":"self","wholeTaskConfirmed":true}'])
  })

  it('dismisses on a quiet reread, even before the same task returns', async () => {
    assigned = [shared('a')]
    const el = await mountAt('/tasks')
    await clickIn(el, 'a', 'tasks-complete-button')
    const yes = must(el, 'tasks-complete-confirm-yes')
    const reply = deferred<Response>()
    h_.tasksReply.mockReturnValueOnce(reply.promise)
    await click(el, 'tasks-groups-refresh')
    expect(shown(el, 'tasks-complete-confirm')).toBeNull()
    expect(document.activeElement).toBe(inRow(el, 'a', 'tasks-complete-button'))
    yes.click()
    reply.resolve(page(assigned, ''))
    await flush()
    expect(text(el, 'tasks-complete-button')).toBe('完成整项')
    expect(writes()).toEqual([])
  })

  it.each([
    ['timer', 'body'], ['window focus', 'body'], ['timer', 'search'], ['window focus', 'cancel'],
  ] as const)('restores focus only from inside the prompt on automatic reread (%s, %s)', async (trigger, focus) => {
    vi.useFakeTimers()
    assigned = [shared('a')]
    const el = await mountAt('/tasks')
    await clickIn(el, 'a', 'tasks-complete-button')
    const search = must(el, 'tasks-search-input')
    if (focus === 'cancel') must(el, 'tasks-complete-confirm-cancel').focus()
    else search.focus()
    if (focus === 'body') search.blur()
    if (trigger === 'timer') await vi.advanceTimersByTimeAsync(30_000)
    else window.dispatchEvent(new Event('focus'))
    await flush()
    expect(reads(ASSIGNED)).toBe(2)
    expect(shown(el, 'tasks-complete-confirm')).toBeNull()
    const expected = focus === 'cancel' ? inRow(el, 'a', 'tasks-complete-button')
      : focus === 'search' ? search : document.body
    expect(document.activeElement).toBe(expected)
    expect(writes()).toEqual([])
  })

  it.each(['click', 'Escape'])('restores focus on explicit cancellation (%s)', async (action) => {
    assigned = [shared('a')]
    const el = await mountAt('/tasks')
    await clickIn(el, 'a', 'tasks-complete-button')
    const yes = must(el, 'tasks-complete-confirm-yes')
    if (action === 'click') {
      yes.blur()
      await click(el, 'tasks-complete-confirm-cancel')
    } else {
      // Vue ignores a bubbling event stamped in the same millisecond as its listener.
      await new Promise((resolve) => setTimeout(resolve, 5))
      yes.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
      await flush()
    }
    expect(shown(el, 'tasks-complete-confirm')).toBeNull()
    expect(document.activeElement).toBe(inRow(el, 'a', 'tasks-complete-button'))
    expect(writes()).toEqual([])
  })

  it('dismisses on view, status, grouping, search and account changes and ignores stale confirmations', async () => {
    assigned = [shared('a')]
    const el = await mountAt('/tasks')
    try {
      for (const change of ['view', 'status', 'group', 'search', 'account']) {
        await clickIn(el, 'a', 'tasks-complete-button')
        const old = must(el, 'tasks-complete-confirm-yes')
        if (change === 'view') await click(el, 'tasks-view-switch-created')
        if (change === 'status') await click(el, 'tasks-status-switch-all')
        if (change === 'group') {
          const group = must(el, 'tasks-group-by') as HTMLSelectElement
          group.value = 'due'
          group.dispatchEvent(new Event('change'))
        }
        if (change === 'search') await typeInto(must(el, 'tasks-search-input'), 'Title')
        if (change === 'account') {
          localStorage.setItem('auth_token', 'group-reader-b')
          window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token' }))
        }
        await flush()
        expect(shown(el, 'tasks-complete-confirm'), change).toBeNull()
        if (change === 'account') expect(h_.loadTasksContext).toHaveBeenCalledTimes(2)
        old.click()
        expect(writes(), change).toEqual([])
      }
    } finally {
      localStorage.removeItem('auth_token')
      localStorage.removeItem('metasheet.tasks.statusFilter')
    }
  })

  it('drops a confirmation when the viewer resolves to a follower', async () => {
    const viewer = deferred<string>()
    h_.getCurrentUserId.mockReturnValueOnce(viewer.promise)
    assigned = [{ ...shared('a'), viewerAssigned: false, created_by: 'other' }]
    const el = await mountAt('/tasks')
    await clickIn(el, 'a', 'tasks-complete-button')
    const old = must(el, 'tasks-complete-confirm-yes')
    viewer.resolve('u1')
    await flush()
    expect(shown(el, 'tasks-complete-confirm')).toBeNull()
    expect(shown(el, 'tasks-complete-button')).toBeNull()
    old.click()
    expect(writes()).toEqual([])
  })

  it('leaves focus alone when it moves before opening or cancelling renders', async () => {
    assigned = [shared('a')]
    const el = await mountAt('/tasks')
    const search = must(el, 'tasks-search-input')
    must(el, 'tasks-complete-button').click()
    search.focus()
    await flush()
    expect(document.activeElement).toBe(search)
    await click(el, 'tasks-complete-confirm-cancel')
    expect(document.activeElement).toBe(search)
    await click(el, 'tasks-complete-button')
    const cancel = must(el, 'tasks-complete-confirm-cancel')
    cancel.focus()
    cancel.click()
    search.focus()
    await flush()
    expect(document.activeElement).toBe(search)
    expect(writes()).toEqual([])
  })
})

describe('/tasks — group loaded rows by due date', () => {
  const wednesday = 23

  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, wednesday, 12))
  })

  function dated(id: string, days: number, over: Partial<Row> = {}): Row {
    return row(id, { due_date: `2026-12-${wednesday + days}`, due_time: null, time_zone: 'UTC', ...over })
  }

  async function choose(el: HTMLElement, value: 'default' | 'due'): Promise<void> {
    const select = must(el, 'tasks-group-by') as HTMLSelectElement
    select.value = value
    select.dispatchEvent(new Event('change'))
    await flush()
  }

  function entries(el: HTMLElement) {
    const list = must(el, 'tasks-list')
    expect(shownAll(el, 'tasks-list')).toEqual([list])
    expect(list.tagName).toBe('UL')
    return Array.from(list.children, (item) => {
      expect(item.tagName).toBe('LI')
      if (item.getAttribute('data-testid') === 'tasks-list-group') {
        return [item.getAttribute('data-group'), item.querySelector('h2')?.textContent, text(item, 'tasks-list-group-count')]
      }
      expect(item.getAttribute('data-testid')).toBe('tasks-list-item')
      return text(item, 'tasks-list-item-link')
    })
  }

  it('starts at Default and keeps the plain list and its four-element dated rows intact', async () => {
    assigned = [dated('b', 1), dated('a', 0), dated('c', 1)]
    const el = await mountAt('/tasks')
    const select = must(el, 'tasks-group-by') as HTMLSelectElement
    expect(select.value).toBe('default')
    expect(select.labels?.[0]?.textContent).toBe('分组方式')
    expect(Array.from(select.options, (option) => [option.value, option.text])).toEqual([
      ['default', '默认'], ['due', '按截止日期'],
    ])
    expect(board(el)).not.toBeNull()
    await click(el, 'tasks-view-switch-following')
    expect(entries(el)).toEqual(['Title-b', 'Title-a', 'Title-c'])
    const list = must(el, 'tasks-list')
    expect(Array.from(list.childNodes).some((node) => node.nodeType === Node.COMMENT_NODE)).toBe(false)
    const original = list.innerHTML
    await choose(el, 'due')
    expect(entries(el)).toEqual([['today', '今天', '1 项'], 'Title-a', ['tomorrow', '明天', '2 项'], 'Title-b', 'Title-c'])
    for (const item of shownAll(el, 'tasks-list-item')) expect(item.children).toHaveLength(4)
    await choose(el, 'default')
    expect(must(el, 'tasks-list').innerHTML).toBe(original)
  })

  it('orders the seven headings and counts, preserving list order and row markup without a read', async () => {
    assigned = [
      row('none'), dated('week-b', 4), dated('tomorrow', 1), dated('earlier', -1, { status: 'done' }),
      dated('later', 5), dated('today', 0), dated('overdue', -1), dated('week-a', 2),
    ]
    const el = await mountAt('/tasks')
    await click(el, 'tasks-view-switch-following')
    const markup = () => new Map(shownAll(el, 'tasks-list-item').map((item) => [text(item, 'tasks-list-item-link'), item.outerHTML]))
    const plain = markup()
    const before = calls().length
    await choose(el, 'due')
    expect(calls()).toHaveLength(before)
    expect(entries(el)).toEqual([
      ['overdue', '已逾期', '1 项'], 'Title-overdue',
      ['today', '今天', '1 项'], 'Title-today',
      ['tomorrow', '明天', '1 项'], 'Title-tomorrow',
      ['week', '本周内', '2 项'], 'Title-week-b', 'Title-week-a',
      ['later', '以后', '1 项'], 'Title-later',
      ['earlier', '更早', '1 项'], 'Title-earlier',
      ['none', '无截止日期', '1 项'], 'Title-none',
    ])
    expect(markup()).toEqual(plain)
  })

  it('unmounts the assigned board and stops both personal reads until Default returns', async () => {
    seedGrouped()
    const el = await mountAt('/tasks')
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    const before = calls().length
    await choose(el, 'due')
    expect(board(el)).toBeNull()
    expect(entries(el)).toEqual([['none', '无截止日期', '6 项'], ...assigned.map((item) => item.title)])
    expect(calls()).toHaveLength(before)
    window.dispatchEvent(new Event('focus'))
    await flush()
    expect(reads(USER_GROUPS)).toBe(1)
    expect(reads(USER_PLACEMENTS)).toBe(1)
    await choose(el, 'default')
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    expect(reads(USER_GROUPS)).toBe(2)
    expect(reads(USER_PLACEMENTS)).toBe(2)
    expect(reads(ASSIGNED)).toBe(1)
  })

  it('keeps the choice across all views and detail, and resets it on a fresh page', async () => {
    assigned = [dated('t1', 0)]
    const el = await mountAt('/tasks')
    await choose(el, 'due')
    for (const view of ['following', 'created', 'delegated', 'any_role', 'assigned']) {
      await click(el, `tasks-view-switch-${view}`)
      expect((must(el, 'tasks-group-by') as HTMLSelectElement).value).toBe('due')
      expect(entries(el)).toEqual([['today', '今天', '1 项'], 'Title-t1'])
    }
    await go('/tasks/t1')
    await go('/tasks')
    expect((must(el, 'tasks-group-by') as HTMLSelectElement).value).toBe('due')
    expect(entries(el)).toEqual([['today', '今天', '1 项'], 'Title-t1'])
    expect(reads(USER_GROUPS)).toBe(1)
    expect(reads(USER_PLACEMENTS)).toBe(1)
    await go('/task-lists/tl_1')
    expect(shown(el, 'tasks-group-by')).toBeNull()
    await go('/tasks')
    expect((must(el, 'tasks-group-by') as HTMLSelectElement).value).toBe('default')
    expect(board(el)).not.toBeNull()
  })

  it('keeps the choice when the status or the title search changes', async () => {
    assigned = [dated('t1', 0)]
    const el = await mountAt('/tasks')
    await choose(el, 'due')
    await click(el, 'tasks-status-switch-all')
    expect((must(el, 'tasks-group-by') as HTMLSelectElement).value).toBe('due')
    expect(entries(el)).toEqual([['today', '今天', '1 项'], 'Title-t1'])
    const input = must(el, 'tasks-search-input') as HTMLInputElement
    input.value = 'Title'
    input.dispatchEvent(new Event('input'))
    await flush()
    vi.advanceTimersByTime(TASK_SEARCH_DEBOUNCE_MS)
    await flush()
    expect(calls().filter(([path]) => path.includes('q=Title'))).toHaveLength(1)
    expect((must(el, 'tasks-group-by') as HTMLSelectElement).value).toBe('due')
    expect(entries(el)).toEqual([['today', '今天', '1 项'], 'Title-t1'])
  })

  it('keeps focus on a row action when its row moves to another group', async () => {
    const now = new Date(2026, 11, wednesday, 12).getTime()
    const timed = (id: string, minutes: number) => row(id, {
      due_date: '2026-12-23', due_time: '12:00:00', time_zone: 'UTC', due_at: new Date(now + minutes * 60_000).toISOString(),
    })
    assigned = [timed('first', 1), timed('second', 3), timed('third', 60)]
    const el = await mountAt('/tasks')
    await choose(el, 'due')
    const action = (id: string) => shownAll(el, 'tasks-list-item')
      .find((item) => text(item, 'tasks-list-item-link') === `Title-${id}`)!.querySelector<HTMLElement>('button, [data-testid="tasks-row-detail-action"]')!
    const first = action('first')
    first.focus()
    expect(document.activeElement).toBe(first)
    vi.advanceTimersByTime(61_000)
    await flush()
    expect(entries(el)).toEqual([['overdue', '已逾期', '1 项'], 'Title-first', ['today', '今天', '2 项'], 'Title-second', 'Title-third'])
    expect(document.activeElement).toBe(first)
  })

  it('keeps the truncated notice and groups only loaded rows until Load more adds to them', async () => {
    h_.tasksReply.mockResolvedValueOnce(jsonResponse(200, { items: [row('none'), dated('first', 1)], total: 4 }))
      .mockResolvedValueOnce(jsonResponse(200, { items: [dated('second', 1), dated('today', 0)], total: 4 }))
    const el = await mountAt('/tasks')
    await choose(el, 'due')
    expect(text(el, 'tasks-list-truncated')).toBe('共 4 条任务，已加载 2 条；可加载更多或按标题搜索')
    expect(entries(el)).toEqual([['tomorrow', '明天', '1 项'], 'Title-first', ['none', '无截止日期', '1 项'], 'Title-none'])
    expect(h_.tasksReply).toHaveBeenCalledTimes(1)
    await click(el, 'tasks-list-load-more')
    expect(h_.tasksReply).toHaveBeenCalledTimes(2)
    expect(entries(el)).toEqual([
      ['today', '今天', '1 项'], 'Title-today',
      ['tomorrow', '明天', '2 项'], 'Title-first', 'Title-second',
      ['none', '无截止日期', '1 项'], 'Title-none',
    ])
    expect(shown(el, 'tasks-list-truncated')).toBeNull()
    expect(shown(el, 'tasks-list-load-more')).toBeNull()
    expect(reads(USER_GROUPS)).toBe(1)
    expect(reads(USER_PLACEMENTS)).toBe(1)
  })

  it.each([
    { action: 'complete', status: 'open', next: 'done', button: 'reopen', request: 'POST /api/tasks/t1/complete {"wholeTaskConfirmed":false}' },
    { action: 'reopen', status: 'done', next: 'open', button: 'complete', request: 'POST /api/tasks/t1/reopen {"scope":"self","wholeTaskConfirmed":false}' },
  ] as const)('guards $action per row and regroups the result after reload', async ({ action, status, next, button, request }) => {
    assigned = ['t1', 't2'].map((id) => dated(id, -1, { status, completion_mode: 'any' }))
    const el = await mountAt('/tasks')
    await choose(el, 'due')
    const [first, other] = shownAll(el, `tasks-${action}-button`)
    const pending = deferred<Response>()
    h_.apiFetch.mockReturnValueOnce(pending.promise)
    first.click()
    first.click()
    await flush()
    expect(writes()).toEqual([request])
    expect(disabled(first)).toBe(true)
    expect(disabled(other)).toBe(false)
    assigned = [{ ...assigned[0], status: next }, assigned[1]]
    pending.resolve(jsonResponse(200, { done: next === 'done' }))
    await flush()
    expect(reads(ASSIGNED)).toBe(2)
    expect(disabled(must(el, `tasks-${button}-button`))).toBe(false)
    expect(entries(el)).toEqual([
      ['overdue', '已逾期', '1 项'], next === 'open' ? 'Title-t1' : 'Title-t2',
      ['earlier', '更早', '1 项'], next === 'done' ? 'Title-t1' : 'Title-t2',
    ])
    // The second click of a double click lands on the button that took the place.
    const taken = shownAll(el, 'tasks-list-item').find((item) => item.dataset.taskId === 't1')!
    must(taken, `tasks-${button}-button`).dispatchEvent(new MouseEvent('click', { bubbles: true, detail: 2 }))
    await flush()
    expect(writes()).toEqual([request])
  })

  it.each([
    { action: 'complete', status: 'open', next: 'done' },
    { action: 'reopen', status: 'done', next: 'open' },
  ] as const)('focus follows the row that $action moved to another group, not its button', async ({ action, status, next }) => {
    assigned = ['t1', 't2'].map((id) => dated(id, -1, { status, completion_mode: 'any' }))
    const el = await mountAt('/tasks')
    await choose(el, 'due')
    const button = must(el, `tasks-${action}-button`)
    button.focus()
    h_.apiFetch.mockResolvedValueOnce(jsonResponse(200, { done: next === 'done' }))
    button.click()
    assigned = [{ ...assigned[0], status: next }, assigned[1]]
    await flush()
    expect(button.isConnected).toBe(false)
    expect(document.activeElement).toBe(shownAll(el, 'tasks-list-item').find((item) => item.dataset.taskId === 't1'))
  })

  it.each(['default', 'due'] as const)('focus goes to the nearest row, then to the status choice, as completed rows leave a %s list', async (grouping) => {
    window.localStorage.setItem('metasheet.tasks.statusFilter', 'open')
    assigned = ['t1', 't2', 't3'].map((id) => dated(id, 0, { completion_mode: 'any' }))
    h_.tasksReply.mockImplementation(() => {
      const items = assigned.filter((item) => item.status === 'open')
      return jsonResponse(200, { items, total: items.length })
    })
    const el = await mountAt('/tasks')
    await choose(el, grouping)
    const complete = async (id: string) => {
      const row = Array.from(el.querySelectorAll<HTMLElement>('[data-task-id]')).find((item) => item.dataset.taskId === id)!
      const button = must(row, 'tasks-complete-button')
      button.focus()
      button.click()
      assigned = assigned.map((item) => (item.id === id ? { ...item, status: 'done' } : item))
      await flush()
    }
    await complete('t2')
    expect((document.activeElement as HTMLElement).dataset.taskId).toBe('t3')
    await complete('t3')
    expect((document.activeElement as HTMLElement).dataset.taskId).toBe('t1')
    await complete('t1')
    expect(document.activeElement).toBe(must(el, 'tasks-status-switch-open'))
    window.localStorage.removeItem('metasheet.tasks.statusFilter')
  })

  it.each([
    ['default', 'tasks-list-item', true],
    ['default', 'tasks-list-item-link', true],
    ['due', 'tasks-complete-button', true],
    ['default', 'tasks-complete-button', false],
    ['due', 'tasks-list-item-link', false],
  ] as const)('follows the last focused row through a %s reload from %s only if it survives (%s)', async (grouping, control, survives) => {
    assigned = ['a', 'b', 'c'].map((id) => dated(id, 0, { completion_mode: 'any' }))
    const el = await mountAt('/tasks')
    await choose(el, grouping)
    const pending = deferred<Response>()
    h_.completeReply.mockReturnValueOnce(pending.promise)
    const action = inRow(el, 'a', 'tasks-complete-button')
    action.focus()
    action.click()
    await flush()
    inRow(el, 'b', 'tasks-list-item-link').focus()
    const last = control === 'tasks-list-item' ? rowOf(el, 'c') : inRow(el, 'c', control)
    if (control === 'tasks-list-item') last.tabIndex = -1
    last.focus()
    expect(document.activeElement).toBe(last)
    assigned = assigned.filter((item) => survives || item.id !== 'c')
    pending.resolve(jsonResponse(200, { done: true }))
    await flush()
    expect(last.isConnected).toBe(false)
    expect(document.activeElement).toBe(survives ? rowOf(el, 'c') : document.body)
  })

  it.each([
    ['a', 'serial'], ['a', 'older read first'], ['a', 'newer read first'],
    ['b', 'serial'], ['b', 'older read first'], ['b', 'newer read first'],
    ['b', 'moved away'],
  ] as const)('keeps the last keyboard action’s neighbour when %s completes first (%s)', async (first, order) => {
    const ids = order === 'newer read first' ? ['a', 'before', 'b', 'c'] : ['a', 'b', 'c']
    assigned = ids.map((id) => row(id, { completion_mode: 'any' }))
    const el = await mountAt('/tasks')
    const writesById = { a: deferred<Response>(), b: deferred<Response>() }
    const older = deferred<Response>()
    const newer = deferred<Response>()
    h_.tasksReply.mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise)
    for (const id of ['a', 'b'] as const) {
      h_.completeReply.mockReturnValueOnce(writesById[id].promise)
      const action = inRow(el, id, 'tasks-complete-button')
      action.focus()
      action.click()
      await flush()
    }
    expect(writes()).toEqual(['a', 'b'].map((id) => `POST /api/tasks/${id}/complete {"wholeTaskConfirmed":false}`))
    writesById[first].resolve(jsonResponse(200, { done: true }))
    await flush()
    const partial = page(assigned.filter((item) => item.id !== first), '')
    if (order === 'serial') {
      older.resolve(partial)
      await flush()
      expect(document.activeElement).toBe(rowOf(el, first === 'a' ? 'b' : 'c'))
    }
    writesById[first === 'a' ? 'b' : 'a'].resolve(jsonResponse(200, { done: true }))
    await flush()
    expect(reads(ASSIGNED)).toBe(3)
    if (order === 'moved away') {
      const search = must(el, 'tasks-search-input')
      search.focus()
      search.blur()
    }
    if (order === 'older read first' || order === 'moved away') {
      older.resolve(partial)
      await flush()
      must(el, 'tasks-list-loading')
      expect(document.activeElement).toBe(document.body)
    }
    newer.resolve(page(assigned.filter((item) => item.id !== 'a' && item.id !== 'b'), ''))
    await flush()
    expect(document.activeElement).toBe(order === 'moved away' ? document.body : rowOf(el, 'c'))
    if (order === 'newer read first') {
      older.resolve(partial)
      await flush()
      expect(document.activeElement).toBe(rowOf(el, 'c'))
    }
  })

  const orders = ['cab', 'cba', 'acb', 'abc', 'bca', 'bac']
  const completionCases = orders.flatMap((actions) => {
    const pair = actions.slice(0, 2)
    return [
      { actions: pair, replies: pair },
      { actions: pair, replies: pair[1] + pair[0] },
      ...orders.map((replies) => ({ actions, replies })),
    ]
  })
  it.each(completionCases)('keeps keyboard focus through completions $actions answered $replies', async ({ actions, replies }) => {
    assigned = ['c', 'a', 'b'].map((id) => row(id, { completion_mode: 'any' }))
    const el = await mountAt('/tasks')
    expect(rowOrder(el, 'tasks-list-item')).toEqual(['c', 'a', 'b'])
    const pending = new Map([...actions].map((id) => [id, deferred<Response>()]))
    for (const [id, write] of pending) {
      h_.completeReply.mockReturnValueOnce(write.promise)
      const button = inRow(el, id, 'tasks-complete-button')
      button.focus()
      button.click()
      await flush()
    }
    expect(writes()).toEqual([...actions].map((id) => `POST /api/tasks/${id}/complete {"wholeTaskConfirmed":false}`))
    const last = actions[actions.length - 1]
    const neighbours = last === 'a' ? 'abc' : last === 'b' ? 'bac' : 'cab'
    for (const id of replies) {
      assigned = assigned.filter((item) => item.id !== id)
      pending.get(id)!.resolve(jsonResponse(200, { done: true }))
      await flush()
      const target = [...neighbours].find((candidate) => assigned.some((item) => item.id === candidate))
      expect(document.activeElement).toBe(target ? rowOf(el, target) : must(el, 'tasks-status-switch-open'))
    }
  })

  it.each(['zh', 'en'] as const)('names the focused flat and board rows by title and keeps the action names (%s)', async (locale) => {
    h_.isZh = locale === 'zh'
    seedGrouped()
    assigned = assigned.map((item) => ({ ...item, completion_mode: 'any' }))
    const el = await mountAt('/tasks')
    const groups = deferred<Response>()
    h_.userGroupsReply.mockReturnValueOnce(groups.promise)
    const action = inRow(el, 't4', 'tasks-complete-button')
    expect(action.getAttribute('aria-label')).toBe(h_.isZh ? '完成任务「Title-t4」' : 'Complete task "Title-t4"')
    action.focus()
    action.click()
    assigned = assigned.map((item) => item.id === 't4' ? { ...item, status: 'done', title: '新标题 New title' } : item)
    await flush()
    const checkFocus = () => {
      const target = rowOf(el, 't4')
      expect(document.activeElement).toBe(target)
      expect(target.getAttribute('tabindex')).toBe('-1')
      expect(target.getAttribute('aria-label')).toBe('新标题 New title')
      expect(target.hasAttribute('aria-labelledby')).toBe(false)
      expect(target.hasAttribute('aria-describedby')).toBe(false)
      expect(must(target, 'tasks-reopen-button').getAttribute('aria-label')).toBe(
        h_.isZh ? '重启任务「新标题 New title」' : 'Reopen task "新标题 New title"',
      )
    }
    expect(board(el)).toBeNull()
    checkFocus()
    groups.resolve(page(userGroups, ''))
    await flush()
    expect(board(el)).not.toBeNull()
    checkFocus()
    expect(rowOf(el, 't3').getAttribute('aria-label')).toBe('Title-t3')
    expect(writes()).toEqual(['POST /api/tasks/t4/complete {"wholeTaskConfirmed":false}'])
  })

  it.each(['forward', 'backward'] as const)('uses the displayed due order across pages to look %s after reloading page one', async (direction) => {
    const first = [dated('later', 2), dated('earlier', -1), dated('after', 1), dated('before', -1)]
    const second = [dated('acted', 0, { completion_mode: 'any' }), dated('gone', 0)]
    h_.tasksReply.mockResolvedValueOnce(jsonResponse(200, { items: first, total: 6 }))
      .mockResolvedValueOnce(jsonResponse(200, { items: second, total: 6 }))
    const el = await mountAt('/tasks')
    await choose(el, 'due')
    await click(el, 'tasks-list-load-more')
    expect(rowOrder(el, 'tasks-list-item')).toEqual(['earlier', 'before', 'acted', 'gone', 'after', 'later'])
    const items = direction === 'forward' ? first : first.filter((item) => item.id === 'earlier' || item.id === 'before')
    h_.tasksReply.mockResolvedValueOnce(jsonResponse(200, { items, total: items.length + 1 }))
    const button = inRow(el, 'acted', 'tasks-complete-button')
    button.focus()
    await clickIn(el, 'acted', 'tasks-complete-button')
    must(el, 'tasks-list-load-more')
    const target = rowOf(el, direction === 'forward' ? 'after' : 'before')
    expect(document.activeElement).toBe(target)
    expect(target.getAttribute('aria-label')).toBe(text(target, 'tasks-list-item-link'))
  })

  it('follows the old board order even when the surviving rows change places', async () => {
    seedGrouped()
    assigned = assigned.map((item) => ({ ...item, completion_mode: 'any' }))
    const el = await mountAt('/tasks')
    expect(rowOrder(el, 'tasks-list-item')).toEqual(['t5', 't2', 't6', 't3', 't4', 't1'])
    const action = inRow(el, 't2', 'tasks-complete-button')
    action.focus()
    action.click()
    assigned = assigned.filter((item) => item.id !== 't2')
    userPlacements = []
    await flush()
    expect(rowOrder(el, 'tasks-list-item')).toEqual(['t1', 't3', 't4', 't5', 't6'])
    expect(document.activeElement).toBe(rowOf(el, 't6'))
  })

  it.each(['default', 'due'] as const)('uses the first displayed %s row when every old row is gone', async (grouping) => {
    assigned = [row('a', { completion_mode: 'any' }), row('b')]
    const el = await mountAt('/tasks')
    await choose(el, grouping)
    assigned = [row('server-first'), dated('shown-first', 0)]
    userGroups = [userGroup('tg_def', '默认分组', 0, true)]
    userPlacements = [at('tg_def', 'shown-first', 0)]
    const button = inRow(el, 'a', 'tasks-complete-button')
    button.focus()
    button.click()
    await flush()
    expect(rowOrder(el, 'tasks-list-item')).toEqual(['shown-first', 'server-first'])
    expect(document.activeElement).toBe(rowOf(el, 'shown-first'))
  })

  it('leaves focus alone when the viewer moved it during a row action or never had it there', async () => {
    assigned = ['t1', 't2'].map((id) => dated(id, -1, { completion_mode: 'any' }))
    const el = await mountAt('/tasks')
    await choose(el, 'due')
    const first = must(el, 'tasks-complete-button')
    first.focus()
    first.click()
    must(el, 'tasks-search-input').focus()
    await flush()
    expect(document.activeElement).toBe(must(el, 'tasks-search-input'))
    ;(document.activeElement as HTMLElement).blur()
    must(el, 'tasks-complete-button').click()
    await flush()
    expect(document.activeElement).toBe(document.body)
  })
})

describe('/tasks — the due filter, the order and the board', () => {
  const STATUS_KEY = 'metasheet.tasks.statusFilter'
  type Server = 'current' | 'older, by offset' | 'older, by cursor'
  let server: Server = 'current'

  // Only the due filter `none` is applied here; the other values and the orders are named back.
  function reply(_view: string | null, _status: string | null, params: URLSearchParams): Response {
    const due = params.get('due') ?? 'any'
    const items = server === 'current' && due === 'none' ? assigned.filter((item) => !item.due_date) : assigned
    return jsonResponse(200, {
      items,
      total: items.length,
      ...(server === 'older, by offset' ? {} : { nextCursor: null }),
      ...(server === 'current' && (params.has('due') || params.has('sort')) ? { applied: { sort: params.get('sort'), due } } : {}),
    })
  }

  beforeEach(() => {
    server = 'current'
    window.localStorage.setItem(STATUS_KEY, 'all')
    seedGrouped()
    assigned = assigned.map((item) => (item.id === 't2' ? { ...item, due_date: '2031-01-01', due_time: null, time_zone: 'UTC' } : item))
    h_.tasksReply.mockImplementation(reply)
  })
  afterEach(() => window.localStorage.removeItem(STATUS_KEY))

  async function choose(el: HTMLElement, testid: string, value: string): Promise<void> {
    const select = must(el, testid) as HTMLSelectElement
    select.value = value
    select.dispatchEvent(new Event('change'))
    await flush()
  }

  const taskReads = () => calls().filter(([path]) => path.startsWith('/api/tasks?'))

  it.each([
    [503, 'none', 'stay'], [200, 'none', 'stay'],
    [503, 'any', 'stay'], [200, 'any', 'stay'],
    [503, 'none', 'search'], [200, 'any', 'removed row'], [503, 'any', 'unfocused'],
  ] as const)('keeps keyboard focus when refresh removes the board (%s, due %s, %s)', async (status, due, move) => {
    const el = await mountAt('/tasks')
    if (due !== 'any') await choose(el, 'tasks-due-filter', due)
    const rows = deferred<Response>()
    h_.tasksReply.mockReturnValueOnce(rows.promise)
    const refresh = must(board(el)!, 'tasks-groups-refresh')
    if (move !== 'unfocused') refresh.focus()
    refresh.click()
    await flush()
    expect(disabled(refresh)).toBe(true)
    refresh.blur()
    if (move === 'search') must(el, 'tasks-search-input').focus()
    if (move === 'removed row') inRow(el, 't3', 'tasks-list-item-link').focus()
    rows.resolve(jsonResponse(status, { items: [], total: 0, nextCursor: null, applied: { due, sort: null } }))
    await flush()
    expect(board(el)).toBeNull()
    must(el, status === 503 ? 'tasks-list-error' : 'tasks-list-empty')
    const fallback = must(el, due === 'any' ? 'tasks-status-switch-all' : 'tasks-list-refresh')
    expect(document.activeElement).toBe(move === 'stay' ? fallback : move === 'search' ? must(el, 'tasks-search-input') : document.body)
    if (move === 'stay' && due === 'none') {
      const reads = taskReads().length
      const enter = (repeat: boolean) => new KeyboardEvent('keydown', { key: 'Enter', repeat, bubbles: true, cancelable: true })
      // jsdom does not click a button for an uncancelled Enter.
      if (fallback.dispatchEvent(enter(true))) fallback.click()
      await flush()
      expect(taskReads()).toHaveLength(reads)
      expect(document.activeElement).toBe(fallback)
      expect(fallback.dispatchEvent(enter(false))).toBe(true)
    }
  })

  it.each(['board', 'unavailable', 'moved'] as const)('restores focus after a no-due-date retry removes the top refresh (%s)', async (outcome) => {
    const el = await mountAt('/tasks')
    await choose(el, 'tasks-due-filter', 'none')
    h_.tasksReply.mockResolvedValueOnce(jsonResponse(503, {}))
    const refresh = must(board(el)!, 'tasks-groups-refresh')
    refresh.focus()
    refresh.click()
    await flush()
    const retry = must(el, 'tasks-list-refresh')
    expect(document.activeElement).toBe(retry)

    const groups = deferred<Response>()
    h_.userGroupsReply.mockReturnValueOnce(groups.promise)
    expect(retry.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }))).toBe(true)
    retry.click()
    await flush()
    expect(retry.isConnected).toBe(false)
    expect(board(el)).toBeNull()
    if (outcome === 'moved') {
      const search = must(el, 'tasks-search-input')
      search.focus()
      search.blur()
    }
    groups.resolve(outcome === 'unavailable' ? jsonResponse(503, {}) : page(userGroups, ''))
    await flush()
    if (outcome === 'unavailable') {
      must(el, 'tasks-groups-unavailable')
      expect(document.activeElement).toBe(must(el, 'tasks-status-switch-all'))
    } else {
      const restored = must(board(el)!, 'tasks-groups-refresh')
      expect(document.activeElement).toBe(outcome === 'moved' ? document.body : restored)
    }
  })

  it.each([
    ['zh', 'first'], ['en', 'first'], ['zh', 'more'], ['en', 'refresh'],
  ] as const)('explains a wider searchIn for title search alone (%s, %s)', async (locale, read) => {
    vi.useFakeTimers()
    h_.isZh = locale === 'zh'
    const el = await mountAt('/tasks')
    if (read !== 'first') h_.tasksReply.mockResolvedValueOnce(jsonResponse(200, { items: [row('t1')], total: 2, nextCursor: 'next' }))
    h_.tasksReply.mockImplementation((_view, _status, params: URLSearchParams) => jsonResponse(200, {
      items: [], total: 0, nextCursor: null,
      applied: { due: params.get('due') ?? 'any', sort: params.get('sort'), searchIn: 'text' },
    }))
    await typeInto(must(el, 'tasks-search-input'), 'Title')
    await vi.advanceTimersByTimeAsync(TASK_SEARCH_DEBOUNCE_MS)
    await flush()
    if (read === 'more') await click(el, 'tasks-list-load-more')
    if (read === 'refresh') await click(el, 'tasks-groups-refresh')
    expect(text(el, read === 'more' ? 'tasks-list-load-more-error' : 'tasks-list-error')).toBe(locale === 'zh'
      ? '服务器暂不支持仅按标题搜索，请清空搜索框后重试。'
      : 'The server does not support title-only search. Clear the search box and try again.')
    expect(rowOrder(el, 'tasks-list-item')).toEqual(read === 'more' ? ['t1'] : [])
    if (read === 'first') await choose(el, 'tasks-sort', 'updated_desc')
    else await choose(el, 'tasks-due-filter', 'none')
    expect(text(el, 'tasks-list-error')).toBe(locale === 'zh'
      ? '服务器暂不支持所选的截止日期筛选或排序方式，请更改选择。'
      : 'The server does not support this due date filter or order yet. Please change your choice.')
  })

  it('sends each choice with the viewer zone, and the default without either', async () => {
    const zone = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ timeZone: 'Asia/Taipei' } as Intl.ResolvedDateTimeFormatOptions)
    try {
      const el = await mountAt('/tasks')
      await choose(el, 'tasks-due-filter', 'none')
      await choose(el, 'tasks-sort', 'due_asc')
      await choose(el, 'tasks-due-filter', 'any')
      await choose(el, 'tasks-sort', 'default')
    } finally {
      zone.mockRestore()
    }
    const plain = ['/api/tasks?view=assigned&status=all', { assertSession: expect.any(Function) }]
    const extended = { headers: { 'x-viewer-time-zone': 'Asia/Taipei' }, assertSession: expect.any(Function) }
    expect(taskReads()).toEqual([
      plain,
      ['/api/tasks?view=assigned&status=all&due=none', extended],
      ['/api/tasks?view=assigned&status=all&due=none&sort=due_asc', extended],
      ['/api/tasks?view=assigned&status=all&sort=due_asc', extended],
      plain,
    ])
  })

  it('a due filter keeps the board: the task it hides keeps its place, and the note does not blame the status', async () => {
    const el = await mountAt('/tasks')
    await choose(el, 'tasks-due-filter', 'none')
    expect(layout(el)[0]).toEqual(['tg_def', ['t5', 't6'], ['t3']])
    expect(shown(el, 'tasks-groups-reorder-off')).toBeNull()
    expect(text(el, 'tasks-groups-hidden-by-filter')).toBe('另有 1 项已分组任务不在当前筛选结果中，未显示')
    expect(shown(el, 'tasks-list-refresh')).toBeNull()
    await clickIn(el, 't6', 'tasks-group-move-up')
    expect(writes()).toEqual(['PUT /api/task-groups/items/t6 {"groupId":null,"position":0,"expectedGroupId":null}'])
    expect(userPlacements.filter((p) => p.groupId === 'tg_def').sort((a, b) => a.position - b.position).map((p) => p.taskId)).toEqual(['t6', 't5', 't2'])
  })

  it('a chosen order is one flat list that writes no positions; the default brings the board back', async () => {
    const el = await mountAt('/tasks')
    const before = layout(el)
    await choose(el, 'tasks-sort', 'updated_desc')
    expect(board(el)).toBeNull()
    expect(shownAll(el, 'tasks-list-item-link').map((link) => link.textContent?.trim())).toEqual(assigned.map((item) => item.title))
    expect(shown(el, 'tasks-group-drag-handle')).toBeNull()
    must(el, 'tasks-list-refresh')
    await choose(el, 'tasks-sort', 'default')
    expect(layout(el)).toEqual(before)
    expect(writes()).toEqual([])
  })

  it('Load more and the quiet refresh carry both choices and the viewer zone', async () => {
    vi.useFakeTimers()
    const zone = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ timeZone: 'Asia/Taipei' } as Intl.ResolvedDateTimeFormatOptions)
    try {
      const el = await mountAt('/tasks')
      await choose(el, 'tasks-due-filter', 'none')
      await choose(el, 'tasks-sort', 'due_asc')
      h_.tasksReply.mockImplementation((_view, _status, params: URLSearchParams) => jsonResponse(200, {
        items: [assigned[params.has('cursor') ? 1 : 0]], total: 2, nextCursor: params.has('cursor') ? null : 'next',
        applied: { sort: 'due_asc', due: 'none' },
      }))
      h_.apiFetch.mockClear()
      await click(el, 'tasks-list-refresh')
      await click(el, 'tasks-list-load-more')
      const extended = { headers: { 'x-viewer-time-zone': 'Asia/Taipei' }, assertSession: expect.any(Function) }
      expect(taskReads().map(([path, options]) => [Object.fromEntries(new URLSearchParams(path.split('?')[1])), options])).toEqual([
        [{ view: 'assigned', status: 'all', due: 'none', sort: 'due_asc' }, extended],
        [{ view: 'assigned', status: 'all', due: 'none', sort: 'due_asc', cursor: 'next', limit: '100' }, extended],
      ])
    } finally {
      zone.mockRestore()
      vi.useRealTimers()
    }
  })

  it('a failed quiet read on the new day leaves the day open, so the next check reads again', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 23, 23, 59, 45))
    try {
      const el = await mountAt('/tasks')
      await choose(el, 'tasks-due-filter', 'today')
      h_.tasksReply.mockImplementationOnce(() => jsonResponse(500, {}))
      // The board's own refresh fails after midnight and keeps the old rows.
      await vi.advanceTimersByTimeAsync(30_000)
      await flush()
      must(el, 'tasks-list')
      const before = taskReads().length
      await choose(el, 'tasks-group-by', 'due')
      expect(taskReads().length).toBe(before)
      await vi.advanceTimersByTimeAsync(60_000)
      await flush()
      expect(taskReads().length).toBe(before + 1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('a failed day check itself is tried again until it succeeds', async () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 23, 23, 59, 45))
    try {
      const el = await mountAt('/tasks')
      await choose(el, 'tasks-due-filter', 'today')
      await choose(el, 'tasks-group-by', 'due')
      h_.tasksReply.mockImplementationOnce(() => jsonResponse(500, {}))
      const before = taskReads().length
      await vi.advanceTimersByTimeAsync(60_000)
      await flush()
      expect(taskReads().length).toBe(before + 1)
      must(el, 'tasks-list-error')
      await vi.advanceTimersByTimeAsync(180_000)
      await flush()
      expect(taskReads().length).toBe(before + 2)
      expect(shown(el, 'tasks-list-error')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it.each([500, 200])('rows read again during a move leave the board standing (PUT %s)', async (status) => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2026, 11, 23, 23, 59, 45))
    const errors = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    try {
      const el = await mountAt('/tasks')
      await choose(el, 'tasks-due-filter', 'today')
      const answer = deferred<Response>()
      h_.userPlaceReply.mockReturnValueOnce(answer.promise)
      await clickIn(el, 't6', 'tasks-group-move-up')
      assigned = [row('new')]
      await vi.advanceTimersByTimeAsync(60_000)
      await flush()
      must(el, 'tasks-group')
      expect(errors.mock.calls.filter(([message]) => String(message).includes('Unhandled error'))).toEqual([])
      expect(layout(el)[0]).toEqual(['tg_def', [], ['new']])
      expect(shownAll(el, 'tasks-list-item-link').map((link) => link.textContent?.trim())).toEqual(['Title-new'])
      expect(disabled(inRow(el, 'new', 'tasks-group-add-to-order'))).toBe(true)
      await pick(el, 'new', 'tg_b')
      const original = 'PUT /api/task-groups/items/t6 {"groupId":null,"position":1,"expectedGroupId":null}'
      expect(writes()).toEqual([original])
      userPlacements = [at('tg_a', 'new', 0)]
      answer.resolve(jsonResponse(status, status === 200 ? { taskId: 't6', groupId: 'tg_def', position: 1 } : {}))
      await flush()
      expect(shownAll(el, 'tasks-list-item-link').map((link) => link.textContent?.trim())).toEqual(['Title-new'])
      expect(writes()).toEqual([original])
      expect(board(el)?.getAttribute('aria-busy')).toBe('false')
      if (status === 200) {
        expect(layout(el)[1]).toEqual(['tg_a', ['new'], []])
        await pick(el, 'new', '')
        expect(writes()).toEqual([original, 'PUT /api/task-groups/items/new {"groupId":null,"position":0}'])
      } else {
        expect(layout(el)[0]).toEqual(['tg_def', [], ['new']])
      }
    } finally {
      errors.mockRestore()
      vi.useRealTimers()
    }
  })

  it('offers a refresh of the rows and the groups when the groups could not be read', async () => {
    h_.userGroupsReply.mockImplementationOnce(() => jsonResponse(500, {}))
    const el = await mountAt('/tasks')
    must(el, 'tasks-groups-unavailable')
    const before = taskReads().length
    await click(el, 'tasks-groups-refresh')
    expect(taskReads().length).toBe(before + 1)
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
  })

  it.each(['older, by offset', 'older, by cursor'] as const)('shows nothing of the wider answer of a server that is %s', async (kind) => {
    server = kind
    const el = await mountAt('/tasks')
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
    await choose(el, 'tasks-due-filter', 'today')
    expect(shownAll(el, 'tasks-list-item')).toEqual([])
    expect(text(el, 'tasks-list-error')).toBe('服务器暂不支持所选的截止日期筛选或排序方式，请更改选择。')
    expect((must(el, 'tasks-due-filter') as HTMLSelectElement).value).toBe('today')
    assigned = []
    await choose(el, 'tasks-due-filter', 'week')
    must(el, 'tasks-list-error')
    expect(shown(el, 'tasks-list-empty')).toBeNull()
    seedGrouped()
    await choose(el, 'tasks-due-filter', 'any')
    expect(layout(el)).toEqual(GROUPED_LAYOUT)
  })
})

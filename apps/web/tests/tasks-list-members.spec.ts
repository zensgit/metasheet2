import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createApp, defineComponent, h, nextTick, ref, type App as VueApp } from 'vue'
import { createMemoryHistory, createRouter, RouterView, type Router } from 'vue-router'

/**
 * M4 FE-6 — the members dialog of the list page (TaskListMembersDialog.vue mounted by
 * TaskListView.vue; docs/development/task-m4-frontend-design-20261007.md §4.0, §5.1–§5.3, §10.1).
 *
 * Backend: the member routes (`GET` / `POST /api/task-lists/:id/members`, `PATCH` / `DELETE
 * …/members/:userId`, `POST …/transfer-owner`) are PR-3a S6 — built on the PR-3a branch, not on
 * main. These cells are coded to that contract and mock the transport.
 *
 * Mock face: `apiFetch` plays the backend by path over a small in-memory state (a member write
 * changes the roster the next read returns; a transfer also changes the list's `ownerId` and the
 * viewer's `myRole`), so the REAL tasksApi client builds every request and parses every answer —
 * request bodies are asserted as the client serialized them. Also mocked: `loadTasksContext`,
 * `notifyTasksChanged` (the badge bus, which no member write may touch), `useAuth` (the viewer's
 * own id) and `useLocale` (ZH). The lists bus is the real module; cells subscribe a spy to it. The
 * router is real: `/task-lists/:id` on TaskListView (the instance is reused across ids), `/tasks`
 * and `/tasks/:id` on a stand-in page.
 */

const h_ = vi.hoisted(() => ({
  apiFetch: vi.fn(),
  loadTasksContext: vi.fn(),
  notifyTasksChanged: vi.fn(),
  getCurrentUserId: vi.fn(),
  /** `GET /api/task-lists/:id` (decoded id). */
  listReply: vi.fn(),
  /** `POST /api/task-lists/:id/archive` (id). */
  archiveReply: vi.fn(),
  /** `GET /api/task-lists/:id/members?…` (id, query). */
  membersReply: vi.fn(),
  /** `POST /api/task-lists/:id/members` (id, serialized body). */
  addMemberReply: vi.fn(),
  /** `PATCH /api/task-lists/:id/members/:userId` (id, user id, serialized body). */
  roleReply: vi.fn(),
  /** `DELETE /api/task-lists/:id/members/:userId` (id, user id). */
  removeMemberReply: vi.fn(),
  /** `POST /api/task-lists/:id/transfer-owner` (id, serialized body). */
  transferReply: vi.fn(),
  /** `GET /api/tasks/people?ids=…` (query): the people lookup that names the roster. */
  peopleReply: vi.fn(),
  searchReply: vi.fn(),
}))

vi.mock('../src/utils/api', () => ({
  apiFetch: h_.apiFetch,
  // No org header: the account-switch cells compare the token's subject.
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
    locale: ref('zh-CN'),
    isZh: ref(true),
    setLocale: vi.fn(),
  }),
}))

import TaskListView from '../src/views/tasks/TaskListView.vue'
import TaskListMembersDialog from '../src/views/tasks/TaskListMembersDialog.vue'
import { parseTaskList } from '../src/tasks/tasksApi'
import { onListsChanged } from '../src/tasks/tasksListsBus'
import { notifyAuthPrincipalChange } from '../src/composables/authPrincipal'

// ---------------------------------------------------------------------------------------------
// Fixtures and the fake backend
// ---------------------------------------------------------------------------------------------

type Role = 'read' | 'edit' | 'owner'
type Member = { userId: string; role: Role; createdAt: string; displayName?: string | null }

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

function member(userId: string, role: Role, displayName?: string | null): Member {
  return {
    userId,
    role,
    createdAt: '2031-01-01T00:00:00.000Z',
    ...(displayName !== undefined ? { displayName } : {}),
  }
}

/** What the fake backend holds; writes change it, so a re-read shows the write. */
let lists: Record<string, Record<string, unknown>> = {}
let rosters: Record<string, Member[]> = {}

function jsonResponse(status: number, body: unknown): Response {
  return { status, json: async () => body } as unknown as Response
}

const NOT_FOUND = () => jsonResponse(404, { error: { code: 'NOT_FOUND' } })
const code422 = (code: string) => jsonResponse(422, { error: { code } })

function page(all: unknown[], query: string): Response {
  const offset = Number(new URLSearchParams(query).get('offset'))
  return jsonResponse(200, { items: all.slice(offset, offset + 100), total: all.length })
}

/** A member write's 200 body: the list id and the whole roster, `userId` byte order. */
function rosterBody(id: string): Record<string, unknown> {
  const members = [...(rosters[id] ?? [])].sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0))
  rosters[id] = members
  return { id, members: members.map(({ userId, role }) => ({ userId, role })) }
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
  if (method === 'GET' && (match = /^\/api\/task-lists\/([^/]+)$/.exec(pathname))) return h_.listReply(decodeURIComponent(match[1]))
  if (method === 'POST' && (match = /^\/api\/task-lists\/([^/]+)\/archive$/.exec(pathname))) return h_.archiveReply(decodeURIComponent(match[1]))
  if (method === 'GET' && /^\/api\/task-lists\/[^/]+\/items$/.test(pathname)) {
    return page([{ id: 't1', title: 'Task One', status: 'open', completion_mode: 'all', created_by: 'u1', due_at: null }], query)
  }
  if (method === 'GET' && /^\/api\/task-lists\/[^/]+\/events$/.test(pathname)) return page([], query)
  // M4 FE-7: the grouping board's two reads — no custom groups, no placements (tasks-groups.spec.ts
  // covers the board).
  if (method === 'GET' && (match = /^\/api\/task-lists\/([^/]+)\/groups$/.exec(pathname))) {
    return page([{ id: `tg_${decodeURIComponent(match[1])}`, scope: 'list', name: '默认分组', position: 0, isDefault: true }], query)
  }
  if (method === 'GET' && /^\/api\/task-lists\/[^/]+\/group-items$/.test(pathname)) return page([], query)
  if ((match = /^\/api\/task-lists\/([^/]+)\/members$/.exec(pathname))) {
    const id = decodeURIComponent(match[1])
    if (method === 'GET') return h_.membersReply(id, query)
    if (method === 'POST') return h_.addMemberReply(id, init?.body)
  }
  if ((match = /^\/api\/task-lists\/([^/]+)\/members\/([^/]+)$/.exec(pathname))) {
    const id = decodeURIComponent(match[1])
    const userId = decodeURIComponent(match[2])
    if (method === 'PATCH') return h_.roleReply(id, userId, init?.body)
    if (method === 'DELETE') return h_.removeMemberReply(id, userId)
  }
  // The people lookup that names the roster (`h_.peopleReply`; names nobody by default).
  if (method === 'GET' && pathname === '/api/tasks/people') {
    const term = new URLSearchParams(query).get('q')
    return term === null ? h_.peopleReply(query) : h_.searchReply(term)
  }
  if (method === 'POST' && (match = /^\/api\/task-lists\/([^/]+)\/transfer-owner$/.exec(pathname))) {
    return h_.transferReply(decodeURIComponent(match[1]), init?.body)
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

function memberReads(id = 'tl_1'): number {
  return fetchCalls().filter(([p, init]) => p.startsWith(`/api/task-lists/${id}/members?`) && (init?.method ?? 'GET') === 'GET').length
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

// Enough turns for the longest chain here — a leave's answer, the bus, the page's navigation —
// so a cell that asserts nothing happened has waited as long as one that asserts it did.
async function flush(cycles = 40): Promise<void> {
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
      { path: '/tasks/:id', component: OtherPage },
      { path: '/task-lists/:id', component: TaskListView },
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

/** The list page with the members dialog open on its roster. */
async function openDialog(path = '/task-lists/tl_1'): Promise<HTMLElement> {
  const el = await mountAt(path)
  await click(el, 'tasks-list-detail-members')
  return el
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

function disabled(el: ParentNode, testid: string): boolean {
  return (must(el, testid) as HTMLButtonElement | HTMLInputElement | HTMLSelectElement).disabled
}

async function click(el: ParentNode, testid: string): Promise<void> {
  ;(must(el, testid) as HTMLButtonElement).click()
  await flush()
}

async function typeInto(el: ParentNode, testid: string, value: string): Promise<void> {
  const input = must(el, testid) as HTMLInputElement
  input.value = value
  input.dispatchEvent(new Event('input'))
  await flush()
}

/** Submits a form the way Enter does; also reaches the handler while its button is disabled. */
async function submit(el: ParentNode, testid: string): Promise<void> {
  must(el, testid).dispatchEvent(new Event('submit', { cancelable: true }))
  await flush()
}

/** Picks a value in a select the way a user does: the DOM value changes, then `change` fires. */
async function pick(select: HTMLSelectElement, value: string): Promise<void> {
  select.value = value
  select.dispatchEvent(new Event('change'))
  await flush()
}

function keydown(target: Element, key: string, shiftKey = false, more: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true, ...more })
  target.dispatchEvent(event)
  return event
}

function rowOf(el: ParentNode, userId: string): HTMLElement {
  const row = el.querySelector(`[data-testid="tasks-list-member"][data-user-id="${userId}"]`)
  expect(row, `expected the row of ${userId}`).toBeTruthy()
  return row as HTMLElement
}

function inRow(el: ParentNode, userId: string, testid: string): HTMLElement {
  return must(rowOf(el, userId), testid)
}

function roleSelect(el: ParentNode, userId: string): HTMLSelectElement {
  return inRow(el, userId, 'tasks-list-member-role-select') as HTMLSelectElement
}

/** The roster as `[userId, role]`, in rendered order. */
function rows(el: ParentNode): Array<[string, string]> {
  return shownAll(el, 'tasks-list-member').map((row) => [row.getAttribute('data-user-id') ?? '', row.getAttribute('data-role') ?? ''])
}

/** Which row controls each row shows. */
function rowControls(el: ParentNode): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const row of shownAll(el, 'tasks-list-member')) {
    out[row.getAttribute('data-user-id') ?? ''] = (['role-select', 'transfer', 'remove'] as const).filter(
      (control) => row.querySelector(`[data-testid="tasks-list-member-${control}"]`) !== null,
    )
  }
  return out
}

/** The dialog-level controls besides the rows. */
function dialogControls(el: ParentNode): { add: boolean; leave: boolean } {
  return { add: shown(el, 'tasks-list-add-member-form') !== null, leave: shown(el, 'tasks-list-leave') !== null }
}

/** The page's own write controls (FE-5), each `[present, disabled]`. */
function pageControlsDisabled(el: HTMLElement): Record<string, boolean> {
  const out: Record<string, boolean> = {}
  for (const id of [
    'tasks-list-detail-rename',
    'tasks-list-detail-archive',
    'tasks-list-detail-add-task-input',
    'tasks-list-detail-pick-task',
    'tasks-list-detail-item-remove',
  ]) {
    out[id] = disabled(el, id)
  }
  return out
}

/** Makes `userId` the viewer of `tl_1` with the given list fields and roster. */
function viewAs(userId: string, list: Record<string, unknown>, roster?: Array<[string, Role]>): void {
  h_.getCurrentUserId.mockResolvedValue(userId)
  lists.tl_1 = listBody('tl_1', { name: 'Groceries', ...list })
  if (roster) rosters.tl_1 = roster.map(([id, role]) => member(id, role))
}

beforeEach(() => {
  unexpected = []
  lists = {
    tl_1: listBody('tl_1', { name: 'Groceries' }),
    tl_2: listBody('tl_2', { name: 'Chores' }),
  }
  rosters = {
    tl_1: [member('u1', 'owner'), member('u2', 'edit'), member('u3', 'read')],
    tl_2: [member('u1', 'owner'), member('u4', 'read')],
  }
  h_.apiFetch.mockReset().mockImplementation(fakeFetch)
  h_.loadTasksContext.mockReset().mockResolvedValue({ state: 'ready', orgId: 'org1' })
  h_.notifyTasksChanged.mockReset()
  h_.getCurrentUserId.mockReset().mockResolvedValue('u1')
  h_.listReply.mockReset().mockImplementation((id: string) => (lists[id] ? jsonResponse(200, lists[id]) : NOT_FOUND()))
  h_.archiveReply.mockReset().mockImplementation((id: string) => {
    lists[id] = { ...lists[id], archivedAt: '2031-02-01T00:00:00.000Z' }
    return jsonResponse(200, lists[id])
  })
  h_.membersReply.mockReset().mockImplementation((id: string, query: string) => (rosters[id] ? page(rosters[id], query) : NOT_FOUND()))
  h_.addMemberReply.mockReset().mockImplementation((id: string, body: string) => {
    const { userId, role } = JSON.parse(body) as { userId: string; role: Role }
    if (!rosters[id].some((row) => row.userId === userId)) rosters[id].push(member(userId, role))
    return jsonResponse(200, rosterBody(id))
  })
  h_.roleReply.mockReset().mockImplementation((id: string, userId: string, body: string) => {
    const { role } = JSON.parse(body) as { role: Role }
    rosters[id] = rosters[id].map((row) => (row.userId === userId ? { ...row, role } : row))
    return jsonResponse(200, rosterBody(id))
  })
  h_.removeMemberReply.mockReset().mockImplementation((id: string, userId: string) => {
    rosters[id] = rosters[id].filter((row) => row.userId !== userId)
    return jsonResponse(200, rosterBody(id))
  })
  h_.transferReply.mockReset().mockImplementation((id: string, body: string) => {
    const { userId } = JSON.parse(body) as { userId: string }
    rosters[id] = rosters[id].map((row) => {
      if (row.userId === userId) return { ...row, role: 'owner' as Role }
      if (row.role === 'owner') return { ...row, role: 'edit' as Role }
      return row
    })
    // Only the owner transfers, so the viewer was the owner and is now `edit`.
    lists[id] = { ...lists[id], ownerId: userId, myRole: 'edit' }
    return jsonResponse(200, rosterBody(id))
  })
  h_.peopleReply.mockReset().mockImplementation(() => jsonResponse(200, { items: [], truncated: false }))
  h_.searchReply.mockReset()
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
// Opening the dialog and the roster read
// ---------------------------------------------------------------------------------------------

describe('members dialog — opening and the roster read', () => {
  it.each(['owner', 'edit', 'read'] as const)('a %s member sees the members button; nothing is read until it is clicked', async (role) => {
    viewAs('u2', { myRole: role, ownerId: role === 'owner' ? 'u2' : 'u1' })
    const el = await mountAt('/task-lists/tl_1')
    expect(text(el, 'tasks-list-detail-members')).toBe('成员')
    expect(must(el, 'tasks-list-detail-members').getAttribute('aria-haspopup')).toBe('dialog')
    expect(disabled(el, 'tasks-list-detail-members')).toBe(false)
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
    expect(memberReads()).toBe(0)
  })

  it('opening reads the roster once; rows keep the server order with the role copy, and only the creator row is marked', async () => {
    const el = await openDialog()
    expect(requests('GET', '/api/task-lists/tl_1/members?limit=100&offset=0')).toHaveLength(1)
    expect(rows(el)).toEqual([
      ['u1', 'owner'],
      ['u2', 'edit'],
      ['u3', 'read'],
    ])
    expect(shownAll(el, 'tasks-list-member-id').map((node) => node.textContent?.trim())).toEqual(['u1', 'u2', 'u3'])
    expect(shownAll(el, 'tasks-list-member-role').map((node) => node.textContent?.trim())).toEqual(['所有者', '可编辑', '只读'])
    expect(shownAll(el, 'tasks-list-member-creator')).toHaveLength(1)
    expect(inRow(el, 'u1', 'tasks-list-member-creator').textContent?.trim()).toBe('创建人')
    expect(listReads()).toBe(1)
  })

  it('the dialog: role="dialog", aria-modal, labelled by its title; the title takes focus on open', async () => {
    const el = await openDialog()
    const dialog = must(el, 'tasks-list-members-dialog')
    expect(dialog.getAttribute('role')).toBe('dialog')
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.getAttribute('aria-labelledby')).toBe('tasks-list-members-title')
    const title = must(el, 'tasks-list-members-title')
    expect(title.id).toBe('tasks-list-members-title')
    expect(title.tagName).toBe('H2')
    expect(title.getAttribute('tabindex')).toBe('-1')
    expect(title.textContent?.trim()).toBe('清单成员')
    expect(document.activeElement).toBe(title)
  })

  it('while the roster read is in flight: the loading copy and no write control', async () => {
    const roster = deferred<Response>()
    h_.membersReply.mockImplementation(() => roster.promise)
    const el = await openDialog()
    expect(text(el, 'tasks-list-members-loading')).toBe('加载中…')
    expect(dialogControls(el)).toEqual({ add: false, leave: false })
    expect(shown(el, 'tasks-list-member')).toBeNull()
    roster.resolve(page(rosters.tl_1, 'offset=0'))
    await flush()
    expect(shown(el, 'tasks-list-members-loading')).toBeNull()
    expect(rows(el)).toHaveLength(3)
  })

  it('an empty roster has its own copy, told apart from a failed read', async () => {
    rosters.tl_1 = []
    const el = await openDialog()
    expect(text(el, 'tasks-list-members-empty')).toBe('暂无成员')
    expect(shown(el, 'tasks-list-members-load-error')).toBeNull()
  })

  it.each([
    ['a 500', () => jsonResponse(500, {})],
    ['a malformed row', () => jsonResponse(200, { items: [{ userId: 'u1', role: 'admin', createdAt: 'x' }], total: 1 })],
    ['a transport failure', () => Promise.reject(new Error('offline'))],
  ] as const)('%s on the roster read: the failure copy in the dialog, which stays open without write controls', async (_label, reply) => {
    h_.membersReply.mockImplementation(reply)
    const el = await openDialog()
    expect(text(el, 'tasks-list-members-load-error')).toBe('加载成员失败，请稍后重试')
    expect(must(el, 'tasks-list-members-load-error').getAttribute('role')).toBe('alert')
    expect(shown(el, 'tasks-list-members-empty')).toBeNull()
    expect(dialogControls(el)).toEqual({ add: false, leave: false })
    expect(listReads()).toBe(1)
    await click(el, 'tasks-list-members-close')
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
  })

  it('a 403 on the roster read: its own copy; the list is not read again', async () => {
    h_.membersReply.mockImplementation(() => jsonResponse(403, { error: 'Insufficient permissions' }))
    const el = await openDialog()
    expect(text(el, 'tasks-list-members-forbidden')).toBe('您没有权限查看此清单')
    expect(shown(el, 'tasks-list-members-not-found')).toBeNull()
    expect(listReads()).toBe(1)
  })

  it('a 404 on the roster read: the not-available copy, and the page reads the list again once', async () => {
    h_.membersReply.mockImplementation(NOT_FOUND)
    const el = await openDialog()
    expect(text(el, 'tasks-list-members-not-found')).toBe('清单不可用或你已不是成员')
    expect(shown(el, 'tasks-list-members-forbidden')).toBeNull()
    expect(listReads()).toBe(2)
    must(el, 'tasks-list-members-dialog')
  })

  it('a 404 on the roster read whose list re-read is a 404 too: the page turns not_found and the dialog is gone', async () => {
    h_.membersReply.mockImplementation(() => {
      delete lists.tl_1
      return NOT_FOUND()
    })
    const el = await openDialog()
    expect(text(el, 'tasks-list-detail-not-found')).toBe('清单不存在或你不是成员')
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
  })

  it('the degraded no-org body on the roster read switches the page to the guidance block', async () => {
    h_.membersReply.mockImplementation(() => jsonResponse(200, { items: [], degraded: true, reason: 'org_missing' }))
    const el = await openDialog()
    expect(text(el, 'tasks-view-org-missing')).toBe('请先选择一个组织后再查看任务')
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
  })

  it('closing and opening again reads the roster again', async () => {
    const el = await openDialog()
    await click(el, 'tasks-list-members-close')
    rosters.tl_1.push(member('u5', 'read'))
    await click(el, 'tasks-list-detail-members')
    expect(memberReads()).toBe(2)
    expect(rows(el).map(([id]) => id)).toEqual(['u1', 'u2', 'u3', 'u5'])
  })
})

// ---------------------------------------------------------------------------------------------
// The §5.1 inference: which controls each viewer sees
// ---------------------------------------------------------------------------------------------

describe('members dialog — controls by role (design §5.1)', () => {
  it('the owner (also the creator): add; role, transfer and remove on every other row; nothing on their own row; no leave', async () => {
    const el = await openDialog()
    expect(rowControls(el)).toEqual({
      u1: [],
      u2: ['role-select', 'transfer', 'remove'],
      u3: ['role-select', 'transfer', 'remove'],
    })
    expect(dialogControls(el)).toEqual({ add: true, leave: false })
  })

  it('an edit member: add; role and remove on others but never on the owner row or their own; no transfer; leave', async () => {
    viewAs('u2', { myRole: 'edit' })
    const el = await openDialog()
    expect(rowControls(el)).toEqual({ u1: [], u2: [], u3: ['role-select', 'remove'] })
    expect(dialogControls(el)).toEqual({ add: true, leave: true })
  })

  it('a read member: no add, no row control at all; leave', async () => {
    viewAs('u3', { myRole: 'read' })
    const el = await openDialog()
    expect(rowControls(el)).toEqual({ u1: [], u2: [], u3: [] })
    expect(dialogControls(el)).toEqual({ add: false, leave: true })
  })

  it("an owner who is not the creator: the creator's row can change role and take ownership but is never removable; no leave", async () => {
    viewAs('u2', { createdBy: 'u1', ownerId: 'u2', myRole: 'owner' }, [['u1', 'edit'], ['u2', 'owner'], ['u3', 'read']])
    const el = await openDialog()
    expect(rowControls(el)).toEqual({
      u1: ['role-select', 'transfer'],
      u2: [],
      u3: ['role-select', 'transfer', 'remove'],
    })
    expect(dialogControls(el)).toEqual({ add: true, leave: false })
  })

  it('the creator who is no longer the owner: no leave, no control on their own row, none on the owner row', async () => {
    viewAs('u1', { createdBy: 'u1', ownerId: 'u2', myRole: 'edit' }, [['u1', 'edit'], ['u2', 'owner'], ['u3', 'read']])
    const el = await openDialog()
    expect(rowControls(el)).toEqual({ u1: [], u2: [], u3: ['role-select', 'remove'] })
    expect(dialogControls(el)).toEqual({ add: true, leave: false })
  })

  it('transfer targets every row but the one named by ownerId', async () => {
    viewAs('u1', { ownerId: 'u1', myRole: 'owner' }, [['u1', 'owner'], ['u2', 'edit'], ['u3', 'read'], ['u4', 'edit']])
    const el = await openDialog()
    expect(shownAll(el, 'tasks-list-member-transfer').map((button) => button.closest('[data-user-id]')?.getAttribute('data-user-id'))).toEqual([
      'u2',
      'u3',
      'u4',
    ])
  })

  it('while the viewer id resolves: no leave, no role select and no remove on any row; all appear once it is known', async () => {
    viewAs('u2', { myRole: 'edit' })
    const viewer = deferred<string | null>()
    h_.getCurrentUserId.mockReturnValue(viewer.promise)
    const el = await openDialog()
    expect(rowControls(el)).toEqual({ u1: [], u2: [], u3: [] })
    expect(dialogControls(el)).toEqual({ add: true, leave: false })
    viewer.resolve('u2')
    await flush()
    expect(rowControls(el)).toEqual({ u1: [], u2: [], u3: ['role-select', 'remove'] })
    expect(dialogControls(el)).toEqual({ add: true, leave: true })
  })

  it.each([
    ['resolves to null', () => Promise.resolve(null)],
    ['throws', () => Promise.reject(new Error('no session'))],
  ] as const)('when the viewer id %s: no leave, no role select, no remove; transfer and add stay', async (_label, resolveViewer) => {
    h_.getCurrentUserId.mockImplementation(resolveViewer)
    const el = await openDialog()
    expect(rowControls(el)).toEqual({ u1: [], u2: ['transfer'], u3: ['transfer'] })
    expect(dialogControls(el)).toEqual({ add: true, leave: false })
  })

  it('the role select offers read and edit only (owner is never given directly) and shows the row role', async () => {
    const el = await openDialog()
    const select = roleSelect(el, 'u3')
    expect(Array.from(select.options).map((option) => option.value)).toEqual(['read', 'edit'])
    expect(Array.from(select.options).map((option) => option.textContent?.trim())).toEqual(['只读', '可编辑'])
    expect(select.value).toBe('read')
    expect(roleSelect(el, 'u2').value).toBe('edit')
    expect(select.getAttribute('aria-label')).toBe('「u3」的角色')
    expect(inRow(el, 'u3', 'tasks-list-member-remove').getAttribute('aria-label')).toBe('移除成员「u3」')
    expect(inRow(el, 'u3', 'tasks-list-member-transfer').getAttribute('aria-label')).toBe('将所有权转让给「u3」')
    expect(text(rowOf(el, 'u3'), 'tasks-list-member-remove')).toBe('移除')
    expect(text(rowOf(el, 'u3'), 'tasks-list-member-transfer')).toBe('设为所有者')
  })

  it('the add form: its labels, the role picker (read / edit, read first) and the leave button copy', async () => {
    viewAs('u2', { myRole: 'edit' })
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    const form = must(el, 'tasks-list-add-member-form')
    expect(Array.from(form.querySelectorAll('label')).map((label) => label.textContent?.trim())).toEqual(['添加成员（用户 ID）', '角色'])
    expect(must(el, 'tasks-list-add-member-input').getAttribute('placeholder')).toBe('用户 ID')
    const role = must(el, 'tasks-list-add-member-role') as HTMLSelectElement
    expect(Array.from(role.options).map((option) => option.value)).toEqual(['read', 'edit'])
    expect(role.value).toBe('read')
    expect(text(el, 'tasks-list-add-member-submit')).toBe('添加成员')
    expect(text(el, 'tasks-list-leave')).toBe('退出清单')
    expect(text(el, 'tasks-list-members-close')).toBe('关闭')
  })
})

// ---------------------------------------------------------------------------------------------
// Request bodies and success (the response replaces the roster)
// ---------------------------------------------------------------------------------------------

describe('members dialog — requests and their ok', () => {
  it('add: the trimmed id with the default role read; the input clears and the rows are the response', async () => {
    const bus = watchBus()
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    expect(disabled(el, 'tasks-list-add-member-submit')).toBe(true)
    await typeInto(el, 'tasks-list-add-member-input', '  u7  ')
    expect(disabled(el, 'tasks-list-add-member-submit')).toBe(false)
    await submit(el, 'tasks-list-add-member-form')
    expect(requests('POST', '/api/task-lists/tl_1/members').map(([, init]) => init?.body)).toEqual([JSON.stringify({ userId: 'u7', role: 'read' })])
    expect((must(el, 'tasks-list-add-member-input') as HTMLInputElement).value).toBe('')
    expect(rows(el)).toEqual([
      ['u1', 'owner'],
      ['u2', 'edit'],
      ['u3', 'read'],
      ['u7', 'read'],
    ])
    expect(memberReads()).toBe(1)
    expect(listReads()).toBe(1)
    expect(bus).not.toHaveBeenCalled()
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('add with the edit role picked sends it', async () => {
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u8')
    await pick(must(el, 'tasks-list-add-member-role') as HTMLSelectElement, 'edit')
    await submit(el, 'tasks-list-add-member-form')
    expect(requests('POST', '/api/task-lists/tl_1/members').map(([, init]) => init?.body)).toEqual([JSON.stringify({ userId: 'u8', role: 'edit' })])
    expect(rows(el)).toContainEqual(['u8', 'edit'])
  })

  it('a blank id sends nothing, even through the form submit', async () => {
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', '   ')
    expect(disabled(el, 'tasks-list-add-member-submit')).toBe(true)
    await submit(el, 'tasks-list-add-member-form')
    expect(writes()).toEqual([])
  })

  it('the roster shown after an ok is exactly the response, including rows the client could not infer', async () => {
    h_.addMemberReply.mockImplementation(() =>
      jsonResponse(200, {
        id: 'tl_1',
        members: [
          { userId: 'u1', role: 'owner' },
          { userId: 'u7', role: 'read' },
          { userId: 'u9', role: 'edit' },
        ],
      }),
    )
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u7')
    await submit(el, 'tasks-list-add-member-form')
    expect(rows(el)).toEqual([
      ['u1', 'owner'],
      ['u7', 'read'],
      ['u9', 'edit'],
    ])
    expect(memberReads()).toBe(1)
  })

  it('change role: PATCH {role} on the member path; the row shows the answer; nothing is read again', async () => {
    const bus = watchBus()
    const el = await openDialog()
    await pick(roleSelect(el, 'u3'), 'edit')
    expect(requests('PATCH', '/api/task-lists/tl_1/members/u3').map(([, init]) => init?.body)).toEqual([JSON.stringify({ role: 'edit' })])
    expect(rows(el)).toContainEqual(['u3', 'edit'])
    expect(roleSelect(el, 'u3').value).toBe('edit')
    expect(text(rowOf(el, 'u3'), 'tasks-list-member-role')).toBe('可编辑')
    expect(memberReads()).toBe(1)
    expect(listReads()).toBe(1)
    expect(bus).not.toHaveBeenCalled()
  })

  it('picking the role the row already has sends nothing', async () => {
    const el = await openDialog()
    await pick(roleSelect(el, 'u3'), 'read')
    expect(writes()).toEqual([])
  })

  it('remove: DELETE with no body on the member path; the row is gone; nothing is read again', async () => {
    const bus = watchBus()
    const el = await openDialog()
    await click(rowOf(el, 'u3'), 'tasks-list-member-remove')
    const sent = requests('DELETE', '/api/task-lists/tl_1/members/u3')
    expect(sent).toHaveLength(1)
    expect(sent[0][1]?.body).toBeUndefined()
    expect(rows(el)).toEqual([
      ['u1', 'owner'],
      ['u2', 'edit'],
    ])
    expect(memberReads()).toBe(1)
    expect(listReads()).toBe(1)
    expect(bus).not.toHaveBeenCalled()
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })
})

// ---------------------------------------------------------------------------------------------
// Transfer
// ---------------------------------------------------------------------------------------------

describe('members dialog — transfer', () => {
  it('asks first, in the row: the prompt names the member; cancel sends nothing', async () => {
    const el = await openDialog()
    await click(rowOf(el, 'u2'), 'tasks-list-member-transfer')
    const confirm = inRow(el, 'u2', 'tasks-list-member-transfer-confirm')
    expect(confirm.textContent).toContain('确认将所有权转让给「u2」？转让后你将成为可编辑成员')
    expect(text(confirm, 'tasks-list-member-transfer-confirm-yes')).toBe('确认转让')
    expect(shown(rowOf(el, 'u2'), 'tasks-list-member-transfer')).toBeNull()
    // Only the row asked about confirms; the other rows keep their own transfer button.
    expect(shownAll(el, 'tasks-list-member-transfer-confirm')).toHaveLength(1)
    must(rowOf(el, 'u3'), 'tasks-list-member-transfer')
    await click(confirm, 'tasks-list-member-transfer-confirm-cancel')
    expect(shown(el, 'tasks-list-member-transfer-confirm')).toBeNull()
    must(rowOf(el, 'u2'), 'tasks-list-member-transfer')
    expect(writes()).toEqual([])
  })

  it('ok: POST {userId}; the roster from the response; the list read once more; the header and the controls follow the new role; the lists bus hears it once', async () => {
    const bus = watchBus()
    const el = await openDialog()
    await click(rowOf(el, 'u2'), 'tasks-list-member-transfer')
    await click(el, 'tasks-list-member-transfer-confirm-yes')
    expect(requests('POST', '/api/task-lists/tl_1/transfer-owner').map(([, init]) => init?.body)).toEqual([JSON.stringify({ userId: 'u2' })])
    expect(rows(el)).toEqual([
      ['u1', 'edit'],
      ['u2', 'owner'],
      ['u3', 'read'],
    ])
    expect(listReads()).toBe(2)
    expect(text(el, 'tasks-list-detail-role')).toBe('我的角色：可编辑')
    expect(shown(el, 'tasks-list-member-transfer')).toBeNull()
    expect(rowControls(el)).toEqual({ u1: [], u2: [], u3: ['role-select', 'remove'] })
    // u1 created the list: still no leave.
    expect(dialogControls(el)).toEqual({ add: true, leave: false })
    expect(memberReads()).toBe(1)
    expect(bus).toHaveBeenCalledTimes(1)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
  })

  it('an owner who did not create the list can leave once the transfer has landed', async () => {
    viewAs('u2', { createdBy: 'u1', ownerId: 'u2', myRole: 'owner' }, [['u1', 'edit'], ['u2', 'owner'], ['u3', 'read']])
    const el = await openDialog()
    expect(dialogControls(el).leave).toBe(false)
    await click(rowOf(el, 'u3'), 'tasks-list-member-transfer')
    await click(el, 'tasks-list-member-transfer-confirm-yes')
    expect(dialogControls(el).leave).toBe(true)
  })

  it('the controls stay disabled until the list re-read lands', async () => {
    const reread = deferred<Response>()
    let reads = 0
    h_.listReply.mockImplementation((id: string) => {
      reads += 1
      return reads === 2 ? reread.promise : jsonResponse(200, lists[id])
    })
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    await click(rowOf(el, 'u2'), 'tasks-list-member-transfer')
    await click(el, 'tasks-list-member-transfer-confirm-yes')
    // The transfer answered; the list re-read is still out.
    expect(rows(el)).toContainEqual(['u2', 'owner'])
    expect(disabled(el, 'tasks-list-add-member-input')).toBe(true)
    expect(disabled(el, 'tasks-list-members-close')).toBe(true)
    expect(disabled(el, 'tasks-list-detail-rename')).toBe(true)
    reread.resolve(jsonResponse(200, lists.tl_1))
    await flush()
    expect(disabled(el, 'tasks-list-add-member-input')).toBe(false)
    expect(disabled(el, 'tasks-list-members-close')).toBe(false)
    expect(disabled(el, 'tasks-list-detail-rename')).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------
// Leave
// ---------------------------------------------------------------------------------------------

describe('members dialog — leave', () => {
  beforeEach(() => {
    viewAs('u2', { myRole: 'edit' })
  })

  it('asks first; cancel sends nothing', async () => {
    const el = await openDialog()
    await click(el, 'tasks-list-leave')
    expect(text(el, 'tasks-list-leave-confirm')).toContain('确认退出此清单？')
    expect(text(el, 'tasks-list-leave-confirm-yes')).toBe('确认退出')
    await click(el, 'tasks-list-leave-confirm-cancel')
    expect(shown(el, 'tasks-list-leave-confirm')).toBeNull()
    must(el, 'tasks-list-leave')
    expect(writes()).toEqual([])
  })

  it("ok: DELETE on the viewer's own member path; the dialog closes, the page goes to /tasks, the lists bus hears it once", async () => {
    const bus = watchBus()
    const el = await openDialog()
    await click(el, 'tasks-list-leave')
    await click(el, 'tasks-list-leave-confirm-yes')
    const sent = requests('DELETE', '/api/task-lists/tl_1/members/u2')
    expect(sent).toHaveLength(1)
    expect(sent[0][1]?.body).toBeUndefined()
    expect(router!.currentRoute.value.path).toBe('/tasks')
    must(el, 'other-page')
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
    expect(bus).toHaveBeenCalledTimes(1)
    expect(h_.notifyTasksChanged).not.toHaveBeenCalled()
    expect(listReads()).toBe(1)
  })

  it('a read member leaves the same way', async () => {
    viewAs('u3', { myRole: 'read' })
    const el = await openDialog()
    await click(el, 'tasks-list-leave')
    await click(el, 'tasks-list-leave-confirm-yes')
    expect(requests('DELETE', '/api/task-lists/tl_1/members/u3')).toHaveLength(1)
    expect(router!.currentRoute.value.path).toBe('/tasks')
  })
})

// ---------------------------------------------------------------------------------------------
// Error codes and where they land (design §5.3)
// ---------------------------------------------------------------------------------------------

type Action = 'add' | 'role' | 'remove' | 'transfer' | 'leave'

/** Sets the reply of `action` to `reply`, opens the dialog as the viewer the action needs, and
 *  performs it. The add and the row actions act on u3 (transfer on u2) as the owner u1; leave is
 *  done by the edit member u2. */
async function perform(action: Action, reply: () => Response | Promise<Response>): Promise<HTMLElement> {
  if (action === 'leave') viewAs('u2', { myRole: 'edit' })
  const replyMock = {
    add: h_.addMemberReply,
    role: h_.roleReply,
    remove: h_.removeMemberReply,
    transfer: h_.transferReply,
    leave: h_.removeMemberReply,
  }[action]
  replyMock.mockImplementation(reply)
  const el = await openDialog()
  if (action === 'add') {
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u7')
    await submit(el, 'tasks-list-add-member-form')
  } else if (action === 'role') {
    await pick(roleSelect(el, 'u3'), 'edit')
  } else if (action === 'remove') {
    await click(rowOf(el, 'u3'), 'tasks-list-member-remove')
  } else if (action === 'transfer') {
    await click(rowOf(el, 'u2'), 'tasks-list-member-transfer')
    await click(el, 'tasks-list-member-transfer-confirm-yes')
  } else {
    await click(el, 'tasks-list-leave')
    await click(el, 'tasks-list-leave-confirm-yes')
  }
  return el
}

/** Every error spot of the dialog with its text, empty spots left out. */
function errorSpots(el: ParentNode): Record<string, string> {
  const out: Record<string, string> = {}
  for (const id of ['tasks-list-add-member-error', 'tasks-list-leave-error', 'tasks-list-members-error']) {
    const node = shown(el, id)
    if (node) out[id] = node.textContent?.trim() ?? ''
  }
  for (const node of shownAll(el, 'tasks-list-member-error')) {
    out[`row:${node.closest('[data-user-id]')?.getAttribute('data-user-id')}`] = node.textContent?.trim() ?? ''
  }
  return out
}

describe('members dialog — each code lands next to what caused it (design §5.3)', () => {
  it.each([
    ['add', 'INVALID_MEMBER', 'tasks-list-add-member-error', '无效的用户'],
    ['add', 'INVALID_ROLE', 'tasks-list-add-member-error', '无效的角色'],
    ['add', 'INACTIVE_ORG_MEMBER', 'tasks-list-add-member-error', '该用户不在当前组织或已停用'],
    ['add', 'LIMIT', 'tasks-list-add-member-error', '成员数已达上限'],
    ['add', 'SOMETHING_NEW', 'tasks-list-add-member-error', '操作失败，请稍后重试'],
    ['role', 'INVALID_MEMBER', 'row:u3', '无效的用户'],
    ['role', 'INVALID_ROLE', 'row:u3', '无效的角色'],
    ['role', 'OWNER_MUST_TRANSFER', 'row:u3', '请先转让所有权'],
    ['remove', 'INVALID_MEMBER', 'row:u3', '无效的用户'],
    ['remove', 'CREATED_BY_IMMUTABLE', 'row:u3', '清单创建人不能被移除'],
    ['remove', 'OWNER_MUST_TRANSFER', 'row:u3', '请先转让所有权'],
    ['transfer', 'INVALID_MEMBER', 'row:u2', '无效的用户'],
    ['transfer', 'TARGET_NOT_MEMBER', 'row:u2', '对方不是清单成员'],
    ['transfer', 'INACTIVE_ORG_MEMBER', 'row:u2', '该用户不在当前组织或已停用'],
    ['leave', 'CREATED_BY_IMMUTABLE', 'tasks-list-leave-error', '清单创建人不能被移除'],
    ['leave', 'OWNER_MUST_TRANSFER', 'tasks-list-leave-error', '请先转让所有权'],
    ['leave', 'INVALID_MEMBER', 'tasks-list-leave-error', '无效的用户'],
  ] as const)('%s × %s ⇒ %s: %s', async (action, code, spot, copy) => {
    const bus = watchBus()
    const el = await perform(action, () => code422(code))
    expect(errorSpots(el)).toEqual({ [spot]: copy })
    expect(rows(el)).toEqual([
      ['u1', 'owner'],
      ['u2', 'edit'],
      ['u3', 'read'],
    ])
    expect(memberReads()).toBe(1)
    expect(listReads()).toBe(1)
    expect(bus).not.toHaveBeenCalled()
    expect(router!.currentRoute.value.path).toBe('/task-lists/tl_1')
    // The confirmation blocks fold after an answer.
    expect(shown(el, 'tasks-list-member-transfer-confirm')).toBeNull()
    expect(shown(el, 'tasks-list-leave-confirm')).toBeNull()
  })

  it('add keeps the typed id after a code, and typing again clears the error', async () => {
    const el = await perform('add', () => code422('INVALID_MEMBER'))
    expect((must(el, 'tasks-list-add-member-input') as HTMLInputElement).value).toBe('u7')
    expect(must(el, 'tasks-list-add-member-input').getAttribute('aria-invalid')).toBe('true')
    expect(must(el, 'tasks-list-add-member-input').getAttribute('aria-describedby')).toBe('tasks-list-add-member-error')
    await typeInto(el, 'tasks-list-add-member-input', 'u77')
    expect(shown(el, 'tasks-list-add-member-error')).toBeNull()
  })

  it.each(['add', 'role', 'remove', 'transfer', 'leave'] as const)(
    '%s answered 404: the banner, the list read again once, the roster read again once; no spot error',
    async (action) => {
      const el = await perform(action, NOT_FOUND)
      expect(errorSpots(el)).toEqual({ 'tasks-list-members-error': '清单不可用或你已不是成员' })
      expect(must(el, 'tasks-list-members-error').getAttribute('role')).toBe('alert')
      expect(listReads()).toBe(2)
      expect(memberReads()).toBe(2)
      expect(router!.currentRoute.value.path).toBe('/task-lists/tl_1')
    },
  )

  it('a 404 whose list re-read is a 404 too: the page turns not_found, and the roster is not read again', async () => {
    const el = await perform('role', () => {
      delete lists.tl_1
      return NOT_FOUND()
    })
    expect(text(el, 'tasks-list-detail-not-found')).toBe('清单不存在或你不是成员')
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
    expect(memberReads()).toBe(1)
  })

  it('a 404 that leaves the dialog showing: the roster re-read drops a row the server no longer has', async () => {
    const el = await perform('role', () => {
      rosters.tl_1 = rosters.tl_1.filter((row) => row.userId !== 'u3')
      return NOT_FOUND()
    })
    expect(rows(el)).toEqual([
      ['u1', 'owner'],
      ['u2', 'edit'],
    ])
    expect(text(el, 'tasks-list-members-error')).toBe('清单不可用或你已不是成员')
  })

  it.each(['add', 'role', 'remove', 'transfer', 'leave'] as const)('%s answered 403: the banner, nothing read again', async (action) => {
    const el = await perform(action, () => jsonResponse(403, { error: 'Insufficient permissions' }))
    expect(errorSpots(el)).toEqual({ 'tasks-list-members-error': '您没有权限修改此清单' })
    expect(listReads()).toBe(1)
    expect(memberReads()).toBe(1)
  })

  it.each([
    ['add', 'a 500', () => jsonResponse(500, {})],
    ['role', 'a malformed 200', () => jsonResponse(200, { id: 'tl_1', members: [{ userId: 'u1' }] })],
    ['remove', 'a transport failure', () => Promise.reject(new Error('offline'))],
    ['transfer', 'a 500', () => jsonResponse(500, {})],
    ['leave', 'a malformed 200', () => jsonResponse(200, { id: 'tl_1' })],
  ] as const)('%s answered with %s: the banner with the failure copy', async (action, _label, reply) => {
    const bus = watchBus()
    const el = await perform(action, reply)
    expect(errorSpots(el)).toEqual({ 'tasks-list-members-error': '操作失败，请稍后重试' })
    expect(listReads()).toBe(1)
    expect(bus).not.toHaveBeenCalled()
    expect(router!.currentRoute.value.path).toBe('/task-lists/tl_1')
  })

  it.each(['add', 'role', 'remove', 'transfer', 'leave'] as const)('%s answered ORG_MISSING: the page guidance block', async (action) => {
    const el = await perform(action, () => code422('ORG_MISSING'))
    expect(text(el, 'tasks-view-org-missing')).toBe('请先选择一个组织后再查看任务')
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
  })

  it('the next write clears the previous banner and spot error', async () => {
    h_.removeMemberReply.mockImplementationOnce(() => jsonResponse(500, {}))
    h_.roleReply.mockImplementationOnce(() => code422('INVALID_ROLE'))
    const el = await openDialog()
    await click(rowOf(el, 'u3'), 'tasks-list-member-remove')
    must(el, 'tasks-list-members-error')
    await pick(roleSelect(el, 'u3'), 'edit')
    expect(errorSpots(el)).toEqual({ 'row:u3': '无效的角色' })
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u7')
    await submit(el, 'tasks-list-add-member-form')
    expect(errorSpots(el)).toEqual({})
  })

  it('the next write clears the leave error', async () => {
    const el = await perform('leave', () => code422('OWNER_MUST_TRANSFER'))
    must(el, 'tasks-list-leave-error')
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u7')
    await submit(el, 'tasks-list-add-member-form')
    expect(errorSpots(el)).toEqual({})
  })

  it('at the member cap the add form is disabled with the cap notice, and a submit sends nothing', async () => {
    rosters.tl_1 = [member('u1', 'owner'), ...Array.from({ length: 99 }, (_, i) => member(`m${String(i).padStart(3, '0')}`, 'read'))]
    const el = await openDialog()
    expect(rows(el)).toHaveLength(100)
    expect(text(el, 'tasks-list-add-member-cap')).toBe('成员数已达上限')
    expect(disabled(el, 'tasks-list-add-member-pick')).toBe(true)
    expect(disabled(el, 'tasks-list-add-member-toggle')).toBe(true)
    await click(el, 'tasks-list-add-member-toggle')
    expect(shown(el, 'tasks-list-add-member-input')).toBeNull()
    expect(disabled(el, 'tasks-list-add-member-role')).toBe(true)
    expect(disabled(el, 'tasks-list-add-member-submit')).toBe(true)
    await submit(el, 'tasks-list-add-member-form')
    expect(writes()).toEqual([])
  })

  it('one under the cap the add form is open and there is no notice', async () => {
    rosters.tl_1 = [member('u1', 'owner'), ...Array.from({ length: 98 }, (_, i) => member(`m${String(i).padStart(3, '0')}`, 'read'))]
    const el = await openDialog()
    expect(shown(el, 'tasks-list-add-member-cap')).toBeNull()
    await click(el, 'tasks-list-add-member-toggle')
    expect(disabled(el, 'tasks-list-add-member-input')).toBe(false)
  })
})

// ---------------------------------------------------------------------------------------------
// The role select shows the server's role
// ---------------------------------------------------------------------------------------------

describe('members dialog — the role select follows the server', () => {
  it('while the change is in flight the select still shows the server role; the answer replaces it', async () => {
    const pending = deferred<Response>()
    h_.roleReply.mockImplementation(() => pending.promise)
    const el = await openDialog()
    await pick(roleSelect(el, 'u3'), 'edit')
    expect(roleSelect(el, 'u3').value).toBe('read')
    expect(rows(el)).toContainEqual(['u3', 'read'])
    rosters.tl_1 = rosters.tl_1.map((row) => (row.userId === 'u3' ? { ...row, role: 'edit' } : row))
    pending.resolve(jsonResponse(200, rosterBody('tl_1')))
    await flush()
    expect(roleSelect(el, 'u3').value).toBe('edit')
  })

  it('a code keeps the server role in the select', async () => {
    h_.roleReply.mockImplementation(() => code422('INVALID_ROLE'))
    const el = await openDialog()
    await pick(roleSelect(el, 'u3'), 'edit')
    expect(roleSelect(el, 'u3').value).toBe('read')
  })

  it('a pick that arrives while another write is in flight sends nothing and leaves the server role showing', async () => {
    const pending = deferred<Response>()
    h_.addMemberReply.mockImplementation(() => pending.promise)
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u7')
    await submit(el, 'tasks-list-add-member-form')
    expect(disabled(rowOf(el, 'u3'), 'tasks-list-member-role-select')).toBe(true)
    await pick(roleSelect(el, 'u3'), 'edit')
    expect(writes()).toHaveLength(1)
    expect(roleSelect(el, 'u3').value).toBe('read')
    pending.resolve(jsonResponse(200, rosterBody('tl_1')))
    await flush()
  })
})

// ---------------------------------------------------------------------------------------------
// One write at a time across the page and the dialog (`v-model:pending`)
// ---------------------------------------------------------------------------------------------

describe('members dialog — one write at a time with the page', () => {
  it("a member write in flight disables the page's write controls and the dialog's; both come back after the answer", async () => {
    const pending = deferred<Response>()
    h_.removeMemberReply.mockImplementation(() => pending.promise)
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    await click(rowOf(el, 'u3'), 'tasks-list-member-remove')
    expect(pageControlsDisabled(el)).toEqual({
      'tasks-list-detail-rename': true,
      'tasks-list-detail-archive': true,
      'tasks-list-detail-add-task-input': true,
      'tasks-list-detail-pick-task': true,
      'tasks-list-detail-item-remove': true,
    })
    expect(must(el, 'tasks-list-detail').getAttribute('aria-busy')).toBe('true')
    for (const node of [
      roleSelect(el, 'u2'),
      inRow(el, 'u2', 'tasks-list-member-transfer'),
      inRow(el, 'u2', 'tasks-list-member-remove'),
      must(el, 'tasks-list-add-member-input'),
      must(el, 'tasks-list-members-close'),
    ]) {
      expect((node as HTMLButtonElement).disabled, node.getAttribute('data-testid') ?? '').toBe(true)
    }
    ;(inRow(el, 'u2', 'tasks-list-member-remove') as HTMLButtonElement).disabled = false
    await click(rowOf(el, 'u2'), 'tasks-list-member-remove')
    expect(writes()).toHaveLength(1)
    pending.resolve(jsonResponse(200, { id: 'tl_1', members: [{ userId: 'u1', role: 'owner' }, { userId: 'u2', role: 'edit' }] }))
    await flush()
    expect(pageControlsDisabled(el)).toEqual({
      'tasks-list-detail-rename': false,
      'tasks-list-detail-archive': false,
      'tasks-list-detail-add-task-input': false,
      'tasks-list-detail-pick-task': false,
      'tasks-list-detail-item-remove': false,
    })
    expect(must(el, 'tasks-list-detail').getAttribute('aria-busy')).toBe('false')
    expect(disabled(el, 'tasks-list-members-close')).toBe(false)
  })

  it("a page write in flight disables the dialog's controls; the members button stays usable", async () => {
    const pending = deferred<Response>()
    h_.archiveReply.mockImplementation(() => pending.promise)
    const el = await mountAt('/task-lists/tl_1')
    await click(el, 'tasks-list-detail-archive')
    expect(disabled(el, 'tasks-list-detail-members')).toBe(false)
    await click(el, 'tasks-list-detail-members')
    expect(rows(el)).toHaveLength(3)
    expect(roleSelect(el, 'u3').disabled).toBe(true)
    expect(disabled(rowOf(el, 'u3'), 'tasks-list-member-remove')).toBe(true)
    expect(disabled(rowOf(el, 'u3'), 'tasks-list-member-transfer')).toBe(true)
    expect(disabled(el, 'tasks-list-add-member-pick')).toBe(true)
    expect(disabled(el, 'tasks-list-add-member-toggle')).toBe(true)
    await click(el, 'tasks-list-add-member-toggle')
    expect(shown(el, 'tasks-list-add-member-input')).toBeNull()
    await submit(el, 'tasks-list-add-member-form')
    expect(writes()).toHaveLength(1)
    pending.resolve(jsonResponse(200, { ...lists.tl_1, archivedAt: '2031-02-01T00:00:00.000Z' }))
    await flush()
    expect(roleSelect(el, 'u3').disabled).toBe(false)
  })

  it('two clicks in the same tick send one request', async () => {
    const el = await openDialog()
    const first = inRow(el, 'u3', 'tasks-list-member-remove') as HTMLButtonElement
    const second = inRow(el, 'u2', 'tasks-list-member-remove') as HTMLButtonElement
    first.click()
    second.click()
    await flush()
    expect(writes()).toHaveLength(1)
    expect(requests('DELETE', '/api/task-lists/tl_1/members/u3')).toHaveLength(1)
  })
})

// ---------------------------------------------------------------------------------------------
// Closing, focus and the keyboard
// ---------------------------------------------------------------------------------------------

describe('members dialog — closing and focus', () => {
  it('Escape closes it and focus goes back to the members button', async () => {
    const el = await openDialog()
    keydown(must(el, 'tasks-list-members-title'), 'Escape')
    await flush()
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
    expect(document.activeElement).toBe(must(el, 'tasks-list-detail-members'))
  })

  it('the close button closes it and focus goes back to the members button', async () => {
    const el = await openDialog()
    await click(el, 'tasks-list-members-close')
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
    expect(document.activeElement).toBe(must(el, 'tasks-list-detail-members'))
  })

  it('Escape and the close button do nothing while a write is in flight', async () => {
    const pending = deferred<Response>()
    h_.removeMemberReply.mockImplementation(() => pending.promise)
    const el = await openDialog()
    await click(rowOf(el, 'u3'), 'tasks-list-member-remove')
    keydown(must(el, 'tasks-list-members-dialog'), 'Escape')
    await flush()
    must(el, 'tasks-list-members-dialog')
    ;(must(el, 'tasks-list-members-close') as HTMLButtonElement).disabled = false
    await click(el, 'tasks-list-members-close')
    must(el, 'tasks-list-members-dialog')
    pending.resolve(jsonResponse(200, rosterBody('tl_1')))
    await flush()
    keydown(must(el, 'tasks-list-members-dialog'), 'Escape')
    await flush()
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
  })

  it('Tab past the last control wraps to the first, Shift+Tab before the first wraps to the last; the title counts as outside', async () => {
    const el = await openDialog()
    const first = roleSelect(el, 'u2')
    const last = must(el, 'tasks-list-members-close')
    last.focus()
    const forward = keydown(last, 'Tab')
    expect(forward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(first)
    const backward = keydown(first, 'Tab', true)
    expect(backward.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(last)
    const title = must(el, 'tasks-list-members-title')
    title.focus()
    keydown(title, 'Tab', true)
    expect(document.activeElement).toBe(last)
    title.focus()
    keydown(title, 'Tab')
    expect(document.activeElement).toBe(first)
  })

  // macOS Safari leaves buttons out of its default Tab order: a Tab between two controls left to the
  // browser passes over the row buttons and the close button, and past the last text field or select
  // it takes focus out of the dialog. Every Tab is moved by the trap instead.
  it('every Tab between two controls is moved here too: Tab and Shift+Tab step through each usable control in order, buttons included', async () => {
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    // The add button is disabled while the id field is empty, so it is not in the cycle.
    expect(disabled(el, 'tasks-list-add-member-submit')).toBe(true)
    const order = [
      roleSelect(el, 'u2'),
      inRow(el, 'u2', 'tasks-list-member-transfer'),
      inRow(el, 'u2', 'tasks-list-member-remove'),
      roleSelect(el, 'u3'),
      inRow(el, 'u3', 'tasks-list-member-transfer'),
      inRow(el, 'u3', 'tasks-list-member-remove'),
      must(el, 'tasks-list-add-member-pick'),
      must(el, 'tasks-list-add-member-toggle'),
      must(el, 'tasks-list-add-member-input'),
      must(el, 'tasks-list-add-member-role'),
      must(el, 'tasks-list-members-close'),
    ]
    order[0].focus()
    for (let step = 1; step <= order.length; step += 1) {
      expect(keydown(document.activeElement as HTMLElement, 'Tab').defaultPrevented, `Tab ${step}`).toBe(true)
      expect(document.activeElement).toBe(order[step % order.length])
    }
    for (let step = 1; step <= order.length; step += 1) {
      expect(keydown(document.activeElement as HTMLElement, 'Tab', true).defaultPrevented, `Shift+Tab ${step}`).toBe(true)
      expect(document.activeElement).toBe(order[(order.length - step) % order.length])
    }
  })

  it('the buttons a transfer confirmation swaps in are in the cycle, in their place in the row', async () => {
    const el = await openDialog()
    // One Tab before the confirmation opens: the set is taken at each keydown, not kept from the first.
    const select = roleSelect(el, 'u2')
    select.focus()
    keydown(select, 'Tab')
    expect(document.activeElement).toBe(inRow(el, 'u2', 'tasks-list-member-transfer'))
    await click(rowOf(el, 'u2'), 'tasks-list-member-transfer')
    select.focus()
    keydown(select, 'Tab')
    expect(document.activeElement).toBe(must(el, 'tasks-list-member-transfer-confirm-yes'))
    keydown(document.activeElement as HTMLElement, 'Tab')
    expect(document.activeElement).toBe(must(el, 'tasks-list-member-transfer-confirm-cancel'))
    keydown(document.activeElement as HTMLElement, 'Tab')
    expect(document.activeElement).toBe(inRow(el, 'u2', 'tasks-list-member-remove'))
  })

  it('disabled controls are left out of the cycle: with only the close button usable, Shift+Tab stays on it', async () => {
    // An edit member whose own id is still resolving (no row control, no leave) at the member cap
    // (the add form is disabled): the close button is the one usable control.
    viewAs('u2', { myRole: 'edit' }, [['u1', 'owner'], ...Array.from({ length: 99 }, (_, i): [string, Role] => [`m${String(i).padStart(3, '0')}`, 'read'])])
    h_.getCurrentUserId.mockReturnValue(new Promise(() => undefined))
    const el = await openDialog()
    const close = must(el, 'tasks-list-members-close')
    close.focus()
    expect(keydown(close, 'Tab', true).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(close)
    // From the title (outside the set) Tab goes to the first control and Shift+Tab to the last; the
    // disabled add controls come before the close button, so both land on it only if
    // they are left out.
    expect(disabled(el, 'tasks-list-add-member-pick')).toBe(true)
    expect(disabled(el, 'tasks-list-add-member-toggle')).toBe(true)
    expect(shown(el, 'tasks-list-add-member-input')).toBeNull()
    expect(disabled(el, 'tasks-list-add-member-role')).toBe(true)
    const title = must(el, 'tasks-list-members-title')
    title.focus()
    keydown(title, 'Tab')
    expect(document.activeElement).toBe(close)
    title.focus()
    keydown(title, 'Tab', true)
    expect(document.activeElement).toBe(close)
  })

  it('keys other than Tab and Escape are left alone', async () => {
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    const input = must(el, 'tasks-list-add-member-input')
    input.focus()
    expect(keydown(input, 'a').defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(input)
    const close = must(el, 'tasks-list-members-close')
    close.focus()
    expect(keydown(close, 'Enter').defaultPrevented).toBe(false)
    expect(keydown(close, ' ').defaultPrevented).toBe(false)
    expect(document.activeElement).toBe(close)
    must(el, 'tasks-list-members-dialog')
  })

  it('a Tab the input method took (keyCode 229) in the add field is left to it; one it did not take is moved', async () => {
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    const input = must(el, 'tasks-list-add-member-input')
    input.focus()
    for (const init of [{ keyCode: 229, isComposing: true }, { keyCode: 229 }, { keyCode: 229, shiftKey: true }]) {
      const event = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, ...init })
      input.dispatchEvent(event)
      expect(event.defaultPrevented).toBe(false)
      expect(document.activeElement).toBe(input)
    }
    const passedOn = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true, isComposing: true, keyCode: 9 })
    input.dispatchEvent(passedOn)
    expect(passedOn.defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(must(el, 'tasks-list-add-member-role'))
  })

  it('an Escape the input method may be using in the add field leaves the dialog open and goes no further; a plain Escape closes it', async () => {
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    const input = must(el, 'tasks-list-add-member-input')
    input.focus()
    const reachedDocument: string[] = []
    const onDocument = (event: KeyboardEvent) => { reachedDocument.push(event.key) }
    document.addEventListener('keydown', onDocument)
    try {
      for (const init of [{ isComposing: true }, { keyCode: 229 }]) {
        const event = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true, ...init })
        input.dispatchEvent(event)
        await flush()
        expect(event.defaultPrevented).toBe(false)
        must(el, 'tasks-list-members-dialog')
      }
      expect(reachedDocument).toEqual([])
    } finally {
      document.removeEventListener('keydown', onDocument)
    }
    keydown(input, 'Escape')
    await flush()
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
  })

  // [fe-48] (FE-8): a browser moves focus off a control it disables to the page body (the focus
  // fixup rule; jsdom keeps it there and its blur() is a no-op on a disabled control, so these cells
  // drop it by hand where a browser would), and a write can take its control away; once the write
  // lands, focus comes back into the dialog, where Escape and the Tab wrap work.
  function dropFocusToBody(): void {
    const stand = document.createElement('button')
    document.body.appendChild(stand)
    stand.focus()
    stand.remove()
  }

  it('[fe-48] after a write lands, focus the browser dropped to the page goes back to the control the write started from, and Escape works again', async () => {
    const pending = deferred<Response>()
    h_.addMemberReply.mockImplementation(() => pending.promise)
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u7')
    const input = must(el, 'tasks-list-add-member-input') as HTMLInputElement
    input.focus()
    await submit(el, 'tasks-list-add-member-form')
    dropFocusToBody()
    expect(document.activeElement).toBe(document.body)
    rosters.tl_1.push(member('u7', 'read'))
    pending.resolve(jsonResponse(200, rosterBody('tl_1')))
    await flush()
    expect(rows(el).map(([id]) => id)).toContain('u7')
    expect(document.activeElement).toBe(must(el, 'tasks-list-add-member-input'))
    keydown(document.activeElement as HTMLElement, 'Escape')
    await flush()
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
  })

  it('[fe-48] a write that takes its control away puts focus on the title (a transfer: the confirm button is gone)', async () => {
    const el = await openDialog()
    await click(rowOf(el, 'u2'), 'tasks-list-member-transfer')
    const yes = must(el, 'tasks-list-member-transfer-confirm-yes')
    yes.focus()
    yes.click()
    await flush()
    expect(rows(el)).toContainEqual(['u2', 'owner'])
    expect(shown(el, 'tasks-list-member-transfer-confirm-yes')).toBeNull()
    expect(document.activeElement).toBe(must(el, 'tasks-list-members-title'))
  })

  it('[fe-48] the control the write started from is disabled after it (the member cap reached): focus goes to the title', async () => {
    viewAs('u1', {}, [['u1', 'owner'], ...Array.from({ length: 98 }, (_, i): [string, Role] => [`m${String(i).padStart(3, '0')}`, 'read'])])
    const pending = deferred<Response>()
    h_.addMemberReply.mockImplementation(() => pending.promise)
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u7')
    ;(must(el, 'tasks-list-add-member-input') as HTMLInputElement).focus()
    await submit(el, 'tasks-list-add-member-form')
    dropFocusToBody()
    rosters.tl_1.push(member('u7', 'read'))
    pending.resolve(jsonResponse(200, rosterBody('tl_1')))
    await flush()
    expect(rows(el)).toHaveLength(100)
    expect(disabled(el, 'tasks-list-add-member-input')).toBe(true)
    expect(document.activeElement).toBe(must(el, 'tasks-list-members-title'))
    await typeInto(el, 'tasks-list-add-member-input', 'u8')
    await submit(el, 'tasks-list-add-member-form')
    expect(writes()).toHaveLength(1)
  })

  it('[fe-48] focus that is inside the dialog when a write lands stays where it is', async () => {
    const pending = deferred<Response>()
    h_.addMemberReply.mockImplementation(() => pending.promise)
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u7')
    ;(must(el, 'tasks-list-add-member-input') as HTMLInputElement).focus()
    await submit(el, 'tasks-list-add-member-form')
    const title = must(el, 'tasks-list-members-title')
    title.focus()
    rosters.tl_1.push(member('u7', 'read'))
    pending.resolve(jsonResponse(200, rosterBody('tl_1')))
    await flush()
    expect(document.activeElement).toBe(title)
  })

  it('with every control disabled by a write in flight, Tab is held inside the dialog', async () => {
    const pending = deferred<Response>()
    h_.removeMemberReply.mockImplementation(() => pending.promise)
    const el = await openDialog()
    const remove = inRow(el, 'u3', 'tasks-list-member-remove')
    remove.focus()
    remove.click()
    await flush()
    // The handler raises nothing on an empty set (a listener exception reaches window as `error`).
    const errors: unknown[] = []
    const onError = (event: ErrorEvent) => errors.push(event.error)
    window.addEventListener('error', onError)
    try {
      expect(keydown(remove, 'Tab').defaultPrevented).toBe(true)
      expect(keydown(remove, 'Tab', true).defaultPrevented).toBe(true)
    } finally {
      window.removeEventListener('error', onError)
    }
    expect(errors).toEqual([])
    expect(document.activeElement).toBe(remove)
    pending.resolve(jsonResponse(200, rosterBody('tl_1')))
    await flush()
  })
})

// [fe-49]: a confirmation swaps out the button that opened it, and cancel swaps it back; the control
// the viewer used is gone either way, which in a browser leaves focus on the page body, outside the
// dialog, where Escape and the Tab wrap are not heard. Each cell focuses the control it activates
// (a keyboard user's Enter), then checks the exact control focus moved to and that Escape, sent
// from there, still closes the dialog.
describe('members dialog — the transfer and leave confirmations keep focus inside ([fe-49])', () => {
  async function press(control: HTMLElement): Promise<void> {
    control.focus()
    control.click()
    await flush()
  }

  async function escapeClosesTheDialog(el: HTMLElement): Promise<void> {
    keydown(document.activeElement as HTMLElement, 'Escape')
    await flush()
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
    expect(document.activeElement).toBe(must(el, 'tasks-list-detail-members'))
  }

  it("opening a row's transfer confirmation focuses its confirm button, which the prompt describes; Escape from there closes the dialog", async () => {
    const el = await openDialog()
    await press(inRow(el, 'u3', 'tasks-list-member-transfer'))
    const yes = inRow(el, 'u3', 'tasks-list-member-transfer-confirm-yes')
    expect(document.activeElement).toBe(yes)
    const prompt = inRow(el, 'u3', 'tasks-list-member-transfer-prompt')
    expect(prompt.textContent?.trim()).toBe('确认将所有权转让给「u3」？转让后你将成为可编辑成员')
    expect(prompt.getAttribute('role')).toBe('status')
    expect(yes.getAttribute('aria-describedby')).toBe(prompt.id)
    expect(document.getElementById(prompt.id)).toBe(prompt)
    await escapeClosesTheDialog(el)
  })

  it("cancelling it focuses that row's transfer button again; Escape from there closes the dialog", async () => {
    const el = await openDialog()
    await press(inRow(el, 'u3', 'tasks-list-member-transfer'))
    await press(inRow(el, 'u3', 'tasks-list-member-transfer-confirm-cancel'))
    expect(shown(el, 'tasks-list-member-transfer-confirm')).toBeNull()
    expect(document.activeElement).toBe(inRow(el, 'u3', 'tasks-list-member-transfer'))
    await escapeClosesTheDialog(el)
  })

  it('opening the leave confirmation focuses its confirm button, which the prompt describes; Escape from there closes the dialog', async () => {
    viewAs('u2', { myRole: 'edit' })
    const el = await openDialog()
    await press(must(el, 'tasks-list-leave'))
    const yes = must(el, 'tasks-list-leave-confirm-yes')
    expect(document.activeElement).toBe(yes)
    expect(keydown(yes, 'Enter', false, { repeat: true }).defaultPrevented).toBe(true)
    expect(keydown(yes, 'Enter').defaultPrevented).toBe(false)
    const prompt = must(el, 'tasks-list-leave-prompt')
    expect(prompt.textContent?.trim()).toBe('确认退出此清单？')
    expect(prompt.getAttribute('role')).toBe('status')
    expect(yes.getAttribute('aria-describedby')).toBe(prompt.id)
    expect(document.getElementById(prompt.id)).toBe(prompt)
    await escapeClosesTheDialog(el)
  })

  it('the leave confirmation buttons are in the Tab cycle, in their place before the close button', async () => {
    viewAs('u2', { myRole: 'edit' })
    const el = await openDialog()
    await press(must(el, 'tasks-list-leave'))
    const yes = must(el, 'tasks-list-leave-confirm-yes')
    expect(document.activeElement).toBe(yes)
    keydown(yes, 'Tab')
    expect(document.activeElement).toBe(must(el, 'tasks-list-leave-confirm-cancel'))
    keydown(document.activeElement as HTMLElement, 'Tab')
    expect(document.activeElement).toBe(must(el, 'tasks-list-members-close'))
    keydown(document.activeElement as HTMLElement, 'Tab', true)
    keydown(document.activeElement as HTMLElement, 'Tab', true)
    expect(document.activeElement).toBe(yes)
    keydown(yes, 'Tab', true)
    expect(document.activeElement).toBe(must(el, 'tasks-list-add-member-role'))
  })

  it('cancelling it focuses the leave button again; Escape from there closes the dialog', async () => {
    viewAs('u2', { myRole: 'edit' })
    const el = await openDialog()
    await press(must(el, 'tasks-list-leave'))
    await press(must(el, 'tasks-list-leave-confirm-cancel'))
    expect(shown(el, 'tasks-list-leave-confirm')).toBeNull()
    expect(document.activeElement).toBe(must(el, 'tasks-list-leave'))
    await escapeClosesTheDialog(el)
  })
})

// ---------------------------------------------------------------------------------------------
// Route edges and results that land late
// ---------------------------------------------------------------------------------------------

describe('members dialog — another list, and results that land late', () => {
  it('a route edge closes the dialog and gives the page its controls back', async () => {
    const pending = deferred<Response>()
    h_.addMemberReply.mockImplementation(() => pending.promise)
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u7')
    await submit(el, 'tasks-list-add-member-form')
    await go('/task-lists/tl_2')
    expect(text(el, 'tasks-list-detail-title')).toBe('Chores')
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
    expect(disabled(el, 'tasks-list-detail-archive')).toBe(false)
    expect(memberReads('tl_2')).toBe(0)
    const before = fetchCalls().length
    pending.resolve(jsonResponse(200, rosterBody('tl_1')))
    await flush()
    expect(fetchCalls().slice(before)).toEqual([])
    await click(el, 'tasks-list-detail-members')
    expect(rows(el)).toEqual([
      ['u1', 'owner'],
      ['u4', 'read'],
    ])
  })

  it('a roster read answered 404 after the dialog closed: no list read', async () => {
    const roster = deferred<Response>()
    h_.membersReply.mockImplementationOnce(() => roster.promise)
    const el = await openDialog()
    await click(el, 'tasks-list-members-close')
    roster.resolve(NOT_FOUND())
    await flush()
    expect(listReads()).toBe(1)
  })

  it('a roster read that lands after the dialog closed and opened again does not paint over the new read', async () => {
    const first = deferred<Response>()
    h_.membersReply.mockImplementationOnce(() => first.promise)
    const el = await openDialog()
    await click(el, 'tasks-list-members-close')
    await click(el, 'tasks-list-detail-members')
    expect(rows(el)).toHaveLength(3)
    first.resolve(jsonResponse(200, { items: [member('u_old', 'read')], total: 1 }))
    await flush()
    expect(rows(el)).toHaveLength(3)
  })

  it('a roster read answered 404 after the route moved on: no list read under either id', async () => {
    const roster = deferred<Response>()
    h_.membersReply.mockImplementationOnce(() => roster.promise)
    const el = await openDialog()
    await go('/task-lists/tl_2')
    roster.resolve(NOT_FOUND())
    await flush()
    expect(listReads('tl_1')).toBe(1)
    expect(listReads('tl_2')).toBe(1)
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
  })

  it('a transfer answered after the route moved on: no list read under either id, the lists bus still hears it once', async () => {
    const pending = deferred<Response>()
    h_.transferReply.mockImplementation(() => pending.promise)
    const bus = watchBus()
    const el = await openDialog()
    await click(rowOf(el, 'u2'), 'tasks-list-member-transfer')
    await click(el, 'tasks-list-member-transfer-confirm-yes')
    await go('/task-lists/tl_2')
    pending.resolve(jsonResponse(200, { id: 'tl_1', members: [{ userId: 'u1', role: 'edit' }, { userId: 'u2', role: 'owner' }] }))
    await flush()
    expect(listReads('tl_1')).toBe(1)
    expect(listReads('tl_2')).toBe(1)
    expect(text(el, 'tasks-list-detail-role')).toBe('我的角色：所有者')
    expect(bus).toHaveBeenCalledTimes(1)
  })

  // Left for a task page: that route has an `:id` too, so a result acted on after leaving would
  // read under the task's id.
  it('a transfer answered after the page was left for a task: no request at all, the lists bus still hears it once', async () => {
    const pending = deferred<Response>()
    h_.transferReply.mockImplementation(() => pending.promise)
    const bus = watchBus()
    const el = await openDialog()
    await click(rowOf(el, 'u2'), 'tasks-list-member-transfer')
    await click(el, 'tasks-list-member-transfer-confirm-yes')
    await go('/tasks/t1')
    must(el, 'other-page')
    const before = fetchCalls().length
    pending.resolve(jsonResponse(200, { id: 'tl_1', members: [{ userId: 'u1', role: 'edit' }, { userId: 'u2', role: 'owner' }] }))
    await flush()
    expect(fetchCalls().slice(before)).toEqual([])
    expect(bus).toHaveBeenCalledTimes(1)
  })

  it('a leave answered after the page was left for a task: no navigation, no request, the lists bus still hears it once', async () => {
    viewAs('u2', { myRole: 'edit' })
    const pending = deferred<Response>()
    h_.removeMemberReply.mockImplementation(() => pending.promise)
    const bus = watchBus()
    const el = await openDialog()
    await click(el, 'tasks-list-leave')
    await click(el, 'tasks-list-leave-confirm-yes')
    await go('/tasks/t1')
    const before = fetchCalls().length
    pending.resolve(jsonResponse(200, { id: 'tl_1', members: [{ userId: 'u1', role: 'owner' }] }))
    await flush()
    expect(router!.currentRoute.value.path).toBe('/tasks/t1')
    expect(fetchCalls().slice(before)).toEqual([])
    expect(bus).toHaveBeenCalledTimes(1)
  })

  it('a leave answered after the route moved on to another list: the page stays on it, the lists bus hears it once', async () => {
    viewAs('u2', { myRole: 'edit' })
    const pending = deferred<Response>()
    h_.removeMemberReply.mockImplementation(() => pending.promise)
    const bus = watchBus()
    const el = await openDialog()
    await click(el, 'tasks-list-leave')
    await click(el, 'tasks-list-leave-confirm-yes')
    await go('/task-lists/tl_2')
    pending.resolve(jsonResponse(200, { id: 'tl_1', members: [{ userId: 'u1', role: 'owner' }] }))
    await flush()
    expect(router!.currentRoute.value.path).toBe('/task-lists/tl_2')
    expect(text(el, 'tasks-list-detail-title')).toBe('Chores')
    expect(bus).toHaveBeenCalledTimes(1)
  })

  it.each(['add', 'role', 'remove', 'transfer', 'leave'] as const)('%s answered 404 after the route moved on: no banner, no list read, no roster read', async (action) => {
    const pending = deferred<Response>()
    const el = await perform(action, () => pending.promise)
    await go('/task-lists/tl_2')
    pending.resolve(NOT_FOUND())
    await flush()
    expect(listReads('tl_1')).toBe(1)
    expect(listReads('tl_2')).toBe(1)
    expect(memberReads('tl_1')).toBe(1)
    expect(memberReads('tl_2')).toBe(0)
    await click(el, 'tasks-list-detail-members')
    expect(shown(el, 'tasks-list-members-error')).toBeNull()
  })

  it('a code answered after the route moved on paints nothing on the next dialog', async () => {
    const pending = deferred<Response>()
    h_.removeMemberReply.mockImplementation(() => pending.promise)
    const el = await openDialog()
    await click(rowOf(el, 'u3'), 'tasks-list-member-remove')
    await go('/task-lists/tl_2')
    pending.resolve(code422('CREATED_BY_IMMUTABLE'))
    await flush()
    await click(el, 'tasks-list-detail-members')
    expect(errorSpots(el)).toEqual({})
  })
})

// ---------------------------------------------------------------------------------------------
// Names on the roster
// ---------------------------------------------------------------------------------------------

/** The ids of each people lookup, in the order they were sent. */
function lookups(): string[][] {
  return h_.peopleReply.mock.calls.map(([query]) => (new URLSearchParams(query as string).get('ids') ?? '').split(','))
}

/** A lookup answer naming each `[id, name]`. */
function named(people: Array<[string, string]>): Response {
  return jsonResponse(200, { items: people.map(([id, name]) => ({ id, name, detail: '', canUseTasks: true })), truncated: false })
}

/** The text of each roster row's member cell, in rendered order. */
function idTexts(el: ParentNode): Array<string | undefined> {
  return shownAll(el, 'tasks-list-member-id').map((node) => node.textContent?.trim())
}

/** A JWT-shaped token the app's own payload reader understands (header and signature are not read). */
function fakeToken(payload: Record<string, unknown>): string {
  return `h.${btoa(JSON.stringify(payload)).replace(/=+$/, '')}.s`
}
const TOKEN_A = fakeToken({ sub: 'u1', exp: 4102444800 })
const TOKEN_B = fakeToken({ sub: 'u9', exp: 4102444800 })

/** Another tab signs in: the shared storage changes and this tab is told nothing. */
function signIn(token: string): void {
  localStorage.setItem('auth_token', token)
}

/** The same, plus the `storage` event a browser delivers to the other tabs. */
function signInElsewhereWithEvent(token: string): void {
  signIn(token)
  window.dispatchEvent(new StorageEvent('storage', { key: 'auth_token', newValue: token }))
}

/** A sign-in in this tab: the session switch `useAuth` announces. */
function signInHere(token: string): void {
  signIn(token)
  notifyAuthPrincipalChange()
}

const SEEN_SWITCHES: Array<[string, (token: string) => void]> = [
  ['another tab (a storage change)', signInElsewhereWithEvent],
  ['this tab (a session switch)', signInHere],
]

/** The second reader gets a different list role and roster under the same route. */
function serveTwoReaders(scoped: boolean): void {
  const second = () => localStorage.getItem('auth_token') === TOKEN_B
  h_.getCurrentUserId.mockImplementation(async () => second() ? 'u9' : 'u1')
  h_.listReply.mockImplementation((id: string) => {
    if (id === 'tl_1' && second()) {
      return jsonResponse(200, listBody(id, { createdBy: 'u8', ownerId: 'u8', myRole: 'read' }))
    }
    return lists[id] ? jsonResponse(200, lists[id]) : NOT_FOUND()
  })
  h_.membersReply.mockImplementation((id: string, query: string) => {
    if (id === 'tl_1' && second()) {
      return page([member('u8', 'owner', scoped ? 'Second owner' : undefined),
        member('u9', 'read', scoped ? 'Second reader' : undefined)], query)
    }
    return rosters[id] ? page(rosters[id], query) : NOT_FOUND()
  })
}

function expectSecondRoster(el: HTMLElement): void {
  must(el, 'tasks-list-members-dialog')
  expect(rows(el)).toEqual([['u8', 'owner'], ['u9', 'read']])
  expect(idTexts(el)).toEqual(['Second owner', 'Second reader'])
  expect(shown(el, 'tasks-list-add-member-form')).toBeNull()
  expect(shown(el, 'tasks-list-member-role-select')).toBeNull()
  expect(shown(el, 'tasks-list-member-transfer-confirm')).toBeNull()
  expect(errorSpots(el)).toEqual({})
}

describe('members dialog — first action after an account switch', () => {
  afterEach(() => { localStorage.removeItem('auth_token') })

  it('a silent switch before opening members reloads the reader without opening or reading the old roster, then Leave removes the new reader', async () => {
    signIn(TOKEN_A)
    const el = await mountAt('/task-lists/tl_1')
    expect(listReads()).toBe(1)
    expect(h_.membersReply).not.toHaveBeenCalled()
    expect(h_.getCurrentUserId).toHaveBeenCalledTimes(1)
    serveTwoReaders(true)
    const newReaderId = deferred<string | null>()
    h_.getCurrentUserId.mockReturnValueOnce(newReaderId.promise)
    signIn(TOKEN_B)
    await click(el, 'tasks-list-detail-members')
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
    expect(h_.membersReply).not.toHaveBeenCalled()
    expect(writes()).toEqual([])
    expect(listReads()).toBe(2)
    expect(must(el, 'tasks-list-detail-role').getAttribute('data-role')).toBe('read')
    await click(el, 'tasks-list-detail-members')
    expect(h_.membersReply).toHaveBeenCalledTimes(1)
    expectSecondRoster(el)
    expect(writes()).toEqual([])
    expect(dialogControls(el)).toEqual({ add: false, leave: false })
    expect(h_.getCurrentUserId).toHaveBeenCalledTimes(2)
    expect(h_.getCurrentUserId.mock.results[1].value).toBe(newReaderId.promise)
    newReaderId.resolve('u9')
    await flush()
    expect(dialogControls(el)).toEqual({ add: false, leave: true })
    h_.removeMemberReply.mockImplementation(() => jsonResponse(200, { id: 'tl_1', members: [{ userId: 'u8', role: 'owner' }] }))
    await click(el, 'tasks-list-leave')
    await click(el, 'tasks-list-leave-confirm-yes')
    expect(writes().map(([p, i]) => `${i?.method} ${p}`)).toEqual(['DELETE /api/task-lists/tl_1/members/u9'])
    expect(router!.currentRoute.value.path).toBe('/tasks')
  })

  it('does not leave with the previous reader’s member id when confirmation detects a silent switch', async () => {
    const first = fakeToken({ sub: 'u2' })
    signIn(first)
    viewAs('u2', { myRole: 'edit' })
    const el = await openDialog()
    await click(el, 'tasks-list-leave')
    must(el, 'tasks-list-leave-confirm')
    serveTwoReaders(true)
    signIn(TOKEN_B)
    await click(el, 'tasks-list-leave-confirm-yes')
    expect(writes()).toEqual([])
    expect(router!.currentRoute.value.path).toBe('/task-lists/tl_1')
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
    await click(el, 'tasks-list-detail-members')
    expectSecondRoster(el)
    expect(shown(el, 'tasks-list-leave-confirm')).toBeNull()
  })

  it.each([
    { createdBy: 'u9', archive: true, leave: false },
    { createdBy: 'u8', archive: false, leave: true },
  ])('looks up the new reader when the list creator is $createdBy so archive and leave follow their identity', async ({ createdBy, archive, leave }) => {
    signIn(TOKEN_A)
    viewAs('u1', { ownerId: 'u8', createdBy: 'u8', myRole: 'read' }, [['u8', 'owner'], ['u1', 'read']])
    const el = await openDialog()
    expect(shown(el, 'tasks-list-detail-archive')).toBeNull()
    viewAs('u9', { ownerId: 'u8', createdBy, myRole: 'read' }, [['u8', 'owner'], ['u9', 'read']])
    signInHere(TOKEN_B)
    await flush()
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
    expect(shown(el, 'tasks-list-detail-archive') !== null).toBe(archive)
    expect(h_.getCurrentUserId).toHaveBeenCalledTimes(2)
    await click(el, 'tasks-list-detail-members')
    expect(rows(el)).toEqual([['u8', 'owner'], ['u9', 'read']])
    expect(dialogControls(el)).toEqual({ add: false, leave })
  })
})

describe('members dialog — names', () => {
  it("the rows, the row controls' names and the transfer prompt show the names; a member the lookup leaves out shows the id", async () => {
    h_.peopleReply.mockImplementation(() => named([['u1', '张三'], ['u2', '李四']]))
    const el = await openDialog()
    expect(lookups()).toEqual([['u1', 'u2', 'u3']])
    expect(idTexts(el)).toEqual(['张三', '李四', 'u3'])
    expect(rows(el)).toEqual([
      ['u1', 'owner'],
      ['u2', 'edit'],
      ['u3', 'read'],
    ])
    expect(roleSelect(el, 'u2').getAttribute('aria-label')).toBe('「李四」的角色')
    expect(inRow(el, 'u2', 'tasks-list-member-transfer').getAttribute('aria-label')).toBe('将所有权转让给「李四」')
    expect(inRow(el, 'u2', 'tasks-list-member-remove').getAttribute('aria-label')).toBe('移除成员「李四」')
    expect(inRow(el, 'u3', 'tasks-list-member-remove').getAttribute('aria-label')).toBe('移除成员「u3」')
    await click(rowOf(el, 'u2'), 'tasks-list-member-transfer')
    expect(text(el, 'tasks-list-member-transfer-prompt')).toBe('确认将所有权转让给「李四」？转让后你将成为可编辑成员')
  })

  it('a roster of 100 is looked up as 50 and 50; two members with the same name show the name and the id', async () => {
    rosters.tl_1 = [member('u1', 'owner'), ...Array.from({ length: 99 }, (_, i) => member(`m${String(i).padStart(3, '0')}`, 'read'))]
    h_.peopleReply.mockImplementation(() => named([['m000', '王五'], ['m001', '王五'], ['m002', '赵六']]))
    const el = await openDialog()
    expect(lookups().map((ids) => ids.length)).toEqual([50, 50])
    expect(inRow(el, 'm000', 'tasks-list-member-id').textContent?.trim()).toBe('王五 · m000')
    expect(inRow(el, 'm001', 'tasks-list-member-id').textContent?.trim()).toBe('王五 · m001')
    expect(inRow(el, 'm002', 'tasks-list-member-id').textContent?.trim()).toBe('赵六')
    expect(inRow(el, 'm000', 'tasks-list-member-remove').getAttribute('aria-label')).toBe('移除成员「王五 · m000」')
  })

  it('a typed add looks up the new id only', async () => {
    const el = await openDialog()
    h_.peopleReply.mockImplementation(() => named([['u7', '孙七']]))
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u7')
    await submit(el, 'tasks-list-add-member-form')
    expect(lookups()).toEqual([['u1', 'u2', 'u3'], ['u7']])
    expect(inRow(el, 'u7', 'tasks-list-member-id').textContent?.trim()).toBe('孙七')
  })

  it('a 403 lookup leaves the ids, and a typed add after it looks up nothing', async () => {
    h_.peopleReply.mockImplementation(() => jsonResponse(403, { error: 'Insufficient permissions' }))
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u7')
    await submit(el, 'tasks-list-add-member-form')
    expect(lookups()).toEqual([['u1', 'u2', 'u3']])
    expect(idTexts(el)).toEqual(['u1', 'u2', 'u3', 'u7'])
  })

  it('a lookup answered after the dialog closed is dropped; opened again, the roster is looked up again', async () => {
    const late = deferred<Response>()
    h_.peopleReply.mockImplementationOnce(() => late.promise)
    const el = await openDialog()
    await click(el, 'tasks-list-members-close')
    late.resolve(named([['u2', '李四']]))
    await flush()
    await click(el, 'tasks-list-detail-members')
    expect(lookups()).toEqual([['u1', 'u2', 'u3'], ['u1', 'u2', 'u3']])
    expect(idTexts(el)).toEqual(['u1', 'u2', 'u3'])
  })

  describe('account switches', () => {
    beforeEach(() => {
      localStorage.removeItem('auth_token')
      signIn(TOKEN_A)
      serveTwoReaders(false)
      h_.peopleReply.mockImplementation(() => localStorage.getItem('auth_token') === TOKEN_B
        ? named([['u8', 'Second owner'], ['u9', 'Second reader']])
        : named([['u2', '李四']]))
    })

    afterEach(() => {
      localStorage.removeItem('auth_token')
    })

    for (const [how, switchTo] of SEEN_SWITCHES) {
      it(`a switch to another account from ${how} closes the dialog; opening it again resolves the new names`, async () => {
        const el = await openDialog()
        expect(idTexts(el)).toEqual(['u1', '李四', 'u3'])
        switchTo(TOKEN_B)
        await flush()
        expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
        expect(memberReads()).toBe(1)
        expect(writes()).toEqual([])
        await click(el, 'tasks-list-detail-members')
        expectSecondRoster(el)
        expect(lookups()).toEqual([['u1', 'u2', 'u3'], ['u8', 'u9']])
        expect(memberReads()).toBe(2)
      })
    }
  })
})

// ---------------------------------------------------------------------------------------------
// List-scoped names. A paged row carries displayName (a string or null). The directory is not
// asked for those rows. A row that omits the field, and a member write's roster, stay as they were.
// ---------------------------------------------------------------------------------------------

describe('members dialog — scoped names', () => {
  /** Directory answers that must not win over a list name. */
  function directory(): Response {
    return named([
      ['u1', '目录甲'],
      ['u2', '目录乙'],
      ['u3', '目录丙'],
      ['u4', '目录丁'],
      ['u7', '孙七'],
      ['u100', '目录末'],
      ['person-000', '目录零'],
      ['person-001', '目录一'],
      ['person-002', '目录二'],
    ])
  }

  beforeEach(() => {
    h_.peopleReply.mockImplementation(directory)
  })

  it('shows each list name or id, including a blank name, on the row and on the transfer prompt, and does not look anyone up', async () => {
    rosters.tl_1 = [
      member('u1', 'owner', '张三'),
      member('u2', 'edit', '李四'),
      member('u3', 'read', null),
      member('u4', 'read', '   '),
    ]
    const el = await openDialog()
    expect(lookups()).toEqual([])
    expect(idTexts(el)).toEqual(['张三', '李四', 'u3', 'u4'])
    expect(roleSelect(el, 'u2').getAttribute('aria-label')).toBe('「李四」的角色')
    expect(inRow(el, 'u2', 'tasks-list-member-transfer').getAttribute('aria-label')).toBe('将所有权转让给「李四」')
    expect(inRow(el, 'u4', 'tasks-list-member-remove').getAttribute('aria-label')).toBe('移除成员「u4」')
    await click(rowOf(el, 'u2'), 'tasks-list-member-transfer')
    expect(text(el, 'tasks-list-member-transfer-prompt')).toBe('确认将所有权转让给「李四」？转让后你将成为可编辑成员')
    expect(lookups()).toEqual([])
  })

  it('shows a shared list name with the id, and does not look anyone up', async () => {
    rosters.tl_1 = [
      member('u1', 'owner', '王五'),
      member('person-000', 'edit', '王五'),
      member('person-001', 'read', '  王五  '),
      member('person-002', 'read', '赵六'),
    ]
    const el = await openDialog()
    expect(lookups()).toEqual([])
    expect(idTexts(el)).toEqual(['王五 · u1', '王五 · person-000', '王五 · person-001', '赵六'])
    expect(inRow(el, 'person-000', 'tasks-list-member-remove').getAttribute('aria-label')).toBe('移除成员「王五 · person-000」')
    await click(rowOf(el, 'person-000'), 'tasks-list-member-transfer')
    expect(text(el, 'tasks-list-member-transfer-prompt')).toBe('确认将所有权转让给「王五 · person-000」？转让后你将成为可编辑成员')
  })

  it('looks up only the row that omits displayName, and a directory name does not replace a list name', async () => {
    rosters.tl_1 = [member('u1', 'owner', '张三'), member('u2', 'edit'), member('u3', 'read', null)]
    const el = await openDialog()
    expect(lookups()).toEqual([['u2']])
    expect(idTexts(el)).toEqual(['张三', '目录乙', 'u3'])
  })

  it('reads the next member page and looks up only the row that omits displayName', async () => {
    rosters.tl_1 = [
      ...Array.from({ length: 100 }, (_, index) => member(`u${index}`, index === 0 ? 'owner' : 'read', `成员${index}`)),
      member('u100', 'read'),
    ]
    const el = await openDialog()
    expect(fetchCalls().map(([path]) => path).filter((path) => path.includes('/members?'))).toEqual([
      '/api/task-lists/tl_1/members?limit=100&offset=0',
      '/api/task-lists/tl_1/members?limit=100&offset=100',
    ])
    expect(lookups()).toEqual([['u100']])
    expect(idTexts(el)).toHaveLength(101)
    expect(idTexts(el)[0]).toBe('成员0')
    expect(idTexts(el)[100]).toBe('目录末')
  })

  it('a role change, a removal, and a transfer keep the list names and do not look anyone up', async () => {
    rosters.tl_1 = [member('u1', 'owner', '张三'), member('u2', 'edit', '李四'), member('u3', 'read', null)]
    const el = await openDialog()
    await pick(roleSelect(el, 'u2'), 'read')
    expect(idTexts(el)).toEqual(['张三', '李四', 'u3'])
    expect(roleSelect(el, 'u2').getAttribute('aria-label')).toBe('「李四」的角色')
    await click(rowOf(el, 'u3'), 'tasks-list-member-remove')
    expect(idTexts(el)).toEqual(['张三', '李四'])
    await click(rowOf(el, 'u2'), 'tasks-list-member-transfer')
    await click(el, 'tasks-list-member-transfer-confirm-yes')
    expect(idTexts(el)).toEqual(['张三', '李四'])
    expect(lookups()).toEqual([])
    must(el, 'tasks-list-members-dialog')
  })

  it('a typed add looks up only the new id, and a name on the write roster is not shown', async () => {
    rosters.tl_1 = [member('u1', 'owner', '张三'), member('u2', 'edit', '李四'), member('u3', 'read', null)]
    h_.addMemberReply.mockImplementation((id: string, body: string) => {
      const parsed = JSON.parse(body) as { userId: string; role: Role }
      if (!rosters[id].some((row) => row.userId === parsed.userId)) rosters[id].push(member(parsed.userId, parsed.role))
      return jsonResponse(200, {
        id,
        members: [...rosters[id]]
          .sort((a, b) => (a.userId < b.userId ? -1 : a.userId > b.userId ? 1 : 0))
          .map(({ userId, role }) => ({ userId, role, displayName: '写入名' })),
      })
    })
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u7')
    await submit(el, 'tasks-list-add-member-form')
    expect(lookups()).toEqual([['u7']])
    expect(inRow(el, 'u7', 'tasks-list-member-id').textContent?.trim()).toBe('孙七')
    expect(inRow(el, 'u1', 'tasks-list-member-id').textContent?.trim()).toBe('张三')
    expect(inRow(el, 'u2', 'tasks-list-member-id').textContent?.trim()).toBe('李四')
  })

  it('opening the dialog again still uses the list name and does not look anyone up', async () => {
    rosters.tl_1 = [member('u1', 'owner', '张三'), member('u2', 'edit', '李四'), member('u3', 'read', null)]
    const el = await openDialog()
    await click(el, 'tasks-list-members-close')
    await click(el, 'tasks-list-detail-members')
    expect(lookups()).toEqual([])
    expect(idTexts(el)).toEqual(['张三', '李四', 'u3'])
  })

  it('opening the dialog again after displayName is gone looks the members up', async () => {
    rosters.tl_1 = [member('u1', 'owner', '张三'), member('u2', 'edit', '李四'), member('u3', 'read', null)]
    const el = await openDialog()
    expect(idTexts(el)).toEqual(['张三', '李四', 'u3'])
    rosters.tl_1 = [member('u1', 'owner'), member('u2', 'edit'), member('u3', 'read')]
    await click(el, 'tasks-list-members-close')
    await click(el, 'tasks-list-detail-members')
    expect(lookups()).toEqual([['u1', 'u2', 'u3']])
    expect(idTexts(el)).toEqual(['目录甲', '目录乙', '目录丙'])
  })

  describe('account and list changes', () => {
    const TOKEN_REFRESHED = fakeToken({ sub: 'u1', exp: 4102448400 })

    beforeEach(() => {
      localStorage.removeItem('auth_token')
      signIn(TOKEN_A)
      serveTwoReaders(true)
      rosters.tl_1 = [member('u1', 'owner', '张三'), member('u2', 'edit', '李四'), member('u3', 'read', null)]
    })

    afterEach(() => {
      localStorage.removeItem('auth_token')
    })

    for (const [how, switchTo] of SEEN_SWITCHES) {
      it(`a switch to another account from ${how} closes the dialog; opening it again reads the new scoped names`, async () => {
        const el = await openDialog()
        expect(idTexts(el)).toEqual(['张三', '李四', 'u3'])
        switchTo(TOKEN_B)
        await flush()
        expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
        expect(memberReads()).toBe(1)
        expect(writes()).toEqual([])
        await click(el, 'tasks-list-detail-members')
        expectSecondRoster(el)
        expect(lookups()).toEqual([])
        expect(memberReads()).toBe(2)
      })
    }

    it('waits for the new reader’s list permission before reopening the roster and keeps it closed on refusal', async () => {
      const el = await openDialog()
      expect(idTexts(el)).toEqual(['张三', '李四', 'u3'])
      const permission = deferred<Response>()
      h_.listReply.mockImplementationOnce(() => permission.promise)
      signInHere(TOKEN_B)
      await flush()
      expect(idTexts(el)).toEqual([])
      expect(memberReads()).toBe(1)
      permission.resolve(NOT_FOUND())
      await flush()
      expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
      expect(idTexts(el)).toEqual([])
      expect(memberReads()).toBe(1)
      expect(lookups()).toEqual([])
      expect(writes()).toEqual([])
    })

    it('a token refresh for the same person keeps the open dialog and the list names', async () => {
      const el = await openDialog()
      expect(idTexts(el)).toEqual(['张三', '李四', 'u3'])
      signInElsewhereWithEvent(TOKEN_REFRESHED)
      notifyAuthPrincipalChange()
      await flush()
      must(el, 'tasks-list-members-dialog')
      expect(idTexts(el)).toEqual(['张三', '李四', 'u3'])
      expect(lookups()).toEqual([])
      expect(memberReads()).toBe(1)
    })

    it('discards a late roster after an announced account switch and shows only the new scoped names when opened again', async () => {
      const late = deferred<Response>()
      h_.membersReply.mockImplementationOnce(() => late.promise)
      const el = await openDialog()
      signInHere(TOKEN_B)
      late.resolve(jsonResponse(200, {
        items: [member('u1', 'owner', '张三'), member('u2', 'edit', '李四'), member('u3', 'read', null), member('u4', 'read')],
        total: 4,
      }))
      await flush()
      expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
      expect(idTexts(el)).toEqual([])
      expect(memberReads()).toBe(1)
      expect(lookups()).toEqual([])
      await click(el, 'tasks-list-detail-members')
      expectSecondRoster(el)
      expect(memberReads()).toBe(2)
      expect(lookups()).toEqual([])
    })

    it('stops paging the roster when the reader changes during the first page', async () => {
      const first = deferred<Response>()
      h_.membersReply.mockImplementationOnce(() => first.promise)
      const el = await openDialog()
      signIn(TOKEN_B)
      const items = Array.from({ length: 100 }, (_, index) => member(`u${index}`, 'read', 'Previous reader'))
      first.resolve(jsonResponse(200, { items, total: 101 }))
      await flush()
      expect(requests('GET', '/api/task-lists/tl_1/members?limit=100&offset=100')).toHaveLength(0)
      expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
      expect(requests('GET', '/api/task-lists/tl_1/members?limit=100&offset=0')).toHaveLength(1)
      expect(lookups()).toEqual([])
      await click(el, 'tasks-list-detail-members')
      expectSecondRoster(el)
      expect(requests('GET', '/api/task-lists/tl_1/members?limit=100&offset=0')).toHaveLength(2)
      expect(lookups()).toEqual([])
    })

    it('discards a late roster after a silent account switch and shows only the new scoped names when opened again', async () => {
      const late = deferred<Response>()
      h_.membersReply.mockImplementationOnce(() => late.promise)
      const el = await openDialog()
      signIn(TOKEN_B)
      late.resolve(jsonResponse(200, {
        items: [member('u1', 'owner', '张三'), member('u2', 'edit', '李四')],
        total: 2,
      }))
      await flush()
      expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
      expect(idTexts(el)).toEqual([])
      expect(memberReads()).toBe(1)
      expect(lookups()).toEqual([])
      await click(el, 'tasks-list-detail-members')
      expectSecondRoster(el)
      expect(memberReads()).toBe(2)
      expect(lookups()).toEqual([])
    })

    it('a late roster 404 after a silent account switch does not read the list for that answer', async () => {
      const late = deferred<Response>()
      h_.membersReply.mockImplementationOnce(() => late.promise)
      const el = await openDialog()
      const reads = listReads()
      signIn(TOKEN_B)
      late.resolve(NOT_FOUND())
      await flush()
      expect(listReads()).toBe(reads + 1)
      expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
      expect(memberReads()).toBe(1)
      expect(shown(el, 'tasks-list-detail-banner')).toBeNull()
    })

    it.each(['add', 'role', 'remove', 'transfer'] as const)('a late %s after a silent account switch leaves the new reader’s roster and releases the page', async (action) => {
      const pending = deferred<Response>()
      const el = await perform(action, () => pending.promise)
      expect(idTexts(el)).toEqual(['张三', '李四', 'u3'])
      expect(must(el, 'tasks-list-members-dialog').getAttribute('aria-busy')).toBe('true')
      signIn(TOKEN_B)
      const changed = {
        add: [member('u1', 'owner'), member('u2', 'edit'), member('u3', 'read'), member('u7', 'read')],
        role: [member('u1', 'owner'), member('u2', 'edit'), member('u3', 'edit')],
        remove: [member('u1', 'owner'), member('u2', 'edit')],
        transfer: [member('u1', 'edit'), member('u2', 'owner'), member('u3', 'read')],
      }[action]
      pending.resolve(jsonResponse(200, { id: 'tl_1', members: changed.map(({ userId, role }) => ({ userId, role })) }))
      await flush()
      expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
      expect(writes()).toHaveLength(1)
      expect(lookups()).toEqual([])
      expect(listReads()).toBe(2)
      expect(memberReads()).toBe(1)
      expect(must(el, 'tasks-list-detail').getAttribute('aria-busy')).toBe('false')
      await click(el, 'tasks-list-detail-members')
      expectSecondRoster(el)
      expect(memberReads()).toBe(2)
      expect((must(el, 'tasks-list-members-close') as HTMLButtonElement).disabled).toBe(false)
      expect(lookups()).toEqual([])
    })

    it('an add completed after a reported account switch does not look up its target for the new account', async () => {
      const pending = deferred<Response>()
      const el = await perform('add', () => pending.promise)
      signInElsewhereWithEvent(TOKEN_B)
      pending.resolve(jsonResponse(200, {
        id: 'tl_1', members: [{ userId: 'u1', role: 'owner' }, { userId: 'u7', role: 'read' }],
      }))
      await flush()
      expect(lookups()).toEqual([])
      expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
      expect(writes()).toHaveLength(1)
      expect(must(el, 'tasks-list-detail').getAttribute('aria-busy')).toBe('false')
      await click(el, 'tasks-list-detail-members')
      expectSecondRoster(el)
      expect((must(el, 'tasks-list-members-close') as HTMLButtonElement).disabled).toBe(false)
      expect(lookups()).toEqual([])
    })

    it('a roster that lands after the route moves on does not show the previous list names', async () => {
      const late = deferred<Response>()
      h_.membersReply.mockImplementationOnce(() => late.promise)
      const el = await openDialog()
      await go('/task-lists/tl_2')
      rosters.tl_2 = [member('u1', 'owner', '新主人'), member('u4', 'read', null)]
      await click(el, 'tasks-list-detail-members')
      expect(idTexts(el)).toEqual(['新主人', 'u4'])
      late.resolve(jsonResponse(200, {
        items: [member('u1', 'owner', '旧名字'), member('u4', 'read', '旧成员')],
        total: 2,
      }))
      await flush()
      expect(idTexts(el)).toEqual(['新主人', 'u4'])
      expect(lookups()).toEqual([])
    })
  })
})

// Keep the same dialog mounted when changing a prop, so unmount cannot mask a missing guard.
async function mountMembersOnly() {
  const list = ref(parseTaskList(lists.tl_1)!)
  const pending = ref(false)
  const changes: boolean[] = []
  container = document.createElement('div')
  document.body.appendChild(container)
  app = createApp({
    render: () => h(TaskListMembersDialog, {
      listId: list.value.id,
      list: list.value,
      currentUserId: 'u1',
      currentUserStatus: 'known',
      pending: pending.value,
      reloadList: async () => undefined,
      'onUpdate:pending': (value: boolean) => {
        changes.push(value)
        pending.value = value
      },
    }),
  })
  app.mount(container)
  await flush()
  return { el: container, list, changes }
}

function searchAnswer(people: Array<[string, string, boolean?]>): Response {
  return jsonResponse(200, {
    items: people.map(([id, name, canUseTasks = true]) => ({ id, name, detail: '', canUseTasks })),
    hasMore: false,
    requiresQuery: false,
  })
}

function personBox(el: HTMLElement, id: string): HTMLInputElement {
  const row = shownAll(el, 'task-people-picker-row').find((node) => node.dataset.personId === id)
  expect(row, id).toBeDefined()
  return must(row!, 'task-people-picker-check') as HTMLInputElement
}

async function searchMembers(el: HTMLElement): Promise<void> {
  await click(el, 'tasks-list-add-member-pick')
  await typeInto(el, 'task-people-picker-search', '陈')
  await vi.advanceTimersByTimeAsync(300)
  await flush()
}

async function stageMembers(el: HTMLElement, ...ids: string[]): Promise<void> {
  await searchMembers(el)
  for (const id of ids) personBox(el, id).click()
  await flush()
  await click(el, 'task-people-picker-confirm')
  expect(shown(el, 'task-people-picker')).toBeNull()
}

function staged(el: HTMLElement): Array<string | undefined> {
  return shownAll(el, 'tasks-list-add-member-pending').map((row) => row.dataset.pendingId)
}

function addBodies(): Array<string | undefined> {
  return requests('POST', '/api/task-lists/tl_1/members').map(([, init]) => init?.body)
}

function addAnswer(userId: string, role: Role = 'read'): Response {
  rosters.tl_1.push(member(userId, role))
  return jsonResponse(200, rosterBody('tl_1'))
}

describe('members dialog — adding by name', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    signIn(TOKEN_A)
    h_.searchReply.mockImplementation(() => searchAnswer([
      ['u1', '陈一'], ['u7', '陈七'], ['u8', '陈八', false], ['u9', '陈九'],
    ]))
  })

  afterEach(() => {
    vi.useRealTimers()
    localStorage.removeItem('auth_token')
  })

  it('folds the ID field out of the form and never submits a hidden draft', async () => {
    const el = await openDialog()
    const toggle = must(el, 'tasks-list-add-member-toggle')
    expect(text(el, 'tasks-list-add-member-pick')).toBe('按姓名选择')
    expect(toggle.textContent?.trim()).toBe('按用户 ID 添加')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(shown(el, 'tasks-list-add-member-input')).toBeNull()
    await click(el, 'tasks-list-add-member-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('true')
    await typeInto(el, 'tasks-list-add-member-input', 'u8')
    await pick(must(el, 'tasks-list-add-member-role') as HTMLSelectElement, 'edit')
    await click(el, 'tasks-list-add-member-toggle')
    expect(toggle.getAttribute('aria-expanded')).toBe('false')
    expect(shown(el, 'tasks-list-add-member-input')).toBeNull()
    await submit(el, 'tasks-list-add-member-form')
    expect(writes()).toEqual([])
    await stageMembers(el, 'u7')
    expect(shownAll(el, 'tasks-list-add-member-role')).toHaveLength(1)
    await click(el, 'tasks-list-add-member-submit')
    expect(addBodies()).toEqual([JSON.stringify({ userId: 'u7', role: 'edit' })])
  })

  it('keeps Enter, Tab, Shift+Tab and Escape in the picker and returns focus to its button', async () => {
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u8')
    const opener = must(el, 'tasks-list-add-member-pick')
    must(el, 'tasks-list-members-title').focus()
    opener.click()
    expect(document.activeElement).toBe(opener)
    await flush()
    const picker = must(el, 'task-people-picker')
    expect(picker.closest('.tasks-list-members__backdrop')).toBe(must(el, 'tasks-list-members-dialog').parentElement)
    expect(picker.closest('form')).toBeNull()
    const input = must(picker, 'task-people-picker-search')
    const cancel = must(picker, 'task-people-picker-cancel')
    expect(document.activeElement).toBe(input)
    expect(keydown(input, 'Enter').defaultPrevented).toBe(true)
    expect(keydown(input, 'Tab', true).defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(cancel)
    expect(keydown(cancel, 'Tab').defaultPrevented).toBe(true)
    expect(document.activeElement).toBe(input)
    expect(keydown(input, 'Escape').defaultPrevented).toBe(true)
    await flush()
    expect(shown(el, 'task-people-picker')).toBeNull()
    expect(document.activeElement).toBe(opener)
    expect(writes()).toEqual([])
    await click(el, 'tasks-list-add-member-pick')
    await click(el, 'task-people-picker-cancel')
    expect(document.activeElement).toBe(opener)
  })

  it('a member removed while also waiting to be added is not added back, and the transfer question is gone', async () => {
    const el = await openDialog()
    await stageMembers(el, 'u7', 'u8')
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u7')
    rosters.tl_1.push(member('u7', 'read'))
    await pick(roleSelect(el, 'u3'), 'edit')
    await click(rowOf(el, 'u7'), 'tasks-list-member-transfer')
    await click(rowOf(el, 'u7'), 'tasks-list-member-remove')
    expect(staged(el)).toEqual(['u8'])
    expect((must(el, 'tasks-list-add-member-input') as HTMLInputElement).value).toBe('')
    await click(el, 'tasks-list-add-member-submit')
    expect(addBodies()).toEqual([JSON.stringify({ userId: 'u8', role: 'read' })])
    await stageMembers(el, 'u7')
    await click(el, 'tasks-list-add-member-submit')
    expect(shown(rowOf(el, 'u7'), 'tasks-list-member-transfer')).toBeTruthy()
    expect(shown(el, 'tasks-list-member-transfer-confirm-yes')).toBeNull()
  })

  it('moves focus from a result to the search box when a new search replaces the results', async () => {
    const el = await openDialog()
    await searchMembers(el)
    await typeInto(el, 'task-people-picker-search', '陈八')
    personBox(el, 'u8').focus()
    await vi.advanceTimersByTimeAsync(300)
    await flush()
    expect(document.activeElement).toBe(must(el, 'task-people-picker-search'))
    keydown(document.activeElement!, 'Escape')
    await flush()
    expect(shown(el, 'task-people-picker')).toBeNull()
    expect(must(el, 'tasks-list-members-dialog')).toBeTruthy()
  })

  it('merges picks without writing, distinguishes namesakes and focuses the next removal or the opener', async () => {
    h_.searchReply.mockImplementation(() => searchAnswer([['u1', '陈一'], ['u7', '陈明'], ['u8', '陈明'], ['u9', '']]))
    const el = await openDialog()
    await stageMembers(el, 'u8')
    expect(document.activeElement).toBe(must(el, 'tasks-list-add-member-pick'))
    expect(staged(el)).toEqual(['u8'])
    expect(el.querySelector('#tasks-list-pending-title')?.textContent).toBe('待添加')
    expect(text(el, 'tasks-list-add-member-pending')).toContain('陈明')
    await searchMembers(el)
    expect(h_.searchReply.mock.calls).toEqual([['陈'], ['陈']])
    expect(personBox(el, 'u1').disabled).toBe(true)
    expect(personBox(el, 'u8').disabled).toBe(true)
    expect(text(el, 'task-people-picker-member')).toBe('已是成员')
    expect(text(el, 'task-people-picker-pending')).toBe('待添加')
    personBox(el, 'u8').click()
    personBox(el, 'u7').click()
    personBox(el, 'u9').click()
    await flush()
    await click(el, 'task-people-picker-confirm')
    expect(staged(el)).toEqual(['u8', 'u7', 'u9'])
    const remove = shownAll(el, 'tasks-list-add-member-discard')
    expect(remove.map((node) => node.getAttribute('aria-label'))).toEqual([
      '从待添加名单移除「陈明 · u8」', '从待添加名单移除「陈明 · u7」', '从待添加名单移除「u9」',
    ])
    expect(shownAll(el, 'tasks-list-add-member-pending').map((row) => row.querySelector('span')?.textContent))
      .toEqual(['陈明 · u8', '陈明 · u7', 'u9'])
    remove[0].focus()
    remove[0].click()
    await flush()
    expect(staged(el)).toEqual(['u7', 'u9'])
    expect(document.activeElement).toBe(remove[1])
    expect(remove[1].getAttribute('aria-label')).toBe('从待添加名单移除「陈明」')
    remove[2].focus()
    remove[2].click()
    await flush()
    expect(document.activeElement).toBe(must(el, 'tasks-list-add-member-pick'))
    expect(staged(el)).toEqual(['u7'])
    await click(el, 'tasks-list-add-member-discard')
    expect(document.activeElement).toBe(must(el, 'tasks-list-add-member-pick'))
    expect(disabled(el, 'tasks-list-add-member-submit')).toBe(true)
    expect(writes()).toEqual([])
  })

  it('reserves the last slot at 99 and focuses the title when the picker button is disabled', async () => {
    rosters.tl_1 = [member('u1', 'owner'), ...Array.from({ length: 98 }, (_, i) => member(`m${i}`, 'read'))]
    const el = await openDialog()
    await searchMembers(el)
    personBox(el, 'u7').click()
    await flush()
    expect(personBox(el, 'u8').disabled).toBe(true)
    expect(personBox(el, 'u7').disabled).toBe(false)
    await click(el, 'task-people-picker-confirm')
    expect(staged(el)).toEqual(['u7'])
    expect(disabled(el, 'tasks-list-add-member-pick')).toBe(true)
    expect(disabled(el, 'tasks-list-add-member-toggle')).toBe(true)
    expect(document.activeElement).toBe(must(el, 'tasks-list-members-title'))
    await click(el, 'tasks-list-add-member-discard')
    expect(document.activeElement).toBe(must(el, 'tasks-list-add-member-pick'))
    await stageMembers(el, 'u8')
    expect(writes()).toEqual([])
    await click(el, 'tasks-list-add-member-submit')
    expect(rows(el)).toHaveLength(100)
    expect(disabled(el, 'tasks-list-add-member-submit')).toBe(true)
    expect(addBodies()).toEqual([JSON.stringify({ userId: 'u8', role: 'read' })])
  })

  it('sends three exact bodies in tick order, one at a time, and holds the page across both clicks', async () => {
    const first = deferred<Response>()
    const second = deferred<Response>()
    const third = deferred<Response>()
    h_.addMemberReply.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise).mockReturnValueOnce(third.promise)
    const el = await openDialog()
    await stageMembers(el, 'u9', 'u7', 'u8')
    expect(staged(el)).toEqual(['u9', 'u7', 'u8'])
    expect(writes()).toEqual([])
    await pick(must(el, 'tasks-list-add-member-role') as HTMLSelectElement, 'edit')
    const submitButton = must(el, 'tasks-list-add-member-submit')
    submitButton.click()
    submitButton.click()
    await flush()
    const bodies = ['u9', 'u7', 'u8'].map((userId) => JSON.stringify({ userId, role: 'edit' }))
    expect(addBodies()).toEqual(bodies.slice(0, 1))
    expect(Object.values(pageControlsDisabled(el))).toEqual([true, true, true, true, true])
    for (const control of ['pick', 'toggle', 'role', 'submit', 'discard']) {
      expect(disabled(el, `tasks-list-add-member-${control}`)).toBe(true)
    }
    first.resolve(addAnswer('u9', 'edit'))
    await flush()
    expect(rows(el)).toContainEqual(['u9', 'edit'])
    expect(staged(el)).toEqual(['u7', 'u8'])
    expect(addBodies()).toEqual(bodies.slice(0, 2))
    expect(must(el, 'tasks-list-detail').getAttribute('aria-busy')).toBe('true')
    must(el, 'tasks-list-detail-archive').dispatchEvent(new MouseEvent('click'))
    await pick(roleSelect(el, 'u3'), 'edit')
    expect(writes()).toHaveLength(2)
    second.resolve(addAnswer('u7', 'edit'))
    await flush()
    expect(rows(el)).toContainEqual(['u7', 'edit'])
    expect(staged(el)).toEqual(['u8'])
    expect(addBodies()).toEqual(bodies)
    expect(disabled(el, 'tasks-list-detail-archive')).toBe(true)
    third.resolve(addAnswer('u8', 'edit'))
    await flush()
    expect(rows(el)).toContainEqual(['u8', 'edit'])
    expect(staged(el)).toEqual([])
    expect(writes()).toHaveLength(3)
    expect(memberReads()).toBe(1)
    expect(disabled(el, 'tasks-list-detail-archive')).toBe(false)
    expect(text(el, 'tasks-list-add-member-result')).toBe('所选 3 人都已在清单中')
    expect(must(el, 'tasks-list-add-member-result').getAttribute('role')).toBe('status')
  })

  it('stops at the second failure, then retries only the two still pending under one lock per batch', async () => {
    h_.addMemberReply.mockImplementationOnce(() => addAnswer('u7')).mockReturnValueOnce(code422('INACTIVE_ORG_MEMBER'))
    const { el, changes } = await mountMembersOnly()
    await stageMembers(el, 'u7', 'u8', 'u9')
    await click(el, 'tasks-list-add-member-submit')
    const bodies = ['u7', 'u8', 'u9'].map((userId) => JSON.stringify({ userId, role: 'read' }))
    expect(addBodies()).toEqual(bodies.slice(0, 2))
    expect(changes).toEqual([true, false])
    expect(rows(el)).toContainEqual(['u7', 'read'])
    expect(staged(el)).toEqual(['u8', 'u9'])
    expect(text(el, 'tasks-list-add-member-result')).toBe('所选人员中 1 人已在清单中，添加「陈八」失败，1 人未处理')
    expect(text(el, 'tasks-list-add-member-error')).toBe('该用户不在当前组织或已停用')
    expect(must(el, 'tasks-list-add-member-error').getAttribute('role')).toBe('alert')
    expect(memberReads()).toBe(1)
    await vi.advanceTimersByTimeAsync(60000)
    expect(addBodies()).toEqual(bodies.slice(0, 2))
    await click(el, 'tasks-list-add-member-submit')
    expect(addBodies()).toEqual([bodies[0], bodies[1], bodies[1], bodies[2]])
    expect(changes).toEqual([true, false, true, false])
    expect(staged(el)).toEqual([])
    expect(errorSpots(el)).toEqual({})
    expect(text(el, 'tasks-list-add-member-result')).toBe('所选 2 人都已在清单中')
  })

  it('skips a pick already in the last response and only uses directory names for new rows', async () => {
    rosters.tl_1 = [member('u1', 'owner', '清单姓名'), member('u2', 'edit', null)]
    h_.peopleReply.mockImplementation(() => named([['u7', '目录姓名'], ['u8', '另一个姓名']]))
    h_.addMemberReply.mockImplementationOnce(() => {
      rosters.tl_1.push(member('u8', 'edit'))
      return addAnswer('u7')
    })
    const el = await openDialog()
    await stageMembers(el, 'u7', 'u8', 'u9')
    expect(lookups()).toEqual([])
    await click(el, 'tasks-list-add-member-submit')
    expect(addBodies()).toEqual(['u7', 'u9'].map((userId) => JSON.stringify({ userId, role: 'read' })))
    expect(lookups()).toEqual([['u7', 'u8'], ['u9']])
    expect(idTexts(el)).toEqual(['清单姓名', 'u2', '目录姓名', '另一个姓名', 'u9'])
    expect(rows(el)).toContainEqual(['u8', 'edit'])
    expect(staged(el)).toEqual([])
    expect(text(el, 'tasks-list-add-member-result')).toBe('所选 3 人都已在清单中；1 人保留原有角色')
  })

  it('stops when a response fills the list and keeps the unsent pick', async () => {
    rosters.tl_1 = [member('u1', 'owner'), ...Array.from({ length: 97 }, (_, i) => member(`m${i}`, 'read'))]
    const el = await openDialog()
    await stageMembers(el, 'u7', 'u8')
    rosters.tl_1.push(member('somebody-else', 'read'))
    await click(el, 'tasks-list-add-member-submit')
    expect(rows(el)).toHaveLength(100)
    expect(addBodies()).toEqual([JSON.stringify({ userId: 'u7', role: 'read' })])
    expect(staged(el)).toEqual(['u8'])
    expect(text(el, 'tasks-list-add-member-result')).toBe('所选人员中 1 人已在清单中，1 人未处理')
    expect(text(el, 'tasks-list-add-member-cap')).toBe('成员数已达上限')
    await submit(el, 'tasks-list-add-member-form')
    expect(writes()).toHaveLength(1)
  })

  it.each([
    ['a network failure', () => Promise.reject(new TypeError('offline'))],
    ['a timeout', () => Promise.reject(new DOMException('Timeout', 'TimeoutError'))],
    ['a server error', () => jsonResponse(503, {})],
    ['an inconsistent 200', () => jsonResponse(200, rosterBody('tl_1'))],
  ] as const)('quietly reconciles %s before unlocking and never repeats an answered member', async (_reason, reply) => {
    const reread = deferred<Response>()
    const el = await openDialog()
    await stageMembers(el, 'u7', 'u8', 'u9')
    h_.membersReply.mockReturnValueOnce(reread.promise)
    h_.addMemberReply.mockImplementationOnce(() => addAnswer('u7')).mockImplementationOnce(reply)
    await click(el, 'tasks-list-add-member-submit')
    expect(writes()).toHaveLength(2)
    expect(memberReads()).toBe(2)
    expect(shown(el, 'tasks-list-members-loading')).toBeNull()
    expect(rows(el)).toContainEqual(['u7', 'read'])
    expect(disabled(el, 'tasks-list-detail-archive')).toBe(true)
    expect(disabled(el, 'tasks-list-add-member-submit')).toBe(true)
    expect(must(el, 'tasks-list-members-error').getAttribute('role')).toBe('alert')
    rosters.tl_1.push(member('u8', 'read', '名单上的陈八'))
    reread.resolve(page(rosters.tl_1, 'offset=0'))
    await flush()
    expect(inRow(el, 'u8', 'tasks-list-member-id').textContent).toBe('名单上的陈八')
    expect(staged(el)).toEqual(['u9'])
    expect(text(el, 'tasks-list-add-member-result')).toBe('所选人员中 2 人已在清单中，1 人未处理')
    expect(errorSpots(el)).toEqual({})
    expect(disabled(el, 'tasks-list-detail-archive')).toBe(false)
    expect(writes()).toHaveLength(2)
    await click(el, 'tasks-list-add-member-submit')
    expect(addBodies()).toEqual(['u7', 'u8', 'u9'].map((userId) => JSON.stringify({ userId, role: 'read' })))
    expect(memberReads()).toBe(2)
  })

  it('keeps an unconfirmed person and reports the unknown result separately from unprocessed people', async () => {
    h_.addMemberReply.mockReturnValueOnce(jsonResponse(500, {}))
    const el = await openDialog()
    await stageMembers(el, 'u7', 'u8')
    await click(el, 'tasks-list-add-member-submit')
    expect(memberReads()).toBe(2)
    expect(staged(el)).toEqual(['u7', 'u8'])
    expect(text(el, 'tasks-list-add-member-result')).toBe('所选人员中 0 人已在清单中，「陈七」的添加结果未知，1 人未处理')
    expect(text(el, 'tasks-list-members-error')).toBe('操作失败，请稍后重试')
    expect(writes()).toHaveLength(1)
    await click(el, 'tasks-list-add-member-submit')
    expect(addBodies()).toEqual(['u7', 'u7', 'u8'].map((userId) => JSON.stringify({ userId, role: 'read' })))
  })

  it('blocks both submission routes when a page write starts with the ID field already open', async () => {
    const archive = deferred<Response>()
    h_.archiveReply.mockReturnValueOnce(archive.promise)
    const el = await openDialog()
    await stageMembers(el, 'u8')
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u7')
    await click(el, 'tasks-list-detail-archive')
    expect(disabled(el, 'tasks-list-add-member-input')).toBe(true)
    expect(disabled(el, 'tasks-list-add-member-submit')).toBe(true)
    await submit(el, 'tasks-list-add-member-form')
    expect(writes()).toHaveLength(1)
    expect(addBodies()).toEqual([])
    archive.resolve(jsonResponse(200, lists.tl_1))
    await flush()
    await click(el, 'tasks-list-add-member-submit')
    expect(addBodies()).toEqual(['u8', 'u7'].map((userId) => JSON.stringify({ userId, role: 'read' })))
  })

  it('drops the draft and result on close and counts a typed duplicate only once', async () => {
    const el = await openDialog()
    await stageMembers(el, 'u8', 'u7')
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u8')
    h_.addMemberReply.mockImplementationOnce(() => addAnswer('u8')).mockReturnValueOnce(code422('INVALID_MEMBER'))
    await click(el, 'tasks-list-add-member-submit')
    expect(staged(el)).toEqual(['u7'])
    expect(text(el, 'tasks-list-add-member-result')).toBe('所选人员中 1 人已在清单中，添加「陈七」失败，0 人未处理')
    expect((must(el, 'tasks-list-add-member-input') as HTMLInputElement).value).toBe('')
    await click(el, 'tasks-list-members-close')
    await click(el, 'tasks-list-detail-members')
    expect(staged(el)).toEqual([])
    expect(shown(el, 'tasks-list-add-member-result')).toBeNull()
    expect(shown(el, 'tasks-list-add-member-input')).toBeNull()
    expect(writes()).toHaveLength(2)
  })

  it('discarding a pick also removes its duplicate from the ID field', async () => {
    const el = await openDialog()
    await stageMembers(el, 'u8')
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', ' u8 ')
    await click(el, 'tasks-list-add-member-discard')
    expect((must(el, 'tasks-list-add-member-input') as HTMLInputElement).value).toBe('')
    expect(disabled(el, 'tasks-list-add-member-submit')).toBe(true)
    await submit(el, 'tasks-list-add-member-form')
    expect(writes()).toEqual([])
  })

  it('does not mark the still-unsent ID invalid when a picked name fails first', async () => {
    const el = await openDialog()
    await stageMembers(el, 'u7')
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u8')
    h_.addMemberReply.mockReturnValueOnce(code422('INVALID_MEMBER'))
    await click(el, 'tasks-list-add-member-submit')
    expect(text(el, 'tasks-list-add-member-result')).toBe('所选人员中 0 人已在清单中，添加「陈七」失败，1 人未处理')
    expect(must(el, 'tasks-list-add-member-input').getAttribute('aria-invalid')).toBeNull()
    expect(must(el, 'tasks-list-add-member-input').getAttribute('aria-describedby')).toBeNull()
    expect(addBodies()).toEqual([JSON.stringify({ userId: 'u7', role: 'read' })])
  })

  it('keeps the last roster and the retry when the quiet read also fails', async () => {
    const el = await openDialog()
    await stageMembers(el, 'u7', 'u8', 'u9')
    h_.addMemberReply.mockImplementationOnce(() => addAnswer('u7')).mockReturnValueOnce(jsonResponse(500, {}))
    h_.membersReply.mockRejectedValueOnce(new TypeError('offline'))
    await click(el, 'tasks-list-add-member-submit')
    expect(memberReads()).toBe(2)
    expect(rows(el)).toContainEqual(['u7', 'read'])
    expect(staged(el)).toEqual(['u8', 'u9'])
    expect(text(el, 'tasks-list-add-member-result')).toBe('所选人员中 1 人已在清单中，「陈八」的添加结果未知，1 人未处理')
    expect(disabled(el, 'tasks-list-add-member-submit')).toBe(false)
    expect(writes()).toHaveLength(2)
    await click(el, 'tasks-list-add-member-submit')
    expect(addBodies()).toEqual(['u7', 'u8', 'u8', 'u9'].map((userId) => JSON.stringify({ userId, role: 'read' })))
  })

  it('checks the page lock again at search time, after the picker has opened', async () => {
    const archive = deferred<Response>()
    h_.archiveReply.mockReturnValueOnce(archive.promise)
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-pick')
    await typeInto(el, 'task-people-picker-search', '陈')
    await click(el, 'tasks-list-detail-archive')
    await vi.advanceTimersByTimeAsync(300)
    expect(h_.searchReply).not.toHaveBeenCalled()
    await click(el, 'task-people-picker-cancel')
    expect(document.activeElement).toBe(must(el, 'tasks-list-members-title'))
    archive.resolve(jsonResponse(200, lists.tl_1))
    await flush()
    expect(disabled(el, 'tasks-list-add-member-pick')).toBe(false)
  })

  it.each([
    ['account', TOKEN_B],
    ['organization', fakeToken({ sub: 'u1', tenantId: 'other-org', exp: 4102444800 })],
  ])('a silent %s switch during the second write drops its answer and never sends the third', async (_what, token) => {
    const second = deferred<Response>()
    h_.addMemberReply.mockImplementationOnce(() => addAnswer('u7')).mockReturnValueOnce(second.promise)
    const el = await openDialog()
    await stageMembers(el, 'u7', 'u8', 'u9')
    await click(el, 'tasks-list-add-member-submit')
    expect(writes()).toHaveLength(2)
    signIn(token)
    second.resolve(addAnswer('u8'))
    await flush()
    expect(writes()).toHaveLength(2)
    expect(lookups()).toEqual([['u1', 'u2', 'u3'], ['u7']])
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
    expect(disabled(el, 'tasks-list-detail-archive')).toBe(false)
    await click(el, 'tasks-list-detail-members')
    expect(staged(el)).toEqual([])
    expect(shown(el, 'tasks-list-add-member-result')).toBeNull()
  })

  it('checks the reader again between accepting a roster and sending the next person', async () => {
    const el = await openDialog()
    await stageMembers(el, 'u7', 'u8')
    h_.peopleReply.mockImplementationOnce(() => {
      signIn(TOKEN_B)
      return named([])
    })
    await click(el, 'tasks-list-add-member-submit')
    expect(lookups()).toEqual([['u1', 'u2', 'u3'], ['u7']])
    expect(addBodies()).toEqual([JSON.stringify({ userId: 'u7', role: 'read' })])
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
  })

  it('unmounts on a route change and ignores the old batch after the next dialog opens', async () => {
    const second = deferred<Response>()
    h_.addMemberReply.mockImplementationOnce(() => addAnswer('u7')).mockReturnValueOnce(second.promise)
    const el = await openDialog()
    await stageMembers(el, 'u7', 'u8', 'u9')
    await click(el, 'tasks-list-add-member-submit')
    expect(writes()).toHaveLength(2)
    await go('/task-lists/tl_2')
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
    expect(disabled(el, 'tasks-list-detail-archive')).toBe(false)
    await click(el, 'tasks-list-detail-members')
    const before = fetchCalls().length
    second.resolve(jsonResponse(500, {}))
    await flush()
    expect(fetchCalls().slice(before)).toEqual([])
    expect(rows(el)).toEqual([['u1', 'owner'], ['u4', 'read']])
    expect(staged(el)).toEqual([])
    expect(shown(el, 'tasks-list-add-member-result')).toBeNull()
    expect(errorSpots(el)).toEqual({})
  })

  it.each(['list', 'permission'] as const)('a %s change in place stops an outstanding batch even if management returns', async (change) => {
    const second = deferred<Response>()
    h_.addMemberReply.mockImplementationOnce(() => addAnswer('u7')).mockReturnValueOnce(second.promise)
    const { el, list, changes } = await mountMembersOnly()
    await stageMembers(el, 'u7', 'u8', 'u9')
    await click(el, 'tasks-list-add-member-submit')
    expect(writes()).toHaveLength(2)
    if (change === 'list') list.value = parseTaskList(lists.tl_2)!
    else list.value.myRole = 'read'
    await flush()
    if (change === 'permission') {
      expect(shown(el, 'tasks-list-add-member-form')).toBeNull()
      list.value.myRole = 'edit'
      await flush()
    }
    expect(staged(el)).toEqual([])
    const before = fetchCalls().length
    second.resolve(addAnswer('u8'))
    await flush()
    expect(fetchCalls().slice(before)).toEqual([])
    expect(changes).toEqual([true, false])
    expect(rows(el)).not.toContainEqual(['u8', 'read'])
    expect(rows(el)).toContainEqual(change === 'list' ? ['u4', 'read'] : ['u7', 'read'])
    expect(staged(el)).toEqual([])
    expect(shown(el, 'tasks-list-add-member-result')).toBeNull()
    expect(errorSpots(el)).toEqual({})
  })

  it('names the right one of two namesakes when the other has just been added', async () => {
    h_.searchReply.mockImplementation(() => searchAnswer([['u7', '陈明'], ['u8', '陈明']]))
    const el = await openDialog()
    h_.peopleReply.mockReturnValue(new Promise(() => undefined))
    await stageMembers(el, 'u7', 'u8')
    h_.addMemberReply.mockImplementationOnce(() => addAnswer('u7')).mockReturnValueOnce(code422('INVALID_MEMBER'))
    await click(el, 'tasks-list-add-member-submit')
    expect(text(el, 'tasks-list-add-member-result')).toContain('添加「陈明 · u8」失败')
  })

  it('says so when someone who had already joined kept another role', async () => {
    const el = await openDialog()
    await stageMembers(el, 'u7')
    await pick(must(el, 'tasks-list-add-member-role') as HTMLSelectElement, 'edit')
    h_.addMemberReply.mockImplementationOnce(() => addAnswer('u7', 'read'))
    await click(el, 'tasks-list-add-member-submit')
    expect(text(el, 'tasks-list-add-member-result')).toBe('所选 1 人都已在清单中；1 人保留原有角色')
  })

  it('keeps the people waiting when the roster cannot be read again after a 404', async () => {
    const el = await openDialog()
    await stageMembers(el, 'u7', 'u8')
    h_.addMemberReply.mockReturnValueOnce(jsonResponse(404, {}))
    h_.membersReply.mockRejectedValueOnce(new TypeError('offline'))
    await click(el, 'tasks-list-add-member-submit')
    expect(memberReads()).toBe(2)
    expect(staged(el)).toEqual(['u7', 'u8'])
  })

  it('sends an ID that is only on the roster read before the batch', async () => {
    const el = await openDialog()
    rosters.tl_1 = rosters.tl_1.filter((row) => row.userId !== 'u3')
    h_.addMemberReply.mockImplementationOnce(() => addAnswer('u3'))
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u3')
    await click(el, 'tasks-list-add-member-submit')
    expect(addBodies()).toEqual([JSON.stringify({ userId: 'u3', role: 'read' })])
  })

  it('reads the roster again when the viewer is given the edit role', async () => {
    lists.tl_1 = listBody('tl_1', { name: 'Groceries', myRole: 'read' })
    rosters.tl_1[0].role = 'read'
    const { el, list } = await mountMembersOnly()
    expect(shown(el, 'tasks-list-add-member-form')).toBeNull()
    const reads = memberReads()
    rosters.tl_1[0].role = 'edit'
    list.value = { ...list.value, myRole: 'edit' }
    await flush()
    expect(memberReads()).toBe(reads + 1)
    expect(rows(el)).toContainEqual(['u1', 'edit'])
    expect(shown(el, 'tasks-list-add-member-form')).toBeTruthy()
  })

  describe('when a list refresh gives the viewer the edit role', () => {
    async function openAsReader(): Promise<HTMLElement> {
      viewAs('u2', { myRole: 'read' })
      rosters.tl_1[1].role = 'read'
      return openDialog()
    }
    async function refreshAsEditor(): Promise<void> {
      lists.tl_1 = listBody('tl_1', { name: 'Groceries', myRole: 'edit' })
      rosters.tl_1[1].role = 'edit'
      window.dispatchEvent(new Event('focus'))
      await flush(80)
    }

    it('a roster read still out does not undo a removal made meanwhile', async () => {
      const el = await openAsReader()
      const late = deferred<Response>()
      h_.membersReply.mockReturnValueOnce(late.promise)
      await refreshAsEditor()
      const old = page([...rosters.tl_1], 'offset=0')
      await click(inRow(el, 'u3', 'tasks-list-member-remove').parentElement as HTMLElement, 'tasks-list-member-remove')
      expect(rows(el).map(([id]) => id)).toEqual(['u1', 'u2'])
      late.resolve(old)
      await flush()
      expect(rows(el).map(([id]) => id)).toEqual(['u1', 'u2'])
    })

    it('leaves a first read that is still out alone', async () => {
      viewAs('u2', { myRole: 'read' })
      const el = await mountAt('/task-lists/tl_1')
      const first = deferred<Response>()
      h_.membersReply.mockReturnValueOnce(first.promise)
      await click(el, 'tasks-list-detail-members')
      await refreshAsEditor()
      expect(memberReads()).toBe(1)
      first.resolve(page(rosters.tl_1, 'offset=0'))
      await flush()
      expect(rows(el)).toHaveLength(3)
      expect(shown(el, 'tasks-list-add-member-form')).toBeTruthy()
    })

    it('reads again at the next refresh after a failed read', async () => {
      const el = await openAsReader()
      h_.membersReply.mockRejectedValueOnce(new TypeError('offline'))
      await refreshAsEditor()
      expect(shown(el, 'tasks-list-add-member-form')).toBeNull()
      await refreshAsEditor()
      expect(shown(el, 'tasks-list-add-member-form')).toBeTruthy()
      const reads = memberReads()
      await refreshAsEditor()
      expect(memberReads()).toBe(reads)
    })

    it.each([
      ['edit', ['u7', 'u8'], 'u99'],
      ['read', [], ''],
    ] as const)("the viewer's id arriving late keeps the draft until a new roster answers %s", async (role, people, typed) => {
      const viewer = deferred<string>()
      viewAs('u2', { myRole: 'read' })
      h_.getCurrentUserId.mockReturnValue(viewer.promise)
      rosters.tl_1[1].role = 'read'
      const el = await openDialog()
      await refreshAsEditor()
      await stageMembers(el, 'u7', 'u8')
      await click(el, 'tasks-list-add-member-toggle')
      await typeInto(el, 'tasks-list-add-member-input', 'u99')
      must(el, 'tasks-list-add-member-input').focus()
      const reread = deferred<Response>()
      h_.membersReply.mockReturnValueOnce(reread.promise)
      const reads = memberReads()
      viewer.resolve('u2')
      await flush()
      expect(memberReads()).toBe(reads + 1)
      expect(document.activeElement).toBe(must(el, 'tasks-list-members-title'))
      reread.resolve(page([member('u1', 'owner'), member('u2', role)], 'offset=0'))
      await flush()
      expect(memberReads()).toBe(reads + 1)
      if (role === 'read') {
        expect(shown(el, 'tasks-list-add-member-form')).toBeNull()
        await refreshAsEditor()
        await click(el, 'tasks-list-add-member-toggle')
      }
      expect(staged(el)).toEqual(people)
      expect((must(el, 'tasks-list-add-member-input') as HTMLInputElement).value).toBe(typed)
    })

    /** An editor by the list, read-only in the roster on screen, and not yet known to be `u2`. */
    async function openBeforeViewerIsKnown() {
      const viewer = deferred<string>()
      viewAs('u2', { myRole: 'read' })
      h_.getCurrentUserId.mockReturnValue(viewer.promise)
      rosters.tl_1[1].role = 'read'
      const el = await openDialog()
      await refreshAsEditor()
      return { el, viewer }
    }

    it.each(['ok', 404, 503] as const)("the viewer's id arriving while an add is out does not drop its answer: %s", async (answer) => {
      const { el, viewer } = await openBeforeViewerIsKnown()
      await stageMembers(el, 'u7', 'u8')
      const first = deferred<Response>()
      h_.addMemberReply.mockReturnValueOnce(first.promise)
      await click(el, 'tasks-list-add-member-submit')
      viewer.resolve('u2')
      await flush()
      rosters.tl_1[1].role = 'edit'
      first.resolve(answer === 'ok' ? addAnswer('u7') : (rosters.tl_1.push(member('u7', 'read')), answer === 404 ? NOT_FOUND() : jsonResponse(503, {})))
      await flush(80)
      expect(rows(el)).toContainEqual(['u7', 'read'])
      expect(staged(el)).toEqual(answer === 'ok' ? [] : ['u8'])
      expect(shown(el, 'tasks-list-add-member-form')).toBeTruthy()
      expect(h_.addMemberReply).toHaveBeenCalledTimes(answer === 'ok' ? 2 : 1)
    })

    it("the viewer's id arriving closes a people picker that can no longer confirm, and keeps the draft", async () => {
      const { el, viewer } = await openBeforeViewerIsKnown()
      await stageMembers(el, 'u7')
      await click(el, 'tasks-list-add-member-pick')
      expect(document.querySelector('[data-testid="task-people-picker"]')).toBeTruthy()
      const reread = deferred<Response>()
      h_.membersReply.mockReturnValueOnce(reread.promise)
      viewer.resolve('u2')
      await flush()
      expect(document.querySelector('[data-testid="task-people-picker"]')).toBeNull()
      expect(document.activeElement).toBe(must(el, 'tasks-list-members-title'))
      reread.resolve(page([member('u1', 'owner'), member('u2', 'edit')], 'offset=0'))
      await flush()
      expect(staged(el)).toEqual(['u7'])
    })

    it('reads once more when the first read answers with the role from before the refresh', async () => {
      viewAs('u2', { myRole: 'read' })
      const el = await mountAt('/task-lists/tl_1')
      const first = deferred<Response>()
      h_.membersReply.mockReturnValueOnce(first.promise)
      await click(el, 'tasks-list-detail-members')
      await refreshAsEditor()
      first.resolve(page([member('u1', 'owner'), member('u2', 'read'), member('u3', 'read')], 'offset=0'))
      await flush()
      expect(memberReads()).toBe(2)
      expect(rows(el)).toContainEqual(['u2', 'edit'])
      expect(shown(el, 'tasks-list-add-member-form')).toBeTruthy()
    })

    it('reads again once a page write ends when the list refresh came during that write', async () => {
      viewAs('u2', { myRole: 'read', createdBy: 'u2' })
      rosters.tl_1[1].role = 'read'
      const el = await openDialog()
      lists.tl_1 = { ...lists.tl_1, myRole: 'edit' }
      rosters.tl_1[1].role = 'edit'
      const archived = deferred<Response>()
      h_.archiveReply.mockReturnValueOnce(archived.promise)
      await click(el, 'tasks-list-detail-archive')
      window.dispatchEvent(new Event('focus'))
      await flush(80)
      expect(memberReads()).toBe(1)
      archived.resolve(jsonResponse(200, lists.tl_1))
      await flush(80)
      expect(memberReads()).toBe(2)
      expect(shown(el, 'tasks-list-add-member-form')).toBeTruthy()
    })

    it('reads only once per refresh while the roster keeps saying read-only', async () => {
      const el = await openAsReader()
      h_.membersReply.mockImplementation(() => page([member('u1', 'owner'), member('u2', 'read')], 'offset=0'))
      await refreshAsEditor()
      expect(memberReads()).toBe(2)
      await refreshAsEditor()
      expect(memberReads()).toBe(3)
      expect(shown(el, 'tasks-list-add-member-form')).toBeNull()
    })

    it('a first read that failed is tried again at each refresh until it succeeds', async () => {
      h_.membersReply.mockRejectedValueOnce(new TypeError('offline')).mockRejectedValueOnce(new TypeError('offline'))
      const el = await openAsReader()
      must(el, 'tasks-list-members-load-error')
      await refreshAsEditor()
      expect(memberReads()).toBe(2)
      must(el, 'tasks-list-members-load-error')
      await refreshAsEditor()
      expect(rows(el)).toHaveLength(3)
      expect(shown(el, 'tasks-list-add-member-form')).toBeTruthy()
      await refreshAsEditor()
      expect(memberReads()).toBe(3)
    })

    it('focus goes to the title when the new roster drops the focused row, and Escape still closes', async () => {
      const el = await openAsReader()
      h_.membersReply.mockRejectedValueOnce(new TypeError('offline'))
      await refreshAsEditor()
      inRow(el, 'u3', 'tasks-list-member-remove').focus()
      rosters.tl_1 = rosters.tl_1.filter((row) => row.userId !== 'u3')
      await refreshAsEditor()
      expect(rows(el)).toHaveLength(2)
      expect(document.activeElement).toBe(must(el, 'tasks-list-members-title'))
      keydown(document.activeElement!, 'Escape')
      await flush()
      expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
    })
  })

  it.each([
    ['removal', () => jsonResponse(200, { id: 'tl_1', members: [{ userId: 'u1', role: 'owner' }, { userId: 'u2', role: 'edit' }] })],
    ['refusal', () => jsonResponse(403, {})],
  ])('a %s from the previous list leaves the next list alone when the dialog is given another list', async (_what, answer) => {
    const old = deferred<Response>()
    const next = deferred<Response>()
    const { el, list, changes } = await mountMembersOnly()
    h_.removeMemberReply.mockReturnValueOnce(old.promise)
    await click(rowOf(el, 'u3'), 'tasks-list-member-remove')
    h_.membersReply.mockReturnValueOnce(next.promise)
    list.value = parseTaskList(lists.tl_2)!
    await flush()
    expect(changes).toEqual([true, false])
    old.resolve(answer())
    await flush()
    expect(rows(el)).toEqual([])
    next.resolve(page(rosters.tl_2, 'offset=0'))
    await flush()
    expect(rows(el)).toEqual([['u1', 'owner'], ['u4', 'read']])
    expect(errorSpots(el)).toEqual({})
    expect(changes).toEqual([true, false])
  })

  it.each([
    ['picked', '陈九'],
    ['typed', 'u9'],
  ] as const)('keeps a %s person for retry when an earlier answer showed them and a later one does not', async (how, label) => {
    const el = await openDialog()
    if (how === 'picked') await stageMembers(el, 'u7', 'u8', 'u9')
    else {
      await stageMembers(el, 'u7', 'u8')
      await click(el, 'tasks-list-add-member-toggle')
      await typeInto(el, 'tasks-list-add-member-input', 'u9')
    }
    h_.addMemberReply
      .mockImplementationOnce(() => {
        rosters.tl_1.push(member('u9', 'read'))
        return addAnswer('u7')
      })
      .mockImplementationOnce(() => {
        rosters.tl_1 = rosters.tl_1.filter((row) => row.userId !== 'u9')
        return addAnswer('u8')
      })
      .mockReturnValueOnce(code422('INVALID_MEMBER'))
    await click(el, 'tasks-list-add-member-submit')
    expect(text(el, 'tasks-list-add-member-result')).toBe(`所选人员中 2 人已在清单中，添加「${label}」失败，0 人未处理`)
    expect(staged(el)).toEqual(how === 'picked' ? ['u9'] : [])
    await click(el, 'tasks-list-add-member-submit')
    expect(addBodies().slice(3)).toEqual([JSON.stringify({ userId: 'u9', role: 'read' })])
    expect(rows(el)).toContainEqual(['u9', 'read'])
  })

  it('a held Escape closes the picker only; pressing it again closes the dialog', async () => {
    const el = await openDialog()
    await stageMembers(el, 'u7')
    await click(el, 'tasks-list-add-member-pick')
    keydown(must(el, 'task-people-picker-search'), 'Escape')
    await flush()
    expect(shown(el, 'task-people-picker')).toBeNull()
    expect(document.activeElement).toBe(must(el, 'tasks-list-add-member-pick'))
    keydown(document.activeElement!, 'Escape', false, { repeat: true })
    await flush()
    expect(staged(el)).toEqual(['u7'])
    keydown(document.activeElement!, 'Escape')
    await flush()
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
  })

  // jsdom does not submit or click on Enter by itself, so this checks that the browser is told not to.
  it('an Enter held past a refused add is stopped; a new press and one the input method uses are not', async () => {
    const answer = deferred<Response>()
    h_.addMemberReply.mockReturnValueOnce(answer.promise)
    const el = await openDialog()
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u99')
    const input = must(el, 'tasks-list-add-member-input')
    input.focus()
    expect(keydown(input, 'Enter').defaultPrevented).toBe(false)
    await submit(el, 'tasks-list-add-member-form')
    answer.resolve(code422('INVALID_MEMBER'))
    await flush()
    expect(disabled(el, 'tasks-list-add-member-submit')).toBe(false)
    expect(keydown(input, 'Enter', false, { repeat: true }).defaultPrevented).toBe(true)
    expect(keydown(input, 'Enter', false, { repeat: true, isComposing: true }).defaultPrevented).toBe(false)
    expect(keydown(input, 'Enter').defaultPrevented).toBe(false)
  })

  it('an Enter held while opening the transfer confirmation does not confirm it', async () => {
    const el = await openDialog()
    await click(rowOf(el, 'u2'), 'tasks-list-member-transfer')
    const confirm = inRow(el, 'u2', 'tasks-list-member-transfer-confirm-yes')
    expect(document.activeElement).toBe(confirm)
    expect(keydown(confirm, 'Enter', false, { repeat: true }).defaultPrevented).toBe(true)
    expect(keydown(confirm, 'Enter').defaultPrevented).toBe(false)
  })

  it('counts a person as added when the roster read after a 404 shows them', async () => {
    const el = await openDialog()
    await stageMembers(el, 'u7', 'u8')
    h_.addMemberReply.mockImplementationOnce(() => {
      rosters.tl_1.push(member('u7', 'read'))
      return NOT_FOUND()
    })
    await click(el, 'tasks-list-add-member-submit')
    expect(text(el, 'tasks-list-add-member-result')).toBe('所选人员中 1 人已在清单中，1 人未处理')
    expect(staged(el)).toEqual(['u8'])
    await click(el, 'tasks-list-add-member-submit')
    expect(addBodies()).toEqual(['u7', 'u8'].map((userId) => JSON.stringify({ userId, role: 'read' })))
  })

  it('keeps an ID that only the roster before a 404 shows when the roster cannot be read again', async () => {
    const el = await openDialog()
    rosters.tl_1 = rosters.tl_1.filter((row) => row.userId !== 'u3')
    h_.addMemberReply.mockReturnValueOnce(NOT_FOUND())
    h_.membersReply.mockRejectedValueOnce(new TypeError('offline'))
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u3')
    await click(el, 'tasks-list-add-member-submit')
    expect(text(el, 'tasks-list-add-member-result')).toBe('所选人员中 0 人已在清单中，添加「u3」失败，0 人未处理')
    expect((must(el, 'tasks-list-add-member-input') as HTMLInputElement).value).toBe('u3')
    expect(staged(el)).toEqual([])
    await click(el, 'tasks-list-add-member-submit')
    expect(addBodies()).toEqual(['u3', 'u3'].map((userId) => JSON.stringify({ userId, role: 'read' })))
  })

  it.each([
    ['refused', () => code422('INACTIVE_ORG_MEMBER'), '添加「u3」失败'],
    ['unknown', () => jsonResponse(500, {}), '「u3」的添加结果未知'],
  ] as const)('does not call a %s ID a member because an older roster shows it', async (_how, reply, copy) => {
    const el = await openDialog()
    rosters.tl_1 = rosters.tl_1.filter((row) => row.userId !== 'u3')
    h_.addMemberReply.mockImplementationOnce(reply)
    h_.membersReply.mockRejectedValue(new TypeError('offline'))
    await click(el, 'tasks-list-add-member-toggle')
    await typeInto(el, 'tasks-list-add-member-input', 'u3')
    await click(el, 'tasks-list-add-member-submit')
    expect(text(el, 'tasks-list-add-member-result')).toBe(`所选人员中 0 人已在清单中，${copy}，0 人未处理`)
    expect((must(el, 'tasks-list-add-member-input') as HTMLInputElement).value).toBe('u3')
  })

  it('losing management closes the picker, cancels a search and clears the failed selection and result', async () => {
    const { el, list } = await mountMembersOnly()
    h_.addMemberReply.mockReturnValueOnce(code422('INVALID_MEMBER'))
    await stageMembers(el, 'u7')
    await click(el, 'tasks-list-add-member-submit')
    must(el, 'tasks-list-add-member-result')
    await click(el, 'tasks-list-add-member-pick')
    await typeInto(el, 'task-people-picker-search', '未发送')
    list.value.myRole = 'read'
    await flush()
    expect(shown(el, 'task-people-picker')).toBeNull()
    expect(document.activeElement).toBe(must(el, 'tasks-list-members-title'))
    expect(shown(el, 'tasks-list-add-member-form')).toBeNull()
    expect(shown(el, 'tasks-list-add-member-result')).toBeNull()
    await vi.advanceTimersByTimeAsync(300)
    expect(h_.searchReply.mock.calls).toEqual([['陈']])
    list.value.myRole = 'edit'
    await flush()
    expect(staged(el)).toEqual([])
    expect(disabled(el, 'tasks-list-add-member-submit')).toBe(true)
    expect(errorSpots(el)).toEqual({})
  })

  it('a roster showing the editor as read-only stops the batch before another send', async () => {
    viewAs('u2', { myRole: 'edit' })
    const el = await openDialog()
    await stageMembers(el, 'u7', 'u8')
    rosters.tl_1[1].role = 'read'
    await click(el, 'tasks-list-add-member-submit')
    expect(addBodies()).toEqual([JSON.stringify({ userId: 'u7', role: 'read' })])
    expect(rows(el)).toContainEqual(['u2', 'read'])
    expect(shown(el, 'tasks-list-add-member-form')).toBeNull()
    expect(shown(el, 'tasks-list-add-member-result')).toBeNull()
    expect(disabled(el, 'tasks-list-members-close')).toBe(false)
  })

  it('stops the 404 recovery before another roster request if the list now says read-only', async () => {
    viewAs('u2', { myRole: 'edit' })
    const el = await openDialog()
    await stageMembers(el, 'u7', 'u8')
    lists.tl_1 = { ...lists.tl_1, myRole: 'read' }
    h_.addMemberReply.mockReturnValueOnce(NOT_FOUND())
    await click(el, 'tasks-list-add-member-submit')
    expect(listReads()).toBe(2)
    expect(memberReads()).toBe(1)
    expect(writes()).toHaveLength(1)
    expect(text(el, 'tasks-list-members-error')).toBe('清单不可用或你已不是成员')
    expect(shown(el, 'tasks-list-add-member-form')).toBeNull()
    expect(shown(el, 'tasks-list-add-member-result')).toBeNull()
  })

  it('changing the list in place clears the picker, pending names, result and banner', async () => {
    const { el, list } = await mountMembersOnly()
    await stageMembers(el, 'u7')
    h_.addMemberReply.mockReturnValueOnce(jsonResponse(403, {}))
    await click(el, 'tasks-list-add-member-submit')
    expect(staged(el)).toEqual(['u7'])
    expect(text(el, 'tasks-list-members-error')).toBe('您没有权限修改此清单')
    must(el, 'tasks-list-add-member-result')
    await click(el, 'tasks-list-add-member-pick')
    list.value = parseTaskList(lists.tl_2)!
    await flush()
    expect(rows(el)).toEqual([['u1', 'owner'], ['u4', 'read']])
    expect(shown(el, 'task-people-picker')).toBeNull()
    expect(staged(el)).toEqual([])
    expect(shown(el, 'tasks-list-add-member-result')).toBeNull()
    expect(errorSpots(el)).toEqual({})
  })

  it('refuses a search due after a silent switch and clears the old draft', async () => {
    const el = await openDialog()
    await stageMembers(el, 'u7')
    await click(el, 'tasks-list-add-member-pick')
    await typeInto(el, 'task-people-picker-search', '未发送')
    signIn(TOKEN_B)
    await vi.advanceTimersByTimeAsync(300)
    await flush()
    expect(h_.searchReply.mock.calls).toEqual([['陈']])
    expect(shown(el, 'task-people-picker')).toBeNull()
    expect(shown(el, 'tasks-list-members-dialog')).toBeNull()
    await click(el, 'tasks-list-detail-members')
    expect(staged(el)).toEqual([])
    expect(writes()).toEqual([])
  })

  it('discards the quiet reread if permission is lost before it lands', async () => {
    const reread = deferred<Response>()
    const { el, list, changes } = await mountMembersOnly()
    await stageMembers(el, 'u7', 'u8')
    h_.membersReply.mockReturnValueOnce(reread.promise)
    h_.addMemberReply.mockReturnValueOnce(jsonResponse(500, {}))
    await click(el, 'tasks-list-add-member-submit')
    expect(memberReads()).toBe(2)
    expect(changes).toEqual([true])
    list.value.myRole = 'read'
    await flush()
    reread.resolve(page([member('u7', 'read', '迟到的姓名')], 'offset=0'))
    await flush()
    expect(rows(el)).toEqual([['u1', 'owner'], ['u2', 'edit'], ['u3', 'read']])
    expect(changes).toEqual([true, false])
    expect(writes()).toHaveLength(1)
    expect(shown(el, 'tasks-list-add-member-result')).toBeNull()
  })
})

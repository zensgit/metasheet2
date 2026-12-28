/**
 * G2-core (design task-g2-core-design-20261011.md §3, §6): `GET /api/tasks?status=open|done|all`.
 *
 * `src/db/pg` is mocked: every statement is recorded with its params. The service cells check that
 * `listTasksPage` applies the same status clause after the view condition, that `all`
 * and an absent status emit the pre-G2 text, and that an unknown status is refused before any
 * statement. The route cells mount `tasksRouter()` with auth and RBAC stubbed and check that the
 * route hands the same status to both reads and answers an unknown one like an unknown view.
 *
 * The `search|` cells cover `GET /api/tasks?q=` the same way: the clause follows the status clause,
 * list and total share it, the page binds number on after it, and an unusable value is refused
 * before any statement.
 *
 * The `due/sort|` cells cover `GET /api/tasks?due=&sort=`: what is accepted and refused and in which
 * order, one condition for list and total, one time for every page, and what `applied` says. The rows
 * themselves are checked against PostgreSQL in the integration files.
 */
import express from 'express'
import request from 'supertest'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { query, transaction } from '../../src/db/pg'
import { buildTaskScopeCondition, TASK_VIEWS } from '../../src/tasks/task-access'
import { decodeTaskQueryCursor, encodeTaskQueryCursor, TASK_DUE_FILTERS, TASK_SORTS, type TaskQueryCursor } from '../../src/tasks/task-list-query'
import { usePinnedServer } from '../utils/pinned-server'

const state = vi.hoisted(() => ({
  calls: [] as { sql: string; params?: unknown[] }[],
  count: '0',
  rows: [] as Record<string, unknown>[],
  clock: { base: '2026-12-11T01:02:03.000004Z', usable: true },
  fail: undefined as unknown,
}))

vi.mock('../../src/db/pg', () => {
  async function record(sql: string, params?: unknown[]) {
    state.calls.push({ sql, params })
    if (sql.includes(' FROM task_lists WHERE ')) return { rows: [{ id: 'list', created_by: 'usr_g2', my_role: 'owner' }] }
    if (sql.startsWith('SELECT count(*)')) return { rows: [{ n: state.count }] }
    if (sql.includes('AS usable')) return { rows: [state.clock] }
    if (sql.includes(' FROM tasks WHERE ')) {
      if (state.fail) throw state.fail
      return { rows: state.rows }
    }
    return { rows: [] }
  }
  return {
    query: vi.fn(record),
    transaction: vi.fn(async (read: (db: { query: typeof record }) => Promise<unknown>) => read({ query: record })),
  }
})

vi.mock('../../src/middleware/auth', () => {
  const authenticate = (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    (req as unknown as { user: unknown }).user = { id: 'usr_g2', sub: 'usr_g2' }
    ;(req as unknown as { authenticatedTenantId: string }).authenticatedTenantId = 'org_g2'
    next()
  }
  return { authenticate, default: authenticate }
})

vi.mock('../../src/rbac/rbac', () => ({
  rbacGuard: () => (_req: express.Request, _res: express.Response, next: express.NextFunction) => next(),
}))

// The record read gate of a dispatch from a record; no cell here sends a `source`.
vi.mock('../../src/routes/univer-meta', () => ({ requireRecordReadable: vi.fn() }))

const { listTasksPage, TASK_STATUS_FILTERS } = await import('../../src/services/task-records')

const ORG = 'org_g2'
const ME = 'usr_g2'
const CLAUSE = {
  open: " AND tasks.status = 'open'",
  done: " AND tasks.status = 'done'",
} as const

beforeEach(() => {
  vi.clearAllMocks()
  state.calls = []
  state.count = '0'
  state.rows = []
  state.clock = { base: '2026-12-11T01:02:03.000004Z', usable: true }
  state.fail = undefined
})

function snapshotReads() {
  expect(query).not.toHaveBeenCalled()
  expect(transaction).toHaveBeenCalledTimes(1)
  expect(state.calls).toHaveLength(3)
  expect(state.calls[0].sql).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
  return state.calls.slice(1)
}

function whereOf(sql: string): string {
  const outerFrom = ' FROM tasks WHERE '
  const at = sql.indexOf(outerFrom)
  expect(at).toBeGreaterThanOrEqual(0)
  const tail = sql.slice(at + outerFrom.length)
  const order = tail.indexOf(' ORDER BY ')
  return order >= 0 ? tail.slice(0, order) : tail
}

describe('G2-core service: list and total share one status condition', () => {
  it('the closed set is exactly open | done | all', () => {
    expect([...TASK_STATUS_FILTERS]).toEqual(['open', 'done', 'all'])
  })

  it.each(TASK_VIEWS.flatMap((view) => (['open', 'done'] as const).map((status) => [view, status] as const)))(
    'g2core|svc|%s|%s: list and count carry the view condition followed by the same status clause',
    async (view, status) => {
      await listTasksPage({ orgId: ORG, actorId: ME, view, status })
      expect(snapshotReads()).toHaveLength(2)
      const base = buildTaskScopeCondition({ view, actorParam: ME, orgParam: ORG })
      const [list, count] = snapshotReads()
      expect(list.sql).toContain('AS subtask_progress, ')
      expect(list.sql).toContain('child.created_by = $1')
      expect(whereOf(list.sql)).toBe(`${base.sql}${CLAUSE[status]}`)
      expect(whereOf(count.sql)).toBe(`${base.sql}${CLAUSE[status]}`)
      // The bind slots stay $1/$2; the page binds follow them on the list only.
      expect(count.params).toEqual([ME, ORG])
      expect(list.params?.slice(0, 2)).toEqual([ME, ORG])
      expect(list.sql).toContain('LIMIT $3 OFFSET $4')
    },
  )

  it.each(TASK_VIEWS)('g2core|svc|%s|all: `all` and an absent status emit the pre-G2 text', async (view) => {
    await listTasksPage({ orgId: ORG, actorId: ME, view })
    await listTasksPage({ orgId: ORG, actorId: ME, view, status: 'all' })
    const base = buildTaskScopeCondition({ view, actorParam: ME, orgParam: ORG })
    const selects = state.calls.filter(({ sql }) => sql.startsWith('SELECT'))
    for (const call of selects) {
      expect(whereOf(call.sql)).toBe(base.sql)
      expect(call.sql).not.toContain('tasks.status')
    }
    expect(selects[0]).toEqual(selects[2])
    expect(selects[1]).toEqual(selects[3])
  })

  it.each(['', 'OPEN', 'Open', 'closed', 'undefined', 'open ', ' done', "open' OR '1'='1", 'all,open'])(
    'g2core|svc|invalid %j: 422 INVALID_STATUS from the page service, before any statement',
    async (status) => {
      await expect(listTasksPage({ orgId: ORG, actorId: ME, view: 'assigned', status })).rejects.toMatchObject({ status: 422, code: 'INVALID_STATUS' })
      expect(state.calls).toHaveLength(0)
    },
  )

  it('g2core|svc|an unknown view is still INVALID_VIEW whatever the status', async () => {
    await expect(listTasksPage({ orgId: ORG, actorId: ME, view: 'nope', status: 'open' })).rejects.toMatchObject({ code: 'INVALID_VIEW' })
    await expect(listTasksPage({ orgId: ORG, actorId: ME, view: 'nope', status: 'bad' })).rejects.toMatchObject({ code: 'INVALID_VIEW' })
    expect(state.calls).toHaveLength(0)
  })

  it('g2core|svc|the pending condition is not touched by the status filter', async () => {
    const { buildTaskPendingCondition } = await import('../../src/tasks/task-access')
    const pending = buildTaskPendingCondition({ actorParam: ME, orgParam: ORG, scope: 'all_open' })
    const base = buildTaskScopeCondition({ view: 'assigned', actorParam: ME, orgParam: ORG })
    expect(pending.sql.startsWith(base.sql)).toBe(true)
    expect(base.sql).not.toContain('tasks.status')
  })
})

const pinned = usePinnedServer()
const previousFlag = process.env.TASKS_ENABLED

beforeAll(async () => {
  process.env.TASKS_ENABLED = 'true'
  const { tasksRouter } = await import('../../src/routes/tasks')
  const router = tasksRouter()
  if (!router) throw new Error('tasks router not mounted')
  const app = express()
  app.use(express.json())
  app.use(router)
  pinned.setApp(app)
})

afterAll(() => {
  if (previousFlag === undefined) delete process.env.TASKS_ENABLED
  else process.env.TASKS_ENABLED = previousFlag
})

describe('G2-core route: GET /api/tasks?status=', () => {
  it.each(['open', 'done'] as const)('g2core|route|%s: list and total read with the same status clause', async (status) => {
    state.count = '7'
    const res = await request(pinned.url()).get('/api/tasks').query({ view: 'created', status })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ items: [], total: 7, nextCursor: null })
    for (const call of snapshotReads()) expect(whereOf(call.sql).endsWith(CLAUSE[status])).toBe(true)
  })

  it('g2core|route|absent and `all` send the same statements', async () => {
    await request(pinned.url()).get('/api/tasks').query({ view: 'any_role' })
    const absent = state.calls
    state.calls = []
    await request(pinned.url()).get('/api/tasks').query({ view: 'any_role', status: 'all' })
    expect(state.calls).toEqual(absent)
    for (const call of absent) expect(call.sql).not.toContain('tasks.status')
  })

  it.each([
    ['unknown value', '/api/tasks?view=assigned&status=closed'],
    ['empty value', '/api/tasks?view=assigned&status='],
    ['upper case', '/api/tasks?view=assigned&status=OPEN'],
    ['repeated', '/api/tasks?view=assigned&status=open&status=done'],
    ['nested', '/api/tasks?view=assigned&status[a]=open'],
  ])('g2core|route|%s status is answered like an unknown view, with no statement', async (_label, path) => {
    const res = await request(pinned.url()).get(path)
    const badView = await request(pinned.url()).get('/api/tasks?view=not-a-view')
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ items: [], degraded: true, reason: 'predicate_error' })
    expect(res.body).toEqual(badView.body)
    expect(res.status).toBe(badView.status)
    expect(state.calls).toHaveLength(0)
  })

  it('g2core|route|a bad page beats a bad status (422 INVALID_LIMIT)', async () => {
    const res = await request(pinned.url()).get('/api/tasks?view=assigned&status=closed&limit=0')
    expect(res.status).toBe(422)
    expect(res.body).toEqual({ error: { code: 'INVALID_LIMIT' } })
    expect(state.calls).toHaveLength(0)
  })

  it('g2core|route|/pending ignores a status parameter', async () => {
    await request(pinned.url()).get('/api/tasks/pending?status=done')
    const withStatus = state.calls
    state.calls = []
    await request(pinned.url()).get('/api/tasks/pending')
    expect(withStatus).toEqual(state.calls)
    expect(withStatus.length).toBeGreaterThan(0)
  })
})

const SEARCH = (n: number) => ` AND tasks.title ILIKE $${n} ESCAPE '\\'`

describe('search service: list and total share one title clause', () => {
  it.each(TASK_VIEWS)('search|svc|%s: the clause follows the view condition and the page binds number on after it', async (view) => {
    await listTasksPage({ orgId: ORG, actorId: ME, view, q: 'alpha', page: { limit: 10, offset: 20 } })
    const base = buildTaskScopeCondition({ view, actorParam: ME, orgParam: ORG })
    const [list, count] = snapshotReads()
    expect(whereOf(list.sql)).toBe(`${base.sql}${SEARCH(3)}`)
    expect(whereOf(count.sql)).toBe(`${base.sql}${SEARCH(3)}`)
    expect(list.sql).toContain('LIMIT $4 OFFSET $5')
    expect(list.params).toEqual([ME, ORG, '%alpha%', 11, 20])
    expect(count.params).toEqual([ME, ORG, '%alpha%'])
    // The scope builder emits the parent predicate once. The child read scopes its own rows.
    expect(whereOf(list.sql).split('org_id')).toHaveLength(base.sql.split('org_id').length)
    expect(list.sql).toContain('child.org_id = $2')
  })

  it.each(['open', 'done'] as const)('search|svc|%s: the clause comes after the status clause', async (status) => {
    await listTasksPage({ orgId: ORG, actorId: ME, view: 'created', status, q: 'alpha' })
    const base = buildTaskScopeCondition({ view: 'created', actorParam: ME, orgParam: ORG })
    for (const call of snapshotReads()) expect(whereOf(call.sql)).toBe(`${base.sql}${CLAUSE[status]}${SEARCH(3)}`)
  })

  it('search|svc|an absent query emits the statements it emitted before search', async () => {
    await listTasksPage({ orgId: ORG, actorId: ME, view: 'any_role', status: 'open' })
    await listTasksPage({ orgId: ORG, actorId: ME, view: 'any_role', status: 'open', q: undefined })
    expect(state.calls.slice(0, 3)).toEqual(state.calls.slice(3))
    expect(state.calls[1].sql).not.toContain('ILIKE')
    expect(state.calls[1].params).toEqual([ME, ORG, 101, 0])
  })

  it.each([
    ['percent', '100%', '%100\\%%'],
    ['underscore', 'a_b', '%a\\_b%'],
    ['backslash', 'a\\b', '%a\\\\b%'],
    ['all three', '\\%_', '%\\\\\\%\\_%'],
    ['edge blanks', '  alpha  ', '%alpha%'],
    ['inner blanks', 'a  b', '%a  b%'],
    ['an edge zero-width mark', '​alpha', '%alpha%'],
    ['decomposed text', 'café', '%café%'],
    ['a quote', "a' OR '1'='1", "%a' OR '1'='1%"],
  ])('search|svc|%s: the value reaches the statement only as an escaped bind', async (_label, q, pattern) => {
    await listTasksPage({ orgId: ORG, actorId: ME, view: 'assigned', q })
    const [list, count] = snapshotReads()
    expect(list.params).toEqual([ME, ORG, pattern, 101, 0])
    expect(count.params).toEqual([ME, ORG, pattern])
    for (const { sql } of [list, count]) expect(sql).not.toContain(q.trim() || q)
  })

  it.each([
    ['100 characters', 'x'.repeat(100)],
    ['100 astral code points', '\u{1F600}'.repeat(100)],
    ['100 characters between blanks', `  ${'x'.repeat(100)}  `],
    ['one character', 'x'],
  ])('search|svc|%s is accepted', async (_label, q) => {
    await listTasksPage({ orgId: ORG, actorId: ME, view: 'assigned', q })
    expect(snapshotReads()).toHaveLength(2)
  })

  it.each([
    ['empty', ''],
    ['blanks', '   '],
    ['tabs and newlines', '\t\n'],
    ['only a zero-width mark', '​'],
    ['101 characters', 'x'.repeat(101)],
    ['101 astral code points', '\u{1F600}'.repeat(101)],
    ['U+0000', 'a\u0000b'],
    ['a lone surrogate', 'a\ud83d'],
  ])('search|svc|%s: 422 INVALID_QUERY from the page service, before any statement', async (_label, q) => {
    await expect(listTasksPage({ orgId: ORG, actorId: ME, view: 'assigned', q })).rejects.toMatchObject({ status: 422, code: 'INVALID_QUERY' })
    expect(state.calls).toHaveLength(0)
  })

  it('search|svc|the pending condition is not touched by search', async () => {
    const { buildTaskPendingCondition } = await import('../../src/tasks/task-access')
    const pending = buildTaskPendingCondition({ actorParam: ME, orgParam: ORG, scope: 'all_open' })
    expect(pending.sql).not.toContain('ILIKE')
  })
})

describe('search route: GET /api/tasks?q=', () => {
  it('search|route|an empty page keeps the filtered total from its snapshot', async () => {
    state.count = '3'
    const res = await request(pinned.url()).get('/api/tasks').query({ view: 'created', status: 'open', q: ' alpha ', limit: '2', offset: '4' })
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ items: [], total: 3, nextCursor: null })
    const reads = snapshotReads()
    const base = buildTaskScopeCondition({ view: 'created', actorParam: ME, orgParam: ORG })
    for (const call of reads) expect(whereOf(call.sql)).toBe(`${base.sql}${CLAUSE.open}${SEARCH(3)}`)
    expect(reads[0].params).toEqual([ME, ORG, '%alpha%', 3, 4])
    expect(reads[1].params).toEqual([ME, ORG, '%alpha%'])
  })

  it('search|route|without q the statements are the ones sent before search', async () => {
    await request(pinned.url()).get('/api/tasks').query({ view: 'assigned', status: 'done' })
    const reads = snapshotReads()
    for (const call of reads) expect(call.sql).not.toContain('ILIKE')
    expect(reads[1].params).toEqual([ME, ORG])
  })

  it.each([
    ['empty', '/api/tasks?view=assigned&q='],
    ['blank', '/api/tasks?view=assigned&q=%20%20'],
    ['too long', `/api/tasks?view=assigned&q=${'x'.repeat(101)}`],
    ['U+0000', '/api/tasks?view=assigned&q=a%00b'],
    ['repeated', '/api/tasks?view=assigned&q=a&q=b'],
    ['bracket array', '/api/tasks?view=assigned&q[]=a'],
    ['nested', '/api/tasks?view=assigned&q[a]=b'],
  ])('search|route|%s q is 422 INVALID_QUERY in the route error shape, with no statement', async (_label, path) => {
    const res = await request(pinned.url()).get(path)
    expect(res.status).toBe(422)
    expect(res.body).toEqual({ error: { code: 'INVALID_QUERY' } })
    expect(state.calls).toHaveLength(0)
  })

  it('search|route|order of refusals: page, then view, then status, then query', async () => {
    const page = await request(pinned.url()).get('/api/tasks?view=nope&status=closed&q=&limit=0')
    expect(page.status).toBe(422)
    expect(page.body).toEqual({ error: { code: 'INVALID_LIMIT' } })
    for (const path of ['/api/tasks?view=nope&q=', '/api/tasks?view=assigned&status=closed&q=']) {
      const res = await request(pinned.url()).get(path)
      expect(res.status, path).toBe(200)
      expect(res.body, path).toEqual({ items: [], degraded: true, reason: 'predicate_error' })
    }
    expect(state.calls).toHaveLength(0)
  })

  it('search|route|/pending and /pending-count ignore a q parameter', async () => {
    for (const path of ['/api/tasks/pending', '/api/tasks/pending-count']) {
      state.calls = []
      await request(pinned.url()).get(`${path}?q=`)
      const withQ = state.calls
      state.calls = []
      await request(pinned.url()).get(path)
      expect(withQ, path).toEqual(state.calls)
      expect(withQ.length, path).toBeGreaterThan(0)
    }
  })
})

describe.each([
  { path: '/api/tasks', params: [ME, ORG] },
  { path: '/api/task-lists/list/items', params: ['list', ORG, ME] },
])('cursor route $path', ({ path, params }) => {
  const updatedAt = '2026-12-11T00:00:00.000001Z'
  const cursor = Buffer.from(JSON.stringify([updatedAt, 'task'])).toString('base64url')

  it.each([
    ['a malformed', '!'],
    ['an overlong', Buffer.from(JSON.stringify([updatedAt, 'x'.repeat(351)])).toString('base64url')],
  ])('refuses %s cursor with INVALID_CURSOR', async (_label, value) => {
    const response = await request(pinned.url()).get(path).query({ cursor: value })
    expect(response.status).toBe(422)
    expect(response.body).toEqual({ error: { code: 'INVALID_CURSOR' } })
    expect(state.calls.some(({ sql }) => sql.includes(' FROM tasks WHERE '))).toBe(false)
  })

  it('passes a valid cursor to the list keyset condition', async () => {
    const response = await request(pinned.url()).get(path).query({ cursor, limit: '2' })
    expect(response.status).toBe(200)
    expect(response.body).toEqual({ items: [], total: 0, nextCursor: null })
    const list = state.calls.find(({ sql }) => sql.startsWith('SELECT ') && sql.includes(' AS cursor_updated_at FROM tasks WHERE '))!
    const n = params.length + 1
    expect(list.sql).toContain(`AND (tasks.updated_at, tasks.id) < ($${n}::timestamptz, $${n + 1}::text) ORDER BY tasks.updated_at DESC, tasks.id DESC LIMIT $${n + 2}`)
    expect(list.sql).not.toContain(' OFFSET ')
    expect(list.params).toEqual([...params, updatedAt, 'task', 3])
    const count = state.calls.find(({ sql }) => sql.startsWith('SELECT count(*)'))!
    expect(count.sql).not.toContain('(tasks.updated_at, tasks.id) <')
    expect(count.params).toEqual(path === '/api/tasks' ? params : params.slice(0, 2))
  })
})

describe('due/sort route: GET /api/tasks?due=&sort=', () => {
  const BASE = '2026-12-11T01:02:03.000004Z'
  const KEY = '2026-12-10T00:00:00.000001Z'
  const RELATIVE = ['overdue', 'today', 'tomorrow', 'week', 'done_week'] as const
  const cursorOf = (over: Partial<TaskQueryCursor>) => encodeTaskQueryCursor({
    sort: null, due: 'any', key: KEY, id: 'task', base: null, viewerTz: null, ...over,
  })
  const get = (query: string, zone?: string) => {
    const call = request(pinned.url()).get(`/api/tasks?${query}`)
    return zone === undefined ? call : call.set('x-viewer-time-zone', zone)
  }

  it.each([
    ...TASK_DUE_FILTERS.map((due) => [`due=${due}`, { sort: null, due }] as const),
    ...TASK_SORTS.map((sort) => [`sort=${sort}`, { sort, due: 'any' }] as const),
    ['due=week&sort=due_asc', { sort: 'due_asc', due: 'week' }] as const,
  ])('due/sort|%s is applied and named in the answer', async (query, applied) => {
    state.count = '7'
    const res = await get(query)
    expect(res.status).toBe(200)
    expect(res.body).toEqual({ items: [], total: 7, nextCursor: null, applied })
    const list = state.calls.find(({ sql }) => sql.includes(' AS cursor_key FROM tasks WHERE '))!
    const order = { created_desc: 'tasks.created_at DESC, tasks.id DESC', due_asc: 'tasks.due_at ASC NULLS LAST, tasks.id ASC' }
    expect(list.sql).toContain(` ORDER BY ${order[applied.sort as keyof typeof order] ?? 'tasks.updated_at DESC, tasks.id DESC'} LIMIT `)
  })

  it('due/sort|both absent: the same statements and body as before, whatever else the request carries', async () => {
    const plain = await get('view=created&status=open&q=alpha&limit=2')
    const before = state.calls
    state.calls = []
    const noisy = await get('view=created&status=open&q=alpha&limit=2&searchIn=text&Due=today&order=due_asc&unknown=1', 'Asia/Shanghai')
    expect(state.calls).toEqual(before)
    expect(before).toHaveLength(3)
    expect(noisy.body).toEqual(plain.body)
    expect(plain.body).toEqual({ items: [], total: 0, nextCursor: null })
  })

  it.each(RELATIVE)('due/sort|%s: list and total share one condition and one time, read once in the same snapshot', async (due) => {
    await get(`view=created&status=all&q=alpha&due=${due}&sort=due_asc&limit=2`, 'asia/shanghai')
    expect(query).not.toHaveBeenCalled()
    expect(transaction).toHaveBeenCalledTimes(1)
    expect(state.calls).toHaveLength(4)
    const [isolation, clock, list, count] = state.calls
    expect(isolation.sql).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    expect(clock.params).toEqual([null, 'Asia/Shanghai'])
    const scope = buildTaskScopeCondition({ view: 'created', actorParam: ME, orgParam: ORG })
    expect(whereOf(count.sql).startsWith(`${scope.sql}${SEARCH(3)} AND (`)).toBe(true)
    expect(whereOf(list.sql)).toBe(whereOf(count.sql))
    expect(count.params).toEqual([ME, ORG, '%alpha%', BASE, 'Asia/Shanghai'])
    expect(list.params).toEqual([ME, ORG, '%alpha%', BASE, 'Asia/Shanghai', 3, 0])
    expect(list.sql).toContain('LIMIT $6 OFFSET $7')
  })

  it('due/sort|any and none need no clock and ignore the zone header', async () => {
    for (const due of ['any', 'none']) {
      state.calls = []
      await get(`due=${due}`, 'Asia/Shanghai')
      expect(state.calls, due).toHaveLength(3)
      expect(state.calls[2].params, due).toEqual([ME, ORG])
    }
  })

  it('due/sort|the next page is read after the last row, with the time and zone of the first', async () => {
    state.rows = [{ id: 'a', cursor_key: KEY }, { id: 'b', cursor_key: null }]
    const first = await get('due=today&sort=due_asc&limit=1', 'Asia/Shanghai')
    expect(first.body.items).toEqual([{ id: 'a' }])
    const cursor = first.body.nextCursor as string
    expect(decodeTaskQueryCursor(cursor)).toEqual({ sort: 'due_asc', due: 'today', key: KEY, id: 'a', base: BASE, viewerTz: 'Asia/Shanghai' })
    state.calls = []
    state.rows = []
    const second = await get(`due=today&sort=due_asc&limit=1&cursor=${cursor}`, 'Asia/Shanghai')
    expect(second.status).toBe(200)
    const [, clock, list, count] = state.calls
    expect(clock.params).toEqual([BASE, 'Asia/Shanghai'])
    expect(list.params).toEqual([ME, ORG, BASE, 'Asia/Shanghai', KEY, 'a', 2])
    expect(list.sql).not.toContain('OFFSET')
    expect(count.params).toEqual([ME, ORG, BASE, 'Asia/Shanghai'])
    expect(count.sql).not.toContain('(tasks.due_at, tasks.id) >')
  })

  it('due/sort|a cursor time the database does not accept is INVALID_CURSOR, before any task is read', async () => {
    state.clock = { base: BASE, usable: false }
    const res = await get(`due=today&cursor=${cursorOf({ due: 'today', base: BASE })}`)
    expect(res.status).toBe(422)
    expect(res.body).toEqual({ error: { code: 'INVALID_CURSOR' } })
    expect(state.calls).toHaveLength(2)
  })

  it.each([
    ['another order', 'sort=created_desc', { sort: 'updated_desc' }],
    ['the default order named', 'sort=updated_desc', { sort: null }],
    ['the default order left out', 'due=any', { sort: 'updated_desc' }],
    ['another filter', 'due=today', { due: 'week', base: BASE }],
    ['a filter dropped', 'sort=due_asc', { sort: 'due_asc', due: 'none' }],
    ['a zone the header no longer has', 'due=today', { due: 'today', base: BASE, viewerTz: 'Asia/Shanghai' }],
  ] as const)('due/sort|a cursor from a query with %s is INVALID_CURSOR, with no statement', async (_label, query, over) => {
    const res = await get(`${query}&cursor=${cursorOf(over)}`)
    expect(res.status).toBe(422)
    expect(res.body).toEqual({ error: { code: 'INVALID_CURSOR' } })
    expect(state.calls).toHaveLength(0)
  })

  it('due/sort|a cursor from another zone is INVALID_CURSOR; two spellings of one zone are the same', async () => {
    const cursor = cursorOf({ due: 'today', base: BASE, viewerTz: 'Asia/Shanghai' })
    expect((await get(`due=today&cursor=${cursor}`, 'Asia/Tokyo')).body).toEqual({ error: { code: 'INVALID_CURSOR' } })
    expect((await get(`due=today&cursor=${cursor}`, 'asia/shanghai')).status).toBe(200)
  })

  it('due/sort|neither kind of request takes the cursor of the other', async () => {
    const plain = Buffer.from(JSON.stringify([KEY, 'task'])).toString('base64url')
    for (const query of [`due=any&cursor=${plain}`, `sort=updated_desc&cursor=${plain}`, `cursor=${cursorOf({})}`]) {
      const res = await get(query)
      expect(res.status, query).toBe(422)
      expect(res.body, query).toEqual({ error: { code: 'INVALID_CURSOR' } })
    }
    expect(state.calls).toHaveLength(0)
  })

  it.each([
    ['due=', 'INVALID_DUE'],
    ['due=TODAY', 'INVALID_DUE'],
    ['due=next_7d', 'INVALID_DUE'],
    ['due=today%20', 'INVALID_DUE'],
    ['due=today&due=week', 'INVALID_DUE'],
    ['due=today&due=today', 'INVALID_DUE'],
    ['due[]=today', 'INVALID_DUE'],
    ['due[a]=today', 'INVALID_DUE'],
    ['due=constructor', 'INVALID_DUE'],
    ['sort=', 'INVALID_SORT'],
    ['sort=DUE_ASC', 'INVALID_SORT'],
    ['sort=due_desc', 'INVALID_SORT'],
    ['sort=due_at', 'INVALID_SORT'],
    ['sort=due_asc&sort=due_asc', 'INVALID_SORT'],
    ['sort[]=due_asc', 'INVALID_SORT'],
    ['sort[a]=due_asc', 'INVALID_SORT'],
    // Page, then query, then sort, then due, then a cursor from another query.
    ['limit=0&q=&sort=x&due=x', 'INVALID_LIMIT'],
    ['offset=-1&q=&sort=x&due=x', 'INVALID_OFFSET'],
    ['cursor=bad&q=&sort=x&due=x', 'INVALID_CURSOR'],
    [`cursor=${Buffer.from(JSON.stringify([2, null, 'any', [KEY, 'task'], null, null])).toString('base64url')}&offset=0&due=any`, 'INVALID_CURSOR'],
    ['q=&sort=x&due=x', 'INVALID_QUERY'],
    ['q=a&q=b&due=any', 'INVALID_QUERY'],
    ['sort=x&due=x', 'INVALID_SORT'],
    [`due=x&cursor=${Buffer.from(JSON.stringify([2, 'due_asc', 'any', [KEY, 'task'], null, null])).toString('base64url')}`, 'INVALID_DUE'],
  ])('due/sort|%s is 422 %s, with no statement', async (query, code) => {
    const res = await get(query)
    expect(res.status).toBe(422)
    expect(res.body).toEqual({ error: { code } })
    expect(state.calls).toHaveLength(0)
  })

  it.each(['view=nope&q=&due=x', 'view=&due=any', 'view=assigned&view=created&due=any', 'view[a]=assigned&sort=due_asc', 'status=closed&q=&due=x', 'status=open&status=done&due=any'])(
    'due/sort|%s degrades to predicate_error, with no statement',
    async (query) => {
      const res = await get(query)
      expect(res.status).toBe(200)
      expect(res.body).toEqual({ items: [], degraded: true, reason: 'predicate_error' })
      expect(state.calls).toHaveLength(0)
    },
  )

  it('due/sort|a repeated view without due or sort is still read as assigned', async () => {
    const res = await get('view=assigned&view=created')
    expect(res.body).toEqual({ items: [], total: 0, nextCursor: null })
  })

  it('due/sort|an unexpected TypeError is a server error, not an empty list', async () => {
    state.fail = new TypeError('unexpected')
    const res = await get('due=any')
    expect(res.status).toBe(500)
    expect(res.body).toEqual({ error: { code: 'INTERNAL' } })
  })
})

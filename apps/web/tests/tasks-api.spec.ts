import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const h = vi.hoisted(() => ({
  apiFetch: vi.fn(),
}))

// Same authenticated transport every other view uses (see tasks-context.spec.ts's identical note).
// Only the transport is replaced so every response shape can be driven without a real network call.
vi.mock('../src/utils/api', () => ({
  apiFetch: h.apiFetch,
}))

import {
  addTaskListMember,
  completeTask,
  createTask,
  fetchPendingCount,
  getTask,
  listTaskListEvents,
  listTaskListMembers,
  listTasks,
  listTaskListItems,
  reopenTask,
  replaceAssignee,
} from '../src/tasks/tasksApi'
import { listTaskActivity } from '../src/tasks/taskActivityApi'
import { createTaskAttempt } from '../src/tasks/taskCreateAttempt'

function jsonResponse(status: number, body: unknown): Response {
  return {
    status,
    json: async () => body,
  } as unknown as Response
}

function lastCall(): [string, Record<string, unknown> | undefined] {
  const call = h.apiFetch.mock.calls[h.apiFetch.mock.calls.length - 1]
  return [call[0], call[1]]
}

beforeEach(() => {
  h.apiFetch.mockReset()
})

describe('listTaskActivity', () => {
  it('binds the request to the current account before a delayed denial can expire a new login', async () => {
    const previous = localStorage.getItem('auth_token')
    try {
      localStorage.setItem('auth_token', 'first-reader')
      h.apiFetch.mockResolvedValue(jsonResponse(401, null))
      await listTaskActivity('tsk_1', { limit: 20 })
      const guard = lastCall()[1]?.assertSession as () => void
      expect(guard).not.toThrow()
      localStorage.setItem('auth_token', 'second-reader')
      expect(guard).toThrow('TODO_SESSION_CHANGED')
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  const event = { eventType: 'created', occurredAt: '2026-12-18T00:00:00.123456Z', actorName: '备料员' }

  it('requests a cursor page and keeps only the safe event projection', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, {
      items: [{ ...event, id: 'tev_1', actorId: 'usr_1', payload: { secret: true } }], nextCursor: null,
    }))
    await expect(listTaskActivity('tsk 1', { limit: 20, cursor: 'cursor / 1' })).resolves.toEqual({
      kind: 'ok', items: [event], nextCursor: null,
    })
    expect(lastCall()[0]).toBe('/api/tasks/tsk%201/events?limit=20&cursor=cursor%20%2F%201')
  })

  it.each([401, 403, 404])('classifies %i as denial', async (status) => {
    h.apiFetch.mockResolvedValue(jsonResponse(status, null))
    await expect(listTaskActivity('tsk_1', { limit: 20 })).resolves.toEqual({ kind: 'denied' })
  })

  it.each([
    { items: [{ ...event, eventType: 'unsafe_custom_event' }], nextCursor: null },
    { items: [event] },
    { items: event, nextCursor: null },
    { items: [], nextCursor: '' },
  ])('rejects a malformed success body %#', async (body) => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, body))
    await expect(listTaskActivity('tsk_1', { limit: 20 })).resolves.toEqual({ kind: 'error', status: 200 })
  })

  it('classifies transport and server failures as retryable errors', async () => {
    h.apiFetch.mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(listTaskActivity('tsk_1', { limit: 20 })).resolves.toEqual({ kind: 'error', status: 0 })
    h.apiFetch.mockResolvedValueOnce(jsonResponse(500, null))
    await expect(listTaskActivity('tsk_1', { limit: 20 })).resolves.toEqual({ kind: 'error', status: 500 })
  })
})

describe('listTasks', () => {
  it('binds the request to the current account before a delayed denial can expire a new login', async () => {
    const previous = localStorage.getItem('auth_token')
    try {
      localStorage.setItem('auth_token', 'first-reader')
      h.apiFetch.mockResolvedValue(jsonResponse(401, null))
      await listTasks('created', { cursor: 'next' }, undefined, 'query')
      const guard = lastCall()[1]?.assertSession as () => void
      expect(guard).not.toThrow()
      localStorage.setItem('auth_token', 'second-reader')
      expect(guard).toThrow('TODO_SESSION_CHANGED')
    } finally {
      if (previous === null) localStorage.removeItem('auth_token')
      else localStorage.setItem('auth_token', previous)
    }
  })

  it('requests the given view and resolves ok with items', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { items: [{ id: 't1', title: 'x', status: 'open', completion_mode: 'all', created_by: 'u1', due_at: null }] }))
    const result = await listTasks('assigned')
    expect(lastCall()[0]).toBe('/api/tasks?view=assigned')
    expect(result).toEqual({
      kind: 'ok',
      items: [{ id: 't1', title: 'x', status: 'open', completion_mode: 'all', created_by: 'u1', due_at: null }],
    })
  })

  it('done_week sends the viewer zone and keeps status, search, order and cursor', async () => {
    const query = { due: 'done_week', sort: 'due_asc' } as const
    const zone = vi.spyOn(Intl.DateTimeFormat.prototype, 'resolvedOptions')
      .mockReturnValue({ timeZone: 'Asia/Taipei' } as Intl.ResolvedDateTimeFormatOptions)
    try {
      h.apiFetch.mockResolvedValue(jsonResponse(200, { items: [], total: 0, nextCursor: null, applied: query }))
      await expect(listTasks('created', { cursor: 'a/b' }, 'all', 'part', query))
        .resolves.toEqual({ kind: 'ok', items: [], total: 0, nextCursor: null })
      expect(lastCall()).toEqual([
        '/api/tasks?view=created&status=all&q=part&due=done_week&sort=due_asc&limit=100&cursor=a%2Fb',
        { headers: { 'x-viewer-time-zone': 'Asia/Taipei' }, assertSession: expect.any(Function) },
      ])
    } finally {
      zone.mockRestore()
    }
  })

  it('done_week is unsupported when refused, ignored or replaced with week', async () => {
    const query = { due: 'done_week', sort: null } as const
    for (const reply of [
      jsonResponse(422, { error: { code: 'INVALID_DUE' } }),
      jsonResponse(200, { items: [] }),
      jsonResponse(200, { items: [], total: 0, nextCursor: null, applied: { due: 'week', sort: null } }),
    ]) {
      h.apiFetch.mockResolvedValueOnce(reply)
      await expect(listTasks('assigned', undefined, 'done', '', query)).resolves.toEqual({ kind: 'unsupported' })
    }
  })

  it('completed_at keeps old rows and valid instants alongside malformed fields', async () => {
    const old = { id: 'old', title: 'Task', status: 'done', completion_mode: 'all', created_by: 'u1', due_at: null }
    const valid = { ...old, id: 'new', completed_at: '2026-12-25T01:23:45.000Z' }
    const missing = { ...old, id: 'missing', completed_at: null }
    const bad = { ...old, id: 'bad' }
    const items = [old, valid, missing, { ...bad, completed_at: [valid.completed_at] }]
    h.apiFetch.mockResolvedValue(jsonResponse(200, { items, total: 5, nextCursor: 'next' }))
    await expect(listTasks('assigned')).resolves.toStrictEqual({
      kind: 'ok', items: [old, valid, missing, bad], total: 5, nextCursor: 'next',
    })
    h.apiFetch.mockResolvedValueOnce(jsonResponse(200, { items: [{ ...bad, completed_at: 'invalid' }, valid] }))
    await expect(listTasks('assigned')).resolves.toMatchObject({ kind: 'ok', items: [bad, valid] })
  })

  it('createTask passes on a missed reminder only when the server says true', async () => {
    for (const reminderMissed of [true, 'true', undefined]) {
      h.apiFetch.mockResolvedValueOnce(jsonResponse(200, { id: 't1', version: 1, reminderMissed }))
      expect(await createTask({ title: 'A' })).toEqual({ kind: 'ok', id: 't1', version: 1, ...(reminderMissed === true ? { reminderMissed } : {}) })
    }
  })

  it('viewerCompleted | keeps a mixed page and treats non-booleans as false', async () => {
    const old = { id: 'old', title: 'Task', status: 'open', completion_mode: 'all', created_by: 'u1', due_at: null }
    const rows = [true, false, 'true', 1, null, {}, []].map((viewerCompleted, index) => ({
      ...old, id: String(index), viewerCompleted,
    }))
    h.apiFetch.mockResolvedValue(jsonResponse(200, { items: [old, ...rows], total: 12, nextCursor: 'next' }))
    await expect(listTasks('assigned')).resolves.toEqual({
      kind: 'ok', total: 12, nextCursor: 'next',
      items: [old, ...rows.map((row, index) => ({ ...row, viewerCompleted: index === 0 }))],
    })
  })

  it('assignee_progress | preserves counts in both modes alongside older rows and subtask counts', async () => {
    const old = { id: 'old', title: 'Task', status: 'open', completion_mode: 'all', created_by: 'u1', due_at: null }
    const items = [
      old,
      { ...old, id: 'all', assignee_progress: { done: 2, total: 3 }, subtask_progress: { done: 1, total: 4 } },
      { ...old, id: 'any', completion_mode: 'any', assignee_progress: { done: 0, total: 2 } },
      { ...old, id: 'none', assignee_progress: { done: 0, total: 0 } },
    ]
    h.apiFetch.mockResolvedValue(jsonResponse(200, { items, total: 7, nextCursor: 'next' }))
    await expect(listTasks('created')).resolves.toStrictEqual({ kind: 'ok', items, total: 7, nextCursor: 'next' })
  })

  it('assignee_progress | drops only malformed counts and keeps the page', async () => {
    const row = { id: 'valid', title: 'Task', status: 'open', completion_mode: 'any', created_by: 'u1', due_at: null }
    const valid = { ...row, assignee_progress: { done: 0, total: 2 } }
    const invalid = [
      null, [], '0/2', { total: 3 }, { done: 1 }, { done: -1, total: 2 }, { done: 3, total: 2 },
      { done: 1.5, total: 2 }, { done: 1, total: 2.5 }, { done: '1', total: 2 }, { done: 1, total: '2' },
      { done: 0, total: Number.MAX_SAFE_INTEGER + 1 }, { done: 0, total: 2, userId: 'u1' },
    ]
    const rows = invalid.map((assignee_progress, index) => ({ ...row, id: String(index), assignee_progress }))
    h.apiFetch.mockResolvedValue(jsonResponse(200, { items: [valid, ...rows], total: rows.length + 1, nextCursor: null }))
    await expect(listTasks('assigned')).resolves.toStrictEqual({
      kind: 'ok', total: rows.length + 1, nextCursor: null,
      items: [valid, ...rows.map(({ id }) => ({ ...row, id }))],
    })
  })

  it('resolves ok with an empty items array on a genuinely empty 200 (empty is not an error)', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { items: [] }))
    await expect(listTasks('following')).resolves.toEqual({ kind: 'ok', items: [] })
  })

  it('resolves org_missing for a degraded 200 with reason org_missing', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { items: [], degraded: true, reason: 'org_missing' }))
    await expect(listTasks('created')).resolves.toEqual({ kind: 'org_missing' })
  })

  it('resolves predicate_error (NOT org_missing) for a degraded 200 with reason predicate_error', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { items: [], degraded: true, reason: 'predicate_error' }))
    await expect(listTasks('delegated')).resolves.toEqual({ kind: 'predicate_error' })
  })

  it('resolves error for a degraded 200 with an unrecognized reason', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { items: [], degraded: true, reason: 'something_else' }))
    await expect(listTasks('any_role')).resolves.toEqual({ kind: 'error', status: 200 })
  })

  it('resolves forbidden for a 403', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(403, null))
    await expect(listTasks('assigned')).resolves.toEqual({ kind: 'forbidden' })
  })

  it('resolves not_found for a 404', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(404, null))
    await expect(listTasks('assigned')).resolves.toEqual({ kind: 'not_found' })
  })

  it('resolves error for a 500', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(500, null))
    await expect(listTasks('assigned')).resolves.toEqual({ kind: 'error', status: 500 })
  })

  it('resolves error for a malformed 200 (items is not an array)', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { items: 'nope' }))
    await expect(listTasks('assigned')).resolves.toEqual({ kind: 'error', status: 200 })
  })

  it('resolves error when apiFetch rejects (network failure)', async () => {
    h.apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(listTasks('assigned')).resolves.toEqual({ kind: 'error', status: 0 })
  })
})

describe('visible subtask counts on list reads', () => {
  const row = { id: 'p', title: 'Parent', status: 'open', completion_mode: 'all', created_by: 'u1', due_at: null }

  it.each([null, { done: -1, total: 2 }, { done: 2, total: 1 }, { done: 1, total: 1.5 }, { total: 1 }])(
    'rejects invalid progress on either list endpoint (%j)', async (subtask_progress) => {
      h.apiFetch.mockResolvedValue(jsonResponse(200, { items: [{ ...row, subtask_progress }], total: 1 }))
      await expect(listTasks('assigned')).resolves.toEqual({ kind: 'error', status: 200 })
      await expect(listTaskListItems('list')).resolves.toEqual({ kind: 'error', status: 200 })
    },
  )

  it('keeps old rows that omit progress as well as counted rows', async () => {
    const items = [row, { ...row, id: 'new', subtask_progress: { done: 0, total: 3 } }]
    h.apiFetch.mockResolvedValue(jsonResponse(200, { items, total: 2 }))
    await expect(listTasks('assigned')).resolves.toEqual({ kind: 'ok', items, total: 2 })
    await expect(listTaskListItems('list')).resolves.toEqual({ kind: 'ok', items, total: 2 })
  })
})

describe('getTask', () => {
  // This fixture is the M2 wire shape (what today's backend sends). The parser fills the M3 tree
  // fields with root-task defaults when all three are absent — asserted via `withTreeDefaults`.
  // Coverage for M3-shaped bodies lives in tasks-api-m3.spec.ts.
  function withTreeDefaults(body: Record<string, unknown>): Record<string, unknown> {
    return { ...body, parentId: null, depth: 0, children: [] }
  }

  function fullTaskBody(over: Record<string, unknown> = {}): Record<string, unknown> {
    return {
      id: 't1',
      title: 'x',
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
      ...over,
    }
  }

  it('guards both requests for a personal completion and sends the locked precondition', async () => {
    const assertSession = vi.fn()
    const pending = { version: 4, completionMode: 'all' } as const
    h.apiFetch.mockResolvedValueOnce(jsonResponse(200, fullTaskBody({ version: 4 })))
      .mockResolvedValueOnce(jsonResponse(409, { error: { code: 'PENDING_CHANGED' } }))
    await getTask('t1', assertSession)
    await expect(completeTask('t1', { pending, assertSession })).resolves.toEqual({ kind: 'error', status: 409 })
    expect(h.apiFetch.mock.calls).toEqual([
      ['/api/tasks/t1', { assertSession }],
      ['/api/tasks/t1/complete', { method: 'POST', assertSession, body: JSON.stringify({ pending }) }],
    ])
  })

  it('keeps the original detail, complete and reopen requests byte-for-byte without options', async () => {
    h.apiFetch.mockResolvedValueOnce(jsonResponse(200, fullTaskBody()))
      .mockResolvedValue(jsonResponse(200, { done: true }))
    await getTask('t 1')
    expect(lastCall()).toStrictEqual(['/api/tasks/t%201', undefined])
    await completeTask('t 1')
    expect(lastCall()).toStrictEqual(['/api/tasks/t%201/complete', { method: 'POST' }])
    await reopenTask('t 1', 'self')
    expect(lastCall()).toStrictEqual(['/api/tasks/t%201/reopen', { method: 'POST', body: '{"scope":"self"}' }])
    await reopenTask('t 1', 'all')
    expect(lastCall()).toStrictEqual(['/api/tasks/t%201/reopen', { method: 'POST', body: '{"scope":"all"}' }])
  })

  it('forwards the guard without adding a completion body or retrying a reopen conflict', async () => {
    const assertSession = vi.fn()
    h.apiFetch.mockResolvedValueOnce(jsonResponse(200, { done: false }))
      .mockResolvedValueOnce(jsonResponse(409, null))
    await expect(completeTask('t1', { assertSession })).resolves.toEqual({ kind: 'ok', done: false })
    await expect(reopenTask('t1', 'self', assertSession)).resolves.toEqual({ kind: 'error', status: 409 })
    expect(h.apiFetch.mock.calls).toStrictEqual([
      ['/api/tasks/t1/complete', { method: 'POST', assertSession }],
      ['/api/tasks/t1/reopen', { method: 'POST', body: '{"scope":"self"}', assertSession }],
    ])
  })

  it('requests GET /api/tasks/:id (URI-encoded) and resolves ok with the full camelCase task', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, fullTaskBody({ id: 't 1' })))
    const result = await getTask('t 1')
    expect(lastCall()[0]).toBe('/api/tasks/t%201')
    expect(result).toEqual({ kind: 'ok', task: withTreeDefaults(fullTaskBody({ id: 't 1' })) })
  })

  it('resolves ok with a populated assignees array, each carrying userId and completedAt', async () => {
    const body = fullTaskBody({
      assignees: [
        { userId: 'u1', completedAt: '2026-09-20T10:00:00Z' },
        { userId: 'u2', completedAt: null },
      ],
    })
    h.apiFetch.mockResolvedValue(jsonResponse(200, body))
    await expect(getTask('t1')).resolves.toEqual({ kind: 'ok', task: withTreeDefaults(body) })
  })

  it('resolves forbidden for a 403', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(403, null))
    await expect(getTask('t1')).resolves.toEqual({ kind: 'forbidden' })
  })

  // Per the backend contract, a missing task, an invisible one and one in another org are ALL a
  // plain 404 — deliberately never distinguished — so this is the ONLY not-found trigger.
  it('resolves not_found for a 404', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(404, null))
    await expect(getTask('missing')).resolves.toEqual({ kind: 'not_found' })
  })

  it('resolves error for a 500', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(500, null))
    await expect(getTask('t1')).resolves.toEqual({ kind: 'error', status: 500 })
  })

  // A single-task READ has no org-guidance trigger — unlike listTasks/createTask/completeTask/
  // reopenTask, this endpoint has no 'org_missing' kind at all (see GetTaskResult's docblock).
  it('has no org_missing kind: even a 422 with error.code ORG_MISSING resolves as a plain error', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(422, { error: { code: 'ORG_MISSING' } }))
    const result = await getTask('t1')
    expect(result).toEqual({ kind: 'error', status: 422 })
    expect(result.kind).not.toBe('org_missing')
  })

  it.each([
    ['missing id', (b: Record<string, unknown>) => { delete b.id }],
    ['missing title', (b: Record<string, unknown>) => { delete b.title }],
    ['bad status literal', (b: Record<string, unknown>) => { b.status = 'closed' }],
    ['bad completionMode literal', (b: Record<string, unknown>) => { b.completionMode = 'some' }],
    ['missing createdBy', (b: Record<string, unknown>) => { delete b.createdBy }],
    ['dueAt wrong type', (b: Record<string, unknown>) => { b.dueAt = 123 }],
    ['dueDate wrong type', (b: Record<string, unknown>) => { b.dueDate = 123 }],
    ['dueTime wrong type', (b: Record<string, unknown>) => { b.dueTime = 123 }],
    ['timeZone wrong type', (b: Record<string, unknown>) => { b.timeZone = 123 }],
    ['assignees not an array', (b: Record<string, unknown>) => { b.assignees = {} }],
    ['assignee missing userId', (b: Record<string, unknown>) => { b.assignees = [{ completedAt: null }] }],
    ['assignee completedAt wrong type', (b: Record<string, unknown>) => { b.assignees = [{ userId: 'u1', completedAt: 1 }] }],
    ['canComplete wrong type', (b: Record<string, unknown>) => { b.canComplete = 'yes' }],
    ['canReopen wrong type', (b: Record<string, unknown>) => { b.canReopen = 'no' }],
  ])('resolves error for a malformed 200 body: %s', async (_label, corrupt) => {
    const body = fullTaskBody()
    corrupt(body)
    h.apiFetch.mockResolvedValue(jsonResponse(200, body))
    await expect(getTask('t1')).resolves.toEqual({ kind: 'error', status: 200 })
  })

  it('resolves error when apiFetch rejects (network failure)', async () => {
    h.apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(getTask('t1')).resolves.toEqual({ kind: 'error', status: 0 })
  })
})

describe('createTask', () => {
  it('sends title only when assignees/completionMode are omitted — no assignees key at all', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { id: 't1', title: 'x', status: 'open', completion_mode: 'all', created_by: 'u1', due_at: null }))
    await createTask({ title: 'x' })
    const [path, options] = lastCall()
    expect(path).toBe('/api/tasks')
    expect(options?.method).toBe('POST')
    const body = JSON.parse(options?.body as string)
    expect(body).toEqual({ title: 'x' })
    expect('assignees' in body).toBe(false)
  })

  it('sends an explicit empty assignees array as-is (zero assignees, NOT the same as omitting it)', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, {}))
    await createTask({ title: 'x', assignees: [] })
    const body = JSON.parse(lastCall()[1]?.body as string)
    expect(body).toEqual({ title: 'x', assignees: [] })
  })

  it('sends explicit assignees and camelCase completionMode', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, {}))
    await createTask({ title: 'x', assignees: ['u1', 'u2'], completionMode: 'any' })
    const body = JSON.parse(lastCall()[1]?.body as string)
    expect(body).toEqual({ title: 'x', assignees: ['u1', 'u2'], completionMode: 'any' })
  })

  it('C3 sends createKey only when supplied and classifies its documented errors', async () => {
    h.apiFetch.mockResolvedValueOnce(jsonResponse(200, { id: 't1', version: 1 }))
    await expect(createTask({ title: 'x', createKey: 'ordinary-key' })).resolves.toEqual({ kind: 'ok', id: 't1', version: 1 })
    expect(JSON.parse(lastCall()[1]?.body as string)).toEqual({ title: 'x', createKey: 'ordinary-key' })

    h.apiFetch.mockResolvedValueOnce(jsonResponse(422, { error: { code: 'INVALID_CREATE_KEY' } }))
    await expect(createTask({ title: 'x', createKey: 'ordinary-key' })).resolves.toEqual({ kind: 'validation', code: 'INVALID_CREATE_KEY' })
    h.apiFetch.mockResolvedValueOnce(jsonResponse(409, { error: { code: 'CREATE_KEY_CONFLICT' } }))
    await expect(createTask({ title: 'x', createKey: 'ordinary-key' })).resolves.toEqual({ kind: 'error', status: 409 })
  })

  it('sends listId with createKey and reads listed on both create and replay', async () => {
    const input = { title: 'x', listId: 'tlst_1', createKey: 'list-key' }
    for (const response of [{ listed: true }, { listed: true, reused: true }, {}]) {
      h.apiFetch.mockResolvedValueOnce(jsonResponse(200, { id: 't1', version: 1, ...response }))
      await expect(createTask(input)).resolves.toStrictEqual({
        kind: 'ok', id: 't1', version: 1, ...('listed' in response ? { listed: true } : {}),
      })
      expect(JSON.parse(lastCall()[1]?.body as string)).toStrictEqual(input)
    }
  })

  it('keeps malformed list confirmations unconfirmed', async () => {
    for (const listed of [false, 'true', 1, null]) {
      h.apiFetch.mockResolvedValueOnce(jsonResponse(200, { id: 't1', version: 1, listed }))
      await expect(createTask({ title: 'x', listId: 'tlst_1', createKey: 'list-key' }))
        .resolves.toEqual({ kind: 'error', status: 200 })
    }
  })

  it('recognizes a missing or invalid list on create', async () => {
    const input = { title: 'x', listId: 'tlst_1', createKey: 'list-key' }
    h.apiFetch.mockResolvedValueOnce(jsonResponse(404, null))
    await expect(createTask(input)).resolves.toEqual({ kind: 'not_found' })
    h.apiFetch.mockResolvedValueOnce(jsonResponse(422, { error: { code: 'INVALID_LIST' } }))
    await expect(createTask(input)).resolves.toEqual({ kind: 'validation', code: 'INVALID_LIST' })
  })

  it('keeps ordinary and record creates independent of list fields', async () => {
    for (const input of [
      { title: 'x', createKey: 'ordinary-key' },
      { title: 'x', source: { sheetId: 's1', recordId: 'r1' }, dispatchKey: 'dispatch-key' },
    ]) {
      h.apiFetch.mockResolvedValueOnce(jsonResponse(200, { id: 't1', version: 1, listed: true, sourceLinked: true }))
      await expect(createTask(input)).resolves.toStrictEqual({
        kind: 'ok', id: 't1', version: 1, ...(input.source ? { sourceLinked: true } : {}),
      })
      expect(JSON.parse(lastCall()[1]?.body as string)).toStrictEqual(input)
      h.apiFetch.mockResolvedValueOnce(jsonResponse(422, { error: { code: 'INVALID_LIST' } }))
      await expect(createTask(input)).resolves.toEqual({ kind: 'error', status: 422 })
    }
  })

  it('C3 rejects malformed keyed success bodies and preserves normal keyed and keyless success', async () => {
    for (const body of [
      { id: ' \t ', version: 1 },
      { id: 't1' },
      { id: 't1', version: 0 },
      { id: 't1', version: 1.5 },
      { id: 't1', version: '1' },
    ]) {
      h.apiFetch.mockResolvedValueOnce(jsonResponse(200, body))
      await expect(createTask({ title: 'x', createKey: 'ordinary-key' })).resolves.toEqual({ kind: 'error', status: 200 })
    }
    h.apiFetch.mockResolvedValueOnce(jsonResponse(200, { id: 't1', version: 1 }))
    await expect(createTask({ title: 'x', createKey: 'ordinary-key' })).resolves.toEqual({ kind: 'ok', id: 't1', version: 1 })
    h.apiFetch.mockResolvedValueOnce(jsonResponse(200, { id: 't1' }))
    await expect(createTask({ title: 'x' })).resolves.toEqual({ kind: 'ok', id: 't1' })
  })

  it('resolves ok with the created id on 200 (the backend does NOT echo the full row)', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { id: 't1' }))
    await expect(createTask({ title: 'x' })).resolves.toEqual({ kind: 'ok', id: 't1' })
  })

  it('resolves error for a 200 with no string id (a malformed body must not masquerade as ok)', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, {}))
    await expect(createTask({ title: 'x' })).resolves.toEqual({ kind: 'error', status: 200 })
  })

  it('resolves org_missing for a 422 with error.code ORG_MISSING', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(422, { error: { code: 'ORG_MISSING' } }))
    await expect(createTask({ title: 'x' })).resolves.toEqual({ kind: 'org_missing' })
  })

  it('resolves invalid_title for a 422 INVALID_TITLE', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(422, { error: { code: 'INVALID_TITLE' } }))
    await expect(createTask({ title: 'x' })).resolves.toEqual({ kind: 'invalid_title' })
  })

  it('resolves error (NOT org_missing) for a 422 with a different error code', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(422, { error: { code: 'VALIDATION_FAILED' } }))
    await expect(createTask({ title: '' })).resolves.toEqual({ kind: 'error', status: 422 })
  })

  it('resolves forbidden for a 403', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(403, null))
    await expect(createTask({ title: 'x' })).resolves.toEqual({ kind: 'forbidden' })
  })

  it('resolves not_found for a 404', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(404, null))
    await expect(createTask({ title: 'x' })).resolves.toEqual({ kind: 'not_found' })
  })

  it('resolves error when apiFetch rejects (network failure)', async () => {
    h.apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(createTask({ title: 'x' })).resolves.toEqual({ kind: 'error', status: 0 })
  })
})

describe('replaceAssignee', () => {
  const done = { userId: 'done', completedAt: '2026-12-18T00:00:00Z' }
  const next = { userId: 'new / 名', completedAt: null }
  const task = { id: 't / 1', status: 'open', completionMode: 'all', assignees: [done, next] }
  const replace = () => replaceAssignee(task.id, 'old / 人', next.userId)

  it('posts one replacement and preserves the returned roster and completion times', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, task))
    await expect(replace()).resolves.toEqual({ kind: 'ok', task })
    expect(h.apiFetch).toHaveBeenCalledTimes(1)
    const [path, options] = lastCall()
    expect(path).toBe('/api/tasks/t%20%2F%201/assignees/old%20%2F%20%E4%BA%BA/replacement')
    expect(options?.method).toBe('POST')
    expect(JSON.parse(options?.body as string)).toEqual({ userId: next.userId })
    expect(options?.assertAuthSession).toEqual(expect.any(Function))
  })

  it('rejects invalid ids and replacing someone with themselves before sending', async () => {
    await expect(replaceAssignee('..', 'old', 'new')).resolves.toEqual({ kind: 'not_found' })
    for (const [from, to] of [['.', 'new'], ['old', ''], ['old', 'old']]) {
      await expect(replaceAssignee('t', from, to)).resolves.toEqual({ kind: 'validation', code: 'INVALID_ASSIGNEES' })
    }
    expect(h.apiFetch).not.toHaveBeenCalled()
  })

  it.each([
    [409, 'ASSIGNEES_CHANGED', 'conflict'],
    [409, 'ASSIGNEE_COMPLETED', 'conflict'],
    [422, 'INACTIVE_ORG_MEMBER', 'validation'],
    [422, 'ASSIGNEE_TASK_ACCESS_REQUIRED', 'validation'],
  ] as const)('preserves %i %s', async (status, code, kind) => {
    h.apiFetch.mockResolvedValue(jsonResponse(status, { error: { code } }))
    await expect(replace()).resolves.toEqual({ kind, code })
  })

  it('reports a 404 or an unknown outcome without sending another write', async () => {
    h.apiFetch.mockResolvedValueOnce(jsonResponse(404, null)).mockRejectedValueOnce(new TypeError('Failed to fetch'))
    await expect(replace()).resolves.toEqual({ kind: 'not_found' })
    await expect(replace()).resolves.toEqual({ kind: 'error', status: 0 })
    expect(h.apiFetch).toHaveBeenCalledTimes(2)
  })

  it.each([
    { ...task, id: 'other' },
    { ...task, assignees: [done] },
    { ...task, assignees: [next, { userId: 'old / 人', completedAt: null }] },
    { ...task, assignees: [next, { userId: 'done' }] },
  ])('treats an unconfirmed replacement as unknown %#', async (body) => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, body))
    await expect(replace()).resolves.toEqual({ kind: 'error', status: 200 })
  })
})

describe('completeTask', () => {
  it('POSTs to /api/tasks/:id/complete and resolves ok with done', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { done: true }))
    const result = await completeTask('t1')
    const [path, options] = lastCall()
    expect(path).toBe('/api/tasks/t1/complete')
    expect(options?.method).toBe('POST')
    expect(result).toEqual({ kind: 'ok', done: true })
  })

  it('resolves ok with done:false when not every required completion has landed yet', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { done: false }))
    await expect(completeTask('t1')).resolves.toEqual({ kind: 'ok', done: false })
  })

  it('resolves org_missing for a 422 ORG_MISSING', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(422, { error: { code: 'ORG_MISSING' } }))
    await expect(completeTask('t1')).resolves.toEqual({ kind: 'org_missing' })
  })

  // P2-3: a 403 must map to 'forbidden', NEVER 'org_missing' — the org-guidance UI has exactly
  // three legitimate triggers (see this file's module docblock) and a bare permission denial is
  // not one of them.
  it('resolves forbidden (NOT org_missing) for a 403', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(403, null))
    await expect(completeTask('t1')).resolves.toEqual({ kind: 'forbidden' })
  })

  it('resolves error (NOT org_missing) for a 422 with a code other than ORG_MISSING', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(422, { error: { code: 'VALIDATION_FAILED' } }))
    await expect(completeTask('t1')).resolves.toEqual({ kind: 'error', status: 422 })
  })

  it('resolves not_found for a 404 (caller has no row role)', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(404, null))
    await expect(completeTask('t1')).resolves.toEqual({ kind: 'not_found' })
  })

  it('resolves error for a malformed 200 (no boolean done)', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, {}))
    await expect(completeTask('t1')).resolves.toEqual({ kind: 'error', status: 200 })
  })

  it('resolves error when apiFetch rejects (network failure)', async () => {
    h.apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(completeTask('t1')).resolves.toEqual({ kind: 'error', status: 0 })
  })
})

describe('a complete or reopen nobody confirmed for the whole task', () => {
  it.each([
    ['complete', () => completeTask('t1', { wholeTaskConfirmed: false }), '{"wholeTaskConfirmed":false}'],
    ['reopen', () => reopenTask('t1', 'self', undefined, false), '{"scope":"self","wholeTaskConfirmed":false}'],
  ] as const)('%s sends the flag and tells that refusal from any other 409', async (_name, send, body) => {
    h.apiFetch.mockResolvedValueOnce(jsonResponse(409, { error: { code: 'WHOLE_TASK_UNCONFIRMED' } }))
    await expect(send()).resolves.toEqual({ kind: 'error', status: 409, unconfirmed: true })
    expect(lastCall()[1]?.body).toBe(body)
    h.apiFetch.mockResolvedValueOnce(jsonResponse(409, { error: { code: 'PENDING_CHANGED' } }))
    await expect(send()).resolves.toEqual({ kind: 'error', status: 409 })
  })
})

describe('reopenTask', () => {
  it('POSTs scope in the body and resolves ok', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { ok: true }))
    const result = await reopenTask('t1', 'self')
    const [path, options] = lastCall()
    expect(path).toBe('/api/tasks/t1/reopen')
    expect(options?.method).toBe('POST')
    expect(JSON.parse(options?.body as string)).toEqual({ scope: 'self' })
    expect(result).toEqual({ kind: 'ok' })
  })

  it('resolves org_missing for a 422 ORG_MISSING', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(422, { error: { code: 'ORG_MISSING' } }))
    await expect(reopenTask('t1', 'self')).resolves.toEqual({ kind: 'org_missing' })
  })

  // P2-3, same guard as completeTask above.
  it('resolves forbidden (NOT org_missing) for a 403', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(403, null))
    await expect(reopenTask('t1', 'self')).resolves.toEqual({ kind: 'forbidden' })
  })

  it('resolves error (NOT org_missing) for a 422 with a code other than ORG_MISSING', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(422, { error: { code: 'VALIDATION_FAILED' } }))
    await expect(reopenTask('t1', 'self')).resolves.toEqual({ kind: 'error', status: 422 })
  })

  it('resolves not_found for a 404', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(404, null))
    await expect(reopenTask('t1', 'self')).resolves.toEqual({ kind: 'not_found' })
  })

  it('resolves error when apiFetch rejects (network failure)', async () => {
    h.apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(reopenTask('t1', 'self')).resolves.toEqual({ kind: 'error', status: 0 })
  })
})

describe('fetchPendingCount', () => {
  const originalResolvedOptions = Intl.DateTimeFormat.prototype.resolvedOptions

  afterEach(() => {
    Intl.DateTimeFormat.prototype.resolvedOptions = originalResolvedOptions
  })

  it('sends the viewer time zone header from Intl.DateTimeFormat, not a hardcoded value', async () => {
    Intl.DateTimeFormat.prototype.resolvedOptions = () => ({ timeZone: 'Pacific/Kiritimati' }) as Intl.ResolvedDateTimeFormatOptions
    h.apiFetch.mockResolvedValue(jsonResponse(200, { count: 3 }))
    await fetchPendingCount()
    const [path, options] = lastCall()
    expect(path).toBe('/api/tasks/pending-count')
    expect((options?.headers as Record<string, string>)['x-viewer-time-zone']).toBe('Pacific/Kiritimati')
  })

  it('resolves ok with the count on a plain 200', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { count: 5 }))
    await expect(fetchPendingCount()).resolves.toEqual({ kind: 'ok', count: 5 })
  })

  it('resolves ok with count 0 (a real, trustworthy zero, not "unavailable")', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { count: 0 }))
    await expect(fetchPendingCount()).resolves.toEqual({ kind: 'ok', count: 0 })
  })

  it('resolves org_missing for a degraded 200 with reason org_missing', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { count: 0, degraded: true, reason: 'org_missing' }))
    await expect(fetchPendingCount()).resolves.toEqual({ kind: 'org_missing' })
  })

  // P3: an unrecognized degraded reason must never collapse into a trustworthy 0 — the badge
  // would otherwise render "nothing pending" for what is actually an unknown failure mode.
  it('resolves error (NEVER a count) for a degraded 200 with an unrecognized reason', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { count: 0, degraded: true, reason: 'something_else' }))
    const result = await fetchPendingCount()
    expect(result).toEqual({ kind: 'error', status: 200 })
    expect(result.kind).not.toBe('ok')
  })

  it('resolves forbidden for a 403', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(403, null))
    await expect(fetchPendingCount()).resolves.toEqual({ kind: 'forbidden' })
  })

  // P3: this is a background nav-badge poll, not a page the viewer navigated to on purpose — a
  // stale session must degrade the badge to 'unavailable', not bounce the viewer to /login.
  it('passes suppressUnauthorizedRedirect so a 401 degrades to unavailable instead of redirecting', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(401, null))
    await fetchPendingCount()
    const [, options] = lastCall()
    expect(options?.suppressUnauthorizedRedirect).toBe(true)
  })

  it('resolves not_found for a 404', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(404, null))
    await expect(fetchPendingCount()).resolves.toEqual({ kind: 'not_found' })
  })

  it('resolves error for a malformed 200 (negative count)', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { count: -1 }))
    await expect(fetchPendingCount()).resolves.toEqual({ kind: 'error', status: 200 })
  })

  it('resolves error when apiFetch rejects (network failure)', async () => {
    h.apiFetch.mockRejectedValue(new TypeError('Failed to fetch'))
    await expect(fetchPendingCount()).resolves.toEqual({ kind: 'error', status: 0 })
  })
})

// ---------------------------------------------------------------------------------------------
// List-scoped names on the paged reads. A member write's roster still has no name field.
// ---------------------------------------------------------------------------------------------

const LIST_NAME_ISO = '2031-01-01T00:00:00.000Z'

function namedMember(over: Record<string, unknown> = {}): Record<string, unknown> {
  return { userId: 'u2', role: 'edit', createdAt: LIST_NAME_ISO, ...over }
}

function namedEvent(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'tlev_1',
    listId: 'tlst_1',
    actorId: 'u1',
    eventType: 'created',
    payload: {},
    occurredAt: LIST_NAME_ISO,
    ...over,
  }
}

describe('paged list names', () => {
  it('keeps a string, blank, or null displayName across member pages, and keeps a row that omits it', async () => {
    const first = Array.from({ length: 100 }, (_, index) => namedMember({
      userId: `u${index}`,
      displayName: index === 0 ? '张三' : index === 1 ? '' : null,
    }))
    const omitted = namedMember({ userId: 'u100' })
    h.apiFetch
      .mockResolvedValueOnce(jsonResponse(200, { items: first, total: 101 }))
      .mockResolvedValueOnce(jsonResponse(200, { items: [omitted], total: 101 }))
    const result = await listTaskListMembers('tlst_1')
    expect(h.apiFetch.mock.calls.map((call) => call[0])).toEqual([
      '/api/task-lists/tlst_1/members?limit=100&offset=0',
      '/api/task-lists/tlst_1/members?limit=100&offset=100',
    ])
    expect(result).toEqual({ kind: 'ok', items: [...first, omitted], total: 101 })
    if (result.kind === 'ok') expect(result.items[100]).not.toHaveProperty('displayName')
  })

  it('resolves error when displayName is not a string or null', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { items: [namedMember({ displayName: 1 })], total: 1 }))
    await expect(listTaskListMembers('tlst_1')).resolves.toEqual({ kind: 'error', status: 200 })
  })

  it('keeps a string, blank, or null actorName, and keeps an event that omits it', async () => {
    const named = namedEvent({ id: 'tlev_1', actorName: 'Ann' })
    const blank = namedEvent({ id: 'tlev_2', actorName: '' })
    const absentName = namedEvent({ id: 'tlev_3', actorName: null })
    const omitted = namedEvent({ id: 'tlev_4' })
    h.apiFetch.mockResolvedValue(jsonResponse(200, { items: [named, blank, absentName, omitted], total: 4 }))
    const result = await listTaskListEvents('tlst_1', { offset: 0 })
    expect(h.apiFetch.mock.calls[0][0]).toBe('/api/task-lists/tlst_1/events?limit=100&offset=0')
    expect(result).toEqual({ kind: 'ok', items: [named, blank, absentName, omitted], total: 4 })
    if (result.kind === 'ok') expect(result.items[3]).not.toHaveProperty('actorName')
    await listTaskListEvents('tlst_1', { offset: 100 })
    expect(h.apiFetch.mock.calls[1][0]).toBe('/api/task-lists/tlst_1/events?limit=100&offset=100')
  })

  it('resolves error when actorName is not a string or null', async () => {
    h.apiFetch.mockResolvedValue(jsonResponse(200, { items: [namedEvent({ actorName: { name: 'Ann' } })], total: 1 }))
    await expect(listTaskListEvents('tlst_1', { offset: 0 })).resolves.toEqual({ kind: 'error', status: 200 })
  })

  it('accepts a member write roster that has no name fields', async () => {
    const body = { id: 'tlst_1', members: [{ userId: 'u1', role: 'owner' }, { userId: 'u2', role: 'edit' }] }
    h.apiFetch.mockResolvedValue(jsonResponse(200, body))
    await expect(addTaskListMember('tlst_1', 'u2', 'edit')).resolves.toEqual({ kind: 'ok', ...body })
  })
})

describe('createTaskAttempt', () => {
  it('reuses a pending key only for the same draft and list', () => {
    let next = 0
    const attempt = createTaskAttempt(() => String(++next))
    const draft = { title: 'Plan', listId: 'tl_1' }
    const first = attempt.keyFor(draft)
    attempt.settle(first, { kind: 'error', status: 503 })
    const second = attempt.keyFor({ ...draft, listId: 'tl_2' })
    expect(second).not.toBe(first)
    expect([first, second]).not.toContain(attempt.keyFor({ title: draft.title }))
    expect(attempt.keyFor({ ...draft })).toBe(first)
  })
})

import { describe, expect, it } from 'vitest'
import { toTaskPendingItem } from '../../src/services/task-records'
import { assertTaskResponse } from '../helpers/task-openapi-shape'

const settings = {
  badgeScope: 'overdue',
  dailyReminderEnabled: false,
  defaultRemindPolicy: { mode: 'default' },
  timeZone: null,
}

describe('task response validation', () => {
  it('validates a reusable response reference', () => {
    assertTaskResponse('GET', '/api/tasks', 401, { ok: false, error: { code: 'UNAUTHORIZED' } })
    expect(() => assertTaskResponse('GET', '/api/tasks', 401, { ok: 1 })).toThrow('Response mismatch')
  })

  it.each([401, 403, 500])('requires an actual error for a %i response even with a permissive shared schema', (status) => {
    const validate = (body: unknown) => assertTaskResponse('GET', '/api/todo/items', status, body)
    validate({ ok: false, error: { code: 'DENIED', message: 'Unavailable' } })
    if (status === 403) validate({ error: 'FORBIDDEN' })
    for (const body of [{}, { error: {} }, { error: ' ' }, { error: { code: '' } }, { ok: true, error: { code: 'DENIED' } }]) {
      expect(() => validate(body)).toThrow('Response mismatch for GET /api/todo/items ' + status)
    }
  })

  it('rejects incomplete task details and null titles', () => {
    const task = {
      id: 'sample', title: 'Example', status: 'open', completionMode: 'all', createdBy: 'creator',
      dueAt: null, dueDate: null, dueTime: null, timeZone: null, assignees: [], followers: [],
      canComplete: false, canReopen: false, canEdit: false, canManageMembers: false, canDelete: false,
      canComment: false, canLeave: false, version: 1, parentId: null, depth: 0, children: [],
      description: null, startDate: null, startTime: null, remindAt: null, listIds: [],
    }
    const validate = (body: unknown) => assertTaskResponse('GET', '/api/tasks/{id}', 200, body)
    validate(task)
    expect(() => validate({ ...task, title: undefined })).toThrow('Response mismatch')
    expect(() => validate({ ...task, title: null })).toThrow('Response mismatch')
  })

  it('a task list answer names the applied order and filter in full or not at all', () => {
    const page = { items: [], total: 0, nextCursor: null }
    const validate = (body: unknown) => assertTaskResponse('GET', '/api/tasks', 200, body)
    validate(page)
    validate({ ...page, applied: { sort: null, due: 'any' } })
    validate({ ...page, applied: { sort: 'due_asc', due: 'today' } })
    for (const body of [
      { ...page, applied: null },
      { ...page, applied: {} },
      { ...page, applied: { sort: 'due_asc' } },
      { ...page, applied: { due: 'any' } },
      { ...page, applied: { sort: 'due_asc', due: null } },
      { ...page, applied: { sort: 'due_desc', due: 'any' } },
      { ...page, applied: { sort: null, due: 'any', searchIn: 'title' } },
      { ...page, applied: { sort: null, due: 'any' }, extra: true },
      { items: [], total: 0, applied: { sort: null, due: 'any' } },
    ]) expect(() => validate(body), JSON.stringify(body)).toThrow('Response mismatch')
  })

  it('accepts only the minimal task activity shape', () => {
    const event = { eventType: 'created', occurredAt: '2026-12-18T00:00:00.123456Z', actorName: null }
    const validate = (body: unknown) => assertTaskResponse('GET', '/api/tasks/{id}/events', 200, body)
    validate({ items: [event], nextCursor: null })
    for (const body of [
      { items: [{ ...event, id: 'tev_1' }], nextCursor: null },
      { items: [{ ...event, actorId: 'usr_1' }], nextCursor: null },
      { items: [{ ...event, payload: { secret: true } }], nextCursor: null },
      { items: [event] },
    ]) expect(() => validate(body)).toThrow('Response mismatch')
  })

  it('accepts a complete settings response and a nullable time zone', () => {
    assertTaskResponse('GET', '/api/task-settings', 200, settings)
  })

  it.each([
    { ...settings, badgeScope: undefined },
    { ...settings, dailyReminderEnabled: null },
    { ...settings, extra: true },
    { ...settings, badgeScope: 'unknown' },
    { ...settings, defaultRemindPolicy: { mode: 'other' } },
  ])('rejects invalid settings responses %#', (body) => {
    expect(() => assertTaskResponse('GET', '/api/task-settings', 200, body)).toThrow('Response mismatch')
  })

  it.each([{}, { due_date: '2026-03-12', due_time: '08:45:00', time_zone: 'UTC' }])(
    'accepts a task pending item with or without a due date and time %#', (due) => {
      const item = toTaskPendingItem({ id: 'sample', title: 'Example', updated_at: new Date(0), ...due })
      assertTaskResponse('GET', '/api/todo/items', 200, { items: [item], sources: { task: 'ok' } })
    },
  )
})

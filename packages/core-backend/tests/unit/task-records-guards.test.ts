import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { encodeTaskCursor } from '../../src/tasks/task-pagination'
import { query } from '../../src/db/pg'
import { patchTask } from '../../src/services/task-patch'
import {
  addTaskListMember,
  addTaskToList,
  changeTaskListMemberRole,
  createTaskList,
  getTaskList,
  listTaskListEvents,
  listTaskListItems,
  listTaskListMembers,
  removeTaskFromList,
  removeTaskListMember,
  renameTaskList,
  setTaskListArchived,
  transferTaskListOwner,
} from '../../src/services/task-list-records'
import { completeTask, countPending, createTask, getTask, listTasksPage, parseTaskPage, reopenTask, toTaskPendingItem } from '../../src/services/task-records'
import { fingerprintTaskCreate } from '../../src/services/task-create'
import { addAssignee, addComment, addFollower, deleteTaskById, leaveTask, removeAssignee, removeFollower, replaceAssignee, switchCompletionMode } from '../../src/services/task-structure'
import { resetTaskCountsBroadcasterForTests, setTaskCountsBroadcaster } from '../../src/services/task-counts-realtime'
import { sendError } from '../../src/routes/tasks-http'
import {
  createTaskListGroup,
  createUserTaskGroup,
  deleteTaskListGroup,
  deleteUserTaskGroup,
  listTaskListGroupItems,
  listTaskListGroups,
  listUserTaskGroupItems,
  listUserTaskGroups,
  placeTaskInListGroup,
  placeTaskInUserGroup,
  renameTaskListGroup,
  renameUserTaskGroup,
} from '../../src/services/task-group-records'

type MockRows = { rows: Record<string, unknown>[] }

const state = vi.hoisted(() => ({
  strict: false,
  calls: [] as { sql: string; params?: unknown[] }[],
  transactions: 0,
  /** Optional per-statement answer inside a transaction; `undefined` keeps the empty row set. */
  respond: undefined as undefined | ((sql: string, params?: unknown[]) => { rows: Record<string, unknown>[] } | undefined),
}))

vi.mock('../../src/org/multi-org-mode', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/org/multi-org-mode')>(),
  isMultiOrgStrict: () => state.strict,
}))

vi.mock('../../src/db/pg', () => ({
  query: vi.fn(async () => ({ rows: [] })),
  transaction: vi.fn(async (handler: (client: { query: (sql: string, params?: unknown[]) => Promise<MockRows> }) => Promise<unknown>) => {
    state.transactions += 1
    return handler({
      query: async (sql: string, params?: unknown[]) => {
        state.calls.push({ sql, params })
        return state.respond?.(sql, params) ?? { rows: [] }
      },
    })
  }),
}))

function insertedTitle(): unknown {
  const insert = state.calls.find((call) => call.sql.includes('INSERT INTO tasks'))
  return insert?.params?.[2]
}

function insertedMode(): unknown {
  const insert = state.calls.find((call) => call.sql.includes('INSERT INTO tasks'))
  return insert?.params?.[3]
}

/** Task access answers for the assignee writes (task-member-access.ts): `admins` are answered by the
 * administrator read; `usable` hold both task codes through a role and have task access enabled;
 * anyone else gets no rows. */
interface AccessSeed { admins?: string[]; usable?: string[] }

/** The five statements of the task access test, in the order they first run for one person. */
const ACCESS_FRAGMENTS = ['FROM users u', 'UNION ALL', 'permissions FROM users', 'LEFT JOIN role_permissions', 'FROM user_namespace_admissions'] as const

function answerTaskAccess(sql: string, params: unknown[] | undefined, seed: AccessSeed): MockRows | undefined {
  if (sql.includes('FROM users u')) {
    const asked = (params?.[0] ?? []) as string[]
    return { rows: (seed.admins ?? []).filter((userId) => asked.includes(userId)).map((user_id) => ({ user_id })) }
  }
  const usable = (seed.usable ?? []).includes(String(params?.[0] ?? ''))
  if (sql.includes('UNION ALL')) return { rows: usable ? [{ code: 'tasks:read' }, { code: 'tasks:write' }] : [] }
  if (sql.includes('permissions FROM users')) return { rows: [{ permissions: [] }] }
  if (sql.includes('LEFT JOIN role_permissions')) {
    return { rows: usable ? [{ role_id: 'tasks_member', permission_code: 'tasks:read' }, { role_id: 'tasks_member', permission_code: 'tasks:write' }] : [] }
  }
  if (sql.includes('FROM user_namespace_admissions')) return { rows: usable ? [{ namespace: 'tasks', enabled: true }] : [] }
  return undefined
}

/** The task access statements sent so far, as [fragment, params]. */
function accessCalls(): Array<[string, unknown[] | undefined]> {
  const out: Array<[string, unknown[] | undefined]> = []
  for (const call of state.calls) {
    const fragment = ACCESS_FRAGMENTS.find((candidate) => call.sql.includes(candidate))
    if (fragment && !call.sql.includes('FROM user_orgs')) out.push([fragment, call.params])
  }
  return out
}

describe('createTask guards', () => {
  beforeEach(() => {
    state.calls.length = 0
    state.transactions = 0
  })

  it('rejects gate 10 blank titles before opening a transaction', async () => {
    const blanks = ['\t', '  \n ', '\u3000', '\u200B\u200C\u200D\uFEFF', '', 42]
    for (const title of blanks) {
      state.transactions = 0
      await expect(createTask({
        orgId: 'org-1',
        creatorId: 'usr-1',
        title,
        assignees: undefined,
      })).rejects.toMatchObject({ status: 422, code: 'INVALID_TITLE' })
      expect(state.transactions).toBe(0)
    }
  })

  it('stores NFC-trimmed titles and keeps an explicit any mode', async () => {
    const created = await createTask({
      orgId: 'org-1',
      creatorId: 'usr-1',
      title: '  备料复核  ',
      assignees: undefined,
      completionMode: 'any',
    })
    expect(created.id.startsWith('tsk_')).toBe(true)
    expect(state.calls[0]?.sql).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    expect(insertedTitle()).toBe('备料复核')
    expect(insertedMode()).toBe('any')

    state.calls.length = 0
    await createTask({
      orgId: 'org-1',
      creatorId: 'usr-1',
      title: 'e\u0301',
      assignees: [],
    })
    expect(insertedTitle()).toBe('é')
    expect(insertedMode()).toBe('all')
  })

  it('rejects an illegal completion mode instead of storing all', async () => {
    await expect(createTask({
      orgId: 'org-1',
      creatorId: 'usr-1',
      title: '备料复核',
      assignees: undefined,
      completionMode: 'nope',
    })).rejects.toMatchObject({ status: 422, code: 'INVALID_MODE' })
    expect(state.transactions).toBe(0)
  })
})

// M4 PR-3a S4 (design §5.1, §5.2, §4.2). RULED(2026-10-07): [R03] the date keys, `timeZone`
// and `remindAt` are checked before the transaction opens; the first five binds keep their places.
describe('createTask dates (M4 PR-3a)', () => {
  beforeEach(() => {
    state.calls.length = 0
    state.transactions = 0
  })

  const base = { orgId: 'org-1', creatorId: 'usr-1', title: '备料复核', assignees: undefined }

  it.each([
    ["dueTime ''", 'INVALID_DATE', { dueDate: '2026-09-30', dueTime: '', timeZone: 'Asia/Shanghai' }],
    ['dueTime 0', 'INVALID_DATE', { dueDate: '2026-09-30', dueTime: 0, timeZone: 'Asia/Shanghai' }],
    ['dueTime false', 'INVALID_DATE', { dueDate: '2026-09-30', dueTime: false, timeZone: 'Asia/Shanghai' }],
    ['dueDate array', 'INVALID_DATE', { dueDate: ['2026-09-30'], timeZone: 'Asia/Shanghai' }],
    ['dueDate number', 'INVALID_DATE', { dueDate: 20260930, timeZone: 'Asia/Shanghai' }],
    ['dueDate object', 'INVALID_DATE', { dueDate: {}, timeZone: 'Asia/Shanghai' }],
    ['2026-02-30', 'INVALID_DATE', { dueDate: '2026-02-30', timeZone: 'Asia/Shanghai' }],
    ['time without date', 'INVALID_DATE', { dueTime: '10:00', timeZone: 'Asia/Shanghai' }],
    ['date without zone', 'TIME_ZONE_REQUIRED', { dueDate: '2026-09-30' }],
    ['unknown zone', 'INVALID_TIME_ZONE', { dueDate: '2026-09-30', timeZone: 'Not/AZone' }],
    ['zone number', 'INVALID_TIME_ZONE', { timeZone: 8 }],
    ['remindAt without zone', 'INVALID_REMIND_AT', { remindAt: '2026-09-30T10:00:00' }],
    ['remindAt number', 'INVALID_REMIND_AT', { remindAt: 5 }],
  ])('%s is 422 %s with no transaction opened', async (_label, code, extra) => {
    await expect(createTask({ ...base, ...extra })).rejects.toMatchObject({ status: 422, code })
    expect(state.transactions).toBe(0)
    expect(state.calls).toHaveLength(0)
  })

  it('a dated create still starts with READ COMMITTED, reads the creator policy after the lock, and binds canonical values after the first five', async () => {
    const created = await createTask({
      ...base, completionMode: 'any', dueDate: '2026-09-30', dueTime: '10:00', timeZone: 'asia/shanghai',
    })
    expect(created.id.startsWith('tsk_')).toBe(true)
    expect(created.version).toBe(1)
    expect(state.transactions).toBe(1)
    expect(state.calls[0]?.sql).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    const lockAt = state.calls.findIndex((call) => call.sql.includes('pg_advisory_xact_lock'))
    const policyAt = state.calls.findIndex((call) => call.sql.includes('FROM task_user_settings'))
    const insertAt = state.calls.findIndex((call) => call.sql.includes('INSERT INTO tasks'))
    expect(lockAt).toBeGreaterThan(0)
    expect(policyAt).toBeGreaterThan(lockAt)
    expect(insertAt).toBeGreaterThan(policyAt)
    expect(state.calls[policyAt]?.params).toEqual(['usr-1', 'org-1'])
    const params = state.calls[insertAt]?.params ?? []
    expect(params.slice(1, 5)).toEqual(['org-1', '备料复核', 'any', 'usr-1'])
    expect(insertedTitle()).toBe('备料复核')
    expect(insertedMode()).toBe('any')
    // No settings row in this mock: the default policy, thirty minutes before due_at.
    expect(params.slice(5)).toEqual([
      '2026-09-30', '10:00:00', null, null, 'Asia/Shanghai', '2026-09-30T02:00:00.000Z', '2026-09-30T01:30:00.000Z',
      null, null,
    ])
  })

  it('a create without dates never reads the settings table and binds nine nulls', async () => {
    await createTask({ ...base })
    expect(state.calls.some((call) => call.sql.includes('task_user_settings'))).toBe(false)
    const insert = state.calls.find((call) => call.sql.includes('INSERT INTO tasks'))
    expect(insert?.params?.slice(5)).toEqual([null, null, null, null, null, null, null, null, null])
  })

  it('binds an ordinary create key and its stable fingerprint', async () => {
    const createKey = 'create-key-0001'
    await createTask({ ...base, createKey })
    const insert = state.calls.find((call) => call.sql.includes('INSERT INTO tasks'))
    const fingerprint = fingerprintTaskCreate({
      title: '备料复核',
      assignees: ['usr-1'],
      completionMode: 'all',
      dates: { dueDate: null, dueTime: null, startDate: null, startTime: null, timeZone: null },
      dueAt: null,
      remindAt: undefined,
    })
    expect(insert?.params?.slice(12)).toEqual([createKey, fingerprint])
  })

  it('an explicit remindAt (null or an instant) skips the settings read', async () => {
    await createTask({ ...base, dueDate: '2026-09-30', timeZone: 'UTC', remindAt: null })
    await createTask({ ...base, dueDate: '2026-09-30', timeZone: 'UTC', remindAt: '2020-01-01T00:00:00+08:00' })
    expect(state.calls.some((call) => call.sql.includes('task_user_settings'))).toBe(false)
    const inserts = state.calls.filter((call) => call.sql.includes('INSERT INTO tasks'))
    expect(inserts.map((call) => call.params?.[11])).toEqual([null, '2019-12-31T16:00:00.000Z'])
  })
})

describe('structure-lock isolation', () => {
  beforeEach(() => {
    state.calls.length = 0
    state.transactions = 0
  })

  it('starts PATCH with READ COMMITTED before any other statement; a missing task is 404 before the body is looked at', async () => {
    await expect(patchTask({
      orgId: 'org-1',
      actorId: 'usr-1',
      taskId: 'tsk_missing',
      body: { expectedVersion: 'not-a-number', title: null },
    })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(state.calls[0]?.sql).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    expect(state.transactions).toBe(1)
    expect(state.calls.some((call) => /^\s*(UPDATE|INSERT)/.test(call.sql))).toBe(false)
  })

  it('PATCH with a non-printable task id is 404 and sends no statement that carries the id', async () => {
    for (const taskId of ['tsk_\u0000', 'tsk a', '备料', '']) {
      state.calls.length = 0
      await expect(patchTask({ orgId: 'org-1', actorId: 'usr-1', taskId, body: { expectedVersion: 1 } }))
        .rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(state.calls.some((call) => (call.params ?? []).includes(taskId))).toBe(false)
    }
  })

  it('starts complete with READ COMMITTED before any other statement', async () => {
    await expect(completeTask({
      orgId: 'org-1',
      actorId: 'usr-1',
      taskId: 'tsk_missing',
    })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(state.calls[0]?.sql).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    expect(state.transactions).toBe(1)
  })

  it('starts reopen with READ COMMITTED before any other statement', async () => {
    await expect(reopenTask({
      orgId: 'org-1',
      actorId: 'usr-1',
      taskId: 'tsk_missing',
      scope: 'all',
    })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(state.calls[0]?.sql).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    expect(state.transactions).toBe(1)
  })
})

describe('pending items', () => {
  it('omits dueAt when the task has no due date and keeps the five keys', () => {
    expect(toTaskPendingItem({
      id: 'tsk_a',
      title: '备料复核',
      updated_at: new Date('2026-09-27T00:00:00.000Z'),
      due_at: null,
    })).toEqual({
      source: 'task',
      id: 'tsk_a',
      title: '备料复核',
      href: '/tasks/tsk_a',
      updatedAt: '2026-09-27T00:00:00.000Z',
    })
  })

  it('adds dueAt only when a due instant exists', () => {
    const item = toTaskPendingItem({
      id: 'tsk_b',
      title: '备料复核',
      updated_at: new Date('2026-09-27T00:00:00.000Z'),
      due_at: new Date('2026-09-28T01:02:03.000Z'),
    })
    expect(item.dueAt).toBe('2026-09-28T01:02:03.000Z')
    expect(Object.keys(item).sort()).toEqual(['dueAt', 'href', 'id', 'source', 'title', 'updatedAt'])
  })

  it('reads an all-day due_date string in the task time zone, not as a Date', () => {
    const item = toTaskPendingItem({
      id: 'tsk_c',
      title: '备料复核',
      updated_at: new Date('2026-09-27T00:00:00.000Z'),
      due_at: null,
      due_date: '2026-09-28',
      due_time: null,
      time_zone: 'Asia/Shanghai',
    })
    expect(item.dueAt).toBe('2026-09-28T15:59:59.999Z')
    expect(item.dueDate).toBe('2026-09-28')
    expect(item.dueTime).toBeNull()
  })

  it('normalizes stored date and time while preserving the stored due instant', () => {
    const item = toTaskPendingItem({
      id: 'tsk_timed',
      title: 'Timed task',
      updated_at: '2026-09-27T00:00:00.000Z',
      due_at: '2026-09-28T01:02:03.000Z',
      due_date: '2026-09-28',
      due_time: '09:02:03.123',
      time_zone: 'Asia/Shanghai',
    })
    expect(item.dueDate).toBe('2026-09-28')
    expect(item.dueTime).toBe('09:02:03')
    expect(item.dueAt).toBe('2026-09-28T01:02:03.000Z')
  })
})

describe('countPending badge scope (M4 PR-3a)', () => {
  const mockedQuery = vi.mocked(query)

  beforeEach(() => {
    mockedQuery.mockReset()
  })

  it("badge_scope 'off' returns null after reading only the settings row; no query touches tasks", async () => {
    mockedQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM task_user_settings')) return { rows: [{ badge_scope: 'off' }] } as never
      return { rows: [{ n: '7' }] } as never
    })
    expect(await countPending({ orgId: 'org-1', actorId: 'usr-1', viewerTz: null })).toBeNull()
    const statements = mockedQuery.mock.calls.map((call) => String(call[0]))
    expect(statements).toHaveLength(1)
    expect(statements[0]).toContain('FROM task_user_settings')
    expect(statements.some((sql) => /\bFROM tasks\b/.test(sql))).toBe(false)
  })

  it('no settings row counts with the overdue scope', async () => {
    mockedQuery.mockImplementation(async (sql: string) => {
      if (sql.includes('FROM task_user_settings')) return { rows: [] } as never
      return { rows: [{ n: '3' }] } as never
    })
    expect(await countPending({ orgId: 'org-1', actorId: 'usr-1', viewerTz: 'UTC' })).toBe(3)
    const count = mockedQuery.mock.calls.map((call) => String(call[0])).find((sql) => /\bFROM tasks\b/.test(sql))
    expect(count).toContain('tasks.due_date < (now() AT TIME ZONE')
    expect(count).not.toContain('+ 1)::timestamp')
  })
})

describe('parseTaskPage (M4 PR-3a)', () => {
  it('maps malformed and conflicting cursors to INVALID_CURSOR and accepts a cursor alone', () => {
    const cursor = { updatedAt: '2026-12-11T00:00:00.000001Z', id: 'task' }
    const encoded = encodeTaskCursor(cursor)
    expect(parseTaskPage({ cursor: encoded })).toEqual({ limit: 100, offset: 0, cursor })
    for (const input of [{ cursor: 'bad' }, { cursor: encoded, offset: '0' }]) {
      expect(() => parseTaskPage(input)).toThrow(expect.objectContaining({ status: 422, code: 'INVALID_CURSOR' }))
    }
  })

  it('defaults to limit 100, offset 0', () => {
    expect(parseTaskPage({})).toEqual({ limit: 100, offset: 0 })
  })

  it('maps the pure reason to the 422 code', () => {
    expect(() => parseTaskPage({ limit: '0' })).toThrow(expect.objectContaining({ status: 422, code: 'INVALID_LIMIT' }))
    expect(() => parseTaskPage({ offset: '-1' })).toThrow(expect.objectContaining({ status: 422, code: 'INVALID_OFFSET' }))
  })
})

describe('task lists (M4 PR-3a S5)', () => {
  beforeEach(() => {
    state.calls.length = 0
    state.transactions = 0
    vi.mocked(query).mockClear()
  })

  it('createTaskList rejects an invalid name before opening a transaction', async () => {
    for (const [body, code] of [
      [{}, 'INVALID_NAME'],
      [{ name: '  ' }, 'INVALID_NAME'],
      [{ name: 'a\u0000b' }, 'INVALID_NAME'],
      [{ name: 'a\uD800' }, 'INVALID_NAME'],
      [[{ name: 'a' }], 'INVALID_NAME'],
      [{ name: 'x'.repeat(101) }, 'NAME_TOO_LONG'],
    ] as const) {
      state.transactions = 0
      await expect(createTaskList({ orgId: 'org-1', actorId: 'usr-1', body })).rejects.toMatchObject({ status: 422, code })
      expect(state.transactions).toBe(0)
      expect(state.calls).toHaveLength(0)
    }
  })

  it('createTaskList: READ COMMITTED, the structure lock, then list, owner row, default group and event, in that order', async () => {
    // The mock returns no rows, so the final read-back is 404; the statement order is the point.
    await expect(createTaskList({ orgId: 'org-1', actorId: 'usr-1', body: { name: '  备料  ' } })).rejects.toMatchObject({ status: 404 })
    expect(state.transactions).toBe(1)
    const sqls = state.calls.map((call) => call.sql.replace(/\s+/g, ' ').trim())
    expect(sqls[0]).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    expect(sqls[1]).toContain('pg_advisory_xact_lock')
    expect(sqls[2]).toMatch(/^INSERT INTO task_lists /)
    expect(state.calls[2].params?.[2]).toBe('备料')
    expect(state.calls[2].params?.[3]).toBe('usr-1')
    expect(sqls[3]).toMatch(/^INSERT INTO task_list_members .*'owner'/)
    expect(sqls[4]).toMatch(/^INSERT INTO task_groups .*'list'.*true/)
    expect(sqls[5]).toMatch(/^INSERT INTO task_list_events /)
    expect(state.calls[5].params?.[3]).toBe('created')
  })

  it('list writes start with READ COMMITTED; a missing list is 404 before the body is looked at, nothing written', async () => {
    const writes = [
      () => renameTaskList({ orgId: 'org-1', actorId: 'usr-1', listId: 'tlst_missing', body: { name: '' } }),
      () => setTaskListArchived({ orgId: 'org-1', actorId: 'usr-1', listId: 'tlst_missing', archived: true }),
      () => setTaskListArchived({ orgId: 'org-1', actorId: 'usr-1', listId: 'tlst_missing', archived: false }),
    ]
    for (const write of writes) {
      state.calls.length = 0
      await expect(write()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(state.calls[0]?.sql).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      expect(state.calls.some((call) => /^\s*(UPDATE|INSERT)/.test(call.sql))).toBe(false)
    }
  })

  it('a list id that cannot be stored is 404 and no statement carries it', async () => {
    for (const listId of ['tlst_\u0000', 'tlst a', '清单', '']) {
      state.calls.length = 0
      vi.mocked(query).mockClear()
      const calls = [
        renameTaskList({ orgId: 'org-1', actorId: 'usr-1', listId, body: { name: 'n' } }),
        setTaskListArchived({ orgId: 'org-1', actorId: 'usr-1', listId, archived: true }),
        getTaskList({ orgId: 'org-1', actorId: 'usr-1', listId }),
        listTaskListEvents({ orgId: 'org-1', actorId: 'usr-1', listId, query: {} }),
      ]
      for (const call of calls) await expect(call).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(state.calls.some((call) => (call.params ?? []).includes(listId))).toBe(false)
      expect(vi.mocked(query).mock.calls.some((call) => ((call[1] ?? []) as unknown[]).includes(listId))).toBe(false)
    }
  })
})

describe('task list members (M4 PR-3a S6)', () => {
  const base = { orgId: 'org-1', actorId: 'usr-1', listId: 'tlst_1' }

  function listRow(myRole: string | null, createdBy = 'usr-0'): Record<string, unknown> {
    return {
      id: 'tlst_1', name: 'n', created_by: createdBy, archived_at: null, created_at: new Date(0), updated_at: new Date(0),
      owner_id: 'usr-1', my_role: myRole,
    }
  }

  /** Answers the list read, the member read and the org lookup; everything else stays empty. */
  function respondWith(input: { myRole: string | null; members: Array<[string, string]>; active: string[] }): void {
    state.respond = (sql) => {
      if (sql.includes('FROM task_lists')) return { rows: input.myRole === undefined ? [] : [listRow(input.myRole)] }
      if (sql.includes('FROM task_list_members')) return { rows: input.members.map(([user_id, role]) => ({ user_id, role })) }
      if (sql.includes('FROM user_orgs')) return { rows: input.active.map((user_id) => ({ user_id })) }
      return undefined
    }
  }

  function sqls(): string[] {
    return state.calls.map((call) => call.sql.replace(/\s+/g, ' ').trim())
  }

  function writes(): string[] {
    return sqls().filter((sql) => /^(INSERT|UPDATE|DELETE)/.test(sql))
  }

  beforeEach(() => {
    state.calls.length = 0
    state.transactions = 0
    state.respond = undefined
    vi.mocked(query).mockClear()
  })

  it('member writes start with READ COMMITTED; a missing list is 404 before the body or the path id is looked at; nothing written, no org lookup', async () => {
    const calls = [
      () => addTaskListMember({ ...base, listId: 'tlst_missing', body: { userId: '..', role: 'admin' } }),
      () => changeTaskListMemberRole({ ...base, listId: 'tlst_missing', userId: '..', body: { role: 'owner' } }),
      () => removeTaskListMember({ ...base, listId: 'tlst_missing', userId: '..' }),
      () => transferTaskListOwner({ ...base, listId: 'tlst_missing', body: { userId: '' } }),
    ]
    for (const call of calls) {
      state.calls.length = 0
      await expect(call()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(state.calls[0]?.sql).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      expect(state.calls[1]?.sql).toContain('pg_advisory_xact_lock')
      expect(writes()).toEqual([])
      expect(state.calls.some((c) => c.sql.includes('user_orgs'))).toBe(false)
    }
  })

  it('a list id that cannot be stored is 404 on every member function and no statement carries it', async () => {
    for (const listId of ['tlst_\u0000', 'tlst a', '清单', '']) {
      state.calls.length = 0
      vi.mocked(query).mockClear()
      const calls = [
        listTaskListMembers({ ...base, listId, query: {} }),
        addTaskListMember({ ...base, listId, body: { userId: 'usr-2', role: 'read' } }),
        changeTaskListMemberRole({ ...base, listId, userId: 'usr-2', body: { role: 'read' } }),
        removeTaskListMember({ ...base, listId, userId: 'usr-2' }),
        transferTaskListOwner({ ...base, listId, body: { userId: 'usr-2' } }),
      ]
      for (const call of calls) await expect(call).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(state.calls.some((call) => (call.params ?? []).includes(listId))).toBe(false)
      expect(vi.mocked(query).mock.calls.some((call) => ((call[1] ?? []) as unknown[]).includes(listId))).toBe(false)
    }
  })

  it('a caller without a member row is 404 before any ability, body or path id, with nothing written', async () => {
    respondWith({ myRole: null, members: [['usr-0', 'owner']], active: ['usr-2'] })
    const calls = [
      () => addTaskListMember({ ...base, body: { userId: 'usr-2', role: 'read' } }),
      () => changeTaskListMemberRole({ ...base, userId: 'usr-0', body: { role: 'read' } }),
      () => removeTaskListMember({ ...base, userId: 'usr-1' }),
      () => removeTaskListMember({ ...base, userId: '..' }),
      () => transferTaskListOwner({ ...base, body: { userId: 'usr-0' } }),
    ]
    for (const call of calls) {
      state.calls.length = 0
      await expect(call()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(writes()).toEqual([])
      expect(state.calls.some((c) => c.sql.includes('user_orgs'))).toBe(false)
      // The roster is not assembled for a caller who is not a member.
      expect(sqls().some((sql) => sql.startsWith('SELECT user_id, role FROM task_list_members'))).toBe(false)
    }
  })

  it('addTaskListMember: the org lookup runs inside the transaction after the lock; a negative answer is 422 and writes nothing', async () => {
    respondWith({ myRole: 'edit', members: [['usr-0', 'owner'], ['usr-1', 'edit']], active: [] })
    await expect(addTaskListMember({ ...base, body: { userId: 'usr-2', role: 'read' } }))
      .rejects.toMatchObject({ status: 422, code: 'INACTIVE_ORG_MEMBER' })
    expect(state.transactions).toBe(1)
    expect(sqls()[0]).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    expect(sqls()[1]).toContain('pg_advisory_xact_lock')
    const lookup = state.calls.findIndex((call) => call.sql.includes('FROM user_orgs'))
    expect(lookup).toBeGreaterThan(1)
    expect(state.calls[lookup].params).toEqual(['org-1', ['usr-2']])
    expect(state.calls[lookup].sql).toContain('uo.is_active = true')
    expect(state.calls[lookup].sql).toContain('u.is_active = true')
    expect(writes()).toEqual([])
    expect(vi.mocked(query)).not.toHaveBeenCalled()
  })

  it('addTaskListMember: an existing member is a no-op whatever the lookup says; a new active member is one INSERT and one event with the target', async () => {
    respondWith({ myRole: 'owner', members: [['usr-1', 'owner'], ['usr-2', 'read']], active: [] })
    await expect(addTaskListMember({ ...base, body: { userId: 'usr-2', role: 'edit' } }))
      .resolves.toEqual({ id: 'tlst_1', members: [{ userId: 'usr-1', role: 'owner' }, { userId: 'usr-2', role: 'read' }] })
    expect(writes()).toEqual([])

    state.calls.length = 0
    respondWith({ myRole: 'owner', members: [['usr-1', 'owner']], active: ['usr-2'] })
    await expect(addTaskListMember({ ...base, body: { userId: 'usr-2', role: 'edit' } }))
      .resolves.toEqual({ id: 'tlst_1', members: [{ userId: 'usr-1', role: 'owner' }, { userId: 'usr-2', role: 'edit' }] })
    const written = state.calls.filter((call) => /^\s*(INSERT|UPDATE|DELETE)/.test(call.sql))
    expect(written).toHaveLength(2)
    expect(written[0].sql).toMatch(/^INSERT INTO task_list_members /)
    expect(written[0].params).toEqual(['tlst_1', 'usr-2', 'edit'])
    expect(written[1].sql).toMatch(/^INSERT INTO task_list_events /)
    expect(written[1].params?.slice(2)).toEqual(['usr-1', 'member_added', JSON.stringify({ targetUserId: 'usr-2' })])
  })

  it('addTaskListMember: the member id is checked before the role ([own-41]); both before the roster and the lookup', async () => {
    respondWith({ myRole: 'edit', members: [['usr-0', 'owner'], ['usr-1', 'edit']], active: ['usr-2'] })
    await expect(addTaskListMember({ ...base, body: { userId: '..', role: 'owner' } }))
      .rejects.toMatchObject({ status: 422, code: 'INVALID_MEMBER' })
    expect(sqls().some((sql) => sql.startsWith('SELECT user_id, role FROM task_list_members'))).toBe(false)
    expect(state.calls.some((c) => c.sql.includes('user_orgs'))).toBe(false)
    state.calls.length = 0
    await expect(addTaskListMember({ ...base, body: { userId: 'usr-2', role: 'owner' } }))
      .rejects.toMatchObject({ status: 422, code: 'INVALID_ROLE' })
    expect(state.calls.some((c) => c.sql.includes('user_orgs'))).toBe(false)
    expect(writes()).toEqual([])
  })

  it('removeTaskListMember: a read member may only name themselves; the path id is checked after that; the roster is read only then', async () => {
    respondWith({ myRole: 'read', members: [['usr-0', 'owner'], ['usr-1', 'read'], ['usr-2', 'read']], active: [] })
    for (const userId of ['usr-2', '..']) {
      state.calls.length = 0
      await expect(removeTaskListMember({ ...base, userId })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(sqls().some((sql) => sql.startsWith('SELECT user_id, role FROM task_list_members'))).toBe(false)
      expect(writes()).toEqual([])
    }
    state.calls.length = 0
    await expect(removeTaskListMember({ ...base, userId: 'usr-1' }))
      .resolves.toEqual({ id: 'tlst_1', members: [{ userId: 'usr-0', role: 'owner' }, { userId: 'usr-2', role: 'read' }] })
    const written = state.calls.filter((call) => /^\s*(INSERT|UPDATE|DELETE)/.test(call.sql))
    expect(written.map((call) => call.sql.split(' ').slice(0, 3).join(' '))).toEqual(['DELETE FROM task_list_members', 'INSERT INTO task_list_events'])
    // The whole statement: one row of this list (M4G4T-01).
    expect(written[0].sql.replace(/\s+/g, ' ').trim()).toBe('DELETE FROM task_list_members WHERE list_id = $1 AND user_id = $2')
    expect(written[0].params).toEqual(['tlst_1', 'usr-1'])
    expect(written[1].params?.slice(2)).toEqual(['usr-1', 'member_removed', JSON.stringify({ targetUserId: 'usr-1' })])
    // An editor naming a malformed id is 422 after the ability check, not 404.
    respondWith({ myRole: 'edit', members: [['usr-0', 'owner'], ['usr-1', 'edit']], active: [] })
    state.calls.length = 0
    await expect(removeTaskListMember({ ...base, userId: '..' })).rejects.toMatchObject({ status: 422, code: 'INVALID_MEMBER' })
    expect(writes()).toEqual([])
  })

  it('transferTaskListOwner: the lookup runs only for a transfer that changes something and before any role update; demote precedes promote', async () => {
    respondWith({ myRole: 'owner', members: [['usr-1', 'owner'], ['usr-2', 'edit']], active: ['usr-2'] })
    await expect(transferTaskListOwner({ ...base, body: { userId: 'usr-2' } }))
      .resolves.toEqual({ id: 'tlst_1', members: [{ userId: 'usr-1', role: 'edit' }, { userId: 'usr-2', role: 'owner' }] })
    const lookup = state.calls.findIndex((call) => call.sql.includes('FROM user_orgs'))
    const written = state.calls.map((call, index) => ({ call, index })).filter(({ call }) => /^\s*(INSERT|UPDATE|DELETE)/.test(call.sql))
    expect(lookup).toBeGreaterThan(1)
    expect(written.map(({ index }) => index > lookup)).toEqual([true, true, true])
    expect(written[0].call.sql).toMatch(/^UPDATE task_list_members SET role = 'edit' /)
    expect(written[0].call.params).toEqual(['tlst_1', 'usr-1'])
    expect(written[1].call.sql).toMatch(/^UPDATE task_list_members SET role = 'owner' /)
    expect(written[1].call.params).toEqual(['tlst_1', 'usr-2'])
    // The whole statements: one row of this list each (M4G4T-01).
    expect(written.slice(0, 2).map(({ call }) => call.sql.replace(/\s+/g, ' ').trim())).toEqual([
      "UPDATE task_list_members SET role = 'edit' WHERE list_id = $1 AND user_id = $2",
      "UPDATE task_list_members SET role = 'owner' WHERE list_id = $1 AND user_id = $2",
    ])
    expect(written[2].call.sql).toMatch(/^INSERT INTO task_list_events /)
    expect(written[2].call.params?.slice(2)).toEqual(['usr-1', 'owner_transferred', JSON.stringify({ targetUserId: 'usr-2' })])

    // The current owner as target: no lookup, nothing written.
    state.calls.length = 0
    await expect(transferTaskListOwner({ ...base, body: { userId: 'usr-1' } }))
      .resolves.toEqual({ id: 'tlst_1', members: [{ userId: 'usr-1', role: 'owner' }, { userId: 'usr-2', role: 'edit' }] })
    expect(state.calls.some((c) => c.sql.includes('user_orgs'))).toBe(false)
    expect(writes()).toEqual([])

    // A target that is not a member: no lookup, nothing written.
    state.calls.length = 0
    await expect(transferTaskListOwner({ ...base, body: { userId: 'usr-9' } }))
      .rejects.toMatchObject({ status: 422, code: 'TARGET_NOT_MEMBER' })
    expect(state.calls.some((c) => c.sql.includes('user_orgs'))).toBe(false)
    expect(writes()).toEqual([])

    // An inactive target: the lookup answers, nothing is written.
    respondWith({ myRole: 'owner', members: [['usr-1', 'owner'], ['usr-2', 'edit']], active: [] })
    state.calls.length = 0
    await expect(transferTaskListOwner({ ...base, body: { userId: 'usr-2' } }))
      .rejects.toMatchObject({ status: 422, code: 'INACTIVE_ORG_MEMBER' })
    expect(writes()).toEqual([])
  })

  it('changeTaskListMemberRole: a target that is not a member is 404 after the body is parsed; the owner is 422; the same role writes nothing', async () => {
    respondWith({ myRole: 'edit', members: [['usr-0', 'owner'], ['usr-1', 'edit'], ['usr-2', 'read']], active: [] })
    await expect(changeTaskListMemberRole({ ...base, userId: 'usr-9', body: { role: 'read' } })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    await expect(changeTaskListMemberRole({ ...base, userId: 'usr-9', body: { role: 'owner' } })).rejects.toMatchObject({ status: 422, code: 'INVALID_ROLE' })
    await expect(changeTaskListMemberRole({ ...base, userId: 'usr-0', body: { role: 'read' } })).rejects.toMatchObject({ status: 422, code: 'OWNER_MUST_TRANSFER' })
    await expect(changeTaskListMemberRole({ ...base, userId: 'usr-2', body: { role: 'read' } }))
      .resolves.toEqual({ id: 'tlst_1', members: [{ userId: 'usr-0', role: 'owner' }, { userId: 'usr-1', role: 'edit' }, { userId: 'usr-2', role: 'read' }] })
    expect(writes()).toEqual([])
    state.calls.length = 0
    await expect(changeTaskListMemberRole({ ...base, userId: 'usr-2', body: { role: 'edit' } }))
      .resolves.toEqual({ id: 'tlst_1', members: [{ userId: 'usr-0', role: 'owner' }, { userId: 'usr-1', role: 'edit' }, { userId: 'usr-2', role: 'edit' }] })
    const written = state.calls.filter((call) => /^\s*(INSERT|UPDATE|DELETE)/.test(call.sql))
    expect(written[0].sql).toMatch(/^UPDATE task_list_members SET role = \$3 /)
    // The whole statement: one row of this list (M4G4T-01).
    expect(written[0].sql.replace(/\s+/g, ' ').trim()).toBe('UPDATE task_list_members SET role = $3 WHERE list_id = $1 AND user_id = $2')
    expect(written[0].params).toEqual(['tlst_1', 'usr-2', 'edit'])
    expect(written[1].params?.slice(2)).toEqual(['usr-1', 'member_role_changed', JSON.stringify({ targetUserId: 'usr-2' })])
  })
})

describe('task list items (M4 PR-3a S7)', () => {
  const base = { orgId: 'org-1', actorId: 'usr-1', listId: 'tlst_1' }

  function listRow(myRole: string | null): Record<string, unknown> {
    return {
      id: 'tlst_1', name: 'n', created_by: 'usr-0', archived_at: null, created_at: new Date(0), updated_at: new Date(0),
      owner_id: 'usr-0', my_role: myRole,
    }
  }

  interface Seed {
    list?: boolean
    myRole: string | null
    task?: { createdBy: string; assignees?: string[]; followers?: string[] }
    holding?: string[]
    memberships?: Array<[string, string]>
  }

  /** Answers the list read, the task read, its role rows and the lists holding it; writes get no rows. */
  function respondWith(seed: Seed): void {
    state.respond = (sql) => {
      if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) return undefined
      if (sql.includes('FROM task_lists WHERE')) return { rows: seed.list === false ? [] : [listRow(seed.myRole)] }
      if (sql.includes('FROM tasks WHERE')) {
        return { rows: seed.task ? [{ created_by: seed.task.createdBy, completion_mode: 'all', status: 'open', parent_id: null, depth: 0, version: 1 }] : [] }
      }
      if (sql.includes('FROM task_assignees')) return { rows: (seed.task?.assignees ?? []).map((user_id) => ({ user_id, completed_at: null })) }
      if (sql.includes('FROM task_followers')) return { rows: (seed.task?.followers ?? []).map((user_id) => ({ user_id })) }
      if (sql.includes('holding_list')) return { rows: (seed.holding ?? []).map((list_id) => ({ list_id })) }
      if (sql.includes('JOIN task_list_members tlm ')) {
        return { rows: (seed.memberships ?? []).map(([list_id, role]) => ({ task_id: 'tsk_1', list_id, role })) }
      }
      return undefined
    }
  }

  function sqls(): string[] {
    return state.calls.map((call) => call.sql.replace(/\s+/g, ' ').trim())
  }

  function written(): Array<{ sql: string; params?: unknown[] }> {
    return state.calls
      .map((call) => ({ sql: call.sql.replace(/\s+/g, ' ').trim(), params: call.params }))
      .filter((call) => /^(INSERT|UPDATE|DELETE)/.test(call.sql))
  }

  beforeEach(() => {
    state.calls.length = 0
    state.transactions = 0
    state.respond = undefined
    vi.mocked(query).mockReset()
    vi.mocked(query).mockImplementation(async () => ({ rows: [] }) as never)
  })

  it('item writes start with READ COMMITTED and the lock; a missing list is 404 before the body or the task is looked at; nothing written', async () => {
    respondWith({ list: false, myRole: null })
    const calls = [
      () => addTaskToList({ ...base, body: { taskId: '' } }),
      () => removeTaskFromList({ ...base, taskId: 'tsk_1' }),
    ]
    for (const call of calls) {
      state.calls.length = 0
      await expect(call()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(sqls()[0]).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      expect(sqls()[1]).toContain('pg_advisory_xact_lock')
      expect(sqls().some((sql) => sql.includes('FROM tasks WHERE'))).toBe(false)
      expect(written()).toEqual([])
    }
  })

  it('list and task ids that cannot be stored are 404 and no statement carries them', async () => {
    respondWith({ myRole: 'edit', task: { createdBy: 'usr-1' } })
    for (const bad of ['tlst_\u0000', 'tlst a', '清单', '']) {
      state.calls.length = 0
      vi.mocked(query).mockClear()
      const calls = [
        listTaskListItems({ ...base, listId: bad, query: {} }),
        addTaskToList({ ...base, listId: bad, body: { taskId: 'tsk_1' } }),
        removeTaskFromList({ ...base, listId: bad, taskId: 'tsk_1' }),
        removeTaskFromList({ ...base, taskId: bad }),
      ]
      for (const call of calls) await expect(call).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(state.calls.some((call) => (call.params ?? []).includes(bad))).toBe(false)
      expect(vi.mocked(query).mock.calls.some((call) => ((call[1] ?? []) as unknown[]).includes(bad))).toBe(false)
      expect(written()).toEqual([])
    }
  })

  it('addTaskToList: a member without add_item is 404 before the body; an editor with a bad taskId is 422 INVALID_TASK before the task is read', async () => {
    respondWith({ myRole: 'read', task: { createdBy: 'usr-1' } })
    await expect(addTaskToList({ ...base, body: { taskId: 7 } })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(sqls().some((sql) => sql.includes('FROM tasks WHERE'))).toBe(false)
    respondWith({ myRole: 'edit', task: { createdBy: 'usr-1' } })
    for (const body of [{}, { taskId: '' }, { taskId: 7 }, { taskId: ['tsk_1'] }, { taskId: 'tsk\u0000' }, { taskId: 'tsk 1' }, { taskId: '任务' }, [{ taskId: 'tsk_1' }]]) {
      state.calls.length = 0
      await expect(addTaskToList({ ...base, body })).rejects.toMatchObject({ status: 422, code: 'INVALID_TASK' })
      expect(sqls().some((sql) => sql.includes('FROM tasks WHERE'))).toBe(false)
      expect(written()).toEqual([])
    }
  })

  it('addTaskToList: direct roles only, list identity is never read; the no-op and the quota come after the task side; a new item is one INSERT and two events', async () => {
    // An edit member who holds the task only through a list: refused before the holding lists are read.
    respondWith({ myRole: 'edit', task: { createdBy: 'usr-0', followers: ['usr-1'] }, holding: ['tlst_1'], memberships: [['tlst_1', 'edit']] })
    await expect(addTaskToList({ ...base, body: { taskId: 'tsk_1' } })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(sqls().some((sql) => sql.includes('JOIN task_list_members tlm '))).toBe(false)
    expect(sqls().some((sql) => sql.includes('holding_list'))).toBe(false)
    expect(written()).toEqual([])

    // The creator: already in the list is the no-op; at the quota it is 422 LIMIT.
    respondWith({ myRole: 'edit', task: { createdBy: 'usr-1' }, holding: ['tlst_1'] })
    state.calls.length = 0
    await expect(addTaskToList({ ...base, body: { taskId: 'tsk_1' } })).resolves.toEqual({ listId: 'tlst_1', taskId: 'tsk_1' })
    expect(written()).toEqual([])
    respondWith({ myRole: 'edit', task: { createdBy: 'usr-1' }, holding: Array.from({ length: 10 }, (_, i) => `tlst_q${i}`) })
    state.calls.length = 0
    await expect(addTaskToList({ ...base, body: { taskId: 'tsk_1' } })).rejects.toMatchObject({ status: 422, code: 'LIMIT' })
    expect(written()).toEqual([])

    // An assignee adds it: the item row, then item_added, then list_added, both copying the item's instant.
    respondWith({ myRole: 'edit', task: { createdBy: 'usr-0', assignees: ['usr-1'] }, holding: [] })
    state.calls.length = 0
    await expect(addTaskToList({ ...base, body: { taskId: 'tsk_1' } })).resolves.toEqual({ listId: 'tlst_1', taskId: 'tsk_1' })
    const writes = written()
    expect(writes.map((call) => call.sql.split(' ').slice(0, 3).join(' '))).toEqual([
      'INSERT INTO task_list_items', 'INSERT INTO task_list_events', 'INSERT INTO task_events',
    ])
    expect(writes[0].params).toEqual(['tlst_1', 'tsk_1', 'org-1'])
    expect(writes[0].sql).toContain('clock_timestamp()')
    expect(writes[1].params?.slice(1)).toEqual(['tlst_1', 'usr-1', 'item_added', JSON.stringify({ taskId: 'tsk_1' }), 'tsk_1'])
    expect(writes[1].sql).toContain('created_at FROM task_list_items')
    expect(writes[2].params?.slice(1)).toEqual(['tsk_1', 'usr-1', 'list_added', JSON.stringify({ listId: 'tlst_1' }), 'tlst_1'])
    expect(writes[2].sql).toContain('created_at FROM task_list_items')
  })

  it('removeTaskFromList: neither way in is the 404 after the reads; the creator way needs the item; a member who edits the task gets the no-op; a removal is two deletes and two events sharing one instant', async () => {
    for (const seed of [
      { myRole: null, task: { createdBy: 'usr-0' }, holding: ['tlst_1'] },
      { myRole: null, task: { createdBy: 'usr-1' }, holding: [] },
      { myRole: 'read', task: { createdBy: 'usr-0' }, holding: ['tlst_1'], memberships: [['tlst_1', 'read']] as Array<[string, string]> },
      { myRole: 'edit', task: { createdBy: 'usr-0' }, holding: [] },
    ]) {
      respondWith(seed)
      state.calls.length = 0
      await expect(removeTaskFromList({ ...base, taskId: 'tsk_1' })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(written()).toEqual([])
    }

    respondWith({ myRole: 'edit', task: { createdBy: 'usr-0', assignees: ['usr-1'] }, holding: [] })
    state.calls.length = 0
    await expect(removeTaskFromList({ ...base, taskId: 'tsk_1' })).resolves.toEqual({ listId: 'tlst_1', taskId: 'tsk_1' })
    expect(written()).toEqual([])

    // The creator, not a member, removes it.
    respondWith({ myRole: null, task: { createdBy: 'usr-1' }, holding: ['tlst_1', 'tlst_2'] })
    state.calls.length = 0
    await expect(removeTaskFromList({ ...base, taskId: 'tsk_1' })).resolves.toEqual({ listId: 'tlst_1', taskId: 'tsk_1' })
    const writes = written()
    expect(writes.map((call) => call.sql.split(' ').slice(0, 3).join(' '))).toEqual([
      'DELETE FROM task_list_items', 'DELETE FROM task_group_items', 'INSERT INTO task_list_events', 'INSERT INTO task_events',
    ])
    expect(writes[0].params).toEqual(['tlst_1', 'tsk_1'])
    expect(writes[1].sql).toContain('g.list_id = $1')
    expect(writes[1].params).toEqual(['tlst_1', 'tsk_1'])
    // The whole statements: this task's item of this list, and its placements in this list's groups (M4G4T-02).
    expect(writes.slice(0, 2).map((call) => call.sql)).toEqual([
      'DELETE FROM task_list_items WHERE list_id = $1 AND task_id = $2',
      'DELETE FROM task_group_items gi USING task_groups g WHERE gi.group_id = g.id AND g.list_id = $1 AND gi.task_id = $2',
    ])
    expect(writes[2].sql).toContain('clock_timestamp()')
    expect(writes[2].params?.slice(1)).toEqual(['tlst_1', 'usr-1', 'item_removed', JSON.stringify({ taskId: 'tsk_1' })])
    expect(writes[3].sql).toContain('occurred_at FROM task_list_events WHERE id = $6')
    expect(writes[3].params?.slice(1)).toEqual(['tsk_1', 'usr-1', 'list_removed', JSON.stringify({ listId: 'tlst_1' }), writes[2].params?.[0]])
  })

  it('listTaskListItems: a non-member is 404 before the page; a member with a bad page is 422; the read is the in-list condition in the task page order', async () => {
    respondWith({ myRole: null })
    await expect(listTaskListItems({ ...base, query: { limit: '0' } })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(state.calls).toHaveLength(2)
    state.calls.length = 0
    respondWith({ myRole: 'read' })
    await expect(listTaskListItems({ ...base, query: { limit: '0' } })).rejects.toMatchObject({ status: 422, code: 'INVALID_LIMIT' })
    expect(state.calls).toHaveLength(2)
    state.calls.length = 0
    state.transactions = 0
    state.respond = (sql) => {
      if (sql.includes('FROM task_lists WHERE')) return { rows: [listRow('read')] }
      if (sql.startsWith('SELECT count(*)')) return { rows: [{ n: '1' }] }
    }
    await expect(listTaskListItems({ ...base, query: { limit: '2', offset: '1' } })).resolves.toEqual({ items: [], total: 1, nextCursor: null })
    expect(query).not.toHaveBeenCalled()
    expect(state.transactions).toBe(1)
    const statements = sqls()
    expect(statements).toHaveLength(4)
    expect(statements[0]).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    expect(statements[1]).toContain('FROM task_lists WHERE')
    expect(state.calls[1].params).toEqual(['tlst_1', 'org-1', 'usr-1'])
    const columns = statements[2].split(', (SELECT json_build_object(')[0]
    expect(columns).toBe('SELECT id, title, status, completion_mode, created_by, due_at, due_date::text AS due_date, due_time::text AS due_time, time_zone')
    expect(statements[2]).toContain(`AS subtask_progress, to_char(tasks.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_updated_at`)
    expect(statements[2]).toContain('child.created_by = $3')
    expect(statements[3]).toBe(`SELECT count(*)::text AS n FROM tasks WHERE ${statements[2].split(' FROM tasks WHERE ')[1].split(' ORDER BY ')[0]}`)
    expect(state.calls[3].params).toEqual(['tlst_1', 'org-1'])
    const read = { sql: statements[2], params: state.calls[2].params }
    expect(read.sql).toContain('EXISTS (SELECT 1 FROM task_list_items tli WHERE tli.task_id = tasks.id AND tli.list_id = $1)')
    expect(read.sql).toContain('ORDER BY tasks.updated_at DESC, tasks.id DESC LIMIT $4 OFFSET $5')
    expect(read.params).toEqual(['tlst_1', 'org-1', 'usr-1', 3, 1])

    state.calls.length = 0
    await listTasksPage({ orgId: base.orgId, actorId: base.actorId, view: 'created' })
    expect(sqls()[1].split(', (SELECT json_build_object(')[0]).toBe(`${columns}, completed_at`)
    expect(sqls()[1]).toContain('child.created_by = $1')
  })
})

describe('task groups (M4 PR-3a S8)', () => {
  const base = { orgId: 'org-1', actorId: 'usr-1', listId: 'tlst_1' }

  function listRow(myRole: string | null): Record<string, unknown> {
    return {
      id: 'tlst_1', name: 'n', created_by: 'usr-0', archived_at: null, created_at: new Date(0), updated_at: new Date(0),
      owner_id: 'usr-0', my_role: myRole,
    }
  }

  interface Seed {
    list?: boolean
    myRole?: string | null
    groups?: Array<{ id: string; name?: string; position: number; is_default: boolean }>
    visibleTask?: boolean
    taskGroups?: string[]
    groupRows?: Array<{ task_id: string; visible: boolean }>
  }

  /** Answers the list, the container's groups, the task's visibility, the groups holding it and the
   * target group's rows; writes get no rows. */
  function respondWith(seed: Seed): void {
    state.respond = (sql) => {
      if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) return undefined
      if (sql.includes('FROM task_lists WHERE')) return { rows: seed.list === false ? [] : [listRow(seed.myRole ?? null)] }
      if (sql.includes('SELECT tasks.id FROM tasks WHERE')) return { rows: seed.visibleTask ? [{ id: 'tsk_1' }] : [] }
      if (sql.includes('SELECT task_group_items.group_id FROM task_group_items')) return { rows: (seed.taskGroups ?? []).map((group_id) => ({ group_id })) }
      if (sql.includes(') AS visible')) return { rows: seed.groupRows ?? [] }
      if (sql.includes('FROM task_groups WHERE')) return { rows: (seed.groups ?? []).map((group) => ({ name: 'g', ...group })) }
      return undefined
    }
  }

  function sqls(): string[] {
    return state.calls.map((call) => call.sql.replace(/\s+/g, ' ').trim())
  }

  function written(): Array<{ sql: string; params?: unknown[] }> {
    return state.calls
      .map((call) => ({ sql: call.sql.replace(/\s+/g, ' ').trim(), params: call.params }))
      .filter((call) => /^(INSERT|UPDATE|DELETE)/.test(call.sql))
  }

  const DEFAULT = { id: 'tgrp_d', position: 0, is_default: true }
  const A = { id: 'tgrp_a', position: 1, is_default: false }
  const B = { id: 'tgrp_b', position: 2, is_default: false }

  beforeEach(() => {
    state.calls.length = 0
    state.transactions = 0
    state.respond = undefined
    vi.mocked(query).mockReset()
    vi.mocked(query).mockImplementation(async () => ({ rows: [] }) as never)
  })

  it('every group write starts with READ COMMITTED and the org\'s structure lock; a missing list is 404 before the body, the group or the task is looked at; nothing written', async () => {
    respondWith({ list: false, groups: [DEFAULT, A], visibleTask: true })
    const calls = [
      () => createTaskListGroup({ ...base, body: { name: '' } }),
      () => renameTaskListGroup({ ...base, groupId: 'tgrp_a', body: {} }),
      () => deleteTaskListGroup({ ...base, groupId: 'tgrp_a' }),
      () => placeTaskInListGroup({ ...base, taskId: 'tsk_1', body: {} }),
    ]
    for (const call of calls) {
      state.calls.length = 0
      await expect(call()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(sqls()[0]).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      expect(sqls()[1]).toContain('pg_advisory_xact_lock')
      expect(state.calls[1].params).toEqual(['task-structure:org-1'])
      expect(sqls().slice(2).every((sql) => sql.includes('FROM task_lists WHERE'))).toBe(true)
      expect(written()).toEqual([])
    }
    // The personal writes take the same org lock: the key is the org's, never the caller's.
    const personal = { orgId: 'org-1', actorId: 'usr-1' }
    for (const call of [
      () => createUserTaskGroup({ ...personal, body: { name: '我的' } }),
      () => renameUserTaskGroup({ ...personal, groupId: 'tgrp_a', body: { name: '改名' } }),
      () => deleteUserTaskGroup({ ...personal, groupId: 'tgrp_a' }),
      () => placeTaskInUserGroup({ ...personal, taskId: 'tsk_1', body: { groupId: null, position: 0 } }),
    ]) {
      state.calls.length = 0
      await call()
      expect(sqls()[0]).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      expect(sqls()[1]).toContain('pg_advisory_xact_lock')
      expect(state.calls[1].params).toEqual(['task-structure:org-1'])
    }
  })

  it('a read member is 404 on every list-scope group write before the body; an edit member\'s bad name is 422 only after the group is found', async () => {
    respondWith({ myRole: 'read', groups: [DEFAULT, A], visibleTask: true })
    for (const call of [
      () => createTaskListGroup({ ...base, body: { name: 'ok' } }),
      () => renameTaskListGroup({ ...base, groupId: 'tgrp_a', body: { name: 'ok' } }),
      () => deleteTaskListGroup({ ...base, groupId: 'tgrp_a' }),
      () => placeTaskInListGroup({ ...base, taskId: 'tsk_1', body: { groupId: null, position: 0 } }),
    ]) {
      state.calls.length = 0
      await expect(call()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(sqls().some((sql) => sql.includes('FROM task_groups WHERE') || sql.includes('FROM tasks WHERE'))).toBe(false)
      expect(written()).toEqual([])
    }
    respondWith({ myRole: 'edit', groups: [DEFAULT, A] })
    await expect(renameTaskListGroup({ ...base, groupId: 'tgrp_missing', body: { name: '' } })).rejects.toMatchObject({ status: 404 })
    await expect(renameTaskListGroup({ ...base, groupId: 'tgrp_a', body: { name: '' } })).rejects.toMatchObject({ status: 422, code: 'INVALID_NAME' })
    await expect(createTaskListGroup({ ...base, body: { name: 'a'.repeat(101) } })).rejects.toMatchObject({ status: 422, code: 'NAME_TOO_LONG' })
    expect(written()).toEqual([])
  })

  it('createUserTaskGroup checks the name before a transaction opens', async () => {
    for (const body of [{}, { name: ' ' }, { name: 'x\u0000' }, { name: 7 }, null]) {
      await expect(createUserTaskGroup({ orgId: 'org-1', actorId: 'usr-1', body })).rejects.toMatchObject({ status: 422, code: 'INVALID_NAME' })
    }
    expect(state.transactions).toBe(0)
  })

  it('ids that cannot be stored are 404 and no statement carries them', async () => {
    respondWith({ myRole: 'owner', groups: [DEFAULT, A], visibleTask: true })
    for (const bad of ['tgrp_\u0000', 'tgrp a', '分组', '']) {
      state.calls.length = 0
      vi.mocked(query).mockClear()
      const calls = [
        listTaskListGroups({ ...base, listId: bad, query: {} }),
        listTaskListGroupItems({ ...base, listId: bad, query: {} }),
        createTaskListGroup({ ...base, listId: bad, body: { name: 'n' } }),
        renameTaskListGroup({ ...base, groupId: bad, body: { name: 'n' } }),
        deleteTaskListGroup({ ...base, groupId: bad }),
        placeTaskInListGroup({ ...base, taskId: bad, body: { groupId: null, position: 0 } }),
        renameUserTaskGroup({ orgId: 'org-1', actorId: 'usr-1', groupId: bad, body: { name: 'n' } }),
        deleteUserTaskGroup({ orgId: 'org-1', actorId: 'usr-1', groupId: bad }),
        placeTaskInUserGroup({ orgId: 'org-1', actorId: 'usr-1', taskId: bad, body: { groupId: null, position: 0 } }),
      ]
      for (const call of calls) await expect(call).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(state.calls.some((call) => (call.params ?? []).includes(bad))).toBe(false)
      expect(vi.mocked(query).mock.calls.some((call) => ((call[1] ?? []) as unknown[]).includes(bad))).toBe(false)
      expect(written()).toEqual([])
    }
  })

  it('placeTask: the task comes before the body; groupId before position; a group outside the container is INVALID_GROUP before any row of it is read', async () => {
    respondWith({ myRole: 'edit', groups: [DEFAULT, A], visibleTask: false })
    await expect(placeTaskInListGroup({ ...base, taskId: 'tsk_1', body: { groupId: 7, position: 'x' } })).rejects.toMatchObject({ status: 404 })
    respondWith({ myRole: 'edit', groups: [DEFAULT, A], visibleTask: true })
    state.calls.length = 0
    await expect(placeTaskInListGroup({ ...base, taskId: 'tsk_1', body: { groupId: 7, position: 'x' } })).rejects.toMatchObject({ status: 422, code: 'INVALID_GROUP' })
    expect(sqls().some((sql) => sql.includes('FROM task_group_items'))).toBe(false)
    state.calls.length = 0
    await expect(placeTaskInListGroup({ ...base, taskId: 'tsk_1', body: { groupId: 'tgrp_other', position: 0 } })).rejects.toMatchObject({ status: 422, code: 'INVALID_GROUP' })
    expect(sqls().some((sql) => sql.includes('FROM task_group_items'))).toBe(false)
    state.calls.length = 0
    await expect(placeTaskInListGroup({ ...base, taskId: 'tsk_1', body: { groupId: 'tgrp_a', position: 1 } })).rejects.toMatchObject({ status: 422, code: 'INVALID_POSITION' })
    expect(written()).toEqual([])
    // The task check binds the container's visible set: the list's items in the org.
    const check = sqls().find((sql) => sql.startsWith('SELECT tasks.id FROM tasks WHERE'))
    expect(check).toContain('EXISTS (SELECT 1 FROM task_list_items tli WHERE tli.task_id = tasks.id AND tli.list_id = $1)')
    expect(check).toContain('AND tasks.id = $3')
  })

  it('placeTask (list): a move writes the container-scoped delete, the new row at one clock reading, the target positions and group_changed copying the new row; the same visible order writes nothing', async () => {
    respondWith({
      myRole: 'edit', groups: [DEFAULT, A, B], visibleTask: true, taskGroups: ['tgrp_a'],
      groupRows: [{ task_id: 'tsk_x', visible: true }, { task_id: 'tsk_h', visible: false }, { task_id: 'tsk_y', visible: true }],
    })
    await expect(placeTaskInListGroup({ ...base, taskId: 'tsk_1', body: { groupId: 'tgrp_b', position: 1 } }))
      .resolves.toEqual({ taskId: 'tsk_1', groupId: 'tgrp_b', position: 1 })
    const writes = written()
    expect(writes.map((call) => call.sql.split(' ').slice(0, 3).join(' '))).toEqual([
      'DELETE FROM task_group_items', 'INSERT INTO task_group_items', 'UPDATE task_group_items SET', 'INSERT INTO task_events',
    ])
    expect(writes[0].sql).toContain("(task_groups.org_id = $2) AND task_groups.scope = 'list' AND task_groups.list_id = $1")
    expect(writes[0].sql).toContain('task_group_items.task_id = $3 AND task_group_items.group_id <> $4')
    expect(writes[0].params).toEqual(['tlst_1', 'org-1', 'tsk_1', 'tgrp_b'])
    expect(writes[1].sql).toContain('clock_timestamp()')
    expect(writes[1].params).toEqual(['tgrp_b', 'tsk_1', 'org-1', 1])
    expect(writes[2].params).toEqual(['tgrp_b', ['tsk_x', 'tsk_1', 'tsk_y', 'tsk_h'], [0, 1, 2, 3]])
    expect(writes[3].sql).toContain('created_at FROM task_group_items WHERE group_id = $6 AND task_id = $2')
    expect(writes[3].params?.slice(1)).toEqual([
      'tsk_1', 'usr-1', 'group_changed', JSON.stringify({ listId: 'tlst_1', fromGroupId: 'tgrp_a', toGroupId: 'tgrp_b' }), 'tgrp_b',
    ])

    respondWith({
      myRole: 'edit', groups: [DEFAULT, A], visibleTask: true, taskGroups: ['tgrp_a'],
      groupRows: [{ task_id: 'tsk_1', visible: true }, { task_id: 'tsk_h', visible: false }, { task_id: 'tsk_y', visible: true }],
    })
    state.calls.length = 0
    await expect(placeTaskInListGroup({ ...base, taskId: 'tsk_1', body: { groupId: 'tgrp_a', position: 0 } }))
      .resolves.toEqual({ taskId: 'tsk_1', groupId: 'tgrp_a', position: 0 })
    expect(written()).toEqual([])
  })

  it('placeTask (user): the first write lands the default group, the placement copies its instant, and nothing is an event', async () => {
    respondWith({ groups: [], visibleTask: true })
    const placed = await placeTaskInUserGroup({ orgId: 'org-1', actorId: 'usr-1', taskId: 'tsk_1', body: { groupId: null, position: 0 } })
    expect(placed).toEqual({ taskId: 'tsk_1', groupId: expect.stringMatching(/^tgrp_/), position: 0 })
    const writes = written()
    expect(writes.map((call) => call.sql.split(' ').slice(0, 3).join(' '))).toEqual([
      'INSERT INTO task_groups', 'DELETE FROM task_group_items', 'INSERT INTO task_group_items', 'UPDATE task_group_items SET',
    ])
    expect(writes[0].params).toEqual([placed.groupId, 'org-1', 'user', null, 'usr-1', '默认分组', 0, true])
    expect(writes[0].sql).toContain('clock_timestamp()')
    expect(writes[1].sql).toContain("(task_groups.org_id = $2) AND task_groups.scope = 'user' AND task_groups.user_id = $1")
    expect(writes[2].sql).toContain('src.created_at FROM task_groups AS src WHERE src.id = $5')
    expect(writes[2].params).toEqual([placed.groupId, 'tsk_1', 'org-1', 0, placed.groupId])
    // The task check binds the user's assigned arm in the org.
    const check = sqls().find((sql) => sql.startsWith('SELECT tasks.id FROM tasks WHERE'))
    expect(check).toContain('EXISTS (SELECT 1 FROM task_assignees ta WHERE ta.task_id = tasks.id AND ta.user_id = $1)')
  })

  it('createGroup: the next position is the count, the default counts before its row exists; group_created copies the group row; a list-scope row binds the list', async () => {
    respondWith({ myRole: 'edit', groups: [DEFAULT, A] })
    const created = await createTaskListGroup({ ...base, body: { name: ' 新 ' } })
    expect(created).toEqual({ id: expect.stringMatching(/^tgrp_/), scope: 'list', name: '新', position: 2, isDefault: false })
    const writes = written()
    expect(writes.map((call) => call.sql.split(' ').slice(0, 3).join(' '))).toEqual(['INSERT INTO task_groups', 'INSERT INTO task_list_events'])
    expect(writes[0].params).toEqual([created.id, 'org-1', 'list', 'tlst_1', null, '新', 2, false])
    expect(writes[1].sql).toContain('updated_at FROM task_groups WHERE id = $6 AND list_id = $2')
    expect(writes[1].params?.slice(1)).toEqual(['tlst_1', 'usr-1', 'group_created', JSON.stringify({ groupId: created.id }), created.id])

    respondWith({ groups: [] })
    state.calls.length = 0
    const mine = await createUserTaskGroup({ orgId: 'org-1', actorId: 'usr-1', body: { name: '我的' } })
    expect(mine.position).toBe(1)
    const userWrites = written()
    expect(userWrites.map((call) => call.sql.split(' ').slice(0, 3).join(' '))).toEqual(['INSERT INTO task_groups', 'INSERT INTO task_groups'])
    expect(userWrites[0].params?.slice(1)).toEqual(['org-1', 'user', null, 'usr-1', '默认分组', 0, true])
    expect(userWrites[1].sql).toContain('FROM task_groups AS src WHERE src.id = $9')
    expect(userWrites[1].params?.[8]).toBe(userWrites[0].params?.[0])

    respondWith({ groups: Array.from({ length: 49 }, (_, i) => ({ id: `tgrp_${i}`, position: i, is_default: false })) })
    state.calls.length = 0
    await expect(createUserTaskGroup({ orgId: 'org-1', actorId: 'usr-1', body: { name: '满' } })).rejects.toMatchObject({ status: 422, code: 'LIMIT' })
    expect(written()).toEqual([])
  })

  it('deleteGroup: the default is 422 before anything is written; a delete renumbers only the groups after it and writes group_deleted at a clock reading', async () => {
    respondWith({ myRole: 'edit', groups: [DEFAULT, A, B] })
    await expect(deleteTaskListGroup({ ...base, groupId: 'tgrp_d' })).rejects.toMatchObject({ status: 422, code: 'IS_DEFAULT' })
    expect(written()).toEqual([])
    state.calls.length = 0
    await expect(deleteTaskListGroup({ ...base, groupId: 'tgrp_a' })).resolves.toEqual({ id: 'tgrp_a', deleted: true, reassignedTo: 'tgrp_d' })
    const writes = written()
    expect(writes.map((call) => call.sql.split(' ').slice(0, 3).join(' '))).toEqual([
      'DELETE FROM task_groups', 'UPDATE task_groups SET', 'INSERT INTO task_list_events',
    ])
    expect(writes[0].params).toEqual(['tgrp_a'])
    expect(writes[1].params).toEqual([['tgrp_b'], [1]])
    expect(writes[2].sql).toContain('clock_timestamp()')
    expect(writes[2].params?.slice(1)).toEqual(['tlst_1', 'usr-1', 'group_deleted', JSON.stringify({ groupId: 'tgrp_a' })])
    // A container with groups but no default row is a broken invariant, not a 4xx.
    respondWith({ groups: [A] })
    await expect(deleteUserTaskGroup({ orgId: 'org-1', actorId: 'usr-1', groupId: 'tgrp_a' })).rejects.toThrow('without a default group')
  })

  it.each([
    ['groups', listTaskListGroups, 'SELECT task_groups.id'],
    ['placements', listTaskListGroupItems, 'SELECT placement.group_id'],
  ] as const)('list %s reads membership, rows and count on the same snapshot', async (kind, list, projection) => {
    const input = { ...base, query: { limit: '0' } }
    respondWith({ myRole: null })
    await expect(list(input)).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(state.calls).toHaveLength(2)
    state.calls.length = 0
    respondWith({ myRole: 'read' })
    await expect(list(input)).rejects.toMatchObject({ status: 422, code: 'INVALID_LIMIT' })
    expect(state.calls).toHaveLength(2)
    state.calls.length = 0
    state.transactions = 0
    state.respond = (sql) => {
      if (sql.includes('FROM task_lists WHERE')) return { rows: [listRow('read')] }
      if (sql.startsWith('SELECT count(*)')) return { rows: [{ n: '1' }] }
    }
    await expect(list({ ...base, query: { limit: '2', offset: '1' } })).resolves.toEqual({ items: [], total: 1 })
    expect(query).not.toHaveBeenCalled()
    expect(state.transactions).toBe(1)
    const [isolation, membership, read, count] = sqls()
    expect(state.calls).toHaveLength(4)
    expect(isolation).toBe('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    expect(membership).toContain('FROM task_lists WHERE')
    expect(read.startsWith(projection)).toBe(true)
    expect(count.startsWith('SELECT count(*)')).toBe(true)
    expect(state.calls.map((call) => call.params)).toEqual([
      undefined, ['tlst_1', 'org-1', 'usr-1'], ['tlst_1', 'org-1', 2, 1], ['tlst_1', 'org-1'],
    ])
    if (kind === 'placements') {
      expect(read).toContain('row_number() OVER (PARTITION BY task_group_items.group_id ORDER BY task_group_items.position, task_group_items.task_id COLLATE "C")')
      expect(read).toContain(') AS placement ORDER BY placement.group_id COLLATE "C", placement.position LIMIT $3 OFFSET $4')
    }
  })

  it('pages personal groups including their synthetic default and reads personal placements', async () => {
    await expect(listUserTaskGroups({ orgId: 'org-1', actorId: 'usr-1', query: { offset: '1' } })).resolves.toEqual({ items: [], total: 1 })
    await expect(listUserTaskGroups({ orgId: 'org-1', actorId: 'usr-1', query: {} })).resolves.toEqual({
      items: [{ id: null, scope: 'user', name: '默认分组', position: 0, isDefault: true }], total: 1,
    })
    vi.mocked(query).mockClear()
    await expect(listUserTaskGroupItems({ orgId: 'org-1', actorId: 'usr-1', query: { limit: '1' } })).resolves.toEqual({ items: [], total: 0 })
    const mine = vi.mocked(query).mock.calls.map((call) => String(call[0]).replace(/\s+/g, ' '))
    expect(mine.some((sql) => sql.includes("task_groups.scope = 'user' AND task_groups.user_id = $1") && sql.includes('ta.user_id = $1'))).toBe(true)
    expect(state.transactions).toBe(0)
  })

  it('reads: the personal read honours limit and offset over more groups than the limit (RULED(2026-10-07): [R15])', async () => {
    const rows = [
      { id: 'tgrp_d', name: '默认分组', position: 0, is_default: true },
      { id: 'tgrp_a', name: '本周', position: 1, is_default: false },
      { id: 'tgrp_b', name: '下周', position: 2, is_default: false },
    ]
    vi.mocked(query).mockImplementation(
      (async (sql: string) => ({ rows: sql.includes('FROM task_groups WHERE') ? rows : [] })) as never,
    )
    const view = (row: (typeof rows)[number]) => ({ id: row.id, scope: 'user', name: row.name, position: row.position, isDefault: row.is_default })
    const read = (query: Record<string, string>) => listUserTaskGroups({ orgId: 'org-1', actorId: 'usr-1', query })
    await expect(read({ limit: '2' })).resolves.toEqual({ items: rows.slice(0, 2).map(view), total: 3 })
    await expect(read({ limit: '2', offset: '2' })).resolves.toEqual({ items: rows.slice(2).map(view), total: 3 })
    await expect(read({ limit: '1', offset: '1' })).resolves.toEqual({ items: [view(rows[1])], total: 3 })
  })
})

// RULED(2026-10-07): [own-53]: adding or removing an assignee or a follower takes a
// direct role on the task (creator or assignee); the check runs under the lock, before the request
// body or the path user id, and reads no list identity.
describe('task member writes (M4 PR-3a, [own-53])', () => {
  const base = { orgId: 'org-1', actorId: 'usr-1', taskId: 'tsk_1' }

  interface MemberSeed {
    createdBy: string
    assignees?: string[]
    followers?: string[]
    memberships?: Array<[string, string]>
    /** Users the org lookup ([R17] [N2], S9) answers as active members. */
    active?: string[]
    /** Task access for a new assignee (task-member-access.ts). */
    admins?: string[]
    usable?: string[]
  }

  /** Answers the task read, its assignee and follower rows, the caller's list identity, the org
   * lookup and the task access reads; writes get no rows. */
  function respondWith(seed: MemberSeed): void {
    state.respond = (sql, params) => {
      if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) return undefined
      if (sql.includes('FROM tasks WHERE')) {
        return { rows: [{ created_by: seed.createdBy, completion_mode: 'all', status: 'open', parent_id: null, depth: 0, version: 1 }] }
      }
      if (sql.includes('FROM task_assignees')) return { rows: (seed.assignees ?? []).map((user_id) => ({ user_id, completed_at: null })) }
      if (sql.includes('FROM task_followers')) return { rows: (seed.followers ?? []).map((user_id) => ({ user_id })) }
      if (sql.includes('JOIN task_list_members tlm ')) {
        return { rows: (seed.memberships ?? []).map(([list_id, role]) => ({ task_id: 'tsk_1', list_id, role })) }
      }
      if (sql.includes('FROM user_orgs')) {
        const asked = (params?.[1] ?? []) as string[]
        return { rows: (seed.active ?? []).filter((user_id) => asked.includes(user_id)).map((user_id) => ({ user_id })) }
      }
      return answerTaskAccess(sql, params, seed)
    }
  }

  function sqls(): string[] {
    return state.calls.map((call) => call.sql.replace(/\s+/g, ' ').trim())
  }

  function written(): string[] {
    return sqls().filter((sql) => /^(INSERT|UPDATE|DELETE)/.test(sql))
  }

  beforeEach(() => {
    state.calls.length = 0
    state.transactions = 0
    state.respond = undefined
  })

  it('a caller whose `edit` comes only from a list is the 404 on all five writes, whatever the body or the path user id; the decision reads no list identity and nothing is written', async () => {
    respondWith({ createdBy: 'usr-0', assignees: ['usr-2'], followers: ['usr-3'], memberships: [['tlst_1', 'edit']] })
    const calls = [
      () => addAssignee({ ...base, body: { userId: 'usr-1' } }),
      () => addAssignee({ ...base, body: { userId: '..' } }),
      () => removeAssignee({ ...base, userId: 'usr-2' }),
      () => removeAssignee({ ...base, userId: '..' }),
      () => replaceAssignee({ ...base, userId: 'usr-2', body: { userId: 'usr-1' } }),
      () => replaceAssignee({ ...base, userId: '..', body: {} }),
      () => addFollower({ ...base, body: { userId: 'usr-1' } }),
      () => addFollower({ ...base, body: { userId: 7 } }),
      () => removeFollower({ ...base, userId: 'usr-3' }),
      () => removeFollower({ ...base, userId: '..' }),
    ]
    for (const call of calls) {
      state.calls.length = 0
      await expect(call()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(sqls()[0]).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      expect(sqls()[1]).toContain('pg_advisory_xact_lock')
      expect(sqls().some((sql) => sql.includes('task_list_members'))).toBe(false)
      expect(written()).toEqual([])
    }
  })

  it('a follower is the 404 on the four writes too (it leaves through leave); the creator and an assignee pass, with the body checked only after the role', async () => {
    respondWith({ createdBy: 'usr-0', followers: ['usr-1'] })
    for (const call of [
      () => addAssignee({ ...base, body: { userId: 'usr-2' } }),
      () => removeFollower({ ...base, userId: 'usr-1' }),
    ]) {
      state.calls.length = 0
      await expect(call()).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
      expect(written()).toEqual([])
    }
    state.calls.length = 0
    await expect(leaveTask(base)).resolves.toEqual({ id: 'tsk_1', followers: [] })
    expect(written().map((sql) => sql.split(' ').slice(0, 3).join(' '))).toEqual(['DELETE FROM task_followers', 'INSERT INTO task_events'])

    // The creator: a malformed id is 422 once the role allows the write; a new assignee is one row and one event.
    respondWith({ createdBy: 'usr-1', active: ['usr-2'], admins: ['usr-2'] })
    state.calls.length = 0
    await expect(addAssignee({ ...base, body: { userId: '..' } })).rejects.toMatchObject({ status: 422, code: 'INVALID_ASSIGNEES' })
    expect(written()).toEqual([])
    state.calls.length = 0
    await expect(addAssignee({ ...base, body: { userId: 'usr-2' } }))
      .resolves.toEqual({ id: 'tsk_1', status: 'open', completionMode: 'all', assignees: [{ userId: 'usr-2', completedAt: null }] })
    expect(written().map((sql) => sql.split(' ').slice(0, 3).join(' '))).toEqual(['INSERT INTO task_assignees', 'INSERT INTO task_events'])

    // An assignee: a new follower is one row and one event; removing an assignee is one delete and one event.
    respondWith({ createdBy: 'usr-0', assignees: ['usr-1', 'usr-2'], active: ['usr-3'] })
    state.calls.length = 0
    await expect(addFollower({ ...base, body: { userId: 'usr-3' } })).resolves.toEqual({ id: 'tsk_1', followers: ['usr-3'] })
    expect(written().map((sql) => sql.split(' ').slice(0, 3).join(' '))).toEqual(['INSERT INTO task_followers', 'INSERT INTO task_events'])
    state.calls.length = 0
    await expect(removeAssignee({ ...base, userId: 'usr-2' }))
      .resolves.toEqual({ id: 'tsk_1', status: 'open', completionMode: 'all', assignees: [{ userId: 'usr-1', completedAt: null }] })
    expect(written().map((sql) => sql.split(' ').slice(0, 3).join(' '))).toEqual(['DELETE FROM task_assignees', 'INSERT INTO task_events'])
    expect(sqls().some((sql) => sql.includes('task_list_members'))).toBe(false)
  })
})

// M4 PR-3a S9 (design §4.6, §13 S9). RULED(2026-10-07): [R17] [N2] the org lookup at
// the three task writes: inside the transaction, after the lock, the direct role, the member id and
// LIMIT; only for a real addition. ASSUMPTION(task-m4): [own-16] never for the operator.
describe('task org membership (M4 PR-3a S9)', () => {
  const createBase = { orgId: 'org-1', creatorId: 'usr-1', title: '备料复核' }
  const memberBase = { orgId: 'org-1', actorId: 'usr-1', taskId: 'tsk_1' }

  interface Seed extends AccessSeed { createdBy?: string; assignees?: string[]; followers?: string[]; active?: string[] }

  /** Answers the task read, its assignee and follower rows, the org lookup (only the ids asked
   * for that are in `active`) and the task access reads (`admins`, `usable`); writes get no rows. */
  function respondWith(seed: Seed): void {
    state.respond = (sql, params) => {
      if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) return undefined
      if (sql.includes('FROM tasks WHERE')) {
        return { rows: [{ created_by: seed.createdBy ?? 'usr-1', completion_mode: 'all', status: 'open', parent_id: null, depth: 0, version: 1 }] }
      }
      if (sql.includes('FROM task_assignees')) return { rows: (seed.assignees ?? []).map((user_id) => ({ user_id, completed_at: null })) }
      if (sql.includes('FROM task_followers')) return { rows: (seed.followers ?? []).map((user_id) => ({ user_id })) }
      if (sql.includes('FROM user_orgs')) {
        const asked = (params?.[1] ?? []) as string[]
        return { rows: (seed.active ?? []).filter((user_id) => asked.includes(user_id)).map((user_id) => ({ user_id })) }
      }
      return answerTaskAccess(sql, params, seed)
    }
  }

  function sqls(): string[] {
    return state.calls.map((call) => call.sql.replace(/\s+/g, ' ').trim())
  }

  function lookups(): Array<{ sql: string; params?: unknown[] }> {
    return state.calls.filter((call) => call.sql.includes('FROM user_orgs'))
  }

  function indexOf(fragment: string): number {
    return state.calls.findIndex((call) => call.sql.includes(fragment))
  }

  function written(): string[] {
    return sqls().filter((sql) => /^(INSERT|UPDATE|DELETE)/.test(sql)).map((sql) => sql.split(' ').slice(0, 3).join(' '))
  }

  beforeEach(() => {
    state.calls.length = 0
    state.transactions = 0
    state.respond = undefined
    vi.mocked(query).mockClear()
  })

  afterEach(() => {
    state.respond = undefined
  })

  it('createTask: one lookup of the ids other than the creator, after the lock and before the first INSERT; a negative answer is 422 with nothing written', async () => {
    respondWith({ active: ['usr-2'] })
    await expect(createTask({ ...createBase, assignees: ['usr-1', 'usr-2', 'usr-3'] }))
      .rejects.toMatchObject({ status: 422, code: 'INACTIVE_ORG_MEMBER' })
    expect(state.transactions).toBe(1)
    expect(lookups()).toHaveLength(1)
    expect(lookups()[0]?.params).toEqual(['org-1', ['usr-2', 'usr-3']])
    expect(indexOf('FROM user_orgs')).toBeGreaterThan(indexOf('pg_advisory_xact_lock'))
    expect(written()).toEqual([])

    state.calls.length = 0
    respondWith({ active: ['usr-2', 'usr-3'], usable: ['usr-2', 'usr-3'] })
    await expect(createTask({ ...createBase, assignees: ['usr-1', 'usr-2', 'usr-3'] })).resolves.toMatchObject({ version: 1 })
    const lockAt = indexOf('pg_advisory_xact_lock')
    const lookupAt = indexOf('FROM user_orgs')
    const insertAt = state.calls.findIndex((call) => /^\s*INSERT/.test(call.sql))
    expect(sqls()[0]).toBe('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    expect(lockAt).toBeGreaterThan(0)
    expect(lookupAt).toBeGreaterThan(lockAt)
    expect(insertAt).toBeGreaterThan(lookupAt)
    expect(written()).toEqual(['INSERT INTO tasks', 'INSERT INTO task_assignees', 'INSERT INTO task_events'])
    // The login test, by column.
    const lookup = sqls()[lookupAt] ?? ''
    for (const fragment of [
      'uo.org_id = $1', 'uo.user_id = ANY($2::text[])', 'uo.is_active = true', 'u.is_active = true', 'JOIN users u ON u.id = uo.user_id',
      "u.activation_status = 'activated'", "(u.role <> 'disabled' OR EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = 'admin'))",
      "(to_jsonb(u) ->> 'deleted_at') IS NULL", "(to_jsonb(u) ->> 'purged_at') IS NULL",
    ]) {
      expect(lookup).toContain(fragment)
    }
  })

  it('createTask: omitting assignees, naming only the creator, or naming nobody sends no lookup', async () => {
    respondWith({ active: [] })
    for (const assignees of [undefined, ['usr-1'], [], ['usr-1', 'usr-1']]) {
      state.calls.length = 0
      await expect(createTask({ ...createBase, assignees })).resolves.toMatchObject({ version: 1 })
      expect(lookups(), JSON.stringify(assignees)).toEqual([])
      expect(accessCalls(), JSON.stringify(assignees)).toEqual([])
    }
  })

  it('createTask: the task access reads run after the org lookup and before the first INSERT, on the transaction client; one person without access is 422 ASSIGNEE_TASK_ACCESS_REQUIRED with nothing written', async () => {
    respondWith({ active: ['usr-2', 'usr-3'], usable: ['usr-2', 'usr-3'] })
    await expect(createTask({ ...createBase, assignees: ['usr-1', 'usr-2', 'usr-3'] })).resolves.toMatchObject({ version: 1 })
    const lockAt = indexOf('pg_advisory_xact_lock')
    const lookupAt = indexOf('FROM user_orgs')
    const adminAt = indexOf('FROM users u')
    const insertAt = state.calls.findIndex((call) => /^\s*INSERT/.test(call.sql))
    expect(lookupAt).toBeGreaterThan(lockAt)
    expect(adminAt).toBeGreaterThan(lookupAt)
    for (const fragment of ACCESS_FRAGMENTS.slice(1)) {
      const at = indexOf(fragment)
      expect(at, fragment).toBeGreaterThan(adminAt)
      expect(at, fragment).toBeLessThan(insertAt)
    }
    // One administrator read for every id but the creator, then the person-by-person reads.
    expect(accessCalls().filter(([fragment]) => fragment === 'FROM users u').map(([, params]) => params)).toEqual([[['usr-2', 'usr-3']]])
    expect(accessCalls().filter(([fragment]) => fragment === 'UNION ALL').map(([, params]) => params)).toEqual([['usr-2'], ['usr-3']])
    expect(accessCalls().some(([, params]) => JSON.stringify(params).includes('usr-1'))).toBe(false)
    expect(vi.mocked(query)).not.toHaveBeenCalled()

    state.calls.length = 0
    respondWith({ active: ['usr-2', 'usr-3'], usable: ['usr-2'] })
    await expect(createTask({ ...createBase, assignees: ['usr-1', 'usr-2', 'usr-3'] }))
      .rejects.toMatchObject({ status: 422, code: 'ASSIGNEE_TASK_ACCESS_REQUIRED' })
    expect(written()).toEqual([])

    // An administrator needs the one read and nothing more.
    state.calls.length = 0
    respondWith({ active: ['usr-2'], admins: ['usr-2'] })
    await expect(createTask({ ...createBase, assignees: ['usr-2'] })).resolves.toMatchObject({ version: 1 })
    expect(accessCalls().map(([fragment]) => fragment)).toEqual(['FROM users u'])
    expect(vi.mocked(query)).not.toHaveBeenCalled()
  })

  it('createTask: an org refusal sends no task access read', async () => {
    respondWith({ active: ['usr-2'], usable: ['usr-2', 'usr-3'] })
    await expect(createTask({ ...createBase, assignees: ['usr-2', 'usr-3'] }))
      .rejects.toMatchObject({ status: 422, code: 'INACTIVE_ORG_MEMBER' })
    expect(accessCalls()).toEqual([])
  })

  it('addAssignee: the task access reads run after the org lookup and before the INSERT; a refusal is 422 ASSIGNEE_TASK_ACCESS_REQUIRED with nothing written; an org refusal sends none', async () => {
    respondWith({ createdBy: 'usr-1', active: ['usr-2'], usable: [] })
    await expect(addAssignee({ ...memberBase, body: { userId: 'usr-2' } }))
      .rejects.toMatchObject({ status: 422, code: 'ASSIGNEE_TASK_ACCESS_REQUIRED' })
    expect(accessCalls().map(([, params]) => params?.[0])).toEqual([['usr-2'], 'usr-2', 'usr-2'])
    expect(written()).toEqual([])

    state.calls.length = 0
    respondWith({ createdBy: 'usr-1', active: ['usr-2'], usable: ['usr-2'] })
    await expect(addAssignee({ ...memberBase, body: { userId: 'usr-2' } })).resolves.toBeDefined()
    const lookupAt = indexOf('FROM user_orgs')
    const insertAt = indexOf('INSERT INTO task_assignees')
    expect(indexOf('FROM users u')).toBeGreaterThan(lookupAt)
    for (const fragment of ACCESS_FRAGMENTS) expect(indexOf(fragment), fragment).toBeLessThan(insertAt)
    expect(indexOf('FROM user_namespace_admissions')).toBeGreaterThan(indexOf('FROM users u'))
    expect(written()).toEqual(['INSERT INTO task_assignees', 'INSERT INTO task_events'])
    expect(vi.mocked(query)).not.toHaveBeenCalled()

    state.calls.length = 0
    respondWith({ createdBy: 'usr-1', active: [], usable: ['usr-2'] })
    await expect(addAssignee({ ...memberBase, body: { userId: 'usr-2' } }))
      .rejects.toMatchObject({ status: 422, code: 'INACTIVE_ORG_MEMBER' })
    expect(accessCalls()).toEqual([])
  })

  it('addAssignee: the task creator added by another assignee is checked like anyone else (the creator is exempt on the create call only)', async () => {
    const byAssignee = { ...memberBase, actorId: 'usr-2' }
    respondWith({ createdBy: 'usr-1', assignees: ['usr-2'], active: ['usr-1'], usable: ['usr-1'] })
    await expect(addAssignee({ ...byAssignee, body: { userId: 'usr-1' } })).resolves.toBeDefined()
    expect(accessCalls().length).toBeGreaterThan(0)
    expect(accessCalls().every(([, params]) => JSON.stringify(params).includes('usr-1'))).toBe(true)

    state.calls.length = 0
    respondWith({ createdBy: 'usr-1', assignees: ['usr-2'], active: ['usr-1'], usable: [] })
    await expect(addAssignee({ ...byAssignee, body: { userId: 'usr-1' } }))
      .rejects.toMatchObject({ status: 422, code: 'ASSIGNEE_TASK_ACCESS_REQUIRED' })
    expect(written()).toEqual([])
  })

  it('createTask and addAssignee: a failed task access read rejects with its own error, not 422; nothing is written, no counts signal is sent, and the route answers 500 INTERNAL', async () => {
    const rooms: string[] = []
    setTaskCountsBroadcaster((room) => { rooms.push(room) })
    const seed = { createdBy: 'usr-1', active: ['usr-2'], usable: ['usr-2'] }
    const writes = {
      create: () => createTask({ ...createBase, assignees: ['usr-1', 'usr-2'] }),
      add: () => addAssignee({ ...memberBase, body: { userId: 'usr-2' } }),
    }
    try {
      // The control: with every read answering, both writes send the counts signal.
      for (const run of Object.values(writes)) {
        rooms.length = 0
        respondWith(seed)
        await expect(run()).resolves.toBeDefined()
        expect(rooms.length).toBeGreaterThan(0)
      }

      for (const fragment of ACCESS_FRAGMENTS) {
        for (const [key, run] of Object.entries(writes)) {
          const label = `${key} ${fragment}`
          rooms.length = 0
          state.calls.length = 0
          respondWith(seed)
          const answer = state.respond!
          const failure = new Error(`read failed: ${fragment}`)
          state.respond = (sql, params) => {
            if (sql.includes(fragment) && !sql.includes('FROM user_orgs')) throw failure
            return answer(sql, params)
          }
          const error = await run().then(() => null, (caught: unknown) => caught)
          expect(error, label).toBe(failure)
          expect(accessCalls().map(([seen]) => seen), label).toContain(fragment)
          expect(written(), label).toEqual([])
          expect(rooms, label).toEqual([])

          const res = { statusCode: 0, body: undefined as unknown }
          const reply = {
            status(code: number) { res.statusCode = code; return reply },
            json(body: unknown) { res.body = body; return reply },
          }
          sendError(reply as unknown as Parameters<typeof sendError>[0], error)
          expect(res, label).toEqual({ statusCode: 500, body: { error: { code: 'INTERNAL' } } })
        }
      }
    } finally {
      resetTaskCountsBroadcasterForTests()
    }
  })

  it('createTask: the lookup asks for every id but the creator whatever the order (the creator after another id, absent, or in the middle)', async () => {
    respondWith({ active: [] })
    const cases: Array<[string[], string[]]> = [
      [['usr-2', 'usr-1'], ['usr-2']],
      [['usr-2'], ['usr-2']],
      [['usr-3', 'usr-1', 'usr-2'], ['usr-3', 'usr-2']],
    ]
    for (const [assignees, asked] of cases) {
      state.calls.length = 0
      await expect(createTask({ ...createBase, assignees }))
        .rejects.toMatchObject({ status: 422, code: 'INACTIVE_ORG_MEMBER' })
      expect(lookups(), JSON.stringify(assignees)).toHaveLength(1)
      expect(lookups()[0]?.params, JSON.stringify(assignees)).toEqual(['org-1', asked])
      expect(written(), JSON.stringify(assignees)).toEqual([])
    }
  })

  it.each([
    ['addAssignee', 'INSERT INTO task_assignees'],
    ['addFollower', 'INSERT INTO task_followers'],
  ] as const)('%s: the lookup of the target runs after the member reads and before the INSERT; a negative answer is 422 with nothing written', async (name, insert) => {
    const call = () => (name === 'addAssignee' ? addAssignee : addFollower)({ ...memberBase, body: { userId: 'usr-2' } })
    respondWith({ createdBy: 'usr-1', active: [] })
    await expect(call()).rejects.toMatchObject({ status: 422, code: 'INACTIVE_ORG_MEMBER' })
    expect(lookups()).toHaveLength(1)
    expect(lookups()[0]?.params).toEqual(['org-1', ['usr-2']])
    expect(written()).toEqual([])

    state.calls.length = 0
    respondWith({ createdBy: 'usr-1', active: ['usr-2'], usable: ['usr-2'] })
    await expect(call()).resolves.toBeDefined()
    const lookupAt = indexOf('FROM user_orgs')
    expect(lookupAt).toBeGreaterThan(indexOf('FROM task_assignees'))
    expect(lookupAt).toBeGreaterThan(indexOf('FROM task_followers'))
    expect(state.calls.findIndex((c) => c.sql.includes(insert))).toBeGreaterThan(lookupAt)
    expect(written()).toEqual([insert, 'INSERT INTO task_events'])
  })

  it.each(['addAssignee', 'addFollower'] as const)('%s: a re-add, the caller naming themselves, a full task, a malformed id and a caller without a direct role send no lookup', async (name) => {
    const add = name === 'addAssignee' ? addAssignee : addFollower
    const existing = name === 'addAssignee' ? { assignees: ['usr-2'] } : { followers: ['usr-2'] }
    const full = Array.from({ length: 50 }, (_, i) => `usr-f${i}`)

    // A re-add of a member the lookup would reject: the no-op, nothing written.
    respondWith({ createdBy: 'usr-1', ...existing, active: [] })
    await expect(add({ ...memberBase, body: { userId: 'usr-2' } })).resolves.toBeDefined()
    expect(lookups()).toEqual([])
    expect(accessCalls()).toEqual([])
    expect(written()).toEqual([])

    // The caller naming themselves ([own-16]): written without a lookup.
    state.calls.length = 0
    respondWith({ createdBy: 'usr-1', active: [] })
    await expect(add({ ...memberBase, body: { userId: 'usr-1' } })).resolves.toBeDefined()
    expect(lookups()).toEqual([])
    expect(accessCalls()).toEqual([])
    expect(written()).toHaveLength(2)

    // LIMIT and a malformed id are answered before the lookup.
    state.calls.length = 0
    respondWith({ createdBy: 'usr-1', ...(name === 'addAssignee' ? { assignees: full } : { followers: full }), active: [] })
    await expect(add({ ...memberBase, body: { userId: 'usr-2' } })).rejects.toMatchObject({ status: 422, code: 'LIMIT' })
    await expect(add({ ...memberBase, body: { userId: '..' } })).rejects.toMatchObject({ status: 422, code: 'INVALID_ASSIGNEES' })
    expect(lookups()).toEqual([])
    expect(accessCalls()).toEqual([])

    // [own-53]: no direct role is the 404 before the lookup, even for an active target.
    state.calls.length = 0
    respondWith({ createdBy: 'usr-0', assignees: ['usr-3'], active: ['usr-2'], usable: ['usr-2'] })
    await expect(add({ ...memberBase, body: { userId: 'usr-2' } })).rejects.toMatchObject({ status: 404, code: 'NOT_FOUND' })
    expect(lookups()).toEqual([])
    expect(accessCalls()).toEqual([])
    expect(written()).toEqual([])
  })
})

// M4 PR-3b S2 (design task-m4-pr3b-backend-design-20261001.md §4.2, §4.3, §5.1): the producer runs
// on the touchpoint's own transaction client, after the event it reads, and sends nothing while
// the pipeline is off. ASSUMPTION(task-m4): [own-3b-01] [own-3b-12]. S3 adds the two assignee
// writes, whose status flips now record events that notify.
describe('notification producer wiring (M4 PR-3b S2)', () => {
  const SWITCHES = [
    'TASKS_SCHEDULER_ENABLED',
    'TASKS_NOTIFICATION_DELIVERY_WORKER_ENABLED',
    'TASKS_NOTIFICATION_DINGTALK_WORK_NOTIFICATION_ENABLED',
  ] as const
  let saved: Record<string, string | undefined> = {}

  function setPipeline(on: boolean): void {
    for (const key of SWITCHES) {
      if (on) process.env[key] = 'true'
      else delete process.env[key]
    }
  }

  /** The task's assignee rows and status for the next write (the mode switch needs one completed
   * row; an assignee change notifies only when it flips the status, S3). */
  let assigneeRows: Array<{ user_id: string; completed_at: Date | null }> = []
  let taskStatus = 'open'

  /** The member read (`AS member_kind`) answer: one assignee usr-1 and the follower usr-9 unless a
   * cell sets its own. */
  let memberRows: Array<{ member_kind: string; user_id: string }> = []
  /** Who is an active member of the org and can use tasks, for the create and a non-self add. */
  let usable: string[] = []

  /** One answer for both the pool (`query`, the reads before a comment's transaction) and the
   * transaction client: a live `all` task created by usr-0 with `taskStatus` and `assigneeRows`, one
   * follower, no children; an active integration; `memberRows` as the member read; for the
   * create, usr-1 is an active member who can use tasks (package 1's reads, `answerTaskAccess`). */
  function answer(sql: string, params?: unknown[]): { rows: Record<string, unknown>[] } | undefined {
    if (sql.includes('INSERT INTO task_comments')) return { rows: [{ created_at: new Date(0) }] }
    if (sql.includes('INSERT INTO task_notification_deliveries')) return { rows: [{ id: 'row-0' }, { id: 'row-1' }] }
    if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) return undefined
    if (sql.includes("current_setting('statement_timeout')")) return { rows: [{ value: '0' }] }
    if (sql.includes('parent_id = $1')) return { rows: [] }
    if (sql.includes('FROM task_lists WHERE')) {
      return { rows: [{ id: 'tlst_1', name: 'n', created_by: 'usr-0', archived_at: null, created_at: new Date(0), updated_at: new Date(0), owner_id: 'usr-1', my_role: 'owner' }] }
    }
    if (sql.includes('FROM directory_integrations')) return { rows: [{ dingtalk_active: true }] }
    // The member read before package 1's task access reads, which also use UNION ALL.
    if (sql.includes('AS member_kind')) return { rows: memberRows }
    if (sql.includes('FROM user_orgs')) {
      const asked = (params?.[1] ?? []) as string[]
      return { rows: usable.filter((user_id) => asked.includes(user_id)).map((user_id) => ({ user_id })) }
    }
    const access = answerTaskAccess(sql, params, { usable })
    if (access) return access
    if (sql.includes('FROM tasks WHERE') || sql.includes('FROM tasks t WHERE')) {
      return { rows: [{ created_by: 'usr-0', completion_mode: 'all', status: taskStatus, parent_id: null, depth: 0, version: 1 }] }
    }
    if (sql.includes('FROM task_assignees')) return { rows: assigneeRows }
    if (sql.includes('FROM task_followers')) return { rows: [{ user_id: 'usr-9' }] }
    return undefined
  }

  function txSqls(): string[] {
    return state.calls.map((call) => call.sql.replace(/\s+/g, ' ').trim())
  }

  function poolSqls(): string[] {
    return vi.mocked(query).mock.calls.map((call) => String(call[0]).replace(/\s+/g, ' ').trim())
  }

  const touchesOutbox = (sql: string): boolean => sql.includes('directory_integrations') || sql.includes('task_notification_deliveries')

  beforeEach(() => {
    saved = Object.fromEntries(SWITCHES.map((key) => [key, process.env[key]]))
    state.calls.length = 0
    state.transactions = 0
    memberRows = [{ member_kind: 'assignee', user_id: 'usr-1' }, { member_kind: 'follower', user_id: 'usr-9' }]
    usable = ['usr-1']
    state.respond = (sql, params) => answer(sql, params)
    vi.mocked(query).mockReset()
    vi.mocked(query).mockImplementation(async (sql: string, params?: unknown[]) => (answer(sql, params) ?? { rows: [] }) as never)
  })

  afterEach(() => {
    for (const key of SWITCHES) {
      if (saved[key] === undefined) delete process.env[key]
      else process.env[key] = saved[key]
    }
    state.respond = undefined
  })

  const open = (userId: string) => ({ user_id: userId, completed_at: null })
  const done = (userId: string) => ({ user_id: userId, completed_at: new Date(0) })
  const write = (rows: typeof assigneeRows, run: () => Promise<unknown>, status = 'open') => () => {
    assigneeRows = rows
    taskStatus = status
    return run()
  }
  const writes: Array<[string, () => Promise<unknown>]> = [
    // Package 2: a create naming usr-1 notifies them of `created`.
    ['createTask', write([], () => createTask({ orgId: 'org-1', creatorId: 'usr-0', title: '备料复核', assignees: ['usr-1'] }))],
    ['completeTask', write([open('usr-1')], () => completeTask({ orgId: 'org-1', actorId: 'usr-1', taskId: 'tsk_1' }))],
    ['reopenTask', write([done('usr-1')], () => reopenTask({ orgId: 'org-1', actorId: 'usr-1', taskId: 'tsk_1', scope: 'all' }))],
    // S3, RULED(2026-10-07): [N1]: the creator adding themselves to a done task reopens it (no org
    // lookup for the operator); removing the only open row of an open task completes it.
    ['addAssignee', write([done('usr-1')], () => addAssignee({ orgId: 'org-1', actorId: 'usr-0', taskId: 'tsk_1', body: { userId: 'usr-0' } }), 'done')],
    ['removeAssignee', write([done('usr-1'), open('usr-2')], () => removeAssignee({ orgId: 'org-1', actorId: 'usr-0', taskId: 'tsk_1', userId: 'usr-2' }))],
    ['switchCompletionMode', write([done('usr-1'), open('usr-2')], () => switchCompletionMode({ orgId: 'org-1', actorId: 'usr-0', taskId: 'tsk_1', body: { completionMode: 'any' } }))],
    ['addComment', write([open('usr-1')], () => addComment({ orgId: 'org-1', actorId: 'usr-1', taskId: 'tsk_1', body: { body: '已核对' } }))],
    ['deleteTaskById', write([open('usr-1')], () => deleteTaskById({ orgId: 'org-1', actorId: 'usr-0', taskId: 'tsk_1' }))],
    ['setTaskListArchived', write([], () => setTaskListArchived({ orgId: 'org-1', actorId: 'usr-1', listId: 'tlst_1', archived: true }))],
  ]

  it('with the pipeline off, no touchpoint sends a statement to the integration or outbox table, on either client', async () => {
    setPipeline(false)
    for (const [name, write] of writes) {
      state.calls.length = 0
      vi.mocked(query).mockClear()
      await expect(write(), name).resolves.toBeDefined()
      expect(txSqls().filter(touchesOutbox), name).toEqual([])
      expect(poolSqls().filter(touchesOutbox), name).toEqual([])
      expect(txSqls().some((sql) => sql.startsWith('INSERT INTO task_events') || sql.startsWith('INSERT INTO task_list_events')), name).toBe(true)
    }
  })

  it('with the pipeline on, each touchpoint runs the check, the member read and the outbox INSERT on its transaction client, after its event, never on the pool', async () => {
    setPipeline(true)
    const eventTable: Record<string, string> = {
      createTask: 'INSERT INTO task_events',
      completeTask: 'INSERT INTO task_events',
      reopenTask: 'INSERT INTO task_events',
      addAssignee: 'INSERT INTO task_events',
      removeAssignee: 'INSERT INTO task_events',
      switchCompletionMode: 'INSERT INTO task_events',
      addComment: 'INSERT INTO task_events',
      deleteTaskById: 'INSERT INTO task_events',
      setTaskListArchived: 'INSERT INTO task_list_events',
    }
    for (const [name, write] of writes) {
      state.calls.length = 0
      vi.mocked(query).mockClear()
      await expect(write(), name).resolves.toBeDefined()
      expect(poolSqls().filter(touchesOutbox), name).toEqual([])
      const sqls = txSqls()
      const lastEvent = sqls.map((sql, i) => (sql.startsWith(eventTable[name]) ? i : -1)).filter((i) => i >= 0).pop() ?? -1
      const check = sqls.findIndex((sql) => sql.includes('FROM directory_integrations'))
      const insert = sqls.findIndex((sql) => sql.startsWith('INSERT INTO task_notification_deliveries'))
      expect(lastEvent, name).toBeGreaterThanOrEqual(0)
      expect(check, name).toBeGreaterThan(lastEvent)
      expect(insert, name).toBeGreaterThan(check)
      // Nothing after the event reads the task row again (a deleted task is still notified).
      expect(sqls.slice(lastEvent + 1).some((sql) => /FROM tasks\b/.test(sql)), name).toBe(false)
    }
  })

  it('each touchpoint writes each of its events exactly once, and the outbox rows carry the id the event was written with', async () => {
    setPipeline(true)
    // The event INSERTs of each write, in order and by type: one INSERT per event the write records
    // (an assignee change or a mode switch that flips the status records two). A second event write
    // in the same callback, placed before or after the write whose ids the producer reads, repeats
    // the list and fails here in either order.
    const eventsWritten: Record<string, string[]> = {
      createTask: ['created'],
      completeTask: ['completed'],
      reopenTask: ['reopened'],
      addAssignee: ['assignee_added', 'reopened'],
      removeAssignee: ['assignee_removed', 'completed'],
      switchCompletionMode: ['completion_mode_changed', 'completed_by_any'],
      addComment: ['commented'],
      deleteTaskById: ['deleted'],
      setTaskListArchived: ['archived'],
    }
    // The bound fourth parameter, or the type literal of an INSERT that binds three.
    const eventType = (call: { sql: string; params?: unknown[] }): unknown =>
      typeof call.params?.[3] === 'string' ? call.params[3] : /'([a-z_]+)'/.exec(call.sql)?.[1]
    for (const [name, write] of writes) {
      state.calls.length = 0
      await write()
      const eventInserts = state.calls.filter((call) => /^\s*INSERT INTO task_(list_)?events/.test(call.sql))
      expect(eventInserts.map(eventType), name).toEqual(eventsWritten[name])
      // With the list exact, the notifying event of each fixture is its last one.
      const eventId = eventInserts[eventInserts.length - 1]?.params?.[0]
      const outbox = state.calls.find((call) => call.sql.includes('INSERT INTO task_notification_deliveries'))
      const payloads = ((outbox?.params?.[7] ?? []) as string[]).map((text) => JSON.parse(text) as { eventId: string })
      expect(payloads.length, name).toBeGreaterThan(0)
      for (const payload of payloads) expect(payload.eventId, name).toBe(eventId)
    }
  })

  it('package 2 (2-D1, 2-D9): the creator adding usr-2 to a done task writes assignee_added then reopened; the added person gets a row under each id, the others only reopened', async () => {
    setPipeline(true)
    assigneeRows = [done('usr-1')]
    taskStatus = 'done'
    memberRows = [
      { member_kind: 'assignee', user_id: 'usr-1' },
      { member_kind: 'assignee', user_id: 'usr-2' },
      { member_kind: 'follower', user_id: 'usr-9' },
    ]
    usable = ['usr-2']
    await addAssignee({ orgId: 'org-1', actorId: 'usr-0', taskId: 'tsk_1', body: { userId: 'usr-2' } })
    const eventInserts = state.calls.filter((call) => /^\s*INSERT INTO task_events/.test(call.sql))
    expect(eventInserts.map((call) => call.params?.[3])).toEqual(['assignee_added', 'reopened'])
    expect(JSON.parse(String(eventInserts[0]?.params?.[4]))).toEqual({ targetUserId: 'usr-2' })
    const [addedId, reopenedId] = eventInserts.map((call) => call.params?.[0])
    const outboxes = state.calls.filter((call) => call.sql.includes('INSERT INTO task_notification_deliveries'))
    expect(outboxes).toHaveLength(1)
    const recipients = (outboxes[0]?.params?.[4] ?? []) as string[]
    const payloads = ((outboxes[0]?.params?.[7] ?? []) as string[]).map((text) => JSON.parse(text) as { event: string; eventId: string })
    expect(recipients.map((userId, i) => [userId, payloads[i]?.event, payloads[i]?.eventId])).toEqual([
      ['usr-2', 'assignee_added', addedId],
      ['usr-1', 'reopened', reopenedId],
      ['usr-2', 'reopened', reopenedId],
      ['usr-9', 'reopened', reopenedId],
    ])
  })
})

describe('createTask with a source and a dispatch key', () => {
  const base = { orgId: 'org-1', creatorId: 'usr-1', title: '备料复核' }
  const SOURCE = { sheetId: 'sht_1', recordId: 'rec_1', viewId: 'viw_1', baseId: 'bas_1' }
  const KEY = '3b2f5d1e-8c7a-4f60-9e1b-2a4c6d8e0f13'

  /** The link row the key lookup finds (none when `link` is unset); the org lookup and the task
   * access reads answer from `seed`; writes get no rows. */
  function respondWith(seed: AccessSeed & { active?: string[]; link?: { sheet_id: string; record_id: string } }): void {
    state.respond = (sql, params) => {
      if (/^\s*(INSERT|UPDATE|DELETE)/.test(sql)) return undefined
      if (sql.includes('FROM task_source_links')) {
        return { rows: seed.link ? [{ task_id: 'tsk_prev', version: 3, ...seed.link }] : [] }
      }
      if (sql.includes('FROM user_orgs')) {
        const asked = (params?.[1] ?? []) as string[]
        return { rows: (seed.active ?? []).filter((user_id) => asked.includes(user_id)).map((user_id) => ({ user_id })) }
      }
      return answerTaskAccess(sql, params, seed)
    }
  }

  function sqls(): string[] {
    return state.calls.map((call) => call.sql.replace(/\s+/g, ' ').trim())
  }

  function indexOf(fragment: string): number {
    return state.calls.findIndex((call) => call.sql.includes(fragment))
  }

  function written(): string[] {
    return sqls().filter((sql) => /^(INSERT|UPDATE|DELETE)/.test(sql)).map((sql) => sql.split(' ').slice(0, 3).join(' '))
  }

  const linkReads = () => state.calls.filter((call) => call.sql.includes('FROM task_source_links'))

  beforeEach(() => {
    state.calls.length = 0
    state.transactions = 0
    state.respond = undefined
  })

  afterEach(() => {
    state.respond = undefined
  })

  it('without either key nothing reads or writes the link table, and the answer is exactly { id, version }', async () => {
    respondWith({ active: ['usr-2'], usable: ['usr-2'] })
    const created = await createTask({ ...base, assignees: ['usr-1', 'usr-2'] })
    expect(Object.keys(created).sort()).toEqual(['id', 'version'])
    expect(created.version).toBe(1)
    expect(sqls().some((sql) => sql.includes('task_source_links'))).toBe(false)
    expect(written()).toEqual(['INSERT INTO tasks', 'INSERT INTO task_assignees', 'INSERT INTO task_events'])
  })

  it('with a source the link is written after the assignees and before the event, with the task org and the creator, and the answer says so', async () => {
    respondWith({})
    const created = await createTask({ ...base, assignees: ['usr-1'], source: SOURCE })
    expect(created).toEqual({ id: created.id, version: 1, sourceLinked: true })
    expect(linkReads()).toEqual([])
    expect(written()).toEqual(['INSERT INTO tasks', 'INSERT INTO task_assignees', 'INSERT INTO task_source_links', 'INSERT INTO task_events'])
    const insert = state.calls.find((call) => call.sql.includes('INSERT INTO task_source_links'))
    expect(insert?.params).toEqual([created.id, 'org-1', 'multitable_record', 'sht_1', 'rec_1', 'viw_1', 'bas_1', 'usr-1', null])
  })

  it('with a key, one lookup by org, dispatcher and key runs after the lock and before the org and task access tests; a miss writes the key with the link', async () => {
    respondWith({ active: ['usr-2'], usable: ['usr-2'] })
    const created = await createTask({ ...base, assignees: ['usr-1', 'usr-2'], source: SOURCE, dispatchKey: KEY })
    expect(created).toEqual({ id: created.id, version: 1, sourceLinked: true })
    expect(linkReads()).toHaveLength(1)
    expect(linkReads()[0]?.params).toEqual(['org-1', 'usr-1', KEY])
    const lookup = sqls()[indexOf('FROM task_source_links')] ?? ''
    for (const fragment of ['l.org_id = $1', 'l.created_by = $2', 'l.dispatch_key = $3', 'JOIN tasks t ON t.id = l.task_id AND t.org_id = l.org_id']) {
      expect(lookup).toContain(fragment)
    }
    expect(lookup).not.toContain('deleted_at')
    const lookupAt = indexOf('FROM task_source_links')
    expect(lookupAt).toBeGreaterThan(indexOf('pg_advisory_xact_lock'))
    expect(indexOf('FROM user_orgs')).toBeGreaterThan(lookupAt)
    expect(indexOf('FROM users u')).toBeGreaterThan(lookupAt)
    const insert = state.calls.find((call) => call.sql.includes('INSERT INTO task_source_links'))
    expect(insert?.params?.[8]).toBe(KEY)
  })

  it('a hit on the same sheet and record answers the earlier task, writes nothing and runs neither the org nor the task access test', async () => {
    // usr-2 is no longer an active member: a first send would be 422, a resend is the earlier task.
    respondWith({ active: [], link: { sheet_id: 'sht_1', record_id: 'rec_1' } })
    const created = await createTask({ ...base, assignees: ['usr-1', 'usr-2'], source: SOURCE, dispatchKey: KEY })
    expect(created).toEqual({ id: 'tsk_prev', version: 3, reused: true, sourceLinked: true })
    expect(written()).toEqual([])
    expect(indexOf('FROM user_orgs')).toBe(-1)
    expect(accessCalls()).toEqual([])
  })

  it('a hit on another record or another sheet is 422 INVALID_DISPATCH_KEY with nothing written', async () => {
    for (const link of [{ sheet_id: 'sht_1', record_id: 'rec_2' }, { sheet_id: 'sht_2', record_id: 'rec_1' }]) {
      state.calls.length = 0
      respondWith({ active: [], link })
      await expect(createTask({ ...base, assignees: ['usr-1'], source: SOURCE, dispatchKey: KEY }))
        .rejects.toMatchObject({ status: 422, code: 'INVALID_DISPATCH_KEY' })
      expect(written(), JSON.stringify(link)).toEqual([])
      expect(indexOf('FROM user_orgs')).toBe(-1)
    }
  })

  it('a key without a source, a malformed key or a malformed source is refused before the transaction opens', async () => {
    await expect(createTask({ ...base, assignees: undefined, dispatchKey: KEY }))
      .rejects.toMatchObject({ status: 422, code: 'INVALID_DISPATCH_KEY' })
    await expect(createTask({ ...base, assignees: undefined, source: SOURCE, dispatchKey: 'short' }))
      .rejects.toMatchObject({ status: 422, code: 'INVALID_DISPATCH_KEY' })
    await expect(createTask({ ...base, assignees: undefined, source: { ...SOURCE, sheetId: 'sht/1' } }))
      .rejects.toMatchObject({ status: 422, code: 'INVALID_SOURCE' })
    expect(state.transactions).toBe(0)
  })
})

describe('task detail source', () => {
  afterEach(() => {
    state.strict = false
    vi.mocked(query).mockReset()
  })

  it('strict detail omits a foreign sheet or base while keeping the task and links to deleted records', async () => {
    const input = { orgId: 'org_a', actorId: 'owner', taskId: 'tsk_a' }
    const source: Record<string, string | null> = { sheet_id: 'sheet_b', base_id: 'base_b', record_id: 'old_record' }
    vi.mocked(query).mockImplementation(async (sql: string) => {
      if (sql.includes('FROM tasks WHERE')) return { rows: [{ id: input.taskId, created_by: input.actorId }] } as never
      if (sql.includes('FROM task_source_links')) return { rows: [source] } as never
      if (sql.includes('JOIN meta_bases')) return { rows: [{ id: 'sheet_a' }] } as never
      if (sql.includes('FROM meta_bases')) return { rows: [{ id: 'base_a' }] } as never
      return { rows: [] } as never
    })
    expect(await getTask(input)).toMatchObject({ source: { sheetId: 'sheet_b' } })
    state.strict = true
    const outside = await getTask(input)
    expect(outside.id).toBe(input.taskId)
    expect(outside).not.toHaveProperty('source')
    source.sheet_id = 'sheet_a'
    expect(await getTask(input)).not.toHaveProperty('source')
    source.base_id = 'base_a'
    expect(await getTask(input)).toMatchObject({ source: { sheetId: 'sheet_a', recordId: 'old_record' } })
    // The sheet is asked for by itself: an own base, or none, does not vouch for a foreign one.
    source.sheet_id = 'sheet_b'
    for (const base of ['base_a', null]) {
      source.base_id = base
      expect(await getTask(input), String(base)).not.toHaveProperty('source')
    }
    source.sheet_id = 'sheet_a'
    expect(await getTask(input)).toMatchObject({ source: { sheetId: 'sheet_a' } })
  })
})

describe('cursor page service reads', () => {
  beforeEach(() => {
    state.calls.length = 0
    state.transactions = 0
    state.respond = undefined
  })

  it.each(['personal', 'named'] as const)('keeps the total unpaged and reads one extra row for %s tasks', async (kind) => {
    const at = '2026-12-11T00:00:00.123456Z'
    const cursor = encodeTaskCursor({ updatedAt: at, id: 'z' })
    state.respond = (sql) => {
      if (sql.includes('FROM task_lists WHERE')) return { rows: [{ id: 'list', org_id: 'org', my_role: 'owner', owner_id: 'actor', archived_at: null }] }
      if (sql.startsWith('SELECT count(*)')) return { rows: [{ n: '20' }] }
      if (sql.includes(' FROM tasks WHERE ')) return { rows: [{ id: 'b', cursor_updated_at: at }, { id: 'a', cursor_updated_at: at }] }
    }
    const result = kind === 'personal'
      ? await listTasksPage({ orgId: 'org', actorId: 'actor', view: 'created', status: 'open', q: 'title', page: parseTaskPage({ limit: 1, cursor }) })
      : await listTaskListItems({ orgId: 'org', actorId: 'actor', listId: 'list', query: { limit: 1, cursor } })
    expect(result).toEqual({ items: [kind === 'named' ? { id: 'b', assignees: [] } : { id: 'b' }], total: 20, nextCursor: encodeTaskCursor({ updatedAt: at, id: 'b' }) })
    const read = state.calls.find((call) => call.sql.includes(' FROM tasks WHERE '))!
    expect(read.sql).toContain('(tasks.updated_at, tasks.id) < ($4::timestamptz, $5::text)')
    expect(read.sql).toContain("to_char(tasks.updated_at AT TIME ZONE 'UTC'")
    expect(read.params?.slice(-3)).toEqual([at, 'z', 2])
    const counts = state.calls.filter((call) => call.sql.startsWith('SELECT count(*)'))
    expect(counts).toHaveLength(1)
    expect(counts[0].sql).not.toContain('tasks.updated_at')
    if (kind === 'personal') {
      expect(read.sql).toContain("tasks.status = 'open'")
      expect(read.sql).toContain('tasks.title ILIKE $3')
      expect(counts[0].params).toEqual(['actor', 'org', '%title%'])
    } else {
      expect(counts[0].params).toEqual(['list', 'org'])
      // One read for the names of the whole page, without the extra row.
      expect(state.calls.filter((call) => call.sql.includes('FROM task_assignees ta')).map((call) => call.params)).toEqual([[['b'], 'org']])
    }
  })
})

import { describe, expect, it } from 'vitest'
import {
  TASK_PAGE_LIMIT_DEFAULT,
  TASK_PAGE_LIMIT_MAX,
  TASK_PAGE_LIMIT_MIN,
  TASK_PAGE_OFFSET_DEFAULT,
  TASK_PAGE_SORT_KEY,
  parsePageParams,
  encodeTaskCursor,
  decodeTaskCursor,
  taskCursorPageClause,
  taskCursorPage,
} from '../../src/tasks/task-pagination'
import {
  TASK_DUE_FILTERS,
  TASK_SORTS,
  decodeTaskQueryCursor,
  encodeTaskQueryCursor,
  parseTaskQueryPageParams,
  taskQueryCursorColumn,
  taskQueryPage,
  taskQueryPageClause,
  withDueFilter,
  type TaskQueryCursor,
} from '../../src/tasks/task-list-query'
import { taskActivityPage, toTaskActivityEvent } from '../../src/tasks/task-events'

describe('task-pagination', () => {
  it('TASK_PAGE_SORT_KEY is the D9 stable tiebreak', () => {
    expect(TASK_PAGE_SORT_KEY).toBe('tasks.updated_at DESC, tasks.id DESC')
  })

  it('TASK_PAGE_SORT_KEY interpolates into ORDER BY as a plain, qualified column list', () => {
    const sql = `SELECT tasks.id FROM tasks ORDER BY ${TASK_PAGE_SORT_KEY} LIMIT $1 OFFSET $2`
    expect(sql).toMatch(/ORDER BY tasks\.updated_at DESC, tasks\.id DESC LIMIT/)
    // A parenthesised row constructor rejects DESC in PostgreSQL ("syntax error at or near DESC").
    expect(TASK_PAGE_SORT_KEY).not.toMatch(/[()]/)
    for (const term of TASK_PAGE_SORT_KEY.split(',').map((t) => t.trim())) {
      expect(term).toMatch(/^tasks\.[a-z_]+ DESC$/)
    }
  })

  describe('parsePageParams', () => {
    it('empty input -> defaults (limit 100, offset 0) — v2 R15', () => {
      expect(parsePageParams({})).toEqual({ ok: true, params: { limit: 100, offset: 0 } })
      expect(TASK_PAGE_LIMIT_DEFAULT).toBe(100)
      expect(TASK_PAGE_OFFSET_DEFAULT).toBe(0)
    })

    it('null/undefined limit and offset both fall back to defaults', () => {
      expect(parsePageParams({ limit: null, offset: undefined })).toEqual({
        ok: true,
        params: { limit: 100, offset: 0 },
      })
    })

    it('accepts a JS number', () => {
      expect(parsePageParams({ limit: 25, offset: 10 })).toEqual({ ok: true, params: { limit: 25, offset: 10 } })
    })

    it('accepts a canonical numeric string (HTTP query value)', () => {
      expect(parsePageParams({ limit: '25', offset: '10' })).toEqual({ ok: true, params: { limit: 25, offset: 10 } })
    })

    it('boundary: limit === 1 (min) is accepted', () => {
      expect(parsePageParams({ limit: TASK_PAGE_LIMIT_MIN })).toEqual({
        ok: true,
        params: { limit: 1, offset: 0 },
      })
    })

    it('boundary: limit === 0 is rejected', () => {
      expect(parsePageParams({ limit: 0 })).toEqual({ ok: false, reason: 'invalid_limit' })
    })

    it('boundary: limit === 100 (max) is accepted', () => {
      expect(parsePageParams({ limit: TASK_PAGE_LIMIT_MAX })).toEqual({
        ok: true,
        params: { limit: 100, offset: 0 },
      })
    })

    it('boundary: limit === 101 is rejected', () => {
      expect(parsePageParams({ limit: 101 })).toEqual({ ok: false, reason: 'invalid_limit' })
    })

    it('negative limit is rejected', () => {
      expect(parsePageParams({ limit: -1 })).toEqual({ ok: false, reason: 'invalid_limit' })
    })

    it('float limit is rejected, not silently truncated', () => {
      expect(parsePageParams({ limit: 5.5 })).toEqual({ ok: false, reason: 'invalid_limit' })
      expect(parsePageParams({ limit: '5.5' })).toEqual({ ok: false, reason: 'invalid_limit' })
    })

    it('non-numeric limit string is rejected', () => {
      expect(parsePageParams({ limit: 'abc' })).toEqual({ ok: false, reason: 'invalid_limit' })
      expect(parsePageParams({ limit: '' })).toEqual({ ok: false, reason: 'invalid_limit' })
      expect(parsePageParams({ limit: '  5' })).toEqual({ ok: false, reason: 'invalid_limit' })
      expect(parsePageParams({ limit: '+5' })).toEqual({ ok: false, reason: 'invalid_limit' })
    })

    it('boundary: offset === 0 is accepted', () => {
      expect(parsePageParams({ offset: 0 })).toEqual({ ok: true, params: { limit: 100, offset: 0 } })
    })

    it('negative offset is rejected', () => {
      expect(parsePageParams({ offset: -1 })).toEqual({ ok: false, reason: 'invalid_offset' })
    })

    it('offset has no upper bound (any non-negative integer is accepted)', () => {
      expect(parsePageParams({ offset: 100000 })).toEqual({ ok: true, params: { limit: 100, offset: 100000 } })
    })

    it('float offset is rejected', () => {
      expect(parsePageParams({ offset: 1.5 })).toEqual({ ok: false, reason: 'invalid_offset' })
    })

    it('non-numeric offset string is rejected', () => {
      expect(parsePageParams({ offset: 'abc' })).toEqual({ ok: false, reason: 'invalid_offset' })
    })

    // item 11 (independent review): confirmed bug — the NUMBER branch used `Number.isInteger`,
    // which is TRUE for `1e300` (no fractional part, but astronomically outside any real
    // row-count/offset range and far beyond `Number.MAX_SAFE_INTEGER`). Before the fix,
    // `parsePageParams({ offset: 1e300 })` returned `{ ok: true, params: { offset: 1e+300 } }` — a
    // value that would silently corrupt a downstream SQL `OFFSET` bind. `offset` has no UPPER
    // bound check of its own (unlike `limit`), so this is the case that actually discriminates the
    // fix — `limit: 1e300` would already be rejected by the `> TASK_PAGE_LIMIT_MAX` bound alone,
    // whether or not `Number.isSafeInteger` is used.
    it('offset as the NUMBER 1e300 is rejected -> invalid_offset (not silently accepted as an unsafe "integer")', () => {
      expect(parsePageParams({ offset: 1e300 })).toEqual({ ok: false, reason: 'invalid_offset' })
    })

    it('limit as the NUMBER 1e300 is also rejected -> invalid_limit', () => {
      expect(parsePageParams({ limit: 1e300 })).toEqual({ ok: false, reason: 'invalid_limit' })
    })

    it('an unsafe-integer digit STRING is rejected (the string branch already used isSafeInteger; this is a regression pin, not a new discriminator)', () => {
      expect(parsePageParams({ offset: '99999999999999999999' })).toEqual({ ok: false, reason: 'invalid_offset' })
    })

    // "canonical" (the docstring's own word) means no leading zeros except the bare digit "0"
    // itself — `"007"`/`"00"` are non-canonical spellings of 7/0 and must be rejected, not silently
    // parsed. Before the fix, `^\d+$` accepted them.
    it('a leading-zero digit string ("007") is rejected, not silently parsed as 7', () => {
      expect(parsePageParams({ offset: '007' })).toEqual({ ok: false, reason: 'invalid_offset' })
      expect(parsePageParams({ limit: '007' })).toEqual({ ok: false, reason: 'invalid_limit' })
    })

    it('"00" is rejected (not a canonical spelling of 0)', () => {
      expect(parsePageParams({ offset: '00' })).toEqual({ ok: false, reason: 'invalid_offset' })
    })

    it('the bare digit "0" itself is still accepted (canonical spelling of zero)', () => {
      expect(parsePageParams({ offset: '0' })).toEqual({ ok: true, params: { limit: 100, offset: 0 } })
    })

    it('never silently clamps: an out-of-range limit does NOT fall back to the default or the max', () => {
      const result = parsePageParams({ limit: 999 })
      expect(result).toEqual({ ok: false, reason: 'invalid_limit' })
    })

    it('both limit and offset invalid -> reports the limit failure first', () => {
      expect(parsePageParams({ limit: 0, offset: -1 })).toEqual({ ok: false, reason: 'invalid_limit' })
    })
  })
})

describe('task cursors', () => {
  const at = '2026-12-11T09:08:07.123456Z'
  const cursor = { updatedAt: at, id: 'task-z' }
  const encoded = encodeTaskCursor(cursor)
  const raw = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

  it('keeps the cursor bytes that pages already handed out', () => {
    expect(encoded).toBe('WyIyMDI2LTEyLTExVDA5OjA4OjA3LjEyMzQ1NloiLCJ0YXNrLXoiXQ')
  })

  it('round trips a URL-safe cursor without losing microseconds', () => {
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/)
    expect(decodeTaskCursor(encoded)).toEqual(cursor)
    expect(decodeTaskCursor(encodeTaskCursor({ ...cursor, updatedAt: '2024-02-29T00:00:00.000001Z' }))?.updatedAt).toBe('2024-02-29T00:00:00.000001Z')
  })

  it.each([undefined, null, '', '!', 'abc=', 'a', 'Zh', [], {}, 1,
    'WyIyMDI2LTEyLTExVDAwOjAwOjAwLjAwMDAwMVoiLCJ0YXNrIl1',
    'WyIyMDI2LTEyLTExVDAwOjAwOjAwLjAwMDAwMVoiLCJ0_2siXQ',
    raw(null), raw({ updatedAt: at, id: 'task' }), raw([at]), raw([at, 'task', 1]),
    raw([at, '']), raw([at, ' ']), raw([at, null]), raw([at, '\u0000']), raw([at, '\ud800']),
    raw(['garbage', 'task']), raw(['2026-02-29T00:00:00.000000Z', 'task']),
    raw(['2026-04-31T00:00:00.000000Z', 'task']), raw(['0000-01-01T00:00:00.000000Z', 'task']),
    raw(['2026-01-01T24:00:00.000000Z', 'task']), raw(['2026-01-01T00:60:00.000000Z', 'task']),
    raw(['2026-01-01T00:00:60.000000Z', 'task']), raw(['2026-01-01T00:00:00.123Z', 'task']),
    raw(['2026-01-01T00:00:00.123456+00:00', 'task']), Buffer.from([0xff]).toString('base64url'),
  ])('refuses malformed cursor %j', (value) => {
    expect(decodeTaskCursor(value)).toBeNull()
  })

  it('accepts 512 characters and refuses a longer valid cursor', () => {
    const boundary = { updatedAt: at, id: 'x'.repeat(350) }
    const accepted = encodeTaskCursor(boundary)
    const rejected = encodeTaskCursor({ ...boundary, id: boundary.id + 'x' })
    expect(accepted).toHaveLength(512)
    expect(rejected).toHaveLength(514)
    expect(decodeTaskCursor(accepted)).toEqual(boundary)
    expect(decodeTaskCursor(rejected)).toBeNull()
    expect(parsePageParams({ cursor: rejected })).toEqual({ ok: false, reason: 'invalid_cursor' })
  })

  it('parses a cursor page while preserving the existing limit and offset rules', () => {
    expect(parsePageParams({ cursor: encoded, limit: '2' })).toEqual({ ok: true, params: { limit: 2, offset: 0, cursor } })
    expect(parsePageParams({ cursor: 'bad' })).toEqual({ ok: false, reason: 'invalid_cursor' })
    for (const offset of ['0', 'bad', null]) {
      expect(parsePageParams({ cursor: encoded, offset })).toEqual({ ok: false, reason: 'invalid_cursor' })
    }
    expect(parsePageParams({ cursor: 'bad', limit: '0', offset: 'bad' })).toEqual({ ok: false, reason: 'invalid_limit' })
    expect(parsePageParams({ offset: 'bad' })).toEqual({ ok: false, reason: 'invalid_offset' })
    expect(parsePageParams({})).toEqual({ ok: true, params: { limit: 100, offset: 0 } })
  })

  it('uses both sort values in the strict keyset condition and binds the full timestamp', () => {
    const page = taskCursorPageClause(['actor', 'org', '%title%'], { limit: 2, offset: 0, cursor })
    expect(page.sql).toContain('AND (tasks.updated_at, tasks.id) < ($4::timestamptz, $5::text)')
    expect(page.sql).toContain(`ORDER BY ${TASK_PAGE_SORT_KEY} LIMIT $6`)
    expect(page.sql).not.toContain('OFFSET')
    expect(page.params).toEqual(['actor', 'org', '%title%', at, 'task-z', 3])
    expect(taskCursorPageClause(['actor'], { limit: 2, offset: 4 }).params).toEqual(['actor', 3, 4])
  })

  it('returns a cursor from the last included row only when the extra row exists', () => {
    const rows = ['z', 'y', 'x'].map((id) => ({ id, cursor_updated_at: at }))
    expect(taskCursorPage(rows, 2)).toEqual({ items: [{ id: 'z' }, { id: 'y' }], nextCursor: encodeTaskCursor({ updatedAt: at, id: 'y' }) })
    expect(taskCursorPage(rows.slice(0, 2), 2)).toEqual({ items: [{ id: 'z' }, { id: 'y' }], nextCursor: null })
    expect(taskCursorPage([], 2)).toEqual({ items: [], nextCursor: null })
  })
})

describe('cursors of a request with due or sort', () => {
  const at = '2026-12-11T09:08:07.123456Z'
  const base = '2026-12-11T01:02:03.000004Z'
  const dated: TaskQueryCursor = { sort: 'due_asc', due: 'today', key: at, id: 'task-z', base, viewerTz: 'Asia/Shanghai' }
  const plain: TaskQueryCursor = { sort: 'created_desc', due: 'any', key: at, id: 'task-z', base: null, viewerTz: null }
  const raw = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

  it('is a versioned array, and every order and filter survives the round trip', () => {
    expect(JSON.parse(Buffer.from(encodeTaskQueryCursor(dated), 'base64url').toString('utf8')))
      .toEqual([2, 'due_asc', 'today', [at, 'task-z'], base, 'Asia/Shanghai'])
    for (const sort of [null, ...TASK_SORTS]) {
      for (const due of TASK_DUE_FILTERS) {
        const relative = due !== 'any' && due !== 'none'
        for (const viewerTz of relative ? ['Asia/Shanghai', null] : [null]) {
          const cursor: TaskQueryCursor = { sort, due, key: at, id: 'task-z', base: relative ? base : null, viewerTz }
          expect(decodeTaskQueryCursor(encodeTaskQueryCursor(cursor)), `${sort} ${due}`).toEqual(cursor)
        }
      }
    }
    const undated = { ...dated, key: null }
    expect(decodeTaskQueryCursor(encodeTaskQueryCursor(undated))).toEqual(undated)
  })

  it('neither kind of request accepts the cursor of the other', () => {
    expect(decodeTaskCursor(encodeTaskQueryCursor(plain))).toBeNull()
    expect(decodeTaskQueryCursor(encodeTaskCursor({ updatedAt: at, id: 'task-z' }))).toBeNull()
  })

  it.each([
    ['another version', [3, null, 'any', [at, 'task'], null, null]],
    ['a version in text', ['2', null, 'any', [at, 'task'], null, null]],
    ['a missing field', [2, null, 'any', [at, 'task'], null]],
    ['an extra field', [2, null, 'any', [at, 'task'], null, null, null]],
    ['an object', { version: 2 }],
    ['an unknown order', [2, 'title_asc', 'any', [at, 'task'], null, null]],
    ['an unknown filter', [2, null, 'next_7d', [at, 'task'], null, null]],
    ['a null filter', [2, null, null, [at, 'task'], null, null]],
    ['a list as filter', [2, null, ['any'], [at, 'task'], null, null]],
    ['a position that is not a pair', [2, null, 'any', [at], null, null]],
    ['a position that is text', [2, null, 'any', at, null, null]],
    ['a time without microseconds', [2, null, 'any', ['2026-12-11T09:08:07.123Z', 'task'], null, null]],
    ['a day that does not exist', [2, null, 'any', ['2026-02-29T00:00:00.000000Z', 'task'], null, null]],
    ['a blank id', [2, null, 'any', [at, ' '], null, null]],
    ['a control character in the id', [2, null, 'any', [at, '\u0000'], null, null]],
    ['no time in the default order', [2, null, 'any', [null, 'task'], null, null]],
    ['no time under created_desc', [2, 'created_desc', 'any', [null, 'task'], null, null]],
    ['a relative filter without its time', [2, null, 'today', [at, 'task'], null, null]],
    ['a relative filter with a malformed time', [2, null, 'overdue', [at, 'task'], 'now', null]],
    ['a zone that is not text', [2, null, 'today', [at, 'task'], base, 8]],
    ['a time no filter uses', [2, null, 'any', [at, 'task'], base, null]],
    ['a zone no filter uses', [2, null, 'none', [at, 'task'], null, 'UTC']],
  ])('refuses %s', (_label, value) => {
    expect(decodeTaskQueryCursor(raw(value))).toBeNull()
  })

  it.each([undefined, null, '', '!', 'abc=', 'Zh', [], {}, 2, Buffer.from([0xff]).toString('base64url')])('refuses malformed text %j', (value) => {
    expect(decodeTaskQueryCursor(value)).toBeNull()
  })

  it('accepts 512 characters and refuses a longer valid cursor', () => {
    const accepted = encodeTaskQueryCursor({ ...plain, id: 'x'.repeat(315) })
    const rejected = encodeTaskQueryCursor({ ...plain, id: 'x'.repeat(316) })
    expect(accepted).toHaveLength(512)
    expect(rejected).toHaveLength(514)
    expect(decodeTaskQueryCursor(accepted)?.id).toHaveLength(315)
    expect(decodeTaskQueryCursor(rejected)).toBeNull()
  })

  it('a cursor for a generated id and the longest zone name fits the limit', () => {
    const longest = encodeTaskQueryCursor({
      ...dated, sort: 'updated_desc', due: 'tomorrow', id: `tsk_${'f'.repeat(64)}`, viewerTz: 'America/Argentina/ComodRivadavia',
    })
    expect(decodeTaskQueryCursor(longest)).not.toBeNull()
  })

  it('pages follow the limit and offset rules of the plain list', () => {
    const cursor = encodeTaskQueryCursor(dated)
    expect(parseTaskQueryPageParams({})).toEqual({ ok: true, params: { limit: 100, offset: 0 } })
    expect(parseTaskQueryPageParams({ limit: '2', offset: '4' })).toEqual({ ok: true, params: { limit: 2, offset: 4 } })
    expect(parseTaskQueryPageParams({ cursor, limit: '2' })).toEqual({ ok: true, params: { limit: 2, offset: 0, cursor: dated } })
    expect(parseTaskQueryPageParams({ offset: '-1' })).toEqual({ ok: false, reason: 'invalid_offset' })
    expect(parseTaskQueryPageParams({ cursor: 'bad', limit: '0', offset: 'bad' })).toEqual({ ok: false, reason: 'invalid_limit' })
    for (const input of [
      { cursor: 'bad' }, { cursor: '' }, { cursor: null }, { cursor: [cursor] },
      { cursor, offset: '0' }, { cursor, offset: 'bad' }, { cursor, offset: null },
      { cursor: encodeTaskCursor({ updatedAt: at, id: 'task-z' }) },
    ]) expect(parseTaskQueryPageParams(input), JSON.stringify(input)).toEqual({ ok: false, reason: 'invalid_cursor' })
  })
})

describe('SQL of a request with due or sort', () => {
  const at = '2026-12-11T09:08:07.123456Z'
  const page = { limit: 2, offset: 0 }
  const cursor: TaskQueryCursor = { sort: null, due: 'any', key: at, id: 'task-z', base: null, viewerTz: null }

  it('the default order and updated_desc are the order of the plain list', () => {
    for (const sort of [null, 'updated_desc'] as const) {
      expect(taskQueryPageClause(['me'], sort, { ...page, offset: 4 })).toEqual({
        sql: `ORDER BY ${TASK_PAGE_SORT_KEY} LIMIT $2 OFFSET $3`, params: ['me', 3, 4],
      })
      expect(taskQueryPageClause(['me'], sort, { ...page, cursor: { ...cursor, sort } }))
        .toEqual(taskCursorPageClause(['me'], { ...page, cursor: { updatedAt: at, id: 'task-z' } }))
      expect(taskQueryCursorColumn(sort)).toContain('tasks.updated_at')
    }
  })

  it('created_desc continues strictly after both sort values', () => {
    expect(taskQueryPageClause(['me', 'org'], 'created_desc', { ...page, cursor: { ...cursor, sort: 'created_desc' } })).toEqual({
      sql: 'AND (tasks.created_at, tasks.id) < ($3::timestamptz, $4::text) ORDER BY tasks.created_at DESC, tasks.id DESC LIMIT $5',
      params: ['me', 'org', at, 'task-z', 3],
    })
  })

  it('due_asc reaches the rows without a due time last, and the whole OR is in brackets', () => {
    const order = 'ORDER BY tasks.due_at ASC NULLS LAST, tasks.id ASC'
    expect(taskQueryPageClause(['me', 'org'], 'due_asc', { ...page, cursor: { ...cursor, sort: 'due_asc' } })).toEqual({
      sql: `AND ((tasks.due_at, tasks.id) > ($3::timestamptz, $4::text) OR tasks.due_at IS NULL) ${order} LIMIT $5`,
      params: ['me', 'org', at, 'task-z', 3],
    })
    expect(taskQueryPageClause(['me', 'org'], 'due_asc', { ...page, cursor: { ...cursor, sort: 'due_asc', key: null } })).toEqual({
      sql: `AND (tasks.due_at IS NULL AND tasks.id > $3::text) ${order} LIMIT $4`,
      params: ['me', 'org', 'task-z', 3],
    })
  })

  it('the next cursor comes from the last included row and carries the query, and the helper column is not returned', () => {
    const query = { sort: 'due_asc', due: 'week', base: at, viewerTz: null } as const
    const rows = [{ id: 'a', cursor_key: at }, { id: 'b', cursor_key: null }, { id: 'c', cursor_key: null }]
    const first = taskQueryPage(rows, 1, query)
    expect(first.items).toEqual([{ id: 'a' }])
    expect(decodeTaskQueryCursor(first.nextCursor)).toEqual({ ...query, key: at, id: 'a' })
    expect(decodeTaskQueryCursor(taskQueryPage(rows, 2, query).nextCursor)).toEqual({ ...query, key: null, id: 'b' })
    expect(taskQueryPage(rows, 3, query).nextCursor).toBeNull()
    expect(taskQueryPage([], 3, query)).toEqual({ items: [], nextCursor: null })
  })

  it('the due filter adds one bracketed clause and numbers its binds after those of the condition', () => {
    const scope = { sql: 'SCOPE', params: ['me', 'org', '%q%'] }
    const filter = (due: (typeof TASK_DUE_FILTERS)[number], viewerTz: string | null = null) => withDueFilter(scope, { due, base: at, viewerTz })
    expect(filter('any')).toBe(scope)
    expect(filter('none')).toEqual({ sql: 'SCOPE AND (tasks.due_date IS NULL AND tasks.due_at IS NULL)', params: scope.params })
    for (const due of ['today', 'tomorrow', 'week', 'overdue', 'done_week'] as const) {
      const { sql, params } = filter(due, 'UTC')
      expect(params, due).toEqual(['me', 'org', '%q%', at, 'UTC'])
      expect(sql, due).toMatch(/^SCOPE AND \(.+\)$/)
      expect(sql, due).toContain('$4::timestamptz')
      expect(sql, due).toContain('COALESCE($5::text, tasks.time_zone)')
      expect(sql, due).not.toContain('now()')
    }
  })
})

describe('task activity projection', () => {
  const at = '2026-12-18T09:08:07.123456Z'
  const row = (id: string, eventType: string, actorName: unknown = '  备料员  ') => ({
    id,
    task_id: 'tsk_hidden',
    actor_id: 'usr_hidden',
    event_type: eventType,
    occurred_at_text: at,
    actor_name: actorName,
    payload: { secret: 'not projected' },
  })

  it('projects only the safe event type, microsecond timestamp and minimal actor display', () => {
    expect(toTaskActivityEvent(row('tev_hidden', 'created'))).toEqual({
      eventType: 'created', occurredAt: at, actorName: '备料员',
    })
    expect(toTaskActivityEvent(row('tev_hidden', 'commented', null)).actorName).toBeNull()
    expect(toTaskActivityEvent(row('tev_hidden', 'commented', '   ')).actorName).toBeNull()
    expect(() => toTaskActivityEvent(row('tev_hidden', 'unsafe_custom_event'))).toThrow('Unsafe task activity row')
  })

  it('uses the last included event id and full microseconds only inside the opaque continuation', () => {
    const result = taskActivityPage([
      row('tev_z', 'title_changed'), row('tev_y', 'description_changed'), row('tev_x', 'commented'),
    ], 2)
    expect(result.items.map((event) => event.eventType)).toEqual(['title_changed', 'description_changed'])
    expect(result.items.every((event) => !('id' in event) && !('actorId' in event) && !('payload' in event))).toBe(true)
    expect(decodeTaskCursor(result.nextCursor)).toEqual({ updatedAt: at, id: 'tev_y' })
    expect(taskActivityPage([row('tev_z', 'created')], 2).nextCursor).toBeNull()
  })
})

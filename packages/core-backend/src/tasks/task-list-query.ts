/**
 * The optional `due` filter and `sort` order of `GET /api/tasks`. A request with either one is an
 * extended request: its cursor is a different shape, so neither kind of request accepts the other's,
 * and its answer names the filter and order that were applied. PURE: SQL text and cursor bytes only.
 */
import type { TaskScopeCondition } from './task-access'
import {
  cursorTimestampSql,
  isCursorId,
  isCursorTimestamp,
  parsePageParams,
  readCursorJson,
  TASK_PAGE_SORT_KEY,
  writeCursorJson,
  type TaskPageParamsInput,
  type TaskPageParamsReason,
} from './task-pagination'

export const TASK_SORTS = ['updated_desc', 'created_desc', 'due_asc'] as const
export type TaskSort = (typeof TASK_SORTS)[number]

export const TASK_DUE_FILTERS = ['any', 'overdue', 'today', 'tomorrow', 'week', 'none', 'done_week'] as const
export type TaskDueFilter = (typeof TASK_DUE_FILTERS)[number]

export function isTaskSort(value: unknown): value is TaskSort {
  return (TASK_SORTS as readonly unknown[]).includes(value)
}

export function isTaskDueFilter(value: unknown): value is TaskDueFilter {
  return (TASK_DUE_FILTERS as readonly unknown[]).includes(value)
}

/** Whether `due` compares with the current time. */
export function isRelativeDueFilter(due: TaskDueFilter): boolean {
  return due !== 'any' && due !== 'none'
}

export interface TaskListQuery {
  /** `null` is the default order, which is that of `updated_desc`. */
  sort: TaskSort | null
  due: TaskDueFilter
  /** The time a relative filter compares with, as UTC text; `null` for the other filters. Every page
   * uses the time of the first one, so a task does not move in or out of the list between pages. */
  base: string | null
  /** The viewer's zone for a relative filter; `null` means each task's own. */
  viewerTz: string | null
}

export interface TaskQueryCursor extends TaskListQuery {
  /** The sort column of the last row, as UTC text; `null` only under `due_asc`, for a row without `due_at`. */
  key: string | null
  id: string
}

export interface TaskQueryPageParams {
  limit: number
  offset: number
  cursor?: TaskQueryCursor
}

const CURSOR_VERSION = 2

export function encodeTaskQueryCursor(cursor: TaskQueryCursor): string {
  return writeCursorJson([CURSOR_VERSION, cursor.sort, cursor.due, [cursor.key, cursor.id], cursor.base, cursor.viewerTz])
}

export function decodeTaskQueryCursor(value: unknown): TaskQueryCursor | null {
  const parsed = readCursorJson(value)
  if (!Array.isArray(parsed) || parsed.length !== 6 || parsed[0] !== CURSOR_VERSION) return null
  const [, sort, due, last, base, viewerTz] = parsed as unknown[]
  if ((sort !== null && !isTaskSort(sort)) || !isTaskDueFilter(due)) return null
  if (!Array.isArray(last) || last.length !== 2) return null
  const [key, id] = last as unknown[]
  if ((key !== null && !isCursorTimestamp(key)) || (key === null && sort !== 'due_asc') || !isCursorId(id)) return null
  if ((base !== null && !isCursorTimestamp(base)) || (viewerTz !== null && typeof viewerTz !== 'string')) return null
  if (isRelativeDueFilter(due) ? base === null : base !== null || viewerTz !== null) return null
  return { sort, due, key, id, base, viewerTz } as TaskQueryCursor
}

/** `parsePageParams` with the extended cursor: the same limits, reasons and order of refusals. */
export function parseTaskQueryPageParams(
  input: TaskPageParamsInput,
): { ok: true; params: TaskQueryPageParams } | { ok: false; reason: TaskPageParamsReason } {
  const hasCursor = input.cursor !== undefined
  const parsed = parsePageParams(hasCursor ? { limit: input.limit } : { limit: input.limit, offset: input.offset })
  if (parsed.ok === false) return parsed
  const { limit, offset } = parsed.params
  if (!hasCursor) return { ok: true, params: { limit, offset } }
  const cursor = decodeTaskQueryCursor(input.cursor)
  if (input.offset !== undefined || cursor === null) return { ok: false, reason: 'invalid_cursor' }
  return { ok: true, params: { limit, offset, cursor } }
}

/**
 * `cond` narrowed by the due filter, its binds numbered after the condition's own. The rules are those
 * of the badge count and the to-do page: a timed task falls on the viewer's day of its instant and is
 * overdue strictly after it; an all-day task keeps its stored date and is overdue from the next day on.
 *
 * Without a viewer zone the day comes from each task's `time_zone`, and one that PostgreSQL does not
 * know fails the whole statement, as it does for the badge count.
 *
 * `done_week` goes by when the task was completed instead. A task without dates may have no zone: UTC.
 */
export function withDueFilter(cond: TaskScopeCondition, query: Omit<TaskListQuery, 'sort'>): TaskScopeCondition {
  const { due } = query
  if (due === 'any') return cond
  if (due === 'none') {
    return { sql: `${cond.sql} AND (tasks.due_date IS NULL AND tasks.due_at IS NULL)`, params: cond.params }
  }
  const params = [...cond.params, query.base, query.viewerTz]
  const now = `$${params.length - 1}::timestamptz`
  const zone = `COALESCE($${params.length}::text, tasks.time_zone)`
  const today = `(${now} AT TIME ZONE ${zone})::date`
  const day = `(CASE WHEN tasks.due_time IS NULL THEN tasks.due_date ELSE (tasks.due_at AT TIME ZONE ${zone})::date END)`
  // `date_trunc('week', …)` is the Monday; the plain timestamp keeps the session's time zone out of it.
  const clause = {
    today: `${day} = ${today}`,
    tomorrow: `${day} = ${today} + 1`,
    week: `date_trunc('week', ${day}::timestamp) = date_trunc('week', ${today}::timestamp)`,
    done_week: `tasks.status = 'done' AND date_trunc('week', tasks.completed_at AT TIME ZONE COALESCE(${zone}, 'UTC')) = date_trunc('week', ${now} AT TIME ZONE COALESCE(${zone}, 'UTC'))`,
    overdue: `tasks.status = 'open' AND ((tasks.due_time IS NOT NULL AND tasks.due_at < ${now}) OR (tasks.due_time IS NULL AND tasks.due_date < ${today}))`,
  }[due]
  return { sql: `${cond.sql} AND (${clause})`, params }
}

const SORT_ORDER: Readonly<Record<TaskSort, { column: string; orderBy: string }>> = {
  updated_desc: { column: 'tasks.updated_at', orderBy: TASK_PAGE_SORT_KEY },
  created_desc: { column: 'tasks.created_at', orderBy: 'tasks.created_at DESC, tasks.id DESC' },
  due_asc: { column: 'tasks.due_at', orderBy: 'tasks.due_at ASC NULLS LAST, tasks.id ASC' },
}

/** The select column that `taskQueryPage` builds the next cursor from. */
export function taskQueryCursorColumn(sort: TaskSort | null): string {
  return `${cursorTimestampSql(SORT_ORDER[sort ?? 'updated_desc'].column)} AS cursor_key`
}

/** The rows after the cursor, in order, with one extra row that shows whether another page follows. */
export function taskQueryPageClause(
  params: unknown[],
  sort: TaskSort | null,
  page: TaskQueryPageParams,
): { sql: string; params: unknown[] } {
  const { column, orderBy } = SORT_ORDER[sort ?? 'updated_desc']
  const n = params.length + 1
  const { cursor } = page
  if (!cursor) {
    return { sql: `ORDER BY ${orderBy} LIMIT $${n} OFFSET $${n + 1}`, params: [...params, page.limit + 1, page.offset] }
  }
  if (cursor.key === null) {
    return {
      sql: `AND (tasks.due_at IS NULL AND tasks.id > $${n}::text) ORDER BY ${orderBy} LIMIT $${n + 1}`,
      params: [...params, cursor.id, page.limit + 1],
    }
  }
  const after = sort === 'due_asc'
    ? `((tasks.due_at, tasks.id) > ($${n}::timestamptz, $${n + 1}::text) OR tasks.due_at IS NULL)`
    : `(${column}, tasks.id) < ($${n}::timestamptz, $${n + 1}::text)`
  return {
    sql: `AND ${after} ORDER BY ${orderBy} LIMIT $${n + 2}`,
    params: [...params, cursor.key, cursor.id, page.limit + 1],
  }
}

export function taskQueryPage<T extends Record<string, unknown>>(
  rows: T[],
  limit: number,
  query: TaskListQuery,
): { items: Omit<T, 'cursor_key'>[]; nextCursor: string | null } {
  const last = rows[Math.min(rows.length, limit) - 1]
  const nextCursor = rows.length > limit && last
    ? encodeTaskQueryCursor({ ...query, key: last.cursor_key === null ? null : String(last.cursor_key), id: String(last.id) })
    : null
  return { items: rows.slice(0, limit).map(({ cursor_key: _key, ...row }) => row), nextCursor }
}

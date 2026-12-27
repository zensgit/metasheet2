/**
 * Task list pagination shares strict limit, offset and cursor parsing and a stable sort key.
 * These helpers are pure so routes and services apply the same paging rules.
 */

// ASSUMPTION(task-d): [R15] `limit` is `1..100`, DEFAULT 100, not 50: a default of 50 would
// silently drop rows 51-100 for any caller that omits `limit`, since
// M2's un-paginated list endpoints today effectively return up to 100 rows with a hard `LIMIT 100`
// and no `offset`. 100 keeps that behavior unchanged for a caller that never adds `limit`/`offset`
// at all.
export const TASK_PAGE_LIMIT_MIN = 1
export const TASK_PAGE_LIMIT_MAX = 100
export const TASK_PAGE_LIMIT_DEFAULT = 100
export const TASK_PAGE_OFFSET_DEFAULT = 0

// ASSUMPTION(task-d): [D9] the stable ORDER BY every M4 list/pagination endpoint must share —
// `updated_at` ties are broken by `id` (both DESC), so offset-based paging never skips or
// duplicates a row across pages even when two rows share the same `updated_at`. M2's `/api/tasks`
// today only orders by `updated_at DESC` (no tiebreaker), and D9 makes the tiebreaker a condition
// of offset paging — so this is a required addition for the endpoints R15 has M4 retrofit, not a
// new invention for greenfield ones only.
// The value is a usable ORDER BY body (`... ORDER BY ${TASK_PAGE_SORT_KEY} LIMIT ...`): no
// surrounding parentheses (a row constructor does not accept DESC) and table-qualified, so a query
// that joins another table carrying `id`/`updated_at` is not ambiguous.
/** See the ASSUMPTION note immediately above. */
export const TASK_PAGE_SORT_KEY = 'tasks.updated_at DESC, tasks.id DESC' as const

export type TaskPageParamsReason = 'invalid_limit' | 'invalid_offset' | 'invalid_cursor'

export interface TaskPageParamsInput {
  /** Raw query-string value OR an already-parsed number; `undefined`/`null` ⇒ the default. */
  limit?: unknown
  offset?: unknown
  cursor?: unknown
}

export interface TaskPageParams {
  limit: number
  offset: number
  cursor?: TaskCursor
}

export type ParsePageParamsResult = { ok: true; params: TaskPageParams } | { ok: false; reason: TaskPageParamsReason }

// ASSUMPTION(task-d, own choice — not ruling-derived): both branches accept only safe integers
// (`Number.isSafeInteger`). A number with no fractional part beyond `Number.MAX_SAFE_INTEGER`, such
// as `1e300`, is not a page parameter and is rejected like any other invalid value.
/** Accepts a JS integer, OR a CANONICAL non-negative-integer STRING (`^(0|[1-9]\d*)$` — no leading
 * zeros, so `"007"`/`"00"` are rejected rather than silently parsed as `7`/`0`; an HTTP query value
 * arrives as a string, and this is the one place that boundary is crossed). Anything else (floats,
 * scientific notation, whitespace, a leading `+`/`-`, `NaN`/`Infinity`, a non-canonical digit
 * string, or a value outside `Number.MAX_SAFE_INTEGER`) is rejected outright — R15: a non-integer
 * or out-of-range value is 422, never silently clamped or coerced. */
function toStrictNonNegativeInteger(value: unknown): number | null {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null
  }
  if (typeof value === 'string' && /^(0|[1-9]\d*)$/.test(value)) {
    const n = Number(value)
    return Number.isSafeInteger(n) ? n : null
  }
  return null
}

/**
 * `limit`: `1..100` inclusive, default `100`. `offset`: `>= 0`, default `0`. Either field out of
 * bounds or not a well-formed integer ⇒ 422 with a reason naming WHICH field failed — never a
 * silent clamp to the nearest valid value (R15).
 */
export function parsePageParams(input: TaskPageParamsInput): ParsePageParamsResult {
  let limit = TASK_PAGE_LIMIT_DEFAULT
  if (input.limit !== undefined && input.limit !== null) {
    const parsed = toStrictNonNegativeInteger(input.limit)
    if (parsed === null || parsed < TASK_PAGE_LIMIT_MIN || parsed > TASK_PAGE_LIMIT_MAX) {
      return { ok: false, reason: 'invalid_limit' }
    }
    limit = parsed
  }

  if (input.cursor !== undefined) {
    const cursor = decodeTaskCursor(input.cursor)
    if (input.offset !== undefined || cursor === null) return { ok: false, reason: 'invalid_cursor' }
    return { ok: true, params: { limit, offset: 0, cursor } }
  }

  let offset = TASK_PAGE_OFFSET_DEFAULT
  if (input.offset !== undefined && input.offset !== null) {
    const parsed = toStrictNonNegativeInteger(input.offset)
    if (parsed === null) {
      return { ok: false, reason: 'invalid_offset' }
    }
    offset = parsed
  }

  return { ok: true, params: { limit, offset } }
}

export interface TaskCursor {
  updatedAt: string
  id: string
}

/** SQL emits UTC text so microseconds never pass through a JavaScript Date. */
export function cursorTimestampSql(instant: string): string {
  return `to_char(${instant} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`
}

export const TASK_CURSOR_COLUMN = `${cursorTimestampSql('tasks.updated_at')} AS cursor_updated_at`

export function isCursorTimestamp(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}Z$/.exec(value)
  if (!match) return false
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number)
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return year > 0 && month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]
    && hour < 24 && minute < 60 && second < 60
}

export function isCursorId(value: unknown): value is string {
  return typeof value === 'string' && value.trim() !== '' && !/[\u0000-\u001f\u007f-\u009f\ud800-\udfff]/u.test(value)
}

export function writeCursorJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

/** The JSON value a cursor carries; `undefined` for anything that is not a canonical encoding of one. */
export function readCursorJson(value: unknown): unknown {
  if (typeof value !== 'string' || value.length > 512 || !/^[A-Za-z0-9_-]+$/.test(value)) return undefined
  try {
    const bytes = Buffer.from(value, 'base64url')
    if (bytes.toString('base64url') !== value) return undefined
    const text = bytes.toString('utf8')
    if (!Buffer.from(text, 'utf8').equals(bytes)) return undefined
    return JSON.parse(text)
  } catch {
    return undefined
  }
}

export function encodeTaskCursor(cursor: TaskCursor): string {
  return writeCursorJson([cursor.updatedAt, cursor.id])
}

export function decodeTaskCursor(value: unknown): TaskCursor | null {
  const parsed = readCursorJson(value)
  if (!Array.isArray(parsed) || parsed.length !== 2 || !isCursorTimestamp(parsed[0]) || !isCursorId(parsed[1])) return null
  return { updatedAt: parsed[0], id: parsed[1] }
}

/** The extra row establishes continuation under the same visibility predicate and snapshot. */
export function taskCursorPageClause(params: unknown[], page: TaskPageParams): { sql: string; params: unknown[] } {
  const n = params.length + 1
  if (page.cursor) {
    return {
      sql: `AND (tasks.updated_at, tasks.id) < ($${n}::timestamptz, $${n + 1}::text) ORDER BY ${TASK_PAGE_SORT_KEY} LIMIT $${n + 2}`,
      params: [...params, page.cursor.updatedAt, page.cursor.id, page.limit + 1],
    }
  }
  return {
    sql: `ORDER BY ${TASK_PAGE_SORT_KEY} LIMIT $${n} OFFSET $${n + 1}`,
    params: [...params, page.limit + 1, page.offset],
  }
}

export function taskCursorPage<T extends Record<string, unknown>>(rows: T[], limit: number): { items: Omit<T, 'cursor_updated_at'>[]; nextCursor: string | null } {
  const last = rows[Math.min(rows.length, limit) - 1]
  const nextCursor = rows.length > limit && last
    ? encodeTaskCursor({ updatedAt: String(last.cursor_updated_at), id: String(last.id) }) : null
  return { items: rows.slice(0, limit).map(({ cursor_updated_at: _cursor, ...row }) => row), nextCursor }
}

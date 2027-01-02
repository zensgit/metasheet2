import { createHash } from 'crypto'

import { loadFieldsForSheet, loadSheetRow } from './loaders'
import { getMultitableRequestMetadataCache } from './request-metadata-cache'
import { MultitableRecordNotFoundError, MultitableRecordValidationError } from './record-errors'
import type { MultitableField } from './field-codecs'
import { peopleSheetMemberCondition } from './people-sheet-read-bound'
import { mapRecordLockState } from './record-lock'

export type MultitableRecordsQueryFn = (
  sql: string,
  params?: unknown[],
) => Promise<{ rows: unknown[]; rowCount?: number | null }>

export type MultitableRecordFilterValue = string | number | boolean | null

/**
 * W9: an equality filter against a LIST of candidate values — `data ->> key = ANY(...)`, the set
 * form of the single-value `data ->> key = $v` below. It answers exactly the question N separate
 * single-value queries answer, in one statement; it is not a new operator and not a new predicate
 * shape (still `->>`, still text equality, still `String(value)` on each element).
 *
 * Only `queryRecords` accepts it. `queryRecordsWithCursor` keeps rejecting a list, unchanged —
 * keyset pagination over a multi-value filter is a different question that nothing asks yet.
 */
export type MultitableRecordFilterValueList = Array<string | number | boolean>

export type MultitableRecordQueryFilterValue =
  | MultitableRecordFilterValue
  | MultitableRecordFilterValueList

export type MultitableRecordQueryOrder = {
  fieldId?: string
  direction?: 'asc' | 'desc'
}

export type ListMultitableRecordsInput = {
  query: MultitableRecordsQueryFn
  sheetId: string
  limit?: number
  offset?: number
}

export type QueryMultitableRecordsInput = {
  query: MultitableRecordsQueryFn
  sheetId: string
  filters?: Record<string, MultitableRecordQueryFilterValue>
  search?: string
  orderBy?: MultitableRecordQueryOrder
  limit?: number
  offset?: number
}

export type LoadedMultitableRecord = {
  id: string
  sheetId: string
  version: number
  data: Record<string, unknown>
  createdBy?: string | null
  modifiedBy?: string | null
  createdAt?: string | null
  updatedAt?: string | null
  // Record-locking metadata (design #2278 follow-up). TOP-LEVEL — NOT a `data` field, so it is never
  // swept by the §2a.3 record-data masking.
  locked: boolean
  lockedBy: string | null
  lockedAt: string | null
}

export type CursorPaginatedResult<T> = {
  items: T[]
  nextCursor: string | null
  hasMore: boolean
}

export type CursorQueryInput = {
  peopleOrgId?: string | null
  query: MultitableRecordsQueryFn
  sheetId: string
  cursor?: string
  limit?: number
  sort?: MultitableRecordQueryOrder
  filter?: Record<string, MultitableRecordFilterValue>
}

export function encodeRecordCursor(id: string, sortValue: string | null): string {
  return Buffer.from(JSON.stringify({ id, sv: sortValue })).toString('base64url')
}

function encodeSortedRecordCursor(id: string, sortValue: string | null): string {
  return Buffer.from(JSON.stringify({ id, sv: sortValue, v: 2 })).toString('base64url')
}

function decodeRecordCursorDetails(
  cursor: string,
): { id: string; sortValue: string | null; version: 1 | 2 } {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'))
    if (
      !parsed || typeof parsed !== 'object' || Array.isArray(parsed) ||
      typeof parsed.id !== 'string' || (typeof parsed.sv !== 'string' && parsed.sv !== null) ||
      (parsed.v !== undefined && parsed.v !== 2)
    ) {
      throw new MultitableRecordValidationError('Invalid cursor format')
    }
    return { id: parsed.id, sortValue: parsed.sv, version: parsed.v === 2 ? 2 : 1 }
  } catch (err) {
    if (err instanceof MultitableRecordValidationError) throw err
    throw new MultitableRecordValidationError('Invalid cursor format')
  }
}

export function decodeRecordCursor(cursor: string): { id: string; sortValue: string | null } {
  const { id, sortValue } = decodeRecordCursorDetails(cursor)
  return { id, sortValue }
}

/**
 * Build a deterministic cache key hash from query parameters.
 */
export function buildRecordsCacheKey(
  sheetId: string,
  params: { filter?: Record<string, MultitableRecordFilterValue>; sort?: MultitableRecordQueryOrder; cursor?: string },
): string {
  const payload = JSON.stringify({
    f: params.filter ?? {},
    s: params.sort ?? {},
    c: params.cursor ?? '',
  })
  const hash = createHash('sha256').update(payload).digest('hex').slice(0, 16)
  return `mt:records:${sheetId}:${hash}`
}

function normalizeRecordData(value: unknown): Record<string, unknown> {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  if (typeof value === 'string' && value.trim()) {
    try {
      const parsed = JSON.parse(value)
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch (err) {
      console.warn('[multitable.query-service] Failed to parse meta_records.data JSON', err)
      return {}
    }
  }
  return {}
}

function normalizePagingValue(value: unknown, field: string): number | undefined {
  if (value == null || value === '') return undefined
  const parsed = typeof value === 'number' ? value : Number(value)
  if (!Number.isFinite(parsed) || parsed < 0 || !Number.isInteger(parsed)) {
    throw new MultitableRecordValidationError(`${field} must be a non-negative integer`)
  }
  return parsed
}

function isScalarFilterValue(value: unknown): value is string | number | boolean {
  return typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean'
}

function normalizeQueryFilters(
  fields: Array<{ id: string; type: string; options?: Array<{ value: string }> }>,
  filters: Record<string, MultitableRecordQueryFilterValue> | undefined,
  // W9: OFF by default, so `queryRecordsWithCursor` — which shares this normalizer but builds its
  // own keyset SQL — keeps refusing a list with the same error it raises today. Only the caller
  // that also learned to BUILD the `= ANY(...)` predicate opts in; the two cannot drift apart into
  // "accepted here, silently stringified there".
  options: { allowValueLists?: boolean } = {},
): Array<{ fieldId: string; value: MultitableRecordFilterValue | MultitableRecordFilterValueList }> {
  const fieldIds = new Set(fields.map((field) => field.id))
  return Object.entries(filters ?? {}).map(([fieldId, value]) => {
    if (!fieldIds.has(fieldId)) {
      throw new MultitableRecordValidationError(`Unknown fieldId: ${fieldId}`)
    }
    if (value == null) {
      return { fieldId, value: null }
    }
    if (Array.isArray(value)) {
      if (!options.allowValueLists) {
        throw new MultitableRecordValidationError(`Unsupported filter value for ${fieldId}`)
      }
      for (const entry of value) {
        // REFUSED, not filtered out. `data ->> k = ANY(...)` is text equality and can never express
        // "or the key is JSON null" — the single-value path spells that `data -> k IS NULL`, a
        // different predicate. Dropping the null would silently answer a narrower question than the
        // caller asked, and a caller that wants both must ask for both.
        if (!isScalarFilterValue(entry)) {
          throw new MultitableRecordValidationError(
            `Filter value list for ${fieldId} must contain only string, number or boolean values`,
          )
        }
      }
      return { fieldId, value: value as MultitableRecordFilterValueList }
    }
    if (isScalarFilterValue(value)) {
      return { fieldId, value }
    }
    throw new MultitableRecordValidationError(`Unsupported filter value for ${fieldId}`)
  })
}

function normalizeQueryOrder(
  fields: Array<{ id: string; type: string; options?: Array<{ value: string }> }>,
  orderBy: MultitableRecordQueryOrder | undefined,
): { fieldId: string | null; direction: 'asc' | 'desc' } {
  const direction = orderBy?.direction === 'desc' ? 'desc' : 'asc'
  if (!orderBy?.fieldId) {
    return { fieldId: null, direction }
  }
  const exists = fields.some((field) => field.id === orderBy.fieldId)
  if (!exists) {
    throw new MultitableRecordValidationError(`Unknown fieldId: ${orderBy.fieldId}`)
  }
  return { fieldId: orderBy.fieldId, direction }
}

function normalizeQuerySearch(search: unknown): string | null {
  if (typeof search !== 'string') return null
  const trimmed = search.trim()
  return trimmed ? trimmed : null
}

async function loadSheetAndFields(
  query: MultitableRecordsQueryFn,
  sheetId: string,
): Promise<{
  sheet: Awaited<ReturnType<typeof loadSheetRow>>
  fields: Awaited<ReturnType<typeof loadFieldsForSheet>>
}> {
  // W8-4 (L1): see the twin in `records.ts`. Inside one apply-run request the sheetId is pinned by
  // the plugin's target fence, so these two reads return the same rows for every row of the chunk.
  // `undefined` (the default) restores the original two statements exactly.
  const cache = getMultitableRequestMetadataCache()
  const sheet = await loadSheetRow(query, sheetId, cache?.sheets)
  if (!sheet) {
    throw new MultitableRecordNotFoundError(`Sheet not found: ${sheetId}`)
  }
  const fields = await loadFieldsForSheet({ query }, sheetId, cache?.fields)
  if (fields.length === 0) {
    throw new MultitableRecordNotFoundError(`Sheet not found: ${sheetId}`)
  }
  return { sheet, fields }
}

function toIsoString(value: unknown): string | null {
  if (value instanceof Date) return value.toISOString()
  if (typeof value === 'string' && value.trim()) return value
  return null
}

export function injectSystemFieldValues(
  data: Record<string, unknown>,
  row: any,
  fields: MultitableField[],
): Record<string, unknown> {
  const hasSystemFields = fields.some((field) =>
    field.type === 'createdTime' ||
    field.type === 'modifiedTime' ||
    field.type === 'createdBy' ||
    field.type === 'modifiedBy',
  )
  if (!hasSystemFields) {
    return data
  }

  const next = { ...data }
  const values: Record<string, unknown> = {
    createdTime: toIsoString(row.created_at),
    modifiedTime: toIsoString(row.updated_at),
    createdBy: typeof row.created_by === 'string' ? row.created_by : null,
    modifiedBy: typeof row.modified_by === 'string' ? row.modified_by : null,
  }

  for (const field of fields) {
    if (field.type in values) {
      next[field.id] = values[field.type]
    }
  }

  return next
}

function mapRecordRow(row: any, fields: MultitableField[]): LoadedMultitableRecord {
  const data = normalizeRecordData(row.data)
  const createdBy = typeof row.created_by === 'string' ? row.created_by : null
  const modifiedBy = typeof row.modified_by === 'string' ? row.modified_by : null
  const createdAt = toIsoString(row.created_at)
  const updatedAt = toIsoString(row.updated_at)
  return {
    id: String(row.id),
    sheetId: String(row.sheet_id),
    version: Number(row.version ?? 1),
    data: injectSystemFieldValues(data, row, fields),
    ...(createdBy !== null ? { createdBy } : {}),
    ...(modifiedBy !== null ? { modifiedBy } : {}),
    ...(createdAt !== null ? { createdAt } : {}),
    ...(updatedAt !== null ? { updatedAt } : {}),
    ...mapRecordLockState(row),
  }
}

export async function listRecords(
  input: ListMultitableRecordsInput,
): Promise<LoadedMultitableRecord[]> {
  return queryRecords({
    query: input.query,
    sheetId: input.sheetId,
    limit: input.limit,
    offset: input.offset,
  })
}

export async function queryRecords(
  input: QueryMultitableRecordsInput,
): Promise<LoadedMultitableRecord[]> {
  const query = input.query
  const { fields } = await loadSheetAndFields(query, input.sheetId)
  const filters = normalizeQueryFilters(fields, input.filters, { allowValueLists: true })
  const search = normalizeQuerySearch(input.search)
  const orderBy = normalizeQueryOrder(fields, input.orderBy)
  const limit = normalizePagingValue(input.limit, 'limit')
  const offset = normalizePagingValue(input.offset, 'offset')

  // W9: an EMPTY candidate list matches nothing, by definition. Short-circuit rather than send
  // `= ANY('{}')`: the answer is knowable without the round trip. This sits AFTER every
  // normalization above on purpose — an unknown sheet, an unknown fieldId, a bad limit/offset and a
  // bad list element all still raise exactly the error they raise today.
  if (filters.some((filter) => Array.isArray(filter.value) && filter.value.length === 0)) {
    return []
  }

  const params: unknown[] = [input.sheetId]
  const where: string[] = ['sheet_id = $1']

  for (const filter of filters) {
    if (filter.value === null) {
      params.push(filter.fieldId)
      where.push(`data -> $${params.length} IS NULL`)
      continue
    }
    if (Array.isArray(filter.value)) {
      // Same `->>` text comparison and the same `String(value)` coercion as the single-value branch
      // below — one row matches this predicate iff it would match the single-value predicate for at
      // least one element of the list.
      params.push(filter.fieldId, filter.value.map((entry) => String(entry)))
      where.push(`data ->> $${params.length - 1} = ANY($${params.length}::text[])`)
      continue
    }
    params.push(filter.fieldId, String(filter.value))
    where.push(`data ->> $${params.length - 1} = $${params.length}`)
  }

  if (search) {
    params.push(`%${search}%`)
    // Whole-row JSON text search. For rich-`longText` the stored value is sanitized HTML, so
    // this matches the text content (the dominant case) but also the surviving allow-list tags
    // (e.g. searching "strong" can hit a `<strong>` wrapper) and can miss a phrase split across
    // a tag boundary. A tag-stripped per-field projection (§7) for search needs a derived column
    // or post-filter — deferred (bounded residual); the `richLongTextToPlainText` helper exists
    // for the follow-on. Export already uses the projection.
    where.push(`data::text ILIKE $${params.length}`)
  }

  let orderSql = 'ORDER BY id ASC'
  if (orderBy.fieldId) {
    params.push(orderBy.fieldId)
    const fieldParamIndex = params.length
    orderSql = `ORDER BY data ->> $${fieldParamIndex} ${orderBy.direction.toUpperCase()} NULLS LAST, id ASC`
  }

  if (limit !== undefined) {
    params.push(limit)
  }
  const limitParamIndex = limit !== undefined ? params.length : null
  if (offset !== undefined) {
    params.push(offset)
  }
  const offsetParamIndex = offset !== undefined ? params.length : null

  const selectRecords = 'SELECT id, sheet_id, version, data, created_at, updated_at, created_by, modified_by, locked, locked_by, locked_at FROM meta_records'
  const whereSql = `WHERE ${where.join(' AND ')}`
  const sqlParts = [whereSql, orderSql]
  if (limitParamIndex !== null) {
    sqlParts.push(`LIMIT $${limitParamIndex}`)
  }
  if (offsetParamIndex !== null) {
    sqlParts.push(`OFFSET $${offsetParamIndex}`)
  }

  // Stock preparation scans 1,000 rows per page. Sorting skipped JSON payloads can spill
  // even on the empty tail page. Keep field sorts, shallow and larger reads unchanged.
  const page = sqlParts.join(' ')
  const pageIdsFirst = !orderBy.fieldId && offset !== undefined && offset >= 1000
    && limit !== undefined && limit > 0 && limit <= 1000
  let sql = `${selectRecords} ${page}`
  if (pageIdsFirst && where.length === 1) {
    // Whole sheet: seek from the first ID of this page. An empty tail yields NULL and no rows.
    // Scalar bounds let PostgreSQL plan for an ordered (sheet_id, id) scan even at deep offsets.
    sql = `${selectRecords} ${whereSql} AND id >=
           (SELECT id FROM meta_records ${whereSql} ORDER BY id ASC LIMIT 1 OFFSET (SELECT $${offsetParamIndex}::bigint))
           ORDER BY id ASC LIMIT (SELECT $${limitParamIndex}::bigint)`
  } else if (pageIdsFirst) {
    // id is the global primary key. Keep the sheet recheck outside LIMIT 1, or stale
    // statistics on a new sheet can cause a full sheet index scan for each page ID.
    sql = `SELECT r.* FROM (SELECT id FROM meta_records ${page}) AS page_ids
           CROSS JOIN LATERAL (${selectRecords} WHERE id = page_ids.id LIMIT 1) AS r
           WHERE r.sheet_id = $1 ORDER BY page_ids.id ASC`
  }
  const recordRes = await query(sql, params)
  return (recordRes.rows as any[]).map((row) => mapRecordRow(row, fields))
}

/**
 * Cursor-based pagination query.
 *
 * Uses keyset pagination with an ascending id tie-break and explicit null boundaries.
 * Fetches `limit + 1` rows to detect `hasMore` without a separate COUNT query.
 */
export async function queryRecordsWithCursor(
  input: CursorQueryInput,
): Promise<CursorPaginatedResult<LoadedMultitableRecord>> {
  const query = input.query
  const { fields } = await loadSheetAndFields(query, input.sheetId)
  const filters = normalizeQueryFilters(fields, input.filter)
  const orderBy = normalizeQueryOrder(fields, input.sort)
  const limit = Math.min(Math.max(Number(input.limit) || 100, 1), 5000)

  const params: unknown[] = [input.sheetId]
  const where: string[] = ['sheet_id = $1' + peopleSheetMemberCondition(input.peopleOrgId, fields, params)]

  for (const filter of filters) {
    if (filter.value === null) {
      params.push(filter.fieldId)
      where.push(`data -> $${params.length} IS NULL`)
      continue
    }
    params.push(filter.fieldId, String(filter.value))
    where.push(`data ->> $${params.length - 1} = $${params.length}`)
  }

  const direction = orderBy.direction.toUpperCase()
  let sortExpr = 'id'
  if (orderBy.fieldId) {
    params.push(orderBy.fieldId)
    sortExpr = `data ->> $${params.length}`
  }

  if (input.cursor) {
    const decoded = decodeRecordCursorDetails(input.cursor)
    const op = direction === 'DESC' ? '<' : '>'
    if (orderBy.fieldId) {
      let cursorSortValue = decoded.sortValue
      if (decoded.version === 1 && typeof decoded.sortValue === 'string') {
        const anchorRes = await query(
          `SELECT ${sortExpr} AS cursor_sort_value, data -> $${params.length} AS cursor_raw_value FROM meta_records WHERE ${where.join(' AND ')} AND id = $${params.length + 1} LIMIT 1`,
          [...params, decoded.id],
        )
        const anchor = anchorRes.rows[0] as { cursor_sort_value: string | null; cursor_raw_value: unknown } | undefined
        const rawValue = anchor?.cursor_raw_value
        if (cursorSortValue === '' && anchor?.cursor_sort_value === null) {
          cursorSortValue = null
        } else if (rawValue !== null && typeof rawValue === 'object' && typeof anchor?.cursor_sort_value === 'string') {
          // Legacy writers used JS coercion, which can be lossy or throw for an own toString property.
          try {
            if (String(rawValue) === cursorSortValue) cursorSortValue = anchor.cursor_sort_value
          } catch {
            cursorSortValue = decoded.sortValue
          }
        }
      }
      if (cursorSortValue === null) {
        params.push(decoded.id)
        where.push(`(${sortExpr} IS NULL AND id > $${params.length})`)
      } else {
        params.push(cursorSortValue, decoded.id)
        const sortValueIndex = params.length - 1
        const idIndex = params.length
        where.push(
          `(${sortExpr} ${op} $${sortValueIndex} OR (${sortExpr} = $${sortValueIndex} AND id > $${idIndex}) OR ${sortExpr} IS NULL)`,
        )
      }
    } else {
      params.push(decoded.id)
      where.push(`id ${op} $${params.length}`)
    }
  }

  params.push(limit + 1)
  const fetchLimitIndex = params.length

  const orderSql = orderBy.fieldId
    ? `ORDER BY ${sortExpr} ${direction} NULLS LAST, id ASC`
    : `ORDER BY id ${direction}`

  const cursorSortProjection = orderBy.fieldId ? `, ${sortExpr} AS cursor_sort_value` : ''
  const sql = [
    `SELECT id, sheet_id, version, data, created_at, updated_at, created_by, modified_by, locked, locked_by, locked_at${cursorSortProjection} FROM meta_records`,
    `WHERE ${where.join(' AND ')}`,
    orderSql,
    `LIMIT $${fetchLimitIndex}`,
  ].join(' ')

  const recordRes = await query(sql, params)
  const rawRows = recordRes.rows as any[]
  const rows = rawRows.map((row) => mapRecordRow(row, fields))

  const hasMore = rows.length > limit
  const items = hasMore ? rows.slice(0, limit) : rows

  let nextCursor: string | null = null
  if (hasMore && items.length > 0) {
    const last = items[items.length - 1]
    let sortValue: string | null = last.id
    if (orderBy.fieldId) {
      const fieldValue = rawRows[items.length - 1].cursor_sort_value
      sortValue = fieldValue == null ? null : String(fieldValue)
    }
    nextCursor = orderBy.fieldId
      ? encodeSortedRecordCursor(last.id, sortValue)
      : encodeRecordCursor(last.id, sortValue)
  }

  return { items, nextCursor, hasMore }
}

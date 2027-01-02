// View-only helpers for the batch-push record table.
// Callers must pass the whole group. Search hits and column filters are for reading;
// they never decide which records or groups are pushed.

export type BatchPushColumnMode = 'all' | 'filled' | 'different'

export interface BatchPushReviewField {
  id: string
  name: string
  type: string
  property?: Record<string, unknown>
}

export interface BatchPushReviewRecord {
  id: string
  data: Record<string, unknown>
  changed?: boolean
}

/** The batch payload has no readable value for these: nothing at all, or for links and attachments only internal ids. */
export const SEE_IN_TABLE_FIELD_TYPES: ReadonlySet<string> = new Set([
  'lookup',
  'rollup',
  'createdTime',
  'modifiedTime',
  'createdBy',
  'modifiedBy',
  'link',
  'attachment',
])

export type BatchPushFormatValue = (value: unknown, type: string, property?: Record<string, unknown>) => string

/** Vertical layout shows one column per record. More than this needs a narrower search. */
export const VERTICAL_RECORD_LIMIT = 20

export function isEmptyReviewValue(value: unknown): boolean {
  return value == null || value === '' || (Array.isArray(value) && value.length === 0)
}

/** Space-separated words, AND, case-insensitive. Empty query matches every record. */
export function reviewSearchTerms(query: string): string[] {
  return query.trim().toLowerCase().split(/\s+/).filter(Boolean)
}

export function reviewCellText(
  record: BatchPushReviewRecord,
  field: BatchPushReviewField,
  formatValue: BatchPushFormatValue,
): string {
  return formatValue(record.data[field.id], field.type, field.property)
}

/** A term matches one field's displayed text. Terms may land on different fields. */
export function reviewRecordMatches(
  record: BatchPushReviewRecord,
  fields: readonly BatchPushReviewField[],
  terms: readonly string[],
  formatValue: BatchPushFormatValue,
): boolean {
  if (terms.length === 0) return true
  const texts = fields.map(field => reviewCellText(record, field, formatValue).toLowerCase())
  return terms.every(term => texts.some(text => text.includes(term)))
}

export function reviewCellMatches(text: string, terms: readonly string[]): boolean {
  if (terms.length === 0) return false
  const lower = text.toLowerCase()
  return terms.some(term => lower.includes(term))
}

export function filterReviewRecords<T extends BatchPushReviewRecord>(
  records: readonly T[],
  fields: readonly BatchPushReviewField[],
  query: string,
  formatValue: BatchPushFormatValue,
  changedOnly: boolean,
): T[] {
  const terms = reviewSearchTerms(query)
  return records.filter(record => {
    if (changedOnly && !record.changed) return false
    return reviewRecordMatches(record, fields, terms, formatValue)
  })
}

function fieldHasContent(field: BatchPushReviewField, records: readonly BatchPushReviewRecord[]): boolean {
  return records.some(record => !isEmptyReviewValue(record.data[field.id]))
}

function fieldValuesDiffer(
  field: BatchPushReviewField,
  records: readonly BatchPushReviewRecord[],
  formatValue: BatchPushFormatValue,
): boolean {
  if (records.length < 2) return false
  const first = records[0]!
  const firstText = reviewCellText(first, field, formatValue)
  return records.slice(1).some(record => {
    if (reviewCellText(record, field, formatValue) !== firstText) return true
    // Display keeps the minute. A date-time that differs only in seconds is still different.
    const [value, other] = [record.data[field.id], first.data[field.id]]
    return field.type === 'dateTime' && !isEmptyReviewValue(value) && value !== other
  })
}

/**
 * Columns to render. The first field stays even when a mode or a name query would drop it.
 * `filled` and `different` read `records` as given — pass the whole group, not the search hits,
 * or the columns jump as the user types.
 */
export function visibleReviewFields(
  fields: readonly BatchPushReviewField[],
  records: readonly BatchPushReviewRecord[],
  mode: BatchPushColumnMode,
  fieldQuery: string,
  formatValue: BatchPushFormatValue,
): BatchPushReviewField[] {
  if (fields.length === 0) return []
  const [first, ...rest] = fields
  let pool = rest
  if (mode === 'filled') pool = rest.filter(field => fieldHasContent(field, records))
  else if (mode === 'different') pool = rest.filter(field => fieldValuesDiffer(field, records, formatValue))
  const query = fieldQuery.trim().toLowerCase()
  if (query) pool = pool.filter(field => field.name.toLowerCase().includes(query))
  return [first!, ...pool]
}

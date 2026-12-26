import type { MetaField, MetaRecord } from '../types'
import { parseDateTimeTextToUtcMs, resolveDateTimeTimezone } from './business-timezone'
import { isFieldAlwaysReadOnly, isFieldHumanWriteLocked, isPropertyHiddenField } from './field-permissions'
import { resolveAttachmentFieldProperty, resolveLinkFieldProperty, resolveRatingFieldProperty, resolveSelectFieldOptions } from './field-config'
import { isPersonSingleRecordField } from './person-fields'

export interface CellPoint { row: number; col: number }
export interface CellRange { top: number; left: number; bottom: number; right: number }
export type FillMode = 'copy' | 'series'
export interface RangeChange { recordId: string; fieldId: string; value: unknown; expectedVersion: number }
/**
 * A plan plus the destination cells it SKIPPED because their column is human-write-locked (a PLM-system
 * column on a 备料 project sheet, `property.humanWriteLock`). Those columns are skipped, never written and
 * never fatal. Empty inputs to required destinations are counted separately, after the normal write gates.
 * Every other read-only cell keeps the old all-or-nothing READ_ONLY refusal.
 */
export interface RangePlan { changes: RangeChange[]; skippedLockedCells: number; skippedRequiredCells?: number; skippedDates?: number }
type ErrorCode = 'INVALID_RANGE' | 'TOO_LARGE' | 'INVALID_CLIPBOARD' | 'OUT_OF_BOUNDS' | 'PASTE_SIZE_MISMATCH'
  | 'READ_ONLY' | 'INVALID_VALUE' | 'INCOMPATIBLE_TYPE' | 'INVALID_SERIES'
export class RangeOperationError extends Error {
  readonly code: ErrorCode
  constructor(code: ErrorCode) { super(code); this.name = 'RangeOperationError'; this.code = code }
}
function fail(code: ErrorCode): never { throw new RangeOperationError(code) }
const LIMIT = 1000
const DAY = 86_400_000
const WRITABLE = new Set([
  'string', 'number', 'boolean', 'date', 'dateTime', 'select', 'multiSelect', 'person',
  'link', 'attachment', 'currency', 'percent', 'rating', 'duration', 'url', 'email',
  'phone', 'barcode', 'qrcode', 'location', 'longText',
])
const ARRAY_TYPES = new Set(['multiSelect', 'person', 'link', 'attachment'])
const NUMERIC_TYPES = new Set(['number', 'currency', 'percent', 'rating', 'duration'])

export function isRangeWritableFieldType(type: string): boolean { return WRITABLE.has(type) }

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object'
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

/** Capture JSON-shaped values without aliases to reactive source data or other destinations. */
export function cloneRangeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(cloneRangeValue)
  if (isPlainObject(value)) return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneRangeValue(item)]))
  if (value == null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))) return value
  return fail('INVALID_VALUE')
}

export function rangeFromPoints(a: CellPoint, b: CellPoint): CellRange {
  return { top: Math.min(a.row, b.row), left: Math.min(a.col, b.col), bottom: Math.max(a.row, b.row), right: Math.max(a.col, b.col) }
}
export function rangeContains(range: CellRange, point: CellPoint): boolean {
  return point.row >= range.top && point.row <= range.bottom && point.col >= range.left && point.col <= range.right
}
export function rangeSize(range: CellRange): number { return (range.bottom - range.top + 1) * (range.right - range.left + 1) }

function matrixShape(matrix: unknown[][], limit = LIMIT): { height: number; width: number } {
  const height = matrix.length, width = matrix[0]?.length ?? 0
  if (!height || !width || matrix.some(row => row.length !== width)) fail('INVALID_CLIPBOARD')
  if (height * width > limit) fail('TOO_LARGE')
  return { height, width }
}

/** TSV quoting uses doubled quotes; a single optional final record terminator is not an extra row. */
export function parseClipboardMatrix(text: string, limit = LIMIT): string[][] {
  const matrix: string[][] = []
  let row: string[] = [], cell = '', quoted = false, closed = false, count = 0
  const pushCell = () => { row.push(cell); cell = ''; closed = false; if (++count > limit) fail('TOO_LARGE') }
  const pushRow = () => { pushCell(); matrix.push(row); row = []; if (matrix.length > limit) fail('TOO_LARGE') }
  for (let i = 0; i < text.length; i++) {
    const char = text[i]
    if (quoted) {
      if (char === '"') {
        if (text[i + 1] === '"') { cell += '"'; i++ }
        else { quoted = false; closed = true }
      } else cell += char
      continue
    }
    if (char === '\t') { pushCell(); continue }
    if (char === '\r' || char === '\n') {
      if (char === '\r' && text[i + 1] === '\n') i++
      pushRow()
      if (i === text.length - 1) { matrixShape(matrix, limit); return matrix }
      continue
    }
    if (closed) fail('INVALID_CLIPBOARD')
    if (char === '"') {
      if (cell.length) fail('INVALID_CLIPBOARD')
      quoted = true
    } else cell += char
  }
  if (quoted) fail('INVALID_CLIPBOARD')
  pushRow()
  matrixShape(matrix, limit)
  return matrix
}

/** `limit` bounds the cells of a range copy, which can be pasted back over cells. A copy of whole rows passes Infinity. */
export function serializeClipboardMatrix(values: unknown[][], limit = LIMIT): string {
  const { width, height } = matrixShape(values, limit)
  return values.map((row, index) => row.map(value => {
    const text = value == null ? '' : typeof value === 'object' ? JSON.stringify(value) : String(value)
    // A bare final newline terminates the previous row. A tab already marks a multi-column blank row.
    if (width === 1 && index === height - 1 && text === '') return '""'
    return /[\t\r\n"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text
  }).join('\t')).join('\n')
}

function dateOrdinal(value: unknown): number {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) fail('INVALID_VALUE')
  const [year, month, day] = value.split('-').map(Number)
  if (year < 1 || month < 1 || month > 12 || day < 1 || day > 31) fail('INVALID_VALUE')
  const date = new Date(0)
  date.setUTCFullYear(year, month - 1, day)
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) fail('INVALID_VALUE')
  return date.getTime() / DAY
}

// Only a fill snapshot can carry this marker. A real blank still means "clear" in copy mode.
const UNRESOLVED_DATE = Symbol('unresolved fill date')
export function snapshotProjectedDate(value: string | null) {
  if (!value) return UNRESOLVED_DATE
  try { dateOrdinal(value) } catch { return UNRESOLVED_DATE }
  return value
}

function ordinalDate(value: number): string {
  if (!Number.isSafeInteger(value)) fail('INVALID_SERIES')
  const date = new Date(value * DAY)
  if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 1 || date.getUTCFullYear() > 9999) fail('INVALID_SERIES')
  return date.toISOString().slice(0, 10)
}
function instant(value: string): number {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d{1,3})?)?(Z|[+-]\d{2}:\d{2})$/.exec(value)
  if (!match) fail('INVALID_VALUE')
  dateOrdinal(match[1])
  if (+match[2] > 23 || +match[3] > 59 || +(match[4] ?? 0) > 59) fail('INVALID_VALUE')
  const offset = match[5]
  if (offset !== 'Z' && (+offset.slice(1, 3) > 23 || +offset.slice(4) > 59)) fail('INVALID_VALUE')
  const result = Date.parse(value)
  if (!Number.isFinite(result)) fail('INVALID_VALUE')
  return result
}
export function isRequiredEmpty(field: MetaField, value: unknown): boolean {
  const empty = value == null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length)
  if (!empty) return false
  const rules = field.property?.validation
  return field.required === true || field.property?.required === true
    || (Array.isArray(rules) && rules.some(rule => rule?.type === 'required'))
}
function optionValues(field: MetaField): string[] {
  return (field.options ?? resolveSelectFieldOptions(field.property)).map(option => option.value)
}
function arrayValue(value: unknown, field: MetaField): string[] {
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) fail('INVALID_VALUE')
  const ids = [...new Set((value as string[]).map(item => item.trim()).filter(Boolean))]
  if (field.type === 'multiSelect' && ids.some(id => !optionValues(field).includes(id))) fail('INVALID_VALUE')
  if (field.type === 'person') {
    if (ids.some(id => id.length > 50) || (isPersonSingleRecordField(field) && ids.length > 1)) fail('INVALID_VALUE')
  }
  if (field.type === 'link') {
    const config = resolveLinkFieldProperty(field.property)
    if (ids.some(id => id.length > 50) || (config.limitSingleRecord && ids.length > 1)) fail('INVALID_VALUE')
  }
  if (field.type === 'attachment') {
    const { maxFiles } = resolveAttachmentFieldProperty(field.property)
    if (ids.some(id => id.length > 100) || (maxFiles !== null && ids.length > maxFiles)) fail('INVALID_VALUE')
  }
  return ids
}
function locationValue(value: unknown): unknown {
  if (typeof value === 'string') value = { address: value.trim() }
  if (!isPlainObject(value) || typeof value.address !== 'string' || value.address.length > 512) fail('INVALID_VALUE')
  const address = value.address.trim(), { latitude, longitude } = value
  if (latitude === undefined && longitude === undefined) {
    if (!address) return null
    return { address }
  }
  if (typeof latitude !== 'number' || typeof longitude !== 'number'
    || !Number.isFinite(latitude) || !Number.isFinite(longitude)
    || Math.abs(latitude) > 90 || Math.abs(longitude) > 180) fail('INVALID_VALUE')
  return { address, latitude, longitude }
}

/** Local shape/target checks only; membership, attachment binding and server validation remain authoritative. */
export function normalizeRangeValue(value: unknown, field: MetaField): unknown {
  const normalized = normalizeCell(value, field)
  if (isRequiredEmpty(field, normalized)) fail('INVALID_VALUE')
  return normalized
}
function normalizeCell(value: unknown, field: MetaField): unknown {
  if (!isRangeWritableFieldType(field.type)) fail('READ_ONLY')
  if (value == null || value === '' || (typeof value === 'string' && isRequiredEmpty(field, value))) {
    if (ARRAY_TYPES.has(field.type)) return []
    return value === '' && field.type === 'string' ? '' : null
  }
  if (ARRAY_TYPES.has(field.type)) return arrayValue(value, field)
  if (NUMERIC_TYPES.has(field.type)) {
    if (typeof value !== 'number' || !Number.isFinite(value)) fail('INVALID_VALUE')
    if (field.type === 'rating' && (!Number.isInteger(value) || value < 0
      || value > resolveRatingFieldProperty(field.property).max)) fail('INVALID_VALUE')
    if (field.type === 'duration' && (!Number.isInteger(value) || value < 0)) fail('INVALID_VALUE')
    return value
  }
  switch (field.type) {
    case 'string':
    case 'longText': if (typeof value !== 'string') fail('INVALID_VALUE'); return value
    case 'boolean': if (typeof value !== 'boolean') fail('INVALID_VALUE'); return value
    case 'date': dateOrdinal(value); return value
    case 'dateTime':
      if (typeof value === 'number' && Number.isFinite(new Date(value).getTime())) return value
      if (typeof value !== 'string') fail('INVALID_VALUE')
      instant(value); return value
    case 'select':
      if (typeof value !== 'string' || !optionValues(field).includes(value)) fail('INVALID_VALUE')
      return value
    case 'location': return locationValue(value)
    case 'url':
    case 'email':
    case 'phone':
    case 'barcode':
    case 'qrcode': {
      if (typeof value !== 'string') fail('INVALID_VALUE')
      const text = value.trim()
      if (!text) return null
      if (field.type === 'url' && !/^https?:\/\/[^\s]+$/i.test(text)) fail('INVALID_VALUE')
      if (field.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text)) fail('INVALID_VALUE')
      if (field.type === 'phone' && !/^[+\d(][\d\s\-().]{4,23}$/.test(text)) fail('INVALID_VALUE')
      if ((field.type === 'barcode' || field.type === 'qrcode') && text.length > 256) fail('INVALID_VALUE')
      return text
    }
    default: return fail('READ_ONLY')
  }
}
export function clipboardValue(text: string, field: MetaField): unknown {
  return normalizeRangeValue(parseClipboardValue(text, field), field)
}
function parseClipboardValue(text: string, field: MetaField): unknown {
  if (text === '' || isRequiredEmpty(field, text)) return null
  let value: unknown = text
  if (ARRAY_TYPES.has(field.type) || (field.type === 'location' && /^[\[{]/.test(text.trim()))) {
    try { value = JSON.parse(text) } catch { fail('INVALID_VALUE') }
  } else if (NUMERIC_TYPES.has(field.type)) {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(text)) fail('INVALID_VALUE')
    value = Number(text)
  } else if (field.type === 'boolean') {
    if (!/^(true|false)$/i.test(text)) fail('INVALID_VALUE')
    value = text.toLowerCase() === 'true'
  } else if (field.type === 'dateTime') {
    // As the grid shows it, which is also how a copied row and a spreadsheet write it: a wall clock in the field's zone.
    value = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/.test(text)
      ? parseDateTimeTextToUtcMs(text, resolveDateTimeTimezone(field.property)) ?? fail('INVALID_VALUE') : instant(text)
  }
  return value
}

interface PlanContext {
  rows: MetaRecord[]
  fields: MetaField[]
  canWrite: (recordId: string, field: MetaField) => boolean
}
function checkRange(range: CellRange, context: PlanContext) {
  if (![range.top, range.left, range.bottom, range.right].every(Number.isSafeInteger)
    || range.top < 0 || range.left < 0 || range.bottom < range.top || range.right < range.left) fail('INVALID_RANGE')
  if (range.bottom >= context.rows.length || range.right >= context.fields.length) fail('OUT_OF_BOUNDS')
}
function addChange(plan: RangePlan, context: PlanContext, rowIndex: number, col: number, value: unknown) {
  const row = context.rows[rowIndex], field = context.fields[col]
  if (row.locked || isFieldAlwaysReadOnly(field) || isPropertyHiddenField(field)
    || !isRangeWritableFieldType(field.type) || !context.canWrite(row.id, field)) fail('READ_ONLY')
  if (!Number.isSafeInteger(row.version) || row.version < 0) fail('INVALID_VALUE')
  const normalized = normalizeCell(value, field)
  if (isRequiredEmpty(field, normalized)) {
    plan.skippedRequiredCells = (plan.skippedRequiredCells ?? 0) + 1
    return
  }
  plan.changes.push({ recordId: row.id, fieldId: field.id, value: cloneRangeValue(normalized), expectedVersion: row.version })
}

// Callers without a status channel still get the original refusal for a wholly invalid selection.
function plannedChanges(plan: RangePlan): RangeChange[] {
  if (!plan.changes.length && plan.skippedRequiredCells) fail('INVALID_VALUE')
  return plan.changes
}

export function planRangePaste(args: PlanContext & { target: CellRange; matrix: string[][] }): RangeChange[] {
  return plannedChanges(planRangePasteWithSkips(args))
}

export function planRangePasteWithSkips(args: PlanContext & { target: CellRange; matrix: string[][] }): RangePlan {
  checkRange(args.target, args)
  const { width, height } = matrixShape(args.matrix)
  if (args.matrix.some(row => row.some(value => typeof value !== 'string'))) fail('INVALID_CLIPBOARD')
  const target = rangeSize(args.target) === 1
    ? { ...args.target, bottom: args.target.top + height - 1, right: args.target.left + width - 1 } : args.target
  checkRange(target, args)
  if (rangeSize(target) > LIMIT) fail('TOO_LARGE')
  if ((target.bottom - target.top + 1) % height || (target.right - target.left + 1) % width) fail('PASTE_SIZE_MISMATCH')
  const plan: RangePlan = { changes: [], skippedLockedCells: 0 }
  for (let row = target.top; row <= target.bottom; row++) {
    for (let col = target.left; col <= target.right; col++) {
      // Skipped BEFORE the clipboard text is parsed for it: a locked column's cell is never a write, so its
      // text can neither fail the paste (INVALID_VALUE) nor reach the server.
      if (isFieldHumanWriteLocked(args.fields[col])) { plan.skippedLockedCells++; continue }
      const text = args.matrix[(row - target.top) % height][(col - target.left) % width]
      addChange(plan, args, row, col, parseClipboardValue(text, args.fields[col]))
    }
  }
  return plan
}

function series(values: unknown[], field: MetaField): (index: number) => unknown {
  if (field.type !== 'number' && field.type !== 'date') fail('INVALID_SERIES')
  let numbers: number[]
  try {
    numbers = values.map(value => {
      if (field.type === 'date') return dateOrdinal(value)
      if (typeof value !== 'number' || !Number.isFinite(value)) fail('INVALID_SERIES')
      return value
    })
  } catch { return fail('INVALID_SERIES') }
  const step = numbers.length === 1 ? 1 : numbers[1] - numbers[0]
  if (!Number.isFinite(step)) fail('INVALID_SERIES')
  for (let i = 2; i < numbers.length; i++) {
    const expected = numbers[0] + i * step
    const tolerance = 8 * Number.EPSILON * Math.max(1, Math.abs(expected), Math.abs(numbers[i]))
    if (Math.abs(numbers[i] - expected) > tolerance) fail('INVALID_SERIES')
  }
  return index => {
    const value = numbers[0] + index * step
    if (!Number.isFinite(value)) fail('INVALID_SERIES')
    return field.type === 'date' ? ordinalDate(value) : value
  }
}
const modulo = (value: number, length: number) => ((value % length) + length) % length

export function planRangeFill(args: PlanContext & { source: CellRange; target: CellRange; mode: FillMode }): RangeChange[] {
  return plannedChanges(planRangeFillWithSkips(args))
}

export function planRangeFillWithSkips(args: PlanContext & { source: CellRange; target: CellRange; mode: FillMode }): RangePlan {
  const { source, target } = args
  checkRange(source, args); checkRange(target, args)
  if (args.mode !== 'copy' && args.mode !== 'series') fail('INVALID_RANGE')
  if (target.top > source.top || target.left > source.left || target.bottom < source.bottom || target.right < source.right) fail('INVALID_RANGE')
  const vertical = target.top !== source.top || target.bottom !== source.bottom
  const horizontal = target.left !== source.left || target.right !== source.right
  if (vertical && horizontal) fail('INVALID_RANGE')
  if (rangeSize(source) > LIMIT || rangeSize(target) - rangeSize(source) > LIMIT) fail('TOO_LARGE')
  if (!vertical && !horizontal) return { changes: [], skippedLockedCells: 0 }
  const height = source.bottom - source.top + 1, width = source.right - source.left + 1
  const generators = new Map<number, (index: number) => unknown>()
  if (args.mode === 'series') {
    for (let axis = vertical ? source.left : source.top; axis <= (vertical ? source.right : source.bottom); axis++) {
      // A vertical fill's axis IS a column: a locked one is skipped whole below, so it gets no generator
      // (its values could otherwise fail the series check for cells that are never written).
      if (vertical && isFieldHumanWriteLocked(args.fields[axis])) continue
      const values: unknown[] = []
      const firstField = args.fields[vertical ? axis : source.left]
      for (let i = 0; i < (vertical ? height : width); i++) {
        const row = vertical ? source.top + i : axis, col = vertical ? axis : source.left + i
        if (args.fields[col].type !== firstField.type) fail('INVALID_SERIES')
        values.push(args.rows[row].data[args.fields[col].id])
      }
      // Every destination on this axis depends on all its seeds. Never close a gap by changing the step.
      generators.set(axis, values.includes(UNRESOLVED_DATE) ? () => UNRESOLVED_DATE : series(values, firstField))
    }
  }
  const plan: RangePlan = { changes: [], skippedLockedCells: 0 }
  for (let row = target.top; row <= target.bottom; row++) {
    for (let col = target.left; col <= target.right; col++) {
      if (rangeContains(source, { row, col })) continue
      // Locked destination column: skipped before any type / series / value check — never a write.
      if (isFieldHumanWriteLocked(args.fields[col])) { plan.skippedLockedCells++; continue }
      const sourceCol = source.left + modulo(col - source.left, width)
      const sourceField = args.fields[sourceCol], targetField = args.fields[col]
      if (sourceField.type !== targetField.type) fail('INCOMPATIBLE_TYPE')
      if (sourceCol !== col && sourceField.type === 'link') {
        const from = resolveLinkFieldProperty(sourceField.property), to = resolveLinkFieldProperty(targetField.property)
        if (!from.foreignSheetId || from.foreignSheetId !== to.foreignSheetId || from.refKind !== to.refKind) fail('INCOMPATIBLE_TYPE')
      }
      const value = args.mode === 'series'
        ? generators.get(vertical ? col : row)!(vertical ? row - source.top : col - source.left)
        : args.rows[source.top + modulo(row - source.top, height)].data[args.fields[sourceCol].id]
      if (value === UNRESOLVED_DATE) { plan.skippedDates = (plan.skippedDates ?? 0) + 1; continue }
      addChange(plan, args, row, col, value)
    }
  }
  return plan
}

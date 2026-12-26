/**
 * iPaaS S4-a — `transform_records`: turns the rows an earlier step read into named columns (ADR
 * adr-ipaas-steps-s1-s4-20261116 §6.1, §6.2). The work is done by the pipelines' own `transformRecord`, injected; this
 * module narrows what may be asked of it and reads dates as the grid does. No I/O, no expression, no nested path.
 *
 * The only dialect of the first release is `field_mappings_v1`.
 */
import { isUsableColumnName } from './automation-step-outputs'
import { getZonedParts, utcMsFromParts } from './automation-timezone'
import { resolveMultitableBusinessTimezone } from './business-timezone'
import { isValidDateOnlyInput, normalizeDateTimeText, parseDateTimeText } from './date-time-wall-clock'

export const TRANSFORM_RECORDS_ACTION_TYPE = 'transform_records'
export const TRANSFORM_RECORDS_DIALECT = 'field_mappings_v1'
export const TRANSFORM_MAX_MAPPINGS = 64
export const TRANSFORM_MAX_FUNCTIONS = 8
export const TRANSFORM_MAX_LIST = 200
export const TRANSFORM_MAX_TEXT = 1000
/** Characters all functions of one step may handle together. `concat` can repeat a long cell many times over. */
export const TRANSFORM_MAX_WORK = 16 * 1024 * 1024

export type TransformLiteral = string | number | boolean | null
export interface TransformFunction { fn: string; args?: Record<string, unknown> }
export interface TransformFieldMapping {
  sourceField?: string
  targetField: string
  transform?: TransformFunction[]
  defaultValue?: TransformLiteral
}
/** What a failed read or convert step does to the ones after it. */
export type StepOnError = 'stop' | 'continue'
export const ON_ERROR_MESSAGE = '.onError must be stop or continue'
export const isStepOnError = (value: unknown): value is StepOnError => value === 'stop' || value === 'continue'

export interface TransformRecordsConfig {
  stepKey: string
  onError?: 'continue'
  /** `withRow`: the picked row's declared columns stand beside the source step's on every row (S4-d). */
  source: { fromStep: string; withRow?: true }
  mapping: { dialect: typeof TRANSFORM_RECORDS_DIALECT; fieldMappings: TransformFieldMapping[] }
  output: { columns: string[] }
}

/** The engine's one function this step uses. */
export type TransformRecordFn = (
  row: Record<string, unknown>,
  mappings: readonly TransformFieldMapping[],
  options?: { toDate: (value: unknown, format: unknown) => string; toNumber: (value: unknown) => unknown },
) => {
  ok: boolean
  value: Record<string, unknown>
  errors: ReadonlyArray<{ field?: unknown }>
}

const STEP_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function isLiteral(value: unknown): value is TransformLiteral {
  return value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
    || (typeof value === 'string' && value.length <= TRANSFORM_MAX_TEXT)
}
const isText = (value: unknown): boolean => typeof value === 'string' && value.length <= TRANSFORM_MAX_TEXT
const isListOf = (value: unknown, check: (entry: unknown) => boolean): boolean => Array.isArray(value) && value.length <= TRANSFORM_MAX_LIST && value.every(check)

/** Every function of the engine with every argument it may be given here. */
export const TRANSFORM_FUNCTION_ARGS: Readonly<Record<string, Readonly<Record<string, (value: unknown) => boolean>>>> = Object.freeze({
  trim: {},
  upper: {},
  lower: {},
  toNumber: {},
  toDate: { format: (value) => value === 'date' || value === 'datetime' },
  defaultValue: { value: isLiteral },
  concat: {
    fields: (value) => isListOf(value, isUsableColumnName),
    values: (value) => isListOf(value, isLiteral),
    separator: isText,
    includeCurrent: (value) => typeof value === 'boolean',
  },
  dictMap: {
    map: (value) => isRecord(value) && Object.keys(value).every(isText) && isListOf(Object.values(value), isLiteral),
    defaultValue: isLiteral,
  },
})
const REQUIRED_ARGS: Readonly<Record<string, string>> = { defaultValue: 'value', dictMap: 'map' }

function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): string | undefined {
  return Object.keys(value).find((key) => !allowed.includes(key))
}
const has = (value: object, key: string): boolean => Object.prototype.hasOwnProperty.call(value, key)

function functionError(step: unknown): string | null {
  if (!isRecord(step) || typeof step.fn !== 'string' || !has(TRANSFORM_FUNCTION_ARGS, step.fn)) {
    return `.fn must be one of ${Object.keys(TRANSFORM_FUNCTION_ARGS).join(', ')}`
  }
  const extra = onlyKeys(step, ['fn', 'args'])
  if (extra !== undefined) return `.${extra} is not an accepted key`
  if (step.args !== undefined && !isRecord(step.args)) return '.args must be an object'
  const args = (step.args ?? {}) as Record<string, unknown>
  const checks = TRANSFORM_FUNCTION_ARGS[step.fn]
  const wrong = Object.keys(args).find((key) => !has(checks, key) || !checks[key](args[key]))
  if (wrong !== undefined) return `.args.${wrong} is not valid for ${step.fn}`
  const required = REQUIRED_ARGS[step.fn]
  return required !== undefined && !has(args, required) ? `.args.${required} is required for ${step.fn}` : null
}

function mappingError(mapping: unknown): string | null {
  if (!isRecord(mapping)) return ' must be an object'
  const extra = onlyKeys(mapping, ['sourceField', 'targetField', 'transform', 'defaultValue'])
  if (extra !== undefined) return `.${extra} is not an accepted key`
  if (!isUsableColumnName(mapping.targetField)) return '.targetField must start with a letter or underscore and use at most 64 letters, digits or underscores'
  if (mapping.sourceField !== undefined && !isUsableColumnName(mapping.sourceField)) return '.sourceField must be a column of the source step'
  if (has(mapping, 'defaultValue') && !isLiteral(mapping.defaultValue)) return `.defaultValue must be a number, true, false, null or text of at most ${TRANSFORM_MAX_TEXT} characters`
  const transform = mapping.transform ?? []
  if (!Array.isArray(transform) || transform.length > TRANSFORM_MAX_FUNCTIONS) return `.transform must be a list of at most ${TRANSFORM_MAX_FUNCTIONS} functions`
  for (const [index, step] of transform.entries()) {
    const error = functionError(step)
    if (error) return `.transform[${index}]${error}`
  }
  if (mapping.sourceField === undefined && !has(mapping, 'defaultValue') && transform.length === 0) return ' needs a sourceField, a defaultValue or a transform'
  return null
}

/** The client's config with `output` written by the server, or the refusal the save answers. */
export function parseTransformRecordsConfig(config: unknown, path: string): { config: TransformRecordsConfig } | { error: string } {
  const refuse = (text: string) => ({ error: `${path}${text}` })
  if (!isRecord(config)) return refuse(' must be an object')
  const extra = onlyKeys(config, ['stepKey', 'source', 'mapping', 'output', 'onError'])
  if (extra !== undefined) return refuse(`.${extra} is not an accepted key (accepted: stepKey, source, mapping, onError)`)
  if (typeof config.stepKey !== 'string' || !STEP_KEY.test(config.stepKey)) return refuse('.stepKey must start with a letter and use at most 32 letters, digits or underscores')
  if (config.onError !== undefined && !isStepOnError(config.onError)) return refuse(ON_ERROR_MESSAGE)
  const { source, mapping } = config
  if (!isRecord(source) || onlyKeys(source, ['fromStep', 'withRow']) !== undefined || (source.withRow !== undefined && source.withRow !== true) || typeof source.fromStep !== 'string' || !STEP_KEY.test(source.fromStep)) {
    return refuse('.source must be { fromStep: <name of an earlier step> }')
  }
  if (!isRecord(mapping) || onlyKeys(mapping, ['dialect', 'fieldMappings']) !== undefined || mapping.dialect !== TRANSFORM_RECORDS_DIALECT) {
    return refuse(`.mapping must be { dialect: '${TRANSFORM_RECORDS_DIALECT}', fieldMappings: [...] }`)
  }
  const { fieldMappings } = mapping
  if (!Array.isArray(fieldMappings) || fieldMappings.length === 0 || fieldMappings.length > TRANSFORM_MAX_MAPPINGS) {
    return refuse(`.mapping.fieldMappings must have 1 to ${TRANSFORM_MAX_MAPPINGS} entries`)
  }
  for (const [index, entry] of fieldMappings.entries()) {
    const error = mappingError(entry)
    if (error) return refuse(`.mapping.fieldMappings[${index}]${error}`)
  }
  const mappings = fieldMappings as TransformFieldMapping[]
  const columns = mappings.map(({ targetField }) => targetField)
  const repeated = columns.findIndex((column, index) => columns.indexOf(column) !== index)
  if (repeated !== -1) return refuse(`.mapping.fieldMappings[${repeated}].targetField is used twice`)
  return {
    config: {
      stepKey: config.stepKey,
      ...(config.onError === 'continue' ? { onError: 'continue' as const } : {}),
      source: { fromStep: source.fromStep, ...(source.withRow === true ? { withRow: true as const } : {}) },
      mapping: { dialect: TRANSFORM_RECORDS_DIALECT, fieldMappings: mappings },
      output: { columns },
    },
  }
}

/** Re-parse of a STORED config: null on any drift, a stamped column list that no longer fits included. */
export function parsePersistedTransformRecordsConfig(config: unknown): TransformRecordsConfig | null {
  const parsed = parseTransformRecordsConfig(config, 'config')
  if ('error' in parsed) return null
  const output = (config as { output?: { columns?: unknown } }).output
  return isRecord(output) && JSON.stringify(output.columns) === JSON.stringify(parsed.config.output.columns) ? parsed.config : null
}

/** Every source column the config names, the ones inside a function's arguments included, with where it is named. */
export function transformSourceColumns(config: TransformRecordsConfig): Array<{ column: string; at: string }> {
  return config.mapping.fieldMappings.flatMap(({ sourceField, transform }, index) => {
    const at = `.mapping.fieldMappings[${index}]`
    return [
      ...(sourceField !== undefined ? [{ column: sourceField, at: `${at}.sourceField` }] : []),
      ...(transform ?? []).flatMap(({ args }, step) => ((args?.fields ?? []) as string[]).map((column) => ({ column, at: `${at}.transform[${step}].args.fields` }))),
    ]
  })
}

export type TransformRowsResult =
  | { ok: true; rows: Array<Record<string, unknown>> }
  /** Row numbers from 1 and target names only: the engine's messages and details quote the values. */
  | { ok: false; failedRows: number[]; failedFields: string[] }

const textLength = (value: unknown): number => (typeof value === 'string' ? value.length : 32)
/** What `concat` leaves out, its separator included. The text itself still counts: it is read to find that out. */
const isBlankText = (value: unknown): boolean => value === undefined || value === null || (typeof value === 'string' && value.trim() === '')
const longest = (values: readonly unknown[]): number => values.reduce<number>((most, value) => Math.max(most, textLength(value)), 0)

/** Decided from lengths alone, before the engine builds anything. */
export function transformTooLarge(rows: ReadonlyArray<Readonly<Record<string, unknown>>>, config: TransformRecordsConfig): boolean {
  let work = 0
  for (const row of rows) {
    for (const { sourceField, transform, defaultValue } of config.mapping.fieldMappings) {
      let length = sourceField === undefined ? 0 : textLength(row[sourceField])
      for (const { fn, args = {} } of transform ?? []) {
        if (fn === 'concat') {
          const parts = [...((args.fields ?? []) as string[]).map((field) => row[field]), ...((args.values ?? []) as unknown[])].filter((part) => part !== undefined && part !== null)
          const separators = textLength(args.separator ?? '') * parts.filter((part) => !isBlankText(part)).length
          length = parts.reduce<number>((sum, part) => sum + textLength(part), 0) + separators + (args.includeCurrent === false ? 0 : length)
        } else if (fn === 'defaultValue') {
          length = Math.max(length, textLength(args.value))
        } else if (fn === 'dictMap') {
          length = Math.max(length, textLength(args.defaultValue), longest(Object.values(args.map as object)))
        }
        // Reading a date takes far longer than its few characters suggest.
        work += fn === 'toDate' ? 1000 : length
        if (work > TRANSFORM_MAX_WORK) return true
      }
      work += Math.max(length, textLength(defaultValue))
      if (work > TRANSFORM_MAX_WORK) return true
    }
  }
  return false
}

/** Text for the grid's date rules, cut to the millisecond (they round, and 23:59:59.9999 would be the next day), with PostgreSQL's `+08` in full. */
function dateText(value: unknown): string {
  return normalizeDateTimeText(value).replace(/(\.\d{3})\d+/, '$1').replace(/(:\d{2}(?:\.\d+)?)([+-]\d{2})$/, '$1$2:00')
}

/** Counted from 1970 to `2026-12-25 16:30:05`, with milliseconds when there are any. */
const clockText = (ms: number): string => new Date(ms).toISOString().replace('T', ' ').replace(/(?:\.000)?Z$/, '')

function offsetText(minutes: number): string {
  const part = (value: number) => String(Math.trunc(value)).padStart(2, '0')
  return `${minutes < 0 ? '-' : '+'}${part(Math.abs(minutes) / 60)}:${part(Math.abs(minutes) % 60)}`
}

/**
 * A day, or a day and its clock time, by the grid's own date rules, plus the ways programs keep one: 20261225, with
 * 1630 or 163005 behind it, and milliseconds since 1970. A shorter number is no date: it may as well count seconds, or
 * days as a spreadsheet does. The engine would read text in the server's own zone, and make a date of almost anything.
 *
 * A clock time that names no zone stays the one it is. An exact moment becomes the clock of the business timezone and
 * keeps its offset, so it is still that moment.
 */
export function readDate(value: unknown, format: unknown, zone: string): string {
  const given = dateText(value)
  const text = given
    .replace(/^(\d{8})(\d{2})(\d{2})(\d{2})$/, '$1 $2:$3:$4')
    // Twelve digits can be milliseconds too, but with such a beginning only of 1976. They are never taken for those.
    .replace(/^((?:19|20)\d{6})(\d{2})(\d{2})$/, '$1 $2:$3')
    .replace(/^(\d{4})(\d{2})(\d{2})(?=$|[ T]\d)/, '$1-$2-$3')
  let read = parseDateTimeText(text, 'UTC')
  if (read.kind !== 'instant' && /^(?!(?:19|20)\d{10}$)-?\d{12,13}$/.test(given)) read = { kind: 'instant', ms: Number(given), hasZone: true }
  else if (read.kind !== 'instant' || !isValidDateOnlyInput(text, 'UTC')) throw new Error('not a date')
  let shown: string
  if (read.hasZone) {
    const { year, month, day, hour, minute, second } = getZonedParts(read.ms, zone)
    const offset = utcMsFromParts(year, month, day, hour, minute, second) - Math.floor(read.ms / 1000) * 1000
    // The parts do not say that a year is before Christ.
    if (Math.abs(offset) > 86_400_000) throw new Error('not a date')
    shown = clockText(read.ms + offset)
    // Before standard time a zone could be seconds off, which an offset cannot say.
    if (format !== 'date') shown = offset % 60_000 === 0 ? shown + offsetText(offset / 60_000) : new Date(read.ms).toISOString()
  } else {
    // The grid's rules read a clock time to the second.
    shown = clockText(read.ms + Math.round(Number(`0${/:\d{2}(\.\d+)$/.exec(text)?.[1] ?? ''}`) * 1000))
  }
  if (!/^(?!0000)\d{4}-/.test(shown)) throw new Error('not a date')
  return format === 'date' ? shown.slice(0, 10) : shown
}

/** A whole number past 2^53 has lost its last digits. */
const isInexact = (value: unknown) => Number.isInteger(value) && !Number.isSafeInteger(value)

/** Asked as soon as text becomes a number: the next function would go on with the wrong one. */
function exactNumber(value: unknown): unknown {
  if (isInexact(value)) throw new Error('not exact')
  return value
}

/** All or nothing: one row that cannot be converted fails them all. */
export function transformRows(
  rows: ReadonlyArray<Readonly<Record<string, unknown>>>,
  config: TransformRecordsConfig,
  transformRecord: TransformRecordFn,
): TransformRowsResult {
  const { fieldMappings } = config.mapping
  const failedRows: number[] = []
  const failedFields = new Set<string>()
  const zone = resolveMultitableBusinessTimezone()
  const toDate = (value: unknown, format: unknown) => readDate(value, format, zone)
  const converted = rows.map((row, index) => {
    // No prototype: a column name can never reach an inherited member through the engine's path reader.
    const { ok, value, errors } = transformRecord(Object.assign(Object.create(null) as Record<string, unknown>, row), fieldMappings, { toDate, toNumber: exactNumber })
    // A number that the mapping itself gives, as a default or out of a table, is asked here.
    const tooLong = config.output.columns.filter((column) => isInexact(value[column]))
    if (!ok || tooLong.length > 0) {
      failedRows.push(index + 1)
      for (const field of [...errors.map((error) => error.field), ...tooLong]) if (typeof field === 'string' && config.output.columns.includes(field)) failedFields.add(field)
    }
    return Object.fromEntries(config.output.columns.map((column) => [column, Object.is(value[column], -0) ? 0 : value[column] ?? null]))
  })
  return failedRows.length === 0 ? { ok: true, rows: converted } : { ok: false, failedRows, failedFields: [...failedFields] }
}

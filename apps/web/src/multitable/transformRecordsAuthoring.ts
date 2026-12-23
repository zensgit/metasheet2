/**
 * iPaaS S4-c — rule-editor support for the `transform_records` automation action.
 *
 * PURE MODULE: no runtime import (no Vue, no store, no labels module). The server/client parity test
 * (packages/core-backend/tests/unit/automation-transform-records-web-parity.test.ts) imports
 * `parseTransformRecordsConfig` live next to the server's and asserts byte-identical answers.
 *
 * What the client sends is only stepKey, source { fromStep, withRow? } and mapping { dialect, fieldMappings }.
 * `output` is readable on a loaded rule and is never sent back. The parser below is the server's
 * parseTransformRecordsConfig, including every refusal sentence.
 */

export const TRANSFORM_RECORDS_ACTION_TYPE = 'transform_records'
export const TRANSFORM_RECORDS_DIALECT = 'field_mappings_v1'
export const TRANSFORM_MAX_MAPPINGS = 64
export const TRANSFORM_MAX_FUNCTIONS = 8
export const TRANSFORM_MAX_LIST = 200
export const TRANSFORM_MAX_TEXT = 1000

export const TRANSFORM_FUNCTION_NAMES = Object.freeze([
  'trim', 'upper', 'lower', 'toNumber', 'toDate', 'defaultValue', 'concat', 'dictMap',
] as const)

export type TransformFnName = (typeof TRANSFORM_FUNCTION_NAMES)[number]
export type TransformLiteral = string | number | boolean | null

export interface TransformFunction { fn: string; args?: Record<string, unknown> }
export interface TransformFieldMapping {
  sourceField?: string
  targetField: string
  transform?: TransformFunction[]
  defaultValue?: TransformLiteral
}
export interface TransformRecordsConfig {
  stepKey: string
  onError?: 'stop' | 'continue'
  source: { fromStep: string; withRow?: true }
  mapping: { dialect: typeof TRANSFORM_RECORDS_DIALECT; fieldMappings: TransformFieldMapping[] }
  output: { columns: string[] }
}

const STEP_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/
const COLUMN_SHAPE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const RESERVED_NAMES: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor'])

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function isLiteral(value: unknown): value is TransformLiteral {
  return value === null || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))
    || (typeof value === 'string' && value.length <= TRANSFORM_MAX_TEXT)
}
const isText = (value: unknown): boolean => typeof value === 'string' && value.length <= TRANSFORM_MAX_TEXT
const isListOf = (value: unknown, check: (entry: unknown) => boolean): boolean => Array.isArray(value) && value.length <= TRANSFORM_MAX_LIST && value.every(check)

/** Same column grammar as the server's isUsableColumnName. */
export function isUsableColumnName(value: unknown): value is string {
  return typeof value === 'string' && COLUMN_SHAPE.test(value) && !RESERVED_NAMES.has(value)
}

/** A step name the editor will follow on rename: the grammar, and not a reserved name. */
export function isTransformStepKey(value: string): boolean {
  return STEP_KEY.test(value) && !RESERVED_NAMES.has(value)
}

const TRANSFORM_FUNCTION_ARGS: Readonly<Record<string, Readonly<Record<string, (value: unknown) => boolean>>>> = Object.freeze({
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

/** Same signature and answers as the server's parseTransformRecordsConfig. */
export function parseTransformRecordsConfig(config: unknown, path: string): { config: TransformRecordsConfig } | { error: string } {
  const refuse = (text: string) => ({ error: `${path}${text}` })
  if (!isRecord(config)) return refuse(' must be an object')
  const extra = onlyKeys(config, ['stepKey', 'source', 'mapping', 'output', 'onError'])
  if (extra !== undefined) return refuse(`.${extra} is not an accepted key (accepted: stepKey, source, mapping, onError)`)
  if (typeof config.stepKey !== 'string' || !STEP_KEY.test(config.stepKey)) return refuse('.stepKey must start with a letter and use at most 32 letters, digits or underscores')
  if (config.onError !== undefined && config.onError !== 'stop' && config.onError !== 'continue') return refuse('.onError must be stop or continue')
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
      ...(config.onError !== undefined ? { onError: config.onError } : {}),
      source: { fromStep: source.fromStep, ...(source.withRow === true ? { withRow: true as const } : {}) },
      mapping: { dialect: TRANSFORM_RECORDS_DIALECT, fieldMappings: mappings },
      output: { columns },
    },
  }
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

/**
 * The column half of gateCallConnectionSave: a shared name between the picked row and the source step,
 * then any named column that is on neither. `sourceColumns` undefined means the source step was not found
 * (every named column is then missing, as `source?.columns` is on the server).
 */
export function checkTransformColumns(
  path: string,
  config: TransformRecordsConfig,
  sourceColumns: readonly string[] | undefined,
  rowColumns: readonly string[],
): { code: 'column_clash' | 'column_missing'; message: string; column: string } | null {
  const twice = rowColumns.find((column) => sourceColumns?.includes(column))
  if (twice !== undefined) {
    return {
      code: 'column_clash',
      column: twice,
      message: `${path}.source.withRow: the picked row and the source step both have a column ${twice}`,
    }
  }
  const unknown = transformSourceColumns(config).find(({ column }) => !sourceColumns?.includes(column) && !rowColumns.includes(column))
  if (!unknown) return null
  return {
    code: 'column_missing',
    column: unknown.column,
    message: `${path}${unknown.at} names a column the source step does not have`,
  }
}

export function transformWithRowError(path: string, withRow: boolean, hasRowInput: boolean): string | null {
  if (withRow && !hasRowInput) return `${path}.source.withRow needs a rowInput on the first call_connection step`
  return null
}

export type TransformParseCode =
  | 'not_object'
  | 'unknown_key'
  | 'step_key'
  | 'source'
  | 'mapping'
  | 'mapping_count'
  | 'duplicate_target'
  | 'target_field'
  | 'source_field'
  | 'default_value'
  | 'transform_list'
  | 'fn'
  | 'args'
  | 'mapping_empty'
  | 'invalid'

export function classifyTransformError(message: string): TransformParseCode {
  if (message.includes('is not an accepted key')) return 'unknown_key'
  if (message.includes('.stepKey must')) return 'step_key'
  if (message.includes('.source must be')) return 'source'
  if (message.includes('.mapping must be')) return 'mapping'
  if (message.includes('fieldMappings must have')) return 'mapping_count'
  if (message.includes('targetField is used twice')) return 'duplicate_target'
  if (message.includes('.targetField must start')) return 'target_field'
  if (message.includes('.sourceField must be a column')) return 'source_field'
  if (message.includes('.defaultValue must be')) return 'default_value'
  if (message.includes('.transform must be a list')) return 'transform_list'
  if (message.includes('.fn must be one of')) return 'fn'
  if (message.includes('is not valid for') || message.includes('is required for') || message.includes('.args must be an object')) return 'args'
  if (message.includes('needs a sourceField')) return 'mapping_empty'
  if (message.endsWith(' must be an object')) return 'not_object'
  return 'invalid'
}

export function checkTransformRecordsConfig(
  config: unknown,
  path: string,
): { code: TransformParseCode; message: string } | { config: TransformRecordsConfig } {
  const parsed = parseTransformRecordsConfig(config, path)
  if ('config' in parsed) return parsed
  return { code: classifyTransformError(parsed.error), message: parsed.error }
}

export function isTransformRecordsSelectable(input: {
  callOn: boolean
  stepOutputsOn: boolean
  currentType: string
  earlierNamed: boolean
}): boolean {
  if (input.currentType === TRANSFORM_RECORDS_ACTION_TYPE) return true
  return input.callOn && input.stepOutputsOn && input.earlierNamed
}

// ── Draft the panel edits. The save sends buildTransformRecordsConfig, never the tr* keys. ─────────────

export interface TransformLiteralDraft {
  kind: 'text' | 'number' | 'yes' | 'no' | 'empty'
  text: string
  number: string
}

export interface TransformFnDraft {
  fn: string
  format: string
  value: TransformLiteralDraft
  fields: string[]
  values: TransformLiteralDraft[]
  separator: string
  /** null: the loaded step did not set it, so a save leaves it off. */
  includeCurrent: boolean | null
  pairs: Array<{ from: string; to: TransformLiteralDraft }>
  hasFallback: boolean
  fallback: TransformLiteralDraft
}

export interface TransformMappingDraft {
  sourceField: string
  targetField: string
  fns: TransformFnDraft[]
  hasDefault: boolean
  defaultValue: TransformLiteralDraft
}

export interface TransformRecordsDraft {
  trStepKey: string
  trStepKeyApplied: string
  trFromStep: string
  trWithRow: boolean
  /** When this step fails, the reads and conversions after it still run. */
  continueOnError?: boolean
  trMappings: TransformMappingDraft[]
}

export function emptyLiteral(): TransformLiteralDraft {
  return { kind: 'text', text: '', number: '' }
}

export function literalFromValue(value: unknown): TransformLiteralDraft {
  if (value === null) return { kind: 'empty', text: '', number: '' }
  if (value === true) return { kind: 'yes', text: '', number: '' }
  if (value === false) return { kind: 'no', text: '', number: '' }
  if (typeof value === 'number' && Number.isFinite(value)) return { kind: 'number', text: '', number: String(value) }
  if (typeof value === 'string') return { kind: 'text', text: value, number: '' }
  return emptyLiteral()
}

export function literalToValue(draft: TransformLiteralDraft): { ok: true; value: TransformLiteral } | { ok: false } {
  if (draft.kind === 'empty') return { ok: true, value: null }
  if (draft.kind === 'yes') return { ok: true, value: true }
  if (draft.kind === 'no') return { ok: true, value: false }
  // Over-long text is sent through so the parser's own sentence is the one that refuses it.
  if (draft.kind === 'text') return { ok: true, value: draft.text }
  const raw = draft.number.trim()
  if (!/^-?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?$/i.test(raw)) return { ok: false }
  const value = Number(raw)
  if (!Number.isFinite(value)) return { ok: false }
  // A number the browser would quietly turn into another one: such a value belongs in a text.
  if ((Number.isInteger(value) && !Number.isSafeInteger(value)) || (value === 0 && /^[^e]*[1-9]/i.test(raw))) return { ok: false }
  return { ok: true, value }
}

export function blankFunction(fn: string): TransformFnDraft {
  return {
    fn,
    format: fn === 'toDate' ? 'date' : '',
    value: emptyLiteral(),
    fields: [],
    values: [],
    separator: '',
    includeCurrent: null,
    pairs: [],
    hasFallback: false,
    fallback: emptyLiteral(),
  }
}

export function blankMapping(sourceField = '', targetField = ''): TransformMappingDraft {
  return { sourceField, targetField, fns: [], hasDefault: false, defaultValue: emptyLiteral() }
}

function fnFromStored(raw: unknown): TransformFnDraft {
  const record = isRecord(raw) ? raw : {}
  const fn = typeof record.fn === 'string' ? record.fn : 'trim'
  const draft = blankFunction(fn)
  // Left out means date and time; it stays left out.
  draft.format = ''
  const args = isRecord(record.args) ? record.args : {}
  if (typeof args.format === 'string') draft.format = args.format
  if (has(args, 'value')) draft.value = literalFromValue(args.value)
  if (Array.isArray(args.fields)) draft.fields = args.fields.filter((entry): entry is string => typeof entry === 'string')
  if (Array.isArray(args.values)) draft.values = args.values.map((entry) => literalFromValue(entry))
  if (typeof args.separator === 'string') draft.separator = args.separator
  if (typeof args.includeCurrent === 'boolean') draft.includeCurrent = args.includeCurrent
  if (isRecord(args.map)) draft.pairs = Object.entries(args.map).map(([from, to]) => ({ from, to: literalFromValue(to) }))
  if (has(args, 'defaultValue')) {
    draft.hasFallback = true
    draft.fallback = literalFromValue(args.defaultValue)
  }
  return draft
}

function mappingFromStored(raw: unknown): TransformMappingDraft {
  const record = isRecord(raw) ? raw : {}
  const fns = Array.isArray(record.transform) ? record.transform.map((entry) => fnFromStored(entry)) : []
  const hasDefault = has(record, 'defaultValue')
  return {
    sourceField: typeof record.sourceField === 'string' ? record.sourceField : '',
    targetField: typeof record.targetField === 'string' ? record.targetField : '',
    fns,
    hasDefault,
    defaultValue: hasDefault ? literalFromValue(record.defaultValue) : emptyLiteral(),
  }
}

export function defaultTransformRecordsDraft(): TransformRecordsDraft {
  return {
    trStepKey: '',
    trStepKeyApplied: '',
    trFromStep: '',
    trWithRow: false,
    trMappings: [blankMapping()],
  }
}

export function transformRecordsDraftFromConfig(config: Record<string, unknown>): TransformRecordsDraft {
  const stepKey = typeof config.stepKey === 'string' ? config.stepKey : ''
  const source = isRecord(config.source) ? config.source : {}
  const mapping = isRecord(config.mapping) ? config.mapping : {}
  const rawMappings = Array.isArray(mapping.fieldMappings) ? mapping.fieldMappings : []
  return {
    trStepKey: stepKey,
    trStepKeyApplied: isTransformStepKey(stepKey) ? stepKey : '',
    trFromStep: typeof source.fromStep === 'string' ? source.fromStep : '',
    trWithRow: source.withRow === true,
    ...(config.onError === 'continue' ? { continueOnError: true } : {}),
    trMappings: rawMappings.length > 0 ? rawMappings.map((entry) => mappingFromStored(entry)) : [blankMapping()],
  }
}

function putLiteral(args: Record<string, unknown>, key: string, draft: TransformLiteralDraft): void {
  const value = literalToValue(draft)
  args[key] = value.ok ? value.value : Number.NaN
}

function buildFn(fn: TransformFnDraft): Record<string, unknown> {
  const out: Record<string, unknown> = { fn: fn.fn }
  const args: Record<string, unknown> = {}
  if (fn.fn === 'toDate') {
    if (fn.format !== '') args.format = fn.format
  } else if (fn.fn === 'defaultValue') {
    putLiteral(args, 'value', fn.value)
  } else if (fn.fn === 'concat') {
    if (fn.fields.length > 0) args.fields = [...fn.fields]
    if (fn.values.length > 0) args.values = fn.values.map((entry) => {
      const value = literalToValue(entry)
      return value.ok ? value.value : Number.NaN
    })
    if (fn.separator !== '') args.separator = fn.separator
    if (fn.includeCurrent !== null) args.includeCurrent = fn.includeCurrent
  } else if (fn.fn === 'dictMap') {
    args.map = Object.fromEntries(fn.pairs.map((pair) => {
      const value = literalToValue(pair.to)
      return [pair.from, value.ok ? value.value : Number.NaN]
    }))
    if (fn.hasFallback) putLiteral(args, 'defaultValue', fn.fallback)
  }
  if (Object.keys(args).length > 0) out.args = args
  return out
}

function buildMapping(mapping: TransformMappingDraft): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  if (mapping.sourceField !== '') out.sourceField = mapping.sourceField
  out.targetField = mapping.targetField
  if (mapping.fns.length > 0) out.transform = mapping.fns.map((fn) => buildFn(fn))
  if (mapping.hasDefault) putLiteral(out, 'defaultValue', mapping.defaultValue)
  return out
}

/** The object the save sends. Server-stamped `output` and the tr* draft keys are omitted. */
export function buildTransformRecordsConfig(draft: Partial<TransformRecordsDraft> | Record<string, unknown>): Record<string, unknown> {
  const stepKey = typeof draft.trStepKey === 'string' ? draft.trStepKey : ''
  const fromStep = typeof draft.trFromStep === 'string' ? draft.trFromStep : ''
  const mappings = Array.isArray(draft.trMappings) ? draft.trMappings as TransformMappingDraft[] : []
  return {
    stepKey,
    ...(draft.continueOnError === true ? { onError: 'continue' } : {}),
    source: {
      fromStep,
      ...(draft.trWithRow === true ? { withRow: true } : {}),
    },
    mapping: {
      dialect: TRANSFORM_RECORDS_DIALECT,
      fieldMappings: mappings.map((mapping) => buildMapping(mapping)),
    },
  }
}

export function transformDraftColumns(draft: { trMappings?: readonly { targetField?: string }[] }): string[] {
  const seen = new Set<string>()
  const columns: string[] = []
  for (const mapping of draft.trMappings ?? []) {
    const name = mapping?.targetField
    if (!isUsableColumnName(name) || seen.has(name)) continue
    seen.add(name)
    columns.push(name)
  }
  return columns
}

function isBlankMapping(mapping: TransformMappingDraft): boolean {
  return mapping.sourceField === '' && mapping.targetField === '' && mapping.fns.length === 0 && !mapping.hasDefault
}

/** One new row per source column, target name equal to the source, skipping target names already present. */
export function fillTransformMappings(mappings: readonly TransformMappingDraft[], columns: readonly string[]): TransformMappingDraft[] {
  const kept = mappings.filter((mapping) => !isBlankMapping(mapping))
  const taken = new Set(kept.map((mapping) => mapping.targetField))
  const next = [...kept]
  for (const column of columns) {
    if (taken.has(column)) continue
    taken.add(column)
    next.push(blankMapping(column, column))
  }
  return next.length > 0 ? next : [blankMapping()]
}

/** A picked-row rename follows into source columns of a step that opted into that row. */
export function rewriteTransformRowColumn(draft: TransformRecordsDraft, from: string, to: string): void {
  if (from === to || draft.trWithRow !== true) return
  for (const mapping of draft.trMappings) {
    if (mapping.sourceField === from) mapping.sourceField = to
    for (const fn of mapping.fns) fn.fields = fn.fields.map((field) => (field === from ? to : field))
  }
}

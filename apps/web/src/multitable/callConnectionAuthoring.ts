/**
 * iPaaS S3-b1 — rule-editor support for the `call_connection` automation action.
 *
 * PURE MODULE: no runtime import (no Vue, no store, no labels module). The server/client parity test
 * (packages/core-backend/tests/unit/automation-call-connection-web-parity.test.ts) imports this file live
 * next to the server's save validators and asserts byte-identical answers, so a drift on either side goes red.
 *
 * The mirror follows packages/core-backend/src/multitable/automation-call-connection.ts
 * (parse, placement, trigger, conditions, the cron-gap, the plan messages) and the switch sentences in
 * automation-call-connection-save.ts. What the client sends is only stepKey?, operation { kind, configId,
 * workspaceId }, inputs { key?, pageIndex? } and rowInput?. contentKey, rowSource, connection, output and binding are
 * readable on a loaded rule and are never sent back.
 */

export const CALL_CONNECTION_ACTION_TYPE = 'call_connection'
export const TRANSFORM_RECORDS_ACTION_TYPE = 'transform_records'

export const CALL_CONNECTION_MAX_STEPS = 8
export const CALL_CONNECTION_MIN_INTERVAL_MINUTES = 15
export const CALL_CONNECTION_READ_MODES: readonly string[] = Object.freeze(['single_record', 'list_page'])
export const CALL_CONNECTION_SUSPENDING_TYPES: readonly string[] = Object.freeze(['start_approval', 'wait_for_callback'])

export const CALL_CONNECTION_DISABLED_MESSAGE =
  "call_connection is disabled on this deployment (INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED is not 'true')"
export const CALL_CONNECTION_STEP_OUTPUTS_DISABLED_MESSAGE =
  "step outputs are disabled on this deployment (AUTOMATION_STEP_OUTPUTS_ENABLED is not 'true'): remove stepKey and every steps.* value"
export const BRANCH_STEPS_DISABLED_MESSAGE =
  "reads and conversions in branches are disabled on this deployment (INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED is not 'true')"

const DAY_MINUTES = 24 * 60
const CONFIG_KEYS: ReadonlySet<string> = new Set(['stepKey', 'operation', 'inputs', 'rowSource', 'connection', 'output', 'binding', 'rowInput', 'onError'])
const ROW_INPUT_KEYS: ReadonlySet<string> = new Set(['columns', 'writeBack', 'forEditors'])
const OPERATION_KEYS: ReadonlySet<string> = new Set(['kind', 'configId', 'workspaceId', 'contentKey'])
const INPUT_KEYS: ReadonlySet<string> = new Set(['key', 'pageIndex'])
const STEP_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/
const CONFIG_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
// eslint-disable-next-line no-control-regex -- control characters are what this refuses, as on the server
const ID = /^(?!\s)[^\u0000-\u001f\u007f]{1,255}(?<!\s)$/
const MAX_PAGE_INDEX = 10
export const ROW_INPUT_MAX_COLUMNS = 16
const ROW_TEMPLATE = /\{\{\s*row\s*\./
const ROW_REFERENCE = /^\{\{row\.([A-Za-z_][A-Za-z0-9_]{0,63})\}\}$/
const STEP_TEMPLATE = /\{\{\s*steps\s*\./
const SUSPENDING_TYPES: ReadonlySet<string> = new Set(CALL_CONNECTION_SUSPENDING_TYPES)
const COLUMN_SHAPE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const ACTION_TYPE_SHAPE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/
const RESERVED_NAMES: ReadonlySet<string> = new Set(['__proto__', 'prototype', 'constructor'])
const REFERENCE_SHAPE = /^\{\{steps\.([A-Za-z][A-Za-z0-9_]{0,31})\.output\.(?:(count)|first\.([A-Za-z_][A-Za-z0-9_]{0,63}))\}\}$/
const REFERENCE_MAX_LENGTH = 128
const BUSINESS_KEY_MAX_LENGTH = 128
const STEP_KEY_MAX_PER_RULE = 8
const PRODUCER_TYPES: ReadonlySet<string> = new Set([CALL_CONNECTION_ACTION_TYPE, TRANSFORM_RECORDS_ACTION_TYPE])
const STEP_DESCRIPTION_KEYS = Object.freeze(['type', 'scope', 'stepKey', 'output', 'scalarRefs', 'rowRefs'])

const PLAN_MESSAGES: Readonly<Record<string, string>> = Object.freeze({
  RUN_VALUE_STEP_KEY_INVALID: 'only a call_connection or transform_records step can carry a stepKey',
  RUN_VALUE_STEP_KEY_DUPLICATE: 'two steps of the rule use the same stepKey',
  RUN_VALUE_REF_UNKNOWN: 'a steps.* value names a step or a column that does not exist',
  RUN_VALUE_REF_SELF: 'a step cannot use its own output',
  RUN_VALUE_FORWARD_REF: 'a step can only use the output of an earlier step',
  RUN_VALUE_PLAN_TOO_LARGE: 'a rule can have at most 8 named steps',
})

type CallConnectionRowInput = {
  columns: Record<string, string>
  writeBack?: Record<string, string>
  forEditors?: true
}

export interface CallConnectionRequest {
  stepKey?: string
  /** An explicit `stop` is accepted and not kept: it says what leaving it out says. */
  onError?: 'continue'
  /** Columns of the row a person picks for a preview: name to field id. */
  rowInput?: CallConnectionRowInput
  operation: { kind: 'read_source_config'; configId: string; workspaceId: string | null }
  inputs: { key?: string; pageIndex?: number }
}

export interface CallConnectionRuleShape {
  actionType: string
  actionConfig: Record<string, unknown> | null | undefined
  actions: ReadonlyArray<{ type: string; config?: unknown }> | null | undefined
}

export interface CallConnectionCheck<C extends string> {
  code: C
  /** Byte-identical to the server's message for the same input and `path`. */
  message: string
  /** The top-level action to change, where that is not the read. */
  at?: number
}

export type CallConnectionParseCode =
  | 'not_object'
  | 'unknown_key'
  | 'step_key'
  | 'row_input'
  | 'operation_required'
  | 'operation_key'
  | 'write_kind'
  | 'kind'
  | 'config_id'
  | 'workspace'
  | 'inputs_type'
  | 'inputs_key'
  | 'key_type'
  | 'key_reference'
  | 'key_plain'
  | 'page_index'

export type CallConnectionPlacementCode = 'nested' | 'transform_first' | 'pair' | 'max' | 'suspending' | 'foreign_steps' | 'step_condition' | 'foreign_row'
  | 'branch_key' | 'branch_row_input' | 'ambiguous_write_back'
export type CallConnectionTriggerCode = 'too_often' | 'trigger_type' | 'timezone' | 'cron'
export type CallConnectionConditionsCode = 'conditions'

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function unknownKey(value: Record<string, unknown>, allowed: ReadonlySet<string>): string | undefined {
  return Object.keys(value).find((key) => !allowed.has(key))
}

/** A string (trimmed: 1..128 chars, no control characters) or a finite number. Mirrors isUsableBusinessKey. */
export function isUsableBusinessKey(value: unknown): value is string | number {
  if (typeof value === 'number') return Number.isFinite(value)
  if (typeof value !== 'string') return false
  const raw = value.trim()
  if (raw.length === 0 || raw.length > BUSINESS_KEY_MAX_LENGTH) return false
  for (let index = 0; index < raw.length; index += 1) {
    const code = raw.charCodeAt(index)
    if (code < 0x20 || code === 0x7f) return false
  }
  return true
}

export function describeCallConnectionReference(value: string): { stepKey: string; column: string | null } | null {
  if (typeof value !== 'string' || value.length > REFERENCE_MAX_LENGTH) return null
  const match = REFERENCE_SHAPE.exec(value)
  if (!match) return null
  const stepKey = match[1]
  if (RESERVED_NAMES.has(stepKey)) return null
  if (match[2] === 'count') return { stepKey, column: null }
  const column = match[3]
  if (RESERVED_NAMES.has(column)) return null
  return { stepKey, column }
}

export function isStepReference(value: string): boolean {
  return describeCallConnectionReference(value) !== null
}

/** A step name the editor will treat as complete: the grammar, and not a reserved name. */
export function isCallConnectionStepKey(value: string): boolean {
  return STEP_KEY.test(value) && !RESERVED_NAMES.has(value)
}

function copyRowInput({ columns, writeBack, forEditors }: CallConnectionRowInput): CallConnectionRowInput {
  return {
    columns: { ...columns },
    ...(writeBack !== undefined ? { writeBack: { ...writeBack } } : {}),
    ...(forEditors === true ? { forEditors } : {}),
  }
}

export function checkCallConnectionRequest(
  config: unknown,
  path: string,
): CallConnectionCheck<CallConnectionParseCode> | { request: CallConnectionRequest } {
  const fail = (code: CallConnectionParseCode, text: string) => ({ code, message: `${path}${text}` })
  if (!isRecord(config)) return fail('not_object', ' must be an object')
  const extra = unknownKey(config, CONFIG_KEYS)
  if (extra !== undefined) return fail('unknown_key', `.${extra} is not an accepted key (accepted: stepKey, operation, inputs, rowInput, onError)`)
  if (config.stepKey !== undefined && (typeof config.stepKey !== 'string' || !STEP_KEY.test(config.stepKey))) {
    return fail('step_key', '.stepKey must start with a letter and use at most 32 letters, digits or underscores')
  }
  if (config.onError !== undefined && config.onError !== 'stop' && config.onError !== 'continue') return fail('unknown_key', '.onError must be stop or continue')
  const { rowInput } = config
  if (rowInput !== undefined) {
    if (!isRecord(rowInput) || unknownKey(rowInput, ROW_INPUT_KEYS) !== undefined || !isRecord(rowInput.columns)) {
      return fail('row_input', '.rowInput must be { columns: { <name>: <field id> }, writeBack?: { <field id>: <column> }, forEditors?: true }')
    }
    const columns = Object.entries(rowInput.columns)
    if (columns.length === 0 || columns.length > ROW_INPUT_MAX_COLUMNS) return fail('row_input', `.rowInput.columns must have 1 to ${ROW_INPUT_MAX_COLUMNS} entries`)
    if (columns.some(([name, fieldId]) => !isColumnName(name) || typeof fieldId !== 'string' || !ID.test(fieldId))) {
      return fail('row_input', '.rowInput.columns must map names of letters, digits or underscores to field ids')
    }
    if (rowInput.writeBack !== undefined) {
      const targets = isRecord(rowInput.writeBack) ? Object.entries(rowInput.writeBack) : []
      if (targets.length === 0 || targets.length > ROW_INPUT_MAX_COLUMNS) return fail('row_input', `.rowInput.writeBack must have 1 to ${ROW_INPUT_MAX_COLUMNS} entries`)
      if (targets.some(([fieldId, column]) => !ID.test(fieldId) || !isColumnName(column))) return fail('row_input', '.rowInput.writeBack must map field ids to result columns')
    }
    if (rowInput.forEditors !== undefined && rowInput.forEditors !== true) return fail('row_input', '.rowInput.forEditors must be true')
    if (rowInput.forEditors === true && rowInput.writeBack === undefined) return fail('row_input', '.rowInput.forEditors requires writeBack')
  }
  const { operation } = config
  if (!isRecord(operation)) return fail('operation_required', '.operation is required')
  const extraOperation = unknownKey(operation, OPERATION_KEYS)
  if (extraOperation !== undefined) return fail('operation_key', `.operation.${extraOperation} is not an accepted key`)
  if (operation.kind === 'write_target_config') {
    return fail('write_kind', '.operation.kind write_target_config is not available: a connection step only reads')
  }
  if (operation.kind !== 'read_source_config') return fail('kind', '.operation.kind must be read_source_config')
  if (typeof operation.configId !== 'string' || !CONFIG_ID.test(operation.configId)) {
    return fail('config_id', '.operation.configId is required')
  }
  const workspaceId = operation.workspaceId ?? null
  if (workspaceId !== null && (typeof workspaceId !== 'string' || !ID.test(workspaceId))) {
    return fail('workspace', '.operation.workspaceId must be an identifier')
  }
  const inputs = config.inputs ?? {}
  if (!isRecord(inputs)) return fail('inputs_type', '.inputs must be an object')
  const extraInput = unknownKey(inputs, INPUT_KEYS)
  if (extraInput !== undefined) return fail('inputs_key', `.inputs.${extraInput} is not an accepted key (accepted: key, pageIndex)`)
  const { key, pageIndex } = inputs
  if (key !== undefined) {
    if (typeof key !== 'string') return fail('key_type', '.inputs.key must be text')
    if (/\{\{|\}\}/.test(key)) {
      if (!isStepReference(key) && rowReferenceColumn(key) === null) {
        return fail('key_reference', '.inputs.key must be exactly one {{steps.<name>.output.first.<column>}}, {{steps.<name>.output.count}} or {{row.<column>}} reference, or plain text')
      }
    } else if (!isUsableBusinessKey(key)) {
      return fail('key_plain', '.inputs.key must be 1 to 128 characters without control characters')
    }
  }
  if (pageIndex !== undefined && (!Number.isInteger(pageIndex) || (pageIndex as number) < 1 || (pageIndex as number) > MAX_PAGE_INDEX)) {
    return fail('page_index', `.inputs.pageIndex must be an integer from 1 to ${MAX_PAGE_INDEX}`)
  }
  return {
    request: {
      ...(config.stepKey !== undefined ? { stepKey: config.stepKey as string } : {}),
      ...(config.onError === 'continue' ? { onError: 'continue' as const } : {}),
      ...(rowInput !== undefined ? { rowInput: copyRowInput(rowInput as CallConnectionRowInput) } : {}),
      operation: { kind: 'read_source_config', configId: operation.configId as string, workspaceId: workspaceId as string | null },
      inputs: {
        ...(key !== undefined ? { key: key as string } : {}),
        ...(pageIndex !== undefined ? { pageIndex: pageIndex as number } : {}),
      },
    },
  }
}

/** Same signature and answers as the server's parseCallConnectionRequest. */
export function parseCallConnectionRequest(config: unknown, path: string): { request: CallConnectionRequest } | { error: string } {
  const checked = checkCallConnectionRequest(config, path)
  if ('request' in checked) return { request: checked.request }
  return { error: checked.message }
}

/** The column a `{{row.<column>}}` value names, or null when it is not one. */
export function rowReferenceColumn(value: string): string | null {
  return ROW_REFERENCE.exec(value)?.[1] ?? null
}

export function usesStepOutputs(request: Pick<CallConnectionRequest, 'stepKey' | 'inputs' | 'rowInput'>): boolean {
  return request.stepKey !== undefined || request.rowInput !== undefined || (request.inputs.key?.includes('{{') ?? false)
}

/** Field types a picked-row column may name. The same set as YIDA_SHEET_SOURCE_FIELD_TYPES. */
export const PICKED_ROW_FIELD_TYPES: ReadonlySet<string> = new Set([
  'string', 'number', 'boolean', 'select', 'date', 'currency', 'percent', 'rating', 'url', 'email', 'phone',
])

/** Byte-identical to the server's ROW_INPUT_PREVIEW_ONLY.message. */
export const ROW_INPUT_PREVIEW_ONLY_MESSAGE =
  'a rule that reads from a picked row can only be previewed; save it switched off'

export function pickedRowFieldTypeError(path: string, name: string): string {
  return `${path}.rowInput.columns.${name} must be a plain text, number, date or choice field of this sheet`
}

export function pickedRowCheckboxKeyError(path: string): string {
  return `${path}.inputs.key cannot use a checkbox field: yes or no is not a key to look up`
}

export function pickedRowUndeclaredKeyError(path: string): string {
  return `${path}.inputs.key names a row column that rowInput does not declare`
}

export function pickedRowLateError(path: string): string {
  return `${path}.rowInput belongs on the first call_connection step of the rule`
}

/** Whole-value `{{row.<name>}}` only. */
export function rewriteCallConnectionRowColumn(value: string, from: string, to: string): string {
  if (from === to || rowReferenceColumn(value) !== from) return value
  return `{{row.${to}}}`
}

export function topLevelSteps(shape: CallConnectionRuleShape): Array<{ type: string; config: unknown }> {
  const list = shape.actions ?? []
  return list.length > 0
    ? list.map((action) => ({ type: action?.type, config: action?.config }))
    : [{ type: shape.actionType, config: shape.actionConfig ?? {} }]
}

export function branchActions(config: unknown): Array<Record<string, unknown>> {
  const found: Array<Record<string, unknown>> = []
  const pending: unknown[] = [config]
  const visited = new Set<unknown>()
  while (pending.length > 0) {
    const current = pending.pop()
    if (!isRecord(current) || visited.has(current)) continue
    visited.add(current)
    const holders = [...(Array.isArray(current.branches) ? current.branches : []), current.defaultBranch]
    for (const holder of holders) {
      if (!isRecord(holder) || !Array.isArray(holder.actions)) continue
      for (const action of holder.actions) {
        if (!isRecord(action)) continue
        found.push(action)
        pending.push(action.config)
      }
    }
  }
  return found
}

export function ruleCarriesCallConnection(shape: CallConnectionRuleShape): boolean {
  if (shape.actionType === CALL_CONNECTION_ACTION_TYPE) return true
  const configs = [shape.actionConfig, ...(shape.actions ?? []).map((action) => action?.config)]
  return (shape.actions ?? []).some((action) => action?.type === CALL_CONNECTION_ACTION_TYPE)
    || configs.some((config) => branchActions(config).some((action) => action.type === CALL_CONNECTION_ACTION_TYPE))
}

type Step = { type: string; config?: unknown }
type ScopedStep = Step & { index: number; scope?: string }

function branchHolders(config: Record<string, unknown>) {
  const list: unknown[] = Array.isArray(config.branches) ? config.branches : []
  return [...list, config.defaultBranch].flatMap((holder) => (
    isRecord(holder) && Array.isArray(holder.actions) ? [{ key: holder.key, actions: holder.actions as Step[] }] : []
  ))
}

function scopedSteps(steps: readonly Step[]): ScopedStep[] {
  const result: ScopedStep[] = []
  for (const [index, { type, config }] of steps.entries()) {
    result.push({ type, config, index })
    if (type !== 'condition_branch' || !isRecord(config)) continue
    const holders = branchHolders(config)
    if (!holders.some(({ actions }) => actions.some((action) => PRODUCER_TYPES.has(action?.type)))) continue
    for (const { key, actions } of holders) {
      const scope = `${index}.branch.${typeof key === 'string' ? key : ''}`
      for (const child of actions) result.push({ type: child?.type, config: child?.config, index, scope })
    }
  }
  return result
}

function withoutBranchReads(config: Record<string, unknown>) {
  const update = (holder: unknown) => {
    if (!isRecord(holder) || !Array.isArray(holder.actions)) return holder
    return { ...holder, actions: holder.actions.map((action) => action?.type === CALL_CONNECTION_ACTION_TYPE ? null : action) }
  }
  return {
    ...config,
    ...(Array.isArray(config.branches) ? { branches: config.branches.map(update) } : {}),
    ...(config.defaultBranch ? { defaultBranch: update(config.defaultBranch) } : {}),
  }
}

export function checkCallConnectionPlacement(
  shape: CallConnectionRuleShape,
): CallConnectionCheck<CallConnectionPlacementCode> | null {
  const steps = topLevelSteps(shape)
  const nested = [shape.actionConfig, ...steps.map((step) => step.config)].flatMap(branchActions)
  const flat = scopedSteps(steps)
  const inBranch = nested.find((action) => PRODUCER_TYPES.has(String(action.type)))
  if (inBranch) {
    const nestedCount = (config: unknown) => branchActions(config).filter((action) => PRODUCER_TYPES.has(String(action.type))).length
    const planned = flat.filter((step) => step.scope && PRODUCER_TYPES.has(step.type))
    if (steps.reduce((n, step) => n + nestedCount(step.config), 0) !== planned.length
      || (nestedCount(shape.actionConfig) && (shape.actionType !== 'condition_branch' || !planned.some((step) => step.index === 0)))) {
      return { code: 'nested', message: `${String(inBranch.type)} must be a top-level action or inside a condition_branch` }
    }
    for (const [index, step] of steps.entries()) {
      if (step.type !== 'condition_branch' || !isRecord(step.config)) continue
      const holders = branchHolders(step.config)
      for (const { key, actions } of holders) {
        if (!actions.some((action) => PRODUCER_TYPES.has(action?.type))) continue
        if (typeof key !== 'string' || !key || holders.filter((other) => other.key === key).length !== 1
          || !/^[A-Za-z0-9_:.-]{1,128}$/.test(`${index}.branch.${key}.${actions.length - 1}`)) {
          return { code: 'branch_key', message: 'a branch with a read or convert step needs a unique key that fits its step path' }
        }
      }
    }
    const reads = flat.filter((step) => step.type === CALL_CONNECTION_ACTION_TYPE)
    const first = reads.find((step) => !step.scope)
    if (reads.some((step) => step !== first && isRecord(step.config) && step.config.rowInput !== undefined)) {
      return { code: 'branch_row_input', message: 'rowInput belongs on the first top-level call_connection step of the rule' }
    }
    if (isRecord(first?.config) && isRecord(first.config.rowInput) && first.config.rowInput.writeBack !== undefined
      && flat.filter((step) => PRODUCER_TYPES.has(step.type)).at(-1)?.scope) {
      return { code: 'ambiguous_write_back', message: 'rowInput.writeBack needs a final top-level read or convert step' }
    }
  }
  if (shape.actionType === TRANSFORM_RECORDS_ACTION_TYPE) return { code: 'transform_first', message: 'transform_records cannot be the first action of a rule' }
  if ((shape.actionType === CALL_CONNECTION_ACTION_TYPE) !== (steps[0]?.type === CALL_CONNECTION_ACTION_TYPE)) {
    return { code: 'pair', message: 'actionType call_connection must match the first action of the rule' }
  }
  if (flat.filter((step) => step.type === CALL_CONNECTION_ACTION_TYPE).length > CALL_CONNECTION_MAX_STEPS) {
    return { code: 'max', message: `a rule can have at most ${CALL_CONNECTION_MAX_STEPS} call_connection actions` }
  }
  if ([...steps, ...nested].some((action) => SUSPENDING_TYPES.has(String(action.type)))) {
    return { code: 'suspending', message: 'call_connection cannot share a rule with start_approval or wait_for_callback' }
  }
  const conditions: string[] = []
  const rest = steps.map((step) => {
    if (step.type === CALL_CONNECTION_ACTION_TYPE) return null
    const config = withoutStepConditions(step, conditions)
    return inBranch && step.type === 'condition_branch' && isRecord(config) ? withoutBranchReads(config) : config
  })
  if (conditions.some((fieldId) => !stepConditionField(fieldId))) {
    return { code: 'step_condition', message: 'a condition_branch condition names a step the wrong way: use steps.<name>.output.count or steps.<name>.output.first.<column>' }
  }
  const foreignSteps = rest.findIndex(usesStepOutput)
  if (foreignSteps >= 0) {
    return { code: 'foreign_steps', at: foreignSteps, message: 'only call_connection inputs and condition_branch conditions can use a steps.* value; remove it from the other actions of the rule' }
  }
  const foreignRow = rest.findIndex((config) => holdsText(config, (text) => ROW_TEMPLATE.test(text)))
  if (foreignRow >= 0) {
    return { code: 'foreign_row', at: foreignRow, message: 'only call_connection inputs can use a row.* value; remove it from the other actions of the rule' }
  }
  return null
}

export function validateCallConnectionPlacement(shape: CallConnectionRuleShape): string | null {
  return checkCallConnectionPlacement(shape)?.message ?? null
}

// Mirror of automation-step-condition-values.ts: a branch condition may name what an earlier read or convert step
// produced, in its `fieldId`. The count is a number; a column has no declared type and is compared as text.
const STEP_CONDITION = /^steps\.([A-Za-z][A-Za-z0-9_]{0,31})\.output\.(?:(count)|first\.([A-Za-z_][A-Za-z0-9_]{0,63}))$/
/** `column` null: the number of rows. */
export function stepConditionField(fieldId: string): { id: string; name: string; type: string; stepKey: string; column: string | null } | null {
  const match = STEP_CONDITION.exec(fieldId)
  if (!match || RESERVED_NAMES.has(match[1]) || RESERVED_NAMES.has(match[3])) return null
  const column = match[3] ?? null
  return { id: fieldId, name: fieldId, type: column === null ? 'number' : 'string', stepKey: match[1], column }
}
export const namesAStep = (fieldId: unknown): fieldId is string => typeof fieldId === 'string' && /^\s*steps\s*\./.test(fieldId)

/** The config without the conditions that name a step, which go to `found`. */
function withoutStepConditions(step: { type: string; config?: unknown }, found: string[] = []): unknown {
  if (step.type !== 'condition_branch' || !isRecord(step.config) || !Array.isArray(step.config.branches)) return step.config
  const visit = (node: unknown): unknown => {
    if (!isRecord(node)) return node
    if (Array.isArray(node.conditions)) return { ...node, conditions: node.conditions.map(visit) }
    if (!namesAStep(node.fieldId)) return node
    found.push(node.fieldId)
    return { ...node, fieldId: '' }
  }
  return { ...step.config, branches: step.config.branches.map((branch) => (isRecord(branch) ? { ...branch, conditions: visit(branch.conditions) } : branch)) }
}

export function usesStepOutput(value: unknown): boolean {
  return holdsText(value, (text) => STEP_TEMPLATE.test(text) || stepConditionField(text.trim()) !== null)
}

function holdsText(value: unknown, matches: (text: string) => boolean): boolean {
  const pending: unknown[] = [value]
  const visited = new Set<unknown>()
  while (pending.length > 0) {
    const current = pending.pop()
    if (typeof current === 'string') {
      if (matches(current)) return true
    } else if (typeof current === 'object' && current !== null && !visited.has(current)) {
      visited.add(current)
      pending.push(...Object.values(current))
    }
  }
  return false
}

/** Mirror of automation-scheduler.ts parseCronField. Invalid day fields make the whole expression null. */
function parseCronField(
  raw: string,
  min: number,
  max: number,
  options: { sundaySeven?: boolean } = {},
): { values: Set<number>; wildcard: boolean } | null {
  if (!raw) return null
  const values = new Set<number>()
  const wildcard = raw === '*'
  for (const piece of raw.split(',')) {
    if (!piece) return null
    const [rangePart, stepPart] = piece.split('/')
    if (piece.split('/').length > 2) return null
    const step = stepPart === undefined ? 1 : Number(stepPart)
    if (!Number.isInteger(step) || step < 1) return null
    let start: number
    let end: number
    if (rangePart === '*') {
      start = min
      end = max
    } else if (rangePart.includes('-')) {
      const [a, b] = rangePart.split('-')
      if (!a || !b || rangePart.split('-').length !== 2) return null
      start = Number(a)
      end = Number(b)
    } else {
      start = Number(rangePart)
      end = start
    }
    if (!Number.isInteger(start) || !Number.isInteger(end)) return null
    if (start < min || start > max || end < min || end > max) return null
    if (start > end) return null
    for (let v = start; v <= end; v += step) values.add(options.sundaySeven && v === 7 ? 0 : v)
  }
  if (values.size === 0) return null
  return { values, wildcard }
}

function parseCronExpression(expression: string): { minute: Set<number>; hour: Set<number> } | null {
  const parts = expression.trim().split(/\s+/)
  if (parts.length !== 5) return null
  const [minuteRaw, hourRaw, domRaw, monthRaw, dowRaw] = parts
  const minute = parseCronField(minuteRaw, 0, 59)
  const hour = parseCronField(hourRaw, 0, 23)
  const dayOfMonth = parseCronField(domRaw, 1, 31)
  const month = parseCronField(monthRaw, 1, 12)
  const dayOfWeek = parseCronField(dowRaw, 0, 7, { sundaySeven: true })
  if (!minute || !hour || !dayOfMonth || !month || !dayOfWeek) return null
  return { minute: minute.values, hour: hour.values }
}

/** Smallest wall-clock gap between two fires, over minutes × hours, midnight included. */
export function smallestCallConnectionCronGapMinutes(expression: string): number | null {
  const parsed = parseCronExpression(expression)
  if (!parsed) return null
  const fires = [...parsed.hour].flatMap((hour) => [...parsed.minute].map((minute) => hour * 60 + minute)).sort((a, b) => a - b)
  return Math.min(...fires.map((fire, index) => (index + 1 < fires.length ? fires[index + 1] : fires[0] + DAY_MINUTES) - fire))
}

export function isValidIanaTimeZone(timeZone: string): boolean {
  if (typeof timeZone !== 'string' || !timeZone.trim()) return false
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: timeZone.trim() }).format(0)
    return true
  } catch {
    return false
  }
}

export function checkCallConnectionTrigger(
  triggerType: string,
  triggerConfig: Record<string, unknown> | null | undefined,
): CallConnectionCheck<CallConnectionTriggerCode> | null {
  const config = triggerConfig ?? {}
  const tooOften = `call_connection rules must run at least ${CALL_CONNECTION_MIN_INTERVAL_MINUTES} minutes apart`
  if (triggerType === 'schedule.interval') {
    const { intervalMs } = config
    return typeof intervalMs === 'number' && intervalMs >= CALL_CONNECTION_MIN_INTERVAL_MINUTES * 60_000
      ? null
      : { code: 'too_often', message: tooOften }
  }
  if (triggerType !== 'schedule.cron') {
    return { code: 'trigger_type', message: 'call_connection is only allowed on a schedule.cron or schedule.interval trigger' }
  }
  const timezone = typeof config.timezone === 'string' ? config.timezone.trim() : ''
  if (!timezone || !isValidIanaTimeZone(timezone)) {
    return { code: 'timezone', message: 'call_connection rules on schedule.cron need a valid IANA triggerConfig.timezone' }
  }
  const expression = typeof config.expression === 'string' ? config.expression : typeof config.cron === 'string' ? config.cron : ''
  const gap = smallestCallConnectionCronGapMinutes(expression)
  if (gap === null) return { code: 'cron', message: 'call_connection rules need a valid five-field cron expression' }
  return gap >= CALL_CONNECTION_MIN_INTERVAL_MINUTES ? null : { code: 'too_often', message: tooOften }
}

export function validateCallConnectionTrigger(
  triggerType: string,
  triggerConfig: Record<string, unknown> | null | undefined,
): string | null {
  return checkCallConnectionTrigger(triggerType, triggerConfig)?.message ?? null
}

export function checkCallConnectionConditions(conditions: unknown): CallConnectionCheck<CallConnectionConditionsCode> | null {
  if (!conditions) return null
  if (isRecord(conditions) && Array.isArray(conditions.conditions) && conditions.conditions.length === 0) return null
  return { code: 'conditions', message: 'call_connection rules cannot carry conditions (a schedule trigger has no record)' }
}

export function validateCallConnectionConditions(conditions: unknown): string | null {
  return checkCallConnectionConditions(conditions)?.message ?? null
}

/** The stamp's key-use sentences. `needsKey` is describeRead's answer; the editor uses the listed row. */
export function callConnectionKeyUseMessage(path: string, needsKey: boolean, keyPresent: boolean): string | null {
  if (needsKey && !keyPresent) return `${path}.inputs.key is required by this operation`
  if (!needsKey && keyPresent) return `${path}.inputs.key is not used by this operation`
  return null
}

// ── Plan mirror (deriveCallConnectionPlan → deriveStepOutputPlan, codes only) ────────────────────────────

function failCode(code: string): string {
  return code
}

function plainRecord(value: unknown, allowed: readonly string[]): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return null
  const out: Record<string, unknown> = Object.create(null)
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string' || !allowed.includes(key)) return null
    const descriptor = Object.getOwnPropertyDescriptor(value, key)
    if (!descriptor || !descriptor.enumerable || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null
    out[key] = descriptor.value
  }
  return out
}

function plainArray(value: unknown): unknown[] | null {
  if (!Array.isArray(value) || Object.getPrototypeOf(value) !== Array.prototype) return null
  const out: unknown[] = []
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, index)
    if (!descriptor || !Object.prototype.hasOwnProperty.call(descriptor, 'value')) return null
    out.push(descriptor.value)
  }
  return out
}

function has(record: Record<string, unknown>, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(record, key)
}

function isPlanStepKey(value: unknown): value is string {
  return typeof value === 'string' && STEP_KEY.test(value) && !RESERVED_NAMES.has(value)
}

export function isUsableColumnName(value: unknown): value is string {
  return typeof value === 'string' && COLUMN_SHAPE.test(value) && !RESERVED_NAMES.has(value)
}

function isColumnName(value: unknown): value is string {
  return isUsableColumnName(value)
}

function parseColumns(value: unknown): readonly string[] | string {
  const output = plainRecord(value, ['columns'])
  if (!output || !has(output, 'columns')) return failCode('RUN_VALUE_COLUMN_INVALID')
  const columns = plainArray(output.columns)
  if (!columns || columns.length === 0) return failCode('RUN_VALUE_COLUMN_INVALID')
  const seen = new Set<string>()
  for (const column of columns) {
    if (!isColumnName(column) || seen.has(column)) return failCode('RUN_VALUE_COLUMN_INVALID')
    seen.add(column)
  }
  return Object.freeze([...seen])
}

function parseReferenceOrCode(text: unknown): { stepKey: string; column: string | null } | string {
  if (typeof text !== 'string') return failCode('RUN_VALUE_REF_SYNTAX')
  const described = describeCallConnectionReference(text)
  if (!described) return failCode('RUN_VALUE_REF_SYNTAX')
  return described
}

/**
 * The server's deriveCallConnectionPlan, reduced to the error code (null when the plan is accepted).
 * A missing `output` on a call_connection step throws, the same way the server's cast does.
 */
export function callConnectionPlanErrorCode(steps: ReadonlyArray<{ type: string; config: unknown }>): string | null {
  const sequence = scopedSteps(steps)
  const mapped = sequence.map((step) => {
    const location = step.scope ? { scope: step.scope } : {}
    if (step.type === TRANSFORM_RECORDS_ACTION_TYPE) {
      const { stepKey, source, output } = step.config as { stepKey: string; source: { fromStep: string }; output: { columns: string[] } }
      return { ...location, type: step.type, stepKey, output: { columns: output.columns }, rowRefs: [{ fromStep: source.fromStep }] }
    }
    if (step.type !== CALL_CONNECTION_ACTION_TYPE) {
      const named = isRecord(step.config) && step.config.stepKey !== undefined
      const ids: string[] = []
      withoutStepConditions(step, ids)
      const scalarRefs = [...new Set(ids)].map((id) => `{{${id}}}`)
      return {
        ...location, type: step.type,
        ...(named ? { stepKey: (step.config as { stepKey: string }).stepKey } : {}),
        ...(scalarRefs.length > 0 ? { scalarRefs } : {}),
      }
    }
    const { stepKey, output, inputs } = step.config as { stepKey?: string; output: { columns: string[] }; inputs?: { key?: string } }
    return {
      ...location, type: step.type,
      ...(stepKey !== undefined ? { stepKey } : {}),
      output: { columns: output.columns },
      ...(typeof inputs?.key === 'string' && inputs.key.includes('{{') && rowReferenceColumn(inputs.key) === null ? { scalarRefs: [inputs.key] } : {}),
    }
  })
  const top = plainRecord({ steps: mapped }, ['steps'])
  if (!top || !has(top, 'steps')) return 'RUN_VALUE_INPUT'
  const list = plainArray(top.steps)
  if (!list) return 'RUN_VALUE_INPUT'
  type Parsed = { position: number; stepKey: string | null; columns: readonly string[] | null; scalarRefs: unknown; rowRefs: unknown }
  const parsed: Parsed[] = []
  for (let position = 0; position < list.length; position += 1) {
    const step = plainRecord(list[position], STEP_DESCRIPTION_KEYS)
    if (!step || typeof step.type !== 'string' || !ACTION_TYPE_SHAPE.test(step.type)) return 'RUN_VALUE_INPUT'
    if (step.scope !== undefined && (typeof step.scope !== 'string' || !/^\d+\.branch\.[A-Za-z0-9_:.-]+$/.test(step.scope))) return 'RUN_VALUE_INPUT'
    const producerType = PRODUCER_TYPES.has(step.type)
    let stepKey: string | null = null
    if (has(step, 'stepKey')) {
      if (!producerType || !isPlanStepKey(step.stepKey)) return 'RUN_VALUE_STEP_KEY_INVALID'
      stepKey = step.stepKey
    }
    let columns: readonly string[] | null = null
    if (has(step, 'output')) {
      if (!producerType) return 'RUN_VALUE_INPUT'
      const columnsResult = parseColumns(step.output)
      if (typeof columnsResult === 'string') return columnsResult
      columns = columnsResult
    }
    if (stepKey !== null && columns === null) return 'RUN_VALUE_COLUMN_INVALID'
    parsed.push({ position, stepKey, columns, scalarRefs: step.scalarRefs, rowRefs: step.rowRefs })
  }
  const keyed = parsed.filter((step) => step.stepKey !== null)
  if (keyed.length > STEP_KEY_MAX_PER_RULE) return 'RUN_VALUE_PLAN_TOO_LARGE'
  const byKey = new Map<string, { position: number; columns: readonly string[] }>()
  for (const step of keyed) {
    if (byKey.has(step.stepKey as string)) return 'RUN_VALUE_STEP_KEY_DUPLICATE'
    byKey.set(step.stepKey as string, { position: step.position, columns: step.columns as readonly string[] })
  }
  const link = (consumer: number, stepKey: string, column: string | null): string | null => {
    const producer = byKey.get(stepKey)
    if (!producer) return 'RUN_VALUE_REF_UNKNOWN'
    const scope = sequence[producer.position].scope
    if (scope !== undefined && scope !== sequence[consumer].scope) return 'RUN_VALUE_REF_UNKNOWN'
    if (producer.position === consumer) return 'RUN_VALUE_REF_SELF'
    if (producer.position > consumer) return 'RUN_VALUE_FORWARD_REF'
    if (column !== null && !producer.columns.includes(column)) return 'RUN_VALUE_REF_UNKNOWN'
    return null
  }
  for (const step of parsed) {
    if (step.scalarRefs !== undefined) {
      const refs = plainArray(step.scalarRefs)
      if (!refs) return 'RUN_VALUE_INPUT'
      for (const text of refs) {
        const ref = parseReferenceOrCode(text)
        if (typeof ref === 'string') return ref
        const linked = link(step.position, ref.stepKey, ref.column)
        if (linked) return linked
      }
    }
    if (step.rowRefs !== undefined) {
      const refs = plainArray(step.rowRefs)
      if (!refs) return 'RUN_VALUE_INPUT'
      for (const raw of refs) {
        const record = plainRecord(raw, ['fromStep'])
        if (!record || !has(record, 'fromStep') || !isPlanStepKey(record.fromStep)) return 'RUN_VALUE_REF_SYNTAX'
        const linked = link(step.position, record.fromStep as string, null)
        if (linked) return linked
      }
    }
  }
  return null
}

/** `call_connection: ` plus the server's plan sentence (or the raw code when the sentence table has no row). */
export function callConnectionPlanMessage(steps: ReadonlyArray<{ type: string; config: unknown }>): string | null {
  const code = callConnectionPlanErrorCode(steps)
  if (!code) return null
  return `call_connection: ${PLAN_MESSAGES[code] ?? code}`
}

// ── Draft <-> the client's half of the config ─────────────────────────────────────────────────────────

export interface CallConnectionRowColumn {
  name: string
  fieldId: string
}

export interface CallConnectionDraft {
  ccConfigId: string
  ccWorkspaceId: string | null
  ccObjectLabel: string
  ccMode: string
  ccKeyMode: 'literal' | 'reference' | 'row'
  ccKey: string
  ccStepKey: string
  ccStepKeyApplied: string
  ccPageIndex?: number
  /** true: the number is required; false: the read has no number column; null: not known yet. */
  ccNeedsKey: boolean | null
  ccColumns: string[]
  /** Name → field id, in the order the author listed them. Absent only when a loaded rowInput could not be read as columns. */
  ccRowColumns?: CallConnectionRowColumn[]
  /** When this step fails, the reads and conversions after it still run. */
  continueOnError?: boolean
  /** Which result column goes to which field of the picked row once a person confirms a preview. */
  ccWriteBack?: Array<{ fieldId: string; column: string }>
  ccForEditors?: boolean
  /** The loaded rowInput, kept only when it is not a columns map, so a save does not drop it. */
  ccRowInput?: Record<string, unknown>
  /** False while the selected read's columns are not known. A loaded output's columns count as known. */
  ccColumnsKnown: boolean
}

export function defaultCallConnectionDraft(): CallConnectionDraft {
  return {
    ccConfigId: '',
    ccWorkspaceId: null,
    ccObjectLabel: '',
    ccMode: '',
    ccKeyMode: 'literal',
    ccKey: '',
    ccStepKey: '',
    ccStepKeyApplied: '',
    ccNeedsKey: null,
    ccColumns: [],
    ccRowColumns: [],
    ccColumnsKnown: false,
  }
}

function storedRowColumns(rowInput: unknown): CallConnectionRowColumn[] | null {
  if (!isRecord(rowInput) || unknownKey(rowInput, ROW_INPUT_KEYS) !== undefined || !isRecord(rowInput.columns)) return null
  if (rowInput.writeBack !== undefined && !(isRecord(rowInput.writeBack) && Object.values(rowInput.writeBack).every((column) => typeof column === 'string'))) return null
  if (rowInput.forEditors !== undefined && (rowInput.forEditors !== true || !isRecord(rowInput.writeBack) || !Object.keys(rowInput.writeBack).length)) return null
  const entries = Object.entries(rowInput.columns)
  if (entries.some(([, fieldId]) => typeof fieldId !== 'string')) return null
  return entries.map(([name, fieldId]) => ({ name, fieldId: fieldId as string }))
}

export function callConnectionDraftFromConfig(config: Record<string, unknown>): CallConnectionDraft {
  const operation = isRecord(config.operation) ? config.operation : {}
  const inputs = isRecord(config.inputs) ? config.inputs : {}
  const key = typeof inputs.key === 'string' ? inputs.key : ''
  const stepKey = typeof config.stepKey === 'string' ? config.stepKey : ''
  const output = isRecord(config.output) ? config.output : null
  const rawColumns = output && Array.isArray(output.columns) ? output.columns : null
  const columns = rawColumns
    ? rawColumns.filter((column): column is string => typeof column === 'string' && isColumnName(column))
    : []
  const draft: CallConnectionDraft = {
    ccConfigId: typeof operation.configId === 'string' ? operation.configId : '',
    ccWorkspaceId: typeof operation.workspaceId === 'string' ? operation.workspaceId : null,
    ccObjectLabel: '',
    ccMode: '',
    ccKeyMode: rowReferenceColumn(key) !== null ? 'row' : key !== '' && isStepReference(key) ? 'reference' : 'literal',
    ccKey: key,
    ccStepKey: stepKey,
    ccStepKeyApplied: isCallConnectionStepKey(stepKey) ? stepKey : '',
    ccNeedsKey: key !== '' ? true : null,
    ccColumns: columns,
    ccColumnsKnown: rawColumns !== null,
  }
  if (typeof inputs.pageIndex === 'number') draft.ccPageIndex = inputs.pageIndex
  if (config.onError === 'continue') draft.continueOnError = true
  const rowColumns = storedRowColumns(config.rowInput)
  if (rowColumns && rowColumns.length > 0) {
    draft.ccRowColumns = rowColumns
    const { writeBack, forEditors } = config.rowInput as CallConnectionRowInput
    if (writeBack) draft.ccWriteBack = Object.entries(writeBack).map(([fieldId, column]) => ({ fieldId, column }))
    if (forEditors === true) draft.ccForEditors = true
  }
  else if (isRecord(config.rowInput)) draft.ccRowInput = config.rowInput
  else draft.ccRowColumns = []
  return draft
}

/** The object the save sends. Server-stamped keys and the cc* draft keys are omitted. */
export function buildCallConnectionConfig(draft: Partial<CallConnectionDraft> | Record<string, unknown>): Record<string, unknown> {
  const stepKey = typeof draft.ccStepKey === 'string' ? draft.ccStepKey : ''
  const key = typeof draft.ccKey === 'string' ? draft.ccKey : ''
  const inputs: Record<string, unknown> = {}
  if (draft.ccNeedsKey !== false && key !== '') inputs.key = key
  if (typeof draft.ccPageIndex === 'number') inputs.pageIndex = draft.ccPageIndex
  const rowColumns = Array.isArray(draft.ccRowColumns) ? draft.ccRowColumns as CallConnectionRowColumn[] : null
  let rowInput: Record<string, unknown> | undefined
  if (rowColumns && rowColumns.length > 0) {
    rowInput = {
      columns: Object.fromEntries(rowColumns
        .filter((entry) => typeof entry?.name === 'string')
        .map((entry) => [entry.name, typeof entry.fieldId === 'string' ? entry.fieldId : ''])),
    }
    const writeBack = Array.isArray(draft.ccWriteBack) ? draft.ccWriteBack as Array<{ fieldId: string; column: string }> : []
    if (writeBack.length > 0) {
      rowInput.writeBack = Object.fromEntries(writeBack.map(({ fieldId, column }) => [fieldId, column]))
      if (draft.ccForEditors === true) rowInput.forEditors = true
    }
  } else if (isRecord(draft.ccRowInput)) {
    rowInput = draft.ccRowInput
  }
  return {
    ...(stepKey !== '' ? { stepKey } : {}),
    ...(rowInput !== undefined ? { rowInput } : {}),
    ...(draft.continueOnError === true ? { onError: 'continue' } : {}),
    operation: {
      kind: 'read_source_config',
      configId: typeof draft.ccConfigId === 'string' ? draft.ccConfigId : '',
      workspaceId: typeof draft.ccWorkspaceId === 'string' ? draft.ccWorkspaceId : null,
    },
    inputs,
  }
}

export function isCallConnectionSelectable(input: {
  switchOn: boolean
  triggerType: string
  currentType: string
  siblingTypes: readonly string[]
}): boolean {
  if (input.currentType === CALL_CONNECTION_ACTION_TYPE) return true
  if (!input.switchOn) return false
  if (input.triggerType !== 'schedule.cron' && input.triggerType !== 'schedule.interval') return false
  if (input.siblingTypes.some((type) => SUSPENDING_TYPES.has(type))) return false
  return true
}

/** Whole-value reference only. Anything else, including a reference buried in text, is left as it is. */
export function rewriteCallConnectionStepKey(value: string, from: string, to: string): string {
  const described = describeCallConnectionReference(value)
  if (!described || described.stepKey !== from || from === to) return value
  return value.replace(`{{steps.${from}.`, `{{steps.${to}.`)
}

export interface CallConnectionDraftStep {
  type: string
  /** Absent at the top level. Branch names stay local to their parent step. */
  scope?: string
  stepKey?: string
  key?: string
  /** null: column names are not known, so a column reference is not judged. */
  columns: readonly string[] | null
  /** Set on a transform step: the step it reads from. */
  fromStep?: string
}

export interface CallConnectionDraftIssue {
  code: 'step_key_duplicate' | 'step_key_many' | 'step_key_invalid' | 'foreign_step_key' | 'ref_self' | 'forward' | 'ref_unknown'
  index: number
  /** The step name the reference uses, when there is one. */
  name?: string
  via?: 'key' | 'fromStep'
}

function linkProducer(
  producers: ReadonlyMap<string, { index: number; columns: readonly string[] | null; scope?: string }>,
  index: number,
  stepKey: string,
  column: string | null,
  via: 'key' | 'fromStep',
  scope?: string,
): CallConnectionDraftIssue | null {
  const producer = producers.get(stepKey)
  if (!producer || (producer.scope !== undefined && producer.scope !== scope)) return { code: 'ref_unknown', index, name: stepKey, via }
  if (producer.index === index) return { code: 'ref_self', index, name: stepKey, via }
  if (producer.index > index) return { code: 'forward', index, name: stepKey, via }
  if (column !== null && producer.columns !== null && !producer.columns.includes(column)) {
    return { code: 'ref_unknown', index, name: stepKey, via }
  }
  return null
}

/**
 * Reference and step-name checks the editor can decide without describeRead.
 * A named read or a named reshape step is a producer. Column membership is judged only when that
 * earlier step's columns are known. A reshape step's source is judged the same way as a number.
 */
export function checkCallConnectionDraftReferences(steps: readonly CallConnectionDraftStep[]): CallConnectionDraftIssue | null {
  const producers = new Map<string, { index: number; columns: readonly string[] | null; scope?: string }>()
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]
    const named = typeof step.stepKey === 'string' && step.stepKey !== ''
    if (!named) continue
    if (!PRODUCER_TYPES.has(step.type)) return { code: 'foreign_step_key', index }
    if (!isCallConnectionStepKey(step.stepKey as string)) return { code: 'step_key_invalid', index }
    if (producers.has(step.stepKey as string)) return { code: 'step_key_duplicate', index }
    producers.set(step.stepKey as string, { index, columns: step.columns, scope: step.scope })
    if (producers.size > STEP_KEY_MAX_PER_RULE) return { code: 'step_key_many', index }
  }
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]
    if (step.type === CALL_CONNECTION_ACTION_TYPE && typeof step.key === 'string' && step.key !== '' && isStepReference(step.key)) {
      const ref = describeCallConnectionReference(step.key)
      if (ref) {
        const issue = linkProducer(producers, index, ref.stepKey, ref.column, 'key', step.scope)
        if (issue) return issue
      }
    }
    if (step.type === TRANSFORM_RECORDS_ACTION_TYPE && typeof step.fromStep === 'string' && step.fromStep !== '') {
      const issue = linkProducer(producers, index, step.fromStep, null, 'fromStep', step.scope)
      if (issue) return issue
    }
  }
  return null
}

// ── Approved-read list (the panel's filter; the fetch stays in the component) ────────────────────────

export interface CallConnectionReadRow {
  id: string
  systemId: string
  object: string
  mode: string
  version?: number
  status?: string
  workspaceId: string | null
  keyField: string | null
  columns: readonly string[]
}

export interface CallConnectionSystemRow {
  id: string
  access?: string | null
  name?: string
}

/**
 * A connection of a kind no step can read is left out without a word; one that was not listed at all is `unmatched`.
 * An unrecognized access counts as `none`, so a future server value cannot become selectable.
 */
export function partitionCallConnectionReads<T extends CallConnectionReadRow>(
  rows: readonly T[],
  systems: readonly CallConnectionSystemRow[],
): { own: T[]; shared: T[]; unshared: number; inactive: number; unmatched: number } {
  const accessById = new Map<string, string | null | undefined>()
  for (const system of systems) {
    if (!system || typeof system.id !== 'string' || accessById.has(system.id)) continue
    accessById.set(system.id, system.access)
  }
  const own: T[] = []
  const shared: T[] = []
  let unshared = 0
  let inactive = 0
  let unmatched = 0
  for (const row of rows) {
    if (!row || typeof row.id !== 'string' || row.id === '') continue
    if (row.status !== undefined && row.status !== 'approved') continue
    if (row.mode !== 'single_record' && row.mode !== 'list_page') continue
    if (!accessById.has(row.systemId)) {
      unmatched += 1
      continue
    }
    const access = accessById.get(row.systemId)
    if (access === 'own') own.push(row)
    else if (access === 'shared') shared.push(row)
    else if (access === 'inactive') inactive += 1
    else if (access !== 'unsupported') unshared += 1
  }
  return { own, shared, unshared, inactive, unmatched }
}

/** The column names of a listed read that a later step can name. */
export function columnsOfListedRead(row: CallConnectionReadRow): string[] {
  return [...new Set(row.columns.filter(isColumnName))]
}

/** One record always needs a number; a list needs one only when the read was approved with a number column. */
export function listedReadNeedsKey(row: Pick<CallConnectionReadRow, 'mode' | 'keyField'>): boolean {
  return row.mode === 'single_record' || row.keyField !== null
}

export interface WriteBackDraftRow {
  fieldId?: unknown
  column?: unknown
}

function writeBackCell(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** A write-back line whose source column or target field is still empty. */
export function writeBackRowsIncomplete(rows: readonly WriteBackDraftRow[]): boolean {
  return rows.some((row) => writeBackCell(row?.fieldId) === '' || writeBackCell(row?.column) === '')
}

/**
 * A finished write-back line names a column the last top-level read or convert step does not have.
 * `lastColumns` null: that step is inside a branch, or its columns are not known yet.
 */
export function writeBackColumnMissing(rows: readonly WriteBackDraftRow[], lastColumns: readonly string[] | null): boolean {
  if (lastColumns === null) return false
  return rows.some((row) => {
    const fieldId = writeBackCell(row?.fieldId)
    const column = writeBackCell(row?.column)
    if (fieldId === '' || column === '' || !ID.test(fieldId) || !isColumnName(column)) return false
    return !lastColumns.includes(column)
  })
}

/**
 * iPaaS S3-a1 — `call_connection`: the config vocabulary and the rules a save applies (ADR
 * adr-ipaas-steps-s1-s4-20261116 §4.1, §4.4, §5). One step reads an external system through ONE approved
 * configured read. Pure: no database, no port. automation-call-connection-save.ts adds those two.
 *
 * What the client may choose is the approved read, its business key / page and the step's name. Everything
 * else in the stored config is written by the server from `describeRead`, and a client's value is dropped.
 */
import { CONNECTION_CALL_ID as ID, type ConnectionCallDescription } from '../core/connection-call-port'
import { isValidIanaTimeZone } from './automation-timezone'
import { isStepOnError, ON_ERROR_MESSAGE, TRANSFORM_RECORDS_ACTION_TYPE, type TransformRecordsConfig } from './automation-transform-records'
import { parseCronExpression } from './automation-scheduler'
import {
  deriveStepOutputPlan,
  isUsableBusinessKey,
  isUsableColumnName,
  parseStepOutputReference,
  STEP_OUTPUT_REASON_CONTINUABLE,
  type StepOutputPlan,
  type StepOutputReason,
  type StepOutputRuleStep,
} from './automation-step-outputs'
import { CONDITION_BRANCH_ACTION_TYPE, stepConditionField, stepConditionIds, stepConditionReferences, withoutStepConditions } from './automation-step-condition-values'

export const CALL_CONNECTION_ACTION_TYPE = 'call_connection'
/** The two types that share this file's rules: a transform only ever stands behind a read. */
const STEP_TYPES: ReadonlySet<string> = new Set([CALL_CONNECTION_ACTION_TYPE, TRANSFORM_RECORDS_ACTION_TYPE])
export const isReadStepType = (type: string): boolean => STEP_TYPES.has(type)

export function isCallConnectionActionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED === 'true'
}

export function isLargeReadEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.INTEGRATION_AUTOMATION_LARGE_READS_ENABLED === 'true'
}

export function isAutomationStepOutputsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.AUTOMATION_STEP_OUTPUTS_ENABLED === 'true'
}

/** Off: a rule that reads an external system can be saved and previewed, but not left on, retried or run by its schedule. */
export function isCallConnectionScheduleEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED === 'true'
}

/** Off: `rowInput.writeBack` cannot be saved, a preview offers no write, and the write itself is refused. */
export function isRowWriteBackEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED === 'true'
}

export function isRowFillEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.INTEGRATION_AUTOMATION_ROW_FILL_ENABLED === 'true'
}

/** Off: `onError: 'continue'` cannot be saved, and a stored one stops the rule like any other step. */
export function isStepOnErrorEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED === 'true'
}

export function isBranchStepsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED === 'true'
}

/** Do the reads and conversions after this failed step still run? Nothing else ever does. */
export function continuesAfterFailure(step: { type: string; config?: unknown }, reason: unknown): boolean {
  return isReadStepType(step.type)
    && isRecord(step.config) && step.config.onError === 'continue'
    && typeof reason === 'string' && Object.prototype.hasOwnProperty.call(STEP_OUTPUT_REASON_CONTINUABLE, reason)
    && STEP_OUTPUT_REASON_CONTINUABLE[reason as StepOutputReason]
    && isStepOnErrorEnabled()
}

/** Registered, read by nothing: a write operation is refused at save whatever any switch says (ADR §7.8). */
export const CALL_CONNECTION_FLAGS_NOT_READ = Object.freeze([
  'INTEGRATION_AUTOMATION_CALL_CONNECTION_WRITE_ENABLED',
] as const)

export const CALL_CONNECTION_MAX_STEPS = 8
/** Two consecutive fires of a rule that reads an external system are at least this far apart. */
export const CALL_CONNECTION_MIN_INTERVAL_MINUTES = 15
const DAY_MINUTES = 24 * 60

const CONFIG_KEYS: ReadonlySet<string> = new Set(['stepKey', 'operation', 'inputs', 'rowSource', 'connection', 'output', 'binding', 'rowInput', 'onError'])
const ROW_INPUT_KEYS: ReadonlySet<string> = new Set(['columns', 'writeBack', 'forEditors'])
const OPERATION_KEYS: ReadonlySet<string> = new Set(['kind', 'configId', 'workspaceId', 'contentKey'])
const INPUT_KEYS: ReadonlySet<string> = new Set(['key', 'pageIndex'])
const STEP_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/
const CONFIG_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/
const MAX_PAGE_INDEX = 10
const STEP_TEMPLATE = /\{\{\s*steps\s*\./
const ROW_TEMPLATE = /\{\{\s*row\s*\./
/** The picked row's value, whole value only (ADR §5.2). */
const ROW_REFERENCE = /^\{\{row\.([A-Za-z_][A-Za-z0-9_]{0,63})\}\}$/
export const ROW_INPUT_MAX_COLUMNS = 16
/** A step that suspends resumes without the values this run read (ADR §5.4). */
const SUSPENDING_TYPES: ReadonlySet<string> = new Set(['start_approval', 'wait_for_callback'])

export interface CallConnectionBinding {
  principalId: string
  tenantId: string
}

export interface CallConnectionRowInput {
  columns: Record<string, string>
  /** Field id of the picked row to the column of the LAST read or convert step it takes, once a person confirms. */
  writeBack?: Record<string, string>
  forEditors?: true
}

export interface CallConnectionConfig {
  stepKey?: string
  /** `continue`: when this read fails, the reads and conversions after it still run. Absent: the rule stops. */
  onError?: 'continue'
  /** Preview only (S4-d): columns of the row a person picks on the rule's sheet, name to field id. First read only. */
  rowInput?: CallConnectionRowInput
  operation: { kind: 'read_source_config'; configId: string; workspaceId: string | null; contentKey: string }
  inputs: { key?: string; pageIndex?: number }
  rowSource: 'raw_containers' | 'adapter_records'
  connection: { systemId: string; grantId?: string | null }
  output: { columns: string[] }
  binding: CallConnectionBinding
}

/** What the client chose, before the server's half is known. */
export type CallConnectionRequest = Pick<CallConnectionConfig, 'stepKey' | 'inputs' | 'rowInput' | 'onError'> & {
  operation: { kind: 'read_source_config'; configId: string; workspaceId: string | null }
}

export interface CallConnectionRuleShape {
  actionType: string
  actionConfig: Record<string, unknown> | null | undefined
  actions: ReadonlyArray<{ type: string; config?: unknown }> | null | undefined
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function unknownKey(value: Record<string, unknown>, allowed: ReadonlySet<string>): string | undefined {
  return Object.keys(value).find((key) => !allowed.has(key))
}

function copyRowInput({ columns, writeBack, forEditors }: CallConnectionRowInput): CallConnectionRowInput {
  return {
    columns: { ...columns },
    ...(writeBack !== undefined ? { writeBack: { ...writeBack } } : {}),
    ...(forEditors === true ? { forEditors: true as const } : {}),
  }
}

/** Returns the client's half of the config, or the refusal the save answers. */
export function parseCallConnectionRequest(config: unknown, path: string): { request: CallConnectionRequest } | { error: string } {
  const refuse = (text: string) => ({ error: `${path}${text}` })
  if (!isRecord(config)) return refuse(' must be an object')
  const extra = unknownKey(config, CONFIG_KEYS)
  if (extra !== undefined) return refuse(`.${extra} is not an accepted key (accepted: stepKey, operation, inputs, rowInput, onError)`)
  if (config.stepKey !== undefined && (typeof config.stepKey !== 'string' || !STEP_KEY.test(config.stepKey))) {
    return refuse('.stepKey must start with a letter and use at most 32 letters, digits or underscores')
  }

  if (config.onError !== undefined && !isStepOnError(config.onError)) return refuse(ON_ERROR_MESSAGE)

  const { rowInput } = config
  if (rowInput !== undefined) {
    if (!isRecord(rowInput) || unknownKey(rowInput, ROW_INPUT_KEYS) !== undefined || !isRecord(rowInput.columns)) return refuse('.rowInput must be { columns: { <name>: <field id> }, writeBack?: { <field id>: <column> }, forEditors?: true }')
    const columns = Object.entries(rowInput.columns)
    if (columns.length === 0 || columns.length > ROW_INPUT_MAX_COLUMNS) return refuse(`.rowInput.columns must have 1 to ${ROW_INPUT_MAX_COLUMNS} entries`)
    if (columns.some(([name, fieldId]) => !isUsableColumnName(name) || typeof fieldId !== 'string' || !ID.test(fieldId))) {
      return refuse('.rowInput.columns must map names of letters, digits or underscores to field ids')
    }
    if (rowInput.writeBack !== undefined) {
      const targets = isRecord(rowInput.writeBack) ? Object.entries(rowInput.writeBack) : []
      if (targets.length === 0 || targets.length > ROW_INPUT_MAX_COLUMNS) return refuse(`.rowInput.writeBack must have 1 to ${ROW_INPUT_MAX_COLUMNS} entries`)
      if (targets.some(([fieldId, column]) => !ID.test(fieldId) || !isUsableColumnName(column))) return refuse('.rowInput.writeBack must map field ids to result columns')
    }
    if ('forEditors' in rowInput && (rowInput.forEditors !== true || rowInput.writeBack === undefined)) {
      return refuse('.rowInput.forEditors must be true and needs rowInput.writeBack')
    }
  }

  const { operation } = config
  if (!isRecord(operation)) return refuse('.operation is required')
  const extraOperation = unknownKey(operation, OPERATION_KEYS)
  if (extraOperation !== undefined) return refuse(`.operation.${extraOperation} is not an accepted key`)
  if (operation.kind === 'write_target_config') return refuse('.operation.kind write_target_config is not available: a connection step only reads')
  if (operation.kind !== 'read_source_config') return refuse('.operation.kind must be read_source_config')
  if (typeof operation.configId !== 'string' || !CONFIG_ID.test(operation.configId)) return refuse('.operation.configId is required')
  const workspaceId = operation.workspaceId ?? null
  if (workspaceId !== null && (typeof workspaceId !== 'string' || !ID.test(workspaceId))) return refuse('.operation.workspaceId must be an identifier')

  const inputs = config.inputs ?? {}
  if (!isRecord(inputs)) return refuse('.inputs must be an object')
  const extraInput = unknownKey(inputs, INPUT_KEYS)
  if (extraInput !== undefined) return refuse(`.inputs.${extraInput} is not an accepted key (accepted: key, pageIndex)`)
  const { key, pageIndex } = inputs
  if (key !== undefined) {
    if (typeof key !== 'string') return refuse('.inputs.key must be text')
    if (/\{\{|\}\}/.test(key)) {
      if (!isStepReference(key) && rowReferenceColumn(key) === null) return refuse('.inputs.key must be exactly one {{steps.<name>.output.first.<column>}}, {{steps.<name>.output.count}} or {{row.<column>}} reference, or plain text')
    } else if (!isUsableBusinessKey(key)) {
      return refuse('.inputs.key must be 1 to 128 characters without control characters')
    }
  }
  if (pageIndex !== undefined && (!Number.isInteger(pageIndex) || (pageIndex as number) < 1 || (pageIndex as number) > MAX_PAGE_INDEX)) {
    return refuse(`.inputs.pageIndex must be an integer from 1 to ${MAX_PAGE_INDEX}`)
  }
  return {
    request: {
      ...(config.stepKey !== undefined ? { stepKey: config.stepKey as string } : {}),
      ...(config.onError === 'continue' ? { onError: 'continue' as const } : {}),
      ...(rowInput !== undefined ? { rowInput: copyRowInput(rowInput as unknown as CallConnectionRowInput) } : {}),
      operation: { kind: 'read_source_config', configId: operation.configId, workspaceId: workspaceId as string | null },
      inputs: {
        ...(key !== undefined ? { key: key as string } : {}),
        ...(pageIndex !== undefined ? { pageIndex: pageIndex as number } : {}),
      },
    },
  }
}

/** The column a `{{row.<column>}}` value names, or null when it is not one. */
export function rowReferenceColumn(value: string): string | null {
  return ROW_REFERENCE.exec(value)?.[1] ?? null
}

/** Does this step name its output, or use another step's or the picked row's? */
export function usesStepOutputs(request: Pick<CallConnectionRequest, 'stepKey' | 'inputs' | 'rowInput'>): boolean {
  return request.stepKey !== undefined || request.rowInput !== undefined || (request.inputs.key?.includes('{{') ?? false)
}

export function isStepReference(value: string): boolean {
  try {
    parseStepOutputReference(value)
    return true
  } catch {
    return false
  }
}

/** The stored config: the client's half plus what `describeRead` and the rule's creator say. */
export function stampCallConnectionConfig(
  request: CallConnectionRequest,
  described: Extract<ConnectionCallDescription, { ok: true }>,
  binding: CallConnectionBinding,
  path: string,
): { config: CallConnectionConfig } | { error: string } {
  const needsKey = described.requiredNamedInputs.includes('key')
  if (needsKey && request.inputs.key === undefined) return { error: `${path}.inputs.key is required by this operation` }
  if (!needsKey && request.inputs.key !== undefined) return { error: `${path}.inputs.key is not used by this operation` }
  return {
    config: {
      ...(request.stepKey !== undefined ? { stepKey: request.stepKey } : {}),
      ...(request.onError !== undefined ? { onError: request.onError } : {}),
      ...(request.rowInput !== undefined ? { rowInput: request.rowInput } : {}),
      operation: {
        kind: 'read_source_config',
        configId: request.operation.configId,
        workspaceId: described.workspaceId,
        contentKey: described.contentKey,
      },
      inputs: { ...request.inputs },
      rowSource: described.rowSource,
      connection: { systemId: described.systemId, ...(described.share ? { grantId: described.share.grantId } : {}) },
      output: { columns: [...described.columns] },
      binding: { principalId: binding.principalId, tenantId: binding.tenantId },
    },
  }
}

/** Re-parse of a STORED config: null on any drift, and the caller fails closed. */
export function parsePersistedCallConnectionConfig(config: unknown): CallConnectionConfig | null {
  const parsed = parseCallConnectionRequest(config, 'config')
  if ('error' in parsed || !isRecord(config)) return null
  const { operation, rowSource, connection, output, binding } = config
  if (
    !isRecord(operation) || typeof operation.contentKey !== 'string' || !ID.test(operation.contentKey)
    || (rowSource !== 'raw_containers' && rowSource !== 'adapter_records')
    || !isRecord(connection) || typeof connection.systemId !== 'string' || !ID.test(connection.systemId)
    || !isRecord(output) || !Array.isArray(output.columns) || output.columns.length === 0
    || !output.columns.every((column) => typeof column === 'string')
    || !isRecord(binding)
    || typeof binding.principalId !== 'string' || !ID.test(binding.principalId)
    || typeof binding.tenantId !== 'string' || !ID.test(binding.tenantId)
  ) return null
  let grantId: string | null = null
  if (Object.hasOwn(connection, 'grantId')) {
    if (typeof connection.grantId !== 'string' || !ID.test(connection.grantId)) return null
    grantId = connection.grantId
  }
  return {
    ...parsed.request,
    operation: { ...parsed.request.operation, contentKey: operation.contentKey },
    rowSource,
    connection: { systemId: connection.systemId, grantId },
    output: { columns: [...output.columns] as string[] },
    binding: { principalId: binding.principalId, tenantId: binding.tenantId },
  }
}

/** The steps the executor runs: `actions`, or the legacy pair when there are none. */
export function topLevelSteps(shape: CallConnectionRuleShape): Array<{ type: string; config: unknown }> {
  const list = shape.actions ?? []
  return list.length > 0
    ? list.map((action) => ({ type: action?.type, config: action?.config }))
    : [{ type: shape.actionType, config: shape.actionConfig ?? {} }]
}

type RuleStep = { type: string; config?: unknown }

export interface ScopedStep {
  type: string
  config: unknown
  index: number
  stepPath: string
  scope?: string
  configPath: string
}

function branchHolders(config: Record<string, unknown>) {
  const list: unknown[] = Array.isArray(config.branches) ? config.branches : []
  return [...list, config.defaultBranch].flatMap((holder, index) => (
    isRecord(holder) && Array.isArray(holder.actions)
      ? [{ key: holder.key, actions: holder.actions as RuleStep[], path: index === list.length ? 'defaultBranch' : `branches[${index}]` }]
      : []
  ))
}

/** The array index is the plan ordinal. Paths stay fixed even when a branch is not taken. */
export function scopedSteps(steps: readonly RuleStep[], listed = true): ScopedStep[] {
  const result: ScopedStep[] = []
  for (const [index, step] of steps.entries()) {
    const configPath = listed ? `actions[${index}].config` : 'actionConfig'
    result.push({ type: step.type, config: step.config, index, stepPath: String(index), configPath })
    if (step.type !== CONDITION_BRANCH_ACTION_TYPE || !isRecord(step.config)) continue
    const holders = branchHolders(step.config)
    if (!holders.some(({ actions }) => actions.some((action) => isReadStepType(action?.type)))) continue
    for (const { key, actions, path } of holders) {
      const scope = `${index}.branch.${typeof key === 'string' ? key : ''}`
      for (const [j, child] of actions.entries()) {
        result.push({
          type: child?.type, config: child?.config, index, scope, stepPath: `${scope}.${j}`,
          configPath: `${configPath}.${path}.actions[${j}].config`,
        })
      }
    }
  }
  return result
}

export function carriesBranchSteps(shape: CallConnectionRuleShape): boolean {
  return scopedSteps(topLevelSteps(shape)).some((step) => step.scope !== undefined)
}

/** Rebuild both branch lists without mutating the incoming rule. */
export function mapBranchActions(config: Record<string, unknown>, map: (action: RuleStep, key: string, j: number) => unknown) {
  const update = (holder: unknown) => {
    if (!isRecord(holder) || !Array.isArray(holder.actions)) return holder
    const key = typeof holder.key === 'string' ? holder.key : ''
    return { ...holder, actions: holder.actions.map((action, j) => map(action, key, j)) }
  }
  return {
    ...config,
    ...(Array.isArray(config.branches) ? { branches: config.branches.map(update) } : {}),
    ...(config.defaultBranch ? { defaultBranch: update(config.defaultBranch) } : {}),
  }
}

/** Every action inside a branch list of `config`, at any depth, by position. */
function branchActions(config: unknown): Array<Record<string, unknown>> {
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

/** Does the rule carry the action anywhere: the pair, the list, or a branch of either? */
export function ruleCarriesCallConnection(shape: CallConnectionRuleShape): boolean {
  return ruleCarries(shape, CALL_CONNECTION_ACTION_TYPE)
}

export function ruleCarriesTransformRecords(shape: CallConnectionRuleShape): boolean {
  return ruleCarries(shape, TRANSFORM_RECORDS_ACTION_TYPE)
}

function ruleCarries(shape: CallConnectionRuleShape, type: string): boolean {
  if (shape.actionType === type) return true
  const configs = [shape.actionConfig, ...(shape.actions ?? []).map((action) => action?.config)]
  return (shape.actions ?? []).some((action) => action?.type === type)
    || configs.some((config) => branchActions(config).some((action) => action.type === type))
}

/** Where the action may stand, and what may stand beside it. */
export function validateCallConnectionPlacement(shape: CallConnectionRuleShape): string | null {
  const steps = topLevelSteps(shape)
  const nested = [shape.actionConfig, ...steps.map((step) => step.config)].flatMap(branchActions)
  const flat = scopedSteps(steps)
  const inBranch = nested.find((action) => STEP_TYPES.has(String(action.type)))
  if (inBranch) {
    // Only direct children of a condition branch are in the plan. The legacy pair mirrors the first step.
    const nestedCount = (config: unknown) => branchActions(config).filter((action) => STEP_TYPES.has(String(action.type))).length
    const planned = flat.filter((step) => step.scope && isReadStepType(step.type))
    if (steps.reduce((n, step) => n + nestedCount(step.config), 0) !== planned.length
      || (nestedCount(shape.actionConfig) && (shape.actionType !== CONDITION_BRANCH_ACTION_TYPE || !planned.some((step) => step.index === 0)))) {
      return `${String(inBranch.type)} must be a top-level action or inside a condition_branch`
    }
    for (const [index, step] of steps.entries()) {
      if (step.type !== CONDITION_BRANCH_ACTION_TYPE || !isRecord(step.config)) continue
      const holders = branchHolders(step.config)
      for (const { key, actions } of holders) {
        if (!actions.some((action) => isReadStepType(action?.type))) continue
        if (typeof key !== 'string' || !key || holders.filter((other) => other.key === key).length !== 1
          || !/^[A-Za-z0-9_:.-]{1,128}$/.test(`${index}.branch.${key}.${actions.length - 1}`)) {
          return 'a branch with a read or convert step needs a unique key that fits its step path'
        }
      }
    }
    const reads = flat.filter((step) => step.type === CALL_CONNECTION_ACTION_TYPE)
    const first = reads.find((step) => !step.scope)
    if (reads.some((step) => step !== first && isRecord(step.config) && step.config.rowInput !== undefined)) {
      return 'rowInput belongs on the first top-level call_connection step of the rule'
    }
    if (isRecord(first?.config) && isRecord(first.config.rowInput) && first.config.rowInput.writeBack !== undefined
      && flat.filter((step) => isReadStepType(step.type)).at(-1)?.scope) {
      return 'rowInput.writeBack needs a final top-level read or convert step'
    }
  }
  if (shape.actionType === TRANSFORM_RECORDS_ACTION_TYPE) return 'transform_records cannot be the first action of a rule'
  // The executor runs the list and ignores the pair, so a pair that says something else would hide the rule's kind.
  if ((shape.actionType === CALL_CONNECTION_ACTION_TYPE) !== (steps[0]?.type === CALL_CONNECTION_ACTION_TYPE)) {
    return 'actionType call_connection must match the first action of the rule'
  }
  if (flat.filter((step) => step.type === CALL_CONNECTION_ACTION_TYPE).length > CALL_CONNECTION_MAX_STEPS) {
    return `a rule can have at most ${CALL_CONNECTION_MAX_STEPS} call_connection actions`
  }
  if ([...steps, ...nested].some((action) => SUSPENDING_TYPES.has(String(action.type)))) {
    return 'call_connection cannot share a rule with start_approval or wait_for_callback'
  }
  const malformed = steps.flatMap(stepConditionIds).find((id) => stepConditionField(id) === null)
  if (malformed !== undefined) return 'a condition_branch condition names a step the wrong way: use steps.<name>.output.count or steps.<name>.output.first.<column>'
  const rest = steps.filter((step) => step.type !== CALL_CONNECTION_ACTION_TYPE).map((step) => {
    const config = withoutStepConditions(step)
    return inBranch && step.type === CONDITION_BRANCH_ACTION_TYPE && isRecord(config)
      ? mapBranchActions(config, (action) => action?.type === CALL_CONNECTION_ACTION_TYPE ? null : action)
      : config
  })
  if (rest.some(usesStepOutput)) {
    return 'only call_connection inputs and condition_branch conditions can use a steps.* value; remove it from the other actions of the rule'
  }
  if (rest.some((config) => holdsText(config, (text) => ROW_TEMPLATE.test(text)))) {
    return 'only call_connection inputs can use a row.* value; remove it from the other actions of the rule'
  }
  return null
}

/** Does the STORED rule wait for a picked row? Such a rule is for previews and never enabled. */
export function ruleTakesPickedRow(shape: CallConnectionRuleShape): boolean {
  return scopedSteps(topLevelSteps(shape)).some((step) => step.type === CALL_CONNECTION_ACTION_TYPE && isRecord(step.config) && step.config.rowInput !== undefined)
}

/** Both spellings an existing action would silently render as blank: a template, and a text that is nothing but a reference. */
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

/** Smallest wall-clock gap between two fires, over the expression's minutes × hours, midnight included. */
function smallestCronGapMinutes(expression: string): number | null {
  const parsed = parseCronExpression(expression)
  if (!parsed) return null
  const fires = [...parsed.hour].flatMap((hour) => [...parsed.minute].map((minute) => hour * 60 + minute)).sort((a, b) => a - b)
  return Math.min(...fires.map((fire, index) => (index + 1 < fires.length ? fires[index + 1] : fires[0] + DAY_MINUTES) - fire))
}

/** `triggerConfig` is the config as it will be stored. */
export function validateCallConnectionTrigger(triggerType: string, triggerConfig: Record<string, unknown> | null | undefined): string | null {
  const config = triggerConfig ?? {}
  const tooOften = `call_connection rules must run at least ${CALL_CONNECTION_MIN_INTERVAL_MINUTES} minutes apart`
  if (triggerType === 'schedule.interval') {
    const { intervalMs } = config
    return typeof intervalMs === 'number' && intervalMs >= CALL_CONNECTION_MIN_INTERVAL_MINUTES * 60_000 ? null : tooOften
  }
  if (triggerType !== 'schedule.cron') return 'call_connection is only allowed on a schedule.cron or schedule.interval trigger'
  const timezone = typeof config.timezone === 'string' ? config.timezone.trim() : ''
  if (!timezone || !isValidIanaTimeZone(timezone)) return 'call_connection rules on schedule.cron need a valid IANA triggerConfig.timezone'
  const expression = typeof config.expression === 'string' ? config.expression : typeof config.cron === 'string' ? config.cron : ''
  const gap = smallestCronGapMinutes(expression)
  if (gap === null) return 'call_connection rules need a valid five-field cron expression'
  return gap >= CALL_CONNECTION_MIN_INTERVAL_MINUTES ? null : tooOften
}

/** A schedule fires with an empty record, so a condition could only ever skip the rule. */
export function validateCallConnectionConditions(conditions: unknown): string | null {
  if (!conditions) return null
  if (isRecord(conditions) && Array.isArray(conditions.conditions) && conditions.conditions.length === 0) return null
  return 'call_connection rules cannot carry conditions (a schedule trigger has no record)'
}

/** The rule's reference graph over STAMPED configs. Throws RunValueStoreError; its code is the whole message. */
export function deriveCallConnectionPlan(steps: readonly RuleStep[]): StepOutputPlan {
  return deriveScopedPlan(scopedSteps(steps))
}

export function deriveScopedPlan(steps: readonly ScopedStep[]): StepOutputPlan {
  return deriveStepOutputPlan({
    steps: steps.map((step): StepOutputRuleStep => {
      const location = step.scope ? { scope: step.scope } : {}
      if (step.type === TRANSFORM_RECORDS_ACTION_TYPE) {
        const { stepKey, source, output } = step.config as TransformRecordsConfig
        return { ...location, type: step.type, stepKey, output: { columns: output.columns }, rowRefs: [{ fromStep: source.fromStep }] }
      }
      if (step.type !== CALL_CONNECTION_ACTION_TYPE) {
        // Only a producing step may be named; the plan refuses a stepKey on any other.
        const named = isRecord(step.config) && step.config.stepKey !== undefined
        const scalarRefs = stepConditionReferences(step)
        return {
          ...location, type: step.type,
          ...(named ? { stepKey: (step.config as { stepKey: string }).stepKey } : {}),
          ...(scalarRefs.length > 0 ? { scalarRefs } : {}),
        }
      }
      const { stepKey, output, inputs } = step.config as CallConnectionConfig
      return {
        ...location, type: step.type,
        ...(stepKey !== undefined ? { stepKey } : {}),
        output: { columns: output.columns },
        ...(typeof inputs.key === 'string' && inputs.key.includes('{{') && rowReferenceColumn(inputs.key) === null ? { scalarRefs: [inputs.key] } : {}),
      }
    }),
  })
}

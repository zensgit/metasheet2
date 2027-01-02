/**
 * iPaaS S3-a1 — what saving, enabling and retrying a `call_connection` rule asks of the live system (ADR
 * adr-ipaas-steps-s1-s4-20261116 §4.1, §4.5). Two questions, both answered by the SAME `describeRead` a run asks:
 *   - may the rule's CREATOR read this operation? The answer is what gets stamped into the config, because every
 *     run reads as the creator;
 *   - may the ACTING user read it too? Otherwise anyone who can edit the sheet's rules could start, change or
 *     re-run a read they are not allowed to make themselves.
 * Refusals are values: the service turns them into its own error or its 409.
 */
import { isDeepStrictEqual } from 'node:util'
import { withTaskOrg } from '../org/row-org'
import { buildIntegrationRunPrincipalContext, type IntegrationRunPrincipalResolution } from '../integration/automation-run-authority'
import { sanitizeConnectionCallDescription, type ConnectionCallDescription, type ConnectionCallPort } from '../core/connection-call-port'
import type { AutomationAction } from './automation-actions'
import { parsePersistedTransformRecordsConfig, parseTransformRecordsConfig, TRANSFORM_RECORDS_ACTION_TYPE, transformSourceColumns, type TransformRecordsConfig } from './automation-transform-records'
import {
  CALL_CONNECTION_ACTION_TYPE,
  carriesBranchSteps,
  deriveScopedPlan,
  isBranchStepsEnabled,
  mapBranchActions,
  scopedSteps,
  isAutomationStepOutputsEnabled,
  isCallConnectionActionEnabled,
  isCallConnectionScheduleEnabled,
  isRowFillEnabled,
  isRowWriteBackEnabled,
  isStepOnErrorEnabled,
  parseCallConnectionRequest,
  parsePersistedCallConnectionConfig,
  rowReferenceColumn,
  ruleCarriesCallConnection,
  ruleTakesPickedRow,
  ruleCarriesTransformRecords,
  stampCallConnectionConfig,
  topLevelSteps,
  usesStepOutput,
  usesStepOutputs,
  validateCallConnectionPlacement,
  type CallConnectionBinding,
  type CallConnectionRequest,
  type CallConnectionRuleShape,
} from './automation-call-connection'
import { checkRunIntegrationJobRuleSheet, type RunIntegrationJobRuleSheetVerdict } from './automation-run-integration-job-rule-sheet'
import { YIDA_SHEET_SOURCE_FIELD_TYPES as PICKED_ROW_FIELD_TYPES } from '../integration/yida-sheet-source'
import { isFieldReadOnlyForPeople } from './permission-derivation'
import type { ManualRowsQueryFn } from './stock-preparation-manual-rows-gate'
import { isStepConditionsEnabled, stepConditionIds } from './automation-step-condition-values'
import { isRunValueStoreError, type RunValueStoreErrorCode } from './automation-run-values'

export type CallConnectionRefusalCode =
  | 'VALIDATION_ERROR'
  | 'CALL_CONNECTION_DISABLED'
  | 'CALL_CONNECTION_SCHEDULE_DISABLED'
  | 'STEP_OUTPUTS_DISABLED'
  | 'CALL_CONNECTION_OPERATION_UNAVAILABLE'
  | 'CALL_CONNECTION_USER_UNAUTHORIZED'
  | 'CALL_CONNECTION_RULE_OUTDATED'
  | 'PROJECT_SHEETS_DISABLED'
  | 'CALL_CONNECTION_SHEET_NOT_PROJECT'
  | 'CALL_CONNECTION_CREATOR_ORG'
  | 'CALL_CONNECTION_CHECK_UNAVAILABLE'
  | 'ROW_INPUT_PREVIEW_ONLY'
  | 'ROW_WRITEBACK_DISABLED'
  | 'ROW_FILL_DISABLED'
  | 'ROW_FILL_CREATOR_ONLY'
  | 'ROW_FILL_SHARED_CONNECTION'
  | 'STEP_ON_ERROR_DISABLED'
  | 'STEP_CONDITIONS_DISABLED'
  | 'BRANCH_STEPS_DISABLED'

export type CallConnectionRefusal = Readonly<{ code: CallConnectionRefusalCode; message: string }>

export const CALL_CONNECTION_FORBIDDEN_CODES: ReadonlySet<string> = new Set([
  'CALL_CONNECTION_DISABLED', 'CALL_CONNECTION_SCHEDULE_DISABLED', 'STEP_OUTPUTS_DISABLED', 'ROW_WRITEBACK_DISABLED',
  'ROW_FILL_DISABLED', 'ROW_FILL_CREATOR_ONLY', 'STEP_ON_ERROR_DISABLED', 'STEP_CONDITIONS_DISABLED', 'BRANCH_STEPS_DISABLED', 'PROJECT_SHEETS_DISABLED',
])

export interface CallConnectionReadDeps {
  /** Each check commits its own transaction before the next port call. */
  readAuthority(principal: CallConnectionBinding): Promise<IntegrationRunPrincipalResolution>
  checkOwner(binding: CallConnectionBinding): Promise<'principal_unauthorized' | 'authority_unavailable' | null>
  port(): ConnectionCallPort | undefined
}

export interface CallConnectionSaveDeps extends CallConnectionReadDeps {
  query: ManualRowsQueryFn
  /** The creator's single active tenant; throws the service's own refusal otherwise. */
  resolveBinding(): Promise<CallConnectionBinding>
}

const DISABLED: CallConnectionRefusal = Object.freeze({
  code: 'CALL_CONNECTION_DISABLED',
  message: "call_connection is disabled on this deployment (INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED is not 'true')",
})
const STEP_OUTPUTS_DISABLED: CallConnectionRefusal = Object.freeze({
  code: 'STEP_OUTPUTS_DISABLED',
  message: "step outputs are disabled on this deployment (AUTOMATION_STEP_OUTPUTS_ENABLED is not 'true'): remove stepKey and every steps.* value",
})
const ROW_WRITEBACK_DISABLED: CallConnectionRefusal = Object.freeze({
  code: 'ROW_WRITEBACK_DISABLED',
  message: "writing a result back to the picked row is disabled on this deployment (INTEGRATION_AUTOMATION_ROW_WRITEBACK_ENABLED is not 'true'): remove rowInput.writeBack",
})
const ROW_FILL_DISABLED: CallConnectionRefusal = Object.freeze({
  code: 'ROW_FILL_DISABLED',
  message: "row fill is disabled on this deployment (INTEGRATION_AUTOMATION_ROW_FILL_ENABLED is not 'true'): remove rowInput.forEditors",
})
export const ROW_FILL_CREATOR_ONLY: CallConnectionRefusal = Object.freeze({
  code: 'ROW_FILL_CREATOR_ONLY',
  message: 'only the creator can change the actions of a rule that fills rows for editors',
})
const ROW_FILL_SHARED_CONNECTION: CallConnectionRefusal = Object.freeze({
  code: 'ROW_FILL_SHARED_CONNECTION',
  message: 'a rule that fills rows for editors cannot use a shared connection',
})
const STEP_ON_ERROR_DISABLED: CallConnectionRefusal = Object.freeze({
  code: 'STEP_ON_ERROR_DISABLED',
  message: "continuing after a failed step is disabled on this deployment (INTEGRATION_AUTOMATION_STEP_ON_ERROR_ENABLED is not 'true'): remove onError",
})
const STEP_CONDITIONS_DISABLED: CallConnectionRefusal = Object.freeze({
  code: 'STEP_CONDITIONS_DISABLED',
  message: "conditions on a step's result are disabled on this deployment (INTEGRATION_AUTOMATION_STEP_CONDITIONS_ENABLED is not 'true'): remove every steps.* condition",
})
const BRANCH_STEPS_DISABLED: CallConnectionRefusal = Object.freeze({
  code: 'BRANCH_STEPS_DISABLED',
  message: "reads and conversions in branches are disabled on this deployment (INTEGRATION_AUTOMATION_BRANCH_STEPS_ENABLED is not 'true')",
})
export const USER_UNAUTHORIZED: CallConnectionRefusal = Object.freeze({
  code: 'CALL_CONNECTION_USER_UNAUTHORIZED',
  message: "you cannot use one of this rule's connection operations yourself, or that could not be checked; nothing was saved or run",
})

/** Nobody lacks a right: what the rule was saved with (a share, the columns of a read) is no longer what a run would find. */
const RULE_OUTDATED: CallConnectionRefusal = Object.freeze({
  code: 'CALL_CONNECTION_RULE_OUTDATED',
  message: 'a connection or read of this rule changed since the rule was saved; open the rule and save it again',
})

/** A rule that waits for a picked row has nothing to wait for on a schedule (ADR §6.4). */
export const ROW_INPUT_PREVIEW_ONLY: CallConnectionRefusal = Object.freeze({
  code: 'ROW_INPUT_PREVIEW_ONLY',
  message: 'a rule that reads from a picked row can only be previewed; save it switched off',
})

const SCHEDULE_DISABLED: CallConnectionRefusal = Object.freeze({
  code: 'CALL_CONNECTION_SCHEDULE_DISABLED',
  message: "scheduled reads are disabled on this deployment (INTEGRATION_AUTOMATION_CALL_CONNECTION_SCHEDULE_ENABLED is not 'true'); a rule that reads a connection can only be saved switched off and previewed",
})

/** May a rule of this shape run without a person asking? Null: yes, or it reads no connection. */
export function unattendedRunRefusal(shape: CallConnectionRuleShape): CallConnectionRefusal | null {
  if (!isBranchStepsEnabled() && carriesBranchSteps(shape)) return BRANCH_STEPS_DISABLED
  if (ruleTakesPickedRow(shape)) return ROW_INPUT_PREVIEW_ONLY
  return ruleCarriesCallConnection(shape) && !isCallConnectionScheduleEnabled() ? SCHEDULE_DISABLED : null
}

const RULE_SHEET_MESSAGES: Readonly<Record<Exclude<RunIntegrationJobRuleSheetVerdict, { ok: true }>['refusal'], string>> = Object.freeze({
  switch_off: "call_connection rules need the project-sheet registry (MULTITABLE_STOCK_PREP_PROJECT_SHEETS_ENABLED is not 'true'); the rule was not saved",
  unregistered: 'call_connection rules must live on an active registered project sheet; this sheet is not one; the rule was not saved',
  tenant_mismatch: "call_connection rules must live on a project sheet registered to the creator's tenant; the rule was not saved",
  project_mismatch: 'call_connection rules must live on an active registered project sheet; the rule was not saved',
  unreadable: 'call_connection: the project-sheet registration could not be read; the rule was not saved',
})
const wrongSheet = (refusal: keyof typeof RULE_SHEET_MESSAGES): CallConnectionRefusal => {
  const message = RULE_SHEET_MESSAGES[refusal]
  if (refusal === 'switch_off') return { code: 'PROJECT_SHEETS_DISABLED', message }
  return refusal === 'unreadable' ? { code: 'CALL_CONNECTION_CHECK_UNAVAILABLE', message } : { code: 'CALL_CONNECTION_SHEET_NOT_PROJECT', message }
}

/** For the lookup of the creator's tenant: the other rule kinds that share it keep the generic code. */
export const CREATOR_ORG_REFUSALS = Object.freeze({
  notOne: { code: 'CALL_CONNECTION_CREATOR_ORG' },
  unreadable: { code: 'CALL_CONNECTION_CHECK_UNAVAILABLE' },
} as const)

const PLAN_MESSAGES: Partial<Record<RunValueStoreErrorCode, string>> = {
  RUN_VALUE_STEP_KEY_INVALID: 'only a call_connection or transform_records step can carry a stepKey',
  RUN_VALUE_STEP_KEY_DUPLICATE: 'two steps of the rule use the same stepKey',
  RUN_VALUE_REF_UNKNOWN: 'a steps.* value names a step or a column that does not exist',
  RUN_VALUE_REF_SELF: 'a step cannot use its own output',
  RUN_VALUE_FORWARD_REF: 'a step can only use the output of an earlier step',
  RUN_VALUE_PLAN_TOO_LARGE: 'a rule can have at most 8 named steps',
}

const invalid = (message: string): CallConnectionRefusal => ({ code: 'VALIDATION_ERROR', message })
const unavailable = (path: string, reason: string): CallConnectionRefusal => ({
  code: 'CALL_CONNECTION_OPERATION_UNAVAILABLE',
  message: `${path}.operation cannot be used by the rule's creator (${reason}); the rule was not saved`,
})

type Describe = (request: CallConnectionRequest) => Promise<ConnectionCallDescription>

/** One principal, checked live once, then asked about any number of operations. */
async function describeAs(principal: CallConnectionBinding, deps: CallConnectionReadDeps): Promise<Describe> {
  const refuseAll = (reason: Extract<ConnectionCallDescription, { ok: false }>['reason']): Describe => async () => ({ ok: false, reason })
  const port = deps.port()
  if (!port) return refuseAll('port_inactive')
  const resolution = await deps.readAuthority(principal)
  if (resolution.ok === false) return refuseAll(resolution.reason)
  const { user } = resolution
  return async ({ operation, inputs }) => {
    try {
      const context = buildIntegrationRunPrincipalContext(user, {})
      const described = sanitizeConnectionCallDescription(await withTaskOrg(context.authenticatedTenantId, () => port.describeRead({
        context,
        acceptShared: true,
        // The content key is an answer here, not a claim: only a run compares it.
        operation: { ...operation, contentKey: '' },
        ...(inputs.pageIndex !== undefined ? { inputs: { pageIndex: inputs.pageIndex } } : {}),
      })))
      if (described.ok && described.share) {
        const reason = await deps.checkOwner({ principalId: described.share.ownerId, tenantId: principal.tenantId })
        if (reason) return { ok: false, reason }
      }
      return described
    } catch {
      return { ok: false, reason: 'source_error' }
    }
  }
}

type ReadRequest = { path: string; request: CallConnectionRequest; scope?: string }
const firstTopRead = (requests: Iterable<ReadRequest>) => [...requests].find((step) => !step.scope)

/** The picked row is declared once, on the first read, and used only where it is declared. */
async function rowInputError(
  sheetId: string,
  requests: readonly ReadRequest[],
  transforms: ReadonlyArray<{ path: string; config: TransformRecordsConfig }>,
  query: ManualRowsQueryFn,
): Promise<string | null> {
  const first = firstTopRead(requests)
  const late = requests.find((step) => step !== first && step.request.rowInput)
  if (late) return `${late.path}.rowInput belongs on the first call_connection step of the rule`
  const columns = first?.request.rowInput?.columns
  for (const { path, request } of requests) {
    const column = request.inputs.key === undefined ? null : rowReferenceColumn(request.inputs.key)
    if (column !== null && !Object.prototype.hasOwnProperty.call(columns ?? {}, column)) return `${path}.inputs.key names a row column that rowInput does not declare`
  }
  if (!first || !columns) {
    const waiting = transforms.find(({ config }) => config.source.withRow)
    return waiting ? `${waiting.path}.source.withRow needs a rowInput on the first call_connection step` : null
  }
  const targets = Object.keys(first.request.rowInput?.writeBack ?? {})
  const fieldIds = [...new Set([...Object.values(columns), ...targets])]
  const { rows } = await query('SELECT id, type, property FROM meta_fields WHERE sheet_id = $1 AND id = ANY($2::text[])', [sheetId, fieldIds])
  const fields = rows as Array<{ id: string; type: string; property?: Record<string, unknown> }>
  const types = new Map(fields.map(({ id, type }) => [id, type]))
  const wrong = Object.entries(columns).find(([, fieldId]) => !PICKED_ROW_FIELD_TYPES.has(types.get(fieldId) ?? ''))
  if (wrong) return `${first.path}.rowInput.columns.${wrong[0]} must be a plain text, number, date or choice field of this sheet`
  const target = targets.find((fieldId) => !PICKED_ROW_FIELD_TYPES.has(types.get(fieldId) ?? ''))
  if (target !== undefined) return `${first.path}.rowInput.writeBack.${target} must be a plain text, number, date or choice field of this sheet`
  const readOnly = fields.find((field) => targets.includes(field.id) && isFieldReadOnlyForPeople(field))
  if (readOnly) return `${first.path}.rowInput.writeBack.${readOnly.id} must be a field people may edit`
  const ticked = requests.find(({ request: { inputs: { key } } }) => {
    const column = key === undefined ? null : rowReferenceColumn(key)
    return column !== null && types.get(columns[column]) === 'boolean'
  })
  return ticked ? `${ticked.path}.inputs.key cannot use a checkbox field: yes or no is not a key to look up` : null
}

export interface StampedCallConnectionShape {
  actionConfig: Record<string, unknown>
  actions: AutomationAction[] | null
  stampedTopLevel: boolean
  stampedActions: boolean
}

/**
 * The save gate over a rule's resulting actions. Null: nothing here concerns this rule. The trigger and the
 * conditions are judged by the callers on the rule's next stored state.
 */
export async function gateCallConnectionSave(
  input: { sheetId: string; actionType: string; actionConfig: Record<string, unknown>; actions: AutomationAction[] | null },
  deps: CallConnectionSaveDeps,
): Promise<StampedCallConnectionShape | { refusal: CallConnectionRefusal } | null> {
  const top = topLevelSteps(input)
  const listed = Boolean(input.actions?.length)
  const steps = scopedSteps(top, listed)
  if (!isBranchStepsEnabled() && steps.some((step) => step.scope)) return { refusal: BRANCH_STEPS_DISABLED }
  if (!ruleCarriesCallConnection(input)) {
    if (ruleCarriesTransformRecords(input)) return { refusal: invalid('transform_records needs an earlier call_connection step in the same rule') }
    // Where step outputs exist at all, a leftover reference would silently render as blank text.
    return isAutomationStepOutputsEnabled() && steps.some((step) => usesStepOutput(step.config))
      ? { refusal: invalid('only call_connection inputs can use a steps.* value; remove it from the other actions of the rule') }
      : null
  }
  if (!isCallConnectionActionEnabled()) return { refusal: DISABLED }
  const placementError = validateCallConnectionPlacement(input)
  if (placementError) return { refusal: invalid(placementError) }

  const requests = new Map<number, ReadRequest>()
  const transforms = new Map<number, { path: string; config: TransformRecordsConfig }>()
  for (const [index, step] of steps.entries()) {
    const path = step.configPath
    if (step.type === TRANSFORM_RECORDS_ACTION_TYPE) {
      const parsed = parseTransformRecordsConfig(step.config, path)
      if ('error' in parsed) return { refusal: invalid(parsed.error) }
      transforms.set(index, { path, config: parsed.config })
    }
    if (step.type !== CALL_CONNECTION_ACTION_TYPE) {
      if (step.type !== TRANSFORM_RECORDS_ACTION_TYPE && (step.config as { onError?: unknown } | null | undefined)?.onError !== undefined) {
        return { refusal: invalid(`${path}.onError is only for a read or convert step`) }
      }
      continue
    }
    const parsed = parseCallConnectionRequest(step.config, path)
    if ('error' in parsed) return { refusal: invalid(parsed.error) }
    requests.set(index, { path, request: parsed.request, scope: step.scope })
  }
  if (!isAutomationStepOutputsEnabled() && (transforms.size > 0 || [...requests.values()].some(({ request }) => usesStepOutputs(request)))) return { refusal: STEP_OUTPUTS_DISABLED }

  if (!isRowWriteBackEnabled() && [...requests.values()].some(({ request }) => request.rowInput?.writeBack)) return { refusal: ROW_WRITEBACK_DISABLED }
  const first = firstTopRead(requests.values())
  const forEditors = first?.request.rowInput?.forEditors
  if (forEditors && !isRowFillEnabled()) return { refusal: ROW_FILL_DISABLED }

  const continues = [...requests.values()].some(({ request }) => request.onError === 'continue') || [...transforms.values()].some(({ config }) => config.onError === 'continue')
  if (continues && !isStepOnErrorEnabled()) return { refusal: STEP_ON_ERROR_DISABLED }
  if (steps.some((step) => stepConditionIds(step).length > 0) && !isStepConditionsEnabled()) return { refusal: STEP_CONDITIONS_DISABLED }

  const binding = await deps.resolveBinding()
  const sheet = await checkRunIntegrationJobRuleSheet(deps.query, { sheetId: input.sheetId, tenantId: binding.tenantId })
  if (sheet.ok === false) return { refusal: wrongSheet(sheet.refusal) }

  const rowError = await rowInputError(input.sheetId, [...requests.values()], [...transforms.values()], deps.query)
  if (rowError) return { refusal: invalid(rowError) }

  const describe = await describeAs(binding, deps)
  for (const [index, { path, request }] of requests) {
    const described = await describe(request)
    if (described.ok === false) return { refusal: unavailable(path, described.reason) }
    if (forEditors && described.share) return { refusal: ROW_FILL_SHARED_CONNECTION }
    const result = stampCallConnectionConfig(request, described, binding, path)
    if ('error' in result) return { refusal: invalid(result.error) }
    // What a run cannot parse back must never be stored.
    if (!parsePersistedCallConnectionConfig(result.config)) return { refusal: unavailable(path, 'config_invalid') }
    steps[index].config = result.config
  }
  for (const [index, { config }] of transforms) steps[index].config = config
  let plan
  try {
    plan = deriveScopedPlan(steps)
  } catch (error) {
    if (!isRunValueStoreError(error)) throw error
    return { refusal: invalid(`call_connection: ${PLAN_MESSAGES[error.code] ?? error.code}`) }
  }
  for (const { path, config } of transforms.values()) {
    const source = plan.producers.find(({ stepKey }) => stepKey === config.source.fromStep)
    const rowColumns = config.source.withRow ? Object.keys(first?.request.rowInput?.columns ?? {}) : []
    const twice = rowColumns.find((column) => source?.columns.includes(column))
    if (twice !== undefined) return { refusal: invalid(`${path}.source.withRow: the picked row and the source step both have a column ${twice}`) }
    const unknown = transformSourceColumns(config).find(({ column }) => !source?.columns.includes(column) && !rowColumns.includes(column))
    if (unknown) return { refusal: invalid(`${path}${unknown.at} names a column the source step does not have`) }
  }

  const writeBack = first?.request.rowInput?.writeBack
  if (writeBack) {
    // The rows a preview shows are the last producing step's.
    const last = steps[Math.max(...requests.keys(), ...transforms.keys())].config as { output: { columns: string[] } }
    const missing = Object.values(writeBack).find((column) => !last.output.columns.includes(column))
    if (missing !== undefined) return { refusal: invalid(`${first.path}.rowInput.writeBack names a column the last read or convert step does not have`) }
  }

  const byPath = new Map(steps.map((step) => [step.stepPath, step.config]))
  const branches = new Set(steps.filter((step) => step.scope).map((step) => step.index))
  const configAt = (index: number) => {
    const config = byPath.get(String(index)) as Record<string, unknown>
    return branches.has(index)
      ? mapBranchActions(config, (action, key, j) => ({ ...action, config: byPath.get(`${index}.branch.${key}.${j}`) }))
      : config
  }
  const mirror = input.actionType === CALL_CONNECTION_ACTION_TYPE || (input.actionType === 'condition_branch' && branches.has(0))
  return {
    actionConfig: mirror ? configAt(0) : input.actionConfig,
    actions: listed
      ? input.actions!.map((action, index) => ({ ...action, config: configAt(index) }))
      : input.actions,
    stampedTopLevel: mirror,
    stampedActions: listed,
  }
}

/**
 * What switching a STORED rule on asks again, because it may have changed since the rule was saved: the step-output
 * switch and the sheet's registration. A config that no longer parses is gateCallConnectionActor's to refuse.
 */
export async function gateCallConnectionEnable(
  input: { sheetId: string; shape: CallConnectionRuleShape },
  query: ManualRowsQueryFn,
): Promise<CallConnectionRefusal | null> {
  const steps = scopedSteps(topLevelSteps(input.shape))
  const branched = steps.some((step) => step.scope)
  if (branched && !isBranchStepsEnabled()) return BRANCH_STEPS_DISABLED
  const configs = steps
    .filter((step) => step.type === CALL_CONNECTION_ACTION_TYPE)
    .flatMap((step) => parsePersistedCallConnectionConfig(step.config) ?? [])
  if (configs.length === 0) return null
  if (!isRowFillEnabled() && configs.some((config) => config.rowInput?.forEditors)) return ROW_FILL_DISABLED
  if (branched) {
    if (!isCallConnectionActionEnabled()) return DISABLED
    if (!isStepOnErrorEnabled() && steps.some((step) => (step.config as { onError?: unknown })?.onError === 'continue')) return STEP_ON_ERROR_DISABLED
    if (!isRowWriteBackEnabled() && configs.some((config) => config.rowInput?.writeBack)) return ROW_WRITEBACK_DISABLED
  }
  if (!isAutomationStepOutputsEnabled() && (configs.some(usesStepOutputs) || (branched && steps.some((step) => step.type === TRANSFORM_RECORDS_ACTION_TYPE)))) return STEP_OUTPUTS_DISABLED
  if (!isStepConditionsEnabled() && steps.some((step) => stepConditionIds(step).length > 0)) return STEP_CONDITIONS_DISABLED
  const sheet = await checkRunIntegrationJobRuleSheet(query, { sheetId: input.sheetId, tenantId: configs[0].binding.tenantId })
  return sheet.ok === false ? wrongSheet(sheet.refusal) : null
}

/**
 * May the acting user leave this rule enabled, or re-run it? `shape` is the STORED one (bindings stamped). Null:
 * yes, or the rule has no such action. Only the creator is told why a read cannot be used: nobody else may learn the
 * state of a connection they cannot use.
 */
export async function gateCallConnectionActor(
  actorId: string | null | undefined,
  shape: CallConnectionRuleShape,
  deps: CallConnectionReadDeps,
  createdBy?: string | null,
): Promise<CallConnectionRefusal | null> {
  const steps = scopedSteps(topLevelSteps(shape), Boolean(shape.actions?.length))
  const branched = steps.some((step) => step.scope)
  if (branched && !isBranchStepsEnabled()) return BRANCH_STEPS_DISABLED
  if (!ruleCarriesCallConnection(shape)) return branched ? USER_UNAUTHORIZED : null
  if (!isCallConnectionActionEnabled()) return DISABLED
  if (typeof actorId !== 'string' || actorId.trim() === '') return USER_UNAUTHORIZED
  if (validateCallConnectionPlacement(shape)) return USER_UNAUTHORIZED
  const reads = steps.filter((step) => step.type === CALL_CONNECTION_ACTION_TYPE)
  const configs = reads.map((step) => parsePersistedCallConnectionConfig(step.config))
  const tenants = new Set(configs.map((config) => config?.binding.tenantId))
  const [tenantId] = tenants
  if (tenants.size !== 1 || tenantId === undefined) return USER_UNAUTHORIZED
  if (branched) {
    if (!createdBy || configs.some((config) => config?.binding.principalId !== createdBy)) return USER_UNAUTHORIZED
    if (steps.some((step) => step.type === TRANSFORM_RECORDS_ACTION_TYPE && !parsePersistedTransformRecordsConfig(step.config))) return USER_UNAUTHORIZED
    try {
      deriveScopedPlan(steps)
    } catch {
      return USER_UNAUTHORIZED
    }
  }
  let outdated = false
  const principals = branched && actorId !== createdBy ? [createdBy, actorId] : [actorId]
  for (const principalId of principals) {
    const describe = await describeAs({ principalId, tenantId }, deps)
    for (const [index, config] of configs.entries()) {
      if (!config) return USER_UNAUTHORIZED
      const described = await describe(config)
      if (described.ok === false) return actorId === createdBy ? unavailable(reads[index].configPath, described.reason) : USER_UNAUTHORIZED
      if (branched) {
        const current = stampCallConnectionConfig(config, described, config.binding, 'config')
        const now = 'error' in current ? null : parsePersistedCallConnectionConfig(current.config)
        if (!now) return USER_UNAUTHORIZED
        // The run reads under the creator's grant. Someone else, the connection's owner included, may reach it differently.
        if (principalId !== createdBy) now.connection.grantId = config.connection.grantId
        if (!isDeepStrictEqual(now, config)) outdated = true
      }
    }
  }
  // Said only to someone who may use every read of the rule.
  return outdated ? RULE_OUTDATED : null
}

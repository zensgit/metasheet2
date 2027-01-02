/**
 * iPaaS S3-a2 — RUNNING a `call_connection` step (ADR adr-ipaas-steps-s1-s4-20261116 §4.5–§4.8, §5.3, §5.6).
 *
 * The one place in core that asks an external system for data, always through the ConnectionCallPort. Every gate
 * is asked again on every trigger, because the switch, the sheet, the creator's rights and the approved read can
 * all have changed since the rule was saved. The rows live only in the execution's in-memory store; what is
 * returned here, and therefore logged, is a closed outcome, a reason and counts.
 */
import type { StepOutput, StepOutputPlan, StepOutputReason, RuleRunValueStore, RunValueErrorReasonMap } from './automation-step-outputs'
import { isStepConditionsEnabled, stepConditionField, stepConditionIds, StepConditionError } from './automation-step-condition-values'
import {
  buildStepOutput,
  EXECUTION_STEP_OUTPUTS_MAX_BYTES,
  measureStepOutput,
  requireBusinessKey,
  runWithStepOutputs,
  STEP_OUTPUT_LARGE_MAX_ROWS,
  STEP_OUTPUT_MAX_ROWS,
  STEP_OUTPUT_REASON_OUTCOME,
  parseStepOutputReference,
  stepOutputsForExecution,
} from './automation-step-outputs'
import type { RunValueRef } from './automation-run-values'
import { isRunValueStoreError, RunValueStoreError } from './automation-run-values'
import {
  sanitizeConnectionCallDescription,
  sanitizeConnectionCallResult,
  type ConnectionCallInputs,
  type ConnectionCallPort,
  type ConnectionCallReadInput,
} from '../core/connection-call-port'
import { withTaskOrg } from '../org/row-org'
import { buildIntegrationRunPrincipalContext } from '../integration/automation-run-authority'
import type { CallConnectionReadDeps } from './automation-call-connection-save'
import {
  CALL_CONNECTION_ACTION_TYPE,
  deriveScopedPlan,
  isBranchStepsEnabled,
  scopedSteps,
  validateCallConnectionPlacement,
  isAutomationStepOutputsEnabled,
  isCallConnectionActionEnabled,
  isCallConnectionScheduleEnabled,
  isLargeReadEnabled,
  parsePersistedCallConnectionConfig,
  rowReferenceColumn,
  usesStepOutputs,
  type CallConnectionConfig,
} from './automation-call-connection'
import {
  parsePersistedTransformRecordsConfig,
  TRANSFORM_RECORDS_ACTION_TYPE,
  transformRows,
  transformTooLarge,
  transformSourceColumns,
  type TransformRecordFn,
  type TransformRecordsConfig,
} from './automation-transform-records'
import type { PickedRow } from '../integration/automation-picked-row'
import { checkRunIntegrationJobRuleSheet } from './automation-run-integration-job-rule-sheet'
import type { ManualRowsQueryFn } from './stock-preparation-manual-rows-gate'

/** The whole step, including checks, any busy wait and the configured read's own timeout. */
export const CALL_CONNECTION_STEP_TIMEOUT_MS = 30_000
/** How long, and how often, a scheduled step asks again while another read of the connection is running. */
const BUSY_WAIT_MS = 20_000
const BUSY_RETRY_MS = 1_000

export interface CallConnectionRunInput {
  config: unknown
  executionId: string
  sheetId: string
  ruleCreatedBy: string
  /** The step's structural path; only a top-level step has a bare index. */
  stepPath: string | undefined
  /** Who asked: the schedule unless a person is previewing. */
  origin?: ConnectionCallReadInput['automation']['origin']
}

export interface CallConnectionRunDeps extends Pick<CallConnectionReadDeps, 'readAuthority' | 'checkOwner'> {
  port(): ConnectionCallPort | null | undefined
  query: ManualRowsQueryFn
  shutdownSignal?: AbortSignal
  /** Takes a port call that outlives its step, so that shutdown can wait for it. */
  track(task: Promise<unknown>): void
  timeoutMs?: number
  /** Manual preview only: takes a completed step's rows. A scheduled run has no such receiver. */
  deliver?(rows: DeliveredRows): void
}

export type DeliveredRows = Readonly<{ columns: readonly string[]; rows: ReadonlyArray<Readonly<Record<string, unknown>>> }>

class Stop extends Error {
  constructor(readonly reason: StepOutputReason, readonly extra: Partial<Pick<StepOutput, 'errorClass' | 'capReached'>> = {}) {
    super(reason)
  }
}

/** The handles of what this execution's steps published. Keyed by the store, so they go when it goes. */
const handles = new WeakMap<RuleRunValueStore, Map<string, RunValueRef>>()
/** Only validated, opted-in executions. Even an unnamed read without a store shares the byte budget. */
const largeRuns = new Map<string, { bytes: number }>()
/** Per running execution: the tenant it reads for (a transform has no binding to take it from), each step's columns, and the picked row. */
const running = new Map<string, Readonly<{
  tenantId: string
  columns: ReadonlyMap<string, readonly string[]>
  positions?: ReadonlyMap<string, number>
  row?: PickedRow
  refusal?: StepOutputReason
}>>()
export const runningConnectionRunCount = (): number => running.size

/**
 * Run a rule's actions with a store for its named outputs. Independent unnamed reads can run without
 * a store, even on an invalid unbranched plan. Only a valid plan can opt into large reads.
 */
export async function withCallConnectionOutputs<T>(
  executionId: string,
  steps: ReadonlyArray<{ type: string; config?: unknown }>,
  run: () => Promise<T>,
  row?: PickedRow,
): Promise<T> {
  if (running.has(executionId) || largeRuns.has(executionId)) throw new RunValueStoreError('RUN_VALUE_INPUT')
  const flat = scopedSteps(steps)
  const branched = flat.some((step) => step.scope)
  const refused = async (refusal: StepOutputReason) => {
    running.set(executionId, { tenantId: '', columns: new Map(), refusal })
    try {
      return await run()
    } finally {
      running.delete(executionId)
    }
  }
  // Even an unnamed, independent read must not escape a rejected branch plan.
  const withoutPlan = async (refusal: StepOutputReason = 'config_invalid') => (branched ? refused(refusal) : run())
  // The branch could not be judged, so the rule cannot finish: the reads before it would be made for nothing, on every fire.
  if (!isStepConditionsEnabled() && flat.some((step) => step.type === CALL_CONNECTION_ACTION_TYPE)
    && flat.some((step) => stepConditionIds(step).some((id) => stepConditionField(id) !== null))) return refused('action_disabled')
  const placementError = () => validateCallConnectionPlacement({ actionType: steps[0].type, actionConfig: steps[0].config as Record<string, unknown>, actions: steps })
  if (branched) {
    if (!isBranchStepsEnabled()) return withoutPlan('action_disabled')
    if (placementError()) return withoutPlan()
  }
  const configs = flat.map((step) => (step.type === CALL_CONNECTION_ACTION_TYPE ? parsePersistedCallConnectionConfig(step.config) : undefined))
  const tenants = new Set(configs.flatMap((config) => (config ? [config.binding.tenantId] : [])))
  const [tenantId] = tenants
  const transforms = flat.map((step) => (step.type === TRANSFORM_RECORDS_ACTION_TYPE ? parsePersistedTransformRecordsConfig(step.config) : undefined))
  if (tenants.size !== 1 || configs.includes(null) || transforms.includes(null)) return withoutPlan()
  const needsStore = branched || configs.some((config) => config && usesStepOutputs(config))
  const eligible = isLargeReadEnabled() && !configs.some((config) => config?.rowInput?.writeBack) && (branched || !placementError())
  if (!needsStore && !eligible) return run()
  if (branched && !row && configs.some((config) => config?.rowInput)) return withoutPlan('input_unresolved')
  let plan: StepOutputPlan
  try {
    plan = deriveScopedPlan(flat.map((step, index) => ({ ...step, config: configs[index] ?? transforms[index] ?? step.config })))
  } catch (error) {
    if (!isRunValueStoreError(error)) throw error
    return withoutPlan('input_unresolved')
  }
  // The step reference graph alone cannot check picked-row bindings or transform source columns.
  const outputColumns = new Map(plan.producers.map(({ stepKey, columns }) => [stepKey, columns] as const))
  const firstRead = configs.find((config, index) => config && !flat[index].scope)
  const picked = firstRead?.rowInput?.columns
  const large = eligible && configs.every((config) => {
    if (!config) return true
    if (config.rowInput && (config !== firstRead || !row)) return false
    const key = rowReferenceColumn(config.inputs.key ?? '')
    return key === null || Object.hasOwn(picked ?? {}, key)
  }) && transforms.every((config) => {
    if (!config) return true
    if (config.source.withRow && !picked) return false
    return validTransformColumns(config, outputColumns.get(config.source.fromStep) ?? [], config.source.withRow ? Object.keys(picked ?? {}) : [])
  })
  const execute = async () => {
    if (!large) return run()
    largeRuns.set(executionId, { bytes: 0 })
    try {
      return await run()
    } finally {
      largeRuns.delete(executionId)
    }
  }
  if (!needsStore) return execute()
  const positions = branched ? new Map(flat.map(({ stepPath }, ordinal) => [stepPath, ordinal])) : undefined
  return runWithStepOutputs({ runId: executionId, tenantId }, plan, async (store) => {
    handles.set(store, new Map())
    running.set(executionId, { tenantId, positions, columns: outputColumns, ...(row ? { row } : {}) })
    try {
      return await execute()
    } finally {
      running.delete(executionId)
    }
  }, large ? STEP_OUTPUT_LARGE_MAX_ROWS : STEP_OUTPUT_MAX_ROWS)
}

type PublicationErrorCode = 'RUN_VALUE_INPUT' | 'RUN_VALUE_OUTPUT_TOO_LARGE'
const PUBLICATION_REASON: Pick<RunValueErrorReasonMap, PublicationErrorCode> = {
  RUN_VALUE_INPUT: 'output_not_scalar',
  RUN_VALUE_OUTPUT_TOO_LARGE: 'output_too_large',
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  return left.length === right.length && left.every((entry, index) => entry === right[index])
}

function configIdOf(config: unknown): string {
  const id = (config as { operation?: { configId?: unknown } } | null | undefined)?.operation?.configId
  return typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(id) ? id : 'invalid'
}

/** Never throws: every way to stop is a closed reason. */
export async function runCallConnectionStep(input: CallConnectionRunInput, deps: CallConnectionRunDeps): Promise<StepOutput> {
  // Monotonic: a corrected system clock must not make a duration negative.
  const startedAt = performance.now()
  const settle = (reason: StepOutputReason, extra: Partial<StepOutput> = {}): StepOutput => buildStepOutput({
    outcome: STEP_OUTPUT_REASON_OUTCOME[reason],
    reason,
    operation: { kind: 'read_source_config', configId: configIdOf(input.config) },
    counts: extra.counts ?? { rows: 0, columns: 0, bytes: 0 },
    capReached: extra.capReached ?? false,
    complete: reason === 'ok',
    durationMs: Math.round(performance.now() - startedAt),
    ...(extra.errorClass !== undefined ? { errorClass: extra.errorClass } : {}),
  })
  try {
    return settle('ok', { counts: await withinTimeLimit(deps, (limit) => readWhenFree(input, deps, limit)) })
  } catch (error) {
    // Anything not refused by name below is a fault around the read; its text may hold values and is dropped.
    return error instanceof Stop ? settle(error.reason, error.extra) : settle('source_error')
  }
}

interface TimeLimit {
  signal: AbortSignal
  throwIfStopped(): void
  /** Awaits `start()`, but gives up at the signal: a late answer is dropped, and shutdown still waits for it. */
  untilStopped<T>(start: () => Promise<T>): Promise<T>
}

async function withinTimeLimit<T>(deps: CallConnectionRunDeps, run: (limit: TimeLimit) => Promise<T>): Promise<T> {
  const { shutdownSignal } = deps
  const timeoutMs = deps.timeoutMs ?? CALL_CONNECTION_STEP_TIMEOUT_MS
  const deadline = performance.now() + timeoutMs
  const controller = new AbortController()
  const abort = () => controller.abort()
  const timer = setTimeout(abort, timeoutMs)
  shutdownSignal?.addEventListener('abort', abort, { once: true })
  if (shutdownSignal?.aborted) abort()
  const { signal } = controller
  const stop = () => new Stop(shutdownSignal?.aborted ? 'shutdown' : 'timeout')
  // The clock too: work that blocks the event loop holds the timer back.
  const throwIfStopped = () => { if (signal.aborted || performance.now() >= deadline) throw stop() }
  const untilStopped = async <R>(start: () => Promise<R>): Promise<R> => {
    throwIfStopped()
    const task = Promise.resolve().then(start)
    let onAbort = () => {}
    const stopped = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        deps.track(task)
        reject(stop())
      }
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      const value = await Promise.race([task, stopped])
      throwIfStopped()
      return value
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }
  try {
    return await run({ signal, throwIfStopped, untilStopped })
  } finally {
    clearTimeout(timer)
    // The shutdown signal lives as long as the service; a step must not stay attached to it.
    shutdownSignal?.removeEventListener('abort', abort)
  }
}

/** Never infer a branch ordinal from its child index. A resumed job has lost the whole in-memory plan. */
function stepPosition({ executionId, stepPath }: Pick<CallConnectionRunInput, 'executionId' | 'stepPath'>): number {
  const own = running.get(executionId)
  if (own?.refusal) throw new Stop(own.refusal)
  if (!stepPath) throw new Stop('config_invalid')
  const branch = /^\d+\.branch\.[A-Za-z0-9_:.-]+\.\d+$/.test(stepPath)
  if ((branch || own?.positions) && !isBranchStepsEnabled()) throw new Stop('action_disabled')
  if (branch && !own?.positions) throw new Stop('input_unresolved')
  const position = own?.positions ? own.positions.get(stepPath) : /^\d+$/.test(stepPath) ? Number(stepPath) : undefined
  if (position === undefined) throw new Stop('config_invalid')
  return position
}

/** Everything a read must pass before it is sent; asks the port to describe the read, never to make it. */
async function admitRead(input: CallConnectionRunInput, deps: CallConnectionRunDeps, { untilStopped }: TimeLimit) {
  if (!isCallConnectionActionEnabled()) throw new Stop('action_disabled')
  if (input.origin !== 'steps_preview' && !isCallConnectionScheduleEnabled()) throw new Stop('schedule_disabled')
  const config = parsePersistedCallConnectionConfig(input.config)
  const position = stepPosition(input)
  if (!config) throw new Stop('config_invalid')
  if (usesStepOutputs(config) && !isAutomationStepOutputsEnabled()) throw new Stop('action_disabled')
  if (config.binding.principalId !== input.ruleCreatedBy) throw new Stop('principal_unauthorized')

  const sheet = await untilStopped(() => checkRunIntegrationJobRuleSheet(deps.query, { sheetId: input.sheetId, tenantId: config.binding.tenantId }))
  if (sheet.ok === false) throw new Stop(sheet.refusal === 'unreadable' ? 'authority_unavailable' : 'rule_sheet_unregistered')
  const port = deps.port()
  if (!port) throw new Stop('port_inactive')
  const authority = await untilStopped(() => deps.readAuthority(config.binding))
  if (authority.ok === false) throw new Stop(authority.reason)

  const store = stepOutputsForExecution({ runId: input.executionId, tenantId: config.binding.tenantId })
  const published = store && handles.get(store)
  // A named output with nowhere to go would let the rule read and then lose the answer.
  if (config.stepKey !== undefined && !published) throw new Stop(config.inputs.key?.includes('{{') ? 'input_unresolved' : 'config_invalid')

  const context = buildIntegrationRunPrincipalContext(authority.user, {})
  const { pageIndex } = config.inputs
  const described = sanitizeConnectionCallDescription(await untilStopped(() => withTaskOrg(context.authenticatedTenantId, () => port.describeRead({
    context,
    acceptShared: true,
    operation: { ...config.operation },
    ...(pageIndex !== undefined ? { inputs: { pageIndex } } : {}),
  }))))
  if (described.ok === false) throw new Stop(described.reason)
  if (
    described.contentKey !== config.operation.contentKey || described.workspaceId !== config.operation.workspaceId
    || described.systemId !== config.connection.systemId || described.rowSource !== config.rowSource
    || (described.share?.grantId ?? null) !== config.connection.grantId
    || !sameList(described.columns, config.output.columns)
  ) throw new Stop('operation_changed')
  const { share } = described
  if (share) {
    const reason = await untilStopped(() => deps.checkOwner({ principalId: share.ownerId, tenantId: config.binding.tenantId }))
    if (reason) throw new Stop(reason)
  }

  return { config, position, port, context, store, published }
}

/** Would this step still be let through? Null, or the reason it would not. Reads nothing. */
export async function recheckCallConnectionStep(input: CallConnectionRunInput, deps: CallConnectionRunDeps): Promise<StepOutputReason | null> {
  try {
    await withinTimeLimit(deps, (limit) => admitRead(input, deps, limit))
    return null
  } catch (error) {
    return error instanceof Stop ? error.reason : 'authority_unavailable'
  }
}

/**
 * Rules on the same clock minute meet at one connection, which takes one read at a time, and nobody is there to try a
 * scheduled run again. Every try is a whole one: a right, a share or an approval withdrawn meanwhile refuses it. A
 * person looking at a preview is told at once.
 */
async function readWhenFree(input: CallConnectionRunInput, deps: CallConnectionRunDeps, limit: TimeLimit): Promise<StepOutput['counts']> {
  const lastTry = performance.now() + BUSY_WAIT_MS
  for (;;) {
    try {
      return await readAndPublish(input, deps, limit)
    } catch (error) {
      const waits = error instanceof Stop && error.reason === 'busy' && (input.origin ?? 'schedule') === 'schedule'
      if (!waits || performance.now() + BUSY_RETRY_MS > lastTry) throw error
    }
    await limit.untilStopped(() => new Promise((resolve) => setTimeout(resolve, BUSY_RETRY_MS)))
  }
}

async function readAndPublish(input: CallConnectionRunInput, deps: CallConnectionRunDeps, limit: TimeLimit): Promise<StepOutput['counts']> {
  const { signal, throwIfStopped, untilStopped } = limit
  const { config, position, port, context, store, published } = await admitRead(input, deps, limit)
  const inputs = resolveInputs(config, position, input.executionId, store, published)
  const largeRead = largeRuns.has(input.executionId)
  const result = sanitizeConnectionCallResult(await untilStopped(() => withTaskOrg(context.authenticatedTenantId, () => port.callRead({
    context,
    acceptShared: true,
    ...(largeRead ? { largeRead: true as const } : {}),
    ...(config.connection.grantId ? { grantId: config.connection.grantId } : {}),
    operation: { ...config.operation },
    inputs,
    rowSource: config.rowSource,
    signal,
    checkpoint: async () => throwIfStopped(),
    automation: { executionId: input.executionId, stepPath: input.stepPath as string, origin: input.origin ?? 'schedule' },
  }))))
  if (result.reason !== 'ok' || !result.data) {
    throw new Stop(result.reason === 'ok' ? 'source_error' : result.reason, {
      capReached: result.capReached,
      ...(result.errorClass !== undefined ? { errorClass: result.errorClass } : {}),
    })
  }
  const { columns, rows } = result.data
  if (!sameList(columns, config.output.columns)) throw new Stop('source_error')
  if (largeRead && rows.length > STEP_OUTPUT_LARGE_MAX_ROWS) throw new Stop('row_cap_reached', { capReached: true })
  const counts = publish(input.executionId, config, rows, store, published)
  deps.deliver?.({ columns: config.output.columns, rows })
  return counts
}

export interface TransformRunInput {
  config: unknown
  executionId: string
  stepPath: string | undefined
  deliver?: CallConnectionRunDeps['deliver']
}

function validTransformColumns(config: TransformRecordsConfig, source: readonly string[], picked: readonly string[]): boolean {
  return !picked.some((column) => source.includes(column))
    && transformSourceColumns(config).every(({ column }) => source.includes(column) || picked.includes(column))
}

/**
 * Convert the rows an earlier step published in this execution. No database and no port. `failed` names rows and
 * target columns for a person looking at a preview; it is not part of the logged output.
 */
export async function runTransformRecordsStep(
  input: TransformRunInput,
  loadTransformRecord: () => Promise<TransformRecordFn>,
): Promise<{ output: StepOutput; failed?: { rows: number[]; fields: string[] } }> {
  const startedAt = performance.now()
  const settle = (reason: StepOutputReason, counts: StepOutput['counts'] = { rows: 0, columns: 0, bytes: 0 }): StepOutput => buildStepOutput({
    outcome: STEP_OUTPUT_REASON_OUTCOME[reason], reason, counts, capReached: false, complete: reason === 'ok', durationMs: Math.round(performance.now() - startedAt),
  })
  if (!isCallConnectionActionEnabled() || !isAutomationStepOutputsEnabled()) return { output: settle('action_disabled') }
  let position
  try {
    position = stepPosition(input)
  } catch (error) {
    return { output: settle(error instanceof Stop ? error.reason : 'config_invalid') }
  }
  const config = parsePersistedTransformRecordsConfig(input.config)
  const own = running.get(input.executionId)
  const scope = { runId: input.executionId, tenantId: own?.tenantId ?? '' }
  const store = scope.tenantId ? stepOutputsForExecution(scope) : undefined
  const published = store && handles.get(store)
  if (!config || !own || !store || !published) return { output: settle('config_invalid') }
  // The save gate checked this too; a rule stored another way must not read a hole as "empty". Judged by the declared
  // columns, not by a row: a read that found nothing has none.
  const sourceColumns = own.columns.get(config.source.fromStep) ?? []
  const row = config.source.withRow ? own.row : undefined
  if (config.source.withRow && !row) return { output: settle('input_unresolved') }
  if (!validTransformColumns(config, sourceColumns, Object.keys(row ?? {}))) return { output: settle('config_invalid') }
  let rows
  try {
    rows = store.resolveRows(published.get(config.source.fromStep), { fromStep: config.source.fromStep }, position, scope)
  } catch (error) {
    if (isRunValueStoreError(error)) return { output: settle('input_unresolved') }
    throw error
  }
  if (row) rows = rows.map((source) => ({ ...row, ...source }))
  try {
    if (transformTooLarge(rows, config)) throw new Stop('output_too_large')
    const result = transformRows(rows, config, await loadTransformRecord())
    if (result.ok === false) return { output: settle('transform_failed'), failed: { rows: result.failedRows, fields: result.failedFields } }
    const counts = publish(input.executionId, config, result.rows, store, published)
    input.deliver?.({ columns: config.output.columns, rows: result.rows })
    return { output: settle('ok', counts) }
  } catch (error) {
    // The engine's own text quotes the values; only the closed reason leaves.
    return { output: settle(error instanceof Stop ? error.reason : 'transform_failed') }
  }
}

/** The business key as text or number, or `input_unresolved`; nothing has been sent yet. */
function resolveInputs(
  config: CallConnectionConfig,
  position: number,
  executionId: string,
  store: RuleRunValueStore | undefined,
  published: ReadonlyMap<string, RunValueRef> | undefined,
): ConnectionCallInputs {
  const { key, pageIndex } = config.inputs
  const page = pageIndex !== undefined ? { pageIndex } : {}
  const row = running.get(executionId)?.row
  // A rule that waits for a picked row reads nothing without one, whether or not this step uses it.
  if (config.rowInput && !row) throw new Stop('input_unresolved')
  const rowColumn = key === undefined ? null : rowReferenceColumn(key)
  if (rowColumn !== null) {
    const value = row && Object.prototype.hasOwnProperty.call(row, rowColumn) ? row[rowColumn] : null
    try {
      return { ...page, key: requireBusinessKey(value) }
    } catch (error) {
      if (isRunValueStoreError(error)) throw new Stop('input_unresolved')
      throw error
    }
  }
  if (key === undefined || !key.includes('{{')) return { ...page, ...(key !== undefined ? { key } : {}) }
  try {
    const stepKey = /^\{\{\s*steps\.(\w+)\./.exec(key)?.[1] ?? ''
    const value = store?.resolveScalar(published?.get(stepKey), key, position, { runId: executionId, tenantId: config.binding.tenantId })
    return { ...page, key: requireBusinessKey(value) }
  } catch (error) {
    if (isRunValueStoreError(error)) throw new Stop('input_unresolved')
    throw error
  }
}

/** What a branch condition of the step at `position` names. */
export function resolveStepCondition(executionId: string, position: number, reference: string): unknown {
  const own = running.get(executionId)
  if (own?.refusal === 'action_disabled') throw new StepConditionError('action_disabled')
  const tenantId = own?.tenantId
  const scope = { runId: executionId, tenantId: tenantId ?? '' }
  const store = tenantId ? stepOutputsForExecution(scope) : undefined
  if (!store || !isAutomationStepOutputsEnabled()) throw new StepConditionError('input_unresolved')
  try {
    const ordinal = own?.positions ? own.positions.get(String(position)) : position
    if (ordinal === undefined) throw new StepConditionError('input_unresolved')
    return store.resolveScalar(handles.get(store)?.get(parseStepOutputReference(reference).stepKey), reference, ordinal, scope)
  } catch (error) {
    if (isRunValueStoreError(error)) throw new StepConditionError('input_unresolved')
    throw error
  }
}

function publish(
  executionId: string,
  config: Pick<CallConnectionConfig, 'stepKey' | 'output'>,
  rows: ReadonlyArray<Record<string, unknown>>,
  store: RuleRunValueStore | undefined,
  published: Map<string, RunValueRef> | undefined,
): StepOutput['counts'] {
  try {
    // Measured for an unnamed step too: the limits are on what a step reads, not on what a later one uses.
    const large = largeRuns.get(executionId)
    const bytes = measureStepOutput(rows, config.output.columns, large ? STEP_OUTPUT_LARGE_MAX_ROWS : STEP_OUTPUT_MAX_ROWS)
    if (large && large.bytes + bytes > EXECUTION_STEP_OUTPUTS_MAX_BYTES) throw new Stop('output_too_large')
    if (config.stepKey !== undefined && store && published) published.set(config.stepKey, store.publish(config.stepKey, rows))
    if (large) large.bytes += bytes
    return { rows: rows.length, columns: config.output.columns.length, bytes }
  } catch (error) {
    if (!isRunValueStoreError(error)) throw error
    throw new Stop(PUBLICATION_REASON[error.code as PublicationErrorCode] ?? 'output_not_scalar')
  }
}

/**
 * iPaaS S4-d — the manual preview of a rule's read and transform steps (ADR adr-ipaas-steps-s1-s4-20261116 §6.4).
 * The rule's owner sees the rows of the last step; nothing else of the rule runs, and nothing is written but one
 * values-free summary row.
 *
 * It is a REAL read: the same switches, approved configurations and run-time checks as a scheduled run
 * (automation-call-connection-run.ts). On top of those, the admission transaction of the synthetic preview
 * (automation-synthetic-preview.ts, lock order and disclosed gap described there) runs at the start, before every read
 * and before the rows are handed out. A right revoked after a check is seen at the next one: the read already admitted
 * still goes out.
 */
import { randomUUID } from 'node:crypto'
import {
  continuesAfterFailure,
  isAutomationStepOutputsEnabled,
  isBranchStepsEnabled,
  isCallConnectionActionEnabled,
  isReadStepType,
  isRowWriteBackEnabled,
  parsePersistedCallConnectionConfig,
  scopedSteps,
  topLevelSteps,
  validateCallConnectionPlacement,
  CALL_CONNECTION_ACTION_TYPE,
  type ScopedStep,
} from '../multitable/automation-call-connection'
import {
  recheckCallConnectionStep,
  resolveStepCondition,
  runCallConnectionStep,
  runTransformRecordsStep,
  withCallConnectionOutputs,
  type CallConnectionRunDeps,
  type CallConnectionRunInput,
  type DeliveredRows,
} from '../multitable/automation-call-connection-run'
import type { AutomationConditionField, ConditionGroup } from '../multitable/automation-conditions'
import { CONDITION_BRANCH_ACTION_TYPE, matchBranch, StepConditionError, stepConditionIds } from '../multitable/automation-step-condition-values'
import type { Queryable } from '../multitable/automation-durable-dispatcher'
import { STEP_OUTPUT_REASON_OUTCOME, type StepOutput, type StepOutputReason } from '../multitable/automation-step-outputs'
import type { TransformRecordFn } from '../multitable/automation-transform-records'
import { resolveIntegrationRunPrincipalOnTransaction } from './automation-run-authority'
import type { PickedRow } from './automation-picked-row'
import { admitPreviewOnTransaction, syntheticPreviewErrorCode, type SyntheticPreviewScope } from './automation-synthetic-preview'

export type StepsPreviewScope = SyntheticPreviewScope
export type StepsPreviewCode = 'INPUT' | 'DISABLED' | 'DENIED' | 'NOT_FOUND' | 'NOT_PREVIEWABLE' | 'CANCELLED' | 'INACTIVE' | 'UNAVAILABLE'

export class StepsPreviewError extends Error {
  constructor(readonly previewCode: StepsPreviewCode) {
    super(`STEPS_PREVIEW_${previewCode}`)
    this.name = 'StepsPreviewError'
  }
}

export interface StepsPreviewStep {
  /** Position among the rule's actions, from 0. */
  index: number
  /** Inside a branch, index is its parent's position and the path identifies the action. */
  stepPath?: string
  type: string
  output: StepOutput
}

export interface StepsPreviewResult {
  outcome: StepOutput['outcome']
  reason: StepOutputReason
  steps: StepsPreviewStep[]
  /** Which branch was taken at each decision, or null if none matched. */
  branches?: Array<{ index: number; key: string | null }>
  /** The last step's rows, when it completed; an earlier step may still have failed and been passed over. */
  columns?: string[]
  rows?: Array<Record<string, unknown>>
  /** Which rows and target columns a transform could not convert. */
  failed?: { rows: number[]; fields: string[] }
  /** Field id to result column, as the rule that ran says; only for a completed preview while write-back is on. */
  writeBack?: Record<string, string>
  /** With `writeBack`: the fields the rule takes from the picked row, by which a person knows it. */
  rowFields?: string[]
}

export type StepsPreviewLogEntry = Readonly<{
  executionId: string
  ruleId: string
  sheetId: string
  actorId: string
  triggeredAt: string
  finishedAt: string
  durationMs: number
  /** Null: completed. Otherwise `outcome(reason)` or a fixed STEPS_PREVIEW_* code. */
  error: string | null
  steps: readonly StepsPreviewStep[]
}>

export interface StepsPreviewDeps extends Pick<CallConnectionRunDeps, 'port' | 'query' | 'readAuthority' | 'checkOwner' | 'track'> {
  /** READ COMMITTED. */
  transaction<T>(work: (trx: Queryable) => Promise<T>): Promise<T>
  loadTransformRecord: () => Promise<TransformRecordFn>
  recordSummary(trx: Queryable, entry: StepsPreviewLogEntry): Promise<void>
  /** Reads with the rights of the person asking. */
  readRow(recordId: string, columns: Readonly<Record<string, string>>): Promise<PickedRow | null>
  /** For a fill the editor initiates the run, but the stored creator owns the reads. */
  checkRowFill?(stored: Record<string, unknown>): void
  clientSignal?: AbortSignal
  shutdownSignal: AbortSignal
}

/** The same live check a scheduled run makes of the rule's creator. */
async function refuseRunPrincipal(trx: Queryable, { actorId, tenantId }: StepsPreviewScope): Promise<'DENIED' | 'UNAVAILABLE' | null> {
  const resolution = await resolveIntegrationRunPrincipalOnTransaction(trx, { principalId: actorId, tenantId })
  if (resolution.ok === false) return resolution.reason === 'principal_unauthorized' ? 'DENIED' : 'UNAVAILABLE'
  return null
}

const fail = (code: StepsPreviewCode): never => { throw new StepsPreviewError(code) }

export function parseStepsPreviewRequest(body: unknown): { recordId?: string } {
  if (body === undefined || body === null) return {}
  if (typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some((key) => key !== 'recordId')) return fail('INPUT')
  const { recordId } = body as { recordId?: unknown }
  if (recordId === undefined) return {}
  return typeof recordId === 'string' && recordId.length > 0 && recordId.length <= 256 && recordId.trim() === recordId ? { recordId } : fail('INPUT')
}

export async function runStepsPreview(scope: StepsPreviewScope, body: unknown, deps: StepsPreviewDeps): Promise<StepsPreviewResult> {
  const enabled = () => isCallConnectionActionEnabled() && isAutomationStepOutputsEnabled()
  if (!enabled()) fail('DISABLED')
  const { recordId } = parseStepsPreviewRequest(body)
  const throwIfStopped = () => {
    if (deps.shutdownSignal.aborted) fail('INACTIVE')
    if (deps.clientSignal?.aborted) fail('CANCELLED')
  }
  const signal = deps.clientSignal ? AbortSignal.any([deps.shutdownSignal, deps.clientSignal]) : deps.shutdownSignal
  /** Awaits `start()`, but gives up as soon as either side is gone; shutdown still waits for what was started. */
  const untilStopped = async <T>(start: () => Promise<T>): Promise<T> => {
    throwIfStopped()
    // Started a tick later, so that a stop while it starts is heard too.
    const task = Promise.resolve().then(start)
    let onAbort = () => {}
    const stopped = new Promise<void>((resolve) => {
      onAbort = () => { deps.track(task); resolve() }
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      const value = await Promise.race([task, stopped])
      throwIfStopped()
      return value as T
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  const admit = async <T>(work: (trx: Queryable, stored: Record<string, unknown>) => Promise<T>): Promise<T> => {
    throwIfStopped()
    if (!enabled()) fail('DISABLED')
    try {
      return await untilStopped(() => deps.transaction(async (trx) => {
        const rule = await admitPreviewOnTransaction(trx, scope, refuseRunPrincipal, deps.checkRowFill)
        return work(trx, rule)
      }))
    } catch (error) {
      if (error instanceof StepsPreviewError) throw error
      const code = syntheticPreviewErrorCode(error)
      return fail(code === 'DENIED' || code === 'NOT_FOUND' ? code : 'UNAVAILABLE')
    }
  }
  const checkpoint = () => admit(async () => {})

  const stored = await admit(async (trx, rule) => deps.checkRowFill ? rule
    : (await trx.query('SELECT action_type, action_config, actions FROM automation_rules WHERE id = $1', [scope.ruleId])).rows[0])
  const creatorId = deps.checkRowFill ? String(stored.created_by) : scope.actorId
  const shape = { actionType: String(stored?.action_type), actionConfig: stored?.action_config as Record<string, unknown>, actions: stored?.actions as never }
  const all = topLevelSteps(shape)
  const sequence = scopedSteps(all)
  const branchSteps = sequence.filter((step) => step.scope && isReadStepType(step.type))
  const hasBranchSteps = branchSteps.length > 0
  const reads = sequence.filter(({ type }) => type === CALL_CONNECTION_ACTION_TYPE)
    .map((step) => ({ scope: step.scope, config: parsePersistedCallConnectionConfig(step.config) }))
  if (reads.length === 0 || validateCallConnectionPlacement(shape) !== null) fail('NOT_PREVIEWABLE')
  // The rule reads for the tenant it was saved in; a session elsewhere may not see it.
  if (reads.some(({ config }) => config && config.binding.tenantId !== scope.tenantId)) fail('DENIED')
  const rowInput = reads.find((step) => !step.scope && step.config?.rowInput)?.config?.rowInput
  if ((rowInput === undefined) !== (recordId === undefined)) fail('INPUT')

  const executionId = `atp_${randomUUID()}`
  const triggeredAt = new Date().toISOString()
  const startedAt = performance.now()
  const steps: StepsPreviewStep[] = []
  let delivered: DeliveredRows | undefined
  let failed: StepsPreviewResult['failed']
  const branches: NonNullable<StepsPreviewResult['branches']> = []
  let stopped: StepOutputReason | null = null
  let released = false

  const runDeps: CallConnectionRunDeps = {
    port: deps.port, query: deps.query, readAuthority: deps.readAuthority, checkOwner: deps.checkOwner,
    track: deps.track, shutdownSignal: signal, deliver: (rows) => { delivered = rows },
  }
  const attempted: CallConnectionRunInput[] = []
  const pickRow = async () => (rowInput && recordId !== undefined ? untilStopped(() => deps.readRow(recordId, rowInput.columns)) : undefined)
  const runStep = async (step: ScopedStep): Promise<boolean> => {
    const { config, stepPath, index, type } = step
    let output: StepOutput
    if (type === CALL_CONNECTION_ACTION_TYPE) {
      await checkpoint()
      const input = { config, executionId, sheetId: scope.sheetId, ruleCreatedBy: creatorId, stepPath, origin: 'steps_preview' as const }
      attempted.push(input)
      output = await runCallConnectionStep(input, runDeps)
    } else {
      const turned = await untilStopped(() => runTransformRecordsStep({ config, executionId, stepPath, deliver: runDeps.deliver }, deps.loadTransformRecord))
      output = turned.output
      failed ??= turned.failed
    }
    throwIfStopped()
    steps.push({ index, ...(step.scope ? { stepPath } : {}), type, output })
    if (output.outcome === 'completed') return true
    stopped ??= output.reason
    delivered = undefined
    return continuesAfterFailure(step, output.reason)
  }
  /** As the schedule would decide it: on an empty record. */
  const runBranch = async ({ config, index }: ScopedStep) => {
    const { rows } = await untilStopped(() => deps.query('SELECT id, type, property FROM meta_fields WHERE sheet_id = $1', [scope.sheetId]))
    const { branches: list = [], defaultBranch } = config as { branches?: Array<{ key: string; conditions?: ConditionGroup }>; defaultBranch?: { key: string } | null }
    let key: string | null
    try {
      const taken = matchBranch({ branches: list }, {}, { fields: rows as AutomationConditionField[] }, (reference) => resolveStepCondition(executionId, index, reference))
      key = (taken ?? defaultBranch)?.key ?? null
    } catch (error) {
      if (!(error instanceof StepConditionError)) throw error
      stopped = error.reason
      delivered = undefined
      return
    }
    branches.push({ index, key })
    if (key === null) return
    for (const child of branchSteps) {
      if (child.scope === `${index}.branch.${key}` && !await runStep(child)) break
    }
  }
  const runSteps = async () => {
    for (const step of sequence) {
      if (step.scope) continue
      if (isReadStepType(step.type)) {
        if (!await runStep(step)) break
      } else if (step.type === CONDITION_BRANCH_ACTION_TYPE) {
        if (stopped) continue
        if (stepConditionIds(step).length || branchSteps.some((child) => child.index === step.index)) await runBranch(step)
        // A continued failure only lets later reads in that branch run.
        if (stopped) break
      }
    }
    // In a fill the way a read failed tells something about the source, so it goes through the same checks.
    if (stopped && !delivered && !hasBranchSteps && !deps.checkRowFill) return
    // Once more before the rows are handed out: still the owner's rule, a row this person may still see (its values can
    // be among the results), and still reads they may make.
    await checkpoint()
    const withhold = (reason: StepOutputReason) => { stopped = reason; delivered = undefined }
    if (await pickRow() === null) return withhold('row_unavailable')
    for (const input of attempted) {
      const refused = await recheckCallConnectionStep(input, runDeps)
      if (refused) return withhold(refused)
    }
    if (hasBranchSteps && !isBranchStepsEnabled()) return withhold('action_disabled')
    throwIfStopped()
    released = true
  }

  let refusal: StepsPreviewError | null = null
  try {
    if (hasBranchSteps && !isBranchStepsEnabled()) stopped = 'action_disabled'
    else {
      const row = await pickRow()
      if (row === null) {
        stopped = 'row_unavailable'
        if (deps.checkRowFill) await checkpoint()
      } else await withCallConnectionOutputs(executionId, all, runSteps, row)
    }
  } catch (error) {
    refusal = error instanceof StepsPreviewError ? error : new StepsPreviewError('UNAVAILABLE')
  }

  // A path, a transform diagnostic, or even the number of steps can give away which branch ran, in the record too.
  const told = hasBranchSteps && !released ? [] : steps
  const verdict = stopped ? `${STEP_OUTPUT_REASON_OUTCOME[stopped as StepOutputReason]}(${stopped})` : null
  try {
    await deps.transaction((trx) => deps.recordSummary(trx, {
      executionId, ruleId: scope.ruleId, sheetId: scope.sheetId, actorId: scope.actorId, triggeredAt, finishedAt: new Date().toISOString(),
      durationMs: Math.round(performance.now() - startedAt), error: refusal?.message ?? verdict, steps: told,
    }))
  } catch {
    // A preview nobody can find afterwards is not shown.
    refusal ??= new StepsPreviewError('UNAVAILABLE')
  }
  if (refusal) throw refusal
  throwIfStopped()
  const reason: StepOutputReason = stopped ?? 'ok'
  return {
    outcome: STEP_OUTPUT_REASON_OUTCOME[reason],
    reason,
    // A fill shows no step to anyone; it needs the cause of a stop.
    steps: deps.checkRowFill ? steps : told,
    ...(released && branches.length > 0 ? { branches } : {}),
    ...(delivered ? { columns: [...delivered.columns], rows: delivered.rows.map((row) => ({ ...row })) } : {}),
    ...(failed && (!hasBranchSteps || released) ? { failed } : {}),
    ...(reason === 'ok' && delivered && rowInput?.writeBack && isRowWriteBackEnabled() ? { writeBack: { ...rowInput.writeBack }, rowFields: Object.values(rowInput.columns) } : {}),
  }
}

import { isDeepStrictEqual } from 'node:util'
import type { Request } from 'express'
import {
  CALL_CONNECTION_ACTION_TYPE,
  deriveScopedPlan,
  isAutomationStepOutputsEnabled,
  isBranchStepsEnabled,
  isCallConnectionActionEnabled,
  isRowFillEnabled,
  isRowWriteBackEnabled,
  parsePersistedCallConnectionConfig,
  scopedSteps,
  topLevelSteps,
  validateCallConnectionPlacement,
} from '../multitable/automation-call-connection'
import type { AutomationService } from '../multitable/automation-service'
import type { AutomationAction } from '../multitable/automation-actions'
import type { StepOutputReason } from '../multitable/automation-step-outputs'
import { parsePersistedTransformRecordsConfig, TRANSFORM_RECORDS_ACTION_TYPE } from '../multitable/automation-transform-records'
import { admitRowFillEditorOnTransaction } from './automation-synthetic-preview'
import { YIDA_SHEET_SOURCE_FIELD_TYPES } from './yida-sheet-source'
import { StepsPreviewError, type StepsPreviewDeps, type StepsPreviewResult, type StepsPreviewScope } from './automation-steps-preview'
import {
  mayEditRow, offerRowWriteBack, readRowState, RowWriteBackError, writeContext, writeRowBack,
  type RowWriteBackConfirmation, type RowWriteBackDeps,
} from './automation-row-writeback'

export function rowFillAvailable(): boolean {
  return isRowFillEnabled() && isRowWriteBackEnabled() && isCallConnectionActionEnabled() && isAutomationStepOutputsEnabled()
}

export type RowFillSheet = Omit<StepsPreviewScope, 'ruleId'>
export type RowFillInput = { recordId: string } | RowWriteBackConfirmation
export type RowFillOptions = { req: Request; writeBack: RowWriteBackDeps; clientSignal: AbortSignal }

// Bind the integration to the host's preview lifecycle only after the route admits a live editor.
export function createRowFillService(host: Pick<AutomationService, 'previewSteps'>, transaction: StepsPreviewDeps['transaction']) {
  return {
    listRowFills(scope: RowFillSheet, options: RowFillOptions) {
      return listRowFills(scope, options, transaction)
    },
    runRowFill(scope: StepsPreviewScope, input: RowFillInput, options: RowFillOptions) {
      return runRowFill(scope, input, options, (checks) => host.previewSteps(scope, { recordId: input.recordId }, {
        ...checks, clientSignal: options.clientSignal,
      }))
    },
  }
}

/** Only the effective actions count, including reads on paths this run might skip. */
function offeredFill(rule: Record<string, unknown>, tenantId: string) {
  if (typeof rule.created_by !== 'string' || (rule.actions != null && !Array.isArray(rule.actions))) return null
  try {
    const shape = {
      actionType: String(rule.action_type), actionConfig: rule.action_config as Record<string, unknown>, actions: rule.actions as AutomationAction[] | null,
    }
    if (validateCallConnectionPlacement(shape)) return null
    const steps = scopedSteps(topLevelSteps(shape))
    if (!isBranchStepsEnabled() && steps.some((step) => step.scope)) return null
    const first = steps.find((step) => !step.scope && step.type === CALL_CONNECTION_ACTION_TYPE)
    let writeBack: Record<string, string> | undefined
    let columns: string[] = []
    for (const step of steps) {
      if (step.type === TRANSFORM_RECORDS_ACTION_TYPE) {
        const config = parsePersistedTransformRecordsConfig(step.config)
        if (!config) return null
        step.config = config
        columns = config.output.columns
      }
      if (step.type !== CALL_CONNECTION_ACTION_TYPE) continue
      const config = parsePersistedCallConnectionConfig(step.config)
      if (!config || config.connection.grantId || config.binding.tenantId !== tenantId || config.binding.principalId !== rule.created_by) return null
      if (step === first && config.rowInput?.forEditors) writeBack = config.rowInput.writeBack
      else if (config.rowInput) return null
      step.config = config
      columns = config.output.columns
    }
    if (!writeBack || Object.values(writeBack).some((column) => !columns.includes(column))) return null
    deriveScopedPlan(steps)
    return Object.keys(writeBack)
  } catch {
    return null
  }
}

function writableTargets(allowed: NonNullable<Awaited<ReturnType<typeof writeContext>>>, targets: readonly string[]) {
  return allowed.mayEditFields(targets)
    && targets.every((id) => allowed.context.fields.some((field) => field.id === id && YIDA_SHEET_SOURCE_FIELD_TYPES.has(field.type)))
}

export async function listRowFills(scope: RowFillSheet, { req, writeBack }: RowFillOptions, transaction: StepsPreviewDeps['transaction']) {
  if (!rowFillAvailable()) throw new StepsPreviewError('DISABLED')
  const { rows } = await writeBack.query(
    `SELECT id, name, created_by, action_type, action_config, actions
       FROM automation_rules WHERE sheet_id = $1 ORDER BY COALESCE(name, ''), id`,
    [scope.sheetId],
  )
  const offered = (rows as Array<Record<string, unknown>>).flatMap((rule) => {
    const targets = offeredFill(rule, scope.tenantId)
    return targets ? [{ id: String(rule.id), name: String(rule.name ?? ''), targets }] : []
  })
  // The page asks on every opened sheet, and most have no such rule: then nobody's rows are read or locked.
  if (!offered.length) return []
  const allowed = await writeContext(req, scope.sheetId, writeBack)
  const usable = allowed ? offered.filter(({ targets }) => writableTargets(allowed, targets)) : []
  if (!usable.length) return []
  await transaction((trx) => admitRowFillEditorOnTransaction(trx, scope))
  return usable.slice(0, 50).map(({ id, name }) => ({ id, name }))
}

const FILL_STOP = {
  row_unavailable: 'row_unavailable',
  busy: 'busy',
  input_unresolved: 'nothing_found',
  not_one_row: 'nothing_found',
  row_cap_reached: 'nothing_found',
  action_disabled: 'unavailable',
  schedule_disabled: 'unavailable',
  rule_sheet_unregistered: 'unavailable',
  principal_unauthorized: 'unavailable',
  operation_not_found: 'unavailable',
  operation_not_approved: 'unavailable',
  operation_changed: 'unavailable',
  kind_not_admitted: 'unavailable',
  system_inactive: 'unavailable',
  mode_not_admitted: 'unavailable',
  page_not_admitted: 'unavailable',
  columns_not_admitted: 'unavailable',
  system_unavailable: 'unavailable',
  system_overrides_request: 'unavailable',
  read_authorization_required: 'unavailable',
  operation_not_shared: 'unavailable',
  write_gate_refused: 'unavailable',
  adapter_refused: 'unavailable',
  config_invalid: 'unavailable',
  port_inactive: 'unavailable',
  authority_unavailable: 'unavailable',
  timeout: 'unavailable',
  shutdown: 'unavailable',
  redirect_refused: 'unavailable',
  origin_refused: 'unavailable',
  request_not_allowed: 'unavailable',
  source_error: 'unavailable',
  source_incomplete: 'unavailable',
  output_not_scalar: 'unavailable',
  output_too_large: 'unavailable',
  transform_failed: 'unavailable',
  yida_plan_rejected: 'unavailable',
  draft_refused: 'unavailable',
} as const satisfies Record<Exclude<StepOutputReason, 'ok'> | 'not_one_row', 'row_unavailable' | 'busy' | 'nothing_found' | 'unavailable'>

/** Several records for one key come back as a source error; to the editor that is the same as none. */
function stopOf({ reason, steps }: StepsPreviewResult) {
  if (reason === 'ok') return null
  const several = steps.find(({ output }) => output.reason === reason)?.output.errorClass === 'READ_SOURCE_PROBE_SHAPE_MISMATCH'
  return several ? 'nothing_found' : FILL_STOP[reason]
}

export async function runRowFill(
  scope: StepsPreviewScope,
  input: RowFillInput,
  { req, writeBack, clientSignal }: RowFillOptions,
  preview: (options: Pick<StepsPreviewDeps, 'checkRowFill' | 'readRow'>) => Promise<StepsPreviewResult>,
) {
  if (!rowFillAvailable()) throw new StepsPreviewError('DISABLED')
  const { sheetId, ruleId } = scope
  let snapshot: Record<string, unknown> | undefined
  let fieldIds: string[] = []
  let pickedVersion: number | undefined
  let writable = true
  const result = await preview({
    checkRowFill(stored) {
      if (!rowFillAvailable()) throw new StepsPreviewError('DISABLED')
      const targets = offeredFill(stored, scope.tenantId)
      if (!targets || (snapshot && !isDeepStrictEqual(snapshot, stored))) throw new StepsPreviewError('NOT_FOUND')
      snapshot = stored
      fieldIds = targets
    },
    async readRow(recordId, columns) {
      if (pickedVersion !== undefined) return writeBack.readRow(recordId, columns)
      const state = await readRowState(writeBack.query, sheetId, recordId)
      if (!state) return null
      const picked = await writeBack.readRow(recordId, columns)
      if (!picked) return null
      pickedVersion = state.version
      const allowed = await writeContext(req, sheetId, writeBack)
      writable = !!allowed && writableTargets(allowed, fieldIds) && mayEditRow(allowed, state)
      return writable ? picked : null
    },
  })
  if (clientSignal.aborted) throw new StepsPreviewError('CANCELLED')
  if (!rowFillAvailable()) throw new StepsPreviewError('DISABLED')
  const stop = stopOf(result)
  if ('digest' in input) {
    if (!writable) throw new RowWriteBackError('FORBIDDEN')
    if (stop === 'nothing_found') throw new RowWriteBackError('NOT_ONE_ROW')
    return { written: await writeRowBack(req, scope, input, result, writeBack) }
  }
  if (!writable) return { fill: { ready: false, reason: 'not_writable' } }
  if (stop) return { fill: { ready: false, reason: stop } }
  const row = await readRowState(writeBack.query, sheetId, input.recordId)
  if (!row) return { fill: { ready: false, reason: 'row_unavailable' } }
  if (row.version !== pickedVersion) return { fill: { ready: false, reason: 'unavailable' } }
  const offer = await offerRowWriteBack(req, { sheetId, ruleId, recordId: input.recordId, row }, result, writeBack)
  if (offer.ready === false) {
    return { fill: offer.reason === 'not_one_row' ? { ready: false, reason: FILL_STOP.not_one_row } : offer }
  }
  const { recordVersion, digest, changes } = offer
  return { fill: {
    ready: true, recordVersion, digest, row: offer.row,
    changes: changes.map(({ fieldId, value, current }) => ({ fieldId, value, current })),
  } }
}

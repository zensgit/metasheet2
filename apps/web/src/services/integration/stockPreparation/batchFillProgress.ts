import { readAuthSessionSignature } from '../../../composables/authPrincipal'
import type { StockPrepFillProgress } from '../../../multitable/api/stock-prep-row-handoffs'
import { readStockPrepBrowserScope } from '../../../utils/stockPrepBrowserScope'
import type { IntegrationApiEnvelope, IntegrationScope } from '../workbench'
import { isStockPreparationDispatchLocatorHandle, type StockPreparationSnapshotDispatchHistory } from './bomSnapshotDiff'
import { StockPreparationConfirmApiError } from './confirmApi'
import { createMaterialRulesApi } from './materialChangeRules'
import { stockPrepHandoffStepPlain, type StockPrepPlainText } from './plainLanguage'
import { postPrivateDecision } from './privateRead'

export const STOCK_PREPARATION_BATCH_FILL_LIMIT = 200

export interface StockPreparationBatchFillSummary {
  recordCount: number
  visibleCount: number
  // A dispatched record omitted from this read has no known field status.
  visibleIds: string[]
  roles: Array<{ key: string; title: StockPrepPlainText; mine: boolean; filled: number; pendingIds: string[] }>
}

function key(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

// Only the checked dispatch history supplies IDs. Never drop an unsafe row, split
// the batch across several reads or infer a missing ID from a BOM line.
export function canReadStockPreparationBatchFillProgress(history: StockPreparationSnapshotDispatchHistory): boolean {
  const binding = history?.registeredTarget
  if (!binding || !key(binding.projectNo) || binding.projectNo === '.' || binding.projectNo === '..'
    || !isStockPreparationDispatchLocatorHandle(binding.sheetId) || !isStockPreparationDispatchLocatorHandle(binding.registrationId)
    || !key(history.snapshotBatchId) || !Number.isSafeInteger(history.snapshotVersion) || history.snapshotVersion < 1
    || !Array.isArray(history.rows) || history.rows.length !== history.dispatchedCount
    || !history.rows.length || history.rows.length > STOCK_PREPARATION_BATCH_FILL_LIMIT) return false
  const records = new Set<string>()
  const lines = new Set<string>()
  for (const row of history.rows) {
    if (!isStockPreparationDispatchLocatorHandle(row?.recordId) || records.has(row.recordId)
      || !key(row.snapshotLineId) || lines.has(row.snapshotLineId)) return false
    records.add(row.recordId)
    lines.add(row.snapshotLineId)
  }
  return true
}

function summarize(sheetId: string, recordIds: string[], reply: StockPrepFillProgress | undefined): StockPreparationBatchFillSummary | null {
  if (reply?.available !== true || reply.sheetId !== sheetId || !Array.isArray(reply.rows) || !reply.rows.length
    || !Array.isArray(reply.roles) || !reply.roles.length) return null
  const requested = new Set(recordIds)
  // The receipt identifies the created record. Its creation version cannot
  // describe edits since dispatch. Bind pending IDs to this single native read.
  const visible = new Set<string>()
  for (const row of reply.rows) {
    if (!requested.has(row?.id) || visible.has(row.id) || !Number.isSafeInteger(row.version) || row.version < 0) return null
    visible.add(row.id)
  }
  const roles: StockPreparationBatchFillSummary['roles'] = []
  const steps = new Set<string>()
  const fields = new Set<string>()
  for (const role of reply.roles) {
    const title = stockPrepHandoffStepPlain(role?.stepKey)
    if (!title || steps.has(role.stepKey) || typeof role.mine !== 'boolean'
      || !Array.isArray(role.fieldIds) || !role.fieldIds.length || !Array.isArray(role.pendingIds)) return null
    steps.add(role.stepKey)
    for (const id of role.fieldIds) {
      if (!key(id) || fields.has(id)) return null
      fields.add(id)
    }
    const pending = new Set<string>()
    for (const id of role.pendingIds) {
      if (!visible.has(id) || pending.has(id)) return null
      pending.add(id)
    }
    roles.push({ key: role.stepKey, title, mine: role.mine, filled: visible.size - pending.size, pendingIds: [...pending] })
  }
  return { recordCount: recordIds.length, visibleCount: visible.size, visibleIds: [...visible], roles }
}

export async function readStockPreparationBatchFillProgress(
  scope: IntegrationScope,
  history: StockPreparationSnapshotDispatchHistory,
  current: () => boolean,
): Promise<StockPreparationBatchFillSummary | null> {
  if (!current() || !canReadStockPreparationBatchFillProgress(history) || !history.registeredTarget) return null
  const binding = { ...history.registeredTarget }
  const { tenantId, workspaceId } = scope
  const { snapshotBatchId, snapshotVersion } = history
  const recordIds = history.rows.map(row => row.recordId)
  const session = readAuthSessionSignature()
  const browserScope = readStockPrepBrowserScope()
  const stillCurrent = () => current() && session !== 'invalid' && browserScope !== null
    && session === readAuthSessionSignature() && browserScope === readStockPrepBrowserScope()
    && tenantId === scope.tenantId && workspaceId === scope.workspaceId
    && history.snapshotBatchId === snapshotBatchId && history.snapshotVersion === snapshotVersion
    && history.registeredTarget?.projectNo === binding.projectNo && history.registeredTarget.sheetId === binding.sheetId
    && history.registeredTarget.registrationId === binding.registrationId && history.dispatchedCount === recordIds.length
    && history.rows.length === recordIds.length && recordIds.every((id, index) => history.rows[index]?.recordId === id)
  const rules = createMaterialRulesApi(scope, stillCurrent)
  // Reading progress requires the live registration, not a configured view.
  // Navigation independently verifies the pending view when opening a record.
  async function registered() {
    if (!stillCurrent()) return false
    const state = await rules.read(binding.projectNo)
    return stillCurrent() && state.status === 'active' && state.projectNo === binding.projectNo
      && state.sheetId === binding.sheetId && state.targetId === binding.registrationId
  }
  try {
    if (!await registered() || !stillCurrent()) return null
    // This native POST reads a single ACL-filtered snapshot. No business fields,
    // view filters or registration hints are part of the request.
    const path = '/api/multitable/sheets/' + encodeURIComponent(binding.sheetId) + '/stock-prep-fill-progress'
    const summary = await postPrivateDecision(path, { recordIds }, async response => {
      if (!response.ok) throw new StockPreparationConfirmApiError(response.status, 'BATCH_FILL_UNAVAILABLE', null)
      const envelope: IntegrationApiEnvelope<StockPrepFillProgress> = await response.json()
      return stillCurrent() && envelope?.ok === true ? summarize(binding.sheetId, recordIds, envelope.data) : null
    }, stillCurrent, 'Batch fill session changed')
    if (!summary || !stillCurrent()) return null
    // A sheet can be reused for a new registration while progress is loading.
    return await registered() && stillCurrent() ? summary : null
  } catch (error) {
    const status = (error as { status?: unknown } | null)?.status
    if (status === 401 || status === 403) throw new StockPreparationConfirmApiError(status, 'BATCH_FILL_UNAVAILABLE', null)
    return null
  }
}

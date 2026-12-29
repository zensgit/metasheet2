export type RowHandoffAction = 'save' | 'skip' | 'withdraw' | 'void' | 'correct'
export interface HandoffSummary {
  id: string
  projectNo: string
  stepKey: string
  status: 'open' | 'completed'
}
export interface HandoffField {
  id: string
  name: string
  type: 'string' | 'longText' | 'number' | 'boolean' | 'date' | 'select'
  options?: string[]
  value: string | number | boolean | null
}
export interface HandoffMaterialReview {
  version: number
  fields: Pick<HandoffField, 'id' | 'name' | 'value'>[]
}
export interface HandoffRow {
  recordId: string
  displayName: string | null
  missing: boolean
  status: 'active' | 'withdrawn' | 'voided'
  version: number
  recordVersion: number | null
  canHandle: boolean
  canWithdraw: boolean
  canCorrect: boolean
  canVoid: boolean
  editableFields: HandoffField[]
  correctableSteps: { stepKey: string; editableFields: HandoffField[] }[]
  steps: { stepKey: string; status: 'pending' | 'saved' | 'skipped'; result: string | null }[]
  audit: { action: string; at: string; actorId: string; stepKey: string | null; reason: string | null; result: string | null; changes: { fieldId: string; name: string; before: unknown; after: unknown }[] }[]
}
export interface HandoffBatch extends HandoffSummary {
  sheetId: string
  version: number
  rows: HandoffRow[]
  canComplete: boolean
  notification: { status: 'pending' | 'sent' | 'failed' | 'not_configured'; stepKey: string | null }
  flows?: { entry: HandoffFlow | null; completionCc: HandoffFlow | null }
  canRetryEntryFlow?: boolean
  canRetryCompletionCc?: boolean
}
export type HandoffFlowPhase = 'entry' | 'completion_cc'
export interface HandoffFlow {
  id: string
  phase: HandoffFlowPhase
  attemptNo: number
  templateId: string
  releaseOn: 'handler_completed' | 'human_approved' | null
  nodeKey: string | null
  status: 'creating' | 'pending' | 'released' | 'returned' | 'blocked' | 'completed'
  instanceId: string | null
  errorCode: string | null
}
export interface HandoffFlowContext {
  batchId: string
  sheetId: string
  viewId: string
  projectNo: string
  fields: { id: string; name: string; type: string }[]
  rows: { recordId: string; values: Record<string, unknown> }[]
}
export interface HandoffList {
  available: boolean
  canCreate: boolean
  batches: HandoffSummary[]
}
/** Read-only coverage of ordinary sheet cells. Never a handoff decision or a completion event. */
export type StockPrepFillProgress = { available: false } | {
  available: true
  sheetId: string
  executionCheckAvailable?: true
  rows: { id: string; version: number }[]
  roles: { stepKey: string; mine: boolean; fieldIds: string[]; pendingIds: string[] }[]
}
export interface HandoffUpdate {
  operationId: string
  expectedVersion: number
  action: RowHandoffAction
  result?: string
  reason?: string
  targetStepKey?: string
  /** Material snapshot reviewed for save, correction or skip. Older result-only clients omit it. */
  recordVersion?: number
  data?: Record<string, HandoffField['value']>
}
export function handoffPath(sheetId: string, batchId?: string): string {
  const base = '/api/multitable/sheets/' + encodeURIComponent(sheetId) + '/stock-prep-handoffs'
  return batchId ? base + '/' + encodeURIComponent(batchId) : base
}

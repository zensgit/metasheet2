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
  type: 'string' | 'longText' | 'number' | 'boolean' | 'date'
  value: string | number | boolean | null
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
  version: number
  rows: HandoffRow[]
  canComplete: boolean
  notification: { status: 'pending' | 'sent' | 'failed' | 'not_configured'; stepKey: string | null }
}
export interface HandoffList {
  available: boolean
  canCreate: boolean
  batches: HandoffSummary[]
}
export interface HandoffUpdate {
  operationId: string
  expectedVersion: number
  action: RowHandoffAction
  result?: string
  reason?: string
  targetStepKey?: string
  recordVersion?: number
  data?: Record<string, HandoffField['value']>
}
export function handoffPath(sheetId: string, batchId?: string): string {
  const base = '/api/multitable/sheets/' + encodeURIComponent(sheetId) + '/stock-prep-handoffs'
  return batchId ? base + '/' + encodeURIComponent(batchId) : base
}

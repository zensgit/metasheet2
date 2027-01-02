import type { BatchPostProgress } from '../../types/approval'
import type { MetaField, MetaRecord } from '../types'
/** property carries only a date-time column's own time zone, and only in an approval's batch context. */
export interface BatchPushField { id: string; name: string; type: string; property?: Record<string, unknown> }
export interface BatchPendingOverlap { count: number; latestSentAt: string }
export interface BatchRoutePreviewGroup {
  groupId: string; position: number; preview: import('../../approvals/api').ApprovalRoutePreview
  pendingOverlap?: BatchPendingOverlap
  labelFieldIds?: string[]
}
export interface BatchPushGroup {
  id: string; position: number; values: unknown[]
  /** Names the record versions and values shown. Send it back so the server can refuse a group that changed since. */
  revision?: string
  /** A missing record was deleted. Its data is empty and it also counts as changed. */
  records: Array<{ id: string; label: string; data: Record<string, unknown>; changed: boolean; missing?: boolean }>
  instanceId: string | null; status: string; errorCode: string | null; hasRequest: boolean
  ownerIds?: string[] | null
}
export interface BatchWorkflowConfig {
  templateId?: string | null; groupFieldIds?: string[]; ownerFieldId?: string | null; definitionId?: string; resultConfigVersion?: number
  templateLink?: import('./batch-workflow-links').TemplateLinkRef
  requiresTemplateLink?: boolean
}
export interface BatchPushPlan { id: string; sheetId: string; groupFieldIds: string[]; fields: BatchPushField[]; groups: BatchPushGroup[]; workflow?: BatchWorkflowConfig }
export interface BatchPushSummary { id: string; createdAt: string; groupCount: number; sentCount: number }
export interface BatchPushPage { items: BatchPushSummary[]; nextCursor: string | null }
export interface BatchResultField { id: string; type: string; required: boolean }
export interface BatchHandlerResults { definitionId: string; byNode: Record<string, BatchResultField[]> }
/**
 * Pending install proposal. Same shape as a template batchWorkflow descriptor,
 * but field ids are the destination sheet's ids. No people, labels, or source ids.
 */
export interface BatchConfigProposal {
  version: 1
  definitionId: string | null
  fields: BatchResultField[]
  workflow: { templateId?: string | null; groupFieldIds?: string[]; ownerFieldId?: string | null }
  handlerResults: BatchHandlerResults | null
}
export interface BatchResultConfig {
  version: number
  fields: BatchResultField[]
  workflow?: BatchWorkflowConfig
  handlerResults?: BatchHandlerResults | null
  /** Present only while a reviewed install proposal is still pending. Null/absent means none. */
  proposal?: BatchConfigProposal | null
}
export interface BatchResultHandling {
  /** An assigned post edits its own columns on the source rows. Other independent steps stay private. */
  postLabel?: string
  missingRecordIds?: string[]
  fields: MetaField[]; requiredFieldIds: string[]; round: { nodeKey: string; entryEpoch: number } | null
  editableRecordIds: string[]; savedRecordIds: string[]
  independent?: boolean
  skippedRecordIds?: string[]
  personalResults?: Record<string, Record<string, unknown>>
  personalOperationIds?: Record<string, string>
  blockedReason?: 'result_fields_unavailable' | 'source_write_denied' | null
}
export interface BatchIndependentResult {
  nodeKey: string; nodeName?: string; entryEpoch: number; actorId: string
  rows: Array<{ id: string; skip?: true; data: Record<string, unknown> }>
}
export interface BatchPushContext {
  postProgress?: BatchPostProgress[]
  deletedCount?: number
  labelFieldIds?: string[]
  groupId: string; sheetId: string; fields: BatchPushField[]; rows: MetaRecord[]; changedRecordIds: string[]
  businessTimezone?: string
  /** The view the source table opens in. Absent when the reader has no view of it to open. */
  viewId?: string
  /** Columns the stock-preparation fill view hides (system columns). Collapsed by default here too. */
  hiddenFieldIds?: string[]
  groupFieldIds?: string[]
  /** The approval is at an approval step, where nothing can be filled. */
  approvalStep?: true
  handling?: BatchResultHandling | null
  independentResults?: BatchIndependentResult[]
}
export interface BatchResultSave {
  operationId: string; nodeKey: string; entryEpoch: number
  rows: Array<{ id: string; version: number; data: Record<string, unknown>; skip?: true; previousOperationId?: string }>
}
export interface BatchResultOutcome { updated: string[]; failed: Array<{ recordId: string; reason: string; code: string }> }
export interface BatchPushForm { templateId: string; formData: Record<string, unknown> }
export interface BatchPushRequest extends BatchPushForm { definitionId: string }
export interface BatchWorkflowDryRunRequest extends BatchPushRequest { recordIds: string[]; configVersion: number; definitionId: string }
export interface BatchWorkflowDryRun {
  configVersion: number; definitionId: string; recordCount: number
  groupFields: BatchPushField[]; resultFields: Array<BatchPushField & { required: boolean }>
  handlerResultSteps?: Array<{ nodeKey: string; nodeName: string; independent?: boolean; fields: Array<BatchPushField & { required: boolean }> }>
  groups: Array<{ position: number; values: unknown[]; recordIds: string[]; ownerIds: string[] | null
    preview: import('../../approvals/api').ApprovalRoutePreview | null; error: { code: string; message: string } | null }>
}

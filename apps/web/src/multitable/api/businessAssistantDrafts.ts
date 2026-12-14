import { apiFetch } from '../../utils/api'
import { notifyMultitableBeforeSend } from './beforeSend'

export type AssistantFieldType = 'string' | 'longText' | 'number' | 'date' | 'boolean' | 'select'

export interface AssistantField {
  name: string
  type: AssistantFieldType
  options?: string[]
}

export interface AssistantTableInput {
  kind: 'emptyTable'
  baseId: string
  name: string
  fields: AssistantField[]
  kanbanField?: string
}

export interface AssistantTableDraft extends AssistantTableInput {
  draftId: string
  version: 1
  baseName: string
  views: Array<{ name: string; type: 'grid' | 'kanban'; groupField?: string }>
  recordCount: 0
  expiresAt: string
}

export interface AssistantTableResult {
  baseId: string
  sheetId: string
  viewId: string
  recordCount: 0
  replayed: boolean
}

async function postDraftAction<T>(path: string, input: object, isCurrent: () => boolean): Promise<T> {
  notifyMultitableBeforeSend()
  const response = await apiFetch(path, {
    method: 'POST',
    cache: 'no-store',
    body: JSON.stringify(input),
    suppressUnauthorizedRedirect: true,
    assertSession: () => {
      if (!isCurrent()) throw new Error('Assistant context changed')
    },
  })
  const payload = await response.json().catch(() => null) as { ok?: boolean; data?: T; error?: { code?: string } } | null
  if (!response.ok || payload?.ok !== true || !payload.data) {
    throw Object.assign(new Error('Assistant draft request failed'), {
      status: response.status,
      code: payload?.error?.code,
    })
  }
  return payload.data
}

const draftsPath = '/api/multitable/business-assistant/drafts'

export function previewAssistantTable(input: AssistantTableInput, isCurrent: () => boolean): Promise<AssistantTableDraft> {
  return postDraftAction(draftsPath, input, isCurrent)
}

export function commitAssistantTable(draft: AssistantTableDraft, isCurrent: () => boolean): Promise<AssistantTableResult> {
  return postDraftAction(`${draftsPath}/${encodeURIComponent(draft.draftId)}/commit`, { version: draft.version }, isCurrent)
}

export interface AssistantPurchaseFollowUpSource {
  sheetId: string
  viewId: string
  projectNo: string
  purchaseOption: string
  intent: 'unanswered_purchases' | 'unfinished_purchases' | 'unanswered_unfinished_purchases'
}

export type AssistantFollowUpSource = AssistantPurchaseFollowUpSource | {
  sheetId: string
  viewId: string
  projectNo: string
  intent: 'bom_occurrence'
  reviewKey: string
}

export interface AssistantFollowUpDraft {
  draftId: string
  version: 1
  baseId: string
  baseName: string
  name: string
  recordCount: number
  expiresAt: string
  audience: 'source_and_target' | 'actor_only'
  items: Array<{ label: string | null }>
}

export type AssistantFollowUpResult = Omit<AssistantTableResult, 'recordCount'>
const followUpPath = '/api/multitable/business-assistant/follow-up-drafts'

export function previewAssistantFollowUp(
  baseId: string, name: string, source: AssistantFollowUpSource, isCurrent: () => boolean,
): Promise<AssistantFollowUpDraft> {
  const { projectNo, sheetId, viewId, intent } = source
  const selection = source.intent === 'bom_occurrence' ? { reviewKey: source.reviewKey } : { purchaseOption: source.purchaseOption }
  return postDraftAction(followUpPath, { baseId, name, source: { projectNo, sheetId, viewId, intent, ...selection } }, isCurrent)
}

export function commitAssistantFollowUp(draft: AssistantFollowUpDraft, isCurrent: () => boolean): Promise<AssistantFollowUpResult> {
  return postDraftAction(`${followUpPath}/${encodeURIComponent(draft.draftId)}/commit`, { version: draft.version }, isCurrent)
}

export interface AssistantSharedViewDraft {
  draftId: string
  version: 1
  sheetId: string
  name: string
  audience: 'sheet_readers'
  expiresAt: string
  conditions: Array<{
    field: 'projectNo' | 'makeOrBuy' | 'active' | 'procurementReply' | 'procurementDone'
    operator: 'is' | 'isEmpty'
    value?: string | boolean
  }>
}
const sharedViewPath = '/api/multitable/business-assistant/shared-view-drafts'

export function previewAssistantSharedView(name: string, source: AssistantPurchaseFollowUpSource, isCurrent: () => boolean): Promise<AssistantSharedViewDraft> {
  const { projectNo, sheetId, viewId, intent, purchaseOption } = source
  if (intent === 'unanswered_unfinished_purchases') throw new Error('Combined purchase filters require a follow-up table')
  return postDraftAction(sharedViewPath, { name, source: { projectNo, sheetId, viewId, intent, purchaseOption } }, isCurrent)
}

export function commitAssistantSharedView(draft: AssistantSharedViewDraft, isCurrent: () => boolean): Promise<{ sheetId: string; viewId: string; replayed: boolean }> {
  return postDraftAction(`${sharedViewPath}/${encodeURIComponent(draft.draftId)}/commit`, { version: draft.version }, isCurrent)
}

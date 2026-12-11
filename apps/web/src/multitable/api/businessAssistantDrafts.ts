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

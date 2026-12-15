import { apiFetch } from '../../utils/api'
import { notifyMultitableBeforeSend } from './beforeSend'

export interface WorkflowPost {
  nodeKey: string
  userId: string
  label: string
  fields: Array<{ id: string; required: boolean; type?: string }>
}

export interface LinkedTemplate {
  templateId: string
  definitionId: string
  name: string
  unavailable?: boolean
}

export interface WorkflowLink extends LinkedTemplate { posts: WorkflowPost[] }
export interface WorkflowLinkSettings { version: number; links: WorkflowLink[] }
export interface PullBatch { fieldId: string; value: string; recordIds: string[] }
export interface WorkflowOptions { version: number; links: LinkedTemplate[]; pullBatches?: PullBatch[] }

export interface TemplateLinkRef {
  templateId: string
  definitionId: string
  version: number
  pullBatch?: Pick<PullBatch, 'fieldId' | 'value'>
}

async function request<T>(sheetId: string, action: 'links' | 'options', isCurrent: () => boolean, body?: unknown): Promise<T> {
  if (!isCurrent()) throw new Error('Sheet context changed')
  notifyMultitableBeforeSend()
  const response = await apiFetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/batch-workflow-${action}`, {
    cache: 'no-store',
    ...(body ? { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {}),
    assertSession: () => {
      if (!isCurrent()) throw new Error('Sheet context changed')
    },
  })
  const payload = await response.json().catch(() => null)
  if (!response.ok || payload?.ok === false || !Array.isArray(payload?.data?.links) || !Number.isSafeInteger(payload?.data?.version)) {
    throw Object.assign(new Error('Workflow setup unavailable'), { status: response.status, code: payload?.error?.code })
  }
  return payload.data
}

export function getWorkflowOptions(sheetId: string, isCurrent: () => boolean) {
  return request<WorkflowOptions>(sheetId, 'options', isCurrent)
}

export function getWorkflowLinks(sheetId: string, isCurrent: () => boolean) {
  return request<WorkflowLinkSettings>(sheetId, 'links', isCurrent)
}

export function saveWorkflowLinks(sheetId: string, settings: WorkflowLinkSettings, isCurrent: () => boolean) {
  const links = settings.links.map(({ templateId, definitionId, posts }) => ({
    templateId, definitionId,
    posts: posts.map(({ nodeKey, userId, label, fields }) => ({
      nodeKey, userId, label: label.trim(), fields: fields.map(({ id, required, type }) => ({ id, required, type })),
    })),
  }))
  return request<WorkflowLinkSettings>(sheetId, 'links', isCurrent, { version: settings.version, links })
}

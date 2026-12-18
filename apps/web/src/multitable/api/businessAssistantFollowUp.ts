import { apiFetch } from '../../utils/api'
import { notifyMultitableBeforeSend } from './beforeSend'

export const followUpStatuses = ['待处理', '跟进中', '已完成'] as const
export type FollowUpStatus = typeof followUpStatuses[number]
export type FollowUpField = 'status' | 'owner' | 'note' | 'dueDate'

export interface FollowUpFields {
  status?: FollowUpStatus
  owner?: string
  note?: string
  // An explicit null is an unset date. Omitted fields are outside the current projection.
  dueDate?: string | null
}

export interface FollowUpItem extends FollowUpFields {
  id: string
  version: number
  label: string | null
  editableFields: FollowUpField[]
}

export interface FollowUpSource {
  baseId: string
  sheetId: string
  viewId: string
  recordId: string
}

interface FollowUpList {
  viewId: string
  items: FollowUpItem[]
  canExport: boolean
}

interface FollowUpRequest {
  sheetId: string
  viewId: string
  isCurrent: () => boolean
}

async function request<T>(
  path: string,
  { sheetId, isCurrent }: FollowUpRequest,
  init?: RequestInit,
): Promise<T> {
  const base = `/api/multitable/sheets/${encodeURIComponent(sheetId)}/business-assistant/follow-up`
  notifyMultitableBeforeSend()
  const response = await apiFetch(`${base}${path}`, {
    ...init,
    cache: 'no-store',
    suppressUnauthorizedRedirect: true,
    assertSession: () => {
      if (!isCurrent()) throw new Error('Follow-up context changed')
    },
  })
  const payload = await response.json().catch(() => null) as { ok?: boolean; data?: T; error?: { code?: string } } | null
  if (!response.ok || payload?.ok !== true || !payload.data) {
    throw Object.assign(new Error('Follow-up request failed'), { status: response.status, code: payload?.error?.code })
  }
  return payload.data
}

export function loadFollowUpItems(scope: FollowUpRequest, purpose: 'display' | 'export' = 'display'): Promise<FollowUpList> {
  const params = new URLSearchParams({ viewId: scope.viewId })
  if (purpose === 'export') params.set('purpose', 'export')
  return request(`?${params}`, scope)
}

export function updateFollowUpItem(scope: FollowUpRequest, item: FollowUpItem, fields: FollowUpFields): Promise<{ id: string; version: number }> {
  return request(`/items/${encodeURIComponent(item.id)}`, scope, {
    method: 'PATCH',
    body: JSON.stringify({ viewId: scope.viewId, version: item.version, ...fields }),
  })
}

export function loadFollowUpSource(scope: FollowUpRequest, itemId: string): Promise<FollowUpSource> {
  const params = new URLSearchParams({ viewId: scope.viewId })
  return request(`/items/${encodeURIComponent(itemId)}/source?${params}`, scope)
}

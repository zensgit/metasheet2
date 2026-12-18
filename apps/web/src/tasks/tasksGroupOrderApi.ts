import { todoSessionGuard } from '../todo/session'
import { apiFetch } from '../utils/api'
import type { TaskGroup, TaskGroupScope, WriteFailure } from './tasksApi'

export interface TaskGroupOrderWrite {
  expectedOrder: string[]
  order: string[]
}

export type TaskGroupOrderResult = { kind: 'ok'; groups: TaskGroup[] } | WriteFailure

async function errorCode(response: Response): Promise<string | null> {
  try {
    const body = await response.json() as unknown
    if (body === null || typeof body !== 'object') return null
    const error = (body as Record<string, unknown>).error
    if (error === null || typeof error !== 'object') return null
    const code = (error as Record<string, unknown>).code
    return typeof code === 'string' ? code : null
  } catch {
    return null
  }
}

async function failure(response: Response): Promise<WriteFailure> {
  if (response.status === 403) return { kind: 'forbidden' }
  if (response.status === 404) return { kind: 'not_found' }
  if (response.status === 409) {
    const code = await errorCode(response)
    return code === null ? { kind: 'error', status: 409 } : { kind: 'conflict', code }
  }
  if (response.status === 422) {
    const code = await errorCode(response)
    if (code === 'ORG_MISSING') return { kind: 'org_missing' }
    return code === null ? { kind: 'error', status: 422 } : { kind: 'validation', code }
  }
  return { kind: 'error', status: response.status }
}

function isTotal(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function parseGroup(value: unknown, scope: TaskGroupScope): TaskGroup | null {
  if (value === null || typeof value !== 'object') return null
  const record = value as Record<string, unknown>
  if (record.scope !== scope || (record.id !== null && typeof record.id !== 'string')) return null
  if (typeof record.name !== 'string' || !isTotal(record.position) || typeof record.isDefault !== 'boolean') return null
  if (record.id === null && (scope !== 'user' || !record.isDefault)) return null
  return { id: record.id, scope, name: record.name, position: record.position, isDefault: record.isDefault }
}

function pathSafe(id: string): boolean {
  return id.length > 0 && id !== '.' && id !== '..'
}

async function reorder(
  path: string,
  scope: TaskGroupScope,
  input: TaskGroupOrderWrite,
): Promise<TaskGroupOrderResult> {
  let response: Response
  try {
    response = await apiFetch(path, { method: 'PUT', body: JSON.stringify(input), assertSession: todoSessionGuard() })
  } catch {
    return { kind: 'error', status: 0 }
  }
  if (response.status !== 200) return failure(response)
  let body: unknown
  try {
    body = await response.json()
  } catch {
    return { kind: 'error', status: response.status }
  }
  if (body === null || typeof body !== 'object') return { kind: 'error', status: response.status }
  const record = body as Record<string, unknown>
  if (!Array.isArray(record.items) || !isTotal(record.total) ||
    record.total !== record.items.length || record.total !== input.order.length) {
    return { kind: 'error', status: response.status }
  }
  const groups = record.items.map((item) => parseGroup(item, scope))
  if (groups.some((group) => group === null || group.id === null)) return { kind: 'error', status: response.status }
  const persisted = groups as TaskGroup[]
  const ids = persisted.map((group) => group.id as string)
  const exactOrder = ids.every((id, index) => id === input.order[index] && persisted[index]?.position === index)
  const oneDefault = persisted.length === 0 || persisted.filter((group) => group.isDefault).length === 1
  if (new Set(ids).size !== ids.length || !exactOrder || !oneDefault) return { kind: 'error', status: response.status }
  return { kind: 'ok', groups: persisted }
}

export function reorderTaskListGroups(id: string, input: TaskGroupOrderWrite): Promise<TaskGroupOrderResult> {
  if (!pathSafe(id)) return Promise.resolve({ kind: 'not_found' })
  return reorder(`/api/task-lists/${encodeURIComponent(id)}/groups/order`, 'list', input)
}

export function reorderUserGroups(input: TaskGroupOrderWrite): Promise<TaskGroupOrderResult> {
  return reorder('/api/task-groups/order', 'user', input)
}

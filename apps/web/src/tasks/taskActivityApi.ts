import { todoSessionGuard } from '../todo/session'
import { apiFetch } from '../utils/api'

export const TASK_ACTIVITY_EVENT_TYPES = [
  'created', 'title_changed', 'description_changed', 'due_changed', 'start_changed', 'remind_changed',
  'assignee_added', 'assignee_removed', 'follower_added', 'follower_removed', 'completion_mode_changed',
  'self_completed', 'self_reopened', 'completed', 'completed_by_any', 'reopened', 'deleted', 'left',
  'parent_set', 'parent_cleared', 'commented', 'attachment_added', 'attachment_removed', 'field_value_changed',
  'list_added', 'list_removed', 'group_changed', 'milestone_set', 'milestone_cleared', 'dependency_added',
  'dependency_removed', 'recurrence_set', 'recurrence_cleared', 'recurrence_spawned',
] as const

export type TaskActivityEventType = (typeof TASK_ACTIVITY_EVENT_TYPES)[number]

export interface TaskActivityEvent {
  eventType: TaskActivityEventType
  occurredAt: string
  actorName: string | null
}

export type ListTaskActivityResult =
  | { kind: 'ok'; items: TaskActivityEvent[]; nextCursor: string | null }
  | { kind: 'denied' }
  | { kind: 'error'; status?: number }

function parseEvent(value: unknown): TaskActivityEvent | null {
  if (!value || typeof value !== 'object') return null
  const row = value as Record<string, unknown>
  if (!(TASK_ACTIVITY_EVENT_TYPES as readonly unknown[]).includes(row.eventType)) return null
  if (typeof row.occurredAt !== 'string') return null
  if (row.actorName !== null && typeof row.actorName !== 'string') return null
  return {
    eventType: row.eventType as TaskActivityEventType,
    occurredAt: row.occurredAt,
    actorName: row.actorName,
  }
}

async function safeJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

export async function listTaskActivity(
  taskId: string,
  options: { limit: number; cursor?: string },
): Promise<ListTaskActivityResult> {
  if (taskId.length === 0 || taskId === '.' || taskId === '..') return { kind: 'denied' }
  let response: Response
  try {
    const cursor = options.cursor === undefined ? '' : `&cursor=${encodeURIComponent(options.cursor)}`
    response = await apiFetch(`/api/tasks/${encodeURIComponent(taskId)}/events?limit=${options.limit}${cursor}`, { assertSession: todoSessionGuard() })
  } catch {
    return { kind: 'error', status: 0 }
  }
  if (response.status === 401 || response.status === 403 || response.status === 404) return { kind: 'denied' }
  if (response.status !== 200) return { kind: 'error', status: response.status }
  const body = await safeJson(response)
  if (!body || typeof body !== 'object') return { kind: 'error', status: response.status }
  const record = body as Record<string, unknown>
  if (!Array.isArray(record.items)) return { kind: 'error', status: response.status }
  const items = record.items.map(parseEvent)
  if (items.some((item) => item === null)) return { kind: 'error', status: response.status }
  if (record.nextCursor !== null && (typeof record.nextCursor !== 'string' || record.nextCursor.length === 0)) {
    return { kind: 'error', status: response.status }
  }
  return { kind: 'ok', items: items as TaskActivityEvent[], nextCursor: record.nextCursor }
}

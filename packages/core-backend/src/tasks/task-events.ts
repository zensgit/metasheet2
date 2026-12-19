import { encodeTaskCursor } from './task-pagination'

export const TASK_ACTIVITY_EVENT_TYPES = [
  'created',
  'title_changed',
  'description_changed',
  'due_changed',
  'start_changed',
  'remind_changed',
  'assignee_added',
  'assignee_removed',
  'follower_added',
  'follower_removed',
  'completion_mode_changed',
  'self_completed',
  'self_reopened',
  'completed',
  'completed_by_any',
  'reopened',
  'deleted',
  'left',
  'parent_set',
  'parent_cleared',
  'commented',
  'attachment_added',
  'attachment_removed',
  'field_value_changed',
  'list_added',
  'list_removed',
  'group_changed',
  'milestone_set',
  'milestone_cleared',
  'dependency_added',
  'dependency_removed',
  'recurrence_set',
  'recurrence_cleared',
  'recurrence_spawned',
] as const

export type TaskActivityEventType = (typeof TASK_ACTIVITY_EVENT_TYPES)[number]

export interface TaskActivityEvent {
  eventType: TaskActivityEventType
  occurredAt: string
  actorName: string | null
}

export interface TaskActivityEventRow extends Record<string, unknown> {
  id: unknown
  event_type: unknown
  occurred_at_text: unknown
  actor_name: unknown
}

function isTaskActivityEventType(value: unknown): value is TaskActivityEventType {
  return (TASK_ACTIVITY_EVENT_TYPES as readonly unknown[]).includes(value)
}

export function toTaskActivityEvent(row: TaskActivityEventRow): TaskActivityEvent {
  if (!isTaskActivityEventType(row.event_type) || typeof row.occurred_at_text !== 'string') {
    throw new TypeError('Unsafe task activity row')
  }
  return {
    eventType: row.event_type,
    occurredAt: row.occurred_at_text,
    actorName: typeof row.actor_name === 'string' && row.actor_name.trim() !== '' ? row.actor_name.trim() : null,
  }
}

export function taskActivityPage(rows: TaskActivityEventRow[], limit: number): { items: TaskActivityEvent[]; nextCursor: string | null } {
  const page = rows.slice(0, limit)
  const last = page[page.length - 1]
  return {
    items: page.map(toTaskActivityEvent),
    nextCursor: rows.length > limit && last
      ? encodeTaskCursor({ updatedAt: String(last.occurred_at_text), id: String(last.id) })
      : null,
  }
}

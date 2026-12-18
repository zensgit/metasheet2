import { TASK_ACTIVITY_EVENT_TYPES, taskActivityPage, type TaskActivityEvent, type TaskActivityEventRow } from '../tasks/task-events'
import { assertRowAbility, fail, loadTask, parseTaskPage, withTaskReadSnapshot } from './task-records'

export interface TaskActivityPage {
  items: TaskActivityEvent[]
  nextCursor: string | null
}

export async function listTaskEvents(input: {
  orgId: string
  actorId: string
  taskId: string
  query: { limit?: unknown; cursor?: unknown; offset?: unknown }
}): Promise<TaskActivityPage> {
  return withTaskReadSnapshot('tasks.events', async (db) => {
    const task = await loadTask(db, input.taskId, input.orgId)
    await assertRowAbility(db, {
      taskId: input.taskId,
      actorId: input.actorId,
      createdBy: task.createdBy,
      ability: 'view',
    })
    if (input.query.offset !== undefined && input.query.cursor === undefined) fail(422, 'INVALID_OFFSET')
    const page = parseTaskPage({ limit: input.query.limit, cursor: input.query.cursor, offset: input.query.offset })
    const params: unknown[] = [input.taskId, input.orgId, [...TASK_ACTIVITY_EVENT_TYPES]]
    let after = ''
    if (page.cursor) {
      params.push(page.cursor.updatedAt, page.cursor.id)
      after = ` AND (task_events.occurred_at, task_events.id) < ($4::timestamptz, $5::text)`
    }
    params.push(page.limit + 1)
    const limitParam = params.length
    const result = await db.query(
      `SELECT task_events.id, task_events.event_type,
              to_char(task_events.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS occurred_at_text,
              (SELECT NULLIF(btrim(u.name), '')
                 FROM users u
                 JOIN user_orgs uo ON uo.user_id = u.id
                WHERE uo.user_id = task_events.actor_id AND uo.org_id = $2) AS actor_name
         FROM task_events
        WHERE task_events.task_id = $1 AND task_events.event_type = ANY($3::text[])${after}
        ORDER BY task_events.occurred_at DESC, task_events.id DESC
        LIMIT $${limitParam}`,
      params,
    )
    return taskActivityPage(result.rows as TaskActivityEventRow[], page.limit)
  })
}

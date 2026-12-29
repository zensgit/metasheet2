/**
 * `POST /api/tasks/:id/nudge`: the creator of an open task sends a work notification to the
 * assignees who have not finished. Nothing about the task changes, so no `task_events` row is
 * written; the outbox rows are the only record, and the hourly limit is read from them.
 */
import {
  planTaskEventDeliveries,
  resolveNotificationRecipients,
  TASK_NUDGE_EVENT,
} from '../tasks/task-notifications'
import { newTaskEventId } from './task-ids-runtime'
import { resolveTaskDeliveryChannelNames } from './task-notification-flags'
import { insertTaskNotificationDeliveries, resolveTaskDeliveryChannelsForOrg } from './task-notification-producer'
import { findActiveOrgMembers } from './task-org-members'
import { fail, loadAssignees, loadTask, withOrgStructure, type Db } from './task-records'

/** One nudge per task in this time, whoever it reached. */
const NUDGE_INTERVAL = '1 hour'

/** Whether a nudge could reach one of `userIds` now: the switches (no query while they are off), the
 *  org's integration, then someone still in the org. The hourly limit is left to the request. */
export async function canNudgeAny(db: Db, orgId: string, userIds: string[]): Promise<boolean> {
  const channels = await resolveTaskDeliveryChannelsForOrg(db, orgId, resolveTaskDeliveryChannelNames())
  return channels.length > 0 && (await findActiveOrgMembers(db, orgId, userIds)).size > 0
}

/**
 * Order after the lock: the live task (404) → its creator (404, as for a missing task) → open (409
 * TASK_NOT_OPEN) → someone else who has not finished and is still in the org (409 NUDGE_NOBODY) → a
 * channel (409 NUDGE_UNAVAILABLE) → the limit (409 NUDGE_TOO_SOON). Two requests at once are
 * serialized by the lock, so the second one sees the rows of the first.
 */
export async function nudgeTask(input: { orgId: string; actorId: string; taskId: string }): Promise<{ id: string; notified: number }> {
  const { orgId, actorId, taskId } = input
  return withOrgStructure(orgId, async (db) => {
    const task = await loadTask(db, taskId, orgId)
    if (task.createdBy !== actorId) fail(404, 'NOT_FOUND')
    if (task.status !== 'open') fail(409, 'TASK_NOT_OPEN')
    const unfinished = (await loadAssignees(db, taskId)).filter((row) => row.completedAt === null).map((row) => row.userId)
    const active = await findActiveOrgMembers(db, orgId, unfinished)
    const recipients = resolveNotificationRecipients({
      event: TASK_NUDGE_EVENT,
      creatorId: task.createdBy,
      assigneeIds: unfinished.filter((id) => active.has(id)),
      followerIds: [],
      listMemberIds: [],
      actorId,
    })
    if (recipients.length === 0) fail(409, 'NUDGE_NOBODY')
    const channels = await resolveTaskDeliveryChannelsForOrg(db, orgId, resolveTaskDeliveryChannelNames())
    if (channels.length === 0) fail(409, 'NUDGE_UNAVAILABLE')
    const recent = await db.query(
      `SELECT EXISTS (
         SELECT 1 FROM task_notification_deliveries
          WHERE org_id = $1 AND source_type = 'task_event' AND source_id = $2 AND payload->>'event' = $3
            AND created_at > clock_timestamp() - $4::interval
       ) AS recent`,
      [orgId, taskId, TASK_NUDGE_EVENT, NUDGE_INTERVAL],
    )
    if (recent.rows[0]?.recent === true) fail(409, 'NUDGE_TOO_SOON')
    await insertTaskNotificationDeliveries(db, planTaskEventDeliveries({
      orgId,
      taskId,
      // Only makes the rows of this nudge distinct from those of the next one.
      eventId: newTaskEventId(),
      event: TASK_NUDGE_EVENT,
      actorId,
      recipients,
      channels,
    }))
    return { id: taskId, notified: recipients.length }
  })
}

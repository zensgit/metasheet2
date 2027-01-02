import {
  insertRecordSubscriptionNotifications,
  type QueryFn,
} from '../multitable/record-subscription-service'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { isSheetInsideFence } from '../org/object-org'
import { approvalDetailPath } from './approval-remind-notification'

export function batchPostPath(sheetId: string, instanceId: string): string {
  return `/multitable/${encodeURIComponent(sheetId)}/batch?batchInstance=${encodeURIComponent(instanceId)}`
}

interface Recipient {
  sheet_id: string
  org_id?: string
  user_id: string
  title: string | null
  request_no: string | null
  label?: string
  node_key?: string
  entry_epoch?: number | string
}

function text(value?: string | null) {
  return Array.from(value?.replace(/\s+/g, ' ').trim() ?? '')
    .slice(0, 120)
    .join('')
}

/** Call in the same transaction as the live assignments or the final transition.
 * Resolve recipients from the frozen binding and active organisation membership.
 * The inbox contains a title, a reference and an internal route, never row/form values. */
export async function notifyBatchPostInbox(query: QueryFn, instanceId: string, status: string) {
  if (status !== 'pending' && status !== 'approved') return
  const done = status === 'approved'
  const recipient = done ? 'p.actor_id' : 's.assignee_id'
  const rows = (
    await query(
      `SELECT p.sheet_id, i.title, i.request_no, ${recipient} AS user_id${isMultiOrgStrict() ? ', i.org_id' : ''}
            ${done ? '' : ", post->>'label' AS label, s.node_key, s.entry_epoch"}
       FROM multitable_batch_push_groups g
       JOIN multitable_batch_pushes p ON p.id=g.push_id
       JOIN approval_instances i ON i.id=g.instance_id
       ${
         done
           ? ''
           : `CROSS JOIN LATERAL jsonb_array_elements(g.handler_results->'posts') post
       JOIN approval_assignments s ON s.instance_id=g.instance_id AND s.is_active
         AND s.assignment_type='user' AND s.node_key=post->>'nodeKey' AND s.assignee_id=post->>'userId'`
       }
       JOIN user_orgs member ON member.org_id=i.org_id AND member.user_id=${recipient} AND member.is_active
      WHERE g.instance_id=$1 AND i.status=$2 AND jsonb_array_length(g.handler_results->'posts')>0`,
      [instanceId, status],
    )
  ).rows as Recipient[]
  // One approval instance binds a single group, hence a single source sheet for all its seats.
  const source = rows[0]
  if (!source || !await isSheetInsideFence(query, source.sheet_id, { actingOrgId: source.org_id })) return
  const notices = rows.map(row => {
    const reference = [text(row.title) || '本批记录', text(row.request_no)].filter(Boolean).join(' · ')
    const message = done
      ? `【填写完成】${reference}\n${approvalDetailPath(instanceId)}`
      : `【${text(row.label)}待填写】${reference}\n${batchPostPath(row.sheet_id, instanceId)}`
    return {
      idempotencyKey: JSON.stringify(['batch-post', instanceId, status, row.node_key, row.entry_epoch]),
      userIds: [row.user_id],
      message,
    }
  })
  const event = { approvalInstanceId: instanceId, sheetId: '', recordId: '', eventType: 'notification.sent' as const }
  // Strict mode writes all seats in one statement.
  const batches = isMultiOrgStrict() ? [notices] : notices.map(notice => [notice])
  for (const [notice, ...others] of batches) {
    await insertRecordSubscriptionNotifications(query, { ...event, ...notice }, others)
  }
}

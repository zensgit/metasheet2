import { insertRecordSubscriptionNotifications } from '../multitable/record-subscription-service'
import type { ElearningDirectAssignmentQueryable } from './elearning-direct-assignment'

/**
 * Called inside the assignment transaction. The inbox is per user, not per
 * workspace. Keep the text generic and let /learn resolve the active session.
 * External delivery remains exclusively with the learning notification worker.
 */
export async function notifyElearningOnboarding(
  tx: ElearningDirectAssignmentQueryable,
  input: { orgId: string; actorId: string; userIds: string[]; assignmentId: string },
): Promise<void> {
  const { orgId, actorId, userIds, assignmentId } = input
  // The shared writer trims user IDs. Never redirect a noncanonical identity.
  const targets = new Set(userIds.filter(id => id && id === id.trim()))
  if (!targets.size) return
  const eligible = await tx.query(
    `/* elearning-onboarding:inbox-recipient */
     SELECT m.user_id
       FROM elearning_assignment_members m
       JOIN elearning_assignments a
         ON a.org_id = m.org_id AND a.id = m.assignment_id AND a.assigned_by = $3
       JOIN user_orgs membership
         ON membership.org_id = m.org_id AND membership.user_id = m.user_id AND membership.is_active
       JOIN users u ON u.id = membership.user_id AND u.is_active
       JOIN platform_app_instances app
         ON app.tenant_id = m.org_id AND app.workspace_id = m.org_id
        AND app.app_id = 'elearning' AND app.plugin_id = 'plugin-elearning'
        AND app.instance_key = 'primary' AND app.status = 'active'
        AND app.config_json->'notificationsEnabled' = 'true'::jsonb
      WHERE m.org_id = $1 AND m.assignment_id = $2 AND m.user_id = ANY($4::text[]) AND m.revoked_at IS NULL
      ORDER BY m.user_id
      FOR SHARE OF m, membership, u, app`,
    [orgId, assignmentId, actorId, [...targets]],
  )
  const recipients = new Set<string>()
  for (const { user_id: id } of eligible.rows) {
    if (typeof id === 'string' && targets.has(id)) recipients.add(id)
  }
  if (!recipients.size) return

  await insertRecordSubscriptionNotifications(tx.query.bind(tx), {
    idempotencyKey: JSON.stringify(['elearning-onboarding', orgId, assignmentId]),
    userIds: [...recipients],
    sheetId: '',
    // A sheetless assignment UUID anchors ownership for the organisation audit.
    recordId: assignmentId,
    eventType: 'notification.sent',
    message: '你有新的学习任务，请前往学习中心查看。\n/learn',
  })
}

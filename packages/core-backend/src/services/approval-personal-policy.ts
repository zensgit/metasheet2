import type { PoolClient } from 'pg'
import { isDirectoryIntegrationCapabilitiesEnabled } from '../integrations/directory-integration-capabilities-flag'
import { isExternalNotificationDeliveryEnabled, isUserNotificationPreferencesEnabled } from '../notifications/notification-flags'

export interface ApprovalNoticeRow {
  id: string
  org_id: string
  instance_id: string
  instance_version: number
  record_id: string
  recipient_user_id: string
  assignment_id: string | null
  kind: 'remind' | 'approved' | 'rejected' | 'revoked' | 'cancelled'
  channel: 'dingtalk' | 'wecom'
  attempts: number
}

export type PreparedApprovalNotice =
  | { ok: false; retryable: boolean }
  | { ok: true; revalidate: (client: PoolClient) => Promise<boolean>; send: () => Promise<'sent' | 'failed' | 'ineligible' | 'outcome_unknown'> }

// Choosing DingTalk makes failure of any of its prerequisites a stop, never permission to switch recipients or providers.
export function approvalNoticeChannel(env: NodeJS.ProcessEnv = process.env): ApprovalNoticeRow['channel'] | null {
  if (!isExternalNotificationDeliveryEnabled(env) || !isUserNotificationPreferencesEnabled(env)
    || !isDirectoryIntegrationCapabilitiesEnabled(env)) return null
  if (env.APPROVAL_PERSONAL_DINGTALK_ENABLED === 'true') return 'dingtalk'
  return env.APPROVAL_PERSONAL_WECOM_ENABLED === 'true' ? 'wecom' : null
}

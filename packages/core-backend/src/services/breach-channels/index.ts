/**
 * Wave 2 WP5 — SLA breach notification channel contract.
 *
 * Channels are pluggable adapters dispatched in parallel by
 * ApprovalBreachNotifier. A channel that throws or returns `ok: false`
 * does not block sibling channels.
 */

import { isMultiOrgStrict } from '../../org/multi-org-mode'
import { ApprovalBreachDestinationChannel } from './destination-channel'
import { createApprovalBreachDingTalkChannel } from './dingtalk-channel'
import { createApprovalBreachEmailChannel } from './email-channel'

export type BreachSeverity = 'warning' | 'critical'

export interface BreachMessage {
  instanceId: string
  title: string
  body: string
  link: string
  severity: BreachSeverity
  /** The organization of the approval, known in strict mode. */
  orgId?: string
}

export interface BreachChannelResult {
  ok: boolean
  error?: string
}

export interface BreachNotificationChannel {
  readonly name: string
  /** Strict mode: the group destination it sends to, whose organization it serves. Without one it is the deployment's own and serves `default`. */
  readonly destinationId?: string
  send(message: BreachMessage): Promise<BreachChannelResult>
}

export { ApprovalBreachDestinationChannel, organizationsOfDestinations } from './destination-channel'
export { ApprovalBreachDingTalkChannel, createApprovalBreachDingTalkChannel } from './dingtalk-channel'
export { ApprovalBreachEmailChannel, createApprovalBreachEmailChannel } from './email-channel'

export function createApprovalBreachChannelsFromEnv(env: NodeJS.ProcessEnv = process.env): BreachNotificationChannel[] {
  const channels: BreachNotificationChannel[] = []
  if (typeof env.APPROVAL_BREACH_DINGTALK_WEBHOOK === 'string' && env.APPROVAL_BREACH_DINGTALK_WEBHOOK.trim().length > 0) {
    channels.push(createApprovalBreachDingTalkChannel({
      webhookUrl: env.APPROVAL_BREACH_DINGTALK_WEBHOOK,
      secret: env.APPROVAL_BREACH_DINGTALK_SECRET,
    }))
  }
  if (
    typeof env.APPROVAL_BREACH_EMAIL_FROM === 'string' &&
    env.APPROVAL_BREACH_EMAIL_FROM.trim().length > 0 &&
    typeof env.APPROVAL_BREACH_EMAIL_TO === 'string' &&
    env.APPROVAL_BREACH_EMAIL_TO.trim().length > 0
  ) {
    channels.push(createApprovalBreachEmailChannel({
      from: env.APPROVAL_BREACH_EMAIL_FROM,
      to: env.APPROVAL_BREACH_EMAIL_TO,
    }))
  }
  if (isMultiOrgStrict()) {
    const destinationIds = new Set((env.APPROVAL_BREACH_DINGTALK_DESTINATIONS ?? '').split(/[\s,]+/).filter(Boolean))
    for (const id of destinationIds) channels.push(new ApprovalBreachDestinationChannel(id))
  }
  return channels
}

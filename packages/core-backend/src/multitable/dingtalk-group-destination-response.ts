import { maskDingTalkWebhookUrl } from '../integrations/dingtalk/runtime-policy'
import type { DingTalkGroupDelivery, DingTalkGroupDestination } from './dingtalk-group-destinations'

export type DingTalkGroupDestinationResponse = Omit<DingTalkGroupDestination, 'secret'> & {
  hasSecret: boolean
}

export function toDingTalkGroupDestinationResponse(
  destination: DingTalkGroupDestination,
): DingTalkGroupDestinationResponse {
  const { secret: _secret, ...rest } = destination
  return {
    ...rest,
    // DT-HARDEN-03 P3: an unreadable row's webhookUrl is the empty-string placeholder
    // set in rowToDestination, never the raw `enc:` ciphertext — maskDingTalkWebhookUrl
    // passes non-URL strings through verbatim, so masking alone would leak it.
    webhookUrl: maskDingTalkWebhookUrl(destination.webhookUrl),
    hasSecret: Boolean(destination.secret),
  }
}

/**
 * How a send went, not what was sent: the text can hold row data, and the other side's answer can repeat it. A rule
 * can put row data in the subject too, so only a person who may manage the group gets that.
 */
export function toDingTalkGroupDeliveryListItem(delivery: DingTalkGroupDelivery, managesGroup: boolean) {
  const { id, destinationId, sourceType, success, httpStatus, createdAt, deliveredAt, subject } = delivery
  return { id, destinationId, sourceType, success, httpStatus, createdAt, deliveredAt, ...(managesGroup ? { subject } : {}) }
}

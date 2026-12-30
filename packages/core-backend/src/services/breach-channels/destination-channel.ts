/**
 * SLA breach reminders of an organization, sent to a DingTalk group destination of that organization.
 *
 * Strict mode only. The operator names the destinations that take these reminders; whose they are is read from the
 * destination itself at every reminder, and only a destination the organization has set up for all of it, enabled,
 * takes one (`sendToDestination`).
 *
 * Configuration:
 *   APPROVAL_BREACH_DINGTALK_DESTINATIONS   ids of DingTalk group destinations, separated by commas
 */

import type { DingTalkGroupDestinationService } from '../../multitable/dingtalk-group-destination-service'
import { composeBody } from './dingtalk-channel'
import type {
  BreachChannelResult,
  BreachMessage,
  BreachNotificationChannel,
} from './index'

let service: DingTalkGroupDestinationService | undefined

// Imported on first use: loading the service opens the database handle.
async function destinations(): Promise<DingTalkGroupDestinationService> {
  if (!service) {
    const { db } = await import('../../db/db')
    const { DingTalkGroupDestinationService } = await import('../../multitable/dingtalk-group-destination-service')
    service = new DingTalkGroupDestinationService(db)
  }
  return service
}

/** Of these destinations, the ones that take a reminder now, each with the organization whose reminders it takes. */
export async function organizationsOfDestinations(destinationIds: readonly string[]): Promise<Map<string, string>> {
  return (await destinations()).organizationsServedBy(destinationIds)
}

export class ApprovalBreachDestinationChannel implements BreachNotificationChannel {
  readonly name: string

  constructor(readonly destinationId: string) {
    this.name = `dingtalk-group:${destinationId}`
  }

  async send(message: BreachMessage): Promise<BreachChannelResult> {
    return (await destinations()).sendToDestination(this.destinationId, {
      subject: message.title,
      content: composeBody(message),
      tenantId: message.orgId,
    })
  }
}

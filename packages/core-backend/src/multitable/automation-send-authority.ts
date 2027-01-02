/**
 * A rule sends for the organization of its sheet: while that is active, while the owner of the rule is a member of it, and to
 * people and groups of it only. All of this is read when a message is prepared. Then a token is fetched, a batch takes its
 * turn, an attempt is repeated. In strict organization mode it is read once more where the message leaves, in a transaction
 * that holds it until the answer is there: what was taken back before keeps the message from leaving, and what is taken back
 * later waits for it.
 */
import { DirectoryConnectionError, type DingTalkConnectionQuery } from '../directory/connection-disable'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { actingForSheet } from '../org/object-org'
import { holdActiveMembers, memberOrgOfSheet } from '../org/org-membership'
import { NOTIFICATION_PARTLY_SENT_REASON } from '../services/notification-delivery-outcome'
import type { Notification, NotificationResult, NotificationService } from '../types/plugin'
import type { AutomationDeps } from './automation-executor'
import { loadDingTalkDestinations, type DingTalkDestinationRow } from './automation-message-channels'
import {
  readDingTalkRecipientsInOrg,
  resolveDingTalkPersonRecipientRows,
  type DingTalkPersonReachableRecipient,
} from './dingtalk-person-recipient-status'

export interface RuleSender {
  sheetId: string
  ownerId: string | null | undefined
}

export const RULE_MAY_NOT_SEND_MESSAGE =
  'RULE_MAY_NOT_SEND: the organization of the sheet is not active, or the owner of the rule or a receiver is no member of it any more. This was not sent.'

/** Nothing has left: a caller may record it as not sent. */
export class RuleMayNotSendError extends DirectoryConnectionError {
  constructor() {
    super('RULE_MAY_NOT_SEND', 409)
    this.name = 'RuleMayNotSendError'
    this.message = RULE_MAY_NOT_SEND_MESSAGE
  }
}

/** Before a request to an address outside, which no transaction spans. Nothing else may be waited for between this and the request. */
export async function ruleMaySend(query: AutomationDeps['queryFn'], sender: RuleSender): Promise<boolean> {
  return !isMultiOrgStrict() || await memberOrgOfSheet(query, sender.sheetId, sender.ownerId) !== null
}

/**
 * An email to several is as many sends, each of which waits for its answer: in strict mode they go out one by one, and the
 * rule is asked for before each. The first one that is not accepted ends it. What was accepted by then stays on record with
 * `acceptedCount`, and `unknownCount` says whether the last one may have arrived as well.
 */
export async function sendEmails(
  query: AutomationDeps['queryFn'], sender: RuleSender, service: Pick<NotificationService, 'send'>, notification: Notification,
): Promise<NotificationResult> {
  if (!isMultiOrgStrict()) return service.send(notification)
  const recipientCount = notification.recipients.length
  let accepted: NotificationResult | undefined
  let acceptedCount = 0
  for (const recipient of notification.recipients) {
    let ended: NotificationResult
    let handedOver = false
    try {
      if (!await ruleMaySend(query, sender)) throw new RuleMayNotSendError()
      handedOver = true
      ended = await service.send({ ...notification, recipients: [recipient] })
      if (ended.status === 'sent') {
        accepted = ended
        acceptedCount += 1
        continue
      }
    } catch (error) {
      if (!accepted) throw error
      ended = { id: accepted.id, status: 'failed', failedReason: error instanceof Error ? error.message : String(error) }
    }
    const unknownCount = handedOver && ended.status !== 'simulated' && ended.status !== 'cancelled' ? 1 : 0
    const metadata = { ...ended.metadata, recipientCount, acceptedCount, unknownCount }
    return accepted ? { ...ended, status: 'failed', metadata: { ...metadata, reason: NOTIFICATION_PARTLY_SENT_REASON } } : { ...ended, metadata }
  }
  return accepted!
}

/** Writes to the inbox of `userIds` while the rule may send. Of the receivers the statement itself takes the members. */
export async function writeToInbox<T>(
  deps: Pick<AutomationDeps, 'queryFn' | 'transaction'>, sender: RuleSender, userIds: readonly string[],
  write: (query: AutomationDeps['queryFn']) => Promise<T>,
): Promise<T> {
  if (!isMultiOrgStrict()) return write(deps.queryFn)
  const run = async (query: AutomationDeps['queryFn']): Promise<T> => {
    const { actingOrgId = '' } = await actingForSheet(query, sender.sheetId)
    const held = await holdActiveMembers(query, actingOrgId, [sender.ownerId ?? '', ...userIds])
    if (!sender.ownerId || !held.has(sender.ownerId)) throw new RuleMayNotSendError()
    return write(query)
  }
  return deps.transaction ? deps.transaction(({ query }) => run(query)) : run(deps.queryFn)
}

/**
 * For the request options of a work notification or a card. It refuses the request unless the rule may still send and each
 * of `batch` is still a member whom this very account reaches; `left` is told who is not.
 */
export function guardPersonSend(
  sender: RuleSender, batch: readonly DingTalkPersonReachableRecipient[], left?: (userIds: ReadonlySet<string>) => void,
): { beforeWorkNotificationSend?: (query: DingTalkConnectionQuery) => Promise<void> } {
  if (!isMultiOrgStrict()) return {}
  return {
    async beforeWorkNotificationSend(query) {
      const { actingOrgId = '' } = await actingForSheet(query, sender.sheetId)
      const userIds = batch.map(({ localUserId }) => localUserId)
      const held = await holdActiveMembers(query, actingOrgId, [sender.ownerId ?? '', ...userIds], false)
      if (!sender.ownerId || !held.has(sender.ownerId)) throw new RuleMayNotSendError()
      const { reachable } = resolveDingTalkPersonRecipientRows((await readDingTalkRecipientsInOrg(query, userIds, actingOrgId)).rows)
      const gone = new Set(batch.filter(({ localUserId, dingtalkUserId, integrationId }) => {
        const now = reachable.get(localUserId)
        return !held.has(localUserId) || now?.dingtalkUserId !== dingtalkUserId || now.integrationId !== integrationId
      }).map(({ localUserId }) => localUserId))
      if (gone.size === 0) return
      left?.(gone)
      throw new RuleMayNotSendError()
    },
  }
}

/** Sends to a group as it is now: its destination is read again, and held like the rest. */
export async function sendToGroup<T>(
  deps: Pick<AutomationDeps, 'queryFn' | 'transaction'>, sender: RuleSender, group: DingTalkDestinationRow,
  send: (group: DingTalkDestinationRow) => Promise<T>,
): Promise<T> {
  if (!isMultiOrgStrict()) return send(group)
  let answer: { value: T } | undefined
  const run = async (query: AutomationDeps['queryFn']): Promise<void> => {
    // The destination first: who owns the rule is read after the wait for it, as no lock here keeps an account active.
    await query('SELECT 1 FROM dingtalk_group_destinations WHERE id = $1 FOR SHARE', [group.id])
    const { actingOrgId = '' } = await actingForSheet(query, sender.sheetId)
    if (!sender.ownerId || !(await holdActiveMembers(query, actingOrgId, [sender.ownerId], false)).has(sender.ownerId)) throw new RuleMayNotSendError()
    const now = (await loadDingTalkDestinations(query, [group.id], sender.sheetId, sender.ownerId)).get(group.id)
    if (now?.enabled !== true) throw new RuleMayNotSendError()
    answer = { value: await send(now) }
  }
  try {
    await (deps.transaction
      ? deps.transaction(async ({ query }) => {
        await query("SET LOCAL lock_timeout = '5s'")
        await run(query)
      })
      : run(deps.queryFn))
  } catch (error) {
    // The transaction holds and writes nothing, so how it ends says nothing about a message that was answered.
    if (!answer) throw error
  }
  return answer!.value
}

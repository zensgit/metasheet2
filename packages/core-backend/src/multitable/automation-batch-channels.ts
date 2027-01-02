import { isMultiOrgStrict } from '../org/multi-org-mode'
import { actingForSheet } from '../org/object-org'
import { memberOrgOfSheet } from '../org/org-membership'
import { classifyDingTalkPersonFailure, preflightDingTalkIntegrations } from '../services/automation-dingtalk'
import {
  AUTOMATION_NOTIFICATION_ROSTER_UNAVAILABLE_ERROR,
  buildAppLink,
  checkNotificationRecipients,
  DINGTALK_GROUP_TIMEOUT_MS,
  DINGTALK_MESSAGE_BODY_MAX_LENGTH,
  DINGTALK_MESSAGE_TITLE_MAX_LENGTH,
  loadDingTalkDestinations,
  loadDingTalkGroupRecipients,
  normalizeNotificationRecipients,
  persistAutomationNotification,
  resolveAutomationAppBaseUrl,
  resolveDingTalkCredentials,
  resolveDingTalkGroupSources,
  resolveDingTalkGroupWebhook,
  resolveDingTalkSources,
  sendDingTalkGroupMarkdown,
  sendDingTalkPersonBatch,
  truncateDingTalkMessageText,
  type DingTalkDestinationRow,
} from './automation-message-channels'
import { classifyFetchError, classifyOutboundResult } from './automation-outbound-intent'
import { guardPersonSend, type RuleSender } from './automation-send-authority'
import {
  DINGTALK_PERSON_RECIPIENT_STATUS_SQL,
  readDingTalkRecipientsInOrg,
  resolveDingTalkPersonRecipientRows,
  type DingTalkPersonReachableRecipient,
} from './dingtalk-person-recipient-status'
import type { QueryFn } from './permission-service'
import { evaluateWebhookOwnerSheetAccess } from './webhook-delivery-authority'

export interface BatchRecipient {
  /** For group deliveries this key identifies a destination, never a session user. */
  userId: string
  recordIds: string[]
  binding?: DingTalkPersonReachableRecipient
  group?: DingTalkDestinationRow
  failureReason?: 'dingtalk_refused'
  skipReason?: string
}

interface BatchAudience {
  sheetId: string
  ruleId: string
  createdBy: string
  type: string
  config: Record<string, unknown>
  rows: ReadonlyArray<{ id: string; data: Record<string, unknown> }>
}

/** How many of what the rule names are not among the recipients, and why. The batch counts them; no delivery names them. */
export interface Unreachable { reason: string; ids: string[] }

type BatchRecipients = { ok: true; recipients: BatchRecipient[]; unreachable?: Unreachable } | { ok: false; reason: string }
const notReached = (reason: string, ids: string[]): Unreachable | undefined => ids.length ? { reason, ids } : undefined

/** Personal links are narrowed before sending. A group has no single reader, so its
 * membership is narrowed on every open using that session's current authority. */
export async function resolveBatchRecipients(query: QueryFn, input: BatchAudience): Promise<BatchRecipients> {
  const { sheetId, createdBy, config, rows } = input
  const acting = await actingForSheet(query, sheetId)
  const creator = await evaluateWebhookOwnerSheetAccess(query, createdBy, sheetId, {
    ...acting,
    requireManageAutomation: true,
    refuseHiddenSheet: true,
  })
  // Permissions outlive a membership. The batch may also have waited while its organization was suspended.
  if (!creator.ok || (isMultiOrgStrict() && !await memberOrgOfSheet(query, sheetId, createdBy))) {
    return { ok: false, reason: 'creator_unauthorized' }
  }

  if (input.type === 'send_notification') {
    const users = normalizeNotificationRecipients(config.userIds)
    if (!users.length) return { ok: false, reason: 'no_recipients' }
    const gate = await checkNotificationRecipients(query, users, input)
    if (gate.ok === false) {
      const reason = gate.error === AUTOMATION_NOTIFICATION_ROSTER_UNAVAILABLE_ERROR
        ? 'roster_unavailable' : 'recipient_not_authorized'
      return { ok: false, reason }
    }
    return {
      ok: true,
      recipients: gate.recipients.map((userId) => ({ userId, recordIds: rows.map((row) => row.id) })),
      unreachable: notReached('recipient_not_authorized', users.filter(userId => !gate.recipients.includes(userId))),
    }
  }

  if (input.type === 'send_dingtalk_group_message') {
    const assignments = new Map<string, Set<string>>()
    for (const { id, data } of rows) {
      for (const destinationId of resolveDingTalkGroupSources(config, data).destinationIds) {
        const ids = assignments.get(destinationId) ?? new Set<string>()
        ids.add(id)
        assignments.set(destinationId, ids)
      }
    }
    if (!assignments.size) return { ok: false, reason: 'no_recipients' }
    const destinations = await loadDingTalkDestinations(query, [...assignments.keys()], sheetId, createdBy)
    const recipients: BatchRecipient[] = []
    const unreached: string[] = []
    for (const [userId, ids] of assignments) {
      const group = destinations.get(userId)
      // It may be a destination of another organization, which a delivery of this one must not hold on to.
      if (!group && isMultiOrgStrict()) {
        unreached.push(userId)
        continue
      }
      recipients.push(group?.enabled === true
        ? { userId, recordIds: [...ids], group }
        : { userId, recordIds: [], failureReason: 'dingtalk_refused' })
    }
    return { ok: true, recipients, unreachable: notReached('dingtalk_refused', unreached) }
  }

  if (input.type !== 'send_dingtalk_person_message') return { ok: false, reason: 'action_changed' }

  // Resolve the same person and group fields as the single-record action. Load memberships
  // once, but expand them per row so a group from one record never gains another's link.
  const sources = rows.map(({ id, data }) => ({ id, ...resolveDingTalkSources(config, data) }))
  const groups = [...new Set(sources.flatMap((row) => row.memberGroupIds))]
  const { missingGroupIds, usersByGroup } = await loadDingTalkGroupRecipients(query, groups, acting.actingOrgId, true)
  if (missingGroupIds.length) return { ok: false, reason: 'member_group_missing' }

  const assignments = new Map<string, Set<string>>()
  for (const row of sources) {
    const groupUsers = row.memberGroupIds.flatMap((id) => usersByGroup.get(id) ?? [])
    for (const userId of [...row.staticUserIds, ...groupUsers, ...row.recordUserIds]) {
      const ids = assignments.get(userId) ?? new Set<string>()
      ids.add(row.id)
      assignments.set(userId, ids)
    }
  }
  if (!assignments.size) return { ok: false, reason: 'no_recipients' }
  const result = isMultiOrgStrict()
    ? await readDingTalkRecipientsInOrg(query, [...assignments.keys()], acting.actingOrgId)
    : await query(DINGTALK_PERSON_RECIPIENT_STATUS_SQL, [[...assignments.keys()]])
  const { reachable, activeByUserId } = resolveDingTalkPersonRecipientRows(result.rows)
  const recipients: BatchRecipient[] = []
  const integrations = new Set<string>()
  const unreached: string[] = []
  for (const [userId, ids] of assignments) {
    // Strict mode answers active members only. Anybody else may belong to another organization.
    if (isMultiOrgStrict() && !activeByUserId.has(userId)) {
      unreached.push(userId)
      continue
    }
    const binding = reachable.get(userId)
    // The provider accepts a comma-delimited list. One personal link must have one destination.
    if (!binding?.integrationId || binding.dingtalkUserId.includes(',')) {
      recipients.push({ userId, recordIds: [...ids], skipReason: 'dingtalk_not_linked' })
      continue
    }
    integrations.add(binding.integrationId)
    recipients.push({ userId, recordIds: [...ids], binding })
  }

  // Match the ordinary scoped-credentials preflight across all integrations before any send.
  // No credential leaves this call. The client resolves the recipient's own integration again
  // after the worker commits the attempt and enforces the connection-disable lock at egress.
  if (!await preflightDingTalkIntegrations(query, integrations, acting.actingOrgId)) return { ok: false, reason: 'dingtalk_unavailable' }
  return { ok: true, recipients, unreachable: notReached('recipient_not_authorized', unreached) }
}

/** Insert in the delivery transaction. Invoke the returned callback only after commit. */
export async function insertBatchNotification(
  query: QueryFn,
  input: { batchId: string; userId: string; sheetId: string; createdBy: string; message: string },
) {
  // The shared INSERT hashes this key together with the local user id.
  const { emit } = await persistAutomationNotification(query, {
    userIds: [input.userId],
    sheetId: input.sheetId,
    actorId: input.createdBy,
    message: input.message,
  }, `automation-batch:${input.batchId}`)
  return emit
}

type SendOutcome = { status: 'sent' | 'failed' | 'unknown'; reason: string | null }

function batchMarkdown(text: string, path: string, group = false) {
  const baseUrl = resolveAutomationAppBaseUrl()
  if (!baseUrl) return null
  const url = buildAppLink(baseUrl, path).replaceAll('(', '%28').replaceAll(')', '%29')
  const link = `[查看待处理行](${url})`
  // Both clients prepend "### <title>\n\n". Preserve the complete link and suffix.
  const budget = DINGTALK_MESSAGE_BODY_MAX_LENGTH - '### \n\n'.length - link.length
  const suffix = group ? '：有一批记录待处理' : text.match(/：有 \d+ 行待处理$/)?.[0] ?? ''
  if (budget < suffix.length || !text.endsWith(suffix)) return null
  const title = truncateDingTalkMessageText(
    text.slice(0, text.length - suffix.length), Math.min(DINGTALK_MESSAGE_TITLE_MAX_LENGTH, budget) - suffix.length,
  ).replace(/\p{Cs}/gu, '') + suffix
  const content = !group && title !== text && title.length + 2 + text.length <= budget ? `${text}\n\n${link}` : link
  return { title, content }
}

/** The worker has committed this destination's attempt. Only a proven failure
 * before dispatch may be retried. Never store a robot response or webhook. */
export async function sendBatchDingTalkGroup(
  group: DingTalkDestinationRow,
  text: string,
  path: string,
  fetchFn?: typeof fetch,
): Promise<SendOutcome> {
  if (group.enabled !== true) return { status: 'failed', reason: 'dingtalk_refused' }
  let webhook: ReturnType<typeof resolveDingTalkGroupWebhook>
  try {
    webhook = resolveDingTalkGroupWebhook(group)
  } catch {
    return { status: 'failed', reason: 'dingtalk_refused' }
  }
  let sending = false
  try {
    const message = batchMarkdown(text, path, true)
    if (!message) return { status: 'failed', reason: 'dingtalk_unavailable' }
    const result = await sendDingTalkGroupMarkdown(
      webhook, message.title, message.content, AbortSignal.timeout(DINGTALK_GROUP_TIMEOUT_MS),
      () => { sending = true }, fetchFn,
    )
    if (result.errorMessage === null) return { status: 'sent', reason: null }
    if (result.refused) return { status: 'failed', reason: 'dingtalk_refused' }
  } catch (error) {
    if (!sending || classifyOutboundResult(classifyFetchError(error)) === 'failed') {
      return { status: 'failed', reason: 'dingtalk_unavailable' }
    }
  }
  return { status: 'unknown', reason: 'dingtalk_unknown' }
}

/** Called only after the worker has committed "attempted". Never retry a send here. */
export async function sendBatchDingTalk(
  binding: DingTalkPersonReachableRecipient,
  text: string,
  path: string,
  fetchFn?: typeof fetch,
  orgId?: string,
  sender?: RuleSender,
): Promise<SendOutcome> {
  let sending = false
  try {
    const message = batchMarkdown(text, path)
    if (!message) return { status: 'failed', reason: 'dingtalk_unavailable' }
    const { title, content } = message
    const credentials = await resolveDingTalkCredentials(binding.integrationId, fetchFn, undefined, orgId)
    sending = true
    const result = await sendDingTalkPersonBatch(credentials, [binding], title, content, fetchFn, sender && guardPersonSend(sender, [binding]))
    if (!result.taskId?.trim()) return { status: 'unknown', reason: 'dingtalk_unknown' }
    return { status: 'sent', reason: null }
  } catch (error) {
    const reason = classifyDingTalkPersonFailure(error, sending)
    return { status: reason === 'dingtalk_unknown' ? 'unknown' : 'failed', reason }
  }
}

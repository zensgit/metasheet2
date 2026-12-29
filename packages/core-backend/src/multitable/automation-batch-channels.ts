import { DirectoryConnectionError } from '../directory/connection-disable'
import {
  DingTalkBusinessError,
  DingTalkRequestError,
  isDingTalkOutcomeUnknown,
} from '../integrations/dingtalk/client'
import { isDingTalkIntegrationScopedCredentialsEnabled } from '../integrations/dingtalk/integration-scoped-credentials-flag'
import { readDingTalkIntegrationScopedMessageTuple } from '../integrations/dingtalk/work-notification-settings'
import {
  AUTOMATION_NOTIFICATION_ROSTER_UNAVAILABLE_ERROR,
  buildAppLink,
  checkNotificationRecipients,
  DINGTALK_MESSAGE_BODY_MAX_LENGTH,
  DINGTALK_MESSAGE_TITLE_MAX_LENGTH,
  loadDingTalkGroupRecipients,
  normalizeNotificationRecipients,
  persistAutomationNotification,
  resolveAutomationAppBaseUrl,
  resolveDingTalkCredentials,
  resolveDingTalkSources,
  sendDingTalkPersonBatch,
  truncateDingTalkMessageText,
} from './automation-message-channels'
import {
  DINGTALK_PERSON_RECIPIENT_STATUS_SQL,
  resolveDingTalkPersonRecipientRows,
  type DingTalkPersonReachableRecipient,
} from './dingtalk-person-recipient-status'
import type { QueryFn } from './permission-service'
import { evaluateWebhookOwnerSheetAccess } from './webhook-delivery-authority'

export interface BatchRecipient {
  userId: string
  recordIds: string[]
  binding?: DingTalkPersonReachableRecipient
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

type BatchRecipients = { ok: true; recipients: BatchRecipient[] } | { ok: false; reason: string }

/** The worker still intersects each recipient's assigned records with their current read rights. */
export async function resolveBatchRecipients(query: QueryFn, input: BatchAudience): Promise<BatchRecipients> {
  const { sheetId, createdBy, config, rows } = input
  const creator = await evaluateWebhookOwnerSheetAccess(query, createdBy, sheetId, {
    requireManageAutomation: true,
    refuseHiddenSheet: true,
  })
  if (!creator.ok) return { ok: false, reason: 'creator_unauthorized' }

  if (input.type === 'send_notification') {
    const users = normalizeNotificationRecipients(config.userIds)
    if (!users.length) return { ok: false, reason: 'no_recipients' }
    const gate = await checkNotificationRecipients(query, users, input)
    if (!gate.ok) {
      const reason = gate.error === AUTOMATION_NOTIFICATION_ROSTER_UNAVAILABLE_ERROR
        ? 'roster_unavailable' : 'recipient_not_authorized'
      return { ok: false, reason }
    }
    return { ok: true, recipients: users.map((userId) => ({ userId, recordIds: rows.map((row) => row.id) })) }
  }

  if (input.type !== 'send_dingtalk_person_message') return { ok: false, reason: 'action_changed' }

  // Resolve the same person and group fields as the single-record action. Load memberships
  // once, but expand them per row so a group from one record never gains another's link.
  const sources = rows.map(({ id, data }) => ({ id, ...resolveDingTalkSources(config, data) }))
  const groups = [...new Set(sources.flatMap((row) => row.memberGroupIds))]
  const { missingGroupIds, usersByGroup } = await loadDingTalkGroupRecipients(query, groups, true)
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
  const result = await query(DINGTALK_PERSON_RECIPIENT_STATUS_SQL, [[...assignments.keys()]])
  const { reachable } = resolveDingTalkPersonRecipientRows(result.rows)
  const recipients: BatchRecipient[] = []
  const integrations = new Set<string>()
  for (const [userId, ids] of assignments) {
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
  if (isDingTalkIntegrationScopedCredentialsEnabled()) {
    try {
      for (const integrationId of integrations) {
        await readDingTalkIntegrationScopedMessageTuple(integrationId, {
          query: async (sql, params) => {
            const { rows } = await query(sql, params)
            return { rows: rows as Record<string, unknown>[] }
          },
        })
      }
    } catch {
      return { ok: false, reason: 'dingtalk_unavailable' }
    }
  }
  return { ok: true, recipients }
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

/** Called only after the worker has committed "attempted". Never retry a send here. */
export async function sendBatchDingTalk(
  binding: DingTalkPersonReachableRecipient,
  text: string,
  path: string,
  fetchFn?: typeof fetch,
): Promise<SendOutcome> {
  let sending = false
  try {
    const baseUrl = resolveAutomationAppBaseUrl()
    if (!baseUrl) return { status: 'failed', reason: 'dingtalk_unavailable' }
    const url = buildAppLink(baseUrl, path).replaceAll('(', '%28').replaceAll(')', '%29')
    const link = `[查看待处理行](${url})`
    // The client prepends "### <title>\n\n". Reserve the link and count before clipping.
    const budget = DINGTALK_MESSAGE_BODY_MAX_LENGTH - '### \n\n'.length - link.length
    const suffix = text.match(/：有 \d+ 行待处理$/)?.[0] ?? ''
    if (budget < suffix.length) return { status: 'failed', reason: 'dingtalk_unavailable' }
    const title = truncateDingTalkMessageText(
      text.slice(0, text.length - suffix.length), Math.min(DINGTALK_MESSAGE_TITLE_MAX_LENGTH, budget) - suffix.length,
    ).replace(/\p{Cs}/gu, '') + suffix
    const content = title !== text && title.length + 2 + text.length <= budget ? `${text}\n\n${link}` : link
    const credentials = await resolveDingTalkCredentials(binding.integrationId, fetchFn)
    sending = true
    const result = await sendDingTalkPersonBatch(credentials, [binding], title, content, fetchFn)
    if (!result.taskId?.trim()) return { status: 'unknown', reason: 'dingtalk_unknown' }
    return { status: 'sent', reason: null }
  } catch (error) {
    if (!sending || (error instanceof DirectoryConnectionError && !isDingTalkOutcomeUnknown(error))) {
      return { status: 'failed', reason: 'dingtalk_unavailable' }
    }
    if (!isDingTalkOutcomeUnknown(error)
      && (error instanceof DingTalkBusinessError || error instanceof DingTalkRequestError)) {
      return { status: 'failed', reason: 'dingtalk_refused' }
    }
    return { status: 'unknown', reason: 'dingtalk_unknown' }
  }
}

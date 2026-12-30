/**
 * Provider transport for automation. Callers resolve recipients and commit their
 * own intent before dispatch. This adapter has no rule or delivery persistence.
 */
import { DirectoryConnectionError } from '../directory/connection-disable'
import {
  DingTalkBusinessError,
  DingTalkRequestError,
  fetchDingTalkAppAccessToken,
  isDingTalkOutcomeUnknown,
  sendDingTalkWorkNotification,
  type DingTalkMessageConfig,
} from '../integrations/dingtalk/client'
import { isDingTalkIntegrationScopedCredentialsEnabled } from '../integrations/dingtalk/integration-scoped-credentials-flag'
import {
  readDingTalkIntegrationScopedMessageTuple,
  readDingTalkMessageConfigFromRuntime,
} from '../integrations/dingtalk/work-notification-settings'
import type { QueryFn } from '../multitable/permission-service'
import { isMultiOrgStrict } from '../org/multi-org-mode'

export async function preflightDingTalkIntegrations(query: QueryFn, integrations: ReadonlySet<string>, orgId?: string): Promise<boolean> {
  if (!isMultiOrgStrict() && !isDingTalkIntegrationScopedCredentialsEnabled()) return true
  try {
    for (const integrationId of integrations) {
      await readDingTalkIntegrationScopedMessageTuple(integrationId, {
        query: async (sql, params) => {
          const { rows } = await query(sql, params)
          return { rows: rows as Record<string, unknown>[] }
        },
      }, orgId)
    }
    return true
  } catch {
    return false
  }
}

export function classifyDingTalkPersonFailure(error: unknown, sending: boolean) {
  if (!sending || (error instanceof DirectoryConnectionError && !isDingTalkOutcomeUnknown(error))) {
    return 'dingtalk_unavailable'
  }
  if (!isDingTalkOutcomeUnknown(error)
    && (error instanceof DingTalkBusinessError || error instanceof DingTalkRequestError)) {
    return 'dingtalk_refused'
  }
  return 'dingtalk_unknown'
}

export async function resolveDingTalkCredentials(
  integrationId: string,
  fetchFn?: typeof fetch,
  preResolved?: DingTalkMessageConfig,
  orgId?: string,
) {
  const messageConfig = preResolved ?? (isMultiOrgStrict()
    ? await readDingTalkMessageConfigFromRuntime(integrationId, { orgId })
    : await readDingTalkMessageConfigFromRuntime(integrationId))
  const accessToken = await fetchDingTalkAppAccessToken(messageConfig, { fetchFn })
  return { messageConfig, accessToken }
}

export function sendDingTalkPersonBatch(
  credentials: Awaited<ReturnType<typeof resolveDingTalkCredentials>>,
  batch: { dingtalkUserId: string }[],
  title: string,
  content: string,
  fetchFn?: typeof fetch,
) {
  return sendDingTalkWorkNotification(
    credentials.accessToken,
    { userIds: batch.map((recipient) => recipient.dingtalkUserId), title, content },
    credentials.messageConfig,
    { fetchFn },
  )
}

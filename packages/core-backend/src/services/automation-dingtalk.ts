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
import {
  buildDingTalkMarkdown,
  buildSignedDingTalkWebhookUrl,
  normalizeDingTalkRobotSecret,
  normalizeDingTalkRobotWebhookUrl,
  validateDingTalkRobotResponse,
} from '../integrations/dingtalk/robot'
import {
  decryptDingTalkDestinationSecret,
  decryptDingTalkDestinationWebhookUrl,
} from '../multitable/dingtalk-group-destinations'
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
  guard: Pick<NonNullable<Parameters<typeof sendDingTalkWorkNotification>[3]>, 'beforeWorkNotificationSend'> = {},
) {
  return sendDingTalkWorkNotification(
    credentials.accessToken,
    { userIds: batch.map((recipient) => recipient.dingtalkUserId), title, content },
    credentials.messageConfig,
    { fetchFn, ...guard },
  )
}

export interface DingTalkDestinationRow {
  id: string
  name: string
  webhook_url: string
  secret: string | null
  enabled: boolean
}

// DT-HARDEN-03: decrypt stored destinations before validation and signing.
export function resolveDingTalkGroupWebhook(destination: DingTalkDestinationRow) {
  return {
    webhookUrl: normalizeDingTalkRobotWebhookUrl(decryptDingTalkDestinationWebhookUrl(destination.webhook_url)),
    secret: normalizeDingTalkRobotSecret(decryptDingTalkDestinationSecret(destination.secret)),
  }
}

// Unlike send_webhook, each DingTalk robot request has a fixed timeout.
export const DINGTALK_GROUP_TIMEOUT_MS = 5_000

/** One signed request. Callers own the intent and receipt and never retry inside this send. */
export async function sendDingTalkGroupMarkdown(
  webhook: ReturnType<typeof resolveDingTalkGroupWebhook>,
  title: string,
  content: string,
  signal: AbortSignal,
  onAttempt: () => void,
  fetchFn?: typeof fetch,
) {
  const signedWebhookUrl = buildSignedDingTalkWebhookUrl(webhook.webhookUrl, webhook.secret)
  onAttempt()
  const response = await (fetchFn ?? globalThis.fetch)(signedWebhookUrl, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'User-Agent': 'MetaSheet-Automation-DingTalk/1.0',
    },
    body: JSON.stringify(buildDingTalkMarkdown(title, content)),
    signal,
  })
  const parsed: unknown = await response.json().catch(() => null)
  const status = response.status
  const responseBody = parsed ? JSON.stringify(parsed) : response.statusText || null
  if (!response.ok) {
    return {
      status, responseBody, errorMessage: `DingTalk request failed with HTTP ${status}`,
      refused: status >= 400 && status < 500 && status !== 408,
    }
  }
  try {
    validateDingTalkRobotResponse(parsed)
  } catch (err) {
    // A malformed 2xx response is ambiguous. Only a real robot error code is a refusal.
    const code = (parsed as { errcode?: unknown } | null)?.errcode
    return {
      status, responseBody, errorMessage: err instanceof Error ? err.message : String(err),
      refused: typeof code === 'number' && Number.isInteger(code) && code !== 0,
    }
  }
  return { status, responseBody, errorMessage: null, refused: false }
}

import { DirectoryConnectionError } from '../directory/connection-disable'
import {
  DingTalkBusinessError,
  DingTalkRequestError,
  fetchDingTalkAppAccessToken,
  isDingTalkOutcomeUnknown,
  sendDingTalkWorkNotification,
  type DingTalkMessageConfig,
  type DingTalkWorkNotificationInput,
  type DingTalkWorkNotificationResult,
} from '../integrations/dingtalk/client'
import { normalizeDingTalkWorkNotificationAgentId } from '../integrations/dingtalk/work-notification-settings'
import { dingTalkAccountSourceJoin } from '../integrations/dingtalk/runtime-policy'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { decryptStoredSecretValue } from '../security/encrypted-secrets'

// Only fixed copy can leave the learning center. Never interpolate learner,
// course, assessment or provider data into a work notification.
const NOTIFICATIONS = {
  assignment_reminder: { role: 'learner', content: '你有待完成的学习任务，请前往 MetaSheet 学习中心查看。' },
  training_available: { role: 'learner', content: '你有新的培训任务/报名课程，请前往 MetaSheet 学习中心查看。' },
  result_published: { role: 'learner', content: '考试成绩已公布，请登录学习中心查看成绩及通过情况。' },
  onboarding_due: { role: 'learner', content: '你还有未完成的新人培训任务，请前往 MetaSheet 学习中心查看。' },
  onboarding_overdue: { role: 'learner', content: '你的新人培训任务已逾期，请尽快前往 MetaSheet 学习中心完成。' },
  onboarding_retake: { role: 'learner', content: '你有可参加的新人培训补考，请前往 MetaSheet 学习中心查看。' },
  onboarding_complete: { role: 'owner', content: '已有学员完成新人培训，请在 MetaSheet 查看培训记录。' },
  onboarding_late: { role: 'owner', content: '有学员逾期未完成新人培训，请在 MetaSheet 查看培训记录。' },
  onboarding_exception: { role: 'owner', content: '有学员的新人培训考试需要跟进，请在 MetaSheet 查看培训记录。' },
  onboarding_rule_error: { role: 'owner', content: '新人培训规则执行异常，请在 MetaSheet 检查课程和规则设置。' },
  onboarding_delivery_error: { role: 'owner', content: '新人培训钉钉通知发送失败或结果待确认，请在 MetaSheet 检查通知配置和培训记录。' },
} as const

export type ElearningNotificationKind = keyof typeof NOTIFICATIONS

export function elearningNotificationRole(kind: unknown): 'learner' | 'owner' | undefined {
  return typeof kind === 'string' && Object.hasOwn(NOTIFICATIONS, kind)
    ? NOTIFICATIONS[kind as ElearningNotificationKind].role
    : undefined
}

export interface ElearningDingTalkNotificationInput {
  orgId: string
  recipientUserId: string
  kind: ElearningNotificationKind
}

export type ElearningDingTalkSendOutcome =
  | { outcome: 'sent' }
  | { outcome: 'outcome_unknown'; code: string }
  | { outcome: 'failed'; code: string }

export type ElearningDingTalkPreparationOutcome =
  | {
      outcome: 'prepared'
      send: (enabled?: () => boolean) => Promise<ElearningDingTalkSendOutcome>
    }
  | { outcome: 'retryable'; code: string }
  | { outcome: 'failed'; code: string }

export type ElearningDingTalkNotificationQuery = (
  sql: string,
  params?: unknown[],
) => Promise<{
  rows: Array<Record<string, unknown>>
  rowCount: number | null
}>

type FetchAccessToken = (
  config: DingTalkMessageConfig,
) => Promise<string>

type SendWorkNotification = (
  accessToken: string,
  input: DingTalkWorkNotificationInput,
  config: DingTalkMessageConfig,
) => Promise<DingTalkWorkNotificationResult>

export interface ElearningDingTalkNotificationDeps {
  fetchAccessToken?: FetchAccessToken
  sendWorkNotification?: SendWorkNotification
  enabled?: () => boolean
  recheckEligibility?: (lockedQuery?: ElearningDingTalkNotificationQuery) => Promise<boolean>
  recheckLease?: (lockedQuery?: ElearningDingTalkNotificationQuery) => Promise<boolean>
}

type PreparedDestination = {
  integrationId: string
  dingtalkUserId: string
  messageConfig: DingTalkMessageConfig
}

type DestinationLookup =
  | { outcome: 'ready'; destination: PreparedDestination }
  | { outcome: 'failed'; code: string }

const NOTIFICATION_TITLE = 'MetaSheet 学习提醒'
const THROTTLE_BACKOFF_MS = 1_000

function normalizeRequiredText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function parseConfig(value: unknown): Record<string, unknown> | null {
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null
    } catch {
      return null
    }
  }
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null
}

function readSecret(value: unknown): string {
  const normalized = normalizeRequiredText(value)
  return normalized ? decryptStoredSecretValue(normalized).trim() : ''
}

function readPinnedMessageConfig(
  integrationConfig: Record<string, unknown>,
): DingTalkMessageConfig | null {
  const appKey = normalizeRequiredText(integrationConfig.appKey)
  const appSecret = readSecret(integrationConfig.appSecret)
  const baseUrl = normalizeRequiredText(integrationConfig.baseUrl) || undefined
  let agentId = ''

  try {
    agentId = normalizeDingTalkWorkNotificationAgentId(
      readSecret(
        integrationConfig.workNotificationAgentId
          ?? integrationConfig.agentId,
      ),
    )
  } catch {
    return null
  }

  if (!appKey || !appSecret || !agentId) return null
  return { appKey, appSecret, agentId, baseUrl }
}

async function lookupDestination(
  query: ElearningDingTalkNotificationQuery,
  orgId: string,
  recipientUserId: string,
): Promise<DestinationLookup> {
  const result = await query(
    `/* elearning-notification-dingtalk:recipient-config */
     SELECT integration.id AS integration_id,
            account.external_user_id AS dingtalk_user_id,
            integration.config AS integration_config,
            false AS org_suspended
       FROM user_orgs membership
       JOIN orgs tenant ON tenant.org_id = membership.org_id AND tenant.status = 'active'
       JOIN users local_user
         ON local_user.id = membership.user_id
        AND local_user.is_active = TRUE
       JOIN directory_account_links link
         ON link.local_user_id = membership.user_id
        AND link.link_status = 'linked'
       JOIN directory_accounts account
         ON account.id = link.directory_account_id
        AND account.provider = 'dingtalk'
        AND account.is_active = TRUE
       JOIN directory_integrations integration
         ON integration.id = account.integration_id
        AND integration.org_id = membership.org_id
        AND integration.provider = 'dingtalk'
        AND integration.status = 'active'${dingTalkAccountSourceJoin('account', 'integration')}
      WHERE membership.org_id = $1
        AND membership.user_id = $2
        AND membership.is_active = TRUE
     -- Distinguish a pause in this snapshot without loading a suspended
     -- organization's destination or configuration.
     UNION ALL
     SELECT NULL, NULL, NULL, true FROM orgs WHERE org_id = $1 AND status = 'suspended'
      LIMIT 2`,
    [orgId, recipientUserId],
  )
  if (result.rows.length === 0) {
    return { outcome: 'failed', code: 'RECIPIENT_IDENTITY_UNAVAILABLE' }
  }
  if (result.rows.length !== 1) {
    return { outcome: 'failed', code: 'RECIPIENT_IDENTITY_AMBIGUOUS' }
  }

  const row = result.rows[0]
  if (row.org_suspended === true) {
    return { outcome: 'failed', code: 'ELEARNING_ORG_SUSPENDED' }
  }
  const integrationId = normalizeRequiredText(row.integration_id)
  const dingtalkUserId = normalizeRequiredText(row.dingtalk_user_id)
  // asyncsend_v2 accepts a comma-delimited list. A single binding must
  // never turn one learner or owner notification into a broadcast.
  if (/[,\r\n]/.test(dingtalkUserId)) return { outcome: 'failed', code: 'RECIPIENT_IDENTITY_UNAVAILABLE' }
  const integrationConfig = parseConfig(row.integration_config)
  if (integrationConfig?.connectionDisabled === true) {
    return { outcome: 'failed', code: 'DIRECTORY_CONNECTION_DISABLED' }
  }
  let messageConfig: DingTalkMessageConfig | null = null
  try {
    messageConfig = integrationConfig
      ? readPinnedMessageConfig(integrationConfig)
      : null
  } catch {
    messageConfig = null
  }
  if (!integrationId || !dingtalkUserId || !messageConfig) {
    return { outcome: 'failed', code: 'DINGTALK_CONFIG_UNAVAILABLE' }
  }
  if (isMultiOrgStrict()) {
    messageConfig.orgId = orgId
    messageConfig.integrationId = integrationId
  }
  return {
    outcome: 'ready',
    destination: { integrationId, dingtalkUserId, messageConfig },
  }
}

function isSameDestination(
  expected: PreparedDestination,
  actual: PreparedDestination,
): boolean {
  return expected.integrationId === actual.integrationId
    && expected.dingtalkUserId === actual.dingtalkUserId
    && expected.messageConfig.appKey === actual.messageConfig.appKey
    && expected.messageConfig.appSecret === actual.messageConfig.appSecret
    && expected.messageConfig.agentId === actual.messageConfig.agentId
    && expected.messageConfig.baseUrl === actual.messageConfig.baseUrl
}

type SendAttempt = ElearningDingTalkSendOutcome | { outcome: 'throttled' }

function classifySendFailure(error: unknown): SendAttempt {
  if (isDingTalkOutcomeUnknown(error)) {
    return {
      outcome: 'outcome_unknown',
      code: 'DINGTALK_SEND_OUTCOME_UNKNOWN',
    }
  }
  if (error instanceof DirectoryConnectionError) {
    // App lock timeout precedes HTTP. A failure to finalize an actual send
    // is classified above and must never enter this retry path.
    return error.code === 'DIRECTORY_CONNECTION_BUSY'
      ? { outcome: 'throttled' } : { outcome: 'failed', code: error.code }
  }
  if (error instanceof DingTalkBusinessError || (error instanceof DingTalkRequestError && error.statusCode === 429)) {
    // A bare proxy 429, contradictory response or task receipt is not proof
    // that DingTalk rejected the work before accepting it.
    const body = error.responseBody
    const codes = [body?.errcode, body?.code].filter(code => code != null)
    if (body?.task_id != null || body?.taskId != null || body?.result != null || body?.success === true) {
      return { outcome: 'outcome_unknown', code: 'DINGTALK_SEND_OUTCOME_UNKNOWN' }
    }
    if (codes.length && codes.every(code => code === 90018 || code === '90018' || code === 429 || code === '429')) {
      return { outcome: 'throttled' }
    }
    if (error instanceof DingTalkRequestError) {
      return { outcome: 'outcome_unknown', code: 'DINGTALK_SEND_OUTCOME_UNKNOWN' }
    }
  }
  if (error instanceof DingTalkBusinessError) {
    return {
      outcome: 'failed',
      code: 'DINGTALK_SEND_REJECTED',
    }
  }
  if (error instanceof DingTalkRequestError && error.statusCode < 500 && error.statusCode !== 408) {
    return {
      outcome: 'failed',
      code: 'DINGTALK_SEND_REJECTED',
    }
  }
  return {
    outcome: 'outcome_unknown',
    code: 'DINGTALK_SEND_OUTCOME_UNKNOWN',
  }
}

export async function prepareElearningDingTalkNotification(
  query: ElearningDingTalkNotificationQuery,
  input: ElearningDingTalkNotificationInput,
  deps: ElearningDingTalkNotificationDeps = {},
): Promise<ElearningDingTalkPreparationOutcome> {
  const orgId = normalizeRequiredText(input?.orgId)
  const recipientUserId = normalizeRequiredText(input?.recipientUserId)
  const kind = input?.kind
  if (!orgId || !recipientUserId || !elearningNotificationRole(kind)) {
    return { outcome: 'failed', code: 'INVALID_INPUT' }
  }
  const onboarding = kind.startsWith('onboarding_')
  const enabled = deps.enabled ?? (() => !onboarding)
  const recheckEligibility = deps.recheckEligibility
  const recheckLease = deps.recheckLease
  if (!enabled() || (onboarding && (!recheckEligibility || !recheckLease))) {
    return { outcome: 'retryable', code: 'NOTIFICATION_DISABLED' }
  }

  let initialLookup: DestinationLookup
  try {
    initialLookup = await lookupDestination(query, orgId, recipientUserId)
  } catch {
    return { outcome: 'retryable', code: 'DIRECTORY_UNAVAILABLE' }
  }
  if (initialLookup.outcome !== 'ready') {
    return initialLookup.code === 'DINGTALK_CONFIG_UNAVAILABLE'
      ? { outcome: 'retryable', code: initialLookup.code }
      : initialLookup
  }
  const destination = initialLookup.destination

  if (!enabled()) return { outcome: 'retryable', code: 'NOTIFICATION_DISABLED' }
  const fetchAccessToken: FetchAccessToken = deps.fetchAccessToken ?? (config => fetchDingTalkAppAccessToken(config, {
    connectionAppKey: config.appKey, connectionIntegrationId: destination.integrationId, connectionOrgId: config.orgId, logUpstreamMessage: false,
  }))
  let accessToken: string
  try {
    accessToken = await fetchAccessToken(destination.messageConfig)
  } catch {
    return { outcome: 'retryable', code: 'DINGTALK_TOKEN_UNAVAILABLE' }
  }
  if (!normalizeRequiredText(accessToken)) {
    return { outcome: 'retryable', code: 'DINGTALK_TOKEN_UNAVAILABLE' }
  }

  let postTokenLookup: DestinationLookup
  try {
    postTokenLookup = await lookupDestination(query, orgId, recipientUserId)
  } catch {
    return { outcome: 'retryable', code: 'DIRECTORY_UNAVAILABLE' }
  }
  if (postTokenLookup.outcome === 'failed' && postTokenLookup.code === 'ELEARNING_ORG_SUSPENDED') {
    return postTokenLookup
  }
  if (
    postTokenLookup.outcome !== 'ready'
    || !isSameDestination(destination, postTokenLookup.destination)
  ) {
    return { outcome: 'failed', code: 'RECIPIENT_IDENTITY_CHANGED' }
  }

  const guard = async (canSend: () => boolean, lockedQuery?: ElearningDingTalkNotificationQuery):
    Promise<ElearningDingTalkSendOutcome | null> => {
    if (!canSend()) return { outcome: 'failed', code: 'NOTIFICATION_DISABLED' }
    let immediateLookup: DestinationLookup
    try {
      immediateLookup = await lookupDestination(lockedQuery ?? query, orgId, recipientUserId)
    } catch {
      return { outcome: 'failed', code: 'DIRECTORY_REVALIDATION_UNAVAILABLE' }
    }
    if (
      immediateLookup.outcome !== 'ready'
      || !isSameDestination(destination, immediateLookup.destination)
    ) {
      return { outcome: 'failed', code: 'RECIPIENT_IDENTITY_CHANGED' }
    }
    try {
      if (recheckEligibility && !await recheckEligibility(lockedQuery)) {
        return { outcome: 'failed', code: 'NOTIFICATION_INELIGIBLE' }
      }
    } catch {
      return { outcome: 'failed', code: 'NOTIFICATION_ELIGIBILITY_UNAVAILABLE' }
    }
    // A slow eligibility read or a throttle backoff may outlive the lease.
    // Only its current owner can send, even if the learner is still eligible.
    if (recheckLease && !await recheckLease(lockedQuery)) {
      return { outcome: 'outcome_unknown', code: 'NOTIFICATION_EFFECT_UNKNOWN' }
    }
    if (!canSend()) return { outcome: 'failed', code: 'NOTIFICATION_DISABLED' }
    return null
  }
  const sendOnce = async (canSend: () => boolean): Promise<SendAttempt> => {
    const denied = await guard(canSend)
    if (denied) return denied
    let blocked: ElearningDingTalkSendOutcome | null = null
    const sendWorkNotification: SendWorkNotification = deps.sendWorkNotification
      ?? ((token, message, config) => sendDingTalkWorkNotification(token, message, config, {
        logUpstreamMessage: false,
        // The app lock may have delayed delivery. Reuse that transaction
        // instead of acquiring a second connection while holding the lock.
        beforeWorkNotificationSend: async lockedQuery => {
          if (!canSend()) throw new Error('NOTIFICATION_LEASE_EXPIRED')
          blocked = await guard(canSend, lockedQuery)
          if (blocked) throw new Error('NOTIFICATION_BLOCKED')
        },
        fetchFn: async (url, init) => {
          if (!canSend()) throw new Error('NOTIFICATION_DISABLED')
          return fetch(url, init)
        },
      }))
    try {
      const result = await sendWorkNotification(
        accessToken,
        {
          userIds: [destination.dingtalkUserId],
          title: NOTIFICATION_TITLE,
          content: NOTIFICATIONS[kind].content,
        },
        { ...destination.messageConfig, integrationId: destination.integrationId },
      )
      if (!normalizeRequiredText(result?.taskId)) {
        return { outcome: 'outcome_unknown', code: 'DINGTALK_SEND_RESPONSE_INVALID' }
      }
      return { outcome: 'sent' }
    } catch (error) {
      return blocked ?? classifySendFailure(error)
    }
  }

  return {
    outcome: 'prepared',
    send: async (gate) => {
      const canSend = gate && gate !== enabled ? () => enabled() && gate() : enabled
      let attempt = await sendOnce(canSend)
      // Keep the same committed effect claim. Only an explicit pre-send
      // rate refusal gets one more attempt, with all live guards repeated.
      if (attempt.outcome === 'throttled' && recheckEligibility && recheckLease) {
        await new Promise(resolve => setTimeout(resolve, THROTTLE_BACKOFF_MS))
        attempt = await sendOnce(canSend)
      }
      return attempt.outcome === 'throttled'
        ? { outcome: 'failed', code: 'DINGTALK_SEND_REJECTED' }
        : attempt
    },
  }
}

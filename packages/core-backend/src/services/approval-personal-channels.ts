import type { QueryResult } from 'pg'
import { query, transaction } from '../db/pg'
import { DirectoryConnectionError } from '../directory/connection-disable'
import { readDirectoryIdentityStatus } from '../directory/integration-identity'
import { fetchDingTalkAppAccessTokenFresh, sendDingTalkWorkNotification } from '../integrations/dingtalk/client'
import { notificationTupleFingerprint } from '../integrations/dingtalk/notification-fingerprint'
import { readDingTalkIntegrationScopedMessageTuple } from '../integrations/dingtalk/work-notification-settings'
import { resolveEffectiveNotificationCapabilityForBackground } from '../integrations/integration-capability-resolve-background'
import {
  verifyWeComMessageAgent,
  isValidWeComAgentId, isValidWeComCorpId, isValidWeComUserId, resolveWeComMessageConfigReadiness,
  sendWeComTextCardMessage, WeComBusinessError, WeComRequestError,
} from '../integrations/wecom/client'
import { DingTalkWorkNotificationAdapter, sameTarget } from '../notifications/adapters/dingtalk-work-notification-adapter'
import { createRecipientResolver, type Db } from '../notifications/recipient-resolver'
import { checkNotificationVerification } from '../notifications/verification-evidence'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { filterActiveMembers, isActiveMember } from '../org/org-membership'
import { TASK_DELIVERY_PREPARE_BUDGET_MS } from '../tasks/task-delivery-protocol'
import { approvalNoticeChannel, type ApprovalNoticeRow, type PreparedApprovalNotice } from './approval-personal-policy'
import { approvalDetailPath } from './approval-remind-notification'
import { classifyTaskDingTalkSendError, normalizeTaskDingTalkBaseUrl } from './task-notification-dingtalk'

const refused = { ok: false, retryable: false } as const
const text = {
  remind: '你有一项审批待处理。',
  approved: '你发起的审批已通过。',
  rejected: '你发起的审批已驳回。',
  revoked: '你发起的审批已撤回。',
  cancelled: '你发起的审批已取消。',
}

function noticeMessage(row: ApprovalNoticeRow) {
  const base = process.env.PUBLIC_APP_URL?.trim() || process.env.APP_BASE_URL?.trim()
  if (!base || !/^https:\/\/[^/?#\\@\s]+(?:\/[\w.~-]+)*\/?$/i.test(base)
    || /\/\.{1,2}(?:\/|$)/.test(base) || !URL.canParse(base) || !row.instance_id
    || /^(?:\.{1,2}|metrics|attendance|batch-transfer)$/i.test(row.instance_id) || !Object.hasOwn(text, row.kind)) return null
  const url = new URL(base)
  url.pathname = url.pathname.replace(/\/$/, '') + approvalDetailPath(row.instance_id)
  const href = url.href.replaceAll('(', '%28').replaceAll(')', '%29')
  if (Buffer.byteLength(href) > 2048) return null
  return { title: row.kind === 'remind' ? '审批催办' : '审批结果', description: text[row.kind], href }
}

type Message = NonNullable<ReturnType<typeof noticeMessage>>
type Prepared = Extract<PreparedApprovalNotice, { ok: true }>
type Send = Prepared['send']

function prepareOnce(row: ApprovalNoticeRow, revalidate: Prepared['revalidate'], send: Send): PreparedApprovalNotice {
  let result: ReturnType<Send> | undefined
  return {
    ok: true,
    revalidate,
    send: () => result ??= approvalNoticeChannel() === row.channel
      ? send().catch(() => 'outcome_unknown' as const)
      : Promise.resolve('failed' as const),
  }
}

// Match only within the event organization. Other tenants can veto an ambiguous binding,
// never supply a recipient, address or credential.
async function binding(db: Db, row: ApprovalNoticeRow) {
  const { rows } = await db.query(
    `SELECT l.id::text AS link_id, a.id::text AS account_id, a.external_user_id, a.corp_id AS account_corp,
            EXISTS (
              SELECT 1 FROM directory_accounts other
              JOIN directory_account_links link ON link.directory_account_id = other.id
              JOIN directory_integrations conn ON conn.id = other.integration_id AND conn.status = 'active'
              WHERE other.is_active AND link.link_status = 'linked' AND link.local_user_id <> l.local_user_id
                AND lower(other.provider) = i.provider AND lower(other.corp_id) = lower(i.corp_id)
                AND lower(conn.provider) = i.provider AND lower(conn.corp_id) = lower(i.corp_id)
                AND CASE WHEN i.provider = 'wecom'
                  THEN lower(other.external_user_id COLLATE "C") = lower(a.external_user_id COLLATE "C")
                  ELSE other.external_user_id = a.external_user_id END
            ) AS address_conflict,
            i.provider = 'dingtalk' AND EXISTS (
              SELECT 1 FROM directory_integrations peer
              WHERE lower(peer.provider) = i.provider AND peer.id <> i.id AND peer.status = 'active'
                AND btrim(peer.config->>'appKey') = btrim(i.config->>'appKey')
                AND (peer.org_id IS DISTINCT FROM i.org_id OR lower(peer.corp_id) IS DISTINCT FROM lower(i.corp_id))
            ) AS app_conflict,
            i.id::text AS connection_id, i.corp_id,
            CASE WHEN i.config ? 'wecomAgentId' THEN COALESCE(i.config->>'wecomAgentId', '') END AS agent_id,
            jsonb_build_object('appKey', i.config->'appKey', 'corpName', i.config->'corpName',
              'appName', i.config->'appName', 'identityVerification', i.config->'identityVerification') AS identity
       FROM directory_account_links l
       JOIN directory_accounts a ON a.id = l.directory_account_id AND a.is_active AND a.provider = $3
       JOIN directory_integrations i ON i.id = a.integration_id AND i.provider = $3 AND i.status = 'active'
      WHERE l.local_user_id = $1 AND l.link_status = 'linked' AND i.org_id = $2
        AND i.config->'connectionDisabled' IS DISTINCT FROM 'true'::jsonb
        AND i.config->'enterpriseConnectionDisabled' IS DISTINCT FROM 'true'::jsonb
      LIMIT 2 FOR SHARE OF i, a, l`,
    [row.recipient_user_id, row.org_id, row.channel],
  )
  const item = rows[0]
  if (rows.length !== 1 || item.address_conflict !== false || item.app_conflict !== false
    || typeof item.corp_id !== 'string' || !item.corp_id || item.account_corp !== item.corp_id
    || typeof item.connection_id !== 'string' || typeof item.external_user_id !== 'string'
    || /^(?:@all|\*)$|[,;|\s]/i.test(item.external_user_id)) return null
  return {
    connectionId: item.connection_id, accountId: item.account_id, linkId: item.link_id,
    corpId: item.corp_id, address: item.external_user_id, agentId: item.agent_id, identity: item.identity,
  }
}

const resolver = createRecipientResolver({
  isActiveOrgMembers: async (db, orgId, ids) => new Set(await filterActiveMembers(db.query.bind(db), orgId, ids)),
})

async function dingTalkDestination(row: ApprovalNoticeRow) {
  return transaction(async db => {
    await db.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    await db.query("SET LOCAL lock_timeout = '2s'")
    await db.query("SET LOCAL statement_timeout = '5s'")
    return readDingTalkDestination(db, row)
  })
}

async function readDingTalkDestination(
  db: { query(sql: string, params?: unknown[]): Promise<QueryResult> },
  row: ApprovalNoticeRow,
) {
  const account = await binding(db, row)
  if (!account || readDirectoryIdentityStatus({ corpId: account.corpId, config: account.identity }) !== 'verified') return null
  const { connectionId } = account
  const capability = await resolveEffectiveNotificationCapabilityForBackground(db, {
    integrationId: connectionId, eventOrgId: row.org_id,
  })
  if (capability.effective === false) {
    if (capability.reason === 'read_failed') throw new Error('notification_capability_read_failed')
    return null
  }
  if (capability.orgId !== row.org_id || capability.provider !== 'dingtalk' || capability.integrationId !== connectionId) return null
  const resolved = await resolver.deriveDefaultTarget(db, {
    orgId: row.org_id, userId: row.recipient_user_id, connectionId,
  })
  if (!resolved.ok) return null
  const { target } = resolved
  if (target.boundTenant !== account.corpId || target.proofId !== account.linkId || target.address.reveal() !== account.address) return null
  const tuple = isMultiOrgStrict()
    ? await readDingTalkIntegrationScopedMessageTuple(connectionId, db, row.org_id)
    : await readDingTalkIntegrationScopedMessageTuple(connectionId, db)
  if (tuple.source !== 'integration' || tuple.config.integrationId !== connectionId || tuple.sourceScope?.orgId !== row.org_id
    || tuple.sourceScope.corpId !== target.boundTenant || tuple.config.appKey !== target.boundAppScope
    || !/^[1-9]\d*$/.test(tuple.config.agentId) || !Number.isSafeInteger(Number(tuple.config.agentId))) return null
  const fingerprint = notificationTupleFingerprint(tuple.config)
  if (!fingerprint.ok) return null
  await db.query('SELECT 1 FROM notification_connection_verifications WHERE connection_id = $1 FOR SHARE', [connectionId])
  const verified = await checkNotificationVerification(db, {
    connectionId, provider: 'dingtalk', tupleFingerprint: fingerprint.value,
    scope: { tenant: target.boundTenant, appScope: target.boundAppScope },
  })
  if (!verified.ok || verified.verification.level !== 'send') return null
  return { target, tuple, fingerprint: fingerprint.value, witness: capability.witness }
}

const noRedirect: typeof fetch = (input, init) => fetch(input, { ...init, redirect: 'error' })

async function prepareDingTalk(row: ApprovalNoticeRow, message: Message): Promise<PreparedApprovalNotice> {
  const first = await dingTalkDestination(row)
  if (!first) return refused
  // Supply each checked tuple to the adapter, so a third, unverified credential read cannot replace it.
  let tuple = first.tuple
  let stoppedBeforeSend = false
  const adapter = new DingTalkWorkNotificationAdapter({
    normalizeBaseUrl: normalizeTaskDingTalkBaseUrl,
    classifySendError: (error, values) => {
      stoppedBeforeSend = error instanceof DirectoryConnectionError
      return classifyTaskDingTalkSendError(error, values)
    },
    readTuple: async () => tuple,
    fetchAccessToken: (config, options) => fetchDingTalkAppAccessTokenFresh(config, { ...options, fetchFn: noRedirect }),
    sendWorkNotification: (token, input, config, options) =>
      sendDingTalkWorkNotification(token, input, config, { ...options, fetchFn: noRedirect }),
  })
  const prepared = await adapter.prepare({
    orgId: row.org_id, connectionId: first.target.connectionId, target: first.target, dedupeHint: row.id, budgetMs: TASK_DELIVERY_PREPARE_BUDGET_MS,
    reverify: async () => {
      const current = await dingTalkDestination(row)
      if (!current || current.witness !== first.witness) return { ok: false, code: 'proof_changed' }
      tuple = current.tuple
      return { ok: true, target: current.target }
    },
  })
  if (prepared.ok === false) return { ok: false, retryable: prepared.retryable && prepared.code !== 'routed_destination_changed' }
  return prepareOnce(row, async client => {
    const final = await readDingTalkDestination(client, row)
    return !!final && final.witness === first.witness && final.fingerprint === first.fingerprint
      && sameTarget(first.target, final.target)
  }, async () => {
    const result = await prepared.send({ title: message.title, content: `${message.description}\n\n[查看审批](${message.href})` })
    if (stoppedBeforeSend) return 'ineligible'
    if (result.ok === true) return 'sent'
    return result.outcomeUnknown ? 'outcome_unknown' : 'failed'
  })
}

// Do not let the legacy WeCom send path log the upstream error body or follow a redirect.
const weComFetch: typeof fetch = async (input, init) => {
  const response = await noRedirect(input, init)
  if (!response.ok) {
    await response.body?.cancel()
    throw new WeComRequestError('wecom_request_rejected', response.status, null)
  }
  return response
}

async function weComDestination(row: ApprovalNoticeRow, db: Db = { query }) {
  const account = await binding(db, row)
  if (!account || !isValidWeComUserId(account.address)
    || !await isActiveMember(db.query.bind(db), row.recipient_user_id, row.org_id)) return null
  const { config } = resolveWeComMessageConfigReadiness()
  if (!config || config.baseUrl || !isValidWeComCorpId(config.corpId) || !isValidWeComAgentId(config.agentId)
    || config.corpId !== account.corpId || (account.agentId !== null && config.agentId !== account.agentId)) return null
  return { ...account, config }
}

async function prepareWeCom(row: ApprovalNoticeRow, message: Message): Promise<PreparedApprovalNotice> {
  const first = await weComDestination(row)
  if (!first) return refused
  const { config, address } = first
  const options = { fetchFn: weComFetch, timeoutMs: 10_000 }
  const { token, agent } = await verifyWeComMessageAgent(config, options)
  if (agent.agentId !== config.agentId || agent.closed || agent.hasCustomizedPublishStatus) return refused
  const revalidate = async (db: Db) => {
    const current = await weComDestination(row, db)
    return !!current && current.connectionId === first.connectionId && current.linkId === first.linkId
      && current.accountId === first.accountId && current.address === address && current.corpId === first.corpId
      && current.agentId === first.agentId && current.config.agentId === config.agentId && current.config.corpSecret === config.corpSecret
  }
  if (!await revalidate({ query })) return refused
  return prepareOnce(row, revalidate, async () => {
    try {
      const result = await sendWeComTextCardMessage(token, {
        userIds: [address], title: message.title, description: message.description, url: message.href, btnTxt: '查看审批',
      }, config, options)
      if (result.invalidUserIds.length || result.raw.invaliduser || result.raw.unlicenseduser) return 'failed'
      return result.raw.errcode === 0 && result.msgId?.trim() ? 'sent' : 'outcome_unknown'
    } catch (error) {
      if (error instanceof WeComBusinessError) return 'failed'
      if (error instanceof WeComRequestError && error.statusCode >= 400 && error.statusCode < 500 && error.statusCode !== 408) return 'failed'
      return 'outcome_unknown'
    }
  })
}

export async function prepareApprovalNotice(row: ApprovalNoticeRow): Promise<PreparedApprovalNotice> {
  const channel = approvalNoticeChannel()
  if (!channel || channel !== row.channel) return refused
  try {
    const message = noticeMessage(row)
    if (!message) return refused
    return channel === 'dingtalk' ? await prepareDingTalk(row, message) : await prepareWeCom(row, message)
  } catch {
    return { ok: false, retryable: true }
  }
}

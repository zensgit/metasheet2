import { isMultiOrgStrict } from '../../org/multi-org-mode'

const DINGTALK_WEBHOOK_SENSITIVE_QUERY_KEYS = new Set(['access_token', 'timestamp', 'sign'])

/** The generated source keys use the same case folding as the enterprise binding. SQL aliases only. */
export function dingTalkLiveSourceJoin(integration: string): string {
  return `JOIN orgs o ON o.org_id = ${integration}.org_id AND o.status = 'active'
    JOIN org_directory_sources s ON s.org_id = ${integration}.org_id AND s.provider = ${integration}.source_provider
      AND s.tenant_key = ${integration}.source_tenant_key AND s.accepts_live AND s.tenant_claim = 0`
}

export const DINGTALK_LIVE_SOURCE_JOIN = dingTalkLiveSourceJoin('i')

/** The same as a condition on the connection with this id. The argument is an SQL expression, never a request value. */
export function dingTalkLiveConnectionSql(integrationId: string): string {
  return `EXISTS (SELECT 1 FROM directory_integrations source
    ${dingTalkLiveSourceJoin('source')} WHERE source.id = ${integrationId})`
}

/** Appended to the active integration's ON clause. Only the enterprise that issued the account can address it. */
export function dingTalkAccountSourceJoin(account = 'a', integration = 'i'): string {
  if (!isMultiOrgStrict()) return ''
  return ` AND ${account}.corp_id = ${integration}.corp_id
         ${dingTalkLiveSourceJoin(integration)}`
}

export class DingTalkCorpNotAllowedError extends Error {
  readonly statusCode = 403
  readonly code = 'DINGTALK_CORP_NOT_ALLOWED'
  readonly corpId: string | null

  constructor(message: string, corpId: string | null) {
    super(message)
    this.name = 'DingTalkCorpNotAllowedError'
    this.corpId = corpId
  }
}

function normalizeText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : String(value ?? '').trim()
}

export function readDingTalkAllowedCorpIds(): string[] {
  return Array.from(new Set(
    normalizeText(process.env.DINGTALK_ALLOWED_CORP_IDS)
      .split(/[\s,]+/)
      .map((item) => item.trim())
      .filter(Boolean),
  ))
}

/**
 * Whether an explicit, non-empty DINGTALK_ALLOWED_CORP_IDS allowlist is
 * configured for this deployment. An empty allowlist makes
 * `isDingTalkCorpAllowed`/`assertDingTalkCorpAllowed` permissive (any corp),
 * which is fine for read-only login gating but unsafe to pair with
 * auto-provisioning — callers that create local accounts on first login
 * should require this to be true before doing so (DT-HARDEN-09).
 */
export function isCorpAllowlistConfigured(): boolean {
  return readDingTalkAllowedCorpIds().length > 0
}

export function isDingTalkCorpAllowed(corpId: string | null | undefined): boolean {
  const allowedCorpIds = readDingTalkAllowedCorpIds()
  if (allowedCorpIds.length === 0) return true

  const normalizedCorpId = normalizeText(corpId)
  if (!normalizedCorpId) return false
  return allowedCorpIds.includes(normalizedCorpId)
}

export function assertDingTalkCorpAllowed(
  corpId: string | null | undefined,
  options: {
    allowEmpty?: boolean
    context?: string
  } = {},
): void {
  const normalizedCorpId = normalizeText(corpId)
  const allowedCorpIds = readDingTalkAllowedCorpIds()

  if (allowedCorpIds.length === 0) return
  if (!normalizedCorpId) {
    if (options.allowEmpty) return
    const context = options.context || 'DingTalk corpId'
    throw new DingTalkCorpNotAllowedError(
      `${context} is required when DINGTALK_ALLOWED_CORP_IDS is configured`,
      null,
    )
  }
  if (allowedCorpIds.includes(normalizedCorpId)) return

  const context = options.context || 'DingTalk corpId'
  throw new DingTalkCorpNotAllowedError(
    `${context} ${normalizedCorpId} is not allowed by DINGTALK_ALLOWED_CORP_IDS`,
    normalizedCorpId,
  )
}

export function maskDingTalkWebhookUrl(url: string): string {
  try {
    const parsed = new URL(url)
    for (const key of DINGTALK_WEBHOOK_SENSITIVE_QUERY_KEYS) {
      if (parsed.searchParams.has(key)) {
        parsed.searchParams.set(key, '***')
      }
    }
    if (parsed.password) {
      parsed.password = '***'
    }
    return parsed.toString()
  } catch {
    return String(url || '').replace(
      /([?&](?:access_token|timestamp|sign)=)[^&]+/gi,
      '$1***',
    )
  }
}

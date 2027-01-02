import { createHash } from 'node:crypto'
import { isMultiOrgStrict } from '../../org/multi-org-mode'
import { withDingTalkConnectionOperation, type DingTalkConnectionQuery } from '../../directory/connection-disable'
import { assertDingTalkCorpAllowed } from './runtime-policy'
import { parseDingTalkDepartmentIds } from './directory-response-ids'
import {
  DingTalkBusinessError,
  DingTalkIncompleteResponseError,
  normalizeErrorMessage,
  readNumericField,
  requestDingTalkTransportJson,
  type DingTalkCallKind,
} from './transport'

// Error shapes and the H06 timeout knob moved to the unified transport (roadmap
// §7.2) — re-exported so existing callers keep importing them from this module.
// isDingTalkOutcomeUnknown lets ledger writers distinguish "maybe delivered"
// send failures (network/timeout/5xx) from definite rejections.
export {
  DINGTALK_REQUEST_TIMEOUT_MS,
  DingTalkBusinessError,
  DingTalkIncompleteResponseError,
  DingTalkMalformedResponseError,
  DingTalkRequestError,
  DingTalkTimeoutError,
  isDingTalkOutcomeUnknown,
} from './transport'

export interface DingTalkOauthConfig {
  clientId: string
  clientSecret: string
  redirectUri: string
  corpId: string | null
}

export interface DingTalkUserAccessToken {
  accessToken: string
  expireIn?: number
  refreshToken?: string
}

export interface DingTalkCurrentUserProfile {
  openId: string
  unionId: string
  nick: string
  email?: string
  mobile?: string
  avatarUrl?: string
}

export interface DingTalkDirectoryConfig {
  appKey: string
  appSecret: string
  baseUrl?: string
}

export interface DingTalkMessageConfig extends DingTalkDirectoryConfig {
  integrationId?: string
  orgId?: string
  agentId: string
}

export interface DingTalkWorkNotificationRuntimeStatus {
  configured: boolean
  available: boolean
  unavailableReason: 'missing_app_key' | 'missing_app_secret' | 'missing_agent_id' | null
  requirements: {
    appKey: {
      configured: boolean
      selectedKey: string | null
    }
    appSecret: {
      configured: boolean
      selectedKey: string | null
    }
    agentId: {
      configured: boolean
      selectedKey: string | null
    }
    baseUrl: {
      configured: boolean
      selectedKey: string | null
    }
  }
}

export interface DingTalkWorkNotificationInput {
  userIds: string[]
  title: string
  content: string
}

export interface DingTalkWorkNotificationResult {
  taskId?: string
  requestId?: string
  raw: Record<string, unknown>
}

interface DingTalkRequestOptions {
  connectionAppKey?: string
  connectionIntegrationId?: string
  connectionOrgId?: string
  /** Runs on the locked connection, before starting the side-effect request. */
  beforeWorkNotificationSend?: (query: DingTalkConnectionQuery) => Promise<void>
  fetchFn?: typeof fetch
  /** Override the default per-request timeout (DT-HARDEN-06); applies PER ATTEMPT. */
  timeoutMs?: number
  /** Overall abort signal: cancels the in-flight attempt AND any retry backoff immediately. */
  signal?: AbortSignal
  /**
   * `false`: the transport's log line for a rejected (non-2xx) response carries the status and a
   * fixed note instead of the upstream message (callers that store a redacted form themselves).
   * Default: the message is logged, as before.
   */
  logUpstreamMessage?: boolean
}

export interface DingTalkDepartment {
  id: string
  parentId: string | null
  name: string
  order: number
  source: Record<string, unknown>
  /**
   * Filled by the dept-head enrichment pass (department-detail fetch).
   * `undefined` = not fetched / fetch failed (carry prior forward); `[]` = success-empty.
   */
  managerUserIds?: string[]
}

export interface DingTalkDepartmentUserSummary {
  userId: string
  name: string
  unionId?: string
  mobile?: string
  email?: string
  title?: string
  avatarUrl?: string
  departmentIds: string[]
  source: Record<string, unknown>
}

export interface DingTalkDirectoryUser {
  userId: string
  name: string
  nick?: string
  unionId?: string
  openId?: string
  mobile?: string
  email?: string
  jobNumber?: string
  title?: string
  avatarUrl?: string
  departmentIds: string[]
  source: Record<string, unknown>
}

function readStringEnv(...keys: string[]): string {
  for (const key of keys) {
    const value = process.env[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return value.trim()
    }
  }
  return ''
}

function readEnvStatus<const T extends readonly string[]>(
  keys: T,
): { configured: boolean; selectedKey: T[number] | null } {
  for (const key of keys) {
    const value = process.env[key]
    if (typeof value === 'string' && value.trim().length > 0) {
      return {
        configured: true,
        selectedKey: key,
      }
    }
  }
  return {
    configured: false,
    selectedKey: null,
  }
}

function readNestedPayload(payload: Record<string, unknown>, key = 'result'): Record<string, unknown> {
  const nested = payload[key]
  return nested && typeof nested === 'object' ? nested as Record<string, unknown> : {}
}

function normalizeDirectoryBaseUrl(baseUrl?: string): string {
  const normalized = typeof baseUrl === 'string' && baseUrl.trim().length > 0
    ? baseUrl.trim()
    : 'https://oapi.dingtalk.com'
  return normalized.replace(/\/+$/, '')
}

/**
 * v1.0 api.dingtalk.com endpoints (HTTP-status based, no errcode envelope). All
 * timeout/retry/backoff/flow-control handling lives in the shared transport seam
 * (roadmap §7.2); `kind` is the explicit business-semantics tier every call site
 * must declare (read / exchange / send) — see DingTalkCallKind in ./transport.
 */
async function requestDingTalkJson(
  input: string,
  init: RequestInit,
  fallbackError: string,
  kind: DingTalkCallKind,
  options?: DingTalkRequestOptions,
): Promise<Record<string, unknown>> {
  const perform = () => requestDingTalkTransportJson({
    input,
    init,
    fallbackError,
    kind,
    envelope: 'none',
    fetchFn: options?.fetchFn,
    timeoutMs: options?.timeoutMs,
    signal: options?.signal,
    logUpstreamMessage: options?.logUpstreamMessage,
  })
  return requestOnConnection(kind, perform, options)
}

/** What counts against a connection runs while it is held, and a send after the last look of whoever asked for it. */
function requestOnConnection<T>(kind: DingTalkCallKind, perform: () => Promise<T>, options?: DingTalkRequestOptions): Promise<T> {
  const beforeSend = options?.beforeWorkNotificationSend
  if (kind === 'send' && beforeSend) {
    return withDingTalkConnectionOperation(options.connectionAppKey, async query => {
      await beforeSend(query)
      return perform()
    }, options.connectionIntegrationId, options.connectionOrgId)
  }
  return kind === 'send' || options?.connectionAppKey !== undefined
    ? withDingTalkConnectionOperation(options?.connectionAppKey, perform, options?.connectionIntegrationId, options?.connectionOrgId)
    : perform()
}

/**
 * Legacy oapi.dingtalk.com envelope endpoints: an `errcode !== 0` inside an HTTP-200
 * body surfaces as DingTalkBusinessError. The envelope is checked INSIDE the
 * transport's retry loop so flow-control errcodes back off on idempotent reads.
 */
async function requestDingTalkDirectoryJson(
  path: string,
  init: RequestInit,
  fallbackError: string,
  kind: DingTalkCallKind,
  baseUrl?: string,
  options?: DingTalkRequestOptions,
): Promise<Record<string, unknown>> {
  const perform = () => requestDingTalkTransportJson({
    input: `${normalizeDirectoryBaseUrl(baseUrl)}${path}`,
    init,
    fallbackError,
    kind,
    envelope: 'oapi',
    fetchFn: options?.fetchFn,
    timeoutMs: options?.timeoutMs,
    signal: options?.signal,
    logUpstreamMessage: options?.logUpstreamMessage,
  })
  return requestOnConnection(kind, perform, options)
}

export function readDingTalkOauthConfig(): DingTalkOauthConfig {
  const clientId = readStringEnv('DINGTALK_CLIENT_ID', 'DINGTALK_APP_KEY')
  const clientSecret = readStringEnv('DINGTALK_CLIENT_SECRET', 'DINGTALK_APP_SECRET')
  const redirectUri = readStringEnv('DINGTALK_REDIRECT_URI')
  const corpId = readStringEnv('DINGTALK_CORP_ID') || null

  if (!clientId) throw new Error('DINGTALK_CLIENT_ID or DINGTALK_APP_KEY is not configured')
  if (!clientSecret) throw new Error('DINGTALK_CLIENT_SECRET or DINGTALK_APP_SECRET is not configured')
  if (!redirectUri) throw new Error('DINGTALK_REDIRECT_URI is not configured')
  assertDingTalkCorpAllowed(corpId, { allowEmpty: true, context: 'DINGTALK_CORP_ID' })

  return {
    clientId,
    clientSecret,
    redirectUri,
    corpId,
  }
}

export function readDingTalkMessageConfig(): DingTalkMessageConfig {
  const appKey = readStringEnv('DINGTALK_APP_KEY', 'DINGTALK_CLIENT_ID')
  const appSecret = readStringEnv('DINGTALK_APP_SECRET', 'DINGTALK_CLIENT_SECRET')
  const agentId = readStringEnv('DINGTALK_AGENT_ID', 'DINGTALK_NOTIFY_AGENT_ID')
  const baseUrl = readStringEnv('DINGTALK_BASE_URL') || undefined

  if (!appKey) throw new Error('DINGTALK_APP_KEY or DINGTALK_CLIENT_ID is not configured')
  if (!appSecret) throw new Error('DINGTALK_APP_SECRET or DINGTALK_CLIENT_SECRET is not configured')
  if (!agentId) throw new Error('DINGTALK_AGENT_ID or DINGTALK_NOTIFY_AGENT_ID is not configured')

  return {
    appKey,
    appSecret,
    agentId,
    baseUrl,
  }
}

export function getDingTalkWorkNotificationRuntimeStatus(): DingTalkWorkNotificationRuntimeStatus {
  const appKey = readEnvStatus(['DINGTALK_APP_KEY', 'DINGTALK_CLIENT_ID'] as const)
  const appSecret = readEnvStatus(['DINGTALK_APP_SECRET', 'DINGTALK_CLIENT_SECRET'] as const)
  const agentId = readEnvStatus(['DINGTALK_AGENT_ID', 'DINGTALK_NOTIFY_AGENT_ID'] as const)
  const baseUrl = readEnvStatus(['DINGTALK_BASE_URL'] as const)
  const unavailableReason = !appKey.configured
    ? 'missing_app_key'
    : !appSecret.configured
      ? 'missing_app_secret'
      : !agentId.configured
        ? 'missing_agent_id'
        : null

  return {
    configured: unavailableReason === null,
    available: unavailableReason === null,
    unavailableReason,
    requirements: {
      appKey,
      appSecret,
      agentId,
      baseUrl,
    },
  }
}

export function isDingTalkConfigured(): boolean {
  const clientId = readStringEnv('DINGTALK_CLIENT_ID', 'DINGTALK_APP_KEY')
  const clientSecret = readStringEnv('DINGTALK_CLIENT_SECRET', 'DINGTALK_APP_SECRET')
  const redirectUri = readStringEnv('DINGTALK_REDIRECT_URI')
  if (!clientId || !clientSecret || !redirectUri) return false

  try {
    assertDingTalkCorpAllowed(readStringEnv('DINGTALK_CORP_ID') || null, {
      allowEmpty: true,
      context: 'DINGTALK_CORP_ID',
    })
    return true
  } catch {
    return false
  }
}

export async function exchangeCodeForUserAccessToken(
  code: string,
  config: DingTalkOauthConfig = readDingTalkOauthConfig(),
  options?: DingTalkRequestOptions,
): Promise<DingTalkUserAccessToken> {
  const payload = await requestDingTalkJson(
    'https://api.dingtalk.com/v1.0/oauth2/userAccessToken',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        clientId: config.clientId,
        clientSecret: config.clientSecret,
        code,
        grantType: 'authorization_code',
      }),
    },
    'Failed to obtain access token from DingTalk',
    // One-shot authorization-code exchange: a retry after ANY ambiguous failure
    // burns or double-redeems the single-use code — never retried.
    'exchange',
    options,
  )

  const accessToken = typeof payload.accessToken === 'string'
    ? payload.accessToken
    : typeof payload.access_token === 'string'
      ? payload.access_token
      : ''

  if (!accessToken) {
    throw new DingTalkIncompleteResponseError(normalizeErrorMessage(payload, 'Failed to obtain access token from DingTalk'), payload)
  }

  return {
    accessToken,
    expireIn:
      typeof payload.expireIn === 'number'
        ? payload.expireIn
        : typeof payload.expiresIn === 'number'
          ? payload.expiresIn
          : undefined,
    refreshToken:
      typeof payload.refreshToken === 'string'
        ? payload.refreshToken
        : typeof payload.refresh_token === 'string'
          ? payload.refresh_token
          : undefined,
  }
}

export async function fetchDingTalkCurrentUser(
  accessToken: string,
  options?: DingTalkRequestOptions,
): Promise<DingTalkCurrentUserProfile> {
  const payload = await requestDingTalkJson(
    'https://api.dingtalk.com/v1.0/contact/users/me',
    {
      method: 'GET',
      headers: {
        'x-acs-dingtalk-access-token': accessToken,
      },
    },
    'Failed to get current user info from DingTalk',
    'read',
    options,
  )

  const openId = typeof payload.openId === 'string'
    ? payload.openId
    : typeof payload.open_id === 'string'
      ? payload.open_id
      : ''
  const unionId = typeof payload.unionId === 'string'
    ? payload.unionId
    : typeof payload.union_id === 'string'
      ? payload.union_id
      : ''
  const nick = typeof payload.nick === 'string'
    ? payload.nick
    : typeof payload.name === 'string'
      ? payload.name
      : ''

  if (!openId) {
    throw new DingTalkIncompleteResponseError(normalizeErrorMessage(payload, 'Failed to resolve DingTalk openId'), payload)
  }

  return {
    openId,
    unionId,
    nick,
    email: typeof payload.email === 'string' ? payload.email : undefined,
    mobile: typeof payload.mobile === 'string' ? payload.mobile : undefined,
    avatarUrl:
      typeof payload.avatarUrl === 'string'
        ? payload.avatarUrl
        : typeof payload.avatar_url === 'string'
          ? payload.avatar_url
          : undefined,
  }
}

// App access-token cache (dingtalk-app-token-cache design-lock, 2026-07-07):
// tokens are valid ~7200s but every caller used to refetch per request,
// multiplying load on the SHARED gettoken quota (directory-sync, work
// notifications, automation executor, attendance delivery worker, E1
// container login). Keyed by appKey|baseUrl; expires_in minus a 120s margin
// (conservative 3300s fallback); failures are never cached; concurrent
// callers share one in-flight request. Known trade-off (lock §2): a secret
// rotated mid-TTL keeps failing until expiry/invalidate/restart. In strict
// multi-organization mode the key also holds a hash of the secret, so another
// secret has its own entry and its own request.
const APP_TOKEN_EXPIRY_MARGIN_MS = 120 * 1000
const APP_TOKEN_FALLBACK_TTL_MS = 3300 * 1000
const appTokenCache = new Map<string, { token: string; expiresAt: number }>()
const appTokenInFlight = new Map<string, Promise<string>>()

function appTokenCacheKey(config: DingTalkDirectoryConfig): string {
  if (isMultiOrgStrict()) {
    const fingerprint = createHash('sha256').update(config.appSecret).digest('hex')
    return JSON.stringify([config.appKey, normalizeDirectoryBaseUrl(config.baseUrl), fingerprint])
  }
  return `${config.appKey}|${normalizeDirectoryBaseUrl(config.baseUrl)}`
}

export function invalidateDingTalkAppAccessTokenCache(config?: DingTalkDirectoryConfig): void {
  if (config) appTokenCache.delete(appTokenCacheKey(config))
  else appTokenCache.clear()
}

export function __resetDingTalkAppAccessTokenCacheForTests(): void {
  appTokenCache.clear()
  appTokenInFlight.clear()
}

async function fetchDingTalkAppAccessTokenUncached(
  config: DingTalkDirectoryConfig,
  options?: DingTalkRequestOptions,
): Promise<{ token: string; expiresInSeconds: number | null }> {
  const baseUrl = normalizeDirectoryBaseUrl(config.baseUrl)
  const payload = await requestDingTalkDirectoryJson(
    `/gettoken?appkey=${encodeURIComponent(config.appKey)}&appsecret=${encodeURIComponent(config.appSecret)}`,
    {
      method: 'GET',
      headers: {
        Accept: 'application/json',
      },
    },
    'Failed to obtain DingTalk app access token',
    'read',
    baseUrl,
    options,
  )

  const token = typeof payload.access_token === 'string'
    ? payload.access_token
    : typeof payload.accessToken === 'string'
      ? payload.accessToken
      : ''

  if (!token) {
    throw new DingTalkIncompleteResponseError(normalizeErrorMessage(payload, 'Failed to obtain DingTalk app access token'), payload)
  }

  const expiresRaw = Number(payload.expires_in ?? payload.expiresIn)
  return { token, expiresInSeconds: Number.isFinite(expiresRaw) && expiresRaw > 0 ? expiresRaw : null }
}

/**
 * A token minted NOW for exactly this config, with the shared cache left alone: the cache is not read (a
 * hit would say nothing about the secret in `config`), not written, not evicted, and an in-flight request
 * of another caller for the same appKey|baseUrl is not joined (it may have been minted from another
 * source of the secret). The request itself is the same gettoken call fetchDingTalkAppAccessToken makes on
 * a miss. For the admin verification route (work-notification-verify.ts), whose evidence must be about the
 * resolved secret and must not change what the delivery paths see in the cache; those keep the cached
 * function above. Costs one gettoken on the shared quota per call.
 */
export async function fetchDingTalkAppAccessTokenFresh(
  config: DingTalkDirectoryConfig,
  options?: DingTalkRequestOptions,
): Promise<string> {
  return (await fetchDingTalkAppAccessTokenUncached(config, options)).token
}

export async function fetchDingTalkAppAccessToken(
  config: DingTalkDirectoryConfig,
  options?: DingTalkRequestOptions,
): Promise<string> {
  const key = appTokenCacheKey(config)
  const cached = appTokenCache.get(key)
  if (cached && cached.expiresAt > Date.now()) {
    return cached.token
  }
  appTokenCache.delete(key)

  const inFlight = appTokenInFlight.get(key)
  if (inFlight) return inFlight

  const request = (async () => {
    const { token, expiresInSeconds } = await fetchDingTalkAppAccessTokenUncached(config, options)
    const ttlMs = expiresInSeconds !== null
      ? Math.max(expiresInSeconds * 1000 - APP_TOKEN_EXPIRY_MARGIN_MS, 30 * 1000)
      : APP_TOKEN_FALLBACK_TTL_MS
    appTokenCache.set(key, { token, expiresAt: Date.now() + ttlMs })
    return token
  })()
  appTokenInFlight.set(key, request)
  try {
    return await request
  } finally {
    appTokenInFlight.delete(key)
  }
}

export async function listDingTalkDepartments(
  accessToken: string,
  rootDepartmentId: string,
  config?: { baseUrl?: string },
): Promise<DingTalkDepartment[]> {
  const payload = await requestDingTalkDirectoryJson(
    `/topapi/v2/department/listsub?access_token=${encodeURIComponent(accessToken)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dept_id: Number.isNaN(Number(rootDepartmentId)) ? rootDepartmentId : Number(rootDepartmentId),
      }),
    },
    'Failed to list DingTalk departments',
    // POST-verb but a query-shaped read — safe to retry.
    'read',
    config?.baseUrl,
  )

  const nestedResult = payload.result
  const rawList = Array.isArray(nestedResult)
    ? nestedResult
    : nestedResult && typeof nestedResult === 'object' && Array.isArray((nestedResult as Record<string, unknown>).list)
      ? (nestedResult as Record<string, unknown>).list as unknown[]
      : null
  if (!rawList) {
    throw new DingTalkIncompleteResponseError('Failed to read complete DingTalk departments', payload)
  }
  return rawList
    .map((value) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new DingTalkIncompleteResponseError('Failed to read complete DingTalk departments', payload)
      }
      const entry = value as Record<string, unknown>
      const rawId = entry.dept_id ?? entry.id
      const id = typeof rawId === 'string'
        ? rawId.trim()
        : typeof rawId === 'number' && Number.isSafeInteger(rawId) && rawId >= 0 ? String(rawId) : ''
      const name = typeof entry.name === 'string' ? entry.name.trim() : ''
      if (!id || !name) {
        throw new DingTalkIncompleteResponseError('Failed to read complete DingTalk departments', payload)
      }
      const rawParent = entry.parent_id
      let parentId: string | null
      if (rawParent === null || rawParent === undefined) {
        parentId = null
      } else if (typeof rawParent === 'string') {
        parentId = rawParent.trim() || null
      } else if (typeof rawParent === 'number' && Number.isSafeInteger(rawParent) && rawParent >= 0) {
        parentId = String(rawParent)
      } else {
        throw new DingTalkIncompleteResponseError('Failed to read complete DingTalk departments', payload)
      }
      return {
        id,
        parentId,
        name,
        order: readNumericField(entry, 'order', 'order_index') ?? 0,
        source: entry,
      }
    })
}

export async function getDingTalkDepartmentDetail(
  accessToken: string,
  departmentId: string,
  config?: { baseUrl?: string },
): Promise<{ deptManagerUserIdList: string[] }> {
  const requestedDepartmentId = Number.isNaN(Number(departmentId)) ? departmentId : Number(departmentId)
  const payload = await requestDingTalkDirectoryJson(
    `/topapi/v2/department/get?access_token=${encodeURIComponent(accessToken)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dept_id: requestedDepartmentId,
      }),
    },
    'Failed to read DingTalk department detail',
    'read',
    config?.baseUrl,
  )

  const result = readNestedPayload(payload)
  const returnedIds = parseDingTalkDepartmentIds(
    [result.dept_id, result.id].filter((id) => id !== undefined && id !== null),
    [],
  )
  if (
    (typeof requestedDepartmentId === 'number' && !Number.isFinite(requestedDepartmentId))
    || returnedIds === null
    || returnedIds.some((id) => id !== String(requestedDepartmentId).trim())
  ) {
    throw new DingTalkIncompleteResponseError('Failed to read DingTalk department detail', {})
  }
  // DingTalk `/topapi/v2/department/get` returns `dept_manager_userid_list` as a
  // comma-separated string of userids; tolerate an array too for forward-compat.
  const rawManagers = result.dept_manager_userid_list ?? result.deptManagerUseridList
  const deptManagerUserIdList = Array.isArray(rawManagers)
    ? rawManagers.map((item) => String(item ?? '').trim()).filter(Boolean)
    : typeof rawManagers === 'string'
      ? rawManagers.split(',').map((item) => item.trim()).filter(Boolean)
      : []
  return { deptManagerUserIdList }
}

/**
 * DingTalk directory members can carry a personal `email` and/or an
 * enterprise-issued `org_email`. Owner call (2026-10-15): take the member's
 * email when DingTalk has one; fall back to the enterprise email when the
 * personal one is absent; otherwise leave it unset (never persist an empty
 * string as "the email").
 */
export function pickDingTalkUserEmail(result: Record<string, unknown>): string | undefined {
  const email = typeof result.email === 'string' ? result.email.trim() : ''
  if (email.length > 0) {
    return email
  }
  const orgEmailRaw = result.org_email ?? result.orgEmail
  const orgEmail = typeof orgEmailRaw === 'string' ? orgEmailRaw.trim() : ''
  return orgEmail.length > 0 ? orgEmail : undefined
}

export async function listDingTalkDepartmentUsers(
  accessToken: string,
  departmentId: string,
  cursor: number,
  size: number,
  config?: { baseUrl?: string; containAccessLimit?: boolean },
): Promise<{ users: DingTalkDepartmentUserSummary[]; nextCursor: number | null; hasMore: boolean }> {
  const payload = await requestDingTalkDirectoryJson(
    `/topapi/v2/user/list?access_token=${encodeURIComponent(accessToken)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        dept_id: Number.isNaN(Number(departmentId)) ? departmentId : Number(departmentId),
        cursor,
        size,
        contain_access_limit: config?.containAccessLimit === true,
        language: 'zh_CN',
      }),
    },
    'Failed to list DingTalk department users',
    'read',
    config?.baseUrl,
  )

  const result = readNestedPayload(payload)
  const hasMore = result.has_more
  if (!Array.isArray(result.list) || typeof hasMore !== 'boolean') {
    throw new DingTalkIncompleteResponseError('Failed to read complete DingTalk department users', payload)
  }
  const users = result.list.map((value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new DingTalkIncompleteResponseError('Failed to read complete DingTalk department users', payload)
    }
    const entry = value as Record<string, unknown>
    const rawUserId = entry.userid ?? entry.userId
    const userId = typeof rawUserId === 'string'
      ? rawUserId.trim()
      : typeof rawUserId === 'number' && Number.isSafeInteger(rawUserId) && rawUserId >= 0 ? String(rawUserId) : ''
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    if (!userId || !name) {
      throw new DingTalkIncompleteResponseError('Failed to read complete DingTalk department users', payload)
    }
    const departmentIds = parseDingTalkDepartmentIds(entry.dept_id_list, [departmentId])
    if (departmentIds === null) {
      throw new DingTalkIncompleteResponseError('Failed to read complete DingTalk department users', payload)
    }

    return {
      userId,
      name,
      unionId: typeof entry.unionid === 'string' ? entry.unionid : typeof entry.unionId === 'string' ? entry.unionId : undefined,
      mobile: typeof entry.mobile === 'string' ? entry.mobile : undefined,
      email: pickDingTalkUserEmail(entry),
      title: typeof entry.title === 'string' ? entry.title : undefined,
      avatarUrl:
        typeof entry.avatar === 'string'
          ? entry.avatar
          : typeof entry.avatarUrl === 'string'
            ? entry.avatarUrl
            : undefined,
      departmentIds,
      source: entry,
    }
  })

  return {
    users,
    nextCursor: readNumericField(result, 'next_cursor', 'nextCursor'),
    hasMore,
  }
}

export async function getDingTalkUserDetail(
  accessToken: string,
  userId: string,
  config?: { baseUrl?: string },
  options?: DingTalkRequestOptions,
): Promise<DingTalkDirectoryUser> {
  const payload = await requestDingTalkDirectoryJson(
    `/topapi/v2/user/get?access_token=${encodeURIComponent(accessToken)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userid: userId,
        language: 'zh_CN',
      }),
    },
    'Failed to read DingTalk user detail',
    'read',
    config?.baseUrl,
    options,
  )

  const result = readNestedPayload(payload)
  const departmentIds = parseDingTalkDepartmentIds(result.dept_id_list, [])
  if (departmentIds === null) {
    throw new DingTalkIncompleteResponseError('Failed to resolve DingTalk user detail', payload)
  }

  const rawUserId = result.userid ?? result.userId ?? userId
  const resolvedUserId = typeof rawUserId === 'string'
    ? rawUserId.trim()
    : typeof rawUserId === 'number' && Number.isSafeInteger(rawUserId) && rawUserId >= 0 ? String(rawUserId) : ''
  const name = typeof result.name === 'string' ? result.name.trim() : ''
  if (!resolvedUserId || resolvedUserId !== userId.trim() || !name) {
    throw new DingTalkIncompleteResponseError('Failed to resolve DingTalk user detail', payload)
  }

  return {
    userId: resolvedUserId,
    name,
    nick: typeof result.nick === 'string' ? result.nick : undefined,
    unionId: typeof result.unionid === 'string' ? result.unionid : typeof result.unionId === 'string' ? result.unionId : undefined,
    openId: typeof result.openId === 'string' ? result.openId : typeof result.open_id === 'string' ? result.open_id : undefined,
    mobile: typeof result.mobile === 'string' ? result.mobile : undefined,
    email: pickDingTalkUserEmail(result),
    jobNumber: typeof result.job_number === 'string' ? result.job_number : typeof result.jobNumber === 'string' ? result.jobNumber : undefined,
    title: typeof result.title === 'string' ? result.title : undefined,
    avatarUrl:
      typeof result.avatar === 'string'
        ? result.avatar
        : typeof result.avatarUrl === 'string'
          ? result.avatarUrl
          : undefined,
    departmentIds,
    source: result,
  }
}

/**
 * E1 container login (attendance-e1-container-login design-lock §1.4): exchange
 * an in-container enterprise 免登 authCode for the corp userid. Distinct grant
 * from the v1.0 web-OAuth userAccessToken exchange above — this one runs on the
 * APP access token (fetchDingTalkAppAccessToken) via the legacy topapi shape.
 */
export interface DingTalkContainerUserInfo {
  userId: string
  unionId?: string
  sysLevel?: number
  source: Record<string, unknown>
}

export async function getDingTalkUserInfoByAuthCode(
  accessToken: string,
  authCode: string,
  config?: { baseUrl?: string },
  options?: DingTalkRequestOptions,
): Promise<DingTalkContainerUserInfo> {
  const payload = await requestDingTalkDirectoryJson(
    `/topapi/v2/user/getuserinfo?access_token=${encodeURIComponent(accessToken)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: authCode }),
    },
    'Failed to exchange DingTalk container auth code',
    // One-shot container authCode: a retry after ANY ambiguous failure burns or
    // double-redeems the single-use code — never retried.
    'exchange',
    config?.baseUrl,
    options,
  )

  const result = readNestedPayload(payload)
  const userId = String(result.userid ?? result.userId ?? '').trim()
  if (!userId) {
    throw new Error('DingTalk container auth code exchange returned no userid')
  }
  const unionIdRaw = result.unionid ?? result.unionId
  const sysLevelRaw = Number(result.sys_level ?? result.sysLevel)
  return {
    userId,
    unionId: typeof unionIdRaw === 'string' && unionIdRaw.trim() ? unionIdRaw.trim() : undefined,
    sysLevel: Number.isFinite(sysLevelRaw) ? sysLevelRaw : undefined,
    source: result,
  }
}

/**
 * A-2b (one-tap lock #3594): action_card work notification — same corp-app channel as the markdown
 * variant, but the OA `action_card` msgtype renders a tappable button (URL jump; in-chat callback
 * buttons are the Slice-B interactive-card upgrade). Single-button form only.
 */
export interface DingTalkWorkNotificationActionCardInput {
  userIds: string[]
  title: string
  /** Card body, markdown subset per the OA action_card contract. */
  markdown: string
  /** Button label (e.g. 查看并处理). */
  singleTitle: string
  /** Button target URL — the signed decision deep link. */
  singleUrl: string
}

export const DINGTALK_INTERACTIVE_APPROVAL_CARD_CALLBACK_ROUTE_KEY = 'approval_card'
export const DINGTALK_INTERACTIVE_APPROVAL_CARD_ACTIONS_VISIBLE_KEY = 'actionsVisible'

export interface DingTalkInteractiveApprovalCardInput {
  /** Recipient DingTalk user id. B-2 uses one card per approver. */
  userId: string
  /** Robot/app code that owns the interactive-card Stream callback. */
  robotCode: string
  /** DingTalk interactive-card template id from the Stream-card env gate. */
  cardTemplateId: string
  /** Must equal dingtalk_approval_card_deliveries.id; callback payloads are never business anchors. */
  outTrackId: string
  title: string
  requestNo?: string
  nodeName: string
  statusText: string
  rejectUrl: string
  callbackRouteKey?: string
}

export interface DingTalkInteractiveCardConfig {
  integrationId?: string
  orgId?: string
  appKey?: string
  openApiBaseUrl?: string
}

function sendOptions(config: DingTalkInteractiveCardConfig, options?: DingTalkRequestOptions): DingTalkRequestOptions {
  return {
    ...options,
    connectionAppKey: isMultiOrgStrict() ? config.appKey : config.appKey ?? readStringEnv('DINGTALK_APP_KEY', 'DINGTALK_CLIENT_ID'),
    connectionIntegrationId: config.integrationId,
    connectionOrgId: config.orgId,
  }
}

function normalizeDingTalkOpenApiBaseUrl(baseUrl?: string): string {
  const normalized = typeof baseUrl === 'string' && baseUrl.trim().length > 0
    ? baseUrl.trim()
    : readStringEnv('DINGTALK_OPEN_API_BASE_URL') || 'https://api.dingtalk.com'
  return normalized.replace(/\/+$/, '')
}

function readStringField(record: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    const value = record[key]
    if (typeof value === 'string' && value.trim().length > 0) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  }
  return undefined
}

function readFirstRecord(value: unknown): Record<string, unknown> | null {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  if (Array.isArray(value)) {
    const first = value[0]
    if (first && typeof first === 'object' && !Array.isArray(first)) return first as Record<string, unknown>
  }
  return null
}

function readInteractiveCardTaskId(payload: Record<string, unknown>): string | undefined {
  const result = readNestedPayload(payload)
  const deliverResult = readFirstRecord(result.deliverResults ?? result.deliveryResults ?? payload.deliverResults)
  return readStringField(result, 'taskId', 'task_id', 'cardInstanceId', 'card_instance_id', 'processQueryKey')
    ?? readStringField(deliverResult ?? {}, 'taskId', 'task_id', 'cardInstanceId', 'card_instance_id', 'carrierId', 'deliverId')
    ?? readStringField(payload, 'taskId', 'task_id', 'requestId', 'request_id')
}

function assertInteractiveCardDeliverySucceeded(payload: Record<string, unknown>): void {
  if (payload.success !== true) {
    throw new DingTalkBusinessError(
      normalizeErrorMessage(payload, 'DingTalk interactive-card create-and-deliver failed'),
      payload,
    )
  }

  const result = readNestedPayload(payload)
  const rawDeliverResults = result.deliverResults ?? result.deliveryResults
  const deliverResults = Array.isArray(rawDeliverResults)
    ? rawDeliverResults.filter((value): value is Record<string, unknown> => (
        value !== null && typeof value === 'object' && !Array.isArray(value)
      ))
    : []
  if (deliverResults.length === 0) {
    throw new DingTalkBusinessError('DingTalk interactive-card response contained no delivery result', payload)
  }

  const failure = deliverResults.find((delivery) => delivery.success !== true)
  if (failure) {
    throw new DingTalkBusinessError(
      readStringField(failure, 'errorMsg', 'errorMessage')
        ?? 'DingTalk interactive-card delivery failed',
      payload,
    )
  }
}

/**
 * B-2 (interactive approval cards): create-and-deliver a DingTalk interactive card.
 *
 * This is SEND-ONLY. The approve button is represented as Stream callback metadata for B-3;
 * reject still jumps to the Slice-A decision page because rejection comments remain mandatory.
 */
export async function sendDingTalkInteractiveApprovalCard(
  accessToken: string,
  input: DingTalkInteractiveApprovalCardInput,
  config: DingTalkInteractiveCardConfig = {},
  options?: DingTalkRequestOptions,
): Promise<DingTalkWorkNotificationResult> {
  options = sendOptions(config, options)
  const userId = input.userId.trim()
  const robotCode = input.robotCode.trim()
  const cardTemplateId = input.cardTemplateId.trim()
  const outTrackId = input.outTrackId.trim()
  const title = input.title.trim()
  const nodeName = input.nodeName.trim()
  const statusText = input.statusText.trim()
  const rejectUrl = input.rejectUrl.trim()
  const requestNo = typeof input.requestNo === 'string' ? input.requestNo.trim() : ''
  const callbackRouteKey = (input.callbackRouteKey ?? DINGTALK_INTERACTIVE_APPROVAL_CARD_CALLBACK_ROUTE_KEY).trim()

  if (!accessToken.trim()) throw new Error('DingTalk access token is required')
  if (!userId) throw new Error('DingTalk userId is required')
  if (!robotCode) throw new Error('DingTalk interactive-card robotCode is required')
  if (!cardTemplateId) throw new Error('DingTalk interactive-card template id is required')
  if (!outTrackId) throw new Error('DingTalk interactive-card outTrackId is required')
  if (!title) throw new Error('DingTalk interactive-card title is required')
  if (!nodeName) throw new Error('DingTalk interactive-card node name is required')
  if (!statusText) throw new Error('DingTalk interactive-card status text is required')
  if (!rejectUrl) throw new Error('DingTalk interactive-card reject url is required')
  if (!callbackRouteKey) throw new Error('DingTalk interactive-card callback route key is required')

  // openSpaceId spaceType segment casing per DingTalk's official card-callback contract: the
  // documented value is UPPERCASE `IM_ROBOT` (the sample library + `imRobotOpenDeliverModel.spaceType`
  // below both use `IM_ROBOT`; a lowercase segment here was internally inconsistent). UAT-confirmable
  // against the real createAndDeliver API.
  const openSpaceId = `dtv1.card//IM_ROBOT.${userId}`
  const payload = await requestDingTalkJson(
    `${normalizeDingTalkOpenApiBaseUrl(config.openApiBaseUrl)}/v1.0/card/instances/createAndDeliver`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-acs-dingtalk-access-token': accessToken,
      },
      body: JSON.stringify({
        userId,
        userIdType: 1,
        cardTemplateId,
        outTrackId,
        callbackType: 'STREAM',
        callbackRouteKey,
        cardData: {
          cardParamMap: {
            title,
            requestNo,
            nodeName,
            statusText,
            [DINGTALK_INTERACTIVE_APPROVAL_CARD_ACTIONS_VISIBLE_KEY]: 'true',
            approveText: '同意',
            rejectText: '驳回',
            rejectUrl,
          },
        },
        openSpaceId,
        imRobotOpenSpaceModel: {
          supportForward: false,
        },
        imRobotOpenDeliverModel: {
          robotCode,
          spaceType: 'IM_ROBOT',
        },
      }),
    },
    'Failed to send DingTalk interactive approval card',
    // B-2 interactive card is a SIDE-EFFECT SEND: never resent on ambiguity; a lost
    // response surfaces as outcome-unknown for the card ledger (same tier as asyncsend_v2).
    'send',
    options,
  )

  assertInteractiveCardDeliverySucceeded(payload)

  return {
    taskId: readInteractiveCardTaskId(payload) ?? outTrackId,
    requestId: readStringField(payload, 'requestId', 'request_id'),
    raw: payload,
  }
}

/**
 * B-4 (interactive approval cards): update a delivered interactive card in place.
 *
 * Official card-instances update endpoint (`PUT /v1.0/card/instances`), addressed by the SAME
 * `outTrackId` the B-2 send used (= the ledger delivery id). The update is a PRESENTATION
 * follow-up only: it carries the terminal `statusText` and, for a true terminal outcome, flips the
 * closed template boolean `actionsVisible` to false. The template owns presentation and must bind
 * BOTH action buttons' visibility to that variable. Values-free by construction (B-2 §5 fence):
 * no form data can ride this call.
 *
 * HTTP-200 business failures fail closed (`success !== true` throws), same discipline as
 * create-and-deliver above — callers must never treat an unacknowledged update as applied.
 */
export interface DingTalkInteractiveApprovalCardUpdateInput {
  /** Must equal dingtalk_approval_card_deliveries.id — the only card ↔ ledger anchor. */
  outTrackId: string
  /** Terminal status copy (values-free, built server-side by interactive-card-update.ts). */
  statusText: string
  /** Omitted for retryable refusal copy; the update API may retire actions but never re-enable them. */
  actionsVisible?: false
}

export async function updateDingTalkInteractiveApprovalCard(
  accessToken: string,
  input: DingTalkInteractiveApprovalCardUpdateInput,
  config: DingTalkInteractiveCardConfig = {},
  options?: DingTalkRequestOptions,
): Promise<{ requestId?: string; raw: Record<string, unknown> }> {
  options = sendOptions(config, options)
  const outTrackId = input.outTrackId.trim()
  const statusText = input.statusText.trim()
  const cardParamMap: Record<string, string> = { statusText }
  if (input.actionsVisible === false) {
    cardParamMap[DINGTALK_INTERACTIVE_APPROVAL_CARD_ACTIONS_VISIBLE_KEY] = 'false'
  }

  if (!accessToken.trim()) throw new Error('DingTalk access token is required')
  if (!outTrackId) throw new Error('DingTalk interactive-card outTrackId is required')
  if (!statusText) throw new Error('DingTalk interactive-card status text is required')

  const payload = await requestDingTalkJson(
    `${normalizeDingTalkOpenApiBaseUrl(config.openApiBaseUrl)}/v1.0/card/instances`,
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-acs-dingtalk-access-token': accessToken,
      },
      body: JSON.stringify({
        outTrackId,
        cardData: {
          cardParamMap,
        },
        cardUpdateOptions: { updateCardDataByKey: true },
      }),
    },
    'Failed to update DingTalk interactive approval card',
    // B-4 terminal update is a SIDE-EFFECT SEND tier (same as createAndDeliver above): although
    // the PUT is an idempotent statusText overwrite, we never auto-resend on ambiguity — a lost
    // update is non-critical by design (duplicate clicks converge via the stale summary).
    'send',
    options,
  )

  if (payload.success !== true) {
    throw new DingTalkBusinessError(
      normalizeErrorMessage(payload, 'DingTalk interactive-card update failed'),
      payload,
    )
  }

  return {
    requestId: readStringField(payload, 'requestId', 'request_id'),
    raw: payload,
  }
}

export async function sendDingTalkWorkNotificationActionCard(
  accessToken: string,
  input: DingTalkWorkNotificationActionCardInput,
  config: DingTalkMessageConfig = readDingTalkMessageConfig(),
  options?: DingTalkRequestOptions,
): Promise<DingTalkWorkNotificationResult> {
  options = sendOptions(config, options)
  const userIds = Array.from(new Set(
    input.userIds
      .map((userId) => String(userId ?? '').trim())
      .filter(Boolean),
  ))
  const title = input.title.trim()
  const markdown = input.markdown.trim()
  const singleTitle = input.singleTitle.trim()
  const singleUrl = input.singleUrl.trim()

  if (userIds.length === 0) throw new Error('At least one DingTalk userId is required')
  if (!title) throw new Error('DingTalk title is required')
  if (!markdown) throw new Error('DingTalk markdown is required')
  if (!singleTitle || !singleUrl) throw new Error('DingTalk action_card button title and url are required')

  const payload = await requestDingTalkDirectoryJson(
    `/topapi/message/corpconversation/asyncsend_v2?access_token=${encodeURIComponent(accessToken)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent_id: Number.isNaN(Number(config.agentId)) ? config.agentId : Number(config.agentId),
        userid_list: userIds.join(','),
        to_all_user: false,
        msg: {
          msgtype: 'action_card',
          action_card: {
            title,
            markdown,
            single_title: singleTitle,
            single_url: singleUrl,
          },
        },
      }),
    },
    'Failed to send DingTalk action-card work notification',
    // Side-effect send: never auto-retried. A lost response has no task_id, so
    // DingTalk's async-send result query cannot serve as an idempotency key —
    // uncertain outcomes surface via isDingTalkOutcomeUnknown instead.
    'send',
    config.baseUrl,
    options,
  )

  const result = readNestedPayload(payload)
  const taskIdValue = payload.task_id ?? payload.taskId ?? result.task_id ?? result.taskId
  const requestIdValue = payload.request_id ?? payload.requestId ?? result.request_id ?? result.requestId
  return {
    taskId:
      typeof taskIdValue === 'number'
        ? String(taskIdValue)
        : typeof taskIdValue === 'string'
          ? taskIdValue
              : undefined,
    requestId:
      typeof requestIdValue === 'string'
        ? requestIdValue
          : undefined,
    raw: payload,
  }
}

export async function sendDingTalkWorkNotification(
  accessToken: string,
  input: DingTalkWorkNotificationInput,
  config: DingTalkMessageConfig = readDingTalkMessageConfig(),
  options?: DingTalkRequestOptions,
): Promise<DingTalkWorkNotificationResult> {
  options = sendOptions(config, options)
  const userIds = Array.from(new Set(
    input.userIds
      .map((userId) => String(userId ?? '').trim())
      .filter(Boolean),
  ))
  const title = input.title.trim()
  const content = input.content.trim()

  if (userIds.length === 0) throw new Error('At least one DingTalk userId is required')
  if (!title) throw new Error('DingTalk title is required')
  if (!content) throw new Error('DingTalk content is required')

  const payload = await requestDingTalkDirectoryJson(
    `/topapi/message/corpconversation/asyncsend_v2?access_token=${encodeURIComponent(accessToken)}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agent_id: Number.isNaN(Number(config.agentId)) ? config.agentId : Number(config.agentId),
        userid_list: userIds.join(','),
        to_all_user: false,
        msg: {
          msgtype: 'markdown',
          markdown: {
            title,
            text: `### ${title}\n\n${content}`,
          },
        },
      }),
    },
    'Failed to send DingTalk work notification',
    // Side-effect send: never auto-retried. A lost response has no task_id, so
    // DingTalk's async-send result query cannot serve as an idempotency key —
    // uncertain outcomes surface via isDingTalkOutcomeUnknown instead.
    'send',
    config.baseUrl,
    options,
  )

  const result = readNestedPayload(payload)
  const taskIdValue = payload.task_id ?? payload.taskId ?? result.task_id ?? result.taskId
  const requestIdValue = payload.request_id ?? payload.requestId ?? result.request_id ?? result.requestId
  return {
    taskId:
      typeof taskIdValue === 'number'
        ? String(taskIdValue)
        : typeof taskIdValue === 'string'
          ? taskIdValue
              : undefined,
    requestId:
      typeof requestIdValue === 'string'
        ? requestIdValue
          : undefined,
    raw: payload,
  }
}

/* ================================================================================================
 * DingTalk TODO (待办) — the one-way approval-todo mirror's three calls (plan B, design §6).
 *
 * v1.0 api.dingtalk.com endpoints: HTTP-status based, NO oapi errcode envelope (`envelope: 'none'`,
 * inherited from requestDingTalkJson), authenticated with the app access token in the
 * `x-acs-dingtalk-access-token` header. All three are `kind: 'send'` — SIDE-EFFECT writes that the
 * transport must never auto-resend: a timeout/network error/5xx/malformed-2xx comes back marked
 * `isDingTalkOutcomeUnknown`, and the mirror ledger records `outcome_unknown` (terminal, never
 * resent) instead of duplicating someone's todo. Definite rejections stay DingTalkBusinessError /
 * DingTalkRequestError, which the ledger records as a DEFINITE failure (redelivery-safe).
 *
 * `operatorUnionId` is the DingTalk "操作者" the todo is created as (owner prerequisite §8.2, read
 * from directory_integrations.config.todoOperatorUnionId — plaintext, not a secret). It is a PATH
 * segment, so it is URL-encoded, never interpolated raw.
 *
 * VALUES-FREE CALLERS: this module builds no copy of its own; `subject` / `detailUrl` arrive fully
 * formed from the mirror worker (which builds them from ids + the template name only) and are never
 * logged here — the transport logs status codes and errcodes, not bodies.
 * ============================================================================================== */

export interface DingTalkTodoTaskInput {
  /** Stable dedup id on DingTalk's side = our ledger `source_key` (the task_created eventId). */
  sourceId: string
  /** Values-free title built server-side (template name + request no). */
  subject: string
  /** unionId shown as the todo's creator (the app operator, §8.2). */
  creatorUnionId: string
  /** The recipient's unionId — exactly one per mirrored task. */
  executorUnionIds: string[]
  /** Deep link back to the platform approval detail (same URL for app and PC). */
  detailUrl?: string
}

export interface DingTalkTodoTaskResult {
  taskId?: string
  raw: Record<string, unknown>
}

function todoTasksBaseUrl(config: DingTalkInteractiveCardConfig): string {
  return `${normalizeDingTalkOpenApiBaseUrl(config.openApiBaseUrl)}/v1.0/todo/users`
}

function readTodoTaskId(payload: Record<string, unknown>): string | undefined {
  const result = readNestedPayload(payload)
  return readStringField(payload, 'id', 'taskId', 'task_id')
    ?? readStringField(result, 'id', 'taskId', 'task_id')
}

/**
 * Create ONE todo for ONE executor. `sourceId` is DingTalk's own dedup handle for the creating app —
 * we still never rely on it for idempotency (the ledger's UNIQUE (org_id, source_key) is what makes a
 * redelivery a no-op); it exists so an operator can reconcile a todo back to a ledger row.
 */
export async function createDingTalkTodoTask(
  accessToken: string,
  operatorUnionId: string,
  input: DingTalkTodoTaskInput,
  config: DingTalkInteractiveCardConfig = {},
  options?: DingTalkRequestOptions,
): Promise<DingTalkTodoTaskResult> {
  options = sendOptions(config, options)
  const operator = operatorUnionId.trim()
  const sourceId = input.sourceId.trim()
  const subject = input.subject.trim()
  const creatorId = input.creatorUnionId.trim()
  const executorIds = Array.from(new Set(
    input.executorUnionIds.map((value) => String(value ?? '').trim()).filter(Boolean),
  ))
  const detailUrl = typeof input.detailUrl === 'string' ? input.detailUrl.trim() : ''

  if (!accessToken.trim()) throw new Error('DingTalk access token is required')
  if (!operator) throw new Error('DingTalk todo operator unionId is required')
  if (!sourceId) throw new Error('DingTalk todo sourceId is required')
  if (!subject) throw new Error('DingTalk todo subject is required')
  if (!creatorId) throw new Error('DingTalk todo creatorId is required')
  if (executorIds.length === 0) throw new Error('DingTalk todo executorIds is required')

  const body: Record<string, unknown> = {
    sourceId,
    subject,
    creatorId,
    executorIds,
    // The todo is an executor-only mirror: it must not show up in the operator's own list.
    isOnlyShowExecutor: true,
    notifyConfigs: { dingNotify: '1' },
  }
  if (detailUrl) {
    body.detailUrl = { appUrl: detailUrl, pcUrl: detailUrl }
  }

  const payload = await requestDingTalkJson(
    `${todoTasksBaseUrl(config)}/${encodeURIComponent(operator)}/tasks`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-acs-dingtalk-access-token': accessToken,
      },
      body: JSON.stringify(body),
    },
    'Failed to create DingTalk todo task',
    'send',
    options,
  )

  return { taskId: readTodoTaskId(payload), raw: payload }
}

/**
 * Mark a mirrored todo done (the "下一节点激活 / 实例终态" half of the mirror). Idempotent on
 * DingTalk's side for our purposes: completing an already-done task is not an error, and a
 * "task does not exist" business error is treated by the ledger as already-cleaned-up.
 */
export async function completeDingTalkTodoTask(
  accessToken: string,
  operatorUnionId: string,
  taskId: string,
  config: DingTalkInteractiveCardConfig = {},
  options?: DingTalkRequestOptions,
): Promise<DingTalkTodoTaskResult> {
  options = sendOptions(config, options)
  const operator = operatorUnionId.trim()
  const task = taskId.trim()
  if (!accessToken.trim()) throw new Error('DingTalk access token is required')
  if (!operator) throw new Error('DingTalk todo operator unionId is required')
  if (!task) throw new Error('DingTalk todo taskId is required')

  const payload = await requestDingTalkJson(
    `${todoTasksBaseUrl(config)}/${encodeURIComponent(operator)}/tasks/${encodeURIComponent(task)}`,
    {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        'x-acs-dingtalk-access-token': accessToken,
      },
      body: JSON.stringify({ done: true }),
    },
    'Failed to complete DingTalk todo task',
    'send',
    options,
  )

  return { taskId: task, raw: payload }
}

/**
 * Delete a mirrored todo. NOT used by the mirror's state machine (a finished task is COMPLETED, never
 * deleted — deleting would erase the recipient's own history); it exists for the operator-side
 * reconciliation tool described in design §6.
 */
export async function deleteDingTalkTodoTask(
  accessToken: string,
  operatorUnionId: string,
  taskId: string,
  config: DingTalkInteractiveCardConfig = {},
  options?: DingTalkRequestOptions,
): Promise<DingTalkTodoTaskResult> {
  options = sendOptions(config, options)
  const operator = operatorUnionId.trim()
  const task = taskId.trim()
  if (!accessToken.trim()) throw new Error('DingTalk access token is required')
  if (!operator) throw new Error('DingTalk todo operator unionId is required')
  if (!task) throw new Error('DingTalk todo taskId is required')

  const payload = await requestDingTalkJson(
    `${todoTasksBaseUrl(config)}/${encodeURIComponent(operator)}/tasks/${encodeURIComponent(task)}`,
    {
      method: 'DELETE',
      headers: {
        'x-acs-dingtalk-access-token': accessToken,
      },
    },
    'Failed to delete DingTalk todo task',
    'send',
    options,
  )

  return { taskId: task, raw: payload }
}

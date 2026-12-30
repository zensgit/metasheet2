import { apiFetch } from '../utils/api'

/**
 * Thrown for every transport or HTTP failure. The message stays the closed token
 * `request_failed` (existing callers match on it); `status` is the HTTP status (0 for
 * a network failure) and `code` is `ORG_CONTEXT_REQUIRED` for the org-context gate's
 * 403, else `request_failed`. No other part of an error body is ever surfaced.
 */
export class ElearningAppRequestError extends Error {
  readonly status: number
  readonly code: string

  constructor(status: number, code = 'request_failed') {
    super('request_failed')
    this.name = 'ElearningAppRequestError'
    this.status = status
    this.code = code
  }
}

async function readFailureCode(response: Response): Promise<string> {
  try {
    const payload: unknown = await response.json()
    if (payload && typeof payload === 'object' && !Array.isArray(payload)
      && (payload as Record<string, unknown>).error === 'ORG_CONTEXT_REQUIRED') {
      return 'ORG_CONTEXT_REQUIRED'
    }
  } catch { /* Non-JSON error bodies stay opaque. */ }
  return 'request_failed'
}

const DINGTALK_KEYS = ['assignment', 'reminder', 'retake', 'completion', 'overdue', 'exception'] as const
export type OnboardingDingTalk = Record<typeof DINGTALK_KEYS[number], boolean>

function isOnboardingDingTalk(value: unknown): value is OnboardingDingTalk {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const row = value as Record<string, unknown>
  return Object.keys(row).length === DINGTALK_KEYS.length
    && DINGTALK_KEYS.every(key => Object.hasOwn(row, key) && typeof row[key] === 'boolean')
}

export interface ElearningAppInstallation {
  status: 'not-installed' | 'inactive' | 'active'
  notificationsEnabled: boolean
  canManage: boolean
  onboardingDingTalk?: OnboardingDingTalk
  configurationVersion?: string
}

function isConfigurationVersion(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

export function parseElearningAppInstallation(value: unknown): ElearningAppInstallation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('invalid_response')
  }
  const row = value as Record<string, unknown>
  const hasSettings = Object.hasOwn(row, 'onboardingDingTalk')
  const hasVersion = Object.hasOwn(row, 'configurationVersion')
  if (Object.keys(row).length !== 3 + Number(hasSettings) + Number(hasVersion)
    || !Object.hasOwn(row, 'status') || !Object.hasOwn(row, 'notificationsEnabled')
    || !Object.hasOwn(row, 'canManage') || typeof row.canManage !== 'boolean'
    || !['not-installed', 'inactive', 'active'].includes(row.status as string)
    || typeof row.notificationsEnabled !== 'boolean') {
    throw new Error('invalid_response')
  }
  const state: ElearningAppInstallation = {
    status: row.status as ElearningAppInstallation['status'], notificationsEnabled: row.notificationsEnabled, canManage: row.canManage,
  }
  if (hasSettings) {
    if (!row.canManage || !isOnboardingDingTalk(row.onboardingDingTalk)) throw new Error('invalid_response')
    state.onboardingDingTalk = row.onboardingDingTalk
  }
  if (hasVersion) {
    if (!state.canManage || state.status === 'not-installed' || !isConfigurationVersion(row.configurationVersion)) {
      throw new Error('invalid_response')
    }
    state.configurationVersion = row.configurationVersion
  }
  return state
}

async function request(
  method: 'GET' | 'POST' | 'PUT',
  body?: object,
  send: typeof apiFetch = apiFetch,
): Promise<ElearningAppInstallation> {
  let response: Response
  try {
    response = await send('/api/elearning-app/installation', {
      method,
      cache: 'no-store',
      headers: { Prefer: 'include="onboardingDingTalk"' },
      ...(body ? { body: JSON.stringify(body) } : {}),
    })
  } catch {
    throw new ElearningAppRequestError(0)
  }
  if (!response.ok) throw new ElearningAppRequestError(response.status, await readFailureCode(response))
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new Error('invalid_response')
  }
  return parseElearningAppInstallation(payload)
}

export const getElearningAppInstallation = (send: typeof apiFetch = apiFetch) => request('GET', undefined, send)
export const installElearningApp = (send: typeof apiFetch = apiFetch) => request('POST', {}, send)
export function updateElearningAppInstallation(
  enabled: boolean,
  notificationsEnabled: boolean,
  send: typeof apiFetch = apiFetch,
  onboardingDingTalk?: OnboardingDingTalk,
  expectedVersion?: string,
) {
  if (typeof enabled !== 'boolean' || typeof notificationsEnabled !== 'boolean'
    || (expectedVersion !== undefined && !isConfigurationVersion(expectedVersion))
    || (onboardingDingTalk !== undefined && !isOnboardingDingTalk(onboardingDingTalk))) {
    throw new Error('invalid_input')
  }
  return request('PUT', { enabled, notificationsEnabled, onboardingDingTalk, expectedVersion }, send)
}

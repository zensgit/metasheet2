/**
 * Read and write the session organization's enterprise profile.
 *
 * GET and PUT /api/admin/org-profile. The organization is the one in the
 * session; the body is only `name`, `shortName` and `expectedVersion`.
 * `shortName` is null when the field is left blank. Neither call adds a query
 * string: any query key is rejected by the server.
 *
 * Answers use the platform wrapper: `{ ok: true, data }` and
 * `{ ok: false, error: { code, message, details } }`. The server's text rule
 * decides whether a name is stored. This module only trims, rejects an empty
 * full name, and counts Unicode code points. A 400 reason is returned as given
 * so the page can show it on the matching field.
 */
import { apiFetch } from '../utils/api'

export const ORG_PROFILE_ADMIN_PATH = '/api/admin/org-profile'

/** Code points, matching the server cap. The server answer is the one that counts. */
export const ORG_PROFILE_NAME_MAX_CODE_POINTS = 60
export const ORG_PROFILE_SHORT_NAME_MAX_CODE_POINTS = 12

export type OrgProfileRecord = {
  orgId: string
  name: string | null
  shortName: string | null
  version: number
  suggestedName: string | null
}

export type OrgProfileSaved = {
  orgId: string
  name: string
  shortName: string | null
  version: number
}

export type OrgProfileClientIssue = {
  field: 'name' | 'shortName'
  reason: 'empty' | 'too_long'
}

export type OrgProfileFailure =
  | { kind: 'unauthenticated' }
  | { kind: 'forbidden' }
  | { kind: 'session_org_required' }
  | { kind: 'version_conflict' }
  | { kind: 'invalid'; field: string; reason: string }
  | { kind: 'unavailable' }
  | { kind: 'network' }

export type LoadOrgProfileResult =
  | { ok: true; profile: OrgProfileRecord }
  | { ok: false; failure: OrgProfileFailure }

export type SaveOrgProfileResult =
  | { ok: true; saved: OrgProfileSaved }
  | { ok: false; failure: OrgProfileFailure }

export type OrgProfileWriteInput = {
  name: string
  shortName: string | null
  expectedVersion: number
}

function codePointLength(value: string): number {
  return Array.from(value).length
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0
}

/** Trim, require a full name, and cap both fields by code point. Blank short name is allowed. */
export function orgProfileClientIssues(name: string, shortName: string | null): OrgProfileClientIssue[] {
  const issues: OrgProfileClientIssue[] = []
  const trimmedName = name.trim()
  const trimmedShort = shortName === null ? '' : shortName.trim()
  if (trimmedName.length === 0) issues.push({ field: 'name', reason: 'empty' })
  else if (codePointLength(trimmedName) > ORG_PROFILE_NAME_MAX_CODE_POINTS) issues.push({ field: 'name', reason: 'too_long' })
  if (codePointLength(trimmedShort) > ORG_PROFILE_SHORT_NAME_MAX_CODE_POINTS) issues.push({ field: 'shortName', reason: 'too_long' })
  return issues
}

function errorOf(payload: unknown): { code: string; field: string; reason: string } {
  if (!payload || typeof payload !== 'object') return { code: '', field: '', reason: '' }
  const error = (payload as { error?: unknown }).error
  if (!error || typeof error !== 'object') return { code: '', field: '', reason: '' }
  const record = error as { code?: unknown; details?: unknown }
  const code = typeof record.code === 'string' ? record.code : ''
  const details = record.details
  if (!details || typeof details !== 'object') return { code, field: '', reason: '' }
  const detailRecord = details as { field?: unknown; reason?: unknown }
  return {
    code,
    field: typeof detailRecord.field === 'string' ? detailRecord.field : '',
    reason: typeof detailRecord.reason === 'string' ? detailRecord.reason : '',
  }
}

function failureOf(status: number, payload: unknown): OrgProfileFailure {
  const error = errorOf(payload)
  if (status === 401 || error.code === 'UNAUTHENTICATED') return { kind: 'unauthenticated' }
  if (status === 403) return { kind: 'forbidden' }
  if (status === 409 && error.code === 'SESSION_ORG_REQUIRED') return { kind: 'session_org_required' }
  if (status === 409 && error.code === 'ORG_PROFILE_VERSION_CONFLICT') return { kind: 'version_conflict' }
  if (status === 400) return { kind: 'invalid', field: error.field, reason: error.reason }
  return { kind: 'unavailable' }
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json()
  } catch {
    return null
  }
}

function dataOf(payload: unknown): unknown {
  if (!payload || typeof payload !== 'object') return null
  const root = payload as { ok?: unknown; data?: unknown }
  if (root.ok !== true) return null
  return root.data ?? null
}

function profileOf(payload: unknown): OrgProfileRecord | null {
  const data = dataOf(payload)
  if (!data || typeof data !== 'object') return null
  const row = data as Record<string, unknown>
  if (typeof row.orgId !== 'string' || row.orgId.trim() === '') return null
  if (!isStringOrNull(row.name) || !isStringOrNull(row.shortName) || !isStringOrNull(row.suggestedName)) return null
  if (!isVersion(row.version)) return null
  return {
    orgId: row.orgId,
    name: row.name,
    shortName: row.shortName,
    version: row.version,
    suggestedName: row.suggestedName,
  }
}

function savedOf(payload: unknown): OrgProfileSaved | null {
  const data = dataOf(payload)
  if (!data || typeof data !== 'object') return null
  const row = data as Record<string, unknown>
  if (typeof row.orgId !== 'string' || row.orgId.trim() === '') return null
  if (typeof row.name !== 'string' || row.name.trim() === '') return null
  if (!(row.shortName === null || (typeof row.shortName === 'string' && row.shortName.trim() !== ''))) return null
  if (!isVersion(row.version)) return null
  return {
    orgId: row.orgId,
    name: row.name,
    shortName: row.shortName,
    version: row.version,
  }
}

export async function loadOrgProfile(): Promise<LoadOrgProfileResult> {
  let response: Response
  try {
    response = await apiFetch(ORG_PROFILE_ADMIN_PATH, { suppressUnauthorizedRedirect: true })
  } catch {
    return { ok: false, failure: { kind: 'network' } }
  }
  const payload = await readJson(response)
  if (!response.ok) return { ok: false, failure: failureOf(response.status, payload) }
  const profile = profileOf(payload)
  if (!profile) return { ok: false, failure: { kind: 'unavailable' } }
  return { ok: true, profile }
}

export async function saveOrgProfile(input: OrgProfileWriteInput): Promise<SaveOrgProfileResult> {
  const issues = orgProfileClientIssues(input.name, input.shortName)
  if (issues.length > 0) {
    const issue = issues[0]
    return { ok: false, failure: { kind: 'invalid', field: issue.field, reason: issue.reason } }
  }
  const trimmedShort = input.shortName === null ? '' : input.shortName.trim()
  const payload = {
    name: input.name.trim(),
    shortName: trimmedShort.length === 0 ? null : trimmedShort,
    expectedVersion: input.expectedVersion,
  }
  let response: Response
  try {
    response = await apiFetch(ORG_PROFILE_ADMIN_PATH, {
      method: 'PUT',
      body: JSON.stringify(payload),
      suppressUnauthorizedRedirect: true,
    })
  } catch {
    return { ok: false, failure: { kind: 'network' } }
  }
  const body = await readJson(response)
  if (!response.ok) return { ok: false, failure: failureOf(response.status, body) }
  const saved = savedOf(body)
  if (!saved) return { ok: false, failure: { kind: 'unavailable' } }
  return { ok: true, saved }
}

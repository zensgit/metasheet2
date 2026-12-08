/**
 * Read and write the session organization's enterprise profile.
 *
 * GET and PUT /api/admin/org-profile. The organization is the one in the
 * session; this module does not know which session loaded the draft. The page
 * binds the draft and decides whether a response still belongs to that session.
 * The body is only `name`, `shortName` and `expectedVersion`. `shortName` is
 * null when the field is left blank. Neither call adds a query string.
 *
 * Text is trimmed, then Unicode NFC, then measured in code points. That is the
 * same order the server uses. The value sent is the normalized text. The
 * server answer is still the one that is stored.
 */
import { apiFetch } from '../utils/api'
import { orgLogoDataUrl } from '../utils/orgLogo'

export const ORG_PROFILE_ADMIN_PATH = '/api/admin/org-profile'

/** Code points, matching the server cap. The server answer is the one that counts. */
export const ORG_PROFILE_NAME_MAX_CODE_POINTS = 60
export const ORG_PROFILE_SHORT_NAME_MAX_CODE_POINTS = 12

/** Inclusive upper bound on a stored or expected version. Matches the server. */
const ORG_PROFILE_MAX_VERSION = 2147483647

export type OrgProfileRecord = {
  orgId: string
  logo: string | null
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

const REASON_TEXT = new Map<string, { zh: string; en: string }>([
  ['not_string', { zh: '请填写文字', en: 'Enter text' }],
  ['invalid_unicode', { zh: '包含无法保存的字符', en: 'Contains a character that cannot be saved' }],
  ['newline', { zh: '不能包含换行', en: 'Line breaks are not allowed' }],
  ['control_character', { zh: '不能包含控制字符', en: 'Control characters are not allowed' }],
  ['bidi_control', { zh: '不能包含方向控制符', en: 'Direction controls are not allowed' }],
  ['zero_width', { zh: '不能包含不可见字符', en: 'Invisible characters are not allowed' }],
  ['blank_character', { zh: '不能包含不显示的字符', en: 'Blank characters are not allowed' }],
  ['empty', { zh: '不能为空', en: 'This value cannot be empty' }],
  ['too_long', { zh: '超出允许的长度', en: 'This value is too long' }],
  ['combining_marks', { zh: '叠加符号过多', en: 'Too many combining marks' }],
  ['no_letter_or_number', { zh: '须至少包含一个字母或数字', en: 'Include at least one letter or number' }],
  ['mixed_script', { zh: '不能混用拉丁、希腊和西里尔字母', en: 'Do not mix Latin, Greek, and Cyrillic letters' }],
  ['not_version', { zh: '版本已失效，请重新载入', en: 'This version is no longer valid. Reload and try again.' }],
  ['required', { zh: '缺少这一项', en: 'This field is required' }],
  ['not_object', { zh: '请求格式不正确', en: 'The request is not valid' }],
])

function codePointLength(value: string): number {
  return Array.from(value).length
}

/** Trim, then NFC. Length and the write body both use this value. */
export function normalizeOrgProfileField(value: string): string {
  return value.trim().normalize('NFC')
}

export function preparedOrgProfileWrite(name: string, shortName: string | null): { name: string; shortName: string | null } {
  const normalizedName = normalizeOrgProfileField(name)
  const normalizedShort = shortName === null ? '' : normalizeOrgProfileField(shortName)
  return {
    name: normalizedName,
    shortName: normalizedShort.length === 0 ? null : normalizedShort,
  }
}

/** Trim, NFC, require a full name, and cap both fields by code point. Blank short name is allowed. */
export function orgProfileClientIssues(name: string, shortName: string | null): OrgProfileClientIssue[] {
  const issues: OrgProfileClientIssue[] = []
  const prepared = preparedOrgProfileWrite(name, shortName)
  if (prepared.name.length === 0) issues.push({ field: 'name', reason: 'empty' })
  else if (codePointLength(prepared.name) > ORG_PROFILE_NAME_MAX_CODE_POINTS) issues.push({ field: 'name', reason: 'too_long' })
  if (prepared.shortName !== null && codePointLength(prepared.shortName) > ORG_PROFILE_SHORT_NAME_MAX_CODE_POINTS) {
    issues.push({ field: 'shortName', reason: 'too_long' })
  }
  return issues
}

/**
 * Copy for one server reason. Lookup is a Map, so a reason of `constructor`
 * (or any other unknown string) cannot read a prototype property.
 */
export function orgProfileIssueText(field: 'name' | 'shortName' | 'form', reason: string, zh: boolean): string {
  if (field === 'name' && reason === 'empty') return zh ? '请填写企业全称' : 'Enter the full enterprise name'
  if (field === 'shortName' && reason === 'empty') return zh ? '企业简称不能为空' : 'The short name cannot be empty'
  if ((field === 'name' || field === 'shortName') && reason === 'too_long') {
    const max = field === 'name' ? ORG_PROFILE_NAME_MAX_CODE_POINTS : ORG_PROFILE_SHORT_NAME_MAX_CODE_POINTS
    if (field === 'name') return zh ? `企业全称最多 ${max} 个字符` : `The full name is at most ${max} characters`
    return zh ? `企业简称最多 ${max} 个字符` : `The short name is at most ${max} characters`
  }
  const known = REASON_TEXT.get(reason)
  if (known) return zh ? known.zh : known.en
  if (field === 'form') return zh ? '企业信息未能保存，请检查后重试' : 'The enterprise profile could not be saved. Check it and try again.'
  return zh ? '未能保存，请修改后重试' : 'This value was not accepted. Change it and try again.'
}

function ownString(record: object, key: string): string {
  if (!Object.prototype.hasOwnProperty.call(record, key)) return ''
  const value = (record as Record<string, unknown>)[key]
  return typeof value === 'string' ? value : ''
}

function errorOf(payload: unknown): { code: string; field: string; reason: string } {
  if (!payload || typeof payload !== 'object') return { code: '', field: '', reason: '' }
  const error = (payload as { error?: unknown }).error
  if (!error || typeof error !== 'object') return { code: '', field: '', reason: '' }
  const code = ownString(error, 'code')
  // Only ORG_PROFILE_INVALID carries a field reason. Any other 400 must not
  // surface details.field / details.reason, including values inherited from
  // the prototype.
  if (code !== 'ORG_PROFILE_INVALID') return { code, field: '', reason: '' }
  const details = (error as { details?: unknown }).details
  if (!details || typeof details !== 'object') return { code, field: '', reason: '' }
  return {
    code,
    field: ownString(details, 'field'),
    reason: ownString(details, 'reason'),
  }
}

function failureOf(status: number, payload: unknown): OrgProfileFailure {
  const error = errorOf(payload)
  if (status === 401 || error.code === 'UNAUTHENTICATED') return { kind: 'unauthenticated' }
  if (status === 403) return { kind: 'forbidden' }
  if (status === 409 && error.code === 'SESSION_ORG_REQUIRED') return { kind: 'session_org_required' }
  if (status === 409 && error.code === 'ORG_PROFILE_VERSION_CONFLICT') return { kind: 'version_conflict' }
  if (status === 400 && error.code === 'ORG_PROFILE_INVALID') return { kind: 'invalid', field: error.field, reason: error.reason }
  if (status === 400) return { kind: 'invalid', field: '', reason: '' }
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

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === 'string'
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0
}

/** Integer version inside 0..2147483647, optionally with a higher minimum. */
function isVersion(value: unknown, minimum: number): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= minimum
    && value <= ORG_PROFILE_MAX_VERSION
}

function profileOf(payload: unknown): OrgProfileRecord | null {
  const data = dataOf(payload)
  if (!data || typeof data !== 'object') return null
  const row = data as Record<string, unknown>
  if (typeof row.orgId !== 'string' || row.orgId.trim() === '') return null
  if (!isStringOrNull(row.suggestedName)) return null
  if (!isVersion(row.version, 0)) return null
  if (row.version === 0) {
    if (row.name !== null || row.shortName !== null) return null
  } else if (!isNonEmptyString(row.name) || !(row.shortName === null || isNonEmptyString(row.shortName))) {
    return null
  }
  return {
    orgId: row.orgId,
    logo: orgLogoDataUrl(row.logo),
    name: row.name as string | null,
    shortName: row.shortName as string | null,
    version: row.version,
    suggestedName: row.suggestedName,
  }
}

function savedOf(payload: unknown): OrgProfileSaved | null {
  const data = dataOf(payload)
  if (!data || typeof data !== 'object') return null
  const row = data as Record<string, unknown>
  if (typeof row.orgId !== 'string' || row.orgId.trim() === '') return null
  if (!isNonEmptyString(row.name)) return null
  if (!(row.shortName === null || isNonEmptyString(row.shortName))) return null
  if (!isVersion(row.version, 1)) return null
  return {
    orgId: row.orgId,
    name: row.name,
    shortName: row.shortName,
    version: row.version,
  }
}

export async function loadOrgProfile(assertSession?: (headers: Headers) => void): Promise<LoadOrgProfileResult> {
  let response: Response
  try {
    response = await apiFetch(ORG_PROFILE_ADMIN_PATH, { suppressUnauthorizedRedirect: true, assertSession })
  } catch {
    return { ok: false, failure: { kind: 'network' } }
  }
  const payload = await readJson(response)
  if (!response.ok) return { ok: false, failure: failureOf(response.status, payload) }
  const profile = profileOf(payload)
  if (!profile) return { ok: false, failure: { kind: 'unavailable' } }
  return { ok: true, profile }
}

type LogoResult =
  | { ok: true; orgId: string; version: number; logo: string | null }
  | { ok: false; failure: OrgProfileFailure }

/** The authenticated session determines the target on both upload and removal. */
export async function writeOrgLogo(
  logo: string | null,
  expectedVersion: number,
  assertSession: (headers: Headers) => void,
): Promise<LogoResult> {
  if (logo !== null && orgLogoDataUrl(logo) === null) {
    return { ok: false, failure: { kind: 'invalid', field: 'logo', reason: 'invalid_image' } }
  }
  const payload = logo === null ? { expectedVersion } : { expectedVersion, base64: logo.slice(logo.indexOf(',') + 1) }
  let response: Response
  try {
    response = await apiFetch(ORG_PROFILE_ADMIN_PATH + '/logo', {
      method: logo === null ? 'DELETE' : 'PUT',
      body: JSON.stringify(payload),
      suppressUnauthorizedRedirect: true,
      assertSession,
    })
  } catch {
    return { ok: false, failure: { kind: 'network' } }
  }
  const body = await readJson(response)
  if (!response.ok) return { ok: false, failure: failureOf(response.status, body) }
  const data = dataOf(body) as Record<string, unknown> | null
  if (!data || !isNonEmptyString(data.orgId) || !isVersion(data.version, 1)
    || (logo === null ? data.logo !== null : orgLogoDataUrl(data.logo) === null)) {
    return { ok: false, failure: { kind: 'unavailable' } }
  }
  return { ok: true, orgId: data.orgId, version: data.version, logo: data.logo as string | null }
}

export async function saveOrgProfile(input: OrgProfileWriteInput, assertSession?: (headers: Headers) => void): Promise<SaveOrgProfileResult> {
  const issues = orgProfileClientIssues(input.name, input.shortName)
  if (issues.length > 0) {
    const issue = issues[0]
    return { ok: false, failure: { kind: 'invalid', field: issue.field, reason: issue.reason } }
  }
  const prepared = preparedOrgProfileWrite(input.name, input.shortName)
  const payload = {
    name: prepared.name,
    shortName: prepared.shortName,
    expectedVersion: input.expectedVersion,
  }
  let response: Response
  try {
    response = await apiFetch(ORG_PROFILE_ADMIN_PATH, {
      method: 'PUT',
      assertSession,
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

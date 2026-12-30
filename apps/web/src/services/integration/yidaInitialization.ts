import { onAuthPrincipalChange, readAuthSessionSignature, readStoredToken, TOKEN_KEYS } from '../../composables/authPrincipal'
import { EXPLICIT_SESSION_ORG_KEY } from '../../utils/explicitSessionOrg'
import type { YidaOwnerDraft, YidaOwnerDraftInput } from './yidaOwner'
import { isYidaAction, membershipRefused, YIDA_MEMBERSHIP_REQUIRED, YIDA_ROLE_HEADERS, type YidaOwnerActivity } from './yidaOwnerActivity'

export interface YidaInitializationMaterial {
  readonly appKey: string
  readonly appSecret: string
  readonly systemToken: string
  readonly userId: string
}
export interface YidaInitializationInput {
  readonly commandId: string
  readonly expectedDraftVersion?: number
  readonly material: YidaInitializationMaterial
  readonly draft: YidaOwnerDraftInput
  readonly attestation: Readonly<{ kind: 'owner-reviewed-target'; reviewRef: string; organizationId?: string; executionIdentity: string }>
}
/** Issue #7066: the same request naming a saved connection instead of carrying material. The server resolves the
 * four values, the organization and the executor; the browser keeps only the review reference. */
export interface YidaInitializationConnectionInput {
  readonly commandId: string
  readonly expectedDraftVersion?: number
  readonly connectionId: string
  readonly draft: YidaOwnerDraftInput
  readonly attestation: Readonly<{ kind: 'owner-reviewed-target'; reviewRef: string }>
}
export interface YidaRotationInput {
  readonly commandId: string
  readonly targetRef: string
  readonly connectionId: string
  readonly expectedGeneration: number
  readonly executor: string
  readonly confirm: true
}
export interface YidaRotationResult {
  readonly commandId: string
  readonly targetRef: string
  readonly credentialGeneration: number
}
export interface YidaInitializationState {
  readonly commandId: string
  readonly status: 'ready' | 'initialized'
  /** Absent before initialization. An initialized reply without a generation means one. */
  readonly credentialGeneration?: number
  readonly credentialChangedAt?: string
  readonly credentialUnavailable?: true
  readonly draft: YidaOwnerDraft | null
  readonly canSend: false
  readonly tokenIssued: false
  readonly externalWriteAttempted: false
  /** Server's exact send switch, only on an owner-authorized reply; display only, never authority. */
  readonly sendEnabled: boolean
  /** Server's exact 测试连接 switch, same rule: display only; the server re-authorizes every probe. */
  readonly connectionTestEnabled: boolean
  /** Y2: server's exact multi-target switch, same rule: shows the target picker / sheet source only. */
  readonly multiTargetEnabled: boolean
  /** Server's exact form-field read switch (ADR addendum 2026-11-23), same rule: display only. */
  readonly formFieldsReadEnabled: boolean
  /** Issue #7066: the saved-connection picker/save switch, same absent-while-off rule: display only. */
  readonly savedConnectionsEnabled: boolean
  /** Issue #7066 (refresh and continue): the draft autosave/restore bit, same absent-while-off rule: display only. */
  readonly setupDraftsEnabled: boolean
  /** Owner status only. The server checks the switch and owner again on every change. */
  readonly credentialRotationEnabled: boolean
  /** Display hint on GET only. Activity has its own live admission, including read-only platform admins. */
  readonly ownerRoleEnabled?: true
}
/** Owner-run token-only connection test before initialization (ADR adr-yida-connection-test-20261028). */
export interface YidaConnectionTestForm {
  readonly appType: string
  readonly formUuid: string
  readonly systemToken: string
  readonly userId: string
}
export interface YidaConnectionTestCandidateRequest {
  readonly commandId: string
  readonly mode: 'candidate'
  readonly purpose?: 'add-connection'
  readonly material: Readonly<{ appKey: string; appSecret: string }>
  /** Only while the server reports formFieldsReadEnabled: read this form's component definitions once. */
  readonly form?: YidaConnectionTestForm
}
/** Issue #7066: test one more form of an application with a saved connection. No credential leaves the browser. */
export interface YidaConnectionTestSavedRequest {
  readonly commandId: string
  readonly mode: 'saved'
  readonly connectionId: string
  readonly form: Readonly<{ appType: string; formUuid: string }>
}
export type YidaConnectionTestRequest = YidaConnectionTestCandidateRequest | YidaConnectionTestSavedRequest
export type YidaConnectionTestOutcome = 'ok' | 'upstream_rejected' | 'unreachable' | 'timeout'
export type YidaFormReadOutcome = YidaConnectionTestOutcome | 'not_attempted'
export interface YidaFormFieldDefinition {
  readonly fieldId: string
  readonly label: string
  readonly componentName: string
  readonly parentId: string | null
  /** Only a positive declaration is authoritative. Absence leaves the decision to the reviewer. */
  readonly required?: true
  /** Option values of a choice field. Absent when the form's list could not be read with certainty. */
  readonly options?: readonly string[]
}
/** Issue #7062: why DingTalk refused the field read; values-free (category, HTTP status, DingTalk code identifiers). */
export type YidaFormReadRejectionCategory = 'permission_denied' | 'auth_failed' | 'invalid_request' | 'not_found'
  | 'throttled' | 'server_error' | 'unexpected_response'
export interface YidaFormReadRejection {
  readonly category: YidaFormReadRejectionCategory
  readonly httpStatus: number | null
  readonly code: string | null
  readonly subcode: string | null
}
export interface YidaConnectionTestResult {
  readonly commandId: string
  readonly mode: 'candidate' | 'saved'
  readonly outcome: YidaConnectionTestOutcome
  readonly tokenIssued: boolean
  readonly tokenRetained: false
  readonly externalWriteAttempted: false
  readonly canSend: false
  /** Present exactly when the request named a form. */
  readonly formRead?: Readonly<{ outcome: YidaFormReadOutcome; fields: readonly YidaFormFieldDefinition[]
    /** Only with outcome 'upstream_rejected', when the server reports it. */
    rejection?: YidaFormReadRejection }>
}
/** Issue #7066: one named connection of one YiDa application, as the browser sees it (never any credential). */
export interface YidaSavedConnection {
  readonly connectionId: string
  readonly name: string
  readonly appType: string
  /** Absent when the connection was saved without an organization (shown as 未提供). */
  readonly organizationId?: string
  readonly appKeyHint: string
  readonly executorHint: string
  readonly version: number
}

/** Issue #7066 (refresh and continue): the panel's unfinished inputs. A closed shape with no credential key at all. */
export interface YidaSetupDraftMappingRow {
  readonly source: string
  readonly target: string
  readonly control: string
  readonly optionsText: string
  readonly selection?: { readonly mode: 'raw' }
  readonly yidaRequired: boolean
}
export interface YidaSetupDraftContent {
  readonly appType: string
  readonly formUuid: string
  /** What was typed ('' for nothing). A draft may also lack the key (R-107 revision: the organization is optional). */
  readonly organizationId?: string
  /** A saved connection's id, or ''. Never its material. */
  readonly connectionId: string
  readonly mappingRows: readonly YidaSetupDraftMappingRow[]
  readonly rowsText: string
  readonly allocationMode: 'original' | 'equal_integer' | 'equal_decimal_exact'
  readonly allocationProjectsText: string
  readonly reviewRef: string
}
export interface YidaSetupDraft {
  readonly version: number
  readonly updatedAt: string
  /** The draft named a saved connection this tenant can no longer use; the server dropped it. */
  readonly connectionDropped: boolean
  readonly content: YidaSetupDraftContent
}
export interface YidaSetupDraftSaved { readonly version: number; readonly updatedAt: string }

const endpoint = '/api/integration/yida-owner-send/initialization'
// Issue #7066 (R87 rehearsal): saved connections are registered at the owner-send root, beside /initialization, not
// under it (packages/core-backend/src/routes/integration-yida-owner.ts). Draft and connection-test stay under endpoint.
const connectionsEndpoint = '/api/integration/yida-owner-send/connections'
const rotationEndpoint = '/api/integration/yida-owner-send/credential-rotation'
const activityEndpoint = '/api/integration/yida-owner-send/owner-activity'
const maximumBodyBytes = 1024 * 1024
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u
const ownerErrors = {
  UNAUTHORIZED: [401], NOT_FOUND: [404], YIDA_OWNER_HTTP_INPUT: [400, 413, 415], YIDA_OWNER_HTTP_REFRESH_REQUIRED: [409],
  YIDA_OWNER_HTTP_DENIED: [403], YIDA_OWNER_HTTP_UNAVAILABLE: [503],
  YIDA_INITIALIZATION_INPUT: [400], YIDA_INITIALIZATION_DENIED: [403], YIDA_INITIALIZATION_CONFLICT: [409],
  YIDA_INITIALIZATION_INACTIVE: [503], YIDA_INITIALIZATION_CANCELLED: [409], YIDA_INITIALIZATION_UNAVAILABLE: [503],
  YIDA_INITIALIZATION_ENCRYPTION_NOT_READY: [503], YIDA_INITIALIZATION_DISABLED: [403],
  // Issue #7066: a saved connection of another application / revoked, unknown or another tenant's.
  YIDA_INITIALIZATION_APP_MISMATCH: [409], YIDA_INITIALIZATION_CONNECTION_REVOKED: [409],
}
const activityErrorStatuses: Readonly<Record<string, readonly number[]>> = Object.freeze({
  ...ownerErrors, [YIDA_MEMBERSHIP_REQUIRED]: [403],
})
const rotationErrorStatuses: Readonly<Record<string, readonly number[]>> = Object.freeze({
  ...ownerErrors,
  YIDA_INITIALIZATION_TARGET_UNAVAILABLE: [409], YIDA_INITIALIZATION_GENERATION_CHANGED: [409],
  YIDA_INITIALIZATION_EXECUTOR_MISMATCH: [409], YIDA_INITIALIZATION_CONNECTION_TEST_REQUIRED: [409],
  YIDA_INITIALIZATION_ORGANIZATION_MISMATCH: [409], YIDA_INITIALIZATION_SAME_CREDENTIALS: [409],
  YIDA_INITIALIZATION_SENDING_IN_PROGRESS: [409], YIDA_INITIALIZATION_OPEN_AUTHORIZATIONS: [409],
  YIDA_INITIALIZATION_COMMAND_CONFLICT: [409],
})
const errorStatuses: Readonly<Record<string, readonly number[]>> = Object.freeze({
  ...ownerErrors,
  YIDA_INITIALIZATION_IDENTITY_ALTERED: [400], YIDA_INITIALIZATION_REQUIRED_FIELD: [409],
  YIDA_INITIALIZATION_FORM_READ_REQUIRED: [409], YIDA_INITIALIZATION_IMPORT_CREDENTIALS_CHANGED: [409],
  YIDA_CONNECTION_TEST_APP_MISMATCH: [409], YIDA_CONNECTION_TEST_CONNECTION_REVOKED: [409],
  YIDA_SAVED_CONNECTION_INPUT: [400], YIDA_SAVED_CONNECTION_DISABLED: [403], YIDA_SAVED_CONNECTION_DENIED: [403],
  YIDA_SAVED_CONNECTION_NOT_FOUND: [404], YIDA_SAVED_CONNECTION_CONFLICT: [409], YIDA_SAVED_CONNECTION_VERIFY_REQUIRED: [409],
  YIDA_SAVED_CONNECTION_ENCRYPTION_NOT_READY: [503], YIDA_SAVED_CONNECTION_UNAVAILABLE: [503],
  YIDA_SETUP_DRAFT_INPUT: [400], YIDA_SETUP_DRAFT_DISABLED: [403], YIDA_SETUP_DRAFT_DENIED: [403],
  YIDA_SETUP_DRAFT_REFRESH_REQUIRED: [409], YIDA_SETUP_DRAFT_CONFLICT: [409], YIDA_SETUP_DRAFT_UNAVAILABLE: [503],
  YIDA_CONNECTION_TEST_INPUT: [400], YIDA_CONNECTION_TEST_DISABLED: [403], YIDA_CONNECTION_TEST_DENIED: [403],
  YIDA_CONNECTION_TEST_CONFLICT: [409], YIDA_CONNECTION_TEST_CANCELLED: [409], YIDA_CONNECTION_TEST_THROTTLED: [429],
  YIDA_CONNECTION_TEST_INACTIVE: [503], YIDA_CONNECTION_TEST_UNAVAILABLE: [503],
})
const connectionTestOutcomes: readonly string[] = ['ok', 'upstream_rejected', 'unreachable', 'timeout']
export class YidaInitializationClientError extends Error {
  readonly code: string
  /** No definitive outcome, even if the server returned a recognized error code. */
  readonly replyLost: boolean
  readonly fieldIndex?: number
  constructor(code: string, replyLost = false, fieldIndex?: number) {
    super(code); this.name = 'YidaInitializationClientError'; this.code = code; this.replyLost = replyLost
    if (fieldIndex !== undefined) this.fieldIndex = fieldIndex
  }
}
type Row = Record<string, unknown>
function invalid(): never { throw new YidaInitializationClientError('YIDA_INITIALIZATION_RESPONSE_INVALID', true) }
function object(value: unknown, keys: readonly string[], optional: readonly string[] = []): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  const row = value as Row
  if (keys.some(key => !Object.prototype.hasOwnProperty.call(row, key)) || Object.keys(row).some(key => !keys.includes(key) && !optional.includes(key))) invalid()
  return row
}
function canonical(value: unknown): string {
  // eslint-disable-next-line no-control-regex -- reject ASCII control characters in identifiers
  if (typeof value !== 'string' || !value || value.length > 128 || value.trim() !== value || /[\u0000-\u001f\u007f]/u.test(value)) invalid()
  return value
}
function uuid(value: unknown): string { const result = canonical(value); if (!uuidPattern.test(result)) invalid(); return result }
// The server refuses appKey/appSecret/systemToken with surrounding whitespace or with a control (Cc),
// invisible format (Cf: zero-width, bidi, BOM) or lone surrogate (Cs) character anywhere, before any
// exchange or write (L4 seals the supplied bytes). This client sends only what it would accept and never trims
// or normalizes here; the panel trims a paste before calling it.
function credential(field: unknown, maximum: number): asserts field is string {
  if (typeof field !== 'string' || !field || field.length > maximum || field.trim() !== field
    || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(field)) invalid()
}
/** True when a pasted appKey/appSecret/systemToken still holds whitespace, a control character, an invisible
 * format character (zero-width, bidi, BOM) or a lone surrogate once its edges are trimmed: that text is not
 * the credential, so the panel does not send it and shows a hint. */
export function yidaCredentialHasInnerBlank(value: string): boolean { return /[\s\p{Cc}\p{Cf}\p{Cs}]/u.test(value.trim()) }
function draft(value: unknown): YidaOwnerDraft {
  const row = object(value, ['targetRef', 'operationId', 'status', 'identityKind', 'canSend', 'canApply', 'tokenIssued', 'externalWriteAttempted', 'rowCount', 'rows', 'reused'])
  if (row.status !== 'unverified' || row.identityKind !== 'local-unverified' || row.canSend !== false || row.canApply !== false
    || row.tokenIssued !== false || row.externalWriteAttempted !== false || !Array.isArray(row.rows)
    || row.rows.length < 1 || row.rows.length > 100 || row.rowCount !== row.rows.length || typeof row.reused !== 'boolean') invalid()
  const rows = row.rows.map((value, index) => {
    const member = object(value, ['rowKey', 'index'])
    if (member.index !== index) invalid()
    return Object.freeze({ rowKey: uuid(member.rowKey), index })
  })
  if (new Set(rows.map(member => member.rowKey)).size !== rows.length) invalid()
  return Object.freeze({ targetRef: uuid(row.targetRef), operationId: uuid(row.operationId), status: 'unverified', identityKind: 'local-unverified',
    canSend: false, canApply: false, tokenIssued: false, externalWriteAttempted: false, rowCount: rows.length, rows: Object.freeze(rows), reused: row.reused })
}
const stateKeys: readonly string[] = ['commandId', 'status', 'draft', 'canSend', 'tokenIssued', 'externalWriteAttempted', 'sendEnabled']
function state(value: unknown, expectedCommand: string | null, statusRead: boolean): YidaInitializationState {
  // The server sends connectionTestEnabled only while its switch is on (absent = off), so this
  // bundle also reads an older backend; the key set stays closed either way.
  const probeBit = !!value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'connectionTestEnabled')
  // Y2: multiTargetEnabled follows the same absent-while-off rule, and so does formFieldsReadEnabled.
  const has = (key: string) => !!value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, key)
  const multiBit = has('multiTargetEnabled'), formBit = has('formFieldsReadEnabled')
  // Issue #7066: the saved-connection picker bit, same absent-while-off rule.
  const savedBit = has('savedConnectionsEnabled'), draftBit = has('setupDraftsEnabled')
  const keys = [...stateKeys, ...(probeBit ? ['connectionTestEnabled'] : []), ...(multiBit ? ['multiTargetEnabled'] : []),
    ...(formBit ? ['formFieldsReadEnabled'] : []), ...(savedBit ? ['savedConnectionsEnabled'] : []), ...(draftBit ? ['setupDraftsEnabled'] : [])]
  const row = object(value, keys, ['credentialGeneration', 'credentialChangedAt', 'credentialUnavailable',
    ...(statusRead ? ['credentialRotationEnabled', 'ownerRoleEnabled'] : [])])
  const commandId = uuid(row.commandId)
  if (expectedCommand !== null && commandId !== expectedCommand) invalid()
  if (row.canSend !== false || row.tokenIssued !== false || row.externalWriteAttempted !== false || typeof row.sendEnabled !== 'boolean'
    || (row.status !== 'ready' && row.status !== 'initialized') || (row.status === 'ready') !== (row.draft === null)) invalid()
  if (probeBit && typeof row.connectionTestEnabled !== 'boolean') invalid()
  if (multiBit && typeof row.multiTargetEnabled !== 'boolean') invalid()
  if (formBit && typeof row.formFieldsReadEnabled !== 'boolean') invalid()
  if (savedBit && typeof row.savedConnectionsEnabled !== 'boolean') invalid()
  if (draftBit && typeof row.setupDraftsEnabled !== 'boolean') invalid()
  if (has('credentialRotationEnabled') && typeof row.credentialRotationEnabled !== 'boolean') invalid()
  if (has('ownerRoleEnabled') && row.ownerRoleEnabled !== true) invalid()
  const unavailable = has('credentialUnavailable')
  if (unavailable && (row.credentialUnavailable !== true || row.status !== 'initialized' || row.multiTargetEnabled !== true
    || has('credentialGeneration') || has('credentialChangedAt'))) invalid()
  let credentialGeneration = row.status === 'initialized' && !unavailable ? 1 : undefined
  if (has('credentialGeneration')) {
    const generation = row.credentialGeneration
    if (row.status !== 'initialized' || typeof generation !== 'number' || !Number.isInteger(generation)
      || generation < 1 || generation > 2147483647) invalid()
    credentialGeneration = generation
  }
  let credentialChangedAt: string | undefined
  if (has('credentialChangedAt')) {
    const changed = row.credentialChangedAt
    if (credentialGeneration === undefined || credentialGeneration === 1 || typeof changed !== 'string'
      || !isoPattern.test(changed) || !Number.isFinite(Date.parse(changed)) || new Date(changed).toISOString() !== changed) invalid()
    credentialChangedAt = changed
  }
  return Object.freeze({ commandId, status: row.status, draft: row.draft === null ? null : draft(row.draft),
    ...(unavailable ? { credentialUnavailable: true as const } : {}),
    ...(credentialGeneration === undefined ? {} : { credentialGeneration }),
    ...(credentialChangedAt === undefined ? {} : { credentialChangedAt }),
    canSend: false, tokenIssued: false, externalWriteAttempted: false, sendEnabled: row.sendEnabled,
    connectionTestEnabled: row.connectionTestEnabled === true, multiTargetEnabled: row.multiTargetEnabled === true,
    formFieldsReadEnabled: row.formFieldsReadEnabled === true, savedConnectionsEnabled: row.savedConnectionsEnabled === true,
    setupDraftsEnabled: row.setupDraftsEnabled === true,
    ...(row.ownerRoleEnabled === true ? { ownerRoleEnabled: true as const } : {}),
    credentialRotationEnabled: has('credentialRotationEnabled') && row.credentialRotationEnabled === true })
}
function ownerActivity(value: unknown): YidaOwnerActivity {
  const row = object(value, ['members', 'entries', 'isMember'])
  if (typeof row.isMember !== 'boolean' || !Array.isArray(row.members) || !Array.isArray(row.entries) || row.entries.length > 100) invalid()
  function displayName(value: unknown): string {
    if (typeof value !== 'string' || !value.trim() || Array.from(value).length > 128 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) invalid()
    return value
  }
  const entries = row.entries.map(item => {
    const { occurredAt, operatorName, action, form, started } = object(item, ['occurredAt', 'operatorName', 'action', 'form', 'started'])
    if (typeof occurredAt !== 'string' || !isoPattern.test(occurredAt) || !Number.isFinite(Date.parse(occurredAt))
      || new Date(occurredAt).toISOString() !== occurredAt || typeof started !== 'boolean' || !isYidaAction(action)
      || (form !== null && (typeof form !== 'string' || !/^表单 (?:[1-9]|1[0-6])$/u.test(form)))) invalid()
    return Object.freeze({ occurredAt, operatorName: operatorName === null ? null : displayName(operatorName), action, form, started })
  })
  return Object.freeze({ isMember: row.isMember, members: Object.freeze(row.members.map(displayName)), entries: Object.freeze(entries) })
}
function rotationInput(value: unknown): YidaRotationInput {
  try {
    const row = object(value, ['commandId', 'targetRef', 'connectionId', 'expectedGeneration', 'executor', 'confirm'])
    const { expectedGeneration, executor } = row
    if (row.confirm !== true || typeof expectedGeneration !== 'number' || !Number.isInteger(expectedGeneration)
      || expectedGeneration < 1 || expectedGeneration >= 2147483647) invalid()
    credential(executor, 128)
    return { commandId: uuid(row.commandId), targetRef: uuid(row.targetRef), connectionId: uuid(row.connectionId),
      expectedGeneration, executor, confirm: true }
  } catch { throw new YidaInitializationClientError('YIDA_INITIALIZATION_INPUT_INVALID') }
}
const formReadOutcomes: readonly string[] = [...connectionTestOutcomes, 'not_attempted']
const fieldIdPattern = /^[A-Za-z0-9_-]{1,128}$/u, componentPattern = /^[A-Za-z][A-Za-z0-9]{0,63}$/u
const rejectionCategories: readonly string[] = ['permission_denied', 'auth_failed', 'invalid_request', 'not_found',
  'throttled', 'server_error', 'unexpected_response']
const upstreamCodePattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u
const upstreamCodes = new Set<unknown>([
  'accessKeyNotMatch', '60011', 'Forbidden', 'Forbidden.AccessDenied', 'Forbidden.AccessDenied.AccessTokenPermissionDenied',
  'FORM_NOT_EXIST', 'invalidParameter.parameter.accessKeyNotMatch', 'InvalidAuthentication', 'InvalidParameter', 'InvalidParameter.SystemToken', 'MissingParameter',
  'NoPermission', 'resource.not.found', 'ServiceUnavailable', 'Throttling.Api', 'Throttling.User', 'user.invalid', 'user.no.permission',
])
function rejection(value: unknown): YidaFormReadRejection {
  const row = object(value, ['category', 'httpStatus', 'code', 'subcode'])
  if (typeof row.category !== 'string' || !rejectionCategories.includes(row.category)) invalid()
  if (row.httpStatus !== null && (typeof row.httpStatus !== 'number' || !Number.isInteger(row.httpStatus)
    || row.httpStatus < 100 || row.httpStatus > 599)) invalid()
  for (const key of ['code', 'subcode']) {
    const code = row[key]
    if (code !== null && (typeof code !== 'string' || !upstreamCodePattern.test(code))) invalid()
  }
  return Object.freeze({ category: row.category as YidaFormReadRejectionCategory, httpStatus: row.httpStatus as number | null,
    code: upstreamCodes.has(row.code) ? row.code as string : null,
    subcode: upstreamCodes.has(row.subcode) ? row.subcode as string : null })
}
const choiceComponents: readonly string[] = ['SelectField', 'RadioField', 'MultiSelectField', 'CheckboxField']
export function validYidaOption(value: unknown): value is string {
  return typeof value === 'string' && !!value && value.length <= 128 && value.trim() === value && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)
}
function fieldOptions(field: Row): readonly string[] {
  const list = field.options
  if (!Array.isArray(list) || list.length < 1 || list.length > 64 || !list.every(validYidaOption) || new Set(list).size !== list.length
    || field.parentId !== null || !choiceComponents.includes(field.componentName as string)) invalid()
  return Object.freeze([...list])
}
function formRead(value: unknown, pairOutcome: unknown): NonNullable<YidaConnectionTestResult['formRead']> {
  const withRejection = !!value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'rejection')
  const row = object(value, withRejection ? ['outcome', 'fields', 'rejection'] : ['outcome', 'fields'])
  if (typeof row.outcome !== 'string' || !formReadOutcomes.includes(row.outcome) || !Array.isArray(row.fields)
    || row.fields.length > 256 || (row.outcome !== 'ok' && row.fields.length !== 0)
    || (pairOutcome !== 'ok') !== (row.outcome === 'not_attempted')
    || (withRejection && row.outcome !== 'upstream_rejected')) invalid()
  const reason = withRejection ? rejection(row.rejection) : undefined
  const seen = new Set<string>()
  const fields = row.fields.map((item) => {
    const field = object(item, ['fieldId', 'label', 'componentName', 'parentId'], ['required', 'options'])
    if (Object.prototype.hasOwnProperty.call(field, 'required') && field.required !== true) invalid()
    if (typeof field.fieldId !== 'string' || !fieldIdPattern.test(field.fieldId) || seen.has(field.fieldId)
      || typeof field.componentName !== 'string' || !componentPattern.test(field.componentName)
      || typeof field.label !== 'string' || field.label.length > 256
      || (field.parentId !== null && (typeof field.parentId !== 'string' || !fieldIdPattern.test(field.parentId)))) invalid()
    seen.add(field.fieldId)
    return Object.freeze({ fieldId: field.fieldId, label: field.label, componentName: field.componentName, parentId: field.parentId as string | null,
      ...(field.required === true ? { required: true as const } : {}),
      ...(Object.prototype.hasOwnProperty.call(field, 'options') ? { options: fieldOptions(field) } : {}) })
  })
  return Object.freeze({ outcome: row.outcome as YidaFormReadOutcome, fields: Object.freeze(fields),
    ...(reason === undefined ? {} : { rejection: reason }) })
}
function connectionTestResult(value: unknown, expectedCommand: string | null, formRequested = false): YidaConnectionTestResult {
  const row = object(value, ['commandId', 'mode', 'outcome', 'tokenIssued', 'tokenRetained', 'externalWriteAttempted', 'canSend',
    ...(formRequested ? ['formRead'] : [])])
  const commandId = uuid(row.commandId)
  if (expectedCommand === null || commandId !== expectedCommand || (row.mode !== 'candidate' && row.mode !== 'saved')) invalid()
  if (typeof row.outcome !== 'string' || !connectionTestOutcomes.includes(row.outcome)) invalid()
  if (row.tokenIssued !== (row.outcome === 'ok')) invalid()
  if (row.tokenRetained !== false || row.externalWriteAttempted !== false || row.canSend !== false) invalid()
  return Object.freeze({ commandId, mode: row.mode as 'candidate' | 'saved', outcome: row.outcome as YidaConnectionTestOutcome,
    tokenIssued: row.outcome === 'ok', tokenRetained: false, externalWriteAttempted: false, canSend: false,
    ...(formRequested ? { formRead: formRead(row.formRead, row.outcome) } : {}) })
}
function connectionTestInput(value: unknown): YidaConnectionTestRequest {
  try {
    if (value && typeof value === 'object' && (value as Row).mode === 'saved') {
      // Issue #7066: no credential in this body at all — the server resolves the named connection.
      const row = object(value, ['commandId', 'mode', 'connectionId', 'form'])
      const form = object(row.form, ['appType', 'formUuid'])
      if (typeof form.appType !== 'string' || !fieldIdPattern.test(form.appType)
        || typeof form.formUuid !== 'string' || !fieldIdPattern.test(form.formUuid)) invalid()
      return JSON.parse(JSON.stringify({ commandId: uuid(row.commandId), mode: 'saved', connectionId: uuid(row.connectionId),
        form: { appType: form.appType, formUuid: form.formUuid } })) as YidaConnectionTestSavedRequest
    }
    const withForm = !!value && typeof value === 'object' && Object.prototype.hasOwnProperty.call(value, 'form')
    const row = object(value, withForm ? ['commandId', 'mode', 'material', 'form'] : ['commandId', 'mode', 'material'], ['purpose'])
    const addConnection = Object.prototype.hasOwnProperty.call(row, 'purpose')
    if (addConnection && (row.purpose !== 'add-connection' || !withForm)) invalid()
    const material = object(row.material, ['appKey', 'appSecret'])
    if (row.mode !== 'candidate') invalid()
    for (const key of ['appKey', 'appSecret']) credential(material[key], 4096)
    let form: YidaConnectionTestForm | undefined
    if (withForm) {
      const target = object(row.form, ['appType', 'formUuid', 'systemToken', 'userId'])
      if (typeof target.appType !== 'string' || !fieldIdPattern.test(target.appType)
        || typeof target.formUuid !== 'string' || !fieldIdPattern.test(target.formUuid)) invalid()
      credential(target.systemToken, 4096)
      form = { appType: target.appType, formUuid: target.formUuid, systemToken: target.systemToken as string, userId: canonical(target.userId) }
    }
    // Detach, never trim or normalize: the server tests exactly these bytes.
    return JSON.parse(JSON.stringify({ commandId: uuid(row.commandId), mode: 'candidate',
      material: { appKey: material.appKey, appSecret: material.appSecret }, ...(form ? { form } : {}),
      ...(addConnection ? { purpose: 'add-connection' } : {}) })) as YidaConnectionTestRequest
  } catch { throw new YidaInitializationClientError('YIDA_INITIALIZATION_INPUT_INVALID') }
}
/** Saved-connection helpers (issue #7066). A reply may carry the id, the name and masked hints only. */
function connectionMaterial(value: unknown): YidaInitializationMaterial {
  const material = object(value, ['appKey', 'appSecret', 'systemToken', 'userId'])
  for (const key of ['appKey', 'appSecret', 'systemToken']) credential(material[key], 4096)
  if (typeof material.userId !== 'string' || !material.userId.trim() || material.userId.trim() !== material.userId
    || material.userId.length > 128) invalid()
  return { appKey: material.appKey as string, appSecret: material.appSecret as string,
    systemToken: material.systemToken as string, userId: material.userId }
}
export interface YidaSavedConnectionSaveInput {
  readonly name: string
  readonly appType: string
  /** R-107 revision: optional; omit the key when no organization was entered (never '' or a default). */
  readonly organizationId?: string
  readonly material: YidaInitializationMaterial
}
export interface YidaInitializedConnectionInput {
  readonly commandId: string
  readonly name: string
  readonly confirm: true
}
export function validYidaConnectionName(name: unknown): name is string {
  return typeof name === 'string' && !!name && Array.from(name).length <= 64 && name.trim() === name
    && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(name)
}
function initializedConnectionInput(value: unknown): YidaInitializedConnectionInput {
  try {
    const row = object(value, ['commandId', 'name', 'confirm'])
    if (!validYidaConnectionName(row.name) || row.confirm !== true) invalid()
    return { commandId: uuid(row.commandId), name: row.name, confirm: true }
  } catch { throw new YidaInitializationClientError('YIDA_INITIALIZATION_INPUT_INVALID') }
}
function connectionSaveInput(value: unknown): YidaSavedConnectionSaveInput {
  try {
    const row = object(value, ['name', 'appType', 'material'], ['organizationId'])
    if (!validYidaConnectionName(row.name)) invalid()
    if (typeof row.appType !== 'string' || !fieldIdPattern.test(row.appType)) invalid()
    const organization = Object.prototype.hasOwnProperty.call(row, 'organizationId') ? { organizationId: canonical(row.organizationId) } : {}
    return JSON.parse(JSON.stringify({ name: row.name, appType: row.appType, ...organization,
      material: connectionMaterial(row.material) })) as YidaSavedConnectionSaveInput
  } catch { throw new YidaInitializationClientError('YIDA_INITIALIZATION_INPUT_INVALID') }
}
function savedConnection(value: unknown): YidaSavedConnection {
  // A connection saved without an organization has no organizationId key; null or '' is a broken reply.
  const row = object(value, ['connectionId', 'name', 'appType', 'appKeyHint', 'executorHint', 'version'], ['organizationId'])
  if (!validYidaConnectionName(row.name)
    || typeof row.appType !== 'string' || !fieldIdPattern.test(row.appType)
    || typeof row.appKeyHint !== 'string' || !row.appKeyHint || row.appKeyHint.length > 32
    || typeof row.executorHint !== 'string' || !row.executorHint || row.executorHint.length > 32
    || !Number.isSafeInteger(row.version) || (row.version as number) < 1) invalid()
  return Object.freeze({ connectionId: uuid(row.connectionId), name: row.name, appType: row.appType,
    ...(Object.prototype.hasOwnProperty.call(row, 'organizationId') ? { organizationId: canonical(row.organizationId) } : {}),
    appKeyHint: row.appKeyHint, executorHint: row.executorHint, version: row.version as number })
}
function connectionList(value: unknown): readonly YidaSavedConnection[] {
  try {
    const row = object(value, ['connections'])
    if (!Array.isArray(row.connections) || row.connections.length > 100) invalid()
    const connections = row.connections.map(savedConnection)
    if (new Set(connections.map(connection => connection.connectionId)).size !== connections.length) invalid()
    return Object.freeze(connections)
  } catch { throw new YidaInitializationClientError('YIDA_INITIALIZATION_RESPONSE_INVALID') }
}
// Issue #7066 (refresh and continue). The same closed shape in both directions: what is sent and what comes back.
const draftContentKeys = ['appType', 'formUuid', 'organizationId', 'connectionId', 'mappingRows', 'rowsText', 'allocationMode',
  'allocationProjectsText', 'reviewRef']
const draftAllocationModes: readonly string[] = ['original', 'equal_integer', 'equal_decimal_exact']
function draftLine(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || Array.from(value).length > maximum || /[\p{Cc}\p{Cs}]/u.test(value)) invalid()
  return value
}
function draftText(value: unknown, maximumBytes: number): string {
  if (typeof value !== 'string' || new TextEncoder().encode(value).length > maximumBytes
    // eslint-disable-next-line no-control-regex -- permit tabs and newlines only in multiline draft text
    || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\p{Cs}]/u.test(value)) invalid()
  return value
}
export function yidaSetupDraftContent(value: unknown): YidaSetupDraftContent {
  // Still closed (no other key); only organizationId may be absent.
  const row = object(value, draftContentKeys.filter(key => key !== 'organizationId'), ['organizationId'])
  if (!Array.isArray(row.mappingRows) || row.mappingRows.length > 64 || typeof row.allocationMode !== 'string'
    || !draftAllocationModes.includes(row.allocationMode)) invalid()
  const mappingRows = row.mappingRows.map((item) => {
    const entry = object(item, ['source', 'target', 'control', 'optionsText', 'yidaRequired'], ['selection'])
    if (typeof entry.control !== 'string' || (entry.control !== 'multiSelect' && !/^[a-z][a-z_]{0,31}$/u.test(entry.control))
      || typeof entry.yidaRequired !== 'boolean') invalid()
    const raw = Object.prototype.hasOwnProperty.call(entry, 'selection')
    if (raw && (!['select', 'radio', 'multiSelect', 'checkbox'].includes(entry.control)
      || object(entry.selection, ['mode']).mode !== 'raw')) invalid()
    return Object.freeze({ source: draftLine(entry.source, 64), target: draftLine(entry.target, 128), control: entry.control,
      optionsText: draftText(entry.optionsText, 8 * 1024), yidaRequired: entry.yidaRequired,
      ...(raw ? { selection: Object.freeze({ mode: 'raw' as const }) } : {}) })
  })
  return Object.freeze({ appType: draftLine(row.appType, 128), formUuid: draftLine(row.formUuid, 128),
    ...(Object.prototype.hasOwnProperty.call(row, 'organizationId') ? { organizationId: draftLine(row.organizationId, 128) } : {}),
    connectionId: row.connectionId === '' ? '' : uuid(row.connectionId),
    mappingRows: Object.freeze(mappingRows), rowsText: draftText(row.rowsText, 128 * 1024),
    allocationMode: row.allocationMode as YidaSetupDraftContent['allocationMode'],
    allocationProjectsText: draftText(row.allocationProjectsText, 64 * 1024), reviewRef: draftLine(row.reviewRef, 128) })
}
const isoPattern = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u
function draftView(value: unknown, expectedCommand: string): YidaSetupDraft | null {
  const row = object(value, ['commandId', 'draft'])
  if (uuid(row.commandId) !== expectedCommand) invalid()
  if (row.draft === null) return null
  const draft = object(row.draft, ['version', 'updatedAt', 'connectionDropped', 'content'])
  if (!Number.isSafeInteger(draft.version) || (draft.version as number) < 1 || (draft.version as number) > 2147483647
    || typeof draft.updatedAt !== 'string'
    || !isoPattern.test(draft.updatedAt) || typeof draft.connectionDropped !== 'boolean') invalid()
  return Object.freeze({ version: draft.version as number, updatedAt: draft.updatedAt, connectionDropped: draft.connectionDropped,
    content: yidaSetupDraftContent(draft.content) })
}
function observedDraft(row: Row) {
  if (!Object.hasOwn(row, 'expectedDraftVersion')) return {}
  const version = row.expectedDraftVersion
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0 || version > 2147483647) invalid()
  return { expectedDraftVersion: version }
}
function connectionInput(value: YidaInitializationConnectionInput): YidaInitializationConnectionInput {
  try {
    const row = object(value, ['commandId', 'connectionId', 'draft', 'attestation'], ['expectedDraftVersion'])
    const reviewed = object(row.attestation, ['kind', 'reviewRef'])
    if (reviewed.kind !== 'owner-reviewed-target') invalid()
    const fixedDraft = object(row.draft, ['config', 'rowsText', 'allocation'])
    if (typeof fixedDraft.rowsText !== 'string' || new TextEncoder().encode(fixedDraft.rowsText).length > 128 * 1024) invalid()
    const config = fixedDraft.config as Row | null
    if (!config || config.version !== 2 || config.intent !== 'create') invalid()
    const text = JSON.stringify({ commandId: uuid(row.commandId), ...observedDraft(row), connectionId: uuid(row.connectionId), draft: fixedDraft,
      attestation: { kind: 'owner-reviewed-target', reviewRef: canonical(reviewed.reviewRef) } })
    if (new TextEncoder().encode(text).length > maximumBodyBytes) invalid()
    return JSON.parse(text) as YidaInitializationConnectionInput
  } catch { throw new YidaInitializationClientError('YIDA_INITIALIZATION_INPUT_INVALID') }
}
function input(value: unknown): YidaInitializationInput {
  try {
    const row = object(value, ['commandId', 'material', 'draft', 'attestation'], ['expectedDraftVersion'])
    const material = object(row.material, ['appKey', 'appSecret', 'systemToken', 'userId'])
    for (const key of ['appKey', 'appSecret', 'systemToken']) credential(material[key], 4096)
    // userId keeps its own rule: it must equal executionIdentity, whose canonical() check refuses padding.
    if (typeof material.userId !== 'string' || !material.userId.trim() || material.userId.length > 128) invalid()
    const reviewed = object(row.attestation, ['kind', 'reviewRef', 'executionIdentity'], ['organizationId'])
    if (reviewed.kind !== 'owner-reviewed-target' || reviewed.executionIdentity !== material.userId) invalid()
    // R-107 revision: organizationId is optional. Absent = omitted (the panel drops the key for a blank input); a
    // supplied value must be canonical, so null, '', blank, padded or over-long text never leaves the browser.
    const organizationId = Object.prototype.hasOwnProperty.call(reviewed, 'organizationId') ? canonical(reviewed.organizationId) : undefined
    const fixedDraft = object(row.draft, ['config', 'rowsText', 'allocation'])
    if (typeof fixedDraft.rowsText !== 'string' || new TextEncoder().encode(fixedDraft.rowsText).length > 128 * 1024) invalid()
    const config = fixedDraft.config as Row | null
    if (!config || config.version !== 2 || config.intent !== 'create') invalid()
    const result = { commandId: uuid(row.commandId), material: { appKey: material.appKey, appSecret: material.appSecret, systemToken: material.systemToken, userId: material.userId },
      ...observedDraft(row), draft: fixedDraft, attestation: { kind: 'owner-reviewed-target', reviewRef: canonical(reviewed.reviewRef),
        ...(organizationId === undefined ? {} : { organizationId }), executionIdentity: canonical(reviewed.executionIdentity) } }
    const text = JSON.stringify(result)
    if (new TextEncoder().encode(text).length > maximumBodyBytes) invalid()
    // Detach, but never trim/normalize any material string. The host replays the actual draft.
    return JSON.parse(text) as YidaInitializationInput
  } catch { throw new YidaInitializationClientError('YIDA_INITIALIZATION_INPUT_INVALID') }
}

/** Independent local management path, not a sending capability. Captured-session
 * and bounded original-reader guards mirror yidaOwner; no retries or persisted
 * payload/command keys. Only initialization consumes the observed ready state. */
export function createYidaInitializationClient(options: { onInvalidated?: (code?: string) => void; retainEditor?: (code: string) => boolean } = {}) {
  const token = readStoredToken(), signature = readAuthSessionSignature()
  if (!token || token.length > 16384 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token)
    || signature === 'invalid' || token !== readStoredToken()) throw new YidaInitializationClientError('UNAUTHORIZED')
  const scopeHint = () => { try { return JSON.stringify([localStorage.getItem('tenantId'), localStorage.getItem('workspaceId')]) } catch { return 'invalid' } }
  const startedScope = scopeHint()
  let disposed = false, ready = false, pending = false, commandId: string | null = null
  // A separate capability for the already-enabled first form. It never permits initialization or candidate tests.
  let initialized: YidaInitializationState | null = null
  const controllers = new Set<AbortController>()
  let unsubscribe = () => {}
  const dispose = () => {
    if (disposed) return
    disposed = true; ready = false; initialized = null
    unsubscribe(); window.removeEventListener('storage', onStorage); window.removeEventListener('focus', checkSession)
    for (const controller of controllers) controller.abort()
    controllers.clear()
  }
  // A server refusal passes its own code; session/storage/principal changes pass none.
  const invalidate = (code?: string) => { if (disposed) return; dispose(); options.onInvalidated?.(code) }
  const checkSession = () => { if (readAuthSessionSignature() !== signature || readStoredToken() !== token || scopeHint() !== startedScope) invalidate() }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === EXPLICIT_SESSION_ORG_KEY || event.key === 'tenantId' || event.key === 'workspaceId'
      || TOKEN_KEYS.some(key => key === event.key)) invalidate()
  }
  unsubscribe = onAuthPrincipalChange(() => invalidate())
  window.addEventListener('storage', onStorage); window.addEventListener('focus', checkSession)
  const assertCurrentSession = () => { checkSession(); if (disposed) throw new YidaInitializationClientError('YIDA_INITIALIZATION_SESSION_CHANGED') }
  // One bounded request: a closed path, the expected success status and a parser for this reply only. Every reply is
  // read into a closed shape before it reaches the page; a refusal passes its own code (or invalidates the session).
  // A setup-draft request (issue #7066) is independent of the slot's state: it neither waits for nor blocks the one
  // initialization/test/connection request in flight, so an autosave never refuses an operator click.
  async function request<T>(method: 'GET' | 'POST', path: string, expectedStatus: number, body: unknown, signal: AbortSignal | undefined,
    parse: (data: unknown) => T, includeFormReadDetail = false, independent = false): Promise<T> {
    assertCurrentSession()
    if (!independent && pending) throw new YidaInitializationClientError('YIDA_INITIALIZATION_STATE_UNCONFIRMED')
    if (!independent) pending = true
    const controller = new AbortController(), abort = () => controller.abort()
    if (signal?.aborted) controller.abort()
    signal?.addEventListener('abort', abort, { once: true }); controllers.add(controller)
    const timeout = setTimeout(abort, 15000)
    const current = () => { assertCurrentSession(); if (controller.signal.aborted) throw new YidaInitializationClientError('YIDA_INITIALIZATION_CANCELLED', true) }
    try {
      current()
      let response: Response
      try {
        response = await fetch(path, { method, credentials: 'omit', mode: 'same-origin', redirect: 'error', cache: 'no-store',
          referrerPolicy: 'no-referrer', signal: controller.signal,
          headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...YIDA_ROLE_HEADERS,
            ...(independent && method === 'POST' ? { 'X-MetaSheet-Yida-Setup-Draft-Version': '2' } : {}),
            ...(path === endpoint && method === 'GET' ? {
              'X-MetaSheet-Yida-Targets-Version': '2', 'X-MetaSheet-Yida-Credential-Rotation-Version': '1',
            } : {}),
            ...(includeFormReadDetail ? { 'X-MetaSheet-Yida-Form-Read-Version': '2', 'X-MetaSheet-Yida-Form-Read-Options': '1' } : {}) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      } catch { current(); throw new YidaInitializationClientError('YIDA_INITIALIZATION_UNAVAILABLE', true) }
      current()
      if (response.status === 401) { invalidate('UNAUTHORIZED'); throw new YidaInitializationClientError('UNAUTHORIZED') }
      let envelope: Row
      try {
        const contentType = response.headers.get('content-type'), length = response.headers.get('content-length')
        if (!contentType || !/^application\/json(?:\s*;|$)/iu.test(contentType)
          || (length !== null && (!/^[0-9]+$/u.test(length) || Number(length) > maximumBodyBytes)) || !response.body) invalid()
        const reader = response.body.getReader(), decoder = new TextDecoder('utf-8', { fatal: true })
        let bytes = 0, text = ''
        try {
          for (;;) {
            const chunk = await reader.read()
            current()
            if (chunk.done) break
            bytes += chunk.value.byteLength
            if (bytes > maximumBodyBytes) invalid()
            text += decoder.decode(chunk.value, { stream: true })
          }
          text += decoder.decode()
        } finally { reader.releaseLock() }
        envelope = object(JSON.parse(text), response.ok ? ['ok', 'data'] : ['ok', 'error'])
        if (envelope.ok !== response.ok) invalid()
      } catch { current(); controller.abort(); invalid() }
      if (!response.ok) {
        const error = object(envelope.error, ['code'], ['message'])
        if (Object.hasOwn(error, 'message') && (error.message !== '请刷新页面后重试。'
          || (error.code !== 'YIDA_OWNER_HTTP_REFRESH_REQUIRED'
            && !((independent || (path === endpoint && method === 'POST')) && error.code === 'YIDA_SETUP_DRAFT_REFRESH_REQUIRED')))) invalid()
        const statuses = path === rotationEndpoint ? rotationErrorStatuses : path === activityEndpoint ? activityErrorStatuses : errorStatuses
        if (typeof error.code !== 'string' || !Object.prototype.hasOwnProperty.call(statuses, error.code) || !statuses[error.code].includes(response.status)) invalid()
        // A refused automatic form read during save must leave the setting visible for correction.
        const code = membershipRefused(response) ? YIDA_MEMBERSHIP_REQUIRED : error.code
        if (code === YIDA_MEMBERSHIP_REQUIRED || code === 'YIDA_OWNER_HTTP_DENIED' || code === 'YIDA_INITIALIZATION_DENIED'
          || code === 'YIDA_CONNECTION_TEST_DENIED' || code === 'YIDA_SETUP_DRAFT_DENIED' || code === 'YIDA_SAVED_CONNECTION_DENIED') {
          const editing = path === `${endpoint}/connection-test` && options.retainEditor?.(code)
          if (!editing) invalidate(code)
          throw new YidaInitializationClientError(code)
        }
        if (error.code === 'YIDA_INITIALIZATION_IDENTITY_ALTERED') {
          const index = response.headers.get('X-Yida-Field-Index')
          if (index !== null && /^(0|[1-9]\d{0,2})$/u.test(index) && Number(index) < 256) {
            throw new YidaInitializationClientError(error.code, false, Number(index))
          }
        }
        // A commit can succeed before its acknowledgement is lost (UNAVAILABLE).
        const unknown = path === rotationEndpoint && (response.status >= 500 || error.code === 'YIDA_INITIALIZATION_CANCELLED')
        throw new YidaInitializationClientError(error.code, unknown)
      }
      if (response.status !== expectedStatus) invalid()
      const result = parse(envelope.data)
      current()
      return result
    } finally { if (!independent) pending = false; clearTimeout(timeout); signal?.removeEventListener('abort', abort); controllers.delete(controller) }
  }
  const initializationState = (expectedCommand: string | null, statusRead = false) => (data: unknown) => state(data, expectedCommand, statusRead)
  return {
    dispose, assertCurrentSession,
    readOwnerActivity(signal?: AbortSignal): Promise<YidaOwnerActivity> {
      return request('GET', activityEndpoint, 200, undefined, signal, ownerActivity)
    },
    async observe(signal?: AbortSignal): Promise<YidaInitializationState> {
      ready = false; initialized = null
      const result = await request('GET', endpoint, 200, undefined, signal, initializationState(commandId, true))
      commandId = result.commandId; ready = result.status === 'ready'
      if (!ready) initialized = result
      return result
    },
    /** Save and enable one target: pasted material, or (issue #7066) a saved connection of the same application. */
    async initialize(value: YidaInitializationInput | YidaInitializationConnectionInput, signal?: AbortSignal): Promise<YidaInitializationState> {
      assertCurrentSession()
      if (!ready || commandId === null || value.commandId !== commandId) throw new YidaInitializationClientError('YIDA_INITIALIZATION_STATE_UNCONFIRMED')
      const body = 'connectionId' in value ? connectionInput(value) : input(value)
      ready = false
      const result = await request('POST', endpoint, 201, body, signal, initializationState(commandId))
      if (result.status !== 'initialized') invalid()
      if (result.credentialUnavailable || (result.credentialGeneration ?? 1) !== 1) invalid()
      initialized = result
      return result
    },
    /** The dialog supplies its own command ID so a lost reply can be retried without changing the request. */
    async rotateCredentials(value: YidaRotationInput, signal?: AbortSignal): Promise<YidaRotationResult> {
      assertCurrentSession()
      if (!initialized?.credentialRotationEnabled) throw new YidaInitializationClientError('YIDA_INITIALIZATION_STATE_UNCONFIRMED')
      const body = rotationInput(value)
      const { commandId, targetRef, expectedGeneration } = body
      return request('POST', rotationEndpoint, 200, body, signal, data => {
        const row = object(data, ['commandId', 'targetRef', 'credentialGeneration'])
        if (row.commandId !== commandId || row.targetRef !== targetRef || row.credentialGeneration !== expectedGeneration + 1) invalid()
        return Object.freeze({ commandId, targetRef, credentialGeneration: expectedGeneration + 1 })
      })
    },
    /** Issue #7066: the tenant's active application connections, newest-named first as the server lists them. */
    async listConnections(signal?: AbortSignal): Promise<readonly YidaSavedConnection[]> {
      assertCurrentSession()
      return await request('GET', connectionsEndpoint, 200, undefined, signal, connectionList)
    },
    /** Save the just-tested material as a named connection. The server re-checks the test, not this page. */
    async saveConnection(value: YidaSavedConnectionSaveInput, signal?: AbortSignal): Promise<YidaSavedConnection> {
      assertCurrentSession()
      return await request('POST', connectionsEndpoint, 201, connectionSaveInput(value), signal, savedConnection)
    },
    /** #7250: copy the observed first target's application connection on the server, without reading its material. */
    async saveConnectionFromInitialized(value: YidaInitializedConnectionInput, signal?: AbortSignal): Promise<YidaSavedConnection> {
      assertCurrentSession()
      const body = initializedConnectionInput(value)
      if (!initialized?.savedConnectionsEnabled || body.commandId !== initialized.commandId) {
        throw new YidaInitializationClientError('YIDA_INITIALIZATION_STATE_UNCONFIRMED')
      }
      return await request('POST', `${connectionsEndpoint}/from-initialized`, 200, body, signal, savedConnection)
    },
    /** 更换: new material for the same application, after a passing test of exactly that material. */
    async replaceConnection(connectionId: string, value: { expectedVersion: number; material: YidaInitializationMaterial }, signal?: AbortSignal): Promise<YidaSavedConnection> {
      assertCurrentSession()
      const id = uuid(connectionId)
      return await request('POST', `${connectionsEndpoint}/${id}/replace`, 200,
        { expectedVersion: value.expectedVersion, material: connectionMaterial(value.material) }, signal, savedConnection)
    },
    /** 撤销: the server erases the sealed material; the connection leaves the list. */
    async revokeConnection(connectionId: string, expectedVersion: number, signal?: AbortSignal): Promise<string> {
      assertCurrentSession()
      const id = uuid(connectionId)
      return await request('POST', `${connectionsEndpoint}/${id}/revoke`, 200, { expectedVersion }, signal,
        data => { const row = object(data, ['connectionId', 'revoked']); if (uuid(row.connectionId) !== id || row.revoked !== true) invalid(); return id })
    },
    /** Issue #7066: this admin's draft for the observed target form, or null. Never a credential. */
    async readDraft(signal?: AbortSignal): Promise<YidaSetupDraft | null> {
      assertCurrentSession()
      const expected = commandId
      if (expected === null) throw new YidaInitializationClientError('YIDA_INITIALIZATION_STATE_UNCONFIRMED')
      return await request('GET', `${endpoint}/draft`, 200, undefined, signal, data => draftView(data, expected), false, true)
    },
    /** Autosave: expectedVersion 0 creates; another window's newer save answers YIDA_SETUP_DRAFT_CONFLICT. */
    async writeDraft(value: { expectedVersion: number; content: YidaSetupDraftContent }, signal?: AbortSignal): Promise<YidaSetupDraftSaved> {
      assertCurrentSession()
      const expected = commandId
      if (expected === null || !Number.isSafeInteger(value.expectedVersion) || value.expectedVersion < 0 || value.expectedVersion > 2147483647) throw new YidaInitializationClientError('YIDA_INITIALIZATION_STATE_UNCONFIRMED')
      let content: YidaSetupDraftContent
      try { content = JSON.parse(JSON.stringify(yidaSetupDraftContent(value.content))) as YidaSetupDraftContent }
      catch { throw new YidaInitializationClientError('YIDA_INITIALIZATION_INPUT_INVALID') }
      return await request('POST', `${endpoint}/draft`, 200, { commandId: expected, expectedVersion: value.expectedVersion, content }, signal,
        data => {
          const row = object(data, ['commandId', 'version', 'updatedAt'])
          if (uuid(row.commandId) !== expected || !Number.isSafeInteger(row.version) || (row.version as number) < 1
            || (row.version as number) > 2147483647 || typeof row.updatedAt !== 'string' || !isoPattern.test(row.updatedAt)) invalid()
          return Object.freeze({ version: row.version as number, updatedAt: row.updatedAt })
        }, false, true)
    },
    /** 丢弃草稿 (and after 保存启用 succeeded). Idempotent on the server. */
    async discardDraft(expectedVersion: number, signal?: AbortSignal): Promise<void> {
      assertCurrentSession()
      const expected = commandId
      if (expected === null) throw new YidaInitializationClientError('YIDA_INITIALIZATION_STATE_UNCONFIRMED')
      if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1 || expectedVersion > 2147483647) {
        throw new YidaInitializationClientError('YIDA_INITIALIZATION_INPUT_INVALID')
      }
      await request('POST', `${endpoint}/draft/discard`, 200, { commandId: expected, expectedVersion }, signal,
        data => { const row = object(data, ['commandId', 'discarded']); if (uuid(row.commandId) !== expected || row.discarded !== true) invalid() }, false, true)
    },
    /** After initialization, candidate form reads require the explicit add-connection purpose. */
    async testConnection(value: YidaConnectionTestRequest, signal?: AbortSignal): Promise<YidaConnectionTestResult> {
      assertCurrentSession()
      const body = connectionTestInput(value)
      const initializedConnectionAccess = initialized?.savedConnectionsEnabled && initialized.connectionTestEnabled && initialized.formFieldsReadEnabled
      const addConnection = body.mode === 'candidate' && body.purpose === 'add-connection'
      const allowed = addConnection ? initializedConnectionAccess : ready || (body.mode === 'saved' && initializedConnectionAccess)
      if (commandId === null || body.commandId !== commandId || !allowed) {
        throw new YidaInitializationClientError('YIDA_INITIALIZATION_STATE_UNCONFIRMED')
      }
      const formRequested = body.form !== undefined
      return await request('POST', `${endpoint}/connection-test`, 200, body, signal, data => {
        const result = connectionTestResult(data, body.commandId, formRequested)
        if (result.mode !== body.mode) invalid()
        return result
      }, formRequested)
    },
  }
}

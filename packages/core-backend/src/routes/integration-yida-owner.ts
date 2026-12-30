import { captureYidaEditAction, captureYidaTargetEditDraftContent } from '../integration/yida-target-edit-draft-runtime'
import { assertYidaTargetSheetAccess, YIDA_SETTING_REASON_HEADER, yidaSettingConflictReason, type YidaTargetSettings } from '../integration/yida-target-settings'
import { types } from 'node:util'
import { Router, type ErrorRequestHandler, type Request, type RequestHandler, type Response } from 'express'
import { yidaOwnerRuntimeErrorCode, type createYidaOwnerRuntime, type YidaOwnerActor } from '../integration/yida-owner-runtime'
import { yidaSendApprovalErrorCode } from '../integration/yida-send-approval-service'
import { observeYidaMembership, yidaOwnerRoleEnabled } from '../integration/yida-owner-identity'
import { YIDA_FIELD_INDEX_HEADER, yidaInitializationErrorCode, yidaInitializationFieldIndex,
  type YidaInitializationConnectionInput, type YidaInitializationInput } from '../integration/yida-initialization-runtime'
import { knownYidaFormReadCode, yidaConnectionTestErrorCode, yidaFormFieldOptions, type YidaConnectionTestInput } from '../integration/yida-connection-test-runtime'
import { yidaSavedConnectionErrorCode } from '../integration/yida-saved-connection-runtime'
import type { YidaRotationInput } from '../integration/yida-credential-rotation-runtime'
import { captureYidaSetupDraftContent, yidaSetupDraftErrorCode } from '../integration/yida-setup-draft-runtime'
import { yidaReconciliationErrorCode, type YidaReconciliationInput } from '../integration/yida-reconciliation-runtime'
import { YIDA_SEND_REQUEST_MAX_BYTES } from '../integration/yida-send-budget'
import {
  parseYidaSheetSourceInput, readYidaSheetSourceRows, yidaSheetSourceErrorCode, type YidaSheetSourceBinding,
  type YidaSheetSourceDependencies,
} from '../integration/yida-sheet-source'

/** Dedicated host owner boundary, after actual JWT. Never a communication API.
 * Preview values belong only to this authorized no-store response, not logs. */
export type YidaOwnerHttpPort = Pick<ReturnType<typeof createYidaOwnerRuntime>,
  'prepareDraft' | 'preview' | 'approve' | 'revoke' | 'observe' | 'submit' | 'sendEnabled'>
  & Partial<Pick<ReturnType<typeof createYidaOwnerRuntime>, 'multiTargetEnabled' | 'sheetSourceEnabled' | 'proveDraftOwner'
    | 'issueConfirmWritebackEnabled' | 'issueConfirmWriteback'>>
export type YidaInitializationHttpPort = Readonly<{
  credentialRotationEnabled?(): boolean
  rotateCredentials?(actor: YidaOwnerActor, input: YidaRotationInput, options: { signal: AbortSignal }): Promise<unknown>
  status(actor: YidaOwnerActor, options: { signal: AbortSignal }, forTargets?: boolean): Promise<unknown>
  initialize(actor: YidaOwnerActor, input: YidaInitializationInput | YidaInitializationConnectionInput,
    options: { signal: AbortSignal; expectedDraftVersion?: number }): Promise<unknown>
  createConnectionFromInitialized?(actor: YidaOwnerActor,
    input: { commandId: string; name: string; confirm: true }, options: { signal: AbortSignal }): Promise<unknown>
  // Y2 (INTEGRATION_YIDA_MULTI_TARGET_ENABLED exact 'true' only): the anchor owner's targets.
  targets?(actor: YidaOwnerActor, options: { signal: AbortSignal }): Promise<unknown>
  registerTarget?(actor: YidaOwnerActor, input: YidaInitializationInput | YidaInitializationConnectionInput,
    options: { signal: AbortSignal; sheetId?: string; registrationId?: string; expectedDraftVersion?: number }): Promise<unknown>
}>
/** Owner-run token-only 测试连接 (ADR adr-yida-connection-test-20261028); never send authority. */
export type YidaConnectionTestHttpPort = Readonly<{
  test(actor: YidaOwnerActor, input: YidaConnectionTestInput, options: { signal: AbortSignal }): Promise<unknown>
  connectionTestEnabled(): boolean
  formFieldsReadEnabled?(): boolean
  savedConnectionsEnabled?(): boolean
}>
/** Issue #7066: named application connections (INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED exact 'true' only).
 * Replies carry the id, the name, appType, organizationId (only when saved with one) and masked hints; never credential material. */
export type YidaSavedConnectionHttpPort = Readonly<{
  list(actor: YidaOwnerActor): Promise<unknown>
  save(actor: YidaOwnerActor, input: unknown): Promise<unknown>
  replace(actor: YidaOwnerActor, connectionId: unknown, input: unknown): Promise<unknown>
  revoke(actor: YidaOwnerActor, connectionId: unknown, input: unknown): Promise<unknown>
  enabled(): boolean
}>
/** Issue #7066 (refresh and continue): the setup panel's credential-free draft per admin and target form
 * (INTEGRATION_YIDA_SETUP_DRAFTS_ENABLED exact 'true' only). Never a slot, an attestation or a send. */
export type YidaSetupDraftHttpPort = Readonly<{
  read(actor: YidaOwnerActor): Promise<unknown>
  write(actor: YidaOwnerActor, input: unknown): Promise<unknown>
  discard(actor: YidaOwnerActor, input: unknown): Promise<unknown>
  enabled(): boolean
}>
/** R-71 ⑦.5 cut-over reconciliation (INTEGRATION_YIDA_RECONCILE_READ_ENABLED exact 'true' only): read-only
 * paginated search + local insert-only evidence; never send authority. */
export type YidaReconciliationHttpPort = Readonly<{
  step(actor: YidaOwnerActor, input: YidaReconciliationInput, options: { signal: AbortSignal }): Promise<unknown>
  inspect(actor: YidaOwnerActor, input: { runId: string }, options: { signal: AbortSignal }): Promise<unknown>
  abandon(actor: YidaOwnerActor, input: { targetRef?: string }, options: { signal: AbortSignal }): Promise<unknown>
  reconcileEnabled(): boolean
}>
type Data = Record<string, unknown>
const ownErrors = new WeakMap<object, string>()
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u
const HEX = /^[a-f0-9]{64}$/u
const scopeHeaders = new Set(['tenant', 'tenantid', 'workspace', 'workspaceid', 'org', 'orgid', 'organization',
  'organizationid', 'scope', 'managementscope', 'principal', 'principalid', 'actor', 'actorid', 'owner', 'ownerid',
  'user', 'userid', 'actas', 'onbehalfof', 'impersonate', 'impersonation', 'projectid', 'projectno'])
const statuses: Readonly<Record<string, number>> = Object.freeze({
  YIDA_OWNER_MEMBERSHIP_REQUIRED: 403,
  UNAUTHORIZED: 401, YIDA_OWNER_HTTP_INPUT: 400, YIDA_OWNER_HTTP_REFRESH_REQUIRED: 409, YIDA_OWNER_HTTP_DENIED: 403, YIDA_OWNER_HTTP_UNAVAILABLE: 503,
  YIDA_OWNER_RUNTIME_INPUT: 400, YIDA_OWNER_RUNTIME_DISABLED: 403, YIDA_OWNER_RUNTIME_INACTIVE: 503,
  YIDA_OWNER_RUNTIME_UNAVAILABLE: 503, YIDA_OWNER_RUNTIME_CANCELLED: 409,
  // Y9 sweep: the cursor was issued under another listed target set — restart the sweep without `after`.
  YIDA_ISSUE_CONFIRM_CURSOR_STALE: 409,
  YIDA_SEND_APPROVAL_INPUT: 400, YIDA_SEND_APPROVAL_NOT_FOUND: 404, YIDA_SEND_APPROVAL_CONFLICT: 409,
  YIDA_SEND_APPROVAL_APPROVER_MISMATCH: 403, YIDA_SEND_APPROVAL_PREVIEW_STALE: 409,
  YIDA_SEND_APPROVAL_EXPIRED: 409, YIDA_SEND_APPROVAL_REVOKED: 409,
  YIDA_SEND_APPROVAL_CANCELLED: 409, YIDA_SEND_APPROVAL_UNAVAILABLE: 503,
  // Gate 4 (R-71 ⑦.2): the row exceeds the shared send budget; refused before any grant/admission.
  YIDA_SEND_APPROVAL_LIMIT: 422,
  // Identity fence (design baseline v2.3 §3.3, D16): this material row's logical creation identity (key value +
  // project) was already created under this target; nothing new is created. Refused at approval, before a grant.
  YIDA_SEND_APPROVAL_IDENTITY_RESERVED: 409,
  // Generated-layout seal (external review P1, 2026-11-08): this target's generated template layout was sealed by an
  // earlier approval and this draft's layout differs; refused at approval and at admission, nothing new is created.
  YIDA_SEND_APPROVAL_GENERATED_LAYOUT_CONFLICT: 409,
  // Source validation (slice YE, external review recommendation 2, 2026-11-08): the draft's rows, binding and generated
  // template are deterministically refused at draft creation; the same request is refused again, so a fixed 422 (never a
  // 503 that would read as "retry"). Values-free: no field, row, project or key value.
  YIDA_SEND_APPROVAL_SOURCE_UNBOUND: 422, YIDA_SEND_APPROVAL_SOURCE_PROJECT_MISMATCH: 422,
  YIDA_SEND_APPROVAL_SOURCE_KEY_MISMATCH: 422, YIDA_SEND_APPROVAL_SOURCE_KEY_FIELD_MISMATCH: 422,
  YIDA_SEND_APPROVAL_SOURCE_OPTION_UNMAPPED: 422, YIDA_SEND_APPROVAL_SOURCE_REQUIRED_EMPTY: 422,
  YIDA_CONNECTION_TEST_INPUT: 400, YIDA_CONNECTION_TEST_DISABLED: 403, YIDA_CONNECTION_TEST_DENIED: 403,
  YIDA_CONNECTION_TEST_CONFLICT: 409, YIDA_CONNECTION_TEST_CANCELLED: 409, YIDA_CONNECTION_TEST_THROTTLED: 429,
  YIDA_CONNECTION_TEST_INACTIVE: 503, YIDA_CONNECTION_TEST_UNAVAILABLE: 503,
  // Issue #7066 saved connections. Values-free fixed codes; refused before any network.
  YIDA_CONNECTION_TEST_APP_MISMATCH: 409, YIDA_CONNECTION_TEST_CONNECTION_REVOKED: 409,
  YIDA_SAVED_CONNECTION_INPUT: 400, YIDA_SAVED_CONNECTION_DISABLED: 403, YIDA_SAVED_CONNECTION_DENIED: 403,
  YIDA_SAVED_CONNECTION_NOT_FOUND: 404, YIDA_SAVED_CONNECTION_CONFLICT: 409, YIDA_SAVED_CONNECTION_VERIFY_REQUIRED: 409,
  YIDA_SAVED_CONNECTION_ENCRYPTION_NOT_READY: 503, YIDA_SAVED_CONNECTION_UNAVAILABLE: 503,
  // Issue #7066 setup drafts. CONFLICT = another window saved first, or the slot moved on / was saved and enabled.
  YIDA_SETUP_DRAFT_INPUT: 400, YIDA_SETUP_DRAFT_DISABLED: 403, YIDA_SETUP_DRAFT_DENIED: 403,
  YIDA_SETUP_DRAFT_REFRESH_REQUIRED: 409, YIDA_SETUP_DRAFT_CONFLICT: 409, YIDA_SETUP_DRAFT_UNAVAILABLE: 503,
  // Y2 sheet/view source (multi-target switch ON only). Values-free fixed codes.
  YIDA_SHEET_SOURCE_INPUT: 400, YIDA_SHEET_SOURCE_DENIED: 403, YIDA_SHEET_SOURCE_NOT_FOUND: 404,
  YIDA_SHEET_SOURCE_DATE_MAPPING: 422, YIDA_SHEET_SOURCE_LIMIT: 422, YIDA_SHEET_SOURCE_UNSUPPORTED: 422, YIDA_SHEET_SOURCE_UNAVAILABLE: 503,
  // R-71 ⑦.5 cut-over reconciliation (its own switch). Values-free fixed codes.
  YIDA_RECONCILE_INPUT: 400, YIDA_RECONCILE_DISABLED: 403, YIDA_RECONCILE_DENIED: 403, YIDA_RECONCILE_NOT_FOUND: 404,
  YIDA_RECONCILE_CONFLICT: 409, YIDA_RECONCILE_CANCELLED: 409, YIDA_RECONCILE_INACTIVE: 503, YIDA_RECONCILE_UNAVAILABLE: 503,
})
function fail(code = 'YIDA_OWNER_HTTP_INPUT'): never {
  const error = new Error(code)
  ownErrors.set(error, code)
  throw error
}
function record(value: unknown, keys: readonly string[], optional: readonly string[] = []): Data {
  if (!value || typeof value !== 'object' || types.isProxy(value) || Array.isArray(value)) fail()
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) fail()
  const descriptors = Object.getOwnPropertyDescriptors(value)
  if (Reflect.ownKeys(descriptors).some(key => typeof key !== 'string' || ![...keys, ...optional].includes(key))
    || keys.some(key => !Object.hasOwn(descriptors, key))) fail()
  const result: Data = Object.create(null)
  for (const key of Object.keys(descriptors)) {
    const property = descriptors[key]
    if (!property.enumerable || !Object.hasOwn(property, 'value')) fail()
    result[key] = property.value
  }
  return result
}
function requireDraftConfigVersion(config: unknown): void {
  if (!config || typeof config !== 'object' || types.isProxy(config) || Array.isArray(config)) fail()
  if (Object.getOwnPropertyDescriptor(config, 'version')?.value == null) fail('YIDA_OWNER_HTTP_REFRESH_REQUIRED')
}
function literalId(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 128 || value.trim() !== value
    || Array.from(value).some(char => char < ' ' || char === '\u007f')) fail()
  return value
}
// Pasted credential text (appKey/appSecret/systemToken/userId). The connection test exchanges it and L4
// seals it byte for byte, so it is refused here, before any port, transaction, exchange, crypto
// or write, when it has surrounding whitespace (a pasted line break) or holds, anywhere, a control character
// (Cc: C0, DEL, C1), an invisible format character (Cf: zero-width, bidi, BOM, soft hyphen) or a lone
// surrogate (Cs). Never trimmed: an API caller learns its input was wrong (the panel trims before sending).
function credential(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || !value || value.length > maximum || value.trim() !== value
    || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) fail()
  return value
}
function id(value: unknown): string { const result = literalId(value); if (!UUID.test(result)) fail(); return result }
function digest(value: unknown): string { if (typeof value !== 'string' || !HEX.test(value)) fail(); return value }
function integer(value: unknown, minimum: number, maximum: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < minimum || Number(value) > maximum) fail()
  return value as number
}
function empty(value: unknown) { record(value === undefined ? {} : value, []) }
function signedInOperator(req: Request): YidaOwnerActor {
  if (!req.user?.id) fail('UNAUTHORIZED')
  const operatorId = literalId(req.user.id)
  if (!req.authenticatedTenantId) fail('YIDA_OWNER_HTTP_DENIED')
  const tenantId = literalId(req.authenticatedTenantId)
  // Never adopt user.tenantId, body scope, x-tenant-id fallback or tenant ALS.
  for (const key of Object.keys(req.headers)) {
    const name = key.toLowerCase().replace(/^x[-_]/u, '').replace(/[-_]/gu, '')
    if (scopeHeaders.has(name)) fail()
  }
  return Object.freeze({ actorId: operatorId, tenantId, workspaceId: null })
}
const metadataKeys = ['grantId', 'operationId', 'rowKey', 'targetRef', 'approvedAt', 'expiresAt', 'maxAttempts',
  'remainingAttempts', 'status', 'revoked', 'admissionId', 'ledgerId', 'canSend', 'externalWriteAttempted'] as const
function metadata(value: unknown, reuse = false): Data {
  const row = record(value, reuse ? [...metadataKeys, 'reused'] : metadataKeys)
  for (const key of ['grantId', 'operationId', 'rowKey', 'targetRef']) id(row[key])
  const approvedAt = integer(row.approvedAt, 1, Number.MAX_SAFE_INTEGER)
  const expiresAt = integer(row.expiresAt, approvedAt + 1, approvedAt + 900000)
  if (row.maxAttempts !== 1 || (row.remainingAttempts !== 0 && row.remainingAttempts !== 1)
    || typeof row.status !== 'string' || !['approved', 'expired', 'revoked', 'admitted'].includes(row.status)
    || typeof row.revoked !== 'boolean' || row.canSend !== false || row.externalWriteAttempted !== false
    || (reuse && typeof row.reused !== 'boolean')) fail()
  integer(row.remainingAttempts, 0, 1)
  if ((row.admissionId === null) !== (row.ledgerId === null)) fail()
  if (row.admissionId !== null) { id(row.admissionId); id(row.ledgerId) }
  if ((row.status === 'admitted') !== (row.admissionId !== null)
    || (row.status !== 'approved' && row.remainingAttempts !== 0)) fail()
  return { ...row, approvedAt, expiresAt }
}
const deliveryStates = ['prepared', 'dispatching', 'acknowledged', 'outcome_unknown', 'not_sent']
function delivery(value: unknown) {
  if (value === null) return null
  const row = record(value, ['id', 'status', 'durable'])
  if (typeof row.status !== 'string' || !deliveryStates.includes(row.status) || row.durable !== true) fail()
  return { id: id(row.id), status: row.status, durable: true }
}
function observation(value: unknown) {
  const row = record(value, ['approval', 'delivery'], ['retryAvailable'])
  const approval = metadata(row.approval), result = delivery(row.delivery)
  if ((approval.ledgerId === null) !== (result === null) || (result && result.id !== approval.ledgerId)) fail()
  if (Object.hasOwn(row, 'retryAvailable') && (row.retryAvailable !== true || result?.status !== 'prepared'
    || approval.status !== 'admitted' || approval.revoked)) fail()
  return { approval, delivery: result, ...(row.retryAvailable === true ? { retryAvailable: true as const } : {}) }
}
function draft(value: unknown) {
  const row = record(value, ['targetRef', 'operationId', 'status', 'identityKind', 'canSend', 'canApply',
    'tokenIssued', 'externalWriteAttempted', 'rowCount', 'rows', 'reused'])
  if (row.status !== 'unverified' || row.identityKind !== 'local-unverified' || row.canSend !== false
    || row.canApply !== false || row.tokenIssued !== false || row.externalWriteAttempted !== false
    || typeof row.reused !== 'boolean' || !Array.isArray(row.rows) || row.rows.length < 1 || row.rows.length > 100
    || row.rowCount !== row.rows.length) fail()
  return { ...row, targetRef: id(row.targetRef), operationId: id(row.operationId), rows: row.rows.map((item, index) => {
    const member = record(item, ['rowKey', 'index'])
    if (member.index !== index) fail()
    return { rowKey: id(member.rowKey), index }
  }) }
}
function previewChoices(value: unknown[]): string[] {
  if (types.isProxy(value) || Object.getPrototypeOf(value) !== Array.prototype || value.length < 1 || value.length > 64
    || Reflect.ownKeys(value).length !== value.length + 1) fail()
  const choices: string[] = []
  for (let index = 0; index < value.length; index++) {
    const item = Object.getOwnPropertyDescriptor(value, index)
    if (!item?.enumerable || !Object.hasOwn(item, 'value')) fail()
    const choice: unknown = item.value
    if (typeof choice !== 'string' || !choice || choice.length > 128 || choice.trim() !== choice
      || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(choice) || choices.includes(choice)) fail()
    choices.push(choice)
  }
  return choices
}
function preview(value: unknown) {
  const row = record(value, ['operationId', 'rowKey', 'planDigest', 'rowPayloadDigest', 'target', 'payload', 'policy', 'canSend', 'externalWriteAttempted'])
  const target = record(row.target, ['targetRef', 'identityKind', 'evidenceVersion', 'reviewRef', 'appType', 'formUuid'], ['organizationId'])
  const policy = record(row.policy, ['intent', 'maxAttempts', 'maxTtlMs', 'requiresExplicitConfirmation', 'unknownMustNotRetry'])
  if (target.identityKind !== 'owner-attested-single-target' || target.evidenceVersion !== 1
    || policy.intent !== 'create' || policy.maxAttempts !== 1 || policy.maxTtlMs !== 900000
    || policy.requiresExplicitConfirmation !== true || policy.unknownMustNotRetry !== true
    || row.canSend !== false || row.externalWriteAttempted !== false) fail()
  for (const key of ['reviewRef', 'appType', 'formUuid']) literalId(target[key])
  if (Object.hasOwn(target, 'organizationId')) literalId(target.organizationId)
  const payload = row.payload
  if (!payload || typeof payload !== 'object' || types.isProxy(payload) || Array.isArray(payload)) fail()
  const descriptors = Object.getOwnPropertyDescriptors(payload), entries = Reflect.ownKeys(descriptors)
  if (!entries.length || entries.length > 100) fail()
  const projected: Data = Object.create(null)
  for (const key of entries) {
    if (typeof key !== 'string' || !key || key.length > 128) fail()
    const property = descriptors[key]
    if (!property.enumerable || !Object.hasOwn(property, 'value')) fail()
    const value = property.value
    if (Array.isArray(value)) projected[key] = previewChoices(value)
    else if (typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) projected[key] = value
    else fail()
  }
  if (Buffer.byteLength(JSON.stringify(projected), 'utf8') > YIDA_SEND_REQUEST_MAX_BYTES) fail()
  return { operationId: id(row.operationId), rowKey: id(row.rowKey), planDigest: digest(row.planDigest),
    rowPayloadDigest: digest(row.rowPayloadDigest), target: { ...target, targetRef: id(target.targetRef) },
    payload: projected, policy, canSend: false, externalWriteAttempted: false }
}
function submission(value: unknown) {
  const row = record(value, ['approval', 'delivery', 'reused', 'status', 'externalWriteAttempted', 'businessVerified', 'durable'],
    ['retryAvailable'])
  if (Object.hasOwn(row, 'retryAvailable') && (row.status !== 'prepared' || row.durable !== true || row.externalWriteAttempted !== false)) fail()
  const observed = observation({ approval: row.approval, delivery: row.delivery,
    ...(Object.hasOwn(row, 'retryAvailable') ? { retryAvailable: row.retryAvailable } : {}) })
  if (typeof row.status !== 'string' || ![...deliveryStates, 'state_unconfirmed', 'not_started'].includes(row.status)
    || typeof row.reused !== 'boolean' || typeof row.durable !== 'boolean' || row.businessVerified !== false
    || typeof row.externalWriteAttempted !== 'boolean' || (row.reused && row.externalWriteAttempted !== false)) fail()
  return { ...observed, reused: row.reused, status: row.status, externalWriteAttempted: row.externalWriteAttempted,
    businessVerified: false, durable: row.durable }
}
function credentialStatus(row: Data): { credentialGeneration?: number; credentialChangedAt?: string; credentialUnavailable?: true } {
  if (Object.hasOwn(row, 'credentialUnavailable')) {
    if (row.credentialUnavailable !== true || Object.hasOwn(row, 'credentialGeneration') || Object.hasOwn(row, 'credentialChangedAt')) fail()
    return { credentialUnavailable: true }
  }
  const credentialGeneration = Object.hasOwn(row, 'credentialGeneration') ? integer(row.credentialGeneration, 1, 2147483647) : 1
  if (credentialGeneration === 1) {
    if (Object.hasOwn(row, 'credentialChangedAt')) fail()
    return {}
  }
  if (!Object.hasOwn(row, 'credentialChangedAt')) return { credentialGeneration }
  const credentialChangedAt = isoTime(row.credentialChangedAt)
  const time = new Date(credentialChangedAt)
  if (!Number.isFinite(time.valueOf()) || time.toISOString() !== credentialChangedAt) fail()
  return { credentialGeneration, credentialChangedAt }
}
// Y2 target picker DTO: slot 1 first, ascending slots, owner-authorized no-store reply only.
function targetSummaries(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16) fail()
  let previous = 0
  return value.map(item => {
    const row = record(item, ['slot', 'targetRef', 'appType', 'formUuid'], ['credentialGeneration', 'credentialChangedAt', 'credentialUnavailable'])
    const slot = integer(row.slot, previous + 1, 16)
    if (previous === 0 && slot !== 1) fail()
    previous = slot
    return { slot, targetRef: id(row.targetRef), appType: literalId(row.appType), formUuid: literalId(row.formUuid),
      ...credentialStatus(row) }
  })
}
function targetsView(value: unknown, includeUnavailable = true) {
  const row = record(value, ['targets', 'registered', 'canSend', 'tokenIssued', 'externalWriteAttempted'])
  if (row.canSend !== false || row.tokenIssued !== false || row.externalWriteAttempted !== false) fail()
  const targets = targetSummaries(row.targets)
  let registered = null
  if (row.registered !== null) {
    const made = record(row.registered, ['commandId', 'slot', 'targetRef', 'draft'])
    registered = { commandId: id(made.commandId), slot: integer(made.slot, 2, 16), targetRef: id(made.targetRef), draft: draft(made.draft) }
    if (!targets.some(target => target.targetRef === registered!.targetRef && target.slot === registered!.slot
      && !target.credentialUnavailable && target.credentialGeneration === undefined)) fail()
  }
  // Older pages reject any new key even for a revoked generation-one target. Settings always see the marker.
  if (!includeUnavailable) for (const target of targets) delete target.credentialUnavailable
  return { targets, registered, canSend: false, tokenIssued: false, externalWriteAttempted: false }
}
const targetAvailability = (req: Request) => req.headers['x-metasheet-yida-targets-version'] === '2'
// Issue #7066 (saved-connection switch ON only): the same draft, a saved connection instead of material, and an
// attestation that keeps the review reference only (organizationId and executionIdentity come from the connection).
function initializationConnectionInput(value: unknown) {
  const parsed = record(value, ['commandId', 'connectionId', 'draft', 'attestation'])
  const attestation = record(parsed.attestation, ['kind', 'reviewRef'])
  if (attestation.kind !== 'owner-reviewed-target') fail()
  literalId(attestation.reviewRef)
  return { commandId: id(parsed.commandId), connectionId: id(parsed.connectionId), draft: initializationDraft(parsed.draft),
    attestation: { kind: 'owner-reviewed-target', reviewRef: attestation.reviewRef } }
}
function initializationBody(value: unknown, savedConnections: boolean) {
  if (savedConnections && value && typeof value === 'object' && !types.isProxy(value)
    && Object.getOwnPropertyDescriptor(value, 'connectionId') !== undefined) return initializationConnectionInput(value)
  return initializationInput(value)
}
function initializationInput(value: unknown) {
  const parsed = record(value, ['commandId', 'material', 'draft', 'attestation'])
  const material = record(parsed.material, ['appKey', 'appSecret', 'systemToken', 'userId'])
  for (const key of Object.keys(material)) credential(material[key], key === 'userId' ? 128 : 4096)
  if (Buffer.byteLength(JSON.stringify(material), 'utf8') > 16 * 1024) fail()
  const candidate = initializationDraft(parsed.draft)
  // R-107 (2026-12-04 revision): organizationId is optional. Absent = omitted (no default organization); a present
  // value is still a literal id, so null, '', padding or an over-long value is refused here, before any port.
  const attestation = record(parsed.attestation, ['kind', 'reviewRef', 'executionIdentity'], ['organizationId'])
  if (attestation.kind !== 'owner-reviewed-target') fail()
  for (const key of ['reviewRef', 'executionIdentity']) literalId(attestation[key])
  if (Object.hasOwn(attestation, 'organizationId')) literalId(attestation.organizationId)
  if (attestation.executionIdentity !== material.userId) fail()
  return { commandId: id(parsed.commandId), material, draft: candidate, attestation }
}
function initializationDraft(value: unknown) {
  const candidate = record(value, ['config', 'rowsText', 'allocation'])
  if (typeof candidate.rowsText !== 'string' || Buffer.byteLength(candidate.rowsText, 'utf8') > 128 * 1024) fail()
  const config = record(candidate.config, ['kind', 'target', 'intent', 'businessKey', 'fieldMap', 'fieldCatalog', 'emptyKeyFields'], ['version', 'instanceIdField'])
  if (config.version == null) fail('YIDA_OWNER_HTTP_REFRESH_REQUIRED')
  if (config.version !== 2 || config.kind !== 'yida-form-protocol-static' || config.intent !== 'create') fail()
  record(config.target, ['appType', 'formUuid'])
  if (!Array.isArray(config.businessKey) || !Array.isArray(config.fieldMap) || !Array.isArray(config.fieldCatalog) || !Array.isArray(config.emptyKeyFields)) fail()
  // Q4 (R-88): quantityRounding is optional on a split; the plugin owns its values and mode pairing.
  const allocation = record(candidate.allocation, ['mode'], ['projects', 'projectField', 'quantityField', 'quantityRounding'])
  if (allocation.mode === 'original') record(candidate.allocation, ['mode'])
  else if (!['equal_integer', 'equal_decimal_exact'].includes(String(allocation.mode))) fail()
  else record(candidate.allocation, ['mode', 'projects', 'projectField', 'quantityField'], ['quantityRounding'])
  return candidate
}
const YIDA_PATH_ID = /^[A-Za-z0-9_-]{1,128}$/u
const YIDA_FIELD_ID = /^[A-Za-z0-9_-]{1,128}$/u
const YIDA_COMPONENT = /^[A-Za-z][A-Za-z0-9]{0,63}$/u
// ADR addendum 2026-11-23: `form` is accepted only while INTEGRATION_YIDA_FORM_FIELDS_READ_ENABLED reads exact
// 'true'; OFF = the original closed body, so a form key is a plain 400 before any port.
// Issue #7066: mode 'saved' is accepted only while BOTH the form-field read and the saved-connection switches read
// exact 'true'. The body names a connection and a form; the credentials are resolved on the server.
function connectionTestInput(value: unknown, formFieldsRead = false, savedConnections = false): YidaConnectionTestInput {
  if (formFieldsRead && savedConnections && value && typeof value === 'object' && !types.isProxy(value)
    && Object.getOwnPropertyDescriptor(value, 'mode')?.value === 'saved') {
    const parsed = record(value, ['commandId', 'mode', 'connectionId', 'form'])
    const target = record(parsed.form, ['appType', 'formUuid'])
    for (const key of ['appType', 'formUuid']) if (typeof target[key] !== 'string' || !YIDA_PATH_ID.test(target[key] as string)) fail()
    return { commandId: id(parsed.commandId), mode: 'saved', connectionId: id(parsed.connectionId),
      form: { appType: target.appType as string, formUuid: target.formUuid as string } }
  }
  const parsed = record(value, ['commandId', 'mode', 'material'],
    formFieldsRead && savedConnections ? ['form', 'purpose'] : formFieldsRead ? ['form'] : [])
  if (parsed.mode !== 'candidate') fail()
  if (Object.hasOwn(parsed, 'purpose') && (parsed.purpose !== 'add-connection' || !Object.hasOwn(parsed, 'form'))) fail()
  const material = record(parsed.material, ['appKey', 'appSecret'])
  for (const key of Object.keys(material)) credential(material[key], 4096)
  if (Buffer.byteLength(JSON.stringify(material), 'utf8') > 16 * 1024) fail()
  let form: { appType: string; formUuid: string; systemToken: string; userId: string } | undefined
  if (Object.hasOwn(parsed, 'form')) {
    const target = record(parsed.form, ['appType', 'formUuid', 'systemToken', 'userId'])
    for (const key of ['appType', 'formUuid']) if (typeof target[key] !== 'string' || !YIDA_PATH_ID.test(target[key] as string)) fail()
    const systemToken = credential(target.systemToken, 4096)
    const userId = literalId(target.userId)
    if (/[\p{Cf}\p{Cs}]/u.test(userId)) fail()
    form = { appType: target.appType as string, formUuid: target.formUuid as string, systemToken, userId }
  }
  return { commandId: id(parsed.commandId), mode: 'candidate' as const,
    ...(parsed.purpose === 'add-connection' ? { purpose: 'add-connection' as const } : {}),
    material: { appKey: material.appKey as string, appSecret: material.appSecret as string }, ...(form ? { form } : {}) }
}
// Issue #7066 saved-connection DTOs: the id, the name, appType, organizationId and the two masked hints only.
function yidaPathId(value: unknown): string {
  if (typeof value !== 'string' || !YIDA_PATH_ID.test(value)) fail()
  return value
}
function connectionName(value: unknown): string {
  if (typeof value !== 'string' || !value || Array.from(value).length > 64 || value.trim() !== value
    || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(value)) fail()
  return value
}
function connectionHint(value: unknown, maximum: number): string {
  if (typeof value !== 'string' || !value || Array.from(value).length > maximum) fail()
  return value
}
function connectionMaterial(value: unknown): Data {
  const material = record(value, ['appKey', 'appSecret', 'systemToken', 'userId'])
  for (const key of Object.keys(material)) credential(material[key], key === 'userId' ? 128 : 4096)
  if (Buffer.byteLength(JSON.stringify(material), 'utf8') > 16 * 1024) fail()
  return material
}
function savedConnectionSummary(value: unknown) {
  // A connection saved without an organization has no organizationId key (never null or ''): the panel shows 未提供.
  const row = record(value, ['connectionId', 'name', 'appType', 'appKeyHint', 'executorHint', 'version'], ['organizationId'])
  return { connectionId: id(row.connectionId), name: connectionName(row.name), appType: yidaPathId(row.appType),
    ...(Object.hasOwn(row, 'organizationId') ? { organizationId: literalId(row.organizationId) } : {}),
    appKeyHint: connectionHint(row.appKeyHint, 32),
    executorHint: connectionHint(row.executorHint, 32), version: integer(row.version, 1, 2147483647) }
}
function savedConnectionList(value: unknown) {
  const row = record(value, ['connections'])
  if (!Array.isArray(row.connections) || types.isProxy(row.connections) || row.connections.length > 100) fail()
  const connections = row.connections.map(savedConnectionSummary)
  if (new Set(connections.map(connection => connection.connectionId)).size !== connections.length) fail()
  return { connections }
}
// Issue #7066 setup-draft DTOs: the closed, credential-free content re-checked on the way out.
function isoTime(value: unknown): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/u.test(value)) fail()
  return value
}
function setupDraftView(value: unknown) {
  const row = record(value, ['commandId', 'draft'])
  const commandId = id(row.commandId)
  if (row.draft === null) return { commandId, draft: null }
  const draft = record(row.draft, ['version', 'updatedAt', 'connectionDropped', 'content'])
  if (typeof draft.connectionDropped !== 'boolean') fail()
  return { commandId, draft: { version: integer(draft.version, 1, 2147483647), updatedAt: isoTime(draft.updatedAt),
    connectionDropped: draft.connectionDropped, content: captureYidaSetupDraftContent(draft.content) } }
}
const connectionTestOutcomes = ['ok', 'upstream_rejected', 'unreachable', 'timeout']
const formReadOutcomes = ['ok', 'upstream_rejected', 'unreachable', 'timeout', 'not_attempted']
const formReadRejectionCategories = ['permission_denied', 'auth_failed', 'invalid_request', 'not_found', 'throttled',
  'server_error', 'unexpected_response']
const UPSTREAM_CODE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$/u
// Issue #7062: closed, values-free reason for a refused field read (category, HTTP status, DingTalk code identifiers).
function formReadRejection(value: unknown) {
  const row = record(value, ['category', 'httpStatus', 'code', 'subcode'])
  if (typeof row.category !== 'string' || !formReadRejectionCategories.includes(row.category)
    || (row.httpStatus !== null && (!Number.isInteger(row.httpStatus) || (row.httpStatus as number) < 100 || (row.httpStatus as number) > 599))) fail()
  for (const key of ['code', 'subcode']) if (row[key] !== null && (typeof row[key] !== 'string' || !UPSTREAM_CODE.test(row[key] as string))) fail()
  return { category: row.category, httpStatus: row.httpStatus as number | null,
    code: knownYidaFormReadCode(row.code), subcode: knownYidaFormReadCode(row.subcode) }
}
function formReadView(value: unknown, includeRejection: boolean, includeOptions: boolean) {
  const row = record(value, ['outcome', 'fields'], ['rejection'])
  if (typeof row.outcome !== 'string' || !formReadOutcomes.includes(row.outcome) || !Array.isArray(row.fields)
    || row.fields.length > 256 || (row.outcome !== 'ok' && row.fields.length !== 0)
    || (Object.hasOwn(row, 'rejection') && row.outcome !== 'upstream_rejected')) fail()
  const rejection = Object.hasOwn(row, 'rejection') ? formReadRejection(row.rejection) : undefined
  const seen = new Set<string>()
  const fields = row.fields.map(item => {
    const field = record(item, ['fieldId', 'label', 'componentName', 'parentId'], ['required', 'options'])
    if (Object.hasOwn(field, 'required') && field.required !== true) fail()
    if (typeof field.fieldId !== 'string' || !YIDA_FIELD_ID.test(field.fieldId) || seen.has(field.fieldId)
      || typeof field.componentName !== 'string' || !YIDA_COMPONENT.test(field.componentName)
      || typeof field.label !== 'string' || field.label.length > 256 || /\p{Cc}/u.test(field.label)
      || (field.parentId !== null && (typeof field.parentId !== 'string' || !YIDA_FIELD_ID.test(field.parentId)))) fail()
    const options = yidaFormFieldOptions(field.options, field)
    if (Object.hasOwn(field, 'options') && !options) fail()
    seen.add(field.fieldId)
    return { fieldId: field.fieldId, label: field.label, componentName: field.componentName, parentId: field.parentId,
      ...(field.required === true ? { required: true as const } : {}), ...(includeOptions && options ? { options } : {}) }
  })
  // Legacy pages allow only outcome and fields, and no field options. Validate the full port result for every page.
  return { outcome: row.outcome, fields, ...(includeRejection && rejection !== undefined ? { rejection } : {}) }
}
function connectionTestView(value: unknown, commandId: string, formRequested: boolean, mode: 'candidate' | 'saved',
  includeRejection: boolean, includeOptions: boolean) {
  const row = record(value, ['commandId', 'mode', 'outcome', 'tokenIssued', 'tokenRetained', 'externalWriteAttempted', 'canSend'],
    formRequested ? ['formRead'] : [])
  if (id(row.commandId) !== commandId || row.mode !== mode || typeof row.outcome !== 'string'
    || !connectionTestOutcomes.includes(row.outcome) || row.tokenIssued !== (row.outcome === 'ok')
    || row.tokenRetained !== false || row.externalWriteAttempted !== false || row.canSend !== false
    || formRequested !== Object.hasOwn(row, 'formRead')) fail()
  return { commandId, mode, outcome: row.outcome, tokenIssued: row.outcome === 'ok',
    tokenRetained: false, externalWriteAttempted: false, canSend: false, ...(formRequested ? { formRead: formReadView(row.formRead, includeRejection, includeOptions) } : {}) }
}
function initialization(value: unknown, sendEnabled: boolean, connectionTestEnabled: boolean, multiTargetEnabled = false,
  formFieldsReadEnabled = false, savedConnections = false, setupDrafts = false, forTargets = false, credentialRotationEnabled = false) {
  const row = record(value, ['commandId', 'status', 'draft', 'canSend', 'tokenIssued', 'externalWriteAttempted'],
    ['credentialGeneration', 'credentialChangedAt', ...(forTargets && multiTargetEnabled ? ['credentialUnavailable'] : [])])
  if ((row.status !== 'ready' && row.status !== 'initialized') || row.canSend !== false
    || row.tokenIssued !== false || row.externalWriteAttempted !== false
    || (row.status === 'ready' && (Object.hasOwn(row, 'credentialGeneration') || Object.hasOwn(row, 'credentialChangedAt')
      || Object.hasOwn(row, 'credentialUnavailable')))
    || (row.status === 'ready') !== (row.draft === null)) fail()
  // R-71 ⑦.5 has NO display bit here yet: the shipped web bundle parses this reply with a closed key set
  // (apps/web/src/services/integration/yidaInitialization.ts state()), so a reconcileEnabled key would break
  // it whenever the switch is on. The bit ships together with the panel and its tolerant parse (PR-B).
  return { commandId: id(row.commandId), status: row.status,
    ...(row.status === 'initialized' ? credentialStatus(row) : {}),
    draft: row.draft === null ? null : draft(row.draft), canSend: false, tokenIssued: false, externalWriteAttempted: false, sendEnabled,
    // Present only while the switch reads exact 'true'. While OFF the key is absent, so a page still
    // running an older bundle (closed key set without it) keeps working on this backend.
    ...(connectionTestEnabled ? { connectionTestEnabled: true as const } : {}),
    // Y2: same absent-while-OFF rule, so an older bundle keeps its closed key set while the switch is off.
    ...(multiTargetEnabled ? { multiTargetEnabled: true as const } : {}),
    // ADR addendum 2026-11-23: the form-field read bit, same absent-while-OFF rule.
    ...(formFieldsReadEnabled ? { formFieldsReadEnabled: true as const } : {}),
    // Issue #7066: the saved-connection picker bit, same absent-while-OFF rule.
    ...(savedConnections ? { savedConnectionsEnabled: true as const } : {}),
    // Issue #7066 (refresh and continue): the draft autosave/restore bit, same absent-while-OFF rule.
    ...(setupDrafts ? { setupDraftsEnabled: true as const } : {}),
    // Cached targets-v2 pages reject unknown keys, so rotation has its own opt-in.
    ...(credentialRotationEnabled ? { credentialRotationEnabled: true as const } : {}) }
}
// YiDa 发料确认日期回写 recovery reply (slice Y9): ledger ids, closed kinds and fixed codes, the written day and zone.
const writebackKinds = ['skip', 'retryable', 'outcome']
function writebackResult(value: unknown) {
  const row = record(value, ['ledgerId', 'kind'], ['reason', 'code', 'outcome', 'recorded', 'date', 'timeZone', 'recordId'])
  if (typeof row.kind !== 'string' || !writebackKinds.includes(row.kind)) fail()
  const ledgerId = literalId(row.ledgerId)
  if (row.kind === 'skip') {
    const skip = record(value, ['ledgerId', 'kind', 'reason'])
    if (typeof skip.reason !== 'string' || !/^[a-z_]{1,64}$/u.test(skip.reason)) fail()
    return { ledgerId, kind: 'skip', reason: skip.reason }
  }
  if (row.kind === 'retryable') {
    const retry = record(value, ['ledgerId', 'kind', 'code'])
    if (typeof retry.code !== 'string' || !/^[A-Z][A-Z0-9_]{0,95}$/u.test(retry.code)) fail()
    return { ledgerId, kind: 'retryable', code: retry.code }
  }
  const dated = Object.hasOwn(row, 'date')
  // D3-1 (register R-96 ⑦): a written_inactive row is dated and carries the inactive row's record id (an opaque id);
  // no other row carries one.
  const inactive = row.outcome === 'written_inactive'
  const done = record(value, dated ? ['ledgerId', 'kind', 'outcome', 'recorded', 'date', 'timeZone', ...(inactive ? ['recordId'] : [])]
    : ['ledgerId', 'kind', 'outcome', 'recorded'])
  if (typeof done.outcome !== 'string' || !/^[a-z_]{1,64}$/u.test(done.outcome) || typeof done.recorded !== 'boolean'
    || (dated && (typeof done.date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/u.test(done.date) || typeof done.timeZone !== 'string'
      || !done.timeZone || done.timeZone.length > 64)) || (inactive && !dated)) fail()
  return { ledgerId, kind: 'outcome', outcome: done.outcome, recorded: done.recorded,
    ...(dated ? { date: done.date, timeZone: done.timeZone } : {}), ...(inactive ? { recordId: literalId(done.recordId) } : {}) }
}
// D3-1 run report: the counts of written_inactive, row_absent, duplicate_key and kept_existing (every key, zero included)
// and the written_inactive rows with their record ids — recomputed here from the closed result rows. The runtime's own
// report, when present, must equal it as DATA (sameWritebackReport: closed keys, per-key counts, element-wise handles —
// never key order or serialization, so a runtime that lists the counted outcomes in another order still answers); the
// DTO carries the recomputed one on every enabled answer.
const writebackReportCounted = ['written_inactive', 'row_absent', 'duplicate_key', 'kept_existing']
function sameWritebackReport(value: unknown, expected: ReturnType<typeof writebackReport>): boolean {
  const report = record(value, ['counts', 'writtenInactive'])
  const counts = record(report.counts, writebackReportCounted)
  if (writebackReportCounted.some(outcome => counts[outcome] !== expected.counts[outcome])) return false
  const handles = report.writtenInactive
  if (!Array.isArray(handles) || types.isProxy(handles) || handles.length !== expected.writtenInactive.length) return false
  return handles.every((handle: unknown, index: number) => {
    const entry = record(handle, ['ledgerId', 'recordId'])
    return entry.ledgerId === expected.writtenInactive[index].ledgerId && entry.recordId === expected.writtenInactive[index].recordId
  })
}
function writebackReport(results: Array<Record<string, unknown>>) {
  const outcomes = results.filter(result => result.kind === 'outcome')
  return {
    counts: Object.fromEntries(writebackReportCounted.map(outcome => [outcome, outcomes.filter(result => result.outcome === outcome).length])),
    writtenInactive: outcomes.filter(result => result.outcome === 'written_inactive')
      .map(result => ({ ledgerId: result.ledgerId, recordId: result.recordId })),
  }
}
// Y9 sweep cursor: base64url text, at most 2048 characters (the core decodes and judges it; the route bounds it).
const writebackCursor = /^[A-Za-z0-9_-]{1,2048}$/u
function writebackRun(value: unknown) {
  const row = record(value, ['enabled', 'results'], ['stopped', 'next', 'report'])
  if (typeof row.enabled !== 'boolean' || !Array.isArray(row.results) || row.results.length > 100
    || (Object.hasOwn(row, 'stopped') && row.stopped !== 'SWITCH_OFF')
    || (Object.hasOwn(row, 'next') && row.next !== null && (typeof row.next !== 'string' || !writebackCursor.test(row.next)))
    || (Object.hasOwn(row, 'report') && row.enabled !== true)) fail()
  const results = row.results.map(writebackResult)
  const report = row.enabled === true ? writebackReport(results) : undefined
  // A runtime report that is not the one its own rows give is not an answer at all (compared as data, never by key order).
  if (Object.hasOwn(row, 'report') && (report === undefined || !sameWritebackReport(row.report, report))) fail()
  return { enabled: row.enabled, results, ...(report ? { report } : {}), ...(Object.hasOwn(row, 'next') ? { next: row.next } : {}),
    ...(Object.hasOwn(row, 'stopped') ? { stopped: 'SWITCH_OFF' } : {}) }
}
const reconcileCountKeys = ['scanned', 'registered', 'would_register', 'already_reconciled', 'duplicate_remote',
  'own_acknowledged', 'duplicate_with_own', 'own_in_flight', 'observed_for_unknown', 'own_not_sent', 'project_mismatch',
  'key_unmatchable']
const reconcileErrorCodes: unknown[] = [null, 'RETRY', 'THROTTLED', 'RESPONSE', 'TOO_LARGE', 'UNAVAILABLE', 'ABORTED', 'BUDGET', 'TOTAL_CHANGED']
function reconcileInput(value: unknown, multiTarget: boolean): YidaReconciliationInput {
  const input = record(value, ['commandId', 'mode', 'projectNo', 'projectKeyTarget', 'expectedKeyTargets'],
    multiTarget ? ['targetRef', 'pageSize', 'pagesPerStep'] : ['pageSize', 'pagesPerStep'])
  if (typeof input.commandId !== 'string' || !UUID.test(input.commandId)) fail()
  if (input.mode !== 'count' && input.mode !== 'register') fail()
  const projectNo = literalId(input.projectNo)
  if (projectNo.length > 64) fail()
  const targets = input.expectedKeyTargets
  if (!Array.isArray(targets) || targets.length < 1 || targets.length > 32) fail()
  return { commandId: input.commandId, mode: input.mode, projectNo, projectKeyTarget: literalId(input.projectKeyTarget),
    expectedKeyTargets: targets.map((target: unknown) => literalId(target)),
    ...(Object.hasOwn(input, 'targetRef') ? { targetRef: literalId(input.targetRef) } : {}),
    ...(Object.hasOwn(input, 'pageSize') ? { pageSize: integer(input.pageSize, 1, 100) } : {}),
    ...(Object.hasOwn(input, 'pagesPerStep') ? { pagesPerStep: integer(input.pagesPerStep, 1, 10) } : {}) }
}
function reconcileView(value: unknown, runId?: string) {
  const row = record(value, ['runId', 'commandId', 'targetRef', 'mode', 'status', 'nextPageNumber', 'pagesDone', 'totalCountFirst',
    'totalCountLast', 'counts', 'lastErrorCode', 'tokenIssued', 'canSend', 'externalWriteAttempted', 'businessVerified',
    'historyVerified', 'formOwnershipVerified'])
  const counts = record(row.counts, reconcileCountKeys)
  if (typeof row.runId !== 'string' || !UUID.test(row.runId) || (runId !== undefined && row.runId !== runId)
    || typeof row.commandId !== 'string' || !UUID.test(row.commandId) || !['count', 'register'].includes(row.mode as string)
    || !['running', 'completed', 'failed'].includes(row.status as string) || typeof row.tokenIssued !== 'boolean'
    || !reconcileErrorCodes.includes(row.lastErrorCode)
    || [row.canSend, row.externalWriteAttempted, row.businessVerified, row.historyVerified, row.formOwnershipVerified]
      .some(bit => bit !== false)) fail()
  const total = (entry: unknown) => entry === null ? null : integer(entry, 0, 60000)
  return { runId: row.runId, commandId: row.commandId, targetRef: literalId(row.targetRef), mode: row.mode, status: row.status,
    nextPageNumber: integer(row.nextPageNumber, 1, 601), pagesDone: integer(row.pagesDone, 0, 600),
    totalCountFirst: total(row.totalCountFirst), totalCountLast: total(row.totalCountLast),
    counts: Object.fromEntries(reconcileCountKeys.map(key => [key, integer(counts[key], 0, 60000)])),
    lastErrorCode: row.lastErrorCode, tokenIssued: row.tokenIssued, canSend: false, externalWriteAttempted: false,
    businessVerified: false, historyVerified: false, formOwnershipVerified: false }
}
function dto(project: () => unknown) { try { return project() } catch { fail('YIDA_OWNER_HTTP_UNAVAILABLE') } }
function sendError(res: Response, error: unknown) {
  const code = ownErrors.get(error as object) ?? yidaOwnerRuntimeErrorCode(error) ?? yidaSendApprovalErrorCode(error)
    ?? yidaConnectionTestErrorCode(error) ?? yidaSavedConnectionErrorCode(error) ?? yidaSetupDraftErrorCode(error) ?? yidaSheetSourceErrorCode(error) ?? yidaReconciliationErrorCode(error)
  const initializationCode = yidaInitializationErrorCode(error)
  // ENCRYPTION_NOT_READY is 503 like INACTIVE/UNAVAILABLE: a host-configuration readiness refusal,
  // not a conflict with the slot's state.
  const initializationStatus: Readonly<Record<string, number>> = { INPUT: 400, DENIED: 403, CONFLICT: 409, CANCELLED: 409,
    INACTIVE: 503, UNAVAILABLE: 503, ENCRYPTION_NOT_READY: 503, DISABLED: 403, FORM_READ_REQUIRED: 409,
    IDENTITY_ALTERED: 400, REQUIRED_FIELD: 409, APP_MISMATCH: 409, CONNECTION_REVOKED: 409, IMPORT_CREDENTIALS_CHANGED: 409,
    TARGET_UNAVAILABLE: 409, GENERATION_CHANGED: 409, EXECUTOR_MISMATCH: 409, CONNECTION_TEST_REQUIRED: 409,
    ORGANIZATION_MISMATCH: 409, SAME_CREDENTIALS: 409, SENDING_IN_PROGRESS: 409, OPEN_AUTHORIZATIONS: 409, COMMAND_CONFLICT: 409 }
  const initialSuffix = initializationCode?.replace(/^YIDA_INITIALIZATION_/u, '')
  const isInitialization = initialSuffix !== undefined && Object.hasOwn(initializationStatus, initialSuffix)
  const safe = initializationCode === 'YIDA_INITIALIZATION_DRAFT_CHANGED' ? 'YIDA_SETUP_DRAFT_REFRESH_REQUIRED'
    : code === 'YIDA_SEND_APPROVAL_REFRESH_REQUIRED' ? 'YIDA_OWNER_HTTP_REFRESH_REQUIRED'
    : isInitialization ? initializationCode! : code !== undefined && Object.hasOwn(statuses, code) ? code : 'YIDA_OWNER_HTTP_UNAVAILABLE'
  const settingReason = yidaSettingConflictReason(error)
  const fieldIndex = safe === 'YIDA_INITIALIZATION_IDENTITY_ALTERED' ? yidaInitializationFieldIndex(error) : undefined
  if (fieldIndex !== undefined && !res.headersSent && !res.destroyed) {
    res.setHeader(YIDA_FIELD_INDEX_HEADER, String(fieldIndex))
    res.append('Access-Control-Expose-Headers', YIDA_FIELD_INDEX_HEADER)
  }
  if (settingReason && !res.headersSent && !res.destroyed) res.setHeader(YIDA_SETTING_REASON_HEADER, settingReason)
  if (safe === 'YIDA_SETUP_DRAFT_REFRESH_REQUIRED' || safe === 'YIDA_OWNER_HTTP_REFRESH_REQUIRED') {
    if (!res.writableEnded && !res.destroyed) res.status(409).json({ ok: false, error: { code: safe, message: '请刷新页面后重试。' } })
    return
  }
  if (!res.writableEnded && !res.destroyed) res.status(isInitialization ? initializationStatus[initialSuffix!] : statuses[safe]).json({ ok: false, error: { code: safe } })
}
export const yidaOwnerNoStoreMiddleware: RequestHandler = (_req, res, next) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('X-Content-Type-Options', 'nosniff')
  next()
}
export const yidaOwnerJsonOnlyMiddleware: RequestHandler = (req, res, next) => {
  if (req.method === 'POST' && !req.is('application/json')) {
    res.status(415).json({ ok: false, error: { code: 'YIDA_OWNER_HTTP_INPUT' } })
    return
  }
  next()
}
export const yidaOwnerParseErrorHandler: ErrorRequestHandler = (error: unknown, _req, res, _next) => {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    if (!res.writableEnded && !res.destroyed) res.destroy()
    return
  }
  let status = 503
  if (error && typeof error === 'object' && !types.isProxy(error)) {
    const supplied = Object.getOwnPropertyDescriptor(error, 'type')?.value
    if (supplied === 'entity.too.large') status = 413
    else if (supplied === 'entity.parse.failed' || supplied === 'request.aborted' || supplied === 'request.size.invalid') status = 400
    else if (supplied === 'charset.unsupported' || supplied === 'encoding.unsupported') status = 415
  }
  res.setHeader('Cache-Control', 'no-store')
  res.status(status).json({ ok: false, error: { code: status === 503 ? 'YIDA_OWNER_HTTP_UNAVAILABLE' : 'YIDA_OWNER_HTTP_INPUT' } })
}
export { YIDA_OWNER_HTTP_PREFIX } from '../integration/yida-owner-http-observation'
export function createIntegrationYidaOwnerRouter(port: YidaOwnerHttpPort, initializationPort?: YidaInitializationHttpPort,
  connectionTestPort?: YidaConnectionTestHttpPort, sheetSource?: YidaSheetSourceDependencies,
  reconciliationPort?: YidaReconciliationHttpPort, savedConnectionPort?: YidaSavedConnectionHttpPort,
  setupDraftPort?: YidaSetupDraftHttpPort, targetSettings?: YidaTargetSettings): Router {
  const router = Router()
  // Issue #7066 shape bit, read per request (exact 'true' in the saved-connection runtime). OFF = the connection paths
  // fall through to the generic 404 and the test/initialization bodies keep their original closed key sets.
  const savedConnectionsEnabled = () => {
    try { return savedConnectionPort?.enabled() === true && connectionTestPort?.savedConnectionsEnabled?.() === true } catch { return false }
  }
  // Y2 shape bit, read per request (exact 'true' in the owner runtime). OFF = every body below keeps its
  // original closed key set and the new paths fall through to the same 404 as any unknown path.
  const multiTargetEnabled = () => { try { return port.multiTargetEnabled?.() === true } catch { return false } }
  // Issue #7066 setup drafts: same shape-bit rule (OFF = the draft paths fall through to the generic 404).
  const setupDraftsEnabled = () => { try { return setupDraftPort?.enabled() === true } catch { return false } }
  // D17 b (R-88) shape bit: INTEGRATION_YIDA_SHEET_SOURCE_ENABLED exact 'true' (read in the owner runtime). ON while
  // multi-target is OFF = the draft body may name a sheet/view source instead of rowsText, never a targetRef.
  const sheetSourceEnabled = () => { try { return port.sheetSourceEnabled?.() === true } catch { return false } }
  const roleOptIn = (req: Request) => req.headers['x-metasheet-yida-owner-role-version'] === '1' && yidaOwnerRoleEnabled()
  const route = (status: number, operation: (req: Request, operator: YidaOwnerActor, signal: AbortSignal) => Promise<unknown>) =>
    async (req: Request, res: Response) => {
      const controller = new AbortController()
      const aborted = () => controller.abort()
      const closed = () => { if (!res.writableEnded) controller.abort() }
      req.once('aborted', aborted); res.once('close', closed)
      if (req.aborted || res.destroyed) controller.abort()
      const hint = { missing: false }
      try {
        const operator = signedInOperator(req)
        empty(req.query)
        const invoke = () => operation(req, operator, controller.signal)
        const data = await (roleOptIn(req) ? observeYidaMembership(hint, invoke) : invoke())
        if (!res.writableEnded && !res.destroyed) res.status(status).json({ ok: true, data })
      } catch (error) {
        if (hint.missing && !res.headersSent && !res.destroyed) res.setHeader('X-Yida-Owner-Reason', 'YIDA_OWNER_MEMBERSHIP_REQUIRED')
        sendError(res, error)
      } finally { req.removeListener('aborted', aborted); res.removeListener('close', closed) }
    }
  router.post('/drafts', route(201, async (req, operator) => {
    const multi = multiTargetEnabled()
    if (!multi && !sheetSourceEnabled()) {
      const input = record(req.body, ['config', 'rowsText', 'allocation'])
      if (typeof input.rowsText !== 'string' || Buffer.byteLength(input.rowsText, 'utf8') > 128 * 1024) fail()
      requireDraftConfigVersion(input.config)
      const result = await port.prepareDraft(operator, { config: input.config, rowsText: input.rowsText, allocation: input.allocation })
      return dto(() => draft(result))
    }
    // Y2 (switch ON): a named target, and either pasted rowsText or a sheet/view source (never both).
    // D17 b (sheet-source switch ON, multi-target OFF): the same, without a targetRef (slot 1).
    const input = record(req.body, ['config', 'allocation'], multi ? ['rowsText', 'source', 'targetRef'] : ['rowsText', 'source'])
    if (Object.hasOwn(input, 'rowsText') === Object.hasOwn(input, 'source')) fail()
    const targetRef = Object.hasOwn(input, 'targetRef') ? id(input.targetRef) : undefined
    requireDraftConfigVersion(input.config)
    let rowsText: string
    // Source binding (design baseline v2.3 §7.2): only the server-side sheet read can produce one; a pasted body
    // never carries it (the closed body above has no such key), so a pasted draft is always unbound.
    let sourceBinding: YidaSheetSourceBinding | undefined
    if (Object.hasOwn(input, 'rowsText')) {
      if (typeof input.rowsText !== 'string' || Buffer.byteLength(input.rowsText, 'utf8') > 128 * 1024) fail()
      rowsText = input.rowsText
    } else {
      if (!sheetSource) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
      // Drafts need the send switch anyway: while it is off, do not read the sheet at all.
      if (!sendEnabled()) fail('YIDA_OWNER_RUNTIME_DISABLED')
      const source = parseYidaSheetSourceInput(input.source) // pure shape check, no read
      // Owner/target proof BEFORE any sheet or view read: a non-owner (or an unknown target) gets prepareDraft's
      // own refusal and the sheet is never touched. prepareDraft below proves it all again.
      if (!port.proveDraftOwner) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
      await port.proveDraftOwner(operator, targetRef === undefined ? {} : { targetRef })
      // The signed-in operator's own multitable read, never an elevated or plugin read.
      const read = await readYidaSheetSourceRows(req, source, sheetSource, input.config)
      rowsText = read.rowsText
      sourceBinding = read.binding
    }
    const result = await port.prepareDraft(operator, { config: input.config, rowsText, allocation: input.allocation,
      ...(targetRef === undefined ? {} : { targetRef }), ...(sourceBinding === undefined ? {} : { sourceBinding }) })
    return dto(() => draft(result))
  }))
  router.post('/preview', route(200, async (req, operator) => {
    const multi = multiTargetEnabled()
    const input = record(req.body, ['operationId', 'rowKey'], multi ? ['targetRef'] : [])
    const result = await port.preview(operator, { operationId: id(input.operationId), rowKey: id(input.rowKey),
      ...(Object.hasOwn(input, 'targetRef') ? { targetRef: id(input.targetRef) } : {}) })
    return dto(() => preview(result))
  }))
  router.post('/approvals', route(201, async (req, operator) => {
    const multi = multiTargetEnabled()
    const input = record(req.body, ['operationId', 'rowKey', 'confirmationId', 'acknowledgeOnce'],
      ['ttlMs', ...(multi ? ['targetRef', 'planDigest', 'rowPayloadDigest'] : []), ...(roleOptIn(req) ? ['previewDigest'] : [])])
    if (input.acknowledgeOnce !== true) fail()
    const reviewed = Object.hasOwn(input, 'planDigest') || Object.hasOwn(input, 'rowPayloadDigest')
    // The manual panel also covers slot one and pasted rows. Its echo is
    // independent of the managed sheet-only pair.
    const manual = Object.hasOwn(input, 'previewDigest')
    if (reviewed && (!Object.hasOwn(input, 'targetRef') || manual)) fail()
    const result = await port.approve(operator, { operationId: id(input.operationId), rowKey: id(input.rowKey),
      confirmationId: id(input.confirmationId), ...(Object.hasOwn(input, 'ttlMs') ? { ttlMs: integer(input.ttlMs, 1, 900000) } : {}),
      ...(reviewed ? { planDigest: digest(input.planDigest), rowPayloadDigest: digest(input.rowPayloadDigest) } : {}),
      ...(manual ? { previewDigest: digest(input.previewDigest) } : {}),
      ...(Object.hasOwn(input, 'targetRef') ? { targetRef: id(input.targetRef) } : {}) })
    return dto(() => metadata(result, true))
  }))
  router.get('/approvals/:grantId', route(200, async (req, operator) => {
    empty(req.body)
    const result = await port.observe(operator, { grantId: id(req.params.grantId) })
    return dto(() => observation(result))
  }))
  router.post('/approvals/:grantId/revoke', route(200, async (req, operator) => {
    empty(req.body)
    const result = await port.revoke(operator, { grantId: id(req.params.grantId) })
    return dto(() => metadata(result, true))
  }))
  router.post('/submissions', route(200, async (req, operator, signal) => {
    const input = record(req.body, ['grantId', 'submissionId'])
    const result = await port.submit(operator, { grantId: id(input.grantId), submissionId: id(input.submissionId) }, { signal })
    return dto(() => submission(result))
  }))
  // Read only after the initialization port authorized this owner + live admin,
  // so the UI may show the send entry; a display bit, never send authority.
  const sendEnabled = () => { try { return port.sendEnabled() === true } catch { return false } }
  // Same rule for the 测试连接 display bit: shown only on an owner-authorized reply, never authority.
  const connectionTestEnabled = () => { try { return connectionTestPort?.connectionTestEnabled() === true } catch { return false } }
  const credentialRotationEnabled = () => { try { return initializationPort?.credentialRotationEnabled?.() === true } catch { return false } }
  // ADR addendum 2026-11-23: the form-field read. A shape bit for the connection-test body and a display bit, never
  // authority (the runtime re-reads the switch before any DB work and again right before the exchange).
  const formFieldsReadEnabled = () => { try { return connectionTestPort?.formFieldsReadEnabled?.() === true } catch { return false } }
  // R-71 ⑦.5 route gate: read per request (exact 'true' in the reconciliation runtime). Not a display bit (see initialization()).
  const reconcileEnabled = () => { try { return reconciliationPort?.reconcileEnabled() === true } catch { return false } }
  const whenRoleOptedIn = (handler: RequestHandler): RequestHandler => (req, res, next) =>
    roleOptIn(req) ? handler(req, res, next) : next()
  router.get('/owner-activity', whenRoleOptedIn(route(200, async (req, operator, signal) => {
    empty(req.body)
    if (!targetSettings) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
    const activity = await targetSettings.ownerActivity(operator, signal)
    if (!activity) fail('YIDA_OWNER_MEMBERSHIP_REQUIRED')
    return activity
  })))
  router.get('/initialization', route(200, async (req, operator, signal) => {
    empty(req.body)
    if (!initializationPort) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
    const forTargets = targetAvailability(req)
    const includeRotation = req.headers['x-metasheet-yida-credential-rotation-version'] === '1'
    const result = await initializationPort.status(operator, { signal }, forTargets)
    return dto(() => ({
      ...initialization(result, sendEnabled(), connectionTestEnabled(), multiTargetEnabled(), formFieldsReadEnabled(),
        savedConnectionsEnabled(), setupDraftsEnabled(), forTargets, includeRotation && credentialRotationEnabled()),
      ...(roleOptIn(req) ? { ownerRoleEnabled: true } : {}),
    }))
  }))
  router.post('/initialization', route(201, async (req, operator, signal) => {
    let body: unknown = req.body
    const options: { signal: AbortSignal; expectedDraftVersion?: number } = { signal }
    if (setupDraftsEnabled()) {
      const { expectedDraftVersion, ...candidate } = record(body, ['commandId', 'draft', 'attestation'],
        ['material', 'connectionId', 'expectedDraftVersion'])
      if (expectedDraftVersion == null) fail('YIDA_SETUP_DRAFT_REFRESH_REQUIRED')
      options.expectedDraftVersion = integer(expectedDraftVersion, 0, 2147483647)
      body = candidate
    }
    const input = initializationBody(body, savedConnectionsEnabled())
    if (!initializationPort) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
    const result = await initializationPort.initialize(operator, input, options)
    return dto(() => {
      const view = initialization(result, sendEnabled(), connectionTestEnabled(), multiTargetEnabled(), formFieldsReadEnabled(),
        savedConnectionsEnabled(), setupDraftsEnabled())
      if (view.status !== 'initialized' || view.credentialGeneration !== undefined) fail()
      return view
    })
  }))
  router.post('/credential-rotation', route(200, async (req, operator, signal) => {
    const body = record(req.body, ['commandId', 'targetRef', 'connectionId', 'expectedGeneration', 'executor', 'confirm'])
    if (body.confirm !== true) fail()
    const commandId = id(body.commandId), targetRef = id(body.targetRef)
    const expectedGeneration = integer(body.expectedGeneration, 1, 2147483646)
    if (!initializationPort?.rotateCredentials) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
    const result = await initializationPort.rotateCredentials(operator, { commandId, targetRef, expectedGeneration,
      connectionId: id(body.connectionId), executor: credential(body.executor, 128), confirm: true }, { signal })
    return dto(() => {
      const row = record(result, ['commandId', 'targetRef', 'credentialGeneration'])
      if (row.commandId !== commandId || row.targetRef !== targetRef || row.credentialGeneration !== expectedGeneration + 1) fail()
      return { commandId, targetRef, credentialGeneration: expectedGeneration + 1 }
    })
  }))
  // Y2: list / register additional targets. While OFF these fall through to the generic 404 below.
  const whenMultiTarget = (handler: RequestHandler): RequestHandler => (req, res, next) => {
    if (!multiTargetEnabled()) { next(); return }
    return handler(req, res, next)
  }
  router.post('/submissions/retry', whenMultiTarget(route(200, async (req, operator, signal) => {
    const input = record(req.body, ['grantId', 'submissionId', 'acknowledgeOnce'])
    if (input.acknowledgeOnce !== true) fail()
    const result = await port.submit(operator, { grantId: id(input.grantId), submissionId: id(input.submissionId),
      retryConfirmed: true }, { signal })
    return dto(() => submission(result))
  })))
  // Resolve the authoritative target list before any sheet read. The server owns the configuration,
  // bindings and preview, the client selects only one version and one record per operation.
  function settingRoute(kind: 'list' | 'save' | 'state' | 'draft' | 'history' | 'review' | 'edit-drafts') {
    return whenMultiTarget(route(200, async (req, operator, signal) => {
      if (!sheetSource || !initializationPort?.targets || !targetSettings) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
      const data = await initializationPort.targets(operator, { signal })
      const { targets } = targetsView(data)
      const perform = (input: Parameters<YidaTargetSettings['execute']>[4]) =>
        targetSettings.execute(req, operator, sheetSource, targets, input, signal, async supplied => {
          const result = await port.prepareDraft(operator, supplied)
          return draft(result)
        })
      if (kind === 'edit-drafts') {
        const body = record(req.body, ['kind', 'sheetId'], ['targetRef', 'expectedVersion', 'draft', 'registrationId'])
        const task = captureYidaEditAction(body)
        const result = await perform({ kind, sheetId: literalId(body.sheetId), task })
        return dto(() => {
          if (task.kind === 'list') {
            const { registrationId, drafts } = record(result, ['registrationId', 'drafts'])
            if (!Array.isArray(drafts) || drafts.length > 17) fail()
            return { registrationId: literalId(registrationId), drafts: drafts.map(value => {
              const row = record(value, ['targetRef', 'version', 'draft', 'connectionRevoked'])
              if (typeof row.connectionRevoked !== 'boolean') fail()
              return { targetRef: row.targetRef === '' ? '' : id(row.targetRef), version: integer(row.version, 1, 2147483647),
                draft: captureYidaTargetEditDraftContent(row.draft), connectionRevoked: row.connectionRevoked }
            }) }
          }
          if (task.kind === 'save') {
            const version = integer(record(result, ['version']).version, 1, 2147483647)
            if (task.expectedVersion && version !== task.expectedVersion + 1) fail()
            return { version }
          }
          if (record(result, ['discarded']).discarded !== true) fail()
          return { discarded: true }
        })
      }
      if (kind === 'list') {
        // Asked for by name: a page loaded before this rejects a second key in the reply.
        const body = record(req.body, ['sheetId'], ['withColumns'])
        const withColumns = Object.hasOwn(body, 'withColumns')
        if (withColumns && body.withColumns !== true) fail()
        return perform({ kind, sheetId: literalId(body.sheetId), ...(withColumns ? { withColumns } : {}) })
      }
      if (kind === 'history' || kind === 'review') {
        const body = record(req.body, ['sheetId', 'targetRef', 'version', ...(kind === 'history'
          ? ['recordIds'] : ['recordId', 'ledgerId', 'reviewToken', 'confirmReviewed'])])
        const scope = { sheetId: literalId(body.sheetId), targetRef: id(body.targetRef), version: integer(body.version, 1, 2147483647) }
        if (kind === 'review') {
          if (body.confirmReviewed !== true) fail()
          return perform({ kind, ...scope, recordId: literalId(body.recordId), ledgerId: id(body.ledgerId),
            reviewToken: digest(body.reviewToken) })
        }
        if (!Array.isArray(body.recordIds) || !body.recordIds.length || body.recordIds.length > 20) fail()
        const recordIds = body.recordIds.map(literalId)
        if (new Set(recordIds).size !== recordIds.length) fail()
        // An older page parses this reply with a closed key set, so only a page that asks gets the retry locator.
        return perform({ kind, ...scope, recordIds, locateRetry: req.headers['x-metasheet-yida-history-version'] === '2' })
      }
      if (kind === 'draft') {
        const body = record(req.body, ['sheetId', 'targetRef', 'recordId'], ['version'])
        if (body.version == null) fail('YIDA_OWNER_HTTP_REFRESH_REQUIRED')
        if (!sendEnabled()) fail('YIDA_OWNER_RUNTIME_DISABLED')
        return perform({ kind, sheetId: literalId(body.sheetId), targetRef: id(body.targetRef),
          version: integer(body.version, 1, 2147483647), recordId: literalId(body.recordId) })
      }
      const keys = ['sheetId', 'targetRef', 'enabled']
      const body = kind === 'state' ? record(req.body, keys, ['expectedVersion']) : record(req.body,
        [...keys, 'name', 'config', 'columns', 'connectionId', 'confirmRequired'], ['expectedVersion', 'viewId', 'reread', 'expectedDraftVersion', 'registrationId'])
      if (body.expectedVersion == null) fail('YIDA_OWNER_HTTP_REFRESH_REQUIRED')
      if (typeof body.enabled !== 'boolean') fail()
      const scope = { sheetId: literalId(body.sheetId), targetRef: id(body.targetRef), enabled: body.enabled,
        expectedVersion: integer(body.expectedVersion, kind === 'state' ? 1 : 0, 2147483646) }
      if (kind === 'state') return perform({ kind, ...scope })
      const draftsOn = setupDraftsEnabled()
      if (draftsOn ? body.expectedDraftVersion == null || body.registrationId == null
        : Object.hasOwn(body, 'expectedDraftVersion') || Object.hasOwn(body, 'registrationId')) fail('YIDA_OWNER_HTTP_REFRESH_REQUIRED')
      const observed = draftsOn ? { registrationId: literalId(body.registrationId), expectedDraftVersion: integer(body.expectedDraftVersion, 0, 2147483647) } : {}
      if (body.confirmRequired !== true) fail()
      const reread = (['retry', 'failed', 'changed'] as const).find(value => value === body.reread)
      if (Object.hasOwn(body, 'reread') && !reread) fail()
      if (!savedConnectionsEnabled() || !connectionTestEnabled() || !formFieldsReadEnabled()) fail('YIDA_CONNECTION_TEST_DISABLED')
      return perform({ kind, ...scope, ...observed, reread, definition: { name: connectionName(body.name), config: body.config,
        columns: body.columns, connectionId: id(body.connectionId),
        ...(Object.hasOwn(body, 'viewId') ? { viewId: literalId(body.viewId) } : {}) } })
    }))
  }
  router.post('/target-settings/list', settingRoute('list'))
  router.post('/target-settings/save', settingRoute('save'))
  router.post('/target-settings/state', settingRoute('state'))
  router.post('/target-settings/draft', settingRoute('draft'))
  router.post('/target-settings/history', settingRoute('history'))
  router.post('/target-settings/review', settingRoute('review'))
  router.get('/targets', whenMultiTarget(route(200, async (req, operator, signal) => {
    empty(req.body)
    if (!initializationPort?.targets) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
    const result = await initializationPort.targets(operator, { signal })
    return dto(() => targetsView(result, targetAvailability(req)))
  })))
  router.post('/targets', whenMultiTarget(route(201, async (req, operator, signal) => {
    const { sheetId, registrationId, expectedDraftVersion, ...candidate } = record(req.body, ['commandId', 'draft', 'attestation'],
      ['material', 'connectionId', 'sheetId', 'registrationId', 'expectedDraftVersion'])
    const options: { signal: AbortSignal; sheetId?: string; registrationId?: string; expectedDraftVersion?: number } = { signal }
    if (setupDraftsEnabled()) {
      if (sheetId == null || registrationId == null || expectedDraftVersion == null) fail('YIDA_OWNER_HTTP_REFRESH_REQUIRED')
      if (!sheetSource) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
      options.sheetId = literalId(sheetId)
      options.registrationId = literalId(registrationId)
      options.expectedDraftVersion = integer(expectedDraftVersion, 0, 2147483647)
      await assertYidaTargetSheetAccess(req, operator, sheetSource, options.sheetId)
    } else if (sheetId !== undefined || registrationId !== undefined || expectedDraftVersion !== undefined) fail('YIDA_OWNER_HTTP_REFRESH_REQUIRED')
    const input = initializationBody(candidate, savedConnectionsEnabled())
    if (!initializationPort?.registerTarget) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
    const result = await initializationPort.registerTarget(operator, input, options)
    return dto(() => targetsView(result, targetAvailability(req)))
  })))
  // YiDa 发料确认日期回写 owner recovery entry (design baseline v2.3 §7.3, D5 b / D9; slice Y9). While the write-back
  // switch is OFF (exact 'true' only, read by the plugin core's own predicate through the runtime) the path falls
  // through to the same generic 404 as any unknown path. ON: a closed body — optional `ledgerIds` (1..100 of this
  // owner's ledger rows), optional `limit` (1..100) and, without ledgerIds only, optional `after` (the previous
  // answer's `next`: a batch run is one page of a sweep — start without `after`, follow `next` until it is null) — and
  // one bounded, idempotent run; the runtime proves the live owner first and every row is re-checked under its sheet
  // lease. A tampered cursor, or one that carries the CURRENT target set's digest but names an unlisted target, gets
  // 400; a cursor issued under another target set gets 409 (YIDA_ISSUE_CONFIRM_CURSOR_STALE: restart without `after`) —
  // that includes a cursor whose own target was removed from the list (the list changed); a well-formed cursor on a
  // listed target only moves the start. Never the send switch, never a send.
  const issueConfirmWritebackEnabled = () => { try { return port.issueConfirmWritebackEnabled?.() === true } catch { return false } }
  const whenIssueConfirmWriteback = (handler: RequestHandler): RequestHandler => (req, res, next) => {
    if (!issueConfirmWritebackEnabled()) { next(); return }
    return handler(req, res, next)
  }
  router.post('/issue-confirm-writeback', whenIssueConfirmWriteback(route(200, async (request, operator) => {
      const input = record(request.body, [], ['ledgerIds', 'limit', 'after'])
      let ledgerIds: string[] | undefined
      if (Object.hasOwn(input, 'ledgerIds')) {
        if (!Array.isArray(input.ledgerIds) || types.isProxy(input.ledgerIds) || input.ledgerIds.length < 1 || input.ledgerIds.length > 100) fail()
        ledgerIds = input.ledgerIds.map(value => literalId(value))
        if (new Set(ledgerIds).size !== ledgerIds.length) fail()
      }
      const limit = Object.hasOwn(input, 'limit') ? integer(input.limit, 1, 100) : undefined
      let after: string | undefined
      if (Object.hasOwn(input, 'after')) {
        // Batch mode only: a cursor together with named rows is refused, never one of them ignored.
        if (typeof input.after !== 'string' || !writebackCursor.test(input.after) || ledgerIds) fail()
        after = input.after
      }
      if (!port.issueConfirmWriteback) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
      const result = await port.issueConfirmWriteback(operator, { ...(ledgerIds ? { ledgerIds } : {}), ...(limit === undefined ? {} : { limit }),
        ...(after === undefined ? {} : { after }) })
      return dto(() => writebackRun(result))
  })))
  // Owner-run connection test. Only an explicit add-connection candidate may follow initialization.
  // The runtime authorizes; the route
  // only closes the body and the DTO. No send authority, no form write, nothing persisted; with its own
  // switch ON it may also read the named form's component definitions once (ADR addendum 2026-11-23).
  router.post('/initialization/connection-test', route(200, async (req, operator, signal) => {
    const input = connectionTestInput(req.body, formFieldsReadEnabled(), savedConnectionsEnabled())
    if (!connectionTestPort) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
    if (input.mode === 'candidate' && input.purpose === 'add-connection' && !connectionTestEnabled()) fail('YIDA_CONNECTION_TEST_DISABLED')
    const result = await connectionTestPort.test(operator, input, { signal })
    const includeRejection = req.headers['x-metasheet-yida-form-read-version'] === '2'
    // A header of its own rather than version 3: an older server that knows only '2' keeps sending the rejection.
    const includeOptions = req.headers['x-metasheet-yida-form-read-options'] === '1'
    return dto(() => connectionTestView(result, input.commandId, Object.hasOwn(input, 'form'), input.mode, includeRejection, includeOptions))
  }))
  // Issue #7066: named application connections. While the switch is OFF every path falls through to the generic 404.
  // No network on any of them; save/replace need this owner's just-passed candidate test of the same material.
  const whenSavedConnections = (handler: RequestHandler): RequestHandler => (req, res, next) => {
    if (!savedConnectionsEnabled()) { next(); return }
    return handler(req, res, next)
  }
  router.get('/connections', whenSavedConnections(route(200, async (req, operator) => {
    empty(req.body)
    const result = await savedConnectionPort!.list(operator)
    return dto(() => savedConnectionList(result))
  })))
  router.post('/connections', whenSavedConnections(route(201, async (req, operator) => {
    // R-107 revision: a connection may be saved without an organization (key absent); a present value stays a literal id.
    const body = record(req.body, ['name', 'appType', 'material'], ['organizationId'])
    const result = await savedConnectionPort!.save(operator, { name: connectionName(body.name), appType: yidaPathId(body.appType),
      ...(Object.hasOwn(body, 'organizationId') ? { organizationId: literalId(body.organizationId) } : {}),
      material: connectionMaterial(body.material) })
    return dto(() => savedConnectionSummary(result))
  })))
  // Only the server can resolve the original application, executor and initialized target.
  router.post('/connections/from-initialized', whenSavedConnections(route(200, async (req, operator, signal) => {
    const body = record(req.body, ['commandId', 'name', 'confirm'])
    if (body.confirm !== true) fail()
    const commandId = id(body.commandId)
    const name = connectionName(body.name)
    if (!initializationPort?.createConnectionFromInitialized) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
    const result = await initializationPort.createConnectionFromInitialized(operator, { commandId, name, confirm: true }, { signal })
    return dto(() => savedConnectionSummary(result))
  })))
  router.post('/connections/:connectionId/replace', whenSavedConnections(route(200, async (req, operator) => {
    const body = record(req.body, ['expectedVersion', 'material'])
    const connectionId = id(req.params.connectionId)
    const result = await savedConnectionPort!.replace(operator, connectionId, { expectedVersion: integer(body.expectedVersion, 1, 2147483647),
      material: connectionMaterial(body.material) })
    const summary = dto(() => savedConnectionSummary(result)) as ReturnType<typeof savedConnectionSummary>
    if (summary.connectionId !== connectionId) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
    return summary
  })))
  router.post('/connections/:connectionId/revoke', whenSavedConnections(route(200, async (req, operator) => {
    const body = record(req.body, ['expectedVersion'])
    const connectionId = id(req.params.connectionId)
    const result = await savedConnectionPort!.revoke(operator, connectionId, { expectedVersion: integer(body.expectedVersion, 1, 2147483647) })
    return dto(() => {
      const row = record(result, ['connectionId', 'revoked'])
      if (row.connectionId !== connectionId || row.revoked !== true) fail()
      return { connectionId, revoked: true }
    })
  })))
  // Issue #7066 (refresh and continue): the admin's draft for the slot's current target form. While the switch is OFF
  // every path falls through to the generic 404. No network; the runtime re-proves the 测试连接 authority per call.
  const whenSetupDrafts = (handler: RequestHandler): RequestHandler => (req, res, next) => {
    if (!setupDraftsEnabled()) { next(); return }
    return handler(req, res, next)
  }
  router.post('/target-settings/edit-drafts', whenSetupDrafts(settingRoute('edit-drafts')))
  router.get('/initialization/draft', whenSetupDrafts(route(200, async (req, operator) => {
    empty(req.body)
    const result = await setupDraftPort!.read(operator)
    return dto(() => setupDraftView(result))
  })))
  router.post('/initialization/draft', whenSetupDrafts(route(200, async (req, operator) => {
    const body = record(req.body, ['commandId', 'content'], ['expectedVersion'])
    if (req.headers['x-metasheet-yida-setup-draft-version'] !== '2' || body.expectedVersion == null) fail('YIDA_SETUP_DRAFT_REFRESH_REQUIRED')
    const commandId = id(body.commandId)
    const result = await setupDraftPort!.write(operator, { commandId, expectedVersion: integer(body.expectedVersion, 0, 2147483647),
      content: body.content })
    return dto(() => {
      const row = record(result, ['commandId', 'version', 'updatedAt'])
      if (row.commandId !== commandId) fail()
      return { commandId, version: integer(row.version, 1, 2147483647), updatedAt: isoTime(row.updatedAt) }
    })
  })))
  router.post('/initialization/draft/discard', whenSetupDrafts(route(200, async (req, operator) => {
    const body = record(req.body, ['commandId'], ['expectedVersion'])
    if (req.headers['x-metasheet-yida-setup-draft-version'] !== '2' || body.expectedVersion == null) fail('YIDA_SETUP_DRAFT_REFRESH_REQUIRED')
    const commandId = id(body.commandId)
    const result = await setupDraftPort!.discard(operator, { commandId, expectedVersion: integer(body.expectedVersion, 1, 2147483647) })
    return dto(() => {
      const row = record(result, ['commandId', 'discarded'])
      if (row.commandId !== commandId || row.discarded !== true) fail()
      return { commandId, discarded: true }
    })
  })))
  // R-71 ⑦.5 cut-over reconciliation. While its switch is OFF all three paths fall through to the generic 404 below
  // (a feature that is off is not visible); the runtime checks the switch again (DISABLED) as depth.
  const whenReconcile = (handler: RequestHandler): RequestHandler => (req, res, next) => {
    if (!reconcileEnabled()) { next(); return }
    return handler(req, res, next)
  }
  router.post('/reconciliations', whenReconcile(route(200, async (req, operator, signal) => {
    const input = reconcileInput(req.body, multiTargetEnabled())
    if (!reconciliationPort) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
    const result = await reconciliationPort.step(operator, input, { signal })
    return dto(() => reconcileView(result))
  })))
  // Owner-only abandon of the target's running run (failed / ABORTED, resumable by its own commandId).
  router.post('/reconciliations/abandon', whenReconcile(route(200, async (req, operator, signal) => {
    const body = record(req.body, [], multiTargetEnabled() ? ['targetRef'] : [])
    const input = Object.hasOwn(body, 'targetRef') ? { targetRef: literalId(body.targetRef) } : {}
    if (!reconciliationPort) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
    const result = await reconciliationPort.abandon(operator, input, { signal })
    return dto(() => reconcileView(result))
  })))
  router.get('/reconciliations/:runId', whenReconcile(route(200, async (req, operator, signal) => {
    empty(req.body)
    const runId = req.params.runId
    if (typeof runId !== 'string' || !UUID.test(runId)) fail()
    if (!reconciliationPort) fail('YIDA_OWNER_HTTP_UNAVAILABLE')
    const result = await reconciliationPort.inspect(operator, { runId }, { signal })
    return dto(() => reconcileView(result, runId))
  })))
  router.use((_req, res) => { res.status(404).json({ ok: false, error: { code: 'NOT_FOUND' } }) })
  return router
}

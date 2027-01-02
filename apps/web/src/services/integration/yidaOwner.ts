import { onAuthPrincipalChange, readAuthSessionSignature, readStoredToken, TOKEN_KEYS } from '../../composables/authPrincipal'
import { EXPLICIT_SESSION_ORG_KEY } from '../../utils/explicitSessionOrg'
import { registrationRows, targetConfig, yidaClosedReasons, yidaSettingReason, type YidaClosedReason, type YidaSettingReason, type YidaSheetMapping, type YidaTargetConfig,
  type YidaTargetDraftInput, type YidaTargetSave, type YidaTargetSetting, type YidaTargetState } from './yidaTargetSettings'
import { YIDA_SEND_REQUEST_MAX_BYTES } from './yidaSendBudget'
import { membershipRefused, YIDA_MEMBERSHIP_REQUIRED, YIDA_ROLE_HEADERS } from './yidaOwnerActivity'

export type YidaEditDestination = { connectionId: string; appType: string; formUuid: string }
export type YidaEditDraftContent = YidaEditDestination & {
  name: string
  viewId: string
  enabled: boolean
  reviewRef: string
  baseVersion: number
  rows: Omit<YidaSheetMapping, 'label' | 'requiredByForm' | 'formOptions' | 'filled' | 'edited'>[]
}
export type YidaEditDraft = { targetRef: string; version: number; draft: YidaEditDraftContent; connectionRevoked: boolean }
type EditScope = { sheetId: string; registrationId: string; targetRef: string; expectedVersion: number }
const editDraftPath = '/target-settings/edit-drafts'

export interface YidaOwnerDraftInput {
  readonly config: unknown
  readonly rowsText: string
  readonly allocation: unknown
}
export interface YidaOwnerDraft {
  readonly targetRef: string
  readonly operationId: string
  readonly status: 'unverified'
  readonly identityKind: 'local-unverified'
  readonly canSend: false
  readonly canApply: false
  readonly tokenIssued: false
  readonly externalWriteAttempted: false
  readonly rowCount: number
  readonly rows: readonly Readonly<{ rowKey: string; index: number }>[]
  readonly reused: boolean
}
export interface YidaOwnerSelection {
  readonly operationId: string
  readonly rowKey: string
  /** Y2 (server multi-target switch ON only): the owner-picked approved target. */
  readonly targetRef?: string
}
/** Y2: one owner-attested target as the server lists it (owner-authorized, no-store reply). */
export interface YidaOwnerTarget {
  readonly slot: number
  /** An available target without a generation on the wire uses its original credentials. */
  readonly credentialGeneration?: number
  readonly credentialChangedAt?: string
  readonly credentialUnavailable?: true
  readonly targetRef: string
  readonly appType: string
  readonly formUuid: string
}
export interface YidaOwnerSheetSource {
  readonly kind: 'sheet'
  readonly sheetId: string
  readonly viewId?: string
  readonly columns: readonly Readonly<{ fieldId: string; source: string }>[]
}
/** Y2 draft: a named target and either pasted rowsText or a sheet/view source (never both). */
export interface YidaOwnerTargetedDraftInput {
  readonly targetRef: string
  readonly config: unknown
  readonly allocation: unknown
  readonly rowsText?: string
  readonly source?: YidaOwnerSheetSource
}
export interface YidaOwnerPreview extends YidaOwnerSelection {
  readonly planDigest: string
  readonly rowPayloadDigest: string
  readonly target: Readonly<{
    targetRef: string
    identityKind: 'owner-attested-single-target'
    evidenceVersion: 1
    reviewRef: string
    organizationId?: string
    appType: string
    formUuid: string
  }>
  readonly payload: Readonly<Record<string, string | number | boolean | readonly string[]>>
  readonly policy: Readonly<{
    intent: 'create'
    maxAttempts: 1
    maxTtlMs: 900000
    requiresExplicitConfirmation: true
    unknownMustNotRetry: true
  }>
  readonly canSend: false
  readonly externalWriteAttempted: false
}
export type YidaOwnerApprovalInput = YidaOwnerSelection & {
  readonly confirmationId: string
  readonly acknowledgeOnce: true
  readonly ttlMs?: number
} & (
  | { readonly planDigest?: never; readonly rowPayloadDigest?: never; readonly previewDigest?: string }
  | { readonly targetRef: string; readonly previewDigest?: never } & Pick<YidaOwnerPreview, 'planDigest' | 'rowPayloadDigest'>
)
export interface YidaOwnerApproval {
  readonly grantId: string
  readonly operationId: string
  readonly rowKey: string
  readonly targetRef: string
  readonly approvedAt: number
  readonly expiresAt: number
  readonly maxAttempts: 1
  readonly remainingAttempts: 0 | 1
  readonly status: 'approved' | 'expired' | 'revoked' | 'admitted'
  readonly revoked: boolean
  readonly admissionId: string | null
  readonly ledgerId: string | null
  readonly canSend: false
  readonly externalWriteAttempted: false
}
export type YidaOwnerDeliveryStatus = 'prepared' | 'dispatching' | 'acknowledged' | 'outcome_unknown' | 'not_sent'
export const YIDA_HISTORY_PAGE_SIZE = 20
type HistoryScope = Pick<YidaTargetSetting, 'sheetId' | 'targetRef' | 'version'>
type HistoryQuery = HistoryScope & { readonly recordIds: readonly string[] }
type HistoryReview = HistoryScope & {
  readonly recordId: string
  readonly ledgerId: string
  readonly reviewToken: string
  readonly confirmReviewed: true
}
type HistoryCell = string | number | boolean | null
export interface YidaHistoryItem {
  readonly recordId: string
  readonly sourceKind: 'plm' | 'sheet'
  readonly ledgerId: string | null
  readonly status: YidaOwnerDeliveryStatus | 'reconciled_existing' | 'unsubmitted' | 'filtered'
  readonly updatedAt: string | null
  readonly settingVersion: number
  readonly comparison: 'none' | 'unchanged' | 'changed' | 'reviewed' | 'unavailable'
  readonly changes: readonly Readonly<{ fieldId: string; before: HistoryCell; after: HistoryCell }>[]
  readonly reviewToken: string | null
  readonly reviewedAt: string | null
  /** Only on a prepared delivery. Locates its authorization; never proves that a retry is allowed. */
  readonly grantId?: string
  /** The row or the target's filter changed after the authorization, so the server will refuse its retry. */
  readonly sourceChanged?: true
}
export interface YidaOwnerObservation {
  /** Present only for the approver when the server proves a prepared delivery failed before creation. */
  readonly retryAvailable?: true
  readonly approval: YidaOwnerApproval
  readonly delivery: Readonly<{ id: string; status: YidaOwnerDeliveryStatus; durable: true }> | null
}
export interface YidaOwnerSubmissionInput {
  readonly grantId: string
  readonly submissionId: string
}
export interface YidaOwnerSubmission extends YidaOwnerObservation {
  readonly reused: boolean
  readonly status: YidaOwnerDeliveryStatus | 'state_unconfirmed' | 'not_started'
  readonly externalWriteAttempted: boolean
  readonly businessVerified: false
  readonly durable: boolean
}
export type YidaOwnerApprovalResult = YidaOwnerApproval & Readonly<{ reused: boolean }>
export const YIDA_APPROVER_REQUIRED = '只有批准此行的人才能提交或重试。未使用的授权可以撤销后重新批准。'
export const YIDA_PREVIEW_STALE = '预览已失效，请重新预览后再批准。'

const prefix = '/api/integration/yida-owner-send'
const maximumBodyBytes = 1024 * 1024
// Client wait budgets, not server completion guarantees. Every call waits 15 s except the one
// POST /submissions, which waits 60 s: after admission the server may need its status-line limit
// (10 s), its body limit (5 s) and the ledger write, and since #6736 an admitted send finishes even
// when this page stops waiting. Running out of budget only ends the wait here; the durable record
// decides the outcome, so read it before anything else. Nothing is retried or refreshed for you.
const requestTimeoutMs = 15000
const SUBMISSION_TIMEOUT_MS = 60000
const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/u
const deliveryStates: readonly YidaOwnerDeliveryStatus[] = ['prepared', 'dispatching', 'acknowledged', 'outcome_unknown', 'not_sent']
const errorStatuses: Readonly<Record<string, readonly number[]>> = Object.freeze({
  UNAUTHORIZED: [401], NOT_FOUND: [404],
  YIDA_OWNER_HTTP_INPUT: [400, 413, 415], YIDA_OWNER_HTTP_REFRESH_REQUIRED: [409], YIDA_OWNER_HTTP_DENIED: [403], YIDA_OWNER_HTTP_UNAVAILABLE: [503],
  YIDA_OWNER_RUNTIME_INPUT: [400], YIDA_OWNER_RUNTIME_DISABLED: [403], YIDA_OWNER_RUNTIME_INACTIVE: [503],
  YIDA_OWNER_RUNTIME_UNAVAILABLE: [503], YIDA_OWNER_RUNTIME_CANCELLED: [409],
  YIDA_SEND_APPROVAL_INPUT: [400], YIDA_SEND_APPROVAL_NOT_FOUND: [404], YIDA_SEND_APPROVAL_CONFLICT: [409],
  YIDA_SEND_APPROVAL_EXPIRED: [409], YIDA_SEND_APPROVAL_REVOKED: [409], YIDA_SEND_APPROVAL_CANCELLED: [409],
  YIDA_SEND_APPROVAL_UNAVAILABLE: [503], YIDA_SEND_APPROVAL_APPROVER_MISMATCH: [403],
  YIDA_SEND_APPROVAL_PREVIEW_STALE: [409],
  // Gate 4 (R-71 ⑦.2): the selected row exceeds the shared send budget; nothing was approved.
  YIDA_SEND_APPROVAL_LIMIT: [422],
  // Identity fence (design baseline v2.3 §3.3, D16): this material row was already created under the target.
  YIDA_SEND_APPROVAL_IDENTITY_RESERVED: [409],
  // Generated-layout seal (P1, 2026-11-08): the target's generated template layout is already sealed and this draft's differs.
  YIDA_SEND_APPROVAL_GENERATED_LAYOUT_CONFLICT: [409],
  // Source validation (slice YE, 2026-11-08): the draft is refused for good as it stands (fixed, not retryable); no draft saved.
  YIDA_SEND_APPROVAL_SOURCE_UNBOUND: [422], YIDA_SEND_APPROVAL_SOURCE_PROJECT_MISMATCH: [422],
  YIDA_SEND_APPROVAL_SOURCE_KEY_MISMATCH: [422], YIDA_SEND_APPROVAL_SOURCE_KEY_FIELD_MISMATCH: [422],
  YIDA_SEND_APPROVAL_SOURCE_OPTION_UNMAPPED: [422], YIDA_SEND_APPROVAL_SOURCE_REQUIRED_EMPTY: [422],
  // Y2 target list and sheet/view source.
  YIDA_INITIALIZATION_INPUT: [400], YIDA_INITIALIZATION_DENIED: [403], YIDA_INITIALIZATION_DISABLED: [403],
  YIDA_INITIALIZATION_CONFLICT: [409], YIDA_INITIALIZATION_CANCELLED: [409], YIDA_INITIALIZATION_INACTIVE: [503],
  YIDA_INITIALIZATION_UNAVAILABLE: [503], YIDA_INITIALIZATION_APP_MISMATCH: [409],
  YIDA_INITIALIZATION_CONNECTION_REVOKED: [409], YIDA_INITIALIZATION_FORM_READ_REQUIRED: [409],
  YIDA_INITIALIZATION_ENCRYPTION_NOT_READY: [503], YIDA_CONNECTION_TEST_DISABLED: [403],
  YIDA_SETUP_DRAFT_INPUT: [400], YIDA_SETUP_DRAFT_DISABLED: [403], YIDA_SETUP_DRAFT_DENIED: [403],
  YIDA_SETUP_DRAFT_CONFLICT: [409], YIDA_SETUP_DRAFT_REFRESH_REQUIRED: [409], YIDA_SETUP_DRAFT_UNAVAILABLE: [503],
  YIDA_SHEET_SOURCE_INPUT: [400], YIDA_SHEET_SOURCE_DENIED: [403], YIDA_SHEET_SOURCE_NOT_FOUND: [404],
  YIDA_SHEET_SOURCE_DATE_MAPPING: [422], YIDA_SHEET_SOURCE_LIMIT: [422], YIDA_SHEET_SOURCE_UNSUPPORTED: [422], YIDA_SHEET_SOURCE_UNAVAILABLE: [503],
})
export class YidaOwnerClientError extends Error {
  readonly code: string
  /** The named cause of a refused target setting, when the server gave one. */
  readonly reason?: YidaSettingReason
  constructor(code: string, reason?: YidaSettingReason) {
    super(code); this.name = 'YidaOwnerClientError'; this.code = code
    if (reason) this.reason = reason
  }
}
type Row = Record<string, unknown>
function invalid(): never { throw new YidaOwnerClientError('YIDA_OWNER_RESPONSE_INVALID') }
function object(value: unknown, required: readonly string[], optional: readonly string[] = []): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid()
  const row = value as Row
  const keys = Object.keys(row)
  if (required.some(key => !Object.prototype.hasOwnProperty.call(row, key)) || keys.some(key => ![...required, ...optional].includes(key))) invalid()
  return row
}
function canonical(value: unknown): string {
  if (typeof value !== 'string' || !value || value.length > 128 || value.trim() !== value
    || [...value].some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) invalid()
  return value
}
function uuid(value: unknown): string { const result = canonical(value); if (!uuidPattern.test(result)) invalid(); return result }
function digest(value: unknown): string { if (typeof value !== 'string' || !/^[a-f0-9]{64}$/u.test(value)) invalid(); return value }
function integer(value: unknown, min: number, max: number): number {
  if (!Number.isSafeInteger(value) || Number(value) < min || Number(value) > max) invalid()
  return value as number
}
function boolean(value: unknown): boolean { if (typeof value !== 'boolean') invalid(); return value }
function optionalId(value: unknown) { return value === '' ? '' : uuid(value) }
// An unfinished selection may be empty. No catalog, credentials, proof or confirmation crosses this boundary.
// Only size limits return null. A local refusal is distinguishable from an invalid server reply.
function editContent(value: unknown): YidaEditDraftContent | null {
  const content = object(value, ['name', 'viewId', 'enabled', 'reviewRef', 'connectionId', 'appType', 'formUuid', 'baseVersion', 'rows'])
  const strings = (values: unknown) => Array.isArray(values) && values.length <= 64 && values.every(item => typeof item === 'string')
  if (!strings([content.name, content.viewId, content.reviewRef, content.appType, content.formUuid])
    || !Array.isArray(content.rows)) invalid()
  if (content.rows.length > 64) return null
  boolean(content.enabled)
  integer(content.baseVersion, 0, 2147483647)
  optionalId(content.connectionId)
  for (const entry of content.rows) {
    const row = object(entry, ['fieldId', 'source', 'target', 'control', 'optionsText', 'yidaRequired'], ['selection', 'optionsEdited'])
    const choice = ['select', 'radio', 'multiSelect', 'checkbox'].includes(canonical(row.control))
    if (Object.hasOwn(row, 'optionsEdited') && (!choice || row.optionsEdited !== true)) invalid()
    if (!strings([row.fieldId, row.source, row.target, row.optionsText])
      || (!choice && (Object.hasOwn(row, 'selection') || !['text', 'number'].includes(canonical(row.control))))) invalid()
    boolean(row.yidaRequired)
    if (!Object.hasOwn(row, 'selection')) continue
    const rule = object(row.selection, ['mode'], ['values', 'entries'])
    if (rule.mode === 'raw' && Object.keys(rule).length === 1) continue
    if (rule.mode === 'fixed' && !Object.hasOwn(rule, 'entries') && strings(rule.values)) continue
    if (rule.mode !== 'map' || !Array.isArray(rule.entries) || rule.entries.length > 64 || Object.hasOwn(rule, 'values')) invalid()
    for (const item of rule.entries) {
      const entry = object(item, ['from', 'values'])
      if (typeof entry.from !== 'string' || !strings(entry.values)) invalid()
    }
  }
  if (new TextEncoder().encode(JSON.stringify(content)).length > 56 * 1024) return null
  return content as YidaEditDraftContent
}
function checkedInput<T>(parse: () => T): T { try { return parse() } catch { throw new YidaOwnerClientError('YIDA_OWNER_INPUT_INVALID') } }
function selection(value: unknown): YidaOwnerSelection {
  const row = object(value, ['operationId', 'rowKey'], ['targetRef'])
  return Object.freeze({ operationId: uuid(row.operationId), rowKey: uuid(row.rowKey),
    ...(Object.prototype.hasOwnProperty.call(row, 'targetRef') ? { targetRef: uuid(row.targetRef) } : {}) })
}
function targetList(value: unknown): readonly YidaOwnerTarget[] {
  const row = object(value, ['targets', 'registered', 'canSend', 'tokenIssued', 'externalWriteAttempted'])
  if (row.canSend !== false || row.tokenIssued !== false || row.externalWriteAttempted !== false
    || !Array.isArray(row.targets) || row.targets.length < 1 || row.targets.length > 16) invalid()
  let previous = 0
  const targets = row.targets.map(item => {
    const target = object(item, ['slot', 'targetRef', 'appType', 'formUuid'], ['credentialGeneration', 'credentialChangedAt', 'credentialUnavailable'])
    const slot = integer(target.slot, previous + 1, 16)
    if (previous === 0 && slot !== 1) invalid()
    previous = slot
    const locator = { slot, targetRef: uuid(target.targetRef), appType: canonical(target.appType), formUuid: canonical(target.formUuid) }
    const has = (key: string) => Object.prototype.hasOwnProperty.call(target, key)
    if (has('credentialUnavailable')) {
      if (target.credentialUnavailable !== true || has('credentialGeneration') || has('credentialChangedAt')) invalid()
      return Object.freeze({ ...locator, credentialUnavailable: true as const })
    }
    const credentialGeneration = has('credentialGeneration') ? integer(target.credentialGeneration, 1, 2147483647) : 1
    const changed = has('credentialChangedAt')
    if (changed && credentialGeneration === 1) invalid()
    return Object.freeze({ ...locator, credentialGeneration,
      ...(changed ? { credentialChangedAt: historyTime(target.credentialChangedAt) } : {}) })
  })
  if (new Set(targets.map(item => item.targetRef)).size !== targets.length) invalid()
  return Object.freeze(targets)
}
function targetSetting(value: unknown, expectedSheet: string, saving = false): YidaTargetSetting {
  const row = object(value, ['sheetId', 'targetRef', 'version', 'name', 'enabled', 'config', 'columns', 'connectionId'],
    ['viewId', 'closedReason', ...(saving ? ['notice'] : [])])
  const { closedReason, notice } = row
  if (Object.hasOwn(row, 'closedReason') && (typeof closedReason !== 'string' || !Object.hasOwn(yidaClosedReasons, closedReason)
    || row.enabled !== false)) invalid()
  if (Object.hasOwn(row, 'notice') && (notice !== 'CREDENTIAL_MISMATCH' || closedReason !== undefined)) invalid()
  const config = targetConfig(row.config)
  const sheetId = canonical(row.sheetId)
  if (!config || sheetId !== expectedSheet || Array.from(canonical(row.name)).length > 64) invalid()
  const { columns } = sheetSource({ kind: 'sheet', sheetId, columns: row.columns })
  if (columns.length !== config.fieldMap.length || new Set(columns.map(col => col.source)).size !== columns.length
    || new Set(columns.map(col => col.fieldId)).size !== columns.length
    || columns.some(col => col.source === 'idempotencyKey' || !config.fieldMap.some(entry => entry.source === col.source))) invalid()
  return Object.freeze({ sheetId, targetRef: uuid(row.targetRef), version: integer(row.version, 1, 2147483647),
    name: canonical(row.name), enabled: boolean(row.enabled), config, columns, connectionId: uuid(row.connectionId),
    ...(closedReason ? { closedReason: closedReason as YidaClosedReason } : {}),
    ...(notice ? { notice: 'CREDENTIAL_MISMATCH' as const } : {}),
    ...(Object.prototype.hasOwnProperty.call(row, 'viewId') ? { viewId: canonical(row.viewId) } : {}) })
}
function changedSetting(value: unknown, body: YidaTargetState, saving = false): YidaTargetSetting {
  const setting = targetSetting(value, body.sheetId, saving)
  if (setting.targetRef !== body.targetRef || setting.version !== body.expectedVersion + 1
    || (setting.enabled !== body.enabled && !(saving && setting.closedReason))) invalid()
  return setting
}
function historyScope(row: Row): HistoryScope {
  return { sheetId: canonical(row.sheetId), targetRef: uuid(row.targetRef), version: integer(row.version, 1, 2147483647) }
}
function historyData(value: unknown, scope: HistoryScope, key: 'items' | 'item') {
  const row = object(value, ['sheetId', 'targetRef', 'version', key])
  if (row.sheetId !== scope.sheetId || row.targetRef !== scope.targetRef || row.version !== scope.version) invalid()
  return row[key]
}
function historyTime(value: unknown) {
  const text = canonical(value), time = new Date(text)
  if (!Number.isFinite(time.valueOf()) || time.toISOString() !== text) invalid()
  return text
}
function historyCell(value: unknown): HistoryCell {
  if (value === null || typeof value === 'string' || typeof value === 'boolean'
    || (typeof value === 'number' && Number.isFinite(value))) return value
  invalid()
}
function historyItem(value: unknown, version: number): YidaHistoryItem {
  const row = object(value, ['recordId', 'sourceKind', 'ledgerId', 'status', 'updatedAt', 'settingVersion', 'comparison',
    'changes', 'reviewToken', 'reviewedAt'], ['grantId', 'sourceChanged'])
  const located = Object.prototype.hasOwnProperty.call(row, 'grantId')
  const moved = Object.prototype.hasOwnProperty.call(row, 'sourceChanged')
  const { status, comparison, sourceKind } = row
  if (sourceKind !== 'sheet' && (sourceKind !== 'plm' || status === 'filtered')) invalid()
  if (typeof status !== 'string' || ![...deliveryStates, 'reconciled_existing', 'unsubmitted', 'filtered'].includes(status)
    || typeof comparison !== 'string' || !['none', 'unchanged', 'changed', 'reviewed', 'unavailable'].includes(comparison)
    || !Array.isArray(row.changes) || row.changes.length > 64 || (located && status !== 'prepared')
    || (moved && (!located || row.sourceChanged !== true))) invalid()
  const noDelivery = status === 'unsubmitted' || status === 'filtered'
  const reviewed = comparison === 'reviewed'
  const reviewable = status === 'acknowledged' && comparison === 'changed'
  if (noDelivery !== (row.ledgerId === null) || noDelivery !== (row.updatedAt === null)
    || (status === 'acknowledged') !== (comparison !== 'none') || reviewed !== (row.reviewedAt !== null)
    || reviewable !== (row.reviewToken !== null) || (reviewed || comparison === 'changed') !== !!row.changes.length) invalid()
  const changes = row.changes.map(item => {
    const change = object(item, ['fieldId', 'before', 'after'])
    if (change.before === change.after) invalid()
    return Object.freeze({ fieldId: canonical(change.fieldId), before: historyCell(change.before), after: historyCell(change.after) })
  })
  if (new Set(changes.map(change => change.fieldId)).size !== changes.length) invalid()
  return Object.freeze({ recordId: canonical(row.recordId), sourceKind, ledgerId: noDelivery ? null : uuid(row.ledgerId),
    status: status as YidaHistoryItem['status'], updatedAt: noDelivery ? null : historyTime(row.updatedAt),
    settingVersion: integer(row.settingVersion, 1, version), comparison: comparison as YidaHistoryItem['comparison'],
    changes: Object.freeze(changes), reviewToken: reviewable ? digest(row.reviewToken) : null,
    reviewedAt: reviewed ? historyTime(row.reviewedAt) : null, ...(located ? { grantId: uuid(row.grantId) } : {}),
    ...(moved ? { sourceChanged: true as const } : {}) })
}
function sheetSource(value: unknown): YidaOwnerSheetSource {
  const row = object(value, ['kind', 'sheetId', 'columns'], ['viewId'])
  if (row.kind !== 'sheet' || !Array.isArray(row.columns) || row.columns.length < 1 || row.columns.length > 64) invalid()
  const columns = row.columns.map(item => {
    const column = object(item, ['fieldId', 'source'])
    return Object.freeze({ fieldId: canonical(column.fieldId), source: canonical(column.source) })
  })
  return Object.freeze({ kind: 'sheet', sheetId: canonical(row.sheetId),
    ...(Object.prototype.hasOwnProperty.call(row, 'viewId') ? { viewId: canonical(row.viewId) } : {}), columns: Object.freeze(columns) })
}
function draft(value: unknown): YidaOwnerDraft {
  const row = object(value, ['targetRef', 'operationId', 'status', 'identityKind', 'canSend', 'canApply', 'tokenIssued', 'externalWriteAttempted', 'rowCount', 'rows', 'reused'])
  if (row.status !== 'unverified' || row.identityKind !== 'local-unverified' || row.canSend !== false || row.canApply !== false
    || row.tokenIssued !== false || row.externalWriteAttempted !== false || !Array.isArray(row.rows)
    || row.rows.length < 1 || row.rows.length > 100 || row.rowCount !== row.rows.length) invalid()
  const rows = row.rows.map((value, index) => {
    const member = object(value, ['rowKey', 'index'])
    if (member.index !== index) invalid()
    return Object.freeze({ rowKey: uuid(member.rowKey), index })
  })
  if (new Set(rows.map(member => member.rowKey)).size !== rows.length) invalid()
  return Object.freeze({ targetRef: uuid(row.targetRef), operationId: uuid(row.operationId), status: 'unverified', identityKind: 'local-unverified',
    canSend: false, canApply: false, tokenIssued: false, externalWriteAttempted: false, rowCount: rows.length,
    rows: Object.freeze(rows), reused: boolean(row.reused) })
}
function preview(value: unknown, selected: YidaOwnerSelection): YidaOwnerPreview {
  const row = object(value, ['operationId', 'rowKey', 'planDigest', 'rowPayloadDigest', 'target', 'payload', 'policy', 'canSend', 'externalWriteAttempted'])
  const target = object(row.target, ['targetRef', 'identityKind', 'evidenceVersion', 'reviewRef', 'appType', 'formUuid'], ['organizationId'])
  const policy = object(row.policy, ['intent', 'maxAttempts', 'maxTtlMs', 'requiresExplicitConfirmation', 'unknownMustNotRetry'])
  if (uuid(row.operationId) !== selected.operationId || uuid(row.rowKey) !== selected.rowKey
    || target.identityKind !== 'owner-attested-single-target' || target.evidenceVersion !== 1
    || policy.intent !== 'create' || policy.maxAttempts !== 1 || policy.maxTtlMs !== 900000
    || policy.requiresExplicitConfirmation !== true || policy.unknownMustNotRetry !== true
    || row.canSend !== false || row.externalWriteAttempted !== false) invalid()
  if (!row.payload || typeof row.payload !== 'object' || Array.isArray(row.payload)) invalid()
  const fields = Object.entries(row.payload)
  if (!fields.length || fields.length > 100) invalid()
  const payload: Record<string, string | number | boolean | readonly string[]> = Object.create(null)
  for (const [key, value] of fields) {
    canonical(key)
    if (Array.isArray(value)) {
      if (!value.length || value.length > 64 || new Set(value).size !== value.length
        || value.some(item => typeof item !== 'string' || !item || item.length > 128
          || item.trim() !== item || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(item))) invalid()
      payload[key] = Object.freeze([...value])
      continue
    }
    if (!(typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value)))) invalid()
    payload[key] = value
  }
  if (new TextEncoder().encode(JSON.stringify(payload)).length > YIDA_SEND_REQUEST_MAX_BYTES) invalid()
  return Object.freeze({ ...selected, planDigest: digest(row.planDigest), rowPayloadDigest: digest(row.rowPayloadDigest),
    target: Object.freeze({ targetRef: uuid(target.targetRef), identityKind: 'owner-attested-single-target', evidenceVersion: 1,
      reviewRef: canonical(target.reviewRef), ...(Object.prototype.hasOwnProperty.call(target, 'organizationId') ? { organizationId: canonical(target.organizationId) } : {}),
      appType: canonical(target.appType), formUuid: canonical(target.formUuid) }),
    payload: Object.freeze(payload), policy: Object.freeze({ intent: 'create', maxAttempts: 1, maxTtlMs: 900000, requiresExplicitConfirmation: true, unknownMustNotRetry: true }),
    canSend: false, externalWriteAttempted: false })
}
const approvalKeys = ['grantId', 'operationId', 'rowKey', 'targetRef', 'approvedAt', 'expiresAt', 'maxAttempts', 'remainingAttempts', 'status', 'revoked', 'admissionId', 'ledgerId', 'canSend', 'externalWriteAttempted'] as const
function approval(value: unknown): YidaOwnerApproval {
  const row = object(value, approvalKeys)
  const approvedAt = integer(row.approvedAt, 1, Number.MAX_SAFE_INTEGER)
  const expiresAt = integer(row.expiresAt, approvedAt + 1, Math.min(Number.MAX_SAFE_INTEGER, approvedAt + 900000))
  if (row.maxAttempts !== 1 || (row.remainingAttempts !== 0 && row.remainingAttempts !== 1)
    || !['approved', 'expired', 'revoked', 'admitted'].includes(String(row.status)) || typeof row.status !== 'string'
    || row.canSend !== false || row.externalWriteAttempted !== false || (row.admissionId === null) !== (row.ledgerId === null)
    || (row.status === 'admitted') !== (row.admissionId !== null) || (row.status !== 'approved' && row.remainingAttempts !== 0)) invalid()
  return Object.freeze({ grantId: uuid(row.grantId), operationId: uuid(row.operationId), rowKey: uuid(row.rowKey), targetRef: uuid(row.targetRef),
    approvedAt, expiresAt, maxAttempts: 1, remainingAttempts: row.remainingAttempts, status: row.status as YidaOwnerApproval['status'],
    revoked: boolean(row.revoked), admissionId: row.admissionId === null ? null : uuid(row.admissionId), ledgerId: row.ledgerId === null ? null : uuid(row.ledgerId),
    canSend: false, externalWriteAttempted: false })
}
function approvalResult(value: unknown): YidaOwnerApprovalResult {
  const row = object(value, [...approvalKeys, 'reused'])
  const { reused, ...metadata } = row
  return Object.freeze({ ...approval(metadata), reused: boolean(reused) })
}
function observation(value: unknown, grantId: string): YidaOwnerObservation {
  const row = object(value, ['approval', 'delivery'], ['retryAvailable']), metadata = approval(row.approval)
  if (metadata.grantId !== grantId) invalid()
  let delivery: YidaOwnerObservation['delivery'] = null
  if (row.delivery !== null) {
    const item = object(row.delivery, ['id', 'status', 'durable'])
    if (item.durable !== true || !deliveryStates.includes(item.status as YidaOwnerDeliveryStatus)) invalid()
    delivery = Object.freeze({ id: uuid(item.id), status: item.status as YidaOwnerDeliveryStatus, durable: true })
  }
  if ((metadata.ledgerId === null) !== (delivery === null) || (delivery && delivery.id !== metadata.ledgerId)) invalid()
  if (Object.prototype.hasOwnProperty.call(row, 'retryAvailable') && (row.retryAvailable !== true || delivery?.status !== 'prepared'
      || metadata.revoked || metadata.status !== 'admitted')) invalid()
  return Object.freeze({ approval: metadata, delivery, ...(row.retryAvailable === true ? { retryAvailable: true as const } : {}) })
}
function submission(value: unknown, grantId: string): YidaOwnerSubmission {
  const row = object(value, ['approval', 'delivery', 'reused', 'status', 'externalWriteAttempted', 'businessVerified', 'durable'], ['retryAvailable'])
  if (![...deliveryStates, 'state_unconfirmed', 'not_started'].includes(String(row.status)) || typeof row.status !== 'string'
    || row.businessVerified !== false || (row.reused === true && row.externalWriteAttempted !== false)) invalid()
  const { approval: metadata, delivery, retryAvailable } = row
  if (Object.prototype.hasOwnProperty.call(row, 'retryAvailable') && (row.status !== 'prepared' || row.durable !== true || row.externalWriteAttempted !== false || retryAvailable !== true)) invalid()
  return Object.freeze({ ...observation({ approval: metadata, delivery, ...(retryAvailable ? { retryAvailable } : {}) }, grantId), reused: boolean(row.reused),
    status: row.status as YidaOwnerSubmission['status'], externalWriteAttempted: boolean(row.externalWriteAttempted), businessVerified: false, durable: boolean(row.durable) })
}

/** Captured session only. All actions are explicit; no retries, cookies, scope
 * headers, external origins, logs or persisted payload/command keys. Disposing
 * also rejects late responses even if the transport ignores AbortSignal. */
export function createYidaOwnerClient(options: { onInvalidated?: (code?: string) => void; retainEditor?: (code: string) => boolean } = {}) {
  const token = readStoredToken(), signature = readAuthSessionSignature()
  if (!token || token.length > 16384 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/u.test(token)
    || signature === 'invalid' || token !== readStoredToken()) throw new YidaOwnerClientError('UNAUTHORIZED')
  const scopeHint = () => { try { return JSON.stringify([localStorage.getItem('tenantId'), localStorage.getItem('workspaceId')]) } catch { return 'invalid' } }
  const startedScope = scopeHint()
  let disposed = false
  const controllers = new Set<AbortController>()
  let unsubscribe = () => {}
  const dispose = () => {
    if (disposed) return
    disposed = true
    unsubscribe()
    window.removeEventListener('storage', onStorage)
    window.removeEventListener('focus', checkSession)
    for (const controller of controllers) controller.abort()
    controllers.clear()
  }
  // A server refusal passes its own code; session/storage/principal changes pass none.
  const invalidate = (code?: string) => { if (disposed) return; dispose(); options.onInvalidated?.(code) }
  const checkSession = () => {
    if (readAuthSessionSignature() !== signature || readStoredToken() !== token || scopeHint() !== startedScope) invalidate()
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === EXPLICIT_SESSION_ORG_KEY || event.key === 'tenantId' || event.key === 'workspaceId'
      || TOKEN_KEYS.some(key => key === event.key)) invalidate()
  }
  unsubscribe = onAuthPrincipalChange(() => invalidate())
  window.addEventListener('storage', onStorage)
  window.addEventListener('focus', checkSession)
  const assertSession = () => { checkSession(); if (disposed) throw new YidaOwnerClientError('YIDA_OWNER_SESSION_CHANGED') }
  async function request<T>(path: string, method: 'GET' | 'POST', status: number, parse: (value: unknown) => T, body?: unknown, signal?: AbortSignal, timeoutMs = requestTimeoutMs, extraHeaders: Record<string, string> = {}): Promise<T> {
    assertSession()
    const controller = new AbortController()
    const abort = () => controller.abort()
    if (signal?.aborted) controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    controllers.add(controller)
    const timeout = setTimeout(abort, timeoutMs)
    const current = () => { assertSession(); if (controller.signal.aborted) throw new YidaOwnerClientError('YIDA_OWNER_CANCELLED') }
    try {
      current()
      let response: Response
      try {
        response = await fetch(`${prefix}${path}`, { method, credentials: 'omit', mode: 'same-origin', redirect: 'error', cache: 'no-store',
          referrerPolicy: 'no-referrer', signal: controller.signal,
          headers: { Accept: 'application/json', Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
            ...YIDA_ROLE_HEADERS, ...extraHeaders },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
      } catch { current(); throw new YidaOwnerClientError('YIDA_OWNER_UNAVAILABLE') }
      current()
      if (response.status === 401) { invalidate('UNAUTHORIZED'); throw new YidaOwnerClientError('UNAUTHORIZED') }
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
      } catch { current(); controller.abort(); throw new YidaOwnerClientError('YIDA_OWNER_RESPONSE_INVALID') }
      if (!response.ok) {
        const error = object(envelope.error, ['code'], ['message'])
        if (Object.hasOwn(error, 'message') && (!['YIDA_OWNER_HTTP_REFRESH_REQUIRED', 'YIDA_SETUP_DRAFT_REFRESH_REQUIRED'].includes(String(error.code)) || error.message !== '请刷新页面后重试。')) invalid()
        if (typeof error.code !== 'string' || !Object.prototype.hasOwnProperty.call(errorStatuses, error.code) || !errorStatuses[error.code].includes(response.status)) invalid()
        // An editor refusal leaves the form in this session. Session changes still dispose
        // the client, and the server authorizes every new request separately.
        const code = membershipRefused(response) ? YIDA_MEMBERSHIP_REQUIRED : error.code
        if (code === YIDA_MEMBERSHIP_REQUIRED || code === 'YIDA_OWNER_HTTP_DENIED' || code === 'YIDA_INITIALIZATION_DENIED' || code === 'YIDA_SETUP_DRAFT_DENIED') {
          const editing = (path === '/target-settings/save' || path === '/targets') && options.retainEditor?.(code)
          if (!editing) invalidate(code)
        }
        throw new YidaOwnerClientError(code, yidaSettingReason(code, response.headers))
      }
      if (response.status !== status) invalid()
      const result = parse(envelope.data)
      current()
      return result
    } finally { clearTimeout(timeout); signal?.removeEventListener('abort', abort); controllers.delete(controller) }
  }
  return {
    dispose,
    prepareDraft(input: YidaOwnerDraftInput, signal?: AbortSignal): Promise<YidaOwnerDraft> {
      const body = checkedInput(() => {
        const row = object(input, ['config', 'rowsText', 'allocation'])
        if (typeof row.rowsText !== 'string' || new TextEncoder().encode(row.rowsText).length > 128 * 1024) invalid()
        return JSON.parse(JSON.stringify(row)) as YidaOwnerDraftInput
      })
      return request('/drafts', 'POST', 201, draft, body, signal)
    },
    /** Y2 (multi-target switch ON): a draft for a named target, from pasted rowsText or a sheet/view source. */
    prepareTargetedDraft(input: YidaOwnerTargetedDraftInput, signal?: AbortSignal): Promise<YidaOwnerDraft> {
      const body = checkedInput(() => {
        const row = object(input, ['targetRef', 'config', 'allocation'], ['rowsText', 'source'])
        const hasRows = Object.prototype.hasOwnProperty.call(row, 'rowsText'), hasSource = Object.prototype.hasOwnProperty.call(row, 'source')
        if (hasRows === hasSource) invalid()
        if (hasRows && (typeof row.rowsText !== 'string' || new TextEncoder().encode(row.rowsText).length > 128 * 1024)) invalid()
        return JSON.parse(JSON.stringify({ targetRef: uuid(row.targetRef), config: row.config, allocation: row.allocation,
          ...(hasRows ? { rowsText: row.rowsText } : { source: sheetSource(row.source) }) })) as YidaOwnerTargetedDraftInput
      })
      return request('/drafts', 'POST', 201, draft, body, signal)
    },
    /** Y2: the owner's targets; the server answers the generic 404 NOT_FOUND while its switch is off. */
    targets(signal?: AbortSignal): Promise<readonly YidaOwnerTarget[]> {
      return request('/targets', 'GET', 200, targetList, undefined, signal, requestTimeoutMs, { 'X-MetaSheet-Yida-Targets-Version': '2' })
    },
    registerTarget(input: { commandId: string; connectionId: string; reviewRef: string; config: YidaTargetConfig
      sheetId?: string; registrationId?: string; expectedDraftVersion?: number }, signal?: AbortSignal) {
      const body = checkedInput(() => {
        const row = object(input, ['commandId', 'connectionId', 'reviewRef', 'config'], ['sheetId', 'registrationId', 'expectedDraftVersion'])
        const observed = Object.hasOwn(row, 'sheetId') || Object.hasOwn(row, 'expectedDraftVersion') || Object.hasOwn(row, 'registrationId')
          ? { sheetId: canonical(row.sheetId), registrationId: canonical(row.registrationId), expectedDraftVersion: integer(row.expectedDraftVersion, 0, 2147483647) } : {}
        const commandId = uuid(row.commandId), config = targetConfig(row.config)
        if (!config || config.businessKey.length !== 1 || config.businessKey[0] !== 'idempotencyKey'
          || config.fieldMap.some(field => field.source === 'idempotencyKey')) invalid()
        return { ...observed, commandId, connectionId: uuid(row.connectionId), attestation: { kind: 'owner-reviewed-target', reviewRef: canonical(row.reviewRef) },
          draft: { config, rowsText: registrationRows(config, commandId), allocation: { mode: 'original' } } }
      })
      return request('/targets', 'POST', 201, value => {
        const targets = targetList(value)
        const made = object((value as Row).registered, ['commandId', 'slot', 'targetRef', 'draft'])
        const target = targets.find(t => t.targetRef === made.targetRef && t.slot === made.slot)
        if (!target || target.slot < 2 || made.commandId !== body.commandId || target.appType !== body.draft.config.target.appType
          || target.credentialGeneration !== 1
          || target.formUuid !== body.draft.config.target.formUuid || draft(made.draft).rowCount !== 1) invalid()
        return { targets, target }
      }, body, signal, requestTimeoutMs, { 'X-MetaSheet-Yida-Targets-Version': '2' })
    },
    /** `columnIds`: every column a mapping of this sheet may use, by the rule the server also applies when saving. */
    listSettings(sheetId: string, signal?: AbortSignal): Promise<{ settings: readonly YidaTargetSetting[]; columnIds: ReadonlySet<string> }> {
      const body = checkedInput(() => ({ sheetId: canonical(sheetId), withColumns: true }))
      return request('/target-settings/list', 'POST', 200, value => {
        const { settings, columnIds } = object(value, ['settings', 'columnIds'])
        if (!Array.isArray(settings) || settings.length > 16 || !Array.isArray(columnIds)) invalid()
        const rows = settings.map(item => targetSetting(item, body.sheetId))
        if (new Set(rows.map(item => item.targetRef)).size !== rows.length) invalid()
        return Object.freeze({ settings: Object.freeze(rows), columnIds: new Set(columnIds.map(canonical)) })
      }, body, signal)
    },
    listEditDrafts(sheetId: string, signal?: AbortSignal): Promise<{ registrationId: string; drafts: YidaEditDraft[] }> {
      return request(editDraftPath, 'POST', 200, value => {
        const { registrationId, drafts } = object(value, ['registrationId', 'drafts'])
        if (!Array.isArray(drafts) || drafts.length > 17) invalid()
        const items = drafts.map(item => {
          const row = object(item, ['targetRef', 'version', 'connectionRevoked', 'draft'])
          const draft = editContent(row.draft)
          if (!draft || (!row.targetRef && draft.baseVersion) || (row.connectionRevoked && draft.connectionId)) invalid()
          return { targetRef: optionalId(row.targetRef), version: integer(row.version, 1, 2147483647),
            connectionRevoked: boolean(row.connectionRevoked), draft }
        })
        if (new Set(items.map(item => item.targetRef)).size !== items.length) invalid()
        return { registrationId: canonical(registrationId), drafts: items }
      }, { kind: 'list', sheetId: canonical(sheetId) }, signal)
    },
    saveEditDraft(input: EditScope & { draft: YidaEditDraftContent }, signal?: AbortSignal): Promise<number> {
      const body = checkedInput(() => {
        const row = object(input, ['sheetId', 'registrationId', 'targetRef', 'expectedVersion', 'draft'])
        return { kind: 'save', sheetId: canonical(row.sheetId), registrationId: canonical(row.registrationId), targetRef: optionalId(row.targetRef),
          expectedVersion: integer(row.expectedVersion, 0, 2147483646), draft: editContent(row.draft) }
      })
      if (!body.draft) throw new YidaOwnerClientError('YIDA_EDIT_DRAFT_TOO_LARGE')
      return request(editDraftPath, 'POST', 200, value => {
        const { version } = object(value, ['version'])
        return body.expectedVersion === 0 ? integer(version, 1, 2147483647)
          : integer(version, body.expectedVersion + 1, body.expectedVersion + 1)
      }, body, signal)
    },
    discardEditDraft(input: EditScope, signal?: AbortSignal): Promise<void> {
      const body = checkedInput(() => {
        const row = object(input, ['sheetId', 'registrationId', 'targetRef', 'expectedVersion'])
        return { kind: 'discard', sheetId: canonical(row.sheetId), registrationId: canonical(row.registrationId), targetRef: optionalId(row.targetRef),
          expectedVersion: integer(row.expectedVersion, 1, 2147483647) }
      })
      return request(editDraftPath, 'POST', 200, value => {
        if (object(value, ['discarded']).discarded !== true) invalid()
      }, body, signal)
    },
    saveSetting(input: YidaTargetSave, signal?: AbortSignal): Promise<YidaTargetSetting> {
      const body = checkedInput(() => {
        const { expectedVersion, expectedDraftVersion, registrationId, confirmRequired, reread, ...base } = object(input, ['sheetId', 'targetRef', 'name', 'enabled', 'config',
          'columns', 'connectionId', 'expectedVersion', 'confirmRequired'], ['viewId', 'reread', 'expectedDraftVersion', 'registrationId'])
        if (confirmRequired !== true) invalid()
        if (Object.hasOwn(input, 'reread') && reread !== 'retry' && reread !== 'failed' && reread !== 'changed') invalid()
        const { version: _version, ...setting } = targetSetting({ ...base, version: 1 }, canonical(base.sheetId))
        return { ...setting, expectedVersion: integer(expectedVersion, 0, 2147483646), confirmRequired: true,
          ...(Object.hasOwn(input, 'expectedDraftVersion') || Object.hasOwn(input, 'registrationId')
            ? { registrationId: canonical(registrationId), expectedDraftVersion: integer(expectedDraftVersion, 0, 2147483647) } : {}),
          ...(reread ? { reread } : {}) }
      })
      return request('/target-settings/save', 'POST', 200, value => {
        const setting = changedSetting(value, body, true)
        if ((body.reread === 'failed' || body.reread === 'changed') && !setting.closedReason) invalid()
        if (setting.connectionId !== body.connectionId || setting.name !== body.name || setting.viewId !== body.viewId
          || setting.config.target.appType !== body.config.target.appType || setting.config.target.formUuid !== body.config.target.formUuid) invalid()
        return setting
      }, body, signal)
    },
    setSettingState(input: YidaTargetState, signal?: AbortSignal): Promise<YidaTargetSetting> {
      const body = checkedInput(() => {
        const row = object(input, ['sheetId', 'targetRef', 'enabled', 'expectedVersion'])
        return { sheetId: canonical(row.sheetId), targetRef: uuid(row.targetRef), enabled: boolean(row.enabled),
          expectedVersion: integer(row.expectedVersion, 1, 2147483646) }
      })
      return request('/target-settings/state', 'POST', 200, value => changedSetting(value, body), body, signal)
    },
    history(input: HistoryQuery, signal?: AbortSignal): Promise<readonly YidaHistoryItem[]> {
      const body = checkedInput(() => {
        const row = object(input, ['sheetId', 'targetRef', 'version', 'recordIds'])
        if (!Array.isArray(row.recordIds) || !row.recordIds.length || row.recordIds.length > YIDA_HISTORY_PAGE_SIZE) invalid()
        const recordIds = Array.from(row.recordIds, canonical)
        if (new Set(recordIds).size !== recordIds.length) invalid()
        return { ...historyScope(row), recordIds }
      })
      return request('/target-settings/history', 'POST', 200, value => {
        const data = historyData(value, body, 'items')
        if (!Array.isArray(data)) invalid()
        // Every requested row must be accounted for. Never infer "not pushed" from a missing result.
        const records = new Map<string, boolean>(), ledgers = new Set<string>()
        const items = data.map(raw => {
          const item = historyItem(raw, body.version)
          if (!body.recordIds.includes(item.recordId) || (records.has(item.recordId) && (!records.get(item.recordId) || !item.ledgerId))) invalid()
          records.set(item.recordId, !!item.ledgerId)
          if (item.ledgerId) {
            if (ledgers.has(item.ledgerId)) invalid()
            ledgers.add(item.ledgerId)
          }
          return item
        })
        if (records.size !== body.recordIds.length) invalid()
        return Object.freeze(items)
      }, body, signal, requestTimeoutMs, { 'X-MetaSheet-Yida-History-Version': '2' })
    },
    reviewChange(input: HistoryReview, signal?: AbortSignal): Promise<YidaHistoryItem> {
      const body = checkedInput(() => {
        const row = object(input, ['sheetId', 'targetRef', 'version', 'recordId', 'ledgerId', 'reviewToken', 'confirmReviewed'])
        if (row.confirmReviewed !== true) invalid()
        return { ...historyScope(row), recordId: canonical(row.recordId), ledgerId: uuid(row.ledgerId),
          reviewToken: digest(row.reviewToken), confirmReviewed: true }
      })
      return request('/target-settings/review', 'POST', 200, value => {
        const item = historyItem(historyData(value, body, 'item'), body.version)
        if (item.ledgerId !== body.ledgerId || item.recordId !== body.recordId || item.comparison !== 'reviewed') invalid()
        return item
      }, body, signal)
    },
    settingDraft(input: YidaTargetDraftInput, signal?: AbortSignal): Promise<YidaOwnerDraft | null> {
      const body = checkedInput(() => {
        const row = object(input, ['sheetId', 'targetRef', 'version', 'recordId'])
        return { sheetId: canonical(row.sheetId), targetRef: uuid(row.targetRef), version: integer(row.version, 1, 2147483647),
          recordId: canonical(row.recordId) }
      })
      return request('/target-settings/draft', 'POST', 200, value => {
        const result = object(value, ['matched', 'draft'])
        if (boolean(result.matched) !== (result.draft !== null)) invalid()
        if (!result.matched) return null
        const planned = draft(result.draft)
        if (planned.rowCount !== 1) invalid()
        return planned
      }, body, signal)
    },
    preview(input: YidaOwnerSelection, signal?: AbortSignal): Promise<YidaOwnerPreview> {
      const body = checkedInput(() => selection(input))
      return request('/preview', 'POST', 200, value => {
        const result = preview(value, { operationId: body.operationId, rowKey: body.rowKey })
        if (body.targetRef !== undefined && result.target.targetRef !== body.targetRef) invalid()
        return result
      }, body, signal)
    },
    approve(input: YidaOwnerApprovalInput, signal?: AbortSignal): Promise<YidaOwnerApprovalResult> {
      const body = checkedInput(() => {
        const row = object(input, ['operationId', 'rowKey', 'confirmationId', 'acknowledgeOnce'],
          ['ttlMs', 'targetRef', 'planDigest', 'rowPayloadDigest', 'previewDigest'])
        if (row.acknowledgeOnce !== true) invalid()
        const has = (key: string) => Object.prototype.hasOwnProperty.call(row, key)
        const bound = has('planDigest') || has('rowPayloadDigest')
        if (bound && (!has('targetRef') || !has('planDigest') || !has('rowPayloadDigest') || has('previewDigest'))) invalid()
        return { operationId: uuid(row.operationId), rowKey: uuid(row.rowKey), confirmationId: uuid(row.confirmationId), acknowledgeOnce: true,
          ...(has('previewDigest') ? { previewDigest: digest(row.previewDigest) } : {}),
          ...(bound ? { planDigest: digest(row.planDigest), rowPayloadDigest: digest(row.rowPayloadDigest) } : {}),
          ...(has('ttlMs') ? { ttlMs: integer(row.ttlMs, 1, 900000) } : {}),
          ...(has('targetRef') ? { targetRef: uuid(row.targetRef) } : {}) }
      })
      return request('/approvals', 'POST', 201, value => {
        const result = approvalResult(value)
        if (result.operationId !== body.operationId || result.rowKey !== body.rowKey
          || (body.targetRef !== undefined && result.targetRef !== body.targetRef)) invalid()
        return result
      }, body, signal)
    },
    observe(grantId: string, signal?: AbortSignal): Promise<YidaOwnerObservation> {
      const id = checkedInput(() => uuid(grantId))
      return request(`/approvals/${id}`, 'GET', 200, value => observation(value, id), undefined, signal)
    },
    revoke(grantId: string, signal?: AbortSignal): Promise<YidaOwnerApprovalResult> {
      const id = checkedInput(() => uuid(grantId))
      return request(`/approvals/${id}/revoke`, 'POST', 200, value => {
        const result = approvalResult(value)
        if (result.grantId !== id) invalid()
        return result
      }, {}, signal)
    },
    retry(input: YidaOwnerSubmissionInput & { acknowledgeOnce: true }, signal?: AbortSignal): Promise<YidaOwnerSubmission> {
      const body = checkedInput(() => {
        const row = object(input, ['grantId', 'submissionId', 'acknowledgeOnce'])
        if (row.acknowledgeOnce !== true) invalid()
        return { grantId: uuid(row.grantId), submissionId: uuid(row.submissionId), acknowledgeOnce: true }
      })
      return request('/submissions/retry', 'POST', 200, value => submission(value, body.grantId), body, signal, SUBMISSION_TIMEOUT_MS)
    },
    submit(input: YidaOwnerSubmissionInput, signal?: AbortSignal): Promise<YidaOwnerSubmission> {
      const body = checkedInput(() => { const row = object(input, ['grantId', 'submissionId']); return { grantId: uuid(row.grantId), submissionId: uuid(row.submissionId) } })
      return request('/submissions', 'POST', 200, value => submission(value, body.grantId), body, signal, SUBMISSION_TIMEOUT_MS)
    },
  }
}
export type YidaOwnerClient = ReturnType<typeof createYidaOwnerClient>

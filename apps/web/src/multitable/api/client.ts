import type { AssistantPurchaseFollowUpSource, AssistantTableInput } from './businessAssistantDrafts'
import { requireModelCenter, type AssistantModelCenter, type AssistantModelProfile, type AssistantModelSettings, type AssistantModelTest } from './assistantModelCenter'
import type { BoardQuestionId } from '../../services/integration/stockPreparation/boardAssistant'
/**
 * MultitableApiClient — typed wrapper for all /api/multitable/* endpoints.
 * Uses apiFetch from project utils; accepts optional fetchFn for tests.
 */
import { requireRecoveryArchiveCaptureStatus, requireRecoveryArchiveRequestId,
  type RecoveryArchiveCaptureStatus } from './recovery-archive-manual'
import { setBusinessTimezone } from '../utils/business-timezone'
import { executionChecksPath, type ExecutionCheck, type ExecutionCheckRecord, type ExecutionCheckUpdate } from './stock-prep-execution-checks'
import { handoffPath, type HandoffBatch, type HandoffFlowContext, type HandoffFlowPhase, type HandoffList, type HandoffUpdate, type StockPrepFillProgress } from './stock-prep-row-handoffs'
export type { RecoveryArchiveCaptureStatus } from './recovery-archive-manual'

import type {
  MetaBase,
  MetaSheet,
  MetaField,
  MetaView,
  MetaViewData,
  MetaContext,
  MetaRecord,
  MetaRecordContext,
  MetaRecordRevision,
  HistoryBatchSummary,
  HistoryBatchDetail,
  HistoryChange,
  MetaRecordSubscription,
  MetaRecordSubscriptionNotification,
  MetaRecordSubscriptionStatus,
  MetaFormContext,
  PatchResult,
  FormSubmitResult,
  LinkOptionsData,
  RecordSummaryPage,
  CreateBaseInput,
  CreateSheetInput,
  CreateFieldInput,
  MetaPreparedPersonField,
  UpdateFieldInput,
  CreateViewInput,
  UpdateViewInput,
  PersonalViewConfigOverlay,
  PersonalViewConfigResponse,
  DeletePersonalViewConfigResponse,
  CreateRecordInput,
  PatchManualRowFieldsInput,
  MetaManualRowParentOptionsPage,
  MetaManualParentRef,
  PatchRecordsInput,
  FormSubmitInput,
  MultitableComment,
  MultitableCommentPresenceSummary,
  CommentMentionSummary,
  CommentMentionSummaryItem,
  MultitableCommentInboxItem,
  MultitableCommentInboxPage,
  MetaCommentsScope,
  MetaAttachment,
  MetaCommentMentionSuggestion,
  MetaSheetPermissionAccessLevel,
  MetaSheetPermissionCandidate,
  DingTalkPersonRecipientStatus,
  MetaSheetPermissionEntry,
  MetaFieldPermissionEntry,
  MetaViewPermissionEntry,
  RecordPermissionEntry,
  AutomationRule,
  AutomationExecution,
  AutomationRunView,
  AutomationStats,
  ChartConfig,
  ChartCreateInput,
  ChartData,
  Dashboard,
  DashboardFilter,
  DashboardUpdateInput,
  FormShareConfig,
  FormShareConfigUpdate,
  CreateTemplateFromBaseInput,
  CreateTemplateFromBaseResult,
  ListTemplatesResult,
  InstallTemplateInput,
  InstallTemplateResult,
  TemplateDryRunResult,
  CopySheetInput,
  CopySheetDryRunResult,
  CopySheetFieldDisclosure,
  CopySheetViewFilterDrop,
  CopySheetResult,
  MetaSheetCopiedFrom,
  ApiToken,
  ApiTokenCreateResult,
  MetaTemplate,
  Webhook,
  WebhookCreateInput,
  WebhookDelivery,
  DingTalkGroupDestination,
  DingTalkGroupDelivery,
  DingTalkGroupDeliveryListItem,
  DingTalkPersonDelivery,
  DingTalkGroupDestinationInput,
  MetaDeletedRecord,
  MetaApprovalTemplateSummary,
  MetaApprovalTemplateDetail,
  MetaApprovalFormField,
  MetaApprovalFormOption,
  MetaApprovalFormVisibilityOperator,
  MetaApprovalFormVisibilityRule,
  MetaRecordApprovalListPage,
  MetaRecordApprovalSubmission,
  MetaRecordApprovalDrift,
} from '../types'
import { apiFetch, type ApiFetchOptions } from '../../utils/api'
import { onAuthPrincipalChange, readAuthSessionSignature } from '../../composables/authPrincipal'
import { readStockPrepBrowserScope } from '../../utils/stockPrepBrowserScope'
import { notifyMultitableBeforeSend } from './beforeSend'
import { apiCodeOwnedErrorMessage, apiDefaultErrorMessage, apiFieldValidationFallback } from '../utils/meta-api-error-labels'
import type { ConditionalRuleDTO } from '../utils/conditional-rule-ops'
// S3a (comments shared FE kit extraction): the comment normalizer family moved verbatim to
// shared/comments/normalize.ts. Imported here (for this file's own internal use in
// normalizeCommentsList/normalizeCommentInbox below) AND re-exported under the same names, so
// external consumers that import them from `'../api/client'` (comments-realtime.ts,
// multitable-client.spec.ts) keep working unchanged. CommentsApiClient is the new interface
// MultitableApiClient implements (below) as its first implementation.
import type { RawComment } from '../../shared/comments/normalize'
import {
  normalizeMultitableComment,
  normalizeMultitableCommentIdentity,
  normalizeMultitableCommentFieldId,
  normalizeMultitableCommentMentions,
  normalizeMultitableCommentReactions,
} from '../../shared/comments/normalize'
import type { CommentsApiClient } from '../../shared/comments/api-client'

// RawComment was not exported pre-move either — kept module-private, only re-exporting the
// function family below (which WAS the public surface).
export {
  normalizeMultitableComment,
  normalizeMultitableCommentIdentity,
  normalizeMultitableCommentFieldId,
  normalizeMultitableCommentMentions,
  normalizeMultitableCommentReactions,
}

export interface StockPrepDemandDate {
  recordId: string
  effectiveDemandDate: string | null
  status: 'manual' | 'calculated' | 'needs_review'
  valid: boolean
}

export interface StockPrepDemandDateResult {
  available: boolean
  manualDateFieldId: string | null
  dates: StockPrepDemandDate[]
}

export interface StockPrepFillHistoryRow {
  recordId: string
  version: number | null
  blankFieldIds: string[]
  reason?: 'missing_code' | 'readonly' | 'inactive' | 'no_history'
  candidates: Array<{
    projectNo: string
    updatedAt: string
    sameProject: boolean
    componentName?: string
    componentSpec?: string
    specDiffers: boolean
    values: Record<string, string | number>
    missingOptionFieldIds: string[]
  }>
}

type FetchFn = (input: string, init?: RequestInit) => Promise<Response>
type ApiErrorLocaleResolver = () => boolean
type ApiErrorLocaleOption = boolean | ApiErrorLocaleResolver

type ApiErrorPayload = {
  code?: string
  message?: string
  fieldErrors?: Record<string, string>
  serverVersion?: number
}

type ChartConfigWire = Omit<ChartConfig, 'chartType' | 'displayConfig'> & {
  type?: ChartConfig['chartType']
  chartType?: ChartConfig['chartType']
  display?: ChartConfig['displayConfig']
  displayConfig?: ChartConfig['displayConfig']
}

type ChartCreateInputWire = Omit<ChartCreateInput, 'chartType' | 'displayConfig'> & {
  type: ChartCreateInput['chartType']
  display?: ChartCreateInput['displayConfig']
}

type ChartUpdateInputWire = Omit<Partial<ChartCreateInput>, 'chartType' | 'displayConfig'> & {
  type?: ChartCreateInput['chartType']
  display?: ChartCreateInput['displayConfig']
}

let globalApiErrorLocaleResolver: ApiErrorLocaleResolver | undefined

export function setMultitableApiErrorLocaleResolver(
  resolver: ApiErrorLocaleResolver | null | undefined,
): void {
  globalApiErrorLocaleResolver = resolver ?? undefined
}

function resolveGlobalApiErrorIsZh(): boolean {
  return globalApiErrorLocaleResolver?.() === true
}

export function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (!headerValue) return undefined
  const trimmed = headerValue.trim()
  if (!trimmed) return undefined
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.round(seconds * 1000)
  const retryDate = Date.parse(trimmed)
  if (Number.isNaN(retryDate)) return undefined
  return Math.max(0, retryDate - Date.now())
}

function defaultFetchFn(): FetchFn {
  return apiFetch
}

function waitForChatPoll(signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const cancel = () => {
      clearTimeout(timer)
      reject(new DOMException('Chat cancelled', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', cancel)
      resolve()
    }, 5000)
    if (signal.aborted) cancel()
    else signal.addEventListener('abort', cancel, { once: true })
  })
}

function qs(params: Record<string, string | number | boolean | undefined>): string {
  const entries = Object.entries(params)
    .filter(([, v]) => v !== undefined && v !== '')
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
  return entries.length ? `?${entries.join('&')}` : ''
}

function normalizeChartConfig(chart: ChartConfig | ChartConfigWire): ChartConfig {
  const wire = chart as ChartConfigWire
  const chartType = wire.chartType ?? wire.type ?? chart.chartType
  return {
    ...(chart as ChartConfig),
    chartType: chartType as ChartConfig['chartType'],
    displayConfig: wire.displayConfig ?? wire.display,
  }
}

function toChartCreateWire(input: ChartCreateInput): ChartCreateInputWire {
  const { chartType, displayConfig, ...rest } = input
  return {
    ...rest,
    type: chartType,
    display: displayConfig,
  }
}

function toChartUpdateWire(input: Partial<ChartCreateInput>): ChartUpdateInputWire {
  const { chartType, displayConfig, ...rest } = input
  return {
    ...rest,
    ...(chartType ? { type: chartType } : {}),
    ...(displayConfig ? { display: displayConfig } : {}),
  }
}

async function parseJson<T>(res: Response, isZh = false): Promise<T> {
  const raw = await res.text()
  const body = raw ? safeParseJson(raw) : null
  if (!res.ok) {
    const payload = normalizeApiErrorPayload(body, isZh)
    // A code the client owns the copy for (FIELD_SCHEMA_CHANGED, the two batch push refusals) is shown in the user's language even when
    // the server sent its own sentence; every other code keeps the server's message, as before.
    const error = new Error(firstFieldError(payload.fieldErrors) ?? apiCodeOwnedErrorMessage(payload.code, isZh) ?? payload.message ?? apiDefaultErrorMessage(payload.code, res.status, isZh)) as Error & {
      status?: number
      code?: string
      fieldErrors?: Record<string, string>
      serverVersion?: number
      retryAfterMs?: number
    }
    error.name = 'MultitableApiError'
    error.status = res.status
    error.code = payload.code
    error.fieldErrors = payload.fieldErrors
    error.serverVersion = payload.serverVersion
    error.retryAfterMs = parseRetryAfterMs(res.headers.get('Retry-After'))
    throw error
  }
  if (res.status === 204 || !raw.trim()) return undefined as T
  return (unwrapDataBody(body) ?? body) as T
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw)
  } catch {
    return null
  }
}

function normalizeApiErrorPayload(body: unknown, isZh = false): ApiErrorPayload {
  if (!body || typeof body !== 'object') return {}
  const record = body as Record<string, unknown>
  const error = record.error
  if (typeof error === 'string') {
    return {
      code: error,
      message: typeof record.message === 'string' ? record.message : error,
      fieldErrors: normalizeFieldErrors(record.fieldErrors, isZh),
    }
  }
  if (error && typeof error === 'object') {
    const payload = error as ApiErrorPayload & { fieldErrors?: unknown }
    return {
      ...payload,
      fieldErrors: normalizeFieldErrors(payload.fieldErrors, isZh),
    }
  }
  if (typeof record.message === 'string') {
    return {
      message: record.message,
      fieldErrors: normalizeFieldErrors(record.fieldErrors, isZh),
    }
  }
  return {}
}

function normalizeFieldErrors(fieldErrors: unknown, isZh = false): Record<string, string> | undefined {
  if (Array.isArray(fieldErrors)) {
    const normalized: Record<string, string> = {}
    fieldErrors.forEach((entry, index) => {
      if (!entry || typeof entry !== 'object') return
      const candidate = entry as { fieldId?: unknown; message?: unknown }
      const fieldId = typeof candidate.fieldId === 'string' && candidate.fieldId.trim()
        ? candidate.fieldId.trim()
        : `field_${index + 1}`
      const message = typeof candidate.message === 'string' && candidate.message.trim()
        ? candidate.message.trim()
        : apiFieldValidationFallback(isZh)
      normalized[fieldId] = message
    })
    return Object.keys(normalized).length > 0 ? normalized : undefined
  }

  if (fieldErrors && typeof fieldErrors === 'object') {
    const normalized = Object.fromEntries(
      Object.entries(fieldErrors as Record<string, unknown>)
        .filter(([fieldId]) => fieldId.trim().length > 0)
        .map(([fieldId, message]) => [
          fieldId,
          typeof message === 'string' && message.trim() ? message.trim() : apiFieldValidationFallback(isZh),
        ]),
    )
    return Object.keys(normalized).length > 0 ? normalized : undefined
  }

  return undefined
}

function unwrapDataBody(body: unknown): unknown {
  if (!body || typeof body !== 'object') return undefined
  return (body as { data?: unknown }).data
}

/**
 * 记录级送审 (多维表 x 审批 阶段二, design 4.1/4.4) — the typed 409 the submit route answers when the
 * (sheet, record, template) triple already has a `creating`/`pending` row (its partial unique index).
 * Carries the IN-FLIGHT instance's identifiers so the dialog can point at it instead of showing a bare
 * error: the FE never invents them, it only renders what the server sent (both keys stay OPTIONAL — an
 * older/leaner backend that omits them degrades to the plain "already in approval" notice).
 */
export interface RecordApprovalInFlightError extends Error {
  status: number
  code?: string
  approvalInstanceId?: string
  requestNo?: string
}

export const RECORD_APPROVAL_IN_FLIGHT_ERROR_NAME = 'MultitableRecordApprovalInFlightError'

export function isRecordApprovalInFlightError(value: unknown): value is RecordApprovalInFlightError {
  return value instanceof Error && value.name === RECORD_APPROVAL_IN_FLIGHT_ERROR_NAME
}

// -------------------------------------------------------------------------------------------------
// 复制数据表（含数据）S1 — wire adapters (ADR docs/development/multitable-copy-sheet-with-data-adr-20260926.md)
//
// The S1 backend is built in parallel against the same ADR, so EVERY wire -> UI mapping for this
// feature lives in the functions below and nowhere else: `readSheetCopiedFrom` (sheet provenance, ADR
// §6), `buildCopySheetRequestBody` (§7.1), `normalizeCopySheetDryRun` (§3), `normalizeCopySheetResult`
// (§3/§8) and `buildCopySheetError` (§8). If the merged backend spells a key differently, the fix is a
// one-line change in one of these, never a hunt through components.
//
// Aligned (2026-09-28) to the backend PR #6112 fix head, branch feat/multitable-copy-sheet-s1 @ 6410ea0c4:
//   routes/multitable-copy-sheet.ts — dry-run 200 `{ ok, data: { summary: CopySheetPlanSummary } }`, where a
//   with-data probe over the row cap answers `summary.overLimit: true` (records not read; `rowCount` is the
//   source's real row count; structural disclosures present); copy 201 `{ ok, data: { sheet: { id, baseId,
//   name, copiedFrom }, summary, batchId, formulaRecompute? } }` (+ `Idempotent-Replayed: true` on replay);
//   refusals `{ ok:false, error: { code, message, details? } }` with position/count extras under `details`
//   (422 structural: `details.fieldId` / `details.viewId`); 409 CONFLICT for a dedupe-lock timeout or a
//   retryable lock SQLSTATE; 503 COPY_TEMPORARILY_UNAVAILABLE (copy only, no extras) while the server's dedupe
//   ledger is unmigrated — fail-closed, PR #6136 / decision register R-20; 404 / 403 from sheet-refusals.ts; 400
//   NAME_INVALID_CHARACTERS from display-name-hygiene.ts. /context `canCopySheet` + `copiedFrom` from univer-meta.ts.
// -------------------------------------------------------------------------------------------------

export const COPY_SHEET_ERROR_NAME = 'MultitableCopySheetError'

/**
 * A refused copy / dry-run. Carries only what the dialog renders from: the HTTP status, the stable
 * `code`, and the values-free structured extras the ADR allows (§8: `{ rowIndex, fieldId }` of the
 * FIRST failing row; `{ rowCount, limit }` of a size refusal). The server's `message` is deliberately
 * NOT carried: `RecordValidationError` prose can contain cell values (ADR §1.6 / §7.3), so `.message`
 * is always this client's own code-based fallback, never server text.
 */
export interface CopySheetError extends Error {
  status: number
  code?: string
  rowIndex?: number
  fieldId?: string
  /** Source view at fault, for a post-gate 422 structural refusal raised by a view's config/filter. */
  viewId?: string
  rowCount?: number
  fieldCount?: number
  limit?: number
}

/**
 * Post-gate structural refusals (422) whose `fieldId` / `viewId` locate the source column / view at fault
 * (backend `CopySheetRemapError` / link-target checks: copy-sheet-remap.ts, and copy-sheet-service.ts
 * forwarding `{ fieldId?, viewId? }` into details). They are only reachable after the full-table-read gate
 * passed, so the copier can read every column and naming one is not an oracle. Nothing outside this set
 * carries a fieldId or a viewId.
 */
const COPY_SHEET_STRUCTURAL_FIELD_CODES: ReadonlySet<string> = new Set([
  'COPY_UNMAPPED_FIELD_REF',
  'COPY_UNSUPPORTED_FIELD_TYPE',
  'COPY_LINK_TARGET_NOT_LIVE',
  'COPY_SOURCE_RULE_UNBUILDABLE',
  'COPY_SOURCE_RULE_ON_RENUMBERED_FIELD',
])

export function isCopySheetError(value: unknown): value is CopySheetError {
  return value instanceof Error && value.name === COPY_SHEET_ERROR_NAME
}

function copySheetCount(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null
}

/**
 * THE one place the sheet-provenance wire shape is read (ADR §6: `copiedFrom: { kind, at, sheetId? }`
 * on /context `sheet` / `sheets[]` and GET /sheets items; DB columns `copied_from_kind` / `copied_at`).
 * Returns null for anything that is not a copy (absent / null / non-object / empty kind), so the
 * badge fails closed. `sheetId` is intentionally not surfaced — the badge does not need it and the
 * server only sends it to readers of the source (§6).
 */
export function readSheetCopiedFrom(sheet: unknown): MetaSheetCopiedFrom | null {
  if (!isPlainObject(sheet)) return null
  const wire = sheet.copiedFrom
  if (!isPlainObject(wire)) return null
  const kind = typeof wire.kind === 'string' ? wire.kind.trim() : ''
  if (!kind) return null
  return {
    kind,
    pluginManaged: kind === 'plugin-managed',
    at: typeof wire.at === 'string' && wire.at.trim() ? wire.at : null,
  }
}

/**
 * Request body for BOTH `…/copy` and `…/copy/dry-run` (ADR §7.1: `{ name?, withData, permissionMode }`).
 * `permissionMode` is pinned to the literal 'inherit' — the only S1 mode — regardless of what a caller
 * passes, and `withData` is strict-boolean (anything but `true` is `false`). A blank name is omitted so
 * the server applies its own default-name hygiene (CS-4).
 */
export function buildCopySheetRequestBody(input: CopySheetInput): { name?: string; withData: boolean; permissionMode: 'inherit' } {
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  return {
    ...(name ? { name } : {}),
    withData: input.withData === true,
    permissionMode: 'inherit',
  }
}

/**
 * Dry-run answer (ADR §3). The route answers `{ ok, data: { summary } }` where summary is the service's
 * `CopySheetPlanSummary`: `{ rowCount, fieldCount, disclosures: [{ fieldId, code }], droppedViewFilterLeaves:
 * [{ viewId, count }], autoNumberRenumberedRows, limits: { maxRows } }` (a bare summary is read too). ADR
 * spellings are still accepted (`reason`, `fieldDisclosures`, `viewFilterLeavesDropped`, `rowLimit`).
 * Row cap: the #6112 fix answers a with-data dry-run over the cap with 200 + `summary.overLimit: true`
 * (records not read, `rowCount` = the source's real row count, structural disclosures still present); an
 * older backend answers 413 COPY_TOO_LARGE instead, which the dialog handles with a structure-only re-probe.
 * The copy route itself still answers 413 over the cap. Malformed items are skipped.
 */
export function normalizeCopySheetDryRun(body: unknown): CopySheetDryRunResult {
  const outer = isPlainObject(body) ? body : {}
  const data = isPlainObject(outer.summary) ? outer.summary : outer
  const limits = isPlainObject(data.limits) ? data.limits : {}
  const fieldDisclosures: CopySheetFieldDisclosure[] = []
  const viewFilterLeavesDropped: CopySheetViewFilterDrop[] = []
  const asViewDrops = (list: unknown): unknown[] => (Array.isArray(list)
    ? list.map((item) => (isPlainObject(item) ? { reason: 'VIEW_FILTER_LEAF_DROPPED', ...item } : item))
    : [])
  const items: unknown[] = [
    ...(Array.isArray(data.disclosures) ? data.disclosures : []),
    ...(Array.isArray(data.fieldDisclosures) ? data.fieldDisclosures : []),
    ...asViewDrops(data.droppedViewFilterLeaves),
    ...asViewDrops(data.viewFilterLeavesDropped),
  ]
  for (const item of items) {
    if (!isPlainObject(item)) continue
    const reason = (optionalStringValue(item.reason) ?? optionalStringValue(item.code) ?? '').trim()
    const viewId = optionalStringValue(item.viewId)
    if (reason === 'VIEW_FILTER_LEAF_DROPPED') {
      const count = copySheetCount(item.count)
      if (viewId && count !== null && count > 0) viewFilterLeavesDropped.push({ viewId, count })
      continue
    }
    const fieldId = optionalStringValue(item.fieldId)
    if (fieldId && reason) fieldDisclosures.push({ fieldId, reason })
  }
  return {
    rowCount: copySheetCount(data.rowCount),
    fieldCount: copySheetCount(data.fieldCount),
    builtFieldCount: copySheetCount(data.builtFieldCount),
    viewCount: copySheetCount(data.viewCount),
    overLimit: data.overLimit === true || data.exceedsLimit === true,
    rowLimit: copySheetCount(limits.maxRows) ?? copySheetCount(data.rowLimit) ?? copySheetCount(data.limit),
    fieldDisclosures,
    viewFilterLeavesDropped,
    autoNumberRenumberedRows: copySheetCount(data.autoNumberRenumberedRows) ?? 0,
  }
}

/**
 * 201 answer (ADR §3/§8; route `buildSuccessBody`): `{ sheet: { id, baseId, name, copiedFrom }, summary,
 * batchId, formulaRecompute? }`. The new sheet is required — a body without `sheet.id` is a broken answer
 * and throws. `Idempotent-Replayed: true` -> `replayed`; `formulaRecompute: { attempted, recomputed,
 * failed, errorCode? }` (absent when nothing needed recomputing). Values-free toast counts come from
 * `summary`: columns prefer `builtFieldCount` (mirror columns are not built) over the source `fieldCount`,
 * and the grant total is ADR §3's 「Z 条授权（含 R 条记录级）」 — the summary's per-table counters
 * (`permissionRowCount` is table-level only; `fieldPermissionRowCount`, `viewPermissionRowCount`,
 * `recordPermissionRowCount`) summed, so Z really contains R.
 */
export function normalizeCopySheetResult(body: unknown, replayedHeader: string | null): CopySheetResult {
  const data = isPlainObject(body) ? body : {}
  const rawSheet = isPlainObject(data.sheet) ? data.sheet : null
  const id = rawSheet ? optionalStringValue(rawSheet.id) : undefined
  if (!rawSheet || !id) {
    const error = new Error('Invalid copy sheet response') as Error & { status?: number }
    error.name = 'MultitableApiError'
    throw error
  }
  const sheet: MetaSheet = {
    ...(rawSheet as Partial<MetaSheet>),
    id,
    name: stringValue(rawSheet.name),
    baseId: optionalStringValue(rawSheet.baseId) ?? null,
  }
  const recompute = isPlainObject(data.formulaRecompute) ? data.formulaRecompute : null
  const counts = isPlainObject(data.summary) ? data.summary : data
  const grantParts = [counts.permissionRowCount, counts.fieldPermissionRowCount, counts.viewPermissionRowCount, counts.recordPermissionRowCount]
    .map(copySheetCount)
    .filter((n): n is number => n !== null)
  return {
    sheet,
    replayed: (replayedHeader ?? '').trim().toLowerCase() === 'true',
    formulaRecompute: recompute
      ? {
        attempted: copySheetCount(recompute.attempted),
        recomputed: copySheetCount(recompute.recomputed),
        failed: recompute.failed === true || (copySheetCount(recompute.failed) ?? 0) > 0,
        errorCode: optionalStringValue(recompute.errorCode) ?? null,
      }
      : null,
    summary: {
      rowCount: copySheetCount(counts.rowCount),
      fieldCount: copySheetCount(counts.builtFieldCount) ?? copySheetCount(counts.fieldCount),
      permissionRowCount: grantParts.length > 0 ? grantParts.reduce((sum, n) => sum + n, 0) : null,
      recordPermissionRowCount: copySheetCount(counts.recordPermissionRowCount),
    },
  }
}

/**
 * Non-2xx -> CopySheetError. Reads the code from the shared `{ error: { code } }` / `{ error: 'CODE' }`
 * envelopes, and the structured extras from the error object and its `details` (innermost wins, the
 * same tolerance `recordApprovalConflictFields` uses). The first-failure row may sit flat or under
 * `firstFailure` / `failure`. Server `message` is dropped on purpose (see CopySheetError).
 *
 * The code is always the OUTER `error.code`: the route's `fail()` nests extras under `details`, so the
 * row failure's inner record code (`details.code`) never replaces `COPY_ROW_VALIDATION_FAILED`.
 */
export function buildCopySheetError(status: number, body: unknown, isZh: boolean): CopySheetError {
  const envelope = isPlainObject(body) ? body : {}
  const errorValue = envelope.error
  const errorObject = isPlainObject(errorValue) ? errorValue : {}
  const fields: Record<string, unknown> = { ...errorObject, ...(isPlainObject(errorObject.details) ? errorObject.details : {}) }
  const failure = isPlainObject(fields.firstFailure)
    ? fields.firstFailure
    : isPlainObject(fields.failure) ? fields.failure : fields
  const code = typeof errorValue === 'string'
    ? optionalStringValue(errorValue)
    : optionalStringValue(errorObject.code)
  const error = new Error(apiDefaultErrorMessage(code, status, isZh)) as CopySheetError
  error.name = COPY_SHEET_ERROR_NAME
  error.status = status
  if (code) error.code = code
  // Extras are carried ONLY for the refusal they belong to: the row position/column of the first failing
  // row only for COPY_ROW_VALIDATION_FAILED, the column at fault only for a post-gate 422 structural code,
  // counts only for a size refusal. Anything else — above all the 403 gate refusal — can never transport a
  // count or a column id to the UI, even if a backend attached one (a hidden column's id on a 403 would be
  // exactly the oracle ADR §1.9 forbids).
  if (code === 'COPY_ROW_VALIDATION_FAILED') {
    const rowIndex = copySheetCount(failure.rowIndex)
    if (rowIndex !== null) error.rowIndex = rowIndex
    const fieldId = optionalStringValue(failure.fieldId)
    if (fieldId) error.fieldId = fieldId
  }
  if (status === 422 && code && COPY_SHEET_STRUCTURAL_FIELD_CODES.has(code)) {
    const fieldId = optionalStringValue(fields.fieldId)
    if (fieldId) error.fieldId = fieldId
    const viewId = optionalStringValue(fields.viewId)
    if (viewId) error.viewId = viewId
  }
  if (code === 'COPY_TOO_MANY_FIELDS') {
    const fieldCount = copySheetCount(fields.fieldCount)
    if (fieldCount !== null) error.fieldCount = fieldCount
    const limit = copySheetCount(fields.limit)
    if (limit !== null) error.limit = limit
  } else if (code === 'COPY_TOO_LARGE' || status === 413) {
    const rowCount = copySheetCount(fields.rowCount)
    if (rowCount !== null) error.rowCount = rowCount
    const limit = copySheetCount(fields.limit)
    if (limit !== null) error.limit = limit
  }
  return error
}

// The 409 body may arrive flat (`{ code, approvalInstanceId, ... }`), under the shared
// `{ error: { ... } }` envelope the rest of this file's errors use, or — what the REAL route sends —
// one level deeper still, under `error.details`:
//   { ok:false, error:{ code, message, details:{ submissionId, approvalInstanceId, requestNo, status } } }
// (core-backend/src/routes/multitable-record-approvals.ts `fail()` + the service's RecordApprovalError
// details, pinned by its own unit test). Read ALL THREE and let the innermost win: reading `details`
// too is strictly more tolerant than reading only the flat keys, so a leaner backend still degrades to
// the plain "already in approval" notice instead of silently losing the identifiers.
function recordApprovalConflictFields(body: unknown): Record<string, unknown> {
  if (!isPlainObject(body)) return {}
  const nested = isPlainObject(body.error) ? body.error : undefined
  const data = isPlainObject(body.data) ? body.data : undefined
  const detailsCandidate = nested?.details ?? data?.details ?? body.details
  const details = isPlainObject(detailsCandidate) ? detailsCandidate : undefined
  return { ...body, ...(data ?? {}), ...(nested ?? {}), ...(details ?? {}) }
}

/**
 * The page size the record-drawer template picker asks for. The route's default is 20 (approvals.ts
 * `parsePaging(req.query.pageSize, 20)`) and its hard ceiling is MAX_APPROVAL_PAGE_SIZE = 200, so a
 * tenant with more than 20 published templates would otherwise get a SILENTLY truncated picker with no
 * paging and (by design) no free-text id fallback. We ask for the ceiling and the dialog says so when
 * the answer is full.
 */
export const RECORD_APPROVAL_TEMPLATE_PAGE_SIZE = 200

function normalizeApprovalTemplateSummary(value: unknown): MetaApprovalTemplateSummary | null {
  if (!isPlainObject(value) || typeof value.id !== 'string' || !value.id) return null
  const name = optionalStringValue(value.name)
  const status = optionalStringValue(value.status)
  return { id: value.id, ...(name ? { name } : {}), ...(status ? { status } : {}) }
}

function normalizeApprovalFormOptions(value: unknown): MetaApprovalFormOption[] | undefined {
  if (!Array.isArray(value)) return undefined
  const options = value
    .map((entry): MetaApprovalFormOption | null => {
      // A bare string option (`["A","B"]`) is as common in hand-authored schemas as the {label,value} pair.
      if (typeof entry === 'string') return entry ? { label: entry, value: entry } : null
      if (!isPlainObject(entry)) return null
      const rawValue = typeof entry.value === 'string' ? entry.value : undefined
      const label = optionalStringValue(entry.label) ?? rawValue
      if (rawValue === undefined || label === undefined) return null
      return { label, value: rawValue }
    })
    .filter((entry): entry is MetaApprovalFormOption => entry !== null)
  return options.length > 0 ? options : undefined
}

// The same five operators the server's stored-schema read accepts (ApprovalProductService
// isVisibilityOperator / types/approval-product.ts FormFieldVisibilityOperator).
const APPROVAL_VISIBILITY_OPERATORS: ReadonlySet<string> = new Set(['eq', 'neq', 'in', 'isEmpty', 'notEmpty'])

// Carried VERBATIM: `value`/`values` are NOT coerced (a legacy string '5' on a number field stays the
// string '5') — the dialog must evaluate exactly what the server evaluates. A shape the server would
// never serve (its stored-schema read validates every rule) is dropped, which degrades to the
// pre-existing "always shown" behaviour rather than inventing a rule.
function normalizeApprovalFormVisibilityRule(value: unknown): MetaApprovalFormVisibilityRule | undefined {
  if (!isPlainObject(value)) return undefined
  const fieldId = typeof value.fieldId === 'string' ? value.fieldId.trim() : ''
  const operator = typeof value.operator === 'string' ? value.operator : ''
  if (!fieldId || !APPROVAL_VISIBILITY_OPERATORS.has(operator)) return undefined
  return {
    fieldId,
    operator: operator as MetaApprovalFormVisibilityOperator,
    ...(value.value !== undefined ? { value: value.value } : {}),
    ...(Array.isArray(value.values) ? { values: [...value.values] } : {}),
  }
}

// Mirror of the server's collectRuntimeGraphRequesterChoiceSources (ApprovalProductService): only
// `approval` and `handler` nodes, only `config.assigneeSources[].kind === 'requester_choice'`. Boolean
// only — the graph itself is not carried.
function approvalGraphRequiresRequesterChoice(graph: unknown): boolean {
  if (!isPlainObject(graph) || !Array.isArray(graph.nodes)) return false
  return graph.nodes.some((node: unknown) => {
    if (!isPlainObject(node) || (node.type !== 'approval' && node.type !== 'handler')) return false
    const config = isPlainObject(node.config) ? node.config : undefined
    const sources = config && Array.isArray(config.assigneeSources) ? config.assigneeSources : []
    return sources.some((source: unknown) => isPlainObject(source) && source.kind === 'requester_choice')
  })
}

// VALUES-FREE on purpose: `defaultValue` is deliberately NOT carried over — the submit dialog starts
// empty and the actor types what they mean to submit. `visibilityRule` IS carried: it is schema
// (template-authored constants), and the dialog needs it to hide exactly what the server prunes.
function normalizeApprovalFormField(value: unknown): MetaApprovalFormField | null {
  if (!isPlainObject(value)) return null
  const id = optionalStringValue(value.id) ?? optionalStringValue(value.fieldId)
  if (!id) return null
  const type = optionalStringValue(value.type) ?? 'unknown'
  const label = optionalStringValue(value.label) ?? optionalStringValue(value.name) ?? id
  const placeholder = optionalStringValue(value.placeholder)
  const options = normalizeApprovalFormOptions(value.options)
  const visibilityRule = normalizeApprovalFormVisibilityRule(value.visibilityRule)
  return {
    id,
    type,
    label,
    ...(value.required === true ? { required: true } : {}),
    ...(placeholder ? { placeholder } : {}),
    ...(options ? { options } : {}),
    ...(visibilityRule ? { visibilityRule } : {}),
  }
}

function normalizeApprovalTemplateDetail(body: unknown, fallbackId: string): MetaApprovalTemplateDetail {
  const root = isPlainObject(body) ? body : {}
  // `{ template: {...} }` / `{ data: {...} }` envelopes and the bare DTO all reach here.
  const record = isPlainObject(root.template) ? root.template : isPlainObject(root.data) ? root.data : root
  const activeVersion = isPlainObject(record.activeVersion) ? record.activeVersion : undefined
  const schema = isPlainObject(record.formSchema)
    ? record.formSchema
    : activeVersion && isPlainObject(activeVersion.formSchema)
      ? activeVersion.formSchema
      : {}
  const rawFields = Array.isArray(schema.fields)
    ? schema.fields
    : Array.isArray(record.formFields)
      ? record.formFields
      : Array.isArray(record.fields)
        ? record.fields
        : []
  const name = optionalStringValue(record.name)
  const status = optionalStringValue(record.status)
  // Both ids are VALUES-FREE identifiers carried for ONE reason: GET /api/approval-templates/:id
  // serves the LATEST version's form schema (ApprovalProductService.getTemplate -> loadTemplateBundle
  // preference 'latest'), while the create path validates against the ACTIVE published one
  // ('active'). When the two differ the template has an unpublished draft edit and the form on screen
  // is not the form the server will validate — the dialog warns instead of sending the actor into an
  // unfixable 400. Fixing the read itself is a backend change, out of this surface's reach.
  const activeVersionId = optionalStringValue(record.activeVersionId) ?? optionalStringValue(record.active_version_id)
  const latestVersionId = optionalStringValue(record.latestVersionId) ?? optionalStringValue(record.latest_version_id)
  const graph = isPlainObject(record.approvalGraph)
    ? record.approvalGraph
    : activeVersion && isPlainObject(activeVersion.approvalGraph)
      ? activeVersion.approvalGraph
      : undefined
  return {
    id: optionalStringValue(record.id) ?? fallbackId,
    ...(name ? { name } : {}),
    ...(status ? { status } : {}),
    ...(activeVersionId ? { activeVersionId } : {}),
    ...(latestVersionId ? { latestVersionId } : {}),
    ...(optionalStringValue(record.servedVersionId) ? { servedVersionId: optionalStringValue(record.servedVersionId) } : {}),
    formFields: rawFields
      .map((entry: unknown) => normalizeApprovalFormField(entry))
      .filter((entry): entry is MetaApprovalFormField => entry !== null),
    ...(approvalGraphRequiresRequesterChoice(graph) ? { servedGraphRequiresRequesterChoice: true as const } : {}),
  }
}

function normalizeRecordApprovalDrift(value: unknown): MetaRecordApprovalDrift {
  const record = objectValue(value)
  const changedFieldIds = Array.isArray(record.changedFieldIds)
    ? record.changedFieldIds.filter((id): id is string => typeof id === 'string' && id.length > 0)
    : []
  // `changed` is the server's own verdict; an absent flag with a non-empty id list still means changed.
  return { changed: record.changed === true || changedFieldIds.length > 0, changedFieldIds }
}

function normalizeRecordApprovalSubmission(value: unknown): MetaRecordApprovalSubmission | null {
  if (!isPlainObject(value)) return null
  const id = optionalStringValue(value.id) ?? optionalStringValue(value.submissionId)
  const templateId = optionalStringValue(value.templateId) ?? optionalStringValue(value.template_id)
  if (!id || !templateId) return null
  const templateName = optionalStringValue(value.templateName) ?? optionalStringValue(value.template_name)
  const status = optionalStringValue(value.status) ?? 'pending'
  const outcome = optionalStringValue(value.outcome)
  const approvalInstanceId = optionalStringValue(value.approvalInstanceId) ?? optionalStringValue(value.approval_instance_id)
  const requestNo = optionalStringValue(value.requestNo)
    ?? optionalStringValue(value.approvalRequestNo)
    ?? optionalStringValue(value.request_no)
  const submittedBy = optionalStringValue(value.submittedBy) ?? optionalStringValue(value.submitted_by)
  const submittedByName = optionalStringValue(value.submittedByName) ?? optionalStringValue(value.submitted_by_name)
  const createdAt = optionalStringValue(value.createdAt) ?? optionalStringValue(value.created_at)
  const completedAt = optionalStringValue(value.completedAt) ?? optionalStringValue(value.completed_at)
  const error = optionalStringValue(value.error)
  const rawVersion = value.recordVersionAtSubmit ?? value.record_version_at_submit
  return {
    id,
    templateId,
    ...(templateName ? { templateName } : {}),
    status,
    ...(outcome ? { outcome } : {}),
    ...(approvalInstanceId ? { approvalInstanceId } : {}),
    ...(requestNo ? { requestNo } : {}),
    ...(submittedBy ? { submittedBy } : {}),
    ...(submittedByName ? { submittedByName } : {}),
    ...(typeof rawVersion === 'number' && Number.isFinite(rawVersion) ? { recordVersionAtSubmit: rawVersion } : {}),
    ...(createdAt ? { createdAt } : {}),
    ...(completedAt ? { completedAt } : {}),
    ...(error ? { error } : {}),
    drift: normalizeRecordApprovalDrift(value.drift),
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

/**
 * One task dispatched from a record, as the record's 关联任务 panel lists it
 * (`GET /api/multitable/sheets/:sheetId/records/:recordId/tasks`): ids, the title, the status and the
 * dates. `isMine` is whether the viewer created it. No person and no record value.
 */
/** C1/S2 synthetic integration preview: fixed catalog ids only (no rows, no connection, no URL). */
export interface AutomationIntegrationPreviewCatalog {
  planId: string
  operation: { id: string; version: number }
  consumer: string
  fixtureIds: string[]
  mappingPresetIds: string[]
  budget: { maxPages: number; maxRows: number; maxBytes: number; maxInFlight: number; deadlineMs: number }
}

/** iPaaS S4-d: one manual run of a rule's read and convert steps. `rows` are the last step's, with `columns` as keys. */
export interface AutomationStepsPreviewResult {
  outcome: string
  reason: string
  steps: Array<{ index: number; stepPath?: string; type: string; output: Record<string, unknown> }>
  /** Which branch was selected for preview. A null key means none matched. */
  branches?: Array<{ index: number; key: string | null }>
  columns?: string[]
  rows?: Array<Record<string, unknown>>
  failed?: { rows: number[]; fields: string[] }
  /** Only when the rule names fields to write back to and the deployment allows it. */
  writeBack?: AutomationRowWriteBackOffer
}

export type AutomationRowWriteBackOffer =
  | { ready: true; recordVersion: number; digest: string; row: Array<{ fieldId: string; value: unknown }>; changes: Array<{ fieldId: string; column: string; value: unknown; current: unknown }> }
  | { ready: false; reason: string; fieldIds?: string[] }

type RowWriteConfirmation = { recordId: string; recordVersion: number; digest: string }
type RowFillValue = string | number | boolean | null
export type RowFillRule = { id: string; name: string }
export type RowFillResult =
  | {
      ready: true
      recordVersion: number
      digest: string
      row: Array<{ fieldId: string; value: RowFillValue }>
      changes: Array<{ fieldId: string; value: RowFillValue; current: RowFillValue }>
    }
  | { ready: false; reason: 'nothing_found' | 'not_writable' | 'row_unavailable' | 'busy' | 'unavailable' }
  | { ready: false; reason: 'wrong_kind'; fieldIds: string[] }

export interface AutomationIntegrationPreviewRequest {
  planId: string
  fixtureId: string
  mappingPresetId: string
}

export interface AutomationIntegrationPreviewRow {
  index: number
  status: string
  businessKeyDigest: string
  payloadDigest: string
  fields: Record<string, string | number | boolean | null>
}

/** Synthetic preview result. It is never a send/apply authority: the four flags are always false. */
export interface AutomationIntegrationPreviewResult {
  ok: true
  synthetic: true
  summary: {
    outcome: string
    fixtureId: string
    mappingPresetId: string
    counts: { pages: number; rows: number; bytes: number }
    durationMs: number
    steps: Array<{ stepId: string; type: string; status: string; durationMs: number }>
  }
  preview: {
    intent: string
    rowCount: number
    planDigest: string
    keyDefinitionDigest: string
    locatorDigest: string
    rows: AutomationIntegrationPreviewRow[]
  }
  canSend: false
  canApply: false
  tokenIssued: false
  externalWriteAttempted: false
}

export interface MetaRecordTaskItem {
  id: string
  title: string
  status: string
  completionMode: string | null
  dueAt: string | null
  dueDate: string | null
  createdAt: string | null
  isMine: boolean
}

/** One page of a record's tasks. `hasMore` is the server's own flag; `degraded` means the server
 *  could not tell the session's org and answered no rows. */
export interface MetaRecordTaskListPage {
  items: MetaRecordTaskItem[]
  hasMore: boolean
  degraded: boolean
}

function normalizeRecordTaskItem(value: unknown): MetaRecordTaskItem | null {
  if (!isPlainObject(value)) return null
  const id = optionalStringValue(value.id)
  if (!id) return null
  return {
    id,
    title: typeof value.title === 'string' ? value.title : '',
    status: typeof value.status === 'string' ? value.status : '',
    completionMode: optionalStringValue(value.completionMode) ?? null,
    dueAt: optionalStringValue(value.dueAt) ?? null,
    dueDate: optionalStringValue(value.dueDate) ?? null,
    createdAt: optionalStringValue(value.createdAt) ?? null,
    isMine: value.isMine === true,
  }
}

function stringValue(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback
}

function optionalStringValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value : undefined
}

function objectValue(value: unknown): Record<string, unknown> {
  return isPlainObject(value) ? value : {}
}

function normalizeAutomationRulePayload(value: unknown): AutomationRule {
  const payload = isPlainObject(value) && isPlainObject(value.rule) ? value.rule : value
  const record = objectValue(payload)
  const triggerType = stringValue(record.triggerType ?? record.trigger_type) as AutomationRule['triggerType']
  const triggerConfig = objectValue(record.triggerConfig ?? record.trigger_config)
  const actionType = stringValue(record.actionType ?? record.action_type) as AutomationRule['actionType']
  const actionConfig = objectValue(record.actionConfig ?? record.action_config)
  const conditions = isPlainObject(record.conditions)
    ? record.conditions as unknown as AutomationRule['conditions']
    : undefined
  const actions = Array.isArray(record.actions)
    ? record.actions as AutomationRule['actions']
    : undefined

  return {
    id: stringValue(record.id),
    sheetId: stringValue(record.sheetId ?? record.sheet_id),
    name: stringValue(record.name),
    triggerType,
    triggerConfig,
    trigger: isPlainObject(record.trigger)
      ? record.trigger as unknown as AutomationRule['trigger']
      : { type: triggerType, config: triggerConfig },
    conditions,
    actions,
    actionType,
    actionConfig,
    enabled: record.enabled !== false,
    createdAt: optionalStringValue(record.createdAt ?? record.created_at),
    updatedAt: optionalStringValue(record.updatedAt ?? record.updated_at),
    createdBy: optionalStringValue(record.createdBy ?? record.created_by),
    executionMode: optionalStringValue(record.executionMode ?? record.execution_mode) ?? null,
  }
}

function firstFieldError(fieldErrors?: Record<string, string>): string | null {
  if (!fieldErrors) return null
  const first = Object.values(fieldErrors).find((msg) => typeof msg === 'string' && msg.trim())
  return first ?? null
}

// Extract the download filename from a Content-Disposition header (handles both `filename="x.csv"` and
// RFC-5987 `filename*=UTF-8''x.csv`). Falls back to a generic name so the download always has one.
function parseContentDispositionFilename(header: string | null): string {
  if (header) {
    const star = header.match(/filename\*=(?:UTF-8'')?([^;]+)/i)
    if (star?.[1]) {
      try { return decodeURIComponent(star[1].trim().replace(/^["']|["']$/g, '')) } catch { /* fall through */ }
    }
    const plain = header.match(/filename="?([^";]+)"?/i)
    if (plain?.[1]) return plain[1].trim()
  }
  return 'export'
}

type RawInboxItem = RawComment & {
  unread?: boolean
  mentioned?: boolean
  baseId?: string | null
  sheetId?: string | null
  viewId?: string | null
  recordId?: string | null
  // G-10 (docket #68): additive display names alongside the ids above.
  baseName?: string | null
  sheetName?: string | null
  viewName?: string | null
  fieldName?: string | null
}

function normalizeCommentPresenceList(payload: { items?: MultitableCommentPresenceSummary[] } | null | undefined): {
  items: MultitableCommentPresenceSummary[]
} {
  if (!payload?.items) return { items: [] }
  return { items: payload.items.map(normalizeMultitableCommentPresenceSummary) }
}

function normalizeCommentsList(payload: { comments?: RawComment[]; items?: RawComment[] } | null | undefined): {
  comments: MultitableComment[]
} {
  if (!payload) return { comments: [] }
  if (Array.isArray(payload.comments)) return { comments: payload.comments.map((item) => normalizeMultitableComment(item)) }
  if (Array.isArray(payload.items)) return { comments: payload.items.map((item) => normalizeMultitableComment(item)) }
  return { comments: [] }
}

export function normalizeMultitableCommentPresenceSummary(summary: Partial<MultitableCommentPresenceSummary> & {
  spreadsheetId?: string
  rowId?: string
}): MultitableCommentPresenceSummary {
  const containerId = typeof summary.containerId === 'string'
    ? summary.containerId
    : typeof summary.spreadsheetId === 'string'
      ? summary.spreadsheetId
      : ''
  const targetId = typeof summary.targetId === 'string'
    ? summary.targetId
    : typeof summary.rowId === 'string'
      ? summary.rowId
      : ''
  return {
    containerId,
    targetId,
    spreadsheetId: typeof summary.spreadsheetId === 'string' ? summary.spreadsheetId : containerId || undefined,
    rowId: typeof summary.rowId === 'string' ? summary.rowId : targetId || undefined,
    unresolvedCount: typeof summary.unresolvedCount === 'number' ? summary.unresolvedCount : 0,
    fieldCounts: summary.fieldCounts && typeof summary.fieldCounts === 'object' ? summary.fieldCounts : {},
    mentionedCount: typeof summary.mentionedCount === 'number' ? summary.mentionedCount : 0,
    mentionedFieldCounts: summary.mentionedFieldCounts && typeof summary.mentionedFieldCounts === 'object' ? summary.mentionedFieldCounts : {},
  }
}

function normalizeCommentInbox(payload: { items?: RawInboxItem[]; total?: number; limit?: number; offset?: number } | null | undefined): MultitableCommentInboxPage {
  if (!payload) {
    return { items: [], total: 0, limit: 0, offset: 0 }
  }
  return {
    items: Array.isArray(payload.items)
      ? payload.items.map((item) => ({
          ...normalizeMultitableComment(item),
          unread: item.unread !== false,
          mentioned: item.mentioned === true,
          baseId: typeof item.baseId === 'string' || item.baseId === null ? item.baseId : null,
          sheetId: typeof item.sheetId === 'string'
            ? item.sheetId
            : typeof item.spreadsheetId === 'string'
              ? item.spreadsheetId
              : null,
          viewId: typeof item.viewId === 'string' || item.viewId === null ? item.viewId : null,
          recordId: typeof item.recordId === 'string'
            ? item.recordId
            : typeof item.rowId === 'string'
              ? item.rowId
              : null,
          // G-10 (docket #68): additive display names — string-or-null pass-through, same shape
          // discipline as the id fields above; anything else (missing key, wrong type) normalizes to
          // null so the FE's `name ?? id` fallback always has a defined id to fall back to.
          baseName: typeof item.baseName === 'string' || item.baseName === null ? item.baseName : null,
          sheetName: typeof item.sheetName === 'string' || item.sheetName === null ? item.sheetName : null,
          viewName: typeof item.viewName === 'string' || item.viewName === null ? item.viewName : null,
          fieldName: typeof item.fieldName === 'string' || item.fieldName === null ? item.fieldName : null,
        })) as MultitableCommentInboxItem[]
      : [],
    total: typeof payload.total === 'number' ? payload.total : 0,
    limit: typeof payload.limit === 'number' ? payload.limit : 0,
    offset: typeof payload.offset === 'number' ? payload.offset : 0,
  }
}

function normalizeCommentMentionSummaryItem(
  item: Partial<CommentMentionSummaryItem> | null | undefined,
): CommentMentionSummaryItem {
  return {
    rowId: typeof item?.rowId === 'string' ? item.rowId : '',
    mentionedCount: typeof item?.mentionedCount === 'number' ? item.mentionedCount : 0,
    unreadCount: typeof item?.unreadCount === 'number' ? item.unreadCount : 0,
    mentionedFieldIds: Array.isArray(item?.mentionedFieldIds)
      ? item.mentionedFieldIds.filter((value): value is string => typeof value === 'string')
      : [],
  }
}

function normalizeCommentMentionSummary(
  payload: Partial<CommentMentionSummary> | null | undefined,
): CommentMentionSummary {
  const items = Array.isArray(payload?.items)
    ? payload.items
      .map((item) => normalizeCommentMentionSummaryItem(item))
      .filter((item) => item.rowId.length > 0)
    : []

  return {
    spreadsheetId: typeof payload?.spreadsheetId === 'string' ? payload.spreadsheetId : '',
    unresolvedMentionCount: typeof payload?.unresolvedMentionCount === 'number' ? payload.unresolvedMentionCount : 0,
    unreadMentionCount: typeof payload?.unreadMentionCount === 'number' ? payload.unreadMentionCount : 0,
    mentionedRecordCount: typeof payload?.mentionedRecordCount === 'number' ? payload.mentionedRecordCount : 0,
    unreadRecordCount: typeof payload?.unreadRecordCount === 'number' ? payload.unreadRecordCount : 0,
    items,
  }
}

function normalizeCommentMentionSuggestions(
  payload: {
    items?: Array<Partial<MetaCommentMentionSuggestion>>
    total?: number
    limit?: number
    query?: unknown
    hasMore?: unknown
    requiresQuery?: unknown
    minQueryLength?: unknown
  } | null | undefined,
): {
  items: MetaCommentMentionSuggestion[]
  total: number
  limit: number
  query: string
  hasMore: boolean
  requiresQuery: boolean
  minQueryLength: number
} {
  return {
    items: Array.isArray(payload?.items)
      ? payload.items
        .map((item) => ({
          id: typeof item?.id === 'string' ? item.id : '',
          label: typeof item?.label === 'string' ? item.label : '',
          subtitle: typeof item?.subtitle === 'string' ? item.subtitle : undefined,
        }))
        .filter((item) => item.id.length > 0 && item.label.length > 0)
      : [],
    total: typeof payload?.total === 'number' ? payload.total : 0,
    limit: typeof payload?.limit === 'number' ? payload.limit : 0,
    // #5795 markers (see listCommentMentionSuggestions).
    query: typeof payload?.query === 'string' ? payload.query : '',
    hasMore: payload?.hasMore === true,
    requiresQuery: payload?.requiresQuery === true,
    minQueryLength: typeof payload?.minQueryLength === 'number' ? payload.minQueryLength : 1,
  }
}

function normalizeFormShareConfig(payload: Partial<FormShareConfig> | null | undefined): FormShareConfig {
  const accessMode =
    payload?.accessMode === 'dingtalk' || payload?.accessMode === 'dingtalk_granted'
      ? payload.accessMode
      : 'public'
  return {
    enabled: payload?.enabled === true,
    publicToken: typeof payload?.publicToken === 'string' ? payload.publicToken : null,
    expiresAt: typeof payload?.expiresAt === 'string' ? payload.expiresAt : null,
    status: payload?.status === 'active' || payload?.status === 'expired' ? payload.status : 'disabled',
    accessMode,
    allowedUserIds: Array.isArray(payload?.allowedUserIds)
      ? payload.allowedUserIds.filter((value): value is string => typeof value === 'string')
      : [],
    allowedUsers: normalizeSheetPermissionCandidates({
      items: Array.isArray(payload?.allowedUsers) ? payload.allowedUsers : [],
    }).items.filter((item) => item.subjectType === 'user'),
    allowedMemberGroupIds: Array.isArray(payload?.allowedMemberGroupIds)
      ? payload.allowedMemberGroupIds.filter((value): value is string => typeof value === 'string')
      : [],
    allowedMemberGroups: normalizeSheetPermissionCandidates({
      items: Array.isArray(payload?.allowedMemberGroups) ? payload.allowedMemberGroups : [],
    }).items.filter((item) => item.subjectType === 'member-group'),
  }
}

function normalizeSheetPermissionEntry(
  payload: Partial<MetaSheetPermissionEntry> | null | undefined,
): MetaSheetPermissionEntry | null {
  const subjectType =
    payload?.subjectType === 'user' || payload?.subjectType === 'role' || payload?.subjectType === 'member-group'
      ? payload.subjectType
      : null
  const subjectId = typeof payload?.subjectId === 'string' ? payload.subjectId : ''
  const accessLevel = payload?.accessLevel
  if (!subjectType || !subjectId || (accessLevel !== 'read' && accessLevel !== 'write' && accessLevel !== 'write-own' && accessLevel !== 'admin')) {
    return null
  }
  return {
    subjectType,
    subjectId,
    accessLevel,
    permissions: Array.isArray(payload?.permissions)
      ? payload.permissions.filter((value): value is string => typeof value === 'string')
      : [],
    label: typeof payload?.label === 'string' ? payload.label : subjectId,
    subtitle: typeof payload?.subtitle === 'string' || payload?.subtitle === null ? payload.subtitle ?? null : null,
    isActive: payload?.isActive !== false,
  }
}

function normalizeSheetPermissionEntries(
  payload: { items?: Array<Partial<MetaSheetPermissionEntry>> } | null | undefined,
): { items: MetaSheetPermissionEntry[] } {
  return {
    items: Array.isArray(payload?.items)
      ? payload.items
        .map((item) => normalizeSheetPermissionEntry(item))
        .filter((item): item is MetaSheetPermissionEntry => !!item)
      : [],
  }
}

function normalizeSheetPermissionCandidates(
  payload: { items?: Array<Partial<MetaSheetPermissionCandidate>>; total?: number; limit?: number; query?: string } | null | undefined,
): { items: MetaSheetPermissionCandidate[]; total: number; limit: number; query: string } {
  const items: MetaSheetPermissionCandidate[] = []
  if (Array.isArray(payload?.items)) {
    for (const item of payload.items) {
      const subjectType =
        item?.subjectType === 'user' || item?.subjectType === 'role' || item?.subjectType === 'member-group'
          ? item.subjectType
          : null
      const subjectId = typeof item?.subjectId === 'string' ? item.subjectId : ''
      const label = typeof item?.label === 'string' ? item.label : ''
      if (!subjectType || !subjectId || !label) continue
      items.push({
        subjectType,
        subjectId,
        label,
        subtitle: typeof item?.subtitle === 'string' || item?.subtitle === null ? item.subtitle ?? null : null,
        isActive: item?.isActive !== false,
        accessLevel: item?.accessLevel === 'read' || item?.accessLevel === 'write' || item?.accessLevel === 'write-own' || item?.accessLevel === 'admin'
          ? item.accessLevel
          : null,
        dingtalkBound: typeof item?.dingtalkBound === 'boolean' || item?.dingtalkBound === null
          ? item.dingtalkBound ?? null
          : null,
        dingtalkGrantEnabled: typeof item?.dingtalkGrantEnabled === 'boolean' || item?.dingtalkGrantEnabled === null
          ? item.dingtalkGrantEnabled ?? null
          : null,
        dingtalkPersonDeliveryAvailable: typeof item?.dingtalkPersonDeliveryAvailable === 'boolean' || item?.dingtalkPersonDeliveryAvailable === null
          ? item.dingtalkPersonDeliveryAvailable ?? null
          : null,
      })
    }
  }
  return {
    items,
    total: typeof payload?.total === 'number' ? payload.total : 0,
    limit: typeof payload?.limit === 'number' ? payload.limit : 0,
    query: typeof payload?.query === 'string' ? payload.query : '',
  }
}

function normalizeRecordPermissionEntry(
  payload: Partial<RecordPermissionEntry> | null | undefined,
): RecordPermissionEntry | null {
  const subjectType =
    payload?.subjectType === 'user' || payload?.subjectType === 'role' || payload?.subjectType === 'member-group'
      ? payload.subjectType
      : null
  const id = typeof payload?.id === 'string' ? payload.id : ''
  const sheetId = typeof payload?.sheetId === 'string' ? payload.sheetId : ''
  const recordId = typeof payload?.recordId === 'string' ? payload.recordId : ''
  const subjectId = typeof payload?.subjectId === 'string' ? payload.subjectId : ''
  const accessLevel =
    payload?.accessLevel === 'read' || payload?.accessLevel === 'write' || payload?.accessLevel === 'admin' || payload?.accessLevel === 'none'
      ? payload.accessLevel
      : null
  if (!id || !sheetId || !recordId || !subjectType || !subjectId || !accessLevel) return null
  return {
    id,
    sheetId,
    recordId,
    subjectType,
    subjectId,
    accessLevel,
    label: typeof payload?.label === 'string' ? payload.label : subjectId,
    subtitle: typeof payload?.subtitle === 'string' || payload?.subtitle === null ? payload.subtitle ?? null : null,
    isActive: payload?.isActive !== false,
    createdAt: typeof payload?.createdAt === 'string' ? payload.createdAt : undefined,
    createdBy: typeof payload?.createdBy === 'string' ? payload.createdBy : undefined,
  }
}

function normalizeRecordPermissionEntries(
  payload: { items?: Array<Partial<RecordPermissionEntry>> } | null | undefined,
): RecordPermissionEntry[] {
  return Array.isArray(payload?.items)
    ? payload.items
      .map((item) => normalizeRecordPermissionEntry(item))
      .filter((item): item is RecordPermissionEntry => !!item)
    : []
}

function normalizeHistoryBatchSummary(raw: unknown): HistoryBatchSummary {
  const p = (raw ?? {}) as Record<string, unknown>
  return {
    batchId: String(p.batchId ?? ''),
    sheetId: String(p.sheetId ?? ''),
    actorId: typeof p.actorId === 'string' ? p.actorId : null,
    actorName: typeof p.actorName === 'string' ? p.actorName : null,
    source: typeof p.source === 'string' ? p.source : 'rest',
    action: typeof p.action === 'string' ? p.action : 'update',
    createdAt: typeof p.createdAt === 'string' ? p.createdAt : '',
    visibleAffectedRecordCount: Number(p.visibleAffectedRecordCount ?? 0),
    visibleAffectedFieldCount: Number(p.visibleAffectedFieldCount ?? 0),
    provenanceQuality: p.provenanceQuality === 'legacy' ? 'legacy' : 'stamped',
  }
}

function normalizeHistoryChange(raw: unknown): HistoryChange {
  const p = (raw ?? {}) as Record<string, unknown>
  return {
    sheetId: String(p.sheetId ?? ''),
    recordId: String(p.recordId ?? ''),
    action: typeof p.action === 'string' ? p.action : 'update',
    version: Number(p.version ?? 0),
    changedFieldIds: Array.isArray(p.changedFieldIds) ? p.changedFieldIds.map(String) : [],
    before: p.before && typeof p.before === 'object' ? (p.before as Record<string, unknown>) : null,
    after: p.after && typeof p.after === 'object' ? (p.after as Record<string, unknown>) : null,
    // OD-W2-5a half-wire fix: the HistoryChange type + backend payload carry restoredFromVersion but this
    // normalizer dropped it, so the base History Center badge worked in component tests (which inject objects
    // directly) yet went blank on the real client wire. Pass it through (badge keys on non-null).
    restoredFromVersion: typeof p.restoredFromVersion === 'number' ? p.restoredFromVersion : null,
  }
}

function normalizeHistoryBatchDetail(raw: unknown): HistoryBatchDetail {
  const p = (raw ?? {}) as Record<string, unknown>
  return {
    batchId: String(p.batchId ?? ''),
    actorId: typeof p.actorId === 'string' ? p.actorId : null,
    actorName: typeof p.actorName === 'string' ? p.actorName : null,
    source: typeof p.source === 'string' ? p.source : 'rest',
    createdAt: typeof p.createdAt === 'string' ? p.createdAt : '',
    visibleAffectedRecordCount: Number(p.visibleAffectedRecordCount ?? 0),
    visibleAffectedFieldCount: Number(p.visibleAffectedFieldCount ?? 0),
    changes: Array.isArray(p.changes) ? p.changes.map(normalizeHistoryChange) : [],
  }
}

function normalizeRecordHistoryEntry(payload: Partial<MetaRecordRevision> | null | undefined): MetaRecordRevision | null {
  const id = typeof payload?.id === 'string' ? payload.id : ''
  const sheetId = typeof payload?.sheetId === 'string' ? payload.sheetId : ''
  const recordId = typeof payload?.recordId === 'string' ? payload.recordId : ''
  const version = typeof payload?.version === 'number' && Number.isFinite(payload.version) ? payload.version : null
  const action = payload?.action === 'create' || payload?.action === 'delete' || payload?.action === 'update'
    ? payload.action
    : null
  if (!id || !sheetId || !recordId || version === null || !action) return null
  return {
    id,
    sheetId,
    recordId,
    version,
    action,
    source: typeof payload?.source === 'string' ? payload.source : 'rest',
    actorId: typeof payload?.actorId === 'string' ? payload.actorId : null,
    actorName: typeof payload?.actorName === 'string' ? payload.actorName : null,
    changedFieldIds: Array.isArray(payload?.changedFieldIds) ? payload.changedFieldIds.map(String) : [],
    patch: isPlainObject(payload?.patch) ? payload.patch : {},
    snapshot: payload?.snapshot === null || payload?.snapshot === undefined
      ? null
      : isPlainObject(payload.snapshot) ? payload.snapshot : {},
    createdAt: typeof payload?.createdAt === 'string' ? payload.createdAt : '',
    // OD-W2-5a: pass through the R11 restore back-reference so the inspector history badge can render it.
    restoredFromVersion: typeof payload?.restoredFromVersion === 'number' ? payload.restoredFromVersion : null,
  }
}

function normalizeRecordHistoryEntries(
  payload: { items?: Array<Partial<MetaRecordRevision>> } | null | undefined,
): MetaRecordRevision[] {
  return Array.isArray(payload?.items)
    ? payload.items
      .map((item) => normalizeRecordHistoryEntry(item))
      .filter((item): item is MetaRecordRevision => !!item)
    : []
}

function normalizeRecordSubscription(payload: Partial<MetaRecordSubscription> | null | undefined): MetaRecordSubscription | null {
  const id = typeof payload?.id === 'string' ? payload.id : ''
  const sheetId = typeof payload?.sheetId === 'string' ? payload.sheetId : ''
  const recordId = typeof payload?.recordId === 'string' ? payload.recordId : ''
  const userId = typeof payload?.userId === 'string' ? payload.userId : ''
  if (!id || !sheetId || !recordId || !userId) return null
  return {
    id,
    sheetId,
    recordId,
    userId,
    createdAt: typeof payload?.createdAt === 'string' ? payload.createdAt : '',
    updatedAt: typeof payload?.updatedAt === 'string' ? payload.updatedAt : '',
  }
}

function normalizeRecordSubscriptionStatus(
  payload: { subscribed?: boolean; subscription?: Partial<MetaRecordSubscription> | null; items?: Array<Partial<MetaRecordSubscription>> } | null | undefined,
): MetaRecordSubscriptionStatus {
  const subscription = normalizeRecordSubscription(payload?.subscription ?? null)
  const items = Array.isArray(payload?.items)
    ? payload.items
      .map((item) => normalizeRecordSubscription(item))
      .filter((item): item is MetaRecordSubscription => !!item)
    : []
  return {
    subscribed: payload?.subscribed === true || !!subscription,
    subscription,
    items,
  }
}

function normalizeRecordSubscriptionNotification(
  payload: Partial<MetaRecordSubscriptionNotification> | null | undefined,
): MetaRecordSubscriptionNotification | null {
  const id = typeof payload?.id === 'string' ? payload.id : ''
  const sheetId = typeof payload?.sheetId === 'string' ? payload.sheetId : ''
  const recordId = typeof payload?.recordId === 'string' ? payload.recordId : ''
  const userId = typeof payload?.userId === 'string' ? payload.userId : ''
  // Admit ALL three known types — a missing notification.sent branch here would
  // silently DROP every button-delivered notification (returns null → filtered out).
  const eventType =
    payload?.eventType === 'comment.created' ? 'comment.created'
      : payload?.eventType === 'notification.sent' ? 'notification.sent'
        : payload?.eventType === 'record.updated' ? 'record.updated'
          : null
  // recordId is REQUIRED for record-scoped rows (comment.created / record.updated always carry the
  // record they point at) but OPTIONAL for notification.sent: a send_notification action fired by a
  // record-less trigger (approval.completed / approval.task_created / schedule / webhook) persists a
  // row with recordId '' — the server's unread-count already counts it, so dropping it here made the
  // bell badge say "1" while the panel said "暂无通知" (#5745 §5.4).
  // sheetId follows the same rule: sheet-scoped writers (automations, buttons, submit receipts) always
  // carry one, but an approval 催办 in-app notification has no sheet and no record (both ''). The
  // unread-count does not filter by sheet, so dropping it here would bring the same badge/list mismatch back.
  if (!id || !userId || !eventType) return null
  if (!sheetId && eventType !== 'notification.sent') return null
  if (!recordId && eventType !== 'notification.sent') return null
  return {
    id,
    sheetId,
    recordId,
    userId,
    eventType,
    actorId: typeof payload?.actorId === 'string' ? payload.actorId : null,
    revisionId: typeof payload?.revisionId === 'string' ? payload.revisionId : null,
    commentId: typeof payload?.commentId === 'string' ? payload.commentId : null,
    message: typeof payload?.message === 'string' ? payload.message : null,
    createdAt: typeof payload?.createdAt === 'string' ? payload.createdAt : '',
    readAt: typeof payload?.readAt === 'string' ? payload.readAt : null,
  }
}

function readNotificationField(res: Response, isZh: boolean, field: 'items'): Promise<MetaRecordSubscriptionNotification[]>
function readNotificationField(res: Response, isZh: boolean, field: 'count' | 'updated'): Promise<number>
async function readNotificationField(
  res: Response,
  isZh: boolean,
  field: 'items' | 'count' | 'updated',
): Promise<MetaRecordSubscriptionNotification[] | number> {
  if (!res.ok) return parseJson<never>(res, isZh)
  function fail(): never {
    throw new Error(isZh ? '通知响应无效' : 'Invalid notification response')
  }
  const parsed = safeParseJson(await res.text())
  if (!isPlainObject(parsed)) fail()
  if ('ok' in parsed && parsed.ok !== true) fail()
  const source = 'data' in parsed ? parsed.data : parsed
  if (!isPlainObject(source)) fail()
  if (field === 'items') {
    const items = source.items
    if (!Array.isArray(items)) fail()
    return items
      .map(normalizeRecordSubscriptionNotification)
      .filter((item): item is MetaRecordSubscriptionNotification => !!item)
  }
  const value = source[field]
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) fail()
  return value
}

function normalizeCommentsParams(params: { containerId: string; targetId: string; targetFieldId?: string | null } | MetaCommentsScope) {
  if ('containerType' in params) {
    return {
      containerId: params.containerId,
      targetId: params.targetId,
      targetFieldId: params.targetFieldId ?? null,
    }
  }
  return {
    containerId: params.containerId,
    targetId: params.targetId,
    targetFieldId: params.targetFieldId ?? null,
  }
}

export interface ViewAggregateGroup {
  key: string | number | boolean | null
  count: number
  aggregates: Record<string, { fn: string; value: number }>
  // Nested grouping: per-level subtotals form a tree. `children` is present iff the view groups by a
  // deeper level (view.groupInfo.fieldIds[i+1]). Each node's `aggregates` are computed INDEPENDENTLY
  // over that node's full membership (avg/countDistinct are NOT roll-up-able from children).
  children?: ViewAggregateGroup[]
}
export interface ViewAggregateResult {
  total: number
  aggregates: Record<string, { fn: string; value: number }>
  // #4-3b-2a: present only when the view groups (view.groupInfo resolves to ≥1 allowed, non-computed
  // field); otherwise absent (response is byte-identical to the grand-total-only shape).
  // `groupFieldId` = the level-1 field (legacy single-field reader back-compat); `groupFieldIds` = the
  // ordered 1-3 level fields (nested grouping). `groups` is the per-level subtotal tree.
  groupFieldId?: string
  groupFieldIds?: string[]
  groups?: ViewAggregateGroup[]
  // A5 full-column scale stats: present ONLY when `statsFields` was requested. Per-field { min, max,
  // count } over the WHOLE filtered (+ permission-masked) column — the conditional-formatting scale
  // (data-bar denominator + color-scale endpoints) uses this instead of the client page's local min/max.
  // A requested field that the actor cannot read (hidden / denied / tainted / non-numeric) is OMITTED
  // here (its distribution must not leak), so a missing field → caller keeps its page-local fallback.
  stats?: Record<string, { min: number; max: number; count: number }>
}

// Formula dry-run (#5b, design #1869). Diagnostics carry structured context; the client localizes by
// kind/code and NEVER renders `message` in the UI (message is debug/EN-only).
export type DryRunDiagnosticKind = 'unknown_field' | 'unsupported' | 'runtime' | 'type_mismatch' | 'missing_sample'
export interface DryRunDiagnostic {
  severity: 'error' | 'warning' | 'info'
  kind: DryRunDiagnosticKind
  message: string
  code?: string
  fieldId?: string
  expectedType?: string
  actualType?: string
}
export interface DryRunResult {
  success: boolean
  result?: string | number | boolean | null
  resultType?: 'number' | 'string' | 'boolean' | 'date' | 'null'
  referencedFields: string[]
  diagnostics: DryRunDiagnostic[]
}

// AI field shortcut (A3, design multitable-ai-shortcut-frontend-a3-design-20260611).
// These types mirror the PINNED A2 wire contract 1:1
// (packages/core-backend/src/routes/multitable-ai.ts; the run key set is
// asserted route-level in the backend integration suite). Do not reshape here —
// the useAiShortcut adapter owns the PatchResult synthesis.
export type AiShortcutKind = 'summarize' | 'classify' | 'extract' | 'translate'

export interface AiShortcutConfigInput {
  kind: AiShortcutKind
  sourceFieldIds: string[]
  params?: { options?: string[]; targetLang?: string; instruction?: string }
}

export interface AiShortcutUsage {
  promptTokens: number
  completionTokens: number
}

// Layer 1 record-level version restore (POST .../restore).
export interface RestoreRecordResult {
  recordId: string
  newVersion: number
  /** true when the restorable diff was empty — no write, no new revision. */
  noop: boolean
  restoredFieldIds: string[]
  /** Always [] under atomic reject; reserved for a future partial-restore mode. */
  skippedFieldIds: string[]
}

// T6: a record-version restore PREVIEW (read-only) — the masked diff a restore would apply, plus the
// preview identity the execute consumes. `previewIdentity` is null when not executable (schema drift).
export interface RestorePreviewChange {
  fieldId: string
  op: 'set' | 'unset'
  value: unknown
}
export interface RestorePreviewResult {
  changes: RestorePreviewChange[]
  visibleAffectedFieldCount: number
  schemaDrift: boolean
  targetVersion: number
  previewIdentity: string | null
}

// T8-2 / W2 exact-anchor Reset (DESTRUCTIVE sheet-wide recovery). Destructive authority is EXACT only — a
// Global History `historyBatchId` (server-resolved to its sealed terminal operation) or a direct
// `anchorOperationId` (sealed operation endpoint id). A free wall-clock time is never accepted; `createdAt`/
// `asOf` display text is rendered client-side from history-batch metadata and is never part of this request.
export type ExactAnchorRequest =
  | { historyBatchId: string; anchorOperationId?: never }
  | { anchorOperationId: string; historyBatchId?: never }

// `summary.deleteCount` = records created after the anchor (plus deleted-at-anchor-but-live-now) that go to
// the recycle bin; `visibleRevertCount` = survivors reverted to the anchor state. `summary.resurrectCount` =
// records that existed at the anchor but have no live row now — the exact-anchor kernel fails these CLOSED
// (`inbound-unprovable`, at-anchor inbound link history can't be proven), so the server withholds the token.
// The client independently refuses malformed/incompatible responses that combine this count with a token.
// No recovered field VALUES are exposed here — only ids and counts.
export interface ResetPreview {
  strategy: string
  anchorOperationId?: string
  anchorSeq?: string
  checkpointId?: string
  historyBatchId?: string
  summary: {
    visibleRevertCount: number
    deleteCount: number
    resurrectCount: number
    driftCount: number
    effectiveWriteCount: number
  }
  deleteRecordIds: string[]
  previewIdentity: string | null
}
export interface ResetResult {
  strategy: string
  mode?: string
  anchorOperationId?: string
  anchorSeq?: string
  revertedCount?: number
  deletedCount?: number
  deletedRecordIds?: string[]
}

// D6 archive recovery is sheet-scoped. The client keeps the server's preview
// identity opaque and only exposes the values-free plan counts to callers.
export type RecoveryArchiveScope =
  | { kind: 'whole_sheet' }
  | { kind: 'selected_records'; recordIds: string[] }
  | { kind: 'selected_fields'; recordIds: string[]; fieldIds: string[] }

export interface RecoveryArchiveCatalogEntry {
  generationId: string
  recoveryPointAt: string
  archivedAt: string
  expiresAt: string
  anchorSeq: string
  coverageRowCount: string
  superseded: boolean
}

export interface RecoveryArchiveCatalogPage {
  entries: RecoveryArchiveCatalogEntry[]
  nextCursor: string | null
}

export interface RecoveryArchivePreview {
  generationId: string
  mode: 'revert' | 'reset'
  scopeKind: RecoveryArchiveScope['kind']
  executionKind: 'sync' | 'async'
  executable: boolean
  blockedReason: 'no_changes' | 'unsupported_attachments' | 'schema_drift' | 'inbound_unprovable' | 'async_plan_required' | null
  previewIdentity: string | null
  summary: {
    reverts: Array<{ recordId: string; fieldIds: string[] }>
    resurrectIds: string[]
    deleteIds: string[]
    effectiveWriteCount: number
    keptCreatedAfterAnchorCount: number
    driftCount: number
  }
}

export interface RecoveryArchiveExecuteResult {
  mode: 'revert' | 'reset'
  anchorSeq: string
  checkpointId: string
  revertedCount: number
  resurrectedCount: number
  deletedCount: number
  keptCreatedAfterAnchor: number
}

export type RecoveryArchiveJobState =
  | 'planned'
  | 'applying'
  | 'paused_retryable'
  | 'done'
  | 'abandoned_partial'
  | 'cancelled_zero_write'

export interface RecoveryArchiveJobSnapshot {
  jobId: string
  state: RecoveryArchiveJobState
  totalCount: string
  completedCount: string
  resumeDeadline: string
  terminalAt: string | null
  rowVersion: string
}

export interface RecoveryArchiveJobPage {
  entries: RecoveryArchiveJobSnapshot[]
  nextCursor: string | null
}

const RECOVERY_ARCHIVE_CATALOG_ENTRY_KEYS = [
  'anchorSeq',
  'archivedAt',
  'coverageRowCount',
  'expiresAt',
  'generationId',
  'recoveryPointAt',
  'superseded',
] as const

const RECOVERY_ARCHIVE_JOB_STATES: ReadonlySet<unknown> = new Set([
  'planned',
  'applying',
  'paused_retryable',
  'done',
  'abandoned_partial',
  'cancelled_zero_write',
])

const RECOVERY_ARCHIVE_JOB_SNAPSHOT_KEYS = [
  'completedCount',
  'jobId',
  'resumeDeadline',
  'rowVersion',
  'state',
  'terminalAt',
  'totalCount',
] as const

const RECOVERY_ARCHIVE_PREVIEW_KEYS = [
  'blockedReason',
  'executable',
  'executionKind',
  'generationId',
  'mode',
  'previewIdentity',
  'scopeKind',
  'summary',
] as const

const RECOVERY_ARCHIVE_PREVIEW_SUMMARY_KEYS = [
  'deleteIds',
  'driftCount',
  'effectiveWriteCount',
  'keptCreatedAfterAnchorCount',
  'resurrectIds',
  'reverts',
] as const

const RECOVERY_ARCHIVE_EXECUTE_RESULT_KEYS = [
  'anchorSeq',
  'checkpointId',
  'deletedCount',
  'keptCreatedAfterAnchor',
  'mode',
  'resurrectedCount',
  'revertedCount',
] as const

const RECOVERY_ARCHIVE_PREVIEW_BLOCKED_REASONS: ReadonlySet<unknown> = new Set([
  'no_changes',
  'unsupported_attachments',
  'schema_drift',
  'inbound_unprovable',
  'async_plan_required',
])

function isRecoveryArchiveUuid(value: unknown): value is string {
  return typeof value === 'string'
    && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value)
}

function isRecoveryArchiveDecimal(value: unknown): value is string {
  return typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value)
}

function isRecoveryArchiveJobPositiveDecimal(value: unknown): value is string {
  return isRecoveryArchiveDecimal(value) && value !== '0'
}

function isRecoveryArchiveTimestamp(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && !Number.isNaN(Date.parse(value))
}

function isRecoveryArchiveCatalogEntry(value: unknown): value is RecoveryArchiveCatalogEntry {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const keys = Object.keys(value).sort()
  if (
    keys.length !== RECOVERY_ARCHIVE_CATALOG_ENTRY_KEYS.length
    || keys.some((key, index) => key !== RECOVERY_ARCHIVE_CATALOG_ENTRY_KEYS[index])
  ) {
    return false
  }
  const entry = value as Record<string, unknown>
  return isRecoveryArchiveUuid(entry.generationId)
    && isRecoveryArchiveTimestamp(entry.recoveryPointAt)
    && isRecoveryArchiveTimestamp(entry.archivedAt)
    && isRecoveryArchiveTimestamp(entry.expiresAt)
    && isRecoveryArchiveDecimal(entry.anchorSeq)
    && isRecoveryArchiveDecimal(entry.coverageRowCount)
    && typeof entry.superseded === 'boolean'
}

function isRecoveryArchiveJobSnapshot(value: unknown): value is RecoveryArchiveJobSnapshot {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const keys = Object.keys(value).sort()
  if (
    keys.length !== RECOVERY_ARCHIVE_JOB_SNAPSHOT_KEYS.length
    || keys.some((key, index) => key !== RECOVERY_ARCHIVE_JOB_SNAPSHOT_KEYS[index])
  ) {
    return false
  }
  const snapshot = value as Record<string, unknown>
  if (
    !isRecoveryArchiveUuid(snapshot.jobId)
    || !RECOVERY_ARCHIVE_JOB_STATES.has(snapshot.state)
    || !isRecoveryArchiveJobPositiveDecimal(snapshot.totalCount)
    || !isRecoveryArchiveDecimal(snapshot.completedCount)
    || !isRecoveryArchiveTimestamp(snapshot.resumeDeadline)
    || (snapshot.terminalAt !== null && !isRecoveryArchiveTimestamp(snapshot.terminalAt))
    || !isRecoveryArchiveJobPositiveDecimal(snapshot.rowVersion)
  ) {
    return false
  }
  const state = snapshot.state as RecoveryArchiveJobState
  const isTerminal = state === 'done' || state === 'abandoned_partial' || state === 'cancelled_zero_write'
  return (isTerminal ? snapshot.terminalAt !== null : snapshot.terminalAt === null)
    && BigInt(snapshot.totalCount) > 5000n
    && BigInt(snapshot.completedCount) <= BigInt(snapshot.totalCount)
    && (state !== 'done' || snapshot.completedCount === snapshot.totalCount)
    && (state !== 'cancelled_zero_write' || snapshot.completedCount === '0')
}

function hasRecoveryArchiveExactKeys(
  value: unknown,
  expectedKeys: readonly string[],
): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const keys = Object.keys(value).sort()
  return keys.length === expectedKeys.length
    && keys.every((key, index) => key === expectedKeys[index])
}

function isRecoveryArchiveOpaque(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.trim() === value
}

function isRecoveryArchiveNonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && Number(value) >= 0
}

function isRecoveryArchiveStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(isRecoveryArchiveOpaque)
}

function isRecoveryArchivePreview(value: unknown): value is RecoveryArchivePreview {
  if (!hasRecoveryArchiveExactKeys(value, RECOVERY_ARCHIVE_PREVIEW_KEYS)) return false
  if (!hasRecoveryArchiveExactKeys(value.summary, RECOVERY_ARCHIVE_PREVIEW_SUMMARY_KEYS)) return false
  const summary = value.summary
  if (
    !Array.isArray(summary.reverts)
    || summary.reverts.some((revert) => (
      !hasRecoveryArchiveExactKeys(revert, ['fieldIds', 'recordId'])
      || !isRecoveryArchiveOpaque(revert.recordId)
      || !isRecoveryArchiveStringArray(revert.fieldIds)
    ))
    || !isRecoveryArchiveStringArray(summary.resurrectIds)
    || !isRecoveryArchiveStringArray(summary.deleteIds)
    || !isRecoveryArchiveNonNegativeInteger(summary.effectiveWriteCount)
    || !isRecoveryArchiveNonNegativeInteger(summary.keptCreatedAfterAnchorCount)
    || !isRecoveryArchiveNonNegativeInteger(summary.driftCount)
  ) {
    return false
  }
  const blockedReasonValid = value.blockedReason === null
    || RECOVERY_ARCHIVE_PREVIEW_BLOCKED_REASONS.has(value.blockedReason)
  const previewIdentityValid = value.previewIdentity === null
    || isRecoveryArchiveOpaque(value.previewIdentity)
  const executionStateValid = value.executable === true
    ? value.blockedReason === null && isRecoveryArchiveOpaque(value.previewIdentity)
    : value.executable === false
      && RECOVERY_ARCHIVE_PREVIEW_BLOCKED_REASONS.has(value.blockedReason)
      && value.previewIdentity === null
  return isRecoveryArchiveUuid(value.generationId)
    && (value.mode === 'revert' || value.mode === 'reset')
    && (value.scopeKind === 'whole_sheet' || value.scopeKind === 'selected_records' || value.scopeKind === 'selected_fields')
    && (value.executionKind === 'sync' || value.executionKind === 'async')
    && blockedReasonValid
    && previewIdentityValid
    && executionStateValid
}

function isRecoveryArchiveExecuteResult(value: unknown): value is RecoveryArchiveExecuteResult {
  if (!hasRecoveryArchiveExactKeys(value, RECOVERY_ARCHIVE_EXECUTE_RESULT_KEYS)) return false
  return (value.mode === 'revert' || value.mode === 'reset')
    && isRecoveryArchiveDecimal(value.anchorSeq)
    && isRecoveryArchiveOpaque(value.checkpointId)
    && isRecoveryArchiveNonNegativeInteger(value.revertedCount)
    && isRecoveryArchiveNonNegativeInteger(value.resurrectedCount)
    && isRecoveryArchiveNonNegativeInteger(value.deletedCount)
    && isRecoveryArchiveNonNegativeInteger(value.keptCreatedAfterAnchor)
}

function requireRecoveryArchivePreview(value: unknown): RecoveryArchivePreview {
  if (!isRecoveryArchivePreview(value)) {
    throw new Error('Invalid recovery archive preview response')
  }
  return value
}

function requireRecoveryArchiveExecuteResult(value: unknown): RecoveryArchiveExecuteResult {
  if (!isRecoveryArchiveExecuteResult(value)) {
    throw new Error('Invalid recovery archive execute response')
  }
  return value
}

function requireRecoveryArchiveJobSnapshot(value: unknown): RecoveryArchiveJobSnapshot {
  if (!isRecoveryArchiveJobSnapshot(value)) {
    throw new Error('Invalid recovery archive job response')
  }
  return value
}

// BS-4: scoped (multi-record) restore preview/execute results — a faithful client of the BS-2/BS-3 wire.
export interface RestoreBatchPreviewRecord {
  recordId: string
  status: 'restorable' | 'skipped'
  changes?: RestorePreviewChange[]
  affectedFieldCount?: number
  /** the record's preview-time version — submitted back verbatim as expectedVersions[recordId] (the version bind). */
  previewVersion?: number
  /** why a record is not restorable: unavailable | version_unavailable | unsupported | snapshot_unavailable | schema_drift | no_change */
  skipReason?: string
}
export interface RestoreBatchPreviewResult {
  records: RestoreBatchPreviewRecord[]
  /** the RESTORABLE record set the identity binds (sorted) — the FE executes exactly this set. */
  scope: string[]
  restorableCount: number
  skippedCount: number
  targetVersion: number
  previewIdentity: string | null
}
export interface RestoreBatchExecuteRecord {
  recordId: string
  status: 'restored' | 'skipped'
  newVersion?: number
  restoredFieldIds?: string[]
  /** write-level skip taxonomy (surfaced verbatim): denied | conflict | forbidden | error */
  skipReason?: 'denied' | 'conflict' | 'forbidden' | 'error'
}
export interface RestoreBatchExecuteResult {
  records: RestoreBatchExecuteRecord[]
  restoredCount: number
  skippedCount: number
  targetVersion: number
}

export interface DeletedSheet {
  id: string
  baseId: string
  name: string
  description: string | null
  deletedAt: string
}

export interface DeletedSheetPage {
  sheets: DeletedSheet[]
  nextCursor: string | null
}

// T9-R4: a config/schema-change history entry (server-gated per entity type; the FE renders it as-is).
export interface MetaConfigRevision {
  id: string
  entityType: 'field' | 'permission' | 'view' | 'sheet_config'
  entityId: string
  action: 'create' | 'update' | 'delete'
  before: Record<string, unknown> | null
  after: Record<string, unknown> | null
  changedKeys: string[]
  batchId: string | null
  actorId: string | null
  actorName?: string | null
  createdAt: string
}

// T9-W: the would-be revert of a recorded config change (server-computed; the FE renders it as-is).
export type ConfigRestoreExecuteConfirm = 'uncreate' | 'undelete' | 'revert-permission'

export interface ConfigRestoreUpdatePreview {
  revisionId: string
  entityType: string
  entityId: string
  changedKeys: string[]
  current: Record<string, unknown>
  target: Record<string, unknown>
  driftConflict: boolean
  opKind: 'safe' | 'gated'
  gatedReason?: string
  baselineHash: string
  /** the server-minted preview identity, REQUIRED by execute (preview-first; a client-computed hash is rejected). */
  previewToken: string
}

export interface ConfigRestoreUncreatePreview {
  revisionId: string
  previewToken: string
  uncreate: {
    entityType: string
    entityId: string
    entityName?: string
    note?: string
  }
}

export interface ConfigRestoreUndeletePreview {
  revisionId: string
  previewToken: string
  undelete: {
    entityType: string
    entityId: string
    entityName?: string
    note?: string
    idCollision?: boolean
  }
}

export interface ConfigRestorePermissionRevertPreview {
  revisionId: string
  previewToken: string
  permissionRevert: {
    scope: string
    direction: 'de-escalation' | 'escalation' | 'noop' | string
    supported?: boolean
    note?: string
  }
}

export type ConfigRestorePreview =
  | ConfigRestoreUpdatePreview
  | ConfigRestoreUncreatePreview
  | ConfigRestoreUndeletePreview
  | ConfigRestorePermissionRevertPreview

export interface AiShortcutPreviewData {
  status: 'succeeded'
  action: 'preview'
  output: string
  usage: AiShortcutUsage | null
  estimatedCostUsd: number
  provider: string | null
  model: string | null
}

export interface AiShortcutRunData {
  status: 'succeeded'
  action: 'run'
  recordId: string
  fieldId: string
  /** null when the write landed without a reported version — the adapter must skip the version merge. */
  version: number | null
  output: string
  usage: AiShortcutUsage | null
  estimatedCostUsd: number
  provider: string | null
  model: string | null
}

/** B1-b button run result. `failed` arrives at HTTP 200 (resolves, not throws). */
export interface ButtonRunData {
  status: 'succeeded' | 'failed'
  executionId: string
  message?: string
}

export interface AiSuggestFormulaData {
  status: 'succeeded'
  action: 'suggest'
  /** The proposed formula expression — the client runs it through the existing dry-run + Test flow. */
  candidate: string
  usage: AiShortcutUsage | null
  estimatedCostUsd: number
  provider: string | null
  model: string | null
}

// AI BULK fill — review-before-write (B-1/B-2 backend, B-3 frontend). These
// mirror the EXACT bulk-preview / bulk-commit wire 1:1
// (packages/core-backend/src/routes/multitable-ai.ts bulk-preview return ~1084
// + bulk-commit return ~1307). Do NOT reshape: the truthful-status UI depends
// on every distinct state surviving the wire (fixture-drift rule).
export interface AiBulkPreviewInput {
  fieldId: string
  scope: 'view' | 'sheet'
  viewId?: string
  recordIds?: string[]
}

/**
 * A CONFIRMABLE preview row (it has a real cached `proposed` value to write).
 * `masked: true` flags that the proposal was generated from a REDUCED context
 * (a source field the viewer cannot read was dropped) — still confirmable, just
 * "may be incomplete". `version` rides into commit as the anti-TOCTOU expected
 * version. `writable` is always true for a row that reaches `rows[]`.
 */
export interface AiBulkPreviewRow {
  recordId: string
  version: number
  /** The target field's CURRENT value (server-read from the record, never grid-page
   *  dependent) — the value this preview would overwrite. `null` = genuinely empty.
   *  Render `null`/'' distinctly; it is the truthful left side of the review diff. */
  currentValue: string | null
  proposed: string
  masked: boolean
  writable: boolean
}

/**
 * A row the provider was NEVER called for → UNCHARGED, NOT confirmable. `reason`
 * is heterogeneous: `skipped_no_perm` (not writable — needs a perm change),
 * `rate_limited_before_call` / `blocked_before_call` (transient — a re-run may
 * reach it), `generation_failed_before_usage` (provider failed, no usage),
 * `unsafe_input` (secret-shaped content, not sent), `sheet_not_live` (#5838: the
 * table could not be confirmed available WHILE the batch ran — deleted, its row
 * gone, or the liveness lookup itself failed; the server fails closed on all
 * three and does not distinguish them here, so copy for this reason must not
 * ASSERT a deletion).
 */
export interface AiBulkPreviewSkipped {
  recordId: string
  reason: string
}

/**
 * A row the provider WAS called for but which produced no committable output →
 * CHARGED (consumed quota) yet NOT confirmable. `reason`: `provider_error_charged`
 * (billed but errored) / `cache_failed_after_generation` (output lost before
 * cache). Must NEVER be selectable for commit (no value to write).
 */
export interface AiBulkPreviewFailure {
  recordId: string
  reason: string
}

export interface AiBulkPreviewData {
  runId: string
  rows: AiBulkPreviewRow[]
  skipped: AiBulkPreviewSkipped[]
  failures: AiBulkPreviewFailure[]
  /** Total settled provider cost (USD) for THIS preview — already charged; shown for cost honesty. */
  settledCost: number
  /**
   * true → the batch BROKE EARLY: a provider/cache error, a quota/blocked/
   * rate-limit hit mid-loop, or (#5838) the TABLE stopping being confirmable
   * mid-loop. The preview is PARTIAL, remaining in-scope rows were not reached.
   * NOT the over-cap path (that is a 400 BULK_SCOPE_TOO_LARGE which never
   * returns rows). The backend deliberately returns NO total, so the UI signals
   * incompleteness without a count (hidden-row oracle guard).
   *
   * `capped` alone does NOT say WHICH cause: the causes differ in what the user
   * should do next, and only the sheet-liveness one makes "write these, then
   * re-run" wrong (both refuse on a table that is gone). Read `skipped[].reason`
   * for `sheet_not_live` before rendering re-run advice. A sheet-liveness stop on
   * the FIRST row usually does not reach here at all: with nothing generated and
   * nothing charged the server re-reads the verdict and refuses 404 instead. It
   * DOES reach here when that re-read comes back live (a transient lookup failure
   * stopped the batch) — an empty, uncharged partial on a live table, which the
   * re-run advice does fit.
   */
  capped: boolean
}

export type AiBulkCommitOutcome =
  | 'written'
  | 'stale_reprev'
  | 'write_conflict'
  | 'not_in_cache'
  | 'skipped_no_perm'

export interface AiBulkCommitRowOutcome {
  recordId: string
  outcome: AiBulkCommitOutcome
}

export interface AiBulkCommitData {
  outcomes: AiBulkCommitRowOutcome[]
  counts: Record<AiBulkCommitOutcome, number>
  /** S1 LOCK-B6: server-minted history batch id for this commit action; null when nothing was written. */
  batchId: string | null
}

// AI BULK fill — ASYNC JOB (B-4). When a bulk-preview request exceeds the inline
// cap the backend creates a job instead of generating inline and returns
// `{ jobId }` (bare body — no `{ ok, data }` envelope: parseJson passes it through
// as-is). These mirror the EXACT job-route wire 1:1 (multitable-ai.ts: poll
// `bulk-job/:jobId` ~1238, paginated `bulk-job/:jobId/rows` ~1280, commit
// `bulk-job/:jobId/commit` ~1431, cancel `bulk-job/:jobId/cancel` ~1316). Do NOT
// reshape — the truthful-status UI depends on every distinct state surviving the
// wire (the same fixture-drift rule as B-3).

/**
 * Job lifecycle status (the poll route's `state`). Job mode
 * cares about: `queued`/`running` (the worker is still generating — keep polling)
 * → `suspended` (generation done, AWAITING review — the diff is ready) /
 * `resolved` (already committed — terminal success) / `rejected` (cancelled —
 * already-generated rows stay committable) / `errored` (crashed mid-generate —
 * the persisted partial is still committable).
 *
 * `committing` (#5842) is the COMMIT phase, NOT a generating one: a commit request holds the
 * job's claim and is writing records. The server returns it on the poll header, on a cancel it
 * refused, and on a commit whose claim was lost — so the union must carry it or this contract
 * lies about a value the API really sends. It is neither committable (a commit is already in
 * flight → 409) nor terminal (keep polling for the outcome); see the exhaustive policy table in
 * composables/useAiBulkFill.ts, which is keyed on THIS union so a new status cannot be added
 * without deciding both questions.
 */
export type AiBulkJobStatus =
  | 'queued'
  | 'running'
  | 'suspended'
  | 'committing'
  | 'resolved'
  | 'rejected'
  | 'errored'

/** A bulk-fill start either generated inline (≤ cap, B-3 path) or created a job (over cap). */
export type AiBulkPreviewStart = AiBulkPreviewData | AiBulkJobStart

export interface AiBulkJobStart {
  jobId: string
}

/** True when the over-cap start created an async job (vs. the inline B-3 preview). */
export function isAiBulkJobStart(start: AiBulkPreviewStart): start is AiBulkJobStart {
  return 'jobId' in start
}

/**
 * Poll header (multitable-ai.ts BJ-3 ~1238). The durable progress counters +
 * per-state row counts + the commit aggregate. `state` drives the poll loop;
 * `generated`/`total` the progress bar; `quotaPaused` the banner; `settledCost`
 * the already-charged spend. Counts are the truthful per-bucket tallies.
 */
export interface AiBulkJobPoll {
  jobId: string
  state: AiBulkJobStatus
  /** Why the job suspended (BJ-3) — e.g. `manual_task` (awaiting review). Display copy is by state, not this. */
  suspendReason: string | null
  /** Provider-bound denominator (NOT including skipped_no_perm rows). */
  total: number
  generated: number
  skippedCount: number
  failuresCount: number
  committedCount: number
  pendingNotGeneratedCount: number
  /** Already-charged provider spend (USD) for this job so far. */
  settledCost: number
  /** true → generation paused on the per-tenant quota (BJ — partial; re-run to continue). */
  quotaPaused: boolean
  /** Durable commit aggregate ({ confirmed, attempted, counts }) once committed; null before. */
  aggregate: unknown
}

/** Row review state (multitable-ai.ts BJ-9). ONLY `generated` is confirmable. */
export type AiBulkJobRowState =
  | 'pending'
  | 'generated'
  | 'skipped'
  | 'failure'
  | 'committed'
  | 'pending_not_generated'

/**
 * One review row (multitable-ai.ts BJ-9 ~1280). `proposed` is the cached output
 * (null until generated). `currentValue` is the server-read target value the
 * write would overwrite (null = genuinely empty). `masked` flags a reduced
 * context. `reason` carries the skipped/failure/pending_not_generated detail.
 */
export interface AiBulkJobRow {
  recordId: string
  ordinal: number
  state: AiBulkJobRowState
  currentValue: string | null
  proposed: string | null
  masked: boolean
  reason: string | null
}

/** A paginated review page (multitable-ai.ts BJ-9). Follow `nextCursor` until null. */
export interface AiBulkJobRowsPage {
  rows: AiBulkJobRow[]
  nextCursor: number | null
}

/** Job-commit per-row outcome — DIVERGES from B-2: `committed` (not `written`), no `not_in_cache`. */
export type AiBulkJobCommitOutcome =
  | 'committed'
  | 'stale_reprev'
  | 'write_conflict'
  | 'skipped_no_perm'

/** Commit response (multitable-ai.ts BJ-10 ~1431). The job resolves; counts is the truthful tally. */
export interface AiBulkJobCommitData {
  jobId: string
  state: AiBulkJobStatus
  counts: Record<AiBulkJobCommitOutcome, number>
  attempted: number
  /** S1 LOCK-B6: server-minted history batch id for this commit request; null when nothing committed. */
  batchId: string | null
}

/** Cancel response (multitable-ai.ts BJ-4 ~1316). `state` is `rejected` on success. */
export interface AiBulkJobCancelData {
  jobId: string
  cancelled: boolean
  state: AiBulkJobStatus
}

/** A11: GET /api/multitable/ai/availability — one bit, nothing else. */
export interface BusinessAssistantCapabilities {
  enabled: boolean
  canManage: boolean
  mode: 'inherit' | 'disabled'
  purchaseQuery?: boolean
}

export type AssistantPurchaseQuery = Omit<AssistantPurchaseFollowUpSource, 'intent'> & {
  intent: AssistantPurchaseFollowUpSource['intent'] | 'all_purchases'
  fieldId: string
  projectFieldId: string
  filters: { supplier?: string; replyDateFrom?: string; replyDateTo?: string; deliveryFrom?: string; deliveryTo?: string; sumCny?: true
    deliveryWindow?: 'thisWeek' | 'nextWeek' | 'throughMonthEnd' | 'monthEnd' | 'overdue'
    tier?: 'urgent' | 'attention' | 'routine'
    report?: 'risk' | 'suppliers' | 'daily'
    groupSupplier?: true
  }
}

export interface BusinessAssistantAiFieldsExplanation {
  fields: Array<{ id: string; name: string; task: 'summarize' | 'classify' | 'extract' | 'translate'; targetType: string; editable: boolean }>
  modelAvailable: boolean
}

export interface BusinessAssistantInterpretation {
  intent: 'view_count' | 'blank_table' | 'clarify'
  available: boolean
}

export interface AiAvailability {
  available: boolean
}

export interface AiUsageSummary {
  callerDayTokens: number
  callerWeekTokens: number
  instanceDayUsd: number
  caps: {
    tenantDailyTokenCap: number
    tenantWeeklyTokenCap: number
    accountDailyUsdCap: number
  }
}

function normalizeConfigRestorePreview(
  revisionId: string,
  data: {
    preview?: ConfigRestoreUpdatePreview
    uncreate?: ConfigRestoreUncreatePreview['uncreate']
    undelete?: ConfigRestoreUndeletePreview['undelete']
    permissionRevert?: ConfigRestorePermissionRevertPreview['permissionRevert']
    previewToken: string
  },
): ConfigRestorePreview {
  if (data.uncreate) return { revisionId, previewToken: data.previewToken, uncreate: data.uncreate }
  if (data.undelete) return { revisionId, previewToken: data.previewToken, undelete: data.undelete }
  if (data.permissionRevert) return { revisionId, previewToken: data.previewToken, permissionRevert: data.permissionRevert }
  if (data.preview) return { ...data.preview, revisionId: data.preview.revisionId ?? revisionId, previewToken: data.previewToken }
  throw new Error('Invalid config restore preview response')
}

function configRestoreConfirmForPreview(preview: ConfigRestorePreview): ConfigRestoreExecuteConfirm | undefined {
  if ('uncreate' in preview) return 'uncreate'
  if ('undelete' in preview) return 'undelete'
  if ('permissionRevert' in preview) return 'revert-permission'
  return undefined
}

// S3a: MultitableApiClient is the first implementation of the shared CommentsApiClient interface
// (listComments/createComment/resolveComment/updateComment/deleteComment/addReaction/
// removeReaction below already have this exact shape — `implements` only adds a compile-time
// check, no runtime change).
export class MultitableApiClient implements CommentsApiClient {
  /** Every request goes through here: it tells the before-send listeners (api/beforeSend.ts), then
   *  calls `rawFetch`. */
  private fetch: FetchFn
  /** The transport itself (`apiFetch`, or a test's stub). Called only by `fetch` and `fetchPublic`. */
  private readonly rawFetch: FetchFn
  private readonly isZhOption?: ApiErrorLocaleOption
  private readonly configRestoreConfirmByToken = new Map<string, ConfigRestoreExecuteConfirm>()
  // Catalog caches: the bases/templates lists are small and change rarely, but
  // were refetched by every mounting surface (workbench, home, field dialogs,
  // template views) — ≥5 identical GETs in a single sheet-open session. Cached
  // per client instance with in-flight dedup (same pattern as
  // usePlugins.fetchPlugins); mutations on this client invalidate, and callers
  // can pass { force: true } for an explicit refresh.
  // Generation counters make invalidation win races: an invalidate/force bumps
  // the generation, so a slower request started EARLIER that resolves LATER
  // can no longer write its stale payload back into the cache (Codex review).
  private basesCache: MetaBase[] | null = null
  private basesGeneration = 0
  private basesInflight: { promise: Promise<{ bases: MetaBase[] }>; generation: number } | null = null
  private templatesCache: MetaTemplate[] | null = null
  // 服务端说「自定义模板这一段读不出来」(未迁移 / 库没起来)时带回来的标志位。
  // 跟着缓存一起存:缓存命中的那次调用也必须把它一起还给调用方,否则提示条会闪一下就消失。
  private templatesCacheCustomUnavailable = false
  private templatesGeneration = 0
  private templatesInflight: { promise: Promise<ListTemplatesResult>; generation: number } | null = null
  // #5861:「使用模板」的在途合并表。key = (模板 id, baseName, workspaceId);
  // 只在请求在途期间有条目(settle 即删),所以它挡连点、不挡「稍后再装一次」。
  private readonly installTemplateInflight = new Map<string, Promise<InstallTemplateResult>>()

  constructor(opts?: { fetchFn?: FetchFn; isZh?: ApiErrorLocaleOption }) {
    this.rawFetch = opts?.fetchFn ?? defaultFetchFn()
    // Arguments are passed on exactly as given (a call with no init stays a call with no init).
    this.fetch = (...args: Parameters<FetchFn>) => {
      notifyMultitableBeforeSend()
      return this.rawFetch(...args)
    }
    this.isZhOption = opts?.isZh
  }

  /** The public-form path: `apiFetch` without the sign-in redirect, told to the listeners as well. */
  private fetchPublic(path: string, init: RequestInit = {}): Promise<Response> {
    notifyMultitableBeforeSend()
    return apiFetch(path, { ...init, suppressUnauthorizedRedirect: true })
  }

  private resolveIsZh(): boolean {
    if (typeof this.isZhOption === 'function') return this.isZhOption()
    if (typeof this.isZhOption === 'boolean') return this.isZhOption
    return resolveGlobalApiErrorIsZh()
  }

  private parseJson<T>(res: Response): Promise<T> {
    return parseJson<T>(res, this.resolveIsZh())
  }

  // --- Bases ---
  invalidateBasesCache(): void {
    this.basesCache = null
    // Bump the generation and drop the joinable in-flight handle: any request
    // already in flight is stale by definition and must neither populate the
    // cache on resolution nor be joined by later callers.
    this.basesGeneration++
    this.basesInflight = null
  }

  invalidateTemplatesCache(): void {
    this.templatesCache = null
    this.templatesCacheCustomUnavailable = false
    this.templatesGeneration++
    this.templatesInflight = null
  }

  async listBasesWithCounts(): Promise<{ bases: MetaBase[] }> {
    return this.parseJson(await this.fetch('/api/multitable/bases?includeRecordCounts=true'))
  }

  async listBases(opts?: { force?: boolean }): Promise<{ bases: MetaBase[] }> {
    if (opts?.force) {
      // Explicit refresh: supersede the cache AND any older in-flight fetch.
      this.invalidateBasesCache()
    } else {
      // Return copies so a caller sorting/mutating the array cannot pollute the cache.
      if (this.basesCache) return { bases: [...this.basesCache] }
      if (this.basesInflight) {
        return this.basesInflight.promise.then((data) => (Array.isArray(data?.bases) ? { bases: [...data.bases] } : data))
      }
    }
    const generation = this.basesGeneration
    const promise = (async () => {
      const res = await this.fetch('/api/multitable/bases')
      const data = await this.parseJson<{ bases?: MetaBase[] }>(res)
      // Cache only a well-formed payload. Malformed/probe bodies pass through
      // UNTOUCHED (and uncached): test routers and error shapes rely on the
      // raw passthrough contract (see mount-behind-flow.spec).
      if (Array.isArray(data?.bases)) {
        // Generation check: only a latest-generation fetch may populate the
        // cache — an invalidation while this request was in flight makes its
        // payload stale, though the awaiting caller still receives it.
        if (generation === this.basesGeneration) this.basesCache = data.bases
        return { bases: [...data.bases] }
      }
      return data as { bases: MetaBase[] }
    })()
    this.basesInflight = { promise, generation }
    try {
      return await promise
    } finally {
      if (this.basesInflight?.promise === promise) this.basesInflight = null
    }
  }

  async createBase(input: CreateBaseInput): Promise<{ base: MetaBase }> {
    const res = await this.fetch('/api/multitable/bases', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    const data = await this.parseJson<{ base: MetaBase }>(res)
    this.invalidateBasesCache()
    return data
  }

  // Rename gates server-side on canManageFields (admin role or multitable:manage-schema) — a 403
  // here is expected for a caller lacking schema authority; the client throws (MultitableApiError)
  // rather than swallowing it, so the caller can surface the server's message.
  async renameBase(baseId: string, name: string): Promise<{ base: MetaBase }> {
    const res = await this.fetch(`/api/multitable/bases/${encodeURIComponent(baseId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    const data = await this.parseJson<{ base: MetaBase }>(res)
    this.invalidateBasesCache()
    return data
  }

  /**
   * customTemplatesUnavailable:服务端在自定义模板那一段读失败时(表没迁移 / 库没起来)
   * 回退成「只有内置模板」并带上这个标志位。**必须原样透传** —— 丢掉它,未迁移环境看到的
   * 就是一个「只有 8 张内置模板」的正常页面,恰恰是「假装用户没建过模板」。
   */
  async listTemplates(opts?: { force?: boolean }): Promise<ListTemplatesResult> {
    if (opts?.force) {
      this.invalidateTemplatesCache()
    } else {
      if (this.templatesCache) {
        return {
          templates: [...this.templatesCache],
          ...(this.templatesCacheCustomUnavailable ? { customTemplatesUnavailable: true } : {}),
        }
      }
      if (this.templatesInflight) {
        return this.templatesInflight.promise.then((data) => (Array.isArray(data?.templates) ? { ...data, templates: [...data.templates] } : data))
      }
    }
    const generation = this.templatesGeneration
    const promise = (async () => {
      const res = await this.fetch('/api/multitable/templates')
      const data = await this.parseJson<{ templates?: MetaTemplate[]; customTemplatesUnavailable?: boolean }>(res)
      const customTemplatesUnavailable = data?.customTemplatesUnavailable === true
      // Same passthrough + generation contract as listBases.
      if (Array.isArray(data?.templates)) {
        if (generation === this.templatesGeneration) {
          this.templatesCache = data.templates
          this.templatesCacheCustomUnavailable = customTemplatesUnavailable
        }
        return {
          templates: [...data.templates],
          ...(customTemplatesUnavailable ? { customTemplatesUnavailable: true } : {}),
        }
      }
      return data as ListTemplatesResult
    })()
    this.templatesInflight = { promise, generation }
    try {
      return await promise
    } finally {
      if (this.templatesInflight?.promise === promise) this.templatesInflight = null
    }
  }

  /**
   * List APPROVAL templates (distinct from the multitable templates above) for the start_approval action's
   * template picker. Guarded server-side by `approvals:read` — an automation author lacking that permission
   * gets 401/403, which the editor degrades to a free-text template-id input (never a hard dependency).
   */
  async listApprovalTemplates(
    params?: { status?: 'published' | 'draft' | 'archived'; pageSize?: number },
  ): Promise<{ data: MetaApprovalTemplateSummary[]; total: number }> {
    // 记录级送审 (design 5.1): the record drawer needs PUBLISHED templates only — the route already
    // supports `?status=`, so the filter happens server-side. No argument = the pre-existing, unfiltered
    // call the automation editor has always made (byte-identical URL, `qs` drops an undefined value).
    // `pageSize` is likewise opt-in: only a caller that has a truncation story to tell (the submit
    // dialog) sends it, so the editor's URL stays byte-identical to what #5747 shipped.
    const res = await this.fetch(`/api/approval-templates${qs({ status: params?.status, pageSize: params?.pageSize })}`)
    // The route answers `{ data: [...], total }`; parseJson unwraps the `data` envelope, so the body
    // arrives here as the bare array. Re-wrap so callers get the documented `{ data, total }` shape
    // (before this the editor read `.data` off the array, always got `[]`, and silently fell back to
    // the free-text template-id input even when the roster loaded fine).
    const body = await this.parseJson<unknown>(res)
    const data = Array.isArray(body)
      ? body
      : isPlainObject(body) && Array.isArray(body.data)
        ? body.data
        : []
    const items = data
      .map((item) => normalizeApprovalTemplateSummary(item))
      .filter((item): item is MetaApprovalTemplateSummary => item !== null)
    return { data: items, total: items.length }
  }

  /**
   * 记录级送审 (design 5.2): ONE approval template plus the served (latest) version's form fields,
   * their 显示条件, and a values-free requester-choice flag, for the generic record-drawer submit form.
   * Same route the approval centre's own `getTemplate` uses (`approvals:read` guarded) — but normalized
   * HERE, values-free (the approval centre's DTO is not reused; the multitable surface must not depend
   * on its DTO churn).
   * A template with no readable form schema normalizes to an EMPTY field list (the dialog then has
   * nothing required to enforce and submits `{}`), never a throw.
   */
  async getApprovalTemplate(templateId: string): Promise<MetaApprovalTemplateDetail> {
    const res = await this.fetch(`/api/approval-templates/${encodeURIComponent(templateId)}`)
    const body = await this.parseJson<unknown>(res)
    return normalizeApprovalTemplateDetail(body, templateId)
  }

  /**
   * 记录级送审 (design 4.1): create an approval instance BOUND to this record. The server owns every
   * decision that matters (capability + `approvals:write`, template published + readable, the
   * in-flight partial unique index, the snapshot/version anchor) — this method only carries
   * `{ templateId, formData }` and normalizes the answer.
   *
   * 409 `RECORD_APPROVAL_IN_FLIGHT` is mapped to a TYPED error (see `isRecordApprovalInFlightError`)
   * carrying the in-flight `approvalInstanceId`/`requestNo` when the server sends them, because the
   * dialog's whole job in that case is to point at the existing instance. Every other non-2xx keeps
   * the shared MultitableApiError shape (`.status`/`.code`) parseJson throws.
   */
  async previewBatchPush(sheetId: string, body: { operationId: string; recordIds: string[]; groupFieldIds: string[] }): Promise<import('./batch-push').BatchPushPlan> {
    return this.parseJson(await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/batch-pushes/preview`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }))
  }

  async listBatchPushes(sheetId: string): Promise<import('./batch-push').BatchPushSummary[]> {
    return this.parseJson(await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/batch-pushes`))
  }

  async listBatchPushPage(sheetId: string, cursor?: string): Promise<import('./batch-push').BatchPushPage> {
    const params = new URLSearchParams({ limit: '20' })
    if (cursor) params.set('cursor', cursor)
    return this.parseJson(await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/batch-pushes?${params}`))
  }

  async getBatchPush(pushId: string): Promise<import('./batch-push').BatchPushPlan> {
    return this.parseJson(await this.fetch(`/api/multitable/batch-pushes/${encodeURIComponent(pushId)}`))
  }

  async sendBatchPushGroup(pushId: string, groupId: string, body?: import('./batch-push').BatchPushRequest, revision?: string): Promise<import('./batch-push').BatchPushPlan> {
    return this.parseJson(await this.fetch(`/api/multitable/batch-pushes/${encodeURIComponent(pushId)}/groups/${encodeURIComponent(groupId)}/send`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...body, revision }) }))
  }

  async refreshBatchPushGroup(pushId: string, groupId: string): Promise<import('./batch-push').BatchPushPlan> {
    return this.parseJson(await this.fetch(`/api/multitable/batch-pushes/${encodeURIComponent(pushId)}/groups/${encodeURIComponent(groupId)}/refresh`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }))
  }

  async getBatchPushContext(instanceId: string): Promise<import('./batch-push').BatchPushContext | null> {
    const context = await this.parseJson<import('./batch-push').BatchPushContext | null>(await this.fetch(`/api/multitable/batch-push-context/${encodeURIComponent(instanceId)}`))
    // An approval page never loads the table, so this is where it learns the business time zone.
    setBusinessTimezone(context?.businessTimezone)
    return context
  }

  async getBatchResultConfig(sheetId: string): Promise<import('./batch-push').BatchResultConfig> {
    return this.parseJson(await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/batch-result-config`))
  }

  async saveBatchResultConfig(sheetId: string, body: { version: number; fields: Array<{ id: string; required: boolean }>; workflow?: Pick<import('./batch-push').BatchWorkflowConfig, 'templateId' | 'groupFieldIds' | 'ownerFieldId'>; handlerResults?: { definitionId: string; byNode: Record<string, Array<{ id: string; required: boolean }>> } | null; definitionId?: string | null }): Promise<import('./batch-push').BatchResultConfig> {
    return this.parseJson(await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/batch-result-config`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }))
  }

  async getBatchWorkflowSettings(sheetId: string): Promise<import('./batch-push').BatchWorkflowConfig> {
    return this.parseJson(await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/batch-push-settings`))
  }

  async getBatchWorkflowTemplate(sheetId: string, templateId: string): Promise<{
    supportsOwners: boolean
    definitionId: string
    template: {
      name?: string
      formSchema?: import('../../types/approval').FormSchema
      approvalGraph: {
        nodes: Array<{ key: string; name: string; type: string; config?: import('../../types/approval').ApprovalNodeConfig }>
      }
    }
  }> {
    return this.parseJson(await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/batch-workflow-template/${encodeURIComponent(templateId)}`))
  }

  async previewBatchRoute(pushId: string, groupIds: string[], request: import('./batch-push').BatchPushRequest): Promise<import('./batch-push').BatchRoutePreviewGroup[]> {
    return this.parseJson(await this.fetch(`/api/multitable/batch-pushes/${encodeURIComponent(pushId)}/route-preview`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ...request, groupIds }) }))
  }

  async getBatchWorkflowForm(sheetId: string, templateId: string): Promise<{
    definitionId: string
    template: MetaApprovalTemplateDetail
    independentNodeKeys?: string[]
    requiresBatchInput?: true
  }> {
    const body = await this.getBatchWorkflowTemplate(sheetId, templateId)
    const nodes = body.template?.approvalGraph?.nodes
    const independentNodeKeys = Array.isArray(nodes) ? nodes
      .filter(({ type, config }) => type === 'handler' && config && 'handlerWorkMode' in config && config.handlerWorkMode === 'independent')
      .map(node => node.key) : []
    // Preserve only the extra empty-form checks lost in normalization. An amount
    // check always needs a total and detail rows, even if both fields are optional.
    const schema = body.template?.formSchema
    const requiresBatchInput = !Array.isArray(schema?.fields) || !!schema?.amountConsistencyCheck
      || nodes?.some(node => node.config?.assigneeSources?.some(source => source.kind === 'requester_choice'))
    return {
      definitionId: body.definitionId, template: normalizeApprovalTemplateDetail(body.template, templateId), independentNodeKeys,
      ...(requiresBatchInput ? { requiresBatchInput: true as const } : {}),
    }
  }

  async dryRunBatchWorkflow(sheetId: string, request: import('./batch-push').BatchWorkflowDryRunRequest): Promise<import('./batch-push').BatchWorkflowDryRun> {
    return this.parseJson(await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/batch-workflow-dry-run`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) }))
  }

  async saveBatchResults(instanceId: string, body: import('./batch-push').BatchResultSave): Promise<import('./batch-push').BatchResultOutcome> {
    return this.parseJson(await this.fetch(`/api/multitable/batch-push-context/${encodeURIComponent(instanceId)}/results`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }))
  }

  async submitRecordApproval(
    sheetId: string,
    recordId: string,
    body: { templateId: string; formData: Record<string, unknown> },
  ): Promise<MetaRecordApprovalSubmission> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/records/${encodeURIComponent(recordId)}/approvals`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ templateId: body.templateId, formData: body.formData }),
      },
    )
    if (res.status === 409) {
      const raw = await res.text()
      const parsed = raw ? safeParseJson(raw) : null
      const fields = recordApprovalConflictFields(parsed)
      const payload = normalizeApiErrorPayload(parsed, this.resolveIsZh())
      const error = new Error(
        payload.message ?? apiDefaultErrorMessage(payload.code, res.status, this.resolveIsZh()),
      ) as RecordApprovalInFlightError
      error.name = RECORD_APPROVAL_IN_FLIGHT_ERROR_NAME
      error.status = res.status
      error.code = payload.code ?? optionalStringValue(fields.code)
      const approvalInstanceId = optionalStringValue(fields.approvalInstanceId)
        ?? optionalStringValue(fields.approval_instance_id)
      const requestNo = optionalStringValue(fields.requestNo)
        ?? optionalStringValue(fields.approvalRequestNo)
        ?? optionalStringValue(fields.request_no)
      if (approvalInstanceId) error.approvalInstanceId = approvalInstanceId
      if (requestNo) error.requestNo = requestNo
      throw error
    }
    const parsedBody = await this.parseJson<unknown>(res)
    const envelope = isPlainObject(parsedBody) && isPlainObject(parsedBody.submission)
      ? parsedBody.submission
      : parsedBody
    const submission = normalizeRecordApprovalSubmission(envelope)
    if (!submission) {
      const error = new Error(apiDefaultErrorMessage(undefined, res.status, this.resolveIsZh())) as Error & { status?: number }
      error.name = 'MultitableApiError'
      error.status = res.status
      throw error
    }
    return submission
  }

  /**
   * 记录级送审 (design 4.1): ONE PAGE of this record's submissions, newest first, each with the
   * server-computed `drift` (changed flag + changed FIELD IDS, never values). Needs only `canRead`; an
   * unreadable or empty answer normalizes to `{ submissions: [], hasMore: false }` so the panel shows its
   * empty state instead of breaking.
   *
   * `limit` is forwarded as `?limit=` and is the CALLER's page size, not a promise: the route clamps it to
   * [1, 100] and falls back to its own default when it is absent, so an omitted/garbage value must NOT be
   * sent as `?limit=` at all (an empty `?limit=` is "said nothing" on the server and a 0 would be clamped
   * up to a one-row page). `hasMore` comes from the route's `limit + 1` probe and is FALSE when the field
   * is absent — an old server that does not send it must not make the UI claim a truncation it cannot
   * prove.
   */
  async listRecordApprovals(
    sheetId: string,
    recordId: string,
    options: { limit?: number } = {},
  ): Promise<MetaRecordApprovalListPage> {
    const limit = typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
      ? Math.trunc(options.limit)
      : undefined
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/records/${encodeURIComponent(recordId)}/approvals${qs({ limit })}`,
    )
    const body = await this.parseJson<unknown>(res)
    const rows = Array.isArray(body)
      ? body
      : isPlainObject(body) && Array.isArray(body.submissions)
        ? body.submissions
        : isPlainObject(body) && Array.isArray(body.items)
          ? body.items
          : isPlainObject(body) && Array.isArray(body.data)
            ? body.data
            : []
    const submissions = rows
      .map((row: unknown) => normalizeRecordApprovalSubmission(row))
      .filter((row): row is MetaRecordApprovalSubmission => row !== null)
    // Strictly boolean-true: a string 'false' / a count / a missing field all mean "do not claim more".
    const hasMore = isPlainObject(body) && (body.hasMore === true || body.has_more === true)
    return { submissions, hasMore }
  }

  /**
   * The tasks dispatched from this record that the viewer can open (package 2, the 关联任务 panel).
   * The server answers only those, and never a count of the others. `limit` is the page size the
   * panel asks for (the server clamps it to 1..100). With `dispatchKey` (the 派发任务 dialog resolving
   * an attempt that got no readable answer) the server answers only the caller's own live task made
   * from this record under that key: zero or one row. A 2xx whose body is not an object with an
   * `items` list (a proxy's page, say) throws, like a refusal: it says nothing about the record's tasks,
   * so it is not read as an empty list.
   */
  async listRecordTasks(
    sheetId: string,
    recordId: string,
    options: { limit?: number; dispatchKey?: string } = {},
  ): Promise<MetaRecordTaskListPage> {
    const limit = typeof options.limit === 'number' && Number.isFinite(options.limit) && options.limit > 0
      ? Math.trunc(options.limit)
      : undefined
    const dispatchKey = typeof options.dispatchKey === 'string' && options.dispatchKey !== '' ? options.dispatchKey : undefined
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/records/${encodeURIComponent(recordId)}/tasks${qs({ limit, dispatchKey })}`,
    )
    const raw = await this.parseJson<unknown>(res)
    const body = isPlainObject(raw) && Array.isArray(raw.items) ? raw : null
    if (body === null) {
      const error = new Error('The record\'s tasks could not be read.') as Error & { status?: number }
      error.name = 'MultitableApiError'
      error.status = res.status
      throw error
    }
    const items = (body.items as unknown[])
      .map((row: unknown) => normalizeRecordTaskItem(row))
      .filter((row): row is MetaRecordTaskItem => row !== null)
    return {
      items,
      // Strictly boolean-true, as for the approvals list: anything else claims no more rows.
      hasMore: body.hasMore === true,
      degraded: body.degraded === true,
    }
  }

  /**
   * FWB production authoring — server-owned confirmation hash (FWB0 §11 Q6 gate 3).
   * The client sends the validated mapping subject; the server derives confirmationHash over
   * {templateId, sourceTemplateVersionId, targetBaseId, targetSheetId, mappings, mode/link when
   * updating}. Create targets the path sheet; update targets the approval template's record-link
   * pin. Never invent a client-side hash or target identifiers.
   */
  async confirmFwbWriteback(
    sheetId: string,
    body: {
      templateId: string
      sourceTemplateVersionId: string
      mappings: Array<{
        formFieldId: string
        targetFieldId: string
        targetType: 'text' | 'number' | 'date' | 'select'
        selectOptions?: readonly string[]
      }>
      mode?: 'update'
      recordLinkFieldId?: string
    },
  ): Promise<{
    confirmationHash: string
    templateId: string
    sourceTemplateVersionId: string
    targetSheetId: string
    targetBaseId: string
  }> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations/fwb/confirm`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    )
    return this.parseJson(res)
  }

  /**
   * 把一个 Base 的**结构**存成模板(服务端只读 meta_sheets/meta_fields/meta_views,
   * 不碰任何记录)。成功后模板列表缓存必须作废,否则模板中心刷不出刚建的模板。
   */
  async createTemplateFromBase(input: CreateTemplateFromBaseInput): Promise<CreateTemplateFromBaseResult> {
    const res = await this.fetch('/api/multitable/templates', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    const data = await this.parseJson<CreateTemplateFromBaseResult>(res)
    this.invalidateTemplatesCache()
    return data
  }

  /** 删除自定义模板(软删)。内置模板服务端会 403 —— 前端也不给入口。 */
  async deleteTemplate(templateId: string): Promise<{ templateId: string }> {
    const res = await this.fetch(`/api/multitable/templates/${encodeURIComponent(templateId)}`, {
      method: 'DELETE',
    })
    const data = await this.parseJson<{ templateId: string }>(res)
    this.invalidateTemplatesCache()
    return data
  }

  /**
   * #5861 —— 在途合并(前端侧的第二道闸门)。
   *
   * 客户在「使用模板」看起来没反应时反复点,装出了 4 个同名 Base。权威的去重在服务端
   * (同一意图窗口内只落一个 Base);这里只负责让**同一个前端里**并发的重复调用共用一次
   * 请求:同 (模板, 落点参数) 的调用在前一次还没落地之前返回同一个 promise,请求只发一次。
   *
   * 边界:只合并**在途**的调用 —— 上一次 settle(成功或失败)之后 key 立刻从表里删掉,
   * 所以「装完之后真的想再装一次」不会被前端永久挡住(那由服务端的窗口决定)。
   * 不做任何重试:重复发送由去重账本负责变得安全,不是由这里制造。
   */
  async installTemplate(templateId: string, input: InstallTemplateInput = {}): Promise<InstallTemplateResult> {
    // JSON 数组做键:每段都带引号+转义,任何分隔符都无法被模板 id / Base 名伪造出来。
    const inflightKey = JSON.stringify([templateId, input.baseName ?? null, input.workspaceId ?? null])
    const pending = this.installTemplateInflight.get(inflightKey)
    if (pending) return pending

    const run = (async () => {
      const res = await this.fetch(`/api/multitable/templates/${encodeURIComponent(templateId)}/install`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      })
      const data = await this.parseJson<InstallTemplateResult>(res)
      // Installing a template creates a base — the cached bases list is stale.
      this.invalidateBasesCache()
      return data
    })()

    this.installTemplateInflight.set(inflightKey, run)
    try {
      return await run
    } finally {
      this.installTemplateInflight.delete(inflightKey)
    }
  }

  // S2 — zero-write install simulation (design 20260611 §2.1). Same body
  // shape as install; the server only runs SELECT occupancy probes.
  async dryRunTemplate(templateId: string, input: InstallTemplateInput = {}): Promise<TemplateDryRunResult> {
    const res = await this.fetch(`/api/multitable/templates/${encodeURIComponent(templateId)}/dry-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return this.parseJson(res)
  }

  // --- Context ---
  async loadContext(params: { baseId?: string; sheetId?: string; viewId?: string }): Promise<MetaContext> {
    const res = await this.fetch(`/api/multitable/context${qs(params)}`)
    const context = await this.parseJson<MetaContext>(res)
    // 客户反馈 2026-09-24 #4c: adopt the server's business timezone for every date-time display/editor.
    setBusinessTimezone(context?.businessTimezone)
    return context
  }

  // --- Sheets ---
  async listSheets(): Promise<{ sheets: MetaSheet[] }> {
    const res = await this.fetch('/api/multitable/sheets')
    return this.parseJson(res)
  }

  async createSheet(input: CreateSheetInput): Promise<{ sheet: MetaSheet & { seeded?: boolean } }> {
    const res = await this.fetch('/api/multitable/sheets', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return this.parseJson(res)
  }

  // Rename gates server-side on canManageFields (admin role or multitable:manage-schema) — a 403
  // here is expected for a caller lacking schema authority; the client throws (MultitableApiError)
  // rather than swallowing it, so the caller can surface the server's message.
  async renameSheet(sheetId: string, name: string): Promise<{ sheet: MetaSheet }> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    })
    return this.parseJson(res)
  }

  // Soft-delete a whole sheet (DELETE /api/multitable/sheets/:id → `deleted_at = now()`; records and
  // links are untouched and the sheet is restorable via restoreSheet). Server gate is
  // hasSheetLifecycleAuthority; a 403 / 409 SHEET_PLUGIN_MANAGED / 409 SHEET_SYSTEM_MANAGED /
  // 404 SHEET_DELETED all throw a MultitableApiError carrying `code`, so the caller can pick copy by code.
  async deleteSheet(sheetId: string): Promise<{ deleted: string }> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}`, { method: 'DELETE' })
    return this.parseJson(res)
  }

  async listDeletedSheets(baseId: string, params?: { cursor?: string; limit?: number }): Promise<DeletedSheetPage> {
    const res = await this.fetch(`/api/multitable/bases/${encodeURIComponent(baseId)}/trash${qs(params ?? {})}`)
    const data = await this.parseJson<DeletedSheetPage>(res)
    if (!data || !Array.isArray(data.sheets)
      || !(data.nextCursor === null || (typeof data.nextCursor === 'string' && data.nextCursor.length > 0))
      || !data.sheets.every((sheet) => sheet && typeof sheet.id === 'string' && sheet.id.length > 0
        && sheet.baseId === baseId && typeof sheet.name === 'string'
        && (sheet.description === null || typeof sheet.description === 'string')
        && typeof sheet.deletedAt === 'string' && Number.isFinite(new Date(sheet.deletedAt).getTime()))) {
      throw new Error('Invalid deleted sheets response')
    }
    return data
  }

  // Undo a soft delete through the same lifecycle-authority gate as deletion.
  async restoreSheet(sheetId: string): Promise<{ restored: string; sheet: MetaSheet }> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/restore`, { method: 'POST' })
    return this.parseJson(res)
  }

  // 复制数据表（含数据）S1 (ADR multitable-copy-sheet-with-data-adr-20260926.md §3/§7.1). Session-only
  // routes; the server runs the full-table-read gate on the source and the Base-writable gate on the
  // target BEFORE counting anything, so a refusal (403 COPY_SOURCE_NOT_FULLY_READABLE) never carries a
  // count. Both methods throw CopySheetError (never the server's message) on any non-2xx.
  async dryRunCopySheet(sheetId: string, input: CopySheetInput): Promise<CopySheetDryRunResult> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/copy/dry-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildCopySheetRequestBody(input)),
    })
    return normalizeCopySheetDryRun(await this.readCopySheetBody(res))
  }

  // 201 (or a 201 replay with `Idempotent-Replayed: true` inside the server's dedupe window) returns the
  // new sheet. The caller refreshes the sheet list and selects it; this client caches no sheet list.
  async copySheet(sheetId: string, input: CopySheetInput): Promise<CopySheetResult> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/copy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(buildCopySheetRequestBody(input)),
    })
    const body = await this.readCopySheetBody(res)
    return normalizeCopySheetResult(body, res.headers.get('Idempotent-Replayed'))
  }

  private async readCopySheetBody(res: Response): Promise<unknown> {
    const raw = await res.text()
    const body = raw ? safeParseJson(raw) : null
    if (!res.ok) throw buildCopySheetError(res.status, body, this.resolveIsZh())
    return unwrapDataBody(body) ?? body
  }

  async listSheetPermissions(sheetId: string): Promise<{ items: MetaSheetPermissionEntry[] }> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/permissions`)
    const data = await this.parseJson<{ items?: Array<Partial<MetaSheetPermissionEntry>> }>(res)
    return normalizeSheetPermissionEntries(data)
  }

  // #15 recycle bin — list a sheet's deleted records (newest first) and restore one.
  async listDeletedRecords(sheetId: string, params?: { limit?: number; offset?: number }): Promise<{ records: MetaDeletedRecord[]; total: number }> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/trash${qs(params ?? {})}`)
    const data = await this.parseJson<{ records?: MetaDeletedRecord[]; total?: number }>(res)
    return {
      records: Array.isArray(data?.records) ? data.records : [],
      total: typeof data?.total === 'number' ? data.total : 0,
    }
  }

  async restoreDeletedRecord(recordId: string): Promise<{ restored: string; sheetId: string }> {
    const res = await this.fetch(`/api/multitable/records/${encodeURIComponent(recordId)}/restore`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    })
    const data = await this.parseJson<{ restored?: string; sheetId?: string }>(res)
    if (data?.restored !== recordId || typeof data.sheetId !== 'string' || !data.sheetId) {
      throw new Error('Invalid record restore response')
    }
    return {
      restored: data.restored,
      sheetId: data.sheetId,
    }
  }

  async listSheetPermissionCandidates(
    sheetId: string,
    params?: { q?: string; limit?: number },
  ): Promise<{ items: MetaSheetPermissionCandidate[]; total: number; limit: number; query: string }> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/permission-candidates${qs(params ?? {})}`)
    const data = await this.parseJson<{ items?: Array<Partial<MetaSheetPermissionCandidate>>; total?: number; limit?: number; query?: string }>(res)
    return normalizeSheetPermissionCandidates(data)
  }

  /**
   * 2c-S3 — the assignable directory for ONE person field (source = B member-group directory).
   * Returns the same allowed set the write validator accepts (active-only, member-group-scoped),
   * so the picker offers exactly what a save will accept. Gated server-side on canEditRecord.
   *
   * #5781: the endpoint is now SEARCH-REQUIRED and capped. A call with no `q` answers 200 with an
   * empty list and `requiresQuery: true` (not an error) — render "type to search", not "no members".
   * `hasMore` is set when the answer was clamped to the server ceiling.
   *
   * #5809: `match: 'exact'` asks for an EXACT lookup (id / name / email equal to `q`, case-insensitive)
   * instead of the substring search — used by the import resolver. Same gate, set and ceiling. A server
   * that predates the mode ignores the parameter and answers the substring search, so callers must still
   * filter for exact matches themselves.
   */
  async listPersonFieldDirectory(
    sheetId: string,
    fieldId: string,
    params?: { q?: string; match?: 'exact' },
  ): Promise<{
    items: Array<{ userId: string; name: string | null; email: string | null }>
    total: number
    query: string
    hasMore: boolean
    requiresQuery: boolean
    minQueryLength: number
  }> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/person-fields/${encodeURIComponent(fieldId)}/directory${qs(params ?? {})}`)
    const data = await this.parseJson<{
      items?: Array<{ userId?: unknown; name?: unknown; email?: unknown }>
      total?: number
      query?: string
      hasMore?: unknown
      requiresQuery?: unknown
      minQueryLength?: unknown
    }>(res)
    const items = (data.items ?? [])
      .map((it) => ({
        userId: String(it.userId ?? ''),
        name: typeof it.name === 'string' ? it.name : null,
        email: typeof it.email === 'string' ? it.email : null,
      }))
      .filter((it) => it.userId.length > 0)
    return {
      items,
      total: typeof data.total === 'number' ? data.total : items.length,
      query: typeof data.query === 'string' ? data.query : '',
      hasMore: data.hasMore === true,
      requiresQuery: data.requiresQuery === true,
      minQueryLength: typeof data.minQueryLength === 'number' ? data.minQueryLength : 1,
    }
  }

  async updateSheetPermission(
    sheetId: string,
    subjectType: 'user' | 'role' | 'member-group',
    subjectId: string,
    accessLevel: MetaSheetPermissionAccessLevel | 'none',
  ): Promise<{ subjectType: 'user' | 'role' | 'member-group'; subjectId: string; accessLevel: MetaSheetPermissionAccessLevel | 'none'; entry: MetaSheetPermissionEntry | null }> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/permissions/${encodeURIComponent(subjectType)}/${encodeURIComponent(subjectId)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ accessLevel }),
    })
    const data = await this.parseJson<{
      subjectType?: 'user' | 'role' | 'member-group'
      subjectId?: string
      accessLevel?: MetaSheetPermissionAccessLevel | 'none'
      entry?: Partial<MetaSheetPermissionEntry> | null
    }>(res)
    return {
      subjectType:
        data?.subjectType === 'user' || data?.subjectType === 'role' || data?.subjectType === 'member-group'
          ? data.subjectType
          : subjectType,
      subjectId: typeof data?.subjectId === 'string' ? data.subjectId : subjectId,
      accessLevel: data?.accessLevel === 'read' || data?.accessLevel === 'write' || data?.accessLevel === 'write-own' || data?.accessLevel === 'admin' || data?.accessLevel === 'none'
        ? data.accessLevel
        : accessLevel,
      entry: normalizeSheetPermissionEntry(data?.entry ?? null),
    }
  }

  // --- Field permissions ---
  async listFieldPermissions(sheetId: string): Promise<{ items: MetaFieldPermissionEntry[] }> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/field-permissions`)
    const data = await this.parseJson<{ items?: Array<Partial<MetaFieldPermissionEntry>> }>(res)
    return {
      items: Array.isArray(data?.items)
        ? data.items
          .filter((item): item is MetaFieldPermissionEntry =>
            typeof item?.fieldId === 'string' &&
            (item?.subjectType === 'user' || item?.subjectType === 'role' || item?.subjectType === 'member-group') &&
            typeof item?.subjectId === 'string')
          .map((item) => ({
            fieldId: item.fieldId,
            subjectType: item.subjectType,
            subjectId: item.subjectId,
            subjectLabel: typeof item.subjectLabel === 'string' ? item.subjectLabel : undefined,
            subjectSubtitle: typeof item.subjectSubtitle === 'string' || item.subjectSubtitle === null ? item.subjectSubtitle ?? null : null,
            isActive: item.isActive !== false,
            visible: item.visible !== false,
            readOnly: item.readOnly === true,
          }))
        : [],
    }
  }

  async updateFieldPermission(
    sheetId: string,
    fieldId: string,
    subjectType: 'user' | 'role' | 'member-group',
    subjectId: string,
    perm: { visible?: boolean; readOnly?: boolean; remove?: boolean },
  ): Promise<{ fieldId: string; subjectType: string; subjectId: string; visible: boolean; readOnly: boolean }> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/field-permissions/${encodeURIComponent(fieldId)}/${encodeURIComponent(subjectType)}/${encodeURIComponent(subjectId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(perm),
      },
    )
    return this.parseJson(res)
  }

  // --- View permissions ---
  async listViewPermissions(viewId: string): Promise<{ items: MetaViewPermissionEntry[] }> {
    const res = await this.fetch(`/api/multitable/views/${encodeURIComponent(viewId)}/permissions`)
    const data = await this.parseJson<{ items?: Array<Partial<MetaViewPermissionEntry>> }>(res)
    return {
      items: Array.isArray(data?.items)
        ? data.items
          .filter((item): item is MetaViewPermissionEntry =>
            typeof item?.viewId === 'string' &&
            (item?.subjectType === 'user' || item?.subjectType === 'role' || item?.subjectType === 'member-group') &&
            typeof item?.subjectId === 'string' &&
            typeof item?.permission === 'string')
          .map((item) => ({
            viewId: item.viewId,
            subjectType: item.subjectType,
            subjectId: item.subjectId,
            subjectLabel: typeof item.subjectLabel === 'string' ? item.subjectLabel : undefined,
            subjectSubtitle: typeof item.subjectSubtitle === 'string' || item.subjectSubtitle === null ? item.subjectSubtitle ?? null : null,
            isActive: item.isActive !== false,
            permission: item.permission,
          }))
        : [],
    }
  }

  async updateViewPermission(
    viewId: string,
    subjectType: 'user' | 'role' | 'member-group',
    subjectId: string,
    permission: string,
  ): Promise<{ viewId: string; subjectType: string; subjectId: string; permission: string }> {
    const res = await this.fetch(
      `/api/multitable/views/${encodeURIComponent(viewId)}/permissions/${encodeURIComponent(subjectType)}/${encodeURIComponent(subjectId)}`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ permission }),
      },
    )
    return this.parseJson(res)
  }

  // --- Fields ---
  async listFields(sheetId: string): Promise<{ fields: MetaField[] }> {
    const res = await this.fetch(`/api/multitable/fields${qs({ sheetId })}`)
    return this.parseJson(res)
  }

  async createField(input: CreateFieldInput): Promise<{ field: MetaField }> {
    const res = await this.fetch('/api/multitable/fields', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return this.parseJson(res)
  }

  async preparePersonField(sheetId: string): Promise<MetaPreparedPersonField> {
    const res = await this.fetch('/api/multitable/person-fields/prepare', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sheetId }),
    })
    return this.parseJson(res)
  }

  async updateField(fieldId: string, input: UpdateFieldInput): Promise<{ field: MetaField }> {
    const res = await this.fetch(`/api/multitable/fields/${fieldId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return this.parseJson(res)
  }

  async deleteField(fieldId: string): Promise<{ deleted: string }> {
    const res = await this.fetch(`/api/multitable/fields/${fieldId}`, { method: 'DELETE' })
    return this.parseJson(res)
  }

  // --- Views ---
  async listViews(sheetId: string): Promise<{ views: MetaView[] }> {
    const res = await this.fetch(`/api/multitable/views${qs({ sheetId })}`)
    return this.parseJson(res)
  }

  async createView(input: CreateViewInput): Promise<{ view: MetaView }> {
    const res = await this.fetch('/api/multitable/views', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return this.parseJson(res)
  }

  async updateView(viewId: string, input: UpdateViewInput): Promise<{ view: MetaView }> {
    const res = await this.fetch(`/api/multitable/views/${viewId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return this.parseJson(res)
  }

  async deleteView(viewId: string): Promise<{ deleted: string }> {
    const res = await this.fetch(`/api/multitable/views/${viewId}`, { method: 'DELETE' })
    return this.parseJson(res)
  }

  // --- Personal (per-user) view config — Slice 3 ---
  // LOAD-BEARING (design-lock multitable-personal-views-slice3-fe-toggle-design-lock-20260706.md §1-A /
  // G-FE-1): these three methods carry NO user-identity field, query param, or header — the same `this.fetch`
  // path as updateView/deleteView above, which itself adds only Authorization + x-tenant-id (apps/web/src/
  // utils/api.ts authHeaders()). The server resolves the target user from the JWT actor alone. Do NOT add a
  // userId/user_id body field or an x-user-id-style header to any of these — that would be a lock violation.
  async getPersonalViewConfig(viewId: string): Promise<PersonalViewConfigResponse> {
    const res = await this.fetch(`/api/multitable/views/${encodeURIComponent(viewId)}/personal-config`)
    return this.parseJson(res)
  }

  async putPersonalViewConfig(viewId: string, overlay: PersonalViewConfigOverlay): Promise<PersonalViewConfigResponse> {
    const res = await this.fetch(`/api/multitable/views/${encodeURIComponent(viewId)}/personal-config`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: overlay }),
    })
    return this.parseJson(res)
  }

  async deletePersonalViewConfig(viewId: string): Promise<DeletePersonalViewConfigResponse> {
    const res = await this.fetch(`/api/multitable/views/${encodeURIComponent(viewId)}/personal-config`, { method: 'DELETE' })
    return this.parseJson(res)
  }

  // --- View data (grid) ---
  async loadView(params: {
    sheetId?: string
    viewId?: string
    seed?: boolean
    limit?: number
    offset?: number
    includeLinkSummaries?: boolean
    search?: string
    /** 备料 「查看子件」 / 「查看所有使用位置」: the grid's transient viewer filter (JSON), ANDed server-side for this read only. */
    viewerFilter?: string
    manualRowsOnly?: true
    /** Only the records of this pushed batch (approval instance id), for this read only. */
    batchRows?: string
  }): Promise<MetaViewData> {
    const res = await this.fetch(`/api/multitable/view${qs(params as Record<string, string | number | boolean | undefined>)}`)
    return this.parseJson(res)
  }

  private async fetchAssistant(path: string, init: RequestInit = {}): Promise<Response> {
    const session = readAuthSessionSignature()
    const assertSession = () => {
      if (session === 'invalid' || readAuthSessionSignature() !== session) throw new Error('Assistant session changed')
    }
    const options: ApiFetchOptions = { ...init, cache: 'no-store', suppressUnauthorizedRedirect: true, assertSession }
    const response = await this.fetch(path, options)
    assertSession()
    return response
  }

  async readBomOccurrence(reviewKey: string): Promise<{ projectNo: string; sheetId: string; viewId: string; recordId: string; code: string }> {
    const response = await this.fetchAssistant('/api/multitable/view' + qs({ assistant: 'true', assistantDetail: 'bomOccurrence', reviewKey }))
    return this.parseJson(response)
  }

  async loadAssistantView(params: {
    assistantDetail?: 'bomReviewFields' | 'bomReviewRows'
    sheetId: string
    viewId: string
    search?: string
    viewerFilter?: string
    limit?: number
    offset?: number
  }): Promise<MetaViewData> {
    const res = await this.fetchAssistant(`/api/multitable/view${qs({ ...params, assistant: 'true' })}`)
    return this.parseJson(res)
  }

  async queryAssistantPurchases(request: AssistantPurchaseQuery): Promise<unknown> {
    const res = await this.fetchAssistant('/api/multitable/business-assistant/purchase-query', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request),
    })
    return this.parseJson(res)
  }

  async analyzeAssistantPurchases(
    source: AssistantPurchaseQuery, mode: 'summary' | 'details', cloudModelId: string, signal: AbortSignal,
  ): Promise<{ available: boolean; answer: string }> {
    const res = await this.fetchAssistant('/api/multitable/business-assistant/purchase-analysis', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ source, mode, cloudConsent: true, cloudModelId }),
    })
    return this.parseJson(res)
  }

  async businessAssistantCapabilities(sheetId: string): Promise<BusinessAssistantCapabilities> {
    const res = await this.fetchAssistant(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/business-assistant`)
    return this.parseJson(res)
  }

  async setBusinessAssistantPolicy(sheetId: string, mode: BusinessAssistantCapabilities['mode']): Promise<BusinessAssistantCapabilities> {
    const res = await this.fetchAssistant(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/business-assistant`, {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ mode }),
    })
    return this.parseJson(res)
  }

  async countAssistantView(params: { sheetId: string; viewId: string; search?: string; viewerFilter?: string }): Promise<{ count: number }> {
    const res = await this.fetchAssistant(`/api/multitable/view${qs({ ...params, assistant: 'true', assistantDetail: 'count' })}`)
    return this.parseJson(res)
  }

  async explainAssistantAiFields(sheetId: string, viewId: string): Promise<BusinessAssistantAiFieldsExplanation> {
    const res = await this.fetchAssistant(`/api/multitable/view${qs({ sheetId, viewId, assistant: 'true', assistantDetail: 'aiFields' })}`)
    return this.parseJson(res)
  }

  async assistantSummarySources(sheetId: string, viewId: string): Promise<{ fields: Array<{ id: string; name: string }>; modelAvailable: boolean }> {
    const res = await this.fetchAssistant(`/api/multitable/view${qs({ sheetId, viewId, assistant: 'true', assistantDetail: 'summarySources' })}`)
    return this.parseJson(res)
  }

  async createAssistantSummaryField(input: { sheetId: string; viewId: string; name: string; sourceFieldIds: string[]; requestId: string }): Promise<{ fieldId: string; name: string }> {
    const { sheetId, name, ...assistantSummary } = input
    const res = await this.fetchAssistant('/api/multitable/fields', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ sheetId, name, assistantSummary }),
    })
    return this.parseJson(res)
  }

  async suggestAssistantTableStructure(sheetId: string, question: string): Promise<{
    structure: Pick<AssistantTableInput, 'name' | 'fields' | 'kanbanField'> | null
  }> {
    const res = await this.fetchAssistant(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/business-assistant/table-structure`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question }),
    })
    return this.parseJson(res)
  }

  async interpretBusinessAssistant(sheetId: string, question: string): Promise<BusinessAssistantInterpretation> {
    const res = await this.fetchAssistant(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/business-assistant/interpret`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ question }),
    })
    return this.parseJson(res)
  }

  async procurementBrief(sheetId: string, focus: 'overdue' | 'soon' | 'verify' | 'waiting' | 'routine'): Promise<{ action: string | null }> {
    const res = await this.fetchAssistant(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/business-assistant/procurement-brief`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ focus }),
    })
    return this.parseJson(res)
  }

  async interpretStockPreparationAssistant(sheetId: string, question: string, cloudModelId?: string): Promise<{ available: boolean; intent: BoardQuestionId | 'clarify' }> {
    const res = await this.fetchAssistant(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/business-assistant/stock-preparation-interpret`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(cloudModelId ? { question, cloudConsent: true, cloudModelId } : { question }),
    })
    return this.parseJson(res)
  }

  async assistantModelCenter(signal: AbortSignal): Promise<AssistantModelCenter> {
    const res = await this.fetchAssistant('/api/multitable/business-assistant/model-center', { signal })
    return requireModelCenter(await this.parseJson<AssistantModelCenter>(res))
  }

  async saveAssistantModelCenter(revision: string, settings: AssistantModelSettings, signal: AbortSignal): Promise<AssistantModelCenter> {
    const { defaultModel, quickModel, chatModel, fallbackModel, dailyTokens, weeklyTokens } = settings
    const res = await this.fetchAssistant('/api/multitable/business-assistant/model-center', {
      method: 'PUT', headers: { 'Content-Type': 'application/json' }, signal,
      body: JSON.stringify({ revision, settings: { defaultModel, quickModel, chatModel, fallbackModel, dailyTokens, weeklyTokens } }),
    })
    return requireModelCenter(await this.parseJson<AssistantModelCenter>(res))
  }

  private async changeAssistantModel(
    method: 'POST' | 'PUT' | 'DELETE', modelId: string | null, revision: string,
    signal: AbortSignal, profile?: AssistantModelProfile, apiKey?: string,
  ): Promise<AssistantModelCenter> {
    if (modelId !== null && !/^[A-Za-z0-9_-]+$/.test(modelId)) throw new Error('Invalid model id')
    const models = '/api/multitable/business-assistant/model-center/models'
    const target = modelId === null ? models : models + '/' + encodeURIComponent(modelId)
    const res = await this.fetchAssistant(target, {
      method, signal, redirect: 'error', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(profile ? {
        revision, label: profile.label, model: profile.model, baseUrl: profile.baseUrl,
        quick: profile.quick, chat: profile.chat, timeoutSeconds: profile.timeoutSeconds,
        history: profile.history, results: profile.results, details: profile.details,
        ...(profile.cloudAuthorized ? { cloudAuthorized: true } : {}),
        ...(apiKey ? { apiKey } : {}),
      } : { revision }),
    })
    return requireModelCenter(await this.parseJson<AssistantModelCenter>(res))
  }

  createAssistantModel(revision: string, profile: AssistantModelProfile, apiKey: string, signal: AbortSignal) {
    return this.changeAssistantModel('POST', null, revision, signal, profile, apiKey)
  }

  updateAssistantModel(modelId: string, revision: string, profile: AssistantModelProfile, apiKey: string | undefined, signal: AbortSignal) {
    return this.changeAssistantModel('PUT', modelId, revision, signal, profile, apiKey)
  }

  deleteAssistantModel(modelId: string, revision: string, signal: AbortSignal) {
    return this.changeAssistantModel('DELETE', modelId, revision, signal)
  }

  async testAssistantModel(modelId: string, signal: AbortSignal): Promise<AssistantModelTest> {
    const res = await this.fetchAssistant('/api/multitable/business-assistant/model-center/test', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ modelId }), signal,
    })
    const data = await this.parseJson<AssistantModelTest>(res)
    if (typeof data?.connected !== 'boolean' || !Number.isFinite(data.durationMs) || data.durationMs < 0) {
      throw new Error('Invalid model test response')
    }
    return data
  }

  async chatStockPreparationAssistant(
    sheetId: string,
    question: string,
    history: readonly { question: string; answer: string }[],
    signal: AbortSignal,
    cloudModelId?: string,
  ): Promise<{ available: boolean; answer: string }> {
    // Never forward board fields or extra properties from a UI turn.
    const turns = history.slice(-3).map(({ question, answer }) => ({ question, answer }))
    const path = `/api/multitable/sheets/${encodeURIComponent(sheetId)}/business-assistant/stock-preparation-chat`
    const session = readAuthSessionSignature()
    const post = (body: object) => {
      if (signal.aborted || session === 'invalid' || session !== readAuthSessionSignature()) {
        throw new DOMException('Chat cancelled', 'AbortError')
      }
      return this.fetchAssistant(path, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, signal, body: JSON.stringify(body),
      })
    }
    let res = await post(cloudModelId
      ? { question, history: turns, cloudConsent: true, cloudModelId }
      : { question, history: turns })
    let ticket: string | undefined
    while (res.status === 202) {
      const job = await this.parseJson<{ pending: boolean; ticket: string }>(res)
      if (job?.pending !== true || typeof job.ticket !== 'string'
        || !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(job.ticket)
        || (ticket && ticket !== job.ticket)) throw new Error('Invalid chat ticket')
      ticket = job.ticket
      // A pending response only permits checking this job. Never replay the original question.
      await waitForChatPoll(signal)
      res = await post({ ticket })
    }
    return this.parseJson(res)
  }

  // Footer aggregation (#4-3b-1): server aggregates over the full filtered set. On 413 (too large)
  // parseJson throws a MultitableApiError with code 'AGGREGATE_TOO_LARGE' — caller handles, never
  // falls back to local aggregation.
  async aggregateView(params: { sheetId: string; viewId?: string; search?: string; viewerFilter?: string; manualRowsOnly?: true; batchRows?: string; statsFields?: string[] }): Promise<ViewAggregateResult> {
    const { sheetId, statsFields, ...rest } = params
    // A5: request full-column numeric min/max/count for the given fields (conditional-formatting scale).
    // Joined CSV → the server omits `stats` entirely when this is absent (byte-identical footer shape).
    const query = qs({ ...rest, statsFields: statsFields && statsFields.length ? statsFields.join(',') : undefined })
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/view-aggregate${query}`)
    return this.parseJson(res)
  }

  // Full-sheet export (the mask-preserving backend route). The server applies the SAME field_permissions +
  // view-hidden + §2a.3 formula-taint masking as the grid read, AFTER the `fieldIds` selection (which can
  // only NARROW within the permitted set, never widen), then cursor-paginates the WHOLE sheet up to the
  // server's row cap. This is why "all rows" goes here instead of serializing the 50-row client page:
  // the client only holds one masked page; the server holds the full masked sheet. Returns the binary blob
  // + the server's suggested filename (Content-Disposition). On a non-2xx (e.g. 400 when the column
  // selection resolves to zero exportable columns) it throws a MultitableApiError so the caller can toast
  // the server message rather than downloading an error body.
  async exportSheet(params: {
    sheetId: string
    viewId?: string
    fieldIds?: string[]
    format: 'csv' | 'xlsx'
  }): Promise<{ blob: Blob; filename: string }> {
    const query = qs({
      viewId: params.viewId,
      // The route accepts the comma-joined form (?fieldIds=a,b); join here. An empty/absent selection
      // means "all permitted columns" server-side — never send an empty fieldIds (that would be a 400).
      fieldIds: params.fieldIds && params.fieldIds.length ? params.fieldIds.join(',') : undefined,
      format: params.format,
    })
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(params.sheetId)}/export-xlsx${query}`)
    if (!res.ok) {
      // Reuse the shared error normalization (same shape parseJson throws) so the caller sees the
      // server's VALIDATION_ERROR / FORBIDDEN message + code, not a generic "failed to fetch".
      const isZh = this.resolveIsZh()
      const raw = await res.text()
      const payload = normalizeApiErrorPayload(raw ? safeParseJson(raw) : null, isZh)
      const error = new Error(firstFieldError(payload.fieldErrors) ?? payload.message ?? apiDefaultErrorMessage(payload.code, res.status, isZh)) as Error & {
        status?: number
        code?: string
      }
      error.name = 'MultitableApiError'
      error.status = res.status
      error.code = payload.code
      throw error
    }
    const blob = await res.blob()
    return { blob, filename: parseContentDispositionFilename(res.headers.get('Content-Disposition')) }
  }

  // Formula dry-run (#5b): evaluate an UNSAVED expression against caller-supplied sample values.
  // 200 (even on success:false runtime errors) → DryRunResult; 403/413/422 → MultitableApiError.
  // recordId (#5c): sample an existing record's RAW values server-side (manual sampleValues still
  // override per-field). The server applies field-read masking, so a denied/hidden field's value is
  // never returned — it degrades to a missing_sample diagnostic.
  async dryRunFormula(params: { sheetId: string; expression: string; sampleValues: Record<string, unknown>; recordId?: string }): Promise<DryRunResult> {
    const { sheetId, expression, sampleValues, recordId } = params
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/formula/dry-run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expression, sampleValues, ...(recordId ? { recordId } : {}) }),
    })
    return this.parseJson(res)
  }

  // --- AI shortcut (A3) ---
  // Preview accepts EITHER a persisted fieldId (drawer path) OR an inline
  // DRAFT config (field-manager config-time preview — a REAL provider call
  // that consumes quota). A real readable recordId is mandatory (no
  // hand-typed-sample path on the backend).
  async aiShortcutPreview(
    sheetId: string,
    input: { recordId: string; fieldId?: string; config?: AiShortcutConfigInput },
  ): Promise<AiShortcutPreviewData> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/ai/shortcut/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recordId: input.recordId,
        ...(input.fieldId ? { fieldId: input.fieldId } : {}),
        ...(input.config ? { config: input.config } : {}),
      }),
    })
    return this.parseJson(res)
  }

  // Run executes ONLY the persisted field.property.aiShortcut config — the
  // backend rejects any inline config (400 AI_INLINE_CONFIG_REJECTED), so the
  // body is deliberately limited to {recordId, fieldId}.
  async aiShortcutRun(sheetId: string, input: { recordId: string; fieldId: string }): Promise<AiShortcutRunData> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/ai/shortcut/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recordId: input.recordId, fieldId: input.fieldId }),
    })
    return this.parseJson(res)
  }

  // --- Button field run (B1-b) ---
  // Runs the button's configured (server-persisted) action against one record.
  // IMPORTANT: an action that FAILS returns HTTP 200 with { status: 'failed' } —
  // this resolves (does not throw); the caller MUST branch on `data.status`.
  // Only contract/permission/server errors (400/403/404/500) throw MultitableApiError.
  async runButton(
    sheetId: string,
    recordId: string,
    fieldId: string,
    options?: { requestId?: string; confirmed?: boolean },
  ): Promise<ButtonRunData> {
    // §4: `confirmed` is the server-confirm signal (the server is the gate; the FE
    // confirm dialog sends confirmed:true). `requestId` scopes §6 at-most-once dedup.
    const body: { requestId?: string; confirmed?: boolean } = {}
    if (options?.requestId) body.requestId = options.requestId
    if (options?.confirmed) body.confirmed = true
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/records/${encodeURIComponent(recordId)}/fields/${encodeURIComponent(fieldId)}/button/run`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    )
    return this.parseJson(res)
  }

  // NL→formula suggest (M4 / Lane B2). Field-authoring (canManageFields) gate;
  // the prompt context is the sheet field NAMES + TYPES only (no record values
  // server-side). Returns ONE candidate expression for the caller to validate
  // through the existing dry-run + Test flow (no auto-persist).
  async aiSuggestFormula(sheetId: string, input: { instruction: string }): Promise<AiSuggestFormulaData> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/ai/suggest-formula`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ instruction: input.instruction }),
    })
    return this.parseJson(res)
  }

  // AI BULK preview (B-1) — generate + CHARGE + cache the proposed values for
  // the in-scope readable+writable rows, behind a review-before-write step.
  // Executes ONLY the persisted field.property.aiShortcut config (backend 400s
  // any inline config). scope:'view' resolves the FULL server-side filtered set
  // (NOT the loaded page); viewId is required for scope:'view'. The response
  // separates confirmable rows / uncharged skipped / CHARGED non-confirmable
  // failures / settled cost / a partial (capped) flag — preserved verbatim.
  //
  // OVER the inline cap the backend returns a bare `{ jobId }` instead of an
  // inline preview (B-4 async job). The caller discriminates with
  // `isAiBulkJobStart` and switches to the poll/review/commit job flow.
  async aiBulkPreview(sheetId: string, input: AiBulkPreviewInput): Promise<AiBulkPreviewStart> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/ai/shortcut/bulk-preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fieldId: input.fieldId,
        scope: input.scope,
        ...(input.viewId ? { viewId: input.viewId } : {}),
        ...(input.recordIds && input.recordIds.length > 0 ? { recordIds: input.recordIds } : {}),
      }),
    })
    return this.parseJson(res)
  }

  // AI BULK commit (B-2) — WRITE the CACHED outputs (already generated + charged
  // at preview) for the confirmed rows. NO provider call, NO new charge: a
  // cached row not in `recordIds` is simply not written (stays charged — never
  // released). Returns the per-row outcome list + counts; a row may come back
  // stale_reprev / write_conflict / skipped_no_perm / not_in_cache even though
  // it was confirmable at preview (commit re-gates against the live record).
  async aiBulkCommit(sheetId: string, input: { runId: string; recordIds: string[] }): Promise<AiBulkCommitData> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/ai/shortcut/bulk-commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ runId: input.runId, recordIds: input.recordIds }),
    })
    return this.parseJson(res)
  }

  // AI BULK JOB poll (B-4 BJ-3) — durable progress header for an async over-cap
  // job: state (queued|running while generating; suspended|resolved|rejected|
  // errored terminal), generated/total, per-state counts, settledCost,
  // quotaPaused, aggregate. A bare body (no envelope) — passed through verbatim.
  async getBulkJob(sheetId: string, jobId: string): Promise<AiBulkJobPoll> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/ai/shortcut/bulk-job/${encodeURIComponent(jobId)}`,
    )
    return this.parseJson(res)
  }

  // AI BULK JOB rows (B-4 BJ-9) — paginated review page ordered by ordinal. Pass
  // `cursor` (the previous page's `nextCursor`) to page forward; omit for the
  // first page. Returns `{ rows, nextCursor }` (nextCursor null on the last page).
  // Only `state === 'generated'` rows are confirmable; others are read-only.
  async getBulkJobRows(sheetId: string, jobId: string, cursor?: number | null): Promise<AiBulkJobRowsPage> {
    const query = typeof cursor === 'number' ? `?cursor=${encodeURIComponent(String(cursor))}` : ''
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/ai/shortcut/bulk-job/${encodeURIComponent(jobId)}/rows${query}`,
    )
    return this.parseJson(res)
  }

  // AI BULK JOB commit (B-4 BJ-10) — WRITE the confirmed `generated` rows. The FE
  // sends the confirmed recordIds ONCE; the BACKEND chunks internally (never loop
  // here). Returns `{ jobId, state:'resolved', counts, attempted }`. Outcomes
  // DIVERGE from B-2: `committed` (not `written`), no `not_in_cache`. A row may
  // still come back stale_reprev / write_conflict / skipped_no_perm (commit
  // re-gates the live record). 409 if the job is not committable / already committing.
  async commitBulkJob(sheetId: string, jobId: string, recordIds: string[]): Promise<AiBulkJobCommitData> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/ai/shortcut/bulk-job/${encodeURIComponent(jobId)}/commit`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recordIds }),
      },
    )
    return this.parseJson(res)
  }

  // AI BULK JOB cancel (B-4 BJ-4) — stop the worker at the next row. Rows already
  // `generated` stay charged + committable; ungenerated rows → pending_not_generated
  // (uncharged); the job → `rejected`. NOT a refund. Returns `{ jobId, cancelled, state }`.
  async cancelBulkJob(sheetId: string, jobId: string): Promise<AiBulkJobCancelData> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/ai/shortcut/bulk-job/${encodeURIComponent(jobId)}/cancel`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' } },
    )
    return this.parseJson(res)
  }

  // Admin usage summary (flat single-object response, readiness-route
  // precedent). 403 for non-admins — callers cache the probe per session.
  async aiUsageSummary(): Promise<AiUsageSummary> {
    const res = await this.fetch('/api/multitable/ai/usage-summary')
    return this.parseJson(res)
  }

  // A11 (customer feedback 2026-09-24 #7c): may the AI surfaces be shown at all?
  // Any signed-in user; a values-free flat `{ available }`. Callers go through
  // resolveAiAvailability (useAiShortcut.ts), which fails closed.
  async aiAvailability(): Promise<AiAvailability> {
    const res = await this.fetch('/api/multitable/ai/availability')
    return this.parseJson(res)
  }

  // --- Form context ---
  async loadFormContext(params: { sheetId?: string; viewId?: string; recordId?: string; publicToken?: string }): Promise<MetaFormContext> {
    const path = `/api/multitable/form-context${qs(params)}`
    const res = params.publicToken && this.rawFetch === apiFetch
      ? await this.fetchPublic(path)
      : await this.fetch(path)
    const context = await this.parseJson<MetaFormContext>(res)
    // The (public) form never loads /context — it learns the business timezone here.
    setBusinessTimezone(context?.businessTimezone)
    return context
  }

  // --- Records ---
  async getRecord(recordId: string, params?: { sheetId?: string; viewId?: string }): Promise<MetaRecordContext> {
    const res = await this.fetch(`/api/multitable/records/${recordId}${qs(params ?? {})}`)
    const context = await this.parseJson<MetaRecordContext>(res)
    // 客户反馈 2026-09-24 #4c follow-up: a record opened on its own (deep link, linked-record peek) may arrive
    // before — or without — /context; it carries the same instance business timezone, so its date-times
    // show the grid's wall clock. An older server omits the key and the current zone stays.
    setBusinessTimezone(context?.businessTimezone)
    return context
  }

  async listRecordHistory(sheetId: string, recordId: string, params?: { limit?: number; offset?: number }): Promise<MetaRecordRevision[]> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/records/${encodeURIComponent(recordId)}/history${qs(params ?? {})}`,
    )
    const data = await this.parseJson<{ items?: Array<Partial<MetaRecordRevision>> }>(res)
    return normalizeRecordHistoryEntries(data)
  }

  // T9-R4: config/schema-change history (read-only). The server gates per entity type (read-gate ≡ write-gate); the
  // FE is a FAITHFUL CLIENT — it renders exactly what the server returns and never filters for security.
  async getConfigHistory(sheetId: string, params?: { entityType?: string; limit?: number; offset?: number }): Promise<MetaConfigRevision[]> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/config-history${qs(params ?? {})}`)
    const data = await this.parseJson<{ items?: MetaConfigRevision[] }>(res)
    return Array.isArray(data.items) ? data.items : []
  }

  // T9-W: preview a config-restore (read-only) — server computes the revert + drift/gated decision; FE renders as-is.
  async getConfigRestorePreview(sheetId: string, revisionId: string): Promise<ConfigRestorePreview> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/config-restore-preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ revisionId }),
    })
    const data = await this.parseJson<{
      preview?: ConfigRestoreUpdatePreview
      uncreate?: ConfigRestoreUncreatePreview['uncreate']
      undelete?: ConfigRestoreUndeletePreview['undelete']
      permissionRevert?: ConfigRestorePermissionRevertPreview['permissionRevert']
      previewToken: string
    }>(res)
    const preview = normalizeConfigRestorePreview(revisionId, data)
    const confirm = configRestoreConfirmForPreview(preview)
    if (confirm) this.configRestoreConfirmByToken.set(preview.previewToken, confirm)
    else this.configRestoreConfirmByToken.delete(preview.previewToken)
    return preview
  }

  // T9-W: execute a config-restore (forward-only write). The server-minted previewToken binds it to the preview and
  // is REQUIRED — a client-computed hash alone is rejected (preview-first); a stale token → 409.
  async executeConfigRestore(
    sheetId: string,
    revisionId: string,
    previewToken: string,
    confirm?: ConfigRestoreExecuteConfirm,
  ): Promise<void> {
    const effectiveConfirm = confirm ?? this.configRestoreConfirmByToken.get(previewToken)
    const body = effectiveConfirm ? { revisionId, previewToken, confirm: effectiveConfirm } : { revisionId, previewToken }
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/config-restore-execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
    await this.parseJson<{ restored: unknown }>(res)
    this.configRestoreConfirmByToken.delete(previewToken)
  }

  // T8-2 / W2: preview an exact-anchor Reset (DESTRUCTIVE — records created after the anchor → recycle bin;
  // survivors reverted). `anchor` is EXCLUSIVE (historyBatchId XOR anchorOperationId) — never a wall-clock time.
  // Server computes the revert set + delete-set + a signed previewIdentity binding BOTH scopes. Behind
  // MULTITABLE_ENABLE_PIT_RESET; `403 RESET_DISABLED` when off, `403` for non-sheet-admin, `413` over the size ceiling.
  async resetPreview(sheetId: string, anchor: ExactAnchorRequest): Promise<ResetPreview> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/reset-preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(anchor),
    })
    return this.parseJson<ResetPreview>(res)
  }

  // T8-2 / W2: execute exact-anchor Reset. REQUIRES the typed `confirm:'reset'` (D4) + the server
  // `previewIdentity` (token-bound anchor + scope; a record created since preview re-enumerates → `409`).
  // The token is the SOLE authority — no anchor/asOf is re-sent here. Single-transaction all-or-nothing on
  // the server; `409 RESET_BLOCKED` if any target is locked/denied (zero writes).
  async resetExecute(sheetId: string, previewIdentity: string): Promise<ResetResult> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/reset-execute`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ previewIdentity, confirm: 'reset' }),
    })
    return this.parseJson<ResetResult>(res)
  }

  // W2: preview an exact-anchor Revert. The anchor contract is identical to Reset, but Revert keeps records
  // created after the anchor and is exposed only when the server-derived sheetRevertEnabled capability is on.
  async revertPreview(sheetId: string, anchor: ExactAnchorRequest): Promise<ResetPreview> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/revert-preview`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(anchor),
    })
    return this.parseJson<ResetPreview>(res)
  }

  // Execute is token-only. Revert has no typed destructive confirmation because it cannot delete
  // post-anchor-created records; the verified token binds both the exact anchor and mode server-side.
  async revertExecute(sheetId: string, previewIdentity: string): Promise<ResetResult> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/revert-execute`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ previewIdentity }),
    })
    return this.parseJson<ResetResult>(res)
  }

  // Archive recovery stays server-led: catalog metadata is read-only, the preview
  // binds a generation and scope, and both sync execute and async accept consume
  // only that server identity. Job state and owner actions never accept a plan,
  // worker fence, or caller-provided progress.
  async captureRecoveryArchive(sheetId: string, requestId: string): Promise<RecoveryArchiveCaptureStatus> {
    requireRecoveryArchiveRequestId(requestId)
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/recovery-archive/captures`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ requestId }),
    })
    return requireRecoveryArchiveCaptureStatus(await this.parseJson<unknown>(res), requestId)
  }

  async readRecoveryArchiveCapture(sheetId: string, requestId: string): Promise<RecoveryArchiveCaptureStatus> {
    requireRecoveryArchiveRequestId(requestId)
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/recovery-archive/captures/${requestId}`)
    return requireRecoveryArchiveCaptureStatus(await this.parseJson<unknown>(res), requestId)
  }

  async listRecoveryArchiveCatalog(
    sheetId: string,
    params?: { cursor?: string; limit?: number },
  ): Promise<RecoveryArchiveCatalogPage> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/recovery-archive/catalog${qs(params ?? {})}`,
    )
    const data = await this.parseJson<Partial<RecoveryArchiveCatalogPage>>(res)
    if (
      !data
      || !Array.isArray(data.entries)
      || data.entries.some((entry) => !isRecoveryArchiveCatalogEntry(entry))
      || (data.nextCursor !== null && typeof data.nextCursor !== 'string')
    ) {
      throw new Error('Invalid recovery archive catalog response')
    }
    return {
      entries: data.entries,
      nextCursor: data.nextCursor,
    }
  }

  async previewRecoveryArchive(
    sheetId: string,
    input: { generationId: string; mode: 'revert' | 'reset'; scope: RecoveryArchiveScope },
  ): Promise<RecoveryArchivePreview> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/recovery-archive/preview`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return requireRecoveryArchivePreview(await this.parseJson<RecoveryArchivePreview>(res))
  }

  async executeRecoveryArchive(
    sheetId: string,
    input: { previewIdentity: string; scope: RecoveryArchiveScope },
  ): Promise<RecoveryArchiveExecuteResult> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/recovery-archive/execute`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return requireRecoveryArchiveExecuteResult(await this.parseJson<RecoveryArchiveExecuteResult>(res))
  }

  async acceptRecoveryArchiveJob(
    sheetId: string,
    previewIdentity: string,
  ): Promise<RecoveryArchiveJobSnapshot> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/recovery-archive/jobs/accept`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ previewIdentity }),
    })
    return requireRecoveryArchiveJobSnapshot(await this.parseJson<RecoveryArchiveJobSnapshot>(res))
  }

  async listRecoveryArchiveJobs(
    sheetId: string,
    params?: { cursor?: string; limit?: number },
  ): Promise<RecoveryArchiveJobPage> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/recovery-archive/jobs${qs(params ?? {})}`,
    )
    const data = await this.parseJson<Partial<RecoveryArchiveJobPage>>(res)
    if (
      !data
      || !Array.isArray(data.entries)
      || data.entries.some((entry) => !isRecoveryArchiveJobSnapshot(entry))
      || (data.nextCursor !== null && typeof data.nextCursor !== 'string')
    ) {
      throw new Error('Invalid recovery archive job list response')
    }
    return {
      entries: data.entries,
      nextCursor: data.nextCursor,
    }
  }

  async readRecoveryArchiveJob(
    sheetId: string,
    jobId: string,
  ): Promise<RecoveryArchiveJobSnapshot> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/recovery-archive/jobs/${encodeURIComponent(jobId)}`,
    )
    return requireRecoveryArchiveJobSnapshot(await this.parseJson<RecoveryArchiveJobSnapshot>(res))
  }

  async resumeRecoveryArchiveJob(
    sheetId: string,
    jobId: string,
  ): Promise<RecoveryArchiveJobSnapshot> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/recovery-archive/jobs/${encodeURIComponent(jobId)}/resume`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
    )
    return requireRecoveryArchiveJobSnapshot(await this.parseJson<RecoveryArchiveJobSnapshot>(res))
  }

  async cancelRecoveryArchiveJob(
    sheetId: string,
    jobId: string,
  ): Promise<RecoveryArchiveJobSnapshot> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/recovery-archive/jobs/${encodeURIComponent(jobId)}/cancel`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      },
    )
    return requireRecoveryArchiveJobSnapshot(await this.parseJson<RecoveryArchiveJobSnapshot>(res))
  }

  // --- Global History & Point-in-Time Restore (read-only) ---
  async listHistoryEvents(
    baseId: string,
    params?: { sheetId?: string; actorId?: string; source?: string; action?: string; from?: string; to?: string; fieldId?: string; q?: string; cursor?: string; limit?: number; offset?: number },
  ): Promise<{ batches: HistoryBatchSummary[]; total: number; nextCursor: string | null; searchTruncated: boolean }> {
    const res = await this.fetch(`/api/multitable/bases/${encodeURIComponent(baseId)}/history/events${qs(params ?? {})}`)
    const data = await this.parseJson<{ batches?: unknown[]; total?: number; nextCursor?: unknown; searchTruncated?: unknown }>(res)
    return {
      batches: Array.isArray(data?.batches) ? data.batches.map(normalizeHistoryBatchSummary) : [],
      total: Number(data?.total ?? 0),
      nextCursor: typeof data?.nextCursor === 'string' ? data.nextCursor : null,
      searchTruncated: data?.searchTruncated === true,
    }
  }

  async getHistoryBatch(baseId: string, batchId: string): Promise<HistoryBatchDetail | null> {
    try {
      const res = await this.fetch(`/api/multitable/bases/${encodeURIComponent(baseId)}/history/events/${encodeURIComponent(batchId)}`)
      return normalizeHistoryBatchDetail(await this.parseJson<Partial<HistoryBatchDetail>>(res))
    } catch (err) {
      if ((err as { status?: number })?.status === 404) return null // denied = missing (LOCK-3, no oracle)
      throw err
    }
  }

  async getRecordSubscriptionStatus(sheetId: string, recordId: string): Promise<MetaRecordSubscriptionStatus> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/records/${encodeURIComponent(recordId)}/subscriptions`,
    )
    const data = await this.parseJson<{ subscribed?: boolean; subscription?: Partial<MetaRecordSubscription> | null; items?: Array<Partial<MetaRecordSubscription>> }>(res)
    return normalizeRecordSubscriptionStatus(data)
  }

  async subscribeRecord(sheetId: string, recordId: string): Promise<MetaRecordSubscriptionStatus> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/records/${encodeURIComponent(recordId)}/subscriptions/me`,
      { method: 'PUT' },
    )
    const data = await this.parseJson<{ subscribed?: boolean; subscription?: Partial<MetaRecordSubscription> | null }>(res)
    return normalizeRecordSubscriptionStatus(data)
  }

  async unsubscribeRecord(sheetId: string, recordId: string): Promise<MetaRecordSubscriptionStatus> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/records/${encodeURIComponent(recordId)}/subscriptions/me`,
      { method: 'DELETE' },
    )
    const data = await this.parseJson<{ subscribed?: boolean; subscription?: Partial<MetaRecordSubscription> | null }>(res)
    return normalizeRecordSubscriptionStatus(data)
  }

  async listRecordSubscriptionNotifications(params?: { sheetId?: string; recordId?: string; limit?: number; offset?: number }): Promise<MetaRecordSubscriptionNotification[]> {
    const res = await this.fetch(`/api/multitable/record-subscription-notifications${qs(params ?? {})}`)
    return readNotificationField(res, this.resolveIsZh(), 'items')
  }

  // Notification Center S1 — self-scoped read-state (the bell binds to these).
  async getRecordSubscriptionUnreadCount(): Promise<number> {
    const res = await this.fetch('/api/multitable/record-subscription-notifications/unread-count')
    return readNotificationField(res, this.resolveIsZh(), 'count')
  }

  async markRecordSubscriptionNotificationsRead(ids: string[]): Promise<number> {
    const res = await this.fetch('/api/multitable/record-subscription-notifications/mark-read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids }),
    })
    return readNotificationField(res, this.resolveIsZh(), 'updated')
  }

  async markAllRecordSubscriptionNotificationsRead(): Promise<number> {
    const res = await this.fetch('/api/multitable/record-subscription-notifications/mark-all-read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
    })
    return readNotificationField(res, this.resolveIsZh(), 'updated')
  }

  async createRecord(input: CreateRecordInput, opts?: { signal?: AbortSignal }): Promise<{ record: MetaRecord }> {
    const res = await this.fetch('/api/multitable/records', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      signal: opts?.signal,
    })
    return this.parseJson(res)
  }

  async deleteRecord(recordId: string, expectedVersion?: number): Promise<{ deleted: string }> {
    const res = await this.fetch(`/api/multitable/records/${recordId}${qs({ expectedVersion })}`, { method: 'DELETE' })
    return this.parseJson(res)
  }

  // Duplicate / clone a record (design 2026-06-16): the server reads the source row, copies the field values
  // the actor can both read AND write into a NEW row, and returns the masked echo of the clone. `sheetId` /
  // `viewId` give the server the context to resolve the source sheet (parity with create/lock).
  // `assertSession` throws once the session changed, so a late 401 cannot sign out the next user.
  async duplicateRecord(
    recordId: string, params?: { sheetId?: string; viewId?: string }, assertSession?: () => void,
  ): Promise<{ record: MetaRecord }> {
    const init: ApiFetchOptions = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params ?? {}),
      ...(assertSession ? { assertSession } : {}),
    }
    const res = await this.fetch(`/api/multitable/records/${recordId}/duplicate`, init)
    return this.parseJson(res)
  }

  // Record locking (design #2278 follow-up): { locked: true } locks, { locked: false } unlocks.
  async setRecordLock(
    recordId: string,
    locked: boolean,
    params?: { sheetId?: string; viewId?: string },
  ): Promise<{ recordId: string; locked: boolean; lockedBy: string | null; lockedAt: string | null }> {
    const res = await this.fetch(`/api/multitable/records/${recordId}/lock`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ locked, ...params }),
    })
    return this.parseJson(res)
  }

  async patchRecords(input: PatchRecordsInput, assertSession?: () => void): Promise<PatchResult> {
    const init: ApiFetchOptions = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
      ...(assertSession ? { assertSession } : {}),
    }
    const res = await this.fetch('/api/multitable/patch', init)
    return this.parseJson(res)
  }

  private async requestStockPrepHandoff<T>(path: string, init: RequestInit = {}): Promise<T> {
    const session = readAuthSessionSignature()
    const scope = readStockPrepBrowserScope()
    // Latch an observed switch even if the original account or tenant returns
    // during backoff. Do not replace the caller's signal or cancel a submitted write.
    let stale = session === 'invalid' || scope === null
    const current = () => {
      if (!stale && (readAuthSessionSignature() !== session || readStockPrepBrowserScope() !== scope)) stale = true
      return !stale
    }
    const assertSession = () => {
      if (!current()) throw new Error('Handoff session changed')
    }
    assertSession()
    const unsubscribe = onAuthPrincipalChange(() => { void Promise.resolve().then(current) })
    const events = ['storage', 'focus', 'popstate']
    if (typeof window !== 'undefined') for (const name of events) window.addEventListener(name, current)
    try {
      // apiFetch checks before a retry or auth redirect. Body parsing can outlive that check.
      const options: ApiFetchOptions = { ...init, assertSession }
      const response = await this.fetch(path, options)
      // A current 401 can clear the expired login inside apiFetch. Keep only its status.
      if (response.status === 401 && !current()) throw Object.assign(new Error('Handoff request refused'), { status: 401 })
      assertSession()
      const result = await this.parseJson<T>(response).catch((error: unknown) => {
        assertSession()
        // A broken error stream must not turn an explicit refusal into a retryable draft.
        if (!response.ok && (error as { status?: number } | null)?.status !== response.status) {
          throw Object.assign(new Error('Handoff request refused'), { status: response.status })
        }
        throw error
      })
      assertSession()
      return result
    } finally {
      unsubscribe()
      if (typeof window !== 'undefined') for (const name of events) window.removeEventListener(name, current)
    }
  }

  async readStockPrepFillHistory(sheetId: string, recordIds: string[], viewId: string, signal?: AbortSignal): Promise<{ rows: StockPrepFillHistoryRow[] }> {
    return this.requestStockPrepHandoff('/api/multitable/sheets/' + encodeURIComponent(sheetId) + '/stock-prep-fill-history', {
      method: 'POST', cache: 'no-store', signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recordIds, viewId }),
    })
  }

  async readStockPrepFillProgress(sheetId: string, recordIds: string[], signal?: AbortSignal): Promise<StockPrepFillProgress> {
    return this.requestStockPrepHandoff('/api/multitable/sheets/' + encodeURIComponent(sheetId) + '/stock-prep-fill-progress', {
      method: 'POST', cache: 'no-store', signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recordIds }),
    })
  }

  async readStockPrepExecutionChecks(sheetId: string, record: ExecutionCheckRecord, signal?: AbortSignal): Promise<ExecutionCheck> {
    return this.requestStockPrepHandoff(executionChecksPath(sheetId) + '/read', {
      method: 'POST', cache: 'no-store', signal,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(record),
    })
  }

  async updateStockPrepExecutionChecks(sheetId: string, update: ExecutionCheckUpdate): Promise<ExecutionCheck> {
    return this.requestStockPrepHandoff(executionChecksPath(sheetId), {
      method: 'POST', cache: 'no-store',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(update),
    })
  }

  async getStockPrepHandoffMaterial(recordId: string, params: { sheetId: string }): Promise<MetaRecordContext> {
    const context = await this.requestStockPrepHandoff<MetaRecordContext>(`/api/multitable/records/${encodeURIComponent(recordId)}${qs(params)}`)
    setBusinessTimezone(context?.businessTimezone)
    return context
  }

  async listStockPrepHandoffs(sheetId: string): Promise<HandoffList> {
    return this.requestStockPrepHandoff(handoffPath(sheetId))
  }

  async getStockPrepHandoff(sheetId: string, batchId: string): Promise<HandoffBatch> {
    return this.requestStockPrepHandoff(handoffPath(sheetId, batchId))
  }

  async createStockPrepHandoff(sheetId: string, operationId: string, recordIds: string[]): Promise<HandoffBatch> {
    return this.postStockPrepHandoff(handoffPath(sheetId), { operationId, recordIds })
  }

  async updateStockPrepHandoffRow(sheetId: string, batchId: string, recordId: string, update: HandoffUpdate): Promise<HandoffBatch> {
    return this.postStockPrepHandoff(handoffPath(sheetId, batchId) + '/rows/' + encodeURIComponent(recordId), update)
  }

  async completeStockPrepHandoff(sheetId: string, batchId: string, operationId: string, expectedVersion: number): Promise<HandoffBatch> {
    return this.postStockPrepHandoff(handoffPath(sheetId, batchId) + '/complete', { operationId, expectedVersion })
  }

  async retryStockPrepFlow(sheetId: string, batchId: string, operationId: string, expectedVersion: number, phase: HandoffFlowPhase, expectedFlowId: string): Promise<HandoffBatch> {
    return this.postStockPrepHandoff(handoffPath(sheetId, batchId) + '/retry-flow', {
      operationId, expectedVersion, phase, expectedFlowId,
    })
  }

  async getStockPrepFlowContext(instanceId: string, signal?: AbortSignal): Promise<HandoffFlowContext | null> {
    const path = '/api/multitable/stock-prep-flow-context/' + encodeURIComponent(instanceId)
    const context = await this.requestStockPrepHandoff<HandoffFlowContext | { data: null }>(path, { signal })
    return !context || 'data' in context ? null : context
  }

  private async postStockPrepHandoff(path: string, body: object): Promise<HandoffBatch> {
    return this.requestStockPrepHandoff(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })
  }

  async getStockPrepDemandDates(sheetId: string, recordIds: string[], signal?: AbortSignal): Promise<StockPrepDemandDateResult> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/stock-prep-effective-demand-dates`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ recordIds }),
      signal,
    })
    return this.parseJson(res)
  }

  // 人工补充行 (ADR adr-stock-prep-manual-rows-20261030 §3.2–§3.4; host routes of #6664, session requests only).
  // 新增: `data` is { <physical field id>: value }; the server stamps 项目号, the row's own `manual:v1:` key and 有效.
  async createManualRow(sheetId: string, data: Record<string, unknown>, parentRef?: MetaManualParentRef): Promise<{ record: MetaRecord }> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/manual-rows`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ data, parentRef }),
    })
    return this.parseJson(res)
  }

  async getManualRowCopyPreview(sheetId: string, recordId: string): Promise<{ data: Record<string, unknown> }> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/manual-rows/copy-preview${qs({ recordId })}`)
    return this.parseJson(res)
  }

  // 复制为新行: a NEW manual row from the whitelisted columns of `recordId` (the server picks the columns).
  async copyAsManualRow(recordId: string, params?: {
    sheetId?: string
    /** The parent the user saw on the source row; null: none. The server refuses the copy when it has changed. */
    expectedParent?: { code: string; name: string | null } | null
    expectedVersion?: number
  }, assertSession?: () => void): Promise<{ record: MetaRecord }> {
    const init: ApiFetchOptions = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sheetId: params?.sheetId || undefined, expectedParent: params?.expectedParent, expectedVersion: params?.expectedVersion }),
      ...(assertSession ? { assertSession } : {}),
    }
    const res = await this.fetch(`/api/multitable/records/${encodeURIComponent(recordId)}/manual-copy`, init)
    return this.parseJson(res)
  }

  // 修改: the six fillable columns of one manual row; every other column keeps going through `patchRecords`.
  async patchManualRowFields(recordId: string, input: PatchManualRowFieldsInput): Promise<PatchResult> {
    const res = await this.fetch(`/api/multitable/records/${encodeURIComponent(recordId)}/manual-fields`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return this.parseJson(res)
  }

  // 人工补充行的父组件 (ADR §12.6, host slice P1; session requests only). The picker's candidates: parents already used on
  // the sheet first, then any row's own 图号 + 名称; values exactly as stored. `q` ≤ 200 characters, `limit` ≤ 50.
  // `component` (a record id): the answer may carry `childParent`, the parent text a new child of that PLM component takes.
  async listManualRowParentOptions(sheetId: string, params?: { q?: string; limit?: number; component?: string }): Promise<MetaManualRowParentOptionsPage> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/manual-rows/parent-options${qs({
      q: params?.q,
      limit: params?.limit,
      component: params?.component,
    })}`)
    return this.parseJson(res)
  }

  // ADR §12.7 ①: how many OTHER manual rows name this manual row's own 图号 as their 父组件图号 (a number, never a row).
  async countManualRowParentDependents(recordId: string): Promise<{ count: number }> {
    const res = await this.fetch(`/api/multitable/records/${encodeURIComponent(recordId)}/manual-parent-dependents`)
    return this.parseJson(res)
  }

  /**
   * Restore a record to a prior revision (Layer 1). On failure the thrown
   * MultitableApiError carries `.code` — VERSION_CONFLICT (409) / VERSION_EXPIRED (410) /
   * RESTORE_UNSUPPORTED · SNAPSHOT_UNAVAILABLE · SCHEMA_DRIFT (422) / RESTORE_FORBIDDEN (403) —
   * so callers can branch on the documented contract without string-matching messages.
   */
  async restoreRecordVersion(
    sheetId: string,
    recordId: string,
    targetVersion: number,
    expectedVersion: number,
    fieldIds?: string[],
  ): Promise<RestoreRecordResult> {
    // Per-field (column-level) restore: when fieldIds is a non-empty list, the backend (#2672)
    // restricts the restore to that selection; omit it for a full-record restore.
    const body: { targetVersion: number; expectedVersion: number; fieldIds?: string[] } = { targetVersion, expectedVersion }
    if (fieldIds && fieldIds.length > 0) body.fieldIds = fieldIds
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/records/${encodeURIComponent(recordId)}/restore`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      },
    )
    return this.parseJson<RestoreRecordResult>(res)
  }

  // T6-2 chain: preview what a record-version restore WOULD change (read-only, masked), returning the identity
  // the execute consumes. Pair with restoreExecuteRecord — never restore from the FE without showing the preview.
  async restorePreviewRecord(sheetId: string, recordId: string, targetVersion: number, fieldIds?: string[]): Promise<RestorePreviewResult> {
    // fieldIds (optional) = a per-field (column-subset) preview; omitted = full-record. The server filters the
    // masked diff to the selection before hashing, so the identity binds exactly this subset.
    const body: { targetVersion: number; fieldIds?: string[] } = { targetVersion }
    if (fieldIds && fieldIds.length > 0) body.fieldIds = fieldIds
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/records/${encodeURIComponent(recordId)}/restore-preview`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    )
    return this.parseJson<RestorePreviewResult>(res)
  }

  // Execute a previewed restore, carrying the previewIdentity from restorePreviewRecord (SR-3: the server
  // confirms execution matches the preview). Writes a forward revision; row-deny / field-gate / version are
  // re-checked server-side.
  async restoreExecuteRecord(sheetId: string, recordId: string, targetVersion: number, expectedVersion: number, previewIdentity: string, fieldIds?: string[]): Promise<RestoreRecordResult> {
    // fieldIds must match the selection the identity was minted for (the server re-filters + re-hashes).
    const body: { targetVersion: number; expectedVersion: number; previewIdentity: string; fieldIds?: string[] } = { targetVersion, expectedVersion, previewIdentity }
    if (fieldIds && fieldIds.length > 0) body.fieldIds = fieldIds
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/records/${encodeURIComponent(recordId)}/restore-execute`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    )
    return this.parseJson<RestoreRecordResult>(res)
  }

  // BS-4: preview a multi-record restore. Read-only — returns each record's restorable/skipped outcome + the scope
  // identity. Pair with restoreBatchExecute; never batch-restore without showing the per-record preview.
  async restoreBatchPreview(sheetId: string, recordIds: string[], targetVersion: number, fieldIds?: string[]): Promise<RestoreBatchPreviewResult> {
    const body: { targetVersion: number; recordIds: string[]; fieldIds?: string[] } = { targetVersion, recordIds }
    if (fieldIds && fieldIds.length > 0) body.fieldIds = fieldIds
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/restore-batch-preview`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    )
    return this.parseJson<RestoreBatchPreviewResult>(res)
  }

  // BS-4: execute a previewed batch restore. `expectedVersions` MUST be each record's previewVersion from the preview
  // (the version bind — the server folds the submitted value into the scopeHash); `recordIds` MUST be the preview's
  // `scope`. PARTIAL: per-record restored/skipped(denied|conflict|forbidden) in the result.
  async restoreBatchExecute(
    sheetId: string,
    recordIds: string[],
    targetVersion: number,
    expectedVersions: Record<string, number>,
    previewIdentity: string,
    fieldIds?: string[],
  ): Promise<RestoreBatchExecuteResult> {
    const body: { targetVersion: number; recordIds: string[]; expectedVersions: Record<string, number>; previewIdentity: string; fieldIds?: string[] } = { targetVersion, recordIds, expectedVersions, previewIdentity }
    if (fieldIds && fieldIds.length > 0) body.fieldIds = fieldIds
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/restore-batch-execute`,
      { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) },
    )
    return this.parseJson<RestoreBatchExecuteResult>(res)
  }

  // --- Form submit ---
  async submitForm(viewId: string, input: FormSubmitInput): Promise<FormSubmitResult> {
    const path = `/api/multitable/views/${viewId}/submit${qs({ publicToken: input.publicToken })}`
    const requestInit: RequestInit = {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    }
    const res = input.publicToken && this.rawFetch === apiFetch
      ? await this.fetchPublic(path, requestInit)
      : await this.fetch(path, requestInit)
    return this.parseJson(res)
  }

  // --- Link options ---
  async listLinkOptions(fieldId: string, params?: {
    recordId?: string; search?: string; limit?: number; offset?: number
  }): Promise<LinkOptionsData> {
    const res = await this.fetch(`/api/multitable/fields/${fieldId}/link-options${qs(params ?? {})}`)
    return this.parseJson(res)
  }

  // --- Record summaries ---
  async listRecordSummaries(params: {
    sheetId: string; displayFieldId?: string; search?: string; limit?: number; offset?: number
  }): Promise<RecordSummaryPage> {
    const res = await this.fetch(`/api/multitable/records-summary${qs(params as Record<string, string | number | boolean | undefined>)}`)
    return this.parseJson(res)
  }

  // --- Attachments ---
  async uploadAttachment(file: File, opts?: { sheetId?: string; recordId?: string; fieldId?: string }): Promise<MetaAttachment> {
    const formData = new FormData()
    formData.append('file', file)
    if (opts?.sheetId) formData.append('sheetId', opts.sheetId)
    if (opts?.recordId) formData.append('recordId', opts.recordId)
    if (opts?.fieldId) formData.append('fieldId', opts.fieldId)
    const res = await this.fetch('/api/multitable/attachments', {
      method: 'POST',
      body: formData,
    })
    const data = await this.parseJson<MetaAttachment | { attachment: MetaAttachment }>(res)
    return 'attachment' in data ? data.attachment : data
  }

  /** `recordId`: the record the file is taken out of. A copied row lists the original's files, which keeps them. */
  async deleteAttachment(attachmentId: string, recordId?: string): Promise<{ deleted: string }> {
    const res = await this.fetch(`/api/multitable/attachments/${attachmentId}${qs({ recordId })}`, { method: 'DELETE' })
    return this.parseJson(res)
  }

  // --- Record permissions ---
  async listRecordPermissions(sheetId: string, recordId: string): Promise<RecordPermissionEntry[]> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/records/${encodeURIComponent(recordId)}/permissions`)
    const data = await this.parseJson<{ items?: Array<Partial<RecordPermissionEntry>> }>(res)
    return normalizeRecordPermissionEntries(data)
  }

  async updateRecordPermission(
    sheetId: string,
    recordId: string,
    subjectType: string,
    subjectId: string,
    accessLevel: string,
  ): Promise<void> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/records/${encodeURIComponent(recordId)}/permissions`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ subjectType, subjectId, accessLevel }),
      },
    )
    await this.parseJson(res)
  }

  async deleteRecordPermission(sheetId: string, recordId: string, permissionId: string): Promise<void> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/records/${encodeURIComponent(recordId)}/permissions/${encodeURIComponent(permissionId)}`,
      { method: 'DELETE' },
    )
    await this.parseJson(res)
  }

  // #18 row-level read-deny: per-sheet flag (default-off). When ON, record_permissions access_level='none'
  // denies read across every read surface; OFF → inert.
  async getRowLevelReadDeny(sheetId: string): Promise<boolean> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/row-level-read-deny`)
    const data = await this.parseJson<{ enabled?: boolean }>(res)
    return data?.enabled === true
  }

  async setRowLevelReadDeny(sheetId: string, enabled: boolean): Promise<boolean> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/row-level-read-deny`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled }),
      },
    )
    const data = await this.parseJson<{ enabled?: boolean }>(res)
    return data?.enabled === true
  }

  // #18 phase-2 (2b): conditional read-deny rules. Stored per-sheet; only enforce when the
  // row-level-read-deny flag is on. PUT re-validates server-side (throws on a structurally-invalid rule).
  async getConditionalRules(sheetId: string): Promise<{ rules: ConditionalRuleDTO[]; rejected: unknown[] }> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/conditional-rules`)
    const data = await this.parseJson<{ rules?: ConditionalRuleDTO[]; rejected?: unknown[] }>(res)
    return { rules: Array.isArray(data?.rules) ? data!.rules : [], rejected: Array.isArray(data?.rejected) ? data!.rejected : [] }
  }

  async setConditionalRules(sheetId: string, rules: ConditionalRuleDTO[]): Promise<ConditionalRuleDTO[]> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/conditional-rules`,
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rules }),
      },
    )
    const data = await this.parseJson<{ rules?: ConditionalRuleDTO[] }>(res)
    return Array.isArray(data?.rules) ? data!.rules : []
  }

  // --- Automation rules ---
  async listAutomationRules(sheetId: string): Promise<AutomationRule[]> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations`)
    const data = await this.parseJson<{ rules?: unknown[] } | unknown[]>(res)
    const rules = Array.isArray(data)
      ? data
      : isPlainObject(data) && Array.isArray(data.rules)
        ? data.rules
        : []
    return rules.map(normalizeAutomationRulePayload)
  }

  async createAutomationRule(
    sheetId: string,
    rule: Omit<AutomationRule, 'id' | 'sheetId' | 'enabled' | 'createdAt' | 'updatedAt' | 'createdBy'>,
  ): Promise<AutomationRule> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(rule),
    })
    const data = await this.parseJson<unknown>(res)
    return normalizeAutomationRulePayload(data)
  }

  async updateAutomationRule(
    sheetId: string,
    ruleId: string,
    updates: Partial<AutomationRule>,
    expectedUpdatedAt?: string,
  ): Promise<AutomationRule | undefined> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations/${encodeURIComponent(ruleId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...updates, expectedUpdatedAt }),
      },
    )
    const data = await this.parseJson<unknown>(res)
    return data ? normalizeAutomationRulePayload(data) : undefined
  }

  async deleteAutomationRule(sheetId: string, ruleId: string): Promise<void> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations/${encodeURIComponent(ruleId)}`,
      { method: 'DELETE' },
    )
    await this.parseJson(res)
  }

  // --- Comments (uses /api/comments) ---
  async listComments(params: { containerId: string; targetId: string; targetFieldId?: string | null } | MetaCommentsScope): Promise<{ comments: MultitableComment[] }> {
    const normalized = normalizeCommentsParams(params)
    const session = readAuthSessionSignature()
    if (session === 'invalid') return { comments: [] }
    const readPage = async (limit?: number, offset?: number) => {
      const res = await this.fetch(`/api/comments${qs({
        spreadsheetId: normalized.containerId,
        rowId: normalized.targetId,
        fieldId: normalized.targetFieldId ?? undefined,
        limit,
        offset,
      })}`)
      return this.parseJson<{ comments?: RawComment[]; items?: RawComment[]; total?: number; limit?: number; offset?: number }>(res)
    }

    let page = await readPage()
    if (readAuthSessionSignature() !== session) return { comments: [] }
    if (page?.total === undefined) return normalizeCommentsList(page)
    const { total, limit = total } = page
    if (!Number.isSafeInteger(total) || total <= 0 || !Number.isSafeInteger(limit) || limit <= 0) return { comments: [] }

    // A row denial returns a successful empty page. Never publish a partial thread from
    // before that denial, or join a reply to a parent from a different session or scope.
    const comments: MultitableComment[] = []
    const ids = new Set<string>()
    while (true) {
      const offset = comments.length
      const batch = normalizeCommentsList(page).comments
      if (page?.total !== total || (page.limit ?? total) !== limit || (page.offset ?? 0) !== offset
        || batch.length !== Math.min(limit, total - offset)) return { comments: [] }
      for (const item of batch) {
        if (!item.id || ids.has(item.id) || item.containerId !== normalized.containerId || item.targetId !== normalized.targetId
          || (normalized.targetFieldId && item.targetFieldId !== normalized.targetFieldId)) return { comments: [] }
        ids.add(item.id)
        comments.push(item)
      }
      if (comments.length === total) return { comments }
      page = await readPage(limit, comments.length)
      if (readAuthSessionSignature() !== session) return { comments: [] }
    }
  }

  async createComment(input: {
    containerId: string
    targetId: string
    targetFieldId?: string | null
    content: string
    parentId?: string
    mentions?: string[]
  } | (MetaCommentsScope & {
    content: string
    parentId?: string
    mentions?: string[]
  })): Promise<{ comment: MultitableComment }> {
    const normalized = normalizeCommentsParams(input)
    const res = await this.fetch('/api/comments', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spreadsheetId: normalized.containerId,
        rowId: normalized.targetId,
        fieldId: normalized.targetFieldId ?? undefined,
        content: input.content,
        parentId: input.parentId,
        mentions: input.mentions,
      }),
    })
    const data = await this.parseJson<{ comment?: RawComment }>(res)
    return {
      comment: normalizeMultitableComment(data.comment),
    }
  }

  /**
   * #5795: the endpoint is SEARCH-REQUIRED and capped (same contract as listPersonFieldDirectory). A call
   * without `q` answers 200 with no items and `requiresQuery: true` — render "type to search", never
   * "no match". `hasMore` is set when the answer was clamped to the server ceiling; `total` is only the
   * size of the returned page (the server no longer discloses a deployment-wide count).
   *
   * #5809: `match: 'exact-email'` asks for users whose (trimmed, case-folded) EMAIL EQUALS `q` instead of
   * the name/email/id substring search — used by the legacy person importer. Same gate, term requirement
   * and ceiling. A server that predates the mode ignores it and answers the substring search, so callers
   * must still filter for exact matches themselves.
   */
  async listCommentMentionSuggestions(params: {
    spreadsheetId: string
    q?: string
    limit?: number
    match?: 'exact-email'
  }): Promise<{
    items: MetaCommentMentionSuggestion[]
    total: number
    limit: number
    query: string
    hasMore: boolean
    requiresQuery: boolean
    minQueryLength: number
  }> {
    const res = await this.fetch(`/api/comments/mention-candidates${qs(params)}`)
    const data = await this.parseJson<Parameters<typeof normalizeCommentMentionSuggestions>[0]>(res)
    return normalizeCommentMentionSuggestions(data)
  }

  async resolveComment(commentId: string): Promise<void> {
    const res = await this.fetch(`/api/comments/${commentId}/resolve`, { method: 'POST' })
    return this.parseJson(res)
  }

  async updateComment(commentId: string, input: {
    content: string
    mentions?: string[]
  }): Promise<{ comment: MultitableComment }> {
    const res = await this.fetch(`/api/comments/${commentId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: input.content,
        mentions: input.mentions,
      }),
    })
    const data = await this.parseJson<{ comment?: RawComment }>(res)
    return {
      comment: normalizeMultitableComment(data.comment),
    }
  }

  async deleteComment(commentId: string): Promise<void> {
    const res = await this.fetch(`/api/comments/${commentId}`, { method: 'DELETE' })
    return this.parseJson(res)
  }

  // B6: emoji reactions. The emoji travels in the BODY for both verbs (the
  // backend rejects path-encoded multi-codepoint emoji drift; see B6-a §3.3).
  async addReaction(commentId: string, emoji: string): Promise<void> {
    const res = await this.fetch(`/api/comments/${commentId}/reactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emoji }),
    })
    return this.parseJson(res)
  }

  async removeReaction(commentId: string, emoji: string): Promise<void> {
    const res = await this.fetch(`/api/comments/${commentId}/reactions`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ emoji }),
    })
    return this.parseJson(res)
  }

  async listCommentPresence(params: { containerId: string; targetIds?: string[] }): Promise<{ items: MultitableCommentPresenceSummary[] }> {
    const targetIds = (params.targetIds ?? []).filter((targetId) => typeof targetId === 'string' && targetId.trim().length > 0)
    // POST with the ids in the body: the grid sends every visible row id per
    // page, and the previous comma-joined query string grew with page size
    // toward URL-length limits (414). The backend keeps the GET variant for
    // rolling-deploy compat; deploy core-backend before this client.
    const res = await this.fetch('/api/comments/summary', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        spreadsheetId: params.containerId,
        ...(targetIds.length ? { rowIds: targetIds } : {}),
      }),
    })
    const data = await this.parseJson<{ items?: MultitableCommentPresenceSummary[] }>(res)
    return normalizeCommentPresenceList(data)
  }

  async loadMentionSummary(params: { spreadsheetId: string }): Promise<CommentMentionSummary> {
    const res = await this.fetch(`/api/comments/mention-summary${qs(params)}`)
    const data = await this.parseJson<Partial<CommentMentionSummary> | null>(res)
    return normalizeCommentMentionSummary(data)
  }

  async markMentionsRead(params: { spreadsheetId: string }): Promise<void> {
    const res = await this.fetch('/api/comments/mention-summary/mark-read', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    })
    return this.parseJson(res)
  }

  async listCommentInbox(params?: { limit?: number; offset?: number }): Promise<MultitableCommentInboxPage> {
    const res = await this.fetch(`/api/comments/inbox${qs(params ?? {})}`)
    const data = await this.parseJson<{ items?: RawInboxItem[]; total?: number; limit?: number; offset?: number; businessTimezone?: string }>(res)
    // 客户反馈 2026-09-24 #4c follow-up: the inbox page loads no /context; adopt the zone its page carries.
    setBusinessTimezone(data?.businessTimezone)
    return normalizeCommentInbox(data)
  }

  async getCommentUnreadCount(): Promise<number> {
    const res = await this.fetch('/api/comments/unread-count')
    const data = await this.parseJson<{ count?: number }>(res)
    return typeof data?.count === 'number' ? data.count : 0
  }

  async markCommentRead(commentId: string): Promise<void> {
    const res = await this.fetch(`/api/comments/${commentId}/read`, { method: 'POST' })
    return this.parseJson(res)
  }

  // --- Form Share ---
  async getFormShareConfig(sheetId: string, viewId: string): Promise<FormShareConfig> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/views/${encodeURIComponent(viewId)}/form-share`)
    const data = await this.parseJson<Partial<FormShareConfig>>(res)
    return normalizeFormShareConfig(data)
  }

  async updateFormShareConfig(sheetId: string, viewId: string, config: FormShareConfigUpdate): Promise<FormShareConfig> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/views/${encodeURIComponent(viewId)}/form-share`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(config),
    })
    const data = await this.parseJson<Partial<FormShareConfig>>(res)
    return normalizeFormShareConfig(data)
  }

  async regenerateFormShareToken(sheetId: string, viewId: string): Promise<{ publicToken: string }> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/views/${encodeURIComponent(viewId)}/form-share/regenerate`, {
      method: 'POST',
    })
    return this.parseJson(res)
  }

  /**
   * #5795: search-required like listPersonFieldDirectory — no `q` ⇒ 200 + no items + `requiresQuery`
   * (render "type to search"); `hasMore` ⇒ the page was clamped (at most 50).
   */
  async listFormShareCandidates(
    sheetId: string,
    params?: { q?: string; limit?: number },
  ): Promise<{
    items: MetaSheetPermissionCandidate[]
    total: number
    limit: number
    query: string
    hasMore: boolean
    requiresQuery: boolean
    minQueryLength: number
  }> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/form-share-candidates${qs(params ?? {})}`)
    const data = await this.parseJson<{
      items?: Array<Partial<MetaSheetPermissionCandidate>>
      total?: number
      limit?: number
      query?: string
      hasMore?: unknown
      requiresQuery?: unknown
      minQueryLength?: unknown
    }>(res)
    return {
      ...normalizeSheetPermissionCandidates(data),
      hasMore: data.hasMore === true,
      requiresQuery: data.requiresQuery === true,
      minQueryLength: typeof data.minQueryLength === 'number' ? data.minQueryLength : 1,
    }
  }

  // --- API Tokens ---
  /** Every token of the person: a server with several organizations answers a page at a time and says that more follow. */
  async listApiTokens(): Promise<ApiToken[]> {
    // By id: a token made between two pages moves the last one of a page to the next.
    const tokens = new Map<string, ApiToken>()
    for (let page = 1; ; page += 1) {
      const res = await this.fetch(page === 1 ? '/api/multitable/tokens' : `/api/multitable/tokens?page=${page}`)
      const data = await this.parseJson<{ tokens: ApiToken[]; hasMore?: boolean }>(res)
      const before = tokens.size
      for (const token of data.tokens ?? []) tokens.set(token.id, token)
      if (data.hasMore !== true || tokens.size === before) return [...tokens.values()]
    }
  }

  async createApiToken(input: { name: string; scopes: string[]; expiresAt?: string }): Promise<ApiTokenCreateResult> {
    const res = await this.fetch('/api/multitable/tokens', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return this.parseJson(res)
  }

  async revokeApiToken(tokenId: string): Promise<void> {
    const res = await this.fetch(`/api/multitable/tokens/${encodeURIComponent(tokenId)}`, {
      method: 'DELETE',
    })
    return this.parseJson(res)
  }

  async rotateApiToken(tokenId: string): Promise<ApiTokenCreateResult> {
    const res = await this.fetch(`/api/multitable/tokens/${encodeURIComponent(tokenId)}/rotate`, {
      method: 'POST',
    })
    return this.parseJson(res)
  }

  // --- Webhooks ---
  async listWebhooks(): Promise<Webhook[]> {
    const res = await this.fetch('/api/multitable/webhooks')
    const data = await this.parseJson<{ webhooks: Webhook[] }>(res)
    return data.webhooks ?? []
  }

  async createWebhook(input: WebhookCreateInput): Promise<Webhook> {
    const res = await this.fetch('/api/multitable/webhooks', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return this.parseJson(res)
  }

  async updateWebhook(id: string, input: Partial<WebhookCreateInput>): Promise<Webhook> {
    const res = await this.fetch(`/api/multitable/webhooks/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return this.parseJson(res)
  }

  async deleteWebhook(id: string): Promise<void> {
    const res = await this.fetch(`/api/multitable/webhooks/${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })
    return this.parseJson(res)
  }

  async getWebhookDeliveries(id: string): Promise<WebhookDelivery[]> {
    const res = await this.fetch(`/api/multitable/webhooks/${encodeURIComponent(id)}/deliveries`)
    const data = await this.parseJson<{ deliveries: WebhookDelivery[] }>(res)
    return data.deliveries ?? []
  }

  // --- DingTalk Group Destinations ---
  async listDingTalkGroups(sheetId?: string): Promise<DingTalkGroupDestination[]> {
    const res = await this.fetch(`/api/multitable/dingtalk-groups${qs(sheetId ? { sheetId } : {})}`)
    const data = await this.parseJson<{ destinations: DingTalkGroupDestination[] }>(res)
    return data.destinations ?? []
  }

  async createDingTalkGroup(input: DingTalkGroupDestinationInput): Promise<DingTalkGroupDestination> {
    const res = await this.fetch('/api/multitable/dingtalk-groups', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return this.parseJson(res)
  }

  async updateDingTalkGroup(id: string, input: Partial<Omit<DingTalkGroupDestinationInput, 'sheetId'>>, sheetId?: string): Promise<DingTalkGroupDestination> {
    const res = await this.fetch(`/api/multitable/dingtalk-groups/${encodeURIComponent(id)}${qs(sheetId ? { sheetId } : {})}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return this.parseJson(res)
  }

  async deleteDingTalkGroup(id: string, sheetId?: string): Promise<void> {
    const res = await this.fetch(`/api/multitable/dingtalk-groups/${encodeURIComponent(id)}${qs(sheetId ? { sheetId } : {})}`, {
      method: 'DELETE',
    })
    return this.parseJson(res)
  }

  async testDingTalkGroup(id: string, input?: { subject?: string; content?: string }, sheetId?: string): Promise<void> {
    const res = await this.fetch(`/api/multitable/dingtalk-groups/${encodeURIComponent(id)}/test-send${qs(sheetId ? { sheetId } : {})}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input ?? {}),
    })
    return this.parseJson(res)
  }

  async getDingTalkGroupDeliveries(id: string, sheetId?: string): Promise<DingTalkGroupDeliveryListItem[]> {
    const res = await this.fetch(`/api/multitable/dingtalk-groups/${encodeURIComponent(id)}/deliveries${qs(sheetId ? { sheetId } : {})}`)
    const data = await this.parseJson<{ deliveries: DingTalkGroupDeliveryListItem[] }>(res)
    return data.deliveries ?? []
  }

  /**
   * 客户反馈 2026-10-21 item 1: the rule editor's DingTalk person-recipient preflight. The server reads the
   * sender's own query and answers booleans per id (at most 200 ids per request; callers chunk).
   */
  async getDingTalkPersonRecipientStatus(
    sheetId: string,
    userIds: string[],
    options: { signal?: AbortSignal } = {},
  ): Promise<DingTalkPersonRecipientStatus[]> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations/dingtalk-person-recipient-status`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userIds }),
        // Review round 2: the editor abandons a hung lookup after a timeout.
        ...(options.signal ? { signal: options.signal } : {}),
      },
    )
    const data = await this.parseJson<{ items?: unknown }>(res)
    const items = Array.isArray(data?.items) ? data.items : []
    return items
      .filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
      .filter((item) => typeof item.userId === 'string')
      .map((item) => ({
        userId: item.userId as string,
        exists: item.exists === true,
        active: item.active === true,
        dingtalkLinked: item.dingtalkLinked === true,
      }))
  }

  // --- Automation V1: test / logs / stats ---
  async testAutomationRule(sheetId: string, ruleId: string): Promise<AutomationExecution> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations/${encodeURIComponent(ruleId)}/test`,
      { method: 'POST' },
    )
    return this.parseJson<AutomationExecution>(res)
  }

  // --- C1/S2 synthetic integration preview (default OFF; its own endpoint, never simulate/real_fire) ---

  /** Values-free catalog of fixed ids. Rejects (404 INTEGRATION_PREVIEW_DISABLED) while the switch is off. */
  async getAutomationIntegrationPreviewCatalog(sheetId: string): Promise<AutomationIntegrationPreviewCatalog> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations/integration-preview/catalog`,
      { cache: 'no-store' },
    )
    const data = await this.parseJson<{ catalog?: AutomationIntegrationPreviewCatalog }>(res)
    if (!data?.catalog) throw new Error('INTEGRATION_PREVIEW_CATALOG_UNAVAILABLE')
    return data.catalog
  }

  /** Manual synthetic preview. The body is exactly the three fixed ids; the result stays in caller memory. */
  async previewAutomationIntegration(
    sheetId: string,
    ruleId: string,
    request: AutomationIntegrationPreviewRequest,
    options: { signal?: AbortSignal } = {},
  ): Promise<AutomationIntegrationPreviewResult> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations/${encodeURIComponent(ruleId)}/integration-preview`,
      {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ planId: request.planId, fixtureId: request.fixtureId, mappingPresetId: request.mappingPresetId }),
        ...(options.signal ? { signal: options.signal } : {}),
      },
    )
    return this.parseJson<AutomationIntegrationPreviewResult>(res)
  }

  /** A REAL read of the rule's connection. The answer holds read values: keep it in component memory only. */
  async previewAutomationSteps(sheetId: string, ruleId: string, recordId: string | null, options: { signal?: AbortSignal } = {}): Promise<AutomationStepsPreviewResult> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations/${encodeURIComponent(ruleId)}/steps-preview`,
      {
        method: 'POST',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(recordId === null ? {} : { recordId }),
        ...(options.signal ? { signal: options.signal } : {}),
      },
    )
    return (await this.parseJson<{ preview: AutomationStepsPreviewResult }>(res)).preview
  }

  /** Writes what the preview offered, and nothing else: the server reads again and compares. */
  async confirmAutomationRowWriteBack(
    sheetId: string,
    ruleId: string,
    confirmation: RowWriteConfirmation,
  ): Promise<{ recordVersion: number }> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations/${encodeURIComponent(ruleId)}/steps-preview/write-back`,
      { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(confirmation) },
    )
    return (await this.parseJson<{ written: { recordVersion: number } }>(res)).written
  }

  async listRowFills(sheetId: string): Promise<RowFillRule[]> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/row-fills`, { cache: 'no-store' })
    return (await this.parseJson<{ rules: RowFillRule[] }>(res)).rules
  }

  async readRowFill(sheetId: string, ruleId: string, recordId: string, signal: AbortSignal): Promise<RowFillResult> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/row-fills/${encodeURIComponent(ruleId)}`,
      { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recordId }), signal },
    )
    return (await this.parseJson<{ fill: RowFillResult }>(res)).fill
  }

  async confirmRowFill(sheetId: string, ruleId: string, { recordId, recordVersion, digest }: RowWriteConfirmation): Promise<{ recordVersion: number }> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/row-fills/${encodeURIComponent(ruleId)}/confirm`,
      { method: 'POST', cache: 'no-store', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recordId, recordVersion, digest }) },
    )
    const result = await this.parseJson<{ ok: true; written: { recordVersion: number } }>(res)
    if (result?.ok !== true || typeof result.written?.recordVersion !== 'number') throw new Error('Missing row fill confirmation')
    return result.written
  }

  async getAutomationLogs(sheetId: string, ruleId: string, limit?: number): Promise<AutomationExecution[]> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations/${encodeURIComponent(ruleId)}/logs${qs({ limit })}`,
    )
    const data = await this.parseJson<{ executions: AutomationExecution[] }>(res)
    return Array.isArray(data?.executions) ? data.executions : []
  }

  async getAutomationStats(sheetId: string, ruleId: string): Promise<AutomationStats> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations/${encodeURIComponent(ruleId)}/stats`,
    )
    return this.parseJson<AutomationStats>(res)
  }

  // --- A2: read-only cross-rule runs API (admin-only; status emitted as C1 WorkflowJobStatus) ---
  async listAutomationRuns(filters?: {
    sheetId?: string
    ruleId?: string
    status?: string
    limit?: number
  }): Promise<AutomationRunView[]> {
    const res = await this.fetch(`/api/multitable/automation-executions${qs({ ...filters })}`)
    const data = await this.parseJson<{ executions: AutomationRunView[]; businessTimezone?: string }>(res)
    // 客户反馈 2026-09-24 #4c follow-up: the runs page loads no /context; adopt the zone the list carries.
    setBusinessTimezone(data?.businessTimezone)
    return Array.isArray(data?.executions) ? data.executions : []
  }

  async getAutomationRun(executionId: string): Promise<AutomationRunView> {
    const res = await this.fetch(
      `/api/multitable/automation-executions/${encodeURIComponent(executionId)}`,
    )
    return this.parseJson<AutomationRunView>(res)
  }

  /**
   * A6-2: resume a suspended execution (admin-only; re-runs the remaining actions' side effects).
   * The single-use `resumeToken` comes from the suspended step's C1 descriptor in the run detail.
   * `confirmSideEffects:true` is always sent (the UI confirm-gates this call). parseJson throws an
   * Error with `.code` (NOT_FOUND / ALREADY_RESUMED / RULE_CHANGED / RULE_MISSING_OR_DISABLED /
   * RECORD_GONE / SHEET_DELETED) so the caller can map it to an inline message rather than a generic toast.
   */
  async resumeAutomation(resumeToken: string): Promise<AutomationRunView> {
    const res = await this.fetch('/api/multitable/automation/resume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ resumeToken, confirmSideEffects: true }),
    })
    return this.parseJson<AutomationRunView>(res)
  }

  /**
   * A5: whole-execution retry (admin-only; RE-RUNS REAL SIDE EFFECTS — record writes / webhook /
   * email / DingTalk — using the CURRENT enabled rule + the ORIGINAL stored trigger event). Returns
   * the NEW execution (linked back via `rerunOfExecutionId`); the original execution row is never
   * mutated. `confirmSideEffects:true` is always sent — the UI confirm-gates this call (same
   * contract as resumeAutomation). parseJson throws an Error with `.code` (NOT_FOUND /
   * NOT_RETRYABLE / TEST_RUN_NOT_RETRYABLE / MISSING_TRIGGER_EVENT / RETRY_WINDOW_EXPIRED /
   * START_APPROVAL_ALREADY_CREATED / RULE_MISSING_OR_DISABLED / RULE_CHANGED /
   * RETRY_LEDGER_EVIDENCE_MISSING / SHEET_DELETED) so the caller can map it to an inline message.
   */
  async retryAutomationExecution(executionId: string): Promise<AutomationRunView> {
    const res = await this.fetch(
      `/api/multitable/automation-executions/${encodeURIComponent(executionId)}/retry`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ confirmSideEffects: true }),
      },
    )
    return this.parseJson<AutomationRunView>(res)
  }

  async getAutomationDingTalkPersonDeliveries(
    sheetId: string,
    ruleId: string,
    limit?: number,
    options: { status?: 'success' | 'failed' | 'skipped' | 'outcome_unknown' } = {},
  ): Promise<DingTalkPersonDelivery[]> {
    // Review round 2: `status` is filtered on the SERVER (before its LIMIT), not only in the viewer.
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations/${encodeURIComponent(ruleId)}/dingtalk-person-deliveries${qs({ limit, status: options.status })}`,
    )
    const data = await this.parseJson<{ deliveries: DingTalkPersonDelivery[] }>(res)
    return Array.isArray(data?.deliveries) ? data.deliveries : []
  }

  async getAutomationDingTalkGroupDeliveries(sheetId: string, ruleId: string, limit?: number): Promise<DingTalkGroupDelivery[]> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/automations/${encodeURIComponent(ruleId)}/dingtalk-group-deliveries${qs({ limit })}`,
    )
    const data = await this.parseJson<{ deliveries: DingTalkGroupDelivery[] }>(res)
    return Array.isArray(data?.deliveries) ? data.deliveries : []
  }

  // --- Charts ---
  async listCharts(sheetId: string): Promise<ChartConfig[]> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/charts`)
    const data = await this.parseJson<{ charts: Array<ChartConfig | ChartConfigWire> }>(res)
    return Array.isArray(data?.charts) ? data.charts.map(normalizeChartConfig) : []
  }

  async createChart(sheetId: string, input: ChartCreateInput): Promise<ChartConfig> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/charts`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(toChartCreateWire(input)),
    })
    return normalizeChartConfig(await this.parseJson<ChartConfig | ChartConfigWire>(res))
  }

  async updateChart(sheetId: string, chartId: string, input: Partial<ChartCreateInput>): Promise<ChartConfig> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/charts/${encodeURIComponent(chartId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(toChartUpdateWire(input)),
      },
    )
    return normalizeChartConfig(await this.parseJson<ChartConfig | ChartConfigWire>(res))
  }

  async deleteChart(sheetId: string, chartId: string): Promise<void> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/charts/${encodeURIComponent(chartId)}`,
      { method: 'DELETE' },
    )
    await this.parseJson(res)
  }

  async getChartData(sheetId: string, chartId: string, dashboardFilters?: DashboardFilter[]): Promise<ChartData> {
    // B4: an active dashboard-level filter rides on the query as URL-encoded JSON; omitted when empty
    // (= no constraint). The server AND-combines it with the chart's own filter and rejects a denied
    // filter field wholesale (it never reaches an unmasked scan).
    const qs = dashboardFilters && dashboardFilters.length > 0
      ? `?dashboardFilter=${encodeURIComponent(JSON.stringify(dashboardFilters))}`
      : ''
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/charts/${encodeURIComponent(chartId)}/data${qs}`,
    )
    return this.parseJson<ChartData>(res)
  }

  async previewChartData(sheetId: string, input: ChartCreateInput, dashboardFilters?: DashboardFilter[]): Promise<ChartData> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/charts/preview-data`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // B4: a metric card refetches through preview-data, so the dashboard filter rides on the body.
      body: JSON.stringify({
        ...toChartCreateWire(input),
        ...(dashboardFilters && dashboardFilters.length > 0 ? { dashboardFilter: dashboardFilters } : {}),
      }),
    })
    return this.parseJson<ChartData>(res)
  }

  // --- Dashboards ---
  async listDashboards(sheetId: string): Promise<Dashboard[]> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/dashboards`)
    const data = await this.parseJson<{ dashboards: Dashboard[] }>(res)
    return Array.isArray(data?.dashboards) ? data.dashboards : []
  }

  async createDashboard(sheetId: string, input: { name: string }): Promise<Dashboard> {
    const res = await this.fetch(`/api/multitable/sheets/${encodeURIComponent(sheetId)}/dashboards`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    })
    return this.parseJson<Dashboard>(res)
  }

  async updateDashboard(sheetId: string, dashboardId: string, input: DashboardUpdateInput): Promise<Dashboard> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/dashboards/${encodeURIComponent(dashboardId)}`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      },
    )
    return this.parseJson<Dashboard>(res)
  }

  async deleteDashboard(sheetId: string, dashboardId: string): Promise<void> {
    const res = await this.fetch(
      `/api/multitable/sheets/${encodeURIComponent(sheetId)}/dashboards/${encodeURIComponent(dashboardId)}`,
      { method: 'DELETE' },
    )
    await this.parseJson(res)
  }
}

/** Singleton client for production usage */
export const multitableClient = new MultitableApiClient()

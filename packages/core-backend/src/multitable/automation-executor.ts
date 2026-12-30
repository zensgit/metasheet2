import { DirectoryConnectionError } from '../directory/connection-disable'
/**
 * Automation Executor — V1
 * Core execution pipeline: evaluate conditions, run actions in sequence.
 */

import { randomUUID } from 'crypto'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { actingForSheet, isSheetInsideFence, sheetsInsideFence, type OrgBoundAccess } from '../org/object-org'
import { assertAutomationPatchReferences, assertLinkValueReferences } from './link-value-references'
import { assertPersonCells } from './person-cell-wall'
import { membershipAtHomeSql } from '../org/org-membership-at-home'
import { recordRecordRevision, recordVersionMarker } from './record-history-service'
import { assertMergeableWriteInTransaction } from './mergeable-write-probe'
import { mintOperation, sealOperation } from './operation-ledger'
import { branchChildStepKey, topLevelStepKey } from './automation-step-key'
import { deriveRuleActionSetFingerprint } from './automation-rule-fingerprint'
import {
  claimExecutionAction,
  isClassAExecutionClaimEnabled,
  type ExecutionLedgerKind,
} from './automation-execution-ledger'
import { deriveActionKey } from './automation-action-idempotency'
// R-69 1b-ii — run_integration_job: fenced heartbeat job lease, port registry, live authority, config vocabulary.
import {
  DEFAULT_JOB_LEASE_TTL_MS,
  JobLeaseLostError,
  anyAbortSignal,
  assertJobLeaseCurrent,
  claimJobLease,
  finalizeJobWithFencedOutcome,
  jobLeaseScopeKey,
  renewJobAndIntentLeases,
  startJobLeaseHeartbeat,
  type JobLeaseHeartbeatOptions,
} from './automation-job-lease'
import { continuesAfterFailure, isReadStepType, scopedSteps } from './automation-call-connection'
import { resolveStepCondition, runCallConnectionStep, runTransformRecordsStep, withCallConnectionOutputs } from './automation-call-connection-run'
import { matchBranch } from './automation-step-condition-values'
import { buildStepOutput, type StepOutput } from './automation-step-outputs'
import type { TransformRecordFn } from './automation-transform-records'
import { loadTransformRecord } from '../integration/transform-engine-loader'
import type { ConnectionCallPort } from '../core/connection-call-port'
import {
  isIntegrationAutomationRunActionEnabled,
  jobLeaseHolderId,
  parsePersistedRunIntegrationJobConfig,
  type NormalizedRunIntegrationJobConfig,
} from './automation-run-integration-job'
import { checkRunIntegrationJobRuleSheet } from './automation-run-integration-job-rule-sheet'
import {
  sanitizeIntegrationRunSummary,
  type IntegrationRunJob,
  type IntegrationRunPort,
  type IntegrationRunPrincipalUser,
  type IntegrationRunStatus,
  type IntegrationRunSummary,
} from '../core/integration-run-port'
// R-69 1c — Bridge 2: the per-job integration.run_finished summaries and their publish port.
import { isIntegrationAutomationRunEventEnabled, publishIntegrationRunFinished } from '../core/integration-run-events'
import { buildAutomationRunFinishedEvents } from './automation-run-finished-events'
import {
  buildIntegrationRunPrincipalContext,
  checkConnectionOwnerMembership,
  resolveIntegrationRunPrincipalOnTransaction,
  type IntegrationRunPrincipalResolution,
} from '../integration/automation-run-authority'
import {
  classifyFetchError,
  classifyOutboundResult,
  claimOutboundIntent,
  deriveOutboundTargetKey,
  isClassBOutboundEnabled,
  outboundLeaseForTimeout,
  outboundReasonClass,
  recordOutboundOutcome,
  type OutboundAttemptResult,
  type OutboundIntentIdentity,
  type OutboundOutcome,
  type OutboundSkipDecision,
} from './automation-outbound-intent'
import type { TransactionalQueryable } from './pg-transaction-guard'
import { Logger } from '../core/logger'
import { withAutomationEventId } from './automation-event-dedup'
import { enqueueRecordEventIfDurable, emitRecordEventIfLegacy } from './automation-producer-emit'
import { isDurableDeliveryEnabled } from './automation-durable-delivery'
import { produceAutomationEvent } from './automation-durable-activation'
import {
  extractExactLinkedRecordId,
  hasUnavailableFwbNumberMapping,
  isFwbWritebackEnabled,
  normalizeFwbMappings,
  normalizeFwbUpdateRecordLinkFieldId,
  parseFwbWriteMode,
  resolveRecordLinkTargetFromSchema,
} from './approval-fwb-activation'
import {
  executeWriteApprovalFormValues,
  resolveFwbRuntimeMappings,
  type FwbRecordWriteSeam,
} from './approval-fwb-write-action'
import {
  executeUpdateBoundRecord,
  type FwbUpdateSeam,
  type RecordLinkChecks,
} from './approval-fwb-record-link'
import type { FwbGateChecks } from './approval-fwb-permission-gates'
import {
  ensureRecordWriteAllowed,
  loadRecordPermissionScopeMap,
  loadSheetMemberUserIdSet,
  loadSheetPermissionScopeMap,
} from './permission-service'
// F9b: the ONE durable notification-write seam (shared with routes/multitable-button.ts).
import { insertRecordSubscriptionNotifications } from './record-subscription-service'
import {
  lockRecordLinkMultiTargetAuthorityPhasedOnQuery,
  resolveSheetCapabilitiesForUserOnQuery,
} from '../services/approval-record-link-txn-auth'
import { acquireRecordLinkRowAuthLockOnQuery } from '../services/approval-record-link-row-auth-lock'
import { redactString, redactValue } from './automation-log-redact'
import { checkWebhookTargetUrl, type SsrfLookupFn } from './webhook-ssrf-guard'
import { pinnedAddressFamily, pinnedHttpsFetch, type PinnedSendFn } from './webhook-pinned-fetch'
import {
  classifyWebhookFailure,
  classifyWebhookRefusal,
  isRefusedRedirectStatus,
  REDIRECT_NOT_ALLOWED,
  WEBHOOK_TARGET_REJECTED,
  webhookHostFamily,
  type WebhookFailureInput,
} from './webhook-refusal-class'
import { DINGTALK_PERSON_RECIPIENT_STATUS_SQL, readDingTalkRecipientsInOrg, resolveDingTalkPersonRecipientRows } from './dingtalk-person-recipient-status'
import { computeActionFingerprint } from './automation-suspension-service'
import type { ConditionBranchResumeCursor } from './automation-resume-cursor'
import { isRichLongTextProperty, normalizeJson, sanitizeRichLongText } from './field-codecs'
import { ensureRecordNotLocked } from './record-lock'
import { fenceWriterEntriesInOrder, isWriterFenceEnabled } from './canonical-sheet-fence'
import {
  assertFieldSchemaUnchangedAfterFence,
  loadFieldSchemaSnapshot,
  validateAutomationOptionValues,
} from './field-schema-fence-recheck'
import {
  assertRecordLinkDeleteFencePlanCurrent,
  prepareRecordLinkDeleteFencePlan,
} from './link-writer-fence'
import {
  assertTransactionalQuery,
  captureSideDoorInboundTombstones,
  insertSideDoorTrashRow,
  isSideDoorDeleteTrashEnabled,
  resolveSheetBaseIdForTrash,
} from './side-door-delete-trash'
import { keepPrincipals } from '../org/principal-wall'
import { assertSheetReferences, CrossOrgReferenceError } from '../org/reference-wall'
import { resolveCrossBaseWriteAuthority, type CrossBaseWriteAuthorityResult } from './cross-base-write-authority'
import {
  STOCK_PREP_OVERVIEW_AUTOMATION_REFUSAL,
  loadStockPreparationOverviewSheetIds,
} from './stock-preparation-overview-contract'
import { HUMAN_WRITE_LOCK_AUTOMATION_REFUSAL, findHumanWriteLockedFieldIds } from './human-write-lock'
import {
  assertPlmRowDeletable,
  loadPlmGuardFields,
  PLM_ROW_DELETE_AUTOMATION_REFUSAL,
  PlmRowDeleteRefusedError,
} from './plm-row-delete-guard'
import { publishMultitableSheetRealtime } from './realtime-publish'
import { MemoryRateLimitStore, type RateLimitStore } from '../middleware/rate-limiter'
import {
  DingTalkBusinessError,
  DingTalkRequestError,
  fetchDingTalkAppAccessToken,
  sendDingTalkInteractiveApprovalCard,
  isDingTalkOutcomeUnknown,
  sendDingTalkWorkNotification,
  sendDingTalkWorkNotificationActionCard,
} from '../integrations/dingtalk/client'
import { resolveDingTalkInteractiveCardStreamConfig } from '../integrations/dingtalk/interactive-card-stream'
import { readDingTalkMessageConfigFromRuntime } from '../integrations/dingtalk/work-notification-settings'
import { isDingTalkIntegrationScopedCredentialsEnabled } from '../integrations/dingtalk/integration-scoped-credentials-flag'
import {
  isApprovalCardAssigneeIntegrationActive,
  resolveApprovalCardLinkSecret,
  resolveApprovalCardLinkSecretForIntegration,
  resolveApprovalCardPublicAppUrl,
  resolveApprovalCardPublicAppUrlForIntegration,
} from '../integrations/dingtalk/approval-card-config'
import {
  insertDingTalkApprovalCardDelivery,
  markDingTalkApprovalCardDeliverySendFailed,
  markDingTalkApprovalCardDeliverySendOutcomeUnknown,
  markDingTalkApprovalCardDeliverySent,
} from '../integrations/dingtalk/approval-card-deliveries'
import { createHmac } from 'crypto'
import type { EventBus } from '../integration/events/event-bus'
import {
  buildDingTalkMarkdown,
  buildSignedDingTalkWebhookUrl,
  normalizeDingTalkRobotSecret,
  normalizeDingTalkRobotWebhookUrl,
  validateDingTalkRobotResponse,
} from '../integrations/dingtalk/robot'
import {
  decryptDingTalkDestinationSecret,
  decryptDingTalkDestinationWebhookUrl,
} from './dingtalk-group-destinations'
import type {
  AutomationAction,
  AutomationActionType,
  SendEmailConfig,
  SendDingTalkGroupMessageConfig,
  SendDingTalkPersonMessageConfig,
} from './automation-actions'
import type {
  AutomationConditionField,
  ConditionEvaluationOptions,
  ConditionGroup,
  ConditionUnreadableValueInfo,
} from './automation-conditions'
import { evaluateConditions, normalizeConditionFields } from './automation-conditions'
import type { AutomationTrigger } from './automation-triggers'
import type { Notification, NotificationResult, NotificationService } from '../types/plugin'
import {
  SEND_EMAIL_NOT_SENT_OUTCOME,
  SEND_EMAIL_OUTCOME_REASONS,
  mapSendEmailDeliveryOutcome,
} from '../services/notification-delivery-outcome'
import { WebhookService } from './webhook-service'

const logger = new Logger('AutomationExecutor')

// 客户反馈 2026-09-24 #4b — ONE values-free warning per rule when a stored cell or a condition value cannot be
// read as its field's type (a legacy free-text string in a date field, …). The condition then evaluates as
// unmatched instead of throwing. Bounded so a long-lived process never grows the registry without limit.
const UNREADABLE_CONDITION_VALUE_WARNED_RULES = new Set<string>()
const UNREADABLE_CONDITION_VALUE_WARN_CAP = 5_000

function warnUnreadableConditionValueOnce(ruleId: string, sheetId: string, info: ConditionUnreadableValueInfo): void {
  if (UNREADABLE_CONDITION_VALUE_WARNED_RULES.has(ruleId)) return
  if (UNREADABLE_CONDITION_VALUE_WARNED_RULES.size >= UNREADABLE_CONDITION_VALUE_WARN_CAP) {
    UNREADABLE_CONDITION_VALUE_WARNED_RULES.clear()
  }
  UNREADABLE_CONDITION_VALUE_WARNED_RULES.add(ruleId)
  logger.warn('Automation condition value could not be read as the field type; the condition evaluated as unmatched', {
    ruleId,
    sheetId,
    fieldId: info.fieldId,
    fieldType: info.fieldType,
    operator: info.operator,
    side: info.side,
  })
}

const DEFAULT_WEBHOOK_TIMEOUT_MS = 5_000
const DEFAULT_MAX_WEBHOOK_RETRIES = 2
// DingTalk group/person dispatch keeps its fixed timeout (unchanged by rank-6).
const WEBHOOK_TIMEOUT_MS = DEFAULT_WEBHOOK_TIMEOUT_MS

/**
 * send_webhook timeout, env-overridable via AUTOMATION_WEBHOOK_TIMEOUT_MS.
 * Bounded [1s, 30s]; a bad value falls back to the default (mirrors the
 * webhook-service delivery timeout posture).
 */
function webhookTimeoutMs(): number {
  const raw = process.env.AUTOMATION_WEBHOOK_TIMEOUT_MS
  if (raw === undefined) return DEFAULT_WEBHOOK_TIMEOUT_MS
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) return DEFAULT_WEBHOOK_TIMEOUT_MS
  return Math.min(Math.max(parsed, 1_000), 30_000)
}

/**
 * send_webhook bounded retry count, env-overridable via
 * AUTOMATION_WEBHOOK_MAX_RETRIES. Bounded [0, 5]; bad value → default.
 */
function maxWebhookRetries(): number {
  const raw = process.env.AUTOMATION_WEBHOOK_MAX_RETRIES
  if (raw === undefined) return DEFAULT_MAX_WEBHOOK_RETRIES
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 0) return DEFAULT_MAX_WEBHOOK_RETRIES
  return Math.min(parsed, 5)
}
const DINGTALK_PERSON_BATCH_SIZE = 100
const DINGTALK_FAILURE_ALERT_CONTENT_LIMIT = 1_000
const DINGTALK_DESTINATIONS_NOT_FOUND = 'DingTalk destinations not found: '
// DingTalk group/person message limits: robot markdown title tops out around
// 128 chars and markdown body around 20000 chars upstream. A rendered
// template that exceeds either would otherwise be rejected (or silently
// mangled) by DingTalk outright; truncate with an ellipsis so delivery still
// goes through instead of failing on oversized input.
const DINGTALK_MESSAGE_TITLE_MAX_LENGTH = 128
const DINGTALK_MESSAGE_BODY_MAX_LENGTH = 20_000
const SAFE_PARALLEL_BRANCH_KEY = /^[A-Za-z0-9_-]{1,64}$/
const MAX_PARALLEL_BRANCHES = 10
const MAX_PARALLEL_BRANCH_ACTIONS = 20
const PARALLEL_BRANCH_RUNTIME_ACTION_TYPES = new Set<AutomationActionType>(['update_record', 'send_notification'])

type RuntimeParallelBranch = {
  key: string
  label?: string
  actions: AutomationAction[]
}

/**
 * S3 fix round 1 (R4): the automation actions that WRITE a record (or its lock / form-write-back columns).
 * Every one of them is refused on the stock-preparation project overview before any write — see
 * `AutomationExecutor.refuseRecordActionOnStockPrepOverview`.
 */
const STOCK_PREP_OVERVIEW_GUARDED_ACTIONS: ReadonlySet<AutomationActionType> = new Set<AutomationActionType>([
  'update_record',
  'create_record',
  'delete_record',
  'lock_record',
  'write_approval_form_values',
])

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function readJsonSafely(response: Response): Promise<unknown> {
  return response.json().catch(() => null)
}

export function lookupTemplateValue(path: string, data: Record<string, unknown>): unknown {
  const segments = path.split('.').filter(Boolean)
  let current: unknown = data
  for (const segment of segments) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return current
}

export function renderTemplateValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  try {
    return JSON.stringify(value)
  } catch {
    return ''
  }
}

export function renderAutomationTemplate(template: string, data: Record<string, unknown>): string {
  return template.replace(/\{\{\s*([\w.]+)\s*\}\}/g, (_match, key: string) =>
    renderTemplateValue(lookupTemplateValue(key, data)),
  )
}

function validateParallelBranchRuntimeConfig(config: unknown): { branches: RuntimeParallelBranch[] } | { error: string } {
  if (!isPlainRecord(config)) {
    return { error: 'parallel_branch config must be an object' }
  }
  if (config.joinMode !== 'all') {
    return { error: 'parallel_branch requires joinMode all and non-empty branches' }
  }
  if (!Array.isArray(config.branches) || config.branches.length === 0) {
    return { error: 'parallel_branch requires joinMode all and non-empty branches' }
  }
  if (config.branches.length > MAX_PARALLEL_BRANCHES) {
    return { error: `parallel_branch.branches exceeds max ${MAX_PARALLEL_BRANCHES}` }
  }

  const seen = new Set<string>()
  const branches: RuntimeParallelBranch[] = []
  let totalActions = 0
  for (const [branchIndex, branch] of config.branches.entries()) {
    const branchPath = `parallel_branch.branches[${branchIndex}]`
    if (!isPlainRecord(branch)) {
      return { error: `${branchPath} must be an object` }
    }
    if (typeof branch.key !== 'string' || !SAFE_PARALLEL_BRANCH_KEY.test(branch.key)) {
      return { error: `${branchPath}.key must be a safe non-empty string` }
    }
    if (seen.has(branch.key)) {
      return { error: `${branchPath}.key must be unique` }
    }
    seen.add(branch.key)
    if (branch.label !== undefined && typeof branch.label !== 'string') {
      return { error: `${branchPath}.label must be a string` }
    }
    const label = typeof branch.label === 'string' ? branch.label : undefined
    if (!Array.isArray(branch.actions) || branch.actions.length === 0) {
      return { error: `${branchPath}.actions must be a non-empty array` }
    }
    totalActions += branch.actions.length
    if (totalActions > MAX_PARALLEL_BRANCH_ACTIONS) {
      return { error: `parallel_branch.branches total actions exceeds max ${MAX_PARALLEL_BRANCH_ACTIONS}` }
    }

    const actions: AutomationAction[] = []
    for (const [actionIndex, branchAction] of branch.actions.entries()) {
      const actionPath = `${branchPath}.actions[${actionIndex}]`
      if (!isPlainRecord(branchAction) || typeof branchAction.type !== 'string') {
        return { error: `${actionPath}.type is invalid` }
      }
      if (!PARALLEL_BRANCH_RUNTIME_ACTION_TYPES.has(branchAction.type as AutomationActionType)) {
        return { error: `${branchPath}.actions cannot contain ${branchAction.type} in A6-3-4` }
      }
      actions.push({
        type: branchAction.type as AutomationActionType,
        config: isPlainRecord(branchAction.config) ? branchAction.config : {},
      })
    }

    branches.push({
      key: branch.key,
      ...(label ? { label } : {}),
      actions,
    })
  }

  return { branches }
}

function normalizeUserIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return Array.from(new Set(
    value
      .map((entry) => (typeof entry === 'string' ? entry.trim() : ''))
      .filter(Boolean),
  ))
}

function normalizeIdScalar(value: unknown, objectKeys: string[]): string[] {
  if (typeof value === 'string') {
    return value
      .split(/[\n,]+/)
      .map((entry) => entry.trim())
      .filter(Boolean)
  }
  if (typeof value === 'number' && Number.isFinite(value)) {
    return [String(value)]
  }
  if (typeof value === 'object' && value && !Array.isArray(value)) {
    const record = value as Record<string, unknown>
    for (const key of objectKeys) {
      const candidate = record[key]
      if (typeof candidate === 'string' && candidate.trim()) return [candidate.trim()]
      if (typeof candidate === 'number' && Number.isFinite(candidate)) return [String(candidate)]
    }
  }
  return []
}

function normalizeUserIdScalar(value: unknown): string[] {
  return normalizeIdScalar(value, ['localUserId', 'userId', 'id', 'value'])
}

function normalizeMemberGroupIdScalar(value: unknown): string[] {
  return normalizeIdScalar(value, ['memberGroupId', 'groupId', 'subjectId', 'id', 'value'])
}

function normalizeGroupDestinationIdScalar(value: unknown): string[] {
  return normalizeIdScalar(value, ['destinationId', 'groupDestinationId', 'id', 'value'])
}

function normalizeUserIdsFromUnknown(value: unknown): string[] {
  if (Array.isArray(value)) {
    return Array.from(new Set(
      value.flatMap((entry) => normalizeUserIdsFromUnknown(entry)),
    ))
  }
  return normalizeUserIdScalar(value)
}

function normalizeMemberGroupIdsFromUnknown(value: unknown): string[] {
  if (Array.isArray(value)) {
    return Array.from(new Set(
      value.flatMap((entry) => normalizeMemberGroupIdsFromUnknown(entry)),
    ))
  }
  return normalizeMemberGroupIdScalar(value)
}

function normalizeGroupDestinationIdsFromUnknown(value: unknown): string[] {
  if (Array.isArray(value)) {
    return Array.from(new Set(
      value.flatMap((entry) => normalizeGroupDestinationIdsFromUnknown(entry)),
    ))
  }
  return normalizeGroupDestinationIdScalar(value)
}

function normalizeRecipientFieldPath(value: unknown): string {
  if (typeof value !== 'string') return ''
  const trimmed = value.trim()
  if (!trimmed) return ''
  return trimmed.replace(/^record\./, '')
}

function normalizeRecipientFieldPaths(primary: unknown, additional: unknown): string[] {
  const values = [
    primary,
    ...(Array.isArray(additional) ? additional : [additional]),
  ]

  return Array.from(new Set(
    values
      .flatMap((value) => {
        if (typeof value !== 'string') return []
        return value
          .split(/[\n,]+/)
          .map((entry) => normalizeRecipientFieldPath(entry))
          .filter(Boolean)
      }),
  ))
}

function resolveRecipientUserIdsFromRecord(recordData: Record<string, unknown>, fieldPaths: unknown[]): string[] {
  return Array.from(new Set(
    fieldPaths.flatMap((fieldPath) => {
      const normalizedPath = normalizeRecipientFieldPath(fieldPath)
      if (!normalizedPath) return []
      return normalizeUserIdsFromUnknown(lookupTemplateValue(normalizedPath, recordData))
    }),
  ))
}

function resolveRecipientMemberGroupIdsFromRecord(recordData: Record<string, unknown>, fieldPaths: unknown[]): string[] {
  return Array.from(new Set(
    fieldPaths.flatMap((fieldPath) => {
      const normalizedPath = normalizeRecipientFieldPath(fieldPath)
      if (!normalizedPath) return []
      return normalizeMemberGroupIdsFromUnknown(lookupTemplateValue(normalizedPath, recordData))
    }),
  ))
}

function resolveGroupDestinationIdsFromRecord(recordData: Record<string, unknown>, fieldPaths: unknown[]): string[] {
  return Array.from(new Set(
    fieldPaths.flatMap((fieldPath) => {
      const normalizedPath = normalizeRecipientFieldPath(fieldPath)
      if (!normalizedPath) return []
      return normalizeGroupDestinationIdsFromUnknown(lookupTemplateValue(normalizedPath, recordData))
    }),
  ))
}

function chunkItems<T>(items: T[], size: number): T[][] {
  if (items.length === 0) return []
  const chunks: T[][] = []
  for (let index = 0; index < items.length; index += size) {
    chunks.push(items.slice(index, index + size))
  }
  return chunks
}

function stringifyResponseBody(payload: unknown, fallback: string | null = null): string | null {
  if (payload === null || payload === undefined) return fallback
  try {
    return JSON.stringify(payload)
  } catch {
    return fallback
  }
}

export function truncateDingTalkMessageText(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value
  if (maxLength <= 1) return value.slice(0, maxLength)
  return `${value.slice(0, maxLength - 1)}…`
}

/**
 * Assemble the message body + its 快捷入口 link block within DingTalk's body limit.
 * The link block is the actionable part of the message, so it gets its budget first
 * and the rendered body absorbs the truncation — truncating the assembled string
 * instead would silently drop the links whenever a template body ran long.
 */
export function composeDingTalkBodyWithLinks(renderedBody: string, linkLines: string[]): string {
  const linkSection = linkLines.length > 0 ? ['**快捷入口**', ...linkLines].join('\n') : ''
  const separatorLength = linkSection && renderedBody ? 2 : 0
  const bodyBudget = Math.max(0, DINGTALK_MESSAGE_BODY_MAX_LENGTH - linkSection.length - separatorLength)
  return [truncateDingTalkMessageText(renderedBody, bodyBudget), linkSection]
    .filter(Boolean)
    .join('\n\n')
}

function redactDingTalkFailureAlertText(value: unknown): string {
  // Delegate to the shared automation-log redactor (single source of truth —
  // covers Bearer/JWT/SEC/access_token/DingTalk-robot-webhook and more); keep
  // only the DingTalk alert-specific length cap here.
  return redactString(value).slice(0, DINGTALK_FAILURE_ALERT_CONTENT_LIMIT)
}

function mergeFailureAlertOutput(
  output: unknown,
  failureAlert: Record<string, unknown>,
): Record<string, unknown> {
  const base = output && typeof output === 'object' && !Array.isArray(output)
    ? output as Record<string, unknown>
    : {}
  return {
    ...base,
    failureAlert,
  }
}

function parseViewConfig(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw) as unknown
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
        ? parsed as Record<string, unknown>
        : null
    } catch {
      return null
    }
  }
  return typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null
}

function parsePublicFormExpiryMs(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (value instanceof Date) return value.getTime()
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  if (/^\d+$/.test(trimmed)) {
    const numeric = Number(trimmed)
    return Number.isFinite(numeric) ? numeric : null
  }
  const parsed = Date.parse(trimmed)
  return Number.isFinite(parsed) ? parsed : null
}

function resolveAutomationAppBaseUrl(): string | null {
  const raw = process.env.PUBLIC_APP_URL?.trim() || process.env.APP_BASE_URL?.trim() || ''
  if (!raw) return null
  return raw.endsWith('/') ? raw : `${raw}/`
}

function buildAppLink(baseUrl: string, path: string, search?: Record<string, string>): string {
  const url = new URL(path.replace(/^\//, ''), baseUrl)
  for (const [key, value] of Object.entries(search ?? {})) {
    url.searchParams.set(key, value)
  }
  return url.toString()
}

function normalizePublicFormAccessMode(value: unknown): 'public' | 'dingtalk' | 'dingtalk_granted' {
  return value === 'dingtalk' || value === 'dingtalk_granted' ? value : 'public'
}

function countStringIds(value: unknown): number {
  if (!Array.isArray(value)) return 0
  return new Set(
    value
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter(Boolean),
  ).size
}

function describeLocalAllowlistCount(userCount: number, memberGroupCount: number): string {
  const parts: string[] = []
  if (userCount > 0) parts.push(`${userCount} 个本地用户`)
  if (memberGroupCount > 0) parts.push(`${memberGroupCount} 个本地成员组`)
  return parts.join('、')
}

function describeDingTalkPublicFormRuntimeLines(publicForm: Record<string, unknown>): string[] {
  const accessMode = normalizePublicFormAccessMode(publicForm.accessMode)
  if (accessMode === 'public') {
    return ['- 表单访问：任何获得链接的人可填写']
  }

  const userCount = countStringIds(publicForm.allowedUserIds)
  const memberGroupCount = countStringIds(publicForm.allowedMemberGroupIds)
  const modeLabel = accessMode === 'dingtalk_granted'
    ? '钉钉登录 + 本地授权'
    : '钉钉登录 + 绑定本地用户'
  if (userCount === 0 && memberGroupCount === 0) {
    const audience = accessMode === 'dingtalk_granted'
      ? '所有已授权钉钉的本地用户可填写'
      : '所有已绑定钉钉的本地用户可填写'
    return [
      `- 表单访问：${modeLabel}`,
      `- 允许范围：${audience}`,
    ]
  }

  return [
    `- 表单访问：${modeLabel}`,
    `- 允许范围：${describeLocalAllowlistCount(userCount, memberGroupCount)}通过钉钉校验后可填写`,
  ]
}

function describeDingTalkInternalViewRuntimeLines(): string[] {
  return ['- 处理权限：需登录系统并具备该表格/视图访问权限']
}

async function recordDingTalkGroupDelivery(
  queryFn: AutomationDeps['queryFn'],
  input: {
    destinationId: string
    sourceType: 'automation' | 'manual_test'
    subject: string
    content: string
    success: boolean
    httpStatus?: number | null
    responseBody?: string | null
    errorMessage?: string | null
    automationRuleId?: string | null
    recordId?: string | null
    initiatedBy?: string | null
  },
): Promise<void> {
  await queryFn(
    `INSERT INTO dingtalk_group_deliveries (
       id, destination_id, source_type, subject, content, success,
       http_status, response_body, error_message, automation_rule_id,
       record_id, initiated_by, delivered_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6,
       $7, $8, $9, $10,
       $11, $12, $13
     )`,
    [
      randomUUID(),
      input.destinationId,
      input.sourceType,
      input.subject,
      input.content,
      input.success,
      input.httpStatus ?? null,
      input.responseBody ?? null,
      input.errorMessage ?? null,
      input.automationRuleId ?? null,
      input.recordId ?? null,
      input.initiatedBy ?? null,
      input.success ? new Date().toISOString() : null,
    ],
  )
}

async function recordDingTalkGroupDeliverySafely(
  queryFn: AutomationDeps['queryFn'],
  input: Parameters<typeof recordDingTalkGroupDelivery>[1],
): Promise<void> {
  try {
    await recordDingTalkGroupDelivery(queryFn, input)
  } catch (error) {
    logger.warn('Failed to persist DingTalk group delivery history', {
      error: error instanceof Error ? error.message : String(error),
      destinationId: input.destinationId,
      sourceType: input.sourceType,
    })
  }
}

async function recordDingTalkPersonDelivery(
  queryFn: AutomationDeps['queryFn'],
  input: {
    localUserId: string
    dingtalkUserId?: string | null
    sourceType: 'automation'
    subject: string
    content: string
    success: boolean
    /** `outcome_unknown` (PR #4046 Phase B): send threw with the transport's outcome-unknown marker — maybe delivered, never auto-resent. */
    status?: 'success' | 'failed' | 'skipped' | 'outcome_unknown'
    httpStatus?: number | null
    responseBody?: string | null
    errorMessage?: string | null
    automationRuleId?: string | null
    recordId?: string | null
    initiatedBy?: string | null
    /** The organization the message goes out for. Named in strict mode only. */
    orgId: string | undefined
  },
): Promise<void> {
  const strict = isMultiOrgStrict()
  await queryFn(
    `INSERT INTO dingtalk_person_deliveries (
       id, local_user_id, dingtalk_user_id, source_type, subject, content, success,
       status, http_status, response_body, error_message, automation_rule_id,
       record_id, initiated_by, delivered_at${strict ? ', org_id' : ''}
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7,
       $8, $9, $10, $11, $12,
       $13, $14, $15${strict ? ', $16' : ''}
     )`,
    [
      randomUUID(),
      input.localUserId,
      input.dingtalkUserId ?? null,
      input.sourceType,
      input.subject,
      input.content,
      input.success,
      input.status ?? (input.success ? 'success' : 'failed'),
      input.httpStatus ?? null,
      input.responseBody ?? null,
      input.errorMessage ?? null,
      input.automationRuleId ?? null,
      input.recordId ?? null,
      input.initiatedBy ?? null,
      input.success ? new Date().toISOString() : null,
      ...(strict ? [input.orgId ?? null] : []),
    ],
  )
}

async function recordDingTalkPersonDeliverySafely(
  queryFn: AutomationDeps['queryFn'],
  input: Parameters<typeof recordDingTalkPersonDelivery>[1],
): Promise<void> {
  try {
    await recordDingTalkPersonDelivery(queryFn, input)
  } catch (error) {
    logger.warn('Failed to persist DingTalk person delivery history', {
      error: error instanceof Error ? error.message : String(error),
      localUserId: input.localUserId,
      sourceType: input.sourceType,
    })
  }
}

// ── Types ─────────────────────────────────────────────────────────────────

export interface AutomationRule {
  id: string
  name: string
  sheetId: string
  trigger: AutomationTrigger
  conditions?: ConditionGroup
  actions: AutomationAction[]
  enabled: boolean
  createdBy: string
  createdAt: string
  updatedAt?: string
  /** A6-1 opt-in: 'workflow_job_v1' persists one job per action; undefined/'legacy' = no jobs. */
  executionMode?: string
}

/**
 * A6-1 per-action job lifecycle hooks. The job-persisting path supplies these so
 * one C1 job row is written around each action; the legacy path passes none → no jobs.
 *
 * Fail-closed contract: these run OUTSIDE the inner per-action try/catch, so a thrown
 * hook propagates to execute()'s outer catch and fails the EXECUTION (opt-in durable
 * provenance), instead of being swallowed into a failed STEP result.
 */
export interface ActionJobLifecycle {
  /** Before any condition/action side effects — persist a visible parent execution row. */
  onExecutionStarted?(execution: AutomationExecution): Promise<void>
  /** Before the action's side effect runs — create the job as `running` (observable on crash). */
  onStart(stepIndex: number, action: AutomationAction, meta?: ActionJobLifecycleMeta): Promise<void>
  /** After the action settled — update the job to resolved/failed. */
  onSettled(stepIndex: number, action: AutomationAction, result: AutomationStepResult, meta?: ActionJobLifecycleMeta): Promise<void>
  /** A fail-stop-skipped action — record a terminal `skipped` job. */
  onSkipped(stepIndex: number, action: AutomationAction, meta?: ActionJobLifecycleMeta): Promise<void>
  /**
   * A6-2: a `wait_for_callback` step in an opted-in rule — persist the suspension row
   * + a `suspended` C1 job, then the executor STOPS (the tail runs on admin resume).
   * Optional: legacy rules supply no lifecycle, so a legacy `wait_for_callback` fails closed (D7).
   */
  onSuspend?(stepIndex: number, action: AutomationAction): Promise<void>
  /**
   * A6-3-3: a `wait_for_callback` inside the SELECTED `condition_branch` — persist the
   * branch suspension row + a `suspended` branch-child C1 job (via the resume cursor),
   * then the executor STOPS. The branch tail + top-level tail run on admin resume.
   * Optional: absent → branch-local wait fails closed.
   */
  onSuspendBranch?(cursor: ConditionBranchResumeCursor, action: AutomationAction): Promise<void>
  /**
   * W6-1: `start_approval` in an opted-in rule — create one approval, persist the
   * approval bridge + a `suspended` C1 job, then STOP. Completion resumes from W5.
   */
  onStartApproval?(
    stepIndex: number,
    action: AutomationAction,
    context: ExecutionContext,
  ): Promise<{ suspended: boolean; result?: AutomationStepResult }>
}

export interface ActionJobLifecycleMeta {
  /** Stable C1 step key. Defaults to the top-level step index. */
  stepKey?: string
  /** Deterministic job id. Defaults to `${executionId}:job:${stepIndex}`. */
  jobId?: string
  /** Explicit graph edge. Defaults to the previous top-level job. */
  upstreamJobId?: string | null
}

/** Builds the per-execution job lifecycle once the executionId is known (service-supplied for opt-in rules). */
export type ActionJobLifecycleFactory = (executionId: string) => ActionJobLifecycle

/** Snapshot schema version stamped on every execution row (A1 run-governance). */
export const AUTOMATION_EXECUTION_SCHEMA_VERSION = 1

export interface AutomationExecution {
  id: string
  ruleId: string
  triggeredBy: string
  triggeredAt: string
  status: 'running' | 'success' | 'failed' | 'skipped'
  steps: AutomationStepResult[]
  error?: string
  duration?: number
  // ── A1 run-governance snapshot (persisted; secret-shaped values redacted at write) ──
  /** Sheet the rule belongs to. */
  sheetId?: string
  /** The triggering event captured at execution time. */
  triggerEvent?: unknown
  /** The rule as it was at execution time (diagnosis / future retry source). */
  ruleSnapshot?: AutomationRule
  /**
   * #4196 §4: the §2.1 action-set fingerprint over the RAW config, captured at execution time. A retry
   * compares the current rule's fingerprint to THIS to refuse a config-changed rule (409 RULE_CHANGED). NOT
   * re-derived from ruleSnapshot (which is redacted → would diverge from the raw Class-A claim identity); a
   * values-free sha256, safe to persist un-redacted.
   */
  ruleActionFingerprint?: string
  /** When the execution finished (cleaner provenance anchor than duration alone). */
  finishedAt?: string
  /** Forward-compat tag for the snapshot shape. */
  schemaVersion?: number
  /** #4196 Q2/Q6 response marker: business dispatch was suppressed for this manual test run. */
  dryRun?: boolean
  // ── A5 retry provenance (set by AutomationService.retryExecution; plain ids, not redacted) ──
  /** The original execution id this run re-ran (only on a retry-created execution). */
  rerunOfExecutionId?: string
  /** The admin user id that initiated the retry (only on a retry-created execution). */
  initiatedBy?: string
}

export interface AutomationStepResult {
  actionType: AutomationActionType
  status: 'success' | 'failed' | 'skipped'
  /** Test-run simulation marker: this step was planned but no business dispatch occurred. */
  simulated?: boolean
  output?: unknown
  error?: string
  durationMs?: number
  /**
   * #4196 Class-A at-most-once marker. Set true ONLY when a Class-A action was SKIPPED because its
   * (rootExecutionId, actionKey) claim was already held by a prior apply — i.e. a retry/replay hit a
   * duplicate. The step still reports `status:'success'` so the execution proceeds, but NO mutation,
   * NO revision, and NO downstream effect ran. Distinguishable so callers/tests can assert the skip.
   */
  alreadyApplied?: boolean
}

export type AutomationDispatchMode = 'live' | 'simulate'

/**
 * F9: a send_notification with no recipients FAILS EXPLICITLY — it is never defaulted to the rule
 * creator (that would be a delivery decision made on the author's behalf, and it would fork from the
 * button route's NO_RECIPIENTS hard line in routes/multitable-button.ts). The text is the operator's
 * next action, not an engine term, because the manager renders step.error verbatim in the test-run
 * banner. The NO_RECIPIENTS token keeps it greppable/machine-matchable across both surfaces.
 */
export const AUTOMATION_NO_RECIPIENTS_ERROR = '该规则未配置通知接收人，请在编辑器中补充（NO_RECIPIENTS）'

/**
 * F9b: a rule-side send_notification whose recipients are not ALL inside the selectable-people roster
 * fails the WHOLE step — the same hard line the button route draws with RECIPIENT_NOT_AUTHORIZED, so one
 * recipient policy governs both surfaces. Never a partial delivery, never a durable row, never an emit.
 * Values-free on purpose (a count, never the ids) because the manager renders step.error verbatim.
 *
 * WHAT THAT ROSTER ACTUALLY IS (stated exactly, no wider claim): `loadSheetMemberUserIdSet`
 * (multitable/permission-service.ts:611) delegates to `listSheetPermissionCandidates` (:416), whose USER
 * branch LEFT JOINs `spreadsheet_permissions` (:440) for the access-level LABEL only — the filter that
 * survives (:594) keeps every ACTIVE user holding a GLOBAL `multitable:read`/`multitable:write` grant.
 * So this control means “a selectable person on this platform”; it is NOT “granted on THIS sheet” and NOT
 * a tenant boundary. That width is inherited ON PURPOSE from the button route (one resolver, zero drift);
 * narrowing it to per-sheet grants is a both-surfaces change and is deliberately out of this slice.
 */
export const AUTOMATION_RECIPIENT_NOT_AUTHORIZED_ERROR =
  '通知接收人不在可选人员范围内，请在编辑器中改选（RECIPIENT_NOT_AUTHORIZED）'

/**
 * F9b fail-closed sink: every PRODUCTION AutomationExecutor construction injects `deps.queryFn`
 * (multitable/automation-service.ts:1067 and both routes/multitable-button.ts constructions), so a
 * missing sink is a wiring bug — the step fails instead of silently degrading back to the
 * eventBus-only phantom notification this slice exists to close.
 */
export const AUTOMATION_NOTIFICATION_SINK_UNAVAILABLE_ERROR =
  '通知无法落库：notification sink unavailable（NOTIFICATION_SINK_UNAVAILABLE）'

/**
 * F9b r2 (refutation A, minor «错误文案错标»): reading the roster and writing the rows are two stages.
 * In r1 the roster read sat INSIDE the write try/catch, so an unreadable roster was reported as
 * “send_notification durable write failed: <driver text>” — the wrong stage, and the only path that
 * pushed a driver string into `step.error` for a READ. Both stages stay fail-closed (no roster ⇒ no
 * delivery, ever); r2 only makes the reported stage true and keeps this one values-free.
 */
export const AUTOMATION_NOTIFICATION_ROSTER_UNAVAILABLE_ERROR =
  '通知接收人名册暂时读不到，未发送通知，请稍后重试（ROSTER_UNAVAILABLE）'

/**
 * F9b r2: the ONE recipient shaping for this action — trim + dedupe, byte-for-byte the button route's
 * shaping (routes/multitable-button.ts:224-228). Applied ONCE and reused by the membership gate, the
 * durable write, the emitted payload AND the dry-run preflight, so all four speak about the SAME list
 * (a duplicate id must never become two notification rows for one person).
 *
 * F9c: EXPORTED (was module-private) so the rule SAVE gate (automation-service.ts
 * `assertNotificationRecipientsAtSave`) shapes recipients with THIS function instead of a second
 * copy — save-time and run-time must never disagree about what ' u1 ' or a repeated id means.
 * Nothing on the execution path changed.
 */
export function normalizeNotificationRecipients(userIds: unknown): string[] {
  return Array.from(new Set(
    (Array.isArray(userIds) ? userIds : [])
      .filter((entry): entry is string => typeof entry === 'string')
      .map((entry) => entry.trim())
      .filter(Boolean),
  ))
}

/**
 * F9b r2: outcome of the recipient membership gate — shared by the live path and the dry-run preflight.
 * A single shape (not a discriminated union) because this package compiles with `strict:false`, where a
 * boolean discriminant does not narrow.
 */
interface NotificationRecipientGate {
  /** TRUE only when EVERY recipient is inside the roster; both failure modes report false. */
  ok: boolean
  /** Values-free operator text; set only when `ok` is false. */
  error?: string
  /** Count of refused recipients (all of them when the roster itself was unreadable). */
  rejected?: number
  /** The recipients to write to: in strict mode without those who are no active member of the sheet's organization. */
  recipients?: string[]
}

/**
 * What a notification step says about the recipients it left out, in the keys of the DingTalk person step, so that the
 * run view shows them. Somebody unknown and somebody of another organization are not told apart.
 */
function skippedRecipientsOutput(skipped: number): Record<string, unknown> {
  return skipped === 0 ? {} : {
    skippedRecipientCount: skipped,
    skippedReasonCounts: { notLinked: 0, inactive: 0, notFound: skipped },
  }
}

function simulationDisposition(actionType: AutomationActionType): 'execute' | 'simulate' {
  switch (actionType) {
    case 'condition_branch':
    case 'parallel_branch':
    case 'record_click':
      return 'execute'
    case 'update_record':
    case 'create_record':
    case 'delete_record':
    case 'send_webhook':
    case 'send_notification':
    case 'send_email':
    case 'send_dingtalk_group_message':
    case 'send_dingtalk_person_message':
    case 'send_dingtalk_approval_card':
    case 'lock_record':
    case 'wait_for_callback':
    case 'start_approval':
    case 'write_approval_form_values':
    case 'run_integration_job': // R-69 1b-ii: a test run must never reach the integration port (no PLM read from a test run)
    case 'call_connection': // a test run never reads an external system
    case 'transform_records': // so a transform has no rows to turn
      return 'simulate'
  }

  const unreachable: never = actionType
  return unreachable
}

function nonBlankConfigString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined
}

function simulatedClassAPlan(
  action: AutomationAction,
  context: ExecutionContext,
): AutomationStepResult | null {
  const config = action.config
  const targetBaseId = nonBlankConfigString(config.targetBaseId)
  const configuredSheetId = nonBlankConfigString(config.targetSheetId)
  const configuredRecordId = nonBlankConfigString(config.targetRecordId)
  const crossBaseTarget = (): { baseId: string; sheetId: string; recordId: string } | AutomationStepResult => {
    if (!configuredSheetId || !configuredRecordId) {
      return {
        actionType: action.type,
        status: 'failed',
        error: `Cross-base ${action.type} requires targetBaseId + targetSheetId + targetRecordId`,
        durationMs: 0,
      }
    }
    return { baseId: targetBaseId as string, sheetId: configuredSheetId, recordId: configuredRecordId }
  }

  let target: { baseId?: string; sheetId: string; recordId?: string }
  let payload: unknown
  switch (action.type) {
    case 'update_record': {
      const fields = isPlainRecord(config.fields) ? config.fields : null
      if (!fields || Object.keys(fields).length === 0) {
        return { actionType: action.type, status: 'failed', error: 'No fields specified', durationMs: 0 }
      }
      if (targetBaseId) {
        const resolved = crossBaseTarget()
        if ('actionType' in resolved) return resolved
        target = resolved
      } else {
        target = { sheetId: context.sheetId, recordId: context.recordId }
      }
      payload = fields
      break
    }
    case 'create_record':
      target = {
        ...(targetBaseId ? { baseId: targetBaseId } : {}),
        sheetId: nonBlankConfigString(config.sheetId) ?? context.sheetId,
      }
      payload = isPlainRecord(config.data) ? config.data : {}
      break
    case 'delete_record':
    case 'lock_record': {
      if (targetBaseId) {
        const resolved = crossBaseTarget()
        if ('actionType' in resolved) return resolved
        target = resolved
      } else {
        target = { sheetId: context.sheetId, recordId: context.recordId }
      }
      if (action.type === 'lock_record') payload = { locked: config.locked !== false }
      break
    }
    default:
      return null
  }

  return {
    actionType: action.type,
    status: 'success',
    simulated: true,
    output: {
      dryRun: true,
      dispatched: false,
      plan: {
        target,
        ...(payload === undefined ? {} : { payload: redactValue(payload) }),
      },
    },
    durationMs: 0,
  }
}

function simulatedGenericClassBPlan(
  action: AutomationAction,
  context: ExecutionContext,
): AutomationStepResult | null {
  const config = action.config
  let target: Record<string, unknown>
  let payload: unknown

  switch (action.type) {
    case 'send_webhook': {
      const url = typeof config.url === 'string' ? config.url : ''
      if (!url) {
        return { actionType: action.type, status: 'failed', error: 'Webhook URL is required', durationMs: 0 }
      }
      let host: string
      try {
        host = new URL(url).host
      } catch {
        return { actionType: action.type, status: 'failed', error: 'Webhook URL is invalid', durationMs: 0 }
      }
      if (!host) {
        return { actionType: action.type, status: 'failed', error: 'Webhook URL is invalid', durationMs: 0 }
      }
      target = { host }
      payload = {
        method: typeof config.method === 'string' ? config.method : 'POST',
        body: config.body ?? {
          ruleId: context.sheetId,
          recordId: context.recordId,
          data: context.recordData,
          triggeredAt: new Date().toISOString(),
        },
      }
      break
    }
    case 'send_notification': {
      const userIds = Array.isArray(config.userIds)
        ? config.userIds.filter((entry): entry is string => typeof entry === 'string' && Boolean(entry))
        : []
      // F9b r3: simulate judges the SAME shaped message as the live path (executeSendNotification
      // trims too) - a whitespace-only message must not test-run green and then fail on its first
      // live fire.
      const message = typeof config.message === 'string' ? config.message.trim() : ''
      if (!userIds.length) {
        return { actionType: action.type, status: 'failed', error: AUTOMATION_NO_RECIPIENTS_ERROR, durationMs: 0 }
      }
      if (!message) {
        return { actionType: action.type, status: 'failed', error: 'Notification message is required', durationMs: 0 }
      }
      target = { userIds }
      payload = { message }
      break
    }
    case 'send_email': {
      const recipients = Array.from(new Set(
        (Array.isArray(config.recipients) ? config.recipients : [])
          .filter((entry): entry is string => typeof entry === 'string')
          .map((entry) => entry.trim())
          .filter(Boolean),
      ))
      const subjectTemplate = typeof config.subjectTemplate === 'string' ? config.subjectTemplate.trim() : ''
      const bodyTemplate = typeof config.bodyTemplate === 'string' ? config.bodyTemplate.trim() : ''
      if (!recipients.length) {
        return { actionType: action.type, status: 'failed', error: 'send_email requires at least one recipient', durationMs: 0 }
      }
      if (!subjectTemplate) {
        return { actionType: action.type, status: 'failed', error: 'send_email subjectTemplate is required', durationMs: 0 }
      }
      if (!bodyTemplate) {
        return { actionType: action.type, status: 'failed', error: 'send_email bodyTemplate is required', durationMs: 0 }
      }
      const templateData: Record<string, unknown> = {
        sheetId: context.sheetId,
        recordId: context.recordId,
        actorId: context.actorId ?? '',
        record: context.recordData,
        ...integrationRunTemplateVars(context),
      }
      target = { recipients }
      payload = {
        subject: renderAutomationTemplate(subjectTemplate, templateData).trim(),
        content: renderAutomationTemplate(bodyTemplate, templateData).trim(),
      }
      break
    }
    case 'send_dingtalk_group_message': {
      const groupConfig = config as unknown as SendDingTalkGroupMessageConfig
      const staticDestinationIds = Array.from(new Set([
        ...(Array.isArray(groupConfig.destinationIds)
          ? groupConfig.destinationIds
            .filter((value): value is string => typeof value === 'string')
            .map((value) => value.trim())
            .filter(Boolean)
          : []),
        ...(typeof groupConfig.destinationId === 'string' && groupConfig.destinationId.trim()
          ? [groupConfig.destinationId.trim()]
          : []),
      ]))
      const destinationFieldPaths = normalizeRecipientFieldPaths(
        groupConfig.destinationIdFieldPath,
        groupConfig.destinationIdFieldPaths,
      )
      const recordDestinationIds = resolveGroupDestinationIdsFromRecord(context.recordData, destinationFieldPaths)
      const destinationIds = Array.from(new Set([...staticDestinationIds, ...recordDestinationIds]))
      const titleTemplate = typeof groupConfig.titleTemplate === 'string' ? groupConfig.titleTemplate.trim() : ''
      const bodyTemplate = typeof groupConfig.bodyTemplate === 'string' ? groupConfig.bodyTemplate.trim() : ''
      if (!destinationIds.length) {
        if (destinationFieldPaths.length > 0) {
          return {
            actionType: action.type,
            status: 'failed',
            error: `No DingTalk destinationIds resolved from record field paths: ${destinationFieldPaths.join(', ')}`,
            durationMs: 0,
          }
        }
        return {
          actionType: action.type,
          status: 'failed',
          error: 'At least one DingTalk destination or record destination field path is required',
          durationMs: 0,
        }
      }
      if (!titleTemplate) {
        return { actionType: action.type, status: 'failed', error: 'DingTalk title template is required', durationMs: 0 }
      }
      if (!bodyTemplate) {
        return { actionType: action.type, status: 'failed', error: 'DingTalk body template is required', durationMs: 0 }
      }
      const templateData: Record<string, unknown> = {
        sheetId: context.sheetId,
        recordId: context.recordId,
        actorId: context.actorId ?? '',
        record: context.recordData,
        ...integrationRunTemplateVars(context),
      }
      target = { destinationIds }
      payload = {
        title: truncateDingTalkMessageText(
          renderAutomationTemplate(titleTemplate, templateData).trim(),
          DINGTALK_MESSAGE_TITLE_MAX_LENGTH,
        ),
        body: renderAutomationTemplate(bodyTemplate, templateData).trim(),
      }
      break
    }
    case 'send_dingtalk_person_message': {
      const personConfig = config as unknown as SendDingTalkPersonMessageConfig
      const recipientFieldPaths = normalizeRecipientFieldPaths(
        personConfig.userIdFieldPath,
        personConfig.userIdFieldPaths,
      )
      const memberGroupRecipientFieldPaths = normalizeRecipientFieldPaths(
        personConfig.memberGroupIdFieldPath,
        personConfig.memberGroupIdFieldPaths,
      )
      const userIds = Array.from(new Set([
        ...normalizeUserIds(personConfig.userIds),
        ...resolveRecipientUserIdsFromRecord(context.recordData, recipientFieldPaths),
      ]))
      const memberGroupIds = Array.from(new Set([
        ...normalizeUserIds(personConfig.memberGroupIds),
        ...resolveRecipientMemberGroupIdsFromRecord(context.recordData, memberGroupRecipientFieldPaths),
      ]))
      const titleTemplate = typeof personConfig.titleTemplate === 'string'
        ? personConfig.titleTemplate.trim()
        : ''
      const bodyTemplate = typeof personConfig.bodyTemplate === 'string'
        ? personConfig.bodyTemplate.trim()
        : ''
      if (!titleTemplate) {
        return { actionType: action.type, status: 'failed', error: 'DingTalk title template is required', durationMs: 0 }
      }
      if (!bodyTemplate) {
        return { actionType: action.type, status: 'failed', error: 'DingTalk body template is required', durationMs: 0 }
      }
      if (userIds.length === 0 && memberGroupIds.length === 0) {
        if (recipientFieldPaths.length > 0) {
          return {
            actionType: action.type,
            status: 'failed',
            error: `No local userIds resolved from record field paths: ${recipientFieldPaths.join(', ')}`,
            durationMs: 0,
          }
        }
        if (memberGroupRecipientFieldPaths.length > 0) {
          return {
            actionType: action.type,
            status: 'failed',
            error: `No local userIds resolved from member group record field paths: ${memberGroupRecipientFieldPaths.join(', ')}`,
            durationMs: 0,
          }
        }
        return {
          actionType: action.type,
          status: 'failed',
          error: 'At least one local userId, memberGroupId, record recipient field path, or member group record field path is required',
          durationMs: 0,
        }
      }
      const templateData: Record<string, unknown> = {
        sheetId: context.sheetId,
        recordId: context.recordId,
        actorId: context.actorId ?? '',
        record: context.recordData,
        ...integrationRunTemplateVars(context),
      }
      target = { userIds, memberGroupIds }
      payload = {
        title: truncateDingTalkMessageText(
          renderAutomationTemplate(titleTemplate, templateData).trim(),
          DINGTALK_MESSAGE_TITLE_MAX_LENGTH,
        ),
        body: renderAutomationTemplate(bodyTemplate, templateData).trim(),
        linkConfiguration: {
          publicFormViewConfigured: Boolean(nonBlankConfigString(personConfig.publicFormViewId)),
          internalViewConfigured: Boolean(nonBlankConfigString(personConfig.internalViewId)),
        },
      }
      break
    }
    case 'send_dingtalk_approval_card': {
      const event = context.triggerEvent as {
        eventType?: unknown
        approval?: { instanceId?: unknown }
        task?: { nodeKey?: unknown; assigneeUserId?: unknown }
      } | null
      const approvalInstanceId = nonBlankConfigString(event?.approval?.instanceId)
      const nodeKey = nonBlankConfigString(event?.task?.nodeKey)
      const assigneeUserId = nonBlankConfigString(event?.task?.assigneeUserId)
      if (event?.eventType !== 'approval.task_created' || !approvalInstanceId || !nodeKey || !assigneeUserId) {
        return {
          actionType: action.type,
          status: 'failed',
          error: 'send_dingtalk_approval_card requires an approval.task_created trigger event',
          durationMs: 0,
        }
      }
      target = { approvalInstanceId, nodeKey, assigneeUserId }
      payload = { cardKind: 'approval_task' }
      break
    }
    default:
      return null
  }

  return {
    actionType: action.type,
    status: 'success',
    simulated: true,
    output: {
      dryRun: true,
      dispatched: false,
      plan: { target, payload: redactValue(payload) },
    },
    durationMs: 0,
  }
}

function simulatedStartApprovalPlan(
  action: AutomationAction,
  context: ExecutionContext,
): AutomationStepResult | null {
  if (action.type !== 'start_approval') return null

  const templateId = nonBlankConfigString(action.config.templateId)
  if (!templateId) {
    return {
      actionType: action.type,
      status: 'failed',
      error: 'start_approval.templateId is required',
      durationMs: 0,
    }
  }

  const rawMapping = isPlainRecord(action.config.formDataMapping)
    ? action.config.formDataMapping
    : null
  if (!rawMapping || Object.keys(rawMapping).length === 0) {
    return {
      actionType: action.type,
      status: 'failed',
      error: 'start_approval.formDataMapping is required',
      durationMs: 0,
    }
  }

  const formDataMapping: Record<string, string> = {}
  for (const [rawFieldId, rawExpression] of Object.entries(rawMapping)) {
    const fieldId = rawFieldId.trim()
    const expression = nonBlankConfigString(rawExpression)
    if (!fieldId || !expression) {
      return {
        actionType: action.type,
        status: 'failed',
        error: 'start_approval.formDataMapping entries must be non-empty strings',
        durationMs: 0,
      }
    }
    formDataMapping[fieldId] = expression
  }

  if (action.config.requester !== undefined && !isPlainRecord(action.config.requester)) {
    return {
      actionType: action.type,
      status: 'failed',
      error: 'start_approval.requester must be an object',
      durationMs: 0,
    }
  }
  const requester = isPlainRecord(action.config.requester) ? action.config.requester : undefined
  const requesterMode = requester?.mode ?? 'trigger_actor'
  if (requesterMode !== 'trigger_actor' && requesterMode !== 'rule_creator') {
    return {
      actionType: action.type,
      status: 'failed',
      error: 'start_approval.requester.mode must be trigger_actor or rule_creator',
      durationMs: 0,
    }
  }

  const templateData: Record<string, unknown> = {
    ...context.recordData,
    record: context.recordData,
    trigger: context.triggerEvent,
    sheetId: context.sheetId,
    recordId: context.recordId,
    actorId: context.actorId,
    ruleId: context.ruleId,
    executionId: context.executionId,
  }
  const formData = Object.fromEntries(
    Object.entries(formDataMapping).map(([fieldId, expression]) => {
      const value = expression.includes('{{')
        ? renderAutomationTemplate(expression, templateData)
        : lookupTemplateValue(expression, templateData)
      return [fieldId, value === undefined ? '' : value]
    }),
  )

  return {
    actionType: action.type,
    status: 'success',
    simulated: true,
    output: {
      dryRun: true,
      dispatched: false,
      plan: {
        wouldCreateApproval: true,
        target: { templateId, requesterMode },
        payload: redactValue({ formData }),
      },
    },
    durationMs: 0,
  }
}

function simulatedWriteApprovalFormValuesPlan(
  action: AutomationAction,
  context: ExecutionContext,
): AutomationStepResult | null {
  if (action.type !== 'write_approval_form_values') return null

  const mode = parseFwbWriteMode(action.config.mode)
  if (!mode.ok) {
    return {
      actionType: action.type,
      status: 'failed',
      error: 'fwb_rejected:mapping_config:unknown_mode',
      durationMs: 0,
    }
  }
  const mappings = normalizeFwbMappings(action.config.mappings)
  if (mappings.ok === false) {
    return {
      actionType: action.type,
      status: 'failed',
      error: `fwb_rejected:mapping_config:${mappings.issue}`,
      durationMs: 0,
    }
  }
  if (hasUnavailableFwbNumberMapping(mappings.mappings)) {
    return {
      actionType: action.type,
      status: 'failed',
      error: 'fwb_rejected:exact_number_mapping_unavailable',
      durationMs: 0,
    }
  }
  const sourceTemplateVersionId = nonBlankConfigString(action.config.sourceTemplateVersionId)
  if (!sourceTemplateVersionId) {
    return {
      actionType: action.type,
      status: 'failed',
      error: 'fwb_rejected:source_template_version',
      durationMs: 0,
    }
  }

  let target: Record<string, unknown>
  if (mode.mode === 'update') {
    const linkField = normalizeFwbUpdateRecordLinkFieldId(action.config.recordLinkFieldId)
    if (linkField.ok === false) {
      return {
        actionType: action.type,
        status: 'failed',
        error: `fwb_rejected:mapping_config:${linkField.issue}`,
        durationMs: 0,
      }
    }
    target = {
      mode: 'update',
      sourceTemplateVersionId,
      recordLinkFieldId: linkField.recordLinkFieldId,
      derivedFrom: 'published_template_record_link',
    }
  } else {
    target = {
      mode: 'create',
      sheetId: context.sheetId,
      sourceTemplateVersionId,
    }
  }

  const mappingPlan = mappings.mappings.map(({ formFieldId, targetFieldId, targetType }) => ({
    formFieldId,
    targetFieldId,
    targetType,
  }))
  return {
    actionType: action.type,
    status: 'success',
    simulated: true,
    output: {
      dryRun: true,
      dispatched: false,
      plan: {
        wouldWriteApprovalFormValues: true,
        target,
        payload: {
          valueSource: 'immutable_approved_form_snapshot',
          mappings: mappingPlan,
        },
      },
    },
    durationMs: 0,
  }
}

/** Every outcome but `completed` fails the step, and a failed step stops the rule. */
const connectionStepResult = (actionType: 'call_connection' | 'transform_records', output: StepOutput): AutomationStepResult => ({
  actionType,
  status: output.outcome === 'completed' ? 'success' : 'failed',
  output: { ...output },
  ...(output.outcome === 'completed' ? {} : { error: `${output.outcome}(${output.reason})` }),
})

function simulatedStep(action: AutomationAction, context: ExecutionContext): AutomationStepResult {
  if (action.type === 'wait_for_callback') {
    return {
      actionType: action.type,
      status: 'success',
      simulated: true,
      output: {
        dryRun: true,
        dispatched: false,
        plan: {
          wouldSuspend: true,
          reason: 'external_event',
          resumeTokenIssued: false,
        },
      },
      durationMs: 0,
    }
  }
  const classAPlan = simulatedClassAPlan(action, context)
  if (classAPlan) return classAPlan
  const genericClassBPlan = simulatedGenericClassBPlan(action, context)
  if (genericClassBPlan) return genericClassBPlan
  if (action.type === 'call_connection') {
    // The references the run would resolve are named, never given a sample value.
    const { operation, inputs } = action.config as { operation?: { kind?: unknown; configId?: unknown }; inputs?: Record<string, unknown> }
    const references = Object.values(inputs ?? {}).filter((value) => typeof value === 'string' && value.includes('{{'))
    return {
      actionType: action.type,
      status: 'success',
      simulated: true,
      output: {
        dryRun: true,
        dispatched: false,
        plan: {
          operation: { kind: operation?.kind, configId: operation?.configId },
          inputs: Object.keys(inputs ?? {}),
          unresolvedReferences: references,
        },
      },
      durationMs: 0,
    }
  }
  if (action.type === 'transform_records') {
    const { output } = action.config as { output?: { columns?: unknown } }
    return {
      actionType: action.type,
      status: 'success',
      simulated: true,
      output: { dryRun: true, dispatched: false, plan: { targetFields: output?.columns } },
      durationMs: 0,
    }
  }
  const startApprovalPlan = simulatedStartApprovalPlan(action, context)
  if (startApprovalPlan) return startApprovalPlan
  const writeApprovalFormValuesPlan = simulatedWriteApprovalFormValuesPlan(action, context)
  if (writeApprovalFormValuesPlan) return writeApprovalFormValuesPlan
  return {
    actionType: action.type,
    status: 'success',
    simulated: true,
    output: { dryRun: true, dispatched: false },
    durationMs: 0,
  }
}

/**
 * #4196 Class-A action identity threaded to the four Class-A executors so each can claim its
 * (lineage-root, structural-path, action-type, config) tuple in the SAME transaction as its mutation.
 * Absent (undefined) ⇒ no claim (e.g. the ad-hoc single-action dispatch, which is not a replayable
 * execution action). `structuralPath` is the executor's canonical step-key (automation-step-key.ts);
 * `rootExecutionId` is the execution lineage root (the original execution's id; a retry threads it).
 */
export interface ClassAActionIdentity {
  structuralPath: string
  rootExecutionId: string
  kind?: ExecutionLedgerKind
}

export interface ExecutionContext {
  executionId: string
  ruleId: string
  sheetId: string
  recordId: string
  recordData: Record<string, unknown>
  ruleCreatedBy: string
  actorId?: string | null
  triggerEvent: unknown
  /**
   * #4196 execution lineage root — the id of the FIRST execution in this retry lineage (defaults to the
   * execution's own id when there is no parent; a retry threads the original root through
   * AutomationService). Class-A claims key on this so a retry of the SAME action is a duplicate. Optional
   * for back-compat: builders that omit it fall back to `executionId` at the claim call site.
   */
  rootExecutionId?: string
  /** #4196 §6.1: real-fire test runs use a structurally disjoint applied/outbound ledger namespace. */
  ledgerKind?: ExecutionLedgerKind
  /** #4196 Q2/Q6: simulate derives control flow but dispatches no business action. */
  dispatchMode?: AutomationDispatchMode
  /**
   * 客户反馈 2026-09-24 #4b — the sheet's fields for TYPED condition evaluation, loaded lazily once per
   * execution through `AutomationDeps.loadConditionFields` and cached here. `undefined` = not loaded yet;
   * `null` = no loader / load failed ⇒ legacy untyped evaluation.
   */
  conditionFields?: ReadonlyMap<string, AutomationConditionField> | null
}

export function missingAutomationTargetMessage(sheetId: string): string {
  return `Cross-base write target sheet ${sheetId} is missing or soft-deleted (no resolvable base)`
}

// ── Dependencies interface for action executors ───────────────────────────

/**
 * Cross-base write QUOTA configuration. Caps the RATE of AUTHORIZED cross-base automation writes per
 * TARGET base inside a rolling window. Optional on AutomationDeps: when omitted the executor uses a
 * process-global default (env-configurable, see CROSS_BASE_WRITE_QUOTA_*). Same-base writes are never
 * counted (the gate short-circuits same-base before the quota), so this is zero-regression.
 */
export interface CrossBaseWriteQuotaConfig {
  /** Max authorized cross-base writes allowed per target base within `windowMs`. */
  limit: number
  /** Rolling window length in milliseconds. */
  windowMs: number
  /**
   * Counter store. Reuses the rate-limiter `RateLimitStore` (increment-then-check) primitive. Inject a
   * private `MemoryRateLimitStore` in tests so a low limit cannot perturb the process-global default.
   * Omit to share the executor's default singleton store.
   */
  store?: RateLimitStore
}

// ── Cross-base write quota defaults (process-global; env-configurable) ─────
// Defensible generous default: 60 authorized cross-base writes per target base per 60s. Tuned to protect
// a target base from an automation storm while never tripping legitimate human-paced or modest-fan-out
// automation. CAVEAT: the default store is IN-PROCESS, so under N replicas the effective ceiling is
// ~limit×N. The shared Redis-backed RateLimitStore exists (rate-limiter.ts) if a cluster-wide cap is ever
// required; that is out of scope for v1.
const DEFAULT_CROSS_BASE_WRITE_QUOTA_LIMIT = 60
const DEFAULT_CROSS_BASE_WRITE_QUOTA_WINDOW_MS = 60_000

function readPositiveIntEnv(name: string, fallback: number): number {
  const raw = process.env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const n = Number(raw)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

/** Resolve the process-global default quota from env once (re-read per call is cheap and test-friendly). */
function defaultCrossBaseWriteQuota(): { limit: number; windowMs: number } {
  return {
    limit: readPositiveIntEnv('CROSS_BASE_WRITE_QUOTA_LIMIT', DEFAULT_CROSS_BASE_WRITE_QUOTA_LIMIT),
    windowMs: readPositiveIntEnv('CROSS_BASE_WRITE_QUOTA_WINDOW_MS', DEFAULT_CROSS_BASE_WRITE_QUOTA_WINDOW_MS),
  }
}

// Module-level default counter store. A SINGLETON so cross-base write accounting is independent of how
// many AutomationExecutor instances exist (a per-instance Map would reset on every re-construction and
// silently defeat the guardrail). `unref`'d cleanup timer prunes expired windows.
const defaultCrossBaseWriteQuotaStore = new MemoryRateLimitStore(DEFAULT_CROSS_BASE_WRITE_QUOTA_WINDOW_MS)

/**
 * Shared per-target-base cross-base write quota — the SAME discipline (increment-then-check, keyed by the
 * resolved target base, env-tunable via CROSS_BASE_WRITE_QUOTA_*) and the SAME default counter store as the
 * automation executor's gate, exposed for the C2 mirror write-through op's base-A leg (#3440 Lock B: quota
 * is caller-composed, keyed to base A, never applied to the base-B leg). Sharing the store means automation
 * writes and mirror-op writes draw from ONE per-base budget in-process, which is the point of the guardrail
 * (protect the target base), not an accident. Returns true when the write is within quota. Fail-open ONLY on
 * a counter-store error (store failure, not actor failure — mirrors checkCrossBaseWriteQuota).
 */
/**
 * Test-only: clear the shared cross-base write quota counters (the `_map` getter exists for exactly this).
 * Lets a real-DB golden assert an absolute limit boundary without prior-test accumulation on the process-
 * global singleton. Never called by runtime code.
 */
export function __resetSharedCrossBaseWriteQuotaForTest(): void {
  defaultCrossBaseWriteQuotaStore._map.clear()
}

export async function consumeSharedCrossBaseWriteQuota(
  targetBaseId: string,
  override?: { limit?: number; windowMs?: number; store?: RateLimitStore },
): Promise<boolean> {
  const def = defaultCrossBaseWriteQuota()
  const limit = override?.limit ?? def.limit
  const windowMs = override?.windowMs ?? def.windowMs
  const store = override?.store ?? defaultCrossBaseWriteQuotaStore
  const key = `crossbase-write-quota:${targetBaseId}`
  let count: number
  try {
    count = (await store.increment(key, windowMs)).count
  } catch (err) {
    logger.warn('Cross-base write quota store error; allowing this write', {
      targetBaseId,
      error: err instanceof Error ? err.message : String(err),
    })
    return true
  }
  return count <= limit
}

export interface AutomationDeps {
  eventBus: EventBus
  queryFn: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; rowCount?: number | null }>
  transaction?: <T>(
    handler: (client: { query: AutomationDeps['queryFn'] }) => Promise<T>,
  ) => Promise<T>
  fetchFn?: typeof fetch
  /**
   * DNS seam for the `send_webhook` SSRF gate (G05). OMITTED ⇒ the real resolver, so production is
   * gated by actual DNS; a test injects a deterministic resolver instead of reaching the network.
   * This is a RESOLVER seam only — it cannot disable the gate: `checkWebhookTargetUrl` still judges
   * every returned address, and a seam that returns an internal address is refused like any other.
   */
  ssrfLookupFn?: SsrfLookupFn
  /**
   * S0-a transport seam for `send_webhook`. OMITTED (production) ⇒ `pinnedHttpsFetch`: the request goes
   * to the address the SSRF check approved for THIS attempt, never to a fresh resolution of the name, and
   * a 3xx is returned as a status (no second request). A test passes a wrapper to observe the chosen pin
   * or to point the real helper at a loopback server. When neither this nor `fetchFn` is injected the
   * pinned helper is used; `fetchFn`, when injected, is the older fetch-shaped TEST seam (it still gets
   * `redirect: 'manual'`, but a fetch-shaped call cannot be pinned — production wiring passes neither).
   */
  pinnedWebhookSendFn?: PinnedSendFn
  notificationService?: Pick<NotificationService, 'send'>
  /** Optional cross-base write quota override (limit/window/store). Omit → process-global default. */
  crossBaseWriteQuota?: CrossBaseWriteQuotaConfig
  /** FWB activation (§11 Q6): the four-gate set re-checked at execute time. OMITTED ⇒ DEFAULT-DENY —
   *  a wiring that forgets to bind gates can never silently allow (fail-closed, kills default-allow). */
  fwbGateChecks?: FwbGateChecks
  /**
   * Production FWB gate factory. The executor passes the CURRENT transaction query so every
   * authorization read shares the write transaction; a fixed `fwbGateChecks` remains a test seam.
   */
  fwbGateChecksFactory?: (queryFn: AutomationDeps['queryFn'], org: OrgBoundAccess) => FwbGateChecks
  /**
   * 客户反馈 2026-09-24 #4b — the sheet's fields (`id`, `type`, `property`) so rule and condition_branch
   * conditions compare by FIELD TYPE (dates by calendar day in the business timezone, person/link/multiSelect
   * as id sets, numbers numerically, …). OMITTED ⇒ the legacy untyped evaluation and NO field query — the
   * zero-DB executor test seams stay zero-DB. Production (`AutomationService`) binds it to `meta_fields`.
   */
  loadConditionFields?: (sheetId: string) => Promise<ReadonlyArray<AutomationConditionField>>
  /**
   * R-69 1b-ii — the plugin-registered IntegrationRunPort, LATE-BOUND (plugins activate after the service is
   * built: index.ts constructs AutomationService before pluginLoader.loadPlugins()). OMITTED or returning null ⇒
   * the run_integration_job step fails closed as `port_inactive`.
   */
  integrationRunPort?: () => IntegrationRunPort | null
  /** iPaaS S3-a2 — the plugin-registered ConnectionCallPort, late-bound the same way; absent ⇒ `port_inactive`. */
  connectionCallPort?: () => ConnectionCallPort | undefined
  /** iPaaS S4-a test seam; production loads the pipelines' engine. */
  loadTransformRecord?: () => Promise<TransformRecordFn>
  /** R-69 1b-ii — aborted by AutomationService.stopProducerAdmissions() BEFORE the scheduler is destroyed (I-4). */
  shutdownSignal?: AbortSignal
  /**
   * R-69 1b-ii — registers a continuation that outlives its step (a port call still running after a
   * `timeout_unsettled` early return, its heartbeat and its eventual Tx B) with the service's lifecycle set,
   * which the host's FINAL shutdown barrier drains. OMITTED ⇒ the continuation is merely observed.
   */
  trackIntegrationJobTask?: (task: Promise<void>) => void
  /**
   * R-69 1b-ii test seam: replaces the production live-authority read (one committed READ COMMITTED
   * transaction over the bound principal's rows). Production wiring passes nothing here.
   */
  resolveIntegrationRunPrincipal?: (binding: { principalId: string; tenantId: string }) => Promise<IntegrationRunPrincipalResolution>
  /** R-69 1b-ii test seams for the lease TTL, the settle graces and the heartbeat cadence. */
  integrationJobRuntime?: {
    leaseTtlMs?: number
    settleGraceMs?: number
    shutdownSettleGraceMs?: number
    heartbeat?: Pick<JobLeaseHeartbeatOptions, 'intervalMs' | 'safetyMs' | 'renewTimeoutMs' | 'now'>
  }
}

/** FWB fail-closed default: every gate denies. Production binds real checks at AutomationService
 *  construction; only a test seam should ever see this deny-all set actually reject. */
const DEFAULT_DENY_FWB_GATES: FwbGateChecks = {
  isAdmin: async () => false,
  canManageSheetAccess: async () => false,
  canReadTemplate: async () => false,
  canWriteSheet: async () => false,
  canWriteTargetFields: async () => false,
  hasRecordedConfirmation: async () => false,
}

// ②b cross-base write-gate verdict. `crossBase: false` → same-base, no gate (zero regression).
// `crossBase: true` → cross-base; `ok` discriminates allowed vs the fail-closed rejection (with reason).
export type CrossBaseWriteGate =
  | { crossBase: false }
  | { crossBase: true; ok: true }
  | { crossBase: true; ok: false; error: string }

/**
 * The addressing verdict `AutomationExecutor.resolveCrossBaseWriteTarget` returns — the first half of
 * {@link CrossBaseWriteGate}, before any authority / quota check. `crossBase: false` ⇒ update / delete / lock
 * address the TRIGGER record (`context.sheetId` / `context.recordId`), whatever the config's target ids say.
 */
export type CrossBaseWriteTarget =
  | { crossBase: false }
  | { crossBase: true; resolved: false; error: string }
  | { crossBase: true; resolved: true; targetBaseId: string | null; declaredBaseClaim: string | null }

/**
 * 客户反馈 2026-09-24 #3 (裁定 PR #6074) — a SAME-BASE record-mutating action whose target is the TRIGGER
 * record, and that record is already gone (the canonical case: a `record.deleted` rule whose action is
 * `delete_record` on the same table — the trigger record cannot exist any more by definition).
 *
 * Before this fix the 0-row DELETE was reported as `success` AND still emitted a fresh
 * `multitable.record.deleted` (new `_eventId`, depth+1) — which re-triggered the same rule until the depth
 * guard (MAX_AUTOMATION_DEPTH = 3) dropped it: ONE user delete ⇒ THREE execution logs, and up to four
 * webhook deliveries (the webhook bridge has no depth guard). Deleting nothing must publish nothing.
 *
 * Thrown INSIDE the write transaction so everything taken so far rolls back — including the #4196 Class-A
 * claim (a committed claim for a no-op would turn a legitimate retry into a false duplicate) — and caught
 * by the action method, which converts it into a values-free `skipped` step. Control flow, never a failure.
 */
export class SameBaseTargetRecordMissingSignal extends Error {
  constructor(readonly actionType: AutomationActionType) {
    super(`${actionType}: same-base target (trigger) record no longer exists`)
    this.name = 'SameBaseTargetRecordMissingSignal'
  }
}

/** Values-free reason carried by a step skipped through {@link SameBaseTargetRecordMissingSignal}. */
export const TARGET_RECORD_MISSING_SKIP_REASON = 'target_record_missing'

/**
 * 客户反馈 2026-10-21 (a) — values-free reason on a `send_dingtalk_person_message` step that reached NOBODY
 * because every resolved recipient was skipped (no linked DingTalk account, inactive, or no such user).
 *
 * The step stays `skipped`, NOT `failed`, on purpose: a failed step fail-stops every action after it in
 * `executeActions` (the same reason DT-OPS-04 refuses to fail a valid-but-split audience), and an
 * unreachable audience is a configuration gap, not a transport fault — nothing about re-running it helps
 * until somebody links DingTalk. What changes is that it is no longer silent: the reason code plus the
 * per-cause counts let the manager/test-run/log surfaces say "0 人收到：N 人未绑定钉钉" instead of a bare
 * "skipped", and the step error no longer carries user ids (the UI renders step.error verbatim). The ids
 * stay in `output.skippedUserIds` and in the per-recipient delivery rows exactly as before.
 */
export const DINGTALK_RECIPIENTS_UNREACHABLE_REASON = 'dingtalk_recipients_unreachable'

export interface DingTalkSkippedRecipientCounts {
  /** Active local user with no linked, active DingTalk directory account. */
  notLinked: number
  /** Local user exists but is deactivated. */
  inactive: number
  /** No local user with that id. */
  notFound: number
}

/** Values-free step error for an all-skipped person message: counts only, never ids. */
export function describeDingTalkUnreachableRecipients(counts: DingTalkSkippedRecipientCounts): string {
  const total = counts.notLinked + counts.inactive + counts.notFound
  return `No DingTalk recipient was reached: ${total} skipped `
    + `(not linked: ${counts.notLinked}, inactive: ${counts.inactive}, not found: ${counts.notFound}) `
    + '(DINGTALK_RECIPIENTS_UNREACHABLE)'
}

// ── R-69 1c: `run.*` template variables (ADR §4.3) ───────────────────────────────────────────────────────────

/**
 * Present ONLY on an integration.run_finished execution: `run` is the dispatched, closed-key, values-free event
 * (status, reason, counts.*, job.*, durationMs, attempts, errorClass …; AutomationService.dispatchIntegrationRunFinished
 * strips the depth). Every other trigger renders exactly what it rendered before (no `run` key at all).
 */
function integrationRunTemplateVars(context: ExecutionContext): Record<string, unknown> {
  const trigger = context.triggerEvent as Record<string, unknown> | null | undefined
  if (!trigger || trigger.eventType !== 'integration.run_finished') return {}
  const run = trigger.run
  return run && typeof run === 'object' && !Array.isArray(run) ? { run } : {}
}

// ── R-69 1b-ii: run_integration_job step vocabulary (module-level, values-free) ──────────────────────────────

/** A unit's / the step's outcome: the ADR §4.1 status set plus the two-phase `outcome_unknown`. */
export type RunIntegrationJobOutcome = IntegrationRunStatus | 'outcome_unknown'

/** Worst-wins aggregation order across a job's project units. */
const RUN_INTEGRATION_JOB_OUTCOME_SEVERITY: Record<RunIntegrationJobOutcome, number> = {
  succeeded: 0,
  held: 1,
  partial: 2,
  skipped: 3,
  not_started: 4,
  failed: 5,
  outcome_unknown: 6,
}
const RUN_INTEGRATION_JOB_SUCCESS_OUTCOMES: ReadonlySet<RunIntegrationJobOutcome> = new Set(['succeeded', 'held', 'partial'])

export interface RunIntegrationJobUnitResult {
  projectNo?: string
  scopeKey: string
  outcome: RunIntegrationJobOutcome
  /** closed reason / bounded error class — never a message body */
  reason: string
  /** true iff THIS unit's fenced Tx B landed (or the ledger already said `sent`). */
  confirmed: boolean
  summary?: IntegrationRunSummary
  durationMs: number
  cause?: 'timeout' | 'shutdown'
}

function serializeRunIntegrationJobUnit(unit: RunIntegrationJobUnitResult): Record<string, unknown> {
  return {
    ...(unit.projectNo !== undefined ? { projectNo: unit.projectNo } : {}),
    scopeKey: unit.scopeKey,
    outcome: unit.outcome,
    reason: unit.reason,
    confirmed: unit.confirmed,
    durationMs: unit.durationMs,
    ...(unit.cause ? { cause: unit.cause } : {}),
    ...(unit.summary ? { summary: unit.summary } : {}),
  }
}

type PortSettlement = { kind: 'resolved'; summary: IntegrationRunSummary } | { kind: 'rejected'; error: unknown }

/**
 * R-69 I6d fix round 2 (F1b): what ONE trigger established about the step's persisted binding. Written by the step
 * when it reaches its binding checks; read — and settled, if still `unchecked` — by the summary emitter. `tenantId`
 * is set together with `verified`, and is the only tenant a summary of that trigger may be routed to.
 */
interface RunIntegrationJobRouteCheck {
  verdict: 'unchecked' | 'verified' | 'refused'
  tenantId?: string
}

/** The reason the step's own timeout signal aborts with; `name` is AbortError so standard checks recognize it. */
export class RunIntegrationJobAbort extends Error {
  constructor(readonly abortCause: 'timeout' | 'shutdown') {
    super(`run_integration_job aborted (${abortCause})`)
    this.name = 'AbortError'
  }
}

/**
 * An abort-shaped rejection: the step's own signal (AbortError / TimeoutError), the lease checkpoint
 * (JobLeaseLostError / JOB_LEASE_LOST) or the plugin's governed-entry refusal wrapping either of them
 * (GovernedEntryAbortError / GOVERNED_ENTRY_ABORTED, lib/governed-entry-checkpoint.cjs) — never a fault class.
 */
function isAbortLikeError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const name = (error as { name?: unknown }).name
  const code = (error as { code?: unknown }).code
  return name === 'AbortError' || name === 'TimeoutError' || name === 'JobLeaseLostError' || name === 'GovernedEntryAbortError'
    || code === 'ABORT_ERR' || code === 'JOB_LEASE_LOST' || code === 'GOVERNED_ENTRY_ABORTED'
}

/** Values-free error class: a code or a name, never a message. */
function integrationRunErrorClass(error: unknown): string {
  if (error && typeof error === 'object') {
    const code = (error as { code?: unknown }).code
    if (typeof code === 'string' && code.trim()) return code.trim().replace(/[^A-Za-z0-9_:-]/g, '_').slice(0, 80)
    const name = (error as { name?: unknown }).name
    if (typeof name === 'string' && name.trim()) return name.trim().replace(/[^A-Za-z0-9_:-]/g, '_').slice(0, 80)
  }
  return 'error'
}

/**
 * Map the port's settlement to the unit outcome and the intent ledger's terminal state. A dry run writes
 * nothing, so every failure is a DEFINITE non-delivery (`failed`, re-armable by a replay); `succeeded` / `partial`
 * / `held` are `sent` (the job ran to its own terminal state — `held` is a human to-do, not a fault).
 */
function classifyIntegrationRunSettlement(
  settled: PortSettlement,
  abortCause: 'timeout' | 'shutdown' | null,
): { outcome: RunIntegrationJobOutcome; reason: string; intentOutcome: OutboundOutcome; summary?: IntegrationRunSummary } {
  // Baseline §10.2.3 steps 7 / 9: once the step's timeout or the host's shutdown fired before the port settled,
  // the unit is `failed(timeout | shutdown)` whatever the port returned late (a dry run writes nothing, so this is
  // a definite non-delivery); the late summary stays attached for the record.
  if (abortCause) {
    return { outcome: 'failed', reason: abortCause, intentOutcome: 'failed', ...(settled.kind === 'resolved' ? { summary: settled.summary } : {}) }
  }
  if (settled.kind === 'resolved') {
    const summary = settled.summary
    const reason = summary.reason ?? summary.errorClass ?? summary.status
    const intentOutcome: OutboundOutcome = RUN_INTEGRATION_JOB_SUCCESS_OUTCOMES.has(summary.status) ? 'sent' : 'failed'
    return { outcome: summary.status, reason, intentOutcome, summary }
  }
  if (isAbortLikeError(settled.error)) return { outcome: 'failed', reason: 'aborted', intentOutcome: 'failed' }
  return { outcome: 'failed', reason: integrationRunErrorClass(settled.error), intentOutcome: 'failed' }
}

function whenAborted(signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) { resolve(); return }
    signal.addEventListener('abort', () => resolve(), { once: true })
  })
}

function delay(ms: number): Promise<void> {
  return new Promise<void>((resolve) => { setTimeout(resolve, Math.max(0, ms)) })
}

// ── Executor class ────────────────────────────────────────────────────────

export class AutomationExecutor {
  private deps: AutomationDeps
  /** Resolved cross-base write quota (injected override or process-global default). */
  private readonly crossBaseQuotaLimit: number
  private readonly crossBaseQuotaWindowMs: number
  private readonly crossBaseQuotaStore: RateLimitStore

  constructor(deps: AutomationDeps) {
    this.deps = deps
    const override = deps.crossBaseWriteQuota
    const def = defaultCrossBaseWriteQuota()
    this.crossBaseQuotaLimit = override?.limit ?? def.limit
    this.crossBaseQuotaWindowMs = override?.windowMs ?? def.windowMs
    // Injected store wins (test isolation); else the module-level singleton default.
    this.crossBaseQuotaStore = override?.store ?? defaultCrossBaseWriteQuotaStore
  }

  /**
   * 客户反馈 2026-09-24 #4b — the typed-evaluation options for `evaluateConditions`: the sheet's field types
   * (loaded once per execution via `deps.loadConditionFields`, cached on the context so the top-level
   * conditions and every condition_branch share ONE read) plus the once-per-rule values-free warning for
   * values that cannot be read as their field's type. Never throws: no loader or a failing loader ⇒ `null`
   * fields ⇒ the legacy untyped evaluation, so a field-table hiccup can never fail a run.
   */
  private async conditionEvaluationOptions(context: ExecutionContext): Promise<ConditionEvaluationOptions> {
    if (context.conditionFields === undefined) {
      context.conditionFields = await this.loadConditionFieldMap(context.sheetId, context.ruleId)
    }
    return {
      fields: context.conditionFields,
      onUnreadableValue: (info) => warnUnreadableConditionValueOnce(context.ruleId, context.sheetId, info),
    }
  }

  private async loadConditionFieldMap(
    sheetId: string,
    ruleId: string,
  ): Promise<ReadonlyMap<string, AutomationConditionField> | null> {
    const loader = this.deps.loadConditionFields
    if (!loader) return null
    try {
      return normalizeConditionFields(await loader(sheetId))
    } catch {
      // Values-free: the failure reason is not logged (it may echo connection details); ids only.
      logger.warn('Automation condition field types unavailable; evaluating conditions untyped', { ruleId, sheetId })
      return null
    }
  }

  /**
   * Execute a rule against a trigger event.
   * Returns an execution record with step results.
   * With a `refusal` no condition is read and no action runs: the record says why the run failed.
   */
  async execute(
    rule: AutomationRule,
    triggerEvent: unknown,
    jobLifecycleFactory?: ActionJobLifecycleFactory,
    rootExecutionId?: string,
    dispatchMode: AutomationDispatchMode = 'live',
    ledgerKind: ExecutionLedgerKind = 'execution',
    refusal?: string | null,
  ): Promise<AutomationExecution> {
    const executionId = `axe_${randomUUID()}`
    // A6-1: opt-in rules get a per-action job lifecycle bound to this executionId. The factory
    // is supplied by the service ONLY for 'workflow_job_v1' rules → legacy rules never write jobs.
    const jobLifecycle = jobLifecycleFactory ? jobLifecycleFactory(executionId) : undefined
    const startTime = Date.now()
    const execution: AutomationExecution = {
      id: executionId,
      ruleId: rule.id,
      triggeredBy: (triggerEvent as Record<string, unknown>)?._triggeredBy as string ?? 'event',
      triggeredAt: new Date().toISOString(),
      status: 'running',
      steps: [],
      // A1 run-governance snapshot — secret-shaped values redacted at persist
      // time in AutomationLogService.record(), not here.
      sheetId: rule.sheetId,
      triggerEvent,
      ruleSnapshot: rule,
      // #4196 §4: the RAW-config §2.1 fingerprint (the Class-A claim identity) captured before any redaction.
      ruleActionFingerprint: deriveRuleActionSetFingerprint(rule.actions).hash,
      schemaVersion: AUTOMATION_EXECUTION_SCHEMA_VERSION,
      ...(dispatchMode === 'simulate' ? { dryRun: true } : {}),
    }

    // A6-1: opt-in job persistence needs a visible parent execution before any
    // job row/action side effect. If this write fails, no action has run yet.
    if (jobLifecycle?.onExecutionStarted) await jobLifecycle.onExecutionStarted(execution)

    if (refusal) {
      execution.status = 'failed'
      execution.steps = rule.actions.map((action, index): AutomationStepResult => index === 0
        ? { actionType: action.type, status: 'failed', error: refusal, durationMs: 0 }
        : { actionType: action.type, status: 'skipped', durationMs: 0 })
      execution.error = refusal
      execution.duration = Date.now() - startTime
      execution.finishedAt = new Date().toISOString()
      return execution
    }

    // Build execution context from trigger event
    const payload = triggerEvent as Record<string, unknown>
    const context: ExecutionContext = {
      executionId,
      ruleId: rule.id,
      sheetId: rule.sheetId,
      recordId: (payload?.recordId as string) ?? '',
      recordData: (payload?.data as Record<string, unknown>) ?? (payload?.changes as Record<string, unknown>) ?? {},
      ruleCreatedBy: rule.createdBy,
      actorId: (payload?.actorId as string) ?? null,
      triggerEvent,
      // #4196: the lineage root. A retry threads the original execution's root in; a first run has no
      // parent, so it defaults to its own id. Class-A claims key on this (retry of the same action → dup).
      rootExecutionId: rootExecutionId ?? executionId,
      ledgerKind,
      dispatchMode,
    }

    // Evaluate conditions — typed by the sheet's field types when the wiring provides them (#4b).
    if (rule.conditions) {
      const conditionOptions = await this.conditionEvaluationOptions(context)
      const conditionsPassed = evaluateConditions(rule.conditions, context.recordData, conditionOptions)
      if (!conditionsPassed) {
        execution.status = 'skipped'
        execution.duration = Date.now() - startTime
        execution.finishedAt = new Date().toISOString()
        return execution
      }
    }

    // Execute actions in sequence
    try {
      const { suspended } = await withCallConnectionOutputs(
        executionId,
        dispatchMode === 'simulate' ? [] : rule.actions,
        () => this.executeActions(rule.actions, context, execution.steps, jobLifecycle),
      )
      if (suspended) {
        // A6-2 (D2): paused waiting on an external callback. Leave status 'running' (the suspended
        // state lives out-of-band in the C1 job + suspension table) and do NOT stamp finishedAt —
        // it is not finished. The tail runs on admin resume via continueExecution().
        execution.duration = Date.now() - startTime
        return execution
      }

      const hasFailed = execution.steps.some((s) => s.status === 'failed')
      const allSkipped = execution.steps.length > 0 && execution.steps.every((s) => s.status === 'skipped')
      execution.status = hasFailed ? 'failed' : allSkipped ? 'skipped' : 'success'
      if (hasFailed) {
        const failedStep = execution.steps.find((s) => s.status === 'failed')
        execution.error = failedStep?.error ?? 'Action failed'
      }
    } catch (err) {
      execution.status = 'failed'
      execution.error = err instanceof Error ? err.message : String(err)
    }

    execution.duration = Date.now() - startTime
    execution.finishedAt = new Date().toISOString()
    return execution
  }

  /**
   * A6-2 resume: continue a suspended execution from the step AFTER the wait
   * (`suspendIndex + 1`). The caller (AutomationSuspensionService) has already
   * claimed the token, re-loaded the CURRENT rule, verified the action fingerprint
   * (D4b), and re-derived `context` (current record + redacted trigger event, D4).
   *
   * `execution` carries the persisted prior steps `[0..suspendIndex-1]` (all succeeded —
   * a failure would have fail-stopped before the wait). We settle the wait step
   * (`suspendIndex`) to success — pushing its legacy step result so the steps array stays
   * index-aligned, and settling the `suspended` C1 job → `resolved` via onSettled — then
   * run the tail. A tail that throws settles the execution `failed` (D8: no auto-retry).
   */
  async continueExecution(
    execution: AutomationExecution,
    rule: AutomationRule,
    context: ExecutionContext,
    suspendIndex: number,
    jobLifecycle?: ActionJobLifecycle,
    settledStepResult?: AutomationStepResult,
  ): Promise<AutomationExecution> {
    const startTime = Date.now()
    execution.status = 'running'

    try {
      // Settle the wait step (INSIDE the try, B3): a legacy 'success' result (keeps steps
      // index-aligned, D2) + flip its `suspended` C1 job → `resolved` (success→resolved via the
      // bridge in onSettled). If this settle throws (e.g. a DB error), it now fails the execution
      // terminally below — NOT a bubbled 500 that leaves the token consumed and the tail unrun.
      const waitAction = rule.actions[suspendIndex]
      const waitResult: AutomationStepResult = settledStepResult ?? {
        actionType: waitAction.type,
        status: 'success',
        durationMs: 0,
      }
      execution.steps.push(waitResult)
      if (jobLifecycle) await jobLifecycle.onSettled(suspendIndex, waitAction, waitResult)

      const { suspended } = await this.executeActions(
        rule.actions, context, execution.steps, jobLifecycle, suspendIndex + 1,
      )
      if (suspended) {
        // A sequential second wait in the tail — suspend again (leave 'running', new suspension row).
        execution.duration = (execution.duration ?? 0) + (Date.now() - startTime)
        return execution
      }

      const hasFailed = execution.steps.some((s) => s.status === 'failed')
      const allSkipped = execution.steps.length > 0 && execution.steps.every((s) => s.status === 'skipped')
      execution.status = hasFailed ? 'failed' : allSkipped ? 'skipped' : 'success'
      if (hasFailed) {
        const failedStep = execution.steps.find((s) => s.status === 'failed')
        execution.error = failedStep?.error ?? 'Action failed'
      }
    } catch (err) {
      execution.status = 'failed'
      execution.error = err instanceof Error ? err.message : String(err)
    }

    execution.duration = (execution.duration ?? 0) + (Date.now() - startTime)
    execution.finishedAt = new Date().toISOString()
    return execution
  }

  /**
   * A6-3-3 branch-local resume. The caller (resumeExecution) has claimed the single-use token,
   * re-loaded the CURRENT rule, verified BOTH the top-level fingerprint AND the selected-branch
   * fingerprint (drift guard, before the claim), and re-derived `context`. Order (scope-gate §4.3):
   *   1. settle the suspended branch wait child job → resolved (by branch step_key);
   *   2. run the branch tail (`branchActions[branchActionIndex+1..]`) under branch job keys;
   *   3. settle the parent condition_branch job + push its step result;
   *   4. continue the top-level tail after the parent.
   * A second wait inside the branch tail re-suspends (execution stays `running`, new suspension
   * row). Any failure or thrown settle leaves the execution terminal `failed` (B3; no 500 with the
   * token consumed and the tail unrun).
   */
  async continueBranchExecution(
    execution: AutomationExecution,
    rule: AutomationRule,
    context: ExecutionContext,
    cursor: ConditionBranchResumeCursor,
    jobLifecycle: ActionJobLifecycle,
  ): Promise<AutomationExecution> {
    const startTime = Date.now()
    execution.status = 'running'

    try {
      const parentAction = rule.actions[cursor.parentStepIndex]
      const config = (parentAction?.config ?? {}) as {
        branches?: Array<{ key?: unknown; actions?: AutomationAction[] }>
        defaultBranch?: { key?: unknown; actions?: AutomationAction[] } | null
      }
      const candidates = [
        ...(Array.isArray(config.branches) ? config.branches : []),
        ...(config.defaultBranch ? [config.defaultBranch] : []),
      ]
      const branch = candidates.find((candidate) => candidate.key === cursor.branchKey)
      // Guarded upstream by the branch fingerprint check; defensive fail-closed if it drifted.
      if (!parentAction || parentAction.type !== 'condition_branch' || !branch || !Array.isArray(branch.actions)) {
        throw new Error('A6-3-3 resume: selected branch is no longer present in the current rule')
      }
      const branchActions = branch.actions
      const waitAction = branchActions[cursor.branchActionIndex]

      // 1. Settle the suspended branch wait child job → resolved (keeps the C1 branch lineage clean).
      const waitResult: AutomationStepResult = {
        actionType: waitAction?.type ?? 'wait_for_callback',
        status: 'success',
        durationMs: 0,
      }
      await jobLifecycle.onSettled(
        cursor.parentStepIndex,
        waitAction ?? parentAction,
        waitResult,
        { stepKey: cursor.stepKey, jobId: cursor.branchJobId, upstreamJobId: cursor.upstreamJobId },
      )

      // 2. Run the branch tail under branch job keys.
      let upstreamJobId: string | null = cursor.branchJobId
      let branchFailed = false
      let branchError: string | undefined
      let branchSuspendedAgain = false
      let failedAtBranchIndex = -1
      for (let i = cursor.branchActionIndex + 1; i < branchActions.length; i++) {
        const branchAction = branchActions[i]
        const stepKey = branchChildStepKey(cursor.parentStepIndex, 'branch', cursor.branchKey, i)
        const jobId = `${context.executionId}:job:${cursor.parentStepIndex}:branch:${cursor.branchKey}:${i}`
        const meta = { stepKey, jobId, upstreamJobId }

        if (branchAction.type === 'wait_for_callback') {
          if (!jobLifecycle.onSuspendBranch) {
            branchFailed = true
            branchError = 'branch-local wait_for_callback requires execution_mode workflow_job_v1'
            failedAtBranchIndex = i
            break
          }
          await jobLifecycle.onSuspendBranch(
            {
              kind: 'condition_branch',
              parentStepIndex: cursor.parentStepIndex,
              branchKey: cursor.branchKey,
              branchActionIndex: i,
              stepKey,
              parentJobId: cursor.parentJobId,
              branchJobId: jobId,
              upstreamJobId,
              branchActionFingerprint: cursor.branchActionFingerprint,
            },
            branchAction,
          )
          branchSuspendedAgain = true
          break
        }
        if (
          branchAction.type === 'condition_branch' ||
          branchAction.type === 'parallel_branch' ||
          branchAction.type === 'start_approval'
        ) {
          branchFailed = true
          branchError = `${branchAction.type} is not supported inside a condition_branch`
          failedAtBranchIndex = i
          break
        }

        await jobLifecycle.onStart(cursor.parentStepIndex, branchAction, meta)
        const branchActionResult = await this.executeSingleAction(branchAction, context, {
          structuralPath: stepKey,
          rootExecutionId: context.rootExecutionId ?? context.executionId,
          kind: context.ledgerKind,
        })
        await jobLifecycle.onSettled(cursor.parentStepIndex, branchAction, branchActionResult, meta)
        upstreamJobId = jobId
        if (branchActionResult.status === 'failed') {
          branchFailed = true
          branchError = branchActionResult.error ?? `Branch action ${i} failed`
          failedAtBranchIndex = i
          break
        }
      }

      if (branchSuspendedAgain) {
        execution.duration = (execution.duration ?? 0) + (Date.now() - startTime)
        return execution
      }

      // On branch-tail failure, fail-stop the REMAINING selected-branch actions as `skipped` C1
      // jobs (branch keys), mirroring the initial executeConditionBranch — keeps the branch job
      // plane complete instead of leaving downstream branch work invisible.
      if (branchFailed && failedAtBranchIndex >= 0) {
        for (let j = failedAtBranchIndex + 1; j < branchActions.length; j++) {
          const skippedStepKey = branchChildStepKey(cursor.parentStepIndex, 'branch', cursor.branchKey, j)
          const skippedJobId = `${context.executionId}:job:${cursor.parentStepIndex}:branch:${cursor.branchKey}:${j}`
          await jobLifecycle.onSkipped(cursor.parentStepIndex, branchActions[j], {
            stepKey: skippedStepKey,
            jobId: skippedJobId,
            upstreamJobId,
          })
          upstreamJobId = skippedJobId
        }
      }

      // 3. Settle the parent condition_branch job + push its step result.
      const parentStepResult: AutomationStepResult = branchFailed
        ? {
            actionType: 'condition_branch',
            status: 'failed',
            error: branchError ?? 'Branch tail failed',
            output: { selectedBranchKey: cursor.branchKey },
            durationMs: 0,
          }
        : {
            actionType: 'condition_branch',
            status: 'success',
            output: { selectedBranchKey: cursor.branchKey, matched: true },
            durationMs: 0,
          }
      execution.steps.push(parentStepResult)
      await jobLifecycle.onSettled(cursor.parentStepIndex, parentAction, parentStepResult, {
        jobId: cursor.parentJobId,
        stepKey: topLevelStepKey(cursor.parentStepIndex),
      })

      // 4. Top-level tail: continue on success; on failure, fail-stop the remaining top-level
      // actions as `skipped` (job plane + legacy steps), mirroring executeActions' parent-failure skip.
      if (!branchFailed) {
        const { suspended } = await this.executeActions(
          rule.actions, context, execution.steps, jobLifecycle, cursor.parentStepIndex + 1,
        )
        if (suspended) {
          execution.duration = (execution.duration ?? 0) + (Date.now() - startTime)
          return execution
        }
      } else {
        for (let k = cursor.parentStepIndex + 1; k < rule.actions.length; k++) {
          await jobLifecycle.onSkipped(k, rule.actions[k])
          execution.steps.push({ actionType: rule.actions[k].type, status: 'skipped', durationMs: 0 })
        }
      }

      const hasFailed = execution.steps.some((step) => step.status === 'failed')
      const allSkipped = execution.steps.length > 0 && execution.steps.every((step) => step.status === 'skipped')
      execution.status = hasFailed ? 'failed' : allSkipped ? 'skipped' : 'success'
      if (hasFailed) {
        execution.error = execution.steps.find((step) => step.status === 'failed')?.error ?? 'Action failed'
      }
    } catch (err) {
      execution.status = 'failed'
      execution.error = err instanceof Error ? err.message : String(err)
    }

    execution.duration = (execution.duration ?? 0) + (Date.now() - startTime)
    execution.finishedAt = new Date().toISOString()
    return execution
  }

  /**
   * Execute actions in sequence. Stop on first failure.
   */
  private async executeActions(
    actions: AutomationAction[],
    context: ExecutionContext,
    results: AutomationStepResult[],
    jobLifecycle?: ActionJobLifecycle,
    startIndex = 0,
  ): Promise<{ suspended: boolean }> {
    let nextTopLevelUpstreamJobId: string | null | undefined
    // After a failure nothing but reads and conversions runs, however the steps are configured.
    let readsOnly = false
    // Neither kind of resume can reconstruct the inputs of a branch plan, even for its top-level tail.
    const lostInputs = startIndex > 0 && scopedSteps(actions).some((step) => step.scope)

    for (let index = startIndex; index < actions.length; index++) {
      const action = actions[index]
      if (readsOnly && !isReadStepType(action.type)) {
        if (jobLifecycle) await jobLifecycle.onSkipped(index, action)
        results.push({ actionType: action.type, status: 'skipped', durationMs: 0 })
        continue
      }
      const topLevelMeta = nextTopLevelUpstreamJobId !== undefined
        ? { upstreamJobId: nextTopLevelUpstreamJobId }
        : undefined
      nextTopLevelUpstreamJobId = undefined

      if (context.dispatchMode === 'simulate' && simulationDisposition(action.type) === 'simulate') {
        if (jobLifecycle) await jobLifecycle.onStart(index, action, topLevelMeta)
        const result = simulatedStep(action, context)
        results.push(result)
        if (jobLifecycle) await jobLifecycle.onSettled(index, action, result)
        if (result.status === 'failed') {
          for (let i = index + 1; i < actions.length; i++) {
            if (jobLifecycle) await jobLifecycle.onSkipped(i, actions[i])
            results.push({ actionType: actions[i].type, status: 'skipped', durationMs: 0 })
          }
          break
        }
        continue
      }

      // A6-2 suspend point: a `wait_for_callback` in an opted-in rule suspends here.
      if (action.type === 'wait_for_callback') {
        if (jobLifecycle?.onSuspend) {
          // Persist the suspension + a `suspended` C1 job (D2 out-of-band), then STOP. No legacy
          // step result is pushed for the wait yet — it settles to `success` on resume (D2).
          await jobLifecycle.onSuspend(index, action)
          return { suspended: true }
        }
        // D7 fail-closed: a legacy rule (no job plane) cannot suspend → fail the step + skip the rest.
        results.push({
          actionType: 'wait_for_callback',
          status: 'failed',
          error: 'wait_for_callback requires execution_mode workflow_job_v1',
          durationMs: 0,
        })
        for (let i = index + 1; i < actions.length; i++) {
          results.push({ actionType: actions[i].type, status: 'skipped', durationMs: 0 })
        }
        return { suspended: false }
      }

      // W6-1 approval bridge. The completion event, not an admin token, resumes the tail.
      if (action.type === 'start_approval') {
        if (jobLifecycle?.onStartApproval) {
          const approvalResult = await jobLifecycle.onStartApproval(index, action, context)
          if (approvalResult.suspended) return { suspended: true }
          const result = approvalResult.result ?? {
            actionType: 'start_approval',
            status: 'success',
            durationMs: 0,
          }
          results.push(result)
          if (result.status === 'failed') {
            for (let i = index + 1; i < actions.length; i++) {
              await jobLifecycle.onSkipped(i, actions[i])
              results.push({ actionType: actions[i].type, status: 'skipped', durationMs: 0 })
            }
            break
          }
          continue
        }
        results.push({
          actionType: 'start_approval',
          status: 'failed',
          error: 'start_approval requires execution_mode workflow_job_v1',
          durationMs: 0,
        })
        for (let i = index + 1; i < actions.length; i++) {
          results.push({ actionType: actions[i].type, status: 'skipped', durationMs: 0 })
        }
        return { suspended: false }
      }

      // A6-3-1 exclusive branch. It requires the persisted job plane so nested
      // branch jobs can be observed as C1 jobs; legacy/off-path rules fail closed.
      if (action.type === 'condition_branch') {
        if (!jobLifecycle) {
          results.push({
            actionType: 'condition_branch',
            status: 'failed',
            error: 'condition_branch requires execution_mode workflow_job_v1',
            durationMs: 0,
          })
          for (let i = index + 1; i < actions.length; i++) {
            results.push({ actionType: actions[i].type, status: 'skipped', durationMs: 0 })
          }
          return { suspended: false }
        }

        await jobLifecycle.onStart(index, action, topLevelMeta)
        const branchResult = await this.executeConditionBranch(index, action, context, jobLifecycle)
        if (branchResult.suspended) {
          // A6-3-3 branch-local wait: the branch persisted its suspended child + the
          // suspension row. The parent condition_branch job stays `running`; admin resume
          // settles it after the branch tail. Stop the execution here.
          return { suspended: true }
        }
        const branchStepResult = branchResult.result
        if (!branchStepResult) {
          throw new Error('condition_branch returned neither a suspension nor a result')
        }
        results.push(branchStepResult)
        await jobLifecycle.onSettled(index, action, branchStepResult)

        if (branchStepResult.status === 'failed') {
          for (let i = index + 1; i < actions.length; i++) {
            await jobLifecycle.onSkipped(i, actions[i])
            results.push({ actionType: actions[i].type, status: 'skipped', durationMs: 0 })
          }
          break
        }

        nextTopLevelUpstreamJobId = branchResult.lastJobId
        continue
      }

      // A6-3-4 / W3-1 parallel branch. V1 is graph-shaped fan-out + join-all:
      // every branch is attempted, the parent join job settles only after every
      // branch is terminal, and the next top-level action upstreams from the
      // parent join job (not an arbitrary child).
      if (action.type === 'parallel_branch') {
        if (!jobLifecycle) {
          results.push({
            actionType: 'parallel_branch',
            status: 'failed',
            error: 'parallel_branch requires execution_mode workflow_job_v1',
            durationMs: 0,
          })
          for (let i = index + 1; i < actions.length; i++) {
            results.push({ actionType: actions[i].type, status: 'skipped', durationMs: 0 })
          }
          return { suspended: false }
        }

        await jobLifecycle.onStart(index, action, topLevelMeta)
        const parallelResult = await this.executeParallelBranch(index, action, context, jobLifecycle)
        results.push(parallelResult.result)
        await jobLifecycle.onSettled(index, action, parallelResult.result)

        if (parallelResult.result.status === 'failed') {
          for (let i = index + 1; i < actions.length; i++) {
            await jobLifecycle.onSkipped(i, actions[i])
            results.push({ actionType: actions[i].type, status: 'skipped', durationMs: 0 })
          }
          break
        }

        nextTopLevelUpstreamJobId = parallelResult.joinJobId
        continue
      }

      // A6-1 fail-closed: onStart runs BEFORE the inner try, so a job-create failure propagates
      // to execute()'s outer catch (execution fails) — and the action's side effect never runs.
      if (jobLifecycle) await jobLifecycle.onStart(index, action, topLevelMeta)
      // #4196 Class-A identity — the SAME canonical top-level step-key the job/fingerprint plane uses.
      const result = lostInputs && (action.type === 'call_connection' || action.type === 'transform_records')
        ? connectionStepResult(action.type, buildStepOutput({
            outcome: 'not_started', reason: 'input_unresolved', counts: { rows: 0, columns: 0, bytes: 0 },
            capReached: false, complete: false, durationMs: 0,
          }))
        : await this.executeSingleAction(action, context, {
            structuralPath: topLevelStepKey(index),
            rootExecutionId: context.rootExecutionId ?? context.executionId,
            kind: context.ledgerKind,
          })

      results.push(result)

      // A6-1 fail-closed: onSettled runs AFTER the inner try/catch (+durationMs +dingtalk) — i.e.
      // OUTSIDE it — so a job-UPDATE failure propagates to execute()'s outer catch (execution
      // fails) rather than being swallowed into a failed step. The action's side effect already
      // ran by here, so this is the "must not pretend the action didn't run" case.
      if (jobLifecycle) await jobLifecycle.onSettled(index, action, result)

      if (result.status === 'failed' && !lostInputs && continuesAfterFailure(action, (result.output as { reason?: unknown } | undefined)?.reason)) {
        readsOnly = true
        continue
      }

      // Stop on failure
      if (result.status === 'failed') {
        // Mark remaining actions as skipped
        for (let i = results.length; i < actions.length; i++) {
          if (jobLifecycle) await jobLifecycle.onSkipped(i, actions[i])
          results.push({
            actionType: actions[i].type,
            status: 'skipped',
            durationMs: 0,
          })
        }
        break
      }
    }

    return { suspended: false }
  }

  private async executeParallelBranch(
    stepIndex: number,
    action: AutomationAction,
    context: ExecutionContext,
    jobLifecycle: ActionJobLifecycle,
  ): Promise<{ result: AutomationStepResult; joinJobId: string }> {
    const startMs = Date.now()
    const parentJobId = `${context.executionId}:job:${stepIndex}`
    const validation = validateParallelBranchRuntimeConfig(action.config)
    const childJobIds: string[] = []
    const resolvedBranchKeys: string[] = []
    const failedBranchKeys: string[] = []
    const skippedBranchKeys: string[] = []
    const branchStatuses: Record<string, 'resolved' | 'failed' | 'skipped'> = {}
    const branchLabels: Record<string, string> = {}

    if ('error' in validation) {
      return {
        joinJobId: parentJobId,
        result: {
          actionType: 'parallel_branch',
          status: 'failed',
          error: validation.error,
          durationMs: Date.now() - startMs,
        },
      }
    }

    const branches = validation.branches
    for (const branch of branches) {
      const branchKey = branch.key
      const branchLabel = branch.label
      const branchActions = branch.actions

      if (branchLabel) branchLabels[branchKey] = branchLabel

      let upstreamJobId: string | null = parentJobId
      let branchFailed = false
      for (let actionIndex = 0; actionIndex < branchActions.length; actionIndex++) {
        const branchAction = branchActions[actionIndex]
        const stepKey = branchChildStepKey(stepIndex, 'parallel', branchKey, actionIndex)
        const jobId = `${context.executionId}:job:${stepIndex}:parallel:${branchKey}:${actionIndex}`
        const meta = { stepKey, jobId, upstreamJobId }
        childJobIds.push(jobId)

        await jobLifecycle.onStart(stepIndex, branchAction, meta)
        const branchActionResult = await this.executeSingleAction(branchAction, context, {
          structuralPath: stepKey,
          rootExecutionId: context.rootExecutionId ?? context.executionId,
          kind: context.ledgerKind,
        })
        await jobLifecycle.onSettled(stepIndex, branchAction, branchActionResult, meta)

        upstreamJobId = jobId

        if (branchActionResult.status === 'failed') {
          branchFailed = true
          for (let skippedIndex = actionIndex + 1; skippedIndex < branchActions.length; skippedIndex++) {
            const skippedAction = branchActions[skippedIndex]
            const skippedStepKey = branchChildStepKey(stepIndex, 'parallel', branchKey, skippedIndex)
            const skippedJobId = `${context.executionId}:job:${stepIndex}:parallel:${branchKey}:${skippedIndex}`
            await jobLifecycle.onSkipped(stepIndex, skippedAction, {
              stepKey: skippedStepKey,
              jobId: skippedJobId,
              upstreamJobId,
            })
            childJobIds.push(skippedJobId)
            upstreamJobId = skippedJobId
          }
          failedBranchKeys.push(branchKey)
          branchStatuses[branchKey] = 'failed'
          break
        }
      }

      if (!branchFailed) {
        resolvedBranchKeys.push(branchKey)
        branchStatuses[branchKey] = 'resolved'
      }
    }

    const output: Record<string, unknown> = {
      joinMode: 'all',
      branchCount: branches.length,
      childJobIds,
      resolvedBranchKeys,
      failedBranchKeys,
      skippedBranchKeys,
      branchStatuses,
    }
    if (Object.keys(branchLabels).length > 0) output.branchLabels = branchLabels

    return {
      joinJobId: parentJobId,
      result: {
        actionType: 'parallel_branch',
        status: failedBranchKeys.length > 0 ? 'failed' : 'success',
        ...(failedBranchKeys.length > 0 ? { error: `parallel_branch failed branches: ${failedBranchKeys.join(', ')}` } : {}),
        output,
        durationMs: Date.now() - startMs,
      },
    }
  }

  private async executeConditionBranch(
    stepIndex: number,
    action: AutomationAction,
    context: ExecutionContext,
    lifecycle: ActionJobLifecycle,
  ): Promise<{
    // A6-3-3: `suspended` is set when a branch-local `wait_for_callback` suspended the
    // execution mid-branch; `cursor` then carries the resume position. Otherwise `result`
    // is the settled condition_branch step result (one is always present).
    suspended?: boolean
    result?: AutomationStepResult
    lastJobId: string
    cursor?: ConditionBranchResumeCursor
  }> {
    const startMs = Date.now()
    const parentJobId = `${context.executionId}:job:${stepIndex}`
    const config = action.config as {
      branches?: Array<{
        key?: unknown
        label?: unknown
        conditions?: ConditionGroup
        actions?: AutomationAction[]
      }>
      defaultBranch?: {
        key?: unknown
        label?: unknown
        actions?: AutomationAction[]
      } | null
    }
    const branches = Array.isArray(config.branches) ? config.branches : []
    let selected: typeof branches[number] | null = null
    let matched = false

    try {
      // #4b: branch conditions compare by field type exactly like the rule's top-level conditions.
      const conditionOptions = await this.conditionEvaluationOptions(context)
      selected = matchBranch({ branches }, context.recordData, conditionOptions, (reference) => resolveStepCondition(context.executionId, stepIndex, reference))
      matched = selected !== null
    } catch (error) {
      return {
        lastJobId: parentJobId,
        result: {
          actionType: 'condition_branch',
          status: 'failed',
          error: error instanceof Error ? error.message : String(error),
          durationMs: Date.now() - startMs,
        },
      }
    }

    if (!selected && config.defaultBranch) {
      selected = config.defaultBranch
    }

    const selectedBranchKey = typeof selected?.key === 'string' ? selected.key : null
    const selectedBranchLabel = typeof selected?.label === 'string' ? selected.label : undefined
    const branchActions = Array.isArray(selected?.actions) ? selected.actions : []
    const output: Record<string, unknown> = {
      selectedBranchKey,
      matched,
    }
    if (selectedBranchLabel) output.selectedBranchLabel = selectedBranchLabel
    // The run log shows a branch as one step. A branch that reads also says how each of its steps ended; what a read or
    // conversion puts out is values-free (a reason and counts), and no other step's output is copied here.
    const branchSteps: Array<{ actionType: string; status: AutomationStepResult['status']; output?: unknown }> = []
    const reads = branchActions.some(({ type }) => isReadStepType(type))
    if (reads) output.branchSteps = branchSteps
    const jobLifecycle: ActionJobLifecycle = !reads ? lifecycle : {
      ...lifecycle,
      onSettled: (index, branchAction, result, meta) => {
        branchSteps.push({
          actionType: branchAction.type,
          status: result.status,
          ...(isReadStepType(branchAction.type) && result.output !== undefined ? { output: result.output } : {}),
        })
        return lifecycle.onSettled(index, branchAction, result, meta)
      },
      onSkipped: (index, branchAction, meta) => {
        branchSteps.push({ actionType: branchAction.type, status: 'skipped' })
        return lifecycle.onSkipped(index, branchAction, meta)
      },
    }

    if (!selected || branchActions.length === 0) {
      return {
        lastJobId: parentJobId,
        result: {
          actionType: 'condition_branch',
          status: 'success',
          output,
          durationMs: Date.now() - startMs,
        },
      }
    }

    if (!selectedBranchKey) {
      return {
        lastJobId: parentJobId,
        result: {
          actionType: 'condition_branch',
          status: 'failed',
          error: 'condition_branch selected branch key is invalid',
          output,
          durationMs: Date.now() - startMs,
        },
      }
    }

    let upstreamJobId: string | null = parentJobId
    let lastJobId = parentJobId
    let continuedError: string | undefined
    for (let actionIndex = 0; actionIndex < branchActions.length; actionIndex++) {
      const branchAction = branchActions[actionIndex]
      const stepKey = `${stepIndex}.branch.${selectedBranchKey}.${actionIndex}`
      const jobId = `${context.executionId}:job:${stepIndex}:branch:${selectedBranchKey}:${actionIndex}`
      const meta = { stepKey, jobId, upstreamJobId }

      if (continuedError !== undefined && !isReadStepType(branchAction.type)) {
        await jobLifecycle.onSkipped(stepIndex, branchAction, meta)
        upstreamJobId = jobId
        lastJobId = jobId
        continue
      }
      if (context.dispatchMode === 'simulate' && simulationDisposition(branchAction.type) === 'simulate') {
        await jobLifecycle.onStart(stepIndex, branchAction, meta)
        const branchActionResult = simulatedStep(branchAction, context)
        await jobLifecycle.onSettled(stepIndex, branchAction, branchActionResult, meta)
        lastJobId = jobId
        upstreamJobId = jobId
        if (branchActionResult.status === 'failed') {
          for (let skippedIndex = actionIndex + 1; skippedIndex < branchActions.length; skippedIndex++) {
            const skippedAction = branchActions[skippedIndex]
            const skippedStepKey = `${stepIndex}.branch.${selectedBranchKey}.${skippedIndex}`
            const skippedJobId = `${context.executionId}:job:${stepIndex}:branch:${selectedBranchKey}:${skippedIndex}`
            await jobLifecycle.onSkipped(stepIndex, skippedAction, {
              stepKey: skippedStepKey,
              jobId: skippedJobId,
              upstreamJobId,
            })
            upstreamJobId = skippedJobId
            lastJobId = skippedJobId
          }
          return {
            lastJobId,
            result: {
              actionType: 'condition_branch',
              status: 'failed',
              error: branchActionResult.error ?? `Branch action ${actionIndex} failed`,
              output,
              durationMs: Date.now() - startMs,
            },
          }
        }
        continue
      }

      if (branchAction.type === 'wait_for_callback') {
        // A6-3-3 branch-local suspend. Fail closed if no resume capability (shouldn't happen:
        // condition_branch already requires workflow_job_v1, which supplies onSuspendBranch).
        if (!jobLifecycle.onSuspendBranch) {
          return {
            lastJobId,
            result: {
              actionType: 'condition_branch',
              status: 'failed',
              error: 'branch-local wait_for_callback requires execution_mode workflow_job_v1',
              output,
              durationMs: Date.now() - startMs,
            },
          }
        }
        const cursor: ConditionBranchResumeCursor = {
          kind: 'condition_branch',
          parentStepIndex: stepIndex,
          branchKey: selectedBranchKey,
          branchActionIndex: actionIndex,
          stepKey,
          parentJobId,
          branchJobId: jobId,
          upstreamJobId,
          branchActionFingerprint: computeActionFingerprint(branchActions),
        }
        // Persists the branch suspension row + a `suspended` branch-child C1 job, then STOP.
        // The parent condition_branch job stays `running`; resume settles it (scope-gate §4.3).
        await jobLifecycle.onSuspendBranch(cursor, branchAction)
        return { suspended: true, cursor, lastJobId }
      }

      if (branchAction.type === 'condition_branch') {
        const failed: AutomationStepResult = {
          actionType: 'condition_branch',
          status: 'failed',
          error: 'Nested condition_branch is not supported in A6-3-1',
          output,
          durationMs: Date.now() - startMs,
        }
        return { result: failed, lastJobId }
      }

      await jobLifecycle.onStart(stepIndex, branchAction, meta)
      const branchActionResult = await this.executeSingleAction(branchAction, context, {
        structuralPath: stepKey,
        rootExecutionId: context.rootExecutionId ?? context.executionId,
        kind: context.ledgerKind,
      })
      await jobLifecycle.onSettled(stepIndex, branchAction, branchActionResult, meta)
      lastJobId = jobId
      upstreamJobId = jobId

      if (branchActionResult.status === 'failed') {
        if (continuesAfterFailure(branchAction, (branchActionResult.output as { reason?: unknown } | undefined)?.reason)) {
          continuedError ??= branchActionResult.error ?? `Branch action ${actionIndex} failed`
          continue
        }
        for (let skippedIndex = actionIndex + 1; skippedIndex < branchActions.length; skippedIndex++) {
          const skippedAction = branchActions[skippedIndex]
          const skippedStepKey = `${stepIndex}.branch.${selectedBranchKey}.${skippedIndex}`
          const skippedJobId = `${context.executionId}:job:${stepIndex}:branch:${selectedBranchKey}:${skippedIndex}`
          await jobLifecycle.onSkipped(stepIndex, skippedAction, {
            stepKey: skippedStepKey,
            jobId: skippedJobId,
            upstreamJobId,
          })
          upstreamJobId = skippedJobId
          lastJobId = skippedJobId
        }
        return {
          lastJobId,
          result: {
            actionType: 'condition_branch',
            status: 'failed',
            error: branchActionResult.error ?? `Branch action ${actionIndex} failed`,
            output,
            durationMs: Date.now() - startMs,
          },
        }
      }
    }

    return {
      lastJobId,
      result: {
        actionType: 'condition_branch',
        status: continuedError === undefined ? 'success' : 'failed',
        ...(continuedError !== undefined ? { error: continuedError } : {}),
        output,
        durationMs: Date.now() - startMs,
      },
    }
  }

  /**
   * B1-a1: run a SINGLE action with a caller-built context, reusing the exact
   * per-action dispatch (`executeSingleAction`) — same handlers, same audit
   * hooks — as the rule-triggered path, WITHOUT the rule-execution/job shell.
   * Used by the button/run route so a button click is NOT a parallel execution
   * path. The CALLER is responsible for dispatch-time authorization (visibility
   * != executability — re-evaluate the underlying action's own gate as the
   * actor, server-side) and for writing the audit row.
   */
  async runSingleAction(
    action: AutomationAction,
    context: ExecutionContext,
  ): Promise<AutomationStepResult> {
    // #4196: NO Class-A claim here (identity undefined). A single ad-hoc action dispatch (a button
    // click / run route) is not a replayable EXECUTION action — it has no execution lineage root and no
    // retry semantics, so there is nothing to dedup against. Claiming here would need a lineage root that
    // does not exist for this path.
    return this.executeSingleAction(action, context, undefined)
  }

  private async executeSingleAction(
    action: AutomationAction,
    context: ExecutionContext,
    // #4196 Class-A identity. Every rule-driven call site passes its canonical step-key; the ad-hoc
    // single-action dispatch (runSingleAction) passes undefined → no claim. The four Class-A methods
    // claim-then-skip-on-duplicate; every other action ignores it.
    identity?: ClassAActionIdentity,
  ): Promise<AutomationStepResult> {
    if (context.dispatchMode === 'simulate' && simulationDisposition(action.type) === 'simulate') {
      return simulatedStep(action, context)
    }

    const startMs = Date.now()
    let result: AutomationStepResult

    try {
      // S3 fix round 1 (R4; ADR adr-stock-prep-project-sheets-20261008 §5 「对所有人生效，含管理员」): the
      // stock-preparation project overview is written ONLY by its plugin. The record actions below write
      // through bare SQL with no person capability in front of them (same-base create has no gate at all;
      // the cross-base gate checks base write only), so the clamp the capability resolvers apply never sees
      // them. Refused here, for every sheet the action could address — the trigger sheet, `targetSheetId`
      // and create's `sheetId` — before any write, read-only lookup excepted. An action whose candidate ids
      // cannot be an overview (the derived-id prefilter) issues no statement and runs exactly as before.
      const overviewRefusal = await this.refuseRecordActionOnStockPrepOverview(action, context)
      if (overviewRefusal) {
        result = overviewRefusal
      } else switch (action.type) {
        case 'update_record':
          result = await this.executeUpdateRecord(action.config, context, identity)
          break
        case 'create_record':
          result = await this.executeCreateRecord(action.config, context, identity)
          break
        case 'delete_record':
          result = await this.executeDeleteRecord(action.config, context, identity)
          break
        case 'send_webhook':
          // #4196 Class-B: thread the execution identity so send_webhook can take the two-phase
          // intent/outcome path when AUTOMATION_CLASSB_OUTBOUND_ENABLED is ON (flag OFF ⇒ identity ignored,
          // byte-identical). The other four send_* actions are a clearly-flagged follow-up (see PR body).
          result = await this.executeSendWebhook(action.config, context, identity)
          break
        case 'send_notification':
          result = await this.executeSendNotification(action.config, context)
          break
        case 'send_email':
          // #4196 Class-B follow-up: thread the execution identity so send_email can take the two-phase
          // intent/outcome path when AUTOMATION_CLASSB_OUTBOUND_ENABLED is ON (flag OFF ⇒ identity ignored,
          // byte-identical legacy send). The typed `config` is the same runtime object used for the §2.1
          // action-key, exactly as send_webhook passes its raw config.
          result = await this.executeSendEmail(action.config as unknown as SendEmailConfig, context, identity)
          break
        case 'send_dingtalk_group_message':
          result = await this.executeSendDingTalkGroupMessage(
            action.config as unknown as SendDingTalkGroupMessageConfig,
            context,
            identity,
          )
          break
        case 'send_dingtalk_person_message':
          result = await this.executeSendDingTalkPersonMessage(
            action.config as unknown as SendDingTalkPersonMessageConfig,
            context,
            identity,
          )
          break
        case 'send_dingtalk_approval_card':
          // #4196 Class-B follow-up: thread the raw config + execution identity so the approval card can take
          // the two-phase intent/outcome path when the flag is ON (flag OFF ⇒ both ignored, byte-identical).
          result = await this.executeSendDingTalkApprovalCard(context, action.config, identity)
          break
        case 'lock_record':
          result = await this.executeLockRecord(action.config, context, identity)
          break
        case 'start_approval':
          result = {
            actionType: 'start_approval',
            status: 'failed',
            error: 'start_approval requires execution_mode workflow_job_v1',
          }
          break
        case 'write_approval_form_values':
          // FWB activation (FWB0 lock): approval form-writeback into the rule's own sheet. Flag-gated
          // (skip while OFF), durable-chain-required, identity-required (D11), transaction-seam-required
          // (D9) — every precondition fails closed with zero writes.
          result = await this.executeWriteApprovalFormValuesAction(action.config, context, identity)
          break
        case 'record_click':
          // B1 button field — executor-owned INERT action. Records an auditable
          // click with ZERO business side effect (no record write, no outbound,
          // no job). The audit row is written by the caller (button/run route);
          // here we only return a succeeded step so the click runs through the
          // SAME dispatch as every other action (no parallel path).
          result = { actionType: 'record_click', status: 'success' }
          break
        case 'run_integration_job':
          // R-69 1b-ii (dry-run only, default OFF): intent (Tx A) → fenced job lease → heartbeat → port with
          // timeout | shutdown | lostSignal → settle → fenced Tx B. The identity is required (the intent row
          // is ALWAYS written for this action, independent of AUTOMATION_CLASSB_OUTBOUND_ENABLED).
          result = await this.executeRunIntegrationJob(action.config, context, identity)
          break
        case 'call_connection':
          // iPaaS S3-a2 (default OFF): every outcome but `completed` fails the step, which stops the rule.
          result = await this.executeCallConnection(action.config, context, identity)
          break
        case 'transform_records':
          result = connectionStepResult('transform_records', (await runTransformRecordsStep({
            config: action.config, executionId: context.executionId, stepPath: identity?.structuralPath,
          }, this.deps.loadTransformRecord ?? loadTransformRecord)).output)
          break
        default:
          result = {
            actionType: action.type,
            status: 'failed',
            error: `Unknown action type: ${action.type}`,
          }
      }
    } catch (err) {
      result = {
        actionType: action.type,
        status: 'failed',
        error: err instanceof Error ? err.message : String(err),
      }
    }

    result.durationMs = Date.now() - startMs

    if (action.type === 'send_dingtalk_group_message' && result.status === 'failed') {
      // An unresolved destination must not start a second send to the rule creator.
      if (isMultiOrgStrict() && result.error?.startsWith(DINGTALK_DESTINATIONS_NOT_FOUND)) return result
      let failureAlert: Record<string, unknown>
      try {
        failureAlert = await this.notifyRuleCreatorOfDingTalkGroupFailure(result, context)
      } catch (error) {
        failureAlert = {
          status: 'failed',
          reason: redactDingTalkFailureAlertText(error instanceof Error ? error.message : String(error)),
        }
      }
      result.output = mergeFailureAlertOutput(result.output, failureAlert)
    }

    return result
  }

  /**
   * S3 fix round 1 (R4) — the automation half of the stock-preparation overview's read-only guarantee.
   * Returns a failed step (values-free: a fixed code + sentence, no id) when a RECORD action could write an
   * overview sheet, else null. Candidate sheets are every id the action may address: the trigger sheet
   * (the same-base default target of update / delete / lock / form write-back), `config.targetSheetId`
   * (cross-base update / delete / lock) and `config.sheetId` (create's target, same- or cross-base). Over-
   * refusing a rule whose TRIGGER is the overview is deliberate: nobody may author automations there
   * (`canManageAutomation` is clamped), so such a rule can only predate the stamp.
   * In compatibility mode, no candidate in the derived-id namespace means no statement.
   */
  private async refuseRecordActionOnStockPrepOverview(
    action: AutomationAction,
    context: ExecutionContext,
  ): Promise<AutomationStepResult | null> {
    if (!STOCK_PREP_OVERVIEW_GUARDED_ACTIONS.has(action.type)) return null
    const config = isPlainRecord(action.config) ? action.config : {}
    let candidates = [context.sheetId, config.targetSheetId, config.sheetId]
      .filter((value): value is string => typeof value === 'string' && value.length > 0)
    // Check the actual destination before a sheet-specific refusal could identify it.
    if (isMultiOrgStrict()) {
      const org = await actingForSheet(this.deps.queryFn, context.sheetId)
      const inside = await sheetsInsideFence(this.deps.queryFn, candidates, org)
      const target = action.type === 'create_record' ? config.sheetId
        : action.type === 'write_approval_form_values' ? context.sheetId : config.targetSheetId
      const sheetId = typeof target === 'string' && target ? target : context.sheetId
      if (!inside.has(context.sheetId) || !inside.has(sheetId)) {
        const error = action.type === 'write_approval_form_values'
          ? 'fwb_rejected:target_schema' : missingAutomationTargetMessage(sheetId)
        return { actionType: action.type, status: 'failed', error }
      }
      candidates = candidates.filter(id => inside.has(id))
    }
    const overviews = await loadStockPreparationOverviewSheetIds(this.deps.queryFn, candidates)
    if (overviews.size === 0) return null
    return { actionType: action.type, status: 'failed', error: STOCK_PREP_OVERVIEW_AUTOMATION_REFUSAL }
  }

  /**
   * 备料 option B (human-write-lock.ts): `update_record` / `create_record` write `meta_records` with bare SQL on
   * behalf of a rule a PERSON authored, so they must not write a column only the PLM pull may write. Checked at
   * EXECUTION (not only at rule save), so a rule saved before the column was marked is refused too, and only the
   * steps that actually name a locked column are affected. A failed step with the closed code; values-free log
   * (counts and the fixed code only). Runs before any claim / write, read-only lookup only.
   */
  private async refuseHumanWriteLockedTargets(
    actionType: 'update_record' | 'create_record',
    sheetId: string,
    fieldIds: string[],
    context: ExecutionContext,
  ): Promise<AutomationStepResult | null> {
    const locked = await findHumanWriteLockedFieldIds(this.deps.queryFn, sheetId, fieldIds)
    if (locked.length === 0) return null
    logger.warn('Automation step refused: it writes a human-write-locked column', {
      code: 'FIELD_READONLY_PLM_SYSTEM',
      actionType,
      ruleId: context.ruleId,
      lockedFieldCount: locked.length,
    })
    return { actionType, status: 'failed', error: HUMAN_WRITE_LOCK_AUTOMATION_REFUSAL }
  }

  private async notifyRuleCreatorOfDingTalkGroupFailure(
    failedStep: AutomationStepResult,
    context: ExecutionContext,
  ): Promise<Record<string, unknown>> {
    const ruleCreatorId = typeof context.ruleCreatedBy === 'string' ? context.ruleCreatedBy.trim() : ''
    const subject = 'MetaSheet DingTalk group delivery failed'
    const content = [
      'A DingTalk group automation message failed.',
      `Rule: ${context.ruleId}`,
      `Sheet: ${context.sheetId}`,
      context.recordId ? `Record: ${context.recordId}` : '',
      `Error: ${redactDingTalkFailureAlertText(failedStep.error ?? 'Unknown DingTalk group delivery failure')}`,
    ].filter(Boolean).join('\n')

    if (!ruleCreatorId) {
      return { status: 'skipped', reason: 'missing_rule_creator' }
    }

    const { actingOrgId } = await actingForSheet(this.deps.queryFn, context.sheetId)
    const recipientResult = isMultiOrgStrict()
      ? await readDingTalkRecipientsInOrg(this.deps.queryFn, [ruleCreatorId], actingOrgId)
      : await this.deps.queryFn(
      // DT-OPS-04: the rule creator's userid is only meaningful inside their own corp, so
      // carry the integration they are bound under and notify them with its credentials.
      `SELECT u.id AS local_user_id,
              linked.external_user_id AS dingtalk_user_id,
              linked.integration_id AS integration_id
         FROM users u
         LEFT JOIN LATERAL (
           SELECT a.external_user_id, a.integration_id::text AS integration_id
             FROM directory_account_links l
             JOIN directory_accounts a ON a.id = l.directory_account_id
            WHERE l.local_user_id = u.id
              AND l.link_status = 'linked'
              AND a.provider = 'dingtalk'
              AND a.is_active = TRUE
            ORDER BY a.updated_at DESC
            LIMIT 1
         ) linked ON TRUE
        WHERE u.id = $1
          AND u.is_active = TRUE
        LIMIT 1`,
      [ruleCreatorId],
    )
    const row = (recipientResult.rows[0] ?? null) as Record<string, unknown> | null
    const dingtalkUserId = typeof row?.dingtalk_user_id === 'string' ? row.dingtalk_user_id.trim() : ''
    const ruleCreatorIntegrationId = typeof row?.integration_id === 'string' ? row.integration_id.trim() : ''

    if (!row || !dingtalkUserId) {
      await recordDingTalkPersonDeliverySafely(this.deps.queryFn, {
        localUserId: ruleCreatorId,
        sourceType: 'automation',
        subject,
        content,
        success: false,
        status: 'skipped',
        errorMessage: 'Rule creator DingTalk account is not linked or user is inactive',
        automationRuleId: context.ruleId,
        recordId: context.recordId,
        initiatedBy: context.actorId ?? null,
        orgId: actingOrgId,
      })
      return { status: 'skipped', reason: 'rule_creator_not_linked' }
    }

    try {
      const messageConfig = isMultiOrgStrict()
        ? await readDingTalkMessageConfigFromRuntime(ruleCreatorIntegrationId || undefined, { orgId: actingOrgId })
        : await readDingTalkMessageConfigFromRuntime(ruleCreatorIntegrationId || undefined)
      const accessToken = await fetchDingTalkAppAccessToken(messageConfig, { fetchFn: this.deps.fetchFn })
      const result = await sendDingTalkWorkNotification(
        accessToken,
        {
          userIds: [dingtalkUserId],
          title: subject,
          content,
        },
        messageConfig,
        { fetchFn: this.deps.fetchFn },
      )
      await recordDingTalkPersonDeliverySafely(this.deps.queryFn, {
        localUserId: ruleCreatorId,
        dingtalkUserId,
        sourceType: 'automation',
        subject,
        content,
        success: true,
        status: 'success',
        httpStatus: 200,
        responseBody: stringifyResponseBody(result.raw),
        automationRuleId: context.ruleId,
        recordId: context.recordId,
        initiatedBy: context.actorId ?? null,
        orgId: actingOrgId,
      })
      return { status: 'success', notifiedUsers: 1 }
    } catch (error) {
      const httpStatus = error instanceof DingTalkRequestError ? error.statusCode : error instanceof DingTalkBusinessError ? 200 : null
      const responseBody = error instanceof DingTalkRequestError
        ? stringifyResponseBody(error.responseBody)
        : error instanceof DingTalkBusinessError
          ? stringifyResponseBody(error.responseBody)
          : null
      const errorMessage = redactDingTalkFailureAlertText(error instanceof Error ? error.message : String(error))
      // PR #4046 Phase B: an outcome-unknown send (transport marker) is recorded as the DISTINCT
      // `outcome_unknown` telemetry state — the alert may well have reached the rule creator; it
      // is never auto-resent and must not read as a definite failure.
      await recordDingTalkPersonDeliverySafely(this.deps.queryFn, {
        localUserId: ruleCreatorId,
        dingtalkUserId,
        sourceType: 'automation',
        subject,
        content,
        success: false,
        status: isDingTalkOutcomeUnknown(error) ? 'outcome_unknown' : 'failed',
        httpStatus,
        responseBody,
        errorMessage,
        automationRuleId: context.ruleId,
        recordId: context.recordId,
        initiatedBy: context.actorId ?? null,
        orgId: actingOrgId,
      })
      return { status: 'failed', reason: errorMessage }
    }
  }

  // ── ②b cross-base write-gate (shared by create_record + update_record) ────

  /**
   * Resolve a record sheet's base_id via the executor's queryFn. Returns `undefined` for a missing OR
   * SOFT-DELETED sheet (caller treats as an unresolvable target → fail-closed), `null` for a legacy/null
   * base. NIT-1: the `deleted_at IS NULL` filter ensures a soft-deleted target sheet resolves to "no row"
   * so a cross-base write into a logically-deleted sheet cannot resolve a target base (mirrors the REST
   * record-create guard at record-service.ts). The state is unreachable today (sheets are hard-deleted)
   * but this hardens against a future sheet-soft-delete feature.
   */
  private async resolveSheetBaseId(
    sheetId: string,
    queryFn: AutomationDeps['queryFn'],
  ): Promise<string | null | undefined> {
    const res = await queryFn('SELECT base_id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL', [sheetId])
    const row = (res.rows as Array<{ base_id?: unknown }>)[0]
    if (!row) return undefined
    return typeof row.base_id === 'string' ? row.base_id : null
  }

  /**
   * ②b write-gate: decide whether a record-mutating action's resolved target sheet is a CROSS-BASE
   * write, and if so enforce the governed contract. Same-base (target sheet base === trigger base,
   * null-aware) → `{ crossBase: false }` with NO new gate (zero regression). Cross-base → ALL of:
   *   1. an explicit `targetBaseId` is provided AND `targetBaseId === target sheet's actual base_id`
   *      (claim == truth; mirrors the §2a.2 link wall's `claimed === actualForeignBaseId`). A cross-base
   *      write WITHOUT `targetBaseId`, or with a mismatched one → reject (closes the §1.3 ungated hole).
   *   2. The effective actor can write the target base from the trigger sheet's organization. The actor is
   *      the TRIGGER actor (RATIFIED decision 2); a null actorId (e.g. scheduled trigger) fails this
   *      because `resolveBaseWritable` is fail-closed on no userId. NO fallback to the rule owner.
   * Returns a discriminated result; on any rejection the caller records a FAILED step (never a write).
   *
   * The trigger base is `context.sheetId`'s base. Note the same-base happy path still issues ONE base
   * lookup per side; that is read-only and cannot fail the write — a missing trigger sheet base and a
   * missing target sheet base both normalize to null and (null === null) stays same-base.
   */
  private async evaluateCrossBaseWrite(
    targetSheetId: string,
    declaredTargetBaseId: string | undefined,
    context: ExecutionContext,
  ): Promise<CrossBaseWriteGate> {
    // Thin adapter: unpack the automation `ExecutionContext` (trigger sheet + trigger actor) and delegate to
    // the context-agnostic gate below. Record-mutating actions (update/create/delete/lock) route here.
    return this.evaluateCrossBaseWriteGate(
      this.deps.queryFn,
      context.actorId ?? null,
      context.sheetId,
      targetSheetId,
      declaredTargetBaseId,
      await actingForSheet(this.deps.queryFn, context.sheetId),
    )
  }

  /**
   * The ADDRESSING half of the ②b write gate, and the ONLY place that decides it: is a write addressed at
   * `targetSheetId` (with the raw `declaredTargetBaseId` claim) a same-base write relative to
   * `triggerSheetId`, a cross-base write, or unresolvable? Read-only (at most two `meta_sheets` lookups), no
   * authority check, no quota slot. `evaluateCrossBaseWriteGate` consumes it first; the rule-save check
   * for 客户反馈 2026-09-24 #3 (`validateDeletedTriggerSelfMutationTargets` in automation-service.ts) consumes
   * it too, because a same-base verdict means update/delete/lock address `context.recordId` — the TRIGGER
   * record — whatever `targetSheetId` / `targetRecordId` say (executeUpdateRecord / executeDeleteRecord /
   * executeLockRecord only retarget when `gate.crossBase`).
   */
  async resolveCrossBaseWriteTarget(
    queryFn: AutomationDeps['queryFn'],
    triggerSheetId: string,
    targetSheetId: string,
    declaredTargetBaseId: string | undefined,
    access?: OrgBoundAccess,
  ): Promise<CrossBaseWriteTarget> {
    // Fast-path: a write to the SAME sheet as the trigger, with no explicit cross-base `targetBaseId`,
    // is DEFINITIONALLY same-base — a sheet cannot exist in two bases — so skip the base lookups
    // entirely. This keeps a legitimate same-sheet write from fail-closing when the sheet row is
    // momentarily unresolvable (e.g. an executor whose queryFn doesn't model meta_sheets), while leaving
    // the cross-base path FULLY gated: a DIFFERENT target sheet (the §1.3 create-to-another-base vector)
    // OR any explicit `targetBaseId` claim still resolves the bases and enforces the contract below.
    const declaredBaseClaim = typeof declaredTargetBaseId === 'string' && declaredTargetBaseId.trim()
      ? declaredTargetBaseId.trim()
      : null
    const org = access ?? await actingForSheet(queryFn, triggerSheetId)
    const sheets = await sheetsInsideFence(queryFn, [triggerSheetId, targetSheetId], org)
    const inside = sheets.has(triggerSheetId) && sheets.has(targetSheetId)
    if (inside && targetSheetId === triggerSheetId && declaredBaseClaim === null) {
      return { crossBase: false }
    }

    // NIT-1: check the RAW three-state result of the TARGET sheet lookup BEFORE the `?? null` collapse.
    // `undefined` = the target sheet is missing or SOFT-DELETED (resolveSheetBaseId filters deleted_at) →
    // the write target is unresolvable → fail-closed. This must precede the `?? null` normalization, else
    // a soft-deleted target (undefined → null) would collapse against a legacy-null trigger base
    // (null === null → same-base) and silently SKIP the gate. Treating it as a cross-base rejection keeps
    // legitimate legacy-null-base SAME-BASE writes (both sides null, both rows present) unaffected.
    const rawTargetBaseId = inside ? await this.resolveSheetBaseId(targetSheetId, queryFn) : undefined
    if (rawTargetBaseId === undefined) {
      return {
        crossBase: true,
        resolved: false,
        error: missingAutomationTargetMessage(targetSheetId),
      }
    }

    const triggerBaseId = (await this.resolveSheetBaseId(triggerSheetId, queryFn)) ?? null
    const targetBaseId = rawTargetBaseId ?? null

    // Same-base (null-aware, mirrors `baseIdsAreCrossBase` = strict `!==`): null-vs-null and
    // same-set are same-base; a null/legacy base vs a set base is cross-base.
    if (triggerBaseId === targetBaseId) return { crossBase: false }

    return { crossBase: true, resolved: true, targetBaseId, declaredBaseClaim }
  }

  /**
   * ②b write-gate, CONTEXT-AGNOSTIC "new shape" (queryFn, actorId, triggerSheetId, targetSheetId,
   * declaredTargetBaseId). The record-mutating executors delegate here via `evaluateCrossBaseWrite`, and the
   * T3-5 approval cross-base resultWriteback backwrite calls it directly on the SAME executor instance so it
   * shares the per-target-base write QUOTA (Q5) with update/create/delete/lock. Behaviour is unchanged from
   * the pre-T3-5 method; only the trigger sheet/actor + queryFn are now explicit params instead of `context`.
   */
  async evaluateCrossBaseWriteGate(
    queryFn: AutomationDeps['queryFn'],
    actorId: string | null,
    triggerSheetId: string,
    targetSheetId: string,
    declaredTargetBaseId: string | undefined,
    access?: OrgBoundAccess,
  ): Promise<CrossBaseWriteGate> {
    const scope = isMultiOrgStrict() ? access ?? await actingForSheet(queryFn, triggerSheetId) : undefined
    const strictTarget = scope
      ? await this.resolveCrossBaseWriteTarget(queryFn, triggerSheetId, targetSheetId, declaredTargetBaseId, scope)
      : undefined
    if (strictTarget?.crossBase && strictTarget.resolved === false) return { crossBase: true, ok: false, error: strictTarget.error }
    // S3 fix round 2 (F2; register R-37): the stock-preparation project overview is written ONLY by its plugin.
    // Every consumer of this gate — update / create / delete / lock, the approval-form write-back and the
    // approval RESULT write-back to another base (automation-service.ts `writeApprovalResultBackCrossBase`,
    // whose only authority check is this gate) — is refused here when the target sheet carries the overview
    // stamp, same-base or cross-base, before the authority check and the quota slot.
    // Values-free step error. An id outside the derived-id shape cannot be an overview: no statement.
    if ((await loadStockPreparationOverviewSheetIds(queryFn, [targetSheetId])).size > 0) {
      return { crossBase: true, ok: false, error: STOCK_PREP_OVERVIEW_AUTOMATION_REFUSAL }
    }
    // Addressing half (same-base vs cross-base vs unresolvable) — shared, byte-for-byte, with the rule-save
    // check `validateDeletedTriggerSelfMutationTargets` (see resolveCrossBaseWriteTarget). Same queries in the
    // same order as before the extraction.
    const target = strictTarget ?? await this.resolveCrossBaseWriteTarget(queryFn, triggerSheetId, targetSheetId, declaredTargetBaseId, access)
    if (!target.crossBase) return { crossBase: false }
    if (target.resolved === false) return { crossBase: true, ok: false, error: target.error }
    const { targetBaseId, declaredBaseClaim } = target

    // Cross-base AUTHORITY decision — claim==truth then base-write — via the shared, context-agnostic primitive
    // (C1: `resolveCrossBaseWriteAuthority`, the SAME primitive the cross-base mirror write-through consumes; see
    // the design-lock §3/§10). The primitive returns a structured reason; this adapter maps it back to the EXACT,
    // unchanged `CrossBaseWriteGate` error strings (order preserved: claim before writable). (`declaredBaseClaim`
    // is the trimmed claim computed by resolveCrossBaseWriteTarget, reused here.)
    const claimed = declaredBaseClaim
    let authority: CrossBaseWriteAuthorityResult
    try {
      authority = await resolveCrossBaseWriteAuthority({
        actorId,
        sourceSheetId: triggerSheetId,
        targetBaseId,
        declaredBaseClaim: claimed,
        queryFn,
        access: scope,
      })
    } catch (err) {
      if (err instanceof CrossOrgReferenceError) return { crossBase: true, ok: false, error: err.message }
      throw err
    }
    if ('reason' in authority) {
      if (authority.reason === 'claim_mismatch') {
        return {
          crossBase: true,
          ok: false,
          error: `Cross-base write requires an explicit targetBaseId equal to the target sheet's base: target sheet ${targetSheetId} base=${targetBaseId ?? 'null'}, declared=${claimed ?? 'null'}`,
        }
      }
      // reason === 'not_writable' — trigger-actor lacks base-write (fail-closed: null actor → false).
      return {
        crossBase: true,
        ok: false,
        error: `Cross-base write denied: trigger actor lacks base-write on ${targetBaseId}`,
      }
    }

    // Per-target-base write QUOTA — the LAST gate before an authorized cross-base write. Caps the RATE of
    // authorized cross-base writes per target base within a rolling window to protect a target base from
    // an automation storm. Same-base writes never reach here (the early returns above short-circuit
    // same-base), so this is zero-regression. Increment-then-check: limit N → N writes allowed, the N+1th
    // rejected fail-closed (step `failed`, NO row), mirroring the rejections above. The counter is keyed
    // by the resolved TARGET base, so each base has an isolated budget. NOTE: for update_record the
    // lock/addressing checks run AFTER this point, so a blocked-by-lock or not-found update still consumes
    // a slot — intentional: this throttles authorized cross-base WRITE ATTEMPTS, the right unit for DB
    // protection.
    const quotaReject = await this.checkCrossBaseWriteQuota(targetBaseId)
    if (quotaReject) return quotaReject

    return { crossBase: true, ok: true }
  }

  /**
   * Increment-and-check the per-target-base cross-base write quota. Returns a fail-closed
   * `CrossBaseWriteGate` rejection when the target base has exceeded its limit within the window, else
   * `null` (allowed). Reuses the rate-limiter `RateLimitStore` (memory/Redis) increment primitive.
   */
  private async checkCrossBaseWriteQuota(
    targetBaseId: string,
  ): Promise<Extract<CrossBaseWriteGate, { ok: false }> | null> {
    const key = `crossbase-write-quota:${targetBaseId}`
    let count: number
    try {
      const res = await this.crossBaseQuotaStore.increment(key, this.crossBaseQuotaWindowMs)
      count = res.count
    } catch (err) {
      // A counter-store failure must NOT silently disable the guardrail (fail-open) nor wrongly block a
      // legitimate write. The memory store cannot throw; a Redis store could. Log and ALLOW this single
      // write (the store, not the actor, failed) — consistent with the rate-limiter middleware, which
      // falls back rather than 429-ing on store error.
      logger.warn('Cross-base write quota store error; allowing this write', {
        targetBaseId,
        error: err instanceof Error ? err.message : String(err),
      })
      return null
    }
    if (count > this.crossBaseQuotaLimit) {
      return {
        crossBase: true,
        ok: false,
        error: `Cross-base write quota exceeded for target base ${targetBaseId}: limit ${this.crossBaseQuotaLimit} per ${this.crossBaseQuotaWindowMs}ms`,
      }
    }
    return null
  }

  // ── Individual action executors ─────────────────────────────────────────

  /**
   * Sanitize rich-`longText` values in an automation write payload (§5).
   *
   * The automation `update_record` / `create_record` actions write `meta_records.data`
   * via a BARE `data || $1::jsonb` SQL — they bypass the 5 record-write validators. A
   * rich-`longText` value set by an action (its config may template trigger/record data,
   * so the content is NOT trusted) would otherwise be stored as raw HTML = stored XSS the
   * write sanitizer never saw. The "inert by construction" storage invariant the FE render
   * lane trusts must hold at EVERY user-content write boundary, not just the 5 validators.
   *
   * Loads the TARGET sheet's longText fields, and for any payload key whose field is rich,
   * runs `sanitizeRichLongText` in place. Mutates and returns the same object.
   */
  private async sanitizeRichLongTextInWritePayload(
    sheetId: string,
    payload: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const keys = Object.keys(payload)
    if (keys.length === 0) return payload
    const res = await this.deps.queryFn(
      `SELECT id, property FROM meta_fields
       WHERE sheet_id = $1 AND type = 'longText' AND id = ANY($2::text[])`,
      [sheetId, keys],
    )
    for (const row of res.rows as Array<{ id?: unknown; property?: unknown }>) {
      const fieldId = typeof row.id === 'string' ? row.id : String(row.id ?? '')
      if (!fieldId || !isRichLongTextProperty(row.property)) continue
      const value = payload[fieldId]
      if (typeof value === 'string') {
        payload[fieldId] = sanitizeRichLongText(value)
      }
    }
    return payload
  }

  /**
   * C1 — publish a real-time invalidation for an automation record write to the EFFECTIVE sheet's
   * room (target sheet for cross-base, trigger sheet for same-base). Same gated audience as a REST
   * write to that sheet already reaches (relative invariance — origin base does not change who is in
   * the target room). For a CROSS-BASE write the trigger `actorId` is omitted so a trigger-base
   * principal is not surfaced to the target base's subscribers; same-base passes it through (the
   * UI "who changed" / self-echo hint). Best-effort: never fails the authorized write.
   */
  private publishRecordRealtime(
    kind: 'record-updated' | 'record-created' | 'record-deleted',
    sheetId: string,
    recordId: string,
    crossBase: boolean,
    context: ExecutionContext,
  ): void {
    try {
      publishMultitableSheetRealtime({
        spreadsheetId: sheetId,
        source: 'multitable',
        kind,
        recordId,
        actorId: crossBase ? undefined : (context.actorId ?? undefined),
      })
    } catch {
      // publishMultitableSheetRealtime already swallows its own errors; this is belt-and-suspenders.
    }
  }

  private async executeUpdateRecord(
    config: Record<string, unknown>,
    context: ExecutionContext,
    identity?: ClassAActionIdentity,
  ): Promise<AutomationStepResult> {
    const fields = config.fields as Record<string, unknown> | undefined
    if (!fields || Object.keys(fields).length === 0) {
      return { actionType: 'update_record', status: 'failed', error: 'No fields specified' }
    }

    const patch = Object.fromEntries(Object.entries(fields))

    // ②b cross-base addressing. The resolved target sheet is `config.targetSheetId ?? context.sheetId`.
    // For a CROSS-BASE update, `targetSheetId` + `targetRecordId` are REQUIRED (the trigger record is not
    // in the target base) — the lock-check AND the write both retarget to the TARGET record. For a
    // SAME-BASE update they default to the trigger record (unchanged, back-compat).
    const targetSheetId = (config.targetSheetId as string) || context.sheetId
    const declaredTargetBaseId = typeof config.targetBaseId === 'string' ? config.targetBaseId : undefined

    try {
      const gate = await this.evaluateCrossBaseWrite(targetSheetId, declaredTargetBaseId, context)
      let effectiveSheetId = context.sheetId
      let effectiveRecordId = context.recordId
      if (gate.crossBase) {
        if (gate.ok === false) {
          return { actionType: 'update_record', status: 'failed', error: gate.error }
        }
        // Cross-base requires the full explicit target triple (§2.4 / decision 5). The executor is the
        // last line of defense even if rule-save validation were bypassed.
        const targetRecordId = typeof config.targetRecordId === 'string' ? config.targetRecordId : ''
        if (!config.targetSheetId || !targetRecordId) {
          return {
            actionType: 'update_record',
            status: 'failed',
            error: 'Cross-base update_record requires targetBaseId + targetSheetId + targetRecordId',
          }
        }
        effectiveSheetId = targetSheetId
        effectiveRecordId = targetRecordId
      }

      // 备料 option B: a human-write-locked (PLM-system) column is never written by an automation.
      const lockRefusal = await this.refuseHumanWriteLockedTargets('update_record', effectiveSheetId, Object.keys(patch), context)
      if (lockRefusal) return lockRefusal

      // rich-longText write-path defense: this bare UPDATE bypasses the 5 record-write
      // validators, so sanitize any rich-longText value in the patch against the TARGET
      // sheet's field config before it reaches the DB (inert-by-construction at every writer). A
      // read-only field-config lookup — never touches `meta_records` — so it stays OUTSIDE the
      // transaction below (same placement as before this slice).
      await this.sanitizeRichLongTextInWritePayload(effectiveSheetId, patch)
      // Field retype slice 3a (ADR §3.11 row 6): this writer keeps no field-type snapshot of its own, so take one
      // here, BEFORE the fence (gated: conversion flag or writer fence off ⇒ null, no query). The handler below re-reads the
      // same fields after the fence and refuses if a conversion retyped one while this write was queued.
      const schemaSnapshot = await loadFieldSchemaSnapshot(this.deps.queryFn, effectiveSheetId, Object.keys(patch))

      // P1#2c REPLACE — build the chaining-event payload ONCE (stable `_eventId`) so the same-txn durable
      // enqueue (flag ON, inside the txn below) and the legacy post-commit emit (flag OFF) share one identity.
      const chainEventPayload = withAutomationEventId({
        sheetId: effectiveSheetId,
        recordId: effectiveRecordId,
        changes: fields,
        actorId: context.actorId,
        _automationDepth: ((context.triggerEvent as Record<string, unknown>)?._automationDepth as number ?? 0) + 1,
      })

      // W0 slice ③ (D-1c design-lock, RATIFIED 2026-07-13, §0.5 OD-1..OD-3, §0/§7a site A3): the
      // lock-check, the UPDATE, and the revision INSERT now all run inside ONE transaction — mirrors
      // D-1's `executeDeleteRecord` fix just above (`withTransaction` is the SAME helper; its
      // production wiring — `AutomationService`'s constructor hard-wires `deps.transaction` to a real
      // `poolManager.get().transaction(...)` — is re-verified for THIS slice by the atomicity golden,
      // not assumed from D-1). A failed revision INSERT rolls the UPDATE back too — no half-write (an
      // updated `meta_records` row with no matching `meta_record_revisions` row) is possible.
      // 客户反馈 2026-09-24 #3: did the UPDATE touch a row? Decided INSIDE the transaction (RETURNING), read
      // after it: a 0-row update publishes NO chain event and NO real-time invalidation (see below).
      let recordUpdated = false
      const txResult = await this.withTransaction(effectiveSheetId, async (query) => {
        // #4196 Class-A claim — FIRST statement, SAME transaction as the mutation+revision below. A
        // duplicate (retry/replay) short-circuits: return the already-applied success and skip the UPDATE
        // and its revision entirely. The (no-op) transaction still commits cleanly.
        if (await this.claimClassAOrSkip(query, identity, 'update_record', config) === 'duplicate') {
          return this.alreadyAppliedResult('update_record')
        }
        // Field retype slice 3a (ADR §3.11 row 6): post-fence re-read of the patched fields; a type / option
        // change since `schemaSnapshot` throws (rolls back the claim too) ⇒ the step fails, zero writes.
        const currentFields = await assertFieldSchemaUnchangedAfterFence(query, effectiveSheetId, schemaSnapshot, Object.keys(patch))
        // ADR §3.12, gated (Decision Register R-22): select / multiSelect values are validated against the same
        // read with the record write paths' rules; a value outside the options fails the step (values-free), zero
        // writes. multiSelect values are written normalised, as the record write paths write them. Gate off ⇒
        // `currentFields` is null ⇒ `{}` ⇒ the patch is untouched (today's behaviour).
        Object.assign(patch, validateAutomationOptionValues(currentFields, patch))
        // Record-lock guard (rank-8 review B1; decisions d/e/f). An automation acting on behalf of its
        // actor is NOT implicitly the locker/owner — overwriting a locked record is blocked. To write
        // through a lock the rule must first run a `lock_record{locked:false}` action (decision f). The
        // step fails honestly so it surfaces in the execution log. ②b LOCK-REDIRECT: the SELECT below
        // and the UPDATE further down BOTH read `effectiveSheetId`/`effectiveRecordId` so a cross-base
        // update checks the TARGET record's lock (not the trigger record's) — lock priority over base-write.
        const lockRes = await query(
          'SELECT locked, locked_by, created_by FROM meta_records WHERE id = $1 AND sheet_id = $2',
          [effectiveRecordId, effectiveSheetId],
        )
        const lockRow = lockRes.rows[0] as
          | { locked?: unknown; locked_by?: unknown; created_by?: unknown }
          | undefined
        // ②b claim==truth for the record: a cross-base update must address a record that ACTUALLY lives in
        // `targetSheetId`. If the lock SELECT found no row, the targetRecordId does not exist in
        // targetSheetId → fail-closed (decision 4: never a silent no-op success). Same-base keeps its
        // pre-②b leniency (a missing trigger record yields a 0-row UPDATE reported as success) to avoid
        // any behavior regression.
        if (gate.crossBase && !lockRow) {
          // #4196 atomicity: THROW (not return) so this transaction — and the Class-A claim taken above —
          // ROLLS BACK. A non-throwing `return {failed}` would COMMIT the claim for an action that never
          // mutated, so a legitimate retry would skip as a FALSE duplicate (a lost update — the exact hazard
          // this ledger exists to prevent). The method's outer catch reports the identical failed result.
          // Consistent with the lock-conflict check just below, which already throws to roll back.
          throw new Error(
            `Cross-base update_record target record not found in target sheet: ${effectiveRecordId} ∉ ${effectiveSheetId}`,
          )
        }
        if (lockRow) {
          ensureRecordNotLocked(context.actorId ?? null, lockRow, () => new Error('Record is locked'))
        }

        if (effectiveSheetId !== context.sheetId) await assertSheetReferences(query, { sheetId: context.sheetId }, [effectiveSheetId])
        await assertAutomationPatchReferences(query, effectiveSheetId, effectiveRecordId, patch)
        await assertMergeableWriteInTransaction(query, 'automation update_record')
        // RETURNING version, data: the FULL post-merge row becomes the revision snapshot (NOT the
        // patch — D-1c §4.2's merge trap: a naive `snapshot: patch` truncates every multi-field
        // record; `reconstructRecordsAtT` reads `snapshot` as the full record, record-reconstructor.ts:63).
        // xbase-write-gated: routes through evaluateCrossBaseWrite (gate computed above) — a cross-base
        // update is rejected before this UPDATE unless claim==truth + trigger-actor base-write.
        // lock-guarded: automation update_record (B1) — ensureRecordNotLocked enforced just above.
        // revision-emitted: D-1c slice ③ (A3) — recordRecordRevision(action:'update') @2258.
        const updateRes = await query(
          `UPDATE meta_records
           SET data = COALESCE(data, '{}'::jsonb) || $1::jsonb,
               version = version + 1,
               updated_at = NOW()
           WHERE id = $2 AND sheet_id = $3
           RETURNING version, data`,
          [JSON.stringify(patch), effectiveRecordId, effectiveSheetId],
        )
        const updatedRow = updateRes.rows[0] as { version?: unknown; data?: unknown } | undefined
        // W0 slice ③ zero-row fail-closed (same class as slices ①/②, applied to fit THIS lane's
        // pre-existing contract). The lock SELECT above takes NO row lock (no `FOR UPDATE` —
        // unchanged from before this slice), so a concurrent DELETE of this exact record between that
        // SELECT and this UPDATE is reachable; under READ COMMITTED the UPDATE then resumes against
        // zero rows. The documented pre-existing same-base contract for THAT case (and for a
        // never-existed record) is a 0-row UPDATE reported as SUCCESS (the comment above, unchanged
        // since ②b) — D-1's sibling `executeDeleteRecord` fix preserves the identical leniency for
        // delete ("same-base automation delete of a missing record keeps its 0-row success — and
        // fabricates NO revision", multitable-d1-delete-revision-parity-realdb.test.ts). Slice ③ must
        // not regress that contract, so this guard fails closed on the REVISION only — it does not
        // throw or change the action's reported status: no row ⇒ fabricate NO revision for a record
        // this UPDATE never touched. Writing one anyway would persist forever
        // (`meta_record_revisions.record_id` carries no FK, migration zzzz20260430172000) and could
        // resurrect a deleted record via `reconstructRecordsAtT`.
        if (updatedRow) {
          const nextVersion = Number(updatedRow.version)
          // source='automation' (OD-2 — names the write entry point, not the auth identity).
          // actorId=context.actorId ?? null (OD-3 — the automation actor when present; NEVER a
          // fabricated system actor for an actor-less trigger, e.g. a schedule).
          await recordRecordRevision(query, {
            sheetId: effectiveSheetId,
            recordId: effectiveRecordId,
            version: Number.isFinite(nextVersion) ? nextVersion : 0,
            action: 'update',
            source: 'automation',
            actorId: context.actorId ?? null,
            changedFieldIds: Object.keys(patch),
            patch,
            snapshot: normalizeJson(updatedRow.data),
          })
        }
        recordUpdated = updatedRow !== undefined
        // P1#2c REPLACE: same-transaction durable enqueue on the SUCCESS path (flag ON) — atomic with the
        // UPDATE + revision (any throw above rolls it back; the duplicate-claim early-return above skips it,
        // exactly as it skips the legacy emit). Flag OFF ⇒ no-op (legacy emit below fires).
        // 客户反馈 2026-09-24 #3: GATED on `updatedRow` (was "unconditional … to mirror the legacy emit").
        // A 0-row same-base UPDATE (trigger record already gone — e.g. a `record.deleted` rule) changed
        // nothing, so it must not manufacture a `multitable.record.updated` for downstream rules/webhooks:
        // that ghost event re-fires record.updated rules on a record that does not exist, depth by depth.
        // The step's reported status is unchanged (same-base 0-row leniency, see the comment above) — the
        // defect was the emit, and `output.noop` now says so in the execution log.
        if (updatedRow) {
          await enqueueRecordEventIfDurable(
            { query, isTransaction: true } as unknown as TransactionalQueryable,
            'multitable.record.updated',
            chainEventPayload,
          )
        }
        return null
      })
      if (txResult) return txResult

      if (!recordUpdated) {
        // 客户反馈 2026-09-24 #3: nothing changed ⇒ no legacy emit, no real-time invalidation. Same
        // leniency on the reported status as before (pinned by the executor unit suites); the log carries a
        // values-free marker instead of a bare success.
        return {
          actionType: 'update_record',
          status: 'success',
          output: { updatedFields: Object.keys(fields), noop: true, reason: TARGET_RECORD_MISSING_SKIP_REASON },
        }
      }

      // P1#2c REPLACE: flag OFF ⇒ legacy post-commit emit (byte-identical); flag ON ⇒ SUPPRESSED (the
      // same-txn enqueue above is the delivery path — keep-both would double-deliver the webhook sink).
      emitRecordEventIfLegacy(this.deps.eventBus, 'multitable.record.updated', chainEventPayload)

      // C1 real-time fan-out: invalidate the EFFECTIVE sheet's room (target for cross-base, trigger for
      // same-base) so its gated subscribers see the change live — automation writes were previously
      // invisible to the real-time layer (closeout §5). Same audience/gate as a REST write to that sheet
      // (relative invariance). actorId is omitted for cross-base so a trigger-base actor id is not
      // surfaced to the target base's subscribers.
      this.publishRecordRealtime('record-updated', effectiveSheetId, effectiveRecordId, gate.crossBase, context)

      return { actionType: 'update_record', status: 'success', output: { updatedFields: Object.keys(fields) } }
    } catch (err) {
      return { actionType: 'update_record', status: 'failed', error: err instanceof Error ? err.message : String(err) }
    }
  }

  private async executeDeleteRecord(
    config: Record<string, unknown>,
    context: ExecutionContext,
    identity?: ClassAActionIdentity,
  ): Promise<AutomationStepResult> {
    // Phase C2a cross-base addressing — MIRRORS executeUpdateRecord. The resolved target sheet is
    // `config.targetSheetId ?? context.sheetId`. For a CROSS-BASE delete, `targetSheetId` +
    // `targetRecordId` are REQUIRED (the trigger record is not in the target base); for a SAME-BASE
    // delete they default to the trigger record (back-compat). A delete is a WRITE for abuse-accounting,
    // so it routes through the SAME `evaluateCrossBaseWrite` gate (same base-writable check, claim==truth,
    // shared per-target-base quota bucket).
    const targetSheetId = (config.targetSheetId as string) || context.sheetId
    const declaredTargetBaseId = typeof config.targetBaseId === 'string' ? config.targetBaseId : undefined
    // Hoisted out of the try so the catch below can name the addressed record in the `skipped` result.
    let effectiveSheetId = context.sheetId
    let effectiveRecordId = context.recordId

    try {
      const gate = await this.evaluateCrossBaseWrite(targetSheetId, declaredTargetBaseId, context)
      if (gate.crossBase) {
        if (gate.ok === false) {
          return { actionType: 'delete_record', status: 'failed', error: gate.error }
        }
        // Cross-base requires the full explicit target triple (mirrors update). The executor is the last
        // line of defense even if rule-save validation were bypassed.
        const targetRecordId = typeof config.targetRecordId === 'string' ? config.targetRecordId : ''
        if (!config.targetSheetId || !targetRecordId) {
          return {
            actionType: 'delete_record',
            status: 'failed',
            error: 'Cross-base delete_record requires targetBaseId + targetSheetId + targetRecordId',
          }
        }
        effectiveSheetId = targetSheetId
        effectiveRecordId = targetRecordId
      }

      // P1#2c REPLACE — build the chaining-event payload ONCE (stable `_eventId`) so the same-txn durable
      // enqueue (flag ON, inside the txn below) and the legacy post-commit emit (flag OFF) share one identity.
      const chainEventPayload = withAutomationEventId({
        sheetId: effectiveSheetId,
        recordId: effectiveRecordId,
        actorId: context.actorId,
        _automationDepth: ((context.triggerEvent as Record<string, unknown>)?._automationDepth as number ?? 0) + 1,
      })

      const linkDeleteFencePlan = await prepareRecordLinkDeleteFencePlan(
        this.deps.queryFn,
        effectiveSheetId,
        effectiveRecordId,
      )
      const linkDeleteFenceSheetIds = linkDeleteFencePlan?.participantSheetIds ?? effectiveSheetId
      const step = await this.withTransaction(linkDeleteFenceSheetIds, async (query) => {
        if (linkDeleteFencePlan) {
          await assertRecordLinkDeleteFencePlanCurrent(query, linkDeleteFencePlan)
        }
        // #4196 Class-A claim — FIRST mutation/claim after the read-only fence-plan recheck, in the SAME
        // transaction as the delete+revision below. A duplicate (retry/replay) short-circuits: return the
        // already-applied success and skip the DELETE, link cleanup, tombstones and revision entirely. The
        // (no-op) transaction still commits cleanly.
        if (await this.claimClassAOrSkip(query, identity, 'delete_record', config) === 'duplicate') {
          return this.alreadyAppliedResult('delete_record')
        }
        // Record-lock guard: you cannot delete a record locked by someone you can't unlock. The SELECT and
        // the DELETE below BOTH read `effectiveSheetId`/`effectiveRecordId`, so a cross-base delete checks
        // the TARGET record's lock (not the trigger record's) — lock priority over base-write.
        //
        // D-1: lock the row and capture version+data inside the SAME transaction as the hard delete and
        // delete revision. Without the delete revision, point-in-time reconstruction kept treating
        // automation-deleted records as alive forever.
        // D-2: created_at/updated_at ride along on the SELECT that is already happening (zero extra
        // queries) — the trash row preserves the record's original timestamps through a restore.
        const lockRes = await query(
          `SELECT locked, locked_by, created_by, version, data, created_at, updated_at
             FROM meta_records
            WHERE id = $1 AND sheet_id = $2
            FOR UPDATE`,
          [effectiveRecordId, effectiveSheetId],
        )
        const lockRow = lockRes.rows[0] as
          | {
              locked?: unknown
              locked_by?: unknown
              created_by?: unknown
              version?: unknown
              data?: unknown
              created_at?: Date | string | null
              updated_at?: Date | string | null
            }
          | undefined
        // ②b claim==truth for the record: a cross-base delete must address a record that ACTUALLY lives in
        // `targetSheetId`. No row → the targetRecordId does not exist there → fail-closed (never a silent
        // no-op success).
        // 客户反馈 2026-09-24 #3 (裁定 PR #6074): a SAME-BASE delete of a missing trigger record used to keep a
        // "0-row DELETE reported as success" leniency — and still emitted a fresh `multitable.record.deleted`
        // (new `_eventId`, depth+1), so a `record.deleted → delete_record` rule re-triggered itself until the
        // depth guard cut it: ONE user delete ⇒ THREE execution logs. Now: no row ⇒ nothing to delete ⇒ the
        // step is `skipped` (values-free reason) and NOTHING is published — no outbox row, no legacy emit, no
        // real-time invalidation, no revision. The signal THROWS for the same reason the cross-base branch
        // does: the transaction, and the Class-A claim taken above, roll back (no claim for a no-op).
        if (!lockRow) {
          if (gate.crossBase) {
            // #4196 atomicity: THROW (not return) so this transaction — and the Class-A claim taken above —
            // ROLLS BACK. A non-throwing `return {failed}` would COMMIT the claim for an action that never
            // deleted anything, so a legitimate retry would skip as a FALSE duplicate (the exact hazard this
            // ledger exists to prevent). The method's outer catch reports the identical failed result.
            // Consistent with the lock-conflict check just below, which already throws to roll back.
            throw new Error(
              `Cross-base delete_record target record not found in target sheet: ${effectiveRecordId} ∉ ${effectiveSheetId}`,
            )
          }
          throw new SameBaseTargetRecordMissingSignal('delete_record')
        }
        ensureRecordNotLocked(context.actorId ?? null, lockRow, () => new Error('Record is locked'))

        // R-66 ① (owner 2026-10-28, plm-row-delete-guard.ts): a rule cannot delete a PLM row on a stock-preparation
        // template sheet, whoever authored it. Checked on the row locked FOR UPDATE above, before any write. THROWS
        // (like the cross-base missing-record branch) so this transaction — and the #4196 Class-A claim taken above —
        // ROLLS BACK; the catch below reports the fixed failed step.
        await assertPlmRowDeletable(
          query,
          effectiveSheetId,
          await loadPlmGuardFields(query, effectiveSheetId),
          normalizeJson(lockRow.data),
        )

        // D-2 (side-door delete recoverability, #4004; default OFF ⇒ every `sideDoorTrash` branch below is
        // dead and this method behaves byte-identically to D-1, §1.9). §1.2 anchor: ONE pre-generated uuid
        // becomes the delete revision's id, the trash row's delete_revision_id and the tombstones'
        // source_revision_id — so restore can NAME this deletion's captured inbound edges.
        const sideDoorTrash = isSideDoorDeleteTrashEnabled()
        const deleteRevisionId = randomUUID()

        // OD-7 LAYER 3 (review P2-1), BEFORE any write. `withTransaction` SILENTLY falls back to a
        // non-transactional `queryFn` when `deps.transaction` is absent (:2429-2436), so an executor
        // constructed without it would otherwise run this destructive reordered path with no transaction,
        // no error, and — as the review proved — no failing test. Now it fails closed: the step reports
        // `failed` and nothing is destroyed. Independent of the entry wiring; pinned by golden G16.
        if (sideDoorTrash) await assertTransactionalQuery(query, 'automation')
        if (effectiveSheetId !== context.sheetId) await assertSheetReferences(query, { sheetId: context.sheetId }, [effectiveSheetId])

        // §1.3: capture the INBOUND edges BEFORE the links DELETE below destroys both directions. No-op
        // unless BOTH the D-2 flag and the capture flag are on (§1.5 nesting). Over-cap ⇒
        // TombstoneCaptureCapExceededError propagates out of withTransaction to this method's catch ⇒ step
        // `failed`, whole txn rolled back, record NOT deleted (fail-closed, §1.4 / golden G7). (`lockRow` is
        // always present from here on — the no-row case threw above; the guard is kept so the D-2 block
        // reads as written and audited.)
        if (lockRow) {
          await captureSideDoorInboundTombstones(query, {
            sheetId: effectiveSheetId,
            recordId: effectiveRecordId,
            sourceRevisionId: deleteRevisionId,
          })
        }

        // Clean up links FIRST (mirrors the same-base delete sinks `records.deleteRecord` /
        // `RecordService.deleteRecord`): the source-side FK cascades, while `meta_links.foreign_record_id`
        // carries NO FK at all (closeout removed it; the containment guard enforces its absence), so inbound
        // edges must be removed explicitly here — capture can never be bypassed by a silent database cascade.
        // (This statement touches meta_links, NOT meta_records, so the cross-base write-guard regex
        // does not match it.)
        await query(
          'DELETE FROM meta_links WHERE record_id = $1 OR foreign_record_id = $1',
          [effectiveRecordId],
        )

        if (lockRow) {
          const version = Number(lockRow.version ?? 1)
          const serverVersion = Number.isFinite(version) ? version : 1
          await recordRecordRevision(query, {
            sheetId: effectiveSheetId,
            recordId: effectiveRecordId,
            version: serverVersion,
            action: 'delete',
            source: 'automation',
            actorId: context.actorId ?? null,
            changedFieldIds: [],
            patch: {},
            // §1.9: flag-off passes NO id, so recordRecordRevision self-generates exactly as it does today.
            ...(sideDoorTrash ? { id: deleteRevisionId } : {}),
            snapshot: normalizeJson(lockRow.data),
          })

          if (sideDoorTrash) {
            // OD-8 target-base semantics: the trash row (and its base_id) resolve against the sheet the
            // record ACTUALLY lives in (`effectiveSheetId`), NOT the trigger's base — so a cross-base
            // delete surfaces in the TARGET base's recycle bin and restore re-fires target-base events.
            // Fail-closed on a missing trash schema (§1.8): no 42P01/42703 swallow — the error propagates
            // to the catch below, the step fails, and the txn rolls the delete back (golden G11).
            const baseId = await resolveSheetBaseIdForTrash(query, effectiveSheetId)
            await insertSideDoorTrashRow(query, {
              recordId: effectiveRecordId,
              sheetId: effectiveSheetId,
              baseId,
              snapshot: normalizeJson(lockRow.data),
              originalVersion: serverVersion,
              createdBy: typeof lockRow.created_by === 'string' ? lockRow.created_by : null,
              deletedBy: context.actorId ?? null, // OD-5
              originalCreatedAt: lockRow.created_at ?? null,
              originalUpdatedAt: lockRow.updated_at ?? null,
              deleteRevisionId,
            })
          }
        }

        // HARD delete — the system has NO soft-delete for records: `meta_records` has no `deleted_at`
        // column and both same-base delete sinks (`records.ts`, `record-service.ts`) hard-`DELETE`. A
        // soft-delete here would target a non-existent column AND would be a silent no-op (no read path
        // filters `deleted_at`). So this mirrors the proven sinks. No `version = version + 1` (the row is
        // gone); `sheet_id` scoping matches the update template.
        // xbase-write-gated: routes through evaluateCrossBaseWrite (gate computed above) — a cross-base
        // delete is rejected before this DELETE unless claim==truth + trigger-actor base-write.
        // lock-guarded: automation delete_record (C2a) — ensureRecordNotLocked enforced just above.
        // revision-emitted: automation delete_record, D-1 — recordRecordRevision(action:'delete') @2365.
        const deleteRes = await query(
          'DELETE FROM meta_records WHERE id = $1 AND sheet_id = $2',
          [effectiveRecordId, effectiveSheetId],
        )
        // 客户反馈 2026-09-24 #3 belt-and-braces: the row was locked FOR UPDATE above, so inside a real
        // transaction this DELETE always removes it. On the autocommit fallback (no `deps.transaction`) a
        // concurrent delete can land between the SELECT and this statement — a driver-reported 0 rows then
        // means nothing was deleted, and nothing may be published (the throw also drops the revision written
        // above when a real transaction is present). A driver that reports no rowCount is trusted.
        if (typeof deleteRes.rowCount === 'number' && deleteRes.rowCount === 0) {
          throw new SameBaseTargetRecordMissingSignal('delete_record')
        }

        // P1#2c REPLACE: same-transaction durable enqueue on the SUCCESS path (flag ON) — atomic with the
        // link cleanup + revision + DELETE (any throw above rolls it back; the duplicate-claim early-return
        // above skips it, exactly as it skips the legacy emit). Reached ONLY when a row was actually deleted
        // (客户反馈 2026-09-24 #3 — the former "unconditional on lockRow" 0-row emit was the self-chain).
        // Flag OFF ⇒ no-op.
        await enqueueRecordEventIfDurable(
          { query, isTransaction: true } as unknown as TransactionalQueryable,
          'multitable.record.deleted',
          chainEventPayload,
        )
        return null
      })
      if (step) return step

      // P1#2c REPLACE (mirrors the updated/created sites + the same-base delete sink's event shape): flag
      // OFF ⇒ legacy post-commit emit (byte-identical); flag ON ⇒ SUPPRESSED (the same-txn enqueue above is
      // the delivery path). C1 real-time invalidation fan-out to the target base's room stays OUT of this
      // lock — this only carries the domain event; no cross-room publish is wired here.
      emitRecordEventIfLegacy(this.deps.eventBus, 'multitable.record.deleted', chainEventPayload)

      // C1 real-time fan-out (see executeUpdateRecord) — invalidate the effective sheet's room.
      this.publishRecordRealtime('record-deleted', effectiveSheetId, effectiveRecordId, gate.crossBase, context)

      return { actionType: 'delete_record', status: 'success', output: { recordId: effectiveRecordId, sheetId: effectiveSheetId } }
    } catch (err) {
      // 客户反馈 2026-09-24 #3: the transaction rolled back with nothing deleted and nothing published —
      // report `skipped`, not `failed` (a missing trigger record is the expected state under `record.deleted`).
      if (err instanceof SameBaseTargetRecordMissingSignal) {
        return this.targetRecordMissingSkippedResult('delete_record', effectiveSheetId, effectiveRecordId)
      }
      // R-66: the PLM-row refusal — rolled back above; a failed step with the fixed code, values-free log line.
      if (err instanceof PlmRowDeleteRefusedError) {
        logger.warn('Automation step refused: it deletes a row the PLM pull maintains', {
          code: err.code,
          actionType: 'delete_record',
          ruleId: context.ruleId,
          reason: err.reason,
        })
        return { actionType: 'delete_record', status: 'failed', error: PLM_ROW_DELETE_AUTOMATION_REFUSAL }
      }
      return { actionType: 'delete_record', status: 'failed', error: err instanceof Error ? err.message : String(err) }
    }
  }

  /**
   * 客户反馈 2026-09-24 #3: the step result for a same-base record action whose target — the trigger record —
   * no longer exists. `skipped` (so the execution log says what happened and a whole-rule run of only such
   * steps reads `skipped`, not `success`), with a values-free reason and the ids the success path already
   * reports. NO mutation, NO revision, NO event/outbox row, NO real-time fan-out ran.
   */
  private targetRecordMissingSkippedResult(
    actionType: AutomationActionType,
    sheetId: string,
    recordId: string,
  ): AutomationStepResult {
    return {
      actionType,
      status: 'skipped',
      output: { recordId, sheetId, reason: TARGET_RECORD_MISSING_SKIP_REASON },
    }
  }

  /**
   * W0-1 L4-cov-services: every automation record write runs through here, so this is the single seam
   * where the canonical per-sheet write fence (L4) covers the AUTOMATION writer class. Fence-FIRST inside
   * the transaction (advisory xact lock ⇒ meaningful only txn-scoped), then the durable-block check —
   * `fenceWriterEntry` is flag-gated (`MULTITABLE_ENABLE_WRITER_FENCE`), so with the flag OFF this is
   * byte-identical to the pre-L4cov behaviour. A `SheetWriterBlockedError` thrown here propagates to each
   * action's catch and fails the step honestly (surfaces in the execution log; automation retry semantics
   * apply) — an automation write must never land inside a recovery's applying window.
   *
   * FAIL-CLOSED (mirrors the L6-a H3 precedent): with the fence flag ON but NO transaction seam available,
   * an advisory xact lock taken on the bare autocommit `queryFn` would evaporate immediately — the fence
   * guarantee cannot hold. That configuration throws instead of degrading silently. Production always has
   * the seam (`AutomationService` hard-wires `deps.transaction` to a real `poolManager.get().transaction`).
   */
  private async withTransaction<T>(
    sheetIds: string | readonly string[],
    handler: (query: AutomationDeps['queryFn']) => Promise<T>,
  ): Promise<T> {
    if (this.deps.transaction) {
      return this.deps.transaction(async ({ query }) => {
        const ids = typeof sheetIds === 'string' ? [sheetIds] : sheetIds
        await fenceWriterEntriesInOrder(query, ids) // L4 fence-first; no-op when the fence flag is OFF
        return handler(query)
      })
    }
    if (isWriterFenceEnabled()) {
      throw new Error(
        'MULTITABLE_ENABLE_WRITER_FENCE is on but this AutomationExecutor has no transaction seam — the canonical write fence cannot be honoured (fail-closed, no silent unfenced write)',
      )
    }
    return handler(this.deps.queryFn)
  }

  /**
   * #4196 Class-A claim gate. Active ONLY when (a) the runtime flag is ON AND (b) `deps.transaction` is
   * present — a REAL transaction. Condition (b) is not optional: `claimExecutionAction` runs
   * `assertInTransaction` (a `pg_current_xact_id()` probe), which THROWS on the autocommit `queryFn`
   * fallback `withTransaction` uses when `deps.transaction` is absent (many unit tests). Gating on it keeps
   * every legacy/autocommit path unchanged. When this returns false the caller runs its original body.
   */
  private classAClaimActive(): boolean {
    return isClassAExecutionClaimEnabled() && this.deps.transaction != null
  }

  /**
   * #4196: the FIRST statement inside a Class-A method's `withTransaction` callback. Claims the action's
   * (rootExecutionId, actionKey) tuple in THIS transaction. Returns 'proceed' when the gate is inactive or
   * no identity is supplied (no claim — byte-identical legacy path) OR the claim was won ('claimed'); returns
   * 'duplicate' when a prior apply already holds the claim, in which case the caller returns
   * {@link alreadyAppliedResult} and skips its mutation entirely. `config` is passed RAW — `deriveActionKey`
   * canonicalizes it (deep key-sort + sha256) internally, so the key matches the §4 fingerprint's per-action
   * identity exactly. `query` is `withTransaction`'s transactional query fn; wrapped as a
   * TransactionalQueryable so the ledger's DB-level xid probe runs against the SAME ongoing transaction.
   */
  private async claimClassAOrSkip(
    query: AutomationDeps['queryFn'],
    identity: ClassAActionIdentity | undefined,
    actionType: AutomationActionType,
    config: unknown,
  ): Promise<'proceed' | 'duplicate'> {
    if (!this.classAClaimActive() || !identity) return 'proceed'
    const outcome = await claimExecutionAction(
      { query, isTransaction: true } as unknown as TransactionalQueryable,
      {
        kind: identity.kind ?? 'execution',
        rootExecutionId: identity.rootExecutionId,
        actionKey: deriveActionKey({ structuralPath: identity.structuralPath, actionType, canonicalConfig: config }),
        actionType,
      },
    )
    return outcome === 'duplicate' ? 'duplicate' : 'proceed'
  }

  /**
   * #4196: the step result for a Class-A action skipped as a duplicate claim. Looks like a success (so the
   * execution proceeds past it) but carries `alreadyApplied:true` — NO mutation, NO revision, NO event/
   * realtime fan-out ran (those all sit AFTER the `withTransaction` early-return in each Class-A method).
   */
  private alreadyAppliedResult(actionType: AutomationActionType): AutomationStepResult {
    return { actionType, status: 'success', alreadyApplied: true, output: { alreadyApplied: true } }
  }

  /**
   * #4196 Class-B: the step result for a claim that said "do not send". Only `skip_sent` is honestly a
   * success (the delivery happened; alreadyApplied). `skip_unknown` is the §3 TERMINAL ambiguity: the step
   * reports FAILED naming outcome_unknown so the executor stops the dependent steps until reconciliation —
   * never an alreadyApplied success that lets them run as if the send were known. `skip_inflight` means
   * another attempt holds a live lease: nothing is known yet, so the step fails closed without sending and
   * without declaring that attempt dead.
   */
  private outboundSkipResult(actionType: AutomationActionType, decision: OutboundSkipDecision): AutomationStepResult {
    if (decision === 'skip_sent') return this.alreadyAppliedResult(actionType)
    if (decision === 'skip_inflight') {
      return {
        actionType,
        status: 'failed',
        error: `${actionType} outbound attempt in flight (another attempt holds a live lease); not resent`,
        output: { outcome: 'pending', reason: 'inflight_lease' },
      }
    }
    return {
      actionType,
      status: 'failed',
      error: `${actionType} outcome_unknown (prior attempt); recorded, not auto-resent; reconcile before dependent steps run`,
      output: { outcome: 'outcome_unknown', reason: 'prior_outcome_unknown' },
    }
  }

  /**
   * #4196 Class-B Tx B for the DingTalk sites (card / person / group): the terminal write is fenced by the
   * claim's token; an unconfirmed write (lease expired and flipped by a replay, or the row terminalized
   * elsewhere) is logged values-free. Returns whether THIS attempt's write landed — a site may report success
   * only when it did (same rule as send_webhook / send_email: otherwise a failed-shaped step with
   * output.reason 'terminal_write_unconfirmed', so dependent steps are skipped).
   */
  private async recordOutboundTerminal(
    outboundId: OutboundIntentIdentity,
    attemptToken: string | null,
    outcome: OutboundOutcome,
    reason: string,
  ): Promise<boolean> {
    if (!attemptToken) return false
    const { confirmed } = await recordOutboundOutcome(this.deps.queryFn, outboundId, outcome, reason, attemptToken)
    if (!confirmed) {
      logger.warn(`class-B terminal write (${outcome}, ${reason}) not confirmed by its own attempt; ledger row owned elsewhere`)
    }
    return confirmed
  }

  // ── R-69 1b-ii: run_integration_job (design baseline v2.3 §10.2.3 "一次调用的顺序" steps 1-9) ──────────────
  //
  // DRY-RUN ONLY, default OFF (INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED read on EVERY trigger), R-69 OPEN.
  // One step = one job; a stock_prep_pull job runs its projects SEQUENTIALLY, each project as one UNIT with its
  // own intent row (per-target key), its own job lease (scope stock_prep_pull:<tenant>:<project>), its own
  // heartbeat and its own fenced Tx B — so I-6 holds literally per scope. The step's timeout and the host's
  // shutdown signal are shared by every unit.
  //
  //   0. switch; persisted config re-parsed; identity required; binding.principalId must be the rule creator;
  //      port present; transaction seam present.
  //   1. LIVE authority: one committed RC transaction over the bound principal (membership + canManageAutomation,
  //      permission codes from the request-path resolver) — COMMITTED before any port call.
  //   per unit:
  //   2. Tx A claimOutboundIntent (skip decisions per the class-B semantics: sent ⇒ already applied; unknown /
  //      in-flight ⇒ a failed-shaped unit, nothing runs).
  //   3. claimJobLease — null ⇒ Tx B records `failed(busy)` on the intent row, unit `skipped(busy)`.
  //   4. heartbeat (renewJobAndIntentLeases on the transaction seam, ttl/3) → lostSignal.
  //   5. signal = timeout | shutdown | lostSignal; checkpoint() = pool-level assertJobLeaseCurrent.
  //   6. port.run({ context, job, signal, checkpoint, automation }) — the plugin's governed entry.
  //   7. settled ⇒ stop heartbeat (await its tick) ⇒ Tx B (lock → fenced outcome → release → commit).
  //   8. aborted and not settled within the grace ⇒ `outcome_unknown(timeout_unsettled)`: the lease is NOT
  //      released, the heartbeat keeps running, and the port call + the eventual Tx B are handed to the
  //      service's lifecycle set (trackIntegrationJobTask) so the host's final shutdown barrier drains them.
  //   9. lease lost ⇒ `outcome_unknown(lease_lost)`: no Tx B, no release (the row is not ours any more).

  private integrationJobRuntime(): { leaseTtlMs: number; settleGraceMs: number; shutdownSettleGraceMs: number; heartbeat: NonNullable<AutomationDeps['integrationJobRuntime']>['heartbeat'] } {
    const seams = this.deps.integrationJobRuntime ?? {}
    return {
      leaseTtlMs: seams.leaseTtlMs ?? DEFAULT_JOB_LEASE_TTL_MS,
      // evidence B §12.8 T-level default: one source read (120 s) + 30 s; T-level default for the SHUTDOWN grace
      // is short so stopProducerAdmissions() stays inside the host's 10 s producer barrier.
      settleGraceMs: seams.settleGraceMs ?? 150_000,
      shutdownSettleGraceMs: seams.shutdownSettleGraceMs ?? 2_000,
      heartbeat: seams.heartbeat,
    }
  }

  private runIntegrationJobStep(
    status: AutomationStepResult['status'],
    outcome: RunIntegrationJobOutcome,
    reason: string,
    extra: Record<string, unknown> = {},
  ): AutomationStepResult {
    const result: AutomationStepResult = {
      actionType: 'run_integration_job',
      status,
      output: { outcome, reason, ...extra },
    }
    if (status !== 'success') result.error = `run_integration_job ${outcome} (${reason})`
    return result
  }

  private async resolveIntegrationRunPrincipal(
    binding: { principalId: string; tenantId: string },
    transaction: NonNullable<AutomationDeps['transaction']>,
  ): Promise<IntegrationRunPrincipalResolution> {
    if (this.deps.resolveIntegrationRunPrincipal) return this.deps.resolveIntegrationRunPrincipal(binding)
    try {
      return await transaction(async ({ query }) => {
        await query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
        return resolveIntegrationRunPrincipalOnTransaction({
          query: async (sqlText, params) => {
            const result = await query(sqlText, params)
            return { rows: (Array.isArray(result.rows) ? result.rows : []) as Array<Record<string, unknown>>, rowCount: result.rowCount ?? null }
          },
        }, binding)
      })
    } catch (error) {
      // Values-free: the error's code or name only (never its message, never the binding), so the reason a
      // trigger stopped at not_started(authority_unavailable) is readable in the log without the ledger.
      logger.warn('Automation live-authority read failed; not_started(authority_unavailable)', { errorClass: integrationRunErrorClass(error) })
      return { ok: false, reason: 'authority_unavailable' }
    }
  }

  private async executeCallConnection(
    config: Record<string, unknown>,
    context: ExecutionContext,
    identity: ClassAActionIdentity | undefined,
  ): Promise<AutomationStepResult> {
    const { transaction } = this.deps
    const output = await runCallConnectionStep({
      config,
      executionId: context.executionId,
      sheetId: context.sheetId,
      ruleCreatedBy: context.ruleCreatedBy,
      stepPath: identity?.structuralPath,
    }, {
      port: () => this.deps.connectionCallPort?.(),
      query: this.deps.queryFn,
      readAuthority: async (binding) => (transaction
        ? this.resolveIntegrationRunPrincipal(binding, transaction)
        : { ok: false, reason: 'authority_unavailable' }),
      checkOwner: (binding) => checkConnectionOwnerMembership(transaction, binding),
      ...(this.deps.shutdownSignal ? { shutdownSignal: this.deps.shutdownSignal } : {}),
      track: (task) => this.trackIntegrationJob(task),
    })
    return connectionStepResult('call_connection', output)
  }

  private trackIntegrationJob(task: Promise<unknown>): void {
    const settled = task.then(() => undefined, () => undefined)
    if (this.deps.trackIntegrationJobTask) this.deps.trackIntegrationJobTask(settled)
  }

  /**
   * R-69 1c (ADR §4.2): the step, then EXACTLY ONE integration.run_finished summary per project, emitted HERE —
   * once, after the step's final result — never inside the unit loop, never from a `timeout_unsettled`
   * continuation (its late settlement is the intent ledger's business, not a second event). The step's result
   * is returned unchanged whatever the publish answers.
   *
   * R-69 I6d fix round 2 (F1b): "per project" holds for a step whose ROUTE this trigger verified — see
   * emitRunIntegrationJobSummaries. A step that stopped because its binding could not be verified publishes nothing.
   */
  private async executeRunIntegrationJob(
    config: Record<string, unknown>,
    context: ExecutionContext,
    identity: ClassAActionIdentity | undefined,
  ): Promise<AutomationStepResult> {
    let result: AutomationStepResult
    const route: RunIntegrationJobRouteCheck = { verdict: 'unchecked' }
    try {
      result = await this.executeRunIntegrationJobStep(config, context, identity, route)
    } catch (error) {
      // R-69 1c (ADR §4.1 "exactly one per job", fix-I5): a throw OUTSIDE the unit loop (the unit loop turns its
      // own throws into closed unit results) still ends as a closed step result, so the emitter below has one
      // result to summarize per configured project. Whether it publishes is the route check's (F1b): a throw
      // before the binding checks leaves the route `unchecked`, and the emitter then runs those checks itself
      // before anything is published. Values-free: the error's code or name only — never its message.
      result = this.runIntegrationJobStep('failed', 'failed', integrationRunErrorClass(error))
    }
    await this.emitRunIntegrationJobSummaries(result, config, context, identity, route)
    return result
  }

  /**
   * The two trigger-time checks of the PERSISTED binding, in the step's order. null = both hold; otherwise the step
   * result of the refusal.
   *   1. ADR §6.2 — the binding principal IS the rule's stored creator (the binding is frozen to created_by; a config
   *      whose binding names someone else never runs).
   *   2. R-69 I6a (ADR §3.1 + §6.5) — the rule's sheet is the ACTIVE registered project sheet (registry 087) of the
   *      binding tenant. Archived / never registered / switch off ⇒ unregistered; another tenant's row ⇒ tenant
   *      mismatch — both skipped(principal_unauthorized) with a closed cause (INTEGRATION_RUN_FINISHED_REASONS stays
   *      closed). Unreadable ⇒ not_started(authority_unavailable).
   * Together they are what makes `binding.tenantId` more than text the row happens to hold: the creator is the rule's
   * own, and the registry — not the rule — says this sheet belongs to that tenant.
   */
  private async verifyRunIntegrationJobBinding(
    parsed: NormalizedRunIntegrationJobConfig,
    context: ExecutionContext,
  ): Promise<AutomationStepResult | null> {
    if (parsed.binding.principalId !== context.ruleCreatedBy) {
      return this.runIntegrationJobStep('skipped', 'skipped', 'principal_unauthorized', { cause: 'binding_principal_mismatch' })
    }
    const ruleSheet = await checkRunIntegrationJobRuleSheet(this.deps.queryFn, { sheetId: context.sheetId, tenantId: parsed.binding.tenantId })
    if (ruleSheet.ok === false) {
      if (ruleSheet.refusal === 'unreadable') return this.runIntegrationJobStep('failed', 'not_started', 'authority_unavailable')
      return this.runIntegrationJobStep('skipped', 'skipped', 'principal_unauthorized', {
        cause: ruleSheet.refusal === 'tenant_mismatch' ? 'rule_sheet_tenant_mismatch' : 'rule_sheet_unregistered',
      })
    }
    return null
  }

  /**
   * R-69 1c — the action layer's summaries (automation-run-finished-events.ts). Reads
   * INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED before building anything (the ADR's third read point); needs the
   * persisted config (the projects and the binding tenant, which routes but never rides in the event) and the
   * class-A identity (the deterministic event id). Never throws; a refusal is logged values-free.
   *
   * R-69 I6d fix round 2 (F1b) — THE ROUTE IS A TENANT THIS TRIGGER VERIFIED, OR THERE IS NO SUMMARY. The route tenant
   * decides whose integration.run_finished rules fire, and the publish port checks its shape only. The exact rule:
   *   - a summary is published only when verifyRunIntegrationJobBinding held ON THIS TRIGGER for this config — the
   *     binding principal is the rule's stored creator AND the rule's sheet is the active registered project sheet of
   *     the binding tenant — and it is routed to that tenant;
   *   - the step's own verdict is used when it reached those checks (`verified` / `refused`);
   *   - a step that returned BEFORE them (`unchecked`: the action switch is off, or a throw) has the same two checks
   *     run here, once, before anything is published — so skipped(action_disabled) is still summarized for a rule
   *     whose binding verifies, and for no other;
   *   - refused, unreadable or throwing ⇒ nothing is published (one values-free log line). The step result is not
   *     touched: the execution log still records why the step stopped.
   * So a stop for an unverified binding (principal mismatch, sheet archived / unregistered / another tenant's,
   * registry unreadable or switched off) is no longer summarized: it used to be routed to whatever tenant the stored
   * binding named. Later stops (live authority, port, lease, units) happen after verification and are summarized.
   */
  private async emitRunIntegrationJobSummaries(
    result: AutomationStepResult,
    config: Record<string, unknown>,
    context: ExecutionContext,
    identity: ClassAActionIdentity | undefined,
    route: RunIntegrationJobRouteCheck,
  ): Promise<void> {
    if (!isIntegrationAutomationRunEventEnabled()) return
    try {
      const parsed = parsePersistedRunIntegrationJobConfig(config)
      if (!parsed || !identity) return
      if (route.verdict === 'unchecked') {
        route.verdict = (await this.verifyRunIntegrationJobBinding(parsed, context)) === null ? 'verified' : 'refused'
        if (route.verdict === 'verified') route.tenantId = parsed.binding.tenantId
      }
      if (route.verdict !== 'verified' || typeof route.tenantId !== 'string') {
        logger.warn('run_integration_job summary not published: the binding was not verified on this trigger', { ruleId: context.ruleId, executionId: context.executionId })
        return
      }
      const routeTenantId = route.tenantId
      const parentDepth = (context.triggerEvent as Record<string, unknown> | null | undefined)?._automationDepth
      const events = buildAutomationRunFinishedEvents({
        output: result.output,
        projectNos: parsed.job.projectNos,
        ...(parsed.job.actionId ? { actionId: parsed.job.actionId } : {}),
        rootExecutionId: identity.rootExecutionId,
        executionId: context.executionId,
        actionKey: deriveActionKey({ structuralPath: identity.structuralPath, actionType: 'run_integration_job', canonicalConfig: config }),
        automationDepth: (typeof parentDepth === 'number' && Number.isSafeInteger(parentDepth) && parentDepth >= 0 ? parentDepth : 0) + 1,
        occurredAt: new Date().toISOString(),
      })
      for (const event of events) {
        const published = await publishIntegrationRunFinished(event, { tenantId: routeTenantId }, 'automation')
        if (published.published === false && published.code !== 'SINK_INACTIVE') {
          logger.warn('run_integration_job summary not published', { ruleId: context.ruleId, executionId: context.executionId, code: published.code, ...(published.field ? { field: published.field } : {}) })
        }
      }
    } catch (error) {
      logger.warn('run_integration_job summary emit failed', { ruleId: context.ruleId, executionId: context.executionId, errorClass: integrationRunErrorClass(error) })
    }
  }

  private async executeRunIntegrationJobStep(
    config: Record<string, unknown>,
    context: ExecutionContext,
    identity: ClassAActionIdentity | undefined,
    route: RunIntegrationJobRouteCheck,
  ): Promise<AutomationStepResult> {
    // 0. The switch is read on EVERY trigger (ADR §7): off ⇒ skipped(action_disabled), never a silent success.
    if (!isIntegrationAutomationRunActionEnabled()) return this.runIntegrationJobStep('skipped', 'skipped', 'action_disabled')
    const parsed = parsePersistedRunIntegrationJobConfig(config)
    if (!parsed) return this.runIntegrationJobStep('failed', 'not_started', 'config_invalid')
    if (!identity) return this.runIntegrationJobStep('failed', 'not_started', 'identity_required')
    // 0.5. The persisted binding, checked on EVERY trigger (verifyRunIntegrationJobBinding): its principal is the
    // rule's stored creator (ADR §6.2), and — R-69 I6a, ADR §3.1 + §6.5 — the rule's sheet is still the ACTIVE
    // registered project sheet (registry 087) of the binding tenant. Before the port lookup: nothing is claimed,
    // leased or called. The verdict is handed to the summary emitter (F1b): only a verified tenant is a route.
    const bindingRefusal = await this.verifyRunIntegrationJobBinding(parsed, context)
    if (bindingRefusal) {
      route.verdict = 'refused'
      return bindingRefusal
    }
    route.verdict = 'verified'
    route.tenantId = parsed.binding.tenantId
    const port = this.deps.integrationRunPort ? this.deps.integrationRunPort() : null
    if (!port) return this.runIntegrationJobStep('failed', 'not_started', 'port_inactive')
    const transaction = this.deps.transaction
    if (!transaction) return this.runIntegrationJobStep('failed', 'not_started', 'transaction_seam_required')

    // 1. Live authority, committed before the port runs (ADR §6.4).
    const principal = await this.resolveIntegrationRunPrincipal(parsed.binding, transaction)
    if (principal.ok === false) {
      return principal.reason === 'principal_unauthorized'
        ? this.runIntegrationJobStep('skipped', 'skipped', 'principal_unauthorized')
        : this.runIntegrationJobStep('failed', 'not_started', 'authority_unavailable')
    }

    const runtime = this.integrationJobRuntime()
    const timeoutController = new AbortController()
    const timeoutTimer = setTimeout(() => timeoutController.abort(new RunIntegrationJobAbort('timeout')), parsed.timeoutMs)
    const shutdownSignal = this.deps.shutdownSignal
    const startedMs = Date.now()
    const units: RunIntegrationJobUnitResult[] = []
    try {
      for (const projectNo of parsed.job.projectNos) {
        const scopeKey = jobLeaseScopeKey({ kind: 'stock_prep_pull', tenantId: parsed.binding.tenantId, projectNo })
        const abortedBy = shutdownSignal?.aborted ? 'shutdown' : timeoutController.signal.aborted ? 'timeout' : null
        if (abortedBy) {
          // The step's budget is spent: later projects never start (nothing to lease, nothing to release).
          units.push({ projectNo, scopeKey, outcome: 'not_started', reason: abortedBy, confirmed: false, durationMs: 0 })
          continue
        }
        let unit: RunIntegrationJobUnitResult
        try {
          unit = await this.runIntegrationJobUnit({
            rawConfig: config,
            context,
            identity,
            parsed,
            projectNo,
            scopeKey,
            principal: principal.user,
            port,
            transaction,
            timeoutSignal: timeoutController.signal,
            shutdownSignal,
            runtime,
          })
        } catch (error) {
          // R-69 1c (fix-I5): a throw the unit did not classify itself (it classifies Tx A, the lease claim and the
          // busy write) never ends the loop — the next project still runs and every project keeps its one summary.
          // Where it threw is not known, so the job MAY have started: outcome_unknown, error class only.
          unit = { projectNo, scopeKey, outcome: 'outcome_unknown', reason: integrationRunErrorClass(error), confirmed: false, durationMs: 0 }
        }
        units.push(unit)
        if (unit.outcome === 'outcome_unknown' && unit.reason === 'timeout_unsettled') break
      }
    } finally {
      clearTimeout(timeoutTimer)
    }
    return this.aggregateRunIntegrationJobUnits(units, Date.now() - startedMs)
  }

  private async runIntegrationJobUnit(input: {
    rawConfig: Record<string, unknown>
    context: ExecutionContext
    identity: ClassAActionIdentity
    parsed: NormalizedRunIntegrationJobConfig
    projectNo: string
    scopeKey: string
    principal: IntegrationRunPrincipalUser
    port: IntegrationRunPort
    transaction: NonNullable<AutomationDeps['transaction']>
    timeoutSignal: AbortSignal
    shutdownSignal: AbortSignal | undefined
    runtime: ReturnType<AutomationExecutor['integrationJobRuntime']>
  }): Promise<RunIntegrationJobUnitResult> {
    const { parsed, projectNo, scopeKey, runtime } = input
    const startedMs = Date.now()
    const unit = (outcome: RunIntegrationJobOutcome, reason: string, extra: Partial<RunIntegrationJobUnitResult> = {}): RunIntegrationJobUnitResult => ({
      projectNo,
      scopeKey,
      outcome,
      reason,
      confirmed: false,
      durationMs: Date.now() - startedMs,
      ...extra,
    })
    const tenantId = parsed.binding.tenantId
    // Per-project intent identity (T-level default recorded in the PR): one row per (action, project).
    const intentId: OutboundIntentIdentity = {
      kind: input.identity.kind ?? 'execution',
      rootExecutionId: input.identity.rootExecutionId,
      actionKey: deriveActionKey({ structuralPath: input.identity.structuralPath, actionType: 'run_integration_job', canonicalConfig: input.rawConfig }),
      targetKey: deriveOutboundTargetKey(['stock_prep_pull', tenantId, projectNo]),
    }
    const intentLeaseMs = outboundLeaseForTimeout(parsed.timeoutMs)

    // 2. Tx A — the intent row is ALWAYS written for this action (ADR §5), whatever the class-B switch says.
    // R-69 1c (fix-I5): a database failure here is a closed unit result, never a throw past the loop (ADR §4.1:
    // every project keeps its one summary). The port was not called: `failed`, the error CLASS only.
    let claim: Awaited<ReturnType<typeof claimOutboundIntent>>
    try {
      claim = await claimOutboundIntent(this.deps.queryFn, intentId, { leaseMs: intentLeaseMs })
    } catch (error) {
      return unit('failed', integrationRunErrorClass(error))
    }
    if (claim.decision !== 'proceed' && claim.decision !== 'retry_failed') {
      if (claim.decision === 'skip_sent') return unit('succeeded', 'already_applied', { confirmed: true })
      return unit('outcome_unknown', claim.decision === 'skip_inflight' ? 'inflight_lease' : 'prior_outcome_unknown')
    }
    const attemptToken = claim.attemptToken

    // 3. Job lease — busy ⇒ Tx B records a definite non-delivery (`failed`, busy) and the unit is skipped(busy).
    let lease: Awaited<ReturnType<typeof claimJobLease>>
    try {
      lease = await claimJobLease(this.deps.queryFn, scopeKey, jobLeaseHolderId(input.context.executionId), runtime.leaseTtlMs)
    } catch (error) {
      // R-69 1c (fix-I5): the port was not called — a definite non-delivery, recorded best effort (a write that
      // fails too leaves the pending row to its intent lease; a lease row that did commit is left to its TTL).
      const errorClass = integrationRunErrorClass(error)
      await recordOutboundOutcome(this.deps.queryFn, intentId, 'failed', errorClass, attemptToken).catch(() => undefined)
      return unit('failed', errorClass)
    }
    if (!lease) {
      const busy = await recordOutboundOutcome(this.deps.queryFn, intentId, 'failed', 'busy', attemptToken)
        .catch((): { confirmed: boolean } => ({ confirmed: false }))
      return unit('skipped', 'busy', { confirmed: busy.confirmed })
    }

    // 4. Heartbeat — one transaction per tick in the unified lock order; any 0 rows ⇒ lostSignal.
    const heartbeat = startJobLeaseHeartbeat({
      renew: () => renewJobAndIntentLeases(input.transaction, lease, { id: intentId, attemptToken, leaseMs: intentLeaseMs }, runtime.leaseTtlMs),
      ttlMs: runtime.leaseTtlMs,
      ...(runtime.heartbeat ?? {}),
    })
    // 5. The port's signal and checkpoint (I-5): checkpoint is a plain pool read, never inside a transaction.
    const signal = anyAbortSignal([input.timeoutSignal, ...(input.shutdownSignal ? [input.shutdownSignal] : []), heartbeat.lostSignal])
    const checkpoint = async (): Promise<void> => {
      if (heartbeat.lost || !(await assertJobLeaseCurrent(this.deps.queryFn, lease))) throw new JobLeaseLostError('verify')
    }
    const job: IntegrationRunJob = { kind: 'stock_prep_pull', projectNo, ...(parsed.job.actionId ? { actionId: parsed.job.actionId } : {}) }
    const principalContext = buildIntegrationRunPrincipalContext(input.principal, { parameters: { projectNo } })
    const automation = { ruleId: input.context.ruleId, executionId: input.context.executionId, rootExecutionId: input.identity.rootExecutionId }

    // 6. The port call — its settlement is captured, never thrown past this point.
    const portRun: Promise<PortSettlement> = Promise.resolve()
      .then(() => input.port.run({ context: principalContext, job, signal, checkpoint, automation }))
      .then(
        (summary): PortSettlement => ({ kind: 'resolved', summary: sanitizeIntegrationRunSummary(summary) }),
        (error): PortSettlement => ({ kind: 'rejected', error }),
      )

    // The abort cause as observed at a given moment (settlement time), never re-read later: a timer that fires
    // while Tx B is being prepared must not relabel a run that settled in time.
    const abortCauseNow = (): 'timeout' | 'shutdown' | null =>
      (input.shutdownSignal?.aborted ? 'shutdown' : input.timeoutSignal.aborted ? 'timeout' : null)

    // 7. After the port SETTLED: stop the heartbeat (await its in-flight tick), then Tx B — or nothing, if lost.
    const finalize = async (settled: PortSettlement, abortCause: 'timeout' | 'shutdown' | null): Promise<RunIntegrationJobUnitResult> => {
      await heartbeat.stop()
      if (heartbeat.lost) return unit('outcome_unknown', 'lease_lost')
      const classified = classifyIntegrationRunSettlement(settled, abortCause)
      const finalization = await finalizeJobWithFencedOutcome(input.transaction, lease, { id: intentId, attemptToken }, classified.intentOutcome, classified.reason)
      if (finalization.confirmed === false) {
        return unit('outcome_unknown', finalization.reason === 'lease_lost' ? 'lease_lost' : 'terminal_write_unconfirmed', { summary: classified.summary })
      }
      return unit(classified.outcome, classified.reason, { confirmed: true, summary: classified.summary })
    }

    const settledBeforeAbort = await Promise.race([portRun.then(() => true as const), whenAborted(signal).then(() => false as const)])
    if (settledBeforeAbort) return finalize(await portRun, abortCauseNow())

    // 8/9. Aborted first: wait the cause's grace for the port to settle.
    const cause: 'lease_lost' | 'shutdown' | 'timeout' = heartbeat.lost ? 'lease_lost' : (abortCauseNow() ?? 'timeout')
    const graceMs = cause === 'shutdown' ? runtime.shutdownSettleGraceMs : runtime.settleGraceMs
    const settledInGrace = await Promise.race([portRun.then(() => true as const), delay(graceMs).then(() => false as const)])
    if (settledInGrace) return finalize(await portRun, cause === 'lease_lost' ? abortCauseNow() : cause)
    if (cause === 'lease_lost') {
      // Not the holder any more: nothing to write, nothing to release; shutdown still waits for the dangling call.
      this.trackIntegrationJob(portRun.then(() => heartbeat.stop()))
      return unit('outcome_unknown', 'lease_lost')
    }
    // The port is still running: the lease stays held, the heartbeat keeps renewing, Tx B runs when it settles.
    this.trackIntegrationJob(portRun.then((settled) => finalize(settled, cause)))
    return unit('outcome_unknown', 'timeout_unsettled', { cause })
  }

  private aggregateRunIntegrationJobUnits(units: RunIntegrationJobUnitResult[], durationMs: number): AutomationStepResult {
    const worst = units.reduce<RunIntegrationJobUnitResult | null>(
      (acc, unit) => (acc === null || RUN_INTEGRATION_JOB_OUTCOME_SEVERITY[unit.outcome] > RUN_INTEGRATION_JOB_OUTCOME_SEVERITY[acc.outcome] ? unit : acc),
      null,
    )
    const output = { units: units.map(serializeRunIntegrationJobUnit), durationMs }
    if (!worst) return this.runIntegrationJobStep('failed', 'not_started', 'no_units', output)
    const allConfirmed = units.every((unit) => unit.confirmed)
    if (RUN_INTEGRATION_JOB_SUCCESS_OUTCOMES.has(worst.outcome) && allConfirmed) {
      const alreadyApplied = units.every((unit) => unit.reason === 'already_applied')
      return { ...this.runIntegrationJobStep('success', worst.outcome, worst.reason, output), ...(alreadyApplied ? { alreadyApplied: true } : {}) }
    }
    if (worst.outcome === 'skipped') return this.runIntegrationJobStep('skipped', 'skipped', worst.reason, output)
    return this.runIntegrationJobStep('failed', worst.outcome, worst.reason, output)
  }

  private async executeCreateRecord(
    config: Record<string, unknown>,
    context: ExecutionContext,
    identity?: ClassAActionIdentity,
  ): Promise<AutomationStepResult> {
    const targetSheetId = (config.sheetId as string) || context.sheetId
    const declaredTargetBaseId = typeof config.targetBaseId === 'string' ? config.targetBaseId : undefined
    const data = (config.data as Record<string, unknown>) ?? {}
    const recordId = `rec_${randomUUID()}`

    try {
      // ②b write-gate (closes the §1.3 ungated hole). Pre-②b this method did a BARE INSERT to
      // `config.sheetId ?? context.sheetId` with ZERO permission check, so an automation could create a
      // record in ANY base's sheet ungated. Now a CROSS-BASE create (target sheet base ≠ trigger base)
      // demands an explicit consistent `targetBaseId` (claim == truth) + trigger-actor base-write;
      // a SAME-BASE create is unchanged (no gate).
      const gate = await this.evaluateCrossBaseWrite(targetSheetId, declaredTargetBaseId, context)
      if (gate.crossBase && gate.ok === false) {
        return { actionType: 'create_record', status: 'failed', error: gate.error }
      }

      // 备料 option B: an automation never seeds a human-write-locked (PLM-system) column on a new row.
      const lockRefusal = await this.refuseHumanWriteLockedTargets('create_record', targetSheetId, Object.keys(data), context)
      if (lockRefusal) return lockRefusal

      // rich-longText write-path defense: this bare INSERT bypasses the 5 record-write
      // validators, so sanitize any rich-longText value in `data` against the target sheet's
      // field config before it reaches the DB (inert-by-construction at every writer).
      await this.sanitizeRichLongTextInWritePayload(targetSheetId, data)
      // Field retype slice 3a (ADR §3.11 row 6): pre-fence snapshot, same as executeUpdateRecord.
      const schemaSnapshot = await loadFieldSchemaSnapshot(this.deps.queryFn, targetSheetId, Object.keys(data))

      // P1#2c REPLACE — build the chaining-event payload ONCE (stable `_eventId`) so the same-txn durable
      // enqueue (flag ON, inside the txn below) and the legacy post-commit emit (flag OFF) share one identity.
      const chainEventPayload = withAutomationEventId({
        sheetId: targetSheetId,
        recordId,
        data,
        actorId: context.actorId,
        _automationDepth: ((context.triggerEvent as Record<string, unknown>)?._automationDepth as number ?? 0) + 1,
      })

      // W0 slice ③ (D-1c design-lock, RATIFIED 2026-07-13, §0.5 OD-1..OD-3, §0/§7a site A4): the
      // INSERT and its birth revision now run inside ONE transaction — mirrors `executeUpdateRecord`
      // above / D-1's `executeDeleteRecord`. A failed revision INSERT rolls back the record INSERT: the
      // record and its create revision either both exist or neither does — closing §0's corrected risk
      // (a record created via an uncaptured path is invisible-forever to `reconstructRecordsAtT`, so a
      // later Reset-to-T cannot distinguish "created after T" from "created before T but uncaptured" and
      // destroys it unconditionally). No zero-row guard is added here (unlike the UPDATE branch above):
      // a bare INSERT ... RETURNING with no ON CONFLICT clause cannot return zero rows without the
      // statement itself throwing — there is no "concurrently deleted" analogue for a row that does not
      // exist yet (mirrors slice ①'s form-submit CREATE branch and slice ②'s plugin `createRecord`,
      // neither of which added one).
      // xbase-write-gated: routes through evaluateCrossBaseWrite (gate computed above) — a cross-base
      // create is rejected before this INSERT unless claim==truth + trigger-actor base-write. This is
      // the §1.3 create-to-another-base vector the gate closes. revision-emitted: D-1c slice ③ (A4) — recordRecordRevision(action:'create') below, same txn.
      const skipped = await this.withTransaction(targetSheetId, async (query) => {
        // #4196 Class-A claim — FIRST statement, SAME transaction as the INSERT+revision below. A duplicate
        // (retry/replay) short-circuits: skip the INSERT and its birth revision entirely. The (no-op)
        // transaction still commits cleanly; the caller returns the already-applied success below.
        if (await this.claimClassAOrSkip(query, identity, 'create_record', config) === 'duplicate') {
          return 'duplicate' as const
        }
        // Field retype slice 3a (ADR §3.11 row 6): post-fence re-read before the INSERT.
        const currentFields = await assertFieldSchemaUnchangedAfterFence(query, targetSheetId, schemaSnapshot, Object.keys(data))
        // ADR §3.12, gated (R-22): same validation as update_record, on the same read. `data` is normalised in place,
        // as sanitizeRichLongTextInWritePayload above already does; gate off ⇒ `{}` ⇒ untouched.
        Object.assign(data, validateAutomationOptionValues(currentFields, data))
        if (targetSheetId !== context.sheetId) await assertSheetReferences(query, { sheetId: context.sheetId }, [targetSheetId])
        const { fields: writtenFields } = await assertLinkValueReferences(query, targetSheetId, [data])
        await assertPersonCells(query, targetSheetId, [{ data }], writtenFields)
        // xbase-write-gated: routes through evaluateCrossBaseWrite (gate computed above) — a cross-base
        // create is rejected before this INSERT unless claim==truth + trigger-actor base-write (§1.3 vector).
        // revision-emitted: D-1c slice ③ (A4) — recordRecordRevision(action:'create') below, same txn.
        await query(
          `INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)`,
          [recordId, targetSheetId, JSON.stringify(data)],
        )
        // source='automation' (OD-2). actorId=context.actorId ?? null (OD-3 — the automation actor
        // when present; never a fabricated system actor). snapshot=data: a create's `data` IS the
        // submitted patch (`reconstructRecordsAtT` reads `snapshot` as the full record,
        // record-reconstructor.ts:63 — for a create that IS the whole row, not a re-read from the DB).
        await recordRecordRevision(query, {
          sheetId: targetSheetId,
          recordId,
          version: 1,
          action: 'create',
          source: 'automation',
          actorId: context.actorId ?? null,
          changedFieldIds: Object.keys(data),
          patch: data,
          snapshot: data,
        })
        // P1#2c REPLACE: same-transaction durable enqueue on the SUCCESS path (flag ON) — atomic with the
        // INSERT + birth revision (a revision throw rolls it back; the duplicate-claim early-return above
        // skips it, exactly as the caller below skips the legacy emit). Flag OFF ⇒ no-op.
        await enqueueRecordEventIfDurable(
          { query, isTransaction: true } as unknown as TransactionalQueryable,
          'multitable.record.created',
          chainEventPayload,
        )
        return null
      })
      // #4196: a duplicate claim skipped the INSERT/revision — report the already-applied success and
      // emit NO create event and NO real-time fan-out (a replay must produce zero downstream effect).
      if (skipped === 'duplicate') return this.alreadyAppliedResult('create_record')

      // P1#2c REPLACE: flag OFF ⇒ legacy post-commit emit (byte-identical); flag ON ⇒ SUPPRESSED (the
      // same-txn enqueue above is the delivery path — keep-both would double-deliver the webhook sink).
      emitRecordEventIfLegacy(this.deps.eventBus, 'multitable.record.created', chainEventPayload)

      // C1 real-time fan-out (see executeUpdateRecord) — invalidate the target sheet's room.
      this.publishRecordRealtime('record-created', targetSheetId, recordId, gate.crossBase, context)

      return { actionType: 'create_record', status: 'success', output: { recordId, sheetId: targetSheetId } }
    } catch (err) {
      return { actionType: 'create_record', status: 'failed', error: err instanceof Error ? err.message : String(err) }
    }
  }

  /** Bind the production gate set to the current write transaction; fixed checks are tests only. */
  private fwbGateChecksFor(queryFn: AutomationDeps['queryFn'], org: OrgBoundAccess): FwbGateChecks {
    return this.deps.fwbGateChecksFactory?.(queryFn, org)
      ?? this.deps.fwbGateChecks
      ?? DEFAULT_DENY_FWB_GATES
  }

  /**
   * Freeze every authority source consumed by the FWB execute-time gate before any record lock/write.
   * Existing grant rows are protected by FOR SHARE through the shared record-link lock order. The
   * field-permission table lock also closes the absent-row -> concurrent read-only INSERT phantom.
   * Membership is re-read after locking so a sheet rehome cannot preserve a stale base claim.
   */
  private async lockFwbExecutionAuthority(
    queryFn: AutomationDeps['queryFn'],
    input: {
      userId: string
      ruleId: string
      templateId: string
      templateVersionId: string
      targets: ReadonlyArray<{ baseId: string; sheetId: string }>
    },
  ): Promise<void> {
    await lockRecordLinkMultiTargetAuthorityPhasedOnQuery(queryFn, {
      userId: input.userId,
      targets: input.targets,
    })
    await queryFn('LOCK TABLE field_permissions IN SHARE MODE')
    const rule = await queryFn(
      'SELECT id FROM automation_rules WHERE id = $1 AND enabled = TRUE FOR SHARE',
      [input.ruleId],
    )
    const template = await queryFn(
      'SELECT id FROM approval_templates WHERE id = $1 FOR SHARE',
      [input.templateId],
    )
    const version = await queryFn(
      'SELECT id FROM approval_template_versions WHERE id = $1 AND template_id = $2 FOR SHARE',
      [input.templateVersionId, input.templateId],
    )
    if (rule.rows.length !== 1 || template.rows.length !== 1 || version.rows.length !== 1) {
      throw new Error('fwb_rejected:authority_changed')
    }
    for (const target of input.targets) {
      const membership = await queryFn(
        'SELECT base_id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL',
        [target.sheetId],
      )
      const liveBaseId = (membership.rows[0] as { base_id?: unknown } | undefined)?.base_id
      if (typeof liveBaseId !== 'string' || liveBaseId !== target.baseId) {
        throw new Error('fwb_rejected:target_schema')
      }
    }
  }

  /**
   * FWB activation — `write_approval_form_values` (FWB0 lock, RATIFIED).
   *
   * - mode absent/`create` (FWB-1): writes the approved instance's immutable `form_snapshot` (D4)
   *   into the rule's OWN sheet as a NEW record (D2).
   * - mode `'update'` (FWB-2): updates the existing record addressed by the form's record-link
   *   field (D3); target base/sheet are derived from the pinned template-version schema, never from
   *   client-supplied ids. Cross-base writes go through `evaluateCrossBaseWriteGate` with the rule
   *   creator (not the event actor).
   *
   * Both modes commit claim + record write + revision + durable outbox in ONE transaction (D9).
   * Preconditions fail closed with zero writes: flag OFF → skipped; durable chain OFF → failed
   * (no half-durable path, D10); no rule-execution identity → failed (D11); no transaction seam →
   * failed. Gates default to DENY when unbound.
   */
  private async executeWriteApprovalFormValuesAction(
    config: Record<string, unknown>,
    context: ExecutionContext,
    identity?: ClassAActionIdentity,
  ): Promise<AutomationStepResult> {
    const actionType = 'write_approval_form_values'
    try {
      if (!isFwbWritebackEnabled()) {
        return { actionType, status: 'skipped', output: { reason: 'APPROVAL_FWB_WRITEBACK_ENABLED is OFF' } }
      }
      if (!isDurableDeliveryEnabled()) {
        return {
          actionType,
          status: 'failed',
          error: 'write_approval_form_values requires AUTOMATION_DURABLE_DELIVERY_ENABLED=true — FWB rides the durable chain (FWB0 D9/D10); a half-durable write would silently drop its chained event',
        }
      }
      if (!identity) {
        return {
          actionType,
          status: 'failed',
          error: 'write_approval_form_values requires the rule-execution identity (structural path + lineage root) — ad-hoc single-action dispatch is out of contract (FWB0 D11)',
        }
      }
      if (!this.deps.transaction) {
        return {
          actionType,
          status: 'failed',
          error: 'write_approval_form_values requires the transaction seam — the autocommit fallback cannot honour claim+record+revision+outbox atomicity (FWB0 D9)',
        }
      }
      const modeParsed = parseFwbWriteMode(config.mode)
      if (!modeParsed.ok) {
        return { actionType, status: 'failed', error: 'fwb_rejected:mapping_config:unknown_mode' }
      }
      if (modeParsed.mode === 'update') {
        return await this.executeWriteApprovalFormValuesUpdateAction(config, context, identity)
      }
      return await this.executeWriteApprovalFormValuesCreateAction(config, context, identity)
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err)
      if (message.startsWith('fwb_rejected:') || message.startsWith('write_approval_form_values requires')) {
        return { actionType, status: 'failed', error: message }
      }
      logger.warn('write_approval_form_values execution failed')
      return { actionType, status: 'failed', error: 'fwb_execution_failed' }
    }
  }

  /** Shared completion-event identity extraction for FWB create/update. */
  private parseFwbCompletionContext(context: ExecutionContext): {
    ok: true
    instanceId: string
    templateId: string
    templateVersionId: string
    baseEventId: string
    automationDepth: number
  } | { ok: false; error: string; skipped?: true; skipReason?: string } {
    const trig = (context.triggerEvent && typeof context.triggerEvent === 'object' ? context.triggerEvent : {}) as Record<string, unknown>
    const approval = (trig.approval && typeof trig.approval === 'object' ? trig.approval : {}) as Record<string, unknown>
    const instanceId = typeof approval.instanceId === 'string' ? approval.instanceId.trim() : ''
    const templateId = typeof approval.templateId === 'string' ? approval.templateId.trim() : ''
    const templateVersionId = typeof approval.templateVersionId === 'string'
      ? approval.templateVersionId.trim()
      : ''
    const baseEventId = typeof trig.eventId === 'string' && trig.eventId.trim()
      ? trig.eventId.trim()
      : (typeof trig._eventId === 'string' ? trig._eventId.trim() : '')
    if (!instanceId || !templateId || !templateVersionId || !baseEventId) {
      return {
        ok: false,
        error: 'write_approval_form_values requires an approval completion event carrying instanceId + templateId + templateVersionId + a stable eventId',
      }
    }
    // D1 hard gate: writeback fires on APPROVED completions only — regardless of the rule's outcome filter.
    const transition = (trig.transition && typeof trig.transition === 'object' ? trig.transition : {}) as Record<string, unknown>
    const outcome = typeof transition.toStatus === 'string' && transition.toStatus
      ? transition.toStatus
      : (typeof trig.eventType === 'string' && trig.eventType.startsWith('approval.') ? trig.eventType.slice('approval.'.length) : '')
    if (outcome !== 'approved') {
      return { ok: false, error: '', skipped: true, skipReason: 'fwb_outcome_not_approved' }
    }
    const automationDepth = (typeof trig._automationDepth === 'number' ? trig._automationDepth : 0) + 1
    return { ok: true, instanceId, templateId, templateVersionId, baseEventId, automationDepth }
  }

  /** FWB-1 create path — rule's own sheet (D2). Byte-compatible with pre-FWB-2 wiring. */
  private async executeWriteApprovalFormValuesCreateAction(
    config: Record<string, unknown>,
    context: ExecutionContext,
    identity: ClassAActionIdentity,
  ): Promise<AutomationStepResult> {
    const actionType = 'write_approval_form_values'
    const parsed = this.parseFwbCompletionContext(context)
    if (parsed.ok === false) {
      if (parsed.skipped) return { actionType, status: 'skipped', output: { reason: parsed.skipReason } }
      return { actionType, status: 'failed', error: parsed.error }
    }
    const { instanceId, templateId, templateVersionId, baseEventId, automationDepth } = parsed
    const normalized = normalizeFwbMappings((config as { mappings?: unknown }).mappings)
    if (!normalized.ok) {
      return { actionType, status: 'failed', error: `fwb_rejected:mapping_config:${(normalized as { issue: string }).issue}` }
    }
    if (hasUnavailableFwbNumberMapping(normalized.mappings)) {
      return { actionType, status: 'failed', error: 'fwb_rejected:exact_number_mapping_unavailable' }
    }
    const confirmedVersionId = typeof config.sourceTemplateVersionId === 'string'
      ? config.sourceTemplateVersionId.trim()
      : ''
    if (!confirmedVersionId || confirmedVersionId !== templateVersionId) {
      return { actionType, status: 'failed', error: 'fwb_rejected:source_template_version' }
    }
    const actionKey = deriveActionKey({ structuralPath: identity.structuralPath, actionType, canonicalConfig: config })
    const fwbEventId = `${baseEventId}::fwb::${context.ruleId}::${actionKey}`

    const result = await this.withTransaction(context.sheetId, async (query) => {
      const org = await actingForSheet(query, context.sheetId)
      if (!await isSheetInsideFence(query, context.sheetId, org)) throw new Error('fwb_rejected:target_schema')
      if (this.deps.fwbGateChecksFactory) {
        const ruleMembership = await query(
          'SELECT base_id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL',
          [context.sheetId],
        )
        const ruleBaseId = (ruleMembership.rows[0] as { base_id?: unknown } | undefined)?.base_id
        if (typeof ruleBaseId !== 'string' || !ruleBaseId) throw new Error('fwb_rejected:target_schema')
        await this.lockFwbExecutionAuthority(query, {
          userId: context.ruleCreatedBy,
          ruleId: context.ruleId,
          templateId,
          templateVersionId,
          targets: [{ baseId: ruleBaseId, sheetId: context.sheetId }],
        })
      }
      const gates = this.fwbGateChecksFor(query, org)
      const runtime = await resolveFwbRuntimeMappings(query, context.sheetId, normalized.mappings)
      if (!runtime.ok) throw new Error('fwb_rejected:mapping_target_changed')
      const runtimeMappings = runtime.mappings
      // D4: the immutable form snapshot is the ONLY value source, read server-side inside the txn.
      const snapRes = await query(
        `SELECT form_snapshot FROM approval_instances
          WHERE id = $1 AND template_id = $2 AND template_version_id = $3 AND status = 'approved'
          FOR SHARE`,
        [instanceId, templateId, templateVersionId],
      )
      const snapRow = snapRes.rows[0] as { form_snapshot?: unknown } | undefined
      if (!snapRow) throw new Error('fwb_rejected:instance_not_found')
      const rawSnap = snapRow.form_snapshot
      const formValues = (rawSnap && typeof rawSnap === 'object' && !Array.isArray(rawSnap)
        ? rawSnap
        : (() => { try { return JSON.parse(String(rawSnap ?? '{}')) as Record<string, unknown> } catch { return {} } })()) as Record<string, unknown>
      const trx = { query, isTransaction: true } as unknown as TransactionalQueryable
      const seam: FwbRecordWriteSeam = {
        createRecordWithRevision: async (t, targetSheetId, values) => {
          const recordId = `rec_${randomUUID()}`
          // xbase-write-exempt: FWB-1 writes ONLY the rule's OWN sheet (FWB0 D2).
          // revision-emitted: recordRecordRevision(action:'create') immediately below, SAME transaction.
          await t.query(
            'INSERT INTO meta_records (id, sheet_id, data, version) VALUES ($1, $2, $3::jsonb, 1)',
            [recordId, targetSheetId, JSON.stringify(values)],
          )
          await recordRecordRevision(t.query as AutomationDeps['queryFn'], {
            sheetId: targetSheetId,
            recordId,
            version: 1,
            action: 'create',
            source: 'automation',
            actorId: context.ruleCreatedBy ?? null,
            changedFieldIds: Object.keys(values),
            patch: values,
            snapshot: values,
          })
          return recordId
        },
        enqueueOutbox: async (t, event) => {
          await produceAutomationEvent(
            { query: t.query, isTransaction: true } as unknown as TransactionalQueryable,
            { eventType: event.eventType, eventId: event.eventId, payload: event.payload, automationDepth: event.automationDepth },
          )
        },
      }
      return executeWriteApprovalFormValues(trx, {
        claimId: `fwb_${randomUUID()}`,
        instanceId,
        ruleId: context.ruleId,
        actionKey,
        gateSubject: {
          configurerUserId: context.ruleCreatedBy,
          ruleId: context.ruleId,
          actionKey,
          sourceTemplateId: templateId,
          targetSheetId: context.sheetId,
          mode: 'create',
        },
        mappings: runtimeMappings,
        formValues,
        eventId: fwbEventId,
        automationDepth,
      }, gates, seam)
    })

    if (result.status === 'applied') {
      return { actionType, status: 'success', output: { recordId: result.recordId, sheetId: context.sheetId } }
    }
    if (result.status === 'already_applied') {
      return { actionType, status: 'success', alreadyApplied: true, output: { alreadyApplied: true } }
    }
    if (result.reason === 'permission_gates') {
      return { actionType, status: 'failed', error: `fwb_rejected:permission_gates:${(result.failedGates ?? []).join(',')}` }
    }
    return { actionType, status: 'failed', error: 'fwb_rejected:mapping' }
  }

  /**
   * FWB-2 update path — form-anchored existing record (D3). Target base/sheet from the pinned
   * template-version record-link field props; exact one `{recordId}` from form_snapshot; cross-base
   * via evaluateCrossBaseWriteGate(ruleCreatedBy); reuses executeUpdateBoundRecord for the D9 four-way
   * atomic claim + UPDATE + revision + outbox.
   */
  private async executeWriteApprovalFormValuesUpdateAction(
    config: Record<string, unknown>,
    context: ExecutionContext,
    identity: ClassAActionIdentity,
  ): Promise<AutomationStepResult> {
    const actionType = 'write_approval_form_values'
    const parsed = this.parseFwbCompletionContext(context)
    if (parsed.ok === false) {
      if (parsed.skipped) return { actionType, status: 'skipped', output: { reason: parsed.skipReason } }
      return { actionType, status: 'failed', error: parsed.error }
    }
    const { instanceId, templateId, templateVersionId, baseEventId, automationDepth } = parsed
    const linkField = normalizeFwbUpdateRecordLinkFieldId(config.recordLinkFieldId)
    if (linkField.ok === false) {
      return { actionType, status: 'failed', error: `fwb_rejected:mapping_config:${linkField.issue}` }
    }
    const normalized = normalizeFwbMappings((config as { mappings?: unknown }).mappings)
    if (!normalized.ok) {
      return { actionType, status: 'failed', error: `fwb_rejected:mapping_config:${(normalized as { issue: string }).issue}` }
    }
    if (hasUnavailableFwbNumberMapping(normalized.mappings)) {
      return { actionType, status: 'failed', error: 'fwb_rejected:exact_number_mapping_unavailable' }
    }
    const confirmedVersionId = typeof config.sourceTemplateVersionId === 'string'
      ? config.sourceTemplateVersionId.trim()
      : ''
    if (!confirmedVersionId || confirmedVersionId !== templateVersionId) {
      return { actionType, status: 'failed', error: 'fwb_rejected:source_template_version' }
    }
    const actionKey = deriveActionKey({ structuralPath: identity.structuralPath, actionType, canonicalConfig: config })
    const fwbEventId = `${baseEventId}::fwb::${context.ruleId}::${actionKey}`
    const ruleCreatorId = typeof context.ruleCreatedBy === 'string' ? context.ruleCreatedBy : ''

    // With the writer fence enabled, discover the immutable pinned target before opening the writer
    // transaction so its FIRST statements can acquire both canonical fences in sorted order. The same pin is
    // re-read below while both fences are held; any drift fails closed before a mutation. Flag OFF performs no
    // extra read and keeps the legacy single-sheet transaction behavior unchanged.
    let expectedTarget: { baseId: string; sheetId: string } | null = null
    if (isWriterFenceEnabled()) {
      const targetRes = await this.deps.queryFn(
        `SELECT v.form_schema
           FROM approval_instances i
           JOIN approval_template_versions v ON v.id = i.template_version_id
          WHERE i.id = $1 AND i.template_id = $2 AND i.template_version_id = $3 AND i.status = 'approved'`,
        [instanceId, templateId, templateVersionId],
      )
      const targetRow = targetRes.rows[0] as { form_schema?: unknown } | undefined
      if (!targetRow) throw new Error('fwb_rejected:instance_not_found')
      const targetSchema = targetRow.form_schema && typeof targetRow.form_schema === 'object' && !Array.isArray(targetRow.form_schema)
        ? targetRow.form_schema
        : (() => {
          try { return JSON.parse(String(targetRow.form_schema ?? 'null')) as unknown } catch { return null }
        })()
      expectedTarget = resolveRecordLinkTargetFromSchema(targetSchema, linkField.recordLinkFieldId)
      if (!expectedTarget) throw new Error('fwb_rejected:record_link_field')
    }

    const transactionSheetIds = expectedTarget ? [context.sheetId, expectedTarget.sheetId] : context.sheetId
    const result = await this.withTransaction(transactionSheetIds, async (query) => {
      // D4: immutable form_snapshot + pinned template-version schema are the ONLY sources of truth.
      const snapRes = await query(
        `SELECT i.form_snapshot, v.form_schema
           FROM approval_instances i
           JOIN approval_template_versions v ON v.id = i.template_version_id
          WHERE i.id = $1 AND i.template_id = $2 AND i.template_version_id = $3 AND i.status = 'approved'
          FOR SHARE OF i, v`,
        [instanceId, templateId, templateVersionId],
      )
      const snapRow = snapRes.rows[0] as { form_snapshot?: unknown; form_schema?: unknown } | undefined
      if (!snapRow) throw new Error('fwb_rejected:instance_not_found')

      const rawSchema = snapRow.form_schema && typeof snapRow.form_schema === 'object' && !Array.isArray(snapRow.form_schema)
        ? snapRow.form_schema
        : (() => {
          try { return JSON.parse(String(snapRow.form_schema ?? 'null')) as unknown } catch { return null }
        })()
      const derived = resolveRecordLinkTargetFromSchema(rawSchema, linkField.recordLinkFieldId)
      if (!derived) throw new Error('fwb_rejected:record_link_field')
      const org = await actingForSheet(query, context.sheetId)
      if (!await isSheetInsideFence(query, derived.sheetId, org)) throw new Error('fwb_rejected:target_schema')
      if (
        expectedTarget
        && (derived.sheetId !== expectedTarget.sheetId || derived.baseId !== expectedTarget.baseId)
      ) {
        throw new Error('fwb_rejected:target_schema')
      }
      // S3 fix round 2 (F7a; register R-37): the record this update writes lives on the sheet the pinned FORM
      // SCHEMA names — not the trigger sheet, `targetSheetId` or `sheetId` the pre-dispatch guard
      // (`refuseRecordActionOnStockPrepOverview`) can see. Refuse the read-only stock-preparation overview
      // here, inside the transaction, before the gates, the bound-record checks and any write (the cross-base
      // gate below refuses it too; this holds for a same-base target the gate would wave through).
      if ((await loadStockPreparationOverviewSheetIds(query as AutomationDeps['queryFn'], [derived.sheetId])).size > 0) {
        throw new Error('fwb_rejected:stock_prep_overview_read_only')
      }

      if (this.deps.fwbGateChecksFactory) {
        const ruleMembership = await query(
          'SELECT base_id FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL',
          [context.sheetId],
        )
        const ruleBaseId = (ruleMembership.rows[0] as { base_id?: unknown } | undefined)?.base_id
        if (typeof ruleBaseId !== 'string' || !ruleBaseId) throw new Error('fwb_rejected:target_schema')
        await this.lockFwbExecutionAuthority(query, {
          userId: ruleCreatorId,
          ruleId: context.ruleId,
          templateId,
          templateVersionId,
          targets: [
            { baseId: ruleBaseId, sheetId: context.sheetId },
            { baseId: derived.baseId, sheetId: derived.sheetId },
          ],
        })
      }
      const gates = this.fwbGateChecksFor(query, org)

      const rawSnap = snapRow.form_snapshot
      const formValues = (rawSnap && typeof rawSnap === 'object' && !Array.isArray(rawSnap)
        ? rawSnap
        : (() => { try { return JSON.parse(String(rawSnap ?? '{}')) as Record<string, unknown> } catch { return {} } })()) as Record<string, unknown>

      // D3: exactly one { recordId: string }; 0 / multi / free-text / extra keys → reject (no oracle).
      const boundRecordId = extractExactLinkedRecordId(formValues[linkField.recordLinkFieldId])
      if (!boundRecordId) throw new Error('fwb_rejected:linked_record')

      // Cross-base gate with rule CREATOR (not event actor — §2.2). claim == derived target base.
      // Same-base remains the fast path inside evaluateCrossBaseWriteGate.
      const crossGate = await this.evaluateCrossBaseWriteGate(
        query as AutomationDeps['queryFn'],
        ruleCreatorId || null,
        context.sheetId,
        derived.sheetId,
        derived.baseId,
        org,
      )
      if (crossGate.crossBase && crossGate.ok === false) {
        // Values-free stable reason (do not leak the full gate error string's internal identifiers beyond code).
        throw new Error('fwb_rejected:cross_base')
      }

      // Fire-time type recheck on the DERIVED target sheet (field retype/delete since save → reject).
      const runtime = await resolveFwbRuntimeMappings(query, derived.sheetId, normalized.mappings)
      if (!runtime.ok) throw new Error('fwb_rejected:mapping_target_changed')
      const runtimeMappings = runtime.mappings

      const trx = { query, isTransaction: true } as unknown as TransactionalQueryable
      const queryFn = query as AutomationDeps['queryFn']

      // Production bound-record checks: FOR UPDATE + lock + sheet/own-write/record-scope authority.
      // Missing / unreadable / not-writable share fail-closed codes (no existence oracle on responses).
      const linkChecks: RecordLinkChecks = {
        fillerCanReadRecord: async () => false, // not used at execute time
        recordExists: async (t, sheetId, recordId) => {
          await acquireRecordLinkRowAuthLockOnQuery(t.query, sheetId, recordId)
          const r = await t.query(
            'SELECT id FROM meta_records WHERE sheet_id = $1 AND id = $2 FOR UPDATE',
            [sheetId, recordId],
          )
          return r.rows.length > 0
        },
        recordIsLocked: async (t, sheetId, recordId) => {
          const r = await t.query(
            'SELECT locked, locked_by, created_by FROM meta_records WHERE sheet_id = $1 AND id = $2',
            [sheetId, recordId],
          )
          const row = r.rows[0] as { locked?: unknown; locked_by?: unknown; created_by?: unknown } | undefined
          if (!row) return false // missing → handled by recordExists first
          try {
            ensureRecordNotLocked(ruleCreatorId || null, row, () => new Error('locked'))
            return false
          } catch {
            return true
          }
        },
        configurerCanWriteRecord: async (t, configurerUserId, sheetId, recordId) => {
          if (!configurerUserId) return false
          const resolved = await resolveSheetCapabilitiesForUserOnQuery(queryFn, sheetId, configurerUserId, undefined, undefined, org)
          const sheetScope = (await loadSheetPermissionScopeMap(queryFn, [sheetId], configurerUserId)).get(sheetId)
          const rowRes = await t.query(
            'SELECT created_by FROM meta_records WHERE sheet_id = $1 AND id = $2',
            [sheetId, recordId],
          )
          const createdBy = (rowRes.rows[0] as { created_by?: unknown } | undefined)?.created_by
          const access = {
            ...org,
            userId: configurerUserId,
            permissions: resolved.permissions,
            isAdminRole: resolved.isAdminRole,
          }
          const scopeMap = await loadRecordPermissionScopeMap(queryFn, sheetId, [recordId], configurerUserId)
          return ensureRecordWriteAllowed(
            resolved.capabilities,
            sheetScope,
            access,
            typeof createdBy === 'string' ? createdBy : null,
            'edit',
            scopeMap,
            recordId,
          )
        },
      }

      const seam: FwbUpdateSeam = {
        updateRecordWithRevision: async (t, sheetId, recordId, values) => {
          if (sheetId !== context.sheetId) await assertSheetReferences(t.query, { sheetId: context.sheetId }, [sheetId])
          await assertAutomationPatchReferences(query, sheetId, recordId, values)
          await assertMergeableWriteInTransaction(t.query, 'automation update of the record bound to a form snapshot')
          // xbase-write-gated: evaluateCrossBaseWriteGate accepted the server-pinned target above.
          // lock-guarded: recordExists holds FOR UPDATE and calls ensureRecordNotLocked in this transaction.
          // revision-emitted: recordRecordRevision runs below in this transaction before commit.
          const updateRes = await t.query(
            `UPDATE meta_records
             SET data = COALESCE(data, '{}'::jsonb) || $1::jsonb,
                 version = version + 1,
                 updated_at = NOW()
             WHERE id = $2 AND sheet_id = $3
             RETURNING version, data`,
            [JSON.stringify(values), recordId, sheetId],
          )
          const updatedRow = updateRes.rows[0] as { version?: unknown; data?: unknown } | undefined
          // Fail closed if the locked row vanished between FOR UPDATE and UPDATE (should be impossible
          // under FOR UPDATE, but never report success with a missing mutation).
          if (!updatedRow) throw new Error('fwb_rejected:linked_record_unavailable')
          const nextVersion = Number(updatedRow.version)
          await recordRecordRevision(t.query as AutomationDeps['queryFn'], {
            sheetId,
            recordId,
            version: Number.isFinite(nextVersion) ? nextVersion : 0,
            action: 'update',
            source: 'automation',
            // §2.2: write identity = rule creator, never the event actor (may be null on auto-approve).
            actorId: ruleCreatorId || null,
            changedFieldIds: Object.keys(values),
            patch: values,
            snapshot: normalizeJson(updatedRow.data),
          })
        },
        enqueueOutbox: async (t, event) => {
          await produceAutomationEvent(
            { query: t.query, isTransaction: true } as unknown as TransactionalQueryable,
            { eventType: event.eventType, eventId: event.eventId, payload: event.payload, automationDepth: event.automationDepth },
          )
        },
      }

      return executeUpdateBoundRecord(trx, {
        claimId: `fwb_${randomUUID()}`,
        instanceId,
        ruleId: context.ruleId,
        actionKey,
        gateSubject: {
          configurerUserId: ruleCreatorId,
          ruleId: context.ruleId,
          actionKey,
          sourceTemplateId: templateId,
          targetSheetId: derived.sheetId,
          mode: 'update',
        },
        boundRecordId,
        mappings: runtimeMappings,
        formValues,
        eventId: fwbEventId,
        automationDepth,
      }, gates, linkChecks, seam)
    })

    if (result.status === 'applied') {
      return { actionType, status: 'success', output: { mode: 'update', alreadyApplied: false } }
    }
    if (result.status === 'already_applied') {
      return { actionType, status: 'success', alreadyApplied: true, output: { mode: 'update', alreadyApplied: true } }
    }
    if (result.reason === 'permission_gates') {
      return { actionType, status: 'failed', error: `fwb_rejected:permission_gates:${(result.failedGates ?? []).join(',')}` }
    }
    if (result.reason === 'mapping') {
      return { actionType, status: 'failed', error: 'fwb_rejected:mapping' }
    }
    // Do not expose whether the filler-selected id is missing, locked, or merely
    // unwritable through the persisted execution log. The internal reason still
    // selects the fail-closed control path; the observable code is deliberately uniform.
    return { actionType, status: 'failed', error: 'fwb_rejected:linked_record_unavailable' }
  }

  private async executeSendWebhook(
    config: Record<string, unknown>,
    context: ExecutionContext,
    // #4196 Class-B identity. Present on every rule-driven call; undefined for the ad-hoc single-action
    // dispatch (runSingleAction — no execution lineage, so no intent). Ignored entirely when the flag is OFF.
    identity?: ClassAActionIdentity,
  ): Promise<AutomationStepResult> {
    const url = config.url as string | undefined
    if (!url) {
      return { actionType: 'send_webhook', status: 'failed', error: 'Webhook URL is required' }
    }

    // ── G05 SSRF gate (#5615 "刀 0") ─────────────────────────────────────────
    // `config.url` comes from an automation rule's JSON, i.e. from anyone who can EDIT A RULE — a much
    // wider set than the deploy operator, and the rule row also stores a long-lived `Authorization`
    // header verbatim. Ungated, that made the server a request-forgery proxy that replays stored
    // credentials at the internal network. The identical control has guarded the button-field egress
    // path since B1-S2 (`routes/multitable-button.ts`); this is the same guard on the rule-driven path.
    //
    // PLACEMENT is load-bearing, three ways:
    //  1. BEFORE the header/HMAC assembly below — a refused target never gets a signature computed over
    //     the body, and the caller-supplied headers (Authorization/Cookie/…) are never even materialised.
    //  2. BEFORE `classBOutboundIdentity` / `executeSendWebhookTwoPhase` — so BOTH the legacy retry loop
    //     and the two-phase path are gated by this ONE call, and a refusal consumes NO outbound-intent
    //     claim (Tx A never runs), exactly as the button route refuses before its dedup transaction.
    //  3. BEFORE any `fetchFn` call — refusal means the request is never made, so nothing can leak by
    //     being sent. That is the whole "strip Authorization pointed at localhost" property: we do not
    //     scrub the header, we never dispatch it.
    //
    // The gate judges ONE url — the one the rule stored. It is therefore only a boundary if the dispatch
    // stops at that url: `fetch`'s default `redirect: 'follow'` would hand the method, the body, the
    // caller-supplied headers and the signature headers below to a `Location` this gate never saw
    // (a 307 from a public first hop is enough; the fetch standard has no scheme-downgrade guard, so
    // https-only would not survive a redirect either — that half is read off the spec, not measured
    // here, and it is not what the fix rests on). So BOTH dispatch
    // sites below pass `redirect: 'manual'` and treat a 3xx as a terminal refusal
    // (`WEBHOOK_TARGET_REJECTED:redirect-not-allowed`) — the same posture as the button route, which
    // dispatches through `webhook-pinned-fetch.ts` (`https.request`, which does not follow), and as
    // `guards/egress-dispatcher.ts:201`, which follows manually and re-validates every hop.
    //
    // Refusal is FINAL for this attempt: no retry loop, no fallback, no env override (see the design
    // doc — neither egress path has an internal-target allowlist, by deliberate omission).
    const ssrf = await checkWebhookTargetUrl(url, this.deps.ssrfLookupFn)
    if (!ssrf.ok) {
      // `strict: false` in this package disables discriminated-union narrowing (same reason as the
      // button route); read `reason` off the rejection variant explicitly.
      return this.refusedWebhookTargetResult(url, (ssrf as { reason?: string }).reason, context, false)
    }
    // S0-a: the addresses THIS check approved. Every dispatch below connects to one of them (pinned), so a
    // name that re-resolves somewhere else between the check and the connect cannot move the request.
    const approvedAddresses = (ssrf as { addresses: string[] }).addresses

    const method = (config.method as string) ?? 'POST'
    const headers = { ...((config.headers as Record<string, string>) ?? {}) }
    if (!headers['Content-Type']) {
      headers['Content-Type'] = 'application/json'
    }

    const body = config.body ?? {
      ruleId: context.sheetId,
      recordId: context.recordId,
      data: context.recordData,
      triggeredAt: new Date().toISOString(),
    }
    // Serialize once so the signature is computed over exactly the bytes sent.
    const bodyStr = JSON.stringify(body)

    // Share the webhook-service security posture: HMAC-SHA256 sign the body and
    // stamp a timestamp when a secret is configured, using the same header names
    // and algorithm so a single receiver verifier works for both dispatch paths.
    const secret = typeof config.secret === 'string' ? config.secret : undefined
    if (secret) {
      headers['X-Webhook-Signature'] = WebhookService.signPayload(bodyStr, secret)
      if (!headers['X-Webhook-Timestamp']) {
        headers['X-Webhook-Timestamp'] = new Date().toISOString()
      }
    }

    const timeoutMs = webhookTimeoutMs()

    // #4196 Class-B two-phase (flag ON + identity present). Intent (Tx A) commits BEFORE the send; a prior
    // `sent`/`outcome_unknown` short-circuits with NO network call. When the flag is OFF (or there is no
    // execution identity — the runSingleAction ad-hoc path) this is skipped and the legacy retry loop below
    // runs BYTE-IDENTICAL to pre-slice.
    const outboundId = this.classBOutboundIdentity(identity, 'send_webhook', config)
    if (outboundId) {
      return this.executeSendWebhookTwoPhase(outboundId, { url, method, headers, bodyStr, approvedAddresses, timeoutMs })
    }

    const retries = maxWebhookRetries()

    let lastError: string | undefined
    // #5619 review: the LOG below gets this structured view of the last attempt, never `lastError`. Two
    // separate variables on purpose — the log line physically cannot be handed the free text.
    let lastFailure: WebhookFailureInput = { kind: 'none' }
    let attemptAddresses = approvedAddresses
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) {
        // S0-a: a retry is a NEW send, so it is checked again — the first check covered the first attempt
        // only. A target that now resolves internally is refused here, before anything is dispatched, with
        // the same closed-set shape as the pre-dispatch refusal (`dispatched: true`: earlier attempts went out).
        const recheck = await checkWebhookTargetUrl(url, this.deps.ssrfLookupFn)
        if (!recheck.ok) {
          return this.refusedWebhookTargetResult(url, (recheck as { reason?: string }).reason, context, true)
        }
        attemptAddresses = (recheck as { addresses: string[] }).addresses
      }
      try {
        const controller = new AbortController()
        const timeout = setTimeout(() => controller.abort(), timeoutMs)

        // G05: never follow — following would replay this exact method/body/headers (incl. the signature
        // headers) at a target the gate never judged. The pinned transport does not follow; the fetch-shaped
        // test seam gets `redirect: 'manual'`. Either way a 3xx resolves as itself, with no second request.
        const response = await this.dispatchWebhookAttempt(url, attemptAddresses, {
          method,
          headers,
          body: bodyStr,
          signal: controller.signal,
          timeoutMs,
        })
        clearTimeout(timeout)

        if (isRefusedRedirectStatus(response)) {
          // TERMINAL, and deliberately not `lastError` + retry: retrying re-sends the same body to the
          // same first hop, which will answer 3xx again. Report it as the refusal it is.
          // Identifiers listed one by one — never spread `context`, which carries `recordData` /
          // `triggerEvent` (business values) into the log meta.
          return this.refusedRedirectResult(url, {
            sheetId: context.sheetId,
            ruleId: context.ruleId,
            executionId: context.executionId,
          })
        }

        if (response.ok) {
          return {
            actionType: 'send_webhook',
            status: 'success',
            output: { httpStatus: response.status, attempt: attempt + 1 },
          }
        }

        lastError = `HTTP ${response.status}`
        lastFailure = { kind: 'response', status: response.status }
      } catch (err) {
        // The RAW error, not its message: `classifyWebhookFailure` reads only `name`/`code`/`cause.*`.
        lastFailure = { kind: 'error', error: err }
        // S0-a review F2: on the PINNED transport the raw `https.request` error text names the connected
        // address and port (`connect ECONNREFUSED <ip>:<port>`, TLS alt-name messages quote the host) —
        // the platform `fetch` only ever said `fetch failed`. So the persisted step error gets the closed
        // failure class (same set the log line and `output.failureClass` use), never the transport's text.
        // The fetch-shaped TEST seam keeps its message so existing assertions on it stay meaningful.
        lastError = this.usesPinnedWebhookTransport()
          ? classifyWebhookFailure(lastFailure)
          : err instanceof Error ? err.message : String(err)
      }

      // Wait before retry (simple exponential backoff)
      if (attempt < retries) {
        await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)))
      }
    }

    // Surface the failure in the step result (never silent) — the executor lifts
    // a failed step into the execution log + marks the run failed.
    //
    // G05 VALUES-FREE, CLOSED FAILURE CLASS (#5619 review, P2). This line was
    // `send_webhook to ${redactString(url)} failed … ${lastError}`; the first pass replaced the URL with a
    // host shape but kept `failure: redactString(lastError ?? 'unknown')`. That still leaked, because on
    // the ALLOWED path the TRANSPORT'S OWN free text can BE the credential: a rule whose URL carries
    // userinfo makes the native client throw, at request CONSTRUCTION,
    //   `TypeError: Request cannot be constructed from a URL that includes credentials: https://u:<pw>@h/x`
    // — i.e. `lastError` IS the whole URL — and the shared redactor has no generic userinfo rule
    // (`automation-log-redact.ts:30-61`; `url` is not a `STRUCTURED_FIELDS` member either, :121-143), so it
    // passes through verbatim. Measured on this runtime, not inferred (see the spec's runtime-precondition
    // test). So NO free text goes in this line at all: host SHAPE + a closed-set failure class +
    // identifiers — the same discipline as the refusal line, which never had this hole.
    //
    // SCOPE, stated exactly so the claim is not wider than the code: `lastError` reaches the
    // operator-facing step `error` below. On the production (pinned) transport it is `HTTP <status>` or the
    // closed failure class (S0-a review F2) — no transport text. Only the fetch-shaped test seam still puts
    // an error message there. That string is persisted by `automation-log-service.record()` through `redactValue`,
    // which has the same blind spot, as does the `rule_snapshot` channel, which stores `config.url`
    // verbatim on EVERY run, refused or not. Closing that PERSISTENCE face means changing the shared
    // redactor (four channels + a web mirror) and is deliberately not done here. What this change
    // guarantees is the LOG, and only the log.
    const failureClass = classifyWebhookFailure(lastFailure)
    const hostFamily = webhookHostFamily(url)
    logger.warn('[automation.send_webhook.failed]', {
      hostFamily,
      attempts: retries + 1,
      failureClass,
      sheetId: context.sheetId,
      ruleId: context.ruleId,
      executionId: context.executionId,
    })
    return {
      actionType: 'send_webhook',
      status: 'failed',
      error: `Webhook failed after ${retries + 1} attempts: ${lastError}`,
      // The values-free CLASSIFICATION of the same failure, for anything that triages structurally
      // instead of grepping the `error` prose.
      output: { failureClass, hostFamily, attempts: retries + 1 },
    }
  }

  /**
   * G05: the first hop answered 3xx while we asked for `redirect: 'manual'`, so nothing followed it.
   * Shaped like a pre-dispatch refusal (same code, same closed-set fields, same `WEBHOOK_TARGET_REJECTED:`
   * error prefix) so one alert query covers both, with one honest difference: `dispatched: true`, because
   * the FIRST hop did go out — the gate allowed that url. The `Location` is never read, logged or
   * followed: it is a value chosen by whoever answered, and it is the one input the gate never judged.
   */
  private refusedWebhookTargetResult(
    url: string,
    guardReason: string | undefined,
    context: ExecutionContext,
    dispatched: boolean,
  ): AutomationStepResult {
    // VALUES-FREE: the guard's `reason` is NOT logged — it is only mapped to a closed-set label. The URL
    // (which may carry userinfo/query credentials) and every header value stay out of the log and out of
    // the persisted step result; only the code + host SHAPE are recorded.
    const refusal = classifyWebhookRefusal(url, guardReason)
    logger.warn('[automation.send_webhook.refused]', {
      code: refusal.code,
      refusalClass: refusal.refusalClass,
      hostFamily: refusal.hostFamily,
      // IDENTIFIERS, not values — `sheetId` alone does not locate the rule when a sheet carries many
      // (it only narrows to the sheet), so carry the two the context already holds. Same identifier
      // discipline as the sibling button route (`routes/multitable-button.ts:311-314`).
      sheetId: context.sheetId,
      ruleId: context.ruleId,
      executionId: context.executionId,
    })
    return {
      actionType: 'send_webhook',
      status: 'failed',
      error: `${WEBHOOK_TARGET_REJECTED}:${refusal.refusalClass}`,
      output: {
        code: refusal.code,
        refusalClass: refusal.refusalClass,
        hostFamily: refusal.hostFamily,
        dispatched,
      },
    }
  }

  /**
   * S0-a: ONE webhook send to an address the SSRF check approved. Production (no seam) uses
   * `pinnedHttpsFetch`: it connects to `approvedAddresses[0]` — TLS SNI and `Host` stay the URL's host —
   * and returns a 3xx as a plain status without a second request. The returned object carries only what
   * the callers read (`status`, `ok`, and `type` from a fetch-shaped seam).
   */
  private async dispatchWebhookAttempt(
    url: string,
    approvedAddresses: string[],
    init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal; timeoutMs: number },
  ): Promise<{ status: number; ok: boolean; type?: string }> {
    if (!this.usesPinnedWebhookTransport()) {
      // Fetch-shaped TEST seam (see `AutomationDeps.pinnedWebhookSendFn`).
      return this.deps.fetchFn(url, {
        method: init.method,
        headers: init.headers,
        body: init.body,
        signal: init.signal,
        redirect: 'manual',
      })
    }
    const pinned = approvedAddresses[0]
    if (typeof pinned !== 'string' || pinned.length === 0) {
      // Unreachable for an `ok` check (the guard always returns at least one address); fail closed anyway.
      throw new TypeError('webhook target has no approved address')
    }
    const send: PinnedSendFn = this.deps.pinnedWebhookSendFn ?? pinnedHttpsFetch
    return send(url, pinned, pinnedAddressFamily(pinned), {
      method: init.method,
      headers: init.headers,
      body: init.body,
      timeoutMs: init.timeoutMs,
    })
  }

  /** `false` only for the fetch-shaped TEST seam (`fetchFn` without `pinnedWebhookSendFn`); production is pinned. */
  private usesPinnedWebhookTransport(): boolean {
    return !(this.deps.fetchFn && !this.deps.pinnedWebhookSendFn)
  }

  private refusedRedirectResult(
    url: string,
    ids: Record<string, string | undefined>,
  ): AutomationStepResult {
    const hostFamily = webhookHostFamily(url)
    logger.warn('[automation.send_webhook.refused]', {
      code: WEBHOOK_TARGET_REJECTED,
      refusalClass: REDIRECT_NOT_ALLOWED,
      hostFamily,
      ...ids,
    })
    return {
      actionType: 'send_webhook',
      status: 'failed',
      error: `${WEBHOOK_TARGET_REJECTED}:${REDIRECT_NOT_ALLOWED}`,
      output: {
        code: WEBHOOK_TARGET_REJECTED,
        refusalClass: REDIRECT_NOT_ALLOWED,
        hostFamily,
        dispatched: true,
      },
    }
  }

  /**
   * #4196 Class-B gate: an outbound intent identity is present ONLY when the flag is ON AND the caller
   * supplied a class-A execution identity (a rule-driven dispatch with a lineage root). Unlike class-A this
   * does NOT require `deps.transaction` — the intent row is its own commit (Tx A) via the autocommit
   * `queryFn`, with no DB mutation to co-commit. `config` is passed RAW to `deriveActionKey` so the outbound
   * key is the SAME §2.1 identity as the class-A claim / §4 fingerprint.
   */
  private classBOutboundIdentity(
    identity: ClassAActionIdentity | undefined,
    actionType: AutomationActionType,
    config: unknown,
  ): OutboundIntentIdentity | null {
    if (!isClassBOutboundEnabled() || !identity) return null
    return {
      kind: identity.kind ?? 'execution',
      rootExecutionId: identity.rootExecutionId,
      actionKey: deriveActionKey({ structuralPath: identity.structuralPath, actionType, canonicalConfig: config }),
    }
  }

  /**
   * #4196 Class-B two-phase send for send_webhook. Tx A (claim) already decided we may attempt; here we
   * attempt EXACTLY ONCE — a send is at-most-once on this path, so there is NO in-call resend on an ambiguous
   * failure (that would be the duplicate external effect `outcome_unknown` exists to forbid). Classify the
   * single attempt, record the outcome (Tx B, guarded single-writer), and map to a step result:
   *   - sent            → success;
   *   - failed          → failed (definite pre-dispatch non-delivery; a later retry re-attempts via Tx A);
   *   - outcome_unknown  → a FAILED-shaped step naming outcome_unknown (operator-visible; NEVER auto-resent).
   */
  private async executeSendWebhookTwoPhase(
    outboundId: OutboundIntentIdentity,
    req: {
      url: string
      method: string
      headers: Record<string, string>
      bodyStr: string
      approvedAddresses: string[]
      timeoutMs: number
    },
  ): Promise<AutomationStepResult> {
    // Tx A — intent committed BEFORE the network call; the claim mints THIS attempt's token and a lease that
    // outlives the transport timeout. Every skip decision means no send (sent → alreadyApplied; unknown /
    // in-flight → a failed-shaped step that stops dependents).
    const claim = await claimOutboundIntent(this.deps.queryFn, outboundId, { leaseMs: outboundLeaseForTimeout(req.timeoutMs) })
    if (claim.decision !== 'proceed' && claim.decision !== 'retry_failed') {
      return this.outboundSkipResult('send_webhook', claim.decision)
    }

    // decision is 'proceed' | 'retry_failed' → attempt ONCE.
    let attempt: OutboundAttemptResult
    let redirected = false
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), req.timeoutMs)
    try {
      // G05 / S0-a: same posture as the legacy loop — connect to the approved (pinned) address and never
      // follow a `Location` the gate did not judge.
      const response = await this.dispatchWebhookAttempt(req.url, req.approvedAddresses, {
        method: req.method,
        headers: req.headers,
        body: req.bodyStr,
        signal: controller.signal,
        timeoutMs: req.timeoutMs,
      })
      attempt = { kind: 'response', status: response.status }
      redirected = isRefusedRedirectStatus(response)
    } catch (err) {
      attempt = classifyFetchError(err)
    } finally {
      clearTimeout(timeout)
    }

    const outcome = classifyOutboundResult(attempt)
    const reason = outboundReasonClass(attempt) // bounded, redacted class — never a body/URL/token
    // Tx B — the SAME attempt records the terminal outcome, fenced `status='pending' AND attempt_token=mine`.
    // `confirmed` is whether THIS write landed on exactly one row; success may only be reported when it did.
    const record = await recordOutboundOutcome(this.deps.queryFn, outboundId, outcome, reason, claim.attemptToken)
    const httpStatus = attempt.kind === 'response' ? attempt.status : null

    if (redirected) {
      // A 3xx is never 2xx, so `classifyOutboundResult` already classified it as the ambiguous outcome it
      // is (the first hop DID receive the body) and Tx B above ran — the intent row is not left pending
      // and nothing is auto-resent. Only the step label changes: say "we refused to follow" rather than
      // "unknown outcome", so an operator is not sent hunting for a delivery a redirect ate.
      return this.refusedRedirectResult(req.url, {
        rootExecutionId: outboundId.rootExecutionId,
        actionKey: outboundId.actionKey,
      })
    }

    if (outcome === 'sent') {
      if (!record.confirmed) {
        // 2xx came back, but the ledger row is no longer this attempt's `pending` (its lease expired and a
        // replay flipped it to outcome_unknown, or it was terminalized elsewhere). The ledger — what later
        // steps and retries consult — does not say `sent`, so this step must not say success either.
        logger.warn(`send_webhook to ${redactString(req.url)} → sent_2xx but the terminal write was not confirmed by this attempt; reported as outcome_unknown`)
        return {
          actionType: 'send_webhook',
          status: 'failed',
          error: 'send_webhook outcome_unknown (sent_2xx, terminal write not confirmed by this attempt); reconcile the intent ledger, not auto-resent',
          output: { outcome: 'outcome_unknown', reason: 'terminal_write_unconfirmed', httpStatus },
        }
      }
      return {
        actionType: 'send_webhook',
        status: 'success',
        output: { outcome: 'sent', httpStatus },
      }
    }
    if (outcome === 'failed') {
      // Definite non-delivery (nothing left the client) — retryable; the run is marked failed. An unconfirmed
      // write here means the row was already terminalized elsewhere; the step stays failed either way.
      return {
        actionType: 'send_webhook',
        status: 'failed',
        error: `send_webhook definite non-delivery (${reason}); eligible for retry`,
        output: { outcome: 'failed', reason, terminalWriteConfirmed: record.confirmed },
      }
    }
    // outcome_unknown — the send MAY have happened; surfaced as failed so the run does NOT silently succeed,
    // and NEVER auto-resent (a retry consults the intent row and skips).
    // G05 VALUES-FREE (same reason as the legacy failure line): `redactString(req.url)` left userinfo and
    // non-`access_token` query credentials intact, and this line fires on the ALLOWED path where the gate
    // has already had its say. Host SHAPE + the bounded reason class + identifiers only.
    logger.warn('[automation.send_webhook.outcome_unknown]', {
      hostFamily: webhookHostFamily(req.url),
      reason, // already a bounded class (`outboundReasonClass`) — never a body/URL/token
      rootExecutionId: outboundId.rootExecutionId,
      actionKey: outboundId.actionKey, // structural path + action type + config HASH; no config values
    })
    return {
      actionType: 'send_webhook',
      status: 'failed',
      error: `send_webhook outcome_unknown (${reason}); recorded, not auto-resent`,
      output: { outcome: 'outcome_unknown', reason },
    }
  }

  private async executeSendNotification(
    config: Record<string, unknown>,
    context: ExecutionContext,
  ): Promise<AutomationStepResult> {
    const userIds = config.userIds as string[] | undefined
    // F9b r3: message shaping is now the button route's, byte-for-byte
    // (routes/multitable-button.ts:229 `typeof ... === 'string' ? ....trim() : ''`). Before this, a
    // whitespace-only or non-string message passed `if (!message)` and persisted a BLANK durable
    // notification row - the bell renders `message` verbatim (MetaNotificationBell.vue:41-45), so a
    // blank row is an undismissable no-op for the recipient. Both cases now take the same explicit
    // step failure the button answers with MESSAGE_REQUIRED. The trimmed value is also what gets
    // written and emitted, so padding never reaches the notification centre.
    const message = typeof config.message === 'string' ? config.message.trim() : ''

    if (!userIds || userIds.length === 0) {
      return { actionType: 'send_notification', status: 'failed', error: AUTOMATION_NO_RECIPIENTS_ERROR }
    }
    if (!message) {
      return { actionType: 'send_notification', status: 'failed', error: 'Notification message is required' }
    }

    // F9b: normalize ONCE (trim + dedupe, the button route's exact recipient shaping) so the
    // membership check, the durable rows and the emitted payload all speak about the SAME list.
    let recipients = normalizeNotificationRecipients(userIds)
    if (recipients.length === 0) {
      return { actionType: 'send_notification', status: 'failed', error: AUTOMATION_NO_RECIPIENTS_ERROR }
    }
    const named = recipients.length

    // F9b §4 FAIL-CLOSED SINK — no queryFn ⇒ no durable notification is possible. Do NOT fall back to
    // an eventBus-only "delivery": that is exactly the phantom (test ran green, notification centre
    // empty) this slice closes.
    const queryFn = this.deps.queryFn
    if (typeof queryFn !== 'function') {
      return { actionType: 'send_notification', status: 'failed', error: AUTOMATION_NOTIFICATION_SINK_UNAVAILABLE_ERROR }
    }

    // F9b §1 RECIPIENT HARD-REJECT (no write) — see checkNotificationRecipients. Fail-closed on BOTH
    // its branches (outside-roster and roster-unreadable); r2 split it out of the write try/catch so the
    // reported stage is the stage that broke, and so the DRY RUN can run the identical check read-only.
    const gate = await this.checkNotificationRecipients(queryFn, recipients, context)
    if (!gate.ok) {
      return { actionType: 'send_notification', status: 'failed', error: gate.error }
    }
    recipients = gate.recipients

    let persisted: number
    try {
      // F9b §2 DURABLE WRITE FIRST — one `notification.sent` row per recipient through the SAME seam
      // the button route uses (no parallel INSERT, no new table, no dedup ledger borrowed from the
      // button). A missing table or a failing INSERT is NEVER swallowed (no isUndefinedTableError
      // "0 rows = success" here): it throws into the catch below and the step fails, so a
      // `status:'success'` always implies durable rows.
      // r2: `inserted` is the seam's OWN count (record-subscription-service.ts re-trims/re-filters before
      // it builds rows), so output.persisted is a MEASUREMENT of what was written, not a restatement of
      // what we asked for.
      const result = await insertRecordSubscriptionNotifications(queryFn, {
        userIds: recipients,
        sheetId: context.sheetId,
        recordId: context.recordId,
        eventType: 'notification.sent',
        message,
        actorId: context.actorId ?? null,
      })
      persisted = result.inserted
      // Somebody may have left since the check above: the insert names those it wrote to.
      recipients = result.userIds ?? recipients
    } catch (err) {
      return {
        actionType: 'send_notification',
        status: 'failed',
        error: `send_notification durable write failed: ${err instanceof Error ? err.message : String(err)}`,
      }
    }
    if (recipients.length === 0) {
      return {
        actionType: 'send_notification',
        status: 'skipped',
        error: AUTOMATION_RECIPIENT_NOT_AUTHORIZED_ERROR,
        output: { notifiedUsers: 0, persisted, ...skippedRecipientsOutput(named) },
      }
    }

    try {
      // F9b §2 EMIT AFTER THE WRITE — the legacy realtime event still fires for any in-memory
      // subscriber, but it can no longer announce a notification that was never persisted.
      this.deps.eventBus.emit('automation.notification', {
        userIds: recipients,
        message,
        sheetId: context.sheetId,
        recordId: context.recordId,
        actorId: context.actorId,
      })
    } catch (err) {
      // Pre-F9b behaviour for a throwing subscriber is kept (step fails). The durable rows are
      // already committed at this point — stated plainly rather than papered over.
      return { actionType: 'send_notification', status: 'failed', error: err instanceof Error ? err.message : String(err) }
    }

    return {
      actionType: 'send_notification',
      status: 'success',
      output: { notifiedUsers: recipients.length, persisted, ...skippedRecipientsOutput(named - recipients.length) },
    }
  }

  /**
   * F9b §1 RECIPIENT GATE — the ONE membership check for this action. LIVE PATH ONLY.
   *
   * r2 NOTE (refutation A, blocker 2 — why the dry run does NOT call this): the simulate path is a
   * pinned ZERO-DATABASE path (tests/unit/automation-v1.test.ts asserts `expect(deps.queryFn)
   * .not.toHaveBeenCalled()` for every simulated step — 14 places, e.g. :679/:805/:1164), so a
   * read-only roster preflight in simulate cannot be added without relaxing that invariant. The
   * consequence is stated plainly instead of papered over: a TEST RUN never validates recipients, so a
   * pre-existing rule aimed at someone outside the roster still test-runs green and only fails on its
   * first LIVE trigger (and then skips the actions after it). Closing that needs its own slice
   * (preflight + the zero-DB simulate invariant re-decided together); it is NOT done here.
   *
   * Same resolver, same set, SAME ARGUMENT as the button route (`loadSheetMemberUserIdSet(query,
   * sheetId)`, routes/multitable-button.ts:243) — one recipient口径 for both surfaces, no drift. ANY
   * recipient outside the roster fails the WHOLE step: no partial delivery, no durable row, no emit.
   * WIDTH: the roster is the platform selectable-people set, NOT a per-sheet grant — see
   * AUTOMATION_RECIPIENT_NOT_AUTHORIZED_ERROR above for the exact derivation.
   * The `context.sheetId` argument is pinned by tests/unit/automation-rule-notification-persist.test.ts
   * (“roster is resolved for the TRIGGERING sheet” asserts $1 of the roster query), because a roster
   * read keyed by the wrong id would still answer a plausible list and stay green otherwise.
   *
   * FAIL-CLOSED ON BOTH BRANCHES, by two DIFFERENT mechanisms (r2 states them separately because r1's
   * comment described only the first): a roster that resolves to ZERO ROWS is the EMPTY set, so every
   * recipient is outside it ⇒ rejected; a roster read that THROWS never produces a set at all ⇒ the
   * catch below rejects with ROSTER_UNAVAILABLE. Neither branch can fall through to a write.
   */
  private async checkNotificationRecipients(
    queryFn: AutomationDeps['queryFn'],
    recipients: string[],
    context: ExecutionContext,
  ): Promise<NotificationRecipientGate> {
    let memberSet: Set<string>
    try {
      memberSet = await loadSheetMemberUserIdSet(queryFn, context.sheetId)
      recipients = (await keepPrincipals(queryFn, { sheetId: context.sheetId }, { userIds: recipients })).userIds
    } catch (err) {
      logger.warn('[automation.send_notification] recipient roster unreadable; delivery refused', {
        sheetId: context.sheetId,
        ruleId: context.ruleId,
        requested: recipients.length, // counts only — never the ids, never the message
        error: err instanceof Error ? err.name : 'unknown',
      })
      return { ok: false, error: AUTOMATION_NOTIFICATION_ROSTER_UNAVAILABLE_ERROR, rejected: recipients.length }
    }

    const rejected = recipients.filter((userId) => !memberSet.has(userId)).length
    if (rejected > 0) {
      logger.warn('[automation.send_notification] recipients rejected: outside selectable-people roster', {
        sheetId: context.sheetId,
        ruleId: context.ruleId,
        requested: recipients.length,
        rejected, // counts only — never the ids, never the message
      })
      return { ok: false, error: AUTOMATION_RECIPIENT_NOT_AUTHORIZED_ERROR, rejected }
    }
    return { ok: true, recipients }
  }


  private async executeSendEmail(
    config: SendEmailConfig,
    context: ExecutionContext,
    // #4196 Class-B identity. Present on every rule-driven call; undefined for the ad-hoc single-action
    // dispatch (runSingleAction). Ignored entirely when AUTOMATION_CLASSB_OUTBOUND_ENABLED is OFF.
    identity?: ClassAActionIdentity,
  ): Promise<AutomationStepResult> {
    const recipients = Array.from(new Set(
      (Array.isArray(config.recipients) ? config.recipients : [])
        .filter((entry): entry is string => typeof entry === 'string')
        .map((entry) => entry.trim())
        .filter(Boolean),
    ))
    const subjectTemplate = typeof config.subjectTemplate === 'string' ? config.subjectTemplate.trim() : ''
    const bodyTemplate = typeof config.bodyTemplate === 'string' ? config.bodyTemplate.trim() : ''

    if (!recipients.length) {
      return { actionType: 'send_email', status: 'failed', error: 'send_email requires at least one recipient' }
    }
    if (!subjectTemplate) {
      return { actionType: 'send_email', status: 'failed', error: 'send_email subjectTemplate is required' }
    }
    if (!bodyTemplate) {
      return { actionType: 'send_email', status: 'failed', error: 'send_email bodyTemplate is required' }
    }
    if (!this.deps.notificationService) {
      return { actionType: 'send_email', status: 'failed', error: 'NotificationService is not configured for send_email automation action' }
    }

    // Non-null after the guard above; captured so the two-phase helper shares the exact instance.
    const notificationService = this.deps.notificationService
    const templateData: Record<string, unknown> = {
      sheetId: context.sheetId,
      recordId: context.recordId,
      actorId: context.actorId ?? '',
      record: context.recordData,
      ...integrationRunTemplateVars(context),
    }
    const subject = renderAutomationTemplate(subjectTemplate, templateData).trim()
    const content = renderAutomationTemplate(bodyTemplate, templateData).trim()

    const notification: Notification = {
      channel: 'email',
      subject,
      content,
      recipients: recipients.map((recipient) => ({ id: recipient, type: 'email' })),
      metadata: {
        source: 'automation',
        actionType: 'send_email',
        ruleId: context.ruleId,
        sheetId: context.sheetId,
        recordId: context.recordId,
        actorId: context.actorId ?? null,
      },
    }

    // #4196 Class-B two-phase (flag ON + identity present). Intent (Tx A) commits BEFORE the send; a prior
    // `sent`/`outcome_unknown` short-circuits with NO send. Flag OFF (or no execution identity — the
    // runSingleAction ad-hoc path) ⇒ the legacy send below runs BYTE-IDENTICAL to pre-slice (no intent
    // row, no classification, no outcome write).
    const outboundId = this.classBOutboundIdentity(identity, 'send_email', config)
    if (outboundId) {
      return this.executeSendEmailTwoPhase(outboundId, notificationService, notification, recipients.length)
    }

    const result = await notificationService.send(notification)

    if (result.status === 'failed') {
      return {
        actionType: 'send_email',
        status: 'failed',
        error: result.failedReason ?? 'NotificationService email send failed',
        output: result,
      }
    }

    // Positive match: only `sent` (provider accepted) is success. A simulated or not-attempted result is a
    // skipped step (never success, never a transport error); a deferred / unrecognised literal fails closed.
    const delivery = mapSendEmailDeliveryOutcome(result)
    if (delivery.outcome === 'sent') {
      return {
        actionType: 'send_email',
        status: 'success',
        output: {
          notificationId: result.id,
          notificationStatus: result.status,
          recipientCount: recipients.length,
        },
      }
    }
    if (delivery.outcome === 'failed') {
      return {
        actionType: 'send_email',
        status: 'skipped',
        output: {
          outcome: SEND_EMAIL_NOT_SENT_OUTCOME,
          reason: delivery.reason,
          notificationId: result.id,
          notificationStatus: result.status,
          recipientCount: recipients.length,
        },
      }
    }
    return {
      actionType: 'send_email',
      status: 'failed',
      error: `send_email outcome_unknown (${delivery.reason}: deferred or unrecognised notification result); not auto-resent`,
      output: {
        outcome: 'outcome_unknown',
        reason: delivery.reason,
        notificationId: result.id,
        notificationStatus: result.status,
        recipientCount: recipients.length,
      },
    }
  }

  /**
   * #4196 Class-B two-phase send for send_email. Tx A (claim) already decided we may attempt; here we attempt
   * EXACTLY ONCE (at-most-once — no in-call resend on an ambiguous failure), classify, record the outcome
   * (Tx B, guarded single-writer), and map to a step result.
   *
   * CLASSIFICATION (fail-closed; the single mapping is `mapSendEmailDeliveryOutcome`):
   *   - `sent`  ⇐ ONLY a `NotificationResult.status === 'sent'` (the transport / provider accepted the
   *     recipients). Matched positively; "not failed" is never success.
   *   - `failed` (the ledger's retryable literal) ⇐ ONLY when the channel EXPLICITLY reported that nothing was
   *     attempted: `simulated` (development mock, no transport call) or `cancelled` (no recipient of the
   *     channel's type / transport disabled). Nothing left the client, so a re-attempt cannot duplicate an
   *     email; the step is `skipped`, never success. `last_error` carries the closed-set reason token.
   *   - `outcome_unknown` ⇐ a `failed` result, a throw, `pending` / `scheduled`, or any literal the mapping does
   *     not know. `NotificationService.send()` catches transport errors and returns a REDACTED reason with no
   *     socket code, so DEFINITE pre-dispatch non-delivery (DNS / connection-refused / TLS = nothing left the
   *     client) cannot be told apart from post-dispatch loss (timeout / reset after DATA = MAY have been
   *     delivered); `classifyOutboundResult` / `classifyFetchError` are inapplicable. Never auto-resent.
   */
  private async executeSendEmailTwoPhase(
    outboundId: OutboundIntentIdentity,
    notificationService: Pick<NotificationService, 'send'>,
    notification: Notification,
    recipientCount: number,
  ): Promise<AutomationStepResult> {
    // Tx A — intent committed BEFORE the send; the claim mints THIS attempt's token. Every skip decision
    // means no send (sent → alreadyApplied; unknown / in-flight → a failed-shaped step that stops dependents).
    const claim = await claimOutboundIntent(this.deps.queryFn, outboundId)
    if (claim.decision !== 'proceed' && claim.decision !== 'retry_failed') {
      return this.outboundSkipResult('send_email', claim.decision)
    }

    // decision is 'proceed' | 'retry_failed' → attempt ONCE.
    let outcome: OutboundOutcome
    let reason: string
    let sendResult: NotificationResult | null = null
    try {
      sendResult = await notificationService.send(notification)
      // The single fail-closed mapping (see the method doc): `sent` only on a positive `sent`; explicit
      // simulated / not-attempted ⇒ `failed` (nothing left the client, retryable); everything else ⇒
      // outcome_unknown (never a false `failed` that would permit a resend / duplicate email).
      const delivery = mapSendEmailDeliveryOutcome(sendResult)
      outcome = delivery.outcome
      reason = delivery.reason
    } catch {
      // send() is not expected to throw (it catches internally), but a throw is equally un-provable as
      // pre-dispatch non-delivery ⇒ fail closed to outcome_unknown, never plain failed.
      outcome = 'outcome_unknown'
      reason = SEND_EMAIL_OUTCOME_REASONS.sendThrew
    }

    // Tx B — the SAME attempt records the terminal outcome (fenced `status='pending' AND attempt_token=mine`).
    const record = await recordOutboundOutcome(this.deps.queryFn, outboundId, outcome, reason, claim.attemptToken)

    if (outcome === 'failed') {
      // The channel explicitly reported no attempt (simulated / not attempted): a skipped step, never success.
      // The ledger row is `failed` (retryable) when this attempt's terminal write landed; when it did not
      // (lease expired and flipped elsewhere) the step still made no send, so it stays skipped and says so.
      return {
        actionType: 'send_email',
        status: 'skipped',
        output: {
          outcome: SEND_EMAIL_NOT_SENT_OUTCOME,
          reason,
          notificationId: sendResult?.id,
          notificationStatus: sendResult?.status,
          recipientCount,
          ...(record.confirmed ? {} : { terminalWriteConfirmed: false }),
        },
      }
    }

    if (outcome === 'sent') {
      if (!record.confirmed) {
        // The ledger row is no longer this attempt's `pending` (lease expired and flipped, or terminalized
        // elsewhere): the ledger does not say `sent`, so this step must not report success.
        return {
          actionType: 'send_email',
          status: 'failed',
          error: 'send_email outcome_unknown (sent, terminal write not confirmed by this attempt); reconcile the intent ledger, not auto-resent',
          output: {
            outcome: 'outcome_unknown',
            reason: 'terminal_write_unconfirmed',
            notificationId: sendResult?.id,
            notificationStatus: sendResult?.status,
            recipientCount,
          },
        }
      }
      return {
        actionType: 'send_email',
        status: 'success',
        output: {
          outcome: 'sent',
          notificationId: sendResult?.id,
          notificationStatus: sendResult?.status,
          recipientCount,
        },
      }
    }
    // outcome_unknown — the email MAY have been delivered; surfaced as failed so the run does NOT silently
    // succeed, and NEVER auto-resent (a retry consults the intent row and skips).
    return {
      actionType: 'send_email',
      status: 'failed',
      error: `send_email outcome_unknown (${reason}); recorded, not auto-resent`,
      output: {
        outcome: 'outcome_unknown',
        reason,
        ...(sendResult ? { notificationStatus: sendResult.status, failedReason: sendResult.failedReason } : {}),
      },
    }
  }

  /**
   * A-2b (one-tap lock #3594, owner-ratified): approval-card delivery.
   * - Only meaningful on approval.task_created rules: the recipient is FIXED from the trigger
   *   event's assignee (rule authors cannot supply users — no misdelivery surface).
   * - Ledger-first: the dingtalk_approval_card_deliveries row is written BEFORE the send (the
   *   callback/decision-page anchor), task_id recorded on success, send_status/send_error make a
   *   failed send traceable. Unbound recipients get a `skipped` row on the person-delivery
   *   telemetry (no card row — nothing to anchor) and NEVER a guessed mapping.
   * - The deep link carries ONLY the delivery id + an HMAC token (values-free): the decision page
   *   resolves everything server-side through the card-delivery wrapper (§4/§5), never raw /actions.
   */
  private async executeSendDingTalkApprovalCard(
    context: ExecutionContext,
    // #4196 Class-B follow-up. `config` (raw action config) feeds the §2.1 action-key; `identity` is the
    // execution lineage. Both are ignored when AUTOMATION_CLASSB_OUTBOUND_ENABLED is OFF (byte-identical).
    config: unknown,
    identity?: ClassAActionIdentity,
  ): Promise<AutomationStepResult> {
    const actionType = 'send_dingtalk_approval_card' as const
    const event = context.triggerEvent as {
      eventType?: unknown
      approval?: { instanceId?: unknown; requestNo?: unknown; templateId?: unknown }
      task?: { nodeKey?: unknown; entryEpoch?: unknown; assigneeUserId?: unknown; sourceStep?: unknown }
    } | null
    const instanceId = typeof event?.approval?.instanceId === 'string' ? event.approval.instanceId : ''
    const nodeKey = typeof event?.task?.nodeKey === 'string' ? event.task.nodeKey : ''
    const assigneeUserId = typeof event?.task?.assigneeUserId === 'string' ? event.task.assigneeUserId : ''
    if (event?.eventType !== 'approval.task_created' || !instanceId || !nodeKey || !assigneeUserId) {
      return { actionType, status: 'failed', error: 'send_dingtalk_approval_card requires an approval.task_created trigger event' }
    }

    // Integration-scoped credentials switch, read ONCE for this step so every decision below agrees.
    // OFF: the public URL, the OA card credentials and their failure bookkeeping are exactly as before.
    const strict = isMultiOrgStrict()
    const integrationScoped = strict || isDingTalkIntegrationScopedCredentialsEnabled()

    // CFG-1: env first, stored directory-integration config as fallback (same-source with the
    // wrapper's verify — see approval-card-config.ts). Empty still fail-closes the send.
    // Switch ON: resolved below from the ASSIGNEE's integration instead, once it is known.
    let baseUrl = ''
    if (!integrationScoped) {
      baseUrl = (await resolveApprovalCardPublicAppUrl(this.deps.queryFn)) ?? ''
      if (!baseUrl) {
        return { actionType, status: 'failed', error: 'PUBLIC_APP_URL or APP_BASE_URL (or the stored approval-card public app URL) is required for the approval decision link' }
      }
    }

    // Instance metadata for the card summary — ids/title/request_no only, NO form values.
    // Strict mode: an approval of another organization than the rule's sheet is answered like a missing one.
    const { actingOrgId } = await actingForSheet(this.deps.queryFn, context.sheetId)
    const instanceResult = await this.deps.queryFn(
      `SELECT title, request_no FROM approval_instances WHERE id = $1${strict ? ' AND org_id = $2' : ''}`,
      strict ? [instanceId, actingOrgId ?? null] : [instanceId],
    )
    const instanceRow = (instanceResult.rows[0] ?? null) as { title?: string | null; request_no?: string | null } | null
    if (!instanceRow) {
      return { actionType, status: 'failed', error: 'Approval instance not found for the pending-task event' }
    }
    const approvalTitle = typeof instanceRow.title === 'string' && instanceRow.title.trim() ? instanceRow.title.trim() : '审批待办'
    const requestNo = typeof instanceRow.request_no === 'string' ? instanceRow.request_no.trim() : ''

    // Recipient mapping: same directory-link lateral the person-message action uses; fail-closed.
    const recipientResult = strict
      ? await readDingTalkRecipientsInOrg(this.deps.queryFn, [assigneeUserId], actingOrgId)
      : await this.deps.queryFn(
      `SELECT u.id AS local_user_id,
              u.is_active AS local_user_active,
              linked.external_user_id AS dingtalk_user_id,
              linked.integration_id AS integration_id
         FROM users u
         LEFT JOIN LATERAL (
           SELECT a.external_user_id, a.integration_id::text AS integration_id
             FROM directory_account_links l
             JOIN directory_accounts a ON a.id = l.directory_account_id
            WHERE l.local_user_id = u.id
              AND l.link_status = 'linked'
              AND a.provider = 'dingtalk'
              AND a.is_active = TRUE
            ORDER BY a.updated_at DESC
            LIMIT 1
         ) linked ON TRUE
        WHERE u.id = $1`,
      [assigneeUserId],
    )
    const recipientRow = (recipientResult.rows[0] ?? null) as { local_user_active?: boolean; dingtalk_user_id?: string | null; integration_id?: string | null } | null
    const dingtalkUserId = typeof recipientRow?.dingtalk_user_id === 'string' ? recipientRow.dingtalk_user_id.trim() : ''
    // DT-OPS-04: send the card with the assignee's own corp credentials. DT-R2 closed the
    // remainder: the integration is persisted on the delivery row (integration_id) so the
    // approve/reject callback resolves the SAME corp's secret; the deep-link token is signed
    // with that integration's secret below (env override unchanged).
    const assigneeIntegrationId = typeof recipientRow?.integration_id === 'string' ? recipientRow.integration_id.trim() : ''
    if (!recipientRow || recipientRow.local_user_active !== true || !dingtalkUserId) {
      await recordDingTalkPersonDeliverySafely(this.deps.queryFn, {
        localUserId: assigneeUserId,
        sourceType: 'automation',
        subject: `审批待办：${approvalTitle}`,
        content: '(approval card skipped)',
        success: false,
        status: 'skipped',
        errorMessage: 'DingTalk account is not linked or user is inactive',
        automationRuleId: context.ruleId,
        recordId: context.recordId,
        initiatedBy: context.actorId ?? null,
        orgId: actingOrgId,
      })
      return { actionType, status: 'failed', error: 'Recipient has no linked, active DingTalk account (skipped — mappings are never guessed)' }
    }

    if (integrationScoped && assigneeIntegrationId) {
      // Switch ON: an assignee bound to an integration that is missing or not active gets no card — checked
      // before the public URL (env set or not), the signing secret, the outbound claim, the card-delivery row
      // and any DingTalk call, on both the interactive-card and the OA-card paths. Send side only: the
      // verify-side secret resolver is shared with the callback and is left unchanged.
      if (!(await isApprovalCardAssigneeIntegrationActive(assigneeIntegrationId, this.deps.queryFn))) {
        return {
          actionType,
          status: 'failed',
          error: `The assignee's DingTalk integration (${assigneeIntegrationId}) is missing or not active; the approval card was not sent`,
        }
      }
    }

    if (integrationScoped) {
      // Switch ON: env URL first, else the stored URL of the assignee's own (active) integration, else
      // fail-closed — never the URL some other integration stores.
      baseUrl = (await resolveApprovalCardPublicAppUrlForIntegration(assigneeIntegrationId, this.deps.queryFn)) ?? ''
      if (!baseUrl) {
        return {
          actionType,
          status: 'failed',
          error: assigneeIntegrationId
            ? `PUBLIC_APP_URL or APP_BASE_URL (env) or a stored approval-card public app URL on the assignee's active DingTalk integration (${assigneeIntegrationId}) is required for the approval decision link`
            : 'PUBLIC_APP_URL or APP_BASE_URL (env) is required for the approval decision link (the assignee has no DingTalk integration to read a stored URL from)',
        }
      }
    }

    // DT-R2 same-source signing: the deep-link token is signed with the ASSIGNEE integration's
    // secret (env `APPROVAL_CARD_LINK_SECRET` still wins) and the integration is persisted on
    // the delivery row, so the wrapper's verify resolves the identical source. No cross-corp
    // fallback: a missing per-corp secret fail-closes the send BEFORE any ledger row is written.
    const linkSecret = assigneeIntegrationId
      ? await resolveApprovalCardLinkSecretForIntegration(assigneeIntegrationId, this.deps.queryFn)
      : await resolveApprovalCardLinkSecret(this.deps.queryFn)
    if (!linkSecret) {
      return {
        actionType,
        status: 'failed',
        error: assigneeIntegrationId
          ? `APPROVAL_CARD_LINK_SECRET (env) or a stored approval-card link secret on the assignee's DingTalk integration (${assigneeIntegrationId}) is required for signed approval decision links`
          : 'APPROVAL_CARD_LINK_SECRET (env or stored approval-card link secret) is required for signed approval decision links',
      }
    }
    const interactiveCardConfig = resolveDingTalkInteractiveCardStreamConfig()
    // P1-2 cross-corp SEND gate: the interactive card is dispatched via the GLOBAL Stream app's
    // OWN credentials (robotCode = its clientId), so it may only go to a recipient in the Stream
    // app's OWN corp. Gate on flag-enabled AND the Stream app being bound to a directory
    // integration AND that binding matching the recipient's integration. Any mismatch — a
    // recipient in a different corp, an unbound Stream app, or a recipient with no integration —
    // falls through to the per-corp OA `work_notice_action_card` (the doc's "other corps
    // auto-fallback to OA"), never a card sent through the wrong corp's app.
    const streamIntegrationId = interactiveCardConfig.enabled === true ? interactiveCardConfig.integrationId : ''
    let useInteractiveCard =
      interactiveCardConfig.enabled === true
      && streamIntegrationId.length > 0
      && assigneeIntegrationId.length > 0
      && assigneeIntegrationId === streamIntegrationId

    // Switch ON: the OA work-notification card's credentials are resolved HERE — before the outbound claim
    // and before the card-delivery row — so a configuration failure leaves no card row and no claim (the
    // step fails with the typed sentence). Switch OFF: resolved inside the send below, as before.
    let preResolvedMessageConfig: Awaited<ReturnType<typeof readDingTalkMessageConfigFromRuntime>> | null = null
    if (strict || (integrationScoped && !useInteractiveCard)) {
      try {
        preResolvedMessageConfig = strict
          ? await readDingTalkMessageConfigFromRuntime(assigneeIntegrationId || undefined, { orgId: actingOrgId })
          : await readDingTalkMessageConfigFromRuntime(assigneeIntegrationId || undefined)
        if (strict && interactiveCardConfig.enabled && interactiveCardConfig.clientId !== preResolvedMessageConfig.appKey) {
          useInteractiveCard = false
        }
      } catch (error) {
        return { actionType, status: 'failed', error: error instanceof Error ? error.message : String(error) }
      }
    }

    // Ledger FIRST — the row is the only legitimate delivery → instance anchor.
    const entryEpochRaw = event.task?.entryEpoch
    const sourceStepRaw = event.task?.sourceStep
    if (typeof entryEpochRaw !== 'number') {
      // Review P3-1: a card with no node-entry epoch is dead-on-arrival under the strict binding
      // (never actionable). Surface it (values-free: ids + node only) instead of shipping silently.
      logger.warn('DingTalk approval card sent with no node-entry epoch — will not be actionable (fail-closed)', {
        instanceId,
        nodeKey,
        ruleId: context.ruleId,
      })
    }
    // #4196 Class-B two-phase (flag ON + identity present). Claim the outbound intent (Tx A) BEFORE the
    // card-delivery row is inserted, so a replay that already `sent` (or is ambiguously `outcome_unknown`)
    // short-circuits with NO card row and NO send. This sits AFTER every validation early-return above (those
    // are DEFINITE pre-send failures that must NOT leave a phantom `pending` intent that a later replay would
    // fail-close to unknown). Flag OFF (or the ad-hoc no-identity path) ⇒ outboundId null ⇒ everything below,
    // including the existing card-delivery ledger, is BYTE-IDENTICAL to pre-slice.
    const outboundId = this.classBOutboundIdentity(identity, 'send_dingtalk_approval_card', config)
    let outboundAttemptToken: string | null = null
    if (outboundId) {
      const claim = await claimOutboundIntent(this.deps.queryFn, outboundId)
      if (claim.decision !== 'proceed' && claim.decision !== 'retry_failed') {
        return this.outboundSkipResult('send_dingtalk_approval_card', claim.decision)
      }
      outboundAttemptToken = claim.attemptToken
    }

    let delivery: Awaited<ReturnType<typeof insertDingTalkApprovalCardDelivery>>
    try {
      delivery = await insertDingTalkApprovalCardDelivery(this.deps.queryFn, {
        instanceId,
        nodeKey,
        recipientUserId: assigneeUserId,
        recipientDingTalkUserId: dingtalkUserId,
        deliveryKind: useInteractiveCard ? 'interactive_card' : 'work_notice_action_card',
        integrationId: assigneeIntegrationId || null,
        // P1-1: persist the node-entry epoch this card is sent for so the action wrapper + the engine's
        // in-txn binding can bind the card to the SAME round's active assignment (closes same-node
        // re-entry). Review P3-1: under the STRICT binding a NULL epoch is NOT actionable (fail-closed
        // dead-on-arrival), so a null here means this card will never be clickable — warn (values-free)
        // rather than silently ship a dead card. Expected only for pre-epoch/legacy task events.
        entryEpoch: typeof entryEpochRaw === 'number' ? entryEpochRaw : null,
      })
    } catch (error) {
      // This exact database guard proves no provider call occurred. Other insert failures
      // retain the existing fail-closed intent handling; never retry an unknown send.
      const guard = error as { code?: string; constraint?: string }
      if (outboundId && guard?.code === '55000' && guard.constraint === 'directory_handover_card_insert') {
        await this.recordOutboundTerminal(outboundId, outboundAttemptToken, 'failed', 'directory_handover_blocked')
      }
      throw error
    }

    const token = createHmac('sha256', linkSecret).update(delivery.id).digest('hex').slice(0, 32)
    const decisionUrl = buildAppLink(baseUrl, '/m/approval-decision', { d: delivery.id, t: token })
    const markdownLines = [
      `### 审批待办：${approvalTitle}`,
      requestNo ? `- 编号：${requestNo}` : '',
      `- 节点：${nodeKey}${typeof sourceStepRaw === 'number' ? `（第 ${sourceStepRaw} 步）` : ''}`,
      '',
      '请点击下方按钮处理。',
    ].filter(Boolean)

    // #4196 Class-B: tracks whether the DingTalk send call RETURNED (the card was delivered). Used in the
    // catch to distinguish a post-send bookkeeping failure (markSent / Tx-B throw AFTER a successful send —
    // must never be recorded as a retryable `failed` that would resend a delivered card) from a send failure.
    let sendReturned = false
    try {
      const result = await (async () => {
        if (useInteractiveCard && interactiveCardConfig.enabled) {
          const accessToken = await fetchDingTalkAppAccessToken(
            preResolvedMessageConfig ?? {
              appKey: interactiveCardConfig.clientId,
              appSecret: interactiveCardConfig.clientSecret,
            },
            { fetchFn: this.deps.fetchFn },
          )
          return sendDingTalkInteractiveApprovalCard(
            accessToken,
            {
              userId: dingtalkUserId,
              robotCode: interactiveCardConfig.clientId,
              cardTemplateId: interactiveCardConfig.templateId,
              outTrackId: delivery.id,
              title: `审批待办：${approvalTitle}`,
              requestNo,
              nodeName: nodeKey,
              statusText: '等待你处理',
              rejectUrl: decisionUrl,
            },
            preResolvedMessageConfig ?? { appKey: interactiveCardConfig.clientId, integrationId: assigneeIntegrationId || undefined },
            { fetchFn: this.deps.fetchFn },
          )
        }

        const messageConfig = preResolvedMessageConfig ?? await readDingTalkMessageConfigFromRuntime(assigneeIntegrationId || undefined)
        const accessToken = await fetchDingTalkAppAccessToken(messageConfig, { fetchFn: this.deps.fetchFn })
        return sendDingTalkWorkNotificationActionCard(
          accessToken,
          {
            userIds: [dingtalkUserId],
            title: `审批待办：${approvalTitle}`,
            markdown: markdownLines.join('\n'),
            singleTitle: '查看并处理',
            singleUrl: decisionUrl,
          },
          messageConfig,
          { fetchFn: this.deps.fetchFn },
        )
      })()
      // The send RETURNED → the card was delivered. #4196 Class-B: record the terminal `sent` outcome
      // (Tx B) BEFORE the card-ledger mark, so a subsequent bookkeeping failure (markSent throw) lands in
      // the catch with the intent ALREADY `sent` and cannot be mis-recorded as a retryable `failed`. Guarded
      // WHERE status='pending' (single-writer); reason is a bounded, values-free class.
      sendReturned = true
      // Flag OFF / no identity ⇒ no intent row ⇒ nothing to confirm (legacy success shape, byte-identical).
      const outboundConfirmed = outboundId
        ? await this.recordOutboundTerminal(outboundId, outboundAttemptToken, 'sent', 'dingtalk_card_sent')
        : true
      // The card WAS delivered, so the card-delivery ledger is marked sent either way (it is the card's own
      // truth, used by the action wrapper); only the step result below depends on the intent write.
      await markDingTalkApprovalCardDeliverySent(this.deps.queryFn, delivery.id, result.taskId ?? null)
      const cardOutput = {
        deliveryId: delivery.id,
        instanceId,
        nodeKey,
        entryEpoch: typeof entryEpochRaw === 'number' ? entryEpochRaw : null,
        recipientUserId: assigneeUserId,
        deliveryKind: useInteractiveCard ? 'interactive_card' : 'work_notice_action_card',
        taskId: result.taskId ?? null,
      }
      if (!outboundConfirmed) {
        // Same rule as send_webhook / send_email: the intent row is no longer this attempt's `pending` (its
        // lease expired and a replay flipped it, or it was terminalized elsewhere), so the ledger later steps
        // consult does not say `sent` — this step must not say success either (dependents are skipped).
        return {
          actionType,
          status: 'failed',
          error: `${actionType} outcome_unknown (sent, terminal write not confirmed by this attempt); reconcile the intent ledger, not auto-resent`,
          output: { ...cardOutput, outcome: 'outcome_unknown', reason: 'terminal_write_unconfirmed' },
        }
      }
      return {
        actionType,
        status: 'success',
        output: cardOutput,
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error)
      // PR #4046 Phase B (owner doctrine): a send whose outcome is unknowable (transport marker —
      // network error/timeout/5xx/malformed 2xx) records the DISTINCT `outcome_unknown` ledger
      // state, never plain `failed`, and is NEVER auto-resent — the card may well have reached
      // the recipient. There is no task_id for a lost response, so DingTalk's async-send result
      // query cannot reconcile it automatically; reconciliation is manual/ops via this state.
      const outcomeUnknown = isDingTalkOutcomeUnknown(error)
      // DT-HARDEN-06: if the ledger row cannot be flipped out of `pending`, the card is
      // fail-closed but invisible — no sweeper, no admin listing. Swallowing that
      // silently (`.catch(() => null)`) hid the only signal an operator would ever get.
      // The send failure is still what we report; the bookkeeping failure is surfaced.
      let ledgerError: string | null = null
      try {
        if (outcomeUnknown) {
          await markDingTalkApprovalCardDeliverySendOutcomeUnknown(this.deps.queryFn, delivery.id, errorMessage)
        } else {
          await markDingTalkApprovalCardDeliverySendFailed(this.deps.queryFn, delivery.id, errorMessage)
        }
      } catch (markError) {
        ledgerError = markError instanceof Error ? markError.message : String(markError)
        logger.error(
          `DingTalk approval-card delivery ${delivery.id} is stuck pending: failed to record the send ${outcomeUnknown ? 'outcome-unknown state' : 'failure'}`,
          markError instanceof Error ? markError : new Error(ledgerError),
        )
      }
      // #4196 Class-B outcome (Tx B), recorded AFTER the existing card-ledger mark so that ledger's behavior
      // is byte-identical when the flag is OFF. Mapping:
      //   - sendReturned → the send DID return (only a post-send bookkeeping write threw): record `sent`,
      //     NEVER a retryable `failed` (a resend would DUPLICATE a delivered card). Guarded WHERE
      //     status='pending', so if the success path already flipped it to `sent` this is a no-op.
      //   - else, REUSE the transport's own send-tier signal (`isDingTalkOutcomeUnknown`, computed above —
      //     we do NOT re-run classifyFetchError on a result the DingTalk transport already interpreted):
      //     ambiguous ⇒ outcome_unknown (the card may have reached the recipient; never auto-resent);
      //     definite (HTTP 429 / non-5xx / business error — nothing delivered) ⇒ failed (re-attemptable).
      if (outboundId) {
        await this.recordOutboundTerminal(
          outboundId,
          outboundAttemptToken,
          sendReturned ? 'sent' : outcomeUnknown ? 'outcome_unknown' : 'failed',
          sendReturned ? 'dingtalk_card_sent' : outcomeUnknown ? 'dingtalk_send_outcome_unknown' : 'dingtalk_send_failed',
        )
      }
      return {
        actionType,
        status: 'failed',
        error: errorMessage,
        output: {
          deliveryId: delivery.id,
          ...(outcomeUnknown ? { deliveryOutcomeUnknown: true } : {}),
          ...(ledgerError ? { deliveryLedgerError: ledgerError, deliveryStuckPending: true } : {}),
        },
      }
    }
  }

  private async executeSendDingTalkPersonMessage(
    config: SendDingTalkPersonMessageConfig,
    context: ExecutionContext,
    identity?: ClassAActionIdentity,
  ): Promise<AutomationStepResult> {
    const staticUserIds = normalizeUserIds(config.userIds)
    const staticMemberGroupIds = normalizeUserIds(config.memberGroupIds)
    const recipientFieldPaths = normalizeRecipientFieldPaths(config.userIdFieldPath, config.userIdFieldPaths)
    const memberGroupRecipientFieldPaths = normalizeRecipientFieldPaths(config.memberGroupIdFieldPath, config.memberGroupIdFieldPaths)
    const recordUserIds = resolveRecipientUserIdsFromRecord(context.recordData, recipientFieldPaths)
    const recordMemberGroupIds = resolveRecipientMemberGroupIdsFromRecord(context.recordData, memberGroupRecipientFieldPaths)
    const memberGroupIds = Array.from(new Set([...staticMemberGroupIds, ...recordMemberGroupIds]))
    const titleTemplate = typeof config.titleTemplate === 'string' ? config.titleTemplate.trim() : ''
    const bodyTemplate = typeof config.bodyTemplate === 'string' ? config.bodyTemplate.trim() : ''
    const publicFormViewId = typeof config.publicFormViewId === 'string' ? config.publicFormViewId.trim() : ''
    const internalViewId = typeof config.internalViewId === 'string' ? config.internalViewId.trim() : ''
    if (!titleTemplate) {
      return { actionType: 'send_dingtalk_person_message', status: 'failed', error: 'DingTalk title template is required' }
    }
    if (!bodyTemplate) {
      return { actionType: 'send_dingtalk_person_message', status: 'failed', error: 'DingTalk body template is required' }
    }

    let baseUrl: string | null = null
    const linkLines: string[] = []
    if (publicFormViewId || internalViewId) {
      baseUrl = resolveAutomationAppBaseUrl()
      if (!baseUrl) {
        return {
          actionType: 'send_dingtalk_person_message',
          status: 'failed',
          error: 'PUBLIC_APP_URL or APP_BASE_URL is required for DingTalk automation links',
        }
      }
    }

    if (publicFormViewId && baseUrl) {
      const publicViewResult = await this.deps.queryFn(
        `SELECT id, sheet_id, config
           FROM meta_views
          WHERE id = $1 AND sheet_id = $2 AND type = 'form'`,
        [publicFormViewId, context.sheetId],
      )
      const publicView = (publicViewResult.rows[0] ?? null) as {
        id: string
        sheet_id: string
        config: unknown
      } | null
      if (!publicView) {
        return { actionType: 'send_dingtalk_person_message', status: 'failed', error: 'Public form view not found' }
      }

      const viewConfig = parseViewConfig(publicView.config)
      const publicForm = viewConfig?.publicForm
      const publicFormRecord = publicForm && typeof publicForm === 'object' && !Array.isArray(publicForm)
        ? publicForm as Record<string, unknown>
        : null
      const publicToken = publicFormRecord
        ? typeof publicFormRecord.publicToken === 'string'
          ? publicFormRecord.publicToken.trim()
          : ''
        : ''
      const enabled = publicFormRecord
        ? publicFormRecord.enabled === true
        : false

      if (!publicFormRecord || !enabled || !publicToken) {
        return {
          actionType: 'send_dingtalk_person_message',
          status: 'failed',
          error: 'Selected public form view is not shared',
        }
      }
      const expiryMs = parsePublicFormExpiryMs(
        publicFormRecord.expiresAt ?? publicFormRecord.expiresOn,
      )
      if (expiryMs !== null && Date.now() >= expiryMs) {
        return {
          actionType: 'send_dingtalk_person_message',
          status: 'failed',
          error: 'Selected public form view has expired',
        }
      }

      linkLines.push(`- [填写入口](${buildAppLink(baseUrl, `/multitable/public-form/${context.sheetId}/${publicFormViewId}`, { publicToken })})`)
      linkLines.push(...describeDingTalkPublicFormRuntimeLines(publicFormRecord))
    }

    if (internalViewId && baseUrl) {
      const internalViewResult = await this.deps.queryFn(
        `SELECT id
           FROM meta_views
          WHERE id = $1 AND sheet_id = $2`,
        [internalViewId, context.sheetId],
      )
      if (!internalViewResult.rows[0]) {
        return { actionType: 'send_dingtalk_person_message', status: 'failed', error: 'Internal view not found' }
      }
      linkLines.push(`- [处理入口](${buildAppLink(baseUrl, `/multitable/${context.sheetId}/${internalViewId}`, { recordId: context.recordId })})`)
      linkLines.push(...describeDingTalkInternalViewRuntimeLines())
    }

    const templateData: Record<string, unknown> = {
      sheetId: context.sheetId,
      recordId: context.recordId,
      actorId: context.actorId ?? '',
      record: context.recordData,
      ...integrationRunTemplateVars(context),
    }
    const renderedTitle = truncateDingTalkMessageText(
      renderAutomationTemplate(titleTemplate, templateData).trim(),
      DINGTALK_MESSAGE_TITLE_MAX_LENGTH,
    )
    const renderedBody = renderAutomationTemplate(bodyTemplate, templateData).trim()
    const bodyWithLinks = composeDingTalkBodyWithLinks(renderedBody, linkLines)

    let memberGroupUserIds: string[] = []
    if (memberGroupIds.length > 0) {
      const existingGroupsResult = await this.deps.queryFn(
        'SELECT id::text AS id FROM platform_member_groups WHERE id::text = ANY($1::text[])',
        [memberGroupIds],
      )
      const existingGroupIds = new Set(
        (existingGroupsResult.rows as Array<Record<string, unknown>>)
          .map((row) => (typeof row.id === 'string' ? row.id.trim() : ''))
          .filter(Boolean),
      )
      // A group of another organization counts as missing. A place in a group outlives the membership of its holder:
      // readDingTalkRecipientsInOrg below decides, for the people of groups and those named themselves, who is still an
      // active member, and the rest are counted as skipped.
      const ownGroupIds = (await keepPrincipals(this.deps.queryFn, { sheetId: context.sheetId }, { groupIds: memberGroupIds })).groupIds
      const missingGroupIds = memberGroupIds.filter((groupId) => !existingGroupIds.has(groupId) || !ownGroupIds.includes(groupId))
      if (missingGroupIds.length > 0) {
        return {
          actionType: 'send_dingtalk_person_message',
          status: 'failed',
          error: `Member groups not found: ${missingGroupIds.join(', ')}`,
        }
      }

      const memberGroupRecipientsResult = await this.deps.queryFn(
        `SELECT DISTINCT gm.user_id::text AS local_user_id
           FROM platform_member_group_members gm
           JOIN users u ON u.id = gm.user_id
          WHERE gm.group_id::text = ANY($1::text[])
            AND u.is_active = TRUE`,
        [memberGroupIds],
      )
      memberGroupUserIds = Array.from(new Set(
        (memberGroupRecipientsResult.rows as Array<Record<string, unknown>>)
          .map((row) => (typeof row.local_user_id === 'string' ? row.local_user_id.trim() : ''))
          .filter(Boolean),
      ))
    }

    const userIds = Array.from(new Set([...staticUserIds, ...memberGroupUserIds, ...recordUserIds]))
    if (userIds.length === 0) {
      if (memberGroupIds.length > 0) {
        if (memberGroupRecipientFieldPaths.length > 0) {
          return {
            actionType: 'send_dingtalk_person_message',
            status: 'failed',
            error: `No local userIds resolved from member group record field paths: ${memberGroupRecipientFieldPaths.join(', ')}`,
          }
        }
        return {
          actionType: 'send_dingtalk_person_message',
          status: 'failed',
          error: `No local userIds resolved from member groups: ${memberGroupIds.join(', ')}`,
        }
      }
      if (recipientFieldPaths.length > 0) {
        return {
          actionType: 'send_dingtalk_person_message',
          status: 'failed',
          error: `No local userIds resolved from record field paths: ${recipientFieldPaths.join(', ')}`,
        }
      }
      if (memberGroupRecipientFieldPaths.length > 0) {
        return {
          actionType: 'send_dingtalk_person_message',
          status: 'failed',
          error: `No local userIds resolved from member group record field paths: ${memberGroupRecipientFieldPaths.join(', ')}`,
        }
      }
      return {
        actionType: 'send_dingtalk_person_message',
        status: 'failed',
        error: 'At least one local userId, memberGroupId, record recipient field path, or member group record field path is required',
      }
    }

    const { actingOrgId } = await actingForSheet(this.deps.queryFn, context.sheetId)
    const recipientsResult = isMultiOrgStrict()
      ? await readDingTalkRecipientsInOrg(this.deps.queryFn, userIds, actingOrgId)
      : await this.deps.queryFn(
      // DT-OPS-04: carry the integration the recipient is actually bound under. A
      // DingTalk userid is only meaningful inside its own corp, so the credentials used
      // to notify them must come from that integration — not from whichever integration
      // happens to sort first as "latest active". The query is shared with the rule editor's
      // recipient-status preflight (客户反馈 2026-10-21 item 1), so both read the same conditions.
      DINGTALK_PERSON_RECIPIENT_STATUS_SQL,
      [userIds],
    )

    // Review round 2: the row decision is shared with the rule editor's preflight
    // (resolveDingTalkPersonRecipientRows), so what the editor reports is what this step does.
    // (a) localUserActive: which local users exist and are active — only to COUNT why one was skipped.
    const recipientResolution = resolveDingTalkPersonRecipientRows(recipientsResult.rows)
    const recipientMap = recipientResolution.reachable
    const localUserActive = recipientResolution.activeByUserId

    const missingUserIds = userIds.filter((userId) => !recipientMap.has(userId))
    const skippedReasonCounts: DingTalkSkippedRecipientCounts = { notLinked: 0, inactive: 0, notFound: 0 }
    for (const userId of missingUserIds) {
      const active = localUserActive.get(userId)
      if (active === undefined) skippedReasonCounts.notFound += 1
      else if (active) skippedReasonCounts.notLinked += 1
      else skippedReasonCounts.inactive += 1
    }
    if (missingUserIds.length > 0) {
      await Promise.all(missingUserIds.map((userId) => recordDingTalkPersonDeliverySafely(this.deps.queryFn, {
        localUserId: userId,
        sourceType: 'automation',
        subject: renderedTitle,
        content: bodyWithLinks,
        success: false,
        status: 'skipped',
        errorMessage: 'DingTalk account is not linked or user is inactive',
        automationRuleId: context.ruleId,
        recordId: context.recordId,
        initiatedBy: context.actorId ?? null,
        orgId: actingOrgId,
      })))
    }

    const resolvedRecipients = userIds
      .map((userId) => recipientMap.get(userId))
      .filter((entry): entry is { localUserId: string; dingtalkUserId: string; integrationId: string } => Boolean(entry))
    if (resolvedRecipients.length === 0) {
      return {
        actionType: 'send_dingtalk_person_message',
        status: 'skipped',
        error: describeDingTalkUnreachableRecipients(skippedReasonCounts),
        output: {
          reason: DINGTALK_RECIPIENTS_UNREACHABLE_REASON,
          notifiedUsers: 0,
          skippedRecipientCount: missingUserIds.length,
          skippedUserIds: missingUserIds,
          skippedReasonCounts,
        },
      }
    }

    // DT-OPS-04: a DingTalk userid only means anything inside its own corp, so each
    // recipient must be notified with the credentials of the integration they are bound
    // under. Recipients are grouped by integration and each group is sent with its own
    // token — never refused. A rule whose audience spans two corps is a legitimate rule
    // (a member group can hold both), and failing it would also abort the unrelated
    // actions that follow it in `executeActions`, which fail-stops.
    const recipientsByIntegration = new Map<string, typeof resolvedRecipients>()
    for (const recipient of resolvedRecipients) {
      const group = recipientsByIntegration.get(recipient.integrationId) ?? []
      group.push(recipient)
      recipientsByIntegration.set(recipient.integrationId, group)
    }

    const batches = Array.from(recipientsByIntegration.entries()).flatMap(
      ([integrationId, recipients]) =>
        chunkItems(recipients, DINGTALK_PERSON_BATCH_SIZE).map((batch) => ({ integrationId, batch })),
    )

    // #4196 Class-B two-phase intent/outcome. Claim the action before the first token/send network
    // call. A prior sent or ambiguous attempt short-circuits the whole multi-batch action: retrying
    // it could duplicate any recipient batch that DingTalk already accepted.
    const outboundId = this.classBOutboundIdentity(identity, 'send_dingtalk_person_message', config)
    let outboundAttemptToken: string | null = null
    if (outboundId) {
      const claim = await claimOutboundIntent(this.deps.queryFn, outboundId)
      if (claim.decision !== 'proceed' && claim.decision !== 'retry_failed') {
        return this.outboundSkipResult('send_dingtalk_person_message', claim.decision)
      }
      outboundAttemptToken = claim.attemptToken
    }

    // DT-HARDEN-06: recipients whose batch already reached DingTalk. A later batch
    // throwing must not re-mark them failed — that used to write BOTH a success and a
    // failed delivery row for the same recipient in the same send attempt.
    const sentRecipients = new Set<(typeof resolvedRecipients)[number]>()
    // PR #4046 Phase B: the batch whose send call is IN FLIGHT when an error is thrown. Only
    // these recipients can have an UNKNOWN outcome (the send was attempted and the response was
    // lost); recipients of batches never reached have a KNOWN outcome (not sent) and stay
    // `failed`. Cleared after each successful batch; null while no send is in flight (so a
    // token-fetch/config failure — no send attempted — marks nobody outcome_unknown).
    let inFlightSendBatch: (typeof resolvedRecipients) | null = null

    try {
      let responseCount = 0
      // One token per integration, fetched once and reused across that integration's batches.
      type ResolvedCredentials = { messageConfig: Awaited<ReturnType<typeof readDingTalkMessageConfigFromRuntime>>; accessToken: string }
      const configCache = new Map<string, ResolvedCredentials>()

      // Integration-scoped credentials switch ON: resolve the configuration of EVERY recipient group
      // before the first send, so a configuration failure in any group sends to nobody (it lands in the
      // catch below with no batch sent: every recipient `failed`, the intent `failed`, re-attemptable).
      // This guarantees zero sends on a configuration failure only; a token or send failure in a later
      // group after an earlier group was sent is still a partial delivery (DT-HARDEN-06, not auto-resent).
      // OFF: the map stays empty and each group is resolved lazily in the loop, as before.
      const preResolvedMessageConfigs = new Map<string, ResolvedCredentials['messageConfig']>()
      const strict = isMultiOrgStrict()
      if (strict || isDingTalkIntegrationScopedCredentialsEnabled()) {
        for (const integrationId of recipientsByIntegration.keys()) {
          preResolvedMessageConfigs.set(integrationId, strict
            ? await readDingTalkMessageConfigFromRuntime(integrationId, { orgId: actingOrgId })
            : await readDingTalkMessageConfigFromRuntime(integrationId))
        }
      }

      for (const { integrationId, batch } of batches) {
        let credentials = configCache.get(integrationId)
        if (!credentials) {
          // Env-first resolution is preserved inside readDingTalkMessageConfigFromRuntime (switch OFF), so
          // an env-configured deployment keeps its bootstrap behavior; only the stored-config
          // path stops falling back to "latest active integration".
          const messageConfig = preResolvedMessageConfigs.get(integrationId) ?? await readDingTalkMessageConfigFromRuntime(integrationId)
          const accessToken = await fetchDingTalkAppAccessToken(messageConfig, { fetchFn: this.deps.fetchFn })
          credentials = { messageConfig, accessToken }
          configCache.set(integrationId, credentials)
        }

        inFlightSendBatch = batch
        const result = await sendDingTalkWorkNotification(
          credentials.accessToken,
          {
            userIds: batch.map((recipient) => recipient.dingtalkUserId),
            title: renderedTitle,
            content: bodyWithLinks,
          },
          credentials.messageConfig,
          { fetchFn: this.deps.fetchFn },
        )
        inFlightSendBatch = null
        const responseBody = stringifyResponseBody(result.raw)
        responseCount += 1

        await Promise.all(batch.map((recipient) => recordDingTalkPersonDeliverySafely(this.deps.queryFn, {
          localUserId: recipient.localUserId,
          dingtalkUserId: recipient.dingtalkUserId,
          sourceType: 'automation',
          subject: renderedTitle,
          content: bodyWithLinks,
          success: true,
          status: 'success',
          httpStatus: 200,
          responseBody,
          automationRuleId: context.ruleId,
          recordId: context.recordId,
          initiatedBy: context.actorId ?? null,
          orgId: actingOrgId,
        })))
        for (const recipient of batch) sentRecipients.add(recipient)
      }

      // Flag OFF / no identity ⇒ no intent row ⇒ nothing to confirm (legacy success shape, byte-identical).
      const outboundConfirmed = outboundId
        ? await this.recordOutboundTerminal(outboundId, outboundAttemptToken, 'sent', 'dingtalk_person_sent')
        : true

      const personOutput = {
        notifiedUsers: resolvedRecipients.length,
        staticRecipientCount: staticUserIds.length,
        memberGroupRecipientCount: memberGroupUserIds.length,
        dynamicRecipientCount: recordUserIds.length,
        dynamicMemberGroupRecipientCount: recordMemberGroupIds.length,
        skippedRecipientCount: missingUserIds.length,
        skippedUserIds: missingUserIds,
        skippedReasonCounts,
        memberGroupIds,
        recipientFieldPath: recipientFieldPaths[0] ?? null,
        recipientFieldPaths,
        memberGroupRecipientFieldPath: memberGroupRecipientFieldPaths[0] ?? null,
        memberGroupRecipientFieldPaths,
        batchCount: batches.length,
        integrationCount: recipientsByIntegration.size,
        linkCount: linkLines.length,
        responseCount,
      }

      if (!outboundConfirmed) {
        // Same rule as send_webhook / send_email: every batch was accepted, but the intent row is no longer
        // this attempt's `pending` (its lease expired and a replay flipped it, or it was terminalized
        // elsewhere), so the ledger later steps consult does not say `sent` — neither may this step.
        return {
          actionType: 'send_dingtalk_person_message',
          status: 'failed',
          error: 'send_dingtalk_person_message outcome_unknown (sent, terminal write not confirmed by this attempt); reconcile the intent ledger, not auto-resent',
          output: { ...personOutput, outcome: 'outcome_unknown', reason: 'terminal_write_unconfirmed' },
        }
      }

      return {
        actionType: 'send_dingtalk_person_message',
        status: 'success',
        output: personOutput,
      }
    } catch (error) {
      const httpStatus = error instanceof DingTalkRequestError ? error.statusCode : error instanceof DingTalkBusinessError ? 200 : null
      const responseBody = error instanceof DingTalkRequestError
        ? stringifyResponseBody(error.responseBody)
        : error instanceof DingTalkBusinessError
          ? stringifyResponseBody(error.responseBody)
          : null
      const errorMessage = error instanceof Error ? error.message : String(error)

      // DT-HARDEN-06: only recipients whose batch never reached DingTalk are failures.
      // Recipients from earlier successful batches keep their success row — the send
      // did happen for them, and a partial failure is a partial result, not a total one.
      const unsentRecipients = resolvedRecipients.filter((recipient) => !sentRecipients.has(recipient))

      // PR #4046 Phase B: when the thrown error carries the transport's outcome-unknown marker,
      // the recipients of the batch that was IN FLIGHT get the DISTINCT `outcome_unknown` state
      // (the message may well have reached them — never auto-resent, reconciliation is
      // manual/ops). Recipients of batches never attempted have a KNOWN outcome and stay
      // `failed`, exactly as before.
      const outcomeUnknown = isDingTalkOutcomeUnknown(error)
      const outcomeUnknownRecipients = outcomeUnknown && inFlightSendBatch
        ? new Set<(typeof resolvedRecipients)[number]>(inFlightSendBatch)
        : new Set<(typeof resolvedRecipients)[number]>()

      if (outboundId) {
        // The durable action outcome is deliberately more conservative than the legacy per-recipient
        // delivery label. Per #4196 Q-B, every response/business rejection after a send began is
        // ambiguous for automatic retry. Any earlier confirmed batch makes the whole action terminal
        // sent; only a provable pre-dispatch failure with no successful batch remains retryable.
        const outcome: OutboundOutcome = sentRecipients.size > 0
          ? 'sent'
          : inFlightSendBatch && !(error instanceof DirectoryConnectionError)
            ? classifyOutboundResult(classifyFetchError(error))
            : 'failed'
        await this.recordOutboundTerminal(
          outboundId,
          outboundAttemptToken,
          outcome,
          outcome === 'sent'
            ? 'dingtalk_person_sent'
            : outcome === 'outcome_unknown'
              ? 'dingtalk_person_outcome_unknown'
              : 'dingtalk_person_definite_non_delivery',
        )
      }

      await Promise.all(unsentRecipients.map((recipient) => recordDingTalkPersonDeliverySafely(this.deps.queryFn, {
        localUserId: recipient.localUserId,
        dingtalkUserId: recipient.dingtalkUserId,
        sourceType: 'automation',
        subject: renderedTitle,
        content: bodyWithLinks,
        success: false,
        status: outcomeUnknownRecipients.has(recipient) ? 'outcome_unknown' : 'failed',
        httpStatus,
        responseBody,
        errorMessage,
        automationRuleId: context.ruleId,
        recordId: context.recordId,
        initiatedBy: context.actorId ?? null,
        orgId: actingOrgId,
      })))

      return {
        actionType: 'send_dingtalk_person_message',
        status: 'failed',
        error: errorMessage,
        output: {
          notifiedUsers: sentRecipients.size,
          failedRecipientCount: unsentRecipients.length - outcomeUnknownRecipients.size,
          batchCount: batches.length,
          ...(outcomeUnknownRecipients.size > 0
            ? { deliveryOutcomeUnknown: true, outcomeUnknownRecipientCount: outcomeUnknownRecipients.size }
            : {}),
        },
      }
    }
  }

  private async executeLockRecord(
    config: Record<string, unknown>,
    context: ExecutionContext,
    identity?: ClassAActionIdentity,
  ): Promise<AutomationStepResult> {
    const locked = config.locked !== false // default to true (decision f: config.locked === false → unlock)

    // Phase C2b cross-base addressing — MIRRORS executeUpdateRecord. Locking a record in ANOTHER base is a
    // denial-of-edit on foreign data, gated by the SAME `evaluateCrossBaseWrite` primitive as a cross-base
    // write (base:write, not base:admin — lock is an edit-class affordance). The gate's same-base fast-path
    // (`targetSheetId === context.sheetId && no targetBaseId`) returns `{crossBase:false}` with NO base
    // lookups, so a same-base lock/unlock is BYTE-IDENTICAL to the pre-C2 behavior (it still writes the
    // trigger record). A cross-base lock REQUIRES the full target triple + claim==truth (the target record
    // must actually live in the target sheet). Lock is lock-MGMT (it sets the lock columns), so unlike
    // update/delete it does NOT call ensureRecordNotLocked.
    const targetSheetId = (config.targetSheetId as string) || context.sheetId
    const declaredTargetBaseId = typeof config.targetBaseId === 'string' ? config.targetBaseId : undefined

    try {
      const gate = await this.evaluateCrossBaseWrite(targetSheetId, declaredTargetBaseId, context)
      let effectiveSheetId = context.sheetId
      let effectiveRecordId = context.recordId
      if (gate.crossBase) {
        if (gate.ok === false) {
          return { actionType: 'lock_record', status: 'failed', error: gate.error }
        }
        const targetRecordId = typeof config.targetRecordId === 'string' ? config.targetRecordId : ''
        if (!config.targetSheetId || !targetRecordId) {
          return {
            actionType: 'lock_record',
            status: 'failed',
            error: 'Cross-base lock_record requires targetBaseId + targetSheetId + targetRecordId',
          }
        }
        effectiveSheetId = targetSheetId
        effectiveRecordId = targetRecordId

        // ②b claim==truth for the record: a cross-base lock must address a record that ACTUALLY lives in
        // `targetSheetId`. No row → fail-closed (never lock a phantom / silently no-op). Same-base skips
        // this SELECT entirely (fast-path), preserving byte-identical back-compat.
        const existsRes = await this.deps.queryFn(
          'SELECT 1 FROM meta_records WHERE id = $1 AND sheet_id = $2',
          [effectiveRecordId, effectiveSheetId],
        )
        if (!existsRes.rows[0]) {
          return {
            actionType: 'lock_record',
            status: 'failed',
            error: `Cross-base lock_record target record not found in target sheet: ${effectiveRecordId} ∉ ${effectiveSheetId}`,
          }
        }
      }

      if (locked) {
        const lockedBy = typeof context.actorId === 'string' && context.actorId.trim() ? context.actorId : 'system'
        // W0-1: write a lock marker at the new version so the contiguity precheck reads this legitimate
        // non-data version bump as a marker, not an uncaptured-write hole. Bump + marker are atomic inside
        // withTransaction (mirrors the HTTP lock path) — a transient error between the two must not leave
        // a durable version hole that fail-closed-refuses revert/reset until C6. The three disposition
        // markers live INSIDE the callback: each structural guard scans a fixed window above the SQL line.
        const skipped = await this.withTransaction(effectiveSheetId, async (query) => {
          // #4196 Class-A claim — FIRST statement, SAME transaction as the lock UPDATE+marker below. A
          // duplicate (retry/replay) short-circuits: skip the version bump and the lock marker entirely.
          if (await this.claimClassAOrSkip(query, identity, 'lock_record', config) === 'duplicate') {
            return 'duplicate' as const
          }
          // W0-1 L6-a: withTransaction already holds the canonical fence. Mint after the Class-A claim so a
          // duplicate remains a true no-op, then tag the marker and seal LAST in this same transaction.
          const op = await mintOperation(query, effectiveSheetId)
          if (effectiveSheetId !== context.sheetId) await assertSheetReferences(query, { sheetId: context.sheetId }, [effectiveSheetId])
          await assertMergeableWriteInTransaction(query, 'automation lock_record')
          // xbase-write-gated: routes through evaluateCrossBaseWrite (gate above) — cross-base lock rejected unless claim==truth + base-write.
          // lock-mgmt: LOCK action — sets the lock columns themselves (not a data edit of a locked row).
          // revision-exempt: lock/unlock metadata-only — no `data` column touched, not a user-content edit.
          const upd = await query(
            `UPDATE meta_records
             SET locked = true, locked_by = $1, locked_at = NOW(), version = version + 1, updated_at = NOW()
             WHERE id = $2 AND sheet_id = $3 RETURNING version`,
            [lockedBy, effectiveRecordId, effectiveSheetId],
          )
          const newVersion = Number((upd.rows[0] as { version?: unknown } | undefined)?.version)
          if (Number.isFinite(newVersion)) await recordVersionMarker(query, { sheetId: effectiveSheetId, recordId: effectiveRecordId, version: newVersion, kind: 'lock', actorId: typeof context.actorId === 'string' ? context.actorId : null, ledger: op })
          await sealOperation(query, op)
          return null
        })
        if (skipped === 'duplicate') return this.alreadyAppliedResult('lock_record')
      } else {
        // W0-1: write an unlock marker at the new version — legitimate non-data bump, not a hole. Bump +
        // marker are atomic inside withTransaction (mirrors the HTTP unlock path) — no durable version hole.
        // Disposition markers live INSIDE the callback (fixed guard scan windows above the SQL line).
        const skipped = await this.withTransaction(effectiveSheetId, async (query) => {
          // #4196 Class-A claim — FIRST statement, SAME transaction as the unlock UPDATE+marker below. A
          // duplicate (retry/replay) short-circuits: skip the version bump and the unlock marker entirely.
          if (await this.claimClassAOrSkip(query, identity, 'lock_record', config) === 'duplicate') {
            return 'duplicate' as const
          }
          // W0-1 L6-a: withTransaction already holds the canonical fence. Mint after the Class-A claim so a
          // duplicate remains a true no-op, then tag the marker and seal LAST in this same transaction.
          const op = await mintOperation(query, effectiveSheetId)
          if (effectiveSheetId !== context.sheetId) await assertSheetReferences(query, { sheetId: context.sheetId }, [effectiveSheetId])
          await assertMergeableWriteInTransaction(query, 'automation unlock_record')
          // xbase-write-gated: routes through evaluateCrossBaseWrite (gate above) — cross-base unlock rejected unless claim==truth + base-write.
          // lock-mgmt: UNLOCK action — clears the lock columns (decision f: automation may unlock).
          // revision-exempt: lock/unlock metadata-only — no `data` column touched, not a user-content edit.
          const upd = await query(
            `UPDATE meta_records
             SET locked = false, locked_by = NULL, locked_at = NULL, version = version + 1, updated_at = NOW()
             WHERE id = $1 AND sheet_id = $2 RETURNING version`,
            [effectiveRecordId, effectiveSheetId],
          )
          const newVersion = Number((upd.rows[0] as { version?: unknown } | undefined)?.version)
          if (Number.isFinite(newVersion)) await recordVersionMarker(query, { sheetId: effectiveSheetId, recordId: effectiveRecordId, version: newVersion, kind: 'unlock', actorId: typeof context.actorId === 'string' ? context.actorId : null, ledger: op })
          await sealOperation(query, op)
          return null
        })
        if (skipped === 'duplicate') return this.alreadyAppliedResult('lock_record')
      }

      return {
        actionType: 'lock_record',
        status: 'success',
        output: { locked, recordId: effectiveRecordId },
      }
    } catch (err) {
      // Failures surface honestly in the automation execution log instead of crashing the run.
      return { actionType: 'lock_record', status: 'failed', error: err instanceof Error ? err.message : String(err) }
    }
  }

  private async executeSendDingTalkGroupMessage(
    config: SendDingTalkGroupMessageConfig,
    context: ExecutionContext,
    identity?: ClassAActionIdentity,
  ): Promise<AutomationStepResult> {
    const staticDestinationIds = Array.from(new Set([
      ...(Array.isArray(config.destinationIds)
        ? config.destinationIds
          .filter((value): value is string => typeof value === 'string')
          .map((value) => value.trim())
          .filter(Boolean)
        : []),
      ...(typeof config.destinationId === 'string' && config.destinationId.trim()
        ? [config.destinationId.trim()]
        : []),
    ]))
    const destinationFieldPaths = normalizeRecipientFieldPaths(config.destinationIdFieldPath, config.destinationIdFieldPaths)
    const recordDestinationIds = resolveGroupDestinationIdsFromRecord(context.recordData, destinationFieldPaths)
    const destinationIds = Array.from(new Set([...staticDestinationIds, ...recordDestinationIds]))
    const titleTemplate = typeof config.titleTemplate === 'string' ? config.titleTemplate.trim() : ''
    const bodyTemplate = typeof config.bodyTemplate === 'string' ? config.bodyTemplate.trim() : ''
    const publicFormViewId = typeof config.publicFormViewId === 'string' ? config.publicFormViewId.trim() : ''
    const internalViewId = typeof config.internalViewId === 'string' ? config.internalViewId.trim() : ''

    if (!destinationIds.length) {
      if (destinationFieldPaths.length > 0) {
        return {
          actionType: 'send_dingtalk_group_message',
          status: 'failed',
          error: `No DingTalk destinationIds resolved from record field paths: ${destinationFieldPaths.join(', ')}`,
        }
      }
      return { actionType: 'send_dingtalk_group_message', status: 'failed', error: 'At least one DingTalk destination or record destination field path is required' }
    }
    if (!titleTemplate) {
      return { actionType: 'send_dingtalk_group_message', status: 'failed', error: 'DingTalk title template is required' }
    }
    if (!bodyTemplate) {
      return { actionType: 'send_dingtalk_group_message', status: 'failed', error: 'DingTalk body template is required' }
    }

    // W4-PRE-1b item E follow-up (#4526 review): same-shape `user_orgs` trust point as
    // `api-tokens.ts`'s `requireOrgMemberAccess` and `attendance-admin.ts`'s
    // `canReadAttendanceDirectoryReadiness` — this EXISTS clause authorizes org-scoped DingTalk
    // destination USE (an actual outbound-send authorization, not a read-visibility filter) by
    // the automation rule's creator. A deactivated platform account (`users.is_active=false`)
    // must not keep this access via a `user_orgs` row that is still `is_active=true`, exactly per
    // the item-E fix already applied to the other two sites — this one was missed by the
    // original PR's grep inventory.
    const strict = isMultiOrgStrict()
    const { actingOrgId } = await actingForSheet(this.deps.queryFn, context.sheetId)
    const owner = strict ? ` AND dg.owner_org_id = $4 AND (dg.org_id IS NULL OR dg.org_id = $4)
          AND EXISTS (SELECT 1 FROM orgs WHERE org_id = dg.owner_org_id AND status = 'active')` : ''
    const destinationResult = await this.deps.queryFn(
      `SELECT id, name, webhook_url, secret, enabled
         FROM dingtalk_group_destinations dg
        WHERE id = ANY($1)${owner}
          AND (
            sheet_id = $2
            OR (sheet_id IS NULL AND org_id IS NULL AND created_by = $3)
            OR (
              sheet_id IS NULL
              AND org_id IS NOT NULL
              AND EXISTS (
                SELECT 1
                FROM user_orgs uo
                JOIN users u ON u.id = uo.user_id
                WHERE uo.user_id = $3
                  AND uo.org_id = dg.org_id
                  AND uo.is_active = true
                  AND u.is_active = true
                  AND ${membershipAtHomeSql('uo.user_id', 'uo.org_id')}
              )
            )
          )`,
      [destinationIds, context.sheetId, context.ruleCreatedBy, ...(strict ? [actingOrgId ?? null] : [])],
    )
    const destinations = destinationResult.rows as Array<{
      id: string
      name: string
      webhook_url: string
      secret: string | null
      enabled: boolean
    }>
    const destinationsById = new Map(destinations.map((destination) => [destination.id, destination]))
    const missingDestinationIds = destinationIds.filter((id) => !destinationsById.has(id))
    if (missingDestinationIds.length) {
      return {
        actionType: 'send_dingtalk_group_message',
        status: 'failed',
        error: DINGTALK_DESTINATIONS_NOT_FOUND + missingDestinationIds.join(', '),
      }
    }
    const disabledDestinations = destinationIds
      .map((id) => destinationsById.get(id))
      .filter((destination): destination is NonNullable<typeof destination> => Boolean(destination) && destination.enabled !== true)
    if (disabledDestinations.length) {
      return {
        actionType: 'send_dingtalk_group_message',
        status: 'failed',
        error: `DingTalk destinations are disabled: ${disabledDestinations.map((destination) => destination.name || destination.id).join(', ')}`,
      }
    }

    let baseUrl: string | null = null
    const linkLines: string[] = []
    if (publicFormViewId || internalViewId) {
      baseUrl = resolveAutomationAppBaseUrl()
      if (!baseUrl) {
        return {
          actionType: 'send_dingtalk_group_message',
          status: 'failed',
          error: 'PUBLIC_APP_URL or APP_BASE_URL is required for DingTalk automation links',
        }
      }
    }

    if (publicFormViewId && baseUrl) {
      const publicViewResult = await this.deps.queryFn(
        `SELECT id, sheet_id, config
           FROM meta_views
          WHERE id = $1 AND sheet_id = $2 AND type = 'form'`,
        [publicFormViewId, context.sheetId],
      )
      const publicView = (publicViewResult.rows[0] ?? null) as {
        id: string
        sheet_id: string
        config: unknown
      } | null
      if (!publicView) {
        return { actionType: 'send_dingtalk_group_message', status: 'failed', error: 'Public form view not found' }
      }

      const viewConfig = parseViewConfig(publicView.config)
      const publicForm = viewConfig?.publicForm
      const publicFormRecord = publicForm && typeof publicForm === 'object' && !Array.isArray(publicForm)
        ? publicForm as Record<string, unknown>
        : null
      const publicToken = publicFormRecord
        ? typeof publicFormRecord.publicToken === 'string'
          ? publicFormRecord.publicToken.trim()
          : ''
        : ''
      const enabled = publicFormRecord
        ? publicFormRecord.enabled === true
        : false

      if (!publicFormRecord || !enabled || !publicToken) {
        return {
          actionType: 'send_dingtalk_group_message',
          status: 'failed',
          error: 'Selected public form view is not shared',
        }
      }
      const expiryMs = parsePublicFormExpiryMs(
        publicFormRecord.expiresAt ?? publicFormRecord.expiresOn,
      )
      if (expiryMs !== null && Date.now() >= expiryMs) {
        return {
          actionType: 'send_dingtalk_group_message',
          status: 'failed',
          error: 'Selected public form view has expired',
        }
      }

      linkLines.push(`- [填写入口](${buildAppLink(baseUrl, `/multitable/public-form/${context.sheetId}/${publicFormViewId}`, { publicToken })})`)
      linkLines.push(...describeDingTalkPublicFormRuntimeLines(publicFormRecord))
    }

    if (internalViewId && baseUrl) {
      const internalViewResult = await this.deps.queryFn(
        `SELECT id
           FROM meta_views
          WHERE id = $1 AND sheet_id = $2`,
        [internalViewId, context.sheetId],
      )
      if (!internalViewResult.rows[0]) {
        return { actionType: 'send_dingtalk_group_message', status: 'failed', error: 'Internal view not found' }
      }
      linkLines.push(`- [处理入口](${buildAppLink(baseUrl, `/multitable/${context.sheetId}/${internalViewId}`, { recordId: context.recordId })})`)
      linkLines.push(...describeDingTalkInternalViewRuntimeLines())
    }

    const templateData: Record<string, unknown> = {
      sheetId: context.sheetId,
      recordId: context.recordId,
      actorId: context.actorId ?? '',
      record: context.recordData,
      ...integrationRunTemplateVars(context),
    }
    const renderedTitle = truncateDingTalkMessageText(
      renderAutomationTemplate(titleTemplate, templateData).trim(),
      DINGTALK_MESSAGE_TITLE_MAX_LENGTH,
    )
    const renderedBody = renderAutomationTemplate(bodyTemplate, templateData).trim()
    const bodyWithLinks = composeDingTalkBodyWithLinks(renderedBody, linkLines)
    const orderedDestinations = destinationIds
      .map((id) => destinationsById.get(id))
      .filter((destination): destination is NonNullable<typeof destination> => Boolean(destination))
    const successfulDestinations: Array<{ id: string; name: string }> = []
    const failedDestinations: Array<{ id: string; name: string; error: string }> = []
    const runtimeWebhookByDestinationId = new Map<string, { webhookUrl: string; secret?: string }>()

    for (const destination of orderedDestinations) {
      try {
        // DT-HARDEN-03: destinations are stored encrypted; decrypt before URL
        // validation and HMAC signing. Reading the raw column here would feed an
        // `enc:` blob to normalizeDingTalkRobotWebhookUrl and fail every send.
        runtimeWebhookByDestinationId.set(destination.id, {
          webhookUrl: normalizeDingTalkRobotWebhookUrl(
            decryptDingTalkDestinationWebhookUrl(destination.webhook_url),
          ),
          secret: normalizeDingTalkRobotSecret(decryptDingTalkDestinationSecret(destination.secret)),
        })
      } catch (err) {
        failedDestinations.push({
          id: destination.id,
          name: destination.name,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    if (failedDestinations.length) {
      await Promise.all(failedDestinations.map((destination) =>
        recordDingTalkGroupDeliverySafely(this.deps.queryFn, {
          destinationId: destination.id,
          sourceType: 'automation',
          subject: renderedTitle,
          content: bodyWithLinks,
          success: false,
          httpStatus: null,
          responseBody: null,
          errorMessage: destination.error,
          automationRuleId: context.ruleId,
          recordId: context.recordId,
          initiatedBy: context.actorId ?? null,
        }),
      ))
      return {
        actionType: 'send_dingtalk_group_message',
        status: 'failed',
        error: `${failedDestinations.length} of ${orderedDestinations.length} DingTalk destinations failed validation: ${failedDestinations.map((destination) => `${destination.name} (${destination.error})`).join('; ')}`,
        output: {
          staticDestinationCount: staticDestinationIds.length,
          dynamicDestinationCount: recordDestinationIds.length,
          destinationIds: orderedDestinations.map((destination) => destination.id),
          destinationNames: orderedDestinations.map((destination) => destination.name),
          destinationFieldPath: destinationFieldPaths[0] ?? null,
          destinationFieldPaths,
          sentCount: 0,
          failedDestinationIds: failedDestinations.map((destination) => destination.id),
          linkCount: linkLines.length,
        },
      }
    }

    // #4196 Class-B two-phase intent/outcome. All local validation and authorization above remains
    // outside the intent: an invalid rule has dispatched nothing and needs no retry evidence. Once
    // this claim commits, every destination send belongs to one action identity. A prior sent or
    // ambiguous attempt must short-circuit the WHOLE action because retrying it would duplicate any
    // destination that already received the message.
    const outboundId = this.classBOutboundIdentity(identity, 'send_dingtalk_group_message', config)
    let outboundAttemptToken: string | null = null
    if (outboundId) {
      const claim = await claimOutboundIntent(this.deps.queryFn, outboundId)
      if (claim.decision !== 'proceed' && claim.decision !== 'retry_failed') {
        return this.outboundSkipResult('send_dingtalk_group_message', claim.decision)
      }
      outboundAttemptToken = claim.attemptToken
    }

    let sendSucceeded = false
    let outcomeUnknownObserved = false

    for (const destination of orderedDestinations) {
      let deliveryRecorded = false
      let responseStatus: number | null = null
      let responseBody: string | null = null
      let sendAttemptStarted = false
      let destinationSendSucceeded = false
      const controller = new AbortController()
      const timeout = setTimeout(() => controller.abort(), WEBHOOK_TIMEOUT_MS)
      try {
        const runtimeWebhook = runtimeWebhookByDestinationId.get(destination.id)
        if (!runtimeWebhook) {
          throw new Error(`DingTalk destination ${destination.name || destination.id} was not validated before send`)
        }
        const signedWebhookUrl = buildSignedDingTalkWebhookUrl(runtimeWebhook.webhookUrl, runtimeWebhook.secret)
        sendAttemptStarted = true
        const response = await (this.deps.fetchFn ?? globalThis.fetch)(
          signedWebhookUrl,
          {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'User-Agent': 'MetaSheet-Automation-DingTalk/1.0',
            },
            body: JSON.stringify(buildDingTalkMarkdown(renderedTitle, bodyWithLinks)),
            signal: controller.signal,
          },
        )
        const parsed = await readJsonSafely(response)
        responseStatus = response.status
        responseBody = parsed ? JSON.stringify(parsed) : response.statusText || null
        if (!response.ok) {
          // The request body left this process and a response came back. Per #4196 Q-B this is
          // ambiguous even for 4xx: never turn it into retryable `failed`.
          outcomeUnknownObserved = true
          const errorMessage = `DingTalk request failed with HTTP ${response.status}`
          deliveryRecorded = true
          await recordDingTalkGroupDeliverySafely(this.deps.queryFn, {
            destinationId: destination.id,
            sourceType: 'automation',
            subject: renderedTitle,
            content: bodyWithLinks,
            success: false,
            httpStatus: response.status,
            responseBody,
            errorMessage,
            automationRuleId: context.ruleId,
            recordId: context.recordId,
            initiatedBy: context.actorId ?? null,
          })
          failedDestinations.push({ id: destination.id, name: destination.name, error: errorMessage })
          continue
        }
        try {
          validateDingTalkRobotResponse(parsed)
        } catch (err) {
          // HTTP 2xx with a DingTalk business error still proves only that the request was received,
          // not that no downstream effect occurred. It is therefore outcome_unknown, not retryable.
          outcomeUnknownObserved = true
          const errorMessage = err instanceof Error ? err.message : String(err)
          deliveryRecorded = true
          await recordDingTalkGroupDeliverySafely(this.deps.queryFn, {
            destinationId: destination.id,
            sourceType: 'automation',
            subject: renderedTitle,
            content: bodyWithLinks,
            success: false,
            httpStatus: response.status,
            responseBody,
            errorMessage,
            automationRuleId: context.ruleId,
            recordId: context.recordId,
            initiatedBy: context.actorId ?? null,
          })
          failedDestinations.push({ id: destination.id, name: destination.name, error: errorMessage })
          continue
        }
        destinationSendSucceeded = true
        sendSucceeded = true
        deliveryRecorded = true
        await recordDingTalkGroupDeliverySafely(this.deps.queryFn, {
          destinationId: destination.id,
          sourceType: 'automation',
          subject: renderedTitle,
          content: bodyWithLinks,
          success: true,
          httpStatus: response.status,
          responseBody,
          automationRuleId: context.ruleId,
          recordId: context.recordId,
          initiatedBy: context.actorId ?? null,
        })
        successfulDestinations.push({ id: destination.id, name: destination.name })
      } catch (err) {
        if (!destinationSendSucceeded && sendAttemptStarted) {
          const outcome = classifyOutboundResult(classifyFetchError(err))
          if (outcome !== 'failed') outcomeUnknownObserved = true
        }
        if (!deliveryRecorded) {
          await recordDingTalkGroupDeliverySafely(this.deps.queryFn, {
            destinationId: destination.id,
            sourceType: 'automation',
            subject: renderedTitle,
            content: bodyWithLinks,
            success: false,
            httpStatus: responseStatus,
            responseBody,
            errorMessage: err instanceof Error ? err.message : String(err),
            automationRuleId: context.ruleId,
            recordId: context.recordId,
            initiatedBy: context.actorId ?? null,
          })
        }
        failedDestinations.push({
          id: destination.id,
          name: destination.name,
          error: err instanceof Error ? err.message : String(err),
        })
      } finally {
        clearTimeout(timeout)
      }
    }

    // Flag OFF / no identity ⇒ no intent row ⇒ nothing to confirm (legacy result shapes, byte-identical).
    let outboundConfirmed = true
    if (outboundId) {
      // Multi-destination aggregate: any confirmed success makes the action terminal `sent`, even
      // when a later destination fails. Replaying the action would duplicate that confirmed send.
      // With no success, any post-dispatch ambiguity is terminal outcome_unknown. Only when every
      // attempted send is provably pre-dispatch non-delivery is the action retryable `failed`.
      const outcome: OutboundOutcome = sendSucceeded
        ? 'sent'
        : outcomeUnknownObserved
          ? 'outcome_unknown'
          : 'failed'
      outboundConfirmed = await this.recordOutboundTerminal(
        outboundId,
        outboundAttemptToken,
        outcome,
        outcome === 'sent'
          ? 'dingtalk_group_sent'
          : outcome === 'outcome_unknown'
            ? 'dingtalk_group_outcome_unknown'
            : 'dingtalk_group_definite_non_delivery',
      )
    }

    if (failedDestinations.length) {
      return {
        actionType: 'send_dingtalk_group_message',
        status: 'failed',
        error: `${failedDestinations.length} of ${orderedDestinations.length} DingTalk destinations failed: ${failedDestinations.map((destination) => `${destination.name} (${destination.error})`).join('; ')}`,
        output: {
          staticDestinationCount: staticDestinationIds.length,
          dynamicDestinationCount: recordDestinationIds.length,
          destinationIds: orderedDestinations.map((destination) => destination.id),
          destinationNames: orderedDestinations.map((destination) => destination.name),
          destinationFieldPath: destinationFieldPaths[0] ?? null,
          destinationFieldPaths,
          sentCount: successfulDestinations.length,
          failedDestinationIds: failedDestinations.map((destination) => destination.id),
          linkCount: linkLines.length,
        },
      }
    }

    const groupOutput = {
      destinationId: successfulDestinations[0]?.id,
      destinationName: successfulDestinations[0]?.name,
      staticDestinationCount: staticDestinationIds.length,
      dynamicDestinationCount: recordDestinationIds.length,
      destinationIds: successfulDestinations.map((destination) => destination.id),
      destinationNames: successfulDestinations.map((destination) => destination.name),
      destinationFieldPath: destinationFieldPaths[0] ?? null,
      destinationFieldPaths,
      sentCount: successfulDestinations.length,
      linkCount: linkLines.length,
    }

    if (!outboundConfirmed) {
      // Same rule as send_webhook / send_email: every destination accepted the message, but the intent row
      // is no longer this attempt's `pending` (its lease expired and a replay flipped it, or it was
      // terminalized elsewhere), so the ledger later steps consult does not say `sent` — neither may this step.
      return {
        actionType: 'send_dingtalk_group_message',
        status: 'failed',
        error: 'send_dingtalk_group_message outcome_unknown (sent, terminal write not confirmed by this attempt); reconcile the intent ledger, not auto-resent',
        output: { ...groupOutput, outcome: 'outcome_unknown', reason: 'terminal_write_unconfirmed' },
      }
    }

    return {
      actionType: 'send_dingtalk_group_message',
      status: 'success',
      output: groupOutput,
    }
  }
}

// ── Synthetic integration preview (C1/S2 first slice, evidence D §6) ──────────────────────────────────
//
// A SEPARATE, typed entry: it sequences the fixed preview plan's steps and returns only values-free step
// summaries. It never goes through executeSingleAction, never dispatches an ordinary action, never writes
// a job/outbox row and never sees a step value (values stay in the run's RunValueStore, owned by the
// caller). The preview step types are not members of ALL_ACTION_TYPES, so nothing here widens the
// ordinary action enum, the rule-save allowlist or the scheduler. Every step after a failed one is
// skipped (no successor runs after FORBIDDEN / UNAVAILABLE / LIMIT / cancel / error).

export type SyntheticPreviewStepStatus = 'success' | 'failed' | 'skipped'

export type SyntheticPreviewStepSummary = Readonly<{
  stepId: string
  type: string
  status: SyntheticPreviewStepStatus
  durationMs: number
}>

export type SyntheticPreviewPlanStep = Readonly<{ id: string; type: string }>

export async function executeSyntheticPreviewPlan(
  steps: readonly SyntheticPreviewPlanStep[],
  runStep: (step: SyntheticPreviewPlanStep, index: number) => Promise<void>,
  now: () => number = Date.now,
): Promise<{ steps: readonly SyntheticPreviewStepSummary[]; failure?: unknown }> {
  const summaries: SyntheticPreviewStepSummary[] = []
  let failure: { error: unknown } | undefined
  for (let index = 0; index < steps.length; index += 1) {
    const step = steps[index]
    if (failure) {
      summaries.push(Object.freeze({ stepId: step.id, type: step.type, status: 'skipped' as const, durationMs: 0 }))
      continue
    }
    const startedAt = now()
    try {
      await runStep(step, index)
      summaries.push(Object.freeze({ stepId: step.id, type: step.type, status: 'success' as const, durationMs: Math.max(0, now() - startedAt) }))
    } catch (error) {
      failure = { error }
      summaries.push(Object.freeze({ stepId: step.id, type: step.type, status: 'failed' as const, durationMs: Math.max(0, now() - startedAt) }))
    }
  }
  return failure ? { steps: Object.freeze(summaries), failure: failure.error } : { steps: Object.freeze(summaries) }
}

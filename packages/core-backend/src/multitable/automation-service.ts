import { randomUUID } from 'crypto'
import { isDeepStrictEqual } from 'node:util'
import { assertAutomationPatchReferences, assertNamedValues, type NamedValue } from './link-value-references'
import { AutomationBatchWorker } from './automation-batch-worker'
import { sql, type Kysely } from 'kysely'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { deriveEntryOrg } from '../org/acting-org'
import { actingForSheet, isSheetInsideFence, sheetsInsideFence, type OrgBoundAccess } from '../org/object-org'
import type { EventBus } from '../integration/events/event-bus'
import { Logger } from '../core/logger'
import {
  INTEGRATION_RUN_FINISHED_TRIGGER,
  integrationRunFinishedConfiguredStatuses,
  matchesTrigger,
  TRIGGER_TYPE_BY_EVENT,
  validateIntegrationRunFinishedTriggerConfig,
  type AutomationTriggerType,
} from './automation-triggers'
import {
  computeDateReminderOccurrence,
  isDateReminderDue,
  dateReminderFloorMs,
  DATE_REMINDER_GRACE_WINDOW_MS,
  DATE_REMINDER_LEDGER_SWEEP_INTERVAL_MS,
  MAX_DATE_REMINDER_OFFSET_DAYS,
  dateReminderCandidateDateRange,
  dateReminderLedgerRetentionCutoffIso,
  type ScheduleDateFieldConfig,
} from './automation-date-reminder'
import {
  buildAutomationEventDedupKey,
  eventDedupRetentionCutoffIso,
  EVENT_DEDUP_LEDGER_SWEEP_INTERVAL_MS,
  withAutomationEventId,
} from './automation-event-dedup'
import {
  INBOUND_WEBHOOK_SIGNATURE_HEADER,
  INBOUND_WEBHOOK_TIMESTAMP_HEADER,
  WEBHOOK_RECEIVED_TRIGGER,
  inboundWebhookSecret,
  isTopLevelWebhookJsonObject,
  redactInboundWebhookTriggerConfig,
  validateInboundWebhookTriggerAtSave,
  verifyInboundWebhookSignature,
  type InboundWebhookRejectReason,
} from './automation-inbound-webhook'
import { isValidIanaTimeZone } from './automation-timezone'
import { checkWebhookTargetUrlShape } from './webhook-ssrf-guard'
import { classifyWebhookRefusal, WEBHOOK_TARGET_REJECTED } from './webhook-refusal-class'
import { DurableSinkBusyError, isDurableDeliveryEnabled } from './automation-durable-delivery'
import { enqueueRecordEventIfDurable, emitRecordEventIfLegacy } from './automation-producer-emit'
import { claimEventFiresLease, markEventFiresDone } from './automation-event-fires-lease'
import {
  FWB_ACTION_TYPE,
  buildProductionFwbGateChecks,
  canUserWriteFwbTargetFields,
  collectFwbActionConfigs,
  deriveFwbConfirmationHash,
  hasUnavailableFwbNumberMapping,
  isFwbTargetFieldTypeCompatible,
  normalizeFwbMappings,
  normalizeFwbUpdateRecordLinkFieldId,
  parseFwbWriteMode,
  resolveRecordLinkTargetFromSchema,
} from './approval-fwb-activation'
import { isAdmin as rbacIsAdmin } from '../rbac/service'
import { resolveSheetCapabilitiesForUser } from './sheet-capabilities'

/** S6 event-delivery lease window: long enough to cover a normal executeRule, short enough that a crashed
 *  worker's row is reclaimable promptly. Only consulted on the durable-delivery (flag ON) lease path. */
const EVENT_DELIVERY_LEASE_MS = 60_000
import { ensureRecordNotLocked } from './record-lock'
import { publishMultitableSheetRealtime } from './realtime-publish'
import { extractSelectOptions, isPlainObject, normalizeJson } from './field-codecs'
import { recordRecordRevision } from './record-history-service'
import { fenceWriterEntry } from './canonical-sheet-fence'
import {
  assertFieldSchemaUnchangedAfterFence,
  fieldSchemaSnapshotFromRows,
  type FieldSchemaSnapshot,
  type FieldSchemaSnapshotEntry,
} from './field-schema-fence-recheck'
import {
  AUTOMATION_CONDITION_VALUE_INVALID_CODE,
  ConditionGroupValidationError,
  normalizeConditionGroupInput,
  validateConditionGroupAgainstFields,
  type AutomationConditionField,
  type ConditionGroup,
} from './automation-conditions'
import { AutomationExecutor, AUTOMATION_NO_RECIPIENTS_ERROR, missingAutomationTargetMessage, normalizeNotificationRecipients, TARGET_RECORD_MISSING_SKIP_REASON, type AutomationRule as ExecutorRule, type AutomationExecution, type AutomationDeps, type ExecutionContext, type ActionJobLifecycle, type AutomationStepResult, type AutomationDispatchMode, type CrossBaseWriteTarget } from './automation-executor'
import { memberOrgOfSheet } from '../org/org-membership'
import { assertPrincipals } from '../org/principal-wall'
import { assertGroupDestinationReferences, assertSheetReferences, CrossOrgReferenceError } from '../org/reference-wall'
import { assertConfigReferences, assertTargetReferences, type TargetReference } from './field-reference-wall'
import { referenceIds } from './relation-field-references'
// F9c: the save-time recipient gate resolves the SAME roster as the execution path and the button
// route (one resolver, zero drift) — see assertNotificationRecipientsAtSave.
import { loadSheetMemberUserIdSet } from './permission-service'
import { insertRecordSubscriptionNotifications } from './record-subscription-service'
import { ALL_ACTION_TYPES, type AutomationAction } from './automation-actions'
import { parseMergeApproval, validateBatchRule } from './automation-batch-config'
import { BatchPushError } from './batch-push'
import type { AutomationTrigger } from './automation-triggers'
import {
  AutomationScheduler,
  MIN_SCHEDULE_INTERVAL_MS,
  intervalMinutesToMs,
  type AutomationSchedulerLeaderOptions,
  type AutomationSchedulerRuntimeOptions,
} from './automation-scheduler'
import { RedisLeaderLock, type RedisLeaderLockClient } from './redis-leader-lock'
import { getRedisClient } from '../db/redis'
import { poolManager, type QueryOptions } from '../integration/db/connection-pool'
import { randomBytes } from 'crypto'
import { AutomationLogService } from './automation-log-service'
import { AutomationJobService } from './automation-job-service'
import { AutomationSuspensionService, computeActionFingerprint, type SuspensionRow } from './automation-suspension-service'
import { deriveRuleActionSetFingerprint, enumerateRuleActions } from './automation-rule-fingerprint'
import { isClassBOutboundEnabled } from './automation-outbound-intent'
import {
  deriveTestRunScopedRoot,
  type ExecutionLedgerKind,
} from './automation-execution-ledger'
import {
  AUTOMATION_RETRY_LEDGER_SWEEP_INTERVAL_MS,
  automationRetryLedgerRetentionCutoffIso,
  claimFirstAutomationRetryAttempt,
  hasAutomationRetryLedgerEvidence,
  isEmailPartlySent,
  isTargetRecordMissingSkippedExecution,
  isWithinAutomationRetryWindow,
  realFireTestRunEligibility,
  retryLedgerFamiliesForActions,
} from './automation-retry-eligibility'
import {
  AutomationApprovalBridgeService,
  hasPermissionCode,
  type AutomationApprovalBridgeRow,
} from './automation-approval-bridge-service'
import type { ApprovalCompletionEventV1 } from '../services/ApprovalCompletionEvent'
import type { ApprovalTaskCreatedEventV1 } from '../services/ApprovalTaskCreatedEvent'
import { applyTemplateVisibilityFilter, type ApprovalTemplateVisibilityActor } from '../services/ApprovalProductService'
import {
  isAdminOnQuery,
  loadApprovalTemplateVisibilityActorOnQuery,
} from '../services/approval-record-link-txn-auth'
import {
  approvalTemplateInSheetOrg,
  automationTemplateVisibleToUser,
  automationUserHasApprovalRead,
} from './automation-approval-template-access'
import { metrics } from '../metrics/metrics'
import { loadSheetLiveness, loadSheetLivenessBatch, SHEET_DELETED_CODE, SHEET_DELETED_MESSAGE, type SheetLiveness } from './sheet-liveness'
import {
  normalizeDingTalkAutomationActionInputs,
  validateDingTalkAutomationActionConfigs,
  validateDingTalkAutomationLinks,
} from './dingtalk-automation-link-validation'
import {
  STOCK_PREP_OVERVIEW_AUTOMATION_REFUSAL,
  STOCK_PREP_OVERVIEW_READ_ONLY_CODE,
  isStockPreparationOverviewSheetIdCandidate,
  loadStockPreparationOverviewSheetIds,
  type StockPreparationOverviewQueryFn,
} from './stock-preparation-overview-contract'
import { HUMAN_WRITE_LOCK_AUTOMATION_REFUSAL, findHumanWriteLockedFieldIds } from './human-write-lock'
import type { Database } from '../db/types'
import {
  createAutomationSyntheticPreviewRuntime,
  isSyntheticIntegrationPreviewEnabled,
  type SyntheticPreviewResponse,
  type SyntheticPreviewRuntime,
  type SyntheticPreviewRuntimeDependencies,
  type SyntheticPreviewScope,
} from '../integration/automation-synthetic-preview'
import { runStepsPreview, type StepsPreviewDeps, type StepsPreviewResult, type StepsPreviewScope } from '../integration/automation-steps-preview'
import { loadTransformRecord } from '../integration/transform-engine-loader'
import { loadYidaLocalDraftCompiler } from '../integration/yida-automation-preview'
import type { Queryable } from './automation-durable-dispatcher'
// R-69 1b-ii — run_integration_job: the plugin-registered port (late-bound), the save gate and the shutdown signal.
import { getIntegrationRunPort } from '../core/integration-run-port'
import {
  RUN_INTEGRATION_JOB_ACTION_TYPE,
  RUN_INTEGRATION_JOB_NOT_SOLE_ERROR,
  collectRunIntegrationJobOccurrences,
  isIntegrationAutomationRunActionEnabled,
  parsePersistedRunIntegrationJobConfig,
  stampRunIntegrationJobConfig,
  validateRunIntegrationJobConditions,
  validateRunIntegrationJobConfig,
  validateRunIntegrationJobTriggerCoupling,
} from './automation-run-integration-job'
// iPaaS S3-a1 — call_connection: the save gate, the acting-user check and the port they ask.
import { getConnectionCallPort } from '../core/connection-call-port'
import {
  CALL_CONNECTION_ACTION_TYPE,
  carriesBranchSteps,
  parsePersistedCallConnectionConfig,
  ruleCarriesCallConnection,
  topLevelSteps,
  validateCallConnectionConditions,
  validateCallConnectionTrigger,
} from './automation-call-connection'
import { stepConditionField, stepConditionIds } from './automation-step-condition-values'
import {
  CREATOR_ORG_REFUSALS,
  ROW_FILL_CREATOR_ONLY,
  USER_UNAUTHORIZED as CALL_CONNECTION_USER_UNAUTHORIZED,
  gateCallConnectionActor,
  gateCallConnectionEnable,
  gateCallConnectionSave,
  unattendedRunRefusal,
  type CallConnectionReadDeps,
  type CallConnectionRefusalCode,
  type StampedCallConnectionShape,
} from './automation-call-connection-save'
import { RUN_INTEGRATION_JOB_RULE_SHEET_SAVE_MESSAGES, checkRunIntegrationJobRuleSheet } from './automation-run-integration-job-rule-sheet'
// R-69 1c — Bridge 2: the integration.run_finished trigger (save gate, job-keyed dispatch, durable leg); its
// trigger vocabulary is imported with the other automation-triggers names above.
import {
  INTEGRATION_RUN_FINISHED_EVENT_TYPE,
  IntegrationRunSinkStoppedError,
  isIntegrationAutomationRunEventEnabled,
  validateIntegrationRunEventRoute,
  validateIntegrationRunFinishedEvent,
  type IntegrationRunEventRoute,
  type IntegrationRunFinishedEvent,
} from '../core/integration-run-events'
import { produceAutomationEvent } from './automation-durable-activation'
import type { TransactionalQueryable } from './pg-transaction-guard'
import {
  checkConnectionOwnerMembership,
  RULE_OWNER_NOT_IN_ORGANIZATION_MESSAGE,
  RULE_OWNER_UNAVAILABLE_MESSAGE,
  resolveIntegrationRunPrincipalOnTransaction,
  type IntegrationRunPrincipalResolution,
} from '../integration/automation-run-authority'

const logger = new Logger('AutomationService')
const RULE_FAILURE_NOTIFY_WINDOW_MS = 6 * 60 * 60 * 1000
const RULE_FAILURE_NOTIFY_BUDGET_MS = 2_000

const MAX_AUTOMATION_DEPTH = 3

/**
 * F9c: the rule-save refusal codes. `VALIDATION_ERROR` stays the DEFAULT, so every pre-existing
 * `throw new AutomationRuleValidationError(msg)` keeps its exact wire shape; the three recipient
 * codes exist so the editor (and any API client) can tell "your rule config is malformed" apart from
 * "this person may not be notified" / "the roster could not be read". The route already answers 400
 * with `error.code = err.code` for this class (routes/univer-meta.ts:19248 POST / :19299 PATCH), so no new error
 * shape and no new route branch is introduced.
 */
export type AutomationRuleValidationCode =
  | 'VALIDATION_ERROR'
  | 'AUTOMATION_RULE_CHANGED'
  | 'RECIPIENT_NOT_AUTHORIZED'
  | 'NO_RECIPIENTS'
  | 'ROSTER_UNAVAILABLE'
  | typeof DELETED_TRIGGER_SELF_MUTATION_CODE
  // 客户反馈 2026-09-24 #4b: a condition VALUE that does not fit its field's type (automation-conditions.ts).
  | typeof AUTOMATION_CONDITION_VALUE_INVALID_CODE
  // S3 fix round 2 (F2): an approval result write-back whose literal target sheet is the read-only overview.
  | typeof STOCK_PREP_OVERVIEW_READ_ONLY_CODE
  // S0-a: a send_webhook target that can never be sent (http, internal name / IP literal, malformed).
  | typeof WEBHOOK_TARGET_REJECTED
  // R-69 1b-ii (ADR §7): a rule carrying run_integration_job while INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED is
  // not 'true' — the automation routes answer this one code with 403, every other code with 400.
  | 'RUN_ACTION_DISABLED'
  // R-69 B1: an enabled job rule saved by a user without the job authority, or whose authority could not be checked
  // (a 400 like every other save refusal; see RUN_INTEGRATION_JOB_EDITOR_UNAUTHORIZED_CODE below).
  | typeof RUN_INTEGRATION_JOB_EDITOR_UNAUTHORIZED_CODE
  // R-69 I6d (B1's run_finished sibling): an enabled integration.run_finished rule saved by a user without the
  // integration read authority, or whose authority could not be checked (a 400; see the constant below).
  | typeof INTEGRATION_RUN_FINISHED_EDITOR_UNAUTHORIZED_CODE
  // iPaaS S3-a1: the call_connection save gate (automation-call-connection-save.ts).
  | CallConnectionRefusalCode

/**
 * 客户反馈 2026-09-24 #3 (裁定 PR #6074) — the rule-save refusal for "record.deleted + same-base
 * update/delete/lock of the trigger record". Under a `record.deleted` trigger the trigger record no longer
 * exists, so such an action can only ever be a 0-row no-op (and, before the executor fix, a self-chaining
 * ghost event: one user delete ⇒ three execution logs). Stable code for clients; ONE fixed, values-free
 * Chinese message (the editor shows the same sentence as its inline hint).
 */
export const DELETED_TRIGGER_SELF_MUTATION_CODE = 'DELETED_TRIGGER_SELF_MUTATION'
export const DELETED_TRIGGER_SELF_MUTATION_MESSAGE = '记录删除时触发记录已不存在，不能再修改/删除/锁定它'

/**
 * R-69 I6d, finding B1 ("editor authority") — owner-approved 2026-11-13 (「按建议执行」). T-LAYER DEFAULT
 * (direction ruled by the owner 2026-11-13; this exact wording is a T-layer elaboration the owner can veto,
 * decision register R-92, 11-13 note):
 *
 *   "When a save (create or update, including setRuleEnabled) leaves a rule that carries run_integration_job AND is
 *   enabled after the write, the acting user must pass the SAME live-authority predicate the executor applies at run
 *   time (resolveIntegrationRunPrincipalOnTransaction, with principalId = the acting user and tenantId = the rule's
 *   binding tenant). A missing acting user is refused. No check when the write leaves the rule disabled or removes
 *   the job. The binding principal stays the stored creator (ADR §6.2)."
 *
 * Why: a save re-stamps the binding from the rule's STORED creator and the executor checks only that principal, so
 * without this someone who may manage the sheet's automations but holds no job authority could retype the creator's
 * schedule rule into a job rule, switch one on, or edit an enabled one — and the job ran under the creator's authority.
 * ONE code (a 400, like every other save refusal on these routes; only RUN_ACTION_DISABLED is a 403) and two fixed,
 * values-free messages: "not authorized" (a missing acting user, or the predicate said no) and "could not be checked"
 * (the read failed, or the rule's binding tenant cannot be named) — both refuse; neither ever saves.
 * Implemented by AutomationService.assertRunIntegrationJobEditorAuthority.
 */
export const RUN_INTEGRATION_JOB_EDITOR_UNAUTHORIZED_CODE = 'RUN_INTEGRATION_JOB_EDITOR_UNAUTHORIZED'
export const RUN_INTEGRATION_JOB_EDITOR_UNAUTHORIZED_MESSAGE =
  'an enabled run_integration_job rule can only be saved by a user who holds the job authority themself (active, a member of the rule\'s tenant, able to manage automation); the rule was not saved'
export const RUN_INTEGRATION_JOB_EDITOR_AUTHORITY_UNAVAILABLE_MESSAGE =
  'run_integration_job: the saving user\'s job authority could not be checked; the rule was not saved'

/**
 * R-69 I6d — B1's sibling for integration.run_finished rules, owner-approved 2026-11-13 (item 3 of that day's
 * proposal, answered 「3」). T-LAYER DEFAULT (direction ruled by the owner 2026-11-13; this exact wording is a T-layer
 * elaboration the owner can veto, decision register R-92, 11-13 note):
 *
 *   "When a save (create or update, including setRuleEnabled) leaves a rule whose trigger is integration.run_finished
 *   AND that is enabled after the write, the acting user must pass the SAME live check the run_finished save gate
 *   applies to the creator (integrationRunFinishedCreatorAuthorized, or whatever that predicate is named; reuse it,
 *   with principalId = the acting user and tenantId = the rule's binding tenant). A missing acting user is refused.
 *   No check when the write leaves the rule disabled or moves the trigger away from integration.run_finished. The
 *   binding principal stays the stored creator."
 *
 * (The predicate is AutomationService.integrationRunFinishedCreatorAuthorized, reused unchanged.)
 * Why: an update re-stamps the trigger binding from the rule's STORED creator and the save gate checked only that
 * creator, so someone who may manage the sheet's automations but cannot read integration results could retype a rule
 * into an alert rule, switch one on, or change the statuses / the send action of an enabled one — and it fired under
 * the creator's read authority.
 * A SIBLING code, not B1's: B1's names the job authority (run_integration_job); this one is a different authority (the
 * integration read codes) on a different rule kind, and a client or a log line must not read one as the other. A 400
 * like every other save refusal (the routes' existing mapping; only RUN_ACTION_DISABLED is a 403). ONE fixed,
 * values-free message: the reused predicate folds "not held" and "could not be read" into one `false` (fail closed),
 * so the message names both. On create the gate's own creator check IS this check (the route passes the request user
 * as createdBy), so a refused create keeps the gate's message. Implemented by
 * AutomationService.assertIntegrationRunFinishedEditorAuthority.
 */
export const INTEGRATION_RUN_FINISHED_EDITOR_UNAUTHORIZED_CODE = 'INTEGRATION_RUN_FINISHED_EDITOR_UNAUTHORIZED'
export const INTEGRATION_RUN_FINISHED_EDITOR_UNAUTHORIZED_MESSAGE =
  'an enabled integration.run_finished rule can only be saved by a user who holds the integration read authority themself (active, a member of the rule\'s tenant, able to manage automation, holding integration:read or above or stock-prep:read); it is not held or could not be checked, so the rule was not saved'

/**
 * R-69 I6d, r7 adversarial review findings 1–3 — owner-approved 2026-11-13 (「按建议」: fix 1–3). T-LAYER DEFAULT
 * (direction ruled by the owner 2026-11-13; this exact wording is a T-layer elaboration the owner can veto, decision
 * register R-92, 11-13 note):
 *
 *   R1, retry of a run_finished execution:
 *     - re-read INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED (exact 'true');
 *     - re-check binding == stored creator and the creator's live authority, exactly as dispatch does;
 *     - the retrying actor must pass integrationRunFinishedCreatorAuthorized for the binding tenant.
 *     Any failure refuses the retry before anything is sent. Reuse the dispatch predicates; do not redefine them.
 *   R2, retry of a run_integration_job execution: the retrying actor must pass resolveIntegrationRunPrincipalOnTransaction
 *     for the binding tenant (the B1 predicate, run like B1 with the READ COMMITTED transaction). Failure refuses the
 *     retry before any intent claim, lease or port call.
 *   R3: a write whose ONLY effect is to switch an integration.run_finished rule off (enabled:false, no other field) is
 *     accepted without the save gate's creator authority check. Any other edit still runs the full gate.
 *
 * Why (R1, R2): POST /automation-executions/:id/retry is gated by requireAdminRole only — a GLOBAL role that says
 * nothing about the rule's tenant — and retryExecution checked only that the rule is present + enabled and that its
 * action fingerprint is unchanged before executeRule. A run_finished retry re-sent the stored run with the event switch
 * off, a binding that no longer named the creator, or a creator who had lost authority (dispatch refuses all three); a
 * job retry ran the job under the creator's binding (the executor checks that principal, never the retrying admin).
 * Why (R3): PATCH { enabled: false } re-ran the run_finished save gate on the STORED creator, so a rule whose creator
 * lost authority could not be switched off. (Job rules do not have that problem: a switch-only write never reaches the
 * job save gate, and B1's acting-user check does not run on a write that leaves the rule disabled.)
 * Refusals are the retry lane's own `{ status, code, message }` shape, 409 like its other refusals after the lookup:
 * nothing is recorded, nothing is sent, and the one-shot first-retry marker is not spent. The codes are SIBLINGS of the
 * save-path codes, not those codes (the save messages say "the rule was not saved"; a retry saves nothing):
 * INTEGRATION_RUN_EVENT_DISABLED, INTEGRATION_RUN_FINISHED_RETRY_CREATOR_UNAUTHORIZED, INTEGRATION_RUN_FINISHED_RETRY_
 * UNAUTHORIZED (the retrying actor), RUN_INTEGRATION_JOB_RETRY_UNAUTHORIZED (the retrying actor; B1's two messages).
 * A retry whose CURRENT rule and STORED trigger event disagree about being integration.run_finished is RULE_CHANGED.
 * Fixed, values-free messages. Implemented in AutomationService.retryExecution and updateRuleOnce.
 */
export const INTEGRATION_RUN_EVENT_RETRY_DISABLED_MESSAGE =
  'integration.run_finished is disabled on this deployment (INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED is not \'true\'); nothing was re-run'
export const INTEGRATION_RUN_FINISHED_RETRY_CREATOR_UNAUTHORIZED_MESSAGE =
  'the rule\'s integration.run_finished binding no longer names its creator and the tenant of the original run, or the creator is no longer active, able to manage automation and holding integration:read (or above) or stock-prep:read; nothing was re-run'
export const INTEGRATION_RUN_FINISHED_RETRY_UNAUTHORIZED_MESSAGE =
  'an integration.run_finished execution can only be re-run by a user who holds the integration read authority themself (active, a member of the rule\'s tenant, able to manage automation, holding integration:read or above or stock-prep:read); it is not held or could not be checked, so nothing was re-run'
export const INTEGRATION_RUN_FINISHED_RETRY_KIND_CHANGED_MESSAGE = 'Rule trigger changed since the original execution; cannot retry safely'
export const RUN_INTEGRATION_JOB_RETRY_UNAUTHORIZED_MESSAGE =
  'a run_integration_job execution can only be re-run by a user who holds the job authority themself (active, a member of the rule\'s tenant, able to manage automation); nothing was re-run'
export const RUN_INTEGRATION_JOB_RETRY_AUTHORITY_UNAVAILABLE_MESSAGE =
  'run_integration_job: the retrying user\'s job authority could not be checked; nothing was re-run'

/**
 * R-69 I6d r7, R3 (stated verbatim at INTEGRATION_RUN_EVENT_RETRY_DISABLED_MESSAGE): true only for `{ enabled: false }` with every
 * other field of the update absent. Any other key that carries a value — today's fields or one added later — makes it
 * an ordinary edit (fail closed: the full gate runs).
 */
function isSwitchOffOnlyUpdate(input: UpdateRuleInput): boolean {
  return input.enabled === false && Object.entries(input).every(([key, value]) => key === 'enabled' || value === undefined)
}

/**
 * The binding check of dispatchIntegrationRunFinished (R-69 1c), shared with the admin retry (R-69 I6d r7, R1) so it
 * is defined once: the rule's stamped trigger binding names the rule's STORED creator and `tenantId` (on dispatch the
 * route's tenant; on a retry the tenant the original run was dispatched for). Returns that creator, or null.
 */
function integrationRunFinishedBoundCreator(rule: AutomationRule, tenantId: string): string | null {
  const config = (rule.trigger_config ?? {}) as Record<string, unknown>
  const binding = (config.binding ?? {}) as Record<string, unknown>
  if (binding.principalId !== rule.created_by || binding.tenantId !== tenantId || typeof rule.created_by !== 'string') return null
  return rule.created_by
}

/**
 * R-69 I6d r7, R1: the tenant an integration.run_finished execution was dispatched for. The stored event carries no
 * tenant (the route never reaches the payload), but the execution's rule snapshot is the rule as it ran, and dispatch
 * ran it only after matching its binding tenant to the route's. Null when the snapshot is not such a rule (no snapshot,
 * another trigger, no stamped tenant) — the retry is then refused, never judged against a guessed tenant.
 */
function integrationRunFinishedRunTenantId(ruleSnapshot: unknown): string | null {
  if (!isRecord(ruleSnapshot)) return null
  const trigger = ruleSnapshot.trigger
  if (!isRecord(trigger) || trigger.type !== INTEGRATION_RUN_FINISHED_TRIGGER) return null
  const config = trigger.config
  if (!isRecord(config)) return null
  const binding = config.binding
  if (!isRecord(binding)) return null
  return typeof binding.tenantId === 'string' && binding.tenantId.length > 0 ? binding.tenantId : null
}

export class AutomationRuleValidationError extends Error {
  readonly code: AutomationRuleValidationCode

  constructor(message: string, code: AutomationRuleValidationCode = 'VALIDATION_ERROR') {
    super(message)
    this.code = code
    this.name = 'AutomationRuleValidationError'
  }
}

/**
 * R-69 I6d fix round 2 (F1) — AutomationService.updateRule. One attempt answers RULE_WRITE_LOST_RACE when the stored
 * row changed between its read and its write (the guarded UPDATE matched no row at the version that was validated;
 * nothing was written). Without an editor version, updateRule retries, RULE_WRITE_MAX_ATTEMPTS attempts in all,
 * then refuses with the existing 400 code VALIDATION_ERROR and this fixed, values-free message.
 */
const RULE_WRITE_LOST_RACE = Symbol('automation-rule-write-lost-race')
export const RULE_WRITE_MAX_ATTEMPTS = 3
export const AUTOMATION_RULE_CHANGED_DURING_SAVE_MESSAGE =
  'the rule was changed by another save while this one was being checked; nothing was written — reload the rule and save again'

function assertRuleVersion(updatedAt: string, expectedUpdatedAt?: string): void {
  if (expectedUpdatedAt !== undefined && Date.parse(updatedAt) !== Date.parse(expectedUpdatedAt)) {
    throw new AutomationRuleValidationError('The rule has changed since it was opened. Reload it and try again.', 'AUTOMATION_RULE_CHANGED')
  }
}

export type AutomationTestRunMode = 'simulate' | 'real_fire'

export interface AutomationTestRunSampleRecord {
  recordId: string
  data: Record<string, unknown>
  actorId: string
}

export interface AutomationTestRunOptions {
  mode?: AutomationTestRunMode
  /** Server-read-gated sample snapshot. Request payloads must never construct this directly. */
  sampleRecord?: AutomationTestRunSampleRecord
  /** Server-authenticated caller identity; required for a real-fire scoped ledger root. */
  actorId?: string
  /** #4196 §6.1 caller idempotency key; input to server-side root derivation only. */
  testRunOperationId?: string
  /** Explicit side-effect acknowledgement; required for real_fire. */
  confirmSideEffects?: boolean
}

function isReadableAutomationTestRunSampleRecord(value: unknown): value is AutomationTestRunSampleRecord {
  return isPlainObject(value)
    && typeof value.recordId === 'string'
    && value.recordId.trim().length > 0
    && isPlainObject(value.data)
    && typeof value.actorId === 'string'
    && value.actorId.trim().length > 0
}

export class AutomationTestRunRejectedError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message)
    this.name = 'AutomationTestRunRejectedError'
  }
}

/**
 * testRun's rule gate (#5812 follow-up). ONE code and ONE fixed, values-free message for a missing rule,
 * a rule bound to another sheet and a disabled rule, so the refusal is not an oracle for rule ids or for
 * which sheet owns a rule. Thrown as a typed rejection so the route passes it through by CODE — the route
 * no longer recognises this refusal by matching message text.
 */
export const TEST_RUN_RULE_NOT_FOUND_CODE = 'TEST_RUN_RULE_NOT_FOUND'
export const TEST_RUN_RULE_NOT_FOUND_MESSAGE = 'Automation rule not found or not enabled'

function valuesFreeSimulationStep(step: AutomationStepResult): AutomationStepResult {
  return {
    actionType: step.actionType,
    status: step.status,
    ...(step.simulated === true
      ? { simulated: true, output: { dryRun: true, dispatched: false } }
      : {}),
    ...(typeof step.durationMs === 'number' ? { durationMs: step.durationMs } : {}),
    ...(step.error ? { error: 'SIMULATION_STEP_FAILED' } : {}),
  }
}

function valuesFreeSimulationExecution(execution: AutomationExecution): AutomationExecution {
  return {
    ...execution,
    steps: execution.steps.map(valuesFreeSimulationStep),
    triggerEvent: undefined,
    ruleSnapshot: undefined,
    ...(execution.error ? { error: 'SIMULATION_FAILED' } : { error: undefined }),
  }
}

const VALID_TRIGGER_TYPES = new Set([
  'record.created',
  'record.updated',
  'record.deleted',
  'field.changed',
  'field.value_changed',
  'schedule.cron',
  'schedule.interval',
  'schedule.date_field',
  'webhook.received',
  'form.submitted',
  'approval.completed',
  'approval.task_created',
  // R-69 1c: job-keyed dedicated dispatch (handleIntegrationRunFinished), never the record lane.
  'integration.run_finished',
])

/**
 * R-69 1c: an integration.run_finished rule's creator must be able to READ integration results — `integration:*`
 * (read and above) or `stock-prep:read` (ADR §4.2), checked at save and re-checked live at fire, on top of the
 * automation capability and the single active membership resolveIntegrationRunPrincipalOnTransaction decides.
 */
const INTEGRATION_RUN_FINISHED_READ_CODES: ReadonlySet<string> = new Set([
  'integration:read', 'integration:write', 'integration:admin', 'stock-prep:read',
])
/** The durable consumer key for the integration.run_finished family (routing manifest v4). */
export const INTEGRATION_RUN_TRIGGER_CONSUMER_KEY = 'integration-run-trigger'

// ── T1-3 approval.completed trigger (first-batch ballot 2026-07-01) ────────
// Routed by REQUIRED trigger_config.templateId (cross-sheet — completion events carry no sheet/record).
// Record-less v1: only non-record-targeting side effects may run (Q3), which also structurally breaks the
// start_approval → approval.completed → start_approval loop (Q4a).
const APPROVAL_COMPLETED_TRIGGER = 'approval.completed'
const APPROVAL_COMPLETED_OUTCOMES: ReadonlySet<string> = new Set(['approved', 'rejected', 'revoked', 'cancelled'])
const APPROVAL_COMPLETED_SIDE_EFFECT_ACTION_TYPES: ReadonlySet<string> = new Set([
  'send_notification',
  'send_webhook',
  'send_email',
  'send_dingtalk_group_message',
  'send_dingtalk_person_message',
])
// FWB activation (FWB0 lock D11): write_approval_form_values joins the approval.completed allowlist ONLY —
// task_created keeps the side-effect-only set (spreading the shared base below, NOT this set, so the FWB
// action cannot leak onto pending-task rules).
const APPROVAL_COMPLETED_ALLOWED_ACTION_TYPES: ReadonlySet<string> = new Set([
  ...APPROVAL_COMPLETED_SIDE_EFFECT_ACTION_TYPES,
  FWB_ACTION_TYPE,
])
const APPROVAL_COMPLETION_TRIGGER_EVENT_TYPES: readonly string[] = [
  'approval.approved',
  'approval.rejected',
  'approval.revoked',
  'approval.cancelled',
]

/**
 * Capped id sample for AGGREGATED log lines (sheet liveness). Identifiers only — never values — and
 * capped so one template's 50 rules cannot turn one incident into 50 lines' worth of payload; the exact
 * count always rides alongside as `ruleCount`, and the full per-rule list is available at DEBUG.
 */
const LOG_ID_SAMPLE_LIMIT = 5
function sampleIds(ids: readonly string[]): string[] {
  const unique = Array.from(new Set(ids))
  return unique.length <= LOG_ID_SAMPLE_LIMIT
    ? unique
    : [...unique.slice(0, LOG_ID_SAMPLE_LIMIT), `+${unique.length - LOG_ID_SAMPLE_LIMIT} more`]
}

/**
 * Values-free description of a THROWN lookup error, for a WARN: the constructor name (a code identifier)
 * and, when present and identifier-shaped, the driver's `code` (a PostgreSQL SQLSTATE such as `57014`, or
 * a Node errno such as `ECONNREFUSED`). Never `message` / `detail` / `hint` — those can carry connection
 * details or row values. `err.name` alone is not enough: node-postgres's `DatabaseError` sets `name` to the
 * protocol message type `'error'`, so every server-side failure (timeout, permission, too many
 * connections) would log the same class.
 */
const LOOKUP_ERROR_CLASS_SHAPE = /^[A-Za-z_$][\w$]{0,63}$/
const LOOKUP_ERROR_CODE_SHAPE = /^[0-9A-Z_]{2,32}$/
export function describeLookupError(err: unknown): { errorClass: string; errorCode?: string } {
  let errorClass: string = typeof err
  if (err instanceof Error) {
    const ctorName = (err as { constructor?: { name?: unknown } }).constructor?.name
    errorClass = typeof ctorName === 'string' && LOOKUP_ERROR_CLASS_SHAPE.test(ctorName)
      ? ctorName
      : LOOKUP_ERROR_CLASS_SHAPE.test(err.name) ? err.name : 'Error'
  }
  const code = err !== null && typeof err === 'object' ? (err as { code?: unknown }).code : undefined
  return typeof code === 'string' && LOOKUP_ERROR_CODE_SHAPE.test(code) ? { errorClass, errorCode: code } : { errorClass }
}

/**
 * Prefix of the reason persisted on the failed execution (and its start_approval step) when an approval
 * bridge is not resumed because its sheet is soft-deleted. The full reason is built by
 * {@link bridgeSheetDeletedMessage}. Values-free: no ids — the execution row already names the rule and
 * sheet.
 */
export const BRIDGE_SHEET_DELETED_MESSAGE =
  `${SHEET_DELETED_CODE}: the rule's sheet has been deleted; approval bridge not resumed`

/**
 * The admin-facing refusals for a whole-execution RETRY and a suspended-execution RESUME whose rule's sheet
 * is soft-deleted (#5803). They start with the same `SHEET_DELETED:` prefix as the bridge refusal and are
 * returned as `{ status: 409, code: SHEET_DELETED_CODE, message }`. Values-free: no ids (the admin already
 * holds the execution id / resume token they sent). Each says what did NOT happen, so a restore-then-redo is
 * the obvious next step: neither refusal writes anything, consumes the first-retry marker, or claims the
 * resume token (see `retryExecution` / `resumeExecution`).
 */
export const RETRY_SHEET_DELETED_MESSAGE =
  `${SHEET_DELETED_CODE}: the rule's sheet has been deleted; execution not retried. Nothing was run or recorded and the original execution is unchanged; restore the sheet, then retry it.`
export const RESUME_SHEET_DELETED_MESSAGE =
  `${SHEET_DELETED_CODE}: the rule's sheet has been deleted; suspended execution not resumed. Nothing was run and the resume token was not consumed; restore the sheet, then resume it.`

const APPROVAL_OUTCOME_LABELS: ReadonlySet<string> = new Set(['approved', 'rejected', 'revoked', 'cancelled'])
/** The approval outcome as a closed enum label (values-free even if an event carried something else). */
export function approvalOutcomeLabel(outcome: unknown): string {
  return typeof outcome === 'string' && APPROVAL_OUTCOME_LABELS.has(outcome) ? outcome : 'unknown'
}

/**
 * The full refusal reason. It keeps the approval OUTCOME (the old "Approval completed with <outcome>"
 * text is replaced by this one, and a later restore does not replay the run, so the run history is where
 * an operator decides whether anything must be applied by hand) and says exactly what was WITHHELD — which
 * depends on the outcome: the tail only ever runs on `approved`, and a non-approved outcome only writes
 * back with the `onNonApproved` opt-in. A rejected run with no opt-in withheld nothing, and says so, so it
 * is not mistaken for a lost write.
 */
export function bridgeSheetDeletedMessage(outcome: unknown, withheld: { writeback: boolean; tail: boolean }): string {
  const parts: string[] = []
  if (withheld.writeback) parts.push('declared result writeback not applied')
  if (withheld.tail) parts.push('remaining actions not run')
  const what = parts.length > 0 ? parts.join(', ') : 'nothing was pending to write back or run'
  return `${BRIDGE_SHEET_DELETED_MESSAGE} (approval outcome: ${approvalOutcomeLabel(outcome)}; ${what})`
}

function hasRetryableFwbFailure(execution: AutomationExecution): boolean {
  return execution.steps.some((step) => {
    if (step.actionType !== FWB_ACTION_TYPE || step.status !== 'failed') return false
    const error = typeof step.error === 'string' ? step.error : ''
    // `fwb_rejected:*` is the closed deterministic-refusal namespace (config, authority, frozen
    // source identity, or absent source row). Retrying the same immutable completion event cannot
    // change it; only an operator edit/new event can. Infrastructure failures use the separate
    // `fwb_execution_failed` value and remain reclaimable.
    if (error.startsWith('fwb_rejected:') || error.startsWith('write_approval_form_values requires')) return false
    // The owner of the rule left: as definite. One who could not be looked up is asked for again.
    if (error === RULE_OWNER_NOT_IN_ORGANIZATION_MESSAGE) return false
    // Infrastructure/transaction failures remain retryable. The durable event-fires lease must not
    // be marked done until a later execution succeeds.
    return true
  })
}
// ── A-2a approval.task_created trigger (one-tap lock #3594 implementation decision, owner-ratified
// 2026-07-05). Same dedicated template-keyed dispatch as approval.completed: routed by REQUIRED
// trigger_config.templateId; record-less; v1 allows ONLY non-record-targeting side effects (no record
// writes / start_approval / delete_record), so no automation loop can form through pending events.
const APPROVAL_TASK_CREATED_TRIGGER = 'approval.task_created'
// A-2b: the card action joins the notification family HERE ONLY — it is meaningless (and rejected)
// on every other trigger because its recipient comes from the pending-task event.
const APPROVAL_CARD_ACTION_TYPE = 'send_dingtalk_approval_card'
const APPROVAL_TASK_CREATED_ALLOWED_ACTION_TYPES: ReadonlySet<string> = new Set([
  ...APPROVAL_COMPLETED_SIDE_EFFECT_ACTION_TYPES,
  APPROVAL_CARD_ACTION_TYPE,
])

/** A-2b placement gate: send_dingtalk_approval_card only mounts on approval.task_created rules. */
function validateApprovalCardActionPlacement(
  triggerType: string,
  actionType: string,
  nestedActions: AutomationAction[],
): string | null {
  if (triggerType === APPROVAL_TASK_CREATED_TRIGGER) return null
  const usesCard = actionType === APPROVAL_CARD_ACTION_TYPE
    || nestedActions.some((action) => action.type === APPROVAL_CARD_ACTION_TYPE)
  if (usesCard) {
    return 'send_dingtalk_approval_card is only allowed on approval.task_created rules (its recipient comes from the pending-task event)'
  }
  return null
}

const APPROVAL_TEMPLATE_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** Q6: outcomes filter — omitted/invalid persisted config degrades to approved-only (fail-closed default). */
function approvalCompletedConfiguredOutcomes(triggerConfig: Record<string, unknown>): Set<string> {
  const raw = triggerConfig?.outcomes
  if (!Array.isArray(raw)) return new Set(['approved'])
  const valid = raw.filter((entry): entry is string => typeof entry === 'string' && APPROVAL_COMPLETED_OUTCOMES.has(entry))
  return valid.length > 0 ? new Set(valid) : new Set(['approved'])
}

const LEGACY_ACTION_TYPES = [
  'notify',
  'update_field',
] as const

const VALID_ACTION_TYPES = new Set<string>([
  ...LEGACY_ACTION_TYPES,
  ...ALL_ACTION_TYPES,
])
const CANONICAL_ACTION_TYPES = new Set<string>(ALL_ACTION_TYPES)

/**
 * F9 legacy alias normalization. `notify` / `update_field` are v0 action types: the save layer and the
 * DB CHECK still accept them, but the executor dispatch has NO case for either — they fall through to
 * `default` and fail with `Unknown action type: notify` on EVERY trigger (automation-executor.ts).
 *
 * Fold them onto the canonical actions instead:
 *   notify       -> send_notification { userIds: existing ?? [], message }
 *   update_field -> update_record     { fields: { [fieldId]: value } }
 *
 * `update_field` WITHOUT a usable fieldId is deliberately left untouched: guessing a target field is
 * worse than the explicit failure. Empty `userIds` is likewise NOT defaulted to the rule creator — it
 * stays an explicit, actionable failure (same call as the button route's NO_RECIPIENTS).
 */
export function normalizeLegacyActionPair(
  actionType: string,
  actionConfig: Record<string, unknown> | null | undefined,
): { actionType: string; actionConfig: Record<string, unknown>; changed: boolean } {
  const config = (actionConfig ?? {}) as Record<string, unknown>
  // A config that is not a plain object (e.g. an unparsed JSON string from a hand-edited row) is left
  // VERBATIM: renaming the action while dropping its configuration would lose the author's intent.
  if (!isRecord(config)) return { actionType, actionConfig: config, changed: false }
  if (actionType === 'notify') {
    const userIds = Array.isArray(config.userIds)
      ? config.userIds.filter((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
      : []
    return { actionType: 'send_notification', actionConfig: { ...config, userIds }, changed: true }
  }
  if (actionType === 'update_field') {
    const fieldId = typeof config.fieldId === 'string' ? config.fieldId.trim() : ''
    if (!fieldId) return { actionType, actionConfig: config, changed: false }
    const existingFields = isRecord(config.fields) ? config.fields : {}
    return {
      actionType: 'update_record',
      actionConfig: { ...config, fields: { ...existingFields, [fieldId]: config.value ?? null } },
      changed: true,
    }
  }
  return { actionType, actionConfig: config, changed: false }
}

/** F9: the AutomationAction-shaped wrapper of normalizeLegacyActionPair (executor read path). */
function normalizeLegacyAction(action: AutomationAction): AutomationAction {
  const normalized = normalizeLegacyActionPair(
    action?.type as string,
    action?.config as Record<string, unknown> | null,
  )
  if (!normalized.changed) return action
  return { ...action, type: normalized.actionType as AutomationAction['type'], config: normalized.actionConfig }
}

const SAFE_BRANCH_KEY = /^[A-Za-z0-9_-]{1,64}$/
const PARALLEL_BRANCH_ACTION_TYPES = new Set(['update_record', 'send_notification'])
const MAX_PARALLEL_BRANCHES = 10
const MAX_PARALLEL_BRANCH_ACTIONS = 20
const RESULT_WRITEBACK_FIELDS = ['statusField', 'approverField', 'completedAtField'] as const
type ResultWritebackField = typeof RESULT_WRITEBACK_FIELDS[number]
// T3-5: optional cross-base target on a resultWriteback — a LITERAL triple (no expression templating).
// When any is set the save gate requires all three; runtime routes the backwrite to the target record.
const RESULT_WRITEBACK_TARGET_KEYS = ['targetBaseId', 'targetSheetId', 'targetRecordId'] as const
// #5742: the four terminal approval outcomes a backwrite can carry. They are the ONLY legal keys of the
// optional `resultWriteback.outcomeValues` declared mapping (outcome → the literal value written into the
// status field), so a Chinese single-select does not have to grow an option literally named 'approved'.
const RESULT_WRITEBACK_OUTCOMES = ['approved', 'rejected', 'revoked', 'cancelled'] as const
export type ResultWritebackOutcome = typeof RESULT_WRITEBACK_OUTCOMES[number]
const TEXT_RESULT_WRITEBACK_TYPES = new Set(['string', 'longText'])
const STATUS_RESULT_WRITEBACK_TYPES = new Set([...TEXT_RESULT_WRITEBACK_TYPES, 'select'])
const COMPLETED_AT_RESULT_WRITEBACK_TYPES = new Set([...TEXT_RESULT_WRITEBACK_TYPES, 'dateTime'])

// A6-1 opt-in (#2130 runtime): a rule may persist one C1 WorkflowJob row per action.
// `null`/`'legacy'` both mean the legacy fire-and-forget path (no job rows); only
// `'workflow_job_v1'` switches on persistence (executor gate: `persistJobs === 'workflow_job_v1'`).
const VALID_EXECUTION_MODES = new Set(['legacy', 'workflow_job_v1'])

/**
 * Validate the A6-1 `execution_mode` opt-in flag. Lives in the service (not the route
 * parser) because `createRule`/`updateRule` are the unbypassable persistence boundary —
 * a direct service caller must not be able to write a junk mode. `undefined`/`null` →
 * `null` (off); a recognized string passes through; anything else is rejected so the
 * caller never silently falls back to a default. Throws `AutomationRuleValidationError`.
 */
function normalizeExecutionMode(value: unknown): string | null {
  if (value === undefined || value === null) return null
  if (typeof value === 'string' && VALID_EXECUTION_MODES.has(value)) return value
  throw new AutomationRuleValidationError(`Invalid execution_mode: ${String(value)}`)
}

function normalizeStringList(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter(Boolean)
}

function validateSendEmailConfig(config: Record<string, unknown>): string | null {
  const recipients = normalizeStringList(config.recipients)
  const subjectTemplate = typeof config.subjectTemplate === 'string' ? config.subjectTemplate.trim() : ''
  const bodyTemplate = typeof config.bodyTemplate === 'string' ? config.bodyTemplate.trim() : ''
  if (!recipients.length) return 'send_email requires at least one recipient'
  if (!subjectTemplate) return 'send_email subjectTemplate is required'
  if (!bodyTemplate) return 'send_email bodyTemplate is required'
  return null
}

function validateSendEmailActionConfigs(
  actionType: string,
  actionConfig: Record<string, unknown>,
  actions: AutomationAction[] | null | undefined,
): string | null {
  if (actionType === 'send_email') {
    const error = validateSendEmailConfig(actionConfig)
    if (error) return error
  }
  for (const action of actions ?? []) {
    if (action.type !== 'send_email') continue
    const error = validateSendEmailConfig(action.config)
    if (error) return error
  }
  return null
}

// Both action representations are validated together before stamping. A client
// cannot nominate a different creator or supply a stale publication as authority.
async function pinMergedApproval(
  query: AutomationQueryFn, sheetId: string, creator: string | null | undefined, editor: string | null | undefined,
  config: Record<string, unknown>, actions: AutomationAction[] | null | undefined, reselect: boolean,
) {
  if (!creator || creator !== editor) throw new AutomationRuleValidationError('请由规则创建人设置或启用合并审批。')
  const parsed = parseMergeApproval(config)
  if (typeof parsed === 'string') throw new AutomationRuleValidationError(parsed)
  const { readBatchApprovalChoice } = await import('./automation-batch-approval')
  try {
    const { pin } = await readBatchApprovalChoice(query, sheetId, creator, parsed.templateId)
    // A full PATCH echoing a saved config is not consent to follow a new
    // publication. Explicit selection sends only mergeRows, without an old pin.
    const configs = [config, ...(actions ?? []).map(action => action.config)]
    if (configs.some(item => (!reselect || Object.hasOwn(item, 'batchApprovalPin')) && item.batchApprovalPin !== pin)) {
      throw new AutomationRuleValidationError('批量下推流程或发布版本已变化，请重新选择流程。')
    }
    return {
      actionConfig: { ...config, batchApprovalPin: pin },
      actions: actions?.map(action => ({ ...action, config: { ...action.config, batchApprovalPin: pin } })) ?? null,
    }
  } catch (error) {
    if (error instanceof BatchPushError) throw new AutomationRuleValidationError(error.message)
    throw error
  }
}

export function validateStartApprovalConfig(config: Record<string, unknown>, path: string): string | null {
  if (Object.hasOwn(config, 'mergeRows')) {
    const parsed = parseMergeApproval(config)
    return typeof parsed === 'string' ? parsed : null
  }
  const templateId = typeof config.templateId === 'string' ? config.templateId.trim() : ''
  if (!templateId) return `${path}.templateId is required`
  const mapping = isRecord(config.formDataMapping) ? config.formDataMapping : null
  if (!mapping || Object.keys(mapping).length === 0) return `${path}.formDataMapping is required`
  for (const [key, value] of Object.entries(mapping)) {
    if (!key.trim() || typeof value !== 'string' || value.trim().length === 0) {
      return `${path}.formDataMapping entries must be non-empty strings`
    }
  }
  if (config.requester !== undefined) {
    if (!isRecord(config.requester)) return `${path}.requester must be an object`
    const mode = config.requester.mode
    if (mode !== undefined && mode !== 'trigger_actor' && mode !== 'rule_creator') {
      return `${path}.requester.mode must be trigger_actor or rule_creator`
    }
  }
  // W7-1 approval-result backwrite: a DECLARED, FIXED outcome→field mapping. The admin picks WHICH
  // source field receives `outcome` / `approver` / `completedAt` — NOT a free template expression — so
  // the write path stays values-constrained: the approver/completedAt values come from the completion
  // EVENT only, and the status value comes from the event OR (since #5742) from the declared
  // `outcomeValues` LITERAL — which for a select must be one of that field's own options (save + fire-time
  // check), and for string/longText may be any declared literal. Never a template evaluated on record data.
  // Optional; ≥1 field if present. The mapping is part of the action config, so it is covered by the
  // resume-time action-fingerprint drift guard (cannot be swapped after the approval suspends).
  if (config.resultWriteback !== undefined) {
    if (!isRecord(config.resultWriteback)) return `${path}.resultWriteback must be an object`
    const onNonApproved = config.resultWriteback.onNonApproved
    if (onNonApproved !== undefined && typeof onNonApproved !== 'boolean') {
      return `${path}.resultWriteback.onNonApproved must be a boolean`
    }
    // #5742 outcomeValues: an OPTIONAL declared outcome→written-value mapping. Keys are restricted to the
    // four terminal outcomes (an unknown key is a typo that would silently never apply — reject it loudly);
    // each present value must be a non-empty string. An EMPTY object is allowed and means "absent" (the raw
    // outcome is written), which is exactly the pre-#5742 behaviour every saved rule already has.
    const outcomeValues = config.resultWriteback.outcomeValues
    if (outcomeValues !== undefined) {
      if (!isRecord(outcomeValues)) return `${path}.resultWriteback.outcomeValues must be an object`
      for (const key of Object.keys(outcomeValues)) {
        if (!(RESULT_WRITEBACK_OUTCOMES as readonly string[]).includes(key)) {
          return `${path}.resultWriteback.outcomeValues key ${key} is not one of ${RESULT_WRITEBACK_OUTCOMES.join('/')}`
        }
        const value = outcomeValues[key]
        if (typeof value !== 'string' || value.trim().length === 0) {
          return `${path}.resultWriteback.outcomeValues.${key} must be a non-empty string`
        }
      }
    }
    let mapped = 0
    for (const field of RESULT_WRITEBACK_FIELDS) {
      const value = config.resultWriteback[field]
      if (value === undefined) continue
      if (typeof value !== 'string' || value.trim().length === 0) return `${path}.resultWriteback.${field} must be a non-empty string`
      mapped += 1
    }
    if (mapped === 0) return `${path}.resultWriteback must map at least one of statusField/approverField/completedAtField`
    // #5742: the mapping ONLY applies to the status field (buildResultWritebackPatch reads it under
    // `if (statusField)`), so `outcomeValues` without a `statusField` is dead config that silently never
    // fires — reject it loudly. Checked AFTER the field loop so the more specific "must map at least one
    // of …" error still wins for a writeback that maps no field at all. `{}` stays legal (= absent).
    if (
      isRecord(outcomeValues)
      && Object.keys(outcomeValues).length > 0
      && resultWritebackFieldId(config.resultWriteback, 'statusField') === null
    ) {
      return `${path}.resultWriteback.outcomeValues requires ${path}.resultWriteback.statusField (the mapping only applies to the status field)`
    }
    // T3-5 cross-base target: an OPTIONAL literal triple. If ANY of the three target ids is present, require
    // the FULL triple as non-empty strings (Q4). No expression templating — literal ids only. Target
    // field-type/read validation AND the author's target-base write authority are DEFERRED to runtime (the
    // executor cross-base gate re-checks the TRIGGER actor's authority every run).
    const writeback = config.resultWriteback
    const anyTargetPresent = RESULT_WRITEBACK_TARGET_KEYS.some((key) => writeback[key] !== undefined)
    if (anyTargetPresent) {
      for (const key of RESULT_WRITEBACK_TARGET_KEYS) {
        const value = writeback[key]
        if (typeof value !== 'string' || value.trim().length === 0) {
          return `${path}.resultWriteback cross-base target requires ${RESULT_WRITEBACK_TARGET_KEYS.join(' + ')} (all non-empty) when any is set`
        }
      }
    }
  }
  return null
}

function validateStartApprovalActionConfigs(
  actionType: string,
  actionConfig: Record<string, unknown>,
  actions: AutomationAction[] | null | undefined,
): string | null {
  if (actionType === 'start_approval') {
    const error = validateStartApprovalConfig(actionConfig, 'actionConfig')
    if (error) return error
  }
  for (const [index, action] of (actions ?? []).entries()) {
    if (action.type !== 'start_approval') continue
    const error = validateStartApprovalConfig(action.config, `actions[${index}].config`)
    if (error) return error
  }
  return null
}

function parseConditionGroupInput(value: unknown): ConditionGroup {
  try {
    return normalizeConditionGroupInput(value)
  } catch (error) {
    if (error instanceof ConditionGroupValidationError) {
      throw new AutomationRuleValidationError(error.message)
    }
    throw error
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function resultWritebackFieldId(writeback: Record<string, unknown>, field: ResultWritebackField): string | null {
  const value = writeback[field]
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

/**
 * #5742 — the VALUE a backwrite writes into `statusField` for one terminal outcome.
 *
 * Pure. `resultWriteback.outcomeValues[outcome]` wins when it is a non-empty (trimmed) string; otherwise
 * the RAW outcome string is returned, which is byte-identical to the pre-#5742 behaviour — so every saved
 * rule without the mapping keeps writing 'approved'/'rejected'/'revoked'/'cancelled' exactly as before.
 *
 * The TRIMMED value is what gets written AND what the save/fire-time select-option check validates, so the
 * two can never disagree (a mapping of ' 已通过 ' is validated and written as '已通过').
 */
export function resolveWritebackStatusValue(writeback: Record<string, unknown>, outcome: string): string {
  const outcomeValues = writeback.outcomeValues
  if (!isRecord(outcomeValues)) return outcome
  const mapped = outcomeValues[outcome]
  if (typeof mapped !== 'string') return outcome
  const trimmed = mapped.trim()
  return trimmed.length > 0 ? trimmed : outcome
}

// T3-5: read one cross-base target id (trimmed non-empty string, else null).
function resultWritebackTargetId(
  writeback: Record<string, unknown>,
  key: typeof RESULT_WRITEBACK_TARGET_KEYS[number],
): string | null {
  const value = writeback[key]
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : null
}

// T3-5: does this resultWriteback opt into a cross-base target? (Any of the triple present as a non-empty
// string. The save gate has already enforced the FULL triple when any is set, so runtime can read all three.)
function isCrossBaseWriteback(writeback: Record<string, unknown>): boolean {
  return RESULT_WRITEBACK_TARGET_KEYS.some((key) => resultWritebackTargetId(writeback, key) !== null)
}

type RuleSettings = Pick<AutomationRule, 'trigger_config' | 'action_type' | 'action_config' | 'actions' | 'conditions'>

const TARGET_ACTIONS = new Set(['update_record', 'delete_record', 'lock_record'])

/** The record a step works on when it names one, and where the result of an approval is written. */
function targetReferences(type: string, config: Record<string, unknown>): TargetReference[] {
  const id = (from: Record<string, unknown>, key: string): string | undefined => {
    const value = from[key]
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
  }
  const of = (from: Record<string, unknown>, fieldIds: string[]): TargetReference =>
    ({ sheetId: id(from, 'targetSheetId'), baseId: id(from, 'targetBaseId'), recordId: id(from, 'targetRecordId'), fieldIds })
  const targets: TargetReference[] = []
  if (TARGET_ACTIONS.has(type) && id(config, 'targetRecordId')) targets.push(of(config, isRecord(config.fields) ? Object.keys(config.fields) : []))
  const { resultWriteback } = config
  if (type === 'start_approval' && isRecord(resultWriteback)) {
    targets.push(of(resultWriteback, RESULT_WRITEBACK_FIELDS.flatMap(field => id(resultWriteback, field) ?? [])))
  }
  return targets
}

/**
 * The people and member groups the DingTalk messages among these steps go to, each time they are named: another use of
 * somebody is a new one. The receivers of a notification are judged by assertNotificationRecipientsAtSave.
 */
function receiversOf(steps: ReadonlyArray<{ type: string; config?: unknown }>): { userIds: string[]; groupIds: string[] } {
  const configs = [...enumerateRuleActions(steps)].flatMap(({ action }) => (isRecord(action.config) ? [{ type: action.type, config: action.config }] : []))
  const ids = (value: unknown) => (Array.isArray(value) ? value.flatMap(id => referenceIds([id])) : [])
  return {
    userIds: configs.flatMap(({ type, config }) => (type === 'send_dingtalk_person_message' ? ids(config.userIds) : [])),
    groupIds: configs.flatMap(({ config }) => ids(config.memberGroupIds)),
  }
}

/**
 * Whom a run writes to, and whom the pair of a rule with a list of steps names. Such a pair does not run, and mostly repeats
 * the first step: whom it names is not written to once more, but it may not be anybody the rule could not name.
 */
function ruleReceivers({ action_type: type, action_config: config, actions }: RuleSettings) {
  const pair = receiversOf([{ type, config }])
  return actions?.length ? { run: receiversOf(actions), pair } : { run: pair, pair: { userIds: [], groupIds: [] } }
}

/** The leaves of a condition, however deep: a field and what it is compared with. */
function comparedValues(node: unknown): NamedValue[] {
  if (Array.isArray(node)) return node.flatMap(comparedValues)
  if (!isRecord(node)) return []
  if (node.conditions !== undefined) return comparedValues(node.conditions)
  return typeof node.fieldId === 'string' ? [{ fieldId: node.fieldId.trim(), value: node.value }] : []
}

/** What a rule names: the field and the approval template of its trigger, the fields it writes, the target sheets and bases,
 *  the records and columns there, the templates it starts, the DingTalk groups it writes to, the people of its messages, and
 *  the values it writes, waits for or compares with. */
function ruleReferences(rule: RuleSettings, actions: AutomationAction[]) {
  const trigger = isRecord(rule.trigger_config) ? rule.trigger_config : {}
  const fieldIds: unknown[] = [trigger.fieldId]
  const templateIds: unknown[] = [trigger.templateId]
  const targets: Record<string, unknown>[] = []
  const named: TargetReference[] = []
  const destinationIds: unknown[] = []
  const values: NamedValue[] = comparedValues([{ fieldId: trigger.fieldId, value: trigger.value }, rule.conditions])
  const pair = { type: rule.action_type, config: rule.action_config } as AutomationAction
  for (const { type, config } of [pair, ...actions].map(normalizeLegacyAction)) {
    if (!isRecord(config)) continue
    const cells = type === 'update_record' ? config.fields : type === 'create_record' ? config.data : undefined
    if (isRecord(cells)) {
      fieldIds.push(...Object.keys(cells))
      values.push(...Object.entries(cells).map(([fieldId, value]) => ({ fieldId, value })))
    }
    if (Array.isArray(config.branches)) values.push(...config.branches.flatMap(branch => (isRecord(branch) ? comparedValues(branch.conditions) : [])))
    named.push(...targetReferences(type, config))
    targets.push({ foreignSheetId: config.sheetId })
    for (const target of [config, config.resultWriteback]) {
      if (isRecord(target)) targets.push({ foreignSheetId: target.targetSheetId, foreignBaseId: target.targetBaseId })
    }
    if (type === 'start_approval') templateIds.push(config.templateId)
    destinationIds.push(config.destinationId, ...(Array.isArray(config.destinationIds) ? config.destinationIds : []))
  }
  return {
    settings: { fieldIds, targets },
    targets: named,
    values,
    templateIds: referenceIds(templateIds),
    receivers: ruleReceivers(rule),
    destinationIds: referenceIds(destinationIds),
  }
}

/** The receivers a run writes to more often than before, and those the pair names although no step does and nothing did before. */
function newReceivers(now: ReturnType<typeof ruleReceivers>, before: ReturnType<typeof ruleReceivers> | undefined, kind: 'userIds' | 'groupIds'): string[] {
  const left = [...before?.run[kind] ?? []]
  const added = now.run[kind].filter(id => {
    const at = left.indexOf(id)
    if (at >= 0) left.splice(at, 1)
    return at < 0
  })
  const known = new Set([...now.run[kind], ...before?.run[kind] ?? [], ...before?.pair[kind] ?? []])
  return [...added, ...now.pair[kind].filter(id => !known.has(id))]
}

/** The receivers the rule had before and has still: they may have left or be gone, but were never another organization's. */
function receiversHad(now: ReturnType<typeof ruleReceivers>, before: ReturnType<typeof ruleReceivers> | undefined, kind: 'userIds' | 'groupIds'): string[] {
  const had = new Set([...before?.run[kind] ?? [], ...before?.pair[kind] ?? []])
  return [...now.run[kind], ...now.pair[kind]].filter(id => had.has(id))
}

// Check the stored pair and every flattened action before any target-specific refusal. What `before`, the stored rule,
// named may be gone. Its people and groups may stay where they are, for a run skips those who left; named once more, or in
// a rule that is switched on again, they have to be there.
async function assertRuleReferences(
  query: AutomationQueryFn, sheetId: string, rule: RuleSettings, actions: AutomationAction[],
  { before, switchedOn = false }: { before?: AutomationRule; switchedOn?: boolean } = {},
): Promise<void> {
  if (!isMultiOrgStrict()) return
  const { settings, targets, values, templateIds, receivers, destinationIds } = ruleReferences(rule, actions)
  const stored = before && ruleReferences(before, collectNestedAutomationActions(
    before.action_type, before.action_config ?? {}, before.actions ?? null, before.execution_mode ?? null,
  ))
  await assertConfigReferences(query, sheetId, settings, stored?.settings)
  await assertTargetReferences(query, sheetId, targets, stored?.targets)
  await assertNamedValues(query, sheetId, values, stored?.values)
  const kept = switchedOn ? undefined : stored?.receivers
  await assertPrincipals(query, { sheetId }, { userIds: newReceivers(receivers, kept, 'userIds'), groupIds: newReceivers(receivers, kept, 'groupIds') })
  const had = { userIds: receiversHad(receivers, kept, 'userIds'), groupIds: receiversHad(receivers, kept, 'groupIds') }
  await assertPrincipals(query, { sheetId }, had, had)
  await assertGroupDestinationReferences(query, { sheetId }, destinationIds, stored?.destinationIds)
  for (const id of templateIds) {
    if (!await approvalTemplateInSheetOrg(query, id, sheetId, stored?.templateIds.includes(id))) throw new CrossOrgReferenceError()
  }
}

/** S3 fix round 2 (F2): the rule-save refusal sentence (values-free: a fixed code + sentence, no id). */
export const STOCK_PREP_OVERVIEW_RESULT_WRITEBACK_SAVE_REFUSAL =
  `${STOCK_PREP_OVERVIEW_READ_ONLY_CODE}: an approval result write-back cannot target the read-only stock-preparation project overview`

/**
 * S3 fix round 2 (F2; register R-37) — RULE SAVE refuses a `start_approval.resultWriteback` whose literal
 * cross-base `targetSheetId` is the stock-preparation project overview. The cross-base target's fields and
 * authority are otherwise DEFERRED to run time (T3-5 / Q4), and the run-time refusal lives in the executor's
 * cross-base write gate (`evaluateCrossBaseWriteGate`) and in `applyResultWritebackPatch`; this makes the
 * misconfiguration fail where the author can still fix it. Top level and every collected action (the same
 * flattening the other save validators read). Ids outside the derived-id shape cannot be an overview: no
 * statement. Called by createRule AND updateRule (any action-shaped edit).
 */
export async function validateStockPrepOverviewResultWritebackTargets(
  queryFn: StockPreparationOverviewQueryFn,
  actionType: string,
  actionConfig: Record<string, unknown> | null | undefined,
  actions: AutomationAction[] | null | undefined,
  /** The sheet the rule is saved on. Its route has already checked it against the session. */
  ruleSheetId?: string,
): Promise<string | null> {
  const candidates: string[] = []
  const collect = (type: string, config: unknown) => {
    if (type !== 'start_approval' || !isRecord(config) || !isRecord(config.resultWriteback)) return
    const targetSheetId = resultWritebackTargetId(config.resultWriteback, 'targetSheetId')
    if (isStockPreparationOverviewSheetIdCandidate(targetSheetId)) candidates.push(targetSheetId)
  }
  collect(actionType, actionConfig)
  for (const action of actions ?? []) collect(action.type, action.config)
  if (candidates.length === 0) return null
  let visible = candidates
  if (isMultiOrgStrict()) {
    const scope = ruleSheetId ? await actingForSheet(queryFn, ruleSheetId) : {}
    visible = [...await sheetsInsideFence(queryFn, candidates, scope)]
  }
  const overviews = await loadStockPreparationOverviewSheetIds(queryFn, visible)
  return overviews.size > 0 ? STOCK_PREP_OVERVIEW_RESULT_WRITEBACK_SAVE_REFUSAL : null
}

// W7-1 gate, shared by the writeback itself and by the deleted-sheet refusal reason (so the reason's
// "writeback not applied" can never disagree with whether a writeback would have been attempted): the
// declared `resultWriteback`, or null when this bridge + outcome would not write back at all. The approved
// branch writes whenever configured; a non-approved outcome needs the explicit `onNonApproved` opt-in.
function declaredApprovalResultWriteback(
  bridge: Pick<AutomationApprovalBridgeRow, 'recordId' | 'sheetId'>,
  startApprovalConfig: Record<string, unknown>,
  outcome: string,
): Record<string, unknown> | null {
  const writeback = isRecord(startApprovalConfig.resultWriteback) ? startApprovalConfig.resultWriteback : null
  if (!writeback || !bridge.recordId || !bridge.sheetId) return null
  if (outcome !== 'approved' && writeback.onNonApproved !== true) return null
  return writeback
}

// Discriminated result of a backwrite: same-base returns the `patch` (merged into the resume tail context);
// cross-base returns only the target triple (its patch is NOT merged into the tail — §3.3); same-base-missing
// (客户反馈 2026-09-24 #3 final review F3) = a CONFIGURED same-base writeback found its record gone (lock-check
// SELECT saw no row, or the UPDATE affected 0 rows) and wrote nothing — surfaced as a values-free marker.
type ApprovalBackwriteOutcome =
  | { kind: 'same-base'; patch: Record<string, unknown> }
  | { kind: 'same-base-missing' }
  | { kind: 'cross-base'; target: { targetBaseId: string; targetSheetId: string; targetRecordId: string } }

// The backwrite patch: DECLARED fixed field→value mapping. approver = the approval actor and completedAt =
// the event time come from the completion EVENT only (never the trigger actor); status = the RESOLVED
// outcome value (#5742: the declared `outcomeValues` literal when present, else the raw outcome).
// Exported for unit coverage: this is the single line where the mapping becomes user-visible, so it needs
// its own test rather than leaning on the shared resolver's cases.
export function buildResultWritebackPatch(
  writeback: Record<string, unknown>,
  event: ApprovalCompletionEventV1,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {}
  const statusField = resultWritebackFieldId(writeback, 'statusField')
  const approverField = resultWritebackFieldId(writeback, 'approverField')
  const completedAtField = resultWritebackFieldId(writeback, 'completedAtField')
  if (statusField) patch[statusField] = resolveWritebackStatusValue(writeback, event.transition.toStatus)
  if (approverField) patch[approverField] = event.actor?.id ?? null
  if (completedAtField) patch[completedAtField] = event.occurredAt
  return patch
}

// T3-5: the EFFECTIVE actor for a cross-base backwrite is the TRIGGER actor stamped on the stored trigger
// event (NOT the resume/request actor). Trimmed non-empty string, else null → fail-closed at the gate.
function readTriggerActorId(triggerEvent: unknown): string | null {
  if (!triggerEvent || typeof triggerEvent !== 'object' || Array.isArray(triggerEvent)) return null
  const value = (triggerEvent as Record<string, unknown>).actorId
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null
}

type ResultWritebackTargetField = {
  id: string
  type: string
  property?: Record<string, unknown>
}

function normalizeFieldProperty(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) return value
  if (typeof value === 'string') {
    try {
      const parsed = JSON.parse(value) as unknown
      return isRecord(parsed) ? parsed : undefined
    } catch {
      return undefined
    }
  }
  return undefined
}

export function resultWritebackFieldTypeError(
  field: ResultWritebackField,
  target: ResultWritebackTargetField,
  outcome: string,
  // #5742: the whole writeback, so the select-option check validates the RESOLVED value (outcomeValues
  // mapping applied) instead of the raw outcome literal. Defaults to an empty mapping = raw outcome.
  writeback: Record<string, unknown> = {},
): string | null {
  if (field === 'statusField') {
    if (!STATUS_RESULT_WRITEBACK_TYPES.has(target.type)) {
      return `resultWriteback.statusField target ${target.id} must be string/longText/select, got ${target.type}`
    }
    if (target.type === 'select') {
      const resolved = resolveWritebackStatusValue(writeback, outcome)
      const options = new Set((extractSelectOptions(target.property) ?? []).map((option) => option.value))
      if (!options.has(resolved)) {
        return `resultWriteback.statusField select ${target.id} does not include option '${resolved}' (for outcome ${outcome})`
      }
    }
    return null
  }
  if (field === 'approverField') {
    if (!TEXT_RESULT_WRITEBACK_TYPES.has(target.type)) {
      // Native person fields store userId[], while W7-1 writes a single actor id string. Keep this
      // closed until the writer intentionally emits person-shaped values and reuses the member guard.
      return `resultWriteback.approverField target ${target.id} must be string/longText, got ${target.type}`
    }
    return null
  }
  if (!COMPLETED_AT_RESULT_WRITEBACK_TYPES.has(target.type)) {
    return `resultWriteback.completedAtField target ${target.id} must be string/longText/dateTime, got ${target.type}`
  }
  return null
}

/**
 * ②b cross-base write SHAPE validation at rule-save time (fail-closed before any run). This validates
 * ADDRESSING SHAPE only — the actual base-write AUTHORITY + claim==truth are re-checked per run in the
 * executor write-gate (`evaluateCrossBaseWrite`). When a record-mutating action declares a non-empty
 * `targetBaseId` (opting into cross-base):
 *  - `update_record` / `delete_record` / `lock_record` MUST also carry a non-empty `targetSheetId`
 *    AND `targetRecordId` (the trigger record is not in the target base, so the mutation has no
 *    record to address otherwise — §2.4).
 *  - `create_record` needs nothing more (its `sheetId` is the target sheet).
 * A malformed cross-base config → rejected at save. (Same-base actions — no `targetBaseId` — pass.)
 */
function validateCrossBaseWriteConfig(config: Record<string, unknown>, actionType: string, path: string): string | null {
  if (!['update_record', 'delete_record', 'lock_record'].includes(actionType)) return null
  const targetBaseId = typeof config.targetBaseId === 'string' ? config.targetBaseId.trim() : ''
  if (!targetBaseId) return null // same-base (or no opt-in) — nothing to validate
  const targetSheetId = typeof config.targetSheetId === 'string' ? config.targetSheetId.trim() : ''
  const targetRecordId = typeof config.targetRecordId === 'string' ? config.targetRecordId.trim() : ''
  if (!targetSheetId || !targetRecordId) {
    return `${path}: cross-base ${actionType} requires targetSheetId and targetRecordId when targetBaseId is set`
  }
  return null
}

function validateCrossBaseWriteActionConfigs(
  actionType: string,
  actionConfig: Record<string, unknown>,
  actions: AutomationAction[] | null | undefined,
): string | null {
  const topLevel = validateCrossBaseWriteConfig(actionConfig, actionType, 'actionConfig')
  if (topLevel) return topLevel
  for (const [index, action] of (actions ?? []).entries()) {
    const error = validateCrossBaseWriteConfig(action.config, action.type, `actions[${index}].config`)
    if (error) return error
  }
  return null
}

const RECORD_DELETED_TRIGGER = 'record.deleted'

/**
 * The record-mutating actions whose SAME-BASE form addresses the TRIGGER record (automation-executor.ts:
 * `effectiveRecordId = context.recordId` unless the cross-base gate fires). `update_field` is the v0 alias
 * of `update_record` (normalizeLegacyActionPair) and is listed so a raw legacy payload cannot slip past.
 */
const TRIGGER_RECORD_MUTATING_ACTION_TYPES = new Set<string>(['update_record', 'delete_record', 'lock_record', 'update_field'])

/**
 * Does this action STRUCTURALLY resolve to the TRIGGER record at run time? Mirrors the executor's
 * addressing: without a COMPLETE explicit triple (`targetBaseId` + `targetSheetId` + `targetRecordId`) the
 * write falls back to `context.recordId`. (An INCOMPLETE triple is refused earlier by
 * validateCrossBaseWriteConfig with its own, more specific message.) A complete triple is only NECESSARY for
 * retargeting, not sufficient: if the gate resolves it as same-base the executor still writes the trigger
 * record — that half needs the database and lives in validateDeletedTriggerSelfMutationTargets.
 */
function actionTargetsTriggerRecord(actionType: string, config: Record<string, unknown> | null | undefined): boolean {
  if (!TRIGGER_RECORD_MUTATING_ACTION_TYPES.has(actionType)) return false
  const text = (key: string): string => (typeof config?.[key] === 'string' ? (config[key] as string).trim() : '')
  return !(text('targetBaseId') && text('targetSheetId') && text('targetRecordId'))
}

/**
 * 客户反馈 2026-09-24 #3 — refuse "record.deleted + same-base update_record / delete_record / lock_record of
 * the trigger record" at SAVE, top level and nested (condition_branch / parallel_branch sub-actions —
 * `nestedActions` is the collectNestedAutomationActions flattening). Returns the fixed message or null.
 * Deliberately NOT applied to an on/off switch (disable-only, and enable-only since #6155), a name-only or
 * conditions-only edit, or to deleteRule: an operator must always be able to turn such a rule off and back
 * on (setRuleEnabled routes through updateRule) — see the updateRule gate for the exact input shapes that
 * run this check.
 */
export function validateDeletedTriggerSelfMutation(
  triggerType: string,
  actionType: string,
  actionConfig: Record<string, unknown> | null | undefined,
  nestedActions: AutomationAction[] | null | undefined,
): string | null {
  if (triggerType !== RECORD_DELETED_TRIGGER) return null
  if (actionTargetsTriggerRecord(actionType, actionConfig)) return DELETED_TRIGGER_SELF_MUTATION_MESSAGE
  for (const action of nestedActions ?? []) {
    if (actionTargetsTriggerRecord(action.type, action.config)) return DELETED_TRIGGER_SELF_MUTATION_MESSAGE
  }
  return null
}

/**
 * The addressing verdict of the executor's cross-base write gate, injected so this module never re-derives
 * it: `AutomationExecutor.resolveCrossBaseWriteTarget` bound to the service's `queryFn`.
 */
export type CrossBaseWriteTargetResolver = (
  triggerSheetId: string,
  targetSheetId: string,
  declaredTargetBaseId: string | undefined,
) => Promise<CrossBaseWriteTarget>

/**
 * 客户反馈 2026-09-24 #3, final review F4 — the half of the save gate that needs the database. A COMPLETE
 * triple (`targetBaseId` + `targetSheetId` + `targetRecordId`) passes the structural check in
 * {@link validateDeletedTriggerSelfMutation}, but at run time the executor only retargets when its
 * cross-base gate says `crossBase`. When the target sheet resolves to the rule's OWN base (for example
 * `targetBaseId` equal to the rule sheet's base), the gate answers same-base and update / delete / lock
 * address `context.recordId`: the deleted trigger record again. So each complete triple on a
 * trigger-record-mutating action is resolved with the gate's own addressing verdict (`resolveTarget`,
 * never a local copy) against the rule's sheet, with the SAME raw inputs the executor passes
 * (`config.targetSheetId`, `config.targetBaseId` if a string). A same-base verdict is refused with the same
 * message. A cross-base or unresolvable verdict is left alone: at run time it either retargets or fails
 * closed, and neither touches the trigger record. Top level and nested, like the structural check.
 */
export async function validateDeletedTriggerSelfMutationTargets(
  ruleSheetId: string,
  triggerType: string,
  actionType: string,
  actionConfig: Record<string, unknown> | null | undefined,
  nestedActions: AutomationAction[] | null | undefined,
  resolveTarget: CrossBaseWriteTargetResolver,
): Promise<string | null> {
  if (triggerType !== RECORD_DELETED_TRIGGER) return null
  const candidates: Array<{ type: string; config: Record<string, unknown> | null | undefined }> = [
    { type: actionType, config: actionConfig },
    ...(nestedActions ?? []).map((action) => ({ type: action.type, config: action.config })),
  ]
  for (const { type, config } of candidates) {
    // Only the shape the structural check lets through: a mutating action WITH a complete triple.
    if (!TRIGGER_RECORD_MUTATING_ACTION_TYPES.has(type) || actionTargetsTriggerRecord(type, config)) continue
    const targetSheetId = config?.targetSheetId as string
    const declaredTargetBaseId = typeof config?.targetBaseId === 'string' ? config.targetBaseId : undefined
    const target = await resolveTarget(ruleSheetId, targetSheetId, declaredTargetBaseId)
    if (!target.crossBase) return DELETED_TRIGGER_SELF_MUTATION_MESSAGE
  }
  return null
}

function validateActionObject(action: unknown, path: string): AutomationAction {
  if (!isRecord(action)) {
    throw new AutomationRuleValidationError(`${path} must be an object`)
  }
  if (typeof action.type !== 'string' || !CANONICAL_ACTION_TYPES.has(action.type)) {
    throw new AutomationRuleValidationError(`${path}.type is invalid`)
  }
  const config = isRecord(action.config) ? action.config : {}
  return { type: action.type as AutomationAction['type'], config }
}

function readBranchActions(value: unknown, path: string): AutomationAction[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) {
    throw new AutomationRuleValidationError(`${path} must be an array`)
  }
  const actions = value.map((action, index) => validateActionObject(action, `${path}[${index}]`))
  if (actions.some(action => action.type === 'start_approval' && Object.hasOwn(action.config, 'mergeRows'))) {
    throw new AutomationRuleValidationError('合并审批必须是规则中唯一的动作，不能放在分支中。')
  }
  return actions
}

function validateConditionBranchConfig(config: unknown, path: string): AutomationAction[] {
  if (!isRecord(config)) {
    throw new AutomationRuleValidationError(`${path} must be an object`)
  }
  if (!Array.isArray(config.branches) || config.branches.length === 0) {
    throw new AutomationRuleValidationError(`${path}.branches must be a non-empty array`)
  }

  const seen = new Set<string>()
  const nestedActions: AutomationAction[] = []
  for (const [index, branch] of config.branches.entries()) {
    const branchPath = `${path}.branches[${index}]`
    if (!isRecord(branch)) {
      throw new AutomationRuleValidationError(`${branchPath} must be an object`)
    }
    if (typeof branch.key !== 'string' || !SAFE_BRANCH_KEY.test(branch.key)) {
      throw new AutomationRuleValidationError(`${branchPath}.key must be a safe non-empty string`)
    }
    if (seen.has(branch.key)) {
      throw new AutomationRuleValidationError(`${branchPath}.key must be unique`)
    }
    seen.add(branch.key)
    parseConditionGroupInput(branch.conditions)
    const actions = readBranchActions(branch.actions, `${branchPath}.actions`)
    for (const nested of actions) {
      if (nested.type === 'condition_branch') {
        throw new AutomationRuleValidationError(`${branchPath}.actions cannot contain nested condition_branch in A6-3-1`)
      }
      if (nested.type === 'parallel_branch') {
        throw new AutomationRuleValidationError(`${branchPath}.actions cannot contain parallel_branch until a later nested-DAG slice`)
      }
      // A6-3-3: branch-local wait_for_callback is allowed — condition_branch already forces
      // workflow_job_v1 at the rule level, so the wait is only reachable in an opted-in rule.
      if (nested.type === 'start_approval') {
        throw new AutomationRuleValidationError(`${branchPath}.actions cannot contain start_approval (branch-local start_approval is not yet supported)`)
      }
    }
    nestedActions.push(...actions)
  }

  if (config.defaultBranch !== undefined && config.defaultBranch !== null) {
    const defaultPath = `${path}.defaultBranch`
    if (!isRecord(config.defaultBranch)) {
      throw new AutomationRuleValidationError(`${defaultPath} must be an object`)
    }
    if (typeof config.defaultBranch.key !== 'string' || !SAFE_BRANCH_KEY.test(config.defaultBranch.key)) {
      throw new AutomationRuleValidationError(`${defaultPath}.key must be a safe non-empty string`)
    }
    if (seen.has(config.defaultBranch.key)) {
      throw new AutomationRuleValidationError(`${defaultPath}.key must be unique`)
    }
    const actions = readBranchActions(config.defaultBranch.actions, `${defaultPath}.actions`)
    for (const nested of actions) {
      if (nested.type === 'condition_branch') {
        throw new AutomationRuleValidationError(`${defaultPath}.actions cannot contain nested condition_branch in A6-3-1`)
      }
      if (nested.type === 'parallel_branch') {
        throw new AutomationRuleValidationError(`${defaultPath}.actions cannot contain parallel_branch until a later nested-DAG slice`)
      }
      // A6-3-3: branch-local wait_for_callback is allowed (see branches loop above).
      if (nested.type === 'start_approval') {
        throw new AutomationRuleValidationError(`${defaultPath}.actions cannot contain start_approval (branch-local start_approval is not yet supported)`)
      }
    }
    nestedActions.push(...actions)
  }

  return nestedActions
}

function validateParallelBranchConfig(config: unknown, path: string): AutomationAction[] {
  if (!isRecord(config)) {
    throw new AutomationRuleValidationError(`${path} must be an object`)
  }
  if (config.joinMode !== 'all') {
    throw new AutomationRuleValidationError(`${path}.joinMode must be all`)
  }
  if (!Array.isArray(config.branches) || config.branches.length === 0) {
    throw new AutomationRuleValidationError(`${path}.branches must be a non-empty array`)
  }
  if (config.branches.length > MAX_PARALLEL_BRANCHES) {
    throw new AutomationRuleValidationError(`${path}.branches exceeds max ${MAX_PARALLEL_BRANCHES}`)
  }

  const seen = new Set<string>()
  const nestedActions: AutomationAction[] = []
  let totalActions = 0
  for (const [index, branch] of config.branches.entries()) {
    const branchPath = `${path}.branches[${index}]`
    if (!isRecord(branch)) {
      throw new AutomationRuleValidationError(`${branchPath} must be an object`)
    }
    if (typeof branch.key !== 'string' || !SAFE_BRANCH_KEY.test(branch.key)) {
      throw new AutomationRuleValidationError(`${branchPath}.key must be a safe non-empty string`)
    }
    if (seen.has(branch.key)) {
      throw new AutomationRuleValidationError(`${branchPath}.key must be unique`)
    }
    seen.add(branch.key)
    if (branch.label !== undefined && typeof branch.label !== 'string') {
      throw new AutomationRuleValidationError(`${branchPath}.label must be a string`)
    }

    const actions = readBranchActions(branch.actions, `${branchPath}.actions`)
    if (actions.length === 0) {
      throw new AutomationRuleValidationError(`${branchPath}.actions must be a non-empty array`)
    }
    totalActions += actions.length
    if (totalActions > MAX_PARALLEL_BRANCH_ACTIONS) {
      throw new AutomationRuleValidationError(`${path}.branches total actions exceeds max ${MAX_PARALLEL_BRANCH_ACTIONS}`)
    }
    for (const nested of actions) {
      if (!PARALLEL_BRANCH_ACTION_TYPES.has(nested.type)) {
        throw new AutomationRuleValidationError(`${branchPath}.actions cannot contain ${nested.type} in A6-3-4`)
      }
    }
    nestedActions.push(...actions)
  }

  return nestedActions
}

function collectNestedAutomationActions(
  actionType: string,
  actionConfig: Record<string, unknown>,
  actions: AutomationAction[] | null | undefined,
  executionMode: string | null,
): AutomationAction[] {
  const collected: AutomationAction[] = []
  const requiresWorkflowJobMode = actionType === 'condition_branch'
    || actionType === 'start_approval'
    || actionType === 'parallel_branch'

  if (actionType === 'condition_branch') {
    collected.push(...validateConditionBranchConfig(actionConfig, 'actionConfig'))
  }
  if (actionType === 'parallel_branch') {
    collected.push(...validateParallelBranchConfig(actionConfig, 'actionConfig'))
  }

  for (const [index, action] of (actions ?? []).entries()) {
    const current = validateActionObject(action, `actions[${index}]`)
    if (current.type === 'condition_branch') {
      collected.push(...validateConditionBranchConfig(current.config, `actions[${index}].config`))
    }
    if (current.type === 'parallel_branch') {
      collected.push(...validateParallelBranchConfig(current.config, `actions[${index}].config`))
    }
    collected.push(current)
  }

  const hasWorkflowAction = requiresWorkflowJobMode
    || collected.some((action) => (
      action.type === 'condition_branch'
      || action.type === 'start_approval'
      || action.type === 'parallel_branch'
    ))
  if ((actionType === 'start_approval' && Object.hasOwn(actionConfig ?? {}, 'mergeRows'))
    || collected.some(action => action.type === 'start_approval' && Object.hasOwn(action.config, 'mergeRows'))) {
    if (collected.length > 1) throw new AutomationRuleValidationError('合并审批必须是规则中唯一的动作，不能搭配其他步骤。')
    if (executionMode !== 'workflow_job_v1') throw new AutomationRuleValidationError('合并审批需要工作流执行模式（workflow_job_v1）。')
  }
  if (hasWorkflowAction && executionMode !== 'workflow_job_v1') {
    throw new AutomationRuleValidationError('condition_branch/start_approval/parallel_branch requires execution_mode workflow_job_v1')
  }

  return collected
}

/**
 * F9c — SAVE-TIME `send_notification` recipient roster check.
 *
 * THE GAP: recipients are a free-text box in the editor (MetaAutomationRuleEditor.vue:461 top level,
 * :1283/:1317/:1362 branch sub-actions, :4329 parseUserIdsText) and the test run is contractually
 * zero-DB (automation-v1.test.ts pins `expect(deps.queryFn).not.toHaveBeenCalled()` in 14 places), so a
 * typo used to pass BOTH surfaces: dry run green, first LIVE fire fails the whole step (F9b), every
 * later action skipped. The preflight therefore goes where the rule is WRITTEN, next to the other
 * in-DB save gates (validateDingTalkAutomationLinks) — not into simulate.
 *
 * ROSTER WIDTH (stated exactly, no wider claim): `loadSheetMemberUserIdSet` (permission-service.ts:611)
 * → `listSheetPermissionCandidates` (:416) = ACTIVE users holding a GLOBAL multitable read/write grant.
 * It is "a selectable person on this platform", NOT "granted on THIS sheet" and NOT a tenant boundary.
 * That width is inherited ON PURPOSE from the execution path and the button route; narrowing it is a
 * three-surface change and is deliberately out of this slice.
 */
export const AUTOMATION_SAVE_ROSTER_UNAVAILABLE_ERROR =
  '通知接收人名册暂时读不到，规则未保存，请稍后重试（ROSTER_UNAVAILABLE）'

/** Cap on the ids echoed back, so a pasted 500-id list cannot turn one 400 into a wall of text. */
const MAX_LISTED_REJECTED_RECIPIENTS = 10

/**
 * F9c: the save-time refusal NAMES the offending ids, unlike the execution-time constant
 * (AUTOMATION_RECIPIENT_NOT_AUTHORIZED_ERROR), which stays values-free because the manager renders
 * step.error verbatim in a shared banner. Here the reader IS the rule author, who just typed those ids
 * and cannot fix the rule without knowing WHICH one is wrong. Response only — the LOG stays counts-only.
 */
export function automationSaveRecipientNotAuthorizedMessage(rejected: string[]): string {
  const shown = rejected.slice(0, MAX_LISTED_REJECTED_RECIPIENTS)
  const suffix = rejected.length > shown.length ? `…（共 ${rejected.length} 个）` : ''
  return `通知接收人不在可选人员范围内，请在编辑器中改选（RECIPIENT_NOT_AUTHORIZED）：${shown.join('、')}${suffix}`
}

/**
 * F9c: one normalized recipient list PER `send_notification` in the rule being saved.
 *
 * `actions` is the ALREADY-FLATTENED list every other save validator receives
 * (`collectNestedAutomationActions`), i.e. top-level `actions[*]` plus `config.branches[*].actions[*]`
 * and `config.defaultBranch.actions[*]`. SCOPE OF THAT CLAIM: one branch level is all a SAVEABLE rule
 * can have — `validateConditionBranchConfig` refuses a branch that nests another branch — so for every
 * rule that can reach this line the flattened list is a SUPERSET of the deeper walk in
 * `automation-rule-fingerprint.ts:55 enumerateRuleActions` (that walk reads `actions` only, while the
 * caller additionally hands this function the top-level legacy pair) — superset is the fail-closed
 * direction: the save gate may refuse a config the executor would have dropped, never the reverse.
 * A hand-written deeper row is not reachable either: the same branch validators run before this gate
 * on EVERY update. The legacy single-action pair is checked too, exactly like
 * validateSendEmailActionConfigs does, and it arrives here ALREADY folded
 * through `normalizeLegacyActionPair`, so a v0 `notify` is enumerated as the `send_notification` it
 * becomes (no second alias table here).
 *
 * PER-ACTION lists, not one union: an action with zero recipients is a different refusal
 * (NO_RECIPIENTS) from one with an outsider, and a union would hide the empty one behind a sibling.
 */
export function collectNotificationRecipientGroupsAtSave(
  actionType: string,
  actionConfig: Record<string, unknown> | null | undefined,
  actions: ReadonlyArray<AutomationAction> | null | undefined,
): string[][] {
  const groups: string[][] = []
  const push = (config: unknown): void => {
    const record = isRecord(config) ? config : {}
    groups.push(normalizeNotificationRecipients(record.userIds))
  }
  if (actionType === 'send_notification') push(actionConfig)
  for (const action of actions ?? []) {
    if (!action || action.type !== 'send_notification') continue
    push(action.config)
  }
  return groups
}

/**
 * Legacy DB-shaped rule (from automation_rules table).
 * Kept for backward compatibility with existing CRUD routes.
 */
export type AutomationRule = {
  id: string
  sheet_id: string
  name: string | null
  trigger_type: string
  trigger_config: Record<string, unknown>
  action_type: string
  action_config: Record<string, unknown>
  enabled: boolean
  created_at: string
  updated_at: string
  created_by: string | null
  // V1 extended fields (nullable for backward compat)
  conditions?: ConditionGroup | null
  actions?: AutomationAction[] | null
  // A6-1 opt-in (nullable; NULL/'legacy' = no job rows, 'workflow_job_v1' = persist jobs)
  execution_mode?: string | null
}

// Compatibility dispatch tolerates a missing sheet. In strict mode only a live, in-scope sheet can run.
function skipRuleForSheet(liveness: SheetLiveness | undefined): boolean {
  return liveness === 'deleted' || (isMultiOrgStrict() && liveness !== 'live')
}

export type AutomationQueryFn = (
  sql: string,
  params?: unknown[],
  options?: QueryOptions,
) => Promise<{ rows: unknown[]; rowCount?: number | null }>

export type AutomationEventPayload = {
  sheetId: string
  recordId: string
  data?: Record<string, unknown>
  changes?: Record<string, unknown>
  actorId?: string | null
  _eventId?: string
  _automationDepth?: number
  _triggeredBy?: string
}

export type InboundWebhookDispatchResult =
  | { accepted: true; execution: AutomationExecution }
  | { accepted: false; reason: InboundWebhookRejectReason }

function serializeAutomationConditionFieldRows(rows: unknown[]): AutomationConditionField[] {
  return rows
    .map((row) => {
      if (!row || typeof row !== 'object') return null
      const record = row as Record<string, unknown>
      const id = typeof record.id === 'string' ? record.id : ''
      const type = typeof record.type === 'string' ? record.type : ''
      const property = Object.prototype.hasOwnProperty.call(record, 'property') ? record.property : undefined
      return id && type ? { id, type, ...(property !== undefined ? { property } : {}) } : null
    })
    .filter((field): field is AutomationConditionField => !!field)
}

/** Input for creating a rule */
export interface CreateRuleInput {
  name?: string | null
  triggerType: string
  triggerConfig?: Record<string, unknown>
  actionType: string
  actionConfig?: Record<string, unknown>
  enabled?: boolean
  createdBy?: string | null
  conditions?: ConditionGroup | null
  actions?: AutomationAction[] | null
  // A6-1 opt-in; validated by normalizeExecutionMode in createRule (not here).
  executionMode?: string | null
}

/** Input for updating a rule */
export interface UpdateRuleInput {
  name?: string | null
  triggerType?: string
  triggerConfig?: Record<string, unknown>
  actionType?: string
  actionConfig?: Record<string, unknown>
  enabled?: boolean
  conditions?: ConditionGroup | null
  actions?: AutomationAction[] | null
  // A6-1 opt-in; validated by normalizeExecutionMode in updateRule (not here).
  executionMode?: string | null
}

/**
 * Convert a legacy DB rule to the executor rule format.
 * Exported for test parity: the retry RULE_CHANGED guard fingerprints `toExecutorRule(rule).actions`,
 * so a test that asserts a MATCHING fingerprint must normalize the DB row through this same transform.
 */
export function toExecutorRule(rule: AutomationRule): ExecutorRule {
  const trigger: AutomationTrigger = {
    type: rule.trigger_type as AutomationTriggerType,
    config: rule.trigger_config ?? {},
  }

  // V1 rules can have multiple actions via the `actions` column,
  // or fall back to single action from legacy columns.
  //
  // F9: every stored action passes through normalizeLegacyAction here — this transform is the ONE
  // chokepoint every execution path shares (handleEvent / testRun / retry / resume / scheduler all call
  // toExecutorRule), so a stored `notify` row stops hitting the dispatch `default` branch on read,
  // without any data migration. Save-time normalization (createRule/updateRule) keeps NEW rows canonical.
  const actions: AutomationAction[] = (rule.actions && rule.actions.length > 0
    ? rule.actions
    : [{ type: rule.action_type as AutomationAction['type'], config: rule.action_config ?? {} }]
  ).map(normalizeLegacyAction)

  return {
    id: rule.id,
    name: rule.name ?? '',
    sheetId: rule.sheet_id,
    trigger,
    conditions: rule.conditions ?? undefined,
    actions,
    enabled: rule.enabled,
    createdBy: rule.created_by ?? '',
    createdAt: rule.created_at,
    updatedAt: rule.updated_at,
    executionMode: rule.execution_mode ?? undefined,
  }
}

/**
 * A5 retry fail-closed guard (A4-D7): the stored trigger_event must be a NON-EMPTY
 * plain object. Reject null/undefined, arrays, and `{}` — otherwise the executor's
 * `recordId ?? '' / recordData ?? {}` fallback would silently retry with empty
 * context (e.g. send_webhook firing with no record, update_record on an empty id).
 * `recordId` is NOT required: a scheduler trigger is legitimately `{ _triggeredBy:
 * 'schedule' }` (record-less but valid).
 */
function isRetryableStoredTriggerEvent(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object'
    && value !== null
    && !Array.isArray(value)
    && Object.keys(value as Record<string, unknown>).length > 0
}

/**
 * AOI-13 — a read check the caller supplies for the sheet of a stored execution (retry) or of a suspension
 * (resume). It runs right after the load, before any other check: when it refuses, the call answers exactly as for
 * an absent execution or an unknown token, so neither the answer nor a side effect tells the two apart. The runs
 * API passes the attendance mirror fence (routes/automation.ts).
 */
export type AutomationStoredRunSheetCheck = (sheetId: string | null | undefined) => Promise<boolean>

let sharedAutomationService: AutomationService | null = null

export function setAutomationServiceInstance(service: AutomationService | null): void {
  sharedAutomationService = service
}

export function getAutomationServiceInstance(): AutomationService | null {
  return sharedAutomationService
}

/**
 * Resolve the scheduler leader-lock options based on environment flags and
 * Redis availability. Returns `null` when the feature flag is disabled or
 * Redis cannot be reached — the scheduler then behaves exactly as before
 * (every process runs its own timers).
 *
 * Feature flag: `ENABLE_SCHEDULER_LEADER_LOCK=true` (default false).
 */
export async function resolveAutomationSchedulerLeaderOptions(): Promise<AutomationSchedulerLeaderOptions | null> {
  if (process.env.ENABLE_SCHEDULER_LEADER_LOCK !== 'true') return null
  const redis = await getRedisClient()
  if (!redis) return null
  const client = redis as unknown as RedisLeaderLockClient
  const leaderLock = new RedisLeaderLock({ client })
  const ownerId = `scheduler:${process.pid}:${randomBytes(4).toString('hex')}`
  const ttlMs = Number(process.env.SCHEDULER_LEADER_LOCK_TTL_MS) > 0
    ? Number(process.env.SCHEDULER_LEADER_LOCK_TTL_MS)
    : 30_000
  return { leaderLock, ownerId, ttlMs }
}

// The same read-committed admission transaction backs previews and their optional callers.
export function runAutomationPreviewTransaction<T>(work: (trx: Queryable) => Promise<T>): Promise<T> {
  return poolManager.get().transaction(async ({ query }) => {
    await query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
    const trx: Queryable = {
      query: async (sqlText: string, params?: unknown[]) => {
        const result = await query(sqlText, params) as { rows?: Array<Record<string, unknown>>; rowCount?: number | null }
        return { rows: Array.isArray(result?.rows) ? result.rows : [], rowCount: result?.rowCount ?? null }
      },
    }
    return work(trx)
  })
}

/**
 * Production dependencies of the synthetic integration preview: the host pool's RC transaction (the same
 * shape as the YiDa runtimes' host transaction in index.ts), the exact-literal switch read on every run,
 * the shared pure YiDa compiler (loaded once, compileYidaLocalDraft only) and the dedicated summary writer.
 */
function createDefaultSyntheticPreviewDependencies(logService: AutomationLogService): SyntheticPreviewRuntimeDependencies {
  return {
    database: { transaction: runAutomationPreviewTransaction },
    // Its own exact-literal switch only (never derived from another AUTOMATION_* / INTEGRATION_* flag).
    readEnablement: () => (isSyntheticIntegrationPreviewEnabled() ? 'true' : 'false'),
    loadCompiler: loadYidaLocalDraftCompiler,
    recordSummary: (trx, entry) => logService.recordSyntheticPreviewSummary((sqlText, params) => trx.query(sqlText, params), entry),
  }
}

export class AutomationService {
  private eventBus: EventBus
  private db: Kysely<Database>
  private producerSubscriptionIds: string[] = []
  private completionSubscriptionIds: string[] = []
  private readonly producerInFlight = new Set<Promise<void>>()
  private readonly transitiveCompletionInFlight = new Set<Promise<void>>()
  private readonly completionConsumerInFlight = new Set<Promise<void>>()
  private producerStopPromise: Promise<void> | null = null
  /** R-69 1c (fix-I5): set by detachCompletionConsumers — the integration.run_finished sink admits nothing after it. */
  private completionConsumersDetached = false
  private executor: AutomationExecutor
  private scheduler: AutomationScheduler
  private readonly batchWorker: AutomationBatchWorker
  private logService: AutomationLogService
  private jobService: AutomationJobService
  private suspensionService: AutomationSuspensionService
  private approvalBridgeService: AutomationApprovalBridgeService
  /** C1/S2 synthetic integration preview: host-owned runtime, drained by stopProducerAdmissions(). */
  private syntheticPreview: SyntheticPreviewRuntime
  /**
   * R-69 1b-ii: continuations of run_integration_job steps that returned early (`timeout_unsettled`): the port
   * call still running, its heartbeat and its eventual Tx B. Drained by drainIntegrationJobs(), which the host
   * registers on its FINAL shutdown barrier (index.ts stopOnce) — never a background task outside the lifecycle.
   */
  private readonly integrationJobsInFlight = new Set<Promise<void>>()
  /** R-69 1b-ii (I-4): aborted in stopProducerAdmissions() BEFORE the scheduler is destroyed, so an in-flight job
   *  is told to stop instead of blocking the producer drain for its whole timeout. */
  private readonly shutdownController = new AbortController()
  private lastDateReminderLedgerSweepMs = 0
  private lastEventDedupLedgerSweepMs = 0
  private lastAutomationRetryLedgerSweepMs = 0
  /** Kept for backward-compat with raw SQL in executor actions */
  private queryFn: AutomationQueryFn

  constructor(
    eventBus: EventBus,
    db: Kysely<Database>,
    queryFn: AutomationQueryFn,
    fetchFn?: typeof fetch,
    schedulerLeaderOptions: AutomationSchedulerLeaderOptions | null = null,
    schedulerRuntime: AutomationSchedulerRuntimeOptions = {},
    notificationService?: AutomationDeps['notificationService'],
  ) {
    this.eventBus = eventBus
    this.db = db
    this.queryFn = queryFn

    const deps: AutomationDeps = {
      eventBus,
      queryFn,
      // 客户反馈 2026-09-24 #4b — the sheet's field types for TYPED condition evaluation (same read as the
      // save-time preflight). The executor caches one read per execution and degrades to the untyped
      // legacy evaluation (with a values-free warning) if this read fails — it never fails a run.
      loadConditionFields: async (sheetId) => {
        const fieldRes = await queryFn(
          'SELECT id, type, property FROM meta_fields WHERE sheet_id = $1',
          [sheetId],
        )
        return serializeAutomationConditionFieldRows(fieldRes.rows)
      },
      transaction: async (handler) => poolManager.get().transaction(async ({ query }) => {
        const txQuery: AutomationQueryFn = async (sqlText, params) => {
          const result = await query(sqlText, params)
          return {
            rows: Array.isArray((result as { rows?: unknown[] }).rows)
              ? (result as { rows: unknown[] }).rows
              : [],
            rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
              ? (result as { rowCount: number }).rowCount
              : undefined,
          }
        }
        return handler({ query: txQuery })
      }),
      fetchFn,
      notificationService,
      // R-69 1b-ii: the plugin-registered IntegrationRunPort (late-bound: plugins activate after this
      // constructor), the shutdown signal and the continuation tracker (see integrationJobsInFlight).
      integrationRunPort: () => getIntegrationRunPort() ?? null,
      connectionCallPort: getConnectionCallPort,
      shutdownSignal: this.shutdownController.signal,
      trackIntegrationJobTask: (task) => this.trackLifecycleTask(this.integrationJobsInFlight, task, (error) => {
        logger.warn(`Automation read continuation failed: ${error instanceof Error ? error.name : 'error'}`)
      }),
      // FWB activation (§11 Q6): construct the REAL four-gate set from the CURRENT write
      // transaction. Pool/cached permission reads here would reopen a revoke-after-check race.
      fwbGateChecksFactory: (transactionQuery, org) => buildProductionFwbGateChecks({
        ...org,
        queryFn: transactionQuery,
        isAdminFn: (userId) => isAdminOnQuery(transactionQuery, userId),
        canReadTemplateFn: async (userId, templateId) => {
          const actor = await loadApprovalTemplateVisibilityActorOnQuery(transactionQuery, userId)
          if (!actor || !hasPermissionCode(actor.permissions, 'approvals:read')) return false
          const conditions = ['id = $1']
          const params: unknown[] = [templateId]
          applyTemplateVisibilityFilter(conditions, params, 2, { ...actor, ...org })
          const visible = await transactionQuery(
            `SELECT id FROM approval_templates
              WHERE ${conditions.join(' AND ')}
              LIMIT 1 FOR SHARE`,
            params,
          )
          return visible.rows.length > 0
        },
      }),
    }
    this.executor = new AutomationExecutor(deps)
    this.batchWorker = new AutomationBatchWorker(deps)
    this.logService = new AutomationLogService()
    this.jobService = new AutomationJobService()
    this.suspensionService = new AutomationSuspensionService(this.jobService)
    this.approvalBridgeService = new AutomationApprovalBridgeService(this.jobService)
    this.syntheticPreview = createAutomationSyntheticPreviewRuntime(createDefaultSyntheticPreviewDependencies(this.logService))
    this.scheduler = new AutomationScheduler(
      async (rule): Promise<void | 'retry'> => {
        // STORED `enabled` — the SCHEDULED lane, checked at fire start.
        //
        // A timer is a per-process snapshot taken at register time, and nothing invalidates it across
        // processes: with the leader lock off (the default) every process arms its own timers, and with it
        // on a PATCH / DELETE handled by a non-leader only touches that non-leader's (empty) timer map. So a
        // rule disabled or deleted through ANOTHER instance kept firing here until this process restarted.
        // One indexed primary-key read per fire closes that; a missing row (deleted elsewhere) skips too.
        // Kept a separate read from the liveness check below so `loadSheetLiveness` stays the one definition
        // of "live" (sheet-liveness.ts). A failed read starts nothing (FAIL-CLOSED: an unconfirmed rule
        // does not send), asks for a retry and is logged values-free — the error class / SQLSTATE, never
        // the driver text.
        // The executor is not touched: `simulate` stays DB-free and the other lanes keep their own gates.
        let storedState: 'enabled' | 'disabled' | 'absent' | 'lookup_failed'
        let lookupError: ReturnType<typeof describeLookupError> | undefined
        try {
          storedState = await this.loadScheduledRuleEnabledState(rule.id)
        } catch (err) {
          storedState = 'lookup_failed'
          lookupError = describeLookupError(err)
        }
        if (storedState !== 'enabled') {
          console.warn('[automation] skipping a scheduled rule that is not enabled in the database', {
            ruleId: rule.id,
            sheetId: rule.sheetId,
            reason: storedState,
            ...(lookupError ?? {}),
          })
          return storedState === 'lookup_failed' ? 'retry' : undefined
        }
        // SHEET LIVENESS (soft delete) — the SCHEDULED lane.
        //
        // The record-triggered lanes are gated by `loadEnabledRules` below, but a scheduled rule
        // (cron / interval / date-field) never passes through it: the scheduler holds pre-registered
        // rules and fires them on its own clock. Without this, a soft-deleted sheet's cron rules kept
        // running — sending webhooks, emails and DingTalk messages, and mutating records on other,
        // live sheets through cross-sheet actions.
        //
        // Guarded at the two DISPATCH entry points (here and `loadEnabledRules`) rather than inside
        // `AutomationExecutor.execute`: the executor is on the hot path of every action and its
        // `simulate` mode is contractually values-free (it must not touch the DB at all).
        let liveness: SheetLiveness
        try {
          const scope = await this.actingForRules(rule.sheetId)
          liveness = await loadSheetLiveness(this.queryFn, rule.sheetId, scope)
        } catch (err) {
          console.warn('[automation] scheduled sheet liveness lookup failed', {
            ruleId: rule.id, sheetId: rule.sheetId, ...describeLookupError(err),
          })
          return 'retry'
        }
        if (skipRuleForSheet(liveness)) {
          console.warn('[automation] skipping a scheduled rule on a sheet that is not live', {
            ruleId: rule.id,
            sheetId: rule.sheetId,
          })
          return
        }
        // Date-reminder rules scan → claim → fire per due record, so a second scan sends nothing twice; other schedule
        // rules execute once, and once started they are never tried again.
        if (rule.trigger.type === 'schedule.date_field') {
          try {
            return await this.evaluateDateReminders(rule)
          } catch (err) {
            logger.warn(`Rule ${rule.id}: date-reminder scan failed`, describeLookupError(err))
            return 'retry'
          }
        }
        await this.executeRule(rule, { _triggeredBy: 'schedule' })
      },
      schedulerLeaderOptions,
      schedulerRuntime,
    )
  }

  /** Expose log service for routes */
  get logs(): AutomationLogService {
    return this.logService
  }

  get jobs(): AutomationJobService {
    return this.jobService
  }

  /**
   * B3-11 — expose the Kysely client for READ-ONLY name lookups at the route
   * boundary (`resolveExecutionNameMaps`). No new capability: routes already
   * reach the same tables indirectly via `getRule`/`listRules`; this just lets
   * the read-only runs-list route batch a rule/sheet name lookup without adding
   * a bespoke passthrough method here for every future read-only enrichment.
   */
  get dbClient(): Kysely<Database> {
    return this.db
  }

  /** Expose executor for manual test runs */
  get exec(): AutomationExecutor {
    return this.executor
  }

  init(): void {
    const events = [
      'multitable.record.created',
      'multitable.record.updated',
      'multitable.record.deleted',
      'multitable.form.submitted',
    ]

    for (const eventType of events) {
      const id = this.eventBus.subscribe<AutomationEventPayload>(
        eventType,
        (payload) => {
          this.trackLifecycleTask(this.producerInFlight, this.handleEvent(eventType, payload), (err) => {
            logger.error(`Automation handler error for ${eventType}`, err instanceof Error ? err : undefined)
          })
        },
      )
      this.producerSubscriptionIds.push(id)
    }

    for (const eventType of ['approval.approved', 'approval.rejected', 'approval.revoked', 'approval.cancelled']) {
      const id = this.eventBus.subscribe<ApprovalCompletionEventV1>(
        eventType,
        (payload) => {
          this.trackLifecycleTask(this.transitiveCompletionInFlight, this.handleApprovalCompletionEvent(payload), (err) => {
            logger.error(`Automation approval bridge handler error for ${eventType}`, err instanceof Error ? err : undefined)
          })
          // T1-3 (Q7): fresh approval.completed rules fire for EVERY completion, independently of the
          // bridge resume above — the two consumers share no state (a bridged approval also fires rules).
          this.trackLifecycleTask(this.completionConsumerInFlight, this.handleApprovalCompletionTrigger(payload), (err) => {
            logger.error(`Automation approval.completed trigger error for ${eventType}`, err instanceof Error ? err : undefined)
          })
        },
      )
      this.completionSubscriptionIds.push(id)
    }

    // A-2a: pending-task events ride their own subscription — one event per new actionable
    // assignment/recipient, routed by templateId like approval.completed.
    {
      const id = this.eventBus.subscribe<ApprovalTaskCreatedEventV1>(
        'approval.task_created',
        (payload) => {
          this.trackLifecycleTask(this.completionConsumerInFlight, this.handleApprovalTaskCreatedTrigger(payload), (err) => {
            logger.error('Automation approval.task_created trigger error', err instanceof Error ? err : undefined)
          })
        },
      )
      this.completionSubscriptionIds.push(id)
    }

    logger.info('AutomationService initialized (V1)')
  }

  // ── Rule CRUD (Kysely) ──────────────────────────────────────────────────

  /**
   * Create a new automation rule persisted to PostgreSQL.
   */
  async createRule(sheetId: string, input: CreateRuleInput): Promise<AutomationRule> {
    if (!VALID_TRIGGER_TYPES.has(input.triggerType)) {
      throw new AutomationRuleValidationError(`Invalid trigger_type: ${input.triggerType}`)
    }
    if (!VALID_ACTION_TYPES.has(input.actionType)) {
      throw new AutomationRuleValidationError(`Invalid action_type: ${input.actionType}`)
    }
    // F9: fold a v0 alias (notify / update_field) onto its canonical (type, config) pair BEFORE any
    // validation or persistence, so a legacy-shaped create from an older client is STORED canonical and
    // never reaches the executor's `default` branch. LEGACY_ACTION_TYPES stays inside VALID_ACTION_TYPES
    // for input compatibility only — no new row is written with a legacy value any more.
    const legacyNormalizedInput = normalizeLegacyActionPair(input.actionType, input.actionConfig ?? null)
    if (legacyNormalizedInput.changed) {
      input = { ...input, actionType: legacyNormalizedInput.actionType, actionConfig: legacyNormalizedInput.actionConfig }
    }
    const ruleId = `atr_${randomUUID()}`
    const now = new Date().toISOString()
    const normalizedDingTalkInputs = normalizeDingTalkAutomationActionInputs(
      input.actionType,
      input.actionConfig ?? {},
      input.actions ?? null,
    )
    let actionConfig = normalizedDingTalkInputs.actionConfig && typeof normalizedDingTalkInputs.actionConfig === 'object'
      ? normalizedDingTalkInputs.actionConfig as Record<string, unknown>
      : input.actionConfig ?? {}
    let actions = Array.isArray(normalizedDingTalkInputs.actions)
      ? normalizedDingTalkInputs.actions as AutomationAction[]
      : input.actions ?? null
    const executionMode = normalizeExecutionMode(input.executionMode)
    const actionsForValidation = collectNestedAutomationActions(input.actionType, actionConfig, actions, executionMode)
    const mergeError = await validateBatchRule(this.queryFn, sheetId, input.triggerType, {
      actionType: input.actionType, actionConfig, actions,
    })
    if (mergeError) throw new AutomationRuleValidationError(mergeError)
    if (input.actionType === 'start_approval' && Object.hasOwn(actionConfig, 'mergeRows')) {
      const stamped = await pinMergedApproval(this.queryFn, sheetId, input.createdBy, input.createdBy, actionConfig, actions, true)
      actionConfig = stamped.actionConfig
      actions = stamped.actions
    }
    const actionConfigValidationError = validateDingTalkAutomationActionConfigs(input.actionType, actionConfig, actionsForValidation)
    if (actionConfigValidationError) throw new AutomationRuleValidationError(actionConfigValidationError)
    const sendEmailValidationError = validateSendEmailActionConfigs(input.actionType, actionConfig, actionsForValidation)
    if (sendEmailValidationError) throw new AutomationRuleValidationError(sendEmailValidationError)
    const startApprovalValidationError = validateStartApprovalActionConfigs(input.actionType, actionConfig, actionsForValidation)
    if (startApprovalValidationError) throw new AutomationRuleValidationError(startApprovalValidationError)
    const crossBaseWriteValidationError = validateCrossBaseWriteActionConfigs(input.actionType, actionConfig, actionsForValidation)
    if (crossBaseWriteValidationError) throw new AutomationRuleValidationError(crossBaseWriteValidationError)
    // R-69 1b-ii: run_integration_job save gate — switch (403 RUN_ACTION_DISABLED), closed config, cron + timezone
    // coupling, and the SERVER-STAMPED binding (created_by + its single active tenant); a client binding is dropped.
    const runIntegrationJobSave = await this.assertRunIntegrationJobAtSave({
      sheetId,
      triggerType: input.triggerType,
      triggerConfig: (input.triggerConfig ?? null) as Record<string, unknown> | null,
      actionType: input.actionType,
      actionConfig,
      actions,
      allActions: actionsForValidation,
      createdBy: input.createdBy ?? null,
    })
    if (runIntegrationJobSave) {
      // R-69 1b-ii: a job rule cannot carry conditions (its schedule trigger has no record, so a condition would skip
      // every fire); a create's next stored conditions are its input. updateRule judges its own next state below.
      const conditionsError = validateRunIntegrationJobConditions(input.conditions ?? null)
      if (conditionsError) throw new AutomationRuleValidationError(conditionsError)
      actionConfig = runIntegrationJobSave.actionConfig
      actions = runIntegrationJobSave.actions
    }
    const callConnectionSave = await this.assertCallConnectionAtSave({
      sheetId, actionType: input.actionType, actionConfig, actions, createdBy: input.createdBy ?? null,
    })
    if (callConnectionSave) {
      this.assertCallConnectionNextState(input.triggerType, input.triggerConfig ?? null, input.conditions ?? null)
      actionConfig = callConnectionSave.actionConfig
      actions = callConnectionSave.actions
      this.assertMayRunUnattended(input.enabled ?? true, { actionType: input.actionType, actionConfig, actions })
    }
    await assertRuleReferences(this.queryFn, sheetId, {
      trigger_config: input.triggerConfig, action_type: input.actionType, action_config: actionConfig, actions, conditions: input.conditions,
    }, actionsForValidation)
    // S3 fix round 2 (F2): a result write-back may not target the read-only stock-preparation overview.
    const overviewWritebackError = await validateStockPrepOverviewResultWritebackTargets(
      this.queryFn as StockPreparationOverviewQueryFn,
      input.actionType,
      actionConfig,
      actionsForValidation,
      sheetId,
    )
    if (overviewWritebackError) {
      throw new AutomationRuleValidationError(overviewWritebackError, STOCK_PREP_OVERVIEW_READ_ONLY_CODE)
    }
    // 客户反馈 2026-09-24 #3: a record.deleted rule cannot update/delete/lock its own (already gone) trigger record.
    const deletedTriggerSelfMutationError = validateDeletedTriggerSelfMutation(
      input.triggerType,
      input.actionType,
      actionConfig,
      actionsForValidation,
    )
    if (deletedTriggerSelfMutationError) {
      throw new AutomationRuleValidationError(deletedTriggerSelfMutationError, DELETED_TRIGGER_SELF_MUTATION_CODE)
    }
    // Final review F4: a complete triple the executor's gate resolves as SAME-base still writes the trigger record.
    const deletedTriggerSameBaseTargetError = await validateDeletedTriggerSelfMutationTargets(
      sheetId,
      input.triggerType,
      input.actionType,
      actionConfig,
      actionsForValidation,
      this.crossBaseWriteTargetResolver(),
    )
    if (deletedTriggerSameBaseTargetError) {
      throw new AutomationRuleValidationError(deletedTriggerSameBaseTargetError, DELETED_TRIGGER_SELF_MUTATION_CODE)
    }
    const linkValidationError = await validateDingTalkAutomationLinks(
      this.queryFn,
      sheetId,
      input.actionType,
      actionConfig,
      actionsForValidation,
    )
    if (linkValidationError) throw new AutomationRuleValidationError(linkValidationError)

    // F9c: every send_notification in THIS rule must name recipients, and every recipient must be in
    // the selectable-people roster — the same function + the same set the executor uses. Placed after
    // the config-shape validators so a malformed action still reports its own (more specific) error,
    // and before any persistence: a refused save writes NOTHING.
    await this.assertNotificationRecipientsAtSave(sheetId, input.actionType, actionConfig, actionsForValidation)

    // W7-obs (rule-save fail-fast): validate the resultWriteback target FIELDS exist + are type-
    // compatible against the SOURCE sheet schema at save — the same check as the runtime backwrite
    // (assertResultWritebackFields, outcome 'approved' for the approval-only path), hoisted earlier so a
    // typo'd field id surfaces at rule-save, not as a silent backwrite skip at submit.
    const writebackFieldError = await this.assertResultWritebackFieldsAtSave(sheetId, actionsForValidation)
    if (writebackFieldError) throw new AutomationRuleValidationError(writebackFieldError)

    const dateTriggerError = await this.validateDateFieldTriggerAtSave(sheetId, input.triggerType, input.triggerConfig ?? null)
    if (dateTriggerError) throw new AutomationRuleValidationError(dateTriggerError)

    const cronTriggerError = this.validateCronTriggerAtSave(input.triggerType, input.triggerConfig ?? null)
    if (cronTriggerError) throw new AutomationRuleValidationError(cronTriggerError)

    const inboundWebhookError = validateInboundWebhookTriggerAtSave(input.triggerType, input.triggerConfig ?? null)
    if (inboundWebhookError) throw new AutomationRuleValidationError(inboundWebhookError)

    // T1-3: approval.completed rules validate templateId/outcomes/actions/conditions + creator permission.
    const approvalCompletedError = await this.validateApprovalCompletedRuleAtSave(
      sheetId,
      input.triggerType,
      (input.triggerConfig ?? null) as Record<string, unknown> | null,
      input.actionType,
      actionsForValidation,
      input.conditions ?? null,
      input.createdBy ?? null,
    )
    if (approvalCompletedError) throw new AutomationRuleValidationError(approvalCompletedError)

    // FWB activation (FWB0 §11 Q6): placement + D1 outcome lock + mapping/schema/confirmation + creator
    // authority — all fail-closed at save, independent of the runtime flag.
    const fwbSaveError = await this.validateFwbActionAtSave(
      sheetId,
      input.triggerType,
      (input.triggerConfig ?? null) as Record<string, unknown> | null,
      input.actionType,
      (input.actionConfig ?? null) as Record<string, unknown> | null,
      actionsForValidation,
      input.createdBy ?? null,
      input.createdBy ?? null,
    )
    if (fwbSaveError) throw new AutomationRuleValidationError(fwbSaveError)

    const approvalTaskCreatedError = await this.validateApprovalTaskCreatedRuleAtSave(
      sheetId,
      input.triggerType,
      (input.triggerConfig ?? null) as Record<string, unknown> | null,
      input.actionType,
      actionsForValidation,
      input.conditions ?? null,
      input.createdBy ?? null,
    )
    if (approvalTaskCreatedError) throw new AutomationRuleValidationError(approvalTaskCreatedError)

    const cardPlacementError = validateApprovalCardActionPlacement(input.triggerType, input.actionType, actionsForValidation)
    if (cardPlacementError) throw new AutomationRuleValidationError(cardPlacementError)

    // R-69 1c: integration.run_finished — closed config, record-less side-effect actions only, creator able to
    // read integration results, and the SERVER-STAMPED binding (creator + its single active tenant).
    const runFinishedTriggerConfig = await this.assertIntegrationRunFinishedRuleAtSave({
      sheetId,
      triggerType: input.triggerType,
      triggerConfig: (input.triggerConfig ?? null) as Record<string, unknown> | null,
      actionType: input.actionType,
      nestedActions: actionsForValidation,
      conditions: input.conditions ?? null,
      createdBy: input.createdBy ?? null,
    })

    // date_field rules carry a SERVER-SET activation `effectiveAt` (= now) so the firing floor is the rule's
    // activation, not its row createdAt. Spread-then-set overwrites any client-supplied effectiveAt (no backfill bypass).
    const persistedTriggerConfig: Record<string, unknown> =
      input.triggerType === 'schedule.date_field'
        ? { ...((input.triggerConfig ?? {}) as Record<string, unknown>), effectiveAt: now }
        : runFinishedTriggerConfig ?? ((input.triggerConfig ?? {}) as Record<string, unknown>)

    // R-69 B1 (T-layer default, see RUN_INTEGRATION_JOB_EDITOR_UNAUTHORIZED_CODE): an ENABLED job rule is saved only
    // by a user who holds the job authority live. On create the acting user IS the creator (the route passes the
    // request user as createdBy); the action shape judged is the one about to be inserted, binding stamped. Last
    // before the write, so every shape refusal above keeps its own message.
    await this.assertRunIntegrationJobEditorAuthority({
      actorId: input.createdBy,
      enabledAfterWrite: input.enabled ?? true,
      actionType: input.actionType,
      actionConfig,
      actions,
    })
    // R-69 I6d (see INTEGRATION_RUN_FINISHED_EDITOR_UNAUTHORIZED_CODE): no second call here. On create the acting user
    // IS the creator, and assertIntegrationRunFinishedRuleAtSave above already ran the same predicate on that same
    // principal in that same binding tenant (for every create, enabled or not); a second read could never be the one
    // that refuses. A refused create therefore carries the gate's own message.
    // The same holds for call_connection: assertCallConnectionAtSave has just asked as the creator.

    const row = {
      id: ruleId,
      sheet_id: sheetId,
      name: input.name ?? null,
      trigger_type: input.triggerType,
      trigger_config: JSON.stringify(persistedTriggerConfig),
      action_type: input.actionType,
      action_config: JSON.stringify(actionConfig),
      enabled: input.enabled ?? true,
      created_by: input.createdBy ?? null,
      conditions: input.conditions ? JSON.stringify(input.conditions) : null,
      actions: actions ? JSON.stringify(actions) : null,
      execution_mode: executionMode,
      // The version answered below must be the stored one, or the first edit of the new rule would be refused.
      created_at: now,
      updated_at: now,
    }

    await this.db
      .insertInto('automation_rules')
      .values(row as never)
      .execute()

    const rule: AutomationRule = {
      id: ruleId,
      sheet_id: sheetId,
      name: input.name ?? null,
      trigger_type: input.triggerType,
      trigger_config: persistedTriggerConfig,
      action_type: input.actionType,
      action_config: actionConfig,
      enabled: input.enabled ?? true,
      created_at: now,
      updated_at: now,
      created_by: input.createdBy ?? null,
      conditions: input.conditions ?? null,
      actions,
      execution_mode: executionMode,
    }

    // Same rule as updateRule and the boot loader: only an ENABLED rule gets a timer. Neither
    // registerSchedule nor AutomationScheduler.register looks at `enabled`, so registering unconditionally
    // here let a schedule rule CREATED with `enabled: false` fire until the next save or restart.
    if (rule.enabled) this.registerSchedule(rule)
    return rule
  }

  /**
   * Get a single automation rule by ID.
   */
  async getRule(ruleId: string): Promise<AutomationRule | null> {
    const row = await this.db
      .selectFrom('automation_rules')
      .selectAll()
      .where('id', '=', ruleId)
      .executeTakeFirst()

    if (!row) return null
    return this.mapRow(row)
  }

  /**
   * List all automation rules for a sheet.
   */
  async listRules(sheetId: string): Promise<AutomationRule[]> {
    const rows = await this.db
      .selectFrom('automation_rules')
      .selectAll()
      .where('sheet_id', '=', sheetId)
      .orderBy('created_at', 'asc')
      .execute()

    return rows.map((r) => this.mapRow(r))
  }

  /**
   * Update an existing automation rule.
   * Returns the updated rule, or null if not found.
   *
   * R-69 I6d fix round 2 (F1) — THE WRITE IS BOUND TO THE ROW VERSION THAT WAS VALIDATED. Every check below judges
   * the MERGED rule (request ?? stored) and the UPDATE writes only the request's columns, so a row that another save
   * changed between this save's read and its write would end as a combination neither save validated (the job type
   * over a config no gate looked at; the job on a trigger that is not schedule.cron). updateRuleOnce therefore:
   *   - takes the version of the FIRST stored snapshot it reads (`updated_at`, to the millisecond);
   *   - sends ONE statement that matches that version only, and in the same statement moves the version strictly
   *     forward — `GREATEST(app clock, stored version + 1 ms)` — so every write of this method is a new version
   *     whatever the clocks say (two saves stamped in one millisecond; a clock that stepped back);
   *   - on 0 rows has written nothing: the row was changed, moved or deleted since it was read — the save LOST A RACE.
   * A lost race conflicts immediately when the caller supplied a version. Otherwise the method runs again — as
   * if this save had arrived after the other one, so a refusal is the validators' own (same codes, same messages)
   * and a rule that is gone answers null from the first read, as it always did. RULE_WRITE_MAX_ATTEMPTS losses in
   * a row end as a 400 VALIDATION_ERROR (AUTOMATION_RULE_CHANGED_DURING_SAVE_MESSAGE); nothing was written, and
   * repeating the request is safe.
   *
   * Why a version predicate and not SELECT … FOR UPDATE: the validators read through the pool (queryFn, getRule), so
   * a transaction holding the row lock across them would hold one pooled connection while asking for another — as
   * many concurrent saves as the pool has connections (DB_POOL_MAX) would each hold one and wait for one. The single
   * guarded statement holds nothing between the read and the write.
   *
   * What this covers: the rule row, for every rule and every write shape of THIS method — at this commit the one
   * UPDATE of automation_rules a search of the repository's source finds; a writer added beside it, or SQL run by
   * hand, is outside it. It does not cover the rows the validators read beside the rule (membership, the
   * project-sheet registry: both re-checked on every trigger), nor the route's early checks, which read the rule
   * before this method is called (webhook target shape, condition value types, DingTalk links — none is the job gate).
   */
  async updateRule(
    ruleId: string,
    sheetId: string,
    input: UpdateRuleInput,
    authoringActorId?: string | null,
    expectedUpdatedAt?: string,
  ): Promise<AutomationRule | null> {
    for (let attempt = 1; ; attempt += 1) {
      const outcome = await this.updateRuleOnce(ruleId, sheetId, input, authoringActorId, expectedUpdatedAt)
      if (outcome !== RULE_WRITE_LOST_RACE) return outcome
      if (expectedUpdatedAt !== undefined) {
        throw new AutomationRuleValidationError(AUTOMATION_RULE_CHANGED_DURING_SAVE_MESSAGE, 'AUTOMATION_RULE_CHANGED')
      }
      if (attempt >= RULE_WRITE_MAX_ATTEMPTS) throw new AutomationRuleValidationError(AUTOMATION_RULE_CHANGED_DURING_SAVE_MESSAGE)
    }
  }

  /** One read → validate → guarded write of updateRule. RULE_WRITE_LOST_RACE: the row changed since it was read; nothing written. */
  private async updateRuleOnce(
    ruleId: string,
    sheetId: string,
    input: UpdateRuleInput,
    authoringActorId?: string | null,
    expectedUpdatedAt?: string,
  ): Promise<AutomationRule | null | typeof RULE_WRITE_LOST_RACE> {
    if (input.triggerType !== undefined && !VALID_TRIGGER_TYPES.has(input.triggerType)) {
      throw new AutomationRuleValidationError(`Invalid trigger_type: ${input.triggerType}`)
    }
    if (input.actionType !== undefined && !VALID_ACTION_TYPES.has(input.actionType)) {
      throw new AutomationRuleValidationError(`Invalid action_type: ${input.actionType}`)
    }
    // F1: the version this attempt validates against is the FIRST stored snapshot it reads. A later read of the same
    // attempt may see a newer row; the write below still matches the first version only, so it is then refused.
    // (Same number of getRule calls as before: the unit suites queue its answers.)
    let validatedVersion: string | undefined
    // R-69 1b-ii (I6d): that first snapshot itself — the row the UPDATE below is bound to. The conditions check before
    // the write judges the next stored state from THIS row, never from a later read.
    let boundRule: AutomationRule | undefined
    const readStoredRule = async (): Promise<AutomationRule | null> => {
      const stored = await this.getRule(ruleId)
      if (stored?.sheet_id === sheetId) assertRuleVersion(stored.updated_at, expectedUpdatedAt)
      if (stored && validatedVersion === undefined) {
        validatedVersion = stored.updated_at
        boundRule = stored
      }
      return stored
    }
    // R-69 1b-ii (I6d): set by an action-shaped edit to the action shape it will persist; else the stored one is next.
    let nextActionShapeForConditions: {
      actionType: string
      actionConfig: Record<string, unknown> | null
      actions: AutomationAction[] | null
      allActions: AutomationAction[] | null
    } | undefined
    const updates: Record<string, unknown> = {}
    const shouldValidateActions = input.actionType !== undefined
      || input.actionConfig !== undefined
      || input.actions !== undefined
      || input.executionMode !== undefined
    let normalizedActionConfigForUpdate: Record<string, unknown> | undefined
    let normalizedActionsForUpdate: AutomationAction[] | null | undefined
    let normalizedExecutionModeForUpdate: string | null | undefined
    // F9: set when the MERGED (incoming ?? stored) action pair was a v0 alias — both columns are then
    // rewritten together below, even if the caller only sent one of them.
    let legacyActionTypeRewrite: string | undefined
    let legacyActionConfigRewrite: Record<string, unknown> | undefined
    // R-69 1b-ii: set when a save gate stamped a run_integration_job or call_connection config — the stamped column is then
    // written even if the caller did not send that column itself.
    let stampedConfigRewrite: Record<string, unknown> | undefined
    let stampedActionsRewrite: AutomationAction[] | null | undefined
    // R-69 I6d: the binding tenant the run_finished save gate stamped on THIS attempt; null when the resulting rule's
    // trigger is not integration.run_finished (then the acting-user check before the write has nothing to judge).
    let runFinishedBindingTenantId: string | null = null
    // T1-3: reuse the rule row already fetched by the action/trigger validation blocks below so the
    // approval.completed resulting-shape check does NOT add a getRule call for those input shapes
    // (unit tests mock getRule as a strict response queue — an extra fetch drains it and regresses
    // existing workflow-action updates). Only a conditions-only edit fetches here on its own.
    let existingRuleSnapshot: AutomationRule | null | undefined

    if (shouldValidateActions) {
      const existing = await readStoredRule()
      existingRuleSnapshot = existing
      if (!existing || existing.sheet_id !== sheetId) return null

      // F9: normalize the merged pair FIRST so every validator below (and the persisted row) sees the
      // canonical action. `update_field` without a fieldId is left alone by the normalizer and keeps
      // failing explicitly rather than being rewritten into an update_record with no target.
      const legacyNormalizedUpdate = normalizeLegacyActionPair(
        input.actionType ?? existing.action_type,
        (input.actionConfig ?? existing.action_config) as Record<string, unknown> | null,
      )
      const nextActionType = legacyNormalizedUpdate.actionType
      const nextActionConfig = legacyNormalizedUpdate.actionConfig
      const nextActions = input.actions !== undefined ? input.actions : existing.actions ?? null
      // The list is what runs, and the pair only mirrors its first step: a new pair alone would be dropped silently.
      if (input.actionConfig !== undefined && input.actions === undefined && nextActions?.length
        && ruleCarriesCallConnection({ actionType: nextActionType, actionConfig: nextActionConfig, actions: nextActions })) {
        throw new AutomationRuleValidationError('a rule with call_connection is edited through its actions list; send actions together with actionConfig')
      }
      const nextExecutionMode = input.executionMode !== undefined
        ? normalizeExecutionMode(input.executionMode)
        : existing.execution_mode ?? null
      const normalizedDingTalkInputs = normalizeDingTalkAutomationActionInputs(nextActionType, nextActionConfig, nextActions)
      const normalizedNextActionConfig = normalizedDingTalkInputs.actionConfig && typeof normalizedDingTalkInputs.actionConfig === 'object'
        ? normalizedDingTalkInputs.actionConfig as Record<string, unknown>
        : nextActionConfig
      const normalizedNextActions = Array.isArray(normalizedDingTalkInputs.actions)
        ? normalizedDingTalkInputs.actions as AutomationAction[]
        : nextActions
      const actionsForValidation = collectNestedAutomationActions(
        nextActionType,
        normalizedNextActionConfig,
        normalizedNextActions,
        nextExecutionMode,
      )
      const actionConfigValidationError = validateDingTalkAutomationActionConfigs(
        nextActionType,
        normalizedNextActionConfig,
        actionsForValidation,
      )
      if (actionConfigValidationError) throw new AutomationRuleValidationError(actionConfigValidationError)
      const sendEmailValidationError = validateSendEmailActionConfigs(
        nextActionType,
        normalizedNextActionConfig,
        actionsForValidation,
      )
      if (sendEmailValidationError) throw new AutomationRuleValidationError(sendEmailValidationError)
      const startApprovalValidationError = validateStartApprovalActionConfigs(
        nextActionType,
        normalizedNextActionConfig,
        actionsForValidation,
      )
      if (startApprovalValidationError) throw new AutomationRuleValidationError(startApprovalValidationError)
      const crossBaseWriteValidationError = validateCrossBaseWriteActionConfigs(
        nextActionType,
        normalizedNextActionConfig,
        actionsForValidation,
      )
      if (crossBaseWriteValidationError) throw new AutomationRuleValidationError(crossBaseWriteValidationError)
      // R-69 1b-ii: the RESULTING rule (trigger = incoming ?? stored; actions as merged) must satisfy the save
      // gate; the binding is re-stamped from the STORED created_by (ADR §6.2: the editor never takes it over).
      const runIntegrationJobUpdate = await this.assertRunIntegrationJobAtSave({
        // R-69 I6a: the STORED sheet (an update never moves a rule; the route's sheetId already equals it).
        sheetId: existing.sheet_id,
        triggerType: input.triggerType ?? existing.trigger_type,
        triggerConfig: (input.triggerConfig !== undefined ? input.triggerConfig : existing.trigger_config) as Record<string, unknown> | null,
        actionType: nextActionType,
        actionConfig: normalizedNextActionConfig,
        actions: normalizedNextActions,
        allActions: actionsForValidation,
        createdBy: existing.created_by ?? null,
      })
      // A job must be its rule's only action, so at most one of the two gates stamps anything.
      const stampedUpdate = runIntegrationJobUpdate ?? await this.assertCallConnectionAtSave({
        sheetId: existing.sheet_id,
        actionType: nextActionType,
        actionConfig: normalizedNextActionConfig,
        actions: normalizedNextActions,
        createdBy: existing.created_by ?? null,
      })
      const persistedNextActionConfig = stampedUpdate ? stampedUpdate.actionConfig : normalizedNextActionConfig
      const persistedNextActions = stampedUpdate ? stampedUpdate.actions : normalizedNextActions
      // The NEXT stored action shape, for the conditions check before the write (`existing` is this attempt's first read).
      nextActionShapeForConditions = { actionType: nextActionType, actionConfig: persistedNextActionConfig, actions: persistedNextActions, allActions: actionsForValidation }
      if (stampedUpdate?.stampedTopLevel) stampedConfigRewrite = persistedNextActionConfig
      if (stampedUpdate?.stampedActions) stampedActionsRewrite = persistedNextActions
      await assertRuleReferences(this.queryFn, sheetId, {
        trigger_config: input.triggerConfig !== undefined ? input.triggerConfig : existing.trigger_config,
        action_type: nextActionType,
        action_config: persistedNextActionConfig,
        actions: persistedNextActions,
        conditions: input.conditions !== undefined ? input.conditions : existing.conditions,
      }, actionsForValidation, { before: existing, switchedOn: !existing.enabled && input.enabled === true })
      // S3 fix round 2 (F2): the same overview refusal as createRule, on every action-shaped edit.
      const overviewWritebackError = await validateStockPrepOverviewResultWritebackTargets(
        this.queryFn as StockPreparationOverviewQueryFn,
        nextActionType,
        normalizedNextActionConfig,
        actionsForValidation,
        sheetId,
      )
      if (overviewWritebackError) {
        throw new AutomationRuleValidationError(overviewWritebackError, STOCK_PREP_OVERVIEW_READ_ONLY_CODE)
      }
      const linkValidationError = await validateDingTalkAutomationLinks(
        this.queryFn,
        sheetId,
        nextActionType,
        normalizedNextActionConfig,
        actionsForValidation,
      )
      if (linkValidationError) throw new AutomationRuleValidationError(linkValidationError)

      if (legacyNormalizedUpdate.changed) {
        legacyActionTypeRewrite = nextActionType
        legacyActionConfigRewrite = persistedNextActionConfig
      }
      if (input.actionConfig !== undefined) normalizedActionConfigForUpdate = persistedNextActionConfig
      if (input.actions !== undefined) normalizedActionsForUpdate = Array.isArray(input.actions) ? persistedNextActions : null
      if (input.executionMode !== undefined) normalizedExecutionModeForUpdate = nextExecutionMode
    }

    if (input.name !== undefined) updates.name = input.name
    if (input.triggerType !== undefined) updates.trigger_type = input.triggerType
    if (input.triggerConfig !== undefined) updates.trigger_config = JSON.stringify(input.triggerConfig)
    if (input.actionType !== undefined) updates.action_type = input.actionType
    if (input.actionConfig !== undefined) updates.action_config = JSON.stringify(normalizedActionConfigForUpdate ?? input.actionConfig)
    if (legacyActionTypeRewrite !== undefined) {
      // F9: rewrite BOTH columns. Writing only the canonical type would leave the v0 config shape
      // ({fieldId,value}) under update_record, which toExecutorRule can no longer repair (a canonical
      // type is not normalized on read).
      updates.action_type = legacyActionTypeRewrite
      updates.action_config = JSON.stringify(legacyActionConfigRewrite ?? {})
    }
    // R-69 1b-ii: a re-stamped binding is persisted whichever columns the caller sent.
    if (stampedConfigRewrite !== undefined) updates.action_config = JSON.stringify(stampedConfigRewrite)
    if (stampedActionsRewrite !== undefined) updates.actions = stampedActionsRewrite ? JSON.stringify(stampedActionsRewrite) : null
    if (input.enabled !== undefined) updates.enabled = input.enabled
    if (input.conditions !== undefined) updates.conditions = input.conditions ? JSON.stringify(input.conditions) : null
    if (input.actions !== undefined) updates.actions = normalizedActionsForUpdate ? JSON.stringify(normalizedActionsForUpdate) : null
    if (input.executionMode !== undefined) updates.execution_mode = normalizedExecutionModeForUpdate ?? normalizeExecutionMode(input.executionMode)

    // W (date-reminder): validate a RESULTING schedule.date_field trigger at the SAVE boundary — fires when the
    // trigger type/config is being changed and the result is a date_field rule (explicit type, or a config
    // change on an existing date_field rule). Mirrors createRule's gate so the API can't bypass the UI contract.
    if (input.triggerType !== undefined || input.triggerConfig !== undefined) {
      const existingForTrigger = await readStoredRule()
      existingRuleSnapshot = existingForTrigger
      if (!existingForTrigger || existingForTrigger.sheet_id !== sheetId) return null
      const nextTriggerType = input.triggerType ?? existingForTrigger.trigger_type
      const nextTriggerConfig = input.triggerConfig !== undefined ? input.triggerConfig : existingForTrigger.trigger_config
      const dateTriggerError = await this.validateDateFieldTriggerAtSave(
        sheetId,
        nextTriggerType,
        nextTriggerConfig as Record<string, unknown> | null,
      )
      if (dateTriggerError) throw new AutomationRuleValidationError(dateTriggerError)

      const cronTriggerError = this.validateCronTriggerAtSave(
        nextTriggerType,
        nextTriggerConfig as Record<string, unknown> | null,
      )
      if (cronTriggerError) throw new AutomationRuleValidationError(cronTriggerError)

      // schedule.interval: convert intervalMinutes to the stored intervalMs and refuse a period that would
      // never be armed. Done here, not in parseUpdateRuleInput, because only this block knows the RESULTING
      // type: a PATCH may omit triggerType (config-only edit of a stored interval rule) or switch to interval
      // without a config. Overwrites the plain trigger_config set above, as the date_field branch does.
      // Minutes win only in a config this request SENT. When the config falls back to the STORED one (no
      // triggerConfig in the PATCH), the read precedence applies: a numeric stored intervalMs is what has been
      // running, so it stays and a stale stored intervalMinutes is dropped; a minutes-only row still converts.
      if (nextTriggerType === 'schedule.interval') {
        let intervalConfig = nextTriggerConfig as Record<string, unknown> | null
        if (input.triggerConfig === undefined && isRecord(intervalConfig) && typeof intervalConfig.intervalMs === 'number') {
          const { intervalMinutes: _staleMinutes, ...storedWithoutMinutes } = intervalConfig
          intervalConfig = storedWithoutMinutes
        }
        updates.trigger_config = JSON.stringify(normalizeIntervalTriggerConfigAtSave(nextTriggerType, intervalConfig))
      }

      const inboundWebhookError = validateInboundWebhookTriggerAtSave(
        nextTriggerType,
        nextTriggerConfig as Record<string, unknown> | null,
      )
      if (inboundWebhookError) throw new AutomationRuleValidationError(inboundWebhookError)

      // R-69 1b-ii: a trigger-only edit of a rule that carries run_integration_job keeps the coupling
      // (schedule.cron + a present IANA timezone). Action-shaped edits already ran the full gate above.
      if (!shouldValidateActions) {
        const couplingError = this.runIntegrationJobTriggerCouplingError(
          nextTriggerType,
          nextTriggerConfig as Record<string, unknown> | null,
          existingForTrigger.action_type,
          (existingForTrigger.action_config ?? null) as Record<string, unknown> | null,
          existingForTrigger.actions ?? null,
        )
        if (couplingError) throw new AutomationRuleValidationError(couplingError)
      }

      // SERVER-SET activation floor: when the RESULT is a date_field rule, persist `effectiveAt`. Converting
      // INTO date_field (prev type differs) activates NOW; staying date_field (config edit) PRESERVES the
      // existing activation (fall back to created_at for pre-fix rules) so an edit never re-opens backfill.
      // (Action-only edits never set updates.trigger_config, so they preserve effectiveAt untouched.)
      // Overwrites the plain trigger_config set above and ignores any client-supplied effectiveAt.
      if (nextTriggerType === 'schedule.date_field') {
        const prevConfig = (existingForTrigger.trigger_config ?? {}) as Record<string, unknown>
        const baseConfig: Record<string, unknown> = { ...((nextTriggerConfig as Record<string, unknown> | null) ?? {}) }
        if (existingForTrigger.trigger_type === 'schedule.date_field') {
          const prevEff =
            typeof prevConfig.effectiveAt === 'string' && prevConfig.effectiveAt
              ? prevConfig.effectiveAt
              : existingForTrigger.created_at
          baseConfig.effectiveAt = prevEff
        } else {
          baseConfig.effectiveAt = new Date().toISOString()
        }
        updates.trigger_config = JSON.stringify(baseConfig)
        if (updates.trigger_type === undefined) updates.trigger_type = nextTriggerType
      }
    }

    // T1-2: a legacy/direct-DB secret-less webhook.received rule must be blocked on ANY edit, not only
    // trigger edits. Otherwise an action-only patch would keep an ingestable-looking rule whose inbound path
    // later has to fail at runtime. Validate the resulting trigger config for every write shape.
    if (
      input.triggerType !== undefined
      || input.triggerConfig !== undefined
      || input.actionType !== undefined
      || input.actionConfig !== undefined
      || input.actions !== undefined
      || input.executionMode !== undefined
      || input.conditions !== undefined
      || input.name !== undefined
      || input.enabled !== undefined
    ) {
      const existingForWebhook = existingRuleSnapshot !== undefined ? existingRuleSnapshot : await readStoredRule()
      existingRuleSnapshot = existingForWebhook
      if (!existingForWebhook || existingForWebhook.sheet_id !== sheetId) return null
      const nextTriggerType = input.triggerType ?? existingForWebhook.trigger_type
      const nextTriggerConfig = (
        input.triggerConfig !== undefined ? input.triggerConfig : existingForWebhook.trigger_config
      ) as Record<string, unknown> | null
      const inboundWebhookError = validateInboundWebhookTriggerAtSave(nextTriggerType, nextTriggerConfig)
      if (inboundWebhookError) throw new AutomationRuleValidationError(inboundWebhookError)
    }

    // T1-3: when the RESULTING rule is approval.completed, validate the full resulting shape (trigger config
    // + actions + conditions + creator permission) whatever subset of fields is edited — an action-only or
    // conditions-only edit must not smuggle a disallowed shape past the save gate.
    if (
      input.triggerType !== undefined
      || input.triggerConfig !== undefined
      || input.actionType !== undefined
      || input.actionConfig !== undefined
      || input.actions !== undefined
      || input.executionMode !== undefined
      || input.conditions !== undefined
      || input.name !== undefined
      || input.enabled !== undefined
    ) {
      const existingForApproval = existingRuleSnapshot !== undefined ? existingRuleSnapshot : await readStoredRule()
      if (!existingForApproval || existingForApproval.sheet_id !== sheetId) return null
      const nextTriggerType = input.triggerType ?? existingForApproval.trigger_type
      const nextTriggerConfig = (
        input.triggerConfig !== undefined ? input.triggerConfig : existingForApproval.trigger_config
      ) as Record<string, unknown> | null
      const nextActionType = input.actionType ?? existingForApproval.action_type
      const nextActionConfig = (input.actionConfig ?? existingForApproval.action_config) as Record<string, unknown>
      const nextActions = input.actions !== undefined ? input.actions : existingForApproval.actions ?? null
      const nextExecutionMode = input.executionMode !== undefined
        ? normalizeExecutionMode(input.executionMode)
        : existingForApproval.execution_mode ?? null
      const nextConditions = input.conditions !== undefined ? input.conditions : existingForApproval.conditions ?? null
      const approvalActions = collectNestedAutomationActions(nextActionType, nextActionConfig, nextActions, nextExecutionMode)
      // An operator must still be able to turn off a rule whose saved target is no longer available.
      if (!shouldValidateActions && !isSwitchOffOnlyUpdate(input)) {
        await assertRuleReferences(this.queryFn, sheetId, {
          trigger_config: nextTriggerConfig, action_type: nextActionType, action_config: nextActionConfig, actions: nextActions, conditions: nextConditions,
        }, approvalActions, { before: existingForApproval, switchedOn: !existingForApproval.enabled && input.enabled === true })
      }
      const previousActionConfig = (existingForApproval.action_config ?? {}) as Record<string, unknown>
      const previousActions = collectNestedAutomationActions(
        existingForApproval.action_type,
        previousActionConfig,
        existingForApproval.actions ?? null,
        existingForApproval.execution_mode ?? null,
      )
      const previousFwbConfirmationHashes = new Set(
        collectFwbActionConfigs(existingForApproval.action_type, previousActionConfig, previousActions)
          .map((config) => typeof config.confirmationHash === 'string' ? config.confirmationHash.trim() : '')
          .filter(Boolean),
      )
      // A-2b: placement gate runs for EVERY resulting shape (a card action smuggled onto a
      // non-task_created rule via a partial update must not survive either).
      const cardPlacementError = validateApprovalCardActionPlacement(nextTriggerType, nextActionType, approvalActions)
      if (cardPlacementError) throw new AutomationRuleValidationError(cardPlacementError)
      if (nextTriggerType === APPROVAL_COMPLETED_TRIGGER || nextTriggerType === APPROVAL_TASK_CREATED_TRIGGER) {
        const approvalCompletedError = await this.validateApprovalCompletedRuleAtSave(
          sheetId,
          nextTriggerType,
          nextTriggerConfig,
          nextActionType,
          approvalActions,
          nextConditions,
          existingForApproval.created_by,
        )
        if (approvalCompletedError) throw new AutomationRuleValidationError(approvalCompletedError)
        const approvalTaskCreatedError = await this.validateApprovalTaskCreatedRuleAtSave(
          sheetId,
          nextTriggerType,
          nextTriggerConfig,
          nextActionType,
          approvalActions,
          nextConditions,
          existingForApproval.created_by,
        )
        if (approvalTaskCreatedError) throw new AutomationRuleValidationError(approvalTaskCreatedError)
      }
      // R-69 1c: the RESULTING integration.run_finished rule passes the same save gate on every write shape, and
      // its binding is re-stamped from the STORED creator and persisted whichever columns the caller sent.
      // R-69 I6d r7, R3 (T-layer default, stated verbatim at INTEGRATION_RUN_EVENT_RETRY_DISABLED_MESSAGE): EXCEPT a
      // write whose only effect is to switch the rule off ({ enabled: false }, no other field) — it changes no shape,
      // re-stamps nothing, and leaves a rule that never fires (dispatch loads enabled rules only), so it does not run
      // this gate: a rule whose creator lost its authority or its tenant can always be switched off. Any other edit
      // (enabled: false WITH another field, enabled: true, a rename …) runs the full gate as before. The acting-user
      // check before the write does not run either way for it (the rule is disabled after the write).
      const runFinishedUpdateConfig = isSwitchOffOnlyUpdate(input) ? null : await this.assertIntegrationRunFinishedRuleAtSave({
        sheetId,
        triggerType: nextTriggerType,
        triggerConfig: nextTriggerConfig,
        actionType: nextActionType,
        nestedActions: approvalActions,
        conditions: nextConditions,
        createdBy: existingForApproval.created_by ?? null,
      })
      if (runFinishedUpdateConfig) {
        updates.trigger_config = JSON.stringify(runFinishedUpdateConfig)
        if (updates.trigger_type === undefined) updates.trigger_type = nextTriggerType
        // The gate built this binding itself, from the stored creator's single active tenant (never a request field).
        runFinishedBindingTenantId = (runFinishedUpdateConfig.binding as { tenantId: string }).tenantId
      }
      // FWB activation: the same fail-closed save gate for every resulting shape of a partial update.
      const fwbUpdateError = await this.validateFwbActionAtSave(
        existingForApproval.sheet_id,
        nextTriggerType,
        nextTriggerConfig,
        nextActionType,
        (nextActionConfig ?? null) as Record<string, unknown> | null,
        approvalActions,
        existingForApproval.created_by,
        authoringActorId,
        previousFwbConfirmationHashes,
        existingForApproval.enabled === false && input.enabled === true,
      )
      if (fwbUpdateError) throw new AutomationRuleValidationError(fwbUpdateError)

      // F9c: the recipient gate runs on the RESULTING rule for EVERY write shape — a rename, a
      // conditions-only edit or an enable/disable toggle (setRuleEnabled routes through updateRule) is
      // still a save of whatever recipients the rule carries. Deliberately NOT gated on
      // `shouldValidateActions`: that would let an existing rule with a typo'd recipient be edited
      // forward forever, which is exactly the state F9b leaves on 222 today. The gate is free for rules
      // without a send_notification (zero DB reads), so unrelated edits pay nothing.
      // The merged pair is folded through normalizeLegacyActionPair first, so a stored v0 `notify` is
      // enumerated as the send_notification it executes as (this block, unlike the shouldValidateActions
      // block above, sees the RAW stored action_type).
      const recipientPair = normalizeLegacyActionPair(
        nextActionType,
        (nextActionConfig ?? null) as Record<string, unknown> | null,
      )
      // In strict mode a rule whose receiver left the organization can still be switched off.
      if (!isMultiOrgStrict() || !isSwitchOffOnlyUpdate(input)) await this.assertNotificationRecipientsAtSave(
        sheetId,
        recipientPair.actionType,
        recipientPair.actionConfig,
        approvalActions,
      )
    }

    // 客户反馈 2026-09-24 #3 (裁定 PR #6074): refuse the RESULTING shape "record.deleted + same-base
    // update/delete/lock of the trigger record" whenever the edit touches the shape — trigger type, action
    // type/config/list, execution mode. Deliberately NOT gated like the T1-2/T1-3 blocks above (every write
    // shape): a rename, a conditions-only or a triggerConfig-only edit, and a pure on/off switch of an EXISTING
    // such rule must still succeed — `setRuleEnabled` routes through this method.
    // #6155 (Ratified-by-default-2026-09-29, reverses one sentence of #6078): an enable-only PATCH
    // (`{ enabled: true }` with none of the five shape fields) is NOT checked either. Switching a rule off and
    // on again must bring back the state it had; the shape does not change; a rule of this shape that is on
    // already runs and the self-targeting action changes no table record (#6078: a delete_record step ends as
    // skipped, an update_record / lock_record step as success). `enabled: true` sent TOGETHER with a
    // shape field is still checked — the shape field alone opens this gate. Existing rules stay loadable and
    // switchable; they cannot be saved forward with this shape.
    if (
      input.triggerType !== undefined
      || input.actionType !== undefined
      || input.actionConfig !== undefined
      || input.actions !== undefined
      || input.executionMode !== undefined
    ) {
      // Every shape above is also a T1-2 shape, so `existingRuleSnapshot` was already fetched there — no
      // extra getRule (unit tests mock getRule as a strict response queue; see the T1-3 note).
      const existingForDeletedTrigger = existingRuleSnapshot !== undefined ? existingRuleSnapshot : await readStoredRule()
      existingRuleSnapshot = existingForDeletedTrigger
      if (!existingForDeletedTrigger || existingForDeletedTrigger.sheet_id !== sheetId) return null
      const nextTriggerType = input.triggerType ?? existingForDeletedTrigger.trigger_type
      const nextPair = normalizeLegacyActionPair(
        input.actionType ?? existingForDeletedTrigger.action_type,
        (input.actionConfig ?? existingForDeletedTrigger.action_config ?? null) as Record<string, unknown> | null,
      )
      const nextActions = input.actions !== undefined ? input.actions : existingForDeletedTrigger.actions ?? null
      const nextExecutionMode = input.executionMode !== undefined
        ? normalizeExecutionMode(input.executionMode)
        : existingForDeletedTrigger.execution_mode ?? null
      const nestedForDeletedTrigger = collectNestedAutomationActions(
        nextPair.actionType,
        (nextPair.actionConfig ?? {}) as Record<string, unknown>,
        nextActions,
        nextExecutionMode,
      )
      const deletedTriggerSelfMutationError = validateDeletedTriggerSelfMutation(
        nextTriggerType,
        nextPair.actionType,
        nextPair.actionConfig,
        nestedForDeletedTrigger,
      )
      if (deletedTriggerSelfMutationError) {
        throw new AutomationRuleValidationError(deletedTriggerSelfMutationError, DELETED_TRIGGER_SELF_MUTATION_CODE)
      }
      // Final review F4 (same gate condition as above, so on/off switches / rename / conditions-only edits still skip it).
      const deletedTriggerSameBaseTargetError = await validateDeletedTriggerSelfMutationTargets(
        sheetId,
        nextTriggerType,
        nextPair.actionType,
        nextPair.actionConfig,
        nestedForDeletedTrigger,
        this.crossBaseWriteTargetResolver(),
      )
      if (deletedTriggerSameBaseTargetError) {
        throw new AutomationRuleValidationError(deletedTriggerSameBaseTargetError, DELETED_TRIGGER_SELF_MUTATION_CODE)
      }
    }

    // R-69 1b-ii (owner-approved 2026-11-11), inside the version-bound save path (I6d): a run_integration_job rule
    // cannot carry conditions — its schedule.cron trigger fires with an EMPTY record, so a condition would skip every
    // fire and no summary would ever be published. ONE check for every update shape that sets the conditions, the
    // trigger or the action; a rename and the on/off switch (setRuleEnabled routes through here) never open it, nor
    // does delete, so an operator can always turn such a rule off; clearing the conditions (null, or an empty group)
    // is allowed. It judges the NEXT stored state: conditions = incoming ?? stored, actions = the shape an
    // action-shaped edit persists, else the stored ones — the stored side always from `boundRule`, this attempt's
    // FIRST read, the very row version the UPDATE below is bound to (F1). A save that changed the row in between
    // makes that UPDATE match nothing, and the next attempt checks the row as it now is: no interleaving of two
    // saves, each legal alone, stores a job rule with conditions.
    if (shouldValidateActions || input.conditions !== undefined || input.triggerType !== undefined || input.triggerConfig !== undefined) {
      // Every shape that opens this check also opened the T1-2 block above, which read the stored row.
      if (!boundRule || boundRule.sheet_id !== sheetId) return null
      const nextShape = nextActionShapeForConditions ?? {
        actionType: boundRule.action_type,
        actionConfig: (boundRule.action_config ?? null) as Record<string, unknown> | null,
        actions: boundRule.actions ?? null,
        allActions: null,
      }
      const { occurrences } = collectRunIntegrationJobOccurrences(nextShape.actionType, nextShape.actionConfig, nextShape.actions, nextShape.allActions)
      if (occurrences.length > 0) {
        const nextConditions = input.conditions !== undefined ? input.conditions : boundRule.conditions ?? null
        const conditionsError = validateRunIntegrationJobConditions(nextConditions)
        if (conditionsError) throw new AutomationRuleValidationError(conditionsError)
      }
      if (ruleCarriesCallConnection(nextShape)) {
        this.assertCallConnectionNextState(
          input.triggerType ?? boundRule.trigger_type,
          (updates.trigger_config !== undefined ? JSON.parse(updates.trigger_config as string) : boundRule.trigger_config) as Record<string, unknown> | null,
          input.conditions !== undefined ? input.conditions : boundRule.conditions ?? null,
        )
      }
    }

    if (Object.keys(updates).length === 0) return this.getRule(ruleId)

    // F1: a write is never sent without the version it was validated against. Not reachable today — every field that
    // puts a key into `updates` also opens the T1-2 block above, which reads the stored row — so this is the
    // fail-closed side of a future edit that breaks that pairing, not a path with a caller.
    if (validatedVersion === undefined || boundRule === undefined) throw new Error('updateRule: no stored rule snapshot was read before the write')

    // R-69 B1 (T-layer default, see RUN_INTEGRATION_JOB_EDITOR_UNAUTHORIZED_CODE): a write that leaves an ENABLED job
    // rule needs the ACTING user's own live job authority — whatever this PATCH touches (a rename, a trigger edit and
    // the on/off switch included; setRuleEnabled routes through here). Judged on THIS attempt's resulting rule: enabled
    // = incoming ?? `boundRule` (this attempt's first read, the row version the UPDATE below is bound to); actions = the
    // shape an action-shaped edit persists (binding re-stamped from the stored creator), else `boundRule`'s. A save that
    // lost a race runs this again on its next attempt, against the row as it then is.
    const resultingShape = nextActionShapeForConditions ?? {
      actionType: boundRule.action_type,
      actionConfig: (boundRule.action_config ?? null) as Record<string, unknown> | null,
      actions: boundRule.actions ?? null,
    }
    // Validate the final shape on *every* edit, including enable and trigger-only patches.
    // A view deleted in the meantime must not prevent switching a rule off.
    if (!isSwitchOffOnlyUpdate(input)) {
      const pair = normalizeLegacyActionPair(resultingShape.actionType, resultingShape.actionConfig)
      const mergeError = await validateBatchRule(this.queryFn, sheetId, input.triggerType ?? boundRule.trigger_type, {
        ...pair, actions: resultingShape.actions,
      })
      if (mergeError) throw new AutomationRuleValidationError(mergeError)
      if (pair.actionType === 'start_approval' && Object.hasOwn(pair.actionConfig, 'mergeRows')) {
        const stamped = await pinMergedApproval(this.queryFn, sheetId, boundRule.created_by, authoringActorId,
          pair.actionConfig, resultingShape.actions, input.actionConfig !== undefined || input.actions !== undefined)
        updates.action_config = JSON.stringify(stamped.actionConfig)
        updates.actions = stamped.actions ? JSON.stringify(stamped.actions) : null
      }
    }
    await this.assertRunIntegrationJobEditorAuthority({
      actorId: authoringActorId,
      enabledAfterWrite: input.enabled !== undefined ? input.enabled : boundRule.enabled !== false,
      actionType: resultingShape.actionType,
      actionConfig: resultingShape.actionConfig,
      actions: resultingShape.actions,
    })
    // R-69 I6d (T-layer default, see INTEGRATION_RUN_FINISHED_EDITOR_UNAUTHORIZED_CODE): a write that leaves an ENABLED
    // integration.run_finished rule needs the ACTING user's own live integration read authority — whatever this PATCH
    // touches (statuses, the send action, a rename, the on/off switch; setRuleEnabled routes through here). Same
    // `enabled` as B1's (incoming ?? `boundRule`); the rule kind and its binding tenant are what the run_finished save
    // gate decided and stamped on THIS attempt (its snapshot differs from `boundRule` only when the row changed in
    // between, and then the UPDATE below matches nothing and the next attempt judges again). After B1's check: a rule
    // is never both kinds (that gate refuses run_integration_job on a run_finished rule), so at most one of the two
    // reads runs, and a pass of one never skips the other.
    await this.assertIntegrationRunFinishedEditorAuthority({
      actorId: authoringActorId,
      enabledAfterWrite: input.enabled !== undefined ? input.enabled : boundRule.enabled !== false,
      bindingTenantId: runFinishedBindingTenantId,
    })
    // iPaaS S3-a1: likewise for call_connection — whatever this PATCH touches, an ENABLED rule is left behind only by
    // a user who may use its connection operations themself. An edit of the actions asks that of a disabled rule too:
    // it was just described with the CREATOR's access, and the answer goes back to this user.
    const enabledAfterWrite = input.enabled ?? (boundRule.enabled !== false)
    if (nextActionShapeForConditions && (!authoringActorId || authoringActorId !== boundRule.created_by)) {
      const firstRead = topLevelSteps(resultingShape).find((step) => step.type === CALL_CONNECTION_ACTION_TYPE)
      if (firstRead && parsePersistedCallConnectionConfig(firstRead.config)?.rowInput?.forEditors
        && (resultingShape.actionType !== boundRule.action_type || !isDeepStrictEqual(resultingShape.actionConfig, boundRule.action_config)
          || !isDeepStrictEqual(resultingShape.actions, boundRule.actions))) {
        throw new AutomationRuleValidationError(ROW_FILL_CREATOR_ONLY.message, ROW_FILL_CREATOR_ONLY.code)
      }
    }
    if (nextActionShapeForConditions || enabledAfterWrite) {
      const refusal = await gateCallConnectionActor(authoringActorId, resultingShape, this.callConnectionReadDeps('save'), boundRule.created_by)
        ?? (input.enabled === true && !nextActionShapeForConditions
          ? await gateCallConnectionEnable({ sheetId: boundRule.sheet_id, shape: resultingShape }, this.queryFn)
          : null)
      if (refusal) throw new AutomationRuleValidationError(refusal.message, refusal.code)
      this.assertMayRunUnattended(enabledAfterWrite, resultingShape)
    }

    // F1: the row version moves strictly forward with every write, in the statement that writes it (see updateRule).
    const stampedAt = new Date().toISOString()
    updates.updated_at = sql`GREATEST(${stampedAt}::timestamptz, date_trunc('milliseconds', updated_at) + interval '1 millisecond')`

    const result = await this.db
      .updateTable('automation_rules')
      .set(updates as never)
      .where('id', '=', ruleId)
      .where('sheet_id', '=', sheetId)
      // F1: only the version this attempt validated against (both sides to the millisecond: the snapshot is a JS date).
      .where(sql<boolean>`date_trunc('milliseconds', updated_at) = date_trunc('milliseconds', ${validatedVersion}::timestamptz)`)
      .returningAll()
      .execute()

    // F1: no row at that version — it was changed, moved or deleted after this attempt read it. Nothing was written.
    // Which of the three is the next attempt's first read to say (a rule that is gone answers null there, as before).
    if (result.length === 0) return RULE_WRITE_LOST_RACE

    const rule = this.mapRow(result[0])

    // Re-register with scheduler if trigger changed
    this.unregisterSchedule(ruleId)
    if (rule.enabled) this.registerSchedule(rule)

    return rule
  }

  /**
   * Delete an automation rule.
   * Returns true if deleted, false if not found.
   */
  async deleteRule(ruleId: string, sheetId: string): Promise<boolean> {
    const result = await this.db
      .deleteFrom('automation_rules')
      .where('id', '=', ruleId)
      .where('sheet_id', '=', sheetId)
      .execute()

    const deleted = result.length > 0 && Number(result[0].numDeletedRows) > 0
    if (deleted) {
      this.unregisterSchedule(ruleId)
    }
    return deleted
  }

  /**
   * Enable or disable a rule through the same resulting-shape validation as every other edit — except the
   * record-deleted self-mutation shape check, which a pure on/off switch does not run (#6155).
   */
  async setRuleEnabled(
    ruleId: string,
    sheetId: string,
    enabled: boolean,
    authoringActorId?: string | null,
  ): Promise<AutomationRule | null> {
    return this.updateRule(ruleId, sheetId, { enabled }, authoringActorId)
  }

  // ── Schedule registration ───────────────────────────────────────────────

  /**
   * Register all scheduled rules from a given sheet.
   */
  async registerScheduledRules(sheetId: string): Promise<void> {
    const rules = await this.loadEnabledRules(sheetId)
    for (const rule of rules) {
      if (
        rule.trigger_type === 'schedule.cron' ||
        rule.trigger_type === 'schedule.interval' ||
        rule.trigger_type === 'schedule.date_field'
      ) {
        this.scheduler.register(toExecutorRule(rule))
      }
    }
  }

  /**
   * Load all enabled rules across all sheets and register scheduled ones.
   * Called on startup.
   *
   * When a scheduler leader-lock is configured, we `await` the initial
   * election verdict before registering rules so non-leaders never create
   * duplicate timers between startup and the first `isLeader` decision.
   */
  async loadAndRegisterAllScheduled(): Promise<void> {
    await this.scheduler.ready

    const rows = await this.db
      .selectFrom('automation_rules')
      .selectAll()
      .where('enabled', '=', true)
      .where('trigger_type', 'in', ['schedule.cron', 'schedule.interval', 'schedule.date_field'])
      .execute()

    // Q4 (T2-5 migration risk A): now that the persisted cron timezone is HONORED, a non-UTC rule that
    // previously fired in UTC will shift its firing time. Collect those rules so operators get a one-time
    // startup audit naming exactly which rules change (sheetId, ruleId, tz) — emitted after registration.
    const nonUtcCronAudit: Array<{ sheetId: string; ruleId: string; timezone: string }> = []

    for (const row of rows) {
      const rule = this.mapRow(row)
      this.scheduler.register(toExecutorRule(rule))
      if (rule.trigger_type === 'schedule.cron') {
        const cfg = (rule.trigger_config ?? null) as Record<string, unknown> | null
        const tzRaw = cfg && typeof cfg.timezone === 'string' ? cfg.timezone.trim() : ''
        if (tzRaw && tzRaw !== 'UTC' && tzRaw !== 'Etc/UTC') {
          nonUtcCronAudit.push({ sheetId: rule.sheet_id, ruleId: rule.id, timezone: tzRaw })
        }
      }
    }

    if (rows.length > 0) {
      logger.info(`Registered ${rows.length} scheduled automation rule(s) on startup`)
    }

    this.scheduler.startBatchWorker(() => this.batchWorker.scan())
    if (nonUtcCronAudit.length > 0) {
      logger.warn(
        `T2-5 timezone audit: ${nonUtcCronAudit.length} enabled non-UTC cron rule(s) now honor their persisted timezone (firing time shifts from UTC):`,
      )
      for (const a of nonUtcCronAudit) {
        logger.warn(`  cron rule ${a.ruleId} (sheet ${a.sheetId}) timezone=${a.timezone}`)
      }
    }
  }

  /**
   * Register a single rule for scheduling (called on rule create/update).
   */
  registerSchedule(rule: AutomationRule): void {
    const execRule = toExecutorRule(rule)
    if (
      execRule.trigger.type === 'schedule.cron' ||
      execRule.trigger.type === 'schedule.interval' ||
      execRule.trigger.type === 'schedule.date_field'
    ) {
      this.scheduler.register(execRule)
    }
  }

  /**
   * Delete old date-reminder claim rows. This is an ops/test seam and is intentionally keyed by `fired_at`
   * (ledger age), not `occurrence_ts` (the record-relative reminder instant).
   */
  async sweepDateReminderLedger(nowMs = Date.now()): Promise<number> {
    const cutoffIso = dateReminderLedgerRetentionCutoffIso(nowMs)
    const deleted = await sql<{ count: number | string }>`
      WITH deleted AS (
        DELETE FROM meta_automation_date_reminder_fires
         WHERE fired_at < ${cutoffIso}
        RETURNING 1
      )
      SELECT count(*)::int AS count FROM deleted
    `.execute(this.db)
    return Number(deleted.rows[0]?.count ?? 0)
  }

  /**
   * Opportunistic ledger aging: any active date-reminder scan sweeps at most once/day per process. This avoids
   * a second scheduler while still bounding the long-lived dedupe ledger. Cleanup is best-effort; a retention
   * failure must never block reminder delivery.
   */
  private async sweepDateReminderLedgerIfDue(nowMs: number): Promise<void> {
    if (nowMs - this.lastDateReminderLedgerSweepMs < DATE_REMINDER_LEDGER_SWEEP_INTERVAL_MS) return
    this.lastDateReminderLedgerSweepMs = nowMs
    try {
      const deleted = await this.sweepDateReminderLedger(nowMs)
      if (deleted > 0) {
        logger.info(`Date-reminder ledger retention swept ${deleted} old row(s)`)
      }
    } catch (err) {
      logger.warn('Date-reminder ledger retention sweep failed; continuing reminder scan', describeLookupError(err))
    }
  }

  /**
   * Delete old event-driven claim rows. These rows are not audit records; they only need to outlive the
   * maximum expected redelivery window, so T2-6 keeps a short seven-day retention.
   */
  async sweepEventDedupLedger(nowMs = Date.now()): Promise<number> {
    const cutoffIso = eventDedupRetentionCutoffIso(nowMs)
    const deleted = await sql<{ count: number | string }>`
      WITH deleted AS (
        DELETE FROM meta_automation_event_fires
         WHERE fired_at < ${cutoffIso}
        RETURNING 1
      )
      SELECT count(*)::int AS count FROM deleted
    `.execute(this.db)
    return Number(deleted.rows[0]?.count ?? 0)
  }

  private kickEventDedupLedgerSweepIfDue(nowMs: number): void {
    if (nowMs - this.lastEventDedupLedgerSweepMs < EVENT_DEDUP_LEDGER_SWEEP_INTERVAL_MS) return
    this.lastEventDedupLedgerSweepMs = nowMs
    void this.sweepEventDedupLedger(nowMs)
      .then((deleted) => {
        if (deleted > 0) {
          logger.info(`Automation event dedup ledger retention swept ${deleted} old row(s)`)
        }
      })
      .catch((err) => {
        logger.warn('Automation event dedup ledger retention sweep failed; continuing event handling', err instanceof Error ? err : undefined)
      })
  }

  /**
   * #4196 §5: terminal class-A claim rows have the same fixed seven-day horizon as retry eligibility.
   * The strict `<` cutoff matches the inclusive retry-window boundary.
   */
  async sweepAutomationRetryLedger(nowMs = Date.now()): Promise<number> {
    const cutoffIso = automationRetryLedgerRetentionCutoffIso(nowMs)
    const deleted = await this.queryFn(
      `WITH deleted AS (
         DELETE FROM meta_automation_action_applied
          WHERE applied_at < $1::timestamptz
         RETURNING 1
       )
       SELECT count(*)::int AS count FROM deleted`,
      [cutoffIso],
    )
    return Number((deleted.rows[0] as { count?: number | string } | undefined)?.count ?? 0)
  }

  /** Opportunistic and best-effort: retry correctness and latency must not depend on retention availability. */
  private kickAutomationRetryLedgerSweepIfDue(nowMs: number): void {
    if (nowMs - this.lastAutomationRetryLedgerSweepMs < AUTOMATION_RETRY_LEDGER_SWEEP_INTERVAL_MS) return
    this.lastAutomationRetryLedgerSweepMs = nowMs
    void this.sweepAutomationRetryLedger(nowMs)
      .then((deleted) => {
        if (deleted > 0) {
          logger.info(`Automation retry ledger retention swept ${deleted} old row(s)`)
        }
      })
      .catch((err) => {
        logger.warn('Automation retry ledger retention sweep failed; continuing retry', err instanceof Error ? err : undefined)
      })
  }

  private async claimEventDelivery(ruleId: string, dedupKey: string): Promise<boolean> {
    const claim = await sql<{ dedup_key: string }>`
      INSERT INTO meta_automation_event_fires (rule_id, dedup_key)
      VALUES (${ruleId}, ${dedupKey})
      ON CONFLICT DO NOTHING
      RETURNING dedup_key
    `.execute(this.db)
    return claim.rows.length > 0
  }

  /**
   * S6 (durable-delivery flag ON only): claim the (rule, dedup) with a reclaimable LEASE instead of the
   * permanent tombstone, so a crash BETWEEN the claim and `executeRule` finishing leaves the row RECLAIMABLE
   * rather than dropping the work forever (design lock §Layer-1 window-2). Returns `{ fence }` when THIS caller
   * owns the claim — a fresh row (fence 1) OR a reclaimed EXPIRED lease (fence bumped) — or `'skip'` when the
   * row is already `done` (delivered) or held by a LIVE lease (another worker owns it; do NOT double-run).
   * The claimer must `markEventDeliveryDone(ruleId, dedupKey, fence)` after `executeRule` succeeds; a zombie
   * whose fence is stale loses the fence-CAS there (single-writer persisted state). Flag OFF still uses the
   * legacy tombstone `claimEventDelivery` above — byte-neutral: the #4413 migration's `status DEFAULT 'done'`
   * makes every legacy tombstone row read as delivered, so the two paths interoperate on the shared table.
   */
  /**
   * Run `run` under the event-dedup ledger, choosing the S6 lease flow when durable delivery is enabled and
   * the legacy tombstone flow otherwise. Both return early (do nothing) when the delivery is already claimed
   * by someone else / already done. The lease flow marks the row `done` (fence-CAS) only AFTER `run` succeeds;
   * if `run` throws, the lease is left to expire so the next scan reclaims it (window-2 fix). Flag OFF is
   * byte-neutral (legacy at-most-once tombstone). Lease semantics live in automation-event-fires-lease.ts.
   */
  private async runWithEventDedup(ruleId: string, dedupKey: string, run: () => Promise<unknown>, env: NodeJS.ProcessEnv = process.env): Promise<void> {
    if (!isDurableDeliveryEnabled(env)) {
      const claimed = await this.claimEventDelivery(ruleId, dedupKey)
      if (!claimed) return
      await run()
      return
    }
    const lease = await claimEventFiresLease(this.db, ruleId, dedupKey, EVENT_DELIVERY_LEASE_MS)
    if (lease === 'done') return
    if (lease === 'busy') {
      // Composed-timing hole (sink audit 2026-07-17): the outbox lease can expire before this sink lease, so
      // a crashed worker's redelivery lands while the dead worker's sink lease is still LIVE. Returning here
      // would resolve the delivery `done` and PERMANENTLY drop the work; running would double-run a live
      // holder. Throw retryably instead — the dispatch loop's backoff outlives the sink lease, and the next
      // redelivery reclaims (crashed holder) or reads `done` (live holder finished).
      throw new DurableSinkBusyError('event_fires', `${ruleId}:${dedupKey}`)
    }
    await run()
    await markEventFiresDone(this.db, ruleId, dedupKey, lease.fence)
  }

  /**
   * Date-reminder scan (`schedule.date_field`). For each record in the rule's sheet whose date field yields a
   * DUE occurrence, claim it in the idempotency ledger and fire the rule once with the record as context.
   *
   * Idempotency = claim-then-fire (AT-MOST-ONCE): INSERT the (rule, record, occurrence) row ON CONFLICT DO
   * NOTHING and fire ONLY when the insert won. A crash between claim and fire drops that one reminder — the
   * documented at-most-once semantic, preferable to at-least-once double-reminders. `isDateReminderDue`
   * bounds the lower edge so a fresh rule over historical records never backfill-blasts, and `occurrence` is a
   * pure, day-bucketed function of the record's date value + config (never NOW) → the dedup key is stable
   * across ticks. The coarse date-value range pushes the scan into SQL (ISO date strings sort
   * chronologically, so a string BETWEEN works without a cast that could throw on legacy data).
   *
   * The fire payload mirrors the record.* shape (`{ recordId, data }`) the executor maps to
   * `context.recordData`, so downstream actions (e.g. send_notification) resolve record fields normally.
   */
  private async evaluateDateReminders(rule: ExecutorRule): Promise<void | 'retry'> {
    const config = rule.trigger.config as Partial<ScheduleDateFieldConfig>
    // TRIM to match validateDateFieldTriggerAtSave (which trims before its field lookup): otherwise a rule
    // saved via direct API with a whitespace-padded dateFieldId passes save but silently no-ops at scan (the
    // type read + the `data ->> dateFieldId` candidates key both miss). Parity keeps "saved ⇒ scans".
    const dateFieldId = typeof config.dateFieldId === 'string' ? config.dateFieldId.trim() : ''
    if (
      !dateFieldId ||
      typeof config.offsetDays !== 'number' ||
      (config.direction !== 'before' && config.direction !== 'after')
    ) {
      logger.warn(`Rule ${rule.id}: invalid schedule.date_field config — skipping scan`)
      return
    }

    // Q6 runtime defense: a persisted-junk timezone (e.g. a direct-DB write that bypassed the save validator)
    // must NOT throw in the scan loop — the pure occurrence math degrades to UTC bucketing. Surface it once so
    // operators notice the mis-config, then proceed (the rule still fires, just in UTC).
    if (
      typeof config.timezone === 'string' &&
      config.timezone.trim() &&
      config.timezone.trim() !== 'UTC' &&
      config.timezone.trim() !== 'Etc/UTC' &&
      !isValidIanaTimeZone(config.timezone.trim())
    ) {
      logger.warn(`Rule ${rule.id}: invalid date-reminder timezone '${config.timezone}' — falling back to UTC bucketing`)
    }

    const nowMs = Date.now()
    await this.sweepDateReminderLedgerIfDue(nowMs)
    // DR-D: fixed grace window (decoupled from any per-rule cadence) — bounds backfill + missed-tick catch-up.
    const scanWindowMs = DATE_REMINDER_GRACE_WINDOW_MS
    const createdAtMs = new Date(rule.createdAt).getTime()
    const ruleCreatedAtMs = Number.isNaN(createdAtMs) ? 0 : createdAtMs
    // FLOOR = max(createdAt, effectiveAt): a rule CONVERTED into date_field carries a server-set `effectiveAt`
    // (its activation), so it never backfills occurrences from before the conversion even though its row
    // createdAt is old. Falls back to createdAt for pre-fix date_field rules.
    const ruleFloorMs = dateReminderFloorMs(ruleCreatedAtMs, config.effectiveAt)
    const { loIso, hiIso } = dateReminderCandidateDateRange(nowMs, config, scanWindowMs)

    // FLOATING-DAY semantics: a `date`-type field stores a bare 'YYYY-MM-DD' (date-only, no instant), so its
    // calendar day must NOT be re-zoned (that fires a civil day early in a negative-offset tz). A `dateTime`
    // field is a real instant and keeps instant→local-day semantics. Read the field's type ONCE per scan
    // (mirrors validateDateFieldTriggerAtSave) — not per record.
    //   • Field GONE (no row) or NO LONGER date/dateTime (retyped to string/etc.) → SKIP. The record JSONB can
    //     retain the stale key after a field delete/retype, so `data ->> dateFieldId` may still match — we must
    //     NOT rely on "candidates matches nothing" and fire reminders for what is no longer a date trigger.
    //   • THROWN read (transient DB fault) → scan nothing and ask for a retry: degrading to instant would, for a
    //     date-type field in a negative-offset tz, emit the day-EARLY occurrence as a spurious wrong-day reminder.
    let floating = false
    try {
      const ftRes = await this.queryFn('SELECT type FROM meta_fields WHERE sheet_id = $1 AND id = $2', [
        rule.sheetId,
        dateFieldId,
      ])
      const ft = (ftRes.rows as Array<{ type?: unknown }>)[0]?.type
      if (ft !== 'date' && ft !== 'dateTime') {
        logger.warn(`Rule ${rule.id}: date field ${dateFieldId} is missing or no longer date/dateTime — skipping scan`)
        return
      }
      floating = ft === 'date'
    } catch (err) {
      logger.warn(`Rule ${rule.id}: date-field type read failed`, describeLookupError(err))
      return 'retry'
    }

    // Coarse SQL pre-filter: only records whose date field falls in the window can produce a due occurrence.
    const candidates = await sql<{ id: string; data: Record<string, unknown> | string | null }>`
      SELECT id, data
        FROM meta_records
       WHERE sheet_id = ${rule.sheetId}
         AND data ->> ${dateFieldId} IS NOT NULL
         AND data ->> ${dateFieldId} BETWEEN ${loIso} AND ${hiIso}
    `.execute(this.db)

    let fired = 0
    for (const rec of candidates.rows) {
      const data: Record<string, unknown> =
        typeof rec.data === 'string' ? (JSON.parse(rec.data) as Record<string, unknown>) : (rec.data ?? {})
      const occurrence = computeDateReminderOccurrence(data[dateFieldId], config, { floating })
      if (!occurrence) continue
      if (!isDateReminderDue(occurrence, nowMs, scanWindowMs, ruleFloorMs)) continue

      // Claim-then-fire: insert the dedup row; fire ONLY if WE won the insert (at-most-once).
      const claim = await sql<{ record_id: string }>`
        INSERT INTO meta_automation_date_reminder_fires (rule_id, record_id, occurrence_ts)
        VALUES (${rule.id}, ${rec.id}, ${occurrence})
        ON CONFLICT DO NOTHING
        RETURNING record_id
      `.execute(this.db)
      if (claim.rows.length === 0) continue // a prior tick / replica already fired this occurrence

      await this.executeRule(rule, {
        recordId: rec.id,
        data,
        sheetId: rule.sheetId,
        occurrenceTs: occurrence,
        _triggeredBy: 'date_reminder',
      })
      fired += 1
    }
    if (fired > 0) {
      logger.info(`Date-reminder rule ${rule.id}: fired ${fired} reminder(s)`)
    }
  }

  /**
   * Run ONE date-reminder scan for a single rule immediately — an ops "run now" / diagnostics hook (and the
   * deterministic test seam, since the scheduler's setInterval cadence is not test-friendly). Loads the rule
   * and, only if it is a `schedule.date_field` rule, runs the scan → claim → fire pass once. No-op otherwise.
   */
  async runDateReminderScanNow(ruleId: string): Promise<void> {
    const rule = await this.getRule(ruleId)
    if (!rule) return
    // A DISABLED rule does not fire via the scheduler: createRule / updateRule / the boot loader register only
    // enabled rules (registerSchedule itself does NOT look at `enabled`), and the scheduled lane re-reads the
    // stored flag at fire start. This deterministic ops/test seam honors the same gate so a disabled rule
    // can't be made to fire through this path.
    if (!rule.enabled) return
    const execRule = toExecutorRule(rule)
    if (execRule.trigger.type !== 'schedule.date_field') return
    // Like the timer: a scan for an organization that is not active would use up the reminders of its return.
    if (isMultiOrgStrict() && !(await this.actingForRules(rule.sheet_id)).actingOrgId) return
    await this.evaluateDateReminders(execRule)
  }

  /**
   * F9c SAVE-BOUNDARY recipient gate — throws AutomationRuleValidationError (→ 400 + code) or returns.
   *
   * SAME FUNCTION, SAME SET as the execution path, by construction and not by description:
   *   - shaping  : `normalizeNotificationRecipients` (automation-executor.ts:872, exported for this)
   *   - roster   : `loadSheetMemberUserIdSet(queryFn, sheetId)` (permission-service.ts:611) — the same
   *                call `AutomationExecutor.checkNotificationRecipients` and the button route
   *                (routes/multitable-button.ts:243) make. The executor passes `context.sheetId` (the
   *                TRIGGERING sheet, which for a rule-driven execution is the sheet the rule is
   *                registered on); this gate passes that same sheet id.
   * WHAT THIS DOES AND DOES NOT PROVE: both directions stay time-dependent, because membership can
   * change between save and fire. A save that passes here can still fail at run time (the recipient was
   * deactivated since), and a save refused here could become deliverable later (someone grants the
   * recipient multitable:read). The claim is only the useful one: at SAVE time the author is told,
   * instead of finding out on the first live trigger with every later action skipped.
   *
   * FAIL-CLOSED, three ways: no send_notification ⇒ zero DB reads (an unrelated edit must not pay for,
   * or be blocked by, a roster read); a roster that resolves to zero rows is the EMPTY set ⇒ every
   * recipient is outside it; a roster read that THROWS never yields a set ⇒ ROSTER_UNAVAILABLE. No
   * branch falls through to the write. Missing `queryFn` is a wiring bug (production injects it at
   * automation-service.ts:1067 from index.ts:3686), never a reason to skip the check.
   *
   * VALUES-FREE LOGS: counts only. The rejected ids travel in the 400 body (the author needs them),
   * never into the server log.
   */
  private async assertNotificationRecipientsAtSave(
    sheetId: string,
    actionType: string,
    actionConfig: Record<string, unknown> | null | undefined,
    actions: ReadonlyArray<AutomationAction> | null | undefined,
  ): Promise<void> {
    const groups = collectNotificationRecipientGroupsAtSave(actionType, actionConfig, actions)
    if (groups.length === 0) return

    // Empty AFTER normalization (missing / non-array / whitespace-only entries) is the execution
    // path's NO_RECIPIENTS, raised here before any DB read so it costs nothing and never depends on
    // roster availability.
    if (groups.some((recipients) => recipients.length === 0)) {
      throw new AutomationRuleValidationError(AUTOMATION_NO_RECIPIENTS_ERROR, 'NO_RECIPIENTS')
    }

    const requested: string[] = []
    const seen = new Set<string>()
    for (const group of groups) {
      for (const userId of group) {
        if (seen.has(userId)) continue
        seen.add(userId)
        requested.push(userId)
      }
    }

    const queryFn = this.queryFn
    if (typeof queryFn !== 'function') {
      logger.warn('[automation.save] recipient roster sink unavailable; rule save refused', {
        sheetId,
        requested: requested.length, // counts only — never the ids
      })
      throw new AutomationRuleValidationError(AUTOMATION_SAVE_ROSTER_UNAVAILABLE_ERROR, 'ROSTER_UNAVAILABLE')
    }

    // Strict mode tells the two apart: who is no member of the organization is a wrong reference, like anywhere else. A
    // member who may not be picked for this sheet is refused below, in the words of compatibility mode.
    await assertPrincipals(queryFn, { sheetId }, { userIds: requested })

    let memberSet: Set<string>
    try {
      memberSet = await loadSheetMemberUserIdSet(queryFn, sheetId)
    } catch (err) {
      logger.warn('[automation.save] recipient roster unreadable; rule save refused', {
        sheetId,
        requested: requested.length,
        error: err instanceof Error ? err.name : 'unknown',
      })
      throw new AutomationRuleValidationError(AUTOMATION_SAVE_ROSTER_UNAVAILABLE_ERROR, 'ROSTER_UNAVAILABLE')
    }

    const rejected = requested.filter((userId) => !memberSet.has(userId))
    if (rejected.length > 0) {
      logger.warn('[automation.save] recipients rejected: outside selectable-people roster', {
        sheetId,
        requested: requested.length,
        rejected: rejected.length, // counts only — the ids go to the AUTHOR, not to the log
      })
      throw new AutomationRuleValidationError(
        automationSaveRecipientNotAuthorizedMessage(rejected),
        'RECIPIENT_NOT_AUTHORIZED',
      )
    }
  }

  /**
   * Date-reminder SAVE-boundary validator — sink the editor's date-field contract into createRule/updateRule
   * so a direct API / import / script write cannot persist a `schedule.date_field` rule that looks saved but
   * silently skips or mis-fires at scan. Returns a validation-error string (→ AutomationRuleValidationError →
   * 400) or null. No-op for any other trigger type.
   *
   * Enforces: dateFieldId EXISTS on this sheet AND is a `date`/`dateTime` field (not an arbitrary string
   * field that happens to parse); offsetDays is a finite non-negative integer; direction ∈ {before, after};
   * timeOfDay (if given) is HH:mm; timezone (if given) must be a valid IANA zone — T2-5 made date_field
   * timezone-aware, so a non-UTC tz is now HONORED (local-date bucketing), no longer rejected. Invalid
   * IANA strings are rejected at save; a persisted-junk tz reaching the scanner falls back to UTC + warn
   * (never throws), so the saved rule's behavior still matches its config.
   */
  private async validateDateFieldTriggerAtSave(
    sheetId: string,
    triggerType: string,
    triggerConfig: Record<string, unknown> | null | undefined,
  ): Promise<string | null> {
    if (triggerType !== 'schedule.date_field') return null
    const cfg = isRecord(triggerConfig) ? triggerConfig : {}

    const dateFieldId = typeof cfg.dateFieldId === 'string' ? cfg.dateFieldId.trim() : ''
    if (!dateFieldId) return 'schedule.date_field requires a dateFieldId'

    if (cfg.direction !== 'before' && cfg.direction !== 'after') {
      return "schedule.date_field direction must be 'before' or 'after'"
    }

    const offsetDays = cfg.offsetDays
    if (
      typeof offsetDays !== 'number' ||
      !Number.isFinite(offsetDays) ||
      !Number.isInteger(offsetDays) ||
      offsetDays < 0
    ) {
      return 'schedule.date_field offsetDays must be a non-negative integer'
    }
    // Magnitude cap (fail-closed): an absurd offset (e.g. 1e12) overflows the candidate-range math's
    // `new Date(ms).toISOString()` with a RangeError and aborts the whole scan for the rule. Bound it at save.
    if (offsetDays > MAX_DATE_REMINDER_OFFSET_DAYS) {
      return `schedule.date_field offsetDays must be at most ${MAX_DATE_REMINDER_OFFSET_DAYS} days`
    }

    if (cfg.timeOfDay !== undefined && cfg.timeOfDay !== null && cfg.timeOfDay !== '') {
      const t = typeof cfg.timeOfDay === 'string' ? cfg.timeOfDay : ''
      const m = /^(\d{1,2}):(\d{2})$/.exec(t)
      if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) {
        return 'schedule.date_field timeOfDay must be HH:mm (00:00–23:59)'
      }
    }

    // T2-5: timezone is now honored (was UTC-only). Accept any VALID IANA zone; reject invalid (fail-closed,
    // 400 at save) so a saved rule's behavior matches its config. Absent/empty/'UTC' = UTC bucketing.
    if (cfg.timezone !== undefined && cfg.timezone !== null && cfg.timezone !== '') {
      const tzStr = typeof cfg.timezone === 'string' ? cfg.timezone.trim() : ''
      if (!tzStr || !isValidIanaTimeZone(tzStr)) {
        return `schedule.date_field timezone must be a valid IANA timezone (got ${String(cfg.timezone)})`
      }
    }

    const res = await this.queryFn('SELECT type FROM meta_fields WHERE sheet_id = $1 AND id = $2', [sheetId, dateFieldId])
    const row = (res.rows as Array<{ type: unknown }>)[0]
    if (!row) return `schedule.date_field dateFieldId not found on sheet: ${dateFieldId}`
    const fieldType = typeof row.type === 'string' ? row.type : ''
    if (fieldType !== 'date' && fieldType !== 'dateTime') {
      return `schedule.date_field dateFieldId must be a date/dateTime field (got ${fieldType || 'unknown'})`
    }

    return null
  }

  /**
   * T2-5 cron SAVE-boundary validator. `schedule.cron` is now timezone-aware, so a junk timezone must be
   * rejected at save (400, fail-closed — mirrors the date_field tz gate) rather than silently mis-firing or
   * being caught-and-UTC'd only at runtime. Accepts absent / '' / 'UTC' / 'Etc/UTC' / any valid IANA zone;
   * rejects only an invalid zone. No DB access (pure Intl validity check). No-op for any other trigger type.
   */
  private validateCronTriggerAtSave(
    triggerType: string,
    triggerConfig: Record<string, unknown> | null | undefined,
  ): string | null {
    if (triggerType !== 'schedule.cron') return null
    const cfg = isRecord(triggerConfig) ? triggerConfig : {}
    if (cfg.timezone !== undefined && cfg.timezone !== null && cfg.timezone !== '') {
      const tzStr = typeof cfg.timezone === 'string' ? cfg.timezone.trim() : ''
      if (!tzStr || tzStr === 'UTC' || tzStr === 'Etc/UTC') return null
      if (!isValidIanaTimeZone(tzStr)) {
        return `schedule.cron timezone must be a valid IANA timezone (got ${String(cfg.timezone)})`
      }
    }
    return null
  }

  /**
   * R-69 1b-ii save gate for `run_integration_job` (ADR §3.1, §3.5, §6.1 ①③, §6.2, §7; baseline §10.2.2 ②,
   * §10.2.4). Returns null when the rule carries no such action (nothing touched); otherwise the rule's action
   * columns with the SERVER-STAMPED binding, or throws:
   *   - nested occurrence (inside a branch) → 400. R-69 I6d: decided by POSITION (the branch lists of the pair and of
   *     every `actions[i]`, plus the occurrence count of `allActions`, the caller's flattening of the same rule) —
   *     never by object identity, so the rule editor's shape (`actions[]` with `actions[0]` mirrored into the pair)
   *     reaches the checks below. Each of them runs for every occurrence of the request being saved, and both
   *     columns THIS save persists are stamped. That is a statement about one save; a row that two saves raced for
   *     is held to it by updateRule's row-version predicate (fix round 2, F1), not by this method;
   *   - fix round 2 (F2): the job is not the rule's ONLY action — anything else in `actions`, a second job, or a
   *     pair that is another action → 400, same code, its own fixed message (validateRunIntegrationJobSoleAction);
   *   - INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED !== 'true' → RUN_ACTION_DISABLED (the route answers 403);
   *   - closed config (kind, projectNos ≤ 20, applyMode dry_run_only only, timeoutMs ≤ 55 min, no retry) → 400;
   *   - trigger coupling: schedule.cron with a present, valid IANA timezone → 400;
   *   - binding: `createdBy` must be bound to EXACTLY ONE active tenant (user_orgs) — a tenantless or
   *     multi-tenant principal cannot bind the job (ADR §6.1 ③) → 400;
   *   - R-69 I6a (ADR §3.1 + §6.5; T-layer defaults R-90): the rule's `sheetId` must be the ACTIVE registered
   *     project sheet (registry 087) of the binding tenant, and every occurrence must list exactly that sheet's one
   *     project; the project-sheets switch off fails closed; an unreadable registry is "could not be read; not
   *     saved" → 400 (automation-run-integration-job-rule-sheet.ts). The executor re-checks on every trigger.
   * The binding is derived from the rule's creator (create) or its STORED creator (update); a client-supplied
   * `binding` is dropped (the same posture as the stock-prep `dataSourceOwnerId` stamp).
   */
  private async assertRunIntegrationJobAtSave(input: {
    sheetId: string
    triggerType: string
    triggerConfig: Record<string, unknown> | null
    actionType: string
    actionConfig: Record<string, unknown>
    actions: AutomationAction[] | null
    allActions: AutomationAction[]
    createdBy: string | null
  }): Promise<{ actionConfig: Record<string, unknown>; actions: AutomationAction[] | null; stampedTopLevel: boolean; stampedActions: boolean } | null> {
    const { occurrences, error } = collectRunIntegrationJobOccurrences(input.actionType, input.actionConfig, input.actions, input.allActions)
    if (error) throw new AutomationRuleValidationError(error)
    if (occurrences.length === 0) return null
    if (!isIntegrationAutomationRunActionEnabled()) {
      throw new AutomationRuleValidationError(
        "run_integration_job is disabled on this deployment (INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED is not 'true')",
        'RUN_ACTION_DISABLED',
      )
    }
    for (const occurrence of occurrences) {
      const configError = validateRunIntegrationJobConfig(occurrence.config, occurrence.path)
      if (configError) throw new AutomationRuleValidationError(configError)
    }
    // (No conditions on a job rule: checked by the callers on the rule's next stored state — createRule after this
    // gate, updateRule against the row its write is bound to.)
    const couplingError = validateRunIntegrationJobTriggerCoupling(input.triggerType, input.triggerConfig)
    if (couplingError) throw new AutomationRuleValidationError(couplingError)
    const binding = await this.resolveRunIntegrationJobBinding(input.createdBy, input.sheetId)
    // R-69 I6a: the rule's sheet = the binding tenant's registered sheet of the (single) project, per occurrence.
    for (const occurrence of occurrences) {
      const job = occurrence.config.job as { projectNos?: unknown }
      const projectNos = Array.isArray(job?.projectNos) ? (job.projectNos as string[]) : []
      const verdict = await checkRunIntegrationJobRuleSheet(this.queryFn, { sheetId: input.sheetId, tenantId: binding.tenantId, projectNos })
      if (verdict.ok === false) throw new AutomationRuleValidationError(RUN_INTEGRATION_JOB_RULE_SHEET_SAVE_MESSAGES[verdict.refusal])
    }
    let actionConfig = input.actionConfig
    let stampedTopLevel = false
    if (input.actionType === RUN_INTEGRATION_JOB_ACTION_TYPE) {
      actionConfig = stampRunIntegrationJobConfig(input.actionConfig, binding) as unknown as Record<string, unknown>
      stampedTopLevel = true
    }
    let actions = input.actions
    let stampedActions = false
    if (Array.isArray(input.actions) && input.actions.some((action) => action.type === RUN_INTEGRATION_JOB_ACTION_TYPE)) {
      actions = input.actions.map((action) => (
        action.type === RUN_INTEGRATION_JOB_ACTION_TYPE
          ? { ...action, config: stampRunIntegrationJobConfig(action.config, binding) as unknown as Record<string, unknown> }
          : action
      ))
      stampedActions = true
    }
    return { actionConfig, actions, stampedTopLevel, stampedActions }
  }

  /**
   * ADR §6.1 ③ / §6.5: the binding tenant is the creator's SINGLE active `user_orgs` row — never a request field. In strict
   * mode it is the organization of the rule's sheet, and the creator has to be an active member of that one.
   * `label` names the rule kind in the refusal (R-69 1c reuses this for integration.run_finished rules); only
   * call_connection passes codes of its own.
   */
  private async resolveRunIntegrationJobBinding(
    createdBy: string | null,
    sheetId: string,
    label = 'run_integration_job',
    refusals?: typeof CREATOR_ORG_REFUSALS,
  ): Promise<{ principalId: string; tenantId: string }> {
    const principalId = typeof createdBy === 'string' ? createdBy.trim() : ''
    if (!principalId) throw new AutomationRuleValidationError(`${label} rules need an authenticated creator (the binding principal)`, refusals?.notOne.code)
    let rows: unknown[]
    try {
      rows = isMultiOrgStrict()
        ? [{ org_id: await memberOrgOfSheet(this.queryFn, sheetId, principalId) }]
        : (await this.queryFn('SELECT org_id FROM user_orgs WHERE user_id = $1 AND is_active = true ORDER BY org_id', [principalId])).rows
    } catch {
      throw new AutomationRuleValidationError(`${label}: the creator's tenant membership could not be read; the rule was not saved`, refusals?.unreadable.code)
    }
    const tenantIds = [...new Set(rows
      .map((row) => (row as { org_id?: unknown }).org_id)
      .filter((value): value is string => typeof value === 'string' && value.trim().length > 0))]
    if (tenantIds.length !== 1) {
      throw new AutomationRuleValidationError(tenantIds.length === 0
        ? isMultiOrgStrict()
          ? `${label} rules need a creator who is an active member of the active organization of the sheet (none found)`
          : `${label} rules need a creator bound to exactly one active tenant (none found): a tenantless principal cannot bind the job`
        : `${label} rules need a creator bound to exactly one active tenant (several found)`, refusals?.notOne.code)
    }
    return { principalId, tenantId: tenantIds[0] }
  }

  /**
   * R-69 B1 — the T-layer default stated at RUN_INTEGRATION_JOB_EDITOR_UNAUTHORIZED_CODE. The caller hands in the
   * rule's RESULTING state: the action shape that will be stored (create: the stamped input; update: what this attempt
   * persists, else its bound row) and whether the rule is enabled after the write. In order:
   *   - disabled after the write, or no run_integration_job anywhere in the shape (top level or nested) → nothing to do;
   *   - no acting user → refused (not authorized);
   *   - the binding tenant is read from the shape's own stamped binding (what the executor will run under): every
   *     top-level occurrence must carry a binding the executor's re-parse accepts, all naming ONE tenant; a nested
   *     occurrence (never saveable; a hand-written row) has no binding this method reads — any of that → refused
   *     (could not be checked). A fresh stamp comes from the stored creator, so the tenant is never the editor's;
   *   - the predicate itself: principalId = the acting user, tenantId = that tenant. principal_unauthorized → refused
   *     (not authorized); authority_unavailable or any throw → refused (could not be checked). Never a pass by default.
   * The binding principal is not touched here: it stays the stored creator (ADR §6.2), and the executor still checks
   * that principal on every trigger. What this does NOT decide: the plugin's own job permission (the PULL ladder or
   * legacy integration:write/admin) — that definition lives only in the plugin's governed entry (ADR §2 ③) and is
   * applied there, to the bound principal, at run time; it is not re-derived here.
   */
  private async assertRunIntegrationJobEditorAuthority(input: {
    actorId: string | null | undefined
    enabledAfterWrite: boolean
    actionType: string
    actionConfig: Record<string, unknown> | null
    actions: AutomationAction[] | null
  }): Promise<void> {
    if (!input.enabledAfterWrite) return
    const verdict = await this.runIntegrationJobActorVerdict(input.actorId, input, 'save')
    if (verdict === 'unauthorized') throw new AutomationRuleValidationError(RUN_INTEGRATION_JOB_EDITOR_UNAUTHORIZED_MESSAGE, RUN_INTEGRATION_JOB_EDITOR_UNAUTHORIZED_CODE)
    if (verdict === 'unavailable') throw new AutomationRuleValidationError(RUN_INTEGRATION_JOB_EDITOR_AUTHORITY_UNAVAILABLE_MESSAGE, RUN_INTEGRATION_JOB_EDITOR_UNAUTHORIZED_CODE)
  }

  /**
   * B1's acting-user judgement of a rule's action shape, without the save's "enabled after the write" gate: shared by
   * the save (assertRunIntegrationJobEditorAuthority, B1) and the admin retry (retryExecution, R-69 I6d r7 R2), so the
   * predicate, the way it is run and the binding-tenant read are defined once. In order:
   *   - no run_integration_job anywhere in the shape (top level or nested) → 'no_job';
   *   - no acting user → 'unauthorized';
   *   - the binding tenant from the shape's own stamped binding (every top-level occurrence must parse with the
   *     executor's re-parse, all naming ONE tenant; a nested occurrence has no binding read here) → else 'unavailable';
   *   - the predicate itself (readRunIntegrationJobEditorAuthority: READ COMMITTED transaction), principalId = the acting
   *     user, tenantId = that tenant: ok → 'authorized'; principal_unauthorized → 'unauthorized'; anything else →
   *     'unavailable'. Never a pass by default.
   */
  private async runIntegrationJobActorVerdict(
    actorIdInput: string | null | undefined,
    shape: { actionType: string; actionConfig: Record<string, unknown> | null; actions: AutomationAction[] | null },
    purpose: 'save' | 'retry',
  ): Promise<'no_job' | 'authorized' | 'unauthorized' | 'unavailable'> {
    const { occurrences, error } = collectRunIntegrationJobOccurrences(shape.actionType, shape.actionConfig, shape.actions, null)
    if (occurrences.length === 0 && error === null) return 'no_job'
    // The acting user exactly as the route authenticated it (never trimmed into another id).
    const actorId = typeof actorIdInput === 'string' && actorIdInput.trim().length > 0 ? actorIdInput : null
    if (actorId === null) return 'unauthorized'
    // `error` other than the sole-action refusal is the nested one: a binding inside a branch is not read here.
    if (error !== null && error !== RUN_INTEGRATION_JOB_NOT_SOLE_ERROR) return 'unavailable'
    const tenantIds = new Set<string>()
    for (const occurrence of occurrences) {
      const persisted = parsePersistedRunIntegrationJobConfig(occurrence.config)
      if (!persisted) return 'unavailable'
      tenantIds.add(persisted.binding.tenantId)
    }
    if (tenantIds.size !== 1) return 'unavailable'
    const [tenantId] = [...tenantIds]
    const resolution = await this.readRunIntegrationJobEditorAuthority({ principalId: actorId, tenantId }, purpose)
    if (resolution.ok === true) return 'authorized'
    return resolution.reason === 'principal_unauthorized' ? 'unauthorized' : 'unavailable'
  }

  /** Test seam: replaces the live acting-user authority read of assertRunIntegrationJobEditorAuthority. */
  private runIntegrationJobEditorAuthorityResolver: ((binding: { principalId: string; tenantId: string }) => Promise<IntegrationRunPrincipalResolution>) | null = null

  setRunIntegrationJobEditorAuthorityResolverForTest(resolver: ((binding: { principalId: string; tenantId: string }) => Promise<IntegrationRunPrincipalResolution>) | null): void {
    this.runIntegrationJobEditorAuthorityResolver = resolver
  }

  /**
   * The executor's live-authority predicate, run the way the executor runs it (resolveIntegrationRunPrincipal): one
   * committed READ COMMITTED transaction of the production pool, the predicate on that transaction, nothing held after
   * it commits (the same accepted revoke-after-commit window). Any throw is authority_unavailable (fail closed); the
   * log line is values-free (the error's class / code only — never its message, never the ids).
   */
  private async readRunIntegrationJobEditorAuthority(binding: { principalId: string; tenantId: string }, purpose: 'save' | 'retry' = 'save', label = 'run_integration_job'): Promise<IntegrationRunPrincipalResolution> {
    try {
      if (this.runIntegrationJobEditorAuthorityResolver) return await this.runIntegrationJobEditorAuthorityResolver(binding)
      return await poolManager.get().transaction(async ({ query }) => {
        await query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
        return resolveIntegrationRunPrincipalOnTransaction({
          query: async (sqlText: string, params?: unknown[]) => {
            const result = await query(sqlText, params) as { rows?: Array<Record<string, unknown>>; rowCount?: number | null }
            return { rows: Array.isArray(result?.rows) ? result.rows : [], rowCount: result?.rowCount ?? null }
          },
        }, binding)
      })
    } catch (error) {
      logger.warn(purpose === 'retry'
        ? `${label} retry: the retrying user's live authority could not be read; nothing was re-run`
        : `${label} save: the user's live authority could not be read; the rule was not saved`, describeLookupError(error))
      return { ok: false, reason: 'authority_unavailable' }
    }
  }

  // ── iPaaS S3-a1: call_connection ───────────────────────────────────────────────────────────────────────

  private callConnectionReadDeps(purpose: 'save' | 'retry'): CallConnectionReadDeps {
    return {
      port: getConnectionCallPort,
      readAuthority: (principal) => this.readRunIntegrationJobEditorAuthority(principal, purpose, 'call_connection'),
      checkOwner: (binding) => checkConnectionOwnerMembership((work) => poolManager.get().transaction(work), binding),
    }
  }

  /**
   * iPaaS S4-d: read and transform once, by hand, and return the last step's rows
   * (integration/automation-steps-preview.ts). `readRow` reads with the caller's own rights.
   */
  async previewSteps(
    scope: StepsPreviewScope,
    body: unknown,
    options: Pick<StepsPreviewDeps, 'readRow' | 'clientSignal' | 'checkRowFill'>,
  ): Promise<StepsPreviewResult> {
    const run = runStepsPreview(scope, body, {
      ...options,
      ...this.callConnectionReadDeps('save'),
      query: this.queryFn,
      transaction: runAutomationPreviewTransaction,
      loadTransformRecord,
      recordSummary: (trx, entry) => this.logService.recordStepsPreviewSummary((sqlText, params) => trx.query(sqlText, params), entry),
      track: (task) => this.trackLifecycleTask(this.integrationJobsInFlight, task.then(() => {}), () => {}),
      shutdownSignal: this.shutdownController.signal,
    })
    // Shutdown aborts it and waits for its summary row.
    this.trackLifecycleTask(this.producerInFlight, run.then(() => {}), () => {})
    return run
  }

  /** The rule's action columns with every server-owned key stamped; null when no call_connection is involved. */
  private async assertCallConnectionAtSave(
    input: { sheetId: string; actionConfig: Record<string, unknown>; actions: AutomationAction[] | null; actionType: string; createdBy: string | null },
  ): Promise<StampedCallConnectionShape | null> {
    const result = await gateCallConnectionSave(input, {
      ...this.callConnectionReadDeps('save'),
      query: this.queryFn,
      resolveBinding: () => this.resolveRunIntegrationJobBinding(input.createdBy, input.sheetId, 'call_connection', CREATOR_ORG_REFUSALS),
    })
    if (result === null) return null
    if ('refusal' in result) throw new AutomationRuleValidationError(result.refusal.message, result.refusal.code)
    return result
  }

  /** An enabled rule runs on its schedule: refused for one that needs a picked row, and for any connection read while scheduled reads are off. */
  private assertMayRunUnattended(enabledAfterWrite: boolean, shape: Parameters<typeof unattendedRunRefusal>[0]): void {
    const refusal = enabledAfterWrite ? unattendedRunRefusal(shape) : null
    if (refusal) throw new AutomationRuleValidationError(refusal.message, refusal.code)
  }

  /** The trigger and the conditions as they will be STORED beside a call_connection. */
  private assertCallConnectionNextState(triggerType: string, triggerConfig: Record<string, unknown> | null, conditions: unknown): void {
    const error = validateCallConnectionTrigger(triggerType, triggerConfig) ?? validateCallConnectionConditions(conditions)
    if (error) throw new AutomationRuleValidationError(error)
  }

  // ── R-69 1c: integration.run_finished (Bridge 2) ────────────────────────────────────────────────────────
  //
  // ADR adr-automation-pipeline-bridge-20261103 §4; design baseline v2.3 §10.2. Dry-run only, default OFF
  // (INTEGRATION_AUTOMATION_RUN_EVENT_ENABLED), R-69 OPEN. Save gate → job-keyed, tenant-scoped dispatch →
  // per-rule exactly-once claim (`integration.run_finished:<eventId>`) → record-less executeRule.

  /**
   * Save gate for integration.run_finished rules (create AND every write shape of update). Returns null when
   * the resulting rule is not one; otherwise the PERSISTED trigger config (closed job + statuses + the
   * server-stamped binding), or throws AutomationRuleValidationError:
   *   - closed trigger config (validateIntegrationRunFinishedTriggerConfig);
   *   - no conditions (record-less);
   *   - record-less side-effect actions only (the approval.completed side-effect set: no record write, no
   *     run_integration_job — so "run finished → rule → run again" cannot be authored);
   *   - creator bound to exactly one active tenant, and — live — active, able to manage automation and able to
   *     read integration results (integration:* or stock-prep:read).
   * The ACTING user of an update is judged separately, last before the write, by the same predicate
   * (assertIntegrationRunFinishedEditorAuthority, R-69 I6d); on create the acting user is this creator.
   */
  private async assertIntegrationRunFinishedRuleAtSave(input: {
    sheetId: string
    triggerType: string
    triggerConfig: Record<string, unknown> | null
    actionType: string
    nestedActions: AutomationAction[]
    conditions: ConditionGroup | null | undefined
    createdBy: string | null
  }): Promise<Record<string, unknown> | null> {
    if (input.triggerType !== INTEGRATION_RUN_FINISHED_TRIGGER) return null
    const config = input.triggerConfig ?? {}
    const configError = validateIntegrationRunFinishedTriggerConfig(config)
    if (configError) throw new AutomationRuleValidationError(configError)
    if (input.conditions) {
      const nodes = Array.isArray(input.conditions.conditions) ? input.conditions.conditions : null
      if (!nodes || nodes.length > 0) {
        throw new AutomationRuleValidationError('integration.run_finished rules cannot carry conditions (no record context)')
      }
    }
    const actionTypes = new Set<string>([input.actionType, ...input.nestedActions.map((action) => action.type)])
    for (const type of actionTypes) {
      if (!APPROVAL_COMPLETED_SIDE_EFFECT_ACTION_TYPES.has(type)) {
        throw new AutomationRuleValidationError(
          `action ${type} is not allowed on integration.run_finished rules (record-less: ${[...APPROVAL_COMPLETED_SIDE_EFFECT_ACTION_TYPES].join(', ')})`,
        )
      }
    }
    const binding = await this.resolveRunIntegrationJobBinding(input.createdBy, input.sheetId, 'integration.run_finished')
    if (!(await this.integrationRunFinishedCreatorAuthorized(binding))) {
      throw new AutomationRuleValidationError(
        'integration.run_finished rules require the creator to be active, to manage automation and to hold integration:read (or above) or stock-prep:read',
      )
    }
    const job = config.job as Record<string, unknown>
    const persistedJob: Record<string, unknown> = { kind: job.kind }
    if (typeof job.pipelineId === 'string') persistedJob.pipelineId = job.pipelineId
    if (typeof job.actionId === 'string') persistedJob.actionId = job.actionId
    return {
      job: persistedJob,
      ...(Array.isArray(config.statuses) ? { statuses: [...(config.statuses as string[])] } : {}),
      binding: { principalId: binding.principalId, tenantId: binding.tenantId },
    }
  }

  /** Test seam: replaces the live creator-authority read of integration.run_finished rules. */
  private integrationRunFinishedCreatorResolver: ((binding: { principalId: string; tenantId: string }) => Promise<IntegrationRunPrincipalResolution>) | null = null

  setIntegrationRunFinishedCreatorResolverForTest(resolver: ((binding: { principalId: string; tenantId: string }) => Promise<IntegrationRunPrincipalResolution>) | null): void {
    this.integrationRunFinishedCreatorResolver = resolver
  }

  /**
   * The LIVE creator check (save and fire): one committed READ COMMITTED transaction over the creator's authority
   * rows (resolveIntegrationRunPrincipalOnTransaction — active, authentication gate, exactly one active membership
   * in the binding tenant, canManageAutomation), plus an integration read code. Fail closed on any error.
   */
  private async integrationRunFinishedCreatorAuthorized(binding: { principalId: string; tenantId: string }): Promise<boolean> {
    let resolution: IntegrationRunPrincipalResolution
    try {
      resolution = this.integrationRunFinishedCreatorResolver
        ? await this.integrationRunFinishedCreatorResolver(binding)
        : await poolManager.get().transaction(async ({ query }) => {
          await query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
          return resolveIntegrationRunPrincipalOnTransaction({
            query: async (sqlText: string, params?: unknown[]) => {
              const result = await query(sqlText, params) as { rows?: Array<Record<string, unknown>>; rowCount?: number | null }
              return { rows: Array.isArray(result?.rows) ? result.rows : [], rowCount: result?.rowCount ?? null }
            },
          }, binding)
        })
    } catch {
      return false
    }
    if (resolution.ok === false) return false
    return resolution.user.roles.includes('admin') || resolution.user.permissions.some((code) => INTEGRATION_RUN_FINISHED_READ_CODES.has(code))
  }

  /**
   * R-69 I6d — the T-layer default stated at INTEGRATION_RUN_FINISHED_EDITOR_UNAUTHORIZED_CODE (update path; on create
   * the gate's creator check is this check). The caller hands in the rule's RESULTING state: whether it is enabled
   * after the write, and the binding tenant the run_finished save gate stamped on this attempt (null: the resulting
   * trigger is not integration.run_finished). In order:
   *   - disabled after the write, or not a run_finished rule after it → nothing to do;
   *   - no acting user (absent, empty or blank) → refused, before any read;
   *   - the save gate's own predicate, integrationRunFinishedCreatorAuthorized, unchanged and run its way (a committed
   *     READ COMMITTED transaction of the production pool; any failure is `false`), with principalId = the acting user
   *     exactly as the route authenticated it and tenantId = that binding tenant → `false` refuses. Never a pass by
   *     default.
   * The binding principal is not touched: it stays the stored creator, whom the gate checked on this attempt and the
   * dispatch re-checks on every fire.
   */
  private async assertIntegrationRunFinishedEditorAuthority(input: {
    actorId: string | null | undefined
    enabledAfterWrite: boolean
    bindingTenantId: string | null
  }): Promise<void> {
    if (!input.enabledAfterWrite || input.bindingTenantId === null) return
    const refused = () => new AutomationRuleValidationError(INTEGRATION_RUN_FINISHED_EDITOR_UNAUTHORIZED_MESSAGE, INTEGRATION_RUN_FINISHED_EDITOR_UNAUTHORIZED_CODE)
    const actorId = typeof input.actorId === 'string' && input.actorId.trim().length > 0 ? input.actorId : null
    if (actorId === null) throw refused()
    if (!(await this.integrationRunFinishedCreatorAuthorized({ principalId: actorId, tenantId: input.bindingTenantId }))) throw refused()
  }

  /**
   * R-69 I6d r7, R1 — the T-layer default stated at INTEGRATION_RUN_EVENT_RETRY_DISABLED_MESSAGE, after its switch leg
   * (read by the caller, which also compares the kinds). The dispatch checks on the CURRENT rule the retry would run,
   * then the retrying actor, all in the tenant the original run was dispatched for. In order:
   *   - that tenant: the execution's rule snapshot (integrationRunFinishedRunTenantId); unreadable → 'creator';
   *   - the binding names the stored creator and that tenant (integrationRunFinishedBoundCreator — dispatch's own
   *     check, the run's tenant standing in for the route's) → else 'creator';
   *   - the creator's live authority (integrationRunFinishedCreatorAuthorized, as dispatch asks it) → else 'creator';
   *   - the retrying actor: absent / empty / blank → 'actor', before any read; then the same predicate with
   *     principalId = the actor exactly as the route authenticated it → false → 'actor'.
   * Never a pass by default (the predicate is false on any failure).
   */
  private async integrationRunFinishedRetryVerdict(
    rule: AutomationRule,
    original: AutomationExecution,
    actorIdInput: string | null | undefined,
  ): Promise<'ok' | 'creator' | 'actor'> {
    const runTenantId = integrationRunFinishedRunTenantId(original.ruleSnapshot)
    if (runTenantId === null) return 'creator'
    const creatorId = integrationRunFinishedBoundCreator(rule, runTenantId)
    if (creatorId === null) return 'creator'
    if (!(await this.integrationRunFinishedCreatorAuthorized({ principalId: creatorId, tenantId: runTenantId }))) return 'creator'
    const actorId = typeof actorIdInput === 'string' && actorIdInput.trim().length > 0 ? actorIdInput : null
    if (actorId === null) return 'actor'
    if (!(await this.integrationRunFinishedCreatorAuthorized({ principalId: actorId, tenantId: runTenantId }))) return 'actor'
    return 'ok'
  }

  /** Test seam for the durable leg's enqueue transaction (production: a pool transaction). */
  private integrationRunEventEnqueue: ((input: { eventId: string; payload: unknown; automationDepth: number }) => Promise<void>) | null = null

  setIntegrationRunEventEnqueueForTest(enqueue: ((input: { eventId: string; payload: unknown; automationDepth: number }) => Promise<void>) | null): void {
    this.integrationRunEventEnqueue = enqueue
  }

  /**
   * THE SINK the host binds to core/integration-run-events.ts (index.ts). The event and route are already
   * validated by the publish port. Durable delivery ON ⇒ enqueue on the routing manifest's
   * `integration.run_finished` family in its own transaction (an unrouted family throws — publish fails
   * closed, ADR §4.2); OFF ⇒ dispatch in-process as a tracked lifecycle task (the publisher is never blocked
   * by the rules it triggers). ADR §4.2 accepted residual: the event is not committed with the run row, so a
   * crash between the two loses one alert; the next run produces the next event.
   */
  async handleIntegrationRunFinished(event: IntegrationRunFinishedEvent, route: IntegrationRunEventRoute, env: NodeJS.ProcessEnv = process.env): Promise<void> {
    // fix-I5: the gate is the COMPLETION-consumer detach, not the producer stop. Every `shutdown`-reason summary is
    // emitted DURING the producer drain (stopProducerAdmissions aborts the jobs, then the scheduler's destroy()
    // awaits the running rule, whose step emits), so gating on the producer stop dropped all of them while the
    // port answered published:true. Until detach: durable ON enqueues (the row waits in the outbox for the next
    // process — the delivery loop is stopping concurrently); OFF dispatches on completionConsumerInFlight, which
    // the host drains after detach (index.ts stopOnce). After detach: refused with the closed SINK_STOPPED code.
    if (this.completionConsumersDetached) throw new IntegrationRunSinkStoppedError()
    if (isDurableDeliveryEnabled(env)) {
      const payload = { event, route }
      if (this.integrationRunEventEnqueue) {
        await this.integrationRunEventEnqueue({ eventId: event.eventId, payload, automationDepth: event._automationDepth })
        return
      }
      await poolManager.get().transaction(async ({ query }) => {
        await produceAutomationEvent(
          { query: async (sqlText: string, params?: unknown[]) => query(sqlText, params), isTransaction: true } as unknown as TransactionalQueryable,
          { eventType: INTEGRATION_RUN_FINISHED_EVENT_TYPE, eventId: event.eventId, payload, automationDepth: event._automationDepth },
          env,
        )
      })
      return
    }
    this.trackLifecycleTask(this.completionConsumerInFlight, this.dispatchIntegrationRunFinished(event, route, env), (error) => {
      logger.error('Automation integration.run_finished dispatch error', error instanceof Error ? error : undefined)
    })
  }

  /**
   * The durable consumer (`integration-run-trigger`, manifest v4): the stored `{ event, route }` is re-validated
   * (closed key set again — the outbox row is data, not trust) and dispatched. A malformed row throws, so it
   * surfaces through the retry / dead-letter ceiling instead of being dropped silently.
   */
  async handleIntegrationRunFinishedDelivery(payload: unknown, env: NodeJS.ProcessEnv = process.env): Promise<void> {
    const record = payload && typeof payload === 'object' ? payload as Record<string, unknown> : {}
    const rawEvent = record.event as Record<string, unknown> | undefined
    const origin = rawEvent && rawEvent.triggeredBy === 'automation' ? 'automation' : 'plugin'
    const validation = validateIntegrationRunFinishedEvent(rawEvent, origin)
    const route = validateIntegrationRunEventRoute(record.route)
    if (validation.ok === false || !route) {
      throw new Error('integration-run-trigger: the durable row is not a valid integration.run_finished event')
    }
    await this.dispatchIntegrationRunFinished(validation.event, route, env)
  }

  /**
   * Job-keyed, tenant-scoped dispatch: the switch again (it may have been turned off since publish), the depth
   * guard, the enabled rules of this tenant and job kind, then per rule — job id match, status filter (the
   * DEFAULT alert set when the rule names none: held quiet, skipped alerts), the live creator re-check, and the
   * per-rule exactly-once claim keyed `integration.run_finished:<eventId>` (a replay of the same id runs
   * nothing). The rule sees a record-less payload carrying `run` (the event minus its depth) — never the route.
   */
  async dispatchIntegrationRunFinished(event: IntegrationRunFinishedEvent, route: IntegrationRunEventRoute, env: NodeJS.ProcessEnv = process.env): Promise<void> {
    if (!isIntegrationAutomationRunEventEnabled(env)) return
    const depth = event._automationDepth
    if (depth >= MAX_AUTOMATION_DEPTH) {
      logger.warn(`Automation recursion guard triggered (depth=${depth}) for integration.run_finished`)
      return
    }
    const rules = await this.loadEnabledIntegrationRunFinishedRules(event.job.kind, route.tenantId)
    this.kickEventDedupLedgerSweepIfDue(Date.now())
    if (rules.length === 0) return
    const run: Record<string, unknown> = { ...event }
    delete run._automationDepth
    for (const rule of rules) {
      const config = (rule.trigger_config ?? {}) as Record<string, unknown>
      const job = (config.job ?? {}) as Record<string, unknown>
      if (job.pipelineId !== undefined && job.pipelineId !== event.job.pipelineId) continue
      if (job.actionId !== undefined && job.actionId !== event.job.actionId) continue
      if (!integrationRunFinishedConfiguredStatuses(config).has(event.status)) continue
      if (isMultiOrgStrict() && await this.rulesHaveToWait(rule.sheet_id, isDurableDeliveryEnabled(env))) return
      // (The binding check is shared with the admin retry, R-69 I6d r7 R1: integrationRunFinishedBoundCreator.)
      const creatorId = integrationRunFinishedBoundCreator(rule, route.tenantId)
      if (creatorId === null) {
        logger.warn(`integration.run_finished rule ${rule.id} skipped: binding does not match its creator`)
        continue
      }
      const refused = await this.ownerLeft(rule)
      if (!refused && !(await this.integrationRunFinishedCreatorAuthorized({ principalId: creatorId, tenantId: route.tenantId }))) {
        logger.warn(`integration.run_finished rule ${rule.id} skipped: creator not authorized at fire time`)
        continue
      }
      try {
        const payload: AutomationEventPayload & Record<string, unknown> = {
          sheetId: rule.sheet_id,
          recordId: '',
          data: {},
          actorId: null,
          _automationDepth: depth,
          eventId: event.eventId,
          eventType: INTEGRATION_RUN_FINISHED_EVENT_TYPE,
          occurredAt: event.occurredAt,
          run,
        }
        await this.runWithEventDedup(rule.id, `${INTEGRATION_RUN_FINISHED_EVENT_TYPE}:${event.eventId}`, () => this.executeRule(toExecutorRule(rule), payload, undefined, 'live', undefined, refused), env)
      } catch (err) {
        logger.error(`integration.run_finished rule ${rule.id} failed`, err instanceof Error ? err : undefined)
      }
    }
  }

  /**
   * The enabled integration.run_finished rules of one tenant (the server-stamped binding) and one job kind, with
   * the same sheet-liveness filter as the template-keyed approval channels.
   */
  async loadEnabledIntegrationRunFinishedRules(kind: string, tenantId: string): Promise<AutomationRule[]> {
    const rows = await this.db
      .selectFrom('automation_rules')
      .selectAll()
      .where('trigger_type', '=', INTEGRATION_RUN_FINISHED_TRIGGER)
      .where('enabled', '=', true)
      .where(sql<string>`trigger_config->'job'->>'kind'`, '=', kind)
      .where(sql<string>`trigger_config->'binding'->>'tenantId'`, '=', tenantId)
      .orderBy('created_at', 'asc')
      .execute()
    return this.dropRulesOnDeletedSheets(
      rows.map((r) => this.mapRow(r)), INTEGRATION_RUN_FINISHED_TRIGGER, {}, { actingOrgId: tenantId },
    )
  }

  /**
   * Trigger-only edits: the stored actions decide whether the cron + timezone coupling applies. Pure. No flattened
   * list exists on this path (R-69 I6d): the position walk alone decides a nested occurrence. A stored row that
   * carries one — or, fix round 2 (F2), one in which the job is not the only action — is not a shape this gate
   * lets a save store, and its trigger is not edited forward: the edit is refused with that shape's own message.
   */
  private runIntegrationJobTriggerCouplingError(
    triggerType: string,
    triggerConfig: Record<string, unknown> | null,
    actionType: string,
    actionConfig: Record<string, unknown> | null,
    actions: AutomationAction[] | null,
  ): string | null {
    const { occurrences, error } = collectRunIntegrationJobOccurrences(actionType, actionConfig, actions, null)
    if (error) return error
    if (occurrences.length === 0) return null
    return validateRunIntegrationJobTriggerCoupling(triggerType, triggerConfig)
  }

  /**
   * The scheduled lane's fire-start read of the STORED `enabled` flag (see the scheduler callback in the
   * constructor). `absent` = the row is gone (deleted, possibly through another instance).
   */
  private async loadScheduledRuleEnabledState(ruleId: string): Promise<'enabled' | 'disabled' | 'absent'> {
    const res = await this.queryFn('SELECT enabled FROM automation_rules WHERE id = $1', [ruleId])
    const row = (res.rows as Array<{ enabled?: unknown } | undefined>)[0]
    if (!row) return 'absent'
    return row.enabled === true ? 'enabled' : 'disabled'
  }

  /**
   * Unregister a rule from the scheduler.
   */
  unregisterSchedule(ruleId: string): void {
    this.scheduler.unregister(ruleId)
  }

  private trackLifecycleTask(
    owner: Set<Promise<void>>,
    task: Promise<void>,
    onError: (error: unknown) => void,
  ): void {
    const settled = task.catch(onError)
    owner.add(settled)
    void settled.then(
      () => owner.delete(settled),
      () => owner.delete(settled),
    )
  }

  private async drainLifecycleTasks(owner: Set<Promise<void>>): Promise<void> {
    while (owner.size > 0) {
      await Promise.allSettled([...owner])
    }
  }

  stopProducerAdmissions(): Promise<void> {
    this.producerStopPromise ??= (async () => {
      for (const id of this.producerSubscriptionIds.splice(0)) this.eventBus.unsubscribe(id)
      // R-69 1b-ii (I-4): tell every in-flight run_integration_job to stop BEFORE the scheduler drain — the
      // scheduler's destroy() awaits the whole executeRule promise of a running cron job, and a job that is not
      // aborted would hold the producer barrier for its whole timeout. Abort only hastens the end: nothing is
      // released by this call (a job that cannot settle is left to its lease TTL).
      this.shutdownController.abort(new Error('AUTOMATION_SHUTDOWN'))
      const schedulerStop = this.scheduler.destroy()
      // C1/S2: stop admitting synthetic previews and wait for every in-flight one (provider page,
      // admission transaction, summary insert) in the same producer drain the host shutdown awaits.
      const previewStop = this.syntheticPreview.stop()
      await this.drainLifecycleTasks(this.producerInFlight)
      await schedulerStop
      await previewStop
    })()
    return this.producerStopPromise
  }

  async drainTransitiveCompletionProducers(): Promise<void> {
    await this.drainLifecycleTasks(this.transitiveCompletionInFlight)
  }

  /**
   * R-69 1b-ii (baseline §10.2.3 step 9 / T12): wait for every run_integration_job continuation that outlived
   * its step — the port call still running after a `timeout_unsettled` early return, its heartbeat and its
   * eventual fenced Tx B. The host puts this on its FINAL shutdown barrier (SHUTDOWN_TIMEOUT, pool left open),
   * so a continuation that does not finish inside the barrier is left to its lease TTL — never released early.
   */
  async drainIntegrationJobs(): Promise<void> {
    await this.drainLifecycleTasks(this.integrationJobsInFlight)
  }

  /** R-69 1b-ii test seam: the signal the executor's run_integration_job step listens to for shutdown. */
  get shutdownSignalForTest(): AbortSignal {
    return this.shutdownController.signal
  }

  detachCompletionConsumers(): void {
    this.completionConsumersDetached = true
    for (const id of this.completionSubscriptionIds.splice(0)) this.eventBus.unsubscribe(id)
  }

  async drainCompletionConsumers(): Promise<void> {
    await this.drainLifecycleTasks(this.transitiveCompletionInFlight)
    await this.drainLifecycleTasks(this.completionConsumerInFlight)
  }

  async shutdown(): Promise<void> {
    await this.stopProducerAdmissions()
    await this.drainTransitiveCompletionProducers()
    this.detachCompletionConsumers()
    await this.drainCompletionConsumers()
    logger.info('AutomationService shut down')
  }

  /**
   * C1/S2 first slice: the manual SYNTHETIC integration preview (integration/automation-synthetic-preview.ts).
   * The rule only supplies ownership/permission context; its actions are never executed. Default OFF
   * (AUTOMATION_SYNTHETIC_INTEGRATION_PREVIEW_ENABLED exact 'true'); every admission runs in its own RC
   * transaction; refused with INACTIVE once producer admissions stopped.
   */
  previewIntegrationPlan(
    scope: SyntheticPreviewScope,
    request: unknown,
    options: { signal?: AbortSignal } = {},
  ): Promise<SyntheticPreviewResponse> {
    return this.syntheticPreview.run(scope, request, options)
  }

  /** Values-free display bit; never authority (every run re-reads the switch). */
  syntheticIntegrationPreviewEnabled(): boolean {
    return this.syntheticPreview.enabled()
  }

  /** Test seam: replace the preview runtime (the default is built in the constructor). */
  replaceSyntheticPreviewRuntimeForTest(runtime: SyntheticPreviewRuntime): void {
    this.syntheticPreview = runtime
  }

  /**
   * FWB activation save gate (FWB0 lock, RATIFIED; §11 Q6). Applies IFF the rule carries a
   * `write_approval_form_values` action (top-level or nested). Fail-closed, flag-independent:
   *   - placement: approval.completed rules ONLY (D11 — the allowlist above admits it there alone);
   *   - D1: an EXPLICIT trigger_config.outcomes must be exactly ["approved"] (absent = allowed at save;
   *     the executor additionally hard-gates on the approved outcome, so a broader filter can never
   *     write back a rejection);
   *   - mapping structure via `normalizeFwbMappings` (empty/duplicate/unsupported/select-without-options);
   *   - mode contract: absent/`create` (FWB-1) or `update` (FWB-2); unknown modes rejected;
   *   - FWB-2: one non-blank `recordLinkFieldId`; target base/sheet DERIVED from the pinned active
   *     template version's top-level record-link field props (never client-supplied target ids);
   *   - target-schema truth: every targetFieldId exists on the resolved target sheet, its
   *     meta_fields.type equals the declared targetType, and select options are ⊆ the field's
   *     configured option values (D6 closed vocabulary — `select_option_not_on_field`);
   *   - source truth: every formFieldId exists in the currently active template version, and the
   *     action explicitly binds that version; a new publish therefore requires confirmation again;
   *   - Q6 gate 3: the submitted confirmationHash equals the server-derived hash over the
   *     mode-appropriate subject (create hashes omit mode/recordLinkFieldId for byte-compat;
   *     update binds mode + recordLinkFieldId + derived target) — any drift invalidates;
   *   - Q6 gate 1 at save: the actual creator/modifier/enabler is a platform admin OR holds
   *     canManageSheetAccess on the target sheet; source/target data authority remains bound to the
   *     persisted rule creator and is re-checked at execute time.
   */
  private async validateFwbActionAtSave(
    sheetId: string,
    triggerType: string,
    triggerConfig: Record<string, unknown> | null,
    actionType: string,
    actionConfig: Record<string, unknown> | null,
    nestedActions: AutomationAction[],
    createdBy: string | null,
    authoringActorId: string | null | undefined,
    previousConfirmationHashes: ReadonlySet<string> = new Set(),
    requireFreshReceipt = false,
  ): Promise<string | null> {
    const configs = collectFwbActionConfigs(actionType, actionConfig, nestedActions)
    if (configs.length === 0) return null
    if (triggerType !== APPROVAL_COMPLETED_TRIGGER) {
      return `action ${FWB_ACTION_TYPE} is only allowed on approval.completed rules (FWB0 D11)`
    }
    const templateIdRaw = (triggerConfig ?? {}).templateId
    const templateId = typeof templateIdRaw === 'string' ? templateIdRaw.trim() : ''
    // templateId presence/existence/visibility are already enforced by validateApprovalCompletedRuleAtSave
    // (which runs first); an empty id here would have thrown there.
    const outcomesRaw = (triggerConfig ?? {}).outcomes
    if (outcomesRaw !== undefined) {
      const ok = Array.isArray(outcomesRaw) && outcomesRaw.length === 1 && outcomesRaw[0] === 'approved'
      if (!ok) {
        return `${FWB_ACTION_TYPE} requires trigger_config.outcomes = ["approved"] (FWB0 D1 — writeback fires on approved completions only)`
      }
    }
    const versionResult = await this.queryFn(
      `SELECT t.active_version_id, v.form_schema
         FROM approval_templates t
         JOIN approval_template_versions v ON v.id = t.active_version_id
        WHERE t.id = $1`,
      [templateId],
    )
    const versionRow = versionResult.rows[0] as {
      active_version_id?: unknown
      form_schema?: unknown
    } | undefined
    const activeVersionId = typeof versionRow?.active_version_id === 'string'
      ? versionRow.active_version_id
      : ''
    if (!activeVersionId) return `${FWB_ACTION_TYPE} source template has no active version`
    const rawSchema = typeof versionRow?.form_schema === 'string'
      ? (() => { try { return JSON.parse(versionRow.form_schema as string) as unknown } catch { return null } })()
      : versionRow?.form_schema
    const schema = rawSchema && typeof rawSchema === 'object' && !Array.isArray(rawSchema)
      ? rawSchema as { fields?: unknown }
      : null
    const sourceFieldIds = new Set(
      (Array.isArray(schema?.fields) ? schema.fields : [])
        .map((field) => field && typeof field === 'object' && !Array.isArray(field)
          ? (field as { id?: unknown }).id
          : null)
        .filter((id): id is string => typeof id === 'string' && /[!-~]/.test(id)),
    )
    const scope = await actingForSheet(this.queryFn, sheetId)
    if (!(await isSheetInsideFence(this.queryFn, sheetId, scope))) return `${FWB_ACTION_TYPE} target sheet is unavailable`
    const ruleSheetResult = await this.queryFn('SELECT base_id FROM meta_sheets WHERE id = $1', [sheetId])
    const ruleBaseId = (ruleSheetResult.rows[0] as { base_id?: unknown } | undefined)?.base_id
    if (typeof ruleBaseId !== 'string' || !ruleBaseId) {
      return `${FWB_ACTION_TYPE} target sheet is unavailable`
    }
    // Per-config resolved targets (create → rule sheet; update → derived record-link sheet).
    // Authority checks below run against every distinct target.
    type ResolvedTarget = {
      targetSheetId: string
      targetBaseId: string
      mode: 'create' | 'update'
      targetFieldIds: string[]
    }
    const resolvedTargets: ResolvedTarget[] = []
    const confirmationHashes = new Set<string>()
    for (const config of configs) {
      const modeParsed = parseFwbWriteMode(config.mode)
      if (!modeParsed.ok) {
        return `${FWB_ACTION_TYPE} mapping config invalid: unknown_mode`
      }
      const mode = modeParsed.mode

      const normalized = normalizeFwbMappings(config.mappings)
      if (!normalized.ok) {
        return `${FWB_ACTION_TYPE} mapping config invalid: ${(normalized as { issue: string }).issue}`
      }
      if (hasUnavailableFwbNumberMapping(normalized.mappings)) {
        return `${FWB_ACTION_TYPE} mapping invalid: exact_number_mapping_unavailable`
      }
      for (const mapping of normalized.mappings) {
        if (!sourceFieldIds.has(mapping.formFieldId)) {
          return `${FWB_ACTION_TYPE} mapping invalid: unknown_form_field`
        }
      }
      const confirmedVersionId = typeof config.sourceTemplateVersionId === 'string'
        ? config.sourceTemplateVersionId.trim()
        : ''
      if (confirmedVersionId !== activeVersionId) {
        return `${FWB_ACTION_TYPE} sourceTemplateVersionId must match the active template version`
      }

      let targetSheetId = sheetId
      let targetBaseId = ruleBaseId
      let recordLinkFieldId: string | undefined
      if (mode === 'update') {
        const linkField = normalizeFwbUpdateRecordLinkFieldId(config.recordLinkFieldId)
        if (linkField.ok === false) {
          return `${FWB_ACTION_TYPE} mapping config invalid: ${linkField.issue}`
        }
        const derived = resolveRecordLinkTargetFromSchema(rawSchema, linkField.recordLinkFieldId)
        if (!derived) {
          return `${FWB_ACTION_TYPE} mapping invalid: unknown_record_link_field`
        }
        if (!(await isSheetInsideFence(this.queryFn, derived.sheetId, scope))) return `${FWB_ACTION_TYPE} target sheet is unavailable`
        // Membership: pinned sheet must still live in the pinned base (no client-supplied override).
        const membership = await this.queryFn(
          'SELECT base_id FROM meta_sheets WHERE id = $1',
          [derived.sheetId],
        )
        const liveBase = (membership.rows[0] as { base_id?: unknown } | undefined)?.base_id
        if (typeof liveBase !== 'string' || liveBase !== derived.baseId) {
          return `${FWB_ACTION_TYPE} target sheet is unavailable`
        }
        targetSheetId = derived.sheetId
        targetBaseId = derived.baseId
        recordLinkFieldId = linkField.recordLinkFieldId
      }

      // target-schema truth on the resolved target sheet (FWB-1 = rule sheet; FWB-2 = record-link pin)
      const targetIds = normalized.mappings.map((m) => m.targetFieldId)
      const fieldRes = await this.queryFn(
        'SELECT id, type, property FROM meta_fields WHERE sheet_id = $1 AND id = ANY($2::text[])',
        [targetSheetId, targetIds],
      )
      const byId = new Map<string, { type: string; property: unknown }>()
      for (const row of fieldRes.rows as Array<{ id: string; type: string; property: unknown }>) {
        byId.set(row.id, { type: row.type, property: row.property })
      }
      for (const m of normalized.mappings) {
        const field = byId.get(m.targetFieldId)
        if (!field) return `${FWB_ACTION_TYPE} mapping invalid: unknown_target_field`
        if (!isFwbTargetFieldTypeCompatible(field.type, m.targetType)) {
          return `${FWB_ACTION_TYPE} mapping invalid: target_type_mismatch`
        }
        if (m.targetType === 'select') {
          const property = typeof field.property === 'string'
            ? (() => { try { return JSON.parse(field.property as string) as Record<string, unknown> } catch { return {} } })()
            : (field.property && typeof field.property === 'object' ? field.property as Record<string, unknown> : {})
          const options = Array.isArray((property as { options?: unknown }).options)
            ? ((property as { options: unknown[] }).options)
            : []
          const allowed = new Set(
            options
              .map((o) => (o && typeof o === 'object' ? (o as { value?: unknown }).value : undefined))
              .filter((v): v is string => typeof v === 'string'),
          )
          for (const opt of m.selectOptions ?? []) {
            if (!allowed.has(opt)) return `${FWB_ACTION_TYPE} mapping invalid: select_option_not_on_field`
          }
        }
      }

      // Q6 gate 3: recorded confirmation = hash over the canonicalized subject (create omits mode keys)
      const stored = typeof config.confirmationHash === 'string' ? config.confirmationHash : ''
      const expected = deriveFwbConfirmationHash({
        templateId,
        sourceTemplateVersionId: confirmedVersionId,
        targetBaseId,
        targetSheetId,
        mappings: normalized.mappings,
        ...(mode === 'update'
          ? { mode: 'update' as const, recordLinkFieldId }
          : {}),
      })
      if (stored !== expected) {
        return `${FWB_ACTION_TYPE} actionConfig.confirmationHash must match the server-derived confirmation hash (FWB0 §11 Q6 gate 3)`
      }
      resolvedTargets.push({ targetSheetId, targetBaseId, mode, targetFieldIds: targetIds })
      confirmationHashes.add(stored)
    }

    // Q6 gate 1 at save binds the authorization to the actor performing this create/modify/enable,
    // while the data-plane identity remains the persisted rule creator. Checked per resolved target.
    if (!authoringActorId) return `${FWB_ACTION_TYPE} rules require an authenticated authoring actor`
    const targetAuthority = (targetId: string, userId: string) => {
      const result = resolveSheetCapabilitiesForUser(this.queryFn, targetId, userId, undefined, scope)
      return isMultiOrgStrict() ? result : result.catch(() => null)
    }
    const authoringAdmin = await rbacIsAdmin(authoringActorId).catch(() => false)
    if (!authoringAdmin) {
      for (const target of resolvedTargets) {
        const resolved = await targetAuthority(target.targetSheetId, authoringActorId)
        if (!resolved || !resolved.capabilities.canManageSheetAccess) {
          return `${FWB_ACTION_TYPE} rules require the creator, modifier, or enabler to be a platform admin or hold canManageSheetAccess on the target sheet (FWB0 §11 Q6 gate 1)`
        }
      }
    }

    // A digest is reproducible and therefore is not itself proof that the author saw and accepted
    // the disclosure. Require a server-persisted receipt for this actor and exact canonical subject.
    // Receipts may be reused for the same subject; any template/version/target/mapping change yields
    // a different hash and requires a fresh confirmation. A persisted unchanged hash remains editable
    // after audit retention removes its original receipt, except that disabled -> enabled is a fresh
    // activation decision and must be confirmed again. The hash is the durable rule contract while
    // operation_audit_logs remains a bounded audit surface rather than a permanent business ledger.
    for (const confirmationHash of confirmationHashes) {
      if (!requireFreshReceipt && previousConfirmationHashes.has(confirmationHash)) continue
      const receipt = await this.queryFn(
        `SELECT 1
           FROM operation_audit_logs
          WHERE actor_id = $1
            AND actor_type = 'user'
            AND action = 'automation.fwb_confirm'
            AND resource_type = 'automation_fwb_confirmation'
            AND resource_id = $2
            AND COALESCE(meta->>'confirmationHash', metadata->>'confirmationHash') = $3
          LIMIT 1`,
        [authoringActorId, sheetId, confirmationHash],
      ).catch(() => ({ rows: [] }))
      if (receipt.rows.length === 0) {
        return `${FWB_ACTION_TYPE} requires an actor-bound server confirmation receipt for the current mapping subject`
      }
    }

    // Q6 gate 2 and the canonical field-write spine: the persisted creator must still be able to
    // create a record and write every mapped target field. Hidden, computed, schema-readonly, and
    // per-subject read-only fields all fail closed through the same helpers used by REST/Yjs writes.
    // The resolved target loop keeps creator authority mode-aware (create vs edit) and per target.
    if (!createdBy) return `${FWB_ACTION_TYPE} rules require an authenticated creator`
    for (const target of resolvedTargets) {
      const creatorResolved = await targetAuthority(target.targetSheetId, createdBy)
      if (target.mode === 'update') {
        if (!creatorResolved?.capabilities.canEditRecord) {
          return `${FWB_ACTION_TYPE} rules require the creator to hold target-sheet edit-record authority (FWB0 §11 Q6 gate 2)`
        }
      } else if (!creatorResolved?.capabilities.canCreateRecord) {
        return `${FWB_ACTION_TYPE} rules require the creator to hold target-sheet create-record authority (FWB0 §11 Q6 gate 2)`
      }
      const targetFieldsWritable = await canUserWriteFwbTargetFields(
        this.queryFn,
        createdBy,
        target.targetSheetId,
        target.targetFieldIds,
        target.mode,
        scope,
      ).catch(() => false)
      if (!targetFieldsWritable) {
        return `${FWB_ACTION_TYPE} mappings contain one or more target fields that are not writable by the rule creator`
      }
    }
    return null
  }

  /**
   * T1-3 save-time validation for `approval.completed` rules. Returns an error string or null.
   * Ballot decisions: Q1 templateId REQUIRED + must reference an existing approval template (null-template
   * completions are v1 out-of-contract); Q2 the creator must hold `approvals:read` (re-checked at fire time);
   * Q3 record-less v1 — every action (top-level AND nested) must be a non-record-targeting side effect;
   * Q6 optional outcomes filter; Q8 conditions evaluate record data this trigger lacks — reject non-empty.
   */
  private async validateApprovalCompletedRuleAtSave(
    sheetId: string,
    triggerType: string,
    triggerConfig: Record<string, unknown> | null,
    actionType: string,
    nestedActions: AutomationAction[],
    conditions: ConditionGroup | null | undefined,
    createdBy: string | null,
  ): Promise<string | null> {
    if (triggerType !== APPROVAL_COMPLETED_TRIGGER) return null
    const config = triggerConfig ?? {}
    const templateIdRaw = config.templateId
    const templateId = typeof templateIdRaw === 'string' ? templateIdRaw.trim() : ''
    if (!templateId) return 'trigger_config.templateId is required for approval.completed rules'
    if (!APPROVAL_TEMPLATE_UUID_RE.test(templateId)) {
      return 'trigger_config.templateId must reference an existing approval template'
    }
    const template = await this.queryFn('SELECT id FROM approval_templates WHERE id = $1', [templateId])
    if (template.rows.length === 0) {
      return 'trigger_config.templateId must reference an existing approval template'
    }
    const outcomesRaw = config.outcomes
    if (outcomesRaw !== undefined) {
      if (!Array.isArray(outcomesRaw) || outcomesRaw.length === 0) {
        return 'trigger_config.outcomes must be a non-empty array when present'
      }
      for (const outcome of outcomesRaw) {
        if (typeof outcome !== 'string' || !APPROVAL_COMPLETED_OUTCOMES.has(outcome)) {
          return `trigger_config.outcomes contains an invalid outcome: ${String(outcome)}`
        }
      }
    }
    if (conditions) {
      const nodes = Array.isArray(conditions.conditions) ? conditions.conditions : null
      if (!nodes || nodes.length > 0) {
        return 'approval.completed rules cannot carry conditions (no record context in v1)'
      }
    }
    const actionTypes = new Set<string>([actionType, ...nestedActions.map((action) => action.type)])
    for (const type of actionTypes) {
      if (!APPROVAL_COMPLETED_ALLOWED_ACTION_TYPES.has(type)) {
        return `action ${type} is not allowed on approval.completed rules (record-less v1 allows: ${[...APPROVAL_COMPLETED_ALLOWED_ACTION_TYPES].join(', ')})`
      }
    }
    if (!createdBy) return 'approval.completed rules require an authenticated creator'
    if (!(await this.approvalCompletedCreatorAuthorized(createdBy))) {
      return 'approval.completed rules require the creator to hold approvals:read for the configured template'
    }
    if (!(await this.approvalTemplateVisibleToCreator(templateId, createdBy, sheetId))) {
      return 'trigger_config.templateId must reference an approval template visible to the rule creator'
    }
    return null
  }

  /**
   * A-2a mirror of validateApprovalCompletedRuleAtSave for approval.task_created rules: REQUIRED existing
   * templateId, no conditions (record-less v1), side-effect-only action allowlist (structurally no record
   * writes / start_approval / delete_record — the owner-ratified v1 boundary), and the same two creator
   * legs (approvals:read + template visibility) checked at save AND re-checked at fire.
   */
  private async validateApprovalTaskCreatedRuleAtSave(
    sheetId: string,
    triggerType: string,
    triggerConfig: Record<string, unknown> | null,
    actionType: string,
    nestedActions: AutomationAction[],
    conditions: ConditionGroup | null | undefined,
    createdBy: string | null,
  ): Promise<string | null> {
    if (triggerType !== APPROVAL_TASK_CREATED_TRIGGER) return null
    const config = triggerConfig ?? {}
    const templateIdRaw = config.templateId
    const templateId = typeof templateIdRaw === 'string' ? templateIdRaw.trim() : ''
    if (!templateId) return 'trigger_config.templateId is required for approval.task_created rules'
    if (!APPROVAL_TEMPLATE_UUID_RE.test(templateId)) {
      return 'trigger_config.templateId must reference an existing approval template'
    }
    const template = await this.queryFn('SELECT id FROM approval_templates WHERE id = $1', [templateId])
    if (template.rows.length === 0) {
      return 'trigger_config.templateId must reference an existing approval template'
    }
    if (conditions) {
      const nodes = Array.isArray(conditions.conditions) ? conditions.conditions : null
      if (!nodes || nodes.length > 0) {
        return 'approval.task_created rules cannot carry conditions (no record context in v1)'
      }
    }
    const actionTypes = new Set<string>([actionType, ...nestedActions.map((action) => action.type)])
    for (const type of actionTypes) {
      if (!APPROVAL_TASK_CREATED_ALLOWED_ACTION_TYPES.has(type)) {
        return `action ${type} is not allowed on approval.task_created rules (record-less v1 allows: ${[...APPROVAL_TASK_CREATED_ALLOWED_ACTION_TYPES].join(', ')})`
      }
    }
    if (!createdBy) return 'approval.task_created rules require an authenticated creator'
    if (!(await this.approvalCompletedCreatorAuthorized(createdBy))) {
      return 'approval.task_created rules require the creator to hold approvals:read for the configured template'
    }
    if (!(await this.approvalTemplateVisibleToCreator(templateId, createdBy, sheetId))) {
      return 'trigger_config.templateId must reference an approval template visible to the rule creator'
    }
    return null
  }

  /** T1-3 Q2 leg 1: the creator must hold `approvals:read` — checked at save AND re-checked at fire (fail-closed). */
  private async approvalCompletedCreatorAuthorized(createdBy: string | null): Promise<boolean> {
    return automationUserHasApprovalRead(this.queryFn, createdBy)
  }

  /**
   * T1-3 Q2 leg 2: the creator must SEE the template per approval_templates.visibility_scope — otherwise a
   * user with automation + approvals:read could bind a hidden template's completions and exfiltrate outcome
   * data via webhook/notification. Checked at save AND re-checked at fire. There is no request token at
   * either point, so the visibility actor is REBUILT FROM TRUSTED DB STATE (users.role/department/is_admin
   * + user_roles ids/names + RBAC permission codes) and evaluated through the SAME
   * applyTemplateVisibilityFilter predicate the template list/detail routes enforce. Fail-closed on any
   * lookup error and on a missing/inactive creator. In strict mode the creator sees with the rule: the templates of the
   * organization of its sheet.
   */
  private async approvalTemplateVisibleToCreator(templateId: string, createdBy: string | null, sheetId: string): Promise<boolean> {
    return automationTemplateVisibleToUser(this.queryFn, templateId, createdBy, await actingForSheet(this.queryFn, sheetId))
  }

  private rejectInboundWebhook(ruleId: string, reason: InboundWebhookRejectReason): InboundWebhookDispatchResult {
    try {
      metrics.automationWebhookRejectedTotal.labels(reason).inc()
    } catch {
      // Metrics must never change the webhook security outcome.
    }
    logger.warn(`webhook.received rejected rule=${ruleId || '<missing>'} reason=${reason}`)
    return { accepted: false, reason }
  }

  /**
   * T1-2 inbound webhook dispatch.
   *
   * The caller is NOT anonymous as mounted: `POST /api/multitable/automation/webhooks/:ruleId` is neither a
   * declared exception to the global session gate (auth/api-path-policy.ts `GLOBAL_GATE_EXCEPTIONS`; the
   * gate is in index.ts) nor matched by its two request-shaped exceptions (public-form token, OAPI `mst_`
   * allowlist), so the request must carry a valid session JWT before it reaches this method. That
   * session is then IGNORED in compatibility mode. In strict mode its verified organization limits which
   * rule sheets are reachable. Both modes require a verified signature. The request body is exposed as
   * `recordData`, but record context is intentionally synthetic (`recordId=''`, `actorId=null`):
   * caller-supplied `recordId` / `sheetId` / actor-shaped fields are data only and cannot retarget actions
   * or impersonate a user. Side effects run under the stored rule author, matching scheduled triggers.
   *
   * Every refusal is the same uniform `401 { ok:false }` at the route (design-lock decision 3: no
   * existence/state oracle); only the metric label and the log line carry the reason.
   *
   * SHEET LIVENESS (soft delete, #5803). This lane hands the rule straight to `executeRule`, so neither
   * `loadEnabledRules` nor the rule loaders ever see it — and the executor's same-sheet fast path does not
   * look at `meta_sheets`, so a `create_record` on the rule's own sheet INSERTed into a soft-deleted sheet
   * and `send_webhook` kept pushing data out. The check runs AFTER the signature verified, never before:
   * ahead of it, a caller without the secret would drive a `meta_sheets` read per request and take a
   * different code path depending on the sheet's state (a deleted sheet's rule would skip the HMAC check
   * altogether), leaving only timing noise between that state and the caller. After it, the only caller who
   * can reach the lookup already holds the rule's secret, and still gets the same uniform 401.
   */
  async handleInboundWebhook(
    ruleId: string,
    rawBody: Buffer,
    parsedBody: unknown,
    headers: Record<string, unknown>,
    nowMs = Date.now(),
    access: OrgBoundAccess = {},
  ): Promise<InboundWebhookDispatchResult> {
    if (!ruleId) return this.rejectInboundWebhook(ruleId, 'unknown_rule')
    if (rawBody.length === 0) return this.rejectInboundWebhook(ruleId, 'missing_body')
    if (!isTopLevelWebhookJsonObject(parsedBody)) return this.rejectInboundWebhook(ruleId, 'invalid_body')

    const rule = await this.getRule(ruleId)
    if (!rule) return this.rejectInboundWebhook(ruleId, 'unknown_rule')
    if (rule.trigger_type !== WEBHOOK_RECEIVED_TRIGGER) return this.rejectInboundWebhook(ruleId, 'wrong_trigger')
    if (!rule.enabled) return this.rejectInboundWebhook(ruleId, 'disabled')

    const secret = inboundWebhookSecret(rule.trigger_config)
    if (!secret) return this.rejectInboundWebhook(ruleId, 'missing_secret')

    const verified = verifyInboundWebhookSignature({
      rawBody,
      secret,
      timestampHeader: headers[INBOUND_WEBHOOK_TIMESTAMP_HEADER],
      signatureHeader: headers[INBOUND_WEBHOOK_SIGNATURE_HEADER],
      nowMs,
    })
    if (verified.ok === false) return this.rejectInboundWebhook(ruleId, verified.reason)

    // Check the sheet only after signature verification.
    if (!(await this.ruleSheetLive(rule, WEBHOOK_RECEIVED_TRIGGER, {}, access))) {
      return this.rejectInboundWebhook(ruleId, 'sheet_deleted')
    }

    const triggerEvent: AutomationEventPayload & Record<string, unknown> = {
      sheetId: rule.sheet_id,
      recordId: '',
      data: parsedBody,
      actorId: null,
      _triggeredBy: WEBHOOK_RECEIVED_TRIGGER,
      webhook: {
        body: parsedBody,
      },
    }
    const execution = await this.executeRule(toExecutorRule(rule), triggerEvent)
    return { accepted: true, execution }
  }

  /** For whom the rules of a sheet run without a request: for its organization, and for nobody while that one is not active. */
  private async actingForRules(sheetId: string): Promise<OrgBoundAccess> {
    const { actingOrgId } = await actingForSheet(this.queryFn, sheetId)
    return await deriveEntryOrg(this.queryFn, actingOrgId) ?? {}
  }

  /**
   * Strict mode, before an event is claimed for a rule: while the organization of the sheet is not active its rules wait like
   * switched-off ones. An event from the queue stays there: this throws, the queue delivers it again and in the end keeps it
   * as a dead letter. Without the queue nothing holds the event, and it passes.
   */
  private async rulesHaveToWait(sheetId: string, queued = isDurableDeliveryEnabled()): Promise<boolean> {
    if ((await this.actingForRules(sheetId)).actingOrgId) return false
    if (queued) throw new Error('The organization of these automation rules is not active; the event waits')
    logger.warn(`Automation rules of sheet ${sheetId} not started: their organization is not active`)
    return true
  }

  async handleEvent(eventType: string, payload: AutomationEventPayload): Promise<void> {
    const depth = typeof payload._automationDepth === 'number' ? payload._automationDepth : 0
    if (depth >= MAX_AUTOMATION_DEPTH) {
      logger.warn(`Automation recursion guard triggered (depth=${depth}) for ${eventType} on sheet ${payload.sheetId}`)
      return
    }

    const { sheetId, recordId } = payload
    if (!sheetId || !recordId) return

    const rules = await this.loadEnabledRules(sheetId)
    if (rules.length === 0) return

    const triggerType = TRIGGER_TYPE_BY_EVENT[eventType]
    if (!triggerType) return

    const dedupKey = buildAutomationEventDedupKey(eventType, payload)
    if (dedupKey) {
      this.kickEventDedupLedgerSweepIfDue(Date.now())
    }

    for (const rule of rules) {
      const execRule = toExecutorRule(rule)

      if (!matchesTrigger(execRule.trigger, triggerType, payload)) continue
      if (isMultiOrgStrict() && await this.rulesHaveToWait(sheetId)) return

      try {
        if (dedupKey) {
          await this.runWithEventDedup(rule.id, dedupKey, () => this.executeRule(execRule, payload))
        } else {
          await this.executeRule(execRule, payload)
        }
      } catch (err) {
        logger.error(
          `Automation rule ${rule.id} action failed`,
          err instanceof Error ? err : undefined,
        )
      }
    }
  }

  /**
   * Strict mode: why a rule has no run, or null. Never throws: the callers above have used the event up by now, so a check
   * that failed is a failed run that can be retried.
   */
  private async ownerRefusal(rule: ExecutorRule): Promise<string | null> {
    try {
      return await memberOrgOfSheet(this.queryFn, rule.sheetId, rule.createdBy) ? null : RULE_OWNER_NOT_IN_ORGANIZATION_MESSAGE
    } catch {
      return RULE_OWNER_UNAVAILABLE_MESSAGE
    }
  }

  /**
   * Strict mode: the refusal of a rule whose owner is no member of the organization of its sheet. An event of the
   * organization does not pass such a rule over in silence, whatever else its owner may no longer do: the run is recorded
   * as refused, and that by the look that found it out.
   */
  private async ownerLeft(rule: AutomationRule): Promise<string | undefined> {
    if (!isMultiOrgStrict()) return undefined
    return await this.ownerRefusal(toExecutorRule(rule)) === RULE_OWNER_NOT_IN_ORGANIZATION_MESSAGE ? RULE_OWNER_NOT_IN_ORGANIZATION_MESSAGE : undefined
  }

  /**
   * Execute a rule via the V1 executor and log the result.
   *
   * In strict mode a rule acts for the organization of its sheet through its owner. Without one there the run is recorded as
   * failed and no action runs.
   */
  async executeRule(
    rule: ExecutorRule,
    triggerEvent: unknown,
    retryMeta?: { rerunOfExecutionId: string; initiatedBy: string; rootExecutionId?: string },
    dispatchMode: AutomationDispatchMode = 'live',
    executionIdentity?: { rootExecutionId?: string; ledgerKind?: ExecutionLedgerKind },
    /** What the caller has found out already. It is recorded as it was found, whatever has changed since. */
    refused?: string,
  ): Promise<AutomationExecution> {
    // A merged approval preview is a pure description. It must not allocate
    // a workflow job, a row-level approval bridge, a plan or a run log.
    if (dispatchMode === 'simulate' && rule.actions.length === 1 && rule.actions[0].type === 'start_approval'
      && Object.hasOwn(rule.actions[0].config ?? {}, 'mergeRows')) {
      return this.executor.execute(rule, triggerEvent, undefined, undefined, dispatchMode)
    }
    const refusal = refused ?? (isMultiOrgStrict() ? await this.ownerRefusal(rule) : null)
    const persistJobs = rule.executionMode === 'workflow_job_v1'
    const rootExecutionId = executionIdentity?.rootExecutionId ?? retryMeta?.rootExecutionId
    const ledgerKind = executionIdentity?.ledgerKind ?? 'execution'
    // A6-1: ONLY opted-in rules ('workflow_job_v1') get a per-action job lifecycle. Legacy rules
    // pass no factory → executor writes zero job rows (opt-out path is byte-identical to today).
    // This is the single place the path is chosen, so a retry of an opt-in rule also writes jobs.
    const jobLifecycleFactory = persistJobs
      ? (executionId: string) => this.buildJobLifecycle(
          executionId,
          rule,
          triggerEvent,
          rootExecutionId,
          dispatchMode,
          ledgerKind,
        )
      : undefined
    // #4196: thread the retry lineage root into the executor so its ExecutionContext.rootExecutionId keys
    // Class-A claims on the ORIGINAL execution's root (a retry re-running the same action → duplicate →
    // skip). A first run has no retryMeta, so the executor defaults the root to its own execution id.
    const execution = await this.executor.execute(
      rule,
      triggerEvent,
      jobLifecycleFactory,
      rootExecutionId,
      dispatchMode,
      ledgerKind,
      refusal,
    )
    if (retryMeta) {
      // A5: stamp retry provenance onto the NEW execution before persistence.
      execution.rerunOfExecutionId = retryMeta.rerunOfExecutionId
      execution.initiatedBy = retryMeta.initiatedBy
    }
    try {
      const persistedExecution = dispatchMode === 'simulate'
        ? valuesFreeSimulationExecution(execution)
        : execution
      if (persistJobs) {
        await this.logService.updateRecordedExecution(persistedExecution)
      } else {
        await this.logService.record(persistedExecution)
      }
      this.notifyRuleFailure(rule, execution, ledgerKind, dispatchMode)
    } catch (err) {
      logger.error('Automation execution log persistence failed', err instanceof Error ? err : undefined)
    }
    return execution
  }

  /** A normal resume also has initiatedBy. Only rerunOfExecutionId identifies a manual retry. */
  private notifyRuleFailure(
    rule: Pick<ExecutorRule, 'id' | 'name' | 'sheetId' | 'createdBy'> | null,
    execution: Pick<AutomationExecution, 'status' | 'triggeredBy' | 'rerunOfExecutionId' | 'dryRun'>,
    ledgerKind: ExecutionLedgerKind,
    dispatchMode: AutomationDispatchMode = 'live',
  ): void {
    if (process.env.AUTOMATION_RULE_FAILURE_NOTIFY_ENABLED !== 'true'
      || dispatchMode !== 'live' || ledgerKind !== 'execution' || execution.dryRun
      || execution.status !== 'failed' || execution.rerunOfExecutionId != null
      || ['manual_test', 'integration_preview', 'steps_preview', 'row_fill', 'button'].includes(execution.triggeredBy)
    ) return

    const deliver = async (): Promise<void> => {
      const creator = rule?.createdBy?.trim()
      if (!rule || !creator || !rule.sheetId?.trim()) {
        logger.warn('Automation failure notice skipped because the creator or sheet is missing')
        return
      }
      const { id, sheetId, name } = rule
      const started = Date.now()
      const query: AutomationQueryFn = (text, params) => {
        const timeoutMs = RULE_FAILURE_NOTIFY_BUDGET_MS - (Date.now() - started)
        if (timeoutMs <= 0) throw new Error('Automation failure notice timed out')
        return this.queryFn(text, params, { timeoutMs })
      }
      const members = await loadSheetMemberUserIdSet(query, sheetId)
      if (!members.has(creator)) {
        logger.warn('Automation failure notice skipped because the creator is outside the active sheet roster')
        return
      }

      const clean = name.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '').trim()
      const label = Array.from(clean).slice(0, 60).join('').trimEnd() || '未命名'
      await insertRecordSubscriptionNotifications(query, {
        idempotencyKey: `automation-rule-failure:${id}:${Math.floor(started / RULE_FAILURE_NOTIFY_WINDOW_MS)}`,
        userIds: [creator],
        sheetId,
        recordId: '',
        actorId: null,
        eventType: 'notification.sent',
        message: `自动化规则「${label}」运行失败，请到「更多 → 自动化运行」查看。`,
      })
    }

    // Approval continuations can finish after producer drain. Track the full DB task on the
    // consumer barrier without making the run wait for it or emitting another automation event.
    this.trackLifecycleTask(this.completionConsumerInFlight, deliver(), () => {
      logger.warn('Automation failure notice skipped because the roster lookup or inbox write failed')
    })
  }

  private buildJobLifecycle(
    executionId: string,
    rule: ExecutorRule,
    triggerEvent: unknown,
    rootExecutionId?: string,
    dispatchMode: AutomationDispatchMode = 'live',
    ledgerKind: ExecutionLedgerKind = 'execution',
  ): ActionJobLifecycle {
    const jobLifecycle = this.jobService.lifecycleFor(executionId, { id: rule.id, sheetId: rule.sheetId })
    return {
      onExecutionStarted: (execution: AutomationExecution) => this.logService.record(
        dispatchMode === 'simulate' ? valuesFreeSimulationExecution(execution) : execution,
      ),
      onStart: jobLifecycle.onStart,
      onSettled: (stepIndex, action, result, meta) => jobLifecycle.onSettled(
        stepIndex,
        action,
        dispatchMode === 'simulate' ? valuesFreeSimulationStep(result) : result,
        meta,
      ),
      onSkipped: jobLifecycle.onSkipped,
      // A6-2: a wait_for_callback step persists the suspension + suspended job, then the executor stops.
      onSuspend: (stepIndex: number, action: AutomationAction): Promise<void> =>
        this.suspensionService
          .create({
            executionId,
            rootExecutionId: rootExecutionId ?? executionId,
            ledgerKind,
            rule: { id: rule.id, sheetId: rule.sheetId, actions: rule.actions },
            recordId: ((triggerEvent as Record<string, unknown>)?.recordId as string) ?? '',
            triggerEvent,
            stepIndex,
            action,
          })
          .then(() => undefined),
      // A6-3-3: a branch-local wait_for_callback persists the branch suspension (with cursor)
      // + a suspended branch-child job, then the executor stops; resume continues the branch tail.
      onSuspendBranch: (cursor, action: AutomationAction): Promise<void> =>
        this.suspensionService
          .createBranchLocal({
            executionId,
            rootExecutionId: rootExecutionId ?? executionId,
            ledgerKind,
            rule: { id: rule.id, sheetId: rule.sheetId, actions: rule.actions },
            recordId: ((triggerEvent as Record<string, unknown>)?.recordId as string) ?? '',
            triggerEvent,
            cursor,
            action,
          })
          .then(() => undefined),
      // W6-1: create one approval, then either suspend pending completion or continue immediately
      // if the approval auto-completed during createApproval().
      onStartApproval: async (stepIndex: number, action: AutomationAction, context: ExecutionContext) => {
        const result = await this.approvalBridgeService.startApproval({
          execution: { id: executionId, rootExecutionId, ledgerKind },
          rule: { id: rule.id, sheetId: rule.sheetId, actions: rule.actions, createdBy: rule.createdBy },
          context,
          stepIndex,
          action,
        })
        if (result.suspended) return { suspended: true }
        return { suspended: false, result: result.result }
      },
    }
  }

  /**
   * A5 — whole-execution retry. Re-runs a failed/skipped execution using the
   * CURRENT enabled rule (live credentials) + the original STORED trigger_event,
   * producing a NEW execution linked by `rerun_of_execution_id`. The original run
   * is immutable. Returns a discriminated result (mirrors `requireRecordReadable`)
   * so the route maps precise status codes (A4 design-lock #2039, D1/D2/D7).
   *
   * NOTE (A4-D1 / known limitation): the stored trigger_event is REDACTED — A1
   * scrubs secret-shaped values (incl. inside the record `data` map) before
   * persist. Retry credentials come from the current rule, never the snapshot;
   * but a record field that was secret-shaped will replay as `<redacted>` into
   * conditions/actions. Documented in the A5 verification doc; raw-secret storage
   * was explicitly rejected.
   */
  async retryExecution(
    executionId: string,
    initiatedBy: string,
    canReadSheet?: AutomationStoredRunSheetCheck,
    access: OrgBoundAccess = {},
  ): Promise<{ execution: AutomationExecution } | { status: number; code: string; message: string }> {
    const original = await this.logService.getById(executionId, access)
    if (!original || (canReadSheet && !(await canReadSheet(original.sheetId)))) {
      return { status: 404, code: 'NOT_FOUND', message: `Execution ${executionId} not found` }
    }
    if (original.status !== 'failed' && original.status !== 'skipped') {
      return {
        status: 409,
        code: 'NOT_RETRYABLE',
        message: `Only failed/skipped executions can be retried (got ${original.status})`,
      }
    }
    // #4196 §2.2: a manual test run is re-issued through testRun(), never promoted into the
    // kind='execution' retry namespace. `testRun()` stamps this server-owned durable origin and the log
    // mapper restores it from `triggered_by`, so the decision does not trust request payload identity.
    if (original.triggeredBy === 'manual_test') {
      return {
        status: 409,
        code: 'TEST_RUN_NOT_RETRYABLE',
        message: 'Manual test-run executions cannot be retried as live executions',
      }
    }
    if (!isRetryableStoredTriggerEvent(original.triggerEvent)) {
      // Fail closed (A4-D7): null/undefined, array, or empty `{}` cannot rebuild context.
      return { status: 409, code: 'MISSING_TRIGGER_EVENT', message: 'Original execution has no usable stored trigger event to retry' }
    }
    // 客户反馈 2026-09-24 #3 final review F2: every step skipped because the trigger record is gone — a retry
    // replays the same trigger against the same record id and can only skip again. Decided from the stored row
    // alone, like the three refusals above: before the sweep kick, the rule read and the one-shot first-retry
    // marker, and nothing is recorded.
    if (isTargetRecordMissingSkippedExecution(original)) {
      return {
        status: 409,
        code: 'TARGET_RECORD_MISSING_NOT_RETRYABLE',
        message: 'Every step of this execution was skipped because its trigger record no longer exists; a retry cannot change that',
      }
    }
    this.kickAutomationRetryLedgerSweepIfDue(Date.now())
    const lineage = await this.collectExecutionLineage(original)
    const lineageIds = lineage.map((execution) => execution.id)
    const rootExecution = lineage.at(-1) ?? original
    const rootExecutionId = rootExecution.id
    if (!isWithinAutomationRetryWindow(rootExecution.triggeredAt)) {
      return {
        status: 409,
        code: 'RETRY_WINDOW_EXPIRED',
        message: 'The original execution is outside the retry evidence retention window',
      }
    }
    if (await this.approvalBridgeService.hasCreatedApprovalForAnyExecution(lineageIds)) {
      return {
        status: 409,
        code: 'START_APPROVAL_ALREADY_CREATED',
        message: 'Executions that already created an approval cannot be whole-execution retried in W6-1',
      }
    }
    // A retry would send the email again to those who have it, unless the ledger of sends stops it.
    if (lineage.some(isEmailPartlySent)
      && !(isClassBOutboundEnabled() && await hasAutomationRetryLedgerEvidence(this.queryFn, rootExecutionId, { classA: false, classB: true }))) {
      return {
        status: 409,
        code: 'RETRY_LEDGER_EVIDENCE_MISSING',
        message: 'An email of this execution was accepted for some of its receivers only, and there is no evidence that would keep a retry from sending it to them again',
      }
    }
    const rule = await this.getRule(original.ruleId)
    if (!rule || !rule.enabled || (isMultiOrgStrict() && rule.sheet_id !== original.sheetId)) {
      return { status: 409, code: 'RULE_MISSING_OR_DISABLED', message: `Rule ${original.ruleId} is missing or disabled; cannot retry` }
    }
    const execRule = toExecutorRule(rule)
    // #4196 §4 — refuse a retry whose rule changed since the original run. A config-only edit (same action
    // types, rotated URL/token/target) silently rebinds the action's identity, so replaying the OLD execution
    // against the NEW config could double-apply or apply to the wrong target. Compare the current rule's
    // RAW-config §2.1 fingerprint against the one captured at the original run (the type-only
    // computeActionFingerprint the suspend/resume guards use is blind to config-only edits). Rollout-safe:
    // executions that predate the fingerprint column carry `null` and are NOT guarded (non-regressing).
    if (
      original.ruleActionFingerprint != null &&
      deriveRuleActionSetFingerprint(execRule.actions).hash !== original.ruleActionFingerprint
    ) {
      return {
        status: 409,
        code: 'RULE_CHANGED',
        message: 'Rule actions changed since the original execution; cannot retry safely',
      }
    }
    // SHEET LIVENESS (soft delete, #5803). A retry hands the CURRENT rule straight to `executeRule`, so no
    // rule loader ever filtered it, and the executor's same-sheet fast path never reads `meta_sheets`.
    // Checked after the rule/fingerprint gates (they write nothing) and BEFORE the first-retry marker below:
    // that claim is a one-shot CAS on the lineage root, and spending it on a refused attempt would make the
    // post-restore retry a "not the first retry" — which, with the Class-A/B ledger families on, must show
    // ledger evidence the original may never have written.
    // Answered like every other refusal on this lane — a coded 409, nothing persisted. It is NOT recorded as
    // a new execution row (the #5800 bridge refusal is recorded because no caller is there to answer; here
    // the admin is): the original run is immutable (A5), and a refusal row would join the lineage — a later
    // retry of THAT row is never "first", so with the ledger families on and no evidence it would be refused
    // AND spend the marker — and it would count as a failed run in the rule's stats. The WARN carries the
    // execution id. A failed lookup: compatibility mode fails OPEN and the retry goes on, like every other lane
    // in this file; strict mode throws, the request answers 500, and because nothing was run and the marker below
    // was not spent, the same retry can be asked for again.
    // A retry replays the stored event without passing through the template-keyed rule loader.
    const storedEvent = original.triggerEvent
    if (isMultiOrgStrict() && (rule.trigger_type === APPROVAL_COMPLETED_TRIGGER
      || rule.trigger_type === APPROVAL_TASK_CREATED_TRIGGER
      || (typeof storedEvent.eventType === 'string' && storedEvent.eventType.startsWith('approval.')))) {
      const approval = isRecord(storedEvent.approval) ? storedEvent.approval : undefined
      const instanceId = typeof approval?.instanceId === 'string' ? approval.instanceId : undefined
      if (!(await this.sheetsForApproval(instanceId, [rule.sheet_id])).has(rule.sheet_id)) {
        return { status: 409, code: SHEET_DELETED_CODE, message: RETRY_SHEET_DELETED_MESSAGE }
      }
    }
    if (!(await this.ruleSheetLive(rule, 'automation.retry', { executionId: original.id }))) {
      return { status: 409, code: SHEET_DELETED_CODE, message: RETRY_SHEET_DELETED_MESSAGE }
    }
    if (isMultiOrgStrict() && !await memberOrgOfSheet(this.queryFn, rule.sheet_id, rule.created_by)) {
      return { status: 409, code: 'RULE_MISSING_OR_DISABLED', message: RULE_OWNER_NOT_IN_ORGANIZATION_MESSAGE }
    }
    // R-69 I6d r7 (T-layer default; the rules R1 / R2 are stated verbatim at INTEGRATION_RUN_EVENT_RETRY_DISABLED_
    // MESSAGE): an integration execution is re-run only when the run-time gates still hold AND the retrying admin holds
    // the authority themself — the route's requireAdminRole is a GLOBAL role and says nothing about the rule's tenant.
    // After the rule / fingerprint / sheet gates (they write nothing) and BEFORE the one-shot first-retry marker below
    // (a refused attempt must not spend it) and executeRule: nothing is sent, claimed, leased or called. Answered like
    // every other refusal on this lane (a coded 409, nothing recorded). The two kinds are judged independently and in a
    // fixed order (R1, then R2): a pass of one never skips the other.
    // R1 — integration.run_finished. The CURRENT rule (what would run) and the STORED trigger event (what would be
    // replayed) must agree that this is one: the action fingerprint above does not cover the trigger, so a rule retyped
    // since the run would otherwise replay a stored run with no binding to check, or an empty payload into an alert.
    const ruleIsRunFinished = rule.trigger_type === INTEGRATION_RUN_FINISHED_TRIGGER
    const eventIsRunFinished = isRecord(original.triggerEvent) && original.triggerEvent.eventType === INTEGRATION_RUN_FINISHED_EVENT_TYPE
    if (ruleIsRunFinished || eventIsRunFinished) {
      // The switch, re-read here exactly as dispatch reads it on every event (exact literal 'true').
      if (!isIntegrationAutomationRunEventEnabled()) {
        return { status: 409, code: 'INTEGRATION_RUN_EVENT_DISABLED', message: INTEGRATION_RUN_EVENT_RETRY_DISABLED_MESSAGE }
      }
      if (ruleIsRunFinished !== eventIsRunFinished) {
        return { status: 409, code: 'RULE_CHANGED', message: INTEGRATION_RUN_FINISHED_RETRY_KIND_CHANGED_MESSAGE }
      }
      const runFinishedVerdict = await this.integrationRunFinishedRetryVerdict(rule, original, initiatedBy)
      if (runFinishedVerdict === 'creator') {
        return { status: 409, code: 'INTEGRATION_RUN_FINISHED_RETRY_CREATOR_UNAUTHORIZED', message: INTEGRATION_RUN_FINISHED_RETRY_CREATOR_UNAUTHORIZED_MESSAGE }
      }
      if (runFinishedVerdict === 'actor') {
        return { status: 409, code: 'INTEGRATION_RUN_FINISHED_RETRY_UNAUTHORIZED', message: INTEGRATION_RUN_FINISHED_RETRY_UNAUTHORIZED_MESSAGE }
      }
    }
    // R2 — run_integration_job anywhere in the CURRENT rule's actions: B1's acting-user judgement (the executor's
    // predicate on a READ COMMITTED transaction, in the rule's stamped binding tenant), with the retrying admin as the
    // acting user. The bound creator stays the executor's to check on the run itself.
    const jobRetryVerdict = await this.runIntegrationJobActorVerdict(initiatedBy, {
      actionType: rule.action_type,
      actionConfig: (rule.action_config ?? null) as Record<string, unknown> | null,
      actions: rule.actions ?? null,
    }, 'retry')
    if (jobRetryVerdict === 'unauthorized') {
      return { status: 409, code: 'RUN_INTEGRATION_JOB_RETRY_UNAUTHORIZED', message: RUN_INTEGRATION_JOB_RETRY_UNAUTHORIZED_MESSAGE }
    }
    if (jobRetryVerdict === 'unavailable') {
      return { status: 409, code: 'RUN_INTEGRATION_JOB_RETRY_UNAUTHORIZED', message: RUN_INTEGRATION_JOB_RETRY_AUTHORITY_UNAVAILABLE_MESSAGE }
    }
    const callConnectionShape = {
      actionType: rule.action_type,
      actionConfig: (rule.action_config ?? null) as Record<string, unknown> | null,
      actions: rule.actions ?? null,
    }
    const branchSteps = carriesBranchSteps(callConnectionShape)
    const callConnectionRefusal = await gateCallConnectionActor(initiatedBy, callConnectionShape, this.callConnectionReadDeps('retry'), rule.created_by)
      ?? (branchSteps ? await gateCallConnectionEnable({ sheetId: rule.sheet_id, shape: callConnectionShape }, this.queryFn) : null)
    if (callConnectionRefusal?.code === 'CALL_CONNECTION_DISABLED') {
      return { status: 409, code: 'CALL_CONNECTION_DISABLED', message: callConnectionRefusal.message }
    }
    // The second is what a save tells the creator; a retry says the same to everyone.
    if (callConnectionRefusal?.code === 'CALL_CONNECTION_USER_UNAUTHORIZED' || callConnectionRefusal?.code === 'CALL_CONNECTION_OPERATION_UNAVAILABLE') {
      return { status: 409, code: 'CALL_CONNECTION_USER_UNAUTHORIZED', message: CALL_CONNECTION_USER_UNAUTHORIZED.message }
    }
    // A step option that is switched off, or a sheet that no longer qualifies: the message says which.
    if (callConnectionRefusal) {
      return { status: 409, code: 'CALL_CONNECTION_RULE_NOT_RUNNABLE', message: callConnectionRefusal.message }
    }
    const unattendedRefusal = unattendedRunRefusal(callConnectionShape)
    if (unattendedRefusal?.code === 'CALL_CONNECTION_SCHEDULE_DISABLED') {
      return { status: 409, code: 'CALL_CONNECTION_SCHEDULE_DISABLED', message: unattendedRefusal.message }
    }
    if (branchSteps && unattendedRefusal) {
      return { status: 409, code: 'CALL_CONNECTION_RULE_NOT_RUNNABLE', message: unattendedRefusal.message }
    }
    const firstRetryAttempt = await claimFirstAutomationRetryAttempt(this.queryFn, rootExecutionId)
    const isGenuinelyFirstRetry = firstRetryAttempt && original.rerunOfExecutionId == null
    const retryLedgerFamilies = retryLedgerFamiliesForActions(execRule.actions)
    if (
      !isGenuinelyFirstRetry
      && (retryLedgerFamilies.classA || retryLedgerFamilies.classB)
      && !(await hasAutomationRetryLedgerEvidence(this.queryFn, rootExecutionId, retryLedgerFamilies))
    ) {
      return {
        status: 409,
        code: 'RETRY_LEDGER_EVIDENCE_MISSING',
        message: 'Retry evidence for this execution lineage is missing',
      }
    }
    const execution = await this.executeRule(execRule, original.triggerEvent, {
      rerunOfExecutionId: original.id,
      initiatedBy,
      rootExecutionId,
    })
    return { execution }
  }

  private async collectExecutionLineage(
    execution: AutomationExecution,
  ): Promise<AutomationExecution[]> {
    const executions: AutomationExecution[] = []
    const seen = new Set<string>()
    let current: AutomationExecution | null = execution
    for (let depth = 0; current && depth < 16; depth++) {
      if (seen.has(current.id)) break
      seen.add(current.id)
      executions.push(current)
      const parentId = current.rerunOfExecutionId
      if (!parentId || seen.has(parentId)) break
      current = (await this.logService.getById(parentId, 'continuation')) ?? null
    }
    return executions
  }

  /** Strict mode: whether what waits belongs to the organization of the access, its sheet, its rule and the run it is part of alike. */
  private async suspensionInsideFence(suspension: Pick<SuspensionRow, 'sheetId' | 'ruleId' | 'executionId'>, access: OrgBoundAccess): Promise<boolean> {
    if (!isMultiOrgStrict()) return true
    if (!suspension.sheetId || !await isSheetInsideFence(this.queryFn, suspension.sheetId, access)) return false
    const rule = await this.getRule(suspension.ruleId)
    if (rule && rule.sheet_id !== suspension.sheetId && !await isSheetInsideFence(this.queryFn, rule.sheet_id, access)) return false
    const execution = await this.logService.getById(suspension.executionId, 'continuation')
    return !execution || execution.sheetId === suspension.sheetId
  }

  /**
   * A6-2 — resume a suspended execution (admin-gated). Mirrors {@link retryExecution}'s
   * discriminated result so the route maps precise status codes. Re-derives context from the
   * CURRENT rule + a re-fetched record + the stored (redacted) trigger event (D4); guards
   * rule-drift via the action fingerprint (D4b); claims the token single-use (D8); then
   * continues the tail from the step AFTER the wait. Validation failures (404/409) do NOT
   * consume the token — the claim is the last gate before continuing.
   */
  async resumeExecution(
    resumeToken: string,
    initiatedBy: string,
    canReadSheet?: AutomationStoredRunSheetCheck,
    access: OrgBoundAccess = {},
  ): Promise<{ execution: AutomationExecution } | { status: number; code: string; message: string }> {
    const suspension = await this.suspensionService.findByToken(resumeToken)
    if (!suspension || !(await this.suspensionInsideFence(suspension, access)) || (canReadSheet && !(await canReadSheet(suspension.sheetId)))) {
      return { status: 404, code: 'NOT_FOUND', message: 'Unknown resume token' }
    }
    if (suspension.status !== 'pending') {
      return { status: 409, code: 'ALREADY_RESUMED', message: `Suspension is ${suspension.status}, not resumable` }
    }
    // A6-3-3 resume-cursor gate — fail closed BEFORE any token claim:
    // - `invalid`: a non-null but malformed / unknown cursor must NEVER fall back to the
    //   top-level step_index path (that is the corrupt-branch-cursor fail-open we close).
    // - `condition_branch`: branch-aware resume lands in the next slice; until then fail
    //   closed rather than mis-resume a branch suspension via the top-level path.
    if (suspension.resumeCursor.kind === 'invalid') {
      return { status: 409, code: 'SUSPENSION_CURSOR_INVALID', message: 'Suspension resume cursor is invalid; cannot resume safely' }
    }
    const resumeCursor = suspension.resumeCursor // top_level | { condition_branch, cursor }
    // Re-load the CURRENT rule (D4); fail closed if missing/disabled (T7).
    const rule = await this.getRule(suspension.ruleId)
    if (!rule || !rule.enabled || (isMultiOrgStrict() && rule.sheet_id !== suspension.sheetId)) {
      return { status: 409, code: 'RULE_MISSING_OR_DISABLED', message: `Rule ${suspension.ruleId} is missing or disabled; cannot resume` }
    }
    const execRule = toExecutorRule(rule)
    // D4b rule-drift guard: step_index is only valid against the suspend-time action array.
    const currentFp = computeActionFingerprint(execRule.actions)
    if (currentFp.count !== suspension.actionFingerprint.count || currentFp.hash !== suspension.actionFingerprint.hash) {
      return { status: 409, code: 'RULE_CHANGED', message: 'Rule actions changed since suspend; cannot resume safely' }
    }
    // A6-3-3 branch drift guard (still BEFORE the claim): the selected branch must still exist and
    // its action sequence must match the suspend-time fingerprint, else resume could re-enter the
    // wrong branch position. The top-level fingerprint above only covers top-level action types.
    if (resumeCursor.kind === 'condition_branch') {
      const branchCursor = resumeCursor.cursor
      const parentAction = execRule.actions[branchCursor.parentStepIndex]
      const parentConfig = (parentAction?.config ?? {}) as {
        branches?: Array<{ key?: unknown; actions?: AutomationAction[] }>
        defaultBranch?: { key?: unknown; actions?: AutomationAction[] } | null
      }
      const branch = [
        ...(Array.isArray(parentConfig.branches) ? parentConfig.branches : []),
        ...(parentConfig.defaultBranch ? [parentConfig.defaultBranch] : []),
      ].find((candidate) => candidate.key === branchCursor.branchKey)
      if (!parentAction || parentAction.type !== 'condition_branch' || !branch || !Array.isArray(branch.actions)) {
        return { status: 409, code: 'RULE_CHANGED', message: 'Selected branch no longer exists; cannot resume safely' }
      }
      const branchFp = computeActionFingerprint(branch.actions)
      if (
        branchFp.count !== branchCursor.branchActionFingerprint.count ||
        branchFp.hash !== branchCursor.branchActionFingerprint.hash
      ) {
        return { status: 409, code: 'RULE_CHANGED', message: 'Selected branch actions changed since suspend; cannot resume safely' }
      }
      // Semantic-corruption guard (still BEFORE the claim). The branch fingerprint only hashes branch
      // action TYPES, so a structurally-valid cursor whose branchActionIndex points at a NON-wait action
      // (with tampered ids) would otherwise pass and let continueBranchExecution settle that non-wait
      // action as the suspended wait. The cursor must (a) point at a branch-local wait_for_callback, and
      // (b) carry the deterministic ids for this execution + branch position (stepKey / parentJobId /
      // branchJobId / upstreamJobId are pure functions of executionId + parentStepIndex + branchKey +
      // branchActionIndex). Any mismatch fails closed.
      if (branch.actions[branchCursor.branchActionIndex]?.type !== 'wait_for_callback') {
        return { status: 409, code: 'SUSPENSION_CURSOR_INVALID', message: 'Resume cursor does not point at a branch-local wait; cannot resume safely' }
      }
      const expectedStepKey = `${branchCursor.parentStepIndex}.branch.${branchCursor.branchKey}.${branchCursor.branchActionIndex}`
      const expectedParentJobId = `${suspension.executionId}:job:${branchCursor.parentStepIndex}`
      const expectedBranchJobId = `${suspension.executionId}:job:${branchCursor.parentStepIndex}:branch:${branchCursor.branchKey}:${branchCursor.branchActionIndex}`
      const expectedUpstreamJobId = branchCursor.branchActionIndex === 0
        ? expectedParentJobId
        : `${suspension.executionId}:job:${branchCursor.parentStepIndex}:branch:${branchCursor.branchKey}:${branchCursor.branchActionIndex - 1}`
      if (
        branchCursor.stepKey !== expectedStepKey ||
        branchCursor.parentJobId !== expectedParentJobId ||
        branchCursor.branchJobId !== expectedBranchJobId ||
        branchCursor.upstreamJobId !== expectedUpstreamJobId
      ) {
        return { status: 409, code: 'SUSPENSION_CURSOR_INVALID', message: 'Resume cursor ids are inconsistent with the branch position; cannot resume safely' }
      }
    }
    // SHEET LIVENESS (soft delete, #5803). Resume continues the tail through the executor directly, past every
    // rule loader. Checked after the rule/cursor/fingerprint gates (they write nothing) and BEFORE the record
    // re-fetch below: that read keys `meta_records` on `sheet_id` without joining `meta_sheets`, and a soft
    // delete leaves the records in place, so it would find the row and go on. The sheet checked is the
    // rule's, which is the one the tail's context addresses; `suspension.sheetId` is written from the same
    // rule at suspend time and a rule never changes sheet (`updateRule` is sheet-scoped and never sets it).
    // Like every other validation failure here it precedes the single-use claim, so the refusal writes
    // nothing and the token stays `pending`: after a restore the same resume works. It is NOT recorded on the
    // execution the way the #5800 bridge refusal is: that lane has no caller to answer and nothing re-drives
    // it, so it goes terminal; here the admin gets the reason synchronously and IS the re-driver. Recording
    // would need the claim first (an unclaimed write can clobber a concurrent resume's steps), and the claim
    // is terminal — it would mark the suspension `resumed` although nothing resumed, and forfeit the
    // post-restore resume. The WARN carries the execution id (never the token). A failed lookup: compatibility
    // mode fails OPEN and the resume goes on, like every other lane in this file; strict mode throws, the request
    // answers 500, and because the claim below was not made the token stays `pending` and the same resume works later.
    if (!(await this.ruleSheetLive(rule, 'automation.resume', { executionId: suspension.executionId }))) {
      return { status: 409, code: SHEET_DELETED_CODE, message: RESUME_SHEET_DELETED_MESSAGE }
    }
    if (isMultiOrgStrict() && !await memberOrgOfSheet(this.queryFn, rule.sheet_id, rule.created_by)) {
      return { status: 409, code: 'RULE_MISSING_OR_DISABLED', message: RULE_OWNER_NOT_IN_ORGANIZATION_MESSAGE }
    }
    // Re-fetch the live record (D4); fail closed if it was deleted during the wait (T9).
    let recordData: Record<string, unknown> = {}
    if (suspension.recordId) {
      const rec = await this.queryFn(
        `SELECT data FROM meta_records WHERE id = $1 AND sheet_id = $2`,
        [suspension.recordId, suspension.sheetId ?? execRule.sheetId],
      )
      const row = (rec.rows[0] ?? null) as { data?: Record<string, unknown> } | null
      if (!row) {
        return { status: 404, code: 'RECORD_GONE', message: 'Record no longer exists; cannot resume' }
      }
      recordData = (row.data as Record<string, unknown>) ?? {}
    }
    // B3: read the execution BEFORE claiming — a missing/unreadable execution must NOT consume the
    // single-use token (it stays `pending`, recoverable). ALL validation precedes the claim.
    const execution = await this.logService.getById(suspension.executionId, 'continuation')
    if (!execution) {
      return { status: 409, code: 'EXECUTION_GONE', message: 'Suspended execution record is missing; cannot resume' }
    }
    // Single-use claim (D8) — the LAST gate; a concurrent resume loses here. After the claim the tail
    // runs and ANY failure settles the execution to a terminal `failed` (continueExecution catches it),
    // never a 500 with the token consumed and the tail unrun.
    const claimed = await this.suspensionService.claim(resumeToken)
    if (!claimed) {
      return { status: 409, code: 'ALREADY_RESUMED', message: 'Suspension was already resumed' }
    }
    execution.initiatedBy = initiatedBy
    // Re-derived context (D4): current record data + stored (redacted) trigger event.
    const triggerEvent = suspension.triggerEvent ?? {}
    const context: ExecutionContext = {
      executionId: execution.id,
      ruleId: execRule.id,
      sheetId: execRule.sheetId,
      recordId: suspension.recordId ?? '',
      recordData,
      ruleCreatedBy: execRule.createdBy,
      actorId: ((triggerEvent as Record<string, unknown>)?.actorId as string) ?? null,
      triggerEvent,
    }
    const lineageIds = (await this.collectExecutionLineage(execution)).map((item) => item.id)
    const rootExecutionId = suspension.rootExecutionId ?? lineageIds.at(-1) ?? execution.id
    // #4196: carry the lineage root onto the resumed context so Class-A actions in the resumed tail claim
    // on the SAME root as the original run (a resumed action re-applying itself → duplicate → skip).
    context.rootExecutionId = rootExecutionId
    context.ledgerKind = suspension.ledgerKind
    const jobLifecycle = this.buildJobLifecycle(
      execution.id,
      execRule,
      triggerEvent,
      rootExecutionId,
      'live',
      suspension.ledgerKind,
    )
    const continued = resumeCursor.kind === 'condition_branch'
      ? await this.executor.continueBranchExecution(execution, execRule, context, resumeCursor.cursor, jobLifecycle)
      : await this.executor.continueExecution(execution, execRule, context, suspension.stepIndex, jobLifecycle)
    try {
      await this.logService.updateRecordedExecution(continued)
      this.notifyRuleFailure(execRule, continued, suspension.ledgerKind)
    } catch (err) {
      logger.error('Resume execution log persistence failed', err instanceof Error ? err : undefined)
    }
    return { execution: continued }
  }

  async handleApprovalCompletionEvent(event: ApprovalCompletionEventV1, env: NodeJS.ProcessEnv = process.env): Promise<void> {
    if (event.version !== 1 || event.source !== 'approval-product') return
    if (!['approval.approved', 'approval.rejected', 'approval.revoked', 'approval.cancelled'].includes(event.eventType)) return

    const leased = isDurableDeliveryEnabled(env)
    const claim = await this.approvalBridgeService.claimCompletion(event, env)
    if (claim.kind === 'none') return
    if (claim.kind === 'busy') {
      // Same composed-timing hole as runWithEventDedup (sink audit 2026-07-17): another worker's LIVE bridge
      // lease. Resolving `done` here would drop a crashed holder's continuation forever; running would
      // double-drive a live holder. Fail retryably — the redelivery after backoff reclaims an expired lease
      // or reads the terminal row. (The legacy flag-OFF path never returns 'busy'.)
      throw new DurableSinkBusyError('approval_bridge', event.approval.instanceId)
    }
    const bridge = claim.row

    if (!leased) {
      // LEGACY (flag OFF): claimCompletion already flipped the bridge to the terminal `resumed` BEFORE the
      // continuation — byte-identical to the pre-P1#1 behavior (the window the P1 finding is about).
      await this.resumeApprovalBridgeContinuation(bridge, event)
      return
    }
    // P1#1 (flag ON): the bridge holds a RECLAIMABLE lease (in_progress). Run the continuation, THEN write the
    // terminal `resumed` via fence-CAS — NO terminal-early write. A crash before markBridgeResumed leaves the
    // lease to expire; the redelivered completion event reclaims it (bounded → dead_letter). The tail's own
    // idempotency (Class-A same-txn claim / Class-B intent) makes the reclaim redelivery exactly-once at the
    // effect level (at-least-once delivery + sink idempotency — the durable-delivery doctrine).
    try {
      await this.resumeApprovalBridgeContinuation(bridge, event)
    } catch (err) {
      // an UNEXPECTED throw (NOT a handled deterministic failure — those `return` inside the continuation):
      // do NOT mark terminal. Let the lease expire so the work is reclaimed and retried; rethrow so a durable
      // dispatcher driving this records a retryable failure.
      logger.error(`Approval bridge continuation crashed for ${bridge.id}; leaving lease to expire for reclaim`, err instanceof Error ? err : undefined)
      throw err
    }
    const won = await this.approvalBridgeService.markBridgeResumed(bridge.id, bridge.fence)
    if (!won) {
      // our lease expired mid-continuation and a reclaimer took the row (fence advanced); the continuation's
      // effects are idempotent and the reclaimer writes the terminal state — nothing to do here.
      logger.warn(`Approval bridge ${bridge.id} terminal write lost the fence-CAS (reclaimed mid-flight); reclaimer owns it`)
    }
  }

  /**
   * The bridge resume continuation — extracted VERBATIM so the legacy (terminal-early) path and the P1#1 lease
   * path share ONE body. Its early `return`s are the DETERMINISTIC failures (missing execution, missing/disabled
   * rule, changed fingerprint, soft-deleted sheet, non-approved outcome, record gone); each settles the
   * execution and returns normally (no throw), so the caller then writes the terminal bridge state (legacy:
   * already done by claimCompletion; lease: markBridgeResumed). Only an UNEXPECTED throw escapes to the
   * caller's reclaim path.
   *
   * SHEET LIVENESS (soft delete, #5800). This lane is reached from `multitable_automation_approval_bridges`,
   * not from the template-keyed rule loaders, so `dropRulesOnDeletedSheets` never saw it — and its record
   * read keys `meta_records` on `sheet_id` without joining `meta_sheets`, which a soft delete does not
   * cascade into. Unchecked, an approval completing after its sheet was soft-deleted wrote the result back
   * onto that sheet and ran the rest of the rule. The check (`approvalBridgeSheetLive`) sits after the
   * rule/fingerprint gates (they write nothing to the sheet, and the rule supplies the sheet-id fallback)
   * and BEFORE the outcome branch, because the non-approved branch can write too. A deleted sheet is one
   * more deterministic failure: execution `failed` with a coded reason, tail steps `skipped`, bridge
   * terminal `resumed` ("completion consumed") through the caller's normal path. Terminal rather than
   * parked: nothing re-drives a parked bridge (the completion event is one-shot, no sweeper reads this
   * table, and on the legacy path the row is already `resumed` before this body runs), so "leave it for a
   * restore" would in practice be "neither run nor recorded". A later restore therefore does NOT replay it.
   *
   * RESTORE GAP (known, disclosed — #5800 accepts "terminal in place"; a replay is an owner decision).
   * Delete → approval completes → restore: before #5800 the writeback landed on the hidden records and
   * reappeared with the restore; now the result and the tail are withheld for good. Nothing re-drives it:
   * a redelivery reads the terminal bridge as consumed ('none'), a whole-execution retry is refused
   * (START_APPROVAL_ALREADY_CREATED), and the restore route only clears `deleted_at`. What survives, so it
   * can be found and applied by hand: the execution is `failed` with a reason starting `SHEET_DELETED:`
   * that names the approval outcome and what was withheld (`bridgeSheetDeletedMessage`); the
   * start_approval step output keeps the approval ids and outcome; the bridge row keeps `outcome`; the
   * WARN (`reason: 'sheet_deleted'`) carries the outcome. To list them for a sheet: the admin runs API
   * `GET /api/multitable/automation-executions?sheetId=<id>&status=failed`, keeping entries whose
   * `error` starts with `SHEET_DELETED:`. A restore-time re-drive would key on bridges with `outcome` set,
   * status `resumed`, and such an execution.
   */
  private async resumeApprovalBridgeContinuation(bridge: AutomationApprovalBridgeRow, event: ApprovalCompletionEventV1): Promise<void> {
    const execution = await this.logService.getById(bridge.executionId, 'continuation')
    if (!execution) {
      logger.error(`start_approval bridge ${bridge.id} references missing execution ${bridge.executionId}`)
      return
    }

    const rule = await this.getRule(bridge.ruleId)
    if (!rule || !rule.enabled) {
      await this.failApprovalBridgeExecution(execution, bridge, `Rule ${bridge.ruleId} is missing or disabled; cannot resume approval bridge`)
      return
    }
    const execRule = toExecutorRule(rule)
    const currentFp = computeActionFingerprint(execRule.actions)
    if (currentFp.count !== bridge.actionFingerprint.count || currentFp.hash !== bridge.actionFingerprint.hash) {
      await this.failApprovalBridgeExecution(execution, bridge, 'Rule actions changed since start_approval suspended; cannot resume safely')
      return
    }

    const result = this.approvalCompletionStepResult(event)
    // The ONE sheet this continuation addresses: the record read below keys on it, the same-base
    // writeback targets it, and the tail's ExecutionContext.sheetId is set to it. Checked BEFORE the
    // outcome branch because the non-approved branch writes too (`resultWriteback.onNonApproved`).
    const bridgeSheetId = bridge.sheetId ?? execRule.sheetId
    const startApprovalConfig = execRule.actions[bridge.stepIndex]?.config ?? {}
    const inside = await this.sheetsForApproval(event.approval.instanceId, [execRule.sheetId, bridgeSheetId])
    if (!inside.has(execRule.sheetId) || !inside.has(bridgeSheetId)
      || !(await this.approvalBridgeSheetLive(bridge, bridgeSheetId, event.transition.toStatus, execRule.sheetId))) {
      // The reason keeps the outcome and names exactly what was withheld (see bridgeSheetDeletedMessage).
      const reason = bridgeSheetDeletedMessage(event.transition.toStatus, {
        writeback: declaredApprovalResultWriteback(bridge, startApprovalConfig, event.transition.toStatus) !== null,
        tail: event.transition.toStatus === 'approved' && execRule.actions.length > bridge.stepIndex + 1,
      })
      await this.failApprovalBridgeExecution(execution, bridge, reason, {
        ...result,
        status: 'failed',
        error: reason,
      })
      return
    }
    // While the organization is not active the queue delivers a leased completion again (this throws). One that is not leased
    // comes once: its run ends here, like one whose owner left.
    if (isMultiOrgStrict() && (await this.rulesHaveToWait(execRule.sheetId, bridge.status === 'in_progress')
      || !await memberOrgOfSheet(this.queryFn, execRule.sheetId, execRule.createdBy))) {
      await this.failApprovalBridgeExecution(execution, bridge, RULE_OWNER_NOT_IN_ORGANIZATION_MESSAGE, {
        ...result,
        status: 'failed',
        error: RULE_OWNER_NOT_IN_ORGANIZATION_MESSAGE,
      })
      return
    }
    if (event.transition.toStatus !== 'approved') {
      await this.tryWriteApprovalResultBack(bridge, startApprovalConfig, event, result)
      await this.failApprovalBridgeExecution(execution, bridge, result.error ?? `Approval completed with ${event.transition.toStatus}`, result)
      return
    }

    let recordData: Record<string, unknown> = {}
    if (bridge.recordId) {
      const rec = await this.queryFn(
        `SELECT data FROM meta_records WHERE id = $1 AND sheet_id = $2`,
        [bridge.recordId, bridgeSheetId],
      )
      const row = (rec.rows[0] ?? null) as { data?: Record<string, unknown> } | null
      if (!row) {
        await this.failApprovalBridgeExecution(execution, bridge, 'Record no longer exists; cannot resume approval bridge')
        return
      }
      recordData = (row.data as Record<string, unknown>) ?? {}
    }

    // W7-1: declared approval-result backwrite to the SOURCE record (fixed mapping, values from the
    // event, through the lock guard). Best-effort — a locked/missing record logs + skips rather than
    // crashing the resume, so the automation's remaining actions still run.
    const backwritten = await this.tryWriteApprovalResultBack(bridge, startApprovalConfig, event, result)
    // W7-1a: merge the backwrite into the resume snapshot so the TAIL actions (send_webhook /
    // update_record / ...) see the just-written result, not the pre-approval record.
    if (backwritten) recordData = { ...recordData, ...backwritten }

    const triggerEvent = bridge.triggerEvent ?? {}
    const context: ExecutionContext = {
      executionId: execution.id,
      ruleId: execRule.id,
      sheetId: bridgeSheetId,
      recordId: bridge.recordId ?? '',
      recordData,
      ruleCreatedBy: execRule.createdBy,
      actorId: event.actor?.id ?? event.requester.id ?? null,
      triggerEvent,
      // #4196: the bridge carries the lineage root; carry it onto the resumed context so Class-A actions
      // in the approval-resumed tail claim on the same root.
      rootExecutionId: bridge.rootExecutionId,
      ledgerKind: bridge.ledgerKind,
    }
    const continued = await this.executor.continueExecution(
      execution,
      execRule,
      context,
      bridge.stepIndex,
      this.buildJobLifecycle(execution.id, execRule, triggerEvent, bridge.rootExecutionId, 'live', bridge.ledgerKind),
      result,
    )
    try {
      await this.logService.updateRecordedExecution(continued)
      this.notifyRuleFailure(execRule, continued, bridge.ledgerKind)
    } catch (err) {
      logger.error('Approval bridge execution log persistence failed', err instanceof Error ? err : undefined)
    }
  }

  private approvalCompletionStepResult(event: ApprovalCompletionEventV1): AutomationStepResult {
    const output = {
      approvalInstanceId: event.approval.instanceId,
      requestNo: event.approval.requestNo,
      templateId: event.approval.templateId,
      publishedDefinitionId: event.approval.publishedDefinitionId,
      outcome: event.transition.toStatus,
      eventId: event.eventId,
    }
    if (event.transition.toStatus === 'approved') {
      return { actionType: 'start_approval', status: 'success', output, durationMs: 0 }
    }
    return {
      actionType: 'start_approval',
      status: 'failed',
      output,
      error: `Approval completed with ${event.transition.toStatus}`,
      durationMs: 0,
    }
  }

  private async tryWriteApprovalResultBack(
    bridge: AutomationApprovalBridgeRow,
    startApprovalConfig: Record<string, unknown>,
    event: ApprovalCompletionEventV1,
    result: AutomationStepResult,
  ): Promise<Record<string, unknown> | null> {
    try {
      const outcome = await this.writeApprovalResultBack(bridge, startApprovalConfig, event)
      if (!outcome) return null
      if (outcome.kind === 'same-base-missing') {
        // 客户反馈 2026-09-24 #3 final review F3: the same-base twin of the cross-base `backwriteSkipped` below.
        // A configured writeback whose record vanished used to return null with NO trace on the step, so the run
        // history could not tell "not configured" from "configured, record gone, nothing written". VALUES-FREE:
        // the marker is the fixed reason code (never an id, a field value or an error string). The step status is
        // unchanged (same-base leniency) and nothing is merged into the tail's recordData.
        result.output = {
          ...(isRecord(result.output) ? result.output : {}),
          backwriteSkipped: TARGET_RECORD_MISSING_SKIP_REASON,
        }
        return null
      }
      if (outcome.kind === 'cross-base') {
        // Q3 audit: extend the start_approval step output with the target triple. §3.3: the cross-base
        // patch is NOT merged into the resume `recordData` the tail actions see (unlike the same-base
        // W7-1a merge) — return null so the caller's `if (backwritten)` merge is skipped.
        result.output = {
          ...(isRecord(result.output) ? result.output : {}),
          crossBaseBackwrite: { ...outcome.target },
        }
        return null
      }
      return outcome.patch
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err)
      logger.warn(`approval-result backwrite skipped for bridge ${bridge.id}: ${reason}`)
      // W7-obs: surface the skip on the start_approval step result so it shows in the run history —
      // an admin shouldn't need log access to see a misconfigured/blocked backwrite.
      result.output = {
        ...(isRecord(result.output) ? result.output : {}),
        backwriteSkipped: reason,
      }
      return null
    }
  }

  /**
   * T1-3: fresh `approval.completed` rule dispatch — independent of the W6/W7 bridge resume (Q7: a bridged
   * approval ALSO fires fresh rules; the two consumers share no state). Routed by the event's templateId
   * (Q1 — a templateId-null completion is v1 out-of-contract: it can never match a rule; log + return).
   * Idempotent via the T2-6 event-fire ledger keyed `approval.completed:{event.eventId}` (Q5 — eventId is
   * already unique per instance+version+type, so no transport _eventId stamping is needed).
   */
  async handleApprovalCompletionTrigger(event: ApprovalCompletionEventV1): Promise<void> {
    if (event.version !== 1 || event.source !== 'approval-product') return
    if (!APPROVAL_COMPLETION_TRIGGER_EVENT_TYPES.includes(event.eventType)) return
    const templateId = event.approval.templateId
    if (!templateId) {
      logger.debug(`approval completion ${event.eventId} carries no templateId; approval.completed rules cannot match (v1 out-of-contract)`)
      return
    }
    const rules = await this.loadEnabledApprovalCompletedRules(templateId, event.approval.instanceId)
    // Housekeeping BEFORE the empty-list return: the dedup-ledger retention sweep is due-throttled and
    // fire-and-forget, and it must not become conditional on this channel happening to contribute rules
    // — the sheet-liveness filter inside the loader can now empty the list, which would otherwise have
    // silently stopped the sweep on a deployment whose approval rules all sit on soft-deleted sheets.
    this.kickEventDedupLedgerSweepIfDue(Date.now())
    if (rules.length === 0) return

    // Q4(b): thread the automation chain depth — a bridge-originated approval (started by start_approval)
    // continues its parent chain at depth+1; a human-started approval begins a fresh chain at depth 0.
    // (Loops are ALSO structurally broken: Q3 save-rejects start_approval and every record-writing action
    // on approval.completed rules, so this guard is defense-in-depth, not the only stop.)
    const parentDepth = await this.approvalBridgeAutomationDepth(event.approval.instanceId)
    const depth = parentDepth === null ? 0 : parentDepth + 1
    if (depth >= MAX_AUTOMATION_DEPTH) {
      logger.warn(`Automation recursion guard triggered (depth=${depth}) for approval.completed on template ${templateId}`)
      return
    }

    const outcome = event.transition.toStatus
    let retryableFailure = false
    for (const rule of rules) {
      if (!approvalCompletedConfiguredOutcomes(rule.trigger_config).has(outcome)) continue
      if (isMultiOrgStrict() && await this.rulesHaveToWait(rule.sheet_id)) return
      // Q2 fire-time re-check (both legs): deny + skip when the creator no longer holds approvals:read OR
      // can no longer see the template per visibility_scope — completion data must not leak past either.
      const refused = await this.ownerLeft(rule)
      if (!refused && !(await this.approvalCompletedCreatorAuthorized(rule.created_by))) {
        logger.warn(`approval.completed rule ${rule.id} skipped: creator lacks approvals:read at fire time`)
        continue
      }
      if (!refused && !(await this.approvalTemplateVisibleToCreator(templateId, rule.created_by, rule.sheet_id))) {
        logger.warn(`approval.completed rule ${rule.id} skipped: template ${templateId} not visible to creator at fire time`)
        continue
      }
      try {
        // Q3 record-less payload: the approval event rides along as the trigger event; actions are
        // save-restricted to non-record-targeting side effects, so the empty record context is never read.
        const payload: AutomationEventPayload & Record<string, unknown> = {
          sheetId: rule.sheet_id,
          recordId: '',
          data: {},
          actorId: event.actor?.id ?? null,
          _automationDepth: depth,
          eventId: event.eventId,
          eventType: event.eventType,
          occurredAt: event.occurredAt,
          approval: event.approval,
          transition: event.transition,
          requester: event.requester,
        }
        await this.runWithEventDedup(rule.id, `approval.completed:${event.eventId}`, async () => {
          const execution = await this.executeRule(toExecutorRule(rule), payload, undefined, 'live', undefined, refused)
          if (hasRetryableFwbFailure(execution)) {
            throw new Error('approval_completed_fwb_retryable_failure')
          }
          return execution
        })
      } catch (err) {
        logger.error(`approval.completed rule ${rule.id} failed`, err instanceof Error ? err : undefined)
        if (
          isDurableDeliveryEnabled()
          && err instanceof Error
          && err.message === 'approval_completed_fwb_retryable_failure'
        ) retryableFailure = true
      }
    }
    if (retryableFailure) throw new Error('approval_completed_trigger_retryable_failure')
  }

  /**
   * A-2a dispatch for approval.task_created — one event per NEW actionable assignment/recipient
   * (eventId embeds instanceId+nodeKey+entryEpoch+assigneeUserId, so a return/jump's fresh round
   * re-fires while duplicate deliveries of the same round dedupe via the T2-6 ledger). Mirrors the
   * completion dispatch: template-keyed routing, fire-time re-check of BOTH creator legs, per-rule
   * exactly-once claim, record-less payload, and the same recursion-depth guard.
   */
  async handleApprovalTaskCreatedTrigger(event: ApprovalTaskCreatedEventV1): Promise<void> {
    if (event.version !== 1 || event.source !== 'approval-product') return
    if (event.eventType !== APPROVAL_TASK_CREATED_TRIGGER) return
    const templateId = event.approval.templateId
    if (!templateId) {
      logger.debug(`approval task ${event.eventId} carries no templateId; approval.task_created rules cannot match (v1 out-of-contract)`)
      return
    }
    const rules = await this.loadEnabledApprovalTaskCreatedRules(templateId, event.approval.instanceId)
    // Housekeeping before the empty-list return, for the same reason as the completion twin.
    this.kickEventDedupLedgerSweepIfDue(Date.now())
    if (rules.length === 0) return

    const parentDepth = await this.approvalBridgeAutomationDepth(event.approval.instanceId)
    const depth = parentDepth === null ? 0 : parentDepth + 1
    if (depth >= MAX_AUTOMATION_DEPTH) {
      logger.warn(`Automation recursion guard triggered (depth=${depth}) for approval.task_created on template ${templateId}`)
      return
    }

    for (const rule of rules) {
      if (isMultiOrgStrict() && await this.rulesHaveToWait(rule.sheet_id)) return
      const refused = await this.ownerLeft(rule)
      if (!refused && !(await this.approvalCompletedCreatorAuthorized(rule.created_by))) {
        logger.warn(`approval.task_created rule ${rule.id} skipped: creator lacks approvals:read at fire time`)
        continue
      }
      if (!refused && !(await this.approvalTemplateVisibleToCreator(templateId, rule.created_by, rule.sheet_id))) {
        logger.warn(`approval.task_created rule ${rule.id} skipped: template ${templateId} not visible to creator at fire time`)
        continue
      }
      try {
        const payload: AutomationEventPayload & Record<string, unknown> = {
          sheetId: rule.sheet_id,
          recordId: '',
          data: {},
          actorId: null,
          _automationDepth: depth,
          eventId: event.eventId,
          eventType: event.eventType,
          occurredAt: event.occurredAt,
          approval: event.approval,
          task: event.task,
          requester: event.requester,
        }
        await this.runWithEventDedup(rule.id, `approval.task_created:${event.eventId}`, () => this.executeRule(toExecutorRule(rule), payload, undefined, 'live', undefined, refused))
      } catch (err) {
        logger.error(`approval.task_created rule ${rule.id} failed`, err instanceof Error ? err : undefined)
      }
    }
  }

  /**
   * Q4(b) helper: the parent automation depth for a bridge-originated approval instance, or null when no
   * bridge exists (human/API-started approval — a fresh chain). A bridge whose trigger_event carries no
   * depth counts as depth 0 (chain start). Lookup errors degrade to null — safe because approval.completed
   * rules structurally cannot start approvals or write records (Q3), so no loop can form either way.
   */
  private async approvalBridgeAutomationDepth(instanceId: string): Promise<number | null> {
    try {
      const result = await this.queryFn(
        `SELECT trigger_event FROM multitable_automation_approval_bridges
          WHERE approval_instance_id = $1
          ORDER BY created_at DESC LIMIT 1`,
        [instanceId],
      )
      if (result.rows.length === 0) return null
      const triggerEvent = (result.rows[0] as { trigger_event?: unknown }).trigger_event
      if (!triggerEvent || typeof triggerEvent !== 'object' || Array.isArray(triggerEvent)) return 0
      const rawDepth = (triggerEvent as Record<string, unknown>)._automationDepth
      return typeof rawDepth === 'number' && Number.isFinite(rawDepth) ? rawDepth : 0
    } catch (err) {
      logger.warn('approval.completed bridge depth lookup failed; treating as a fresh chain', err instanceof Error ? err : undefined)
      return null
    }
  }

  /**
   * W7-1 approval-result backwrite: write the DECLARED fixed outcome→field mapping (from the
   * start_approval action's `resultWriteback`) onto the SOURCE record, using values from the completion
   * event — plus, since #5742, the DECLARED `outcomeValues` literal for the status field (a select literal
   * is constrained to that field's own options by the save/fire-time check; a string/longText one is any
   * declared literal). Never a user-templated string evaluated against record data — that is what keeps the
   * write path values-constrained, the whole reason this was gated. Goes through the record lock guard (B1: an automation does not implicitly own
   * a lock). Null-safe: `approver` is null on auto/system approval (the field is written null, not
   * crashed). Same-base only (the source record that started the approval). The approved branch always
   * writes when configured; non-approved terminal outcomes require the explicit `onNonApproved` opt-in so
   * existing saved rules keep the former approved-only contract.
   */
  private async writeApprovalResultBack(
    bridge: AutomationApprovalBridgeRow,
    startApprovalConfig: Record<string, unknown>,
    event: ApprovalCompletionEventV1,
  ): Promise<ApprovalBackwriteOutcome | null> {
    const writeback = declaredApprovalResultWriteback(bridge, startApprovalConfig, event.transition.toStatus)
    if (!writeback || !bridge.recordId || !bridge.sheetId) return null

    // Judged here, for both legs below and before the target's base, quota and fields are read, so that no text about
    // a sheet of another organization is stored on the run.
    const target = isCrossBaseWriteback(writeback) ? resultWritebackTargetId(writeback, 'targetSheetId') : bridge.sheetId
    const org = await actingForSheet(this.queryFn, bridge.sheetId)
    if (target && !await isSheetInsideFence(this.queryFn, target, org)) {
      if (isCrossBaseWriteback(writeback)) throw new Error(missingAutomationTargetMessage(target))
      return { kind: 'same-base-missing' }
    }

    // T3-5: a configured cross-base target routes the backwrite to the TARGET record in another base
    // (gated by the shared executor cross-base write gate). The SOURCE record is NOT mutated.
    if (isCrossBaseWriteback(writeback)) {
      return this.writeApprovalResultBackCrossBase(bridge, writeback, event, org)
    }

    // ── same-base (W7-1): write onto the SOURCE record that started the approval ──
    const schemaSnapshot = new Map<string, FieldSchemaSnapshotEntry>()
    await this.assertResultWritebackFields(bridge.sheetId, writeback, event.transition.toStatus, schemaSnapshot)
    const patch = buildResultWritebackPatch(writeback, event)
    if (Object.keys(patch).length === 0) return null

    // W7-1a parity: the shared tail lock-checks the SOURCE record (actor = the approval actor), writes the
    // patch, and emits the chaining event + realtime fan-out (actor passed through) so UI / subscribers /
    // downstream record.updated automations see the backwrite live. onMissing: 'skip' — a gone record
    // is NOT an error (the resume's own missing-record path already handled it); it comes back as
    // `same-base-missing` so the step output carries a values-free marker (final review F3).
    const actorId = event.actor?.id ?? null
    const wrote = await this.applyResultWritebackPatch(bridge.sheetId, bridge.recordId, patch, {
      sourceSheetId: bridge.sheetId,
      lockActorId: actorId,
      chainActorId: actorId,
      realtimeActorId: actorId ?? undefined,
      automationDepth: this.backwriteAutomationDepth(bridge),
      lockedMessage: 'source record is locked',
      onMissing: 'skip',
      schemaSnapshot,
    })
    // Final review F3: `false` here only ever means "the record is gone" (SELECT saw no row, or the UPDATE
    // affected 0 rows) — say so instead of the silent null that "no writeback configured" also returns.
    if (!wrote) return { kind: 'same-base-missing' }
    return { kind: 'same-base', patch }
  }

  /**
   * T3-5 cross-base approval-result backwrite: write the outcome onto a record in ANOTHER base, gated by the
   * SAME executor cross-base write gate as update/create/delete/lock (`evaluateCrossBaseWriteGate` on the
   * shared executor instance → shared per-target-base quota, claim==truth, base-write authority). Q1: the
   * EFFECTIVE actor is the TRIGGER actor (from `bridge.triggerEvent`), NOT the resume/request actor; a
   * null/system trigger actor fails CLOSED (no owner/requester fallback) and the SAME actor governs the
   * target-record lock. VALUES still come from the completion EVENT (approver = the approval actor), never
   * the trigger actor. Anti-misroute: the write targets `targetRecordId` only — the SOURCE record is never
   * mutated. Any gate reject / missing target / lock throws → surfaced as `backwriteSkipped`, no write.
   *
   * Quota note (§3.5 limitation): a resume RETRY re-consumes a per-target-base quota slot — there is no
   * idempotent cross-base-backwrite ledger in v1. Out of scope; recorded here so it is not mistaken for a bug.
   */
  private async writeApprovalResultBackCrossBase(
    bridge: AutomationApprovalBridgeRow,
    writeback: Record<string, unknown>,
    event: ApprovalCompletionEventV1,
    org: OrgBoundAccess,
  ): Promise<Extract<ApprovalBackwriteOutcome, { kind: 'cross-base' }> | null> {
    const targetBaseId = resultWritebackTargetId(writeback, 'targetBaseId')
    const targetSheetId = resultWritebackTargetId(writeback, 'targetSheetId')
    const targetRecordId = resultWritebackTargetId(writeback, 'targetRecordId')
    // The save gate requires the full triple when any target id is set; defend regardless (executor-parity:
    // last line of defense even if save validation were bypassed).
    if (!targetBaseId || !targetSheetId || !targetRecordId || !bridge.sheetId) {
      throw new Error('cross-base resultWriteback requires targetBaseId + targetSheetId + targetRecordId')
    }

    // Q1 effective actor = the TRIGGER actor. Null → fail-closed via the gate (resolveBaseWritable false).
    const triggerActorId = readTriggerActorId(bridge.triggerEvent)

    // Cross-base write gate (shared per-target-base quota — Q5). A reject (unauthorized / null actor / claim
    // mismatch / quota) throws → `backwriteSkipped`, NO write. NOTE: an authorized gate eval CONSUMES a quota
    // slot before the record-level checks below, so a blocked-by-lock / not-found target still spends a slot.
    const gate = await this.executor.evaluateCrossBaseWriteGate(
      this.queryFn,
      triggerActorId,
      bridge.sheetId,
      targetSheetId,
      targetBaseId,
      ...(isMultiOrgStrict() ? [org] : []),
    )
    if (!gate.crossBase) {
      throw new Error('cross-base resultWriteback target must resolve to a different base')
    }
    if (gate.ok === false) throw new Error(gate.error)

    // Target field-type/read validation runs against the TARGET sheet (deferred from save per Q4).
    const schemaSnapshot = new Map<string, FieldSchemaSnapshotEntry>()
    await this.assertResultWritebackFields(targetSheetId, writeback, event.transition.toStatus, schemaSnapshot)
    const patch = buildResultWritebackPatch(writeback, event)
    if (Object.keys(patch).length === 0) return null

    // Shared tail, TARGET-retargeted: lock-check governed by the SAME (trigger) actor; the realtime publish
    // OMITS the actor (cross-base privacy posture — realtimeActorId undefined), while the chaining event
    // carries the trigger actor (matching executeUpdateRecord cross-base). onMissing: 'throw' — a missing
    // target record fails closed (never a silent no-op), mirroring the executor "target record not found".
    const wrote = await this.applyResultWritebackPatch(targetSheetId, targetRecordId, patch, {
      sourceSheetId: bridge.sheetId,
      lockActorId: triggerActorId,
      chainActorId: triggerActorId,
      realtimeActorId: undefined,
      automationDepth: this.backwriteAutomationDepth(bridge),
      lockedMessage: 'target record is locked',
      onMissing: 'throw',
      missingMessage: `cross-base resultWriteback target record not found: ${targetRecordId} ∉ ${targetSheetId}`,
      schemaSnapshot,
    })
    if (!wrote) return null // unreachable with onMissing:'throw'; keeps the boolean contract total
    return { kind: 'cross-base', target: { targetBaseId, targetSheetId, targetRecordId } }
  }

  // Depth guard shared by both backwrite paths: inherit the trigger's `_automationDepth` + 1 so a
  // backwrite-driven cascade can't run away.
  private backwriteAutomationDepth(bridge: AutomationApprovalBridgeRow): number {
    return (((bridge.triggerEvent as Record<string, unknown> | null)?._automationDepth as number) ?? 0) + 1
  }

  // Rule-save F4: the executor's OWN cross-base addressing verdict, on the same `queryFn` the executor's gate
  // uses at run time (the constructor wires `deps.queryFn = queryFn`). Read-only; takes no quota slot.
  private crossBaseWriteTargetResolver(): CrossBaseWriteTargetResolver {
    return (triggerSheetId, targetSheetId, declaredTargetBaseId) =>
      this.executor.resolveCrossBaseWriteTarget(this.queryFn, triggerSheetId, targetSheetId, declaredTargetBaseId)
  }

  /**
   * D-1c W0 slice ④ helper (same shape as `AutomationExecutor.withTransaction`, and the SAME production
   * wiring this class already hard-wires for the executor's `deps.transaction` in the constructor above:
   * a real `poolManager.get().transaction(...)`). Used ONLY by `applyResultWritebackPatch` — every other
   * `AutomationService` call site keeps its pre-existing `this.queryFn` shape untouched.
   *
   * W0-1 L4-cov-services: the result-writeback record write is a fenced writer — canonical fence FIRST
   * inside the transaction (flag-gated no-op when `MULTITABLE_ENABLE_WRITER_FENCE` is off), then the
   * durable-block check, so a writeback can never land inside a recovery's applying window. A
   * `SheetWriterBlockedError` propagates to the writeback caller's failure handling (the step fails
   * honestly; retry semantics apply).
   */
  private async withTransaction<T>(sheetId: string, handler: (query: AutomationQueryFn) => Promise<T>): Promise<T> {
    return poolManager.get().transaction(async ({ query }) => {
      await fenceWriterEntry(query, sheetId) // L4 fence-first; no-op when the fence flag is OFF
      const txQuery: AutomationQueryFn = async (sqlText, params) => {
        const result = await query(sqlText, params)
        return {
          rows: Array.isArray((result as { rows?: unknown[] }).rows) ? (result as { rows: unknown[] }).rows : [],
          rowCount: typeof (result as { rowCount?: number }).rowCount === 'number'
            ? (result as { rowCount: number }).rowCount
            : undefined,
        }
      }
      return handler(txQuery)
    })
  }

  /**
   * Shared tail for BOTH W7 backwrite paths: lock-check the target record (governed by `lockActorId`,
   * B1), write the patch via the bare `|| $1::jsonb` UPDATE, then emit the chaining event + realtime
   * fan-out. Returns true when the row was written, false when the record is gone AND `onMissing` is
   * 'skip' (a gone record with 'throw' raises `missingMessage` instead). `realtimeActorId` is the actor
   * surfaced on the realtime publish — `undefined` OMITS it (the cross-base privacy posture).
   *
   * rich-longText SAFE: the patch carries ONLY system outcome values (status enum / approver id / ISO
   * timestamp), never user-supplied longText — classified SAFE in the rich-longText write-sink guard.
   *
   * D-1c W0 slice ④ (RATIFIED design-lock, §0.5 OD-1..OD-3, §0/§7a site A7): this bare UPDATE mutated
   * `meta_records` with NO `meta_record_revisions` row, so `reconstructRecordsAtT` (the PIT view / revert
   * / reset primitive) never saw an approval resultWriteback — the same "PIT lie" class slices ①/②/③
   * closed for form-submit, plugin-SDK, and automation, just triggered by an approval completion. This
   * path was NOT previously transactional (D-1 "偏差1" caution) — the lock-check SELECT, the UPDATE (now
   * `RETURNING version, data`), and the revision INSERT now all run inside ONE transaction
   * (`withTransaction` above), so a failed revision INSERT rolls back the UPDATE too. `source='approval'`
   * (OD-2 — names the write entry point, not the auth identity). `actorId=opts.chainActorId ?? null`
   * (OD-3 — identical to `opts.lockActorId` at BOTH call sites: the approval actor for same-base, the
   * TRIGGER actor for cross-base; never a fabricated system actor for a null trigger).
   *
   * ZERO-ROW FAIL-CLOSED DETERMINATION: the lock-check SELECT above takes no row lock (no `FOR UPDATE`),
   * so a concurrent DELETE of this exact record between that SELECT and the UPDATE is reachable — nothing
   * pins a record in place during an in-flight approval (`handleApprovalCompletionEvent`'s own "Record no
   * longer exists" guard on the SOURCE record proves the authors already expect mid-flight deletes here).
   * The PRE-EXISTING contract for a 0-row UPDATE (proven by the fact that no RETURNING/rowCount check
   * existed at all before this slice) was SILENT SUCCESS for both same-base and cross-base callers — the
   * automation-lane contract (slice ③), not the plugin-lane throw contract (slice ②). Slice ④ therefore
   * failed closed on the REVISION ONLY: a 0-row UPDATE writes NO spurious revision for a record this
   * UPDATE never touched — a fabricated one would persist forever (`meta_record_revisions.record_id`
   * carries no FK) and could resurrect the deleted record via `reconstructRecordsAtT`.
   *
   * 0-ROW EMIT GUARD (客户反馈 2026-09-24 #3, 裁定 PR #6074 A1): a 0-row UPDATE now ALSO publishes nothing —
   * no same-txn outbox enqueue, no legacy `multitable.record.updated` emit, no realtime invalidation. The
   * old "still emits" leg was the same shape as the executor's ghost `record.deleted` self-chain: a fresh
   * event (new `_eventId`, depth+1) for a record nobody wrote, re-firing downstream rules on a row that
   * no longer exists. The gone-record POLICY is unchanged and stays the caller's `opts.onMissing` — the
   * UPDATE seeing 0 rows is the identical fact the lock-check SELECT decides on, observed one statement
   * later: same-base 'skip' returns false (the resume's own missing-record path already handled it, the
   * step stays success — leniency preserved — and, since final review F3, `writeApprovalResultBack` turns
   * that `false` into `same-base-missing` so the step output carries the values-free
   * `backwriteSkipped: 'target_record_missing'`), cross-base 'throw' fails closed exactly as a not-found
   * target does (`tryWriteApprovalResultBack` surfaces it as `backwriteSkipped`; never a crash).
   */
  private async applyResultWritebackPatch(
    sheetId: string,
    recordId: string,
    patch: Record<string, unknown>,
    opts: {
      sourceSheetId: string
      lockActorId: string | null
      chainActorId: string | null
      realtimeActorId: string | undefined
      automationDepth: number
      lockedMessage: string
      onMissing: 'skip' | 'throw'
      missingMessage?: string
      /**
       * Field retype slice 3a (ADR §3.11 row 7): the field rows `assertResultWritebackFields` validated the
       * patch against — read through `this.queryFn` OUTSIDE the transaction below, i.e. before the fence.
       */
      schemaSnapshot?: FieldSchemaSnapshot | null
    },
  ): Promise<boolean> {
    // P1#2 REPLACE — build the chaining-event payload ONCE (stable `_eventId`) so the same-txn durable enqueue
    // (inside the txn, flag ON) and the legacy post-commit emit (flag OFF) carry the same event identity.
    const chainEventPayload = withAutomationEventId({
      sheetId,
      recordId,
      changes: patch,
      actorId: opts.chainActorId,
      _automationDepth: opts.automationDepth,
    })
    const wrote = await this.withTransaction(sheetId, async (query) => {
      // S3 fix round 2 (F2; register R-37): the shared tail of BOTH result write-backs (same-base onto the
      // source record, cross-base onto the target) ends in a bare `UPDATE meta_records`. The cross-base leg is
      // refused earlier by the executor's write gate; this is the sink's own refusal, so neither leg can write
      // the read-only stock-preparation project overview whatever routed it here. Throws (→ backwriteSkipped,
      // rolled back, nothing written or announced). Ids outside the derived-id shape: no statement.
      if ((await loadStockPreparationOverviewSheetIds(query as StockPreparationOverviewQueryFn, [sheetId])).size > 0) {
        throw new Error(STOCK_PREP_OVERVIEW_AUTOMATION_REFUSAL)
      }
      // 备料 option B (human-write-lock.ts): the same sink never writes a human-write-locked (PLM-system) column —
      // the rule's author mapped status / approver / completed-at onto it, which only the PLM pull may write. Read
      // inside the fenced transaction; throws (→ `backwriteSkipped` with the fixed closed-code sentence, rolled
      // back, nothing written or announced), exactly like the overview refusal above.
      if ((await findHumanWriteLockedFieldIds(query, sheetId, Object.keys(patch))).length > 0) {
        throw new Error(HUMAN_WRITE_LOCK_AUTOMATION_REFUSAL)
      }
      // Field retype slice 3a (ADR §3.11 row 7): the type / option check ran BEFORE the fence (TOCTOU, ADR
      // §3.12). Re-read the written fields FOR SHARE and refuse on drift, before the record read. No query
      // unless the conversion flag AND the writer fence are both on.
      await assertFieldSchemaUnchangedAfterFence(query, sheetId, opts.schemaSnapshot ?? null, Object.keys(patch))
      const lockRes = await query(
        'SELECT locked, locked_by, created_by FROM meta_records WHERE id = $1 AND sheet_id = $2',
        [recordId, sheetId],
      )
      const lockRow = lockRes.rows[0] as { locked?: unknown; locked_by?: unknown; created_by?: unknown } | undefined
      if (!lockRow) {
        if (opts.onMissing === 'throw') throw new Error(opts.missingMessage ?? `resultWriteback target record not found: ${recordId} ∉ ${sheetId}`)
        return false // record gone — the caller's missing-record path already handled it
      }
      ensureRecordNotLocked(opts.lockActorId, lockRow, () => new Error(opts.lockedMessage))
      if (opts.sourceSheetId !== sheetId) await assertSheetReferences(query, { sheetId: opts.sourceSheetId }, [sheetId])
      await assertAutomationPatchReferences(query, sheetId, recordId, patch)
      // lock-guarded: resultWriteback patch — ensureRecordNotLocked (opts.lockActorId, the trigger actor for a cross-base target) enforced immediately above; a locked target throws and rolls back.
      // revision-emitted: D-1c slice ④ (A7 approval resultWriteback) — recordRecordRevision below, same txn.
      const updateRes = await query(
        `UPDATE meta_records
         SET data = COALESCE(data, '{}'::jsonb) || $1::jsonb, version = version + 1, updated_at = NOW()
         WHERE id = $2 AND sheet_id = $3
         RETURNING version, data`,
        [JSON.stringify(patch), recordId, sheetId],
      )
      const updatedRow = updateRes.rows[0] as { version?: unknown; data?: unknown } | undefined
      if (!updatedRow) {
        // 0-ROW EMIT GUARD (客户反馈 2026-09-24 #3): the record vanished between the non-locking SELECT above
        // and this UPDATE. Nothing was written ⇒ nothing is announced: no revision, no enqueue (below is
        // skipped), no legacy emit / realtime publish (the caller skips both on `false`). Same gone-record
        // policy as the SELECT branch — the caller's `onMissing`.
        if (opts.onMissing === 'throw') throw new Error(opts.missingMessage ?? `resultWriteback target record not found: ${recordId} ∉ ${sheetId}`)
        return false
      }
      const nextVersion = Number(updatedRow.version)
      await recordRecordRevision(query, {
        sheetId,
        recordId,
        version: Number.isFinite(nextVersion) ? nextVersion : 0,
        action: 'update',
        source: 'approval',
        actorId: opts.chainActorId ?? null,
        changedFieldIds: Object.keys(patch),
        patch,
        snapshot: normalizeJson(updatedRow.data),
      })
      // P1#2 REPLACE: same-transaction durable enqueue on the SUCCESS path (flag ON) — atomic with the
      // writeback UPDATE + revision. A rollback (locked / gone target throws or returns false above) enqueues
      // nothing by construction — and so does the 0-row guard above. Flag OFF ⇒ no-op (the legacy emit
      // below fires instead).
      await enqueueRecordEventIfDurable(
        {
          isTransaction: true,
          query: async (sql, params) => {
            const r = await query(sql, params)
            return { rows: (r.rows ?? []) as Array<Record<string, unknown>>, rowCount: r.rowCount ?? null }
          },
        },
        'multitable.record.updated',
        chainEventPayload,
      )
      return true
    })
    if (!wrote) return false

    // P1#2 REPLACE: flag OFF ⇒ legacy post-commit emit (byte-identical); flag ON ⇒ SUPPRESSED (the same-txn
    // enqueue above is the delivery path — keep-both would double-deliver the non-idempotent webhook sink).
    emitRecordEventIfLegacy(this.eventBus, 'multitable.record.updated', chainEventPayload)
    try {
      publishMultitableSheetRealtime({
        spreadsheetId: sheetId,
        source: 'multitable',
        kind: 'record-updated',
        recordId,
        actorId: opts.realtimeActorId,
      })
    } catch {
      // publishMultitableSheetRealtime swallows its own errors; belt-and-suspenders.
    }
    return true
  }

  private async assertResultWritebackFields(
    sheetId: string,
    writeback: Record<string, unknown>,
    outcome: string,
    /** Field retype slice 3a: filled with what this check validated against, for the post-fence re-check. */
    schemaSnapshotOut?: Map<string, FieldSchemaSnapshotEntry>,
  ): Promise<void> {
    const mapped = RESULT_WRITEBACK_FIELDS
      .map((field) => ({ field, id: resultWritebackFieldId(writeback, field) }))
      .filter((entry): entry is { field: ResultWritebackField; id: string } => !!entry.id)
    if (mapped.length === 0) return

    const uniqueIds = Array.from(new Set(mapped.map((entry) => entry.id)))
    const res = await this.queryFn(
      'SELECT id, type, property FROM meta_fields WHERE sheet_id = $1 AND id = ANY($2::text[])',
      [sheetId, uniqueIds],
    )
    const byId = new Map<string, ResultWritebackTargetField>()
    for (const row of res.rows as Array<Record<string, unknown>>) {
      const id = typeof row.id === 'string' ? row.id : ''
      const type = typeof row.type === 'string' ? row.type : ''
      if (!id || !type) continue
      byId.set(id, { id, type, property: normalizeFieldProperty(row.property) })
    }

    for (const entry of mapped) {
      const target = byId.get(entry.id)
      if (!target) {
        throw new Error(`resultWriteback.${entry.field} target field not found: ${entry.id}`)
      }
      const typeError = resultWritebackFieldTypeError(entry.field, target, outcome, writeback)
      if (typeError) throw new Error(typeError)
    }
    // Field retype slice 3a: what the check above validated against — re-compared after the fence.
    if (schemaSnapshotOut) for (const [id, entry] of fieldSchemaSnapshotFromRows(res.rows)) schemaSnapshotOut.set(id, entry)
  }

  // W7-obs rule-save fail-fast: reuse the runtime resultWriteback field check at SAVE-time, against the
  // rule's source sheet. Returns an error message (→ AutomationRuleValidationError) or null.
  //
  // WIRING, stated exactly (it is narrower than "save"): the ONLY caller is createRule (:1397). updateRule
  // does NOT run this gate — it never has — so editing an existing rule is NOT hard-failed here; the editor's
  // client blocker is the hint on that path and the FIRE-TIME check (assertResultWritebackFields) is the
  // fail-closed authority for every path. Widening it to updateRule is an owner call (it would make an
  // already-saved rule whose select lost an option unsaveable until the mapping is fixed), not this issue's.
  //
  // #5742 outcome coverage: 'approved' is always checked (the path every backwrite rule has). When the rule
  // opts into `onNonApproved`, 'rejected' is checked TOO, so a mapped-but-missing option fails where the
  // author can still fix it. 'revoked' / 'cancelled' stay on the FIRE-TIME check only: save-time strictness
  // is deliberately scoped to the outcomes the editor gates, so an existing rule whose select lacks a
  // 撤销/取消 option is not retroactively unsaveable (it still fails closed at fire time, which is where
  // those rare terminal states actually occur).
  private async assertResultWritebackFieldsAtSave(
    sheetId: string,
    actions: AutomationAction[] | null,
  ): Promise<string | null> {
    for (const action of actions ?? []) {
      if (action.type !== 'start_approval' || !isRecord(action.config)) continue
      const writeback = isRecord(action.config.resultWriteback) ? action.config.resultWriteback : null
      if (!writeback) continue
      // T3-5: a cross-base target's fields live in the TARGET sheet, not this rule's source sheet — the
      // source-sheet field-type check does not apply, so defer it to the runtime cross-base check (Q4).
      if (isCrossBaseWriteback(writeback)) continue
      const mapped = RESULT_WRITEBACK_FIELDS
        .map((field) => ({ field, id: resultWritebackFieldId(writeback, field) }))
        .filter((entry): entry is { field: ResultWritebackField; id: string } => !!entry.id)
      if (mapped.length === 0) continue
      const ids = Array.from(new Set(mapped.map((entry) => entry.id)))
      const res = await this.queryFn(
        'SELECT id, type, property FROM meta_fields WHERE sheet_id = $1 AND id = ANY($2::text[])',
        [sheetId, ids],
      )
      const byId = new Map<string, ResultWritebackTargetField>()
      for (const row of res.rows as Array<Record<string, unknown>>) {
        const id = typeof row.id === 'string' ? row.id : ''
        const type = typeof row.type === 'string' ? row.type : ''
        if (id && type) byId.set(id, { id, type, property: normalizeFieldProperty(row.property) })
      }
      for (const entry of mapped) {
        const target = byId.get(entry.id)
        // LENIENT on absence: a not-yet-defined target field is DEFERRED to the runtime check (the
        // record data is schemaless and the field may be created after the rule — the runtime's
        // skip-missing posture). We only fail-fast on a TYPE mismatch for a field that ALREADY exists,
        // which is an unambiguous misconfiguration the admin should fix now.
        if (!target) continue
        const outcomes: ResultWritebackOutcome[] = writeback.onNonApproved === true
          ? ['approved', 'rejected']
          : ['approved']
        for (const outcome of outcomes) {
          const typeError = resultWritebackFieldTypeError(entry.field, target, outcome, writeback)
          if (typeError) return typeError
        }
      }
    }
    return null
  }

  private async failApprovalBridgeExecution(
    execution: AutomationExecution,
    bridge: AutomationApprovalBridgeRow,
    message: string,
    result?: AutomationStepResult,
  ): Promise<void> {
    const rule = await this.getRule(bridge.ruleId)
    const execRule = rule ? toExecutorRule(rule) : null
    const action = execRule?.actions[bridge.stepIndex] ?? { type: 'start_approval', config: {} } as AutomationAction
    const failedResult = result ?? {
      actionType: 'start_approval',
      status: 'failed',
      error: message,
      durationMs: 0,
    }
    execution.status = 'failed'
    execution.error = failedResult.error ?? message
    execution.steps.push(failedResult)
    const skippedTail = execRule?.actions.slice(bridge.stepIndex + 1) ?? []
    for (const action of skippedTail) {
      execution.steps.push({ actionType: action.type, status: 'skipped', durationMs: 0 })
    }
    execution.finishedAt = new Date().toISOString()
    const lifecycle = this.jobService.lifecycleFor(execution.id, { id: bridge.ruleId, sheetId: bridge.sheetId ?? undefined })
    try {
      await lifecycle.onSettled(bridge.stepIndex, action, failedResult)
      for (let offset = 0; offset < skippedTail.length; offset++) {
        await lifecycle.onSkipped(bridge.stepIndex + 1 + offset, skippedTail[offset])
      }
    } catch (err) {
      logger.error('Approval bridge job settle failed', err instanceof Error ? err : undefined)
    }
    try {
      await this.logService.updateRecordedExecution(execution)
      this.notifyRuleFailure(execRule, execution, bridge.ledgerKind)
    } catch (err) {
      logger.error('Approval bridge failed-execution persistence failed', err instanceof Error ? err : undefined)
    }
  }

  /**
   * Manual test run: simulate the saved rule immediately with a synthetic event.
   */
  async testRun(
    ruleId: string,
    sheetId: string,
    options: AutomationTestRunOptions = {},
  ): Promise<AutomationExecution> {
    const mode = options.mode ?? 'simulate'
    const rule = await this.getRule(ruleId)
    // G8 hardening (review P3): the route gates `canManageAutomation` on the PATH `sheetId`, but
    // getRule(ruleId) is not sheet-bound — so a caller authorized on sheet A could otherwise run a
    // rule owned by sheet B. Bind the rule to the gated sheet, mirroring updateRule/deleteRule
    // (`existing.sheet_id !== sheetId → not found`).
    if (!rule || rule.sheet_id !== sheetId || !rule.enabled) {
      throw new AutomationTestRunRejectedError(404, TEST_RUN_RULE_NOT_FOUND_CODE, TEST_RUN_RULE_NOT_FOUND_MESSAGE)
    }
    // SHEET LIVENESS (#5812 follow-up), defence in depth: the route refuses a non-live sheet first (after its
    // capability 403, so an unauthorized caller learns nothing) and stays authoritative; this NARROWS (does not
    // close) the check-then-run window and covers any direct caller. A soft-delete landing after this check but
    // before/while executeRule runs still proceeds (real_fire included — the executor's same-sheet fast path never
    // reads meta_sheets). Accepted residual, no lock: identical check-then-run shape to the webhook/retry/resume
    // lanes, and a soft-deleted sheet is restorable. Both modes, before input validation, any
    // execution and any persistence — nothing is run or recorded. Same helper and semantics as the other
    // direct-execute lanes. `rule.sheet_id === sheetId` here, so this is the gated sheet. The body is
    // the route's own SHEET_DELETED refusal, so the client cannot tell which layer answered.
    if (!(await this.ruleSheetLive(rule, 'automation.test_run'))) {
      throw new AutomationTestRunRejectedError(404, SHEET_DELETED_CODE, SHEET_DELETED_MESSAGE)
    }
    const execRule = toExecutorRule(rule)
    let testRunRoot: string | undefined
    if (mode === 'real_fire') {
      if (options.confirmSideEffects !== true) {
        throw new AutomationTestRunRejectedError(
          400,
          'CONFIRM_SIDE_EFFECTS_REQUIRED',
          'confirmSideEffects must be true for a real-fire test run',
        )
      }
      try {
        testRunRoot = deriveTestRunScopedRoot({
          actorId: options.actorId ?? '',
          ruleId,
          testRunOperationId: options.testRunOperationId ?? '',
        })
      } catch {
        throw new AutomationTestRunRejectedError(
          400,
          'INVALID_TEST_RUN_OPERATION_ID',
          'testRunOperationId must be a valid opaque idempotency key and the caller must be authenticated',
        )
      }
      const eligibility = realFireTestRunEligibility(execRule.actions)
      if (eligibility.ok === false) {
        throw new AutomationTestRunRejectedError(
          409,
          eligibility.code,
          execRule.actions.some(action => action.type === 'start_approval' && Object.hasOwn(action.config ?? {}, 'mergeRows'))
            ? '合并审批只能模拟运行，不能发起测试审批。'
            : execRule.actions.some((action) => action.config && Object.hasOwn(action.config, 'mergeRows'))
              ? '含合并消息的规则只能模拟运行，不能发送测试消息。'
              : 'The rule cannot run in real-fire test mode under the current safety gates',
        )
      }
      if (!isReadableAutomationTestRunSampleRecord(options.sampleRecord)) {
        throw new AutomationTestRunRejectedError(
          400,
          'TEST_RUN_SAMPLE_RECORD_REQUIRED',
          'A readable sample record is required for a real-fire test run',
        )
      }
    } else if (mode !== 'simulate') {
      throw new AutomationTestRunRejectedError(400, 'INVALID_TEST_RUN_MODE', 'mode must be simulate or real_fire')
    }
    const syntheticEvent: AutomationEventPayload = {
      sheetId,
      recordId: options.sampleRecord?.recordId ?? 'test_record',
      data: options.sampleRecord?.data ?? {},
      actorId: mode === 'real_fire'
        ? options.actorId ?? ''
        : options.sampleRecord?.actorId ?? 'system',
      _triggeredBy: 'manual_test',
    }
    return this.executeRule(
      execRule,
      syntheticEvent,
      undefined,
      mode === 'real_fire' ? 'live' : 'simulate',
      mode === 'real_fire'
        ? { rootExecutionId: testRunRoot, ledgerKind: 'test_run' }
        : undefined,
    )
  }

  /**
   * Load enabled rules for a sheet (Kysely).
   */
  /**
   * Enabled rules for a sheet — the single gate every record-triggered automation passes through
   * (both the live event-bus lane and the durable-outbox redelivery lane call `handleEvent`, which
   * calls this).
   *
   * SHEET LIVENESS (soft delete). `executeCrossBaseWriteGate` already refuses a soft-deleted cross-sheet
   * TARGET (`resolveSheetBaseId` filters `deleted_at IS NULL`), but the TRIGGER sheet had no equivalent
   * check — and its most common shape (an action writing back to its own sheet with no declared target
   * base) short-circuits that gate before any lookup happens. So a soft-deleted sheet's rules stayed
   * armed: a write reaching it could still send a webhook, an email or a DingTalk message, and could
   * still mutate records on OTHER, live sheets through a cross-sheet action.
   *
   * Refusing HERE, rather than at each action, means a dead sheet contributes NO rules at all — the
   * executor is never entered, so there is no partial execution and no audit row for work that must not
   * happen. Returning an empty list (rather than throwing) matches this method's contract and leaves the
   * triggering record write itself to be refused by its own route's liveness guard.
   */
  async loadEnabledRules(sheetId: string): Promise<AutomationRule[]> {
    const scope = await actingForSheet(this.queryFn, sheetId)
    if (skipRuleForSheet(await loadSheetLiveness(this.queryFn, sheetId, scope))) {
      console.warn('[automation] skipping rules for a sheet that is not live', { sheetId })
      return []
    }

    const rows = await this.db
      .selectFrom('automation_rules')
      .selectAll()
      .where('sheet_id', '=', sheetId)
      .where('enabled', '=', true)
      .orderBy('created_at', 'asc')
      .execute()

    return rows.map((r) => this.mapRow(r))
  }

  /**
   * T1-3 Q1: cross-sheet routing for approval.completed rules by REQUIRED trigger_config.templateId.
   * JSONB expression filter with no index in v1 by design (small table); revisit only on a perf signal.
   *
   * SHEET LIVENESS (soft delete). This SELECT keys on trigger_type + enabled + templateId ONLY, so the
   * rows it returns can name sheets that are no longer live — the gap `loadEnabledRules` closes on the
   * record lane and the scheduler dispatch closes on the scheduled lane was simply absent here, leaving
   * a soft-deleted sheet's rules armed on the approval channels. `dropRulesOnDeletedSheets` applies the
   * SAME comparison from the same module (batched, since one call spans many sheets) — and deliberately
   * differs from the siblings on ONE axis, error behaviour: it keeps the rule (see its own doc for why).
   * It sits in the LOADER rather than in the dispatch loops so that both channels and
   * every future caller of these loaders inherit it (the task_created lane has no outcome filter to
   * hide behind, and a caller that forgets is how this gap opened in the first place). The price, named:
   * a completion whose outcome the caller would have discarded for free at
   * `approvalCompletedConfiguredOutcomes` now costs ONE extra query — one, not one per sheet, which is
   * why the lookup is batched.
   *
   * A template may be used in several organizations. In strict mode the approval instance names the one whose
   * rules can run.
   */
  async loadEnabledApprovalCompletedRules(templateId: string, instanceId?: string): Promise<AutomationRule[]> {
    return this.loadApprovalTriggerRules(APPROVAL_COMPLETED_TRIGGER, templateId, instanceId)
  }

  async loadEnabledApprovalTaskCreatedRules(templateId: string, instanceId?: string): Promise<AutomationRule[]> {
    return this.loadApprovalTriggerRules(APPROVAL_TASK_CREATED_TRIGGER, templateId, instanceId)
  }

  private async loadApprovalTriggerRules(
    trigger: typeof APPROVAL_COMPLETED_TRIGGER | typeof APPROVAL_TASK_CREATED_TRIGGER,
    templateId: string,
    instanceId?: string,
  ): Promise<AutomationRule[]> {
    let select = this.db.selectFrom('automation_rules').selectAll()
      .where('trigger_type', '=', trigger)
      .where('enabled', '=', true)
      .where(sql<string>`trigger_config->>'templateId'`, '=', templateId)
    let actingOrgId: string | undefined
    if (instanceId) {
      // The marker is committed with the native instance. Reading it first keeps ordinary
      // deployments independent of the optional stock-preparation tables. A binding's FK
      // requires a live instance row. In compatibility mode an absent row lets
      // the executor record the outcome (including FWB's instance_not_found refusal).
      const marker = (await this.queryFn(
        `SELECT ${isMultiOrgStrict() ? 'org_id,' : ''}metadata ? 'stockPreparationFlowId' AS bound,metadata->>'stockPreparationFlowId' AS flow_id FROM approval_instances WHERE id=$1`,
        [instanceId],
      )).rows[0] as { bound: boolean; flow_id: string | null; org_id?: string | null } | undefined
      actingOrgId = marker?.org_id ?? undefined
      if (marker?.bound) {
        select = select.where(sql<boolean>`EXISTS (SELECT 1 FROM stock_prep_row_handoff_flows f
          JOIN stock_prep_row_handoffs b ON b.id=f.batch_id AND b.project_sealed_at IS NULL
          JOIN user_orgs o ON o.org_id=b.tenant_id AND o.user_id=automation_rules.created_by AND o.is_active
          JOIN users u ON u.id=o.user_id AND u.is_active
          WHERE f.instance_id=${instanceId} AND f.id::text=${marker.flow_id}
            AND b.sheet_id=automation_rules.sheet_id)`)
      }
    }
    const rows = await select.orderBy('created_at', 'asc').execute()
    return this.dropRulesOnDeletedSheets(rows.map((row) => this.mapRow(row)), trigger, {}, { actingOrgId })
  }

  private async sheetsForApproval(instanceId: string | undefined, sheetIds: readonly string[]): Promise<ReadonlySet<string>> {
    let actingOrgId: string | undefined
    if (isMultiOrgStrict() && instanceId && sheetIds.length) {
      const { rows } = await this.queryFn('SELECT org_id FROM approval_instances WHERE id = $1', [instanceId])
      actingOrgId = (rows[0] as { org_id?: string | null } | undefined)?.org_id ?? undefined
    }
    return sheetsInsideFence(this.queryFn, sheetIds, { actingOrgId })
  }

  // ── Private helpers ─────────────────────────────────────────────────────

  /**
   * SHEET LIVENESS (soft delete) for the TEMPLATE-keyed approval channels — and, one rule at a time through
   * `ruleSheetLive`, for the direct-execute lanes (inbound webhook, admin retry, admin resume; #5803).
   *
   * STRICT MODE runs a rule only on proof: its sheet is live and inside the organization of the access. A lookup
   * that THROWS is no proof, so nothing is kept and the error goes on to the caller, before any rule ran or was
   * claimed. What happens to the work then is the caller's:
   *   · the approval loaders: the handler rejects. Under durable delivery the consumer adapter answers a retryable
   *     `adapter_error` and the event is delivered again; with it off (`AUTOMATION_DURABLE_DELIVERY_ENABLED`, the
   *     default) the error is logged and this event starts no rule.
   *   · the lanes that hold one rule (`ruleSheetLive`): the request fails, with nothing run or written.
   *
   * COMPATIBILITY MODE is what everything below describes.
   * The record lane refuses inside `loadEnabledRules` and the scheduled lane refuses in the scheduler
   * dispatch callback. All three read the same column through the same module
   * (src/multitable/sheet-liveness.ts) and suppress on EXACTLY `'deleted'`, so the VERDICT is one
   * definition. Two things here are NOT the same as the siblings, and both are choices, not spellings:
   *
   *   (a) ARITY. These loaders select by trigger_type + templateId, so ONE call spans MANY sheets. The
   *       DECISION is therefore per rule, while the LOOKUP is one batched round trip for the whole call
   *       (`loadSheetLivenessBatch`, same module, same comparison). The siblings ask about one sheet.
   *   (b) ERROR BEHAVIOUR. The siblings do NOT go on: the scheduled lane asks for a retry, and
   *       on the record lane the throw leaves `loadEnabledRules` and `handleEvent` rejects, so NO rule of that
   *       sheet runs and (under durable delivery) the consumer adapter maps the handler throw to a
   *       retryable `adapter_error` and the dispatch loop redelivers. THIS lane catches instead and
   *       keeps the rule armed. That is a behavioural divergence from the siblings, with reasons below.
   *
   * `=== 'deleted'` and not `!== 'live'`: that closes the soft-delete gap exactly and leaves `absent`
   * (no `meta_sheets` row at all) behaving as it does on the sibling lane, rather than quietly widening
   * this into a stricter rule than the one the record lane chose. Note `absent` is a SUCCESSFUL lookup
   * that found no row — not the same thing as the failed lookup below.
   *
   * ── FAIL-OPEN when the lookup THROWS: the rule stays armed, and the keep is LOGGED ────────────
   *   1. Only POSITIVE proof of a soft delete suppresses a rule anywhere in this file. A failed lookup
   *      is not proof; it is the absence of an answer.
   *   2. This guard is hygiene, not authorization. The authorization gates on these channels — the
   *      creator `approvals:read` re-check, the template-visibility re-check, the record-less action
   *      allowlist and the cross-base write gate in the executor — sit DOWNSTREAM of this filter, are
   *      unchanged, and fail CLOSED. Nothing here is a last line of defence, so nothing here should buy
   *      safety with availability.
   *   3. The two alternatives were both considered and rejected:
   *      · SWALLOW AND DROP (catch, return fewer rules) turns a transient DB error into a
   *        deployment-wide SILENT outage: no error reaches any caller, no execution row is written, and
   *        because a dropped rule never reaches its per-rule `runWithEventDedup` claim, nothing marks
   *        the work as owed — the runs simply never happened, with nothing anywhere saying so.
   *      · PROPAGATE (as the record lane does: no catch, let `handleApprovalCompletionTrigger` reject)
   *        IS repairable under durable delivery — the adapter's retryable `adapter_error` redelivers.
   *        It was not taken because the durable path is default OFF
   *        (`AUTOMATION_DURABLE_DELIVERY_ENABLED`), so on the legacy bus the same throw is an ERROR log
   *        and a permanently lost event; and because a `meta_sheets` read failing mid-incident would
   *        then take out every approval automation deployment-wide, to protect against a rule whose
   *        worst case on these two channels is an outbound message (see the action allowlists above:
   *        record-writing actions are save-rejected here, and the one exception,
   *        `write_approval_form_values`, needs a default-OFF flag AND durable delivery).
   *        Whoever turns durable delivery on deployment-wide should revisit this trade, not inherit it.
   * The cost of the choice is paid in the log: every fail-open keep is reported with the affected rule
   * ids and a coded reason, so a persistently failing lookup is read off the log rather than inferred
   * from absent runs. VALUES-FREE: rule/sheet ids, the error CLASS and, when identifier-shaped, the
   * driver code (SQLSTATE / errno) via `describeLookupError` — never the error text, which can carry
   * connection details.
   *
   * ── Log VOLUME is bounded by the call, not by the rule count ──────────────────────────────────
   * A template can route 50 rules; a failing `meta_sheets` read is exactly the moment the log pipeline
   * is already under stress. So the WARN is aggregated — one per distinct dead sheet, one per failed
   * call — carrying `ruleCount` plus a capped `ruleIds` sample, and the per-rule line is DEBUG. An
   * operator still sees "these rules stopped / stayed armed, for this reason" without O(rules × events).
   */
  private async dropRulesOnDeletedSheets(
    rules: AutomationRule[],
    channel: string,
    // Extra VALUES-FREE identifiers for the log lines (the single-rule lanes pass the execution id). Spread
    // FIRST so it can never overwrite a field below. The loaders pass nothing: their log lines are unchanged.
    logContext: Readonly<Record<string, string>> = {},
    access: OrgBoundAccess = {},
  ): Promise<AutomationRule[]> {
    if (rules.length === 0) return rules
    // Batch each lookup across all distinct sheets. This runs while the
    // durable consumer's lease is ticking, and a serial per-sheet loop made an approval event's wall
    // time scale with the sheet count under exactly the pool pressure that makes each checkout slow.
    let livenessBySheet: Map<string, SheetLiveness> | null = null
    let lookupError: ReturnType<typeof describeLookupError> | null = null
    try {
      livenessBySheet = await loadSheetLivenessBatch(this.queryFn, rules.map((rule) => rule.sheet_id), access)
    } catch (err) {
      if (isMultiOrgStrict()) throw err
      lookupError = describeLookupError(err)
    }

    if (livenessBySheet === null) {
      // Compatibility mode only: strict mode has thrown above.
      // FAIL-OPEN, reported ONCE for the call (the failure was one query, not one per rule).
      logger.warn(`${channel}: sheet liveness lookup failed, failing OPEN and keeping ${rules.length} rule(s)`, {
        ...logContext,
        channel,
        reason: 'liveness_lookup_failed',
        ruleCount: rules.length,
        ruleIds: sampleIds(rules.map((rule) => rule.id)),
        sheetIds: sampleIds(rules.map((rule) => rule.sheet_id)),
        ...(lookupError ?? {}),
      })
      for (const rule of rules) {
        logger.debug(`${channel} rule ${rule.id} kept: sheet ${rule.sheet_id} liveness unknown (lookup failed)`, {
          ...logContext,
          channel,
          ruleId: rule.id,
          sheetId: rule.sheet_id,
          reason: 'liveness_lookup_failed',
        })
      }
      return rules
    }

    const kept: AutomationRule[] = []
    const droppedBySheet = new Map<string, string[]>()
    for (const rule of rules) {
      const liveness = livenessBySheet.get(rule.sheet_id)
      if (liveness === 'deleted') {
        const seen = droppedBySheet.get(rule.sheet_id)
        if (seen) seen.push(rule.id)
        else droppedBySheet.set(rule.sheet_id, [rule.id])
        logger.debug(`${channel} rule ${rule.id} skipped: sheet ${rule.sheet_id} is not live (soft-deleted)`, {
          ...logContext,
          channel,
          ruleId: rule.id,
          sheetId: rule.sheet_id,
          reason: 'sheet_deleted',
        })
        continue
      }
      if (!skipRuleForSheet(liveness)) kept.push(rule)
    }
    // One WARN per distinct dead sheet — that is the actionable unit ("this sheet is deleted but still
    // has armed rules"), and it is bounded by sheets, not by rules × events.
    for (const [sheetId, ruleIds] of droppedBySheet) {
      logger.warn(`${channel}: ${ruleIds.length} rule(s) skipped — sheet ${sheetId} is not live (soft-deleted)`, {
        ...logContext,
        channel,
        sheetId,
        reason: 'sheet_deleted',
        ruleCount: ruleIds.length,
        ruleIds: sampleIds(ruleIds),
      })
    }
    return kept
  }

  /**
   * SHEET LIVENESS for the three DIRECT-EXECUTE lanes (#5803): the inbound webhook, the admin whole-execution
   * retry and the admin resume. Each holds ONE already-loaded rule and hands it to the executor itself, so
   * none of them passes through `loadEnabledRules`, the scheduler callback or the template-keyed loaders —
   * and the executor's same-sheet fast path never reads `meta_sheets`.
   *
   * Strict mode requires an in-scope live rule sheet. Compatibility mode uses the same lookup (one
   * batched round trip, here of one id), the same verdict (refuse on EXACTLY `'deleted'`; `absent` passes),
   * in compatibility mode the same FAIL-OPEN on a thrown lookup with the same values-free WARN (`describeLookupError`: class +
   * driver code, never the text), and the same `sheet_deleted` WARN. `channel` names the lane in every log
   * line. `false` means positive proof of a soft delete and nothing else; each caller turns it into its own
   * refusal (webhook: the uniform 401; retry / resume: a coded 409 with nothing written).
   *
   * In strict mode a thrown lookup is thrown on: the request ends in a 500, not in a refusal. Every lane asks before its
   * first write (no dedup claim, no first-retry marker, no token claim), so the sender or the admin can repeat the same
   * request.
   *
   * Why fail-open holds on these lanes in compatibility mode too, re-derived rather than copied:
   *   · What a wrongly-kept run can touch is a soft-deleted sheet's records (hidden and restorable, not
   *     destroyed; the cross-base write gate downstream is unchanged and still refuses a deleted TARGET) or
   *     an outbound message — on retry / resume, one the admin explicitly confirmed (`confirmSideEffects`).
   *   · A real outage rarely stops at this read. Resume issues the execution read and the token claim before
   *     any action; retry issues the first-retry CAS; record-writing actions and a `workflow_job_v1` rule's
   *     execution row hit the same database. NOT covered: a legacy rule whose actions are outbound-only can
   *     act without touching the database, so for it the keep is paid for in the WARN — the same trade the
   *     approval loader lanes made.
   *   · Failing CLOSED on the webhook would answer a LIVE sheet's sender with the uniform 401 ("not
   *     ingestable": a sender has no reason to retry it) and lose the delivery with no execution row
   *     anywhere. On retry / resume a fail-closed refusal would only cost a re-click; it was not taken there
   *     so that every lane keeps ONE failure rule behind ONE helper, and the admin confirmed the side effects
   *     either way.
   */
  private async ruleSheetLive(
    rule: AutomationRule,
    channel: string,
    logContext: Readonly<Record<string, string>> = {},
    access?: OrgBoundAccess,
  ): Promise<boolean> {
    const scope = access ?? await actingForSheet(this.queryFn, rule.sheet_id)
    return (await this.dropRulesOnDeletedSheets([rule], channel, logContext, scope)).length > 0
  }

  /**
   * SHEET LIVENESS for the approval-bridge continuation (#5800) — the third `approval.*` lane, which is
   * driven by the bridge table and so never passes through `dropRulesOnDeletedSheets`.
   *
   * Strict mode requires a live bridge sheet in the rule's organization. In compatibility mode refuse on
   * `'deleted'`. `absent` (a successful lookup that found no row) proceeds as it does on the siblings.
   * `absent` is reachable: neither `automation_rules.sheet_id` nor the bridge table's `sheet_id` has a
   * foreign key to `meta_sheets`, so a hard-deleted (or never-existing) sheet id survives on both rows.
   * Whether the continuation itself then stops an `absent` run depends on its shape — its record read
   * stops only ONE of them:
   *   · approved WITH a recordId — stopped: `meta_records.sheet_id` cascades on a hard delete, so the
   *     record read that follows finds no row and fails the run as "Record no longer exists" before any
   *     writeback or remaining action.
   *   · non-approved outcome — NOT stopped: it skips the record read. With the `onNonApproved` opt-in the
   *     writeback is still attempted; a same-base one has no row to land on (the patch is keyed on
   *     `id` + `sheet_id`), but a CROSS-BASE one reaches the cross-base write gate and, if the gate
   *     authorizes it, writes the other base's record.
   *   · record-less bridge (`recordId` null, e.g. a scheduled workflow_job_v1 rule) — NOT stopped: it
   *     skips the record read too, and on `approved` the remaining actions run.
   *
   * Returns false on positive proof of a soft delete and, in strict mode, also for a sheet that is not there or not
   * in the rule's organization; the caller then fails the execution with `BRIDGE_SHEET_DELETED_MESSAGE` and the
   * bridge goes terminal through its normal path.
   *
   * STRICT MODE, when the lookup THROWS: the error goes on, no writeback and no remaining action runs. Under durable
   * delivery the bridge keeps its lease (`handleApprovalCompletionEvent` writes no terminal state), the event is
   * delivered again and the continuation is tried again. With durable delivery off, `claimCompletion` has already
   * made the bridge terminal: the error is logged, nothing drives the run again, and it stays suspended until someone
   * deals with it by hand. That is the price of not writing into a sheet nobody could confirm; a deployment that turns
   * strict mode on should have durable delivery on.
   *
   * COMPATIBILITY MODE, when the lookup THROWS: FAIL-OPEN — the same choice as `dropRulesOnDeletedSheets`,
   * re-derived for THIS lane rather than copied, because this lane writes records:
   *   · PROPAGATE is a stranded run on the default path. With durable delivery OFF (the default),
   *     `claimCompletion` has already flipped the bridge to terminal `resumed` before this body runs, so a
   *     throw leaves the execution suspended forever under a consumed bridge — exactly "neither run nor
   *     recorded". (With delivery ON a throw would be reclaimed and retried; the one-path choice is named
   *     here so whoever turns durable delivery on deployment-wide can revisit it.)
   *   · FAIL-CLOSED-TERMINAL turns a transient `meta_sheets` read error into the permanent loss of a
   *     LIVE sheet's approval writeback: the completion event is one-shot, and a whole-execution retry is
   *     refused once an approval exists (START_APPROVAL_ALREADY_CREATED).
   *   · The residual window is narrow: the record read and the writeback transaction right after this use
   *     the same database, so a real outage surfaces there as a throw (legacy: logged; lease: reclaimed).
   *     Only a failure confined to this one read lets a run through, and the data it could then touch is a
   *     soft-deleted sheet's records — hidden and restorable, not destroyed; the lock guard and the
   *     cross-base write gate downstream are unchanged and still fail closed.
   * The keep is logged at WARN with the bridge id, the error CLASS and the driver code
   * (`describeLookupError`, shared with `dropRulesOnDeletedSheets`) — never the text, which can carry
   * connection details. One bridge per call, so there is nothing to aggregate.
   */
  private async approvalBridgeSheetLive(
    bridge: AutomationApprovalBridgeRow, sheetId: string, outcome: unknown, ruleSheetId: string,
  ): Promise<boolean> {
    let liveness: SheetLiveness
    try {
      const scope = await actingForSheet(this.queryFn, ruleSheetId)
      liveness = await loadSheetLiveness(this.queryFn, sheetId, scope)
    } catch (err) {
      if (isMultiOrgStrict()) throw err
      logger.warn(`approval bridge ${bridge.id}: sheet liveness lookup failed, failing OPEN and resuming`, {
        bridgeId: bridge.id,
        ruleId: bridge.ruleId,
        sheetId,
        reason: 'liveness_lookup_failed',
        ...describeLookupError(err),
      })
      return true
    }
    if (isMultiOrgStrict() && liveness === 'absent') return false
    if (liveness === 'deleted') {
      // `outcome` rides on the WARN so a refusal that withheld an APPROVED result is told apart from one
      // that withheld nothing, straight from the log (a restore does not replay it).
      logger.warn(`approval bridge ${bridge.id} not resumed: sheet ${sheetId} is not live (soft-deleted); marking the run failed`, {
        bridgeId: bridge.id,
        ruleId: bridge.ruleId,
        executionId: bridge.executionId,
        sheetId,
        outcome: approvalOutcomeLabel(outcome),
        reason: 'sheet_deleted',
      })
      return false
    }
    return true
  }

  private mapRow(row: Record<string, unknown>): AutomationRule {
    return {
      id: row.id as string,
      sheet_id: row.sheet_id as string,
      name: (row.name as string) ?? null,
      trigger_type: row.trigger_type as string,
      trigger_config: (row.trigger_config as Record<string, unknown>) ?? {},
      action_type: row.action_type as string,
      action_config: (row.action_config as Record<string, unknown>) ?? {},
      enabled: row.enabled as boolean,
      created_at: row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at ?? ''),
      updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at ?? ''),
      created_by: (row.created_by as string) ?? null,
      conditions: (row.conditions as ConditionGroup) ?? null,
      actions: (row.actions as AutomationAction[]) ?? null,
      execution_mode: (row.execution_mode as string) ?? null,
    }
  }
}

// ── Route helpers ────────────────────────────────────────────────────────

export type SerializedAutomationRule = {
  id: string
  sheetId: string
  name: string
  triggerType: string
  triggerConfig: Record<string, unknown>
  trigger: { type: string; config: Record<string, unknown> }
  conditions: ConditionGroup | undefined
  actions: AutomationAction[] | undefined
  actionType: string
  actionConfig: Record<string, unknown>
  enabled: boolean
  createdAt: string
  updatedAt: string
  createdBy: string | undefined
  executionMode: string | null
}

/**
 * Serialize a persisted automation rule for HTTP responses.
 *
 * Shape preserved verbatim from the legacy `univer-meta.ts` route.
 */
export function serializeAutomationRule(rule: AutomationRule): SerializedAutomationRule {
  const rawTriggerConfig = rule.trigger_config ?? {}
  const triggerConfig = rule.trigger_type === WEBHOOK_RECEIVED_TRIGGER
    ? redactInboundWebhookTriggerConfig(rawTriggerConfig)
    : rawTriggerConfig
  const actionConfig = rule.action_config ?? {}
  return {
    id: rule.id,
    sheetId: rule.sheet_id,
    name: rule.name ?? '',
    triggerType: rule.trigger_type,
    triggerConfig,
    trigger: {
      type: rule.trigger_type,
      config: triggerConfig,
    },
    conditions: rule.conditions ?? undefined,
    actions: rule.actions ?? undefined,
    actionType: rule.action_type,
    actionConfig,
    enabled: rule.enabled,
    createdAt: rule.created_at,
    updatedAt: rule.updated_at,
    createdBy: rule.created_by ?? undefined,
    executionMode: rule.execution_mode ?? null,
  }
}

/**
 * Clamp a DingTalk delivery `limit` query parameter to `[1, 200]`,
 * defaulting to 50 when the value is missing or non-numeric.
 */
export function parseDingTalkAutomationDeliveryLimit(value: unknown): number {
  const raw = typeof value === 'string' ? Number(value) : undefined
  return Number.isFinite(raw) ? Math.min(Math.max(Math.floor(raw as number), 1), 200) : 50
}

function describeIntervalValue(value: unknown): string {
  return typeof value === 'string' ? JSON.stringify(value) : String(value)
}

/**
 * schedule.interval SAVE-boundary normaliser. The stored, scheduler-facing field is `intervalMs`; the rule
 * editor sends `intervalMinutes`. Returns the config to persist, or throws `AutomationRuleValidationError`.
 * No-op (same object back) for every other trigger type, so cron / date_field / event rules are untouched.
 *
 * Write-side precedence: when `intervalMinutes` is present it WINS and any incoming `intervalMs` is
 * discarded. The editor is its only producer, and an already-loaded older editor bundle sends the stale
 * stored `intervalMs` next to the minutes the user just typed. A present but invalid `intervalMinutes`
 * (for example `''` from a cleared input) is refused; it never falls back to that stale `intervalMs`.
 * The result always carries `intervalMs` and never `intervalMinutes`, so a stored row cannot hold both.
 * An `intervalMs`-only config (API clients) is returned unchanged when it is valid.
 *
 * Refused: a missing, non-number, non-finite, or below-floor period (MIN_SCHEDULE_INTERVAL_MS, the same
 * floor `AutomationScheduler.register` applies). Before this, such a rule saved and showed as enabled,
 * and the scheduler only logged "interval too small" and armed nothing.
 */
export function normalizeIntervalTriggerConfigAtSave(
  triggerType: string,
  triggerConfig: Record<string, unknown> | null,
): Record<string, unknown> | null {
  if (triggerType !== 'schedule.interval') return triggerConfig
  const cfg = isRecord(triggerConfig) ? triggerConfig : {}
  if (cfg.intervalMinutes !== undefined) {
    const ms = intervalMinutesToMs(cfg.intervalMinutes)
    if (ms === null) {
      throw new AutomationRuleValidationError(
        `schedule.interval intervalMinutes must be a finite number of minutes, at least ${MIN_SCHEDULE_INTERVAL_MS} ms (got ${describeIntervalValue(cfg.intervalMinutes)})`,
      )
    }
    const { intervalMinutes: _minutes, ...rest } = cfg
    return { ...rest, intervalMs: ms }
  }
  const ms = cfg.intervalMs
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < MIN_SCHEDULE_INTERVAL_MS) {
    throw new AutomationRuleValidationError(
      `schedule.interval requires intervalMinutes, or intervalMs as a finite number of at least ${MIN_SCHEDULE_INTERVAL_MS} (got ${describeIntervalValue(ms)})`,
    )
  }
  return cfg
}

/**
 * Parse a `POST /sheets/:sheetId/automations` request body into a
 * `CreateRuleInput`. Throws `AutomationRuleValidationError` for invalid
 * trigger / action types.
 */
export function parseCreateRuleInput(
  body: Record<string, unknown> | undefined,
  createdBy: string | null,
): CreateRuleInput {
  if (body && Object.hasOwn(body, 'mergeRows')) throw new AutomationRuleValidationError('请将合并多行设置放在动作配置中。')
  const name = typeof body?.name === 'string' ? body.name : null
  const triggerType = typeof body?.triggerType === 'string' ? body.triggerType : ''
  const triggerConfig = body?.triggerConfig && typeof body.triggerConfig === 'object'
    ? body.triggerConfig as Record<string, unknown>
    : {}
  const actions: unknown[] | null = Array.isArray(body?.actions) ? body!.actions as unknown[] : null
  const firstAction = actions?.find(
    (item): item is Record<string, unknown> => !!item && typeof item === 'object' && !Array.isArray(item),
  )
  let actionType = typeof body?.actionType === 'string' ? body.actionType : ''
  let actionConfig: Record<string, unknown> = body?.actionConfig && typeof body.actionConfig === 'object'
    ? body.actionConfig as Record<string, unknown>
    : {}
  if (!actionType && typeof firstAction?.type === 'string') actionType = firstAction.type
  if (
    Object.keys(actionConfig).length === 0 &&
    firstAction?.config &&
    typeof firstAction.config === 'object' &&
    !Array.isArray(firstAction.config)
  ) {
    actionConfig = firstAction.config as Record<string, unknown>
  }
  const enabled = typeof body?.enabled === 'boolean' ? body.enabled : true

  if (!VALID_TRIGGER_TYPES.has(triggerType)) {
    throw new AutomationRuleValidationError(`Invalid trigger_type: ${triggerType}`)
  }
  if (!VALID_ACTION_TYPES.has(actionType)) {
    throw new AutomationRuleValidationError(`Invalid action_type: ${actionType}`)
  }

  const conditions = body?.conditions === undefined || body.conditions === null
    ? null
    : parseConditionGroupInput(body.conditions)

  return {
    name,
    triggerType,
    // schedule.interval: intervalMinutes -> intervalMs, invalid period refused (no-op for other types).
    triggerConfig: normalizeIntervalTriggerConfigAtSave(triggerType, triggerConfig) ?? {},
    actionType,
    actionConfig,
    enabled,
    createdBy,
    conditions,
    actions: actions as AutomationAction[] | null,
    // Forwarded raw; createRule's normalizeExecutionMode validates/rejects (single source).
    executionMode: body?.executionMode as string | null | undefined,
  }
}

/**
 * Parse a `PATCH /sheets/:sheetId/automations/:ruleId` request body into an
 * `UpdateRuleInput`. Returns `null` when the body has no recognised
 * fields (route should respond with `400 VALIDATION_ERROR: No fields to
 * update`). Throws `AutomationRuleValidationError` for invalid trigger /
 * action types.
 */
export function parseUpdateRuleInput(body: Record<string, unknown> | undefined): UpdateRuleInput | null {
  if (body && Object.hasOwn(body, 'mergeRows')) throw new AutomationRuleValidationError('请将合并多行设置放在动作配置中。')
  const input: UpdateRuleInput = {}
  let touched = false

  if (typeof body?.name === 'string') {
    input.name = body.name
    touched = true
  }
  if (typeof body?.triggerType === 'string') {
    if (!VALID_TRIGGER_TYPES.has(body.triggerType)) {
      throw new AutomationRuleValidationError(`Invalid trigger_type: ${body.triggerType}`)
    }
    input.triggerType = body.triggerType
    touched = true
  }
  if (body?.triggerConfig && typeof body.triggerConfig === 'object') {
    input.triggerConfig = body.triggerConfig as Record<string, unknown>
    touched = true
  }
  if (typeof body?.actionType === 'string') {
    if (!VALID_ACTION_TYPES.has(body.actionType)) {
      throw new AutomationRuleValidationError(`Invalid action_type: ${body.actionType}`)
    }
    input.actionType = body.actionType
    touched = true
  }
  if (body?.actionConfig && typeof body.actionConfig === 'object') {
    input.actionConfig = body.actionConfig as Record<string, unknown>
    touched = true
  }
  if (typeof body?.enabled === 'boolean') {
    input.enabled = body.enabled
    touched = true
  }
  if (body?.conditions !== undefined) {
    input.conditions = body.conditions === null ? null : parseConditionGroupInput(body.conditions)
    touched = true
  }
  if (body?.actions !== undefined) {
    input.actions = Array.isArray(body.actions) ? (body.actions as AutomationAction[]) : null
    touched = true
  }
  if (body?.executionMode !== undefined) {
    // Forwarded raw (incl. explicit null = reset to off); updateRule's
    // normalizeExecutionMode validates/rejects (single source).
    input.executionMode = body.executionMode as string | null
    touched = true
  }

  return touched ? input : null
}

/**
 * Run the route-side DingTalk pre-flight: normalize + config + link
 * validation. Returns a copy of `input` with normalized `actionConfig` /
 * `actions` so the rule is persisted in canonical form. Throws
 * `AutomationRuleValidationError` on any validation failure.
 *
 * This keeps the route as the link-validation boundary (the persistence
 * layer must not see a request that references a cross-sheet view).
 */
export async function preflightDingTalkAutomationCreate(
  queryFn: AutomationQueryFn,
  sheetId: string,
  input: CreateRuleInput,
): Promise<CreateRuleInput> {
  const normalized = normalizeDingTalkAutomationActionInputs(
    input.actionType,
    input.actionConfig ?? {},
    input.actions ?? null,
  )
  const actionConfig = normalized.actionConfig && typeof normalized.actionConfig === 'object'
    ? normalized.actionConfig as Record<string, unknown>
    : input.actionConfig ?? {}
  const actions = Array.isArray(normalized.actions)
    ? normalized.actions as AutomationAction[]
    : input.actions ?? null

  const configErr = validateDingTalkAutomationActionConfigs(input.actionType, actionConfig, actions)
  if (configErr) throw new AutomationRuleValidationError(configErr)

  const linkErr = await validateDingTalkAutomationLinks(
    queryFn,
    sheetId,
    input.actionType,
    actionConfig,
    actions,
  )
  if (linkErr) throw new AutomationRuleValidationError(linkErr)

  return { ...input, actionConfig, actions }
}

/** The action side of a create/update input, as far as the condition preflight reads it (#4b). */
export interface AutomationConditionPreflightActions {
  actionType?: string | null
  actionConfig?: Record<string, unknown> | null
  actions?: AutomationAction[] | null
}

/** A condition_branch condition group found in a rule's action tree, with the request path it came from. */
interface ConditionBranchGroupRef {
  path: string
  group: ConditionGroup
}

/**
 * 客户反馈 2026-09-24 #4b — every `condition_branch` condition group in a rule input, at every nesting the
 * save path accepts: the top-level `actionConfig` when the rule's action IS a condition_branch, and each
 * `actions[i]` of that type (the A6-3-1 shape forbids a condition_branch nested inside a branch, so those two
 * levels are exhaustive). A branch whose `conditions` is not even a valid group is SKIPPED here — the
 * service's own shape validation (`validateConditionBranchConfig`) reports it with its established message and
 * path, so the refusal a client sees for a malformed branch is unchanged.
 *
 * `input.actionType` and `input.actionConfig` must be the EFFECTIVE pair. `updateRule` merges BOTH
 * (`input.actionType ?? existing.action_type`, `input.actionConfig ?? existing.action_config`), so the PATCH
 * route resolves them through `preflightAutomationRuleUpdate` before calling the preflight — otherwise
 *   - a rule stored as `condition_branch` with `actions: null` could take an unvalidated branch value through a
 *     PATCH that carries only `actionConfig`, and
 *   - an `update_record` rule whose `actionConfig` carries `branches` (never checked: it is not a branch rule)
 *     could be re-typed to `condition_branch` by a PATCH that carries only `actionType` (+ `executionMode`),
 *     turning those stored, never-checked branches live.
 */
function collectConditionBranchGroups(input: AutomationConditionPreflightActions): ConditionBranchGroupRef[] {
  const refs: ConditionBranchGroupRef[] = []
  const visitConfig = (config: unknown, path: string): void => {
    if (!isRecord(config) || !Array.isArray(config.branches)) return
    config.branches.forEach((branch, index) => {
      if (!isRecord(branch) || branch.conditions === undefined) return
      const groupPath = `${path}.branches[${index}].conditions`
      try {
        refs.push({ path: groupPath, group: normalizeConditionGroupInput(branch.conditions, groupPath) })
      } catch (error) {
        if (!(error instanceof ConditionGroupValidationError)) throw error
      }
    })
  }
  // `actions[i]` first: when a V1 request carries `actions`, the legacy `actionConfig` column is a mirror of
  // `actions[0].config` (parseCreateRuleInput copies it) and the executor runs `actions`, so the first refusal
  // a client sees names the path it actually edits. A condition_branch stored in the legacy columns alone
  // (actions null / []) is still reached through `actionConfig`.
  for (const [index, action] of (input.actions ?? []).entries()) {
    if (isRecord(action) && action.type === 'condition_branch') visitConfig(action.config, `actions[${index}].config`)
  }
  if (input.actionType === 'condition_branch') visitConfig(input.actionConfig, 'actionConfig')
  return refs
}

/**
 * Validate automation conditions against the sheet's current fields. The
 * route parser only validates JSON shape; this preflight closes the API gap
 * where direct clients could persist unknown fields, unsupported operators, or
 * frontend-incompatible scalar value types.
 *
 * 客户反馈 2026-09-24 #4b (裁定 PR #6074): `condition_branch` conditions (`actionsInput`) are validated against
 * the SAME fields, from ONE `meta_fields` read, with their request path (`actions[0].config.branches[1].
 * conditions…`); before, a branch condition was only shape-checked and a number field could be saved with
 * `'abc'`. A value that does not fit its field's type is refused with the stable code
 * `AUTOMATION_CONDITION_VALUE_INVALID` (date `YYYY-MM-DD`, dateTime wall clock / ISO, number, boolean).
 * Nothing to validate ⇒ no DB read.
 */
export async function preflightAutomationConditionFields(
  queryFn: AutomationQueryFn,
  sheetId: string,
  conditions: ConditionGroup | null | undefined,
  actionsInput?: AutomationConditionPreflightActions | null,
): Promise<void> {
  const branchGroups = actionsInput ? collectConditionBranchGroups(actionsInput) : []
  if (!conditions && branchGroups.length === 0) return

  const fieldRes = await queryFn(
    'SELECT id, type, property FROM meta_fields WHERE sheet_id = $1',
    [sheetId],
  )
  const fields = serializeAutomationConditionFieldRows(fieldRes.rows)
  // Only the branches of a rule that reads something may name a step; the save gate checks that the step exists.
  const shape = { actionType: actionsInput?.actionType ?? '', actionConfig: actionsInput?.actionConfig, actions: actionsInput?.actions }
  const stepFields = branchGroups.length > 0 && ruleCarriesCallConnection(shape)
    ? topLevelSteps(shape).flatMap(stepConditionIds).flatMap((id) => stepConditionField(id) ?? [])
    : []
  try {
    validateConditionGroupAgainstFields(conditions, fields)
    for (const ref of branchGroups) {
      validateConditionGroupAgainstFields(ref.group, [...fields, ...stepFields], ref.path)
    }
  } catch (error) {
    if (error instanceof ConditionGroupValidationError) {
      throw new AutomationRuleValidationError(error.message, error.code)
    }
    throw error
  }
}

/** How deep the save-time webhook walk follows nested branch actions (the save shape nests at most two). */
const NESTED_ACTION_DEPTH_LIMIT = 6

/**
 * S0-a — EARLY error for a `send_webhook` target at rule save. NOT the boundary: the executor checks every
 * real send (each attempt, pinned to the approved address). This only refuses, from the URL alone and
 * without DNS, a target the send-time check would always refuse — http, an internal name, an internal IP
 * literal, a malformed URL — so the author learns at save instead of on every run.
 *
 * Walks the same action tree the save path accepts: `actions[i]`, the legacy `actionType`/`actionConfig`
 * pair (must be the EFFECTIVE pair on PATCH, like the condition preflight), and actions nested in
 * `branches[j].actions` / `defaultBranch.actions` / `actions` under a config. A missing / empty URL is left to
 * the executor's own "Webhook URL is required" step failure. The message names the closed-set refusal class
 * and the request path, never the URL.
 */
export function preflightAutomationWebhookTargets(input: AutomationConditionPreflightActions): void {
  const checkUrl = (url: unknown, path: string): void => {
    if (url === undefined || url === null || url === '') return
    const shape = checkWebhookTargetUrlShape(url)
    if (shape.ok) return
    const refusal = classifyWebhookRefusal(url, (shape as { reason?: string }).reason)
    throw new AutomationRuleValidationError(
      `send_webhook target refused (${refusal.refusalClass}) at ${path}`,
      WEBHOOK_TARGET_REJECTED,
    )
  }
  const visitActions = (list: unknown, path: string, depth: number): void => {
    if (!Array.isArray(list)) return
    list.forEach((action, index) => visitAction(action, `${path}[${index}]`, depth))
  }
  const visitConfig = (config: unknown, path: string, depth: number): void => {
    if (!isRecord(config) || depth > NESTED_ACTION_DEPTH_LIMIT) return
    if (Array.isArray(config.branches)) {
      config.branches.forEach((branch, index) => {
        if (isRecord(branch)) visitActions(branch.actions, `${path}.branches[${index}].actions`, depth + 1)
      })
    }
    if (isRecord(config.defaultBranch)) visitActions(config.defaultBranch.actions, `${path}.defaultBranch.actions`, depth + 1)
    visitActions(config.actions, `${path}.actions`, depth + 1)
  }
  const visitAction = (action: unknown, path: string, depth: number): void => {
    if (!isRecord(action)) return
    const config = isRecord(action.config) ? action.config : undefined
    if (action.type === 'send_webhook') checkUrl(config?.url, `${path}.config.url`)
    visitConfig(config, `${path}.config`, depth)
  }
  visitActions(input.actions ?? [], 'actions', 0)
  if (input.actionType === 'send_webhook') checkUrl(input.actionConfig?.url, 'actionConfig.url')
  else visitConfig(input.actionConfig, 'actionConfig', 0)
}

/** What the PATCH route learns from the update preflight, beyond the normalized input (#4b). */
export interface AutomationRuleUpdatePreflight {
  /** `input` with DingTalk action values normalized where the request provided them. */
  input: UpdateRuleInput
  /**
   * The rule's action type AFTER the update — `input.actionType ?? existing.action_type` — when the request
   * touches the action tree (`actionType` / `actionConfig` / `actions`); `undefined` when it does not (no rule
   * row was read). The condition preflight needs this to find the branches of a `condition_branch` rule
   * whose PATCH carries only `actionConfig`.
   */
  effectiveActionType?: string
  /**
   * The rule's legacy `actionConfig` AFTER the update — the request's (normalized) when it sent one, else the
   * STORED one — under the same condition as `effectiveActionType`. The condition preflight needs this for a
   * PATCH that re-types a rule to `condition_branch` WITHOUT resending `actionConfig`: `updateRule` keeps the
   * stored config, whose `branches` were never field-checked while the rule was not a branch rule.
   */
  effectiveActionConfig?: Record<string, unknown> | null
}

/**
 * PATCH-time DingTalk pre-flight. Only runs when the update touches
 * `actionType`, `actionConfig`, or `actions` — otherwise no link validation
 * is needed. When triggered, falls back to the existing rule's values for
 * fields the request did not provide. Returns a copy of `input` with
 * normalized values where they were provided. Returns `null` when the
 * existing rule is missing or belongs to a different sheet.
 */
export async function preflightDingTalkAutomationUpdate(
  queryFn: AutomationQueryFn,
  sheetId: string,
  ruleId: string,
  input: UpdateRuleInput,
  service: Pick<AutomationService, 'getRule'>,
): Promise<UpdateRuleInput | null> {
  const preflight = await preflightAutomationRuleUpdate(queryFn, sheetId, ruleId, input, service)
  return preflight ? preflight.input : null
}

/**
 * The full PATCH-time preflight: `preflightDingTalkAutomationUpdate` plus the EFFECTIVE action type the
 * same rule read resolved (one `getRule` call either way — no extra fetch). `null` when the existing rule is
 * missing or belongs to a different sheet.
 */
export async function preflightAutomationRuleUpdate(
  queryFn: AutomationQueryFn,
  sheetId: string,
  ruleId: string,
  input: UpdateRuleInput,
  service: Pick<AutomationService, 'getRule'>,
  expectedUpdatedAt?: string,
): Promise<AutomationRuleUpdatePreflight | null> {
  const touchesAction =
    input.actionType !== undefined ||
    input.actionConfig !== undefined ||
    input.actions !== undefined
  if (!touchesAction) return { input }

  const existing = await service.getRule(ruleId)
  if (!existing || existing.sheet_id !== sheetId) return null
  assertRuleVersion(existing.updated_at, expectedUpdatedAt)

  const nextActionType = input.actionType ?? existing.action_type
  const nextActionConfig = input.actionConfig ?? existing.action_config
  const nextActions: AutomationAction[] | null = input.actions !== undefined ? input.actions : existing.actions ?? null

  const normalized = normalizeDingTalkAutomationActionInputs(nextActionType, nextActionConfig, nextActions)
  const normalizedActionConfig = normalized.actionConfig && typeof normalized.actionConfig === 'object'
    ? normalized.actionConfig as Record<string, unknown>
    : nextActionConfig
  const normalizedActions = Array.isArray(normalized.actions)
    ? normalized.actions as AutomationAction[]
    : nextActions

  const configErr = validateDingTalkAutomationActionConfigs(
    nextActionType,
    normalizedActionConfig,
    normalizedActions,
  )
  if (configErr) throw new AutomationRuleValidationError(configErr)

  const linkErr = await validateDingTalkAutomationLinks(
    queryFn,
    sheetId,
    nextActionType,
    normalizedActionConfig,
    normalizedActions,
  )
  if (linkErr) throw new AutomationRuleValidationError(linkErr)

  const out: UpdateRuleInput = { ...input }
  if (input.actionConfig !== undefined) out.actionConfig = normalizedActionConfig
  if (input.actions !== undefined) out.actions = Array.isArray(input.actions) ? normalizedActions : null
  return { input: out, effectiveActionType: nextActionType, effectiveActionConfig: normalizedActionConfig }
}

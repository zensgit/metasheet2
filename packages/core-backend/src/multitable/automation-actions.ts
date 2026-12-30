/**
 * Automation Action Types — V1
 * Defines all supported action types and their configuration shapes.
 */

export type AutomationActionType =
  | 'update_record'
  | 'create_record'
  | 'delete_record'
  | 'send_webhook'
  | 'send_notification'
  | 'send_email'
  | 'send_dingtalk_group_message'
  | 'send_dingtalk_person_message'
  // A-2b (one-tap lock #3594): approval-card delivery — ledger-anchored action_card send whose
  // recipient is FIXED from the approval.task_created event (never author-supplied).
  | 'send_dingtalk_approval_card'
  | 'lock_record'
  | 'wait_for_callback'
  | 'condition_branch'
  | 'start_approval'
  | 'parallel_branch'
  // B1: executor-owned INERT action for the button field. Audit-only click, zero
  // business side effect (no record write / no outbound / no job). Dispatched
  // through the SAME executor path as every other action (no parallel path).
  | 'record_click'
  // FWB activation (FWB0 lock, RATIFIED 2026-07-15): write approved form values into the rule's OWN
  // sheet as a NEW record (lock D2 — FWB-1 target = rule.sheet_id, no cross-base, no explicit sheet
  // target; §11 Q3 rejected same-base explicit targets). Save-allowed ONLY on approval.completed rules
  // (lock D11: APPROVAL_COMPLETED_ALLOWED_ACTION_TYPES "只放行这一个新动作"). Execution is flag-gated
  // (APPROVAL_FWB_WRITEBACK_ENABLED, default OFF) and rides the durable outbox + the FWB instance-scoped
  // idempotency ledger (lock D9: claim + record + revision + outbox = ONE transaction).
  | 'write_approval_form_values'
  // R-69 1b-ii (ADR adr-automation-pipeline-bridge-20261103 Bridge 1; design baseline v2.3 §10.2): run an
  // integration JOB (closed kinds stock_prep_pull | pipeline) through the plugin-registered IntegrationRunPort,
  // under a fenced heartbeat job lease. DRY-RUN ONLY in this slice; save-gated by the default-OFF
  // INTEGRATION_AUTOMATION_RUN_ACTION_ENABLED (exact 'true'); R-69 is OPEN.
  | 'run_integration_job'
  // iPaaS S3-a1 (ADR adr-ipaas-steps-s1-s4-20261116 §4): read an external system through ONE approved configured
  // read. Config shape and rules: automation-call-connection.ts. Default OFF
  // (INTEGRATION_AUTOMATION_CALL_CONNECTION_ENABLED, exact 'true').
  | 'call_connection'
  // iPaaS S4-a (ADR §6.1): turn the rows a call_connection step read into named columns; no I/O. Shape and rules:
  // automation-transform-records.ts. Needs AUTOMATION_STEP_OUTPUTS_ENABLED as well.
  | 'transform_records'

export const ALL_ACTION_TYPES: AutomationActionType[] = [
  'update_record',
  'create_record',
  'delete_record',
  'send_webhook',
  'send_notification',
  'send_email',
  'send_dingtalk_group_message',
  'send_dingtalk_person_message',
  'send_dingtalk_approval_card',
  'lock_record',
  'wait_for_callback',
  'condition_branch',
  'start_approval',
  'parallel_branch',
  'record_click',
  'write_approval_form_values',
  'run_integration_job',
  'call_connection',
  'transform_records',
]

/**
 * Config shape for run_integration_job (R-69 1b-ii; ADR §3.1 closed key set). RUNTIME VALIDATION IS THE SOURCE
 * OF TRUTH (validateRunIntegrationJobConfig in automation-run-integration-job.ts); this shape documents the
 * keys the validator accepts.
 *
 *   - `job.kind` is a CLOSED set. 1b-ii delivers `stock_prep_pull` (the OS task's dry-run); `pipeline` is part of
 *     the closed vocabulary but is REFUSED at save in this slice (its server-recomputed `pipelineFingerprint`
 *     cannot be derived by core yet), so no saveable rule exists for a path that is not implemented.
 *   - `applyMode` accepts ONLY `'dry_run_only'`; `'apply_when_ready'` is a 400 regardless of any flag
 *     (ADR Q12a: unattended apply is an owner-layer write, not in 1b/1c).
 *   - `timeoutMs` ≤ 55 min (RUN_INTEGRATION_JOB_TIMEOUT_MAX_MS), default 30 min — kept under the 1 h intent-lease
 *     clamp so a live job is never flipped to outcome_unknown by a same-identity replay.
 *   - `binding` is SERVER-STAMPED at save from the rule's `created_by` and its single active `user_orgs` row;
 *     a client-supplied binding is dropped. The executor re-verifies the principal live on every trigger.
 *   - `retry` (ADR §5 bounded retry) is NOT accepted in 1b-ii (a later slice); the key is reserved.
 */
export interface RunIntegrationJobConfig {
  job:
    | { kind: 'stock_prep_pull'; projectNos: string[]; applyMode: 'dry_run_only'; actionId?: string }
    | { kind: 'pipeline'; pipelineId: string; dryRun: true; mode?: 'incremental' | 'full' | 'manual' }
  timeoutMs?: number
  binding?: { principalId: string; tenantId: string }
}

/**
 * Config shape for write_approval_form_values (FWB activation).
 *
 * FWB-1 (`mode` absent or `'create'`): target is the rule's own sheet (FWB0 lock D2; §11 Q3 rejected
 * same-base explicit sheet targets). Deliberately NO client-supplied target sheet/base fields.
 *
 * FWB-2 (`mode: 'update'`): target base/sheet are derived server-side from the pinned active template
 * version's top-level `record-link` field props (D3); `recordLinkFieldId` selects which form field
 * anchors the existing record. Client-supplied target base/sheet ids are never trusted.
 *
 * Form VALUES never appear here — the executor reads the immutable `form_snapshot` server-side by
 * instanceId (lock D4: 表单值永不进事件载荷/动作配置).
 */
export interface WriteApprovalFormValuesConfig {
  /** template form field → target field mappings; v1 types text/number/date/select (lock §4, D5-D8). */
  mappings: Array<{
    formFieldId: string
    targetFieldId: string
    targetType: 'text' | 'number' | 'date' | 'select'
    /** required for 'select': the CLOSED allowed-option set (lock D6 — no create-on-write). */
    selectOptions?: string[]
  }>
  /** Exact published template version whose source-field meanings the configurer confirmed. */
  sourceTemplateVersionId: string
  /**
   * §11 Q6 gate-3 explicit confirmation, BOUND to the actual config: the server-derived sha256 of the
   * canonicalized subject (create: {templateId, sourceTemplateVersionId, targetBaseId, targetSheetId,
   * mappings}; update additionally binds mode + recordLinkFieldId + derived target). Save rejects a
   * mismatch; execute re-derives from the persisted row, so any config/target/template change
   * invalidates the confirmation.
   */
  confirmationHash: string
  /**
   * Write mode. Absent or `'create'` = FWB-1 create on the rule sheet (byte-compatible with pre-FWB-2
   * configs). `'update'` = FWB-2 update of the form-anchored existing record. Any other value is
   * save-rejected.
   */
  mode?: 'create' | 'update'
  /**
   * FWB-2 only: id of the top-level `record-link` form field whose value addresses the bound record.
   * Required (non-blank) when mode is `'update'`; ignored for create.
   */
  recordLinkFieldId?: string
}

/** Config shape for update_record */
export interface UpdateRecordConfig {
  fields: Record<string, unknown>
  /**
   * ②b cross-base write opt-in. When `targetBaseId` is set and ≠ the trigger base, this is a GOVERNED
   * cross-base update: it requires FULL explicit addressing (`targetSheetId` + `targetRecordId`) because
   * the trigger record is not in the target base. The executor write-gate then re-verifies, per run,
   * that the TRIGGER ACTOR holds base-WRITE on `targetBaseId` and that `targetSheetId ∈ targetBaseId` /
   * `targetRecordId ∈ targetSheetId` (claim == truth). All three absent = same-base trigger-record
   * update (unchanged, back-compat).
   */
  targetBaseId?: string
  targetSheetId?: string
  targetRecordId?: string
}

/** Config shape for create_record */
export interface CreateRecordConfig {
  sheetId: string
  data: Record<string, unknown>
  /**
   * ②b cross-base write opt-in. When `targetBaseId` is set and ≠ the trigger base, this is a GOVERNED
   * cross-base create: the executor write-gate re-verifies, per run, that the TRIGGER ACTOR holds
   * base-WRITE on `targetBaseId` and that the resolved target sheet (`sheetId`) actually lives in
   * `targetBaseId` (claim == truth). Absent = same-base create (unchanged, back-compat).
   */
  targetBaseId?: string
}

/** Config shape for delete_record */
export interface DeleteRecordConfig {
  /**
   * ②b / Phase C2 cross-base DELETE opt-in. When `targetBaseId` is set and ≠ the trigger base, this is a
   * GOVERNED cross-base delete (a delete is a write for abuse-accounting): it requires FULL explicit
   * addressing (`targetSheetId` + `targetRecordId`) because the trigger record is not in the target base.
   * The executor write-gate then re-verifies, per run, that the TRIGGER ACTOR holds base-WRITE on
   * `targetBaseId` and that `targetSheetId ∈ targetBaseId` / `targetRecordId ∈ targetSheetId`
   * (claim == truth). All three absent = same-base trigger-record delete (back-compat).
   */
  targetBaseId?: string
  targetSheetId?: string
  targetRecordId?: string
}

/** Config shape for send_webhook */
export interface SendWebhookConfig {
  url: string
  method?: string
  headers?: Record<string, string>
  body?: unknown
  /** Optional HMAC-SHA256 signing secret (X-Webhook-Signature header). */
  secret?: string
}

/** Opt-in per action. Defaults apply when collecting, never when serializing a rule. */
export interface MergeRowsConfig {
  viewId: string
  quietSeconds?: number
  maxWaitSeconds?: number
}

/** Config shape for send_notification */
export type SendNotificationConfig = {
  userIds: string[]
} & (
  | { mergeRows?: never; message: string }
  | { mergeRows: MergeRowsConfig; title?: string; message?: string }
)

/** Config shape for send_email */
export interface SendEmailConfig {
  recipients: string[]
  subjectTemplate: string
  bodyTemplate: string
}

/** Config shape for send_dingtalk_group_message */
export type SendDingTalkGroupMessageConfig = {
  destinationId?: string
  destinationIds?: string[]
  destinationIdFieldPath?: string
  destinationIdFieldPaths?: string[]
  internalViewId?: string
} & (
  | { mergeRows?: never; titleTemplate: string; bodyTemplate: string; publicFormViewId?: string }
  | { mergeRows: MergeRowsConfig; titleTemplate?: string; bodyTemplate?: string; publicFormViewId?: never }
)

/** Config shape for send_dingtalk_person_message */
export type SendDingTalkPersonMessageConfig = {
  userIds?: string[]
  memberGroupIds?: string[]
  userIdFieldPath?: string
  userIdFieldPaths?: string[]
  memberGroupIdFieldPath?: string
  memberGroupIdFieldPaths?: string[]
  internalViewId?: string
} & (
  | { mergeRows?: never; titleTemplate: string; bodyTemplate: string; publicFormViewId?: string }
  | { mergeRows: MergeRowsConfig; titleTemplate?: string; bodyTemplate?: string; publicFormViewId?: never }
)

/** Config shape for lock_record */
export interface LockRecordConfig {
  locked: boolean
  /**
   * Phase C2 cross-base LOCK opt-in. Locking a record in ANOTHER base is a denial-of-edit on foreign
   * data — a governance surface gated by the SAME primitive as a cross-base write (`base:write` on the
   * target base, NOT base:admin; lock is an edit-class affordance). When `targetBaseId` is set and ≠ the
   * trigger base, FULL explicit addressing (`targetSheetId` + `targetRecordId`) is required and the lock
   * verifies claim == truth (the target record actually lives in `targetSheetId ∈ targetBaseId`) +
   * trigger-actor base-write. All three absent = same-base trigger-record lock (unchanged, back-compat).
   */
  targetBaseId?: string
  targetSheetId?: string
  targetRecordId?: string
}

/**
 * Config shape for wait_for_callback (A6-2 suspend/resume).
 *
 * v1 has NO required params — reaching this action in an opted-in
 * (`execution_mode='workflow_job_v1'`) rule suspends the execution. v1 has NO external
 * emitter: the resume token is persisted on the suspension row and surfaced (admin-detail-only,
 * via the C1 suspend descriptor) as the way an admin obtains it to resume. `reason` is fixed to
 * `external_event` in v1 (delay/manual_task are red-lined out — see design doc).
 */
export interface WaitForCallbackConfig {
  reason?: 'external_event'
}

/** One ungrouped batch push. The server pins the selected workflow on save. */
export interface MergeApprovalRowsConfig extends Omit<MergeRowsConfig, 'viewId'> {
  templateId: string
}

export interface MergedStartApprovalConfig {
  mergeRows: MergeApprovalRowsConfig
  batchApprovalPin?: string
}

export type StartApprovalConfig = RecordStartApprovalConfig | MergedStartApprovalConfig

/** Ordinary per-record approval bridge, with an optional writeback on completion. */
export interface RecordStartApprovalConfig {
  mergeRows?: never
  templateId: string
  formDataMapping: Record<string, string>
  requester?: {
    mode?: 'trigger_actor' | 'rule_creator'
  }
  /**
   * W7-1 approval-result backwrite (optional). RUNTIME VALIDATION IS THE SOURCE OF TRUTH
   * (validateStartApprovalConfig in automation-service.ts); this shape only documents the keys the
   * validator accepts so callers get editor help instead of guessing.
   *
   * #5742 `outcomeValues`: an optional declared outcome → written-value mapping for `statusField`.
   * Absent / empty ⇒ the RAW outcome string is written (unchanged pre-#5742 behaviour); present ⇒ the
   * mapped non-empty value is written, which is what lets a Chinese single-select keep 已通过/已拒绝
   * instead of growing options literally named 'approved'/'rejected'. It applies to `statusField` ONLY, so
   * the validator rejects a non-empty `outcomeValues` when no `statusField` is mapped (dead config).
   * `onNonApproved`, by contrast, gates the WHOLE backwrite (approver/completedAt included), so it is
   * meaningful without a `statusField`.
   */
  resultWriteback?: {
    statusField?: string
    approverField?: string
    completedAtField?: string
    onNonApproved?: boolean
    outcomeValues?: {
      approved?: string
      rejected?: string
      revoked?: string
      cancelled?: string
    }
    // T3-5 cross-base target: a literal triple (all three required when any is set).
    targetBaseId?: string
    targetSheetId?: string
    targetRecordId?: string
  }
}

/**
 * Config shape for parallel_branch (A6-3-4 / W3-1 join-all runtime).
 *
 * v1 is fan-out + join-all only: all branches run, the parent job settles after
 * every branch is terminal, and join_any/cancellation/branch-local waits stay
 * out of scope.
 */
export interface ParallelBranchConfig {
  joinMode: 'all'
  branches: Array<{
    key: string
    label?: string
    actions: AutomationAction[]
  }>
}

export interface AutomationAction {
  type: AutomationActionType
  config: Record<string, unknown>
}

// MO-S2b E11 closed world: the known writes of bound json columns that sit outside their row's writer closure
// (tests/org-isolation/json-writer-sites.ts), one entry per write: `row | file | enclosing function | id`, the id taken
// from the write's own text (`~n` for identical writes in one function). Final review (2026-12-20): the list used to
// hold one entry per function (279 entries), so a further write beside a listed one went unseen; it now holds every
// write — 323 across the same 279 functions (27 with several writes) and 118 rows. Earlier counts, per function:
// attack round 4 (2026-12-16 report, 2026-12-17 count): 272 functions across 118 rows; 274 across 118 rows after main 89fa743e4, whose #7313 added the
// elearning assignment-results snapshot (meta_fields.property in `provision`, meta_records.data in `writeRows`).
// Attack round 5 (2026-12-19) widened the scan to plugins/, spliced SETs and cast Kysely table names: 278 across
// 117 rows (the attacked rows bound instead; three earlier false positives from `{…} as never` gone).
// Main 1ba6292c4 (eeb876782, batch workflow links; its row is type-bound) added `saveWorkflowLinks`: 279 across 118 rows.
// A reference field added in one of these writers does not change the row's pinned digest, so these rows' `refs` rest on
// review, not on the guard — this list says exactly where.
//
// The guard compares this list with what it finds, both ways: a new write outside its row's binding turns it red — also a
// second write in a function already listed (bind it in persisted-references.ts and re-read the row's refs, or — when it
// cannot be bound yet — add it here with the row owner's agreement); a write that changed gets a new id, and one that
// was bound, renamed or removed must leave the list, so it only shrinks.
// Closing it is MO-H0 work (owner of the scans) with each row's owner slice.
//
// MO-H0 E11 (2026-12-25) bound 238 of the 323 writes; 85 writes on 39 rows stay, and UNBOUND_REASONS says why, row by
// row. The rule: a write is bound through the smallest declaration that holds it (a top-level function or const, or a
// `Class.method`) when that declaration is at most 200 lines AND its closure alone at most 250 declarations, or when a
// row already names it as a writer (a change there turns the guard red anyway). Where the write only stores what its
// caller built, the builders within the same limits are bound with it. The rest stay: the digest would move with
// unrelated changes (route tables, dispatchers, large services), or there is no declaration to bind (anonymous route
// handlers, functions nested in one). Line and declaration counts in the reasons are those of that day. A row's owner
// slice (`owner` in persisted-references.ts) confirms its reason.
export const UNBOUND_JSON_WRITERS: readonly string[] = [
  "approval_assignments.metadata | packages/core-backend/src/services/ApprovalProductService.ts | ApprovalProductService.dispatchAction | 2d8de8b0",
  "approval_assignments.metadata | packages/core-backend/src/services/ApprovalProductService.ts | ApprovalProductService.dispatchAction | 7abedd53",
  "approval_assignments.metadata | packages/core-backend/src/services/ApprovalProductService.ts | ApprovalProductService.dispatchAction | 90d7d7de",
  "approval_assignments.metadata | packages/core-backend/src/services/ApprovalProductService.ts | ApprovalProductService.dispatchAction | a793cbd0",
  "approval_published_definitions.runtime_graph | packages/core-backend/src/services/ApprovalProductService.ts | ApprovalProductService.publishTemplate | aa6d4298",
  "approval_records.metadata | packages/core-backend/src/routes/approvals.ts | approvalsRouter | 5f3ce18f",
  "approval_records.metadata | packages/core-backend/src/routes/approvals.ts | approvalsRouter | 668ab033",
  "approval_records.metadata | packages/core-backend/src/routes/approvals.ts | approvalsRouter | c488a72a",
  "approval_records.metadata | packages/core-backend/src/services/ApprovalBridgeService.ts | ApprovalBridgeService.dispatchAction | 59cc4372",
  "approval_records.metadata | plugins/plugin-attendance/index.cjs | activate | 156084dd",
  "approval_records.metadata | plugins/plugin-attendance/index.cjs | activate.executeRequestDecisionInTransaction | 9c306a99",
  "approval_records.metadata | plugins/plugin-attendance/index.cjs | activate.executeShiftSwapConsent | 4fdaad78",
  "authorization_operation_audit.impact | packages/core-backend/src/admin/authorization-exception-compat.ts | writeLegacyAuthorizationException | ea93ac3f",
  "authorization_operation_audit.impact | packages/core-backend/src/admin/authorization-operation-service.ts | commitAuthorizationOperationWithinDeadline | a7dd9f93",
  "authorization_operation_receipts.action | packages/core-backend/src/admin/authorization-exception-compat.ts | writeLegacyAuthorizationException | 6e3fa73e",
  "authorization_operation_receipts.action | packages/core-backend/src/admin/authorization-operation-service.ts | commitAuthorizationOperationWithinDeadline | d7e78c66",
  "authorization_operation_receipts.receipt | packages/core-backend/src/admin/authorization-exception-compat.ts | writeLegacyAuthorizationException | 6e3fa73e",
  "authorization_operation_receipts.receipt | packages/core-backend/src/admin/authorization-operation-service.ts | commitAuthorizationOperationWithinDeadline | d7e78c66",
  "automation_rules.action_config | packages/core-backend/src/multitable/automation-service.ts | AutomationService.createRule | 309e2e36",
  "automation_rules.action_config | packages/core-backend/src/multitable/automation-service.ts | AutomationService.updateRuleOnce | cb2e678c",
  "automation_rules.actions | packages/core-backend/src/multitable/automation-service.ts | AutomationService.createRule | 309e2e36",
  "automation_rules.actions | packages/core-backend/src/multitable/automation-service.ts | AutomationService.updateRuleOnce | cb2e678c",
  "automation_rules.conditions | packages/core-backend/src/multitable/automation-service.ts | AutomationService.createRule | 309e2e36",
  "automation_rules.conditions | packages/core-backend/src/multitable/automation-service.ts | AutomationService.updateRuleOnce | cb2e678c",
  "automation_rules.trigger_config | packages/core-backend/src/multitable/automation-service.ts | AutomationService.createRule | 309e2e36",
  "automation_rules.trigger_config | packages/core-backend/src/multitable/automation-service.ts | AutomationService.updateRuleOnce | cb2e678c",
  "bpmn_user_tasks.form_data | packages/core-backend/src/routes/workflow.ts | <module> | 362e9ca5",
  "business_assistant_shared_view_drafts.definition | packages/core-backend/src/multitable/business-assistant-shared-view.ts | commitSharedView | be45810b",
  "cell_versions.value | packages/core-backend/src/routes/spreadsheets.ts | spreadsheetsRouter | 78636d14",
  "cells.value | packages/core-backend/src/routes/spreadsheets.ts | spreadsheetsRouter | 4f7e9586",
  "cells.value | packages/core-backend/src/routes/spreadsheets.ts | spreadsheetsRouter | 8909643a",
  "elearning_assignments.target_snapshot | packages/core-backend/src/services/elearning-training-plan-assignment.ts | assignElearningTrainingPlan | 84eaf278",
  "elearning_question_revisions.answer_key | packages/core-backend/src/services/elearning-course-publish.ts | publishElearningCourse | 86bea9e8",
  "elearning_question_revisions.options | packages/core-backend/src/services/elearning-course-publish.ts | publishElearningCourse | 86bea9e8",
  "elearning_training_plan_assignments.target_snapshot | packages/core-backend/src/services/elearning-training-plan-assignment.ts | assignElearningTrainingPlan | 0fdaeb38",
  "meta_fields.property | packages/core-backend/src/multitable/field-retype-convert-execute.ts | undoFieldRetypeConvert | c94113ef",
  "meta_fields.property | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | e3e93105",
  "meta_fields.property | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | ee8cd377",
  "meta_records.data | packages/core-backend/src/multitable/automation-executor.ts | AutomationExecutor.executeCreateRecord | 44acacb1",
  "meta_records.data | packages/core-backend/src/multitable/automation-executor.ts | AutomationExecutor.executeUpdateRecord | 54c3a9b1",
  "meta_records.data | packages/core-backend/src/multitable/automation-executor.ts | AutomationExecutor.executeWriteApprovalFormValuesUpdateAction | 54c3a9b1",
  "meta_records.data | packages/core-backend/src/multitable/exact-anchor-recovery-execute.ts | applyExactAnchorRecoveryAttempt | 59a38871",
  "meta_records.data | packages/core-backend/src/multitable/field-retype-convert-execute.ts | undoFieldRetypeConvert | 9ade95c1",
  "meta_records.data | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 34836789",
  "meta_records.data | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 34836789~2",
  "meta_records.data | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | ec6bad07",
  "meta_records_trash.data | packages/core-backend/src/multitable/exact-anchor-recovery-execute.ts | applyExactAnchorRecoveryAttempt | 3273b15d",
  "meta_sheets.conditional_read_rules | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 5b80d4fa",
  "meta_views.config | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 09de10cb",
  "meta_views.config | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 7aeae279",
  "meta_views.config | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 7aeae279~2",
  "meta_views.config | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | bac53579",
  "meta_views.config | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | bac53579~2",
  "meta_views.config | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | d2ea7ebd",
  "meta_views.filter_info | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 09de10cb",
  "meta_views.filter_info | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 7aeae279",
  "meta_views.filter_info | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 7aeae279~2",
  "meta_views.filter_info | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | d2ea7ebd",
  "meta_views.group_info | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 09de10cb",
  "meta_views.group_info | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 7aeae279",
  "meta_views.group_info | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 7aeae279~2",
  "meta_views.group_info | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | d2ea7ebd",
  "meta_views.hidden_field_ids | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 09de10cb",
  "meta_views.hidden_field_ids | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 7aeae279",
  "meta_views.hidden_field_ids | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 7aeae279~2",
  "meta_views.hidden_field_ids | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | d2ea7ebd",
  "meta_views.sort_info | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 09de10cb",
  "meta_views.sort_info | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 7aeae279",
  "meta_views.sort_info | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | 7aeae279~2",
  "meta_views.sort_info | packages/core-backend/src/routes/univer-meta.ts | univerMetaRouter | d2ea7ebd",
  "multitable_batch_push_groups.handler_results | packages/core-backend/src/routes/multitable-batch-push.ts | createMultitableBatchPushRoutes.authorize | 2c722149",
  "multitable_batch_push_groups.handler_results | packages/core-backend/src/routes/multitable-batch-push.ts | createMultitableBatchPushRoutes.authorize | 5e66cabb",
  "multitable_batch_push_groups.records | packages/core-backend/src/routes/multitable-batch-push.ts | createMultitableBatchPushRoutes | d7b366ff",
  "multitable_batch_push_groups.result_fields | packages/core-backend/src/routes/multitable-batch-push.ts | createMultitableBatchPushRoutes.authorize | 2c722149",
  "multitable_batch_result_configs.fields | packages/core-backend/src/routes/multitable-batch-push.ts | createMultitableBatchPushRoutes | 3d9caad5",
  "multitable_batch_result_configs.handler_results | packages/core-backend/src/routes/multitable-batch-push.ts | createMultitableBatchPushRoutes | 3d9caad5",
  "multitable_batch_result_configs.workflow | packages/core-backend/src/routes/multitable-batch-push.ts | createMultitableBatchPushRoutes | 3d9caad5",
  "operation_audit_logs.meta | packages/core-backend/src/routes/automation.ts | createAutomationRoutes | e943b52d",
  "operation_audit_logs.metadata | packages/core-backend/src/routes/automation.ts | createAutomationRoutes | e943b52d",
  "plm_filter_team_presets.state | packages/core-backend/src/routes/plm-workbench.ts | <module> | 45ae9d13",
  "plm_filter_team_presets.state | packages/core-backend/src/routes/plm-workbench.ts | <module> | e8c452e7",
  "plm_workbench_team_views.state | packages/core-backend/src/routes/plm-workbench.ts | <module> | 43d7fbe3",
  "plm_workbench_team_views.state | packages/core-backend/src/routes/plm-workbench.ts | upsertView | 98c8c552",
  "user_external_identities.profile | packages/core-backend/src/directory/directory-sync.ts | applyDirectoryAccountBindInTransaction | 28d23009",
  "workflow_hub_team_views.state | packages/core-backend/src/routes/workflow-designer.ts | <module> | a5d7e05d",
]

/** Why each row above stays unbound (see the header); the guard requires one per row, naming its functions. */
const UNIVER_META = 'univerMetaRouter: 14966 lines (the sheet / view / field route table), over 200.'
const AUTHORIZATION = 'writeLegacyAuthorizationException: 54 lines, closure 326 declarations; commitAuthorizationOperationWithinDeadline: 116 lines, closure 401. Both closures are over 250.'
const AUTOMATION_RULE = 'AutomationService.createRule: 246 lines (closure 635); AutomationService.updateRuleOnce: 592 lines. Both over 200.'
const SPREADSHEETS = 'spreadsheetsRouter: 534 lines (route table), over 200.'
const TRAINING_PLAN = 'assignElearningTrainingPlan: 265 lines, over 200.'
const COURSE_PUBLISH = 'publishElearningCourse: 373 lines, over 200.'
const BATCH_AUTHORIZE = 'createMultitableBatchPushRoutes.authorize: a 35-line callback nested in the route table createMultitableBatchPushRoutes (737 lines); not a bindable declaration, and its closure alone is 538 declarations.'
const BATCH_ROUTES = 'createMultitableBatchPushRoutes: 737 lines (route table), over 200.'
const AUTOMATION_ROUTES = 'createAutomationRoutes: 1063 lines (route table), over 200.'
export const UNBOUND_REASONS: Readonly<Record<string, string>> = {
  'approval_assignments.metadata': 'ApprovalProductService.dispatchAction: 2226 lines (the action dispatcher), over 200.',
  'approval_published_definitions.runtime_graph': 'ApprovalProductService.publishTemplate: 173 lines, but its closure holds 363 declarations, over 250.',
  'approval_records.metadata': 'approvalsRouter: 3640 lines (route table); ApprovalBridgeService.dispatchAction: 152 lines, closure 458 declarations; activate (the attendance plugin, 28141 lines) holds executeRequestCancel (221 lines), activate.executeRequestDecisionInTransaction (856) and activate.executeShiftSwapConsent (104): nested functions, not bindable declarations.',
  'authorization_operation_audit.impact': AUTHORIZATION,
  'authorization_operation_receipts.action': AUTHORIZATION,
  'authorization_operation_receipts.receipt': AUTHORIZATION,
  'automation_rules.action_config': AUTOMATION_RULE,
  'automation_rules.actions': AUTOMATION_RULE,
  'automation_rules.conditions': AUTOMATION_RULE,
  'automation_rules.trigger_config': AUTOMATION_RULE,
  'bpmn_user_tasks.form_data': '<module>: an anonymous 34-line route handler in routes/workflow.ts, no declaration to bind.',
  'business_assistant_shared_view_drafts.definition': 'commitSharedView: 50 lines, closure 315 declarations, over 250 (the write only clears the column, definition = NULL).',
  'cell_versions.value': SPREADSHEETS,
  'cells.value': SPREADSHEETS,
  'elearning_assignments.target_snapshot': TRAINING_PLAN,
  'elearning_question_revisions.answer_key': COURSE_PUBLISH,
  'elearning_question_revisions.options': COURSE_PUBLISH,
  'elearning_training_plan_assignments.target_snapshot': TRAINING_PLAN,
  'meta_fields.property': `${UNIVER_META} undoFieldRetypeConvert: 239 lines, over 200.`,
  'meta_records.data': `${UNIVER_META} AutomationExecutor.executeUpdateRecord: 220 lines; AutomationExecutor.executeWriteApprovalFormValuesUpdateAction: 276; applyExactAnchorRecoveryAttempt: 873; undoFieldRetypeConvert: 239; all over 200. AutomationExecutor.executeCreateRecord: 116 lines, closure 322 declarations, over 250.`,
  'meta_records_trash.data': 'applyExactAnchorRecoveryAttempt: 873 lines, over 200.',
  'meta_sheets.conditional_read_rules': UNIVER_META,
  'meta_views.config': UNIVER_META,
  'meta_views.filter_info': UNIVER_META,
  'meta_views.group_info': UNIVER_META,
  'meta_views.hidden_field_ids': UNIVER_META,
  'meta_views.sort_info': UNIVER_META,
  'multitable_batch_push_groups.handler_results': BATCH_AUTHORIZE,
  'multitable_batch_push_groups.records': BATCH_ROUTES,
  'multitable_batch_push_groups.result_fields': BATCH_AUTHORIZE,
  'multitable_batch_result_configs.fields': BATCH_ROUTES,
  'multitable_batch_result_configs.handler_results': BATCH_ROUTES,
  'multitable_batch_result_configs.workflow': BATCH_ROUTES,
  'operation_audit_logs.meta': AUTOMATION_ROUTES,
  'operation_audit_logs.metadata': AUTOMATION_ROUTES,
  'plm_filter_team_presets.state': '<module>: two anonymous route handlers in routes/plm-workbench.ts (68 and 97 lines), no declaration to bind.',
  'plm_workbench_team_views.state': '<module>: an anonymous 104-line route handler in routes/plm-workbench.ts; upsertView: a 36-line function nested in another such handler (126 lines). Neither has a declaration to bind.',
  'user_external_identities.profile': 'applyDirectoryAccountBindInTransaction: 251 lines, over 200.',
  'workflow_hub_team_views.state': '<module>: an anonymous 55-line route handler in routes/workflow-designer.ts, no declaration to bind.',
}

// The plan lets a write stay unbound only once the row's owner slice has accepted the reason. None has started, so none
// has: 'pending' until that slice accepts the rows (or binds them). The seal slice (MO-S3) must find none pending.
export const UNBOUND_OWNER_ACCEPTANCE: Readonly<Record<string, 'pending' | `accepted: ${string}`>> = {
  'MO-G2a': 'pending',
  'MO-H1': 'pending',
  'MO-H12': 'pending',
  'MO-H13': 'pending',
  'MO-H2': 'pending',
  'MO-H4': 'pending',
  'MO-H5': 'pending',
  'MO-H6a': 'pending',
  'MO-H7a': 'pending',
  'MO-H8c': 'pending',
  'existing': 'pending',
}

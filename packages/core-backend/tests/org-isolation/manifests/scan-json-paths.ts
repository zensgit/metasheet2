/**
 * MO-H0: what each JSON path of a scanned persisted reference points at (one entry per `json:` / `json-open:` row of
 * persisted-references.ts; the generator refuses a row without one, and a path of `refs` without one). Paths are
 * PostgreSQL jsonpath; `<...>` segments of the row's `refs` (keys chosen at run time) are written as `.*`.
 *
 * Kinds: `user` is a live capability (assignee, recipient, subscriber, grant subject): a value that is a person outside
 * the row's organization is a violation. `actor` is a historical signature (who did it then): listed, never a violation
 * (ADR v5 A.3). `any` / `anyHistory` are values whose kind the path does not say (form values, open payloads): every
 * object id is compared, and persons as `user` / `actor`. Any other kind names the table the value identifies.
 * `none` says why the row has nothing that can cross organizations.
 */
export type JsonKind =
  | 'user' | 'actor' | 'any' | 'anyHistory' | 'org'
  | 'sheet' | 'base' | 'record' | 'field' | 'view' | 'group' | 'department' | 'destination' | 'template'
  | 'templateVersion' | 'publishedDefinition' | 'instance' | 'integration' | 'account' | 'pipeline'
  | 'externalSystem' | 'dataSource' | 'pipelineRun' | 'readSourceConfig' | 'yidaConnection' | 'job' | 'transfer' | 'task'
  | 'taskList' | 'taskGroup' | 'exportJob' | 'exam' | 'question' | 'questionRevision' | 'changePlan'
  | 'refreshHold' | 'continuation' | 'scopeTemplate' | 'loginGrant' | 'identity' | 'evidence' | 'attachment'
  | 'file' | 'comment' | 'approvalComment' | 'chart' | 'historyGrant' | 'projectHandle'
  | 'assignment' | 'assignmentMember' | 'courseVersion' | 'learningSession' | 'adminScope' | 'connectionShare' | 'role'
  // A key that joins a role and a person, `JSON.stringify([role, person])`: the person is its second string.
  | 'pairUser'

/** `[path, kind]`; `none` and `open` are whole-row declarations. `skip` names a `refs` path (in normalized form) that
 *  is deliberately not compared, and why. */
export type JsonScanDecl =
  | { paths: ReadonlyArray<readonly [string, JsonKind]>; skip?: Readonly<Record<string, string>> }
  | { open: 'any' | 'anyHistory' }
  | { none: string }

const approvalGraph: ReadonlyArray<readonly [string, JsonKind]> = [
  // ApprovalAssigneeType is 'user' | 'role': a role node's assigneeIds are role ids.
  ['$.nodes[*].config ? (!(exists(@.assigneeType)) || @.assigneeType != "role").assigneeIds[*]', 'user'],
  ['$.nodes[*].config ? (@.assigneeType == "role").assigneeIds[*]', 'role'],
  ['$.nodes[*].config.assigneeSources[*].userIds[*]', 'user'],
  ['$.nodes[*].config.assigneeSources[*].groupIds[*]', 'group'],
  ['$.nodes[*].config.assigneeSources[*].roleIds[*]', 'role'],
  ['$.nodes[*].config.assigneeSources[*].scope.userIds[*]', 'user'],
  ['$.nodes[*].config.assigneeSources[*].scope.roleIds[*]', 'role'],
  ['$.nodes[*].config.emptyAssigneeFallback.userIds[*]', 'user'],
  ['$.nodes[*].config.emptyAssigneeFallback.roleIds[*]', 'role'],
  ['$.nodes[*].config.timeout.transferToUserId', 'user'],
  // CC targets are users, roles or member groups by targetType.
  ['$.nodes[*].config.targetIds[*]', 'any'],
]

const fieldProperty: ReadonlyArray<readonly [string, JsonKind]> = [
  ['$.foreignSheetId', 'sheet'], ['$.foreignDatasheetId', 'sheet'], ['$.datasheetId', 'sheet'], ['$.foreignBaseId', 'base'],
  ['$.linkFieldId', 'field'], ['$.relatedLinkFieldId', 'field'], ['$.linkedFieldId', 'field'], ['$.sourceFieldId', 'field'],
  // Every spelling the readers of a field take (relationReferences, src/multitable/relation-field-references.ts).
  ['$.targetFieldId', 'field'], ['$.lookUpTargetFieldId', 'field'], ['$.lookupTargetFieldId', 'field'], ['$.lookupFieldId', 'field'],
  ['$.mirrorFieldId', 'field'], ['$.mirrorOf', 'field'], ['$.filters[*].fieldId', 'field'],
  ['$.conditions[*].fieldId', 'field'], ['$.filterConditions[*].fieldId', 'field'], ['$.visibilityRule.fieldId', 'field'],
  ['$.requiredWhen.fieldId', 'field'], ['$.aiShortcut.sourceFieldIds[*]', 'field'],
  ['$.restrictToMemberGroupIds[*]', 'group'], ['$.actionConfig.userIds[*]', 'user'], ['$.assistantAuthoringViewId', 'view'],
  // What a new record starts with: people in a person field, a literal in any other.
  ['$.defaultValue[*]', 'any'], ['$.defaultUserIds[*]', 'user'],
]

/** A formula is text: `v:V-04.expression` and, for the settings a conversion keeps, `v:V-04.expression-of-conversion` read the ids out of it. */
const formulaText: Readonly<Record<string, string>> = { '$.expression': 'field ids in the text of a formula, compared by v:V-04.expression and v:V-04.expression-of-conversion' }

const automationConfig = (root: string): ReadonlyArray<readonly [string, JsonKind]> => [
  [`${root}.targetSheetId`, 'sheet'], [`${root}.targetBaseId`, 'base'], [`${root}.targetRecordId`, 'record'],
  [`${root}.sheetId`, 'sheet'], [`${root}.userIds[*]`, 'user'], [`${root}.memberGroupIds[*]`, 'group'],
  [`${root}.destinationId`, 'destination'], [`${root}.destinationIds[*]`, 'destination'],
  [`${root}.templateId`, 'template'], [`${root}.mergeRows.viewId`, 'view'], [`${root}.mergeRows.templateId`, 'template'],
  // RunIntegrationJobConfig's pipeline job and the write-back's target fields (automation-actions.ts).
  [`${root}.job.pipelineId`, 'pipeline'], [`${root}.mappings[*].targetFieldId`, 'field'],
  [`${root}.sourceTemplateVersionId`, 'templateVersion'], [`${root}.binding.principalId`, 'user'],
  [`${root}.binding.tenantId`, 'org'], [`${root}.operation.configId`, 'readSourceConfig'],
  [`${root}.connection.systemId`, 'externalSystem'], [`${root}.connection.grantId`, 'connectionShare'],
  // A call-connection step maps input names to field ids, and field ids to the result columns written back.
  [`${root}.rowInput.columns.*`, 'field'], [`${root}.rowInput.writeBack.keyvalue().key`, 'field'],
]

/** Everything one action's config can name, wherever that config sits. */
const stepConfig = (root: string): ReadonlyArray<readonly [string, JsonKind]> => [
  ...automationConfig(root),
  [`${root}.resultWriteback.targetBaseId`, 'base'], [`${root}.resultWriteback.targetSheetId`, 'sheet'],
  [`${root}.resultWriteback.targetRecordId`, 'record'], [`${root}.resultWriteback.statusField`, 'field'],
  [`${root}.resultWriteback.approverField`, 'field'], [`${root}.resultWriteback.completedAtField`, 'field'],
  [`${root}.publicFormViewId`, 'view'], [`${root}.internalViewId`, 'view'],
  // What a rule writes, by the field it goes to: people in a person field, records in a link field, a literal in any other.
  [`${root}.fields.keyvalue().key`, 'field'], [`${root}.data.keyvalue().key`, 'field'], [`${root}.fields.**`, 'any'], [`${root}.data.**`, 'any'],
]

/**
 * A rule's action config, in the list or in the single-action pair. `condition_branch` and `parallel_branch` hold
 * actions in `branches[]`, `condition_branch` also in `defaultBranch`; a branch cannot hold another branch. A branch
 * action is read by the same paths as a top-level one, and `**` stays for the keys no path names: an `any` value is not
 * looked up among read source configs, grants or organizations, so it does not stand in for a typed path.
 */
const ruleActionConfig = (config: string): ReadonlyArray<readonly [string, JsonKind]> => [
  ...stepConfig(config),
  ...[`${config}.branches[*]`, `${config}.defaultBranch`].flatMap((branch): ReadonlyArray<readonly [string, JsonKind]> => [
    ...stepConfig(`${branch}.actions[*].config`), [`${branch}.actions[*].config.**`, 'any'],
  ]),
  [`${config}.branches[*].conditions.**.fieldId`, 'field'], [`${config}.branches[*].conditions.**`, 'any'],
]

const triggerEvent: ReadonlyArray<readonly [string, JsonKind]> = [
  ['$.sheetId', 'sheet'], ['$.recordId', 'record'], ['$.actorId', 'actor'], ['$.data.**', 'anyHistory'],
  ['$.approval.instanceId', 'instance'], ['$.approval.templateId', 'template'], ['$.task.assigneeUserId', 'actor'],
  ['$.requester.id', 'actor'],
]

const installedBatchWorkflow = (root: string): ReadonlyArray<readonly [string, JsonKind]> => [
  [`${root}.batchWorkflow.definitionId`, 'publishedDefinition'],
  [`${root}.batchWorkflow.workflow.templateId`, 'template'],
  [`${root}.batchWorkflow.handlerResults.definitionId`, 'publishedDefinition'],
]

const elearningLocal = 'ids local to the question revision, private table or attempt that holds them'
const attendance = 'an attendance request, owned by the attendance isolation plan'
const plmLists = 'ids of the legacy PLM workbench presets and views, closed in strict mode (MO-H13)'
const retypeRevision = 'a revision of the same sheet (retype history)'
const formField = 'a field of the approval form itself, not a row'
const sealedEnvelope = 'tokens, digests, budgets and a role id of the global catalog; no row id'
const workspaceHandle = 'a workspace handle inside the tenant, always paired with it; not a row'

export const SCAN_JSON_PATHS: Readonly<Record<string, JsonScanDecl>> = {
  'admin_login_grant_command_receipts.result': { paths: [['$.grants[*].grantId', 'loginGrant'], ['$.grants[*].userId', 'actor']] },
  'approval_assignments.metadata': { paths: [
    ['$.resolvedFrom.groupId', 'group'], ['$.delegatedFrom', 'actor'], ['$.samePersonTransfer.from', 'actor'], ['$.addedBy', 'actor'],
    ['$.reassignedFrom', 'actor'], ['$.handlerCancelledBy', 'actor'], ['$.aggregateCancelledBy', 'actor'],
    ['$.parallelCancelledBy', 'actor'],
  ], skip: {
    '$.resolvedFrom.fieldId': 'a field of the instance\'s own form, not an object',
    '$.previousAssignmentId': 'an assignment of the same instance',
  } },
  'approval_comments.mentions': { paths: [['$[*]', 'user']] },
  // Form values sit at any depth (a multi-person or attachment field is an array, a detail field rows of objects).
  'approval_form_drafts.data': { paths: [['$.**', 'any']] },
  'approval_form_field_revisions.after_value': { paths: [['$.**', 'anyHistory']] },
  'approval_form_field_revisions.before_value': { paths: [['$.**', 'anyHistory']] },
  'approval_instances.form_snapshot': { paths: [['$.**', 'anyHistory'], ['$.orgId', 'org'], ['$.userId', 'actor']] },
  'approval_instances.metadata': { paths: [
    ['$.designatedFallbackEligibility.userIds[*]', 'user'], ['$.designatedFallbackEligibility.roleIds[*]', 'role'], ['$.ticketId', 'record'], ['$.multitableBatchGroupId', 'any'],
    ['$.stockPreparationHandoffId', 'any'], ['$.stockPreparationFlowId', 'any'], ['$.projectId', 'projectHandle'],
    ['$.orgId', 'org'], ['$.userId', 'actor'], ['$.approvalFlow.steps[*].approverUserIds[*]', 'user'],
    ['$.approvalFlow.steps[*].approverRoleIds[*]', 'role'],
    ['$.cancelRoundDocumentId', 'instance'],
  ], skip: {
    '$.requestId': attendance,
    '$.approvalFlow.id': 'an attendance approval flow, owned by the attendance isolation plan',
  } },
  'approval_instances.requester_snapshot': { paths: [
    ['$.id', 'actor'], ['$.managerId', 'actor'], ['$.deptHeadId', 'actor'], ['$.managerChainIds[*]', 'actor'],
    ['$.deptHeadChainIds[*]', 'actor'], ['$.delegations.*', 'actor'], ['$.requesterChoices.*[*]', 'actor'],
    ['$.groupMemberIds.keyvalue().key', 'group'], ['$.groupMemberIds.*[*]', 'actor'], ['$.fieldDerivedAssigneeIds.*[*]', 'actor'],
  ], skip: { '$.directoryRoles[*]': 'role names reported by the directory, not rows' } },
  'approval_instances.subject_snapshot': {
    paths: [['$.templateId', 'template'], ['$.ticketId', 'record'], ['$.projectId', 'projectHandle'], ['$.orgId', 'org'], ['$.userId', 'actor']],
    skip: { '$.requestId': attendance },
  },
  'approval_metrics.node_breakdown': { paths: [['$[*].approverIds[*]', 'actor']] },
  'approval_published_definitions.runtime_graph': { paths: approvalGraph },
  'approval_records.metadata': { paths: [
    ['$.targetUserId', 'actor'], ['$.fromUserId', 'actor'], ['$.toUserId', 'actor'], ['$.removedUserId', 'actor'],
    ['$.addedUserIds[*]', 'actor'], ['$.addedBy', 'actor'], ['$.originalApprover.id', 'actor'],
    ['$.oldAssignees[*].assigneeId', 'actor'], ['$.newAssignees[*].assigneeId', 'actor'],
    ['$.handlerCancelledAssignees[*]', 'actor'], ['$.attachmentIds[*]', 'attachment'], ['$.commentId', 'approvalComment'],
    ['$.instanceId', 'instance'], ['$.cancelRoundDocumentId', 'instance'], ['$.actorId', 'actor'], ['$.targetId', 'anyHistory'],
    ['$.remindedBy', 'actor'], ['$.aggregateCancelledBy', 'actor'], ['$.parallelCancelledBy', 'actor'], ['$.cancelledAssignees[*]', 'actor'],
  ], skip: {
    '$.previousAssignmentId': 'an assignment of the same instance',
    '$.changedFieldIds[*]': 'fields of the instance\'s own form, not objects',
    '$.cardDeliveryId': 'a card delivery of the same instance',
  } },
  'approval_template_versions.approval_graph': { paths: approvalGraph },
  'approval_template_versions.form_schema': { paths: [
    ['$.fields[*].props.baseId', 'base'], ['$.fields[*].props.sheetId', 'sheet'],
    ['$.fields[*].defaultValue.**', 'any'], ['$.fields[*].columns[*].defaultValue.**', 'any'],
    ['$.fields[*].props.defaultUserIds[*]', 'user'], ['$.fields[*].columns[*].props.defaultUserIds[*]', 'user'],
    ['$.fields[*].props.defaultDepartmentIds[*]', 'department'],
  ] },
  'approval_templates.visibility_scope': { paths: [['$.ids[*]', 'any']] },
  'audit_logs.action_details': { open: 'anyHistory' },
  'audit_logs_archive.action_details': { open: 'anyHistory' },
  'authorization_operation_audit.impact': { paths: [['$.scopeCleanup[*].id', 'any'], ['$.sourceChanges[*].id', 'any']] },
  'authorization_operation_receipts.action': { paths: [['$.targetUserId', 'actor'], ['$.action.templateId', 'scopeTemplate']],
    skip: { '$.action.roleId': 'the role an operation gave or took: history of the person it names' } },
  'authorization_operation_receipts.receipt': { paths: [
    ['$.targetUserId', 'actor'], ['$.action.templateId', 'scopeTemplate'], ['$.impact.scopeCleanup[*].id', 'any'],
  ] },
  'automation_rules.action_config': {
    paths: ruleActionConfig('$'),
    skip: { '$.operation.workspaceId': workspaceHandle, '$.recordLinkFieldId': formField },
  },
  'automation_rules.actions': {
    paths: ruleActionConfig('$[*].config'),
    skip: { '$[*].config.operation.workspaceId': workspaceHandle, '$[*].config.recordLinkFieldId': formField },
  },
  'automation_rules.conditions': { paths: [['$.**.fieldId', 'field'], ['$[*].value', 'any'], ['$.**.value', 'any'], ['$.**.value[*]', 'any']] },
  'automation_rules.trigger_config': { paths: [
    ['$.fieldId', 'field'], ['$.dateFieldId', 'field'], ['$.templateId', 'template'], ['$.job.pipelineId', 'pipeline'],
    ['$.binding.principalId', 'user'], ['$.binding.tenantId', 'org'], ['$.value', 'any'], ['$.value[*]', 'any'],
  ] },
  'bpmn_user_tasks.candidate_groups': { paths: [['$[*]', 'group']] },
  'bpmn_user_tasks.candidate_users': { paths: [['$[*]', 'user']] },
  'business_assistant_empty_table_drafts.definition': { paths: [['$.baseId', 'base']] },
  'business_assistant_follow_up_drafts.definition': { paths: [
    ['$.baseId', 'base'], ['$.source.sheetId', 'sheet'], ['$.source.viewId', 'view'], ['$.selection[*].id', 'record'],
  ] },
  'business_assistant_follow_up_tables.disclosure': { paths: [
    ['$.fieldIds[*]', 'field'], ['$.fieldIdentities[*][0]', 'field'], ['$.recordIdentities[*][0]', 'record'],
    ['$.targetFieldIdentities.keyvalue().key', 'field'], ['$.personalActorId', 'user'],
  ] },
  'business_assistant_follow_up_tables.field_ids': { paths: [['$.*', 'field']] },
  'business_assistant_follow_up_tables.source': { paths: [['$.sheetId', 'sheet'], ['$.viewId', 'view']] },
  'business_assistant_shared_view_drafts.definition': { paths: [['$.source.sheetId', 'sheet'], ['$.source.viewId', 'view']] },
  'data_source_query_logs.parameters': { open: 'anyHistory' },
  'dead_letter_events.event_data': { open: 'anyHistory' },
  'dead_letter_queue.payload': { open: 'anyHistory' },
  'directory_handovers.before_state': { paths: [
    ['$.accounts[*].id', 'account'], ['$.accounts[*].integration_id', 'integration'], ['$.integrations[*].id', 'integration'],
    ['$.departments[*].id', 'department'], ['$.links[*].local_user_id', 'actor'], ['$.links[*].directory_account_id', 'account'],
    ['$.departmentBindings[*].local_department_id', 'any'], ['$.departmentBindings[*].remote_department_id', 'department'],
    ['$.memberships[*].directory_account_id', 'account'],
  ] },
  'directory_integrations.config': {
    paths: [['$.identityVerification.checkedBy', 'actor'], ['$.memberGroupDefaultRoleIds[*]', 'role']],
  },
  'directory_member_contacts.phone_rule': { paths: [['$.viewers[*].id', 'user']] },
  // Role selectors name roles of the global catalog; departments and the confirmed people are an organization's.
  'directory_phone_policies.group_bindings': { paths: [
    ['$.source', 'integration'], ['$.keyvalue() ? (@.key != "source").key', 'pairUser'],
  ] },
  'directory_phone_policies.group_rules': { paths: [
    ['$[*].owner ? (@.kind == "department").id', 'department'], ['$[*].owner.members[*]', 'user'],
    ['$[*].viewers[*] ? (@.kind == "department").id', 'department'], ['$[*].viewers[*].members[*]', 'user'],
  ] },
  'directory_sync_runs.meta': { paths: [['$.transferId', 'transfer']] },
  // What one run did: history, so the people are `actor` (a deprovisioned one has left the organization).
  'directory_sync_runs.stats': { paths: [
    ['$.deprovisionAffected[*].directoryAccountId', 'account'], ['$.deprovisionAffected[*].localUserId', 'actor'],
    ['$.deprovisionManualReviewPending[*].directoryAccountId', 'account'], ['$.deprovisionManualReviewPending[*].localUserId', 'actor'],
    ['$.deprovisionManualReviewPending[*].orgId', 'org'],
  ] },
  'directory_template_center_versions.snapshot': { open: 'any' },
  'directory_template_centers.import_history': { open: 'anyHistory' },
  'directory_template_centers.import_presets': { open: 'any' },
  'directory_template_centers.team_templates': { open: 'any' },
  'elearning_assignments.target_snapshot': { paths: [
    ['$[*] ? (@.subjectType == "department").subjectRef', 'department'],
    ['$[*] ? (@.subjectType == "user").subjectRef', 'user'],
  ] },
  'elearning_exam_attempts.answers': { none: elearningLocal },
  'elearning_exam_attempts.paper_snapshot': { paths: [
    ['$.examId', 'exam'], ['$.questions[*].questionRevisionId', 'questionRevision'], ['$.questions[*].questionId', 'question'],
  ], skip: { '$.questions[*].options[*].id': elearningLocal } },
  'elearning_export_jobs.query_snapshot': { paths: [['$.departmentId', 'department']] },
  'elearning_export_jobs.scope_snapshot': { paths: [
    ['$.departmentId', 'department'], ['$.scopes[*].departmentId', 'department'], ['$.scopes[*].scopeId', 'adminScope'],
  ] },
  'elearning_grading_records.details': {
    paths: [['$.questions[*].questionRevisionId', 'questionRevision']],
    skip: { '$.questions[*].selected[*]': elearningLocal },
  },
  'elearning_jobs.payload': { paths: [['$.exportJobId', 'exportJob']] },
  'elearning_notification_deliveries.payload': { paths: [
    ['$.assignmentId', 'assignment'], ['$.assignmentMemberId', 'assignmentMember'], ['$.courseVersionId', 'courseVersion'],
  ] },
  'elearning_practice_answers.selected_option_ids': { none: elearningLocal },
  'elearning_private_grade_rows.cells': { none: elearningLocal },
  'elearning_private_grade_tables.columns': { none: elearningLocal },
  'elearning_question_revisions.answer_key': { none: elearningLocal },
  'elearning_question_revisions.options': { none: elearningLocal },
  'elearning_training_plan_assignments.target_snapshot': { paths: [
    ['$[*] ? (@.subjectType == "department").subjectRef', 'department'],
    ['$[*] ? (@.subjectType == "user").subjectRef', 'user'],
  ] },
  'elearning_watch_challenge_requests.result': { paths: [['$.sessionId', 'learningSession']] },
  'event_store.payload': { open: 'anyHistory' },
  'integration_dead_letters.source_payload': { open: 'anyHistory' },
  'integration_dead_letters.transformed_payload': { open: 'anyHistory' },
  'integration_external_systems.config': { paths: [
    ['$.dataSourceId', 'dataSource'], ['$.dataSourceOwnerId', 'user'], ['$.connectionOwnerId', 'actor'],
    ['$.objects.*.sheetId', 'sheet'], ['$.objects.*.viewId', 'view'], ['$.objects.*.baseId', 'base'],
    ['$.projectId', 'projectHandle'], ['$.objects.*.projectId', 'projectHandle'],
  ] },
  'integration_read_source_composition_configs.config': { paths: [['$.steps[*].readSourceConfigId', 'readSourceConfig']] },
  'integration_read_source_configs.config': { paths: [['$.systemId', 'externalSystem']] },
  'integration_runs.provenance_events': { open: 'anyHistory' },
  'integration_sealed_export_ingestion_sessions.export_request_envelope': { none: sealedEnvelope },
  'integration_sealed_export_stock_prep_runs.export_request_envelope': { none: sealedEnvelope },
  'integration_stock_prep_change_plan.absorbed_change_plan_ids': { paths: [['$[*]', 'changePlan']] },
  'integration_stock_prep_change_plan.continuation_ids': { paths: [['$[*]', 'continuation']] },
  'integration_stock_prep_change_plan.hold_ids': { paths: [['$[*]', 'refreshHold']] },
  'integration_stock_prep_change_plan.record_set': { paths: [
    ['$[*].recordId', 'record'], ['$[*].inContinuation', 'continuation'], ['$[*].fields.keyvalue().key', 'field'],
  ] },
  'integration_stock_prep_continuation.evidence_snapshot': { paths: [['$.holdId', 'refreshHold'], ['$.pairs[*].oldRecordId', 'record']] },
  'integration_stock_prep_refresh_execution.bom_review_receipts': { paths: [['$.*.recordId', 'record'], ['$.*.externalSystemId', 'externalSystem']] },
  'integration_stock_prep_refresh_execution.refresh_binding': { paths: [['$.continuations[*].id', 'continuation'], ['$.changePlanId', 'changePlan']] },
  'integration_stock_prep_refresh_execution_intent.entries': { paths: [['$[*].r', 'record']] },
  'integration_stock_prep_refresh_hold.detail': { paths: [['$.pairs[*].oldRecordId', 'record']] },
  'integration_stock_prep_refresh_hold.subject': { paths: [['$.continuationId', 'continuation']] },
  'integration_stock_prep_selected_reduction_receipt.allocations': { paths: [['$[*].recordId', 'record']] },
  'integration_stock_prep_selected_reduction_receipt.execution_proofs': { paths: [['$[*].recordId', 'record'], ['$[*].determinationId', 'any']] },
  'integration_stock_prep_sheet_repair_run.backup': { paths: [['$[*][0]', 'record']] },
  'integration_write_target_configs.config': { paths: [['$.systemId', 'externalSystem'], ['$.sandboxSystemId', 'externalSystem']] },
  'integration_yida_target_settings.definition': { paths: [
    ['$.connectionId', 'yidaConnection'], ['$.columns[*].fieldId', 'field'], ['$.viewId', 'view'],
  ] },
  'meta_automation_outbox.payload': { paths: [
    ...triggerEvent, ['$.approval.templateVersionId', 'templateVersion'], ['$.approval.publishedDefinitionId', 'publishedDefinition'],
    // An integration run event is stored as { event, route }: the route names the tenant, a pipeline run its pipeline
    // and its row in integration_runs; event.eventId and the action and project codes identify the event only.
    ['$.route.tenantId', 'org'], ['$.event.job.pipelineId', 'pipeline'],
    // Only a pipeline run's event carries a runId.
    ['$.event.runId', 'pipelineRun'],
  ] },
  'meta_comments.mentions': { paths: [['$[*]', 'user']] },
  'meta_config_revisions.after': { open: 'anyHistory' },
  'meta_config_revisions.before': { open: 'anyHistory' },
  'meta_field_retype_conversions.source_property': { paths: fieldProperty, skip: formulaText },
  'meta_field_retype_conversions.target_property': { paths: fieldProperty, skip: formulaText },
  'meta_field_value_tombstones.value': { paths: [['$.**', 'anyHistory']] },
  'meta_fields.property': { paths: fieldProperty, skip: formulaText },
  'meta_history_baselines.data': { paths: [['$.**', 'anyHistory']] },
  'meta_multitable_custom_templates.definition': { paths: installedBatchWorkflow('$.sheets[*]') },
  'meta_multitable_template_installs.response': { paths: [
    ['$.data.base.id', 'base'], ['$.data.sheets[*].id', 'sheet'], ['$.data.sheets[*].baseId', 'base'],
    ['$.data.fields[*].id', 'field'], ['$.data.fields[*].sheetId', 'sheet'], ['$.data.views[*].id', 'view'],
    ['$.data.views[*].sheetId', 'sheet'], ...installedBatchWorkflow('$.data.template.sheets[*]'),
    // A sheet copy's answer, kept in the same ledger.
    ['$.data.sheet.id', 'sheet'], ['$.data.sheet.baseId', 'base'], ['$.data.sheet.copiedFrom.sheetId', 'sheet'],
    ['$.data.summary.sourceSheetId', 'sheet'], ['$.data.summary.baseId', 'base'],
    ['$.data.summary.disclosures[*].fieldId', 'field'], ['$.data.summary.droppedViewFilterLeaves[*].viewId', 'view'],
  ] },
  'meta_record_revisions.patch': { paths: [['$.**', 'anyHistory']] },
  'meta_record_revisions.snapshot': { paths: [['$.**', 'anyHistory']] },
  'meta_records.data': { paths: [['$.**', 'any']] },
  'meta_records_trash.data': { paths: [['$.**', 'anyHistory']] },
  'meta_recovery_archive_derived_effects.link_invalidations': { paths: [
    ['$[*].sheetId', 'sheet'], ['$[*].fieldIds[*]', 'field'], ['$[*].recordIds[*]', 'record'],
  ] },
  'meta_sheet_section_revisions.tombstone': { open: 'anyHistory' },
  'meta_sheets.conditional_read_rules': { paths: [['$[*].fieldId', 'field']] },
  'meta_view_personal_configs.config': { paths: [
    ['$.filterInfo.conditions[*].fieldId', 'field'], ['$.sortInfo.rules[*].fieldId', 'field'], ['$.groupInfo.fieldIds[*]', 'field'],
    ['$.groupInfo.fieldId', 'field'], ['$.hiddenFieldIds[*]', 'field'], ['$.fieldOrder[*]', 'field'],
  ] },
  'meta_views.config': { paths: [
    ['$.groupFieldId', 'field'], ['$.dateFieldId', 'field'], ['$.titleFieldId', 'field'], ['$.parentFieldId', 'field'],
    ['$.dependencyFieldId', 'field'], ['$.linkFieldId', 'field'], ['$.targetFieldId', 'field'], ['$.foreignSheetId', 'sheet'],
    ['$.*', 'any'], ['$.*[*]', 'any'], ['$.frozenLeftColumnIds[*]', 'field'], ['$.columnWidths.keyvalue().key', 'field'],
    ['$.aggregations.keyvalue().key', 'field'], ['$.conditionalFormattingRules[*].fieldId', 'field'],
    ['$.publicForm.allowedUserIds[*]', 'user'], ['$.publicForm.allowedMemberGroupIds[*]', 'group'],
    ['$.formLayout.pages[*].fieldIds[*]', 'field'], ['$.formLayout.prefill.prefillableFieldIds[*]', 'field'],
    // The write routes take any object as a view's config: ids can sit at any depth.
    ['$.**', 'any'],
  ] },
  'meta_views.filter_info': { paths: [['$.conditions[*].fieldId', 'field'], ['$.conditions[*].conditions[*].fieldId', 'field'],
    ['$.**.value', 'any'], ['$.**.value[*]', 'any']] },
  'meta_views.group_info': { paths: [['$.fieldId', 'field'], ['$.fieldIds[*]', 'field']] },
  'meta_views.hidden_field_ids': { paths: [['$[*]', 'field']] },
  'meta_views.sort_info': { paths: [['$.rules[*].fieldId', 'field']] },
  'multitable_attachments.metadata': { paths: [['$.storageFileId', 'file']] },
  'multitable_automation_approval_bridges.trigger_event': { paths: triggerEvent },
  'multitable_automation_executions.rule_snapshot': { paths: [
    ['$.sheetId', 'sheet'], ['$.createdBy', 'actor'], ['$.trigger.config.fieldId', 'field'],
    ['$.conditions.conditions[*].fieldId', 'field'], ['$.actions[*].config.**', 'anyHistory'],
  ] },
  'multitable_automation_executions.steps': { open: 'anyHistory' },
  'multitable_automation_executions.trigger_event': { paths: triggerEvent },
  'multitable_automation_jobs.result': { open: 'anyHistory' },
  'multitable_automation_suspensions.resume_cursor': { paths: [['$.parentJobId', 'job'], ['$.branchJobId', 'job'], ['$.upstreamJobId', 'job']] },
  'multitable_automation_suspensions.trigger_event': { paths: triggerEvent },
  'multitable_batch_config_proposals.proposal': { paths: [
    ['$.definitionId', 'publishedDefinition'], ['$.workflow.templateId', 'template'],
    ['$.handlerResults.definitionId', 'publishedDefinition'], ['$.fields[*].id', 'field'],
    ['$.workflow.groupFieldIds[*]', 'field'], ['$.workflow.ownerFieldId', 'field'], ['$.handlerResults.byNode.*[*].id', 'field'],
  ] },
  'multitable_batch_push_groups.group_values': { paths: [['$.**', 'any']] },
  'multitable_batch_push_groups.handler_results': { paths: [
    ['$.definitionId', 'publishedDefinition'], ['$.byNode.*[*].id', 'field'], ['$.posts[*].userId', 'user'], ['$.posts[*].fields[*].id', 'field'],
  ] },
  'multitable_batch_push_groups.owner_ids': { paths: [['$[*]', 'user']] },
  'multitable_batch_push_groups.records': { paths: [['$[*].id', 'record']] },
  'multitable_batch_push_groups.request': { paths: [
    ['$.templateId', 'template'], ['$.definitionId', 'publishedDefinition'], ['$.formData.**', 'any'],
  ] },
  'multitable_batch_push_groups.result_fields': { paths: [['$[*].id', 'field']] },
  'multitable_batch_pushes.group_field_ids': { paths: [['$[*]', 'field']] },
  'multitable_batch_pushes.workflow_config': { paths: [
    ['$.templateId', 'template'], ['$.groupFieldIds[*]', 'field'], ['$.ownerFieldId', 'field'], ['$.definitionId', 'publishedDefinition'],
    ['$.templateLink.templateId', 'template'], ['$.templateLink.definitionId', 'publishedDefinition'], ['$.templateLink.pullBatch.fieldId', 'field'],
  ] },
  'multitable_batch_result_configs.fields': { paths: [['$[*].id', 'field']] },
  'multitable_batch_result_configs.handler_results': { paths: [['$.definitionId', 'publishedDefinition'], ['$.byNode.*[*].id', 'field']] },
  'multitable_batch_result_configs.workflow': { paths: [['$.templateId', 'template'], ['$.groupFieldIds[*]', 'field'], ['$.ownerFieldId', 'field']] },
  'multitable_batch_results.request': { paths: [['$.instanceId', 'instance'], ['$.data.keyvalue().key', 'field']] },
  'multitable_batch_workflow_links.links': { paths: [
    ['$[*].templateId', 'template'], ['$[*].definitionId', 'publishedDefinition'], ['$[*].posts[*].userId', 'user'], ['$[*].posts[*].fields[*].id', 'field'],
  ] },
  'multitable_charts.data_source': { paths: [
    ['$.groupByFieldId', 'field'], ['$.seriesByFieldId', 'field'], ['$.filterFieldId', 'field'], ['$.dateFieldId', 'field'],
    ['$.xFieldId', 'field'], ['$.yFieldId', 'field'], ['$.colorFieldId', 'field'], ['$.sizeFieldId', 'field'],
  ] },
  'multitable_dashboards.panels': { paths: [['$[*].chartId', 'chart'], ['$[*].metricConfig.valueFieldId', 'field'], ['$[*].filterConfig.fieldId', 'field']] },
  'multitable_record_approval_submissions.record_snapshot': { paths: [['$.**', 'anyHistory']] },
  'multitable_webhook_deliveries.payload': { paths: [['$.sheetId', 'sheet'], ['$.recordId', 'record'], ['$.actorId', 'actor'], ['$.data.**', 'anyHistory']] },
  'oapi_write_audit.detail': { paths: [['$.commentId', 'comment']] },
  'operation_audit_logs.meta': { paths: [
    ['$.sheetId', 'sheet'], ['$.baseId', 'base'], ['$.sourceSheetId', 'sheet'], ['$.targetSheetId', 'sheet'], ['$.targetBaseId', 'base'],
    ['$.fieldId', 'field'], ['$.templateId', 'template'], ['$.sourceTemplateVersionId', 'templateVersion'],
    ['$.targetFieldIds[*]', 'field'], ['$.subjectId', 'actor'], ['$.grantId', 'historyGrant'],
    ['$.redelivery.org_id', 'org'], ['$.tenantId', 'org'], ['$.ownerUserId', 'actor'],
  ], skip: {
    '$.recordLinkFieldId': formField, '$.formFieldIds[*]': formField,
    '$.convertRevisionId': retypeRevision, '$.undoRevisionId': retypeRevision,
    '$.requestedIds[*]': plmLists, '$.processedIds[*]': plmLists, '$.skippedIds[*]': plmLists,
  } },
  'operation_audit_logs.metadata': { paths: [
    ['$.sheetId', 'sheet'], ['$.baseId', 'base'], ['$.sourceSheetId', 'sheet'], ['$.targetSheetId', 'sheet'], ['$.targetBaseId', 'base'],
    ['$.fieldId', 'field'], ['$.templateId', 'template'], ['$.sourceTemplateVersionId', 'templateVersion'],
    ['$.targetFieldIds[*]', 'field'], ['$.subjectId', 'actor'], ['$.grantId', 'historyGrant'],
  ], skip: {
    '$.recordLinkFieldId': formField, '$.formFieldIds[*]': formField,
    '$.convertRevisionId': retypeRevision, '$.undoRevisionId': retypeRevision,
  } },
  'platform_app_instances.config_json': { open: 'any' },
  'platform_app_instances.metadata_json': { open: 'any' },
  'plugin_after_sales_template_installs.config_json': { open: 'any' },
  // The tenant a record of the integration plugin names is compared with the record's organization; any other id
  // anywhere in it is still looked up.
  'plugin_kv.value': { paths: [['$.tenantId', 'org'], ['$.**', 'any']] },
  'provider_org_transfer_decisions.proposed_target': { open: 'anyHistory' },
  'stock_prep_row_handoff_events.changes': { paths: [['$.before.keyvalue().key', 'field'], ['$.after.keyvalue().key', 'field']] },
  'stock_prep_row_handoff_flows.config': { paths: [['$.templateId', 'template']] },
  'stock_prep_row_handoff_flows.form_data': { paths: [['$.**', 'any']] },
  'stock_prep_row_handoffs.completion_cc': { paths: [['$.templateId', 'template']] },
  'stock_prep_row_handoffs.steps': { paths: [['$[*].handlerUserIds[*]', 'user']] },
  'task_events.payload': { paths: [['$.listId', 'taskList'], ['$.targetUserId', 'actor'], ['$.fromGroupId', 'taskGroup'], ['$.toGroupId', 'taskGroup']] },
  'task_list_events.payload': { paths: [['$.targetUserId', 'actor'], ['$.taskId', 'task'], ['$.groupId', 'taskGroup']] },
  'task_notification_deliveries.payload': {
    paths: [['$.taskId', 'task'], ['$.listId', 'taskList'], ['$.actorId', 'actor']],
    skip: { '$.eventId': 'the event of the same task or list' },
  },
  // The identity row is deployment-global and the profile names one connection: the row holds nothing to disagree with.
  // Which organization it signs in to is decided at the sign-in, from the enterprise of the login connection.
  'user_external_identities.profile': { none: 'one directory connection per deployment-global identity row' },
  'user_sessions.external_auth_context': { paths: [
    ['$.connectionId', 'integration'], ['$.identityId', 'identity'], ['$.grantId', 'loginGrant'], ['$.evidenceId', 'evidence'], ['$.orgId', 'org'],
  ] },
}

/**
 * MO-H0: which table a value of a scanned JSON document identifies. Data only, shared by the scanner and by the
 * generator of the scan specification (which lists these tables' organization chains).
 */

/** The table each typed JSON value identifies. */
export const KIND_TABLES: Readonly<Record<string, string>> = {
  sheet: 'meta_sheets', base: 'meta_bases', record: 'meta_records', field: 'meta_fields', view: 'meta_views',
  group: 'platform_member_groups', department: 'directory_departments', destination: 'dingtalk_group_destinations',
  template: 'approval_templates', templateVersion: 'approval_template_versions',
  publishedDefinition: 'approval_published_definitions', instance: 'approval_instances',
  integration: 'directory_integrations', account: 'directory_accounts', pipeline: 'integration_pipelines',
  externalSystem: 'integration_external_systems', dataSource: 'data_sources', pipelineRun: 'integration_runs',
  readSourceConfig: 'integration_read_source_configs', yidaConnection: 'integration_yida_saved_connections',
  job: 'multitable_automation_jobs', transfer: 'provider_org_transfers', task: 'tasks', taskList: 'task_lists',
  taskGroup: 'task_groups', exportJob: 'elearning_export_jobs', exam: 'elearning_exams', question: 'elearning_questions',
  questionRevision: 'elearning_question_revisions', changePlan: 'integration_stock_prep_change_plan',
  refreshHold: 'integration_stock_prep_refresh_hold', continuation: 'integration_stock_prep_continuation',
  scopeTemplate: 'delegated_role_scope_templates', loginGrant: 'user_external_identity_login_grants',
  identity: 'user_external_identities', evidence: 'user_external_identity_evidence', attachment: 'approval_attachments',
  file: 'files', comment: 'meta_comments', approvalComment: 'approval_comments', chart: 'multitable_charts',
  historyGrant: 'meta_history_audit_grants', assignment: 'elearning_assignments',
  assignmentMember: 'elearning_assignment_members', courseVersion: 'elearning_course_versions',
  learningSession: 'elearning_learning_sessions', adminScope: 'elearning_admin_scopes',
  connectionShare: 'integration_connection_shares',
  // Only a role somebody made has a row there; all others are the deployment's (src/org/role-home-org.ts).
  role: 'role_home_org',
}

/** Where an id of unknown kind is looked up (form values, open payloads). Persons are looked up separately. */
export const OBJECT_TABLES: readonly string[] = [
  'meta_bases', 'meta_sheets', 'meta_fields', 'meta_records', 'meta_views', 'approval_templates',
  'approval_template_versions', 'approval_published_definitions', 'approval_instances', 'platform_member_groups',
  'directory_departments', 'directory_integrations', 'directory_accounts', 'dingtalk_group_destinations',
  'data_sources', 'integration_external_systems', 'integration_pipelines', 'files', 'multitable_attachments',
  'approval_attachments', 'multitable_dashboards', 'multitable_charts', 'automation_rules', 'multitable_webhooks',
  'tasks', 'task_lists', 'role_home_org',
]

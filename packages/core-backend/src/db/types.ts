import type { ColumnType, Generated, JSONColumnType } from 'kysely'
import type { AttendanceProjectionOwnerV1 } from '../attendance/w7-provenance-domain'

/**
 * Timestamp type aliases for Kysely columns
 * - CreatedAt: Timestamp set on insert, not updatable
 * - UpdatedAt: Timestamp that can be updated
 * - NullableTimestamp: Optional timestamp that can be updated
 */
export type CreatedAt = ColumnType<Date, string | undefined, never>
export type UpdatedAt = ColumnType<Date, string | undefined, Date | string>
export type NullableTimestamp = ColumnType<Date, string | undefined, Date | string | null> | null
type JsonObjectColumn = JSONColumnType<Record<string, unknown> | null, Record<string, unknown> | null, Record<string, unknown> | null>
type JsonObjectArrayColumn = JSONColumnType<Record<string, unknown>[] | null, Record<string, unknown>[] | null, Record<string, unknown>[] | null>
type JsonStringArrayColumn = JSONColumnType<string[], string[], string[]>
type JsonValueColumn = ColumnType<unknown | null, unknown | null, unknown | null>
type AttendanceSchedulePublishStatus = 'draft' | 'pending' | 'published'
type AttendanceAssignmentKind = 'regular' | 'temporary'
type AttendanceTemporaryMode = 'replace'
type AttendanceTemporaryReplacesKind = 'shift' | 'rule'

export interface Database {
  // Core tables
  users: UsersTable
  user_orgs: UserOrgsTable
  org_profiles: OrgProfilesTable
  org_profile_logos: OrgProfileLogosTable
  cells: CellsTable
  formulas: FormulasTable
  spreadsheets: SpreadsheetsTable
  sheets: SheetsTable
  spreadsheet_permissions: SpreadsheetPermissionsTable
  cell_versions: CellVersionsTable
  named_ranges: NamedRangesTable
  tables: TablesTable
  // Data source tables
  data_sources: DataSourcesTable
  external_tables: ExternalTablesTable
  data_source_credentials: DataSourceCredentialsTable
  // System tables
  system_configs: SystemConfigsTable
  // Snapshot & Protection tables
  snapshots: SnapshotsTable
  snapshot_items: SnapshotItemsTable
  protection_rules: ProtectionRulesTable
  rule_execution_log: RuleExecutionLogTable
  views: ViewsTable
  view_states: ViewStatesTable
  table_rows: TableRowsTable
  snapshot_restore_log: SnapshotRestoreLogTable
  change_requests: ChangeRequestsTable
  change_approvals: ChangeApprovalsTable
  change_history: ChangeHistoryTable
  schema_snapshots: SchemaSnapshotsTable
  dead_letter_queue: DeadLetterQueueTable
  // Event tables
  event_subscriptions: EventSubscriptionsTable
  event_types: EventTypesTable
  event_replays: EventReplaysTable
  event_aggregates: EventAggregatesTable
  plugin_event_permissions: PluginEventPermissionsTable
  event_store: EventStoreTable
  event_deliveries: EventDeliveriesTable
  // BPMN tables
  bpmn_process_definitions: BpmnProcessDefinitionsTable
  bpmn_process_instances: BpmnProcessInstancesTable
  bpmn_activity_instances: BpmnActivityInstancesTable
  bpmn_user_tasks: BpmnUserTasksTable
  bpmn_message_events: BpmnMessageEventsTable
  bpmn_signal_events: BpmnSignalEventsTable
  bpmn_variables: BpmnVariablesTable
  bpmn_incidents: BpmnIncidentsTable
  bpmn_external_tasks: BpmnExternalTasksTable
  bpmn_timer_jobs: BpmnTimerJobsTable
  // Workflow tables
  workflow_definitions: WorkflowDefinitionsTable
  workflow_instances: WorkflowInstancesTable
  workflow_tokens: WorkflowTokensTable
  workflow_incidents: WorkflowIncidentsTable
  // Approval tables
  approval_templates: ApprovalTemplatesTable
  approval_template_versions: ApprovalTemplateVersionsTable
  approval_published_definitions: ApprovalPublishedDefinitionsTable
  approval_instances: ApprovalInstancesTable
  approval_records: ApprovalRecordsTable
  approval_assignments: ApprovalAssignmentsTable
  // Attendance tables
  attendance_events: AttendanceEventsTable
  attendance_records: AttendanceRecordsTable
  attendance_record_calculations: AttendanceRecordCalculationsTable
  attendance_report_projection_anchors: AttendanceReportProjectionAnchorsTable
  attendance_requests: AttendanceRequestsTable
  attendance_shift_swap_requests: AttendanceShiftSwapRequestsTable
  attendance_schedule_dispatch_requests: AttendanceScheduleDispatchRequestsTable
  attendance_rules: AttendanceRulesTable
  attendance_shifts: AttendanceShiftsTable
  attendance_shift_segments: AttendanceShiftSegmentsTable
  attendance_shift_assignments: AttendanceShiftAssignmentsTable
  attendance_holidays: AttendanceHolidaysTable
  attendance_leave_types: AttendanceLeaveTypesTable
  attendance_overtime_rules: AttendanceOvertimeRulesTable
  attendance_approval_flows: AttendanceApprovalFlowsTable
  attendance_rotation_rules: AttendanceRotationRulesTable
  attendance_rotation_assignments: AttendanceRotationAssignmentsTable
  attendance_rule_sets: AttendanceRuleSetsTable
  attendance_payroll_templates: AttendancePayrollTemplatesTable
  attendance_payroll_cycles: AttendancePayrollCyclesTable
  // Meta tables
  meta_sheets: MetaSheetsTable
  meta_fields: MetaFieldsTable
  meta_field_auto_number_sequences: MetaFieldAutoNumberSequencesTable
  meta_views: MetaViewsTable
  meta_records: MetaRecordsTable
  meta_record_yjs_states: {
    record_id: string
    doc_state: Buffer
    state_vector: Buffer | null
    updated_at: Generated<Date>
  }
  meta_record_yjs_updates: {
    id: Generated<string>
    record_id: string
    update_data: Buffer
    created_at: CreatedAt
  }
  meta_links: MetaLinksTable
  meta_comments: MetaCommentsTable
  meta_comment_reads: MetaCommentReadsTable
  meta_comment_reactions: MetaCommentReactionsTable
  meta_dashboards: MetaDashboardsTable
  meta_widgets: MetaWidgetsTable
  // Multitable automation & dashboard
  automation_rules: AutomationRulesTable
  meta_automation_batches: AutomationBatchesTable
  meta_automation_batch_rows: AutomationBatchRowsTable
  meta_automation_batch_deliveries: AutomationBatchDeliveriesTable
  meta_automation_batch_delivery_rows: AutomationBatchDeliveryRowsTable
  multitable_automation_jobs: MultitableAutomationJobsTable
  multitable_automation_suspensions: MultitableAutomationSuspensionsTable
  multitable_automation_approval_bridges: MultitableAutomationApprovalBridgesTable
  multitable_automation_executions: MultitableAutomationExecutionsTable
  multitable_charts: MultitableChartsTable
  multitable_dashboards: MultitableDashboardsTable
  // Multitable API tokens & webhooks
  multitable_api_tokens: MultitableApiTokensTable
  multitable_webhooks: MultitableWebhooksTable
  multitable_webhook_deliveries: MultitableWebhookDeliveriesTable
  dingtalk_group_destinations: DingTalkGroupDestinationsTable
  dingtalk_group_deliveries: DingTalkGroupDeliveriesTable
  dingtalk_person_deliveries: DingTalkPersonDeliveriesTable
  dingtalk_approval_card_deliveries: DingTalkApprovalCardDeliveriesTable
}

export interface SnapshotsTable {
  id: Generated<string>
  view_id: string
  name: string
  description: string | null
  version: number
  created_by: string
  snapshot_type: string
  metadata: JSONColumnType<Record<string, unknown>>
  is_locked: boolean
  parent_snapshot_id: string | null
  created_at: CreatedAt
  expires_at: NullableTimestamp
  tags: string[] | null
  protection_level: 'normal' | 'protected' | 'critical' | null
  release_channel: 'stable' | 'canary' | 'beta' | 'experimental' | null
  change_type: string | null
}

export interface SnapshotItemsTable {
  id: Generated<string>
  snapshot_id: string
  item_type: string
  item_id: string
  data: string // JSON string
  checksum: string | null
  created_at: CreatedAt
}

export interface ProtectionRulesTable {
  id: string
  rule_name: string
  description: string | null
  target_type: 'snapshot' | 'plugin' | 'schema' | 'workflow'
  conditions: JSONColumnType<Record<string, unknown> | null>
  effects: JSONColumnType<Record<string, unknown> | null>
  priority: number
  is_active: boolean
  version: number
  created_by: string
  created_at: CreatedAt
  updated_at: UpdatedAt
  last_evaluated_at: NullableTimestamp
  evaluation_count: number
}

export interface RuleExecutionLogTable {
  id: string
  rule_id: string
  rule_version: number
  entity_type: string
  entity_id: string
  operation: string
  matched: boolean
  effect_applied: JSONColumnType<Record<string, unknown> | null>
  execution_time_ms: number
  executed_at: CreatedAt
}

export interface ViewsTable {
  id: string
  table_id: string
  name: string
  type: 'grid' | 'kanban' | 'calendar' | 'gallery' | 'form' | 'gantt'
  config: JSONColumnType<Record<string, unknown> | null>
  filters: JSONColumnType<Record<string, unknown> | null>
  sort_order: number
  is_default: boolean
  created_by: string
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface ViewStatesTable {
  id: string
  view_id: string
  user_id: string
  state: JSONColumnType<Record<string, unknown> | null>
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface TableRowsTable {
  id: string
  table_id: string
  row_order: number
  data: JSONColumnType<Record<string, unknown> | null>
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface SnapshotRestoreLogTable {
  id: Generated<string>
  snapshot_id: string
  view_id: string
  restored_by: string
  restore_type: string
  items_restored: number
  status: string
  error_message: string | null
  metadata: JSONColumnType<Record<string, unknown>>
  created_at: CreatedAt
}

export interface ChangeRequestsTable {
  id: Generated<string>
  snapshot_id: string
  title: string
  description: string | null
  change_type: string
  target_environment: string
  status: string
  requested_by: string
  requested_at: CreatedAt
  approvers: string[]
  required_approvals: number
  current_approvals: number
  deployed_at: NullableTimestamp
  deployed_by: string | null
  rolled_back_at: NullableTimestamp
  rolled_back_by: string | null
  rollback_reason: string | null
  auto_generated_notes: string | null
  risk_score: number
  impact_assessment: JSONColumnType<Record<string, unknown>>
  metadata: JSONColumnType<Record<string, unknown>>
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface ChangeApprovalsTable {
  id: Generated<string>
  change_request_id: string
  approver_id: string
  decision: string
  comment: string | null
  approved_at: CreatedAt
}

export interface ChangeHistoryTable {
  id: Generated<string>
  entity_type: string
  entity_id: string
  action: string
  actor_id: string
  change_request_id: string | null
  before_state: JSONColumnType<Record<string, unknown> | null>
  after_state: JSONColumnType<Record<string, unknown> | null>
  diff_summary: string | null
  timestamp: CreatedAt
}

export interface SchemaSnapshotsTable {
  id: Generated<string>
  view_id: string
  schema_version: string
  schema_definition: JSONColumnType<Record<string, unknown> | null>
  validation_rules: JSONColumnType<Record<string, unknown> | null>
  migration_script: string | null
  rollback_script: string | null
  is_current: boolean
  created_by: string
  created_at: CreatedAt
}

export interface DeadLetterQueueTable {
  id: Generated<string>
  topic: string
  payload: JSONColumnType<Record<string, unknown> | null>
  error_message: string | null
  retry_count: number
  last_retry_at: NullableTimestamp
  status: 'pending' | 'retrying' | 'resolved' | 'ignored'
  metadata: JSONColumnType<Record<string, unknown> | null>
  created_at: CreatedAt
}

// Event Bus Tables
export interface EventSubscriptionsTable {
  id: Generated<string>
  subscriber_id: string
  subscriber_type: string
  event_pattern: string
  event_types: string[] | null
  filter_expression: string | null
  handler_type: string
  handler_config: string
  priority: number
  is_sequential: boolean
  timeout_ms: number
  transform_enabled: boolean
  transform_template: string | null
  is_active: boolean
  is_paused: boolean
  total_events_processed: number
  total_events_failed: number
  last_event_at: NullableTimestamp
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface EventTypesTable {
  id: Generated<string>
  event_name: string
  category: string
  payload_schema: string | null
  metadata_schema: string | null
  is_async: boolean
  is_persistent: boolean
  is_transactional: boolean
  max_retries: number
  retry_delay_ms: number
  ttl_seconds: number | null
  is_active: boolean
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface EventReplaysTable {
  id: Generated<string>
  replay_type: string
  event_ids: string[] | null
  event_pattern: string | null
  time_range_start: NullableTimestamp
  time_range_end: NullableTimestamp
  subscription_ids: string[] | null
  status: string
  initiated_by: string
  reason: string
  started_at: NullableTimestamp
  completed_at: NullableTimestamp
  created_at: CreatedAt
}

export interface EventAggregatesTable {
  id: Generated<string>
  event_name: string
  window_start: CreatedAt
  window_end: CreatedAt
  count: number
  avg_processing_time: number | null
  error_count: number
  created_at: CreatedAt
}

export interface PluginEventPermissionsTable {
  id: Generated<string>
  plugin_id: string
  can_emit: string[] | null
  can_subscribe: string[] | null
  max_events_per_minute: number
  max_subscriptions: number
  max_event_size_kb: number
  events_emitted_today: number
  events_received_today: number
  quota_reset_at: NullableTimestamp
  is_active: boolean
  is_suspended: boolean
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface EventStoreTable {
  id: Generated<string>
  event_id: string
  event_name: string
  event_version: string
  source_id: string
  source_type: string
  correlation_id: string | null
  causation_id: string | null
  payload: string
  metadata: string
  occurred_at: CreatedAt
  received_at: CreatedAt
  processed_at: NullableTimestamp
  status: string
  expires_at: NullableTimestamp
}

export interface EventDeliveriesTable {
  id: Generated<string>
  event_id: string
  subscription_id: string
  started_at: CreatedAt
  completed_at: UpdatedAt
  duration_ms: number
  success: boolean
  error_message: string | null
}

// BPMN Tables
export interface BpmnProcessDefinitionsTable {
  id: Generated<string>
  key: string
  name: string
  version: number
  bpmn_xml: string
  deployment_id: string | null
  is_active: boolean
  category: string | null
  tenant_id: string | null
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface BpmnProcessInstancesTable {
  id: Generated<string>
  process_definition_id: string
  process_definition_key: string
  business_key: string | null
  parent_process_instance_id: string | null
  state: string
  start_time: CreatedAt
  end_time: NullableTimestamp
  variables: JSONColumnType<Record<string, unknown>>
  tenant_id: string | null
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface BpmnActivityInstancesTable {
  id: Generated<string>
  process_instance_id: string
  activity_id: string
  activity_type: string
  state: string
  start_time: CreatedAt
  end_time: NullableTimestamp
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface BpmnUserTasksTable {
  id: Generated<string>
  process_instance_id: string
  activity_instance_id: string
  task_definition_key: string
  name: string | null
  assignee: string | null
  candidate_groups: string[] | null
  candidate_users: string[] | null
  due_date: NullableTimestamp
  follow_up_date: NullableTimestamp
  priority: number | null
  state: string
  variables: JSONColumnType<Record<string, unknown>>
  form_data: JSONColumnType<Record<string, unknown> | null, string | null, string | null>
  created_at: CreatedAt
  claimed_at: NullableTimestamp
  completed_at: NullableTimestamp
}

export interface BpmnMessageEventsTable {
  id: Generated<string>
  message_name: string
  correlation_key: string | null
  process_instance_id: string | null
  payload: JSONColumnType<Record<string, unknown>> | null
  status: string
  created_at: CreatedAt
}

export interface BpmnSignalEventsTable {
  id: Generated<string>
  signal_name: string
  process_instance_id: string | null
  payload: JSONColumnType<Record<string, unknown>> | null
  status: string
  created_at: CreatedAt
}

export interface BpmnVariablesTable {
  id: Generated<string>
  process_instance_id: string
  name: string
  value: JSONColumnType<Record<string, unknown> | null>
  type: string
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface BpmnIncidentsTable {
  id: Generated<string>
  process_instance_id: string
  activity_instance_id: string | null
  incident_type: string
  message: string
  stack_trace: string | null
  state: string
  created_at: CreatedAt
  resolved_at: NullableTimestamp
}

export interface BpmnExternalTasksTable {
  id: Generated<string>
  process_instance_id: string
  activity_instance_id: string
  topic_name: string
  worker_id: string | null
  lock_expiration_time: NullableTimestamp
  retries: number | null
  error_message: string | null
  state: string
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface BpmnTimerJobsTable {
  id: Generated<string>
  process_instance_id: string
  activity_instance_id: string | null
  timer_type: string
  due_date: UpdatedAt
  repeat_count: number | null
  repeat_interval: string | null
  state: string
  created_at: CreatedAt
  updated_at: UpdatedAt
}

// Workflow Tables
export interface WorkflowDefinitionsTable {
  id: Generated<string>
  name: string
  description: string | null
  version: number
  definition: JSONColumnType<Record<string, unknown> | null>
  is_active: boolean
  status: string
  created_by: string
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface WorkflowInstancesTable {
  id: Generated<string>
  workflow_definition_id: string
  definition_id: string
  status: string
  current_step: string | null
  variables: JSONColumnType<Record<string, unknown>>
  started_by: string
  started_at: CreatedAt
  completed_at: NullableTimestamp
  updated_at: UpdatedAt
  created_at: CreatedAt
  error_message: string | null
  error: string | null
}

export interface WorkflowTokensTable {
  id: Generated<string>
  workflow_instance_id: string
  instance_id: string
  node_id: string
  state: string
  status: string
  token_type: string
  parent_token_id: string | null
  variables: string | null
  consumed_at: NullableTimestamp
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface WorkflowIncidentsTable {
  id: Generated<string>
  workflow_instance_id: string
  instance_id: string
  token_id: string | null
  incident_type: string
  severity: string
  node_id: string | null
  error_code: string | null
  error_message: string | null
  type: string
  message: string
  stack_trace: string | null
  incident_data: JSONColumnType<Record<string, unknown> | null>
  resolution_status: string
  status: string
  resolved_by: string | null
  resolution_notes: string | null
  retry_count: number
  max_retries: number
  created_at: CreatedAt
  updated_at: UpdatedAt
  resolved_at: NullableTimestamp
}

// Meta Tables
export interface MetaSheetsTable {
  id: Generated<string>
  base_id: string | null
  name: string
  description: string | null
  created_at: CreatedAt
  updated_at: UpdatedAt
  deleted_at: NullableTimestamp
}

export interface MetaFieldsTable {
  id: Generated<string>
  sheet_id: string
  name: string
  type: string
  property: JSONColumnType<Record<string, unknown> | null>
  order: number
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface MetaFieldAutoNumberSequencesTable {
  field_id: string
  sheet_id: string
  next_value: number
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface MetaViewsTable {
  id: Generated<string>
  sheet_id: string
  name: string
  type: string
  filter_info: JSONColumnType<Record<string, unknown> | null>
  sort_info: JSONColumnType<Record<string, unknown> | null>
  group_info: JSONColumnType<Record<string, unknown> | null>
  hidden_field_ids: JSONColumnType<string[]>
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface MetaRecordsTable {
  yjs_incarnation: Generated<string | null>
  id: Generated<string>
  sheet_id: string
  data: JSONColumnType<Record<string, unknown>>
  version: number
  created_by: string | null
  modified_by: string | null
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface MetaLinksTable {
  id: Generated<string>
  field_id: string
  record_id: string
  foreign_record_id: string
  created_at: CreatedAt
}

export interface MetaCommentsTable {
  id: Generated<string>
  spreadsheet_id: string
  row_id: string
  field_id: string | null
  target_type: string
  target_id: string
  target_field_id: string | null
  container_type: string
  container_id: string
  content: string
  author_id: string
  parent_id: string | null
  resolved: boolean
  mentions: JSONColumnType<string[]>
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface MetaCommentReadsTable {
  comment_id: string
  user_id: string
  read_at: UpdatedAt
  created_at: CreatedAt
}

export interface MetaCommentReactionsTable {
  comment_id: string
  user_id: string
  emoji: string
  created_at: CreatedAt
}

export interface MetaDashboardsTable {
  id: Generated<string>
  name: string
  owner_id: string
  description: string | null
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface MetaWidgetsTable {
  id: Generated<string>
  dashboard_id: string
  type: string
  title: string | null
  config: JSONColumnType<Record<string, unknown> | null>
  created_at: CreatedAt
  updated_at: UpdatedAt
}

// ============================================
// Core Tables (added for type safety)
// ============================================

export interface UsersTable {
  id: Generated<string>
  email: string | null
  username: string | null
  name: string | null
  mobile: string | null
  password_hash: string
  must_change_password: boolean
  /** T1: pending_activation | activated */
  activation_status: string
  /** T1: whether password_hash is a usable local login secret */
  local_password_set: boolean
  role: string
  permissions: JSONColumnType<string[]>
  avatar_url: string | null
  is_active: boolean
  is_admin: boolean
  last_login_at: NullableTimestamp
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface UserOrgsTable {
  user_id: string
  org_id: string
  is_active: boolean
  created_at: CreatedAt
}

/** Enterprise profile of one organization; `org_id` shares the value range of `user_orgs.org_id`. */
export interface OrgProfilesTable {
  org_id: string
  name: string
  short_name: string | null
  version: Generated<number>
  created_at: CreatedAt
  updated_at: UpdatedAt
  updated_by: string | null
}

export interface OrgProfileLogosTable {
  org_id: string
  content_type: 'image/png' | 'image/jpeg'
  bytes: Buffer
  sha256: string
  width: number
  height: number
  updated_at: UpdatedAt
  updated_by: string
}

export interface TablesTable {
  id: Generated<string>
  name: string
  description: string | null
  owner_id: string | null
  workspace_id: string | null
  is_archived: boolean
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface SpreadsheetsTable {
  id: string
  name: string
  owner_id: string | null
  deleted_at: NullableTimestamp
  created_at: CreatedAt
  updated_at: UpdatedAt
  description?: string | null
  workspace_id?: string | null
  is_template?: boolean | null
  template_id?: string | null
  settings?: JSONColumnType<Record<string, unknown> | null>
  metadata?: JSONColumnType<Record<string, unknown> | null>
  created_by?: string | null
}

export interface SheetsTable {
  id: string
  spreadsheet_id: string
  name: string
  order_index: number
  row_count: number
  column_count: number
  frozen_rows?: number
  frozen_columns?: number
  hidden_rows?: JSONColumnType<number[] | null>
  hidden_columns?: JSONColumnType<number[] | null>
  row_heights?: JSONColumnType<Record<string, number> | null>
  column_widths?: JSONColumnType<Record<string, number> | null>
  config?: JSONColumnType<Record<string, unknown> | null>
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface SpreadsheetPermissionsTable {
  sheet_id: string
  user_id: string | null
  subject_type: string
  subject_id: string
  perm_code: string
  created_at: CreatedAt
}

export interface CellsTable {
  id: Generated<string>
  sheet_id: string
  row_index: number
  column_index: number
  value: JsonObjectColumn
  data_type: string | null
  formula: string | null
  computed_value: JsonObjectColumn | null
  /**
   * Optimistic-lock counter, incremented on every successful cell write.
   * Default 1 (from migration `zzzz20260320150000_add_spreadsheet_permissions_and_cell_versions`).
   * Clients supplying `expectedVersion` in a PUT will get a 409 on mismatch.
   * See issue #526.
   */
  version: Generated<number>
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface FormulasTable {
  id: Generated<string>
  sheet_id: string
  cell_id: string
  expression: string
  parsed_ast: JSONColumnType<Record<string, unknown> | null>
  dependencies: string[] | null
  dependents: string[] | null
  is_valid: boolean
  error_message: string | null
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface CellVersionsTable {
  id: Generated<string>
  cell_id: string
  sheet_id: string
  version_number: number
  value: JsonObjectColumn | null
  formula: string | null
  format: JsonObjectColumn | null
  changed_by: string | null
  change_type: string | null
  change_summary: string | null
  created_at: CreatedAt
}

export interface NamedRangesTable {
  id: string
  spreadsheet_id: string
  sheet_id: string | null
  name: string
  range: string
  description: string | null
  created_by: string | null
  created_at: CreatedAt
}

// ============================================
// Data Source Tables
// ============================================

export interface DataSourcesTable {
  id: Generated<string>
  name: string
  type: string
  config: JSONColumnType<Record<string, unknown>>
  is_active: boolean
  last_sync_at: NullableTimestamp
  created_by: string
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface ExternalTablesTable {
  id: Generated<string>
  data_source_id: string
  external_name: string
  local_table_id: string | null
  schema_definition: JSONColumnType<Record<string, unknown> | null>
  sync_config: JSONColumnType<Record<string, unknown> | null>
  last_sync_at: NullableTimestamp
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface DataSourceCredentialsTable {
  id: Generated<string>
  data_source_id: string
  credential_type: string
  encrypted_value: string
  created_at: CreatedAt
  updated_at: UpdatedAt
}

// ============================================
// System Tables
// ============================================

export interface SystemConfigsTable {
  id: Generated<string>
  key: string
  value: string
  is_encrypted: boolean
  description: string | null
  created_at: CreatedAt
  updated_at: UpdatedAt
}

// ============================================
// Approval Tables
// ============================================

export interface ApprovalTemplatesTable {
  id: Generated<string>
  key: string
  name: string
  description: string | null
  status: 'draft' | 'published' | 'archived'
  active_version_id: string | null
  latest_version_id: string | null
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface ApprovalTemplateVersionsTable {
  id: Generated<string>
  template_id: string
  version: number
  status: 'draft' | 'published' | 'archived'
  form_schema: JsonObjectColumn
  approval_graph: JsonObjectColumn
  restored_from_version_id: ColumnType<string | null, string | null | undefined, string | null>
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface ApprovalPublishedDefinitionsTable {
  id: Generated<string>
  template_id: string
  template_version_id: string
  runtime_graph: JsonObjectColumn
  is_active: boolean
  published_at: CreatedAt
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface ApprovalInstancesTable {
  id: string
  status: string
  version: number
  source_system: string
  external_approval_id: string | null
  workflow_key: string | null
  business_key: string | null
  title: string | null
  requester_snapshot: JsonObjectColumn
  subject_snapshot: JsonObjectColumn
  policy_snapshot: JsonObjectColumn
  metadata: JsonObjectColumn
  current_step: number
  total_steps: number
  source_updated_at: NullableTimestamp
  last_synced_at: NullableTimestamp
  sync_status: string
  sync_error: string | null
  template_id: string | null
  template_version_id: string | null
  published_definition_id: string | null
  request_no: string | null
  form_snapshot: JsonObjectColumn
  current_node_key: string | null
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface ApprovalRecordsTable {
  id: Generated<number>
  instance_id: string
  action: 'created' | 'approve' | 'reject' | 'return' | 'revoke' | 'transfer' | 'sign' | 'comment' | 'cc'
  actor_id: string
  actor_name: string | null
  comment: string | null
  reason: string | null
  from_status: string | null
  to_status: string
  version: number | null
  from_version: number | null
  to_version: number
  target_user_id: string | null
  target_step_id: string | null
  attachments: JsonObjectArrayColumn
  metadata: JsonObjectColumn
  ip_address: string | null
  user_agent: string | null
  platform: string | null
  occurred_at: CreatedAt
  created_at: CreatedAt
}

export interface ApprovalAssignmentsTable {
  id: Generated<string>
  instance_id: string
  assignment_type: 'user' | 'role' | 'source_queue'
  assignee_id: string
  source_step: number
  node_key: string | null
  is_active: boolean
  metadata: JsonObjectColumn
  created_at: CreatedAt
  updated_at: UpdatedAt
}

// ============================================
// Attendance Tables
// ============================================

export interface AttendanceEventsTable {
  id: Generated<string>
  user_id: string
  org_id: string
  work_date: ColumnType<string, string | undefined, string>
  occurred_at: UpdatedAt
  event_type: 'check_in' | 'check_out' | 'adjustment'
  source: string
  timezone: string
  location: JSONColumnType<Record<string, unknown> | null>
  meta: JSONColumnType<Record<string, unknown> | null>
  created_at: CreatedAt
}

export interface AttendanceRecordsTable {
  id: Generated<string>
  user_id: string
  org_id: string
  work_date: ColumnType<string, string | undefined, string>
  timezone: string
  first_in_at: NullableTimestamp
  last_out_at: NullableTimestamp
  work_minutes: number
  late_minutes: number
  early_leave_minutes: number
  status: 'normal' | 'late' | 'early_leave' | 'late_early' | 'partial' | 'absent' | 'adjusted' | 'off'
  is_workday: boolean
  meta: JSONColumnType<Record<string, unknown> | null>
  current_calculation_id: ColumnType<string | null, string | null | undefined, string | null>
  projection_owner: ColumnType<AttendanceProjectionOwnerV1, AttendanceProjectionOwnerV1 | undefined, AttendanceProjectionOwnerV1>
  visibility_state: ColumnType<'active' | 'retired', 'active' | 'retired' | undefined, 'active' | 'retired'>
  visibility_reason: ColumnType<string, string | undefined, string>
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceRecordCalculationsTable {
  id: string
  org_id: string
  attendance_record_id: string
  version: number
  mode: 'shadow' | 'authoritative'
  outcome: 'baseline' | 'completed' | 'reversed' | 'review_required'
  created_at: CreatedAt
}

export interface AttendanceReportProjectionAnchorsTable {
  projection_record_id: string
  org_id: string
  canonical_record_id: string
  source_selector: 'current_calculation' | 'latest_completed_calculation'
  source_calculation_id: string
  source_calculation_version: number
  canonical_source_digest: string
  source_fingerprint: string
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceRequestsTable {
  id: Generated<string>
  user_id: string
  org_id: string
  work_date: ColumnType<string, string | undefined, string>
  request_type: 'missed_check_in' | 'missed_check_out' | 'time_correction' | 'leave' | 'overtime' | 'outdoor_punch' | 'shift_swap' | 'schedule_dispatch' | 'business_trip'
  requested_in_at: NullableTimestamp
  requested_out_at: NullableTimestamp
  reason: string | null
  status: 'pending' | 'approved' | 'rejected' | 'cancelled'
  approval_instance_id: string | null
  resolved_by: string | null
  resolved_at: NullableTimestamp
  metadata: JSONColumnType<Record<string, unknown> | null>
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceShiftSwapRequestsTable {
  request_id: string
  org_id: string
  requester_user_id: string
  counterparty_user_id: string
  counterparty_status: 'pending' | 'accepted' | 'rejected'
  requester_assignment_id: string
  counterparty_assignment_id: string
  requester_replacement_assignment_id: string | null
  counterparty_replacement_assignment_id: string | null
  requester_work_date: ColumnType<string, string | undefined, string>
  counterparty_work_date: ColumnType<string, string | undefined, string>
  requester_shift_id: string
  counterparty_shift_id: string
  requester_slot_index: number
  counterparty_slot_index: number
  requester_start_date: ColumnType<string, string | undefined, string>
  requester_end_date: ColumnType<string, string | undefined, string>
  counterparty_start_date: ColumnType<string, string | undefined, string>
  counterparty_end_date: ColumnType<string, string | undefined, string>
  requester_publish_status: string
  counterparty_publish_status: string
  requester_producer_type: string | null
  counterparty_producer_type: string | null
  requester_assignment_kind: string
  counterparty_assignment_kind: string
  source_key: string
  counterparty_responded_at: NullableTimestamp
  finalized_at: NullableTimestamp
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceScheduleDispatchRequestsTable {
  request_id: string
  org_id: string
  dispatch_type: 'daily'
  user_id: string
  target_schedule_group_id: string
  target_attendance_group_id: string | null
  target_department_ref: string | null
  target_shift_id: string | null
  slot_index: number
  start_date: ColumnType<string, string | undefined, string>
  end_date: ColumnType<string, string | undefined, string>
  publish_status: 'pending' | 'published' | 'cancelled'
  source_key: string
  assignment_ids: string[]
  membership_id: string | null
  finalized_at: NullableTimestamp
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceRulesTable {
  id: Generated<string>
  org_id: string
  name: string
  timezone: string
  work_start_time: string
  work_end_time: string
  late_grace_minutes: number
  early_grace_minutes: number
  rounding_minutes: number
  working_days: JSONColumnType<number[] | null>
  is_default: boolean
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceShiftsTable {
  id: Generated<string>
  org_id: string
  name: string
  timezone: string
  work_start_time: string
  work_end_time: string
  late_grace_minutes: number
  early_grace_minutes: number
  rounding_minutes: number
  working_days: JSONColumnType<number[] | null>
  is_overnight: Generated<boolean>
  /** W5: strict (default) | flex_required_duration. Discriminated flex columns below. */
  flex_mode: Generated<'strict' | 'flex_required_duration'>
  flex_required_minutes: number | null
  flex_arrival_window_before_minutes: number | null
  flex_arrival_window_after_minutes: number | null
  flex_core_start_time: string | null
  flex_core_end_time: string | null
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceShiftSegmentsTable {
  id: Generated<string>
  org_id: string
  shift_id: string
  segment_index: number
  start_time: string
  start_day_offset: Generated<number>
  end_time: string
  end_day_offset: Generated<number>
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceShiftAssignmentsTable {
  id: Generated<string>
  org_id: string
  user_id: string
  shift_id: string
  slot_index: Generated<number>
  start_date: ColumnType<string, string | undefined, string>
  end_date: ColumnType<string | null, string | undefined, string | null>
  is_active: boolean
  publish_status: Generated<AttendanceSchedulePublishStatus>
  publish_batch_id: string | null
  publish_requested_at: NullableTimestamp
  publish_requested_by: string | null
  published_at: NullableTimestamp
  published_by: string | null
  locked_at: NullableTimestamp
  reopened_from_assignment_id: string | null
  assignment_kind: Generated<AttendanceAssignmentKind>
  temporary_mode: AttendanceTemporaryMode | null
  temporary_replaces_kind: AttendanceTemporaryReplacesKind | null
  temporary_replaces_assignment_id: string | null
  temporary_reason: string | null
  temporary_created_by: string | null
  temporary_created_at: NullableTimestamp
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceHolidaysTable {
  id: Generated<string>
  org_id: string
  holiday_date: ColumnType<string, string | undefined, string>
  name: string | null
  is_working_day: boolean
  origin: 'national' | 'manual'
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceLeaveTypesTable {
  id: Generated<string>
  org_id: string
  code: string
  name: string
  paid: boolean
  requires_approval: boolean
  requires_attachment: boolean
  default_minutes_per_day: number
  is_active: boolean
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceOvertimeRulesTable {
  id: Generated<string>
  org_id: string
  name: string
  min_minutes: number
  rounding_minutes: number
  max_minutes_per_day: number
  requires_approval: boolean
  is_active: boolean
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceApprovalFlowsTable {
  id: Generated<string>
  org_id: string
  name: string
  request_type: string
  steps: JSONColumnType<Array<Record<string, unknown>> | null>
  is_active: boolean
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceRotationRulesTable {
  id: Generated<string>
  org_id: string
  name: string
  timezone: string
  shift_sequence: JSONColumnType<string[] | null>
  is_active: boolean
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceRotationAssignmentsTable {
  id: Generated<string>
  org_id: string
  user_id: string
  rotation_rule_id: string
  start_date: ColumnType<string, string | undefined, string>
  end_date: ColumnType<string | null, string | undefined, string | null>
  is_active: boolean
  publish_status: Generated<AttendanceSchedulePublishStatus>
  publish_batch_id: string | null
  publish_requested_at: NullableTimestamp
  publish_requested_by: string | null
  published_at: NullableTimestamp
  published_by: string | null
  locked_at: NullableTimestamp
  reopened_from_assignment_id: string | null
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendanceRuleSetsTable {
  id: Generated<string>
  org_id: string
  name: string
  description: string | null
  version: number
  scope: string
  config: JsonObjectColumn
  is_default: boolean
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendancePayrollTemplatesTable {
  id: Generated<string>
  org_id: string
  name: string
  timezone: string
  start_day: number
  end_day: number
  end_month_offset: number
  auto_generate: boolean
  config: JsonObjectColumn
  is_default: boolean
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface AttendancePayrollCyclesTable {
  id: Generated<string>
  org_id: string
  template_id: string | null
  name: string | null
  start_date: ColumnType<string, string | undefined, string>
  end_date: ColumnType<string, string | undefined, string>
  status: 'open' | 'closed' | 'archived'
  metadata: JsonObjectColumn
  created_at: CreatedAt
  updated_at: UpdatedAt
}

// ============================================
// Multitable Automation & Dashboard Tables
// ============================================

export interface AutomationBatchesTable {
  id: string
  sheet_id: string
  rule_id: string
  action_key: string
  action_type: 'send_notification' | 'send_dingtalk_person_message' | 'send_dingtalk_group_message' | 'start_approval'
  approval_plan_id: string | null
  approval_revision: NullableTimestamp
  approval_instance_id: string | null
  status: Generated<'open' | 'sealed' | 'sending' | 'sent' | 'partly' | 'failed' | 'cancelled' | 'unknown'>
  opened_at: CreatedAt
  due_at: UpdatedAt
  row_count: Generated<number>
  attempt_count: Generated<number>
  next_attempt_at: NullableTimestamp
  lease_token: string | null
  lease_until: NullableTimestamp
  reason: string | null
  sent_count: Generated<number>
  failed_count: Generated<number>
  skipped_count: Generated<number>
  unknown_count: Generated<number>
  finished_at: NullableTimestamp
  purge_at: NullableTimestamp
}

interface AutomationBatchRowsTable {
  batch_id: string
  record_id: string
  live_record_id: string | null
  root_hash: string
  event_hash: string | null
}

interface AutomationBatchDeliveriesTable {
  id: string
  batch_id: string
  recipient_id: string | null
  destination_id: string | null
  view_id: string
  status: 'skipped' | 'attempted' | 'sent' | 'failed' | 'unknown'
  reason: string | null
  created_at: CreatedAt
  expires_at: UpdatedAt
}

interface AutomationBatchDeliveryRowsTable {
  delivery_id: string
  record_id: string
  live_record_id: string | null
}

export interface AutomationRulesTable {
  id: string
  sheet_id: string
  name: string | null
  trigger_type: string
  trigger_config: JSONColumnType<Record<string, unknown>>
  action_type: string
  action_config: JSONColumnType<Record<string, unknown>>
  enabled: boolean
  created_at: CreatedAt
  updated_at: UpdatedAt
  created_by: string | null
  conditions: JSONColumnType<Record<string, unknown> | null>
  actions: JSONColumnType<Record<string, unknown>[] | null>
  // A6-1 opt-in flag: NULL/'legacy' = legacy execution path (no job rows);
  // 'workflow_job_v1' = persist one C1 job per action.
  execution_mode: string | null
}

/** A6-1 persistent WorkflowJob rows — opt-in linear job plane (additive to executions). */
export interface MultitableAutomationJobsTable {
  id: string
  execution_id: string
  rule_id: string
  sheet_id: string | null
  step_index: number
  step_key: string
  action_type: string
  status: string
  upstream_job_id: string | null
  result: JsonValueColumn
  error: string | null
  started_at: Date | string | null
  finished_at: Date | string | null
  duration_ms: number | null
  schema_version: number
  created_at: CreatedAt
  updated_at: UpdatedAt
}

/** A6-2 suspend/resume — durable suspension state (resume capability + re-derive inputs). */
export interface MultitableAutomationSuspensionsTable {
  id: string
  execution_id: string
  // #4196 §6.1 continuation identity. NULL only for rows created before the migration.
  root_execution_id: ColumnType<string | null, string | null | undefined, string | null>
  ledger_kind: ColumnType<'execution' | 'test_run', 'execution' | 'test_run' | undefined, 'execution' | 'test_run'>
  rule_id: string
  sheet_id: string | null
  record_id: string | null
  step_index: number
  resume_token: string
  reason: string
  action_fingerprint: JsonValueColumn
  trigger_event: JsonValueColumn
  // A6-3-3 branch-local resume cursor (nullable + insert-optional; NULL = legacy A6-2 top-level path).
  resume_cursor: ColumnType<unknown | null, unknown | null | undefined, unknown | null>
  status: string
  created_at: CreatedAt
  resumed_at: Date | string | null
}

/** W6-1 start_approval bridge — approval completion resumes an automation job. */
export interface MultitableAutomationApprovalBridgesTable {
  id: string
  execution_id: string
  root_execution_id: string
  ledger_kind: ColumnType<'execution' | 'test_run', 'execution' | 'test_run' | undefined, 'execution' | 'test_run'>
  rule_id: string
  sheet_id: string | null
  record_id: string | null
  step_index: number
  approval_instance_id: string | null
  approval_request_no: string | null
  approval_template_id: string
  approval_published_definition_id: string | null
  idempotency_key: string
  status: string
  outcome: string | null
  action_fingerprint: JsonValueColumn
  trigger_event: JsonValueColumn
  created_at: CreatedAt
  completed_at: Date | string | null
  resumed_at: Date | string | null
  // P2 durable-delivery P1#1 — reclaimable lease (zzzz20260717120000_approval_bridge_lease). NULL/0 for every
  // row written before the upgrade and on the flag-OFF legacy path.
  lease_expires_at: Date | string | null
  attempts: number
  fence: string | number
}

export interface MultitableAutomationExecutionsTable {
  id: string
  rule_id: string
  triggered_by: string
  triggered_at: CreatedAt
  status: string
  steps: JsonObjectArrayColumn
  error: string | null
  duration: number | null
  // A1 run-governance snapshot columns (nullable for rows predating the migration).
  sheet_id: string | null
  trigger_event: JsonObjectColumn
  rule_snapshot: JsonObjectColumn
  finished_at: Date | string | null
  schema_version: number
  // #4196 §4: the RAW-config §2.1 action-set fingerprint captured at execution time (nullable; pre-column
  // executions have none → the retry rule-change guard is SKIPPED for them, rollout-safe/non-regressing).
  rule_action_fingerprint: string | null
  // A5 retry provenance columns (nullable; set only on a retry-created execution).
  rerun_of_execution_id: string | null
  initiated_by: string | null
  // #4196 V5: lineage-root compare-and-set marker that distinguishes a genuine first retry.
  first_retry_attempted_at: Date | string | null
  created_at: CreatedAt
}

export interface MultitableChartsTable {
  id: string
  name: string
  type: string
  sheet_id: string
  view_id: string | null
  data_source: JsonObjectColumn
  display: JsonObjectColumn
  created_by: string
  created_at: CreatedAt
  updated_at: UpdatedAt
}

export interface MultitableDashboardsTable {
  id: string
  name: string
  sheet_id: string
  panels: JsonObjectArrayColumn
  created_by: string
  created_at: CreatedAt
  updated_at: UpdatedAt
}

// ============================================
// Multitable API Tokens & Webhooks
// ============================================

export interface MultitableApiTokensTable {
  id: string
  org_id: string | null
  name: string
  token_hash: string
  token_prefix: string
  scopes: JsonStringArrayColumn
  created_by: string
  created_at: CreatedAt
  last_used_at: NullableTimestamp
  expires_at: NullableTimestamp
  revoked: boolean
  revoked_at: NullableTimestamp
  // OAPI-4a per-base/sheet scope whitelists (nullable text[]; NULL/empty = unscoped = creator-wide).
  base_ids: string[] | null
  sheet_ids: string[] | null
}

export interface MultitableWebhooksTable {
  id: string
  org_id: string | null
  name: string
  url: string
  secret: string | null
  events: JsonStringArrayColumn
  active: boolean
  created_by: string
  created_at: CreatedAt
  updated_at: NullableTimestamp
  last_delivered_at: NullableTimestamp
  failure_count: number
  max_retries: number
  retry_base_delay_ms: number | null
  retry_max_delay_ms: number | null
  /** The sheet this subscription webhook is bound to; NULL = unbound (receives no events). */
  sheet_id: string | null
}

export interface MultitableWebhookDeliveriesTable {
  id: string
  webhook_id: string
  event: string
  payload: JsonValueColumn
  status: string
  http_status: number | null
  response_body: string | null
  attempt_count: number
  created_at: CreatedAt
  delivered_at: NullableTimestamp
  next_retry_at: NullableTimestamp
  /** Outbox event identity for the DURABLE delivery leg's per-(webhook, event) idempotent claim
   *  (partial-unique `uq_webhook_delivery_event_claim`). NULL on every legacy path. */
  event_id: string | null
}

export interface DingTalkGroupDestinationsTable {
  id: string
  owner_org_id: string | null
  name: string
  webhook_url: string
  secret: string | null
  enabled: boolean
  sheet_id: string | null
  org_id: string | null
  created_by: string
  created_at: CreatedAt
  updated_at: NullableTimestamp
  last_tested_at: NullableTimestamp
  last_test_status: string | null
  last_test_error: string | null
}

export interface DingTalkGroupDeliveriesTable {
  id: string
  destination_id: string
  source_type: string
  subject: string
  content: string
  success: boolean
  http_status: number | null
  response_body: string | null
  error_message: string | null
  automation_rule_id: string | null
  record_id: string | null
  initiated_by: string | null
  created_at: CreatedAt
  delivered_at: NullableTimestamp
}

/**
 * A-1 (one-tap design-lock §3): actionable approval-card delivery ledger. One row = one card sent
 * to one recipient; `id` doubles as the interactive-card outTrackId (Slice B). Callbacks resolve
 * instance identity ONLY through this table.
 */
export interface DingTalkApprovalCardDeliveriesTable {
  id: string
  instance_id: string
  node_key: string
  recipient_user_id: string
  recipient_dingtalk_user_id: string
  delivery_kind: 'work_notice_action_card' | 'interactive_card'
  task_id: string | null
  /** DT-R2: directory integration (corp) the card was sent through; NULL on legacy/env-only rows. */
  integration_id: string | null
  /** P1-1: node-entry epoch (approval_assignments.entry_epoch) the card was sent for; NULL only on rows that can never be actionable (strict fail-closed — legacy pre-column rows are superseded at migrate time). */
  entry_epoch: number | null
  card_state: 'sent' | 'acted' | 'superseded' | 'expired' | 'revoked'
  acted_action: string | null
  acted_by: string | null
  acted_at: NullableTimestamp
  send_status: 'pending' | 'sent' | 'failed' | 'outcome_unknown'
  send_error: string | null
  created_at: CreatedAt
  updated_at: CreatedAt
}

export interface DingTalkPersonDeliveriesTable {
  id: string
  local_user_id: string
  dingtalk_user_id: string | null
  source_type: string
  subject: string
  content: string
  success: boolean
  status: 'success' | 'failed' | 'skipped' | 'outcome_unknown'
  http_status: number | null
  response_body: string | null
  error_message: string | null
  automation_rule_id: string | null
  record_id: string | null
  initiated_by: string | null
  created_at: CreatedAt
  delivered_at: NullableTimestamp
  org_id: string | null
}

/**
 * MO-H0: the reference columns of the MO-S2b manifest whose meaning a generator cannot read off the row — a sibling
 * column picks the target, or the value is a string handle. Every `polymorphic:` and `handle:` row that carries a
 * scan item is listed here (the generator refuses one that is not).
 */
import { RECOVERY_ARCHIVE_COVERAGE_SOURCE_KINDS } from '../../../src/multitable/recovery-archive-contract'
import type { ProofKind } from '../../../src/notifications/provider-notification-registry'
import type { ScanCase, ScanException, ScanOrgless, ScanOrgThrough, ScanPerson, ScanRetired, ScanTarget } from '../../../src/org/hard-rule-types'
import type { EventType, SOURCE_KINDS } from '../../../src/security-events/registry'
import type { EventCandidate } from '../../../src/security-events/validation'
import type { ElearningAudienceSubjectType } from '../../../src/services/elearning-audience-resolver'
import type { TaskNotificationSourceType } from '../../../src/tasks/task-notifications'

const table = (name: string, key: string | null = null): ScanTarget => ({ kind: 'table', table: name, on: [['', key]] })
const object: ScanTarget = { kind: 'object' }

// The cases of a polymorphic column are keyed by the product's own value types, so the scan cannot name a value the
// product never writes (the unit guard compares the keys with the product's runtime lists as well).
const taskSources: Record<TaskNotificationSourceType, ScanCase> = {
  task_event: table('tasks'),
  task_reminder: table('tasks'),
  // The daily digest is about the recipient: its source is their own user id.
  task_daily: { kind: 'person' },
  task_list_event: table('task_lists'),
}

const coverageSources: Record<(typeof RECOVERY_ARCHIVE_COVERAGE_SOURCE_KINDS)[number], ScanCase> = {
  record_revision: table('meta_record_revisions'),
  marker: table('meta_record_version_markers'),
  section_revision: table('meta_sheet_section_revisions'),
  config_revision: table('meta_config_revisions'),
  field_tombstone: table('meta_field_value_tombstones'),
  link_tombstone: table('meta_link_tombstones'),
  checkpoint_baseline: table('meta_history_baselines'),
  sealed_operation_endpoint: table('meta_record_history_operations'),
  snapshot_membership: table('meta_record_history_operations'),
  aggregate_membership: table('meta_record_history_operations'),
}

// An external identity is not organization data; the endpoint's own user_id is scanned as a person.
const proofKinds: Record<ProofKind, ScanCase> = { directory_link: table('directory_account_links'), external_identity: null }

/** Publishing a new revision of an elearning scope ends the rules of the earlier ones. */
const supersededRevision: ScanRetired = {
  column: 'scope_revision_id',
  is: 'superseded',
  revision: { table: 'elearning_scope_revisions', parent: 'scope_id', head: 'elearning_scopes', current: 'active_revision_id' },
}

const audienceSubjects: Record<ElearningAudienceSubjectType, ScanCase> = {
  all: null,
  department: table('directory_departments'),
  // A position is a job title, matched as text; a role belongs to the global catalog.
  position: null,
  role: null,
  user: { kind: 'person', retired: [supersededRevision] },
}

const eventSources: Record<(typeof SOURCE_KINDS)[number], ScanCase> = {
  sync_run: table('directory_sync_runs'),
  deprovision_effect: table('directory_deprovision_effects'),
  // Keys the scan does not take apart. Most correlate a request, a command, a window or a probe; two of them do name
  // rows and are not compared, with no writer yet: `admin_grant_command` (audit row id and time; the audit tables get an
  // organization column in MO-H12) and the `account_linked` observation (`runtime_probe`, first part a directory account).
  auth_operation: null,
  admin_grant_command: null,
  request: null,
  runtime_probe: null,
  request_window: null,
}

/** The steps of a projection observation that are about global objects, recorded with no organization. */
const GOVERNANCE_STEPS = [
  'governance_roles', 'governance_admissions', 'projected_groups_created', 'projected_groups_synced', 'projected_memberships',
]

// Events whose source their source_kind does not describe (security-events/validation.ts).
const eventSourceExceptions: ReadonlyArray<ScanException> = [
  // A strict revocation is filed under the effect kind, but its source is a key: run, account, organization, user.
  {
    where: { event_type: ['deprovision.strict_grant_revoked'] satisfies EventType[] },
    encoded: ['directory_sync_runs', 'directory_accounts'], last: 'subject_user_id',
  },
  // A governance observation has system scope and names the sync run that saw it.
  {
    where: { event_type: ['directory.projection_observed'] satisfies EventType[], source_step: GOVERNANCE_STEPS },
    table: 'directory_sync_runs',
  },
]

const eventTargets: Record<NonNullable<EventCandidate['target_kind']>, ScanCase> = {
  integration: table('directory_integrations'),
  run: table('directory_sync_runs'),
  // A person in an event is history, like `subject_user_id`; the rest are global objects or names of components.
  user: null,
  membership: null,
  grant: null,
  operation: null,
  component: null,
}

/** `table.column` -> target. In a `table` case the empty column name stands for the polymorphic column itself. */
export const SCAN_TARGETS: Readonly<Record<string, ScanTarget>> = {
  'dingtalk_group_destinations.org_id': table('orgs', 'org_id'),
  'audit_data_changes.record_id': object,
  'audit_logs.resource_id': object,
  'audit_logs_archive.resource_id': object,
  'integration_stock_prep_audit.subject_id': object,
  'meta_config_revisions.entity_id': object,
  // The default is a sheet record. The scanner resolves sheetless learning notices
  // using the same variant as the recipient's organization (see table-classes).
  'meta_record_subscription_notifications.record_id': table('meta_records'),
  'meta_recovery_archive_coverage_items.source_id': { kind: 'polymorphic', by: 'source_kind', cases: coverageSources },
  'task_notification_deliveries.source_id': { kind: 'polymorphic', by: 'source_type', cases: taskSources },
  'user_notification_endpoints.proof_id': { kind: 'polymorphic', by: 'proof_kind', cases: proofKinds },
  'elearning_scope_revision_rules.subject_ref': { kind: 'polymorphic', by: 'subject_type', cases: audienceSubjects },
  'security_events.source_id': { kind: 'polymorphic', by: 'source_kind', cases: eventSources, except: eventSourceExceptions },
  'security_events.target_id': { kind: 'polymorphic', by: 'target_kind', cases: eventTargets },
  'integration_external_systems.project_id': { kind: 'project-handle' },
  'integration_pipelines.project_id': { kind: 'project-handle' },
  'integration_stock_prep_audit.project_id': { kind: 'project-handle' },
  'integration_stock_prep_pack_installs.project_id': { kind: 'project-handle' },
  'integration_templates.project_id': { kind: 'project-handle' },
  'plugin_after_sales_template_installs.project_id': { kind: 'project-handle' },
  'plugin_automation_rule_registry.project_id': { kind: 'project-handle' },
  'plugin_field_policy_registry.project_id': { kind: 'project-handle' },
  'plugin_multitable_object_registry.project_id': { kind: 'project-handle' },
  'integration_stock_prep_pack_installs.object_id': { kind: 'object-handle', projectColumn: 'project_id' },
  // The registration has no project column: the stock-prep tables are provisioned under the tenant's plugin project.
  'integration_stock_prep_project_target.object_id': { kind: 'object-handle', tenantColumn: 'tenant_id', plugin: 'integration-core' },
  'plugin_field_policy_registry.object_id': { kind: 'object-handle', projectColumn: 'project_id' },
  'integration_stock_prep_selected_append_receipt.demand_id': { kind: 'shared-handle' },
  'integration_stock_prep_selected_append_receipt.prior_demand_id': { kind: 'shared-handle' },
  'integration_stock_prep_selected_reduction_receipt.demand_id': { kind: 'shared-handle' },
  'stock_prep_execution_checks.demand_id': { kind: 'shared-handle' },
}

/** Person columns whose value is not a user id but a row that belongs to a person. */
export const SCAN_PERSON_ROWS: Readonly<Record<string, ScanPerson>> = {
  user_external_identities: { kind: 'row', table: 'user_external_identities', key: 'id', userColumn: 'local_user_id' },
  user_notification_endpoints: { kind: 'row', table: 'user_notification_endpoints', key: 'id', userColumn: 'user_id' },
}

/** Deployment-global tables whose rows belong, in effect, to the home organization of the person named in a column. */
export const SCAN_ANCHORS: Readonly<Record<string, string>> = {
  delegated_role_admin_scopes: 'admin_user_id',
  delegated_role_admin_member_groups: 'admin_user_id',
}

/** Organization columns of tables whose class does not carry one (the membership relation). */
export const SCAN_ORG_COLUMNS: Readonly<Record<string, string>> = {
  orgs: 'org_id',
  user_orgs: 'org_id',
}

/**
 * The exception list of rows with no organization by design: each is kept empty by a database constraint or a ratified
 * ruling, so no slice will attribute it. The scan lists such rows instead of counting them unresolved. A column that is
 * merely not filled yet does not belong here.
 */
// An event of the platform, and one from before the column. New ones of the second kind are counted by themselves after
// the switch (v:V-44.legacy-audit-after-switch).
const auditEvents: ScanOrgless = { column: 'org_attribution', values: ['platform', 'legacy'] }

export const SCAN_ORGLESS_ROWS: Readonly<Record<string, ScanOrgless>> = {
  audit_logs: auditEvents,
  audit_logs_archive: auditEvents,
  operation_audit_logs: auditEvents,
  // PLM mirrors never get an organization: the ruled constraint is `org_id IS NOT NULL OR id LIKE 'plm:%'`
  // (migration zzzz20260821100000). One that uses a template uses a system one: an organization's template with an
  // instance of none is the conflict ADR v5 B.3 shape 3b refuses at the isolation switch.
  approval_instances: {
    column: 'id', prefix: 'plm:', sharedOnly: ['approval_templates', 'approval_template_versions', 'approval_published_definitions'],
  },
  // Constraint se_org: an event of system scope must name no organization, so it is about no organization's objects
  // (the governance observation aside, see eventSourceExceptions).
  security_events: {
    column: 'scope_kind', values: ['system'],
    sharedOnly: ['directory_integrations', 'directory_sync_runs', 'directory_deprovision_effects'],
  },
}

/**
 * Tables whose organization column is empty by design in rows that another column places: `org_id` of a chat
 * destination says who it is shared with, and one of a sheet belongs to that sheet's organization (ADR v5 B.3 shape 4,
 * mo_dgd_owner_evidence; constraint dingtalk_group_destinations_scope_exclusive keeps `org_id` empty there). These are
 * not rows without an organization.
 */
export const SCAN_ORG_THROUGH: Readonly<Record<string, ScanOrgThrough>> = {
  dingtalk_group_destinations: { column: 'sheet_id', parent: 'meta_sheets', key: 'id' },
  // A grant or user change keeps `org_id` empty by constraint (ddef_org_id_by_type_check) and is of the organization of
  // its deprovision event (security-events/validation.ts inherits it the same way).
  directory_deprovision_effects: {
    column: 'event_id', parent: 'directory_deprovision_events', key: 'id',
    emptyWhere: { column: 'effect_type', values: ['grant_changed', 'user_changed'] },
  },
}

/** Organization columns that are a reference a row may not have, rather than the row's own organization. */
export const SCAN_OPTIONAL_ORG_COLUMNS: Readonly<Record<string, string>> = {
  'approval_metrics.sla_calendar_org_id': 'set only for a service level counted on a business calendar',
  'dingtalk_person_deliveries.org_id': 'history: a message sent before the column, with neither its rule nor its record left, says nobody; strict mode shows it to nobody, and enforcement refuses a new one without',
}

const sentThen = 'a record of what was sent then. Who sees the row follows from its own organization, and nothing is sent from it; the rule or record may be deleted, or be in another organization by now'

/** References by which a record of the past names an object: listed by the scan, whatever became of the object (key -> why). */
export const SCAN_HISTORY: Readonly<Record<string, string>> = {
  'dingtalk_person_deliveries.automation_rule_id': sentThen,
  'dingtalk_person_deliveries.record_id': sentThen,
}

const ownKey = 'the column is the key of the row itself'

/** Scan items of the manifest that cannot find anything by construction (scan id -> why). */
export const SCAN_NOTHING_TO_COMPARE: Readonly<Record<string, string>> = {
  'p-live:user_orgs.user_id': 'the row is the membership that makes the person one of its organization',
  'x:plugin_multitable_object_registry.object_id': 'the row is the registration that gives the handle its sheet',
  'x:integration_sealed_export_generations.generation_id': ownKey,
  'x:integration_sealed_export_ingestion_sessions.session_id': ownKey,
  'x:integration_sealed_export_signer_public_keys.signer_key_id': ownKey,
  'x:integration_yida_draft_operations.operation_id': ownKey,
  'x:integration_yida_send_approvals.grant_id': ownKey,
  'x:meta_record_history_operations.operation_id': ownKey,
}

/** Person columns that name a user only in rows where a sibling column says so (the other rows name a role or a queue). */
export const SCAN_PERSON_WHEN: Readonly<Record<string, { column: string; value: string }>> = {
  'approval_assignments.assignee_id': { column: 'assignment_type', value: 'user' },
}

const revoked: ScanRetired = { column: 'revoked_at', is: 'set' }
const expired: ScanRetired = { column: 'expires_at', is: 'past' }
const used: ScanRetired = { column: 'consumed_at', is: 'set' }

/**
 * Tables whose live-capability rows can end for good. Only ends nothing undoes: a disabled or soft-deleted row (a
 * webhook switched off, a delegation whose window can be edited) still counts, so the scan errs towards reporting.
 * A completed approval seat is inactive, and so is a seat still queued in a sequential approval — that one is live.
 */
export const SCAN_RETIRED: Readonly<Record<string, ReadonlyArray<ScanRetired>>> = {
  approval_personal_notices: [{ column: 'finished_at', is: 'set' }],
  approval_assignments: [{ column: 'is_active', is: 'false', unless: { column: 'metadata', path: ['sequentialQueue', 'state'], equals: 'queued' } }],
  admin_grant_target_ceremony_challenges: [used, expired],
  business_assistant_empty_table_drafts: [expired],
  business_assistant_follow_up_drafts: [expired],
  business_assistant_shared_view_drafts: [expired],
  elearning_admin_scopes: [revoked],
  elearning_assignment_members: [revoked],
  elearning_object_acl: [revoked],
  integration_connection_shares: [revoked],
  integration_yida_send_approvals: [{ column: 'expires_at_ms', is: 'past-ms' }],
  meta_history_audit_grants: [revoked, expired],
  security_action_challenges: [used, { column: 'superseded_at', is: 'set' }, expired],
  user_external_identity_evidence: [revoked],
  user_external_identity_login_grants: [revoked],
  user_invites: [{ column: 'accepted_at', is: 'set' }, { column: 'ended_by_move_at', is: 'set' }],
  user_notification_endpoints: [revoked],
  user_sessions: [revoked, expired],
}

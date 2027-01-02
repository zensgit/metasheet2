/**
 * MO-H0: the 54 vectors of ADR v5 A.3, each with the checks that count it, or why nothing can be counted — plus the
 * checks the reference manifests cannot express: a live capability kept in a column that is not a foreign key
 * (`created_by` of a rule, a token, a webhook), a property of a set of rows (a template used by two organizations, a
 * person in two), and a class of rows no single reference shows (dependencies written with no target sheet).
 */
import { systemApprovalTemplateSql } from '../db/seeds/system-approval-templates'
import type { ScanCheck } from './hard-rule-types'
import { MADE_ROLE_ID } from './role-home-org'

const counts = (select: { violations?: string; unresolved?: string; listed?: string }, from: string): string =>
  `SELECT ${select.violations ?? '0'} AS violations, 0 AS dangling, ${select.unresolved ?? '0'} AS unresolved, ${select.listed ?? '0'} AS listed FROM ${from}`

/** The organization a plugin project id names: everything before its last colon, as in multitable/provisioning.ts. */
export const projectOrgSql = (projectId: string): string => `substring(${projectId} from '^(.+):[^:]+$')`

/**
 * The field arguments of a relation call, as `parseRelationAggregationCall` (multitable/relation-aggregation.ts) takes
 * them: the link and one field more for a count, two more for the other functions. The operator and the value compared
 * with come after them, and a value may be spelled like the id of a field. A call it cannot parse names none.
 */
const relationCall = (names: string, fields: number): string =>
  String.raw`^\s*=?\s*(?:${names})\s*\(\s*${Array.from({ length: fields }, () => String.raw`"([^"]+)"\s*,\s*`).join('')}"[^"]+"\s*,\s*(?:[^"(),]|"[^"]*")+\)\s*$`
const RELATION_FIELDS = [relationCall('RELSUMIF|RELAVGIF|RELLOOKUP|RELVALUES', 3), relationCall('RELCOUNTIF', 2)]

/** Each field a formula names, with the two organizations. `rows` are the formulas: `id`, `field_id`, `sheet_id`, `property`. */
const namedByFormulas = (rows: string): string => `(
      SELECT DISTINCT f.id, ref.id AS ref, own_base.org_id AS own_org, ref_base.org_id AS ref_org,
             EXISTS (SELECT 1 FROM public.formula_dependencies d WHERE d.sheet_id = f.sheet_id AND d.field_id = f.field_id AND d.depends_on_field_id = ref.id) AS recorded
        FROM (${rows}) f
        CROSS JOIN LATERAL (SELECT CASE jsonb_typeof(f.property) WHEN 'object' THEN f.property ->> 'expression' ELSE f.property #>> '{}' END AS text) e
        CROSS JOIN LATERAL (SELECT m[1] AS id FROM regexp_matches(e.text, '\\{(fld_[A-Za-z0-9_-]+)\\}', 'g') AS m
          ${RELATION_FIELDS.map(call => `UNION SELECT unnest(regexp_match(e.text, '${call}', 'i'))`).join(' ')}) named
        JOIN public.meta_fields ref ON ref.id = named.id
        LEFT JOIN public.meta_sheets own ON own.id = f.sheet_id LEFT JOIN public.meta_bases own_base ON own_base.id = own.base_id
        LEFT JOIN public.meta_sheets other ON other.id = ref.sheet_id LEFT JOIN public.meta_bases ref_base ON ref_base.id = other.base_id) x`

/** Hand-written checks, beside the ones generated from the manifests. */
export const HARD_RULE_EXTRA_CHECKS: ReadonlyArray<ScanCheck> = [
  {
    id: 'v:V-04.sheet-not-recorded', kind: 'sql', owner: 'MO-H2', needs: ['formula_dependencies.depends_on_sheet_id'],
    // A dependency written without its sheet (ordinary save, sheet copy) cannot be judged by comparing its two ends.
    sql: counts({ unresolved: "count(*) FILTER (WHERE COALESCE(depends_on_sheet_id, '') = '')" }, 'public.formula_dependencies'),
  },
  // The expression itself is text, so no JSON path reads it: `{fld_…}`, and the arguments of a relation call that are
  // fields (RELATION_FIELDS above). A field it names lies in the organization of the formula. One without a dependency
  // row is listed (a plugin's formula from before it recorded any); an id that no field has stays in the text and is none.
  {
    id: 'v:V-04.expression', kind: 'sql', owner: 'MO-H2',
    needs: ['meta_fields.property', 'meta_fields.sheet_id', 'formula_dependencies.depends_on_field_id', 'meta_sheets.base_id', 'meta_bases.org_id'],
    sql: counts({ violations: 'count(*) FILTER (WHERE own_org <> ref_org)', listed: 'count(*) FILTER (WHERE NOT recorded)' },
      namedByFormulas("SELECT id, id AS field_id, sheet_id, property FROM public.meta_fields WHERE type = 'formula'")),
  },
  // A conversion keeps the settings of the field before and after; undoing it writes the earlier ones back.
  {
    id: 'v:V-04.expression-of-conversion', kind: 'sql', owner: 'MO-H2',
    needs: ['meta_field_retype_conversions.source_property', 'meta_field_retype_conversions.target_property', 'meta_fields.sheet_id',
      'formula_dependencies.depends_on_field_id', 'meta_sheets.base_id', 'meta_bases.org_id'],
    sql: counts({ violations: 'count(*) FILTER (WHERE own_org <> ref_org)' },
      namedByFormulas(`SELECT c.convert_revision_id::text || side.name AS id, c.field_id, c.sheet_id, side.property
        FROM public.meta_field_retype_conversions c CROSS JOIN LATERAL (VALUES
          ('source', c.source_type, c.source_property), ('target', c.target_type, c.target_property)) AS side(name, type, property)
       WHERE side.type = 'formula'`)),
  },
  { id: 'v:V-13.rule-owner', kind: 'p-live', table: 'automation_rules', column: 'created_by', owner: 'MO-H5', person: { kind: 'user' } },
  {
    id: 'v:V-13.rule-without-owner', kind: 'sql', owner: 'MO-H5', needs: ['automation_rules.created_by', 'automation_rules.enabled'],
    // Like a rule whose owner is nobody's member: the strict mode records its runs as failed.
    sql: counts({ listed: "count(*) FILTER (WHERE enabled AND COALESCE(created_by, '') = '')" }, 'public.automation_rules'),
  },
  // V-14 asks for more than one organization: a chart's view and fields, and a panel's chart and fields, belong to the
  // very sheet of the chart or dashboard.
  {
    id: 'v:V-14.chart-view-of-another-sheet', kind: 'sql', owner: 'MO-H2',
    needs: ['multitable_charts.sheet_id', 'multitable_charts.view_id', 'meta_views.sheet_id'],
    sql: counts({ violations: 'count(*)' }, `public.multitable_charts c JOIN public.meta_views v ON v.id = c.view_id
      WHERE v.sheet_id <> c.sheet_id`),
  },
  {
    id: 'v:V-14.chart-field-of-another-sheet', kind: 'sql', owner: 'MO-H2',
    needs: ['multitable_charts.sheet_id', 'multitable_charts.data_source', 'meta_fields.sheet_id'],
    sql: counts({ violations: 'count(*)' }, `(SELECT DISTINCT c.id, f.id AS field FROM public.multitable_charts c
      CROSS JOIN LATERAL jsonb_path_query(c.data_source::jsonb, 'lax $.keyvalue() ? (@.key like_regex "FieldId$").value', '{}'::jsonb, true) AS j
      JOIN public.meta_fields f ON f.id = j #>> '{}' WHERE f.sheet_id <> c.sheet_id) x`),
  },
  {
    id: 'v:V-14.panel-chart-or-field-of-another-sheet', kind: 'sql', owner: 'MO-H2',
    needs: ['multitable_dashboards.sheet_id', 'multitable_dashboards.panels', 'multitable_charts.sheet_id', 'meta_fields.sheet_id'],
    sql: counts({ violations: 'count(*)' }, `(
      SELECT d.id, j #>> '{}' AS ref FROM public.multitable_dashboards d
        CROSS JOIN LATERAL jsonb_path_query(d.panels::jsonb, 'lax $[*].chartId') AS j
        JOIN public.multitable_charts c ON c.id = j #>> '{}' WHERE c.sheet_id <> d.sheet_id
      UNION
      SELECT d.id, f.id FROM public.multitable_dashboards d
        CROSS JOIN LATERAL (SELECT jsonb_path_query(d.panels::jsonb, 'lax $[*].metricConfig.valueFieldId') AS v
          UNION ALL SELECT jsonb_path_query(d.panels::jsonb, 'lax $[*].filterConfig.fieldId')) j
        JOIN public.meta_fields f ON f.id = j.v #>> '{}' WHERE f.sheet_id <> d.sheet_id) x`),
  },
  {
    id: 'v:V-18.plugin-table-on-shared-base', kind: 'sql', owner: 'MO-H10',
    needs: ['meta_sheets.base_id', 'meta_sheets.deleted_at', 'plugin_multitable_object_registry.project_id'],
    sql: counts({ violations: 'count(*)' }, `public.meta_sheets s
      JOIN public.plugin_multitable_object_registry g ON g.sheet_id = s.id
      WHERE s.base_id = 'base_legacy' AND s.deleted_at IS NULL AND ${projectOrgSql('g.project_id')} <> 'default'`),
  },
  {
    id: 'v:V-20.token-creator', kind: 'p-live', table: 'multitable_api_tokens', column: 'created_by', owner: 'MO-H3', person: { kind: 'user' },
    retired: [{ column: 'revoked', is: 'true' }, { column: 'revoked_at', is: 'set' }, { column: 'expires_at', is: 'past' }],
  },
  { id: 'v:V-21.webhook-owner', kind: 'p-live', table: 'multitable_webhooks', column: 'created_by', owner: 'MO-H16', person: { kind: 'user' } },
  // A token or a file that nothing refers to still needs an organization of its own. A revoked token and a purged
  // file are rows like any other here: ADR v5 A.3 V-20 and V-35 exempt no state from attribution.
  {
    id: 'v:V-20.token-without-organization', kind: 'sql', owner: 'MO-H3',
    needs: ['multitable_api_tokens.org_id'],
    sql: counts({ unresolved: "count(*) FILTER (WHERE COALESCE(org_id::text, '') = '')" }, 'public.multitable_api_tokens'),
  },
  {
    id: 'v:V-21.webhook-without-organization', kind: 'sql', owner: 'MO-H16',
    needs: ['multitable_webhooks.org_id'],
    sql: counts({ unresolved: "count(*) FILTER (WHERE COALESCE(org_id::text, '') = '')" }, 'public.multitable_webhooks'),
  },
  {
    id: 'v:V-35.file-without-organization', kind: 'sql', owner: 'MO-H12', needs: ['files.org_id'],
    sql: counts({ unresolved: "count(*) FILTER (WHERE COALESCE(org_id::text, '') = '')" }, 'public.files'),
  },
  // MO-H7a attributes templates: what it could not attribute (legacy) blocks the switch, and only the built-in
  // template may call itself a system row (ADR v5 B.3 shape 3, X.8 E5).
  {
    id: 'v:V-29.template-attributed-legacy', kind: 'sql', owner: 'MO-H7a', needs: ['approval_templates.org_attribution'],
    sql: counts({ violations: "count(*) FILTER (WHERE t.org_attribution = 'legacy')" }, 'public.approval_templates t'),
  },
  {
    id: 'v:V-29.system-template-not-built-in', kind: 'sql', owner: 'MO-H7a',
    needs: ['approval_templates.org_attribution', 'approval_templates.key'],
    sql: counts({ violations: `count(*) FILTER (WHERE t.org_attribution = 'system' AND NOT ${systemApprovalTemplateSql('t')})` }, 'public.approval_templates t'),
  },
  {
    id: 'v:V-29.template-used-by-several-organizations', kind: 'sql', owner: 'MO-H7a',
    needs: ['approval_instances.template_id', 'approval_instances.org_id', 'approval_templates.key'],
    // The built-in cancel-round template is shared by design (B.3 shape 3). A business template used by two
    // organizations is not promoted to a system row: each gets its own copy (X.8 E5).
    sql: counts({ violations: 'count(*)' }, `(SELECT i.template_id FROM public.approval_instances i
      WHERE i.template_id IS NOT NULL AND COALESCE(i.org_id, '') <> ''
        AND NOT EXISTS (SELECT 1 FROM public.approval_templates t WHERE t.id = i.template_id AND ${systemApprovalTemplateSql('t')})
      GROUP BY i.template_id HAVING count(DISTINCT i.org_id) > 1) x`),
  },
  {
    id: 'v:V-36.person-in-several-organizations', kind: 'sql', owner: 'MO-A3a', needs: ['user_orgs.is_active'],
    sql: counts({ violations: 'count(*)' }, `(SELECT user_id FROM public.user_orgs WHERE is_active GROUP BY user_id HAVING count(*) > 1) p`),
  },
  {
    id: 'v:V-36.made-role-without-organization', kind: 'sql', owner: 'MO-A3b', needs: ['role_home_org.role_id', 'roles.id'],
    // A role the stock preparation made and nobody can tell whose (src/org/role-home-org.ts): it waits for a decision.
    sql: counts({ unresolved: 'count(*) FILTER (WHERE h.role_id IS NULL)' },
      `public.roles r LEFT JOIN public.role_home_org h ON h.role_id = r.id WHERE r.id ~ '${MADE_ROLE_ID.source}'`),
  },
  {
    id: 'v:V-36.active-person-without-organization', kind: 'sql', owner: 'MO-A3a', needs: ['users.is_active', 'user_orgs.is_active'],
    sql: counts({ listed: 'count(*)' }, `public.users u WHERE u.is_active
      AND NOT EXISTS (SELECT 1 FROM public.user_orgs m WHERE m.user_id = u.id AND m.is_active)`),
  },
  {
    id: 'v:V-37.scope-template-spanning-organizations', kind: 'sql', owner: 'MO-H14',
    needs: ['delegated_role_scope_template_departments.directory_department_id', 'directory_departments.integration_id',
      'directory_integrations.org_id', 'delegated_role_scope_template_member_groups.group_id', 'platform_member_groups.org_id'],
    sql: counts({ violations: 'count(*)' }, `(SELECT template_id FROM (
      SELECT t.template_id, i.org_id FROM public.delegated_role_scope_template_departments t
        JOIN public.directory_departments d ON d.id = t.directory_department_id
        JOIN public.directory_integrations i ON i.id = d.integration_id
      UNION ALL
      SELECT t.template_id, g.org_id FROM public.delegated_role_scope_template_member_groups t
        JOIN public.platform_member_groups g ON g.id = t.group_id
    ) scopes GROUP BY template_id HAVING count(DISTINCT org_id) > 1) s`),
  },
  {
    id: 'v:V-44.legacy-audit-after-switch', kind: 'sql', owner: 'MO-H12',
    needs: ['audit_logs.org_attribution', 'audit_logs.created_at', 'operation_audit_logs.org_attribution', 'operation_audit_logs.created_at', 'org_isolation_rules.changed_at'],
    sql: counts({ violations: 'count(*)' }, `(SELECT created_at FROM public.audit_logs WHERE org_attribution = 'legacy'
      UNION ALL SELECT created_at FROM public.operation_audit_logs WHERE org_attribution = 'legacy') a
      WHERE a.created_at > (SELECT changed_at FROM public.org_isolation_rules WHERE rule = 'isolation' AND mode = 'enforcing')`),
  },
]

export type HardRuleVector = { checks: ReadonlyArray<string> } | { none: string }

const of = (...checks: string[]): HardRuleVector => ({ checks })
const none = (why: string): HardRuleVector => ({ none: why })

const actions = 'json:automation_rules.actions'
const action = 'json:automation_rules.action_config'
const fieldProperty = 'json:meta_fields.property'
const records = 'json:meta_records.data'
const groups = 'x:approval_template_group_links.group_id'

export const HARD_RULE_VECTORS: Readonly<Record<string, HardRuleVector>> = {
  'V-01': of(fieldProperty),
  'V-02': of('x:meta_links.record_id', 'x:meta_links.foreign_record_id', 'x:meta_links.field_id'),
  'V-03': of(fieldProperty),
  'V-04': of('x:formula_dependencies.depends_on_sheet_id', 'x:formula_dependencies.depends_on_field_id', 'v:V-04.sheet-not-recorded', 'v:V-04.expression', 'v:V-04.expression-of-conversion'),
  'V-05': of('x:meta_links.foreign_record_id'),
  'V-06': of(actions, action, 'x:automation_rules.sheet_id'),
  'V-07': of(actions, action),
  'V-08': of(actions, 'x:multitable_automation_approval_bridges.approval_template_id', 'x:multitable_automation_approval_bridges.record_id'),
  'V-09': of(actions, action),
  'V-10': of(actions, 'x:dingtalk_group_deliveries.destination_id', 'x:dingtalk_group_destinations.sheet_id', 'org:dingtalk_group_destinations.owner_org_id', 'x:dingtalk_group_destinations.org_id'),
  'V-11': of(actions, 'x:integration_pipelines.project_id'),
  'V-12': none('the data leaves the platform under the send switches; no reference crosses organizations'),
  'V-13': of('v:V-13.rule-owner', 'v:V-13.rule-without-owner'),
  'V-14': of('x:multitable_charts.view_id', 'x:multitable_charts.sheet_id', 'json:multitable_charts.data_source', 'json:multitable_dashboards.panels',
    'v:V-14.chart-view-of-another-sheet', 'v:V-14.chart-field-of-another-sheet', 'v:V-14.panel-chart-or-field-of-another-sheet'),
  'V-15': of('json:meta_views.config'),
  'V-16': of('x:meta_sheets.copied_from_sheet_id', fieldProperty),
  'V-17': of('x:meta_multitable_template_installs.base_id', 'org:meta_multitable_template_installs.owner_org_id', 'org:meta_multitable_custom_templates.tenant_id'),
  'V-18': of('v:V-18.plugin-table-on-shared-base'),
  'V-19': of(fieldProperty),
  'V-20': of('x:multitable_api_tokens.base_ids', 'x:multitable_api_tokens.sheet_ids', 'v:V-20.token-creator', 'v:V-20.token-without-organization'),
  'V-21': of('x:multitable_webhooks.sheet_id', 'v:V-21.webhook-owner', 'v:V-21.webhook-without-organization'),
  'V-22': of('json:meta_comments.mentions'),
  'V-23': of(records, 'json:meta_records_trash.data'),
  'V-24': of('p-live:field_permissions.subject_id', 'p-live:record_permissions.subject_id', 'p-live:meta_view_permissions.subject_id',
    'p-live:spreadsheet_permissions.subject_id', 'p-live:meta_history_audit_grants.subject_id'),
  'V-25': of('p-live:meta_bases.owner_id'),
  'V-26': of('x:approval_record_projection.base_id', 'x:approval_record_projection.sheet_id', 'x:approval_record_projection.record_id',
    'x:approval_projection_bases.base_id'),
  'V-27': of('x:elearning_stats_multitable_sheets.base_id', 'org:elearning_stats_multitable_sheets.org_id'),
  'V-28': of('x:integration_stock_prep_project_target.sheet_id', 'x:integration_stock_prep_project_target.object_id'),
  'V-29': of('v:V-29.template-used-by-several-organizations', 'x:approval_instances.template_id', 'v:V-29.template-attributed-legacy',
    'v:V-29.system-template-not-built-in'),
  'V-30': of('json:approval_published_definitions.runtime_graph', 'json:approval_template_versions.approval_graph',
    'json:approval_templates.visibility_scope', 'json:approval_template_versions.form_schema'),
  'V-31': of('x:approval_instances.template_id', 'org:approval_instances.org_id'),
  'V-32': of('p-live:approval_assignments.assignee_id', 'p-live:approval_delegations.delegatee_user_id', 'p-live:approval_form_drafts.user_id',
    'json:approval_comments.mentions'),
  'V-33': of(groups, 'x:approval_template_group_links.template_id', 'x:approval_usable_member_groups.group_id'),
  'V-34': of('json:approval_template_versions.form_schema'),
  'V-35': of('x:approval_attachments.instance_id', 'x:multitable_attachments.storage_file_id', 'v:V-35.file-without-organization'),
  'V-36': of('v:V-36.person-in-several-organizations', 'v:V-36.active-person-without-organization', 'v:V-36.made-role-without-organization'),
  'V-37': of('org:platform_member_groups.org_id', 'x:platform_member_group_members.group_id', 'p-live:platform_member_group_members.user_id', 'v:V-37.scope-template-spanning-organizations'),
  'V-38': of('p-live:directory_account_links.local_user_id', 'p-live:user_external_identities.local_user_id'),
  'V-39': of('x:integration_external_systems.connection_id', 'json:integration_external_systems.config', 'org:data_sources.tenant_id'),
  'V-40': of('x:integration_pipelines.source_system_id', 'x:integration_pipelines.target_system_id', 'x:integration_pipelines.staging_sheet_id',
    'json:integration_external_systems.config', 'x:integration_field_mappings.pipeline_id', 'x:integration_runs.pipeline_id',
    'x:integration_watermarks.pipeline_id', 'x:integration_dead_letters.pipeline_id', 'x:integration_schedules.pipeline_id'),
  'V-41': none('these surfaces close in strict mode; MO-H13 asserts it'),
  'V-42': of('x:dingtalk_todo_mirrors.integration_id', 'x:dingtalk_todo_mirrors.instance_id', 'x:dingtalk_approval_card_deliveries.integration_id',
    'x:dingtalk_person_deliveries.record_id'),
  'V-43': none('attendance, owned by the attendance isolation plan and its own readiness checks'),
  'V-44': of('v:V-44.legacy-audit-after-switch'),
  'V-45': none('these surfaces close in strict mode; MO-H13 asserts it'),
  'V-46': of('x:task_source_links.record_id', 'x:task_source_links.sheet_id', 'x:task_source_links.base_id', 'x:task_source_links.view_id'),
  'V-47': none('storage keys carry no organization prefix, but the rows do; not a reference'),
  'V-48': of('x:multitable_record_approval_submissions.template_id', 'x:multitable_record_approval_submissions.record_id',
    'x:multitable_record_approval_submissions.sheet_id'),
  'V-49': of('json:automation_rules.trigger_config'),
  'V-50': of('p-live:meta_record_subscriptions.user_id', 'x:meta_record_subscriptions.record_id'),
  'V-51': of(fieldProperty),
  'V-52': of('p-live:meta_record_subscription_notifications.user_id'),
  'V-53': none('a read path: the after-sales role recipients are filtered by MO-A3b'),
  'V-54': of('x:integration_yida_send_approvals.operation_id', 'x:integration_yida_send_approvals.target_ref',
    'x:integration_yida_send_approvals.row_key', 'x:integration_yida_send_approvals.credential_ref'),
}

/** The vectors a check counts for. */
export function vectorsOfCheck(id: string): string[] {
  return Object.entries(HARD_RULE_VECTORS).filter(([, vector]) => 'checks' in vector && vector.checks.includes(id)).map(([name]) => name)
}

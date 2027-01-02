/**
 * MO-A2a: the organization-id columns of the MO-S2b reference manifest (`target: "organization"` in
 * tests/org-isolation/manifests/reference-columns.ts) as they stood when this slice landed, `table.column`.
 *
 * The registry backfill of zzzz20261217100000_org_registry reads every one of them that exists (ADR v5 B.1: an id that
 * only a business table carries is registered too), and the isolation switch guard reads scoped tables among these
 * tables only. Frozen with the migration. Every organization column of the manifest is listed, unless a migration
 * after this slice creates that very column (MO_A2A_COLUMNS_CREATED_AFTER_BACKFILL below): naming its table in a later
 * migration is not enough (an index, a key or another column of a table that already had its organization column).
 * Columns that reached main before this slice did, from migrations sorting after it, are listed as well: a database
 * upgraded from main has run those already (allowUnorderedMigrations), so its backfill has to read them; a fresh one
 * has no such table yet and the backfill skips the name.
 * tests/unit/org-registry-columns.guard.test.ts holds both directions by the manifest;
 * tests/integration/org-registry.db.test.ts holds them by the schema the backfill runs against (every migration before
 * this slice). Not a migration (the provider skips files starting with an underscore).
 */
export const MO_A2A_ORGANIZATION_ID_COLUMNS: readonly string[] = Object.freeze([
  'admin_grant_target_ceremony_challenges.org_id', 'admin_login_grant_command_receipts.org_id',
  'approval_attachments.org_id', 'approval_instances.org_id', 'approval_metrics.sla_calendar_org_id',
  'approval_metrics.tenant_id', 'approval_template_group_backfill_batch_groups.org_id',
  'approval_template_group_backfill_batch_links.org_id', 'approval_template_group_backfill_batches.org_id',
  'approval_template_group_links.org_id', 'approval_template_groups.org_id', 'approval_usable_member_groups.org_id',
  'bpmn_process_definitions.tenant_id', 'bpmn_process_instances.tenant_id',
  'business_assistant_empty_table_drafts.tenant_id', 'business_assistant_follow_up_drafts.tenant_id',
  'business_assistant_follow_up_tables.tenant_id', 'business_assistant_shared_view_drafts.tenant_id',
  'data_sources.tenant_id', 'dingtalk_group_destinations.org_id', 'dingtalk_todo_mirrors.org_id',
  'directory_account_owner_reviews.org_id', 'directory_department_bindings.org_id',
  'directory_deprovision_effects.org_id', 'directory_deprovision_events.org_id',
  'directory_integration_capabilities.bound_org_id', 'directory_integrations.org_id',
  'directory_member_contacts.org_id', 'directory_phone_changes.org_id',
  'directory_phone_policies.org_id', 'directory_web_login.org_id',
  'elearning_admin_scopes.org_id', 'elearning_assignment_members.org_id',
  'elearning_assignment_result_sheets.org_id', 'elearning_assignments.org_id', 'elearning_certificate_heads.org_id',
  'elearning_certificate_issues.org_id', 'elearning_certificate_revisions.org_id',
  'elearning_certificate_template_requests.org_id', 'elearning_completion_evidence.org_id',
  'elearning_content_course_publish_requests.org_id', 'elearning_content_revision_requests.org_id',
  'elearning_content_revisions.org_id', 'elearning_course_enrollments.org_id',
  'elearning_course_publish_requests.org_id', 'elearning_course_version_items.org_id',
  'elearning_course_versions.org_id', 'elearning_courses.org_id', 'elearning_credit_adjustments.org_id',
  'elearning_credit_balances.org_id', 'elearning_credit_daily_buckets.org_id', 'elearning_credit_decisions.org_id',
  'elearning_credit_effect_claims.org_id', 'elearning_credit_rule_requests.org_id', 'elearning_credit_rules.org_id',
  'elearning_exam_attempts.org_id', 'elearning_exam_questions.org_id', 'elearning_exams.org_id',
  'elearning_export_jobs.org_id', 'elearning_grade_table_members.org_id', 'elearning_grading_records.org_id',
  'elearning_jobs.org_id', 'elearning_learning_sessions.org_id', 'elearning_media.org_id',
  'elearning_notification_deliveries.org_id', 'elearning_object_acl.org_id',
  'elearning_open_completion_events.org_id', 'elearning_open_completion_requests.org_id',
  'elearning_paper_questions.org_id', 'elearning_papers.org_id', 'elearning_portal_heads.org_id',
  'elearning_portal_publish_requests.org_id', 'elearning_portal_revision_navigation.org_id',
  'elearning_portal_revisions.org_id', 'elearning_practice_answers.org_id',
  'elearning_practice_session_questions.org_id', 'elearning_practice_sessions.org_id',
  'elearning_practice_sets.org_id', 'elearning_private_grade_rows.org_id', 'elearning_private_grade_tables.org_id',
  'elearning_progress.org_id', 'elearning_progress_events.org_id', 'elearning_question_banks.org_id',
  'elearning_question_revisions.org_id', 'elearning_questions.org_id', 'elearning_scope_revision_rules.org_id',
  'elearning_scope_revisions.org_id', 'elearning_scopes.org_id', 'elearning_stats_daily.org_id',
  'elearning_stats_multitable_sheets.org_id', 'elearning_title_awards.org_id', 'elearning_title_heads.org_id',
  'elearning_title_publish_requests.org_id', 'elearning_title_revision_rows.org_id',
  'elearning_title_revisions.org_id', 'elearning_training_plan_assignment_items.org_id',
  'elearning_training_plan_assignments.org_id', 'elearning_training_plan_items.org_id',
  'elearning_training_plan_publish_requests.org_id', 'elearning_training_plan_versions.org_id',
  'elearning_training_plans.org_id', 'elearning_watch_challenge_events.org_id',
  'elearning_watch_challenge_requests.org_id', 'elearning_watch_challenge_schedules.org_id',
  'elearning_wrong_question_events.org_id', 'integration_bridge_agent_checklist_audit.tenant_id',
  'integration_bridge_agent_checklists.tenant_id', 'integration_connection_shares.tenant_id',
  'integration_dead_letters.tenant_id',
  'integration_external_systems.tenant_id', 'integration_pipelines.tenant_id',
  'integration_read_source_composition_config_audit.tenant_id',
  'integration_read_source_composition_configs.tenant_id', 'integration_read_source_config_audit.tenant_id',
  'integration_read_source_configs.tenant_id', 'integration_runs.tenant_id',
  'integration_sealed_export_active_pointers.tenant_id', 'integration_sealed_export_authority_state.tenant_id',
  'integration_sealed_export_generation_audit.tenant_id', 'integration_sealed_export_generation_rows.tenant_id',
  'integration_sealed_export_generation_staging_rows.tenant_id', 'integration_sealed_export_generations.tenant_id',
  'integration_sealed_export_ingestion_receipts.tenant_id', 'integration_sealed_export_ingestion_sessions.tenant_id',
  'integration_sealed_export_ingestion_tombstones.tenant_id',
  'integration_sealed_export_signer_public_keys.tenant_id',
  'integration_sealed_export_stock_prep_bindings.tenant_id', 'integration_sealed_export_stock_prep_runs.tenant_id',
  'integration_sealed_export_terminal_signer_keys.tenant_id', 'integration_stock_prep_audit.tenant_id',
  'integration_stock_prep_change_plan.tenant_id', 'integration_stock_prep_component_ruling.tenant_id',
  'integration_stock_prep_continuation.tenant_id', 'integration_stock_prep_continuation_member.tenant_id',
  'integration_stock_prep_handoff.tenant_id', 'integration_stock_prep_pack_installs.tenant_id',
  'integration_stock_prep_project_delete_challenges.tenant_id', 'integration_stock_prep_project_target.tenant_id',
  'integration_stock_prep_project_write_lock.tenant_id', 'integration_stock_prep_pull_batch.tenant_id',
  'integration_stock_prep_pull_batch_execution.tenant_id', 'integration_stock_prep_pull_batch_settings.tenant_id',
  'integration_stock_prep_pull_batch_sheet.tenant_id', 'integration_stock_prep_refresh_execution.tenant_id',
  'integration_stock_prep_refresh_execution_intent.tenant_id', 'integration_stock_prep_refresh_hold.tenant_id',
  'integration_stock_prep_refresh_state.tenant_id', 'integration_stock_prep_reviewed_cell.tenant_id',
  'integration_stock_prep_selected_append_receipt.tenant_id', 'integration_stock_prep_selected_reduction_receipt.tenant_id',
  'integration_stock_prep_selected_source.tenant_id',
  'integration_stock_prep_sheet_repair_claim.tenant_id', 'integration_stock_prep_sheet_repair_run.tenant_id',
  'integration_stock_prep_source_binding.tenant_id', 'integration_templates.tenant_id',
  'integration_write_target_config_audit.tenant_id', 'integration_write_target_configs.tenant_id',
  'integration_yida_approved_target.tenant_id', 'integration_yida_credential_materials.tenant_id',
  'integration_yida_delivery_ledger.tenant_id', 'integration_yida_draft_targets.tenant_id',
  'integration_yida_generated_layout.tenant_id', 'integration_yida_initialization_anchor.tenant_id',
  'integration_yida_initializations.tenant_id', 'integration_yida_issue_confirm_writeback.tenant_id',
  'integration_yida_reconciliation_runs.tenant_id', 'integration_yida_saved_connections.tenant_id',
  'integration_yida_send_approvals.tenant_id', 'integration_yida_setting_operations.tenant_id',
  'integration_yida_setup_drafts.tenant_id', 'integration_yida_target_registrations.tenant_id',
  'integration_yida_target_settings.tenant_id', 'meta_multitable_custom_templates.tenant_id',
  'meta_multitable_template_installs.tenant_id', 'notification_test_sends.org_id', 'org_backfill_evidence.org_id',
  'org_directory_routing_policy.org_id', 'org_directory_source_shadow_log.org_id', 'org_directory_sources.org_id',
  'org_profile_logos.org_id', 'org_profiles.org_id', 'orgs.org_id', 'platform_app_instances.tenant_id',
  'platform_app_instances.workspace_id', 'plm_filter_team_presets.tenant_id', 'plm_workbench_team_views.tenant_id',
  'plugin_after_sales_template_installs.tenant_id', 'plugin_automation_rule_registry.tenant_id',
  'plugin_configs.tenant_id', 'plugin_field_policy_registry.tenant_id', 'provider_org_transfers.org_id',
  'security_action_browser_bindings.org_id', 'security_action_challenges.org_id', 'security_events.org_id',
  'stock_prep_execution_checks.tenant_id', 'stock_prep_row_handoffs.tenant_id', 'task_group_items.org_id', 'task_groups.org_id', 'task_list_items.org_id',
  'task_lists.org_id', 'task_notification_deliveries.org_id', 'task_source_links.org_id',
  'task_user_settings.org_id', 'tasks.org_id', 'user_external_identity_evidence.org_id',
  'user_external_identity_login_grants.org_id', 'user_external_identity_login_grants.revoked_org_id',
  'user_notification_endpoints.org_id', 'user_notification_preferences.org_id', 'user_orgs.org_id',
  'workflow_hub_team_views.tenant_id',
])

/** The tables of those columns, each once, sorted. */
export const MO_A2A_ORGANIZATION_ID_TABLES: readonly string[] = Object.freeze(
  [...new Set(MO_A2A_ORGANIZATION_ID_COLUMNS.map(column => column.split('.')[0]))].sort())

/**
 * Organization columns of the manifest that a migration after this slice creates — the backfill cannot read them, so
 * they are not listed above — each with the migration that creates it. Every other organization column of the manifest
 * existed before this slice or is listed anyway. The real-schema check refuses an entry whose column already exists
 * when the backfill runs.
 */
export const MO_A2A_COLUMNS_CREATED_AFTER_BACKFILL: Readonly<Record<string, string>> = Object.freeze({
  // MO-A3a: both are written only from an organization the registry already holds.
  'directory_home_org_reviews.org_id': 'zzzz20261223220000_org_home_organization.ts',
  'user_home_org.org_id': 'zzzz20261223220000_org_home_organization.ts',
  'integration_stock_prep_inventory_snapshot.tenant_id': 'zzzz20261230100000_stock_prep_inventory_snapshot.ts',
  'integration_stock_prep_default_warehouse.tenant_id': 'zzzz20261230120000_stock_prep_default_warehouse.ts',
  'integration_stock_prep_rule_plan.tenant_id': 'zzzz20261224100000_stock_prep_rule_plans.ts',
  'elearning_onboarding_batches.org_id': 'zzzz20261225160000_elearning_onboarding.ts',
  'elearning_onboarding_followups.org_id': 'zzzz20261226120000_elearning_onboarding_programs.ts',
  'elearning_onboarding_profiles.org_id': 'zzzz20261226120000_elearning_onboarding_programs.ts',
  'elearning_onboarding_rules.org_id': 'zzzz20261225160000_elearning_onboarding.ts',
  'integration_yida_config_actions.tenant_id': 'zzzz20261228100000_create_integration_yida_config_actions.ts',
  'integration_yida_target_reanchors.tenant_id': 'zzzz20261227210000_create_integration_yida_target_reanchors.ts',
  'approval_personal_notices.org_id': 'zzzz20261229130000_create_approval_personal_notices.ts',
  'meta_bases.org_id': 'zzzz20261229230000_org_multitable_bases.ts',
  'platform_member_groups.org_id': 'zzzz20261229231000_org_member_groups.ts',
  'dingtalk_group_destinations.owner_org_id': 'zzzz20261229232000_org_root_tables.ts',
  'multitable_api_tokens.org_id': 'zzzz20261229233000_org_api_tokens.ts',
  'dingtalk_person_deliveries.org_id': 'zzzz20261229234000_dingtalk_person_delivery_org.ts',
  'operation_audit_logs.org_id': 'zzzz20261229235000_audit_files_org.ts',
  'audit_logs.org_id': 'zzzz20261229235000_audit_files_org.ts',
  'audit_logs_archive.org_id': 'zzzz20261229235000_audit_files_org.ts',
  'files.org_id': 'zzzz20261229235000_audit_files_org.ts',
  'meta_multitable_template_installs.owner_org_id': 'zzzz20261229232000_org_root_tables.ts',
  'role_home_org.org_id': 'zzzz20261229236000_role_home_org.ts',
  'multitable_webhooks.org_id': 'zzzz20261229237000_org_webhooks.ts',
  'meta_automation_outbox.org_id': 'zzzz20261229245000_org_remaining_columns.ts',
  'plugin_kv.org_id': 'zzzz20261229245000_org_remaining_columns.ts',
  'user_invites.org_id': 'zzzz20261229245000_org_remaining_columns.ts',
  'approval_templates.org_id': 'zzzz20261229238000_org_approvals.ts',
  'approval_delegations.org_id': 'zzzz20261229238000_org_approvals.ts',
  'approval_projection_bases.org_id': 'zzzz20261229239000_approval_projection_bases.ts',
})

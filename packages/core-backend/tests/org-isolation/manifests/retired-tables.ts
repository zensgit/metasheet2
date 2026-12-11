/**
 * Table names that a migration file creates but that do not exist after all migrations: dropped or renamed by a
 * later migration, superseded legacy SQL, or documentation placeholders. The static guard accepts exactly these;
 * any other `CREATE TABLE` in either migration directory must have a row in TABLE_CLASSES.
 */
export const RETIRED_TABLES: readonly string[] = [
  'audit_signatures', 'bpmn_deployments', 'config_history', 'connection_metrics', 'data_source_credentials',
  'data_source_schemas', 'data_sync_history', 'data_sync_jobs', 'event_dead_letters', 'event_handlers', 'event_queue',
  'execution_jobs', 'external_tables', 'plugin_manifests', 'query_cache', 'query_history', 'query_templates',
  'sandbox_metrics', 'sandbox_pools', 'script_execution_security', 'script_executions', 'script_templates',
  'script_validations', 'secret_access_logs', 'secrets', 'security_policies', 'templates', 'view_configs',
  'workflow_incidents', 'workflow_tokens', 'your_table_name',
]

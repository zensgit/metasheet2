\set ON_ERROR_STOP 1
INSERT INTO users (id, email, name, password_hash) SELECT 'u' || g, 'u' || g || '@example.test', '用户 ' || g, 'x' FROM generate_series(1, 50) g;
INSERT INTO audit_logs (event_type, event_category, action, user_id) SELECT 'LOGIN', 'AUTH', 'login', NULL FROM generate_series(1, 200);
INSERT INTO data_sources (id, name, type, config, owner_id) VALUES ('ds-pg', '备料只读库', 'postgres', '{}', 'u1'), ('ds-my', 'MySQL 核对', 'mysql', '{}', 'u2');
INSERT INTO integration_external_systems (id, tenant_id, name, kind, role, status, config) VALUES
  ('sys-read', 'default', '备料视图', 'data-source:sql-readonly', 'source', 'inactive', '{"dataSourceId":"ds-pg","dataSourceOwnerId":"u1"}'),
  ('sys-error', 'default', '旧接口', 'data-source:sql-readonly', 'source', 'error', '{"dataSourceId":"ds-my","dataSourceOwnerId":"u2"}'),
  ('sys-set', 'default', '项目清单', 'http', 'source', 'inactive', '{}');
INSERT INTO integration_read_source_configs (id, tenant_id, system_id, object, mode, config, content_key, version, status)
  VALUES ('cfg-1', 'default', 'sys-read', 'public.orders', 'list_page', '{}', 'k1', 1, 'approved');
INSERT INTO automation_rules (id, sheet_id, name, trigger_type, trigger_config, action_type) VALUES ('rule-old', 'sheet-1', '每天核对', 'schedule.cron', '{"expression":"0 8 * * *","cron":"0 9 * * *"}', 'send_notification');
BEGIN;
SET LOCAL session_replication_role = replica;
INSERT INTO attendance_scheduled_run_targets (org_id, run_id, work_date, ordinal, user_id, target_kind, operation_id)
  SELECT 'default', r, DATE '2026-12-01', 0, u, 'generate', attendance_w4_uuidv5('e4363171-f53f-47d7-a074-607ef3fad391'::uuid, attendance_w4_scheduled_name_bytes(r, u, DATE '2026-12-01'))
  FROM (SELECT gen_random_uuid() AS r, gen_random_uuid() AS u) x;
INSERT INTO attendance_scheduled_runs (run_id, org_id, entrypoint, initiator, work_date, generation, accepted_write_posture, target_set_fingerprint, expected_user_count, review_count)
  SELECT run_id, org_id, 'scheduled', 'cron', work_date, 1, 'shadow', repeat('a', 64), 1, 0 FROM attendance_scheduled_run_targets;
COMMIT;

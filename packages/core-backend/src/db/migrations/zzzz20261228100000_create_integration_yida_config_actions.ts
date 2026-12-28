import { sql, type Kysely } from 'kysely'

// Same timestamp and immutability policy as send_retry_events. Historical
// identities survive account removal. There is deliberately no payload column.
export const YIDA_CONFIG_ACTIONS_UP_SQL = `
CREATE TABLE integration_yida_config_actions (
  id TEXT PRIMARY KEY CHECK (id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 128),
  owner_id TEXT NOT NULL CHECK (length(owner_id) BETWEEN 1 AND 128),
  operator_id TEXT NOT NULL CHECK (length(operator_id) BETWEEN 1 AND 128),
  action TEXT NOT NULL CHECK (action IN (
    'register_target','save_setting','enable_setting','disable_setting',
    'create_connection','replace_connection','revoke_connection','change_credential',
    'start_reconciliation','finish_reconciliation_step','abandon_reconciliation',
    'save_setup_draft','discard_setup_draft','initialize'
  )),
  target_ref TEXT REFERENCES integration_yida_approved_target(target_ref) ON DELETE RESTRICT,
  connection_id TEXT REFERENCES integration_yida_saved_connections(connection_id) ON DELETE RESTRICT,
  result_version INTEGER NOT NULL CHECK (result_version > 0),
  command_id TEXT CHECK (command_id ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'),
  outcome TEXT NOT NULL CHECK (outcome IN ('committed','started')),
  run_updated_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  CHECK ((run_updated_at IS NOT NULL) = (action='abandon_reconciliation')),
  CHECK ((outcome='started') = (action IN ('start_reconciliation','finish_reconciliation_step','abandon_reconciliation'))),
  CHECK ((connection_id IS NOT NULL) = (action IN ('create_connection','replace_connection','revoke_connection'))),
  CHECK ((target_ref IS NULL) = (action IN ('create_connection','replace_connection','revoke_connection','save_setup_draft','discard_setup_draft'))),
  CHECK (command_id IS NOT NULL OR (outcome='committed' AND action NOT IN ('initialize','register_target','change_credential')))
);
CREATE INDEX yida_config_actions_recent ON integration_yida_config_actions (tenant_id, created_at DESC, id DESC);
-- Reconciliation attempts belong to the operator at a particular cursor.
-- A resume updates the run even when no page has advanced since the last abort.
CREATE UNIQUE INDEX yida_config_actions_command ON integration_yida_config_actions
  (tenant_id, action, command_id, (COALESCE(target_ref,'')),
   (CASE WHEN outcome='started' THEN operator_id ELSE '' END),
   (CASE WHEN action IN ('finish_reconciliation_step','abandon_reconciliation') THEN result_version ELSE 0 END),
   (COALESCE(run_updated_at, '-infinity'::timestamptz)))
  WHERE command_id IS NOT NULL;
CREATE TRIGGER trg_yida_config_actions_immutable BEFORE INSERT OR UPDATE OR DELETE ON integration_yida_config_actions
  FOR EACH ROW EXECUTE FUNCTION integration_yida_send_approval_immutable_guard();
CREATE TRIGGER trg_yida_config_actions_truncate BEFORE TRUNCATE ON integration_yida_config_actions
  FOR EACH STATEMENT EXECUTE FUNCTION integration_yida_send_approval_immutable_guard();
REVOKE ALL ON TABLE integration_yida_config_actions FROM PUBLIC;
`

export const YIDA_CONFIG_ACTIONS_DOWN_SQL = `
DO $$
BEGIN
  LOCK TABLE integration_yida_config_actions IN ACCESS EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM integration_yida_config_actions) THEN
    RAISE EXCEPTION 'YIDA_CONFIG_ACTIONS_PRESENT' USING ERRCODE = '55000';
  END IF;
  DROP TABLE integration_yida_config_actions;
END $$;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_CONFIG_ACTIONS_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_CONFIG_ACTIONS_DOWN_SQL).execute(db)
}

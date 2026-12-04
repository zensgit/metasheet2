import { sql, type Kysely } from 'kysely'

/**
 * YiDa saved connections (issue #7066): an owner names an application connection after a read-only
 * 测试连接 succeeded, and picks it again for the next form of the same YiDa application.
 *
 * One row = one tenant's connection to one YiDa application (app_type) under one DingTalk organization. The
 * four credential values (appKey, appSecret, systemToken, userId) live only in material_encrypted, an
 * `enc:` envelope bound to connection_id, tenant_id, app_type and version. The browser only ever receives
 * the id, the name, app_type, organization_id and the two masked hints.
 *
 * Lifecycle: INSERT (version 1, active) -> UPDATE to version + 1 with new material (更换) -> UPDATE to revoked
 * (material erased, terminal). No DELETE / TRUNCATE; identity columns never change. An active name is unique
 * per tenant. Written only by the host saved-connection runtime, which is default OFF behind
 * INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED (exact 'true').
 *
 * It is not a send authority: sealing a target still copies the material into its own generation-1 record,
 * and sending keeps its own switch and approvals.
 *
 * down() refuses while any row exists (a revoked row is the evidence that a connection was withdrawn).
 */

export const YIDA_SAVED_CONNECTIONS_DOWN_REFUSED_CODE = 'YIDA_SAVED_CONNECTION_ROWS_PRESENT'

export const YIDA_SAVED_CONNECTIONS_UP_SQL = `
CREATE TABLE IF NOT EXISTS integration_yida_saved_connections (
  connection_id TEXT PRIMARY KEY CHECK (connection_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'),
  tenant_id TEXT NOT NULL CHECK (length(tenant_id) BETWEEN 1 AND 128),
  created_by TEXT NOT NULL CHECK (length(created_by) BETWEEN 1 AND 128),
  updated_by TEXT NOT NULL CHECK (length(updated_by) BETWEEN 1 AND 128),
  name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 64),
  app_type TEXT NOT NULL CHECK (app_type ~ '^[A-Za-z0-9_-]{1,128}$'),
  organization_id TEXT NOT NULL CHECK (length(organization_id) BETWEEN 1 AND 128),
  app_key_hint TEXT NOT NULL CHECK (length(app_key_hint) BETWEEN 1 AND 32),
  executor_hint TEXT NOT NULL CHECK (length(executor_hint) BETWEEN 1 AND 32),
  version INTEGER NOT NULL CHECK (version BETWEEN 1 AND 2147483647),
  status TEXT NOT NULL CHECK (status IN ('active', 'revoked')),
  material_encrypted TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  revoked_at TIMESTAMPTZ,
  CONSTRAINT integration_yida_saved_connection_shape CHECK (
    (status = 'active' AND revoked_at IS NULL AND material_encrypted IS NOT NULL
      AND length(material_encrypted) BETWEEN 5 AND 262144 AND material_encrypted LIKE 'enc:%')
    OR (status = 'revoked' AND revoked_at IS NOT NULL AND material_encrypted IS NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_integration_yida_saved_connection_active_name
  ON integration_yida_saved_connections (tenant_id, name) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_integration_yida_saved_connection_tenant
  ON integration_yida_saved_connections (tenant_id, status);

CREATE OR REPLACE FUNCTION integration_yida_saved_connection_guard() RETURNS trigger
LANGUAGE plpgsql AS $yida_saved_connection$
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'YIDA_SAVED_CONNECTION_IMMUTABLE' USING ERRCODE = '55000'; END IF;
  IF TG_OP = 'INSERT' THEN
    IF NEW.version IS DISTINCT FROM 1 OR NEW.status IS DISTINCT FROM 'active' THEN
      RAISE EXCEPTION 'YIDA_SAVED_CONNECTION_TRANSITION' USING ERRCODE = '55000';
    END IF;
    NEW.created_at := NOW();
    NEW.updated_at := NOW();
    RETURN NEW;
  END IF;
  IF OLD.connection_id IS DISTINCT FROM NEW.connection_id
    OR OLD.tenant_id IS DISTINCT FROM NEW.tenant_id
    OR OLD.created_by IS DISTINCT FROM NEW.created_by
    OR OLD.app_type IS DISTINCT FROM NEW.app_type
    OR OLD.created_at IS DISTINCT FROM NEW.created_at THEN
    RAISE EXCEPTION 'YIDA_SAVED_CONNECTION_IMMUTABLE' USING ERRCODE = '55000';
  END IF;
  IF NOT (
    (OLD.status = 'active' AND NEW.status = 'active' AND NEW.version::bigint = OLD.version::bigint + 1)
    OR (OLD.status = 'active' AND NEW.status = 'revoked' AND NEW.version = OLD.version
      AND NEW.name = OLD.name AND NEW.organization_id = OLD.organization_id)
  ) THEN RAISE EXCEPTION 'YIDA_SAVED_CONNECTION_TRANSITION' USING ERRCODE = '55000'; END IF;
  NEW.updated_at := NOW();
  RETURN NEW;
END;
$yida_saved_connection$;
DROP TRIGGER IF EXISTS trg_integration_yida_saved_connection_guard ON integration_yida_saved_connections;
CREATE TRIGGER trg_integration_yida_saved_connection_guard
  BEFORE INSERT OR UPDATE OR DELETE ON integration_yida_saved_connections
  FOR EACH ROW EXECUTE FUNCTION integration_yida_saved_connection_guard();

CREATE OR REPLACE FUNCTION integration_yida_saved_connection_truncate_guard() RETURNS trigger
LANGUAGE plpgsql AS $yida_saved_connection_truncate$
BEGIN
  RAISE EXCEPTION 'YIDA_SAVED_CONNECTION_IMMUTABLE' USING ERRCODE = '55000';
END;
$yida_saved_connection_truncate$;
DROP TRIGGER IF EXISTS trg_integration_yida_saved_connection_truncate ON integration_yida_saved_connections;
CREATE TRIGGER trg_integration_yida_saved_connection_truncate
  BEFORE TRUNCATE ON integration_yida_saved_connections
  FOR EACH STATEMENT EXECUTE FUNCTION integration_yida_saved_connection_truncate_guard();
REVOKE ALL ON TABLE integration_yida_saved_connections FROM PUBLIC;
`

export const YIDA_SAVED_CONNECTIONS_DOWN_SQL = `
DO $yida_saved_connections_down$
BEGIN
  IF to_regclass('integration_yida_saved_connections') IS NOT NULL
    AND EXISTS (SELECT 1 FROM integration_yida_saved_connections) THEN
    RAISE EXCEPTION '${YIDA_SAVED_CONNECTIONS_DOWN_REFUSED_CODE}' USING ERRCODE = '55000';
  END IF;
END;
$yida_saved_connections_down$;
DROP TABLE IF EXISTS integration_yida_saved_connections;
DROP FUNCTION IF EXISTS integration_yida_saved_connection_guard();
DROP FUNCTION IF EXISTS integration_yida_saved_connection_truncate_guard();
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_SAVED_CONNECTIONS_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_SAVED_CONNECTIONS_DOWN_SQL).execute(db)
}

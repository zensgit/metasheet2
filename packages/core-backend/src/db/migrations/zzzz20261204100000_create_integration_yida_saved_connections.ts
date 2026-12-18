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
 * Lifecycle (enforced by the host runtime, which is the only writer): INSERT version 1 active -> UPDATE to
 * version + 1 with new material (更换) -> UPDATE to revoked with the material erased (terminal). The CHECK
 * constraints pin every shape; identity columns are not part of any UPDATE statement. No code path deletes
 * or truncates a row, and PUBLIC keeps no privilege on the table.
 *
 * NOT a send authority: sealing a target still copies the material into its own generation-1 record, and
 * sending keeps its own switch and approvals. Default OFF behind INTEGRATION_YIDA_SAVED_CONNECTIONS_ENABLED.
 *
 * No public function is created here: the authorization-operation fence pins every public function by
 * digest, so this table stays a plain catalog addition (constraints and indexes only).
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
  -- One live shape: an active row always carries its sealed material; a revoked row never does.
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
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_SAVED_CONNECTIONS_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_SAVED_CONNECTIONS_DOWN_SQL).execute(db)
}

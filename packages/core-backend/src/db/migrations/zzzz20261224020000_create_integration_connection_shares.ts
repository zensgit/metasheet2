import { sql, type Kysely } from 'kysely'

/**
 * iPaaS C2a: an owner lets others in the tenant use approved reads of one connection. `connection_id` is the connection
 * the owner agreed to share, so moving the system to another one ends the grant. Revoked rows are kept.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS integration_connection_shares (
      id            TEXT PRIMARY KEY,
      tenant_id     TEXT NOT NULL,
      system_id     TEXT NOT NULL REFERENCES integration_external_systems(id) ON DELETE CASCADE,
      owner_id      TEXT NOT NULL,
      connection_id TEXT NOT NULL,
      scope         TEXT NOT NULL CHECK (scope = 'tenant'),
      created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      revoked_at    TIMESTAMPTZ,
      revoked_by    TEXT
    )
  `.execute(db)
  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS integration_connection_shares_active
      ON integration_connection_shares (tenant_id, system_id) WHERE revoked_at IS NULL
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS integration_connection_shares`.execute(db)
}

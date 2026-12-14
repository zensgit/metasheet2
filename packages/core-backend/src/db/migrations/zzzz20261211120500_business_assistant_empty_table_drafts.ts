import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE business_assistant_empty_table_drafts (
      id uuid PRIMARY KEY,
      actor_id text NOT NULL,
      tenant_id text,
      base_id text NOT NULL,
      version integer NOT NULL CHECK (version = 1),
      definition jsonb,
      target_stamp text,
      expires_at timestamptz NOT NULL,
      sheet_id text,
      view_id text,
      CHECK (
        (definition IS NOT NULL AND target_stamp IS NOT NULL AND sheet_id IS NULL AND view_id IS NULL)
        OR (definition IS NULL AND target_stamp IS NULL AND sheet_id IS NOT NULL AND view_id IS NOT NULL)
      )
    )
  `.execute(db)
  await sql`CREATE INDEX business_assistant_pending_draft_expiry
    ON business_assistant_empty_table_drafts (expires_at) WHERE sheet_id IS NULL`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE business_assistant_empty_table_drafts`.execute(db)
}

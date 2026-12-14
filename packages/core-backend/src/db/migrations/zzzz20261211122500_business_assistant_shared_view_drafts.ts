import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE TABLE business_assistant_shared_view_drafts (
    id uuid PRIMARY KEY, actor_id text NOT NULL, tenant_id text NOT NULL, sheet_id text NOT NULL,
    version integer NOT NULL CHECK (version = 1), expires_at timestamptz NOT NULL, definition jsonb,
    source_stamp text, view_id text,
    CHECK ((definition IS NOT NULL AND source_stamp IS NOT NULL AND view_id IS NULL)
      OR (definition IS NULL AND source_stamp IS NULL AND view_id IS NOT NULL))
  )`.execute(db)
  await sql`CREATE INDEX business_assistant_shared_view_draft_expiry
    ON business_assistant_shared_view_drafts(expires_at) WHERE view_id IS NULL`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE business_assistant_shared_view_drafts`.execute(db)
}

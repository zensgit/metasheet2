import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE business_assistant_follow_up_drafts (
      id uuid PRIMARY KEY,
      actor_id text NOT NULL,
      tenant_id text NOT NULL CHECK (tenant_id <> ''),
      base_id text NOT NULL,
      expires_at timestamptz NOT NULL,
      definition jsonb,
      sheet_id text,
      view_id text,
      CHECK ((definition IS NOT NULL AND sheet_id IS NULL AND view_id IS NULL)
        OR (definition IS NULL AND sheet_id IS NOT NULL AND view_id IS NOT NULL))
    )
  `.execute(db)
  await sql`CREATE INDEX business_assistant_follow_up_expiry ON business_assistant_follow_up_drafts (expires_at)
    WHERE sheet_id IS NULL`.execute(db)
  await sql`
    CREATE TABLE business_assistant_follow_up_tables (
      sheet_id text PRIMARY KEY REFERENCES meta_sheets(id) ON DELETE CASCADE,
      view_id text UNIQUE NOT NULL REFERENCES meta_views(id) ON DELETE CASCADE,
      tenant_id text NOT NULL CHECK (tenant_id <> ''),
      actor_id text NOT NULL,
      source jsonb NOT NULL,
      disclosure jsonb NOT NULL,
      field_ids jsonb NOT NULL
    )
  `.execute(db)
  // Work notes survive source recycling. The server validates the original source incarnation on every read.
  await sql`
    CREATE TABLE business_assistant_follow_up_items (
      id uuid PRIMARY KEY,
      sheet_id text NOT NULL REFERENCES business_assistant_follow_up_tables(sheet_id) ON DELETE CASCADE,
      source_record_id text NOT NULL,
      position integer NOT NULL CHECK (position >= 0),
      status text NOT NULL DEFAULT '待处理' CHECK (status IN ('待处理','跟进中','已完成')),
      owner text NOT NULL DEFAULT '',
      note text NOT NULL DEFAULT '',
      version integer NOT NULL DEFAULT 1 CHECK (version > 0),
      UNIQUE (sheet_id,source_record_id), UNIQUE (sheet_id,position)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM business_assistant_follow_up_items) THEN
      RAISE EXCEPTION 'BUSINESS_ASSISTANT_FOLLOW_UP_ITEMS_PRESENT';
    END IF;
  END $$`.execute(db)
  await sql`DROP TABLE business_assistant_follow_up_items`.execute(db)
  await sql`DROP TABLE business_assistant_follow_up_tables`.execute(db)
  await sql`DROP TABLE business_assistant_follow_up_drafts`.execute(db)
}

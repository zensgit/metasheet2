import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE TABLE directory_web_login (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    integration_id uuid NOT NULL REFERENCES directory_integrations(id) ON DELETE RESTRICT,
    org_id text NOT NULL, corp_id text NOT NULL, app_key text NOT NULL, redirect_uri text NOT NULL,
    revision uuid NOT NULL DEFAULT gen_random_uuid(), updated_by text NOT NULL
  )`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE directory_web_login`.execute(db)
}

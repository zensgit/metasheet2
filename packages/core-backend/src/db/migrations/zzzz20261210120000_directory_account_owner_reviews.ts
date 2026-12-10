import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`CREATE TABLE directory_account_owner_reviews (
    target_integration_id uuid NOT NULL REFERENCES directory_integrations(id) ON DELETE CASCADE,
    account_id uuid NOT NULL REFERENCES directory_accounts(id) ON DELETE CASCADE,
    source_integration_id uuid NOT NULL REFERENCES directory_integrations(id) ON DELETE CASCADE,
    org_id text NOT NULL,
    corp_id text NOT NULL,
    key_digest bytea NOT NULL,
    last_run_id uuid REFERENCES directory_sync_runs(id) ON DELETE SET NULL,
    retained_by text,
    PRIMARY KEY (target_integration_id, account_id),
    CHECK (target_integration_id <> source_integration_id)
  )`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Removing a confirmed decision would silently put a reviewed member back in the queue.
  await sql`DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM directory_account_owner_reviews WHERE retained_by IS NOT NULL) THEN
      RAISE EXCEPTION 'Retained directory ownership decisions must be preserved';
    END IF;
  END $$`.execute(db)
  await sql`DROP TABLE directory_account_owner_reviews`.execute(db)
}

import { sql, type Kysely } from 'kysely'

/** Associations are live sheet settings. Sent batches keep their own immutable snapshots. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE multitable_batch_workflow_links (
      sheet_id text PRIMARY KEY REFERENCES meta_sheets(id) ON DELETE CASCADE,
      version integer NOT NULL CHECK (version > 0),
      links jsonb NOT NULL CHECK (jsonb_typeof(links) = 'array'),
      updated_by text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    LOCK TABLE multitable_batch_workflow_links, multitable_batch_pushes IN ACCESS EXCLUSIVE MODE;
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM multitable_batch_workflow_links WHERE links <> '[]'::jsonb)
         OR EXISTS (SELECT 1 FROM multitable_batch_pushes WHERE workflow_config ? 'templateLink') THEN
        RAISE EXCEPTION 'Cannot downgrade while associated workflows or their batches exist';
      END IF;
    END $$;
    DROP TABLE multitable_batch_workflow_links;
  `.execute(db)
}

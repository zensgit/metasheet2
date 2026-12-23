import { sql, type Kysely } from 'kysely'

/**
 * Pending batch-workflow proposals for a sheet installed from a custom template.
 * Additive. The down migration refuses to drop the table while any proposal row remains.
 * definition_id is intentionally not a foreign key: a later republish must leave the frozen
 * id in place so review can see that the publication changed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE multitable_batch_config_proposals (
      sheet_id text PRIMARY KEY REFERENCES meta_sheets(id) ON DELETE CASCADE,
      proposal jsonb NOT NULL CHECK (jsonb_typeof(proposal) = 'object'),
      template_id text,
      descriptor_version integer NOT NULL DEFAULT 1 CHECK (descriptor_version = 1),
      definition_id text,
      created_at timestamptz NOT NULL DEFAULT now()
    );
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    LOCK TABLE multitable_batch_config_proposals IN ACCESS EXCLUSIVE MODE;
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM multitable_batch_config_proposals) THEN
        RAISE EXCEPTION 'Cannot drop multitable_batch_config_proposals while pending proposals exist';
      END IF;
    END $$;
    DROP TABLE multitable_batch_config_proposals;
  `.execute(db)
}

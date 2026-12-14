import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE multitable_batch_result_configs (
      sheet_id text PRIMARY KEY,
      fields jsonb NOT NULL DEFAULT '[]',
      version integer NOT NULL DEFAULT 1,
      updated_by text NOT NULL,
      updated_at timestamptz NOT NULL DEFAULT now()
    );
    ALTER TABLE multitable_batch_push_groups ADD COLUMN result_fields jsonb NOT NULL DEFAULT '[]';
    CREATE TABLE multitable_batch_results (
      operation_id uuid NOT NULL,
      record_id text NOT NULL,
      group_id uuid NOT NULL REFERENCES multitable_batch_push_groups(id),
      node_key text NOT NULL,
      entry_epoch integer NOT NULL,
      actor_id text NOT NULL,
      request jsonb NOT NULL,
      saved_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY(operation_id,record_id)
    );
    CREATE INDEX multitable_batch_results_round ON multitable_batch_results(group_id,node_key,entry_epoch,record_id);
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    LOCK TABLE multitable_batch_result_configs, multitable_batch_results, multitable_batch_push_groups IN ACCESS EXCLUSIVE MODE;
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM multitable_batch_result_configs)
        OR EXISTS (SELECT 1 FROM multitable_batch_results)
        OR EXISTS (SELECT 1 FROM multitable_batch_push_groups WHERE result_fields <> '[]'::jsonb) THEN
        RAISE EXCEPTION 'Cannot downgrade after batch result configuration or handling';
      END IF;
    END $$;
    DROP TABLE multitable_batch_results;
    DROP TABLE multitable_batch_result_configs;
    ALTER TABLE multitable_batch_push_groups DROP COLUMN result_fields;
  `.execute(db)
}

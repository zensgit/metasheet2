import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE multitable_batch_result_configs ADD COLUMN handler_results jsonb
      CHECK (handler_results IS NULL OR jsonb_typeof(handler_results) = 'object');
    ALTER TABLE multitable_batch_push_groups ADD COLUMN handler_results jsonb
      CHECK (handler_results IS NULL OR jsonb_typeof(handler_results) = 'object');
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    LOCK TABLE multitable_batch_result_configs, multitable_batch_push_groups IN ACCESS EXCLUSIVE MODE;
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM multitable_batch_result_configs WHERE handler_results IS NOT NULL)
        OR EXISTS (SELECT 1 FROM multitable_batch_push_groups WHERE handler_results IS NOT NULL) THEN
        RAISE EXCEPTION 'Cannot downgrade after per-handler batch result configuration or snapshots';
      END IF;
    END $$;
    ALTER TABLE multitable_batch_push_groups DROP COLUMN handler_results;
    ALTER TABLE multitable_batch_result_configs DROP COLUMN handler_results;
  `.execute(db)
}

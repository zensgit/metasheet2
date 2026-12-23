import { sql, type Kysely } from 'kysely'
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE multitable_batch_result_configs ADD COLUMN workflow jsonb NOT NULL DEFAULT '{}';
    ALTER TABLE multitable_batch_pushes ADD COLUMN workflow_config jsonb NOT NULL DEFAULT '{}';
    ALTER TABLE multitable_batch_push_groups ADD COLUMN owner_ids jsonb;
  `.execute(db)
}
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    LOCK TABLE multitable_batch_result_configs, multitable_batch_pushes, multitable_batch_push_groups IN ACCESS EXCLUSIVE MODE;
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM multitable_batch_result_configs WHERE workflow <> '{}'::jsonb)
        OR EXISTS (SELECT 1 FROM multitable_batch_pushes WHERE workflow_config <> '{}'::jsonb)
        OR EXISTS (SELECT 1 FROM multitable_batch_push_groups WHERE owner_ids IS NOT NULL AND owner_ids <> 'null'::jsonb) THEN
        RAISE EXCEPTION 'Cannot downgrade after batch workflow configuration or owner snapshots';
      END IF;
    END $$;
    ALTER TABLE multitable_batch_push_groups DROP COLUMN owner_ids;
    ALTER TABLE multitable_batch_pushes DROP COLUMN workflow_config;
    ALTER TABLE multitable_batch_result_configs DROP COLUMN workflow;
  `.execute(db)
}

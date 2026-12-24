import { sql, type Kysely } from 'kysely'

// A short history of the active configuration belongs to its registration. No
// backfill from audit metadata: a version number cannot reconstruct old settings.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE public.integration_stock_prep_project_target
      ADD COLUMN material_change_rules_history jsonb NOT NULL DEFAULT '[]'::jsonb,
      ADD CONSTRAINT stock_prep_material_change_rules_history_state CHECK (
        CASE WHEN jsonb_typeof(material_change_rules_history) = 'array' THEN
          jsonb_array_length(material_change_rules_history)
            <= LEAST(10, GREATEST(material_change_rules_version - 1, 0))
        ELSE FALSE END
      )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE public.integration_stock_prep_project_target IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (
        SELECT 1 FROM public.integration_stock_prep_project_target WHERE material_change_rules_history <> '[]'::jsonb
      ) THEN
        RAISE EXCEPTION 'STOCK_PREP_MATERIAL_RULE_HISTORY_PRESENT' USING ERRCODE = '55000';
      END IF;
      ALTER TABLE public.integration_stock_prep_project_target
        DROP CONSTRAINT stock_prep_material_change_rules_history_state,
        DROP COLUMN material_change_rules_history;
    END $$
  `.execute(db)
}

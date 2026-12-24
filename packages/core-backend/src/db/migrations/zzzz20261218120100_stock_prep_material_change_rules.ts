import { sql, type Kysely } from 'kysely'

// One preview configuration per registration. Archiving preserves it, deletion retires it.
// NULL + version zero denotes the standard preset with no saved plans.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE public.integration_stock_prep_project_target
      ADD COLUMN material_change_rules jsonb,
      ADD COLUMN material_change_rules_version integer NOT NULL DEFAULT 0,
      ADD CONSTRAINT stock_prep_material_change_rules_state CHECK (
        (material_change_rules_version = 0 AND material_change_rules IS NULL)
        OR (material_change_rules_version > 0 AND material_change_rules IS NOT NULL
            AND jsonb_typeof(material_change_rules) = 'object')
      )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Keep the emptiness check and DROP under the same lock, even on a busy installation.
  await sql`
    DO $$
    BEGIN
      LOCK TABLE public.integration_stock_prep_project_target IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (
        SELECT 1 FROM public.integration_stock_prep_project_target WHERE material_change_rules_version > 0
      ) THEN
        RAISE EXCEPTION 'STOCK_PREP_MATERIAL_CHANGE_RULES_PRESENT' USING ERRCODE = '55000';
      END IF;
      ALTER TABLE public.integration_stock_prep_project_target
        DROP CONSTRAINT stock_prep_material_change_rules_state,
        DROP COLUMN material_change_rules_version,
        DROP COLUMN material_change_rules;
    END $$
  `.execute(db)
}

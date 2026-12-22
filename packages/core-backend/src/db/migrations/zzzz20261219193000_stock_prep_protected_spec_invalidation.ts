import { sql, type Kysely } from 'kysely'

// A department completed the original row after confirmation, before any execution.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE public.integration_stock_prep_change_plan
      DROP CONSTRAINT integration_stock_prep_change_plan_invalidated_reason_check,
      ADD CONSTRAINT integration_stock_prep_change_plan_invalidated_reason_check
        CHECK (invalidated_reason IS NULL OR invalidated_reason IN ('source_changed', 'execution_failed', 'protected_spec_change'));
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE public.integration_stock_prep_change_plan IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (
        SELECT 1 FROM public.integration_stock_prep_change_plan WHERE invalidated_reason = 'protected_spec_change'
      ) THEN
        RAISE EXCEPTION 'STOCK_PREP_PROTECTED_SPEC_INVALIDATIONS_PRESENT' USING ERRCODE = '55000';
      END IF;
      ALTER TABLE public.integration_stock_prep_change_plan
        DROP CONSTRAINT integration_stock_prep_change_plan_invalidated_reason_check,
        ADD CONSTRAINT integration_stock_prep_change_plan_invalidated_reason_check
          CHECK (invalidated_reason IS NULL OR invalidated_reason IN ('source_changed', 'execution_failed'));
    END $$;
  `.execute(db)
}

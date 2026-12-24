import { sql, type Kysely } from 'kysely'

// Keep partial dispatch distinguishable from confirmation of an entire change plan.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE public.integration_stock_prep_refresh_hold
      DROP CONSTRAINT integration_stock_prep_refresh_hold_resolution_check,
      ADD CONSTRAINT integration_stock_prep_refresh_hold_resolution_check
        CHECK (resolution IS NULL OR resolution IN (
          'continuation_confirmed', 'continuation_ended', 'change_plan_confirmed',
          'superseded_by_computation', 'runbook_closed', 'selected_append_applied'
        ));
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE public.integration_stock_prep_refresh_hold IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (
        SELECT 1 FROM public.integration_stock_prep_refresh_hold WHERE resolution = 'selected_append_applied'
      ) THEN
        RAISE EXCEPTION 'STOCK_PREP_SELECTED_HOLD_RESOLUTIONS_PRESENT' USING ERRCODE = '55000';
      END IF;
      ALTER TABLE public.integration_stock_prep_refresh_hold
        DROP CONSTRAINT integration_stock_prep_refresh_hold_resolution_check,
        ADD CONSTRAINT integration_stock_prep_refresh_hold_resolution_check
          CHECK (resolution IS NULL OR resolution IN (
            'continuation_confirmed', 'continuation_ended', 'change_plan_confirmed',
            'superseded_by_computation', 'runbook_closed'
          ));
    END $$;
  `.execute(db)
}

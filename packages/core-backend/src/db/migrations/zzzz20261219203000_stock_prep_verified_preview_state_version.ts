import { sql, type Kysely } from 'kysely'

// Positive values preserve the last observation in a verified sequence. Zero marks a
// checked archive without such a sequence; a legacy archive retains its NULL value.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE public.integration_stock_prep_selected_source
      ADD COLUMN verified_preview_state_version bigint
      CHECK (verified_preview_state_version BETWEEN 0 AND 9007199254740991)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Re-adding the column would turn even an explicitly unverified (zero) receipt into a legacy NULL.
  await sql`
    DO $$
    BEGIN
      LOCK TABLE public.integration_stock_prep_selected_source IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (
        SELECT 1 FROM public.integration_stock_prep_selected_source
        WHERE verified_preview_state_version IS NOT NULL
      ) THEN
        RAISE EXCEPTION 'STOCK_PREP_VERIFIED_PREVIEW_STATE_PRESENT' USING ERRCODE = '55000';
      END IF;
      ALTER TABLE public.integration_stock_prep_selected_source
        DROP COLUMN verified_preview_state_version;
    END $$
  `.execute(db)
}

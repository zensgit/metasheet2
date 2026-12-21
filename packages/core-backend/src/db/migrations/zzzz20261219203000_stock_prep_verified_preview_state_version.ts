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
  // Discard only the future proof of continuity. Retain the original receipt and decision audit.
  await sql`
    ALTER TABLE public.integration_stock_prep_selected_source
      DROP COLUMN verified_preview_state_version
  `.execute(db)
}

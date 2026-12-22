import { sql, type Kysely } from 'kysely'

// An immutable lookup from a hold lifetime to its original full source receipt.
// Older receipts have no trustworthy membership list and are never backfilled.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE public.integration_stock_prep_selected_source_member (
      registration_id text NOT NULL,
      state_id text NOT NULL,
      hold_id text NOT NULL CHECK (octet_length(hold_id) BETWEEN 1 AND 255),
      source_content_digest text NOT NULL,
      occurrence_digest text NOT NULL,
      PRIMARY KEY (registration_id, state_id, hold_id, source_content_digest),
      FOREIGN KEY (registration_id, state_id, occurrence_digest, source_content_digest)
        REFERENCES public.integration_stock_prep_selected_source
          (registration_id, state_id, occurrence_digest, source_content_digest)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$ BEGIN
      LOCK TABLE public.integration_stock_prep_selected_source_member IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM public.integration_stock_prep_selected_source_member) THEN
        RAISE EXCEPTION 'Cannot drop retained selected source members';
      END IF;
      DROP TABLE public.integration_stock_prep_selected_source_member;
    END $$
  `.execute(db)
}

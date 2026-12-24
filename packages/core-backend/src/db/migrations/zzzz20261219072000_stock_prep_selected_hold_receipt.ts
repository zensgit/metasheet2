import { sql, type Kysely } from 'kysely'

// The append ledger is historical. A hold can be resolved later, or its project
// rebuilt, without erasing the source and decision that authorized this effect.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE public.integration_stock_prep_selected_hold_receipt (
      registration_id text NOT NULL,
      operation_id uuid NOT NULL,
      hold_id text NOT NULL CHECK (octet_length(hold_id) BETWEEN 1 AND 255),
      hold_fingerprint text NOT NULL CHECK (hold_fingerprint <> ''),
      prior_record_id text NOT NULL CHECK (prior_record_id <> ''),
      prior_record_version integer NOT NULL CHECK (prior_record_version > 0),
      state_id text NOT NULL CHECK (state_id <> ''),
      state_version integer NOT NULL CHECK (state_version > 0),
      decision_version integer NOT NULL CHECK (decision_version >= 0),
      generation_token text NOT NULL CHECK (generation_token <> ''),
      source_content_digest text NOT NULL CHECK (source_content_digest <> ''),
      hold_set_fingerprint text NOT NULL CHECK (hold_set_fingerprint <> ''),
      plan_fingerprint text NOT NULL CHECK (plan_fingerprint <> ''),
      committed_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (registration_id, hold_id),
      UNIQUE (registration_id, operation_id),
      FOREIGN KEY (registration_id, operation_id)
        REFERENCES public.integration_stock_prep_selected_append_receipt (registration_id, operation_id)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE public.integration_stock_prep_selected_hold_receipt IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM public.integration_stock_prep_selected_hold_receipt) THEN
        RAISE EXCEPTION 'STOCK_PREP_SELECTED_HOLD_RECEIPTS_PRESENT' USING ERRCODE = '55000';
      END IF;
      DROP TABLE public.integration_stock_prep_selected_hold_receipt;
    END $$
  `.execute(db)
}

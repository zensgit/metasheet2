import { sql, type Kysely } from 'kysely'

// One operation spends one archived source occurrence and one hold lifetime.
// Keep the complete comparison, including the rows that were explicitly retained.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE public.integration_stock_prep_selected_reduction_receipt (
      registration_id text NOT NULL CHECK (octet_length(registration_id) BETWEEN 1 AND 255),
      operation_id uuid NOT NULL,
      tenant_id text NOT NULL CHECK (octet_length(tenant_id) BETWEEN 1 AND 255),
      project_no text NOT NULL CHECK (octet_length(project_no) BETWEEN 1 AND 255),
      sheet_id text NOT NULL CHECK (octet_length(sheet_id) BETWEEN 1 AND 255),
      actor_id text NOT NULL CHECK (octet_length(actor_id) BETWEEN 1 AND 255),
      request_digest text NOT NULL CHECK (request_digest ~ '^[0-9a-f]{64}$'),
      fingerprint text NOT NULL CHECK (fingerprint ~ '^[0-9a-f]{64}$'),
      hold_id text NOT NULL CHECK (octet_length(hold_id) BETWEEN 1 AND 255),
      hold_fingerprint text NOT NULL CHECK (hold_fingerprint <> ''),
      prior_record_id text NOT NULL CHECK (prior_record_id <> ''),
      prior_record_version integer NOT NULL CHECK (prior_record_version > 0),
      state_id text NOT NULL CHECK (state_id <> ''),
      state_version integer NOT NULL CHECK (state_version > 0),
      decision_version integer NOT NULL CHECK (decision_version >= 0),
      generation_token text NOT NULL CHECK (generation_token <> ''),
      source_content_digest text NOT NULL CHECK (source_content_digest ~ '^[0-9a-f]{32}$'),
      hold_set_fingerprint text NOT NULL CHECK (hold_set_fingerprint <> ''),
      plan_fingerprint text NOT NULL CHECK (plan_fingerprint <> ''),
      source_batch_id text NOT NULL CHECK (octet_length(source_batch_id) BETWEEN 1 AND 255),
      source_line_id text NOT NULL CHECK (octet_length(source_line_id) BETWEEN 1 AND 255),
      source_version bigint NOT NULL CHECK (source_version BETWEEN 1 AND 9007199254740991),
      design_unit text NOT NULL CHECK (octet_length(design_unit) BETWEEN 1 AND 255),
      demand_id text NOT NULL CHECK (octet_length(demand_id) BETWEEN 1 AND 255),
      basis bigint NOT NULL CHECK (basis BETWEEN 1 AND 9007199254740991),
      source_quantity bigint NOT NULL CHECK (source_quantity BETWEEN 1 AND 9007199254740991),
      requested_reduction bigint NOT NULL CHECK (requested_reduction > 0 AND requested_reduction = basis - source_quantity),
      allocations jsonb NOT NULL CHECK (jsonb_typeof(allocations) = 'array' AND jsonb_array_length(allocations) > 0),
      execution_proofs jsonb NOT NULL CHECK (jsonb_typeof(execution_proofs) = 'array' AND jsonb_array_length(execution_proofs) > 0),
      committed_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (registration_id, operation_id),
      UNIQUE (registration_id, hold_id),
      UNIQUE (registration_id, source_batch_id, source_line_id),
      FOREIGN KEY (registration_id, state_id, hold_id, source_content_digest)
        REFERENCES public.integration_stock_prep_selected_source_member
          (registration_id, state_id, hold_id, source_content_digest)
    );

    -- Authorization pins all public functions. Refuse a pre-existing namespace.
    CREATE SCHEMA stock_prep_reduction_guard;
    REVOKE ALL ON SCHEMA stock_prep_reduction_guard FROM PUBLIC;
    CREATE FUNCTION stock_prep_reduction_guard.guard_stock_prep_selected_reductions() RETURNS trigger
      LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
    BEGIN
      RAISE EXCEPTION 'STOCK_PREP_SELECTED_REDUCTIONS_APPEND_ONLY' USING ERRCODE = '55000';
    END $$;
    REVOKE ALL ON FUNCTION stock_prep_reduction_guard.guard_stock_prep_selected_reductions() FROM PUBLIC;
    CREATE TRIGGER stock_prep_selected_reductions_append_only
      BEFORE UPDATE OR DELETE OR TRUNCATE ON public.integration_stock_prep_selected_reduction_receipt
      FOR EACH STATEMENT EXECUTE FUNCTION stock_prep_reduction_guard.guard_stock_prep_selected_reductions();

    ALTER TABLE public.integration_stock_prep_refresh_hold
      DROP CONSTRAINT integration_stock_prep_refresh_hold_resolution_check,
      ADD CONSTRAINT integration_stock_prep_refresh_hold_resolution_check
        CHECK (resolution IS NULL OR resolution IN (
          'continuation_confirmed', 'continuation_ended', 'change_plan_confirmed',
          'superseded_by_computation', 'runbook_closed', 'selected_append_applied', 'selected_reduction_applied'
        ));
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE public.integration_stock_prep_refresh_hold,
        public.integration_stock_prep_selected_reduction_receipt IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM public.integration_stock_prep_selected_reduction_receipt)
        OR EXISTS (SELECT 1 FROM public.integration_stock_prep_refresh_hold WHERE resolution = 'selected_reduction_applied') THEN
        RAISE EXCEPTION 'STOCK_PREP_SELECTED_REDUCTION_RECEIPTS_PRESENT' USING ERRCODE = '55000';
      END IF;
      ALTER TABLE public.integration_stock_prep_refresh_hold
        DROP CONSTRAINT integration_stock_prep_refresh_hold_resolution_check,
        ADD CONSTRAINT integration_stock_prep_refresh_hold_resolution_check
          CHECK (resolution IS NULL OR resolution IN (
            'continuation_confirmed', 'continuation_ended', 'change_plan_confirmed',
            'superseded_by_computation', 'runbook_closed', 'selected_append_applied'
          ));
      DROP TABLE public.integration_stock_prep_selected_reduction_receipt;
      DROP FUNCTION stock_prep_reduction_guard.guard_stock_prep_selected_reductions() RESTRICT;
      DROP SCHEMA stock_prep_reduction_guard RESTRICT;
    END $$
  `.execute(db)
}

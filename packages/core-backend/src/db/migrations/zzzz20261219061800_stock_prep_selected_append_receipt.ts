import { sql, type Kysely } from 'kysely'

// A committed write receipt belongs to a registration lifetime. References to
// mutable project or record rows stay historical if the project is rebuilt.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE public.integration_stock_prep_selected_append_receipt (
      registration_id text NOT NULL CHECK (octet_length(registration_id) BETWEEN 1 AND 255),
      operation_id uuid NOT NULL,
      tenant_id text NOT NULL CHECK (octet_length(tenant_id) BETWEEN 1 AND 255),
      project_no text NOT NULL CHECK (octet_length(project_no) BETWEEN 1 AND 255),
      sheet_id text NOT NULL CHECK (octet_length(sheet_id) BETWEEN 1 AND 255),
      actor_id text NOT NULL CHECK (octet_length(actor_id) BETWEEN 1 AND 255),
      request_fingerprint text NOT NULL CHECK (request_fingerprint ~ '^[0-9a-f]{64}$'),
      source_batch_id text NOT NULL CHECK (octet_length(source_batch_id) BETWEEN 1 AND 255),
      source_line_id text NOT NULL CHECK (octet_length(source_line_id) BETWEEN 1 AND 255),
      source_version bigint NOT NULL CHECK (source_version BETWEEN 1 AND 9007199254740991),
      mode text NOT NULL CHECK (mode IN ('supplement', 'independent')),
      design_unit text NOT NULL CHECK (octet_length(design_unit) BETWEEN 1 AND 255),
      prior_demand_id text NOT NULL CHECK (octet_length(prior_demand_id) BETWEEN 1 AND 255),
      demand_id text NOT NULL CHECK (octet_length(demand_id) BETWEEN 1 AND 255),
      record_key text NOT NULL CHECK (octet_length(record_key) BETWEEN 1 AND 255),
      record_id text NOT NULL CHECK (octet_length(record_id) BETWEEN 1 AND 255),
      record_version integer NOT NULL CHECK (record_version > 0),
      source_quantity bigint NOT NULL CHECK (source_quantity BETWEEN 1 AND 9007199254740991),
      quantity bigint NOT NULL CHECK (quantity BETWEEN 1 AND 9007199254740991),
      committed_at timestamptz NOT NULL DEFAULT now(),
      CONSTRAINT stock_prep_selected_append_operation PRIMARY KEY (registration_id, operation_id),
      CONSTRAINT stock_prep_selected_append_occurrence UNIQUE (registration_id, source_batch_id, source_line_id),
      CONSTRAINT stock_prep_selected_append_key UNIQUE (sheet_id, record_key),
      CONSTRAINT stock_prep_selected_append_record UNIQUE (sheet_id, record_id),
      CONSTRAINT stock_prep_selected_append_demand CHECK (
        (mode = 'supplement' AND demand_id = prior_demand_id AND quantity < source_quantity)
        OR (mode = 'independent' AND demand_id <> prior_demand_id AND quantity = source_quantity)
      )
    )
  `.execute(db)
  await sql`
    CREATE INDEX idx_stock_prep_selected_append_demand
      ON public.integration_stock_prep_selected_append_receipt (registration_id, demand_id)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE public.integration_stock_prep_selected_append_receipt IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM public.integration_stock_prep_selected_append_receipt) THEN
        RAISE EXCEPTION 'STOCK_PREP_SELECTED_APPEND_RECEIPTS_PRESENT' USING ERRCODE = '55000';
      END IF;
      DROP TABLE public.integration_stock_prep_selected_append_receipt;
    END $$
  `.execute(db)
}

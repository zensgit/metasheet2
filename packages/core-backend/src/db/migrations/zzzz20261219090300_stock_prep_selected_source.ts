import { sql, type Kysely } from 'kysely'

// Private expansion and provenance. The standard MVP writer retains the physical draft and its run.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE public.integration_stock_prep_selected_source (
      registration_id text NOT NULL CHECK (octet_length(registration_id) BETWEEN 1 AND 255),
      tenant_id text NOT NULL CHECK (octet_length(tenant_id) BETWEEN 1 AND 255),
      project_no text NOT NULL CHECK (octet_length(project_no) BETWEEN 1 AND 255),
      sheet_id text NOT NULL CHECK (octet_length(sheet_id) BETWEEN 1 AND 255),
      state_id text NOT NULL CHECK (octet_length(state_id) BETWEEN 1 AND 255),
      occurrence_digest text NOT NULL CHECK (occurrence_digest ~ '^[a-f0-9]{64}$'),
      source_content_digest text NOT NULL CHECK (source_content_digest ~ '^[a-f0-9]{32}$'),
      source_binding text NOT NULL CHECK (source_binding ~ '^[a-f0-9]{64}$'),
      source_batch_id text NOT NULL CHECK (octet_length(source_batch_id) BETWEEN 1 AND 255),
      source_version bigint NOT NULL CHECK (source_version BETWEEN 1 AND 9007199254740991),
      payload text NOT NULL CHECK (octet_length(payload) BETWEEN 1 AND 16777216),
      payload_digest text NOT NULL CHECK (payload_digest ~ '^[a-f0-9]{64}$'),
      received_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (registration_id, state_id, occurrence_digest, source_content_digest),
      UNIQUE (registration_id, source_batch_id),
      UNIQUE (registration_id, source_version)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$ BEGIN
      LOCK TABLE public.integration_stock_prep_selected_source IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM public.integration_stock_prep_selected_source) THEN
        RAISE EXCEPTION 'Cannot drop retained selected source receipts';
      END IF;
      DROP TABLE public.integration_stock_prep_selected_source;
    END $$
  `.execute(db)
}

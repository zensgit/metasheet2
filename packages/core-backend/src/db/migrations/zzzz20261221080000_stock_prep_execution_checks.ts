import { sql, type Kysely } from 'kysely'

// Keep the audit history across row deletion and project re-registration. No
// cascading foreign keys to live data, and no changes to the material itself.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE public.stock_prep_execution_checks (
      id uuid PRIMARY KEY,
      tenant_id text NOT NULL CHECK (tenant_id <> ''),
      project_no text NOT NULL CHECK (project_no <> ''),
      sheet_id text NOT NULL CHECK (sheet_id <> ''),
      registration_id text NOT NULL CHECK (registration_id <> ''),
      snapshot_batch_id text NOT NULL CHECK (snapshot_batch_id <> ''),
      snapshot_version bigint NOT NULL CHECK (snapshot_version BETWEEN 1 AND 9007199254740991),
      record_id text NOT NULL CHECK (record_id <> ''),
      record_version bigint NOT NULL CHECK (record_version BETWEEN 1 AND 9007199254740991),
      demand_id text NOT NULL CHECK (demand_id <> ''),
      component_spec text NOT NULL CHECK (component_spec <> ''),
      total_quantity bigint NOT NULL CHECK (total_quantity BETWEEN 1 AND 9007199254740991),
      design_unit text NOT NULL CHECK (design_unit <> ''),
      owners_digest text NOT NULL CHECK (owners_digest ~ '^[0-9a-f]{64}$'),
      revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
      role text NOT NULL CHECK (role IN ('procurement', 'warehouse')),
      actor_id text NOT NULL CHECK (actor_id <> ''),
      action text NOT NULL CHECK (action IN ('confirm', 'withdraw')),
      quantity bigint,
      created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
      CONSTRAINT stock_prep_execution_check_quantity CHECK (
        (action = 'confirm' AND quantity IS NOT NULL AND quantity BETWEEN 0 AND total_quantity)
        OR (action = 'withdraw' AND quantity IS NULL)
      ),
      CONSTRAINT stock_prep_execution_check_revision UNIQUE (
        tenant_id, project_no, sheet_id, registration_id, snapshot_batch_id, snapshot_version,
        record_id, record_version, revision
      )
    );

    -- Authorization pins all public functions. Refuse a pre-existing namespace.
    CREATE SCHEMA stock_prep_execution_guard;
    REVOKE ALL ON SCHEMA stock_prep_execution_guard FROM PUBLIC;
    CREATE FUNCTION stock_prep_execution_guard.guard_stock_prep_execution_checks() RETURNS trigger
      LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $$
    BEGIN
      RAISE EXCEPTION 'STOCK_PREP_EXECUTION_CHECKS_APPEND_ONLY' USING ERRCODE = '55000';
    END $$;
    REVOKE ALL ON FUNCTION stock_prep_execution_guard.guard_stock_prep_execution_checks() FROM PUBLIC;
    CREATE TRIGGER stock_prep_execution_checks_append_only
      BEFORE UPDATE OR DELETE OR TRUNCATE ON public.stock_prep_execution_checks
      FOR EACH STATEMENT EXECUTE FUNCTION stock_prep_execution_guard.guard_stock_prep_execution_checks();
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$
    BEGIN
      LOCK TABLE public.stock_prep_execution_checks IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM public.stock_prep_execution_checks) THEN
        RAISE EXCEPTION 'STOCK_PREP_EXECUTION_CHECKS_PRESENT' USING ERRCODE = '55000';
      END IF;
      DROP TABLE public.stock_prep_execution_checks;
      DROP FUNCTION stock_prep_execution_guard.guard_stock_prep_execution_checks() RESTRICT;
      DROP SCHEMA stock_prep_execution_guard RESTRICT;
    END $$
  `.execute(db)
}

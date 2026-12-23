import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE stock_prep_row_handoffs (
      id uuid PRIMARY KEY, tenant_id text NOT NULL, project_no text NOT NULL, sheet_id text NOT NULL,
      view_id text NOT NULL, creator text NOT NULL, steps jsonb NOT NULL, step_index integer NOT NULL,
      status text NOT NULL DEFAULT 'open' CHECK (status IN ('open','completed')),
      version integer NOT NULL DEFAULT 1, created_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE INDEX stock_prep_handoff_sheet ON stock_prep_row_handoffs (tenant_id,sheet_id,created_at DESC);
    CREATE TABLE stock_prep_row_handoff_items (
      batch_id uuid NOT NULL REFERENCES stock_prep_row_handoffs(id), record_id text NOT NULL, sheet_id text NOT NULL,
      position integer NOT NULL, is_manual boolean NOT NULL, version integer NOT NULL DEFAULT 1,
      status text NOT NULL DEFAULT 'active' CHECK (status IN ('active','withdrawn','voided')),
      outcomes jsonb NOT NULL DEFAULT '{}', PRIMARY KEY (batch_id,record_id), UNIQUE (batch_id,position)
    );
    CREATE UNIQUE INDEX stock_prep_handoff_live_record ON stock_prep_row_handoff_items (sheet_id,record_id)
      WHERE status <> 'withdrawn';
    CREATE TABLE stock_prep_row_handoff_events (
      operation_id uuid PRIMARY KEY, batch_id uuid NOT NULL REFERENCES stock_prep_row_handoffs(id),
      record_id text, actor_id text NOT NULL, action text NOT NULL, step_key text NOT NULL, fingerprint text NOT NULL,
      result text, reason text, changes jsonb, created_at timestamptz NOT NULL DEFAULT clock_timestamp()
    );
    CREATE INDEX stock_prep_row_handoff_history ON stock_prep_row_handoff_events (batch_id,record_id,created_at);
    CREATE TABLE stock_prep_row_handoff_notices (
      operation_id uuid NOT NULL REFERENCES stock_prep_row_handoff_events(operation_id), recipient text NOT NULL, step_key text NOT NULL,
      status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sending','sent','failed','not_configured')),
      changed_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY(operation_id,recipient)
    );
    CREATE INDEX stock_prep_handoff_pending_notices ON stock_prep_row_handoff_notices(changed_at) WHERE status IN ('pending','sending');
  `.execute(db)
  await installStockPrepHandoffRecordGuard(db, false)
  await sql`
    CREATE TRIGGER protect_stock_prep_handoff_record BEFORE UPDATE OF data OR DELETE ON meta_records
      FOR EACH ROW EXECUTE FUNCTION guard_stock_prep_handoff_record();
  `.execute(db)
}

export async function installStockPrepHandoffRecordGuard(db: Kysely<unknown>, projectRetention: boolean): Promise<void> {
  const released = projectRetention ? sql`AND i.project_sealed_at IS NULL` : sql``
  const verifiedPurge = projectRetention ? sql`
    IF current_setting('metasheet.stock_prep_purge_sheet', true) = OLD.sheet_id THEN RETURN OLD; END IF;
  ` : sql``
  await sql`
    CREATE OR REPLACE FUNCTION guard_stock_prep_handoff_record() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE selected_manual boolean;
    BEGIN
      SELECT i.is_manual INTO selected_manual FROM stock_prep_row_handoff_items i
        WHERE i.sheet_id = OLD.sheet_id AND i.record_id = OLD.id AND i.status <> 'withdrawn' ${released};
      IF FOUND THEN
        IF TG_OP = 'DELETE' THEN
          RAISE EXCEPTION USING ERRCODE = 'SPH01', MESSAGE = 'This row belongs to a stock-preparation handoff';
        END IF;
        IF OLD.data IS DISTINCT FROM NEW.data
          AND current_setting('metasheet.stock_prep_handoff_record', true) IS DISTINCT FROM OLD.id
          AND (selected_manual OR EXISTS (
            SELECT 1 FROM (SELECT jsonb_object_keys(COALESCE(NEW.data,'{}')) AS id
                           UNION SELECT jsonb_object_keys(COALESCE(OLD.data,'{}')) AS id) changed
              LEFT JOIN meta_fields f ON f.sheet_id = OLD.sheet_id AND f.id = changed.id
             WHERE (NEW.data -> changed.id) IS DISTINCT FROM (OLD.data -> changed.id)
               AND COALESCE(f.property->>'humanWriteLock','') <> 'plm_system'
               AND COALESCE(f.type,'') NOT IN ('formula','lookup','rollup','lastModifiedTime','lastModifiedBy')
          )) THEN
          RAISE EXCEPTION USING ERRCODE = 'SPH01', MESSAGE = 'Correct this row through its stock-preparation handoff';
        END IF;
      END IF;
      IF TG_OP = 'DELETE' THEN
        ${verifiedPurge}
        IF EXISTS (SELECT 1 FROM multitable_record_approval_submissions
                    WHERE sheet_id=OLD.sheet_id AND record_id=OLD.id AND status IN ('creating','pending','approved'))
          AND EXISTS (SELECT 1 FROM plugin_multitable_object_registry WHERE sheet_id=OLD.sheet_id
                        AND plugin_name='plugin-integration-core' AND object_id ~ '^plm_stock_preparation_sandbox_p_[0-9a-f]{24}$') THEN
          RAISE EXCEPTION USING ERRCODE = 'SPH01', MESSAGE = 'This stock-preparation row has an approval';
        END IF;
        RETURN OLD;
      END IF;
      RETURN NEW;
    END $$;
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$ BEGIN
      IF to_regclass('stock_prep_row_handoffs') IS NOT NULL THEN
        LOCK TABLE stock_prep_row_handoffs IN ACCESS EXCLUSIVE MODE;
        IF EXISTS (SELECT 1 FROM stock_prep_row_handoffs) THEN
          RAISE EXCEPTION USING ERRCODE='55000', MESSAGE='Stock-preparation handoff history must be preserved before downgrade';
        END IF;
      END IF;
    END $$;
    DROP TRIGGER IF EXISTS protect_stock_prep_handoff_record ON meta_records;
    DROP FUNCTION IF EXISTS guard_stock_prep_handoff_record();
    DROP TABLE IF EXISTS stock_prep_row_handoff_notices,stock_prep_row_handoff_events,
      stock_prep_row_handoff_items,stock_prep_row_handoffs;
  `.execute(db)
}

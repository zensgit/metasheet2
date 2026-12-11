import { sql, type Kysely } from 'kysely'
import { installStockPrepHandoffRecordGuard } from './zzzz20261211123500_create_stock_prep_row_handoffs'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE stock_prep_row_handoffs ADD COLUMN project_sealed_at timestamptz, ADD COLUMN project_sealed_by text;
    ALTER TABLE stock_prep_row_handoff_items ADD COLUMN project_sealed_at timestamptz;
    DROP INDEX stock_prep_handoff_live_record;
    CREATE UNIQUE INDEX stock_prep_handoff_live_record ON stock_prep_row_handoff_items(sheet_id,record_id)
      WHERE status <> 'withdrawn' AND project_sealed_at IS NULL;
    ALTER TABLE stock_prep_row_handoff_notices DROP CONSTRAINT stock_prep_row_handoff_notices_status_check;
    ALTER TABLE stock_prep_row_handoff_notices ADD CONSTRAINT stock_prep_row_handoff_notices_status_check
      CHECK (status IN ('pending','sending','sent','failed','not_configured','cancelled'));
  `.execute(db)
  await installStockPrepHandoffRecordGuard(db, true)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // A recreated project may now hold the same physical record id as an archived handoff. Keeping the
  // sealed ledger intact takes precedence over downgrading it to the older, unscoped uniqueness rule.
  await sql`DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM stock_prep_row_handoffs WHERE project_sealed_at IS NOT NULL) THEN
      RAISE EXCEPTION 'Cannot downgrade after a stock-preparation project has sealed its handoffs';
    END IF;
  END $$;`.execute(db)
  await installStockPrepHandoffRecordGuard(db, false)
  await sql`
    ALTER TABLE stock_prep_row_handoff_notices DROP CONSTRAINT stock_prep_row_handoff_notices_status_check;
    ALTER TABLE stock_prep_row_handoff_notices ADD CONSTRAINT stock_prep_row_handoff_notices_status_check
      CHECK (status IN ('pending','sending','sent','failed','not_configured'));
    DROP INDEX stock_prep_handoff_live_record;
    CREATE UNIQUE INDEX stock_prep_handoff_live_record ON stock_prep_row_handoff_items(sheet_id,record_id)
      WHERE status <> 'withdrawn';
    ALTER TABLE stock_prep_row_handoff_items DROP COLUMN project_sealed_at;
    ALTER TABLE stock_prep_row_handoffs DROP COLUMN project_sealed_at, DROP COLUMN project_sealed_by;
  `.execute(db)
}

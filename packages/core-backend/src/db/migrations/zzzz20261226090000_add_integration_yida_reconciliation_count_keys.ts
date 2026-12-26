import { sql, type Kysely } from 'kysely'

// A NULL checkpoint on a count with committed pages means that the old reader advanced
// without saving its keys. Never backfill it from pages_done or the whole-response hash.
// Once a count has a checkpoint, an older reader cannot advance just the page cursor.
export const YIDA_RECONCILIATION_COUNT_KEYS_UP_SQL = `
ALTER TABLE integration_yida_reconciliation_runs
  ADD COLUMN IF NOT EXISTS count_keys_page INTEGER
  CHECK (count_keys_page IS NULL OR (mode = 'count' AND count_keys_page = pages_done));

-- Scratch data for resumable counts only. Terminal runs discard it in the page transaction.
CREATE TABLE IF NOT EXISTS integration_yida_reconciliation_count_keys (
  run_id TEXT NOT NULL REFERENCES integration_yida_reconciliation_runs(id) ON DELETE CASCADE,
  business_key_digest TEXT NOT NULL CHECK (business_key_digest ~ '^[0-9a-f]{64}$'),
  PRIMARY KEY (run_id, business_key_digest)
);
`

export const YIDA_RECONCILIATION_COUNT_KEYS_DOWN_SQL = `
DROP TABLE IF EXISTS integration_yida_reconciliation_count_keys;
ALTER TABLE IF EXISTS integration_yida_reconciliation_runs DROP COLUMN IF EXISTS count_keys_page;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_RECONCILIATION_COUNT_KEYS_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_RECONCILIATION_COUNT_KEYS_DOWN_SQL).execute(db)
}

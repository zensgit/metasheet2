import { sql, type Kysely } from 'kysely'

export const YIDA_RECONCILIATION_GENERATION_UP_SQL = `
ALTER TABLE integration_yida_reconciliation_runs
  ADD COLUMN credential_generation INTEGER NOT NULL DEFAULT 1 CHECK (credential_generation >= 1);
-- Keep the original run guard intact. This guard always raises YIDA_RECONCILIATION_IMMUTABLE.
CREATE TRIGGER trg_yida_reconciliation_generation_immutable
  BEFORE UPDATE OF credential_generation ON integration_yida_reconciliation_runs
  FOR EACH ROW WHEN (OLD.credential_generation IS DISTINCT FROM NEW.credential_generation)
  EXECUTE FUNCTION integration_yida_reconciliation_truncate_guard();
`

export const YIDA_RECONCILIATION_GENERATION_DOWN_SQL = `
DO $$
BEGIN
  LOCK TABLE integration_yida_reconciliation_runs IN ACCESS EXCLUSIVE MODE;
  LOCK TABLE integration_yida_target_reanchors IN SHARE MODE;
  IF EXISTS (SELECT 1 FROM integration_yida_target_reanchors) THEN
    RAISE EXCEPTION 'YIDA_TARGET_REANCHORS_PRESENT' USING ERRCODE = '55000',
      HINT = 'Rollback is unsupported after a YiDa credential rotation.';
  END IF;
  IF EXISTS (SELECT 1 FROM integration_yida_reconciliation_runs WHERE credential_generation <> 1) THEN
    RAISE EXCEPTION 'YIDA_RECONCILIATION_GENERATIONS_PRESENT' USING ERRCODE = '55000';
  END IF;
  DROP TRIGGER trg_yida_reconciliation_generation_immutable ON integration_yida_reconciliation_runs;
  ALTER TABLE integration_yida_reconciliation_runs DROP COLUMN credential_generation;
END;
$$;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_RECONCILIATION_GENERATION_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_RECONCILIATION_GENERATION_DOWN_SQL).execute(db)
}

import { sql, type Kysely } from 'kysely'

export const YIDA_RECONCILIATION_COUNT_KEYS_UP_SQL = `
-- Leave pre-upgrade evidence untouched. NOT VALID permits existing rows, but
-- new counts and cursor advances must carry the matching checkpoint. A legacy
-- run may still be stopped by its owner or by credential rotation.
ALTER TABLE public.integration_yida_reconciliation_runs
  ADD COLUMN count_keys_page INTEGER,
  ADD CONSTRAINT yida_reconciliation_count_cursor CHECK (
    (count_keys_page IS NULL AND (mode = 'register' OR status = 'failed'))
    OR (mode = 'count' AND count_keys_page IS NOT NULL AND count_keys_page = pages_done
      AND next_page_number = pages_done + 1)
  ) NOT VALID;

-- Each predicted registration stores a pair of 64-character hex digests
-- (business key, instance). An empty string records zero predictions.
ALTER TABLE public.integration_yida_reconciliation_pages
  ADD COLUMN count_key_digests TEXT,
  ADD CONSTRAINT yida_reconciliation_count_digests CHECK (
    count_key_digests IS NULL OR (
      count_would_register <= record_count
      AND octet_length(count_key_digests) = 128 * count_would_register
      AND count_key_digests !~ '[^0-9a-f]'
    )
  );
`

export const YIDA_RECONCILIATION_COUNT_KEYS_DOWN_SQL = `
DO $$
BEGIN
  LOCK TABLE public.integration_yida_reconciliation_runs, public.integration_yida_reconciliation_pages
    IN ACCESS EXCLUSIVE MODE;
  -- Earlier servers also retry ABORTED counts whose legacy pages cannot be reconstructed.
  IF EXISTS (SELECT 1 FROM public.integration_yida_reconciliation_runs
      WHERE count_keys_page IS NOT NULL OR (mode = 'count' AND pages_done > 0 AND status <> 'completed'))
    OR EXISTS (SELECT 1 FROM public.integration_yida_reconciliation_pages WHERE count_key_digests IS NOT NULL) THEN
    RAISE EXCEPTION 'YIDA_RECONCILIATION_COUNT_KEYS_PRESENT' USING ERRCODE = '55000';
  END IF;
  ALTER TABLE public.integration_yida_reconciliation_pages DROP COLUMN count_key_digests;
  ALTER TABLE public.integration_yida_reconciliation_runs DROP COLUMN count_keys_page;
END $$;
`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_RECONCILIATION_COUNT_KEYS_UP_SQL).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(YIDA_RECONCILIATION_COUNT_KEYS_DOWN_SQL).execute(db)
}

import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'

// Release order: this migration runs before the version that needs it starts. That version names `org_id` when it issues
// or rotates a token, in compatibility mode as well, so it cannot issue one on the older schema. Both ways of installing
// keep the order and have a test for it: the production window (docker-build.yml: stop writes, back up, migrate, start;
// scripts/ops/docker-build-prod-window.test.mjs) and the on-prem upgrade (multitable-onprem-package-upgrade-inplace.ps1).
// The other way round is safe: an older version on this schema names no organization. The trigger below fills in the only
// one there is; where there are several the token waits, counted, for the backfill to be applied again.

// One vote per source and organization, including when several listed objects agree. The home is where the creator is
// today. It says nothing about a token of somebody who has been elsewhere: whoever holds that token did not move along.
const EVIDENCE = `
  SELECT t.id, h.org_id, 'created_by_home' AS source
    FROM multitable_api_tokens t JOIN user_home_org h ON h.user_id = t.created_by
   WHERE NOT EXISTS (SELECT 1 FROM user_orgs m WHERE m.user_id = h.user_id AND m.org_id <> h.org_id)
  UNION
  SELECT t.id, b.org_id, 'base_ids'
    FROM multitable_api_tokens t JOIN meta_bases b ON b.id = ANY(t.base_ids)
   WHERE b.org_id IS NOT NULL
  UNION
  SELECT t.id, b.org_id, 'sheet_ids'
    FROM multitable_api_tokens t JOIN meta_sheets s ON s.id = ANY(t.sheet_ids)
    JOIN meta_bases b ON b.id = s.base_id
   WHERE b.org_id IS NOT NULL
  UNION
  SELECT t.id, o.org_id, 'single_org'
    FROM multitable_api_tokens t CROSS JOIN orgs o
   WHERE (SELECT count(*) FROM orgs) = 1`

/** Run again after dispositions: evidence is read anew, and tokens that were assigned before are corrected. */
export const APPLY_API_TOKEN_VERDICTS = [
  // Only its own: what somebody decided, or noted from elsewhere, stays.
  `DELETE FROM org_backfill_evidence
    WHERE table_name = 'multitable_api_tokens' AND noted_by = 'migration:api-tokens' AND level = 'direct'`,
  `INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by)
   SELECT 'multitable_api_tokens', e.id, e.org_id, e.source, 'migration:api-tokens' FROM (${EVIDENCE}) e`,
  `UPDATE multitable_api_tokens t SET org_id = v.org_id FROM org_backfill_verdict v
    WHERE v.table_name = 'multitable_api_tokens' AND v.row_id = t.id AND v.verdict = 'assigned'
      AND t.org_id IS DISTINCT FROM v.org_id`,
].join(';\n')

const UP: readonly string[] = [
  `SELECT mo.mo_rule_mode('isolation')`,
  `ALTER TABLE multitable_api_tokens ADD COLUMN org_id text REFERENCES orgs (org_id)`,
  APPLY_API_TOKEN_VERDICTS,

  `CREATE TRIGGER multitable_api_tokens_org_fill BEFORE INSERT ON multitable_api_tokens
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_fill('forbidden')`,
  `CREATE TRIGGER multitable_api_tokens_org_immutable BEFORE UPDATE OF org_id ON multitable_api_tokens
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_immutable()`,
  `CREATE TRIGGER multitable_api_tokens_org_open BEFORE INSERT ON multitable_api_tokens
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_open()`,

  // Keep every other table's installed check, including ones added after the registry backfill. A listed base may be
  // assigned anew until the switch, so the switch compares a token with its list itself, not only with the last
  // evidence. Nobody can change the list of a token: a recorded decision settles it.
  `ALTER FUNCTION mo.mo_scoped_table_blockers() RENAME TO mo_scoped_table_blockers_before_api_tokens`,
  `CREATE FUNCTION mo.mo_scoped_table_blockers()
   RETURNS TABLE (table_name text, checked boolean, unattributed bigint, unresolved bigint, drift bigint)
   LANGUAGE sql STABLE AS $$
     SELECT b.* FROM mo.mo_scoped_table_blockers_before_api_tokens() b WHERE b.table_name <> 'multitable_api_tokens'
     UNION ALL
     SELECT s.table_name, s.anchor_column = 'org_id' AND s.key_column = 'id' AND s.null_policy = 'forbidden',
            count(t.id) FILTER (WHERE o.org_id IS NULL),
            count(*) FILTER (WHERE v.verdict <> 'assigned'),
            count(*) FILTER (WHERE (v.verdict = 'assigned' AND t.org_id IS DISTINCT FROM v.org_id)
              OR (t.org_id <> ANY (ARRAY(
                    SELECT b.org_id FROM public.meta_bases b WHERE b.id = ANY (t.base_ids)
                    UNION ALL
                    SELECT b.org_id FROM public.meta_sheets c JOIN public.meta_bases b ON b.id = c.base_id
                     WHERE c.id = ANY (t.sheet_ids)))
                  AND NOT EXISTS (SELECT 1 FROM public.org_backfill_evidence d
                                   WHERE d.table_name = 'multitable_api_tokens' AND d.row_id = t.id
                                     AND d.level = 'disposition')))
       FROM public.org_scoped_tables s
       LEFT JOIN public.multitable_api_tokens t ON true
       LEFT JOIN public.orgs o ON o.org_id = t.org_id AND o.shape_ok
       LEFT JOIN public.org_backfill_verdict v ON v.table_name = 'multitable_api_tokens' AND v.row_id = t.id
      WHERE s.table_name = 'multitable_api_tokens'
      GROUP BY s.table_name
      ORDER BY 1
   $$`,
  `INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy)
   VALUES ('multitable_api_tokens', 'org_id', 'forbidden')`,
]

const DOWN: readonly string[] = [
  `DO $$
   BEGIN
     IF mo.mo_rule_mode('isolation') <> 'shadow' OR mo.mo_multi_org_latched() THEN
       RAISE EXCEPTION 'API token down refused: isolation has left shadow' USING ERRCODE = '55000';
     END IF;
     LOCK TABLE multitable_api_tokens, org_backfill_evidence IN SHARE ROW EXCLUSIVE MODE;
     IF EXISTS (SELECT 1 FROM org_backfill_evidence WHERE table_name = 'multitable_api_tokens'
                  AND (level = 'disposition' OR noted_by <> 'migration:api-tokens')) THEN
       RAISE EXCEPTION 'API token down refused: ownership evidence has been recorded' USING ERRCODE = '55000';
     END IF;
     IF EXISTS (
       SELECT 1 FROM multitable_api_tokens t
       LEFT JOIN (SELECT id, min(org_id) AS org_id FROM (${EVIDENCE}) e
                   GROUP BY id HAVING count(DISTINCT org_id) = 1) v ON v.id = t.id
       WHERE t.org_id IS NOT NULL AND t.org_id IS DISTINCT FROM v.org_id
     ) THEN
       RAISE EXCEPTION 'API token down refused: ownership cannot be derived again' USING ERRCODE = '55000';
     END IF;
   END $$`,
  `DELETE FROM org_scoped_tables WHERE table_name = 'multitable_api_tokens'`,
  `DELETE FROM org_backfill_evidence WHERE table_name = 'multitable_api_tokens'`,
  `DROP FUNCTION mo.mo_scoped_table_blockers()`,
  `ALTER FUNCTION mo.mo_scoped_table_blockers_before_api_tokens() RENAME TO mo_scoped_table_blockers`,
  `DROP TRIGGER multitable_api_tokens_org_open ON multitable_api_tokens`,
  `DROP TRIGGER multitable_api_tokens_org_immutable ON multitable_api_tokens`,
  `DROP TRIGGER multitable_api_tokens_org_fill ON multitable_api_tokens`,
  `ALTER TABLE multitable_api_tokens DROP COLUMN org_id`,
]

export async function up(db: Kysely<unknown>): Promise<void> {
  const saved = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  for (const statement of UP) await sql.raw(statement).execute(db)
  await restoreMigrationTimeouts(db, saved)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const saved = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  for (const statement of DOWN) await sql.raw(statement).execute(db)
  await restoreMigrationTimeouts(db, saved)
}

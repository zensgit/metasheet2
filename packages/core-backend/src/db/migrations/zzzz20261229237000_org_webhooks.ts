import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'

// The sheet determines ownership even if the creator has moved since the binding: one on a sheet whose base nobody has
// assigned yet waits for it. Without a sheet the home of the creator counts, unless they have been elsewhere.
const EVIDENCE = `
  SELECT w.id, b.org_id, 'sheet_base' AS source
    FROM multitable_webhooks w JOIN meta_sheets s ON s.id = w.sheet_id JOIN meta_bases b ON b.id = s.base_id
   WHERE b.org_id IS NOT NULL
  UNION
  SELECT w.id, h.org_id, 'created_by_home'
    FROM multitable_webhooks w JOIN user_home_org h ON h.user_id = w.created_by
   WHERE w.sheet_id IS NULL
     AND NOT EXISTS (SELECT 1 FROM user_orgs m WHERE m.user_id = h.user_id AND m.org_id <> h.org_id)
  UNION
  SELECT w.id, o.org_id, 'single_org'
    FROM multitable_webhooks w CROSS JOIN orgs o
   WHERE (SELECT count(*) FROM orgs) = 1`

/** Run again after dispositions: evidence is read anew, and webhooks that were assigned before are corrected. */
export const APPLY_WEBHOOK_VERDICTS = [
  // Only its own: what somebody decided, or noted from elsewhere, stays.
  `DELETE FROM org_backfill_evidence
    WHERE table_name = 'multitable_webhooks' AND noted_by = 'migration:webhooks' AND level = 'direct'`,
  `INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by)
   SELECT 'multitable_webhooks', e.id, e.org_id, e.source, 'migration:webhooks' FROM (${EVIDENCE}) e`,
  `UPDATE multitable_webhooks t SET org_id = v.org_id FROM org_backfill_verdict v
    WHERE v.table_name = 'multitable_webhooks' AND v.row_id = t.id AND v.verdict = 'assigned'
      AND t.org_id IS DISTINCT FROM v.org_id`,
].join(';\n')

const UP: readonly string[] = [
  `SELECT mo.mo_rule_mode('isolation')`,
  `ALTER TABLE multitable_webhooks ADD COLUMN org_id text REFERENCES orgs (org_id)`,
  APPLY_WEBHOOK_VERDICTS,

  `CREATE TRIGGER multitable_webhooks_org_fill BEFORE INSERT ON multitable_webhooks
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_fill('forbidden')`,
  `CREATE TRIGGER multitable_webhooks_org_immutable BEFORE UPDATE OF org_id ON multitable_webhooks
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_immutable()`,
  `CREATE TRIGGER multitable_webhooks_org_open BEFORE INSERT ON multitable_webhooks
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_open()`,

  // The base of the sheet may be assigned anew until the switch, so the switch compares with it itself. A recorded
  // decision settles a webhook.
  `ALTER FUNCTION mo.mo_scoped_table_blockers() RENAME TO mo_scoped_table_blockers_before_webhooks`,
  `CREATE FUNCTION mo.mo_scoped_table_blockers()
   RETURNS TABLE (table_name text, checked boolean, unattributed bigint, unresolved bigint, drift bigint)
   LANGUAGE sql STABLE AS $$
     SELECT p.* FROM mo.mo_scoped_table_blockers_before_webhooks() p WHERE p.table_name <> 'multitable_webhooks'
     UNION ALL
     SELECT s.table_name, s.anchor_column = 'org_id' AND s.key_column = 'id' AND s.null_policy = 'forbidden',
            count(t.id) FILTER (WHERE o.org_id IS NULL),
            count(*) FILTER (WHERE v.verdict <> 'assigned'),
            count(*) FILTER (WHERE (v.verdict = 'assigned' AND t.org_id IS DISTINCT FROM v.org_id)
              OR (t.org_id <> b.org_id
                  AND NOT EXISTS (SELECT 1 FROM public.org_backfill_evidence d
                                   WHERE d.table_name = 'multitable_webhooks' AND d.row_id = t.id
                                     AND d.level = 'disposition')))
       FROM public.org_scoped_tables s
       LEFT JOIN public.multitable_webhooks t ON true
       LEFT JOIN public.orgs o ON o.org_id = t.org_id AND o.shape_ok
       LEFT JOIN public.org_backfill_verdict v ON v.table_name = 'multitable_webhooks' AND v.row_id = t.id
       LEFT JOIN public.meta_sheets c ON c.id = t.sheet_id
       LEFT JOIN public.meta_bases b ON b.id = c.base_id
      WHERE s.table_name = 'multitable_webhooks'
      GROUP BY s.table_name
      ORDER BY 1
   $$`,
  `INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy)
   VALUES ('multitable_webhooks', 'org_id', 'forbidden')`,
]

const DOWN: readonly string[] = [
  `DO $$
   BEGIN
     IF mo.mo_rule_mode('isolation') <> 'shadow' OR mo.mo_multi_org_latched() THEN
       RAISE EXCEPTION 'Webhook down refused: isolation has left shadow' USING ERRCODE = '55000';
     END IF;
     LOCK TABLE multitable_webhooks, org_backfill_evidence IN SHARE ROW EXCLUSIVE MODE;
     IF EXISTS (SELECT 1 FROM org_backfill_evidence WHERE table_name = 'multitable_webhooks'
                  AND (level = 'disposition' OR noted_by <> 'migration:webhooks')) THEN
       RAISE EXCEPTION 'Webhook down refused: ownership evidence has been recorded' USING ERRCODE = '55000';
     END IF;
     IF EXISTS (
       SELECT 1 FROM multitable_webhooks t
       LEFT JOIN (SELECT id, min(org_id) AS org_id FROM (${EVIDENCE}) e
                   GROUP BY id HAVING count(DISTINCT org_id) = 1) v ON v.id = t.id
       WHERE t.org_id IS NOT NULL AND t.org_id IS DISTINCT FROM v.org_id
     ) THEN
       RAISE EXCEPTION 'Webhook down refused: ownership cannot be derived again' USING ERRCODE = '55000';
     END IF;
   END $$`,
  `DELETE FROM org_scoped_tables WHERE table_name = 'multitable_webhooks'`,
  `DELETE FROM org_backfill_evidence WHERE table_name = 'multitable_webhooks'`,
  `DROP FUNCTION mo.mo_scoped_table_blockers()`,
  `ALTER FUNCTION mo.mo_scoped_table_blockers_before_webhooks() RENAME TO mo_scoped_table_blockers`,
  `DROP TRIGGER multitable_webhooks_org_open ON multitable_webhooks`,
  `DROP TRIGGER multitable_webhooks_org_immutable ON multitable_webhooks`,
  `DROP TRIGGER multitable_webhooks_org_fill ON multitable_webhooks`,
  `ALTER TABLE multitable_webhooks DROP COLUMN org_id`,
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

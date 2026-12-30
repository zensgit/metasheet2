import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'

// The archive copies whole audit rows. Keep its column order identical to the partitioned table.
// A row of operation_audit_logs may name an organization without an attribution: a writer that knows only the first
// column is still taken.
// The columns of the three audit tables outlive down: nothing else says whose an event was, and an older image writes
// beside them and gets the default. So up takes them as they are.
const UP = [
  `SELECT mo.mo_rule_mode('isolation')`,
  `ALTER TABLE audit_logs
    ADD COLUMN IF NOT EXISTS org_id text,
    ADD COLUMN IF NOT EXISTS org_attribution text NOT NULL DEFAULT 'legacy',
    DROP CONSTRAINT IF EXISTS audit_logs_org_shape,
    ADD CONSTRAINT audit_logs_org_shape CHECK (
      (org_attribution = 'org' AND org_id IS NOT NULL AND btrim(org_id) <> '')
      OR (org_attribution IN ('platform', 'legacy') AND org_id IS NULL)
    ) NOT VALID`,
  `ALTER TABLE audit_logs_archive
    ADD COLUMN IF NOT EXISTS org_id text,
    ADD COLUMN IF NOT EXISTS org_attribution text NOT NULL DEFAULT 'legacy',
    DROP CONSTRAINT IF EXISTS audit_logs_archive_org_shape,
    ADD CONSTRAINT audit_logs_archive_org_shape CHECK (
      (org_attribution = 'org' AND org_id IS NOT NULL AND btrim(org_id) <> '')
      OR (org_attribution IN ('platform', 'legacy') AND org_id IS NULL)
    ) NOT VALID`,
  `ALTER TABLE operation_audit_logs
    ADD COLUMN IF NOT EXISTS org_id text,
    ADD COLUMN IF NOT EXISTS org_attribution text NOT NULL DEFAULT 'legacy',
    DROP CONSTRAINT IF EXISTS operation_audit_logs_org_shape,
    ADD CONSTRAINT operation_audit_logs_org_shape CHECK (
      (org_attribution = 'org' AND org_id IS NOT NULL AND btrim(org_id) <> '')
      OR (org_attribution = 'platform' AND org_id IS NULL)
      OR org_attribution = 'legacy'
    ) NOT VALID`,
  `ALTER TABLE files ADD COLUMN org_id text,
    ADD CONSTRAINT files_org_id_fkey FOREIGN KEY (org_id) REFERENCES orgs (org_id) NOT VALID`,
  `CREATE TRIGGER files_org_fill BEFORE INSERT ON files
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_fill('forbidden')`,
  `CREATE TRIGGER files_org_immutable BEFORE UPDATE OF org_id ON files
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_immutable()`,
  `CREATE TRIGGER files_org_open BEFORE INSERT ON files
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_open()`,

  // The switch counts unassigned files. Historical audit events never block it.
  `ALTER FUNCTION mo.mo_scoped_table_blockers() RENAME TO mo_scoped_table_blockers_before_files`,
  `CREATE FUNCTION mo.mo_scoped_table_blockers()
   RETURNS TABLE (table_name text, checked boolean, unattributed bigint, unresolved bigint, drift bigint)
   LANGUAGE sql STABLE AS $$
     SELECT b.* FROM mo.mo_scoped_table_blockers_before_files() b WHERE b.table_name <> 'files'
     UNION ALL
     SELECT s.table_name, s.anchor_column = 'org_id' AND s.key_column = 'id' AND s.null_policy = 'forbidden',
            count(f.id) FILTER (WHERE o.org_id IS NULL),
            count(*) FILTER (WHERE v.verdict <> 'assigned'),
            count(*) FILTER (WHERE v.verdict = 'assigned' AND f.org_id IS DISTINCT FROM v.org_id)
       FROM public.org_scoped_tables s
       LEFT JOIN public.files f ON true
       LEFT JOIN public.orgs o ON o.org_id = f.org_id AND o.shape_ok
       LEFT JOIN public.org_backfill_verdict v ON v.table_name = 'files' AND v.row_id = f.id
      WHERE s.table_name = 'files'
      GROUP BY s.table_name
      ORDER BY 1
   $$`,
  `INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy) VALUES ('files', 'org_id', 'forbidden')`,
]

const DOWN = [
  `DO $$
   BEGIN
     IF mo.mo_rule_mode('isolation') <> 'shadow' OR mo.mo_multi_org_latched() THEN
       RAISE EXCEPTION 'audit and file down refused: isolation has left shadow' USING ERRCODE = '55000';
     END IF;
     LOCK TABLE files, org_backfill_evidence IN SHARE ROW EXCLUSIVE MODE;
     IF EXISTS (SELECT 1 FROM org_backfill_evidence WHERE table_name = 'files'
                  AND (level = 'disposition' OR noted_by <> 'backfill:files')) THEN
       RAISE EXCEPTION 'audit and file down refused: file ownership has been decided' USING ERRCODE = '55000';
     END IF;
     -- What the fill script would find again: the only organization, else the base a file is attached in, else the home
     -- of an uploader who has never been in another one.
     IF EXISTS (SELECT 1 FROM files f
                  LEFT JOIN (SELECT min(org_id) AS org_id FROM orgs HAVING count(*) = 1) o ON true
                  LEFT JOIN multitable_attachments a ON a.storage_file_id = f.id
                  LEFT JOIN meta_sheets s ON s.id = a.sheet_id
                  LEFT JOIN meta_bases b ON b.id = s.base_id
                  LEFT JOIN user_home_org h ON h.user_id = f.owner_id AND a.id IS NULL
                    AND NOT EXISTS (SELECT 1 FROM user_orgs m WHERE m.user_id = h.user_id AND m.org_id <> h.org_id)
                 WHERE f.org_id IS NOT NULL AND f.org_id IS DISTINCT FROM COALESCE(o.org_id, b.org_id, h.org_id)) THEN
       RAISE EXCEPTION 'audit and file down refused: file ownership cannot be derived again' USING ERRCODE = '55000';
     END IF;
   END $$`,
  `DELETE FROM org_backfill_evidence WHERE table_name = 'files' AND noted_by = 'backfill:files'`,
  `DELETE FROM org_scoped_tables WHERE table_name = 'files'`,
  `DROP FUNCTION mo.mo_scoped_table_blockers()`,
  `ALTER FUNCTION mo.mo_scoped_table_blockers_before_files() RENAME TO mo_scoped_table_blockers`,
  `DROP TRIGGER files_org_open ON files`,
  `DROP TRIGGER files_org_immutable ON files`,
  `DROP TRIGGER files_org_fill ON files`,
  `ALTER TABLE files DROP COLUMN org_id`,
]

// Validation and concurrent index builds run after this transaction releases its DDL locks.
async function run(db: Kysely<unknown>, statements: string[]): Promise<void> {
  const saved = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  for (const statement of statements) await sql.raw(statement).execute(db)
  await restoreMigrationTimeouts(db, saved)
}

export function up(db: Kysely<unknown>): Promise<void> {
  return run(db, UP)
}

export function down(db: Kysely<unknown>): Promise<void> {
  return run(db, DOWN)
}

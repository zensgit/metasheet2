import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'

// The projection base of a deployment is the one of 'default'. Any other organization gets a base of its own. This table
// says which bases hold projected approvals; their ids have a fixed form, but an id of that form alone says nothing.
const DEFAULT_BASE = 'base_apr_projection'

const UP: readonly string[] = [
  `SELECT mo.mo_rule_mode('isolation')`,
  // The system owns this base, so nothing else says whose it is once there are several organizations. It says so of a base
  // that does not exist yet too: a server in single-organization mode makes it later, and names no organization. Where
  // isolation is enforced the ledger is closed, and every base has its organization.
  `INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by)
   SELECT 'meta_bases', '${DEFAULT_BASE}', 'default', 'approval_projection', 'migration:approval-projection-bases'
    WHERE mo.mo_rule_mode('isolation') <> 'enforcing'`,
  `UPDATE meta_bases b SET org_id = v.org_id FROM org_backfill_verdict v
    WHERE b.id = '${DEFAULT_BASE}' AND v.table_name = 'meta_bases' AND v.row_id = b.id AND v.verdict = 'assigned'
      AND b.org_id IS DISTINCT FROM v.org_id`,

  `CREATE TABLE approval_projection_bases (
    org_id  text PRIMARY KEY REFERENCES orgs (org_id),
    base_id text NOT NULL UNIQUE REFERENCES meta_bases (id) ON DELETE CASCADE,
    CONSTRAINT approval_projection_base_form CHECK (
      CASE WHEN org_id = 'default' THEN base_id = '${DEFAULT_BASE}'
           ELSE base_id ~ '^${DEFAULT_BASE}_[0-9a-f]{24}$' END)
  )`,
  `CREATE FUNCTION mo.mo_projection_base_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.meta_bases b WHERE b.id = NEW.base_id AND b.org_id = NEW.org_id) THEN
    RAISE EXCEPTION 'a projection base belongs to its organization'
      USING ERRCODE = '23514', CONSTRAINT = 'approval_projection_base_same_org';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER approval_projection_bases_guard BEFORE INSERT OR UPDATE ON approval_projection_bases
    FOR EACH ROW EXECUTE FUNCTION mo.mo_projection_base_guard()`,
  `CREATE TRIGGER approval_projection_bases_org_immutable BEFORE UPDATE OF org_id ON approval_projection_bases
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_immutable()`,
  `CREATE TRIGGER approval_projection_bases_org_open BEFORE INSERT ON approval_projection_bases
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_open()`,
  `INSERT INTO approval_projection_bases (org_id, base_id)
   SELECT org_id, id FROM meta_bases WHERE id = '${DEFAULT_BASE}' AND org_id = 'default'`,
  // A deployment without that base gets it later, from a server in single-organization mode that does not know this
  // table. So the base is registered the moment it belongs to 'default', whoever makes it or names its organization.
  `CREATE FUNCTION mo.mo_projection_base_register() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO public.approval_projection_bases (org_id, base_id) VALUES (NEW.org_id, NEW.id) ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$`,
  `CREATE TRIGGER meta_bases_projection_register AFTER INSERT OR UPDATE OF org_id ON meta_bases
    FOR EACH ROW WHEN (NEW.id = '${DEFAULT_BASE}' AND NEW.org_id = 'default')
    EXECUTE FUNCTION mo.mo_projection_base_register()`,

  `ALTER FUNCTION mo.mo_scoped_table_blockers() RENAME TO mo_scoped_table_blockers_before_projection_bases`,
  // A row is only ever written with its organization, so there is no evidence to settle. The first base given to another
  // organization than 'default' cannot be registered, and would pass for an ordinary one there: it counts as drift.
  `CREATE FUNCTION mo.mo_scoped_table_blockers()
   RETURNS TABLE (table_name text, checked boolean, unattributed bigint, unresolved bigint, drift bigint)
   LANGUAGE sql STABLE AS $$
     SELECT b.* FROM mo.mo_scoped_table_blockers_before_projection_bases() b
      WHERE b.table_name <> 'approval_projection_bases'
     UNION ALL
     SELECT s.table_name, s.anchor_column = 'org_id' AND s.key_column = 'org_id' AND s.null_policy = 'forbidden',
            count(t.org_id) FILTER (WHERE o.org_id IS NULL),
            0::bigint,
            count(*) FILTER (WHERE b.org_id IS DISTINCT FROM t.org_id)
              + (SELECT count(*) FROM public.meta_bases f WHERE f.id = '${DEFAULT_BASE}' AND f.org_id <> 'default'
                   AND NOT EXISTS (SELECT 1 FROM public.approval_projection_bases r WHERE r.base_id = f.id))
       FROM public.org_scoped_tables s
       LEFT JOIN public.approval_projection_bases t ON true
       LEFT JOIN public.orgs o ON o.org_id = t.org_id AND o.shape_ok
       LEFT JOIN public.meta_bases b ON b.id = t.base_id
      WHERE s.table_name = 'approval_projection_bases'
      GROUP BY s.table_name
      ORDER BY 1
   $$`,
  `INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy, key_column)
   VALUES ('approval_projection_bases', 'org_id', 'forbidden', 'org_id')`,
]

const DOWN: readonly string[] = [
  `DO $$
   BEGIN
     IF mo.mo_rule_mode('isolation') <> 'shadow' OR mo.mo_multi_org_latched() THEN
       RAISE EXCEPTION 'Projection base down refused: isolation has left shadow' USING ERRCODE = '55000';
     END IF;
     LOCK TABLE approval_projection_bases IN SHARE ROW EXCLUSIVE MODE;
     IF EXISTS (SELECT 1 FROM approval_projection_bases WHERE org_id <> 'default') THEN
       RAISE EXCEPTION 'Projection base down refused: an organization has a projection base of its own'
         USING ERRCODE = '55000';
     END IF;
   END $$`,
  `DELETE FROM org_scoped_tables WHERE table_name = 'approval_projection_bases'`,
  `DELETE FROM org_backfill_evidence WHERE noted_by = 'migration:approval-projection-bases'`,
  `DROP FUNCTION mo.mo_scoped_table_blockers()`,
  `ALTER FUNCTION mo.mo_scoped_table_blockers_before_projection_bases() RENAME TO mo_scoped_table_blockers`,
  'DROP TRIGGER meta_bases_projection_register ON meta_bases',
  'DROP FUNCTION mo.mo_projection_base_register()',
  `DROP TABLE approval_projection_bases`,
  `DROP FUNCTION mo.mo_projection_base_guard()`,
]

async function run(db: Kysely<unknown>, statements: readonly string[]): Promise<void> {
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

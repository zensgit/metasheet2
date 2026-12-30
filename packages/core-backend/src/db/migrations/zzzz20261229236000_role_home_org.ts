import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'

// Which organization a role belongs to that the stock preparation made; no row while nobody can tell. Every other role
// is the deployment's and has none. The table stands beside `roles`, and without a foreign key to it: what hangs on that
// table is part of the catalog the authorization operations verify before they run.

// The only organization there is; else the home of the maker, as the oldest entry of the audit log about the role names one,
// unless a holder of the role has another home or none: who holds a role does not say who made it, but it can contradict.
// A home says nothing about somebody who was in another organization too. A role nobody can tell about gets no row, and the
// readiness scan counts it until somebody decides (v:V-36.made-role-without-organization). The audit log may be the largest
// table of the deployment, and a statement that runs into its limit takes every pending migration with it: the log is asked
// for one role at a time and through its index, and not at all while there is one organization.
const DERIVED = `
  WITH home AS NOT MATERIALIZED (
    SELECT h.user_id, h.org_id FROM user_home_org h
     WHERE NOT EXISTS (SELECT 1 FROM user_orgs m WHERE m.user_id = h.user_id AND m.org_id <> h.org_id)
  ), only_org AS MATERIALIZED (
    SELECT min(o.org_id) AS org_id FROM orgs o HAVING count(*) = 1
  )
  SELECT r.id AS role_id, COALESCE((SELECT org_id FROM only_org), maker.org_id) AS org_id
    FROM roles r
    LEFT JOIN LATERAL (
      SELECT h.org_id FROM (
        SELECT a.action_details ->> 'adminUserId' AS user_id FROM audit_logs a
         WHERE NOT EXISTS (SELECT 1 FROM only_org) AND a.resource_type = 'role' AND a.resource_id = r.id AND a.action = 'create'
         ORDER BY a.created_at LIMIT 1) made JOIN home h ON h.user_id = made.user_id
       WHERE NOT EXISTS (SELECT 1 FROM user_roles ur LEFT JOIN home held ON held.user_id = ur.user_id
                          WHERE ur.role_id = r.id AND held.org_id IS DISTINCT FROM h.org_id)) maker ON true
   WHERE r.id ~ '^stock-prep_c_[0-9a-f]{8}$' AND COALESCE((SELECT org_id FROM only_org), maker.org_id) IS NOT NULL`

const UP: readonly string[] = [
  `SELECT mo.mo_rule_mode('isolation')`,
  `CREATE TABLE role_home_org (
    role_id text PRIMARY KEY,
    org_id  text NOT NULL,
    CONSTRAINT role_home_org_org_fk FOREIGN KEY (org_id) REFERENCES orgs (org_id)
  )`,
  `INSERT INTO role_home_org (role_id, org_id) ${DERIVED}`,
  // After the rows above, which may name an organization that has been closed since.
  `CREATE TRIGGER role_home_org_open BEFORE INSERT OR UPDATE OF org_id ON role_home_org
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_open()`,
  `CREATE TRIGGER role_home_org_immutable BEFORE UPDATE OF org_id ON role_home_org
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_immutable()`,
]

// `down` only while isolation is in shadow and every organization stored here can be told again. The row of a role that was
// deleted stays, because old records name the role, and nothing could tell it again.
const DOWN: readonly string[] = [
  `DO $$
   BEGIN
     IF mo.mo_rule_mode('isolation') <> 'shadow' OR mo.mo_multi_org_latched() THEN
       RAISE EXCEPTION 'Role organization down refused: isolation has left shadow' USING ERRCODE = '55000';
     END IF;
     LOCK TABLE role_home_org IN SHARE ROW EXCLUSIVE MODE;
     IF EXISTS (
       SELECT 1 FROM role_home_org t LEFT JOIN (${DERIVED}) v ON v.role_id = t.role_id
       WHERE t.org_id IS DISTINCT FROM v.org_id
     ) THEN
       RAISE EXCEPTION 'Role organization down refused: an organization cannot be derived again' USING ERRCODE = '55000';
     END IF;
   END $$`,
  `DROP TABLE role_home_org`,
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

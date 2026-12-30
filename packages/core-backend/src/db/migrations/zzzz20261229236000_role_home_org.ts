import { sql, type Kysely } from 'kysely'

// Which organization a role belongs to that the stock preparation made; no row while nobody can tell. Every other role
// is the deployment's and has none. The table stands beside `roles`, and without a foreign key to it: what hangs on that
// table is part of the catalog the authorization operations verify before they run.

// The home its holders share; when they share none, the home of the maker the audit log names. Holders without a home
// say nothing.
const DERIVED = `
  SELECT r.id AS role_id, COALESCE(held.org_id, made.org_id) AS org_id
    FROM roles r
    LEFT JOIN (SELECT ur.role_id, min(h.org_id) AS org_id
                 FROM user_roles ur JOIN user_home_org h ON h.user_id = ur.user_id
                GROUP BY ur.role_id HAVING count(DISTINCT h.org_id) = 1) held ON held.role_id = r.id
    LEFT JOIN (SELECT DISTINCT ON (a.resource_id) a.resource_id AS role_id, h.org_id
                 FROM audit_logs a JOIN user_home_org h ON h.user_id = a.action_details ->> 'adminUserId'
                WHERE a.resource_type = 'role' AND a.action = 'create'
                ORDER BY a.resource_id, a.created_at DESC) made ON made.role_id = r.id
   WHERE r.id ~ '^stock-prep_c_[0-9a-f]{8}$' AND COALESCE(held.org_id, made.org_id) IS NOT NULL`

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

// `down` only while isolation is in shadow and every organization stored here can be told again.
const DOWN: readonly string[] = [
  `DO $$
   BEGIN
     IF mo.mo_rule_mode('isolation') <> 'shadow' OR mo.mo_multi_org_latched() THEN
       RAISE EXCEPTION 'Role organization down refused: isolation has left shadow' USING ERRCODE = '55000';
     END IF;
     LOCK TABLE role_home_org IN SHARE ROW EXCLUSIVE MODE;
     IF EXISTS (
       SELECT 1 FROM role_home_org t JOIN roles r ON r.id = t.role_id
       LEFT JOIN (${DERIVED}) v ON v.role_id = t.role_id
       WHERE t.org_id IS DISTINCT FROM v.org_id
     ) THEN
       RAISE EXCEPTION 'Role organization down refused: an organization cannot be derived again' USING ERRCODE = '55000';
     END IF;
   END $$`,
  `DROP TABLE role_home_org`,
]

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of UP) await sql.raw(statement).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const statement of DOWN) await sql.raw(statement).execute(db)
}

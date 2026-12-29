import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'

// All pending migrations of a run share one transaction, so the table can be locked until the last of them ends. The
// recorded deliveries are therefore not written here: scripts/backfill-dingtalk-person-delivery-orgs.ts fills them.
// Those that cannot be attributed stay empty and must not hold up the switch: the table is not in org_scoped_tables.
// A delivery is recorded after its message went out, so a closed organization does not refuse the row.
const UP: readonly string[] = [
  `SELECT mo.mo_rule_mode('isolation')`,
  `ALTER TABLE dingtalk_person_deliveries ADD COLUMN org_id text REFERENCES orgs (org_id)`,
  `CREATE TRIGGER dingtalk_person_deliveries_org_fill BEFORE INSERT ON dingtalk_person_deliveries
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_fill('forbidden')`,
  `CREATE TRIGGER dingtalk_person_deliveries_org_immutable BEFORE UPDATE OF org_id ON dingtalk_person_deliveries
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_immutable()`,
]

const DOWN: readonly string[] = [
  `DO $$
   BEGIN
     IF mo.mo_rule_mode('isolation') <> 'shadow' OR mo.mo_multi_org_latched() THEN
       RAISE EXCEPTION 'delivery organization down refused: isolation has left shadow' USING ERRCODE = '55000';
     END IF;
   END $$`,
  `DROP TRIGGER dingtalk_person_deliveries_org_immutable ON dingtalk_person_deliveries`,
  `DROP TRIGGER dingtalk_person_deliveries_org_fill ON dingtalk_person_deliveries`,
  `ALTER TABLE dingtalk_person_deliveries DROP COLUMN org_id`,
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

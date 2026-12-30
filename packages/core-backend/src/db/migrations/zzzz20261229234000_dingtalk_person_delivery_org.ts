import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'

// All pending migrations of a run share one transaction, so the table can be locked until the last of them ends. The
// recorded deliveries are therefore not written here: scripts/backfill-dingtalk-person-delivery-orgs.ts fills them.
// Those that cannot be attributed stay empty and must not hold up the switch: the table is not in org_scoped_tables.
// A delivery is recorded after its message went out, so a closed organization does not refuse the row.

/**
 * What is known of the organization of a delivery `d`, for the fill and for `down`. Where the fill once found the rule in
 * one organization and the record in another, it noted both in org_backfill_evidence. That stands from then on, also when
 * one of the two is deleted: only a decision (a row of level `disposition`) says more.
 */
export const DELIVERY_ORG_SOURCES = `
  LEFT JOIN automation_rules rule ON rule.id = d.automation_rule_id
  LEFT JOIN meta_sheets rule_sheet ON rule_sheet.id = rule.sheet_id
  LEFT JOIN meta_bases rule_base ON rule_base.id = rule_sheet.base_id
  LEFT JOIN meta_records record ON record.id = d.record_id
  LEFT JOIN meta_sheets record_sheet ON record_sheet.id = record.sheet_id
  LEFT JOIN meta_bases record_base ON record_base.id = record_sheet.base_id
  LEFT JOIN org_backfill_verdict noted ON noted.table_name = 'dingtalk_person_deliveries' AND noted.row_id = d.id`
export const DELIVERY_ORG_DISPUTED = `COALESCE(noted.verdict <> 'assigned', rule_base.org_id <> record_base.org_id, false)`
export const DELIVERY_ORG = `CASE WHEN NOT ${DELIVERY_ORG_DISPUTED} THEN
  COALESCE(noted.org_id, rule_base.org_id, record_base.org_id, (SELECT min(org_id) FROM orgs HAVING count(*) = 1)) END`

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
     LOCK TABLE dingtalk_person_deliveries, org_backfill_evidence IN SHARE ROW EXCLUSIVE MODE;
     -- What a row says and the fill could not say again would be lost: its rule and record are gone, belong elsewhere,
     -- or name two organizations, between which somebody has decided. What the fill noted stays for the next one.
     IF EXISTS (
       SELECT 1 FROM dingtalk_person_deliveries d ${DELIVERY_ORG_SOURCES}
        WHERE d.org_id IS NOT NULL AND d.org_id IS DISTINCT FROM ${DELIVERY_ORG}
     ) THEN
       RAISE EXCEPTION 'delivery organization down refused: the organization of a delivery cannot be derived again' USING ERRCODE = '55000';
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

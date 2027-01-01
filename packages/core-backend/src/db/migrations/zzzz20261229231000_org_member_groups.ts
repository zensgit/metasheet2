import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'

/**
 * Member groups are organization roots. Keep idx_platform_member_groups_name until the later application
 * switch: an older image still identifies groups in a deployment-wide namespace.
 * The three trigger functions live in public because the authorization operation fence pins their bodies.
 */

const READ_EVIDENCE = [
  `DELETE FROM org_backfill_evidence WHERE noted_by = 'migration:member-groups'`,
  // A projection's creator may just be the administrator who started the sync. An orphan marker still
  // identifies a projection. Compare the id as text so an arbitrary description cannot abort the backfill.
  `INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by)
   SELECT 'platform_member_groups', g.id::text, i.org_id, 'directory_integration', 'migration:member-groups'
     FROM platform_member_groups g JOIN directory_integrations i ON i.id::text = split_part(g.description, ':', 2)
    WHERE g.description LIKE 'dingtalk-sync-group:%:_%' AND i.org_id IS NOT NULL`,
  `INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by)
   SELECT 'platform_member_groups', g.id::text, h.org_id, 'created_by_home', 'migration:member-groups'
     FROM platform_member_groups g JOIN user_home_org h ON h.user_id = g.created_by
    WHERE g.description IS NULL OR g.description NOT LIKE 'dingtalk-sync-group:%:_%'`,
  `INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by)
   SELECT 'platform_member_groups', id::text, 'default', 'single_org', 'migration:member-groups'
     FROM platform_member_groups WHERE (SELECT count(*) FROM orgs) = 1`,
  `INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
   SELECT DISTINCT 'platform_member_groups', m.group_id::text, h.org_id, 'member_home', 'child', 'migration:member-groups'
     FROM platform_member_group_members m JOIN user_home_org h ON h.user_id = m.user_id`,
].join(';\n')

/** Run again after dispositions: evidence is read anew, and groups that were assigned before are corrected. */
export const APPLY_MEMBER_GROUP_VERDICTS = [
  READ_EVIDENCE,
  `UPDATE platform_member_groups g SET org_id = v.org_id
     FROM org_backfill_verdict v WHERE v.table_name = 'platform_member_groups' AND v.row_id = g.id::text
      AND v.verdict = 'assigned' AND g.org_id IS DISTINCT FROM v.org_id`,
].join(';\n')

const UP = [
  'ALTER TABLE platform_member_groups ADD COLUMN org_id text CONSTRAINT pmg_org_fk REFERENCES orgs (org_id)',
  'CREATE UNIQUE INDEX idx_platform_member_groups_org_name ON platform_member_groups (org_id, name)',
  APPLY_MEMBER_GROUP_VERDICTS,

  // Compatibility mode and an older image do not name the organization. As in the backfill, a projection has that of
  // the connection in its marker.
  `CREATE FUNCTION public.mo_pmg_org_fill() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS NULL AND NEW.description LIKE 'dingtalk-sync-group:%:_%' THEN
    SELECT i.org_id INTO NEW.org_id FROM public.directory_integrations i
     WHERE i.id::text = split_part(NEW.description, ':', 2);
  END IF;
  IF NEW.org_id IS NULL THEN
    IF (SELECT count(*) FROM (SELECT 1 FROM public.orgs LIMIT 2) x) = 1 THEN
      NEW.org_id := 'default';
    ELSIF mo.mo_rule_mode('isolation') = 'enforcing' THEN
      RAISE EXCEPTION 'org_id is required on %', TG_TABLE_NAME
        USING ERRCODE = '23502', CONSTRAINT = 'org_id_required';
    END IF;
  END IF;
  RETURN NEW;
END $$`,
  `CREATE FUNCTION public.mo_pmg_org_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id AND mo.mo_rule_mode('isolation') = 'enforcing' THEN
    RAISE EXCEPTION 'org_id of % is immutable', TG_TABLE_NAME
      USING ERRCODE = '23514', CONSTRAINT = 'org_id_immutable';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE FUNCTION public.mo_pmg_org_open() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status text;
BEGIN
  IF NEW.org_id IS NULL THEN RETURN NEW; END IF;
  SELECT status INTO v_status FROM public.orgs WHERE org_id = NEW.org_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'organization is not registered' USING ERRCODE = '23503', CONSTRAINT = 'org_not_registered';
  END IF;
  IF v_status = 'closed' THEN
    RAISE EXCEPTION 'the organization is closed' USING ERRCODE = '23514', CONSTRAINT = 'org_closed';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER pmg_org_fill BEFORE INSERT ON platform_member_groups
    FOR EACH ROW EXECUTE FUNCTION public.mo_pmg_org_fill()`,
  `CREATE TRIGGER pmg_org_immutable BEFORE UPDATE OF org_id ON platform_member_groups
    FOR EACH ROW EXECUTE FUNCTION public.mo_pmg_org_immutable()`,
  `CREATE TRIGGER pmg_org_open BEFORE INSERT ON platform_member_groups
    FOR EACH ROW EXECUTE FUNCTION public.mo_pmg_org_open()`,

  // Preserve every other table's installed check. Read this fenced table literally, outside the registry's
  // dynamic table list. Only the registered shape is checked. A connection may be assigned anew until the switch:
  // a projection is compared with its connection itself, not only with the last evidence.
  'ALTER FUNCTION mo.mo_scoped_table_blockers() RENAME TO mo_scoped_table_blockers_before_groups',
  `CREATE FUNCTION mo.mo_scoped_table_blockers()
RETURNS TABLE (table_name text, checked boolean, unattributed bigint, unresolved bigint, drift bigint)
LANGUAGE sql STABLE AS $$
  SELECT * FROM mo.mo_scoped_table_blockers_before_groups() WHERE table_name <> 'platform_member_groups'
  UNION ALL
  SELECT s.table_name, s.anchor_column = 'org_id' AND s.key_column = 'id' AND s.null_policy = 'forbidden',
         count(g.id) FILTER (WHERE o.org_id IS NULL),
         count(*) FILTER (WHERE v.verdict <> 'assigned'),
         count(*) FILTER (WHERE (v.verdict = 'assigned' AND g.org_id IS DISTINCT FROM v.org_id) OR g.org_id <> i.org_id)
    FROM public.org_scoped_tables s
    LEFT JOIN public.platform_member_groups g ON true
    LEFT JOIN public.directory_integrations i ON g.description LIKE 'dingtalk-sync-group:%:_%'
     AND i.id::text = split_part(g.description, ':', 2)
    LEFT JOIN public.orgs o ON o.org_id = g.org_id AND o.shape_ok
    LEFT JOIN public.org_backfill_verdict v ON v.table_name = s.table_name AND v.row_id = g.id::text
   WHERE s.table_name = 'platform_member_groups'
   GROUP BY s.table_name
   ORDER BY table_name
$$`,
  `INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy)
   VALUES ('platform_member_groups', 'org_id', 'forbidden')`,
]

const DOWN = [
  `DO $$
BEGIN
  PERFORM 1 FROM org_isolation_rules ORDER BY rule FOR UPDATE;
  IF EXISTS (SELECT 1 FROM org_isolation_rules WHERE rule = 'multi_org_data' AND mode <> 'absent') THEN
    RAISE EXCEPTION 'member groups down refused: multi-organization data is latched' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM org_isolation_rules
              WHERE (rule = 'registry' AND mode <> 'open')
                 OR (rule IN ('single_home', 'isolation', 'directory_sources') AND mode <> 'shadow')) THEN
    RAISE EXCEPTION 'member groups down refused: a switch has left its initial mode' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM org_backfill_evidence WHERE table_name = 'platform_member_groups'
              AND (level = 'disposition' OR noted_by <> 'migration:member-groups')) THEN
    RAISE EXCEPTION 'member groups down refused: ownership decisions exist' USING ERRCODE = '55000';
  END IF;
END $$`,
  // Down drops the column, so what it says has to be what up would write again, judged on the evidence of now.
  'LOCK TABLE platform_member_groups IN ACCESS EXCLUSIVE MODE',
  READ_EVIDENCE,
  `DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM platform_member_groups g
               LEFT JOIN org_backfill_verdict v ON v.table_name = 'platform_member_groups' AND v.row_id = g.id::text
                AND v.verdict = 'assigned'
              WHERE g.org_id IS NOT NULL AND v.org_id IS DISTINCT FROM g.org_id) THEN
    RAISE EXCEPTION 'member groups down refused: ownership cannot be derived again' USING ERRCODE = '55000';
  END IF;
END $$`,
  `DELETE FROM org_scoped_tables WHERE table_name = 'platform_member_groups'`,
  `DELETE FROM org_backfill_evidence WHERE table_name = 'platform_member_groups'`,
  'DROP FUNCTION mo.mo_scoped_table_blockers()',
  'ALTER FUNCTION mo.mo_scoped_table_blockers_before_groups() RENAME TO mo_scoped_table_blockers',
  'DROP TRIGGER pmg_org_open ON platform_member_groups',
  'DROP TRIGGER pmg_org_immutable ON platform_member_groups',
  'DROP TRIGGER pmg_org_fill ON platform_member_groups',
  'DROP FUNCTION public.mo_pmg_org_open(), public.mo_pmg_org_immutable(), public.mo_pmg_org_fill()',
  'DROP INDEX idx_platform_member_groups_org_name',
  'ALTER TABLE platform_member_groups DROP COLUMN org_id',
]

// Every check of a member group waits behind an ALTER that waits for its table, so this waits only for a while.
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

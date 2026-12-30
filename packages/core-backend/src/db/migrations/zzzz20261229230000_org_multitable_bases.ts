import { createHash } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'
import { MO_A2A_ORGANIZATION_ID_COLUMNS, MO_A2A_ORGANIZATION_ID_TABLES } from './_org-registry-columns'
import { identifierArrayLiteral, MO_A2A_COLUMN_SHAPE, MO_A2A_TABLE_SHAPE, MO_A2A_UP_STATEMENTS } from './zzzz20261217100000_org_registry'

/** MO-H1 (ADR v5 B.3, shapes 1 and 2): a base names its organization; a sheet belongs to the organization of its base. */

// Keep the registry's guard and its two identifier lists frozen. Only the base anchor is an organization id.
const blockers = MO_A2A_UP_STATEMENTS.find(statement => /^CREATE FUNCTION mo\.mo_scoped_table_blockers\(\)/.test(statement))
if (!blockers) throw new Error('Missing organization registry blocker function')
const ORIGINAL_BLOCKERS = blockers.replace(/^CREATE /, 'CREATE OR REPLACE ')
const BASE_BLOCKERS = ORIGINAL_BLOCKERS
  .replace(identifierArrayLiteral(MO_A2A_ORGANIZATION_ID_TABLES, MO_A2A_TABLE_SHAPE),
    identifierArrayLiteral([...MO_A2A_ORGANIZATION_ID_TABLES, 'meta_bases', 'meta_sheets'], MO_A2A_TABLE_SHAPE))
  .replace(identifierArrayLiteral(MO_A2A_ORGANIZATION_ID_COLUMNS, MO_A2A_COLUMN_SHAPE),
    identifierArrayLiteral([...MO_A2A_ORGANIZATION_ID_COLUMNS, 'meta_bases.org_id'], MO_A2A_COLUMN_SHAPE))

// The provisioning plugin trims the tenant and refuses blank ids. The registry may still contain them in shadow.
export function stockPreparationBaseId(orgId: string): string | null {
  const tenant = orgId.trim()
  if (!tenant) return null
  const digest = createHash('sha1').update(`${tenant}:stock-preparation`, 'utf8').digest('hex').slice(0, 24)
  return `base_integration-core_sp_${digest}`
}

/** The author of what this migration derives. Evidence noted by anyone else is not its to delete. */
const NOTED_BY = 'migration:h1'

async function collectEvidence(db: Kysely<unknown>): Promise<void> {
  const orgs = (await sql<{ org_id: string }>`SELECT org_id FROM orgs`.execute(db)).rows.map(row => row.org_id)
  // One snapshot of the evidence. Plugin namespaces have both a short and a plugin-prefixed spelling;
  // match the final suffix so that a colon inside an organization id is preserved.
  await sql`INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, level, noted_by)
    SELECT 'meta_bases', b.id, o.org_id, 'elearning_registry', 'direct', ${sql.lit(NOTED_BY)}
      FROM elearning_stats_multitable_sheets r JOIN meta_bases b ON b.id = r.base_id JOIN orgs o ON o.org_id = r.org_id
    UNION ALL
    SELECT 'meta_bases', b.id, o.org_id, 'elearning_results', 'direct', ${sql.lit(NOTED_BY)}
      FROM elearning_assignment_result_sheets r JOIN meta_bases b ON b.id = r.base_id JOIN orgs o ON o.org_id = r.org_id
    UNION ALL
    SELECT 'meta_bases', b.id, d.org_id, 'stock_preparation', 'direct', ${sql.lit(NOTED_BY)}
      FROM unnest(${orgs}::text[], ${orgs.map(stockPreparationBaseId)}::text[]) AS d(org_id, base_id)
      JOIN meta_bases b ON b.id = d.base_id
    UNION ALL
    SELECT 'meta_bases', b.id, h.org_id, 'created_by_home', 'direct', ${sql.lit(NOTED_BY)}
      FROM meta_bases b JOIN user_home_org h ON h.user_id = b.created_by
    UNION ALL
    SELECT 'meta_bases', b.id, h.org_id, 'owner_home', 'direct', ${sql.lit(NOTED_BY)}
      FROM meta_bases b JOIN user_home_org h ON h.user_id = b.owner_id
    UNION ALL
    SELECT 'meta_bases', b.id, o.org_id, 'single_org', 'direct', ${sql.lit(NOTED_BY)}
      FROM meta_bases b CROSS JOIN orgs o WHERE (SELECT count(*) FROM orgs) = 1
    UNION ALL
    SELECT DISTINCT 'meta_bases', s.base_id, o.org_id, 'plugin_registry', 'child', ${sql.lit(NOTED_BY)}
      FROM plugin_multitable_object_registry r JOIN meta_sheets s ON s.id = r.sheet_id
      JOIN orgs o ON o.org_id = substring(r.project_id FROM '^(.+):(?:plugin-)?(?:integration-core|attendance|after-sales)$')
     WHERE s.base_id IS NOT NULL
    -- What someone else noted from the same source says the same and stays theirs.
    ON CONFLICT (table_name, row_id, source, org_id) DO NOTHING`.execute(db)
}

/** The base `b` that gets the mark of a default where its organization, which `org` says, has none. */
const markedByBackfill = (org: string): string => `b.id = 'base_legacy' AND ${org} IS NOT NULL AND b.deleted_at IS NULL`

/**
 * Reapply after dispositions in shadow. A settled verdict may correct a previous assignment.
 * An organization keeps the default base it has: a base that changes organization arrives without the mark, and the
 * legacy base takes it only where there is none. A deleted base is nobody's default: it neither takes the mark nor, where
 * it still carries it, stands in the way of another (the index, the guard and `ensureLegacyBase` read it the same way).
 */
export async function applyBaseVerdicts(db: Kysely<unknown>): Promise<void> {
  await sql`UPDATE meta_bases b SET org_id = v.org_id, is_org_default = false FROM org_backfill_verdict v
    WHERE v.table_name = 'meta_bases' AND v.row_id = b.id AND v.verdict = 'assigned'
      AND b.org_id IS DISTINCT FROM v.org_id`.execute(db)
  await sql`UPDATE meta_bases b SET is_org_default = true
    WHERE ${sql.raw(markedByBackfill('b.org_id'))}
      AND NOT EXISTS (SELECT 1 FROM meta_bases d WHERE d.org_id = b.org_id AND d.is_org_default AND d.deleted_at IS NULL)`.execute(db)
}

const UP: readonly string[] = [
  // Take the sheet writer lock before the exclusive lock on bases: a sheet insert checks its base by foreign key.
  `CREATE FUNCTION mo.mo_sheet_base_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE new_org text; old_org text;
BEGIN
  IF mo.mo_rule_mode('isolation') <> 'enforcing' THEN RETURN NEW; END IF;
  IF NEW.base_id IS NULL THEN
    IF TG_OP = 'INSERT' AND (SELECT count(*) FROM (SELECT 1 FROM public.orgs LIMIT 2) x) = 1 THEN
      SELECT id INTO NEW.base_id FROM public.meta_bases WHERE org_id = 'default' AND is_org_default AND deleted_at IS NULL;
    END IF;
    IF NEW.base_id IS NULL THEN
      RAISE EXCEPTION 'a sheet needs a base' USING ERRCODE = '23502', CONSTRAINT = 'sheet_base_required';
    END IF;
    RETURN NEW;
  END IF;
  IF TG_OP = 'UPDATE' AND NEW.base_id IS DISTINCT FROM OLD.base_id THEN
    SELECT org_id INTO new_org FROM public.meta_bases WHERE id = NEW.base_id;
    SELECT org_id INTO old_org FROM public.meta_bases WHERE id = OLD.base_id;
    IF new_org IS DISTINCT FROM old_org THEN
      RAISE EXCEPTION 'a sheet cannot move to a base of another organization'
        USING ERRCODE = '23514', CONSTRAINT = 'sheet_base_same_org';
    END IF;
  END IF;
  RETURN NEW;
END $$`,
  // Sorts before stock_prep_project_delete_scoped_write and the sheet authorization version triggers.
  `CREATE TRIGGER meta_sheets_base_guard BEFORE INSERT OR UPDATE OF base_id ON meta_sheets
    FOR EACH ROW EXECUTE FUNCTION mo.mo_sheet_base_guard()`,
  'ALTER TABLE meta_bases ADD COLUMN org_id text REFERENCES orgs (org_id)',
  'ALTER TABLE meta_bases ADD COLUMN is_org_default boolean NOT NULL DEFAULT false',
  BASE_BLOCKERS,
  `INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy) VALUES
    ('meta_bases', 'org_id', 'forbidden'), ('meta_sheets', 'base_id', 'forbidden')`,
]

const LISTED_AT = `COALESCE(created_at, 'infinity'::timestamptz)`

const AFTER_BACKFILL: readonly string[] = [
  'CREATE UNIQUE INDEX meta_bases_one_org_default ON meta_bases (org_id) WHERE is_org_default AND deleted_at IS NULL',
  // The order of the lists in strict mode (src/multitable/readable-batches.ts), which go on from the last row they saw:
  // the bases of an organization, all sheets, the sheets of a base.
  `CREATE INDEX meta_bases_listed ON meta_bases (org_id, (${LISTED_AT}), id) WHERE deleted_at IS NULL`,
  `CREATE INDEX meta_sheets_listed ON meta_sheets ((${LISTED_AT}), id) WHERE deleted_at IS NULL`,
  `CREATE INDEX meta_sheets_base_listed ON meta_sheets (base_id, (${LISTED_AT}), id) WHERE deleted_at IS NULL`,
  // Fill sorts before open so the status check also sees an implicitly assigned organization.
  `CREATE TRIGGER meta_bases_org_fill BEFORE INSERT ON meta_bases
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_fill('forbidden')`,
  `CREATE TRIGGER meta_bases_org_open BEFORE INSERT ON meta_bases
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_open()`,
  `CREATE TRIGGER meta_bases_org_immutable BEFORE UPDATE OF org_id ON meta_bases
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_immutable()`,
]

const DOWN_ALLOWED = `DO $$
BEGIN
  LOCK TABLE org_isolation_rules IN SHARE MODE;
  IF mo.mo_multi_org_latched() THEN
    RAISE EXCEPTION 'MO-H1 down refused: multi-organization data is latched' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM org_isolation_rules
              WHERE revision <> 1 OR mode <> CASE rule WHEN 'registry' THEN 'open' WHEN 'multi_org_data' THEN 'absent'
                                                      WHEN 'grant_scope' THEN 'global' ELSE 'shadow' END) THEN
    RAISE EXCEPTION 'MO-H1 down refused: a switch has left its initial mode' USING ERRCODE = '55000';
  END IF;
  -- Hold off a disposition between the check and removal of the derived evidence.
  LOCK TABLE org_backfill_evidence IN SHARE ROW EXCLUSIVE MODE;
  IF EXISTS (SELECT 1 FROM org_backfill_evidence
              WHERE table_name IN ('meta_bases', 'meta_sheets') AND level = 'disposition') THEN
    RAISE EXCEPTION 'MO-H1 down refused: a disposition exists' USING ERRCODE = '55000';
  END IF;
  -- No base changes hands between the comparison below and the end of the columns. Sheets first, as in up.
  LOCK TABLE meta_sheets, meta_bases IN ACCESS EXCLUSIVE MODE;
END $$`

const OWN_EVIDENCE_GONE =
  `DELETE FROM org_backfill_evidence WHERE table_name IN ('meta_bases', 'meta_sheets') AND noted_by = '${NOTED_BY}'`

/**
 * Down drops the two columns, so what they say has to be what up would write again: from the evidence others keep and
 * the evidence derived anew. An organization a base was given by hand or by the request that made it, or that its
 * evidence no longer supports, exists nowhere else.
 * The marks are compared both ways and on deleted bases too. A deleted base keeps its mark, and if it comes back it is
 * the default again or is refused beside the present one; without the mark it would come back as an ordinary base.
 * What up would mark follows from the organization that up would give, not from the one of now: a legacy base that
 * belongs to nobody yet, while there is evidence by now, comes back as a default.
 */
const DOWN_REVERSIBLE = `DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM meta_bases b
               LEFT JOIN org_backfill_verdict v ON v.table_name = 'meta_bases' AND v.row_id = b.id AND v.verdict = 'assigned'
              WHERE b.org_id IS NOT NULL AND v.org_id IS DISTINCT FROM b.org_id) THEN
    RAISE EXCEPTION 'MO-H1 down refused: the organization of a base cannot be derived again' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM meta_bases b
               LEFT JOIN org_backfill_verdict v ON v.table_name = 'meta_bases' AND v.row_id = b.id AND v.verdict = 'assigned'
              WHERE b.is_org_default <> (${markedByBackfill('v.org_id')})) THEN
    RAISE EXCEPTION 'MO-H1 down refused: a default base cannot be derived again' USING ERRCODE = '55000';
  END IF;
END $$`

const DOWN: readonly string[] = [
  'DROP TRIGGER meta_sheets_base_guard ON meta_sheets',
  'DROP FUNCTION mo.mo_sheet_base_guard()',
  'DROP TRIGGER meta_bases_org_immutable ON meta_bases',
  'DROP TRIGGER meta_bases_org_open ON meta_bases',
  'DROP TRIGGER meta_bases_org_fill ON meta_bases',
  OWN_EVIDENCE_GONE,
  `DELETE FROM org_scoped_tables WHERE table_name IN ('meta_bases', 'meta_sheets')`,
  ORIGINAL_BLOCKERS,
  'DROP INDEX meta_sheets_base_listed, meta_sheets_listed, meta_bases_listed, meta_bases_one_org_default',
  'ALTER TABLE meta_bases DROP COLUMN is_org_default',
  'ALTER TABLE meta_bases DROP COLUMN org_id',
]

export async function up(db: Kysely<unknown>): Promise<void> {
  const saved = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  for (const statement of UP) await sql.raw(statement).execute(db)
  await collectEvidence(db)
  await applyBaseVerdicts(db)
  for (const statement of AFTER_BACKFILL) await sql.raw(statement).execute(db)
  await restoreMigrationTimeouts(db, saved)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const saved = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  await sql.raw(DOWN_ALLOWED).execute(db)
  // Judged on what up would find now, not on what it noted then.
  await sql.raw(OWN_EVIDENCE_GONE).execute(db)
  await collectEvidence(db)
  await sql.raw(DOWN_REVERSIBLE).execute(db)
  for (const statement of DOWN) await sql.raw(statement).execute(db)
  await restoreMigrationTimeouts(db, saved)
}

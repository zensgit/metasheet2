import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'

// MO-H10c: the organization column of queued automation events, plugin storage and invitations. No writer needs the
// column: compatibility mode writes what it wrote before, and the version before this one keeps working on this schema.

const TABLES = `('meta_automation_outbox', 'plugin_kv', 'user_invites')`

// What a queued event points at: the sheet, the approval, the tenant of an integration run.
const OUTBOX_OBJECTS = `
  SELECT o.id, b.org_id, 'sheet_base' AS source
    FROM meta_automation_outbox o JOIN meta_sheets s ON s.id = o.payload->>'sheetId' JOIN meta_bases b ON b.id = s.base_id
   WHERE b.org_id IS NOT NULL
  UNION
  SELECT o.id, a.org_id, 'approval_instance'
    FROM meta_automation_outbox o JOIN approval_instances i ON i.id = o.payload#>>'{approval,instanceId}'
    JOIN orgs a ON a.org_id = i.org_id AND a.shape_ok
  UNION
  SELECT o.id, a.org_id, 'run_route'
    FROM meta_automation_outbox o JOIN orgs a ON a.org_id = o.payload#>>'{route,tenantId}' AND a.shape_ok`

// A record of the integration plugin names its tenant, its sheets, or both. A row of this table is identified by its
// two key columns, written as a JSON array: ["<plugin>", "<key>"].
const STORAGE_OBJECTS = `
  SELECT jsonb_build_array(k.plugin, k.key)::text AS id, a.org_id, 'tenant' AS source
    FROM plugin_kv k JOIN orgs a ON a.org_id = k.value->>'tenantId' AND a.shape_ok
   WHERE k.plugin = 'plugin-integration-core'
  UNION
  SELECT jsonb_build_array(k.plugin, k.key)::text, b.org_id, 'sheet_base'
    FROM plugin_kv k
   CROSS JOIN LATERAL (VALUES (k.value->>'sheetId'), (k.value#>>'{target,sheetId}'),
     (k.value#>>'{actionSnapshot,target,sheetId}'),
     (CASE WHEN starts_with(k.key, 'stockPrepManualRows:lastPull:v1:')
           THEN substr(k.key, length('stockPrepManualRows:lastPull:v1:') + 1) END)) r (sheet_id)
    JOIN meta_sheets s ON s.id = r.sheet_id JOIN meta_bases b ON b.id = s.base_id
   WHERE k.plugin = 'plugin-integration-core' AND b.org_id IS NOT NULL`

const OUTBOX_EVIDENCE = `${OUTBOX_OBJECTS}
  UNION
  SELECT t.id, o.org_id, 'single_org' FROM meta_automation_outbox t CROSS JOIN orgs o WHERE (SELECT count(*) FROM orgs) = 1`

const STORAGE_EVIDENCE = `${STORAGE_OBJECTS}
  UNION
  SELECT jsonb_build_array(t.plugin, t.key)::text, o.org_id, 'single_org'
    FROM plugin_kv t CROSS JOIN orgs o WHERE (SELECT count(*) FROM orgs) = 1`

// An invitation belongs to the organization that sent it: that of its sender, and that of the account it admits into.
// Where somebody who has been elsewhere is today says nothing about an invitation from before. Where the two disagree,
// nobody is named.
const INVITE_EVIDENCE = `
  SELECT i.id::text AS id, h.org_id, 'inviter_home' AS source
    FROM user_invites i JOIN user_home_org h ON h.user_id = i.invited_by
   WHERE NOT EXISTS (SELECT 1 FROM user_orgs m WHERE m.user_id = h.user_id AND m.org_id <> h.org_id)
  UNION
  SELECT i.id::text, h.org_id, 'invitee_home'
    FROM user_invites i JOIN user_home_org h ON h.user_id = i.user_id
   WHERE NOT EXISTS (SELECT 1 FROM user_orgs m WHERE m.user_id = h.user_id AND m.org_id <> h.org_id)
  UNION
  SELECT i.id::text, o.org_id, 'single_org' FROM user_invites i CROSS JOIN orgs o WHERE (SELECT count(*) FROM orgs) = 1`

// The ledger key holds a row id of this many bytes; a longer one gets no evidence and is counted as unattributed.
const note = (table: string, evidence: string) =>
  `INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by)
   SELECT '${table}', e.id, e.org_id, e.source, 'migration:remaining' FROM (${evidence}) e WHERE octet_length(e.id) <= 2000`

// Assigning the organization of a record is not a write of the record. Two row triggers are held while it happens: the one
// a database installed with the SQL migration 008 has, which would stamp every record as written now and so make old jobs
// of a project look alive; and the fence between writers and a project deletion, which would take a lock of its own for
// every record, more than a large installation has to give. Holding them takes the table from the writers until this
// transaction ends, so nothing slips past. A trigger that is not there, or not enabled, is left as it is.
const ASSIGN_STORAGE = `DO $$
DECLARE fenced boolean; stamped boolean;
BEGIN
  SELECT count(*) FILTER (WHERE tgname = 'stock_prep_project_delete_kv_update') > 0,
         count(*) FILTER (WHERE tgname = 'update_plugin_kv_updated_at') > 0
    INTO fenced, stamped
    FROM pg_catalog.pg_trigger WHERE tgrelid = 'public.plugin_kv'::regclass AND tgenabled = 'O';
  IF fenced THEN ALTER TABLE plugin_kv DISABLE TRIGGER stock_prep_project_delete_kv_update; END IF;
  IF stamped THEN ALTER TABLE plugin_kv DISABLE TRIGGER update_plugin_kv_updated_at; END IF;
  UPDATE plugin_kv t SET org_id = v.org_id FROM org_backfill_verdict v
    WHERE v.table_name = 'plugin_kv' AND v.row_id = jsonb_build_array(t.plugin, t.key)::text AND v.verdict = 'assigned'
      AND t.org_id IS DISTINCT FROM v.org_id;
  IF fenced THEN ALTER TABLE plugin_kv ENABLE TRIGGER stock_prep_project_delete_kv_update; END IF;
  IF stamped THEN ALTER TABLE plugin_kv ENABLE TRIGGER update_plugin_kv_updated_at; END IF;
END $$`

/** Run again after dispositions: evidence is read anew, and rows that were assigned before are corrected. */
export const APPLY_REMAINING_ORG_VERDICTS = [
  // Only its own: what somebody decided, or noted from elsewhere, stays.
  `DELETE FROM org_backfill_evidence
    WHERE table_name IN ${TABLES} AND noted_by = 'migration:remaining' AND level = 'direct'`,
  note('meta_automation_outbox', OUTBOX_EVIDENCE),
  note('plugin_kv', STORAGE_EVIDENCE),
  note('user_invites', INVITE_EVIDENCE),
  `UPDATE meta_automation_outbox t SET org_id = v.org_id FROM org_backfill_verdict v
    WHERE v.table_name = 'meta_automation_outbox' AND v.row_id = t.id AND v.verdict = 'assigned'
      AND t.org_id IS DISTINCT FROM v.org_id`,
  ASSIGN_STORAGE,
  `UPDATE user_invites t SET org_id = v.org_id FROM org_backfill_verdict v
    WHERE v.table_name = 'user_invites' AND v.row_id = t.id::text AND v.verdict = 'assigned'
      AND t.org_id IS DISTINCT FROM v.org_id`,
].join(';\n')

// An older or a compatibility writer names no organization. While there is only one, the row is its row. With several it
// stays empty and is counted, also once isolation is enforced: an event, a record or an invitation that nothing places is
// not worth failing the write it belongs to.
const FILL = `CREATE FUNCTION mo.mo_org_fill_sole() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS NULL AND (SELECT count(*) FROM (SELECT 1 FROM public.orgs LIMIT 2) x) = 1 THEN
    NEW.org_id := 'default';
  END IF;
  RETURN NEW;
END $$`

const guards = (table: string) => [
  `CREATE TRIGGER ${table}_org_fill BEFORE INSERT ON ${table}
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_fill_sole()`,
  `CREATE TRIGGER ${table}_org_open BEFORE INSERT ON ${table}
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_open()`,
]

// The organization of a queued event or a stored record does not change. An invitation is sent again by whoever sends it,
// so its organization can.
const frozen = (table: string) =>
  `CREATE TRIGGER ${table}_org_immutable BEFORE UPDATE OF org_id ON ${table}
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_immutable()`

const UP: readonly string[] = [
  `SELECT mo.mo_rule_mode('isolation')`,
  `ALTER TABLE meta_automation_outbox ADD COLUMN org_id text REFERENCES orgs (org_id)`,
  `ALTER TABLE plugin_kv ADD COLUMN org_id text REFERENCES orgs (org_id)`,
  `ALTER TABLE user_invites ADD COLUMN org_id text REFERENCES orgs (org_id)`,
  APPLY_REMAINING_ORG_VERDICTS,

  FILL,
  ...guards('meta_automation_outbox'),
  ...guards('plugin_kv'),
  ...guards('user_invites'),
  frozen('meta_automation_outbox'),
  frozen('plugin_kv'),

  // The base of a sheet may be assigned anew until the switch, so the switch compares an event or a record with what it
  // points at, not only with the last evidence. A recorded decision settles a row. An invitation is compared with the
  // verdict only: where its people are today may rightly differ from who sent it.
  `ALTER FUNCTION mo.mo_scoped_table_blockers() RENAME TO mo_scoped_table_blockers_before_remaining`,
  `CREATE FUNCTION mo.mo_scoped_table_blockers()
   RETURNS TABLE (table_name text, checked boolean, unattributed bigint, unresolved bigint, drift bigint)
   LANGUAGE sql STABLE AS $$
     WITH pointed AS (
       SELECT x.table_name, x.id, min(x.org_id) AS low, max(x.org_id) AS high
         FROM (SELECT 'meta_automation_outbox' AS table_name, e.id, e.org_id FROM (${OUTBOX_OBJECTS}) e
               UNION ALL
               SELECT 'plugin_kv', e.id, e.org_id FROM (${STORAGE_OBJECTS}) e) x
        GROUP BY x.table_name, x.id
     ), stored AS (
       SELECT 'meta_automation_outbox' AS table_name, id AS row_id, org_id FROM public.meta_automation_outbox
       UNION ALL
       SELECT 'plugin_kv', jsonb_build_array(plugin, key)::text, org_id FROM public.plugin_kv
       UNION ALL
       SELECT 'user_invites', id::text, org_id FROM public.user_invites
     )
     SELECT p.* FROM mo.mo_scoped_table_blockers_before_remaining() p WHERE p.table_name NOT IN ${TABLES}
     UNION ALL
     SELECT s.table_name,
            (s.table_name, s.anchor_column, s.key_column, s.null_policy) IN
              (('meta_automation_outbox', 'org_id', 'id', 'forbidden'), ('plugin_kv', 'org_id', 'key', 'forbidden'),
               ('user_invites', 'org_id', 'id', 'forbidden')),
            count(r.row_id) FILTER (WHERE o.org_id IS NULL),
            count(*) FILTER (WHERE v.verdict <> 'assigned'),
            count(*) FILTER (WHERE (v.verdict = 'assigned' AND r.org_id IS DISTINCT FROM v.org_id)
              OR ((p.low <> r.org_id OR p.high <> r.org_id)
                  AND NOT EXISTS (SELECT 1 FROM public.org_backfill_evidence d
                                   WHERE d.table_name = s.table_name AND d.row_id = r.row_id
                                     AND d.level = 'disposition')))
       FROM public.org_scoped_tables s
       LEFT JOIN stored r ON r.table_name = s.table_name
       LEFT JOIN public.orgs o ON o.org_id = r.org_id AND o.shape_ok
       LEFT JOIN public.org_backfill_verdict v ON v.table_name = s.table_name AND v.row_id = r.row_id
       LEFT JOIN pointed p ON p.table_name = s.table_name AND p.id = r.row_id
      WHERE s.table_name IN ${TABLES}
      GROUP BY s.table_name, s.anchor_column, s.key_column, s.null_policy
      ORDER BY 1
   $$`,
  `INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy, key_column) VALUES
    ('meta_automation_outbox', 'org_id', 'forbidden', 'id'),
    ('plugin_kv', 'org_id', 'forbidden', 'key'),
    ('user_invites', 'org_id', 'forbidden', 'id')`,
]

// Down takes the columns away, so whatever they hold has to be what up would write again, judged on the evidence of now.
const underivable = (table: string, rowId: string, evidence: string) =>
  `SELECT 1 FROM ${table} t
     LEFT JOIN (SELECT id, min(org_id) AS org_id FROM (${evidence}) e
                 GROUP BY id HAVING count(DISTINCT org_id) = 1) v ON v.id = ${rowId}
    WHERE t.org_id IS NOT NULL AND t.org_id IS DISTINCT FROM v.org_id`

const DOWN: readonly string[] = [
  `DO $$
   BEGIN
     IF mo.mo_rule_mode('isolation') <> 'shadow' OR mo.mo_multi_org_latched() THEN
       RAISE EXCEPTION 'Remaining organization columns down refused: isolation has left shadow' USING ERRCODE = '55000';
     END IF;
     LOCK TABLE meta_automation_outbox, plugin_kv, user_invites, org_backfill_evidence IN SHARE ROW EXCLUSIVE MODE;
     IF EXISTS (SELECT 1 FROM org_backfill_evidence WHERE table_name IN ${TABLES}
                  AND (level = 'disposition' OR noted_by <> 'migration:remaining')) THEN
       RAISE EXCEPTION 'Remaining organization columns down refused: ownership evidence has been recorded'
         USING ERRCODE = '55000';
     END IF;
     IF EXISTS (${underivable('meta_automation_outbox', 't.id', OUTBOX_EVIDENCE)})
        OR EXISTS (${underivable('plugin_kv', 'jsonb_build_array(t.plugin, t.key)::text', STORAGE_EVIDENCE)})
        OR EXISTS (${underivable('user_invites', 't.id::text', INVITE_EVIDENCE)}) THEN
       RAISE EXCEPTION 'Remaining organization columns down refused: ownership cannot be derived again'
         USING ERRCODE = '55000';
     END IF;
   END $$`,
  `DELETE FROM org_scoped_tables WHERE table_name IN ${TABLES}`,
  `DELETE FROM org_backfill_evidence WHERE table_name IN ${TABLES}`,
  `DROP FUNCTION mo.mo_scoped_table_blockers()`,
  `ALTER FUNCTION mo.mo_scoped_table_blockers_before_remaining() RENAME TO mo_scoped_table_blockers`,
  `DROP TRIGGER plugin_kv_org_immutable ON plugin_kv`,
  `DROP TRIGGER meta_automation_outbox_org_immutable ON meta_automation_outbox`,
  ...['meta_automation_outbox', 'plugin_kv', 'user_invites'].flatMap(table => [
    `DROP TRIGGER ${table}_org_open ON ${table}`,
    `DROP TRIGGER ${table}_org_fill ON ${table}`,
    `ALTER TABLE ${table} DROP COLUMN org_id`,
  ]),
  `DROP FUNCTION mo.mo_org_fill_sole()`,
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

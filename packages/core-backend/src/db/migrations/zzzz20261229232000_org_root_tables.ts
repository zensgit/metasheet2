import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'

// Creation sets owner_id. Only numeric actors have a separate creator id in the audit log.
// A legacy connection pointer counts only with the server's owner stamp.
// A tenant that the backfill assigned is no evidence of its own: the one before it is.
const EVIDENCE = `INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by)
  SELECT DISTINCT e.*, 'migration:root-tables' FROM (
    SELECT 'data_sources' AS table_name, d.id, h.org_id, 'owner_home' AS source
      FROM data_sources d JOIN user_home_org h ON h.user_id = d.owner_id
    UNION ALL
    SELECT 'data_sources', d.id, h.org_id, 'creator_home'
      FROM data_sources d JOIN (
        SELECT resource_id, user_id FROM audit_logs
          WHERE resource_type = 'data_source' AND event_type = 'CREATE' AND action = 'create'
        UNION ALL
        SELECT resource_id, user_id FROM audit_logs_archive
          WHERE resource_type = 'data_source' AND event_type = 'CREATE' AND action = 'create'
      ) a ON a.resource_id = d.id JOIN user_home_org h ON h.user_id = a.user_id::text
    UNION ALL
    SELECT 'data_sources', d.id, o.org_id, 'tenant'
      FROM data_sources d JOIN orgs o ON o.org_id = COALESCE(d.tenant_before, d.tenant_id) AND o.shape_ok WHERE NOT d.tenant_backfilled
    UNION ALL
    SELECT 'data_sources', d.id, o.org_id, 'connection'
      FROM data_sources d JOIN integration_external_systems c ON c.connection_id = d.id
        OR (c.connection_id IS NULL AND c.config->>'dataSourceId' = d.id AND c.config->>'dataSourceOwnerId' = d.owner_id)
      JOIN orgs o ON o.org_id = c.tenant_id AND o.shape_ok
    UNION ALL
    SELECT 'data_sources', d.id, 'default', 'single_org' FROM data_sources d
      WHERE (d.tenant_backfilled OR NULLIF(btrim(d.tenant_id), '') IS NULL) AND (SELECT count(*) FROM orgs) = 1
    UNION ALL
    SELECT 'meta_multitable_template_installs', i.scope_digest, b.org_id, 'installed_base'
      FROM meta_multitable_template_installs i JOIN meta_bases b ON b.id = i.base_id WHERE b.org_id IS NOT NULL
    UNION ALL
    SELECT 'dingtalk_group_destinations', d.id, o.org_id, 'org_scope'
      FROM dingtalk_group_destinations d JOIN orgs o ON o.org_id = d.org_id AND o.shape_ok
    UNION ALL
    SELECT 'dingtalk_group_destinations', d.id, b.org_id, 'sheet_base'
      FROM dingtalk_group_destinations d JOIN meta_sheets s ON s.id = d.sheet_id
      JOIN meta_bases b ON b.id = s.base_id WHERE b.org_id IS NOT NULL
    UNION ALL
    SELECT 'dingtalk_group_destinations', d.id, h.org_id, 'creator_home'
      FROM dingtalk_group_destinations d JOIN user_home_org h ON h.user_id = d.created_by
      WHERE d.sheet_id IS NULL AND d.org_id IS NULL
    UNION ALL
    SELECT 'dingtalk_group_destinations', d.id, 'default', 'single_org' FROM dingtalk_group_destinations d
      WHERE d.org_id IS NULL AND (SELECT count(*) FROM orgs) = 1
  ) e`

async function readEvidence(db: Kysely<unknown>): Promise<void> {
  await sql`DELETE FROM org_backfill_evidence WHERE noted_by = 'migration:root-tables'`.execute(db)
  await sql.raw(EVIDENCE).execute(db)
}

/**
 * Run again after dispositions: evidence is read anew, and rows that were assigned before are corrected. A source that
 * is given back to the tenant it had before has nothing replaced any more, so `tenant_before` is empty again.
 */
export async function applyRootTableVerdicts(db: Kysely<unknown>): Promise<void> {
  if (!db.isTransaction) return db.transaction().execute(applyRootTableVerdicts)
  await readEvidence(db)
  await sql`UPDATE data_sources r SET tenant_id = v.org_id,
      tenant_backfilled = r.tenant_backfilled OR NULLIF(btrim(r.tenant_id), '') IS NULL,
      tenant_before = CASE WHEN r.tenant_before = v.org_id THEN NULL
        WHEN r.tenant_backfilled OR r.tenant_before IS NOT NULL THEN r.tenant_before ELSE r.tenant_id END
    FROM org_backfill_verdict v
    WHERE v.table_name = 'data_sources' AND v.row_id = r.id AND v.verdict = 'assigned'
      AND r.tenant_id IS DISTINCT FROM v.org_id`.execute(db)
  await sql`UPDATE meta_multitable_template_installs r SET owner_org_id = v.org_id FROM org_backfill_verdict v
    WHERE v.table_name = 'meta_multitable_template_installs' AND v.row_id = r.scope_digest AND v.verdict = 'assigned'
      AND r.owner_org_id IS DISTINCT FROM v.org_id`.execute(db)
  await sql`UPDATE dingtalk_group_destinations r SET owner_org_id = v.org_id FROM org_backfill_verdict v
    WHERE v.table_name = 'dingtalk_group_destinations' AND v.row_id = r.id AND v.verdict = 'assigned'
      AND r.owner_org_id IS DISTINCT FROM v.org_id`.execute(db)
  await sql`UPDATE meta_multitable_custom_templates r SET tenant_id = v.org_id FROM org_backfill_verdict v
    WHERE v.table_name = 'meta_multitable_custom_templates' AND v.row_id = r.id AND v.verdict = 'assigned'
      AND r.tenant_id IS DISTINCT FROM v.org_id`.execute(db)
}

const GUARDS = [
  // These existing tenant columns accept unregistered tenants in shadow. A NULL template
  // namespace is meaningful to older writers.
  `CREATE FUNCTION mo.mo_root_tenant() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE enforcing boolean; v_status text;
BEGIN
  enforcing := mo.mo_rule_mode('isolation') = 'enforcing';
  IF TG_OP = 'UPDATE' THEN
    IF enforcing AND NEW.tenant_id IS DISTINCT FROM OLD.tenant_id THEN
      RAISE EXCEPTION 'the organization of % is immutable', TG_TABLE_NAME
        USING ERRCODE = '23514', CONSTRAINT = 'org_id_immutable';
    END IF;
    IF TG_TABLE_NAME = 'data_sources' AND NOT enforcing THEN
      IF OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL THEN
        NEW.tenant_backfilled := false;
        NEW.tenant_before := NULL;
      ELSIF NEW.tenant_before IS NOT DISTINCT FROM OLD.tenant_before
          AND (OLD.tenant_backfilled AND NEW.tenant_id IS NULL OR NEW.tenant_id = OLD.tenant_before) THEN
        -- Compatibility mode saves the source with the tenant it goes on reading. It knows nothing of tenant_before:
        -- whoever changes that as well gives the source back to the tenant it had.
        NEW.tenant_id := OLD.tenant_id;
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF TG_TABLE_NAME = 'data_sources' AND NEW.tenant_id IS NULL
     AND (SELECT count(*) FROM (SELECT 1 FROM public.orgs LIMIT 2) s) = 1 THEN
    NEW.tenant_id := 'default';
    NEW.tenant_backfilled := true;
  END IF;
  IF NOT enforcing THEN RETURN NEW; END IF;
  IF NULLIF(btrim(NEW.tenant_id), '') IS NULL THEN
    RAISE EXCEPTION 'tenant_id is required on %', TG_TABLE_NAME USING ERRCODE = '23502', CONSTRAINT = 'org_id_required';
  END IF;
  SELECT status INTO v_status FROM public.orgs WHERE org_id = NEW.tenant_id FOR SHARE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'organization is not registered' USING ERRCODE = '23503', CONSTRAINT = 'org_not_registered';
  END IF;
  IF v_status = 'closed' THEN
    RAISE EXCEPTION 'the organization is closed' USING ERRCODE = '23514', CONSTRAINT = 'org_closed';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER ds_tenant BEFORE INSERT OR UPDATE OF tenant_id ON data_sources
    FOR EACH ROW EXECUTE FUNCTION mo.mo_root_tenant()`,
  `CREATE TRIGGER mt_template_tenant BEFORE INSERT OR UPDATE OF tenant_id ON meta_multitable_custom_templates
    FOR EACH ROW EXECUTE FUNCTION mo.mo_root_tenant()`,
  // The tenant of an install is part of the key it is found by, so it stays what the request said. Whose the install is
  // follows from its base. A row whose intent is carried out again gets a new base, and with it the owner of that one.
  `CREATE FUNCTION mo.mo_install_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE enforcing boolean; v_status text;
BEGIN
  enforcing := mo.mo_rule_mode('isolation') = 'enforcing';
  IF TG_OP = 'INSERT' AND NEW.owner_org_id IS NULL
     OR TG_OP = 'UPDATE' AND NEW.base_id IS DISTINCT FROM OLD.base_id AND NEW.owner_org_id IS NOT DISTINCT FROM OLD.owner_org_id THEN
    SELECT org_id INTO NEW.owner_org_id FROM public.meta_bases WHERE id = NEW.base_id;
  END IF;
  IF NOT enforcing THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND NEW.owner_org_id IS DISTINCT FROM OLD.owner_org_id THEN
    RAISE EXCEPTION 'the owner organization of an install is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'org_id_immutable';
  END IF;
  IF NEW.owner_org_id IS NULL THEN
    RAISE EXCEPTION 'the owner organization of an install cannot be derived'
      USING ERRCODE = '23502', CONSTRAINT = 'org_id_required';
  END IF;
  SELECT status INTO v_status FROM public.orgs WHERE org_id = NEW.owner_org_id FOR SHARE;
  IF v_status = 'closed' THEN
    RAISE EXCEPTION 'the organization is closed' USING ERRCODE = '23514', CONSTRAINT = 'org_closed';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER mt_install_owner BEFORE INSERT OR UPDATE OF owner_org_id, base_id ON meta_multitable_template_installs
    FOR EACH ROW EXECUTE FUNCTION mo.mo_install_owner()`,
  `CREATE FUNCTION mo.mo_dgd_owner() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE enforcing boolean; v_status text;
BEGIN
  enforcing := mo.mo_rule_mode('isolation') = 'enforcing';
  IF TG_OP = 'UPDATE' THEN
    IF enforcing AND NEW.owner_org_id IS DISTINCT FROM OLD.owner_org_id THEN
      RAISE EXCEPTION 'the owner organization of a group destination is immutable'
        USING ERRCODE = '23514', CONSTRAINT = 'dgd_owner_immutable';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.owner_org_id IS NULL THEN
    IF NEW.org_id IS NOT NULL THEN
      SELECT org_id INTO NEW.owner_org_id FROM public.orgs WHERE org_id = NEW.org_id AND shape_ok;
    ELSIF NEW.sheet_id IS NOT NULL THEN
      SELECT b.org_id INTO NEW.owner_org_id FROM public.meta_sheets s JOIN public.meta_bases b ON b.id = s.base_id
        WHERE s.id = NEW.sheet_id;
    ELSE
      SELECT org_id INTO NEW.owner_org_id FROM public.user_home_org WHERE user_id = NEW.created_by;
    END IF;
    IF NEW.owner_org_id IS NULL AND NEW.org_id IS NULL AND (SELECT count(*) FROM (SELECT 1 FROM public.orgs LIMIT 2) s) = 1 THEN
      NEW.owner_org_id := 'default';
    END IF;
  END IF;
  IF enforcing THEN
    IF NEW.owner_org_id IS NULL THEN
      RAISE EXCEPTION 'the owner organization of a group destination cannot be derived'
        USING ERRCODE = '23502', CONSTRAINT = 'dgd_owner_required';
    END IF;
    SELECT status INTO v_status FROM public.orgs WHERE org_id = NEW.owner_org_id FOR SHARE;
    IF v_status = 'closed' THEN
      RAISE EXCEPTION 'the organization is closed' USING ERRCODE = '23514', CONSTRAINT = 'org_closed';
    END IF;
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER dgd_owner BEFORE INSERT OR UPDATE OF owner_org_id ON dingtalk_group_destinations
    FOR EACH ROW EXECUTE FUNCTION mo.mo_dgd_owner()`,
  // An install and the destination of a sheet belong to the organization of their base. A base may be assigned anew
  // until the switch, so the switch compares them with the base itself, not only with the last evidence.
  'ALTER FUNCTION mo.mo_scoped_table_blockers() RENAME TO mo_scoped_table_blockers_before_roots',
  `CREATE FUNCTION mo.mo_scoped_table_blockers()
RETURNS TABLE (table_name text, checked boolean, unattributed bigint, unresolved bigint, drift bigint)
LANGUAGE sql STABLE AS $$
  SELECT t.table_name, t.checked, t.unattributed, t.unresolved, t.drift + CASE t.table_name
      WHEN 'meta_multitable_template_installs' THEN (
        SELECT count(*) FROM public.meta_multitable_template_installs i JOIN public.meta_bases b ON b.id = i.base_id
         WHERE i.owner_org_id <> b.org_id)
      WHEN 'dingtalk_group_destinations' THEN (
        SELECT count(*) FROM public.dingtalk_group_destinations d
          LEFT JOIN public.meta_sheets s ON s.id = d.sheet_id LEFT JOIN public.meta_bases b ON b.id = s.base_id
         WHERE d.owner_org_id <> COALESCE(d.org_id, b.org_id))
      ELSE 0 END
    FROM mo.mo_scoped_table_blockers_before_roots() t
$$`,
]

// Every reader of a table waits behind an ALTER that waits for it, so both directions wait only for a while.
export async function up(db: Kysely<unknown>): Promise<void> {
  const saved = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  // The writer lock on the systems comes before the exclusive lock on the sources: a system that is saved with a
  // connection checks its source by foreign key.
  await sql`LOCK TABLE integration_external_systems IN SHARE ROW EXCLUSIVE MODE`.execute(db)
  // Loading an originally tenantless source in compatibility mode must keep its original
  // registration policy, including the refusal of service runs.
  // tenant_before is what the backfill replaced: down puts it back, and compatibility mode goes on reading it.
  await sql`ALTER TABLE data_sources ADD COLUMN tenant_backfilled boolean NOT NULL DEFAULT false,
    ADD COLUMN tenant_before text`.execute(db)
  await sql`ALTER TABLE dingtalk_group_destinations ADD COLUMN owner_org_id text
    CONSTRAINT dgd_owner_org_fk REFERENCES orgs (org_id)`.execute(db)
  await sql`ALTER TABLE meta_multitable_template_installs ADD COLUMN owner_org_id text
    CONSTRAINT mti_owner_org_fk REFERENCES orgs (org_id)`.execute(db)
  await sql`LOCK TABLE meta_multitable_custom_templates IN SHARE ROW EXCLUSIVE MODE`.execute(db)
  // All four tables are already checked by mo_scoped_table_blockers. For the two new anchors
  // it checks presence and verdict drift, and their foreign keys enforce registration.
  await sql`INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy, key_column) VALUES
    ('data_sources', 'tenant_id', 'forbidden', 'id'),
    ('meta_multitable_template_installs', 'owner_org_id', 'forbidden', 'scope_digest'),
    ('meta_multitable_custom_templates', 'tenant_id', 'forbidden', 'id'),
    ('dingtalk_group_destinations', 'owner_org_id', 'forbidden', 'id')`.execute(db)
  await applyRootTableVerdicts(db)
  for (const statement of GUARDS) await sql.raw(statement).execute(db)
  await restoreMigrationTimeouts(db, saved)
}

const TABLES = ['data_sources', 'meta_multitable_template_installs', 'meta_multitable_custom_templates', 'dingtalk_group_destinations']

export async function down(db: Kysely<unknown>): Promise<void> {
  const saved = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  await sql`DO $$
  BEGIN
    PERFORM 1 FROM org_isolation_rules ORDER BY rule FOR UPDATE;
    IF EXISTS (SELECT 1 FROM org_isolation_rules WHERE rule = 'multi_org_data' AND mode <> 'absent') THEN
      RAISE EXCEPTION 'root tables down refused: multi-organization data is latched' USING ERRCODE = '55000';
    END IF;
    IF EXISTS (SELECT 1 FROM org_isolation_rules WHERE (rule = 'registry' AND mode <> 'open')
        OR (rule IN ('isolation', 'single_home', 'directory_sources') AND mode <> 'shadow')) THEN
      RAISE EXCEPTION 'root tables down refused: a switch has left its initial mode' USING ERRCODE = '55000';
    END IF;
    IF EXISTS (SELECT 1 FROM org_backfill_evidence WHERE table_name IN
        ('data_sources', 'meta_multitable_template_installs', 'meta_multitable_custom_templates', 'dingtalk_group_destinations')
        AND (level = 'disposition' OR noted_by <> 'migration:root-tables')) THEN
      RAISE EXCEPTION 'root tables down refused: ownership decisions exist' USING ERRCODE = '55000';
    END IF;
    IF EXISTS (
      SELECT 1 FROM dingtalk_group_destinations d
        LEFT JOIN meta_sheets s ON s.id = d.sheet_id LEFT JOIN meta_bases b ON b.id = s.base_id
        LEFT JOIN user_home_org h ON h.user_id = d.created_by
        LEFT JOIN orgs o ON o.org_id = d.org_id AND o.shape_ok
      WHERE d.owner_org_id IS NOT NULL AND d.owner_org_id IS DISTINCT FROM
        CASE WHEN d.org_id IS NOT NULL THEN o.org_id
             ELSE COALESCE(CASE WHEN d.sheet_id IS NOT NULL THEN b.org_id ELSE h.org_id END,
                           CASE WHEN (SELECT count(*) FROM orgs) = 1 THEN 'default' END) END
    ) THEN
      RAISE EXCEPTION 'root tables down refused: destination ownership cannot be recovered' USING ERRCODE = '55000';
    END IF;
  END $$`.execute(db)
  // Down takes back the organization that the backfill gave a source, so it has to be what up would write again, judged
  // on the evidence of now. The locks come in the order of up.
  await sql`LOCK TABLE integration_external_systems IN SHARE ROW EXCLUSIVE MODE`.execute(db)
  await sql`LOCK TABLE data_sources IN ACCESS EXCLUSIVE MODE`.execute(db)
  await readEvidence(db)
  await sql`DO $$
  BEGIN
    IF EXISTS (SELECT 1 FROM data_sources d
                 LEFT JOIN org_backfill_verdict v ON v.table_name = 'data_sources' AND v.row_id = d.id
                  AND v.verdict = 'assigned'
                WHERE (d.tenant_backfilled OR d.tenant_before IS NOT NULL) AND d.tenant_id IS NOT NULL
                  AND v.org_id IS DISTINCT FROM d.tenant_id) THEN
      RAISE EXCEPTION 'root tables down refused: the organization of a data source cannot be derived again'
        USING ERRCODE = '55000';
    END IF;
  END $$`.execute(db)
  await sql`DROP FUNCTION mo.mo_scoped_table_blockers()`.execute(db)
  await sql`ALTER FUNCTION mo.mo_scoped_table_blockers_before_roots() RENAME TO mo_scoped_table_blockers`.execute(db)
  await sql`DROP TRIGGER ds_tenant ON data_sources`.execute(db)
  await sql`DROP TRIGGER mt_install_owner ON meta_multitable_template_installs`.execute(db)
  await sql`DROP TRIGGER mt_template_tenant ON meta_multitable_custom_templates`.execute(db)
  await sql`DROP TRIGGER dgd_owner ON dingtalk_group_destinations`.execute(db)
  await sql`DROP FUNCTION mo.mo_root_tenant(), mo.mo_dgd_owner(), mo.mo_install_owner()`.execute(db)
  await sql`DELETE FROM org_backfill_evidence WHERE table_name IN (${sql.join(TABLES)})`.execute(db)
  await sql`DELETE FROM org_scoped_tables WHERE table_name IN (${sql.join(TABLES)})`.execute(db)
  await sql`UPDATE data_sources SET tenant_id = tenant_before WHERE tenant_backfilled OR tenant_before IS NOT NULL`.execute(db)
  await sql`ALTER TABLE data_sources DROP COLUMN tenant_backfilled, DROP COLUMN tenant_before`.execute(db)
  await sql`ALTER TABLE meta_multitable_template_installs DROP COLUMN owner_org_id`.execute(db)
  await sql`ALTER TABLE dingtalk_group_destinations DROP COLUMN owner_org_id`.execute(db)
  await restoreMigrationTimeouts(db, saved)
}

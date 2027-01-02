import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'
import { systemApprovalTemplateSql } from '../seeds/system-approval-templates'

/**
 * An approval template belongs to an organization (`org`), is a system template that serves every one (`system`), or
 * is not attributed yet (`legacy`: what a writer leaves that does not know the columns, once several organizations
 * exist). An approval without an organization takes that of its template, a cancellation round that of the document it
 * cancels, a delegation that of the person who delegates. What cannot be attributed stays empty and is counted by
 * mo.mo_scoped_table_blockers().
 *
 * Locks: pending migrations run in one transaction, so a lock is held until the whole run commits; adding the foreign
 * key NOT VALID and validating it afterwards would release nothing sooner. No table is rewritten. approval_instances
 * is read for new organizations and for the evidence before any lock that stops others. approval_templates and
 * approval_delegations, both small, can then be neither read nor written. approval_instances stays readable; its
 * writers wait while its empty rows are filled and the foreign key reads it once. Templates are locked before
 * approvals, as in starting one.
 * Waiting for a lock ends after the shared bound, so nobody queues longer than that behind a transaction left open.
 */

const evidence = (table: string, rows: string): string =>
  `INSERT INTO org_backfill_evidence (table_name, row_id, org_id, source, noted_by)
   SELECT '${table}', e.id, e.org_id, e.source, 'migration:approvals' FROM (${rows}) e
   ON CONFLICT DO NOTHING`

// Nothing stored says who made or published a template. Approvals of two organizations under one are a conflict.
const templateUse = (which: string): string => `
  SELECT DISTINCT t.id::text AS id, o.org_id, 'instance_org' AS source
    FROM approval_templates t JOIN approval_instances i ON i.template_id = t.id
    JOIN orgs o ON o.org_id = i.org_id AND o.shape_ok
   WHERE ${which}`

const templateSingle = (which: string): string => `
  SELECT t.id::text AS id, 'default' AS org_id, 'single_org' AS source FROM approval_templates t
   WHERE (SELECT count(*) FROM orgs) = 1 AND ${which}`

const delegation = (which: string): string => `
  SELECT d.id, h.org_id, 'delegator_home' AS source
    FROM approval_delegations d JOIN user_home_org h ON h.user_id = d.delegator_user_id
   WHERE ${which}
  UNION ALL
  SELECT d.id, 'default', 'single_org' FROM approval_delegations d
   WHERE (SELECT count(*) FROM orgs) = 1 AND ${which}`

const NOT_SYSTEM = `NOT ${systemApprovalTemplateSql('t')}`
const LEGACY = `t.org_attribution = 'legacy'`

const APPLY_TEMPLATES = `UPDATE approval_templates t SET org_id = v.org_id, org_attribution = 'org'
  FROM org_backfill_verdict v
 WHERE v.table_name = 'approval_templates' AND v.row_id = t.id::text AND v.verdict = 'assigned'
   AND t.org_attribution <> 'system' AND t.org_id IS DISTINCT FROM v.org_id`

const FILL_DELEGATIONS = [
  evidence('approval_delegations', delegation('d.org_id IS NULL')),
  `UPDATE approval_delegations d SET org_id = v.org_id FROM org_backfill_verdict v
    WHERE v.table_name = 'approval_delegations' AND v.row_id = d.id AND v.verdict = 'assigned'
      AND d.org_id IS DISTINCT FROM v.org_id`,
]

// An after-sales refund has no template. Its ticket names the project, and the project its organization. Every other
// approval without a template keeps no organization.
const FILL_INSTANCES = [
  evidence('approval_instances', `
  SELECT i.id, COALESCE(t.org_id, o.org_id) AS org_id,
         CASE WHEN t.org_id IS NULL THEN 'ticket_org' ELSE 'template_org' END AS source
    FROM approval_instances i
    LEFT JOIN approval_templates t ON t.id = i.template_id
    LEFT JOIN orgs o ON i.template_id IS NULL AND i.id LIKE 'afs:%' AND o.shape_ok
                    AND o.org_id = substring(i.subject_snapshot ->> 'projectId' FROM '^(.+):after-sales$')
   WHERE i.org_id IS NULL AND (t.org_id IS NOT NULL OR o.org_id IS NOT NULL)`),
  // Its requester never belonged to the organization of the template: somebody has to say whose the approval is. Read
  // anew each time, because memberships change and a template can get another organization.
  `DELETE FROM org_backfill_evidence WHERE table_name = 'approval_instances' AND source = 'requester_org'`,
  evidence('approval_instances', `
  SELECT e.row_id AS id, m.org_id, 'requester_org' AS source
    FROM org_backfill_evidence e JOIN approval_instances i ON i.id = e.row_id
    JOIN user_orgs m ON m.user_id = i.requester_snapshot ->> 'id'
   WHERE (SELECT count(*) FROM orgs) > 1 AND e.table_name = 'approval_instances' AND e.source = 'template_org'
     AND NOT EXISTS (SELECT 1 FROM user_orgs own WHERE own.user_id = m.user_id AND own.org_id = e.org_id)`),
  `UPDATE approval_instances i SET org_id = v.org_id FROM org_backfill_verdict v
    WHERE v.table_name = 'approval_instances' AND v.row_id = i.id AND v.verdict = 'assigned'
      AND i.org_id IS DISTINCT FROM v.org_id`,
  // A cancellation round has the system template, and its writer copies the organization of the document once.
  `UPDATE approval_instances i SET org_id = d.org_id
     FROM approval_rounds r JOIN approval_instances d ON d.id = r.document_id
    WHERE r.engine_instance_id = i.id AND d.org_id IS NOT NULL AND i.org_id IS DISTINCT FROM d.org_id`,
]

/** The backfill once more: for rows written since, and after a disposition, which also corrects a filled value. */
export const REPEAT_APPROVAL_BACKFILL: readonly string[] = [
  evidence('approval_templates', templateUse(LEGACY)),
  evidence('approval_templates', templateSingle(LEGACY)),
  APPLY_TEMPLATES,
  ...FILL_DELEGATIONS,
  // An approval that took the organization of its template follows it.
  `UPDATE org_backfill_evidence e SET org_id = t.org_id
     FROM approval_instances i JOIN approval_templates t ON t.id = i.template_id
    WHERE e.table_name = 'approval_instances' AND e.row_id = i.id AND e.source = 'template_org'
      AND t.org_id IS NOT NULL AND e.org_id <> t.org_id`,
  ...FILL_INSTANCES,
]

const UP: readonly string[] = [
  `SELECT mo.mo_rule_mode('isolation')`,
  // Ids that only an approval carries: the registry read this column once, when it was created.
  `INSERT INTO orgs (org_id, origin, ci_rank, created_by)
   SELECT x.org_id, 'backfill',
          ((SELECT COALESCE(max(o.ci_rank) + 1, 0) FROM orgs o WHERE lower(o.org_id) = lower(x.org_id))
           + row_number() OVER (PARTITION BY lower(x.org_id) ORDER BY x.org_id COLLATE "C") - 1)::smallint,
          'migration:approvals'
     FROM (SELECT DISTINCT i.org_id FROM approval_instances i
            WHERE i.org_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM orgs o WHERE o.org_id = i.org_id)) x`,

  // The ledger is closed while isolation is enforced. The rows written here are about tables it does not hold yet,
  // and registering a table then is refused unless all of it is attributed.
  `ALTER TABLE org_backfill_evidence DISABLE TRIGGER obe_closed`,
  evidence('approval_templates', templateUse(NOT_SYSTEM)),

  `ALTER TABLE approval_templates
    ADD COLUMN org_id text REFERENCES orgs (org_id),
    ADD COLUMN org_attribution text NOT NULL DEFAULT 'legacy',
    ADD CONSTRAINT approval_templates_attribution_chk CHECK (org_attribution IN ('org', 'system', 'legacy')),
    ADD CONSTRAINT approval_templates_attribution_shape CHECK ((org_attribution = 'org') = (org_id IS NOT NULL))`,
  `UPDATE approval_templates t SET org_attribution = 'system' WHERE ${systemApprovalTemplateSql('t')}`,
  evidence('approval_templates', templateSingle(LEGACY)),
  APPLY_TEMPLATES,
  // The deployment-wide key stays beside them: a server of the previous version reads a template by its key alone.
  `CREATE UNIQUE INDEX approval_templates_org_key ON approval_templates (org_id, key) WHERE org_id IS NOT NULL`,
  `CREATE UNIQUE INDEX approval_templates_system_key ON approval_templates (key) WHERE org_id IS NULL`,
  // A writer that does not know the columns: while 'default' is the only organization the template is its template.
  `CREATE FUNCTION mo.mo_approval_template_org() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.org_attribution IS DISTINCT FROM OLD.org_attribution)
       AND mo.mo_rule_mode('isolation') = 'enforcing' THEN
      RAISE EXCEPTION 'the attribution of % is immutable', TG_TABLE_NAME
        USING ERRCODE = '23514', CONSTRAINT = 'org_id_immutable';
    END IF;
  ELSIF NEW.org_attribution = 'legacy' AND NEW.org_id IS NULL THEN
    IF (SELECT count(*) FROM (SELECT 1 FROM public.orgs LIMIT 2) x) = 1 THEN
      NEW.org_id := 'default';
      NEW.org_attribution := 'org';
    ELSIF mo.mo_rule_mode('isolation') = 'enforcing' THEN
      RAISE EXCEPTION 'a new row of % must say whose it is', TG_TABLE_NAME
        USING ERRCODE = '23502', CONSTRAINT = 'org_attribution_required';
    END IF;
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER approval_templates_attribution BEFORE INSERT OR UPDATE OF org_id, org_attribution ON approval_templates
    FOR EACH ROW EXECUTE FUNCTION mo.mo_approval_template_org()`,
  `CREATE TRIGGER approval_templates_org_open BEFORE INSERT ON approval_templates
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_open()`,

  `ALTER TABLE approval_delegations ADD COLUMN org_id text REFERENCES orgs (org_id)`,
  ...FILL_DELEGATIONS,
  // Beside the deployment-wide key too. Once that one is gone, somebody who moved delegates in the new organization,
  // whatever still stands in the old one.
  `CREATE UNIQUE INDEX uq_approval_delegations_org_active
    ON approval_delegations (org_id, delegator_user_id, scope, COALESCE(scope_template_id, '')) WHERE active`,
  `CREATE TRIGGER approval_delegations_org_fill BEFORE INSERT ON approval_delegations
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_fill('forbidden')`,
  `CREATE TRIGGER approval_delegations_org_immutable BEFORE UPDATE OF org_id ON approval_delegations
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_immutable()`,
  `CREATE TRIGGER approval_delegations_org_open BEFORE INSERT ON approval_delegations
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_open()`,

  // Taken before the rows are touched: raising a weaker lock later could deadlock with a decision in flight.
  `LOCK TABLE approval_instances IN SHARE ROW EXCLUSIVE MODE`,
  ...FILL_INSTANCES,
  `ALTER TABLE org_backfill_evidence ENABLE TRIGGER obe_closed`,
  // The column keeps no default and may stay empty: an approval mirrored from another system has no organization.
  `CREATE FUNCTION mo.mo_approval_instance_org() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE template_org text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.template_id IS NOT DISTINCT FROM OLD.template_id AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id THEN
      RETURN NEW;
    END IF;
  END IF;
  IF NEW.template_id IS NULL OR mo.mo_rule_mode('isolation') <> 'enforcing' THEN RETURN NEW; END IF;
  SELECT t.org_id INTO template_org FROM public.approval_templates t WHERE t.id = NEW.template_id;
  IF template_org IS NOT NULL AND NEW.org_id IS DISTINCT FROM template_org THEN
    RAISE EXCEPTION 'an approval belongs to the organization of its template'
      USING ERRCODE = '23514', CONSTRAINT = 'approval_instance_template_org';
  END IF;
  RETURN NEW;
END $$`,
  // By name in this order: the switch row is locked before the row of the organization. None names a column: that
  // would tie the column to the trigger, and what reads approvals has to work on a table without org_id.
  `CREATE TRIGGER approval_instances_10_template_org BEFORE INSERT OR UPDATE ON approval_instances
    FOR EACH ROW EXECUTE FUNCTION mo.mo_approval_instance_org()`,
  `CREATE TRIGGER approval_instances_20_org_register BEFORE INSERT ON approval_instances
    FOR EACH ROW EXECUTE FUNCTION public.mo_org_autoregister()`,
  // Later only for an id nobody registered: an empty one can still be filled in after its organization was closed.
  `CREATE FUNCTION mo.mo_approval_org_unknown(p_row public.approval_instances) RETURNS boolean LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN p_row.org_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM public.orgs o WHERE o.org_id = p_row.org_id);
END $$`,
  `CREATE TRIGGER approval_instances_20_org_register_update BEFORE UPDATE ON approval_instances
    FOR EACH ROW WHEN (mo.mo_approval_org_unknown(NEW.*)) EXECUTE FUNCTION public.mo_org_autoregister()`,
  `CREATE TRIGGER approval_instances_org_immutable BEFORE UPDATE ON approval_instances
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_immutable()`,
  `ALTER TABLE approval_instances ADD CONSTRAINT approval_instances_org_fk FOREIGN KEY (org_id) REFERENCES orgs (org_id)`,

  // An approval outside the organization of its template, of the document it cancels, or of the attendance request it is
  // about counts as drift: the switch guard and the readiness report both read this function, so a report without
  // blockers is still one the guard lets through.
  `ALTER FUNCTION mo.mo_scoped_table_blockers() RENAME TO mo_scoped_table_blockers_before_approvals`,
  `CREATE FUNCTION mo.mo_scoped_table_blockers()
   RETURNS TABLE (table_name text, checked boolean, unattributed bigint, unresolved bigint, drift bigint)
   LANGUAGE sql STABLE AS $$
     SELECT b.table_name, b.checked, b.unattributed, b.unresolved,
            b.drift + CASE WHEN b.table_name = 'approval_instances' THEN (SELECT count(*) FROM (
              SELECT i.id FROM public.approval_instances i JOIN public.approval_templates t ON t.id = i.template_id
               WHERE t.org_id IS NOT NULL AND i.org_id IS DISTINCT FROM t.org_id
              UNION
              SELECT i.id FROM public.approval_rounds r JOIN public.approval_instances d ON d.id = r.document_id
                JOIN public.approval_instances i ON i.id = r.engine_instance_id
               WHERE i.org_id IS DISTINCT FROM d.org_id
              UNION
              SELECT i.id FROM public.attendance_requests a JOIN public.approval_instances i ON i.id = a.approval_instance_id
               WHERE i.org_id IS DISTINCT FROM a.org_id) x) ELSE 0 END
       FROM mo.mo_scoped_table_blockers_before_approvals() b
      WHERE b.table_name NOT IN ('approval_templates', 'approval_delegations')
     UNION ALL
     SELECT s.table_name, s.anchor_column = 'org_id' AND s.key_column = 'id' AND s.null_policy = 'attributed',
            count(t.id) FILTER (WHERE t.org_attribution <> 'system' AND o.org_id IS NULL),
            count(*) FILTER (WHERE v.verdict <> 'assigned'),
            count(*) FILTER (WHERE v.verdict = 'assigned' AND t.org_id IS DISTINCT FROM v.org_id)
       FROM public.org_scoped_tables s
       LEFT JOIN public.approval_templates t ON true
       LEFT JOIN public.orgs o ON o.org_id = t.org_id AND o.shape_ok
       LEFT JOIN public.org_backfill_verdict v ON v.table_name = 'approval_templates' AND v.row_id = t.id::text
                                              AND t.org_attribution <> 'system'
      WHERE s.table_name = 'approval_templates'
      GROUP BY s.table_name
     UNION ALL
     SELECT s.table_name, s.anchor_column = 'org_id' AND s.key_column = 'id' AND s.null_policy = 'forbidden',
            count(d.id) FILTER (WHERE o.org_id IS NULL),
            count(*) FILTER (WHERE v.verdict <> 'assigned'),
            count(*) FILTER (WHERE v.verdict = 'assigned' AND d.org_id IS DISTINCT FROM v.org_id)
       FROM public.org_scoped_tables s
       LEFT JOIN public.approval_delegations d ON true
       LEFT JOIN public.orgs o ON o.org_id = d.org_id AND o.shape_ok
       LEFT JOIN public.org_backfill_verdict v ON v.table_name = 'approval_delegations' AND v.row_id = d.id
      WHERE s.table_name = 'approval_delegations'
      GROUP BY s.table_name
      ORDER BY 1
   $$`,
  `INSERT INTO org_scoped_tables (table_name, anchor_column, null_policy)
   VALUES ('approval_templates', 'org_id', 'attributed'), ('approval_instances', 'org_id', 'system_rows'),
          ('approval_delegations', 'org_id', 'forbidden')`,
]

const TABLES = `('approval_templates', 'approval_instances', 'approval_delegations')`

/** An approval that keeps its organization when the migration is taken back: those filled in here are emptied again. */
const KEPT = `NOT EXISTS (SELECT 1 FROM org_backfill_evidence filled
                       WHERE filled.table_name = 'approval_instances' AND filled.row_id = i.id)`

/** Rows of `table` whose organization is not the one the evidence in `rows` gives. */
const underivable = (table: string, rows: string): string => `
       SELECT 1 FROM ${table} r
       LEFT JOIN (SELECT id, min(org_id) AS org_id FROM (${rows}) e
                   GROUP BY id HAVING count(DISTINCT org_id) = 1) v ON v.id = r.id::text
       WHERE r.org_id IS NOT NULL AND r.org_id IS DISTINCT FROM v.org_id`

const DOWN: readonly string[] = [
  `DO $$
   BEGIN
     PERFORM 1 FROM org_isolation_rules ORDER BY rule FOR UPDATE;
     IF EXISTS (SELECT 1 FROM org_isolation_rules WHERE rule = 'multi_org_data' AND mode <> 'absent') THEN
       RAISE EXCEPTION 'Approval down refused: multi-organization data is latched' USING ERRCODE = '55000';
     END IF;
     IF EXISTS (SELECT 1 FROM org_isolation_rules
                 WHERE (rule = 'registry' AND mode <> 'open')
                    OR (rule IN ('single_home', 'isolation', 'directory_sources') AND mode <> 'shadow')) THEN
       RAISE EXCEPTION 'Approval down refused: a switch has left its initial mode' USING ERRCODE = '55000';
     END IF;
     LOCK TABLE approval_templates, approval_delegations, approval_instances, org_backfill_evidence
       IN SHARE ROW EXCLUSIVE MODE;
     IF EXISTS (SELECT 1 FROM org_backfill_evidence WHERE table_name IN ${TABLES}
                  AND (level = 'disposition' OR noted_by <> 'migration:approvals')) THEN
       RAISE EXCEPTION 'Approval down refused: ownership evidence has been recorded' USING ERRCODE = '55000';
     END IF;
     -- By what is left afterwards: an approval that got its organization from its template says nothing about it.
     IF EXISTS (${underivable('approval_templates', `${templateUse(`${NOT_SYSTEM} AND ${KEPT}`)} UNION ALL ${templateSingle(NOT_SYSTEM)}`)})
        OR EXISTS (${underivable('approval_delegations', delegation('true'))})
        -- An approval that was filled in here is emptied again. What somebody wrote over it since stands nowhere else.
        OR EXISTS (SELECT 1 FROM approval_instances i JOIN org_backfill_evidence e
                     ON e.table_name = 'approval_instances' AND e.row_id = i.id AND e.org_id <> i.org_id) THEN
       RAISE EXCEPTION 'Approval down refused: ownership cannot be derived again' USING ERRCODE = '55000';
     END IF;
   END $$`,
  `DELETE FROM org_scoped_tables WHERE table_name IN ${TABLES}`,
  `DROP FUNCTION mo.mo_scoped_table_blockers()`,
  `ALTER FUNCTION mo.mo_scoped_table_blockers_before_approvals() RENAME TO mo_scoped_table_blockers`,

  `ALTER TABLE approval_instances DROP CONSTRAINT approval_instances_org_fk`,
  `DROP TRIGGER approval_instances_org_immutable ON approval_instances`,
  `DROP TRIGGER approval_instances_20_org_register_update ON approval_instances`,
  `DROP FUNCTION mo.mo_approval_org_unknown(public.approval_instances)`,
  `DROP TRIGGER approval_instances_20_org_register ON approval_instances`,
  `DROP TRIGGER approval_instances_10_template_org ON approval_instances`,
  `DROP FUNCTION mo.mo_approval_instance_org()`,
  // Every approval in the ledger had no organization before, and neither had a round about one.
  `UPDATE approval_instances i SET org_id = NULL FROM org_backfill_evidence e
    WHERE e.table_name = 'approval_instances' AND e.row_id = i.id`,
  `UPDATE approval_instances i SET org_id = NULL
     FROM approval_rounds r JOIN approval_instances d ON d.id = r.document_id
    WHERE r.engine_instance_id = i.id AND d.org_id IS NULL AND i.org_id IS NOT NULL`,

  `DROP TRIGGER approval_delegations_org_open ON approval_delegations`,
  `DROP TRIGGER approval_delegations_org_immutable ON approval_delegations`,
  `DROP TRIGGER approval_delegations_org_fill ON approval_delegations`,
  `ALTER TABLE approval_delegations DROP COLUMN org_id`,

  `DROP TRIGGER approval_templates_org_open ON approval_templates`,
  `DROP TRIGGER approval_templates_attribution ON approval_templates`,
  `DROP FUNCTION mo.mo_approval_template_org()`,
  `DROP INDEX approval_templates_org_key, approval_templates_system_key`,
  `ALTER TABLE approval_templates DROP COLUMN org_attribution, DROP COLUMN org_id`,
  `DELETE FROM org_backfill_evidence WHERE table_name IN ${TABLES}`,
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

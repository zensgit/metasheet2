import { sql, type Kysely } from 'kysely'
import { MO_A2A_ORGANIZATION_ID_COLUMNS, MO_A2A_ORGANIZATION_ID_TABLES } from './_org-registry-columns'

/**
 * MO-A2a (ADR v5 B.1, without the home organization of MO-A3a; appendix X.8 E5): the organization registry, the
 * organization column pattern, the evidence ledger, the isolation switch guard and the latch — all in shadow mode.
 *
 * - Switch rows `registry = open`, `single_home = shadow`, `isolation = shadow`, `multi_org_data = absent`.
 * - `orgs`, backfilled from every organization-id column of the reference manifest (MO-S2b) that exists: an id that
 *   only a business table carries is registered too. Ids are measured, never refused: a malformed id (empty, white
 *   space around it, a control character anywhere, longer than 512 characters) or two ids that differ only by letter
 *   case are registered and counted, and they block closing the registry instead. Once it is closed only the API
 *   registers an organization, held to the strict shape.
 * - Memberships (`user_orgs`) and connections (`directory_integrations`) register an unknown organization as `auto`
 *   while the registry is open and refuse it once it is closed; rows for a closed organization are refused, and
 *   nothing brings one back to life: no directory source is bound for it again (so no connection goes live and no
 *   sync starts, by MO-A1a's foreign keys) and no membership is reactivated. Foreign keys from both tables and from
 *   `org_directory_sources` to `orgs`.
 * - `org_scoped_tables`, `mo_org_fill`, `mo_org_immutable` and `mo_org_open` are the shared pieces later slices attach
 *   to their tables; the evidence ledger and its verdict view; the isolation switch guard (registry closed and still
 *   clean, the two rules it stands on enforcing, every scoped table clean — every row's organization registered and
 *   agreeing with its attribution — every verdict settled and materialized: E5) and the latch. Writes to the ledger
 *   and the scoped-table list are serialized with the switch; once it is enforced the ledger is closed and a table is
 *   registered only clean.
 * - The two dynamic statements of this file (the backfill union, the per-table reads of the switch guard) reach only
 *   the tables of the organization-id columns in ./_org-registry-columns.ts (plus `orgs` and the evidence ledger);
 *   a scoped table outside them blocks the switch until the slice that registers it extends the guard. They are
 *   registered as AUTHORIZATION_INPUT_DYNAMIC_EXEMPTIONS DX-20 (src/rbac/authorization-input-writers.ts).
 *
 * Today's legal writes are unchanged: nothing is refused except rows written for a closed organization, and no
 * organization can be closed yet (MO-A2b).
 *
 * Placement (B.0, authorization operation fence): `mo_org_autoregister` is attached to the fenced
 * `directory_integrations`, so it lives in `public` and, with `di_org_register` and `di_org_fk`, is this slice's fence
 * addition (src/admin/authorization-operation-fence.ts). Every other new function lives in schema `mo` and is called
 * schema-qualified. Errors carry fixed SQLSTATEs and constraint names; services map the `constraint` field only.
 */

const RULES = ['registry', 'single_home', 'isolation', 'multi_org_data'] as const

export const MO_A2A_COLUMN_SHAPE = /^[a-z_][a-z0-9_]*\.[a-z_][a-z0-9_]*$/
export const MO_A2A_TABLE_SHAPE = /^[a-z_][a-z0-9_]*$/

/** A SQL text-array literal of identifiers; anything that is not a plain lower-case identifier is refused. */
export function identifierArrayLiteral(names: readonly string[], shape: RegExp): string {
  for (const name of names) if (!shape.test(name)) throw new Error(`MO-A2a: unexpected identifier ${name}`)
  return `ARRAY[${names.map(name => `'${name}'`).join(', ')}]::text[]`
}
const organizationColumnsArray = () => identifierArrayLiteral(MO_A2A_ORGANIZATION_ID_COLUMNS, MO_A2A_COLUMN_SHAPE)
const organizationTablesArray = () => identifierArrayLiteral(MO_A2A_ORGANIZATION_ID_TABLES, MO_A2A_TABLE_SHAPE)

const UP: readonly string[] = [
  `INSERT INTO org_isolation_rules (rule, mode, changed_by) VALUES
    ('registry', 'open', 'migration:mo-a2a'), ('single_home', 'shadow', 'migration:mo-a2a'),
    ('isolation', 'shadow', 'migration:mo-a2a'), ('multi_org_data', 'absent', 'migration:mo-a2a')`,

  // ---- the registry -------------------------------------------------------------------------------------------
  `CREATE TABLE orgs (
    org_id      text PRIMARY KEY,
    origin      text NOT NULL,
    status      text NOT NULL DEFAULT 'active',
    ci_rank     smallint NOT NULL DEFAULT 0,
    -- the e-learning rule (trimmed, not empty, at most 512 characters), read for every kind of white space and with no
    -- control character anywhere: a tab or a line break is not an organization id either
    shape_ok    boolean GENERATED ALWAYS AS
                (char_length(org_id) BETWEEN 1 AND 512 AND org_id !~ '[[:cntrl:]]'
                 AND org_id !~ '^[[:space:]]' AND org_id !~ '[[:space:]]$') STORED,
    created_by  text NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    closed_at   timestamptz,
    CONSTRAINT orgs_origin_chk CHECK (origin IN ('backfill', 'auto', 'api')),
    CONSTRAINT orgs_status_chk CHECK (status IN ('active', 'suspended', 'closed')),
    CONSTRAINT orgs_closed_shape CHECK ((status = 'closed') = (closed_at IS NOT NULL)),
    CONSTRAINT orgs_default_open CHECK (org_id <> 'default' OR status = 'active'),
    CONSTRAINT orgs_ci_rank_chk CHECK (ci_rank >= 0),
    -- ids created through the API are held to the strict shape; ids that already exist are only measured
    CONSTRAINT orgs_api_shape CHECK (origin <> 'api'
      OR (org_id ~ '^[!-~]+$' AND char_length(org_id) <= 64 AND ci_rank = 0))
  )`,
  `CREATE UNIQUE INDEX orgs_id_ci ON orgs (lower(org_id), ci_rank)`,

  // A new organization is born only under enforced isolation (see the latch below), and starts active. Once the
  // registry is closed nothing else registers an id: not the registration triggers (they refuse first) and not a
  // direct insert, so the ids the registry guard measured are the only ones that are not held to the API shape.
  // Lock order (C.0): `isolation` before `registry`, as in registration.
  `CREATE FUNCTION mo.mo_orgs_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_isolation text;
BEGIN
  IF NEW.status <> 'active' THEN
    RAISE EXCEPTION 'an organization starts active' USING ERRCODE = '23514', CONSTRAINT = 'orgs_insert_active';
  END IF;
  v_isolation := mo.mo_rule_mode('isolation');
  IF NEW.origin = 'api' THEN
    IF v_isolation <> 'enforcing' THEN
      RAISE EXCEPTION 'an organization can be created only while isolation is enforced'
        USING ERRCODE = '23514', CONSTRAINT = 'orgs_api_needs_isolation';
    END IF;
  ELSIF mo.mo_rule_mode('registry') = 'closed' THEN
    RAISE EXCEPTION 'the organization registry is closed: an organization is created through the API only'
      USING ERRCODE = '23514', CONSTRAINT = 'orgs_registry_closed';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER orgs_insert_guard BEFORE INSERT ON orgs FOR EACH ROW EXECUTE FUNCTION mo.mo_orgs_insert_guard()`,

  `CREATE FUNCTION mo.mo_orgs_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.origin IS DISTINCT FROM OLD.origin THEN
    RAISE EXCEPTION 'org id and origin are immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'orgs_identity_immutable';
  END IF;
  IF OLD.status = 'closed' AND NEW.status <> 'closed' THEN
    RAISE EXCEPTION 'a closed org cannot be reopened'
      USING ERRCODE = '23514', CONSTRAINT = 'orgs_closed_final';
  END IF;
  IF NEW.ci_rank IS DISTINCT FROM OLD.ci_rank AND NEW.ci_rank <> 0 THEN
    RAISE EXCEPTION 'a case rank can only be normalised to zero'
      USING ERRCODE = '23514', CONSTRAINT = 'orgs_ci_rank_fixed';
  END IF;
  -- closing: the directory must be detached first, so that no sync keeps writing members of a closed organization
  IF NEW.status = 'closed' AND OLD.status <> 'closed' AND EXISTS (
       SELECT 1 FROM public.org_directory_sources s
        WHERE s.org_id = OLD.org_id AND s.accepts_live AND s.provider <> 'local') THEN
    RAISE EXCEPTION 'the organization still has a bound directory source'
      USING ERRCODE = '23514', CONSTRAINT = 'orgs_close_sources_bound';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER orgs_guard BEFORE UPDATE ON orgs FOR EACH ROW EXECUTE FUNCTION mo.mo_orgs_guard()`,

  // A stray id may be removed while isolation is still in shadow and nothing references it; never afterwards,
  // and never a closed one (delete-and-insert would reopen it).
  `CREATE FUNCTION mo.mo_orgs_no_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.org_id = 'default' OR OLD.status <> 'active' OR mo.mo_rule_mode('isolation') = 'enforcing' THEN
    RAISE EXCEPTION 'an organization cannot be deleted'
      USING ERRCODE = '23514', CONSTRAINT = 'orgs_no_delete';
  END IF;
  RETURN OLD;
END $$`,
  `CREATE TRIGGER orgs_no_delete BEFORE DELETE ON orgs FOR EACH ROW EXECUTE FUNCTION mo.mo_orgs_no_delete()`,
  `CREATE TRIGGER orgs_no_truncate BEFORE TRUNCATE ON orgs FOR EACH STATEMENT EXECUTE FUNCTION mo.mo_refuse_row_removal()`,

  // The latch: set the first time isolation is enforced while the registry holds more than one organization,
  // whatever their origin or status. From then on no rule returns to shadow (mo_oir_guard, MO-A1a) and no
  // organization row can be removed.
  `CREATE FUNCTION mo.mo_latch_if_multi_org() RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF (SELECT count(*) FROM (SELECT 1 FROM public.orgs LIMIT 2) x) >= 2 THEN
    UPDATE public.org_isolation_rules SET mode = 'latched', changed_by = 'system:latch'
     WHERE rule = 'multi_org_data' AND mode = 'absent';
  END IF;
END $$`,
  `CREATE FUNCTION mo.mo_orgs_latch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF mo.mo_rule_mode('isolation') = 'enforcing' THEN PERFORM mo.mo_latch_if_multi_org(); END IF;
  RETURN NULL;
END $$`,
  `CREATE TRIGGER orgs_latch AFTER INSERT ON orgs FOR EACH ROW EXECUTE FUNCTION mo.mo_orgs_latch()`,

  // ---- backfill: every organization-id column named in the reference manifest -----------------------------------
  // Hold the writers that can bring an organization id of their own still until the foreign keys below exist: a
  // membership or connection an older image writes meanwhile waits, then meets the registration triggers.
  `LOCK TABLE user_orgs, directory_integrations, org_directory_sources IN SHARE ROW EXCLUSIVE MODE`,
  `INSERT INTO orgs (org_id, origin, created_by) VALUES ('default', 'backfill', 'migration:backfill')`,
  // Columns the manifest names but this database does not have (a plugin's table that was never created, a table a
  // later migration adds) are skipped. Ids that differ only by letter case are numbered in "C" order, 'default' first.
  `DO $$
DECLARE v_union text;
BEGIN
  SELECT string_agg(format('SELECT %I::text AS org_id FROM public.%I', a.attname, c.relname), ' UNION ' ORDER BY m.name)
    INTO v_union
    FROM unnest(${organizationColumnsArray()}) AS m(name)
    JOIN pg_catalog.pg_class c ON c.relname = split_part(m.name, '.', 1) AND c.relkind IN ('r', 'p')
    JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace AND n.nspname = 'public'
    JOIN pg_catalog.pg_attribute a ON a.attrelid = c.oid AND a.attname = split_part(m.name, '.', 2)
                                  AND a.attnum > 0 AND NOT a.attisdropped;
  IF v_union IS NULL THEN RETURN; END IF;
  EXECUTE format($q$INSERT INTO public.orgs (org_id, origin, ci_rank, created_by)
    SELECT x.org_id, 'backfill',
           (row_number() OVER (PARTITION BY lower(x.org_id) ORDER BY x.org_id COLLATE "C")
            - CASE WHEN lower(x.org_id) = 'default' THEN 0 ELSE 1 END)::smallint,
           'migration:backfill'
      FROM (%s) x
     WHERE x.org_id IS NOT NULL AND x.org_id <> 'default'$q$, v_union);
END $$`,

  // ---- registration on the two tables an older writer reaches with an organization id of its own ---------------
  // Known and closed: refused. Unknown: registered as 'auto' while the registry is open, refused once it is closed.
  // Both reads take a row lock, so closing an organization or the registry waits for writers that saw it open.
  // The organization row is locked again after registering it: a row another session registered first (ON CONFLICT
  // DO NOTHING) is held the same way, so nothing can close it before this write commits.
  // Lock order (C.0): switch rows by name, then the organization row. Registering reads `isolation` (through the
  // latch trigger on orgs) as well as `registry`, so it takes `isolation` first: a switch command that locks every
  // switch row in name order then never waits on a writer that waits on it.
  `CREATE FUNCTION public.mo_org_autoregister() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_status text; v_try int := 0;
BEGIN
  IF NEW.org_id IS NULL THEN RETURN NEW; END IF;
  SELECT status INTO v_status FROM public.orgs WHERE org_id = NEW.org_id FOR SHARE;
  IF NOT FOUND THEN
    PERFORM mo.mo_rule_mode('isolation');
    IF mo.mo_rule_mode('registry') = 'closed' THEN
      RAISE EXCEPTION 'organization is not registered'
        USING ERRCODE = '23503', CONSTRAINT = 'org_not_registered';
    END IF;
    LOOP
      v_try := v_try + 1;
      BEGIN
        INSERT INTO public.orgs (org_id, origin, ci_rank, created_by)
        VALUES (NEW.org_id, 'auto',
                (SELECT COALESCE(MAX(o.ci_rank) + 1, 0) FROM public.orgs o WHERE lower(o.org_id) = lower(NEW.org_id)),
                'system:auto')
        ON CONFLICT (org_id) DO NOTHING;
        EXIT;
      EXCEPTION WHEN unique_violation THEN
        -- another spelling of the same id took this case rank concurrently: count again
        IF v_try >= 5 THEN RAISE; END IF;
      END;
    END LOOP;
    SELECT status INTO v_status FROM public.orgs WHERE org_id = NEW.org_id FOR SHARE;
  END IF;
  IF v_status = 'closed' THEN
    RAISE EXCEPTION 'the organization is closed' USING ERRCODE = '23514', CONSTRAINT = 'org_closed';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER uo_10_org_register BEFORE INSERT OR UPDATE OF org_id ON user_orgs
    FOR EACH ROW EXECUTE FUNCTION public.mo_org_autoregister()`,
  `ALTER TABLE user_orgs ADD CONSTRAINT user_orgs_org_fk FOREIGN KEY (org_id) REFERENCES orgs (org_id)`,
  `CREATE TRIGGER di_org_register BEFORE INSERT OR UPDATE OF org_id ON directory_integrations
    FOR EACH ROW EXECUTE FUNCTION public.mo_org_autoregister()`,
  `ALTER TABLE directory_integrations ADD CONSTRAINT di_org_fk FOREIGN KEY (org_id) REFERENCES orgs (org_id)`,
  `ALTER TABLE org_directory_sources ADD CONSTRAINT ods_org_fk FOREIGN KEY (org_id) REFERENCES orgs (org_id)`,

  // Root rows of business data (a base, for one) are not created for a closed organization either: the status is
  // read under a share lock on the organization row, so closing it waits for the write and a write after the close
  // sees it. An id the registry does not hold is refused here as well (the table's foreign key says the same,
  // later). Attached by the slices that give a root table its organization column (B.3 shape 1), and below to the
  // two rows that bring an organization back to life: a directory source bound again and a membership reactivated.
  `CREATE FUNCTION mo.mo_org_open() RETURNS trigger LANGUAGE plpgsql AS $$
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
  // A closed organization has no live directory source (closing needs them detached, mo_orgs_guard), and none is
  // bound for it afterwards, neither by binding an old one again nor by inserting a new one. A connection then cannot
  // become live (di_source_live_fk) and no sync can start (dsr_source_live_fk, MO-A1a): both need a bound source.
  // The name sorts after the A1a guards, which read the switch row first (C.0: switch rows before the organization row).
  `CREATE TRIGGER ods_org_open BEFORE INSERT OR UPDATE OF state ON org_directory_sources
    FOR EACH ROW WHEN (NEW.state = 'bound') EXECUTE FUNCTION mo.mo_org_open()`,
  // A membership of a closed organization is not made active again (registration refuses new ones and moves).
  `CREATE TRIGGER uo_15_org_open BEFORE UPDATE OF is_active ON user_orgs
    FOR EACH ROW WHEN (NEW.is_active AND NOT OLD.is_active) EXECUTE FUNCTION mo.mo_org_open()`,

  // Closing the registry is an owner step (E.2); ids that are malformed or differ only by letter case block it.
  `CREATE FUNCTION mo.mo_oir_registry_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT (OLD.mode = 'open' AND NEW.mode = 'closed') THEN RETURN NEW; END IF;
  IF EXISTS (SELECT 1 FROM public.orgs WHERE NOT shape_ok) THEN
    RAISE EXCEPTION 'an organization id is malformed (empty, white space around it, a control character, over 512 characters)'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_registry_malformed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.orgs WHERE ci_rank > 0) THEN
    RAISE EXCEPTION 'two organization ids differ only by letter case'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_registry_case_conflict';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER oir_registry_guard BEFORE UPDATE ON org_isolation_rules
    FOR EACH ROW WHEN (OLD.rule = 'registry') EXECUTE FUNCTION mo.mo_oir_registry_guard()`,

  // ---- organization column pattern ----------------------------------------------------------------------------
  // Every table whose rows belong to an organization is listed here with the column that carries the ownership
  // (its own org_id, or the parent key it inherits through) and what an empty value means: forbidden; allowed only
  // with a stated attribution (org / system / legacy, where legacy blocks the switch); or a class of system rows.
  // `key_column` (E5) names the row key the evidence ledger's row_id refers to. The isolation switch reads this list.
  `CREATE TABLE org_scoped_tables (
    table_name     text PRIMARY KEY,
    anchor_column  text NOT NULL,
    null_policy    text NOT NULL,
    key_column     text NOT NULL DEFAULT 'id',
    CONSTRAINT ost_policy_chk CHECK (null_policy IN ('forbidden', 'attributed', 'system_rows'))
  )`,
  // A row names a table and columns that exist, so a misspelt registration fails in its own migration and not in the
  // owner's switch step.
  `CREATE FUNCTION mo.mo_ost_shape() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_table oid;
BEGIN
  SELECT c.oid INTO v_table FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname = NEW.table_name AND c.relkind IN ('r', 'p');
  IF v_table IS NULL
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = v_table AND a.attname = NEW.anchor_column
                     AND a.attnum > 0 AND NOT a.attisdropped)
     OR NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = v_table AND a.attname = NEW.key_column
                     AND a.attnum > 0 AND NOT a.attisdropped)
     OR (NEW.null_policy = 'attributed'
         AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_attribute a WHERE a.attrelid = v_table AND a.attname = 'org_attribution'
                          AND a.attnum > 0 AND NOT a.attisdropped)) THEN
    RAISE EXCEPTION 'organization-scoped table % is not shaped as registered', NEW.table_name
      USING ERRCODE = '23514', CONSTRAINT = 'ost_shape';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER ost_shape BEFORE INSERT OR UPDATE ON org_scoped_tables FOR EACH ROW EXECUTE FUNCTION mo.mo_ost_shape()`,

  // A writer that sends no organization. While 'default' is the only organization the row is its row, as today.
  // With several organizations: in shadow the row keeps today's value (the old column default, where the table had
  // one) or stays empty and is counted; once isolation is enforced the write is refused. An empty organization that
  // means a system row is never filled, with one organization or several: on a system_rows table, and on an
  // attributed table when the row says `system` — filling it would hand a system row to 'default' for good.
  // Arguments: null policy, old column default (optional).
  `CREATE FUNCTION mo.mo_org_fill() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_NARGS < 1 OR TG_ARGV[0] IS NULL OR TG_ARGV[0] NOT IN ('forbidden', 'attributed', 'system_rows') THEN
    RAISE EXCEPTION 'mo_org_fill on % needs a null policy', TG_TABLE_NAME
      USING ERRCODE = '22023', CONSTRAINT = 'org_fill_policy';
  END IF;
  IF NEW.org_id IS NOT NULL THEN RETURN NEW; END IF;
  IF TG_ARGV[0] = 'system_rows'
     OR (TG_ARGV[0] = 'attributed' AND to_jsonb(NEW) ->> 'org_attribution' = 'system') THEN
    RETURN NEW;
  END IF;
  IF (SELECT count(*) FROM (SELECT 1 FROM public.orgs LIMIT 2) x) = 1 THEN
    NEW.org_id := 'default';
    RETURN NEW;
  END IF;
  IF mo.mo_rule_mode('isolation') = 'enforcing' THEN
    RAISE EXCEPTION 'org_id is required on %', TG_TABLE_NAME
      USING ERRCODE = '23502', CONSTRAINT = 'org_id_required';
  END IF;
  IF TG_NARGS > 1 THEN NEW.org_id := TG_ARGV[1]; END IF;
  RETURN NEW;
END $$`,
  // The owner of a row is frozen from the moment isolation is enforced; before that a disposition may still set it.
  `CREATE FUNCTION mo.mo_org_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id AND mo.mo_rule_mode('isolation') = 'enforcing' THEN
    RAISE EXCEPTION 'org_id of % is immutable', TG_TABLE_NAME
      USING ERRCODE = '23514', CONSTRAINT = 'org_id_immutable';
  END IF;
  RETURN NEW;
END $$`,

  // Evidence for the ownership of existing rows. A backfill writes what it finds here and applies only verdicts
  // that are unambiguous; an owner-approved disposition is one more row and wins over the rest.
  `CREATE TABLE org_backfill_evidence (
    table_name  text NOT NULL,
    row_id      text NOT NULL,
    org_id      text NOT NULL REFERENCES orgs (org_id),
    source      text NOT NULL,
    level       text NOT NULL DEFAULT 'direct',
    noted_by    text NOT NULL,
    noted_at    timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (table_name, row_id, source, org_id),
    CONSTRAINT obe_level_chk CHECK (level IN ('direct', 'child', 'disposition'))
  )`,
  `CREATE VIEW org_backfill_verdict AS
SELECT table_name, row_id,
       CASE WHEN count(DISTINCT org_id) FILTER (WHERE level = 'disposition') = 1
              THEN 'assigned'
            WHEN count(DISTINCT org_id) FILTER (WHERE level = 'disposition') > 1
              OR count(DISTINCT org_id) FILTER (WHERE level = 'direct') > 1
              THEN 'conflict'
            WHEN count(DISTINCT org_id) FILTER (WHERE level = 'direct') = 0
              THEN CASE WHEN count(DISTINCT org_id) FILTER (WHERE level = 'child') > 1 THEN 'mixed' ELSE 'unassignable' END
            WHEN count(DISTINCT org_id) > 1
              THEN 'mixed'
            ELSE 'assigned' END AS verdict,
       CASE WHEN count(DISTINCT org_id) FILTER (WHERE level = 'disposition') = 1
              THEN min(org_id) FILTER (WHERE level = 'disposition')
            WHEN count(DISTINCT org_id) FILTER (WHERE level = 'disposition') = 0
             AND count(DISTINCT org_id) FILTER (WHERE level = 'direct') = 1
             AND count(DISTINCT org_id) = 1
              THEN min(org_id) FILTER (WHERE level = 'direct') END AS org_id
  FROM org_backfill_evidence
 GROUP BY table_name, row_id`,

  // E5: per scoped table, what blocks the isolation switch — rows without a valid organization (null policy), rows
  // whose evidence is not settled (conflict, mixed, unassignable), and rows whose materialized organization differs
  // from the latest verdict. Only rows that still exist count. Rows of an attributed table that a slice declared as
  // another class (system rows) are not compared with a verdict; legacy rows are already counted as unattributed.
  // A row has a valid organization when its anchor says whose it is: an anchor that holds an organization id (one of
  // the organization-id columns of this migration) names a registered, well-shaped organization — an empty string or
  // an id the registry does not hold is no organization; an anchor that is a parent key is there. On an attributed
  // table the attribution and the anchor agree: `org` with an organization, `system` with none where the anchor is
  // an organization id; anything else (legacy, unknown) counts. On a system_rows table an empty anchor is a system
  // row, and a non-empty organization id must still be registered.
  // The dynamic reads reach only the tables named in this migration (`checked`); a scoped table outside them is
  // returned unchecked, and the switch guard refuses it until the slice that registers it extends this function.
  // One function for the switch guard and the readiness report, so a report with zero blockers is one the guard
  // lets through. No locks: it also runs inside the report's read-only snapshot.
  `CREATE FUNCTION mo.mo_scoped_table_blockers()
RETURNS TABLE (table_name text, checked boolean, unattributed bigint, unresolved bigint, drift bigint)
LANGUAGE plpgsql STABLE AS $$
DECLARE t record; v_none text; v_stray text; v_invalid text;
BEGIN
  FOR t IN SELECT s.table_name, s.anchor_column, s.key_column, s.null_policy
             FROM public.org_scoped_tables s ORDER BY s.table_name LOOP
    table_name := t.table_name;
    checked := t.table_name = ANY (${organizationTablesArray()});
    unattributed := NULL; unresolved := NULL; drift := NULL;
    IF checked THEN
      IF (t.table_name || '.' || t.anchor_column) = ANY (${organizationColumnsArray()}) THEN
        v_none := format('NOT EXISTS (SELECT 1 FROM public.orgs o WHERE o.org_id = r.%I::text AND o.shape_ok)', t.anchor_column);
        v_stray := format('(r.%I IS NOT NULL AND %s)', t.anchor_column, v_none);
        v_invalid := CASE t.null_policy
          WHEN 'forbidden' THEN v_none
          WHEN 'attributed' THEN format('(r.org_attribution IS NULL OR r.org_attribution NOT IN (%L, %L)
            OR (r.org_attribution = %L AND %s) OR (r.org_attribution = %L AND r.%I IS NOT NULL))',
            'org', 'system', 'org', v_none, 'system', t.anchor_column)
          ELSE v_stray END;
      ELSE
        v_invalid := CASE t.null_policy
          WHEN 'forbidden' THEN format('r.%I IS NULL', t.anchor_column)
          WHEN 'attributed' THEN format('(r.org_attribution IS NULL OR r.org_attribution NOT IN (%L, %L)
            OR (r.org_attribution = %L AND r.%I IS NULL))', 'org', 'system', 'org', t.anchor_column)
          ELSE 'false' END;
      END IF;
      EXECUTE format('SELECT count(*) FROM public.%I r WHERE %s', t.table_name, v_invalid) INTO unattributed;
      EXECUTE format(
        'SELECT count(*) FILTER (WHERE v.verdict <> %L),
                count(*) FILTER (WHERE v.verdict = %L AND r.%I::text IS DISTINCT FROM v.org_id)
           FROM public.org_backfill_verdict v JOIN public.%I r ON r.%I::text = v.row_id
          WHERE v.table_name = %L%s',
        'assigned', 'assigned', t.anchor_column, t.table_name, t.key_column, t.table_name,
        CASE WHEN t.null_policy = 'attributed' THEN format(' AND r.org_attribution IN (%L, %L)', 'org', 'legacy') ELSE '' END)
        INTO unresolved, drift;
    END IF;
    RETURN NEXT;
  END LOOP;
END $$`,

  // What the switch guard reads cannot change behind it. A write to the evidence ledger or to the list of scoped
  // tables reads the `isolation` row with a share lock: the switch, an UPDATE of that row, waits for every write in
  // flight and then reads it (E5: an uncommitted disposition cannot slip past the comparison), and a write that comes
  // after the switch sees `enforcing`. From then on the ledger is closed — organizations are frozen, so a later
  // verdict could only open drift that can never be corrected — and a registration is only ever added, and only
  // for a table the guard checks and finds clean.
  `CREATE FUNCTION mo.mo_closed_when_enforced() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF mo.mo_rule_mode('isolation') = 'enforcing' THEN
    RAISE EXCEPTION '% is closed while isolation is enforced', TG_TABLE_NAME
      USING ERRCODE = '23514', CONSTRAINT = TG_ARGV[0];
  END IF;
  IF TG_LEVEL = 'STATEMENT' THEN RETURN NULL; END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER obe_closed BEFORE INSERT OR UPDATE OR DELETE ON org_backfill_evidence
    FOR EACH ROW EXECUTE FUNCTION mo.mo_closed_when_enforced('obe_isolation_enforced')`,
  `CREATE TRIGGER obe_closed_truncate BEFORE TRUNCATE ON org_backfill_evidence
    FOR EACH STATEMENT EXECUTE FUNCTION mo.mo_closed_when_enforced('obe_isolation_enforced')`,
  `CREATE TRIGGER ost_closed BEFORE UPDATE OR DELETE ON org_scoped_tables
    FOR EACH ROW EXECUTE FUNCTION mo.mo_closed_when_enforced('ost_isolation_enforced')`,
  `CREATE TRIGGER ost_closed_truncate BEFORE TRUNCATE ON org_scoped_tables
    FOR EACH STATEMENT EXECUTE FUNCTION mo.mo_closed_when_enforced('ost_isolation_enforced')`,
  `CREATE FUNCTION mo.mo_ost_enforced_clean() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b record;
BEGIN
  IF mo.mo_rule_mode('isolation') <> 'enforcing' THEN RETURN NULL; END IF;
  SELECT * INTO b FROM mo.mo_scoped_table_blockers() x WHERE x.table_name = NEW.table_name;
  IF NOT b.checked OR b.unattributed > 0 OR b.unresolved > 0 OR b.drift > 0 THEN
    RAISE EXCEPTION 'table % is registered while isolation is enforced but is not checked and clean', NEW.table_name
      USING ERRCODE = '23514', CONSTRAINT = 'ost_isolation_enforced';
  END IF;
  RETURN NULL;
END $$`,
  `CREATE TRIGGER ost_enforced_clean AFTER INSERT ON org_scoped_tables
    FOR EACH ROW EXECUTE FUNCTION mo.mo_ost_enforced_clean()`,

  // E5, the other half: the backfill of a scoped table is re-runnable and corrects old values in shadow, not only empty
  // ones. Each slice writes it as a literal statement over its own table (the ADR's UPDATE ... FROM org_backfill_verdict
  // with the materialized organization compared, not only tested for NULL):
  //   UPDATE <table> r SET org_id = v.org_id FROM org_backfill_verdict v
  //    WHERE v.table_name = '<table>' AND v.row_id = r.<key>::text AND v.verdict = 'assigned'
  //      AND r.org_id IS DISTINCT FROM v.org_id
  // Once isolation is enforced mo_org_immutable refuses it.

  // ---- isolation: shadow -> enforcing, and the one-way latch -----------------------------------------------------
  `CREATE FUNCTION mo.mo_oir_isolation_guard() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE b record;
BEGIN
  IF NOT (OLD.mode = 'shadow' AND NEW.mode = 'enforcing') THEN RETURN NEW; END IF;
  IF mo.mo_rule_mode('registry') <> 'closed' THEN
    RAISE EXCEPTION 'the organization registry is still open'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_isolation_registry_open';
  END IF;
  IF mo.mo_rule_mode('single_home') = 'shadow' OR mo.mo_rule_mode('directory_sources') = 'shadow' THEN
    RAISE EXCEPTION 'home organization and directory source rules must be enforcing first'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_isolation_rules_shadow';
  END IF;
  -- What closing the registry needed still holds (nothing but the API registers an id once it is closed); read again
  -- here so the switch never stands on a registry it did not see.
  IF EXISTS (SELECT 1 FROM public.orgs WHERE NOT shape_ok) THEN
    RAISE EXCEPTION 'an organization id is malformed (empty, white space around it, a control character, over 512 characters)'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_registry_malformed';
  END IF;
  IF EXISTS (SELECT 1 FROM public.orgs WHERE ci_rank > 0) THEN
    RAISE EXCEPTION 'two organization ids differ only by letter case'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_registry_case_conflict';
  END IF;
  FOR b IN SELECT * FROM mo.mo_scoped_table_blockers() LOOP
    IF NOT b.checked THEN
      RAISE EXCEPTION 'table % is registered but the switch guard does not check it', b.table_name
        USING ERRCODE = '23514', CONSTRAINT = 'oir_isolation_table_unchecked';
    END IF;
    IF b.unattributed > 0 THEN
      RAISE EXCEPTION 'table % still has rows without an organization', b.table_name
        USING ERRCODE = '23514', CONSTRAINT = 'oir_isolation_unattributed';
    END IF;
    IF b.unresolved > 0 THEN
      RAISE EXCEPTION 'table % has rows whose ownership evidence is not settled', b.table_name
        USING ERRCODE = '23514', CONSTRAINT = 'oir_isolation_evidence_unresolved';
    END IF;
    IF b.drift > 0 THEN
      RAISE EXCEPTION 'table % has rows whose organization differs from the latest verdict', b.table_name
        USING ERRCODE = '23514', CONSTRAINT = 'oir_isolation_evidence_drift';
    END IF;
  END LOOP;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER oir_isolation_00_guard BEFORE UPDATE ON org_isolation_rules
    FOR EACH ROW WHEN (OLD.rule = 'isolation') EXECUTE FUNCTION mo.mo_oir_isolation_guard()`,

  // While isolation is enforced the rules it stands on cannot be relaxed.
  `CREATE FUNCTION mo.mo_oir_isolation_depends() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mode = 'shadow' AND OLD.mode <> 'shadow' AND mo.mo_rule_mode('isolation') = 'enforcing' THEN
    RAISE EXCEPTION 'isolation depends on rule %', OLD.rule
      USING ERRCODE = '23514', CONSTRAINT = 'oir_isolation_depends';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER oir_isolation_depends BEFORE UPDATE ON org_isolation_rules
    FOR EACH ROW WHEN (OLD.rule IN ('single_home', 'directory_sources')) EXECUTE FUNCTION mo.mo_oir_isolation_depends()`,

  `CREATE FUNCTION mo.mo_oir_isolation_latch() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM mo.mo_latch_if_multi_org();
  RETURN NULL;
END $$`,
  `CREATE TRIGGER oir_isolation_latch AFTER UPDATE ON org_isolation_rules
    FOR EACH ROW WHEN (OLD.rule = 'isolation' AND OLD.mode = 'shadow' AND NEW.mode = 'enforcing')
    EXECUTE FUNCTION mo.mo_oir_isolation_latch()`,
]

// `down` only while nothing has moved (B.0 rule 2): every switch at its initial value, no latch, no later slice's
// switch row, scoped table or evidence, no organization suspended or closed. The registry is re-derived by the
// backfill on the next `up`.
const DOWN_ALLOWED = `DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM org_isolation_rules WHERE rule = 'multi_org_data' AND mode <> 'absent') THEN
    RAISE EXCEPTION 'MO-A2a down refused: multi-organization data is latched' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM org_isolation_rules
              WHERE (rule = 'registry' AND mode <> 'open')
                 OR (rule IN ('single_home', 'isolation', 'directory_sources') AND mode <> 'shadow')) THEN
    RAISE EXCEPTION 'MO-A2a down refused: a switch has left its initial mode' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM org_isolation_rules
              WHERE rule NOT IN ('directory_sources', 'registry', 'single_home', 'isolation', 'multi_org_data')) THEN
    RAISE EXCEPTION 'MO-A2a down refused: a later slice still owns isolation rules' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM org_scoped_tables) OR EXISTS (SELECT 1 FROM org_backfill_evidence) THEN
    RAISE EXCEPTION 'MO-A2a down refused: a later slice still registers scoped tables or evidence' USING ERRCODE = '55000';
  END IF;
  -- A suspension or a closure is a decision the backfill cannot derive again: after down and up the organization
  -- would come back active.
  IF EXISTS (SELECT 1 FROM orgs WHERE status <> 'active') THEN
    RAISE EXCEPTION 'MO-A2a down refused: an organization is suspended or closed' USING ERRCODE = '55000';
  END IF;
END $$`

const DOWN: readonly string[] = [
  `DROP TRIGGER oir_isolation_latch ON org_isolation_rules`,
  `DROP TRIGGER oir_isolation_depends ON org_isolation_rules`,
  `DROP TRIGGER oir_isolation_00_guard ON org_isolation_rules`,
  `DROP TRIGGER oir_registry_guard ON org_isolation_rules`,
  `DROP VIEW org_backfill_verdict`,
  `DROP TABLE org_backfill_evidence`,
  `DROP TABLE org_scoped_tables`,
  `DROP TRIGGER uo_15_org_open ON user_orgs`,
  `DROP TRIGGER ods_org_open ON org_directory_sources`,
  `ALTER TABLE org_directory_sources DROP CONSTRAINT ods_org_fk`,
  `ALTER TABLE directory_integrations DROP CONSTRAINT di_org_fk`,
  `DROP TRIGGER di_org_register ON directory_integrations`,
  `ALTER TABLE user_orgs DROP CONSTRAINT user_orgs_org_fk`,
  `DROP TRIGGER uo_10_org_register ON user_orgs`,
  `DROP FUNCTION public.mo_org_autoregister()`,
  // The registry refuses row removal by trigger; the table itself goes with this slice (no CASCADE: a later
  // slice's foreign key to it makes the rollback fail instead of being dropped with it).
  `DROP TABLE orgs`,
  // The switch rows of this slice; the table refuses row removal by trigger, so the guard is lifted for this
  // statement only, inside the migration's transaction.
  `ALTER TABLE org_isolation_rules DISABLE TRIGGER oir_no_delete`,
  `DELETE FROM org_isolation_rules WHERE rule IN (${RULES.map(rule => `'${rule}'`).join(', ')})`,
  `ALTER TABLE org_isolation_rules ENABLE TRIGGER oir_no_delete`,
  `DROP FUNCTION mo.mo_oir_isolation_latch(), mo.mo_oir_isolation_depends(), mo.mo_oir_isolation_guard(),
    mo.mo_ost_enforced_clean(), mo.mo_closed_when_enforced(),
    mo.mo_scoped_table_blockers(), mo.mo_org_immutable(), mo.mo_org_fill(),
    mo.mo_ost_shape(), mo.mo_oir_registry_guard(), mo.mo_org_open(), mo.mo_orgs_latch(), mo.mo_latch_if_multi_org(),
    mo.mo_orgs_no_delete(), mo.mo_orgs_guard(), mo.mo_orgs_insert_guard()`,
]

/** The `up` statements in order; tests run them one by one to interleave a second session at a chosen point. */
export const MO_A2A_UP_STATEMENTS: readonly string[] = UP

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of UP) await sql.raw(statement).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(DOWN_ALLOWED).execute(db)
  for (const statement of DOWN) await sql.raw(statement).execute(db)
}

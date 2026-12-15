import { sql, type Kysely } from 'kysely'

/**
 * MO-A1a (ADR v5 B.0 + B.2): persisted isolation switches and directory sources, in shadow mode.
 *
 * - `org_isolation_rules` holds one row per persisted switch; this migration inserts `directory_sources = shadow`.
 * - `org_directory_sources` records which organization holds which enterprise (provider + tenant key), backfilled
 *   from today's connections. Shadow mode refuses nothing that is legal today: what enforcing mode would refuse is
 *   written to `org_directory_source_shadow_log` instead. Enforcing mode and its switch command are MO-A1b.
 * - A sync run pins its source: the database copies the connection's triple into the run row when the run is
 *   claimed, and a `running` run holds a foreign key to a source that accepts live work.
 *
 * Placement (B.0, authorization operation fence): the seven trigger functions attached to the fenced tables
 * `directory_integrations` and `directory_sync_runs` live in `public` and are registered as this slice's fence
 * addition (src/admin/authorization-operation-fence.ts). Every other new function lives in schema `mo` and is
 * called schema-qualified, so the fence profile of `public` functions does not move with it.
 *
 * Errors carry fixed SQLSTATEs and constraint names; services map the `constraint` field, never the message text.
 */

const UP: readonly string[] = [
  `CREATE SCHEMA mo`,

  // ---- B.0: the table of persisted switches -------------------------------------------------------------------
  `CREATE TABLE org_isolation_rules (
    rule        text PRIMARY KEY,
    mode        text NOT NULL,
    revision    bigint NOT NULL DEFAULT 1,
    changed_by  text NOT NULL,
    changed_at  timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT oir_rule_mode CHECK (
         (rule = 'directory_sources' AND mode IN ('shadow', 'enforcing'))
      OR (rule = 'single_home'       AND mode IN ('shadow', 'enforcing', 'multi'))
      OR (rule = 'isolation'         AND mode IN ('shadow', 'enforcing'))
      OR (rule = 'registry'          AND mode IN ('open', 'closed'))
      OR (rule = 'multi_org_data'    AND mode IN ('absent', 'latched'))
      OR (rule = 'grant_scope'       AND mode IN ('global', 'per_org')))
  )`,

  // Read on rare paths only, with a row lock: a mode change waits for writers that already read the old mode,
  // and a writer that arrives during the change waits and then sees the new mode.
  `CREATE FUNCTION mo.mo_rule_mode(p_rule text) RETURNS text LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  SELECT mode INTO v FROM public.org_isolation_rules WHERE rule = p_rule FOR SHARE;
  IF v IS NULL THEN
    RAISE EXCEPTION 'isolation rule % is missing', p_rule USING ERRCODE = '23514', CONSTRAINT = 'oir_missing';
  END IF;
  RETURN v;
END $$`,

  // False until MO-A2a inserts the row and something latches it.
  `CREATE FUNCTION mo.mo_multi_org_latched() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM public.org_isolation_rules WHERE rule = 'multi_org_data' AND mode = 'latched') $$`,

  `CREATE FUNCTION mo.mo_refuse_row_removal() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'rows of % cannot be removed', TG_TABLE_NAME
    USING ERRCODE = '23514', CONSTRAINT = TG_TABLE_NAME || '_no_removal';
END $$`,
  `CREATE TRIGGER oir_no_delete BEFORE DELETE ON org_isolation_rules
    FOR EACH ROW EXECUTE FUNCTION mo.mo_refuse_row_removal()`,
  `CREATE TRIGGER oir_no_truncate BEFORE TRUNCATE ON org_isolation_rules
    FOR EACH STATEMENT EXECUTE FUNCTION mo.mo_refuse_row_removal()`,

  `CREATE FUNCTION mo.mo_oir_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.rule IS DISTINCT FROM OLD.rule THEN
    RAISE EXCEPTION 'a rule cannot be renamed' USING ERRCODE = '23514', CONSTRAINT = 'oir_rule_immutable';
  END IF;
  IF NEW.mode IS DISTINCT FROM OLD.mode THEN
    IF OLD.mode IN ('closed', 'latched', 'per_org', 'multi') THEN
      RAISE EXCEPTION 'rule % is one-way', OLD.rule USING ERRCODE = '23514', CONSTRAINT = 'oir_one_way';
    END IF;
    IF NEW.mode = 'shadow' AND mo.mo_multi_org_latched() THEN
      RAISE EXCEPTION 'rule % cannot be relaxed once multi-organization data exists', OLD.rule
        USING ERRCODE = '23514', CONSTRAINT = 'oir_latched';
    END IF;
    NEW.revision := OLD.revision + 1;
    NEW.changed_at := now();
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER oir_guard BEFORE UPDATE ON org_isolation_rules
    FOR EACH ROW EXECUTE FUNCTION mo.mo_oir_guard()`,

  `INSERT INTO org_isolation_rules (rule, mode, changed_by) VALUES ('directory_sources', 'shadow', 'migration:mo-a1a')`,

  // ---- B.2: directory sources ---------------------------------------------------------------------------------
  `CREATE TABLE org_directory_sources (
    id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    org_id          text NOT NULL,
    provider        text NOT NULL,
    tenant_key      text NOT NULL,
    state           text NOT NULL DEFAULT 'bound',
    slot            smallint,
    tenant_claim    smallint NOT NULL DEFAULT 0,
    accepts_live    boolean GENERATED ALWAYS AS (CASE WHEN state = 'bound' THEN true END) STORED,
    first_synced_at timestamptz,
    claim_seq       bigint NOT NULL DEFAULT 0,
    revision        bigint NOT NULL DEFAULT 1,
    created_by      text NOT NULL,
    created_at      timestamptz NOT NULL DEFAULT now(),
    updated_by      text NOT NULL,
    updated_at      timestamptz NOT NULL DEFAULT now(),
    CONSTRAINT ods_state_chk CHECK (state IN ('bound', 'unbound')),
    CONSTRAINT ods_slot_shape CHECK (CASE state
        WHEN 'bound' THEN slot IS NOT NULL AND slot >= 0
        WHEN 'unbound' THEN slot IS NULL
        ELSE false END),
    CONSTRAINT ods_claim_shape CHECK (tenant_claim >= 0),
    CONSTRAINT ods_local_bound CHECK (provider <> 'local' OR state = 'bound'),
    CONSTRAINT ods_triple UNIQUE (org_id, provider, tenant_key),
    CONSTRAINT ods_triple_live UNIQUE (org_id, provider, tenant_key, accepts_live)
  )`,
  `CREATE UNIQUE INDEX ods_tenant_claim ON org_directory_sources (lower(provider), lower(tenant_key), tenant_claim)`,
  `CREATE UNIQUE INDEX ods_one_slot ON org_directory_sources (org_id, provider, slot) WHERE slot IS NOT NULL`,

  // What enforcing mode would have refused, written by the shadow branches below.
  `CREATE TABLE org_directory_source_shadow_log (
    id             bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    noted_at       timestamptz NOT NULL DEFAULT now(),
    rule           text NOT NULL,
    org_id         text NOT NULL,
    provider       text NOT NULL,
    tenant_key     text NOT NULL,
    integration_id uuid,
    detail         text
  )`,
  `CREATE FUNCTION mo.mo_ods_note(p_rule text, p_org text, p_provider text, p_tenant text, p_integration uuid, p_detail text)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.org_directory_source_shadow_log (rule, org_id, provider, tenant_key, integration_id, detail)
  VALUES (p_rule, p_org, p_provider, p_tenant, p_integration, p_detail) $$`,

  // Policy applied to every row that becomes accepting, whoever writes it. Enforcing mode only.
  `CREATE FUNCTION mo.mo_ods_admit(p_id uuid, p_org text, p_provider text, p_slot smallint, p_claim smallint)
RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  IF mo.mo_rule_mode('directory_sources') <> 'enforcing' THEN RETURN; END IF;
  IF p_claim <> 0 THEN
    RAISE EXCEPTION 'enterprise is already bound to an organization'
      USING ERRCODE = '23505', CONSTRAINT = 'ods_tenant_one_org';
  END IF;
  IF p_slot IS DISTINCT FROM 0 OR EXISTS (
       SELECT 1 FROM public.org_directory_sources s
        WHERE s.org_id = p_org AND s.provider = p_provider AND s.accepts_live AND s.id <> p_id) THEN
    RAISE EXCEPTION 'organization already has a live source for this provider'
      USING ERRCODE = '23505', CONSTRAINT = 'ods_one_live_source';
  END IF;
END $$`,

  `CREATE FUNCTION mo.mo_ods_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF btrim(NEW.tenant_key) = '' THEN
    IF mo.mo_rule_mode('directory_sources') = 'enforcing' THEN
      RAISE EXCEPTION 'a directory source needs an enterprise key'
        USING ERRCODE = '23514', CONSTRAINT = 'ods_empty_key';
    END IF;
    PERFORM mo.mo_ods_note('ods_empty_key', NEW.org_id, NEW.provider, NEW.tenant_key, NULL, 'empty enterprise key');
  END IF;
  IF NEW.state = 'bound' THEN
    PERFORM mo.mo_ods_admit(NEW.id, NEW.org_id, NEW.provider, NEW.slot, NEW.tenant_claim);
  ELSIF NEW.tenant_claim <> 0 AND mo.mo_rule_mode('directory_sources') = 'enforcing' THEN
    RAISE EXCEPTION 'enterprise is already bound to an organization'
      USING ERRCODE = '23505', CONSTRAINT = 'ods_tenant_one_org';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER ods_insert_guard BEFORE INSERT ON org_directory_sources
    FOR EACH ROW EXECUTE FUNCTION mo.mo_ods_insert_guard()`,

  `CREATE FUNCTION mo.mo_ods_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS DISTINCT FROM OLD.org_id OR NEW.provider IS DISTINCT FROM OLD.provider
     OR NEW.tenant_key IS DISTINCT FROM OLD.tenant_key THEN
    RAISE EXCEPTION 'directory source triple is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'ods_triple_immutable';
  END IF;
  IF OLD.first_synced_at IS NOT NULL AND NEW.first_synced_at IS DISTINCT FROM OLD.first_synced_at THEN
    RAISE EXCEPTION 'first_synced_at is write-once'
      USING ERRCODE = '23514', CONSTRAINT = 'ods_first_synced_once';
  END IF;
  IF NEW.state = OLD.state AND NEW.slot IS DISTINCT FROM OLD.slot THEN
    RAISE EXCEPTION 'a slot changes only together with the state'
      USING ERRCODE = '23514', CONSTRAINT = 'ods_slot_fixed';
  END IF;
  IF NEW.tenant_claim IS DISTINCT FROM OLD.tenant_claim AND NEW.tenant_claim <> 0 THEN
    RAISE EXCEPTION 'a claim number can only be normalised to zero'
      USING ERRCODE = '23514', CONSTRAINT = 'ods_claim_fixed';
  END IF;
  IF NEW.state = 'bound' AND OLD.state = 'unbound' THEN
    PERFORM mo.mo_ods_admit(NEW.id, NEW.org_id, NEW.provider, NEW.slot, NEW.tenant_claim);
  END IF;
  IF NEW.state IS DISTINCT FROM OLD.state OR NEW.slot IS DISTINCT FROM OLD.slot
     OR NEW.tenant_claim IS DISTINCT FROM OLD.tenant_claim THEN
    NEW.revision := OLD.revision + 1;
    NEW.updated_at := now();
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER ods_guard BEFORE UPDATE ON org_directory_sources
    FOR EACH ROW EXECUTE FUNCTION mo.mo_ods_guard()`,

  `CREATE FUNCTION mo.mo_ods_history_kept() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.first_synced_at IS NOT NULL THEN
    RAISE EXCEPTION 'a directory source that has synced is kept'
      USING ERRCODE = '23514', CONSTRAINT = 'ods_history_kept';
  END IF;
  RETURN OLD;
END $$`,
  `CREATE TRIGGER ods_history_kept BEFORE DELETE ON org_directory_sources
    FOR EACH ROW EXECUTE FUNCTION mo.mo_ods_history_kept()`,

  // Shadow notes say what enforcing mode would have refused. Claim numbers stay unique per case-folded enterprise (the
  // index above keeps that race-safe), so a second spelling inside one organization also gets a number above 0 — but
  // only another organization that claimed the enterprise earlier makes it held elsewhere (ods_tenant_one_org; the
  // switch guard and the readiness report count the same thing). A new connection spelling an enterprise its own
  // organization holds is noted as enforcing refuses it: the second live source of the provider (admit), else the claim
  // index (ods_tenant_claim). A rewrite in place (p_rewrite) is refused as a whole by enforcing and noted once by the
  // caller as di_triple_immutable; beyond that only what it leaves behind is noted: another organization holding the
  // enterprise, or a live source of this provider for a different enterprise.
  `CREATE FUNCTION mo.mo_di_source_ensure(p_org text, p_provider text, p_tenant text, p_integration uuid, p_rewrite boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_slot smallint; v_claim smallint; v_try int := 0; v_elsewhere boolean;
BEGIN
  -- A locking read, not EXISTS: a concurrent reclaim of this very triple is waited for, and once it commits the
  -- row is gone and a new one is created here, so the caller's foreign key never meets a row deleted under it
  -- (named two-session case "reclaim vs insert of the same triple").
  PERFORM 1 FROM public.org_directory_sources
    WHERE org_id = p_org AND provider = p_provider AND tenant_key = p_tenant FOR KEY SHARE;
  IF FOUND THEN
    RETURN;
  END IF;
  IF mo.mo_rule_mode('directory_sources') = 'enforcing' THEN
    INSERT INTO public.org_directory_sources (org_id, provider, tenant_key, state, slot, tenant_claim, created_by, updated_by)
    VALUES (p_org, p_provider, p_tenant, 'bound', 0, 0, 'system:auto', 'system:auto')
    ON CONFLICT ON CONSTRAINT ods_triple DO NOTHING;
    RETURN;
  END IF;
  LOOP
    v_try := v_try + 1;
    SELECT COALESCE(MAX(slot) + 1, 0) INTO v_slot FROM public.org_directory_sources
     WHERE org_id = p_org AND provider = p_provider;
    SELECT COALESCE(MAX(tenant_claim) + 1, 0) INTO v_claim FROM public.org_directory_sources
     WHERE lower(provider) = lower(p_provider) AND lower(tenant_key) = lower(p_tenant);
    BEGIN
      INSERT INTO public.org_directory_sources (org_id, provider, tenant_key, state, slot, tenant_claim, created_by, updated_by)
      VALUES (p_org, p_provider, p_tenant, 'bound', v_slot, v_claim, 'system:auto', 'system:auto');
      EXIT;
    EXCEPTION WHEN unique_violation THEN
      IF EXISTS (SELECT 1 FROM public.org_directory_sources
                  WHERE org_id = p_org AND provider = p_provider AND tenant_key = p_tenant) THEN
        RETURN;
      END IF;
      IF v_try >= 5 THEN RAISE; END IF;
    END;
  END LOOP;
  v_elsewhere := v_claim > 0 AND EXISTS (SELECT 1 FROM public.org_directory_sources
     WHERE lower(provider) = lower(p_provider) AND lower(tenant_key) = lower(p_tenant)
       AND org_id <> p_org AND tenant_claim < v_claim);
  IF v_slot > 0 AND (NOT p_rewrite OR EXISTS (SELECT 1 FROM public.org_directory_sources
       WHERE org_id = p_org AND provider = p_provider AND slot IS NOT NULL AND lower(tenant_key) <> lower(p_tenant))) THEN
    PERFORM mo.mo_ods_note('ods_one_live_source', p_org, p_provider, p_tenant, p_integration, 'slot ' || v_slot);
  END IF;
  IF v_elsewhere THEN
    PERFORM mo.mo_ods_note('ods_tenant_one_org', p_org, p_provider, p_tenant, p_integration, 'claim ' || v_claim);
  ELSIF v_claim > 0 AND v_slot = 0 AND NOT p_rewrite THEN
    PERFORM mo.mo_ods_note('ods_tenant_claim', p_org, p_provider, p_tenant, p_integration, 'claim ' || v_claim || ', same organization');
  END IF;
END $$`,

  // Only a source without history goes away with its last integration; a local anchor and a source pinned by a
  // running sync never do.
  `CREATE FUNCTION mo.mo_di_source_reclaim(p_org text, p_provider text, p_tenant text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  DELETE FROM public.org_directory_sources s
   WHERE s.org_id = p_org AND s.provider = p_provider AND s.tenant_key = p_tenant
     AND s.state = 'bound' AND s.first_synced_at IS NULL AND s.provider <> 'local'
     AND NOT EXISTS (SELECT 1 FROM public.directory_integrations i
                      WHERE i.org_id = p_org AND i.provider = p_provider AND i.corp_id = p_tenant)
     AND NOT EXISTS (SELECT 1 FROM public.directory_sync_runs r
                      WHERE r.source_org_id = p_org AND r.source_provider = p_provider
                        AND r.source_tenant_key = p_tenant AND r.source_run_live);
EXCEPTION WHEN foreign_key_violation THEN
  -- A connection of the same triple committed while this delete waited on its lock: the source is in use again
  -- and stays. Reclaiming is housekeeping; it never fails the delete that triggered it.
  NULL;
END $$`,

  // One connection per source owns its accounts and may sync. The UPDATE serialises concurrent callers of one source.
  `CREATE FUNCTION mo.mo_di_sync_owner(p_id uuid, p_org text, p_provider text, p_tenant text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  UPDATE public.org_directory_sources SET claim_seq = claim_seq + 1
   WHERE org_id = p_org AND provider = p_provider AND tenant_key = p_tenant;
  IF EXISTS (SELECT 1 FROM public.directory_integrations j
              WHERE j.org_id = p_org AND j.provider = p_provider AND j.corp_id = p_tenant AND j.id <> p_id
                AND (j.sync_enabled OR EXISTS (SELECT 1 FROM public.directory_accounts a WHERE a.integration_id = j.id))) THEN
    IF mo.mo_rule_mode('directory_sources') = 'enforcing' THEN
      RAISE EXCEPTION 'another connection of this enterprise already syncs or owns its accounts'
        USING ERRCODE = '23505', CONSTRAINT = 'di_one_sync_connection';
    END IF;
    PERFORM mo.mo_ods_note('di_one_sync_connection', p_org, p_provider, p_tenant, p_id, 'sync enabled');
  END IF;
END $$`,

  // Backfill, in the migration transaction and before the foreign keys exist. It never aborts: an enterprise
  // found in two organizations gets claim numbers 0, 1, ... in order of first appearance, and is reported instead
  // of refused.
  // Hold the three directory tables still for the backfill: an image that creates a connection (or an account, or a
  // run) while the sources are derived would otherwise commit a row the backfill never saw, and the foreign keys added
  // below would fail the migration. Readers carry on; writers wait for this transaction and then meet the triggers.
  `LOCK TABLE directory_integrations, directory_accounts, directory_sync_runs IN SHARE ROW EXCLUSIVE MODE`,
  `ALTER TABLE directory_sync_runs
    ADD COLUMN source_org_id text,
    ADD COLUMN source_provider text,
    ADD COLUMN source_tenant_key text,
    ADD COLUMN source_run_live boolean GENERATED ALWAYS AS (CASE WHEN status = 'running' THEN true END) STORED`,
  `INSERT INTO org_directory_sources (org_id, provider, tenant_key, state, slot, tenant_claim, first_synced_at, created_by, updated_by)
  SELECT t.org_id, t.provider, t.corp_id, 'bound',
         (row_number() OVER (PARTITION BY t.org_id, t.provider ORDER BY t.first_seen, t.corp_id) - 1)::smallint,
         (row_number() OVER (PARTITION BY lower(t.provider), lower(t.corp_id) ORDER BY t.first_seen, t.org_id, t.corp_id) - 1)::smallint,
         t.first_evidence, 'migration:backfill', 'migration:backfill'
    FROM (SELECT i.org_id, i.provider, i.corp_id,
                 min(i.created_at) AS first_seen,
                 LEAST(min(i.last_success_at), min(a.first_account_at)) AS first_evidence
            FROM directory_integrations i
            LEFT JOIN (SELECT integration_id, min(created_at) AS first_account_at
                         FROM directory_accounts GROUP BY integration_id) a ON a.integration_id = i.id
           GROUP BY i.org_id, i.provider, i.corp_id) t`,
  `UPDATE directory_sync_runs r
     SET source_org_id = i.org_id, source_provider = i.provider, source_tenant_key = i.corp_id
    FROM directory_integrations i WHERE i.id = r.integration_id`,

  `ALTER TABLE directory_integrations
    ADD COLUMN source_live boolean GENERATED ALWAYS AS (CASE WHEN status = 'active' OR sync_enabled THEN true END) STORED`,
  `ALTER TABLE directory_integrations
    ADD CONSTRAINT di_source_fk FOREIGN KEY (org_id, provider, corp_id)
      REFERENCES org_directory_sources (org_id, provider, tenant_key) ON UPDATE NO ACTION ON DELETE NO ACTION,
    ADD CONSTRAINT di_source_live_fk FOREIGN KEY (org_id, provider, corp_id, source_live)
      REFERENCES org_directory_sources (org_id, provider, tenant_key, accepts_live) ON UPDATE NO ACTION ON DELETE NO ACTION`,

  // The two "00_" triggers must fire before the foreign-key checks of the same statement. PostgreSQL fires AFTER
  // ROW triggers of one event in byte order of their names and the internal ones are named RI_ConstraintTrigger_*,
  // so these names start with a digit.
  `CREATE FUNCTION public.mo_di_source_autocreate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM mo.mo_di_source_ensure(NEW.org_id, NEW.provider, NEW.corp_id, NEW.id);
  IF NEW.sync_enabled THEN
    PERFORM mo.mo_di_sync_owner(NEW.id, NEW.org_id, NEW.provider, NEW.corp_id);
  END IF;
  RETURN NULL;
END $$`,
  `CREATE TRIGGER "00_di_source_autocreate" AFTER INSERT ON directory_integrations
    FOR EACH ROW EXECUTE FUNCTION public.mo_di_source_autocreate()`,

  `CREATE FUNCTION public.mo_di_triple_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS NOT DISTINCT FROM OLD.org_id AND NEW.provider IS NOT DISTINCT FROM OLD.provider
     AND NEW.corp_id IS NOT DISTINCT FROM OLD.corp_id THEN
    RETURN NULL;
  END IF;
  IF mo.mo_rule_mode('directory_sources') = 'enforcing' THEN
    RAISE EXCEPTION 'directory integration source triple is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'di_triple_immutable';
  END IF;
  -- Reclaim the old triple first, so a repaired connection takes the slot it frees instead of the next one.
  PERFORM mo.mo_di_source_reclaim(OLD.org_id, OLD.provider, OLD.corp_id);
  PERFORM mo.mo_di_source_ensure(NEW.org_id, NEW.provider, NEW.corp_id, NEW.id, true);
  PERFORM mo.mo_ods_note('di_triple_immutable', NEW.org_id, NEW.provider, NEW.corp_id, NEW.id, 'rewritten in place');
  IF NEW.sync_enabled THEN
    PERFORM mo.mo_di_sync_owner(NEW.id, NEW.org_id, NEW.provider, NEW.corp_id);
  END IF;
  RETURN NULL;
END $$`,
  `CREATE TRIGGER "00_di_triple_change" AFTER UPDATE OF org_id, provider, corp_id ON directory_integrations
    FOR EACH ROW EXECUTE FUNCTION public.mo_di_triple_change()`,

  `CREATE FUNCTION public.mo_di_sync_enable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM mo.mo_di_sync_owner(NEW.id, NEW.org_id, NEW.provider, NEW.corp_id);
  RETURN NULL;
END $$`,
  `CREATE TRIGGER di_sync_enable AFTER UPDATE OF sync_enabled ON directory_integrations
    FOR EACH ROW WHEN (NEW.sync_enabled AND NOT OLD.sync_enabled) EXECUTE FUNCTION public.mo_di_sync_enable()`,

  `CREATE FUNCTION public.mo_di_source_reclaim_on_delete() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM mo.mo_di_source_reclaim(OLD.org_id, OLD.provider, OLD.corp_id);
  RETURN NULL;
END $$`,
  `CREATE TRIGGER di_source_reclaim AFTER DELETE ON directory_integrations
    FOR EACH ROW EXECUTE FUNCTION public.mo_di_source_reclaim_on_delete()`,

  // A running sync pins its source, for every image: the database copies the triple when the run is claimed. A
  // run cannot start under a source that does not accept, and the source cannot be unbound or discarded while the
  // run row says 'running'. The application already rolls the whole apply back when its run is no longer running.
  `ALTER TABLE directory_sync_runs
    ADD CONSTRAINT dsr_source_live_fk FOREIGN KEY (source_org_id, source_provider, source_tenant_key, source_run_live)
      REFERENCES org_directory_sources (org_id, provider, tenant_key, accepts_live) ON UPDATE NO ACTION ON DELETE NO ACTION`,

  `CREATE FUNCTION public.mo_dsr_pin_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v record;
BEGIN
  SELECT i.org_id, i.provider, i.corp_id INTO v
    FROM public.directory_integrations i WHERE i.id = NEW.integration_id FOR SHARE;
  IF NOT FOUND THEN RETURN NEW; END IF;
  NEW.source_org_id := v.org_id;
  NEW.source_provider := v.provider;
  NEW.source_tenant_key := v.corp_id;
  IF NEW.status IS DISTINCT FROM 'running' THEN RETURN NEW; END IF;
  UPDATE public.org_directory_sources SET claim_seq = claim_seq + 1
   WHERE org_id = v.org_id AND provider = v.provider AND tenant_key = v.corp_id;
  IF EXISTS (SELECT 1 FROM public.directory_integrations j
              WHERE j.org_id = v.org_id AND j.provider = v.provider AND j.corp_id = v.corp_id
                AND j.id <> NEW.integration_id
                AND (EXISTS (SELECT 1 FROM public.directory_accounts a WHERE a.integration_id = j.id)
                     OR EXISTS (SELECT 1 FROM public.directory_sync_runs r
                                 WHERE r.integration_id = j.id AND r.status = 'running'))) THEN
    IF mo.mo_rule_mode('directory_sources') = 'enforcing' THEN
      RAISE EXCEPTION 'another connection of this enterprise owns its accounts or is syncing'
        USING ERRCODE = '23505', CONSTRAINT = 'ods_one_sync_connection';
    END IF;
    PERFORM mo.mo_ods_note('ods_one_sync_connection', v.org_id, v.provider, v.corp_id, NEW.integration_id, 'run claimed');
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER dsr_pin_source BEFORE INSERT ON directory_sync_runs
    FOR EACH ROW EXECUTE FUNCTION public.mo_dsr_pin_source()`,

  `CREATE FUNCTION public.mo_dsr_source_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_org_id IS DISTINCT FROM OLD.source_org_id OR NEW.source_provider IS DISTINCT FROM OLD.source_provider
     OR NEW.source_tenant_key IS DISTINCT FROM OLD.source_tenant_key THEN
    RAISE EXCEPTION 'the source of a sync run is fixed' USING ERRCODE = '23514', CONSTRAINT = 'dsr_source_fixed';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER dsr_source_fixed BEFORE UPDATE ON directory_sync_runs
    FOR EACH ROW EXECUTE FUNCTION public.mo_dsr_source_fixed()`,

  // History is recorded by the database when a run completes, so it does not depend on the image that ran the sync.
  `CREATE FUNCTION public.mo_dsr_first_sync() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.status = 'completed' AND (TG_OP = 'INSERT' OR OLD.status IS DISTINCT FROM 'completed') THEN
    UPDATE public.org_directory_sources SET first_synced_at = now()
     WHERE org_id = NEW.source_org_id AND provider = NEW.source_provider AND tenant_key = NEW.source_tenant_key
       AND first_synced_at IS NULL;
  END IF;
  RETURN NULL;
END $$`,
  `CREATE TRIGGER dsr_first_sync AFTER INSERT OR UPDATE OF status ON directory_sync_runs
    FOR EACH ROW EXECUTE FUNCTION public.mo_dsr_first_sync()`,

  // shadow -> enforcing only with a clean readiness report; the checks run after this UPDATE holds the rule row.
  `CREATE FUNCTION mo.mo_oir_sources_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT (OLD.mode = 'shadow' AND NEW.mode = 'enforcing') THEN RETURN NEW; END IF;
  IF EXISTS (SELECT 1 FROM public.org_directory_sources s
              WHERE EXISTS (SELECT 1 FROM public.org_directory_sources o
                             WHERE lower(o.provider) = lower(s.provider) AND lower(o.tenant_key) = lower(s.tenant_key)
                               AND o.org_id <> s.org_id AND o.tenant_claim < s.tenant_claim)) THEN
    RAISE EXCEPTION 'an enterprise is bound in more than one organization'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_sources_tenant_conflict';
  END IF;
  IF EXISTS (SELECT 1 FROM public.org_directory_sources WHERE btrim(tenant_key) = '') THEN
    RAISE EXCEPTION 'a directory source has an empty enterprise key'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_sources_empty_key';
  END IF;
  IF EXISTS (SELECT 1 FROM public.directory_integrations WHERE sync_enabled
              GROUP BY org_id, provider, corp_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'an enterprise has more than one sync-enabled connection'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_sources_sync_split';
  END IF;
  IF EXISTS (SELECT 1 FROM public.directory_integrations j
              WHERE EXISTS (SELECT 1 FROM public.directory_accounts a WHERE a.integration_id = j.id)
                AND EXISTS (SELECT 1 FROM public.directory_integrations k
                             WHERE k.org_id = j.org_id AND k.provider = j.provider AND k.corp_id = j.corp_id
                               AND k.id <> j.id
                               AND (k.sync_enabled
                                    OR EXISTS (SELECT 1 FROM public.directory_accounts b WHERE b.integration_id = k.id)))) THEN
    RAISE EXCEPTION 'the accounts of an enterprise are not all owned by its one sync connection'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_sources_owner_split';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER oir_sources_guard BEFORE UPDATE ON org_isolation_rules
    FOR EACH ROW WHEN (OLD.rule = 'directory_sources') EXECUTE FUNCTION mo.mo_oir_sources_guard()`,
]

// `down` only from a pure shadow state (B.0 rule 2, B.2): the switch still `shadow`, no `unbound` source (an unbind
// decision cannot be derived again) and no latch. Everything else is re-derived by the backfill on the next `up`;
// the shadow log is diagnostics only and goes with the table.
const DOWN_ALLOWED = `DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM org_isolation_rules WHERE rule = 'multi_org_data' AND mode = 'latched') THEN
    RAISE EXCEPTION 'MO-A1a down refused: multi-organization data is latched' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM org_isolation_rules WHERE rule = 'directory_sources' AND mode <> 'shadow') THEN
    RAISE EXCEPTION 'MO-A1a down refused: directory sources are not in shadow mode' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM org_directory_sources WHERE state = 'unbound') THEN
    RAISE EXCEPTION 'MO-A1a down refused: an unbound directory source exists' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM org_isolation_rules WHERE rule <> 'directory_sources') THEN
    RAISE EXCEPTION 'MO-A1a down refused: a later slice still owns isolation rules' USING ERRCODE = '55000';
  END IF;
END $$`

const DOWN: readonly string[] = [
  `DROP TRIGGER oir_sources_guard ON org_isolation_rules`,
  `DROP TRIGGER dsr_first_sync ON directory_sync_runs`,
  `DROP TRIGGER dsr_source_fixed ON directory_sync_runs`,
  `DROP TRIGGER dsr_pin_source ON directory_sync_runs`,
  `ALTER TABLE directory_sync_runs DROP CONSTRAINT dsr_source_live_fk`,
  `DROP TRIGGER di_source_reclaim ON directory_integrations`,
  `DROP TRIGGER di_sync_enable ON directory_integrations`,
  `DROP TRIGGER "00_di_triple_change" ON directory_integrations`,
  `DROP TRIGGER "00_di_source_autocreate" ON directory_integrations`,
  `ALTER TABLE directory_integrations DROP CONSTRAINT di_source_live_fk, DROP CONSTRAINT di_source_fk`,
  `ALTER TABLE directory_integrations DROP COLUMN source_live`,
  `ALTER TABLE directory_sync_runs DROP COLUMN source_run_live, DROP COLUMN source_tenant_key,
    DROP COLUMN source_provider, DROP COLUMN source_org_id`,
  `DROP FUNCTION public.mo_dsr_first_sync()`,
  `DROP FUNCTION public.mo_dsr_source_fixed()`,
  `DROP FUNCTION public.mo_dsr_pin_source()`,
  `DROP FUNCTION public.mo_di_source_reclaim_on_delete()`,
  `DROP FUNCTION public.mo_di_sync_enable()`,
  `DROP FUNCTION public.mo_di_triple_change()`,
  `DROP FUNCTION public.mo_di_source_autocreate()`,
  `DROP TABLE org_directory_source_shadow_log`,
  `DROP TABLE org_directory_sources`,
  // The switch table refuses row removal by trigger; the table itself goes with this slice.
  `DROP TABLE org_isolation_rules`,
  // Exactly this slice's functions, then the schema without CASCADE: an object this slice does not know about (in
  // `mo`, or depending on the tables above) makes the rollback fail instead of being dropped with it.
  `DROP FUNCTION mo.mo_oir_sources_guard(), mo.mo_di_sync_owner(uuid, text, text, text),
    mo.mo_di_source_reclaim(text, text, text), mo.mo_di_source_ensure(text, text, text, uuid, boolean),
    mo.mo_ods_history_kept(), mo.mo_ods_guard(), mo.mo_ods_insert_guard(),
    mo.mo_ods_admit(uuid, text, text, smallint, smallint), mo.mo_ods_note(text, text, text, text, uuid, text),
    mo.mo_oir_guard(), mo.mo_refuse_row_removal(), mo.mo_multi_org_latched(), mo.mo_rule_mode(text)`,
  `DROP SCHEMA mo`,
]

/** The `up` statements in order; tests run them one by one to interleave a second session at a chosen point. */
export const MO_A1A_UP_STATEMENTS: readonly string[] = UP

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of UP) await sql.raw(statement).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(DOWN_ALLOWED).execute(db)
  for (const statement of DOWN) await sql.raw(statement).execute(db)
}

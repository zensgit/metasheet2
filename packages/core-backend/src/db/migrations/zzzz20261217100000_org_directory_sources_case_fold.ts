import { sql, type Kysely } from 'kysely'

/**
 * MO-A1a repair (attack round 4, 2026-12-16): one directory source per organization and case-folded enterprise.
 *
 * ADR v5 I-02 / B.2: an enterprise is its provider and key without regard to case, and a source row is one organization's
 * relation to one enterprise. MO-A1a keyed the rows by the exact spelling of the connection (only the claim index was
 * case-folded), so a second spelling inside one organization became a second row with the next claim number. Four reds
 * followed: a case-only rewrite of a synced connection left two bound rows and the new one could never be bound again in
 * enforcing mode (corp_id and provider), two spellings of one enterprise passed every same-enterprise guard (sync owner,
 * run claim, switch guard, readiness), and a surviving organization kept claim 1 after the first claimer went away.
 *
 * This migration (the merged one is not edited):
 * - stores `org_directory_sources.provider` / `tenant_key` folded with lower() (CHECK `ods_key_folded`; the insert guard
 *   folds whatever a writer hands it), and the run pins (`directory_sync_runs.source_*`) the same way;
 * - hangs a connection on its source through two generated columns, `directory_integrations.source_provider` =
 *   lower(provider) and `source_tenant_key` = lower(corp_id): `di_source_fk` / `di_source_live_fk` are re-created on them.
 *   The connection keeps its own spelling; only the key it hangs under is folded;
 * - converges what exists: rows of one organization and folded enterprise are merged into the row with the lowest claim
 *   (earliest first sync kept, bound if any was bound), slots that collide after folding are renumbered in their old order,
 *   and an enterprise whose claim-0 row is gone has its claims renumbered from 0;
 * - compares case-folded in every same-enterprise check (sync owner, run claim, switch guard; readiness in TypeScript);
 * - hands claim 0 to the earliest remaining claimer when the holder's row is deleted (`ods_claim_handover`), and the
 *   switch guard refuses any row whose claim is not 0 — the only claim enforcing mode admits.
 *
 * Fence (B.0): `public.mo_di_triple_change`, `public.mo_dsr_pin_source` (its trigger also fires on UPDATE OF status) and
 * `public.mo_dsr_source_fixed` (a run's connection is fixed too) change (attack round 5), two generated columns are added and
 * the two connection foreign keys move to them; src/admin/authorization-operation-fence.ts pins this shape next to the
 * MO-A1a one. Every new function lives in schema `mo`.
 */

const FOLD_LOCK = `LOCK TABLE directory_integrations, directory_accounts, directory_sync_runs, org_directory_sources
  IN SHARE ROW EXCLUSIVE MODE`

// Every source row with the row its organization keeps for the folded enterprise (`keep_id`) and the group size.
const GROUPS = `SELECT o.*, first_value(o.id) OVER w AS keep_id, count(*) OVER w AS n
  FROM org_directory_sources o
WINDOW w AS (PARTITION BY o.org_id, lower(o.provider), lower(o.tenant_key) ORDER BY o.tenant_claim, o.id
             ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)`

// Merge, fold and renumber with the row triggers and the two numbering indexes out of the way (the migration holds the
// tables; the indexes come back with the same definitions, so a duplicate left behind fails the migration).
const CONVERGE: readonly string[] = [
  `ALTER TABLE directory_integrations DROP CONSTRAINT di_source_live_fk, DROP CONSTRAINT di_source_fk`,
  `ALTER TABLE directory_sync_runs DROP CONSTRAINT dsr_source_live_fk`,
  `ALTER TABLE directory_integrations
    ADD COLUMN source_provider text GENERATED ALWAYS AS (lower(provider)) STORED,
    ADD COLUMN source_tenant_key text GENERATED ALWAYS AS (lower(corp_id)) STORED`,
  `ALTER TABLE org_directory_sources DISABLE TRIGGER USER`,
  `DROP INDEX ods_tenant_claim`,
  `DROP INDEX ods_one_slot`,

  // 1. One row per organization and folded enterprise: the row with the lowest claim (this organization's earliest
  //    claim; claims are unique per folded enterprise, so the order is total) stays and takes over what the others held.
  `UPDATE org_directory_sources s
      SET first_synced_at = m.first_synced_at, state = m.state, slot = m.slot, claim_seq = m.claim_seq,
          created_at = m.created_at, revision = s.revision + 1, updated_by = 'migration:case-fold', updated_at = now()
     FROM (SELECT g.keep_id,
                  min(g.first_synced_at) AS first_synced_at,
                  CASE WHEN bool_or(g.state = 'bound') THEN 'bound' ELSE 'unbound' END AS state,
                  CASE WHEN bool_or(g.state = 'bound') THEN min(g.slot) FILTER (WHERE g.state = 'bound') END AS slot,
                  max(g.claim_seq) AS claim_seq, min(g.created_at) AS created_at
             FROM (${GROUPS}) g
            WHERE g.n > 1 GROUP BY g.keep_id) m
    WHERE s.id = m.keep_id`,
  `DELETE FROM org_directory_sources s USING (${GROUPS}) g WHERE s.id = g.id AND g.id <> g.keep_id`,

  // 2. Fold the keys. A local anchor is always bound (ods_local_bound); one that only now spells 'local' takes slot 0
  //    and is renumbered below with the rest of its organization.
  `UPDATE org_directory_sources
      SET provider = lower(provider), tenant_key = lower(tenant_key),
          state = CASE WHEN lower(provider) = 'local' THEN 'bound' ELSE state END,
          slot = CASE WHEN lower(provider) = 'local' AND state = 'unbound' THEN 0 ELSE slot END,
          revision = revision + 1, updated_by = 'migration:case-fold', updated_at = now()
    WHERE provider <> lower(provider) OR tenant_key <> lower(tenant_key)`,

  // 3. Slots of one organization and provider that now collide: renumber them from 0 in their old order (equal slots:
  //    the earlier source first, then the enterprise key — never the random id, so the result does not depend on chance).
  `UPDATE org_directory_sources s SET slot = r.slot, revision = s.revision + 1, updated_by = 'migration:case-fold', updated_at = now()
     FROM (SELECT id, (row_number() OVER (PARTITION BY org_id, provider ORDER BY slot, created_at, tenant_key COLLATE "C", id) - 1)::smallint AS slot
             FROM org_directory_sources
            WHERE state = 'bound' AND (org_id, provider) IN (
                  SELECT org_id, provider FROM org_directory_sources WHERE state = 'bound'
                   GROUP BY org_id, provider HAVING count(*) <> count(DISTINCT slot))) r
    WHERE s.id = r.id AND s.slot IS DISTINCT FROM r.slot`,

  // 4. An enterprise whose claim-0 row is gone: renumber its claims from 0 in their old order.
  `UPDATE org_directory_sources s SET tenant_claim = r.claim, revision = s.revision + 1, updated_by = 'migration:case-fold', updated_at = now()
     FROM (SELECT id, (row_number() OVER (PARTITION BY provider, tenant_key ORDER BY tenant_claim, id) - 1)::smallint AS claim
             FROM org_directory_sources
            WHERE (provider, tenant_key) IN (
                  SELECT provider, tenant_key FROM org_directory_sources GROUP BY provider, tenant_key HAVING min(tenant_claim) > 0)) r
    WHERE s.id = r.id`,

  `CREATE UNIQUE INDEX ods_tenant_claim ON org_directory_sources (lower(provider), lower(tenant_key), tenant_claim)`,
  `CREATE UNIQUE INDEX ods_one_slot ON org_directory_sources (org_id, provider, slot) WHERE slot IS NOT NULL`,
  `ALTER TABLE org_directory_sources ADD CONSTRAINT ods_key_folded CHECK (provider = lower(provider) AND tenant_key = lower(tenant_key))`,
  `ALTER TABLE org_directory_sources ENABLE TRIGGER USER`,

  // 5. Run pins follow their source (the pin is otherwise fixed, dsr_source_fixed).
  `ALTER TABLE directory_sync_runs DISABLE TRIGGER dsr_source_fixed`,
  `UPDATE directory_sync_runs SET source_provider = lower(source_provider), source_tenant_key = lower(source_tenant_key)
    WHERE source_provider <> lower(source_provider) OR source_tenant_key <> lower(source_tenant_key)`,
  `ALTER TABLE directory_sync_runs ENABLE TRIGGER dsr_source_fixed`,

  `ALTER TABLE directory_integrations
    ADD CONSTRAINT di_source_fk FOREIGN KEY (org_id, source_provider, source_tenant_key)
      REFERENCES org_directory_sources (org_id, provider, tenant_key) ON UPDATE NO ACTION ON DELETE NO ACTION,
    ADD CONSTRAINT di_source_live_fk FOREIGN KEY (org_id, source_provider, source_tenant_key, source_live)
      REFERENCES org_directory_sources (org_id, provider, tenant_key, accepts_live) ON UPDATE NO ACTION ON DELETE NO ACTION`,
  `ALTER TABLE directory_sync_runs
    ADD CONSTRAINT dsr_source_live_fk FOREIGN KEY (source_org_id, source_provider, source_tenant_key, source_run_live)
      REFERENCES org_directory_sources (org_id, provider, tenant_key, accepts_live) ON UPDATE NO ACTION ON DELETE NO ACTION`,
]

// The functions this migration replaces. Each `mo` function folds its inputs itself, so its callers (the trigger
// functions on the fenced tables) can keep handing it the connection's own spelling.
const FUNCTIONS: readonly string[] = [
  // Notes name the source the rule is about, folded like the source.
  `CREATE OR REPLACE FUNCTION mo.mo_ods_note(p_rule text, p_org text, p_provider text, p_tenant text, p_integration uuid, p_detail text)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.org_directory_source_shadow_log (rule, org_id, provider, tenant_key, integration_id, detail)
  VALUES (p_rule, p_org, lower(p_provider), lower(p_tenant), p_integration, p_detail) $$`,

  // Whoever writes a source row, it is stored folded (ods_key_folded backs this up).
  `CREATE OR REPLACE FUNCTION mo.mo_ods_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  NEW.provider := lower(NEW.provider);
  NEW.tenant_key := lower(NEW.tenant_key);
  -- Any whitespace, not only spaces (btrim): a tab or a newline is no enterprise key either (attack round 5).
  IF NEW.tenant_key ~ '^[[:space:]]*$' THEN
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

  // One row per organization and folded enterprise: a second spelling finds the row its organization already holds.
  // A row inserted here is the organization's first for the enterprise, so a claim above 0 always means another
  // organization claimed it earlier (ods_tenant_one_org).
  `CREATE OR REPLACE FUNCTION mo.mo_di_source_ensure(p_org text, p_provider text, p_tenant text, p_integration uuid, p_rewrite boolean DEFAULT false)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_provider text := lower(p_provider); v_tenant text := lower(p_tenant); v_slot smallint; v_claim smallint; v_try int := 0;
BEGIN
  -- A locking read, not EXISTS: a concurrent reclaim of this very source is waited for, and once it commits the
  -- row is gone and a new one is created here, so the caller's foreign key never meets a row deleted under it.
  PERFORM 1 FROM public.org_directory_sources
    WHERE org_id = p_org AND provider = v_provider AND tenant_key = v_tenant FOR KEY SHARE;
  IF FOUND THEN
    RETURN;
  END IF;
  IF mo.mo_rule_mode('directory_sources') = 'enforcing' THEN
    INSERT INTO public.org_directory_sources (org_id, provider, tenant_key, state, slot, tenant_claim, created_by, updated_by)
    VALUES (p_org, v_provider, v_tenant, 'bound', 0, 0, 'system:auto', 'system:auto')
    ON CONFLICT ON CONSTRAINT ods_triple DO NOTHING;
    RETURN;
  END IF;
  LOOP
    v_try := v_try + 1;
    -- Hold the enterprise's other claims while numbering (attack round 5): a reclaim of the holder in flight is waited
    -- for, so this claim is not numbered behind a holder that is about to go (its hand-over would not see this row),
    -- and a reclaim that comes after waits for this insert and then hands claim 0 to it.
    PERFORM 1 FROM public.org_directory_sources WHERE provider = v_provider AND tenant_key = v_tenant FOR SHARE;
    SELECT COALESCE(MAX(slot) + 1, 0) INTO v_slot FROM public.org_directory_sources
     WHERE org_id = p_org AND provider = v_provider;
    SELECT COALESCE(MAX(tenant_claim) + 1, 0) INTO v_claim FROM public.org_directory_sources
     WHERE provider = v_provider AND tenant_key = v_tenant;
    BEGIN
      INSERT INTO public.org_directory_sources (org_id, provider, tenant_key, state, slot, tenant_claim, created_by, updated_by)
      VALUES (p_org, v_provider, v_tenant, 'bound', v_slot, v_claim, 'system:auto', 'system:auto');
      EXIT;
    EXCEPTION WHEN unique_violation THEN
      IF EXISTS (SELECT 1 FROM public.org_directory_sources
                  WHERE org_id = p_org AND provider = v_provider AND tenant_key = v_tenant) THEN
        RETURN;
      END IF;
      IF v_try >= 5 THEN RAISE; END IF;
    END;
  END LOOP;
  IF v_slot > 0 AND (NOT p_rewrite OR EXISTS (SELECT 1 FROM public.org_directory_sources
       WHERE org_id = p_org AND provider = v_provider AND slot IS NOT NULL AND tenant_key <> v_tenant)) THEN
    PERFORM mo.mo_ods_note('ods_one_live_source', p_org, v_provider, v_tenant, p_integration, 'slot ' || v_slot);
  END IF;
  IF v_claim > 0 THEN
    PERFORM mo.mo_ods_note('ods_tenant_one_org', p_org, v_provider, v_tenant, p_integration, 'claim ' || v_claim);
  END IF;
END $$`,

  `CREATE OR REPLACE FUNCTION mo.mo_di_source_reclaim(p_org text, p_provider text, p_tenant text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_provider text := lower(p_provider); v_tenant text := lower(p_tenant);
BEGIN
  DELETE FROM public.org_directory_sources s
   WHERE s.org_id = p_org AND s.provider = v_provider AND s.tenant_key = v_tenant
     AND s.state = 'bound' AND s.first_synced_at IS NULL AND s.provider <> 'local'
     AND NOT EXISTS (SELECT 1 FROM public.directory_integrations i
                      WHERE i.org_id = p_org AND lower(i.provider) = v_provider AND lower(i.corp_id) = v_tenant)
     AND NOT EXISTS (SELECT 1 FROM public.directory_sync_runs r
                      WHERE r.source_org_id = p_org AND r.source_provider = v_provider
                        AND r.source_tenant_key = v_tenant AND r.source_run_live);
EXCEPTION WHEN foreign_key_violation THEN
  -- A connection of the same source committed while this delete waited on its lock: the source is in use again
  -- and stays. Reclaiming is housekeeping; it never fails the delete that triggered it.
  NULL;
END $$`,

  `CREATE OR REPLACE FUNCTION mo.mo_di_sync_owner(p_id uuid, p_org text, p_provider text, p_tenant text) RETURNS void LANGUAGE plpgsql AS $$
DECLARE v_provider text := lower(p_provider); v_tenant text := lower(p_tenant);
BEGIN
  UPDATE public.org_directory_sources SET claim_seq = claim_seq + 1
   WHERE org_id = p_org AND provider = v_provider AND tenant_key = v_tenant;
  IF EXISTS (SELECT 1 FROM public.directory_integrations j
              WHERE j.org_id = p_org AND lower(j.provider) = v_provider AND lower(j.corp_id) = v_tenant AND j.id <> p_id
                AND (j.sync_enabled OR EXISTS (SELECT 1 FROM public.directory_accounts a WHERE a.integration_id = j.id))) THEN
    IF mo.mo_rule_mode('directory_sources') = 'enforcing' THEN
      RAISE EXCEPTION 'another connection of this enterprise already syncs or owns its accounts'
        USING ERRCODE = '23505', CONSTRAINT = 'di_one_sync_connection';
    END IF;
    PERFORM mo.mo_ods_note('di_one_sync_connection', p_org, v_provider, v_tenant, p_id, 'sync enabled');
  END IF;
END $$`,

  // shadow -> enforcing only with a clean readiness report. Enforcing mode admits a bound source with claim 0 only, so
  // any row with another claim blocks: an enterprise another organization claimed earlier, or (never left behind by
  // ods_claim_handover) a claim whose holder is gone.
  `CREATE OR REPLACE FUNCTION mo.mo_oir_sources_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NOT (OLD.mode = 'shadow' AND NEW.mode = 'enforcing') THEN RETURN NEW; END IF;
  IF EXISTS (SELECT 1 FROM public.org_directory_sources WHERE tenant_claim <> 0) THEN
    RAISE EXCEPTION 'an enterprise is bound in more than one organization'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_sources_tenant_conflict';
  END IF;
  IF EXISTS (SELECT 1 FROM public.org_directory_sources WHERE tenant_key ~ '^[[:space:]]*$') THEN
    RAISE EXCEPTION 'a directory source has an empty enterprise key'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_sources_empty_key';
  END IF;
  IF EXISTS (SELECT 1 FROM public.directory_integrations WHERE sync_enabled
              GROUP BY org_id, lower(provider), lower(corp_id) HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'an enterprise has more than one sync-enabled connection'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_sources_sync_split';
  END IF;
  IF EXISTS (SELECT 1 FROM public.directory_integrations j
              WHERE EXISTS (SELECT 1 FROM public.directory_accounts a WHERE a.integration_id = j.id)
                AND EXISTS (SELECT 1 FROM public.directory_integrations k
                             WHERE k.org_id = j.org_id AND lower(k.provider) = lower(j.provider)
                               AND lower(k.corp_id) = lower(j.corp_id) AND k.id <> j.id
                               AND (k.sync_enabled
                                    OR EXISTS (SELECT 1 FROM public.directory_accounts b WHERE b.integration_id = k.id)))) THEN
    RAISE EXCEPTION 'the accounts of an enterprise are not all owned by its one sync connection'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_sources_owner_split';
  END IF;
  RETURN NEW;
END $$`,

  // When the holder's row goes (an unsynced source reclaimed with its last connection), the earliest remaining claimer
  // becomes the holder: claim numbers only say who came first, and a claim above 0 with nobody before it could never be
  // bound in enforcing mode. Concurrent deletes are retried on a fresh snapshot; a concurrent hand-over wins the index.
  `CREATE FUNCTION mo.mo_ods_claim_handover() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v_id uuid; v_try int := 0;
BEGIN
  IF OLD.tenant_claim <> 0 THEN RETURN NULL; END IF;
  LOOP
    v_try := v_try + 1;
    IF EXISTS (SELECT 1 FROM public.org_directory_sources
                WHERE provider = OLD.provider AND tenant_key = OLD.tenant_key AND tenant_claim = 0) THEN
      RETURN NULL;
    END IF;
    SELECT id INTO v_id FROM public.org_directory_sources
     WHERE provider = OLD.provider AND tenant_key = OLD.tenant_key ORDER BY tenant_claim, id LIMIT 1;
    IF NOT FOUND THEN RETURN NULL; END IF;
    BEGIN
      UPDATE public.org_directory_sources SET tenant_claim = 0, updated_by = 'system:claim-handover'
       WHERE id = v_id AND tenant_claim <> 0;
      IF FOUND THEN RETURN NULL; END IF;
    EXCEPTION WHEN unique_violation THEN
      RETURN NULL;
    END;
    IF v_try >= 5 THEN RETURN NULL; END IF;
  END LOOP;
END $$`,
  `CREATE TRIGGER ods_claim_handover AFTER DELETE ON org_directory_sources
    FOR EACH ROW EXECUTE FUNCTION mo.mo_ods_claim_handover()`,

  // Fenced (B.0): a rewrite that changes only the case of the provider or the key stays on the same source, so it is
  // neither reclaimed nor noted, and enforcing mode does not refuse it.
  `CREATE OR REPLACE FUNCTION public.mo_di_triple_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.org_id IS NOT DISTINCT FROM OLD.org_id AND lower(NEW.provider) IS NOT DISTINCT FROM lower(OLD.provider)
     AND lower(NEW.corp_id) IS NOT DISTINCT FROM lower(OLD.corp_id) THEN
    RETURN NULL;
  END IF;
  IF mo.mo_rule_mode('directory_sources') = 'enforcing' THEN
    RAISE EXCEPTION 'directory integration source triple is immutable'
      USING ERRCODE = '23514', CONSTRAINT = 'di_triple_immutable';
  END IF;
  -- Reclaim the old source first, so a repaired connection takes the slot it frees instead of the next one.
  PERFORM mo.mo_di_source_reclaim(OLD.org_id, OLD.provider, OLD.corp_id);
  PERFORM mo.mo_di_source_ensure(NEW.org_id, NEW.provider, NEW.corp_id, NEW.id, true);
  PERFORM mo.mo_ods_note('di_triple_immutable', NEW.org_id, NEW.provider, NEW.corp_id, NEW.id, 'rewritten in place');
  IF NEW.sync_enabled THEN
    PERFORM mo.mo_di_sync_owner(NEW.id, NEW.org_id, NEW.provider, NEW.corp_id);
  END IF;
  RETURN NULL;
END $$`,

  // Fenced (B.0), attack round 5 (FIX-A1A-5): a run's connection is as fixed as its pin. MO-A1a fixed only the pinned
  // triple, so `UPDATE directory_sync_runs SET integration_id = …` could move a running run to another organization's
  // connection (its pin still saying the first one) or to a connection of the enterprise that may not sync.
  `CREATE OR REPLACE FUNCTION public.mo_dsr_source_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.integration_id IS DISTINCT FROM OLD.integration_id
     OR NEW.source_org_id IS DISTINCT FROM OLD.source_org_id OR NEW.source_provider IS DISTINCT FROM OLD.source_provider
     OR NEW.source_tenant_key IS DISTINCT FROM OLD.source_tenant_key THEN
    RAISE EXCEPTION 'the source of a sync run is fixed' USING ERRCODE = '23514', CONSTRAINT = 'dsr_source_fixed';
  END IF;
  RETURN NEW;
END $$`,

  // Fenced (B.0): the pin is the folded source key, and every connection spelling that enterprise is "another
  // connection of the enterprise". Attack round 5: a run that becomes running by UPDATE is claimed then as well (the
  // trigger now also fires on UPDATE OF status; the pin itself stays fixed, dsr_source_fixed), and another connection
  // that is the enterprise's sync connection (sync_enabled) holds the run like one that owns accounts or is running.
  `CREATE OR REPLACE FUNCTION public.mo_dsr_pin_source() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v record;
BEGIN
  IF TG_OP = 'UPDATE' AND (NEW.status IS DISTINCT FROM 'running' OR OLD.status IS NOT DISTINCT FROM 'running') THEN
    RETURN NEW;
  END IF;
  SELECT i.org_id, lower(i.provider) AS provider, lower(i.corp_id) AS corp_id INTO v
    FROM public.directory_integrations i WHERE i.id = NEW.integration_id FOR SHARE;
  IF NOT FOUND THEN RETURN NEW; END IF;
  IF TG_OP = 'INSERT' THEN
    NEW.source_org_id := v.org_id;
    NEW.source_provider := v.provider;
    NEW.source_tenant_key := v.corp_id;
  END IF;
  IF NEW.status IS DISTINCT FROM 'running' THEN RETURN NEW; END IF;
  UPDATE public.org_directory_sources SET claim_seq = claim_seq + 1
   WHERE org_id = v.org_id AND provider = v.provider AND tenant_key = v.corp_id;
  IF EXISTS (SELECT 1 FROM public.directory_integrations j
              WHERE j.org_id = v.org_id AND lower(j.provider) = v.provider AND lower(j.corp_id) = v.corp_id
                AND j.id <> NEW.integration_id
                AND (j.sync_enabled
                     OR EXISTS (SELECT 1 FROM public.directory_accounts a WHERE a.integration_id = j.id)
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
  `DROP TRIGGER dsr_pin_source ON directory_sync_runs`,
  `CREATE TRIGGER dsr_pin_source BEFORE INSERT OR UPDATE OF status ON directory_sync_runs
    FOR EACH ROW EXECUTE FUNCTION public.mo_dsr_pin_source()`,
]

const UP: readonly string[] = [FOLD_LOCK, ...CONVERGE, ...FUNCTIONS]

// `down` restores MO-A1a's exact-spelling keys, and like every down of this plan it runs only from a pure shadow state:
// - refused first once multi-organization data is latched (ADR v5 B.0 rule 1, I-23);
// - refused while `directory_sources` is not `shadow` (B.2's down): the merged functions compare exact spellings, so
//   putting them back under enforcing would reopen what this repair closed;
// - refused while a connection spells its enterprise in other than lower case: sources and run pins stay folded (MO-A1a
//   accepts folded rows), so that connection's exact-spelling foreign key would have no source. Such a database rolls
//   forward instead.
// Unbound sources need no refusal here (MO-A1a's own down has it): this down keeps every source row and its decision.
const DOWN_ALLOWED = `DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM org_isolation_rules WHERE rule = 'multi_org_data' AND mode = 'latched') THEN
    RAISE EXCEPTION 'MO-A1a case-fold down refused: multi-organization data is latched' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM org_isolation_rules WHERE rule = 'directory_sources' AND mode <> 'shadow') THEN
    RAISE EXCEPTION 'MO-A1a case-fold down refused: directory sources are not in shadow mode' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM directory_integrations WHERE provider <> lower(provider) OR corp_id <> lower(corp_id)) THEN
    RAISE EXCEPTION 'MO-A1a case-fold down refused: a connection spells its enterprise in other than lower case'
      USING ERRCODE = '55000';
  END IF;
END $$`

// MO-A1a's own text of the nine functions `up` replaces, as CREATE OR REPLACE: `down` restores them byte for byte (the
// fence then sees the merged shape again). Written out, not derived, so the migration judges can read every body;
// tests/unit/org-directory-sources-case-fold.test.ts holds them equal to MO_A1A_UP_STATEMENTS.
export const MO_A1A_RESTORED_FUNCTIONS: readonly string[] = [
  `CREATE OR REPLACE FUNCTION mo.mo_ods_note(p_rule text, p_org text, p_provider text, p_tenant text, p_integration uuid, p_detail text)
RETURNS void LANGUAGE sql AS $$
  INSERT INTO public.org_directory_source_shadow_log (rule, org_id, provider, tenant_key, integration_id, detail)
  VALUES (p_rule, p_org, p_provider, p_tenant, p_integration, p_detail) $$`,
  `CREATE OR REPLACE FUNCTION mo.mo_ods_insert_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
  `CREATE OR REPLACE FUNCTION mo.mo_di_source_ensure(p_org text, p_provider text, p_tenant text, p_integration uuid, p_rewrite boolean DEFAULT false)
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
  `CREATE OR REPLACE FUNCTION mo.mo_di_source_reclaim(p_org text, p_provider text, p_tenant text) RETURNS void LANGUAGE plpgsql AS $$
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
  `CREATE OR REPLACE FUNCTION mo.mo_di_sync_owner(p_id uuid, p_org text, p_provider text, p_tenant text) RETURNS void LANGUAGE plpgsql AS $$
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
  `CREATE OR REPLACE FUNCTION mo.mo_oir_sources_guard() RETURNS trigger LANGUAGE plpgsql AS $$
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
  `CREATE OR REPLACE FUNCTION public.mo_di_triple_change() RETURNS trigger LANGUAGE plpgsql AS $$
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
  `CREATE OR REPLACE FUNCTION public.mo_dsr_pin_source() RETURNS trigger LANGUAGE plpgsql AS $$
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
  `CREATE OR REPLACE FUNCTION public.mo_dsr_source_fixed() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.source_org_id IS DISTINCT FROM OLD.source_org_id OR NEW.source_provider IS DISTINCT FROM OLD.source_provider
     OR NEW.source_tenant_key IS DISTINCT FROM OLD.source_tenant_key THEN
    RAISE EXCEPTION 'the source of a sync run is fixed' USING ERRCODE = '23514', CONSTRAINT = 'dsr_source_fixed';
  END IF;
  RETURN NEW;
END $$`,
]

const DOWN: readonly string[] = [
  FOLD_LOCK,
  DOWN_ALLOWED,
  `DROP TRIGGER ods_claim_handover ON org_directory_sources`,
  `DROP FUNCTION mo.mo_ods_claim_handover()`,
  `ALTER TABLE org_directory_sources DROP CONSTRAINT ods_key_folded`,
  `ALTER TABLE directory_integrations DROP CONSTRAINT di_source_live_fk, DROP CONSTRAINT di_source_fk`,
  `ALTER TABLE directory_integrations DROP COLUMN source_tenant_key, DROP COLUMN source_provider`,
  `ALTER TABLE directory_integrations
    ADD CONSTRAINT di_source_fk FOREIGN KEY (org_id, provider, corp_id)
      REFERENCES org_directory_sources (org_id, provider, tenant_key) ON UPDATE NO ACTION ON DELETE NO ACTION,
    ADD CONSTRAINT di_source_live_fk FOREIGN KEY (org_id, provider, corp_id, source_live)
      REFERENCES org_directory_sources (org_id, provider, tenant_key, accepts_live) ON UPDATE NO ACTION ON DELETE NO ACTION`,
  ...MO_A1A_RESTORED_FUNCTIONS,
  `DROP TRIGGER dsr_pin_source ON directory_sync_runs`,
  `CREATE TRIGGER dsr_pin_source BEFORE INSERT ON directory_sync_runs
    FOR EACH ROW EXECUTE FUNCTION public.mo_dsr_pin_source()`,
]

/** The `up` statements in order (tests replay them). */
export const MO_A1A_CASE_FOLD_UP_STATEMENTS: readonly string[] = UP

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of UP) await sql.raw(statement).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  for (const statement of DOWN) await sql.raw(statement).execute(db)
}

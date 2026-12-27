import { sql, type Kysely } from 'kysely'

/**
 * MO-A3a (ADR v5 B.1, the home organization): in the minimum set a non-platform user is an active member of one
 * organization.
 *
 * - `user_home_org`, backfilled: the one active membership, or (no active one) the one membership. A user active in
 *   several organizations gets none and is counted. A pending account has no membership and gets no row here: its home
 *   is decided when it is activated.
 * - `uo_20_home` on `user_orgs`: a first membership sets the home; once `single_home` is `enforcing`, an active
 *   membership outside it is refused (`uo_home_elsewhere`), on insert, on reactivation and on a move. It runs after
 *   `uo_10_org_register`, so the organization is registered, and after the subject authorization version bump
 *   (`trg_user_orgs_zz_authz_subject_version` sorts before `uo_…`), so writers of one user are serialized.
 * - `uo_05_subject` (appendix X.8 E2): the user of a membership row never changes.
 * - Once enforced, a user with no home who already holds something (`mo_user_brings_grants`) takes neither a first
 *   membership nor a home: what they hold came from somewhere the database no longer knows. Only a user created in
 *   the same transaction is not such a case (the grants are being given with this membership). A pending account is
 *   no exception: directory links can be removed and added, so they do not say where a grant came from. The sync
 *   gives such an account nothing to carry while the rule is enforced.
 * - Before grants are read for a home move, removal or first assignment, the grant tables whose writers do not
 *   serialize on the user's rows are locked in SHARE mode (`mo_hold_grant_writers`): a grant in flight is waited for.
 * - `uho_guard`: in `shadow` a home may be corrected freely. Once enforced it moves only with no active membership
 *   and nothing granted, and is not removed while anything is granted (E2: deleting every membership and the home,
 *   then joining elsewhere, would carry the grants along). `mo_user_holds_grants` reads every per-user authorization
 *   input (user_roles except the global platform administrator role and the attendance self-service role every
 *   account is given at sign-in, user_permissions, the legacy
 *   `users.permissions` list, enabled namespace admissions, the three delegated-scope tables, member-group
 *   membership, and the grants addressed to the user on a sheet, record, view, history audit or e-learning
 *   administration). Not read: ownership of rows (a base, a form, a webhook) and field permissions, which narrow.
 *   `uho_org_open` (MO-A2a's shared `mo_org_open`): no home in a closed organization.
 * - `oir_home_guard`: `shadow -> enforcing` is refused while anyone is active in two organizations or active outside
 *   their home; `multi` is reached only from `enforcing` and with `grant_scope = per_org` (E2: installed here, not
 *   with MO-G2a).
 * - `directory_home_org_reviews`: the members a directory sync skipped because their home is elsewhere, one row per
 *   connection and account, rewritten by each run, and dropped with a discarded directory source. No foreign keys to
 *   the directory tables on purpose: they are fenced (authorization operation fence) and a referential trigger on
 *   them would be a fence addition. Its organization is registered, open and, once isolation is enforced, fixed.
 *
 * With the switch in `shadow` nothing that succeeds today is refused.
 */

const UP_BEFORE_GRANTS: readonly string[] = [
  `CREATE TABLE user_home_org (
    user_id   text PRIMARY KEY,
    org_id    text NOT NULL,
    set_by    text NOT NULL,
    set_at    timestamptz NOT NULL DEFAULT now(),
    revision  bigint NOT NULL DEFAULT 1,
    CONSTRAINT user_home_org_org_fk FOREIGN KEY (org_id) REFERENCES orgs (org_id)
  )`,
  // Held still until the trigger below exists: a membership an older image writes meanwhile waits, then meets it.
  `LOCK TABLE user_orgs IN SHARE ROW EXCLUSIVE MODE`,
  `INSERT INTO user_home_org (user_id, org_id, set_by)
   SELECT user_id, min(org_id), 'migration:backfill' FROM user_orgs
    WHERE is_active GROUP BY user_id HAVING count(*) = 1`,
  `INSERT INTO user_home_org (user_id, org_id, set_by)
   SELECT u.user_id, min(u.org_id), 'migration:backfill' FROM user_orgs u
    WHERE NOT EXISTS (SELECT 1 FROM user_orgs a WHERE a.user_id = u.user_id AND a.is_active)
    GROUP BY u.user_id HAVING count(*) = 1
   ON CONFLICT (user_id) DO NOTHING`,

  // A closed organization is refused by MO-A2a's triggers (registration and reactivation), not repeated here.
  `CREATE FUNCTION mo.mo_uo_subject() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'the user of a membership row cannot change'
    USING ERRCODE = '23514', CONSTRAINT = 'uo_subject_immutable';
END $$`,
  `CREATE TRIGGER uo_05_subject BEFORE UPDATE OF user_id ON user_orgs
    FOR EACH ROW WHEN (NEW.user_id IS DISTINCT FROM OLD.user_id) EXECUTE FUNCTION mo.mo_uo_subject()`,

  `CREATE FUNCTION mo.mo_uo_home() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE v text;
BEGIN
  -- a row without its ids is left to the table's own NOT NULL checks
  IF NOT NEW.is_active OR NEW.org_id IS NULL OR NEW.user_id IS NULL THEN RETURN NEW; END IF;
  IF TG_OP = 'UPDATE' AND OLD.is_active AND NEW.org_id IS NOT DISTINCT FROM OLD.org_id THEN RETURN NEW; END IF;
  SELECT org_id INTO v FROM public.user_home_org WHERE user_id = NEW.user_id FOR SHARE;
  IF v IS NULL AND NOT EXISTS (SELECT 1 FROM public.user_orgs o
                                WHERE o.user_id = NEW.user_id AND o.is_active AND o.org_id <> NEW.org_id) THEN
    IF mo.mo_rule_mode('single_home') = 'enforcing' THEN
      PERFORM mo.mo_hold_grant_writers(NEW.user_id);
      IF mo.mo_user_brings_grants(NEW.user_id) THEN
        RAISE EXCEPTION 'the user holds grants and has no home organization'
          USING ERRCODE = '23505', CONSTRAINT = 'uo_home_elsewhere';
      END IF;
    END IF;
    INSERT INTO public.user_home_org (user_id, org_id, set_by)
    VALUES (NEW.user_id, NEW.org_id, 'system:first-membership')
    ON CONFLICT (user_id) DO NOTHING;
    SELECT org_id INTO v FROM public.user_home_org WHERE user_id = NEW.user_id FOR SHARE;
  END IF;
  IF v IS DISTINCT FROM NEW.org_id THEN
    IF mo.mo_rule_mode('single_home') = 'enforcing' THEN
      RAISE EXCEPTION 'the user belongs to another organization'
        USING ERRCODE = '23505', CONSTRAINT = 'uo_home_elsewhere';
    END IF;
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER uo_20_home BEFORE INSERT OR UPDATE OF is_active, org_id ON user_orgs
    FOR EACH ROW EXECUTE FUNCTION mo.mo_uo_home()`,

]

const UP_AFTER_GRANTS: readonly string[] = [
  `CREATE FUNCTION mo.mo_uho_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM public.user_orgs WHERE user_id = OLD.user_id) THEN
      RAISE EXCEPTION 'a home organization is kept while the user has memberships'
        USING ERRCODE = '23514', CONSTRAINT = 'uho_kept';
    END IF;
    IF mo.mo_rule_mode('single_home') = 'enforcing' THEN
      PERFORM mo.mo_hold_grant_writers(OLD.user_id);
      IF mo.mo_user_holds_grants(OLD.user_id) THEN
        RAISE EXCEPTION 'the user still holds grants given in this organization'
          USING ERRCODE = '23514', CONSTRAINT = 'uho_grants_remain';
      END IF;
    END IF;
    RETURN OLD;
  END IF;
  IF TG_OP = 'INSERT' THEN
    IF mo.mo_rule_mode('single_home') <> 'enforcing' THEN RETURN NEW; END IF;
    IF EXISTS (SELECT 1 FROM public.user_orgs WHERE user_id = NEW.user_id AND is_active AND org_id <> NEW.org_id) THEN
      RAISE EXCEPTION 'the user still has an active membership'
        USING ERRCODE = '23514', CONSTRAINT = 'uho_active_membership';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.user_orgs WHERE user_id = NEW.user_id AND is_active AND org_id = NEW.org_id) THEN
      PERFORM mo.mo_hold_grant_writers(NEW.user_id);
      IF mo.mo_user_brings_grants(NEW.user_id) THEN
        RAISE EXCEPTION 'the user holds grants and has no home organization'
          USING ERRCODE = '23514', CONSTRAINT = 'uho_grants_remain';
      END IF;
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.user_id IS DISTINCT FROM OLD.user_id THEN
    RAISE EXCEPTION 'home organization rows are per user' USING ERRCODE = '23514', CONSTRAINT = 'uho_user_immutable';
  END IF;
  IF NEW.org_id IS DISTINCT FROM OLD.org_id THEN
    NEW.revision := OLD.revision + 1;
    NEW.set_at := now();
    IF mo.mo_rule_mode('single_home') <> 'enforcing' THEN RETURN NEW; END IF;
    IF EXISTS (SELECT 1 FROM public.user_orgs WHERE user_id = OLD.user_id AND is_active) THEN
      RAISE EXCEPTION 'the user still has an active membership'
        USING ERRCODE = '23514', CONSTRAINT = 'uho_active_membership';
    END IF;
    PERFORM mo.mo_hold_grant_writers(OLD.user_id);
    IF mo.mo_user_holds_grants(OLD.user_id) THEN
      RAISE EXCEPTION 'the user still holds grants given in the old organization'
        USING ERRCODE = '23514', CONSTRAINT = 'uho_grants_remain';
    END IF;
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER uho_guard BEFORE INSERT OR UPDATE OR DELETE ON user_home_org
    FOR EACH ROW EXECUTE FUNCTION mo.mo_uho_guard()`,
  `CREATE FUNCTION mo.mo_uho_no_truncate() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF mo.mo_rule_mode('single_home') <> 'shadow' THEN
    RAISE EXCEPTION 'home organizations are not truncated once the rule is enforced'
      USING ERRCODE = '23514', CONSTRAINT = 'uho_kept';
  END IF;
  RETURN NULL;
END $$`,
  `CREATE TRIGGER uho_no_truncate BEFORE TRUNCATE ON user_home_org
    FOR EACH STATEMENT EXECUTE FUNCTION mo.mo_uho_no_truncate()`,
  `CREATE TRIGGER uho_org_open BEFORE INSERT OR UPDATE OF org_id ON user_home_org
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_open()`,

  `CREATE FUNCTION mo.mo_oir_home_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.mode = 'multi' AND OLD.mode <> 'multi' THEN
    IF OLD.mode <> 'enforcing' OR NOT EXISTS (SELECT 1 FROM public.org_isolation_rules
                                              WHERE rule = 'grant_scope' AND mode = 'per_org' FOR SHARE) THEN
      RAISE EXCEPTION 'multi-organization membership needs per-organization grants first'
        USING ERRCODE = '23514', CONSTRAINT = 'oir_home_multi_needs_per_org';
    END IF;
  END IF;
  IF NOT (OLD.mode = 'shadow' AND NEW.mode = 'enforcing') THEN RETURN NEW; END IF;
  IF EXISTS (SELECT 1 FROM public.user_orgs WHERE is_active GROUP BY user_id HAVING count(*) > 1) THEN
    RAISE EXCEPTION 'a user is an active member of more than one organization'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_home_dual_member';
  END IF;
  IF EXISTS (SELECT 1 FROM public.user_orgs o WHERE o.is_active
              AND NOT EXISTS (SELECT 1 FROM public.user_home_org h
                               WHERE h.user_id = o.user_id AND h.org_id = o.org_id)) THEN
    RAISE EXCEPTION 'an active membership is outside the user''s home organization'
      USING ERRCODE = '23514', CONSTRAINT = 'oir_home_mismatch';
  END IF;
  RETURN NEW;
END $$`,
  `CREATE TRIGGER oir_home_guard BEFORE UPDATE ON org_isolation_rules
    FOR EACH ROW WHEN (OLD.rule = 'single_home') EXECUTE FUNCTION mo.mo_oir_home_guard()`,

  `CREATE TABLE directory_home_org_reviews (
    integration_id uuid NOT NULL,
    account_id     uuid NOT NULL,
    user_id        text NOT NULL,
    org_id         text NOT NULL,
    last_run_id    uuid NOT NULL,
    seen_at        timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (integration_id, account_id),
    CONSTRAINT directory_home_org_reviews_org_fk FOREIGN KEY (org_id) REFERENCES orgs (org_id)
  )`,
  `CREATE TRIGGER dhor_org_open BEFORE INSERT OR UPDATE OF org_id ON directory_home_org_reviews
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_open()`,
  `CREATE TRIGGER dhor_org_immutable BEFORE UPDATE OF org_id ON directory_home_org_reviews
    FOR EACH ROW EXECUTE FUNCTION mo.mo_org_immutable()`,
  `CREATE INDEX directory_home_org_reviews_user ON directory_home_org_reviews (user_id)`,
]

// `down` only while the switch is in shadow and nobody has decided a home by hand: such a row cannot be derived again.
const DOWN_ALLOWED = `DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM org_isolation_rules WHERE rule = 'single_home' AND mode <> 'shadow') THEN
    RAISE EXCEPTION 'MO-A3a down refused: single_home has left shadow' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM org_isolation_rules WHERE rule = 'multi_org_data' AND mode <> 'absent') THEN
    RAISE EXCEPTION 'MO-A3a down refused: multi-organization data is latched' USING ERRCODE = '55000';
  END IF;
  IF EXISTS (SELECT 1 FROM user_home_org WHERE set_by NOT IN ('migration:backfill', 'system:first-membership')) THEN
    RAISE EXCEPTION 'MO-A3a down refused: an administrator has set home organizations' USING ERRCODE = '55000';
  END IF;
END $$`

const DOWN: readonly string[] = [
  `DROP TABLE directory_home_org_reviews`,
  `DROP TRIGGER oir_home_guard ON org_isolation_rules`,
  `DROP TRIGGER uo_05_subject ON user_orgs`,
  `DROP TRIGGER uo_20_home ON user_orgs`,
  `DROP TABLE user_home_org`,
  `DROP FUNCTION mo.mo_oir_home_guard(), mo.mo_uho_no_truncate(), mo.mo_uho_guard(), mo.mo_user_brings_grants(text),
    mo.mo_user_holds_grants(text), mo.mo_hold_grant_writers(text), mo.mo_uo_home(), mo.mo_uo_subject()`,
]

export async function up(db: Kysely<unknown>): Promise<void> {
  for (const statement of UP_BEFORE_GRANTS) await sql.raw(statement).execute(db)
  // Written out where it runs: it reads every per-user authorization input, so it is pinned as written
  // (tests/helpers/authorization-input-migration-rules.ts, AIS-PIN-MO-A3A-HOLDS-GRANTS). STABLE: PostgreSQL itself
  // refuses a data-modifying statement in it.
  // Grants whose writers do not serialize on the user's rows (the other inputs bump the user's authorization version
  // or write the user row, which the home command locks): their tables are held against writes until the transaction
  // ends, so a grant in flight commits first and is then read. Not for a user created in this transaction.
  await sql`CREATE FUNCTION mo.mo_hold_grant_writers(p_user text) RETURNS void LANGUAGE plpgsql AS $$
    BEGIN
      IF EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.created_at = transaction_timestamp()) THEN
        RETURN;
      END IF;
      LOCK TABLE public.spreadsheet_permissions, public.record_permissions, public.meta_view_permissions,
        public.meta_history_audit_grants, public.elearning_admin_scopes, public.delegated_role_admin_scopes,
        public.delegated_role_admin_member_groups, public.delegated_role_admin_activation IN SHARE MODE;
    END $$`.execute(db)
  await sql`CREATE FUNCTION mo.mo_user_holds_grants(p_user text) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT EXISTS (SELECT 1 FROM public.user_roles WHERE user_id = p_user AND role_id NOT IN ('admin', 'attendance_employee'))
        OR EXISTS (SELECT 1 FROM public.user_permissions WHERE user_id = p_user)
        OR EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user
                    AND COALESCE(to_jsonb(u.permissions), '[]'::jsonb) NOT IN ('[]'::jsonb, 'null'::jsonb))
        OR EXISTS (SELECT 1 FROM public.user_namespace_admissions WHERE user_id = p_user AND enabled)
        OR EXISTS (SELECT 1 FROM public.delegated_role_admin_scopes WHERE admin_user_id = p_user)
        OR EXISTS (SELECT 1 FROM public.delegated_role_admin_member_groups WHERE admin_user_id = p_user)
        OR EXISTS (SELECT 1 FROM public.delegated_role_admin_activation WHERE admin_user_id = p_user AND enabled)
        OR EXISTS (SELECT 1 FROM public.platform_member_group_members WHERE user_id = p_user)
        OR EXISTS (SELECT 1 FROM public.spreadsheet_permissions
                    WHERE user_id = p_user OR (subject_type = 'user' AND subject_id = p_user))
        OR EXISTS (SELECT 1 FROM public.record_permissions
                    WHERE subject_type = 'user' AND subject_id = p_user AND access_level <> 'none')
        OR EXISTS (SELECT 1 FROM public.meta_view_permissions WHERE subject_type = 'user' AND subject_id = p_user)
        OR EXISTS (SELECT 1 FROM public.meta_history_audit_grants
                    WHERE subject_type = 'user' AND subject_id = p_user AND revoked_at IS NULL)
        OR EXISTS (SELECT 1 FROM public.elearning_admin_scopes WHERE user_id = p_user AND revoked_at IS NULL)
    $$`.execute(db)
  await sql`CREATE FUNCTION mo.mo_user_brings_grants(p_user text) RETURNS boolean LANGUAGE sql STABLE AS $$
    SELECT mo.mo_user_holds_grants(p_user)
       AND NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = p_user AND u.created_at = transaction_timestamp())
    $$`.execute(db)
  for (const statement of UP_AFTER_GRANTS) await sql.raw(statement).execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql.raw(DOWN_ALLOWED).execute(db)
  for (const statement of DOWN) await sql.raw(statement).execute(db)
}

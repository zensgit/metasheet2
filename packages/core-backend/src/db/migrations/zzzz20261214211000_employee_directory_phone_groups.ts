import type { Kysely } from 'kysely'
import { sql } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  // Reuse the existing timestamp function so the public function catalog stays unchanged.
  // Only actual membership transitions in this organization invalidate prior role confirmations.
  await sql`ALTER TABLE user_orgs ADD COLUMN updated_at timestamptz`.execute(db)
  await sql`CREATE TRIGGER directory_phone_membership_change BEFORE UPDATE OF is_active ON user_orgs
    FOR EACH ROW WHEN (OLD.is_active IS DISTINCT FROM NEW.is_active)
    EXECUTE FUNCTION public.update_updated_at()`.execute(db)
  // Readers from before this migration know only default_level. Keep that value restrictive.
  await sql`ALTER TABLE directory_phone_policies
    ADD COLUMN group_rules jsonb NOT NULL DEFAULT '[]' CHECK (jsonb_typeof(group_rules) = 'array'),
    ADD COLUMN group_bindings jsonb NOT NULL DEFAULT '{}' CHECK (jsonb_typeof(group_bindings) = 'object'),
    ADD COLUMN group_default text CHECK (group_default IN ('hidden','masked','full')),
    ADD CONSTRAINT directory_phone_group_fallback CHECK (
      (group_rules='[]' AND group_default IS NULL) OR
      (group_rules<>'[]' AND group_default IS NOT NULL AND default_level='hidden')
    )`.execute(db)
  await sql`ALTER TABLE directory_phone_changes
    DROP CONSTRAINT directory_phone_changes_operation_check,
    ADD CONSTRAINT directory_phone_changes_operation_check
      CHECK (operation IN ('default','publish','withdraw','rule','groups'))`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Never silently restore a broader default. Require an explicit preview and removal first.
  await sql`DO $$ BEGIN
    LOCK TABLE directory_phone_policies IN ACCESS EXCLUSIVE MODE;
    IF EXISTS (SELECT 1 FROM directory_phone_policies WHERE group_rules <> '[]'::jsonb) THEN
      RAISE EXCEPTION 'DIRECTORY_PHONE_GROUPS_STILL_ACTIVE';
    END IF;
    ALTER TABLE directory_phone_policies DROP COLUMN group_rules, DROP COLUMN group_bindings, DROP COLUMN group_default;
  END $$`.execute(db)
  await sql`DROP TRIGGER directory_phone_membership_change ON user_orgs`.execute(db)
  await sql`ALTER TABLE user_orgs DROP COLUMN updated_at`.execute(db)
  // Preserve historical group edits while enforcing the previous constraint on new writes.
  await sql`ALTER TABLE directory_phone_changes
    DROP CONSTRAINT directory_phone_changes_operation_check,
    ADD CONSTRAINT directory_phone_changes_operation_check
      CHECK (operation IN ('default','publish','withdraw','rule')) NOT VALID`.execute(db)
}

import type { Kysely } from 'kysely'
import { sql } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  // A global authorization version also changes on no-op sync upserts and unrelated roles.
  // Rotate only when this organization actually changes the member's active status.
  await sql`ALTER TABLE user_orgs ADD COLUMN directory_phone_epoch bigint NOT NULL DEFAULT 0`.execute(db)
  await sql`CREATE FUNCTION bump_directory_phone_epoch() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      NEW.directory_phone_epoch := OLD.directory_phone_epoch + 1;
      RETURN NEW;
    END;
  $$`.execute(db)
  await sql`CREATE TRIGGER directory_phone_membership_change BEFORE UPDATE OF is_active ON user_orgs
    FOR EACH ROW WHEN (OLD.is_active IS DISTINCT FROM NEW.is_active)
    EXECUTE FUNCTION bump_directory_phone_epoch()`.execute(db)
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
  await sql`DROP FUNCTION bump_directory_phone_epoch()`.execute(db)
  await sql`ALTER TABLE user_orgs DROP COLUMN directory_phone_epoch`.execute(db)
  // Preserve historical group edits while enforcing the previous constraint on new writes.
  await sql`ALTER TABLE directory_phone_changes
    DROP CONSTRAINT directory_phone_changes_operation_check,
    ADD CONSTRAINT directory_phone_changes_operation_check
      CHECK (operation IN ('default','publish','withdraw','rule')) NOT VALID`.execute(db)
}

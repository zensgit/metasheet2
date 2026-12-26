import type { Kysely } from 'kysely'
import { sql } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE directory_member_contacts
    ADD COLUMN directory_phone varchar(16) CHECK (directory_phone ~ '^[+]?[0-9]{7,15}$'),
    ADD COLUMN phone_rule jsonb CHECK (jsonb_typeof(phone_rule) = 'object')`.execute(db)
  await sql`CREATE TABLE directory_phone_policies (
    org_id text PRIMARY KEY,
    version integer NOT NULL CHECK (version > 0),
    default_level text NOT NULL CHECK (default_level IN ('hidden','masked','full'))
  )`.execute(db)
  await sql`CREATE TABLE directory_phone_changes (
    org_id text NOT NULL, version integer NOT NULL, actor_id text NOT NULL, member_id text,
    operation text NOT NULL CHECK (operation IN ('default','publish','withdraw','rule')),
    expanded bigint NOT NULL, reduced bigint NOT NULL,
    changed_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (org_id, version)
  )`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE directory_phone_changes, directory_phone_policies`.execute(db)
  await sql`ALTER TABLE directory_member_contacts DROP COLUMN phone_rule, DROP COLUMN directory_phone`.execute(db)
}

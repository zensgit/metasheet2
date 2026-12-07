import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import { checkTableExists } from './_patterns'

/**
 * Enterprise profile, one row per organization.
 *
 * The key is the organization identifier itself, the same value range as `user_orgs.org_id`. There is
 * no organization registry table to reference, so there is no foreign key. An organization without a
 * row has no profile; nothing here writes a row for any organization.
 *
 * The length checks count characters, as the application does (code points of the stored text). The
 * character rules themselves (controls, line breaks, direction marks, invisible characters) are
 * enforced by the writer, not here.
 *
 * No function is created and no existing table is changed.
 */
export async function up(db: Kysely<unknown>): Promise<void> {
  if (await checkTableExists(db, 'org_profiles')) return

  await sql`
    CREATE TABLE org_profiles (
      org_id text PRIMARY KEY,
      name text NOT NULL,
      short_name text NULL,
      version integer NOT NULL DEFAULT 1,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by text NULL,
      CONSTRAINT org_profiles_org_id_chk CHECK (org_id <> ''),
      CONSTRAINT org_profiles_name_length_chk CHECK (char_length(name) BETWEEN 1 AND 60),
      CONSTRAINT org_profiles_short_name_length_chk
        CHECK (short_name IS NULL OR char_length(short_name) BETWEEN 1 AND 12),
      CONSTRAINT org_profiles_version_chk CHECK (version >= 1)
    )
  `.execute(db)
}

/** Roll back the application before dropping this table. Back up saved profiles before running down. */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS org_profiles`.execute(db)
}

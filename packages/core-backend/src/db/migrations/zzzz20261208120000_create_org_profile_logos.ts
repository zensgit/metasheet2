import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import { checkTableExists } from './_patterns'

export async function up(db: Kysely<unknown>): Promise<void> {
  if (await checkTableExists(db, 'org_profile_logos')) return
  await sql`
    CREATE TABLE org_profile_logos (
      org_id text PRIMARY KEY REFERENCES org_profiles (org_id) ON DELETE CASCADE,
      content_type text NOT NULL CHECK (content_type IN ('image/png', 'image/jpeg')),
      bytes bytea NOT NULL CHECK (octet_length(bytes) BETWEEN 1 AND 65536),
      sha256 text NOT NULL CHECK (sha256 ~ '^[a-f0-9]{64}$'),
      width integer NOT NULL CHECK (width BETWEEN 16 AND 512),
      height integer NOT NULL CHECK (height BETWEEN 16 AND 512),
      updated_at timestamptz NOT NULL DEFAULT now(),
      updated_by text NOT NULL
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  if (!(await checkTableExists(db, 'org_profile_logos'))) return
  await sql`
    LOCK TABLE org_profile_logos IN ACCESS EXCLUSIVE MODE;
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM org_profile_logos) THEN
        RAISE EXCEPTION USING ERRCODE = '55000', MESSAGE = 'ORG_PROFILE_LOGOS_DOWN_REFUSED';
      END IF;
    END $$;
    DROP TABLE org_profile_logos;
  `.execute(db)
}

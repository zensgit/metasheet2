import type { Kysely } from 'kysely'
import { sql } from 'kysely'

/** Ordered city timezones an organization shows beside its company time. Display only, never a rule input. */
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE IF NOT EXISTS attendance_display_timezones (
      org_id text PRIMARY KEY CHECK (btrim(org_id) <> ''),
      timezones text[] NOT NULL
        CHECK (cardinality(timezones) <= 3 AND array_position(timezones, NULL) IS NULL),
      version integer NOT NULL DEFAULT 1 CHECK (version > 0),
      updated_by text NOT NULL CHECK (btrim(updated_by) <> ''),
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `.execute(db)
}

/** Display preference only: note the saved lists first; an administrator can enter them again. */
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP TABLE IF EXISTS attendance_display_timezones`.execute(db)
}

import type { Kysely } from 'kysely'
import { sql } from 'kysely'

// A record whose timezone context is frozen (it has a companion row) keeps the
// companion's zone. Every writer shares this table, so the check lives here: an update
// that changes the zone of such a record to anything but the companion zone fails with
// SQLSTATE 23514 and this constraint name. It fires only when the zone value changes,
// so ordinary updates and a repair back to the companion zone pass. Inserts need no
// check: the companion foreign key means a new record cannot have a companion yet.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE OR REPLACE FUNCTION attendance_records_frozen_timezone_guard()
    RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE frozen_zone text;
    BEGIN
      SELECT c.timezone INTO frozen_zone
        FROM attendance_timezone_context_companions c
       WHERE c.record_id = NEW.id;
      IF FOUND AND NEW.timezone IS DISTINCT FROM frozen_zone THEN
        RAISE EXCEPTION 'ATTENDANCE_TIMEZONE_FROZEN_CONTEXT_CONFLICT'
          USING ERRCODE = '23514', CONSTRAINT = 'attendance_records_frozen_timezone_guard', TABLE = 'attendance_records';
      END IF;
      RETURN NEW;
    END; $$;
    DROP TRIGGER IF EXISTS trg_ar_frozen_timezone_guard ON attendance_records;
    CREATE TRIGGER trg_ar_frozen_timezone_guard
      BEFORE UPDATE ON attendance_records
      FOR EACH ROW WHEN (OLD.timezone IS DISTINCT FROM NEW.timezone)
      EXECUTE FUNCTION attendance_records_frozen_timezone_guard()
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TRIGGER IF EXISTS trg_ar_frozen_timezone_guard ON attendance_records;
    DROP FUNCTION IF EXISTS attendance_records_frozen_timezone_guard()
  `.execute(db)
}

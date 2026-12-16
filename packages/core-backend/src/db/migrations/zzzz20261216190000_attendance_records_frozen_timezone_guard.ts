import type { Kysely } from 'kysely'
import { sql } from 'kysely'

// A record whose timezone context is frozen has a row in attendance_timezone_context_companions
// and keeps that row's zone. Every writer shares the records table, so the backstop lives on it:
// an update (also the update arm of an insert with ON CONFLICT DO UPDATE) that changes the zone of
// such a record to anything but the companion zone fails with SQLSTATE 23514 and the constraint
// name attendance_records_frozen_timezone_guard. The trigger fires only when the zone value
// changes, so other updates, writing the same zone and a repair back to the companion zone pass.
// Inserts need no check: a companion references an existing record, so a new one has none yet.
//
// SECURITY INVOKER, a pinned search_path and a schema-qualified companion read: a session
// temporary table cannot shadow the companion table. The function is public, so
// src/admin/authorization-operation-fence.ts attests its exact catalog row
// (ATTENDANCE_FROZEN_TIMEZONE_GUARD_FUNCTION_PROFILE). Any change to the function text below,
// whitespace included, changes that digest and must be measured again.
//
// Limit: the companion read uses the writer's snapshot. A REPEATABLE READ or SERIALIZABLE writer
// whose snapshot predates a companion's commit does not see it, unless the freezing transaction
// also wrote the record row; then the stale writer fails with 40001 and retries on a new snapshot.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE OR REPLACE FUNCTION public.attendance_records_frozen_timezone_guard()
    RETURNS trigger LANGUAGE plpgsql SECURITY INVOKER SET search_path = pg_catalog AS $fn$
    DECLARE frozen_zone text;
    BEGIN
      SELECT c.timezone INTO frozen_zone
        FROM public.attendance_timezone_context_companions c
       WHERE c.record_id = NEW.id;
      IF FOUND AND NEW.timezone IS DISTINCT FROM frozen_zone THEN
        RAISE EXCEPTION 'ATTENDANCE_TIMEZONE_FROZEN_CONTEXT_CONFLICT'
          USING ERRCODE = '23514', CONSTRAINT = 'attendance_records_frozen_timezone_guard',
                TABLE = 'attendance_records', SCHEMA = 'public';
      END IF;
      RETURN NEW;
    END
    $fn$
  `.execute(db)
  await sql`
    DROP TRIGGER IF EXISTS trg_attendance_records_zz_frozen_timezone_guard ON public.attendance_records;
    CREATE TRIGGER trg_attendance_records_zz_frozen_timezone_guard
      BEFORE UPDATE ON public.attendance_records
      FOR EACH ROW WHEN (OLD.timezone IS DISTINCT FROM NEW.timezone)
      EXECUTE FUNCTION public.attendance_records_frozen_timezone_guard()
  `.execute(db)
}

// Dropping the guard loses no data; the fence accepts the function being absent.
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DROP TRIGGER IF EXISTS trg_attendance_records_zz_frozen_timezone_guard ON public.attendance_records;
    DROP FUNCTION IF EXISTS public.attendance_records_frozen_timezone_guard()
  `.execute(db)
}

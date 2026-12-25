import { sql, type Kysely } from 'kysely'

/**
 * pg_restore writes the rows with an empty search_path. CHECK constraints call the functions below, and these call
 * others by bare name (`digest`, `attendance_w4_canonical_date_text`, ...). Without a path of their own the copy of the
 * whole table fails, and six attendance tables came back empty from a backup. Functions called from inside one of
 * these run with the same path.
 *
 * The list is every function of ours that a CHECK constraint, an index or a column default calls directly. A later
 * `CREATE OR REPLACE FUNCTION` has to repeat the setting, or it is gone;
 * tests/integration/attendance-w4c0-durable-storage-smoke.db.test.ts checks the migrated database.
 *
 * `digest` comes from pgcrypto, which is always in `public`: zzzz20260408160000 calls `public.digest` in every
 * installation.
 */
const CHECK_FUNCTIONS = [
  'attendance_w4_uuidv5(uuid, bytea)',
  'attendance_w4_item_name_bytes(uuid, integer, text)',
  'attendance_w4_scheduled_name_bytes(uuid, uuid, date)',
  'attendance_w4_segment_reasons_valid(jsonb)',
  'attendance_w4_job_proof_vector_valid(text, uuid, jsonb, integer, text, integer)',
  'attendance_w4c3a_exact_object_keys(jsonb, text[])',
  'attendance_w4c3a_batch_plan_valid(jsonb)',
  'attendance_w4c3a_chunk_body_valid(jsonb)',
  'attendance_w4c3a_async_job_summary_valid(jsonb)',
  'elearning_assignment_target_snapshot_valid(jsonb)',
]

async function alterFunctions(db: Kysely<unknown>, change: string): Promise<void> {
  for (const signature of CHECK_FUNCTIONS) {
    await sql.raw(`ALTER FUNCTION public.${signature} ${change}`).execute(db)
  }
}

export async function up(db: Kysely<unknown>): Promise<void> {
  await alterFunctions(db, 'SET search_path = pg_catalog, public')
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await alterFunctions(db, 'RESET search_path')
}

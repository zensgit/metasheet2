/**
 * One heartbeat row per process instance that serves realtime record documents.
 *
 * An instance writes its row before it claims any document and keeps writing it while it runs.
 * Whether the holder of a document is still alive is read off this table, with the clock of the
 * database on both sides of the comparison. The row is keyed by the id an instance makes for
 * itself when it starts.
 *
 * The table has no foreign key in either direction, and nothing here creates a function or a
 * trigger. The index on the control table lists the documents an instance holds; it covers only rows
 * that have a holder.
 *
 * down() drops the index and the table. It belongs together with the migration that created the
 * control table and is rolled back before it. Timeout settings are restored afterwards.
 */
import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'

export const YJS_HEARTBEAT_PREREQUISITE_CODE = 'YJS_HEARTBEAT_PREREQUISITE_MISSING'

export async function up(db: Kysely<unknown>): Promise<void> {
  const previous = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  const prerequisites = await sql<{ control: boolean }>`
    SELECT to_regclass('meta_record_yjs_control') IS NOT NULL AS control
  `.execute(db)
  if (prerequisites.rows[0]?.control !== true) {
    throw Object.assign(new Error(`${YJS_HEARTBEAT_PREREQUISITE_CODE}: the document control table must exist. Nothing was changed.`), {
      code: YJS_HEARTBEAT_PREREQUISITE_CODE,
    })
  }
  await sql`
    CREATE TABLE yjs_instance_heartbeats (
      instance_id text PRIMARY KEY,
      beat_at timestamptz NOT NULL,
      CONSTRAINT yjs_instance_heartbeats_id_chk CHECK (instance_id <> '')
    )
  `.execute(db)
  await sql`
    CREATE INDEX meta_record_yjs_control_owner_idx
      ON meta_record_yjs_control (owner_instance)
      WHERE owner_instance IS NOT NULL
  `.execute(db)
  await restoreMigrationTimeouts(db, previous)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const previous = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  await sql`DROP INDEX IF EXISTS meta_record_yjs_control_owner_idx`.execute(db)
  await sql`DROP TABLE IF EXISTS yjs_instance_heartbeats`.execute(db)
  await restoreMigrationTimeouts(db, previous)
}

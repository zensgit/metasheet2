/**
 * One control row per record that has a realtime document, and the generation and sequence number
 * of every stored document row.
 *
 * The control row names the current generation of the document, how far its stored content has been
 * written and confirmed, the record version the generation was built on, the process instance that
 * holds the document in memory, and the token of the claim under which it holds it. Every content
 * write is conditional on that row; the conditions are plain SQL issued by the application.
 *
 * The new table has no foreign key in either direction, and nothing here creates a function or a
 * trigger. The two added columns are nullable and have no default: adding them rewrites no row, and
 * a content row written before this migration carries no generation, so no load reads it.
 *
 * down() empties the two content tables before it drops the columns and the control table. A reader
 * from before this migration loads every content row of a record whatever its generation; left in
 * place, the rows of a generation that was already retired would be loaded again. Documents are
 * rebuilt from their records on the next open. Timeout settings are restored afterwards.
 */
import { sql, type Kysely } from 'kysely'
import { applyMigrationTimeouts, readMigrationTimeouts, restoreMigrationTimeouts } from '../migration-timeouts'

export const YJS_CONTROL_PREREQUISITE_CODE = 'YJS_CONTROL_PREREQUISITE_MISSING'

export async function up(db: Kysely<unknown>): Promise<void> {
  const previous = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  const prerequisites = await sql<{ states: boolean; updates: boolean }>`
    SELECT to_regclass('meta_record_yjs_states') IS NOT NULL AS states,
      to_regclass('meta_record_yjs_updates') IS NOT NULL AS updates
  `.execute(db)
  if (prerequisites.rows[0]?.states !== true || prerequisites.rows[0]?.updates !== true) {
    throw Object.assign(new Error(`${YJS_CONTROL_PREREQUISITE_CODE}: the document state tables must exist. Nothing was changed.`), {
      code: YJS_CONTROL_PREREQUISITE_CODE,
    })
  }
  await sql`
    CREATE TABLE meta_record_yjs_control (
      record_id text PRIMARY KEY,
      epoch text NOT NULL,
      written_seq bigint NOT NULL DEFAULT 0,
      confirmed_seq bigint NOT NULL DEFAULT 0,
      base_version bigint,
      record_binding text,
      owner_instance text,
      claim_token text,
      CONSTRAINT meta_record_yjs_control_epoch_chk CHECK (epoch <> ''),
      CONSTRAINT meta_record_yjs_control_seq_chk CHECK (confirmed_seq >= 0 AND written_seq >= confirmed_seq),
      CONSTRAINT meta_record_yjs_control_owner_chk CHECK (owner_instance IS NULL OR owner_instance <> ''),
      CONSTRAINT meta_record_yjs_control_claim_chk CHECK (
        (owner_instance IS NULL) = (claim_token IS NULL) AND (claim_token IS NULL OR claim_token <> ''))
    )
  `.execute(db)
  await sql`ALTER TABLE meta_record_yjs_states ADD COLUMN epoch text, ADD COLUMN seq bigint`.execute(db)
  await sql`ALTER TABLE meta_record_yjs_updates ADD COLUMN epoch text, ADD COLUMN seq bigint`.execute(db)
  await restoreMigrationTimeouts(db, previous)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  const previous = await readMigrationTimeouts(db)
  await applyMigrationTimeouts(db)
  // The control table first: every writer takes its control row before it touches a content table.
  await sql`LOCK TABLE meta_record_yjs_control, meta_record_yjs_states, meta_record_yjs_updates IN ACCESS EXCLUSIVE MODE`.execute(db)
  await sql`DELETE FROM meta_record_yjs_states`.execute(db)
  await sql`DELETE FROM meta_record_yjs_updates`.execute(db)
  await sql`ALTER TABLE meta_record_yjs_updates DROP COLUMN IF EXISTS seq, DROP COLUMN IF EXISTS epoch`.execute(db)
  await sql`ALTER TABLE meta_record_yjs_states DROP COLUMN IF EXISTS seq, DROP COLUMN IF EXISTS epoch`.execute(db)
  await sql`DROP TABLE IF EXISTS meta_record_yjs_control`.execute(db)
  await restoreMigrationTimeouts(db, previous)
}

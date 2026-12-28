/**
 * Replay identity for adding a task comment, shaped like `zzzz20261218120000_add_task_create_key.ts`.
 * The nullable key/fingerprint pair stays on the comment row, so a soft delete does not release the
 * key. Existing comments, and comments sent without a key, keep both columns null.
 *
 * Run it before the server that writes these columns starts. `down` forgets every key, so a resend
 * after a rollback is a new comment.
 */
import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  // One statement, so the existing comments are checked in a single pass.
  await sql`
    ALTER TABLE task_comments
      ADD COLUMN create_key text,
      ADD COLUMN create_key_fingerprint text,
      ADD CONSTRAINT task_comments_create_key_chk
        CHECK (create_key IS NULL OR create_key ~ '^[A-Za-z0-9_-]{8,64}$'),
      ADD CONSTRAINT task_comments_create_key_fingerprint_chk
        CHECK (create_key_fingerprint IS NULL OR create_key_fingerprint ~ '^[a-f0-9]{64}$'),
      ADD CONSTRAINT task_comments_create_key_pair_chk
        CHECK ((create_key IS NULL) = (create_key_fingerprint IS NULL))
  `.execute(db)
  await sql`
    CREATE UNIQUE INDEX uq_tcmt_create_key ON task_comments (task_id, author_id, create_key)
      WHERE create_key IS NOT NULL
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS uq_tcmt_create_key`.execute(db)
  await sql`ALTER TABLE task_comments DROP CONSTRAINT IF EXISTS task_comments_create_key_pair_chk`.execute(db)
  await sql`ALTER TABLE task_comments DROP CONSTRAINT IF EXISTS task_comments_create_key_fingerprint_chk`.execute(db)
  await sql`ALTER TABLE task_comments DROP CONSTRAINT IF EXISTS task_comments_create_key_chk`.execute(db)
  await sql`
    ALTER TABLE task_comments
      DROP COLUMN IF EXISTS create_key_fingerprint,
      DROP COLUMN IF EXISTS create_key
  `.execute(db)
}

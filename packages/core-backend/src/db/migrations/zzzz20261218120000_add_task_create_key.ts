/**
 * C3 ordinary task-create replay identity. A nullable key/fingerprint pair stays on the task row,
 * so soft deletion cannot release the key. Record dispatches keep both columns null.
 */
import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE tasks
      ADD COLUMN create_key text,
      ADD COLUMN create_key_fingerprint text
  `.execute(db)
  await sql`
    ALTER TABLE tasks ADD CONSTRAINT tasks_create_key_chk
      CHECK (create_key IS NULL OR create_key ~ '^[A-Za-z0-9_-]{8,64}$')
  `.execute(db)
  await sql`
    ALTER TABLE tasks ADD CONSTRAINT tasks_create_key_fingerprint_chk
      CHECK (create_key_fingerprint IS NULL OR create_key_fingerprint ~ '^[a-f0-9]{64}$')
  `.execute(db)
  await sql`
    ALTER TABLE tasks ADD CONSTRAINT tasks_create_key_pair_chk
      CHECK ((create_key IS NULL) = (create_key_fingerprint IS NULL))
  `.execute(db)
  await sql`
    CREATE UNIQUE INDEX uq_tsk_create_key ON tasks (org_id, created_by, create_key)
      WHERE create_key IS NOT NULL
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`DROP INDEX IF EXISTS uq_tsk_create_key`.execute(db)
  await sql`ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_create_key_pair_chk`.execute(db)
  await sql`ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_create_key_fingerprint_chk`.execute(db)
  await sql`ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_create_key_chk`.execute(db)
  await sql`
    ALTER TABLE tasks
      DROP COLUMN IF EXISTS create_key_fingerprint,
      DROP COLUMN IF EXISTS create_key
  `.execute(db)
}

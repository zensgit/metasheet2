import { sql, type Kysely } from 'kysely'

// Existing owners may have been assigned independently of the creator.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE meta_bases ADD COLUMN IF NOT EXISTS created_by text`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE meta_bases DROP COLUMN IF EXISTS created_by`.execute(db)
}

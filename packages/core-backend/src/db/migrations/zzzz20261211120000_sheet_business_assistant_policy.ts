import { sql, type Kysely } from 'kysely'

// Existing sheets inherit the deployment setting. This column only controls the business assistant.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE meta_sheets ADD COLUMN IF NOT EXISTS business_assistant_disabled boolean NOT NULL DEFAULT false`.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE meta_sheets DROP COLUMN IF EXISTS business_assistant_disabled`.execute(db)
}

import { sql, type Kysely } from 'kysely'

// Retry order must advance with each scan of this rule, even if the global
// scheduler reaches it only every few ticks. Receipts remain authoritative.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE elearning_onboarding_rules
      ADD COLUMN followup_retry_page bigint NOT NULL DEFAULT 0 CHECK (followup_retry_page >= 0)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`ALTER TABLE elearning_onboarding_rules DROP COLUMN followup_retry_page`.execute(db)
}

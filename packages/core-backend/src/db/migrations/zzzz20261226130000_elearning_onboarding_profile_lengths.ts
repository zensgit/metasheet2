import { sql, type Kysely } from 'kysely'

// Match admin-users' department and position fields. Do not truncate labels:
// two departments may share their first 80 characters.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE elearning_onboarding_rules
      DROP CONSTRAINT elearning_onboarding_rules_department_check,
      DROP CONSTRAINT elearning_onboarding_rules_position_check,
      ADD CONSTRAINT elearning_onboarding_rules_department_check CHECK (length(department) BETWEEN 1 AND 100),
      ADD CONSTRAINT elearning_onboarding_rules_position_check CHECK (length(position) BETWEEN 1 AND 100)
  `.execute(db)
}

// PostgreSQL validates both constraints atomically and refuses a downgrade
// while any configured rule needs the wider fields.
export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE elearning_onboarding_rules
      DROP CONSTRAINT elearning_onboarding_rules_department_check,
      DROP CONSTRAINT elearning_onboarding_rules_position_check,
      ADD CONSTRAINT elearning_onboarding_rules_department_check CHECK (length(department) BETWEEN 1 AND 80),
      ADD CONSTRAINT elearning_onboarding_rules_position_check CHECK (length(position) BETWEEN 1 AND 80)
  `.execute(db)
}

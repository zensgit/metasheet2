import { sql, type Kysely } from 'kysely'

// One opt-in policy per published version. Preserve the normal assignment and
// its frozen roster; the link distinguishes automation from manual assignments.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    CREATE TABLE elearning_onboarding_rules (
      org_id text NOT NULL,
      course_version_id uuid NOT NULL,
      owner_id text NOT NULL,
      hire_from date NOT NULL,
      due_days integer NOT NULL CHECK (due_days BETWEEN 1 AND 365),
      enabled boolean NOT NULL DEFAULT false,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now(),
      last_run_at timestamptz,
      last_error text CHECK (last_error IN ('owner_unavailable', 'course_unavailable', 'unavailable')),
      PRIMARY KEY (org_id, course_version_id),
      CONSTRAINT elearning_onboarding_rules_version_fk FOREIGN KEY (org_id, course_version_id)
        REFERENCES elearning_course_versions(org_id, id),
      CONSTRAINT elearning_onboarding_rules_owner_fk FOREIGN KEY (owner_id, org_id)
        REFERENCES user_orgs(user_id, org_id)
    )
  `.execute(db)
  await sql`
    CREATE INDEX elearning_onboarding_due ON elearning_onboarding_rules
      (last_run_at NULLS FIRST, org_id, course_version_id) WHERE enabled
  `.execute(db)
  // Candidate exclusion also checks manual and revoked assignments.
  await sql`
    CREATE INDEX IF NOT EXISTS elearning_onboarding_prior_member
      ON elearning_assignment_members (org_id, course_version_id, user_id)
  `.execute(db)
  await sql`
    CREATE TABLE elearning_onboarding_batches (
      org_id text NOT NULL,
      course_version_id uuid NOT NULL,
      assignment_id uuid NOT NULL,
      PRIMARY KEY (org_id, course_version_id, assignment_id),
      CONSTRAINT elearning_onboarding_batches_rule_fk FOREIGN KEY (org_id, course_version_id)
        REFERENCES elearning_onboarding_rules(org_id, course_version_id),
      CONSTRAINT elearning_onboarding_batches_assignment_fk FOREIGN KEY (org_id, assignment_id, course_version_id)
        REFERENCES elearning_assignments(org_id, id, course_version_id)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Preserve existing rosters on a deployment rollback.
  await sql`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM elearning_onboarding_rules) THEN
        RAISE EXCEPTION 'cannot remove configured elearning onboarding rules';
      END IF;
    END $$
  `.execute(db)
  await sql`DROP INDEX IF EXISTS elearning_onboarding_prior_member`.execute(db)
  await sql`DROP TABLE elearning_onboarding_batches`.execute(db)
  await sql`DROP TABLE elearning_onboarding_rules`.execute(db)
}

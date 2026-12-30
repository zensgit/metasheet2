import { sql, type Kysely } from 'kysely'

export async function up(db: Kysely<unknown>): Promise<void> {
  // Backfill old single-course policies separately. Don't give those policies
  // additional exam attempts without the trainer's explicit configuration.
  await sql`
    ALTER TABLE elearning_onboarding_rules
      ADD COLUMN plan_key uuid NOT NULL DEFAULT gen_random_uuid(),
      ADD COLUMN plan_title text CHECK (length(plan_title) BETWEEN 1 AND 80),
      ADD COLUMN department text CHECK (length(department) BETWEEN 1 AND 80),
      ADD COLUMN position text CHECK (length(position) BETWEEN 1 AND 80),
      ADD COLUMN work_type text CHECK (length(work_type) BETWEEN 1 AND 80),
      ADD COLUMN reminder_days integer NOT NULL DEFAULT 1 CHECK (reminder_days BETWEEN 1 AND 30),
      ADD COLUMN extra_attempts integer NOT NULL DEFAULT 0 CHECK (extra_attempts BETWEEN 0 AND 3),
      ADD COLUMN certificate_key text,
      ADD CONSTRAINT elearning_onboarding_rules_certificate_fk FOREIGN KEY (org_id, certificate_key)
        REFERENCES elearning_certificate_heads(org_id, certificate_key)
  `.execute(db)
  await sql`CREATE INDEX elearning_onboarding_plan ON elearning_onboarding_rules(org_id, plan_key)`.execute(db)
  await sql`
    CREATE TABLE elearning_onboarding_profiles (
      org_id text NOT NULL,
      user_id text NOT NULL,
      work_type text NOT NULL CHECK (length(work_type) BETWEEN 1 AND 80),
      PRIMARY KEY (org_id, user_id),
      CONSTRAINT elearning_onboarding_profiles_member_fk FOREIGN KEY (user_id, org_id)
        REFERENCES user_orgs(user_id, org_id) ON DELETE CASCADE
    )
  `.execute(db)
  // A receipt must survive inbox cleanup. The event key is opaque and its
  // uniqueness is local to a single assignment and notification kind.
  await sql`
    CREATE TABLE elearning_onboarding_followups (
      org_id text NOT NULL,
      assignment_id uuid NOT NULL,
      kind text NOT NULL,
      event_key text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      PRIMARY KEY (org_id, assignment_id, kind, event_key),
      CONSTRAINT elearning_onboarding_followups_assignment_fk FOREIGN KEY (org_id, assignment_id)
        REFERENCES elearning_assignments(org_id, id)
    )
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  // Refuse to turn a filtered plan into a policy that assigns everyone.
  await sql`
    DO $$ BEGIN
      IF EXISTS (SELECT 1 FROM elearning_onboarding_rules)
        OR EXISTS (SELECT 1 FROM elearning_onboarding_profiles)
        OR EXISTS (SELECT 1 FROM elearning_onboarding_followups) THEN
        RAISE EXCEPTION 'cannot discard onboarding configuration or delivery receipts';
      END IF;
    END $$
  `.execute(db)
  await sql`DROP TABLE elearning_onboarding_followups`.execute(db)
  await sql`DROP TABLE elearning_onboarding_profiles`.execute(db)
  await sql`ALTER TABLE elearning_onboarding_rules
    DROP COLUMN certificate_key, DROP COLUMN extra_attempts, DROP COLUMN reminder_days,
    DROP COLUMN work_type, DROP COLUMN position, DROP COLUMN department,
    DROP COLUMN plan_title, DROP COLUMN plan_key`.execute(db)
}

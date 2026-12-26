import { sql, type Kysely } from 'kysely'

// One incident per rule until the follow-up scan recovers. The receipt must
// outlive inbox cleanup, assignment retries, and rotation of the rule owner.
export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE elearning_onboarding_rules
      ADD COLUMN rule_alerted_at timestamptz,
      ADD COLUMN followup_failure_id uuid,
      ADD COLUMN followup_failure_notified boolean NOT NULL DEFAULT false,
      ADD CONSTRAINT elearning_onboarding_followup_failure_check
        CHECK (followup_failure_id IS NOT NULL OR NOT followup_failure_notified)
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`
    DO $$ BEGIN
      LOCK TABLE elearning_onboarding_rules IN ACCESS EXCLUSIVE MODE;
      IF EXISTS (SELECT 1 FROM elearning_onboarding_rules WHERE followup_failure_id IS NOT NULL) THEN
        RAISE EXCEPTION 'cannot discard active onboarding follow-up incidents';
      END IF;
      -- A previous worker looks for a member receipt. Preserve every already
      -- delivered batch alert when rolling back the one-alert-per-batch change.
      INSERT INTO elearning_onboarding_followups (org_id,assignment_id,kind,event_key,created_at)
        SELECT f.org_id, f.assignment_id, 'late', m.id::text, f.created_at
          FROM (SELECT org_id, assignment_id, min(created_at) AS created_at
                  FROM elearning_onboarding_followups WHERE kind='late'
                 GROUP BY org_id, assignment_id) f
          JOIN elearning_assignment_members m ON m.org_id=f.org_id AND m.assignment_id=f.assignment_id
        ON CONFLICT DO NOTHING;
      ALTER TABLE elearning_onboarding_rules
        DROP CONSTRAINT elearning_onboarding_followup_failure_check,
        DROP COLUMN rule_alerted_at,
        DROP COLUMN followup_failure_notified,
        DROP COLUMN followup_failure_id;
    END $$
  `.execute(db)
}

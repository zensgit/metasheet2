import { sql, type Kysely } from 'kysely'

// Reuse the worker's immutable identity, lease, dedup key and external-effect
// fence. A trainer is never represented as the learner of an assignment.
const originalBasis = `(
  (kind = 'assignment_reminder' AND assignment_member_id IS NOT NULL
    AND enrollment_id IS NULL AND exam_attempt_id IS NULL)
  OR (kind = 'training_available' AND exam_attempt_id IS NULL
    AND num_nonnulls(assignment_member_id, enrollment_id) = 1)
  OR (kind = 'result_published' AND assignment_member_id IS NULL
    AND enrollment_id IS NULL AND exam_attempt_id IS NOT NULL)
)`

export async function up(db: Kysely<unknown>): Promise<void> {
  await sql`
    ALTER TABLE elearning_notification_deliveries
      DROP CONSTRAINT elearning_notification_deliveries_kind_basis_chk,
      DROP CONSTRAINT elearning_notification_deliveries_recipient_role_chk,
      ADD COLUMN onboarding_course_version_id uuid,
      ADD COLUMN onboarding_alerted_at timestamptz,
      ADD CONSTRAINT elearning_notification_onboarding_version_fk
        FOREIGN KEY (org_id, onboarding_course_version_id)
        REFERENCES elearning_course_versions (org_id, id) ON DELETE RESTRICT,
      -- The existing ledger trigger makes source_key and kind immutable.
      -- Bind the version to that key without introducing another public
      -- function into the database-wide authorization schema profile.
      ADD CONSTRAINT elearning_notification_deliveries_kind_basis_chk CHECK (
        (onboarding_course_version_id IS NULL AND recipient_role = 'learner' AND ${sql.raw(originalBasis)})
        OR (onboarding_course_version_id IS NOT NULL AND enrollment_id IS NULL
          AND split_part(source_key, ':', 1) = kind
          AND split_part(source_key, ':', 2) = onboarding_course_version_id::text
          AND exam_attempt_id IS NULL AND payload = '{}'::jsonb AND (
            (recipient_role = 'learner' AND assignment_member_id IS NOT NULL
              AND kind IN ('onboarding_due','onboarding_overdue','onboarding_retake'))
            OR (recipient_role = 'owner' AND assignment_member_id IS NULL
              AND kind IN ('onboarding_complete','onboarding_late','onboarding_exception',
                'onboarding_rule_error','onboarding_delivery_error'))
          ))
      )
  `.execute(db)
  await sql`
    CREATE INDEX elearning_onboarding_unreported ON elearning_notification_deliveries
      (org_id, onboarding_course_version_id, assignment_member_id)
      WHERE status IN ('failed','outcome_unknown') AND onboarding_alerted_at IS NULL
  `.execute(db)
}

export async function down(db: Kysely<unknown>): Promise<void> {
  await sql`LOCK TABLE elearning_notification_deliveries IN ACCESS EXCLUSIVE MODE`.execute(db)
  await sql`DO $$ BEGIN
    IF EXISTS (SELECT 1 FROM elearning_notification_deliveries
      WHERE onboarding_course_version_id IS NOT NULL OR onboarding_alerted_at IS NOT NULL) THEN
      RAISE EXCEPTION 'cannot discard onboarding DingTalk delivery or alert history';
    END IF;
  END $$`.execute(db)
  await sql`
    ALTER TABLE elearning_notification_deliveries
      DROP CONSTRAINT elearning_notification_deliveries_kind_basis_chk,
      DROP COLUMN onboarding_course_version_id, DROP COLUMN onboarding_alerted_at,
      ADD CONSTRAINT elearning_notification_deliveries_recipient_role_chk CHECK (recipient_role = 'learner'),
      ADD CONSTRAINT elearning_notification_deliveries_kind_basis_chk CHECK ${sql.raw(originalBasis)}
  `.execute(db)
}

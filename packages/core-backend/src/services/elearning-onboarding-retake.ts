// A separate active assignment preserves ordinary attempts on a retired
// paper. It cannot make a passing submission possible without a credit rule.
// At start, lock any supporting assignment and pass credit rule through commit.
export function onboardingStartBlockedSql(mode: 'start' | 'list', creditRequired: boolean): string {
  const start = mode === 'start'
  const retired = start ? '$4::boolean' : "exam.status = 'retired'"
  const extra = start ? '$5::boolean' : 'coalesce(attempt.used, 0) >= exam.max_attempts'
  const missingCredit = creditRequired ? `OR NOT EXISTS (
      SELECT 1 FROM elearning_credit_rules credit
      WHERE credit.org_id = $1 AND credit.behavior = 'pass_exam' AND credit.status = 'active'
      ${start ? 'FOR SHARE OF credit' : ''})` : ''
  return `SELECT 1 FROM elearning_onboarding_batches b
    JOIN elearning_assignment_members m ON m.org_id = b.org_id AND m.assignment_id = b.assignment_id
      AND m.course_version_id = b.course_version_id
    WHERE b.org_id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL
      AND b.course_version_id = ${start ? '$3' : 'v.id'}
      AND ((${retired} AND (${extra} OR NOT EXISTS (
        SELECT 1 FROM elearning_assignment_members other
        WHERE other.org_id = m.org_id AND other.user_id = m.user_id
          AND other.course_version_id = m.course_version_id AND other.revoked_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM elearning_onboarding_batches batch
            WHERE batch.org_id = other.org_id AND batch.course_version_id = other.course_version_id
              AND batch.assignment_id = other.assignment_id)
        ${start ? 'FOR SHARE OF other' : ''}))) ${missingCredit})
      ${start ? 'FOR SHARE OF m' : ''}`
}

// Both queries bind $1 to the authenticated organization and $2 to the
// learner. Only start is authoritative, and holds all policy rows to commit.
export function onboardingRetakeSql(mode: 'start' | 'list'): string {
  const start = mode === 'start'
  // At start, the locked exam service checks its own clock and returns the
  // precise window error. Do not advertise extra slots after closure.
  const eligibility = start ? 'AND r.extra_attempts > $5 FOR SHARE OF r, m, app, tenant' : `
      AND (paper.window_starts_at IS NULL OR paper.window_starts_at <= statement_timestamp())
      AND (paper.window_ends_at IS NULL OR paper.window_ends_at > statement_timestamp())
      LIMIT 1`
  return `SELECT r.extra_attempts FROM elearning_onboarding_rules r
     JOIN orgs tenant ON tenant.org_id = r.org_id AND tenant.status = 'active'
     JOIN elearning_onboarding_batches b ON b.org_id = r.org_id AND b.course_version_id = r.course_version_id
     JOIN elearning_assignment_members m ON m.org_id = b.org_id AND m.assignment_id = b.assignment_id
     JOIN elearning_exam_attempts previous ON previous.org_id = m.org_id AND previous.user_id = m.user_id
       AND previous.course_version_id = m.course_version_id AND previous.id = ${start ? '$4' : 'attempt.id'}
     JOIN elearning_exams paper ON paper.org_id = previous.org_id AND paper.id = previous.exam_id
       AND paper.status = 'published'
     JOIN platform_app_instances app ON app.workspace_id = r.org_id AND app.tenant_id = r.org_id
       AND app.app_id = 'elearning' AND app.plugin_id = 'plugin-elearning'
       AND app.instance_key = 'primary' AND app.status = 'active'
    WHERE r.org_id = $1 AND r.course_version_id = ${start ? '$3' : 'v.id'} AND r.enabled AND m.user_id = $2
      AND m.revoked_at IS NULL AND previous.graded_at IS NOT NULL
      AND previous.status = 'graded' AND previous.passed IS FALSE
      ${eligibility}`
}

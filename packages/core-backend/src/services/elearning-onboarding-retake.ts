// Retiring a paper closes new starts for its automatic training roster only.
// Pinned manual assignments keep their existing policy. In-flight attempts
// are handled by the exam service before this check.
export function onboardingRosterSql(mode: 'start' | 'list'): string {
  return `SELECT 1 FROM elearning_onboarding_batches b
    JOIN elearning_assignment_members m ON m.org_id = b.org_id AND m.assignment_id = b.assignment_id
      AND m.course_version_id = b.course_version_id
    WHERE b.org_id = $1 AND m.user_id = $2 AND m.revoked_at IS NULL
      AND b.course_version_id = ${mode === 'start' ? '$3 FOR SHARE OF m' : 'v.id'}`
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

-- Run against the installed backend's verified PostgreSQL database.
-- Aggregate counts only. Role assignments alone do not prove effective plugin access.
BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY;
SET LOCAL statement_timeout = '15s';
SET LOCAL lock_timeout = '2s';

WITH accounts AS (
  SELECT u.id,
         (SELECT count(DISTINCT m.org_id) FROM user_orgs m
          WHERE m.user_id = u.id AND m.is_active AND btrim(m.org_id) <> '') AS orgs,
         EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id
                 AND r.role_id IN ('admin', 'plugin_elearning_admin')) AS admin_role,
         EXISTS (SELECT 1 FROM user_roles r WHERE r.user_id = u.id
                 AND r.role_id = 'plugin_elearning_viewer') AS viewer_role
  FROM users u
  WHERE u.is_active AND u.activation_status = 'activated'
    AND u.deleted_at IS NULL AND u.purged_at IS NULL
    AND (u.role <> 'disabled' OR EXISTS (
      SELECT 1 FROM user_roles r WHERE r.user_id = u.id AND r.role_id = 'admin'))
)
SELECT count(*) AS active_accounts,
       count(*) FILTER (WHERE orgs = 0) AS no_active_org,
       count(*) FILTER (WHERE orgs = 1) AS one_active_org,
       count(*) FILTER (WHERE orgs > 1) AS multiple_active_orgs,
       count(*) FILTER (WHERE admin_role) AS admin_roles,
       count(*) FILTER (WHERE admin_role AND orgs = 0) AS admins_without_org,
       count(*) FILTER (WHERE viewer_role) AS viewer_roles,
       count(*) FILTER (WHERE viewer_role AND orgs = 0) AS viewers_without_org
FROM accounts;

SELECT count(*) FILTER (WHERE status = 'active') AS enabled_orgs,
       count(*) FILTER (WHERE status = 'inactive') AS inactive_orgs
FROM platform_app_instances
WHERE tenant_id = workspace_id AND instance_key = 'primary'
  AND app_id = 'elearning' AND plugin_id = 'plugin-elearning';

-- Candidates only. The learner's own course list must still match the live audience rule.
SELECT count(*) AS published_courses,
       count(*) FILTER (WHERE EXISTS (
         SELECT 1 FROM elearning_scopes s
         JOIN elearning_scope_revision_rules r
           ON r.org_id = s.org_id AND r.scope_revision_id = s.active_revision_id
         WHERE s.org_id = c.org_id AND s.id = c.scope_id
       )) AS self_study_candidates
FROM elearning_courses c
JOIN elearning_course_versions v ON v.org_id = c.org_id AND v.id = c.active_version_id
WHERE c.status = 'active' AND v.status = 'published';

ROLLBACK;

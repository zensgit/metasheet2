// Set-based equivalent of the learner router's readGuard, for the users alias u.
// Apply *before* LIMIT so inaccessible hires cannot starve the next eligible hire.
// As in namespace-admission, a direct permission does not confer namespace access.
const READ_CODES = "ARRAY['elearning:read', 'elearning:write', 'elearning:admin', 'elearning:*', '*:*']"
export const CAN_OPEN_LEARNING = `(
  u.role = 'admin'
  OR EXISTS (SELECT 1 FROM user_roles ur WHERE ur.user_id = u.id AND ur.role_id = 'admin')
  OR (
    EXISTS (SELECT 1 FROM user_namespace_admissions admission
      WHERE admission.user_id = u.id AND admission.namespace = 'elearning' AND admission.enabled)
    AND EXISTS (
      SELECT 1 FROM user_roles ur LEFT JOIN role_permissions rp ON rp.role_id = ur.role_id
      WHERE ur.user_id = u.id AND (ur.role_id = 'elearning_admin' OR rp.permission_code LIKE 'elearning:%')
    )
    AND (
      EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id = ur.role_id
        WHERE ur.user_id = u.id AND rp.permission_code = ANY(${READ_CODES}))
      OR EXISTS (SELECT 1 FROM user_permissions up
        WHERE up.user_id = u.id AND up.permission_code = ANY(${READ_CODES}))
      OR coalesce(jsonb_typeof(to_jsonb(u.permissions)) = 'array' AND to_jsonb(u.permissions) ?| ${READ_CODES}, false)
    )
  )
)`

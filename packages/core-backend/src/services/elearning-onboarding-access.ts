// The audience resolver applies ECMAScript String.trim to subject references.
// Never normalize an identifier into someone else's account. PostgreSQL's
// default btrim strips only ASCII space, not tabs, NBSP or the other JS spaces.
const TRIM_CHARACTERS = '\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff'
export const CANONICAL_USER_ID = `(u.id <> '' AND btrim(u.id, '${TRIM_CHARACTERS}') = u.id)`
// Apply the same edge whitespace policy as the rule editor to imported HR data.
export const HR_DEPARTMENT = `nullif(btrim(u.department, '${TRIM_CHARACTERS}'), '')`
export const HR_POSITION = `nullif(btrim(u.position, '${TRIM_CHARACTERS}'), '')`

// A scheduled operation has no interactive organization session. Keep the
// registry row stable until this operation commits, including after a resume.
export const ACTIVE_ORG_LOCK = `EXISTS (SELECT 1 FROM orgs WHERE org_id = $1 AND status = 'active' FOR SHARE)`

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

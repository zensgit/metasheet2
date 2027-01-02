import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { ObjectOrgQuery } from '../org/object-org'
import { assertPrincipals, assertRolePrincipals, type PrincipalOwner } from '../org/principal-wall'
import { CrossOrgReferenceError } from '../org/reference-wall'
import type { MultitableSheetPermissionSubjectType } from './permission-service'

/** A view grant stores only the view id. Its live sheet must still match the request or revision. */
export async function lockViewOnSheet(query: ObjectOrgQuery, sheetId: string, viewId: string): Promise<void> {
  if (!isMultiOrgStrict()) return
  const { rows } = await query('SELECT 1 FROM meta_views WHERE id = $1 AND sheet_id = $2 FOR NO KEY UPDATE', [viewId, sheetId])
  if (!rows.length) throw new CrossOrgReferenceError()
}

/** In strict mode the check at the write replaces the lookup, so a missing subject and a foreign one
 * get the same answer, and neither blocks a revoke. */
export async function missingPermissionSubject(
  query: ObjectOrgQuery, subjectType: MultitableSheetPermissionSubjectType, subjectId: string,
): Promise<{ code: string; message: string } | null> {
  if (isMultiOrgStrict()) return null
  const [sql, kind] = subjectType === 'user' ? ['SELECT id FROM users WHERE id = $1', 'User']
    : subjectType === 'role' ? ['SELECT id FROM roles WHERE id = $1', 'Role']
      : ['SELECT id FROM platform_member_groups WHERE id::text = $1', 'Member group']
  const { rows } = await query(sql, [subjectId])
  return rows.length ? null : { code: 'NOT_FOUND', message: `${kind} not found: ${subjectId}` }
}

/** Rights that a copy finds (`stored`) may name people who have left, and roles that are gone. Answers who of the people and groups is here now. */
export async function assertPermissionSubjects(
  query: ObjectOrgQuery, owner: PrincipalOwner, subjects: readonly { subjectType: string; subjectId: string }[], platformAdmin: boolean, stored = false,
): Promise<{ userIds: string[]; groupIds: string[] }> {
  const idsOf = (subjectType: string) => subjects.filter(row => row.subjectType === subjectType).map(row => row.subjectId)
  const named = { userIds: idsOf('user'), groupIds: idsOf('member-group') }
  const here = await assertPrincipals(query, owner, named, stored ? named : {})
  await assertRolePrincipals(query, owner, idsOf('role'), platformAdmin, stored)
  return here
}

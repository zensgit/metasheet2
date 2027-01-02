import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { ObjectOrgQuery } from '../org/object-org'
import { assertPrincipals, type PrincipalOwner } from '../org/principal-wall'
import { CrossOrgReferenceError } from '../org/reference-wall'
import type { MultitableSheetPermissionSubjectType } from './permission-service'

/** A view grant stores only the view id. Its live sheet must still match the request or revision. */
export async function lockViewOnSheet(query: ObjectOrgQuery, sheetId: string, viewId: string): Promise<void> {
  if (!isMultiOrgStrict()) return
  const { rows } = await query('SELECT 1 FROM meta_views WHERE id = $1 AND sheet_id = $2 FOR NO KEY UPDATE', [viewId, sheetId])
  if (!rows.length) throw new CrossOrgReferenceError()
}

/** Roles keep their global lookup. In strict mode the membership check replaces the user/group
 * lookup so a missing account and a foreign one get the same answer, and neither blocks a revoke. */
export async function missingPermissionSubject(
  query: ObjectOrgQuery, subjectType: MultitableSheetPermissionSubjectType, subjectId: string,
): Promise<{ code: string; message: string } | null> {
  if (subjectType !== 'role' && isMultiOrgStrict()) return null
  const [sql, kind] = subjectType === 'user' ? ['SELECT id FROM users WHERE id = $1', 'User']
    : subjectType === 'role' ? ['SELECT id FROM roles WHERE id = $1', 'Role']
      : ['SELECT id FROM platform_member_groups WHERE id::text = $1', 'Member group']
  const { rows } = await query(sql, [subjectId])
  return rows.length ? null : { code: 'NOT_FOUND', message: `${kind} not found: ${subjectId}` }
}

/** Rights that a copy finds (`stored`) may name people who have left. Answers who of the people and groups is here now. */
export async function assertPermissionSubjects(
  query: ObjectOrgQuery, owner: PrincipalOwner, subjects: readonly { subjectType: string; subjectId: string }[], stored = false,
): Promise<{ userIds: string[]; groupIds: string[] }> {
  const idsOf = (subjectType: string) => subjects.filter(row => row.subjectType === subjectType).map(row => row.subjectId)
  const named = { userIds: idsOf('user'), groupIds: idsOf('member-group') }
  return assertPrincipals(query, owner, named, stored ? named : {})
}

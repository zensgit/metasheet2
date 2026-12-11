import type { Request } from 'express'
import { visibleUserPredicate } from '../admin/user-visibility'
import type { ConnectionPool } from '../integration/db/connection-pool'
import { directoryPinyinKey, matchesDirectoryPinyin } from '../services/directory-pinyin'
import { loadFieldsForSheet } from './loaders'
import { readMultitablePinyinSession } from './pinyin-directory-session'
import { deriveFieldPermissions, isFieldWriteForbidden } from './permission-derivation'
import { loadFieldPermissionScopeMap, resolveSheetCapabilitiesForAccess } from './permission-service'
import { createPersonMemberResolver, personRestrictGroupIds, resolvePersonAssignableDirectory } from './person-field-restriction'
import { loadDatabaseFreshRecoveryAccess } from './recovery-authorization-stability'

/** Read extra matches only for the principal and tenant authenticated by the sheet request.
 * Returning null leaves the existing literal directory in charge of the entire response. */
export async function readTenantPersonDirectory(
  req: Request, pool: ConnectionPool, sheetId: string, fieldId: string, actorId: string, search: string, limit: number,
) {
  const key = directoryPinyinKey(search)
  if (!key) return null

  return pool.transaction(async ({ query }) => {
    // The field, memberships, matching names and hydration must see the same authorization snapshot.
    await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const session = await readMultitablePinyinSession(req, actorId, query)
    if (!session) return null
    const tenant = session.orgId

    const access = await loadDatabaseFreshRecoveryAccess(query, actorId)
    const { capabilities, sheetLiveness } = await resolveSheetCapabilitiesForAccess(query, sheetId, { ...access, authenticatedTenantId: tenant })
    if (sheetLiveness !== 'live' || !capabilities.canEditRecord) return null
    const field = (await loadFieldsForSheet(query, sheetId)).find(f => f.id === fieldId)
    if (field?.type !== 'person' || personRestrictGroupIds(field).length > 0) return null
    const fieldScopeMap = await loadFieldPermissionScopeMap(query, sheetId, actorId, { requireSchema: true })
    const permissions = deriveFieldPermissions([field], capabilities, { hiddenFieldIds: [], fieldScopeMap })
    if (isFieldWriteForbidden(permissions[field.id])) return null

    const allowed = await createPersonMemberResolver(query, sheetId)([])
    if (!allowed.size) return []
    const candidates = await query<{ id: string; name: string }>(
      `SELECT u.id, u.name FROM users u
       JOIN user_orgs member ON member.user_id = u.id AND member.org_id = $2 AND member.is_active
       WHERE u.id = ANY($1::text[]) AND u.is_active AND ${visibleUserPredicate('u')} AND u.name IS NOT NULL`,
      [[...allowed], tenant],
    )
    const tenantMatchIds = candidates.rows.filter(row => matchesDirectoryPinyin(row.name, key, true)).map(row => row.id)
    return resolvePersonAssignableDirectory(query, sheetId, [], async () => allowed, { search, limit, tenantMatchIds })
  }).catch(() => null)
}

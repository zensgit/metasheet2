import type { Request } from 'express'
import { visibleUserPredicate } from '../admin/user-visibility'
import { isSheetAccessCandidatePinyinEnabled } from '../config/flags'
import { directoryPinyinKey, matchesDirectoryPinyin } from '../services/directory-pinyin'
import type { MultitableCapabilities } from './access'
import {
  listSheetPermissionCandidates,
  loadCandidateUserEligibilityMap,
  mergeSheetPermissionCandidateMatches,
  resolveSheetCapabilitiesForAccess,
  type QueryFn,
} from './permission-service'
import { readMultitablePinyinSession } from './pinyin-directory-session'
import { loadDatabaseFreshRecoveryAccess } from './recovery-authorization-stability'

type SearchDb = {
  query: QueryFn
  transaction<T>(work: (client: { query: QueryFn }) => Promise<T>): Promise<T>
}

const FETCH_SIZE = 200

async function phoneticUserMatches(query: QueryFn, actorId: string, orgId: string, key: string, limit: number) {
  // Each row has a nonempty user_name and is active, so this is the canonical user order.
  await query(`DECLARE sheet_access_names NO SCROLL CURSOR FOR
    SELECT u.id, u.name FROM users u
      JOIN user_orgs member ON member.user_id = u.id AND member.org_id = $1 AND member.is_active
     WHERE u.is_active AND ${visibleUserPredicate('u')}
       AND octet_length(u.name) > char_length(u.name)
       AND EXISTS (
         SELECT 1 FROM user_orgs membership JOIN users actor ON actor.id = membership.user_id
         WHERE membership.org_id = $1 AND membership.user_id = $2 AND membership.is_active
           AND actor.is_active AND ${visibleUserPredicate('actor')}
       )
     ORDER BY u.name, u.id`, [orgId, actorId])
  const matches: string[] = []
  while (matches.length < limit) {
    const result = await query(`FETCH FORWARD ${FETCH_SIZE} FROM sheet_access_names`)
    const rows = result.rows as { id: string; name: string }[]
    const eligible = await loadCandidateUserEligibilityMap(query, rows.map(row => row.id))
    for (const row of rows) {
      if (eligible.get(row.id) && matchesDirectoryPinyin(row.name, key, true)) matches.push(row.id)
      if (matches.length === limit) break
    }
    if (rows.length < FETCH_SIZE) break
  }
  await query('CLOSE sheet_access_names')
  return matches
}

/** Only the access administration and form-share HTTP pickers opt in. */
export async function searchSheetAccessCandidates(
  db: SearchDb,
  req: Request,
  capabilities: Pick<MultitableCapabilities, 'canManageSheetAccess'>,
  sheetId: string,
  params: { q: string; limit: number; formShare?: true },
) {
  // authenticatedTenantId is stamped during JWT verification, before the legacy tenant header fallback.
  const actorId = req.user?.id?.toString().trim()
  const literalParams = { q: params.q, limit: params.limit }
  const key = isSheetAccessCandidatePinyinEnabled() && capabilities.canManageSheetAccess
    ? directoryPinyinKey(params.q) : null
  if (!key || !actorId || !req.authenticatedTenantId
    || process.env.RBAC_TOKEN_TRUST === 'true' || process.env.RBAC_TOKEN_TRUST === '1') {
    return listSheetPermissionCandidates(db.query.bind(db), sheetId, literalParams)
  }
  return db.transaction(async ({ query }) => {
    await query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const literal = await listSheetPermissionCandidates(query, sheetId, literalParams)
    const session = await readMultitablePinyinSession(req, actorId, query)
    if (!session) return literal
    const access = await loadDatabaseFreshRecoveryAccess(query, actorId)
    const { capabilities: current, sheetLiveness } = await resolveSheetCapabilitiesForAccess(query, sheetId, {
      ...access,
      authenticatedTenantId: session.orgId,
    })
    if (sheetLiveness !== 'live' || !current.canManageSheetAccess || (params.formShare && !current.canManageViews)) {
      return literal
    }
    const phonetic = await phoneticUserMatches(query, actorId, session.orgId, key, params.limit)
    return mergeSheetPermissionCandidateMatches(query, sheetId, literal, phonetic, params.limit)
  })
}

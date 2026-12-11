import { visibleUserPredicate } from '../admin/user-visibility'
import type { CommentMentionSearchOptions } from '../di/identifiers'
import { poolManager } from '../integration/db/connection-pool'
import { APPROVAL_PROJECTION_BASE_ID } from '../multitable/approval-projection-constants'
import { isElearningProjectionSheetIdCandidate } from '../multitable/elearning-projection-constants'
import { SHEET_READ_PERMISSION_CODES, type QueryFn } from '../multitable/permission-service'
import { resolveDatabaseRecoverySheetAuthority } from '../multitable/recovery-authorization-stability'
import { readStrictPrincipal } from '../rbac/strict-principal'
import { directoryPinyinKey, matchesDirectoryPinyin } from './directory-pinyin'

type MentionUser = { id: string; name: string; email: string }
const NAME_BATCH_SIZE = 128

async function canReadAsCurrentUser(query: QueryFn, sheetId: string, userId: string): Promise<boolean> {
  if (!await readStrictPrincipal(query, userId)) return false
  const { capabilities } = await resolveDatabaseRecoverySheetAuthority(query, sheetId, userId)
  return capabilities.canRead
}

/** Direct user grants take precedence over group and role grants in loadSheetPermissionScopeMap.
 * On an ordinary sheet, a positive direct read alone grants read (applyContextSheetReadGrant).
 * Projection and row-gated sheets need a different proof and have no phonetic expansion here. */
export async function additionalCommentMentionRows(
  sheetId: string,
  resolveScope: NonNullable<CommentMentionSearchOptions['resolvePhoneticScope']>,
  query: string,
  literalIds: string[],
  remaining: number,
): Promise<MentionUser[]> {
  const key = directoryPinyinKey(query)
  if (!key || remaining <= 0 || isElearningProjectionSheetIdCandidate(sheetId)) return []
  return poolManager.get().transaction(async (tx) => {
    await tx.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const scope = await resolveScope(tx.query)
    if (!scope) return []
    // Recheck the route's actor against current database grants in the candidate snapshot.
    if (!await canReadAsCurrentUser(tx.query, sheetId, scope.actorId)) return []
    // The cursor scans only direct readers with both memberships proven. FETCH bounds memory
    // without dropping matches that sort after the first page. Only selected IDs get email.
    await tx.query(
      `DECLARE comment_mention_names NO SCROLL CURSOR FOR
       SELECT candidate.id, candidate.name
       FROM users candidate
       JOIN user_orgs member ON member.user_id = candidate.id AND member.org_id = $2 AND member.is_active
       WHERE candidate.is_active AND ${visibleUserPredicate('candidate')}
         AND candidate.name IS NOT NULL AND candidate.id <> ALL($4::text[])
         AND EXISTS (
           SELECT 1 FROM user_orgs membership JOIN users actor ON actor.id = membership.user_id
           WHERE membership.user_id = $3 AND membership.org_id = $2 AND membership.is_active
             AND actor.is_active AND ${visibleUserPredicate('actor')}
         )
         AND EXISTS (
           SELECT 1 FROM spreadsheet_permissions sp JOIN meta_sheets sheet ON sheet.id = sp.sheet_id
           WHERE sheet.id = $1 AND sheet.deleted_at IS NULL
             AND sheet.row_level_read_permissions_enabled IS FALSE
             AND sheet.base_id IS DISTINCT FROM $5
             AND sp.subject_type = 'user' AND sp.subject_id = candidate.id
             AND sp.perm_code = ANY($6::text[])
         )
       ORDER BY candidate.id`,
      [sheetId, scope.orgId, scope.actorId, literalIds, APPROVAL_PROJECTION_BASE_ID, [...SHEET_READ_PERMISSION_CODES]],
    )
    const matched: string[] = []
    while (matched.length < remaining) {
      const page = await tx.query<{ id: string; name: string }>(`FETCH FORWARD ${NAME_BATCH_SIZE} FROM comment_mention_names`)
      for (const row of page.rows) {
        if (!matchesDirectoryPinyin(row.name, key, true)) continue
        // A positive direct grant is a cheap SQL prefilter. Confirm the hit with the sheet's
        // actual read resolver in this snapshot, using the candidate's current database identity.
        if (await canReadAsCurrentUser(tx.query, sheetId, row.id)) matched.push(row.id)
        if (matched.length === remaining) break
      }
      if (page.rows.length < NAME_BATCH_SIZE) break
    }
    if (!matched.length) return []
    const users = await tx.query<MentionUser>(
      `SELECT id, name, coalesce(email, '') AS email FROM users WHERE id = ANY($1::text[]) ORDER BY id`,
      [matched],
    )
    return users.rows
  })
}

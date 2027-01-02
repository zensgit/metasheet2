import { isMultiOrgStrict } from '../org/multi-org-mode'
import type { ObjectOrgQuery } from '../org/object-org'
import { assertPrincipals } from '../org/principal-wall'
import { CrossOrgReferenceError } from '../org/reference-wall'
import { isPlainObject, normalizeJson, normalizeJsonArray } from './field-codecs'

/** An edit carries over existing names. In a list that comes back people who have left may stay. A creation checks everybody. */
export async function assertFormSharePrincipals(
  query: ObjectOrgQuery, sheetId: string, config: unknown, stored?: { config: unknown } | { viewId: string } | { restored: true },
): Promise<void> {
  if (!isMultiOrgStrict()) return
  const form = normalizeJson(config).publicForm
  if (!isPlainObject(form)) return
  const userIds = normalizeJsonArray(form.allowedUserIds)
  const groupIds = normalizeJsonArray(form.allowedMemberGroupIds)
  if (!userIds.length && !groupIds.length) return

  // An unlocked snapshot may still contain names another writer has since removed.
  let previousConfig = stored && 'config' in stored ? stored.config : undefined
  if (stored && 'viewId' in stored) {
    const { rows } = await query('SELECT sheet_id, config FROM meta_views WHERE id = $1 FOR NO KEY UPDATE', [stored.viewId])
    const row = rows[0] as { sheet_id: string; config: unknown } | undefined
    if (row && row.sheet_id !== sheetId) throw new CrossOrgReferenceError()
    previousConfig = row?.config
  }
  const previous = normalizeJson(previousConfig).publicForm
  const prior = isPlainObject(previous) ? previous : {}
  const users = new Set(normalizeJsonArray(prior.allowedUserIds))
  const groups = new Set(normalizeJsonArray(prior.allowedMemberGroupIds))
  const named = {
    userIds: userIds.filter(id => !users.has(id)),
    groupIds: groupIds.filter(id => !groups.has(id)),
  }
  await assertPrincipals(query, { sheetId }, named, stored && 'restored' in stored ? named : {})
}

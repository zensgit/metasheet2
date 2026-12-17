import { createHmac, timingSafeEqual } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { transaction } from '../db/pg'
import { resolveRuntimeJwtSecret } from '../security/auth-runtime-config'
import { secretManager } from '../security/SecretManager'
import { activeMembers, actorQuery } from './members'
import { groupOptions, prepareGroups, type Relations } from './phone-groups'
import { parseEdit, previewImpact, validRule, type Settings } from './phone-policy'
import { phoneRelations } from './phone-relations'
import { parseGroups, validId } from './phone-selectors'

export class PhoneSettingsError extends Error {
  constructor(readonly status: number, code: string) { super(code) }
}

export async function phoneSettings(
  org: string, actor: string, method: string, query: Record<string, unknown>, body: unknown,
) {
  const read = method === 'GET' || method === 'HEAD'
  const saving = method === 'PUT'
  const parsed = read ? null : parseEdit(body, saving)
  const catalogue = read && query.scope === 'groups'
  if (Object.keys(query).some(key => !read || key !== (catalogue ? 'scope' : 'memberId'))
    || (query.memberId !== undefined && !validId(query.memberId)) || (!read && !parsed)) {
    throw new PhoneSettingsError(400, 'INVALID_PHONE_SETTINGS')
  }
  const edit = parsed?.edit
  const proposed = edit && 'groups' in edit ? edit.groups : undefined
  const personal = edit && 'memberId' in edit ? edit : undefined
  const target = personal?.memberId ?? (validId(query.memberId) ? query.memberId : undefined)
  const named = personal?.rule?.viewers.map(v => v.id) ?? []
  return transaction(async client => {
    // The card owner, current administrator and the preview audience share a snapshot.
    await client.query('SET TRANSACTION ISOLATION LEVEL SERIALIZABLE')
    // Hold these rows through the contact insert, including when there was nothing for a purge to delete.
    const subjects = [actor, target, personal?.viewerId, ...named].filter(id => id !== undefined)
    const access = await client.query(`WITH members AS (
      ${activeMembers} AND u.id = ANY($3::text[]) ORDER BY u.id ${saving ? 'FOR SHARE OF u,m' : ''}
    ) ${actorQuery(saving)}`, [org, actor, subjects])
    if (!access.rows[0]?.manager) throw new PhoneSettingsError(403, 'FORBIDDEN')

    const state = await client.query(`WITH members AS (${activeMembers})
      SELECT COALESCE(p.version,0) AS version, COALESCE(p.group_default,p.default_level,'hidden') AS "defaultLevel",
        c.directory_phone IS NOT NULL AS published, c.phone_rule AS rule,
        p.version IS NULL AND EXISTS (SELECT 1 FROM directory_member_contacts d WHERE d.org_id=$1
          AND (d.directory_phone IS NOT NULL OR d.phone_rule IS NOT NULL)) AS incomplete,
        ARRAY(SELECT id FROM members ORDER BY id) AS audience,
        COALESCE(p.group_rules,'[]'::jsonb) AS groups, p.group_bindings AS bindings,
        CASE WHEN $3::boolean OR p.group_rules <> '[]'::jsonb THEN (${phoneRelations()}) END AS relations,
        ARRAY(SELECT d.user_id FROM directory_member_contacts d JOIN members m ON m.id=d.user_id
          WHERE d.org_id=$1 AND d.directory_phone IS NOT NULL AND d.phone_rule IS NULL ORDER BY d.user_id) AS inheriting
      FROM (VALUES (1)) AS seed(n)
      LEFT JOIN directory_phone_policies p ON p.org_id=$1
      LEFT JOIN directory_member_contacts c ON c.org_id=$1 AND c.user_id=$2`, [org, target ?? null, catalogue || !!proposed])
    const { version, defaultLevel, published, rule, audience, inheriting } = state.rows[0]
    const members = new Set<string>(audience)
    const withdrawing = personal?.phone === null && isDeepStrictEqual(personal.rule, rule)
    if ((target && !members.has(target)) || (personal?.viewerId && !members.has(personal.viewerId))
      || (!withdrawing && named.some(id => !members.has(id)))) {
      throw new PhoneSettingsError(404, 'MEMBER_NOT_FOUND')
    }
    if (state.rows[0].incomplete || !validRule(rule)) throw new PhoneSettingsError(503, 'PHONE_SETTINGS_UNAVAILABLE')
    const groups = parseGroups(state.rows[0].groups)
    if (!groups) throw new PhoneSettingsError(503, 'PHONE_SETTINGS_UNAVAILABLE')
    const relations: Relations = state.rows[0].relations
    const bindings: Record<string, string> = state.rows[0].bindings ?? {}
    const before = groups.length ? prepareGroups(groups, relations, bindings) : undefined
    const current: Settings = { version, defaultLevel, published, rule }
    if (catalogue) {
      const unresolved = before ? inheriting.filter(before.unresolved).length : 0
      return { version, groups, ...groupOptions(relations, bindings), unresolved: unresolved || (before && !before.valid ? 1 : 0) }
    }
    if (!edit) {
      const viewers = current.rule?.viewers ?? []
      if (viewers.length && viewers.every(viewer => !members.has(viewer.id))) {
        return { ...current, allViewersUnavailable: true }
      }
      return current
    }
    if (version !== edit.version) throw new PhoneSettingsError(409, 'PHONE_SETTINGS_CHANGED')
    const after = proposed ? prepareGroups(proposed, relations) : before
    if (proposed && !after?.valid) {
      if (saving) throw new PhoneSettingsError(409, 'PHONE_SETTINGS_CHANGED')
      throw new PhoneSettingsError(404, 'MEMBER_NOT_FOUND')
    }
    const reconfirm = proposed && after ? Object.keys(after.bindings)
      .filter(k => k !== 'source' && bindings[k] && bindings[k] !== after.bindings[k]).length : 0
    const impact = {
      ...previewImpact(current, edit, audience, inheriting, before, after),
      ...(reconfirm ? { reconfirm } : {}),
    }
    const secret = resolveRuntimeJwtSecret(secretManager.get('JWT_SECRET', { required: false }))
    const proof = createHmac('sha256', secret).update('employee-directory:phone-preview:v1:')
      .update(JSON.stringify([org, actor, current, audience, inheriting, relations, groups, edit, impact])).digest('hex')
    if (!saving) return { ...impact, proof }
    if (!parsed?.proof || !timingSafeEqual(Buffer.from(proof), Buffer.from(parsed.proof))) {
      throw new PhoneSettingsError(409, 'PHONE_SETTINGS_CHANGED')
    }

    const nextGroups = proposed ?? groups
    const nextLevel = 'defaultLevel' in edit ? edit.defaultLevel : defaultLevel
    const next = await client.query(`INSERT INTO directory_phone_policies AS p
      (org_id,version,default_level,group_rules,group_bindings,group_default)
      VALUES ($1,1,$2,$4,$5,$6) ON CONFLICT (org_id) DO UPDATE
      SET version = p.version + 1, default_level = EXCLUDED.default_level, group_default = EXCLUDED.group_default,
        group_rules = EXCLUDED.group_rules, group_bindings = EXCLUDED.group_bindings
      WHERE p.version=$3 RETURNING version`, [org, nextGroups.length ? 'hidden' : nextLevel, version,
      JSON.stringify(nextGroups), proposed ? after?.bindings : bindings, nextGroups.length ? nextLevel : null])
    if (!next.rowCount) throw new PhoneSettingsError(409, 'PHONE_SETTINGS_CHANGED')
    let operation = proposed ? 'groups' : 'default'
    if ('memberId' in edit) {
      operation = edit.phone === undefined ? 'rule' : edit.phone === null ? 'withdraw' : 'publish'
      await client.query(`INSERT INTO directory_member_contacts AS c (org_id, user_id, directory_phone, phone_rule)
        VALUES ($1,$2,$3,$4) ON CONFLICT (user_id,org_id) DO UPDATE SET
          directory_phone = CASE WHEN $5 THEN EXCLUDED.directory_phone ELSE c.directory_phone END,
          phone_rule = EXCLUDED.phone_rule`, [org, edit.memberId, edit.phone ?? null, edit.rule, edit.phone !== undefined])
    }
    await client.query(`INSERT INTO directory_phone_changes
      (org_id,version,actor_id,member_id,operation,expanded,reduced) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
      [org, next.rows[0].version, actor, target ?? null, operation, impact.expanded, impact.reduced])
    return { saved: true, version: next.rows[0].version }
  })
}

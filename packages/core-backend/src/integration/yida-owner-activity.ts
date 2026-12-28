import { normalizeLoginIdentifier } from '../auth/login-identifier'
import { ACTIVE_ORG_MEMBERS } from '../org/org-membership'
import { membershipAtHomeSql } from '../org/org-membership-at-home'
import { AutomationActorAuthorityError } from './automation-live-authority'
import { YIDA_CONFIG_ACTIONS } from './yida-config-actions'
import { lockYidaInitializationSlot, YidaInitializationError, type YidaInitializationDatabase } from './yida-initialization-bootstrap'
import type { YidaInitializationActor } from './yida-initialization-runtime'
import { lockYidaOperator, YIDA_OPERATE_PERMISSION, yidaOwnerRoleEnabled } from './yida-owner-identity'

// Directory admission can copy an identifier into users.name. Collect every
// linked account without multiplying the roster or the last 100 actions.
const nameFields = `u.name, ARRAY[u.id, u.username, u.email, u.mobile] || ARRAY(
  SELECT normalized_value FROM user_login_aliases WHERE user_id=u.id
  UNION ALL
  SELECT unnest(ARRAY[d.id::text, d.external_user_id, d.open_id, d.union_id])
    FROM directory_account_links l JOIN directory_accounts d ON d.id=l.directory_account_id
    WHERE l.local_user_id=u.id
) AS identifiers`

function displayName({ name, identifiers }: Record<string, unknown>): string | null {
  if (typeof name !== 'string' || !name.trim() || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(name) || !Array.isArray(identifiers)) return null
  const visible = Array.from(name.trim()).slice(0, 128).join('')
  const candidates = [normalizeLoginIdentifier(name), normalizeLoginIdentifier(visible)]
  return identifiers.some(id => candidates.includes(normalizeLoginIdentifier(id))) ? null : visible
}

// Read-only exception for live platform administrators. It cannot produce an
// identity for a write. Look up names at display time, scoped to this org.
export function readYidaOwnerActivity(database: YidaInitializationDatabase, operator: YidaInitializationActor, signal: AbortSignal) {
  return database.transaction(async trx => {
    if (!yidaOwnerRoleEnabled()) throw new YidaInitializationError('DISABLED')
    // Like target history, discard any subject version initialized by admission.
    await trx.query('SAVEPOINT yida_activity')
    const membership = await lockYidaOperator(trx, operator).catch(error => {
      if (error instanceof AutomationActorAuthorityError && error.code === 'AUTOMATION_ACTOR_AUTHORITY_DENIED') {
        throw new YidaInitializationError('DENIED')
      }
      throw new YidaInitializationError('UNAVAILABLE')
    })
    if (!membership) throw new YidaInitializationError('DENIED')
    const { tenantId, member, platformAdmin } = membership
    await lockYidaInitializationSlot(trx)
    const anchor = await trx.query(`SELECT 1 FROM integration_yida_initialization_anchor
      WHERE slot=1 AND tenant_id=$1 AND workspace_id IS NULL`, [tenantId])
    if (anchor.rows.length !== 1) throw new YidaInitializationError('DENIED')
    if (!member && !platformAdmin) {
      await trx.query('ROLLBACK TO SAVEPOINT yida_activity')
      return null
    }
    // Count appointments once per person, including distinct people who share
    // a display name. The roster itself is never used to grant admission.
    const roster = await trx.query(`SELECT ${nameFields} ${ACTIVE_ORG_MEMBERS}
      AND uo.org_id=$1 AND ${membershipAtHomeSql('uo.user_id', 'uo.org_id')}
      AND EXISTS (SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_id=ur.role_id
        WHERE ur.user_id=u.id AND btrim(rp.permission_code)=$2)
      ORDER BY u.name, u.id`, [tenantId, YIDA_OPERATE_PERMISSION])
    const recent = await trx.query(`SELECT a.created_at, a.action, a.outcome, t.slot, ${nameFields}
      FROM integration_yida_config_actions a
      LEFT JOIN integration_yida_approved_target t ON t.tenant_id=a.tenant_id AND t.owner_id=a.owner_id AND t.target_ref=a.target_ref
      LEFT JOIN users u ON u.id=a.operator_id AND EXISTS (SELECT 1 FROM user_orgs m
        WHERE m.user_id=u.id AND m.org_id=a.tenant_id AND m.is_active AND ${membershipAtHomeSql('m.user_id', 'm.org_id')})
      WHERE a.tenant_id=$1 ORDER BY a.created_at DESC, a.id DESC LIMIT 100`, [tenantId])
    await trx.query('ROLLBACK TO SAVEPOINT yida_activity')
    if (signal.aborted) throw new YidaInitializationError('CANCELLED')
    return {
      isMember: member,
      members: roster.rows.map(row => displayName(row) ?? '未命名成员'),
      entries: recent.rows.map(row => {
        const action = YIDA_CONFIG_ACTIONS.find(key => key === row.action)
        if (!action || !(row.created_at instanceof Date) || !['started', 'committed'].includes(String(row.outcome))
          || (row.slot !== null && !Number.isSafeInteger(row.slot))) throw new YidaInitializationError('UNAVAILABLE')
        return { occurredAt: row.created_at.toISOString(), operatorName: displayName(row), action,
          form: row.slot === null ? null : `表单 ${row.slot}`, started: row.outcome === 'started' }
      }),
    }
  })
}

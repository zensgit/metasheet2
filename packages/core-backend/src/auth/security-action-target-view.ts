/**
 * What somebody sees of the directory account they are asked to confirm: its name, its departments and its enterprise.
 * Nothing is written, and whether they can confirm it is not said here; that is decided when they do.
 *
 * Who sees what: a member of the organization of the session sees a directory account of a connection that is in force
 * there. For a link (external_identity_bind) that is an account linked to them or to nobody; for the permission to sign
 * in (login_grant_enable) only an account linked to them. Every directory account they are not asked about answers as
 * one that does not exist (404): one of another organization, one that has left or whose connection is not in force,
 * and one that belongs to somebody else.
 */
import { transaction } from '../db/pg'
import { activeMemberInOrgSql } from '../org/org-membership'
import { isMultiOrgStrict } from '../org/multi-org-mode'
import { isSecurityActionPurpose, isSecurityActionPurposeAvailable } from './external-login-assurance'
import { resolveLinkTarget } from './security-action-directory-target'

const UUID_SHAPE = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i

export type SecurityActionTargetView = { name: string; departments: string[]; enterprise: string }

type TargetViewRefusal = { ok: false; status: number; code: string; details?: { fields: string[] } }

export async function readSecurityActionTargetView(
  session: { readonly userId: string; readonly orgId: string | null },
  named: { purpose?: unknown; connectionId?: unknown; directoryAccountId?: unknown },
): Promise<{ ok: true; view: SecurityActionTargetView } | TargetViewRefusal> {
  const { purpose } = named
  const idOf = (value: unknown): string | null => (typeof value === 'string' && UUID_SHAPE.test(value) ? value.toLowerCase() : null)
  const [connectionId, directoryAccountId] = [idOf(named.connectionId), idOf(named.directoryAccountId)]
  if (!isSecurityActionPurpose(purpose) || !connectionId || !directoryAccountId) {
    const fields = [
      ...(connectionId ? [] : ['connectionId']), ...(directoryAccountId ? [] : ['directoryAccountId']),
      ...(isSecurityActionPurpose(purpose) ? [] : ['purpose']),
    ]
    return { ok: false, status: 422, code: 'SECURITY_ACTION_INVALID_REQUEST', details: { fields } }
  }
  if (!isMultiOrgStrict() || !isSecurityActionPurposeAvailable(purpose)) {
    return { ok: false, status: 403, code: 'SECURITY_ACTION_PURPOSE_UNAVAILABLE' }
  }
  const { userId, orgId } = session
  if (orgId === null) return { ok: false, status: 409, code: 'SECURITY_ACTION_ORG_CONTEXT_REQUIRED' }
  // Authorization and display must read the same snapshot. A directory sync can otherwise replace
  // the connection or membership between resolving the account and reading its display fields.
  const view = await transaction(async (client) => {
    await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY')
    const target = await resolveLinkTarget(client, {
      userId, orgId, connectionId, directoryAccountId, targetIdentityId: null, expectedBindingRevision: null,
    })
    if (!target.ok) return null
    // Only binding may name an unlinked account. Old department memberships must not expose
    // a different directory, even if the two directories happen to belong to one organization.
    const { rows } = await client.query(
      `SELECT a.name, COALESCE(NULLIF(btrim(i.config->>'corpName'), ''), i.name) AS enterprise,
              ARRAY(SELECT DISTINCT COALESCE(d.full_path, d.name) AS department
                      FROM directory_account_departments ad JOIN directory_departments d ON d.id = ad.directory_department_id
                     WHERE ad.directory_account_id = a.id AND d.integration_id = a.integration_id AND d.is_active
                     ORDER BY department) AS departments
         FROM directory_accounts a
         JOIN directory_integrations i ON i.id = a.integration_id AND i.status = 'active'
         LEFT JOIN directory_account_links l ON l.directory_account_id = a.id AND l.link_status = 'linked'
        WHERE a.id = $1::uuid AND (l.local_user_id = $2 OR ($3::boolean AND l.id IS NULL))
          AND ${activeMemberInOrgSql('$2::text', 'i.org_id')}`,
      [directoryAccountId, userId, purpose === 'external_identity_bind'],
    )
    const row = rows[0] as SecurityActionTargetView | undefined
    return row ? { name: row.name, departments: row.departments, enterprise: row.enterprise } : null
  })
  return view ? { ok: true, view } : { ok: false, status: 404, code: 'SECURITY_ACTION_CONNECTION_NOT_PERMITTED' }
}

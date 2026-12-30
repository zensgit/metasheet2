/**
 * R-69 1b-ii — the LIVE principal check behind the `run_integration_job` port call (ADR
 * adr-automation-pipeline-bridge-20261103 §6.1 ①③, §6.2, §6.4; design baseline v2.3 §10.2.2 ②).
 *
 * Core builds the port's principal context from a committed READ COMMITTED transaction that locks the bound
 * principal's authority rows FOR SHARE in the order automation-live-authority.ts established
 * (user_roles → role_permissions → user_permissions → users → user_orgs), then COMMITS, then calls the port —
 * the locks never span the port call (the accepted revoke-after-commit window, same as the YiDa runtimes).
 *
 * WHAT IS DECIDED HERE (and only here): membership and the automation capability —
 *   - the `users` row exists, is active and passes the authentication gate;
 *   - `user_orgs` has EXACTLY ONE active row for (principalId, binding.tenantId) — the tenant is DERIVED from the
 *     binding by this rule, never read from a header or a request field;
 *   - canManageAutomation: platform admin (an `admin` row in user_roles) or any `workflow:all|write|create|execute`
 *     code — the same rule the rule-create route applies (multitable/access.ts).
 * WHAT IS NOT DECIDED HERE: the job permission itself (PULL ladder or legacy `integration:write/admin`,
 * `requireTableActionAccess`). That stays in the plugin's governed entry — ONE chain, two callers (ADR §2 ③);
 * core only hands it the SAME permission codes the HTTP path would carry.
 *
 * PERMISSION CODES come from the request path's own resolver, `listUserPermissions(userId, runQuery)` on the
 * transaction (rbac/service.ts): `user_permissions ∪ role_permissions ∪ users.permissions`, then the namespace
 * admission filter — so a stock-prep code granted directly (not via a role + the enabled `stock-prep`
 * namespace) is dropped on the port exactly as on HTTP (R-66 ③). NOT the unfiltered union of
 * assertAutomationIntegrationActor, and NOT that function's admin/integration:admin gate (narrower than §6.1 ②).
 *
 * `role` / `roles`: the plugin's `hasPermission` reads `role:${user.role}` and `role:${roles[i]}`; admin is
 * derived from the LOCKED user_roles rows (never users.is_admin), the fallback role is the users row's own.
 *
 * OUTCOMES are closed and values-free: `principal_unauthorized` (definite: inactive / no single membership /
 * no automation capability — never retried) vs `authority_unavailable` (the read itself failed — retryable).
 */
import type { IntegrationRunPrincipalContext, IntegrationRunPrincipalUser } from '../core/integration-run-port'
import { evaluateUserAuthenticationGate } from '../auth/user-activation'
import { activeMemberInOrgSql, type OrgQuery } from '../org/org-membership'
import { membershipAtHomeSql } from '../org/org-membership-at-home'
import { listUserPermissions, type RbacPermissionQueryFn } from '../rbac/service'
import type { Queryable } from '../multitable/automation-durable-dispatcher'

type Binding = { principalId: string; tenantId: string }
type MemberTransaction = <T>(work: (trx: { query: RbacPermissionQueryFn }) => Promise<T>) => Promise<T>

export type IntegrationRunPrincipalResolution =
  | { ok: true; user: IntegrationRunPrincipalUser }
  | { ok: false; reason: 'principal_unauthorized' | 'authority_unavailable' }

const AUTOMATION_CAPABILITY_CODES: ReadonlySet<string> = new Set(['workflow:all', 'workflow:write', 'workflow:create', 'workflow:execute'])

function codesOf(rows: Array<Record<string, unknown>>, column: string): string[] {
  return rows.flatMap((row) => (typeof row[column] === 'string' && (row[column] as string).trim() ? [(row[column] as string).trim()] : []))
}

async function lockMemberRows(trx: { query: RbacPermissionQueryFn }, binding: Binding) {
  const users = (await trx.query(
    'SELECT id, role, is_active, activation_status, deleted_at, purged_at FROM users WHERE id = $1 FOR SHARE',
    [binding.principalId],
  )).rows as Array<Record<string, unknown>>
  const memberships = (await trx.query(
    `SELECT user_id, org_id, is_active FROM user_orgs WHERE user_id = $1 AND org_id = $2 AND ${membershipAtHomeSql('user_orgs.user_id', 'user_orgs.org_id')} ORDER BY org_id FOR SHARE`,
    [binding.principalId, binding.tenantId],
  )).rows as Array<Record<string, unknown>>
  return { users, memberships }
}

/** The error of a run without an owner in the organization it acts for, and the refusal of a retry or resume of it. */
export const RULE_OWNER_NOT_IN_ORGANIZATION_MESSAGE =
  'RULE_OWNER_NOT_IN_ORGANIZATION: the owner of this rule is not an active member of the active organization of its sheet. Nothing was sent or written.'

/** The error of a run whose owner could not be looked up. */
export const RULE_OWNER_UNAVAILABLE_MESSAGE =
  'RULE_OWNER_UNAVAILABLE: whether the owner of this rule is an active member of the organization of its sheet could not be checked. Nothing was sent or written.'

/**
 * The organization a rule on this sheet acts for with this person as its owner: that of the sheet, when it is active and
 * the person is an active member of it. Null otherwise. Asked in strict mode only.
 */
export async function memberOrgOfSheet(query: OrgQuery, sheetId: string, userId: string | null | undefined): Promise<string | null> {
  if (!userId) return null
  const { rows } = await query(
    `SELECT b.org_id FROM meta_sheets s
       JOIN meta_bases b ON b.id = s.base_id
       JOIN orgs o ON o.org_id = b.org_id AND o.status = 'active'
      WHERE s.id = $1 AND ${activeMemberInOrgSql('$2::text', 'b.org_id')}`,
    [sheetId, userId],
  )
  return (rows[0] as { org_id: string } | undefined)?.org_id ?? null
}

type MemberRows = Awaited<ReturnType<typeof lockMemberRows>>

function activeMember({ users, memberships }: MemberRows, binding: Binding, isAdmin: boolean) {
  const user = users[0]
  if (users.length !== 1 || user?.id !== binding.principalId || user.is_active !== true) return null
  const role = isAdmin ? 'admin' : typeof user.role === 'string' ? user.role : null
  const gate = evaluateUserAuthenticationGate({
    role,
    is_active: user.is_active,
    activation_status: typeof user.activation_status === 'string' ? user.activation_status : null,
    deleted_at: user.deleted_at as never,
    purged_at: user.purged_at as never,
  })
  if (gate !== null || memberships.length !== 1 || memberships[0]?.user_id !== binding.principalId
    || memberships[0]?.org_id !== binding.tenantId || memberships[0]?.is_active !== true) return null
  return { role }
}

export async function checkConnectionOwnerMembershipOnTransaction(
  trx: { query: RbacPermissionQueryFn },
  binding: Binding,
): Promise<'principal_unauthorized' | null> {
  return activeMember(await lockMemberRows(trx, binding), binding, false) ? null : 'principal_unauthorized'
}

/** A shared connection lends the owner's data identity, never their automation or integration rights. */
export async function checkConnectionOwnerMembership(
  transaction: MemberTransaction | undefined,
  binding: Binding,
): Promise<'principal_unauthorized' | 'authority_unavailable' | null> {
  if (!transaction) return 'authority_unavailable'
  try {
    return await transaction(async (trx) => {
      await trx.query('SET TRANSACTION ISOLATION LEVEL READ COMMITTED')
      return checkConnectionOwnerMembershipOnTransaction(trx, binding)
    })
  } catch {
    return 'authority_unavailable'
  }
}

/**
 * Resolve the bound principal on `trx` (an OPEN read-committed transaction the caller commits right after).
 * The caller passes a `runQuery` wrapper of the same transaction for the RBAC resolver.
 */
export async function resolveIntegrationRunPrincipalOnTransaction(
  trx: Queryable,
  binding: Binding,
): Promise<IntegrationRunPrincipalResolution> {
  let roles: Array<Record<string, unknown>>
  let memberRows: MemberRows
  let permissions: string[]
  try {
    // Lock order (automation-live-authority.ts): user_roles → role_permissions → user_permissions → users → user_orgs.
    roles = (await trx.query('SELECT role_id FROM user_roles WHERE user_id = $1 ORDER BY role_id FOR SHARE', [binding.principalId])).rows
    const roleIds = [...new Set(codesOf(roles, 'role_id'))].sort()
    if (roleIds.length > 0) {
      await trx.query('SELECT role_id, permission_code FROM role_permissions WHERE role_id = ANY($1::text[]) ORDER BY role_id, permission_code FOR SHARE', [roleIds])
    }
    await trx.query('SELECT permission_code FROM user_permissions WHERE user_id = $1 ORDER BY permission_code FOR SHARE', [binding.principalId])
    memberRows = await lockMemberRows(trx, binding)
    // The request path's resolver, on THIS transaction (namespace-admission filtered, uncached).
    permissions = await listUserPermissions(binding.principalId, (sqlText, params) => trx.query(sqlText, params))
  } catch {
    return { ok: false, reason: 'authority_unavailable' }
  }

  const isAdmin = roles.some((row) => row.role_id === 'admin')
  const member = activeMember(memberRows, binding, isAdmin)
  if (!member) return { ok: false, reason: 'principal_unauthorized' }
  const codes = [...new Set(permissions.map((code) => String(code).trim()).filter(Boolean))].sort()
  const canManageAutomation = isAdmin || codes.some((code) => AUTOMATION_CAPABILITY_CODES.has(code))
  if (!canManageAutomation) return { ok: false, reason: 'principal_unauthorized' }

  return {
    ok: true,
    user: {
      id: binding.principalId,
      permissions: codes,
      roles: isAdmin ? ['admin'] : [],
      role: member.role,
      tenantId: binding.tenantId,
    },
  }
}

/**
 * The port's principal context for ONE job unit (ADR §6.4): exactly the six request-shaped fields the plugin's
 * governed chain reads. `authenticatedTenantId` and `user.tenantId` are the binding's tenant BY DERIVATION
 * (the membership rule above); `query` / `params` are empty (no request, no header, no tenant steering) so
 * `isTenantlessPlatformAdmin` is false by construction and `collectExplicitTenantIds` is empty; the project
 * number rides in `body.parameters` where the governed chain reads it.
 */
export function buildIntegrationRunPrincipalContext(
  user: IntegrationRunPrincipalUser,
  body: Record<string, unknown>,
): IntegrationRunPrincipalContext {
  const principal: IntegrationRunPrincipalUser = {
    id: user.id,
    permissions: [...user.permissions],
    roles: [...user.roles],
    role: user.role,
    tenantId: user.tenantId,
  }
  return {
    user: principal,
    authUser: principal,
    authenticatedTenantId: user.tenantId,
    query: {},
    params: {},
    body,
  }
}

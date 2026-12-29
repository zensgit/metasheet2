import type { ResolvedRequestAccess } from './access'
import { fenceOrgOf, isSheetInsideFence } from '../org/object-org'
import { loadDatabaseFreshRecoveryAccess } from './recovery-authorization-stability'
import type { Request } from 'express'
import { isApiTokenBearer } from './oapi-read-allowlist'
import type { QueryFn } from './permission-service'

export type BusinessAssistantMode = 'inherit' | 'disabled'

export function isBusinessAssistantEnabled(): boolean {
  return process.env.BUSINESS_ASSISTANT_ENABLED === 'true'
}

export async function readBusinessAssistantMode(query: QueryFn, sheetId: string): Promise<BusinessAssistantMode | null> {
  const { rows } = await query(
    'SELECT business_assistant_disabled FROM meta_sheets WHERE id = $1 AND deleted_at IS NULL',
    [sheetId],
  )
  if (!rows.length) return null
  const disabled = (rows[0] as { business_assistant_disabled?: unknown }).business_assistant_disabled
  if (typeof disabled !== 'boolean') throw new Error('Business assistant policy is unavailable')
  return disabled ? 'disabled' : 'inherit'
}

export function assistantSessionUser(req: Request): string | undefined {
  if (req.apiTokenId || req.embedToken || isApiTokenBearer(req.headers.authorization)) return undefined
  const raw = req.user?.id ?? req.user?.sub ?? req.user?.userId
  return (typeof raw === 'string' || typeof raw === 'number') ? String(raw).trim() || undefined : undefined
}

/** Downstream view evaluation uses the session roles. Refuse stale broader claims before using them. */
export async function assistantSessionAuthorityCurrent(query: QueryFn, access: ResolvedRequestAccess): Promise<boolean> {
  const fresh = await loadDatabaseFreshRecoveryAccess(query, access.userId, access)
  if (!fresh.userId || (access.isAdminRole && !fresh.isAdminRole)) return false
  if (!fresh.isAdminRole && access.permissions.some(perm => !fresh.permissions.includes(perm))) return false
  if (!access.authenticatedTenantId) return fenceOrgOf(access) === undefined
  const membership = await query(
    'SELECT user_id FROM user_orgs WHERE user_id = $1 AND org_id = $2 AND is_active = TRUE',
    [access.userId, access.authenticatedTenantId],
  )
  return membership.rows.length > 0
}

/** Optional workbench affordance. The live item API independently checks both sources of authority. */
export async function findAssistantFollowUpGrid(query: QueryFn, sheetId: string, access: ResolvedRequestAccess) {
  if (!isBusinessAssistantEnabled() || !access.authenticatedTenantId || !access.userId) return undefined
  if (!await isSheetInsideFence(query, sheetId, access)) return undefined
  try {
    const result = await query(
      `SELECT t.view_id FROM business_assistant_follow_up_tables t
       JOIN meta_sheets s ON s.id = t.sheet_id AND s.deleted_at IS NULL AND NOT s.business_assistant_disabled
       JOIN user_orgs o ON o.org_id = t.tenant_id AND o.user_id = $3 AND o.is_active
       WHERE t.sheet_id = $1 AND t.tenant_id = $2`,
      [sheetId, access.authenticatedTenantId, access.userId],
    )
    const id = (result.rows[0] as {view_id?: unknown} | undefined)?.view_id
    return typeof id === 'string' ? id : undefined
  } catch { return undefined }
}

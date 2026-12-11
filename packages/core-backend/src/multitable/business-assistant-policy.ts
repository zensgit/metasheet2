import type { ResolvedRequestAccess } from './access'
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
  const fresh = await loadDatabaseFreshRecoveryAccess(query, access.userId)
  if (!fresh.userId || (access.isAdminRole && !fresh.isAdminRole)) return false
  if (!fresh.isAdminRole && access.permissions.some(perm => !fresh.permissions.includes(perm))) return false
  if (!access.authenticatedTenantId) return true
  const membership = await query(
    'SELECT user_id FROM user_orgs WHERE user_id = $1 AND org_id = $2 AND is_active = TRUE',
    [access.userId, access.authenticatedTenantId],
  )
  return membership.rows.length > 0
}

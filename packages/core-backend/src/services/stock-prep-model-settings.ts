import type { Request } from 'express'
import { z } from 'zod'
import { assistantSessionUser } from '../multitable/business-assistant-policy'
import type { QueryFn } from '../multitable/permission-service'
import { exactOrgId } from '../org/org-membership-at-home'

const modelId = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/)
const tokenCap = z.number().int().min(1).max(2_147_483_647).nullable()

// Only references to deployment-approved models belong here. Never store endpoints or credentials.
const settingsFields = z.object({
  defaultModel: modelId,
  quickModel: modelId.nullable(),
  chatModel: modelId.nullable(),
  fallbackModel: modelId.nullable(),
  dailyTokens: tokenCap,
  weeklyTokens: tokenCap,
}).strict()

export type QianSettings = Required<z.infer<typeof settingsFields>>

export const qianSettingsSchema = settingsFields.refine(
  (s): s is QianSettings => s.dailyTokens === null || s.weeklyTokens === null || s.dailyTokens <= s.weeklyTokens,
  { path: ['weeklyTokens'], message: 'Weekly token limit must cover the daily limit.' },
)

// Like org-profile, only a platform administrator in the signed session's
// current organization may manage its models. Lock the grant and membership
// in the same transaction as every change to the encrypted organization vault.
export async function isQianModelAdmin(req: Request, query: QueryFn): Promise<boolean> {
  const actor = assistantSessionUser(req)
  if (!actor || !/^Bearer \S+$/.test(req.headers.authorization ?? '')) return false
  const { role, roles } = req.user ?? {}
  if (role === 'disabled') return false
  if (role !== 'admin' && !(Array.isArray(roles) && roles.includes('admin'))) return false
  const org = exactOrgId(req.authenticatedTenantId)
  if (!org || (req.user?.tenantId && req.user.tenantId !== org)) return false
  const { rows } = await query(
    `SELECT 1 AS allowed FROM user_roles ur
       JOIN users u ON u.id = ur.user_id
       JOIN user_orgs m ON m.user_id = u.id AND m.org_id = $2 AND m.is_active IS TRUE
      WHERE ur.user_id = $1 AND ur.role_id = 'admin'
        AND u.is_active IS TRUE AND u.activation_status = 'activated' AND u.role <> 'disabled'
      ${['POST', 'PUT', 'DELETE'].includes(req.method) && !req.path?.endsWith('/test') ? 'FOR SHARE' : ''}`,
    [actor, org],
  )
  return rows.length === 1 && (rows[0] as { allowed?: unknown } | undefined)?.allowed === 1
}

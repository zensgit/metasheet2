import { randomUUID } from 'node:crypto'
import type { Request } from 'express'
import { z } from 'zod'
import { assistantSessionUser } from '../multitable/business-assistant-policy'
import type { QueryFn } from '../multitable/permission-service'

const settingsKey = 'stock_prep_model_settings'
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
export type QianSnapshot = { settings: QianSettings; revision: string; updatedAt: string | null }

export const qianSettingsSchema = settingsFields.refine(
  (s): s is QianSettings => s.dailyTokens === null || s.weeklyTokens === null || s.dailyTokens <= s.weeklyTokens,
  { path: ['weeklyTokens'], message: 'Weekly token limit must cover the daily limit.' },
)

const storedSettings = z.object({
  revision: z.string().uuid(),
  updatedAt: z.string().datetime(),
  actorId: z.string().trim().min(1).max(255),
  settings: qianSettingsSchema,
}).strict()

/**
 * Called after JWT and assistant session checks. Deployment administration
 * requires the live RBAC role (as in rbac/service.isAdmin). Table managers,
 * organization administrators and legacy role labels alone do not qualify.
 * On PUT the caller supplies the same transaction as writeQianSettings.
 */
export async function isQianModelAdmin(req: Request, query: QueryFn): Promise<boolean> {
  const actor = assistantSessionUser(req)
  if (!actor || !/^Bearer \S+$/.test(req.headers.authorization ?? '')) return false
  const { role, roles } = req.user ?? {}
  if (role === 'disabled') return false
  if (role !== 'admin' && !(Array.isArray(roles) && roles.includes('admin'))) return false
  const org = req.authenticatedTenantId?.trim()
  if (org && req.user?.tenantId && req.user.tenantId !== org) return false
  const { rows } = await query(
    `SELECT 1 AS allowed FROM user_roles ur
       JOIN users u ON u.id = ur.user_id
       ${org ? 'JOIN user_orgs m ON m.user_id = u.id AND m.org_id = $2 AND m.is_active IS TRUE' : ''}
      WHERE ur.user_id = $1 AND ur.role_id = 'admin'
        AND u.is_active IS TRUE AND u.activation_status = 'activated' AND u.role <> 'disabled'
      ${req.method === 'PUT' ? 'FOR SHARE' : ''}`,
    org ? [actor, org] : [actor],
  )
  return rows.length === 1 && (rows[0] as { allowed?: unknown } | undefined)?.allowed === 1
}

function decode(raw: string): QianSnapshot {
  // Never propagate Zod input details, parse errors or the editor's identity to a caller.
  try {
    const { revision, updatedAt, settings } = storedSettings.parse(JSON.parse(raw))
    return { revision, updatedAt, settings }
  } catch {
    throw new Error('Invalid assistant model settings')
  }
}

async function readRaw(query: QueryFn): Promise<string | null> {
  const { rows } = await query('SELECT value, is_encrypted FROM system_configs WHERE key = $1', [settingsKey])
  if (rows.length === 0) return null
  const row = rows[0] as { value?: unknown; is_encrypted?: unknown } | undefined
  if (rows.length !== 1 || row?.is_encrypted !== false || typeof row.value !== 'string') {
    throw new Error('Invalid assistant model settings')
  }
  return row.value
}

export async function readQianSettings(query: QueryFn): Promise<QianSnapshot> {
  const raw = await readRaw(query)
  return raw === null
    ? {
      revision: 'initial', updatedAt: null,
      settings: {
        defaultModel: 'deepseek-495', quickModel: null, chatModel: null,
        fallbackModel: null, dailyTokens: null, weeklyTokens: null,
      },
    }
    : decode(raw)
}

export async function writeQianSettings(
  query: QueryFn, expectedRevision: string, settings: QianSettings, actorId: string,
): Promise<QianSnapshot | null> {
  const revision = randomUUID()
  const updatedAt = new Date().toISOString()
  const next = storedSettings.safeParse({ actorId, revision, updatedAt, settings })
  if (!next.success) throw new Error('Invalid assistant model settings')
  const value = JSON.stringify(next.data)

  // Distinct create and update paths prevent stale edits from resurrecting
  // removed settings. Compare the exact validated text at write time to
  // detect concurrent edits, even if the stored revision was left unchanged.
  let result: Awaited<ReturnType<QueryFn>>
  if (expectedRevision === 'initial') {
    result = await query(
      `INSERT INTO system_configs (key, value, is_encrypted) VALUES ($1, $2, FALSE)
       ON CONFLICT (key) DO NOTHING RETURNING key`, [settingsKey, value],
    )
  } else {
    const raw = await readRaw(query)
    if (raw === null || decode(raw).revision !== expectedRevision) return null
    result = await query(
      `UPDATE system_configs SET value = $2, updated_at = CURRENT_TIMESTAMP
        WHERE key = $1 AND value = $3 AND is_encrypted IS FALSE RETURNING key`,
      [settingsKey, value, raw],
    )
  }
  if (result.rows.length !== 1) return null
  return { revision, updatedAt, settings: next.data.settings }
}

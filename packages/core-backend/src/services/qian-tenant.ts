import { createHash } from 'node:crypto'
import { z } from 'zod'
import type { QueryFn } from '../multitable/permission-service'
import { qianEndpoint } from './qian-endpoints'
import { readQianVault, type QianProfile } from './qian-model-vault'
import type { QianSettings } from './stock-prep-model-settings'

export type QianActor = { userId: string; tenantId: string }
export type QianUse = 'quick' | 'chat'
export type QianTarget = {
  id: string
  label: string
  model: string
  quick: boolean
  chat: boolean
  custom?: QianProfile
  destination?: ReturnType<typeof qianEndpoint>
}
export const testModel = 'deepseek-v4.1-flash-495'
export const noModels: QianSettings = {
  defaultModel: 'none', quickModel: null, chatModel: null, fallbackModel: null, dailyTokens: null, weeklyTokens: null,
}
const hash = (s: string) => createHash('sha256').update(s).digest('hex')
const operatorPolicy = z.object({
  tester: z.string().regex(/^[0-9a-f]{64}$/).optional(),
  endpoints: z.array(z.string().min(1).max(512).refine(v => !v.includes(','))).max(32).optional(),
}).strict()

// Separate from editable model profiles. Only a deployment operator may
// provision a test identity or approve exact destinations for this tenant.
// No values in this row are accepted from a model-center API request.
export async function loadQianCenter(query: QueryFn, actor: QianActor) {
  if (!actor.tenantId || !actor.userId) throw new Error('Organization session required')
  const scope = JSON.stringify(['organization', actor.tenantId])
  const { rows } = await query('SELECT value, is_encrypted FROM system_configs WHERE key = $1',
    ['qian_model_policy:v1:' + hash(scope)])
  const row = rows[0] as { value?: string; is_encrypted?: boolean } | undefined
  if (rows.length && (rows.length !== 1 || row?.is_encrypted !== false || typeof row?.value !== 'string')) {
    throw new Error('Invalid organization model policy')
  }
  const policy = operatorPolicy.parse(row ? JSON.parse(row.value) : {})
  const testOwner = policy.tester === hash(JSON.stringify([actor.tenantId, actor.userId]))
  const allowed = [process.env.STOCK_PREP_ASSISTANT_ENDPOINTS, ...policy.endpoints ?? []].filter(Boolean).join(',')
  const vault = await readQianVault(query, scope, noModels)
  return { scope, testOwner, allowed, vault, actor }
}
export type QianCenter = Awaited<ReturnType<typeof loadQianCenter>>

export function destination(center: QianCenter, url: string) {
  return qianEndpoint(url, { ...process.env, STOCK_PREP_ASSISTANT_ENDPOINTS: center.allowed })
}

export function qianCatalog(center: QianCenter): Map<string, QianTarget> {
  const targets = new Map<string, QianTarget>()
  if (center.testOwner) {
    targets.set('deepseek-495', { id: 'deepseek-495', label: 'DeepSeek · 495', model: testModel, quick: true, chat: true })
    targets.set('qian-local', { id: 'qian-local', label: '小千本地分类器', model: 'qian-local-v1', quick: true, chat: false })
  }
  for (const p of center.vault.profiles) {
    const endpoint = destination(center, p.baseUrl)
    targets.set(p.id, { id: p.id, label: p.label, model: p.model, quick: p.quick, chat: p.chat,
      custom: p, destination: endpoint })
  }
  return targets
}

export function selectedQianModel(center: QianCenter, use: QianUse) {
  const s = center.vault.settings
  const selected = (use === 'quick' ? s.quickModel : s.chatModel) ?? s.defaultModel
  const catalog = qianCatalog(center)
  if (selected === 'none' && center.testOwner && s.defaultModel === 'none' && !s.chatModel && !s.quickModel) {
    return catalog.get('deepseek-495')
  }
  const target = catalog.get(selected)
  return target?.custom && target[use] ? target : undefined
}

export function referencesModel(s: QianSettings, id: string) {
  return [s.defaultModel, s.quickModel, s.chatModel, s.fallbackModel].includes(id)
}

export const publicModelConsentId = (center: QianCenter, target: QianTarget, use: QianUse) =>
  hash(JSON.stringify(['v2', center.scope, center.actor.userId, center.vault.revision, target.id, use, target.destination?.baseUrl]))

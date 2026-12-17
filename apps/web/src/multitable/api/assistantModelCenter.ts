export interface AssistantModelSettings {
  defaultModel: string
  quickModel: string | null
  chatModel: string | null
  fallbackModel: string | null
  dailyTokens: number | null
  weeklyTokens: number | null
}

export interface AssistantModel {
  id: string
  label: string
  provider: 'deepseek' | 'grok' | 'kimi' | 'openai' | 'local'
  model: string | null
  quick: boolean
  chat: boolean
  ready: boolean
  reason: 'not_configured' | 'blocked' | null
}

interface ChatLabels {
  chatLabel: string
  chatFallbackLabel: string | null
}

export interface AssistantModelAdmin extends ChatLabels {
  canManage: true
  revision: string
  updatedAt: string | null
  settings: AssistantModelSettings
  limits: { dailyTokens: number; weeklyTokens: number }
  models: AssistantModel[]
}

export type AssistantModelCenter = AssistantModelAdmin | (ChatLabels & { canManage: false })

export interface AssistantModelTest {
  connected: boolean
  durationMs: number
}

const text = (v: unknown) => typeof v === 'string' && !!v.trim()
const positive = (v: number) => Number.isSafeInteger(v) && v > 0

export function requireModelCenter(data: AssistantModelCenter): AssistantModelCenter {
  const invalid = () => { throw new Error('Invalid model center response') }
  if (!text(data?.chatLabel) || !(data.chatFallbackLabel === null || text(data.chatFallbackLabel))) return invalid()
  if (data.canManage === false) return { canManage: false, chatLabel: data.chatLabel, chatFallbackLabel: data.chatFallbackLabel }
  if (data.canManage !== true || !text(data.revision) || !positive(data.limits?.dailyTokens)
    || !positive(data.limits?.weeklyTokens) || !Array.isArray(data.models)
    || !data.models.every(m => text(m?.id) && text(m.label) && (m.model === null || text(m.model))
      && typeof m.chat === 'boolean' && typeof m.quick === 'boolean' && typeof m.ready === 'boolean'
      && (m.ready ? m.reason === null : m.reason === 'not_configured' || m.reason === 'blocked'))
    || new Set(data.models.map(m => m.id)).size !== data.models.length) return invalid()
  const s = data.settings
  if (!text(s?.defaultModel) || ![s.quickModel, s.chatModel, s.fallbackModel].every(id => id === null || text(id))
    || ![s.dailyTokens, s.weeklyTokens].every(n => n === null || positive(n))) return invalid()
  return data
}

export interface AssistantModelSettings {
  defaultModel: string
  quickModel: string | null
  chatModel: string | null
  fallbackModel: string | null
  dailyTokens: number | null
  weeklyTokens: number | null
}

export interface AssistantModelProfile {
  label: string
  model: string
  baseUrl: string
  timeoutSeconds: number
  quick: boolean
  chat: boolean
}

export interface AssistantModelConnection {
  baseUrl: string
  timeoutSeconds: number
  hasKey: true
  scope: 'private' | 'cloud' | 'unapproved'
}

export interface AssistantModel {
  id: string
  label: string
  provider: 'deepseek' | 'grok' | 'kimi' | 'openai' | 'local' | 'custom'
  custom?: AssistantModelConnection
  model: string | null
  quick: boolean
  chat: boolean
  ready: boolean
  reason: 'not_configured' | 'blocked' | null
}

interface ChatLabels {
  chatLabel: string
  chatFallbackLabel: string | null
  chatEnabled: boolean
  cloudChat: boolean
  cloudModelId?: string
}

export interface AssistantModelAdmin extends ChatLabels {
  canManage: true
  managementScope: 'organization'
  testOwner: boolean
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

function validConnection(m: AssistantModel) {
  if ('apiKey' in m) return false
  const c = m.custom
  if (c === undefined) return true
  if (!c || typeof c !== 'object' || 'apiKey' in c || c.hasKey !== true || !text(c.baseUrl) || !text(m.model)
    || !Number.isInteger(c.timeoutSeconds) || c.timeoutSeconds < 5 || c.timeoutSeconds > 120) return false
  try {
    const url = new URL(c.baseUrl)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || url.search) return false
  } catch { return false }
  return c.scope === 'private' || (c.scope === 'cloud' && !m.quick) || (c.scope === 'unapproved' && !m.ready)
}

export function requireModelCenter(data: AssistantModelCenter): AssistantModelCenter {
  const invalid = () => { throw new Error('Invalid model center response') }
  if (!text(data?.chatLabel) || !(data.chatFallbackLabel === null || text(data.chatFallbackLabel))) return invalid()
  if (typeof data.chatEnabled !== 'boolean' || typeof data.cloudChat !== 'boolean'
    || (data.cloudChat && (!data.chatEnabled || typeof data.cloudModelId !== 'string' || !/^[0-9a-f]{64}$/.test(data.cloudModelId))) || 'apiKey' in data) return invalid()
  if (data.canManage === false) {
    const { chatLabel, chatFallbackLabel, chatEnabled, cloudChat, cloudModelId } = data
    return { canManage: false, chatLabel, chatFallbackLabel, chatEnabled, cloudChat, ...(cloudChat ? { cloudModelId } : {}) }
  }
  if (data.canManage !== true || typeof data.testOwner !== 'boolean'
    || data.managementScope !== 'organization' || !text(data.revision) || !positive(data.limits?.dailyTokens)
    || !positive(data.limits?.weeklyTokens) || !Array.isArray(data.models)
    || !data.models.every(m => text(m?.id) && validConnection(m) && text(m.label) && (m.model === null || text(m.model))
      && typeof m.chat === 'boolean' && typeof m.quick === 'boolean' && typeof m.ready === 'boolean'
      && (m.ready ? m.reason === null : m.reason === 'not_configured' || m.reason === 'blocked'))
    || new Set(data.models.map(m => m.id)).size !== data.models.length) return invalid()
  const s = data.settings
  if (!text(s?.defaultModel) || ![s.quickModel, s.chatModel, s.fallbackModel].every(id => id === null || text(id))
    || ![s.dailyTokens, s.weeklyTokens].every(n => n === null || positive(n))) return invalid()
  // Test connections are visible only to the designated account.
  if (!data.testOwner) return { ...data, models: data.models.filter(m => !['deepseek-495', 'qian-local'].includes(m.id)) }
  return data
}

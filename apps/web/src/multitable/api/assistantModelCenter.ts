export interface AssistantModelSettings {
  defaultModel: string
  quickModel: string | null
  chatModel: string | null
  fallbackModel: string | null
  dailyTokens: number | null
  weeklyTokens: number | null
}

interface CloudPermissions {
  history: boolean
  results: boolean
  details: boolean
  cloudAuthorized?: boolean
}

export interface AssistantModelProfile extends CloudPermissions {
  label: string
  model: string
  baseUrl: string
  timeoutSeconds: number
  quick: boolean
  chat: boolean
}

export interface AssistantModelConnection extends CloudPermissions {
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
  cloudHost?: string
  cloudHistory: boolean
  cloudResults: boolean
  cloudDetails: boolean
  quickLabel: string
  cloudQuick: boolean
  quickCloudModelId?: string
  quickCloudHost?: string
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
  if (![c.history, c.results, c.details].every(v => typeof v === 'boolean')
    || (c.cloudAuthorized !== undefined && typeof c.cloudAuthorized !== 'boolean')) return false
  return c.scope === 'private' || (c.scope === 'cloud' && (!m.ready || c.cloudAuthorized === true))
    || (c.scope === 'unapproved' && !m.ready)
}

function validDestination(id: unknown, host: unknown) {
  if (typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id) || typeof host !== 'string' || !host) return false
  try { return new URL('https://' + host).host === host } catch { return false }
}

export function requireModelCenter(data: AssistantModelCenter): AssistantModelCenter {
  const invalid = () => { throw new Error('Invalid model center response') }
  if (!text(data?.chatLabel) || !(data.chatFallbackLabel === null || text(data.chatFallbackLabel))) return invalid()
  const { chatLabel, chatFallbackLabel, chatEnabled, cloudChat, cloudModelId, cloudHost, cloudHistory,
    cloudResults, cloudDetails, quickLabel, cloudQuick, quickCloudModelId, quickCloudHost } = data
  if (![chatEnabled, cloudChat, cloudHistory, cloudResults, cloudDetails, cloudQuick].every(v => typeof v === 'boolean')
    || !text(quickLabel) || 'apiKey' in data || (cloudHistory && !cloudChat) || (cloudResults && !cloudChat)
    || (cloudDetails && !cloudResults)
    || (cloudChat && (!chatEnabled || !validDestination(cloudModelId, cloudHost)))
    || (cloudQuick && !validDestination(quickCloudModelId, quickCloudHost))) return invalid()
  if (data.canManage === false) {
    return {
      canManage: false, chatLabel, chatFallbackLabel, chatEnabled, cloudChat, cloudHistory, cloudResults, cloudDetails,
      quickLabel, cloudQuick, ...(cloudChat ? { cloudModelId, cloudHost } : {}),
      ...(cloudQuick ? { quickCloudModelId, quickCloudHost } : {}),
    }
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

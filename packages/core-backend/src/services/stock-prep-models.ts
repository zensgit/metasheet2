import { z } from 'zod'
import { stockPreparationIntentPrompt } from '../multitable/stock-preparation-intent'
import { runPublicQianTurn, runShortcutCore, type ShortcutCoreOutcome, type ShortcutRequestContext } from './ai-bulk-shared'
import { AiProviderClient, type AiPreflightResult } from './ai-provider-client'
import { AI_LOCAL_PROVIDER, resolveAiProviderReadiness } from './ai-provider-readiness'
import { authorizeAiRoute } from './ai-routing-policy'
import { AI_LOCAL_CHAT_TIMEOUT_MS } from './ai-usage-ledger'
import type { QianSettings } from './stock-prep-model-settings'
import { qianFetch } from './qian-endpoints'
import {
  destination, loadQianCenter, publicModelConsentId, qianCatalog, selectedQianModel, testModel,
  type QianCenter, type QianTarget, type QianUse,
} from './qian-tenant'

export function qianLimits() {
  const { caps } = resolveAiProviderReadiness(process.env)
  return { dailyTokens: caps.tenantDailyTokenCap, weeklyTokens: caps.tenantWeeklyTokenCap }
}

function environment(target: QianTarget): NodeJS.ProcessEnv {
  if (!target.custom) return { ...process.env, MULTITABLE_AI_MODEL: target.model }
  return {
    ...process.env,
    MULTITABLE_AI_PROVIDER: target.destination?.scope === 'cloud' ? 'openai' : AI_LOCAL_PROVIDER,
    MULTITABLE_AI_MODEL: target.model,
    MULTITABLE_AI_BASE_URL: target.destination?.baseUrl ?? '',
    MULTITABLE_AI_API_KEY: target.custom.apiKey,
  }
}

const chatPrefix = 'Qian general chat v1.\n'
export const qianChatPrompt = (question: string, history: { question?: string; answer?: string }[]) =>
  chatPrefix + JSON.stringify({ question, history })

// Adapt only the fixed, validated chat envelope. No role or tool is accepted
// from a caller. The native 495 gateway handles its own envelope.
function chatMessages(prompt: string) {
  if (!prompt.startsWith(chatPrefix)) throw new Error('Invalid chat envelope')
  const { question, history } = JSON.parse(prompt.slice(chatPrefix.length)) as {
    question: string; history: Array<{ question: string; answer: string }>
  }
  return [
    { role: 'system', content: '你是小千，简短回答。无看板数据和工具，不得编造记录或声称执行了操作。' },
    ...history.flatMap(turn => [{ role: 'user', content: turn.question }, { role: 'assistant', content: turn.answer }]),
    { role: 'user', content: question },
  ]
}

const privateReply = z.object({
  model: z.string(),
  choices: z.array(z.object({
    finish_reason: z.literal('stop'),
    message: z.object({ content: z.string().trim().min(1).max(1200), tool_calls: z.null().optional() }),
  })).length(1),
  usage: z.object({ prompt_tokens: z.number().int().positive().safe(), completion_tokens: z.number().int().positive().safe() }),
})

class QianClient extends AiProviderClient {
  transientFailure = false
  constructor(
    private center: QianCenter, private target: QianTarget, private use: QianUse, private timeout?: number,
  ) {
    super({
      fetchFn: async (url, init) => {
        const options: RequestInit = { ...init, redirect: 'error' }
        const endpoint = target.custom && destination(center, target.custom.baseUrl)
        if (target.custom && (!endpoint || endpoint.scope === 'unapproved' ||
            endpoint.scope !== target.destination?.scope || url !== endpoint.baseUrl + '/v1/chat/completions')) {
          throw new Error('Model unavailable')
        }
        if (target.custom && use === 'chat' && endpoint.scope === 'private') {
          const body = JSON.parse(String(options.body))
          body.messages = chatMessages(body.messages[0].content)
          options.body = JSON.stringify(body)
        }
        let response: Response
        try {
          response = endpoint && endpoint.scope !== 'unapproved'
            ? await qianFetch(endpoint.baseUrl, options, endpoint.scope)
            : await fetch(url, options)
        } catch {
          this.transientFailure = true
          throw new Error('Model transport failed')
        }
        this.transientFailure = [502, 503, 504].includes(response.status)
        if (target.custom && response.ok) {
          const payload = await response.json()
          const result = privateReply.safeParse(payload)
          // Providers sometimes return a dated revision of the requested alias.
          // Expose only the answer, never tool calls, headers, raw errors or a reflected key.
          if (!result.success || result.data.choices[0].message.content.includes(target.custom.apiKey)) {
            const usage = z.object({ usage: z.unknown() }).safeParse(payload)
            return Response.json(usage.success ? usage.data : {}, { status: 502 })
          }
          return Response.json(result.data)
        }
        return response
      },
    })
  }

  protected override permitsTestBridge(): boolean {
    return !this.target.custom && this.center.testOwner
  }

  override preflight(): AiPreflightResult {
    const env = environment(this.target)
    const blocked = { ok: false, message: 'Model unavailable for this operation.' } as const
    if (!this.target[this.use]) return blocked
    if (this.target.custom) {
      const endpoint = destination(this.center, this.target.custom.baseUrl)
      if (!endpoint || endpoint.scope === 'unapproved' ||
          endpoint.scope !== this.target.destination?.scope || (endpoint.scope === 'cloud' && this.use !== 'chat')) return blocked
    } else if (!this.center.testOwner || process.env.MULTITABLE_AI_MODEL !== testModel ||
      env.MULTITABLE_AI_PROVIDER !== AI_LOCAL_PROVIDER) return blocked
    const pre = super.preflight(env)
    if ('message' in pre) return pre
    const cloud = this.target.destination?.scope === 'cloud'
    const routing = authorizeAiRoute(pre.provider, cloud ? 'non-sensitive' : 'business', env)
    if (!routing.allowed || routing.tier !== (cloud ? 'cloud' : 'local')) return blocked
    const { caps } = pre
    const { settings } = this.center.vault
    const duration = this.use === 'chat' ? AI_LOCAL_CHAT_TIMEOUT_MS : caps.requestTimeoutMs
    return { ...pre, routeBaseUrl: this.target.destination?.baseUrl, caps: {
      ...caps,
      requestTimeoutMs: Math.min(this.timeout ?? duration, duration, (this.target.custom?.timeoutSeconds ?? Infinity) * 1000),
      tenantDailyTokenCap: Math.min(settings.dailyTokens ?? Infinity, caps.tenantDailyTokenCap),
      tenantWeeklyTokenCap: Math.min(settings.weeklyTokens ?? Infinity, caps.tenantWeeklyTokenCap),
    } }
  }

  override complete(input: { prompt: string }) {
    return super.complete(input, environment(this.target))
  }
}

function ready(target: QianTarget, center: QianCenter) {
  if (target.destination?.scope === 'cloud' && target.quick) return false
  return new QianClient(center, target, target.quick ? 'quick' : 'chat').preflight().ok
}

export function acceptsQianSettings(s: QianSettings, center: QianCenter) {
  const limits = qianLimits()
  if ((s.dailyTokens !== null && s.dailyTokens > limits.dailyTokens) ||
      (s.weeklyTokens !== null && s.weeklyTokens > limits.weeklyTokens)) return false
  const catalog = qianCatalog(center)
  for (const id of [s.defaultModel, s.quickModel, s.chatModel, s.fallbackModel]) {
    if (!id || id === 'none') continue
    const target = catalog.get(id)
    if (!target?.custom || !ready(target, center)) return false
  }
  if (s.fallbackModel && catalog.get(s.fallbackModel)?.destination?.scope !== 'private') return false
  for (const use of ['quick', 'chat'] as const) {
    const id = use === 'quick' ? s.quickModel : s.chatModel
    if (id && id !== 'none' && !catalog.get(id)?.[use]) return false
    if (s.fallbackModel && s.fallbackModel === (id ?? s.defaultModel) && catalog.get(s.fallbackModel)?.[use]) return false
  }
  return true
}

export function describeQianModels(center: QianCenter, canManage: boolean) {
  const { vault, testOwner } = center
  const { settings, revision, updatedAt } = vault
  const catalog = qianCatalog(center)
  const chat = selectedQianModel(center, 'chat')
  const chatEnabled = !!chat && ready(chat, center)
  const cloudChat = chatEnabled && chat?.destination?.scope === 'cloud'
  const fallback = settings.fallbackModel ? catalog.get(settings.fallbackModel) : undefined
  const summary = {
    canManage, chatEnabled, cloudChat, chatLabel: chat?.label ?? '—',
    chatFallbackLabel: !cloudChat && chatEnabled && fallback?.custom && fallback.chat &&
      fallback.destination?.scope === 'private' && ready(fallback, center) ? fallback.label : null,
    ...(cloudChat && chat ? { cloudModelId: publicModelConsentId(vault, chat) } : {}),
  }
  if (!canManage) return summary
  const models = [...catalog.values()].map(target => {
    const available = ready(target, center)
    const { id, label, model, quick, chat, custom } = target
    const scope = target.destination?.scope ?? 'unapproved'
    return { id, label, model, quick: quick && scope !== 'cloud', chat,
      provider: custom ? 'custom' : id === 'deepseek-495' ? 'deepseek' : 'local',
      ready: available, reason: available ? null : 'blocked',
      ...(custom ? { custom: { baseUrl: custom.baseUrl, timeoutSeconds: custom.timeoutSeconds, hasKey: true, scope } } : {}),
    }
  })
  return { ...summary, managementScope: 'organization', testOwner, settings, revision, updatedAt, limits: qianLimits(), models }
}

export async function probeQianModel(id: string, center: QianCenter, ctx: ShortcutRequestContext) {
  const target = qianCatalog(center).get(id)
  if (!target || !ready(target, center)) return null
  const use = target.chat && target.custom ? 'chat' : 'quick'
  const local = id === 'qian-local'
  const prompt = use === 'chat' ? qianChatPrompt('请只回答 OK', []) : stockPreparationIntentPrompt(
    local ? '作废行不算，咱还有多少行备料明细' : '小千，帮我数数采购未回复的有多少条')
  const client = new QianClient(center, target, use, 50_000)
  const result = target.destination?.scope === 'cloud'
    ? await runPublicQianTurn(client, ctx, '请只回答 OK', target.destination.baseUrl, true)
    : await runShortcutCore(client, ctx, prompt)
  if (result.kind === 'quota_exhausted') return 'quota'
  const expected = use === 'chat' ? 'OK' : local ? 'active_rows' : 'unanswered_purchases'
  return result.kind === 'charged' && result.result.status === 'succeeded' && result.result.text?.trim() === expected &&
    (local || (result.usage.promptTokens > 0 && result.usage.completionTokens > 0))
}

export interface QianRequest extends ShortcutRequestContext {
  tenantId: string
  cloudModelId?: string
}

export async function runQianModel(
  use: QianUse | 'brief', ctx: QianRequest, prompt: string, canRetry: () => Promise<boolean>,
): Promise<ShortcutCoreOutcome> {
  const blocked = { kind: 'blocked', message: 'Model unavailable for this operation.' } as const
  if (!ctx.tenantId) return blocked
  const query = ctx.pool.query.bind(ctx.pool)
  const actor = { userId: ctx.userId, tenantId: ctx.tenantId }
  const center = await loadQianCenter(query, actor)
  const lane = use === 'chat' ? 'chat' : 'quick'
  const target = selectedQianModel(center, lane)
  if (!target || (use === 'brief' && target.id !== 'deepseek-495')) return blocked
  const client = new QianClient(center, target, lane)
  if (target.destination?.scope === 'cloud') {
    if (use !== 'chat' || target.quick || !ctx.cloudModelId ||
        ctx.cloudModelId !== publicModelConsentId(center.vault, target) || !prompt.startsWith(chatPrefix)) return blocked
    const turn = JSON.parse(prompt.slice(chatPrefix.length))
    if (!Array.isArray(turn.history) || turn.history.length) return blocked
    return runPublicQianTurn(client, ctx, turn.question, target.destination.baseUrl, true)
  }
  if (ctx.cloudModelId) return blocked
  const start = Date.now()
  const result = await runShortcutCore(client, ctx, prompt)
  const { fallbackModel } = center.vault.settings
  if (!target.custom || !client.transientFailure || use === 'brief' || !fallbackModel || target.id === fallbackModel ||
      result.kind !== 'generation_failed_before_usage' || result.code !== 'AI_PROVIDER_ERROR') return result
  const budget = lane === 'chat' ? AI_LOCAL_CHAT_TIMEOUT_MS : resolveAiProviderReadiness(process.env).caps.requestTimeoutMs
  if (Date.now() - start >= budget || !(await canRetry())) return result
  const current = await loadQianCenter(query, actor)
  const fallback = qianCatalog(current).get(fallbackModel)
  if (current.vault.revision !== center.vault.revision || !fallback?.custom || !fallback[lane] ||
      fallback.destination?.scope !== 'private') return result
  const remaining = budget - (Date.now() - start)
  if (remaining < 1000) return result
  return runShortcutCore(new QianClient(current, fallback, lane, remaining), ctx, prompt)
}
